/**
 * 项目规则（对齐主流固定目录 + 文件头元数据）
 *
 * 真源：`<project>/.memora/rules/*.md`（递归至多 3 层子文件夹，第 4 层不识别并报告）。
 * 文件头字段对齐 Trae rules：
 *   - `alwaysApply: true` → 始终生效（正文每轮注入）
 *   - `alwaysApply: false` + `globs` → 指定文件生效（对话输入提及匹配路径时注入）
 *   - `alwaysApply: false` + 无 globs + `description` → 智能生效（只列元数据，由模型按需读文件）
 *   - 其余（无 description / 无 globs / 非 true）→ 手动生效（仅 `@<规则名>` / `@Rule <规则名>` 提及）
 * 规则激活不依赖工作区信任确认——只看文件头字段。
 *
 * 约束：
 *   - 目录读失败、单文件读失败、路径拒绝、非文本、超深目录、超 32KB 总字节都进报告，不静默吞；
 *   - 单文件失败不阻断本轮，也不沿用上一次内容（每轮 refresh 全量覆盖）；
 *   - 总大小按原始文件字节累计，超过 32KB 的规则按路径顺序丢弃并进 `dropped` 报告；
 *   - 扫描 / 解析 / 生效 / 预算 / 报告只在本模块实现，宿主不自写第二份。
 */
import { readdir } from 'node:fs/promises';
import { basename, resolve, sep } from 'node:path';
import { logger } from '@/logging/logger.js';
import { isBlockedPath, resolveRealpath } from '@/security/pathGuard.js';
import { resolveSafePath } from '@/utils/scanner.js';
import { parseFrontmatter } from '@/utils/frontmatter.js';
import { readResidentSource } from './residentRules.js';

/** 项目规则固定目录（相对项目根，POSIX 形式） */
export const PROJECT_RULES_DIR = '.memora/rules';

/** `rules/` 根目录下允许的最大子文件夹层数（根 = 第 0 层） */
export const MAX_PROJECT_RULES_DEPTH = 3;

/** 全部规则文件总大小上限（字节，对齐 Trae 32KB） */
export const MAX_PROJECT_RULES_TOTAL_BYTES = 32 * 1024;

const SEGMENT_TITLE = '## 项目规则（本仓库具体约束；来源 .memora/rules，按相对路径排序）';
const SEGMENT_USAGE =
  '- 适用范围：仅「具体约束」冲突；不改变角色职责与工具边界（角色是只读审查员时，本段不会让它变成改码角色）。';
const SEGMENT_PRIORITY =
  '- 优先级：本段 > 角色包规则 > 技能清单等资料；但不得放宽任何代码闸门（权限 / deny / 只读态），冲突时以闸门为准。';

/** 规则生效方式（由文件头字段派生，缺省 manual） */
export type ProjectRuleMode = 'always' | 'glob' | 'smart' | 'manual';

/** 项目规则求值失败 / 拒绝原因 */
export type ProjectRuleFailureReason =
  | 'outside-workspace'
  | 'blocked-path'
  | 'not-textual'
  | 'missing'
  | 'read-error'
  | 'too-deep'
  | 'invalid-frontmatter'
  | 'empty-body';

/** 单条失败记录 */
export interface ProjectRuleFailure {
  source: string;
  reason: ProjectRuleFailureReason | 'total-size-exceeded';
  message: string;
}

/** 单条规则的本轮求值快照 */
export interface ProjectRuleStatus {
  /** 相对项目根路径（POSIX 分隔，例 `.memora/rules/a/b.md`） */
  source: string;
  /** 文件基本名（去掉 `.md`） */
  name: string;
  description: string;
  globs: readonly string[];
  alwaysApply: boolean;
  mode: ProjectRuleMode;
  bytes: number;
  /** 本轮正文是否注入（always / glob 命中 / 被 @ 提及） */
  applied: boolean;
  /** 本轮是否以 description 元数据形式列出（smart 且未被 @ 提及） */
  listed: boolean;
}

/** 本轮求值报告（可供内核日志 / 测试 / 后续宿主只读投影消费） */
export interface ProjectRulesReport {
  segment: string;
  rules: readonly ProjectRuleStatus[];
  failures: readonly ProjectRuleFailure[];
  dropped: readonly ProjectRuleFailure[];
  listReadable: boolean;
  totalBytes: number;
  limitBytes: number;
}

interface ParsedRule {
  source: string;
  name: string;
  description: string;
  globs: string[];
  alwaysApply: boolean;
  mode: ProjectRuleMode;
  bytes: number;
  body: string;
}

const EMPTY_REPORT = (): ProjectRulesReport => ({
  segment: '',
  rules: [],
  failures: [],
  dropped: [],
  listReadable: false,
  totalBytes: 0,
  limitBytes: MAX_PROJECT_RULES_TOTAL_BYTES,
});

const PROJECT_RULES_PARTS = PROJECT_RULES_DIR.split('/');
const PROJECT_RULES_LEAF = PROJECT_RULES_PARTS[PROJECT_RULES_PARTS.length - 1] ?? '';

function sourceOf(segments: readonly string[]): string {
  return [...PROJECT_RULES_PARTS, ...segments].join('/');
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function parseAlwaysApply(raw: string | undefined): boolean | 'invalid' {
  if (raw === undefined || raw.trim() === '') return false;
  const normalized = stripQuotes(raw).toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  return 'invalid';
}

function parseRuleBody(
  source: string,
  text: string,
): Omit<ParsedRule, 'bytes'> | ProjectRuleFailure {
  const normalized = text.replace(/\r\n/g, '\n');
  const hasLeadingFence = normalized.startsWith('---\n');
  const closed = /^---\n([\s\S]*?)\n---(?:\n|$)/.test(normalized);
  if (hasLeadingFence && !closed) {
    return {
      source,
      reason: 'invalid-frontmatter',
      message: `规则文件头未闭合（缺少结尾的 ---）：${source}`,
    };
  }

  const { frontmatter: fm, body: rawBody } = closed
    ? parseFrontmatter(normalized)
    : { frontmatter: {}, body: normalized };
  const alwaysApply = parseAlwaysApply(fm['alwaysApply']);
  if (alwaysApply === 'invalid') {
    return {
      source,
      reason: 'invalid-frontmatter',
      message: `规则文件头 alwaysApply 必须是 true 或 false：${source}`,
    };
  }

  const description = stripQuotes(fm['description'] ?? '');
  const globsRaw = stripQuotes(fm['globs'] ?? '');
  const globs = globsRaw
    .split(',')
    .map((part) => stripQuotes(part))
    .filter((part) => part.length > 0);
  const body = rawBody.trim();
  if (body.length === 0) {
    return {
      source,
      reason: 'empty-body',
      message: `规则文件正文为空：${source}`,
    };
  }

  let mode: ProjectRuleMode;
  if (alwaysApply) mode = 'always';
  else if (globs.length > 0) mode = 'glob';
  else if (description.length > 0) mode = 'smart';
  else mode = 'manual';

  // globs 是用户可编辑字段：先做正则编译验证，坏模式按该条规则失败跳过，不拖垮整层规则。
  if (mode === 'glob') {
    const badGlob = globs.find((pattern) => globToRegExp(pattern) === null);
    if (badGlob !== undefined) {
      return {
        source,
        reason: 'invalid-frontmatter',
        message: `规则文件头 globs 含非法通配模式（${badGlob}）：${source}`,
      };
    }
  }

  return {
    source,
    name: basename(source, '.md'),
    description,
    globs,
    alwaysApply,
    mode,
    body,
  };
}

/** 把 glob 模式转换为正则（支持 `*`、`**`、`?`、简单字符类）；非法模式返回 null，不向外抛 */
function globToRegExp(pattern: string): RegExp | null {
  const normalized = pattern
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
  let out = '^';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i] ?? '';
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        while (normalized[i + 1] === '*') i += 1;
        if (normalized[i + 1] === '/') {
          i += 1;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const close = normalized.indexOf(']', i + 1);
      if (close > i + 1) {
        const cls = normalized.slice(i + 1, close);
        const safeCls = cls.startsWith('!') ? `^${cls.slice(1)}` : cls;
        out += `[${safeCls}]`;
        i = close;
      } else {
        out += '\\[';
      }
    } else if ('\\^$+{}()|.'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  try {
    return new RegExp(out, 'i');
  } catch {
    return null;
  }
}

function matchGlob(pattern: string, candidate: string): boolean {
  const normalizedCandidate = candidate
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
  const normalizedPattern = pattern
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
  const re = globToRegExp(normalizedPattern);
  if (!re) return false;
  if (re.test(normalizedCandidate)) return true;
  if (!normalizedPattern.includes('/')) {
    const base = normalizedCandidate.slice(normalizedCandidate.lastIndexOf('/') + 1);
    return re.test(base);
  }
  return false;
}

/** 从用户输入提取可能的文件路径候选（供 globs 生效判定） */
function extractPathCandidates(input: string | undefined): string[] {
  if (!input) return [];
  const out = new Set<string>();
  const add = (raw: string): void => {
    let token = raw.trim();
    token = token.replace(/^[（(【「『<]+/, '').replace(/[）)】」』>]+$/, '');
    token = token.replace(/^[@#]+/, '').replace(/[.,;:!?]+$/, '');
    if (!token || token.length < 2 || token.includes('://')) return;
    const normalized = token
      .replace(/\\/g, '/')
      .replace(/^\.\/+/, '')
      .replace(/^\/+/, '');
    if (normalized) out.add(normalized);
  };

  for (const part of input.split(/[\s"'`<>()\[\]{}，。；;、！？!?]+/)) {
    add(part);
  }
  // 紧贴中文的路径（例如「改一下src/foo.ts」）：额外抽 ASCII 路径片段
  const pathLike = /[A-Za-z0-9_.~@\\/-]*[A-Za-z0-9_-]\.[A-Za-z0-9_-]+/g;
  for (const hit of input.match(pathLike) ?? []) add(hit);
  return [...out];
}

/** 从用户输入提取 @ 提及（@规则名 / @Rule 规则名） */
function extractRuleMentions(input: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!input) return out;
  const normalizeMention = (raw: string): string =>
    raw
      .trim()
      .replace(/^@+/, '')
      .replace(/\.md$/i, '')
      .replace(/\\/g, '/')
      .replace(/^\.\/+/, '')
      .replace(/^\/+/, '')
      .toLowerCase();
  const explicitRuleRe = /@Rule[:：\s]+([^\s@，。；;,.!?()\[\]{}"'`<>]+)/gi;
  for (const match of input.matchAll(explicitRuleRe)) {
    const token = match[1];
    if (token) out.add(normalizeMention(token));
  }
  // `@Rule <名>` 语法里的 `@Rule` 本身不是规则名：先从通用 @ 提及扫描中剥掉，避免误触发名为 rule 的规则
  const stripped = input.replace(explicitRuleRe, ' ');
  for (const match of stripped.matchAll(/@([^\s@，。；;,.!?()\[\]{}"'`<>]+)/g)) {
    const token = match[1];
    if (token) out.add(normalizeMention(token));
  }
  return out;
}

function isRuleMentioned(mentioned: ReadonlySet<string>, rule: ParsedRule): boolean {
  if (mentioned.size === 0) return false;
  const prefix = `${PROJECT_RULES_DIR}/`;
  const relNoExt = (rule.source.startsWith(prefix) ? rule.source.slice(prefix.length) : rule.source)
    .replace(/\.md$/i, '')
    .toLowerCase();
  const aliases = [
    rule.name.toLowerCase(),
    relNoExt,
    `${prefix}${relNoExt}`,
    `${PROJECT_RULES_LEAF}/${relNoExt}`,
  ];
  return aliases.some((alias) => mentioned.has(alias));
}

function matchesAnyGlob(rule: ParsedRule, candidates: readonly string[]): boolean {
  if (rule.mode !== 'glob' || candidates.length === 0) return false;
  return rule.globs.some((pattern) =>
    candidates.some((candidate) => matchGlob(pattern, candidate)),
  );
}

function isRootInsideWorkspace(projectDir: string): boolean {
  const safeRoot = resolveSafePath(projectDir, PROJECT_RULES_DIR);
  if (safeRoot === null) return false;
  const rootAbs = resolve(projectDir, PROJECT_RULES_DIR);
  const realProject = resolveRealpath(projectDir);
  const realRoot = resolveRealpath(rootAbs);
  if (realRoot !== realProject && !realRoot.startsWith(realProject + sep)) return false;
  return !isBlockedPath(safeRoot);
}

/**
 * 项目规则管理器：每轮刷新，同步供给装配链
 *
 * `refresh(userInput?)` 异步读盘并求值；`contextBlock()` 同步返回本轮段（供同步刷新链注入）。
 * 读盘异常一律不向上抛（不中断 turn），整层异常降级为空段 + 报告。
 */
export class ProjectRulesManager {
  private readonly projectDir: string;
  private segment = '';
  private reportSnapshot: ProjectRulesReport | null = null;

  constructor(params: { projectDir: string }) {
    this.projectDir = params.projectDir;
  }

  /** 本轮求值报告（只读；`null` = 尚未求值） */
  get report(): ProjectRulesReport | null {
    return this.reportSnapshot;
  }

  /**
   * 扫描 `.memora/rules` 并重建本轮段。
   * @param userInput 当前用户输入（用于 globs 提及匹配与 `@规则` / `@Rule` 手动触发）
   */
  async refresh(userInput?: string): Promise<void> {
    try {
      const result = await this.evaluate(userInput);
      this.segment = result.segment;
      this.reportSnapshot = result;
      for (const failure of result.failures) {
        logger.warn(
          { source: failure.source, reason: failure.reason },
          `项目规则：${failure.message}`,
        );
      }
      if (result.dropped.length > 0) {
        logger.warn(
          {
            dropped: result.dropped.map((d) => d.source),
            limit: MAX_PROJECT_RULES_TOTAL_BYTES,
            totalBytes: result.totalBytes,
          },
          '项目规则：规则文件总大小超过 32KB，已按路径顺序丢弃靠后规则',
        );
      }
    } catch (err) {
      this.segment = '';
      this.reportSnapshot = EMPTY_REPORT();
      logger.warn({ err }, '项目规则：刷新异常，本轮不注入任何规则（下轮重试）');
    }
  }

  /** 同步读取本轮段（无规则 / 刷新失败时为空串） */
  contextBlock(): string {
    return this.segment;
  }

  private async evaluate(userInput?: string): Promise<ProjectRulesReport> {
    const failures: ProjectRuleFailure[] = [];
    const dropped: ProjectRuleFailure[] = [];
    const rules: ParsedRule[] = [];
    const fileSources: string[] = [];
    let listReadable = true;

    if (!isRootInsideWorkspace(this.projectDir)) {
      failures.push({
        source: PROJECT_RULES_DIR,
        reason: 'outside-workspace',
        message: `项目规则目录不在工作区内或属于敏感目录：${PROJECT_RULES_DIR}`,
      });
      return {
        segment: '',
        rules: [],
        failures,
        dropped: [],
        listReadable: false,
        totalBytes: 0,
        limitBytes: MAX_PROJECT_RULES_TOTAL_BYTES,
      };
    }

    const walk = async (segments: readonly string[], depth: number): Promise<void> => {
      const dir = resolve(this.projectDir, PROJECT_RULES_DIR, ...segments);
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (depth === 0 && code === 'ENOENT') return; // 目录不存在 = 零条规则
        const source = sourceOf(segments);
        if (depth === 0) listReadable = false;
        failures.push({
          source,
          reason: 'read-error',
          message: `项目规则目录读取失败（${code ?? '未知错误'}）：${source}`,
        });
        return;
      }

      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const childSegments = [...segments, entry.name];
        const childSource = sourceOf(childSegments);
        if (entry.isDirectory()) {
          if (depth >= MAX_PROJECT_RULES_DEPTH) {
            failures.push({
              source: childSource,
              reason: 'too-deep',
              message: `项目规则子文件夹超过 ${MAX_PROJECT_RULES_DEPTH} 层，已忽略：${childSource}`,
            });
            continue;
          }
          await walk(childSegments, depth + 1);
          continue;
        }
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        if (!/\.md$/i.test(entry.name)) continue;
        fileSources.push(childSource);
      }
    };

    await walk([], 0);
    fileSources.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    let totalBytes = 0;
    for (const source of fileSources) {
      const read = await readResidentSource(this.projectDir, source);
      if (!read.ok) {
        failures.push({ source, reason: read.failure, message: read.message });
        continue;
      }
      if (totalBytes + read.byteLength > MAX_PROJECT_RULES_TOTAL_BYTES) {
        dropped.push({
          source,
          reason: 'total-size-exceeded',
          message: `项目规则文件总大小超过上限 ${MAX_PROJECT_RULES_TOTAL_BYTES} 字节（当前已加载 ${totalBytes} 字节）：${source}`,
        });
        continue;
      }
      totalBytes += read.byteLength;
      const parsed = parseRuleBody(source, read.text);
      if ('reason' in parsed) {
        failures.push(parsed);
        continue;
      }
      rules.push({ ...parsed, bytes: read.byteLength });
    }

    const mentioned = extractRuleMentions(userInput);
    const candidates = extractPathCandidates(userInput);
    const active: ParsedRule[] = [];
    const listed: ParsedRule[] = [];
    const statuses: ProjectRuleStatus[] = [];

    for (const rule of rules) {
      const mentionedRule = isRuleMentioned(mentioned, rule);
      let applied = false;
      let isListed = false;
      if (mentionedRule) {
        applied = true;
      } else if (rule.mode === 'always') {
        applied = true;
      } else if (rule.mode === 'glob') {
        applied = matchesAnyGlob(rule, candidates);
      } else if (rule.mode === 'smart') {
        isListed = true;
      }
      if (applied) active.push(rule);
      if (isListed) listed.push(rule);
      statuses.push({
        source: rule.source,
        name: rule.name,
        description: rule.description,
        globs: rule.globs,
        alwaysApply: rule.alwaysApply,
        mode: rule.mode,
        bytes: rule.bytes,
        applied,
        listed: isListed,
      });
    }

    const segment = buildSegment(active, listed);
    return {
      segment,
      rules: statuses,
      failures,
      dropped,
      listReadable,
      totalBytes,
      limitBytes: MAX_PROJECT_RULES_TOTAL_BYTES,
    };
  }
}

function buildSegment(active: readonly ParsedRule[], listed: readonly ParsedRule[]): string {
  if (active.length === 0 && listed.length === 0) return '';
  const parts: string[] = [SEGMENT_TITLE, SEGMENT_USAGE, SEGMENT_PRIORITY];
  for (const rule of active) {
    parts.push(`### 来源文件：${rule.source}\n${rule.body}`);
  }
  if (listed.length > 0) {
    parts.push(
      '### 按需读取的规则（按 description 判断是否适用于当前对话；适用时先读取对应来源文件再遵守）',
    );
    for (const rule of listed) {
      parts.push(`- ${rule.description}（来源：${rule.source}）`);
    }
  }
  return parts.join('\n\n');
}

/**
 * 合并系统提示词里的规则段：新 `.memora/rules` 段在前，旧作品投影常驻段在后（旧宿主兼容）。
 * 空串自动跳过；统一拼接口径，避免 assembler 与 Agent 刷新路径各写一份 join。
 */
export function combineRuleSegments(...segments: ReadonlyArray<string | undefined>): string {
  return segments
    .filter((part): part is string => Boolean(part && part.trim().length > 0))
    .join('\n\n');
}

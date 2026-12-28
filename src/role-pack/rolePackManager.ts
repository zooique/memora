/**
 * 角色包管理器：继承 ConfigResourceManager 复用目录扫描/生命周期；
 * 角色包特有状态（activeRolePack / 粘性匹配 / 自建扫描 / 切换防抖）保留在子类。
 * 注意：基类**不含关键词匹配**（角色包为手动切换，keywords/trigger 无消费方、无自动匹配链）。
 * manifest.json 为唯一核心控制文件，内容文件独立按路径注册装载。
 */
import { readFile, readdir, stat, realpath } from 'node:fs/promises';
import { join, dirname, relative, isAbsolute, extname } from 'node:path';
import { logger } from '@/logging/logger.js';
import { getLogger } from '@/utils/loggerHolder.js';
import { ConfigResourceManager, isOutOfOrderExtraTier } from '@/utils/configResourceManager.js';
import type { AssetExtraTier } from '@/utils/configResourceManager.js';
import {
  extractDisplayName,
  resolveSubdir,
  scanMarkdownDir,
  resolveSafePath,
  inferRuntimeFromExt,
  isFolderFormSkill,
  type ScriptRuntime,
  type ScannedMarkdownEntry,
} from '@/utils/scanner.js';
import {
  discoverSkillLayer3,
  projectDiscoveredLayer3,
  resolveSkillDir,
  findLayer3Resource,
  findLayer3Script,
  resolveLayer3ResourcePath,
  resolveLayer3ScriptPath,
} from '@/skill/skillLayer3.js';
import { DEFAULT_MAX_CONTENT_LEN, readFileCapped, existsSyncSafe } from '@/utils/fileSafe.js';
import { parseFrontmatter } from '@/utils/frontmatter.js';
import {
  validateManifest,
  checkCompanionContentRedline,
  MAX_HANDOFF_PROMPT_LEN,
} from '@/role-pack/validator.js';
import { BUILTIN_FALLBACK_PACK, MAX_TEAM_MEMBERS } from '@/role-pack/constants.js';
// 工具分组闭集单点（TOOL_GROUPS）：装配期归一与 validator 同源派生，不复制名单
import { TOOL_GROUPS, type ToolGroup } from '@/role-pack/strategyKeys.js';
import {
  SkillManager,
  L1_COMPRESSED_THRESHOLD,
  L1_LIST_TOOL_THRESHOLD,
} from '@/skill/skillManager.js';
import type {
  RolePack,
  RolePackMeta,
  RolePackManifestSkill,
  RolePackCapability,
  RolePackAssembly,
  RolePackTeam,
  RolePackTool,
  BehaviorStrategy,
} from '@/role-pack/types.js';
import { assembleRolePack } from '@/role-pack/strategyResolver.js';
import { sha256Fingerprint } from '@/utils/hash.js';

/** formatVersion 缺省值（未声明时按 1.0.0） */
const DEFAULT_FORMAT_VERSION = '1.0.0';

/**
 * 额外角色包目录的档位（覆盖优先级：project > user > builtin）
 *
 * 真实生效顺序由**加载顺序**决定（宿主必须先 user、后 project，后加载者胜）；
 * 档位用于记账与「顺序写反时保持 project 版」的守卫。
 */
export type RolePackExtraTier = AssetExtraTier;

/**
 * 额外目录同名处置记录（可观测出口：胜出/被跳过都必须留痕，不许静默）
 */
export interface ExtraPackConflict {
  /** 角色包名 */
  name: string;
  /** 胜出方档位（builtin 仅在「内置守方胜」时出现） */
  winner: RolePackExtraTier | 'builtin';
  /** 被覆盖 / 被跳过的一方 */
  loser: RolePackExtraTier | 'builtin';
  /** override = 本次目录的包胜出并接管；skip = 守方胜出、本次未注入 */
  action: 'override' | 'skip';
}

/** 额外目录加载结果（返回值可观测：净加载数 + 同名处置明细） */
export interface ExtraDirLoadResult {
  /** 本次从该目录净注入（新登记或覆盖）的角色包数 */
  loaded: number;
  /** 同名处置明细（空 = 无冲突） */
  conflicts: ExtraPackConflict[];
}

/** 角色包扫描需排除的非包文件（如 README 等允许放在包根） */
const EXCLUDED_FILES = new Set(['manifest.json']);

/** 规则文件约定名：manifest 未声明 rules 路径时回退 rules.md（消除路径写错静默丢规则） */
const DEFAULT_RULES_FILENAME = 'rules.md';

/** persona 约定文件名：manifest 未声明 persona 路径时回退 persona.md（与 rules.md 对称） */
const DEFAULT_PERSONA_FILENAME = 'persona.md';

/**
 * manifest.json 最大长度（字符）：JSON 必须完整解析不可截断，超限直接跳过装载。
 */
const MAX_MANIFEST_LEN = 512 * 1024;

/** 从 manifest.strategy 解析策略声明（只取四阶段下声明过的键，未声明阶段由 mergeStrategy 补默认值，无 strategy 返回 undefined） */
function parseStrategyNode(strategyNode: unknown): BehaviorStrategy | undefined {
  if (typeof strategyNode !== 'object' || strategyNode === null) return undefined;

  const stages: Record<string, Record<string, unknown>> = {};
  for (const [stage, node] of Object.entries(strategyNode as Record<string, unknown>)) {
    if (typeof node !== 'object' || node === null) continue;
    stages[stage] = { ...(node as Record<string, unknown>) };
  }

  if (Object.keys(stages).length === 0) return undefined;

  return {
    prepare: stages['prepare'],
    act: stages['act'],
    reflect: stages['reflect'],
    global: stages['global'],
  } as BehaviorStrategy;
}

/** 从 persona.md frontmatter 解析 traits.* 数值键值对（clamp 0-1），无 traits 返回 undefined */
function parseTraits(personaContent: string): Record<string, number> | undefined {
  if (!personaContent) return undefined;
  const { frontmatter } = parseFrontmatter(personaContent);
  const traits: Record<string, number> = {};
  for (const [key, value] of Object.entries(frontmatter)) {
    if (!key.startsWith('traits.')) continue;
    const traitName = key.slice(7);
    const numVal = Number(value);
    if (!Number.isNaN(numVal)) {
      traits[traitName] = Math.max(0, Math.min(1, numVal)); // clamp 0-1
    }
  }
  return Object.keys(traits).length > 0 ? traits : undefined;
}

/** 解析接手衔接提示词（宿主带入对话时预填的话术）；非空字符串，否则 undefined。角色包只描述自己（插卡解耦）。长度上限运行时兜底（validator 报错，此处截断）。 */
function parseHandoffPrompt(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > MAX_HANDOFF_PROMPT_LEN
    ? trimmed.slice(0, MAX_HANDOFF_PROMPT_LEN)
    : trimmed;
}

/**
 * 扫描 skills/ 目录动态注册技能：复用 scanMarkdownDir，frontmatter 的 name/description+正文。
 * manifest.skills 仅作可选白名单过滤（声明 file 路径时），未声明则全量扫描（零配置）。
 */
async function scanPackSkills(
  packDir: string,
  skillsNode: unknown,
): Promise<RolePackManifestSkill[]> {
  const scanned = await scanMarkdownDir(join(packDir, 'skills'));
  // 用 entry.filePath 计算相对路径（支持单文件 .md 和文件夹 SKILL.md 两种形式）
  const skills = scanned.map(async (entry) => {
    // 从绝对路径计算相对于 packDir 的路径，统一用正斜杠
    const absPath = entry.filePath;
    let relPath = absPath.slice(packDir.length);
    if (relPath.startsWith('/') || relPath.startsWith('\\')) relPath = relPath.slice(1);
    relPath = relPath.replace(/\\/g, '/');

    // L3 隔离纪律（对齐 Claude Code 主流）：
    // 仅「文件夹形态」（入口为 SKILL.md）发现 resources/ scripts/；顶层裸 .md 的目录 = 技能池共享根，
    // 同级扫描会误并入其他技能的资源/脚本 → 污染。故裸 .md 为纯 L1/L2，带 L3 必须用文件夹+SKILL.md。
    // 该规则与 skillManager.createEntry **逐字同构**；发现与投影均已收口于 skillLayer3
    // （discoverSkillLayer3 + projectDiscoveredLayer3，SSOT）——两侧各写一遍投影，
    // 改一处即静默漂移。
    const l3 = await discoverSkillLayer3(absPath);

    return {
      file: relPath,
      name: entry.name,
      description: entry.frontmatter['description'] ?? undefined,
      layer3: projectDiscoveredLayer3(l3),
    };
  });
  const resolved = await Promise.all(skills);

  // 区分「未声明 skills」（全量扫描）与「skills: []」（零技能）
  if (!Array.isArray(skillsNode)) return resolved;
  if ((skillsNode as unknown[]).length === 0) return [];

  // manifest.skills 声明了 name/description 时覆盖 frontmatter 原值
  // 构建 manifest 配置映射，按 file 路径关联
  const manifestSkillConfigs = new Map<string, Record<string, unknown>>();
  for (const item of skillsNode) {
    if (typeof item !== 'object' || item === null) continue;
    const config = item as Record<string, unknown>;
    const file = config['file'];
    if (typeof file === 'string' && file.trim() !== '') {
      // 路径穿越防护：复用 resolveSafePath（边界前缀 + sep，防兄弟目录前缀绕过），确保结果仍在 packDir 内
      if (!resolveSafePath(packDir, file)) {
        logger.warn({ file, packDir }, 'manifest.skills.file 路径穿越被阻止，已忽略');
        continue;
      }
      manifestSkillConfigs.set(file, config);
    }
  }

  // 白名单过滤 + manifest 元数据覆盖
  const allowedFiles = new Set(manifestSkillConfigs.keys());
  return resolved
    .filter((s) => s.file && allowedFiles.has(s.file))
    .map((entry) => {
      const config = manifestSkillConfigs.get(entry.file!);
      if (!config) return entry;
      // manifest 声明的 name/description 覆盖 frontmatter 值；未声明则保留原值
      return {
        ...entry,
        name:
          typeof config['name'] === 'string' && config['name']!.trim() !== ''
            ? config['name']!
            : entry.name,
        description:
          typeof config['description'] === 'string' && config['description']!.trim() !== ''
            ? config['description']!
            : entry.description,
      };
    });
}

/**
 * 从 manifest.capabilities 解析能力声明（能力面与技能内容分离，经 capabilityMap 映射为工具白名单）。
 *
 * 三态（真源 = tasks/待完成任务.md · CAP-TRISTATE-1）：
 *   - `undefined` = **未声明**（旧包无该字段 ⇒ 内置特权工具放行全部，向后兼容；池内 MCP 工具仍须角色挂载）；
 *   - `[]` = **显式空能力**（只给常驻工具，特权工具全关）；
 *   - 非空数组 = 白名单。
 * 🔴 `undefined` 与 `[]` 必须可区分——装配层任何 `?? []` 都会把「显式空」折叠成「未声明」→ 权限放大。
 */
function parseManifestCapabilities(capabilitiesNode: unknown): RolePackCapability[] | undefined {
  // 缺省（manifest 无该字段）⇒ 未声明；非数组（畸形）⇒ 按「显式空能力」处理（最收紧，不放大权限）
  if (capabilitiesNode === undefined) return undefined;
  if (!Array.isArray(capabilitiesNode)) return [];

  const capabilities: RolePackCapability[] = [];
  for (const item of capabilitiesNode) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const capability = record['capability'];
    if (typeof capability !== 'string' || capability.trim() === '') continue;
    const description = record['description'];
    capabilities.push({
      capability,
      description: typeof description === 'string' ? description : undefined,
    });
  }
  return capabilities;
}

/**
 * 解析包内工具声明（manifest.tools）并完成**装配期 IO 校验**（§8.2 / §8.9 R5-R8）。
 *
 * 分工（R8，两层不得越界）：形状与闭集已在 `validator.validateManifestTools` 校验（纯函数）；
 * 本函数只做只有 IO 才能做的事——脚本存在性、`realpath` 逃逸判定、运行时推断、内容 hash。
 *
 * 任一工具不合格 ⇒ **整包拒绝装载**（返回 `null`）：`impl.path` 逃逸包目录是安全事件
 * （§8.3「逃逸即装配 error，不是 warning」），半装载会让「包声明了什么」与「实际可用什么」漂移。
 *
 * @param packDir 角色包根目录（绝对路径）
 * @param toolsNode manifest.tools 原文（已通过 validator；undefined = 未声明）
 * @returns 解析后的工具列表；`undefined` = **未声明**（调用方不注入该键，与「显式声明空数组」可区分）；
 *          `null` = 装配失败（调用方跳过整包）
 */
async function parseManifestTools(
  packDir: string,
  toolsNode: unknown,
): Promise<RolePackTool[] | undefined | null> {
  if (toolsNode === undefined) return undefined;
  if (!Array.isArray(toolsNode)) return null; // validator 已报 error，正常不可达

  // 包根 realpath：逃逸判定必须以**真实路径**为基准（§8.9 R5：符号链接可绕过字面路径比对）
  let realPackRoot: string;
  try {
    realPackRoot = await realpath(packDir);
  } catch (err) {
    logger.error({ packDir, err }, '角色包 tools：包根 realpath 失败，拒绝装载');
    return null;
  }
  /** Windows 路径大小写归一（realpath 两侧都归一后再比对，防大小写差异误判逃逸） */
  const normalize = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

  const tools: RolePackTool[] = [];
  for (const item of toolsNode) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    const impl = record['impl'];
    if (typeof impl !== 'object' || impl === null || Array.isArray(impl)) return null;
    const declaredPath = (impl as Record<string, unknown>)['path'];
    if (typeof declaredPath !== 'string') return null;

    // ── 脚本真实路径解析（不存在 / 断链 ⇒ 拒绝整包） ──
    const absPath = join(packDir, declaredPath);
    let realScriptPath: string;
    try {
      realScriptPath = await realpath(absPath);
    } catch (err) {
      logger.error(
        { packDir, tool: record['name'], declaredPath, err },
        '角色包 tools：脚本文件不存在或无法解析，拒绝装载',
      );
      return null;
    }

    // ── 逃逸判定：realpath 后必须仍在包根内（rel === '' 表示脚本就是包根目录，同样非法） ──
    const relFromRoot = relative(normalize(realPackRoot), normalize(realScriptPath));
    if (relFromRoot === '' || relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) {
      logger.error(
        { packDir, tool: record['name'], declaredPath, realScriptPath },
        '角色包 tools：impl.path 逃逸包目录（realpath 后不在包根内），拒绝装载',
      );
      return null;
    }

    // ── 必须是普通文件（目录 / 设备文件不可执行） ──
    const st = await stat(realScriptPath).catch(() => null);
    if (!st?.isFile()) {
      logger.error(
        { packDir, tool: record['name'], declaredPath },
        '角色包 tools：impl.path 指向的不是普通文件，拒绝装载',
      );
      return null;
    }

    // ── 运行时推断（未知扩展名 = 不可执行 ⇒ 拒绝整包，不兜底 node） ──
    const runtime = inferRuntimeFromExt(extname(realScriptPath).toLowerCase());
    if (!runtime) {
      logger.error(
        { packDir, tool: record['name'], declaredPath },
        '角色包 tools：脚本扩展名无法推断运行时（支持 .js/.mjs/.cjs/.ts/.py/.sh/.bat/.cmd），拒绝装载',
      );
      return null;
    }

    // ── 内容 hash（批准记录绑定用）：脚本一改，旧批准自动失效（§8.1 #10） ──
    let scriptHash: string;
    try {
      scriptHash = sha256Fingerprint(await readFile(realScriptPath, 'utf-8'));
    } catch (err) {
      logger.error({ packDir, tool: record['name'], err }, '角色包 tools：脚本读取失败，拒绝装载');
      return null;
    }

    const parameters = record['parameters'] as RolePackTool['parameters'];
    // 收窄到 string：unknown 经「!== undefined」只收窄成 {} | null，进不了 includes 的 string 形参。
    // 非字符串（畸形值）与未声明同路 → 缺省 act，与 validator 拦下的口径一致。
    const group = typeof record['group'] === 'string' ? record['group'] : undefined;
    const readonly = record['readonly'];
    tools.push({
      name: String(record['name']),
      description: String(record['description']),
      // 缺省值归一在装配期完成（下游不再判缺省，避免两份 fail-closed 语义）
      // group 闭集**由 TOOL_GROUPS 派生不复制名单**（validator 同款）：手写
      // `'readonly' || 'orchestrate'` 会在新增第 4 组时静默把它折成 act——没有任何测试会红
      group:
        group !== undefined && (TOOL_GROUPS as readonly string[]).includes(group)
          ? (group as ToolGroup)
          : 'act',
      readonly: readonly === true,
      parameters,
      impl: {
        type: 'script',
        path: declaredPath,
        resolvedPath: realScriptPath,
        runtime,
        scriptHash,
      },
    });
  }
  return tools;
}

/**
 * 解析 rules 内容为规则字符串列表（rule 语义对齐，支持常见 markdown 写法）。
 *
 * 拆规则标准（保守、可预测、向前兼容）：
 *   - 列表行（- / * / 数字. ）→ 逐条规则（保留历史行为）；
 *   - 连续普通段落文本 → 整段合并为一条规则（段落是一个完整规则语义）；
 *   - 引用块（> ）→ 去 > 前缀后按段落处理（无空行分隔则并入相邻段落）；
 *   - 排除非规则内容：标题（# ）、代码块（``` 围栏）、HTML 注释、空行、分隔线、表格行。
 *
 * 确定性注入、装载时全量，不允许丢规则——无法识别的内容宁可并入最近的段落也不静默丢弃。
 */
function parseRules(content: string): string[] {
  if (!content) return [];
  const rules: string[] = [];
  // 段落累积缓冲：连续普通文本行合并为一条规则（保序）
  let paraBuffer: string[] = [];
  // 代码块围栏状态：围栏内的行跳过（不是规则）
  let inCodeBlock = false;

  /** 段落收尾：把累积的段落作为一条规则推入（保证"能识别的都不丢"） */
  const flushPara = (): void => {
    if (paraBuffer.length > 0) {
      // 段落内部多行用空格连接、压缩连续空白，保持单条语义
      const rule = paraBuffer.join(' ').replace(/\s+/g, ' ').trim();
      if (rule) rules.push(rule);
      paraBuffer = [];
    }
  };

  const lines = content.split('\n');
  for (const raw of lines) {
    const trimmed = raw.trim();

    // 代码块围栏：切换状态并收尾当前段落（围栏内行不作为规则）
    if (/^```/.test(trimmed)) {
      inCodeBlock = !inCodeBlock;
      flushPara();
      continue;
    }
    if (inCodeBlock) continue;

    // 非规则内容：空行 / HTML 注释 / 分隔线 / 表格行 → 段落边界
    if (
      trimmed === '' ||
      /^<!--/.test(trimmed) ||
      /^---+$/.test(trimmed) ||
      trimmed.startsWith('|')
    ) {
      flushPara();
      continue;
    }

    // 列表行（无序 -/* 或有序 n.）→ 逐条规则
    const listMatch = /^[-*]\s+(.+)$/.exec(trimmed) || /^\d+\.\s+(.+)$/.exec(trimmed);
    if (listMatch) {
      flushPara(); // 列表项前后是独立规则边界
      const rule = listMatch[1]?.trim() ?? '';
      if (rule) rules.push(rule);
      continue;
    }

    // 标题（# 至 ######）→ 段落边界（标题本身不是规则，其下内容继续解析）
    if (/^#{1,6}\s+/.test(trimmed)) {
      flushPara();
      continue;
    }

    // 普通段落 / 引用块：累积进段落缓冲（引用块去 > 前缀）
    paraBuffer.push(trimmed.replace(/^>\s?/, ''));
  }
  flushPara();
  return rules;
}

/**
 * 安全读取内容文件（persona / rules / 技能正文），失败按缺省返回空串（内容文件可选）。
 *
 * 外部可控内容装载进内存/上下文前统一限长，对齐 toolExecutor 外部内容防护；
 * 长度上限 SSOT 在 utils/fileSafe.DEFAULT_MAX_CONTENT_LEN（与全局技能共用）。
 *
 * @param filePath 文件绝对路径
 * @param maxLen 最大长度（字符），超限截断
 */
async function readContentSafe(
  filePath: string,
  maxLen = DEFAULT_MAX_CONTENT_LEN,
): Promise<string> {
  // 读取与截断收口于 fileSafe.readFileCapped（SSOT，与全局技能共用）；
  // 本包装只负责角色包语义：失败降级为空串 + 告警（内容文件可选）
  const content = await readFileCapped(filePath, maxLen);
  if (content === null) {
    getLogger().warn({ file: filePath }, '角色包内容文件读取失败，按缺省处理');
    return '';
  }
  return content;
}

/**
 * 会议团队上下文块文案（纯函数；`buildTeamContextBlock` 委托本函数）。
 *
 * **how 单源纪律**：状态取值（done/blocked）与标注方法属「工具用法」，唯一真源 =
 * `task_table_update` 工具描述（builtinTools.ts）；本函数只承载**会议场景编排**
 * （何时增项 / 何时声明 rolePack / 何时回到组长视角），不复述工具用法——
 * 与 PLAN_NUDGE_PROMPT 同构（when/what 在此，how 指向描述）。守卫见 builtinTools.test。
 */
export function buildTeamContextBlockText(leader: string, members: readonly string[]): string {
  return (
    `【小组会议角色（组长：${leader}；组员：${members.join(' / ')}）】` +
    `用户以「小组会议：主题」发起时，系统不自动预置完整流程，但已确定性预置骨架任务表` +
    `（组长开场 → 每位组员各一项发言 → 汇总），你只需按骨架逐项执行；` +
    `如需追加讨论轮次可自行用 task_table_write 增项，并在此项声明 rolePack=对应组员` +
    `（执行到该项时切换为该组员视角作答）；汇总项到达后不声明 rolePack（回到组长视角收尾）。` +
    `每完成一个任务项即标记该任务项状态（状态取值与操作方法见 task_table_update 工具描述）。` +
    `禁止用 write_file 创建或修改任务表文件（如 .memora/task-table.md）——任务表只能经 task_table_write 建表。`
  );
}

/**
 * 角色包管理器
 */
export class RolePackManager extends ConfigResourceManager<RolePack> {
  /** 激活角色包变更监听（订阅语义，可多个；各自收 (from, to)，按注册序通知） */
  private readonly onActiveChangedListeners: Array<
    (from: string | null, to: string | null) => void
  > = [];
  /** 切换锁定触发回调（宿主据此展示「角色切换已锁定 2 分钟」提示） */
  private onSwitchLocked: ((reason: string, lockedSeconds: number) => void) | null = null;
  /** 当前激活的角色包名 */
  private activePackName: string | null = null;
  /** 角色切换时间戳列表（用于时间窗口缓冲） */
  private switchTimestamps: number[] = [];
  /** 缓冲区开关（30s 内 5 次切换后锁定） */
  private switchLocked = false;
  /** 锁定恢复计时器 */
  private unlockTimer: ReturnType<typeof setTimeout> | null = null;
  /** 锁定自动恢复时间戳（ms epoch） */
  private unlockAt: number | null = null;

  /** 时间窗口：30 秒 */
  private static readonly SWITCH_WINDOW_MS = 30_000;
  /** 窗口内最大切换次数：5 次 */
  private static readonly MAX_SWITCHES_IN_WINDOW = 5;
  /** 锁定后自动恢复时间：2 分钟 */
  private static readonly AUTO_UNLOCK_MS = 120_000;

  /** 宿主装配级兜底角色覆盖（§4.6：覆盖值须存在，否则回退内核常量 BUILTIN_FALLBACK_PACK） */
  private builtinFallbackRole: string | null = null;

  /** 组（宿主装配级）：组长角色包 + 组员名单（会议名单容器，非选择对象） */
  private rolePackTeams: readonly RolePackTeam[] = [];

  /**
   * 本轮表层装配视角（会议机制）：任务项级临时覆盖（persona/rules/skills 换、键不换）。
   * 仅在本轮 prepare 生效，用完即回——非会议/越界时置 null 回落 activePack；不改 activePack。
   */
  private roundAssemblyRole: string | null = null;

  /**
   * 额外角色包目录清单（loadExtraDir 注入时登记，值 = 档位）。
   *
   * Map 的插入序 = 加载顺序 = 覆盖顺序（宿主按 user → project 登记）；重扫时按此序重建，
   * 避免「项目包先被注入、用户包再把它挤掉」的错序。
   */
  private readonly extraDirs = new Map<string, RolePackExtraTier>();

  /** 每个额外目录包名 → 来源目录（幂等判据：同目录重复扫描才跳过） */
  private readonly extraPackDirs = new Map<string, string>();

  /**
   * 已被额外目录覆盖的内置角色包名（含「项目覆盖用户」的接力结果）。
   *
   * 覆写基类 `isUserOverride`：reload 扫描回同名内置版时必须剔除，否则默认「磁盘赢」
   * 会把用户级/项目级包挤掉（这是同名策略反转的另一半，只改 loadExtraDir 不够）。
   */
  private readonly extraOverrides = new Set<string>();

  /** 最近一次 loadExtraDir / resync 的同名处置记录（可观测出口，不许静默） */
  private lastConflicts: ExtraPackConflict[] = [];

  /**
   * @param configDir 配置目录（角色包在 <configDir>/role-packs/ 下）
   */
  constructor(configDir?: string) {
    super(configDir, 'role-packs');
  }

  /**
   * 设置宿主装配级兜底角色覆盖（可选）：须指向存在的角色包，覆盖值不存在时回退内核常量。
   * 由装配层在 load() 前调用（AgentOptions.builtinFallbackRole）。
   */
  setBuiltinFallbackRole(role: string | null): void {
    this.builtinFallbackRole = role;
  }

  /**
   * 设置组数据（宿主装配级，会议名单容器）：组长角色包 + 组员名单。
   * 数据归宿主（用户级持久化），内核仅装配时校验（validateTeams）；组员仅会议参与，不用于日常。
   */
  setRolePackTeams(teams: readonly RolePackTeam[]): void {
    this.rolePackTeams = teams;
  }

  /**
   * 获取当前 activePack 作为组长的队伍（供宿主 UI 消费的只读快照）。
   * SSOT 出口：宿主拿 team 数据的唯一公共方法，不绕过内核直接读 globalState。
   * 内部成员名单走 activeTeamMembers 截断 + 缺员过滤（会议消费端约束：超限不参与、
   * 缺员不可参会），保证宿主看到的参与名单与内核会议实际消费一致。
   *
   * @returns 队伍快照（组长 + 有效组员）；activePack 非组长或无队伍时返回 null
   */
  getActiveTeam(): RolePackTeam | null {
    if (!this.activePackName) return null;
    const team = this.rolePackTeams.find((t) => t.leader === this.activePackName);
    if (!team) return null;
    return { leader: team.leader, members: [...this.activeTeamMembers] };
  }

  /**
   * 按组长名取队伍快照（run_team_meeting 等任意组解析入口，SSOT 与 getActiveTeam 同口径）。
   *
   * 与 getActiveTeam 的区别：不依赖当前激活角色，显式按组名称解析（组名 = 组长的角色包名）。
   * 组员名单同样经 MAX_TEAM_MEMBERS 截断 + 缺员过滤（同 effectiveMembers 单一实现，
   * 会议任务项不为已卸载角色包建空转发言项）。
   *
   * @param group 组名（= 组长的角色包名）
   * @returns 队伍快照（组长 + 有效组员）；未找到该组时返回 null
   */
  getTeam(group: string): RolePackTeam | null {
    if (!group) return null;
    const team = this.rolePackTeams.find((t) => t.leader === group);
    if (!team) return null;
    return { leader: team.leader, members: this.effectiveMembers(team) };
  }

  /**
   * 组数据校验（装载后执行）：组长身份唯一 / 成员名单非空 / 引用悬空 / 组长组员互斥 → warning（不阻塞装载）。
   * 组员失效 → 会议时缺员跳过（resolveRoundAssemblyRole 内判定）；组长失效 → 该组失效（仅影响会议）。
   */
  private validateTeams(): void {
    const leaderCount = new Map<string, number>();
    for (const team of this.rolePackTeams) {
      if (team.members.length === 0) {
        getLogger().warn(
          { leader: team.leader },
          '组员名单为空，组不成立（仅影响会议，不影响日常）',
        );
      }
      if (!this.items.some((p) => p.meta.name === team.leader)) {
        getLogger().warn(
          { leader: team.leader },
          '组组长引用的角色包不存在（悬空引用，该组失效仅影响会议）',
        );
      }
      if (team.members.includes(team.leader)) {
        getLogger().warn(
          { leader: team.leader },
          '组长与组员身份互斥：组员名单含组长（互斥校验提示，不阻塞装载；会议解析时组长身份恒优先）',
        );
      }
      for (const member of team.members) {
        if (!this.items.some((p) => p.meta.name === member)) {
          getLogger().warn(
            { leader: team.leader, member },
            '组员引用的角色包不存在（悬空引用，会议时缺员跳过）',
          );
        }
      }
      if (team.members.length > MAX_TEAM_MEMBERS) {
        getLogger().warn(
          { leader: team.leader, count: team.members.length, max: MAX_TEAM_MEMBERS },
          '组员数量超上限（队长 1 + 组员 ≤ 4 = 5 人组）：超出部分不参与会议（仅影响会议）',
        );
      }
      leaderCount.set(team.leader, (leaderCount.get(team.leader) ?? 0) + 1);
    }
    for (const [leader, count] of leaderCount) {
      if (count > 1) {
        getLogger().warn({ leader, count }, '组长身份不唯一：一个角色包只能是一个组的组长');
      }
    }
  }

  /**
   * 设置本轮表层装配视角（会议机制）：任务项级临时覆盖。
   * 由 prepare 期按 active 任务项 rolePack 解析结果设置；非会议/越界 → null（回落 activePack）。
   */
  setRoundAssemblyRole(role: string | null): void {
    this.roundAssemblyRole = role;
  }

  /** 本轮表层装配视角（会议机制）：非会议返回 null（回落 activePack） */
  get roundAssemblyPerspective(): string | null {
    return this.roundAssemblyRole;
  }

  /**
   * 会议组员的**唯一消费入口**（SSOT 收口）：当前激活角色作为组长时的会议组员名单，超限截断至
   * `MAX_TEAM_MEMBERS` 名 + 缺员过滤（名单输出 = 实际可参会者）。
   *
   * 截断与缺员过滤只发生在消费端——`rolePackTeams` 存储保持原样（超限数据不裁切、幽灵组员
   * 不摘除，宿主读期检测标注，用户可自行修正），因此「受损仅影响会议、不静默改用户数据」
   * 的语义成立。所有会议消费点（装配角色解析 / 上下文块 / 会议任务项）必须走本 getter，
   * 禁止直连 `team.members`，否则「超出部分不参与会议 / 缺员不可参会」即成假契约。
   */
  private get activeTeamMembers(): readonly string[] {
    if (!this.activePackName) return [];
    const team = this.rolePackTeams.find((t) => t.leader === this.activePackName);
    return team ? this.effectiveMembers(team) : [];
  }

  /**
   * 有效参会名单（单一实现，消费端视图）：截断至 `MAX_TEAM_MEMBERS` 后过滤缺员组员。
   *
   * 缺员 = 组员引用的角色包已卸载（内置包收紧无删除事件 / 用户包目录被清理等），
   * 该组员不可参会，从名单输出中剔除（buildMeetingPlanSkeleton 不为其建发言项）。
   * 存储不裁切——幽灵引用的「提示用户清理/修复」由宿主读期检测承担，内核只保证
   * 「输出即实际参会」这一个消费语义（与 resolveRoundAssemblyRole 的缺员跳过兜底同口径）。
   */
  private effectiveMembers(team: RolePackTeam): readonly string[] {
    return team.members
      .slice(0, MAX_TEAM_MEMBERS)
      .filter((m) => this.items.some((p) => p.meta.name === m));
  }

  /**
   * 会议机制：解析本轮表层装配角色（范围校验前置，防 LLM 幻觉角色名）。
   * rolePack 必须 ∈ {组长(activePack)} ∪ {组员}；越界 → 忽略该覆盖 + warning 返回 null；
   * 组员角色包不存在（缺员）→ 跳过 + warning 返回 null。
   *
   * @param declared 任务项声明的 rolePack（无声明 = 非会议，返回 null）
   * @returns 有效覆盖角色名；无覆盖/越界/缺员返回 null
   */
  resolveRoundAssemblyRole(declared: string | undefined): string | null {
    if (!declared) return null;
    // 组长（activePack）恒有效
    if (declared === this.activePackName) return declared;
    // 组员：须在「组长 == activePack」的会议名单内（超限部分已被截断，不参与会议），且角色包存在
    const isMember = this.activeTeamMembers.includes(declared);
    if (isMember) {
      if (this.items.some((p) => p.meta.name === declared)) return declared;
      getLogger().warn(
        { declared, active: this.activePackName },
        '会议任务项声明的组员角色包不存在（缺员），忽略该覆盖',
      );
      return null;
    }
    getLogger().warn(
      { declared, active: this.activePackName },
      '会议任务项声明越界：rolePack 必须 ∈ {组长} ∪ {组员}，忽略该覆盖',
    );
    return null;
  }

  /**
   * 技能加载目标角色（会议机制）：packName 显式指定优先 → 本轮装配视角（会议）→ 激活角色包。
   * 会议内 skills 加载跟随任务项角色（组员技能正文读得到），键/工具面仍恒为 activePack。
   */
  private resolveSkillTarget(packName?: string): string | null {
    return packName ?? this.roundAssemblyRole ?? this.activePackName;
  }

  /**
   * 构建「组长 + 组员名单」上下文块（会议机制实施前提②：组/成员清单暴露给 LLM，防编造角色名）。
   * 仅当 activePack 是某个组的组长且名单非空时产出；非组长返回空串（不注入）。
   *
   * 文案正文在模块级 buildTeamContextBlockText（纯函数，供 how 单源守卫直测；本方法只做前置守卫）。
   * 文案指挥 LLM 用 `task_table_write` 自主建表（确定性骨架预置见模块级纯函数
   * buildMeetingPlanSkeleton，由 seed/prepare.ts 直调，二者互补：骨架补首轮确定性，
   * 文案约束 LLM 后续走 task_table 单通道）：
   * 明确组员发言任务项需声明 `rolePack` 以触发表层装配切换，汇总任务项不声明回到组长视角；
   * 并显式禁止用 write_file 模拟任务表（write_file 写 `.memora/task-table.md`
   * 伪建表会绕过 PlanItem 通道，导致顶部任务板不渲染）。
   */
  buildTeamContextBlock(): string {
    if (!this.activePackName) return '';
    const members = this.activeTeamMembers;
    if (members.length === 0) return '';
    return buildTeamContextBlockText(this.activePackName, members);
  }

  // ── 生命周期 ──────────────────────────────────────

  /**
   * 启动加载：扫描含 manifest.json 的角色包文件夹（覆盖基类 loadItems——基类只支持单文件扫描，生命周期其余仍复用基类）。
   * 默认激活路径 = §4.1 单链：activePack（宿主注入）→ 兜底包（builtinFallbackRole ?? BUILTIN_FALLBACK_PACK）。
   */
  async load(activePack?: string): Promise<number> {
    const count = await this.scanRolePacks();
    this.validateTeams();
    if (activePack && this.items.some((p) => p.meta.name === activePack)) {
      this.setActivePackName(activePack);
    } else {
      if (activePack) {
        logger.warn({ activePack }, '激活角色包不存在，落兜底包');
      }
      this.activateFallback();
    }
    logger.info({ count, active: this.activePackName }, '角色包加载完成');
    return count;
  }

  /**
   * 重载角色包：统一重扫全部来源 + 保持激活态；激活包被删 → 落兜底包（§4.1 单链）。
   *
   * 与基类 reload 的差异：基类只扫 configDir，本类还需把额外目录（用户级 + 项目级）的
   * 磁盘变化重新读进来（新增 / 改名 / 删除 / 内容修改）。重扫序与 resyncUserPacks 共用
   * rescanAllSources（唯一实现）——运行时注入项由该重扫序按已登记目录重新注入，不会丢失。
   */
  async reload(): Promise<number> {
    const oldActiveName = this.activePackName;
    await this.rescanAllSources();
    const count = this.items.length;

    // 保持当前激活角色包（若仍存在）；否则落兜底包
    if (oldActiveName) {
      const found = this.items.find((p) => p.meta.name === oldActiveName);
      if (found) {
        this.setActivePackName(found.meta.name);
      } else {
        this.activateFallback();
        logger.warn(
          { oldActive: oldActiveName, newActive: this.activePackName },
          '激活角色包已被删除，落兜底包',
        );
      }
    } else {
      this.activateFallback();
    }

    logger.info({ count, active: this.activePackName }, '角色包已重载');
    return count;
  }

  /**
   * §4.1 单链兜底：激活兜底包（builtinFallbackRole ?? BUILTIN_FALLBACK_PACK）。
   * 兜底包运行时缺失（用户手动删文件）→ 无 persona 继续运行 + warning（§7 降级优先，不装配失败）。
   */
  private activateFallback(): void {
    const fallback =
      this.builtinFallbackRole && this.items.some((p) => p.meta.name === this.builtinFallbackRole)
        ? this.builtinFallbackRole
        : BUILTIN_FALLBACK_PACK;
    if (this.items.some((p) => p.meta.name === fallback)) {
      this.setActivePackName(fallback);
    } else {
      getLogger().warn(
        { fallback },
        '兜底角色包运行时缺失（构建期应拦截），无 persona 继续运行（降级优先）',
      );
      this.setActivePackName(null);
    }
  }

  /** 扫描角色包目录：每个子目录为一个角色包，须含 manifest.json；manifest.name 优先于文件夹名 */
  private async scanRolePacks(): Promise<number> {
    const dir = resolveSubdir(this.configDir, this.subdir);
    if (!dir) {
      this.items = [];
      return 0;
    }
    this.items = await this.buildFromDir(dir);
    return this.items.length;
  }

  /**
   * 扫描角色包目录但只返回扫描结果（不改写 items）：供 reload 复用 retainRuntimeItems 合并逻辑。
   * 与 scanRolePacks 的差异：scanRolePacks 直接替换 items（load 场景），本方法返回纯扫描数组
   * （reload 场景还需与运行时注入项合并，不能整体覆盖）。
   */
  private async scanRolePacksForReload(): Promise<RolePack[]> {
    const dir = resolveSubdir(this.configDir, this.subdir);
    if (!dir) return [];
    return this.buildFromDir(dir);
  }

  /** 从角色包目录构建条目列表（仅文件夹形态） */
  // 返回类型钉死 `packageRoot: string`：内置 / 用户 / 项目 / reload 四条路径都经 buildFromDir，
  // 任何一条漏填包根都会在 typecheck 层暴露（不等宿主复制时报「缺包根」）
  private async buildFromDir(dir: string): Promise<(RolePack & { packageRoot: string })[]> {
    let entries: string[];
    try {
      // 不先 `access(dir)` 探测：Electron 的 asar fs patch 对**目录**的 access 恒报 ENOENT
      // （文件正常），打包态会把存在的内置角色包目录判成不存在、静默扫到 0 个包（DSK-169 首打实测）。
      // 按字典序排序，保证扫描顺序确定性（避免文件系统依赖）
      entries = (await readdir(dir))
        .filter((f) => !f.startsWith('.') && !f.startsWith('_') && !EXCLUDED_FILES.has(f))
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    } catch {
      getLogger().debug({ dir }, '角色包目录不存在，跳过');
      return [];
    }

    const map = new Map<string, RolePack & { packageRoot: string }>();
    for (const entry of entries) {
      const fullPath = join(dir, entry);
      try {
        const st = await stat(fullPath);
        if (!st.isDirectory()) continue; // 仅文件夹形态
        const pack = await this.parseManifestPack(fullPath, entry);
        if (pack) map.set(pack.name, pack);
      } catch (err) {
        getLogger().warn({ entry, err }, '扫描角色包失败');
      }
    }
    return Array.from(map.values());
  }

  /** 解析单个角色包（manifest.json + 独立内容文件），失败返回 null */
  // 返回类型钉死 `packageRoot: string`（编译期构造点守卫）：所有扫描路径都经此，漏填即 typecheck 红
  private async parseManifestPack(
    packDir: string,
    fallbackName: string,
  ): Promise<(RolePack & { packageRoot: string }) | null> {
    const manifestPath = join(packDir, 'manifest.json');

    // 读取并解析 manifest.json
    let manifest: Record<string, unknown>;
    try {
      const manifestRaw = await readFile(manifestPath, 'utf-8');
      // manifest.json 必须完整解析不可截断，超限直接跳过装载（防超大 JSON 撑爆内存）
      if (manifestRaw.length > MAX_MANIFEST_LEN) {
        getLogger().warn(
          { manifestPath, size: manifestRaw.length, max: MAX_MANIFEST_LEN },
          'manifest.json 超出大小上限，跳过该角色包',
        );
        return null;
      }
      // 防御：VSCode 等编辑器保存 JSON 时可能加 UTF-8 BOM（U+FEFF），Node.js JSON.parse 不认
      manifest = JSON.parse(manifestRaw.replace(/^\uFEFF/, '')) as Record<string, unknown>;
    } catch (err) {
      getLogger().warn({ manifestPath, err }, 'manifest.json 读取或解析失败，跳过该角色包');
      return null;
    }

    // 接入格式校验器——error 级拒绝装载，与 manifest 解析失败同一失败语义（跳过 + warn），
    // 杜绝「校验了却不拦」的折衷：带 error 的角色包不该进系统。
    // warning 级仍装载，issues 全量透进装配（见文末健康徽章）。
    const validation = validateManifest(manifest);
    if (!validation.valid) {
      const errors = validation.issues.filter((i) => i.severity === 'error');
      getLogger().warn(
        { file: manifestPath, errors: errors.map((e) => e.message) },
        '角色包校验未通过（error 级），跳过装载',
      );
      return null;
    }

    // 解析元数据（manifest 唯一权威）
    const str = (v: unknown): string | undefined =>
      typeof v === 'string' ? v : v === undefined || v === null ? undefined : String(v);
    const meta: RolePackMeta = {
      name: str(manifest['name']) ?? fallbackName,
      displayName: str(manifest['displayName']),
      description: str(manifest['description']),
      version: str(manifest['version']),
      author: str(manifest['author']),
      formatVersion: str(manifest['formatVersion']) ?? DEFAULT_FORMAT_VERSION,
      interactionType: manifest['interactionType'] === 'companion' ? 'companion' : 'tool_assistant',
      // 角色包工种（工具面判据）：**未声明保持 undefined**（「未声明 ⇒ 不产生组限制」依赖这个区分）。
      // 显式非法值已在上游被 validator 以 INVALID_KIND error 拦下（error 级包进不了这里），
      // 故此处只做「合法值透传 + 未声明留空」——不是「静默容错」，拦截职责在 validator。
      kind:
        manifest['kind'] === 'assistant'
          ? 'assistant'
          : manifest['kind'] === 'work'
            ? 'work'
            : undefined,
      aiIdentityDisclosure: manifest['aiIdentityDisclosure'] === false ? false : true,
      // 未成年人保护为强制项（非可配置）：恒为 'required'，与 validator「仅支持 required」一致；
      // validator 对显式非法值（非 'required'）记 error、阻塞装载；缺省时 validator 放行，
      // 内核在此恒置 'required' 补齐缺省（强制手段是内核恒定取值，缺省不依赖 validator 拦截）。
      minorProtection: 'required',
      // 接手衔接提示词（自洽声明，宿主 prefill；空白视为未声明）
      handoffPrompt: parseHandoffPrompt(manifest['handoffPrompt']),
    };

    // 解析 L2 策略
    const strategy = parseStrategyNode(manifest['strategy']);

    // 内容文件约定俗成固定文件名（消除 manifest 路径声明，避免路径写错静默丢内容）
    // persona 需解析 frontmatter 提取 traits，正文仅取 body 部分
    const rawPersonaContent = await readContentSafe(join(packDir, DEFAULT_PERSONA_FILENAME));
    const { body: personaBody } = parseFrontmatter(rawPersonaContent);
    const personaContent = personaBody;
    const traits = parseTraits(rawPersonaContent);
    const rulesContent = await readContentSafe(join(packDir, DEFAULT_RULES_FILENAME));
    const rules = parseRules(rulesContent);

    // 内嵌技能：目录动态扫描 + frontmatter（manifest.skills 可选过滤；新增技能只写文件）
    const skills = await scanPackSkills(packDir, manifest['skills']);

    // 装载时预缓存技能正文（与全局技能一致，消除 readSkillContent 磁盘 IO）
    const skillsWithContent = await Promise.all(
      skills.map(async (skill) => {
        if (!skill.file) return { ...skill, content: null };
        const skillAbsPath = join(packDir, skill.file);
        try {
          const content = await readContentSafe(skillAbsPath);
          return { ...skill, content };
        } catch {
          return { ...skill, content: null };
        }
      }),
    );

    // 能力声明（顶层数组，能力面与技能内容分离）
    const capabilities = parseManifestCapabilities(manifest['capabilities']);

    // 包内工具（§8）：形状已被 validator 拦下，这里做装配期 IO 校验（存在性 / 逃逸 / hash）。
    // 失败 ⇒ 整包拒绝装载：逃逸包目录是安全事件，半装载会让「声明了什么」与「能用什么」漂移。
    const tools = await parseManifestTools(packDir, manifest['tools']);
    if (tools === null) {
      getLogger().error({ file: manifestPath }, '角色包 tools 装配失败，跳过装载');
      return null;
    }

    // companion 内容红线：正文在独立内容文件，由装载方读取后检测
    if (meta.interactionType === 'companion') {
      const redline = checkCompanionContentRedline(personaContent + rulesContent);
      if (redline.length > 0) {
        getLogger().error(
          { file: manifestPath, errors: redline.map((i) => i.message) },
          'companion 角色包触发内容红线，拒绝装载',
        );
        return null;
      }
    }

    // 内容正文：persona（无 persona 时为空串）
    const content = personaContent;

    // 预计算装配结果并缓存（角色包装载后不可变，缓存安全）
    // 标注交集类型：漏填 packageRoot 即编译期报错（构造点守卫）
    const pack: RolePack & { packageRoot: string } = {
      // ConfigResource 约束字段
      name: meta.name,
      content,
      filePath: manifestPath,
      // 包根 = manifest 所在目录；宿主据此整目录复制，禁止按 filePath 反推
      packageRoot: dirname(manifestPath),
      // 角色包特有字段
      meta,
      personaContent,
      traits,
      rules,
      skills: skillsWithContent,
      capabilities,
      tools,
      strategy,
    };
    // 预计算装配结果（mergeStrategy + personaPrompt 构建）
    const cachedAssembly = assembleRolePack(pack);
    // 健康徽章数据源：把 validateManifest 全量 issues（含 warning）透进装配，
    // 宿主据此叠加徽章/问题列表；上方校验块只记 error 日志。
    const assemblyWithIssues: RolePackAssembly = {
      ...cachedAssembly,
      validationIssues: validation.issues,
    };
    return { ...pack, _cachedAssembly: assemblyWithIssues };
  }

  // ── 角色包管理 ────────────────────────────────────

  /** 当前激活的角色包名 */
  get activeName(): string | null {
    return this.activePackName;
  }

  /**
   * 注册激活角色包变更监听：每次激活状态实际变化（切换 / 默认激活 / 回退）时回调。
   *
   * 订阅语义：可注册多个监听者（如宿主设置面板桥 + 角色挂载对账），按注册顺序全部通知；
   * 单个监听者抛错不影响其余（逐个 try/catch）。
   * @param handler 收到（from, to）；to 为 null 表示激活被清空；同名不变不触发
   */
  onRolePackActivated(handler: (from: string | null, to: string | null) => void): void {
    this.onActiveChangedListeners.push(handler);
  }

  /**
   * 注册切换锁定触发监听：30s 窗口内第 5 次切换即触发锁定（`>= MAX_SWITCHES_IN_WINDOW`
   * 判据，5 是上限而非「超过 5 才锁」；2 分钟自动恢复）。
   * @param handler 收到（reason, lockedSeconds）；reason 为锁定原因描述
   */
  onRolePackSwitchLocked(handler: (reason: string, lockedSeconds: number) => void): void {
    this.onSwitchLocked = handler;
  }

  /** 返回 parseManifestPack 时预缓存的 Assembly，避免重复 mergeStrategy + personaPrompt 构建；无激活返回 null */
  getActive(): RolePackAssembly | null {
    if (!this.activePackName) return null;
    const pack = this.items.find((p) => p.meta.name === this.activePackName);
    return pack?._cachedAssembly ?? null;
  }

  /** 当前激活角色包的规则列表（设定记忆归角色包后，规则以角色包为准）；无激活返回空数组 */
  getActiveRules(): readonly string[] {
    if (!this.activePackName) return [];
    const pack = this.items.find((p) => p.meta.name === this.activePackName);
    return pack?.rules ?? [];
  }

  /** 按名称获取预缓存的装配结果，不存在返回 null */
  get(name: string): RolePackAssembly | null {
    const pack = this.items.find((p) => p.meta.name === name);
    return pack?._cachedAssembly ?? null;
  }

  /** 激活指定角色包（30s 内第 5 次切换即锁定 2 分钟防抖，避免状态抖动）；锁定或不存在返回 false */
  activate(name: string): boolean {
    // 幂等短路（SSOT）：同包重复激活是 no-op——无回调、无副作用，不应消耗切换限流配额。
    // 「激活目标 == 当前激活」这一事实归属操作本身（而非门面），保证原生 API 与门面语义一致。
    if (this.activePackName === name) {
      return true;
    }

    // 缓冲区检查（限流保护，非错误）
    if (this.switchLocked) {
      logger.info({ name }, '角色包切换已锁定（30s 内已满 5 次），保持当前');
      return false;
    }

    const found = this.items.find((p) => p.meta.name === name);
    if (!found) {
      logger.warn({ name }, '角色包不存在，激活失败');
      return false;
    }

    // 记录切换时间戳并判定是否达到锁定阈值
    const now = Date.now();
    this.switchTimestamps.push(now);
    const windowStart = now - RolePackManager.SWITCH_WINDOW_MS;
    this.switchTimestamps = this.switchTimestamps.filter((t) => t > windowStart);

    if (this.switchTimestamps.length >= RolePackManager.MAX_SWITCHES_IN_WINDOW) {
      this.switchLocked = true;
      this.unlockAt = now + RolePackManager.AUTO_UNLOCK_MS;
      const lockedSeconds = Math.round(RolePackManager.AUTO_UNLOCK_MS / 1000);
      const lockReason = `30s 内 ${this.switchTimestamps.length} 次切换，限流锁定 ${lockedSeconds}s`;
      this.unlockTimer = setTimeout(() => {
        this.switchLocked = false;
        this.unlockAt = null;
        this.unlockTimer = null;
        this.switchTimestamps = [];
        logger.info('角色包切换锁已自动恢复');
      }, RolePackManager.AUTO_UNLOCK_MS);
      logger.warn('角色包切换过于频繁，已锁定 2 分钟');
      // 触发锁定回调：宿主据此展示锁定提示
      this.onSwitchLocked?.(lockReason, lockedSeconds);
    }

    this.setActivePackName(name);
    logger.info({ name }, '角色包已激活');
    return true;
  }

  /** 统一激活态赋值：实际变化时逐个通知激活监听（宿主同步 UI/记忆标题、重算角色挂载） */
  private setActivePackName(next: string | null): void {
    const prev = this.activePackName;
    this.activePackName = next;
    if (prev !== next) {
      for (const handler of this.onActiveChangedListeners) {
        try {
          handler(prev, next);
        } catch (err) {
          logger.warn({ err, from: prev, to: next }, '角色包激活回调执行失败');
        }
      }
    }
  }

  /** 角色切换锁定状态；unlockAt 为自动恢复时间戳（ms epoch），未锁定 null */
  getSwitchLockStatus(): { locked: boolean; unlockAt: number | null } {
    return { locked: this.switchLocked, unlockAt: this.unlockAt };
  }

  /** 当前激活角色包的 traits，无则 undefined */
  getActiveTraits(): Record<string, number> | undefined {
    if (!this.activePackName) return undefined;
    const pack = this.items.find((p) => p.meta.name === this.activePackName);
    return pack?.traits;
  }

  /** 清理资源：清除切换防抖锁计时器，防止关闭后回调触发 */
  close(): void {
    if (this.unlockTimer) {
      clearTimeout(this.unlockTimer);
      this.unlockTimer = null;
      this.switchLocked = false;
      this.unlockAt = null;
      this.switchTimestamps = [];
    }
  }

  /** 所有角色包元数据摘要列表 */
  listMeta(): RolePackMeta[] {
    return this.items.map((p) => p.meta);
  }

  // ── 基类抽象方法实现 ──────────────────────────────

  /**
   * 基类抽象实现：本管理器用自建扫描（parseManifestPack/buildFromDir）覆盖了
   * loadItems/reload，不用基类单文件扫描，恒返回 null 以满足抽象约束。
   */
  protected async createEntry(_entry: ScannedMarkdownEntry): Promise<RolePack | null> {
    // 角色包不用基类的单文件扫描，返回 null 跳过
    return null;
  }

  // ── 系统提示 ──────────────────────────────────────

  /**
   * 构建 system prompt 的角色包段：personaPrompt + L1 技能清单（渐进披露）；name 缺省用当前激活包
   *
   * @param name 角色包名（缺省 = 当前激活包）
   * @param options 装配开关（子会话专用；父会话不传 ⇒ 行为与既有完全一致）
   *   - `includeSkills=false`：不追加 L1 内嵌技能清单（子会话只保留全局技能，v1 定案）；
   *   - `suppressFollowupAsk=true`：用不含「主动提问规则」的基础段（子会话禁用 ask_user，
   *     保留该规则只会引导它调用一个不可见工具）。
   */
  buildSystemPrompt(
    name?: string,
    options?: { includeSkills?: boolean; suppressFollowupAsk?: boolean },
  ): string {
    const targetName = name ?? this.activePackName;
    if (!targetName) return '';
    const pack = this.items.find((p) => p.meta.name === targetName);
    if (!pack) return '';
    // 使用预缓存的 Assembly，避免重复构建
    const assembly = pack._cachedAssembly ?? assembleRolePack(pack);
    // 提问规则抑制：取**同源基础段**（不是对成品 prompt 做字符串切割，正文含同名标题也不会误伤）
    const personaPrompt = options?.suppressFollowupAsk
      ? assembly.personaBasePrompt
      : assembly.personaPrompt;
    // 子会话不注入角色包内嵌技能清单（缺失时也直接返回 persona，不再拼接技能块）
    if (options?.includeSkills === false) return personaPrompt;

    const skills = assembly.skills.filter((s) => s.name || s.file);
    const skillCount = skills.length;

    // L1 阈值保护（token 经济性）：
    //   ≤ 30 技能：完整 L1（name + full description + L3 tag）
    //   31-50 技能：压缩 L1（name + 20 字摘要）
    //   > 50 技能：切换 list_skills 工具动态查询，不在 system prompt 枚举
    // 计数口径（S1a）：当前装配视角下可见的技能数——包内侧 = assembly.skills（此处 skillCount），
    // 与全局技能侧 listAvailable() 产出同口径定义（阈值常量 JSDoc 为唯一说明处）
    if (skillCount > L1_LIST_TOOL_THRESHOLD) {
      return (
        personaPrompt +
        `\n\n【可用技能（${skillCount} 个，数量较多，使用 list_skills 工具查询具体清单）】`
      );
    }

    const compressed = skillCount > L1_COMPRESSED_THRESHOLD;
    const listed = skills
      .map((s) => {
        const fallbackName = s.file ? this.deriveSkillNameFromFile(s.file) : undefined;
        // SSOT: 使用 SkillManager.formatSkillForPrompt 统一格式化，压缩逻辑由 compress 参数控制
        return SkillManager.formatSkillForPrompt(s, fallbackName, compressed);
      })
      .filter(Boolean);

    const modeNote = compressed
      ? '（技能较多，描述已压缩至 20 字，可用 read_skill 读取完整正文）'
      : '（按需调用 read_skill 读取正文）';
    const skillListBlock =
      listed.length > 0 ? `\n\n【可用技能（渐进披露 L1）${modeNote}】\n${listed.join('\n')}` : '';

    return personaPrompt + skillListBlock;
  }

  /**
   * 枚举激活角色包的内嵌技能（渐进披露 L1 清单来源，供宿主技能三源聚合展示）。
   * 技能加载跟随本轮装配视角（会议内 = 任务项角色；非会议 = activePack）。
   * name 缺省时按文件名去扩展名推导；无装配角色返回空数组。SSOT：技能清单只由
   * 角色包自身持有，宿主不重复扫描目录。
   */
  listSkills(): Array<{
    name: string;
    description?: string;
    displayName?: string;
    /** 正文体量（字符数）：仅 UI 成本提示用，不作为预算判据；正文未缓存时省略 */
    contentChars?: number;
  }> {
    const target = this.resolveSkillTarget();
    if (!target) return [];
    const pack = this.items.find((p) => p.meta.name === target);
    if (!pack) return [];
    return pack.skills
      .map((s) => ({
        name: s.name ?? this.deriveSkillNameFromFile(s.file ?? ''),
        description: s.description,
        // 显示名取自装载时缓存的正文 H1（SSOT = extractDisplayName）；正文未缓存时省略 → UI 回退 name
        displayName: extractDisplayName(s.content ?? ''),
        // 字数同理取自同一份缓存正文（不额外读盘）：正文为 null（未缓存）时省略 = 宿主不显示体积提示
        contentChars: s.content?.length,
      }))
      .filter((s) => s.name.length > 0);
  }

  /**
   * 读激活角色包内嵌技能正文（渐进披露 L2，read_skill 数据源）。优先返回 parseManifestPack
   * 时缓存的正文；路径相对角色包目录天然受限，无需额外白名单校验。
   */
  async readSkillContent(skillName: string, packName?: string): Promise<string | null> {
    const found = this.findSkillByName(skillName, packName);
    if (!found || !found.skill.file) return null;

    // 优先返回 parseManifestPack 时缓存的正文；缓存未就绪（如动态添加的技能）时回退实时读磁盘
    if (found.skill.content !== undefined && found.skill.content !== null) {
      return found.skill.content;
    }
    const skillFilePath = found.skill.file;
    const { pack } = found;

    // 技能文件路径相对角色包目录（manifest.json 所在目录）
    const skillPath = join(dirname(pack.filePath), skillFilePath);
    try {
      return await readContentSafe(skillPath);
    } catch (err) {
      getLogger().warn(
        { pack: pack.meta.name, skill: skillName, skillPath, err },
        'read_skill 读取技能正文失败',
      );
      return null;
    }
  }

  // ── L3 资源/脚本访问 ──────────────────────────────────

  /** 从技能文件路径推导技能名（单文件 write.md → write；文件夹 my-skill/SKILL.md → my-skill） */
  deriveSkillNameFromFile(file: string): string {
    const parts = file.split(/[\\/]/);
    const last = parts.pop() ?? '';
    // 判定「文件夹形态」复用 scanner.isFolderFormSkill（SSOT，内置 Windows 大小写变体兼容）
    if (isFolderFormSkill(last)) {
      return parts.pop() ?? ''; // 文件夹形式
    }
    return last.replace(/\.(md|markdown)$/i, ''); // 单文件形式
  }

  /** 按技能名在装配视角角色包中查找技能条目（跟随本轮装配视角）；frontmatter name 精确匹配优先，其次 file 路径推导；未找到返回 null */
  private findSkillByName(
    skillName: string,
    packName: string | undefined,
  ): { pack: RolePack; skill: RolePackManifestSkill } | null {
    const targetName = this.resolveSkillTarget(packName);
    if (!targetName) return null;
    const pack = this.items.find((p) => p.meta.name === targetName);
    if (!pack) return null;

    const skill = pack.skills.find((s) => {
      if (s.name && s.name === skillName) return true;
      if (!s.file) return false;
      return this.deriveSkillNameFromFile(s.file) === skillName;
    });
    if (!skill) return null;
    return { pack, skill };
  }

  /**
   * 按技能名定位其所在目录（角色包内），供 L3 资源/脚本访问
   *
   * 与 skillLayer3.resolveSkillDir 的分工：本方法负责「技能名 → 技能文件绝对路径」
   * （需 packName 作用域，一个技能名可跨包重名）；目录形态解析（文件夹 SKILL.md /
   * 单文件 .md / file 直指目录）委托给后者（SSOT，与全局技能共用同一份规则）。
   */
  private locateSkillDir(skillName: string, packName?: string): string | null {
    const found = this.findSkillByName(skillName, packName);
    if (!found || !found.skill.file) return null;
    return resolveSkillDir(join(dirname(found.pack.filePath), found.skill.file));
  }

  /** 读取技能 L3 资源文件内容（渐进披露 L3），不存在或读取失败返回 null */
  async readSkillResource(
    skillName: string,
    resourcePath: string,
    packName?: string,
  ): Promise<string | null> {
    // layer3 白名单前置检查：资源必须已由 scanPackSkills 发现并登记（与全局 SkillManager 同标准），
    // 防止未在清单内的路径（含兄弟目录前缀、escape 符）被 resolveSafePath 误放行
    const found = this.findSkillByName(skillName, packName);
    const layer3 = found?.skill.layer3;
    if (!findLayer3Resource(layer3, resourcePath)) return null;

    const skillDir = this.locateSkillDir(skillName, packName);
    if (!skillDir) return null;

    // 路径穿越防护：双层——layer3 白名单 + resolveSafePath 边界前缀（收口于 skillLayer3，SSOT）。
    // 读取基目录按条目来源 subdir 选择（resources/ 或 references/，兼容主流 references/ 目录）
    const resourceFullPath = resolveLayer3ResourcePath(skillDir, layer3, resourcePath);
    if (!resourceFullPath) {
      getLogger().warn({ skill: skillName, resourcePath }, 'read_resource 路径穿越被阻止');
      return null;
    }
    try {
      return await readContentSafe(resourceFullPath);
    } catch (err) {
      getLogger().warn({ skill: skillName, resourcePath, err }, 'read_resource 读取技能资源失败');
      return null;
    }
  }

  /** 列出技能 L3 资源清单，无资源返回空数组 */
  listSkillResources(
    skillName: string,
    packName?: string,
  ): ReadonlyArray<{ readonly path: string; readonly size: number }> {
    const found = this.findSkillByName(skillName, packName);
    return found?.skill.layer3?.resources ?? [];
  }

  /** 获取技能 L3 脚本完整路径，不存在返回 null */
  getSkillScriptPath(skillName: string, scriptPath: string, packName?: string): string | null {
    // layer3 白名单前置检查：脚本必须已由 scanPackSkills 发现并登记（与 getSkillScriptInfo 同标准），
    // 防止未在清单内的路径被 resolveSafePath 误放行（对齐 readSkillResource 的双层防护）
    const found = this.findSkillByName(skillName, packName);
    const layer3 = found?.skill.layer3;
    if (!findLayer3Script(layer3, scriptPath)) return null;

    const skillDir = this.locateSkillDir(skillName, packName);
    if (!skillDir) return null;

    // 路径穿越防护：双层——layer3 白名单 + resolveSafePath 边界前缀（收口于 skillLayer3，SSOT）
    const fullPath = resolveLayer3ScriptPath(skillDir, layer3, scriptPath);
    if (!fullPath) return null;
    if (existsSyncSafe(fullPath)) {
      return fullPath;
    }
    return null;
  }

  /**
   * 获取技能 L3 脚本元信息（runtime 来源：scanPackSkills 目录扫描按扩展名推断，SSOT 在
   * utils/scanner；layer3 未命中时回退扩展名推断兜底——防御性分支，正常路径不可达）
   */
  getSkillScriptInfo(
    skillName: string,
    scriptPath: string,
    packName?: string,
  ): { runtime: ScriptRuntime } | null {
    // 优先使用已扫描的 L3 数据（scanPackSkills 已发现 layer3.scripts）
    const found = this.findSkillByName(skillName, packName);
    if (found?.skill.layer3?.scripts) {
      const scriptMeta = found.skill.layer3.scripts.find((s) => s.path === scriptPath);
      if (scriptMeta) {
        return { runtime: scriptMeta.runtime };
      }
    }
    // 回退：从扩展名推断 runtime（SSOT 共享出口；未知扩展名返回 undefined → null）
    const ext = scriptPath.slice(scriptPath.lastIndexOf('.')).toLowerCase();
    const runtime = inferRuntimeFromExt(ext);
    if (!runtime) return null;
    return { runtime };
  }

  /**
   * 加载额外目录的角色包（宿主调用，用于扩展内置角色包池）
   *
   * 与 load() 的区别：
   * - load() 从 configDir/role-packs/ 扫描内置角色包（有磁盘真理源）
   * - loadExtraDir() 从额外目录扫描（运行时注入，reload 时保留）
   *
   * 同名策略（2026-11-02 反转，旧行为是「内置优先、用户同名静默跳过」）：
   * **project > user > builtin**，且同名胜出/被跳过**都留可见痕迹**——
   * 日志 + 返回值 `conflicts` + `lastExtraConflicts` 快照，不许静默。
   * 真实生效顺序由**加载顺序**决定：宿主必须先 user、后 project（后加载者胜）；
   * 顺序写反时本方法按档位守卫，保持项目版并记一条 skip 冲突。
   *
   * 目录不存在时 `buildFromDir` 已容错返回空数组（首次使用前 .memora/role-packs 可能还没建）。
   *
   * @param dir 额外角色包目录（每个子目录为一个角色包，须含 manifest.json）
   * @param tier 档位（默认 'user'；宿主注入项目目录时显式传 'project'）
   * @returns loaded 净注入数；conflicts 同名处置明细（可观测）
   */
  async loadExtraDir(dir: string, tier: RolePackExtraTier = 'user'): Promise<ExtraDirLoadResult> {
    // 登记目录 + 档位：resync 重扫同一份清单（宿主刷新时无需重传路径）
    this.extraDirs.set(dir, tier);
    let loaded = 0;
    const conflicts: ExtraPackConflict[] = [];
    try {
      // buildFromDir 接受任意目录路径，不依赖 configDir
      const packs = await this.buildFromDir(dir);
      for (const pack of packs) {
        const name = pack.meta.name;
        const prevDir = this.extraPackDirs.get(name);
        // 幂等：同一目录重复扫描 → 跳过（非同名竞争，不记冲突）
        if (prevDir === dir) continue;

        const prevTier = prevDir ? (this.extraDirs.get(prevDir) ?? 'user') : undefined;
        const hasExisting = this.items.some((p) => p.meta.name === name);
        // 顺序写反（用户包晚于项目包加载）：按 project > user 保持项目版，记 skip
        // 判据 SSOT = isOutOfOrderExtraTier（与技能共用同一函数，勿在本处重写条件）
        if (hasExisting && isOutOfOrderExtraTier(prevTier, tier)) {
          conflicts.push({ name, winner: 'project', loser: 'user', action: 'skip' });
          logger.warn({ name, dir }, '用户角色包晚于项目级加载，按 project > user 保持项目版');
          continue;
        }

        if (hasExisting) {
          // 覆盖：额外目录恒胜内置；项目胜用户；同档后到胜
          const loser: RolePackExtraTier | 'builtin' = prevTier ?? 'builtin';
          this.deleteItem(name);
          this.extraPackDirs.delete(name);
          this.extraOverrides.add(name);
          conflicts.push({ name, winner: tier, loser, action: 'override' });
          logger.info({ name, tier, dir, prevDir, loser }, '额外角色包覆盖同名角色包');
        }
        this.registerRuntimeItem(pack);
        this.extraPackDirs.set(name, dir);
        loaded++;
      }
    } catch (err) {
      logger.warn({ dir, err }, '加载额外角色包失败');
    }
    this.lastConflicts = conflicts;
    logger.info({ loaded, dir, tier, conflicts }, '额外角色包目录加载完成');
    return { loaded, conflicts };
  }

  /**
   * 覆写基类覆盖声明：凡是额外目录注入的包名（覆盖过内置），reload 扫描回同名内置版时
   * 必须剔除内置版、保留运行时项——否则基类默认「磁盘赢」会把用户级/项目级包挤掉。
   *
   * 注：extraOverrides 在每次 loadExtraDir 覆盖时登记；resync 摘除后重建记账。
   */
  protected override isUserOverride(name: string): boolean {
    return this.extraOverrides.has(name);
  }

  /**
   * 额外目录同名处置记录快照（最近一次 loadExtraDir / resync 的结果）。
   *
   * 宿主刷新 UI 可据此提示「哪些同名包被项目/用户覆盖、哪些被跳过」——
   * 与返回值同源的只读出口（行为反转必须可观测，不许静默）。
   */
  get lastExtraConflicts(): ExtraPackConflict[] {
    return [...this.lastConflicts];
  }

  /**
   * 重扫额外角色包目录并与内存池对账（角色视图「刷新」按钮的唯一内核落点）。
   *
   * 语义 = 摘除全部运行时注入项 → **按已登记顺序重扫全部额外目录** → 净差对账 + 激活态悬空兜底：
   * - runtimeNames 记账即额外目录注入名单（本类 registerRuntimeItem 唯一调用点在 loadExtraDir）；
   * - 重扫全部目录而非仅入参目录：信任门授予后会把项目目录新登记进来，若只重扫单个目录，
   *   另一个目录的注入项会被摘掉后不再恢复；
   * - **内置包也必须重扫**：额外目录覆盖内置时内置版已从池中摘除，若这里不重扫内置，
   *   用户删掉覆盖包后内置版会永久消失（「覆盖可逆」是对用户的隐含承诺）；
   * - 对账只保证 added / removed 是真净差：同名留存项进 updated，但它**不代表内容变化**
   *   （updated 只表示「同名仍在池中」，不比对内容，避免「什么算变化」的第二套定义）；
   *   宿主文案不得把 updated 渲染成「更新」；
   *   只有真消失（目录已删 / 改名旧名）才进 removed，全新名字才计入 added；
   * - 原激活包被摘除（目录删除 / 改名）时走 §4.1 单链兜底（activateFallback，与 reload
   *   激活包被删同源同判据，不自造第二套回退规则），经 setActivePackName 触发
   *   onActiveChanged（宿主同步 UI，属真实激活变更）。
   *
   * @param dir 本次要确保登记并重扫的目录（可选；已登记目录恒参与重扫）
   * @param tier dir 尚未登记时的档位（默认 'user'；信任门授予项目目录时传 'project'）
   * @returns added 净新增数；removed 真消失的包名；updated 重扫后仍存在的同名项
   *   （**不代表内容变化**；字段保留以维持公开窄口形状）；activeFallback 激活是否发生悬空兜底
   */
  async resyncUserPacks(
    dir?: string,
    tier: RolePackExtraTier = 'user',
  ): Promise<{
    added: number;
    removed: string[];
    updated: string[];
    activeFallback: boolean;
  }> {
    if (dir) {
      // 已登记的目录保持原档位（不因本次调用参数被降档）
      if (!this.extraDirs.has(dir)) this.extraDirs.set(dir, tier);
    }
    // 摘除名单 = 对账基线（必须在重扫前快照，重扫后同名项已重新入池）
    const beforeNames = this.runtimeItemNames;
    // 重扫后的池 = 净差基线（内置版复活不计入 added）
    const baseline = new Set(await this.rescanAllSources());
    const finalNames = new Set(this.items.map((p) => p.meta.name));
    // 净差：摘除名单中未随重扫回来的 = 真消失；重扫回来的同名项 = 同名留存（**不代表内容变化**，
    // 与方法头「updated 不比对内容」同一口径）；added = 全新名字（改名新名 / 全新包）
    const removed = beforeNames.filter((name) => !finalNames.has(name));
    const updated = beforeNames.filter((name) => finalNames.has(name));
    const added = [...finalNames].filter(
      (name) => !baseline.has(name) && !beforeNames.includes(name),
    ).length;
    let activeFallback = false;
    if (this.activePackName && !finalNames.has(this.activePackName)) {
      this.activateFallback();
      activeFallback = true;
    }
    logger.info({ dir, added, removed, updated, activeFallback }, '额外角色包目录已重扫对账');
    return { added, removed, updated, activeFallback };
  }

  /**
   * 统一重扫全部来源（重扫序单点）：摘除额外目录注入项 → 重扫内置 configDir → 按登记序重扫额外目录。
   *
   * reload 与 resyncUserPacks 共用本方法——两处各写一遍重扫序会产生第二份「扫什么」清单，
   * 改一处即静默漂移（SSOT 纪律；对齐 SkillManager.rescanAllSources 同型实现）。
   *
   * - 摘除必须发生在重扫前：`loadExtraDir` 的同名守卫按「同目录重复扫描」幂等跳过，
   *   不先摘除就重扫，磁盘上的内容修改不会生效（这是旧 reload「只保留运行时项、不重读磁盘」的病根）；
   * - 运行时注入项不会因摘除而丢失：它们是 `extraDirs` 登记的目录内容，重扫会按原顺序重新注入；
   * - 内置包也必须重扫：额外目录覆盖内置时内置版已从池中摘除，不重扫则删掉覆盖包后内置版永久消失；
   * - 冲突记录按目录聚合：若只留最后一次，用户级覆盖记录会被项目级覆盖掉。
   *
   * @returns 内置重扫后的池中包名（额外目录重扫前的净差基线；reload 不消费）
   */
  private async rescanAllSources(): Promise<string[]> {
    // 快照摘除名单后逐个摘除（deleteItem 注销运行时记账；重扫时同名守卫因此不会误拦重建）
    const beforeNames = this.runtimeItemNames;
    for (const name of beforeNames) {
      this.deleteItem(name);
    }
    this.extraPackDirs.clear();
    this.extraOverrides.clear();
    // 重扫内置（此时运行时注入项已全部摘除，retainRuntimeItems 只做「磁盘赢」合并）
    this.items = this.retainRuntimeItems(await this.scanRolePacksForReload());
    this.validateTeams();
    // 内置重扫后的池 = 净差基线（内置版复活不计入 added）
    const baseline = this.items.map((p) => p.meta.name);
    // 按登记顺序重扫全部额外目录（用户级先、项目级后，后加载者胜）
    const allConflicts: ExtraPackConflict[] = [];
    for (const [extraDir, extraTier] of this.extraDirs) {
      const loaded = await this.loadExtraDir(extraDir, extraTier);
      allConflicts.push(...loaded.conflicts);
    }
    this.lastConflicts = allConflicts;
    return baseline;
  }
}

// statSyncSafe / existsSyncSafe 已收口到 utils/fileSafe（SSOT，与全局技能共用同一实现）

/**
 * 会议机制：确定性骨架预置（「最小受控起点」半反转——骨架确定性预置、内容与推进交 LLM，
 * 与 buildTeamContextBlock 文案互补）。
 *
 * 用户消息含「小组会议」**且** activePack 是某组组长 → 程序化预置占位骨架：
 * 组长开场项（无 rolePack = 默认组长视角）+ 组员各一项（`rolePack=成员`，触发表层装配硬切换）
 * + 汇总项尾（无 rolePack = 组长视角）。不固化发言内容与推进顺序，推进交 LLM；
 * LLM 可经 task_table_write 追加额外任务项（骨架以 append 扩项，不锁死多轮交互）。
 * 不引入会议引擎：任务项执行靠任务表每轮注入（assembler.getTaskTable）驱动 LLM 按项标记 done/blocked，
 * 装配视角逐项切换（getTaskTable → applyActivePlanItemAssembly → applyActivePlanItemAssemblyIfChanged）。
 *
 * 主题取自「小组会议」后文（冒号/逗号/空格分隔均可），为空则任务项仅标「发言/汇总」由 LLM 见用户消息展开。
 * 无 keyword / 组名单空 → 返回 null（不触发，回落普通闭环）。
 *
 * **形态沿革**：原为 RolePackManager.tryBuildMeetingPlan 类方法，2026-10-17 PUB-API-PRUNE-2
 * 摘为模块级纯函数——宿主零消费 + 手册零承诺的内部机制，挂类成员即公开面泄漏。
 * 摘类后由 seed/prepare.ts 直调，组长/组员数据经 getActiveTeam()（公开 SSOT 出口）取，
 * 「activePack 非组长」守卫随 getActiveTeam() 返回 null 由调用方承担，语义与原方法一致。
 * 本函数经模块 export 供同包 prepare.ts 使用，**不经 index.ts 挂公共面**。
 *
 * @param leader 组长角色包名（= activePackName）
 * @param members 有效组员名单（getActiveTeam 已做截断 + 缺员过滤）
 * @param input 用户输入
 * @returns 预置骨架任务项（description + 可选 rolePack）；不触发返回 null
 */
export function buildMeetingPlanSkeleton(
  leader: string,
  members: readonly string[],
  input: string,
): Array<{ description: string; rolePack?: string }> | null {
  if (!/小组会议/.test(input)) return null;
  if (members.length === 0) return null;
  const topic = input.replace(/^\s*小组会议\s*[:：,，]?\s*/, '').trim();
  const suffix = topic ? `：${topic}` : '';
  // 组长开场项：无 rolePack（默认组长视角），语义上"主持引入议题"
  const items: Array<{ description: string; rolePack?: string }> = [
    { description: `${leader} 主持开场${suffix}` },
  ];
  // 组员各一项发言，rolePack=组员（触发表层装配切换为该组员视角）
  for (const m of members) {
    items.push({ description: `${m} 发言${suffix}`, rolePack: m });
  }
  // 汇总项尾：无 rolePack（回到组长视角收尾）
  items.push({ description: `汇总各方观点${suffix}` });
  return items;
}

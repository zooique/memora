/**
 * 工具执行器
 *
 * 职责 = 工具注册 / 分发 / 参数校验；内置工具定义的真源见 `builtinTools.ALL_BUILTIN_TOOL_DEFS`，
 * 实现见 `BuiltinToolHandlers`（本类 `execute` 的 switch 只是分发，不自己列举工具面）。
 * 安全采用两级权限 + 工具白名单 + 路径白名单
 */
import { readFile } from 'node:fs/promises';
import type { SecurityGuard } from '@/security/pathGuard.js';
import { requireConfirmingEntry, type ConfirmingEntry } from '@/security/confirmEntries.js';
import { toolError, configError, MemoraError, ToolErrorCode } from '@/utils/errors.js';
import { toError } from '@/utils/toError.js';
import { logger } from '@/logging/logger.js';
import { truncate } from '@/utils/strings.js';
import type { IMemoryStorage } from '@/memory/storageInterface.js';
import type { ISessionStore } from '@/memory/sessionStore.js';
import {
  ALL_BUILTIN_TOOL_DEFS,
  BUILTIN_TOOLS,
  WEB_SEARCH_TOOL,
  WEB_FETCH_TOOL,
  WEB_FETCH_CONTENT_MAX_LEN,
  WEB_FETCH_CONTENT_DEFAULT_LEN,
  RUN_CODE_TOOL,
  buildRunCodeTool,
  SEARCH_PROJECT_TOOL,
  DEFAULT_WRITE_FILE_MODE,
  DELEGATE_TASK_TOOL,
  type ToolDefinition,
} from '@/agent/builtinTools.js';
import { sanitizeExternalText, stripControlChars } from '@/agent/textSanitize.js';
// 组名值域 SSOT（三组闭集单点定义在 strategyKeys，与 act.disableGroups 校验共用）
import { TOOL_NAME_PATTERN, type ToolGroup } from '@/role-pack/strategyKeys.js';
import {
  okOutcome,
  failedOutcome,
  failedOutcomeWithCode,
  blockedOutcome,
  notExposedOutcome,
  type ToolOutcome,
} from '@/agent/managers/toolCallHelpers.js';
import { BuiltinToolHandlers, SCRIPT_READ_MAX_LEN } from '@/agent/builtinToolHandlers.js';
import type { DelegateTaskReceipt, ImageReadPort } from '@/agent/types.js';
import type { BackgroundTaskRegistry } from '@/agent/backgroundTasks.js';
import type { BackgroundTaskScheduler } from '@/utils/backgroundTask.js';
import type { AgentEventMap } from '@/utils/eventEmitter.js';
// type-only：只借原因词表（`RegisterWorkReason`），不引运行时 —— 仍是「回调注入解耦」，
// 不构成 ToolExecutor 对 WorkProjectionManager 的依赖
import type { RegisterWorkReason } from '@/agent/managers/workProjection.js';
import type { MemoryInspector } from '@/agent/managers/memoryInspector.js';
import type { IWebSearchProvider } from '@/web-search/types.js';
import { WEB_SEARCH_DEGRADED_TITLE, safeSearch } from '@/web-search/webSearchProvider.js';
import type { IFetchProvider } from '@/web-fetch/types.js';
import { safeFetch } from '@/web-fetch/webFetchProvider.js';
import { isLoginWallPage } from '@/web-fetch/loginWall.js';
import type { ICodeExecutionProvider, CodeExecutionOptions } from '@/code-exec/types.js';
import { safeExecuteCode } from '@/code-exec/codeExecutionProvider.js';
import {
  formatExecutionResult,
  formatScriptResult,
  formatCommandResult,
  formatKilledCommandOutput,
  resolveCommandTimeoutMs,
  runShellCommand,
  runSkillScript,
  // 脚本执行的结构化事实（exitCode/timedOut），run_skill_script 回调契约加宽后消费
  type ScriptExecutionResult,
} from '@/skill/skillScriptRunner.js';
import { inferRuntimeFromExt, type ScriptRuntime } from '@/utils/scanner.js';
import type { ProjectRoot } from '@/utils/projectRoots.js';
import type {
  IProjectSearchProvider,
  ProjectFileSearchResult,
  ProjectTextSearchResult,
} from '@/project-search/types.js';
import {
  safeSearchProjectFiles,
  safeSearchProjectText,
} from '@/project-search/projectSearchProvider.js';
import { buildSearchTerms } from '@/project-search/terms.js';
export { BUILTIN_TOOLS, BUILTIN_TOOL_IDEMPOTENCY } from '@/agent/builtinTools.js';
export type { ToolDefinition } from '@/agent/builtinTools.js';

// ─── web_search 注入防御常量 ─────────────────

/** web_search 查询串最大长度（防过长/恶意查询滥用） */
const WEB_SEARCH_QUERY_MAX_LEN = 200;
/** web_search 单条结果字段最大长度（防长上下文注入） */
const WEB_SEARCH_RESULT_MAX_LEN = 500;
/**
 * web_search 观测留痕的最大标题条数（证据面小帽）
 *
 * 留痕目的是归因取样（「搜到了什么」），不是全量镜像——全量计数由 count 承载，
 * 标题只留前 N 条样本。与结果字段上限同族：证据落盘体积有界。
 */
const WEB_SEARCH_EVIDENCE_MAX_TITLES = 5;

/**
 * web_search 执行事实（观测留痕载荷，SEARCH-QUALITY-1 P1-1）
 *
 * toolExecutor 观察到的执行事实镜像（不是 `SearchResult` 的再导出——只带归因必要字段，
 * 且标题已净化截断：落盘证据面不进原始外部内容）。loop 侧（recordWebSearchEvidence）
 * 补 ts/meetingRound 后构造裁决证据事件，本接口不含时间与轮次语境（那归 loop）。
 */
export interface WebSearchExecInfo {
  /**
   * 本次搜索的工具调用唯一 ID（透传自 loop 传入的 toolCallId）。
   * 供 loop 落证据时携带，使宿主渲染能把证据唯一配对回对应 web_search 工具行。
   * 缺省（纯 ToolExecutor 单测直接 execute 不走 loop 时）→ 证据不带此字段，宿主回退 query 启发式。
   */
  toolCallId?: string;
  /** LLM 实际发出的查询串 */
  query: string;
  /** 实际服务的搜索后端名（与结果透出「搜索来源」同源；提供方未打标时缺省） */
  endpoint?: string;
  /** 结果条数（0 = 零结果搜索，同样留痕） */
  count: number;
  /** 结果标题（净化 + 截断后，最多 WEB_SEARCH_EVIDENCE_MAX_TITLES 条） */
  titles: string[];
  /**
   * 本次搜索**失败**（`safeSearch` 降级记录承载），值恒 `true` 且单向
   *
   * 与 `count` / `titles` 的分工：降级记录是失败通知、不是结果，故置位时 `count` 归 `0`、
   * `titles` 归空——`count` 只回答「搜到几条真结果」，失败原因不占条数位（否则 UI 上的
   * `Results: N` 会把失败渲染成命中）。
   * **可选且缺省不写**：旧持久化轮次的证据无此字段，消费方不得据此反推「当时成功」，
   * 只能按「未标记」处理（保不带伤——历史轮不因新字段改变渲染）。
   */
  degraded?: true;
}

/**
 * delegate_task 的请求载荷（工具入参的已完成类型校验形态）
 *
 * 语义校验（capabilities 白名单、rolePack 是否存在）不在此层做——那属装配层职责，
 * 本接口只保证「字段类型对、task 非空」，语义错误由端口抛 toolError 回喂模型。
 */
export interface DelegateTaskRequest {
  /** 交给子会话的完整任务描述（非空） */
  task: string;
  /** 可选：子会话采用的角色包名（只取 persona 与规则，不继承父角色包） */
  rolePack?: string;
  /** 可选：授予子会话的联网能力（只接受 web:search / web:fetch） */
  capabilities?: readonly string[];
}

/**
 * 子会话终态（派发端口 → 执行器的结构化结果，**唯一真源**）
 *
 * 工具结果首标签 `[SUBAGENT:<status>]` 由本联合类型派生，四态语义写死：
 *   - `completed`  ：子会话自己收场，且**没撞**步数上限；
 *   - `incomplete` ：撞最大迭代 / 步数预算收尾——内容可用但不完整。**不是失败**，
 *                    父可据此决定是否拆小任务重派；
 *   - `interrupted`：父 / 用户中止（含端口在 abort 时立即返回的终态）；
 *   - `failed`     ：异常、子递归里不应出现的 `paused`、以及其它未归类失败。
 *
 * 为什么要结构化而不是只回字符串：执行器要把终态映射成 `ToolOutcome.status`——
 * 只有 `completed` 记 ok，否则检查点 / metrics / 宿主「失败」展示会把半截回答记成成功。
 */
export type DelegateTaskStatus = 'completed' | 'incomplete' | 'interrupted' | 'failed';

/** delegate_task 端口返回结果：渲染面（text，首行 `[SUBAGENT:<status>]`）+ 判据面（status） */
export interface DelegateTaskResult {
  /** 终态（决定 outcome.status；非 completed 一律不记 ok） */
  readonly status: DelegateTaskStatus;
  /** 完整工具结果文本（首行由内核按终态生成，正文已截断） */
  readonly text: string;
}

/**
 * 派发端口返回结果：收场结果 + 执行耗时（delegate 回执的计时**唯一产地**）
 *
 * 只量执行耗时：端口在并发超限时直接报错、不排队（原因见 `createDelegateTaskPort` 注释），
 * 不存在「等待名额」的时间段，故不挂一个恒为 0 的排队字段。
 */
export interface DelegateTaskPortResult extends DelegateTaskResult {
  /** 子会话执行耗时（毫秒） */
  readonly durationMs: number;
}

/** delegate_task 结论摘录硬上限（字符）：超限定长截断，**不补省略号**；是否截断由 `extractDelegateExcerpt` 同次比较给出 */
export const DELEGATE_EXCERPT_MAX_CHARS = 800;

/**
 * 从子会话结果文本提取「给用户看的结论摘录」（`delegate.excerpt` 的唯一产地）。
 *
 * 与 loop 通用 `summary`（100 字）**同源不同粒度**：同一份 `DelegateTaskResult.text`，
 * 只是截断长度与剥离规则不同。二者不得当成两份可各自维护的真相。
 *
 * 剥离规则：
 *   - 首行 `[SUBAGENT:<status>]` 是内核写给模型读的终态标志，不进用户面；
 *   - 紧随其后的中文括号说明（「未返回正文」/「标签已降级」等）也只给模型读，一并去掉；
 *   - 余下正文去空白后定长截断（800 字），不追加省略号。
 *
 * 返回值同时给出 `truncated`：**截断判定与截断动作是同一次比较**，新记录不再依赖长度去猜。
 * 宿主只对字段缺失的历史数据保留一个**刻意冻结**的 800（当年就是按 800 截的，不跟随本上限）。
 * `excerptTruncated` 只从这里生产。
 */
export function extractDelegateExcerpt(text: string): {
  /** 剥标志、去空白并截断后的正文 */
  excerpt: string;
  /** 是否真的发生了截断（`> 上限` 才算；恰好等于上限不算） */
  truncated: boolean;
} {
  const lines = text.split('\n');
  // 首行标记：形如 `[SUBAGENT:completed]`（独占一行才剥；正文里提及不动）
  let start = /^\[SUBAGENT:[a-z]+\]\s*$/.test(lines[0] ?? '') ? 1 : 0;
  // 紧随标记的中文括号说明行：整行被全角括号包住才剥（避免误伤正文）
  while (start < lines.length && /^\s*（.*）\s*$/.test(lines[start] ?? '')) start += 1;
  const body = lines.slice(start).join('\n').trim();
  return {
    excerpt: body.slice(0, DELEGATE_EXCERPT_MAX_CHARS),
    truncated: body.length > DELEGATE_EXCERPT_MAX_CHARS,
  };
}

// ─── web_fetch / run_code 注入防御常量 ─────────────────

/** web_fetch 的 url 最大长度（防超长/恶意 URL 滥用） */
const WEB_FETCH_URL_MAX_LEN = 2000;
/** run_code 的 code 最大长度（防超长代码滥用） */
const RUN_CODE_CODE_MAX_LEN = 50_000;
/** run_code 的 language 最大长度（防超长语言名滥用） */
const RUN_CODE_LANGUAGE_MAX_LEN = 32;
/** run_code 单次结果字段最大长度（防长输出撑爆上下文） */
const RUN_CODE_RESULT_MAX_LEN = 20_000;

// ─── run_code script_path 模式：脚本扩展名 → 运行时推断 ─────────────────
// 扩展名 → runtime 映射的单一真理源在 utils/scanner.ts（SCRIPT_RUNTIME_MAP/inferRuntimeFromExt），
// 此处不复制表；'.ts' 是否可靠支持在 scanner.ts 的映射处唯一声明（node 无法直接解析 TS，
// 实际可用性取决于宿主执行器是否具备转译能力）。未知扩展名兜底 node（script_path 模式下
// 宁尝试执行，能否跑由宿主执行器裁决）。

/**
 * 脚本运行时白名单三档（node/python/shell）
 *
 * run_project_script 的内核子进程执行器只接受三档运行时；
 * 从扩展名推断的语言若落在白名单外一律兜底 'node'（推断即可信来源，不规则值不回传执行器）。
 */
function normalizeScriptRuntime(language: string): ScriptRuntime {
  if (language === 'python') return 'python';
  if (language === 'shell') return 'shell';
  return 'node';
}

// ─── run_skill_script / run_command 注入防御常量 ─────────────────
/**
 * 脚本单次结果最大长度（防刷屏撑爆上下文；对齐 run_code 的 RUN_CODE_RESULT_MAX_LEN）
 *
 * 只管**脚本**面（`run_skill_script` / `run_project_script`）。命令面不在此处收口——
 * `run_command` 的结果由 `skillScriptRunner.formatCommandResult` 自带定长
 * （`COMMAND_RESULT_MAX_CHARS`，同值但异义，两处**禁止合并**）。
 *
 * ⚠️ 这是**上下文层**的字符上限，与收集侧的**内存护栏**不是一回事：
 * `skillScriptRunner` 内的私有常量 `MAX_COLLECTED_OUTPUT_BYTES`（未导出，字节量纲，防 Node 进程内存膨胀）。
 * 两者量纲不同（字符 / 字节 / token 三层各司其职），**禁止互相对齐或合并**——
 * 合并会让「内存护栏」退化成「上下文截断」，或让后者在 CJK 下实际越界。
 */
const RUN_SCRIPT_RESULT_MAX_LEN = 20_000;

/**
 * run_command 单条命令最大长度（防超长命令滥用）
 *
 * 对齐 `RUN_CODE_CODE_MAX_LEN`（50_000）的注入防御口径：LLM 可能吐出整份文件内容当命令传，
 * 而命令原文会**四处扩散**——裁决链正则、确认卡 UI 展示、审计事件、turn 终态脱管报告
 * （脱管报告把每条命令原文写进 system 消息）。不限长 = 一个超长命令污染整条链路。
 */
const RUN_COMMAND_MAX_LEN = 50_000;

/**
 * 脚本 / 代码长输出的**尾部保留**字符数（缺口 D）
 *
 * 只服务「关键信息常在尾部」的长输出（构建失败原因、堆栈末尾、FAIL 汇总行）。
 * 网页正文 / 技能文档 / 资源文件等**头部即要点**的内容**不传**此参数（默认 0，
 * 保持纯头截断——尾部对它们是页脚噪声）。
 * 是否保留尾部由**调用点显式声明**，不在函数内按内容猜测（猜测 = 隐式分支 + 不可预测）。
 */
const SCRIPT_RESULT_TAIL_CHARS = 4_000;

// ─── search_project 注入防御常量 ─────────────────
/** search_project 的 query 最大长度（防超长 glob/关键词滥用） */
const PROJECT_SEARCH_QUERY_MAX_LEN = 500;
/** search_project 的 include/exclude glob 最大长度（防超长模式滥用） */
const PROJECT_SEARCH_GLOB_MAX_LEN = 1000;
/** search_project 单次返回最大条数（防结果刷屏撑爆上下文；与 builtinTools 的 maxResults 上限 100 同源；导出供宿主实现方对齐） */
export const PROJECT_SEARCH_RESULT_MAX_LEN = 100;

/**
 * search_project 预算下探档位（与对话预算联动）
 *
 * 剩余对话预算（token）越紧，结果条数上限越低——防止搜索结果撑爆上下文。
 * 与 builtinTools 的 maxResults「默认 20 / 最大 100」语义叠加（取更小者）：
 * LLM 传入的 maxResults 仍按其意愿生效，但不得超过当前预算档位的 cap。
 * 档位从高到低遍历，首个满足 remaining >= minRemaining 的档位生效。
 */
const SEARCH_BUDGET_TIERS: ReadonlyArray<{ minRemaining: number; cap: number }> = [
  { minRemaining: 40_000, cap: 100 }, // 预算充裕：维持内核硬上限
  { minRemaining: 16_000, cap: 30 }, // 中等：降档，结果仍在可精读范围
  { minRemaining: 6_000, cap: 10 }, // 偏紧：只保留最高价值命中
  { minRemaining: 0, cap: 3 }, // 极紧：仅兜底条数
];

/**
 * 按剩余对话预算下探 search_project 结果条数上限
 *
 * @param remainingTokens 剩余对话预算（token）；undefined 表示无预算信息（未装配 loop / 未 prepare）
 * @returns 预算档位 cap；无预算信息时返回硬上限（不下探）
 */
function computeBudgetCappedMaxResults(remainingTokens: number | undefined): number {
  if (remainingTokens === undefined) return PROJECT_SEARCH_RESULT_MAX_LEN;
  const tier = SEARCH_BUDGET_TIERS.find((t) => remainingTokens >= t.minRemaining);
  return tier?.cap ?? SEARCH_BUDGET_TIERS.at(-1)!.cap;
}

/**
 * search_project（content 模式）结果格式化 —— 诚实化收口
 *
 * 三态分流（对齐 ripgrep 的 exit 0 / 1 / 2）：
 *   - `failed`              → 检索**未完成**，不得表述为"未找到"（检索失败：搜索坏了 ≠ 项目里没有）；
 *   - `matches.length === 0` → 零命中，但必须交代「这个零为什么可以信」：结果截断 / 只检索了前一部分（部分检索）/ 读取失败 / 已放宽匹配；
 *   - 有命中               → 列结果 + 标注放宽 / 截断 / 单文件上限。
 *
 * ⚠️ 放宽用词**只**从 `result.termsUsed` 取（**不**回退到调用方自己下发的 `terms`）：两份副本要
 * 保持一致就是双轨镜像；唯一真值 = 宿主回报的"实际用了哪些词"。
 * ⚠️ 文案不重复宿主内部的魔法数（如单文件上限 3）：内核从不扫描，把宿主的内部预算写进内核文案
 * 就是跨层常量镜像，故只说"被单文件上限截断"而不说"仅显示前 3 条"。
 */
function formatProjectTextSearch(result: ProjectTextSearchResult, query: string): string {
  if (result.failed) {
    return (
      `（项目内容检索未完成（超时或出错），"${query}" 是否存在尚无结论——这不是"没搜到"。` +
      '可重试一次，或换更短/更具体的关键词）'
    );
  }

  const scanned = result.scannedFiles ?? 0;
  const partial = result.partialReadFiles ?? 0;
  const unreadable = result.unreadableSkipped ?? 0;
  const relaxedNote = result.relaxed
    ? `；整串未命中，已按分词放宽为 ${(result.termsUsed ?? []).join('、')} 后仍未命中`
    : '';

  if (result.matches.length === 0) {
    // 零命中的"可信度缺口"：有哪些文件/范围根本没被检索过
    const gaps: string[] = [];
    if (result.truncated) {
      gaps.push(
        result.truncatedBy === 'files'
          ? `已扫描 ${scanned} 个文件后达扫描上限，项目仍有未检索的文件`
          : '结果与扫描均已达上限，项目可能仍有未检索的文件',
      );
    }
    if (partial > 0) gaps.push(`另有 ${partial} 个文件只检索了前一部分（文件过大，后半段未覆盖）`);
    if (unreadable > 0) gaps.push(`另有 ${unreadable} 个文件读取失败，完全未参与检索`);
    if (gaps.length > 0) {
      return (
        `（未找到包含 "${query}" 的文件${relaxedNote}；但${gaps.join('，')}——` +
        '因此这个"未找到"不等于"不存在"，可缩小 exclude 范围或换更具体的关键词后重试）'
      );
    }
    return `（未找到包含 "${query}" 的文件${relaxedNote}；已检索 ${scanned} 个文件，无截断、无跳过）`;
  }

  const lines = result.matches
    .map(
      (m, i) =>
        `${i + 1}. ${m.path}${m.line ? `:${m.line}` : ''}${m.preview ? ` — ${m.preview}` : ''}`,
    )
    .join('\n');
  const notes: string[] = [];
  if (result.relaxed) {
    notes.push(
      `整串未精确命中，以下为按分词放宽（${(result.termsUsed ?? []).join('、')}）后的匹配，可能不是精确命中`,
    );
  }
  if (result.perFileCapped) {
    notes.push('部分文件的命中被单文件上限截断（该文件内可能还有更多命中，可用 read_file 精读）');
  }
  if (result.truncated) {
    notes.push(
      result.truncatedBy === 'files'
        ? `已扫描 ${scanned} 个文件后达扫描上限，项目可能仍有更多匹配`
        : `结果可能已截断：仅返回前 ${result.matches.length} 条，项目可能仍有更多匹配`,
    );
  }
  if (partial > 0) notes.push(`另有 ${partial} 个文件只检索了前一部分（文件过大，后半段未覆盖）`);
  if (unreadable > 0) notes.push(`另有 ${unreadable} 个文件读取失败，完全未参与检索`);
  return notes.length > 0 ? `${lines}\n（${notes.join('；')}）` : lines;
}

/**
 * name 模式检索结果格式化（语义对齐 content 的两轮放宽）
 *
 * name 模式两轮语义：先按 query 原样作 glob 精确匹配；零命中且 query 不含 glob 元字符、
 * 且内核下发了 `terms` 时，宿主按名称子串逐词 OR 放宽。故零命中同样要交代这个零是否可信：
 * 放宽过（可信零）/ 检索失败（无结论）/ 截断过（不可信零）。
 *
 * ⚠️ 放宽用词**只**从 `result.termsUsed` 取（同 content，不回退到内核自己下发的 `terms`）：
 * 唯一真值 = 宿主回报的"实际用了哪些词"。
 */
function formatProjectFileSearch(result: ProjectFileSearchResult, query: string): string {
  if (result.failed) {
    return (
      `（项目文件检索未完成（超时或出错），"${query}" 是否存在尚无结论——这不是"没搜到"。` +
      '可重试一次，或换更具体的文件名模式）'
    );
  }

  // 放宽用词只取宿主回报，文案与 content 同构（"整串"→"整串 glob"的自洽表述）
  const relaxedNote = result.relaxed
    ? `；整串未精确命中，已按名称放宽为 ${(result.termsUsed ?? []).join('、')} 后仍未命中`
    : '';

  if (result.matches.length === 0) {
    // 零命中的"可信度缺口"：检索被截断 → 不一定是"不存在"（name 模式截断仅 results 主因）
    if (result.truncated) {
      return (
        `（未在项目中找到匹配 "${query}" 的文件${relaxedNote}；但检索已达上限、项目仍有未检索的文件——` +
        '这个"未找到"不等于"不存在"，可换更具体的 glob 重试）'
      );
    }
    // 可信零：原文案不变（未放宽 = 原样 glob 精确匹配的零；放宽过则追加放宽说明）
    return `（未在项目中找到匹配 "${query}" 的文件${relaxedNote}）`;
  }

  const fileLines = result.matches.map((m, i) => `${i + 1}. ${m.path}`).join('\n');
  const notes: string[] = [];
  if (result.relaxed) {
    notes.push(
      `整串未精确命中，以下为按名称放宽（${(result.termsUsed ?? []).join('、')}）后的匹配，可能不是精确命中`,
    );
  }
  // name 模式由宿主 findFiles 按 maxResults 截断：达上限即提示可能截断（与 content 文案同构）
  if (result.truncated) {
    notes.push(
      `结果可能已截断：仅返回前 ${result.matches.length} 条，项目可能仍有更多匹配；如需精确定位请换更具体的 glob`,
    );
  }
  return notes.length > 0 ? `${fileLines}\n（${notes.join('；')}）` : fileLines;
}

// ─── read_skill / read_resource 注入防御常量 ─────────────────
/** read_skill 技能正文单次返回最大长度（防超长技能正文注入上下文；静态角色包内容走字符上限，与 read_file 的 token 预算分段是不同通道） */
const SKILL_CONTENT_MAX_LEN = 50_000;
/** read_resource 资源正文单次返回最大长度（防超长资源注入上下文；与 read_skill 同标准） */
const RESOURCE_CONTENT_MAX_LEN = 50_000;

/**
 * 外部文本净化（转发 re-export，保持既有 import 面不破）
 *
 * 实现真源已迁至 `textSanitize.ts`：净化是**跨模块**的最后一道闸（工具返回 / 脚本与资源正文 /
 * 命令结果三处消费），住在本文件有两个后果——① `builtinToolHandlers` 反向 import 本模块
 * 形成循环依赖；② 命令结果的定长上限成了本模块的**私有常量**，第二个消费面
 * （后台完成回流）看不到它 ⇒ 回流路径无长度上限。
 * 本处只做转发，既有调用点无需改动；新代码直接 import `textSanitize.js`。
 */
export { stripControlChars, sanitizeExternalText } from '@/agent/textSanitize.js';

/**
 * 写入扩展接口
 *
 * 用于在 writeFile 之前注入自定义逻辑（如 diff 展示 + 用户确认）。
 * 当 onBeforeWrite 被提供时，它将替代 SecurityGuard.requestWriteConfirmation 的安全确认流程。
 */
export interface WriteExtensions {
  /**
   * 写入前回调
   * @param path 相对路径
   * @param beforeContent 文件旧内容（null 表示新文件）
   * @param afterContent 要写入的新内容
   * @returns true 继续写入，false 拒绝写入
   */
  onBeforeWrite?: (
    path: string,
    beforeContent: string | null,
    afterContent: string,
  ) => Promise<boolean>;
}

/**
 * 自定义工具的执行上下文
 *
 * 提供安全校验方法，让自定义工具可以（且应该）通过安全层校验路径。
 * 内置工具（read_file/write_file/list_dir）已内置路径校验，
 * 自定义工具如需访问文件系统，应调用 ctx.guardPath() 确保路径在白名单内。
 */
export interface ToolContext {
  /**
   * 校验路径是否在安全白名单内
   *
   * @param path 要校验的路径（相对项目根目录或绝对路径）
   * @throws MemoraError 路径不在白名单内时抛出
   */
  guardPath: (path: string) => void;
  /**
   * turn 中止信号（可选）
   *
   * ⚠️ **自定义工具是进程内执行面**：内核无法强杀它。signal 只能**协作式**传递——
   * handler 若做长耗时工作，应自行监听 `signal.aborted` 并尽早返回；不监听则工具会
   * 在用户看到「已中止」后继续在后台跑（这是结构限制，不是本参数能解决的）。
   * 提供本字段的意义：至少让「愿意配合的 handler」能感知中断，而不是完全失明。
   */
  signal?: AbortSignal;
}

/**
 * 自定义工具的处理器类型
 *
 * 宿主项目通过 `agent.tools.registerTool()` 注册领域工具时，
 * 需提供此签名的 handler 函数（Agent 门面本身没有 registerTool 方法，注册面在 `agent.tools`）。
 * handler 接收解析后的参数对象和工具上下文，返回字符串结果。
 *
 * 自定义工具如需访问文件系统，应调用 ctx.guardPath(path) 校验路径。
 */
export type ToolHandler = (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>;

/**
 * `register_work` 回调返回面：成功给**已渲染文案**、失败给**原因码**。
 *
 * 为什么不再是裸字符串：失败曾靠 `'[ERR:REGISTER_FAILED] …'` 前缀表达，而 `toolRunner`
 * 的兜底是「未 emit outcome ⇒ ok」且明令「兜底不扫文本前缀」——于是登记失败在结构面上
 * **被记成成功**（`onToolExecuted` 拿到 ok=true，outbox 幂等也据此记账）。
 * 原因词表不在此复写：失败原因由 `RegisterWorkReason` 单点定义（`registered` 除外）。
 */
export type RegisterWorkCallbackResult =
  { reason: 'registered'; text: string } | { reason: Exclude<RegisterWorkReason, 'registered'> };

/**
 * 自定义工具注册条目
 *
 * 将工具定义与处理器绑定在一起，
 * 存入 ToolExecutor 的 customTools Map 中。
 */
// 模块私有（0 外部 import，仅 toolExecutor.ts 内部 customTools Map 使用）
interface CustomToolEntry {
  /** 工具定义（名称、描述、参数 schema） */
  definition: ToolDefinition;
  /** 工具执行处理器 */
  handler: ToolHandler;
  /**
   * 工具来源（S1a · D2 来源二分）
   *
   * - `'host'`：宿主原生注册（含角色包专属工具）——注册即暴露，不受挂载约束；
   * - `'mcp'`：MCP 桥接注册——仅当该工具名在本角色挂载展开集内才可见。
   * 缺省 `'host'`（既有调用零改动）；MCP 唯一注册入口 `registerServerTools` 必须显式传 `'mcp'`。
   */
  source: 'host' | 'mcp';
}

/**
 * 工具面判定链的「挡下层」标识（S0 诊断出口的层号直接取这些分支名，不另编层序）
 *
 * 与 `exposureBlockLayer` 的返回一一对应：前三个是组面前置否决的子分支，
 * 其后依次是 allow-only 排他轴、deny 减法轴、挂载轴、能力位白名单轴。
 */
export type ExposureBlockLayer =
  | 'group:disabledTools'
  | 'group:disabledGroups'
  | 'group:allowedGroups'
  | 'allowOnly'
  | 'deny'
  | 'mount'
  | 'whitelist';

/** 工具面诊断出口的返回形状（S0 · R15）：可见清单 + 每项被挡的层号与原因 */
export interface ToolSurfaceExplanation {
  /** 当前装配态下对 LLM 可见的工具名（与 `list` 逐项相等、同序） */
  visible: string[];
  /** 已装配但被判定链挡下的工具（含被挡层号与可读原因） */
  blocked: Array<{ name: string; layer: ExposureBlockLayer; reason: string }>;
}

/** 各挡下层的可读原因（S0 出口与执行闸 `not_exposed` 回喂共用同一映射；与层号一一对应，不参与任何判定） */
const EXPOSURE_BLOCK_REASONS: Record<ExposureBlockLayer, string> = {
  'group:disabledTools': '角色包组面显式禁用了该工具',
  'group:disabledGroups': '角色包组面禁用了该工具所在组',
  'group:allowedGroups': '该工具不在角色包正向组内',
  allowOnly: '当前为 allow-only 排他工具面，该工具不在名单内',
  deny: '该工具在 deny 清单内',
  mount: 'MCP 桥接工具未挂载到当前角色',
  whitelist: '该特权工具不在角色能力位白名单内',
};

/**
 * 未被挂载的 MCP 工具的执行闸回喂（§8.3 第 3 条：把配置时机挪到需要发生时）
 *
 * 只指路、不代做：指向 S1b「设置 → 角色权限」（长期挂载）与 S2 输入区「本会话 MCP」（临时授权）
 * 两个既有入口，不自动挂载、不新增事件 / 控件（§10 反过检）；模型按文案提示用户操作后再试。
 */
const NOT_EXPOSED_MOUNT_CAUSE =
  'MCP 工具尚未挂载到当前角色。请提示用户：打开「设置 → 角色权限」把对应服务器挂到当前角色，' +
  '或在输入区点击「本会话 MCP」临时授权（仅本会话有效）；用户操作后再试，不要自行重试或声称已经挂载';

/** 执行闸回喂原因：层号取唯一判定链，仅 mount 层换成可操作提示（其余层复用 S0 同源原因） */
function notExposedCause(layer: ExposureBlockLayer): string {
  return layer === 'mount' ? NOT_EXPOSED_MOUNT_CAUSE : EXPOSURE_BLOCK_REASONS[layer];
}

/** plan_item_id 寻址解析结果（ok = 已解析为真实任务项 uuid；fail = 错误文案直接回 LLM，**不带前缀**——
 *  前缀由调用方经 `failedOutcomeWithCode('ARGUMENT_ERROR', …)` 统一派生，此处不手抄） */
type PlanItemIdResolve = { ok: true; id: string } | { ok: false; error: string };

/** resolvePlanItemId 所需的 plan 投影（只读形状，不依赖完整 PlanItem） */
interface PlanItemIdPlanRef {
  id: string;
  order: number;
}

/**
 * 解析 task_table_update 的 plan_item_id 为真实任务项 uuid（唯一解析点）。
 *
 * LLM 可见的任务项标识有三种来源，缺一不可达即断链：
 *   1. task_table_write 返回的短 id（uuid 前 8 位，恒 8 hex；见 assembler writePlan 渲染）；
 *   2. 任务表 renderer 的行首序号（1-based，渲染形如「3. 描述 [状态]」）；
 *   3. 完整 uuid（planItemLog 等展示）。
 *
 * 解析顺序（防歧义）：
 *   - 完整 uuid 全等命中 → 直用；
 *   - 长度恰为 8 的标识 → 按 uuid 前 8 位前缀语义解析（uuid 前 8 位理论可全数字
 *     (10/16)^8≈2.3%，8 位数字绝不可能是任务表序号 → 恒按短 id 语义，杜绝错配）；
 *   - 其余纯数字 → 行首序号（1-based，按 order 匹配——与 renderer「order+1 展示」同键，
 *     不依赖「order==数组下标」弱不变量）；
 *   - 其余 → 未找到（提示可用格式）。
 *
 * 失败返回带定位提示的错误文案（**纯正文，不带 `[ERR:…]` 前缀**：码与前缀由调用方
 * `failedOutcomeWithCode('ARGUMENT_ERROR', …)` 一次派生，避免两套前缀并存）；成功后由调用方以完整
 * uuid 走 planManager.updatePlanItem（sessionManager.updatePlanItemStatus 保持全等匹配写点，不被污染）。
 */
function resolvePlanItemId(planItemId: string, plan: PlanItemIdPlanRef[]): PlanItemIdResolve {
  // 1. 完整 uuid 全等（含连字符，长度 36）
  if (plan.some((s) => s.id === planItemId)) return { ok: true, id: planItemId };
  // 2. 短 id（uuid 前 8 位，恒 8 字符）
  if (planItemId.length === 8) {
    const matches = plan.filter((s) => s.id.startsWith(planItemId));
    if (matches.length === 1) return { ok: true, id: matches[0]!.id };
    if (matches.length > 1) {
      return {
        ok: false,
        error: `任务项短 id "${planItemId}" 不唯一（对应 ${matches.length} 个任务项），请改用任务表行首序号定位`,
      };
    }
    return {
      ok: false,
      error: `未找到任务项 "${planItemId}"：短 id 需为 task_table_write 返回的 8 位标识，或改用任务表行首序号`,
    };
  }
  // 3. 纯数字 → 行首序号（1-based，按 order 匹配）
  if (/^\d+$/.test(planItemId)) {
    const idx = Number(planItemId) - 1;
    const planItem = plan.find((s) => s.order === idx);
    if (planItem) return { ok: true, id: planItem.id };
    return {
      ok: false,
      error: `任务项序号 ${planItemId} 超出任务表范围（当前共 ${plan.length} 个任务项，行首序号从 1 开始）`,
    };
  }
  // 4. 未知标识
  return {
    ok: false,
    error: `未找到任务项 "${planItemId}"（可用任务表行首序号或 task_table_write 返回的短 id 定位）`,
  };
}

/**
 * 默认常驻工具集（tool-exposure-model 探索草稿：默认常驻 vs 角色启动）
 *
 * 判据 A（越界判定）：副作用不越出「项目 + 会话 + 内核自有」边界 → 常驻；
 * 判据 B（来源可信）：执行对象已在仓库/技能目录沉淀 → 常驻。
 * 豁免能力白名单：角色包声明 capabilities 不影响这些工具的暴露面。
 *
 * 特权工具（不在此集，受 toolWhitelist 过滤）：web_search / web_fetch（外部网络，
 * 有真实副作用面，判据 A），run_code（LLM 现写任意代码）。
 * task_table_write / task_table_update **直接暴露**：任务表是内核 agent 完成多步任务的
 * **必要基建**（与 compress_context / remember_intel 同属"内核自有上下文维护"判据），
 * 不应由角色包能力声明决定是否可用——否则无 task:plan 能力时，引导语提示用任务表而工具
 * 不可见 = 死胡同，LLM 只能放弃改用 write_file 硬拆。
 */
export const DEFAULT_EXPOSED_TOOLS: ReadonlySet<string> = new Set([
  // 项目内读写（判据 A；写删的危险度由 confirmWrites/guest 确认层管）
  'read_file',
  // 按路径读图（与 read_file 平权）：能力位（当前 provider 是否支持视觉）不在本集裁决，
  // 由 `resolveActiveTools` 每个 step 现算裁剪——本集只回答「角色包白名单是否豁免」
  'read_image',
  'write_file',
  'delete_file',
  'list_dir',
  // 内核自有数据 / 人机交互 / 上下文维护（判据 A 基建）
  'search_memories',
  'trace_summary',
  'list_sessions',
  'compress_context', // ⚠️ loop 专有通道：不在本文件 execute() switch，由 loop 分派（AgentLoop.executeToolCalls 内 compressContext 三元分支，与 remember_intel 同分支）
  'remember_intel', // 情报区写回（LLM 私有笔记累积，随每轮装配注入）——上下文维护基建；⚠️ loop 专有通道：不在本 execute() switch，由 loop 分派（loop.ts handleRememberIntel）
  // 任务表管理（直接暴露：内核多步任务必要基建，非角色包可选能力）
  'task_table_write',
  'task_table_update',
  'ask_user', // ⚠️ loop 专有通道：不在本 execute() switch，由 loop.handleAskUser 检出挂起（loop.ts willSuspendForAsk → handleAskUser）
  'register_work',
  // 技能域（判据 A+B：来源可信；既定豁免）
  'read_skill',
  'read_resource',
  'run_skill_script',
  'list_resources',
  'list_skills',
  // 项目内既有脚本执行（判据 A+B：仓库已沉淀）；search_project 走宿主注入例外，不在此集
  'run_project_script',
  // 命令执行（§11.5 拍板：常驻开放 + deny/ask/allow 三层护栏）——
  // 不做角色包能力门：命令执行是通用脚手架（构建/测试/git 查询），按需声明会让
  // 「宿主已注入确认闸、内核已恒拦黑名单」的双层防护退化为「角色包没声明就不能用」。
  // 危险度由裁决链（deny 黑名单恒拦 / alwaysAsk 恒确认 / guest 恒确认）承担，不由暴露面承担。
  'run_command',
  'kill_command',
  // 子会话派发（判据 A：本工具 diskWrite='none'，子会话另有三重结构性只读——
  // 强制 toolReadonly='readonly' + SUBAGENT_DENIED_TOOLS + 不注入代码执行 provider / 派发端口）。
  // 常驻 = 所有角色包（含只读包）无条件可见，不再要求「未声明 capabilities」才可见；
  // ⚠️ 暴露 ≠ 可调：装配层不注入端口时它根本不进 assembledTools——子会话的深度 1 靠这一点保证，
  // 与「是否在常驻集」是两条独立判定，改动时不要合并。
  'delegate_task',
  // 小组会议（评估/评审型）：回调由装配期恒注入（`toolExec.runTeamMeeting`），工具只做串联、
  // 一次内嵌 LLM 调用，不改盘也不越项目边界（判据 A）⇒ 归常驻而非特权。
  // **无能力键**：若归特权，声明任意 capabilities 的包会静默失去它（且无键可解锁）——
  // 能力位只做权限收窄，不做功能裁剪（2026-12-13 拍板）。
  'run_team_meeting',
]);

/**
 * 子会话（子 agent v1）的 deny 集 —— 工具面第二根轴（减法），唯一口径见
 * [docs/architecture/loop-design.md §5.3]（判定必须排在 `customTools.has(name)` 之前）。
 *
 * **为什么是常量清单而不是调用方拼数组**：白名单只能加不能减，deny 是唯一的减法通道；
 * 把它写成一张有人维护、有人看得见的表，新增工具时才会被追问「子会话该不该有它」。
 *
 * **按副作用枚举，不按工具名直觉**：
 * - 写盘：`write_file` / `delete_file`（项目文件可被改坏，子会话只读）；
 * - 执行：`run_command` / `kill_command`（任意 shell 与后台进程）/ `run_project_script` /
 *   `run_skill_script`（仓库与技能脚本同样是任意执行面）/ `run_code`（LLM 现写代码）。
 *   `run_code` 是**第六条夹紧规则**（`code:execute` 属特权能力）的工具层兜底：白名单为空只是
 *   「今天看不见」，不是「结构上看不见」；只把这条规则活在 `delegate_task` 的参数校验里，
 *   将来有人绕过参数直接构造子 loop 就漏了。禁止读成「与白名单重复、可删」；
 * - 交互：`ask_user`（`readonly: true`，只读闸管不到；它会在 loop 层挂起父会话，
 *   子会话没有用户应答通道，放行等于把父 turn 挂死）；
 * - 有副作用但不写盘：`remember_intel`（写父会话的私有情报区）/ `task_table_write` /
 *   `task_table_update`（改父会话任务表）/ `register_work`（改项目级作品索引）。
 *
 * **唯一按职责而非按副作用禁的例外：`run_team_meeting`**。它无外部写副作用，但它是
 * **队长对外的评审端口**（一次 `provider.chat()` 拉 N 个 persona）：子会话只有一个角色，
 * 调它等于花一个完整 step 买一次无意义的多人自评，且这条成本路径不受派发端口
 * 并发额度（角色包策略 `act.subagentConcurrency`）约束。注意：新增工具时按副作用核一遍会漏掉这条，
 * 必须单独按「职责」再核一遍。
 *
 * **留 / 禁的界线（必须按内容判，不按 readonly 标记判）**：
 * **改内容 → 禁；只改权重 / 元数据且不改内容 → 留**。
 * 已知例外 = `search_memories`：它声明 `readonly: true`，命中即 `UPDATE accessedAt`（SQLite 真写，
 * 影响排序权重与 GC 依据），但**不改记忆正文**；禁掉等于砍掉子会话读记忆的核心只读能力。
 * 故留在名单外。下一个按「有写就禁」核这张表的人，先读这条界线再动手。
 *
 * **代价（有意选择）**：子会话不能贡献情报与任务项，由队长汇总后写入；不是遗漏。
 */
export const SUBAGENT_DENIED_TOOLS: readonly string[] = [
  // ── 写盘 ──
  'write_file',
  'delete_file',
  // ── 执行 ──
  'run_command',
  'kill_command',
  'run_project_script',
  'run_skill_script',
  // 第六条夹紧规则的工具层兜底（不是与白名单重复，禁止删除）
  'run_code',
  // ── 交互（loop 层拦截，只读闸挡不住）──
  'ask_user',
  // ── 有副作用但不写盘（改父会话 / 项目状态）──
  'remember_intel',
  'task_table_write',
  'task_table_update',
  'register_work',
  // ── 职责例外（全表唯一不按副作用禁的一项，见上方说明）──
  'run_team_meeting',
];

/**
 * 注册期无条件拒绝的工具名（**判据**见下，名单只是判据的实例化）
 *
 * 判据 —— 同时满足两条即必须登记进本集合：
 *   ① `execute()` 的 `switch (name)` 里有**同名 case**（该名字的 handler 落点被那一支占用，
 *      不会落到 `default` 的 `customTools` 回退）；
 *   ② 该名字**不在 `BUILTIN_TOOLS`** 里（在的话已被 registerTool 的上一条 guard 无条件拒绝，
 *      无需重复登记）。
 *
 * 满足判据的名字 = 「provider / 端口注入才暴露」的条件内置：provider 未注入时分支返回
 * `NOT_AVAILABLE`，注入时走注入端口；两种情况下自定义 handler 都结构性到不了 ⇒ 允许注册就是
 * 死承诺（进 `list`、`isToolExposed` 判可见，调用却恒失败）。故注册期无条件拒绝，
 * 不按 provider 是否注入分叉——把「调用期恒失败」提前成「注册期可见的错误」。
 *
 * 新增同类工具（switch 加了 case、定义又不在 `BUILTIN_TOOLS`）时本集合必须同步；
 * 漏登记由 `toolExecutor.test.ts` 的结构性守卫用例从源码反查判红，不靠人记。
 *
 * ⚠️ `search_project` 的「暴露」来自 `projectSearchProvider` 注入（`assembledTools` /
 * `isToolExposed` 各自判），与自定义注册是两条独立的路：拒绝同名自定义工具不会砍掉 provider 那条路。
 */
export const SWITCH_OWNED_TOOL_NAMES: ReadonlySet<string> = new Set([
  WEB_SEARCH_TOOL.name,
  WEB_FETCH_TOOL.name,
  RUN_CODE_TOOL.name,
  SEARCH_PROJECT_TOOL.name,
  DELEGATE_TASK_TOOL.name,
]);

/**
 * 角色包组面（工具面**又一条收紧轴** · tasks/01 §7.2 拍板）
 *
 * **只做收紧，不做放行**：组面的每一项都只能把工具**挡掉**，通过组面检查不等于通过
 * 整个判据链（`allowOnlyTools` / `denyTools` / 角色包能力位白名单 / 自定义工具仍要过）。
 * 各轴因此在 `isToolExposed` 里天然取**交集**，方向恒朝拒绝——任何一轴都不可能
 * 把另一轴挡掉的工具放回来（放行方向才是 fail-open 的来源）。
 *
 * 两个成员回答两个不同问题，不折叠：
 * - `allowedGroups`：**由 `kind` 派生的授权单位**（工种决定给哪几组）；`null` = 包未声明
 *   kind（work 缺省态）⇒ 不按组限制。
 * - `disabledGroups` / `disabledTools`：**显式禁用表**（这个工种里哪几样不给），
 *   恒为减法、无论有无 kind 都生效。
 */
export interface ToolGroupSurface {
  /** kind 派生的允许组；null = 未声明 kind（不按组限制）；非 null 时组外工具一律挡住 */
  readonly allowedGroups: ReadonlySet<ToolGroup> | null;
  /** `strategy.act.disableGroups`：整组摘除 */
  readonly disabledGroups: ReadonlySet<ToolGroup>;
  /** `strategy.act.disableTools`：单工具摘除 */
  readonly disabledTools: ReadonlySet<string>;
}

/**
 * 工具执行器
 *
 * 职责：工具注册 + 分发 + 参数校验。
 * 内置工具实现委托给 BuiltinToolHandlers。
 */
export class ToolExecutor {
  /** 自定义工具注册表（宿主项目通过 registerTool 注册领域工具；角色包专属工具也进这张表） */
  private readonly customTools = new Map<string, CustomToolEntry>();
  /**
   * 挂载展开集（工具面挂载轴 · 只对 `source: 'mcp'` 的自定义工具生效）
   *
   * 装配期由宿主经 `AgentOptions.toolMounts`（或运行期 `setToolMounts`）注入展开后的
   * 工具名清单；内核不认识 MCP，只按名字收。默认空集 = 全部未挂载。
   */
  private toolMounts: ReadonlySet<string> = new Set();
  /**
   * 会话授权展开集（工具面来源 a · S2 · 会话层内存态，不落盘）
   *
   * 用户在输入区为本会话显式指定的池内 MCP server，宿主展开成工具名后经 `setSessionGrant`
   * 注入（内核不认识 MCP，只按名字收）。判定上它是暴露来源 a：只穿透挂载轴（`source: 'mcp'`
   * 的未挂载判定）——组面前置否决 / allow-only / deny 都在它之前命中；只读闸 / 确认档 /
   * 子会话只读在执行面另行裁决，不因本集放行（D6）。默认空集 = 无会话授权。
   */
  private sessionGrant: ReadonlySet<string> = new Set();
  /**
   * 当前已注册的**角色包专属工具名**（§8 · `customTools` 的子集索引）
   *
   * 只承担「切包时该清哪些名字」这一件事，不参与暴露判定（`isToolExposed` 仍只看
   * `customTools`）——两套判据并列会让「这个工具算不算包内工具」出现第二个答案。
   */
  private readonly rolePackToolNames = new Set<string>();
  /** 内置工具处理器（路径安全 + 内置工具实现） */
  private readonly builtinHandlers: BuiltinToolHandlers;
  /**
   * 工具列表变更回调（由 assembleComponents 设置为 loop.refreshToolDefinitions）
   *
   * registerTool 调用后触发，确保 AgentLoop 的 toolDefinitions 快照和 system prompt
   * 同步更新。无 AgentLoop 时为 undefined（如纯 ToolExecutor 单元测试场景）。
   */
  private onToolsChanged?: () => void;

  /**
   * 工具白名单（capabilities → 工具映射产物，即特权声明模型）
   *
   * - `null`（默认）：全部暴露——未声明 capabilities 的角色包/无角色包时保持现状；
   * - `string[]`：在 DEFAULT_EXPOSED_TOOLS（默认常驻豁免集）之上，追加白名单内的特权工具；
   * - `[]`：仅暴露常驻豁免集（配合 toolMode=block 即全禁）。
   *
   * 语义（tool-exposure-model 探索草稿：默认常驻 vs 角色启动）：
   * 角色包声明 capabilities = 声明超越默认边界的**特权**（web:search / web:fetch / code:execute
   * 等——须在 capabilityMap 映射表内有实际工具映射），而非逐项打开本地能力。
   * ⚠️ `task:plan` **不是**特权：任务表已默认常驻（见上方 DEFAULT_EXPOSED_TOOLS 注释），映射表
   * 不为它保留条目，声明它不解锁任何工具。但声明本身**有**副作用：白名单由省略态的 `null`（全开）
   * 收窄为数组（常驻集 + 已登记能力映射出的工具），其他特权工具随之丢失；已登记的空映射键
   * （当前即 `llm:summarize`）同样只收窄、不解锁。本地只读/项目内/内核基建工具默认常驻，不受白名单过滤——
   * 修正「声明任意能力即误杀常驻工具」的暴露面不对称。
   * **全开的边界（S1a）**：`null` 的全开只覆盖内置特权工具；池内 MCP 工具（`source: 'mcp'`）
   * 不受本白名单放行，仍须角色挂载（见 `isToolExposed` 的来源二分）。
   * 白名单只控制**暴露面**（LLM 可见/可调），不改变 execute 路由。
   */
  private toolWhitelist: string[] | null = null;

  /**
   * 工具 deny 集（工具面第二根轴 · 减法，默认空 ⇒ 父会话行为零变化）
   *
   * 白名单只能加不能减，deny 是唯一能把「已经可见」的工具拿掉的通道。
   * 判定位置见 `isToolExposed` 的 deny 分支（必须早于 `customTools` 来源二分 / `projectSearchProvider` /
   * `DEFAULT_EXPOSED_TOOLS` 放行分支；组面前置否决与 allow-only 排他轴更前）。
   * 子会话 v1 由装配层在 `createSubagentToolExecutor` 里直接 `setDenyTools(SUBAGENT_DENIED_TOOLS)`。
   */
  private denyTools: ReadonlySet<string> = new Set();

  /**
   * 工具 allow-only 集（工具面排他轴 · 默认 null ⇒ 未启用，现有消费者逐字不变）
   *
   * deny 是「全集减名单」，allow-only 是「全集即名单」——后者能把 `customTools` 与
   * `DEFAULT_EXPOSED_TOOLS` 一并收口，是封闭工具面唯一可表达的形态。判据位置见
   * `isToolExposed` 的 allow-only 分支：组面前置否决更前且只挡不放行；本轴先于
   * `customTools` / `projectSearchProvider` / `DEFAULT_EXPOSED_TOOLS` / deny，否则写工具漏进来。
   *
   * 与 deny 语义互斥：同一 ToolExecutor 不得同时启用两套判据（避免同一工具两处裁决）。
   * 双向拒绝放在装配期 fail-closed，不靠调用方自觉。
   */
  private allowOnlyTools: ReadonlySet<string> | null = null;

  /**
   * 角色包组面（工具面收紧轴 · 默认 null ⇒ 未启用，既有消费者逐字不变）
   *
   * 判据是**查询期谓词**（见 `isToolExposed` 内按 `tool.group ?? 'act'` 现场判），
   * 刻意**不在装配期展开成名字清单**——agent 运行期会经 `registerTool` 注册宿主 / MCP
   * 工具，时刻在装配之后；装配期展开 = 静态快照 ⇒ 晚注册的工具漏出，
   * 而「禁了却还在」是禁用方向的 fail-open，正是用户最不能接受的失效方向。
   */
  private toolGroupSurface: ToolGroupSurface | null = null;

  /** 安全守卫（构造参数转存；本类直接用于 confirmByEntry 的命令/脚本闸与自定义工具 confirmPolicy 审批闸） */
  private readonly security: SecurityGuard;

  /** 网络搜索提供者（可选，注入时启用 web_search 工具） */
  private readonly webSearchProvider?: IWebSearchProvider;

  /** 网页抓取提供者（可选，注入时启用 web_fetch 工具；与 web_search 构成搜索→抓取闭环） */
  private readonly fetchProvider?: IFetchProvider;

  /** 代码执行提供者（可选，注入时启用 run_code 工具） */
  private readonly codeExecutionProvider?: ICodeExecutionProvider;

  /** 项目搜索提供者（可选，注入时启用 search_project 工具；等价 IDE 全局搜索） */
  private readonly projectSearchProvider?: IProjectSearchProvider;

  /** node 可执行文件路径（可选）：run_project_script 的 node runtime 分支注入真实 node 路径 */
  private readonly scriptNodePath?: string;

  /**
   * 后台任务注册表（可选，run_command background=true / kill_command 的唯一数据源）
   *
   * 由 agent 装配时注入（实例非单例，多会话互不可见——见 backgroundTasks 模块头注释）。
   * 未注入时两个工具返回 NOT_AVAILABLE：工具面仍暴露（能力缺失要如实说，不静默假装能跑），
   * 而非把工具从暴露面摘掉（那会让 LLM 以为自己看错了工具清单）。
   */
  private backgroundTasks?: BackgroundTaskRegistry;

  /**
   * 剩余对话预算提供者（可选，预算联动）
   *
   * 由 agent 装配时注入（读取 loop 最近一轮 prepare 的剩余预算），
   * 供 search_project 在预算紧张时下探结果条数上限。
   * undefined / 返回 undefined = 无预算信息，保持原行为（不做下探）。
   * 与 read_skill 等回调同款注入模式（装配时序解耦：loop 创建后才可注入）。
   */
  private budgetProvider?: () => number | undefined;

  /** 注入剩余对话预算提供者（装配时由 loop 创建后注入，见 assembler） */
  setBudgetProvider(provider: () => number | undefined): void {
    this.budgetProvider = provider;
  }

  /**
   * web_search 执行事实观察者（可选，观测留痕）
   *
   * 由 agent 装配时注入（loop.recordWebSearchEvidence，「搜不准」归因取证）：
   * 每次 web_search **实际执行后**（safeSearch 返回即发射，零结果/降级页同样发射——
   * 「没搜到」与「搜到了但不对」同为归因现场，失败按原样记录 = 诚实镜像 LLM 实际所得）。
   * 护栏硬拦的搜索不走此路（未执行即无结果面；拦截事实已在 tool 消息可见）。
   * undefined = 未注入静默跳过（纯 ToolExecutor 单测场景）。
   */
  private searchResultObserver?: (info: WebSearchExecInfo) => void;

  /** 注入 web_search 执行事实观察者（装配时由 loop 创建后注入，见 assembler） */
  setSearchResultObserver(observer: (info: WebSearchExecInfo) => void): void {
    this.searchResultObserver = observer;
  }

  /**
   * 注入后台任务注册表（装配层接线，run_command background / kill_command 数据源）
   *
   * 与 toolExec 构造解耦（注册表在 toolExec 之后创建，见 assembler），故用 setter。
   * 注入的是**实例**——多会话各自一张任务表，kill_command 够不着别的会话的进程。
   */
  setBackgroundTasks(registry: BackgroundTaskRegistry): void {
    this.backgroundTasks = registry;
  }

  /** 任务表管理回调（由 agent 装配时注入，处理 task_table_write/update） */
  planManager?: {
    writePlan: (
      mode: 'overwrite' | 'append' | 'replace',
      items: Array<{ description: string; rolePack?: string }>,
    ) => string;
    updatePlanItem: (planItemId: string, status: 'done' | 'blocked') => string;
    getPlan: () => Array<{
      id: string;
      description: string;
      status: string;
      order: number;
      rolePack?: string;
    }>;
  };

  /**
   * read_skill 技能正文读取回调（由 agent 装配时注入，处理 read_skill）
   *
   * 渐进披露 L2 数据源（两级技能统一）：先查激活角色包内嵌技能
   * （manifest.skills 的 file 指向），再查全局通用技能池（SkillManager 条目）。
   * 委托装配层注入的回调，避免 ToolExecutor 与 rolePackManager/skillManager 强耦合
   * （装配顺序：rolePackManager 在 toolExec 之后创建，用回调注入解耦时序）。
   * 未注入时 read_skill 返回不可用提示。
   */
  readSkill?: (skillName: string) => Promise<string | null>;

  /**
   * read_resource 资源读取回调（由 agent 装配时注入，处理 read_resource）
   *
   * 渐进披露 L3：读取技能的 resources/ 目录下的参考资料。
   * 委托装配层注入的回调，避免 ToolExecutor 与 rolePackManager/skillManager 强耦合。
   */
  readResource?: (skillName: string, resourcePath: string) => Promise<string | null>;

  /**
   * run_skill_script 脚本执行回调（由 agent 装配时注入，处理 run_skill_script）
   *
   * 渐进披露 L3：执行技能的 scripts/ 目录下的可执行脚本。
   * 脚本源码不进入 LLM 上下文，仅执行结果返回。
   *
   * B2-a 契约加宽：返回**结构化执行事实**而非已格式化字符串——格式化与 outcome
   * 派生都在 ToolExecutor 单点完成（与 run_project_script 同源），
   * 消除「exitCode/timedOut 在装配边界被压成文本」的事实丢失。
   */
  runSkillScript?: (
    skillName: string,
    scriptPath: string,
    args: string[],
    /** 中断信号（TOOL-ABORT-KILL-1）：闭包把它透传给内核 runSkillScript，中断时先杀树再返回 */
    signal?: AbortSignal,
  ) => Promise<ScriptExecutionResult | null>;

  /**
   * run_skill_script 脚本路径解析回调（由 agent 装配时注入，CMD-1-CONTENT）
   *
   * 与 `runSkillScript`（执行回调）是**同一个解析函数的两面**（assembler 内共用
   * `resolveSkillScriptTarget`）：本回调只返技能脚本的绝对路径、不执行。确认点用它
   * 定位脚本文件读正文，经 `confirmByEntry` 的 `content` 参喂同一个 `classifyCommand`
   * ——技能脚本执行面此前面向「来源可信」免检（CMD-1-BYPASS 最后一面），现与
   * run_code / run_project_script 对齐黑名单底线（deny 恒拦 / always-ask 恒弹）。
   * 未注入时 run_skill_script 不传正文（维持档位判据），执行面行为不变。
   */
  resolveSkillScript?: (skillName: string, scriptPath: string) => string | null;

  /**
   * list_resources 资源清单回调（由 agent 装配时注入）
   *
   * 渐进披露 L3：列出技能的 resources/ 目录下所有资源文件。
   */
  listResources?: (skillName: string) => Promise<string>;

  /**
   * list_skills 技能清单回调（由 agent 装配时注入）
   *
   * 渐进披露 L1 补充：列出当前可用的所有技能清单。
   */
  listSkills?: () => Promise<string>;

  /**
   * register_work 作品索引登记回调（由 agent 装配时注入，处理 register_work）
   *
   * 作品投影：用户主动触发登记一件作品（文档/代码/笔记）
   * 为项目级 JSON 索引，写 <memoraDir>/work-projections.json（纯元数据指针）。
   * 委托装配层注入的回调，避免 ToolExecutor 与 WorkProjectionManager 强耦合
   * （与 read_skill 同款注入模式）。未注入时 register_work 返回不可用提示。
   *
   * 返回面见 `RegisterWorkCallbackResult`：成功给**已渲染文案**、失败给**原因码**。
   */
  registerWork?: (sourcePath: string, description: string) => Promise<RegisterWorkCallbackResult>;

  /**
   * run_team_meeting 评估/评审型会议回调（由 agent 装配时注入，处理 run_team_meeting）
   *
   * 工具内嵌 LLM 调用的新形态：回调持有 rolePackManager（组解析 + persona 全文）与
   * 前台 provider（单次 chat），在装配层闭包中实现一次调用注入多角色 persona 的会议。
   * 委托装配层注入的回调，避免 ToolExecutor 与 rolePackManager/llm 强耦合（同 readSkill 模式）。
   * 未注入时 run_team_meeting 返回不可用提示。
   */
  runTeamMeeting?: (group: string, topic: string) => Promise<string>;

  /**
   * delegate_task 派发端口（由 agent 装配时注入；**子会话装配不注入**）
   *
   * 结构性深度 1：子会话的 ToolExecutor 从不设置本端口 ⇒ `delegate_task` 不进
   * `assembledTools` ⇒ 子会话既看不见也调不动，不靠运行时计数判深度。
   *
   * 端口返回**结构化结果**（终态 + 文本），执行器据终态定 outcome：只有 `completed` 记 ok。
   * 未注入时 delegate_task 不暴露（父会话默认注入，单测/极简装配可不注入）。
   * 私有：唯一的写入入口是 `setDelegateTask`（装配注入后不再变更，收窄可达成员面）。
   */
  private delegateTask?: (
    request: DelegateTaskRequest,
    signal?: AbortSignal,
  ) => Promise<DelegateTaskPortResult>;

  constructor(
    projectPath: string,
    security: SecurityGuard,
    memoryIndex: IMemoryStorage,
    /** 网络搜索提供者（可选，不传则不启用网络搜索能力） */
    webSearchProvider?: IWebSearchProvider,
    /** 会话存储（可选，trace_summary 溯源原始对话用） */
    sessionStore?: ISessionStore,
    /** 网页抓取提供者（可选，不传则不启用 web_fetch 工具） */
    fetchProvider?: IFetchProvider,
    /** 代码执行提供者（可选，不传则不启用 run_code 工具） */
    codeExecutionProvider?: ICodeExecutionProvider,
    /** 项目搜索提供者（可选，不传则不启用 search_project 工具） */
    projectSearchProvider?: IProjectSearchProvider,
    /** node 可执行文件路径（可选）：run_project_script 的 node runtime 分支注入真实 node 路径 */
    scriptNodePath?: string,
    /** 多根工作区成员（DSK-404；缺省 = 单根旧行为） */
    projectRoots?: readonly ProjectRoot[],
  ) {
    this.webSearchProvider = webSearchProvider;
    this.fetchProvider = fetchProvider;
    this.codeExecutionProvider = codeExecutionProvider;
    this.projectSearchProvider = projectSearchProvider;
    // 脚本执行 node 路径：存实例属性，run_project_script 分支透传给内核执行器
    this.scriptNodePath = scriptNodePath;
    // 转存 SecurityGuard 引用：命令闸 / 脚本闸（confirmByEntry）与自定义工具 confirmPolicy 审批闸共用
    this.security = security;
    // 内置工具实现 + 路径安全委托给 BuiltinToolHandlers
    // 构造参数仅用于初始化 BuiltinToolHandlers，ToolExecutor 自身不再持有这些引用
    this.builtinHandlers = new BuiltinToolHandlers(
      projectPath,
      security,
      memoryIndex,
      sessionStore,
      projectRoots,
    );
  }

  /**
   * 注入 MemoryInspector，启用 search_memories 的纯关键词检索后端（无向量后端）。
   * assembler 中它依赖 loop/history、后于 toolExec 构造，故用「构造后注入」——装配期经
   * toolExec.setMemoryInspector(...) 接线，未注入时 search_memories 保持基础内存查询行为。
   *
   * @param inspector 记忆搜索器（纯关键词，含 superseded 过滤 + 溯源揭示）
   */
  setMemoryInspector(inspector: MemoryInspector): void {
    this.builtinHandlers.setMemoryInspector(inspector);
  }

  /**
   * 注入 memoryRecalled 事件发射回调（宿主感知「LLM 查询记忆命中 N 条」，§2.4 保留改语义定案）。
   * 转发给 builtinHandlers：search_memories 命中记忆时触发，为全库**唯一** memoryRecalled
   * 发射位（无 warmRecall 等其他发射路径）。
   *
   * @param callback 命中回调（载荷类型 = AgentEventMap['memoryRecalled'] 单一真源：count 命中条数 /
   *   query 检索词 / hits 命中明细 / toolCallId 本次调用配对键），缺省注入则工具静默（无宿主 no-op）
   */
  setOnMemoryRecalled(callback: (info: AgentEventMap['memoryRecalled']) => void): void {
    this.builtinHandlers.setOnMemoryRecalled(callback);
  }

  /**
   * 注入召回互斥排除集提供者（memory-tool-recall-design §5.1 工具互斥），
   * 转发给 builtinHandlers：search_memories 用它排除「正文或摘要已在眼前」的轮次 round-summary。
   * assembler 中装配期 wiring（与 setMemoryInspector 同一时机），缺省不注入则工具不过滤。
   *
   * @param provider 返回当前会话「内容已在上下文」的 roundId 精确集合（无参，从 loop 视图派生）
   */
  setExclusionRoundIdsProvider(provider: () => ReadonlySet<string>): void {
    this.builtinHandlers.setExclusionRoundIdsProvider(provider);
  }

  /**
   * 注入后台任务槽位调度器，转发给 builtinHandlers：search_memories 命中 touch 走实例级限流。
   * 与 SeedDeps 的调度器同一实例（装配期 wiring），纳入 Agent.close() 单点等待。
   *
   * @param scheduler Agent 实例级后台任务调度器
   */
  setBackgroundTaskScheduler(scheduler: BackgroundTaskScheduler): void {
    this.builtinHandlers.setBackgroundTaskScheduler(scheduler);
  }

  /**
   * 注册自定义工具
   *
   * 宿主项目调用此方法注册领域专属工具（如 run_tests、query_database、send_email 等业务专属操作）。
   * 工具名不能与内置工具重复（含「名字被 `execute()` 同名 switch 分支占用、定义又不在
   * `BUILTIN_TOOLS` 内」的条件内置——判据与实例见 `SWITCH_OWNED_TOOL_NAMES`，
   * 这些名字**无条件拒绝**，与 provider / 端口是否注入无关），也不能重复注册。
   * 注册后工具会出现在 `tools.list` 列表中，
   * LLM 可通过 tool_call 调用，execute() 会路由到 handler。
   * **注册 ≠ 可见（S1a）**：`source: 'mcp'` 的注册结果仍受角色挂载收窄（未挂载不进
   * `list`、`execute` 闸同拒），只有 `source: 'host'`（缺省）才是注册即暴露。
   *
   * @param definition 工具定义（名称、描述、参数 schema）
   * @param handler 工具执行处理器
   * @param options 注册选项：`source` 来源（缺省 `'host'`；MCP 唯一注册入口必须显式传 `'mcp'`）
   * @throws 工具名与内置工具冲突或已注册时抛错
   */
  registerTool(
    definition: ToolDefinition,
    handler: ToolHandler,
    options?: { source?: 'host' | 'mcp' },
  ): void {
    // 命名判据单点住在 strategyKeys.TOOL_NAME_PATTERN（与 validator / registerRolePackTools 同源）
    if (!definition.name || !TOOL_NAME_PATTERN.test(definition.name)) {
      throw configError(
        `工具名无效："${definition.name}"`,
        '必须以字母/下划线开头，只含字母/数字/下划线',
        ['请检查工具名称是否符合命名规范'],
      );
    }
    // 不允许覆盖已暴露的内置工具
    if (BUILTIN_TOOLS.some((t) => t.name === definition.name)) {
      throw configError(`不能覆盖内置工具：${definition.name}`, undefined, [
        '请使用不同的工具名称',
      ]);
    }
    // 条件内置（provider 注入才暴露）：名字被 execute() 的同名 switch 分支结构性占用，
    // 自定义 handler 永远到不了 default 回退 ⇒ 注册期无条件拒绝（不按 provider 是否注入分叉）。
    // 这不是「覆盖」语义问题：未注入时也拒绝，是把「调用期恒失败」提前成「注册期可见的错误」。
    if (SWITCH_OWNED_TOOL_NAMES.has(definition.name)) {
      throw configError(`不能覆盖内置工具：${definition.name}`, undefined, [
        '请使用不同的工具名称',
      ]);
    }
    // 不允许重复注册
    if (this.customTools.has(definition.name)) {
      throw configError(`工具已注册：${definition.name}`, undefined, [
        '请使用不同的工具名称，或先注销已有工具',
      ]);
    }
    this.customTools.set(definition.name, {
      definition,
      handler,
      source: options?.source ?? 'host',
    });
    logger.info({ tool: definition.name }, '自定义工具已注册');
    // 触发 AgentLoop 刷新 toolDefinitions 快照 + system prompt
    // 未设置回调时（如单元测试）静默跳过
    this.onToolsChanged?.();
  }

  /**
   * 移除自定义工具（运行时可注销）
   *
   * 供测试清理使用，也是宿主动态工具的生命周期出口：MCP server 停用 / 连接断开时
   * 由宿主调用注销对应工具（方案-MCP工具接入 §6）。仅能移除通过 registerTool 注册的
   * 自定义工具，无法移除内置工具。
   * 注销后触发 onToolsChanged：AgentLoop 的 toolDefinitions 快照与 system prompt 自动刷新，
   * 工具从模型可见列表消失（进行中 step 仍持旧快照的竞态已登记方案 §10）。
   *
   * @param name 工具名称
   */
  removeTool(name: string): void {
    if (this.customTools.has(name)) {
      this.customTools.delete(name);
      this.onToolsChanged?.();
    }
  }

  /**
   * 注册角色包专属工具（§8 · 随包启停，与 `customTools` 同处一份注册表）
   *
   * 名字真源就是本方法维护的 `rolePackToolNames`——Agent **只调不存**（§8.4 R4）：
   * Agent 另存一份名单就是第二真源，切包失败即漂移。
   *
   * **先全量预检、再逐个注册**（§8.9 R9）：任一名字与内置 / 条件内置 / 已注册工具冲突，
   * 则**一个都不注册**并逐个报出冲突名——半注册会让「包声明了 3 个工具，实际只到 2 个」
   * 且没有任何地方能看出来。
   *
   * 暴露语义与宿主原生工具同族（`isToolExposed` 的 `customTools` 分支 `source: 'host'`）：
   * 不受角色包能力位白名单过滤（包内工具进不了子会话，§8.1 #12），但**受**
   * `disableGroups` / `disableTools` 约束（组面判据排在该分支之前）。MCP 桥接工具走
   * `source: 'mcp'` 分支（按角色挂载收窄），不属本方法的豁免面。
   *
   * @param entries 工具定义 + 处理器（处理器由 Agent 在装配期绑定执行器）
   * @returns 实际注册的工具名（冲突时为空数组）
   */
  registerRolePackTools(
    entries: ReadonlyArray<{ definition: ToolDefinition; handler: ToolHandler }>,
  ): string[] {
    if (entries.length === 0) return [];

    /** 冲突明细（name + 原因）；非空 ⇒ 一个都不注册 */
    const conflicts: Array<{ name: string; reason: string }> = [];
    for (const { definition } of entries) {
      const name = definition.name;
      if (!name || !TOOL_NAME_PATTERN.test(name)) {
        conflicts.push({ name, reason: '工具名无效' });
      } else if (BUILTIN_TOOLS.some((t) => t.name === name)) {
        conflicts.push({ name, reason: '与内置工具同名' });
      } else if (SWITCH_OWNED_TOOL_NAMES.has(name)) {
        conflicts.push({ name, reason: '与条件内置工具同名' });
      } else if (this.customTools.has(name)) {
        conflicts.push({ name, reason: '已注册（宿主工具或另一包的工具）' });
      }
    }
    if (conflicts.length > 0) {
      // 逐个报出（§8.7 锚点 12）：只报第一个会让用户改完又撞下一个
      for (const c of conflicts) {
        logger.error({ tool: c.name, reason: c.reason }, '角色包工具未注册（同名冲突，全量放弃）');
      }
      return [];
    }

    for (const { definition, handler } of entries) {
      // 角色包工具是内核/宿主注册面（非 MCP 桥接）⇒ source 恒 'host'（注册即暴露，受组面约束）
      this.customTools.set(definition.name, { definition, handler, source: 'host' });
      this.rolePackToolNames.add(definition.name);
    }
    // 一次性触发刷新：逐个触发会让 loop 在中间态重建多次快照（无收益的抖动）
    this.onToolsChanged?.();
    logger.info({ tools: entries.map((e) => e.definition.name) }, '角色包专属工具已注册');
    return entries.map((e) => e.definition.name);
  }

  /**
   * 注销当前包的全部角色包专属工具（切包 / 清包时调用）
   *
   * 只动 `rolePackToolNames` 里的名字——宿主注册的工具与 MCP 工具不受影响
   * （挂载轴 `toolMounts` 也不在此清理：挂载集属于角色配置，不随包内工具清空）。
   * 切走再切回时工具表逐项相等（§8.7 锚点 2）依赖「这里全量清干净」。
   */
  clearRolePackTools(): void {
    if (this.rolePackToolNames.size === 0) return;
    for (const name of this.rolePackToolNames) {
      this.customTools.delete(name);
    }
    this.rolePackToolNames.clear();
    this.onToolsChanged?.();
  }

  /**
   * 设置工具列表变更回调
   *
   * 由 assembleComponents 在构造 AgentLoop 后调用，将 loop.refreshToolDefinitions
   * 绑定到 registerTool 的副作用链路中。这样宿主调用 registerTool 注册工具后，
   * AgentLoop 的 toolDefinitions 快照和 system prompt 会自动刷新，
   * 无需宿主手动调用 refreshToolDefinitions。
   *
   * @param callback 工具列表变更时的回调（传 undefined 清除回调）
   */
  setOnToolsChanged(callback: (() => void) | undefined): void {
    this.onToolsChanged = callback;
  }

  /**
   * 设置工具白名单（换角色 → 工具集切换）
   *
   * 角色包激活/切换时由 Agent 调用（getActiveCapabilities → resolveCapabilityTools），
   * 把中立能力声明映射为 memora 工具白名单。变更后触发 onToolsChanged，
   * AgentLoop 的 toolDefinitions 快照与 system prompt 自动刷新。
   *
   * @param whitelist 白名单工具名数组；null=全部暴露（默认，无能力声明时）
   */
  setToolWhitelist(whitelist: string[] | null): void {
    this.toolWhitelist = whitelist;
    this.onToolsChanged?.();
  }

  /** 获取当前工具白名单（null=全部暴露） */
  get currentToolWhitelist(): string[] | null {
    return this.toolWhitelist;
  }

  /**
   * 设置工具 deny 集（工具面第二根轴 · 减法）
   *
   * 白名单只能加不能减，要把「已经可见」的工具拿掉只能靠 deny。装配期一次性注入
   * （与 `setImageReadPort` 同形态）；空数组是默认态，父会话行为零变化。
   * 子会话 v1 传 `SUBAGENT_DENIED_TOOLS`（常量清单，禁止调用方随手拼）。
   *
   * @param tools 禁止暴露和执行的工具名（不存在的名字无副作用）
   */
  setDenyTools(tools: readonly string[]): void {
    // 与 allow-only 互斥：两套判据并存 = 同一工具两处裁决。空数组是默认态不触发冲突。
    if (tools.length > 0 && this.allowOnlyTools !== null) {
      throw new Error(
        'denyTools 与 allowOnlyTools 语义互斥：同一 Agent 不得同时启用两套工具面判据',
      );
    }
    this.denyTools = new Set(tools);
    // 暴露面变化 ⇒ 通知 loop 刷新 toolDefinitions 快照与 system prompt（同 setToolWhitelist）
    this.onToolsChanged?.();
  }

  /**
   * 设置 allow-only 排他工具面（装配期一次性注入，与 `setDenyTools` 同形态）
   *
   * `null`（默认）= 不启用，既有 deny / 白名单路径逐字不变；
   * 数组（含空数组）= 启用，只有名单内的工具可见且可执行——空数组是「一个都不给」的显式形态。
   * 判定在 `isToolExposed` 的 allow-only 分支（组面前置否决更前且只挡不放行），先于
   * `customTools` / `projectSearchProvider` / `DEFAULT_EXPOSED_TOOLS` / deny。
   *
   * @param tools 允许暴露与执行的工具名；null = 退出排他模式
   */
  setToolAllowOnly(tools: readonly string[] | null): void {
    // 与 deny 互斥：非空 deny 表示调用方已选减法轴，此处 fail-closed 而非静默覆盖。
    // null 是撤销排他、回到既有路径，任何时候都允许（与 deny 是否为空无关）。
    if (tools !== null && this.denyTools.size > 0) {
      throw new Error(
        'allowOnlyTools 与 denyTools 语义互斥：同一 Agent 不得同时启用两套工具面判据',
      );
    }
    // allow-only 与组面**不互斥**：两者都只能收紧，`isToolExposed` 里取交集即可。
    // （曾经的「双正向面并存即 throw」守卫已撤：它会迫使 Agent 清掉宿主封闭面才能切到
    //  assistant 包，而宿主 allowOnly 只在装配期设一次、切回时不恢复 ⇒ 封闭面被永久炸开。）
    this.allowOnlyTools = tools === null ? null : new Set(tools);
    this.onToolsChanged?.();
  }

  /**
   * 设置角色包组面（工具面第三条轴 · 与 `setDenyTools` / `setToolAllowOnly` 同范式）
   *
   * `null` = 退出组面（回到既有判据链）；对象 = 启用。
   *
   * **与另外两轴不互斥、不互相清除**：组面只做收紧，`isToolExposed` 里与 allow-only /
   * deny / 能力位白名单天然取交集。这样任意切包顺序都不需要「保存 / 恢复」上一轴的值——
   * 一旦引入清除与恢复，就会产生「切到 A 包清空、切回 B 包不恢复」的 fail-open 窗口
   * （宿主 allowOnly 只在装配期设一次，运行期无人重设）。
   *
   * 单轴规则（§7.2）的落地形态因此是**遮蔽而非清除**：激活角色包声明了 `kind` 且派生出
   * 正向组（当前即 `assistant`）时，组谓词把组外工具挡掉，宿主 `allowOnlyTools` 的
   * 交集不改变结论；未声明 `kind` ⇒ `allowedGroups === null`，组面完全不限制（存量零变化）。
   *
   * @param surface 组面；null = 退出
   */
  setToolGroupSurface(surface: ToolGroupSurface | null): void {
    // 本方法在每轮 Prepare 都会被调用（applyRolePackToolExposure），null 未变时早退——
    // 否则存量包（无 kind、无禁用表）每轮都白触发一次 onToolsChanged → 重建 system prompt
    if (this.toolGroupSurface === surface) return;
    this.toolGroupSurface = surface;
    this.onToolsChanged?.();
  }

  /**
   * 注入图片摄取端口（`read_image` 的宿主实现）。
   *
   * 本类不做能力裁决：可用性（端口存在 + **路由后** provider 支持视觉）由 loop 的
   * `resolveActiveTools` 逐 step 现算。`DEFAULT_EXPOSED_TOOLS` 只回答角色包白名单是否豁免。
   */
  setImageReadPort(port: ImageReadPort): void {
    this.builtinHandlers.setImageReadPort(port);
  }

  /**
   * 注入 delegate_task 派发端口（与 `setImageReadPort` 同形态的装配期注入）
   *
   * 注入即暴露：`assembledTools` 按端口存在性决定是否加入 `DELEGATE_TASK_TOOL`，
   * 因此**不注入 = 结构上不可见**（子会话装配刻意不调用本方法，深度 1 不靠计数）。
   *
   * @param port 派发实现（请求 + 父 turn 中止信号 → 结构化终态与结果文本）
   */
  setDelegateTask(
    port: (request: DelegateTaskRequest, signal?: AbortSignal) => Promise<DelegateTaskPortResult>,
  ): void {
    this.delegateTask = port;
    // 暴露面变化 ⇒ 通知 loop 刷新 toolDefinitions 快照与 system prompt
    this.onToolsChanged?.();
  }

  /**
   * 当前已装配的工具定义（暴露判定的原料 · 与 `list` 同源）
   *
   * 「已装配」= 内置工具 + 已注入 provider 的条件工具 + 宿主注册的自定义工具 + search_project。
   * 本 getter **不做任何暴露过滤**——是否对外暴露由 `isToolExposed()` 判定，暴露面（`list`）
   * 与执行闸（`execute`）都从同一个判定取答案，避免「两套白名单逻辑」各写一份。
   */
  private get assembledTools(): ToolDefinition[] {
    // 条件性包含外部信息工具：仅当注入了对应 provider 时才存在
    // - web_search：webSearchProvider 注入时
    // - web_fetch：fetchProvider 注入时（与 web_search 构成搜索→抓取闭环）
    // - run_code：codeExecutionProvider 注入时
    // - search_project：projectSearchProvider 注入时（项目内搜索，等价 IDE 全局搜索）
    let baseTools = BUILTIN_TOOLS;
    if (this.webSearchProvider) baseTools = [...baseTools, WEB_SEARCH_TOOL];
    if (this.fetchProvider) baseTools = [...baseTools, WEB_FETCH_TOOL];
    // delegate_task：仅当装配层注入派发端口时存在（**子会话不注入 ⇒ 结构性不可见**，
    // 这是「深度固定 1」的实现方式，不依赖运行时计数）
    if (this.delegateTask) baseTools = [...baseTools, DELEGATE_TASK_TOOL];
    // run_code 定义按宿主执行器声明生成（命令执行能力方案 §10.4-①(b)）：声明 supportedLanguages →
    // 描述列举「支持：a、b、c」；未声明 → buildRunCodeTool 缺省形态（去承诺文案，不列举）
    if (this.codeExecutionProvider)
      baseTools = [...baseTools, buildRunCodeTool(this.codeExecutionProvider.supportedLanguages)];

    return [
      ...baseTools,
      ...[...this.customTools.values()].map((e) => e.definition),
      // search_project 作为宿主注入工具（方案乙）：注入即存在，追加在自定义工具之后
      ...(this.projectSearchProvider ? [SEARCH_PROJECT_TOOL] : []),
    ];
  }

  /**
   * 设置挂载展开集（工具面挂载轴 · S1a）
   *
   * 只对 `source: 'mcp'` 的自定义工具生效（宿主原生 `source: 'host'` 不受挂载约束）。
   * 装配期可经 `AgentOptions.toolMounts` 提供初始值；MCP 连接后工具名才可知，宿主实际在装配期
   * 用当前激活角色包解析挂载表、并在 `registerServerTools` 逐 server 调用点展开后经本方法注入 / 更新。
   * 内核不认识 MCP：这里只收展开后的工具名，传空集 = 全部未挂载。
   *
   * @param names 该角色挂载展开后的工具名集合
   */
  setToolMounts(names: Iterable<string>): void {
    const next = new Set(names);
    // 内容未变不触发刷新（宿主在 list_changed / 热更后会重算展开，无变化时别白重建提示词）
    if (next.size === this.toolMounts.size && [...next].every((n) => this.toolMounts.has(n))) {
      return;
    }
    this.toolMounts = next;
    this.onToolsChanged?.();
  }

  /**
   * 设置会话授权展开集（工具面来源 a · S2 · 会话层内存态，不落盘）
   *
   * 只对 `source: 'mcp'` 的自定义工具生效：命中的未挂载工具在本会话内视为已暴露（来源 a），
   * 与角色挂载（来源 b）在判定链上并列为 OR，**不是**更高优先级的特权分支——组面前置否决 /
   * allowOnly / deny 均在它之前命中，只读闸 / 确认档 / 子会话只读在执行面另行裁决（D6）。
   * 内核不认识 MCP：这里只收宿主展开后的工具名，传空集 = 撤销全部会话授权。
   * 会话生命周期由宿主管理（切会话清空）；内容未变不触发工具面刷新。
   *
   * @param names 本会话授权的工具名集合
   */
  setSessionGrant(names: Iterable<string>): void {
    const next = new Set(names);
    if (next.size === this.sessionGrant.size && [...next].every((n) => this.sessionGrant.has(n))) {
      return;
    }
    this.sessionGrant = next;
    this.onToolsChanged?.();
  }

  /**
   * 「某工具此刻是否暴露」的唯一判定（EXPOSURE-GATE-1 单点）
   *
   * 暴露面（`list`）与执行闸（`execute`）共用本方法：前者决定「摆给 LLM 看什么」，
   * 后者决定「模型硬点名时放不放行」。只此一份规则，不并列第二套判据——五条收紧判据在此
   * 汇合（组面 / allow-only 排他 / deny 减法 / 挂载轴 / 能力位白名单），除 allow-only 与 deny
   * 双向互斥外，其余各轴**取交集、互不清除**（方向恒朝拒绝）。
   *
   * 判据分层（tool-exposure-model 特权声明模型 + S1a 来源二分）：
   * - **组面：前置否决层，只挡不放行**——`toolGroupSurface` 非 null 时，先按显式禁用表 /
   *   禁用组 / `kind` 派生的正向组否决；**组内命中不直接放行**，继续走下面的链
   *   （否则助手包会绕过宿主 allow-only 封闭面与能力位白名单）。默认 null 不启用。
   * - **allow-only 集：第零层，排他**——非 null 时只有名单内工具可见 / 可执行，`customTools`
   *   与常驻集一律不豁免。封闭工具面（只给会话管理工具）唯一可表达的形态；默认 null 不启用。
   * - **deny 集：第一层，且必须早于 `customTools` 判定**——宿主注册的自定义工具在 deny 之外
   *   本可放行，deny 排在它后面就等于写工具绕过 deny（变异测试钉住）；
   * - **自定义工具按 `source` 二分（S1a · D2）**：`'host'`（宿主原生，含角色包工具）放行；
   *   `'mcp'`（MCP 桥接）命中 `sessionGrant`（来源 a · 会话授权，S2）或 `toolMounts`（来源 b ·
   *   角色挂载展开集）即放行，不落白名单 / 常驻豁免——`toolWhitelist === null` 的全开只覆盖
   *   内置特权工具，不构成对 MCP 的放行；会话授权只穿透挂载轴（组面 / allowOnly / deny 更前）；
   * - search_project：注入即暴露（宿主能力面，角色包能力声明不越权过滤）；
   * - DEFAULT_EXPOSED_TOOLS：常驻豁免集，无条件暴露（能力收窄只收窄特权工具）；
   * - 其余特权工具：`toolWhitelist === null` 全暴露；非 null 只在名单内暴露
   *   （`[]` 即仅常驻集：角色无任何特权能力时，本地能力仍完整可用）。
   *
   * ⚠️ 本判定**不消费** loop 的逐轮过滤（`searchDisabled` 等）：执行闸只回答「能力面是否暴露」，
   * 搜索限额等运行时护栏仍由 GuardRail 挡（reason=`search_limit`）。若把逐轮屏蔽并入本判定，
   * 会产生「模型本轮刚看到、执行时却判未暴露」的假拒——已知边界，见下方 execute 闸注释。
   *
   * @param name 工具名
   * @returns 此刻是否在 LLM 可见的工具面内
   */
  private isToolExposed(name: string): boolean {
    return this.exposureBlockLayer(name) === null;
  }

  /**
   * 暴露判定链的唯一实现：返回首个挡下 `name` 的层；`null` = 放行
   *
   * `isToolExposed` 是它的布尔投影，S0 诊断出口 `explainToolSurface` 的层号也取自这里——
   * 链序只写这一份，任何地方复制层序都是第二真源（改链不会红，诊断开始说谎）。
   *
   * @param name 工具名
   * @returns 首个挡下它的层标识；放行返回 null
   */
  private exposureBlockLayer(name: string): ExposureBlockLayer | null {
    const surface = this.toolGroupSurface;
    if (surface !== null) {
      // ① 显式禁用表（减法）：用户点名关掉的工具 / 组，任何轴都不得把它漏回来
      if (surface.disabledTools.has(name)) return 'group:disabledTools';
      const group = this.groupOf(name);
      if (surface.disabledGroups.has(group)) return 'group:disabledGroups';
      // ② kind 派生的正向组：**只挡不放行**——组外挡掉，组内继续走下面的既有判据链。
      //    刻意不在此放行：`allowOnlyTools` / 角色包能力位白名单 / deny / 自定义工具
      //    必须仍然生效，否则助手包会绕过宿主的封闭面与包自身的能力声明（放宽 = fail-open）。
      if (surface.allowedGroups !== null && !surface.allowedGroups.has(group)) {
        return 'group:allowedGroups';
      }
    }
    // allow-only 排他轴：组面前置否决之后的第一道放行判据，先于自定义工具 / 常驻集 / deny
    // （封闭工具面的危险方向是漏：新工具默认进去，而不是缺）。null = 未启用，落到既有判据链。
    if (this.allowOnlyTools !== null) {
      return this.allowOnlyTools.has(name) ? null : 'allowOnly';
    }
    // deny 是唯一减法：必须早于 `customTools` 判定（否则 MCP / 自定义写工具绕过）。
    // ⚠️ 这里**不是**「全方法第一行」：`allowOnlyTools` 是第零层排他轴，位置更前（两者互斥，
    // 守卫见 setToolAllowOnly）——旧注释写「必须排第一行」，会诱导后来者在 allow-only 之前插判据，
    // 反而破坏排他性（2026-12-13 订正）。
    if (this.denyTools.has(name)) return 'deny';
    // 自定义工具按来源二分（S1a · D2）：宿主原生恒放行；MCP 桥接只认挂载展开集
    const custom = this.customTools.get(name);
    if (custom) {
      if (custom.source === 'host') return null;
      // 来源 a 会话授权（S2）：本会话显式指定的 MCP 工具，只穿透挂载轴（组面 / allowOnly / deny 均已在前）
      if (this.sessionGrant.has(name)) return null;
      return this.toolMounts.has(name) ? null : 'mount';
    }
    // search_project 注入即暴露（方案乙）：本地只读，等价 read_file 的只读语义
    if (this.projectSearchProvider && name === SEARCH_PROJECT_TOOL.name) return null;
    // 常驻豁免集恒暴露（LLM 工具面不因角色包能力声明收窄本地能力）
    if (DEFAULT_EXPOSED_TOOLS.has(name)) return null;
    // 特权工具按白名单过滤（null = 内置特权工具全暴露；数组 = 仅名单内）
    return this.toolWhitelist === null || this.toolWhitelist.includes(name) ? null : 'whitelist';
  }

  /**
   * 工具面诊断出口（R15 / S0）：给定当前装配态，输出最终可见清单 + 每项被挡的层号与原因
   *
   * 🔴 红线：本方法只读并解释——可见性直接调 `isToolExposed`，被挡层号来自同一条
   * `exposureBlockLayer` 判定链（`isToolExposed` 即它的布尔投影），**不得在此复制层序**。
   * 复制层序即第二个真源：链改了这里不会红，诊断会开始说谎。零运行时行为变化。
   *
   * @returns `visible` 与 `list` 逐项相等（同序）；`blocked` 列出已装配但被挡的工具
   */
  explainToolSurface(): ToolSurfaceExplanation {
    const visible: string[] = [];
    const blocked: ToolSurfaceExplanation['blocked'] = [];
    for (const tool of this.assembledTools) {
      if (this.isToolExposed(tool.name)) {
        visible.push(tool.name);
        continue;
      }
      // 未放行 ⇒ 判定链必返回了某个挡下层（`?? 'whitelist'` 只为类型收窄，不可达）
      const layer = this.exposureBlockLayer(tool.name) ?? 'whitelist';
      blocked.push({ name: tool.name, layer, reason: EXPOSURE_BLOCK_REASONS[layer] });
    }
    return { visible, blocked };
  }

  /**
   * 查工具所属组（组谓词的取值口 · 查询期现场判，不走装配期快照）
   *
   * `tool.group ?? 'act'`：**缺省 fail-closed 归 `act`**（最保守）——新工具 / 晚注册的
   * 宿主与 MCP 工具漏标 group 时，只会被纯只读包一起禁掉（方向朝拒绝），
   * 不会被静默当成无害而漏进助手包。查不到定义（禁用表里的拼错名字）同样归 `act`。
   *
   * 每次现读 `assembledTools` 而不缓存索引：自定义工具可在运行期注册，
   * 缓存一旦失效判据就变成旧快照——正是本方法要避免的形态。
   *
   * @param name 工具名
   * @returns 所属组（readonly / act / orchestrate）
   */
  private groupOf(name: string): ToolGroup {
    const def = this.assembledTools.find((t) => t.name === name);
    return def?.group ?? 'act';
  }

  /**
   * 该工具名是否**已注册**（只看装配面，不看是否暴露）。
   *
   * 供装配期核对 `strategy.act.disableTools` 用：拼错的名字在 `isToolExposed` 里永远匹配不上，
   * 结果是「用户以为关了、实际开着」（禁用方向 fail-open）。validator 是纯函数拿不到注册表，
   * 这类核对只能在有 IO 的调用方做，故提供本口。
   *
   * @param name 工具名
   * @returns 是否存在于当前装配面（含宿主 / MCP 自定义工具）
   */
  isKnownTool(name: string): boolean {
    return this.assembledTools.some((t) => t.name === name);
  }

  /**
   * 获取所有工具定义（getter 风格，与 persona/skill 一致）
   *
   * 暴露模型语义见 `isToolExposed`（单点）；此处**只做过滤**，保持 `assembledTools`
   * （= `BUILTIN_TOOLS` → 条件工具 → 自定义工具 → search_project）的装配顺序，不重排。
   */
  get list(): ToolDefinition[] {
    return this.assembledTools.filter((t) => this.isToolExposed(t.name));
  }

  /**
   * 全部工具定义（只读闸查询用，单一真理源）
   *
   * 含全部始终内置工具 + 条件工具（web_search / web_fetch / run_code / search_project /
   * delegate_task，仅定义层面，不论 provider / 端口是否注入）+ 宿主 `registerTool` 注册的
   * 自定义工具。不过白名单过滤——
   * 只读闸（ToolRunner）需要「全部定义」以查 readonly 标记，而非「当前暴露面」（被白名单
   * 过滤的工具 LLM 调不到，但 readonly 语义应覆盖全部写操作，自定义工具同理）。
   * 定义合集真源 = `builtinTools.ALL_BUILTIN_TOOL_DEFS` + `customTools`，此处只转手、不另存清单。
   */
  get allToolDefinitions(): ToolDefinition[] {
    return [...ALL_BUILTIN_TOOL_DEFS, ...[...this.customTools.values()].map((e) => e.definition)];
  }

  /**
   * 按登记表把执行面路由到对应确认入口（CMD-1-BYPASS 2026-10-03）
   *
   * 入口由 `security/confirmEntries.ts` 的 `CONFIRM_ENTRY_BY_TOOL` 唯一指定，
   * 不在各 case 分支里隐式选方法 ⇒ 新增执行面漏登记会在守卫测试处即红。
   *
   * @param entry 确认入口（来自登记表，类型已排除 `none`——非确认面不可能被路由进来）
   * @param target 确认对象（命令原文 / 脚本路径 / 内联代码标识）
   * @param tool 工具名
   * @param description 面向用户的描述
   * @param content 脚本面**将被执行的正文**（命令面不传；补齐 CMD-1-BYPASS 用）
   * @returns true 放行 / false 拒绝（fail-closed 安全优先）
   */
  private async confirmByEntry(
    entry: ConfirmingEntry,
    target: string,
    tool: string,
    description?: string,
    content?: string,
  ): Promise<boolean> {
    if (entry === 'command') {
      return this.security.confirmCommandRun(target, tool, description);
    }
    return this.security.confirmScriptRun(target, tool, description, content);
  }

  /**
   * 执行工具调用
   *
   * 新增参数类型校验。
   * LLM 返回的 tool_call 参数可能类型不匹配（如 number 代替 string），
   * 校验器会根据 ToolDefinition.parameters 自动修正常见类型错误，
   * 避免后续 `as string` 强转导致的运行时错误。
   *
   * @param name 工具名称
   * @param argsJson 参数 JSON 字符串
   * @param extensions 写入扩展（可选，用于 diff 确认等）
   * @param emitOutcome 原生结构化结果回调（可选 · 执行事实 outcome 通道）：
   *   已切族工具在**返回字符串的同点**按执行事实产出 `ToolOutcome`（status 不读文本前缀）；
   *   未切族不调用 ⇒ runOne 兜底 ok（不扫文本前缀）。每调用独立回调，无并发相关性问题。
   * @param toolCallId 本次工具调用的唯一 ID（可选 · 证据配对通道）：web_search 执行时随
   *   观测留痕一并携带，使宿主渲染能把证据唯一配对回工具行（不再按 query 文本猜）。
   *   非 web_search 工具忽略此参；缺省 = 证据不带 ID，宿主回退 query 启发式（保不带伤）。
   * @param signal turn 中止信号（可选 · TOOL-ABORT-KILL-1）：
   *   子进程执行面（run_command 同步 / run_project_script / run_skill_script / run_code）
   *   收到 abort 后**先杀进程树再返回**；自定义工具（进程内）只能经 `ctx.signal` 协作式传递。
   *   后台 run_command 不接此信号（后台任务活过 turn，不能随 turn 中断被杀）。
   * @returns 工具结果的字符串描述（渲染面，逐字保持）
   */
  async execute(
    name: string,
    argsJson: string,
    extensions?: WriteExtensions,
    emitOutcome?: (outcome: ToolOutcome) => void,
    toolCallId?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(argsJson) as Record<string, unknown>;
    } catch (err) {
      const e = toError(err);
      throw toolError(
        '工具参数解析失败',
        `args JSON 无效：${e.message}`,
        ['检查 LLM 输出的工具调用格式', '确认 args 是合法 JSON'],
        e,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    // ── 执行闸（EXPOSURE-GATE-1）：暴露面 ≠ 安全边界 ─────────────────────────
    // 白名单原先只收窄暴露面：已注册但本轮未暴露的工具，模型硬点名时照样执行——
    // 用户以为关掉了某项能力，其实只是没摆出来。此处复用 `isToolExposed` 单点现算，
    // 对「已注册但本轮未暴露」的调用在执行前拒绝，并以 blocked 语义回喂可读原因。
    //
    // 豁免逐条（不是"约等于"，每条都落在明确分支）：
    // · `compress_context` / `remember_intel`：loop 在进入 executor 前自执行
    //   （`loop.ts` 的 executeToolCalls 旁路分支），根本走不到本方法；
    // · `ask_user`：loop 在派发前经 `willSuspendForAsk` 收口挂起，同批其余调用补占位，
    //   也不会走本方法；
    // · 宿主原生自定义工具（`source: 'host'`）：`isToolExposed` 在 deny 之后放行（注册即暴露）；
    //   MCP 桥接（`source: 'mcp'`）不在此列：按挂载展开集判定，未挂载即未暴露，同样被本闸拒；
    // · `search_project`：provider 注入即暴露（`isToolExposed` 的 search_project 分支）；
    // · 常驻豁免集 `DEFAULT_EXPOSED_TOOLS`：`isToolExposed` 的常驻豁免分支恒放行；
    // · 未装配的 toolName：不是"未暴露"，保持原 `default` 分支的「未注册工具」报错。
    //
    // 已知代价（口径 b：执行时现算）：本闸只判「能力面是否暴露」，不消费 loop 的逐轮过滤
    // （`searchDisabled`）。同批内搜索限额置真后，web_search 仍判 exposed，由 search_limit
    // 护栏挡下；若把逐轮屏蔽并入本闸，会出现「模型本轮刚看到、执行时却判未暴露」的假拒。
    if (this.assembledTools.some((t) => t.name === name)) {
      // 层号取唯一判定链（与 S0 explainToolSurface 同源，不另抄层序）；未放行时 layer 必非 null
      const layer = this.exposureBlockLayer(name);
      if (layer !== null) {
        // 文案构造收口到 notExposedOutcome（与 loop 的 read_image / remember_intel 旁路共用同一前缀）。
        // 归因按挡下层精确给（K3-NOTEXPOSED-CAUSE-1 的中性笼统文案已退役）：mount 层给可操作提示
        // 指向角色权限 / 本会话 MCP 两个既有入口；其余层复用 EXPOSURE_BLOCK_REASONS 同源原因。
        const outcome = notExposedOutcome(name, notExposedCause(layer));
        emitOutcome?.(outcome);
        return outcome.text;
      }
    }

    // 参数类型校验 + 自动修正
    // LLM 经常返回 number 代替 string（如 maxDepth: 2 而非 "2"），
    // 校验器根据 ToolDefinition 自动转换，避免后续 as string 出错
    const definition = this.list.find((t) => t.name === name);
    if (definition) {
      args = this.validateAndCoerceArgs(name, args, definition);
    }

    const safeArgs = Object.fromEntries(
      Object.entries(args).map(([k, v]) => [k, typeof v === 'string' ? truncate(v, 200) : v]),
    );
    logger.info({ tool: name, args: safeArgs }, '执行工具');

    // 运行时类型安全：从 args 中提取字符串参数，避免不安全的 as string 断言
    const strArg = (key: string, fallback?: string): string => {
      const val = args[key];
      return typeof val === 'string' ? val : (fallback ?? '');
    };

    // 内置工具二分落点契约：构造态可独立可用（缺注入降级）→ BuiltinToolHandlers；
    // 可用性本身依赖装配注入（缺注入即 NOT_AVAILABLE）→ 留在本 switch 内联。
    // 新增内置工具先按此判别归属，勿凭参照漂移。
    switch (name) {
      case 'read_file':
        return this.builtinHandlers.readFile(
          strArg('path'),
          strArg('offset') || undefined,
          strArg('limit') || undefined,
        );
      case 'read_image': {
        // 图片不进 tool 消息（协议下 tool content 只能文本）：经结构化 outcome 的 attachments
        // 交给 loop，在出站视图尾部合成 user 消息；本分支只返回文字说明。
        // 目录模式会一次返回多张（handler 逐张调端口），故这里必须整组透传 refs；
        // 去重与单轮总数上限在 loop 侧统一裁决（那里才看得见本轮已挂的图）
        const { text, refs } = await this.builtinHandlers.readImage(strArg('path'));
        emitOutcome?.(okOutcome(text, refs));
        return text;
      }
      case 'write_file':
        return this.builtinHandlers.writeFile(
          strArg('path'),
          strArg('content'),
          extensions,
          // 缺省模式取单一真源（不写 'overwrite' 字面量）：此处是最上游的默认值，
          // 漏接常量会让「改默认模式」只改到 handler / 护栏，派发层仍显式传旧值 ⇒ 静默漂移
          strArg('mode', DEFAULT_WRITE_FILE_MODE),
          strArg('insert_line') || undefined,
          strArg('old_string') || undefined,
        );
      case 'list_dir':
        return this.builtinHandlers.listDir(
          strArg('path', '.'),
          strArg('recursive', 'false'),
          strArg('maxDepth', '2'),
        );
      case 'search_memories':
        // toolCallId 透传给处理器：命中明细随 memoryRecalled 携带配对键，宿主据此挂回工具行
        // （与 web_search 证据配对同源通道；缺省 undefined 时处理器不带该字段，宿主走兜底落位）。
        return this.builtinHandlers.searchMemories(
          strArg('query'),
          // limit 缺省不在此注入：默认值与上限同在 `parseLimit`（handler 侧单点），
          // 分发层再写一个数就成第二份默认值（曾写死 '10'，令 schema 与 DEFAULT_RECALL_LIMIT 双双失效）
          strArg('limit') || undefined,
          strArg('mode', 'match'),
          toolCallId,
        );
      case 'trace_summary':
        return this.builtinHandlers.traceSummary(
          strArg('sessionId'),
          strArg('roundId') || undefined,
          strArg('limit') || undefined,
        );
      case 'list_sessions':
        return this.builtinHandlers.listSessions(strArg('limit') || undefined);
      case 'web_search': {
        // web_search 由 ToolExecutor 直接处理，不经过 BuiltinToolHandlers（文件系统导向）
        // 使用注入的 webSearchProvider 执行网络搜索，带超时保护
        if (!this.webSearchProvider) {
          // 未注入提供方 = 工具能力缺失（执行失败事实，非主动拦截）→ 显式 emit failed
          // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
          const naOutcome = failedOutcomeWithCode(
            'NOT_AVAILABLE',
            '错误：网络搜索功能未配置，请先注入 IWebSearchProvider',
          );
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        const query = strArg('query');
        if (!query) {
          throw toolError(
            'web_search 工具调用缺少 query 参数',
            'LLM 未传 query',
            ['query 不能为空'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        // 参数校验：query 当不可信输入，做长度上限（allow-list 优先）
        if (query.length > WEB_SEARCH_QUERY_MAX_LEN) {
          throw toolError(
            'web_search query 参数过长',
            `query 超过 ${WEB_SEARCH_QUERY_MAX_LEN} 字符上限`,
            ['缩短搜索关键词'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        const limit = Math.min(Number.parseInt(strArg('limit', '5'), 10) || 5, 20);
        const results = await safeSearch(this.webSearchProvider, query, { limit });
        // 搜索来源（降级透出 + 观测留痕同源）：同批次结果来自同一后端，取首条 endpoint
        const endpoint = results[0]?.endpoint;
        // 观测留痕（SEARCH-QUALITY-1 P1-1）：执行事实镜像给 loop 落裁决证据轨。
        // 在空结果分支**之前**发射——零结果（count=0）是「没搜到」的归因现场，不静默跳过。
        //
        // 失败分流（`K4-OBS-1 ②` 载体拍板：模型面走降级行、证据面走结构化标记）：
        // `safeSearch` 失败时返回**单条降级记录**，title 恒为 `WEB_SEARCH_DEGRADED_TITLE`。
        // 它是失败通知、不是搜索结果 ⇒ **不计入 count/titles**——`count` 在证据面是
        // 「搜到几条」的结构化语义，宿主据此渲染 `Results: N`，把降级记录计作 1 条等于
        // 在 UI 上把「搜索失败」渲染成「搜到 1 条」（与 `K4-SEARCH-FAIL-AS-EMPTY-1` 同族的
        // 谎报，位点在宿主证据面而非模型面）。故降级时 count 归 0、titles 归空，失败另以
        // `degraded` 表达；判据只认常量（唯一真源），不比对中文散文的其他片段。
        // 模型可见面不受本分流影响：results 原样走下方渲染，降级文案照达模型。
        // query 与 titles 同净化标准（stripControlChars 剥控制字符——落盘证据面不进原始
        // 控制字符；长度已由 WEB_SEARCH_QUERY_MAX_LEN 校验管，不重复钳制）
        const degraded = results[0]?.title === WEB_SEARCH_DEGRADED_TITLE;
        this.searchResultObserver?.({
          toolCallId,
          query: stripControlChars(query),
          endpoint,
          count: degraded ? 0 : results.length,
          titles: degraded
            ? []
            : results
                .slice(0, WEB_SEARCH_EVIDENCE_MAX_TITLES)
                .map((r) => sanitizeExternalText(r.title, WEB_SEARCH_RESULT_MAX_LEN)),
          ...(degraded ? { degraded: true as const } : {}),
        });
        if (results.length === 0) {
          return `（未找到与 "${query}" 相关的搜索结果）`;
        }
        // 搜索来源透出：同批次结果来自同一后端，取首条 endpoint 告知用户实际使用的搜索源
        // （降级到 DuckDuckGo 时即透出「搜索来源：DuckDuckGo」），提升 in-flow 信任；宿主渲染工具结果文本即可见。
        const sourceLine = endpoint ? `（搜索来源：${endpoint}）` : '';
        // 返回净化：外部内容去控制字符 + 长度上限，防长上下文注入
        const body = results
          .map((r, i) => {
            const title = sanitizeExternalText(r.title, WEB_SEARCH_RESULT_MAX_LEN);
            const url = sanitizeExternalText(r.url || '(无链接)', WEB_SEARCH_RESULT_MAX_LEN);
            const snippet = sanitizeExternalText(
              r.snippet.replace(/\n/g, ' '),
              WEB_SEARCH_RESULT_MAX_LEN,
            );
            return `${i + 1}. ${title}\n   URL: ${url}\n   ${snippet}`;
          })
          .join('\n\n');
        return sourceLine ? `${sourceLine}\n\n${body}` : body;
      }
      case 'web_fetch': {
        // web_fetch 由 ToolExecutor 直接处理（与 web_search 同侧，均为外部信息获取）
        // 使用注入的 fetchProvider 抓取网页正文，带超时保护；失败由 safeFetch 降级
        if (!this.fetchProvider) {
          // 未注入提供方 = 工具能力缺失（执行失败事实，非主动拦截）→ 显式 emit failed
          // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
          const naOutcome = failedOutcomeWithCode(
            'NOT_AVAILABLE',
            '错误：网页抓取功能未配置，请先注入 IFetchProvider',
          );
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        const url = strArg('url');
        if (!url) {
          throw toolError(
            'web_fetch 工具调用缺少 url 参数',
            'LLM 未传 url',
            ['url 不能为空'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        // 参数校验：url 当不可信输入，做长度上限 + 协议白名单（仅 http/https，防 file:// 等本地协议）
        if (url.length > WEB_FETCH_URL_MAX_LEN) {
          throw toolError(
            'web_fetch url 参数过长',
            `url 超过 ${WEB_FETCH_URL_MAX_LEN} 字符上限`,
            ['缩短 url'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        if (!/^https?:\/\//i.test(url)) {
          throw toolError(
            'web_fetch url 协议不支持',
            `仅支持 http/https 协议：${url.slice(0, 64)}`,
            ['使用 http 或 https 开头的完整 URL'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        // 联网抓取确认（WEB-FETCH-SSRF-1）：独立于写入/脚本确认的第三类执行闸；
        // 判据在 SecurityGuard（guest 或 confirmWebFetch，缺 handler fail-closed），宿主确认弹窗展示 URL；
        // 地址策略是另一道独立闸（默认 provider 内），两者互不替代
        const confirmed = await this.security.requestWebFetchConfirmation(
          url,
          `联网抓取网页：${url}`,
        );
        if (!confirmed) {
          const declineText =
            '[ERR:WEB_FETCH_DECLINE] 网页抓取未获执行许可（用户拒绝 / 未注入确认回调 fail-closed）。' +
            '未执行抓取；如确需抓取，请用户确认后再试。';
          emitOutcome?.(blockedOutcome('permission_denied', declineText));
          return declineText;
        }
        const maxChars = Math.min(
          // limit 默认值与钳制上限同源（builtinTools WEB_FETCH_TOOL schema 文案，SSOT 收敛）
          Number.parseInt(strArg('limit', String(WEB_FETCH_CONTENT_DEFAULT_LEN)), 10) ||
            WEB_FETCH_CONTENT_DEFAULT_LEN,
          WEB_FETCH_CONTENT_MAX_LEN,
        );
        const page = await safeFetch(this.fetchProvider, url, { maxChars });
        if (!page.content) {
          return `（未能从 "${url}" 提取到正文内容）`;
        }
        // 登录墙识别（SEARCH-QUALITY-1 P2-1）：HTTP 200 的登录页洗成正文 = 「抓到了一堵墙」，
        // 明示不可读并引导换源——不把表单碎片当页面内容交付（LLM 会当正文啃）。
        // 判据是保守启发式（漏判=现状，误判=藏可读页，见 loginWall.ts 文件头）；
        // finalUrl 取重定向后实际地址 page.url（带登录态参数的原始 URL 常常正是要抓的页面）。
        // 两条边界排除（落地自审 D-2/D-3）：
        // · fetchFailed 降级页不判墙——「抓取失败」不得谎报成「可能需登录」（失败语义不改写）；
        // · contentCap 传 maxChars——截断上限 < 弱信号阈值时「短正文」是截断假象，弱信号禁用。
        if (
          !page.fetchFailed &&
          isLoginWallPage(page.url || url, page.title, page.content, maxChars)
        ) {
          return (
            `（该页面（${page.url || url}）可能需要登录才能查看，本次只获取到登录表单而非正文。` +
            `请改用其他来源，或请用户提供可访问的链接。）`
          );
        }
        // 返回净化：外部内容去控制字符 + 长度上限，防长上下文注入
        const title = sanitizeExternalText(page.title, 500);
        const content = sanitizeExternalText(page.content, WEB_FETCH_CONTENT_MAX_LEN);
        return `来源：${page.url || url}\n标题：${title || '(无标题)'}\n\n${content}`;
      }
      case 'delete_file':
        // 删除项目文件（临时脚本闭环收尾：write_file 写 → run_code 执行 → delete_file 清理）
        // 路径白名单 + 用户确认（guest/confirmWrites）由 BuiltinToolHandlers.deleteFile 负责
        return this.builtinHandlers.deleteFile(strArg('path'));
      case 'run_code': {
        // run_code 由 ToolExecutor 直接处理（通用计算/数据处理/验证底座）
        // 使用注入的 codeExecutionProvider 执行代码，带超时保护；失败由 safeExecuteCode 降级
        if (!this.codeExecutionProvider) {
          // 未注入执行器 = 工具能力缺失（旧口径 [ERR 开头亦判失败），显式 emit failed
          // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
          const naOutcome = failedOutcomeWithCode(
            'NOT_AVAILABLE',
            '错误：代码执行功能未配置，请先注入 ICodeExecutionProvider',
          );
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        const language = strArg('language');
        const code = strArg('code');
        const scriptPath = strArg('script_path');
        // 两种模式互斥：code（执行代码字符串）与 script_path（执行项目脚本文件）二选一，防语义歧义
        if (scriptPath && code) {
          throw toolError(
            'run_code 参数冲突',
            'code 与 script_path 不能同时传入',
            ['二选一：传 code 执行代码字符串，或传 script_path 执行项目脚本文件'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        // 统一执行入参：脚本源码 / 代码字符串 + 语言 + 工作目录
        let execCode: string;
        let execLanguage: string;
        // cwd 恒=项目根（两模式同源供给，SKILL-CWD-1 审查实锤的 code 模式缺口，2026-10-14 补）：
        // 此前 code 模式不传 → 执行器 spawn 无 cwd → 子进程继承宿主进程 cwd（VS Code 启动目录，
        // 不可控）→ 内联代码相对路径写文件可逃出项目根 / 读项目数据 ENOENT。
        // 四执行面（run_command / run_project_script / run_skill_script / run_code）cwd 判据至此对称。
        // cwd 恒=项目根；signal 透传中断（宿主执行器据此杀自己 spawn 的子进程树）
        const execOptions: CodeExecutionOptions = {
          cwd: this.builtinHandlers.projectPath,
          signal,
        };
        if (scriptPath) {
          // 多根：脚本所在成员根作为 cwd；单根 / 解析失败时保持主根（失败由 readScriptFile 统一报错）
          const scriptCwdResolution = this.builtinHandlers.resolvePathResult(scriptPath);
          if (scriptCwdResolution.ok && scriptCwdResolution.rootPath) {
            execOptions.cwd = scriptCwdResolution.rootPath;
          }
          // 读取脚本文件原样执行（路径白名单 + 长度上限由 readScriptFile 负责，截断会破坏语法）
          execCode = await this.builtinHandlers.readScriptFile(scriptPath);
          // 扩展名推断 runtime（SSOT：scanner.inferRuntimeFromExt）；未知扩展名兜底 node
          const ext = scriptPath.slice(scriptPath.lastIndexOf('.')).toLowerCase();
          execLanguage = language || inferRuntimeFromExt(ext) || 'node';
        } else {
          // 传统 code 模式：language + code 均必填
          if (!language) {
            throw toolError(
              'run_code 工具调用缺少 language 参数',
              'LLM 未传 language',
              ['language 不能为空'],
              undefined,
              ToolErrorCode.ARGUMENT_ERROR,
            );
          }
          if (!code) {
            throw toolError(
              'run_code 工具调用缺少 code 参数',
              'LLM 未传 code',
              ['code 不能为空'],
              undefined,
              ToolErrorCode.ARGUMENT_ERROR,
            );
          }
          execCode = code;
          execLanguage = language;
        }
        // 参数校验：language/code 当不可信输入，做长度上限（防超长滥用）
        // script_path 模式代码长度由 readScriptFile 的 SCRIPT_READ_MAX_LEN 兜底，不重复校验
        if (execLanguage.length > RUN_CODE_LANGUAGE_MAX_LEN) {
          throw toolError(
            'run_code language 参数过长',
            `language 超过 ${RUN_CODE_LANGUAGE_MAX_LEN} 字符上限`,
            ['使用简短的语言名（具体可用集合由宿主执行器决定，如 "js"、"node"）'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        if (!scriptPath && execCode.length > RUN_CODE_CODE_MAX_LEN) {
          throw toolError(
            'run_code code 参数过长',
            `code 超过 ${RUN_CODE_CODE_MAX_LEN} 字符上限`,
            ['精简代码或分步执行'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        // 执行确认：guest 模式或 confirmScripts 时询问（run_code 由宿主沙箱执行，此处为权限层确认；
        // owner+confirmScripts=false 自动批准，走审计。code 无落盘路径，target 用描述型标识）
        // ⚠️ 第五参 = **将被执行的正文**（CMD-1-BYPASS 补齐）：脚本面以前不看内容，
        // 「git push」写进代码就绕过命令面的裁决链；此处把正文喂进同一个 classifyCommand。
        const execConfirmed = await this.confirmByEntry(
          requireConfirmingEntry('run_code'),
          scriptPath ? `run_code:script:${scriptPath}` : 'run_code:inline',
          'run_code',
          scriptPath
            ? `运行脚本 ${scriptPath}（宿主沙箱）`
            : `执行内联代码（${execLanguage}，${execCode.length} 字符，宿主沙箱）`,
          execCode,
        );
        if (!execConfirmed) {
          // 用户/系统拒绝执行 = 主动挡下（permission_denied），非执行失败。
          // 措辞与 run_command 的 declineText 同款（命中恒拦 / 用户拒绝 / fail-closed 三因共用）：
          // 裁决返回 false 时不区分成因，写"未获确认"会把命中黑名单说成用户拒绝（说谎）。
          const declineText =
            '[ERR:SCRIPT_DECLINE] 代码执行未获执行许可（命中恒拦黑名单 / 用户拒绝 / 未注入确认回调，fail-closed）';
          emitOutcome?.(blockedOutcome('permission_denied', declineText));
          return declineText;
        }
        const result = await safeExecuteCode(
          this.codeExecutionProvider,
          execCode,
          execLanguage,
          execOptions,
        );
        // 结果净化：stdout/stderr 当外部内容去控制字符 + 长度上限，防长上下文注入
        const stdout = sanitizeExternalText(
          result.stdout,
          RUN_CODE_RESULT_MAX_LEN,
          SCRIPT_RESULT_TAIL_CHARS,
        );
        const stderr = sanitizeExternalText(
          result.stderr,
          RUN_CODE_RESULT_MAX_LEN,
          SCRIPT_RESULT_TAIL_CHARS,
        );
        // 格式化：与 run_skill_script 共用 formatExecutionResult（同一真理源，改格式契约须两链路同步）
        // ⚠️ aborted / terminationError 必须原样带进格式化（TOOL-ABORT-KILL-1）：
        // 丢掉它们 ⇒ 用户中断被报成普通「执行失败」，且「进程树终止未确认」的诚实提示消失。
        const codeText = formatExecutionResult(
          {
            stdout,
            stderr,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            aborted: result.aborted,
            terminationError: result.terminationError,
          },
          { kind: 'CODE', timeoutDetail: '代码执行超时', errorDetail: '代码执行失败' },
        );
        // status 直接读执行事实（B2-a：不扫文本前缀）：超时 / 中断 / 退出码非 0 = failed
        const codeFailed = result.timedOut || result.aborted === true || result.exitCode !== 0;
        emitOutcome?.(codeFailed ? failedOutcome(codeText) : okOutcome(codeText));
        return codeText;
      }
      case 'search_project': {
        // search_project 由 ToolExecutor 直接处理（与 web_search/run_code 同侧，均为宿主注入能力）
        // 使用注入的 projectSearchProvider 执行项目内搜索，带超时保护；失败由 safe* 降级
        if (!this.projectSearchProvider) {
          // 未注入提供方 = 工具能力缺失（执行失败事实，非主动拦截）→ 显式 emit failed
          // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
          const naOutcome = failedOutcomeWithCode(
            'NOT_AVAILABLE',
            '错误：项目搜索功能未配置，请先注入 IProjectSearchProvider',
          );
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        const query = strArg('query');
        const mode = strArg('mode', 'name');
        const exclude = strArg('exclude') || undefined;
        // 预算下探：LLM 传入的 maxResults 仍按其意愿生效，但不得超过预算档位 cap（防结果撑爆上下文）
        const maxResults = Math.min(
          Number.parseInt(strArg('maxResults', '20'), 10) || 20,
          PROJECT_SEARCH_RESULT_MAX_LEN,
          computeBudgetCappedMaxResults(this.budgetProvider?.()),
        );
        // 参数校验：query/exclude 当不可信输入，做长度上限（防超长 glob/关键词滥用）
        if (query.length > PROJECT_SEARCH_QUERY_MAX_LEN) {
          throw toolError(
            'search_project query 参数过长',
            `query 超过 ${PROJECT_SEARCH_QUERY_MAX_LEN} 字符上限`,
            ['缩短搜索词'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        if ((exclude?.length ?? 0) > PROJECT_SEARCH_GLOB_MAX_LEN) {
          throw toolError(
            'search_project exclude 参数过长',
            `exclude 超过 ${PROJECT_SEARCH_GLOB_MAX_LEN} 字符上限`,
            ['缩短 exclude 模式'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        if (mode !== 'name' && mode !== 'content') {
          // 非法参数 = 执行失败事实 → 显式 emit failed
          // 有码失败一律经 failedOutcomeWithCode：错误码与前缀同源产出，且 ARGUMENT_ERROR 在
          // 可重试集内（手写 [ERR:INVALID_ARG] 前缀既不匹配 isRetryableToolError 的解析式，
          // 也让「改参数重试」这条正确的自愈路径与 throw 路径分叉）
          const invalidModeOutcome = failedOutcomeWithCode(
            'ARGUMENT_ERROR',
            `不支持的搜索模式 "${mode}"，仅支持 name/content`,
          );
          emitOutcome?.(invalidModeOutcome);
          return invalidModeOutcome.text;
        }
        if (mode === 'content') {
          if (!query) {
            // 非法参数 = 执行失败事实 → 显式 emit failed（有码，见上）
            const missingQueryOutcome = failedOutcomeWithCode(
              'ARGUMENT_ERROR',
              'content 模式需要 query 内容关键词',
            );
            emitOutcome?.(missingQueryOutcome);
            return missingQueryOutcome.text;
          }
          // 放宽词表（精确优先 + 零命中回退）：剔除与整串等价的词——否则宿主会做一轮与
          // 精确轮逐字相同的徒劳扫描，并回报一个名不副实的 relaxed
          const terms = buildSearchTerms(query).filter(
            (t) => t.toLowerCase() !== query.trim().toLowerCase(),
          );
          const search = await safeSearchProjectText(this.projectSearchProvider, {
            pattern: query,
            ...(terms.length > 0 ? { terms } : {}),
            exclude,
            maxResults,
          });
          return formatProjectTextSearch(search, query);
        }
        // name 模式：query 为文件名 glob（省略时列出项目全部文件）。
        // 与 content 对齐两轮语义——原样 glob 精确匹配；仅当 query 不含 glob 元字符
        // 时，才有"零命中→按名称子串放宽"的余地（裸词=关键词才需要模糊。含 glob 则精准匹配）。
        const nameQuery = query || '**/*';
        const hasGlobMeta = /[*?{}[\]]/.test(nameQuery);
        // 放宽词表：复用 content 同一生产函数 buildSearchTerms（SSOT，无第二份放宽节奏）；
        // 剔除与整串等价的词——否则宿主会做一轮与精确轮逐字相同的徒劳扫描并回报名不副实的 relaxed。
        const nameTerms = !hasGlobMeta
          ? buildSearchTerms(nameQuery).filter((t) => t.toLowerCase() !== nameQuery.toLowerCase())
          : undefined;
        const fileSearch = await safeSearchProjectFiles(this.projectSearchProvider, {
          query: nameQuery,
          ...(nameTerms && nameTerms.length > 0 ? { terms: nameTerms } : {}),
          exclude,
          maxResults,
        });
        return formatProjectFileSearch(fileSearch, nameQuery);
      }
      case 'task_table_write': {
        // 写入任务表（overwrite / append / replace）；items 每项可选 rolePack（会议表层装配角色）
        if (!this.planManager) {
          // 任务表能力未装配 = 执行失败事实（非主动拦截）→ 显式 emit failed
          // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
          const naOutcome = failedOutcomeWithCode('NOT_AVAILABLE', '任务表功能未就绪');
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        // mode 为 required（validateAndCoerceArgs 强制校验），不设缺省——设缺省即与 required 契约矛盾
        const writeMode = strArg('mode');
        if (writeMode !== 'overwrite' && writeMode !== 'append' && writeMode !== 'replace') {
          // 非法参数 = 执行失败事实 → 显式 emit failed（有码，见 search_project 同款注释）
          const invalidWriteModeOutcome = failedOutcomeWithCode(
            'ARGUMENT_ERROR',
            `不支持的写入模式 "${writeMode}"，仅支持 overwrite/append/replace`,
          );
          emitOutcome?.(invalidWriteModeOutcome);
          return invalidWriteModeOutcome.text;
        }
        const itemsRaw = args.items;
        const items = Array.isArray(itemsRaw)
          ? (itemsRaw as Array<{ description: string; rolePack?: string }>).map((s) => ({
              description: String(s?.description ?? ''),
              // rolePack 可选：仅接受非空字符串；范围校验在 prepare 期（越界忽略 + warning）
              ...(s?.rolePack && typeof s.rolePack === 'string' ? { rolePack: s.rolePack } : {}),
            }))
          : [];
        if (items.length === 0 || items.some((s) => s.description.trim() === '')) {
          // 非法参数 = 执行失败事实 → 显式 emit failed（有码，见 search_project 同款注释）
          const invalidItemsOutcome = failedOutcomeWithCode(
            'ARGUMENT_ERROR',
            'items 参数不能为空，且每项须含非空 description',
          );
          emitOutcome?.(invalidItemsOutcome);
          return invalidItemsOutcome.text;
        }
        return this.planManager.writePlan(writeMode, items);
      }
      case 'task_table_update': {
        // 更新任务状态
        if (!this.planManager) {
          // 任务表能力未装配 = 执行失败事实（非主动拦截）→ 显式 emit failed
          // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
          const naOutcome = failedOutcomeWithCode('NOT_AVAILABLE', '任务表功能未就绪');
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        const planItemId = strArg('plan_item_id');
        if (!planItemId) {
          // 非法参数 = 执行失败事实 → 显式 emit failed（有码，见 search_project 同款注释）
          const missingIdOutcome = failedOutcomeWithCode('ARGUMENT_ERROR', 'plan_item_id 不能为空');
          emitOutcome?.(missingIdOutcome);
          return missingIdOutcome.text;
        }
        // 寻址统一解析（见 resolvePlanItemId）：renderer 只向 LLM 展示行首序号（1-based），
        // task_table_write 返回 uuid 前 8 位短 id，planItemLog 展示完整 uuid——三种来源全部归一为真实 uuid 后
        // 再走 updatePlanItem（全等写点），短 id 不会断链。
        const plan = this.planManager.getPlan?.() ?? [];
        const resolved = resolvePlanItemId(planItemId, plan);
        if (!resolved.ok) {
          // 寻址失败 = 模型给的 id 不对（参数错，非执行错）⇒ ARGUMENT_ERROR（可重试），
          // 与「短 id 不唯一 / 序号越界 / 查无此 id」三类同码——它们对模型是同一个动作：换 id 再来
          const resolveFailOutcome = failedOutcomeWithCode('ARGUMENT_ERROR', resolved.error);
          emitOutcome?.(resolveFailOutcome);
          return resolveFailOutcome.text;
        }
        // status 为 required（validateAndCoerceArgs 强制校验），不设缺省
        const planItemStatus = strArg('status');
        if (planItemStatus !== 'done' && planItemStatus !== 'blocked') {
          // 非法参数 = 执行失败事实 → 显式 emit failed（有码，见 search_project 同款注释）
          const invalidStatusOutcome = failedOutcomeWithCode(
            'ARGUMENT_ERROR',
            `不支持的状态 "${planItemStatus}"，仅支持 done/blocked`,
          );
          emitOutcome?.(invalidStatusOutcome);
          return invalidStatusOutcome.text;
        }
        return this.planManager.updatePlanItem(resolved.id, planItemStatus);
      }
      case 'read_skill': {
        // 渐进披露 L2：读取激活角色包内嵌技能正文（readSkill 回调由 agent 装配注入）
        // name 为必填参数，已由 validateAndCoerceArgs 校验，此处直接用
        if (!this.readSkill) {
          // 能力未装配 = 执行失败事实（非主动拦截）→ 显式 emit failed
          // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
          const naOutcome = failedOutcomeWithCode(
            'NOT_AVAILABLE',
            'read_skill 不可用：未装配角色包技能读取回调',
          );
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        const content = await this.readSkill(strArg('name'));
        if (content === null) {
          // 技能未找到 = 集合查找失败（可重试：模型可先 list_skills 重查真名再换名）
          const notFoundOutcome = failedOutcomeWithCode(
            'NOT_FOUND',
            `未找到技能 "${strArg('name')}"（角色包 skills/ 与全局技能池均无此名，或技能正文读取失败）`,
          );
          emitOutcome?.(notFoundOutcome);
          return notFoundOutcome.text;
        }
        // 返回净化：技能正文当外部内容去控制字符 + 长度上限（防超长技能正文撑爆上下文）
        return sanitizeExternalText(content, SKILL_CONTENT_MAX_LEN);
      }
      case 'read_resource': {
        // 渐进披露 L3：读取技能的参考资源文件
        if (!this.readResource) {
          // 能力未装配 = 执行失败事实（非主动拦截）→ 显式 emit failed
          // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
          const naOutcome = failedOutcomeWithCode(
            'NOT_AVAILABLE',
            'read_resource 不可用：未装配 L3 资源读取回调',
          );
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        const skillName = strArg('skill_name');
        const resourcePath = strArg('resource_path');
        const resourceContent = await this.readResource(skillName, resourcePath);
        if (resourceContent === null) {
          // 资源未找到 = 集合查找失败（可重试：模型可先 list_resources 查真路径）
          const notFoundOutcome = failedOutcomeWithCode(
            'NOT_FOUND',
            `未找到资源 "${resourcePath}"（技能 "${skillName}" 无此资源，或资源读取失败）`,
          );
          emitOutcome?.(notFoundOutcome);
          return notFoundOutcome.text;
        }
        // 返回净化：资源正文当外部内容去控制字符 + 长度上限（防超长资源撑爆上下文）
        return sanitizeExternalText(resourceContent, RESOURCE_CONTENT_MAX_LEN);
      }
      case 'run_skill_script': {
        // 渐进披露 L3：执行技能的可执行脚本（脚本源码不进上下文，仅结果返回）
        if (!this.runSkillScript) {
          // 未装配回调 = 工具能力缺失（旧口径 [ERR 开头亦判失败），显式 emit failed
          // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
          const naOutcome = failedOutcomeWithCode(
            'NOT_AVAILABLE',
            'run_skill_script 不可用：未装配 L3 脚本执行回调',
          );
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        const skillName = strArg('skill_name');
        const scriptPath = strArg('script_path');
        const scriptArgs = Array.isArray(args['args']) ? (args['args'] as string[]) : [];
        // CMD-1-CONTENT：技能脚本正文裁决（与 run_code / run_project_script 同判据）
        //
        // 确认点经 resolveSkillScript（与执行回调同一个解析函数，见 assembler）定位脚本
        // 文件读正文，喂下方 confirmByEntry 的 content 参 → 同一个 classifyCommand。
        // 技能目录 = 可信根（ADR-040 决策 1「技能目录脚本经作者审阅」），不走项目根白名单；
        // 防逃逸由解析侧保证（角色包 layer3 白名单 + resolveSafePath 边界 / 全局
        // resolveLayer3ScriptPath + existsSyncSafe）。⚠️ TOCTOU 边界与 run_project_script
        // 同款登记：裁决与执行之间文件若被改写，裁决看到旧内容——改写只能来自本 agent 或
        // 用户本人，且「不裁决」的风险（脚本里藏 git push / rm -rf 恒不设防）远大于该窗口。
        //
        // fail-closed 分级（无「读不动就放行」的口子）：
        //   解析不到（resolver 返 null）= 不传正文——执行点同一解析必返 null，
        //     走下方 NOT_FOUND 出口，不造第二语义；
        //   读失败 / 超 SCRIPT_READ_MAX_LEN = decline（blocked，不执行）。
        let skillScriptContent: string | undefined;
        if (this.resolveSkillScript) {
          const scriptAbsolutePath = this.resolveSkillScript(skillName, scriptPath);
          if (scriptAbsolutePath) {
            let rawContent: string;
            try {
              rawContent = await readFile(scriptAbsolutePath, 'utf-8');
            } catch {
              const readFailText = `[ERR:SCRIPT_DECLINE] 技能脚本 "${scriptPath}" 正文读取失败，拒绝执行（fail-closed：无法完成内容裁决）`;
              emitOutcome?.(blockedOutcome('permission_denied', readFailText));
              return readFailText;
            }
            if (rawContent.length > SCRIPT_READ_MAX_LEN) {
              const tooLongText = `[ERR:SCRIPT_DECLINE] 技能脚本 "${scriptPath}" 超过 ${SCRIPT_READ_MAX_LEN} 字符上限，拒绝执行（fail-closed：超出正文裁决预算）`;
              emitOutcome?.(blockedOutcome('permission_denied', tooLongText));
              return tooLongText;
            }
            skillScriptContent = rawContent;
          }
        }
        // 脚本执行确认（与 run_code/run_project_script 同判据）：
        // owner + confirmScripts=false 默认放行（技能脚本来源可信，判据 B，无人值守可跑）；
        // guest 恒确认（受限权限下禁止"来源可信豁免"自主执行，缝合三脚本工具语义裂缝）；
        // confirmScripts=true 时 owner 亦确认（开关语义 = "脚本执行二次确认"，对全部脚本生效）。
        // 无 OS 级沙箱（子进程直跑 + env 继承用户环境），故不能以 Codex workspace-write 的
        // "边界内自动"前提豁免 guest。target 用技能名:脚本路径标识（无落盘绝对路径）。
        // 正文经 skillScriptContent 进同一个 classifyCommand：deny 恒拦 / always-ask 恒弹 /
        // normal 回落档位；拿不到正文（未注入 resolver 或解析不到）时只判档位。
        const execConfirmed = await this.confirmByEntry(
          requireConfirmingEntry('run_skill_script'),
          `skill:${skillName}:${scriptPath ?? ''}`,
          'run_skill_script',
          `执行技能 ${skillName} 的脚本 ${scriptPath ?? ''}`,
          skillScriptContent,
        );
        if (!execConfirmed) {
          // 用户/系统拒绝执行 = 主动挡下（permission_denied），非执行失败。
          // 措辞与 run_command 同款：裁决返回 false 时不区分成因（恒拦 / 拒答 / fail-closed）。
          const declineText =
            '[ERR:SCRIPT_DECLINE] 技能脚本执行未获执行许可（命中恒拦黑名单 / 用户拒绝 / 未注入确认回调，fail-closed）';
          emitOutcome?.(blockedOutcome('permission_denied', declineText));
          return declineText;
        }
        const result = await this.runSkillScript(skillName, scriptPath, scriptArgs, signal);
        if (result === null) {
          // 脚本不在技能脚本清单里 = 集合查找失败（区别于权限拒绝；模型可换脚本名重试）
          const notFoundOutcome = failedOutcomeWithCode(
            'NOT_FOUND',
            `未找到脚本 "${scriptPath}"（技能 "${skillName}" 无此脚本，或执行失败）`,
          );
          emitOutcome?.(notFoundOutcome);
          return notFoundOutcome.text;
        }
        // 格式化在本点单点收口（B2-a：回调只返结构化事实）；再经净化防刷屏撑爆上下文
        const formattedText = sanitizeExternalText(
          formatScriptResult(result),
          RUN_SCRIPT_RESULT_MAX_LEN,
          SCRIPT_RESULT_TAIL_CHARS,
        );
        // status 直接读执行事实：超时 / 中断 / 退出码非 0 = failed，其余 = ok（不扫文本前缀）
        const scriptFailed = result.timedOut || result.aborted === true || result.exitCode !== 0;
        emitOutcome?.(scriptFailed ? failedOutcome(formattedText) : okOutcome(formattedText));
        return formattedText;
      }
      case 'run_project_script': {
        // 项目内已有脚本执行（默认开放，判据 A+B）：内核子进程执行，脚本源码不进上下文
        // 三道防线：路径白名单（执行时二次强制，响应「注册≠强制」教训）→ 确认 → 运行时白名单三档
        const scriptPath = strArg('script_path');
        if (!scriptPath) {
          throw toolError(
            'run_project_script 缺少 script_path 参数',
            '未传脚本路径',
            ['传相对项目根目录的脚本路径，如 "scripts/test.py"'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        const scriptArgs = Array.isArray(args['args']) ? (args['args'] as string[]) : [];
        // ① 路径白名单：多根前缀解析（单根旧行为）+ 必须落在某个成员根内（防穿越）
        const scriptResolution = this.builtinHandlers.resolvePathResult(scriptPath);
        if (!scriptResolution.ok && scriptResolution.code !== 'PATH_OUTSIDE_ROOTS') {
          throw toolError(
            scriptResolution.code === 'PATH_PREFIX_AMBIGUOUS'
              ? '项目前缀有歧义'
              : '多根工作区脚本路径必须带成员前缀',
            scriptResolution.message,
            ['使用错误列出的成员 id 前缀（<成员 id>/<路径>）或唯一目录名前缀'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        if (!scriptResolution.ok || !scriptResolution.rootPath) {
          // 安全白名单拦截 = 主动挡下（B2-a 拍板：归 permission_denied，不新增枚举值）
          const pathDeniedText = `[ERR:PATH_DENIED] 脚本路径越界（超出项目根）："${scriptPath}"`;
          emitOutcome?.(blockedOutcome('permission_denied', pathDeniedText));
          return pathDeniedText;
        }
        const fullPath = scriptResolution.absolutePath;
        // ② 读正文（供内容裁决；CMD-1-BYPASS 补齐）
        //    与执行阶段读的是同一份文件。⚠️ TOCTOU 边界诚实登记：裁决与执行之间文件若被
        //    改写，裁决看到的是旧内容——改写只能来自本 agent 或用户本人，且「不裁决」的
        //    风险（脚本里藏 git push / rm -rf 恒不设防）远大于这个窗口。
        const scriptContent = await this.builtinHandlers.readScriptFile(
          scriptPath,
          'run_project_script script_path',
        );
        // ③ 执行确认：guest 模式或 confirmScripts 时询问；内容命中 deny 恒拦、
        //    always-ask 恒弹（与 run_command 面同一套 classifyCommand 判据）
        const confirmed = await this.confirmByEntry(
          requireConfirmingEntry('run_project_script'),
          fullPath,
          'run_project_script',
          `运行项目脚本 ${scriptPath}`,
          scriptContent,
        );
        if (!confirmed) {
          // 用户/系统拒绝执行 = 主动挡下（permission_denied），非执行失败。
          // 措辞与 run_command 同款：裁决返回 false 时不区分成因（恒拦 / 拒答 / fail-closed）。
          const declineText =
            '[ERR:SCRIPT_DECLINE] 脚本运行未获执行许可（命中恒拦黑名单 / 用户拒绝 / 未注入确认回调，fail-closed）';
          emitOutcome?.(blockedOutcome('permission_denied', declineText));
          return declineText;
        }
        // ④ 运行时白名单：扩展名推断并收敛到 node/python/shell 三档（推断即可信，不规则兜底 node）
        const ext = scriptPath.slice(scriptPath.lastIndexOf('.')).toLowerCase();
        const runtime = normalizeScriptRuntime(inferRuntimeFromExt(ext) ?? 'node');
        // timeout_seconds（秒，可选）→ 毫秒透传内核执行器（默认 60s，上限 600s，见 skillScriptRunner 常量）；
        // 脚本内 API 调用/批处理等长耗时任务由 LLM 按需传参，避免误超时。
        // 参数名带单位后缀是刻意的：run_command 的 `timeoutMs` 是毫秒，两者同名（timeout_ms）不同义
        // 会让模型按名字猜单位、差 1000 倍。
        // 旧键 `timeoutMs` 显式拒绝（8.0.0 改名遗留）：schema 不认它 ⇒ 会被静默忽略、回落 60s，
        // 长脚本于是被提前强杀，日志上却像「脚本自己挂了」。静默比报错难查得多，故这里改成当场上报。
        if (args['timeoutMs'] !== undefined) {
          throw toolError(
            'run_project_script 的超时参数已改名：timeoutMs（毫秒）→ timeout_seconds（秒）',
            '超时参数用的是旧键 timeoutMs，本次未执行（旧键会被静默忽略并回落 60 秒）',
            ['改为 timeout_seconds 并换算成秒：60000 → 60；上限 600'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        const timeoutMs = Number.isFinite(args['timeout_seconds'])
          ? Number(args['timeout_seconds']) * 1000
          : undefined;
        const result = await runSkillScript(
          fullPath,
          runtime,
          scriptArgs,
          timeoutMs,
          // cwd=脚本所在成员根：单根 = 项目根（旧行为）；多根 = 所选成员根，脚本可加载该成员本地依赖/相对数据文件
          scriptResolution.rootPath,
          // node 路径（可选）：node runtime 分支走宿主注入的真实 node，避免无独立 node 时 ENOENT
          this.scriptNodePath,
          // signal：中断时先杀这个脚本的进程树再返回
          signal,
        );
        // 返回净化：脚本输出当外部内容去控制字符 + 长度上限（防刷屏撑爆上下文，对齐 run_skill_script）
        // 超时文案按本次实际超时生成（未传 timeout_seconds → 内核默认 60s，见上），不恒报上限 600s
        const projectScriptText = sanitizeExternalText(
          formatScriptResult(result, timeoutMs),
          RUN_SCRIPT_RESULT_MAX_LEN,
          SCRIPT_RESULT_TAIL_CHARS,
        );
        // status 直接读执行事实（B2-a：不扫文本前缀）：超时 / 中断 / 退出码非 0 = failed
        const projectScriptFailed =
          result.timedOut || result.aborted === true || result.exitCode !== 0;
        emitOutcome?.(
          projectScriptFailed ? failedOutcome(projectScriptText) : okOutcome(projectScriptText),
        );
        return projectScriptText;
      }
      case 'run_command': {
        // 裸命令执行（§13.2 裁决链 → 执行）：三道闸顺序不可颠倒——
        //   ① 参数校验（空命令 / 越界 cwd）② 命令裁决（deny 恒拦 / alwaysAsk 恒确认）
        //   ③ 执行（同步等退出码 / 后台注册表立即返回 taskId）
        // 裁决链判据在 SecurityGuard.confirmCommandRun（与 confirmScriptRun 共用 confirmGate 单点）。
        const command = strArg('command');
        if (!command.trim()) {
          throw toolError(
            'run_command 缺少 command 参数',
            '命令为空',
            ['传要执行的 shell 命令，如 "npm test"'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        // 键不互认的另一半：`timeout_seconds` 是 run_project_script 的键（秒），run_command 不认它。
        // 放过就静默回落缺省、单位还差 1000 倍，故与脚本侧对称地当场报错。
        if (args['timeout_seconds'] !== undefined) {
          throw toolError(
            'run_command 的超时参数是 timeoutMs（毫秒），不认 timeout_seconds',
            '传了脚本工具的单位键 timeout_seconds，本次未执行',
            ['改传 timeoutMs 毫秒值：60 秒 → 60000'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        if (command.length > RUN_COMMAND_MAX_LEN) {
          // 截半条命令 = 语义破坏（执行的不是用户/模型写的那条），故整条拒收
          throw toolError(
            'run_command 命令过长',
            `命令长度 ${command.length} 字符，超过上限 ${RUN_COMMAND_MAX_LEN}`,
            ['把命令拆成多条执行，或改用脚本文件 + run_project_script'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        // cwd 缺省 = 项目根；显式传入时按工作区路径解析（多根须带成员前缀），越界拒绝（与 run_project_script 同判据）
        let cwd = this.builtinHandlers.projectPath;
        const rawCwd = strArg('cwd');
        if (rawCwd) {
          const cwdResolution = this.builtinHandlers.resolvePathResult(rawCwd);
          if (!cwdResolution.ok && cwdResolution.code !== 'PATH_OUTSIDE_ROOTS') {
            throw toolError(
              cwdResolution.code === 'PATH_PREFIX_AMBIGUOUS'
                ? '项目前缀有歧义'
                : '多根工作区工作目录必须带成员前缀',
              cwdResolution.message,
              [
                '使用错误列出的成员 id 前缀（<成员 id>/<路径>）或唯一目录名前缀；缺省不传 cwd 仍落在主目录',
              ],
              undefined,
              ToolErrorCode.ARGUMENT_ERROR,
            );
          }
          if (!cwdResolution.ok || !cwdResolution.rootPath) {
            const pathDeniedText = `[ERR:PATH_DENIED] 工作目录越界（超出项目根）："${rawCwd}"`;
            // 原生 outcome：越界拒绝 = 主动挡下 ⇒ blocked（对齐 run_project_script 同判据先例；
            // B4 口径：blocked 不再计入 toolFailureCount，见方案 §六决策二）
            emitOutcome?.(blockedOutcome('permission_denied', pathDeniedText));
            return pathDeniedText;
          }
          cwd = cwdResolution.absolutePath;
        }
        // ② 命令裁决：deny 恒拦（不入确认流程）/ alwaysAsk 恒确认 / 其余同脚本判据
        const confirmed = await this.confirmByEntry(
          requireConfirmingEntry('run_command'),
          command,
          'run_command',
          `在工作区执行命令：${command}`,
        );
        if (!confirmed) {
          const declineText =
            '[ERR:COMMAND_DECLINE] 命令未获执行许可（命中恒拦黑名单 / 用户拒绝 / 未注入确认回调 fail-closed）。' +
            '未执行任何命令；如确需执行，请改用等效手段或请用户调整审批设置。';
          // 语义是「主动挡下」⇒ blocked（permission_denied），不是 failed。
          // ⚠️ 注释订正：原写「编排层仍按本前缀文本算 failed（已知口径分歧）」——**已不成立**，
          // 失败计数唯一判据面是 `outcome.status`（见 `loop._processToolResults`），内核无
          // 任何生产代码按文本算 failed，勿再去找那处并不存在的判据。
          // 本前缀只是**渲染面**（LLM 自愈看的证据类别），与判据面解耦，保留是有意的。
          emitOutcome?.(blockedOutcome('permission_denied', declineText));
          return declineText;
        }
        // ③ 执行：background=true 立即返回 taskId（不等进程结束）
        // `=== 1` 兜底：validateAndCoerceArgs 已把字符串 'true'/'1' 归一为布尔，
        // 裸数字 1 仍会漏过——若不认，模型要的后台会退化成同步阻塞（正是本能力要消除的形态）
        if (args['background'] === true || args['background'] === 1) {
          if (!this.backgroundTasks) {
            // 能力缺失如实说（B1 缺口补齐：补 emit，对齐 run_code/run_skill_script NOT_AVAILABLE 先例）
            // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
            const naOutcome = failedOutcomeWithCode(
              'NOT_AVAILABLE',
              'run_command 后台模式不可用：未装配后台任务注册表',
            );
            emitOutcome?.(naOutcome);
            return naOutcome.text;
          }
          const rawTimeout = args['timeoutMs'];
          const taskId = this.backgroundTasks.start(
            command,
            cwd,
            typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) ? rawTimeout : undefined,
          );
          return (
            `[BACKGROUND_STARTED] taskId=${taskId}（命令已在本轮之外继续运行，本轮对话结束不会终止它）。` +
            '**结果不会自动进入上下文**：它不会自己跳进来，你需要时用 kill_command 传入该 taskId，' +
            '取回截至当时的输出并终止它；若不取，它会一直跑到自己结束（未传 timeoutMs 时没有超时上限）。' +
            '寿命边界：正常退出 VS Code 时随扩展一并终止（扩展崩溃或被强制结束时不保证清理）。' +
            '命令：' +
            command
          );
        }
        // 同步路径：超时钳制与文案同源（resolveCommandTimeoutMs 单一真源，见 命令执行能力方案 §13.6-C）
        const effectiveTimeoutMs = resolveCommandTimeoutMs(
          typeof args['timeoutMs'] === 'number' ? args['timeoutMs'] : undefined,
        );
        const result = await runShellCommand(command, cwd, effectiveTimeoutMs, signal);
        // 定长与净化由 formatCommandResult 自带（真源在格式化层，回流面共用同一上限）
        const text = formatCommandResult(result, effectiveTimeoutMs);
        // 原生 status 直接读**执行事实**（不扫文本前缀）：超时或退出码非 0 = failed，其余 = ok。
        // status 与 text 同源产出，编排层/计数层只读 status（B4 判据切换，无文本交叉核对）。
        const commandFailed = result.timedOut || result.aborted === true || result.exitCode !== 0;
        emitOutcome?.(commandFailed ? failedOutcome(text) : okOutcome(text));
        return text;
      }
      case 'kill_command': {
        // 后台任务终止（§14.1 免裁决链：只可杀本 agent 起的自家任务，taskId 寻址非任意 pid）
        if (!this.backgroundTasks) {
          // 能力缺失 = 执行失败事实（非主动拦截）→ 显式 emit failed
          // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
          const naOutcome = failedOutcomeWithCode(
            'NOT_AVAILABLE',
            'kill_command 不可用：未装配后台任务注册表',
          );
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        const taskId = strArg('taskId');
        if (!taskId) {
          throw toolError(
            'kill_command 缺少 taskId 参数',
            '未传 taskId',
            ['传 run_command 后台执行返回的 taskId（如 "bg-1"）'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        const outcome = this.backgroundTasks.kill(taskId);
        // 不静默成功：不存在与已终态是两种语义，必须让 LLM 知道（命令执行能力方案 §13.6 未决二定案）
        if (!outcome) {
          // 后台任务注册表里查不到该 id = 集合查找失败（可重试：换 run_command 返回的真 id）
          const notFoundOutcome = failedOutcomeWithCode(
            'NOT_FOUND',
            `未找到后台任务 "${taskId}"。` +
              '任务跨轮保留、可在后续轮次 kill；该 id 可能本就有误，或来自扩展重启前的会话' +
              '（注册表不跨重启保留）——本轮不会终止任何进程。',
          );
          emitOutcome?.(notFoundOutcome);
          return notFoundOutcome.text;
        }
        const task = this.backgroundTasks.get(taskId);
        if (!outcome.result) {
          const settledBareText = `[TASK_ALREADY_SETTLED] taskId=${taskId} 已是终态（status=${outcome.status}，无需终止；该任务无已捕获输出）`;
          // 终止动作本身完成（无事可终止）→ ok；底层任务若有失败已由完成点单点结算（B3）
          emitOutcome?.(okOutcome(settledBareText));
          return settledBareText;
        }
        // 结果体的净化与定长由 formatCommandResult / formatKilledCommandOutput 自带
        // （定长真源在格式化层，两条消费面共用）——此处不再套一层，避免两个 policy。
        if (outcome.status === 'killed') {
          // 被主动终止 ≠ 执行失败：走专用格式化，不谎报退出码（见 formatKilledCommandOutput）
          const killedText = `[KILLED] taskId=${taskId}（已终止；以下为截至终止时的输出）\n命令：${task?.command ?? '(未知)'}\n${formatKilledCommandOutput(outcome.result)}`;
          // 终止动作成功 → ok（强杀无退出码，文本不谎报失败，status 同样不谎）
          emitOutcome?.(okOutcome(killedText));
          return killedText;
        }
        const settledNote = `[TASK_ALREADY_SETTLED] taskId=${taskId} 已是终态（status=${outcome.status}，无需终止）`;
        // 行首归属判据改读**结构化执行事实**（B4 判据切换，不再扫文本前缀）：
        // 「已是终态」是控制流事实、「退出码非零/超时」是执行结局事实，两者抢同一行首。
        // 原写法把 [TASK_ALREADY_SETTLED] 放行首 ⇒ 已终态的失败任务被判成功
        // （SCRIPT-1 同形状漏计，2026-10-06 实测）。
        // 修法：失败/超时终态把结果体提到行首（结局可判），「已终态」说明降为末尾附注。
        // ⚠️ 引导语必须**随结果体一起走**（不能钉在 settledNote 上）：它在原文案里是
        // **前置引导**（结果在下方）。若失败路径把同一句放在结果体**之后**，「以下」就变成
        // 指向上方 —— 对 LLM 是指代错乱的谎。两条路径各自带对位置的引导语。
        const commandLine = `命令：${task?.command ?? '(未知)'}`;
        const body = formatCommandResult(outcome.result);
        // 失败终态判定（timedOut / exitCode 非零）仍写入文本（诚实呈现），
        // 但 **status 恒 ok**：底层任务的失败已在完成点单点结算（B3 setBackgroundTasks 回调），
        // kill 回传只是「取回输出快照」这一动作的成功 —— 若此处再判 failed，同一失败计 2 次
        // （双计伤：B3 完成点 × B4-c 行首 [COMMAND_ERROR] 桥判，2026-10-06 实测）。
        // 文本层的 [COMMAND_ERROR] 保留给 LLM 看结局，计数层只认 status（单点结算）。
        const settledWithFailure = outcome.result.timedOut || outcome.result.exitCode !== 0;
        if (settledWithFailure) {
          // 附注在结果**之后** ⇒ 用回指语（「其结果为」），不用「以下」。
          const settledFailedText = `${body}\n${commandLine}\n${settledNote}；其结果为上述内容`;
          emitOutcome?.(okOutcome(settledFailedText));
          return settledFailedText;
        }
        // 成功路径：附注在前、结果在后 ⇒ 沿用原文案的前置引导语，逐字不变。
        const settledOkText = `${settledNote}；以下为其结果\n${commandLine}\n${body}`;
        emitOutcome?.(okOutcome(settledOkText));
        return settledOkText;
      }
      case 'list_resources': {
        // 渐进披露 L3：列出技能的资源清单
        if (!this.listResources) {
          // 能力未装配 = 执行失败事实（非主动拦截）→ 显式 emit failed
          // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
          const naOutcome = failedOutcomeWithCode('NOT_AVAILABLE', 'list_resources 不可用');
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        const skillName = strArg('skill_name');
        return await this.listResources(skillName);
      }
      case 'list_skills': {
        // 渐进披露 L1 补充：列出所有技能清单（>50 技能时使用）
        if (!this.listSkills) {
          // 能力未装配 = 执行失败事实（非主动拦截）→ 显式 emit failed
          // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
          const naOutcome = failedOutcomeWithCode('NOT_AVAILABLE', 'list_skills 不可用');
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        return await this.listSkills();
      }
      case 'register_work': {
        // 作品投影登记（registerWork 回调由 agent 装配注入；用户主动触发写索引卡片）
        if (!this.registerWork) {
          // 能力未装配 = 执行失败事实（非主动拦截）→ 显式 emit failed
          // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
          const naOutcome = failedOutcomeWithCode(
            'NOT_AVAILABLE',
            'register_work 不可用：未装配作品投影登记回调',
          );
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        const path = strArg('path');
        const description = strArg('description');
        if (!path || !description) {
          // 非法参数 = 执行失败事实 → 显式 emit failed（有码，见 search_project 同款注释）
          const invalidArgOutcome = failedOutcomeWithCode(
            'ARGUMENT_ERROR',
            'register_work 需要 path（相对项目根）与 description（一句话说明）参数',
          );
          emitOutcome?.(invalidArgOutcome);
          return invalidArgOutcome.text;
        }
        const registered = await this.registerWork(path, description);
        if (registered.reason === 'registered') return registered.text;
        // 失败按原因分出口——三种原因的**模型可行动作不同轴**，合并成一句无码文案就把
        // 「换个路径能救」与「须用户修文件」抹平了：
        //   path-denied   → PATH_NOT_ALLOWED（白名单不是模型能改的，故不可重试）
        //   list-malformed→ 索引文件损坏，fail-safe 未写盘（须用户手工修，模型无动作）
        //   write-failed  → 原子写失败（环境态，同上）
        const registerFail =
          registered.reason === 'path-denied'
            ? failedOutcomeWithCode(
                'PATH_NOT_ALLOWED',
                `path "${path}" 越出项目根，未登记任何条目（请给项目内相对路径）`,
              )
            : registered.reason === 'list-malformed'
              ? failedOutcomeWithCode(
                  'UNKNOWN',
                  '作品索引文件格式错误（非顶层 JSON 数组），已跳过写入以免覆盖原索引；' +
                    '须用户手工修正该文件后重试',
                )
              : failedOutcomeWithCode(
                  'UNKNOWN',
                  '作品索引落盘失败（原子写失败；原文件可能未被改动）',
                );
        emitOutcome?.(registerFail);
        return registerFail.text;
      }
      case 'run_team_meeting': {
        // 评估/评审型小组会议（runTeamMeeting 回调由 agent 装配注入；工具内嵌一次 LLM 调用）
        if (!this.runTeamMeeting) {
          // 能力未装配 = 执行失败事实（非主动拦截）→ 显式 emit failed
          // 错误码与文本前缀经 failedOutcomeWithCode 同源产出（NOT_AVAILABLE 不可重试）
          const naOutcome = failedOutcomeWithCode(
            'NOT_AVAILABLE',
            'run_team_meeting 不可用：未装配小组会议回调',
          );
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        const group = strArg('group');
        const topic = strArg('topic');
        // 参数缺失由回调内 runTeamMeetingAssessment 统一抛 ARGUMENT_ERROR，此处前置兜底给不可信入参
        if (!group) {
          throw toolError(
            'run_team_meeting 缺少 group 参数',
            '未传组名（组名 = 组长角色包名）',
            ['传组名，如 run_team_meeting("设计组", "议题")'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        if (!topic) {
          throw toolError(
            'run_team_meeting 缺少 topic 参数',
            '未传要评估的议题',
            ['传一句议题，越具体越好'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        return await this.runTeamMeeting(group, topic);
      }
      case 'delegate_task': {
        // 条件工具：未注入端口 = 不该出现在 list（此处兜底防手工构造调用）
        if (!this.delegateTask) {
          const naOutcome = failedOutcomeWithCode(
            'NOT_AVAILABLE',
            'delegate_task 不可用：未装配子 agent 派发端口',
          );
          emitOutcome?.(naOutcome);
          return naOutcome.text;
        }
        const task = strArg('task').trim();
        if (!task) {
          throw toolError(
            'delegate_task 缺少 task 参数',
            '未传要交给子 agent 的任务描述',
            ['把任务与必要背景写进 task（子 agent 看不到父对话）'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        const rolePackRaw = args.rolePack;
        if (rolePackRaw !== undefined && rolePackRaw !== null && typeof rolePackRaw !== 'string') {
          throw toolError(
            'delegate_task 的 rolePack 参数类型错误',
            `期望字符串，实际 ${typeof rolePackRaw}`,
            ['省略 rolePack（空白子 agent）或传角色包名字符串'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        const capabilitiesRaw = args.capabilities;
        if (
          capabilitiesRaw !== undefined &&
          capabilitiesRaw !== null &&
          (!Array.isArray(capabilitiesRaw) || capabilitiesRaw.some((c) => typeof c !== 'string'))
        ) {
          throw toolError(
            'delegate_task 的 capabilities 参数类型错误',
            '期望字符串数组',
            ['传 ["web:search"] 或 ["web:fetch"]；其余值会被拒绝'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        const rolePack =
          typeof rolePackRaw === 'string' && rolePackRaw.trim() ? rolePackRaw.trim() : undefined;
        const capabilities = Array.isArray(capabilitiesRaw)
          ? (capabilitiesRaw as string[])
          : undefined;
        // 终态由装配层端口按子会话执行流给出，本层只做「终态 → outcome」映射：
        // 只有 completed 记 ok；incomplete/interrupted/failed 都是非成功（否则检查点、
        // metrics、宿主「失败」展示会把半截/中断/失败的派发记成成功）。
        // 不配错误码：这不是模型可自纠的参数错误，重试由父模型按首行标签自行决定。
        const result = await this.delegateTask({ task, rolePack, capabilities }, signal);
        // 回执组装点（唯一产地）：excerpt 从 result.text 取（剥首行标志后定长截断），
        // 与 loop 通用 summary 同源不同粒度——两者都来自同一份 result.text，不得各自维护。
        // 截断与否由 extractDelegateExcerpt 同一次比较给出：新记录不再依赖长度去猜；
        // 宿主只对字段缺失的历史轮次保留一个刻意冻结的 800，该值不跟随本上限。
        const { excerpt, truncated } = extractDelegateExcerpt(result.text);
        const delegate: DelegateTaskReceipt = {
          terminal: result.status,
          excerpt,
          excerptTruncated: truncated,
          durationMs: result.durationMs,
        };
        emitOutcome?.({
          ...(result.status === 'completed' ? okOutcome(result.text) : failedOutcome(result.text)),
          delegate,
        });
        return result.text;
      }
      default: {
        // 自定义工具 fallback：查找 customTools Map
        const custom = this.customTools.get(name);
        if (custom) {
          // 审批闸（K1 · 自定义工具统一走 confirmGate 单点）：confirmPolicy 是工具自身声明的
          // 「要不要问」——'always' 每次弹确认；'audit' 过闸自动放行（仍落 write-auto 审计）；
          // 缺省 = 字段不存在 = 不过闸不审计（历史行为零变化）。
          // 判据不参与命令/脚本裁决，与 CONFIRM_ENTRY_BY_TOOL 静态表两回事，勿折叠。
          const policy = custom.definition.confirmPolicy;
          if (policy !== undefined) {
            // 调用摘要 = 被裁决对象标识（与 run_command 把命令字面量塞审计 path 同构），截断防撑爆
            // args 来自 JSON.parse（无循环引用）⇒ JSON.stringify 恒返回 string
            const summary = truncate(JSON.stringify(args), 200);
            const confirmed = await this.security.requestToolCallConfirmation(
              name,
              summary,
              policy === 'always',
            );
            if (!confirmed) {
              // 被拒 → 不再调 handler；语义是「主动挡下」⇒ blocked（与 run_command 拒绝先例同构）
              const declineText =
                `[ERR:TOOL_DECLINE] 自定义工具 ${name} 未获执行许可（用户拒绝 / 未注入确认回调 fail-closed）。` +
                '未执行该工具；如确需执行，请用户调整审批设置。';
              emitOutcome?.(blockedOutcome('permission_denied', declineText));
              return declineText;
            }
          }
          // 传入 ToolContext，提供 guardPath 安全校验方法
          // 路径安全委托给 BuiltinToolHandlers
          const ctx: ToolContext = {
            guardPath: (path: string) => {
              const absolutePath = this.builtinHandlers.resolveSafePath(path);
              this.builtinHandlers.guardPathOrThrow(absolutePath, name, 'custom');
            },
            // 进程内面只能协作式取消：内核无法强杀 handler（见 ToolContext.signal 注释）
            signal,
          };
          try {
            return await custom.handler(args, ctx);
          } catch (err) {
            // 统一包装为 MemoraError，保持错误处理一致性
            if (err instanceof MemoraError) throw err;
            const e = toError(err);
            throw toolError(
              '自定义工具执行失败',
              `${name}: ${e.message}`,
              ['检查工具参数是否正确', '检查工具 handler 实现是否有 bug'],
              e,
              ToolErrorCode.CUSTOM_TOOL_FAILED,
            );
          }
        }
        throw toolError(
          '未知工具',
          `agent 调用了未注册的工具：${name}`,
          [
            `已注册工具：${this.list.map((t) => t.name).join(', ')}`,
            '检查 personality.md 是否限制了工具集',
          ],
          undefined,
          ToolErrorCode.UNKNOWN_TOOL,
        );
      }
    }
  }

  /**
   * 参数类型校验 + 自动修正
   *
   * LLM 返回的 tool_call 参数经常类型不匹配：
   *   - number → string（如 maxDepth: 2 而非 "2"）
   *   - boolean → string（如 recursive: true 而非 "true"）
   *   - 缺少必填参数
   *
   * 校验策略：
   *   1. 自动修正：number/boolean → string（最常见的 LLM 错误）
   *   2. 缺少必填参数：抛出 toolError
   *   3. 未知参数：忽略（LLM 可能返回额外参数）
   *
   * @param toolName 工具名称（用于错误信息）
   * @param args LLM 返回的原始参数
   * @param definition 工具定义（含参数 schema）
   * @returns 校验/修正后的参数
   */
  private validateAndCoerceArgs(
    toolName: string,
    args: Record<string, unknown>,
    definition: ToolDefinition,
  ): Record<string, unknown> {
    const props = definition.parameters.properties;
    const required = definition.parameters.required;
    const result = { ...args };

    // 检查必填参数
    for (const req of required) {
      if (result[req] === undefined || result[req] === null) {
        throw toolError(
          '工具参数缺失',
          `${toolName}: 缺少必填参数 "${req}"`,
          [`参数 "${req}" 类型应为 ${props[req]?.type ?? 'unknown'}`],
          undefined,
          ToolErrorCode.ARGUMENT_ERROR,
        );
      }
    }

    // 类型修正：根据 schema 中的 type 字段自动转换
    for (const [key, schema] of Object.entries(props)) {
      const value = result[key];
      if (value === undefined || value === null) continue; // 可选参数未传，跳过

      const expectedType = schema.type;
      const actualType = typeof value;

      // string 类型修正：number / boolean → string
      if (expectedType === 'string' && actualType !== 'string') {
        result[key] = String(value);
        logger.debug(
          { tool: toolName, param: key, from: actualType, to: 'string' },
          '参数类型自动修正',
        );
      }
      // number 类型修正：string → number
      else if (expectedType === 'number' && actualType === 'string') {
        const num = Number(value);
        if (!Number.isNaN(num)) {
          result[key] = num;
          logger.debug(
            { tool: toolName, param: key, from: 'string', to: 'number' },
            '参数类型自动修正',
          );
        }
      }
      // boolean 类型修正：string → boolean
      else if (expectedType === 'boolean' && actualType === 'string') {
        if (value === 'true' || value === '1') {
          result[key] = true;
        } else if (value === 'false' || value === '0') {
          result[key] = false;
        }
        logger.debug(
          { tool: toolName, param: key, from: 'string', to: 'boolean' },
          '参数类型自动修正',
        );
      }
      // array 类型修正：单值 → 数组
      else if (expectedType === 'array' && !Array.isArray(value)) {
        result[key] = [value];
        logger.debug(
          { tool: toolName, param: key, from: actualType, to: 'array' },
          '参数类型自动修正',
        );
      }
    }

    return result;
  }
}

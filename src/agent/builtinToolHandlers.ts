/**
 * 内置工具处理器（从 ToolExecutor 提取的内置工具实现层）
 *
 * 职责：
 *   1. 路径安全解析（resolveSafePath + guardPathOrThrow）—— 内置 + 自定义工具共享
 *   2. 内置工具实现（文件读写 / 目录遍历 / 记忆与会话检索 / 小组会议评估；清单以
 *      `builtinTools.ALL_BUILTIN_TOOL_DEFS` 为准，本文件不复述工具名——手写清单必随演化腐坏）
 *   3. 文件写入内容计算（computeWriteContent）
 *   4. 目录递归遍历（walkDir + shouldIgnore）
 *
 * 设计理由：ToolExecutor 作为编排层（注册/分发/校验）体量偏大，内置工具的实际实现
 *（文件系统 / 记忆索引操作）是独立职责，与 ToolExecutor 的注册/分发/校验职责分离。
 *
 * 自然生长原则：BuiltinToolHandlers 不持有 customTools 注册表（避免与 ToolExecutor 状态耦合），
 * 所有方法接收参数，是无状态的纯计算 + I/O 操作。
 */
import { readFile, writeFile, mkdir, readdir, stat, lstat, access, unlink } from 'node:fs/promises';
import { constants, type Dirent } from 'node:fs';
import { join, relative, dirname, basename, extname } from 'node:path';
import { NO_OVERWRITE_HINTS, type SecurityGuard } from '@/security/pathGuard.js';
import { toolError, MemoraError, ToolErrorCode } from '@/utils/errors.js';
import {
  resolveProjectPath,
  type ProjectPathResolution,
  type ProjectRoot,
} from '@/utils/projectRoots.js';
import { toError, isNodeErrorCode } from '@/utils/toError.js';
import { logger } from '@/logging/logger.js';
import { segmentLower } from '@/utils/segmenter.js';
import { truncate } from '@/utils/strings.js';
import type { IMemoryStorage } from '@/memory/storageInterface.js';
import { SOURCE_LABELS, roundSummarySessionPrefix } from '@/memory/types.js';
import type { ISessionStore, SessionMeta } from '@/memory/sessionStore.js';
// 会话显示名回退单一真理源（displayName→autoName），sessionId 兜底留在调用端
import { getSessionDisplayName } from '@/memory/sessionStore.js';
import { splitSessionId } from '@/utils/time.js';
// read_file 分段脚注格式单一真理源（生成侧在此用作「截断诚实化」文案）；
// 越界提示前缀同源引入——loop 台账写侧据此识别「提示串非正文」不记账，防两侧前缀漂移
import { formatSegmentationFooter, READ_FILE_NOTICE_PREFIX } from '@/agent/toolLedger.js';
// write_file 写入模式单一真理源（schema 描述与 handler 校验共用，避免双源漂移）
import {
  DEFAULT_WRITE_FILE_MODE,
  WRITE_FILE_MODES,
  READ_IMAGE_MAX_BYTES_PER_CALL,
  READ_IMAGE_MAX_BYTES_PER_FILE,
  READ_IMAGE_MAX_PER_CALL,
  READ_IMAGE_SUPPORTED_EXTENSIONS,
  isWriteFileMode,
  type WriteFileMode,
} from '@/agent/builtinTools.js';
// 使用 import type 避免运行时循环依赖：WriteExtensions 类型定义在 toolExecutor.ts
import type { WriteExtensions } from '@/agent/toolExecutor.js';
import { sanitizeExternalText, stripControlChars } from '@/agent/toolExecutor.js';
// 二进制嗅探唯一真理源：read_file 在解码成字符串之前先判「这是不是文本」
import { decodeTextBuffer } from '@/agent/textSanitize.js';
import type { BackgroundTaskScheduler } from '@/utils/backgroundTask.js';
import { touchScores } from '@/memory/keywordsTouch.js';
import type { ImageRef } from '@/llm/provider.js';
import type { ImageReadPort } from '@/agent/types.js';
import type { AgentEventMap } from '@/utils/eventEmitter.js';
import type { AgentSearchHit, MemoryInspector } from '@/agent/managers/memoryInspector.js';
import { AGENT_CONSTANTS, LOOP_CONSTANTS } from '@/agent/constants.js';
// token 估算唯一真理源（CJK 感知）——read_file 的分段预算与上下文占用/截断同口径
import { estimateTokensText } from '@/agent/contextManager.js';
// 正整数解析唯一真理源（read_file 分段 offset/limit 与 toolResultCache 去重主体共用）
import { positiveInt, parseLimit } from '@/utils/math.js';
// run_team_meeting 工具内嵌 LLM 调用：Message 构型 + LlmProvider 抽象（chat 流式）
import type { LlmProvider, Message } from '@/llm/provider.js';

/** trace_summary 溯源原始对话的最大消息数（规模控制） */
const TRACE_MESSAGE_LIMIT = 5;
/** trace_summary 单条消息的最大字符数（防长上下文注入） */
const TRACE_MESSAGE_CHAR_LIMIT = 2000;
/** list_sessions 默认返回条数（会话路标，token 可控优先） */
const LIST_SESSIONS_DEFAULT = 10;
/** list_sessions 最大返回条数（防历史会话过多撑爆上下文） */
const LIST_SESSIONS_MAX = 30;
/** list_sessions 单条路标摘要的最大字符数（LLM 生成，过 sanitize 防注入） */
const LIST_SESSIONS_SUMMARY_CHARS = 200;

/** run_team_meeting 返回的评审文本最大字符数（多角色 persona 拼入 + 产出长文，防超长注入撑爆上下文） */
const MEETING_RESULT_MAX_LEN = 20_000;

/**
 * 目录树返回的最大字符数（防超大目录整段进上下文）
 *
 * read_file 走 **token 预算分段**（`LOOP_CONSTANTS.SINGLE_TOOL_RESULT_MAX_TOKENS`），
 * 不使用字符上限；本常量专职 list_dir——名字须与它实际约束的东西一致。
 */
const DIR_LIST_MAX_LEN = 50_000;

/**
 * 按 token 预算反推字符数截断单行（仅用于「单行本身即超预算」的病态退化分支）
 *
 * 先按其他字符比例（`CHARS_PER_TOKEN`）取字符上限，再按实测比值迭代收敛——
 * 不用固定比例是因为中文密度近英文 2 倍（CJK 1.5 vs 其他 3），固定比例必有一侧失准。
 * 每次迭代都严格缩小 chars（tokens > budget ⇒ 新 chars < 旧 chars），故必收敛。
 */
function clampCharsToTokenBudget(line: string, budget: number): string {
  let chars = Math.max(1, Math.floor(budget * LOOP_CONSTANTS.CHARS_PER_TOKEN));
  let slice = line.slice(0, chars);
  let tokens = estimateTokensText(slice);
  while (tokens > budget && chars > 1) {
    chars = Math.max(1, Math.floor((chars * budget) / tokens));
    slice = line.slice(0, chars);
    tokens = estimateTokensText(slice);
  }
  return slice;
}

/**
 * 脚本文件读取最大长度（run_code script_path 模式）
 *
 * 脚本代码要原样交给执行器，截断会破坏语法——故超限**直接报错**（不静默截断）。
 * 与 read_file 不同：read_file 走 token 预算分段
 * （LOOP_CONSTANTS.SINGLE_TOOL_RESULT_MAX_TOKENS），不使用字符上限，
 * 故本常量与 read_file 不在同一量纲，无「谁更宽松」的可比关系。
 *
 * 消费面两处（CMD-1-CONTENT 起）：`readScriptFile`（run_code / run_project_script
 * 的读取与裁决读）+ toolExecutor 的 run_skill_script 确认点读（技能脚本正文裁决）。
 * 三者共用本常量 = 脚本正文预算唯一上限，禁为技能脚本单造第二套。
 *
 * 与 utils/fileSafe.DEFAULT_MAX_CONTENT_LEN 同为 200_000 属**异义同值**，勿误合并：
 *   - 本常量：脚本原样读取上限（超限报错，内容交执行器）；
 *   - DEFAULT_MAX_CONTENT_LEN：内容文件读取上限（超限截断，内容入上下文）。
 * 两者各自独立演进，改一侧不联动另一侧。
 */
export const SCRIPT_READ_MAX_LEN = 200_000;

/**
 * 内置文件工具忽略的目录/文件名（模块级单一真理源）
 *
 * list_dir 忽略规则与宿主项目内容搜索（search_project content 模式）共享；
 * 宿主通过主入口 import 此常量对齐忽略目录，避免数值/规则漂移。
 */
export const IGNORED_DIR_NAMES: readonly string[] = [
  '.git',
  'node_modules',
  '.memora',
  'dist',
  'coverage',
  '.next',
];

/**
 * 任务表保留文件名判定（write_file 守卫唯一消费）
 *
 * 任务表是内核工具数据（task_table_write/update 管理），不落盘为 markdown 文件——`task-table.md` /
 * `任务表.md` 等文件名保留给任务表机制，禁止 write_file 写入。命中规则 = 文件名（去扩展名）即
 * `task-table` / `task_table` / `任务表`，或以其带分隔符/后缀开头（如 `task-table-进度.md`）。
 *
 * @param absolutePath 目标文件绝对路径
 * @returns 是否命中保留名（任务表语义文件）
 */
export function isReservedTaskTableFile(absolutePath: string): boolean {
  const base = basename(absolutePath).replace(/\.(md|markdown|txt)$/i, '');
  return /^task[-_ ]?table(?:[-_ ].+)?$/i.test(base) || /^任务表(?:[-_ ].+)?$/.test(base);
}

/**
 * 二进制形态识别结果（只服务 read_file 错误文案的分流，不做安全裁决）
 *
 * `kind` 决定建议走哪条可执行路径。图片格式清单由建议文案直接引用
 * `READ_IMAGE_SUPPORTED_EXTENSIONS`（唯一清单），本类型不重复携带扩展名。
 */
interface BinaryProbe {
  /** 人读形态名（如「PNG 图片」「PDF 文档」「二进制文件」） */
  readonly label: string;
  /** 建议分流类别：图片 / PDF / ZIP 容器 / 无法识别 */
  readonly kind: 'image' | 'pdf' | 'zip' | 'unknown';
}

/**
 * 按魔数粗识别二进制形态（**只服务 read_file 的错误文案**，不做安全裁决、不替代宿主读图校验）
 *
 * 为什么需要：只说「二进制文件」时，模型仍可能换个路径继续用 read_file 试（把图片当文本读）；
 * 明确指出「这是 JPEG/PNG 图片」才能把改道方向变得显而易见。
 * 判据取文件头固定字节，识别不了就如实回「二进制文件」，不猜。
 *
 * @param buf 文件完整字节（只读前 12 字节）
 * @returns 形态名 + 建议分流类别（图片 / PDF / ZIP / 未知）
 */
function sniffBinary(buf: Uint8Array): BinaryProbe {
  // 越界读出 undefined 时统一给 -1，避免与任何真实字节值相等
  const at = (i: number): number => buf[i] ?? -1;
  // PNG：89 50 4E 47 0D 0A 1A 0A（只认前 4 字节签名即可判定）
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) {
    return { kind: 'image', label: 'PNG 图片' };
  }
  // JPEG：FF D8 FF（SOI + 首个标记前缀）
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) {
    return { kind: 'image', label: 'JPEG 图片' };
  }
  // GIF：GIF87a / GIF89a（前 4 字节 GIF8 已足够）
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) {
    return { kind: 'image', label: 'GIF 图片' };
  }
  // WebP：RIFF....WEBP（0-3 为 RIFF，8-11 为 WEBP）
  if (
    at(0) === 0x52 &&
    at(1) === 0x49 &&
    at(2) === 0x46 &&
    at(3) === 0x46 &&
    at(8) === 0x57 &&
    at(9) === 0x45 &&
    at(10) === 0x42 &&
    at(11) === 0x50
  ) {
    return { kind: 'image', label: 'WebP 图片' };
  }
  // PDF：%PDF
  if (at(0) === 0x25 && at(1) === 0x50 && at(2) === 0x44 && at(3) === 0x46) {
    return { kind: 'pdf', label: 'PDF 文档' };
  }
  // ZIP（含 docx/xlsx 等容器）：PK + 0x03/0x05/0x07
  if (at(0) === 0x50 && at(1) === 0x4b && (at(2) === 0x03 || at(2) === 0x05 || at(2) === 0x07)) {
    return { kind: 'zip', label: 'ZIP 压缩包' };
  }
  return { kind: 'unknown', label: '二进制文件' };
}

/**
 * 按二进制形态生成 read_file 的可执行建议（**不判断 read_image 是否真的可用**）
 *
 * 图片这条必须是条件句：handler 看不到「本轮工具清单」（暴露面在 loop 里逐 step 按 provider
 * 视觉位裁剪——`resolveActiveTools`），所以只在文案里指向模型自己能看到的清单，不在这里
 * 另算一份可用性判据（否则就是第二份真源）。其余形态按类别给出真正可执行的下一步。
 *
 * @param probe 魔数识别结果
 * @param relativePath 目标文件相对项目根的路径（图片建议里作为 path 示例）
 */
function binaryReadSuggestions(probe: BinaryProbe, relativePath: string): string[] {
  switch (probe.kind) {
    case 'image':
      return [
        `若本轮工具清单里有 read_image，用它并让 path 填相对项目根的路径（例如 {"path":"${relativePath}"}；支持 ${READ_IMAGE_SUPPORTED_EXTENSIONS.join(' / ')}）；` +
          '若清单里没有，有两种可能：① 当前模型未开启「支持图片输入」——请用户到「Memora: 配置大模型」勾选「支持图片输入」后重试；' +
          '② 当前运行环境未提供读图能力（如非 VS Code 宿主）——这不是配置问题，需换宿主或入口',
      ];
    case 'pdf':
      return [
        'read_file 不能直接读取 PDF 内容；当前没有内置 PDF 解析工具，需要文本时请让用户先转换为文本文件（如 TXT / Markdown）后再读',
      ];
    case 'zip':
      return [
        'ZIP 是容器格式（也可能内嵌 docx / xlsx），read_file 只能读文本；请先解压（或让用户解压）出具体文件后再读',
      ];
    default:
      return [
        '用 list_dir / search_project 确认路径是否写错；若确认是文本文件，检查其编码（如 GBK 请先转 UTF-8）；' +
          `若确认是图片但未被识别为受支持格式，当前只支持 ${READ_IMAGE_SUPPORTED_EXTENSIONS.join(' / ')}`,
      ];
  }
}

/**
 * 字节数 → 人读大小（目录候选清单与限额文案共用）
 *
 * @param bytes 字节数
 * @returns 如 `820 KB` / `3.4 MiB`（KB 至少显示 1，避免小文件显示 0）
 */
function formatImageSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * 内置工具处理器
 *
 * 管理 4 个内置工具的实际实现 + 路径安全校验。
 * 从 ToolExecutor 提取，保持无状态设计（不持有 customTools 注册表）。
 */
export class BuiltinToolHandlers {
  /** list_dir 默认忽略的目录/文件名（引用模块级单一真理源，保持类静态 API 兼容） */
  static readonly IGNORED_DIR_NAMES: readonly string[] = IGNORED_DIR_NAMES;

  /**
   * @param projectPath 项目根路径（用于相对路径解析；公开只读，供 run_code script_path 模式取 cwd）
   * @param security 安全守卫（路径白名单 + 写入确认）
   * @param memoryIndex 记忆索引（用于 search_memories 工具）
   * @param sessionStore 会话存储（可选，trace_summary 溯源原始对话用；未注入时回退为摘要文本）
   */
  constructor(
    readonly projectPath: string,
    private readonly security: SecurityGuard,
    private readonly memoryIndex: IMemoryStorage,
    private readonly sessionStore?: ISessionStore,
    private readonly projectRoots?: readonly ProjectRoot[],
  ) {}

  /** 记忆搜索器（search_memories 语义后端，装配期注入；未注入时回退关键词 memoryIndex.search） */
  private memoryInspector: MemoryInspector | null = null;

  /**
   * 后台任务槽位调度器（装配期注入，与 SeedDeps 的调度器**同一实例**）：
   * search_memories 命中即 touch 经此 fire-and-forget，共享 Agent 实例的 5 槽限流，
   * 并纳入 close() 单点等待。未注入时 touch 静默跳过（与 onMemoryRecalled?.() 同款可选链，
   * 保持「内置工具可被测试/脚本直调、无宿主即 no-op」语义）。
   */
  private backgroundTasks: BackgroundTaskScheduler | null = null;

  /** 当前会话「正文或摘要已在眼前」的轮次提供者（装配期注入；search_memories 用它与装配期内容互斥） */
  private exclusionRoundIdsProvider: (() => ReadonlySet<string>) | null = null;

  /** memoryRecalled 事件发射回调（宿主感知「LLM 查询记忆命中 N 条」；装配期注入，缺省不发射）。
   * 载荷类型引用 AgentEventMap 单一真源（不内联复制，防与 eventEmitter 定义漂移）。 */
  private onMemoryRecalled: ((info: AgentEventMap['memoryRecalled']) => void) | null = null;

  /**
   * 注入 MemoryInspector，启用 search_memories 的纯关键词搜索后端（memory-tool-recall-design §3.3）。
   * 装配依赖 loop/history，toolExec 在 assembler 中先于它构造，故用「构造后注入」而非构造参数。
   * 注入后 search_memories 走 searchByKeyword（纯关键词 + superseded 过滤 + 溯源揭示），未注入保持旧关键词行为。
   */
  setMemoryInspector(inspector: MemoryInspector): void {
    this.memoryInspector = inspector;
  }

  /**
   * 图片按路径摄取端口（装配期注入；未注入 = `read_image` 不暴露，方法内兜底拒绝）。
   *
   * 与 `memoryInspector` 同型：ToolExecutor 先于宿主端口持有者构造，故用「构造后注入」。
   */
  private imageReadPort: ImageReadPort | null = null;

  /**
   * 注入图片摄取端口（宿主实现：读盘 → 校验 → 字节入缓存 → 返回 ref）。
   * 视觉位的执行面拒绝在宿主端口内部完成，内核不重复判据。
   */
  setImageReadPort(port: ImageReadPort): void {
    this.imageReadPort = port;
  }

  /**
   * 注入 memoryRecalled 事件发射回调（宿主消费，§2.4「保留改语义」定案）。
   * 搜索工具命中记忆时触发，文案语义 =「LLM 查询记忆命中 N 条」。
   * **唯一触发位**：全库仅本类 emit memoryRecalled（无其他发射点）。
   * 缺省不注入则静默跳过（内置工具也可被测试/脚本直调，无宿主时 no-op）。
   */
  setOnMemoryRecalled(callback: (info: AgentEventMap['memoryRecalled']) => void): void {
    this.onMemoryRecalled = callback;
  }

  /**
   * 注入召回互斥排除集提供者（memory-tool-recall-design §5.1 工具互斥）。
   * search_memories 用它排除「正文或摘要已在眼前」轮次的 round-summary，避免与装配期内容重复。
   * 提供者返回精确集合（`loop.getExclusionRoundIds()`：视图内 ∪ 被替换 ∪ 在途），
   * 语义为「该轮内容已在上下文，其摘要不应再被召回带回」——从视图派生，与模型窗口无关。
   * 缺省不注入则不过滤（保持测试/独立调用可直接触发）。
   */
  setExclusionRoundIdsProvider(provider: () => ReadonlySet<string>): void {
    this.exclusionRoundIdsProvider = provider;
  }

  /**
   * 注入后台任务槽位调度器（装配期注入，与 SeedDeps 的调度器同一实例）。
   * 装配依赖 loop/history，toolExec 在 assembler 中先于它构造，故用「构造后注入」而非构造参数。
   * 注入后 search_memories 命中 touch 走实例级限流，并纳入 Agent.close() 等待；未注入则 touch 静默跳过。
   *
   * @param scheduler Agent 实例级后台任务调度器
   */
  setBackgroundTaskScheduler(scheduler: BackgroundTaskScheduler): void {
    this.backgroundTasks = scheduler;
  }

  // ─── 路径安全（内置 + 自定义工具共享） ──────────────────────────

  /**
   * 解析路径并返回结构化结果（多根前缀 / 歧义 / 越界原因供 ToolExecutor 的 cwd / 脚本分支复用）
   */
  resolvePathResult(relativePath: string): ProjectPathResolution {
    return resolveProjectPath(this.projectPath, this.projectRoots, relativePath);
  }

  /**
   * 解析路径为绝对路径（DSK-404 多根工作区）
   *
   * 单根：绝对路径直接使用、相对路径基于 projectPath 解析（旧行为不变；白名单由 guardPathOrThrow 判定）。
   * 多根：相对路径必须带成员前缀（成员 id 或唯一目录名），未带 / 重名 / 未知 / 越出所选成员根当场抛
   * toolError（带候选清单）；绝对路径原样放行，仍由 guardPathOrThrow 对全部成员根判定。
   */
  resolveSafePath(relativePath: string): string {
    const result = this.resolvePathResult(relativePath);
    if (result.ok) return result.absolutePath;
    if (result.code === 'PATH_OUTSIDE_ROOTS') {
      throw toolError(
        '路径越出工作区成员根',
        result.message,
        ['在所选成员根内写相对路径，或改用其他成员前缀 / 绝对路径'],
        undefined,
        ToolErrorCode.PATH_NOT_ALLOWED,
      );
    }
    throw toolError(
      result.code === 'PATH_PREFIX_AMBIGUOUS' ? '项目前缀有歧义' : '多根工作区路径必须带成员前缀',
      result.message,
      ['使用错误列出的成员 id 前缀（<成员 id>/<路径>）或唯一目录名前缀；不会默认落到主目录'],
      undefined,
      ToolErrorCode.ARGUMENT_ERROR,
    );
  }

  /**
   * 路径白名单校验（捕获后包装为 toolError）
   * @param source 调用链来源标记
   */
  guardPathOrThrow(
    absolutePath: string,
    tool: string,
    source: 'builtin' | 'custom' | 'system' = 'builtin',
  ): void {
    try {
      this.security.assertPathAllowed(absolutePath, tool, source);
    } catch (err) {
      const e = toError(err);
      throw toolError(
        '路径不在白名单内',
        e.message,
        [
          '确认路径在白名单内（项目目录/数据目录/显式 allowedPaths）',
          '查看审计日志：路径拒绝事件经内核 logger 输出，见宿主日志通道（IDE 输出面板 / 终端 stderr）',
        ],
        e,
        ToolErrorCode.PATH_NOT_ALLOWED,
      );
    }
  }

  /**
   * 读前预检：目标是目录时抛语义化工具错误（read_file 与 run_code script_path 共用）
   *
   * 两处曾各自实现同一段「stat + isDirectory 判定 + MemoraError 移交」；文案因工具而异，
   * 故工具名与提示参数化。stat 失败（ENOENT/权限）不在此处理——移交调用方统一异常路径。
   *
   * @param absolutePath 目标绝对路径（已过白名单校验）
   * @param displayPath 用于文案的相对路径（可读性）
   * @param toolLabel 工具显示名（如 'read_file' / 'run_code script_path'）
   * @param hint 目录误用时的行动指引
   */
  private async assertFileNotDir(
    absolutePath: string,
    displayPath: string,
    toolLabel: string,
    hint: string,
  ): Promise<void> {
    try {
      const stats = await stat(absolutePath);
      if (stats.isDirectory()) {
        throw toolError(
          `${toolLabel} 目标是目录`,
          `${displayPath}：这是目录，不是文件`,
          [hint],
          undefined,
          ToolErrorCode.ARGUMENT_ERROR,
        );
      }
    } catch (err) {
      // stat 失败（如 ENOENT/权限）移交下方异常路径统一报错；工具错误直接抛出
      if (err instanceof MemoraError) throw err;
    }
  }

  // ─── 内置工具实现 ──────────────────────────────────────

  /**
   * 读取图片（`read_image`）：路径守卫与 `read_file` 同源（黑名单优先、硬拒、先拒后读盘）。
   *
   * `path` 支持**文件**与**目录**（不递归）：
   * - 文件：单张；目录：枚举该目录下受支持扩展名的普通文件，按文件名排序后**逐张**调用端口。
   * - 端口契约保持「读一张图」的原语（`ImageReadResult` 不变）：目录枚举属于策略层，
   *   放在 handler；逐张调用还能逐张报错——8 张里坏 1 张，其余照常给。
   * - 字节**不经过本方法**：宿主端口负责读盘、校验（单张字节 / 格式）与字节入缓存，
   *   返回 `ImageRef`；本方法只产出「工具结果文本 + refs」，图由 loop 在出站视图尾部合成
   *   user 消息送模型（tool 角色在 OpenAI 兼容协议下只能承载文本）。
   *
   * **明确不做**（后人勿再提）：
   * - 不做本地缩放/重编码：extension host 无 canvas，Node 侧要 `sharp`（原生二进制、
   *   按平台打包）或纯 JS 解码器（慢、内存高），为一个超大图引入原生图像库交换不成立；
   *   超大图走「明确拒绝 + 可操作文案」；
   * - 不做从用户自然语言里正则抓路径自动附图：路径形态靠猜，且大图进历史后整段会话持续报错；
   * - 不做自动切视觉模型转述、不做 OCR 兜底（主流实现都没有）。
   *
   * @param relativePath 相对项目根的路径（也接受绝对路径；白名单判定由 guardPathOrThrow）
   * @returns 工具结果文本 + 图片引用数组（供 `ToolOutcome.attachments` 结构化通道）
   */
  async readImage(relativePath: string): Promise<{ text: string; refs: readonly ImageRef[] }> {
    if (!relativePath) {
      throw toolError(
        'read_image 工具调用缺少 path 参数',
        'LLM 未传 path',
        ['检查工具描述是否明确了 read_image 的用法', '检查 LLM 输出'],
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    // 路径守卫：与 read_file 同一套（先拒后读盘，绝不在校验前 stat/read）
    const absolutePath = this.resolveSafePath(relativePath);
    this.guardPathOrThrow(absolutePath, 'read_image');

    const port = this.imageReadPort;
    if (!port) {
      // 原因①（运行环境侧）：当前运行环境没提供读图能力（例如 MCP 客户端）——必须与「模型无视觉」分开说，
      // 且明确「不是文件问题」，否则模型会反复换路径重试，把能力缺失误诊成文件缺失
      throw toolError(
        'read_image 不可用（当前运行环境不支持读图）',
        '当前运行环境没有提供读图能力（例如 MCP 客户端不支持读图）。这不是文件问题——文件本身可能完全正常。',
        [
          '需要文本内容时改用 read_file',
          '需要看图请在 VS Code 的 Memora 中使用；不要在 MCP 环境中反复重试 read_image',
        ],
        undefined,
        ToolErrorCode.NOT_AVAILABLE,
      );
    }

    // 目标类型判定：stat 失败且是 ENOENT 时直接给「路径不存在」，不让端口把它报成「读图不可用」
    let stats: Awaited<ReturnType<typeof stat>> | undefined;
    try {
      stats = await stat(absolutePath);
    } catch (err) {
      if (isNodeErrorCode(err, 'ENOENT')) {
        throw toolError(
          'read_image 路径不存在',
          `${relativePath}：文件或目录不存在`,
          ['确认路径正确（相对项目根）', '用 list_dir 确认目录结构'],
          toError(err),
          ToolErrorCode.FILE_NOT_FOUND,
        );
      }
      // 其他 stat 故障（权限等）交给端口统一报错（不把 IO 故障伪装成「不是图片」）
      stats = undefined;
    }
    if (stats?.isDirectory() === true) {
      return this.readImageDirectory(relativePath, absolutePath, port);
    }

    let result: Awaited<ReturnType<ImageReadPort>>;
    try {
      result = await port(absolutePath);
    } catch (err) {
      const e = toError(err);
      throw toolError(
        '读取图片失败',
        e.message,
        [
          `确认文件存在且可读`,
          `确认文件是受支持的图片格式（${READ_IMAGE_SUPPORTED_EXTENSIONS.join(' / ')}）`,
        ],
        e,
        ToolErrorCode.UNKNOWN,
      );
    }
    if (!result.ok) {
      // 端口自述的拒绝原因（原样透传，通常是视觉位第二层拒绝 / 文件超限 / 不是图片）：
      // 「当前模型未声明视觉」的**主路径**已在 loop 派发前按精确原因拦下（见 loop 的同源判据），
      // 走到这里时原因可能是文件本身（超限 / 格式不符）或宿主配置位与内核路由位不一致——
      // 故文案不擅自归因，给出两条可区分的排查方向
      throw toolError(
        'read_image 不可用',
        result.text,
        [
          `单张图片需 ≤ ${READ_IMAGE_MAX_BYTES_PER_FILE / 1024 / 1024} MiB 且为 ${READ_IMAGE_SUPPORTED_EXTENSIONS.join(
            ' / ',
          )}：超限时先裁剪或压缩（降低分辨率，或转成 JPEG / WebP）再读`,
          '若当前模型未声明支持图片输入（provider 配置项 supportsVision）：命令面板运行「Memora: 配置大模型」→ 编辑当前模型服务 → 勾选「支持图片输入」后重试；只需要文本内容时改用 read_file',
        ],
        undefined,
        ToolErrorCode.NOT_AVAILABLE,
      );
    }

    const { ref } = result;
    const kb = Math.max(1, Math.round(ref.bytes / 1024));
    return {
      text: `已读取图片 ${ref.name}（${ref.mime}，${ref.width}x${ref.height}，${kb} KB），图像已附在本轮消息末尾供查看。`,
      refs: [ref],
    };
  }

  /**
   * 目录模式的图片读取：枚举 → 按文件名排序 → 限额校验 → 逐张调端口
   *
   * 超限**不静默截断**：超过单次张数/总量直接报错并列出候选（文件名 + 大小），
   * 让模型缩小范围或分批读；坏图逐张隔离（1 张校验失败不影响其余）。
   *
   * @param relativePath 展示用路径（模型传入原样）
   * @param absolutePath 已过守卫的绝对路径（目录）
   * @param port 宿主读图端口（单张原语）
   */
  private async readImageDirectory(
    relativePath: string,
    absolutePath: string,
    port: ImageReadPort,
  ): Promise<{ text: string; refs: readonly ImageRef[] }> {
    /** 受支持扩展名集合（唯一清单在 builtinTools） */
    const supported = new Set<string>(READ_IMAGE_SUPPORTED_EXTENSIONS);
    /** 目录项（显式标注 string 版重载，避免被推断成 Buffer 版） */
    let entries: Dirent[];
    try {
      entries = await readdir(absolutePath, { withFileTypes: true });
    } catch (err) {
      const e = toError(err);
      throw toolError(
        'read_image 目录读取失败',
        `${relativePath}：${e.message}`,
        ['确认目录存在且可读'],
        e,
        ToolErrorCode.UNKNOWN,
      );
    }

    /** 候选图片（普通文件 + 受支持扩展名；大小用于限额与清单展示） */
    const candidates: Array<{ name: string; absolutePath: string; bytes: number }> = [];
    for (const entry of entries) {
      // 不递归子目录；符号链接不跟（dirent.isFile() 对符号链接为 false，防指到项目外）
      if (!entry.isFile()) continue;
      if (!supported.has(extname(entry.name).toLowerCase())) continue;
      const candidatePath = join(absolutePath, entry.name);
      // 黑名单优先：逐文件复核，不因「目录本身合法」而豁免
      this.guardPathOrThrow(candidatePath, 'read_image');
      const info = await stat(candidatePath);
      if (!info.isFile()) continue;
      candidates.push({ name: entry.name, absolutePath: candidatePath, bytes: info.size });
    }
    // 按文件名排序（localeCompare：不同系统同一目录得到同一顺序，便于分批时模型可预期）
    candidates.sort((a, b) => a.name.localeCompare(b.name));

    if (candidates.length === 0) {
      throw toolError(
        'read_image 目录内没有图片',
        `${relativePath}：目录下没有受支持的图片（支持 ${READ_IMAGE_SUPPORTED_EXTENSIONS.join(
          ' / ',
        )}，不递归子目录）。`,
        ['确认路径是否指到了正确的目录', '用 list_dir 查看目录里有什么文件'],
        undefined,
        ToolErrorCode.FILE_NOT_FOUND,
      );
    }

    // 上限①：单次张数——超了不截断，列出候选（最多 20 个）让模型自己缩范围
    if (candidates.length > READ_IMAGE_MAX_PER_CALL) {
      const listed = candidates
        .slice(0, 20)
        .map((c) => `- ${c.name}（${formatImageSize(c.bytes)}）`)
        .join('\n');
      const rest =
        candidates.length > 20
          ? `\n…还有 ${candidates.length - 20} 张未列出（共 ${candidates.length} 张）`
          : '';
      throw toolError(
        'read_image 目录图片超过单次上限',
        `${relativePath}：共 ${candidates.length} 张受支持的图片，超过单次 ${READ_IMAGE_MAX_PER_CALL} 张上限。\n` +
          `候选（按文件名排序）：\n${listed}${rest}`,
        [
          `一次最多读 ${READ_IMAGE_MAX_PER_CALL} 张：把目录拆小，或分多次调用`,
          '只需要看其中几张时，直接传具体文件路径',
        ],
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    // 上限②：单次总字节——按 stat 预筛，避免把整批读进内存再失败
    const totalBytes = candidates.reduce((sum, c) => sum + c.bytes, 0);
    if (totalBytes > READ_IMAGE_MAX_BYTES_PER_CALL) {
      throw toolError(
        'read_image 单次图片总量超限',
        `${relativePath}：${candidates.length} 张图片合计 ${formatImageSize(
          totalBytes,
        )}，超过单次 ${formatImageSize(READ_IMAGE_MAX_BYTES_PER_CALL)} 上限。`,
        [
          `分批读取（每次合计不超过 ${formatImageSize(READ_IMAGE_MAX_BYTES_PER_CALL)}）`,
          `或先缩小/压缩图片（单张控制在 ${READ_IMAGE_MAX_BYTES_PER_FILE / 1024 / 1024} MiB 以内）后重试`,
        ],
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    /** 成功读取的图片引用（顺序 = 文件名排序） */
    const refs: ImageRef[] = [];
    /** 单张失败原因（坏 1 张不影响其余，但必须在文本里如实列出） */
    const failures: string[] = [];
    for (const candidate of candidates) {
      try {
        const result = await port(candidate.absolutePath);
        if (result.ok) refs.push(result.ref);
        else failures.push(`${candidate.name}：${result.text}`);
      } catch (err) {
        failures.push(`${candidate.name}：${toError(err).message}`);
      }
    }

    if (refs.length === 0) {
      throw toolError(
        'read_image 目录内图片均读取失败',
        `${relativePath}：${failures.length} 张候选图片均未通过校验。\n${failures.join('\n')}`,
        ['确认图片格式与大小是否符合要求', '改用具体文件路径逐个排查'],
        undefined,
        ToolErrorCode.UNKNOWN,
      );
    }

    const listedRefs = refs
      .map((r) => `- ${r.name}（${r.mime}，${r.width}x${r.height}，${formatImageSize(r.bytes)}）`)
      .join('\n');
    const failureNote =
      failures.length > 0
        ? `\n未附上的 ${failures.length} 张（校验未通过）：\n${failures.join('\n')}`
        : '';
    return {
      text:
        `已读取目录 ${relativePath} 下的 ${refs.length} 张图片（按文件名排序）：\n${listedRefs}` +
        `${failureNote}\n图像已附在本轮消息末尾供查看。`,
      refs,
    };
  }

  /**
   * 读取文件（带路径白名单校验；支持按行分段）
   *
   * **分段语义（大文本统一通道）**
   * - `offset`：起始行号（1-based，默认 1）；`limit`：最多返回行数（省略 = 尽可能多）。
   * - **同源不变量**：返回内容的 token 数**恒 ≤ `LOOP_CONSTANTS.SINGLE_TOOL_RESULT_MAX_TOKENS`**。
   *   这保证 read_file 的结果永不触发入口关落盘（阈值同键）→「路径即引用」不会自我嵌套
   *   （详见该常量注释）。故本方法**不**使用字符数上限，而是按 token 预算逐行填充。
   * - **截断诚实化**：一旦未能读到文件末尾，脚注给出「已显示第 X–Y 行（共 M 行）」与续读
   *   offset；静默追加 `…` 会让 LLM 既不知道后面还有内容、也没有续读手段（静默截断 = 假阴性）。
   */
  async readFile(relativePath: string, offset?: string, limit?: string): Promise<string> {
    if (!relativePath) {
      throw toolError(
        'read_file 工具调用缺少 path 参数',
        'LLM 未传 path',
        ['检查 personality.md 是否明确了 read_file 用法', '检查 LLM 输出'],
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    const absolutePath = this.resolveSafePath(relativePath);
    this.guardPathOrThrow(absolutePath, 'read_file');

    // 读前预检：目标是目录时给出可执行指引（read_file 语义是读文件；
    // EISDIR 原生错误对 LLM 无意义，直接提示改用 list_dir）
    await this.assertFileNotDir(
      absolutePath,
      relativePath,
      'read_file',
      '改用 list_dir 列出该目录下的内容',
    );

    // 读盘分两步：先拿 Buffer（供二进制嗅探），IO 失败走原有异常路径（ENOENT 等）
    let buf: Buffer;
    try {
      buf = await readFile(absolutePath);
    } catch (err) {
      const e = toError(err);
      // 区分 ENOENT（文件不存在）和其他 IO 错误
      if (isNodeErrorCode(err, 'ENOENT')) {
        // 前置兄弟目录提示：siblingDirHint 是"失败即给证据"——但内核事件
        // 落盘 summary 只取前 100 字符（loop.ts tool_result）。若把它拼接在长路径**之后**，
        // 危害：路径串本身（盘根+文件名）往往已占满 100 字 → 兄弟目录清单被整个截掉，
        // LLM 重放/治理只见「文件不存在」却看不到同级真实文件名（HALL-1 实测 seq261/262
        // 的 summary 停在 `[同` 即此）。故**前置**清单：保证 summary 前 100 字先到达证据，
        // 而非路径。路径本身对"自查文件名"零贡献，放后面不损失。
        const hint = await this.siblingDirHint(absolutePath);
        const evidenceFirst = hint
          ? `${hint}\n${absolutePath}：文件不存在`
          : `${absolutePath}：文件不存在`;
        throw toolError(
          'read_file 文件不存在',
          evidenceFirst,
          ['确认路径正确', '使用 list_dir 查看目录结构'],
          e,
          ToolErrorCode.FILE_NOT_FOUND,
        );
      }
      throw toolError(
        'read_file 读取失败',
        `${absolutePath}：${e.message}`,
        ['确认文件权限', '确认路径正确'],
        e,
        ToolErrorCode.UNKNOWN,
      );
    }

    // 二进制嗅探（判据唯一真理源 = decodeTextBuffer）：必须在按文本解码**之前**拦下——
    // JPEG/PNG 等按 utf-8 解码不会报错，只会得到一屏 U+FFFD + 可打印垃圾，模型会误判
    // 「自己没有视觉能力」而不是「用错了工具」。这里返回**工具错误**（不是成功带警告），
    // 建议按形态分流（图片走条件句，PDF / ZIP / 未知各有可执行的下一步），不写死改道工具名。
    const decoded = decodeTextBuffer(buf);
    if (decoded.kind === 'binary') {
      const probe = sniffBinary(buf);
      // 原因码 → 用户可读的判据说明（BOM 已排除，故 NUL 只在无 BOM 时才成立）
      const why =
        decoded.reason === 'nul-byte'
          ? '无 BOM 且含 NUL 字节'
          : decoded.reason === 'invalid-utf16'
            ? 'UTF-16 编码损坏'
            : '不是有效的 UTF-8 文本';
      throw toolError(
        'read_file 目标是二进制文件',
        `${relativePath}：这是 ${probe.label}，不是文本文件（${why}；按文本读只会得到乱码）。`,
        binaryReadSuggestions(probe, relativePath),
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    // 返回净化（去控制字符/ANSI，**不做字符数截断**——按行分段的 token 预算在下方收口）
    return this.sliceFileByLineBudget(stripControlChars(decoded.text), relativePath, offset, limit);
  }

  /**
   * 失败即给证据：read_file 目标不存在（ENOENT）时，返回其**同级目录实际条目**的紧凑清单，
   * 让模型自查真实文件名（优于单纯拒绝；配合失败硬闸在首次失败就给路，比硬拦更止妖）。
   * 父目录不可读 / 无可见条目 → 返回空串（不掩盖原始错误）。条目经 shouldIgnore 过滤，join 拼接。
   */
  private async siblingDirHint(filePath: string): Promise<string> {
    try {
      const parent = dirname(filePath);
      const names = await readdir(parent);
      const visible = names.filter((n) => !this.shouldIgnore(n)).sort();
      if (visible.length === 0) return '';
      const sample = visible.slice(0, 20);
      const tail = visible.length > sample.length ? `…（共 ${visible.length} 项）` : '';
      return `\n[同级目录内容，供比对] ${sample.join('、')}${tail}`;
    } catch {
      // 父目录不可读/权限问题时放弃证据（不把次要失败盖过原始 ENOENT）
      return '';
    }
  }

  /**
   * 按行分段 + token 预算切片（read_file 返回形态的**单一收口**）
   *
   * 算法：
   *   1. 解析 `offset`（1-based 起始行）/ `limit`（行数上限）；offset 超出末尾 → 如实告知；
   *   2. 期望区间 = offset .. min(offset+limit−1, 总行数)；
   *   3. 若**不需要**截断（读到末尾且预算够）→ 返回原文，**不追加脚注**（零噪音）；
   *   4. 否则先为脚注预留 token，再**二分**出最大可容纳行数（token 随行数单调增 → 二分成立）；
   *   5. 脚注如实告知「已显示第 X–Y 行（共 M 行）」与续读 `offset=Y+1`。
   *
   * 退化情形（病态长行：单行本身就超预算）→ 该行按估算比反推字符数截断，并明示已截断。
   *
   * **不变量**：任何返回路径的 token 数都 ≤ `SINGLE_TOOL_RESULT_MAX_TOKENS −
   * TOOL_RESULT_WRAP_OVERHEAD_TOKENS`（**含脚注**）—— 即 wrapped 入上下文后仍 ≤ 单条上限，
   * 从而**结构性不触发**入口关落盘（否则 LLM 每次读文件只看得到路径）。脚注预留用最坏位数
   * （endLine = 总行数）估算，故实际脚注必不超预留。
   *
   * @param content 已净化的文件全文
   * @param displayPath 用于文案的相对路径（越界/退化提示可读）
   * @param offset LLM 传入的起始行号字符串（可选）
   * @param limit LLM 传入的行数上限字符串（可选）
   */
  private sliceFileByLineBudget(
    content: string,
    displayPath: string,
    offset?: string,
    limit?: string,
  ): string {
    // 预算扣除包裹开销：使 wrapped 后仍 ≤ 单条上限（见 TOOL_RESULT_WRAP_OVERHEAD_TOKENS 注释）
    const budget =
      LOOP_CONSTANTS.SINGLE_TOOL_RESULT_MAX_TOKENS -
      LOOP_CONSTANTS.TOOL_RESULT_WRAP_OVERHEAD_TOKENS;
    const lines = content.split('\n');
    const total = lines.length;

    const start = positiveInt(offset) ?? 1;
    if (start > total) {
      // 提示性返回（非文件正文）：前缀是 loop 台账写侧的识别锚（READ_FILE_NOTICE_PREFIX SSOT），
      // 改文案格式必须保持该前缀，否则提示会被当正文记进覆盖度台账（假拦复发）
      return `${READ_FILE_NOTICE_PREFIX}${displayPath} 共 ${total} 行；offset=${start} 已超出文件末尾，无可显示内容。`;
    }

    const limitNum = positiveInt(limit);
    const wantedEnd = limitNum === undefined ? total : Math.min(start + limitNum - 1, total);

    // 是否需要截断（= 是否需要脚注）：用户 limit 截短了，或整个尾段本身超预算
    const tailTokens = estimateTokensText(lines.slice(start - 1).join('\n'));
    const needFooter = wantedEnd < total || tailTokens > budget;
    if (!needFooter) {
      return lines.slice(start - 1).join('\n');
    }

    // 脚注预留：按最坏位数（endLine 取总行数）估算，实际脚注必不超此预留
    const reserve = estimateTokensText(`\n${formatSegmentationFooter(start, total, total)}`);
    const bodyBudget = budget - reserve;

    // 二分最大可容纳行数 k ∈ [0, wantedEnd − start + 1]
    const maxK = wantedEnd - start + 1;
    let lo = 0;
    let hi = maxK;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const tokens = estimateTokensText(lines.slice(start - 1, start - 1 + mid).join('\n'));
      if (tokens <= bodyBudget) lo = mid;
      else hi = mid - 1;
    }
    const endLine = start + lo - 1;

    if (lo === 0) {
      // 退化：单行即超预算 → 按估算比反推字符数，明示已截断
      const marker = '[该行超过单次读取预算，已截断] ';
      const fillBudget = Math.max(1, bodyBudget - estimateTokensText(marker));
      return (
        `${marker}${clampCharsToTokenBudget(lines[start - 1]!, fillBudget)}\n` +
        formatSegmentationFooter(start, start, total)
      );
    }

    // 二分下界保证 body 不超 bodyBudget；脚注按 ceil 可加性不超 reserve
    return `${lines.slice(start - 1, endLine).join('\n')}\n${formatSegmentationFooter(start, endLine, total)}`;
  }

  /**
   * 读取项目脚本文件原始内容（供 run_code script_path 模式执行）
   *
   * 与 readFile 的区别：不截断不净化——脚本代码要原样交给执行器，截断会破坏语法。
   * 仅做路径白名单校验 + 长度上限（SCRIPT_READ_MAX_LEN，防超大脚本滥用）。
   *
   * @param relativePath 相对项目根的文件路径
   * @param label 调用面标识（默认 `run_code script_path`）。错误文案要说清"是哪个工具的
   *   脚本"——裁决面（run_project_script 也复用本函数读正文做内容裁决）与执行面可能不同，
   *   写死 run_code 会让项目脚本报出"run_code 脚本文件过长"（说谎）。
   * @returns 脚本文件原始内容
   */
  async readScriptFile(
    relativePath: string,
    label: string = 'run_code script_path',
  ): Promise<string> {
    if (!relativePath) {
      throw toolError(
        `${label} 参数缺失`,
        'LLM 未传 script_path',
        ['script_path 不能为空'],
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    const absolutePath = this.resolveSafePath(relativePath);
    // 审计的 tool 名 = 调用面：run_project_script 复用本函数读正文做裁决时，写死 'run_code'
    // 会把项目脚本的路径审计记到 run_code 头上（归属说谎）⇒ 传 label。
    this.guardPathOrThrow(absolutePath, label);

    // 读前预检：目标是目录时给出可执行指引（脚本语义是文件）
    // tool 名传 label（调用面）：路径审计要能看出这次读是谁发起的，写死 'run_code'
    // 会让 run_project_script 的裁决读记到 run_code 头上（审计归属说谎）。
    await this.assertFileNotDir(absolutePath, relativePath, label, '传入脚本文件路径');

    try {
      const content = await readFile(absolutePath, 'utf-8');
      if (content.length > SCRIPT_READ_MAX_LEN) {
        throw toolError(
          `${label} 脚本文件过长`,
          `脚本超过 ${SCRIPT_READ_MAX_LEN} 字符上限`,
          ['精简脚本或拆分为多个文件'],
          undefined,
          ToolErrorCode.ARGUMENT_ERROR,
        );
      }
      return content;
    } catch (err) {
      if (err instanceof MemoraError) throw err;
      const e = toError(err);
      if (isNodeErrorCode(err, 'ENOENT')) {
        throw toolError(
          `${label} 脚本文件不存在`,
          `${absolutePath}：文件不存在`,
          ['确认 script_path 正确', '先 write_file 创建脚本再执行'],
          e,
          ToolErrorCode.FILE_NOT_FOUND,
        );
      }
      throw toolError(
        `${label} 读取脚本失败`,
        `${absolutePath}：${e.message}`,
        ['确认文件可读'],
        e,
        ToolErrorCode.UNKNOWN,
      );
    }
  }

  /**
   * 删除项目文件（供 delete_file 工具）
   *
   * 安全策略：路径白名单校验 + 用户确认（guest 模式 / confirmWrites）。
   * 仅支持删除文件，不支持删除目录（防误删）。
   *
   * 与 readScriptFile 同属「临时脚本」闭环（write_file 写 → run_code 执行 → delete_file 清理，
   * 对齐主流 AI IDE 一次性数据处理不留痕的行为约定）。
   *
   * @param relativePath 相对项目根的文件路径
   * @returns 删除结果描述
   */
  async deleteFile(relativePath: string): Promise<string> {
    if (!relativePath) {
      throw toolError(
        'delete_file 工具调用缺少 path 参数',
        'LLM 未传 path',
        ['检查 personality.md 是否明确了 delete_file 用法'],
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    const absolutePath = this.resolveSafePath(relativePath);
    this.guardPathOrThrow(absolutePath, 'delete_file');
    // 禁止改写根判据（泛型）：与 write_file 共用同一判据函数，只把动作语义传成 'delete'
    // （错误码位 / 文案 / 审计动作名不同）。命中即拒绝、零删除。
    // 现状（2026-11-05 · 6.0.0）：装配期配置键已移除，判据保留——消费者可运行期经
    // `agent.security.setNoOverwriteRoots(paths)` 启用；未启用时本判据为空转（零行为）。
    // 与 write_file 同形包装成 toolError：securityError 本身无 errorCode，直接抛会给 LLM
    // 一个「不可分类」错误（重试判断落空）；这里统一成 PERMISSION_DENIED（不可重试）。
    try {
      this.security.assertNotOverwrite(absolutePath, 'delete_file', 'builtin', 'delete');
    } catch (err) {
      const e = toError(err);
      throw toolError(
        '目标已存在，禁止删除',
        e.message,
        NO_OVERWRITE_HINTS.delete,
        e,
        ToolErrorCode.PERMISSION_DENIED,
      );
    }

    try {
      // 删前预检：目标是目录时拒绝（防误删）
      const stats = await stat(absolutePath);
      if (stats.isDirectory()) {
        throw toolError(
          'delete_file 目标是目录',
          `${relativePath}：这是目录，delete_file 仅支持删除文件`,
          ['改用专门的删除目录工具（若存在）或手动删除'],
          undefined,
          ToolErrorCode.ARGUMENT_ERROR,
        );
      }
    } catch (err) {
      // stat 失败（如 ENOENT）视为"已删除"，返回成功（幂等性）；判定收口 isNodeErrorCode
      if (err instanceof MemoraError) throw err;
      if (isNodeErrorCode(err, 'ENOENT')) {
        return `✅ 文件不存在（已删除）：${absolutePath}`;
      }
      const e = toError(err);
      throw toolError(
        'delete_file 预检失败',
        `${absolutePath}：${e.message}`,
        ['确认路径正确'],
        e,
        ToolErrorCode.UNKNOWN,
      );
    }

    // 删除确认：owner 模式默认自动批准，guest 模式 / confirmWrites 需用户确认
    const needConfirm = this.security.permission === 'guest' || this.security.confirmWrites;
    if (needConfirm) {
      const description = `删除文件：${basename(absolutePath)}`;
      const confirmed = await this.security.requestWriteConfirmation(
        absolutePath,
        'delete_file',
        description,
      );
      if (!confirmed) {
        throw toolError(
          '用户拒绝删除',
          `用户取消了 delete_file 操作：${absolutePath}`,
          ['如需删除，请重新发起请求并确认'],
          undefined,
          ToolErrorCode.WRITE_REJECTED,
        );
      }
    }

    try {
      await unlink(absolutePath);
      return `✅ 已删除：${absolutePath}`;
    } catch (err) {
      const e = toError(err);
      throw toolError(
        'delete_file 删除失败',
        `${absolutePath}：${e.message}`,
        ['确认文件未被占用', '确认有删除权限'],
        e,
        ToolErrorCode.PERMISSION_DENIED,
      );
    }
  }

  /**
   * 写入文件（支持 overwrite / append / insert / replace，模式清单 SSOT = builtinTools.WRITE_FILE_MODES，
   * 新增模式时本清单与 docs/memora-api-reference.md 的 write_file 行须同步复核）
   *
   * 安全策略：
   *   - 路径必须在白名单内
   *   - 写入前需用户确认（WriteExtensions.onBeforeWrite 或 SecurityGuard.requestWriteConfirmation）
   *   - 自动创建不存在的父目录
   *
   * 参数形态前提（位置参数，当前 6 个）：再加 mode 专属参数时须一并评估改收 options 对象，
   * 且四个内置文件工具（read_file / list_dir / search_memories）同批收，不单点特化本工具。
   *
   * @param relativePath 相对项目根的文件路径
   * @param content 要写入的内容
   * @param extensions 写入扩展（可选，用于 diff 确认等）
   * @param mode 写入模式（合法值集 = WriteFileMode 类型，派生自 WRITE_FILE_MODES），默认取 DEFAULT_WRITE_FILE_MODE
   * @param insertLine insert 模式下的目标行号（从 1 开始），省略则插入到末尾
   * @param oldString replace 模式下的被替换文本（须在旧内容中唯一出现）
   */
  async writeFile(
    relativePath: string,
    content: string,
    extensions?: WriteExtensions,
    mode: string = DEFAULT_WRITE_FILE_MODE,
    insertLine?: string,
    oldString?: string,
  ): Promise<string> {
    if (!relativePath) {
      throw toolError(
        'write_file 工具调用缺少 path 参数',
        'LLM 未传 path',
        ['检查 personality.md 是否明确了 write_file 用法'],
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }
    if (typeof content !== 'string') {
      throw toolError(
        'write_file 工具调用缺少 content 参数',
        'LLM 未传 content',
        ['确认 content 是字符串'],
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    // 校验 mode 参数合法性（模式清单单一真理源：builtinTools.WRITE_FILE_MODES，
    // 经 isWriteFileMode 守卫窄化后，后续 mode 即 WriteFileMode 类型）
    if (!isWriteFileMode(mode)) {
      throw toolError(
        'write_file 参数错误',
        `mode 必须是 ${WRITE_FILE_MODES.map((m) => m.name).join('/')} 之一，收到：${mode}`,
        ['检查 LLM 输出的 mode 参数'],
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    // insert 模式必须提供 insert_line
    if (mode === 'insert' && !insertLine) {
      throw toolError(
        'write_file 参数错误',
        'insert 模式必须提供 insert_line 参数',
        ['insert_line 指定插入位置的行号（从 1 开始）'],
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    // replace 模式必须提供非空 old_string（空串会被 indexOf 视为处处匹配，无意义）
    if (mode === 'replace' && !oldString) {
      throw toolError(
        'write_file 参数错误',
        'replace 模式必须提供非空 old_string 参数',
        ['old_string 是待替换的原文片段（须唯一匹配）', '要写入的新内容放在 content'],
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    const absolutePath = this.resolveSafePath(relativePath);
    this.guardPathOrThrow(absolutePath, 'write_file');
    // 禁止覆盖根判据（泛型）：write_file 的确认档是 idempotent-key，owner 默认不弹窗，
    // 故设本判据。现状（2026-11-05 · 6.0.0）：装配期配置键已移除、判据保留，
    // 消费者运行期经 `agent.security.setNoOverwriteRoots(paths)` 启用；判据真源在 SecurityGuard，
    // 工具不硬编码路径。
    try {
      this.security.assertNotOverwrite(absolutePath, 'write_file');
    } catch (err) {
      const e = toError(err);
      throw toolError(
        '目标已存在，禁止覆盖',
        e.message,
        NO_OVERWRITE_HINTS.overwrite,
        e,
        ToolErrorCode.PERMISSION_DENIED,
      );
    }

    // 保留名守卫：任务表是内核工具数据（task_table_write/update 管理），不落盘为 markdown 文件。
    // 若放行，LLM 会在同一会话内反复 write_file 写 .memora/task-table.md（成功先例 few-shot 强化 →
    // 下轮沿用），绕过 PlanItem 通道导致顶部任务板不渲染/视角切换失效；软指令压不过先例，
    // 必须确定性拦截——命中即失败，错误样本进会话历史成为「此路不通」负面先例，
    // 引导 LLM 改走 task_table_write 单通道。
    if (isReservedTaskTableFile(absolutePath)) {
      throw toolError(
        '保留文件名：任务表必须用 task_table_write/task_table_update 管理',
        `write_file 不允许写入 ${basename(absolutePath)}（任务表是内核工具数据，不落盘为文件）`,
        ['使用 task_table_write 创建/更新任务表', '使用 task_table_update 标记任务项状态'],
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    // 读取文件旧内容（如果存在）
    let beforeContent: string | null = null;
    try {
      await access(absolutePath, constants.F_OK);
      beforeContent = await readFile(absolutePath, 'utf-8');
    } catch {
      // 文件不存在 → 新文件，beforeContent 保持 null
    }

    // 根据 mode 计算最终写入内容
    const finalContent = this.computeWriteContent(
      mode,
      content,
      beforeContent,
      insertLine,
      oldString,
    );

    // 写入确认：优先使用 WriteExtensions.onBeforeWrite（diff 确认），
    // 否则回退到 SecurityGuard.requestWriteConfirmation（安全确认）
    if (extensions?.onBeforeWrite) {
      let ok: boolean;
      try {
        ok = await extensions.onBeforeWrite(relativePath, beforeContent, finalContent);
      } catch (err) {
        const e = toError(err);
        throw toolError(
          '写入确认失败',
          `写入确认回调异常：${e.message}`,
          ['重试写入操作', '检查扩展实现是否有 bug'],
          e,
          ToolErrorCode.UNKNOWN,
        );
      }
      if (!ok) {
        throw toolError(
          '用户拒绝写入',
          `用户取消了 write_file 操作：${absolutePath}`,
          ['如需写入，请重新发起请求并确认'],
          undefined,
          ToolErrorCode.WRITE_REJECTED,
        );
      }
    } else {
      // 回退到原有安全确认流程
      const description = `写入 ${finalContent.length} 字符到 ${basename(absolutePath)}（模式：${mode}）`;
      let confirmed: boolean;
      try {
        confirmed = await this.security.requestWriteConfirmation(
          absolutePath,
          'write_file',
          description,
          // 透传 diff 内容，供宿主 UI 在确认弹窗中展示变更预览
          { beforeContent, afterContent: finalContent },
        );
      } catch (err) {
        const e = toError(err);
        throw toolError(
          '写入确认失败',
          `安全确认异常：${e.message}`,
          ['重试写入操作'],
          e,
          ToolErrorCode.UNKNOWN,
        );
      }
      if (!confirmed) {
        throw toolError(
          '用户拒绝写入',
          `用户取消了 write_file 操作：${absolutePath}`,
          ['如需写入，请重新发起请求并确认'],
          undefined,
          ToolErrorCode.WRITE_REJECTED,
        );
      }
    }

    // 自动创建父目录（mkdir recursive）
    const parentDir = dirname(absolutePath);
    try {
      await mkdir(parentDir, { recursive: true });
    } catch (err) {
      const e = toError(err);
      throw toolError(
        '创建目录失败',
        `无法创建父目录 ${parentDir}：${e.message}`,
        ['确认父目录路径可写', '检查磁盘权限'],
        e,
        ToolErrorCode.PERMISSION_DENIED,
      );
    }

    try {
      await writeFile(absolutePath, finalContent, 'utf-8');
      // 返回结果包含写入模式、行数变化等信息
      const newLines = finalContent.split('\n').length;
      const oldLines = beforeContent !== null ? beforeContent.split('\n').length : 0;
      const modeLabel =
        mode === 'overwrite'
          ? '覆盖'
          : mode === 'append'
            ? '追加'
            : mode === 'insert'
              ? `插入到第${insertLine}行`
              : mode === 'replace'
                ? '精确替换'
                : mode; // 未知模式（校验已挡）：如实回显原值，不伪装成某个已知模式
      return (
        `✅ 已写入（${modeLabel}）：${absolutePath}（${finalContent.length} 字符，${newLines} 行）` +
        (beforeContent !== null ? ` [旧文件: ${oldLines} 行]` : ' [新文件]')
      );
    } catch (err) {
      const e = toError(err);
      throw toolError(
        '文件写入失败',
        `${absolutePath}：${e.message}`,
        ['确认父目录可写', '确认磁盘空间充足'],
        e,
        ToolErrorCode.PERMISSION_DENIED,
      );
    }
  }

  /**
   * 根据写入模式计算最终文件内容
   *
   * @param mode 写入模式
   * @param content LLM 提供的写入内容
   * @param beforeContent 文件旧内容（null 表示新文件）
   * @param insertLine insert 模式下的行号
   * @param oldString replace 模式下的被替换文本（须唯一匹配）
   * @returns 最终要写入文件的完整内容
   */
  private computeWriteContent(
    mode: WriteFileMode,
    content: string,
    beforeContent: string | null,
    insertLine: string | undefined,
    oldString: string | undefined,
  ): string {
    switch (mode) {
      case 'overwrite':
        // 全量覆盖：直接使用 content
        return content;

      case 'append':
        // 追加模式：旧内容 + 新内容
        if (beforeContent === null) {
          // 新文件等同于 overwrite
          return content;
        }
        return beforeContent + content;

      case 'insert': {
        // 插入模式：在指定行号前插入
        if (beforeContent === null) {
          // 新文件等同于 overwrite
          return content;
        }
        const lineNum = Number.parseInt(insertLine ?? '1', 10);
        if (Number.isNaN(lineNum) || lineNum < 1) {
          throw toolError(
            'write_file 参数错误',
            `insert_line 必须是正整数，收到：${insertLine}`,
            ['insert_line 从 1 开始计数'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        const lines = beforeContent.split('\n');
        // 行号超出范围时追加到末尾
        const insertIdx = Math.min(lineNum - 1, lines.length);
        lines.splice(insertIdx, 0, content);
        return lines.join('\n');
      }

      case 'replace': {
        // 精确串替换：old_string 须在旧内容中唯一出现，否则拒绝歧义改写
        // （改错地方毁代码 > 让 LLM 多补一段上下文重试；不做 replace_all，与 toolResultCache 同哲学）
        if (beforeContent === null) {
          throw toolError(
            '文件不存在，无法精确替换',
            'replace 模式要求目标文件已存在',
            ['新建文件请用 mode=overwrite'],
            undefined,
            ToolErrorCode.FILE_NOT_FOUND,
          );
        }
        // oldString 非空由 writeFile 前置校验；此处 ?? '' 仅为类型收窄
        const needle = oldString ?? '';
        const firstIdx = beforeContent.indexOf(needle);
        if (firstIdx === -1) {
          throw toolError(
            'replace 未匹配到 old_string',
            'old_string 在目标文件中不存在，本次未做任何改动',
            [
              '先用 read_file 读取文件，确认 old_string 与原文完全一致（含缩进/换行）',
              '若目标位置不存在，改用 overwrite / append / insert',
            ],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        // 出现第二次即歧义 → 拒绝，要求扩大上下文
        const secondIdx = beforeContent.indexOf(needle, firstIdx + needle.length);
        if (secondIdx !== -1) {
          throw toolError(
            'replace 匹配到多处 old_string',
            'old_string 在文件中出现多次，拒绝歧义替换',
            ['扩大 old_string 上下文，使其在文件中唯一'],
            undefined,
            ToolErrorCode.ARGUMENT_ERROR,
          );
        }
        return (
          beforeContent.slice(0, firstIdx) + content + beforeContent.slice(firstIdx + needle.length)
        );
      }

      default: {
        // 编译期穷尽守卫：本 switch 覆盖 WRITE_FILE_MODES 全部成员时 mode 窄化为 never；
        // 若新增模式漏加分支，下一行赋值即编译红——比运行时兜底更早暴露「表与 switch 脱节」
        const exhaustiveNever: never = mode;
        void exhaustiveNever;
        // 运行时兜底（防绕过类型层的调用路径）：响亮失败，不静默按 overwrite 落盘（静默回落 = 假阴性）
        throw toolError(
          'write_file 内部错误：未实现的写入模式',
          `mode=${mode} 在 computeWriteContent 中无分支`,
          ['检查 WRITE_FILE_MODES 与 computeWriteContent 是否同步'],
          undefined,
          ToolErrorCode.ARGUMENT_ERROR,
        );
      }
    }
  }

  /**
   * 列出目录内容
   *
   * 安全策略：
   *   - 路径必须在白名单内
   *   - 递归深度 ≤ 3（maxDepth 入参强校验）
   *   - 自动忽略：.git / node_modules / .memora / dist / coverage / .next
   */
  async listDir(relativePath: string, recursiveStr: string, maxDepthStr: string): Promise<string> {
    const absolutePath = this.resolveSafePath(relativePath);
    this.guardPathOrThrow(absolutePath, 'list_dir');

    const recursive = recursiveStr === 'true' || recursiveStr === '1';
    let maxDepth = Number.parseInt(maxDepthStr, 10);
    if (Number.isNaN(maxDepth) || maxDepth < 1) {
      maxDepth = 2;
    }
    if (maxDepth > 3) {
      maxDepth = 3;
    }

    let stats;
    try {
      stats = await stat(absolutePath);
    } catch (err) {
      // stat 调用失败：区分 ENOENT（不存在）和其他 IO 错误
      if (isNodeErrorCode(err, 'ENOENT')) {
        const e = toError(err);
        throw toolError(
          'list_dir 路径不存在',
          `${absolutePath}：目录不存在`,
          ['确认路径存在', '使用 list_dir(".") 列出项目根'],
          e,
          ToolErrorCode.DIR_NOT_FOUND,
        );
      }
      // 其他 IO 错误（如权限问题），包装为统一的 TOOL_ERROR
      const e = toError(err);
      throw toolError(
        'list_dir 访问失败',
        `${absolutePath}：${e.message}`,
        ['确认目录权限', '尝试其他路径'],
        e,
        ToolErrorCode.UNKNOWN,
      );
    }

    // stat 成功，检查是否为目录
    if (!stats.isDirectory()) {
      throw toolError(
        'list_dir 路径不是目录',
        `${absolutePath} 是文件，不是目录`,
        ['path 参数必须指向目录'],
        undefined,
        ToolErrorCode.DIR_NOT_FOUND,
      );
    }

    const entries: string[] = [];
    await this.walkDir(absolutePath, absolutePath, entries, 0, maxDepth, recursive);

    if (entries.length === 0) {
      return `（目录为空或所有条目都被忽略）${absolutePath}`;
    }
    // 返回净化：目录树同为工具结果，做长度上限（避免超大目录整段进上下文）
    return sanitizeExternalText(
      `目录 ${absolutePath} 共有 ${entries.length} 个条目：\n${entries.map((e) => `  ${e}`).join('\n')}`,
      DIR_LIST_MAX_LEN,
    );
  }

  /**
   * 递归遍历目录（深度受限 + 忽略特定目录）
   */
  private async walkDir(
    root: string,
    current: string,
    out: string[],
    depth: number,
    maxDepth: number,
    recursive: boolean,
  ): Promise<void> {
    if (depth > maxDepth) return;

    let names: string[];
    try {
      names = await readdir(current);
    } catch (err) {
      logger.debug({ err, dir: current }, 'readdir 失败，跳过');
      return;
    }

    names.sort();

    for (const name of names) {
      // 忽略名单不在本行复写：真源 = IGNORED_DIR_NAMES（`shouldIgnore` 查它）
      if (this.shouldIgnore(name)) continue;

      const childAbs = join(current, name);
      const childRel = relative(root, childAbs);

      try {
        const linkStat = await lstat(childAbs);
        if (linkStat.isSymbolicLink()) {
          // 不跟随链接：否则可经项目内别名列出外部目录，或绕过 node_modules 等忽略名。
          out.push(`🔗 ${childRel}`);
          continue;
        }
        const childStat = linkStat;
        if (childStat.isDirectory()) {
          out.push(`📁 ${childRel}/`);
          // 递归条件：未达到 maxDepth（depth+1 < maxDepth）
          // maxDepth=1 → 0+1<1=false 不递归；maxDepth=2 → 0+1<2=true 递归 1 层
          if (recursive && depth + 1 < maxDepth) {
            await this.walkDir(root, childAbs, out, depth + 1, maxDepth, recursive);
          }
        } else {
          out.push(`📄 ${childRel}`);
        }
      } catch (err) {
        // 跳过无法访问的条目（符号链接断开、权限不足等）
        out.push(`❓ ${childRel}（无法访问：${toError(err).message}）`);
      }
    }
  }

  /**
   * 判断目录/文件名是否应被忽略
   */
  private shouldIgnore(name: string): boolean {
    return BuiltinToolHandlers.IGNORED_DIR_NAMES.includes(name);
  }

  /**
   * 在记忆索引中搜索
   *
   * @param query 搜索关键词
   * @param limitStr 返回数量上限（缺省 / 非法 → `AGENT_CONSTANTS.DEFAULT_RECALL_LIMIT`，超 50 钳制；
   *   **默认值只在此处定义**，分发层不注入缺省值——两处各写一个数就是第二真理源）
   * @param modeStr 搜索模式："match"（任一命中，默认）或 "near"（全部命中）
   * @param toolCallId 本次 tool_call 唯一 ID（可选 · 宿主配对通道，MEM-EVENT-2）：原样透传进
   *   memoryRecalled 载荷，供宿主把命中明细挂回对应工具折叠块。缺省 = 载荷不带该字段，
   *   宿主回退轮次级兜底落位（测试/直调均可省略，不新造默认值）。
   */
  async searchMemories(
    query: string,
    limitStr: string | undefined,
    modeStr: string,
    toolCallId?: string,
  ): Promise<string> {
    if (!query) {
      throw toolError(
        'search_memories 工具调用缺少 query 参数',
        'LLM 未传 query',
        ['query 不能为空'],
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    // limit 解析统一收口 parseLimit（非法→默认值，超上限钳制到 50）
    const limit = parseLimit(limitStr, AGENT_CONSTANTS.DEFAULT_RECALL_LIMIT, 50);

    // 工具召回与装配期内容互斥（§5.1）：排除「正文或摘要已在眼前」的轮次 round-summary
    // （正文已在眼前，避免重复返回）。由装配期注入的 exclusionRoundIdsProvider 提供
    // （= loop.getExclusionRoundIds() 精确集合）；缺省不注入则不过滤（测试/独立调用可直接触发）。
    const excludedRoundIds: ReadonlySet<string> = this.exclusionRoundIdsProvider
      ? this.exclusionRoundIdsProvider()
      : new Set<string>();

    // memory-tool-recall-design §3.3：注入 MemoryInspector 后走纯关键词搜索（searchByKeyword
    // = 纯关键词 + superseded 过滤 + accessedAt/溯源揭示），否则回退旧关键词 memoryIndex.search。
    // 包进带超时的函数：底部 search_memories 是有用户感知的读工具，语义 embed 是远程调用，
    // 响应性护栏 MEMORY_SEARCH_TIMEOUT_MS（5s）超时降级为提示，不挂死工具调用（见 constants.ts）。
    const hits: AgentSearchHit[] = await this.withMemorySearchTimeout(async () =>
      this.memoryInspector
        ? await this.memoryInspector.searchByKeyword(query, limit, excludedRoundIds)
        : this.memoryIndex
            .search(query, limit)
            .map((m) => ({
              id: m.id,
              name: m.name,
              source: m.source,
              contentPreview: m.content,
              // 溯源 roundId 用于互斥过滤（与 searchByKeyword 排除口径一致）
              roundId: m.roundId,
            }))
            .filter((h) => !(h.roundId && excludedRoundIds.has(h.roundId))),
    );

    // near 模式（"must all keywords" 严格过滤）：不论后端（searchByKeyword 或 memoryIndex）
    // 一律在候选结果上做「所有关键词都命中」后置过滤，保证 mode 参数语义恒生效。
    if (modeStr === 'near' && hits.length > 0) {
      const keywords = segmentLower(query);
      if (keywords.length > 1) {
        const filtered = hits.filter((m) => {
          const text = `${m.contentPreview} ${m.name}`.toLowerCase();
          return keywords.every((kw) => text.includes(kw));
        });
        hits.length = 0;
        hits.push(...filtered);
      }
    }

    if (hits.length === 0) {
      return `（未找到匹配 "${query}" 的记忆${modeStr === 'near' ? '（near 模式：所有关键词必须命中）' : ''}）`;
    }

    // 命中即 touch（§3.4/§3.3「命中 touch」行）：fire-and-forget 刷新 accessedAt（backgroundTask + touchScores）。
    // 只 touch 不加权（§5.2 定案）：accessedAt 是「使用轨迹」唯一事实源，touchScores 走 storage.touchMany（缺省回退逐条 storage.touch）
    // 刷新访问时间、不写任何重要度字段——命中 = 被 LLM 想起，仅用于排序，不做记忆强化加权。查询低频，无自反馈（自动注入退役后根除正反馈）。
    this.touchHits(hits);

    // memoryRecalled 事件（§2.4「保留改语义」定案；4.1.0 MEM-EVENT-1 载荷扩展）：LLM 查询记忆
    // 命中 N 条 → 宿主感知提示 + 命中明细（id/name/source/contentPreview，宿主 S3-1 可展开行渲染 /
    // S3-3 反馈寻址）。contentPreview 5.0.0 起携带（宿主命中行按用户心智显示内容）。
    // 唯一发射位：此处是全库唯一 emit。明细取自现成搜索结果（零新增查询）；条数上限由
    // parseLimit 钳制（50）单点保证，此处全量映射不截断（不另立截断常量）。
    this.onMemoryRecalled?.({
      count: hits.length,
      query,
      hits: hits.map((h) => ({
        id: h.id,
        name: h.name,
        source: h.source,
        contentPreview: h.contentPreview,
      })),
      // 条件展开而非 `toolCallId` 恒在：缺省时载荷不出现该键（老内核载荷形态零变化，
      // 消费方按「键存在」分流配对/兜底两条路径，不靠 undefined 嗅探）。
      ...(toolCallId ? { toolCallId } : {}),
    });

    const lines = hits.map((m, i) => {
      const preview = truncate(m.contentPreview ?? '', 80);
      const access = m.accessedAt ? ` accessedAt=${m.accessedAt}` : '';
      // 结构化溯源（§3.3「返回」行）：round-summary 命中项显式附 sessionId/roundId，LLM 零解析直用 trace_summary
      const trace = m.sessionId
        ? ` trace(${m.sessionId}${m.roundId ? `, round=${m.roundId}` : ''})`
        : '';
      // 命中项仅保留 accessedAt/trace
      return `${i + 1}. [${m.source}:${m.name}] (${access}${trace})\n   ${preview.replace(/\n/g, ' ')}`;
    });
    return `搜索 "${query}" 找到 ${hits.length} 条（${modeStr} 模式）：\n${lines.join('\n')}`;
  }

  /**
   * 命中即 touch：fire-and-forget 刷新命中记忆的 accessedAt（不涉及任何重要度字段）。
   *
   * 收敛到 keywordsTouch.ts 的单一真理源 touchScores（§5.2 只 touch 不加权，优先批量 storage.touchMany，
   * 缺省回退逐条 storage.touch）——不为工具命中另造写分路径。实例级调度器保证 fire-and-forget 不阻塞搜索返回，
   * 且统一并发限流（同一 Agent 实例 5 槽）；失败兜底记日志即可（touch 是排序副作用，非主线流程）。
   * 调度器未注入（测试/独立调用）→ 静默跳过 touch，不另造无主 Promise。
   *
   * @param hits 搜索命中项（取其 id 定位，实际写入交由 touchScores 收敛）
   */
  private touchHits(hits: readonly AgentSearchHit[]): void {
    if (hits.length === 0) return;
    this.backgroundTasks?.schedule('search_memories.touch', () =>
      touchScores(
        this.memoryIndex,
        hits.map((h) => h.id),
      ),
    );
  }

  /**
   * `search_memories` 响应性护栏包装：给整次记忆搜索设上限。
   *
   * 背景：搜索服务为网络调用时超时远长于本地上限，这里收窄为 MEMORY_SEARCH_TIMEOUT_MS（5s）——
   * 超时降级为「搜索超时」提示（空结果语义），而非挂死工具或抛错中断对话。
   *
   * @param run 返回记忆搜索结果的函数（同步或异步）
   * @returns 搜索完成后返回全量命中；超时则返回空数组（降级提示由调用方近零命中分支承担）
   */
  private async withMemorySearchTimeout(
    run: () => Promise<AgentSearchHit[]>,
  ): Promise<AgentSearchHit[]> {
    const timeout = new Promise<AgentSearchHit[]>((_, reject) => {
      const id = setTimeout(() => {
        clearTimeout(id);
        reject(new Error('记忆搜索超时'));
      }, LOOP_CONSTANTS.MEMORY_SEARCH_TIMEOUT_MS);
      // 让定时器不阻塞 Node 事件循环退出（测试/关停场景无悬挂定时器）
      if (typeof (id as { unref?: () => void }).unref === 'function') id.unref();
    });

    try {
      return await Promise.race([run(), timeout]);
    } catch (err) {
      // 超时降级：记日志 + 返回空（近零命中分支已有「未找到匹配」文案兜底，不重复造文案）
      logger.warn({ err: toError(err).message }, 'search_memories 搜索超时，已降级为空结果');
      return [];
    }
  }

  /**
   * 追溯轮次摘要的原始对话内容
   *
   * 从记忆索引中查找 `source='round-summary'` 的记忆，
   * 根据 sessionId 和 roundId 过滤。
   * 返回格式化后的摘要列表，包含摘要内容、类型和溯源信息。
   *
   * @param sessionId 会话标识（格式：YYYY-MM-DD-sessionName）
   * @param roundId 轮次 ID（可选，不传则返回最近 N 条摘要）
   * @param limitStr 返回结果数量上限（默认 "5"，最大 "20"）
   */
  async traceSummary(sessionId: string, roundId?: string, limitStr?: string): Promise<string> {
    if (!sessionId) {
      throw toolError(
        'trace_summary 工具调用缺少 sessionId 参数',
        'LLM 未传 sessionId',
        ['sessionId 不能为空'],
        undefined,
        ToolErrorCode.ARGUMENT_ERROR,
      );
    }

    // limit 解析统一收口 parseLimit（非法→默认 5，超上限钳制到 20）
    const limit = parseLimit(limitStr, 5, 20);

    // 获取所有 round-summary 类型的记忆
    const allSummaries = this.memoryIndex.getBySource(SOURCE_LABELS.ROUND_SUMMARY);

    // 按 sessionId 过滤
    // 会话级前缀与写侧同源（roundSummarySessionPrefix，memory/types）：标签变更无需同步两处
    const sessionPrefix = roundSummarySessionPrefix(sessionId);
    const matched = allSummaries.filter((m) => m.id.startsWith(sessionPrefix));

    if (roundId) {
      // 精确匹配轮次
      const exact = matched.find((m) => m.id === `${sessionPrefix}${roundId}`);
      if (!exact) {
        return `（未找到会话 "${sessionId}" 中轮次 "${roundId}" 的摘要）`;
      }
      // 溯源真实化：优先返回该轮次的原始对话
      // 仅当宿主注入了 sessionStore 且能定位到对应轮次消息时返回原始对话，
      // 否则回退为摘要文本（保证工具始终可用、不因缺注入而报错）。
      const raw = this.loadRawRoundMessages(sessionId, roundId);
      if (raw) {
        // 关键约束：原始对话文本注入前必须过 sanitizeExternalText，去控制字符 + 长度上限。
        // 与 toolExecutor 主路径净化一致，防止用户历史中的控制字符/隐藏指令直通 LLM 上下文。
        const lines = raw.messages
          .map((m) => `[${m.role}] ${sanitizeExternalText(m.content, TRACE_MESSAGE_CHAR_LIMIT)}`)
          .join('\n');
        const truncNote = raw.truncated ? '\n（对话已截断，仍有更多消息）' : '';
        return `会话：${sessionId} | 轮次：${roundId} 原始对话：\n${lines}${truncNote}`;
      }
      const summaryType = exact.summaryType ?? 'general';
      const modifiedInfo = exact.isModified ? '（已手动修改）' : '';
      // 溯源失败降级：按本次查找结果渲染（原始对话已删），不依赖字段标记
      return `会话：${sessionId} | 轮次：${roundId} | 类型：${summaryType}${modifiedInfo}\n摘要：${exact.content}\n（原始对话已删除，仅剩摘要）\n`;
    }

    // 未指定 roundId，返回最近 N 条（按 createdAt 降序）
    if (matched.length === 0) {
      return `（会话 "${sessionId}" 暂无轮次摘要）`;
    }

    matched.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const top = matched.slice(0, limit);

    const lines = top.map((m, i) => {
      const roundIdFromMeta = m.roundId ?? 'unknown';
      const summaryType = m.summaryType ?? 'general';
      const preview = truncate(m.content, 120);
      return `${i + 1}. [${summaryType}] 轮次 ${roundIdFromMeta}\n   ${preview.replace(/\n/g, ' ')}`;
    });

    return `会话 "${sessionId}" 的轮次摘要（最近 ${top.length} 条）：\n${lines.join('\n')}`;
  }

  /**
   * 溯源指定轮次的原始对话消息
   *
   * 通过 sessionStore.loadMessages 定位该会话，按 SessionMessage.roundId 过滤出本轮消息。
   * 规模控制：最多 5 条消息，超过则截断并标记 isTruncated。
   *
   * @param sessionId 会话标识（格式：YYYY-MM-DD-sessionName）
   * @param roundId 轮次 ID
   * @returns 原始消息列表（≤5 条）+ 是否截断；会话存储不可用或未命中该轮次时返回 null
   */
  private loadRawRoundMessages(
    sessionId: string,
    roundId: string,
  ): { messages: Array<{ role: string; content: string }>; truncated: boolean } | null {
    if (!this.sessionStore) return null;
    // 解析 date（前 10 位 YYYY-MM-DD）与 session（去掉 "YYYY-MM-DD-" 前缀）
    // 用内核 splitSessionId（SSOT 契约，防 session 名含连字符时切错）
    const parsed = splitSessionId(sessionId);
    if (!parsed.session) return null;
    try {
      const all = this.sessionStore.loadMessages(parsed.date, parsed.session);
      const roundMsgs = all.filter((m) => m.roundId === roundId);
      if (roundMsgs.length === 0) return null;
      const truncated = roundMsgs.length > TRACE_MESSAGE_LIMIT;
      return {
        messages: roundMsgs.slice(0, TRACE_MESSAGE_LIMIT),
        truncated,
      };
    } catch (err) {
      // 会话存储异常时降级（不阻断工具），由调用方回退摘要文本
      logger.warn({ err, sessionId, roundId }, 'trace_summary 读取原始对话失败，降级为摘要');
      return null;
    }
  }

  /**
   * list_sessions：列出历史会话**路标**（会话级摘要），供 LLM 粗定位后再用 trace_summary 下钻。
   *
   * 会话级摘要是「路标」而非记忆——存于 SessionMeta（summary/keyTopics），不进记忆召回池
   * （会话级路标不进记忆库）。本工具是「粗定位 → 细取证」闭环的第一环：
   * 返回最近 N 个会话的路标，LLM 据此挑目标，再用 trace_summary(sessionId) 取该会话轮次摘要。
   *
   * 路标滞后说明：会话级摘要在**会话切走/分叉离场/暂停超时**时由 SessionArchiver 归档生成，
   * 故当前会话（尚未离场）的摘要可能落后于最新对话。
   * 本工具按 updatedAt 降序返回，历史会话路标准确；当前会话以实际上下文为准，不依赖路标。
   *
   * @param limitStr 返回条数上限（默认 "10"，最大 "30"）
   * @returns 格式化的会话路标列表；无会话存储 / 无会话时返回说明文本（不抛错）
   */
  async listSessions(limitStr?: string): Promise<string> {
    // limit 解析统一收口 parseLimit（非法→默认 10，超上限钳制到 30）
    const limit = parseLimit(limitStr, LIST_SESSIONS_DEFAULT, LIST_SESSIONS_MAX);

    // 未注入会话存储：降级为说明文本（与 trace_summary 的降级哲学一致，不阻塞对话）
    if (!this.sessionStore) return '（未配置会话存储，无法列出历史会话）';

    let ids: string[];
    try {
      ids = this.sessionStore.listSessions();
    } catch (err) {
      logger.warn({ err }, 'list_sessions 列举会话失败，降级为空结果');
      return '（读取历史会话失败，请稍后重试）';
    }
    if (ids.length === 0) return '（暂无历史会话）';

    const metas: SessionMeta[] = [];
    for (const id of ids) {
      try {
        const meta = this.sessionStore.getSessionMeta(id);
        if (meta) metas.push(meta);
      } catch (err) {
        // 单个会话 meta 损坏不影响整体列举（降级优先，跳过该条）
        logger.warn({ err, sessionId: id }, 'list_sessions 读取会话元数据失败，跳过该条');
      }
    }
    // 按最近活跃降序（历史会话列表的直觉顺序）
    metas.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    const shown = metas.slice(0, limit);
    if (shown.length === 0) return '（暂无历史会话）';

    const lines = shown.map((m, i) => {
      const name = getSessionDisplayName(m) || m.sessionId;
      // 路标文本由 LLM 生成自用户内容 → 过 sanitize 防注入，并限长
      const summary = m.summary
        ? `\n   ${sanitizeExternalText(m.summary, LIST_SESSIONS_SUMMARY_CHARS)}`
        : '';
      const topics =
        m.keyTopics && m.keyTopics.length > 0
          ? `\n   主题：${sanitizeExternalText(m.keyTopics.join(' / '), LIST_SESSIONS_SUMMARY_CHARS)}`
          : '';
      return `${i + 1}. ${m.sessionId} · ${sanitizeExternalText(name, 100)}${topics}${summary}`;
    });

    const moreNote =
      metas.length > shown.length
        ? `\n（共 ${metas.length} 个会话，仅显示最近 ${shown.length} 个；需要更多请调大 limit）`
        : '';
    return (
      `历史会话路标（按最近活跃降序，共 ${metas.length} 个）：\n${lines.join('\n')}${moreNote}\n\n` +
      '如需查看某个会话的问答摘要，用 trace_summary 并传入该会话的 sessionId（不传 roundId 即返回该会话最近若干轮）。'
    );
  }
}

/**
 * 拼装 run_team_meeting 的多角色 system prompt（纯函数，可单测）
 *
 * 把各角色 persona 全文按「组长置前、组员随后」顺序拼接，并在头部声明任务——
 * 让模型以各角色设定与专业视角独立评估议题，最后以组长视角汇总。
 * 组长在 prompt 中显式标注为「组长」，承担唯一汇总视角。
 *
 * @param roles 参与会议的角色（name + persona 全文；已过滤未装载的空 persona）
 * @param leaderName 组长的角色包名（唯一汇总视角）
 * @param topic 要评估的议题
 * @returns 完成拼装的多角色 system prompt
 */
function buildTeamMeetingPrompt(
  roles: ReadonlyArray<{ name: string; persona: string }>,
  leaderName: string,
  topic: string,
): string {
  const roleLines = roles
    .map((r, i) => {
      const tag = r.name === leaderName ? `角色${i + 1}（组长）` : `角色${i + 1}（组员）`;
      return `── ${tag}名称：${r.name} ──\n${r.persona}`;
    })
    .join('\n\n');
  return (
    `请以以下各角色的设定与专业视角，分别独立评估议题「${topic}」，给出各自的立场与理由` +
    `（每个视角一段），最后以组长「${leaderName}」视角做简短汇总。\n\n${roleLines}`
  );
}

/**
 * run_team_meeting 执行实现（工具内嵌 LLM 调用，一次 chat() 完成）
 *
 * 串联既有原语实现「评估/评审型小组会议」：解析组名 → 取各角色 persona 全文 → 拼多角色
 * system prompt → 单次 provider.chat() → 返回评审文本。依赖经参数注入（不持有全局状态），
 * 由装配层在后续注入时把 rolePackManager 与 provider 收敛进闭包。
 *
 * 边界（探索方案 §5.3 实证）：
 * - 只覆盖评估/评审型（各视角独立观点 + 组长汇总），不覆盖你来我往的讨论型会议；
 * - 角色数隐式受组解析截断约束（组长 1 + 组员 ≤ 4），persona 全文 token 成本高。
 *
 * @param params 依赖注入 + 工具入参（resolveTeam/buildPersona/provider 由装配层提供）
 * @returns 多角色评估文本（已净化 + 长度上限）
 * @throws 参数缺失 / 组不存在 / 组角色未装载 → MemoraError
 */
export async function runTeamMeetingAssessment(params: {
  /** 组解析：按组名返回队长 + 组员名单（null = 组不存在） */
  resolveTeam: (group: string) => { leader: string; members: readonly string[] } | null;
  /** 角色 persona 取全文（如 rolePackManager.buildSystemPrompt(name)） */
  buildPersona: (name: string) => string;
  /** 前台 LLM provider（评审为 turn 内工具，走主通道） */
  provider: LlmProvider;
  /** 组名（= 组长角色包名） */
  group: string;
  /** 要评估的议题 */
  topic: string;
}): Promise<string> {
  const { group, topic } = params;
  if (!group || !group.trim()) {
    throw toolError(
      'run_team_meeting 缺少 group 参数',
      '未传组名（组名 = 组长角色包名）',
      ['传组名，如 run_team_meeting("设计组", "议题")'],
      undefined,
      ToolErrorCode.ARGUMENT_ERROR,
    );
  }
  if (!topic || !topic.trim()) {
    throw toolError(
      'run_team_meeting 缺少 topic 参数',
      '未传要评估的议题',
      ['传一句议题，越具体越好'],
      undefined,
      ToolErrorCode.ARGUMENT_ERROR,
    );
  }

  // 组解析：组名 = 组长角色包名；未命中即组不存在
  const team = params.resolveTeam(group);
  if (!team) {
    throw toolError(
      'run_team_meeting 组不存在',
      `未找到组长为「${group}」的组`,
      ['确认组名与组长角色包名一致', '确认该组已在组名单中配置'],
      undefined,
      ToolErrorCode.ARGUMENT_ERROR,
    );
  }

  // 取各角色 persona 全文；未装载（buildPersona 返回空）的角色跳过，保证拼入的都有效
  const roles = [team.leader, ...team.members]
    .map((name) => ({ name, persona: params.buildPersona(name) }))
    .filter((r) => r.persona.length > 0);
  if (roles.length === 0) {
    throw toolError(
      'run_team_meeting 组角色未装载',
      `组「${group}」的成员角色包均未装载，无法开会`,
      ['确认组长与组员角色包已装载'],
      undefined,
      ToolErrorCode.ARGUMENT_ERROR,
    );
  }

  // 一次 chat() 完成多角色评估 + 组长汇总（拼装见 buildTeamMeetingPrompt）
  const systemPrompt = buildTeamMeetingPrompt(roles, team.leader, topic);
  const messages: Message[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: '请按上述要求给出各角色观点与组长汇总的正式评估。' },
  ];
  let response = '';
  for await (const chunk of params.provider.chat(messages)) {
    if (chunk.content) response += chunk.content;
  }
  if (!response.trim()) return '（会议未产生输出）';
  return sanitizeExternalText(response, MEETING_RESULT_MAX_LEN);
}

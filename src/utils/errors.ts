/**
 * 统一错误类型——把"系统 Error + 英文 stack"包装成"分类清晰 + 中文友好 + 有下一步建议"。
 * 展示：标题（一眼看出问题）+ 详情（排查用）+ 建议（怎么修复）。
 *
 * **渲染归属消费者**（7.0.0）：本类只承载结构化字段（title / detail / suggestions / category），
 * 不提供 `format()`——各宿主按自己的界面语言与排版拼接文案，内核不硬编码展示标签。
 *
 * **形态**：错误类只有 `MemoraError` 一个（承载 title/detail/suggestions/category）；
 * 分类不靠子类，靠 `category` 字段 —— 工厂函数按分类建实例：
 * `configError` / `networkError` / `llmError` / `toolError` / `securityError`，
 * 另有统一文案模板 `chatBusyError`（对话繁忙，内部走 configError）。
 * ⚠️ 旧注释曾写「4 大类 ConfigError/NetworkError/…」——**本文件不存在这些 PascalCase 类名**
 * （既非类也非工厂名），且实为 **6 个 category 值**：`security` 由 securityError 产出、
 * 在 security/pathGuard 的多处校验出口抛出；`unknown` 为兜底值（当前无工厂产出，供直接构造保留）。
 * 勿按旧注释去改分类集合。
 *
 * ⚠️ 与 `LlmErrorCategory`（'connection'|'timeout'|'unknown'）**不是同一个联合**：
 * 后者是**流式 error chunk** 的分类，唯一定义在 `src/agent/types.ts`（宿主
 * `shared/protocol.ts` 的 error 变体以同值内联字面量复刻，改值须两处同步）；本文件只管 MemoraError。
 */

type ErrorCategory = 'config' | 'network' | 'llm' | 'tool' | 'security' | 'unknown';

/**
 * 工具错误码——供 AgentLoop 的 Reflection（自修正）判断是否可重试：
 * retryable 表示 LLM 调整参数后可重试；non-retryable 重试无意义。
 */
export const ToolErrorCode = {
  /** 路径不在白名单内（不可重试） */
  PATH_NOT_ALLOWED: 'PATH_NOT_ALLOWED',
  /** 文件不存在（可重试） */
  FILE_NOT_FOUND: 'FILE_NOT_FOUND',
  /** 权限不足（不可重试） */
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  /** 参数错误（可重试） */
  ARGUMENT_ERROR: 'ARGUMENT_ERROR',
  /** 用户拒绝写入（不可重试） */
  WRITE_REJECTED: 'WRITE_REJECTED',
  /** 目录不存在（可重试） */
  DIR_NOT_FOUND: 'DIR_NOT_FOUND',
  /**
   * 给定**标识**在目标集合中不存在（可重试）。
   *
   * 边界（与上一行的 `*_NOT_FOUND` 不可互替，混用即第二套判据）：
   * · 本码 = **集合查找**失败——技能池（`read_skill`）/ 技能资源清单（`read_resource`）/
   *   技能脚本清单（`run_skill_script`）/ 后台任务注册表（`kill_command`）里查不到该名字或 id，
   *   判定发生在池数据结构上，未做任何文件系统 stat（`resolveSkillScriptTarget` 只按池数据
   *   拼路径，不判存在性）。
   * · `FILE_NOT_FOUND` / `DIR_NOT_FOUND` = **路径**经 `resolveSafePath` 白名单解析后
   *   在文件系统层面不存在。
   *
   * 为何可重试：模型的动作不是原样重试，而是「先用 `list_skills` / `list_resources`
   * 重查真名，或换目标」——与 `ARGUMENT_ERROR`（参数格式不合法，换值即可）不同轴。
   */
  NOT_FOUND: 'NOT_FOUND',
  /** 未知工具（不可重试） */
  UNKNOWN_TOOL: 'UNKNOWN_TOOL',
  /** 自定义工具执行失败（可重试） */
  CUSTOM_TOOL_FAILED: 'CUSTOM_TOOL_FAILED',
  /**
   * 能力未装配 / 未注入回调（**不可重试**）。
   *
   * 语义 = 「这个工具当前根本没有实现方」，而非「执行了一次没成功」——
   * 重试无意义（缺的是宿主装配，不是运气），故刻意不进 `RETRYABLE_ERROR_CODES`；
   * 让 LLM 换手段或报告用户，而不是空转重试烧迭代。
   * 覆盖 toolExecutor 全线 `[ERR:TOOL:NOT_AVAILABLE]` 出口（provider/回调未注入）。
   */
  NOT_AVAILABLE: 'NOT_AVAILABLE',
  /** 通用错误（不可重试） */
  UNKNOWN: 'UNKNOWN',
} as const;

export type ToolErrorCodeValue = (typeof ToolErrorCode)[keyof typeof ToolErrorCode];

/** 可重试错误码集合 */
const RETRYABLE_ERROR_CODES = new Set<ToolErrorCodeValue>([
  ToolErrorCode.FILE_NOT_FOUND,
  ToolErrorCode.ARGUMENT_ERROR,
  ToolErrorCode.DIR_NOT_FOUND,
  // 集合查找失败：模型可先列举（list_skills / list_resources）再换标识，属可自纠
  ToolErrorCode.NOT_FOUND,
  ToolErrorCode.CUSTOM_TOOL_FAILED,
]);

export function isRetryableErrorCode(code: ToolErrorCodeValue): boolean {
  return RETRYABLE_ERROR_CODES.has(code);
}

interface FriendlyErrorOptions {
  title: string;
  detail?: string;
  suggestions: string[];
  category: ErrorCategory;
  errorCode?: ToolErrorCodeValue;
  cause?: Error;
}

export class MemoraError extends Error {
  readonly title: string;
  readonly detail: string | undefined;
  readonly suggestions: readonly string[];
  readonly category: ErrorCategory;
  readonly errorCode: ToolErrorCodeValue | undefined;
  readonly cause: Error | undefined;

  constructor(opts: FriendlyErrorOptions) {
    super(opts.title);
    this.name = 'MemoraError';
    this.title = opts.title;
    this.detail = opts.detail;
    this.suggestions = Object.freeze(opts.suggestions);
    this.category = opts.category;
    this.errorCode = opts.errorCode;
    this.cause = opts.cause;
  }
}

/** 工厂：配置错误 */
export function configError(
  title: string,
  detail: string | undefined,
  suggestions: string[],
  cause?: Error,
): MemoraError {
  return new MemoraError({ title, detail, suggestions, category: 'config', cause });
}

/** 工厂：对话繁忙错误——chat() 进行中拒绝其他需独占 Agent 的操作，统一模板用此工厂 */
export function chatBusyError(action: string): MemoraError {
  return configError('对话繁忙', `上一轮对话尚未完成，请等待其结束后再${action}`, [
    '等待当前对话完成后重试',
  ]);
}

/**
 * 工厂：会话漂移错误——turn 进行中当前会话被替换（E2 防御判据）
 *
 * 触发点 = turn 内的身份写入点（持久化用户消息 / 创建检查点 / 清理任务表）。
 * 当前无已知生产触发路径（宿主切会话走 SessionManager 的 busy 闸）；本错误只在
 * 「绕过闸直接改 MessageHistory.currentSession」时出现，用于把隐含前提显式化。
 */
export function sessionDriftError(
  writePoint: string,
  expected: string,
  actual: string,
): MemoraError {
  return configError(
    '会话漂移',
    `对话进行中当前会话被替换（${writePoint}）：预期 ${expected}，实际 ${actual}`,
    ['不要在对话进行中切换会话', '等待本轮回答结束后再切换'],
  );
}

/** 工厂：网络错误 */
export function networkError(
  title: string,
  detail: string | undefined,
  suggestions: string[],
  cause?: Error,
): MemoraError {
  return new MemoraError({ title, detail, suggestions, category: 'network', cause });
}

/** 工厂：LLM 错误 */
export function llmError(
  title: string,
  detail: string | undefined,
  suggestions: string[],
  cause?: Error,
): MemoraError {
  return new MemoraError({ title, detail, suggestions, category: 'llm', cause });
}

/** 工厂：工具错误 */
export function toolError(
  title: string,
  detail: string | undefined,
  suggestions: string[],
  cause?: Error,
  errorCode?: ToolErrorCodeValue,
): MemoraError {
  return new MemoraError({ title, detail, suggestions, category: 'tool', cause, errorCode });
}

/** 工厂：安全错误（路径越界、黑名单命中、权限不足等） */
export function securityError(
  title: string,
  detail: string | undefined,
  suggestions: string[],
  cause?: Error,
): MemoraError {
  return new MemoraError({ title, detail, suggestions, category: 'security', cause });
}

/** 判断是否为 AbortError（用户主动取消或超时中断）——统一基于 err.name === 'AbortError'，
 *  兼容原生 DOMException / 普通 Error 子类 / toError() 规范化后对象。 */
export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/**
 * 中止错误是否由外部 signal 引起（真机 fetch/SSE 取消的统一判据）：
 * - 标准 AbortError 且 signal 已中止；
 * - 自定义 signal.reason（shutdown / timeout 等 DOMException）被 fetch 流读取原样抛出时，
 *   `err.name` 等于 `signal.reason.name`（或就是同一个 reason 对象）。
 *
 * 仅看 `isAbortError` 会把 HostShutdownError / TimeoutError 误分类成「失败」而非「中断」，
 * 真机退出实测走的是 reader.read() 拒绝时抛 signal.reason 的路径（DSK-253）。
 */
export function isSignalAbortError(err: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted !== true) return false;
  if (isAbortError(err)) return true;
  const reason: unknown = signal.reason;
  if (reason === undefined) return false;
  if (err === reason) return true;
  if (typeof err !== 'object' || err === null) return false;
  if (typeof reason !== 'object' || reason === null) return false;
  const errName = (err as { name?: unknown }).name;
  const reasonName = (reason as { name?: unknown }).name;
  return typeof errName === 'string' && errName === reasonName;
}

/** 判断 AbortSignal 是否为「超时中断」（chat 锁超时 / LLM 无响应超时统一以 TimeoutError reason 标识）。
 *  与用户取消（abort() 无 reason / AbortError reason）区分——锁超时中断不能谎报成用户取消。 */
export function isTimeoutAbortSignal(signal: AbortSignal | undefined): boolean {
  return (
    signal?.aborted === true &&
    signal.reason instanceof DOMException &&
    signal.reason.name === 'TimeoutError'
  );
}

/**
 * 判断**抛出的错误**是否为「超时」（非 abort 路径的载体）。
 *
 * 与 `isTimeoutAbortSignal` 是**同一语义的两种载体**（同判 `name === 'TimeoutError'`）：
 * 前者看 `signal.reason`（signal 被 abort 的路径），本函数看**被抛出的错误对象**——
 * 典型场景 = `openaiCompatible.parseSseStream` 的 SSE 停摆看门狗（`Promise.race` 竞速闸
 * reject `DOMException('…','TimeoutError')`），它不经过 abort signal，故被归类为「失败」
 * 而非「中断」，最终由 `consumeExecutionStream` 的通用 catch 收口。
 *
 * **用途（否则宿主文案不可达）**：把超时归入 `error.category = 'timeout'`，让宿主
 * `chatPanel` 的 `friendlyByCategory.timeout`（「对话处理超时，请稍后重试」）真正生效；
 * 缺该分类时宿主只能回退**原始技术文案**（DOMException message），用户读到的是侦探材料。
 *
 * 注：`toError()` 对 Error 实例原样返回（实测 `DOMException instanceof Error === true`），
 * 故经 `llmCaller` 的 `toError(err)` 再 rethrow 后 `name` 不丢，本判据在链路末端依然成立。
 */
export function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && err.name === 'TimeoutError';
}

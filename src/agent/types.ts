/**
 * Agent 流式输出事件类型
 *
 * 核心库向上层 emit 结构化事件，让宿主区分思考/输出/调用工具等阶段——
 * error 事件替代裸 throw，让宿主优雅展示错误并清理 UI（避免未处理 rejection 静默卡死）。
 */

/** 工具调用元素契约（OpenAI 协议结构）——单一真源，供 ChatMessage.toolCalls 引用 */
import type { ToolCall } from '@/llm/types.js';
import type { DelegateTaskStatus } from '@/agent/toolExecutor.js';
import type { ProjectRoot } from '@/utils/projectRoots.js';

/** thinking 事件的阶段标识 */
export type ThinkingPhase = 'assembling' | 'processing' | 'archiving' | 'llm_calling';

/** turn 归属标记：chunk 携带所在 turn roundId（SSOT：过程事件归属由内核唯一提供，
 *  宿主据此把 ProcessEvent 落盘到正确的 Round，不再依赖「roundIds 末尾」推断当前轮） */
export type RoundTagged = { roundId?: string };

/**
 * delegate_task 派发回执（AgentChunk / ProcessEvent 的可选数据面）
 *
 * 存在的理由：`tool_result` 在 chunk 边界原本只剩 `{ok, summary, blocked}`——四态终态被压成
 * 布尔、结论被截到 100 字、执行耗时也没留下，宿主只能显示 `Succeeded / Failed`。
 *
 * `summary` 与 `excerpt` **同源不同粒度**：两者都取自子会话结果文本（首行 `[SUBAGENT:*]`
 * 之后的正文），`summary` 仍是 loop 通用路径的 100 字截断（牵动全部工具，不改），
 * `excerpt` 是 delegate 专用的 800 字结论摘录。**不得当成两份可各自维护的真相**。
 */
export interface DelegateTaskReceipt {
  /** 子会话终态（复用已有 DelegateTaskStatus 枚举；宿主按它渲染四态徽标） */
  terminal: DelegateTaskStatus;
  /**
   * 结论摘录（已去掉首行 `[SUBAGENT:*]` 与紧随其后的中文括号说明；硬上限 800 字）。
   * 截断处**不补省略号**——是否被截断由 `excerptTruncated` 明确告知，宿主不再按长度猜。
   */
  excerpt: string;
  /**
   * 摘录是否因超过 `DELEGATE_EXCERPT_MAX_CHARS` 被截断。
   *
   * **唯一产地**：`extractDelegateExcerpt`（截断判定与截断动作在同一处）。新记录不再依赖长度；
   * 宿主只对字段缺失的历史数据保留一个**刻意冻结**的 800，该值不跟随本上限改动。
   * 声明为可选而不是必填：本字段之前落盘的老轮次没有它——那些记录永远补不回来。
   * 宿主按 `=== true` 判定；`undefined` 走历史轮次兼容（按长度反推，常驻、不随内核升级删除）。
   */
  excerptTruncated?: boolean;
  /** 子会话执行耗时（毫秒） */
  durationMs: number;
}

export type AgentChunk = (
  | {
      type: 'thinking';
      phase: ThinkingPhase;
    }
  | {
      type: 'text';
      content: string;
      /**
       * 文本阶段标识：'self_review' 为自审查应答（机制层区分，供宿主分段渲染——
       * 自审查输出与最终回答分离展示，不再混入同一消息流）；缺省/'answer' 为正常交付。
       * 仅标识不改变内容语义，历史落库仍按整轮拼接。
       */
      stage?: TextChunkStage;
      /**
       * 撞「最大迭代 / 步数预算」收尾标记（唯一产出点 = loop.emitMaxIterationsReached）。
       *
       * 为什么挂在 text 上而不是新开 chunk 类型：语义就是「这段文本是撞线收尾文案」，
       * 消费面（子会话终态判定）只需一个布尔标志，不需要宿主新增分支去处理未知 chunk。
       * 判据**必须**读本标志，不许匹配文案——文案可被宿主 `messages.maxIterationsReached` 覆盖。
       */
      limitReached?: boolean;
    }
  /**
   * 工具调用开始（Runtime 确定执行、参数已完成）。stepIndex = 所属 step 的轮内序号（与 thought
   * 同构，loop 单点打标）；tool_result **不重复盖章**——经 toolCallId 归属本条（事实单点，防双写）。
   */
  | {
      type: 'tool_start';
      toolCallId: string;
      name: string;
      args?: string;
      stepIndex?: number;
      /**
       * 该工具的改盘写能力（内核唯一派生点 `resolveWriteCapability` 解析后上报，与写序闸同一判据）
       *
       * 宿主消费（文件改动追踪据此决定是否采写前快照 / 是否走脚本类快照 diff），
       * 同时供「批次语义」之外的观测面判读。缺省 = 该工具**显式声明**不改盘（读工具 / 内核数据工具）；
       * 未声明的工具由内核 fail-closed 归 `'opaque'` 后照常上报，不会以缺省形态出现。
       * 自定义工具（宿主 `registerTool` 注册）的声明同样上报——宿主不再维护静态名集副本。
       */
      diskWrite?: 'path' | 'opaque';
    }
  | {
      type: 'tool_result';
      toolCallId: string;
      name: string;
      ok: boolean;
      summary?: string;
      /**
       * 主动挡下标记（B4 口径）：工具被**我们**拦下未实际执行——loop 护栏（搜索上限等）、
       * 执行层闸门（宿主审批拒绝 / 只读拒绝 / 幂等跳过）、旁路拒绝均归此。
       * ok=false + blocked=true：区别于「执行失败」，UI 显示「已拦截」，不计成功数亦不计失败数；
       * LLM 收到的是拒绝文案而非真实结果。
       */
      blocked?: boolean;
      /**
       * delegate_task 专用派发回执（其它工具不产；历史轮无此字段 = 宿主诚实降级为两态展示）。
       * `ok` 语义不变（非 completed 一律不记 ok），四态只走本字段。
       */
      delegate?: DelegateTaskReceipt;
    }
  /**
   * 模型思考内容流：LLM 的 reasoning_content 增量片段。
   * 仅供宿主折叠展示，**不进正文/记忆**（CoT 防护）；落盘走 ProcessEvent（roundStore.ts
   * `type: 'thought'` 成员），重启重放可见。瞬态流：中断不补发。命名用 thought，与多模型
   * 路由任务类型 `TaskType='reasoning'`、ProcessEvent 既有相位 `type:'thinking'` 语义分离。
   * stepIndex = 本条思考所属 step（一次 LLM 调用 + 可选工具执行）的轮内序号，由 loop 打标
   * （withStepIndex 单点），随内容落盘供「一个 step 一个思考折叠块」分桶；缺省 = 无归属。
   */
  | { type: 'thought'; content: string; stepIndex?: number }
  /**
   * 工具意图预告：LLM 流式生成 tool_call 参数期间（name 一成形即触发），
   * 工具**尚未执行**。与 tool_start 的区别：start 表示 Runtime 确定要执行（参数已完成）；
   * pending 让宿主提前渲染「准备中」工具行，消除大参数工具（如 write_file 全量写入）
   * 数十秒参数生成段的 UI 真空。瞬态展示轨：**不落 ProcessEvent、不进正文/记忆**，
   * 中断或收尾后由折叠区重建自然消失。非流式 name 缺失时 toolCallId 可为空串。
   */
  | { type: 'tool_pending'; toolCallId?: string; name: string }
  /**
   * 过程叙述：LLM 在工具迭代前产出的行动叙述文本
   * （如「让我先查看所有文档」「现在逐一读取它们的内容」）。
   * 与 text（回答正文）语义分离：narrate 只供宿主渲染「过程叙述」折叠行，
   * 不进入最终回答正文（consumeExecutionStream 不将其拼入 content）。
   */
  | {
      type: 'narrate';
      content: string;
      /**
       * 回抽：content 中曾逐字流式进正文区的那一段**原文**。
       *
       * 成因：首轮（无工具史）消息级分类前无法预判是否工具轮，为保 TTFT 零损失，文本先实时
       * 流式进正文；收到 toolCalls 后才确认为过程叙述。本字段让消费者先把该段从正文
       * 撤回（内核扣持久化正文 / 宿主移正文渲染），再按叙述渲染 content——首轮与后续轮同构。
       * 契约：该段为「最近追加的正文文本」（后缀），消费者按后缀精确匹配撤回。
       *
       * 仅运行时消费（瞬态）：不落 ProcessEvent、不持久化；重放的一致由 Round.assistantMessage
       * 已在持久化侧扣除该段保证（consumer = Agent.consumeExecutionStream）。
       */
      withdrawn?: string;
    }
  /**
   * 中断（aborted chunk 的语义分类）
   *
   * stopReason 由内核在产生点按真实触因唯一判定，宿主按语义映射友好文案（与 error.category 同构）：
   * - 'user'：宿主 signal / 插话控制器真 abort（用户主动停止或插话介入）
   * - 'timeout'：chat 锁超时 / LLM 无响应超时中断（signal.reason 为 TimeoutError，区别于用户取消）
   * - 'shutdown'：宿主退出收场（应用退出 / 服务关闭中止在途轮；signal.reason 由
   *   `createHostShutdownAbortReason()` 构造，区别于用户停止，DSK-253）
   * - 'interrupted'：崩溃打捞（**产生点在宿主**：重启收场残留轮时补写，内核自身不产生此值）
   * - 'connection'：预留语义（连接中断已由 error chunk category:'connection' 捕获，不在此重复）
   * 无 stopReason（旧数据/直接构造）时宿主回退 reason 原文，保持兼容。
   */
  | { type: 'aborted'; reason: string; stopReason?: AbortStopReason }
  /**
   * 流式错误（error chunk 的分类字段）
   *
   * 类别由内核唯一判定（Signal 未 abort 却抛 AbortError = 'connection' 等），
   * 宿主按 category 映射友好展示文案；无 category（null）时宿主回退原始 message，
   * 保留调试可追溯性。不承载裸前缀（如 `[连接中断]`）——语义分类走结构化字段。
   */
  | { type: 'error'; message: string; category?: LlmErrorCategory }
  | { type: 'retry'; attempt: number; maxRetries: number; delayMs: number; error: string }
  /** 挂起（step 边界暂停 / ask_user 提问挂起共用）。
   *  来源与原因**不由此事件承载**——唯一真源是 SessionStateMachine 的 pendingPause：
   *  提问挂起同样经 assembler 的 onPendingQuestion → requestPause(reason, 'agent') 注册，
   *  与用户暂停同一入口、同一套判据。事件带来源会造出第二个真源（并列即漂移）。 */
  | { type: 'paused' }
  /**
   * 主动提问（ask_user 工具）：LLM 调 ask_user 时 yield，
   * Agent 暂停等用户在提问框回答；用户回答经 answerQuestion 回填后 continueAfterPause 续跑（非 Trigger）。
   */
  | { type: 'question_pending'; questions: AskQuestion[] }
  /**
   * 自审查终审开始信号：注入自审查提示前 emit（单次终审，无轮次参数）
   */
  | { type: 'selfReview' }
  /**
   * 任务项级折叠边界：迭代完成且 active 任务项**推进**时 emit。
   * 宿主据此把后续过程事件（narrate/tool/问答）归到对应任务项分组下渲染；无任务表不产。
   * planItemId 为推进到的新 active 任务项 ID，title 为该任务项标题（供分组 summary 展示）。
   */
  | { type: 'plan_item_boundary'; planItemId?: string; title?: string }
  /**
   * 迭代边界（迭代原子落盘）：**一次 LLM 迭代结束**时无条件 emit。
   *
   * 与 `plan_item_boundary` 的关系（两个信号各归其阵营，术语不撞车）：
   * - `plan_item_boundary` = **任务项推进**（有任务表且 active 任务项变化才产，无任务表静默），职责是
   *   webview 任务项级折叠的**分组依据**；
   * - `step_boundary` = **迭代完成**（与有无任务表、有无工具无关），职责是宿主**增量落盘的时机信号**
   *   （落盘不能只挂在 plan_item_boundary 上——无任务表的长工具循环会零增量落盘，该场景由本信号覆盖）。
   *
   * 顺序契约（定案锚 ADR-034）：`plan_item_boundary` 产于**迭代开始**（它所罩住的思考与工具
   * 之前），本 chunk 产于**迭代尾** → 二者天然保持先后序，保证宿主本轮落盘快照已含该任务项
   * 折叠边界，崩溃重放不错位。若二者同产在迭代尾，每个任务项的首个迭代会掉出折叠块。
   *
   * 瞬态信号：**不落 ProcessEvent**（不是历史内容，只是「此刻该落盘」的触发点），
   * `Round.processEvents` / schema 零改动。
   */
  | { type: 'step_boundary' }
  /**
   * 任务表收尾快照：turn 收尾清空运行时任务表（clearPlanOnTurnEnd）**之前**拍的全量终态。
   * 宿主桥接为 ProcessEvent `plan_snapshot` 落盘（重放恢复任务项完成态的唯一真源）；
   * 中断轮同样经过收尾兜底产出；暂停/ask 挂起轮 pauseMeta guard 保留 plan → 不拍。
   */
  | { type: 'plan_snapshot'; items: { planItemId: string; status: PlanItem['status'] }[] }
  /**
   * 后台任务收尾报告：turn 终态对存活后台进程**脱管**（不杀，跨轮存活）后 emit
   * （定案锚：ADR-036；无存活进程则不产，纯问答常态零块）。
   * 与 `plan_snapshot` 同型（turn 收尾瞬态信号）：宿主上屏收尾条并桥接为 ProcessEvent 落盘
   * （重放可见）；中断硬关闭（generator.return()）路径下 yield 被丢弃不上屏，但 LLM 历史
   * 的 system 消息已由内核写入（脱管报告双通道：chunk 上屏 + system 消息进史，不双写渲染）。
   */
  | { type: 'background_report'; content: string }
  | {
      type: 'done';
      /**
       * 收尾但**不完整**（输出预算截断 / 正文工具意图剔除后为空）。
       * 供子会话终态判据使用：读结构化标志，不许匹配正文文案或猜正文长度。
       */
      incomplete?: boolean;
      /**
       * 收尾但**不可当成交付**：内核兜底文案（空响应重试耗尽）/ 流提前结束时丢弃了半截
       * tool_calls。子会话据此报 failed，不许把内核兜底文案当子模型结论。
       */
      failed?: boolean;
    }
) &
  RoundTagged;

/**
 * 中断语义分类：'user' = 用户主动停止/插话；'timeout' = 锁/无响应超时；
 * 'shutdown' = 宿主退出收场（应用退出 / 服务关闭中止在途轮，DSK-253）；
 * 'interrupted' = 崩溃打捞（**产生点在宿主**，见下）；'connection' 仍为预留语义（当前无产生点）。
 *
 * ⚠️ 跨层契约：
 * - 'interrupted' 的唯一生产者是宿主崩溃打捞（重启收场残留轮时补写，见
 *   `hosts/memora-vscode/src/extension/host/interruptedSalvage.ts`），宿主把它映射成
 *   「异常退出后恢复」。内核若新增流式中断产生点，**必须先分化枚举**——复用本值会让
 *   流式中断被标成崩溃恢复，在事实层编造原因。
 * - 'shutdown' 的唯一判据是 `abortReason.ts` 的 `abortStopReasonOf`（按 signal.reason 的
 *   HostShutdownError 识别），产生点 = 宿主退出收场中止在途轮的 signal；不得与 'user' 混用。
 */
export type AbortStopReason = 'user' | 'timeout' | 'interrupted' | 'connection' | 'shutdown';

/**
 * 流式错误语义分类（error chunk 的 category 字段）—— **具名类型 = 跨层单一真理源**。
 *
 * 两个消费面共用同一份字面量集合，故必须同名同源（各写一份会静默漂移）：
 * 1. 实时：`AgentChunk.error.category`（本文件）→ 宿主映射友好文案；
 * 2. 重放：`ProcessEvent` 的 `error` 变体（`memory/roundStore.ts`）→ 回看历史时呈现失败原因。
 * 与 `AbortStopReason` 的分工：aborted 答「谁让它停的」（signal 触因），error 答「出了什么错」，
 * 两者语义不同、**禁互相承载**（见上方 aborted 的 'connection' 预留说明）。
 *
 * `unknown` 的语义 = 「**非传输类**失败，原因由 `message` 自身承载」（宿主
 * `friendlyErrorMessage` 对 unknown 回退 rawMessage）：空响应、provider 丢弃半截 tool_calls、
 * 降级撤回三类都归这一档。**不得**把它们塞进 `connection` / `timeout` 冒充传输错误——
 * 展示层会据此说出「检查网络 / 稍后重试」这类与事实无关的归因（错误的原因比没有原因更坏）。
 */
export type LlmErrorCategory = 'connection' | 'timeout' | 'unknown';

/**
 * 文本块阶段标识：供宿主区分正常交付与自审查应答，做独立分段展示。
 * - 'answer'：正常回答（缺省值）
 * - 'self_review'：自审查轮应答（满意确认或修订输出）
 */
export type TextChunkStage = 'answer' | 'self_review';

// ─── 宿主可覆盖的 UI 文本 ────────────────────────────────

/**
 * 宿主可覆盖的 UI 消息文本。**默认值不是全英文**——实测以下 5 条默认是中文：
 * `interrupted` / `softLimitWrapup`（常量串）与 `reflectionHint` / `selfReviewPrompt` /
 * `duplicateToolCallWarning`（返回中文的生成函数）；其余键默认英文。
 * 宿主经 `AgentOptions.messages` 覆盖为任意语言（领域无关原则：核心库不耦合特定语言），
 * 未覆盖的键按上述默认值逐字上屏——故默认值即契约，改它等于改消费者的屏幕。
 */
export interface UIMessages {
  /** 对话取消提示（默认 "User cancelled the conversation"） */
  abortedByUser?: string;
  /** 锁超时/LLM 无响应中断提示（默认 "LLM request timed out (no response)"） */
  abortedByTimeout?: string;
  /** 宿主退出收场中止提示（默认 "Host is shutting down"；DSK-253，区别于用户停止） */
  abortedByShutdown?: string;
  /** 达到最大迭代次数提示（默认 "\n\n[Max iterations reached]"） */
  maxIterationsReached?: string;
  /** 流式中断标记（默认 "\n\n[已中断]"）：中断时已生成文本仍写历史，此标记追加到末尾供下轮识别 */
  interrupted?: string;
  /** 上下文窗口截断提示生成函数 */
  contextTruncated?: (skipped: number, kept: number) => string;
  /** 软上限收尾信号（默认内置中文提示）：摘要层达容量上限时注入，让 LLM 收敛产出最终交付 */
  softLimitWrapup?: string;
  /** 最近对话标签（默认 "[Recent conversation]"） */
  recentConversationLabel?: string;
  /** 用户角色标签（默认 "User"） */
  userLabel?: string;
  /** 助手角色标签（默认 "Assistant"） */
  assistantLabel?: string;
  /** Reflection 提示生成函数：工具调用失败且可重试时追加，帮 LLM 聚焦修正 */
  reflectionHint?: (remaining: number) => string;
  /** 自审查提示生成函数：注入后让 LLM 审查自身回复质量（单次终审：一轮即止，无需轮次参数） */
  selfReviewPrompt?: () => string;
  /** 重复工具调用负反馈提示：连续多次相同工具+参数时注入，防止死循环 */
  duplicateToolCallWarning?: (threshold: number) => string;
  /** LLM 空响应兜底提示（无文本无工具调用时使用，默认英文） */
  emptyResponseFallback?: string;
  /**
   * LLM 空响应兜底提示 · 截断型生成函数（默认英文）。
   * 判据：空响应且末次尝试 finishReason='length'（思考/生成吃满输出预算）——与瞬态型
   * （无 finishReason 或非 'length'，中转不回传即降级此口径）分型展示，文案可指导动作。
   * @param attempts 空响应结论前的 chat 尝试总数（1 次首试 + N 次自动重试）——文案口径用
   *   「尝试 N 次」（勿写「重试 N 次」：重试次数 = attempts - 1，写「重试」恒多报 1）
   */
  emptyResponseFallbackTruncated?: (attempts: number) => string;
  /**
   * 收尾不可交付时的失败原因（进入 error 过程事件，供实时提示、重放与托管归因）。
   * 宿主可覆盖为本地语言；未覆盖时使用英文默认值。
   * @param reason empty-response=空响应兜底；dropped-tool-calls=半截工具调用被丢弃；
   * request-failed / stream-interrupted=degrade 降级产物
   * @param detail 降级请求的原始错误，或被丢弃的半截调用数量（字符串形式）
   */
  deliveryFailureNotice?: (reason: DeliveryFailureReason, detail?: string) => string;
}

/**
 * 「本轮不可交付」的失败原因（**字面量唯一真源**）
 *
 * 四值同时被两处消费：① `deliveryFailureNotice` 的文案分型；② 轮上 `delivery_failed`
 * 证据的 `payload.reason`（`memory/roundStore.ts` 以 type-only import 复用本类型并保留
 * `RoundDeliveryFailureReason` 别名导出，不另写字面量）。改动此处即两处同步生效。
 * 不收窄成子集：降级两因（`request-failed` / `stream-interrupted`）与空响应、丢调用同属
 * 「这一轮没交付出去」这一个事实，只是原因不同。
 */
export type DeliveryFailureReason =
  'empty-response' | 'dropped-tool-calls' | 'request-failed' | 'stream-interrupted';

// ─── 归档模式 ───────────────────────────────────────────

/**
 * 归档模式二态：'full'（默认，content 在会话切走/分叉离场/暂停超时时自动归档）/'manual'
 * （全部手动触发，自动触发传 autoTriggered 时被跳过）。
 */
export type ArchiveMode = 'full' | 'manual';

// ─── 不中断工作模型：会话状态机 + 检查点 ─────────────────
// 核心思路：从「一问一答」升级为「开启后常驻、仅暂停不终止」，会话升级为状态机 + 检查点（SessionCheckpoint）
// 检查点为纯内存态快照（不落盘、无序列化/恢复路径）。三态：RUNNING → PAUSED（双向）→ ERROR（独立可见）；
// ERROR → RUNNING 前须 error.recovered===true 且 cause 已解除。
// 输入统一走 chat（无增量事件驱动补全路径）。
// ────────────────────────────────────────────────────────

/** 会话状态（三态状态机） */
export type SessionStatus = 'running' | 'paused' | 'error';

/** 计划中单个任务项，用于任务表进度追踪（task_table 工具读写、暂停检查点随内存携带） */
export interface PlanItem {
  /** 任务项唯一标识 */
  id: string;
  /** 任务项描述 */
  description: string;
  /** 任务项状态 */
  status: 'pending' | 'active' | 'done' | 'blocked';
  /** 执行顺序（从 0 开始） */
  order: number;
  /**
   * 会议用：该任务项的表层装配角色（组长或组员）。仅会议内临时生效，不改 activePack——
   * prepare 期经 RolePackManager.resolveRoundAssemblyRole 范围校验（∈ {组长} ∪ {组员}，越界忽略 + warning）。
   * 缺失/旧检查点走缺省 undefined（非会议）。
   */
  rolePack?: string;
}

/** 一次 LLM 迭代（step）的执行结果，注入时标「非当前指令」防 LLM 误执行 */
export interface PlanItemOutcome {
  /** 关联任务项 ID（可为空 = 自由对话的迭代推进） */
  planItemId?: string;
  /** step 摘要（LLM 单句或截断） */
  summary: string;
  /** 完成时间戳 */
  completedAt: number;
}

/** 暂停来源（唯一真源）：供 PauseMeta 与 SessionStateMachine 共用，防类型级双轨漂移 */
export type PauseSource = 'user' | 'agent' | 'system';

/** 暂停上下文，用于渲染层展示和恢复决策 */
export interface PauseMeta {
  /** 暂停原因 */
  reason: string;
  /** 暂停来源（引用 PauseSource，与 SessionStateMachine 同源） */
  source: PauseSource;
}

/**
 * 工具幂等性级别：
 * - 'idempotent'：写后状态确定、可安全重跑（如 task_table_update），跳过回喂缓存摘要
 * - 'idempotent-key'：依赖业务唯一键实现幂等（写操作，如 write_file / register_work）
 * - 'non-idempotent'：非幂等，需补偿机制兜底；另承担「禁止跳过」语义
 * - 'read-only'：读/查询类，目标态可被外部改动（写工具/时间），永不跳过——跳过回喂
 *   陈旧结果会误导 LLM；重跑无害且无需去重持久化
 */
export type IdempotencyLevel = 'idempotent' | 'idempotent-key' | 'non-idempotent' | 'read-only';

/** 记录已执行的工具调用，以工具名+参数签名唯一标识；恢复时检查 outbox 模式避免重复执行 */
export interface ToolExecutionRecord {
  /** 工具名称 */
  name: string;
  /** 参数签名（JSON 字符串化，用于精确匹配） */
  argsSignature: string;
  /** 执行时间戳 */
  executedAt: number;
  /** 执行结果摘要（前 100 字符） */
  resultSummary: string;
  /** 工具执行是否成功 */
  ok: boolean;
  /** 幂等级别（决定恢复时是否跳过重复执行） */
  idempotent?: IdempotencyLevel;
}

/**
 * 热记忆中的聊天消息，结构对齐 LLM Message（不含时间戳，与 SessionMessage 区分），
 * 仅保留 role + content 用于 LLM 上下文注入。role 从 memory/types.ts 导入（SSOT）。
 */
export interface ChatMessage {
  /** 消息角色 */
  role: MessageRole;
  /** 消息内容 */
  content: string;
  /** 来源名称（与 LLM Message.name 对齐） */
  name?: string;
  /** 工具调用（assistant 消息）——形状真源 llm/types.ToolCall（与 toolRunner 同源，单契约） */
  toolCalls?: Array<ToolCall>;
  /** 工具调用 ID（tool 消息） */
  toolCallId?: string;
}

/**
 * 会话检查点，不中断工作模型的核心状态载体。纯内存态快照（
 * 不落盘、无序列化/恢复路径——中止/断电走「中断轮补全为完整 turn」，运行时暂停同 turn 内存续跑）。
 * 三态：running / paused（主动暂停）/ error（异常，独立可见不自动转 PAUSED，保留 cause 供检查，
 * 恢复前须校验 error.recovered===true 且 cause 已解除）。
 */
export interface SessionCheckpoint {
  /** 会话唯一标识 */
  sessionId: string;
  /** 三态状态（ERROR 独立可见） */
  status: SessionStatus;
  /** 异常原因（仅 status==='error' 时有值，恢复前校验 recovered） */
  error?: {
    /** 异常原因描述 */
    cause: string;
    /** 异常发生时间戳（毫秒） */
    at: number;
    /** 是否已恢复（ERROR→RUNNING 前须为 true） */
    recovered: boolean;
  };
  /** 执行计划任务项列表 */
  plan: PlanItem[];
  /**
   * 工具执行日志（outbox 模式）：超上限时丢弃第一条「非 non-idempotent」记录；
   * non-idempotent 记录不参与丢弃（无补偿管线，见 sessionManager 删后注记）。
   */
  completedToolCalls?: ToolExecutionRecord[];
  /** step 推进日志（LLM 迭代级时间轴；按 planItemId 分组截断，每组上限见 sessionManager.appendPlanItemLog 的 PLAN_ITEM_LOG_PER_ITEM_LIMIT；任务项状态见 plan） */
  planItemLog?: PlanItemOutcome[];
  /** 暂停元数据 */
  pauseMeta?: PauseMeta;
  /** 心跳时间戳（毫秒），防僵尸会话 */
  lastHeartbeat: number;
  /**
   * 暂停起点时间戳（毫秒），与 lastHeartbeat 解耦：lastHeartbeat 承载「检查点写入时间」
   * （任何变更都刷新）；本字段仅由 pause() 在进入 paused 时写，暂停后不被触碰。
   * 暂停超时判定以此为准，否则 touchCheckpoint 会刷新心跳、无限推迟超时判定。
   * 可选：缺失时超时判定回退到 lastHeartbeat。
   */
  pausedAt?: number;
}

/** 状态机显式状态转换方法（pause/resume/triggerError/recover 等）的返回值 */
export interface StatusTransition {
  /** 转换前状态 */
  from: 'running' | 'paused' | 'error';
  /** 转换后状态 */
  to: 'running' | 'paused' | 'error';
  /** 转换原因（如 "用户暂停"） */
  reason: string;
  /** 转换是否被允许 */
  allowed: boolean;
}

/**
 * 结构化主动提问（ask_user 内置工具解析产物）
 *
 * 唯一「提问后暂停」形态：LLM 调 ask_user 工具（question + 可选 options/allowCustom），
 * loop 检出后挂起，用户答案以 tool result 回填（对齐 Claude Code AskUserQuestion 机制）。
 */
export interface AskQuestion {
  /** 溯源槽位（当前恒为 'ask'，为未来扩展保留） */
  slot: string;
  /**
   * 题身份（ADR-043 唯一真源）：发起本题的 `ask_user` 工具调用 id。
   *
   * 由 `parseAskCalls` 在解析调用时按序填入（批内第 i 题 ↔ 第 i 个 toolCallId，
   * 与 `AgentLoop.pendingAsk.toolCallIds` 同序同源）。**宿主不得自造题身份键**——
   * 运行时渲染与内核落盘必须拿到同一个值，去重才能从「时序巧合」升级为「身份保证」。
   * 可选：历史数据与手工构造的提问对象无此字段，消费侧按缺省回退（不因此阻断）。
   */
  askCallId?: string;
  /** 问题文本 */
  question: string;
  /** 候选选项（ask_user 工具 options 参数，宿主渲染可点击选项） */
  options?: string[];
  /** 是否允许用户在选项外自由输入（ask_user 工具 allowCustom 参数，默认 false；无 options 时始终允许） */
  allowCustom?: boolean;
}

// ─── Agent 门面类型 ─────────────────────────────────────

import type { LlmProvider, ImageRef } from '@/llm/provider.js';
import type { IMemoryStorage } from '@/memory/storageInterface.js';
import type { ISessionStore } from '@/memory/sessionStore.js';
import type { IRoundStore } from '@/memory/roundStore.js';
import type { ITracer } from '@/agent/tracer.js';
import type { ProjectContext } from '@/memory/projectManager.js';
import type { MessageRole } from '@/memory/types.js';
import type { IWebSearchProvider } from '@/web-search/types.js';
import type { IFetchProvider } from '@/web-fetch/types.js';
import type { ICodeExecutionProvider } from '@/code-exec/types.js';
import type { IProjectSearchProvider } from '@/project-search/types.js';
import type { ProviderRouter } from '@/llm/types.js';
// 宿主装配级策略覆盖类型（AgentOptions.strategyOverride）：引用角色包行为策略类型
import type { BehaviorStrategy } from '@/role-pack/types.js';
import type { RolePackTeam } from '@/role-pack/types.js';

/**
 * 工具执行前检查的三态结果（所有工具调用统一入口，由 preExecutionCheck 做执行前检查）：
 * - 放行（skip=false）：允许执行，可选 overrideArgs 改写参数（审计/参数改写）
 * - 跳过（skip=true, 无 denied）：不执行，返回 previousResult 让 LLM 继续（幂等去重）
 * - 拒绝（skip=true, denied=true）：阻止工具意图（工具批准否决/白名单/只读拦截）
 */
export interface PreExecutionResult {
  /** 是否跳过执行（true = 跳过或拒绝） */
  skip: boolean;
  /** 跳过时返回的已有结果（幂等去重场景） */
  previousResult?: string;
  /** 放行时可改写后的参数 JSON 字符串 */
  overrideArgs?: string;
  /** 拒绝标记（比 skip 更硬：阻止工具意图并阻止其重试） */
  denied?: boolean;
  /** 拒绝原因（回传给 LLM 让其调整策略而非重试） */
  reason?: string;
}

// ─── 重复工具调用拦截器 ──────────────────────────────────

/** 重复工具调用检测的判定结果：'ok' 正常 / 'warn' 注入负反馈提醒改策略 / 'block' 直接返回兜底文本 */
export type DuplicateCheckVerdict = 'ok' | 'warn' | 'block';

/**
 * 重复工具调用拦截器接口（宿主扩展点）。策略参数化：将「如何判定重复、触发什么」从
 * AgentLoop 剥离，宿主可注入自定义拦截器（如按场景调阈值、按工具名白名单、语义重复检测）。
 * 默认实现 DefaultDuplicateCallInterceptor 基于工具名+参数哈希机械检测。
 */
export interface DuplicateCallInterceptor {
  /** 检查本轮工具调用是否构成重复死循环 */
  check(
    toolCalls: readonly { id: string; function: { name: string; arguments: string } }[],
    context: DuplicateCheckContext,
  ): DuplicateCheckVerdict;

  /** 拦截器唯一标识（用于日志/调试，可选但建议实现） */
  readonly name?: string;

  /**
   * 当前阈值（可选）。宿主注入自定义拦截器时，loop 的失败硬闸 / 警告文案 / `context.threshold`
   * 都应取**本拦截器**的阈值，而非 loop 自身硬编码。未实现则回落默认 3。
   */
  getThreshold?(): number;
}

/** 提供给拦截器的只读运行时信息，供宿主策略做精确判定 */
export interface DuplicateCheckContext {
  /** 当前轮次索引（从 1 开始） */
  readonly iteration: number;
  /** 本轮已连续相同调用的次数 */
  readonly duplicateCount: number;
  /** 上一轮工具调用哈希 */
  readonly lastHash: string;
  /** 当前工具调用哈希 */
  readonly currentHash: string;
  /** 当前阈值（默认 3） */
  readonly threshold: number;
}

/**
 * 宿主上报的 system prompt 环境段内容（命令执行能力方案 §10.4-②，IEnvironmentProvider 的上报载荷）
 *
 * 全字段可选：宿主只上报它知道的环境事实与自己产出的指令行，未探测/未知的字段省略，内核不补猜。
 * 内核对快照**零解释转发**（仅格式化为 system prompt 段落）——环境事实不得
 * 升级为内核判据（命令执行能力方案 §10.5 刻意不做：内核内置探测 = 派生判定律违规）。
 */
export interface HostEnvironmentInfo {
  /** 操作系统描述（如 "win32 10.0.22631"；宿主自行决定详细程度） */
  os?: string;
  /** 默认 shell（如 "PowerShell"、"/bin/zsh"；供模型避免跨平台命令误用） */
  shell?: string;
  /**
   * 可用运行时清单（每项一行，如 "node v22.10.0"、"python 3.12.1"）：
   * 宿主探测结果（探测失败/不存在的运行时不上报），模型据此决定用什么语言写脚本。
   */
  runtimes?: string[];
  /**
   * 宿主自定的回答语言指令行（完整一行文本，含列表前缀）。
   *
   * 与上面三项**不同类**：上面是环境事实，本项是宿主按自己的显示语言产出的行为指令。
   * 措辞与语言判定全在宿主（内核零语言耦合、零解释转发、不解析不裁决）；新增支持语言
   * 只需宿主改一张映射表，内核与 manifest 都不动。语言真源唯一 = 宿主运行时显示语言。
   * 缺省 = 不注入，既有 system prompt 逐字不变（向后兼容）。
   */
  responseLanguageDirective?: string;
}

/**
 * 宿主环境提供者接口：宿主实现并注入 AgentOptions.environmentProvider。
 *
 * getEnvironment 为**同步**返回快照——探测节奏（异步 spawn / 启动期缓存）由宿主自理，
 * 内核装配与前缀刷新路径同步读取，零等待、零解释。
 * 返回 null / undefined = 本轮无环境信息（system prompt 不注入该段，非错误）。
 */
export interface IEnvironmentProvider {
  /** 返回环境事实快照；null = 无环境信息（不注入 prompt 段） */
  getEnvironment(): HostEnvironmentInfo | null;
}

/**
 * 图片按路径摄取端口（内核只定类型，实现由宿主注入，内核零外部 IO）。
 *
 * 楼层归属 agent（而非 llm）：`ImageResolver` 是模型接口抽象（sha256 → 可取用 URL），
 * 本端口含「从磁盘读图」的宿主语义，LLM 层不得依赖文件语义。`ImageRef` 由本文件
 * 单向 import `provider.ts`（agent → provider，不反向）。
 *
 * 与 `ImageResolver` 的分工：resolver 读缓存，本端口按路径生产 ref
 * （路径 → 校验 → 字节入缓存 → ref）。内核在调用前已完成路径白名单/黑名单判定
 * （`resolveSafePath` + `guardPathOrThrow`），宿主只做摄取。
 *
 * 宿主实现必须自己拒绝「当前 provider 不支持视觉」的调用（执行面第二层）：工具暴露面
 * 已被 `resolveActiveTools` 按同一视觉位裁掉，本层只防模型幻觉调用把 turn 打崩。
 */
export type ImageReadResult = { ok: true; ref: ImageRef } | { ok: false; text: string };

/**
 * @param absolutePath 已通过内核路径守卫的绝对路径（宿主不再做白名单裁决）
 */
export type ImageReadPort = (absolutePath: string) => Promise<ImageReadResult>;

/**
 * 是否为 loop 合成的出站消息（路由面与合成面共用同一份谓词，禁两边各写）。
 *
 * 判据只看 `synthetic === true`（类型上只允许写 `true`，不写 `false`）；不看角色。
 */
export function isSyntheticMessage(m: { readonly synthetic?: true }): boolean {
  return m.synthetic === true;
}

/** Agent 构造选项 */
export interface AgentOptions {
  /** 项目路径（必须） */
  projectPath: string;
  /** 前台 LLM Provider（必须，宿主负责创建） */
  provider: LlmProvider;
  /** 后台 LLM Provider（可选，用于投影等后台操作，不配时复用前台） */
  backgroundProvider?: LlmProvider;
  /** Provider 路由：按任务类型返回对应 Provider；不配时全部使用同一 Provider（向后兼容） */
  providerRouter?: ProviderRouter;
  /** 配置目录（personas/rules/skills） */
  configDir?: string;
  /**
   * 启动时激活的角色包名（宿主装配级，既有键，语义扩展）：宿主持久化的用户选择。
   * §4.1 解析链第一层——有效则生效；失效（包不存在）落兜底包（builtinFallbackRole ?? BUILTIN_FALLBACK_PACK），
   * 不回退 items[0]。
   */
  activeRolePack?: string;
  /**
   * 组（宿主装配级）：组长角色包 + 组员名单。会议名单容器，非选择对象。
   * 组长身份唯一（一个角色包只能是一个组的组长）；组员可被多组引用；成员名单非空；
   * 组员仅作小组会议参与者（会议内表层装配），不用于日常。
   */
  rolePackTeams?: RolePackTeam[];
  /** 程序级内置兜底角色（可选）：覆盖内核常量 BUILTIN_FALLBACK_PACK；覆盖值须指向存在的包，否则回退内核常量 */
  builtinFallbackRole?: string;
  /**
   * 宿主装配级**策略覆盖**（可选）：表达宿主产品能力边界，只影响 override 声明过的键。
   * **非权限类字段由覆盖值胜出；`toolReadonly` / `toolMode` 只能收紧**（`readonly` 严于 `full`、
   * `block` 严于 `allow`），判据唯一真源 = `role-pack/strategyResolver.ts` 的 `PERMISSION_FIELD_LENIENCE`。
   * 是「宿主策略层」通用覆盖，不新增任何独立开关。（无内置示例键；角色包无自动匹配链）
   */
  strategyOverride?: Partial<BehaviorStrategy>;
  /**
   * 记忆数据目录（宿主必填）。内核不提供默认值——目录位置与其层级语义（项目级 / 用户级）
   * 是宿主的产品决策，内核不置喙，也不假设其下的文件形态。
   */
  dataDir: string;
  /** 最大上下文 token 数（缺省 = AGENT_CONSTANTS.DEFAULT_MAX_CONTEXT_TOKENS，数字以该常量为真源、不在此落账） */
  maxContextTokens?: number;
  /**
   * per-LLM 输出预算默认值（token，可选）：宿主 per-LLM 配置（配置面板「输出上限」）透传，
   * 请求体携带 max_tokens。背景（EMPTY-RESP-1 根因）：推理模型 thinking 与正文共享输出预算，
   * thinking 吃满服务端默认上限会把正文挤空（空响应）——显式配置消除盲区。
   * undefined = 不传（回服务端默认，盲区语义与 contextWindow 同构）。
   * 裁决：与角色包策略 act.outputLimit **取更小值**（两者都是「上限」性质，须同时满足；
   * 对齐上下文窗口 min(provider 窗口, 角色包 contextLimit) 的语义）——buildChatOptions 单点裁决，
   * 宿主只经 `Agent.getEffectiveMaxTokens()` 读取生效值，不得自行重算。未声明侧缺位时取另一侧。
   * 请求层只做形态归一（openaiCompatible.normalizeMaxTokens：
   * 非正整数不传）；上限不裁决——超模型能力的值原样透传、由服务端可见报错，不被内核静默替换
   * （与 contextWindow 同哲学：集成方 UI 护栏是输入边界的唯一可见裁决点）。
   */
  maxTokens?: number;
  /** 安全权限 */
  permission?: 'owner' | 'guest';
  /** 允许的路径白名单 */
  allowedPaths?: string[];
  /**
   * 多根工作区成员（可选；缺省 / 仅主根 = 单根旧行为）。
   * 提供后：所有成员根进入 SecurityGuard 基准信任根；相对路径在多根时必须带
   * `<成员 id>/<路径>` 或唯一目录名前缀（未带 / 重名 / 未知一律报错并列候选，不默认落主目录）。
   */
  projectRoots?: readonly ProjectRoot[];
  // 删后注记（2026-11-05 · 6.0.0 废弃清账 · DEPRECATE-1）：`noOverwriteRoots` 装配期配置键已移除。
  // 「禁止覆盖根」判据本身**保留**（SecurityGuard.noOverwriteRoots / assertNotOverwrite），
  // 入口改为运行期 `agent.security.setNoOverwriteRoots(paths)`；宿主装配期不再有该键。
  /** 写入确认 */
  confirmWrites?: boolean;
  /** 脚本/代码执行确认（独立于写入确认；true 时 run_code/run_project_script 执行前弹窗，默认 false 不弹窗） */
  confirmScripts?: boolean;
  /** 联网抓取确认（独立于写入/脚本确认；true 时 web_fetch 抓取前弹窗，默认 false 不弹窗；地址策略始终生效） */
  confirmWebFetch?: boolean;
  /** 外部注入的存储实例（不传则内部创建 InMemoryStorage） */
  storage?: IMemoryStorage;
  /** 外部注入的会话存储（round-based 唯一模式；未注入则消息仅内存保存） */
  sessionStore?: ISessionStore;
  /** 外部注入的问答闭环存储（round-based 唯一模式；与 sessionStore 成对注入，未注入则消息仅内存保存） */
  roundStore?: IRoundStore;
  /** 可观测性 Tracer（不传则 NoopTracer 静默丢弃） */
  tracer?: ITracer;
  /** 宿主可覆盖的 UI 消息文本（默认英文） */
  messages?: UIMessages;
  /** 上下文超限时是否自动生成摘要（默认 true；开启后首次截断增 ~1-2s 延迟） */
  enableContextSummary?: boolean;
  /** 归档模式（默认 'full'） */
  archiveMode?: ArchiveMode;
  /**
   * 是否自动启动周期 GC（默认 true）
   *
   * false = 「只登记不启动」：GCService 仍创建（手动 `gcNow()` 可用），但**不挂本实例的周期定时器**。
   * 供宿主在多实例共存时把孤儿 Round 回收收口到**一个共享调度点**——N 个实例各挂一个定时器
   * 会重复扫同一份共享存储（`sessionStore` / `roundStore` 单例），既浪费又放大竞态窗口。
   * 缺省 true 保持单实例/测试场景的自足行为。
   */
  autoStartGc?: boolean;
  /** 网络搜索提供者（可选，不配则不启用网络搜索） */
  webSearchProvider?: IWebSearchProvider;
  /** 网页抓取提供者（可选，不配则不启用 web_fetch；与 webSearchProvider 构成搜索→抓取闭环） */
  fetchProvider?: IFetchProvider;
  /** 代码执行提供者（可选，不配则不启用 run_code；执行器与隔离等级由宿主实现） */
  codeExecutionProvider?: ICodeExecutionProvider;
  /** 项目搜索提供者（可选，不配则不启用 search_project；等价 IDE 全局搜索，由宿主实现） */
  projectSearchProvider?: IProjectSearchProvider;
  /**
   * 图片按路径摄取端口（可选，不配则 `read_image` 不暴露）：内核负责路径白名单/黑名单判定，
   * 宿主负责「读盘 → 校验 → 字节入缓存 → 返回 ref」。执行面第二层拒绝（当前 provider 不支持
   * 视觉）由宿主实现自己完成——暴露面已按同一视觉位裁掉，本层只防模型幻觉调用。
   */
  imageReadPort?: ImageReadPort;
  /**
   * 工具 deny 集（工具面第二根轴 · 减法，默认 `[]` ⇒ 父会话行为零变化）。
   *
   * 白名单（`toolWhitelist`）只能加不能减，要把「已经可见」的工具拿掉只能靠 deny：
   * 命中的工具既不出现在提示词工具清单 / `chatOpts.tools`，执行闸也会拒绝硬点名调用。
   * 判定唯一落点 = `ToolExecutor.isToolExposed` 的 deny 分支，必须早于 `customTools` /
   * `projectSearchProvider` / `DEFAULT_EXPOSED_TOOLS` 恒暴露分支。注意此处**不是全方法第一行**：
   * `toolGroupSurface` 前置否决更前，`allowOnlyTools` 是第零层排他轴且与 deny 互斥
   * （守卫见 `setToolAllowOnly`）；组面与 deny 不互斥，两者取交集。旧注释写「第一行」会诱导
   * 后来者在排他轴之前插判据，反而破坏封闭面（2026-12-13 与 `toolExecutor.ts` 同源订正）。
   *
   * 子会话 v1 只允许传 `SUBAGENT_DENIED_TOOLS` 常量清单（`toolExecutor.ts`），
   * 禁止调用方随手拼字符串数组——新增工具时那张表才会被看见并被追问。
   */
  denyTools?: readonly string[];
  /**
   * 工具 allow-only 排他集（工具面第三根轴 · 默认 undefined ⇒ 未启用，现有消费者逐字不变）。
   *
   * 与 denyTools 相反：deny 是「全集减名单」，allow-only 是「全集即名单」——
   * 未列入的工具既不出现在提示词工具清单 / `chatOpts.tools`，执行闸也拒绝硬点名调用，
   * 且 `customTools`（含 MCP 桥接）与 `DEFAULT_EXPOSED_TOOLS` 常驻集**不再豁免**。
   * 这是封闭工具面（只给会话管理工具）唯一可表达的形态。
   *
   * `undefined` = 不启用；数组（含 `[]`）= 启用，`[]` 是「一个都不给」的显式形态，
   * 不是默认值。与 `denyTools` 语义互斥，两者同时给出时装配期抛错（fail-closed，
   * 避免同一工具两处裁决）。唯一判定落点 = `ToolExecutor.isToolExposed` 的 allow-only 分支：
   * 组面前置否决更前且只挡不放行，allow-only 是第零层排他轴，先于 `customTools` /
   * `projectSearchProvider` / `DEFAULT_EXPOSED_TOOLS` / deny。
   */
  allowOnlyTools?: readonly string[];
  /**
   * 宿主环境提供者（可选，不配则 system prompt 不注入环境段）：宿主上报运行环境事实
   * （OS / shell / 可用运行时），内核经 buildEnvironmentContextBlock 注入 system prompt。
   * 命令执行能力方案 §10.4-②：探测环境 → 把事实告诉模型 → 由模型自己决定（对齐 Cline System
   * Information 支柱与 Claude Code 每轮环境注入）。内核不裁决平台差异——环境事实
   * 只有宿主知道，内核零解释转发（宿主内部事实不得提升为内核判据，命令执行能力方案 §10.5）。
   */
  environmentProvider?: IEnvironmentProvider;
  /**
   * 越界交回规则提供者（可选）：宿主提供「任务超出职责边界时如何交回」的固定文本，
   * 内核在**本会话是派活开出的（`declaredPaths` 非空或 `workOrder` 非空）时**把它作为
   * 独立系统段零解释投影给 Worker；职责边界段本身仍只在 `workOrder` 非空时出现。
   *
   * 为什么必须由宿主提供：`[HAND_BACK]` 是宿主领域协议（格式定义、正则解析、通知消费
   * 全在宿主），内核只做「是不是派活会话才投影」的结构判定，不解析、不裁决协议内容
   * （同 `environmentProvider` 的领域无关口径）。
   * 缺省 `undefined` ⇒ 不注入该段，既有会话提示词逐字不变（fail-closed）。
   * 设计锚：台账 `HAND-BACK-UNREACHABLE-1`（协议原先只在 Router 工具描述里，Worker 收不到）。
   */
  delegationRuleProvider?: () => string;
  /**
   * 工作区是否已受信任（可选，兼容旧宿主作品投影常驻规则层的 fail-closed 闸）。
   *
   * 只作用于 `workProjections.json` 里 `resident: true` 的旧常驻规则层；
   * 固定目录 `<project>/.memora/rules/*.md` 项目规则层**不受它约束**，开启与否只看文件头字段。
   * 未传 / `false` / 任何非 `true` 值一律按**未信任**处理；判据唯一实现在
   * `agent/managers/residentRules.ts` 的 `isResidentLayerEnabled`。
   */
  workspaceTrusted?: boolean;
  /**
   * node 可执行文件路径（可选）：宿主注入真实 node 路径
   * （如 IDE 内置 node / 用户配置的 node）给 L3 脚本执行器（run_skill_script /
   * run_project_script 的 node runtime 分支）。缺省走 'node'（PATH 查找）；
   * 宿主机无独立 node 时注入可避免 .js/.mjs 脚本 ENOENT。
   */
  scriptNodePath?: string;
  /**
   * 禁用的技能名清单（可选）：宿主配置形态启停——命中的技能
   * 从 L1 清单消失、L2/L3 访问（read_skill/read_resource/run_skill_script）不可用。
   * 对 LLM 语义 = 技能不存在（不暴露「禁用」细节）；宿主 UI 依据同名设置标注「已禁用」徽章。
   * 缺省空 = 全量技能可用（向后兼容）。
   * **与挂载互不覆盖（S1a）**：本清单只表达「全局禁用」，与 `skillMounts` 是两个独立维度，
   * 二者取交集、方向均为拒绝——全局禁用优先；本清单**不含**「未挂载」的语义。
   */
  disabledSkills?: string[];
  /**
   * 工具挂载展开集（可选 · S1a）：该角色挂载的池内工具名。
   *
   * 注入入口（同一状态的初始值 / 运行期更新，最终都落到 `ToolExecutor.setToolMounts`）：
   * 装配期可经本选项提供初始值；宿主实际在装配期用当前激活
   * 角色包解析挂载表后经 `setToolMounts` 注入（含 MCP 连接后的展开更新）。
   * 只对 MCP 桥接注册（`source: 'mcp'`）生效：未命中即对 LLM 不可见、执行闸同拒。
   * 内核不认识 MCP——这里收的是展开后的工具名，`server → 工具名` 展开由宿主单点完成。
   * 缺省 / 空数组 = 全部 MCP 工具未挂载（显式优先于隐式：装一台 server 不会自动可见）。
   */
  toolMounts?: string[];
  /**
   * 技能挂载清单（可选 · S1a）：该角色挂载的池内（用户级）技能名。
   *
   * 缺省 `undefined` = 挂载维度未启用（默认全挂 = 现状等价，技能侧无迁移）；
   * 传入（含空数组）= 仅这些用户级技能可见（内置 / 项目级 / 运行时注入技能不受影响）。
   * 与 `disabledSkills` 取交集（全局禁用优先），对 LLM 未挂载技能一律「不存在」。
   */
  skillMounts?: string[];
  // 删后注记（2026-10-16 · 5.0.0）：曾有 fileConsistencyCheck（文件层前置条件断言回调，FileConsistencyCheck 类型）——
  // 引入于「文件层前置条件断言」尝试，透传链路已先删，字段全仓零读取 = 僵尸声明（project-rules 已宣告移除）。
  // 随 5.0.0 major 窗口删除；勿当「漏实现」加回（§3.2.1 删后注记）。
  /**
   * 工具执行前检查回调（宿主审批/审计/参数改写通道）：装配时与内部幂等检查组合为单点入口。
   *
   * ⚠️ 单用户桌面场景可省略（内核自动降级为仅内部幂等检查），
   * 多用户/服务端部署 **必须注入** 真实审批策略（基于权限、路径白名单、只读模式等做 denied/skip 判定）。
   * 省略不是「忘记实现」——是「单用户信任模型下不需要」的显式决策。
   */
  preExecutionCheck?: (name: string, args: string) => PreExecutionResult;
}

/** Agent 初始化后暴露的运行时上下文 */
export type AgentContext = ProjectContext;

/**
 * Agent 内部配置（构造参数解析默认值后的形态）。派生自 AgentOptions：
 * Omit 掉「不进入内部配置」的字段；覆盖「构造时 `?? 默认值` 解析后必填」的字段；
 * 其余继承既有的必填/可选性。新增 AgentOptions 字段若有默认值解析，需加入 Omit 列表并覆盖类型。
 */
export type AgentConfig = Omit<
  AgentOptions,
  | 'provider'
  | 'backgroundProvider'
  | 'providerRouter'
  | 'dataDir'
  | 'maxContextTokens'
  | 'permission'
  | 'allowedPaths'
  | 'confirmWrites'
  | 'confirmScripts'
  | 'confirmWebFetch'
  | 'enableContextSummary'
  | 'archiveMode'
  | 'autoStartGc'
> & {
  dataDir: string;
  maxContextTokens: number;
  permission: 'owner' | 'guest';
  allowedPaths: string[];
  // 删后注记（2026-11-05）：原 `noOverwriteRoots` 默认值解析结果字段已随 AgentOptions 键移除；
  // 禁止覆盖根的初始值由 SecurityGuard 构造默认（空 = 不启用），运行期经 setNoOverwriteRoots 变更。
  confirmWrites: boolean;
  /** 脚本/代码执行确认开关（AgentOptions.confirmScripts 的默认值解析结果） */
  confirmScripts: boolean;
  /** 联网抓取确认开关（AgentOptions.confirmWebFetch 的默认值解析结果） */
  confirmWebFetch: boolean;
  enableContextSummary: boolean;
  archiveMode: ArchiveMode;
  /** 是否自动启动周期 GC（AgentOptions.autoStartGc 的默认值解析结果，缺省 true） */
  autoStartGc: boolean;
  /**
   * 组（会议名单容器）：内部运行态必选——外部 AgentOptions 可选（不配 = 无团队），
   * Agent 构造时 `?? []` 归一化后恒为数组。
   * 收紧内部契约保证 AssembleInput 必传，防「可选性假约束」吞掉团队数据（team 启动缺口教训）。
   */
  rolePackTeams: RolePackTeam[];
};

/**
 * 问答闭环（Round）存储接口 —— Memora 会话管理的 SSOT
 *
 * 设计：Round 是独立全局唯一实体；Session 只是 roundId 的有序列表；
 * 分叉只复制 ID 列表（指针复制，不复制数据）⇒ 每个 roundId 恒对应唯一摘要、
 * 所有会话在存储层平等。
 */

import type { MessageRole } from '@/memory/types.js';
import type { ImageRef } from '@/llm/provider.js';
import type {
  AbortStopReason,
  DelegateTaskReceipt,
  DeliveryFailureReason,
  LlmErrorCategory,
} from '@/agent/types.js';

// ─── 问答闭环消息 ───────────────────────────────────────

/**
 * 问答闭环消息：与 LLM Message 兼容，额外带持久化所需时间戳。
 * roundId 不在此处——由所属 Round 本身承载。
 */
export interface RoundMessage {
  /** 消息唯一标识（格式：msg-{uuid}） */
  id: string;

  role: MessageRole;

  content: string;

  /** 时间戳（ISO 8601，持久化用） */
  timestamp: string;

  /** 消息来源名称（可选，对齐 LLM Message.name） */
  name?: string;

  tokenUsage?: {
    input: number;
    output: number;
  };

  /**
   * 图片附件引用（可选，多模态输入）。仅 user 消息持有；
   * 整对象 JSON 天然带走（零 IO 改造），但 `MessageHistory.appendUser` 的
   * `userMessage` 白名单必须显式拷此字段（方案 §7 P0-12）。
   */
  attachments?: readonly ImageRef[];
}

/**
 * 交互输入类型（问答闭环内交互输入归属）
 *
 * 一次外部输入（Trigger）= 一个问答闭环。执行中的三类用户交互输入
 * （LLM 主动提问回答 / 流式中补充 / 暂停后续跑补充）均归属当前问答闭环，
 * 不分裂新轮——类型只影响 UI 折叠块文案，不参与 round 归属判定。
 *
 * - question-answer：LLM 主动提问（ask_user 工具）的用户回答（宿主 handleResume 路由）
 * - supplement：用户中途补充（插话 interject / 暂停后主输入框补充）
 * - timeout：ask_user 提问超时未答（宿主计时超时 → cancelAsk 注入
 *   [ASK_ABORTED] 占位 + resumeExecution('timeout') 自动续跑，LLM 自决；记录带
 *   question/options 供重放渲染「问 + 未回答」行）
 * - unanswered：「问了没答」的兜底形态，两个生产者——① 提问挂起后崩溃/中断，重启打捞
 *   （或运行期非正常收场）时把轮上残留的 `pendingAsk` 整组转化（appendInterrupted / appendFailed）；
 *   ② 作答批次内被跳过的题（orchestrator.runResume，ASK-MULTI-Q-1，正文=ASK_ABORTED_RESULT
 *   占位、可与同批 question-answer 条目交错）——与 timeout 同为「问了没答」，成因各自诚实
 *   分型，防「数据迁就渲染」撒谎
 */
export type InteractiveInputKind = 'question-answer' | 'supplement' | 'timeout' | 'unanswered';

/**
 * 在途提问快照（Round.pendingAsk 元素）
 *
 * 提问挂起（yield paused）**之前**由内核写入当前轮并随 Round 落盘——「AI 已提问、用户未答」
 * 时崩溃，问题文本不再只活在进程内存（E2E-ASK-LOSS-1 修复）。形状刻意窄于内核
 * `AskQuestion`（slot/allowCustom 是交互期参数，历史重放不消费）：落盘只留
 * 「问了什么 + 候选选项」两个重放必需面。
 *
 * 生命周期不变量：**非空 ⇔ 该轮存在「问了但未答且作答记录未落盘」的窗口**。
 * 三个对称消费点保证其成立——
 * - 写入：`MessageHistory.markPendingAsk`（挂起前，装配层经 onPendingQuestion 调用）；
 * - 原子清除：`MessageHistory.appendUser` 交互分支（ask 消费记录落盘——question-answer/
 *   timeout/unanswered 任一形态，含批次内全跳过——的同一次 save 内清，无双记录窗口）；
 * - 收场转化：`MessageHistory.appendInterrupted` / `appendFailed` 把非空的 pendingAsk 转成
 *   `kind:'unanswered'` 的 interactiveInputs 条目并清字段（打捞/运行期收场统一受益）。
 * 正常完成收场（appendAssistant）防御性清空（此时作答记录已落，残留即脏数据）。
 */
export interface RoundPendingAsk {
  /** 提问原文 */
  question: string;
  /** 候选选项（ask_user options 参数；LLM 未提供时缺省） */
  options?: string[];
}

/**
 * 问答闭环内交互输入（Round.interactiveInputs 元素）
 *
 * 附加在闭环节点轮上，按时间序追加；重放时宿主据此渲染折叠的「用户提问/用户补充」块。
 */
export interface RoundInteractiveInput extends RoundMessage {
  /** 唯一标识（格式：msg-{roundId}-input-{序号}） */
  id: string;
  /** 恒为 user（与 RoundMessage.role 对齐，供统一迭代） */
  role: 'user';
  /** 交互输入类型（UI 折叠块文案与路由语义，不参与归属判定） */
  kind: InteractiveInputKind;
  /**
   * LLM 提问原文（仅 question-answer 携带）
   *
   * 该回答所对的 ask_user 提问文本——回答落盘时随交互输入一并持久化，
   * 供回放还原「当时 LLM 问了什么 + 用户为什么这么选」上下文。
   * supplement / 旧数据（无此字段）为缺省，回放退化为现状（仅「你答」内联行）。
   */
  question?: string;
  /** LLM 提问候选选项（question-answer 且 LLM 提供时；静态文本，供回放展示） */
  options?: string[];
}

// ─── 问答闭环状态 ───────────────────────────────────────

/**
 * 问答闭环状态机
 *
 * 状态流转（**唯一终态写点**）：
 * - pending → complete：AI 回复正常结束（`appendAssistant`）
 * - pending → interrupted：用户停止 / 超时 / 崩溃打捞等「非失败」的中断收场（`appendInterrupted`）
 * - pending → error：运行期失败收场——LLM / 网络异常与交付失败（`appendFailed`）
 *
 * ⚠️ 关于 `interrupted`（防「假性 complete 吞现场」）：
 * - **中断轮落盘为 `interrupted`，不标 `complete`**。中断轮若伪装成正常完成轮，
 *   重放时会因缺助手正文块丢失过程（思考/工具/中断标记）。interrupted 轮保留
 *   `processEvents` 原始现场、状态诚实区分。
 * - **实现落点**：用户停止走 `Agent.abandonTurn` / `orchestrator` aborted 尾 → `appendInterrupted`；
 *   崩溃残留轮由 `pendingRoundSweep` 打捞后也走 `appendInterrupted`。
 * - **打捞关系**：`listInterruptedRecent`（内核 + 宿主两端）打捞条件只含 `pending`，
 *   **不含 interrupted / error**——二者都是已收场轮。pending 是唯一未收场态。
 *   ⚠️ ADR-044 起新建轮**建轮即登记会话**，故新数据的打捞意义从「让它可见」变为「把 pending 收场为 interrupted」。
 *
 * ⚠️ 关于 `error`（运行期失败终态）：
 * - `pending → error` 的唯一写点是 `seed/orchestrator.act()` 在流失败（`streamResult.failed`、
 *   非用户 abort）时调用 `history.appendFailed`；交付失败（`delivery_failed` 证据）同走此路。
 * - 与 `interrupted` 分开承载两类事实：`interrupted` = 用户叫停 / 超时等中断，`error` = 运行失败。
 *   宿主展示与协议结局词把 `error` 投为 `failed`，不再把失败并轨成「已停止」。
 * - 它已不是「预留态」：打捞条件不再包含 `error`，勿把它当作未收场轮再捞一次。
 */
export type RoundStatus = 'pending' | 'complete' | 'error' | 'interrupted';

/**
 * 轮是否「已收场」（终态）——**判据单一收口点（SSOT）**。
 *
 * - `complete`：正常问答闭环完成（appendAssistant 收场）。
 * - `interrupted`：中断收场（appendInterrupted 收场）——用户停止 / 超时 / 崩溃打捞。
 * - `error`：失败收场（appendFailed 收场）——运行期失败 / 交付失败。
 *
 * 三者都算「已收场」：**可删、入会话 roundIds、作后续上下文**，不是半成品草稿/孤儿；
 * 成功与否另由 `isRoundSuccessful` 判（只有 `complete` 为真），失败与中断的区分由状态值承载。
 *
 * **为什么必须收口**：v3.0.0 把中断轮从「伪 complete」改为 `interrupted` 后，凡以
 * `status === 'complete'` 判「该轮是否已闭合」的读取方都会被静默改行为——中断/O失败轮
 * 的 assistantMessage 会被排除出会话视图与 LLM 历史（`ISessionStore.loadMessages` 是
 * `restoreHistory` 的唯一上游），违背上述定案。故凡「是否计入会话视图 / LLM 历史」
 * 「是否已登记会话引用」的判据**一律调用本函数**，禁止各处自写 `status === 'complete'`。
 * ⚠️ **勿与渲染分流混用**：`status === 'interrupted'` / `'error'` 只用于「中断/失败轮独立平铺渲染」，
 * 回答的是「怎么画」，不是「是否已收场」。两者常在同一函数相邻出现，勿互替。
 *
 * @param status - 轮状态
 * @returns 该轮是否已进入终态（可作后续上下文）
 */
export function isRoundSettled(status: RoundStatus): boolean {
  return status === 'complete' || status === 'interrupted' || status === 'error';
}

/**
 * 轮是否以「正常收场」结束——**`status` 面的判据单一收口点（SSOT）**。
 *
 * ⚠️ 它回答的是「这轮有没有以 `complete` 收场」，**不是「这轮把交付做完了没有」**。两者自 8.0.0
 * 起分家：撞步数上限、输出被截断的轮，内核**仍以 `complete` 收场**（`loop.ts` 的
 * `emitMaxIterationsReached` 明写「撞顶 = 交付没给完，不是失败」，术语锚点 §5.2：incomplete 与
 * failed 互斥），但带上证据位：
 * - `step_limit_reached`：步数撞顶（同时 yield `done.incomplete === true`）；
 * - `output_truncated`：输出撞上下文/长度上限被截断；
 * - 交付失败（`AgentOptions.messages.deliveryFailureNotice` 四 reason）：落 `error` 终态，
 *   不落在本函数为真的一侧。
 * ⇒ **「完整交付」的判据在证据面，不在 `status` 面**。凡要判「用户是否拿到了完整答案」的读取方，
 * 必须读证据；用本函数判交付完整性 = 把 incomplete 记成 success。
 *
 * 与 `isRoundSettled` 的分野（勿混用）：`isRoundSettled` 回答「这轮还能不能当后续上下文用」
 * （`complete` ∪ `interrupted` ∪ `error`）；本函数只回答「`status === complete`」，供宿主 `metrics.success`
 * 这类**流程级**指标消费。
 *
 * **全称句宽度纪律**：「唯一消费面」「一律调用」只对**同一语义（status 面）**成立。越界写成
 * 「凡『这轮算不算成功』一律调用本函数」即假承诺——2026-12 实测：宿主把撞顶/截断轮记成 success，
 * 与自家证据相反，正是这句越界带出来的。
 *
 * @param status - 轮状态
 * @returns 该轮是否以 `complete` 收场（**不含交付完整性**）
 */
export function isRoundSuccessful(status: RoundStatus): boolean {
  return status === 'complete';
}

/**
 * 交付完整性档位（**证据面**判据；与 `isRoundSuccessful` 的 status 面正交）
 *
 * - `delivered`：以 `complete` 收场且证据面没有「没给完」信号；
 * - `step-limit`：步数撞顶（`step_limit_reached`）——模型还想继续，被步数闸掐断；
 * - `truncated`：输出被长度/上下文闸截断（`output_truncated`）——正文是半截；
 * - `delivery-failed`：这一轮**没交出去**（`delivery_failed`）——空响应兜底、半截工具调用被丢、
 *   降级产物；当前收场状态是 `error`（旧盘面可能仍为 `interrupted`），与「用户主动中断」是两件事；
 * - `not-complete`：非 `complete` 收场且**没有**交付失败证据（用户中断 / 崩溃打捞 / 运行期失败无交付证据 / pending）。
 *
 * **并列时的优先级**（同轮既有撞顶又有截断）：判 `step-limit`——步数用尽是「不能再推进」，
 * 截断只是「这一次说短了」，前者更接近「交付停在哪」。`delivery-failed` 优先于一切：交付失败
 * 是「没交出东西」，另两档是「交出了半截」，不同量纲。前两档都不判失败（术语锚点 §5.2：
 * `incomplete` 与 `failed` 互斥）；`delivery-failed` 就是 failed。
 */
export type RoundDeliveryVerdict =
  'delivered' | 'step-limit' | 'truncated' | 'delivery-failed' | 'not-complete';

/**
 * 判定一轮「交付是否完整」——**证据面的单一收口点**
 *
 * 为什么必须它：`status === 'complete'` 分不出「说完了」与「跑到没劲 / 被切一半」（8.0.0 起
 * 这两种收场都记 `complete` 并留证据）；非完成收场又分不出「用户自己停的」与「内核没交出来」
 * （`delivery_failed` 证据；当前失败轮还额外落 `error` 状态，旧盘面可能仍是 `interrupted`）。凡要回答
 * 「用户是否拿到完整答案」的读取方，一律调用本函数（或 `isRoundDeliveryComplete`），
 * **禁止各仓自写证据扫描**——本轮之前宿主就只能靠 `isRoundSuccessful`，把撞顶/截断轮记成 success；
 * 宿主 `classifyReplyIncompleteness`（提示两因）已改为由本函数派生，不再自扫证据。
 *
 * @param round 至少含 `status` 与 `evidence` 的轮投影（`Pick<Round,…>`，宿主可直接传盘面轮）
 * @returns 交付档位（见 {@link RoundDeliveryVerdict}）
 */
export function judgeRoundDelivery(
  round: Pick<Round, 'status' | 'evidence'>,
): RoundDeliveryVerdict {
  const types = round.evidence?.map((event) => event.type) ?? [];
  // 交付失败先判：当前状态已是 error，旧盘面可能是 interrupted；两种都只有证据面能标出
  // 「交付失败」这一具体档位。顺序不可挪到 status 判据之后——否则本条证据永远读不到。
  if (types.includes('delivery_failed')) return 'delivery-failed';
  // 状态面仍走既有单一判据（不在本函数里另写一次 `status === 'complete'`）
  if (!isRoundSuccessful(round.status)) return 'not-complete';
  if (types.includes('step_limit_reached')) return 'step-limit';
  if (types.includes('output_truncated')) return 'truncated';
  return 'delivered';
}

/**
 * 「本轮交付完整」布尔捷径（`judgeRoundDelivery(round) === 'delivered'`）
 *
 * @param round 至少含 `status` 与 `evidence` 的轮投影
 * @returns true = 以 `complete` 收场且证据面无「没给完」信号
 */
export function isRoundDeliveryComplete(round: Pick<Round, 'status' | 'evidence'>): boolean {
  return judgeRoundDelivery(round) === 'delivered';
}

// ─── 过程事件（ProcessEvent）────────────────────────────
// 每轮「过程事件」= UI 状态重建的最小信息（运行时与重放共用同一份数据）。
// 落位决策：ProcessEvent 是 Round 的组成部分（存储面），故定义于 memory/；
// thinking 阶段用本地字面量 ProcessThinkingPhase（与 agent/types.ts ThinkingPhase 同值），
// 避免 memory → agent 反向依赖（对齐 protocol.ts「宿主侧本地字面量避免跨包类型耦合」先例）。

/**
 * 思考阶段值（与 agent ThinkingPhase 同值的本地字面量，解耦依赖方向）
 *
 * 阶段与 Agent turn 对应：assembling=上下文装配（对齐 assembleContext 命名）/
 * llm_calling=调用模型 / processing=处理 / archiving=归档。枚举只保留有生产发射点的活值。
 */
export type ProcessThinkingPhase = 'assembling' | 'processing' | 'archiving' | 'llm_calling';

/** meta 事件载荷：该轮回答身份（角色/模型均为显示名，重放不依赖 ProviderStore/RolePackManager）
 *  + 关键调用参数包（取证用：真机异常轮自带参数面，免截图/口问即可离线破案）。参数面四字段均选填（旧数据缺省）。 */
export interface ProcessMetaPayload {
  /** 角色显示名（displayName ?? name） */
  role: string;
  /** 模型显示名（displayName ?? name），仅供 UI；不是请求体 model */
  llm: string;
  /** 实际请求配置的模型 ID（Provider.model）；旧数据缺省，勿用 llm 反推 */
  model?: string;
  /** 上下文窗口（token，`resolveContextWindow` 生效值）；旧数据缺省 */
  contextWindow?: number;
  /** 输出上限（token，本轮**实际生效**的请求体 max_tokens）—— 由内核 buildChatOptions 裁决
   *  （per-LLM 配置与角色包 act.outputLimit 取更小值、单侧缺位取另一侧）；undefined = 未传，回服务端默认。
   *  ⚠️ 旧数据语义为用户配置值（配置面快照），与生效值可能不等——以本字段口径重读历史数据时注意 */
  maxTokens?: number;
  /** 随请求发送的 reasoning_effort（'low'）；未发送缺省——派生自策略键 `multiStepReasoning='manual'`
   *  （流首**配置面**快照：截断换策略的运行时置入不在本字段，以 `truncationRecoveryCount` 佐证） */
  reasoningEffort?: string;
  /** Provider 适配器形态（当前唯一形态 'openai-compatible'；前向字段——异构适配器落地时区分协议语义） */
  providerKind?: string;
}

/** metrics 事件载荷：每轮执行汇总（流结束后写一条） */
export interface ProcessMetricsPayload {
  /** 本轮耗时（毫秒） */
  durationMs: number;
  /** 输入 token 用量（估算口径：每次 LLM 调用请求消息 `estimateTokens` 的**全程累计**，非服务端 usage 实测值；实测值在 actualInputTokens，宿主取证面未消费） */
  tokenIn: number;
  /**
   * 输出 token 用量（估算口径：各次 LLM 调用**正文**（fullContent）估算的全程累计——
   * **不含 thinking、工具轮叙述与工具调用参数**（三者都不进 fullContent）。
   * 工具密集轮因此**系统性低估**（真机 round-1791449684099：工具参数 9,216 字符 / 44 次调用，
   * 落盘 tokenOut=646 ≈ 仅最终答复）。这是**有意口径，勿"修"成含参数**（历史数字将不可比），
   * 读它时按「答复正文量」理解；判断输出压力用 maxTokens + truncationRecoveryCount + thinkingChars 佐证。
   */
  tokenOut: number;
  /** 工具调用失败次数 */
  toolFailureCount: number;
  /**
   * 本轮是否正常收尾（false = 中断/暂停）。
   * 语义是「这段流程跑完了没有」，不是「任务达成了没有」——
   * 任务达成与否由 unparsedToolIntentCount / toolFailureCount 等信号承载，勿混淆。
   */
  success: boolean;
  /**
   * 本轮未解析文本工具意图数（选填，旧数据缺省）
   * 「想调用工具却未走原生协议」的诚实信号；>0 时宿主不应显示为成功收尾。
   */
  unparsedToolIntentCount?: number;
  /**
   * 本轮空响应兜底命中数（选填，旧数据缺省）
   * >0 = 末段正文是兜底文案而非模型产出。与 unparsedToolIntentCount 同族「诚实信号」：
   * 不改 success（其语义是「流程跑完没有」，空响应轮流程正常跑完），展示层据此
   * 合成「不算成功收尾」——避免把「流程未完」与「产出不合格」两种语义压进一个布尔。
   */
  emptyResponseCount?: number;
  /**
   * 本轮**交付是否完整**（选填，旧数据缺省）
   *
   * 与 `success` 是两条正交信号：`success` 回答「这段流程跑完了没有」（流程面），本字段回答
   * 「用户拿到的是不是完整答案」（证据面，由 `judgeRoundDelivery` 求出）。撞顶 / 截断的轮二者
   * 会是 `success: true` + `deliveryComplete: false`——这正是 `Round.status === 'complete'`
   * 分不出的那一格。缺省 = 该轮未求值（旧数据 / 非流尾路径），**不得**按 true 理解。
   */
  deliveryComplete?: boolean;
  /**
   * 本轮截断救回次数（选填，旧数据缺省）
   * >0 = 本轮曾出现截断型空响应（思考吃满输出预算）但被换策略重试救回，正文是真实模型产出。
   * 与 emptyResponseCount 互补（后者 = 最终仍空的失败收场）：救回轮不算失败，但「曾发生截断」
   * 只在本字段留痕——真机验证换策略重试效力的观测面（无它则救回成功轮不可辨识）。
   */
  truncationRecoveryCount?: number;
}

/**
 * 过程事件（过程轨最小信息，Round 内顺序存储）
 *
 * 由宿主在 consumeFlow 旁路从 AgentChunk / 主机事件派生，流结束时附到 Round.processEvents
 * 一次性落盘；重放时按 seq 有序重建 UI（运行时与重放共用同一渲染数据源）。
 * 成员清单即下方联合类型（meta 首条 / metrics 末条，中间为过程明细与终态标记）。
 */
export type ProcessEvent =
  | { type: 'meta'; seq: number; ts: string; payload: ProcessMetaPayload }
  | { type: 'thinking'; seq: number; ts: string; payload: { phase: ProcessThinkingPhase } }
  | {
      type: 'memory_added';
      seq: number;
      ts: string;
      payload: {
        id: string;
        name: string;
        source: string;
        /** 正文（5.0.0 起可选：老数据无） */ content?: string;
      };
    }
  /**
   * 工具调用开始。payload.stepIndex = 所属 step 的轮内序号（内核 loop 单点打标、与 thought.stepIndex
   * 同构，缺省 = 无归属）；tool_result 不重复携带——经 payload.toolCallId 归属本条（事实单点）。
   */
  | {
      type: 'tool_start';
      seq: number;
      ts: string;
      payload: {
        toolCallId: string;
        name: string;
        args?: string;
        stepIndex?: number;
        /** 改盘写能力（内核 `tool_start` 上报值原样落盘，宿主改动追踪据此判定）；缺省 = 显式声明不改盘 */
        diskWrite?: 'path' | 'opaque';
      };
    }
  | {
      type: 'tool_result';
      seq: number;
      ts: string;
      payload: {
        toolCallId: string;
        name: string;
        ok: boolean;
        summary?: string;
        /** 主动挡下（B4 口径）：ok=false + blocked=true = 被我们拦下未执行（护栏/执行层闸门/旁路拒绝） */
        blocked?: boolean;
        /**
         * delegate_task 派发回执（可选；历史 Round 没有该字段）。
         * 落盘后重放才能看到四态 / 结论摘录 / 执行耗时，而不是只剩 ok + 100 字摘要。
         */
        delegate?: DelegateTaskReceipt;
      };
    }
  /**
   * 自审查（单次终审）：无有效载荷。
   * 已落盘的历史数据可能仍带 `round`（该值恒为 1，从未承载过 >1），
   * 反序列化后作为多余键忽略，不影响读取，无需迁移。
   */
  | { type: 'self_review'; seq: number; ts: string; payload: Record<string, never> }
  | { type: 'text_self_review'; seq: number; ts: string; payload: { content: string } }
  | { type: 'narrate'; seq: number; ts: string; payload: { content: string } }
  /**
   * 模型思考内容流（reasoning_content 累积）：仅用于重放重建「思考」折叠块，
   * 正文轨/记忆轨不消费（CoT 防护）。命名 `thought` 以别于同 union 的 `thinking`
   * （phase 相位事件）与 `TaskType='reasoning'`，三者语义分离。
   * content 超长由宿主落盘前截断（常量单点定义于 chatPanel）；stepIndex = 所属 step 轮内序号，
   * 「一个 step 一个思考块」的归桶键，缺省（旧数据）由展示层回落整轮单桶。
   */
  | { type: 'thought'; seq: number; ts: string; payload: { content: string; stepIndex?: number } }
  /**
   * 任务项级折叠边界：active 任务项推进时由 loop 产出，把后续 narrate/tool/问答归到该任务项分组。
   */
  | {
      type: 'plan_item_boundary';
      seq: number;
      ts: string;
      payload: { planItemId?: string; title?: string };
    }
  /**
   * 任务表收尾快照：turn 收尾清空运行时任务表**之前**拍的全量终态；清空前拍 = 中断轮同样拍到。
   *
   * 为什么必须有它：任务表是 turn 内瞬态（收尾即清 + 宿主推空看板），本快照是重放恢复
   * 「任务项完成态」的唯一数据来源；存量历史轮无此事件 = 不显示状态图标（诚实降级，不伪造）。
   */
  | {
      type: 'plan_snapshot';
      seq: number;
      ts: string;
      payload: {
        items: { planItemId: string; status: 'pending' | 'active' | 'done' | 'blocked' }[];
      };
    }
  /**
   * 后台任务收尾报告：turn 终态对存活后台进程**脱管**（不杀，跨轮存活）后由内核产出，
   * 无存活进程则不产。中断硬关闭路径下上屏 chunk 被丢弃，但 LLM 历史的 system 消息已由
   * 内核写入（双通道）——本事件承载「上屏通道」的重放真相源。
   */
  | {
      type: 'background_report';
      seq: number;
      ts: string;
      payload: { content: string };
    }
  | {
      type: 'aborted';
      seq: number;
      ts: string;
      payload: { reason: string; stopReason?: AbortStopReason };
    }
  /**
   * 流式错误（重放可见性）：实时流的 `AgentChunk.error` **不落 processEvents** ⇒ 回看历史时
   * 原因丢失、只剩「对话已中断」。本变体把 error 落进重放轨（宿主桥接 = `chatPanel.consumeFlow`
   * 的 `error` 分支）。
   *
   * 与 `aborted` 分工（**禁互相承载**）：`aborted` 答「谁让它停的」（AbortSignal 触因），
   * 本变体答「出了什么错」；二者在 failed 路径互斥，不构成同轮双写。
   * `category` 与 `AgentChunk.error.category` **同源**（`LlmErrorCategory`）。
   */
  | {
      type: 'error';
      seq: number;
      ts: string;
      payload: { message: string; category?: LlmErrorCategory };
    }
  | { type: 'metrics'; seq: number; ts: string; payload: ProcessMetricsPayload };

// ─── 问答闭环 ───────────────────────────────────────────

// ─── 裁决证据（⚠️ 落位约束：勿移入上方 ProcessEvent 切片区——V-3 守卫按
// 「export type ProcessEvent =」→「─── 问答闭环」切片枚举 UI 过程轨成员，
// 本轨刻意不进 processEvents（内核直写 Round.evidence 持久化），混入切片即误报）───

/**
 * 交付失败原因（公开面别名；字面量真源 = `agent/types.ts` 的 `DeliveryFailureReason`）
 *
 * 本导出名供 `delivery_failed.payload.reason` 的消费方沿用；**不再另写一份字面量**——
 * 此前「反向 import 成环」的理由不成立（本文件第 11 行已有同向 `import type` 先例，
 * type-only import 无运行时依赖）。两份字面量各自漂移时落盘证据的 `reason` 会与
 * `deliveryFailureNotice` 的文案分型对不上，归因当场失真。
 */
export type RoundDeliveryFailureReason = DeliveryFailureReason;

/**
 * 裁决证据事件（悬案取证轨，Round.evidence 元素）
 *
 * 定位：给「带伤悬案」提供跨会话可回溯的个案证据（回显命中 = 模型规避还是防重误拦、
 * 空响应是否偏爱会议轮、搜索 query 与结果面的归因对齐），消费方是人工/抽样裁决，不是 UI 重放——
 * 故不进 processEvents（宿主 UI 过程轨），由内核单点追加到在途 Round，
 * 宿主整对象 JSON 持久化天然携带。
 *
 * 「会议轮」操作化判据（唯一实现在 loop 写点 isMeetingRound）：
 * 任务表 active 任务项声明 rolePack（= 会议逐项切换生效中）。
 */
export type RoundEvidenceEvent =
  | {
      /** LLM 空响应兜底命中（200 但无文本无工具调用） */
      type: 'empty_response';
      /** 事件时刻（ISO 8601） */
      ts: string;
      /** 事件时刻是否会议轮（判据见类型注释） */
      meetingRound: boolean;
      payload: {
        /** 轮内第几次 LLM 迭代（定位空响应发生在闭环什么位置） */
        iteration: number;
        /**
         * 末次 chat 尝试回传的 finish_reason（诊断分型证据）：'length' = 输出预算截断
         * （截断型，思考/生成吃满上限）；中转不回传则缺省 = 按瞬态型降级裁决。
         * 开放 string（LLM 服务端枚举可扩，消费侧只认 'length'，其余按瞬态型）
         */
        finishReason?: string;
        /** 末次 chat 尝试的 thinking 字符数（reasoning_content 累计；无思考模型恒 0） */
        thinkingChars: number;
        /** 空响应结论前的 chat 尝试总数（1 = 首试即空；含空响应重试，重试属同一步内多次尝试） */
        attempts: number;
      };
    }
  | {
      /**
       * 输出预算截断且**已产出正文**（`finish_reason='length'` + 非空 content）
       *
       * 与 `empty_response` 分属两格：那里是「一个字都没吐出来」（用户一眼看出不对），
       * 这里是「吐了前几字就断了」——交付形态看着成立（轮仍以 complete 收场、有正文），
       * 最容易被当成完整汇报。真机症状即此格：长会话收尾的汇报只剩开头几个字。
       *
       * 落盘价值：轮状态判不出这件事（`complete` 与「被切一半的 complete」同态），
       * 消费方只有两条可靠路径——① 宿主据本证据在可见面提示「本轮不完整」；
       * ② 托管落定通知据本证据拦住「把切掉的报告当完整交付转述给上级」。
       * 不落则事后只能从「报告为什么这么短」反推，且重启即失忆。
       */
      type: 'output_truncated';
      /** 事件时刻（ISO 8601） */
      ts: string;
      /** 事件时刻是否会议轮（判据见类型注释） */
      meetingRound: boolean;
      payload: {
        /** 轮内第几次 LLM 迭代（定位截断发生在闭环什么位置） */
        iteration: number;
        /** 末次 chat 尝试回传的 finish_reason（本变体只为 'length' 落盘，保留原文便于复核） */
        finishReason?: string;
        /** 末次 chat 尝试的 thinking 字符数（思考吃满预算的首要嫌疑，与 empty_response 同口径） */
        thinkingChars: number;
        /** 截断点已产出的正文字符数（量「切掉了多少」的唯一量纲） */
        contentChars: number;
        /** 收场前的 chat 尝试总数（1 = 首试即截断；重试属同一步内多次尝试） */
        attempts: number;
      };
    }
  | {
      /**
       * 步数 / 迭代预算撞顶收尾（`stepBudget` 用尽），本轮以撞顶提示文本收场
       *
       * 与 `output_truncated` 是**两个因、同一后果**：交付没给完，而轮照样以 `complete` 收场。
       * 差别只在量纲——这里是「步数用尽」（思考-工具往返走到上限），那里是「输出预算用尽」。
       * 两因各自独立判定，展示层归为同一档「不完整」；**不得判失败**（术语锚点 §5.2：
       * `incomplete` 与 `failed` 互斥，撞顶是「没给完」不是错）。
       *
       * 落盘价值同 `output_truncated`：盘面 `Round.status` 分不出「跑到没劲」与「说完了」。
       */
      type: 'step_limit_reached';
      /** 事件时刻（ISO 8601） */
      ts: string;
      /** 事件时刻是否会议轮（判据见类型注释） */
      meetingRound: boolean;
      payload: {
        /** 撞顶时的轮内迭代序号（= 已用掉的步数，与 §1 step 同口径） */
        iteration: number;
        /** 实际撞的那条线（角色包 `stepBudget` > 0 时为它，否则 DEFAULT_MAX_ITERATIONS；不写死常量） */
        limit: number;
      };
    }
  | {
      /**
       * 本轮**不可交付**（空响应兜底 / 半截工具调用被丢 / 请求重试耗尽 / 流式中断降级）
       *
       * 与 `step_limit_reached` / `output_truncated` 是**两种量纲**：那两格是「交出了半截」
       * （轮仍以 `complete` 收场），本格是「没交出东西」（轮记 `interrupted`）。
       *
       * 落盘价值：`Round.status` 分不出「用户主动停的」与「内核没交出来的」——两者都是
       * `interrupted`。此前只能从 error 过程事件的文案反推（文案可被宿主本地化，等于没有判据）。
       * 有了本证据，`judgeRoundDelivery` 才能给出 `delivery-failed` 这一档，展示层才有资格
       * 说「这一轮没交付」而不是笼统的「异常中断」。
       */
      type: 'delivery_failed';
      /** 事件时刻（ISO 8601） */
      ts: string;
      /** 事件时刻是否会议轮（判据见类型注释） */
      meetingRound: boolean;
      payload: {
        /** 失败原因（四值，与 `deliveryFailureNotice` 的同名参数一一对应） */
        reason: RoundDeliveryFailureReason;
        /** 归因补充：降级请求的最后一次异常原文 / 被丢弃的半截调用条数（字符串形式） */
        detail?: string;
      };
    }
  | {
      /** read_file 台账替身回显命中（摘要顶替整读，防重拦截） */
      type: 'ledger_stub_echo';
      /** 事件时刻（ISO 8601） */
      ts: string;
      /** 事件时刻是否会议轮（判据见类型注释） */
      meetingRound: boolean;
      payload: {
        /** 被读文件路径（去重主体规范化前的原样路径） */
        path: string;
        /** 该文件已覆盖区间（裁决「误拦合法重读」vs「拦下规避性重读」的关键证据） */
        coverage: { coverStart: number; coverEnd: number; totalLines: number };
        /** 本次请求区间（offset/limit 缺省语义与 read_file handler 一致） */
        request: { offset?: number; limit?: number };
      };
    }
  | {
      /** read_dedup 护栏硬拦命中（同主体重复获取且结果仍在上下文；L2 精确判重兜底观测） */
      type: 'read_dedup_block';
      /** 事件时刻（ISO 8601） */
      ts: string;
      /** 事件时刻是否会议轮（判据见类型注释） */
      meetingRound: boolean;
      payload: {
        /** 被拦的工具名（read_file / list_dir / web_search / web_fetch / trace_summary / search_memories） */
        toolName: string;
        /**
         * 去重主体字段（存在才带）：定位 + read_file 区间 + list_dir 递归面，逐案裁决用。
         *
         * 字段形状真源 = **生产侧** `DedupSubject`（agent 层 toolResultCache）——本层**不镜像其清单**：
         * `memory → agent` 类型禁向（见 `backend_layers_rules.md`）使本层无法 import 该类型，故以开放式
         * 索引签名承载，由 loop 侧整体 spread 透传。`DedupSubject` 增字段随透传自动落盘，本层零同步。
         *
         * 零同步的两条代价（本层边界，改动上述透传写法时须一并考虑）：
         * - **键名拼写无编译保护**：索引签名接受任意 string 键，拼错（如 `toolname`）仍编译通过，
         *   落盘静默少一个字段；故消费侧按键名取值时须以生产侧 `DedupSubject` 为准。
         * - **透传 spread 顺序**：生产侧写法为 `{ toolName, ...subject }`，spread 在后——若 `DedupSubject`
         *   将来新增 `toolName` 字段，会**静默覆盖**这里的 `toolName`；增该字段时须同步调整透传顺序。
         */
        // 值类型须覆盖 `DedupSubject` 的全部字段类型（现含 boolean 的 list_dir `recursive`）：
        // 只加 string/number 字段可零同步，新增 boolean 等类型字段时须同步放宽此处
        [dedupField: string]: string | number | boolean | undefined;
      };
    }
  | {
      /**
       * web_search 执行结果留痕（SEARCH-QUALITY-1 P1-1：「搜不准」归因取证）
       *
       * 定位：结果质量争议的第一现场不在结果页，在 **query 本身**——旧台账只留「搜到什么」，
       * 没留「搜的是什么」，归因只能猜。本变体把 query/endpoint/count/titles 落进取证轨，
       * 复现争议时可直接对齐「模型问了什么 ⇄ 引擎回了什么」，裁决软引导/端点选择/解析缺陷。
       * 零结果（count=0）同样留痕——「没搜到」与「搜到了但不对」是同级的归因现场。
       */
      type: 'web_search_result';
      /** 事件时刻（ISO 8601） */
      ts: string;
      /** 事件时刻是否会议轮（判据见类型注释） */
      meetingRound: boolean;
      payload: {
        /**
         * 本次搜索的工具调用唯一 ID（= tool_start.payload.toolCallId）。
         *
         * 宿主渲染重放时据此把证据**唯一配对**回对应的 web_search 工具行，
         * 替代旧的「按 query 文本猜 + 行序消费」启发式（同 query 多次搜索 / 被硬拦
         * 的搜索会张冠李戴）。**可选**：旧持久化轮次的证据无此字段，缺失时宿主回退
         * query 游标启发式（保不带伤——历史轮不因此丢证据渲染）。
         */
        toolCallId?: string;
        /** LLM 实际发出的查询串（归因第一现场） */
        query: string;
        /** 实际服务的搜索后端（降级分型证据；提供方未打标时缺省） */
        endpoint?: string;
        /** 结果条数（0 = 零结果搜索；失败搜索亦为 0，由 `degraded` 区分两者） */
        count: number;
        /** 结果标题（净化 + 截断后）：定位「搜到了什么」的最小证据面（全量计数看 count） */
        titles: string[];
        /**
         * 本次搜索失败（`safeSearch` 降级记录承载），值恒 `true` 且单向。
         *
         * 为什么单列而不复用 `count` / `titles`：`count = 0` 兼「真零命中」与「搜索失败」
         * 两种情形，二者在归因裁决里结论**相反**（前者支持「确实没有」，后者不支持任何结论）。
         * 旧形态把失败表达为「一条 title 为『网络搜索暂不可用』的伪结果」，于是 `count = 1`
         * ⇒ 宿主证据块渲染成 `Results: 1`，把失败说成命中。故失败不进 count/titles，另置本字段。
         * **可选**：旧持久化轮次的证据无此字段 ⇒ 宿主按「未标记」渲染（保不带伤，历史轮不变）。
         */
        degraded?: true;
      };
    }
  | {
      /**
       * search_memories 命中明细留痕（MEM-EVENT-3：重放可重建的落盘副本）
       *
       * 定位：`memoryRecalled` 是**实时专属**事件（不进 processEvents），宿主重放历史轮时无数据源，
       * 命中明细整块消失——用户回看时「这次到底参考了哪几条记忆」永久不可考。本变体把
       * 同一份明细写进取证轨（Round.evidence 随轮落盘），与 web_search_result 同一条通道、
       * 同一处置：**实时面照旧走事件（即时可见），落盘面走证据（可回看）**，二者同源一次发射。
       *
       * 与 `memoryRecalled` 载荷的差异（刻意，不是漏项）：`count` 保留原值（发射时命中条数），
       * `hits` 全量（不截断——条数上限真源仍是 parseLimit 的 50，不另立证据侧常量）。
       *
       * ⚠ 未命中（hits 为空）不进本轨：内核 `memoryRecalled` 本身只在有命中时发射，
       * 证据轨不为「查了但没查到」造第二条路径（查询行为已在 tool_start/tool_result 可见）。
       */
      type: 'memory_hits';
      /** 事件时刻（ISO 8601） */
      ts: string;
      /** 事件时刻是否会议轮（判据见类型注释） */
      meetingRound: boolean;
      payload: {
        /**
         * 本次召回的 tool_call 唯一 ID（= tool_start.payload.toolCallId）。
         *
         * 宿主重放时据此把命中明细**唯一配对**回对应的 search_memories 工具行。
         * **可选**：旧内核（4.1.x 首版）不发该字段，缺失时宿主走轮次级兜底落位
         * （保不带伤——历史轮不因缺配对键而丢明细）。
         */
        toolCallId?: string;
        /** LLM 实际发出的检索词（与 web_search 的 query 同语义：归因第一现场） */
        query: string;
        /** 发射时命中条数（= hits.length，保留原字段供纯计数消费方） */
        count: number;
        /** 命中明细（记忆 id 全局唯一，兼宿主反馈寻址键）；contentPreview 可选 = 跨 dist 契约（4.x 载荷无） */
        hits: { id: string; name: string; source: string; contentPreview?: string }[];
      };
    };

/**
 * 问答闭环（Round）
 *
 * 设计约束：全局唯一 ID、包含一轮完整 User+AI 对话、独立于会话存储（可被多会话引用）、
 * **Append-only**（完成后不可修改，需"修改"则建新 Round）。
 */
export interface Round {
  /**
   * 全局唯一 ID（格式：round-{uuid}）
   *
   * 同时是记忆溯源的唯一锚点（`Memory.roundId` 指向此字段）与分叉操作的唯一引用。
   */
  id: string;

  userMessage: RoundMessage;

  /**
   * 本轮输入的来源标记（二值；缺省 `undefined` = 旧数据，读侧按 `'user'` 解释）
   *
   * - `'user'`：用户在宿主界面里发起；
   * - `'hosted'`：由托管通道发起（他人 / 服务端代发）。
   *
   * 为什么不放进 `RoundMessage`：一个 Round = 一次输入，origin 描述「这次输入由谁发起」；
   * 而 `RoundMessage` 还被 `interactiveInputs` 复用（同一轮内的补充 / 作答不是独立输入）。
   *
   * 零迁移：历史轮没有本字段，`undefined` 本身就是「用户输入」的事实，回填等于伪造。
   */
  origin?: 'user' | 'hosted';

  /**
   * 这一轮由谁派来（可选；缺省 = 非助手派发，或历史数据）
   *
   * 只在 `origin === 'hosted'` 时有意义：表达「这一轮是助手从哪条会话、以什么动作送进来的」。
   * - `from`：**创建者**会话 id（派发方 / 开会话方），不是本轮所属的目标会话；
   * - `via`：`'delegate'` = 派发到已有会话（`send_to_session`）；
   *          `'create'` = 助手新建会话后的首轮（`create_session`）。
   *
   * 只记**真的落了轮**的动作：被拒 / 超时 / 目标不存在不会走到建轮，因此天然不写本字段。
   *
   * 归属真相源唯一 = 本字段（跟着目标轮走，永久可反查）：凡是判断「谁派给谁」，
   * 一律反查本字段，宿主侧**不得另存归属台账**，也不得用宿主生命周期账本取代本字段。
   * 宿主派活账本（`dispatchLedger`）只记「受理 → 落定 / 悬空」的状态与时序，属另一维度；
   * 它可以抄一份调用方 / 目标 sid 作查询快照，但不得被任何归属判据读取。
   *
   * 零迁移：历史轮没有本字段，`undefined` 本身就是「不知道创建者」的事实，回填等于伪造。
   */
  dispatchedBy?: { from: string; via: 'delegate' | 'create' };

  /** AI 消息（pending 状态时可能为空） */
  assistantMessage?: RoundMessage;

  /**
   * 问答闭环内交互输入
   *
   * LLM 主动提问回答 / 用户中途补充（插话 / 暂停续跑输入）按时间序追加于此处，
   * 不因交互输入分裂出新问答闭环。assistantMessage 恒为闭环节点的最终回答；
   * 此数组仅承载用户侧交互输入，供重放渲染折叠的「用户提问 / 用户补充」块。
   */
  interactiveInputs?: RoundInteractiveInput[];

  /**
   * 在途提问快照（挂起前落盘，E2E-ASK-LOSS-1）
   *
   * 「AI 已提问、用户未答」窗口内崩溃，问题文本与候选选项仍可从盘上恢复。
   * 生命周期不变量与三个对称消费点见 `RoundPendingAsk` 注释；收场时由
   * appendInterrupted / appendFailed 转成 `kind:'unanswered'` 交互输入，终态轮不残留本字段。
   */
  pendingAsk?: RoundPendingAsk[];

  /**
   * 裁决证据（悬案取证轨）
   *
   * 空响应兜底 / 台账替身回显等「需事后裁决」的个案证据按时间序追加于此，
   * 供跨会话人工/抽样裁决（消费方非 UI 重放，不进 processEvents）。
   * 随 Round 整对象持久化；无证据的轮无此字段（零冗余）。
   */
  evidence?: RoundEvidenceEvent[];

  /**
   * 问答闭环内多段 assistant
   *
   * 闭环节点跨暂停-续跑时，前序 assistant 段（如主动提问、中断半截）
   * 入此数组，assistantMessage 恒为末段（最终回答）。普通单段问答轮无此字段
   * （零冗余：仅在 appendAssistant 重写已存在 assistantMessage 时产生）。
   */
  assistantLog?: RoundMessage[];

  status: RoundStatus;

  /** 创建时间（ISO 8601） */
  createdAt: string;

  /** 完成时间（ISO 8601，终态轮 complete / error / interrupted 有值） */
  completedAt?: string;

  /**
   * 过程事件（每轮 UI 状态重建真相源，可选）
   *
   * 与 assistantMessage 同在闭环完成时刻定型（Write-once），存储于同一 Round 文件——
   * 删 round 即删事件、分叉即共享、截断即覆盖。缺省仅因 pending 轮或旧数据无过程数据。
   */
  processEvents?: ProcessEvent[];

  /**
   * 本轮助手实际写成功的文件（主根相对、POSIX 分隔；可选）
   *
   * 语义边界：
   *   - 只记助手经写盘工具 / 脚本**实际改成功**的文件，不记用户手改与外部进程改动；
   *   - 只覆盖主工作区（`workspaceFolders[0]`，与宿主 tracker 的 projectRoot 同源），
   *     工作区外写入不入列（PC / 手机都无法经既有守卫打开）；
   *   - 是**轮收场那一刻的历史快照**，不是当前未确认改动的 live 真源
   *     （live 真源仍是宿主 `FileChangeTracker`，两者语义分开、允许不一致）。
   *
   * 零迁移：历史轮没有本字段，`undefined` 即「不知道」，不推测、不回填。
   * 空改动不落空数组（零冗余）；消费方按「缺省 / 空 ⇒ 不显示」处理。
   */
  changedFiles?: string[];
}

// ─── 问答闭环存储接口 ───────────────────────────────────

/**
 * 问答闭环存储接口 —— 宿主注入的 Round 持久化能力
 *
 * 设计原则：
 * 1. 同步语义（对齐 IMemoryStorage）
 * 2. 宿主实现：生产由宿主注入持久化存储（当前 vscode 宿主为 JSON 文件落地），测试用内存实现
 * 3. 可选方法：部分方法可由宿主选择性实现
 */
export interface IRoundStore {
  /**
   * 存储问答闭环（新增或更新）
   *
   * 原子性保证：
   * - pending → complete 的状态转换必须是原子操作
   * - 写入失败时不部分更新
   *
   * `opts.requireUnsettled`（可选，**只给收场入口**）：盘上已是终态即拒绝落盘。收场是
   * 幂等动作——两个窗口同时清扫 / 打捞同一残留轮时，后到的那份不得覆盖先到的（否则
   * `interactiveInputs` 的 `unanswered` 转化会叠两条、正文被第二份时间戳改写）。
   * ⚠️ `checkpoint` / 过程事件增量**不得**传：那些路径对已收场旧轮的「fresh 读 → 改 →
   * save」是设计内行为（`roundEventCheckpoint` 实证）。
   */
  save(round: Round, opts?: { readonly requireUnsettled?: boolean }): void;

  /**
   * 按 ID 获取问答闭环
   *
   * @param roundId - 全局唯一 Round ID
   * @returns Round 对象，不存在返回 null
   */
  getById(roundId: string): Round | null;

  /**
   * 批量获取问答闭环（按 ID 列表）
   *
   * 用途：会话加载时批量获取 Round，避免 N+1 查询
   *
   * @param roundIds - Round ID 数组
   * @returns Round 对象数组（按输入顺序）
   */
  getByIds(roundIds: string[]): Round[];

  /**
   * 列出所有问答闭环（用于调试和 GC）
   *
   * ⚠️ 生产环境慎用：全量遍历可能性能开销大
   */
  listAll(): Round[];

  /**
   * 删除问答闭环（物理删除，不可恢复）
   *
   * 🔴 调用方必须先确认该轮已不在任何会话的 `roundIds` 中（引用真源 = 会话集合）；
   * 本方法只负责物理层。
   * 宿主实现应移入 `.trash` 保留 7 天，而非直接抹除。
   *
   * @param roundId - 要删除的 Round ID
   * @returns 是否删除成功（不存在时返回 false）
   */
  delete(roundId: string): boolean;

  /**
   * 按状态列出问答闭环（用于 GC 和监控）
   *
   * @param status - Round 状态筛选
   * @returns 符合条件的 Round 数组
   */
  listByStatus?(status: RoundStatus): Round[];

  /**
   * 获取孤立的问答闭环列表
   *
   * 🔴 **判据 = 「不在任何会话的 `roundIds` 中」且 `createdAt` 超龄**；实现方必须现场派生
   * 引用集合（宿主经 `sessionStore.referencedIds()`）。
   * 未接入引用真源的实现一律返回空数组——宁可不回收，也不按过期计数误删。
   *
   * 用于 GC / 启动清扫的候选枚举（只出候选，不在本方法内删除）。
   *
   * @param minAgeMs - 最小存活时间（毫秒）：给「刚失去引用」的轮留后悔窗口
   * @returns 孤立 Round 数组
   */
  listOrphaned?(minAgeMs?: number): Round[];

  /**
   * 列出指定日期未收场（pending）的崩溃残留轮（step 原子落盘）。
   *
   * 用途：崩溃残留轮升级前的**只读中转**——崩溃发生在 appendAssistant 完成前时，宿主要靠它
   * 找回这些轮，再调 `MessageHistory.appendInterrupted` 收场为正常 stop turn。
   *
   * 语义约束（SSOT）：① **只读**——不登记会话、不改写 Round、不改变 appendAssistant 完成语义；
   * ② **不改变可见性判定**——轮是否已入会话由会话 `roundIds`（引用真源）表达，
   *    本方法不负责「让它可见」；
   * ③ 不改变生命周期——本方法只出候选；是否回收由 `listOrphaned`（引用集合派生）判定。
   *
   * @param date - YYYY-MM-DD **本地日期**（与会话 ID 日期同口径）：按本地日区间
   *   `[D 00:00, D+1 00:00)` 换算 UTC 后比较 createdAt，判据单点 = `isWithinLocalDay`
   *   （两道实现同源；前缀匹配在 UTC+8 凌晨窗口漏捞，E2E-TZ-SALVAGE-1）
   * @param limit - 最多返回条数，按 createdAt 降序（最新在前）；缺省不截断
   * @returns 中断残留 Round 数组（按 createdAt 倒序）
   */
  listInterruptedRecent?(date: string, limit?: number): Round[];
}

// ─── 辅助函数 ───────────────────────────────────────────

/** 生成 Round ID（格式：round-{uuid}） */
export function generateRoundId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `round-${crypto.randomUUID()}`;
  }
  // 降级方案：时间戳 + 随机数
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 10);
  return `round-${timestamp}${random}`;
}

/**
 * 生成消息 ID（格式：msg-{uuid}）
 */
export function generateMessageId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `msg-${crypto.randomUUID()}`;
  }
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 10);
  return `msg-${timestamp}${random}`;
}

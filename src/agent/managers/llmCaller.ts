/**
 * LLM 调用族 — 模型触碰面（重试 / 任务类型路由 / 流式分类）
 *
 * 本族的 loop 私有 state 触点**全是「可注入的协作者」**（metrics / strategy / contextManager /
 * tracer / opts），没有一个是「loop 自己的可变状态」，故经构造注入取值器（getter）取用即可，
 * 属「换位置仍自治」；而工具编排本体（`executeToolCalls`，多处写 loop 状态）不在此族。
 *
 * ## 两条不可回退的纪律
 *
 * 1. **必须传 getter 而非快照**：`strategy` / `provider` 均为运行时可热切换
 *    （`setStrategy` 浅合并新对象、`setProvider` 改 `opts.provider`），且
 *    `strategy.errorHandling` 在**重试循环体内**被读 3 次——传快照会在重试中途读到旧值。
 * 2. **`routeCache` 由 loop 持有并跨族共享**：它在**每轮 turn 入口**（`processUserInput`）
 *    被 `clear()`，而 turn 内单轮问答查表即中——若改为本类实例字段且调用方逐次新建实例，
 *    **每轮都重算路由**（跨轮缓存失效），而缓存的语义是「单轮内复用，跨轮重置」。故 Map 归
 *    loop，本类只经读写回调操作它。
 */

import type { LlmProvider, Message, ChatOptions } from '@/llm/provider.js';
import type { ProviderRouter, TaskType, LlmChunk } from '@/llm/types.js';
import type { AgentChunk, TextChunkStage } from '@/agent/types.js';
import { isSyntheticMessage } from '@/agent/types.js';
import type { ITracer } from '@/agent/tracer.js';
import { NOOP_TRACER, TRACE_SPANS } from '@/agent/tracer.js';
import { LOOP_CONSTANTS } from '@/agent/constants.js';
import { estimateToolsTokens } from '@/agent/contextManager.js';
import type { LoopMetrics } from '@/agent/managers/loopMetrics.js';
import { filterCallableToolCalls, auditToolCallPairing } from '@/agent/managers/toolCallHelpers.js';
import { isAbortError, isSignalAbortError, configError } from '@/utils/errors.js';
import { toError } from '@/utils/toError.js';
import { sha256Fingerprint } from '@/utils/hash.js';
import { safeSetTimeout } from '@/utils/safeTimer.js';
import { logger } from '@/logging/logger.js';

/** 上下文估算能力窄面（`ContextManager.estimateTokens`） */
export interface TokenEstimator {
  estimateTokens(messages: readonly Message[]): number;
}

/**
 * 截断型空响应的换策略纠正提示（一次性注入消息尾）：模型面向的协议级指令，
 * 与 degrade 降级文案同为内联中文常量——非 UI 文案，不进 UIMessages（宿主可覆盖面不膨胀）。
 */
const TRUNCATION_RECOVERY_HINT = '上一次回复因思考耗尽输出预算被截断，请直接给出结论或工具调用';

/**
 * 输入 token 估算偏差告警阈值（P1-2）。
 *
 * 实测输入 token ÷ 估算输入 token 超过该比值 → 估算器**显著低估**（高密度文本如代码 / JSON、
 * 或 tokenizer 密度与 3 字符/token 启发式偏离）。低估的后果：截断判定「没超」而服务端实际超窗
 * → 请求失败/静默截断。此前 `actualInputTokens` 有采集有透出却**零消费者** = 观测断链；
 * 本阈值把它接上消费者：超阈即 warn + span 属性（inputTokenEstimateRatio）持久化比值。
 */
const INPUT_TOKEN_DRIFT_ALERT_RATIO = 1.5;

/**
 * 多模型路由所需的 loop 侧能力子集。
 * 全部为**取值器 / 回调**而非值快照——保证热切换（`setProvider` / `setStrategy`）即时生效。
 */
export interface LlmCallerDeps {
  /** 运行时指标容器（loop 持有，引用共享；搬走不影响计数正确性） */
  readonly metrics: LoopMetrics;
  /** 当前 L2 策略。**必须是 getter**：`errorHandling` 在重试循环内被读 3 次 */
  readonly getStrategy: () => LlmCallerStrategyView;
  /** 当前 Provider。**必须是 getter**：`setProvider` 为热切换 */
  readonly getProvider: () => LlmProvider;
  /** 任务类型路由回调；未注入时走固定 Provider */
  readonly getProviderRouter: () => ProviderRouter | undefined;
  /** 路由缓存读（Map 归 loop 持有，见文件头纪律 2） */
  readonly getCachedProvider: (taskType: TaskType) => LlmProvider | undefined;
  /** 路由缓存写 */
  readonly setCachedProvider: (taskType: TaskType, provider: LlmProvider) => void;
  /** 上下文管理器（token 估算） */
  readonly contextManager: TokenEstimator;
  /** 追踪器 */
  readonly tracer: ITracer;
  /** 本闭环是否已执行过工具。**必须是 getter**：同一 turn 内会被 set true */
  readonly hasToolExecutedThisTurn: () => boolean;
}

/** `LlmCaller` 实际读取的策略字段（避免整体依赖 `L2RuntimeStrategy` 造成接口面膨胀） */
export interface LlmCallerStrategyView {
  /** 出错处理：'stop' 立即抛出 / 'degrade' 降级为已生成文本 / 其余走重试 */
  readonly errorHandling: string;
  /** 'manual' → 强制低推理深度（provider 支持时） */
  readonly multiStepReasoning: string;
  /** 'fixed' → 跳过路由，固定用默认 Provider */
  readonly providerRouting: string;
}

/** LLM 调用结果（loop 侧消费者：`_callAndRoute` / `handleToolCalls` / `handleAskUser` /
 *  `handleTextResponse`，均在本族之外，故为导出类型） */
export interface LlmCallResult {
  fullContent: string;
  toolCalls: Message['toolCalls'];
  aborted: boolean;
  /**
   * 文本通道剥离缓冲：工具轮叙述文本（本闭环已执行过工具后的整条消息文本，
   * 或收到 toolCalls 信号后后续/同条的 content）累积于此。结果路由据此发射
   * narrate 事件，不进回答正文；纯文本闭环（无工具史）正文保持按流式实时 yield。
   */
  pendingNarrate: string;
  /**
   * 本轮正文是否曾逐字流式 yield（工具闭环内延迟分类的消息未 yield → false）。
   * 结果路由据此在纯文本/中断路径补发整段 text，避免缓冲文本对 UI 不可见。
   */
  textStreamed: boolean;
  /**
   * 回抽：本闭环内逐字流式 yield 进正文区的**原文**（stage='answer'）。
   *
   * 首轮（无工具史）消息级分类前无法预判工具轮 → 文本已实时流式进正文；一旦收到 toolCalls，
   * 结果路由据此发 `narrate.withdrawn` 告知消费者「该段其实属过程叙述，先撤回再渲染」。
   * 纯文本闭环（正文即最终交付）与工具闭环内延迟分类路径（未 yield）恒为空串。
   */
  streamedText: string;
  /**
   * 末次 chat 尝试回传的 finish_reason（诊断分型证据）。
   * `'length'` = 输出预算截断（思考/生成吃满上限），loop 据此把空响应判「截断型」；
   * 中转不回传则 undefined = 按「瞬态型」降级（降级不劣化，维持现状文案）。
   */
  finishReason?: LlmChunk['finishReason'];
  /**
   * 本轮被丢弃的半截 tool_calls 总数（provider 上报的**结构化失败事实**，不靠正文推测）。
   * 两个来源：`finish_reason='length'` 时参数累积器里还有未完成的调用；流无 `[DONE]` /
   * `finish_reason` 直接 EOF 且累积器非空。有值即「模型本想调用工具但调用丢了」，
   * 子会话据此报 failed，不得当成正常收尾。
   */
  droppedToolCalls?: number;
  /** 末次 chat 尝试的 thinking 字符数（reasoning_content 增量累计；无思考模型恒 0。重试重置，取末次口径） */
  thinkingChars: number;
  /** 收场前的 chat 尝试总数（1 = 首试即收场；空响应重试累加。重试属同一步内的多次尝试，非多个 step） */
  attempts: number;
  /**
   * 本次结果是降级产物，不是模型的正常交付：
   * - `kind='request-failed'`：重试耗尽后由内核生成固定不可用提示；
   * - `kind='stream-interrupted'`：流式中途异常，按 degrade 策略保留已生成的部分正文。
   * 缺省 = 正常收到模型响应。loop 据此落失败事实，禁止宿主匹配降级文案。
   */
  degraded?: {
    /** 降级发生的位置：请求重试耗尽 / 流式已开始后中断 */
    kind: 'request-failed' | 'stream-interrupted';
    /** 最后一次异常的原始信息，供失败归因与历史留痕（不参与展示文案匹配） */
    error: string;
  };
}

/**
 * 确定当前回合任务类型（多模型路由）：含代码块→code；长文本(>500字符)→reasoning；其余→simple
 *
 * 纯函数（零 state 触点），独立导出便于单测与复用。
 */
export function determineTaskType(messages: readonly Message[]): TaskType {
  // 从后向前取最近 N 条 user 消息作为检测窗口（多轮对话中真正含代码的请求可能不在最后一条）
  const recentUserContents: string[] = [];
  for (
    let i = messages.length - 1;
    i >= 0 && recentUserContents.length < LOOP_CONSTANTS.TASK_TYPE_WINDOW;
    i--
  ) {
    // 合成消息（如 read_image 的出站附图消息）不是用户意图，不参与路由判据：
    // 一条超长的合成消息会把 simple 拉成 reasoning（且没有测试会红）。判据与合成面共用
    // `isSyntheticMessage`，禁各写一份。
    if (messages[i]?.role === 'user' && !isSyntheticMessage(messages[i]!)) {
      recentUserContents.push(messages[i]!.content ?? '');
    }
  }

  // 代码相关关键词检测：窗口内任一条含代码块标记 → code（避免含代码请求被后续追问稀释误判）
  if (recentUserContents.some((c) => /```(?:ts|js|py|go|rust|java|css|html|sql)\b/i.test(c))) {
    return 'code';
  }
  // 长文本复杂推理判定（以最近一条 user 消息反映当前轮意图；阈值归入 LOOP_CONSTANTS）
  const lastContent = recentUserContents[0] ?? '';
  if (lastContent.length > LOOP_CONSTANTS.REASONING_INPUT_CHARS) {
    return 'reasoning';
  }
  return 'simple';
}

/** LLM 调用执行器：多模型路由 + 指数退避重试 + 流式文本通道分类 */
export class LlmCaller {
  constructor(private readonly deps: LlmCallerDeps) {}

  /**
   * 多模型路由：按任务类型选 Provider；单轮内缓存同一 taskType 结果，避免重复路由计算。
   * 三分支收敛：strategy='fixed' → 默认 Provider；有 providerRouter → 路由 + 缓存；否则 fallback 默认。
   */
  resolveProvider(safeMessages: readonly Message[]): LlmProvider {
    if (this.deps.getStrategy().providerRouting === 'fixed') {
      return this.deps.getProvider();
    }
    const router = this.deps.getProviderRouter();
    if (router) {
      const taskType = determineTaskType(safeMessages);
      const cached = this.deps.getCachedProvider(taskType);
      if (cached) return cached;
      const routed = router(taskType);
      this.deps.setCachedProvider(taskType, routed);
      return routed;
    }
    return this.deps.getProvider();
  }

  /**
   * 调用 LLM（带指数退避重试，仅在流式输出前失败时重试；流式已开始则直接上抛，因用户已看到部分结果）。
   * 经 providerRouter 按任务类型路由到对应 Provider。
   */
  async *callWithRetry(
    safeMessages: readonly Message[],
    chatOpts: ChatOptions,
    signal: AbortSignal | undefined,
    iteration: number,
    /** 流式文本阶段标识（默认正常交付 'answer'；自审查应答由调用方传 'self_review'） */
    stage: TextChunkStage = 'answer',
  ): AsyncGenerator<AgentChunk, LlmCallResult, unknown> {
    const { metrics, contextManager, tracer } = this.deps;
    let fullContent = '';
    let toolCalls: Message['toolCalls'] = undefined;
    let streamStarted = false;
    let lastError: Error | null = null;
    let aborted = false;
    // 文本通道剥离：是否已进入「工具调用轮」（收到 toolCalls 信号后后续 text 均属叙述）
    let isToolCallTurn = false;
    // 叙述累积：工具轮 text（同条 content + 信号后的后续 content），route 时作为 narrate 发射
    let pendingNarrate = '';
    /** 本轮是否曾逐字流式 yield 过正文（纯文本闭环逐字；工具闭环延迟分类则全程 false） */
    let textStreamed = false;
    /** 回抽：已流式 yield 进正文的原文（供工具轮撤回；见 LlmCallResult.streamedText） */
    let streamedText = '';
    /** 末次 chat 尝试的 finish_reason（诊断分型证据：'length' = 输出预算截断） */
    let finishReason: LlmChunk['finishReason'] = undefined;
    /** 本闭环被丢弃的半截 tool_calls 总数（结构化事实；随重试重置，取末次尝试口径） */
    let droppedToolCalls = 0;
    /** 末次 chat 尝试的 thinking 字符数（诊断证据：截断型常伴随思考吃满输出预算） */
    let thinkingChars = 0;
    /** 实际进行过的 chat 尝试计数（attempt 为 for 作用域变量、出循环不可见；此计数器全程可读） */
    let attemptsMade = 0;
    /** 截断型换策略标记（粘性）：空响应且 finish_reason='length' 后置真，后续尝试全程降推理深度 + 携带纠正提示 */
    let truncatedRetry = false;
    // 消息级延迟分类：本闭环已执行过工具（toolExecutedThisTurn）后，
    // 后续 LLM 消息的文本整段缓冲到消息结束再分类——工具轮 → narrate（含信号前全文），
    // 纯文本 → 由路由补发 text。单轮问答/首轮（无工具史）保持逐字流式，不受影响。
    const deferTextToMessageEnd = this.deps.hasToolExecutedThisTurn();

    // 将 AbortSignal 与超时传入 provider，确保 fetch 与 SSE 流读取能被及时中断（用户取消/超时）
    const effectiveOpts: ChatOptions = {
      ...chatOpts,
      signal,
      timeoutMs: LOOP_CONSTANTS.LLM_TIMEOUT_MS,
    };

    // multiStepReasoning='manual' → 强制低推理深度（若 Provider 支持）
    if (this.deps.getStrategy().multiStepReasoning === 'manual') {
      effectiveOpts.reasoning_effort = 'low';
    }

    // 多模型路由：按任务类型选 Provider（resolveProvider，含缓存）
    const effectiveProvider = this.resolveProvider(safeMessages);

    // 工具 schema 也是本次请求的输入载荷（opts.tools 原样进请求体 `body.tools` / 文本化网关
    // 拼进 system prompt）：估算输入必须含它，否则漂移比值与累计 token 系统性偏低
    // （桌面 DSK-009 / 内核 TOKEN-ESTIMATE-TOOLS-1）。单点估算 = contextManager.estimateToolsTokens。
    const toolsTokens = estimateToolsTokens(effectiveOpts.tools);

    // LLM 调用 Span（涵盖重试循环）
    const llmSpan = tracer.startSpan(TRACE_SPANS.LLM_CALL, {
      model: effectiveProvider.name,
      messageCount: safeMessages.length,
      iteration,
    });
    llmSpan.setAttribute('inputTokens', contextManager.estimateTokens(safeMessages) + toolsTokens);

    // 一级入口门禁（方案 §5.6 / R8-1）：读**路由后** provider 的 supportsVision（不是 opts.provider 快照）。
    // 含图片附件但路由到的模型未声明支持视觉 ⇒ fail-closed 阻断，避免图片静默发给不支持的模型导致裸 400 / 烧钱。
    const hasAttachments = safeMessages.some((m) => m.attachments?.length);
    if (hasAttachments && !effectiveProvider.supportsVision) {
      const cause = `当前模型「${effectiveProvider.name}」未声明支持图片输入（supportsVision=false）`;
      logger.warn({ provider: effectiveProvider.name }, `入口门禁拒绝：${cause}`);
      llmSpan.recordException(new Error(`入口门禁拒绝：${cause}`));
      llmSpan.end();
      // 文案纪律（跨层）：这里是**内核**报错，宿主可能是 VS Code / MCP / CLI 中的任意一个，
      // 内核不知道也不该知道「界面上有没有那个复选框」——写「请在设置面板勾选…」就是替宿主承诺。
      // 故诉求只写到「需要一个已声明支持图片输入的模型」为止；具体在哪勾，由宿主各自承接。
      throw configError(
        '当前模型不支持图片输入',
        `${cause}；请改用已声明支持图片输入的模型（supportsVision=true），或移除图片附件后重试。`,
        ['改用已声明支持图片输入的模型', '移除图片附件后重试'],
      );
    }

    // 记录"模型看到了什么"的系统提示指纹（只记 hash 不记内容，可观测性职责；仅真实 Tracer 时计算避免热路径开销）
    if (tracer !== NOOP_TRACER) {
      const systemPrompt = safeMessages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n');
      llmSpan.setAttribute('systemPromptHash', sha256Fingerprint(systemPrompt));

      // 观测：记录「本次实际下发给模型的工具名清单」（真源 = tasks/待完成任务.md · LLM-TOOLSNAPSHOT-1）。
      // 取真实下发载荷 effectiveOpts.tools，不取暴露面列表——无工具通道时为空集，照记 "[]"，
      // 与「完全没记录」可区分。纯观测：不参与任何判据 / 不改行为 / 不加闸 / 不加 UI。
      const toolNames = effectiveOpts.tools?.map((t) => t.function.name) ?? [];
      llmSpan.setAttribute('llmToolNames', JSON.stringify(toolNames));
    }

    // ─── 发送边界守卫 ───
    // 坏批次（assistant.tool_calls 未成形）绝不上线路：在发往前拦截、fail-fast。
    // 健康态散点已按构造保证成形，故此处**健康态恒零命中**；
    // 命中 = 某散点回归（内核 bug 信号），须响亮暴露而非静默吞/重试（坏批次重试无益且掩盖根因），
    // 故抛**非临时错误**，经 loop（processUserInput rethrow）外显到宿主出错面，止损本轮 token。
    const pairingViolations = auditToolCallPairing(safeMessages);
    if (pairingViolations.length > 0) {
      metrics.llmPairingGuardFires++;
      const cause = pairingViolations.map((v) => `${v.kind}:${v.toolCallId}`).join(', ');
      logger.error(
        { violations: pairingViolations, messageCount: safeMessages.length },
        `发送边界守卫拒绝：tool_call 批次成形违规（${cause}），将不发送本请求（= 构造期散点回归）`,
      );
      llmSpan.recordException(new Error(`发送边界守卫拒绝：${cause}`));
      llmSpan.end();
      throw new Error(`发送边界守卫拒绝：tool_call 批次成形违规（${cause}）`);
    }

    for (let attempt = 0; attempt <= LOOP_CONSTANTS.MAX_LLM_RETRIES; attempt++) {
      // 每次重试前检查是否已被取消（用户点击停止）
      if (signal?.aborted) {
        aborted = true;
        break;
      }

      if (attempt > 0) {
        yield* this.waitForRetryWithAbort(attempt, lastError, signal);
        // 重试后重置流式状态，避免沿用上次的累积输出
        fullContent = '';
        toolCalls = undefined;
        pendingNarrate = '';
        streamedText = '';
        isToolCallTurn = false;
        // 诊断证据同口径重置：finishReason/thinkingChars 取末次尝试值（与结果路由读到的收场同源）
        finishReason = undefined;
        thinkingChars = 0;
        droppedToolCalls = 0;
        if (signal?.aborted) {
          aborted = true;
          break;
        }
      }

      try {
        attemptsMade++;
        metrics.llmCallCount++;
        const estimatedInputTokens = contextManager.estimateTokens(safeMessages) + toolsTokens;
        metrics.totalInputTokens += estimatedInputTokens;

        // 截断型换策略（双轨，方案 T2）：①降推理深度已在下方 empty 分支随 truncatedRetry 置入
        // effectiveOpts.reasoning_effort='low'（复用 multiStepReasoning='manual' 既有转达通道，
        // provider 支持才生效）；②纠正提示注入消息尾（提示保底——reasoning_effort 被中转无视
        // 也不劣化，模型仍收到「直接给结论或工具调用」的指令）。**每请求恰一条**：requestMessages
        // 每次从 safeMessages 重建、提示不进历史，多轮重试恒 1 条（一次性 = 不堆叠，非只注首次）。
        const requestMessages: Message[] = [...safeMessages]; // 浅拷贝为可变数组，避免类型断言（readonly → 可变）
        if (truncatedRetry) {
          requestMessages.push({ role: 'system', content: TRUNCATION_RECOVERY_HINT });
        }
        // P1-2：估算/实测偏差告警（每次调用至多一次，防多 chunk 重复刷屏）
        let inputDriftWarned = false;
        for await (const chunk of effectiveProvider.chat(requestMessages, effectiveOpts)) {
          streamStarted = true;
          if (signal?.aborted) {
            aborted = true;
            break;
          }
          // 捕获实际 API token 用量（Provider 支持 usage 时）
          if (chunk.usage) {
            metrics.actualInputTokens += chunk.usage.inputTokens;
            metrics.actualOutputTokens += chunk.usage.outputTokens;
            llmSpan.setAttribute('actualInputTokens', chunk.usage.inputTokens);
            llmSpan.setAttribute('actualOutputTokens', chunk.usage.outputTokens);
            // P1-2：实测输入 token 相对估算的偏差告警（低估方向超阈即报，接通 actualInputTokens 消费者）
            if (!inputDriftWarned && estimatedInputTokens > 0 && chunk.usage.inputTokens > 0) {
              inputDriftWarned = true;
              const ratio = chunk.usage.inputTokens / estimatedInputTokens;
              llmSpan.setAttribute('inputTokenEstimateRatio', ratio);
              if (ratio > INPUT_TOKEN_DRIFT_ALERT_RATIO) {
                logger.warn(
                  {
                    estimatedInputTokens,
                    actualInputTokens: chunk.usage.inputTokens,
                    ratio,
                  },
                  '输入 token 估算显著低估（实测 > 估算 × 阈值）：估算器对高密度文本可能失准，' +
                    '截断判定或将滞后（判定未超而实际超窗）',
                );
              }
            }
          }
          // 诊断证据采集（末次口径）：finish_reason 随尾 chunk 回传（末条覆盖为准），
          // thinking 字符数按增量累计——空响应分型（截断/瞬态）的裁决依据
          if (chunk.finishReason) finishReason = chunk.finishReason;
          // 结构化失败事实透传：provider 丢弃了半截 tool_calls（length 截断 / EOF 断流）
          if (chunk.droppedToolCalls) droppedToolCalls += chunk.droppedToolCalls;
          if (chunk.thought) thinkingChars += chunk.thought.length;
          if (chunk.content) {
            fullContent += chunk.content;
            // 文本通道剥离：① 工具闭环内消息整段缓冲（deferTextToMessageEnd）；
            // ② 工具轮（已见 toolCalls 信号或同条携带）的文本归叙述缓冲，不进回答正文。
            // ③ 纯文本闭环保持流式实时 yield（stage 供宿主自审查分段）。
            if (deferTextToMessageEnd || isToolCallTurn || chunk.toolCalls?.length) {
              pendingNarrate += chunk.content;
            } else {
              textStreamed = true;
              streamedText += chunk.content;
              yield { type: 'text', content: chunk.content, stage };
            }
          }
          // 模型思考内容（thought）：实时透传展示，**永不拼入 fullContent**（CoT 防护，双轨隔离——
          // 正文轨与记忆轨不碰 thought，仅展示轨消费）。增量片段，宿主自行累积。命名用 thought
          // 避开多模型路由任务 TaskType='reasoning' 与 ProcessEvent 既有相位 'thinking'。
          if (chunk.thought) {
            yield { type: 'thought', content: chunk.thought };
          }
          // 工具意图预告：tool_call name 成形即透传，宿主提前渲染「准备中」工具行。
          // 瞬态展示轨：不落 ProcessEvent（宿主侧据此不 emitEvent）；id 可能为空串（provider 未发）
          if (chunk.partialToolCall) {
            yield {
              type: 'tool_pending',
              toolCallId: chunk.partialToolCall.id || undefined,
              name: chunk.partialToolCall.name,
            };
          }
          if (chunk.toolCalls) {
            // 只收可发出的调用：模型偶发的「只有 id、无 function 载荷」条目若写入历史，下一次
            // 请求必被服务端以 400 拒绝。丢弃在**写入历史之前**，故 assistant.tool_calls 与随后
            // 逐项回填的 tool 消息仍同源同长（配对不变量不破）；整批皆非法时 toolCalls 保持
            // undefined，自然落回既有纯文本路径（无需新分支）。
            const callable = filterCallableToolCalls(chunk.toolCalls);
            if (callable.length > 0) {
              toolCalls = [...(toolCalls ?? []), ...callable];
            }
            // 文本分流按**原始** chunk 置位：叙述归类不因丢弃而改变
            isToolCallTurn = true;
          }
        }
        // 成功时累计输出 token
        metrics.totalOutputTokens += contextManager.estimateTokens([
          { role: 'assistant', content: fullContent },
        ]);
        // 空响应重试（真机空响应一次定生死，不入重试）：
        // 若 for await 正常结束后无论内容是否空都 `break` 跳出，空响应（200 但 0 token 的
        // provider 瞬态抽风）直接落到 loop 的英文兜底文案，用户被迫重发——与「网络错误会重试」
        // 不对称。此处在未耗尽重试次数时把「全空结果」视为一次失败，`continue` 走既有 retry
        // 退避（attempt++ → waitForRetryWithAbort + 重置流式状态），给瞬态一次纠偏机会。
        // 耗尽仍空则照常 break，交 loop 兜底。不把「模型拒绝/静默空」错当合法产出反复重试。
        const isEmptyResponse =
          !aborted &&
          !fullContent &&
          !pendingNarrate &&
          !streamedText &&
          (!toolCalls || toolCalls.length === 0);
        if (isEmptyResponse && attempt < LOOP_CONSTANTS.MAX_LLM_RETRIES) {
          lastError = new Error('LLM 返回空响应');
          // 截断型判定（末次 finish_reason）：'length' = 思考/生成吃满输出预算——同参重试必再炸
          // （真机 3 连空实证），换策略重试（双轨见上方 requestMessages 注释），粘性至收场；
          // 无 finishReason（中转不回传）= 瞬态型 → 维持同参重试（降级不劣化）
          if (finishReason === 'length') {
            truncatedRetry = true;
            effectiveOpts.reasoning_effort = 'low';
          }
          continue;
        }
        // 截断救回计数（诚实信号族，镜像 emptyResponseCount）：曾判截断换策略、本次收场非空
        // = 双轨救回成功——救回轮正文是真实产出（不影响成功收尾），但「曾发生截断」只在此留痕
        // （empty_response 证据只在最终仍空时落）。每 call 恒 ≤1（粘性标记单调，成功即收场）。
        // 早退路径（degrade 降级文案 / 抛错 / aborted）不经此点，不计入——降级文本非模型产出。
        // aborted 显式排除（真机修正）：`isEmptyResponse` 判据以 `!aborted` 为前提，用户中止时
        // 它恒为 false ⇒ 「truncatedRetry && !isEmptyResponse」会把**用户放弃**误记为救回成功
        //（真机 round-1790686368607：全程无正文/无工具产出却 recov=1）。救回 = 模型的真实产出，
        // 中止 = 未有产出，两者分类互斥，故此处补 `!aborted` 兑现注释声明的纪律。
        if (truncatedRetry && !aborted && !isEmptyResponse) {
          metrics.truncationRecoveryCount++;
        }
        break;
      } catch (err) {
        const e = toError(err);
        lastError = e;

        // 中止错误语义分裂（假中断守卫）：
        //  - signal（宿主 / 插话控制器合并信号）已被 abort → 外部中止（用户停 / 超时 / 宿主退出），
        //    触因由 abortStopReasonOf 单点判定，不重试直接退出；
        //  - signal 未被 abort 却捕获中止错误 → provider/网络层内部中断（连接被抽断/代理异常），
        //    并非外部中止；抛出以示「连接中断」，避免内核谎报为「用户取消了对话」。
        if (isAbortError(err) || isSignalAbortError(err, signal)) {
          if (signal?.aborted) {
            aborted = true;
            break;
          }
          logger.warn(
            { err: e },
            'LLM 请求被非用户取消原因中止（host signal 未 abort），判为连接中断',
          );
          llmSpan.recordException(e);
          llmSpan.end();
          throw e;
        }

        // errorHandling='stop' → 立即抛出，不重试（热切换安全：每处重读 getter）
        if (this.deps.getStrategy().errorHandling === 'stop') {
          llmSpan.recordException(e);
          llmSpan.end();
          throw lastError;
        }

        if (streamStarted) {
          // 流式已开始输出，不能重试（用户已看到部分结果）；'degrade' 降级为已生成文本
          if (this.deps.getStrategy().errorHandling === 'degrade') {
            logger.warn({ err: e }, 'LLM 流式中途失败，降级为已生成的文本内容');
            llmSpan.end();
            return {
              fullContent,
              pendingNarrate,
              streamedText,
              toolCalls: undefined,
              aborted: false,
              textStreamed,
              finishReason,
              droppedToolCalls,
              thinkingChars,
              attempts: attemptsMade,
              degraded: { kind: 'stream-interrupted', error: e.message },
            };
          }
          llmSpan.recordException(e);
          llmSpan.end();
          throw lastError;
        }
        if (attempt >= LOOP_CONSTANTS.MAX_LLM_RETRIES) {
          // 重试次数耗尽；'degrade' 降级为纯文本回复
          if (this.deps.getStrategy().errorHandling === 'degrade') {
            const degradedMsg = '抱歉，AI 服务暂时不可用，请稍后重试。';
            logger.warn({ err: e }, 'LLM 重试耗尽，降级回复');
            llmSpan.end();
            return {
              fullContent: degradedMsg,
              pendingNarrate,
              streamedText,
              toolCalls: undefined,
              aborted: false,
              textStreamed,
              finishReason,
              droppedToolCalls,
              thinkingChars,
              attempts: attemptsMade,
              degraded: { kind: 'request-failed', error: e.message },
            };
          }
          llmSpan.recordException(e);
          llmSpan.end();
          throw lastError;
        }
        // 流式开始前失败可继续重试（超时/网络错误）
      }
    }

    if (aborted) {
      llmSpan.end();
      return {
        fullContent,
        pendingNarrate,
        streamedText,
        toolCalls,
        aborted: true,
        textStreamed,
        finishReason,
        droppedToolCalls,
        thinkingChars,
        attempts: attemptsMade,
      };
    }

    llmSpan.end();
    return {
      fullContent,
      pendingNarrate,
      streamedText,
      toolCalls,
      aborted: false,
      textStreamed,
      finishReason,
      droppedToolCalls,
      thinkingChars,
      attempts: attemptsMade,
    };
  }

  /**
   * 重试延迟 + abort 支持：发射 retry chunk，等待指数退避延迟（支持中途 abort）；
   * 调用方在延迟后自行检查 signal.aborted 决定是否退出重试循环
   */
  async *waitForRetryWithAbort(
    attempt: number,
    lastError: Error | null,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<AgentChunk, void, unknown> {
    const delay = LOOP_CONSTANTS.RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1);
    logger.warn({ attempt, delay, error: lastError?.message }, 'LLM 调用失败，重试中');
    yield {
      type: 'retry',
      attempt,
      maxRetries: LOOP_CONSTANTS.MAX_LLM_RETRIES,
      delayMs: delay,
      error: lastError?.message ?? 'unknown error',
    };
    await new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const timeoutId = safeSetTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, delay);
      const onAbort = () => {
        clearTimeout(timeoutId);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

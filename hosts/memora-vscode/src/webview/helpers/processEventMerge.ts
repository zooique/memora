/**
 * 过程事件 / 指标段级合并（纯函数）
 *
 * 外置出处：HOST-SPLIT-1 切片（2026-10-31，自 chatPanel 纯合并域抽出）。
 * 抽出的判据只有一条：**无 this 依赖**——两个函数只做纯变换、不读存储、不持状态，
 * 因此可以离开面板类单独单测；落盘仍由调用方决定（本模块不碰 store）。
 *
 * 三条调用面共用同一合并语义：
 * ① step 边界原子检查点（checkpointRound）
 * ② 流尾最终落盘（consumeFlow）
 * ③ 运行时 live 重放（buildLiveTurnFromBuffer）
 *
 * @module processEventMerge
 */
import type { ProcessEvent, ProcessMetricsPayload } from '@zooique/memora';
import { countToolFailures } from './processFlowModel.js';

/** 流前累计指标快照（字段与 agent.getMetrics() 的对应计数同源） */
export interface FlowMetricsBaseline {
  in: number;
  out: number;
  unparsed: number;
  emptyResp: number;
  truncRecover: number;
}

/** 流末累计指标（只取本函数消费的字段，禁止面板再手算第二份差量） */
export interface FlowMetricsTotals {
  llm: {
    totalInputTokens: number;
    totalOutputTokens: number;
    emptyResponseCount: number;
    truncationRecoveryCount: number;
  };
  tools: { unparsedToolIntentCount: number };
}

/** 本段流结束时的指标输入 */
export interface FlowMetricsInput {
  /** 本段耗时（毫秒） */
  durationMs: number;
  /** 流前累计快照 */
  before: FlowMetricsBaseline;
  /** 流末累计值 */
  now: FlowMetricsTotals;
  /** 本流各轮已累积的过程事件（工具失败数从中读取） */
  events: readonly ProcessEvent[];
  /** 盘面优先、缺轮流内兜底后的成功态 */
  success: boolean;
  /**
   * 盘面轮的「交付是否完整」（证据面，内核 `judgeRoundDelivery` 求值）
   *
   * 缺省 = 盘面缺轮 / 未求值：旧数据与缺轮兜底路径不伪造该信号（`success` 仍按旧口径）。
   */
  deliveryComplete?: boolean;
}

/**
 * 构造一条流尾 metrics 事件载荷
 *
 * 纯函数外置：面板只负责取累计指标差量与成功态；工具失败口径与可选计数字段集中在此，
 * 避免收场段为拼对象堆出超长函数。字段语义与 mergeMetricsPayload 的段级求和一致。
 */
export function buildFlowMetricsPayload(input: FlowMetricsInput): ProcessMetricsPayload {
  const { before, now } = input;
  // 累计计数可能因会话重建 / 计数清零而回退：差量钳到 0，不能向盘面写负数。
  const delta = (current: number, baseline: number): number => Math.max(0, current - baseline);
  return {
    durationMs: input.durationMs,
    tokenIn: delta(now.llm.totalInputTokens, before.in),
    tokenOut: delta(now.llm.totalOutputTokens, before.out),
    // 普通工具失败排除策略拦截；delegate_task 只计 failed（四态口径见 countToolFailures）。
    toolFailureCount: countToolFailures(input.events),
    unparsedToolIntentCount: delta(now.tools.unparsedToolIntentCount, before.unparsed),
    emptyResponseCount: delta(now.llm.emptyResponseCount, before.emptyResp),
    truncationRecoveryCount: delta(now.llm.truncationRecoveryCount, before.truncRecover),
    success: input.success,
    ...(input.deliveryComplete === undefined ? {} : { deliveryComplete: input.deliveryComplete }),
  };
}

/**
 * metrics 同轮段级合并（多流续跑防丢失）
 *
 * 一次 turn 可能分多段流完成（软暂停续跑 / ask 回答后续跑等）——每段流尾各自 emit 一条
 * metrics（段级增量：本段耗时 / token diff / 本段工具失败数）。旧实现把 prior 的 metrics
 * 恒剔除 → 前段全部指标丢失，回合终态只剩末段（如前段 7 次工具失败被静默清零）。
 * 本助手把前段与末段求和成一条（零 schema 变更）；`success` 取末段值——其语义是
 * 「这段流程跑完了没有」，终局收尾状态以最后一段为准（中间段 false = 曾中断，非终局）。
 *
 * 可选字段（unparsedToolIntentCount / emptyResponseCount / truncationRecoveryCount）：
 * 任一段携带即求和（缺段按 0），两段都缺则保持缺省——不伪造旧数据没有的信号面。
 */
export function mergeMetricsPayload(
  prior: ProcessMetricsPayload,
  fresh: ProcessMetricsPayload,
): ProcessMetricsPayload {
  return {
    durationMs: prior.durationMs + fresh.durationMs,
    tokenIn: prior.tokenIn + fresh.tokenIn,
    tokenOut: prior.tokenOut + fresh.tokenOut,
    toolFailureCount: prior.toolFailureCount + fresh.toolFailureCount,
    success: fresh.success,
    // 交付完整性同理取末段：续跑后的终局是否给完，只有最后一段的盘面能答
    ...(fresh.deliveryComplete === undefined
      ? prior.deliveryComplete === undefined
        ? {}
        : { deliveryComplete: prior.deliveryComplete }
      : { deliveryComplete: fresh.deliveryComplete }),
    ...(prior.unparsedToolIntentCount !== undefined || fresh.unparsedToolIntentCount !== undefined
      ? {
          unparsedToolIntentCount:
            (prior.unparsedToolIntentCount ?? 0) + (fresh.unparsedToolIntentCount ?? 0),
        }
      : {}),
    ...(prior.emptyResponseCount !== undefined || fresh.emptyResponseCount !== undefined
      ? {
          emptyResponseCount: (prior.emptyResponseCount ?? 0) + (fresh.emptyResponseCount ?? 0),
        }
      : {}),
    ...(prior.truncationRecoveryCount !== undefined || fresh.truncationRecoveryCount !== undefined
      ? {
          truncationRecoveryCount:
            (prior.truncationRecoveryCount ?? 0) + (fresh.truncationRecoveryCount ?? 0),
        }
      : {}),
  };
}

/**
 * 按 seq 幂等合并过程事件（SSOT 单一合并语义）
 *
 * step 检查点与流尾完成共用本函数，避免两份合并逻辑漂移。幂等性只对过程事件成立：
 * `_processSeq` 单调且全局唯一，step 检查点已写入的增量流尾重合并不会重复追加、保序；
 * metrics 是段级求和（见 mergeMetricsPayload），**不可对同一份 fresh 重复调用**。
 *
 * 合并规则：
 * - 终态净化：prior 中旧流 aborted 恒剔除——终局终态恒为末流。
 * - metrics 同轮合并：prior 与 incoming 同轮各有 metrics（多流续跑）时求和成单条
 *   （mergeMetricsPayload：计数求和、success 取末段），前段指标不再被静默丢弃；
 *   incoming 无 metrics 时保留 prior metrics（代码侧理由见 `base` 过滤处）。
 * - 身份去重：**prior 里确实含 meta** 时剔除 incoming 的 meta——身份保留既有那份，
 *   续跑不重复身份；prior 无 meta（检查点只有过程事件）时保留 incoming meta（身份不丢）。
 * - 幂等去重：incoming 中 seq 已写入的丢弃（跨流不重叠，seq 全局唯一）。
 *
 * @param prior Round 既有 processEvents（前流/上次检查点产物，可为空）
 * @param incoming 本流当前已累积事件（含刚 emit 的 plan_item_boundary / 末轮 metrics）
 * @returns 合并后数组（不改写存储，落盘由调用方决定）
 */
export function mergeProcessEvents(
  prior: ProcessEvent[],
  incoming: ProcessEvent[],
): ProcessEvent[] {
  // metrics 同轮合并：incoming 带末段 metrics 且 prior 也有前段 metrics → 并入 incoming 单条
  const incomingMetrics = incoming.find(
    (e): e is Extract<ProcessEvent, { type: 'metrics' }> => e.type === 'metrics',
  );
  const priorMetrics = prior.find(
    (e): e is Extract<ProcessEvent, { type: 'metrics' }> => e.type === 'metrics',
  );
  const effectiveIncoming =
    incomingMetrics && priorMetrics
      ? incoming.map((e) =>
          e === incomingMetrics
            ? { ...e, payload: mergeMetricsPayload(priorMetrics.payload, e.payload) }
            : e,
        )
      : incoming;
  // 终态净化：旧流 aborted 剔除（终态恒为末流）；前段 metrics 已并入 incoming 时同样剔除
  // （防双计）；incoming 无 metrics 的检查点路径保留 prior metrics（不丢前段指标）
  const base = prior.filter(
    (e) => e.type !== 'aborted' && !(e.type === 'metrics' && incomingMetrics !== undefined),
  );
  // 身份去重：**prior 确实含 meta** 才剔 incoming 的 meta——身份保留既有那份，续跑不重复身份。
  // 判据须按「有身份」而非「prior 非空」：检查点可能只含过程事件（无 meta），
  // 旧写法 `prior.length > 0` 会把 incoming 唯一的身份事件剔掉 ⇒ 重放轮失去角色名（真机症状 3）。
  const freshIncoming = prior.some((e) => e.type === 'meta')
    ? effectiveIncoming.filter((e) => e.type !== 'meta')
    : effectiveIncoming;
  // 幂等去重：seq 全局唯一，incoming 中已写入的丢弃；fresh 恒在 base 之后（seq 单调保序）
  const have = new Set(base.map((e) => e.seq));
  const fresh = freshIncoming.filter((e) => !have.has(e.seq));
  return [...base, ...fresh];
}

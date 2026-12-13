/**
 * turn 投影层纯函数 —— 运行时 / 重放共用同一形状
 *
 * 设计源：docs/architecture/turn-runtime-render-ssot.md
 *
 * 职责边界（只做投影，不做编排）：
 *   - `toRoundView`：把运行时累积的「当前轮」投影为 `RoundView`（与落盘 Round 同形状）。
 *   - `deriveTurnState`：把宿主侧散落的状态信号（会话级 `streaming` / paused / pausePending /
 *     pendingQuestions / 最近轮）**折叠为单一 `TurnState` 枚举**——这是「五条状态消息」的收口点。
 * 边界：无 postMessage / DOM / 宿主编排；唯一运行期依赖是内核纯函数 `isRoundSettled`
 * （纯函数、无 I/O），对外仍是纯函数，便于单测与变异验证。
 */

import { isRoundSettled, type RoundStatus } from '@zooique/memora';
import type { PendingQuestionDto, RoundView, TurnState } from './protocol.js';

/**
 * 运行时「当前轮」累积态（宿主侧持有；对应内核一轮问答闭环的生长中状态）
 *
 * 它是 `toRoundView` 的**输入**，不是落盘 `Round` 的近似副本：投影时由 `toRoundView` 把
 * `roundId` 改名成 `id`，补齐 `assistantLog` / `status` / `createdAt` / `completedAt` /
 * `assistantMessage` / `live`，并把 `streamingText` 折成末段 `assistantMessage`。
 */
export interface LiveRoundState {
  /** 本轮 roundId（内核 chunk 携带，与落盘 Round.id 同源） */
  roundId: string;
  /**
   * 本轮输入来源标记（宿主发送时即已知；缺省 = 用户输入）
   *
   * 必须随 live 一起透出：否则 resume 合并时 live 缺 origin 会把盘上的 origin 抹掉。
   */
  origin?: RoundView['origin'];
  /**
   * 派发归属（谁派来 / 派发还是新建；缺省 = 非助手派发）
   *
   * 与 origin 同批透出：宿主派发起流时即已知，随 live 投影带给 `RoundView`；
   * resume 续跑轮缺省时由 `mergeLiveRound` 从落盘轮补，避免合并抹掉盘上归属。
   */
  dispatchedBy?: RoundView['dispatchedBy'];
  /** 本轮用户输入（宿主在发送时即已知，无需等内核回传） */
  userMessage: RoundView['userMessage'];
  /** 问答闭环内交互输入（补充 / 提问回答，按时间序追加） */
  interactiveInputs?: RoundView['interactiveInputs'];
  /** 过程事件（流式期间逐步累积，与落盘 processEvents 同形） */
  processEvents?: RoundView['processEvents'];
  /** 流式正文（尚未落盘；收场后由内核写入 assistantMessage） */
  streamingText?: string;
}

/**
 * 运行时当前轮 → `RoundView`（`live: true`）
 *
 * 流式正文作为末段 `assistantMessage` 投影，使运行时与重放**共用同一个渲染入参形状**；
 * 收场后落盘版本（`live` 缺省）自然替换它。
 */
export function toRoundView(live: LiveRoundState, status: RoundStatus = 'pending'): RoundView {
  const hasText = (live.streamingText ?? '').length > 0;
  return {
    id: live.roundId,
    // 来源标记条件展开：缺省时不多出一个 `origin: undefined` 键（全等断言按形状对拍）
    ...(live.origin ? { origin: live.origin } : {}),
    // 派发归属条件展开：同 origin 手法，缺省时不多出 undefined 键
    ...(live.dispatchedBy ? { dispatchedBy: live.dispatchedBy } : {}),
    userMessage: live.userMessage,
    interactiveInputs: live.interactiveInputs,
    assistantLog: undefined,
    status,
    createdAt: live.userMessage.timestamp,
    completedAt: undefined,
    processEvents: live.processEvents,
    assistantMessage: hasText
      ? {
          id: `live-${live.roundId}`,
          role: 'assistant',
          content: live.streamingText!,
          timestamp: live.userMessage.timestamp,
        }
      : undefined,
    live: true,
  };
}

/** 状态折叠入参（宿主侧现有信号的**只读快照**，不含任何判据） */
export interface TurnStateInput {
  /** 是否有流在运行（宿主会话级运行态 `streaming`） */
  streaming: boolean;
  /** 会话状态机是否已真正挂起（内核 `sessionManager.status === 'paused'`） */
  paused: boolean;
  /** 暂停申请在途（step 边界未到，尚未真正挂起） */
  pausePending?: boolean;
  /** 在途提问（ask_user 待答；非空即 ask 挂起） */
  pendingQuestions?: readonly PendingQuestionDto[];
  /** 运行时当前轮（running 态需要 roundId） */
  liveRoundId?: string;
  /** 最近一轮（settled 态需要 roundId + status） */
  lastRound?: { id: string; status: RoundStatus };
}

/**
 * 折叠为单一 `TurnState`（替代 status / paused / pause_pending 信号）
 *
 * 判定顺序（**刻意的**，改动前先看单测）：
 *  ① ask 挂起 → ② 已挂起 pause → ③ 暂停申请在途（「站台等车」= 用户心智上的已暂停）
 *  → ④ 运行中 → ⑤ 已收场 → ⑥ 空闲
 *
 * 收场判据**直接引用内核 `isRoundSettled`**（唯一真理源），本文件不复制判据——
 * 复制一份 `status === 'complete' || status === 'interrupted'` 就是第二套判据。
 */
export function deriveTurnState(input: TurnStateInput): TurnState {
  const questions = input.pendingQuestions ?? [];
  // ① 在途提问
  // 判据从「paused && questions>0」放宽为「questions 非空即 ask」——**不依赖 paused**。
  // 原因：ask_user 的提问是「LLM 调工具 → 内核 emit questionPending → 随后 yield paused chunk」，
  // 提问那一刻会话状态器尚未置 paused（宿主 postTurnUpdate 读 sessionManager.status）。若判据
  // 硬绑 paused，webview 切到 turn_update.state 后提问卡渲染会**延迟一个 chunk 边界**（劣化）。
  // ask 域在途提问（`askCoordinator` 的 `_pending`）生命周期保证语义成立：宿主仅在
  // 事件回调与流尾兜底两处全量写（chatPanel 的 onPendingQuestion / consumeFlow 兜底），
  // 回答与超时整体清空（`answerInput` / `handleAskTimeout`）——非空即「待答在途」，与 paused 无关。
  if (questions.length > 0) {
    return {
      phase: 'waiting',
      reason: 'ask',
      questions: [...questions],
    };
  }
  if (input.paused) {
    return { phase: 'waiting', reason: 'pause' };
  }
  if (input.pausePending) {
    return {
      phase: 'waiting',
      reason: 'pause',
      pausePending: true,
    };
  }
  if (input.streaming) {
    // 有流在跑即 running（不要求 liveRoundId 证据——流起始投影时首个 chunk 未到、
    // roundId 尚不可知，如实缺省而非造假占位；`TurnState.running.roundId` 因此可选）。
    // ⚠ 顺序依赖：paused / pausePending 判定在前，此处只兜「既非挂起也非申请在途」
    // 的纯运行态；三角色（ask / pause / 申请在途）不在此分支。
    return {
      phase: 'running',
      roundId: input.liveRoundId,
    };
  }
  if (input.lastRound && isRoundSettled(input.lastRound.status)) {
    return { phase: 'settled', roundId: input.lastRound.id, status: input.lastRound.status };
  }
  return { phase: 'idle' };
}

/**
 * 运行时当前轮的「未定型」形态：`userMessage` 可能尚不可知。
 *
 * 为什么需要它：`resumeExecution` 各形态**不开新轮**（续同一轮、不分裂），宿主手上没有该轮的
 * 开轮输入——只有落盘历史里有。故合并前允许 `userMessage` 缺省，由 `mergeLiveRound` 补；
 * 而 `toRoundView` 仍要求定型的 `LiveRoundState`（必填 userMessage）——**类型上区分
 * 「可能缺」与「已确保有」，不用 `as` 断言把不确定性抹掉**。
 */
export type PendingLiveRound = Omit<LiveRoundState, 'userMessage'> & {
  userMessage?: RoundView['userMessage'];
};

/** 问答输入按稳定 id 合并：保留盘上顺序，同 id 以 live 的较新快照原位更新。 */
function mergeInteractiveInputs(
  prior: RoundView['interactiveInputs'],
  incoming: NonNullable<RoundView['interactiveInputs']>,
): RoundView['interactiveInputs'] {
  if (!prior?.length) return incoming;
  const merged = [...prior];
  const indices = new Map(prior.map((input, index) => [input.id, index]));
  for (const input of incoming) {
    const index = indices.get(input.id);
    if (index === undefined) {
      indices.set(input.id, merged.length);
      merged.push(input);
    } else {
      merged[index] = input;
    }
  }
  return merged;
}

/**
 * 把运行时当前轮并入落盘历史
 *
 * 合并规则（按 `id` 定位，不另立判据）：
 *   - 历史中已有同 id 轮 → **原位替换**为 live 版本（live 更完整：含尚未落盘的流式正文与增量过程事件）。
 *     原位而非追加，保证轮序不因合并而漂移。
 *   - 历史中无该轮 → 追加到末尾（新轮尚未落盘，如 `chat()` 开的新轮）。
 *   - **拿不到 `userMessage`**（既无显式 seed，历史中也没有该轮）→ 整轮不并入。
 *     这是「半残数据比不投更危险」的取舍：缺开轮输入的轮渲染不出用户气泡，
 *     且会让「运行时投影」与「重放投影」在字段层面对不上。宁可少一轮，不投坏一轮。
 *
 * @param history 落盘历史轮（持久化的渲染真相源）
 * @param live 运行时当前轮（缺省 = 无 live，原样返回 history，零开销）
 */
export function mergeLiveRound(history: RoundView[], live?: PendingLiveRound): RoundView[] {
  if (!live) return history;
  const idx = history.findIndex((r) => r.id === live.roundId);
  const existing = idx >= 0 ? history[idx] : undefined;
  const userMessage = live.userMessage ?? existing?.userMessage;
  if (!userMessage) return history;
  // 来源标记合并：live 未带时沿用盘上值（resume 续跑轮不带 seed，不能让合并抹掉 origin）
  const origin = live.origin ?? existing?.origin;
  // 派发归属合并：同 origin 手法——live 未带时沿用盘上值，避免 resume 合并抹掉落盘归属
  const dispatchedBy = live.dispatchedBy ?? existing?.dispatchedBy;
  // 每轮文件改动清单合并：同一手法——live 不产该字段（它由落盘快照承载），
  // 必须沿用盘上值；否则收场快照会用 live 投影原位覆盖，字段被掩盖到「切会话重放才出现」。
  let view = toRoundView(
    {
      ...live,
      userMessage,
      ...(origin ? { origin } : {}),
      ...(dispatchedBy ? { dispatchedBy } : {}),
    },
    existing?.status ?? 'pending',
  );
  if (existing) {
    // toRoundView 只表达运行时增量；live 未携带的持久字段不能用 undefined 覆盖 existing。
    // 典型：ask 回答已落盘后续跑，replay+live 重建若丢掉 interactiveInputs，问答行即时消失。
    view = {
      ...view,
      createdAt: existing.createdAt,
      // undefined = 本流没带事件，保留盘上；数组（含空数组）= 调用方已构造完整投影，按 live 替换。
      processEvents: live.processEvents ?? existing.processEvents,
      interactiveInputs:
        live.interactiveInputs === undefined
          ? existing.interactiveInputs
          : mergeInteractiveInputs(existing.interactiveInputs, live.interactiveInputs),
      // 仅 undefined 表示「本流尚无正文」；空串是显式撤回/清空，不得复活旧 assistantMessage。
      assistantMessage:
        live.streamingText === undefined ? existing.assistantMessage : view.assistantMessage,
    };
    if (existing.assistantLog !== undefined) view.assistantLog = existing.assistantLog;
    if (existing.completedAt !== undefined) view.completedAt = existing.completedAt;
    if (existing.evidence !== undefined) view.evidence = existing.evidence;
    if (existing.changedFiles) {
      // 条件展开：缺省时不多出 undefined 键（与 toRoundView 的 origin 同款，供形状断言）
      view.changedFiles = existing.changedFiles;
    }
  }
  if (idx < 0) return [...history, view];
  const next = [...history];
  next[idx] = view;
  return next;
}

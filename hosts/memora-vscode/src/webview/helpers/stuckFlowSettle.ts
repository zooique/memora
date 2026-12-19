/**
 * 停止看门狗的强制收场（`STOP-HARD-1`，决策见 ADR-048）
 *
 * 场景：用户点了停止、abort 已经发出，但内核卡在**不可中断点**（没把 signal 传下去的
 * fetch、子进程、同步长任务），三秒过去界面还停在运行态。abort 只是"请求内核在下一个
 * await 点退出"，退出靠内核自觉；没有这个兜底，「点停止没反应」就没有终局。
 *
 * 本模块只做两件事，都不碰数据面：
 *   ① `settleStuckFlow`：把可见面推到「已停止」并复位运行态；
 *   ② 强制收场身份簿：真流之后才退出时，流尾靠它认出"展示帧已经发过"，跳过重复投递。
 *
 * 为什么外置而不留在面板：面板行数贴着 `max-lines` 基线，且这段逻辑与面板其余职责
 * （会话、渲染、快照）没有耦合——只需要运行态 + 四个投递闭包。
 */
/**
 * 本模块需要的运行态窄投影（结构化类型：面板的 SessionRuntimeState 与运行控制域的
 * 投影都能直接传入，不为了复用而把两份类型硬并成一个）
 */
export interface StuckRuntime {
  streaming: boolean;
  abortController?: AbortController;
  /** live 缓冲只读一轮标识（没有缓冲 = 还没有轮可归属） */
  liveBuffer?: { currentRoundKey?: string };
  stopWatchdog?: ReturnType<typeof setTimeout>;
  /** 已被强制收场的那一轮 controller（流尾据此跳过重复展示帧） */
  forceSettledController?: AbortController;
}

/**
 * 释放一条已收场流的运行态把手（controller / live 缓冲 / 停止看门狗）
 *
 * 三个清理写在同一处：它们的清理条件相同（「仍是本轮的那一份」），拆开写就是三份
 * 易漂移的判据。`keepBuffer` 服务软暂停（保留现场待续跑，半截正文不能丢）。
 */
export function releaseFlowHandles(
  runtime: StuckRuntime,
  controller: AbortController,
  liveBuffer: unknown,
  keepBuffer: boolean,
): void {
  if (!keepBuffer && (runtime.liveBuffer as unknown) === liveBuffer) runtime.liveBuffer = undefined;
  if (runtime.abortController === controller) runtime.abortController = undefined;
  disposeStopWatchdog(runtime);
}

/** 强制收场的投递面（由面板注入，本模块不持有任何会话知识） */
export interface StuckFlowSettleEffects {
  /** 轮级收场（有轮 id 才发；webview 据此渲染「已停止」底栏并回填 roundId） */
  interrupted: (roundId: string) => void;
  /** 骨架归位（`status:done`，幂等帧） */
  done: () => void;
  /** 相位重算（`turn_update`，按钮矩阵真源） */
  turnUpdate: () => void;
  /** 会话列表「运行中」标识复位 */
  refreshActivity: () => void;
  /** 强制停止留痕（error 级：这不是用户的正常停止，是内核没响应） */
  notice: (message: string) => void;
}

/** 拆掉看门狗（流已收场就该退场；放在 consumeFlow 的 finally 才不会被 abort 提前拆掉） */
export function disposeStopWatchdog(runtime: StuckRuntime): void {
  if (runtime.stopWatchdog) {
    clearTimeout(runtime.stopWatchdog);
    runtime.stopWatchdog = undefined;
  }
}

/**
 * 强制收场一场卡住的流
 *
 * 只做「可见面归位 + 运行态复位」，**不跑** `consumeFlow` 的收尾流水（checkpoint、托管
 * 收场、归属回填都需要活流上下文，只能由流尾做）。真流若之后自己退出，流尾通过
 * `takeForceSettled` 认出本函数已发过展示帧，跳过重复投递、照旧补数据面。
 *
 * @param runtime 目标会话的运行态（同会话恒同一对象，引用相等）
 * @param effects 投递闭包
 * @param noticeText 强制停止的提示文案（已本地化）
 * @returns 是否真的收了一场（false = 期间流已自行收场）
 */
export function settleStuckFlow(
  runtime: StuckRuntime,
  effects: StuckFlowSettleEffects,
  noticeText: string,
  sessionId = '',
): boolean {
  if (!runtime.streaming) return false;
  // 轮 id 与 controller 必须先取（复位后就没了）：轮 id 供 interruption 帧归属，
  // controller 作「这一轮已被强制收场」的身份令牌，供流尾去重
  const roundId = runtime.liveBuffer?.currentRoundKey;
  const controller = runtime.abortController;
  if (controller) runtime.forceSettledController = controller;
  // 运行态复位：界面不再"看起来在跑"，后续输入按新轮走（不继承这条僵死的流）
  runtime.streaming = false;
  runtime.abortController = undefined;
  runtime.liveBuffer = undefined;
  disposeStopWatchdog(runtime);
  effects.refreshActivity();
  if (roundId) effects.interrupted(roundId);
  effects.done();
  effects.turnUpdate();
  effects.notice(noticeText);
  console.warn('Memora 停止看门狗触发：内核未在时限内退出，已强制收场', sessionId, roundId);
  return true;
}

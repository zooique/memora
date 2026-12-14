/**
 * 正常收场分支的 done 解锁门（`consumeFlow` 收场段同域外置）
 *
 * 为什么单独成模块：这段逻辑不是「推一条 status:done」这么简单——它要在摘要落盘与
 * UI 解锁之间竞速，还要在回调脱离流上下文后重新判会话归属。留在面板里既撑爆
 * `max-lines`，又让「哪一层负责防串台」看不清。整体外置后面板只留一次装配调用，
 * 判据与不变量全在本模块（行为由 `chatPanelSummaryFailure.test.ts` 从面板层钉死）。
 *
 * 三条不变量（MEM-1 / 交互提醒沿革）：
 *   1. 只解锁一次：事件与超时谁先到谁生效，另一路被 `resolved` 挡掉；
 *   2. 对称解绑：`agent.on` 注册的是持久 handler（非 `.once`），事件路径与超时路径
 *      **都**必须 `off`，否则每轮正常收场遗留一个 handler；
 *   3. 摘要失败不静默：`success:false` 走宿主既有错误级 notice 单通道；后台会话不弹到
 *      当前界面，但仍留 console 痕迹（四面不可见正是 MEM-1 的原始缺陷）。
 *
 * 归属判据全部由调用方注入函数值，本模块不读任何面板字段：回调触发在流上下文之外，
 * 直接读「当前会话」会把后台会话的摘要结果投到用户此刻看的界面上。
 */
export interface SummaryDoneSource {
  on(
    event: 'roundSummaryGenerated',
    handler: (info: { roundId: string; success: boolean }) => void,
  ): unknown;
  off(
    event: 'roundSummaryGenerated',
    handler: (info: { roundId: string; success: boolean }) => void,
  ): unknown;
}

export interface SummaryDoneGateDeps {
  /** 本流归属会话（回调脱离流上下文后仍按它判后台留痕） */
  sessionId: string;
  /** 本流 runtime.streaming：新轮已起就跳过旧轮解锁，防跨轮竞态 */
  isStreaming: () => boolean;
  /** 该会话此刻是否有视图在看（无视图不白投） */
  viewsMayShow: () => boolean;
  /** 推送 status:done */
  postDone: () => void;
  /** 错误级 notice（摘要失败唯一允许出口） */
  postErrorNotice: (message: string) => void;
  /** 后台会话失败留痕（不打扰当前界面，但不静默吞） */
  warnBackground: (sessionId: string) => void;
  /** 回调触发时是否仍是当前会话 */
  isCurrentSession: () => boolean;
  /** 摘要失败文案（由面板以 `l10n.t('…')` 字面量注入：nls 键面扫描只认源码字面量，
   *  常量搬进 helper 会让 bundle 里的既有键变成孤儿键） */
  summaryFailureText: string;
  /** 摘要事件不来的兜底等待（默认 5s，正常事件很快到达） */
  timeoutMs?: number;
}

/** 摘要迟迟不来时的兜底等待：防 done 长时间悬在 thinking 态 */
export const SUMMARY_DONE_TIMEOUT_MS = 5_000;

export function armSummaryDoneGate(source: SummaryDoneSource, deps: SummaryDoneGateDeps): void {
  const timeoutMs = deps.timeoutMs ?? SUMMARY_DONE_TIMEOUT_MS;
  let resolved = false;
  /** 解锁回调：本会话 streaming / 无视图两道门都过，才真正放行 done */
  const unlockDone = (): void => {
    if (resolved) return;
    resolved = true;
    if (deps.isStreaming()) return;
    if (!deps.viewsMayShow()) return;
    deps.postDone();
  };
  const timeoutHandle = setTimeout(() => {
    // 超时也手动解绑：.once 只在触发时自动解绑，超时不触发会遗留 handler
    source.off('roundSummaryGenerated', onSummary);
    unlockDone();
  }, timeoutMs);
  const onSummary = (info: { roundId: string; success: boolean }): void => {
    clearTimeout(timeoutHandle);
    // 与超时分支对称解绑：事件路径同样要 off，否则每轮累积一个 handler
    source.off('roundSummaryGenerated', onSummary);
    if (!info.success) {
      if (deps.isCurrentSession()) {
        deps.postErrorNotice(deps.summaryFailureText);
      } else {
        deps.warnBackground(deps.sessionId);
      }
    }
    unlockDone();
  };
  source.on('roundSummaryGenerated', onSummary);
}

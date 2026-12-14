/**
 * 「补到本轮」可用性判据（INPUT-DUAL-TRACK-1 · A3/A5/A7，A8 后用于排队条目上的补充键）
 *
 * 为什么单独成模块：判据必须复用内核 `isRoundSettled` 单点（F5），而 webview 不能 import
 * 内核包——若把判据放 webview 就要复述 `complete`/`interrupted` 枚举，等于第二份终态真源。
 * 故宿主算一次布尔随 turn_update 下发，本模块是宿主侧唯一算法点，且可直接单测。
 *
 * 消费面（A8 收敛后）：输入框旁不再有独立补充键，本布尔只控制**排队记录上**的补充键显隐。
 * ⚠️ 与 `sendInput` 的相位守卫**同向但不同源**：本判据读盘面 `isRoundSettled`，守卫读
 * `runtime.streaming` / `isWaiting`。两者在「盘面未收场而运行时已不在流」（崩溃重放 /
 * 视图重建后盘面仍 pending）的窗口会分叉——那时键可点、实际会开新轮。刻意不合并：
 * 按钮若依赖运行时瞬态，暂停 / ask 期会误藏；发送若依赖盘面，崩溃残留轮会误判为「还在跑」。
 *
 * 三条拍板：
 *   - A3：仅最近轮未收场（`!isRoundSettled`）时可用；不取 `streaming`（ask/pause/confirm 期
 *     恒 false）、不取 `isTargetTakenOver`（托管轮恒 false），两者都会误藏；
 *   - A5：ask 挂起态禁用——`answerQuestion` 按序一对一，补充写当前轮会撞作答序；
 *     暂停态同样不显，沿用既有 resume 输入（不动清单）；
 *   - A7：confirm-pending **不排除**——远程相位矩阵的 `interject` 在该相位为 ALLOW，
 *     写进内核队列等审批后消费。
 */
import { isRoundSettled } from '@zooique/memora';
import type { RoundView, TurnState } from '../../shared/protocol.js';

export function canSupplementNow(rounds: readonly RoundView[], state: TurnState): boolean {
  const last = rounds[rounds.length - 1];
  // 无轮 = 没有「本轮」可补；已收场 = 该走默认档开新轮。
  if (!last || isRoundSettled(last.status)) return false;
  if (
    state.phase === 'waiting' &&
    'reason' in state &&
    (state.reason === 'ask' || state.reason === 'pause')
  ) {
    return false;
  }
  return true;
}

/**
 * 「补到本轮」可用性判据（INPUT-DUAL-TRACK-1 · A3/A5/A7，A8 后用于排队条目上的补充键）
 *
 * 为什么单独成模块：判据必须复用内核 `isRoundSettled` 单点（F5），而 webview 不能 import
 * 内核包——若把判据放 webview 就要复述 `complete`/`interrupted` 枚举，等于第二份终态真源。
 * 故宿主算一次布尔随 turn_update 下发，本模块是宿主侧唯一算法点，且可直接单测。
 *
 * 消费面（A8 收敛后）：输入框旁不再有独立补充键，本布尔只控制**排队记录上**的补充键显隐；
 * 同一布尔也是宿主 `sendInput` 相位守卫的前置 —— 按钮显隐与真实可写性同源。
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

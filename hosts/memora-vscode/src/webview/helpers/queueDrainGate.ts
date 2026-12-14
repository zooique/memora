/**
 * 默认档「收场后自动发新轮」的触发判据（纯函数，不持状态、不发消息）
 *
 * 为什么要独立判据：钩子必须区分「本轮终态收场」与「`runFlow` 退出」——ask 挂起 /
 * 软暂停时 `runFlow` 同样退出（`consumeFlow` 在 paused 处 break），按退出触发会在等待态
 * 误发新轮（方案 §2.2 / A2）。判据收口在此，副作用（出队 + `sendInput` 发新轮）由面板执行。
 *
 * 三关约束：
 * - SSOT：盘面终态只用内核 `isRoundSettled`，不自写 `status === 'done'` / `failed`（F1）；
 * - 两把锁（F8）：调用方须在本判据为真后、`_lockFinalizer.onStreamEnd` 归还面板锁前执行；
 * - 失败保留（F3）：出队发新轮撞 `assertNotBusy` 时不 commit，文本留在队列顺延安全点。
 */
import { isRoundSettled, type RoundStatus } from '@zooique/memora';

/** 收场判据输入（全部是 runFlow 收场段的现成局部变量） */
export interface QueueDrainInput {
  /** 本轮盘面状态（缺失 = 盘读异常，不得触发） */
  status: RoundStatus | undefined;
  /** 是否本轮被 controller.abort（停止 / 切轮中断） */
  aborted: boolean;
  /** 是否软暂停收场（可续跑，不是终态） */
  pausedOnPurpose: boolean;
  /** 队列是否有待发条目（空则无需触发） */
  hasQueued: boolean;
}

/**
 * 是否触发「收场后自动发新轮」
 *
 * 四项全真才触发：盘面已收场 ∧ 非 abort ∧ 非软暂停 ∧ 队列非空。
 * 注意 `aborted` 与 `pausedOnPurpose` 两态下盘面 status 也可能是 settled（中断轮落
 * `interrupted`），但这两态是「叫停 / 等待」，不是「问答闭环正常完成」——不触发。
 */
export function shouldDrainQueue(input: QueueDrainInput): boolean {
  if (!input.hasQueued) return false;
  if (input.aborted || input.pausedOnPurpose) return false;
  return input.status !== undefined && isRoundSettled(input.status);
}

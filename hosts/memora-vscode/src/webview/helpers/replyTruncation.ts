/**
 * 「本轮正文不完整」判据（OUTPUT-TRUNC-VISIBLE-1 + ROUND-INCOMPLETE-TERMINUS-1）
 *
 * 两因，同一后果：交付没给完，而轮仍以 `complete` 收场、终态仍显示「已完成」。
 *  - `output_truncated`：输出预算用尽，说了前几字就被切断（真机症状 = 长会话收尾的汇报只剩开头）；
 *  - `step_limit_reached`：步数 / 迭代预算用尽，跑到没劲没收尾（真机症状 = 该收尾时只剩一句
 *    「达到最大迭代」提示，正文停在半途）。
 *
 * 判据唯一 = 内核落盘的裁决证据（随 `done.evidence` 下发）。**不按正文长度猜、不看 status**：
 * 正常短回答会被误判，而两种预算耗尽在盘面上与「说完了」同态（术语锚点 §5.2）。两因归同一档
 * 「不完整」，但**不判失败**——撞顶是没给完，不是错。
 *
 * 为什么外置成纯函数：判据要给「实时收场」「落定通知」「将来的重放面」三处共用；`chatView.ts`
 * 已顶到 `max-lines` 上限，判据留在视图里既无法单测、也塞不进文件。
 */
import type { Round } from '@zooique/memora';

/** 不完整的两因（**互斥**：同一轮要么文本收尾时被截断、要么循环跑满撞顶，不会两者都产） */
export type ReplyIncompleteness = 'truncated' | 'step_limit';

/**
 * 本轮正文是否不完整，以及因何不完整
 *
 * 入参类型取 `Round['evidence']`（而非另造形状）：`done.evidence` 的协议类型是
 * `RoundView['evidence']`，而 `RoundView` 是 `Round` 的 Pick 投影——同一真源，不做镜像。
 *
 * @param evidence 本轮裁决证据（`done.evidence` / 历史轮 `Round.evidence`；缺省 = 旧轮，不判）
 * @returns `'truncated'` / `'step_limit'` / `null`（完整）
 */
export function classifyReplyIncompleteness(
  evidence: Round['evidence'],
): ReplyIncompleteness | null {
  for (const e of evidence ?? []) {
    if (e.type === 'output_truncated') return 'truncated';
    if (e.type === 'step_limit_reached') return 'step_limit';
  }
  return null;
}

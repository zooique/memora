/**
 * 「本轮正文被输出预算截断」判据（OUTPUT-TRUNC-VISIBLE-1）
 *
 * 病灶：`finish_reason='length'` 但**已产出少量正文**时，内核不重试、轮仍以 `complete` 收场，
 * 宿主照旧推 `done`、webview 照旧定格「已完成」——用户看到「几个字的正文 + 已完成」，
 * 无从知道汇报被切成两半。真机症状即：长会话收尾的汇报只吐出开头几个字。
 *
 * 判据唯一 = 内核落盘的裁决证据 `output_truncated`（随 `done.evidence` 下发）。
 * 不按正文长度 / 文案猜：正常短回答会被误判，而 `finish_reason` 在展示层根本看不到。
 *
 * 为什么外置成纯函数：判据要给「实时收场」与将来的重放面共用，且 `chatView.ts` 已顶到
 * `max-lines` 上限——判据留在视图里既无法单测、也塞不进文件。
 */
import type { Round } from '@zooique/memora';

/**
 * 本轮正文是否被输出上限截断
 *
 * 入参类型取 `Round['evidence']`（而非另造形状）：`done.evidence` 的协议类型是
 * `RoundView['evidence']`，而 `RoundView` 是 `Round` 的 Pick 投影——同一真源，不做镜像。
 *
 * @param evidence 本轮裁决证据（`done.evidence` / 历史轮 `Round.evidence`；缺省 = 旧轮，不判）
 * @returns true = 该轮正文只到一半，展示层应明示「不完整」
 */
export function isTruncatedReply(evidence: Round['evidence']): boolean {
  return (evidence ?? []).some((e) => e.type === 'output_truncated');
}

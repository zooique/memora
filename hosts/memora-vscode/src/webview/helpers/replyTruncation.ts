/**
 * 「本轮正文不完整」判据（OUTPUT-TRUNC-VISIBLE-1 + ROUND-INCOMPLETE-TERMINUS-1）
 *
 * 两因，同一后果：交付没给完，而轮仍以 `complete` 收场、终态仍显示「已完成」。
 *  - `output_truncated`：输出预算用尽，说了前几字就被切断（真机症状 = 长会话收尾的汇报只剩开头）；
 *  - `step_limit_reached`：步数 / 迭代预算用尽，跑到没劲没收尾（真机症状 = 该收尾时只剩一句
 *    「达到最大迭代」提示，正文停在半途）。
 *
 * 判据**唯一真源 = 内核 `judgeRoundDelivery`**（证据面交付完整性单一收口点）：本函数只做
 * 「内核档位 → 宿主提示两档」的映射，不自行扫证据——否则优先级与词表会和内核分叉
 * （宿主旧实现截断先于撞顶，内核定案撞顶优先；见内核 `RoundDeliveryVerdict` 注释）。
 * 两因归同一档「不完整」，但**不判失败**——撞顶是没给完，不是错。
 *
 * 为什么外置成纯函数：判据要给「实时收场」「落定通知」「将来的重放面」三处共用；`chatView.ts`
 * 已顶到 `max-lines` 上限，判据留在视图里既无法单测、也塞不进文件。
 *
 * ⚠️ 导入走内核**子路径** `@zooique/memora/roundStore`（纯叶子模块、零运行时依赖），
 * **不得**改回包根 `@zooique/memora`：本文件会被 webview 浏览器包（esbuild platform=browser）
 * 引用，包根 barrel 会把 node:fs / node:path 拖进浏览器包，触发 `webview-no-kernel-runtime-import`
 * 守卫直接构建失败（见 `hosts/memora-vscode/esbuild.config.mjs` 第 3 步与内核 package.json exports）。
 */
import { judgeRoundDelivery, type Round } from '@zooique/memora/roundStore';

/** 不完整的两因（宿主提示面档位名；与内核 `step-limit` 的连字符差异是宿主既有公开形状，映射在本文件） */
export type ReplyIncompleteness = 'truncated' | 'step_limit';

/**
 * 本轮正文是否不完整，以及因何不完整
 *
 * 入参类型取 `Round['evidence']`（而非另造形状）：`done.evidence` 的协议类型是
 * `RoundView['evidence']`，而 `RoundView` 是 `Round` 的 Pick 投影——同一真源，不做镜像。
 *
 * `status` 传 `'complete'` 占位：本函数只关心两档不完整因（截断 / 撞顶），
 * `delivery-failed` / `not-complete` 属「没交付」而非「正文不完整」，`delivered` 属完整，
 * 三者一律返回 `null`（与 `judgeRoundDelivery` 的 `delivery-failed` 优先档不冲突）。
 *
 * @param evidence 本轮裁决证据（`done.evidence` / 历史轮 `Round.evidence`；缺省 = 旧轮，不判）
 * @returns `'truncated'` / `'step_limit'` / `null`（完整或非两因）
 */
export function classifyReplyIncompleteness(
  evidence: Round['evidence'],
): ReplyIncompleteness | null {
  const verdict = judgeRoundDelivery({ status: 'complete', evidence });
  if (verdict === 'truncated') return 'truncated';
  if (verdict === 'step-limit') return 'step_limit';
  return null;
}

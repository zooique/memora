/**
 * 「正文不完整」轮面标记（ROUND-INCOMPLETE-TERMINUS-1 判据 ③：重放面与实时面同判据）
 *
 * 为什么需要这一层：判据（`replyTruncation`）与文案（`incompleteNotice`）此前只接到**实时**
 * 一条路上——`done` 收场时弹一条活动通知。刷新 / 切会话后历史轮由 `renderReplayRound` 重建，
 * 那条通知没有寄存处，半截正文在历史里重新变回「已完成 + 说完的样子」，缺口原地复活。
 *
 * 形态取舍（三次否决后的落点）：
 *  - 不塞 `TerminusKind` 第五档：终态表达「这一轮怎么结束的」，不完整表达「回答给没给完」，
 *    一属性背两种事实（`statusAttrs` 文件头已明令禁止）。
 *  - 不收进 `.round-group__footer`：助手形态底栏 hover 才显形（与派发凭证同一拍板），
 *    而「没说完」必须当场看见，放进去等于静默。
 *  - 不重放时补弹活动通知：历史重建会让时间线刷 N 条，且活动抽屉默认收起，同样看不见。
 *  - 落**正文气泡尾部一行**：随正文可见、随轮持久、重放自然重建（无寄存状态，纯 DOM 投影）。
 *
 * 幂等：先撤本轮全部旧标记再按判据决定是否加——重放 / 实时对同一轮重复投影不会长出两行。
 * 无标记的轮零 DOM（完整轮与普通对话轮逐节点一致）。
 */
import type { Round } from '@zooique/memora';
import { classifyReplyIncompleteness } from './replyTruncation.js';
import { incompleteNoticeText } from './incompleteNotice.js';

/** 标记 class（正文气泡尾部的单行小字，不参与终态档位、不参与底栏） */
export const INCOMPLETE_REPLY_CLASS = 'round-group__incomplete';

/**
 * 轮级投影入口（实时 `done` 与重放 complete 轮共用，一处接线）
 *
 * 定位：按 `data-round-id` 找该轮 `.round-group`，标记挂到容器内**最后一个**助手正文块
 * （`.msg.assistant .msg-body`）尾部——最终回答就是最后一段；中间段尚未落最终回答时退到末段，
 * 仍属该轮尾部，可接受（不伪造一个不存在的位置）。
 *
 * @param doc      DOM 文档（注入，模块内不读全局 document）
 * @param root     消息容器（`#messages`）
 * @param roundId  该轮 ID（缺省不投影：无归属的轮无处可挂）
 * @param evidence 本轮裁决证据（`done.evidence` / 历史轮 `Round.evidence`）
 */
export function projectIncompleteReplyMark(
  doc: Document,
  root: ParentNode,
  roundId: string | undefined,
  evidence: Round['evidence'],
): void {
  if (!roundId) return;
  const group =
    Array.from(root.querySelectorAll<HTMLElement>('.round-group')).find(
      (el) => el.dataset.roundId === roundId,
    ) ?? null;
  if (!group) return;
  group.querySelectorAll(`.${INCOMPLETE_REPLY_CLASS}`).forEach((old) => old.remove());
  const text = incompleteNoticeText(classifyReplyIncompleteness(evidence));
  if (!text) return;
  const bodies = group.querySelectorAll<HTMLElement>('.msg.assistant .msg-body');
  const body = bodies[bodies.length - 1];
  if (!body) return;
  const line = doc.createElement('div');
  line.className = INCOMPLETE_REPLY_CLASS;
  line.textContent = text;
  body.appendChild(line);
}

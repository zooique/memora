/**
 * 消息体内的有序插入工具（自 chatView.ts 外置）
 *
 * 跨域使用（过程折叠区 + 记忆命中块），故独立成件而非并入某个视图模块。
 *
 * @module insertBeforeBody
 */

/**
 * 「过程在上 · 报告在下」挂载锚点（SSOT）：把过程类元素插到 assistant 块报告正文之前。
 *
 * 两处调用点共用同一实现，杜绝措辞/语义漂移：
 *   ① ensureRoundBlock（过程折叠区 .round-block，由 renderRoundBlock 调用）
 *   ② renderMemoryHits（记忆命中块 .memory-hits）
 *
 * 三段式降级：`.msg-body` 存在 → 插到它之前；否则紧随 `.msg-ai-label`；再否则 prepend。
 *
 * 调用时 round-block 未必存在（无过程事件 / 正文块未建时返回 null），
 * 锚点不得依赖它——以它为锚时 querySelector 返回 null，而 insertBefore(el, null)
 * 按 DOM 规范退化为 appendChild，元素落到 assistant 块最末（正文 .msg-body 之后）
 * = 消息块最末（坑；操作行属容器底栏，不在消息块内）。
 *
 * @param host assistant 容器（.msg.assistant）
 * @param el 待挂载的过程类元素
 */
export function insertBeforeBody(host: HTMLElement, el: HTMLElement): void {
  const msgBody = host.querySelector(':scope > .msg-body');
  if (msgBody) {
    host.insertBefore(el, msgBody);
    return;
  }
  const label = host.querySelector(':scope > .msg-ai-label');
  if (label) {
    label.after(el);
    return;
  }
  host.prepend(el);
}

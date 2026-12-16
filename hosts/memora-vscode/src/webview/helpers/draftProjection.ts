/**
 * 会话投影里的草稿键（S2 · 2026-12-16）
 *
 * 一个判据，两个要素：
 * - **有没有**：由「`revision > 0` 或 文本非空」表达。存量值是裸字符串、按 rev 0 解读，
 *   此时只要文本非空就该下发；全空（rev 0 + 空串）整键省略——「键在不在」本身就是答案。
 * - **怎么下发**：`{ text, revision }` 原样给出，不带任何加工（截断在写入面，
 *   读取面截第二次会让手机看到的字与落盘的字不一致）。
 *
 * 读取路径**只读不写**：不把裸字符串升级成新形状落盘（`composerDrafts` 的「不迁移」纪律），
 * 否则一次投影就会改写用户的存储。
 *
 * 为什么外置：`chatPanel.projectSession` 已顶 `max-lines` 闸（台账 `CHATPANEL-EXTRACT-1`
 * 三条判据全满足：无状态 / 无副作用 / 只读写参数），且这条判据值得单独对拍。
 */
import type { ComposerDrafts } from './composerDrafts.js';

/** 投影用的草稿形状（`SessionViewProjection.draft` 同构） */
export interface ProjectedDraft {
  readonly text: string;
  readonly revision: number;
}

/**
 * 算出投影里该带哪份草稿
 *
 * @param drafts 草稿存取（只读）
 * @param sessionId 目标会话
 * @returns 无草稿时返回空对象，供 `{...}` 展开整键省略
 */
export function draftProjectionOf(
  drafts: ComposerDrafts,
  sessionId: string,
): { draft?: ProjectedDraft } {
  const entry = drafts.readEntry(sessionId);
  return entry.revision > 0 || entry.text.length > 0
    ? { draft: { text: entry.text, revision: entry.revision } }
    : {};
}

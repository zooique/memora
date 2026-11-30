/**
 * 发送前装配「会话引用」指针块（SESSION-REF-1）
 *
 * 为什么单独成文件：`chatPanel.sendInput` 已顶在 max-lines 闸门（2200）边缘，会话引用的
 * 「存在性校验 + 失效警告 + 块拼装」三段属于**同一条判据链**，整体外置既守行数闸，也不把
 * 判据拆成两份（真源仍是 `buildSessionRefContextBlock` 与 store 的 `listSessions`）。
 *
 * 判据：sid 是否存在**只看 store 的 `listSessions()`**（与远端桥 `hasSession` 同源）——
 * 会话没有「裸指针仍可读」的形态（文件引用那条 missing 降级不适用），sid 失效即读不到，
 * 故失效项**剔除**并给一条可见警告，绝不把死指针喂给模型。
 *
 * @module sessionRefSend
 */
import * as vscode from 'vscode';
import type { SessionRef } from '../../shared/protocol.js';
import { buildSessionRefContextBlock } from '../../webview/helpers/docContext.js';

/**
 * 校验并构造会话引用上下文块
 *
 * @param refs webview 上行的会话引用（可为空 / 缺省）
 * @param knownSessionIds 当前可见会话 id 全量（调用方传 `sessionStore.listSessions()`）
 * @returns 只含有效引用的 `[引用会话]` 块；无有效项时为空串（不产空信封）
 */
export function buildSessionRefBlockForSend(
  refs: readonly SessionRef[] | undefined,
  knownSessionIds: readonly string[],
): string {
  if (!refs || refs.length === 0) return '';
  const known = new Set(knownSessionIds);
  const missing = refs.filter((r) => !known.has(r.sessionId));
  if (missing.length > 0) {
    // 整批一条：用户只需要知道「挂了但没挂上」，逐项弹窗会打断发送动作
    void vscode.window.showWarningMessage(
      vscode.l10n.t(
        'The referenced session no longer exists and was not attached: {0}',
        missing.map((r) => r.title ?? r.sessionId).join(', '),
      ),
    );
  }
  return buildSessionRefContextBlock(refs.filter((r) => known.has(r.sessionId)));
}

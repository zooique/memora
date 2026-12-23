/**
 * 对话面板 HTML 首帧装配（CHAT-TEXT-SCALE-1）
 *
 * 把「读配置 → 调静态骨架」收在这里，chatPanel.ts / hostedPanel.ts 两个面板
 * 各留一行调用——面板本身逼近 max-lines 闸门，不再容纳多行参数拼装。
 * buildHtml 仍是纯静态骨架（不读配置），本 wrapper 才持有运行时读口。
 */
import * as vscode from 'vscode';
import { buildHtml } from './chatPanelHtml.js';
import type { UiForm } from '../../shared/protocol.js';
import { readChatTextScale } from '../../extension/host/chatTextScaleConfig.js';

/**
 * @param reloadStamp 装配身份戳：带上它才烙一枚时间戳注释，使这次构建产出的**文档内容不同**。
 *   VS Code 对**同一串** html 的重复赋值不重置文档 —— 真机 2026-12-23 两处实测：
 *   ① 45 秒受控阻塞档，自愈已触发（`panel_repair` 落盘），但页面自报 `report.timeOrigin`
 *     与阻塞前完全一致，即「文档没换」；
 *   ② 扩展宿主重启后 `resolveWebviewView` 重跑，若产出的串与旧文档一模一样，旧文档被保留 ⇒
 *     它再也不会发 `ready`、宿主也不会回放，宿主与页面各记一条会话，新轮**送达却不上屏**
 *     （`STALE-DOC-AFTER-HOST-RESTART-1`）。
 *   因此**侧栏每次装配都必须带戳**（`chatPanel.render()` 恒传 `Date.now()`）：每次装配
 *   ⇒ 一份新文档 ⇒ 一次新 `ready` ⇒ 一次回放握手。不带戳只留给托管页（编辑器页自有一套
 *   就绪时序，尚未按同一判据验证过，不在此处顺带改）。
 */
export function buildChatHtml(
  scriptUri: vscode.Uri,
  cspSource: string,
  form: UiForm,
  reloadStamp?: number,
): string {
  const html = buildHtml(scriptUri, cspSource, form, readChatTextScale());
  return reloadStamp === undefined ? html : `${html}<!-- memora-rebuild:${reloadStamp} -->`;
}

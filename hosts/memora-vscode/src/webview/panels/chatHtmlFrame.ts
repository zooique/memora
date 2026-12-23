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
 * 装配身份：**要么给戳，要么点名叫它托管页**——没有第三态
 *
 * 这个联合类型是本模块唯一判据。原先这一位是 `reloadStamp?: number`，省略即「不烙」，
 * 于是「不带戳」成了默认值、注释里的「侧栏必须带」只是约定：任何人新增一个调用点、
 * 或把某个调用点的末位参数漏掉，都能**静默**产出一份不带戳的文档，重新踩回
 * `STALE-DOC-AFTER-HOST-RESTART-1` 的老坑（旧文档活过宿主重启、再也不发 `ready`）。
 * 现在省略不可编译，托管页必须在调用点写下 `'hosted-static'` 这个名字。
 */
export type ChatHtmlIdentity = number | 'hosted-static';

/**
 * @param identity 装配身份：戳（`chatPanel.render()` 传 `_selfCheck.stamp()`，与审计
 *   `webview_assembly.stamp` 同值）使这次构建产出的**文档内容不同**；VS Code 对**同一串**
 *   html 的重复赋值不重置文档 —— 真机 2026-12-23 两处实测：① 45 秒受控阻塞档，自愈已触发
 *   （`panel_repair` 落盘），但页面自报 `report.timeOrigin` 与阻塞前完全一致，即「文档没换」；
 *   ② 扩展宿主重启后 `resolveWebviewView` 重跑，若产出的串与旧文档一模一样，旧文档被保留 ⇒
 *   它再也不会发 `ready`、宿主也不会回放，新轮**送达却不上屏**
 *   （`STALE-DOC-AFTER-HOST-RESTART-1`）。故**侧栏每次装配都必须带戳**：每次装配 ⇒ 一份新
 *   文档 ⇒ 一次新 `ready` ⇒ 一次回放握手。`'hosted-static'` 只给托管页（编辑器页自有一套
 *   就绪时序，未按同一判据验证过，不在此处顺带改）。
 */
export function buildChatHtml(
  scriptUri: vscode.Uri,
  cspSource: string,
  form: UiForm,
  identity: ChatHtmlIdentity,
): string {
  const html = buildHtml(scriptUri, cspSource, form, readChatTextScale());
  return identity === 'hosted-static' ? html : `${html}<!-- memora-rebuild:${identity} -->`;
}

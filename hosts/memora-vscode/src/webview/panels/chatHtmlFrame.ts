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
 * @param reloadStamp 自愈重建用：带上它才烙一枚时间戳注释，使这次构建产出的**文档内容不同**。
 *   VS Code 对**同一串** html 的重复赋值不重置文档 —— 真机 2026-12-23 实测：45 秒受控阻塞档
 *   自愈已触发（`panel_repair` 落盘），但页面自报 `report.timeOrigin` 与阻塞前完全一致，
 *   即「文档没换」。内容不同的串才等于换了一份文档，故重建必须带戳。
 *   （首帧照常不烙：正常解析期只需一份文档，烙了会让「同一面板的两次首帧」也被判成两次换文档。）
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

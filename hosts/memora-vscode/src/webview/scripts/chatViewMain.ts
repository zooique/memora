/**
 * chatView 入口 — webview 运行时自执行
 *
 * 与 chatView.ts（导出 createChatView 工厂，可测试）分离的独立入口：确保
 * chatView.js 加载时立即初始化——CSP script-src 'self' 下无法用内联脚本调用工厂，
 * 故由 esbuild 以本文件为入口产出「定义 + 自执行」的 IIFE。
 */

import { createChatView, type ChatViewDeps } from './chatView.js';
import { installWebviewErrorBoundary } from '../helpers/errorBoundary.js';
import { initWebviewL10n } from '../helpers/webviewL10n.js';
import { applyTextScaleMessage } from '../helpers/textScaleView.js';
import type { ExtensionToWebviewMessage } from '../../shared/protocol.js';

// webview 宿主提供的全局函数（@types/vscode 未声明，此处显式声明）
declare const acquireVsCodeApi: ChatViewDeps['acquireVsCodeApi'];

// acquire 仅一次（VS Code 每会话限定）：实例由本入口持有，错误边界与工厂共用——
// 边界先装配，工厂初始化期抛出的错误也能被抓到并上报留痕。
const api = acquireVsCodeApi();
installWebviewErrorBoundary({ post: (msg) => api.postMessage(msg), window, document });
// 装配宿主注入的 l10n 译文（P1 基建）：须先于任何 l10n.t 调用；无注入时保持未配置
initWebviewL10n(document);

// 对话正文档位热更（CHAT-TEXT-SCALE-1）：独立小监听器，只改 body dataset，
// 不侵入 createChatView 的渲染状态；首帧属性已由 buildHtml 注入，两者同源。
window.addEventListener('message', (event: MessageEvent<ExtensionToWebviewMessage>) => {
  applyTextScaleMessage(event.data, document.body);
});

/**
 * 下行存活应答（WEBVIEW-RENDER-STALL-1）
 *
 * 独立监听器、不进 `createChatView` 的状态机：探针要回答的问题只有一个——**这条消息
 * 被页面脚本读到了吗**。挂在视图状态上将引入「视图忙就不答」的假阴性，正好把判据要抓的
 * 「脚本挂起 / 消息链断」放过。回答不带任何 UI 副作用，也不读任何投影。
 */
window.addEventListener('message', (event: MessageEvent<ExtensionToWebviewMessage>) => {
  const msg = event.data;
  if (msg?.type === 'webview_liveness' && msg.phase === 'ping') {
    api.postMessage({ type: 'webview_liveness', phase: 'pong', seq: msg.seq });
  }
});

createChatView({ acquireVsCodeApi: () => api, window });

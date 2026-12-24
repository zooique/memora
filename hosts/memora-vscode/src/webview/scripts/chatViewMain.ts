/**
 * chatView 入口 — webview 运行时自执行
 *
 * 与 chatView.ts（导出 createChatView 工厂，可测试）分离的独立入口：确保
 * chatView.js 加载时立即初始化——CSP script-src 'self' 下无法用内联脚本调用工厂，
 * 故由 esbuild 以本文件为入口产出「定义 + 自执行」的 IIFE。
 */

import { createChatView, type ChatViewDeps } from './chatView.js';
import { createSessionGrantView } from './sessionGrantView.js';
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
 * 下行存活应答 + 面板自检（WEBVIEW-RENDER-STALL-1）
 *
 * 独立监听器、不进 `createChatView` 的状态机：探针要回答的问题只有一个——**这条消息
 * 被页面脚本读到了吗**。挂在视图状态上将引入「视图忙就不答」的假阴性，正好把判据要抓的
 * 「脚本挂起 / 消息链断」放过。回答不带任何 UI 副作用，也不读任何投影。
 *
 * 自检（`webview_selfcheck`）复用同一个监听器，因为它要报的正是本监听器**自己亲眼收到**
 * 的东西：探针几条、notice 几条、这个文档的 `timeOrigin`。这些计数只属于本入口，
 * 进视图状态就又变成「视图忙就不报」——那就把要抓的挂起放过了。
 */
/** 本页面收到的探针条数（自检回执用） */
let pingCount = 0;
/** 本页面最后收到的探针序号（0 = 一条都没收到） */
let lastPingSeq = 0;
/** 本页面收到的 notice 条数 / 末条文本（「已自动重载」这类说明到底有没有到达） */
let noticeCount = 0;
let lastNotice: string | null = null;
/** 自检阻塞上限：指令值的护栏，防止一条消息把面板锁死几分钟（自检本身要能收场） */
const SELFCHECK_MAX_BLOCK_MS = 120_000;

window.addEventListener('message', (event: MessageEvent<ExtensionToWebviewMessage>) => {
  const msg = event.data;
  if (msg?.type === 'webview_liveness' && msg.phase === 'ping') {
    pingCount += 1;
    lastPingSeq = msg.seq;
    api.postMessage({ type: 'webview_liveness', phase: 'pong', seq: msg.seq });
    return;
  }
  if (msg?.type === 'notice') {
    noticeCount += 1;
    lastNotice = String(msg.message ?? '').slice(0, 120);
    return;
  }
  if (msg?.type === 'webview_selfcheck' && msg.phase === 'run') {
    runSelfCheck(msg.seq, msg.blockMs);
  }
});

/**
 * 受控阻塞后回报自检结果
 *
 * 阻塞是**真忙等**（不是 `setTimeout`）：要复现的正是「主线程被占住 ⇒ 消息链停摆」，
 * 用定时器会把阻塞变成异步等待，恰好测不出要测的东西。回报在阻塞**之后**发，
 * 因此 `timeOrigin` 若仍早于宿主的发送时刻，就说明这个文档是被卡住的那一个，
 * 自愈没有真的换掉它。
 *
 * @param seq 宿主指令的序号（原样回传，日志对号用）
 * @param blockMs 要求阻塞的毫秒数（0 = 只取数）
 */
function runSelfCheck(seq: number, blockMs: number): void {
  const started = performance.now();
  const budget = Math.min(Math.max(blockMs, 0), SELFCHECK_MAX_BLOCK_MS);
  const until = started + budget;
  // 忙等：真占住主线程（循环体只放注释，`no-empty` 对含注释块不报；引擎也不会优化掉 clock 读取）
  while (performance.now() < until) {
    // 什么都不做——「什么都不做」正是本次自检要制造的故障
  }
  const blockedMs = performance.now() - started;
  api.postMessage({
    type: 'webview_selfcheck',
    phase: 'report',
    seq,
    blockMs,
    blockedMs: Math.round(blockedMs),
    timeOrigin: Math.round(performance.timeOrigin),
    uptimeMs: Math.round(performance.now()),
    pingCount,
    lastPingSeq,
    noticeCount,
    lastNotice,
  });
}

createChatView({ acquireVsCodeApi: () => api, window });
// 输入区会话授权（S2）：独立监听器 + 轻 DOM，不侵入 chatView 状态机
createSessionGrantView({
  vscode: { postMessage: (msg) => api.postMessage(msg) },
  window,
  root: document,
});

/**
 * 面板取证日志（`WEBVIEW-RENDER-STALL-1` 的落盘面）
 *
 * 复用**既有**审计通道（`remote/remoteAudit.ts` 的一条一行 JSON + `globalStorage/remote-audit.log`
 * 落盘口 `createAuditSink`），不为面板另开一个日志文件：`remote-audit.log` 已经是本仓
 * 「宿主侧发生过的可疑事实」的唯一追加面，再开一份等于让同一类事实有两个可查位置。
 *
 * 为什么必须落盘（本轮的直接教训）：自愈动作发生时只在 `console.warn` 里留一句，
 * 而扩展宿主控制台是**易失**的——「到底 reload 了几次、是哪一档证据、自检回报了什么」
 * 事后无从回查，只能靠一个时好时坏的 GUI 通道（`Developer: Open Webview Developer Tools`
 * 真机连续两次打不开）。落成文件后，取证与复盘读文件即可。
 *
 * 边界：
 *   - **未初始化即静默丢弃**：`initPanelAudit` 只在生产激活期调（`globalStorageUri` 才有的路径）；
 *     单测直驱面板时不该因为「没有审计目录」而报错。
 *   - **永不抛出**：审计是旁路证据，不能让它把面板自愈 / 自检带崩（`RemoteAuditLog.record` 已兜住写失败）。
 */
import { RemoteAuditLog } from './remote/remoteAudit.js';
import { createAuditSink } from './remote/remoteBridgeHost.js';

/** 审计口（未初始化 = undefined） */
let auditLog: RemoteAuditLog | undefined;

/**
 * 初始化面板审计（激活期单点调用）
 *
 * @param globalStorageDir `context.globalStorageUri.fsPath`（与远程桥同一落盘目录）
 * @param log 写失败/超时的落点（激活期接 `memoraOutput`）：**必填**，不是「建议给」。缺它会
 *   退进 `RemoteAuditLog` 的默认 noop，外部看不见任何失败——2026-12-23 真机取证就卡在这
 *   （「写了」与「没写」完全同形）。这一位原本是可选形参，注释里写着「必须给」：注释不是判据，
 *   类型才是。故改成必填，省略即编译失败。
 */
export function initPanelAudit(globalStorageDir: string, log: (message: string) => void): void {
  auditLog = new RemoteAuditLog(createAuditSink(globalStorageDir), undefined, log);
}

/**
 * 追加一条面板取证事件
 *
 * @param event 事件名（如 `panel_repair` / `panel_selfcheck_run` / `panel_selfcheck_report`）
 * @param detail 结构化补充（对象会被 JSON 序列化；字符串原样写）
 */
export function auditPanel(event: string, detail?: unknown): void {
  const log = auditLog;
  if (!log) return;
  const text =
    detail === undefined ? undefined : typeof detail === 'string' ? detail : JSON.stringify(detail);
  void log.record({ event, detail: text });
}

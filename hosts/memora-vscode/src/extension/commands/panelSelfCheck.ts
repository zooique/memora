/**
 * 「面板自检」命令（`Memora: 面板自检` · `WEBVIEW-RENDER-STALL-1` 的取证入口）
 *
 * 存在理由：自愈判据（下行没有消费端 → 重载面板）在真机上**无法从外部观察**是否奏效。
 * 旧取证通道是 `Developer: Open Webview Developer Tools`，真机 2026-12-22 连续两次打不开，
 * 于是「判据成立、动作无效」只能停在代码推演。本命令把取证改成**页面自述**：
 *   ① 命令让面板发 `webview_selfcheck`（可要求页面受控阻塞 N 秒，复现「脚本挂起」）；
 *   ② 页面解除阻塞后回报 `timeOrigin / uptimeMs / 探测计数 / notice 计数`；
 *   ③ 宿主把「发出」与「回报」两行写进 `remote-audit.log`（`panelAudit`）。
 * 于是「自愈是否真的换了文档」变成可读文件的硬证据：`timeOrigin < sentAt` ⇒ 页面还是旧文档。
 *
 * 口径：
 *   - **不等待回报**：面板发完即返回，回报是异步到达的审计事实；等它等于把要测的故障当失败。
 *   - **入参只认秒数**：输入框留空 = 只取数（0 秒）；取消 = 什么都不做（不是「失败」）。
 *   - 面板未打开时不假装发成功：如实提示「先打开 Memora 面板」。
 */
import * as vscode from 'vscode';
import type { MemoraChatViewProvider } from '../../webview/panels/chatPanel.js';

/** 阻塞秒数的合法上限（与 webview 侧 `SELFCHECK_MAX_BLOCK_MS` 同口径，避免用户填出一小时） */
const MAX_BLOCK_SECONDS = 120;

/**
 * 注册命令（extension.ts 只留一行接线）
 *
 * @param context 扩展上下文（命令登记进 subscriptions）
 * @param chatProvider 面板提供者（自检指令经它的窄口下发）
 */
export function registerPanelSelfCheckCommand(
  context: vscode.ExtensionContext,
  chatProvider: MemoraChatViewProvider,
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('memora.panelSelfCheck', async () => {
      const answer = await vscode.window.showInputBox({
        title: vscode.l10n.t('Memora: panel self-check'),
        prompt: vscode.l10n.t(
          'Seconds to block the panel main thread before it reports back (empty = 0, just collect facts)',
        ),
        value: '0',
        validateInput: (text) => {
          const trimmed = text.trim();
          if (trimmed === '') return undefined;
          const seconds = Number(trimmed);
          if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_BLOCK_SECONDS) {
            return vscode.l10n.t('Enter a number between 0 and {0}', String(MAX_BLOCK_SECONDS));
          }
          return undefined;
        },
      });
      // 取消（undefined）不是失败：用户只是不想测了，不当错误弹窗、不写「已发出」
      if (answer === undefined) return;
      const seconds = answer.trim() === '' ? 0 : Number(answer.trim());
      if (!chatProvider.runPanelSelfCheck(Math.round(seconds * 1000))) {
        // 面板没解析出视图 ⇒ 什么都没发。如实说，不假装「已发出、等回报」
        void vscode.window.showInformationMessage(
          vscode.l10n.t('Open the Memora panel first, then run the self-check.'),
        );
        return;
      }
      void vscode.window.showInformationMessage(
        vscode.l10n.t(
          'Self-check sent. The report lands in remote-audit.log (globalStorage); timeOrigin older than the send time means the document was not replaced.',
        ),
      );
    }),
  );
}

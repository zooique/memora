/**
 * 「已自动重载面板」的用户说明（WEBVIEW-RENDER-STALL-1）
 *
 * 这一段文案外置的唯一理由：它必须与判据**同一个证据名**（`LivenessRepairReason`）挂钩——
 * 两种成因（脚本不答 / 投递都没送到）对用户的意义不同，写成一句笼统的「面板已刷新」会让
 * 用户无从判断要不要报缺陷。放 helper 里也让 `chatPanel.ts` 少背 8 行（该文件有行数闸）。
 *
 * 本模块**不 import `vscode`**：广播器要在 node 环境单测，它只取纯函数 `repairLogLine`；
 * 翻译函数由调用方注入（宿主侧传 `vscode.l10n.t`）。
 *
 * @nls-injected 零 vscode 依赖 + 注入式翻译器 ⇒ 调用点是 `t('Key')` 而非 `l10n.t('Key')`，
 * 静态键面采集认不出（`verify-nls` ⑨ 会把三条键判成 bundle 孤儿键）。本标记 = 该闸登记的
 * 「本文件 `t(...)` 也进静态键面」的第二采集面，不是我给闸开的后门。
 */
import type { LivenessRepairReason } from './webviewLiveness.js';

/** 翻译函数（与 `vscode.l10n.t` 同形：模板 + 位置参数） */
export type Translate = (message: string, ...args: string[]) => string;

/**
 * 生成补救说明
 *
 * @param reason 判失联的证据（探针无回音 / 投递失败）
 * @param t 翻译函数
 * @returns 投给新文档的 info 说明
 */
export function repairNoticeText(reason: LivenessRepairReason, t: Translate): string {
  return t(
    'Memora reloaded the chat panel automatically ({0}); what you saw before may have been stale.',
    reason === 'no-pong'
      ? t('the panel stopped answering host messages')
      : t('host messages could not be delivered to the panel'),
  );
}

/** 判失联时的宿主日志行（与用户说明同源，便于按 reason 对号排查） */
export function repairLogLine(reason: LivenessRepairReason): string {
  return `Memora 面板下行无消费端（${reason}），自动重载面板`;
}

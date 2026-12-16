/**
 * 「正文不完整」提示文案（两因各一句后果）
 *
 * 为什么单独成文件：`chatView.ts` 已贴 `max-lines` 上限（2600），两条 `l10n.t()` 分支塞回
 * 视图里会把闸撞红；而文案又必须留在**静态字面** `l10n.t('…')` 形态——`verify-nls` 的键面
 * 采集只认这种写法（⑨⑫），常量表 / 拼接都会让该键变成「孤儿键」而闸红。
 *
 * 分工：判据在 `replyTruncation.ts`（读内核证据，不碰本地化），文案在这里（只做因 → 句映射）。
 *
 * 受众分工（**勿合并**）：本文件的短句只给**终端用户**看（正文尾标记，本会话视图）。
 * 托管会话的落定通知另有长句（`hostedSessionNotice.ts` 的 `TRUNCATION_SUFFIX` /
 * `STEP_LIMIT_SUFFIX`），受众是**主控模型**——除事实外还要写「不许当完整交付转述」。
 * 同一判据、两种受众 ⇒ 两份措辞是设计而不是漂移：合并会让模型收到「raise it and retry」
 * 这种对它没用的操作建议，或让用户读到「不许转述」这种给模型看的话。
 */
// namespace 导入（verify-nls ⑯）：裸别名 t() 会脱离键面采集，让缺译文静默通过
import * as l10n from '@vscode/l10n';
import type { ReplyIncompleteness } from './replyTruncation.js';

/**
 * 按不完整因取提示句
 *
 * @param incompleteness 判据结论（`null` = 完整）
 * @returns 提示句；完整轮返回 `null`（不提示，避免「每轮都提醒」）
 */
export function incompleteNoticeText(incompleteness: ReplyIncompleteness | null): string | null {
  switch (incompleteness) {
    case 'truncated':
      return l10n.t('Reply cut off by the output limit — raise it and retry.');
    case 'step_limit':
      return l10n.t(
        'Reply stopped at the step limit before finishing — raise the limit or continue.',
      );
    default:
      return null;
  }
}

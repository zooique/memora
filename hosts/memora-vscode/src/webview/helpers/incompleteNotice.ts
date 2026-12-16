/**
 * 「正文不完整」提示文案（两因各一句后果）
 *
 * 为什么单独成文件：`chatView.ts` 已贴 `max-lines` 上限（2600），两条 `l10n.t()` 分支塞回
 * 视图里会把闸撞红；而文案又必须留在**静态字面** `l10n.t('…')` 形态——`verify-nls` 的键面
 * 采集只认这种写法（⑨⑫），常量表 / 拼接都会让该键变成「孤儿键」而闸红。
 *
 * 分工：判据在 `replyTruncation.ts`（读内核证据，不碰本地化），文案在这里（只做因 → 句映射）。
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

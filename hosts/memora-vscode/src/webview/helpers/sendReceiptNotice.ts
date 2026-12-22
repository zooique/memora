/**
 * 发送回执看门狗的活动条接线（`HOST-WEBVIEW-STALE-SEND-1`）
 *
 * 存在理由有两个，都不是「为了好看」：
 *   ① **面板行数**：`chatView.ts` 贴着 `max-lines` 基线（2600），在面板里内联
 *      「建看门狗 + 写文案」会把文件顶穿——面板只留一行装配，语义搬到这里；
 *   ② **文案与判据同处**：超时提示的措辞（含「请运行 Developer: Reload Webviews 后重发」）
 *      是这条缺陷的**用户可见半边**，跟看门狗放一处，改判据时不会漏改提示。
 *
 * 看门狗本体（计时 / 撤销语义）在 `sendReceiptWatchdog.ts`，本模块只管把
 * `onSilent` 落到活动条的 error 级。
 */
import * as l10n from '@vscode/l10n';
import {
  createSendReceiptWatchdog,
  type SendReceiptWatchdog,
  type SendReceiptWatchdogDeps,
} from './sendReceiptWatchdog.js';

/** 装配面：只给「怎么把提示画出去」这一件事，不暴露活动条类型 */
export interface SendReceiptNoticeDeps {
  /** 活动条错误级投递（由面板注入 `activityDrawerView.showActivity('error', …)`） */
  showError: (text: string) => void;
  /** 透传看门狗的可注入项（超时毫秒 / 定时器），测试用 */
  watchdog?: Pick<SendReceiptWatchdogDeps, 'timeoutMs' | 'setTimer' | 'clearTimer'>;
}

/**
 * 建一个「发送回执看门狗 + 活动条提示」的装配体
 *
 * @param deps 活动条投递与测试注入面
 * @returns 看门狗（`arm` / `noteHostMessage` / `disarm`）
 */
export function createSendReceiptNotice(deps: SendReceiptNoticeDeps): SendReceiptWatchdog {
  return createSendReceiptWatchdog({
    timeoutMs: deps.watchdog?.timeoutMs,
    setTimer: deps.watchdog?.setTimer,
    clearTimer: deps.watchdog?.clearTimer,
    onSilent: () => {
      deps.showError(
        l10n.t(
          'Message may not have reached the extension host (panel disconnected). Run "Developer: Reload Webviews" from the Command Palette, then resend.',
        ),
      );
    },
  });
}

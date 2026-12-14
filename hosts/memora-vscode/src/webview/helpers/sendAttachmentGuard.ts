/**
 * `sendInput` 的附件预检 —— 「进入执行前的同步拒收」面（外置）
 *
 * 为什么外置：`chatPanel.ts` 贴 max-lines「只降不升」硬闸；这段是自足判据链
 * （续接通道 + 图片三维限额），不持面板状态，依赖全部由调用方注入，可单测。
 *
 * 两判据（均复用既有真源，不新写公式）：
 * - **续接通道**（流在跑 / ask 挂起 / pause 挂起）：内核不收 attachments（D13）⇒ 整条拒发；
 * - **新轮限额**：`imageTurnRejection`（`extension/host/imageTurnGuard` 单点，内部再用
 *   `shared/imageTurnLimits` 的结构化判据）。
 *
 * @returns 放行 `undefined`；拒收返回**已本地化**的可见文案（调用方只负责上屏 + 返回 false）
 */
import * as l10n from '@vscode/l10n';
import { resolveContextWindow, type ImageRef } from '@zooique/memora';
import { imageTurnRejection } from '../../extension/host/imageTurnGuard.js';

/** 附件预检依赖（面板侧的事实快照 + Provider 真源读取口） */
export interface AttachmentGuardDeps {
  /** 该会话是否有活跃流（续接通道） */
  streaming: boolean;
  /** 该会话是否停在 ask 挂起 */
  waitingAsk: boolean;
  /** 该会话是否停在 pause 挂起 */
  waitingPause: boolean;
  /** 激活 Provider（取上下文窗口；缺省 = token 维跳过） */
  getActive: () => Promise<{ contextWindow?: number } | undefined>;
}

/**
 * 附件能否随本条发出
 *
 * @param attachments 本条随行图片（非空由调用方保证）
 * @param deps 事实快照 + Provider 读取口
 * @returns `undefined` = 放行；否则为可直接上屏的拒收原因
 */
export async function attachmentSendRefusal(
  attachments: readonly ImageRef[],
  deps: AttachmentGuardDeps,
): Promise<string | undefined> {
  if (deps.streaming || deps.waitingAsk || deps.waitingPause) {
    return l10n.t('Memora: images go with a new message');
  }
  const cfg = await deps.getActive();
  // `imageTurnRejection` 已返回**本地化且带前缀**的可见原因（见 imageTurnGuard 头注释），
  // 此处原样透传——不要再包一层 `Memora: {0}`（会渲染成「Memora: Memora: …」双重前缀）。
  return imageTurnRejection(attachments, cfg ? resolveContextWindow(cfg.contextWindow) : undefined);
}

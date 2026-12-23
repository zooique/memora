/**
 * 「回放 + 席位角色包纠正提示」的固定次序（`ASSISTANT-PACK-SILENT-RESET-1` 三次修）
 *
 * 次序本身就是判据的一部分，故收敛到一个函数里，不许调用方自己排：
 *   ① `takeNotice` 就地纠正并取走「被纠正掉的原值」（取走即清 ⇒ 只提示一次）；
 *   ② **先回放**——回放首行 `resetChatView` 会整屏复位消息区，投在回放前的 info 条会被这次
 *      重建抹掉（真机 2026-12-23：连续截屏 3.6 秒未见提示，而盘上值已被纠正）；
 *   ③ 回放之后再投提示（活动条 info 档停留 2.5 秒，此刻页面已稳定，用户能看见）。
 *
 * 判据与文案都不在本文件：纠正在会话存储的席位不变式（`ensureSeatRolePack`），
 * 「原值 + 那句话」由 `sessionRolePack.takeSeatRolePackResetNotice` 产。本文件只排次序、
 * 投递并留痕——故它不依赖 `vscode`，可以走 webview 侧的单测。
 */
import type { ExtensionToWebviewMessage } from '../../shared/protocol.js';

/** 一次纠正事实（结构与 `sessionRolePack.SeatRolePackReset` 同源，这里只声明用到的两面） */
export interface SeatPackResetFact {
  /** 用户原本选的包名（纠正后盘上已读不到） */
  asked: string;
  /** 要投给该会话视图的 info 级提示 */
  notice: ExtensionToWebviewMessage;
}

/** 本文件的依赖面（取数 / 回放 / 投递 / 留痕全部由调用方注入，故可单测） */
export interface SeatPackReplayDeps {
  /** 就地纠正并取走纠正事实（缺席 = 该宿主无席位能力 ⇒ undefined，零打扰） */
  takeNotice?: () => SeatPackResetFact | undefined;
  /** 正在显示的会话 */
  sessionId: string;
  /** 回放该会话（返回 false = 没回放出去，此时仍照常说话，不吞掉纠正事实） */
  replay: () => boolean;
  /** 按会话投递（与回放同一路由：视图此刻已绑定） */
  post: (sessionId: string, msg: ExtensionToWebviewMessage) => void;
  /** 落盘留痕（面板注入；不注入 = 单测/替身场景，不阻塞纠正确认） */
  audit?: (detail: { sessionId: string; asked: string }) => void;
}

/**
 * 显示一条会话：取纠正 → 回放 → 说出被纠正掉的原值
 *
 * @returns 回放结果（调用方的返回值语义不变）
 */
export function replaySessionThenNotice(deps: SeatPackReplayDeps): boolean {
  const reset = deps.takeNotice?.();
  const replayed = deps.replay();
  if (!reset) return replayed;
  // 纠正与提示都是**已发生的事实**，一律落盘（控制台易失，真机上 devtools 时好时坏）
  deps.audit?.({ sessionId: deps.sessionId, asked: reset.asked });
  deps.post(deps.sessionId, reset.notice);
  return replayed;
}

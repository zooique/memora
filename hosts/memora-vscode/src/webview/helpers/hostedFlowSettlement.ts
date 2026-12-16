/**
 * 托管会话流尾收场：创建者通知 + workStatus（同域组合入口）
 *
 * 两个副作用都只面向带 hosted 来源 / 派活戳的工作会话；顺序保持旧实现：
 * 先交回 / 落定通知，再更新 workStatus。面板只提供本轮事实，不分别编排两份判据。
 */
import type { ISessionStore, Round } from '@zooique/memora';
import { noteHandBackOrSettlement, type HostedSessionNotifier } from './hostedSessionNotice.js';
import { noteFlowSettled } from './hostedWorkStatus.js';

/** 托管 workStatus 写入所需的最小会话存储面（与 noteFlowSettled 同源） */
type SessionStatusStore = Pick<ISessionStore, 'getSessionMeta' | 'updateSessionMeta'>;

/** 流尾托管收场输入 */
export interface HostedFlowSettlementInput {
  /** 落定通知器（内部再判创建者 / 派活戳，自助会话零通知） */
  notifier: HostedSessionNotifier;
  /** 会话状态存储 */
  sessionStore: SessionStatusStore;
  /** 本流会话 */
  sessionId: string;
  /** 本轮 roundId */
  roundId: string | undefined;
  /** 本轮最终正文（命中 [HAND_BACK] 时优先走交回） */
  finalText: string | undefined;
  /** 软暂停：通知保留原语义，workStatus 不写终态 */
  paused: boolean;
  /** 用户主动 abort */
  aborted: boolean;
  /** 盘面优先的成功态；false 时 workStatus=failed */
  succeeded: boolean;
  /** 最终盘面轮（已合并本流末段 error / evidence） */
  settledRound?: Round;
}

/** 执行托管流尾通知与状态更新；非托管会话由两个下游各自短路 */
export function settleHostedFlow(input: HostedFlowSettlementInput): void {
  noteHandBackOrSettlement(
    input.notifier,
    input.sessionId,
    input.roundId,
    input.finalText,
    input.paused,
    input.aborted,
    input.settledRound,
  );
  noteFlowSettled(
    input.sessionId,
    input.sessionStore,
    input.aborted,
    input.paused,
    input.succeeded,
  );
}

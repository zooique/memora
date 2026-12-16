/**
 * 流尾「本轮是否成功」的宿主侧单一判据（TERMINUS-SSOT-1 的流尾补充）
 *
 * 盘面 `Round.status` 是收场真源：内核 appendAssistant 成功才是 complete；轮状态只有
 * `complete` / `interrupted` 两态——失败与用户中断在盘面**同形**，区分靠 `done.failed` +
 * error 过程事件（术语锚点 §5.2「轮终态词」）。流尾读取必须以盘面为准，不能再用
 * 「controller.signal.aborted」反推所有失败——LLM 空响应兜底、provider 丢弃半截
 * tool_calls、degrade 降级都不会 abort，旧判据会把它们误标成 completed。
 *
 * 盘面缺失（存储缺轮 / GC 竞态）时保留进程内兜底：已知 abort / 暂停 / done.failed
 * 均不算成功；其余按非 abort 正常流处理，避免「读不到轮」反过来把好轮误判为失败。
 */
import { isRoundSuccessful, type Round } from '@zooique/memora';
import type { ExtensionToWebviewMessage } from '../../shared/protocol.js';

/** 流尾判定所需的最小盘面投影（与 Round.status 同型，禁止另造状态词表） */
type SettledRoundView = Pick<Round, 'status'> | null | undefined;

/**
 * 判定本轮是否可按「成功完成」处理
 *
 * @param round 刚收场的盘面轮；undefined = 盘面缺失
 * @param fallback 盘面缺失时的进程内结论（由调用方综合 abort / paused / done.failed）
 * @returns true = 成功；false = 失败 / 中断 / 不可交付
 */
export function isSettledFlowSuccessful(round: SettledRoundView, fallback: boolean): boolean {
  return round ? isRoundSuccessful(round.status) : fallback;
}

/** 流尾展示与成功副作用所需依赖（由面板注入，避免 helper 反向依赖 VS Code） */
export interface FlowPresentationDeps {
  /** 本轮 roundId */
  roundId: string | undefined;
  /** 最终盘面轮；undefined = 盘面缺失 */
  settledRound: Round | undefined;
  /** 盘面缺失时随 done 下发的流内失败标志 */
  flowFailed: boolean;
  /** 已由调用方按盘面优先算出的成功态（唯一判据，不在此重算） */
  flowSucceeded: boolean;
  /** 用户主动 abort */
  aborted: boolean;
  /** 软暂停：不推 done，保留 paused 状态 */
  paused: boolean;
  /** 本轮文件改动字段（已按既有 SSOT 构造） */
  changedFilesField: { changedFiles?: string[] };
  /** 向当前会话投递协议消息 */
  post: (message: ExtensionToWebviewMessage) => void;
  /** 推送当前轮完整投影视图 */
  postTurnUpdate: () => void;
  /** 成功轮的提醒 / 补派 / 摘要门；失败轮不得调用 */
  onSuccess: (roundId: string | undefined) => void;
}

/**
 * 发送流尾终态并编排成功后的副作用
 *
 * 顺序保持旧实现：abort → interrupted + done；paused → paused；否则 done + 轮投影，
 * 成功才执行提醒 / 补派 / 摘要等待，失败立即 done（内核不会为失败轮产摘要）。
 */
export function finishFlowPresentation(deps: FlowPresentationDeps): void {
  const { roundId, settledRound, changedFilesField } = deps;
  if (deps.aborted) {
    deps.post({
      type: 'interrupted',
      roundId,
      evidence: settledRound?.evidence,
      ...changedFilesField,
    });
    deps.post({ type: 'status', state: 'done' });
    deps.postTurnUpdate();
    return;
  }
  if (deps.paused) {
    deps.post({ type: 'status', state: 'paused' });
    deps.postTurnUpdate();
    return;
  }
  deps.post({
    type: 'done',
    roundId,
    evidence: settledRound?.evidence,
    roundStatus: settledRound?.status,
    // 盘面可读时只认 roundStatus；缺轮才使用流内 failed，避免两个真相源。
    ...(settledRound ? {} : { failed: deps.flowFailed }),
    ...changedFilesField,
  });
  deps.postTurnUpdate();
  if (deps.flowSucceeded) {
    deps.onSuccess(roundId);
  } else {
    deps.post({ type: 'status', state: 'done' });
  }
}

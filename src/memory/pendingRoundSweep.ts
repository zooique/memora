/**
 * 启动期残留轮清扫 — 把「被会话引用、但没有任何进程在写」的 `pending` / `error` 轮收场为 `interrupted`
 *
 * 存在理由：进程被强杀 / 崩溃后，`rounds/index.json` 里会留下永远 `pending` 的轮。
 * 打开会话时的打捞（`interruptedSalvage`）只覆盖本次加载窗口内的轮，旧会话里那些
 * 轮没人再看、也没人收场——于是面板上会一直挂着「执行中」。
 *
 * 三条边界（缺一条就是误杀或双写）：
 *   ① **只碰被会话引用的轮**：孤儿轮的归属是 GC（`sweepOrphans`），不是收场；
 *   ② **只碰本次启动前创建的轮**：启动之后才出现的 `pending` 轮，可能是另一个窗口
 *      正在跑的新轮，收场即误杀——`createdAt >= startedAt` 一律跳过；
 *   ③ **只碰静默够久的轮**：`fileMtimeMs` 距现在不足 `minSilenceMs` 的，视为仍在写
 *      （step 检查点会持续刷新轮文件 mtime），跳过。
 *
 * 收场动作**不自造**：走 `MessageHistory.appendInterrupted`（与运行期 / 打开会话打捞同一份
 * 实现），并带 `requireUnsettled` 让存储层拒掉「盘上已终态」的第二份写入——两个窗口同时
 * 清扫同一轮时，后到的那份不会把 `unanswered` 转化叠成两条。
 *
 * 残余风险（如实登记，不在这里消灭）：同 workspace 双窗口时，另一窗口跑着的轮若已
 * 超过 `minSilenceMs` 没有落盘（长 LLM 调用中途），仍可能被本进程收场。跨进程没有共享的
 * 「谁在跑」信号（`.memora/.lock` 是后启动者覆盖写、只用于告警，不是活性真源），所以
 * 这条只能靠「静默阈值 + 启动时刻」两道时间判据逼近，不能彻底关掉。
 */

import type { IRoundStore, Round, RoundStatus } from '@/memory/roundStore.js';
import { isRoundSettled } from '@/memory/roundStore.js';
import { MessageHistory } from '@/agent/messageHistory.js';
import { logger } from '@/logging/logger.js';

/** 默认静默阈值：轮文件 mtime 距今不足该值即视为「仍在写」 */
export const DEFAULT_PENDING_SWEEP_MIN_SILENCE_MS = 120_000;

/** 跳过原因（日志与测试判据共用；不参与任何持久化） */
export type PendingSweepSkipReason =
  'settled' | 'unreferenced' | 'active' | 'created-after-start' | 'fresh';

/** 清扫依赖 */
export interface PendingRoundSweepDeps {
  /** 轮存储（唯一物理写通道仍是 `save`） */
  readonly roundStore: IRoundStore;
  /** 被会话引用的轮 ID（真源 = 会话侧 `roundIds` 并集，现场派生后传入） */
  readonly referencedIds: readonly string[];
  /** 本次宿主启动时刻（ms）；该时刻之后创建的轮一律不碰 */
  readonly startedAt: number;
  /** 本进程已知活跃的轮（运行中 / 排队中）；跨进程不可见，只挡自己 */
  readonly activeRoundIds?: readonly string[];
  /** 当前时刻（ms，缺省 `Date.now()`；测试注入） */
  readonly now?: number;
  /** 静默阈值（ms，缺省 `DEFAULT_PENDING_SWEEP_MIN_SILENCE_MS`） */
  readonly minSilenceMs?: number;
  /** 轮文件 mtime（ms）；返回 null = 读不到。不提供则该判据不生效 */
  readonly fileMtimeMs?: (roundId: string) => number | null;
  /**
   * 收场正文派生（缺省不写 assistantMessage，只落状态与中断标记）
   *
   * 生产传入与「打开会话打捞」同一份 `deriveNarrateText`，避免两条路径对同一轮
   * 给出不同结果（一条有正文、一条没有）。
   */
  readonly deriveContent?: (round: Round) => string;
}

/** 清扫结果 */
export interface PendingRoundSweepResult {
  /** 已收场的轮 ID */
  readonly settled: readonly string[];
  /** 被跳过的轮与原因（只为可观测，不落盘） */
  readonly skipped: readonly {
    readonly roundId: string;
    readonly reason: PendingSweepSkipReason;
  }[];
}

/** 按状态取轮（`listByStatus` 在接口上是可选的） */
function collectUnsettled(store: IRoundStore): Round[] {
  const statuses: RoundStatus[] = ['pending', 'error'];
  if (typeof store.listByStatus === 'function') {
    return statuses.flatMap((status) => store.listByStatus?.(status) ?? []);
  }
  return store.listAll().filter((round) => statuses.includes(round.status));
}

/**
 * 执行一次清扫（串行；调用方负责只在启动期调一次）
 *
 * @returns 已收场 ID + 跳过清单
 */
export async function sweepStalePendingRounds(
  deps: PendingRoundSweepDeps,
): Promise<PendingRoundSweepResult> {
  const now = deps.now ?? Date.now();
  const minSilenceMs = deps.minSilenceMs ?? DEFAULT_PENDING_SWEEP_MIN_SILENCE_MS;
  const referenced = new Set(deps.referencedIds);
  const active = new Set(deps.activeRoundIds ?? []);
  const seen = new Set<string>();
  const settled: string[] = [];
  const skipped: { roundId: string; reason: PendingSweepSkipReason }[] = [];

  for (const round of collectUnsettled(deps.roundStore)) {
    if (seen.has(round.id)) continue;
    seen.add(round.id);

    if (isRoundSettled(round.status)) {
      skipped.push({ roundId: round.id, reason: 'settled' });
      continue;
    }
    if (!referenced.has(round.id)) {
      // 孤儿轮交给 sweepOrphans：这里收场会让「无引用轮」变成「已收场但仍无引用」，
      // 既不解决磁盘膨胀，又让 GC 判据多一种特例
      skipped.push({ roundId: round.id, reason: 'unreferenced' });
      continue;
    }
    if (active.has(round.id)) {
      skipped.push({ roundId: round.id, reason: 'active' });
      continue;
    }
    const createdAt = Date.parse(round.createdAt);
    if (!Number.isFinite(createdAt) || createdAt >= deps.startedAt) {
      // 启动后新建 = 可能是另一窗口正在跑的新轮（本进程与它没有共享活性信号）
      skipped.push({ roundId: round.id, reason: 'created-after-start' });
      continue;
    }
    const mtime = deps.fileMtimeMs?.(round.id) ?? null;
    if (mtime !== null && now - mtime < minSilenceMs) {
      skipped.push({ roundId: round.id, reason: 'fresh' });
      continue;
    }

    settled.push(round.id);
  }

  if (settled.length === 0) {
    logger.debug({ skipped: skipped.length }, 'pendingRoundSweep: 无残留轮需收场');
    return { settled, skipped };
  }

  // 收场走生产同一份实现（不自造第二份终态）：历史实例只借它的收场方法，
  // 不读会话、不建上下文；`currentSessionName` 仅用于日志。
  const history = new MessageHistory(undefined, undefined, 'sweep', deps.roundStore);
  for (const roundId of settled) {
    const round = deps.roundStore.getById(roundId);
    if (!round) continue;
    await history.appendInterrupted(roundId, {
      ...(deps.deriveContent ? { content: deps.deriveContent(round) } : {}),
      requireUnsettled: true,
    });
  }

  logger.info(
    {
      settled: settled.length,
      skipped: skipped.map((item) => `${item.roundId}:${item.reason}`),
    },
    'pendingRoundSweep: 启动期收场残留轮',
  );
  return { settled, skipped };
}

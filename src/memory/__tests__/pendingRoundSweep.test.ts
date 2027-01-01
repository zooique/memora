/**
 * 启动期残留轮清扫（`PENDING-ROUND-SWEEP-GAP-1`）内核侧验收
 *
 * 覆盖：
 *   ① 正向：被引用 + 启动前创建 + 静默超阈值 ⇒ 收场 interrupted，正文取 deriveContent
 *   ② 跳过三条：无引用 / 启动后创建 / 刚写过
 *   ③ 存储层幂等闸：`save(round, { requireUnsettled })` 在已终态时拒写，不传则放行
 *   ④ 并发双写：两次清扫同一轮 ⇒ unanswered 不叠份
 *   ⑤ 边界：`listByStatus` 缺失回落 `listAll`；返回终态轮走 `settled` 跳过
 */
import { describe, it, expect } from 'vitest';
import type { IRoundStore, Round, RoundStatus } from '@/memory/roundStore.js';
import { InMemoryRoundStore } from '@/memory/inMemoryRoundStore.js';
import { sweepStalePendingRounds } from '@/memory/pendingRoundSweep.js';
import { LOOP_CONSTANTS } from '@/agent/constants.js';

const LONG_AGO = Date.now() - 3_600_000;
const SILENCE_MS = 60_000;

/** 构造一条最小合法 Round（其余字段由 Round 可选定义兜底） */
function makeRound(
  id: string,
  status: RoundStatus,
  opts?: { createdAt?: number; pendingAsk?: Round['pendingAsk'] },
): Round {
  const createdAt = new Date(opts?.createdAt ?? LONG_AGO).toISOString();
  return {
    id,
    userMessage: { id: `${id}-u`, role: 'user', content: `问题 ${id}`, timestamp: createdAt },
    status,
    createdAt,
    ...(opts?.pendingAsk ? { pendingAsk: opts.pendingAsk } : {}),
  };
}

describe('sweepStalePendingRounds · 内核侧', () => {
  it('正向：被引用 + 启动前创建 + 静默超阈值 ⇒ 收场 interrupted 且写入派生正文', async () => {
    const store = new InMemoryRoundStore();
    store.save(makeRound('sweep-1', 'pending'));

    const result = await sweepStalePendingRounds({
      roundStore: store,
      referencedIds: ['sweep-1'],
      startedAt: Date.now(),
      minSilenceMs: SILENCE_MS,
      fileMtimeMs: () => Date.now() - 3_600_000,
      deriveContent: () => '先读了配置再改参数',
    });

    expect(result.settled).toEqual(['sweep-1']);
    const settled = store.getById('sweep-1')!;
    expect(settled.status).toBe('interrupted');
    expect(settled.completedAt).toBeDefined();
    expect(settled.assistantMessage?.content).toBe(
      '先读了配置再改参数' + LOOP_CONSTANTS.DEFAULT_INTERRUPTED_MARK,
    );
  });

  it('跳过三条：无引用 / 启动后创建 / 刚写过（轮文件 mtime 未超阈值）', async () => {
    const store = new InMemoryRoundStore();
    const startedAt = Date.now();
    store.save(makeRound('skip-orphan', 'pending'));
    store.save(makeRound('skip-new', 'pending', { createdAt: startedAt + 1_000 }));
    store.save(makeRound('skip-fresh', 'pending'));

    const result = await sweepStalePendingRounds({
      roundStore: store,
      referencedIds: ['skip-new', 'skip-fresh'],
      startedAt,
      minSilenceMs: SILENCE_MS,
      fileMtimeMs: (roundId) => (roundId === 'skip-fresh' ? Date.now() : Date.now() - 3_600_000),
    });

    expect(result.settled).toEqual([]);
    const reasons = Object.fromEntries(result.skipped.map((s) => [s.roundId, s.reason]));
    expect(reasons['skip-orphan']).toBe('unreferenced');
    expect(reasons['skip-new']).toBe('created-after-start');
    expect(reasons['skip-fresh']).toBe('fresh');
    expect(store.getById('skip-orphan')?.status).toBe('pending');
    expect(store.getById('skip-new')?.status).toBe('pending');
    expect(store.getById('skip-fresh')?.status).toBe('pending');
  });

  it('存储层幂等闸：盘上已终态 + requireUnsettled ⇒ 拒写；不传 ⇒ 放行', () => {
    const store = new InMemoryRoundStore();
    store.save(makeRound('gate-1', 'complete'));

    store.save(
      { ...store.getById('gate-1')!, status: 'interrupted', completedAt: new Date().toISOString() },
      { requireUnsettled: true },
    );
    expect(store.getById('gate-1')?.status).toBe('complete');

    store.save({ ...store.getById('gate-1')!, completedAt: new Date().toISOString() });
    expect(store.getById('gate-1')?.completedAt).toBeDefined();
  });

  it('并发双写：两次清扫同一轮 ⇒ unanswered 不叠份', async () => {
    const store = new InMemoryRoundStore();
    store.save(
      makeRound('race-1', 'pending', {
        pendingAsk: [
          { question: '第一个问题', options: ['A', 'B'] },
          { question: '第二个问题', options: ['C', 'D'] },
        ],
      }),
    );

    const deps = {
      roundStore: store,
      referencedIds: ['race-1'],
      startedAt: Date.now(),
      minSilenceMs: SILENCE_MS,
      fileMtimeMs: () => Date.now() - 3_600_000,
    };
    await Promise.all([sweepStalePendingRounds(deps), sweepStalePendingRounds(deps)]);

    const settled = store.getById('race-1')!;
    expect(settled.status).toBe('interrupted');
    expect(settled.interactiveInputs?.length).toBe(2);
    expect(settled.interactiveInputs?.every((input) => input.kind === 'unanswered')).toBe(true);
  });

  it('边界：store 无 listByStatus 时回落 listAll（终态轮不进待收场集）', async () => {
    const rounds: Round[] = [
      makeRound('fallback-1', 'pending'),
      makeRound('done-1', 'complete'),
      makeRound('failed-1', 'error'),
    ];
    /** 最小假 store：不提供 listByStatus，listAll 夹带一条终态轮 */
    const fakeStore: IRoundStore = {
      save: () => undefined,
      getById: (id) => rounds.find((r) => r.id === id) ?? null,
      getByIds: (ids) =>
        ids.map((id) => rounds.find((r) => r.id === id)).filter(Boolean) as Round[],
      listAll: () => rounds,
      delete: () => false,
      listOrphaned: () => [],
    };

    const result = await sweepStalePendingRounds({
      roundStore: fakeStore,
      referencedIds: ['fallback-1', 'done-1', 'failed-1'],
      startedAt: Date.now(),
      minSilenceMs: SILENCE_MS,
      fileMtimeMs: () => Date.now() - 3_600_000,
    });

    expect(result.settled).toEqual(['fallback-1']);
    expect(result.skipped.map((s) => s.roundId)).not.toContain('done-1');
  });

  it('防御：listByStatus 若返回终态轮 ⇒ 走 settled 跳过，不收场', async () => {
    const rounds: Round[] = [makeRound('fake-settled', 'complete')];
    /** 违约假 store：listByStatus 无视状态参数、返回终态轮（清扫须自行兜底） */
    const fakeStore: IRoundStore = {
      save: () => undefined,
      getById: (id) => rounds.find((r) => r.id === id) ?? null,
      getByIds: (ids) =>
        ids.map((id) => rounds.find((r) => r.id === id)).filter(Boolean) as Round[],
      listAll: () => rounds,
      listByStatus: () => rounds,
      delete: () => false,
      listOrphaned: () => [],
    };

    const result = await sweepStalePendingRounds({
      roundStore: fakeStore,
      referencedIds: ['fake-settled'],
      startedAt: Date.now(),
      minSilenceMs: SILENCE_MS,
      fileMtimeMs: () => Date.now() - 3_600_000,
    });

    expect(result.settled).toEqual([]);
    expect(result.skipped).toEqual([{ roundId: 'fake-settled', reason: 'settled' }]);
  });
});

// @vitest-environment node
/**
 * 启动期残留轮清扫（`PENDING-ROUND-SWEEP-GAP-1`）验收
 *
 * 覆盖四类判据：
 *   ① 收场幂等闸：`requireUnsettled` 在盘上已终态时拒写，不传则放行（checkpoint 路径不受影响）
 *   ② 清扫正向：被引用 + 启动前创建 + 静默超阈值的 pending 轮 ⇒ 收场 interrupted，正文取 narrate
 *   ③ 清扫跳过：启动后创建 / 刚写过 / 无引用 / 本进程活跃，四条各一次
 *   ④ 并发双写：两个清扫同时收场同一轮 ⇒ unanswered 转化不叠份
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Round, ProcessEvent } from '@zooique/memora';
import { sweepStalePendingRounds } from '@zooique/memora';
import { WorkspaceRoundStore } from '../workspaceRoundStore.js';
import { resolveProjectDataDir } from '../projectDataDir.js';
import { deriveNarrateText } from '../../../shared/narrateText.js';

vi.mock('vscode', () => ({
  Uri: { joinPath: (base: unknown, ...p: string[]) => ({ base, segments: p }), fsPath: '/mock' },
  window: {
    showInputBox: vi.fn(),
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
    activeTextEditor: undefined,
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/mock' } }],
    getConfiguration: vi.fn(() => ({ get: vi.fn(() => false) })),
    onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })),
  },
  commands: { registerCommand: vi.fn(), executeCommand: vi.fn() },
  EventEmitter: class {
    event = vi.fn();
    fire = vi.fn();
    dispose = vi.fn();
  },
}));

let ws: string;

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'memora-pending-sweep-'));
});

afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
});

const LONG_AGO = Date.now() - 3_600_000;
/** 测试显式传入的静默阈值（不依赖内核默认值：默认值改大改小不该让本文件红/绿） */
const SILENCE_MS = 60_000;

function makeRound(
  id: string,
  status: Round['status'],
  opts?: { createdAt?: number; narrate?: string },
): Round {
  const createdAt = new Date(opts?.createdAt ?? LONG_AGO).toISOString();
  const events: ProcessEvent[] = opts?.narrate
    ? [{ type: 'narrate', seq: 1, ts: createdAt, payload: { content: opts.narrate } }]
    : [];
  return {
    id,
    userMessage: { id: `${id}-u`, role: 'user', content: `问题 ${id}`, timestamp: createdAt },
    status,
    createdAt,
    ...(events.length > 0 ? { processEvents: events } : {}),
  };
}

function readRound(store: WorkspaceRoundStore, id: string): Round {
  void store;
  return JSON.parse(
    readFileSync(join(resolveProjectDataDir(ws), 'rounds', `${id}.json`), 'utf8'),
  ) as Round;
}

/** 把轮文件 mtime 拨旧（模拟「已静默」） */
function ageFile(store: WorkspaceRoundStore, id: string, ageMs: number): void {
  const at = (Date.now() - ageMs) / 1000;
  utimesSync(store.roundFilePath(id), at, at);
}

describe('① 收场幂等闸', () => {
  it('盘上已终态 + requireUnsettled ⇒ 拒写；不传 ⇒ 放行（checkpoint 读改写不受影响）', () => {
    const store = new WorkspaceRoundStore(ws);
    store.load();
    store.save(makeRound('gate-1', 'complete'));
    const settled = readRound(store, 'gate-1');

    store.save(
      { ...settled, status: 'interrupted', completedAt: new Date().toISOString() },
      {
        requireUnsettled: true,
      },
    );
    expect(readRound(store, 'gate-1').status).toBe('complete');

    // 同一轮、同一份已收场内容，不传闸 ⇒ 允许（过程事件增量落盘的真实形态）
    store.save({ ...settled, status: 'complete', completedAt: new Date().toISOString() });
    expect(readRound(store, 'gate-1').completedAt).toBeDefined();
  });
});

describe('② 清扫正向', () => {
  it('被引用 + 启动前创建 + 静默超阈值 ⇒ 收场 interrupted，正文取 narrate', async () => {
    const store = new WorkspaceRoundStore(ws);
    store.load();
    store.save(makeRound('sweep-1', 'pending', { narrate: '先读了配置再改参数' }));
    ageFile(store, 'sweep-1', SILENCE_MS + 60_000);

    const result = await sweepStalePendingRounds({
      roundStore: store,
      referencedIds: ['sweep-1'],
      startedAt: Date.now(),
      minSilenceMs: SILENCE_MS,
      deriveContent: (round) => deriveNarrateText(round.processEvents),
    });

    expect(result.settled).toEqual(['sweep-1']);
    const settled = readRound(store, 'sweep-1');
    expect(settled.status).toBe('interrupted');
    expect(settled.assistantMessage?.content).toContain('先读了配置再改参数');
  });
});

describe('③ 清扫跳过四条', () => {
  it('启动后创建 / 刚写过 / 无引用 / 本进程活跃', async () => {
    const store = new WorkspaceRoundStore(ws);
    store.load();
    const startedAt = Date.now();

    // 启动之后创建（另一窗口的新轮）
    store.save(makeRound('skip-new', 'pending', { createdAt: startedAt + 1_000 }));
    // 刚写过（仍在写）
    store.save(makeRound('skip-fresh', 'pending'));
    // 无引用（归 GC）
    store.save(makeRound('skip-orphan', 'pending'));
    // 本进程活跃
    store.save(makeRound('skip-active', 'pending'));
    for (const id of ['skip-new', 'skip-orphan', 'skip-active']) ageFile(store, id, 3_600_000);

    const result = await sweepStalePendingRounds({
      roundStore: store,
      referencedIds: ['skip-new', 'skip-fresh', 'skip-active'],
      activeRoundIds: ['skip-active'],
      startedAt,
      minSilenceMs: SILENCE_MS,
      // 只有 skip-fresh 的轮文件「刚刚被写过」，其余都静默了一小时
      fileMtimeMs: (roundId) => (roundId === 'skip-fresh' ? Date.now() : Date.now() - 3_600_000),
    });

    expect(result.settled).toEqual([]);
    const reasons = Object.fromEntries(result.skipped.map((s) => [s.roundId, s.reason]));
    expect(reasons['skip-new']).toBe('created-after-start');
    expect(reasons['skip-fresh']).toBe('fresh');
    expect(reasons['skip-orphan']).toBe('unreferenced');
    expect(reasons['skip-active']).toBe('active');
    for (const id of Object.keys(reasons)) {
      expect(readRound(store, id).status).toBe('pending');
    }
  });
});

describe('④ 并发双写', () => {
  it('两个清扫同时收场同一轮 ⇒ unanswered 不叠份', async () => {
    const store = new WorkspaceRoundStore(ws);
    store.load();
    const round = makeRound('race-1', 'pending');
    store.save({
      ...round,
      pendingAsk: [
        { question: '第一个问题', options: ['A', 'B'] },
        { question: '第二个问题', options: ['C', 'D'] },
      ],
    });
    ageFile(store, 'race-1', SILENCE_MS + 60_000);

    const deps = {
      roundStore: store,
      referencedIds: ['race-1'],
      startedAt: Date.now(),
      minSilenceMs: SILENCE_MS,
    };
    await Promise.all([sweepStalePendingRounds(deps), sweepStalePendingRounds(deps)]);

    const settled = readRound(store, 'race-1');
    expect(settled.status).toBe('interrupted');
    // 两道闸各挡一半：早退判据（isRoundSettled）+ 存储层 requireUnsettled，
    // 结果必须是每题恰好一条 unanswered，不是两条四条
    expect(settled.interactiveInputs?.length).toBe(2);
    expect(settled.interactiveInputs?.every((input) => input.kind === 'unanswered')).toBe(true);
  });
});

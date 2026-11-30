/**
 * historyLoad 单测 —— 派发归属（`dispatchedBy`）在重放投影里的透传
 *
 * 变异验证锚点：删掉 `loadRoundBasedHistory` 里的 `...(round.dispatchedBy ? {...} : {})`
 * 条件展开 → 「有值才透出」用例转红；改成无条件 `dispatchedBy: round.dispatchedBy`
 * → 「无值不多出键」用例转红（形状被 undefined 污染）。
 */
import { describe, it, expect } from 'vitest';
import type { Round } from '@zooique/memora';
import { loadRoundBasedHistory } from '../historyLoad.js';
import type { WorkspaceSessionViewLoader } from '../../../extension/host/sessionViewLoader.js';
import type { HostSessionStore } from '../../../extension/host/sessionStore.js';

/** 造一条最小落盘轮（只补投影读到的字段，其余按缺省） */
function makeRound(over: Partial<Round>): Round {
  return {
    id: 'r1',
    userMessage: {
      id: 'm1',
      role: 'user',
      content: '问',
      timestamp: '2026-11-30T00:00:00.000Z',
    },
    status: 'complete',
    createdAt: '2026-11-30T00:00:00.000Z',
    ...over,
  } as Round;
}

/** 空会话守卫需要的存储读口：只提供 getRoundIds（有轮才继续） */
const store = { getRoundIds: () => ['r1'] } as unknown as HostSessionStore;

/** 会话视图加载器桩：loadView 返回给定轮集合 */
function loaderWith(rounds: Round[]): WorkspaceSessionViewLoader {
  return { loadView: () => ({ rounds }) } as unknown as WorkspaceSessionViewLoader;
}

describe('loadRoundBasedHistory — dispatchedBy 透传', () => {
  it('落盘轮带 dispatchedBy 时投影透出（重放路径真源）', () => {
    const views = loadRoundBasedHistory(
      loaderWith([makeRound({ dispatchedBy: { from: 'creator', via: 'delegate' } })]),
      store,
      'sid',
    );
    expect(views).toHaveLength(1);
    expect(views[0]!.dispatchedBy).toEqual({ from: 'creator', via: 'delegate' });
  });

  it('落盘轮无 dispatchedBy 时投影不多出该键（条件展开，不污染形状）', () => {
    const views = loadRoundBasedHistory(loaderWith([makeRound({})]), store, 'sid');
    expect('dispatchedBy' in views[0]!).toBe(false);
  });
});

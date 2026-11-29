/**
 * 每轮文件改动清单 —— 采集归一 + 落盘合并的单测
 *
 * 变异验证锚点：
 *  - 去掉 `..` / 绝对路径过滤 → 越界用例转红（把点不开的路径收进清单）；
 *  - 去掉去重 → 重复用例转红（同文件一轮多次写会产生多行）；
 *  - checkpoint 去掉并集 → 续跑轮清单被后一次覆盖（用例转红）；
 *  - 早退条件不认「只有改动没有事件」→ 纯清单落盘用例转红。
 */
import { describe, expect, it } from 'vitest';
import type { IRoundStore, ProcessEvent, Round } from '@zooique/memora';
import type { FileChangeRecord } from '../../../extension/host/fileChangeTracker.js';
import { normalizeRoundChangedPath, noteRoundChangedFiles } from '../roundChangedFiles.js';
import { checkpointRoundEvents } from '../../panels/roundEventCheckpoint.js';

/** 造一条 tracker 记录（本测只消费 relPath；其余字段置空占位） */
function rec(relPath: string): FileChangeRecord {
  return {
    path: relPath,
    relPath,
    beforeContent: null,
    afterContent: null,
    writeCount: 1,
    updatedAt: 0,
  };
}

/** 造一条最小过程事件（非 thought，折叠函数原样透传） */
function toolEvent(seq: number): ProcessEvent {
  return {
    type: 'tool_result',
    seq,
    ts: '2026-11-29T00:00:00.000Z',
    payload: { toolCallId: `t-${seq}`, name: 'write_file', ok: true, summary: 'ok' },
  };
}

/** 内存版 round store（getByIdFresh 与 getById 返回同一对象，测试聚焦合并语义） */
function createStore(initial: Round): {
  store: IRoundStore;
  saved: Round[];
  current: () => Round;
} {
  let round = initial;
  const saved: Round[] = [];
  const store = {
    getById: (id: string) => (id === round.id ? round : null),
    getByIdFresh: (id: string) => (id === round.id ? round : null),
    save: (next: Round) => {
      round = next;
      saved.push(next);
    },
  } as unknown as IRoundStore;
  return { store, saved, current: () => round };
}

describe('normalizeRoundChangedPath', () => {
  it('反斜杠统一为 POSIX，保留多级目录', () => {
    expect(normalizeRoundChangedPath('src\\agent\\loop.ts')).toBe('src/agent/loop.ts');
  });

  it('去掉 ./ 前缀', () => {
    expect(normalizeRoundChangedPath('./docs/a.md')).toBe('docs/a.md');
  });

  it('拒绝工作区外（..）与绝对形态', () => {
    expect(normalizeRoundChangedPath('../outside.ts')).toBeNull();
    expect(normalizeRoundChangedPath('/etc/passwd')).toBeNull();
    expect(normalizeRoundChangedPath('C:\\proj\\a.ts')).toBeNull();
    expect(normalizeRoundChangedPath('')).toBeNull();
  });
});

describe('noteRoundChangedFiles', () => {
  it('按轮归集、同文件去重、保留首次出现顺序', () => {
    const byRound = new Map<string, string[]>();
    noteRoundChangedFiles(byRound, 'r1', rec('b.ts'));
    noteRoundChangedFiles(byRound, 'r1', [rec('a.ts'), rec('b.ts')]);
    expect(byRound.get('r1')).toEqual(['b.ts', 'a.ts']);
  });

  it('无归轮键 / 无记录时不产生分桶（与过程事件同一归属判据）', () => {
    const byRound = new Map<string, string[]>();
    noteRoundChangedFiles(byRound, undefined, rec('a.ts'));
    noteRoundChangedFiles(byRound, 'r1', null);
    noteRoundChangedFiles(byRound, 'r1', []);
    expect(byRound.size).toBe(0);
  });

  it('区外路径被过滤，不污染清单', () => {
    const byRound = new Map<string, string[]>();
    noteRoundChangedFiles(byRound, 'r1', [rec('../out.ts'), rec('src/in.ts')]);
    expect(byRound.get('r1')).toEqual(['src/in.ts']);
  });
});

describe('checkpointRoundEvents — 改动清单落盘', () => {
  const base = (over: Partial<Round> = {}): Round =>
    ({
      id: 'r1',
      userMessage: { id: 'm1', role: 'user', content: 'q', timestamp: 't1' },
      status: 'pending',
      createdAt: 't1',
      ...over,
    }) as Round;

  it('与盘上已有清单按路径并集（续跑不被覆盖）', () => {
    const { store, current } = createStore(base({ changedFiles: ['a.ts', 'b.ts'] }));
    checkpointRoundEvents(store, 'r1', [toolEvent(1)], ['b.ts', 'c.ts']);
    expect(current().changedFiles).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  it('只有改动、没有事件时仍落盘（早退条件已放宽）', () => {
    const { store, saved, current } = createStore(base());
    checkpointRoundEvents(store, 'r1', [], ['src/a.ts']);
    expect(saved).toHaveLength(1);
    expect(current().changedFiles).toEqual(['src/a.ts']);
  });

  it('事件与改动都空 → 不写盘（零冗余）', () => {
    const { store, saved } = createStore(base());
    checkpointRoundEvents(store, 'r1', [], []);
    expect(saved).toHaveLength(0);
  });
});

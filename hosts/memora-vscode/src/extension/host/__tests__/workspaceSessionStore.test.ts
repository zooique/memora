/**
 * WorkspaceSessionStore 单元测试（ISessionStore 契约 + truncateFrom）
 *
 * 覆盖两类：
 *   - ISessionStore 契约：round 写入/loadMessages 往返、
 *     metas 三件套、落盘持久化往返、损坏降级
 *   - truncate-from-turn 语义（对话闭环管理，锚 = Round.id）：
 *     - 删除目标轮及其之后所有轮（身份精确定位，不做时间窗猜测）
 *     - 目标为最后一轮时只删该轮
 *     - 锚点 roundId 不存在 → no-op 返回 false
 *     - 相邻两个中断轮（DELETE-ANCHOR-1 形态）不得删错目标
 *     - 空会话 / 全 tool 消息容错
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Round } from '@zooique/memora';
import { getSessionDisplayName } from '@zooique/memora';
import { WorkspaceSessionStore } from '../sessionStore.js';
import { DEFAULT_SWEEP_MIN_AGE_MS, WorkspaceRoundStore } from '../workspaceRoundStore.js';
// 临时目录统一入口：建目录 + 模块顶层注册清理（禁止裸 mkdtempSync，见 helpers/tmpDir.ts）
import { makeTempDir } from '../../../__tests__/helpers/tmpDir.js';
import { resolveProjectDataDir } from '../projectDataDir.js';

/** 播种一轮问答闭环（round-based：user/assistant 成对写入 RoundStore 并登记 roundId）
 *
 *  @param status 覆盖轮状态（缺省 assistant ? 'complete' : 'pending'）——
 *        用于播种「中断收场轮」（'interrupted'）等非 complete 终态
 */
function seedRound(
  store: WorkspaceSessionStore,
  roundStore: WorkspaceRoundStore,
  date: string,
  session: string,
  user: { content: string; ts: string },
  assistant?: { content: string; ts: string },
  status?: Round['status'],
): string {
  const roundId = `round-${roundStore.size() + 1}`;
  const round: Round = {
    id: roundId,
    userMessage: {
      id: `${roundId}-user`,
      role: 'user',
      content: user.content,
      timestamp: user.ts,
    },
    ...(assistant
      ? {
          assistantMessage: {
            id: `${roundId}-assistant`,
            role: 'assistant',
            content: assistant.content,
            timestamp: assistant.ts,
          },
        }
      : {}),
    status: status ?? (assistant ? 'complete' : 'pending'),
    createdAt: user.ts,
    ...(assistant ? { completedAt: assistant.ts } : {}),
  };
  roundStore.save(round);
  const sessionId = `${date}-${session}`;
  // 先落占位元数据（模拟内核 appendUser 后会话自动出现），再登记 roundId——
  // 使 appendRoundId 内的 messageCount/updatedAt 同步生效（与生产时序一致）
  store.updateSessionMeta(sessionId, {});
  store.appendRoundId(sessionId, roundId);
  return roundId;
}

/** 铺三问答闭环的会话 [u1,a1,u2,a2,u3,a3] */
function seedThreeTurns(
  store: WorkspaceSessionStore,
  roundStore: WorkspaceRoundStore,
  /** 三条轮的创建/消息时刻（缺省 'u1' 等不可解析占位，仅用于不涉及物理回收的用例） */
  ts = 'u1',
): void {
  seedRound(
    store,
    roundStore,
    '2026-08-16',
    'main',
    { content: '问题一', ts },
    { content: '回答一', ts },
  );
  seedRound(
    store,
    roundStore,
    '2026-08-16',
    'main',
    { content: '问题二', ts },
    { content: '回答二', ts },
  );
  seedRound(
    store,
    roundStore,
    '2026-08-16',
    'main',
    { content: '问题三', ts },
    { content: '回答三', ts },
  );
}

/**
 * 铺 [中断, 中断, 完成]：DELETE-ANCHOR-1 的复现形态。
 *
 * 旧 ts 锚在此形态必然出错——两个中断轮都没有 assistant ts 可命中，下界匹配落到第三轮的
 * assistant，而「上折回」只能退一层（退到第二轮），于是点第一轮的删除会删掉第三轮、
 * 第一轮原地不动（静默删错目标）。按 roundId 定位则与形态无关。
 */
function seedTwoInterruptedThenDone(
  store: WorkspaceSessionStore,
  roundStore: WorkspaceRoundStore,
): void {
  const seed = (
    content: string,
    ts: string,
    assistant?: { content: string; ts: string },
    status?: 'interrupted',
  ): string =>
    seedRound(store, roundStore, '2026-08-16', 'main', { content, ts }, assistant, status);
  seed('问题一', '2026-08-16T09:00:00.000Z', undefined, 'interrupted');
  seed('问题二', '2026-08-16T09:00:04.000Z', undefined, 'interrupted');
  seed('问题三', '2026-08-16T09:00:10.000Z', {
    content: '回答三',
    ts: '2026-08-16T09:00:11.000Z',
  });
}

describe('WorkspaceSessionStore.truncateFrom', () => {
  /** 临时工作区路径（每用例独立，避免落盘文件互相污染） */
  let store: WorkspaceSessionStore;
  /** 问答闭环物理存储（与 store 共享实例） */
  let roundStore: WorkspaceRoundStore;

  beforeEach(() => {
    const dir = makeTempDir('memora-session-test-');
    roundStore = new WorkspaceRoundStore(dir);
    roundStore.load();
    store = new WorkspaceSessionStore(dir, roundStore);
    store.load();
  });

  it('删除中间轮：从该轮截断到会话末尾（按身份定位，不做时间窗猜测）', () => {
    seedThreeTurns(store, roundStore);
    // 删 round-2 → 截断 round-2 及之后 → 剩 [问题一, 回答一]
    const res = store.truncateFrom('2026-08-16', 'main', 'round-2');
    expect(res.ok).toBe(true);
    const left = store.loadMessages('2026-08-16', 'main');
    expect(left.map((m) => m.content)).toEqual(['问题一', '回答一']);
    // 被回收（引用归零）的 Round 列表返回，供联动软删记忆摘要（⑥）：round-2/round-3 全删
    expect(res.removedIds).toEqual(['round-2', 'round-3']);
  });

  it('删除最后一条问答闭环：只删该轮，保留前两轮', () => {
    seedThreeTurns(store, roundStore);
    const res = store.truncateFrom('2026-08-16', 'main', 'round-3');
    expect(res.ok).toBe(true);
    expect(res.removedIds).toEqual(['round-3']);
    const left = store.loadMessages('2026-08-16', 'main');
    expect(left.map((m) => m.content)).toEqual(['问题一', '回答一', '问题二', '回答二']);
  });

  it('锚点 roundId 不存在 → no-op 返回 false，会话不变（陈旧 DOM 不许误删）', () => {
    seedThreeTurns(store, roundStore);
    expect(store.truncateFrom('2026-08-16', 'main', 'round-404').ok).toBe(false);
    expect(store.loadMessages('2026-08-16', 'main')).toHaveLength(6);
  });

  it('截断结果带出起点轮的 user 原文（COPY-2 regenerate 重发真源）', () => {
    seedThreeTurns(store, roundStore);
    // 锚 round-3 → removedUserText = 该轮 user 原文（问题三），重发文本以 store 为准
    const res = store.truncateFrom('2026-08-16', 'main', 'round-3');
    expect(res.ok).toBe(true);
    expect(res.removedUserText).toBe('问题三');
  });

  it('空会话 → false 不抛错', () => {
    expect(store.truncateFrom('2026-08-16', 'main', 'round-1').ok).toBe(false);
  });

  it('截断后同步会话标题 messageCount（元数据一致）', () => {
    seedThreeTurns(store, roundStore);
    store.truncateFrom('2026-08-16', 'main', 'round-2');
    const meta = store.getSessionMeta('2026-08-16-main');
    expect(meta?.messageCount).toBe(2);
  });

  it('末尾中断轮（无 assistant 收场）可按身份删除——不再依赖「锚 >= 末轮 user ts」兜底', () => {
    seedRound(
      store,
      roundStore,
      '2026-08-16',
      'main',
      { content: '问题一', ts: '2026-08-16T09:00:00.000Z' },
      { content: '回答一', ts: '2026-08-16T09:00:01.000Z' },
    );
    seedRound(
      store,
      roundStore,
      '2026-08-16',
      'main',
      { content: '问题二', ts: '2026-08-16T09:00:04.000Z' },
      undefined,
      'interrupted',
    );
    const res = store.truncateFrom('2026-08-16', 'main', 'round-2');
    expect(res.ok).toBe(true);
    expect(res.removedIds).toEqual(['round-2']);
    const left = store.loadMessages('2026-08-16', 'main');
    expect(left.map((m) => m.content)).toEqual(['问题一', '回答一']);
  });

  it('删除中间中断轮（无 assistant 收场）：按身份截断，连其后完成轮一并删', () => {
    seedRound(
      store,
      roundStore,
      '2026-08-16',
      'main',
      { content: '问题一', ts: '2026-08-16T09:00:00.000Z' },
      { content: '回答一', ts: '2026-08-16T09:00:01.000Z' },
    );
    seedRound(
      store,
      roundStore,
      '2026-08-16',
      'main',
      { content: '问题二', ts: '2026-08-16T09:00:04.000Z' },
      undefined,
      'interrupted',
    );
    seedRound(
      store,
      roundStore,
      '2026-08-16',
      'main',
      { content: '问题三', ts: '2026-08-16T09:00:10.000Z' },
      { content: '回答三', ts: '2026-08-16T09:00:11.000Z' },
    );
    // 锚 = 中断轮自身 roundId：截断面与 done 轮完全一致，不再需要「上折回」这种时间窗猜测
    const res = store.truncateFrom('2026-08-16', 'main', 'round-2');
    expect(res.ok).toBe(true);
    expect(res.removedIds).toEqual(['round-2', 'round-3']);
    const left = store.loadMessages('2026-08-16', 'main');
    expect(left.map((m) => m.content)).toEqual(['问题一', '回答一']);
  });

  it('done 轮删除：前一轮是中断轮也不误折（锚是身份，不存在「折回」这一步）', () => {
    seedRound(
      store,
      roundStore,
      '2026-08-16',
      'main',
      { content: '问题一', ts: '2026-08-16T09:00:00.000Z' },
      { content: '回答一', ts: '2026-08-16T09:00:01.000Z' },
    );
    seedRound(
      store,
      roundStore,
      '2026-08-16',
      'main',
      { content: '问题二', ts: '2026-08-16T09:00:04.000Z' },
      undefined,
      'interrupted',
    );
    seedRound(
      store,
      roundStore,
      '2026-08-16',
      'main',
      { content: '问题三', ts: '2026-08-16T09:00:10.000Z' },
      { content: '回答三', ts: '2026-08-16T09:00:11.000Z' },
    );
    const res = store.truncateFrom('2026-08-16', 'main', 'round-3');
    expect(res.ok).toBe(true);
    expect(res.removedIds).toEqual(['round-3']);
    const left = store.loadMessages('2026-08-16', 'main');
    expect(left.map((m) => m.content)).toEqual(['问题一', '回答一', '问题二']);
  });

  it('DELETE-ANCHOR-1 相邻两个中断轮：删第二个只删它与其后完成轮，首轮保留', () => {
    seedTwoInterruptedThenDone(store, roundStore);
    const res = store.truncateFrom('2026-08-16', 'main', 'round-2');
    expect(res.ok).toBe(true);
    expect(res.removedIds).toEqual(['round-2', 'round-3']);
    const left = store.loadMessages('2026-08-16', 'main');
    expect(left.map((m) => m.content)).toEqual(['问题一']);
  });

  it('DELETE-ANCHOR-1 相邻两个中断轮：删第一个清空会话（旧 ts 锚会删第三轮、留下首轮）', () => {
    seedTwoInterruptedThenDone(store, roundStore);
    const res = store.truncateFrom('2026-08-16', 'main', 'round-1');
    expect(res.ok).toBe(true);
    expect(res.removedIds).toEqual(['round-1', 'round-2', 'round-3']);
    expect(store.loadMessages('2026-08-16', 'main')).toEqual([]);
  });
});

describe('WorkspaceSessionStore ISessionStore 契约', () => {
  /** 临时工作区路径（每用例独立） */
  let dir: string;
  /** 被测实例（默认已 load） */
  let store: WorkspaceSessionStore;
  /** 问答闭环物理存储（与 store 共享实例） */
  let roundStore: WorkspaceRoundStore;

  beforeEach(() => {
    dir = makeTempDir('memora-session-contract-');
    roundStore = new WorkspaceRoundStore(dir);
    roundStore.load();
    store = new WorkspaceSessionStore(dir, roundStore);
    store.load();
  });

  it('round 写入 / loadMessages 往返 + meta 同步（messageCount/updatedAt）', () => {
    seedRound(store, roundStore, '2026-08-17', 'main', {
      content: '你好',
      ts: '2026-08-17T00:00:00.000Z',
    });
    const list = store.loadMessages('2026-08-17', 'main');
    expect(list).toHaveLength(1);
    expect(list[0]?.role).toBe('user');
    expect(list[0]?.content).toBe('你好');
    const meta = store.getSessionMeta('2026-08-17-main');
    // round-based 估算：单个问答闭环计为 2 条（内核同款 roundIds.length*2）
    expect(meta?.messageCount).toBe(2);
    expect(meta?.displayName).toBeTruthy();
  });

  it('loadMessages 返回副本：修改返回值不污染存储', () => {
    seedRound(store, roundStore, '2026-08-17', 'main', { content: '原内容', ts: 't1' });
    const list = store.loadMessages('2026-08-17', 'main');
    list[0]!.content = '篡改';
    expect(store.loadMessages('2026-08-17', 'main')[0]?.content).toBe('原内容');
  });

  it('loadMessages：interrupted 轮同样展开 user+assistant（与内核同口径，漏计即丢 LLM 上下文）', () => {
    // 与内核 inMemorySessionStore.loadMessages 逐字同构；判据同为 isRoundSettled。
    // 中断轮 = 等同用户点停止的正常 turn，重开会话后须能把该轮回复注入 LLM 历史。
    seedRound(
      store,
      roundStore,
      '2026-08-17',
      'main',
      { content: '被取消的提问', ts: 'i1' },
      { content: '半截回答', ts: 'i2' },
      'interrupted',
    );
    const list = store.loadMessages('2026-08-17', 'main');
    expect(list).toHaveLength(2);
    expect(list[1]?.role).toBe('assistant');
    expect(list[1]?.content).toBe('半截回答');
    // O(1) 缓存口径（roundIds.length * 2）与精确口径仍等价
    expect(store.getSessionMeta('2026-08-17-main')?.messageCount).toBe(2);
  });

  it('loadMessages：窗口内轮次带 attachments，窗口外衰减（生产路径，真机断点B）', () => {
    // restoreHistory 生产链唯一上游（switchToSession → loadSessionMessages → 本方法）。
    // 真机验收 IMG-2 第 13 子块：本方法曾丢 attachments ⇒ 重启后历史图全灭（模型只见
    // 纯文本连占位都没有）；判据与内核 messageHistory.loadRoundBasedMessages 同构。
    const ref: import('@zooique/memora').ImageRef = {
      sha256: 'a'.repeat(64),
      mime: 'image/png',
      width: 64,
      height: 32,
      bytes: 1234,
      name: 'hist.png',
    };
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const roundId = `round-img-${i}`;
      ids.push(roundId);
      roundStore.save({
        id: roundId,
        userMessage: {
          id: `${roundId}-user`,
          role: 'user',
          content: `带图轮 ${i}`,
          timestamp: `2026-08-17T00:0${i}:00.000Z`,
          attachments: [ref],
        },
        assistantMessage: {
          id: `${roundId}-assistant`,
          role: 'assistant',
          content: `答 ${i}`,
          timestamp: `2026-08-17T00:0${i}:30.000Z`,
        },
        status: 'complete',
        createdAt: `2026-08-17T00:0${i}:00.000Z`,
        completedAt: `2026-08-17T00:0${i}:30.000Z`,
      });
    }
    store.setRoundIds('2026-08-17-main', ids);

    const list = store.loadMessages('2026-08-17', 'main');
    expect(list).toHaveLength(12);
    // currentIdx=5，窗口 RETAIN_IMAGE_ROUNDS=4 → 第 2..5 轮带图，第 0/1 轮衰减
    const users = list.filter((m) => m.role === 'user');
    expect(users[0]?.attachments).toBeUndefined();
    expect(users[1]?.attachments).toBeUndefined();
    expect(users[2]?.attachments).toEqual([ref]);
    expect(users[5]?.attachments).toEqual([ref]);
    // 衰减只剥图：content/roundId 恒不变（文本永不衰减）
    expect(users[0]?.content).toBe('带图轮 0');
    expect(users[0]?.roundId).toBe('round-img-0');
  });

  it('持久化往返：新实例 load 可恢复消息/标题', () => {
    seedRound(store, roundStore, '2026-08-17', 'main', { content: '你好', ts: 't1' });
    store.setSessionTitle?.('2026-08-17-main', '会话一');
    // 模拟重启：同一工作区新建实例并 load
    const reopened = new WorkspaceSessionStore(dir);
    reopened.load();
    expect(reopened.loadMessages('2026-08-17', 'main')).toHaveLength(1);
    expect(reopened.getSessionMeta('2026-08-17-main')?.displayName).toBe('会话一');
  });

  it('setSessionTitle 不改 updatedAt（改名非活跃事件）', () => {
    seedRound(store, roundStore, '2026-08-17', 'main', {
      content: 'x',
      ts: '2026-08-17T00:00:00.000Z',
    });
    const before = store.getSessionMeta('2026-08-17-main')?.updatedAt;
    store.setSessionTitle?.('2026-08-17-main', '改名');
    expect(store.getSessionMeta('2026-08-17-main')?.updatedAt).toBe(before);
    expect(store.getSessionMeta('2026-08-17-main')?.displayName).toBe('改名');
  });

  it('appendRoundId 后 meta 的 updatedAt/messageCount 当场落盘（重启不回退）', () => {
    // 2026-12-22 真机：杀扩展宿主重启后会话列表从「刚刚」回退到会话创建时刻（14:23），
    // 而盘上末轮是 17:08——appendRoundId 只刷内存 meta、不落盘。判据：新实例 load 后
    // 读到的 updatedAt / messageCount 必须等于旧实例内存里的最新值。
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-22T06:23:20.206Z'));
      seedRound(store, roundStore, '2026-12-22', 'smxybi4y3', {
        content: '第一轮',
        ts: '2026-12-22T06:23:20.000Z',
      });
      vi.setSystemTime(new Date('2026-12-22T09:08:28.000Z'));
      seedRound(store, roundStore, '2026-12-22', 'smxybi4y3', {
        content: '第二轮',
        ts: '2026-12-22T09:08:28.000Z',
      });
      const live = store.getSessionMeta('2026-12-22-smxybi4y3');
      expect(live?.updatedAt).toBe('2026-12-22T09:08:28.000Z');
      expect(live?.messageCount).toBe(4);

      const reopened = new WorkspaceSessionStore(dir);
      reopened.load();
      const afterRestart = reopened.getSessionMeta('2026-12-22-smxybi4y3');
      expect(afterRestart?.updatedAt).toBe(live?.updatedAt);
      expect(afterRestart?.messageCount).toBe(live?.messageCount);
    } finally {
      vi.useRealTimers();
    }
  });

  it('listSessionMetas 按 updatedAt 降序（最新在前）', () => {
    // updatedAt = 写入时刻（new Date().toISOString()），非消息 timestamp——
    // 用 fake timers 确定性制造两次写入的时间差，避免毫秒级竞态导致排序不稳定
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-08-16T10:00:00.000Z'));
      seedRound(store, roundStore, '2026-08-16', 'main', {
        content: 'a',
        ts: '2026-08-16T00:00:00.000Z',
      });
      vi.setSystemTime(new Date('2026-08-17T10:00:00.000Z'));
      seedRound(store, roundStore, '2026-08-17', 'main', {
        content: 'b',
        ts: '2026-08-17T00:00:00.000Z',
      });
      const metas = store.listSessionMetas();
      expect(metas[0]?.sessionId).toBe('2026-08-17-main');
      expect(metas[1]?.sessionId).toBe('2026-08-16-main');
    } finally {
      vi.useRealTimers();
    }
  });

  it('deleteSession：删除消息 + meta + 回收无会话引用的超龄 Round（派生集合判 0）', () => {
    const roundId = seedRound(store, roundStore, '2026-08-17', 'main', {
      content: '你好',
      // 超龄（>24h）：物理回收走 sweepOrphans 同一套存活保护，新轮不参与本判据
      ts: '2026-08-17T00:00:00.000Z',
    });
    store.setSessionTitle?.('2026-08-17-main', '会话一');
    const removedIds = store.deleteSession('2026-08-17-main');
    expect(store.getSessionMeta('2026-08-17-main')).toBeUndefined();
    expect(store.listSessions()).not.toContain('2026-08-17-main');
    // 先注销会话 roundIds → 现场派生引用集合判 0 ⇒ 移入回收站（不读轮上的引用状态）
    expect(roundStore.getById(roundId)).toBeNull();
    // 返回值 = 被回收的 Round 列表（供调用方联动软删记忆摘要）
    expect(removedIds).toEqual([roundId]);
  });

  it('deleteSession：分叉共享轮安全保留（仍被其他会话 roundIds 引用）', () => {
    const roundId = seedRound(store, roundStore, '2026-08-17', 'main', { content: 'x', ts: 't1' });
    // 分叉引用 = 另一会话 roundIds 共享同一 Round（指针复制，轮文件不改写）
    store.setRoundIds('2026-08-17-fork', [roundId]);
    const removedIds = store.deleteSession('2026-08-17-main');
    // Round 仍被分叉会话引用 → 保留（delete 无引用计数护栏，保护来自引用集合派生）
    expect(roundStore.getById(roundId)).not.toBeNull();
    // 返回值不含共享轮（未回收 → 不联动记忆，共享会话摘要保留）
    expect(removedIds).toEqual([]);
    // 会话侧指针已清除
    expect(store.getSessionMeta('2026-08-17-main')).toBeUndefined();
  });

  it('会话文件损坏 → load 降级为空不抛错', () => {
    // 旧单文件（迁移源）损坏：跳过迁移但保留文件（可人工修复），本次启动只见已有会话文件（空）
    mkdirSync(resolveProjectDataDir(dir), { recursive: true });
    writeFileSync(join(resolveProjectDataDir(dir), 'sessions.json'), '{invalid json', 'utf8');
    const s = new WorkspaceSessionStore(dir);
    expect(() => s.load()).not.toThrow();
    expect(s.listSessions()).toEqual([]);
    // 未迁走（坏档不删），下次启动仍会尝试（人修好后可续摊）
    expect(existsSync(join(resolveProjectDataDir(dir), 'sessions.json'))).toBe(true);
  });
});

describe('WorkspaceSessionStore.updateSessionMeta（双层命名写点）', () => {
  /** 临时工作区路径（每用例独立） */
  let dir: string;
  let store: WorkspaceSessionStore;
  /** 问答闭环物理存储（与 store 共享实例） */
  let roundStore: WorkspaceRoundStore;

  beforeEach(() => {
    dir = makeTempDir('memora-session-updateMeta-');
    roundStore = new WorkspaceRoundStore(dir);
    roundStore.load();
    store = new WorkspaceSessionStore(dir, roundStore);
    store.load();
  });

  it('SessionNamer 首轮自动命名：写入 autoName+displayName，历史列表显示真实名', () => {
    seedRound(store, roundStore, '2026-08-26', 'main', { content: '帮我写排序算法', ts: 't1' });
    // 模拟内核 SessionNamer.ensureSessionTitle 首轮写入（autoName 与 displayName 同值）
    store.updateSessionMeta('2026-08-26-main', {
      autoName: '排序算法实现',
      displayName: '排序算法实现',
    });
    const meta = store.getSessionMeta('2026-08-26-main');
    expect(meta?.autoName).toBe('排序算法实现');
    expect(meta?.displayName).toBe('排序算法实现');
    // 历史列表标题（getSessionDisplayName 优先 displayName）
    expect(getSessionDisplayName(meta)).toBe('排序算法实现');
    // 推送历史列表时透出真实名（复刻 pushSessionList 的 title 取值）
    expect(
      store
        .listSessionMetas()
        .some(
          (m) => m.sessionId === '2026-08-26-main' && getSessionDisplayName(m) === '排序算法实现',
        ),
    ).toBe(true);
  });

  it('首轮自动命名覆盖占位 displayName（解决"历史不显示名字"）', () => {
    // round 登记后 getSessionMeta 兜底提供占位标题（词形归宿主 l10n：单测无 zh bundle ⇒ 断言英文源键）
    seedRound(store, roundStore, '2026-08-26', 'main', { content: 'x', ts: 't1' });
    expect(getSessionDisplayName(store.getSessionMeta('2026-08-26-main'))).toMatch(/^New session /);
    // 首轮对话后 SessionNamer 写入真实名 → 覆盖占位
    store.updateSessionMeta('2026-08-26-main', {
      autoName: '真实标题',
      displayName: '真实标题',
    });
    expect(getSessionDisplayName(store.getSessionMeta('2026-08-26-main'))).toBe('真实标题');
  });

  it('手动改名（renameSession）：仅改 displayName，保留 autoName（双层解耦）', () => {
    seedRound(store, roundStore, '2026-08-26', 'main', { content: 'x', ts: 't1' });
    store.updateSessionMeta('2026-08-26-main', {
      autoName: '自动名',
      displayName: '自动名',
    });
    // 用户手动改名：只传 displayName
    store.updateSessionMeta('2026-08-26-main', { displayName: '我改的名' });
    const meta = store.getSessionMeta('2026-08-26-main');
    expect(meta?.autoName).toBe('自动名'); // 保留 LLM 只读名
    expect(meta?.displayName).toBe('我改的名'); // 覆盖
    expect(getSessionDisplayName(meta)).toBe('我改的名'); // 显示名优先用户改的
  });

  it('setSessionTitle 仍工作且保留 autoName（单一写点回归，改名不 wipe 只读名）', () => {
    seedRound(store, roundStore, '2026-08-26', 'main', { content: 'x', ts: 't1' });
    store.updateSessionMeta('2026-08-26-main', {
      autoName: '自动名',
      displayName: '自动名',
    });
    store.setSessionTitle('2026-08-26-main', '改名');
    const meta = store.getSessionMeta('2026-08-26-main');
    expect(meta?.displayName).toBe('改名');
    expect(meta?.autoName).toBe('自动名'); // 改名经 updateSessionMeta 收口，不抹除 autoName
  });

  it('改名不改 updatedAt（与 setSessionTitle 旧契约一致）', () => {
    seedRound(store, roundStore, '2026-08-26', 'main', {
      content: 'x',
      ts: '2026-08-26T00:00:00.000Z',
    });
    const before = store.getSessionMeta('2026-08-26-main')?.updatedAt;
    store.updateSessionMeta('2026-08-26-main', { displayName: '改名' });
    expect(store.getSessionMeta('2026-08-26-main')?.updatedAt).toBe(before);
  });

  it('无既有 meta 时 messageCount 由 roundIds 派生（分叉路径禁写 0）+ createdAt 不丢', () => {
    // 复刻内核 messageHistory.forkSession 时序（setRoundIds → updateSessionMeta）：分叉只搬
    // Round 指针 + 写 createdAt，**不预建 meta**。此刻 setRoundIds 内的计数回写因
    // `if (!meta) return` 提前退出，故 updateSessionMeta 走的是「无既有 meta」分支——
    // 该分支若写 0，分叉会话的 meta 就留下假值 0（getSessionMeta 见 meta 即返回，
    // 不走占位兜底）。
    store.setRoundIds('2026-09-21-forked', ['round-f1', 'round-f2', 'round-f3']);
    // meta 尚未落库 → getSessionMeta 走 roundIds 占位兜底（真值 3 轮 = 6 条）
    expect(store.getSessionMeta('2026-09-21-forked')?.messageCount).toBe(6);

    store.updateSessionMeta('2026-09-21-forked', { createdAt: '2026-09-21T00:00:00.000Z' });

    const meta = store.getSessionMeta('2026-09-21-forked');
    // 与内核 InMemorySessionStore.deriveMessageCount 同源：roundIds.length * 2
    expect(meta?.messageCount).toBe(6);
    // 合并语义是「基底 + 覆盖」而非白名单重建：内核传入的 createdAt 必须留存
    expect(meta?.createdAt).toBe('2026-09-21T00:00:00.000Z');

    // 落盘真相源复核：createdAt 一旦丢弃即不可恢复，须经 JSON 往返仍在
    const reopened = new WorkspaceSessionStore(dir);
    reopened.load();
    const persisted = reopened.getSessionMeta('2026-09-21-forked');
    expect(persisted?.createdAt).toBe('2026-09-21T00:00:00.000Z');
    expect(persisted?.messageCount).toBe(6);
  });

  // ── 归档防重快照（archivedMessageCount）透传与保护 ──
  // 背景：内核 SessionArchiver 把「上次实际归档时的消息数」并入既有 updateSessionMeta
  // 的 partialMeta 同批落盘（ARCH-GAP-2 排雷修复）。本宿主是该字段的落盘真相源 ⇒ 透传
  // 与「缺省不抹既有」必须在此钉死，否则跨进程防重在真实环境静默失效。

  it('归档防重快照透传：updateSessionMeta 写入 → getSessionMeta 读回', () => {
    seedRound(store, roundStore, '2026-10-19', 'main', { content: '第一问', ts: 't1' });
    store.updateSessionMeta('2026-10-19-main', { archivedMessageCount: 6 });

    expect(store.getSessionMeta('2026-10-19-main')?.archivedMessageCount).toBe(6);
  });

  it('归档防重快照：后续写入其他字段不被抹（缺省 = 保留既有）', () => {
    seedRound(store, roundStore, '2026-10-19', 'main', { content: '第一问', ts: 't1' });
    store.updateSessionMeta('2026-10-19-main', { archivedMessageCount: 6 });
    // 内核下一轮回归档写 summary 时不会重传 archivedMessageCount（值未变）
    store.updateSessionMeta('2026-10-19-main', { summary: '本次摘要' });

    const meta = store.getSessionMeta('2026-10-19-main');
    expect(meta?.summary).toBe('本次摘要');
    expect(meta?.archivedMessageCount).toBe(6);
  });

  it('归档防重快照：显式传 undefined 不抹既有（与 autoName/summary 同族保护）', () => {
    seedRound(store, roundStore, '2026-10-19', 'main', { content: '第一问', ts: 't1' });
    store.updateSessionMeta('2026-10-19-main', { archivedMessageCount: 6 });
    // Partial 允许显式 undefined；若被 spread 覆盖，跨进程防重即失效（重启后又烧一次 LLM）
    store.updateSessionMeta('2026-10-19-main', {
      archivedMessageCount: undefined,
      displayName: '改个名',
    });

    expect(store.getSessionMeta('2026-10-19-main')?.archivedMessageCount).toBe(6);
  });

  it('归档防重快照跨进程：落盘 JSON 往返后仍可读（防重的宿主侧真实闭环）', () => {
    seedRound(store, roundStore, '2026-10-19', 'main', { content: '第一问', ts: 't1' });
    store.updateSessionMeta('2026-10-19-main', { archivedMessageCount: 6 });

    // 模拟宿主重启：新实例 + load（内核重启后正是这样拿回跨进程判据）
    const reopened = new WorkspaceSessionStore(dir);
    reopened.load();

    expect(reopened.getSessionMeta('2026-10-19-main')?.archivedMessageCount).toBe(6);
  });
});

describe('WorkspaceRoundStore processEvents 落盘透传与生命周期随动（v1.5 单文件内聚）', () => {
  /** 临时工作区路径 */
  let dir: string;
  /** 问答闭环物理存储（JSON 落盘） */
  let roundStore: WorkspaceRoundStore;

  beforeEach(() => {
    dir = makeTempDir('memora-roundstore-events-');
    roundStore = new WorkspaceRoundStore(dir);
    roundStore.load();
  });

  it('processEvents 随 Round JSON 落盘：save → 新实例重载 → 完整找回（磁盘透传）', () => {
    const round: Round = {
      id: 'round-e1',
      userMessage: { id: 'u1', role: 'user', content: '问题', timestamp: 't1' },
      assistantMessage: { id: 'a1', role: 'assistant', content: '回答', timestamp: 't2' },
      status: 'complete',
      createdAt: 't1',
      completedAt: 't2',
      processEvents: [
        { type: 'meta', seq: 1, ts: 't1', payload: { role: '文档设计师', llm: 'deepseek-chat' } },
        {
          type: 'memory_added',
          seq: 2,
          ts: 't1',
          payload: { id: 'r:1', name: '设计约束', source: 'round-summary' },
        },
        {
          type: 'aborted',
          seq: 3,
          ts: 't2',
          payload: { reason: 'User cancelled the conversation' },
        },
      ],
    };
    roundStore.save(round);

    // 模拟重启：新实例从磁盘 load（JSON.stringify/parse 往返）
    roundStore = new WorkspaceRoundStore(dir);
    roundStore.load();
    const retrieved = roundStore.getById('round-e1');
    expect(retrieved?.processEvents).toEqual(round.processEvents);
    expect(retrieved?.processEvents?.map((e) => e.type)).toEqual([
      'meta',
      'memory_added',
      'aborted',
    ]);
  });

  it('删除 round 即删 processEvents（生命周期原子，无独立文件需联动）', () => {
    const round: Round = {
      id: 'round-e2',
      userMessage: { id: 'u1', role: 'user', content: '问题', timestamp: 't1' },
      status: 'pending',
      createdAt: 't1',
      processEvents: [{ type: 'meta', seq: 1, ts: 't1', payload: { role: 'AI', llm: 'm' } }],
    };
    roundStore.save(round);

    // 无会话引用的轮可直接回收（引用判定在会话层；delete 只负责物理层）
    expect(roundStore.delete('round-e2')).toBe(true);
    expect(roundStore.getById('round-e2')).toBeNull();
  });

  it('delete 移入回收站：processEvents 随文件一起离开活轮集合（7 天可找回）', () => {
    const round: Round = {
      id: 'round-e3',
      userMessage: { id: 'u1', role: 'user', content: '问题', timestamp: 't1' },
      assistantMessage: { id: 'a1', role: 'assistant', content: '回答', timestamp: 't2' },
      status: 'complete',
      createdAt: 't1',
      completedAt: 't2',
      processEvents: [{ type: 'meta', seq: 1, ts: 't1', payload: { role: 'AI', llm: 'm' } }],
    };
    roundStore.save(round);

    expect(roundStore.delete('round-e3')).toBe(true);
    expect(roundStore.getById('round-e3')).toBeNull();
    // 物理文件未抹除：进入 rounds/.trash（保留 7 天）
    const trashDir = join(resolveProjectDataDir(dir), 'rounds', '.trash');
    expect(existsSync(trashDir)).toBe(true);
    expect(readdirSync(trashDir).some((n) => n.startsWith('round-e3.'))).toBe(true);
  });
});

describe('WorkspaceRoundStore.sweepOrphans（孤儿统一回收，2026-08-29）', () => {
  /** 临时工作区路径（每用例独立） */
  let dir: string;
  /** 问答闭环物理存储 */
  let roundStore: WorkspaceRoundStore;
  /** 引用真源（模拟会话 roundIds）：孤儿判定现场派生，不看轮上的任何计数 */
  let referencedIds: Set<string>;

  beforeEach(() => {
    referencedIds = new Set();
    dir = makeTempDir('memora-round-sweep-');
    roundStore = new WorkspaceRoundStore(dir);
    roundStore.load();
    roundStore.setReferencedIdsProvider(() => referencedIds);
  });

  /**
   * 直接落一个 Round（绕过 SessionStore 登记，模拟无会话引用残留孤儿）。
   * status 可指定为 'pending' 以复现「CRASH 残留」形态。
   * 轮对象上不写任何引用状态（引用真源 = 会话 roundIds）。
   */
  function seedRawRound(
    roundId: string,
    createdAt: string,
    status: Round['status'] = 'complete',
  ): void {
    const round: Round = {
      id: roundId,
      userMessage: { id: `${roundId}-u`, role: 'user', content: 'x', timestamp: createdAt },
      status,
      createdAt,
    };
    roundStore.save(round);
  }

  it('清理无会话引用的孤儿并返回被清扫 Round ID；被引用轮保留', () => {
    seedRawRound('round-loss', '2026-08-20T00:00:00.000Z');
    seedRawRound('round-keep', '2026-08-20T00:00:00.000Z');
    referencedIds.add('round-keep'); // 被会话 roundIds 引用
    // 返回值 = 清扫产物（Round ID 列表），供调用方延迟联动软删 round-summary
    expect(roundStore.sweepOrphans()).toEqual(['round-loss']);
    expect(roundStore.getById('round-loss')).toBeNull();
    expect(roundStore.getById('round-keep')).not.toBeNull();
  });

  it('minAgeMs 存活保护：刚创建/进行中的轮不被误删', () => {
    seedRawRound('round-fresh', new Date().toISOString());
    // 超短存活内不清（暂存保护区）
    expect(roundStore.sweepOrphans(60 * 60 * 1000)).toEqual([]);
    expect(roundStore.getById('round-fresh')).not.toBeNull();
    // 无保护立即回收
    expect(roundStore.sweepOrphans(0)).toEqual(['round-fresh']);
    expect(roundStore.getById('round-fresh')).toBeNull();
  });

  it('无孤儿时 no-op 返回空数组', () => {
    expect(roundStore.sweepOrphans()).toEqual([]);
  });

  it('默认调用（不传参）不删超龄新鲜轮——24h 存活保护的安全默认', () => {
    // 复现生产路径：extension 启动装配点调 sweepOrphans(DEFAULT_SWEEP_MIN_AGE_MS)。
    seedRawRound('round-inflight', new Date().toISOString(), 'pending');
    expect(roundStore.sweepOrphans()).toEqual([]);
    expect(roundStore.getById('round-inflight')).not.toBeNull();
  });

  it('在途轮（pending，在会话 roundIds 中）即便 minAgeMs=0 也不被回收', () => {
    // 判据 = 「不在任何会话 roundIds 中」：在途轮建轮即登记会话，不属孤儿。
    // 变异锚：listOrphaned 若忽略引用集合（只按 status/年龄筛）⇒ 本例红在 getById 为 null。
    seedRawRound('round-inflight-live', new Date().toISOString(), 'pending');
    referencedIds.add('round-inflight-live');
    expect(roundStore.sweepOrphans(0)).toEqual([]);
    expect(roundStore.getById('round-inflight-live')).not.toBeNull();
  });

  it('未注入引用真源时 sweep 返回空（宁可不回收，也不按过期计数误删）', () => {
    const bare = new WorkspaceRoundStore(dir);
    bare.load();
    // 必须用 bare 自己 save（另一个实例的 save 不更新 bare 的内存索引）
    bare.save({
      id: 'round-no-provider',
      userMessage: { id: 'u', role: 'user', content: 'x', timestamp: '2026-08-20T00:00:00.000Z' },
      status: 'complete',
      createdAt: '2026-08-20T00:00:00.000Z',
    });
    expect(bare.sweepOrphans(0)).toEqual([]);
    expect(bare.getById('round-no-provider')).not.toBeNull();
  });
});

/**
 * 留存区分组标签（宿主扩展能力，非 ISessionStore 契约）
 *
 * 守的是四条**立身不变式**（实现改动前必读，任何一条破了本机制就名存实亡）：
 *   ① 移入留存 = **纯视图改位**：Round 文件、会话内容、引用集合一律不变；会话仍在
 *      `listSessions()` 结果里（它没被移出存储，只是换了显示分组）。
 *   ② **留存数据不能被启动清扫吃掉**——不清会话 roundIds 是保住它的唯一机制：引用一旦消失，
 *      `WorkspaceRoundStore.sweepOrphans`（宿主启动清理）就会把 Round 当孤儿移入回收站，
 *      表现为「存进留存区了，24 小时后被自家保洁清空」。
 *   ③ 标记与会话**同生共死**：删除会话必须同步摘标记，否则留存区分组出现无标题幽灵条目。
 *   ④ 旧档无 `archivedIds` 字段 → 空集（向后兼容，不做迁移分发）。
 */
describe('WorkspaceSessionStore · 留存区分组标签', () => {
  /** 临时工作区路径（每用例独立） */
  let dir: string;
  let store: WorkspaceSessionStore;
  let roundStore: WorkspaceRoundStore;

  beforeEach(() => {
    dir = makeTempDir('memora-archive-test-');
    roundStore = new WorkspaceRoundStore(dir);
    roundStore.load();
    store = new WorkspaceSessionStore(dir, roundStore);
    store.load();
  });

  /** Round 物理文件路径（断言「文件还在」用，是留存价值的最小证据） */
  const roundFileOf = (roundId: string): string =>
    join(resolveProjectDataDir(dir), 'rounds', `${roundId}.json`);

  it('① 移入留存是纯改位：会话内容 / Round 文件 / 引用集合一律不变', () => {
    seedThreeTurns(store, roundStore);
    const sessionId = '2026-08-16-main';
    const roundIds = store.getRoundIds(sessionId);

    expect(store.archiveSession(sessionId)).toBe(true);
    expect(store.isArchived(sessionId)).toBe(true);
    // 仍是会话（没被移出存储，只是换了显示分组）
    expect(store.listSessions()).toContain(sessionId);
    // 内容一字不变
    expect(store.loadMessages('2026-08-16', 'main').map((m) => m.content)).toEqual([
      '问题一',
      '回答一',
      '问题二',
      '回答二',
      '问题三',
      '回答三',
    ]);
    // 物理文件与引用集合均在
    for (const id of roundIds) {
      expect(existsSync(roundFileOf(id))).toBe(true);
      expect(store.referencedIds()).toContain(id);
    }
  });

  it('② 留存数据不被启动清扫吃掉：归档后强制清扫（minAgeMs=0）仍完好', () => {
    // 本用例是留存机制的**存在证明**：若归档实现改成「清会话引用 + 搬文件」的直觉写法，
    // 引用消失 → sweepOrphans 把 Round 当孤儿移入回收站 → 留存区里只剩一个空壳会话。
    seedThreeTurns(store, roundStore);
    const sessionId = '2026-08-16-main';
    const roundIds = store.getRoundIds(sessionId);
    store.archiveSession(sessionId);

    // 关闭存活保护强制清扫：留存区会话的 Round 必须一个都不被回收
    expect(roundStore.sweepOrphans(0)).toEqual([]);
    for (const id of roundIds) {
      expect(roundStore.getById(id)).not.toBeNull();
      expect(existsSync(roundFileOf(id))).toBe(true);
    }
    expect(store.loadMessages('2026-08-16', 'main').map((m) => m.content)).toEqual([
      '问题一',
      '回答一',
      '问题二',
      '回答二',
      '问题三',
      '回答三',
    ]);
  });

  it('③ 标记持久化往返：重载后仍在留存区', () => {
    seedThreeTurns(store, roundStore);
    store.archiveSession('2026-08-16-main');

    const reloaded = new WorkspaceSessionStore(dir, roundStore);
    reloaded.load();
    expect(reloaded.listArchivedIds()).toEqual(['2026-08-16-main']);
    expect(reloaded.isArchived('2026-08-16-main')).toBe(true);
  });

  it('④ 旧档兼容：无 archivedIds 字段的会话文件 → 空集，其余数据照常读取', () => {
    const sessionsPath = join(resolveProjectDataDir(dir), 'sessions.json');
    mkdirSync(resolveProjectDataDir(dir), { recursive: true });
    writeFileSync(
      sessionsPath,
      JSON.stringify({
        metas: {},
        roundIdsStore: { '2026-08-16-main': ['round-1'] },
      }),
    );
    const legacy = new WorkspaceSessionStore(dir, roundStore);
    legacy.load();
    expect(legacy.listArchivedIds()).toEqual([]);
    expect(legacy.getRoundIds('2026-08-16-main')).toEqual(['round-1']);
  });

  it('幂等：重复移入返回 false；移回非留存项返回 false', () => {
    seedThreeTurns(store, roundStore);
    expect(store.archiveSession('2026-08-16-main')).toBe(true);
    expect(store.archiveSession('2026-08-16-main')).toBe(false); // 已在留存区
    expect(store.archiveSession('不存在-的会话')).toBe(false); // 会话不存在

    expect(store.unarchiveSession('2026-08-16-main')).toBe(true);
    expect(store.unarchiveSession('2026-08-16-main')).toBe(false); // 已移回
  });

  it('⑤ 删除留存会话：标记同步摘除（防留存区出现幽灵条目）', () => {
    seedThreeTurns(store, roundStore);
    store.archiveSession('2026-08-16-main');
    expect(store.listArchivedIds()).toEqual(['2026-08-16-main']);

    store.deleteSession('2026-08-16-main');
    expect(store.listSessions()).not.toContain('2026-08-16-main');
    expect(store.listArchivedIds()).toEqual([]);
  });

  it('删除会话：超龄无引用轮仍物理回收（存活保护不妨碍过期回收）', () => {
    // 删除不再是「立即烧证据」：物理回收复用 sweepOrphans 的 24h 存活保护（下一用例锁保护面），
    // 但**超龄**的轮必须照旧回收，否则回收链路会永久停摆。
    seedThreeTurns(store, roundStore, '2026-08-16T00:00:00.000Z');
    const removed = store.deleteSession('2026-08-16-main');
    expect(removed).toEqual(['round-1', 'round-2', 'round-3']);
    for (const id of removed) {
      expect(roundStore.getById(id)).toBeNull();
      expect(existsSync(roundFileOf(id))).toBe(false);
    }
  });

  it('删除会话：24h 内的无引用轮不物理回收（扫描不持锁，防漏看导致误删）', () => {
    // 判据来源：`referencedIds()` 扫会话文件不持锁，别窗口刚分叉出的会话文件可能尚未落盘；
    // 刚建的轮若被误判孤儿会**立刻**丢数据。24h 内一律不动物理文件，交给下一次 sweepOrphans。
    const fresh = new Date().toISOString();
    const roundId = seedRound(store, roundStore, '2026-11-06', 'fresh', {
      content: '新',
      ts: fresh,
    });
    const removed = store.deleteSession('2026-11-06-fresh');
    expect(removed).toEqual([]);
    expect(roundStore.getById(roundId)).not.toBeNull();
    // 会话本身仍被删除（保护只针对轮文件，不针对会话文件）
    expect(store.listSessions()).not.toContain('2026-11-06-fresh');
  });
});

/**
 * 导航指针（SESSION-RESUME-1）：启动初始会话 = **上次停留的会话**，不是「最近写入」的会话
 *
 * 立项目的（真机症状）：改本字段前 chatPanel 构造器取 `listSessionMetas()[0]`，而该排序的
 * 时间是 `updateRoundBasedMessageCount` 写的——只在「有一轮落盘」时刷新。「切到旧会话翻
 * 历史但没发消息」在磁盘上零痕迹 ⇒ 重启永远回到最近写过消息的会话，用户以为「打开的是最新
 * 会话」。
 *
 * 守三条不变式：
 *   ① 指针可解析 ⇒ 恒优先（哪怕它 updatedAt 不是最新）——这就是本条要治的症状本身
 *   ② 指针不可解析（会话已不存在 / 旧档无字段 / 空串）⇒ 退回最近写入，**绝不返回悬空 id**
 *      （内核 switchToSession 对不存在会话不报错 ⇒ 悬空 id 的后果是静默空屏，比报错更难排查）
 *   ③ 删除会话必须清指针，否则下次启动把用户带回一个已被删除的会话
 */
describe('WorkspaceSessionStore · 导航指针（SESSION-RESUME-1）', () => {
  let dir: string;
  let store: WorkspaceSessionStore;
  let roundStore: WorkspaceRoundStore;

  beforeEach(() => {
    dir = makeTempDir('memora-resume-test-');
    roundStore = new WorkspaceRoundStore(dir);
    roundStore.load();
    store = new WorkspaceSessionStore(dir, roundStore);
    store.load();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** 重开实例 = 模拟插件重启：只走磁盘，不共享任何内存状态 */
  function reopen(): WorkspaceSessionStore {
    const rs = new WorkspaceRoundStore(dir);
    rs.load();
    const next = new WorkspaceSessionStore(dir, rs);
    next.load();
    return next;
  }

  /** 播两个 updatedAt 严格递增的会话（fake timers 保证排序确定性，避免毫秒级同刻竞态） */
  function seedTwoSessions(): void {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-01T10:00:00.000Z'));
    seedRound(store, roundStore, '2026-08-01', 'old', {
      content: '旧会话',
      ts: '2026-08-01T10:00:00.000Z',
    });
    vi.setSystemTime(new Date('2026-08-05T10:00:00.000Z'));
    seedRound(store, roundStore, '2026-08-05', 'new', {
      content: '新会话',
      ts: '2026-08-05T10:00:00.000Z',
    });
    vi.useRealTimers();
  }

  it('① 指针优先于 updatedAt：停在旧会话，重启仍回到旧会话', () => {
    seedTwoSessions();
    // 前置事实：「最近写入」确实是新会话（旧实现据此选初始会话）
    expect(store.listSessionMetas()[0]?.sessionId).toBe('2026-08-05-new');
    // 用户切到旧会话（只看不发）后关闭
    store.setLastActiveSession('2026-08-01-old');
    expect(reopen().getInitialSessionId()).toBe('2026-08-01-old');
  });

  it('② 停留时刻落在会话自己的文件：新实例（重启）读得回，且没有全局共享文件', () => {
    seedTwoSessions();
    store.setLastActiveSession('2026-08-01-old');
    // 直接读磁盘形态（该会话自己的文件），证明是持久化而非内存巧合
    const raw = JSON.parse(
      readFileSync(
        join(
          resolveProjectDataDir(dir),
          'sessions',
          `${encodeURIComponent('2026-08-01-old')}.json`,
        ),
        'utf8',
      ),
    ) as {
      lastActiveAt?: string;
    };
    expect(typeof raw.lastActiveAt).toBe('string');
    // 不再有全局共享文件（归档 / 停留都随会话文件走）
    expect(existsSync(join(resolveProjectDataDir(dir), 'sessions', '_global.json'))).toBe(false);
    expect(reopen().getInitialSessionId()).toBe('2026-08-01-old');
  });

  it('③ 指针不可解析 ⇒ 退回最近写入，绝不返回悬空 id', () => {
    seedTwoSessions();
    // 手工删数据 / 换机同步留下的陈旧指针
    store.setLastActiveSession('2026-07-01-ghost');
    expect(store.getInitialSessionId()).toBe('2026-08-05-new');
  });

  it('④ 旧档无该字段 ⇒ 迁移成每会话文件后仍走「最近写入」兜底', () => {
    // 模拟加字段前的旧 workspace（3.x 形态：metas/roundIdsStore 全写在一份 sessions.json，
    // 且没有 lastActiveSessionId）。本用例同时覆盖「旧档迁移后语义不回退」：
    // 迁移只搬会话内容/roundIds，全局态缺字段 ⇒ 空指针 ⇒ 必须退回 updatedAt [0]。
    mkdirSync(resolveProjectDataDir(dir), { recursive: true });
    writeFileSync(
      join(resolveProjectDataDir(dir), 'sessions.json'),
      JSON.stringify({
        metas: {
          '2026-08-01-old': {
            sessionId: '2026-08-01-old',
            updatedAt: '2026-08-01T10:00:00.000Z',
            messageCount: 2,
          },
          '2026-08-05-new': {
            sessionId: '2026-08-05-new',
            updatedAt: '2026-08-05T10:00:00.000Z',
            messageCount: 2,
          },
        },
        roundIdsStore: {
          '2026-08-01-old': ['round-old-1'],
          '2026-08-05-new': ['round-new-1'],
        },
      }),
      'utf8',
    );
    const migrated = reopen();
    expect(migrated.getInitialSessionId()).toBe('2026-08-05-new');
    // 迁移后两个会话都可见（集合判据，不依赖读盘顺序）
    expect(new Set(migrated.listSessions())).toEqual(new Set(['2026-08-01-old', '2026-08-05-new']));
  });

  it('⑤ 删除会话同步清指针（否则重启复活已删会话）', () => {
    seedTwoSessions();
    store.setLastActiveSession('2026-08-01-old');
    store.deleteSession('2026-08-01-old');
    // 指针失效 ⇒ 退回剩下那个会话，而不是把用户带回已删除的 2026-08-01-old
    expect(reopen().getInitialSessionId()).toBe('2026-08-05-new');
  });

  it('⑥ 占位 meta 的 updatedAt 取会话 id 日期，不取 now()', () => {
    // 只写 roundIds 不写 meta（内核 forkSession 的「先 setRoundIds 后 updateSessionMeta」时序，
    // 以及命名未回写窗口），走 getSessionMeta 的占位分支
    store.setRoundIds('2026-07-20-placeholder', ['round-p1']);
    const first = store.getSessionMeta('2026-07-20-placeholder');
    expect(first?.updatedAt).toBe('2026-07-20T00:00:00.000Z');
    // 稳定性 = 本条的关键判据：旧实现每次查询都返回 now()，该会话因此恒排 listSessionMetas 第一
    expect(store.getSessionMeta('2026-07-20-placeholder')?.updatedAt).toBe(first?.updatedAt);
    // 行为判据：占位会话不再抢「最近写入」位（有真实写入的两个会话排在它前面）
    seedTwoSessions();
    expect(store.listSessionMetas().map((m) => m.sessionId)).toEqual([
      '2026-08-05-new',
      '2026-08-01-old',
      '2026-07-20-placeholder',
    ]);
  });
});

describe('WorkspaceRoundStore.load 索引校正（轮文件在、索引缺）', () => {
  /** 临时工作区路径（每用例独立） */
  let dir: string;
  /** rounds 目录（索引文件所在目录） */
  let roundsDir: string;
  /** 派生索引文件路径 */
  let indexPath: string;

  beforeEach(() => {
    dir = makeTempDir('memora-round-index-');
    roundsDir = join(resolveProjectDataDir(dir), 'rounds');
    indexPath = join(roundsDir, 'index.json');
  });

  /** 造一份已收场轮（不登记会话：本组只验轮存储自身的索引校正） */
  function makeRound(roundId: string): Round {
    return {
      id: roundId,
      userMessage: {
        id: `${roundId}-u`,
        role: 'user',
        content: '问题',
        timestamp: '2026-11-06T00:00:00.000Z',
      },
      assistantMessage: {
        id: `${roundId}-a`,
        role: 'assistant',
        content: '回答',
        timestamp: '2026-11-06T00:00:01.000Z',
      },
      status: 'complete',
      createdAt: '2026-11-06T00:00:00.000Z',
      completedAt: '2026-11-06T00:00:01.000Z',
    };
  }

  it('① 轮文件在盘、index 缺条目 → 启动后能读到该轮（写完文件、未写索引的崩溃窗口）', () => {
    const writer = new WorkspaceRoundStore(dir);
    writer.load();
    writer.save(makeRound('round-crash'));
    // 复现「save() 写完轮文件、saveIndex 尚未落盘」：把索引恢复成空表
    writeFileSync(indexPath, '[]', 'utf8');

    const reopened = new WorkspaceRoundStore(dir);
    reopened.load();
    // 判据一：轮可见（原先 index.has 为假会永久返回 null）
    expect(reopened.getById('round-crash')?.assistantMessage?.content).toBe('回答');
    expect(reopened.getByIds(['round-crash']).map((r) => r.id)).toEqual(['round-crash']);
    expect(reopened.listAll().map((r) => r.id)).toEqual(['round-crash']);

    // 判据三（字段完整性）：补出的条目与真实 `RoundIndexEntry` 四字段对齐。
    // 触发一次 saveIndex 落盘后核对 index.json —— status/createdAt 缺失会让下游
    // `listByStatus` / `listInterruptedRecent` / `listOrphaned` 静默漏轮（读到 undefined）。
    reopened.save(makeRound('round-after'));
    const entries = JSON.parse(readFileSync(indexPath, 'utf8')) as Array<Record<string, unknown>>;
    expect(entries.find((e) => e.id === 'round-crash')).toMatchObject({
      id: 'round-crash',
      status: 'complete',
      createdAt: '2026-11-06T00:00:00.000Z',
      file: 'round-crash.json',
    });
  });

  it('② index 有条目、轮文件不存在 → 不凭空造轮（只摘幽灵条目、不创建文件）', () => {
    // 模拟「删轮中途崩溃」：文件已移走、索引残留
    mkdirSync(roundsDir, { recursive: true });
    writeFileSync(
      indexPath,
      JSON.stringify([
        {
          id: 'round-ghost',
          status: 'complete',
          createdAt: '2026-11-06T00:00:00.000Z',
          file: 'round-ghost.json',
        },
      ]),
      'utf8',
    );

    const reopened = new WorkspaceRoundStore(dir);
    reopened.load();
    // 判据二：不返回（不造成假数据）、不落盘、不计数
    expect(reopened.getById('round-ghost')).toBeNull();
    expect(existsSync(join(roundsDir, 'round-ghost.json'))).toBe(false);
    expect(reopened.size()).toBe(0);
  });

  it('③ .trash 内的已删轮不因索引重建而复活', () => {
    const writer = new WorkspaceRoundStore(dir);
    writer.load();
    writer.save(makeRound('round-deleted'));
    expect(writer.delete('round-deleted')).toBe(true);
    // 已删轮文件在 rounds/.trash/ 下；索引再丢失一次（等价于重建时的最坏盘面）
    writeFileSync(indexPath, '[]', 'utf8');

    const reopened = new WorkspaceRoundStore(dir);
    reopened.load();
    // `.trash` 是目录、不是直系轮文件 ⇒ 不会被补进索引
    expect(reopened.getById('round-deleted')).toBeNull();
    expect(reopened.size()).toBe(0);
  });
});

describe('历史只读闸（save 唯一写通道 / delete 引用即禁删）', () => {
  /** 临时工作区路径（每用例独立） */
  let dir: string;
  /** 轮存储（与 sessionStore 共用同一实例，产线装配形态） */
  let roundStore: WorkspaceRoundStore;
  /** 会话存储（构造时注入引用真源 + 末尾轮真源） */
  let store: WorkspaceSessionStore;

  beforeEach(() => {
    dir = makeTempDir('memora-history-guard-');
    roundStore = new WorkspaceRoundStore(dir);
    roundStore.load();
    store = new WorkspaceSessionStore(dir, roundStore);
    store.load();
  });

  it('① 已收场轮：非末位拒绝改写、末位放行续跑（B 的正面判据）', () => {
    const r1 = seedRound(
      store,
      roundStore,
      '2026-11-06',
      'write',
      { content: '一', ts: '2026-11-06T00:00:00.000Z' },
      { content: '答一', ts: '2026-11-06T00:00:01.000Z' },
    );
    const r2 = seedRound(
      store,
      roundStore,
      '2026-11-06',
      'write',
      { content: '二', ts: '2026-11-06T00:01:00.000Z' },
      { content: '答二', ts: '2026-11-06T00:01:01.000Z' },
    );

    // 非末位：整轮改写被拒（判据 = 会话 roundIds 末位，不看 updatedAt）
    const stale = roundStore.getByIdFresh(r1)!;
    roundStore.save({
      ...stale,
      assistantMessage: { ...stale.assistantMessage!, content: '被篡改' },
    });
    expect(roundStore.getByIdFresh(r1)?.assistantMessage?.content).toBe('答一');

    // 末位：续跑放行（正面判据，防止闸把正常续跑挡死）
    const tail = roundStore.getByIdFresh(r2)!;
    roundStore.save({
      ...tail,
      assistantMessage: { ...tail.assistantMessage!, content: '续跑答二' },
    });
    expect(roundStore.getByIdFresh(r2)?.assistantMessage?.content).toBe('续跑答二');
  });

  it('② 引用即禁删：后台通道删不掉；用户截断先收缩 roundIds 后放行', () => {
    const r1 = seedRound(
      store,
      roundStore,
      '2026-11-06',
      'del',
      { content: '一', ts: '2026-11-06T00:00:00.000Z' },
      { content: '答一', ts: '2026-11-06T00:00:01.000Z' },
    );
    const r2 = seedRound(
      store,
      roundStore,
      '2026-11-06',
      'del',
      { content: '二', ts: '2026-11-06T00:01:00.000Z' },
      { content: '答二', ts: '2026-11-06T00:01:01.000Z' },
    );

    // GC / 同步 / 分叉共用 delete：只要仍被引用就拒绝（不靠调用方声明 origin）
    expect(roundStore.delete(r1)).toBe(false);
    expect(roundStore.delete(r2)).toBe(false);
    expect(existsSync(join(resolveProjectDataDir(dir), 'rounds', `${r1}.json`))).toBe(true);
    // GC 的候选面同源：全被引用 ⇒ 无可回收
    expect(roundStore.listOrphaned(0)).toEqual([]);

    // 用户显式截断 = 唯一放行链路：先收缩会话 roundIds 并落盘，引用归零后自然可删
    const result = store.truncateFrom('2026-11-06', 'del', r1);
    expect(result.ok).toBe(true);
    expect(result.removedIds).toEqual([r1, r2]);
    expect(existsSync(join(resolveProjectDataDir(dir), 'rounds', `${r1}.json`))).toBe(false);
  });

  it('④ B 口径边界：共享轮只在其中一个会话是末位 ⇒ 从非末位会话视角改写被拒', () => {
    // A = [r1, r2]，B = [r1]（分叉后停在同一批指针）：r1 在 A 是中间轮、在 B 是末位
    const r1 = seedRound(
      store,
      roundStore,
      '2026-11-06',
      'shared-a',
      { content: '一', ts: '2026-11-06T00:00:00.000Z' },
      { content: '答一', ts: '2026-11-06T00:00:01.000Z' },
    );
    const r2 = seedRound(
      store,
      roundStore,
      '2026-11-06',
      'shared-a',
      { content: '二', ts: '2026-11-06T00:01:00.000Z' },
      { content: '答二', ts: '2026-11-06T00:01:01.000Z' },
    );
    // 分叉会话 B：只复制到 r1 的指针（与内核 forkSession 时序一致：先 setRoundIds 后写 meta）
    store.setRoundIds('2026-11-06-shared-b', [r1]);
    store.updateSessionMeta('2026-11-06-shared-b', {});

    // 可续跑集合：r1 被 A 的中间位置一票否决；r2 只在 A 末位，放行
    expect(store.continuableRoundIds()).toContain(r2);
    expect(store.continuableRoundIds()).not.toContain(r1);

    // 断言 = 从非末位会话（A）视角改写 r1 → 被拒，盘上正文不变
    const shared = roundStore.getByIdFresh(r1)!;
    roundStore.save({
      ...shared,
      assistantMessage: { ...shared.assistantMessage!, content: '借道篡改' },
    });
    expect(roundStore.getByIdFresh(r1)?.assistantMessage?.content).toBe('答一');

    // 正面对照：r2 是所有引用会话的末位 ⇒ 续跑放行
    const tail = roundStore.getByIdFresh(r2)!;
    roundStore.save({
      ...tail,
      assistantMessage: { ...tail.assistantMessage!, content: '续跑答二' },
    });
    expect(roundStore.getByIdFresh(r2)?.assistantMessage?.content).toBe('续跑答二');
  });

  it('⑤ GC 实测：无任何会话引用的超龄孤儿 → sweepOrphans 走 delete 闸放行并移入 .trash', () => {
    // 复现生产链路：extension.ts 启动时调 roundStore.sweepOrphans(DEFAULT_SWEEP_MIN_AGE_MS)
    // 现场：rounds/ 有一个轮文件，任何会话 roundIds 都不含它（创建于 48h 前，过存活保护）
    const orphanId = 'round-orphan-gc';
    roundStore.save({
      id: orphanId,
      userMessage: {
        id: `${orphanId}-u`,
        role: 'user',
        content: '无主残留',
        timestamp: '2026-11-04T00:00:00.000Z',
      },
      status: 'pending',
      createdAt: '2026-11-04T00:00:00.000Z',
    });
    expect(store.referencedIds()).not.toContain(orphanId);

    // 生产调用点那条链路（默认 24h 存活保护）：孤儿无引用 ⇒ 引用即禁删闸不拦
    const swept = roundStore.sweepOrphans(DEFAULT_SWEEP_MIN_AGE_MS);
    expect(swept).toEqual([orphanId]);
    expect(roundStore.getById(orphanId)).toBeNull();
    // 盘面：活轮文件消失，回收站出现 {roundId}.{trashAtMs}.json
    expect(existsSync(join(resolveProjectDataDir(dir), 'rounds', `${orphanId}.json`))).toBe(false);
    const trashFiles = readdirSync(join(resolveProjectDataDir(dir), 'rounds', '.trash'));
    expect(trashFiles.some((name) => name.startsWith(`${orphanId}.`))).toBe(true);
  });

  it('③ 已收场轮事件落盘取盘上正文（不回写本进程旧快照）', () => {
    const r1 = seedRound(
      store,
      roundStore,
      '2026-11-06',
      'fresh',
      { content: '问', ts: '2026-11-06T00:00:00.000Z' },
      { content: '旧正文', ts: '2026-11-06T00:00:01.000Z' },
    );
    // 进缓存：本进程此后 getById 会拿到旧正文
    expect(roundStore.getById(r1)?.assistantMessage?.content).toBe('旧正文');

    // 另一窗口直接改盘上正文（等价于 appendAssistant 在别进程先落盘）
    const filePath = join(resolveProjectDataDir(dir), 'rounds', `${r1}.json`);
    const onDisk = roundStore.getById(r1)!;
    writeFileSync(
      filePath,
      JSON.stringify(
        { ...onDisk, assistantMessage: { ...onDisk.assistantMessage!, content: '别窗口正文' } },
        null,
        2,
      ),
      'utf8',
    );

    // checkpointRound 走的就是这条路：盘上新鲜读 ⇒ 正文不回退
    expect(roundStore.getByIdFresh(r1)?.assistantMessage?.content).toBe('别窗口正文');
    // 末位 ⇒ 放行写；正文仍取盘上现值
    roundStore.save(roundStore.getByIdFresh(r1)!);
    expect(roundStore.getByIdFresh(r1)?.assistantMessage?.content).toBe('别窗口正文');
  });
});

/**
 * 席位固定包的**只读读口**（`seatRolePackPinFor`）
 *
 * 为什么单列：切包路径要在「改活实例之前」拿到这个值（`settingsPanel.activateRole` 的
 * 前置判据）。写成私有实现 + 别处再写一份比较逻辑，就是第二真源；这里锁的是
 * 「读口只是同一判据的露出面」——指针换了，值跟着换（不缓存）。
 */
describe('seatRolePackPinFor —— 席位固定包的只读读口', () => {
  let dir: string;
  let roundStore: WorkspaceRoundStore;
  let store: WorkspaceSessionStore;
  /** 可变的「当前指针」（等价于 `sessionModes.listManagedSessionIds()[0]` 的现读形态） */
  let pointer: string | undefined;

  beforeEach(() => {
    dir = makeTempDir('memora-seat-pin-test-');
    roundStore = new WorkspaceRoundStore(dir);
    roundStore.load();
    store = new WorkspaceSessionStore(dir, roundStore);
    store.load();
    pointer = '2026-12-23-seat';
    store.setSeatRolePackPin({ resolveSessionId: () => pointer, packName: 'memora宝' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('指针会话 ⇒ 返回固定包名（其他会话 ⇒ undefined）', () => {
    expect(store.seatRolePackPinFor('2026-12-23-seat')).toBe('memora宝');
    expect(store.seatRolePackPinFor('2026-12-23-other')).toBeUndefined();
  });

  it('指针换了 ⇒ 值跟着换（不缓存注入期的会话 id）', () => {
    pointer = '2026-12-23-other';
    expect(store.seatRolePackPinFor('2026-12-23-seat')).toBeUndefined();
    expect(store.seatRolePackPinFor('2026-12-23-other')).toBe('memora宝');
  });

  it('指针为空（未打开任何会话）⇒ 任何会话都不是席位', () => {
    pointer = undefined;
    expect(store.seatRolePackPinFor('2026-12-23-seat')).toBeUndefined();
  });

  it('未注入席位判据（无助手席位的宿主）⇒ 恒 undefined，不误拦', () => {
    setNewStore();
    expect(store.seatRolePackPinFor('2026-12-23-seat')).toBeUndefined();
  });

  /** 换一个未注入判据的存储实例（独立临时目录，避免与上一个实例共用文件） */
  function setNewStore(): void {
    const otherDir = makeTempDir('memora-seat-pin-plain-');
    const otherRoundStore = new WorkspaceRoundStore(otherDir);
    otherRoundStore.load();
    store = new WorkspaceSessionStore(otherDir, otherRoundStore);
    store.load();
  }
});

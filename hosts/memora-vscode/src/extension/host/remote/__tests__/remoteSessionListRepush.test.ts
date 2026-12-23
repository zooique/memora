/**
 * 会话列表「主动重推」签名判据（`SESSION-TILE-OUTCOME-STALE-1` 的回归面）
 *
 * 锁的不变量只有一条：**手机 tile 会画的字段变了一个，就必须推一帧**。
 * 为什么单独立测：签名是一张手抄字段表（并非从 DTO 派生），它与「手机画什么」
 * 只能靠用例对齐——少抄一个字段的后果是「手机停在旧值」，而没有任何编译期报错。
 *
 * 2026-12-23 质量审查在这里补了两处漏取的字段（`origin` / 派发的 `via`）：
 * 原实现只抄了 `[sid, title, updatedAt, lastOutcome]`，与模块头自称「少取一个就等于
 * 变了也不推」相反。本文件先按现状断言，再由修复后的实现转绿。
 */
// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildSessionListOkFrame, type SessionListOkFrame } from '../remoteBridgeProtocol.js';
import { createSessionListRepush, SESSION_LIST_REPUSH_MS } from '../remoteSessionListRepush.js';
import type { BridgeSessionSummary } from '../remoteBridgeProtocol.js';

/** 一条会话摘要（默认全部字段给足，用例只改它关心的那一格） */
function summary(over: Partial<BridgeSessionSummary> = {}): BridgeSessionSummary {
  return {
    sessionId: '2026-12-23-s1',
    title: '链路测试确认',
    updatedAt: '2026-12-23T00:00:00.000Z',
    origin: 'user',
    lastOutcome: 'completed',
    ...over,
  };
}

/** 建一台重推机：投影由 `current` 现读，广播记录进 `pushed` */
function harness(current: { frame: SessionListOkFrame }): {
  notify: () => void;
  pushed: SessionListOkFrame[];
  cancel: () => void;
} {
  const pushed: SessionListOkFrame[] = [];
  const repush = createSessionListRepush({
    listening: () => true,
    hasPaired: () => true,
    listSessions: () => ({
      sessions: current.frame.sessions,
      archivedIds: current.frame.archivedIds,
      ...(current.frame.assistantSid ? { assistantSid: current.frame.assistantSid } : {}),
      ...(current.frame.dispatchedSessions
        ? { dispatchedSessions: current.frame.dispatchedSessions }
        : {}),
      ...(current.frame.runningIds ? { runningIds: current.frame.runningIds } : {}),
    }),
    broadcast: (frame) => pushed.push(frame),
  });
  return { notify: repush.notify, pushed, cancel: repush.cancel };
}

describe('remoteSessionListRepush —— 渲染面字段变了一个就要推', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('投影没变 ⇒ 第二次 notify 不重推（去重生效）', () => {
    const current = { frame: buildSessionListOkFrame({ sessions: [summary()], archivedIds: [] }) };
    const h = harness(current);

    h.notify();
    vi.advanceTimersByTime(SESSION_LIST_REPUSH_MS);
    h.notify();
    vi.advanceTimersByTime(SESSION_LIST_REPUSH_MS);

    expect(h.pushed).toHaveLength(1);
  });

  it('只有 origin 变了（用户会话 ↔ 助手派发）⇒ 必须重推（tile 来源图标据此画）', () => {
    const current = { frame: buildSessionListOkFrame({ sessions: [summary()], archivedIds: [] }) };
    const h = harness(current);
    h.notify();
    vi.advanceTimersByTime(SESSION_LIST_REPUSH_MS);

    current.frame = buildSessionListOkFrame({
      sessions: [summary({ origin: 'hosted' })],
      archivedIds: [],
    });
    h.notify();
    vi.advanceTimersByTime(SESSION_LIST_REPUSH_MS);

    expect(h.pushed).toHaveLength(2);
  });

  it('只有派发的 via 变了（delegate ↔ create）⇒ 必须重推', () => {
    const current = {
      frame: buildSessionListOkFrame({
        sessions: [summary()],
        archivedIds: [],
        dispatchedSessions: [{ sid: '2026-12-23-s2', title: '派活', via: 'delegate' }],
      }),
    };
    const h = harness(current);
    h.notify();
    vi.advanceTimersByTime(SESSION_LIST_REPUSH_MS);

    current.frame = buildSessionListOkFrame({
      sessions: [summary()],
      archivedIds: [],
      dispatchedSessions: [{ sid: '2026-12-23-s2', title: '派活', via: 'create' }],
    });
    h.notify();
    vi.advanceTimersByTime(SESSION_LIST_REPUSH_MS);

    expect(h.pushed).toHaveLength(2);
  });

  it('终态标签变化（unsettled → completed）⇒ 必须重推（这正是真机那条缺陷）', () => {
    const current = {
      frame: buildSessionListOkFrame({
        sessions: [summary({ lastOutcome: 'unsettled' })],
        archivedIds: [],
      }),
    };
    const h = harness(current);
    h.notify();
    vi.advanceTimersByTime(SESSION_LIST_REPUSH_MS);

    current.frame = buildSessionListOkFrame({
      sessions: [summary({ lastOutcome: 'completed' })],
      archivedIds: [],
    });
    h.notify();
    vi.advanceTimersByTime(SESSION_LIST_REPUSH_MS);

    expect(h.pushed).toHaveLength(2);
  });

  it('cancel 后签名基准复位 ⇒ 同样的投影会再推一次（停桥再起桥不该「以为推过了」）', () => {
    const current = { frame: buildSessionListOkFrame({ sessions: [summary()], archivedIds: [] }) };
    const h = harness(current);
    h.notify();
    vi.advanceTimersByTime(SESSION_LIST_REPUSH_MS);

    h.cancel();
    h.notify();
    vi.advanceTimersByTime(SESSION_LIST_REPUSH_MS);

    expect(h.pushed).toHaveLength(2);
  });
});

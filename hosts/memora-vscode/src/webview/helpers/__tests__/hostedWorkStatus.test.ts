/**
 * 托管 Worker 流尾 workStatus 测试
 *
 * 重点防「非 abort 的模型失败仍写 completed」：空响应 / 半截 tool_calls / degrade
 * 都不会触发 controller.abort，必须由面板传入的 succeeded=false 判失败。
 */
// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { ISessionStore, SessionMeta } from '@zooique/memora';
import { noteFlowSettled } from '../hostedWorkStatus.js';

/** 最小会话存储替身：只保留本函数读写的两个方法 */
function harness(origin: SessionMeta['origin'] | null = 'hosted') {
  const meta = {
    sessionId: 'child',
    ...(origin ? { origin } : {}),
    updatedAt: 't',
    messageCount: 0,
  } as SessionMeta;
  const updateSessionMeta = vi.fn();
  const store = {
    getSessionMeta: () => meta,
    updateSessionMeta,
  } as unknown as Pick<ISessionStore, 'getSessionMeta' | 'updateSessionMeta'>;
  return { store, updateSessionMeta };
}

describe('noteFlowSettled', () => {
  it('成功轮 ⇒ completed', () => {
    const h = harness();
    noteFlowSettled('child', h.store, false, false, true);
    expect(h.updateSessionMeta).toHaveBeenCalledWith('child', { workStatus: 'completed' });
  });

  it('非 abort 的失败轮 ⇒ failed，不得写 completed', () => {
    const h = harness();
    noteFlowSettled('child', h.store, false, false, false);
    expect(h.updateSessionMeta).toHaveBeenCalledWith('child', { workStatus: 'failed' });
  });

  it('用户 abort ⇒ failed（旧契约不变）', () => {
    const h = harness();
    noteFlowSettled('child', h.store, true, false, false);
    expect(h.updateSessionMeta).toHaveBeenCalledWith('child', { workStatus: 'failed' });
  });

  it('软暂停 ⇒ 不写终态（即使 succeeded=false，也不能误标 failed）', () => {
    const h = harness();
    noteFlowSettled('child', h.store, false, true, false);
    expect(h.updateSessionMeta).not.toHaveBeenCalled();
  });

  it('非托管会话 ⇒ 零写入', () => {
    const h = harness(null);
    noteFlowSettled('self', h.store, false, false, false);
    expect(h.updateSessionMeta).not.toHaveBeenCalled();
  });

  it('未传 succeeded（旧调用方）⇒ 保持 abort/paused 兼容口径', () => {
    const h = harness();
    noteFlowSettled('child', h.store, false, false);
    expect(h.updateSessionMeta).toHaveBeenCalledWith('child', { workStatus: 'completed' });
  });
});

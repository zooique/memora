/**
 * 出队执行面（queueDrainOps）的契约测试。
 *
 * 被测契约（F3）：**成功才清槽**——send 成功才 commit + 推投影；抛错（撞 chatLock busy）
 * 保留队列文本 + 告警，顺延下一安全点。变异验证：若把 commit 挪到 try 之前或 catch 里，
 * 对应例会红。
 */
// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createInputQueue } from '../inputQueue.js';
import { drainOneQueuedInput, maybeDrainQueue, type QueueDrainDeps } from '../queueDrainOps.js';

function makeDeps(send: QueueDrainDeps['send']) {
  const queue = createInputQueue();
  queue.enqueue('s1', { text: 'next' });
  const notices: string[] = [];
  const sync = vi.fn();
  const deps: QueueDrainDeps = {
    queue,
    send,
    postNotice: (_sid, msg) => notices.push(msg),
    retryNotice: 'not sent; will retry',
    syncProjection: sync,
  };
  return { deps, queue, notices, sync };
}

describe('drainOneQueuedInput', () => {
  it('发送成功 ⇒ commit 清槽 + 推投影', async () => {
    const sent: string[] = [];
    const { deps, queue, sync } = makeDeps(async (_sid, input) => {
      sent.push(input.text);
    });
    await expect(drainOneQueuedInput(deps, 's1')).resolves.toBe(true);
    expect(sent).toEqual(['next']);
    expect(queue.size('s1')).toBe(0); // 成功才清槽
    expect(sync).toHaveBeenCalledWith('s1');
  });

  it('发送抛错（撞 busy）⇒ 保留队列文本 + 告警 + 不推投影', async () => {
    const { deps, queue, notices, sync } = makeDeps(async () => {
      throw new Error('chat busy');
    });
    await expect(drainOneQueuedInput(deps, 's1')).resolves.toBe(false);
    expect(queue.peek('s1')?.text).toBe('next'); // 文本保留
    expect(queue.size('s1')).toBe(1);
    expect(notices).toHaveLength(1); // 用户可见告警
    expect(sync).not.toHaveBeenCalled(); // 未变则不推
  });

  it('发送被同步拒收（send 返回 false）⇒ 保留队列文本 + 告警 + 不推投影（L7）', async () => {
    const { deps, queue, notices, sync } = makeDeps(async () => false);
    await expect(drainOneQueuedInput(deps, 's1')).resolves.toBe(false);
    expect(queue.peek('s1')?.text).toBe('next'); // 本条根本没发出去，不得出队
    expect(queue.size('s1')).toBe(1);
    expect(notices).toHaveLength(1);
    expect(sync).not.toHaveBeenCalled();
  });

  it('发送返回 undefined（旧注入方未返回值）仍视为成功，保持既有语义', async () => {
    const { deps, queue } = makeDeps(async () => undefined);
    await expect(drainOneQueuedInput(deps, 's1')).resolves.toBe(true);
    expect(queue.size('s1')).toBe(0);
  });

  it('队列空 ⇒ no-op，不发送不告警', async () => {
    const send = vi.fn(async () => {});
    const { deps, notices, sync } = makeDeps(send);
    deps.queue.clear('s1');
    await expect(drainOneQueuedInput(deps, 's1')).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(notices).toHaveLength(0);
    expect(sync).not.toHaveBeenCalled();
  });

  it('maybeDrainQueue：终态收场才发，非终态（paused/aborted/pending）不发', async () => {
    const send = vi.fn(async () => {});
    const { deps, queue } = makeDeps(send);
    expect(
      await maybeDrainQueue(deps, 's1', {
        status: 'complete',
        aborted: false,
        pausedOnPurpose: false,
      }),
    ).toBe(true); // 队列已消费，下面重建
    expect(queue.size('s1')).toBe(0);
    queue.enqueue('s1', { text: 'again' });
    expect(
      await maybeDrainQueue(deps, 's1', {
        status: 'pending',
        aborted: false,
        pausedOnPurpose: false,
      }),
    ).toBe(false);
    expect(
      await maybeDrainQueue(deps, 's1', {
        status: 'complete',
        aborted: false,
        pausedOnPurpose: true,
      }),
    ).toBe(false);
    expect(queue.size('s1')).toBe(1); // 两次非终态都没消费
  });

  it('带随行载荷原样转发给 send（收场后重放开新轮）', async () => {
    let got: unknown;
    const queue = createInputQueue();
    queue.enqueue('s1', {
      text: 'hi',
      skillName: 'code',
      refs: [{ path: '/a.ts', kind: 'file' }],
    });
    const deps: QueueDrainDeps = {
      queue,
      send: async (_sid, input) => {
        got = input;
      },
      postNotice: () => {},
      retryNotice: 'not sent; will retry',
      syncProjection: () => {},
    };
    await drainOneQueuedInput(deps, 's1');
    expect(got).toMatchObject({ text: 'hi', skillName: 'code' });
  });
});

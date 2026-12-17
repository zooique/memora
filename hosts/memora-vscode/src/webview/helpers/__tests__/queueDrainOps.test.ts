/**
 * 出队执行面（queueDrainOps）的契约测试。
 *
 * 被测契约（F3）：**未落地才回填**——`take` 原子移出；send 成功则不再有动作，抛错 / 同步拒收
 * 把同一条按原 id 回填 + 告警。变异验证：若把 `take` 改回「先看一眼、事后按位置删队首」，
 * 「并发两次 drain 只发一次」与「回填不顶掉新入队条目」两例会红。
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

  it('发送抛错（撞 busy）⇒ 回填队列文本 + 告警 + 不推投影', async () => {
    const { deps, queue, notices, sync } = makeDeps(async () => {
      throw new Error('chat busy');
    });
    await expect(drainOneQueuedInput(deps, 's1')).resolves.toBe(false);
    expect(queue.view('s1').map((x) => x.text)).toEqual(['next']); // 文本回填
    expect(queue.size('s1')).toBe(1);
    expect(notices).toHaveLength(1); // 用户可见告警
    expect(sync).not.toHaveBeenCalled(); // 队列净变化为零，未变则不推
  });

  it('发送被同步拒收（send 返回 false）⇒ 回填队列文本 + 告警 + 不推投影（L7）', async () => {
    const { deps, queue, notices, sync } = makeDeps(async () => false);
    await expect(drainOneQueuedInput(deps, 's1')).resolves.toBe(false);
    expect(queue.view('s1').map((x) => x.text)).toEqual(['next']); // 本条根本没发出去，回填
    expect(queue.size('s1')).toBe(1);
    expect(notices).toHaveLength(1);
    expect(sync).not.toHaveBeenCalled();
  });

  it('并发两次 drain ⇒ 只发一次（原子出队，不靠外部锁）', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sent: string[] = [];
    const { deps } = makeDeps(async (_sid, input) => {
      sent.push(input.text);
      await gate;
    });
    const first = drainOneQueuedInput(deps, 's1');
    const second = drainOneQueuedInput(deps, 's1'); // 同一时刻的第二笔（旧形态会取到同一条）
    release();
    await Promise.all([first, second]);
    expect(sent).toEqual(['next']);
  });

  it('在途期间新入队的条目，不会因回填 / 收场被删掉（身份 vs 位置）', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps, queue } = makeDeps(async () => false);
    deps.send = async () => {
      await gate;
      return false; // 未落地 ⇒ 回填 A
    };
    const inFlight = drainOneQueuedInput(deps, 's1'); // A 取走即移出
    queue.enqueue('s1', { text: 'B' }); // 撤回 A 后用户又排了 B
    release();
    await inFlight;
    expect(queue.view('s1').map((x) => x.text)).toEqual(['next', 'B']); // A 回填，B 未丢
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

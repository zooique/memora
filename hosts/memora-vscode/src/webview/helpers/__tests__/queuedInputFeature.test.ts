/**
 * 默认档排队 feature（queuedInputFeature）的停止路径契约测试。
 *
 * 被测契约（INPUT-DUAL-TRACK-1 · A9「停止 = 撤回，不是丢弃」）：
 *  1. 停止前有排队 → 队列清空且被清文本经输入区 `prefill_input.append` 原路回填（不静默吞输入）；
 *  2. 停止前无排队 → 不发回填消息（空则无消息，避免空帧噪扰）；
 *  3. 时序契约：`stop()` 先完成（内核信号帧先发），再清队列推快照、最后发回填——
 *     与既有「信号帧 → 快照帧」成对消耗纪律同序；
 *  4. 回填走**会话定向投递**（sid 随帧带出），停后台会话不把文本投给当前会话。
 *
 * 变异验证：删 `if (recalled.length > 0)` → 用例 2 红；`queue.clear` 改成丢弃不返回 →
 * 用例 1 红；回填挪到 `syncProjection` 之前 → 用例 3 红。
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createQueuedInputFeature } from '../queuedInputFeature.js';
import type { ExtensionToWebviewMessage } from '../../../shared/protocol.js';

function makeFeature(overrides: { send?: () => Promise<void> } = {}) {
  const posts: { sid: string; msg: ExtensionToWebviewMessage }[] = [];
  const order: string[] = [];
  const feature = createQueuedInputFeature({
    runtimeFor: () => ({ streaming: true, abortController: {} }),
    currentSessionId: () => 's1',
    send: overrides.send ?? (async () => {}),
    post: (sid, msg) => {
      posts.push({ sid, msg });
      if (msg.type === 'prefill_input' && msg.append) order.push('recall');
    },
    retryNotice: 'retry',
    syncProjection: () => order.push('snapshot'),
  });
  return { feature, posts, order };
}

const recalls = (posts: { sid: string; msg: ExtensionToWebviewMessage }[]) =>
  posts.filter((p) => p.msg.type === 'prefill_input' && p.msg.append === true);

describe('queuedInputFeature · 停止撤回（A9）', () => {
  it('停止 → 排队文本经输入区追加回填（prefill_input.append），队列清空', async () => {
    const { feature, posts } = makeFeature();
    feature.enqueue('s1', { text: '排队的输入' });

    let atStopTime: readonly string[] = ['未进入 stop'];
    const result = await feature.stopAndThen('s1', async () => {
      // 撤回取的是「停止那一刻」的残留（stop 之前不清队列）
      atStopTime = feature.view('s1').map((x) => x.text);
      return true;
    });

    expect(result).toBe(true);
    expect(atStopTime).toEqual(['排队的输入']);
    expect(feature.view('s1')).toEqual([]);
    expect(recalls(posts)).toEqual([
      { sid: 's1', msg: { type: 'prefill_input', text: '排队的输入', append: true } },
    ]);
  });

  it('停止前无排队 → 不发回填消息（空则无消息）', async () => {
    const { feature, posts } = makeFeature();
    await feature.stopAndThen('s1', async () => true);
    expect(recalls(posts)).toEqual([]);
  });

  it('时序：stop 完成 → 快照 → 回填（不抢在信号帧/快照前面）', async () => {
    const { feature, order } = makeFeature();
    feature.enqueue('s1', { text: 'x' });
    order.length = 0; // 入队自己也推一次投影，与本用例无关
    await feature.stopAndThen('s1', async () => {
      order.push('stop');
      return true;
    });
    expect(order).toEqual(['stop', 'snapshot', 'recall']);
  });

  it('回填按目标会话定向（停后台会话只投给该会话）', async () => {
    const { feature, posts } = makeFeature();
    feature.enqueue('bg', { text: '后台那条' });
    await feature.stopAndThen('bg', async () => true);
    expect(recalls(posts).map((p) => p.sid)).toEqual(['bg']);
    expect(feature.view('bg')).toEqual([]);
  });

  it('满员拒收：第二条不入队、不覆盖首条（A8 上限 1）', () => {
    const { feature } = makeFeature();
    expect(feature.enqueue('s1', { text: 'a' })).toBe(true);
    expect(feature.enqueue('s1', { text: 'b' })).toBe(false);
    expect(feature.view('s1').map((x) => x.text)).toEqual(['a']);
  });
});

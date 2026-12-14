/**
 * 默认档排队 feature（queuedInputFeature）的停止路径契约测试。
 *
 * 被测契约（INPUT-DUAL-TRACK-1 · A9「停止 = 撤回，不是丢弃」）：
 *  1. 停止前有排队 → 队列清空且被清文本经输入区 `prefill_input.append` 原路回填（不静默吞输入）；
 *  2. 停止前无排队 → 不发回填消息（空则无消息，避免空帧噪扰）；
 *  3. 时序契约：`stop()` 先完成（内核信号帧先发），再清队列推快照、最后发回填——
 *     与既有「信号帧 → 快照帧」成对消耗纪律同序；
 *  4. 回填走**会话定向投递**（sid 随帧带出），停后台会话不把文本投给当前会话；
 *  5. **A6-d 生命周期**：无视图停止 / 停用前 flush / 归档单会话 flush 都把文本并入该会话草稿
 *     （有视图仍走 prefill，两条通道不重叠），删除前 `takeAll` 供动作层计数。
 *
 * 变异验证：删 `if (recalled.length > 0)` → 用例 2 红；`queue.clear` 改成丢弃不返回 →
 * 用例 1 红；回填挪到 `syncProjection` 之前 → 用例 3 红。
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createQueuedInputFeature } from '../queuedInputFeature.js';
import type { ExtensionToWebviewMessage } from '../../../shared/protocol.js';

function makeFeature(
  overrides: {
    send?: () => Promise<void | boolean>;
    /** 视图事实（缺省 true = 既有「回填输入框」通道） */
    mayShow?: (sid: string) => boolean;
    /** 草稿落点捕获（无视图撤回 / 停用并入） */
    drafts?: { sid: string; text: string }[];
  } = {},
) {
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
    // 有视图（既有用例走「回填输入框」通道）；无视图分支见生命周期 describe
    mayShow: overrides.mayShow ?? (() => true),
    appendDraft: (sid, text) => {
      overrides.drafts?.push({ sid, text });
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

  it('重入：send 期间本轮收场再次触发 drain ⇒ 同一条只发一次（不清槽前不重取）', async () => {
    // 实测回归：drain 的 send 会跑完整一轮，该轮收场又调 drain；此时上一条还没 commit，
    // peek 仍返回它 ⇒ 同一条被发两次。修复 = feature 侧 inFlight 重入防护。
    let sends = 0;
    let featureRef: ReturnType<typeof createQueuedInputFeature>;
    const { feature } = makeFeature({
      send: async () => {
        sends++;
        // 模拟：send 内部的这一轮已收场，收场钩子再次触发 drain（commit 还没执行）
        await featureRef.drain('s1', 'complete', false, false);
      },
    });
    featureRef = feature;
    feature.enqueue('s1', { text: '只该发一次' });

    await feature.drain('s1', 'complete', false, false);

    expect(sends).toBe(1);
    expect(feature.view('s1')).toEqual([]);
  });

  it('补到本轮被同步拒收（send 返回 false）⇒ 该条留在队列，不出队（L7）', async () => {
    const { feature, posts } = makeFeature({ send: async () => false });
    feature.enqueue('s1', { text: '别丢' });

    feature.onQueuedMessage({ action: 'supplement', index: 0 }, 's1');
    await new Promise((r) => setTimeout(r, 0)); // supplementAt 是 fire-and-forget

    expect(feature.view('s1').map((x) => x.text)).toEqual(['别丢']);
    // 有可见告警（不静默）
    expect(posts.some((p) => p.msg.type === 'notice')).toBe(true);
  });

  it('满员拒收：第二条不入队、不覆盖首条（A8 上限 1）', () => {
    const { feature } = makeFeature();
    expect(feature.enqueue('s1', { text: 'a' })).toBe(true);
    expect(feature.enqueue('s1', { text: 'b' })).toBe(false);
    expect(feature.view('s1').map((x) => x.text)).toEqual(['a']);
  });
});

describe('queuedInputFeature · 生命周期（A6-d / A9 投递边界）', () => {
  it('无视图会话被停止 → 文本进该会话草稿，不投 prefill（没有落笔处就不假装有）', async () => {
    const drafts: { sid: string; text: string }[] = [];
    const { feature, posts } = makeFeature({ mayShow: () => false, drafts });
    feature.enqueue('bg', { text: '后台排的那条' });

    await feature.stopAndThen('bg', async () => true);

    expect(recalls(posts)).toHaveLength(0); // 不投递到任何视图
    expect(drafts).toEqual([{ sid: 'bg', text: '后台排的那条' }]);
    expect(feature.view('bg')).toEqual([]);
  });

  it('有视图会话被停止 → 仍走 prefill 回填，不写草稿（双通道不重叠）', async () => {
    const drafts: { sid: string; text: string }[] = [];
    const { feature, posts } = makeFeature({ mayShow: () => true, drafts });
    feature.enqueue('s1', { text: '看得见的那条' });

    await feature.stopAndThen('s1', async () => true);

    expect(recalls(posts)).toHaveLength(1);
    expect(drafts).toEqual([]);
  });

  it('停用前 flushToDrafts() → 全部会话排队文本并入草稿，队列清空', () => {
    const drafts: { sid: string; text: string }[] = [];
    const { feature } = makeFeature({ drafts });
    feature.enqueue('s1', { text: '甲' });
    feature.enqueue('s2', { text: '乙' });

    const moved = feature.flushToDrafts();

    expect(moved).toBe(2);
    expect(drafts).toEqual([
      { sid: 's1', text: '甲' },
      { sid: 's2', text: '乙' },
    ]);
    expect(feature.view('s1')).toEqual([]);
    expect(feature.view('s2')).toEqual([]);
  });

  it('归档单会话 flushToDrafts(sid) → 只动该会话，别会话排队保留', () => {
    const drafts: { sid: string; text: string }[] = [];
    const { feature } = makeFeature({ drafts });
    feature.enqueue('s1', { text: '要归档的' });
    feature.enqueue('s2', { text: '别动' });

    expect(feature.flushToDrafts('s1')).toBe(1);

    expect(drafts).toEqual([{ sid: 's1', text: '要归档的' }]);
    expect(feature.takeAll('s2')).toEqual(['别动']); // 删除前计数口
    expect(feature.view('s2')).toEqual([]);
  });
});

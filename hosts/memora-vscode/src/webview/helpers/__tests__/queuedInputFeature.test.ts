/**
 * 默认档排队 feature（queuedInputFeature）的停止路径契约测试。
 *
 * 被测契约（INPUT-DUAL-TRACK-1 · A9「停止 = 撤回，不是丢弃」）：
 *  1. 停止前有排队 → 队列清空且被清文本经输入区 `prefill_input.append` 原路回填（不静默吞输入）；
 *  2. 停止前无排队 → 不发回填消息（空则无消息，避免空帧噪扰）；
 *  3. 时序契约：先清队列推快照、最后发回填（投影先、回填后）；「abort 先于撤回」
 *     由运行控制域 `handleStop` 保证，见 `chatRunControlOps.test.ts` 的停止顺序用例；
 *  4. 回填走**会话定向投递**（sid 随帧带出），撤后台会话不把文本投给当前会话；
 *  5. **A6-d 生命周期**：无视图撤回 / 停用前 flush / 归档单会话 flush 都把文本并入该会话草稿
 *     （有视图仍走 prefill，两条通道不重叠），删除前 `takeAll` 供动作层计数。
 *
 * 变异验证：删 `if (recalled.length > 0)` → 用例 2 红；`queue.clear` 改成丢弃不返回 →
 * 用例 1 红；回填挪到 `syncProjection` 之前 → 用例 3 红。
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createQueuedInputFeature } from '../queuedInputFeature.js';
import type { ExtensionToWebviewMessage } from '../../../shared/protocol.js';

/** 可控异步闸：让「send 还在跑一整轮」成为可复位的真实窗口（不是发送立即返回的桩） */
function makeDefer() {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function makeFeature(
  overrides: {
    send?: (text: string) => Promise<void | boolean>;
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
  it('撤回 → 排队文本经输入区追加回填（prefill_input.append），队列清空', () => {
    const { feature, posts } = makeFeature();
    feature.enqueue('s1', { text: '排队的输入' });

    const recalled = feature.recall('s1');

    expect(recalled).toBe(1);
    expect(feature.view('s1')).toEqual([]);
    expect(recalls(posts)).toEqual([
      { sid: 's1', msg: { type: 'prefill_input', text: '排队的输入', append: true } },
    ]);
  });

  it('无排队 → 撤回 0 条、不发回填消息（空则无消息）', () => {
    const { feature, posts } = makeFeature();
    expect(feature.recall('s1')).toBe(0);
    expect(recalls(posts)).toEqual([]);
  });

  it('时序：快照 → 回填（投影先、回填后，避免同帧「条还在 + 框里也有」）', () => {
    const { feature, order } = makeFeature();
    feature.enqueue('s1', { text: 'x' });
    order.length = 0; // 入队自己也推一次投影，与本用例无关
    feature.recall('s1');
    expect(order).toEqual(['snapshot', 'recall']);
  });

  it('回填按目标会话定向（撤后台会话只投给该会话）', () => {
    const { feature, posts } = makeFeature();
    feature.enqueue('bg', { text: '后台那条' });
    feature.recall('bg');
    expect(recalls(posts).map((p) => p.sid)).toEqual(['bg']);
    expect(feature.view('bg')).toEqual([]);
  });

  it('重入：send 期间本轮收场再次触发 drain ⇒ 同一条只发一次（在途已移出 + 单飞闸）', async () => {
    // 实测回归（旧形态）：drain 的 send 会跑完整一轮，该轮收场又调 drain；上一条还没 commit，
    // peek 仍返回它 ⇒ 同一条被发两次。现在两重保障：`take` 取走即移出（结构上取不到第二次），
    // feature 侧 inFlight 再挡一次并发发送面。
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

  it('在途期间停止撤回 ⇒ 不回填已开轮的那条（在途不在队列）', async () => {
    const defer = makeDefer();
    const { feature, posts } = makeFeature({ send: () => defer.promise });
    feature.enqueue('s1', { text: '已开轮的那条' });
    const draining = feature.drain('s1', 'complete', false, false);
    // 此刻该条已移出队列（正在跑一轮），停止撤回取不到它 ⇒ 不回填、不重复
    expect(feature.recall('s1')).toBe(0);
    expect(recalls(posts)).toEqual([]);
    defer.release();
    await draining;
    expect(feature.view('s1')).toEqual([]);
  });

  it('撤回 A 后再排 B：A 那轮结束不得吞掉 B（既不发送也不在队列）', async () => {
    const defer = makeDefer();
    const sent: string[] = [];
    const { feature } = makeFeature({
      send: async (text) => {
        sent.push(text);
        await defer.promise;
      },
    });
    feature.enqueue('s1', { text: 'A' });
    const draining = feature.drain('s1', 'complete', false, false);
    feature.recall('s1'); // 在途 A 不回填
    feature.enqueue('s1', { text: 'B' }); // 用户改排 B
    defer.release();
    await draining;
    expect(sent).toEqual(['A']); // B 没有被偷发
    expect(feature.view('s1').map((x) => x.text)).toEqual(['B']); // B 仍在队列
  });
});

describe('queuedInputFeature · 生命周期（A6-d / A9 投递边界）', () => {
  it('无视图会话被撤回 → 文本进该会话草稿，不投 prefill（没有落笔处就不假装有）', () => {
    const drafts: { sid: string; text: string }[] = [];
    const { feature, posts } = makeFeature({ mayShow: () => false, drafts });
    feature.enqueue('bg', { text: '后台排的那条' });

    feature.recall('bg');

    expect(recalls(posts)).toHaveLength(0); // 不投递到任何视图
    expect(drafts).toEqual([{ sid: 'bg', text: '后台排的那条' }]);
    expect(feature.view('bg')).toEqual([]);
  });

  it('有视图会话被撤回 → 仍走 prefill 回填，不写草稿（双通道不重叠）', () => {
    const drafts: { sid: string; text: string }[] = [];
    const { feature, posts } = makeFeature({ mayShow: () => true, drafts });
    feature.enqueue('s1', { text: '看得见的那条' });

    feature.recall('s1');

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

/**
 * 远端队列编辑窄口（S3）
 *
 * 与 `onQueuedMessage` 的关键差别：这里**不回填输入框、不驱动一轮发送**——
 * 远端只能改队列形状。`remove` 的越界判据必须如实返回 false（桥据此回 `stale_phase`），
 * 否则手机会把一条从未撤掉的条目从 UI 抹掉，下次快照又冒出来。
 */
describe('queuedInputFeature · 远端队列编辑（S3）', () => {
  it('remove 命中位置 → 队列变短、推一次投影，且不回填输入框', () => {
    const { feature, posts, order } = makeFeature();
    feature.enqueue('s1', { text: '排队的输入' });
    order.length = 0;

    expect(feature.queueOp('s1', { action: 'remove', index: 0 })).toBe(true);

    expect(feature.view('s1')).toEqual([]);
    expect(order).toEqual(['snapshot']);
    expect(recalls(posts)).toEqual([]); // 撤回一条不是「停止」：文本不该回到输入框
  });

  it('remove 位置越界 → false 且不动队列', () => {
    const { feature } = makeFeature();
    feature.enqueue('s1', { text: '只有一条' });

    expect(feature.queueOp('s1', { action: 'remove', index: 1 })).toBe(false);
    expect(feature.queueOp('s1', { action: 'remove' })).toBe(false); // 缺 index 同样不生效
    expect(feature.view('s1')).toHaveLength(1);
  });

  it('clear → 空队列也返回 true（幂等：目标态已达成不是失败）', () => {
    const { feature } = makeFeature();
    feature.enqueue('s1', { text: '甲' });

    expect(feature.queueOp('s1', { action: 'clear' })).toBe(true);
    expect(feature.view('s1')).toEqual([]);
    expect(feature.queueOp('s1', { action: 'clear' })).toBe(true);
  });
});

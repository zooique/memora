/**
 * 默认档排队队列（inputQueue）的契约测试。
 *
 * 被测契约（方案 §九 分期 2 / A1 / A6 / A8 / F3）：
 *  1. 真源单点：队列按会话分片，跨会话互不串台；
 *  2. **上限单条**（A8）：满员入队返回 null 且队列一字不改——不静默替换、不静默丢弃；
 *  3. 先读后变：撤回 / 清空返回被丢文本（供宿主发丢弃信号帧），空操作返回空数组；
 *  4. 出队即移出：`take` 取走即离开队列（在途不再是队列成员）；未落地才 `releaseBack`
 *     按**原 id**放回原位——撤回 / 清空碰不到在途条目，回填也不会顶掉用户新排的那条；
 *  5. 会话删除即 forget。
 *
 * 变异验证：把上限判断删掉（允许入第 2 条）→「满员拒收」用例红；
 * 把 `take` 改回「先读不删 + 事后按位置删队首」→「在途期间新入队」用例红；
 * 让 `removeAt` 不返回被丢文本 → 撤回 / 清空用例红。
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createInputQueue } from '../inputQueue.js';

describe('createInputQueue', () => {
  it('按会话分片，跨会话互不串台', () => {
    const q = createInputQueue();
    q.enqueue('s1', { text: 'a' });
    q.enqueue('s2', { text: 'b' });
    expect(q.snapshot('s1').map((x) => x.text)).toEqual(['a']);
    expect(q.snapshot('s2').map((x) => x.text)).toEqual(['b']);
    expect(q.size('s1')).toBe(1);
    expect(q.size('never')).toBe(0);
  });

  it('满员（1 条）再入队返回 null，队列与视图一字不改', () => {
    const q = createInputQueue();
    expect(q.enqueue('s1', { text: 'a' })).toBe(0);
    // 第二条被拒：返回 null（调用方据此提示），且不覆盖第一条、不静默丢弃
    expect(q.enqueue('s1', { text: 'b' })).toBeNull();
    expect(q.view('s1')).toEqual([{ id: 0, text: 'a' }]);
    expect(q.size('s1')).toBe(1);
    // 撤回后容量释放，可再入（序号仍单调）
    q.removeAt('s1', 0);
    expect(q.enqueue('s1', { text: 'c' })).toBe(1);
  });

  it('入队序号会话内单调，view 带 id 供撤回渲染', () => {
    const q = createInputQueue();
    expect(q.enqueue('s1', { text: 'a' })).toBe(0);
    q.removeAt('s1', 0);
    expect(q.enqueue('s1', { text: 'b' })).toBe(1);
    expect(q.view('s1')).toEqual([{ id: 1, text: 'b' }]);
  });

  it('take 取走即移出（在途不在队列）；失败按原 id 回填原位', () => {
    const q = createInputQueue();
    q.enqueue('s1', { text: 'a' });
    const taken = q.take('s1');
    expect(taken?.input.text).toBe('a');
    expect(taken?.id).toBe(0);
    expect(q.size('s1')).toBe(0); // 出队即移出：撤回 / 清空都碰不到它
    q.releaseBack('s1', taken!); // 未落地才回填
    expect(q.view('s1')).toEqual([{ id: 0, text: 'a' }]); // 同一条、原身份
    expect(q.take('s1')?.id).toBe(0); // 回填后仍是同一条可以再取（重试）
  });

  it('在途期间新入队的新条目，回头不会被「删队首」吃掉（身份 vs 位置）', () => {
    const q = createInputQueue();
    q.enqueue('s1', { text: 'A' });
    const taken = q.take('s1'); // A 已开轮，不在队列
    q.enqueue('s1', { text: 'B' }); // 撤回 A 后用户又排了 B
    expect(q.size('s1')).toBe(1);
    expect(q.view('s1')).toEqual([{ id: 1, text: 'B' }]); // B 完好
    q.releaseBack('s1', taken!); // 旧形态会在这里「删队首」删掉 B
    expect(q.view('s1').map((x) => x.text)).toEqual(['A', 'B']); // 回填不会顶掉 B
  });

  it('takeAt 按位置取走；同位置不存在时返回 undefined（不误删邻居）', () => {
    const q = createInputQueue();
    q.enqueue('s1', { text: 'a' });
    const taken = q.takeAt('s1', 0);
    expect(taken?.input.text).toBe('a');
    expect(q.takeAt('s1', 0)).toBeUndefined();
    q.releaseBack('s1', taken!, 0);
    expect(q.view('s1').map((x) => x.text)).toEqual(['a']);
    q.releaseBack('s1', { id: taken!.id, input: { text: 'a' } }, 9); // 越界位置夹到末尾
    expect(q.size('s1')).toBe(2);
  });

  it('撤回先读后删：返回被丢文本，越界 = 空操作', () => {
    const q = createInputQueue();
    q.enqueue('s1', { text: 'a' });
    expect(q.removeAt('s1', 0)).toEqual(['a']);
    expect(q.view('s1')).toEqual([]);
    expect(q.removeAt('s1', 99)).toEqual([]); // 越界 no-op
    expect(q.size('s1')).toBe(0);
  });

  it('清空返回全部被丢文本，空队列 = 空操作', () => {
    const q = createInputQueue();
    q.enqueue('s1', { text: 'a' });
    expect(q.clear('s1')).toEqual(['a']);
    expect(q.size('s1')).toBe(0);
    expect(q.clear('s1')).toEqual([]);
  });

  it('forget 整会话忘记，不影响其他会话', () => {
    const q = createInputQueue();
    q.enqueue('s1', { text: 'a' });
    q.enqueue('s2', { text: 'b' });
    q.forget('s1');
    expect(q.size('s1')).toBe(0);
    expect(q.snapshot('s2').map((x) => x.text)).toEqual(['b']);
  });

  it('forget 后在途回填不复活已删会话的槽（releaseBack 丢弃，不报 pending）', () => {
    const q = createInputQueue();
    q.enqueue('s1', { text: '在途' });
    const taken = q.take('s1');
    q.forget('s1');
    q.releaseBack('s1', taken!);
    expect(q.size('s1')).toBe(0);
    expect(q.pendingSessionIds()).not.toContain('s1');
  });

  it('随行载荷（技能名 / 引用 / 附件）随条目保留，收场后原样重放', () => {
    const q = createInputQueue();
    q.enqueue('s1', {
      text: 'hi',
      skillName: 'code',
      refs: [{ path: '/a.ts', kind: 'file' }],
    });
    const taken = q.take('s1');
    expect(taken?.input).toEqual({
      text: 'hi',
      skillName: 'code',
      refs: [{ path: '/a.ts', kind: 'file' }],
    });
  });
});

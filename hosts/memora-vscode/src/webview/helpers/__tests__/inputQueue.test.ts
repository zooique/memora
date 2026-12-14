/**
 * 默认档排队队列（inputQueue）的契约测试。
 *
 * 被测契约（方案 §九 分期 2 / A1 / A6 / A8 / F3）：
 *  1. 真源单点：队列按会话分片，跨会话互不串台；
 *  2. **上限单条**（A6/A8）：满员入队返回 null 且队列一字不改——不静默替换、不静默丢弃；
 *  3. 先读后变：撤回 / 清空返回被丢文本（供宿主发丢弃信号帧），空操作返回空数组；
 *  4. 成功才清：peek 不删，commit 才删——撞 busy 不 commit ⇒ 文本保留；
 *  5. 会话删除即 forget。
 *
 * 变异验证：把上限判断删掉（允许入第 2 条）→「满员拒收」用例红；
 * 把 commit 并进 peek、或让 removeAt 不返回被丢文本 → 对应用例红。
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

  it('peek 不删、commit 才删（撞 busy 不 commit ⇒ 文本保留）', () => {
    const q = createInputQueue();
    q.enqueue('s1', { text: 'a' });
    expect(q.peek('s1')?.text).toBe('a');
    expect(q.size('s1')).toBe(1); // peek 后仍在
    q.commit('s1'); // 只有发新轮成功才 commit
    expect(q.peek('s1')).toBeUndefined();
    expect(q.size('s1')).toBe(0);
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

  it('随行载荷（技能名 / 引用 / 附件）随条目保留，收场后原样重放', () => {
    const q = createInputQueue();
    q.enqueue('s1', {
      text: 'hi',
      skillName: 'code',
      refs: [{ path: '/a.ts', kind: 'file' }],
    });
    expect(q.peek('s1')).toEqual({
      text: 'hi',
      skillName: 'code',
      refs: [{ path: '/a.ts', kind: 'file' }],
    });
  });
});

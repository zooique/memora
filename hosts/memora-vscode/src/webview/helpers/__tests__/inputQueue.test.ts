/**
 * 默认档排队队列（inputQueue）的契约测试。
 *
 * 被测契约（方案 §九 分期 2 / A1 / A6 / F3）：
 *  1. 真源单点：队列按会话分片，跨会话互不串台；
 *  2. 先读后变：撤回 / 清空返回被丢文本（供宿主发丢弃信号帧），空操作返回空数组；
 *  3. 成功才清：peek 不删，commit 才删——撞 busy 不 commit ⇒ 文本保留；
 *  4. 会话删除即 forget。
 *
 * 变异验证：若把 commit 并进 peek、或让 removeAt 不返回被丢文本，本文件对应用例会红。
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

  it('入队返回会话内单调序号，view 带 id 供撤回渲染', () => {
    const q = createInputQueue();
    expect(q.enqueue('s1', { text: 'a' })).toBe(0);
    expect(q.enqueue('s1', { text: 'b' })).toBe(1);
    expect(q.view('s1')).toEqual([
      { id: 0, text: 'a' },
      { id: 1, text: 'b' },
    ]);
  });

  it('peek 不删、commit 才删（撞 busy 不 commit ⇒ 文本保留）', () => {
    const q = createInputQueue();
    q.enqueue('s1', { text: 'a' });
    q.enqueue('s1', { text: 'b' });
    expect(q.peek('s1')?.text).toBe('a');
    expect(q.size('s1')).toBe(2); // peek 后仍在
    q.commit('s1'); // 只有发新轮成功才 commit
    expect(q.peek('s1')?.text).toBe('b');
    expect(q.size('s1')).toBe(1);
  });

  it('撤回先读后删：返回被丢文本，越界 = 空操作', () => {
    const q = createInputQueue();
    q.enqueue('s1', { text: 'a' });
    q.enqueue('s1', { text: 'b' });
    expect(q.removeAt('s1', 0)).toEqual(['a']);
    expect(q.view('s1')).toEqual([{ id: 1, text: 'b' }]);
    expect(q.removeAt('s1', 99)).toEqual([]); // 越界 no-op
    expect(q.size('s1')).toBe(1);
  });

  it('清空返回全部被丢文本，空队列 = 空操作', () => {
    const q = createInputQueue();
    q.enqueue('s1', { text: 'a' });
    q.enqueue('s1', { text: 'b' });
    expect(q.clear('s1')).toEqual(['a', 'b']);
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

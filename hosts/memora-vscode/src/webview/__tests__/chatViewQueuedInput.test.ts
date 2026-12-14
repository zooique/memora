/**
 * 默认档排队区 webview 侧契约（INPUT-DUAL-TRACK-1 分期 2 · 方案 §9.2 第 5 点）
 *
 * 锁四件事（全为行为判据，不直达内部函数）：
 *   ① turn_update.queuedInputs 驱动懒创建 `.queued-input-bar`，计数 + 逐条渲染；
 *   ② 空数组撤出（无首帧残留），与 pendingQueue 同范式；
 *   ③ 逐条 × 撤回发 `queued_input/remove{index}` 并把该项文本乐观回填输入框；
 *   ④ 与内核插话队列 `pendingQueue` 同帧并存、两条消息互不串（方案 F6 语义分家）。
 *
 * 宿主侧入队 / 出队 / 判据归 helpers/__tests__/inputQueue|queueDrainGate|queueDrainOps.test.ts；
 * 本文件只管投影与用户操作面。
 */
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { dispatch, mountChatView } from './helpers/chatViewTestEnv.js';

function pushQueued(items: readonly { id: number; text: string }[]): void {
  dispatch({
    type: 'turn_update',
    rounds: [],
    state: { phase: 'running' },
    queuedInputs: [...items],
  });
}

describe('默认档排队区 · webview 投影与撤回', () => {
  let postMessage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    postMessage = mountChatView().postMessage;
  });

  it('首帧排队项 → 懒创建排队条，徽章计数 + 全部条目可见', () => {
    pushQueued([
      { id: 1, text: '第一条排队输入' },
      { id: 2, text: '第二条排队输入' },
    ]);
    const bar = document.querySelector<HTMLElement>('.queued-input-bar');
    expect(bar).not.toBeNull();
    expect(bar!.querySelector('.queued-input-bar__badge')?.textContent).toBe('2');
    const rows = bar!.querySelectorAll('.queued-input-bar__item');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('第一条排队输入');
    expect(rows[1]?.textContent).toContain('第二条排队输入');
  });

  it('首帧空数组 → 不创建排队条（面板打开零排队零残留）', () => {
    pushQueued([]);
    expect(document.querySelector('.queued-input-bar')).toBeNull();
  });

  it('逐条撤回 → 发 queued_input/remove(index) 并把文本回填输入框（不覆盖已有字）', () => {
    pushQueued([{ id: 7, text: '撤回我' }]);
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '正在打的字';
    document.querySelector<HTMLElement>('.queued-input-bar__item-del')!.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'queued_input',
      action: 'remove',
      index: 0,
    });
    expect(input.value).toBe('正在打的字\n撤回我');
  });

  it('清空 → 发 queued_input/clear（一条通道、action 分流）', () => {
    pushQueued([
      { id: 1, text: '甲' },
      { id: 2, text: '乙' },
    ]);
    document.querySelector<HTMLElement>('.queued-input-bar__clear')!.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'queued_input', action: 'clear' });
  });

  it('与 pendingQueue 同帧并存：两条 bar 各自渲染，撤回发各自通道（F6 不偷换）', () => {
    dispatch({
      type: 'turn_update',
      rounds: [],
      state: { phase: 'running' },
      pendingQueue: ['插话一条'],
      queuedInputs: [{ id: 1, text: '排队一条' }],
    });
    expect(document.querySelector('.pending-queue-bar')?.textContent).toContain('插话一条');
    expect(document.querySelector('.queued-input-bar')?.textContent).toContain('排队一条');

    document.querySelector<HTMLElement>('.pending-queue-bar__item-del')!.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'remove_pending_item', index: 0 });
    expect(postMessage).not.toHaveBeenCalledWith({
      type: 'queued_input',
      action: 'remove',
      index: 0,
    });
  });
});

/**
 * 「补到本轮」入口 webview 侧契约（INPUT-DUAL-TRACK-1 · A8 收敛后）
 *
 * 形态：输入框旁**没有**独立补充键——输入口只有回车一个动作；改主意在**排队记录**上做。
 * 本文件锁四件事：
 *   ① 补充键长在排队条目上，显隐只读宿主下发的 canSupplement（判据不复制到 webview）；
 *   ② 宿主判据为假（ask / pause / 已收场）→ 键隐但条目仍在（仍可撤回）；
 *   ③ 点击发 `queued_input/supplement{index}`——与撤回同一条通道、action 分流，
 *      不新开消息 type、不回到 `input` 上行（否则就是第二个输入口）；
 *   ④ 默认发送键仍发 kind:'send'（输入口语义不被补充能力污染）。
 *
 * 宿主侧判据单测归 helpers/__tests__/supplementAvailability.test.ts；
 * 路由与出队归 __tests__/chatPanelInput.test.ts 与 helpers 队列测试。
 */
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { dispatch, mountChatView } from './helpers/chatViewTestEnv.js';

function pushQueued(canSupplement: boolean, text = '排队内容'): void {
  dispatch({
    type: 'turn_update',
    rounds: [],
    state: { phase: 'running' },
    queuedInputs: [{ id: 1, text }],
    canSupplement,
  });
}

describe('「补到本轮」· 排队记录上的操作', () => {
  let postMessage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    postMessage = mountChatView().postMessage;
  });

  it('宿主判据为真 → 排队条目上的补充键可见', () => {
    pushQueued(true);
    const btn = document.querySelector<HTMLElement>('.queued-input-bar__item-supplement');
    expect(btn).not.toBeNull();
    expect(btn!.hidden).toBe(false);
  });

  it('宿主判据为假（ask / pause / 已收场）→ 补充键隐，但条目仍可撤回', () => {
    pushQueued(false);
    const btn = document.querySelector<HTMLElement>('.queued-input-bar__item-supplement');
    expect(btn?.hidden).toBe(true);
    expect(document.querySelector<HTMLElement>('.queued-input-bar__item-del')?.hidden).toBe(false);
  });

  it('点击 → 发 queued_input/supplement(index)，不走 input 上行', () => {
    pushQueued(true);
    document.querySelector<HTMLElement>('.queued-input-bar__item-supplement')!.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'queued_input',
      action: 'supplement',
      index: 0,
    });
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'input' }));
  });

  it('排队条目存在时输入框旁不再有独立补充键（单入口：只有回车）', () => {
    pushQueued(true);
    expect(document.getElementById('supplementBtn')).toBeNull();
  });

  it('默认发送键仍发 kind:send（输入口语义不变）', () => {
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '排队下一轮';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    (document.getElementById('send') as HTMLElement).click();
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'input', kind: 'send', text: '排队下一轮' }),
    );
  });
});

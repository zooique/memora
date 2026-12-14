/**
 * 显式补充按钮 webview 侧契约（INPUT-DUAL-TRACK-1 分期 3 · 方案 §9.3）
 *
 * 锁三件事：
 *   ① 显隐只读宿主下发的 canSupplement（A3/A5/A7 判据不复制到 webview），且需输入框有字；
 *   ② 点击发 kind:'supplement'，走与 send 相同的上行通道（不新开消息 type）；
 *   ③ 默认发送键仍发 kind:'send'（默认档语义不被补充档改变）。
 *
 * 宿主侧判据单测归 helpers/__tests__/supplementAvailability.test.ts；
 * 路由分流归 __tests__/chatPanelInput.test.ts。
 */
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { dispatch, mountChatView } from './helpers/chatViewTestEnv.js';

function pushAvailability(canSupplement: boolean): void {
  dispatch({
    type: 'turn_update',
    rounds: [],
    state: { phase: 'running' },
    canSupplement,
  });
}

describe('显式补充按钮 · 显隐与上行', () => {
  let postMessage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    postMessage = mountChatView().postMessage;
  });

  it('宿主判据为真 + 输入框有字 → 按钮显', () => {
    pushAvailability(true);
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '补充内容';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect((document.getElementById('supplementBtn') as HTMLElement).hidden).toBe(false);
  });

  it('宿主判据为假（ask / pause / 已收场）→ 按钮隐，webview 不自行判终态', () => {
    pushAvailability(false);
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '补充内容';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect((document.getElementById('supplementBtn') as HTMLElement).hidden).toBe(true);
  });

  it('输入框为空 → 即使宿主判据为真也不显（空输入点了没意义）', () => {
    pushAvailability(true);
    expect((document.getElementById('supplementBtn') as HTMLElement).hidden).toBe(true);
  });

  it('点击 → 发 input/kind:supplement（保留引用与技能等随行载荷的同一上行路径）', () => {
    pushAvailability(true);
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '写进当前轮';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    (document.getElementById('supplementBtn') as HTMLElement).click();
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'input', kind: 'supplement', text: '写进当前轮' }),
    );
  });

  it('默认发送键仍发 kind:send（两档分家，不因新增按钮改默认语义）', () => {
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '排队下一轮';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    (document.getElementById('send') as HTMLElement).click();
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'input', kind: 'send', text: '排队下一轮' }),
    );
  });
});

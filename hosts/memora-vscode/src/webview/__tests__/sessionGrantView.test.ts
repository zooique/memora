/**
 * 输入区会话授权视图（S2 · sessionGrantView）测试
 *
 * 断言：入口/ pill / 面板随快照显隐；勾选上行 toggle；pill 一键撤销发 toggle(false)；
 * 已授权但未连接（不在 candidates）仍留在面板并标注；空快照不占位。
 */
// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import type { WebviewToExtensionMessage } from '../../shared/protocol.js';
import { createSessionGrantView } from '../scripts/sessionGrantView.js';

beforeEach(() => {
  document.body.innerHTML =
    '<div id="inputWrap"><div class="composer-row"><div class="composer-status"></div></div></div>';
});

function mount() {
  const posted: WebviewToExtensionMessage[] = [];
  const view = createSessionGrantView({
    vscode: { postMessage: (msg) => posted.push(msg) },
    window,
    root: document,
  });
  return { view, posted };
}

function pushState(granted: string[], candidates: string[], disconnected: string[] = []): void {
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { type: 'session_grant', state: { granted, candidates, disconnected } },
    }),
  );
}

const byId = (id: string) => document.getElementById(id) as HTMLElement;

describe('sessionGrantView', () => {
  it('初始化拉取快照；空快照时入口与 pill 都不占位', () => {
    const { view, posted } = mount();
    expect(posted).toEqual([{ type: 'session_grant', action: 'refresh' }]);
    expect(byId('sessionGrantBtn').hidden).toBe(true);
    expect(byId('sessionGrantPill').hidden).toBe(true);
    expect(byId('sessionGrantPanel').hidden).toBe(true);
    view.dispose();
  });

  it('候选出现显示入口；点开面板列出候选并上行 toggle', () => {
    const { view, posted } = mount();
    pushState([], ['srv-b', 'srv-c']);
    const btn = byId('sessionGrantBtn');
    expect(btn.hidden).toBe(false);
    btn.click();
    expect(byId('sessionGrantPanel').hidden).toBe(false);
    expect(posted.filter((m) => m.type === 'session_grant' && m.action === 'refresh').length).toBe(
      2,
    );
    const box = document.querySelector<HTMLInputElement>('input[data-server="srv-c"]')!;
    expect(box.checked).toBe(false);
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    expect(posted.at(-1)).toEqual({
      type: 'session_grant',
      action: 'toggle',
      server: 'srv-c',
      granted: true,
    });
    view.dispose();
  });

  it('已授权常驻 pill + 一键撤销；未连接授权仍在面板并标注', () => {
    const { view, posted } = mount();
    pushState(['srv-b', 'srv-off'], ['srv-b']);
    const pill = byId('sessionGrantPill');
    expect(pill.hidden).toBe(false);
    expect(pill.textContent).toContain('srv-b');
    expect(pill.textContent).toContain('srv-off');

    byId('sessionGrantBtn').click();
    const offBox = document.querySelector<HTMLInputElement>('input[data-server="srv-off"]')!;
    expect(offBox.checked).toBe(true);
    expect(document.querySelector('.session-grant-row__note')).not.toBeNull();

    byId('sessionGrantRevokeAll').click();
    const toggles = posted.filter(
      (m): m is Extract<WebviewToExtensionMessage, { type: 'session_grant'; action: 'toggle' }> =>
        m.type === 'session_grant' && m.action === 'toggle',
    );
    expect(toggles).toEqual([
      { type: 'session_grant', action: 'toggle', server: 'srv-b', granted: false },
      { type: 'session_grant', action: 'toggle', server: 'srv-off', granted: false },
    ]);
    view.dispose();
  });

  it('清空快照后 pill 隐藏、入口随候选消失', () => {
    const { view } = mount();
    pushState(['srv-b'], ['srv-b']);
    expect(byId('sessionGrantPill').hidden).toBe(false);
    pushState([], []);
    expect(byId('sessionGrantPill').hidden).toBe(true);
    expect(byId('sessionGrantBtn').hidden).toBe(true);
    view.dispose();
  });

  it('仅未连接可拉起项（disconnected）：入口必现，面板列出并标「未连接」，勾选上行 toggle（宿主再弹确认）', () => {
    const { view, posted } = mount();
    pushState([], [], ['srv-off']);
    const btn = byId('sessionGrantBtn');
    expect(btn.hidden).toBe(false);
    btn.click();
    const box = document.querySelector<HTMLInputElement>('input[data-server="srv-off"]')!;
    expect(box).not.toBeNull();
    expect(box.checked).toBe(false);
    expect(document.querySelector('.session-grant-row__note')?.textContent).toBe('Not connected');
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    expect(posted.at(-1)).toEqual({
      type: 'session_grant',
      action: 'toggle',
      server: 'srv-off',
      granted: true,
    });
    view.dispose();
  });
});

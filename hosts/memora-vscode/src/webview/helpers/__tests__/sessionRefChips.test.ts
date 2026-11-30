/**
 * 会话引用 chip 单测（SESSION-REF-1）
 *
 * 钉住两件事：
 *   ① 纯函数判据——sid 尾段、标签回退、按 sessionId 去重（重复挂载不产第二枚 chip）；
 *   ② DOM 产物——chip 带 `data-session-id` + 标签 + ✕，✕ 只回流 onRemove、不改状态。
 *
 * 测试形态：jsdom；不 mock `@vscode/l10n`（无 bundle 时 `t()` 返回源键，断言只认 class /
 * dataset / 源文案）。
 */
// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import type { SessionRef } from '../../../shared/protocol.js';
import {
  appendSessionRef,
  appendSessionRefChips,
  sessionRefChipLabel,
  sessionRefShortId,
} from '../sessionRefChips.js';

describe('sessionRefChips · 纯函数判据', () => {
  it('sid 尾段取最后一个非空分段，无分隔符回退原串', () => {
    expect(sessionRefShortId('2026-11-30-work')).toBe('work');
    expect(sessionRefShortId('a--b')).toBe('b');
    expect(sessionRefShortId('plain')).toBe('plain');
  });

  it('标签 = 标题 · sid 尾段；无标题或标题与尾段同值时只显示尾段', () => {
    expect(sessionRefChipLabel({ sessionId: '2026-11-30-work', title: '修登录' })).toBe(
      '修登录 · work',
    );
    expect(sessionRefChipLabel({ sessionId: '2026-11-30-work' })).toBe('work');
    expect(sessionRefChipLabel({ sessionId: '2026-11-30-work', title: '  ' })).toBe('work');
  });

  it('去重只认 sessionId：重复引用不产生第二枚，且保留首次标题快照', () => {
    const first: SessionRef = { sessionId: '2026-11-30-work', title: '旧标题' };
    const list = appendSessionRef([], first);
    const again = appendSessionRef(list, { sessionId: '2026-11-30-work', title: '新标题' });
    expect(again).toHaveLength(1);
    expect(again[0].title).toBe('旧标题');
    // 不同 sessionId 正常追加
    expect(appendSessionRef(again, { sessionId: '2026-11-30-other' })).toHaveLength(2);
  });
});

describe('sessionRefChips · DOM 产物', () => {
  it('每条引用一枚 chip（标签 + data-session-id + ✕），✕ 回流 onRemove 且不改他人', () => {
    document.body.innerHTML = '<div id="row"></div>';
    const row = document.getElementById('row') as HTMLElement;
    const onRemove = vi.fn();

    appendSessionRefChips(
      row,
      [{ sessionId: '2026-11-30-work', title: '修登录' }, { sessionId: '2026-11-30-other' }],
      { onRemove },
    );

    const chips = [...row.querySelectorAll<HTMLElement>('.session-chip')];
    expect(chips.map((c) => c.dataset.sessionId)).toEqual(['2026-11-30-work', '2026-11-30-other']);
    expect(chips.map((c) => c.querySelector('.skill-chip__name')?.textContent)).toEqual([
      '修登录 · work',
      'other',
    ]);
    // 会话引用无钉住语义：chip 上没有锁（区别于文件引用的 skill-chip__pin）
    expect(row.querySelector('.skill-chip__pin')).toBeNull();

    const remove = chips[0].querySelector<HTMLButtonElement>('.skill-chip__remove');
    expect(remove).not.toBeNull();
    expect(remove?.type).toBe('button');
    remove?.click();
    expect(onRemove).toHaveBeenCalledWith({ sessionId: '2026-11-30-work', title: '修登录' });
  });
});

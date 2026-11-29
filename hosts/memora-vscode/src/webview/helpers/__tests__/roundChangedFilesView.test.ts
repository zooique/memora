// @vitest-environment jsdom
/**
 * 每轮文件改动清单（PC 只读呈现）单测
 *
 * 变异验证锚点：
 *  - 去掉形态判据 → 「宝形态不渲染」转红；
 *  - 去掉幂等清理 → 「重复渲染叠加」转红；
 *  - 默认不折叠 / 点开关不展开 → 「默认折叠、点击展开」转红；
 *  - 点击回调路径错 → 「点击带原路径」转红。
 */
import { describe, expect, it, vi } from 'vitest';
import { ROUND_CHANGED_FILES_CLASS, renderRoundChangedFiles } from '../roundChangedFilesView.js';

/** 造一个助手消息宿主 */
function host(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'msg assistant';
  document.body.appendChild(el);
  return el;
}

/** 取摘要开关（折叠状态的唯一入口） */
function toggleOf(el: HTMLElement): HTMLButtonElement {
  return el.querySelector<HTMLButtonElement>(`.${ROUND_CHANGED_FILES_CLASS}__toggle`)!;
}

describe('renderRoundChangedFiles', () => {
  it('默认折叠：摘要可见、列表隐藏，点摘要展开后可见', () => {
    const el = host();
    renderRoundChangedFiles(document, el, ['src/a.ts', 'docs/b.md'], () => {});
    const toggle = toggleOf(el);
    const list = el.querySelector<HTMLUListElement>(`.${ROUND_CHANGED_FILES_CLASS}__list`)!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(list.hidden).toBe(true);
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(list.hidden).toBe(false);
    // 再点收回
    toggle.click();
    expect(list.hidden).toBe(true);
  });

  it('展开后点击某行 → 回传原路径', () => {
    const el = host();
    const onOpen = vi.fn();
    renderRoundChangedFiles(document, el, ['src/a.ts', 'docs/b.md'], onOpen);
    toggleOf(el).click();
    const items = el.querySelectorAll<HTMLButtonElement>(`.${ROUND_CHANGED_FILES_CLASS}__item`);
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toBe('src/a.ts');
    items[0]!.click();
    expect(onOpen).toHaveBeenCalledWith('src/a.ts');
  });

  it('无改动 / 缺省 → 不留任何 DOM（不产生占位）', () => {
    const el = host();
    renderRoundChangedFiles(document, el, undefined, () => {});
    expect(el.querySelector(`.${ROUND_CHANGED_FILES_CLASS}`)).toBeNull();
  });

  it('幂等：再次渲染先撤旧段，不叠加', () => {
    const el = host();
    renderRoundChangedFiles(document, el, ['a.ts'], () => {});
    renderRoundChangedFiles(document, el, ['b.ts'], () => {});
    expect(el.querySelectorAll(`.${ROUND_CHANGED_FILES_CLASS}`)).toHaveLength(1);
    expect(el.textContent).toContain('b.ts');
    expect(el.textContent).not.toContain('a.ts');
  });

  it('宝（assistant）形态不渲染', () => {
    const el = host();
    document.body.dataset.form = 'assistant';
    try {
      renderRoundChangedFiles(document, el, ['a.ts'], () => {});
      expect(el.querySelector(`.${ROUND_CHANGED_FILES_CLASS}`)).toBeNull();
    } finally {
      delete document.body.dataset.form;
    }
  });
});

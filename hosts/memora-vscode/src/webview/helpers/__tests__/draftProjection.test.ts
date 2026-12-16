/**
 * draftProjection 单测 —— 钉住「草稿键在不在」这一条判据
 *
 * 四条：全空省略 / 存量裸字符串按 rev 0 但文本非空仍下发 / rev>0 即使空文本也下发（清空过）/
 * 读取路径不写存储（该 helper 只有 `readEntry` 一个调用）。
 */
import { describe, it, expect } from 'vitest';
import { draftProjectionOf } from '../draftProjection.js';
import type { ComposerDrafts } from '../composerDrafts.js';

/** 只有 `readEntry` 的替身：本 helper 只允许读这一口 */
function draftsReturning(text: string, revision: number): ComposerDrafts {
  return { readEntry: () => ({ text, revision }) } as unknown as ComposerDrafts;
}

describe('draftProjectionOf — 草稿键的存在判据', () => {
  it('rev 0 + 空文本 → 空对象（整键省略 = 没有草稿）', () => {
    expect(draftProjectionOf(draftsReturning('', 0), 's1')).toEqual({});
  });

  it('rev 0 + 有文本（存量裸字符串）→ 下发 {text, revision:0}', () => {
    expect(draftProjectionOf(draftsReturning('未发送', 0), 's1')).toEqual({
      draft: { text: '未发送', revision: 0 },
    });
  });

  it('rev > 0 + 空文本（清空过一次）→ 仍下发（空文本合法，版本要能表达）', () => {
    expect(draftProjectionOf(draftsReturning('', 4), 's1')).toEqual({
      draft: { text: '', revision: 4 },
    });
  });

  it('文本原样透传：不 trim、不截断（截断只在写入面）', () => {
    expect(draftProjectionOf(draftsReturning('  半句  ', 2), 's1')).toEqual({
      draft: { text: '  半句  ', revision: 2 },
    });
  });
});

/**
 * 未发送输入草稿存取的用例（`helpers/composerDrafts.ts`）
 *
 * 锁三件事：按会话归属、空文本不留垃圾键、越界与会话删除都收口在同一个模块。
 * 这里不碰面板——「恢复不置在打字」由 chatView / 面板用例各锁一半。
 */
import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import {
  MAX_INPUT_CHARS,
  UI_COMPOSER_DRAFTS_KEY,
  UI_DRAFT_PAGE_KEY,
} from '../../shared/constants.js';
import {
  createComposerDrafts,
  DRAFT_PAGE_OWNER,
  persistDraftPageMark,
} from '../helpers/composerDrafts.js';

/** 用 Map 模拟工作区级持久层（`get` 同步、`update` 立即生效，便于断言落盘形状） */
function makeState(initial?: Record<string, string>): {
  state: vscode.Memento;
  raw: Map<string, unknown>;
} {
  const raw = new Map<string, unknown>();
  if (initial) raw.set(UI_COMPOSER_DRAFTS_KEY, initial);
  const state = {
    get: (key: string) => raw.get(key),
    update: async (key: string, value: unknown) => {
      if (value === undefined) raw.delete(key);
      else raw.set(key, value);
    },
  } as never;
  return { state, raw };
}

describe('composerDrafts — 按会话归属', () => {
  it('写入 / 读取互不串会话；清空写墓碑（版本递增、键保留），会话删除才移除键', () => {
    const { state, raw } = makeState();
    const drafts = createComposerDrafts(() => state);

    drafts.accept('session-a', 'A 的草稿');
    drafts.accept('session-b', 'B 的草稿');
    expect(drafts.read('session-a')).toBe('A 的草稿');
    expect(drafts.read('session-b')).toBe('B 的草稿');
    expect(drafts.read('session-c')).toBe('');

    // 清空一个 → 该条置空且版本 +1，另一条不受影响（归属边界）
    drafts.accept('session-a', '   ');
    expect(drafts.read('session-a')).toBe('');
    expect(drafts.read('session-b')).toBe('B 的草稿');
    expect(raw.get(UI_COMPOSER_DRAFTS_KEY)).toEqual({
      'session-a': { text: '', revision: 2 },
      'session-b': { text: 'B 的草稿', revision: 1 },
    });

    // 两条都清空 ⇒ 仍是墓碑表，不整键移除（表空了才有「删键」这一步，由 forget 触发）
    drafts.accept('session-b', '');
    expect(raw.get(UI_COMPOSER_DRAFTS_KEY)).toEqual({
      'session-a': { text: '', revision: 2 },
      'session-b': { text: '', revision: 2 },
    });
    drafts.forget('session-a');
    drafts.forget('session-b');
    expect(raw.get(UI_COMPOSER_DRAFTS_KEY)).toBeUndefined();
  });

  it('空白草稿页用固定标记落盘：不借用 sessionId，读取 / 清理走同一映射', () => {
    const { state, raw } = makeState();
    const drafts = createComposerDrafts(() => state);

    expect(drafts.accept('', '还没点发送的新会话草稿')).toBe(true);
    // 键是固定标记：不是空串，也不是任何会话 id（借用 id 才会让重启后的旧字落到别人身上）
    // 值的形状 = `{ text, revision }`（首次写入即 1，不再是裸字符串）
    expect(raw.get(UI_COMPOSER_DRAFTS_KEY)).toEqual({
      [DRAFT_PAGE_OWNER]: { text: '还没点发送的新会话草稿', revision: 1 },
    });
    expect(drafts.read('')).toBe('还没点发送的新会话草稿');
    // 任何真会话都读不到它（「不许抢戏」的存储层保证）
    expect(drafts.read('session-a')).toBe('');

    // restore 的 sessionId 仍是「页归属」（''），webview 原样回传后再由本模块映射
    expect(drafts.restore('')).toEqual({
      type: 'composer_draft_restore',
      sessionId: '',
      text: '还没点发送的新会话草稿',
    });

    // 清空 / 离开空白页都走墓碑：键保留、文本清空、版本递增（旧客户端 base=0 写不回来）
    drafts.clear('');
    expect(drafts.read('')).toBe('');
    expect(raw.get(UI_COMPOSER_DRAFTS_KEY)).toEqual({
      [DRAFT_PAGE_OWNER]: { text: '', revision: 2 },
    });
  });

  it('超长文本按输入框上限截断（不让一次粘贴撑大工作区存储）', () => {
    const { state } = makeState();
    const drafts = createComposerDrafts(() => state);
    drafts.accept('session-a', 'x'.repeat(MAX_INPUT_CHARS + 50));
    expect(drafts.read('session-a')).toHaveLength(MAX_INPUT_CHARS);
  });

  it('clear / forget / restore：发送即置空、删会话才清键、restore 只造消息不落盘', () => {
    const { state, raw } = makeState({ 'session-a': '草稿' });
    const drafts = createComposerDrafts(() => state);

    expect(drafts.restore('session-a')).toEqual({
      type: 'composer_draft_restore',
      sessionId: 'session-a',
      text: '草稿',
    });

    drafts.clear('session-a');
    expect(drafts.read('session-a')).toBe('');
    expect(drafts.readEntry('session-a')).toEqual({ text: '', revision: 1 });
    expect(raw.get(UI_COMPOSER_DRAFTS_KEY)).toEqual({
      'session-a': { text: '', revision: 1 },
    });

    // forget = 会话永久删除，这里才真正移除键（便于在调用点读出意图）
    drafts.accept('session-b', '要删的会话的草稿');
    drafts.forget('session-b');
    expect(drafts.read('session-b')).toBe('');
    expect(raw.get(UI_COMPOSER_DRAFTS_KEY)).toEqual({
      'session-a': { text: '', revision: 1 },
    });
  });

  it('未注入持久层：全程空操作（单测 / 嵌入宿主与改造前一致）', () => {
    const drafts = createComposerDrafts(() => undefined);
    expect(drafts.accept('session-a', '草稿')).toBe(true);
    expect(drafts.read('session-a')).toBe('');
    expect(() => drafts.clear('session-a')).not.toThrow();
    // 无持久层 ⇒ 版本恒 0，故 base=0 的远端写入按「成功」处理（写入本身仍是空操作）
    expect(drafts.acceptAt('session-a', '草稿', 0)).toBe('ok');
  });
});

describe('composerDrafts — revision（远端单写的并发凭证）', () => {
  it('初始 0；内容变化 +1，内容不变既不写也不递增（防抖上报不得顶高版本）', () => {
    const { state, raw } = makeState();
    const drafts = createComposerDrafts(() => state);

    expect(drafts.readEntry('s1')).toEqual({ text: '', revision: 0 });
    drafts.accept('s1', '第一版');
    expect(drafts.readEntry('s1')).toEqual({ text: '第一版', revision: 1 });

    // 同一段文本重复上报（webview 250ms 防抖同值）⇒ 不写盘、不递增
    drafts.accept('s1', '第一版');
    expect(drafts.readEntry('s1')).toEqual({ text: '第一版', revision: 1 });
    expect(raw.get(UI_COMPOSER_DRAFTS_KEY)).toEqual({ s1: { text: '第一版', revision: 1 } });

    drafts.accept('s1', '第一版加字');
    expect(drafts.readEntry('s1').revision).toBe(2);

    // 空文本写墓碑 ⇒ revision 继续递增（清空不得把版本归零，否则旧客户端 base=0 能写回旧稿）
    drafts.accept('s1', '');
    expect(drafts.readEntry('s1')).toEqual({ text: '', revision: 3 });
  });

  it('acceptAt 冲突：版本不符时不落盘，旧文本一字不动（判据①）', () => {
    const { state } = makeState();
    const drafts = createComposerDrafts(() => state);
    drafts.accept('s1', 'PC 打的字');
    drafts.accept('s1', 'PC 又打的字'); // revision = 2

    // 手机拿着过期的 baseRevision=1 来写 ⇒ 拒绝，PC 文本与版本都不变
    expect(drafts.acceptAt('s1', '手机打的字', 1)).toBe('conflict');
    expect(drafts.readEntry('s1')).toEqual({ text: 'PC 又打的字', revision: 2 });
  });

  it('acceptAt 无冲突：一次写成功且 +1（判据②）', () => {
    const { state } = makeState();
    const drafts = createComposerDrafts(() => state);
    drafts.accept('s1', 'PC 打的字'); // revision = 1

    expect(drafts.acceptAt('s1', '手机接上的字', 1)).toBe('ok');
    expect(drafts.readEntry('s1')).toEqual({ text: '手机接上的字', revision: 2 });

    // 手机立刻再写一次（拿新版本）⇒ 继续成功，不需要重拉
    expect(drafts.acceptAt('s1', '手机再改', 2)).toBe('ok');
    expect(drafts.readEntry('s1').revision).toBe(3);

    // 空稿也走同一口径：base 相符 ⇒ 清空并 +1（不归零）
    expect(drafts.acceptAt('s1', '', 3)).toBe('ok');
    expect(drafts.readEntry('s1')).toEqual({ text: '', revision: 4 });

    // 关键回归：清空后旧客户端拿 base=0 写回旧稿 ⇒ 必须冲突（这就是本轮要堵的那条）
    expect(drafts.acceptAt('s1', '清空前的旧稿', 0)).toBe('conflict');
    expect(drafts.readEntry('s1')).toEqual({ text: '', revision: 4 });
  });

  it('存量裸字符串按 revision 0 解读，且读取不触发落盘升级（不迁移）', () => {
    const { state, raw } = makeState({ s1: '老数据草稿' });
    const drafts = createComposerDrafts(() => state);

    expect(drafts.readEntry('s1')).toEqual({ text: '老数据草稿', revision: 0 });
    // 读一次没有任何写盘：存量数据形状原样（否则激活期就会写盘，违反恢复链只读纪律）
    expect(raw.get(UI_COMPOSER_DRAFTS_KEY)).toEqual({ s1: '老数据草稿' });

    // 手机以 base=0 写入 ⇒ 成功，此时才升级成对象形状
    expect(drafts.acceptAt('s1', '手机接管', 0)).toBe('ok');
    expect(raw.get(UI_COMPOSER_DRAFTS_KEY)).toEqual({
      s1: { text: '手机接管', revision: 1 },
    });
  });
});

describe('persistDraftPageMark — 空白页标记同值不落盘', () => {
  it('值没翻转不调 update；进入写 true，离开删键（启动恢复不产生重复写）', () => {
    const raw = new Map<string, unknown>();
    /** update 次数：同值不写是本函数唯一新增的语义，用次数锁住 */
    let writes = 0;
    const state = {
      get: (key: string) => raw.get(key),
      update: async (key: string, value: unknown) => {
        writes += 1;
        if (value === undefined) raw.delete(key);
        else raw.set(key, value);
      },
    } as never;

    // 启动恢复路径：标记已是 true 时再经 enter 写一次，不得重复落盘
    raw.set(UI_DRAFT_PAGE_KEY, true);
    persistDraftPageMark(state, true);
    expect(writes).toBe(0);

    // 真正离开 / 进入才写：false = 删键，不写 false
    persistDraftPageMark(state, false);
    expect(writes).toBe(1);
    expect(raw.get(UI_DRAFT_PAGE_KEY)).toBeUndefined();
    persistDraftPageMark(state, true);
    expect(writes).toBe(2);
    expect(raw.get(UI_DRAFT_PAGE_KEY)).toBe(true);
  });

  it('未注入持久层：静默跳过（不抛错）', () => {
    expect(() => persistDraftPageMark(undefined, true)).not.toThrow();
  });
});

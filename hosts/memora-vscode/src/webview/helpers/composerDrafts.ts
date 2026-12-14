/**
 * 未发送输入草稿的存取（唯一入口）
 *
 * 归属按会话：`Record<sessionId | DRAFT_PAGE_OWNER, string>`。空白草稿页（「＋」后还没有
 * 会话 id）用固定标记 `DRAFT_PAGE_OWNER` 作键——**不借用任何 sessionId**，也不新增第二种
 * 存储：仍然是「一张表 + 一个 Memento 键」。
 * 存储只落 `workspaceState`（工作区级，与形态/座位同一个 Memento），不写 `.memora`。
 *
 * 四条纪律：
 * - **空文本删键**：不留 `''` 垃圾，避免键数随会话增长；
 * - **会话删除即 `forget`**：调用点 = 面板删会话成功路径；
 * - **空白页的键在页面变成真会话那一刻清掉**（面板发送分支）：文本已发出，迁移只会让
 *   重启后的旧字复现到那条真会话上；
 * - **它不是 `composer_state`**：那个是「输入框有没有字」的翻转信号（只服务落定汇报不打断
 *   打字），文本搬运一律走 `composer_draft`（W→E）/ `composer_draft_restore`（E→W）。
 *
 * 为什么外置：`chatPanel.ts` 贴 max-lines 基线，面板只留字段与几处单行调用。
 */
import type * as vscode from 'vscode';
import {
  MAX_INPUT_CHARS,
  UI_COMPOSER_DRAFTS_KEY,
  UI_DRAFT_PAGE_KEY,
} from '../../shared/constants.js';

/**
 * 空白草稿页的固定归属标记（**不是 sessionId**）
 *
 * 空白页没有身份，但它的草稿同样要能落盘与回填。取一个真实会话 id 不会出现的字面量
 * （id 形态见 `newSessionId`：`日期-s<base36>`，不含双下划线包裹）。
 */
export const DRAFT_PAGE_OWNER = '__draft-page__';

/**
 * 页归属 → 落盘键
 *
 * @param owner 页归属（`''` = 空白草稿页；其余 = 会话 id）
 * @returns 存储键（真会话原样作键，保证存量数据不需要迁移）
 */
function storageKeyOf(owner: string): string {
  return owner === '' ? DRAFT_PAGE_OWNER : owner;
}

/**
 * 写「当前是否停在空白草稿页」标记（幂等：值没翻转就不落盘）
 *
 * 为什么需要幂等：启动恢复会经 `DraftSessionController.enter()` 再写一次同一个 true
 * （构造期落回空白页），而 `Memento.update` 没有同值去重——不在入口挡一次，激活期就会
 * 产生一次无意义的 `workspaceState` 写，违反恢复链只读纪律（判据真源 =
 * `restore-side-effect-free-rules.md`：不写盘 / 不删键 / 不改当前页面）。
 *
 * 写点仍是 `enter` / `exit` 两处（面板转调本函数）；本函数只负责同值不写 + false 删键。
 *
 * @param state 工作区级持久层（未注入 ⇒ 不记，行为同改造前）
 * @param on true = 停在空白页；false = 已离开（删键，不写 false）
 */
export function persistDraftPageMark(state: vscode.Memento | undefined, on: boolean): void {
  const next = on ? true : undefined;
  if (state?.get<boolean>(UI_DRAFT_PAGE_KEY) === next) return;
  void state?.update(UI_DRAFT_PAGE_KEY, next);
}

/** 草稿存取外露面 */
export interface ComposerDrafts {
  /** 读某会话（'' = 空白草稿页）的未发送文本；没有则空串 */
  read(sessionId: string): string;
  /**
   * 接收 webview 上报的文本并落盘
   *
   * @returns 文本是否非空（调用方按需使用；面板刻意**不**用它改 `_composerHasText`——
   *          「有没有字」的翻转只认 `composer_state`，见模块头第三条纪律）
   */
  accept(sessionId: string, text: string): boolean;
  /** 发送成功：立即删键（不延迟，避免重启把已发出的文本又放回输入框） */
  clear(sessionId: string): void;
  /**
   * 追加文本（A6-d / A9 边界的落笔处）
   *
   * 语义：已有草稿 ⇒ 换行追加（**不覆盖**用户已存的字）；空 ⇒ 直接写入。合并规则与
   * webview `restoreQueuedText` 同形（`旧 + '\n' + 新`），长度上限仍走 `accept` 单点。
   * 用途只有两类「没有输入框可回填」的时刻：宿主停用前的排队文本、无视图会话被停止。
   */
  append(sessionId: string, text: string): void;
  /** 会话永久删除：清掉它的草稿 */
  forget(sessionId: string): void;
  /**
   * 构造「填回输入框」的下行消息
   *
   * 放在这里只为让面板保持一行（`chatPanel.ts` 贴 max-lines 基线）；文本仍只有本模块一个来源。
   * `sessionId` 随消息下发：webview 记下归属并在 `composer_draft` 里原样回传（见 protocol）。
   */
  restore(sessionId: string): { type: 'composer_draft_restore'; sessionId: string; text: string };
}

/**
 * 构造草稿存取
 *
 * @param getState 工作区级持久层（未注入 ⇒ 全程空操作，单测 / 嵌入宿主行为与改造前一致）
 */
export function createComposerDrafts(getState: () => vscode.Memento | undefined): ComposerDrafts {
  /** 读整张表（脏数据一律当空表，不猜单条） */
  function readAll(): Record<string, string> {
    const raw = getState()?.get<unknown>(UI_COMPOSER_DRAFTS_KEY);
    return raw && typeof raw === 'object' ? (raw as Record<string, string>) : {};
  }

  /** 写整张表（唯一写口：`workspaceState.update` 是全量覆盖，表本身很小；空表整键移除） */
  function writeAll(all: Record<string, string>): void {
    const empty = Object.keys(all).length === 0;
    void getState()?.update(UI_COMPOSER_DRAFTS_KEY, empty ? undefined : all);
  }

  return {
    read(sessionId) {
      const text = readAll()[storageKeyOf(sessionId)];
      return typeof text === 'string' ? text : '';
    },
    accept(sessionId, text) {
      const key = storageKeyOf(sessionId);
      // 与输入框长度上限同源：超长文本不落盘（否则一次粘贴会把工作区存储撑大）
      const capped = text.slice(0, MAX_INPUT_CHARS);
      const all = readAll();
      if (capped.trim().length === 0) {
        if (!(key in all)) return false;
        delete all[key];
      } else {
        // 内容没变就不写：防抖 250ms 内重复上报同一文本时不产生无意义的持久化写
        if (all[key] === capped) return true;
        all[key] = capped;
      }
      writeAll(all);
      return capped.trim().length > 0;
    },
    clear(sessionId) {
      const key = storageKeyOf(sessionId);
      const all = readAll();
      if (!(key in all)) return;
      delete all[key];
      writeAll(all);
    },
    append(sessionId, text) {
      const incoming = text.trim();
      if (!incoming) return;
      const existing = this.read(sessionId);
      const merged = existing ? `${existing}\n${incoming}` : incoming;
      // 合并后超长时 `accept` 会截尾（丢掉追加段）。此处显式留痕——静默截断就是本轮要消灭的
      // 「文本无声消失」，宁可日志可见也不让它变成第二处静默失败。
      if (merged.length > MAX_INPUT_CHARS) {
        console.warn('Memora 草稿追加超长被截断（排队文本可能不完整）', sessionId);
      }
      this.accept(sessionId, merged);
    },
    forget(sessionId) {
      this.clear(sessionId);
    },
    restore(sessionId) {
      return { type: 'composer_draft_restore', sessionId, text: this.read(sessionId) };
    },
  };
}

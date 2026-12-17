/**
 * 未发送输入草稿的存取（唯一入口）
 *
 * 归属按会话：`Record<sessionId | DRAFT_PAGE_OWNER, ComposerDraftEntry>`。空白草稿页（「＋」后
 * 还没有会话 id）用固定标记 `DRAFT_PAGE_OWNER` 作键——**不借用任何 sessionId**，也不新增第二种
 * 存储：仍然是「一张表 + 一个 Memento 键」。
 * 存储只落 `workspaceState`（工作区级，与形态/座位同一个 Memento），不写 `.memora`。
 *
 * 四条纪律：
 * - **空文本写墓碑，不删键**（`{ text: '', revision: prev + 1 }`）：清空必须保住「单调递增」
 *   的版本基线——否则 revision 归零、旧客户端拿 `base=0` 就能把用户已清空的旧稿写回来
 *   （2026-12-17 改；此前是删键，与本段自己的单调承诺自相矛盾）。键只在**会话永久删除**
 *   （`forget`）时移除，条数上界 = 会话数；
 * - **会话删除即 `forget`**：调用点 = 面板删会话成功路径；
 * - **空白页的键在页面变成真会话那一刻清掉**（面板发送分支）：文本已发出，迁移只会让
 *   重启后的旧字复现到那条真会话上；
 * - **它不是 `composer_state`**：那个是「输入框有没有字」的翻转信号（只服务落定汇报不打断
 *   打字），文本搬运一律走 `composer_draft`（W→E）/ `composer_draft_restore`（E→W）。
 *
 * ## revision（远端单写的并发凭证 · 2026-12-16 加）
 *
 * 本模块原先只有文本，没有版本。放开「手机也能写草稿」后，两台设备同时打字会静默互相覆盖，
 * 用户看到的是「我刚打的字被对方的旧稿顶掉了」——这是文本无声消失的第二种形态。故每个会话
 * 的草稿带一个**单调递增**的 `revision`，远端写入必须带 `baseRevision`：
 *
 * - 相等 ⇒ 写入生效、`revision + 1`；
 * - 不等 ⇒ **拒绝**（`'conflict'`），落盘一字不动，由调用方回固定码 `draft_conflict`。
 *
 * 判据三条（设计稿 `设计-远程排队读面与草稿同步-20261216` §3 S2）：
 * ① 冲突时旧文本不丢；② 无冲突时一次写成功；③ `revision` 只在内容**真正变化**时递增。
 *
 * 第 ③ 条的口径比设计稿原文（「只在 `accept` 递增」）更严，理由：webview 每 250ms 防抖上报
 * 同一段文本，若「调一次就 +1」，挂机打字十分钟能把 `revision` 顶到几千，而内容一字未变；
 * 一旦递增在「无变化」上发生，手机侧拿到的 `baseRevision` 会毫无预警地过期，
 * 每次都得先重拉一次快照才能写——把幂等上报变成了并发冲突源。故递增点只在文本变化那一支。
 *
 * **不迁移存量**：老数据值是裸 `string`（无 revision 概念），读取时按 `revision: 0` 解释、
 * 首次写入才升级成对象。不为一次性迁移写盘（激活期写盘会违反恢复链只读纪律）。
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

/** 单条草稿（落盘形态；`revision` 单调递增，内容变化才 +1） */
export interface ComposerDraftEntry {
  /** 未发送文本（长度已按 `MAX_INPUT_CHARS` 截过） */
  readonly text: string;
  /** 版本号；0 = 从未被写入过（含存量裸字符串） */
  readonly revision: number;
}

/** 远端写入结果：成功（或内容无变化）/ 版本不符 */
export type DraftWriteOutcome = 'ok' | 'conflict';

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
 * 落盘值 → 草稿条目（**唯一归一化点**）
 *
 * 三种输入：新对象（正常）、裸字符串（存量老数据 ⇒ revision 0）、脏数据（一律当空稿，
 * 不猜半条）。归一只读、不写盘，故存量永远不会被自动升级。
 */
function entryOf(raw: unknown): ComposerDraftEntry {
  if (typeof raw === 'string') return { text: raw, revision: 0 };
  if (raw !== null && typeof raw === 'object') {
    const fields = raw as { text?: unknown; revision?: unknown };
    if (typeof fields.text === 'string') {
      const rev = fields.revision;
      const revision = typeof rev === 'number' && Number.isInteger(rev) && rev >= 0 ? rev : 0;
      return { text: fields.text, revision };
    }
  }
  return { text: '', revision: 0 };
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
  /** 读某会话的草稿条目（文本 + 版本）；远端读面与本地回填都用它 */
  readEntry(sessionId: string): ComposerDraftEntry;
  /**
   * 接收 webview 上报的文本并落盘
   *
   * 版本语义：内容变化才 `revision + 1`；内容与当前一致则**不写也不递增**（幂等上报）。
   *
   * @returns 文本是否非空（调用方按需使用；面板刻意**不**用它改 `_composerHasText`——
   *          「有没有字」的翻转只认 `composer_state`，见模块头第三条纪律）
   */
  accept(sessionId: string, text: string): boolean;
  /**
   * 远端写入（带版本凭证）
   *
   * `baseRevision` 与当前不符 ⇒ 返回 `'conflict'` 且**不落盘**（旧文本一字不动）。
   * 相符 ⇒ 走与本地同一写口 `accept`（同一截断 / 同一墓碑 / 同一递增判据，不另建第二条写链）。
   */
  acceptAt(sessionId: string, text: string, baseRevision: number): DraftWriteOutcome;
  /** 发送成功：置空并递增版本（墓碑）；不删键，避免版本归零后被旧客户端写回旧稿 */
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
  function readAll(): Record<string, unknown> {
    const raw = getState()?.get<unknown>(UI_COMPOSER_DRAFTS_KEY);
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  }

  /** 写整张表（唯一写口：`workspaceState.update` 是全量覆盖，表本身很小；空表整键移除） */
  function writeAll(all: Record<string, unknown>): void {
    const empty = Object.keys(all).length === 0;
    void getState()?.update(UI_COMPOSER_DRAFTS_KEY, empty ? undefined : all);
  }

  return {
    read(sessionId) {
      return this.readEntry(sessionId).text;
    },
    readEntry(sessionId) {
      return entryOf(readAll()[storageKeyOf(sessionId)]);
    },
    accept(sessionId, text) {
      const key = storageKeyOf(sessionId);
      // 与输入框长度上限同源：超长文本不落盘（否则一次粘贴会把工作区存储撑大）
      const capped = text.slice(0, MAX_INPUT_CHARS);
      const all = readAll();
      const prev = entryOf(all[key]);
      if (capped.trim().length === 0) {
        // 墓碑：保住 revision 单调，内容置空。已经空着且版本也在 ⇒ 不写（幂等上报）
        if (!(key in all) || (prev.text === '' && prev.revision > 0)) return false;
        all[key] = { text: '', revision: prev.revision + 1 };
        writeAll(all);
        return false;
      }
      // 内容没变就不写：防抖 250ms 内重复上报同一文本时不产生无意义的持久化写，
      // 也不递增 revision（否则手机侧 baseRevision 会无预警过期，见模块头第 ③ 条）
      if (prev.text === capped) return true;
      all[key] = { text: capped, revision: prev.revision + 1 };
      writeAll(all);
      return true;
    },
    acceptAt(sessionId, text, baseRevision) {
      const prev = this.readEntry(sessionId);
      // 版本不符 ⇒ 拒绝，且**不写入**（「旧文本不丢」是判据①，不是尽力而为）
      if (baseRevision !== prev.revision) return 'conflict';
      this.accept(sessionId, text);
      return 'ok';
    },
    clear(sessionId) {
      // 发送成功的清空同样落墓碑：不回退版本（理由见模块头第①条纪律）
      this.accept(sessionId, '');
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
      // 会话永久删除：这里才真正移除键（墓碑只保版本，不留已删会话的痕迹）
      const key = storageKeyOf(sessionId);
      const all = readAll();
      if (!(key in all)) return;
      delete all[key];
      writeAll(all);
    },
    restore(sessionId) {
      return { type: 'composer_draft_restore', sessionId, text: this.read(sessionId) };
    },
  };
}

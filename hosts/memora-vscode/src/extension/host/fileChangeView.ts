/**
 * 文件改动可视化（extension 侧 · VS Code 渲染与动作层）
 *
 * 设计依据：docs/方案-文件改动diff可视化-20260926.md（host-only，零内核改动）。
 *
 * **呈现形态 = 内联（in-place），不强制弹出 diff 窗口**（对齐 Trae / Qoder 的交互）：
 *   ① 打开真实文件进工作区（改动已生效）；
 *   ② 改动行**块级高亮**（绿底 + 左侧竖条）；
 *   ③ hunk 首行**悬停看完整旧内容**（Markdown）——旧内容仅内存展示，文件中已不存在，全程不落盘。
 *      ⚠️ 行尾**不挂**常驻预览（与 hover 重复且是视觉噪音）；「并排看新旧」由「查看对比」承担。
 *   ④ **块级按钮**：每个改动块**末尾**一组「接受此处 / 拒绝此处」CodeLens，跟着改动走
 *      —— 改在哪一行，按钮就在哪一行旁边。⚠️ 不得挂在 hunk **首行**
 *      ——按钮会贴在**上一个 hunk 末尾**之下，被误读成「回退上一段」。
 *      挂在 `endLine + 1`：CodeLens 渲染在所在行**上方** ⇒ 视觉上紧跟该块**之后**，归属明确。
 *   ⑤ **文件级按钮**（确认本文件 / 回退本文件）放**编辑器标题栏**（`editor/title` 的
 *      `navigation` 组 = 标签栏右侧图标按钮），**不在文件正文里**——正文按钮给用户「嵌在
 *      文件里的感觉」。VS Code 扩展 API **没有**「编辑器内悬浮操作条」（Trae / Qoder 那条提示条是 fork 内核级 UI，扩展层拿不到），标题栏是扩展能拿到的最接近形态。
 *
 * 三层粒度（对位 Qoder / Trae）：跨文件（对话区常驻条 / 状态栏 / 命令面板）→ 单文件（标题栏）
 * → 单处（块级 CodeLens）。**不要在文件里摆跨文件按钮**：粒度混淆（§11.3 已判过一次真伤）。
 * 「改动对照」= `vscode.diff`（左 = 旧内容虚拟文档，右 = 真实文件），即 git 同款的**左右分栏**；
 * 自渲染的「上下统一视图」已被否决（不如 git 同款直观）⇒ **勿改回**。布局由用户全局设置
 * `diffEditor.renderSideBySide` 决定，扩展**不去改它**（改布局只能动用户设置或盲调切换型命令，
 * 两者都属侵入用户环境）。
 *
 * 关键边界：
 *   - 旧内容经 `TextDocumentContentProvider` 以**虚拟文档**交给 `vscode.diff`，**全程零落盘**
 *     （隐私：旧密钥不进磁盘、不进 git；无清理负担）。
 *   - 「回退本文件改动」= 写回 beforeContent：**必须先经 `assertPathAllowed`**（与内核 SecurityGuard 同源），
 *     再走宿主原子写 `atomicWriteFileSync`；**不是**内核 `write_file` 处理器（该入口不存在）。
 *     因恢复是宿主直写、不产生 tool_start/tool_result → **无需 re-entrancy guard**（无自追踪回路）。
 *
 * ⚠️ 装饰/动作**不得静默吞异常**——异常必须写日志，否则「文件打开了但看不到高亮」无诊断线索。
 * 装饰色用**字面高对比色**（不依赖主题色，明暗主题都可见）；设完装饰还必须 `revealRange`
 * 把视口移过去，否则改动行不在视野内＝用户「看不出改了哪里」。
 *
 * @module fileChangeView
 */

import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import * as vscode from 'vscode';
// MAX_DIFF_CONTENT_LENGTH：对比预览上限的**单一真源**（内核 pathGuard 导出）。
// ⚠️ 两侧**超限行为不同**：内核 = 截断后追加「已截断」标记照常展示；宿主 = 跳过对比只提示——
// 只统一**数值**，不统一行为；不得据「同一常量」推论行为等价。
import { MAX_DIFF_CONTENT_LENGTH } from '@zooique/memora';
import { atomicWriteFileSync } from './atomicWriteSync.js';
// 模态确认框唯一入口（禁自开 showWarningMessage + modal: true，见 scripts/verify-modal-cancel.mjs 严闸）
import { confirmModal } from './ui/confirmModal.js';
import { applyHunkReverts, hunkKey, type DiffHunk } from './fileChangeDiff.js';
import { FileChangeRenderer, safeLineRange, type HunkSnapshot } from './fileChangeRenderer.js';
import {
  FileChangeTracker,
  type ExternalFileChange,
  type FileChangeRecord,
  type FileChangeSink,
  type ToolResultLike,
  type ToolStartLike,
} from './fileChangeTracker.js';

/** 虚拟文档 scheme（旧内容载体，不落盘） */
const VIRTUAL_SCHEME = 'memora-diff';

/** 状态栏入口命令 id（与 package.json#contributes.commands 一致） */
export const REVIEW_FILE_CHANGES_COMMAND = 'memora.reviewFileChanges';
/** 「全部确认」命令 id（面板/快捷方式入口） */
export const CONFIRM_ALL_FILE_CHANGES_COMMAND = 'memora.confirmAllFileChanges';
/**
 * 「全部回退」命令 id（对话区常驻条 / 命令面板入口）
 *
 * 安全等级与「全部确认」**不同级**：确认是纯内存清理（不写盘），而回退**会写盘且不可撤销**
 * ⇒ 实现内必带**模态二次确认**（见 `revertAll`），不得删；命令面板入口之所以也安全，正因
 * 无参数调用时它自身会弹模态确认、无记录时零动作。
 */
export const REVERT_ALL_FILE_CHANGES_COMMAND = 'memora.revertAllFileChanges';

/**
 * 文件级命令 id（宿主入口 = **编辑器标题栏**，故**必须**进 package.json#contributes.commands）
 *
 * 这两颗按钮放**编辑器标题栏**（`editor/title`）而非文件正文 CodeLens：正文里的按钮给用户
 * 「嵌在文件里的感觉」。代价是必须贡献声明（菜单依赖声明才渲染），从而**必须能承受
 * 无参调用**（命令面板 / 键绑定触发时没有 Uri）⇒ 无参时回落到**当前活动编辑器**的文件，
 * 取不到就留痕返回，不静默吞。
 */
export const CONFIRM_FILE_COMMAND = 'memora.fileChange.confirmFile';
export const RESTORE_FILE_COMMAND = 'memora.fileChange.restoreFile';

/**
 * 标题栏按钮的显隐上下文键（由 `setContext` 维护，`when` 子句消费）
 *
 * 为何需要它：标题栏菜单是**全局**的，不加 `when` 会在**每个**文件上都挂两颗按钮。
 * 键的语义 = 「当前活动编辑器这个文件有未确认改动」。
 */
export const PENDING_CONTEXT_KEY = 'memora.fileChangePending';

/**
 * 「打开改动对比」的用户可见措辞（**单一真源**）
 *
 * 多入口（状态栏 QuickPick 动作项 / 悬停提示）**必须同一措辞**——曾出现「打开对比」与
 * 「查看对比」并存，同一动作两个名字 = 口径带伤。故抽成单点函数，禁各自写字面量。
 * ⚠️ 原第三处入口「改动通知的按钮」已删除（2026-10-22 收敛到面板内按钮 + 状态栏）。
 * 文案口径：本文件用户可见文案一律经 `vscode.l10n.t()`（CodeLens 标题 / QuickPick 标题占位 /
 * 状态栏 / diff 标签），英文界面不得冒中文裸串。
 * ⚠️ **必须运行时取值，不得提成模块级常量**：模块导入期 bundle 可能未装载，常量会永久停在
 * 英文（英文键即英文文案，肉眼看不出来）⇒ 用函数而非 `const`。
 */
function compareLabel(): string {
  return vscode.l10n.t('Compare');
}

/**
 * 块级命令 id（**不进** package.json#contributes.commands）
 *
 * 参数是「文件绝对路径 + 块指纹」，只由块级 CodeLens 携带；暴露到命令面板会得到无参调用，
 * 而块指纹无从猜测 ⇒ 必然静默失败。故只 `registerCommand`，不贡献声明。
 */
export const CONFIRM_HUNK_COMMAND = 'memora.fileChange.confirmHunk';
export const REJECT_HUNK_COMMAND = 'memora.fileChange.rejectHunk';

/** 恢复写回的路径守卫（结构对位内核 SecurityGuard.assertPathAllowed；避免直接依赖内核类型） */
export interface FileChangeSecurityGuard {
  assertPathAllowed(
    absolutePath: string,
    tool?: string,
    source?: 'builtin' | 'custom' | 'system',
  ): void;
}

export interface FileChangeViewDeps {
  /** 取路径守卫（懒取，Agent 可能尚未装配） */
  getSecurityGuard: () => FileChangeSecurityGuard | undefined;
  /** 诊断日志（接 Memora 输出通道；用于暴露装饰/打开等静默失败） */
  log: (message: string) => void;
}

interface ChangePickItem extends vscode.QuickPickItem {
  /** 记录（「全部确认」合成项除外） */
  record?: FileChangeRecord;
  /** 标记「全部确认」合成项 */
  all?: boolean;
}

type ChangeAction = 'compare' | 'restore' | 'confirm';

interface ActionPickItem extends vscode.QuickPickItem {
  action: ChangeAction;
}

/**
 * 单条回退的执行结果
 *
 * `dirty`（文件有未保存编辑、需用户确认）**单列一态**，不并入失败原因：它是「等用户拍板」
 * 而不是「出错了」——混进错误通道会被调用方当失败吞掉，或弹出误导性错误框。
 */
type RestoreOutcome = { status: 'ok' } | { status: 'dirty' } | { status: 'failed'; reason: string };

/** 一句话描述改动形态（QuickPick 副标题） */
function describeChange(rec: FileChangeRecord): string {
  if (rec.beforeContent === null) return vscode.l10n.t('new file');
  if (rec.afterContent === null) return vscode.l10n.t('deleted file');
  return rec.writeCount > 1
    ? vscode.l10n.t('written · {0} times', rec.writeCount)
    : vscode.l10n.t('written');
}

/**
 * CodeLens provider：**每个改动块末尾一组按钮**（块级粒度，跟着改动走）
 *
 * 形态依据：用户要的是「按块独立显示按钮」。文件级的两颗按钮
 * 已迁到**编辑器标题栏**，故正文里只剩块级按钮——文件里摆文件级按钮会被读成「属于某一段」。
 *
 * 按钮带**块指纹**而非下标：渲染与点击之间内容可能已变（并行写同一文件、用户手改），
 * 按下标取块会**打错块且无报错**，而回退是写盘动作 ⇒ 打错块 = 吃掉用户内容。
 * 指纹对不上时命令实现走 fail-closed（不动盘、留痕、刷新按钮）。
 *
 * 块数据从注入的取值函数拿（复用 `FileChangeView` 的缓存），与装饰同源——两处各算一遍
 * diff 会漂移。
 */
class FileChangeCodeLensProvider implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();

  constructor(private readonly snapshotOf: (absPath: string) => HunkSnapshot | undefined) {}

  get onDidChangeCodeLenses(): vscode.Event<void> {
    return this.emitter.event;
  }

  refresh(): void {
    this.emitter.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const absPath = document.uri.fsPath;
    const snapshot = this.snapshotOf(absPath);
    if (!snapshot || snapshot.hunks.length === 0) return [];
    const total = snapshot.hunks.length;
    return snapshot.hunks.flatMap((hunk, index) =>
      this.blockButtons(document, hunk, snapshot.afterText, absPath, index + 1, total),
    );
  }

  /**
   * 一组块级按钮：**接受此处 / 拒绝此处**（带「第 N/M 处」序号）
   *
   * 落点 = `endLine + 1`：CodeLens 渲染在所在行**上方** ⇒ 视觉上紧跟该块**之后**，归属唯一。
   * 挂在 hunk **首行**会被读成「属于上一段」（§11.8 已推翻的形态，勿回退）。
   * 纯删除块的 `endLine = startLine - 1` ⇒ 落点正好是删除位置，语义自洽，无需分支。
   *
   * ⚠️ **序号不是装饰，是位置无解时的补偿**：
   * 文件**最后一行**没有「下一行」⇒ 末块的 `endLine + 1` 越界、只能 clamp 回块自己的末行，
   * 而 CodeLens 渲染在行的上方 ⇒ 末块按钮**必然落在该块上方**，这是 CodeLens 的固有约束
   * （VS Code 扩展 API 给不出「渲染在行下方」的 CodeLens）。用户原话「底部修改的按钮跑到上面
   * 去了」即此。位置解不了 ⇒ 让**归属不依赖位置**：序号直接说明「这个按钮管的是第几处」。
   * 序号顺带补上「看不出共几处」这个旧根因，故**恒显**（单块时 `1/1`），不搞时有时无。
   */
  private blockButtons(
    document: vscode.TextDocument,
    hunk: DiffHunk,
    afterText: string,
    absPath: string,
    ordinal: number,
    total: number,
  ): vscode.CodeLens[] {
    const range = safeLineRange(document, hunk.endLine + 1);
    const key = hunkKey(hunk, afterText);
    const suffix = vscode.l10n.t(' ({0}/{1})', ordinal, total);
    return [
      new vscode.CodeLens(range, {
        title: vscode.l10n.t('$(check) Accept this change{0}', suffix),
        command: CONFIRM_HUNK_COMMAND,
        arguments: [absPath, key],
      }),
      new vscode.CodeLens(range, {
        title: vscode.l10n.t('$(discard) Reject this change{0}', suffix),
        command: REJECT_HUNK_COMMAND,
        arguments: [absPath, key],
      }),
    ];
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

export class FileChangeView implements FileChangeSink {
  private readonly tracker: FileChangeTracker;
  private readonly deps: FileChangeViewDeps;
  /** 虚拟文档内容表：键 = 虚拟 URI.toString()，值 = 旧内容 */
  private readonly virtualContents = new Map<string, string>();
  /**
   * 渲染呈现域容器：块快照缓存（`hunkCache`）+ 内联装饰（`decorations`）+ 悬停 + 渲染并发守卫（`renderSeq`）
   *
   * 三字段与 13 个渲染方法自本类提取（HOST-SPLIT-1 P2 首刀，方案见
   * `tasks/方案-HOST-SPLIT-1-fileChangeView渲染域提取-20261021.md`）。
   * view 侧经 `snapshotFor` / `snapshotOfPath` / `resolveHunk` 查询快照（装饰与 CodeLens
   * 同源消费的契约整体平移进容器，不拆散）。
   */
  private readonly _render: FileChangeRenderer;
  private readonly lensProvider: FileChangeCodeLensProvider;
  /** 未确认改动集变化广播（对话区常驻条数据源） */
  private readonly changeEmitter = new vscode.EventEmitter<readonly string[]>();
  private statusBar: vscode.StatusBarItem | undefined;

  /**
   * 未确认改动集变化事件（值为**相对项目根**的路径清单）
   *
   * 供宿主把常驻条状态推给对话区 webview。**只广播路径、不广播内容**——
   * 旧内容属敏感信息，仅在渲染需要时经虚拟文档按需取用。
   */
  readonly onDidChange: vscode.Event<readonly string[]> = this.changeEmitter.event;

  constructor(tracker: FileChangeTracker, deps: FileChangeViewDeps) {
    this.tracker = tracker;
    this.deps = deps;
    // `_render` 须先于 `lensProvider` 初始化：CodeLens 回调经它取块快照（同源消费）
    this._render = new FileChangeRenderer(tracker, deps.log);
    this.lensProvider = new FileChangeCodeLensProvider((absPath) =>
      this._render.snapshotOfPath(absPath),
    );
  }

  /** 注册虚拟文档 provider / CodeLens / 状态栏 / 命令（幂等；返回值随扩展上下文释放） */
  register(context: vscode.ExtensionContext): void {
    const provider = vscode.workspace.registerTextDocumentContentProvider(VIRTUAL_SCHEME, {
      provideTextDocumentContent: (uri: vscode.Uri): string =>
        this.virtualContents.get(uri.toString()) ?? '',
    });
    const lensRegistration = vscode.languages.registerCodeLensProvider(
      { scheme: 'file' },
      this.lensProvider,
    );
    const reviewCommand = vscode.commands.registerCommand(REVIEW_FILE_CHANGES_COMMAND, () => {
      void this.showChangeList();
    });
    const confirmAllCommand = vscode.commands.registerCommand(
      CONFIRM_ALL_FILE_CHANGES_COMMAND,
      () => {
        this.confirmAll();
      },
    );
    const revertAllCommand = vscode.commands.registerCommand(
      REVERT_ALL_FILE_CHANGES_COMMAND,
      () => {
        void this.revertAll();
      },
    );
    const confirmFile = vscode.commands.registerCommand(CONFIRM_FILE_COMMAND, (arg: unknown) => {
      this.withRecord(arg, (rec) => this.confirmChange(rec));
    });
    const restoreFile = vscode.commands.registerCommand(RESTORE_FILE_COMMAND, (arg: unknown) => {
      this.withRecord(arg, (rec) => void this.restoreChange(rec));
    });
    const confirmHunk = vscode.commands.registerCommand(
      CONFIRM_HUNK_COMMAND,
      (arg: unknown, key: unknown) => {
        this.withHunk(arg, key, (rec, hunk) => this.acceptHunk(rec, hunk));
      },
    );
    const rejectHunk = vscode.commands.registerCommand(
      REJECT_HUNK_COMMAND,
      (arg: unknown, key: unknown) => {
        this.withHunk(arg, key, (rec, hunk) => void this.rejectHunk(rec, hunk));
      },
    );
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.statusBar.command = REVIEW_FILE_CHANGES_COMMAND;
    this.statusBar.name = vscode.l10n.t('Memora file changes');
    // 装饰绑定在**编辑器实例**上，切走再切回不会自动恢复（CodeLens 走 provider 模式则不受影响）
    // ⇒ 可见编辑器集合变化时必须主动补齐，否则「切个文件回来，高亮全没、只剩按钮」
    const editorWatcher = vscode.window.onDidChangeVisibleTextEditors(() =>
      this._render.reapplyDecorations(),
    );
    // 标题栏按钮的显隐跟「当前活动文件有没有未确认改动」走 ⇒ 活动编辑器一变就得重算上下文键
    const activeWatcher = vscode.window.onDidChangeActiveTextEditor(() =>
      this.syncPendingContext(),
    );
    context.subscriptions.push(
      provider,
      lensRegistration,
      reviewCommand,
      confirmAllCommand,
      revertAllCommand,
      confirmFile,
      restoreFile,
      confirmHunk,
      rejectHunk,
      editorWatcher,
      activeWatcher,
      this.statusBar,
      {
        dispose: (): void => this.dispose(),
      },
    );
    this.refreshStatusBar();
    this.syncPendingContext();
  }

  /** 当前未确认改动的相对路径清单（快照；供 webview ready 时补推，防「时间面」漏面） */
  snapshotFiles(): string[] {
    return this.tracker.list().map((rec) => rec.relPath);
  }

  /**
   * 广播改动集变化
   *
   * 所有会改变记录集的路径都必须调；**批量操作由调用方统一收口成一次**
   * （如 `confirmAll` 循环内传 `notify=false`），避免 N 次 postMessage 触发 webview N 次重渲染。
   *
   * 上下文键（标题栏按钮显隐）也在这里同步：它的取值 = 「活动文件是否有未确认改动」，
   * 记录集一变就可能变 ⇒ 挂在同一个广播点上，不另设一处维护（两处必漂移）。
   */
  private notifyChanged(): void {
    this.changeEmitter.fire(this.snapshotFiles());
    this.syncPendingContext();
  }

  /**
   * 同步标题栏按钮的显隐上下文键
   *
   * `editor/title` 菜单是**全局**的，不加 `when` 会在每个文件上都挂两颗按钮 ⇒ 用 `setContext`
   * 把「当前活动文件有未确认改动」写进 when 上下文。
   */
  private syncPendingContext(): void {
    const active = vscode.window.activeTextEditor?.document.uri.fsPath;
    const pending = active !== undefined && this.tracker.get(active) !== undefined;
    void vscode.commands.executeCommand('setContext', PENDING_CONTEXT_KEY, pending);
  }

  /**
   * 命令参数 → 文件绝对路径（三种入口同一命令，故必须归一化）
   *
   *   - CodeLens / webview：绝对路径**字符串**；
   *   - `editor/title` 菜单：VS Code 传 **Uri**（`fsPath` 可用）；
   *   - 命令面板 / 键绑定：**无参** ⇒ 回落到当前活动编辑器的文件。
   *
   * 取不到就返回 undefined 由调用方留痕；**不猜**、不拿第一个记录顶替（那会动到别的文件）。
   */
  private pathOf(arg: unknown): string | undefined {
    if (typeof arg === 'string') return arg;
    if (arg !== null && typeof arg === 'object') {
      const fsPath = (arg as { fsPath?: unknown }).fsPath;
      if (typeof fsPath === 'string') return fsPath;
    }
    return vscode.window.activeTextEditor?.document.uri.fsPath;
  }

  /** 命令参数守卫：归一化出路径后交给 tracker 判空；非法参数留痕忽略 */
  private withRecord(arg: unknown, run: (rec: FileChangeRecord) => void): void {
    const absPath = this.pathOf(arg);
    if (absPath === undefined) {
      this.deps.log('[fileChange] 命令无法定位文件（无参数且无活动编辑器），已忽略');
      return;
    }
    const rec = this.tracker.get(absPath);
    if (!rec) return;
    run(rec);
  }

  /**
   * 块级命令参数守卫：路径之外还必须有**块指纹**
   *
   * 指纹缺失（无参调用 / 版本不匹配）一律 fail-closed——没有指纹就只能按下标猜块，
   * 而块级回退是**写盘**动作，猜错 = 吃掉用户内容且无任何报错。
   */
  private withHunk(
    pathArg: unknown,
    keyArg: unknown,
    run: (rec: FileChangeRecord, key: string) => void,
  ): void {
    if (typeof keyArg !== 'string') {
      this.deps.log('[fileChange] 块级命令缺少块指纹，已忽略（不按猜测定块）');
      return;
    }
    this.withRecord(pathArg, (rec) => run(rec, keyArg));
  }

  // ─── FileChangeSink：chatPanel 唯一接入点 ───

  noteToolStart(chunk: ToolStartLike): void {
    this.tracker.noteToolStart(chunk);
  }

  noteToolResult(chunk: ToolResultLike): FileChangeRecord | null {
    const record = this.tracker.noteToolResult(chunk);
    // 返回值照常上抛（每轮文件改动清单消费）；渲染动作仅在有效改动时执行
    if (!record) return null;
    // 内容已变 → 缓存的改动块与 CodeLens 全部失效，必须重算（否则装饰停在旧范围）
    this._render.invalidateSnapshot(record.path);
    // 本次写入可能触发上限淘汰 → 渲染层缓存/装饰按存活集对齐
    this._render.reconcile();
    this.refreshStatusBar();
    this.lensProvider.refresh();
    this.notifyChanged();
    // 写入确认已退役（写文件一律直接落盘）：改动一律自动打开对照，无「审批卡已展示」的抑制面
    void this._render.revealChange(record);
    return record;
  }

  noteExternalMutations(changes: ExternalFileChange[]): FileChangeRecord[] {
    if (changes.length === 0) return [];
    const records = this.tracker.noteExternalMutations(changes);
    if (records.length === 0) return [];
    // 内容已变 → 缓存的改动块与 CodeLens 全部失效，必须重算（与 noteToolResult 同源）
    for (const rec of records) this._render.invalidateSnapshot(rec.path);
    this._render.reconcile();
    this.refreshStatusBar();
    this.lensProvider.refresh();
    this.notifyChanged();
    for (const rec of records) void this._render.revealChange(rec);
    return records;
  }

  /**
   * 打开**改动对比**：`vscode.diff`（左 = 旧内容虚拟文档，右 = 真实文件），零落盘
   *
   * 形态选型与布局约束见文件头「改动对照」段（单一陈述处，不在此复述）。
   *
   * 旧内容仍经 `TextDocumentContentProvider` 走**虚拟文档**：不进磁盘、不进 git。
   *
   * 超限行为（与内核不同）：跳过对比、只提示可回退——阈值 = 内核 `MAX_DIFF_CONTENT_LENGTH`。
   * ⚠️ 两侧长度**都要判**：删除场景 `afterContent === null`，但旧内容本身可能是大文件，
   * 同样要进虚拟文档渲染（漏判此侧则删除大文件会绕过本闸）。
   *
   * **右栏为何是真实文件（可编辑）**：git 的 diff 右栏就是工作区文件、同样可编辑 ⇒ 与「git
   * 同款」的诉求一致，**不是疏漏，勿当缺陷重提**。已知残留（如实记，触发驱动，不预支复杂度）：
   *   - **未保存**的编辑 ⇒ 文档 `isDirty`，`writeBack` 的 dirty 闸拦下并弹**模态**确认（不静默覆盖）✅；
   *   - **已保存**的用户编辑 ⇒ 文档不再 dirty ⇒ **回退无任何提示、直接整体覆盖**（与 git discard
   *     语义相同：丢弃该文件全部未提交改动）。这是**静默**的数据丢失面，非带伤（无同语义多实现、
   *     无旧契约包袱、与 git 行为同构），但**不是「已告知」**——模态文案只在 dirty 分支出现。
   *     触发条件：真实出现「我自己在编辑器里改过、点回退后被吞」的反馈 ⇒ 届时把「磁盘/文档内容
   *     ≠ `afterContent`」纳入与 dirty 同级的确认通道（约 1 处判定 + 1 条文案，勿提前造）。
   */
  private async openCompare(rec: FileChangeRecord): Promise<void> {
    const beforeText = rec.beforeContent ?? '';
    const afterText = rec.afterContent ?? '';
    if (Math.max(beforeText.length, afterText.length) > MAX_DIFF_CONTENT_LENGTH) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t(
          'Memora: {0} is too large; diff preview skipped (revert is still available)',
          rec.relPath,
        ),
      );
      return;
    }
    const fileName = basename(rec.path);
    const leftUri = this.virtualUriFor(rec.path, fileName);
    this.virtualContents.set(leftUri.toString(), beforeText);
    let rightUri: vscode.Uri;
    if (rec.afterContent === null || !existsSync(rec.path)) {
      // 已删除：右侧给空虚拟文档，语义 = 「旧内容 vs 空」
      rightUri = this.virtualUriFor(this.rightSeed(rec.path), fileName);
      this.virtualContents.set(rightUri.toString(), '');
    } else {
      rightUri = vscode.Uri.file(rec.path);
    }
    await vscode.commands.executeCommand(
      'vscode.diff',
      leftUri,
      rightUri,
      vscode.l10n.t('{0} — changes in this turn', rec.relPath),
    );
  }

  /** 虚拟 URI（键 = seed 的 hash；尾部保留文件名与扩展名供语言推断） */
  private virtualUriFor(seed: string, fileName: string): vscode.Uri {
    const hash = createHash('sha1').update(seed).digest('hex').slice(0, 12);
    return vscode.Uri.from({ scheme: VIRTUAL_SCHEME, path: `/${hash}/${fileName}` });
  }

  /** 右侧空虚拟文档的 seed（与左侧区分，避免同 URI 互相覆盖） */
  private rightSeed(absPath: string): string {
    return `${absPath}#right`;
  }

  /** 精确释放某条记录占用的虚拟文档内容（**不误伤其它记录**的对比视图） */
  private releaseVirtual(rec: FileChangeRecord): void {
    const fileName = basename(rec.path);
    this.virtualContents.delete(this.virtualUriFor(rec.path, fileName).toString());
    this.virtualContents.delete(this.virtualUriFor(this.rightSeed(rec.path), fileName).toString());
  }

  // ─── 动作 ───

  /**
   * 注销一条记录并释放它占用的全部渲染资源（**不碰任何 UI 刷新**）
   *
   * 多个消费者（单文件确认 / 全部确认 / 回退本文件改动 / 块级动作处理完全部块）共用这一个
   * 清理序列——各写一份必漂移（漏清装饰即残留高亮，漏清虚拟文档即旧内容驻留内存）。**UI 刷新归调用方**：
   * 批量入口在循环内逐条刷新会带来 N 次状态栏重绘 + N 次 CodeLens 事件。
   */
  private discardRecord(rec: FileChangeRecord): void {
    // 装饰 + 快照缓存 + 渲染序号一并作废（容器 release 三合一；在途渲染不得复活已注销记录）
    this._render.release(rec.path);
    this.releaseVirtual(rec);
    this.tracker.drop(rec.path);
  }

  /** 「确认」：关对比视图 + 清装饰 + 注销记录（= 用户已接受本次改动） */
  private confirmChange(rec: FileChangeRecord): void {
    this.discardRecord(rec);
    this.refreshStatusBar();
    this.lensProvider.refresh();
    this.notifyChanged();
  }

  /** 「全部确认」：一次性确认所有未确认改动（纯内存清理，零风险，无需二次确认） */
  private confirmAll(): void {
    const records = this.tracker.list();
    if (records.length === 0) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('Memora: no unconfirmed file changes'),
      );
      return;
    }
    for (const rec of records) this.discardRecord(rec);
    // 批量刷新收口：循环内不刷新，结束统一一次（防 N 次状态栏重绘 / N 次 CodeLens 事件）
    this.refreshStatusBar();
    this.lensProvider.refresh();
    this.notifyChanged();
    void vscode.window.showInformationMessage(
      vscode.l10n.t('Memora: accepted all {0} changes', records.length),
    );
  }

  /**
   * 「全部回退」：把所有文件写回 agent 介入之前的内容（**破坏性操作，必带模态二次确认**）
   *
   * 与「全部确认」的安全等级不同：确认只清内存，回退**写盘且不可撤销**——原始为新建的文件会
   * 被**删除**，其余文件会被**覆盖**（连带用户在改动之后的手动编辑一并丢失，无 git 时无法找回）。
   * 故必须：① 模态确认 + 明细（文件清单、其中多少个会被删除）；② 逐个执行、**单个失败不中断**整批；
   * ③ 结束时汇总成败（而不是弹 N 个错误框）。
   *
   * 🔴 **未保存编辑**：先扫出全部「已打开且 dirty」的文件、在**同一个模态**里一次列出
   * （只弹一次，不逐个追问）；用户确认即视为对列出的 dirty 文件一并授权。`overwriteDirty`
   * **只放行清单内的文件**——确认之后才变 dirty 的文件仍被 `applyRestore` 的 fail-closed
   * 闸拦下并如实报「失败（有未保存编辑）」，不静默吞。
   */
  private async revertAll(): Promise<void> {
    const records = this.tracker.list();
    if (records.length === 0) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Memora: no file changes to revert'));
      return;
    }
    const willDelete = records.filter((rec) => rec.beforeContent === null);
    // 有未保存编辑的文件集（模态明细 + 执行时的 overwriteDirty 白名单同源，防两处各扫一遍漂移）
    const dirtyPaths = new Set(
      records.filter((rec) => this.dirtyDocumentOf(rec.path) !== undefined).map((rec) => rec.path),
    );
    const preview = records
      .slice(0, 20)
      .map(
        (rec) =>
          `  ${rec.relPath}${
            rec.beforeContent === null ? vscode.l10n.t(' (file will be deleted)') : ''
          }${dirtyPaths.has(rec.path) ? vscode.l10n.t(' (has unsaved edits)') : ''}`,
      );
    preview.push(
      ...(records.length > 20
        ? [vscode.l10n.t('  …and {0} more file(s)', records.length - 20)]
        : []),
    );
    const detail = [
      vscode.l10n.t(
        'This will restore {0} file(s) to their content from before you accepted the changes:',
        records.length,
      ),
      vscode.l10n.t('· overwritten: {0}', records.length - willDelete.length),
      vscode.l10n.t('· deleted: {0} (these files were newly created)', willDelete.length),
      vscode.l10n.t('· with unsaved edits (also discarded): {0}', dirtyPaths.size),
      '',
      vscode.l10n.t(
        '⚠️ This cannot be undone (unrecoverable without git), and it overwrites any manual edits you made after the agent changed these files (including unsaved ones).',
      ),
      '',
      ...preview,
    ].join('\n');
    const confirmed = await confirmModal({
      message: vscode.l10n.t('Confirm revert of all {0} file changes?', records.length),
      detail,
      confirmLabel: vscode.l10n.t('Confirm revert'),
    });
    if (!confirmed) return;
    let okCount = 0;
    const failures: string[] = [];
    for (const rec of records) {
      // 只对模态里列出的 dirty 文件放行覆盖，其余走 fail-closed 闸（防确认后新产生的编辑被吞）
      const outcome = await this.applyRestore(rec, { overwriteDirty: dirtyPaths.has(rec.path) });
      if (outcome.status === 'ok') okCount += 1;
      else {
        // 失败原因既可能是写盘错误原文，也可能是「未确认覆盖」，两者都要随界面语言本地化
        const why =
          outcome.status === 'failed'
            ? outcome.reason
            : vscode.l10n.t('has unsaved edits; not confirmed');
        failures.push(vscode.l10n.t('{0} ({1})', rec.relPath, why));
      }
    }
    this.notifyChanged();
    this.lensProvider.refresh();
    if (failures.length === 0) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('Memora: reverted {0} files', okCount),
      );
      return;
    }
    void vscode.window.showErrorMessage(
      vscode.l10n.t(
        'Memora: reverted {0}, {1} failed — {2}',
        okCount,
        failures.length,
        failures.join('; '),
      ),
    );
  }

  /**
   * 「有未保存编辑」的确认（**回退 / 拒绝此处共用**）
   *
   * 共用的理由：「if dirty → 弹模态 → 确认则带 `overwriteDirty` 重试」这段若各写一份必漂移
   * ——一处加了提示、另一处没有 ⇒ 用户在一个入口被明确告知、在另一个入口被静默覆盖。
   * 差异只在文案（动作不同）；模态机制统一委托 `confirmModal`（唯一入口）。
   */
  private async confirmOverwriteDirty(
    rec: FileChangeRecord,
    detail: string,
    confirmLabel: string,
  ): Promise<boolean> {
    return confirmModal({
      message: vscode.l10n.t('Memora: {0} has unsaved edits', rec.relPath),
      detail,
      confirmLabel,
    });
  }

  /**
   * 「回退本文件改动」（单文件入口）：执行回退并给出结果提示
   *
   * 文件有未保存编辑时（`applyRestore` 返回 `dirty`）先弹**模态确认**——回退会丢弃用户
   * 缓冲区里的编辑，静默覆盖 = 吃掉用户劳动。用户取消则不动文件、保留记录。
   */
  private async restoreChange(rec: FileChangeRecord): Promise<void> {
    let outcome = await this.applyRestore(rec);
    if (outcome.status === 'dirty') {
      const ok = await this.confirmOverwriteDirty(
        rec,
        vscode.l10n.t(
          'Reverting restores the content from before your unaccepted changes; unsaved edits will be discarded as well (unrecoverable without git). To keep them, cancel and save the file first.',
        ),
        vscode.l10n.t('Revert anyway'),
      );
      if (!ok) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('Memora: revert of {0} cancelled; unsaved edits untouched', rec.relPath),
        );
        return;
      }
      outcome = await this.applyRestore(rec, { overwriteDirty: true });
    }
    if (outcome.status !== 'ok') {
      // 类型穷尽兜底：重试恒带 overwriteDirty ⇒ 'dirty' 实际不可达，如实走通用失败文案、不虚述场景
      const reason =
        outcome.status === 'failed'
          ? outcome.reason
          : vscode.l10n.t('the revert could not complete; please retry');
      void vscode.window.showErrorMessage(
        vscode.l10n.t('Memora: failed to restore {0} ({1})', rec.relPath, reason),
      );
      return;
    }
    this.notifyChanged();
    this.lensProvider.refresh();
    void vscode.window.showInformationMessage(
      vscode.l10n.t('Memora: reverted the unaccepted changes of {0}', rec.relPath),
    );
  }

  /**
   * 查找该文件「已打开且有未保存编辑」的文档
   *
   * 只查 `workspace.textDocuments`（已打开的文档），**不主动 open**——主动打开会把无关文件
   * 拉进工作区，动作面不该有副作用。未打开的文件不存在「未保存编辑」，无需防护。
   */
  private dirtyDocumentOf(absPath: string): vscode.TextDocument | undefined {
    return vscode.workspace.textDocuments.find(
      (doc) => doc.uri.scheme === 'file' && doc.uri.fsPath === absPath && doc.isDirty,
    );
  }

  /**
   * 把指定内容写回文件：**不弹 UI、不碰记录生命周期**（生命周期归调用方）
   *
   * 🔴 **fail-closed 守卫**：文件有未保存编辑且未经用户明确确认 → 拒绝执行。
   * 写回会**连带丢弃用户缓冲区里未保存的编辑**（数据丢失类）。确认权在调用方的模态提示，
   * 这里是最后闸门——任何调用方漏问就吞用户劳动。
   *
   * @param content 写回的全文；`null` = 删除该文件
   */
  private async writeBack(
    rec: FileChangeRecord,
    content: string | null,
    opts: { overwriteDirty?: boolean } = {},
  ): Promise<RestoreOutcome> {
    if (!opts.overwriteDirty && this.dirtyDocumentOf(rec.path)) return { status: 'dirty' };
    const guard = this.deps.getSecurityGuard();
    if (!guard) return { status: 'failed', reason: vscode.l10n.t('security guard is not ready') };
    try {
      // 工具名按**本次实际动作**传：动作为删除 → `delete_file`（否则是覆盖写回）。
      // 该参数只进审计事件的 `tool` 字段、不参与放行判定（判定只用黑白名单前缀），
      // 但审计留痕必须说实话——否则「删了什么」在审计里全记成 write_file。
      guard.assertPathAllowed(rec.path, content === null ? 'delete_file' : 'write_file');
    } catch (err) {
      return {
        status: 'failed',
        reason: vscode.l10n.t(
          'the path is not allowed to be restored ({0})',
          err instanceof Error ? err.message : String(err),
        ),
      };
    }
    try {
      if (content === null) {
        rmSync(rec.path, { force: true });
      } else {
        // 覆盖写入；若文件已被删除，此写即「重建」
        atomicWriteFileSync(rec.path, content);
      }
    } catch (err) {
      return { status: 'failed', reason: err instanceof Error ? err.message : String(err) };
    }
    return { status: 'ok' };
  }

  /**
   * 执行单条回退（写回改动前内容 + 注销记录），**不弹任何 UI**
   *
   * 拆出无 UI 版本的原因：批量回退时不能逐个弹窗（N 个弹窗既吵又拖慢），
   * 由调用方汇总成一条结果。单个文件入口（`restoreChange`）在此之上加提示。
   */
  private async applyRestore(
    rec: FileChangeRecord,
    opts: { overwriteDirty?: boolean } = {},
  ): Promise<RestoreOutcome> {
    const outcome = await this.writeBack(rec, rec.beforeContent, opts);
    if (outcome.status !== 'ok') return outcome;
    this.discardRecord(rec);
    this.refreshStatusBar();
    return outcome;
  }

  // ─── 块级动作（命题 B） ───

  /**
   * 「接受此处」：把该块**并入基线**（纯内存，**不写盘**）
   *
   * 推导（与 git `add -p` 同构）：基线 = 当前内容剔除**未接受**的块。
   * ⇒ 被接受的块在新 diff 里**自然消失**（高亮与按钮一并消失），其余块的行坐标不变
   *   （已在 `fileChangeDiff` 单测中钉死）⇒ 无需维护「已接受块集」、无需坐标迁移。
   * 块全部被接受 ⇒ diff 为空 ⇒ 走与文件级确认**同一收口**（注销记录），无特判。
   */
  private acceptHunk(rec: FileChangeRecord, key: string): void {
    const resolved = this._render.resolveHunk(rec, key);
    if (!resolved) {
      this.staleHunk(rec);
      return;
    }
    const { snapshot } = resolved;
    const pending = snapshot.hunks.filter((hunk) => hunkKey(hunk, snapshot.afterText) !== key);
    const baseline = applyHunkReverts(snapshot.afterText, pending);
    this.tracker.updateContents(rec.path, { beforeContent: baseline });
    // 只改基线、正文未变 ⇒ 缓存键（`afterText`）不变，必须手动失效，否则被接受的块仍高亮
    this._render.invalidateSnapshot(rec.path);
    this.afterBlockAction(rec, false);
  }

  /**
   * 「拒绝此处」：把该块还原成旧内容（**写盘**），其余块保留
   *
   * 与文件级回退的唯一差别是「写回的内容」= 当前内容剔除这一块，而不是整个改动前快照。
   * 守卫链条与文件级回退**完全一致**（未保存编辑闸 / 路径守卫 / 原子写）——
   * 块级动作也是写盘动作，没有任何理由降低安全等级。
   */
  private async rejectHunk(rec: FileChangeRecord, key: string): Promise<void> {
    const resolved = this._render.resolveHunk(rec, key);
    if (!resolved) {
      this.staleHunk(rec);
      return;
    }
    const nextAfter = applyHunkReverts(resolved.snapshot.afterText, [resolved.hunk]);
    // 原为新建的文件、块又被全部拒绝 ⇒ 内容为空 ⇒ 语义就是「这个文件不该存在」
    const content: string | null =
      rec.beforeContent === null && nextAfter === '' ? null : nextAfter;
    let outcome = await this.writeBack(rec, content);
    if (outcome.status === 'dirty') {
      const ok = await this.confirmOverwriteDirty(
        rec,
        vscode.l10n.t(
          'Rejecting this change overwrites the current file content; unsaved edits will be discarded as well (unrecoverable without git). To keep them, cancel and save the file first.',
        ),
        vscode.l10n.t('Reject anyway'),
      );
      if (!ok) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('Memora: rejection of {0} cancelled; unsaved edits untouched', rec.relPath),
        );
        return;
      }
      outcome = await this.writeBack(rec, content, { overwriteDirty: true });
    }
    if (outcome.status !== 'ok') {
      // 类型穷尽兜底：重试恒带 overwriteDirty ⇒ 'dirty' 实际不可达，如实走通用文案、不虚述场景
      const reason =
        outcome.status === 'failed'
          ? outcome.reason
          : vscode.l10n.t('the rejection could not complete; please retry');
      void vscode.window.showErrorMessage(
        vscode.l10n.t('Memora: failed to reject the change in {0} ({1})', rec.relPath, reason),
      );
      return;
    }
    this.tracker.updateContents(rec.path, { afterContent: content });
    this.afterBlockAction(rec, true);
  }

  /**
   * 块指纹失效的统一处置：**fail-closed**
   *
   * 渲染 → 点击之间内容变了（并行写同一文件 / 用户手改）时指纹对不上。此时唯一正确的动作是
   * 「不动盘 + 留痕 + 刷新按钮」，绝不按下标猜——猜错会回退掉用户没要求回退的内容。
   */
  private staleHunk(rec: FileChangeRecord): void {
    this.deps.log(`[fileChange] 块指纹已失效（内容已变），已跳过并刷新按钮：${rec.relPath}`);
    this.lensProvider.refresh();
  }

  /**
   * 块级动作之后的统一收口
   *
   * ① 重算块；② 块已处理完 ⇒ 与文件级确认**同一收口**（注销记录）；
   * ③ 还剩块 ⇒ 重画——「拒绝」改了盘要重载文档再画，「接受」只改基线故只重画装饰。
   *
   * ⚠️ **「拒绝」必须等文档重载落地后再刷按钮**：CodeLens 的落点要用
   * **文档行数**参与 clamp，而「拒绝」是宿主直写盘、文档缓存滞后 ⇒ 若立刻 `refresh()`，
   * VS Code 会拿着旧文档去问新块，按钮落到错的行上。故把刷新挂到 `revealChange` 之后。
   *
   * @param reloadDoc 本次动作是否改了磁盘内容（拒绝 = true；接受 = false）
   */
  private afterBlockAction(rec: FileChangeRecord, reloadDoc: boolean): void {
    const latest = this.tracker.get(rec.path);
    const settled = (): void => {
      this.refreshStatusBar();
      this.lensProvider.refresh();
      this.notifyChanged();
    };
    if (!latest) {
      settled();
      return;
    }
    if (this._render.snapshotFor(latest).hunks.length === 0) {
      // 全部块都处理完了 ⇒ 与文件级确认同一个收口，不另设「块级确认」通道
      this.discardRecord(latest);
      settled();
      return;
    }
    if (reloadDoc) {
      void this._render.revealChange(latest).finally(settled);
      return;
    }
    this._render.reapplyDecorations();
    settled();
  }

  /** 状态栏入口：QuickPick 列出「全部确认」+ 全部未确认改动 → 选文件 → 选动作 */
  private async showChangeList(): Promise<void> {
    const records = this.tracker.list();
    if (records.length === 0) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('Memora: no unconfirmed file changes'),
      );
      return;
    }
    const items: ChangePickItem[] = [
      {
        label: vscode.l10n.t('$(check-all) Confirm all ({0} files)', records.length),
        all: true,
      },
      ...records.map((record) => ({
        label: `$(file) ${record.relPath}`,
        description: describeChange(record),
        record,
      })),
    ];
    const picked = await vscode.window.showQuickPick<ChangePickItem>(items, {
      title: vscode.l10n.t('File changes in this turn'),
      placeHolder: vscode.l10n.t('Choose "Confirm all" or a file to handle'),
    });
    if (!picked) return;
    if (picked.all || !picked.record) {
      this.confirmAll();
      return;
    }
    const record = picked.record;
    const action = await vscode.window.showQuickPick<ActionPickItem>(
      [
        { label: `$(diff) ${compareLabel()}`, action: 'compare' },
        { label: vscode.l10n.t('$(discard) Revert this file'), action: 'restore' },
        { label: vscode.l10n.t('$(check) Confirm the changes'), action: 'confirm' },
      ],
      { title: record.relPath, placeHolder: vscode.l10n.t('Choose an action') },
    );
    if (!action) return;
    if (action.action === 'compare') await this.openCompare(record);
    else if (action.action === 'restore') await this.restoreChange(record);
    else this.confirmChange(record);
  }

  private refreshStatusBar(): void {
    if (!this.statusBar) return;
    const count = this.tracker.size();
    if (count === 0) {
      this.statusBar.hide();
      return;
    }
    this.statusBar.text = vscode.l10n.t('$(diff) Memora: {0} unconfirmed change(s)', count);
    this.statusBar.tooltip = vscode.l10n.t(
      'Click to handle: confirm all / {0} / revert this file',
      compareLabel(),
    );
    // 黄色警示底：把「有未确认改动」做成一眼可见的常驻入口。
    // 「没有确认/回退的按钮」的根因之一是入口不够显眼——通知会被用户划走，状态栏不会。
    this.statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    this.statusBar.show();
  }

  /** 释放装饰类型 / 缓存 / CodeLens / 事件（扩展停用 / 面板销毁） */
  dispose(): void {
    this._render.dispose(); // 装饰类型 dispose + 快照/装饰/渲染序号三 Map 清理
    this.virtualContents.clear();
    this.lensProvider.dispose();
    this.changeEmitter.dispose();
  }
}

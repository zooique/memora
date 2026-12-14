/**
 * StatusDock 挂载条容器（HOST-SPLIT-1 P2 chatView 第 6 刀 · 域外置工厂范式第 5 次复制）
 *
 * 域职责：StatusDock 上三条「常驻状态条」的渲染与生命周期——待发送区（pendingQueue）/
 * 未确认文件改动条（fileChanges）/ 后台任务条（background）。自 `chatView.ts` 外置
 * （方案见 `tasks/方案-HOST-SPLIT-1-chatView状态条域提取-20261021.md`）。
 *
 * **与 StatusDock 裁决器的分界（ADR-037 形态宪法）**：裁决器（register / setActive /
 * setFixed / resolve + 展开态）是共享基础设施，已收口于 `helpers/statusDock.ts`——
 * pendingQueue / fileChanges / background 三条仍消费它（经 deps.setDockActive /
 * deps.registerDockEntry 上报显隐）。本容器只负责「条内渲染 + 状态投影」，不裁决任何
 * 显隐（SSOT 归裁决器）。
 *
 * **跨触点契约（本刀相对前几刀多出的耦合面，须逐一面承接）**：
 *  ① 入：turn_update.pendingQueue 驱动 `updatePendingQueue`（替代原 updatePendingQueueBar）；
 *  ② 入：pending_discarded 事件经 `pushDiscarded` 压入丢弃缓冲（原 chatView L5062 直写
 *     `_pendingDiscardedBuffer`），缓冲随下一帧队列快照 diff 消耗；
 *  ③ 出：sendMessage 插话满员预检读 `getPendingCount()`（原 chatView L5895 读
 *     `_pendingQueueItems.length`，配 MAX_PENDING_INTERJECTIONS）；
 *  ④ 收：清空/切换会话的视图复位经 `reset()` 清两缓冲（原 chatView L4873/4882 直清）。
 * 即 pendingQueue 子域除自身渲染外，还有 3 个外部读/写触点——这就是它不能像
 * fileChanges/background 那样「纯自闭环」搬走的原因，窄接口须额外暴露这 3 个面。
 *
 * @module statusBarsView
 */
// 命名空间导入是判据⑯ 的要求：裸别名 `t` 会脱离 `l10n.t(` 的键面采集面
import * as l10n from '@vscode/l10n';
import type { BackgroundTaskView, QueuedInputView } from '../../shared/protocol.js';
import { getIconSvg, populateIcons } from './icons.js';

/** StatusDock 挂载条容器依赖：DOM 锚点 + 裁决器上报 2 面 + 插话回写 + postMessage */
export interface StatusBarsViewDeps {
  /** webview 文档对象（运行期创建三条 bar 用） */
  document: Document;
  /** #inputBar（三条 bar 均插入其之前，与裁决器注册共享同一父节点） */
  inputBar: HTMLElement;
  /** StatusDock 上报：条激活/收纳（窄化为本域合法 id，禁触其他条） */
  setDockActive: (
    id: 'queuedInputs' | 'pendingQueue' | 'fileChanges' | 'background',
    active: boolean,
  ) => void;
  /** StatusDock 注册：懒创建时挂条目（显隐裁决归裁决器） */
  registerDockEntry: (
    id: 'queuedInputs' | 'pendingQueue' | 'fileChanges' | 'background',
    el: HTMLElement,
  ) => void;
  /** 撤回排队项：把该项文本乐观回填输入框（不等宿主回执；chatView 闭包局部函数，须注入） */
  restoreQueuedText: (text: string) => void;
  /** 待发送区 diff「吸收时上屏」经此回写交互输入行（chatView 闭包局部函数，须注入） */
  appendInteractiveInput: (
    text: string,
    ts: string | undefined,
    kind: 'question-answer' | 'supplement' | 'timeout',
    roundId?: string,
    question?: string,
    options?: string[],
  ) => void;
  /** webview → 宿主消息出口（清空/删除/确认/回退/终止均只发消息，逻辑落 host） */
  postMessage: (msg: unknown) => void;
}

/** StatusBarsView 窄接口：chatView 仅经此七面驱动，域内状态/常量/内部函数零暴露 */
export interface StatusBarsView {
  /**
   * 默认档排队区渲染（turn_update.queuedInputs 驱动；空数组=撤出；F6 与 pendingQueue 分家）
   *
   * @param canSupplement 该会话此刻能否「补到本轮」——宿主按内核终态算好的布尔（A3/A5/A7）。
   *   webview 不复述判据，只把它落到每条记录的补充键显隐上；判据与宿主守卫同源。
   */
  updateQueuedInputs: (items: readonly QueuedInputView[], canSupplement: boolean) => void;
  /** 待发送区渲染（turn_update.pendingQueue 驱动；空数组=撤出） */
  updatePendingQueue: (items: readonly string[]) => void;
  /** 插话丢弃信号入缓冲（pending_discarded 事件；随下一帧快照 diff 消耗） */
  pushDiscarded: (items: readonly string[]) => void;
  /** 当前待发送投影长度（sendMessage 插话满员预检用） */
  getPendingCount: () => number;
  /** 当前默认档排队投影长度（sendMessage 单条上限预检用，A8） */
  getQueuedCount: () => number;
  /** 未确认文件改动条渲染（空数组=撤出） */
  updateFileChanges: (files: readonly string[]) => void;
  /** 后台任务条渲染（空数组=撤出） */
  updateBackgroundTasks: (items: readonly BackgroundTaskView[]) => void;
  /** 清空/切换会话：清两投影缓冲（防跨会话残留误吞/误拦；不碰 DOM bar，与原 reset 等价） */
  reset: () => void;
  /** 清理三条 bar DOM（chatView.dispose 统一调用，防测试跨用例 detached-node 泄漏） */
  dispose: () => void;
}

/**
 * 创建 StatusDock 挂载条容器。
 *
 * @param deps document / inputBar / setDockActive / registerDockEntry /
 *   appendInteractiveInput / postMessage
 */
export function createStatusBarsView(deps: StatusBarsViewDeps): StatusBarsView {
  // ─── 待发送区（pendingQueue）───
  let _pendingQueueBar: HTMLElement | null = null;
  /** 队列快照投影（diff 上一帧）：空队列也要落缓存，否则满员预检读到上一次残留长度 */
  let _pendingQueueItems: readonly string[] = [];
  /** 丢弃信号缓冲（pending_discarded 事件载荷暂存）：diff 分流的依据——
   *  消失条目命中缓冲 = 丢弃（不上屏）；未命中 = 消费（内核已落盘 → 上屏「你补充」行）。
   *  生命周期 = 一帧（宿主契约：信号后必跟新快照，随下帧 diff 消耗）；视图复位时清空。 */
  let _pendingDiscardedBuffer: string[] = [];

  function updatePendingQueue(items: readonly string[]): void {
    // —— 吸收时上屏：队列快照 diff（必须在缓存覆盖前取上一帧）——
    // 消失条目 = 上帧有、本帧无（内容可能重复，按出现次数消耗）；再扣除丢弃缓冲，
    // 剩余 = 被内核消费（appendUserMessage 已落盘）→ 按 prev 顺序逐条上屏「你补充」行。
    // ts 用检测时刻 ≈ 内核落盘时刻（与重放排序同相）；行形态复用 appendInteractiveInput
    // 过程条目行（与 thought/tool 同源同序），不进消息流、不打断正文单块续写。
    const prevItems = _pendingQueueItems;
    if (prevItems.length > 0) {
      const remain = new Map<string, number>();
      for (const t of items) remain.set(t, (remain.get(t) ?? 0) + 1);
      const gone: string[] = [];
      for (const t of prevItems) {
        const c = remain.get(t) ?? 0;
        if (c > 0) remain.set(t, c - 1);
        else gone.push(t);
      }
      for (const t of gone) {
        const bi = _pendingDiscardedBuffer.indexOf(t);
        if (bi >= 0) {
          _pendingDiscardedBuffer.splice(bi, 1); // 丢弃：缓冲消耗，不上屏
        } else {
          deps.appendInteractiveInput(t, new Date().toISOString(), 'supplement');
        }
      }
    }
    // 投影缓存先于一切：空队列也要落缓存，否则满员预检读到上一次的残留长度
    _pendingQueueItems = [...items];
    // 空态在懒创建之前返回（与 updateFileChanges 同范式）：dock 注册初值 active=false，
    // 若先创建再以空数组 setDockActive(false) 属状态未变 no-op，dock.resolve() 永不裁决该节点，
    // 裸插入的空条会永久可见且任何后续空投影都关不掉。未创建 = DOM 中无此条，无需撤出。
    if (items.length === 0) {
      if (_pendingQueueBar) deps.setDockActive('pendingQueue', false); // 显隐裁决归 StatusDock（SSOT）
      return;
    }
    if (!_pendingQueueBar) {
      // 懒创建：顶行（徽章 + 标题 + 清空按钮）+ 列表（每条可独立删除）
      // 计数为圆形徽章（视觉聚焦），结构保持轻量无重造
      _pendingQueueBar = deps.document.createElement('div');
      _pendingQueueBar.className = 'pending-queue-bar';
      _pendingQueueBar.innerHTML = `
        <div class="pending-queue-bar__head">
          <span class="pending-queue-bar__badge"></span>
          <span class="pending-queue-bar__label">${l10n.t('Pending')}</span>
          <span class="pending-queue-bar__hint">${l10n.t('Supplements are injected right after the current step')}</span>
          <button class="pending-queue-bar__clear" type="button" title="${l10n.t('Clear all')}" aria-label="${l10n.t('Clear all pending items')}"><span class="btn-icon" data-icon="close"></span></button>
        </div>
        <div class="pending-queue-bar__list"></div>
      `;
      deps.inputBar.parentNode?.insertBefore(_pendingQueueBar, deps.inputBar);
      // 本节点运行期创建 → 初始化时的 populateIcons（document.body）未覆盖 → 此处补填充 data-icon
      populateIcons(_pendingQueueBar);
      deps.registerDockEntry('pendingQueue', _pendingQueueBar);
      const clearBtn = _pendingQueueBar.querySelector('.pending-queue-bar__clear');
      clearBtn?.addEventListener('click', () => {
        // 清空全部 interject（宿主层 chatPanel 清 _pendingQueue 并 post 空队列通知）
        deps.postMessage({ type: 'clear_pending_queue' });
      });
    }
    // 顶部：计数徽章（圆形，数字）+ 标题
    const badgeEl = _pendingQueueBar.querySelector('.pending-queue-bar__badge')!;
    badgeEl.textContent = String(items.length);
    // 列表容器重建（每次全量重渲染，items.length 小时成本可忽略）
    const listEl = _pendingQueueBar.querySelector('.pending-queue-bar__list')!;
    listEl.innerHTML = '';
    items.forEach((text, idx) => {
      const row = deps.document.createElement('div');
      row.className = 'pending-queue-bar__item';
      // 序号（1. / 2. / 3.）
      const num = deps.document.createElement('span');
      num.className = 'pending-queue-bar__num';
      num.textContent = `${idx + 1}.`;
      // 文本（过长截断，title 悬停看全文）
      const preview = deps.document.createElement('span');
      preview.className = 'pending-queue-bar__text';
      preview.textContent = text.length > 100 ? text.slice(0, 100) + '…' : text;
      preview.title = text;
      // 单条删除按钮
      const delBtn = deps.document.createElement('button');
      delBtn.className = 'pending-queue-bar__item-del';
      delBtn.type = 'button';
      delBtn.title = l10n.t('Remove this item');
      // 图标语言唯一 = icons.ts 柔和线条 SVG（注意 × 兼作语义乘号，
      // 如「工具×3」——“乘号”与“关闭图标”须靠位置区分，不可机械替换）
      delBtn.innerHTML = getIconSvg('close', 10, 10);
      delBtn.addEventListener('click', () => {
        deps.postMessage({ type: 'remove_pending_item', index: idx });
      });
      row.append(num, preview, delBtn);
      listEl.appendChild(row);
    });
    deps.setDockActive('pendingQueue', true); // 显隐裁决归 StatusDock（SSOT）
  }

  // ─── 默认档排队区（queuedInputs，INPUT-DUAL-TRACK-1）───
  // 与上面的 pendingQueue 刻意分家（方案 F6）：那条渲染内核插话队列（写当前轮），
  // 这条渲染宿主会话级排队队列（当前轮收场后开新轮）。投影字段、撤回消息、dock id
  // 三条全分开，UI 控件可像这里一样复用，但 handler 绝不互指。
  let _queuedInputBar: HTMLElement | null = null;
  /** 排队投影条数（输入口满员预检读口；随每次 updateQueuedInputs 覆盖） */
  let _queuedInputCount = 0;

  function updateQueuedInputs(items: readonly QueuedInputView[], canSupplement: boolean): void {
    _queuedInputCount = items.length;
    // 空态在懒创建之前返回：先建再 setActive(false) 是状态未变 no-op，
    // dock.resolve() 永不裁决该节点 ⇒ 裸插入的空条永久可见且关不掉（同 pendingQueue 范式）。
    if (items.length === 0) {
      if (_queuedInputBar) deps.setDockActive('queuedInputs', false);
      return;
    }
    if (!_queuedInputBar) {
      _queuedInputBar = deps.document.createElement('div');
      _queuedInputBar.className = 'queued-input-bar';
      _queuedInputBar.innerHTML = `
        <div class="queued-input-bar__head">
          <span class="queued-input-bar__badge"></span>
          <span class="queued-input-bar__label">${l10n.t('Queued')}</span>
          <span class="queued-input-bar__hint">${l10n.t('Sent after this turn finishes')}</span>
          <button class="queued-input-bar__clear" type="button" title="${l10n.t('Clear all')}" aria-label="${l10n.t('Clear all queued messages')}"><span class="btn-icon" data-icon="close"></span></button>
        </div>
        <div class="queued-input-bar__list"></div>
      `;
      deps.inputBar.parentNode?.insertBefore(_queuedInputBar, deps.inputBar);
      populateIcons(_queuedInputBar); // 运行期创建节点不在初始化 populateIcons(document.body) 覆盖内
      deps.registerDockEntry('queuedInputs', _queuedInputBar);
      _queuedInputBar.querySelector('.queued-input-bar__clear')?.addEventListener('click', () => {
        deps.postMessage({ type: 'queued_input', action: 'clear' });
      });
    }
    const badgeEl = _queuedInputBar.querySelector('.queued-input-bar__badge')!;
    badgeEl.textContent = String(items.length);
    const listEl = _queuedInputBar.querySelector('.queued-input-bar__list')!;
    listEl.innerHTML = '';
    items.forEach((item, idx) => {
      const row = deps.document.createElement('div');
      row.className = 'queued-input-bar__item';
      const num = deps.document.createElement('span');
      num.className = 'queued-input-bar__num';
      num.textContent = `${idx + 1}.`;
      const preview = deps.document.createElement('span');
      preview.className = 'queued-input-bar__text';
      preview.textContent = item.text.length > 100 ? item.text.slice(0, 100) + '…' : item.text;
      preview.title = item.text;
      // 「补到本轮」= 归属改判的唯一入口：输入口只管排队，改主意在这里做。
      // 显隐吃宿主下发的 canSupplement（最近轮未收场 ∧ 非 ask/pause），不在 webview 复述判据。
      const supplementBtn = deps.document.createElement('button');
      supplementBtn.className = 'queued-input-bar__item-supplement';
      supplementBtn.type = 'button';
      supplementBtn.textContent = l10n.t('Supplement');
      supplementBtn.title = l10n.t('Write this into the current turn instead of waiting');
      supplementBtn.hidden = !canSupplement;
      supplementBtn.addEventListener('click', () => {
        deps.postMessage({ type: 'queued_input', action: 'supplement', index: idx });
      });
      const delBtn = deps.document.createElement('button');
      delBtn.className = 'queued-input-bar__item-del';
      delBtn.type = 'button';
      delBtn.title = l10n.t('Remove this item');
      delBtn.innerHTML = getIconSvg('close', 10, 10);
      delBtn.addEventListener('click', () => {
        // 乐观回填：投影自带 text，不等宿主回执新快照（协议注释契约）
        deps.restoreQueuedText(item.text);
        deps.postMessage({ type: 'queued_input', action: 'remove', index: idx });
      });
      row.append(num, preview, supplementBtn, delBtn);
      listEl.appendChild(row);
    });
    deps.setDockActive('queuedInputs', true); // 显隐裁决归 StatusDock（SSOT）
  }

  // ─── 文件改动常驻条（DIFF-1）───
  let _fileChangesBar: HTMLElement | null = null;
  /** 展开态：点标题行切换的行列表面板是否可见（视图级 UI 态，不进协议、不跨会话） */
  let _fileChangesExpanded = false;
  /** 展开态唯一写入点：布尔 + aria + DOM hidden 三处同写，禁散写（散写 = 三态漂移） */
  function setFileChangesExpanded(expanded: boolean): void {
    _fileChangesExpanded = expanded;
    if (!_fileChangesBar) return;
    const toggle = _fileChangesBar.querySelector('.file-changes-bar__toggle');
    const list = _fileChangesBar.querySelector('.file-changes-bar__list');
    toggle?.setAttribute('aria-expanded', String(expanded));
    // 鸭子判面：node + 显式 JSDOM 用例未把 HTMLElement 构造器挂到全局，不用 instanceof
    if (list && 'hidden' in list) list.hidden = !expanded;
  }
  /** document 委托：点面板之外 / Esc 收起。handler 存引用供 dispose 解绑（防跨用例残留）。 */
  const onDocClickOutside = (e: Event): void => {
    if (!_fileChangesExpanded || !_fileChangesBar) return;
    if (e.target && !_fileChangesBar.contains(e.target as Node)) setFileChangesExpanded(false);
  };
  const onDocEscape = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && _fileChangesExpanded) setFileChangesExpanded(false);
  };
  /**
   * 未确认文件改动常驻条（懒创建，与 pending-queue-bar 同范式：插在输入栏之前）
   *
   * 标题行的 badge + label 是**展开开关**：点一下展开/收起完整文件清单（OPEN-CHANGED-FILE-1），
   * 清单每行是 `open_changed_file` 上行按钮——webview 只把宿主下发的相对路径原样回传，
   * 不解析、不拼接；对拍与越界守卫全落宿主（与 workProjectionBridge 同构）。
   * 保留 `title = files.join('\n')` 作为 hover 兜底（展开态只是更快、可点击的入口，非替代）。
   *
   * 两个处置按钮**不自己实现逻辑**，只 postMessage 给宿主 → 宿主 executeCommand 复用已注册命令
   * （与文件内 CodeLens / 状态栏 QuickPick / 命令面板同一实现，SSOT，无第二份清理逻辑）。
   * 清单每行同样挂「确认 / 回退」两颗单文件按钮（带 path 走同一 type 分流），回退是写盘
   * 破坏性操作，宿主侧 RESTORE_FILE_COMMAND 自带 dirty 模态确认——webview 不做前置拦截。
   * 「全部回退」是破坏性操作，宿主侧必弹模态二次确认——webview 不做前置拦截（拦截逻辑只能落 host）。
   * 计数只在宿主推来 file_changes 时更新：**webview 不自维护副本**（真源 = 宿主 tracker）。
   */
  function updateFileChanges(files: readonly string[]): void {
    if (files.length === 0) {
      if (_fileChangesBar) deps.setDockActive('fileChanges', false); // 显隐裁决归 StatusDock（SSOT）
      // 空态立即收起 DOM（不只是布尔）：bar 此刻被 dock 收纳，重开时不闪旧面板
      setFileChangesExpanded(false);
      return;
    }
    if (!_fileChangesBar) {
      _fileChangesBar = deps.document.createElement('div');
      _fileChangesBar.className = 'file-changes-bar';
      _fileChangesBar.innerHTML = `
        <button class="file-changes-bar__toggle" type="button" aria-expanded="false" aria-controls="file-changes-list">
          <span class="file-changes-bar__badge"></span>
          <span class="file-changes-bar__label">${l10n.t('file(s) with unconfirmed changes')}</span>
        </button>
        <span class="file-changes-bar__spacer"></span>
        <button class="file-changes-bar__confirm" type="button" title="${l10n.t('Confirm all changes (clears this notice only; files are not modified)')}">${l10n.t('Confirm all')}</button>
        <button class="file-changes-bar__revert" type="button" title="${l10n.t('Revert all changes to before the agent ran (irreversible; asks for confirmation)')}">${l10n.t('Revert all')}</button>
        <div class="file-changes-bar__list" id="file-changes-list" hidden></div>
      `;
      deps.inputBar.parentNode?.insertBefore(_fileChangesBar, deps.inputBar);
      deps.registerDockEntry('fileChanges', _fileChangesBar);
      // document 委托只挂一次（懒创建）：Esc / 点面板外收起，dispose 时统一解绑
      deps.document.addEventListener('click', onDocClickOutside);
      deps.document.addEventListener('keydown', onDocEscape);
      // 标题行 = 展开开关（toggle 只切布尔，三态写入收敛到 setFileChangesExpanded）
      _fileChangesBar.querySelector('.file-changes-bar__toggle')?.addEventListener('click', () => {
        setFileChangesExpanded(!_fileChangesExpanded);
      });
      _fileChangesBar.querySelector('.file-changes-bar__confirm')?.addEventListener('click', () => {
        deps.postMessage({ type: 'confirm_all_file_changes' });
      });
      _fileChangesBar.querySelector('.file-changes-bar__revert')?.addEventListener('click', () => {
        deps.postMessage({ type: 'revert_all_file_changes' });
      });
    }
    const badge = _fileChangesBar.querySelector('.file-changes-bar__badge');
    if (badge) badge.textContent = String(files.length);
    // 悬停看完整文件清单（相对路径由宿主下发，webview 只展示不解析）——展开态的补充兜底，不删
    _fileChangesBar.title = files.join('\n');
    // 清单每行 = 一行容器：左侧文件名按钮（打开原文件）+ 右侧独立确认按钮（只清这一个文件的装饰）
    // 每次快照全量重建（路径是宿主真源，webview 不缓存）。button 不能嵌 button，故用 div 容器 +
    // 两个兄弟按钮；点确认按钮不会冒泡到文件名按钮（兄弟非父子），也不触发面板外的收起委托。
    const list = _fileChangesBar.querySelector('.file-changes-bar__list');
    if (list && 'hidden' in list) {
      list.innerHTML = '';
      for (const file of files) {
        const row = deps.document.createElement('div');
        row.className = 'file-changes-bar__row';

        const open = deps.document.createElement('button');
        open.className = 'file-changes-bar__file';
        open.type = 'button';
        open.title = file;
        open.textContent = file;
        open.addEventListener('click', () => {
          deps.postMessage({ type: 'open_changed_file', path: file });
        });

        const confirm = deps.document.createElement('button');
        confirm.className = 'file-changes-bar__file-confirm';
        confirm.type = 'button';
        confirm.title = l10n.t(
          'Confirm this file change (clears this notice only; file is not modified)',
        );
        confirm.textContent = l10n.t('Confirm');
        confirm.addEventListener('click', () => {
          deps.postMessage({ type: 'confirm_all_file_changes', path: file });
        });

        const revert = deps.document.createElement('button');
        revert.className = 'file-changes-bar__file-revert';
        revert.type = 'button';
        revert.title = l10n.t(
          'Revert this file to before the agent ran (irreversible; asks for confirmation)',
        );
        revert.textContent = l10n.t('Revert');
        revert.addEventListener('click', () => {
          deps.postMessage({ type: 'revert_all_file_changes', path: file });
        });

        row.appendChild(open);
        row.appendChild(confirm);
        row.appendChild(revert);
        list.appendChild(row);
      }
      list.hidden = !_fileChangesExpanded;
    }
    deps.setDockActive('fileChanges', true); // 显隐裁决归 StatusDock（SSOT）
  }

  // ─── 后台任务条（CMD-1 阶段 2 · 方案-后台任务可见性与kill入口-20261004.md）───
  let _backgroundBar: HTMLElement | null = null;
  /**
   * 后台命令任务条（懒创建，与 pending-queue-bar 同范式）
   *
   * **webview 零自维护副本**：任务列表与状态标签（`statusLabel`，extension 侧按**宿主自持
   * 词表**填充后下发，SSOT-OWNERSHIP-1）全部来自快照，webview 只做「取数 → 渲染」。
   * 状态文案不下发枚举再在 webview 自转（那要建第二套词表 = 双源漂移）。
   *
   * 「终止」按钮**不自己实现终止**：只 `postMessage` 回宿主（杀进程是宿主侧能力，
   * 且内核按 Agent 实例隔离——同 `confirm_all_file_changes` 的「拦截/执行只能落 host」定案）。
   *
   * 刻意不做：批量「全部终止」——破坏性批量操作，且内核只提供单任务 `kill`，超出本缺口。
   */
  function updateBackgroundTasks(items: readonly BackgroundTaskView[]): void {
    if (items.length === 0) {
      if (_backgroundBar) deps.setDockActive('background', false); // 显隐裁决归 StatusDock（SSOT）
      return;
    }
    if (!_backgroundBar) {
      _backgroundBar = deps.document.createElement('div');
      _backgroundBar.className = 'background-tasks-bar';
      _backgroundBar.innerHTML = `
        <div class="background-tasks-bar__head">
          <span class="background-tasks-bar__badge"></span>
          <span class="background-tasks-bar__label">${l10n.t('Background tasks')}</span>
        </div>
        <div class="background-tasks-bar__list"></div>
      `;
      deps.inputBar.parentNode?.insertBefore(_backgroundBar, deps.inputBar);
      deps.registerDockEntry('background', _backgroundBar);
    }
    const badge = _backgroundBar.querySelector('.background-tasks-bar__badge');
    if (badge) badge.textContent = String(items.length);
    // 列表容器全量重建（条数是个位数，成本可忽略）
    const listEl = _backgroundBar.querySelector('.background-tasks-bar__list')!;
    listEl.innerHTML = '';
    for (const task of items) {
      const row = deps.document.createElement('div');
      row.className = 'background-tasks-bar__item';
      // 命令原文（过长截断，title 悬停看全文）——不解析、不改写
      const text = deps.document.createElement('span');
      text.className = 'background-tasks-bar__text';
      text.textContent =
        task.command.length > 100 ? `${task.command.slice(0, 100)}…` : task.command;
      text.title = task.command;
      const status = deps.document.createElement('span');
      // 状态色按内核值域映射（running/completed/其余终态），文案仍用 extension 下发的 statusLabel
      const statusClass =
        task.status === 'running'
          ? 'is-running'
          : task.status === 'completed'
            ? 'is-completed'
            : 'is-ended';
      status.className = `background-tasks-bar__status ${statusClass}`;
      status.textContent = task.statusLabel;
      row.append(text, status);
      // 终态行不给「终止」按钮：已结束的任务点终止 → 宿主 kill 返回 null（按「已终结」处理），
      // 按钮留着即「点了没反应」的僵尸交互
      if (task.status === 'running') {
        const killBtn = deps.document.createElement('button');
        killBtn.className = 'background-tasks-bar__kill';
        killBtn.type = 'button';
        killBtn.textContent = l10n.t('Stop');
        killBtn.title = l10n.t('Stop this background command');
        killBtn.addEventListener('click', () => {
          deps.postMessage({ type: 'background_kill', taskId: task.taskId });
        });
        row.appendChild(killBtn);
      } else {
        // 终态行给 `×` 收起。⚠️ running 行**刻意不给收起**：进程在跑必须始终可见
        //（这正是本缺口最初的样子：「派了人出去办事，却不知道他还在不在」）。
        // 收起只对已结束的行开放，且**只关掉「眼睛」**——任务与输出仍在宿主侧，
        // `kill_command` 随时可取回（可逆 > 不可逆）。
        const dismissBtn = deps.document.createElement('button');
        dismissBtn.className = 'background-tasks-bar__dismiss';
        dismissBtn.type = 'button';
        dismissBtn.textContent = '×';
        dismissBtn.title = l10n.t(
          'Dismiss from list (process keeps running; output remains retrievable)',
        );
        dismissBtn.setAttribute('aria-label', l10n.t('Dismiss this background task'));
        dismissBtn.addEventListener('click', () => {
          deps.postMessage({
            type: 'background_kill',
            taskId: task.taskId,
            reason: 'dismiss',
          });
        });
        row.appendChild(dismissBtn);
      }
      listEl.appendChild(row);
    }
    deps.setDockActive('background', true); // 显隐裁决归 StatusDock（SSOT）
  }

  // ── 窄接口（含跨触点面）──

  return {
    updateQueuedInputs,
    updatePendingQueue,
    pushDiscarded: (items: readonly string[]) => {
      // 插话丢弃信号：压入缓冲，随下一帧队列快照 diff 消耗（消失条目命中缓冲 = 丢弃不上屏）。
      // 时序契约：宿主保证本事件先于携带新快照的 turn_update 到达（postMessage FIFO）。
      _pendingDiscardedBuffer.push(...items);
    },
    getPendingCount: () => _pendingQueueItems.length,
    getQueuedCount: () => _queuedInputCount,
    updateFileChanges,
    updateBackgroundTasks,
    /** 清空/切换会话：清两投影缓冲（防跨会话残留误吞/误拦 sendMessage 预检）。
     *  不碰 DOM bar——与原 reset 直清数组等价，bar 显隐由下次 update 或会话 DOM 重建接管。 */
    reset: () => {
      _pendingQueueItems = [];
      _pendingDiscardedBuffer = [];
      _queuedInputCount = 0;
      // 展开态是视图级 UI 态、不跨会话：下次 update 会按此值重建列表 hidden。
      // 这里只归零布尔不碰 DOM——bar 本身由下次 update 或会话 DOM 重建接管（与原 reset 同范式）。
      _fileChangesExpanded = false;
    },
    /** 清理三条 bar DOM（chatView.dispose 统一调用；原域内状态随域收口清理面） */
    dispose: () => {
      deps.document.removeEventListener('click', onDocClickOutside);
      deps.document.removeEventListener('keydown', onDocEscape);
      for (const bar of [_queuedInputBar, _pendingQueueBar, _fileChangesBar, _backgroundBar]) {
        bar?.parentNode?.removeChild(bar);
      }
      _queuedInputBar = null;
      _pendingQueueBar = null;
      _fileChangesBar = null;
      _backgroundBar = null;
      _pendingQueueItems = [];
      _pendingDiscardedBuffer = [];
      _queuedInputCount = 0;
      _fileChangesExpanded = false;
    },
  };
}

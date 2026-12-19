/**
 * askDockView — 问答复用条（输入区上方固定槽，ASK-DOCK-1 域外置）
 *
 * 域职责：把内核 `ask_user` 的批量提问渲染成输入区正上方的固定槽——
 * 「逐题作答（点选 / 底部输入框）→ 可来回改选 → 一次性提交」。
 * 单问与多问共用一套形态：单问不出选项卡（退化即多问的 n=1），多问出 1..n 可切换页签。
 *
 * **与旧 `askInlineView` 的结构差异（为什么搬出消息流）**：旧卡挂在 `#messages` 当轮链末位，
 * 而 `#messages` 是滚动容器——交互面挂进滚动容器，题多时提交按钮会滚出视野，
 * 且与底座 `#clarifyBar` 兜底形成第二个实例。本域固定在输入区上方（与审批卡同层），
 * 不随消息滚动，不再需要第二个实例与兜底条。
 *
 * **边界**：只持本批题面与逐题答案；**不**判会话相位、**不**写消息流、**不**决定提交后如何续跑——
 * 提交 / 跳过 / 等待态 / composer 作答态全部由调用方以回调注入。
 *
 * **文本入口单一（不新增第二个输入框）**：本域不建输入框。自由输入一律走底部 composer，
 * 本域只声明「本题是否接受自由输入」并收下调用方转来的文本（`acceptComposerText`）。
 *
 * 文案：本域自有按钮/提示经 `l10n.t` 解析；提问正文与选项来自内核，原样上屏。
 *
 * @module askDockView
 */

import * as l10n from '@vscode/l10n';
import type { PendingQuestionDto } from '../../shared/protocol.js';

/** 当前题的作答态快照（调用方据此同步 composer 与发送键语义） */
export interface AskFocusState {
  /** 当前题下标（0 起） */
  index: number;
  /** 本批题数 */
  total: number;
  /** 当前题题面（composer placeholder 用） */
  question: string;
  /** 当前题是否接受自由输入（无选项恒可；有选项须 allowCustom === true） */
  allowsCustom: boolean;
  /** 是否已全部作答（composer 的空提交此时 = 一次性提交） */
  allAnswered: boolean;
  /** 已作答题数 */
  answered: number;
}

/** 复用条依赖（DOM 槽 + 四个回流回调） */
export interface AskDockViewDeps {
  /** webview 文档对象（构造子树的唯一入口） */
  document: Document;
  /** 固定槽元素（静态骨架内的 `#askDock`，显隐由本域单点裁决） */
  root: HTMLElement;
  /** 进入「等待输入」光标态（ask 预检停顿） */
  markWaitingInput: () => void;
  /** 提交聚合回答（按提问顺序原样回传，未答位空串） */
  onSubmit: (answers: string[]) => void;
  /** 跳过本轮（放弃作答并停止本 turn） */
  onSkip: () => void;
  /** 进入当前题 / 批次结束（`null`）时回调——composer 作答态的唯一驱动 */
  onFocusChange: (state: AskFocusState | null) => void;
}

/** 复用条窄接口：chatView 仅经此驱动 */
export interface AskDockView {
  /** 渲染（或就地更新）本批提问 */
  render(questions: PendingQuestionDto[]): void;
  /** 清空并收起（幂等；非激活态调用为 no-op，不触发 `onFocusChange`） */
  clear(): void;
  /** 是否处于作答期 */
  isActive(): boolean;
  /** 当前题是否接受自由输入（composer 可编辑判据） */
  acceptsCustom(): boolean;
  /**
   * 收下 composer 提交的文本
   *
   * @returns `true` = 已消费（调用方不得再走发送路径）；`false` = 本题不接受文本 / 空文本且未答完
   */
  acceptComposerText(text: string): boolean;
}

/** 单题题面 + 逐题答案的真源形态（渲染重置时保留同批已填答案） */
interface AskItem {
  question: string;
  options: string[];
  allowCustom: boolean;
  answer: string;
}

/** 本题是否接受自由输入：无选项 ⇒ 只能自由输入；有选项 ⇒ 仅显式允许 */
function acceptsCustom(q: AskItem): boolean {
  return q.options.length === 0 || q.allowCustom;
}

export function createAskDockView(deps: AskDockViewDeps): AskDockView {
  const { document, root, markWaitingInput, onSubmit, onSkip, onFocusChange } = deps;

  let items: AskItem[] = [];
  let current = 0;
  let active = false;
  // 提交按钮与提示是跨次渲染复用的节点引用（sync 时只改文案/禁用态）
  let submitBtn: HTMLButtonElement | null = null;
  let titleEl: HTMLElement | null = null;
  let hintEl: HTMLElement | null = null;
  let tabsEl: HTMLElement | null = null;
  let panelsEl: HTMLElement | null = null;

  function answeredCount(): number {
    return items.filter((it) => it.answer.trim().length > 0).length;
  }

  function allAnswered(): boolean {
    return items.length > 0 && answeredCount() === items.length;
  }

  function focusState(): AskFocusState | null {
    const it = items[current];
    if (!active || !it) return null;
    return {
      index: current,
      total: items.length,
      question: it.question,
      allowsCustom: acceptsCustom(it),
      allAnswered: allAnswered(),
      answered: answeredCount(),
    };
  }

  /** 逐题答案写入的唯一入口（点选与 composer 文本同源，避免两条写路径分叉） */
  function setAnswer(index: number, value: string): void {
    const it = items[index];
    if (!it) return;
    it.answer = value;
    // 页签的「已答」标记与提交按钮文案都从这里一次同步
    syncChrome();
  }

  /** 页签 / 面板 / 提交按钮 / 提示的显示态同步（不改 DOM 结构） */
  function syncChrome(): void {
    if (tabsEl) {
      tabsEl.querySelectorAll<HTMLElement>('.ask-dock__tab').forEach((tab, i) => {
        tab.classList.toggle('is-active', i === current);
        tab.classList.toggle('is-answered', Boolean(items[i]?.answer.trim()));
        tab.setAttribute('aria-selected', String(i === current));
      });
    }
    if (panelsEl) {
      panelsEl.querySelectorAll<HTMLElement>('.ask-dock__item').forEach((item, i) => {
        item.hidden = i !== current;
      });
      // 当前题的选项高亮：答案可能来自 composer 文本（与某选项完全一致时也应亮）
      const it = items[current];
      panelsEl.querySelectorAll<HTMLElement>('.ask-dock__item').forEach((item, i) => {
        item.querySelectorAll<HTMLElement>('.ask-dock__opt').forEach((opt) => {
          opt.classList.toggle('is-selected', i === current && opt.dataset.value === it?.answer);
        });
      });
    }
    if (titleEl) {
      titleEl.textContent =
        items.length > 1
          ? l10n.t(
              'The assistant is waiting for your answers ({0}/{1})',
              String(current + 1),
              String(items.length),
            )
          : l10n.t('The assistant is waiting for your answer');
    }
    if (submitBtn) {
      const answered = answeredCount();
      const missing = items.length - answered;
      submitBtn.disabled = answered === 0;
      // 只在「已答一部分」时喊未答：0 答时按钮 disabled，喊「还有 N 题未答」是空指针式提示
      submitBtn.textContent =
        items.length > 1 && answered > 0 && missing > 0
          ? l10n.t('Submit ({0} unanswered, marked unanswered)', String(missing))
          : items.length > 1
            ? l10n.t('Submit all answers')
            : l10n.t('Submit answer');
    }
    if (hintEl) {
      const it = items[current];
      hintEl.textContent = !it
        ? ''
        : acceptsCustom(it)
          ? l10n.t('Type in the box below, or pick an option')
          : l10n.t('This question is answered by picking an option');
    }
  }

  function notify(): void {
    onFocusChange(focusState());
  }

  /** 切到某题（页签点击 / 回车跳转的唯一入口） */
  function goTo(index: number): void {
    if (!active || index < 0 || index >= items.length || index === current) {
      syncChrome();
      return;
    }
    current = index;
    syncChrome();
    notify();
  }

  /** 跳到当前题之后第一个未答题（循环一圈） */
  function goNextUnanswered(): void {
    for (let step = 1; step <= items.length; step += 1) {
      const i = (current + step) % items.length;
      if (!items[i].answer.trim()) {
        goTo(i);
        return;
      }
    }
    // 全部已答：停在原题（提交由「空文本 + 全答完」或提交按钮承担）
    syncChrome();
    notify();
  }

  function submit(): void {
    // 🔴 位次不变量：按提问顺序原样提交，未答位传空串。压掉空位 ⇒ 其后答案整体前移 ⇒
    // 宿主按位回填时「答第 2 题的文本」落到第 1 题头上（错位根因）。
    // 「未答」不是错误态：内核把空串归一为 `[ASK_ABORTED]` 占位，并在盘上落 unanswered 行。
    const answers = items.map((it) => it.answer.trim());
    clear();
    onSubmit(answers);
  }

  function clear(): void {
    if (!active) return;
    active = false;
    items = [];
    current = 0;
    submitBtn = null;
    titleEl = null;
    hintEl = null;
    tabsEl = null;
    panelsEl = null;
    root.textContent = '';
    root.hidden = true;
    onFocusChange(null);
  }

  function buildTabs(): HTMLElement {
    const tabs = document.createElement('div');
    tabs.className = 'ask-dock__tabs';
    tabs.setAttribute('role', 'tablist');
    items.forEach((it, i) => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'ask-dock__tab';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', `askDockPanel${i}`);
      tab.textContent = String(i + 1);
      tab.title = it.question;
      tab.addEventListener('click', () => goTo(i));
      tabs.appendChild(tab);
    });
    // 键盘可达：←/→ 切页签（与 role=tablist 的常用预期一致）
    tabs.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const delta = e.key === 'ArrowRight' ? 1 : -1;
      goTo((current + delta + items.length) % items.length);
      tabs.querySelectorAll<HTMLElement>('.ask-dock__tab')[current]?.focus();
    });
    return tabs;
  }

  function buildPanel(it: AskItem, index: number): HTMLElement {
    const panel = document.createElement('div');
    panel.className = 'ask-dock__item';
    panel.id = `askDockPanel${index}`;
    panel.setAttribute('role', 'tabpanel');
    const q = document.createElement('div');
    q.className = 'ask-dock__q';
    q.textContent = it.question; // textContent 防注入
    panel.appendChild(q);
    if (it.options.length > 0) {
      const opts = document.createElement('div');
      opts.className = 'ask-dock__opts';
      for (const opt of it.options) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ask-dock__opt';
        b.dataset.value = opt;
        b.textContent = opt;
        // 点选只记本答案（可再点改选），不立即提交——全部答完走一次性提交
        b.addEventListener('click', () => setAnswer(index, opt));
        opts.appendChild(b);
      }
      panel.appendChild(opts);
    }
    return panel;
  }

  function render(questions: PendingQuestionDto[]): void {
    const next: AskItem[] = questions.map((q) => ({
      question: q.question,
      options: [...(q.options ?? [])],
      allowCustom: q.allowCustom === true,
      answer: '',
    }));
    // 同批重推（turn_update 重投影）保留已填答案：题面逐字相同才算同批
    const sameBatch =
      active &&
      next.length === items.length &&
      next.every((it, i) => it.question === items[i].question);
    if (sameBatch) {
      next.forEach((it, i) => {
        it.answer = items[i].answer;
      });
    } else {
      current = 0;
    }
    items = next;
    if (items.length === 0) {
      clear();
      return;
    }
    current = Math.min(current, items.length - 1);
    active = true;

    // 光标挂起态「等待输入」：ask 期底部不出现「复制+时间」操作栏
    markWaitingInput();

    root.textContent = '';
    const head = document.createElement('div');
    head.className = 'ask-dock__head';
    titleEl = document.createElement('span');
    titleEl.className = 'ask-dock__title';
    head.appendChild(titleEl);
    // 停止能力:旧实现靠发送键的 ■（stop）承担；本形态把 ■ 槽让给「提交」，
    // 故停止必须在这里有一个常驻、低对比但不隐蔽的出口（ADR-037 不带伤要求）
    const skip = document.createElement('button');
    skip.type = 'button';
    skip.className = 'ask-dock__skip';
    skip.textContent = l10n.t('Skip and stop');
    skip.title = l10n.t('Stop this turn without answering');
    skip.addEventListener('click', onSkip);
    head.appendChild(skip);
    root.appendChild(head);

    if (items.length > 1) {
      tabsEl = buildTabs();
      root.appendChild(tabsEl);
    }
    panelsEl = document.createElement('div');
    panelsEl.className = 'ask-dock__panels';
    items.forEach((it, i) => panelsEl?.appendChild(buildPanel(it, i)));
    root.appendChild(panelsEl);

    const foot = document.createElement('div');
    foot.className = 'ask-dock__foot';
    hintEl = document.createElement('span');
    hintEl.className = 'ask-dock__hint';
    foot.appendChild(hintEl);
    submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'ask-dock__submit';
    submitBtn.addEventListener('click', submit);
    foot.appendChild(submitBtn);
    root.appendChild(foot);

    root.hidden = false;
    syncChrome();
    notify();
  }

  function acceptComposerText(text: string): boolean {
    if (!active) return false;
    const value = text.trim();
    const it = items[current];
    if (!it) return false;
    if (value) {
      // 有字：记为当前题答案（改选/改答案同一路径），然后跳下一未答
      if (!acceptsCustom(it)) return false;
      setAnswer(current, value);
      goNextUnanswered();
      return true;
    }
    // 空字：只有「已全部作答」时空提交才有意义（= 一次性提交）
    if (allAnswered()) {
      submit();
      return true;
    }
    return false;
  }

  return {
    render,
    clear,
    isActive: () => active,
    acceptsCustom: () => {
      const it = items[current];
      return active && Boolean(it) && acceptsCustom(it);
    },
    acceptComposerText,
  };
}

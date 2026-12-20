/**
 * askDockView — 提问区（输入卡片的顶段，ASK-DOCK-2 同体卡）
 *
 * 域职责：把内核 `ask_user` 的批量提问渲染成**输入卡片内部**的一段——
 * 「题干 + 选项行 → 点选项只是把答案预填进底部输入框 → 回车/发送即提交」。
 *
 * **形态宪法（ASK-DOCK-2，取代 ASK-DOCK-1 的独立条）**：提问面与输入框是**同一张卡**。
 * `#askDock` 是 `#inputWrap` 的子节点，自身无边框/圆角/底色，只用一条极淡分隔线把
 * 「问题」和「作答行」分开。理由：提问期用户要做的事只有一件——在输入框里写答案；
 * 把它做成第二张卡，就等于宣称「这里有两个东西要操作」，于是必然长出第二套提交手势。
 *
 * **四条不变量**（自然生长 / 不带伤，改本文件前先读）：
 * 1. 一个容器：本域不再自带视觉盒，视觉只由 `#inputWrap` 提供（见 chatStyles 同段注释）。
 * 2. 一个手势：提交 = 输入框的发送键（矩阵在 turnUiState.deriveButtonSemantics）。
 *    本域**不建提交按钮**——同一动作两个入口，用户会问「点哪个」。
 * 3. 选项 = 预填：点选项把标签写进输入框（可改再发），不是平行的「已选中」状态。
 *    单源：答案真源永远是输入框里的文本，本域只按题暂存草稿（多题切页签用）。
 *    再点同一条 = 撤销（draft 清空）；「这是选的、不是你打的」由 `isPicked()` 交给调用方上标记。
 * 4. 按题退场：`×` 关的是这道题（tooltip 明写「跳过并停止本轮」）——同一时刻只有一题时，
 *    两者同义；多题批次下它仍等于放弃整批（内核按位回填，不做部分提交）。
 *
 * **边界**：只持本批题面与逐题草稿；**不**判会话相位、**不**写消息流、**不**决定提交后如何续跑——
 * 预填 / 提交 / 跳过 / 等待态 / composer 作答态全部由调用方以回调注入。
 *
 * **文本入口单一**：本域不建输入框；自由输入一律走底部 composer，本域只声明
 * 「本题是否接受自由输入」并通过 `onPrefill` 把选中项写回输入框。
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
  /** 当前题是否带选项（占位文字据此区分「点选或自写」与「只能自写」） */
  hasOptions: boolean;
}

/** 提问区依赖（DOM 槽 + 五个回流回调） */
export interface AskDockViewDeps {
  /** webview 文档对象（构造子树的唯一入口） */
  document: Document;
  /** 固定槽元素（静态骨架内 `#inputWrap` 的 `#askDock`，显隐由本域单点裁决） */
  root: HTMLElement;
  /** 进入「等待输入」光标态（ask 预检停顿） */
  markWaitingInput: () => void;
  /** 提交聚合回答（按提问顺序原样回传，未答位空串） */
  onSubmit: (answers: string[]) => void;
  /** 跳过本轮（放弃作答并停止本 turn）——`×` 的唯一动作 */
  onSkip: () => void;
  /** 把文本写进底部输入框（点选项预填 / 换题还原草稿） */
  onPrefill: (text: string) => void;
  /**
   * 把焦点与光标交到输入框末尾（点选项之后）
   *
   * 理由：点选项时焦点落在选项按钮上，用户紧接着按回车等于「再点一次这个选项」，
   * 单一手势会在第一个动作后失效。预填完把手上交给输入框，回车才落到发送键。
   */
  focusInput: () => void;
  /** 进入当前题 / 批次结束（`null`）时回调——composer 作答态的唯一驱动 */
  onFocusChange: (state: AskFocusState | null) => void;
}

/** 提问区窄接口：chatView 仅经此驱动 */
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
   * 当前答案是否就是某条选项（= 预填进来的，不是用户手打的）
   *
   * 调用方据此给输入框加「来自选项」标记：预填进来的整段文字与手写文字同色时，
   * 用户读到的是「框里怎么有一段陌生的字」，而不是「我已经选了第 2 条」。
   * 判据与选中态同源（草稿逐字等于某条选项），所以手改即自动脱落。
   */
  isPicked(): boolean;
  /**
   * 收下输入框里的草稿（每次 input 事件）
   *
   * 只做两件事：写回本题草稿、按「是否仍等于选项标签」重算选中态。
   * 不派发 `onFocusChange`——占位文字与按钮可用态只随「输入有无」变，那由 composer 自己看。
   */
  noteDraft(text: string): void;
  /**
   * 提交当前题答案（发送键 / 回车落到这里）
   *
   * @returns `true` = 已消费（记入本题；答完即提交，否则跳下一未答题）；`false` = 空文本 / 非作答期
   */
  submitDraft(text: string): boolean;
}

/** 单题题面 + 逐题草稿的真源形态（渲染重置时保留同批已填草稿） */
interface AskItem {
  question: string;
  options: string[];
  allowCustom: boolean;
  draft: string;
}

/** 本题是否接受自由输入：无选项 ⇒ 只能自由输入；有选项 ⇒ 仅显式允许 */
function acceptsCustom(q: AskItem): boolean {
  return q.options.length === 0 || q.allowCustom;
}

export function createAskDockView(deps: AskDockViewDeps): AskDockView {
  const {
    document,
    root,
    markWaitingInput,
    onSubmit,
    onSkip,
    onPrefill,
    focusInput,
    onFocusChange,
  } = deps;

  let items: AskItem[] = [];
  let current = 0;
  let active = false;
  // 换题/重渲染时同步的节点引用（sync 时只改 class，不重建 DOM）
  let tabsEl: HTMLElement | null = null;
  let panelsEl: HTMLElement | null = null;
  let qEl: HTMLElement | null = null;
  let commitEl: HTMLButtonElement | null = null;

  function answeredCount(): number {
    return items.filter((it) => it.draft.trim().length > 0).length;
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
      hasOptions: it.options.length > 0,
    };
  }

  /** 选中态的唯一判据：草稿与选项标签逐字相同（手改后自动脱落，无需另记 chosenOption） */
  function syncSelection(): void {
    if (!panelsEl) return;
    const answer = items[current]?.draft ?? '';
    panelsEl.querySelectorAll<HTMLElement>('.ask-dock__item').forEach((item, i) => {
      item.hidden = i !== current;
      item.querySelectorAll<HTMLElement>('.ask-dock__opt').forEach((opt) => {
        opt.classList.toggle('is-selected', i === current && opt.dataset.value === answer);
        opt.setAttribute('aria-pressed', String(i === current && opt.dataset.value === answer));
      });
    });
  }

  function syncChrome(): void {
    if (qEl) qEl.textContent = items[current]?.question ?? '';
    if (tabsEl) {
      tabsEl.querySelectorAll<HTMLElement>('.ask-dock__tab').forEach((tab, i) => {
        tab.classList.toggle('is-active', i === current);
        tab.classList.toggle('is-answered', Boolean(items[i]?.draft.trim()));
        tab.setAttribute('aria-selected', String(i === current));
      });
    }
    syncSelection();
    // 多题批次的收尾入口（单题永不出现）：本题提交后会自动跳下一未答；只想交已答部分时，
    // 需要一台「就到这里」的收尾键——它与发送键是同一个动作（submit），不是第二套手势。
    // 出现条件极窄：多题 + 已答 ≥1 + 未答完（全答完会自动提交，无需此键）。
    if (commitEl) {
      commitEl.hidden = !(items.length > 1 && answeredCount() > 0 && !allAnswered());
    }
  }

  function notify(): void {
    onFocusChange(focusState());
  }

  /** 切到某题：草稿随人走（输入框就地还原该题草稿，不留上一题的文字） */
  function goTo(index: number): void {
    if (!active || index < 0 || index >= items.length) return;
    if (index === current) {
      syncChrome();
      return;
    }
    current = index;
    syncChrome();
    onPrefill(items[current].draft);
    notify();
  }

  /** 跳到当前题之后第一个未答题（循环一圈） */
  function goNextUnanswered(): void {
    for (let step = 1; step <= items.length; step += 1) {
      const i = (current + step) % items.length;
      if (!items[i].draft.trim()) {
        goTo(i);
        return;
      }
    }
    // 全部已答：停在原题（提交由「最后一题提交」承担，本函数不该被走到）
    syncChrome();
    notify();
  }

  function submit(): void {
    // 🔴 位次不变量：按提问顺序原样提交，未答位传空串。压掉空位 ⇒ 其后答案整体前移 ⇒
    // 宿主按位回填时「答第 2 题的文本」落到第 1 题头上（错位根因）。
    // 「未答」不是错误态：内核把空串归一为 `[ASK_ABORTED]` 占位，并在盘上落 unanswered 行。
    const answers = items.map((it) => it.draft.trim());
    clear();
    onSubmit(answers);
  }

  function clear(): void {
    if (!active) return;
    active = false;
    items = [];
    current = 0;
    tabsEl = null;
    panelsEl = null;
    qEl = null;
    commitEl = null;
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
    if (it.options.length > 0) {
      const opts = document.createElement('div');
      opts.className = 'ask-dock__opts';
      it.options.forEach((opt, optIndex) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ask-dock__opt';
        b.dataset.value = opt;
        b.setAttribute('aria-pressed', 'false');
        const num = document.createElement('span');
        num.className = 'ask-dock__opt-num';
        num.textContent = String(optIndex + 1);
        const label = document.createElement('span');
        label.className = 'ask-dock__opt-label';
        label.textContent = opt; // textContent 防注入
        b.append(num, label);
        // 点选 = 预填进输入框（可改再发），**不提交**：提交手势只有一个（输入框发送键）。
        // 再点同一条 = 撤销本题选择（toggle，与手机端 ChoiceChip 的再次点击同义）：
        // 没有 toggle 时，想撤掉已选项只能手动删字——一条 30 字的选项，删字比点一下贵得多。
        b.addEventListener('click', () => {
          if (!active || index !== current) return;
          const picked = items[index].draft === opt;
          items[index].draft = picked ? '' : opt;
          onPrefill(picked ? '' : opt);
          syncChrome();
          // 预填完把手上交给输入框：否则焦点留在选项上，用户回车 = 再点一次选项
          focusInput();
        });
        opts.appendChild(b);
      });
      panel.appendChild(opts);
    }
    return panel;
  }

  function render(questions: PendingQuestionDto[]): void {
    const next: AskItem[] = questions.map((q) => ({
      question: q.question,
      options: [...(q.options ?? [])],
      allowCustom: q.allowCustom === true,
      draft: '',
    }));
    // 同批重推（turn_update 重投影）保留已填草稿：题面逐字相同才算同批
    const sameBatch =
      active &&
      next.length === items.length &&
      next.every((it, i) => it.question === items[i].question);
    if (sameBatch) {
      next.forEach((it, i) => {
        it.draft = items[i].draft;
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
    // 题干即标题（不再叠一层「助手在等你的回答」——位置已经说明谁在等）
    const q = document.createElement('div');
    q.className = 'ask-dock__q';
    q.textContent = items[current].question;
    head.appendChild(q);
    // 退场：一个安静的 ×。tooltip 明写它停的是整轮提问（同批次多题时不做部分提交）
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'ask-dock__close';
    close.textContent = '×';
    close.title = l10n.t('Stop this turn without answering');
    close.setAttribute('aria-label', l10n.t('Skip and stop'));
    close.addEventListener('click', onSkip);
    head.appendChild(close);
    root.appendChild(head);

    if (items.length > 1) {
      tabsEl = buildTabs();
      commitEl = document.createElement('button');
      commitEl.type = 'button';
      commitEl.className = 'ask-dock__commit';
      commitEl.textContent = l10n.t('Submit answered');
      commitEl.title = l10n.t('Submit the answers you have and mark the rest unanswered');
      commitEl.addEventListener('click', submit);
      tabsEl.appendChild(commitEl);
      root.appendChild(tabsEl);
    }
    panelsEl = document.createElement('div');
    panelsEl.className = 'ask-dock__panels';
    items.forEach((it, i) => panelsEl?.appendChild(buildPanel(it, i)));
    root.appendChild(panelsEl);

    qEl = q;
    root.hidden = false;
    syncChrome();
    notify();
  }

  function noteDraft(text: string): void {
    if (!active) return;
    const it = items[current];
    if (!it) return;
    it.draft = text;
    syncSelection();
  }

  function submitDraft(text: string): boolean {
    if (!active) return false;
    const value = text.trim();
    const it = items[current];
    if (!it || !value) return false;
    // 有选项且不允许自由输入时，唯一合法来源是点选预填；文本与任何选项都对不上 ⇒ 不接受
    if (!acceptsCustom(it) && !it.options.includes(value)) return false;
    it.draft = value;
    if (allAnswered()) {
      submit();
      return true;
    }
    goNextUnanswered();
    return true;
  }

  return {
    render,
    clear,
    isActive: () => active,
    acceptsCustom: () => {
      const it = items[current];
      return active && Boolean(it) && acceptsCustom(it);
    },
    isPicked: () => {
      const it = items[current];
      if (!active || !it) return false;
      return it.draft.length > 0 && it.options.includes(it.draft);
    },
    noteDraft,
    submitDraft,
  };
}

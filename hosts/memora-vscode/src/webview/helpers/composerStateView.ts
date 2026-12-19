/**
 * composerStateView — 输入区（composer）呈现层：按钮语义 + 作答态 + 占位文字
 *
 * 域职责：把「会话状态 / 输入内容 / ask 作答态」三份自变量投影到输入区 DOM 上，
 * 一处分派：暂停键可见性与图标、发送键文案与可用态、润色键可用态、输入框只读/字数上限/占位文字。
 *
 * **为什么外置**：这三件事原先散在 chatView.ts 的 5 个函数里（`applySkeletonState` /
 * `syncButtonSemantics` / `currentButtonSemantics` / `applyButtonSemantics` / `syncSendEnabled`），
 * 且 chatView 已顶到 max-lines 闸门（2600 行零余量）。ASK-DOCK-1 要给输入区加「作答态」，
 * 按「不带伤」纪律先把这个族整体搬出，再在其中生长，不在原地继续堆。
 *
 * **边界**：不持有会话相位（`SkeletonState` 由调用方 `syncState` 喂入，本层只存最近一份用于
 * 重算）；不读协议、不发消息；矩阵本体仍是 `helpers/turnUiState.ts` 的纯函数。
 *
 * @module composerStateView
 */

import * as l10n from '@vscode/l10n';
import { MAX_ASK_ANSWER_CHARS, MAX_INPUT_CHARS } from '../../shared/constants.js';
import type { UiForm } from '../../shared/protocol.js';
import { deriveButtonSemantics, type ButtonSemantics, type SkeletonState } from './turnUiState.js';

/** 当前题的作答态（与 `askDockView.AskFocusState` 同形；此处只声明消费到的最小字段） */
export interface ComposerAskFocus {
  index: number;
  total: number;
  allowsCustom: boolean;
  allAnswered: boolean;
}

/** 输入区呈现层依赖（DOM 节点 + 两个读数/绘制回调） */
export interface ComposerStateViewDeps {
  input: HTMLTextAreaElement;
  send: HTMLButtonElement;
  pauseBtn: HTMLButtonElement | null;
  polishBtn: HTMLButtonElement | null;
  /** 面板形态（骨架 body[data-form]，挂载期常量） */
  getForm: () => UiForm;
  /** 图标绘制单点（chatView 的 applyIcon） */
  applyIcon: (icon: HTMLElement, name: 'pause' | 'play') => void;
  /** 自助形态占位原文（骨架 HTML 记下的原值，不另存副本） */
  selfPlaceholder: string;
}

/** 输入区呈现层窄接口 */
export interface ComposerStateView {
  /** 骨架状态变了：重算并施加按钮语义 */
  syncState(state: SkeletonState): void;
  /** 输入内容变了：同一份语义快照重算（`hasInput` 是矩阵自变量） */
  syncInput(): void;
  /** ask 作答态进入 / 退出（`null`）；DOM 与语义一并刷新 */
  setAskFocus(state: ComposerAskFocus | null): void;
  /** 只刷占位文字（形态切换时调用，不动按钮语义） */
  syncPlaceholder(): void;
}

export function createComposerStateView(deps: ComposerStateViewDeps): ComposerStateView {
  const { input, send, pauseBtn, polishBtn, getForm, applyIcon, selfPlaceholder } = deps;

  let state: SkeletonState = { phase: 'idle' };
  let ask: ComposerAskFocus | null = null;

  /** 占位文字唯一产地：作答态 > 助手形态 > 自助形态 */
  function placeholderText(): string {
    if (ask) {
      if (!ask.allowsCustom) return l10n.t('This question is answered by picking an option above');
      return ask.total > 1
        ? l10n.t(
            'Answer question {0} of {1} — Enter records it and moves on',
            String(ask.index + 1),
            String(ask.total),
          )
        : l10n.t('Type your answer, Enter to record');
    }
    return getForm() === 'assistant'
      ? l10n.t('Tell the assistant what you want done')
      : selfPlaceholder;
  }

  function applyAskDom(): void {
    // 作答态是 body 级开关（样式侧据它收起润色/图片/加号等与答题无关的入口）
    document.body.classList.toggle('is-asking', ask !== null);
    const editable = ask === null || ask.allowsCustom;
    input.readOnly = !editable;
    // INPUT-LIMIT-1：ask 回答 = 短档（无自由输入的题直接锁成 0，不给「能打但记不下」的空档）
    input.maxLength = ask === null ? MAX_INPUT_CHARS : ask.allowsCustom ? MAX_ASK_ANSWER_CHARS : 0;
    input.placeholder = placeholderText();
  }

  function apply(spec: ButtonSemantics): void {
    if (pauseBtn) {
      // 无职责（spec.pause === null）：只隐藏，不改 icon/title/aria ——
      // 否则会把隐藏按钮的属性改成与可见态不一致的值（无意义的状态污染）
      pauseBtn.hidden = spec.pause === null;
      if (spec.pause) {
        const icon = pauseBtn.querySelector<HTMLElement>('.btn-icon');
        if (icon) applyIcon(icon, spec.pause.icon);
        pauseBtn.setAttribute('title', spec.pause.title);
        pauseBtn.setAttribute('aria-label', spec.pause.ariaLabel);
      }
    }
    // 按钮形态只由 `loading` 类驱动（点击路由同一判据）：loading →「停止生成」，否则「发送 / 记录 / 提交」
    send.classList.toggle('loading', spec.send.loading);
    send.setAttribute('title', spec.send.title);
    send.setAttribute('aria-label', spec.send.ariaLabel);
    send.disabled = spec.send.disabled;
    if (polishBtn) polishBtn.disabled = spec.polish.disabled;
  }

  function render(): void {
    apply(
      deriveButtonSemantics({
        state,
        hasInput: input.value.trim().length > 0,
        form: getForm(),
        ask: ask ? { allowsCustom: ask.allowsCustom, allAnswered: ask.allAnswered } : undefined,
      }),
    );
  }

  return {
    syncState(next) {
      state = next;
      applyAskDom();
      render();
    },
    syncInput: render,
    setAskFocus(next) {
      ask = next;
      // 换题时把上一题残留的高度/滚动条复位（textarea 是同一个，答案已另存）
      if (next) {
        input.style.height = 'auto';
        input.style.overflowY = 'hidden';
      }
      applyAskDom();
      render();
    },
    syncPlaceholder() {
      input.placeholder = placeholderText();
    },
  };
}

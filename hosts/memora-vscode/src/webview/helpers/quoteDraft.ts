/**
 * 引用回复的文本快照草稿。
 * 与 ChatRef 文件指针不同：内容在引用时定格，不随原消息变化；快照不进协议，发送时展开为 Markdown 引用块。
 * 单枚替换，可手动清除或随会话复位清除；consumeFor 在本地发送组装点消费，
 * 此前的本地早退不得调用它；消费不代表宿主已受理。
 */
import * as l10n from '@vscode/l10n';

import { getIconSvg } from '../scripts/icons.js';

/** 胶囊可见摘要的字符上限；完整快照放在 title。 */
const SUMMARY_MAX = 24;

/** 只取首行做可见摘要；多行全文仍保留在快照与 title 中。 */
function summarize(text: string): string {
  const firstLine = text.trim().split('\n')[0] ?? '';
  return firstLine.length > SUMMARY_MAX ? `${firstLine.slice(0, SUMMARY_MAX)}…` : firstLine;
}

/** 先把 CRLF 归一为 LF，再给每行加 `> `，确保多行都属于同一个 Markdown 引用块。 */
export function buildQuotedBlock(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

export interface QuoteDraft {
  /** 覆盖旧快照；空白输入不建立草稿。 */
  set(text: string): void;
  clear(): void;
  get(): string;
  /** 无草稿时返回 null；胶囊由附件行统一挂载。 */
  chip(): HTMLElement | null;
  /**
   * 有草稿时将引用块以空行分隔置于 raw 前并清空，无草稿原样返回。
   * 调用点须先过完本地发送前早退；此处清空不代表宿主已受理，宿主后续拒收不会恢复快照。
   */
  consumeFor(raw: string): string;
}

export function createQuoteDraft(deps: {
  document: Document;
  /** 点击 ✕ 后的重绘回调。 */
  onRemove?: () => void;
}): QuoteDraft {
  let snapshot = '';
  const { document, onRemove } = deps;

  return {
    set(text: string): void {
      const trimmed = text.trim();
      if (!trimmed) return;
      snapshot = trimmed;
    },
    clear(): void {
      snapshot = '';
    },
    get(): string {
      return snapshot;
    },
    consumeFor(raw: string): string {
      if (!snapshot) return raw;
      const block = buildQuotedBlock(snapshot);
      snapshot = '';
      return `${block}\n\n${raw}`;
    },
    chip(): HTMLElement | null {
      if (!snapshot) return null;
      const chip = document.createElement('span');
      chip.className = 'skill-chip';
      const name = document.createElement('span');
      name.className = 'skill-chip__name';
      name.textContent = l10n.t('Quote: {0}', summarize(snapshot));
      // 快照不是文件指针，因此不提供打开动作。
      name.title = snapshot;
      chip.appendChild(name);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'skill-chip__remove';
      remove.innerHTML = getIconSvg('close', 11, 11);
      remove.setAttribute('title', l10n.t('Remove quote'));
      remove.setAttribute('aria-label', l10n.t('Remove quote: {0}', summarize(snapshot)));
      remove.addEventListener('click', () => {
        snapshot = '';
        onRemove?.();
      });
      chip.appendChild(remove);
      return chip;
    },
  };
}

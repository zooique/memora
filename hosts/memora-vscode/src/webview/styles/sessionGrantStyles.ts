/**
 * 输入区会话授权样式（S2 · 仅本会话临时放行的 pill / 轻面板）
 *
 * 作用域全部限定在 `.session-grant-*` 与 `#sessionGrantPanel`，不触碰既有输入区布局；
 * 颜色 / 间距全部取 tokens 变量（tokens.ts 单一真理源）。
 */
export const sessionGrantStyles = `
  /* 会话授权入口 + pill：挂在 Row 2 状态行内，有候选或已授权时才出现（无授权不占位） */
  .session-grant-btn {
    padding: 0 var(--sp-2, 6px);
    font-size: var(--font-xs, 10px);
    font-family: inherit;
    white-space: nowrap;
  }
  .session-grant-btn--active {
    color: var(--accent, #0e639c);
  }
  .session-grant-pill {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1, 4px);
    max-width: min(200px, calc(100vw - var(--sp-6)));
    padding: var(--sp-hair, 1px) var(--sp-2, 6px);
    font-size: var(--font-xs, 10px);
    color: var(--accent, #0e639c);
    background: var(--surface-code, rgba(127, 127, 127, 0.15));
    border-radius: var(--radius-pill, 999px);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .session-grant-pill__revoke {
    border: 0;
    background: transparent;
    color: inherit;
    cursor: pointer;
    padding: 0 var(--sp-1, 4px);
    font-size: var(--font-xs, 10px);
    line-height: 1;
  }
  .session-grant-pill__revoke:hover {
    color: var(--text-primary, #cccccc);
  }
  /* 面板：贴输入卡上方，只列 server（不列技能、不列单工具）；坐标由 JS 按输入卡矩形现算（fixed，不动既有布局） */
  #sessionGrantPanel {
    position: fixed;
    z-index: 1000;
    padding: var(--sp-2, 6px);
    background: var(--surface-card, #252526);
    border: 1px solid var(--border-panel, rgba(128, 128, 128, 0.4));
    border-radius: var(--radius-md, 6px);
    box-shadow: var(--shadow-modal);
  }
  .session-grant-panel__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2, 6px);
    margin-bottom: var(--sp-1, 4px);
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
  }
  .session-grant-panel__close {
    border: 0;
    background: transparent;
    color: var(--text-secondary, #9aa0a6);
    cursor: pointer;
    padding: 0 var(--sp-1, 4px);
    font-size: var(--font-sm, 11px);
    line-height: 1;
  }
  .session-grant-panel__close:hover {
    color: var(--text-primary, #cccccc);
  }
  .session-grant-panel__list {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1, 4px);
    max-height: 180px;
    overflow-y: auto;
  }
  .session-grant-row {
    display: flex;
    align-items: center;
    gap: var(--sp-2, 6px);
    padding: var(--sp-1, 4px);
    border-radius: var(--radius-sm, 2px);
    font-size: var(--font-sm, 11px);
    color: var(--text-primary, #cccccc);
    cursor: pointer;
  }
  .session-grant-row:hover {
    background: var(--surface-hover, rgba(128, 128, 128, 0.2));
  }
  .session-grant-row__name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .session-grant-row__note {
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
  }
  .session-grant-panel__hint {
    margin: var(--sp-1, 4px) 0 0;
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
  }
`;

/**
 * 设置面板「角色权限」子视图样式（S1b）
 *
 * 设计（对齐 ITCSS + tokens.ts 单一真理源）：
 *   - 一律以 `#permissions-root` 前缀限定；`.header` / `.stat-bar` / `.header-actions` 等
 *     共享类在本文件按 root 前缀写一份（settingsTabWiring.test.ts 零豁免守卫）；
 *   - 复用 tokens.ts 设计令牌，不自带注入，由 settingsStyles 聚合。
 */
export const permissionsStyles = `
  /* ============ 角色权限（#permissions-root） ============ */
  #permissions-root {
    display: flex; flex-direction: column; gap: var(--sp-3, 8px);
    padding-bottom: var(--sp-5, 12px);
  }
  #permissions-root .header {
    display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2, 6px);
    padding: var(--sp-4, 10px) var(--sp-5, 12px); border-bottom: var(--line-solid);
  }
  #permissions-root .header-main { display: flex; align-items: center; gap: var(--sp-2, 6px); }
  #permissions-root .header h2 { font-size: var(--font-lg, 14px); margin: 0; }
  #permissions-root .stat-bar {
    font-size: var(--font-sm, 11px); color: var(--text-secondary, #9aa0a6);
  }
  #permissions-root .header-actions { display: flex; gap: var(--sp-2, 6px); }

  #permissions-root .perm-role {
    display: flex; flex-direction: column; gap: var(--sp-2, 6px);
    padding: var(--sp-4, 10px) var(--sp-5, 12px);
    margin: 0 var(--sp-4, 10px) var(--sp-3, 8px);
    border: var(--line-solid);
    border-radius: var(--radius-lg, 8px);
    background: var(--surface-sidebar);
  }
  #permissions-root .perm-role-head {
    display: flex; align-items: center; gap: var(--sp-2, 6px); flex-wrap: wrap;
  }
  #permissions-root .perm-role-name { font-size: var(--font-base, 13px); font-weight: 600; }
  #permissions-root .perm-tag {
    font-size: var(--font-xs, 10px); padding: var(--sp-hair, 1px) var(--sp-2, 6px);
    border-radius: var(--radius-pill, 999px);
    background: var(--tag-bg, rgba(90, 93, 94, 0.31)); color: var(--text-secondary, #9aa0a6);
    white-space: nowrap;
  }
  #permissions-root .perm-tag--active {
    background: var(--accent, #0e639c); color: var(--accent-foreground, #ffffff);
  }
  #permissions-root .perm-axis-title {
    font-size: var(--font-sm, 11px); color: var(--text-secondary, #9aa0a6);
    margin-top: var(--sp-2, 6px);
  }
  #permissions-root .perm-items { display: flex; flex-wrap: wrap; gap: var(--sp-2, 6px); }
  #permissions-root .perm-item {
    display: inline-flex; align-items: center; gap: var(--sp-1, 4px);
    font-size: var(--font-md, 12px); color: var(--text-primary, #cccccc);
  }
  #permissions-root .perm-state {
    font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6);
  }
  #permissions-root .perm-state--on { color: var(--status-pass, #4ec9b0); }
  #permissions-root .perm-hint {
    font-size: var(--font-sm, 11px); color: var(--text-secondary, #9aa0a6);
    line-height: var(--lh-relaxed); margin: 0;
  }
  #permissions-root .perm-dangling-section {
    padding: 0 var(--sp-4, 10px);
  }
  #permissions-root .perm-section-title {
    font-size: var(--font-md, 12px); margin: var(--sp-2, 6px) 0;
  }
  #permissions-root .perm-dangling-row {
    display: flex; align-items: center; gap: var(--sp-2, 6px);
    padding: var(--sp-1, 4px) 0; font-size: var(--font-sm, 11px);
    color: var(--text-secondary, #9aa0a6);
  }
`;

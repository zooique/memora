/**
 * 设置面板「角色权限」选项卡 HTML 主体片段（S1b）
 *
 * 职责边界：**只提供静态 DOM 骨架，零逻辑、零插值变量**。列表渲染与交互由
 * `scripts/permissionsView.ts` 承担（数据经 `role_permissions` 下行快照），写入由
 * `panels/permissionsOps.ts` 承担。root 容器 `<div id="permissions-root">` 由
 * settingsPanelHtml 按 tab 表统一生成。
 *
 * 文案边界（17b）：本页管「角色挂载归属」；角色包编辑页不得出现本页控件与字样。
 */

/**
 * 构建角色权限选项卡主体骨架
 *
 * @param l10n 本地化器（生产传 `vscode.l10n`；用例可注入英文直通实现）
 * @returns 角色权限选项卡的静态 HTML 片段（不含外层 `#permissions-root`）
 */
export function buildPermissionsBodyHtml(l10n: {
  t(message: string, ...args: (string | number)[]): string;
}): string {
  return `
    <div class="header">
      <div class="header-main">
        <h2>${l10n.t('Role permissions')}</h2>
        <span id="permCount" class="stat-bar" hidden></span>
      </div>
      <div class="header-actions">
        <button id="permGoMcp" class="btn btn-secondary" type="button">${l10n.t('Open MCP settings')}</button>
      </div>
    </div>
    <p class="security-desc">${l10n.t("Assign MCP servers and user-level skills to each role. This page only writes the mount table (user-level setting); connections and approval tiers live on the MCP page — the two pages never write each other's data. A mount only decides what that role's model can see: read-only roles can still only use read-only tools, and package-internal tools are not managed here. User-level skills are mounted to all roles by default until you uncheck one for a role.")}</p>
    <div id="permList">
      <p class="loading-hint">${l10n.t('Loading…')}</p>
    </div>
    <div id="permDangling" class="perm-dangling-section" hidden>
      <h3 class="perm-section-title">${l10n.t('Dangling mount records')}</h3>
      <div id="permDanglingList"></div>
      <button id="permCleanupBtn" class="btn btn-secondary" type="button">${l10n.t('Clean up dangling records')}</button>
    </div>
`;
}

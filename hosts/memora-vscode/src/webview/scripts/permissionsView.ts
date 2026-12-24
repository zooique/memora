/**
 * permissionsView — 设置面板「角色权限」选项卡运行时（S1b）
 *
 * 职责：渲染宿主回推的 `role_permissions` 快照，把用户勾选 / 清理转成 `role_permissions`
 * 动作（同一条消息 `action` 分流）。不做任何本地裁决：
 *   - 勾选态、连接态、哪些角色只读全部来自快照（真源在宿主）；
 *   - 写后不乐观翻转，等宿主回推的快照重绘（与技能禁用开关同口径）；
 *   - 所有外部可控文本（角色名 / server 名 / 技能名）走 `textContent`，不拼 innerHTML。
 */
import * as l10n from '@vscode/l10n';
import type {
  ExtensionToWebviewMessage,
  RolePermissionsDanglingDto,
  RolePermissionsSnapshotDto,
  WebviewToExtensionMessage,
} from '../../shared/protocol.js';

/**
 * 初始化角色权限子视图交互
 *
 * @param deps vscode 通信口 + window + 本页根容器（`MountFactory` 同款签名）
 */
export function createPermissionsView({
  vscode,
  window,
  root,
}: {
  vscode: { postMessage(msg: WebviewToExtensionMessage): void };
  window: Window;
  root: HTMLElement;
}): void {
  const doc = window.document;
  const list = root.querySelector<HTMLElement>('#permList');
  const count = root.querySelector<HTMLElement>('#permCount');
  const goMcp = root.querySelector<HTMLButtonElement>('#permGoMcp');
  const danglingBox = root.querySelector<HTMLElement>('#permDangling');
  const danglingList = root.querySelector<HTMLElement>('#permDanglingList');
  const cleanupBtn = root.querySelector<HTMLButtonElement>('#permCleanupBtn');

  /** 小工具：带类名的元素 + 文本（一律 textContent，防注入） */
  function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className: string,
    text?: string,
  ): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const SOURCE_LABEL: Record<RolePermissionsSnapshotDto['roles'][number]['source'], string> = {
    builtin: l10n.t('Built-in'),
    user: l10n.t('User'),
    project: l10n.t('Project'),
  };

  function danglingReasonText(item: RolePermissionsDanglingDto): string {
    if (item.reason === 'missingRole') return l10n.t('role pack no longer exists');
    if (item.reason === 'missingServer') return l10n.t('server is not in the pool');
    return l10n.t('skill is not in the user-level pool');
  }

  /** 造一个「复选框 + 名称 + 状态标签」条目 */
  function checkboxItem(
    label: string,
    checked: boolean,
    stateText: string,
    stateOn: boolean,
    onToggle: (mounted: boolean) => void,
  ): HTMLLabelElement {
    const wrap = doc.createElement('label');
    wrap.className = 'perm-item';
    const input = doc.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.addEventListener('change', () => onToggle(input.checked));
    wrap.appendChild(input);
    wrap.appendChild(el('span', '', label));
    const state = el('span', 'perm-state', stateText);
    if (stateOn) state.classList.add('perm-state--on');
    wrap.appendChild(state);
    return wrap;
  }

  function render(snap: RolePermissionsSnapshotDto): void {
    if (!list) return;
    list.textContent = '';
    if (count) {
      count.textContent = l10n.t('{0} role(s)', snap.roles.length);
      count.hidden = false;
    }
    if (snap.roles.length === 0) {
      list.appendChild(el('p', 'loading-hint', l10n.t('No role packs found.')));
    }
    for (const role of snap.roles) {
      const card = el('section', 'perm-role');
      card.dataset.role = role.name;
      const head = el('div', 'perm-role-head');
      head.appendChild(
        el(
          'span',
          'perm-role-name',
          role.displayName === role.name ? role.name : `${role.displayName} (${role.name})`,
        ),
      );
      head.appendChild(el('span', 'perm-tag', SOURCE_LABEL[role.source]));
      if (role.readOnly) head.appendChild(el('span', 'perm-tag', l10n.t('Read-only role')));
      if (snap.activeRolePack === role.name) {
        head.appendChild(el('span', 'perm-tag perm-tag--active', l10n.t('Current role')));
      }
      card.appendChild(head);

      // ── MCP servers 轴 ──
      card.appendChild(el('div', 'perm-axis-title', l10n.t('MCP servers')));
      if (snap.servers.length === 0) {
        card.appendChild(
          el(
            'p',
            'perm-hint',
            l10n.t('No MCP servers in the pool yet. Add and connect them on the MCP page.'),
          ),
        );
      } else {
        const items = el('div', 'perm-items');
        for (const server of snap.servers) {
          items.appendChild(
            checkboxItem(
              server.name,
              role.mountedServers.includes(server.name),
              server.connected ? l10n.t('Connected') : l10n.t('Not connected'),
              server.connected,
              (mounted) =>
                vscode.postMessage({
                  type: 'role_permissions',
                  action: 'toggle',
                  rolePack: role.name,
                  kind: 'server',
                  ref: server.name,
                  mounted,
                }),
            ),
          );
        }
        card.appendChild(items);
      }

      // ── 用户级技能轴 ──
      card.appendChild(el('div', 'perm-axis-title', l10n.t('User-level skills')));
      if (snap.skills.length === 0) {
        card.appendChild(el('p', 'perm-hint', l10n.t('No user-level skills in the pool yet.')));
      } else {
        if (role.skillMount === 'defaultAll') {
          card.appendChild(
            el(
              'p',
              'perm-hint',
              l10n.t(
                'Default: all user-level skills are mounted. Unchecking one saves an explicit list for this role.',
              ),
            ),
          );
        }
        const items = el('div', 'perm-items');
        for (const skill of snap.skills) {
          const checked =
            role.skillMount === 'defaultAll' || role.mountedSkills.includes(skill.name);
          // 覆盖来源优先于挂载态（§5.6 处置①）：被项目级同名技能覆盖的用户级技能仍可勾选/取消，
          // 但必须让用户看见「生效的是项目级那份」，不承诺关掉就不出现
          const overridden = skill.overriddenBy === 'project';
          // 三类事实三个文案（§9-10）：覆盖来源 > 全局禁用 > 本角色挂载态
          const stateText = overridden
            ? l10n.t('Overridden by project-level skill')
            : skill.disabled
              ? l10n.t('Disabled globally')
              : checked
                ? l10n.t('Enabled')
                : l10n.t('Not mounted for this role');
          const item = checkboxItem(
            skill.displayName === skill.name ? skill.name : `${skill.displayName} (${skill.name})`,
            checked,
            stateText,
            !skill.disabled && checked && !overridden,
            (mounted) =>
              vscode.postMessage({
                type: 'role_permissions',
                action: 'toggle',
                rolePack: role.name,
                kind: 'skill',
                ref: skill.name,
                mounted,
              }),
          );
          if (overridden) {
            item.title = l10n.t(
              'A project-level skill with the same name takes precedence. Unmounting the user-level copy does not remove the project-level one.',
            );
          }
          items.appendChild(item);
        }
        card.appendChild(items);
      }
      list.appendChild(card);
    }

    // ── 悬空挂载记录（标灰 + 一键清理） ──
    if (danglingBox && danglingList) {
      danglingList.textContent = '';
      danglingBox.hidden = snap.dangling.length === 0;
      for (const item of snap.dangling) {
        danglingList.appendChild(
          el(
            'div',
            'perm-dangling-row',
            `${item.rolePack} · ${item.kind === 'server' ? l10n.t('server') : l10n.t('skill')} · ${item.ref || '(none)'} — ${danglingReasonText(item)}`,
          ),
        );
      }
    }
  }

  goMcp?.addEventListener('click', () => {
    vscode.postMessage({ type: 'open_settings_tab', tab: 'mcp' });
  });
  cleanupBtn?.addEventListener('click', () => {
    vscode.postMessage({ type: 'role_permissions', action: 'cleanup' });
  });
  window.addEventListener('message', (event: MessageEvent<ExtensionToWebviewMessage>) => {
    const msg = event.data;
    if (msg.type === 'role_permissions' && 'snapshot' in msg) render(msg.snapshot);
  });
}

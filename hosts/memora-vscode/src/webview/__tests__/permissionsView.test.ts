/**
 * 角色权限页视图（S1b · permissionsView）测试
 *
 * 断言 §9-10 徽章文案区分：全局禁用（Disabled globally） / 已挂载可用（Enabled） /
 * 未挂载到本角色（Not mounted for this role）三态清楚，未挂载不得被当成已禁用；
 * 勾选仍只上行 role_permissions toggle，不做本地乐观翻转。
 */
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type {
  RolePermissionsSnapshotDto,
  WebviewToExtensionMessage,
} from '../../shared/protocol.js';
import { createPermissionsView } from '../scripts/permissionsView.js';

describe('permissionsView', () => {
  it('技能状态区分全局禁用 / 已挂载 / 未挂载本角色；勾选上行 toggle', () => {
    document.body.innerHTML = `
      <div id="permissions-root">
        <span id="permCount" hidden></span>
        <div id="permList"></div>
        <div id="permDangling" hidden><div id="permDanglingList"></div><button id="permCleanupBtn"></button></div>
      </div>`;
    const root = document.getElementById('permissions-root') as HTMLElement;
    const posted: WebviewToExtensionMessage[] = [];
    createPermissionsView({
      vscode: { postMessage: (msg) => posted.push(msg) },
      window,
      root,
    });

    const snapshot: RolePermissionsSnapshotDto = {
      roles: [
        {
          name: '甲',
          displayName: '甲',
          source: 'builtin',
          readOnly: false,
          mountedServers: [],
          skillMount: 'explicit',
          mountedSkills: ['mounted', 'off', 'shadowed'],
        },
      ],
      servers: [],
      skills: [
        { name: 'off', displayName: 'off', disabled: true },
        { name: 'mounted', displayName: 'mounted', disabled: false },
        { name: 'idle', displayName: 'idle', disabled: false },
        // 被项目级同名技能覆盖的用户级技能：仍可勾选，但标出覆盖来源（§5.6 处置①）
        { name: 'shadowed', displayName: 'shadowed', disabled: false, overriddenBy: 'project' },
      ],
      dangling: [],
      activeRolePack: '甲',
    };
    window.dispatchEvent(
      new MessageEvent('message', { data: { type: 'role_permissions', snapshot } }),
    );

    const labels = [...root.querySelectorAll<HTMLElement>('.perm-item')];
    expect(labels).toHaveLength(4);
    const states = labels.map((row) => row.querySelector('.perm-state')?.textContent);
    expect(states).toEqual([
      'Disabled globally',
      'Enabled',
      'Not mounted for this role',
      'Overridden by project-level skill',
    ]);

    const [off, mounted, idle, shadowed] = labels;
    expect((off!.querySelector('input') as HTMLInputElement).checked).toBe(true);
    expect(off!.querySelector('.perm-state')?.classList.contains('perm-state--on')).toBe(false);
    expect((mounted!.querySelector('input') as HTMLInputElement).checked).toBe(true);
    expect(mounted!.querySelector('.perm-state')?.classList.contains('perm-state--on')).toBe(true);
    expect((idle!.querySelector('input') as HTMLInputElement).checked).toBe(false);
    expect(idle!.querySelector('.perm-state')?.classList.contains('perm-state--on')).toBe(false);
    // 覆盖来源：勾选态照常（仍可取消挂载），但不是绿色启用态，且带说明 title
    expect((shadowed!.querySelector('input') as HTMLInputElement).checked).toBe(true);
    expect(shadowed!.querySelector('.perm-state')?.classList.contains('perm-state--on')).toBe(
      false,
    );
    expect(shadowed!.getAttribute('title')).toContain('project-level skill');

    const idleBox = idle!.querySelector('input') as HTMLInputElement;
    idleBox.checked = true;
    idleBox.dispatchEvent(new Event('change'));
    expect(posted).toEqual([
      {
        type: 'role_permissions',
        action: 'toggle',
        rolePack: '甲',
        kind: 'skill',
        ref: 'idle',
        mounted: true,
      },
    ]);
  });
});

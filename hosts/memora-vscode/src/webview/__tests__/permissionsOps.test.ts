/**
 * 角色权限页宿主侧（S1b · permissionsOps）测试
 *
 * 覆盖：
 *   - 快照：角色池（含 source / readOnly）、MCP 连接态、用户级技能过滤、挂载关系、
 *     默认全挂 vs 显式清单、悬空记录三类（missingRole / missingServer / missingSkill，哨兵不悬空）；
 *   - toggle：server 挂/摘走记录级 upsert/remove；技能首次取消把默认全挂物化，删光写空集哨兵；
 *     不在池内的角色 / server / 技能拒绝并 notice error；写后必重推快照；
 *   - cleanup：删除悬空并报条数，无悬空报「没有」；
 *   - 进池弹窗：当前角色三选一（primary 挂当前 / secondary 逐包全部工作角色含只读 / tertiary 与
 *     Cancel 不写）；无当前角色二选一；部分失败如实报且已写记录保留；全流程不自动挂载。
 */
// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MountRecord, RolePackManager } from '@zooique/memora';
import type {
  ExtensionToWebviewMessage,
  RolePermissionsActionPayload,
  RolePermissionsSnapshotDto,
} from '../../shared/protocol.js';

const h = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  update: (_fullKey: string, _value: unknown): Promise<void> => Promise.resolve(),
  servers: [] as Array<{ name: string; state: string }>,
  /** loadPanelSkills 的合并后技能列表（含被项目级同名覆盖的胜者条目） */
  panelSkills: [] as Array<Record<string, unknown>>,
  /** 用户级池成员真源（内核 poolSkillNames）；undefined = 池成员不可知（loadPanelSkills 未带出） */
  poolSkillNames: ['u1', 'u2'] as string[] | undefined,
  threeWay: vi.fn(),
  choice: vi.fn(),
}));

vi.mock('vscode', () => ({
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  l10n: {
    t: (message: string, ...args: unknown[]): string =>
      message.replace(/\{(\d+)\}/g, (whole, index: string) => {
        const value = args[Number(index)];
        return value === undefined ? whole : String(value);
      }),
  },
  workspace: {
    getConfiguration: (section: string) => ({
      get: <T>(key: string, defaultValue?: T): T => {
        const full = `${section}.${key}`;
        return (h.data[full] !== undefined ? h.data[full] : defaultValue) as T;
      },
      update: (key: string, value: unknown): Promise<void> => {
        const full = `memora.${key}`;
        return h.update(full, value);
      },
    }),
  },
}));

vi.mock('../../extension/host/mcp/runtime.js', () => ({
  getMcpServerStatus: () => ({ servers: h.servers, omitted: [] }),
}));

vi.mock('../../extension/host/ui/confirmModal.js', () => ({
  choiceModal: (...args: unknown[]) => h.choice(...args),
  threeWayModal: (...args: unknown[]) => h.threeWay(...args),
}));

vi.mock('../helpers/panelSkillList.js', () => ({
  loadPanelSkills: async () => ({
    skills: h.panelSkills,
    ...(h.poolSkillNames === undefined ? {} : { poolSkillNames: h.poolSkillNames }),
  }),
}));

import {
  applyPermissionsAction,
  buildPermissionsSnapshot,
  promptMountNewServer,
  type PermissionsDeps,
} from '../panels/permissionsOps.js';

interface FakeRole {
  name: string;
  displayName?: string;
  filePath?: string;
  toolReadonly?: boolean;
}

function fakeManager(roles: FakeRole[]): RolePackManager {
  return {
    listMeta: () =>
      roles.map((r) => ({ name: r.name, displayName: r.displayName, filePath: r.filePath })),
    get: (name: string) => {
      const found = roles.find((r) => r.name === name);
      if (!found) return undefined;
      return {
        filePath: found.filePath,
        strategy: { act: { toolReadonly: found.toolReadonly ? 'readonly' : 'writable' } },
      };
    },
  } as unknown as RolePackManager;
}

function makeDeps(
  roles: FakeRole[],
  activeRolePack: string | null,
): PermissionsDeps & {
  posted: ExtensionToWebviewMessage[];
  snapshots: RolePermissionsSnapshotDto[];
} {
  const posted: ExtensionToWebviewMessage[] = [];
  const snapshots: RolePermissionsSnapshotDto[] = [];
  return {
    posted,
    snapshots,
    post: (msg) => {
      posted.push(msg);
      if (msg.type === 'role_permissions') snapshots.push(msg.snapshot);
    },
    readRolePacks: async () => fakeManager(roles),
    rolePackSource: (filePath) => (filePath === '/u' ? 'user' : 'builtin'),
    readSkills: async () => ({ userSkillsDir: '/skills', rolePackName: 'roleA' }),
    activeRolePack: () => activeRolePack,
  };
}

const ROLE_A: FakeRole = { name: 'roleA', displayName: 'Role A', filePath: '/u' };
const ROLE_B: FakeRole = { name: 'roleB', displayName: 'Role B', toolReadonly: true };

function mounts(): MountRecord[] {
  return (h.data['memora.mounts'] as MountRecord[] | undefined) ?? [];
}

beforeEach(() => {
  h.data = {};
  h.update = async (fullKey, value) => {
    h.data[fullKey] = value;
  };
  h.servers = [
    { name: 'srv-a', state: 'running' },
    { name: 'srv-b', state: 'pending' },
  ];
  h.panelSkills = [
    { name: 'u1', displayName: 'User One', layer: 'user' },
    { name: 'u2', displayName: 'User Two', layer: 'user', disabled: true },
    { name: 'b1', layer: 'builtin' },
  ];
  h.poolSkillNames = ['u1', 'u2'];
  h.threeWay.mockReset();
  h.choice.mockReset();
});

describe('buildPermissionsSnapshot', () => {
  it('快照：角色池属性 + 连接态 + 用户级技能 + 挂载关系 + 三类悬空（哨兵不悬空）', async () => {
    h.data['memora.mounts'] = [
      { rolePack: 'roleA', kind: 'server', ref: 'srv-a' },
      { rolePack: 'roleB', kind: 'skill', ref: '' },
      { rolePack: 'gone', kind: 'server', ref: 'srv-a' },
      { rolePack: 'roleA', kind: 'server', ref: 'srv-gone' },
      { rolePack: 'roleA', kind: 'skill', ref: 'skill-gone' },
    ];
    const deps = makeDeps([ROLE_A, ROLE_B], 'roleB');
    const snap = await buildPermissionsSnapshot(deps);
    expect(snap.activeRolePack).toBe('roleB');
    // roleA 有一条悬空技能记录 ⇒ 仍属显式清单，但挂载列表只报池内有效项（不把悬空当已勾）
    expect(snap.roles[0]).toMatchObject({
      name: 'roleA',
      source: 'user',
      readOnly: false,
      mountedServers: ['srv-a'],
      skillMount: 'explicit',
      mountedSkills: [],
    });
    // roleB：显式空集哨兵 ⇒ explicit + 无技能，且哨兵不悬空
    expect(snap.roles[1]).toMatchObject({
      name: 'roleB',
      source: 'builtin',
      readOnly: true,
      skillMount: 'explicit',
      mountedSkills: [],
    });
    expect(snap.servers).toEqual([
      { name: 'srv-a', connected: true },
      { name: 'srv-b', connected: false },
    ]);
    expect(snap.skills).toEqual([
      { name: 'u1', displayName: 'User One', disabled: false },
      { name: 'u2', displayName: 'User Two', disabled: true },
    ]);
    expect(snap.dangling).toEqual([
      { rolePack: 'gone', kind: 'server', ref: 'srv-a', reason: 'missingRole' },
      { rolePack: 'roleA', kind: 'server', ref: 'srv-gone', reason: 'missingServer' },
      { rolePack: 'roleA', kind: 'skill', ref: 'skill-gone', reason: 'missingSkill' },
    ]);
  });

  it('被项目级同名覆盖的用户级技能：仍在池里、标覆盖来源、挂载记录不悬空且清理不删', async () => {
    h.panelSkills = [
      { name: 'u1', displayName: 'User One', layer: 'user' },
      // 合并后胜者是项目级条目，内核直通 overriddenLayer='user'（它盖掉了用户级同名技能）
      { name: 'u3', displayName: 'User Three', layer: 'project', overriddenLayer: 'user' },
    ];
    h.poolSkillNames = ['u1', 'u3'];
    h.data['memora.mounts'] = [
      { rolePack: 'roleA', kind: 'skill', ref: 'u3' },
      { rolePack: 'roleA', kind: 'skill', ref: 'skill-gone' },
    ];
    const deps = makeDeps([ROLE_A], 'roleA');
    const snap = await buildPermissionsSnapshot(deps);
    // 池成员来自内核 poolSkillNames（不是 layer==='user' 过滤）：u3 在列表里且标出覆盖来源
    expect(snap.skills).toEqual([
      { name: 'u1', displayName: 'User One', disabled: false },
      {
        name: 'u3',
        displayName: 'User Three',
        disabled: false,
        overriddenBy: 'project',
      },
    ]);
    // u3 挂载记录有效（不判悬空）；真正不在池里的 skill-gone 才悬空
    expect(snap.roles[0]?.mountedSkills).toEqual(['u3']);
    expect(snap.dangling).toEqual([
      { rolePack: 'roleA', kind: 'skill', ref: 'skill-gone', reason: 'missingSkill' },
    ]);

    // 清理只删真悬空；被覆盖的 u3 记录保留
    await applyPermissionsAction(deps, { action: 'cleanup' });
    expect(mounts()).toEqual([{ rolePack: 'roleA', kind: 'skill', ref: 'u3' }]);
  });

  it('池成员不可知（loadPanelSkills 未带出 poolSkillNames）：不判技能类悬空、拒绝技能写入', async () => {
    h.poolSkillNames = undefined;
    h.data['memora.mounts'] = [{ rolePack: 'roleA', kind: 'skill', ref: 'u1' }];
    const deps = makeDeps([ROLE_A], 'roleA');
    const snap = await buildPermissionsSnapshot(deps);
    expect(snap.skills).toEqual([]);
    expect(snap.dangling).toEqual([]); // 宁可漏报，不误删
    await applyPermissionsAction(deps, {
      action: 'toggle',
      rolePack: 'roleA',
      kind: 'skill',
      ref: 'u1',
      mounted: false,
    });
    const notice = deps.posted.find((m) => m.type === 'notice' && m.level === 'error');
    expect(notice).toBeDefined();
    expect(mounts()).toEqual([{ rolePack: 'roleA', kind: 'skill', ref: 'u1' }]);
  });
});

describe('applyPermissionsAction · toggle', () => {
  it('server 挂/摘：记录级写挂载表，不碰 MCP 配置，写后必推快照', async () => {
    const deps = makeDeps([ROLE_A], 'roleA');
    await applyPermissionsAction(deps, {
      action: 'toggle',
      rolePack: 'roleA',
      kind: 'server',
      ref: 'srv-a',
      mounted: true,
    });
    expect(mounts()).toEqual([{ rolePack: 'roleA', kind: 'server', ref: 'srv-a' }]);
    expect(h.data['memora.mcpServers']).toBeUndefined();
    expect(deps.snapshots.at(-1)?.roles[0]?.mountedServers).toEqual(['srv-a']);

    await applyPermissionsAction(deps, {
      action: 'toggle',
      rolePack: 'roleA',
      kind: 'server',
      ref: 'srv-a',
      mounted: false,
    });
    expect(mounts()).toEqual([]);
    expect(deps.snapshots.at(-1)?.roles[0]?.mountedServers).toEqual([]);
  });

  it('技能：默认全挂取消一项 ⇒ 物化剩余显式清单；全取消 ⇒ 空集哨兵（不回落默认全挂）', async () => {
    const deps = makeDeps([ROLE_A], 'roleA');
    await applyPermissionsAction(deps, {
      action: 'toggle',
      rolePack: 'roleA',
      kind: 'skill',
      ref: 'u1',
      mounted: false,
    });
    expect(mounts()).toEqual([{ rolePack: 'roleA', kind: 'skill', ref: 'u2' }]);
    expect(deps.snapshots.at(-1)?.roles[0]).toMatchObject({
      skillMount: 'explicit',
      mountedSkills: ['u2'],
    });

    await applyPermissionsAction(deps, {
      action: 'toggle',
      rolePack: 'roleA',
      kind: 'skill',
      ref: 'u2',
      mounted: false,
    });
    expect(mounts()).toEqual([{ rolePack: 'roleA', kind: 'skill', ref: '' }]);
    expect(deps.snapshots.at(-1)?.roles[0]).toMatchObject({
      skillMount: 'explicit',
      mountedSkills: [],
    });

    await applyPermissionsAction(deps, {
      action: 'toggle',
      rolePack: 'roleA',
      kind: 'skill',
      ref: 'u1',
      mounted: true,
    });
    expect(mounts()).toEqual([{ rolePack: 'roleA', kind: 'skill', ref: 'u1' }]);
  });

  it('不在池内的角色 / server / 技能：拒绝写盘并 notice error，仍重推快照', async () => {
    const deps = makeDeps([ROLE_A], 'roleA');
    const bad: RolePermissionsActionPayload[] = [
      { action: 'toggle', rolePack: 'ghost', kind: 'server', ref: 'srv-a', mounted: true },
      { action: 'toggle', rolePack: 'roleA', kind: 'server', ref: 'srv-x', mounted: true },
      { action: 'toggle', rolePack: 'roleA', kind: 'skill', ref: 'b1', mounted: true },
    ];
    for (const msg of bad) {
      await applyPermissionsAction(deps, msg);
      const last = deps.posted.at(-1);
      expect(last?.type).toBe('role_permissions');
      const notice = deps.posted.find((m) => m.type === 'notice' && m.level === 'error');
      expect(notice).toBeDefined();
    }
    expect(mounts()).toEqual([]);
  });
});

describe('applyPermissionsAction · cleanup', () => {
  it('清理全部悬空记录并报条数；再清理报「没有」；哨兵与合法记录保留', async () => {
    h.data['memora.mounts'] = [
      { rolePack: 'roleA', kind: 'server', ref: 'srv-a' },
      { rolePack: 'roleB', kind: 'skill', ref: '' },
      { rolePack: 'gone', kind: 'server', ref: 'srv-a' },
      { rolePack: 'roleA', kind: 'server', ref: 'srv-gone' },
    ];
    const deps = makeDeps([ROLE_A, ROLE_B], 'roleA');
    await applyPermissionsAction(deps, { action: 'cleanup' });
    expect(mounts()).toEqual([
      { rolePack: 'roleA', kind: 'server', ref: 'srv-a' },
      { rolePack: 'roleB', kind: 'skill', ref: '' },
    ]);
    expect(
      deps.posted.some((m) => m.type === 'notice' && m.level === 'info' && m.message.includes('2')),
    ).toBe(true);

    await applyPermissionsAction(deps, { action: 'cleanup' });
    expect(deps.posted.at(-2)).toMatchObject({
      type: 'notice',
      level: 'info',
      message: expect.stringContaining('No dangling'),
    });
  });
});

describe('promptMountNewServer（进池即弹一次 · D4）', () => {
  it('当前角色：primary 只挂当前角色并报成功；不碰其他角色', async () => {
    h.threeWay.mockResolvedValue('primary');
    const deps = makeDeps([ROLE_A, ROLE_B], 'roleA');
    await promptMountNewServer(deps, 'srv-new');
    expect(mounts()).toEqual([{ rolePack: 'roleA', kind: 'server', ref: 'srv-new' }]);
    expect(deps.posted.some((m) => m.type === 'notice' && m.level === 'info')).toBe(true);
    expect(deps.snapshots.length).toBe(1);
  });

  it('当前角色：secondary 逐包挂全部工作角色（含只读包，一条记录一个事实）', async () => {
    h.threeWay.mockResolvedValue('secondary');
    const deps = makeDeps([ROLE_A, ROLE_B], 'roleA');
    await promptMountNewServer(deps, 'srv-new');
    expect(mounts()).toEqual([
      { rolePack: 'roleA', kind: 'server', ref: 'srv-new' },
      { rolePack: 'roleB', kind: 'server', ref: 'srv-new' },
    ]);
  });

  it('当前角色：tertiary / null 不写任何记录（进池 ≠ 自动挂载）', async () => {
    for (const choice of ['tertiary', null]) {
      h.threeWay.mockResolvedValue(choice);
      const deps = makeDeps([ROLE_A, ROLE_B], 'roleA');
      await promptMountNewServer(deps, 'srv-new');
      expect(mounts()).toEqual([]);
      expect(deps.snapshots.length).toBe(1);
    }
  });

  it('无当前角色：走二选一（primary 挂全部；secondary / null 不写）', async () => {
    h.choice.mockResolvedValue('primary');
    const deps = makeDeps([ROLE_A, ROLE_B], null);
    await promptMountNewServer(deps, 'srv-new');
    expect(h.threeWay).not.toHaveBeenCalled();
    expect(mounts()).toHaveLength(2);

    h.data = {};
    h.choice.mockResolvedValue(null);
    await promptMountNewServer(makeDeps([ROLE_A], null), 'srv-new');
    expect(mounts()).toEqual([]);
  });

  it('写盘中途失败：已写记录保留、如实 notice error（不谎报全部成功）', async () => {
    h.threeWay.mockResolvedValue('secondary');
    let calls = 0;
    h.update = async (fullKey, value) => {
      calls += 1;
      if (calls === 2) throw new Error('disk full');
      h.data[fullKey] = value;
    };
    const deps = makeDeps([ROLE_A, ROLE_B], 'roleA');
    await promptMountNewServer(deps, 'srv-new');
    expect(mounts()).toEqual([{ rolePack: 'roleA', kind: 'server', ref: 'srv-new' }]);
    const err = deps.posted.find(
      (m): m is Extract<ExtensionToWebviewMessage, { type: 'notice' }> =>
        m.type === 'notice' && m.level === 'error',
    );
    expect(err).toBeDefined();
    expect(err?.message).toContain('disk full');
  });
});

/**
 * settingsPanel 角色包链路回归测试
 *
 * 覆盖两组被测不变量：
 *
 * 1. `activateRole` 切换失败两成因判定：`agent.switchRolePack()` 返回 false 时，**必须**用内核
 *    公开判据 `agent.getRolePackSwitchLockStatus().locked` 区分失败成因，不得由「未收到
 *    rolePackSwitchLocked 事件」推断「角色包不存在」。
 *    判据依据：内核 `RolePackManager.activate()` 仅在**触发锁定**的那一次切换发射
 *    onSwitchLocked（该次返回 **true**）；被锁期间的后续切换直接 `return false` 且不发射事件。
 *
 * 2. `roles_save` / `roles_detail` 保存链路（RP-EDIT-1，方案 §6-2/§6-3）：
 *    - 内置包真拒绝在 extension 侧（webview 隐藏编辑按钮只是呈现，直接发消息也必须被拒）；
 *    - 全量保真：只换 strategy 段，skills/displayName 等其余字段原样保留（禁整表重建）；
 *    - 校验失败不写盘（validateManifestText 报 error 即短路）；
 *    - 空 strategy = 删除该键（保持「未声明」语义，不固化空对象）；
 *    - 写盘后必须 rpm.reload()（装配缓存失效防线）；
 *    - 初值真源 = manifest 文件原文，roles_detail 读原文回发（非装配值）。
 */
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as vscode from 'vscode';
import { readFile, writeFile } from 'node:fs/promises';
import type { Agent } from '@zooique/memora';
// 默认包判据真源 = 内核导出常量（装配 §4.1 单链实际生效值）；测试不硬编码包名，改名即随内核走
import { BUILTIN_FALLBACK_PACK, type RolePackManager } from '@zooique/memora';
import { MemoraSettingsPanel } from '../panels/settingsPanel.js';

// 可观测的 workspace 配置 mock（vi.hoisted：vi.mock 工厂被提升到文件顶部，闭包外变量
// 必须先提升声明，否则工厂内引用报错）。get/update 供 toggleSkillDisabled 用例断言；
// createWebviewPanel 供 switchTab 导航兜底块（open 单例路径）驱动 panel 装配。
const vscodeConfigMock = vi.hoisted(() => ({
  cfgGet: vi.fn((_key?: string, _def?: unknown): unknown => undefined),
  cfgUpdate: vi.fn(),
  createWebviewPanel: vi.fn(),
}));

// mock vscode：仅提供 settingsPanel 及其依赖在加载/构造期用到的最小 API
/** l10n.t 替身：{0}/{1} 占位符按参替换（vi.hoisted——mock 工厂先于 import 执行，import 绑定不可用） */
const tStub = vi.hoisted(() => (msg: string, ...args: unknown[]): string => {
  let out = msg;
  args.forEach((arg, i) => {
    out = out.replaceAll(`{${i}}`, String(arg));
  });
  return out;
});

vi.mock('vscode', () => ({
  l10n: { t: tStub },
  Uri: { joinPath: () => ({ toString: () => 'mock://uri' }) },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/mock/workspace' } }],
    getConfiguration: vi.fn(() => ({
      // 与真实 VSCode 同语义：配置缺失时返回调用方给的默认值（禁用集读点依赖默认 []）
      get: (key: string, def?: unknown) => vscodeConfigMock.cfgGet(key, def) ?? def,
      update: vscodeConfigMock.cfgUpdate,
    })),
  },
  window: {
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    createWebviewPanel: vscodeConfigMock.createWebviewPanel,
  },
  commands: { executeCommand: vi.fn() },
  ConfigurationTarget: { Global: 1 },
  ViewColumn: { Active: 1 },
  // open → buildHtml 读 env.language 定 HTML lang
  env: { language: 'zh-cn' },
}));

// mock node:fs/promises：保存链路（roles_detail 读原文 / roles_save 读原文+写盘）不触真实文件系统
vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
}));

/** agent 桩：只暴露 activateRole 依赖的切换入口 + 锁定状态判据 + 事件订阅空实现 */
function agentStub(opts: { switchOk: boolean; locked: boolean; unlockAt?: number | null }): {
  agent: Agent;
  switchRolePack: ReturnType<typeof vi.fn>;
  getRolePackSwitchLockStatus: ReturnType<typeof vi.fn>;
} {
  const switchRolePack = vi.fn(() => opts.switchOk);
  const getRolePackSwitchLockStatus = vi.fn(() => ({
    locked: opts.locked,
    unlockAt: opts.unlockAt ?? null,
  }));
  const agent = {
    switchRolePack,
    getRolePackSwitchLockStatus,
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as Agent;
  return { agent, switchRolePack, getRolePackSwitchLockStatus };
}

/** 构造 provider + 记录 postMessage 的 posted 数组 */
function setup(agent: Agent): {
  provider: MemoraSettingsPanel;
  posted: { type: string; level?: string; message?: string }[];
  globalUpdate: ReturnType<typeof vi.fn>;
} {
  const posted: { type: string; level?: string; message?: string }[] = [];
  const globalUpdate = vi.fn();
  const provider = new MemoraSettingsPanel({} as never, {} as never);
  provider.setAgentFactory(async () => agent);
  provider.setGlobalState({ get: () => undefined, update: globalUpdate } as never);
  (provider as unknown as { _panel: unknown })._panel = {
    webview: {
      postMessage: (msg: never) => {
        posted.push(msg);
        return Promise.resolve(true);
      },
    },
  };
  return { provider, posted, globalUpdate };
}

/** 调私有 activateRole */
function activateRole(provider: MemoraSettingsPanel, name: string): Promise<boolean> {
  return (provider as unknown as { activateRole(n: string): Promise<boolean> }).activateRole(name);
}

/** 取 notice 消息（过滤掉非 notice 推送） */
function notices(posted: { type: string; level?: string; message?: string }[]) {
  return posted.filter((m) => m.type === 'notice');
}

describe('settingsPanel.activateRole —— 切换失败两成因判定', () => {
  let agent: Agent;
  let switchRolePack: ReturnType<typeof vi.fn>;
  let getRolePackSwitchLockStatus: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('角色包不存在（未锁）→ 返回 false 且弹「角色包不存在」错误提示', async () => {
    ({ agent, switchRolePack, getRolePackSwitchLockStatus } = agentStub({
      switchOk: false,
      locked: false,
    }));
    const { provider, posted } = setup(agent);

    const ok = await activateRole(provider, 'ghost');

    expect(ok).toBe(false);
    expect(switchRolePack).toHaveBeenCalledWith('ghost');
    // 未锁 → 必须查询锁定判据后才能断定"不存在"
    expect(getRolePackSwitchLockStatus).toHaveBeenCalled();
    expect(notices(posted)).toEqual([
      { type: 'notice', level: 'error', message: 'Role pack not found: ghost' },
    ]);
  });

  it('切换被限流锁定（角色包存在）→ 弹限流提示，不弹「角色包不存在」', async () => {
    const unlockAt = Date.now() + 90_000;
    ({ agent, switchRolePack, getRolePackSwitchLockStatus } = agentStub({
      switchOk: false,
      locked: true,
      unlockAt,
    }));
    const { provider, posted } = setup(agent);

    const ok = await activateRole(provider, 'existing-pack');

    expect(ok).toBe(false);
    expect(switchRolePack).toHaveBeenCalledWith('existing-pack');
    expect(getRolePackSwitchLockStatus).toHaveBeenCalled();
    const msgs = notices(posted);
    expect(msgs).toHaveLength(1);
    // 不得出现假错误「角色包不存在」
    expect(msgs[0]?.level).toBe('info');
    expect(msgs[0]?.message).not.toContain('not found');
    expect(msgs[0]?.message).toContain('rate-limited');
    expect(msgs[0]?.message).toContain('Try again in 90 seconds');
  });

  it('切换被锁定但 unlockAt 缺失 → 退化为不含秒数的锁定提示（不误报不存在）', async () => {
    ({ agent, switchRolePack, getRolePackSwitchLockStatus } = agentStub({
      switchOk: false,
      locked: true,
      unlockAt: null,
    }));
    const { provider, posted } = setup(agent);

    await activateRole(provider, 'existing-pack');

    const msgs = notices(posted);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.level).toBe('info');
    expect(msgs[0]?.message).toBe('Role pack switching is rate-limited. Please try again later.');
  });

  it('切换成功 → 只作用于当前会话 agent（不写 globalState）+ 不弹任何 notice', async () => {
    ({ agent, switchRolePack, getRolePackSwitchLockStatus } = agentStub({
      switchOk: true,
      locked: false,
    }));
    const { provider, posted, globalUpdate } = setup(agent);

    const ok = await activateRole(provider, 'writer');

    expect(ok).toBe(true);
    // 方案 A（2026-11-06）：角色激活是会话级状态，宿主不再写全局键——写了会让
    // 下一个新建会话偷偷继承本次选择（「偷偷写的默认值」正是本次要拆掉的东西）。
    expect(switchRolePack).toHaveBeenCalledWith('writer');
    expect(globalUpdate).not.toHaveBeenCalled();
    expect(notices(posted)).toEqual([]);
    // 成功路径不需要查询锁定判据
    expect(getRolePackSwitchLockStatus).not.toHaveBeenCalled();
  });
});

describe('settingsPanel.activateRole —— 会话级落盘（方案 A，切换写）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('切换成功 → 写回当前会话的 activeRolePackName（重启后据此读回）', async () => {
    const { agent } = agentStub({ switchOk: true, locked: false });
    const { provider } = setup(agent);
    const updateSessionMeta = vi.fn();
    provider.setAgentFactory(
      async () => agent,
      undefined,
      () => '2026-11-07-s1',
    );
    provider.setSessionStore({ updateSessionMeta } as never);

    const ok = await activateRole(provider, 'writer');

    expect(ok).toBe(true);
    expect(updateSessionMeta).toHaveBeenCalledTimes(1);
    expect(updateSessionMeta).toHaveBeenCalledWith('2026-11-07-s1', {
      activeRolePackName: 'writer',
    });
  });

  it('切换失败 → 不写盘（不能把「没切成」记成用户选择）', async () => {
    const { agent } = agentStub({ switchOk: false, locked: false });
    const { provider } = setup(agent);
    const updateSessionMeta = vi.fn();
    provider.setAgentFactory(
      async () => agent,
      undefined,
      () => '2026-11-07-s1',
    );
    provider.setSessionStore({ updateSessionMeta } as never);

    const ok = await activateRole(provider, 'ghost');

    expect(ok).toBe(false);
    expect(updateSessionMeta).not.toHaveBeenCalled();
  });

  it('无当前会话（切换发生时还没定位会话）→ 不写不崩', async () => {
    const { agent } = agentStub({ switchOk: true, locked: false });
    const { provider } = setup(agent);
    const updateSessionMeta = vi.fn();
    provider.setAgentFactory(
      async () => agent,
      undefined,
      () => undefined,
    );
    provider.setSessionStore({ updateSessionMeta } as never);

    const ok = await activateRole(provider, 'writer');

    expect(ok).toBe(true);
    expect(updateSessionMeta).not.toHaveBeenCalled();
  });
});

describe('settingsPanel.activateRole —— 席位固定包（切之前就拒）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('助手席位会话切到别的包 → 不调 switchRolePack、不写盘，弹与写点同一条纠正提示', async () => {
    const { agent, switchRolePack } = agentStub({ switchOk: true, locked: false });
    const { provider, posted } = setup(agent);
    const updateSessionMeta = vi.fn();
    provider.setAgentFactory(
      async () => agent,
      undefined,
      () => '2026-12-23-seat',
    );
    provider.setSessionStore({ updateSessionMeta, seatRolePackPinFor: () => 'memora宝' } as never);

    const ok = await activateRole(provider, '共鸣小说家');

    // 关键：**活实例没被切**（写点只能保盘，保不了内存 ⇒ 分裂就出在这一步）
    expect(ok).toBe(false);
    expect(switchRolePack).not.toHaveBeenCalled();
    expect(updateSessionMeta).not.toHaveBeenCalled();
    const msgs = notices(posted);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.level).toBe('info');
    expect(msgs[0]?.message).toContain('memora宝');
    expect(msgs[0]?.message).toContain('共鸣小说家');
  });

  it('切到固定包本身 → 放行（不是「谁都拒」）', async () => {
    const { agent, switchRolePack } = agentStub({ switchOk: true, locked: false });
    const { provider, posted } = setup(agent);
    const updateSessionMeta = vi.fn();
    provider.setAgentFactory(
      async () => agent,
      undefined,
      () => '2026-12-23-seat',
    );
    provider.setSessionStore({ updateSessionMeta, seatRolePackPinFor: () => 'memora宝' } as never);

    const ok = await activateRole(provider, 'memora宝');

    expect(ok).toBe(true);
    expect(switchRolePack).toHaveBeenCalledWith('memora宝');
    expect(notices(posted)).toEqual([]);
  });

  it('存储未提供席位读口（旧宿主形态）→ 不拦（新增判据不得让既有宿主切不动包）', async () => {
    const { agent, switchRolePack } = agentStub({ switchOk: true, locked: false });
    const { provider } = setup(agent);
    provider.setAgentFactory(
      async () => agent,
      undefined,
      () => '2026-12-23-plain',
    );
    provider.setSessionStore({ updateSessionMeta: vi.fn() } as never);

    const ok = await activateRole(provider, 'writer');

    expect(ok).toBe(true);
    expect(switchRolePack).toHaveBeenCalledWith('writer');
  });
});

describe('settingsPanel.setDefaultRole —— 新建会话默认角色包（用户级写入）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** 调私有 setDefaultRole */
  function setDefaultRole(provider: MemoraSettingsPanel, name: string): Promise<boolean> {
    return (provider as unknown as { setDefaultRole(n: string): Promise<boolean> }).setDefaultRole(
      name,
    );
  }

  /**
   * 冷启动形态：**零已装配实例**（只注入装配工厂，不注入 peekAgent），只注入角色包目录编目
   *
   * 校验真源已换成与建会话同一份角色包目录（`createRolePackCatalogReader`）⇒ 没有 Agent
   * 也能判存在性。这正是旧实现做不到的事（旧实现要求「先打开任一会话」）。
   *
   * @param catalog 编目内容；`null` = 列表读不到；`undefined` = 读面未注入（都要如实失败）
   */
  function setupColdStart(
    catalog: ReadonlySet<string> | null | undefined,
  ): ReturnType<typeof setup> {
    const { agent } = agentStub({ switchOk: true, locked: false });
    const ctx = setup(agent);
    if (catalog !== undefined) ctx.provider.setRolePackCatalog(async () => catalog);
    return ctx;
  }

  it('冷启动零实例 + 包存在 → 成功写入用户级配置（不再要求先打开会话）', async () => {
    const { provider, posted, globalUpdate } = setupColdStart(new Set(['代码助手']));

    const ok = await setDefaultRole(provider, '代码助手');

    expect(ok).toBe(true);
    expect(vscodeConfigMock.cfgUpdate).toHaveBeenCalledWith('defaultRolePack', '代码助手', 1);
    // 用户级配置之外不得有第二写点（会话快照只在建会话处写）
    expect(globalUpdate).not.toHaveBeenCalled();
    expect(notices(posted).at(-1)).toEqual({
      type: 'notice',
      level: 'info',
      message:
        '"代码助手" is now the default role for new sessions (existing sessions are unaffected)',
    });
  });

  it('冷启动零实例 + 包不存在 → 「角色包不存在」，不是「请先打开任一会话」', async () => {
    const { provider, posted } = setupColdStart(new Set(['代码助手']));

    const ok = await setDefaultRole(provider, 'ghost');

    expect(ok).toBe(false);
    expect(vscodeConfigMock.cfgUpdate).not.toHaveBeenCalled();
    const message = notices(posted)[0]?.message ?? '';
    expect(message).toBe('Role pack not found: ghost');
    // 旧拒绝路径（与建会话口径不一致的「先打开会话」）必须彻底消失
    expect(message).not.toContain('请先在对话中打开');
    expect(message).not.toContain('没有可校验的角色目录');
  });

  it('目录读不到 → 不写，报中性「无法校验角色包列表」（与「不存在」区分）', async () => {
    const { provider, posted } = setupColdStart(null);

    const ok = await setDefaultRole(provider, '代码助手');

    expect(ok).toBe(false);
    expect(vscodeConfigMock.cfgUpdate).not.toHaveBeenCalled();
    const message = notices(posted)[0]?.message ?? '';
    // 中性措辞：不承诺失败原因是目录 IO 还是包损坏（说明错原因比不说更糟）
    expect(message).toBe(
      'Unable to verify the role pack list; the default role "代码助手" was not written',
    );
    expect(message).not.toContain('角色包不存在');
  });

  it('编目读面未注入 → 不写，报「无法校验角色包列表」（不得乐观放行）', async () => {
    const { provider, posted } = setupColdStart(undefined);

    const ok = await setDefaultRole(provider, '代码助手');

    expect(ok).toBe(false);
    expect(vscodeConfigMock.cfgUpdate).not.toHaveBeenCalled();
    expect(notices(posted)[0]?.message).toContain('Unable to verify the role pack list');
  });

  it('空串 → 取消默认（无需校验：目录读不到也应允许取消）', async () => {
    const { provider, posted } = setupColdStart(null);

    const ok = await setDefaultRole(provider, '');

    expect(ok).toBe(true);
    expect(vscodeConfigMock.cfgUpdate).toHaveBeenCalledWith('defaultRolePack', '', 1);
    expect(notices(posted).at(-1)?.message).toBe(
      'Default role cleared: new sessions will use the system fallback role',
    );
  });
});

describe('settingsPanel.toggleSkillDisabled —— 技能启停开关', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** 调私有 toggleSkillDisabled */
  function handleToggle(
    provider: MemoraSettingsPanel,
    name: string,
    disabled: boolean,
  ): Promise<void> {
    return (
      provider as unknown as { toggleSkillDisabled(n: string, d: boolean): Promise<void> }
    ).toggleSkillDisabled(name, disabled);
  }

  it('禁用：以内核生效集为基补名，整组写回 memora.disabledSkills（ConfigurationTarget.Global）', async () => {
    const agent = {
      skills: { disabledSkillNames: ['a'] },
      on: vi.fn(),
      off: vi.fn(),
    } as unknown as Agent;
    const { provider, posted } = setup(agent);

    await handleToggle(provider, 'b', true);

    // 基数 = 内核生效集（不重读宿主配置副本），禁用 = 补名后整组写回
    expect(vscodeConfigMock.cfgUpdate).toHaveBeenCalledWith(
      'disabledSkills',
      ['a', 'b'],
      vscode.ConfigurationTarget.Global,
    );
    expect(notices(posted)).toEqual([
      { type: 'notice', level: 'info', message: 'Disabled skill "b"' },
    ]);
  });

  it('启用：从生效集中移名后整组写回', async () => {
    const agent = {
      skills: { disabledSkillNames: ['a', 'b'] },
      on: vi.fn(),
      off: vi.fn(),
    } as unknown as Agent;
    const { provider, posted } = setup(agent);

    await handleToggle(provider, 'b', false);

    expect(vscodeConfigMock.cfgUpdate).toHaveBeenCalledWith(
      'disabledSkills',
      ['a'],
      vscode.ConfigurationTarget.Global,
    );
    expect(notices(posted)).toEqual([
      { type: 'notice', level: 'info', message: 'Enabled skill "b"' },
    ]);
  });

  it('冷启动无 Agent（无 skills）→ 仍按同一配置读点写回，不报「未就绪」', async () => {
    // 真机缺陷回归：技能列表在冷启动可见后，开关不能把「还没发首条消息」误报成系统故障。
    const agent = { on: vi.fn(), off: vi.fn() } as unknown as Agent;
    const { provider, posted } = setup(agent);

    await handleToggle(provider, 'b', true);

    // 基数 = 同一读点 readDisabledSkills（配置 mock 未设置 ⇒ 空数组），禁用 = 补名后整组写回
    expect(vscodeConfigMock.cfgUpdate).toHaveBeenCalledWith(
      'disabledSkills',
      ['b'],
      vscode.ConfigurationTarget.Global,
    );
    expect(notices(posted)).toEqual([
      { type: 'notice', level: 'info', message: 'Disabled skill "b"' },
    ]);
  });
});

// ══════════════════════════════════════════════════════════════
// roles_refresh —— 角色包刷新按钮（重扫用户角色包目录对账内核内存池）
// ══════════════════════════════════════════════════════════════

describe('settingsPanel.refreshRolePacks —— 角色包刷新链路', () => {
  const USER_DIR = '/mock/user-packs';

  /** 触发角色包刷新链路（走真实 webview 分发分支；面板已把执行面内联到 roles_refresh 分支） */
  function refresh(provider: MemoraSettingsPanel): Promise<void> {
    return (provider as unknown as { handleMessage(msg: unknown): Promise<void> }).handleMessage({
      type: 'roles_refresh',
    });
  }

  /** 取 notice 列表 */
  function notices(posted: { type: string; level?: string; message?: string }[]) {
    return posted.filter((m) => m.type === 'notice');
  }

  /** 构造带 rpm 桩的 provider（resyncUserPacks 返回值可注入；loadRoles 依赖面与幽灵对账测试同构） */
  function setup(resyncResult: {
    added: number;
    removed: string[];
    updated: string[];
    activeFallback: boolean;
  }): {
    provider: MemoraSettingsPanel;
    posted: { type: string; level?: string; message?: string }[];
    resync: ReturnType<typeof vi.fn>;
  } {
    const posted: { type: string; level?: string; message?: string }[] = [];
    const resync = vi.fn(async () => resyncResult);
    const agent = {
      on: vi.fn(),
      off: vi.fn(),
      rolePackManager: {
        resyncUserPacks: resync,
        listMeta: () => [{ name: 'memora助手' }],
        get: () => undefined,
        activeName: 'memora助手',
      },
    } as unknown as Agent;
    const provider = new MemoraSettingsPanel({} as never, {} as never);
    provider.setAgentFactory(async () => agent);
    provider.setGlobalState({ get: () => undefined, update: vi.fn() } as never);
    provider.setUserRolePacksDir(USER_DIR);
    (provider as unknown as { _panel: unknown })._panel = {
      webview: {
        postMessage: (msg: never) => {
          posted.push(msg);
          return Promise.resolve(true);
        },
      },
    };
    return { provider, posted, resync };
  }

  it('刷新成功 → resync 以用户目录调用 + notice 净差对账结果 + roles_loaded 下发最新列表', async () => {
    const { provider, posted, resync } = setup({
      added: 1,
      removed: ['旧名包'],
      updated: [],
      activeFallback: false,
    });

    await refresh(provider);

    expect(resync).toHaveBeenCalledWith(USER_DIR);
    expect(notices(posted)).toEqual([
      {
        type: 'notice',
        level: 'info',
        message: 'role pack refreshed: 1 added; 1 removed (旧名包)',
      },
    ]);
    expect(posted.some((m) => m.type === 'roles_loaded')).toBe(true);
  });

  it('同名留存（updated）不渲染成「更新」：只在新增/移除/回退有变化时措辞变化（不谎报）', async () => {
    const { provider, posted } = setup({
      added: 0,
      removed: [],
      updated: ['用户打磨'],
      activeFallback: false,
    });

    await refresh(provider);

    expect(notices(posted)).toEqual([
      { type: 'notice', level: 'info', message: 'role pack refreshed: no changes' },
    ]);
  });

  it('零变化 → notice 明示「无变化」（不输出空对账句）', async () => {
    const { provider, posted } = setup({
      added: 0,
      removed: [],
      updated: [],
      activeFallback: false,
    });

    await refresh(provider);

    expect(notices(posted)).toEqual([
      { type: 'notice', level: 'info', message: 'role pack refreshed: no changes' },
    ]);
  });

  it('激活悬空 → notice 含兜底回退提示（文案与内核 §4.1 单链行为一致）', async () => {
    const { provider, posted } = setup({
      added: 0,
      removed: ['用户打磨'],
      updated: [],
      activeFallback: true,
    });

    await refresh(provider);

    const msgs = notices(posted);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.message).toContain('fell back to the default pack');
  });

  it('Agent 未装配（无 rolePackManager）→ 降级为只重推列表，不报未就绪', async () => {
    const posted: { type: string; level?: string; message?: string }[] = [];
    const agent = { on: vi.fn(), off: vi.fn() } as unknown as Agent;
    const provider = new MemoraSettingsPanel({} as never, {} as never);
    provider.setAgentFactory(async () => agent);
    provider.setGlobalState({ get: () => undefined, update: vi.fn() } as never);
    provider.setUserRolePacksDir(USER_DIR);
    (provider as unknown as { _panel: unknown })._panel = {
      webview: {
        postMessage: (msg: never) => {
          posted.push(msg);
          return Promise.resolve(true);
        },
      },
    };

    await refresh(provider);

    // 冷启动没有 Agent：目录读取面本就是现读 ⇒ 重推列表即真实刷新，不把「未发首条消息」当故障
    expect(notices(posted)).toEqual([]);
    expect(posted.some((m) => m.type === 'roles_loaded')).toBe(true);
  });
});

// ══════════════════════════════════════════════════════════════
// roles_save / roles_detail —— 角色策略保存链路（RP-EDIT-1）
// ══════════════════════════════════════════════════════════════

describe('settingsPanel.roles_save / roles_detail —— 角色策略保存链路（RP-EDIT-1）', () => {
  /** 用户角色包目录（来源判定锚：filePath 以此前缀开头 = user，否则 builtin） */
  const USER_DIR = '/mock/user-packs';

  /** 宽类型 posted：需读取 roles_detail_data / roles_loaded 的负载字段 */
  type Posted = { type: string } & Record<string, unknown>;

  /** readFile 读到的原文 fixture：skills + displayName 为「必须保真的其余字段」，strategy 为待替换段 */
  const RAW_MANIFEST = JSON.stringify({
    name: 'writer',
    displayName: '白话方案设计师',
    skills: [{ file: 'skills/write.md' }],
    strategy: { act: { temperature: 0.5 } },
  });

  /**
   * 构造带 rpm 桩的 provider。
   * pack 桩需带 meta/validationIssues/capabilities：保存成功后的 loadRoles 会逐包读取
   * meta.handoffPrompt / validationIssues 等字段（缺 meta 会 TypeError）。
   */
  function setupSave(filePath: string): {
    provider: MemoraSettingsPanel;
    posted: Posted[];
    reload: ReturnType<typeof vi.fn>;
  } {
    const posted: Posted[] = [];
    const reload = vi.fn(async () => {});
    // rpm 桩：get 供寻址、listMeta/activeName 供保存成功后的 loadRoles 刷新下发
    const rpm = {
      get: vi.fn(() => ({
        filePath,
        meta: {},
        validationIssues: [],
        capabilities: [],
      })),
      reload,
      listMeta: vi.fn(() => [{ name: 'writer' }]),
      activeName: 'writer',
    };
    const agent = { rolePackManager: rpm, on: vi.fn(), off: vi.fn() } as unknown as Agent;
    const provider = new MemoraSettingsPanel({} as never, {} as never);
    provider.setAgentFactory(async () => agent);
    provider.setGlobalState({ get: () => undefined, update: vi.fn() } as never);
    provider.setUserRolePacksDir(USER_DIR);
    (provider as unknown as { _panel: unknown })._panel = {
      webview: {
        postMessage: (msg: never) => {
          posted.push(msg);
          return Promise.resolve(true);
        },
      },
    };
    return { provider, posted, reload };
  }

  /** 调私有 handleRolesSave */
  function save(
    provider: MemoraSettingsPanel,
    name: string,
    strategy: Record<string, Record<string, unknown>>,
  ): Promise<void> {
    return (
      provider as unknown as {
        handleRolesSave(n: string, s: Record<string, Record<string, unknown>>): Promise<void>;
      }
    ).handleRolesSave(name, strategy);
  }

  /** 调私有 handleRolesDetail */
  function detail(provider: MemoraSettingsPanel, name: string): Promise<void> {
    return (
      provider as unknown as { handleRolesDetail(n: string): Promise<void> }
    ).handleRolesDetail(name);
  }

  /** 取 notice 列表（宽类型收窄为消息断言面） */
  function saveNotices(posted: Posted[]): { level?: string; message?: string }[] {
    return posted.filter((m) => m.type === 'notice') as { level?: string; message?: string }[];
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(writeFile).mockResolvedValue(undefined);
  });

  it('内置包保存 → extension 侧真拒绝：不读原文、不写盘、不 reload（变异 M1 锁）', async () => {
    const { provider, posted, reload } = setupSave('/mock/builtin/pack-a/manifest.json');

    await save(provider, 'pack-a', { act: { temperature: 0.8 } });

    // 三重拒绝：读原文都不发生（拒绝在链路最前），写盘与 reload 更不可能
    expect(vi.mocked(readFile)).not.toHaveBeenCalled();
    expect(vi.mocked(writeFile)).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    const msgs = saveNotices(posted);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.level).toBe('error');
    expect(msgs[0]?.message).toContain('cannot be edited');
  });

  it('用户包保存 → 全量保真：只换 strategy 段，其余字段保留 + 2 空格尾换行 + reload（变异 M2/M4 锁）', async () => {
    vi.mocked(readFile).mockResolvedValue(RAW_MANIFEST);
    const { provider, posted, reload } = setupSave(`${USER_DIR}/writer/manifest.json`);

    await save(provider, 'writer', { act: { temperature: 0.8 } });

    // 写盘内容：全量保真（skills/displayName 保留）+ strategy 替换 + 标准编排
    expect(vi.mocked(writeFile)).toHaveBeenCalledTimes(1);
    const [path, text] = vi.mocked(writeFile).mock.calls[0]!;
    expect(path).toBe(`${USER_DIR}/writer/manifest.json`);
    expect(text).toMatch(/\n$/);
    expect(text).toContain('\n  "name"');
    const written = JSON.parse(text as string) as Record<string, unknown>;
    expect(written.displayName).toBe('白话方案设计师');
    expect(written.skills).toEqual([{ file: 'skills/write.md' }]);
    expect(written.strategy).toEqual({ act: { temperature: 0.8 } });

    // 装配缓存失效防线：写盘后必须 reload，下个 turn 才能用新配置
    expect(reload).toHaveBeenCalledTimes(1);

    // 回发链：roles_detail_data（弹窗回显新原文）+ roles_loaded（列表徽章刷新）+ notice info
    const detailMsg = posted.find((m) => m.type === 'roles_detail_data');
    expect(detailMsg).toMatchObject({
      name: 'writer',
      source: 'user',
      strategy: { act: { temperature: 0.8 } },
    });
    expect(posted.some((m) => m.type === 'roles_loaded')).toBe(true);
    expect(saveNotices(posted)).toEqual([
      {
        type: 'notice',
        level: 'info',
        message: 'The strategy configuration for "writer" has been saved',
      },
    ]);
  });

  it('策略值越界 → validateManifestText 报 error：不写盘、不 reload（变异 M3 锁）', async () => {
    vi.mocked(readFile).mockResolvedValue(RAW_MANIFEST);
    const { provider, posted, reload } = setupSave(`${USER_DIR}/writer/manifest.json`);

    await save(provider, 'writer', { act: { temperature: 99 } });

    expect(vi.mocked(writeFile)).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    const msgs = saveNotices(posted);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.level).toBe('error');
    expect(msgs[0]?.message).toContain('Save failed');
  });

  it('空 strategy 保存 → 删除 strategy 键（保持「未声明」语义，不固化空对象），其余字段保留', async () => {
    vi.mocked(readFile).mockResolvedValue(RAW_MANIFEST);
    const { provider, posted } = setupSave(`${USER_DIR}/writer/manifest.json`);

    await save(provider, 'writer', {});

    const [, text] = vi.mocked(writeFile).mock.calls[0]!;
    const written = JSON.parse(text as string) as Record<string, unknown>;
    expect(written.strategy).toBeUndefined();
    expect(written.skills).toEqual([{ file: 'skills/write.md' }]);
    // 回发的 detail 数据 strategy 为 undefined（未声明语义透传给弹窗）
    const detailMsg = posted.find((m) => m.type === 'roles_detail_data');
    expect(detailMsg).toMatchObject({ name: 'writer', source: 'user', strategy: undefined });
  });

  it('roles_detail → 读 manifest 原文回发（初值真源 = 文件，非装配值）', async () => {
    vi.mocked(readFile).mockResolvedValue(RAW_MANIFEST);
    const { provider, posted } = setupSave(`${USER_DIR}/writer/manifest.json`);

    await detail(provider, 'writer');

    expect(vi.mocked(readFile)).toHaveBeenCalledWith(`${USER_DIR}/writer/manifest.json`, 'utf-8');
    const detailMsg = posted.find((m) => m.type === 'roles_detail_data');
    expect(detailMsg).toMatchObject({
      name: 'writer',
      source: 'user',
      strategy: { act: { temperature: 0.5 } },
    });
  });

  it('内置包 roles_detail → 查看放行（source: builtin）；受限的是编辑而非查看', async () => {
    vi.mocked(readFile).mockResolvedValue(RAW_MANIFEST);
    const { provider, posted } = setupSave('/mock/builtin/pack-a/manifest.json');

    await detail(provider, 'pack-a');

    const detailMsg = posted.find((m) => m.type === 'roles_detail_data');
    expect(detailMsg).toMatchObject({
      name: 'pack-a',
      source: 'builtin',
      strategy: { act: { temperature: 0.5 } },
    });
  });
});

describe('settingsPanel.loadRoles —— 读期队伍健康检测（只读标注，不写回）', () => {
  /**
   * 场景：存储残留受损队伍（如内置包收紧删掉「方案设计师」）。
   * 不变量（2026-10-08 语义变更，推翻旧「清理写回」）：
   *   - 存储原样保留（零 update，宿主不静默改用户数据）；
   *   - roles_loaded 下发的 teams 附加检测字段（leaderMissing/missingMembers），
   *     角色页据此持久标注，清理/修复由用户主动触发；
   *   - 健康组不带标记字段（不产生无意义字段）。
   */
  it('存储含幽灵队伍 → 下发检测字段标注 + 零写回（数据原样保留）', async () => {
    // agent 桩：只含 loadRoles 消费面（ensureAgent 的事件绑定 + listMeta/get/activeName）
    const agent = {
      on: vi.fn(),
      off: vi.fn(),
      rolePackManager: {
        listMeta: () => [{ name: 'memora助手' }],
        get: () => undefined,
        activeName: 'memora助手',
      },
    } as unknown as Agent;
    // globalState 桩：get 读当前值；update 必须零调用（只读语义）
    const store = [{ leader: '方案设计师', members: ['memora助手'] }];
    const globalUpdate = vi.fn();
    const posted: { type: string; teams?: unknown }[] = [];
    const provider = new MemoraSettingsPanel({} as never, {} as never);
    provider.setAgentFactory(async () => agent);
    provider.setGlobalState({ get: () => store, update: globalUpdate } as never);
    (provider as unknown as { _panel: unknown })._panel = {
      webview: {
        postMessage: (msg: never) => {
          posted.push(msg);
          return Promise.resolve(true);
        },
      },
    };

    await (provider as unknown as { loadRoles(): Promise<void> }).loadRoles();

    // 不写回：队伍数据保留在存储（删除权交还用户）
    expect(globalUpdate).not.toHaveBeenCalled();
    // 检测字段随载荷下发：组长失效 → 遗留队伍标注
    const rolesLoaded = posted.find((m) => m.type === 'roles_loaded');
    expect(rolesLoaded?.teams).toEqual([
      { leader: '方案设计师', members: ['memora助手'], leaderMissing: true, missingMembers: [] },
    ]);
  });

  it('健康队伍 → 原样下发，不带检测标记字段', async () => {
    const agent = {
      on: vi.fn(),
      off: vi.fn(),
      rolePackManager: {
        listMeta: () => [{ name: 'A' }, { name: 'B' }],
        get: () => undefined,
        activeName: 'A',
      },
    } as unknown as Agent;
    const store = [{ leader: 'A', members: ['B'] }];
    const globalUpdate = vi.fn();
    const posted: { type: string; teams?: unknown }[] = [];
    const provider = new MemoraSettingsPanel({} as never, {} as never);
    provider.setAgentFactory(async () => agent);
    provider.setGlobalState({ get: () => store, update: globalUpdate } as never);
    (provider as unknown as { _panel: unknown })._panel = {
      webview: {
        postMessage: (msg: never) => {
          posted.push(msg);
          return Promise.resolve(true);
        },
      },
    };

    await (provider as unknown as { loadRoles(): Promise<void> }).loadRoles();

    expect(globalUpdate).not.toHaveBeenCalled();
    const rolesLoaded = posted.find((m) => m.type === 'roles_loaded');
    expect(rolesLoaded?.teams).toEqual([{ leader: 'A', members: ['B'] }]);
  });
});

// ══════════════════════════════════════════════════════════════
// switchTab 导航兜底 —— 关 tab 后 pending 保留（openRoles/configureModel 落点）
// ══════════════════════════════════════════════════════════════

describe('settingsPanel.switchTab —— 导航落点兜底（不可投递时只记 pending）', () => {
  /**
   * 被测不变量：
   *   导航指令（settings_switch_tab）只在**可投递**时投出并清 pending——`_panel` 存在不算可投递。
   *   三种不可投递形态各有一例：① panel 已销毁（关 tab）② panel 已建但未 ready ③ 已 ready 但不可见。
   *   任一形态下若「投出即清」，用户会落在默认「记忆」页且宿主侧无痕（旧实现漏的正是 ②③）。
   */
  type PostedMsg = { type: string; tab?: string };
  let posted: PostedMsg[];
  let provider: MemoraSettingsPanel;
  /** mock 面板的 dispose 触发器（捕获 open 内注册的 onDidDispose 回调） */
  let fireDispose: () => void;
  /** mock 面板的可见性变化触发器（**先改 `panel.visible` 再发事件**，对齐 VS Code 时序：
   *  事件发出时 panel 状态已是新值——否则被测代码读 `_panel.visible` 会读到旧值，测的是 mock 的形状） */
  let setPanelVisible: ((visible: boolean) => void) | undefined;
  /** mock 面板的 onDidReceiveMessage 回调（ready 握手入口） */
  let receiveMsg: ((msg: unknown) => void) | undefined;

  /** 构造 createWebviewPanel 返回的最小 WebviewPanel mock（捕获 dispose/message/可见性回调） */
  function makePanel(): {
    reveal: ReturnType<typeof vi.fn>;
    visible: boolean;
    webview: unknown;
    onDidDispose: (cb: () => void) => { dispose(): void };
    onDidChangeViewState: (cb: (e: { webviewPanel: { visible: boolean } }) => void) => {
      dispose(): void;
    };
  } {
    receiveMsg = undefined;
    setPanelVisible = undefined;
    const panel = {
      reveal: vi.fn(),
      // 真实 panel 创建即可见（createWebviewPanel 传 ViewColumn.Active）⇒ mock 同形态，
      // 否则「可见才投递」判据在默认值上与真机相反，测出来的是 mock 的形状
      visible: true,
      webview: {
        options: undefined,
        html: '',
        cspSource: 'test-csp',
        // buildHtml 只消费 toString（scriptUri 拼 HTML）
        asWebviewUri: () => ({ toString: () => 'mock://settingsView.js' }),
        onDidReceiveMessage: (cb: (msg: unknown) => void) => {
          receiveMsg = cb;
          return { dispose: vi.fn() };
        },
        postMessage: (msg: PostedMsg) => {
          posted.push(msg);
          return Promise.resolve(true);
        },
      },
      onDidDispose: (cb: () => void) => {
        fireDispose = cb;
        return { dispose: vi.fn() };
      },
      onDidChangeViewState: (cb: (e: { webviewPanel: { visible: boolean } }) => void) => {
        setPanelVisible = (visible) => {
          panel.visible = visible;
          cb({ webviewPanel: { visible } });
        };
        return { dispose: vi.fn() };
      },
    };
    return panel;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    posted = [];
    // open 单例路径：每次创建返回新 mock panel（dispose 后再 open 视为重建）
    vscodeConfigMock.createWebviewPanel.mockImplementation(() => makePanel());
    // ready 分支的数据推送（loadRoles/loadConfig/…）与导航兜底无关，置空隔离。
    // 安全状态 / 搜索引擎 / 归档偏好三条已外置到 helpers/settingsStatusPush.ts（不再有类私有方法）：
    // 它们是「读 mock 配置 → post 一条」的纯动作，无需 stub；导航断言只按 settings_switch_tab 过滤。
    provider = new MemoraSettingsPanel({} as never, {} as never);
    provider.setAgentFactory(async () => ({ on: vi.fn(), off: vi.fn() }) as unknown as Agent);
    provider.setGlobalState({ get: () => undefined, update: vi.fn() } as never);
    // 2026-11-09（B7）：白名单状态推送已外置到 securityServerOps（`loadAllowedPathsStatusOp`），
    // 不再是类私有方法 ⇒ 从 stub 清单移除；它同样是「读配置 → post」的纯动作。
    (['loadRoles', 'loadConfig', 'loadMemory', 'loadSkills'] as const).forEach((m) => {
      vi.spyOn(provider as unknown as Record<string, () => Promise<void>>, m).mockResolvedValue(
        undefined,
      );
    });
  });

  /** 走面板真实入口（handleMessage）发 ready 握手——不直改 `_webviewReady`，钉的是行为 */
  async function sendReady(): Promise<void> {
    await (provider as unknown as { handleMessage(m: unknown): Promise<void> }).handleMessage({
      type: 'ready',
    });
  }

  /** 读私有缓冲（pending 是「尚未投出」的唯一证据） */
  function pendingTab(): string | undefined {
    return (provider as unknown as { _pendingTab: string | undefined })._pendingTab;
  }

  it('open → dispose → switchTab：不向死 panel 发消息，pending 保留并在 ready 后补发', async () => {
    provider.open();

    // 关 tab → 引用清理，_panel 不残留死对象
    fireDispose();
    expect((provider as unknown as { _panel: unknown })._panel).toBeUndefined();

    // 死 panel 下导航：不得 post（发了也是静默丢弃），pending 必须保留
    provider.switchTab('roles');
    expect(posted.filter((m) => m.type === 'settings_switch_tab')).toEqual([]);
    expect(pendingTab()).toBe('roles');

    // 重新打开（新面板），随后新面板 ready 握手 → 补发待切选项卡
    provider.open();
    await sendReady();
    expect(posted.filter((m) => m.type === 'settings_switch_tab')).toEqual([
      { type: 'settings_switch_tab', tab: 'roles' },
    ]);
    expect(pendingTab()).toBeUndefined();
  });

  it('open 后未 ready → switchTab 只记 pending 不投递；ready 后补发一次', async () => {
    provider.open();

    // open→ready 之间脚本还没挂监听器：postMessage 契约原文「true does not mean that the
    // message was actually received … no message listeners may have been hooked up」
    // ⇒ 判据若写「_panel 存在」就会投出即清：指令丢了、pending 也没了，用户落在默认「记忆」页，
    // 宿主侧连日志都没有（2026-10-26 前的实现正是如此）。
    provider.switchTab('mcp');
    expect(posted.filter((m) => m.type === 'settings_switch_tab')).toEqual([]);
    expect(pendingTab()).toBe('mcp');

    await sendReady();
    expect(posted.filter((m) => m.type === 'settings_switch_tab')).toEqual([
      { type: 'settings_switch_tab', tab: 'mcp' },
    ]);
    expect(pendingTab()).toBeUndefined();
  });

  it('已 ready 但面板在后台 → switchTab 只记 pending；转可见时补发（隐藏态投递按不可靠处理）', async () => {
    provider.open();
    await sendReady();

    // 官方两处注释对「隐藏 webview 能否收到消息」说法相反（见 settingsPanel 文件头）
    // ⇒ 不信任何一侧，按不可靠设计：不可见时只记 pending，转可见时再投。
    setPanelVisible?.(false);
    provider.switchTab('security');
    expect(posted.filter((m) => m.type === 'settings_switch_tab')).toEqual([]);
    expect(pendingTab()).toBe('security');

    setPanelVisible?.(true);
    expect(posted.filter((m) => m.type === 'settings_switch_tab')).toEqual([
      { type: 'settings_switch_tab', tab: 'security' },
    ]);
    expect(pendingTab()).toBeUndefined();
  });

  it('已 ready 且可见 → switchTab 立即 post 且清 pending（正常路径不延迟）', async () => {
    provider.open();
    await sendReady();

    provider.switchTab('config');

    expect(posted.filter((m) => m.type === 'settings_switch_tab')).toEqual([
      { type: 'settings_switch_tab', tab: 'config' },
    ]);
    expect(pendingTab()).toBeUndefined();
  });

  it('MODEL-PICKER-ADD-1：addProvider 与 tab 同槽缓冲，ready 前不丢、补发一次且同槽清空', async () => {
    provider.open();

    // 面板未 ready：导航带 addProvider 只记缓冲，不得提前投递
    provider.switchTab('config', true);
    expect(posted.filter((m) => m.type === 'settings_switch_tab')).toEqual([]);
    expect(pendingTab()).toBe('config');

    await sendReady();
    expect(posted.filter((m) => m.type === 'settings_switch_tab')).toEqual([
      { type: 'settings_switch_tab', tab: 'config', addProvider: true },
    ]);
    expect(pendingTab()).toBeUndefined();
    expect(
      (provider as unknown as { _pendingAddProvider: true | undefined })._pendingAddProvider,
    ).toBeUndefined();
  });

  it('MODEL-PICKER-ADD-1：不传 addProvider 的切页产物逐字不变（既有导航零回归）', async () => {
    provider.open();
    await sendReady();
    provider.switchTab('config');
    expect(posted.filter((m) => m.type === 'settings_switch_tab')).toEqual([
      { type: 'settings_switch_tab', tab: 'config' },
    ]);
  });

  /**
   * DEEPLINK-RETURN-1：深链新增模型保存成功后把焦点交回对话侧栏。
   * 用既有 viewType.focus 命令（roles_handoff 同款），零新协议 / 零新命令 / 零新配置字段。
   * 这里走 handleMessage 真实入口 + store.save stub，钉的是行为而非私有字段形状。
   */
  async function saveConfig(ok: boolean): Promise<void> {
    (provider as unknown as { store: { save: ReturnType<typeof vi.fn> } }).store = {
      save: vi.fn().mockResolvedValue({ ok, ...(ok ? {} : { message: 'boom' }) }),
    } as never;
    await (provider as unknown as { handleMessage(m: unknown): Promise<void> }).handleMessage({
      type: 'cfg_save',
      config: { name: 'deeplink-provider', model: 'm' },
      isEditing: false,
    });
  }

  it('DEEPLINK-RETURN-1：深链 addProvider → 保存成功 → 仅聚焦对话侧栏一次，意图消费清零', async () => {
    provider.open();
    await sendReady();
    provider.switchTab('config', true);
    await saveConfig(true);

    expect(vscode.commands.executeCommand).toHaveBeenCalledTimes(1);
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('memora.chat.focus');
    expect(
      (provider as unknown as { _returnToChatAfterSave: boolean })._returnToChatAfterSave,
    ).toBe(false);
  });

  it('DEEPLINK-RETURN-1：普通切页保存成功不抢焦点（既有 configureModel 路径零回归）', async () => {
    provider.open();
    await sendReady();
    provider.switchTab('config');
    await saveConfig(true);

    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('DEEPLINK-RETURN-1：保存失败不消费回程意图，重试成功仍回焦（失败可恢复）', async () => {
    provider.open();
    await sendReady();
    provider.switchTab('config', true);
    await saveConfig(false);
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
    expect(
      (provider as unknown as { _returnToChatAfterSave: boolean })._returnToChatAfterSave,
    ).toBe(true);

    vi.mocked(vscode.commands.executeCommand).mockClear();
    await saveConfig(true);
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('memora.chat.focus');
  });

  it('重复 open 复用同一 panel：只 reveal 不新建（单例判据）', () => {
    provider.open();
    const panel = (provider as unknown as { _panel: { reveal: ReturnType<typeof vi.fn> } })._panel;

    provider.open();

    expect(vscodeConfigMock.createWebviewPanel).toHaveBeenCalledTimes(1);
    expect((provider as unknown as { _panel: unknown })._panel).toBe(panel);
    expect(panel.reveal).toHaveBeenCalledTimes(1);
    // receiveMsg 断言占位避免 unused（面板已注册消息回调）
    expect(receiveMsg).toBeDefined();
  });

  it('open 建 panel 时设 retainContextWhenHidden（切 tab 不丢六页表单草稿）', () => {
    provider.open();

    // 钉在 createWebviewPanel 的第 4 参 options 上：该选项缺失时「改一半配置去看代码、
    // 切回来」会丢全部草稿，而其余用例全绿（重建路径不经过任何现有断言）⇒ 只能由本用例守。
    // 曾经的假前提「panel 无 retainContextWhenHidden 选项」即由此类无断言缺口放过。
    const options = vscodeConfigMock.createWebviewPanel.mock.calls[0]?.[3] as
      { enableScripts?: boolean; retainContextWhenHidden?: boolean } | undefined;
    expect(options?.enableScripts).toBe(true);
    expect(options?.retainContextWhenHidden).toBe(true);
  });

  it('由隐藏转可见 → 补发 pending + 全量补刷一次；隐藏态不补刷', () => {
    provider.open();
    const refreshSpy = vi.spyOn(provider as unknown as { refreshAll(): void }, 'refreshAll');

    expect(setPanelVisible).toBeDefined();
    setPanelVisible?.(false);
    expect(refreshSpy).not.toHaveBeenCalled();

    setPanelVisible?.(true);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });
});

/**
 * 草稿期角色切换（2026-11-07 用户否掉初版「草稿期不可切换」后重定）
 *
 * 草稿没有会话 id、没有 Agent，但角色目录与切换**都不是新通道**：
 *   - 目录 = 角色包目录编目（与建会话 / 设为默认同一读面）或已登记实例的 `rolePackManager`；
 *     编目不依赖任何已装配实例 ⇒ 首装用户不必先发一条消息就能选角色；
 *   - 选择只写草稿内存（经 extension 注入的读写桥），落盘随建会话那一次
 *     `updateSessionMeta`（硬判据见 `chatPanelSessionAgents.test.ts` 的草稿选包用例）。
 *
 * 本组钉住四件事：① 成功 = 写桥 setName + roles_loaded 高亮所选 + **全程不装配**；
 * ② 不存在的包 = 失败并告知；③ 编目读不到 = 如实失败（不装配、不静默记下）；
 * ④ 未选时「当前角色」= 内核兜底包（**不是**列表第一个——那是第二份回落真源）。
 */
describe('settingsPanel.activateRole —— 草稿期角色切换', () => {
  /** 草稿态 Agent 桩：只提供角色目录读面；切换入口应零调用 */
  function draftAgentStub(names: readonly string[]): {
    agent: Agent;
    get: ReturnType<typeof vi.fn>;
    switchRolePack: ReturnType<typeof vi.fn>;
  } {
    const get = vi.fn((name: string) =>
      names.includes(name) ? { name, meta: {}, traits: {} } : undefined,
    );
    const switchRolePack = vi.fn(() => true);
    const agent = {
      rolePackManager: {
        activeName: names[0],
        get,
        listMeta: () => names.map((n) => ({ name: n, displayName: n, description: '' })),
        getActive: () => undefined,
      },
      switchRolePack,
      getRolePackSwitchLockStatus: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
    } as unknown as Agent;
    return { agent, get, switchRolePack };
  }

  /** 造草稿态 provider：isDraftSession 恒 true；peekAgent = 已登记实例（undefined = 无实例）。
   *  `catalog` 注入角色包编目（null = 读不到；undefined = 未注入）。
   *  `injectBridge: false` 模拟 extension 未注入读写桥（生产缺陷形态：没有记录选择的地方）。 */
  function draftSetup(
    peeked: Agent | undefined,
    opts: { injectBridge?: boolean; catalog?: string[] | null } = {},
  ): {
    provider: MemoraSettingsPanel;
    posted: { type: string; level?: string; message?: string }[];
    setName: ReturnType<typeof vi.fn>;
    getAgent: ReturnType<typeof vi.fn>;
  } {
    const posted: { type: string; level?: string; message?: string }[] = [];
    const getAgent = vi.fn(async () => peeked as Agent);
    // 读写桥按生产形态「同一份存储」：getName 立即读回 setName 刚写入的值
    // （生产 = chatProvider 草稿内存：getDraftRolePackName / setDraftRolePack 同一字段）
    let selected: string | undefined;
    const getName = vi.fn(() => selected);
    const setName = vi.fn((name: string) => {
      selected = name;
    });
    const provider = new MemoraSettingsPanel({} as never, {} as never);
    // 第 2/3/4 参：草稿目录读已登记实例、会话解析为空串、草稿判据恒 true
    provider.setAgentFactory(
      getAgent,
      () => peeked,
      () => '',
      () => true,
    );
    provider.setGlobalState({ get: () => undefined, update: vi.fn() } as never);
    // 草稿选择的存在性校验面 = 目录编目（与建会话同一读面）
    if (opts.catalog !== undefined) {
      provider.setRolePackCatalog(async () => (opts.catalog ? new Set(opts.catalog) : null));
    }
    // 默认注入（生产接线正常形态）；`injectBridge: false` 只在「桥未注入」用例里用
    if (opts.injectBridge !== false) provider.setDraftRolePackAccess({ getName, setName });
    (provider as unknown as { _panel: unknown })._panel = {
      webview: {
        postMessage: (msg: never) => {
          posted.push(msg);
          return Promise.resolve(true);
        },
      },
    };
    return { provider, posted, setName, getAgent };
  }

  it('选有效包 → 成功、写草稿桥、roles_loaded 高亮所选；全程不装配也不调内核切换入口', async () => {
    const { agent, switchRolePack } = draftAgentStub(['代码助手', '只读项目顾问']);
    const { provider, posted, setName, getAgent } = draftSetup(agent, {
      catalog: ['代码助手', '只读项目顾问'],
    });

    const ok = await activateRole(provider, '只读项目顾问');

    expect(ok).toBe(true);
    expect(setName).toHaveBeenCalledWith('只读项目顾问');
    // 拦在装配之前：草稿不装配 Agent（否则会绑到错误会话）
    expect(getAgent).not.toHaveBeenCalled();
    // 草稿没有 Agent 可切：内核唯一切换入口一次都不能被调（调了就是作用在错误会话上）
    expect(switchRolePack).not.toHaveBeenCalled();
    const loaded = posted.filter((m) => m.type === 'roles_loaded').at(-1) as unknown as {
      activeName: string;
    };
    // 草稿没有 rolePackSwitched 事件 ⇒ 必须显式重推，否则角色页「当前」高亮停在旧值
    expect(loaded.activeName).toBe('只读项目顾问');
  });

  it('冷启动无已登记实例 + 编目可读 → 选中成功（不再要求先发一条消息）', async () => {
    // 真机缺陷回归：首装草稿页没有任何 Agent，旧实现因此拒绝选角色。
    const { provider, posted, setName, getAgent } = draftSetup(undefined, {
      catalog: ['代码助手'],
    });

    const ok = await activateRole(provider, '代码助手');

    expect(ok).toBe(true);
    expect(setName).toHaveBeenCalledWith('代码助手');
    expect(getAgent).not.toHaveBeenCalled();
    const loaded = posted.filter((m) => m.type === 'roles_loaded').at(-1) as unknown as {
      activeName: string;
    };
    expect(loaded.activeName).toBe('代码助手');
  });

  it('选不存在的包 → false + 「角色包不存在」，不写草稿桥', async () => {
    const { agent } = draftAgentStub(['代码助手']);
    const { provider, posted, setName, getAgent } = draftSetup(agent, { catalog: ['代码助手'] });

    const ok = await activateRole(provider, 'ghost');

    expect(ok).toBe(false);
    expect(setName).not.toHaveBeenCalled();
    expect(getAgent).not.toHaveBeenCalled();
    expect(notices(posted)).toEqual([
      { type: 'notice', level: 'error', message: 'Role pack not found: ghost' },
    ]);
  });

  it('编目读不到 → 如实失败（不装配、不静默记下选择）', async () => {
    const { provider, posted, setName, getAgent } = draftSetup(undefined, { catalog: null });

    const ok = await activateRole(provider, '代码助手');

    expect(ok).toBe(false);
    expect(getAgent).not.toHaveBeenCalled();
    expect(setName).not.toHaveBeenCalled();
    expect(notices(posted)).toEqual([
      {
        type: 'notice',
        level: 'error',
        message: 'Unable to verify the role pack list',
      },
    ]);
  });

  it('实例已登记但草稿桥未注入 → 返回 false + 错误提示（不静默成功）', async () => {
    // 生产缺陷形态：extension 漏接线时旧实现短路 setName 后仍 return true ⇒ UI 报成功但选择没记下。
    // 变异靶标：把入口的未注入分支改回 `return true` ⇒ 本例首条断言转红。
    const { agent } = draftAgentStub(['代码助手']);
    const { provider, posted, setName, getAgent } = draftSetup(agent, {
      injectBridge: false,
      catalog: ['代码助手'],
    });

    const ok = await activateRole(provider, '代码助手');

    expect(ok).toBe(false);
    expect(setName).not.toHaveBeenCalled();
    expect(getAgent).not.toHaveBeenCalled();
    expect(notices(posted)).toEqual([
      {
        type: 'notice',
        level: 'error',
        message:
          'The draft role switching channel is not ready, so the selection cannot be recorded. Please try again later.',
      },
    ]);
  });

  it('冷启动无实例 + 注入目录加载器 → 角色列表照常下发（不再「已加载 0 个」）', async () => {
    // 真机缺陷回归：首装草稿页没有 Agent，旧实现只读已登记实例 ⇒ 列表恒空。
    const { provider, posted, getAgent } = draftSetup(undefined);
    const rpm = {
      activeName: undefined,
      listMeta: () => [{ name: '代码助手', displayName: '代码助手', description: '说明' }],
      get: () => undefined,
    } as unknown as RolePackManager;
    provider.setRolePackLoader(async () => rpm);

    await (provider as unknown as { loadRoles(): Promise<void> }).loadRoles();

    expect(getAgent).not.toHaveBeenCalled();
    const loaded = posted.filter((m) => m.type === 'roles_loaded').at(-1) as unknown as {
      packs: { name: string }[];
      activeName: string;
    };
    expect(loaded.packs.map((p) => p.name)).toEqual(['代码助手']);
    // 未显式选角色 ⇒ 当前 = 内核兜底包（不是 packs[0]，那是第二份回落真源）
    expect(loaded.activeName).toBe(BUILTIN_FALLBACK_PACK);
  });

  it('未选角色 → 「当前角色」= 内核兜底包，不拿列表第一个冒充', async () => {
    // 列表第一个刻意不是兜底包：若宿主写成 packs[0]，本条转红
    const { agent } = draftAgentStub(['代码助手', '只读项目顾问']);
    const { provider, posted } = draftSetup(agent);

    await (provider as unknown as { loadRoles(): Promise<void> }).loadRoles();

    const loaded = posted.filter((m) => m.type === 'roles_loaded').at(-1) as unknown as {
      activeName: string;
      packs: unknown[];
    };
    expect(loaded.packs).toHaveLength(2);
    // 默认包判据只能来自内核导出常量（装配 §4.1 实际生效值），不是宿主自造的名单首项
    expect(loaded.activeName).toBe(BUILTIN_FALLBACK_PACK);
    expect(loaded.activeName).not.toBe('代码助手');
  });
});

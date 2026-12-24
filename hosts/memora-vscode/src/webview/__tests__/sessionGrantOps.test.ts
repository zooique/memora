/**
 * 输入区会话授权宿主侧（S2 · sessionGrantOps）测试
 *
 * 覆盖：
 *   - refresh / toggle：候选 = 已连接且当前角色未挂载；授权下穿 setAgentSessionGrantedServers；
 *     撤销即时收窄；不在池内报错且仍推快照；
 *   - 规范化：已授权 server 被角色挂载 / 移出池后自动摘除（不让 pill 撤销「无行为变化」）；
 *   - §5.4：未连接 server 被指定 ⇒ 先弹确认；取消不写配置不拉起；确认后启用配置 + 热更，
 *     失败走 notice error 且不授权；
 *   - 切会话 clear：清空授权 + 纪元隔离在途异步（确认回来也不写进新会话）。
 */
// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '@zooique/memora';
import type { ExtensionToWebviewMessage } from '../../shared/protocol.js';

const h = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  update: (_key: string, _value: unknown): Promise<void> => Promise.resolve(),
  servers: [] as Array<{ name: string; state: string; error?: string }>,
  choice: vi.fn(),
  reconcile: vi.fn(),
  setGranted: vi.fn(),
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
      update: (key: string, value: unknown): Promise<void> => h.update(`memora.${key}`, value),
    }),
  },
}));

vi.mock('../../extension/host/mcp/runtime.js', () => ({
  getMcpServerStatus: () => ({ servers: h.servers, omitted: [] }),
  reconcileMcpConfig: (...args: unknown[]) => h.reconcile(...args),
  setAgentSessionGrantedServers: (...args: unknown[]) => h.setGranted(...args),
}));

vi.mock('../../extension/host/ui/confirmModal.js', () => ({
  choiceModal: (...args: unknown[]) => h.choice(...args),
  threeWayModal: vi.fn(),
}));

import { createSessionGrantOps, type SessionGrantDeps } from '../panels/sessionGrantOps.js';

const AGENT = { tools: {} } as unknown as Agent;

function setup(activeRolePack: string | null = 'roleA'): {
  deps: SessionGrantDeps;
  posted: ExtensionToWebviewMessage[];
  ops: ReturnType<typeof createSessionGrantOps>;
  setAgent: (agent: Agent | undefined) => void;
  setSession: (id: string) => void;
} {
  const posted: ExtensionToWebviewMessage[] = [];
  let agent: Agent | undefined = AGENT;
  let sessionId = 's1';
  const deps: SessionGrantDeps = {
    post: (msg) => posted.push(msg),
    getAgent: () => agent,
    ensureAgent: async () => {
      agent = AGENT;
    },
    activeRolePack: () => activeRolePack,
    getSessionId: () => sessionId,
  };
  return {
    deps,
    posted,
    ops: createSessionGrantOps(deps),
    setAgent: (next) => {
      agent = next;
    },
    setSession: (id) => {
      sessionId = id;
    },
  };
}

const lastState = (posted: ExtensionToWebviewMessage[]) => {
  const msg = [...posted].reverse().find((m) => m.type === 'session_grant');
  return msg && 'state' in msg ? msg.state : undefined;
};

beforeEach(() => {
  h.data = {};
  h.update = async (key, value) => {
    h.data[key] = value;
  };
  h.servers = [
    { name: 'srv-a', state: 'running' },
    { name: 'srv-b', state: 'running' },
    { name: 'srv-c', state: 'disabled' },
  ];
  h.choice.mockReset();
  h.reconcile.mockReset().mockResolvedValue({ ok: true });
  h.setGranted.mockReset();
});

describe('会话授权 refresh / toggle', () => {
  it('refresh：候选只含已连接且当前角色未挂载的 server；同步执行器为空集', () => {
    h.data['memora.mounts'] = [{ rolePack: 'roleA', kind: 'server', ref: 'srv-a' }];
    const { ops, posted } = setup('roleA');
    ops.refresh();
    expect(lastState(posted)).toEqual({
      granted: [],
      candidates: ['srv-b'],
      disconnected: ['srv-c'],
    });
    expect(h.setGranted).toHaveBeenCalledWith(AGENT, []);
  });

  it('disconnected：列可拉起的未连接池内 server（disabled / failed / pending），排除 invalid / 已挂载 / 已授权', () => {
    h.servers = [
      { name: 'srv-a', state: 'running' },
      { name: 'srv-c', state: 'disabled' },
      { name: 'srv-d', state: 'failed' },
      { name: 'srv-e', state: 'pending' },
      { name: 'srv-f', state: 'invalid' },
      { name: 'srv-g', state: 'disabled' },
    ];
    h.data['memora.mounts'] = [{ rolePack: 'roleA', kind: 'server', ref: 'srv-g' }];
    const { ops, posted } = setup('roleA');
    ops.refresh();
    expect(lastState(posted)).toEqual({
      granted: [],
      candidates: ['srv-a'],
      disconnected: ['srv-c', 'srv-d', 'srv-e'],
    });
  });

  it('toggle 授权 / 撤销：下穿内核、推快照；已授权出现在 granted 与候选', async () => {
    h.data['memora.mounts'] = [{ rolePack: 'roleA', kind: 'server', ref: 'srv-a' }];
    const { ops, posted } = setup('roleA');
    await ops.handleAction({ action: 'toggle', server: 'srv-b', granted: true });
    expect(h.setGranted).toHaveBeenLastCalledWith(AGENT, ['srv-b']);
    expect(lastState(posted)).toEqual({
      granted: ['srv-b'],
      candidates: ['srv-b'],
      disconnected: ['srv-c'],
    });

    await ops.handleAction({ action: 'toggle', server: 'srv-b', granted: false });
    expect(h.setGranted).toHaveBeenLastCalledWith(AGENT, []);
    expect(lastState(posted)).toEqual({
      granted: [],
      candidates: ['srv-b'],
      disconnected: ['srv-c'],
    });
  });

  it('规范化：已授权 server 被角色挂载后 refresh 自动摘除（不留下无效 pill）', async () => {
    h.data['memora.mounts'] = [{ rolePack: 'roleA', kind: 'server', ref: 'srv-a' }];
    const { ops, posted } = setup('roleA');
    await ops.handleAction({ action: 'toggle', server: 'srv-b', granted: true });
    h.data['memora.mounts'] = [
      { rolePack: 'roleA', kind: 'server', ref: 'srv-a' },
      { rolePack: 'roleA', kind: 'server', ref: 'srv-b' },
    ];
    ops.refresh();
    expect(lastState(posted)).toEqual({
      granted: [],
      candidates: [],
      disconnected: ['srv-c'],
    });
    expect(h.setGranted).toHaveBeenLastCalledWith(AGENT, []);
  });

  it('不在池内的 server：拒绝并 notice error，仍推快照', async () => {
    h.data['memora.mounts'] = [{ rolePack: 'roleA', kind: 'server', ref: 'srv-a' }];
    const { ops, posted } = setup('roleA');
    await ops.handleAction({ action: 'toggle', server: 'ghost', granted: true });
    expect(h.setGranted).toHaveBeenLastCalledWith(AGENT, []);
    expect(lastState(posted)).toEqual({
      granted: [],
      candidates: ['srv-b'],
      disconnected: ['srv-c'],
    });
    expect(posted.some((m) => m.type === 'notice' && m.level === 'error')).toBe(true);
  });
});

describe('§5.4 未连接 server：先问、确认后拉起', () => {
  it('取消确认：不写配置、不热更、不授权', async () => {
    h.data['memora.mcpServers'] = [{ name: 'srv-c', command: 'node', enabled: false }];
    h.choice.mockResolvedValue(null);
    const { ops, posted } = setup('roleA');
    await ops.handleAction({ action: 'toggle', server: 'srv-c', granted: true });
    expect(h.choice).toHaveBeenCalledTimes(1);
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.data['memora.mcpServers']).toEqual([
      { name: 'srv-c', command: 'node', enabled: false },
    ]);
    expect(lastState(posted)?.granted).toEqual([]);
  });

  it('确认连接：启用配置 + 热更；成功后才写入会话授权', async () => {
    h.data['memora.mcpServers'] = [{ name: 'srv-c', command: 'node', enabled: false }];
    h.choice.mockResolvedValue('primary');
    h.reconcile.mockImplementation(async () => {
      h.servers = h.servers.map((s) =>
        s.name === 'srv-c' ? { name: 'srv-c', state: 'running' } : s,
      );
      return { ok: true };
    });
    const { ops, posted } = setup('roleA');
    await ops.handleAction({ action: 'toggle', server: 'srv-c', granted: true });
    expect(h.data['memora.mcpServers']).toEqual([
      { name: 'srv-c', command: 'node', enabled: true },
    ]);
    expect(h.reconcile).toHaveBeenCalledTimes(1);
    expect(h.setGranted).toHaveBeenLastCalledWith(AGENT, ['srv-c']);
    expect(lastState(posted)).toEqual({
      granted: ['srv-c'],
      candidates: ['srv-a', 'srv-b', 'srv-c'],
      disconnected: [],
    });
  });

  it('热更成功但 server 仍非 running：notice error，不授权', async () => {
    h.data['memora.mcpServers'] = [{ name: 'srv-c', command: 'node', enabled: true }];
    h.choice.mockResolvedValue('primary');
    h.reconcile.mockResolvedValue({ ok: true });
    h.servers = h.servers.map((s) =>
      s.name === 'srv-c' ? { name: 'srv-c', state: 'failed', error: 'boom' } : s,
    );
    const { ops, posted } = setup('roleA');
    await ops.handleAction({ action: 'toggle', server: 'srv-c', granted: true });
    const err = posted.find(
      (m): m is Extract<ExtensionToWebviewMessage, { type: 'notice' }> =>
        m.type === 'notice' && m.level === 'error',
    );
    expect(err).toBeDefined();
    expect(err?.message).toContain('boom');
    expect(lastState(posted)?.granted).toEqual([]);
  });

  it('热更返回失败：notice error，不授权', async () => {
    h.data['memora.mcpServers'] = [{ name: 'srv-c', command: 'node', enabled: true }];
    h.choice.mockResolvedValue('primary');
    h.reconcile.mockResolvedValue({ ok: false, error: 'exec failed' });
    const { ops, posted } = setup('roleA');
    await ops.handleAction({ action: 'toggle', server: 'srv-c', granted: true });
    const err = posted.find(
      (m): m is Extract<ExtensionToWebviewMessage, { type: 'notice' }> =>
        m.type === 'notice' && m.level === 'error',
    );
    expect(err?.message).toContain('exec failed');
    expect(lastState(posted)?.granted).toEqual([]);
  });
});

describe('切会话 clear（内存态 + 纪元隔离）', () => {
  it('clear：清空授权、向新会话推空快照', async () => {
    const { ops, posted } = setup('roleA');
    await ops.handleAction({ action: 'toggle', server: 'srv-b', granted: true });
    ops.clear();
    expect(h.setGranted).toHaveBeenLastCalledWith(AGENT, []);
    expect(lastState(posted)).toEqual({
      granted: [],
      candidates: ['srv-a', 'srv-b'],
      disconnected: ['srv-c'],
    });
  });

  it('在途确认跨会话：clear 后旧会话确认结果被丢弃（不写进新会话）', async () => {
    h.data['memora.mcpServers'] = [{ name: 'srv-c', command: 'node', enabled: false }];
    let release: ((v: string | null) => void) | undefined;
    h.choice.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    h.reconcile.mockImplementation(async () => {
      h.servers = h.servers.map((s) =>
        s.name === 'srv-c' ? { name: 'srv-c', state: 'running' } : s,
      );
      return { ok: true };
    });
    const { ops, posted } = setup('roleA');
    const pending = ops.handleAction({
      action: 'toggle',
      server: 'srv-c',
      granted: true,
    });
    await Promise.resolve();
    ops.clear();
    const before = posted.length;
    release?.('primary');
    await pending;
    expect(lastState(posted)?.granted).toEqual([]);
    expect(h.setGranted).toHaveBeenLastCalledWith(AGENT, []);
    // clear 之后不再推送旧会话结果
    expect(posted.length).toBe(before);
  });
});

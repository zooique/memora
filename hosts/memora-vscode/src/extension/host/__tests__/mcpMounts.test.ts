// @vitest-environment node
/**
 * 挂载表（用户级设置 `memora.mounts`）与 MCP 一次性迁移测试（S1a）
 *
 * 覆盖：
 *   - 挂载表存用户级设置 `memora.mounts`（经 `writeSetting`）：读取过滤非法条目；
 *     记录级 upsert（同主键覆盖、保留未知字段、保留未知条目）；写盘失败必须 reject（不谎报成功）；
 *   - 一次性迁移二选一：keep 写记录、reassign 不写、dismissed 不置完成标记（下次再问）、
 *     已有 server 记录不覆盖、无存量 server 标记完成；
 *   - 弹窗入口：server 清单经 `indexValidConfigs` 归一（trim / 跳过停用 / 跳过非法 / 重名先到先得），
 *     弹窗计数 = 有效条数，写入的 ref 不带原始脏值；
 *   - 技能侧无迁移：迁移不写任何 skill 记录。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Memento } from 'vscode';

/** vscode 替身状态（vi.hoisted：vi.mock 工厂在导入期执行，早于普通模块级变量） */
const h = vi.hoisted(() => {
  /** 配置存储（全键 `section.key` → 值） */
  const configStore = new Map<string, unknown>();
  /** 配置 update 的实现（缺省写内存；用例可改为抛错 / 挂起） */
  const config = {
    updateImpl: async (fullKey: string, value: unknown): Promise<void> => {
      configStore.set(fullKey, value);
    },
  };
  const showInformationMessage = vi.fn();
  return { configStore, config, showInformationMessage };
});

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
        return (h.configStore.has(full) ? h.configStore.get(full) : defaultValue) as T;
      },
      update: (key: string, value: unknown): Promise<void> =>
        h.config.updateImpl(`${section}.${key}`, value),
    }),
  },
  window: { showInformationMessage: h.showInformationMessage },
}));

import { BUILTIN_FALLBACK_PACK, NO_SKILL_MOUNT_REF } from '@zooique/memora';
import {
  MOUNTS_SETTING_KEY,
  MCP_MOUNT_MIGRATION_KEY,
  readMounts,
  removeMounts,
  upsertMount,
  upsertMounts,
  writeRoleSkillMounts,
} from '../mounts.js';
import { runMcpMountMigrationOnce } from '../mcpMountMigration.js';
import { promptMcpMountMigration } from '../mcpMountMigrationPrompt.js';

/** 内存版 Memento（globalState 替身：只存一次性迁移完成标记） */
function fakeMemento(): Memento & { dump: () => Record<string, unknown> } {
  const store = new Map<string, unknown>();
  return {
    keys: () => [...store.keys()],
    get: <T>(key: string, defaultValue?: T): T =>
      (store.has(key) ? store.get(key) : defaultValue) as T,
    update: async (key: string, value: unknown) => {
      if (value === undefined) store.delete(key);
      else store.set(key, value);
    },
    dump: () => Object.fromEntries(store.entries()),
  };
}

beforeEach(() => {
  h.configStore.clear();
  h.config.updateImpl = async (fullKey: string, value: unknown) => {
    h.configStore.set(fullKey, value);
  };
  h.showInformationMessage.mockReset();
});

describe('挂载表存储（host/mounts.ts · 用户级设置 memora.mounts）', () => {
  it('readMounts 过滤非法条目（缺字段 / 类型不符），合法记录原样返回', () => {
    h.configStore.set(MOUNTS_SETTING_KEY, [
      { rolePack: '甲', kind: 'server', ref: 'fs' },
      { rolePack: '甲', kind: 'skill', ref: 's1' },
      { rolePack: '甲', kind: 'unknown', ref: 'x' },
      { kind: 'server' },
      'garbage',
    ]);
    expect(readMounts()).toEqual([
      { rolePack: '甲', kind: 'server', ref: 'fs' },
      { rolePack: '甲', kind: 'skill', ref: 's1' },
    ]);
  });

  it('无设置 / 形态不是数组 ⇒ 空数组（不抛）', () => {
    expect(readMounts()).toEqual([]);
    h.configStore.set(MOUNTS_SETTING_KEY, { rolePack: '甲' });
    expect(readMounts()).toEqual([]);
  });

  it('upsertMount 同主键覆盖且保留该记录未知字段；未知条目原样保留', async () => {
    h.configStore.set(MOUNTS_SETTING_KEY, [
      { rolePack: '甲', kind: 'server', ref: 'fs', futureKey: 'keep-me' },
      'unknown-entry',
    ]);
    await upsertMount({ rolePack: '甲', kind: 'server', ref: 'fs' });
    await upsertMount({ rolePack: '甲', kind: 'server', ref: 'git' });

    const raw = (h.configStore.get(MOUNTS_SETTING_KEY) as unknown[]) ?? [];
    expect(raw).toHaveLength(3); // 同主键不新增；新主键追加
    expect(raw[0]).toEqual({ rolePack: '甲', kind: 'server', ref: 'fs', futureKey: 'keep-me' });
    expect(raw[1]).toBe('unknown-entry');
    expect(raw[2]).toEqual({ rolePack: '甲', kind: 'server', ref: 'git' });
  });

  it('写盘失败 ⇒ upsertMount 必须 reject（不得静默吞掉失败让迁移谎报完成）', async () => {
    h.config.updateImpl = async () => {
      throw new Error('cannot write read-only settings');
    };
    await expect(upsertMount({ rolePack: '甲', kind: 'server', ref: 'fs' })).rejects.toThrow(
      /write failed/,
    );
    expect(h.configStore.has(MOUNTS_SETTING_KEY)).toBe(false);
  });
});

describe('挂载表批量写口（S1b：upsertMounts / removeMounts / writeRoleSkillMounts）', () => {
  it('upsertMounts 一次写盘、主键去重、保留同记录未知字段与未知条目', async () => {
    h.configStore.set(MOUNTS_SETTING_KEY, [
      'legacy-string-entry',
      { rolePack: '甲', kind: 'server', ref: 'fs', futureField: 7 },
    ]);
    await upsertMounts([
      { rolePack: '甲', kind: 'server', ref: 'fs' },
      { rolePack: '乙', kind: 'server', ref: 'git' },
      { rolePack: '乙', kind: 'server', ref: 'git' },
    ]);
    const raw = h.configStore.get(MOUNTS_SETTING_KEY) as unknown[];
    expect(raw).toHaveLength(3);
    expect(raw[0]).toBe('legacy-string-entry');
    expect(raw[1]).toMatchObject({ rolePack: '甲', kind: 'server', ref: 'fs', futureField: 7 });
    expect(raw[2]).toEqual({ rolePack: '乙', kind: 'server', ref: 'git' });
    expect(readMounts()).toHaveLength(2);
  });

  it('removeMounts 只删命中主键，返回实际删除数；未命中不写盘', async () => {
    await upsertMounts([
      { rolePack: '甲', kind: 'server', ref: 'fs' },
      { rolePack: '甲', kind: 'skill', ref: 's-a' },
      { rolePack: '乙', kind: 'server', ref: 'fs' },
    ]);
    const removed = await removeMounts([
      { rolePack: '甲', kind: 'server', ref: 'fs' },
      { rolePack: '丙', kind: 'server', ref: 'nope' },
    ]);
    expect(removed).toBe(1);
    expect(readMounts()).toEqual([
      { rolePack: '甲', kind: 'skill', ref: 's-a' },
      { rolePack: '乙', kind: 'server', ref: 'fs' },
    ]);
    const writesBefore = h.config.updateImpl;
    let wrote = 0;
    h.config.updateImpl = async (key, value) => {
      wrote += 1;
      await writesBefore(key, value);
    };
    expect(await removeMounts([{ rolePack: '甲', kind: 'server', ref: 'fs' }])).toBe(0);
    expect(wrote).toBe(0);
  });

  it('writeRoleSkillMounts：替换该角色 skill 记录，保留其它记录/未知条目/同记录未知字段', async () => {
    h.configStore.set(MOUNTS_SETTING_KEY, [
      { rolePack: '甲', kind: 'skill', ref: 'old', futureField: 'keep' },
      { rolePack: '甲', kind: 'server', ref: 'fs' },
      { rolePack: '乙', kind: 'skill', ref: 'other' },
      'unknown-entry',
    ]);
    await writeRoleSkillMounts('甲', ['old', 'new', 'new']);
    const raw = h.configStore.get(MOUNTS_SETTING_KEY) as unknown[];
    expect(raw).toContain('unknown-entry');
    expect(readMounts()).toEqual(
      expect.arrayContaining([
        { rolePack: '甲', kind: 'skill', ref: 'old', futureField: 'keep' },
        { rolePack: '甲', kind: 'skill', ref: 'new' },
        { rolePack: '甲', kind: 'server', ref: 'fs' },
        { rolePack: '乙', kind: 'skill', ref: 'other' },
      ]),
    );
    expect(readMounts().filter((r) => r.rolePack === '甲' && r.kind === 'skill')).toHaveLength(2);
  });

  it('writeRoleSkillMounts 空集写空集哨兵：记录仍在（不回落「无记录 = 默认全挂」）', async () => {
    await upsertMount({ rolePack: '甲', kind: 'skill', ref: 'a' });
    await writeRoleSkillMounts('甲', []);
    expect(readMounts()).toEqual([{ rolePack: '甲', kind: 'skill', ref: NO_SKILL_MOUNT_REF }]);
    await writeRoleSkillMounts('甲', [NO_SKILL_MOUNT_REF]);
    expect(readMounts().every((r) => r.ref === NO_SKILL_MOUNT_REF)).toBe(true);
  });

  it('并发写口串行化：两次写交错不互相覆盖（读-改-写在队列内互斥）', async () => {
    // 模拟真实落盘延迟：不排队时两次写会读到同一份旧值，后写覆盖先写
    h.config.updateImpl = async (fullKey: string, value: unknown) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      h.configStore.set(fullKey, value);
    };
    await Promise.all([
      upsertMounts([{ rolePack: '甲', kind: 'server', ref: 's1' }]),
      upsertMounts([{ rolePack: '甲', kind: 'server', ref: 's2' }]),
    ]);
    expect(readMounts()).toEqual([
      { rolePack: '甲', kind: 'server', ref: 's1' },
      { rolePack: '甲', kind: 'server', ref: 's2' },
    ]);
    // 删除与追加并发：两个动作都生效，不出现「删掉的复活 / 新增的丢失」
    await Promise.all([
      removeMounts([{ rolePack: '甲', kind: 'server', ref: 's1' }]),
      upsertMounts([{ rolePack: '甲', kind: 'server', ref: 's3' }]),
    ]);
    expect(readMounts()).toEqual([
      { rolePack: '甲', kind: 'server', ref: 's2' },
      { rolePack: '甲', kind: 'server', ref: 's3' },
    ]);
  });

  it('写失败不阻断后续排队写（各取各自结果）', async () => {
    let calls = 0;
    h.config.updateImpl = async (fullKey: string, value: unknown) => {
      calls += 1;
      if (calls === 1) throw new Error('transient write failure');
      h.configStore.set(fullKey, value);
    };
    const first = upsertMounts([{ rolePack: '甲', kind: 'server', ref: 's1' }]);
    const second = upsertMounts([{ rolePack: '甲', kind: 'server', ref: 's2' }]);
    await expect(first).rejects.toThrow(/write failed/);
    await expect(second).resolves.toBeUndefined();
    expect(readMounts()).toEqual([{ rolePack: '甲', kind: 'server', ref: 's2' }]);
  });
});

describe('MCP 挂载一次性迁移（host/mcpMountMigration.ts）', () => {
  it('keep：把现有 server 挂到当前角色并置完成标记；技能侧零写入', async () => {
    const state = fakeMemento();
    const outcome = await runMcpMountMigrationOnce({
      state,
      configuredServers: ['fs', 'git'],
      currentRolePack: '甲',
      prompt: async () => 'keep',
    });
    expect(outcome).toBe('keep');
    expect(readMounts()).toEqual([
      { rolePack: '甲', kind: 'server', ref: 'fs' },
      { rolePack: '甲', kind: 'server', ref: 'git' },
    ]);
    expect(readMounts().some((r) => r.kind === 'skill')).toBe(false);
    expect(state.get(MCP_MOUNT_MIGRATION_KEY)).toBe('done');
  });

  it('reassign：不写任何挂载记录，只置完成标记（默认不挂 = D4）', async () => {
    const state = fakeMemento();
    const outcome = await runMcpMountMigrationOnce({
      state,
      configuredServers: ['fs'],
      currentRolePack: '甲',
      prompt: async () => 'reassign',
    });
    expect(outcome).toBe('reassign');
    expect(readMounts()).toEqual([]);
    expect(state.get(MCP_MOUNT_MIGRATION_KEY)).toBe('done');
  });

  it('dismissed（关闭弹窗未选）：不置完成标记，下次启动再问（不得静默改行为）', async () => {
    const state = fakeMemento();
    const first = await runMcpMountMigrationOnce({
      state,
      configuredServers: ['fs'],
      currentRolePack: '甲',
      prompt: async () => null,
    });
    expect(first).toBe('dismissed');
    expect(readMounts()).toEqual([]);
    expect(state.get(MCP_MOUNT_MIGRATION_KEY)).toBeUndefined();

    // 下一次启动：仍会询问
    let asked = 0;
    const second = await runMcpMountMigrationOnce({
      state,
      configuredServers: ['fs'],
      currentRolePack: '甲',
      prompt: async () => {
        asked += 1;
        return 'keep';
      },
    });
    expect(asked).toBe(1);
    expect(second).toBe('keep');
    expect(readMounts()).toEqual([{ rolePack: '甲', kind: 'server', ref: 'fs' }]);
  });

  it('已有 server 挂载记录：不覆盖、不再问，直接置完成标记', async () => {
    const state = fakeMemento();
    await upsertMount({ rolePack: '乙', kind: 'server', ref: 'fs' });
    let asked = 0;
    const outcome = await runMcpMountMigrationOnce({
      state,
      configuredServers: ['fs', 'git'],
      currentRolePack: '甲',
      prompt: async () => {
        asked += 1;
        return 'keep';
      },
    });
    expect(outcome).toBe('skipped');
    expect(asked).toBe(0);
    // 原记录保持（不追加到甲，也不改写）
    expect(readMounts()).toEqual([{ rolePack: '乙', kind: 'server', ref: 'fs' }]);
    expect(state.get(MCP_MOUNT_MIGRATION_KEY)).toBe('done');
  });

  it('无存量 server：不弹窗、直接置完成标记（此后新装 server 走 D4 显式挂载）', async () => {
    const state = fakeMemento();
    let asked = 0;
    const outcome = await runMcpMountMigrationOnce({
      state,
      configuredServers: [],
      currentRolePack: '甲',
      prompt: async () => {
        asked += 1;
        return 'keep';
      },
    });
    expect(outcome).toBe('skipped');
    expect(asked).toBe(0);
    expect(state.get(MCP_MOUNT_MIGRATION_KEY)).toBe('done');
  });

  it('已问过（标记 done）：幂等跳过', async () => {
    const state = fakeMemento();
    await state.update(MCP_MOUNT_MIGRATION_KEY, 'done');
    let asked = 0;
    const outcome = await runMcpMountMigrationOnce({
      state,
      configuredServers: ['fs'],
      currentRolePack: '甲',
      prompt: async () => {
        asked += 1;
        return 'keep';
      },
    });
    expect(outcome).toBe('skipped');
    expect(asked).toBe(0);
    expect(readMounts()).toEqual([]);
  });
});

describe('迁移弹窗入口（host/mcpMountMigrationPrompt.ts）：server 名归一 / 过滤', () => {
  it('trim 归一、跳过停用 / 非法 / 重名；弹窗计数 = 有效条数；写入 ref 为归一后的名', async () => {
    h.configStore.set('memora.mcpServers', [
      { name: 'fs ', command: 'node' },
      { name: 'off', command: 'node', enabled: false },
      { name: 'broken' }, // 缺 command ⇒ 非法
      { name: 'fs', command: 'node' }, // 与 "fs " 归一后重名 ⇒ 先到先得，跳过后者
      { name: 'git', command: 'node' },
    ]);
    // 点主按钮（保持现状）——按钮文案即 l10n.t 返回的英文键（mock 原样返回）
    h.showInformationMessage.mockImplementation(
      async (_message: string, _options: unknown, primary: string) => primary,
    );
    const state = fakeMemento();
    const sessionStore = { getInitialSessionId: () => '' } as unknown as Parameters<
      typeof promptMcpMountMigration
    >[1];

    await promptMcpMountMigration(state, sessionStore);

    expect(h.showInformationMessage).toHaveBeenCalledTimes(1);
    const message = String(h.showInformationMessage.mock.calls[0]![0]);
    expect(message).toContain('Mount the 2 existing MCP server(s)'); // 有效条数 = 2，不是原始 5 条
    expect(message).toContain(`"${BUILTIN_FALLBACK_PACK}"`);
    expect(readMounts()).toEqual([
      { rolePack: BUILTIN_FALLBACK_PACK, kind: 'server', ref: 'fs' },
      { rolePack: BUILTIN_FALLBACK_PACK, kind: 'server', ref: 'git' },
    ]);
    expect(state.get(MCP_MOUNT_MIGRATION_KEY)).toBe('done');
  });
});

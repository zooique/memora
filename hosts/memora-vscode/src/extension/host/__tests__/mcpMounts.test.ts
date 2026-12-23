/**
 * 挂载表与 MCP 一次性迁移测试（S1a）
 *
 * 覆盖：
 *   - 挂载表存 globalState：记录级 upsert（同主键覆盖、保留未知字段、保留未知条目）；
 *   - 一次性迁移二选一：keep 写记录、reassign 不写、dismissed 不置完成标记（下次再问）、
 *     已有 server 记录不覆盖、无存量 server 标记完成；
 *   - 技能侧无迁移：迁移不写任何 skill 记录。
 */
import { describe, it, expect } from 'vitest';
import type { Memento } from 'vscode';
import { MOUNTS_KEY, MCP_MOUNT_MIGRATION_KEY, readMounts, upsertMount } from '../mounts.js';
import { runMcpMountMigrationOnce } from '../mcpMountMigration.js';

/** 内存版 Memento（globalState 替身：get / update 两方法） */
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

describe('挂载表存储（host/mounts.ts）', () => {
  it('readMounts 过滤非法条目（缺字段 / 类型不符），合法记录原样返回', async () => {
    const state = fakeMemento();
    await state.update(MOUNTS_KEY, [
      { rolePack: '甲', kind: 'server', ref: 'fs' },
      { rolePack: '甲', kind: 'skill', ref: 's1' },
      { rolePack: '甲', kind: 'unknown', ref: 'x' },
      { kind: 'server' },
      'garbage',
    ]);
    expect(readMounts(state)).toEqual([
      { rolePack: '甲', kind: 'server', ref: 'fs' },
      { rolePack: '甲', kind: 'skill', ref: 's1' },
    ]);
  });

  it('upsertMount 同主键覆盖且保留该记录未知字段；未知条目原样保留', async () => {
    const state = fakeMemento();
    await state.update(MOUNTS_KEY, [
      { rolePack: '甲', kind: 'server', ref: 'fs', futureKey: 'keep-me' },
      'unknown-entry',
    ]);
    await upsertMount(state, { rolePack: '甲', kind: 'server', ref: 'fs' });
    await upsertMount(state, { rolePack: '甲', kind: 'server', ref: 'git' });

    const raw = state.get<unknown[]>(MOUNTS_KEY) ?? [];
    expect(raw).toHaveLength(3); // 同主键不新增；新主键追加
    expect(raw[0]).toEqual({ rolePack: '甲', kind: 'server', ref: 'fs', futureKey: 'keep-me' });
    expect(raw[1]).toBe('unknown-entry');
    expect(raw[2]).toEqual({ rolePack: '甲', kind: 'server', ref: 'git' });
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
    expect(readMounts(state)).toEqual([
      { rolePack: '甲', kind: 'server', ref: 'fs' },
      { rolePack: '甲', kind: 'server', ref: 'git' },
    ]);
    expect(readMounts(state).some((r) => r.kind === 'skill')).toBe(false);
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
    expect(readMounts(state)).toEqual([]);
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
    expect(readMounts(state)).toEqual([]);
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
    expect(readMounts(state)).toEqual([{ rolePack: '甲', kind: 'server', ref: 'fs' }]);
  });

  it('已有 server 挂载记录：不覆盖、不再问，直接置完成标记', async () => {
    const state = fakeMemento();
    await upsertMount(state, { rolePack: '乙', kind: 'server', ref: 'fs' });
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
    expect(readMounts(state)).toEqual([{ rolePack: '乙', kind: 'server', ref: 'fs' }]);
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
    expect(readMounts(state)).toEqual([]);
  });
});

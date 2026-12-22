/**
 * 项目运行时数据清理（projectDataReset.ts）单测
 *
 * 判据（每条都能红）：
 *  1. 范围 = 迁移白名单的同一批条目：`sessions/rounds/memories.db/attachments/outputs/...`
 *     删光，而 `meta.json`（结构锚点）、旧目录里 `config.json` / `skills` / `role-packs` 原样保留；
 *  2. **旧布局目录同批清掉**：不清就会在下次 activate 被迁移「回魂」（本机真实存在
 *     `~/.memora/.memora` 这种残留，故这条不是假想）；
 *  3. 句柄顺序：`releaseHandles` 必须在任何 rm 之前被调用；它抛错 ⇒ 零删除；
 *  4. 失败语义：中途失败 ⇒ 抛错并带出已完成项目，不假装成功；
 *  5. 幂等：二次执行删 0 项；
 *  6. 防手滑：`homeDir` 指向盘符根 / 用户主目录 ⇒ 拒绝执行且不删；
 *  7. 全清：根目录整体消失（含旧版残留与 `no-workspace/`），二次执行 `removed=false`。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** rm 故障注入：路径命中 failOn 片段时抛 EBUSY（模拟 Windows 上删打开中的库） */
const rmFault = vi.hoisted(() => ({ failOn: '' }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: async (target: string, opts?: { recursive?: boolean; force?: boolean }) => {
      if (rmFault.failOn && target.replace(/\\/g, '/').includes(rmFault.failOn)) {
        throw new Error('EBUSY: resource busy or locked');
      }
      return actual.rm(target, opts as never);
    },
  };
});

import { PROJECT_META_FILENAME } from '../projectDataMigration.js';
import { resetMemoraHome, resetProjectRuntimeData } from '../projectDataReset.js';
import { projectKey } from '../projectDataDir.js';

/** 在项目数据目录铺一套运行时条目 + 结构锚点 */
function seedDataDir(dataDir: string, ws: string): void {
  mkdirSync(join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(join(dataDir, 'rounds'), { recursive: true });
  mkdirSync(join(dataDir, 'attachments'), { recursive: true });
  mkdirSync(join(dataDir, 'outputs'), { recursive: true });
  writeFileSync(join(dataDir, 'sessions', 's1.json'), '{"id":"s1"}');
  writeFileSync(join(dataDir, 'rounds', 'r1.json'), '{"id":"r1"}');
  writeFileSync(join(dataDir, 'attachments', 'a.png'), 'png');
  writeFileSync(join(dataDir, 'memories.db'), 'db-bytes');
  writeFileSync(join(dataDir, 'memories.db-wal'), 'wal');
  writeFileSync(join(dataDir, 'memories.db-shm'), 'shm');
  writeFileSync(join(dataDir, 'schema-version.json'), '{"version":1}');
  writeFileSync(join(dataDir, 'work-projections.json'), '[]');
  // 结构锚点：身份 + 迁移记录，不属于运行时数据
  writeFileSync(
    join(dataDir, PROJECT_META_FILENAME),
    JSON.stringify({
      schemaVersion: 1,
      projectKey: projectKey(ws),
      projectPath: ws,
      createdAt: '',
    }),
  );
}

/** 在旧布局目录铺运行时条目 + 项目级配置（后者一律不许动） */
function seedLegacy(ws: string): string {
  const legacy = join(ws, '.memora');
  mkdirSync(join(legacy, 'sessions'), { recursive: true });
  mkdirSync(join(legacy, 'skills', 'my-skill'), { recursive: true });
  mkdirSync(join(legacy, 'role-packs', 'pack-a'), { recursive: true });
  writeFileSync(join(legacy, 'sessions', 'old.json'), '{"id":"old"}');
  writeFileSync(join(legacy, 'memories.db'), 'old-db');
  writeFileSync(join(legacy, 'config.json'), '{"llm":{}}');
  writeFileSync(join(legacy, 'skills', 'my-skill', 'SKILL.md'), '# skill');
  writeFileSync(join(legacy, 'role-packs', 'pack-a', 'persona.md'), 'persona');
  return legacy;
}

describe('projectDataReset · 按项目清会话与记忆', () => {
  let home: string;
  let ws: string;
  let dataDir: string;
  let prev: string | undefined;

  beforeEach(() => {
    prev = process.env.MEMORA_HOME;
    home = mkdtempSync(join(tmpdir(), 'memora-reset-home-'));
    ws = mkdtempSync(join(tmpdir(), 'memora-reset-ws-'));
    process.env.MEMORA_HOME = home;
    dataDir = join(home, 'projects', projectKey(ws));
    seedDataDir(dataDir, ws);
  });

  afterEach(() => {
    rmFault.failOn = '';
    if (prev === undefined) delete process.env.MEMORA_HOME;
    else process.env.MEMORA_HOME = prev;
    rmSync(home, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  });

  it('运行时条目删光，meta.json 保留，旧目录同批条目被清、配置与资产原样', async () => {
    const legacy = seedLegacy(ws);

    const report = await resetProjectRuntimeData();

    expect(report.totalRemoved).toBeGreaterThan(0);
    // 数据目录：白名单条目全没了
    for (const name of [
      'sessions',
      'rounds',
      'attachments',
      'outputs',
      'memories.db',
      'memories.db-wal',
      'memories.db-shm',
      'schema-version.json',
      'work-projections.json',
    ]) {
      expect(existsSync(join(dataDir, name)), name).toBe(false);
    }
    // 结构锚点保留（删了下次还要重建，且身份/迁移记录丢失）
    expect(existsSync(join(dataDir, PROJECT_META_FILENAME))).toBe(true);
    // 旧布局目录：运行时条目被清（否则下次 activate 迁回来 = 清了又回魂）
    expect(existsSync(join(legacy, 'sessions'))).toBe(false);
    expect(existsSync(join(legacy, 'memories.db'))).toBe(false);
    // 项目级配置与资产一字节不碰
    expect(existsSync(join(legacy, 'config.json'))).toBe(true);
    expect(existsSync(join(legacy, 'skills', 'my-skill', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(legacy, 'role-packs', 'pack-a', 'persona.md'))).toBe(true);
    expect(report.projects[0]?.legacyRemoved).toContain('sessions');
  });

  it('releaseHandles 必须在删除前调用；它抛错则零删除', async () => {
    seedLegacy(ws);
    const dbStillThere: boolean[] = [];
    await resetProjectRuntimeData({
      releaseHandles: async () => {
        // 顺序判据：此刻库还在（说明释放发生在任何 rm 之前）
        dbStillThere.push(existsSync(join(dataDir, 'memories.db')));
      },
    });
    expect(dbStillThere).toEqual([true]);

    // 重铺：释放失败时一个字节都不许删
    seedDataDir(dataDir, ws);
    await expect(
      resetProjectRuntimeData({
        releaseHandles: async () => {
          throw new Error('kernel close timeout');
        },
      }),
    ).rejects.toThrow('kernel close timeout');
    expect(existsSync(join(dataDir, 'memories.db'))).toBe(true);
    expect(existsSync(join(dataDir, 'sessions', 's1.json'))).toBe(true);
  });

  it('幂等：二次执行删 0 项', async () => {
    await resetProjectRuntimeData();
    const second = await resetProjectRuntimeData();
    expect(second.totalRemoved).toBe(0);
  });

  it('中途失败：抛错并带出已完成项目，不假装成功', async () => {
    // 第二个项目：让它的 memories.db 删除失败（EBUSY 模拟）
    const ws2 = mkdtempSync(join(tmpdir(), 'memora-reset-ws2-'));
    const dataDir2 = join(home, 'projects', projectKey(ws2));
    seedDataDir(dataDir2, ws2);
    rmFault.failOn = `${projectKey(ws2).replace(/\\/g, '/')}/memories.db`;

    await expect(resetProjectRuntimeData()).rejects.toThrow(/after 1 completed project/);
    rmSync(ws2, { recursive: true, force: true });
  });

  it('库条目排最前：库删不掉时同项目其它条目一个不少（失败零删除）', async () => {
    // 真机实测（2026-12-22）：按目录枚举序，attachments 排在 memories.db 之前 ⇒ 句柄没关净时
    // 会先删附件再在库上 EBUSY，留下「报错了但附件已经没了」的半删现场
    rmFault.failOn = '/memories.db';

    await expect(resetProjectRuntimeData()).rejects.toThrow(/EBUSY/);
    // 库本身删不掉（意料之中的那一步），其余条目必须原样：失败不得留半删现场
    expect(existsSync(join(dataDir, 'sessions', 's1.json'))).toBe(true);
    expect(existsSync(join(dataDir, 'rounds', 'r1.json'))).toBe(true);
    expect(existsSync(join(dataDir, 'attachments', 'a.png'))).toBe(true);
    expect(existsSync(join(dataDir, 'outputs'))).toBe(true);
  });

  it('防手滑：homeDir 指向盘符根或用户主目录一律拒绝且不删', async () => {
    const root = parse(home).root;
    await expect(resetProjectRuntimeData({ homeDir: root })).rejects.toThrow(/Refusing to reset/);
    await expect(resetProjectRuntimeData({ homeDir: homedir() })).rejects.toThrow(
      /Refusing to reset/,
    );
    await expect(resetMemoraHome({ homeDir: homedir() })).rejects.toThrow(/Refusing to reset/);
    // 拒绝路径没有产生任何删除：数据目录仍在
    expect(existsSync(join(dataDir, 'memories.db'))).toBe(true);
  });
});

describe('projectDataReset · 全清用户数据根', () => {
  let home: string;
  let prev: string | undefined;

  beforeEach(() => {
    prev = process.env.MEMORA_HOME;
    home = mkdtempSync(join(tmpdir(), 'memora-fullreset-'));
    process.env.MEMORA_HOME = home;
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.MEMORA_HOME;
    else process.env.MEMORA_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  });

  it('根目录整体消失（含旧版残留与 no-workspace），二次执行 removed=false', async () => {
    // 旧版无工作区残留：真实存在于 ~/.memora/.memora，任何「按类别」清单都不含它
    mkdirSync(join(home, '.memora', 'sessions'), { recursive: true });
    writeFileSync(join(home, '.memora', 'memories.db'), 'legacy');
    mkdirSync(join(home, 'no-workspace'), { recursive: true });
    mkdirSync(join(home, 'projects', 'k1'), { recursive: true });
    writeFileSync(join(home, 'projects', 'k1', 'memories.db'), 'db');

    const first = await resetMemoraHome();
    expect(first.removed).toBe(true);
    expect(existsSync(home)).toBe(false);

    const second = await resetMemoraHome();
    expect(second.removed).toBe(false);
  });

  it('releaseHandles 抛错时根目录原样保留', async () => {
    mkdirSync(join(home, 'projects'), { recursive: true });
    await expect(
      resetMemoraHome({
        releaseHandles: async () => {
          throw new Error('close failed');
        },
      }),
    ).rejects.toThrow('close failed');
    expect(existsSync(join(home, 'projects'))).toBe(true);
  });
});

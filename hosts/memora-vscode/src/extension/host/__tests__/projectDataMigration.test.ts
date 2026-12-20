/**
 * 旧布局 → 用户目录一次性迁移（projectDataMigration.ts）单测
 *
 * 覆盖：正常迁移（只迁运行时数据、配置留原地）/ 幂等 / 目标已有数据不覆盖 /
 * 迁移完成后补删旧残留 / 失败时不丢数据（旧目录原样、无半截目标）/ meta 写入与身份。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 改名故障注入：让目标路径以 failOn 结尾的那一条 renameSync 抛错（模拟旧进程占着文件 EBUSY） */
const renameFault = vi.hoisted(() => ({ failOn: '' }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      if (renameFault.failOn && to.replace(/\\/g, '/').endsWith(renameFault.failOn)) {
        throw new Error('EBUSY: simulated locked entry');
      }
      return actual.renameSync(from, to);
    },
  };
});
import {
  canonicalProjectPath,
  resolveNoWorkspaceProjectPath,
  resolveProjectConfigDir,
  resolveProjectDataDir,
} from '../projectDataDir.js';
import {
  PROJECT_META_FILENAME,
  ensureProjectDataDir,
  hasLegacyRuntimeData,
} from '../projectDataMigration.js';

interface Logs {
  info: string[];
  warn: string[];
}

const logger = (logs: Logs): { info: (m: string) => void; warn: (m: string) => void } => ({
  info: (m) => logs.info.push(m),
  warn: (m) => logs.warn.push(m),
});

/** 在旧 `.memora` 里铺一套运行时数据 + 一套项目级配置 */
function seedLegacy(ws: string): void {
  const legacy = resolveProjectConfigDir(ws);
  mkdirSync(join(legacy, 'sessions'), { recursive: true });
  mkdirSync(join(legacy, 'rounds'), { recursive: true });
  mkdirSync(join(legacy, 'attachments'), { recursive: true });
  mkdirSync(join(legacy, 'outputs'), { recursive: true });
  mkdirSync(join(legacy, 'skills', 'my-skill'), { recursive: true });
  mkdirSync(join(legacy, 'role-packs', 'pack-a'), { recursive: true });
  writeFileSync(join(legacy, 'memories.db'), 'db-bytes');
  writeFileSync(join(legacy, 'sessions', 's1.json'), '{"id":"s1"}');
  writeFileSync(join(legacy, 'rounds', 'r1.json'), '{"id":"r1"}');
  writeFileSync(join(legacy, 'attachments', 'a.png'), 'png');
  writeFileSync(join(legacy, 'outputs', 'o1.txt'), 'out');
  writeFileSync(join(legacy, 'work-projections.json'), '[]');
  writeFileSync(join(legacy, 'dispatch-ledger.jsonl'), '{}\n');
  writeFileSync(join(legacy, 'schema-version.json'), '{"version":1}');
  writeFileSync(join(legacy, 'memories.json.migrated-2026-12-01'), '[]');
  // 项目级配置：不迁
  writeFileSync(join(legacy, 'config.json'), '{"llm":{}}');
  writeFileSync(join(legacy, 'skills', 'my-skill', 'SKILL.md'), '# skill');
  writeFileSync(join(legacy, 'role-packs', 'pack-a', 'persona.md'), 'persona');
}

describe('projectDataMigration · 旧布局迁入用户目录', () => {
  let ws: string;
  let home: string;
  let prev: string | undefined;

  beforeEach(() => {
    prev = process.env.MEMORA_HOME;
    home = mkdtempSync(join(tmpdir(), 'memora-mig-home-'));
    ws = mkdtempSync(join(tmpdir(), 'memora-mig-ws-'));
    process.env.MEMORA_HOME = home;
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.MEMORA_HOME;
    else process.env.MEMORA_HOME = prev;
    rmSync(home, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  });

  it('无旧数据：建好数据目录与 meta.json，不改项目目录', () => {
    const logs: Logs = { info: [], warn: [] };
    const r = ensureProjectDataDir(ws, logger(logs));
    expect(r.migrated).toBe(false);
    expect(r.entries).toEqual([]);
    expect(existsSync(join(r.dataDir, PROJECT_META_FILENAME))).toBe(true);
    const meta = JSON.parse(readFileSync(join(r.dataDir, PROJECT_META_FILENAME), 'utf8')) as {
      projectKey: string;
      projectPath: string;
    };
    expect(meta.projectPath).toBe(canonicalProjectPath(ws));
    expect(r.dataDir.endsWith(meta.projectKey)).toBe(true);
    // 项目内不新建 .memora
    expect(existsSync(resolveProjectConfigDir(ws))).toBe(false);
  });

  it('有旧数据：运行时条目整批迁入用户目录，配置留在项目 .memora，旧运行时条目被清走', () => {
    seedLegacy(ws);
    expect(hasLegacyRuntimeData(ws)).toBe(true);
    const logs: Logs = { info: [], warn: [] };
    const r = ensureProjectDataDir(ws, logger(logs));

    expect(r.migrated).toBe(true);
    const legacy = resolveProjectConfigDir(ws);
    const dataDir = resolveProjectDataDir(ws);
    expect(r.dataDir).toBe(dataDir);

    // 新位置：运行时条目齐全且内容一致
    expect(readFileSync(join(dataDir, 'memories.db'), 'utf8')).toBe('db-bytes');
    expect(readFileSync(join(dataDir, 'sessions', 's1.json'), 'utf8')).toBe('{"id":"s1"}');
    expect(readFileSync(join(dataDir, 'rounds', 'r1.json'), 'utf8')).toBe('{"id":"r1"}');
    expect(readFileSync(join(dataDir, 'attachments', 'a.png'), 'utf8')).toBe('png');
    expect(readFileSync(join(dataDir, 'outputs', 'o1.txt'), 'utf8')).toBe('out');
    expect(existsSync(join(dataDir, 'work-projections.json'))).toBe(true);
    expect(existsSync(join(dataDir, 'dispatch-ledger.jsonl'))).toBe(true);
    expect(existsSync(join(dataDir, 'schema-version.json'))).toBe(true);
    expect(existsSync(join(dataDir, 'memories.json.migrated-2026-12-01'))).toBe(true);

    // 旧位置：运行时条目清走，项目级配置一字节不动
    expect(readdirSync(legacy).sort()).toEqual(['config.json', 'role-packs', 'skills']);
    expect(readFileSync(join(legacy, 'config.json'), 'utf8')).toBe('{"llm":{}}');
    expect(readFileSync(join(legacy, 'skills', 'my-skill', 'SKILL.md'), 'utf8')).toBe('# skill');
    expect(readFileSync(join(legacy, 'role-packs', 'pack-a', 'persona.md'), 'utf8')).toBe(
      'persona',
    );

    // meta 记录迁移来源
    const meta = JSON.parse(readFileSync(join(dataDir, PROJECT_META_FILENAME), 'utf8')) as {
      migratedFrom?: string;
      migratedEntries?: string[];
    };
    expect(meta.migratedFrom).toBe(legacy);
    expect(meta.migratedEntries).toContain('memories.db');
    expect(hasLegacyRuntimeData(ws)).toBe(false);
    // staging 目录不残留
    expect(readdirSync(dataDir).filter((n) => n.startsWith('.migrating'))).toEqual([]);
  });

  it('幂等：二次调用零动作、零覆盖', () => {
    seedLegacy(ws);
    ensureProjectDataDir(ws);
    writeFileSync(join(resolveProjectDataDir(ws), 'memories.db'), 'newer-bytes');
    const r2 = ensureProjectDataDir(ws);
    expect(r2.migrated).toBe(false);
    expect(r2.entries).toEqual([]);
    expect(readFileSync(join(resolveProjectDataDir(ws), 'memories.db'), 'utf8')).toBe(
      'newer-bytes',
    );
  });

  it('新旧两处都有数据（非本项目迁出）：不覆盖、不合并、不删旧，warn 告警', () => {
    seedLegacy(ws);
    const dataDir = resolveProjectDataDir(ws);
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'memories.db'), 'target-db');
    const logs: Logs = { info: [], warn: [] };
    const r = ensureProjectDataDir(ws, logger(logs));

    expect(r.migrated).toBe(false);
    expect(r.skipped).toBe('target-has-data');
    expect(logs.warn.length).toBe(1);
    expect(readFileSync(join(dataDir, 'memories.db'), 'utf8')).toBe('target-db');
    expect(readFileSync(join(resolveProjectConfigDir(ws), 'memories.db'), 'utf8')).toBe('db-bytes');
  });

  it('迁移写完 meta 后删旧条目前中断：下次只补删旧残留', () => {
    seedLegacy(ws);
    ensureProjectDataDir(ws);
    // 模拟残留：meta 已记录从本项目迁出，旧目录里又出现残留运行时条目
    const legacy = resolveProjectConfigDir(ws);
    writeFileSync(join(legacy, 'sessions'), 'stale'); // 残留文件
    const r = ensureProjectDataDir(ws);
    expect(r.migrated).toBe(false);
    expect(r.entries).toEqual(['sessions']);
    expect(existsSync(join(legacy, 'sessions'))).toBe(false);
  });

  it('改名中途失败（EBUSY）：回滚已搬入目标的条目，旧数据原样，下次可完整重试', () => {
    seedLegacy(ws);
    renameFault.failOn = '/rounds';
    try {
      expect(() => ensureProjectDataDir(ws)).toThrow('EBUSY');
    } finally {
      renameFault.failOn = '';
    }
    const legacy = resolveProjectConfigDir(ws);
    const dataDir = resolveProjectDataDir(ws);
    // 旧目录：全部运行时条目原样（含已搬入目标又被回滚的 attachments / memories.db 等）
    expect(readFileSync(join(legacy, 'memories.db'), 'utf8')).toBe('db-bytes');
    expect(readFileSync(join(legacy, 'attachments', 'a.png'), 'utf8')).toBe('png');
    expect(existsSync(join(legacy, 'rounds', 'r1.json'))).toBe(true);
    // 目标：不残留任何运行时条目（无半截库），可重入
    const leftover = readdirSync(dataDir).filter((n) => n !== PROJECT_META_FILENAME);
    expect(leftover).toEqual([]);

    const r = ensureProjectDataDir(ws);
    expect(r.migrated).toBe(true);
    expect(readFileSync(join(dataDir, 'rounds', 'r1.json'), 'utf8')).toBe('{"id":"r1"}');
    expect(readFileSync(join(dataDir, 'memories.db'), 'utf8')).toBe('db-bytes');
  });

  it('无工作区窗口的旧数据（<用户数据根>/.memora）迁入 projects/<no-workspace 键>，配置不迁', () => {
    const pseudoRoot = resolveNoWorkspaceProjectPath();
    const legacy = join(home, '.memora');
    mkdirSync(join(legacy, 'sessions'), { recursive: true });
    mkdirSync(join(legacy, 'skills', 'demo'), { recursive: true });
    writeFileSync(join(legacy, 'memories.db'), 'db-bytes');
    writeFileSync(join(legacy, 'sessions', 's1.json'), '{"id":"s1"}');
    writeFileSync(join(legacy, 'config.json'), '{"llm":{}}');
    writeFileSync(join(legacy, 'skills', 'demo', 'SKILL.md'), '# skill');

    expect(hasLegacyRuntimeData(pseudoRoot)).toBe(true);
    const r = ensureProjectDataDir(pseudoRoot);
    expect(r.migrated).toBe(true);
    expect(r.entries).toEqual(['memories.db', 'sessions']);
    expect(r.dataDir).toBe(resolveProjectDataDir(pseudoRoot));
    expect(readFileSync(join(r.dataDir, 'memories.db'), 'utf8')).toBe('db-bytes');
    expect(readFileSync(join(r.dataDir, 'sessions', 's1.json'), 'utf8')).toBe('{"id":"s1"}');
    // 旧位置：运行时条目清走，项目级配置原地不动
    expect(existsSync(join(legacy, 'memories.db'))).toBe(false);
    expect(existsSync(join(legacy, 'sessions'))).toBe(false);
    expect(readFileSync(join(legacy, 'config.json'), 'utf8')).toBe('{"llm":{}}');
    expect(readFileSync(join(legacy, 'skills', 'demo', 'SKILL.md'), 'utf8')).toBe('# skill');
    expect(hasLegacyRuntimeData(pseudoRoot)).toBe(false);
    // 复开幂等
    const r2 = ensureProjectDataDir(pseudoRoot);
    expect(r2.migrated).toBe(false);
    expect(r2.entries).toEqual([]);
  });

  it('失败时宁可抛错也不产生半截目标：旧数据原样保留', () => {
    seedLegacy(ws);
    // 让目标路径被一个同名文件占住 → mkdir/rename 必失败
    const dataDir = resolveProjectDataDir(ws);
    mkdirSync(join(home, 'projects'), { recursive: true });
    writeFileSync(dataDir, 'occupied');

    expect(() => ensureProjectDataDir(ws)).toThrow();
    const legacy = resolveProjectConfigDir(ws);
    expect(readFileSync(join(legacy, 'memories.db'), 'utf8')).toBe('db-bytes');
    expect(existsSync(join(legacy, 'sessions', 's1.json'))).toBe(true);
  });
});

/**
 * 存储版本锚点（`storageSchema`）与三处存储的接线用例
 *
 * 锁四件事：
 * ① 没锚点 = 老工作区（视为 1），读取不写盘、不误伤既有数据；
 * ② 锚点比本版新 ⇒ 读与写**一起拒绝**（这是防「读进来再写回、静默丢新版字段」的唯一闸）；
 * ③ 写侧首次落盘才创建锚点（恢复链只读纪律：读路径不落盘）；
 * ④ 三处存储（记忆 / 轮 / 会话）都真的接上了这道闸，不是只写在注释里。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '../../../__tests__/helpers/tmpDir.js';
import { WorkspaceStorage } from '../workspaceStorage.js';
import { WorkspaceRoundStore } from '../workspaceRoundStore.js';
import { WorkspaceSessionStore } from '../sessionStore.js';
import { createHostMemoryStorage } from '../memoryStorage.js';
import { resolveProjectDataDir } from '../projectDataDir.js';
import {
  ensureSchemaAnchor,
  isStorageCompatible,
  readSchemaVersion,
  resolveSchemaFilePath,
  SCHEMA_FILE_NAME,
  STORAGE_SCHEMA_VERSION,
} from '../storageSchema.js';

/** 直接造一个「更新版本写过」的锚点（模拟旧版遇到新版数据） */
function writeAheadAnchor(workspacePath: string, version = STORAGE_SCHEMA_VERSION + 1): void {
  mkdirSync(resolveProjectDataDir(workspacePath), { recursive: true });
  writeFileSync(resolveSchemaFilePath(workspacePath), JSON.stringify({ schemaVersion: version }));
}

describe('storageSchema — 版本锚点本身', () => {
  it('无锚点 ⇒ 视为 1；读取不创建文件（激活期只读）', () => {
    const ws = makeTempDir();
    expect(existsSync(resolveSchemaFilePath(ws))).toBe(false);
    expect(readSchemaVersion(ws)).toBe(1);
    expect(isStorageCompatible(ws)).toBe(true);
    // 读三次也不落盘
    expect(existsSync(resolveSchemaFilePath(ws))).toBe(false);
  });

  it('写侧首次落盘创建锚点，已存在不重写', () => {
    const ws = makeTempDir();
    ensureSchemaAnchor(ws);
    const path = resolveSchemaFilePath(ws);
    expect(existsSync(path)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      schemaVersion: STORAGE_SCHEMA_VERSION,
    });
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, note: 'keep' }));
    ensureSchemaAnchor(ws);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ note: 'keep' });
  });

  it('锚点比本版新 ⇒ 不兼容；坏锚点回落 1（不因此锁死旧工作区）', () => {
    const ws = makeTempDir();
    writeAheadAnchor(ws);
    expect(readSchemaVersion(ws)).toBe(STORAGE_SCHEMA_VERSION + 1);
    expect(isStorageCompatible(ws)).toBe(false);

    writeFileSync(resolveSchemaFilePath(ws), 'not json');
    expect(readSchemaVersion(ws)).toBe(1);
    expect(isStorageCompatible(ws)).toBe(true);
  });
});

describe('三处存储接线 — 锚点比本版新时读写全拒', () => {
  it('记忆库：load 拒读且空库，save 不落盘（既有文件一字不动）', () => {
    const ws = makeTempDir();
    const memoryFile = join(resolveProjectDataDir(ws), 'memories.json');
    writeAheadAnchor(ws);

    const storage = new WorkspaceStorage(ws);
    expect(storage.load()).toBe(false);
    expect(storage.all()).toEqual([]);

    // 即便强行写入，也不能产生文件（写闸在同一判定上）
    storage.upsert({
      id: 'm1',
      text: '不该落盘',
      source: 'user',
      createdAt: '',
      updatedAt: '',
    } as never);
    expect(existsSync(memoryFile)).toBe(false);
    // 锚点也没被改回本版
    expect(readSchemaVersion(ws)).toBe(STORAGE_SCHEMA_VERSION + 1);
  });

  it('轮存储：load 空索引，save 不写文件', () => {
    const ws = makeTempDir();
    writeAheadAnchor(ws);
    const store = new WorkspaceRoundStore(ws);
    store.load();
    expect(store.getStatus('r1')).toBeUndefined();

    store.save({ id: 'r1', status: 'complete', createdAt: '2026-12-17T00:00:00Z' } as never);
    expect(existsSync(join(resolveProjectDataDir(ws), 'rounds', 'r1.json'))).toBe(false);
  });

  it('会话存储：load 拒读且不落盘（文件与锚点都保持原样）', () => {
    const ws = makeTempDir();
    writeAheadAnchor(ws);
    const store = new WorkspaceSessionStore(ws);
    store.load();
    expect(store.listSessions()).toEqual([]);
    expect(readSchemaVersion(ws)).toBe(STORAGE_SCHEMA_VERSION + 1);
    expect(existsSync(join(resolveProjectDataDir(ws), SCHEMA_FILE_NAME))).toBe(true);
  });

  it('会话 journal 追加 / Round 删除 / 记忆库装配：锚点更高时一律不改动文件', () => {
    const ws = makeTempDir();
    writeAheadAnchor(ws);
    const sessionStore = new WorkspaceSessionStore(ws);
    sessionStore.load();
    sessionStore.appendRoundId('2026-12-17-s1', 'r1');
    expect(existsSync(join(resolveProjectDataDir(ws), 'sessions', '2026-12-17-s1.rounds'))).toBe(
      false,
    );

    const roundStore = new WorkspaceRoundStore(ws);
    roundStore.load();
    expect(roundStore.delete('r1')).toBe(false);

    // 记忆库装配：判闸后直接返回受闸的 JSON 壳，不调用 openSqlite、不建 memories.db
    let opened = false;
    const storage = createHostMemoryStorage(ws, undefined, {
      openSqlite: () => {
        opened = true;
        throw new Error('不应打开 SQLite');
      },
    });
    expect(opened).toBe(false);
    expect(existsSync(join(resolveProjectDataDir(ws), 'memories.db'))).toBe(false);
    expect(storage.listDeleted()).toEqual([]);
  });
});

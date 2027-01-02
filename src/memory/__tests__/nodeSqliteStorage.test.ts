/**
 * NodeSqliteStorage 测试入口
 *
 * ① 共用契约套件（与 InMemoryStorage 对拍同一份断言）—— 两实现语义逐位一致是硬不变量；
 * ② SQLite 专属能力：落盘持久、跨连接可见（多进程互见的同源模拟）、只读视图结构、LIKE 转义、
 *    工厂不可用判据。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createNodeSqliteStorage } from '@/memory/nodeSqliteStorage.js';
import { MemoraError, ToolErrorCode } from '@/utils/errors.js';
import { SOURCE_LABELS } from '@/memory/types.js';
import { makeMemory, runStorageContract } from './storageContract.js';

// ─── ① 契约对拍（内存库，快）──────────────────────────────

runStorageContract('NodeSqliteStorage', () => createNodeSqliteStorage(':memory:'));

// ─── ② SQLite 专属行为（文件库）───────────────────────────

describe('NodeSqliteStorage · 专属行为', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'memora-sqlite-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('落盘持久化：写入 → close → 重开仍可读（数据保留，非内存丢弃）', () => {
    const path = join(dir, 'persist.db');
    const s1 = createNodeSqliteStorage(path);
    s1.upsert(makeMemory('r:1', SOURCE_LABELS.RULE));
    s1.close?.();

    const s2 = createNodeSqliteStorage(path);
    const got = s2.getById('r:1');
    expect(got).not.toBeNull();
    expect(got!.content).toBe('内容-r:1');
    s2.close?.();
  });

  it('跨连接可见：一个连接写入后，另一个连接立即读到（多进程互见的同源模拟）', () => {
    const path = join(dir, 'shared.db');
    const a = createNodeSqliteStorage(path);
    const b = createNodeSqliteStorage(path);

    a.upsert(makeMemory('x:1', 'content'));
    // b 在 a 写入之后发起的查询应看到已提交数据（无内存快照层）
    expect(b.getById('x:1')).not.toBeNull();
    expect(b.count()).toBe(1);

    // 反向：b 写 → a 读
    b.upsert(makeMemory('y:1', 'content'));
    expect(a.getById('y:1')).not.toBeNull();

    a.close?.();
    b.close?.();
  });

  it('只读视图：写方法结构上不存在，读正常', () => {
    const path = join(dir, 'readonly.db');
    const rw = createNodeSqliteStorage(path);
    rw.upsert(makeMemory('r:1', SOURCE_LABELS.RULE));
    rw.close?.();

    const view = createNodeSqliteStorage(path, { readOnly: true });
    for (const writeMethod of ['upsert', 'delete', 'restore', 'purge', 'touch'] as const) {
      expect(writeMethod in view).toBe(false);
    }
    expect(view.getById('r:1')).not.toBeNull();
    expect(view.count()).toBe(1);
    expect(view.search('内容')).toHaveLength(1);
    view.close?.();
  });

  it('只读打开不存在的文件 → FILE_NOT_FOUND 专属错误码（只读宿主不做建库/迁移）', () => {
    const absent = join(dir, 'absent.db');
    // 判据在错误码上，不在 message 上：宿主靠 code 分支，驱动原文（ERR_SQLITE_ERROR）不构成契约
    let caught: unknown;
    try {
      createNodeSqliteStorage(absent, { readOnly: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MemoraError);
    expect((caught as MemoraError).errorCode).toBe(ToolErrorCode.FILE_NOT_FOUND);
    expect((caught as MemoraError).detail).toContain(absent);
  });

  it('search：LIKE 通配符被转义，% 与 _ 按字面值匹配（不误当模式符）', () => {
    const path = join(dir, 'escape.db');
    const s = createNodeSqliteStorage(path);
    s.upsert({ ...makeMemory('pct', 'content'), content: '进度 100% 完成' });
    s.upsert({ ...makeMemory('und', 'content'), content: '变量 a_b 说明' });
    s.upsert({ ...makeMemory('nope', 'content'), content: '变量 aXb 不同' });

    // `100%` 里的 % 是字面值：若不转义会匹配任意串（过度召回），转义后只命中本行
    const pctHits = s.search('100%');
    expect(pctHits.map((m) => m.id)).toEqual(['pct']);

    // `a_b` 里的 _ 是字面值：不得匹配到 `aXb`
    const undHits = s.search('a_b');
    expect(undHits.map((m) => m.id)).toEqual(['und']);

    s.close?.();
  });

  it('工厂不可用：内建模块缺失 → 抛 NOT_AVAILABLE 专属错误（可用性判据唯一来源）', () => {
    const spy = vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined as never);
    try {
      let caught: unknown;
      try {
        createNodeSqliteStorage(':memory:');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MemoraError);
      expect((caught as MemoraError).errorCode).toBe(ToolErrorCode.NOT_AVAILABLE);
    } finally {
      spy.mockRestore();
    }
  });

  it('工厂恢复后仍可正常创建（mock 不留副作用）', () => {
    const s = createNodeSqliteStorage(':memory:');
    expect(s.count()).toBe(0);
    s.close?.();
  });

  // ── 打开失败路径：已建 DatabaseSync 句柄必须关闭（DSK-405 跨仓根因回归锁）──
  interface SqliteCtor {
    new (
      path: string,
      options?: { readOnly?: boolean },
    ): { exec(sql: string): void; close(): void };
    prototype: { close(): void };
  }
  const requireSqlite = (): { DatabaseSync: SqliteCtor } => {
    const mod = process.getBuiltinModule('node:sqlite') as { DatabaseSync: SqliteCtor } | undefined;
    if (!mod) throw new Error('当前运行时无 node:sqlite（测试环境要求 Node ≥22.13）');
    return mod;
  };

  it.each([
    ['读写路径', false],
    ['只读路径（桌面只读总览实际走的路径）', true],
  ])('损坏文件（%s）：构造抛错后关闭 DatabaseSync 句柄，文件可立即清理', (_label, readOnly) => {
    const path = join(dir, readOnly ? 'corrupt-ro.db' : 'corrupt-rw.db');
    writeFileSync(path, '这不是一个 sqlite 数据库');
    const closeSpy = vi.spyOn(requireSqlite().DatabaseSync.prototype, 'close');
    try {
      expect(() =>
        readOnly
          ? createNodeSqliteStorage(path, { readOnly: true })
          : createNodeSqliteStorage(path),
      ).toThrow();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      closeSpy.mockRestore();
    }
    // Windows 上真实判据：句柄未关时 rmSync 报 EBUSY；关了才能当场删
    expect(() => rmSync(path)).not.toThrow();
  });

  it('活跃访问排序部分索引：建库即建；旧库写模式重开补建；空查询按 accessedAt 取前 N 走索引', () => {
    interface QueryDb {
      prepare(sql: string): { all(...args: unknown[]): Record<string, unknown>[] };
      close(): void;
    }
    const openRaw = (path: string): QueryDb =>
      new (requireSqlite().DatabaseSync)(path) as unknown as QueryDb;
    const path = join(dir, 'active-accessed-index.db');
    createNodeSqliteStorage(path).close?.();

    // 模拟升级前旧库：主动删掉索引，写模式重开时必须由 SCHEMA_SQL 的 IF NOT EXISTS 补建
    const raw = openRaw(path);
    raw.prepare('DROP INDEX idx_memories_active_accessed').all();
    raw.close();
    createNodeSqliteStorage(path).close?.();

    const db = openRaw(path);
    const indexRows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_memories_active_accessed'",
      )
      .all();
    const plan = db
      .prepare(
        'EXPLAIN QUERY PLAN SELECT id FROM memories WHERE deleted_at IS NULL ORDER BY accessed_at DESC LIMIT ?',
      )
      .all(50);
    db.close();
    expect(indexRows).toHaveLength(1);
    expect(plan.map((row) => String(row.detail ?? '')).join(' ')).toContain(
      'idx_memories_active_accessed',
    );
  });

  it('合法 SQLite 但缺 memories 表（只读）：prepare 抛错后关闭 DatabaseSync 句柄', () => {
    const path = join(dir, 'missing-table.db');
    const setup = new (requireSqlite().DatabaseSync)(path);
    setup.exec('CREATE TABLE other (id TEXT)');
    setup.close();
    const closeSpy = vi.spyOn(requireSqlite().DatabaseSync.prototype, 'close');
    try {
      expect(() => createNodeSqliteStorage(path, { readOnly: true })).toThrow();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      closeSpy.mockRestore();
    }
    expect(() => rmSync(path)).not.toThrow();
  });

  it('表名恰为 memories 但列结构不兼容（只读）：prepare 抛错后关闭 DatabaseSync 句柄', () => {
    const path = join(dir, 'bad-columns.db');
    const setup = new (requireSqlite().DatabaseSync)(path);
    setup.exec('CREATE TABLE memories (id TEXT)');
    setup.close();
    const closeSpy = vi.spyOn(requireSqlite().DatabaseSync.prototype, 'close');
    try {
      expect(() => createNodeSqliteStorage(path, { readOnly: true })).toThrow();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      closeSpy.mockRestore();
    }
    expect(() => rmSync(path)).not.toThrow();
  });

  it('关闭自身失败时不掩盖原始打开错误（原错逐字透传）', () => {
    const path = join(dir, 'corrupt-close-fails.db');
    writeFileSync(path, '这不是一个 sqlite 数据库');
    // 先取无关闭故障时的原始打开错误作为基线，不硬编码引擎文案（跨 Node 版本稳定）
    let original = '';
    try {
      createNodeSqliteStorage(path);
    } catch (err) {
      original = err instanceof Error ? err.message : String(err);
    }
    expect(original).not.toBe('');

    const proto = requireSqlite().DatabaseSync.prototype;
    const realClose = proto.close;
    let closeCalls = 0;
    const closeSpy = vi.spyOn(proto, 'close').mockImplementationOnce(function (this: unknown) {
      closeCalls += 1;
      realClose.call(this); // 真关释放句柄，随后伪造关闭报错，避免临时目录清理 EBUSY
      throw new Error('close 失败');
    });
    let actual = '';
    try {
      createNodeSqliteStorage(path);
    } catch (err) {
      actual = err instanceof Error ? err.message : String(err);
    } finally {
      closeSpy.mockRestore();
    }
    expect(closeCalls).toBe(1);
    expect(actual).toBe(original);
  });
});

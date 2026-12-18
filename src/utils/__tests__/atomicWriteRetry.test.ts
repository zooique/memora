/**
 * atomicWrite — 瞬时占用重试（EPERM / EACCES / EBUSY）
 *
 * 为什么要单列：Windows 上 rename 覆盖目标时，目标句柄被索引器/杀软/编辑器短暂持有会瞬时
 * 抛 EPERM，直写实现会把「一瞬占用」当成持久失败。这里钉住两件事：
 *   ① 瞬时失败后重试成功 ⇒ 内容更新，且不留下临时文件；
 *   ② 持续失败 ⇒ 原文件内容保持不变（不落半截），临时文件被清理，错误向上抛。
 *
 * 做法：只替换 `rename`，其余 fs 能力走真实实现——重试逻辑本身就依赖真实的 open/unlink。
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { writeFileSync, mkdirSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type * as FsPromises from 'node:fs/promises';

const renameMock = vi.hoisted(() => ({ impl: undefined as unknown }));

/** rename 替身签名（与 node:fs/promises 的 rename 同形） */
type RenameImpl = (from: string, to: string) => Promise<void>;

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      const impl = renameMock.impl as RenameImpl | undefined;
      if (impl) return impl(from, to);
      return actual.rename(from, to);
    },
  };
});

const { atomicWriteFile } = await import('../atomicWrite.js');

const TEST_DIR = join(tmpdir(), `atomic-write-retry-${randomUUID()}`);

/** 造一个带 code 的 fs 错误 */
function fsError(code: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: mock`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

beforeEach(() => {
  renameMock.impl = undefined;
  if (!existsSync(TEST_DIR)) mkdirSync(TEST_DIR, { recursive: true });
});

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('atomicWrite — rename 瞬时占用重试', () => {
  it('EPERM 一次后成功：内容更新且不留临时文件', async () => {
    const filePath = join(TEST_DIR, 'retry-once.txt');
    writeFileSync(filePath, 'old', 'utf-8');

    let calls = 0;
    renameMock.impl = async (from: string, to: string) => {
      calls++;
      if (calls === 1) throw fsError('EPERM');
      writeFileSync(to, await readFile(from, 'utf-8'), 'utf-8');
      rmSync(from, { force: true });
    };

    await atomicWriteFile(filePath, 'new');

    expect(await readFile(filePath, 'utf-8')).toBe('new');
    expect(calls).toBe(2);
    expect(readdirSync(TEST_DIR).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('持续 EPERM：原文件内容不变、临时文件清理、错误上抛', async () => {
    const filePath = join(TEST_DIR, 'retry-exhausted.txt');
    writeFileSync(filePath, 'old', 'utf-8');

    renameMock.impl = async () => {
      throw fsError('EPERM');
    };

    await expect(atomicWriteFile(filePath, 'new')).rejects.toMatchObject({ code: 'EPERM' });

    expect(await readFile(filePath, 'utf-8')).toBe('old');
    expect(readdirSync(TEST_DIR).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('非瞬时错误不重试：EXDEV 直接抛', async () => {
    const filePath = join(TEST_DIR, 'cross-device.txt');
    writeFileSync(filePath, 'old', 'utf-8');

    let calls = 0;
    renameMock.impl = async () => {
      calls++;
      throw fsError('EXDEV');
    };

    await expect(atomicWriteFile(filePath, 'new')).rejects.toMatchObject({ code: 'EXDEV' });
    expect(calls).toBe(1);
  });
});

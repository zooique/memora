/**
 * ASAR-DIR-ACCESS-1 回归锁：Electron asar 下目录级 `access` 恒报 ENOENT，
 * 而 `readdir` / `stat` / `readFile` 均正常（桌面首打实测）。
 *
 * 普通文件系统单测复现不了该形态（`access(目录)` 正常）⇒ 本文件把
 * `node:fs/promises.access` 替身为「目录抛 ENOENT、文件放行」，其余 fs 原样：
 * 若 scanner 再用 `access(目录)` 做存在性前置，本应扫出的目录会被判空而转红。
 * 替身只改变当前测试文件的模块图，不改生产代码与任何判据阈值。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PathLike } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { setLogger } from '@/utils/loggerHolder.js';
import { scanMarkdownDir, discoverLayer3 } from '@/utils/scanner.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    access: vi.fn(async (path: PathLike) => {
      const st = await actual.stat(path);
      if (st.isDirectory()) {
        throw Object.assign(new Error('ENOENT: asar directory access'), { code: 'ENOENT' });
      }
    }),
  };
});

describe('utils/scanner · asar 目录级 access 形态', () => {
  let tempDir: string;

  beforeEach(async () => {
    setLogger(undefined);
    tempDir = await mkdtemp(join(tmpdir(), 'memora-scanner-asar-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('scanMarkdownDir：目录级 access 报 ENOENT 时仍按 readdir 正常扫描', async () => {
    await writeFile(join(tempDir, 'rule.md'), '---\nname: 规则一\n---\n正文');
    const result = await scanMarkdownDir(tempDir);
    expect(result).toHaveLength(1);
    expect(result[0]?.name).toBe('规则一');
  });

  it('discoverLayer3：scripts / resources 子目录不靠 access 前置即可发现', async () => {
    await mkdir(join(tempDir, 'scripts'));
    await mkdir(join(tempDir, 'resources'));
    await writeFile(join(tempDir, 'scripts', 'run.js'), 'console.log(1);');
    await writeFile(join(tempDir, 'resources', 'ref.md'), '# 参考');

    const result = await discoverLayer3(tempDir);
    expect(result.scripts).toHaveLength(1);
    expect(result.scripts[0]?.runtime).toBe('node');
    expect(result.resources).toHaveLength(1);
    expect(result.resources[0]?.subdir).toBe('resources');
  });

  it('scanMarkdownDir：真实不存在的目录仍降级返回空数组', async () => {
    expect(await scanMarkdownDir(join(tempDir, 'missing'))).toEqual([]);
  });
});

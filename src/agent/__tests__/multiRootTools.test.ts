import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolExecutor } from '@/agent/toolExecutor.js';
import { SecurityGuard } from '@/security/pathGuard.js';
import { InMemoryStorage } from '@/memory/inMemoryStorage.js';
import { ToolErrorCode } from '@/utils/errors.js';

describe('多根工作区工具根路由（DSK-404）', () => {
  let base: string;
  let appRoot: string;
  let docsRoot: string;
  let security: SecurityGuard;
  let executor: ToolExecutor;
  let storage: InMemoryStorage;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'memora-multiroot-'));
    appRoot = join(base, 'app');
    docsRoot = join(base, 'docs');
    await mkdir(appRoot, { recursive: true });
    await mkdir(docsRoot, { recursive: true });
    await writeFile(join(appRoot, 'readme.md'), 'APP-README', 'utf8');
    await writeFile(join(docsRoot, 'guide.md'), 'DOCS-GUIDE', 'utf8');
    const roots = [
      { id: 'm-appappappapp', path: appRoot },
      { id: 'm-docsdocsdocs', path: docsRoot },
    ];
    // 成员根进入基准信任根：即使 setAllowedPaths([]) 仍可访问
    security = new SecurityGuard(
      appRoot,
      appRoot,
      [],
      false,
      'owner',
      false,
      undefined,
      undefined,
      [],
      false,
      [appRoot, docsRoot],
    );
    storage = new InMemoryStorage();
    executor = new ToolExecutor(
      appRoot,
      security,
      storage,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      roots,
    );
  });

  afterEach(async () => {
    await storage.close?.();
    await rm(base, { recursive: true, force: true });
  });

  it('相对路径可用成员 id 或唯一目录名前缀读取次成员文件，未带前缀报错并列出候选', async () => {
    expect(
      await executor.execute('read_file', JSON.stringify({ path: 'm-docsdocsdocs/guide.md' })),
    ).toContain('DOCS-GUIDE');
    expect(
      await executor.execute('read_file', JSON.stringify({ path: 'docs/guide.md' })),
    ).toContain('DOCS-GUIDE');
    await expect(
      executor.execute('read_file', JSON.stringify({ path: 'guide.md' })),
    ).rejects.toMatchObject({
      errorCode: ToolErrorCode.ARGUMENT_ERROR,
      detail: expect.stringContaining('m-docsdocsdocs'),
    });
  });

  it('写入次成员根通过基准信任根校验，setAllowedPaths([]) 后仍允许；绝对路径越界仍拒', async () => {
    security.setAllowedPaths([]);
    const output = await executor.execute(
      'write_file',
      JSON.stringify({ path: 'docs/new.txt', content: 'WRITTEN-IN-DOCS' }),
    );
    expect(output).toContain('已写入');
    expect(await readFile(join(docsRoot, 'new.txt'), 'utf8')).toBe('WRITTEN-IN-DOCS');

    const outside = join(base, 'outside.txt');
    await expect(
      executor.execute('read_file', JSON.stringify({ path: outside })),
    ).rejects.toMatchObject({
      errorCode: ToolErrorCode.PATH_NOT_ALLOWED,
    });
  });

  it('重名目录前缀歧义报错并给出 id 候选，不猜', async () => {
    const base2 = await mkdtemp(join(tmpdir(), 'memora-multiroot-amb-'));
    try {
      const primary = join(base2, 'primary');
      const aDocs = join(base2, 'a', 'docs');
      const bDocs = join(base2, 'b', 'docs');
      await mkdir(primary, { recursive: true });
      await mkdir(aDocs, { recursive: true });
      await mkdir(bDocs, { recursive: true });
      await writeFile(join(aDocs, 'a.txt'), 'A', 'utf8');
      await writeFile(join(bDocs, 'b.txt'), 'B', 'utf8');
      const roots = [
        { id: 'm-111111111111', path: primary },
        { id: 'm-222222222222', path: aDocs },
        { id: 'm-333333333333', path: bDocs },
      ];
      const sec = new SecurityGuard(
        primary,
        primary,
        [],
        false,
        'owner',
        false,
        undefined,
        undefined,
        [],
        false,
        [primary, aDocs, bDocs],
      );
      const store = new InMemoryStorage();
      const exec = new ToolExecutor(
        primary,
        sec,
        store,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        roots,
      );
      await expect(
        exec.execute('read_file', JSON.stringify({ path: 'docs/a.txt' })),
      ).rejects.toMatchObject({
        errorCode: ToolErrorCode.ARGUMENT_ERROR,
        detail: expect.stringContaining('同时匹配多个工作区成员'),
      });
      expect(
        await exec.execute('read_file', JSON.stringify({ path: 'm-222222222222/a.txt' })),
      ).toContain('A');
      expect(
        await exec.execute('read_file', JSON.stringify({ path: 'm-333333333333/b.txt' })),
      ).toContain('B');
      await store.close?.();
    } finally {
      await rm(base2, { recursive: true, force: true });
    }
  });

  it('带成员前缀的 .. 越界经工具层拒绝，不回落主目录', async () => {
    await expect(
      executor.execute('read_file', JSON.stringify({ path: 'm-docsdocsdocs/../readme.md' })),
    ).rejects.toMatchObject({
      errorCode: ToolErrorCode.PATH_NOT_ALLOWED,
      detail: expect.stringContaining('越出成员根'),
    });
  });

  it('run_project_script 在次成员根内执行时 cwd 锚定该成员根', async () => {
    await mkdir(join(docsRoot, 'scripts'), { recursive: true });
    await writeFile(
      join(docsRoot, 'scripts', 'cwd.js'),
      "const fs = require('node:fs'); console.log('docs-cwd:', fs.existsSync(require('node:path').join(process.cwd(), 'guide.md')));",
      'utf8',
    );
    const result = await executor.execute(
      'run_project_script',
      JSON.stringify({ script_path: 'm-docsdocsdocs/scripts/cwd.js' }),
    );
    expect(result).toContain('docs-cwd: true');
  });
});

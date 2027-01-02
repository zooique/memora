import { describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { formatWorkspacePath, resolveProjectPath } from '@/utils/projectRoots.js';

describe('resolveProjectPath / formatWorkspacePath（多根工作区）', () => {
  it('单根：相对路径基于 projectPath，绝对路径原样，规范相对路径与旧行为一致', () => {
    const root = resolve('/ws/only');
    const relative = resolveProjectPath(root, undefined, 'src/a.ts');
    expect(relative).toMatchObject({
      ok: true,
      absolutePath: resolve(root, 'src/a.ts'),
      rootId: '',
      rootPath: root,
      viaPrefix: false,
    });
    const absolute = resolveProjectPath(root, undefined, resolve(root, 'b.txt'));
    expect(absolute).toMatchObject({
      ok: true,
      absolutePath: resolve(root, 'b.txt'),
      rootPath: root,
    });
    expect(formatWorkspacePath(root, undefined, resolve(root, 'src/a.ts'))).toBe('src/a.ts');
    expect(formatWorkspacePath(root, undefined, root)).toBe('.');
  });

  it('多根：id 前缀精确无歧义，目录名前缀大小写不敏感唯一命中', () => {
    const primary = resolve('/ws/primary');
    const secondary = resolve('/ws/docs');
    const roots = [
      { id: 'm-aaaaaaaaaaaa', path: primary },
      { id: 'm-bbbbbbbbbbbb', path: secondary },
    ];
    expect(resolveProjectPath(primary, roots, 'm-bbbbbbbbbbbb/guide.md')).toMatchObject({
      ok: true,
      absolutePath: resolve(secondary, 'guide.md'),
      rootId: 'm-bbbbbbbbbbbb',
      rootPath: secondary,
      viaPrefix: true,
    });
    expect(resolveProjectPath(primary, roots, 'DOCS/guide.md')).toMatchObject({
      ok: true,
      absolutePath: resolve(secondary, 'guide.md'),
      rootId: 'm-bbbbbbbbbbbb',
      viaPrefix: true,
    });
    expect(resolveProjectPath(primary, roots, 'docs')).toMatchObject({
      ok: true,
      absolutePath: secondary,
      rootId: 'm-bbbbbbbbbbbb',
      viaPrefix: true,
    });
  });

  it('多根：未带前缀 / 未知前缀 / 重名目录前缀一律报错并列出候选，不回落主目录', () => {
    const primary = resolve('/ws/primary');
    const docsA = resolve('/ws/a/docs');
    const docsB = resolve('/ws/b/docs');
    const roots = [
      { id: 'm-111111111111', path: primary },
      { id: 'm-222222222222', path: docsA },
      { id: 'm-333333333333', path: docsB },
    ];
    const missing = resolveProjectPath(primary, roots, 'src/index.ts');
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('PATH_PREFIX_REQUIRED');
      expect(missing.message).toContain('m-111111111111');
      expect(missing.message).toContain(docsA);
      expect(missing.message).toContain('不会默认落到主目录');
    }
    const ambiguous = resolveProjectPath(primary, roots, 'docs/readme.md');
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) {
      expect(ambiguous.code).toBe('PATH_PREFIX_AMBIGUOUS');
      expect(ambiguous.message).toContain('m-222222222222');
      expect(ambiguous.message).toContain('m-333333333333');
      expect(ambiguous.message).toContain('请改用成员 id 前缀');
    }
    expect(resolveProjectPath(primary, roots, 'm-222222222222/readme.md')).toMatchObject({
      ok: true,
      absolutePath: resolve(docsA, 'readme.md'),
    });
  });

  it('多根：带前缀的相对路径不得用 .. 越出所选成员根', () => {
    const primary = resolve('/ws/primary');
    const secondary = resolve('/ws/other');
    const roots = [
      { id: 'm-a', path: primary },
      { id: 'm-b', path: secondary },
    ];
    const escaped = resolveProjectPath(primary, roots, 'm-b/../secret.txt');
    expect(escaped.ok).toBe(false);
    if (!escaped.ok) {
      expect(escaped.code).toBe('PATH_OUTSIDE_ROOTS');
      expect(escaped.message).toContain('m-b');
    }
  });

  it('多根：绝对路径落在成员根内时返回对应 rootId，不在任何成员根内由 guard 拒绝', () => {
    const primary = resolve('/ws/primary');
    const secondary = resolve('/ws/other');
    const roots = [
      { id: 'm-a', path: primary },
      { id: 'm-b', path: secondary },
    ];
    expect(resolveProjectPath(primary, roots, resolve(secondary, 'x.txt'))).toMatchObject({
      ok: true,
      rootId: 'm-b',
      rootPath: secondary,
      viaPrefix: false,
    });
    expect(resolveProjectPath(primary, roots, resolve('/elsewhere/x.txt'))).toMatchObject({
      ok: true,
      rootId: '',
      rootPath: '',
    });
  });

  it('规范相对路径：多根用稳定 id 前缀，嵌套根取最长匹配', () => {
    const primary = resolve('/ws/primary');
    const nested = resolve('/ws/primary/sub');
    const roots = [
      { id: 'm-a', path: primary },
      { id: 'm-b', path: nested },
    ];
    expect(formatWorkspacePath(primary, roots, resolve(nested, 'x.txt'))).toBe('m-b/x.txt');
    expect(formatWorkspacePath(primary, roots, resolve(primary, 'y.txt'))).toBe('m-a/y.txt');
    expect(formatWorkspacePath(primary, roots, primary)).toBe('m-a');
    expect(formatWorkspacePath(primary, roots, resolve('/elsewhere/x.txt'))).toBeNull();
  });

  it('成员根归一化：主根恒在首位，重复路径去重', () => {
    const primary = resolve('/ws/primary');
    const secondary = resolve('/ws/other');
    const roots = [
      { id: 'm-b', path: secondary },
      { id: 'm-a', path: primary },
      { id: 'm-c', path: secondary },
    ];
    expect(resolveProjectPath(primary, roots, 'other/x.txt')).toMatchObject({
      ok: true,
      rootId: 'm-b',
      absolutePath: resolve(secondary, 'x.txt'),
    });
    expect(resolveProjectPath(primary, roots, 'primary/x.txt')).toMatchObject({
      ok: true,
      rootId: 'm-a',
    });
  });
});

describe('多根工作区临时目录解析（真实盘）', () => {
  it('resolveProjectPath 以真实目录验证前导 ./ 与空路径报前缀缺失', async () => {
    const base = await mkdtemp(join(tmpdir(), 'memora-project-roots-'));
    try {
      const primary = join(base, 'primary');
      const secondary = join(base, 'docs');
      await mkdir(primary);
      await mkdir(secondary);
      await writeFile(join(secondary, 'a.txt'), 'ok', 'utf8');
      const roots = [
        { id: 'm-a', path: primary },
        { id: 'm-b', path: secondary },
      ];
      expect(resolveProjectPath(primary, roots, './m-b/a.txt')).toMatchObject({
        ok: true,
        absolutePath: join(secondary, 'a.txt'),
      });
      expect(resolveProjectPath(primary, roots, '.').ok).toBe(false);
      expect(resolveProjectPath(primary, roots, '').ok).toBe(false);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

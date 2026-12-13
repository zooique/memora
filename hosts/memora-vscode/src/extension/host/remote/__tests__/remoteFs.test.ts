/**
 * 远程文件访问判据单测 —— 路径逃逸 / 隐藏面 / 排序 / 截断 / 二进制 / IO 异常映射
 *
 * 判据来源：`remoteFs.ts` 文件头（§16.2 安全底线）与 `normalizeRelPath` 注释里的封闭规则。
 * 本测试**不碰真实磁盘**：IO 由内存假实现注入，确保判据本身可逐条变异红。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createRemoteFs,
  DEFAULT_MAX_ENTRIES,
  normalizeRelPath,
  type RemoteFsEntry,
  type RemoteFsIo,
} from '../remoteFs.js';

/** 假根目录绝对路径（按当前平台解析，测试内部一致即可） */
const ROOT = path.resolve('remote-fs-fixture');
/** 第二个根（验证多根工作区按序号定址） */
const ROOT_B = path.resolve('remote-fs-fixture-b');

/**
 * 构造内存 IO：`dirs` 键 = 绝对路径，值 = 目录项；`files` 键 = 绝对路径，值 = 文件字节
 *
 * @param dirs  目录表
 * @param files 文件表
 * @param links 软链映射（键 = 词法路径，值 = 真实路径）；未命中的路径真实值等于自身
 */
function makeIo(
  dirs: Record<string, readonly RemoteFsEntry[]>,
  files: Record<string, Buffer> = {},
  links: Record<string, string> = {},
): RemoteFsIo {
  return {
    readdir: async (absPath) => {
      const entries = dirs[absPath];
      if (!entries) {
        const err: NodeJS.ErrnoException = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      return entries;
    },
    readHead: async (absPath, maxBytes) => {
      const bytes = files[absPath];
      if (!bytes) {
        const err: NodeJS.ErrnoException = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      return { bytes: bytes.subarray(0, maxBytes), size: bytes.length };
    },
    realpath: async (absPath) => links[absPath] ?? absPath,
  };
}

describe('remoteFs — normalizeRelPath（唯一路径判据）', () => {
  it('合法相对路径原样归一（反斜杠统一成 /）', () => {
    expect(normalizeRelPath('')).toBe('');
    expect(normalizeRelPath('docs/architecture/foo.md')).toBe('docs/architecture/foo.md');
    expect(normalizeRelPath('docs\\foo.md')).toBe('docs/foo.md');
  });

  it('绝对路径 / 盘符 / 上级 / 当前段 / 隐藏段 / 空段 / NUL 一律拒绝', () => {
    expect(normalizeRelPath('/etc/passwd')).toBeUndefined();
    expect(normalizeRelPath('C:/Windows')).toBeUndefined();
    expect(normalizeRelPath('../secret.md')).toBeUndefined();
    expect(normalizeRelPath('docs/../../secret.md')).toBeUndefined();
    expect(normalizeRelPath('./docs')).toBeUndefined();
    expect(normalizeRelPath('.memora/sessions.json')).toBeUndefined();
    expect(normalizeRelPath('docs/.env')).toBeUndefined();
    expect(normalizeRelPath('docs//foo.md')).toBeUndefined();
    expect(normalizeRelPath('docs/\0foo.md')).toBeUndefined();
  });
});

describe('remoteFs — roots', () => {
  it('只下发根名称（不下发绝对路径）', () => {
    const fsApi = createRemoteFs({
      roots: () => [
        { name: '主工作区', path: ROOT },
        { name: '第二工作区', path: ROOT_B },
      ],
      io: makeIo({}),
    });
    expect(fsApi.roots()).toEqual(['主工作区', '第二工作区']);
  });
});

describe('remoteFs — list', () => {
  it('目录在前、文件在后，隐藏项被过滤', async () => {
    const fsApi = createRemoteFs({
      roots: () => [{ name: 'w', path: ROOT }],
      io: makeIo({
        [ROOT]: [
          { name: 'zeta.md', kind: 'file' },
          { name: 'alpha.txt', kind: 'file' },
          { name: 'src', kind: 'dir' },
          { name: 'docs', kind: 'dir' },
          { name: '.git', kind: 'dir' },
          { name: '.env', kind: 'file' },
        ],
      }),
    });
    const result = await fsApi.list(0, '');
    expect(result).toEqual({
      ok: true,
      entries: [
        { name: 'docs', kind: 'dir' },
        { name: 'src', kind: 'dir' },
        { name: 'alpha.txt', kind: 'file' },
        { name: 'zeta.md', kind: 'file' },
      ],
      truncated: false,
    });
  });

  it('超出上限时截断并标 truncated（不是静默丢项）', async () => {
    const entries: RemoteFsEntry[] = Array.from({ length: DEFAULT_MAX_ENTRIES + 3 }, (_, i) => ({
      name: `f${String(i).padStart(4, '0')}.md`,
      kind: 'file' as const,
    }));
    const fsApi = createRemoteFs({
      roots: () => [{ name: 'w', path: ROOT }],
      io: makeIo({ [ROOT]: entries }),
    });
    const result = await fsApi.list(0, '');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.entries).toHaveLength(DEFAULT_MAX_ENTRIES);
      expect(result.truncated).toBe(true);
    }
  });

  it('根序号越界 / 路径非法 / 目录不存在各有独立原因', async () => {
    const fsApi = createRemoteFs({
      roots: () => [{ name: 'w', path: ROOT }],
      io: makeIo({}),
    });
    expect(await fsApi.list(9, '')).toEqual({ ok: false, reason: 'bad_root' });
    expect(await fsApi.list(0, '../etc')).toEqual({ ok: false, reason: 'bad_path' });
    expect(await fsApi.list(0, 'missing')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('子目录按相对路径拼接后仍落在根内（不会读到第二根）', async () => {
    const fsApi = createRemoteFs({
      roots: () => [
        { name: 'a', path: ROOT },
        { name: 'b', path: ROOT_B },
      ],
      io: makeIo({ [path.join(ROOT_B, 'docs')]: [{ name: 'x.md', kind: 'file' }] }),
    });
    const result = await fsApi.list(1, 'docs');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.entries).toEqual([{ name: 'x.md', kind: 'file' }]);
  });
});

describe('remoteFs — read', () => {
  it('文本原样返回（UTF-8），空文件也是成功', async () => {
    const file = path.join(ROOT, 'novel', 'chapter-1.md');
    const fsApi = createRemoteFs({
      roots: () => [{ name: 'w', path: ROOT }],
      io: makeIo({}, { [file]: Buffer.from('# 第一章\n你好', 'utf8') }),
    });
    const result = await fsApi.read(0, 'novel/chapter-1.md');
    // size 是**文件字节数**（UTF-8 中文 3 字节/字），不是字符数
    expect(result).toEqual({
      ok: true,
      text: '# 第一章\n你好',
      size: Buffer.byteLength('# 第一章\n你好', 'utf8'),
      truncated: false,
    });
  });

  it('含 NUL 的二进制被拒绝（不把乱码当正文）', async () => {
    const file = path.join(ROOT, 'image.png');
    const fsApi = createRemoteFs({
      roots: () => [{ name: 'w', path: ROOT }],
      io: makeIo({}, { [file]: Buffer.from([0x89, 0x50, 0x00, 0x01]) }),
    });
    expect(await fsApi.read(0, 'image.png')).toEqual({ ok: false, reason: 'binary' });
  });

  it('大文件读前 N 字节并标 truncated（size 报真实大小）', async () => {
    const file = path.join(ROOT, 'big.md');
    const fsApi = createRemoteFs({
      roots: () => [{ name: 'w', path: ROOT }],
      io: makeIo({}, { [file]: Buffer.from('abcdefghij', 'utf8') }),
      maxReadBytes: 4,
    });
    expect(await fsApi.read(0, 'big.md')).toEqual({
      ok: true,
      text: 'abcd',
      size: 10,
      truncated: true,
    });
  });

  it('根目录 / 越界路径 / 不存在各有独立原因', async () => {
    const fsApi = createRemoteFs({
      roots: () => [{ name: 'w', path: ROOT }],
      io: makeIo({}),
    });
    expect(await fsApi.read(0, '')).toEqual({ ok: false, reason: 'bad_path' });
    expect(await fsApi.read(0, '..\\secret')).toEqual({ ok: false, reason: 'bad_path' });
    expect(await fsApi.read(9, 'a.md')).toEqual({ ok: false, reason: 'bad_root' });
    expect(await fsApi.read(0, 'missing.md')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('根内软链指向根外：列目录与读文件都判 bad_path（词法判据挡不住的那条）', async () => {
    const outside = path.resolve('outside-root', 'secret.txt');
    const link = path.join(ROOT, 'escape');
    const fsApi = createRemoteFs({
      roots: () => [{ name: 'w', path: ROOT }],
      io: makeIo({}, {}, { [link]: outside, [path.join(link, 'secret.txt')]: outside }),
    });
    expect(await fsApi.list(0, 'escape')).toEqual({ ok: false, reason: 'bad_path' });
    expect(await fsApi.read(0, 'escape/secret.txt')).toEqual({ ok: false, reason: 'bad_path' });
  });

  it('EACCES 映射为 denied，EISDIR 映射为 not_file', async () => {
    const deniedIo: RemoteFsIo = {
      readdir: async () => [],
      realpath: async (absPath) => absPath,
      readHead: async () => {
        const err: NodeJS.ErrnoException = new Error('EACCES');
        err.code = 'EACCES';
        throw err;
      },
    };
    const denied = createRemoteFs({ roots: () => [{ name: 'w', path: ROOT }], io: deniedIo });
    expect(await denied.read(0, 'a.md')).toEqual({ ok: false, reason: 'denied' });

    const dirIo: RemoteFsIo = {
      readdir: async () => [],
      realpath: async (absPath) => absPath,
      readHead: async () => {
        const err: NodeJS.ErrnoException = new Error('EISDIR');
        err.code = 'EISDIR';
        throw err;
      },
    };
    const dirAsFile = createRemoteFs({ roots: () => [{ name: 'w', path: ROOT }], io: dirIo });
    expect(await dirAsFile.read(0, 'a.md')).toEqual({ ok: false, reason: 'not_file' });
  });

  it('realpath 后的隐藏段仍拒绝：Windows 8.3 短名别名不能读取 .ssh', async () => {
    const alias = path.join(ROOT, 'SSH~1', 'id_rsa');
    const secret = path.join(ROOT, '.ssh', 'id_rsa');
    const fsApi = createRemoteFs({
      roots: () => [{ name: 'w', path: ROOT }],
      io: makeIo(
        { [path.join(ROOT, 'SSH~1')]: [{ name: 'id_rsa', kind: 'file' }] },
        { [secret]: Buffer.from('PRIVATE-KEY-MATERIAL') },
        {
          [path.join(ROOT, 'SSH~1')]: path.join(ROOT, '.ssh'),
          [alias]: secret,
        },
      ),
    });

    const read = await fsApi.read(0, 'SSH~1/id_rsa');
    const list = await fsApi.list(0, 'SSH~1');
    expect(read.ok).toBe(false);
    expect(list.ok).toBe(false);
  });

  it('目标已被删除（realpath 抛 ENOENT）：读与列都报 not_found，不冒充越界 / 权限问题', async () => {
    // 真机场景：清单里的文件被用户删掉后再点开。旧实现把 realpath 的 ENOENT 也算「无法确认在根内」，
    // 结果报 bad_path（用户看到「路径不合法」/「没有权限」），而不是「文件不存在」。
    const goneFile = path.join(ROOT, 'gone.md');
    const goneDir = path.join(ROOT, 'gone-dir');
    const io: RemoteFsIo = {
      readdir: async () => [],
      realpath: async (absPath) => {
        if (absPath === goneFile || absPath === goneDir) {
          const err: NodeJS.ErrnoException = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        }
        return absPath;
      },
      readHead: async () => {
        throw new Error('目标不存在时不应再尝试读盘');
      },
    };
    const fsApi = createRemoteFs({ roots: () => [{ name: 'w', path: ROOT }], io });
    expect(await fsApi.read(0, 'gone.md')).toEqual({ ok: false, reason: 'not_found' });
    expect(await fsApi.list(0, 'gone-dir')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('根解析失败仍不放行（缺失分类不得放松安全面）', async () => {
    const io: RemoteFsIo = {
      readdir: async () => [],
      realpath: async () => {
        const err: NodeJS.ErrnoException = new Error('EACCES');
        err.code = 'EACCES';
        throw err;
      },
      readHead: async () => {
        throw new Error('不应读盘');
      },
    };
    const fsApi = createRemoteFs({ roots: () => [{ name: 'w', path: ROOT }], io });
    expect(await fsApi.read(0, 'a.md')).toEqual({ ok: false, reason: 'bad_path' });
    expect(await fsApi.list(0, '')).toEqual({ ok: false, reason: 'bad_path' });
  });
});

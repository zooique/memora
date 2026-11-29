/**
 * 远程图片附件读取单测 —— ref 封闭取值域 / mime 支持集 / 存在 / 超限 / IO 异常映射
 *
 * 判据来源：`remoteAttachment.ts` 文件头（台账 `BLOB-CHANNEL-CONTRACT-1` 的 ①②④）。
 * 本测试**不碰真实磁盘**：IO 由内存假实现注入，确保每条判据可单独变异红。
 */
import { describe, expect, it } from 'vitest';
import { resolveAttachmentFilePath } from '../../projectDataDir.js';
import {
  isValidAttachmentRef,
  readAttachmentBytes,
  type RemoteAttachmentIo,
} from '../remoteAttachment.js';

/** 假工作区根（实际路径只需内部一致） */
const WORKSPACE = 'fixture-workspace';
/** 合法 sha256（小写 64 位十六进制） */
const SHA = 'a'.repeat(64);
/** 第二个合法 sha256 */
const SHA_B = 'b'.repeat(64);

/**
 * 构造内存 IO。
 *
 * @param files 绝对路径 → 字节
 * @param sizeOverride 覆盖 `stat.size`（造「声明很大但没真读」的超限场景）
 */
function makeIo(
  files: Record<string, Buffer>,
  sizeOverride?: { absPath: string; size: number },
): RemoteAttachmentIo & { readCalls: string[] } {
  const readCalls: string[] = [];
  return {
    readCalls,
    stat: async (absPath) => {
      const bytes = files[absPath];
      if (!bytes) {
        const err: NodeJS.ErrnoException = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      const size = sizeOverride?.absPath === absPath ? sizeOverride.size : bytes.length;
      return { isFile: true, size };
    },
    readFile: async (absPath) => {
      readCalls.push(absPath);
      const bytes = files[absPath];
      if (!bytes) {
        const err: NodeJS.ErrnoException = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      return bytes;
    },
  };
}

describe('remoteAttachment — isValidAttachmentRef（ref 封闭取值域）', () => {
  it('64 位十六进制通过（大小写不敏感）', () => {
    expect(isValidAttachmentRef(SHA)).toBe(true);
    expect(isValidAttachmentRef(SHA.toUpperCase())).toBe(true);
  });

  it('路径 / 上级 / 空串 / 长度不符 / 非字符串一律拒绝', () => {
    expect(isValidAttachmentRef('../secret')).toBe(false);
    expect(isValidAttachmentRef('a/b')).toBe(false);
    expect(isValidAttachmentRef('')).toBe(false);
    expect(isValidAttachmentRef('a'.repeat(63))).toBe(false);
    expect(isValidAttachmentRef(123)).toBe(false);
    expect(isValidAttachmentRef(null)).toBe(false);
  });
});

describe('remoteAttachment — readAttachmentBytes（按 sha + mime 定位）', () => {
  it('命中：按 resolveAttachmentFilePath 同源定位并读回原始字节', async () => {
    const abs = resolveAttachmentFilePath(WORKSPACE, SHA, 'image/png')!;
    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const io = makeIo({ [abs]: payload });
    const result = await readAttachmentBytes(SHA, 'image/png', { workspacePath: WORKSPACE, io });
    expect(result).toEqual({ ok: true, bytes: payload });
    // 定位点与写盘侧同一公式（不是调用方拼路径）
    expect(io.readCalls).toEqual([abs]);
  });

  it('坏 ref 不进定位公式（直接 bad_ref）', async () => {
    const io = makeIo({});
    const result = await readAttachmentBytes('../etc/passwd', 'image/png', {
      workspacePath: WORKSPACE,
      io,
    });
    expect(result).toEqual({ ok: false, reason: 'bad_ref' });
    expect(io.readCalls).toEqual([]);
  });

  it('不支持的 mime ⇒ unsupported_mime（不读盘）', async () => {
    const io = makeIo({});
    const result = await readAttachmentBytes(SHA, 'application/pdf', {
      workspacePath: WORKSPACE,
      io,
    });
    expect(result).toEqual({ ok: false, reason: 'unsupported_mime' });
    expect(io.readCalls).toEqual([]);
  });

  it('文件不存在 ⇒ not_found', async () => {
    const io = makeIo({});
    const result = await readAttachmentBytes(SHA, 'image/png', { workspacePath: WORKSPACE, io });
    expect(result).toEqual({ ok: false, reason: 'not_found' });
  });

  it('超过上限 ⇒ too_large，且**不读整文件**', async () => {
    const abs = resolveAttachmentFilePath(WORKSPACE, SHA_B, 'image/png')!;
    const io = makeIo({ [abs]: Buffer.from([1, 2, 3]) }, { absPath: abs, size: 99 * 1024 * 1024 });
    const result = await readAttachmentBytes(SHA_B, 'image/png', { workspacePath: WORKSPACE, io });
    expect(result).toEqual({ ok: false, reason: 'too_large' });
    expect(io.readCalls).toEqual([]);
  });

  it('stat 抛权限错误 ⇒ denied（fail-closed）', async () => {
    const abs = resolveAttachmentFilePath(WORKSPACE, SHA, 'image/png')!;
    const io: RemoteAttachmentIo = {
      stat: async () => {
        const err: NodeJS.ErrnoException = new Error('EACCES');
        err.code = 'EACCES';
        throw err;
      },
      readFile: async () => Buffer.alloc(0),
    };
    const result = await readAttachmentBytes(SHA, 'image/png', { workspacePath: WORKSPACE, io });
    expect(result).toEqual({ ok: false, reason: 'denied' });
    expect(abs).toContain(SHA);
  });
});

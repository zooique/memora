/**
 * 同步原子写入工具 — 先写临时文件再 rename 覆盖
 *
 * 解决的问题：直写目标路径时若进程在写入中途崩溃/断电，目标文件会停留在
 * 被截断的半成品状态。对记忆/会话文件而言这等于数据永久损坏。
 * rename 在同一文件系统内是原子操作——目标要么是旧内容，要么是完整新内容。
 *
 * 与内核 atomicWriteFile（异步）对称，用于宿主同步存储场景。
 * 临时文件与目标同目录，确保 rename 不跨设备（跨设备 rename 会抛 EXDEV）。
 *
 * **EPERM 定性（2026-12-17 · `HOST-ATOMIC-WRITE-EPERM-1`）**：间歇 EPERM 有两个成因，
 * 旧实现各踩一条——
 * 1. **固定 `.tmp` 名**（旧写成 `${filePath}.tmp`）：同目录两个 writer 并发时，
 *    后写者会截断前者正在写的临时文件、或 rename 撞上已被前者 rename 走的空位 ⇒ `ENOENT`/`EPERM`。
 *    现改为**进程号 + UUID 唯一名**并以 `wx` 排他创建（顺带堵住「预埋同名符号链接被写穿」）。
 * 2. **Windows 的 rename 覆盖语义**：目标文件正被杀毒/索引器/编辑器持有句柄时，`renameSync`
 *    覆盖会被拒（`EPERM` / `EBUSY` / `EACCES`）——这与我们的代码无关，是宿主环境的瞬时占用。
 *    现在对这三类错误码做**短退避重试**（约 60ms 内 3 次）；仍失败则原样抛出（权限真拒不该被吞）。
 * 两次失败都保证**清理自己的临时文件**，不留 `.tmp` 残骸。
 *
 * @module atomicWriteSync
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';

/** rename 覆盖时「目标被占用」的错误码（Windows 为主，POSIX 偶发） */
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** 重试退避（毫秒）：总等待 ≈ 60ms，覆盖杀毒/索引器的瞬时扫描窗口，又不至于拖慢写盘 */
const RETRY_BACKOFF_MS = [5, 15, 40];

function sleepSync(ms: number): void {
  // 同步存储路径不能引入异步等待（调用方全是同步 API），故用 Atomics.wait 阻塞
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 同步原子写入文本文件（UTF-8）
 *
 * 写入流程：
 *   1. 确保目标目录存在
 *   2. 以唯一名（pid + uuid）写同目录 `.tmp` 临时文件（`wx` 排他创建）
 *   3. `renameSync` 原子覆盖目标文件；被占用（EPERM/EBUSY/EACCES）时短退避重试
 *
 * @param filePath 目标文件绝对路径（其所在目录须已存在或可创建）
 * @param content 待写入的文本内容
 */
export function atomicWriteFileSync(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf-8', flag: 'wx' });
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? '';
        if (attempt >= RETRY_BACKOFF_MS.length || !TRANSIENT_RENAME_CODES.has(code)) throw err;
        sleepSync(RETRY_BACKOFF_MS[attempt] as number);
      }
    }
  } catch (err) {
    // 失败路径清掉自己的临时文件：残留会被 sessionFileMigration 的白名单跳过，
    // 但它们会一直留在用户目录里，且让「失败」看起来像「写了两次」
    try {
      unlinkSync(tmpPath);
    } catch {
      // 临时文件本就没写成或已被 rename 走
    }
    throw err;
  }
}

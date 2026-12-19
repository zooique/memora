/**
 * 宿主换名（rename）重试工具
 *
 * **为什么单独立模块**（`HOST-ATOMIC-WRITE-EPERM-1`）：Windows 上 `rename` 覆盖已存在目标时，
 * 若目标正被杀毒 / 索引器 / 编辑器持有句柄，会被拒并抛 `EPERM` / `EBUSY` / `EACCES`——这与本仓
 * 代码无关，是宿主环境的**瞬时占用**。原子写（`atomicWriteSync`）与压缩包导入提交（`zipImport`
 * 的 `rename(暂存 → 目标)`）都要「等一小会儿再试」，两处各写一份退避逻辑就是第二个真理源。
 *
 * 边界：**只重试三类「占用类」错误码**。权限真拒（目录只读、ACL 不允许）与路径错误
 * （`ENOENT` / `EXDEV`）一律**立刻抛出**——把它们也当瞬时会把真实错误拖成超时，掩盖根因。
 *
 * @module renameWithRetry
 */
import { renameSync } from 'node:fs';
import { rename as renamePromise } from 'node:fs/promises';

/** 占用类错误码（Windows 为主，POSIX 偶发；EBUSY 多见于目录被扫描） */
const TRANSIENT_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * 退避序列（毫秒）：总等待 ≈ 60ms，覆盖杀毒/索引器的瞬时扫描窗口，又不至于拖慢写盘
 *
 * 与内核 `src/utils/atomicWrite.ts` 的 `RENAME_RETRY_DELAYS_MS`（20/50/130/300 ≈ 0.5s）分层说明：
 * 判据「只重试占用类三码、EXDEV/ENOENT 立刻抛」两侧同义（真源说明见内核该常量注释）；
 * 退避表刻意不同——本侧含同步换名（`Atomics.wait` 阻塞），不把同步存储路径拖到半秒级。
 */
const BACKOFF_MS = [5, 15, 40];

function isTransient(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code ?? '';
  return TRANSIENT_CODES.has(code);
}

/**
 * 同步换名（供同步存储路径使用）：占用类错误短退避重试，其余错误立刻抛
 *
 * 用 `Atomics.wait` 阻塞而非异步等待——调用方全是同步 API，引入 Promise 会改变它们的形态。
 *
 * @param from 源路径
 * @param to   目标路径（已存在时按平台语义覆盖；被占用则重试）
 */
export function renameSyncWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      if (attempt >= BACKOFF_MS.length || !isTransient(err)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, BACKOFF_MS[attempt] as number);
    }
  }
}

/**
 * 异步换名（供异步存储 / 导入路径使用）：语义同 {@link renameSyncWithRetry}
 *
 * @param from 源路径
 * @param to   目标路径
 */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renamePromise(from, to);
      return;
    } catch (err) {
      if (attempt >= BACKOFF_MS.length || !isTransient(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, BACKOFF_MS[attempt] as number));
    }
  }
}

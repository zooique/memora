/**
 * 原子写文件 — 先写同目录临时文件，再 rename 覆盖目标
 *
 * 解决的问题：直写目标路径时若进程在写入中途崩溃/断电，目标文件会停留在
 * 被截断的半成品状态。对「唯一真理源」类文件而言这等于数据永久损坏。
 * rename 在同一文件系统内是原子操作——目标要么是旧内容，要么是完整新内容。
 *
 * 适用：内容为唯一真理源且损坏后不可重建的文件
 *   - 设定记忆 md（文件即真理源，记忆库只是派生索引）
 *
 * 不适用（用了反而制造 Bug）：
 *   - 锁文件：语义要求排他创建，rename 会静默覆盖他人持有的锁
 *   - 面向用户的文件写工具：rename 更换 inode，破坏硬链接、符号链接目标、
 *     以及编辑器/监视器对该 inode 的订阅
 *
 * 临时文件与目标同目录，确保 rename 不跨设备（跨设备 rename 会抛 EXDEV）。
 * 调用方需自行保证目标目录已存在。
 */
import { randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';

/**
 * rename 的可重试错误码
 *
 * Windows 上目标文件被索引器 / 杀软 / 编辑器短暂持有句柄时，rename 会瞬时抛这三个码；
 * 隔几十毫秒重试即可成功。判据只认「瞬时占用」，不含 EXDEV（跨设备是布局错误，重试无意义）
 * 与 ENOENT（目标目录被删，同样不该靠重试掩盖）。
 */
const RENAME_TRANSIENT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * 重试退避（毫秒）：累计约 0.5s，覆盖不住就认失败，交给调用方报错
 *
 * 与宿主 `hosts/memora-vscode/src/extension/host/renameWithRetry.ts` 的分层说明（**不是**同层重复）：
 * 判据「只重试占用类三码、EXDEV/ENOENT 立刻抛」两侧同义；退避表刻意不同——本侧是异步原子写
 * （设定记忆 md 等唯一真理源），可等 ~0.5s 覆盖索引器/杀软扫描窗口；宿主侧含同步换名
 * （`Atomics.wait` 阻塞写盘），退避压到 ~60ms 以免拖住同步存储路径。
 */
const RENAME_RETRY_DELAYS_MS = [20, 50, 130, 300];

function isTransientRenameError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && RENAME_TRANSIENT_CODES.has(code);
}

/** 把临时文件改名到目标路径；瞬时占用按退避重试，其余错误原样抛出 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      if (!isTransientRenameError(err) || attempt >= RENAME_RETRY_DELAYS_MS.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]));
    }
  }
}

/**
 * 原子写入文本文件（UTF-8）
 *
 * @param filePath - 目标文件绝对路径（其所在目录须已存在）
 * @param content - 待写入的文本内容
 */
export async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  // 随机名 + 排他创建：固定 `.tmp` 可能是预埋的外部链接，直接写入会截断链接目标。
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tmpPath, 'wx', 0o600);
    await handle.writeFile(content, 'utf-8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await renameWithRetry(tmpPath, filePath);
  } catch (err) {
    await handle?.close().catch(() => undefined);
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

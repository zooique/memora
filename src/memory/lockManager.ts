/**
 * 锁文件管理器 — 项目级并发保护
 *
 * 从 ProjectManager 拆分出来，专职管理项目数据目录（`memoraDir`，即宿主注入的 `dataDir`）下的 `.lock` 文件：
 *   - 获取锁（写入 PID + 时间戳 + 主机名）
 *   - 释放锁（删除锁文件）
 *   - 残留锁检测（进程存活判断 + 自动清理）
 *   - 锁文件结构校验（类型守卫，替代 `as` 类型断言）
 *
 * 设计原则：
 *   - 跨平台兼容（process.kill(pid, 0) 在 POSIX + Windows 均有效）
 *   - 不强制阻止并发（CLI-first，检测到冲突仅警告，用户决定）
 *   - 安全降级（锁文件损坏/进程已死 → 清理残留 → 重新获取）
 *
 * 锁文件策略：
 *   - 打开项目时创建 .lock 文件（含 PID + 时间戳 + 主机名）
 *   - 关闭/切换项目时删除 .lock 文件
 *   - 检测到残留锁时：先判锁主人是否为**本进程**（同 pid = 同进程多实例，不告警）
 *     → 异 pid 且存活则警告 / 已死则清理
 *
 * 与 ProjectManager 的分工：
 *   - LockManager：锁文件获取/释放 + 残留锁检测/清理
 *   - ProjectManager：项目生命周期编排（注册 + 资源加载 + 上下文构建）
 */
import { join } from 'node:path';
import { hostname } from 'node:os';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { logger } from '@/logging/logger.js';
import { toError } from '@/utils/toError.js';
import { nowIso } from '@/utils/time.js';
import { isPlainObject } from '@/utils/objects.js';

// ─── 进程内持有计数 ─────────────────────────────────────

/**
 * 锁路径 → **本进程内**持有该锁的实例数（跨实例共享，模块级即进程级）
 *
 * 为什么需要它：锁文件按传入的 `memoraDir`（项目数据目录）唯一，归属判据只看 `pid`；同一进程内多个 Agent
 * （按会话装配）pid 完全相同，`pid === process.pid` 无法区分「我这一份」与「别人的那一份」 ⇒
 * 先关闭的实例会满足判据并 unlink，把仍存活的实例的锁一起删掉（跨进程告警随后失效）。
 * 计数是唯一能区分同 pid 不同持有者的口径。
 *
 * 生命周期 = 进程：进程退出即随内存消失（锁文件留给残留锁检测清理），不落盘。
 */
const heldLockRefs = new Map<string, number>();

/**
 * 登记一次持有（acquire 写盘成功后调用）
 *
 * @param lockPath 锁文件的绝对路径（同一路径即同一把锁）
 */
function retainHeldLock(lockPath: string): void {
  heldLockRefs.set(lockPath, (heldLockRefs.get(lockPath) ?? 0) + 1);
}

/**
 * 注销一次持有并返回剩余持有数（release 调用；无论文件最终是否删除都要记账）
 *
 * @param lockPath 锁文件的绝对路径
 * @returns 剩余持有实例数（0 = 本进程已无实例持有该锁）
 */
function releaseHeldLock(lockPath: string): number {
  const remaining = Math.max(0, (heldLockRefs.get(lockPath) ?? 0) - 1);
  if (remaining === 0) {
    heldLockRefs.delete(lockPath);
  } else {
    heldLockRefs.set(lockPath, remaining);
  }
  return remaining;
}

// ─── 类型 ────────────────────────────────────────────────

/**
 * 锁文件内容
 */
interface LockInfo {
  /** 持有锁的进程 PID */
  pid: number;
  /** 获取锁的时间 */
  acquiredAt: string;
  /** 主机名 */
  hostname: string;
}

// ─── 类型守卫（对不可信磁盘 JSON 运行时校验） ─────

/**
 * 判断值是否为 LockInfo（锁文件结构）
 *
 * @param value 待校验的值
 * @returns true 表示符合 LockInfo 结构
 */
function isLockInfo(value: unknown): value is LockInfo {
  if (!isPlainObject(value)) return false;
  return (
    typeof value['pid'] === 'number' &&
    typeof value['acquiredAt'] === 'string' &&
    typeof value['hostname'] === 'string'
  );
}

// ─── 类 ──────────────────────────────────────────────────

/**
 * 锁文件管理器
 *
 * 管理项目级 .lock 文件的生命周期，防止同项目并发写入导致数据损坏。
 * 不强制阻止并发（CLI-first），检测到冲突仅警告。
 */
export class LockManager {
  /** 当前持有的锁文件路径 */
  private currentLockPath: string | null = null;

  /**
   * 获取当前锁文件路径（null 表示未持有锁）
   */
  get currentPath(): string | null {
    return this.currentLockPath;
  }

  /**
   * 获取锁文件
   *
   * 判据：**锁主人 pid ≠ 本进程 pid 且进程存活**才告警（同 pid = 同进程多实例，不是冲突，不告警）。
   * 如果锁文件存在但锁主人进程已死，清理残留锁。
   * 如果锁文件损坏（结构不合法），清理后重新获取。
   *
   * @param memoraDir - 项目 .memora/ 目录（锁文件所在目录）
   */
  async acquire(memoraDir: string): Promise<void> {
    const lockPath = join(memoraDir, '.lock');

    try {
      // 尝试读取锁文件（存在时）
      const raw = await readFile(lockPath, 'utf-8');
      // 使用类型守卫校验 JSON.parse 结果，替代 `as LockInfo` 类型断言
      const parsed: unknown = JSON.parse(raw);
      if (isLockInfo(parsed)) {
        // 合法锁文件：判据 =「锁主人 pid ≠ 本进程 pid」才告警（E1.5，2026-11-05 从 E6 提前）。
        // 同 pid = 同一进程内的多实例（多窗口 / 多 Agent 共享 SQLite + WAL），本就不是冲突；
        // ⚠️ 不得退化为「锁文件存在就告警」（那会把正常的多开误报成数据冲突）。
        const info = parsed;
        if (info.pid === process.pid) {
          logger.debug({ pid: info.pid }, '锁文件属于本进程（同进程多实例），不告警');
        } else if (this.isProcessAlive(info.pid)) {
          logger.warn(
            { pid: info.pid, acquiredAt: info.acquiredAt, hostname: info.hostname },
            '项目已被其他进程打开（锁文件存在），继续操作可能导致数据冲突',
          );
        } else {
          // 残留锁，清理
          logger.info({ pid: info.pid }, '清理残留锁文件（进程已退出）');
          await this.safeUnlink(lockPath);
        }
      } else {
        // 锁文件结构损坏（合法 JSON 但非 LockInfo），清理后 fall through 到写入新锁
        logger.warn({ path: lockPath }, '锁文件结构损坏，清理残留');
        await this.safeUnlink(lockPath);
      }
    } catch (err) {
      // 锁文件不存在或损坏，清理：记录 debug 日志便于排查（不存在属正常首次启动）
      logger.debug({ path: lockPath, err: toError(err).message }, '锁文件读取失败，清理残留');
      await this.safeUnlink(lockPath);
    }

    // 写入新锁
    const lockInfo: LockInfo = {
      pid: process.pid,
      acquiredAt: nowIso(),
      hostname: hostname(),
    };

    await mkdir(memoraDir, { recursive: true });
    await writeFile(lockPath, JSON.stringify(lockInfo, null, 2), 'utf-8');
    this.currentLockPath = lockPath;
    // 写盘成功后登记本进程持有：同进程另一个实例可能有同一路径的持有，计数即「谁还活着」
    retainHeldLock(lockPath);
  }

  /**
   * 释放锁文件（三重判据：PID 归属 + 进程内持有计数 + 文件存在性）
   *
   * 读取锁文件校验 PID 仍是本进程，**且本进程已无其他实例持有该路径**，才删除；
   * 不匹配（锁已被其他进程覆盖）则跳过删除保护他人锁。无论是否删除都重置内部状态
   * 并扣减持有计数（本实例不再持有引用）。未持有锁时为 no-op。
   *
   * 设计依据（不可逆操作的双重保险）：
   *   acquire 非阻塞（仅警告），两进程可同时持有「锁文件路径」。
   *   若 release 不校验 PID，进程 A 会 unlink 进程 B 的锁——双重保险缺失。
   *   同进程多实例（pid 相同）时 PID 判据会失效，须由 `heldLockRefs` 计数补位：
   *   仅最后一个持有者删除，先关闭的实例只退计数不删文件。
   */
  async release(): Promise<void> {
    if (!this.currentLockPath) return;
    const lockPath = this.currentLockPath;
    // 无论后续校验结果如何，本进程不再持有该路径引用（先重置避免异常时残留）
    this.currentLockPath = null;
    // 先扣减进程内持有计数：pid 匹配只证明「属于本进程」，不证明「本进程已无人持有」
    // （同进程多 Agent 共享同一项目锁）⇒ 是否 unlink 必须由计数决定，不由 pid 决定。
    const remaining = releaseHeldLock(lockPath);
    try {
      const raw = await readFile(lockPath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (isLockInfo(parsed) && parsed.pid === process.pid) {
        if (remaining > 0) {
          // 还有同进程实例持有：锁文件必须保留（否则异进程窗口失去「项目已被打开」告警）
          logger.debug(
            { path: lockPath, remaining },
            '同进程仍有实例持有项目锁，跳过 unlink（保留锁文件）',
          );
          return;
        }
        // 本进程最后一个持有者——安全删除
        await this.safeUnlink(lockPath);
      } else {
        // PID 不匹配或锁文件结构改变——锁已被其他进程覆盖，不删除他人锁
        logger.warn(
          {
            path: lockPath,
            expectedPid: process.pid,
            actualPid: parsed && typeof parsed === 'object' && 'pid' in parsed ? parsed.pid : null,
          },
          '锁文件已被其他进程覆盖，release 跳过删除（保护他人锁）',
        );
      }
    } catch (err) {
      // 锁文件不存在或损坏——视为已释放，仅 debug 记录
      logger.debug(
        { path: lockPath, err: toError(err).message },
        'release 读取锁文件失败，视为已释放',
      );
    }
  }

  /**
   * 安全删除文件（忽略不存在的错误）
   *
   * @param filePath - 待删除文件路径
   */
  private async safeUnlink(filePath: string): Promise<void> {
    try {
      await unlink(filePath);
    } catch (err) {
      logger.debug({ path: filePath, err: toError(err).message }, 'safeUnlink 忽略删除失败');
    }
  }

  /**
   * 检查进程是否存活
   *
   * 跨平台统一使用 process.kill(pid, 0) 探测进程存活
   * （Windows 上 process.kill(pid, 0) 同样有效）
   *
   * @param pid - 待检查的进程 ID
   * @returns true 表示进程存活
   */
  private isProcessAlive(pid: number): boolean {
    try {
      // 发送信号 0 检查进程是否存在（POSIX 兼容）
      // Windows 上 process.kill(pid, 0) 也会抛出错误如果进程不存在
      process.kill(pid, 0);
      return true;
    } catch {
      logger.debug({ pid }, '进程不存在');
      return false;
    }
  }
}

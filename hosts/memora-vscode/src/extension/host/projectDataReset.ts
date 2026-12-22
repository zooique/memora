/**
 * 项目运行时数据清理 —— 三按钮方案（用户级配置 / 项目会话与记忆 / 全清）的数据层
 *
 * ## 范围真源（SSOT）
 * 「什么算运行时数据」本文件**不枚举**：直接复用 `projectDataMigration.listRuntimeEntries`
 * （迁移搬哪些条目，清理就清哪些，内核新增一类落盘只改那一处）。
 * 本模块只回答三件事：删哪些目录里的这批条目、什么顺序、失败怎么如实交代。
 *
 * ## 为什么必须连带旧布局目录
 * ADR-051 的迁移只在旧目录**仍有运行时条目**时触发。若只清 `projects/<键>/`，而旧目录
 * （普通项目 `<工作区>/.memora`；无工作区窗口 `<用户数据根>/.memora`）里还留着副本，
 * 下次 activate 会原样迁回来 —— 用户清了又回魂。故按项目清理时，旧目录里的**同一批**
 * 条目同步清掉（只动白名单内条目；`config.json` / `skills/` / `role-packs/` 一字节不碰）。
 *
 * ## 句柄（不带伤前置）
 * `memories.db` 是 better-sqlite3 打开的库，且当前是 WAL 模式（旁边的 `-wal` / `-shm`
 * 就是证据）；Windows 上删打开中的文件必 `EPERM`/`EBUSY`。故 `releaseHandles` 必须排在
 * 任何 `rm` 之前，且它失败时**一个字节都不删**（异常直接抛给调用方，窗口不得 reload）。
 *
 * ## 失败语义
 * 删除不可回滚：任一步失败即抛出，已完成的项目与条目随错误信息带出（调用方据此如实提示），
 * 不假装成功、不静默跳过半删结果。重复执行幂等（`rm force` 对已删条目静默）。
 */
import { existsSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, parse, resolve } from 'node:path';
import {
  canonicalProjectPath,
  resolveLegacyRuntimeDataDir,
  resolveMemoraHome,
  resolveProjectsDir,
} from './projectDataDir.js';
import { listRuntimeEntries, readProjectMeta } from './projectDataMigration.js';

/** 清理上下文（依赖注入，便于单测不碰真实用户目录） */
export interface ProjectDataResetScope {
  /** 用户数据根（缺省 `resolveMemoraHome()`；测试用 `$MEMORA_HOME` 或显式注入） */
  homeDir?: string;
  /**
   * 删除前释放句柄（关库 / 释放项目锁）。
   *
   * 缺省不动——调用方（宿主命令层）必须传：不传就等于赌「没有打开的库」，
   * 在真机上会稳定失败在 memories.db 上。抛错即中止，零删除。
   */
  releaseHandles?: () => Promise<void>;
}

/** 单个项目的清理明细 */
export interface ProjectResetEntry {
  /** 项目键（`projects/` 下的目录名） */
  key: string;
  /** 项目运行时数据目录 */
  dataDir: string;
  /** 本次从数据目录删掉的条目名 */
  removed: string[];
  /** 旧布局目录（meta.json 可反推时才有） */
  legacyDir?: string;
  /** 本次从旧布局目录删掉的条目名（防「清了又回魂」） */
  legacyRemoved: string[];
}

/** 按项目清理的结果（明细供日志与确认提示） */
export interface ProjectResetReport {
  /** 实际使用的用户数据根 */
  homeDir: string;
  /** 逐项目明细（按目录枚举顺序） */
  projects: ProjectResetEntry[];
  /** 本次删除的条目总数（数据目录 + 旧目录） */
  totalRemoved: number;
}

/** 全清结果 */
export interface HomeResetReport {
  /** 被删的用户数据根 */
  homeDir: string;
  /** 删除前是否确实存在（不存在 = 已经是干净状态，不算失败） */
  removed: boolean;
}

/**
 * 拒绝明显危险的「根」—— `rm -rf` 的防手滑闸。
 *
 * `$MEMORA_HOME` 可被外部环境变量重定向；一旦被设成盘符根 / 用户主目录 / 进程工作目录，
 * 全清就等于删系统或删用户目录。这类值一律拒绝执行（抛错，不做任何删除）。
 */
function assertSafeHome(home: string): void {
  const abs = resolve(home);
  if (parse(abs).root === abs) throw new Error(`Refusing to reset filesystem root: ${abs}`);
  if (abs === resolve(homedir())) throw new Error(`Refusing to reset user home directory: ${abs}`);
  if (abs === resolve(process.cwd()))
    throw new Error(`Refusing to reset working directory: ${abs}`);
  if (basename(abs).length === 0) throw new Error(`Refusing to reset drive root: ${abs}`);
}

/**
 * 「打开中会 EBUSY」的条目：`memories.db` 及其 WAL 侧文件。
 *
 * 真机实测（2026-12-22，Windows）：`listRuntimeEntries` 走 `readdirSync`，枚举顺序等于
 * NTFS 名字序 ⇒ `attachments` 排在 `memories.db` 之前。句柄没关干净时，本轮先把附件删掉、
 * 再在库上 EBUSY 中止 —— 用户看到的是「失败了，但附件已经没了」的半删现场。
 * 故删之前把这些条目重排到最前：库删得掉，后面才可能删掉；库删不掉，其它条目一个不少。
 */
const OPEN_HANDLE_ENTRIES: ReadonlySet<string> = new Set([
  'memories.db',
  'memories.db-wal',
  'memories.db-shm',
  'memories.db-journal',
]);

/**
 * 把打开中的库条目排到最前（其余保持原枚举顺序，稳定排序）
 *
 * 排序是「失败零删除」的可见判据：EBUSY 只会发生在这一组条目上，让它先撞，
 * 才不会留下「删了一半」的现场。
 */
export function orderRuntimeEntries(entries: readonly string[]): string[] {
  const locked = entries.filter((name) => OPEN_HANDLE_ENTRIES.has(name));
  const rest = entries.filter((name) => !OPEN_HANDLE_ENTRIES.has(name));
  return [...locked, ...rest];
}

/** 删一批条目（白名单内、确实存在的），返回实际删掉的条目名 */
async function removeListedEntries(dir: string, entries: readonly string[]): Promise<string[]> {
  const removed: string[] = [];
  for (const entry of orderRuntimeEntries(entries)) {
    await rm(join(dir, entry), { recursive: true, force: true });
    removed.push(entry);
  }
  return removed;
}

/**
 * 清理**全部项目**的运行时数据（会话 / 轮次 / 记忆库 / 附件 / 输出 / 投影 / 台账 / 技能版本锚点）。
 *
 * 顺序不可换：`releaseHandles` → 逐项目删条目 → 连带清旧布局目录的同一批条目。
 * `meta.json` 不在运行时白名单内，故被保留（目录身份与迁移记录是结构锚点，删了下次要重建）。
 *
 * @param scope 清理上下文
 * @returns 逐项目明细与删除总数
 */
export async function resetProjectRuntimeData(
  scope: ProjectDataResetScope = {},
): Promise<ProjectResetReport> {
  const home = resolve(scope.homeDir ?? resolveMemoraHome());
  assertSafeHome(home);

  // ① 先释放句柄：失败即抛，零删除（此后的 rm 才可能碰打开中的库）
  if (scope.releaseHandles) await scope.releaseHandles();

  const projectsDir = resolveProjectsDir(scope.homeDir);
  const report: ProjectResetReport = { homeDir: home, projects: [], totalRemoved: 0 };
  if (!existsSync(projectsDir)) return report;

  let keys: string[];
  try {
    keys = readdirSync(projectsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return report;
  }

  const done: string[] = [];
  for (const key of keys) {
    const dataDir = join(projectsDir, key);
    try {
      // ② 数据目录：白名单条目逐个删
      const removed = await removeListedEntries(dataDir, listRuntimeEntries(dataDir));

      // ③ 旧布局目录：由 meta.json 反推同一项目的旧位置，删同一批条目（防清了又回魂）
      let legacyDir: string | undefined;
      let legacyRemoved: string[] = [];
      const meta = readProjectMeta(dataDir);
      if (typeof meta?.projectPath === 'string' && meta.projectPath.length > 0) {
        const candidate = resolveLegacyRuntimeDataDir(meta.projectPath);
        // 旧位置与数据目录同一处（理论不可达）时跳过，避免同一目录删两遍
        if (canonicalProjectPath(candidate) !== canonicalProjectPath(dataDir)) {
          legacyDir = candidate;
          legacyRemoved = await removeListedEntries(candidate, listRuntimeEntries(candidate));
        }
      }

      report.projects.push({ key, dataDir, removed, legacyDir, legacyRemoved });
      report.totalRemoved += removed.length + legacyRemoved.length;
      done.push(key);
    } catch (err) {
      // 删除不可回滚：已完成的项目如实带出，不假装整体成功
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Reset failed at project "${key}" after ${done.length} completed project(s) ` +
          `[${done.join(', ') || 'none'}]: ${detail}`,
      );
    }
  }
  return report;
}

/**
 * **全清**：删掉整个用户数据根（`~/.memora` 或其 `$MEMORA_HOME` 重定向目标）。
 *
 * 为什么这个按钮用「根目录」而不是「前两个按钮的编排」：枚举永远会漏——本机真实存在的
 * `~/.memora/.memora`（旧版无工作区残留）与 `no-workspace/` 都不在任何按类别的清单里，
 * 根目录删除天然覆盖；今后新增一类用户级落盘也自动包含。
 *
 * 但**根删除 ≠ 全清**：VS Code 侧的 globalState / SecretStorage / 用户设置 /
 * globalStorage（skills、role-packs）都不在根里，调用方必须同时跑 `resetUserData`。
 *
 * @param scope 清理上下文
 * @returns 是否确实删了东西
 */
export async function resetMemoraHome(scope: ProjectDataResetScope = {}): Promise<HomeResetReport> {
  const home = resolve(scope.homeDir ?? resolveMemoraHome());
  assertSafeHome(home);
  if (scope.releaseHandles) await scope.releaseHandles();
  const existed = existsSync(home);
  await rm(home, { recursive: true, force: true });
  return { homeDir: home, removed: existed };
}

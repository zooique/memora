/**
 * 项目运行时数据的一次性迁移：旧布局 → `<用户目录>/projects/<项目键>/`（新）
 * - 普通项目：旧 `<project>/.memora`（与配置混放）；
 * - 无工作区窗口：旧 `<用户数据根>/.memora`（旧版 `homedir()` 兜底再拼一次 `.memora` 的
 *   产物，默认 `~/.memora/.memora`；来源目录由 `resolveLegacyRuntimeDataDir` 单点给出）。
 *
 * ## 为什么需要
 * 旧版把会话 / 轮次 / 记忆库 / 附件 / 输出全部写在工作区内的 `.memora/` 里，
 * 只靠仓库自己 `.gitignore` 挡——用户项目一次 `git add -A` 就会把隐私数据提交上去。
 * 2026-12-20 起运行时数据改落用户目录（见 projectDataDir.ts 文件头与 ADR-051），
 * 存量数据必须搬过去且不能静默丢。
 *
 * ## 迁什么 / 不迁什么（白名单，不碰未知文件）
 * - 迁：`memories.db*`、`memories.json*`、`sessions/`、`sessions.json*`、`rounds/`、
 *   `attachments/`、`outputs/`、`work-projections.json`、`dispatch-ledger.jsonl`、
 *   `schema-version.json`；
 * - 不迁（留在项目 `.memora`，属项目级配置/资产）：`config.json`、`skills/`、
 *   `role-packs/`、任何未知条目；`.lock` 不迁（旧进程残留的锁，新锁随新数据目录重建）。
 *
 * ## 不带伤约束（失败时宁可挡住，不制造假空库）
 * 1. **先拷贝到 staging → 再整体改名进目标 → 写元数据 → 最后删旧目录条目**：
 *    任一步失败抛错，旧目录原样保留；绝不在旧数据还在时让新目录先出现一个空库
 *    （那会让「搬到一半失败」看起来像「记忆全没了」，且新写入会遮蔽旧数据）。
 * 2. **幂等**：新目录已有任何运行时条目 ⇒ 不覆盖、不合并（只记 warn 跳过）；
 *    旧条目已迁完但删除残留（meta.migratedFrom 指向本项目）⇒ 只补删残留。
 * 3. **跨盘**（工作区在 F:、用户目录在 C:）：不用跨盘 rename，先 `cpSync` 到目标盘 staging。
 * 4. 首次调用即写入 `meta.json`（项目键身份在创建时确定：`projectPath` = 规范路径）。
 *
 * 调用点：`extension.ts` 激活期（任何存储 load 之前）与 `assemble.ts`（演示区等独立装配）。
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  canonicalProjectPath,
  projectKey,
  resolveLegacyRuntimeDataDir,
  resolveProjectDataDir,
} from './projectDataDir.js';

/** 元数据文件名（位于项目数据目录根）：项目身份 + 迁移记录 */
export const PROJECT_META_FILENAME = 'meta.json';

/** 随项目迁移的运行时条目（精确名） */
const RUNTIME_EXACT_ENTRIES = [
  'memories.db',
  'memories.db-wal',
  'memories.db-shm',
  'memories.db-journal',
  'memories.json',
  'sessions',
  'sessions.json',
  'rounds',
  'attachments',
  'outputs',
  'work-projections.json',
  'dispatch-ledger.jsonl',
  'schema-version.json',
] as const;

/** 随项目迁移的运行时条目（前缀匹配：`memories.json.migrated-*` 等留档副本） */
const RUNTIME_PREFIX_ENTRIES = ['memories.json.migrated-', 'sessions.json.migrated'] as const;

/** 迁移结果（供日志与测试断言） */
export interface EnsureProjectDataDirResult {
  /** 本项目运行时数据目录（用户目录下） */
  dataDir: string;
  /** 本次是否发生了旧→新迁移 */
  migrated: boolean;
  /** 本次迁移/补删的条目名 */
  entries: string[];
  /** 跳过迁移的原因（仅发生在「旧目录有数据但目标已有数据」） */
  skipped?: 'target-has-data';
}

/** 窄日志口（不绑 vscode / 内核 ILogger，调用方自行适配） */
export interface ProjectDataMigrationLogger {
  info(msg: string): void;
  warn(msg: string): void;
}

/** 元数据形状（只读容忍未知字段；解析失败当不存在） */
export interface ProjectMeta {
  schemaVersion: 1;
  projectKey: string;
  projectPath: string;
  createdAt: string;
  migratedFrom?: string;
  migratedAt?: string;
  migratedEntries?: string[];
}

/**
 * 列出某目录下存在的运行时条目（按白名单过滤）
 *
 * **也是「什么算运行时数据」的唯一真源**：迁移搬哪些、清理删哪些都从这一处派生
 * （`projectDataReset.ts` 的按项目清理直接复用本函数）——另写一份枚举即第二真源，
 * 内核新增一类运行时落盘时两处会各错一半。
 */
export function listRuntimeEntries(dir: string): string[] {
  if (!existsSync(dir)) return [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter(
    (name) =>
      (RUNTIME_EXACT_ENTRIES as readonly string[]).includes(name) ||
      RUNTIME_PREFIX_ENTRIES.some((prefix) => name.startsWith(prefix)),
  );
}

/**
 * 读 meta.json；不存在/损坏返回 null（不因元数据坏了阻断数据访问）
 *
 * 对外导出：清理面要靠 `meta.projectPath` 反推「同一项目的旧布局目录」
 * （`resolveLegacyRuntimeDataDir` 需要项目路径，而按目录枚举时只剩项目键）。
 */
export function readProjectMeta(dataDir: string): ProjectMeta | null {
  const file = join(dataDir, PROJECT_META_FILENAME);
  if (!existsSync(file)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const obj = parsed as Partial<ProjectMeta>;
    if (typeof obj.projectPath !== 'string' || typeof obj.projectKey !== 'string') return null;
    return obj as ProjectMeta;
  } catch {
    return null;
  }
}

function writeMeta(dataDir: string, meta: ProjectMeta): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, PROJECT_META_FILENAME), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
}

/** 删除旧目录里的指定条目（只删白名单内、且确实存在的） */
function removeEntries(dir: string, entries: string[]): void {
  for (const entry of entries) {
    rmSync(join(dir, entry), { recursive: true, force: true });
  }
}

/**
 * 确保项目运行时数据目录就绪：必要时把旧运行时数据（普通项目 `<project>/.memora`；
 * 无工作区窗口 `<用户数据根>/.memora`，见 `resolveLegacyRuntimeDataDir`）的运行时条目迁到用户目录。
 *
 * 幂等、可重入（每轮激活/每次装配调用）。IO 失败直接抛出——调用方必须让本轮
 * 初始化失败而不是带着空的新库继续跑。
 */
export function ensureProjectDataDir(
  projectPath: string,
  logger?: ProjectDataMigrationLogger,
): EnsureProjectDataDirResult {
  const legacyDir = resolveLegacyRuntimeDataDir(projectPath);
  const dataDir = resolveProjectDataDir(projectPath);
  const canonical = canonicalProjectPath(projectPath);
  const key = projectKey(projectPath);

  let meta = readProjectMeta(dataDir);
  let migrated = false;
  let entries: string[] = [];
  let skipped: EnsureProjectDataDirResult['skipped'];

  const legacyEntries = listRuntimeEntries(legacyDir);
  if (legacyEntries.length > 0) {
    const targetEntries = listRuntimeEntries(dataDir);
    if (targetEntries.length === 0) {
      // ── 主路径：拷贝到目标盘 staging → 改名进目标 → 写 meta → 删旧条目 ──
      //    改名逐条进行，中途失败（如 Windows 上旧进程仍占着 memories.db 致 rename EBUSY）
      //    必须把已搬进目标的条目回滚掉：否则目标半满、下次被当作「目标已有数据」跳过，
      //    新库缺表会被当成空库（旧数据虽在旧目录却不再被读）——不带伤约束第 1 条
      const staging = join(dataDir, `.migrating-${process.pid}`);
      const moved: string[] = [];
      try {
        rmSync(staging, { recursive: true, force: true });
        mkdirSync(staging, { recursive: true });
        for (const entry of legacyEntries) {
          cpSync(join(legacyDir, entry), join(staging, entry), { recursive: true });
        }
        mkdirSync(dataDir, { recursive: true });
        for (const entry of legacyEntries) {
          renameSync(join(staging, entry), join(dataDir, entry));
          moved.push(entry);
        }
        rmSync(staging, { recursive: true, force: true });
      } catch (err) {
        // 旧目录里的原件到此刻一字节未删 → 直接清掉目标侧已搬入的副本即可回到「旧有、新空」
        for (const entry of moved) {
          rmSync(join(dataDir, entry), { recursive: true, force: true });
        }
        rmSync(staging, { recursive: true, force: true });
        throw err;
      }
      const now = new Date().toISOString();
      meta = {
        schemaVersion: 1,
        projectKey: key,
        projectPath: canonical,
        createdAt: meta?.createdAt ?? now,
        migratedFrom: legacyDir,
        migratedAt: now,
        migratedEntries: legacyEntries,
      };
      writeMeta(dataDir, meta);
      removeEntries(legacyDir, legacyEntries);
      migrated = true;
      entries = legacyEntries;
      logger?.info(
        `[Memora] 项目运行时数据已迁至用户目录: ${dataDir}（${legacyEntries.join(', ')}）`,
      );
    } else if (
      meta?.migratedFrom &&
      canonicalProjectPath(meta.migratedFrom) === canonicalProjectPath(legacyDir)
    ) {
      // ── 上次迁移写完 meta 但删旧条目中断 → 目标已齐，只补删旧残留 ──
      removeEntries(legacyDir, legacyEntries);
      entries = legacyEntries;
      logger?.info(`[Memora] 已清理旧数据目录残留条目: ${legacyEntries.join(', ')}`);
    } else {
      // 新旧两处都有数据：不覆盖、不合并，保留原样并显式告警（需人工判断，不静默选边）
      skipped = 'target-has-data';
      logger?.warn(
        `[Memora] 新旧两处都有项目数据：旧 ${legacyDir}（${legacyEntries.join(', ')}）未迁移，` +
          `继续使用新目录 ${dataDir}。如需救回旧数据请手动核对后移入。`,
      );
    }
  }

  // 元数据（身份在创建时确定）：目标目录里还没有就写一份
  if (!meta && existsSync(dataDir)) {
    meta = readProjectMeta(dataDir);
  }
  if (!meta) {
    const now = new Date().toISOString();
    writeMeta(dataDir, {
      schemaVersion: 1,
      projectKey: key,
      projectPath: canonical,
      createdAt: now,
    });
  } else if (meta.projectPath !== canonical) {
    logger?.warn(
      `[Memora] 项目数据目录元数据与当前项目路径不一致（键碰撞或项目被移动）：` +
        `meta=${meta.projectPath} 当前=${canonical} key=${key}`,
    );
  }

  return { dataDir, migrated, entries, skipped };
}

/** 只读探测：某项目是否还留有未迁移的旧运行时数据（诊断/测试用） */
export function hasLegacyRuntimeData(projectPath: string): boolean {
  const legacyDir = resolveLegacyRuntimeDataDir(projectPath);
  try {
    if (!existsSync(legacyDir) || !statSync(legacyDir).isDirectory()) return false;
  } catch {
    return false;
  }
  return listRuntimeEntries(legacyDir).length > 0;
}

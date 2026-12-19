/**
 * 宿主记忆存储接线 —— 按「迁移状态 × 环境能力」分档选择落盘实现（vscode 宿主唯一装配点）
 *
 * ## 分档判据（禁判据散点）
 * - **环境能力**：唯一来源 = 内核工厂 `createNodeSqliteStorage` 的调用结果
 *   （成功 → 可用；抛 `errorCode === ToolErrorCode.NOT_AVAILABLE` → 不可用）。
 *   **禁止**宿主自行解析 `process.versions.node` 推断——版本号可能与真实加载结果不一致
 *   （纪律见内核 `nodeSqliteStorage.ts` 文件头「可用性判据唯一来源」）。
 * - **迁移状态**：唯一来源 = 库文件 `<工作区>/.memora/memories.db` 是否存在。
 *
 * | 环境能力 | 有无 .db | 处置 |
 * | --- | --- | --- |
 * | 可用 | 无 | 一次性迁移旧 JSON（若有）→ 用 SQLite 读写 |
 * | 可用 | 有 | 直接用 SQLite 读写（迁移幂等，无旧档零动作） |
 * | 不可用（老 Node） | 无 | 降级旧 JSON 读写（现状不变：老环境扩展不挂、JSON 照常） |
 * | 不可用（老 Node） | 有 | **响亮失败**（见下「禁数据分叉」） |
 *
 * ## 禁数据分叉（SSOT）
 * 一旦 `.db` 存在，它即记忆的**唯一真源**；**绝不允许**在它旁边旁路写 JSON
 * （= 两个活跃写端 = 真源分叉）。故「环境不可用 + 已迁移」**不降级为 JSON**，
 * 直接抛错求用户升级环境——而非静默返回空库（那是「谎称没有记忆」）或回落 JSON 写（那是分叉）。
 * 注：vscode 是写宿主，需注入 `IMemoryStorage` 全方法（含写）⇒ 结构只读存储无法注入；
 * 该缺口由「响亮失败」兜底，不是遗漏。
 *
 * ## 一次性迁移（幂等）
 * 读旧 `memories.json` → 逐条经内核 `parseMemory` 白名单校验（单条坏数据跳过 + 告警）→
 * upsert 进 SQLite → 原 JSON **改名保留**（`memories.json.migrated-<date>`，**不删除**，留人工兜底）。
 * 幂等：旧档改名后下次无档可迁（零动作）；中途失败可重跑（upsert 整对象覆盖，重跑收敛）。
 * 退役设定来源（persona/rule/skill）存量行随迁移一并软删（复用 `WorkspaceStorage` 的既有出口）。
 *
 * ## 路径语义（内核边界）
 * `.memora/` 目录名与库文件名**只在宿主侧**（内核工厂收全长 `dbPath`，不拼目录、不定义文件名）。
 *
 * @nls-injected 错误文案经**注入翻译器** `t()` 出（本模块零 vscode 依赖，宿主入口注入
 * `vscode.l10n.t`），由 NLS 守卫按此标记采集键面。
 */
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import {
  createNodeSqliteStorage,
  MemoraError,
  ToolErrorCode,
  type ILogger,
  type IMemoryStorage,
} from '@zooique/memora';
import { resolveProjectDataDir } from './projectDataDir.js';
// 翻译器契约（本模块零 vscode 依赖，宿主入口注入实现；缺省 = 英文源键 + 实参插值）
import { identityTranslate, type Translate } from '../../shared/l10nTranslate.js';
import { WorkspaceStorage } from './workspaceStorage.js';
import { isStorageCompatible } from './storageSchema.js';

/** SQLite 库文件名（宿主侧定义；内核不感知，见文件头「路径语义」） */
const MEMORY_DB_FILENAME = 'memories.db';

/**
 * 解析工作区记忆库绝对路径 —— **库文件路径的唯一计算点**
 * （目录部分经 `resolveProjectDataDir` 单点推导，见其文件头「守护」）。
 *
 * `hosts/memora-mcp` 用同一布局只读打开该文件（`readOnlyFileStore.ts` 自己 join 同两个常量）。
 * 两侧一致性由 `src/__tests__/crossHostLayout.test.ts` 守护：它加载 mcp 的构建产物，
 * 断言两侧对同一工作区算出**同一个绝对路径**。改这里的文件名（或两侧任一改目录名）必须同步，否则契约测试红。
 */
export function resolveHostMemoryDbPath(projectPath: string): string {
  return join(resolveProjectDataDir(projectPath), MEMORY_DB_FILENAME);
}

/** 一次性迁移结果（内部结构，供日志上报用） */
interface MigrationResult {
  /** 是否真的发生迁移（旧档存在且已处理） */
  migrated: boolean;
  /** 迁入 SQLite 的条目数（含软删除；被跳过的坏数据不计入） */
  count: number;
  /** 旧档改名后的保存路径（未迁移时 undefined） */
  legacySnapshotPath?: string;
}

/**
 * 可注入依赖（测试替换「sqlite 能力探针」；生产用缺省 = 内核工厂）。
 * 注入点是**测试替身**，不是产品扩展位——生产只有一种取法。
 */
export interface MemoryStorageDeps {
  /** 打开 SQLite 存储；抛 `NOT_AVAILABLE` 即「环境不支持」 */
  openSqlite: (dbPath: string) => IMemoryStorage;
}

/**
 * 装配宿主记忆存储 —— 按文件头分档表选实现。
 *
 * @param projectPath 工作区根（`.memora/` 由此推导）
 * @param logger 可选：宿主日志（迁移摘要经此上报；缺省静默）
 * @param deps 可选：sqlite 探针注入（仅测试用）
 * @param t 可选：文案翻译器（本模块零 vscode 依赖 ⇒ 不能直接用 `vscode.l10n.t`，
 *   由宿主入口注入；缺省恒等 = 错误文案是英文源键，单测断言不依赖语言包）
 * @returns 记忆存储实例（SQLite 或降级 JSON）
 */
export function createHostMemoryStorage(
  projectPath: string,
  logger?: ILogger,
  deps: MemoryStorageDeps = { openSqlite: createNodeSqliteStorage },
  t: Translate = identityTranslate,
): IMemoryStorage {
  // 版本锚点比本版新 ⇒ 记忆库整体拒读拒写（不改动任何文件）：返回受同一道闸约束的 JSON 壳
  // （WorkspaceStorage 的 load/save 各自判闸，空库且落盘被跳过），不建目录、不打开 memories.db。
  if (!isStorageCompatible(projectPath)) {
    logger?.error(
      `[Memora] 数据目录版本高于本版，拒绝打开记忆库（不改动任何文件）: ${projectPath}`,
    );
    const refused = new WorkspaceStorage(projectPath);
    refused.load();
    return refused;
  }
  const dbPath = resolveHostMemoryDbPath(projectPath);

  let sqlite: IMemoryStorage;
  try {
    // 建库需要父目录已存在（内核工厂不建目录）——数据目录通常已由会话/轮次存储建立
    mkdirSync(resolveProjectDataDir(projectPath), { recursive: true });
    sqlite = deps.openSqlite(dbPath);
  } catch (err) {
    // 非「环境不支持」（真故障）：原样抛出——不伪装成降级（防「因错误的原因通过」）
    if (!isSqliteUnavailable(err)) throw err;
    // 已迁移但环境不支持：响亮失败（禁数据分叉 + 不静默丢记忆）
    if (existsSync(dbPath)) throw memoryDbUnavailableError(dbPath, t);
    // 未迁移：JSON 读写不变（现状）——老环境扩展不挂、JSON 照常
    const legacy = new WorkspaceStorage(projectPath);
    legacy.load();
    legacy.migrateRetiredSettingSources();
    return legacy;
  }

  // SQLite 可用：执行一次性迁移（幂等；无旧档零动作）。
  // 旧档整体损坏时保留原文件并跳过迁移，不能让插件装配失败，也不能伪装成空迁移成功。
  let result: MigrationResult;
  try {
    result = migrateLegacyJsonToSqlite(projectPath, sqlite);
  } catch (err) {
    logger?.error(
      `[Memora] 旧 memories.json 未迁移，原档已保留：${err instanceof Error ? err.message : String(err)}`,
    );
    return sqlite;
  }
  if (result.migrated) {
    logger?.info(
      `Memora memory store migrated to SQLite: ${result.count} rows → ${MEMORY_DB_FILENAME}` +
        ` (legacy snapshot kept at ${result.legacySnapshotPath})`,
    );
  }
  return sqlite;
}

/**
 * 把工作区旧 `memories.json` 一次性迁入已打开的 SQLite 存储。
 *
 * 幂等：无旧档（或已改名）→ 零动作。容错：单条坏数据由 `WorkspaceStorage.load()`
 * 的 `parseMemory` 白名单逐条校验跳过（不因一条脏数据清空整库），此处不再重复校验。
 *
 * @param projectPath 工作区根（定位旧档）
 * @param sqlite 目标 SQLite 存储（读写模式）
 * @returns 迁移结果（是否迁移 + 条数 + 旧档保存路径）
 */
function migrateLegacyJsonToSqlite(projectPath: string, sqlite: IMemoryStorage): MigrationResult {
  // 复用 `WorkspaceStorage` 作「JSON 装载器」：load() 完成 parseMemory 清洗，
  // migrateRetiredSettingSources() 完成退役设定来源软删（两者皆既有出口，零复制）
  const legacy = new WorkspaceStorage(projectPath);
  if (!existsSync(legacy.path)) return { migrated: false, count: 0 };

  if (!legacy.load()) {
    // 整体损坏 / 结构非法时不能把「空集合」当迁移成功：保留原档，中止改名，
    // 让用户修复或恢复后重试；SQLite 库维持现状，避免伪造一次空迁移。
    throw new Error(`旧记忆文件无法完整读取，已中止迁移并保留原档：${legacy.path}`);
  }
  legacy.migrateRetiredSettingSources();
  const rows = legacy.all();
  // 逐条 upsert：整对象覆盖、重跑收敛（不需显式事务；中途失败留旧档，下次重跑补齐）
  for (const memory of rows) sqlite.upsert(memory);

  // 旧档改名保留（不删除）：memories.json → memories.json.migrated-<date>
  const snapshotPath = `${legacy.path}.migrated-${dateStamp()}`;
  renameSync(legacy.path, snapshotPath);
  return { migrated: true, count: rows.length, legacySnapshotPath: snapshotPath };
}

/** 判定「环境不支持 SQLite」：专属错误码的唯一判据（用导出常量，非字符串字面量） */
function isSqliteUnavailable(err: unknown): boolean {
  return err instanceof MemoraError && err.errorCode === ToolErrorCode.NOT_AVAILABLE;
}

/** 已迁移但环境不支持时的专属错误（响亮失败；指引用户升级环境，并警示勿造数据分叉） */
function memoryDbUnavailableError(dbPath: string, t: Translate): MemoraError {
  return new MemoraError({
    title: t(
      'The memory database was upgraded to SQLite, but this environment does not support it',
    ),
    detail: t(
      'The memory source {0} requires Node ≥22.13 (bundled with VS Code ≥1.101). The current bundled Node is too old: it can neither read this database nor fall back to writing JSON (that would fork the source of truth).',
      dbPath,
    ),
    suggestions: [
      t('Upgrade VS Code to ≥1.101 and reopen this workspace'),
      t(
        'Do not create memories.json in this workspace by hand — forking the data would overwrite real memories',
      ),
    ],
    category: 'config',
    errorCode: ToolErrorCode.NOT_AVAILABLE,
  });
}

/** 迁移日期戳（YYYY-MM-DD，本地时区无关——仅用于旧档命名，不参与任何判据） */
function dateStamp(): string {
  return new Date().toISOString().slice(0, 10);
}

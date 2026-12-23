/**
 * 工作区会话存储 — ISessionStore 实现（JSON 文件落盘）
 *
 * 存储模型（round-based 单一模式，SSOT）：
 *   - 会话仅持有 Round ID 列表（roundIdsStore）；消息内容只存在于 RoundStore（物理真相源）
 *   - 消息读写经 roundIds → RoundStore 展开 / 成 Round 写入，绝无 legacy 扁平消息列表
 *   - 与设计文档 §3.2 对齐：SessionMeta 不含 storageMode 之类的模式标识字段
 * 职责：
 *   - 将 memora 对话 Round ID 列表持久化到工作区（6.0.0 起**每会话一文件**）
 *   - 实现 ISessionStore 接口，注入 Agent，让跨会话对话记录可回溯（traceSummary 依赖）
 *   - 承载「留存区」分组标签与会话级「上次停留时刻」——两者都是**会话自身属性**，
 *     随会话文件落盘，见 `archivedIdsSet` / `lastActiveAtStore` 声明处语义边界
 *   - 原子写入：每个文件都经 atomicWriteFileSync（.tmp → rename）防崩溃半截
 *
 * 落盘布局（拆文件的目的：原来整文件读改写 ⇒ 跨进程各写一个会话也会整份互相覆盖）：
 *   - `sessions/<encodeURIComponent(sessionId)>.json`：
 *     `{ sessionId, meta, archived?, lastActiveAt? }` —— **只装会话属性**
 *   - `sessions/<encodeURIComponent(sessionId)>.rounds`：roundIds，每行一个、只追加
 *     （追加不需要锁；截断 / 分叉这类「删」才需要持锁整写）
 *   - **没有全局共享文件**：归档标记与停留时刻都写进会话自己的文件，写一个会话只触碰该文件
 *   - 旧 `sessions.json` 全量摊平后改名 `sessions.json.migrated` 保留（作回退副本）
 *   - 旧 `_global.json`（step 2 过渡形态）的归档标记 / 停留会话摊进会话文件后改名
 *     `_global.json.migrated`（作回退副本）；**此后不再读取它**
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildSessionId,
  isRoundSettled,
  LOOP_CONSTANTS,
  type IRoundStore,
  type ISessionStore,
  type SessionMessage,
  type SessionMeta,
} from '@zooique/memora';
import { IDENTITY_L10N, sessionDisplayTitle, type SessionTitleL10n } from './sessionTitle.js';
// 角色包名归一化判据单点（零依赖模块）：席位不变式与本文件写入点必须同源，禁就地 trim/判空
import { normalizeRolePackName } from './rolePackName.js';
import { atomicWriteFileSync } from './atomicWriteSync.js';
import { ensureSchemaAnchor, isStorageCompatible } from './storageSchema.js';
import { resolveProjectDataDir } from './projectDataDir.js';
import { CrossProcessSessionLock } from './sessionLock.js';
// 存活保护常量与 sweepOrphans 同源（一处来源，deleteSession 复用，不另写第二份 24h）
import { DEFAULT_SWEEP_MIN_AGE_MS, WorkspaceRoundStore } from './workspaceRoundStore.js';
import {
  LEGACY_GLOBAL_FILE_NAME,
  appendFreshRoundIds,
  appendRoundIdsFile,
  migrateInlineRoundIds,
  migrateLegacyGlobalState,
  migrateLegacySessionFile,
  mergeRoundIds,
  readRoundIdsFile,
  readSessionFiles,
  roundIdsPath,
  writeRoundIdsFile,
  collectContinuableRoundIds,
  collectReferencedIds,
  scanReferencedIds,
  type SessionFileShape,
  type SessionMigrationPaths,
} from './sessionFileMigration.js';

/** 会话目录名（相对 `.memora`）：每会话一文件，写一个会话不触碰其他会话 */
const SESSIONS_DIR_NAME = 'sessions';
/** 旧单文件（迁移源） */
const LEGACY_FILE_NAME = 'sessions.json';
/** 旧单文件迁移完成后的保留名（回退副本，不自动删除） */
const LEGACY_MIGRATED_NAME = 'sessions.json.migrated';
/** 全局态迁移完成后的保留名（回退副本，不自动删除） */
const LEGACY_GLOBAL_MIGRATED_NAME = '_global.json.migrated';

/**
 * 截断结果（truncateFrom 返回值）：ok = 锚点命中并完成截断；removedIds = 被物理删除（引用归零的孤儿）
 * 的 Round 列表，供调用方联动软删其记忆摘要（⑥）；removedUserText = 截断起点 Round 的 user 原文
 * （regenerate 重新生成重发用——真源 = 随轮落盘的 store，webview 的 DOM dataset 只是投影不作为重发
 * 文本；删除场景忽略此字段）
 */
export interface RoundTruncateResult {
  ok: boolean;
  removedIds: string[];
  removedUserText?: string;
}

/**
 * 工作区会话存储（落盘目录 = 入参工作区下的 `.memora`）
 */
export class WorkspaceSessionStore implements ISessionStore {
  /** 会话标题元数据：sessionId → SessionMeta */
  private metas = new Map<string, SessionMeta>();
  /** Round ID 列表存储：sessionId → roundId[]（round-based 唯一真相源） */
  private roundIdsStore = new Map<string, string[]>();
  /** 会话级「上次停留时刻」：sessionId → ISO（落盘于会话文件 `lastActiveAt`） */
  private lastActiveAtStore = new Map<string, string>();
  /** 问答闭环物理存储（IRoundStore 实现，文件落盘） */
  private readonly roundStore: IRoundStore;
  /** 会话目录绝对路径（`sessions/`，每会话一文件） */
  private readonly sessionsDir: string;
  /** 工作区根（版本锚点核对用；目录仍由 projectDataDir 推导，不另存第二份路径） */
  private readonly workspacePath: string;
  /** 旧单文件绝对路径（迁移源） */
  private readonly legacyFilePath: string;
  /** 迁移完成后的旧文件保留路径（回退副本） */
  private readonly legacyMigratedPath: string;
  /** step 2 全局态文件绝对路径（迁移源，迁移后改名不再读取） */
  private readonly legacyGlobalPath: string;
  /** 全局态迁移完成后的保留路径（回退副本） */
  private readonly legacyGlobalMigratedPath: string;
  /** 每会话跨进程写锁（进程级单例，由本存储独占持有；锁名哈希取数据目录绝对路径） */
  private readonly sessionLock: CrossProcessSessionLock;
  /**
   * 是否启用跨进程写锁（生产装配调用 `enableCrossProcessLock()`；未启用 = 单进程 / 测试模式）
   *
   * 为什么默认关闭而不是默认开启：本仓库有大量单进程测试直接驱动本存储的写方法
   * （它们没有也不该有「拿锁」这一步）。把开关放在**构造后的显式装配点**，而非到处撒参数，
   * 豁免入口只有一个；生产漏调由静态守卫测试兜住（见 sessionLockAcceptance）。
   */
  private crossProcessLockEnabled = false;
  /**
   * 本进程「无锁创建」的会话（sessionId 集合）
   *
   * 只允许一种无锁写：**本进程第一次写下这个尚不存在的会话文件**（内核分叉
   * `setRoundIds → updateSessionMeta` 在同一次同步调用里连写两次，ID 由时间戳/随机后缀生成，
   * 跨进程不可能撞）。一旦该会话被 `acquireSessionLock` 接管，立即移出本集合。
   * 已存在的会话文件**不在**豁免内——覆盖别人的会话必须持锁（fail-closed）。
   */
  private readonly locklessCreated = new Set<string>();

  /**
   * 「留存区」会话标记（**视图层分组标签，不是数据状态**）
   *
   * 语义边界（易与第一直觉相反，务必先读）：
   *   - 打标的会话**什么都没变**：Round 文件原地不动、**会话 roundIds 不减**
   *     （`WorkspaceRoundStore.sweepOrphans` 天然不碰 ⇒ 24h 保洁不会吃掉留存数据），
   *     会话仍出现在 `listSessions()` 结果里；变的只有「显示在哪个分组」。
   *   - 因此本集合**只能供给 UI 分屏显示**，**不得**被任何数据层判据消费
   *     （不得作为「能否删除 / 能否写入 / 是否参与 GC」的条件）。若将来有人想拿它做判据，
   *     那是新需求，须单独拍板——因为那会把「视图标签」升格为「数据状态」，本文件的
   *     所有不变式随之改变。
   *
   * 为什么存在：会话原文（Round）是摘要记忆的**溯源原文**——删了等于只留结论、烧掉证据。
   * 留存区解决「要保留，但不该污染近期列表」。
   *
   * 落盘位置：**该会话自己的文件**（`archived: true`），不是全局清单——归档只写一个文件，
   * 不存在跨进程共享写点。迁移自 step 2 的 `_global.json.archivedIds`，见 `migrateLegacyGlobal()`。
   *
   * 可退出路径：本字段是可丢弃的纯数据（删掉整个字段 + 三个读写点即回到无留存区形态），
   * 且不影响既有会话的任何现有语义（此处未改任何既有判据，只新增能力面）。
   */
  private archivedIdsSet = new Set<string>();

  /**
   * 内存态「上次停留的会话」（**只服务本进程内读，不落盘**）
   *
   * 由 `setLastActiveSession` 更新、`getInitialSessionId` 读取；重启后为空 ⇒ 退回
   * `lastActiveAt` / `updatedAt`。保留内存字段是为了不把「停留」退化成纯磁盘事件，
   * 但**它的持久化真源已迁到会话文件的 `lastActiveAt`**。
   */
  private lastActiveSessionId = '';

  /**
   * 席位角色包不变式（ASSISTANT-PACK-SILENT-RESET-1）
   *
   * 某些会话（助手席位）的角色包字段**只能是**一个固定的包。这条不变式必须压在**写入点**，
   * 而不是某一个装配函数里：它的失效形态是「某条路径没调矫正就整写了一次内存旧值」——
   * 每加一个调用点（侧栏 / 助手窗 / 后台派活 / 恢复回放 / 远端派活）就会复发一次，
   * 而复发时盘上值看起来完全正常，没有任何测试会红（真机 2026-12-22：装配缓存命中的支路
   * 跳过矫正，盘上仍是用户手选的包，且界面零提示）。
   *
   * 本类不认识「谁是助手会话」、也不硬编码包名：判据由宿主装配期注入（`extension.ts` 单点），
   * 与 `sessionRolePack.ts` 共用同一个 `ASSISTANT_ROLE_PACK` 真源。
   */
  private seatRolePackPin:
    { resolveSessionId: () => string | undefined; packName: string } | undefined;

  /**
   * 被写点纠正掉的「用户原选择」（sessionId → 原值，取走即清）
   *
   * 写入点强制纠正必然发生在**装配之后**的某个时刻（可能是改名、归档、后台派活那一次写），
   * 而提示需要「用户本来选的是什么」——纠正完就读不到了。故纠正时留一次痕，
   * 下一次上屏（回放）时取走并说出来：纠正要发生，但**不许静默**。
   */
  private readonly seatRolePackCorrections = new Map<string, string>();

  /** roundStore 缺省 ⇒ 新建 WorkspaceRoundStore 并 load()；l10n = 占位标题本地化面（生产必传 `vscode.l10n`，缺省仅供单测） */
  constructor(
    workspacePath: string,
    roundStore?: IRoundStore,
    private readonly l10n: SessionTitleL10n = IDENTITY_L10N,
  ) {
    // 落盘目录经单点推导（唯一计算点 = projectDataDir.ts，禁就地拼字面量）
    this.workspacePath = workspacePath;
    const dataDir = resolveProjectDataDir(workspacePath);
    this.sessionLock = new CrossProcessSessionLock(dataDir);
    this.sessionsDir = join(dataDir, SESSIONS_DIR_NAME);
    this.legacyFilePath = join(dataDir, LEGACY_FILE_NAME);
    this.legacyMigratedPath = join(dataDir, LEGACY_MIGRATED_NAME);
    this.legacyGlobalPath = join(this.sessionsDir, LEGACY_GLOBAL_FILE_NAME);
    this.legacyGlobalMigratedPath = join(this.sessionsDir, LEGACY_GLOBAL_MIGRATED_NAME);
    if (roundStore) {
      this.roundStore = roundStore;
    } else {
      const rs = new WorkspaceRoundStore(workspacePath);
      rs.load();
      this.roundStore = rs;
    }
    // 引用真源单点注入：RoundStore 不持有会话，孤儿判定必须回读本存储的 roundIds。
    // 由此内核定时 GC 与宿主启动清扫都读同一套引用集合（轮对象上不持引用状态）。
    if (this.roundStore instanceof WorkspaceRoundStore) {
      this.roundStore.setReferencedIdsProvider(() => {
        const scan = scanReferencedIds(this.sessionsDir);
        return scan.complete ? new Set(scan.ids) : null;
      });
      // 历史只读写入闸的「可续跑轮」真源：同一批扫盘结果，不引入第二份「当前轮」字段
      this.roundStore.setContinuableRoundIdsProvider(() => new Set(this.continuableRoundIds()));
    }
  }

  /**
   * 所有「在所有引用会话中都是末位」的 Round ID（写入闸真源；扫描逻辑见 collectContinuableRoundIds）
   *
   * 纯扫盘：journal 是同步追加的（`appendRoundIdsFile` 返回即盘面可见），
   * 因此不需要把内存态 overlay 进来——盘面就是真相。
   */
  continuableRoundIds(): string[] {
    return collectContinuableRoundIds(this.sessionsDir);
  }

  /**
   * 当前被任意会话引用的 Round ID 全集（引用真源；扫描逻辑见 collectReferencedIds）
   *
   * 纯扫盘：同上，扫到的就是最新（含本进程刚追加的轮与另一窗口写入的会话）。
   */
  referencedIds(): string[] {
    return collectReferencedIds(this.sessionsDir);
  }

  /**
   * 从磁盘加载会话（目录不存在则空）
   *
   * 顺序固定：先补摊旧单文件 → 再摊旧全局态 → 最后扫会话文件（扫描只认 `sessions/*.json`，旧数据不摊进来就永远看不见）
   */
  load(): void {
    // 锚点比本版新 ⇒ 拒绝读取，连目录创建与迁移都不做（那都是写）
    if (!isStorageCompatible(this.workspacePath)) {
      console.error('Memora 数据目录版本高于本版，拒绝读取会话库', this.workspacePath);
      this.metas.clear();
      this.roundIdsStore.clear();
      this.archivedIdsSet.clear();
      this.lastActiveAtStore.clear();
      return;
    }
    this.metas.clear();
    this.roundIdsStore.clear();
    this.archivedIdsSet.clear();
    this.lastActiveAtStore.clear();
    this.lastActiveSessionId = '';
    try {
      mkdirSync(this.sessionsDir, { recursive: true });
    } catch (err) {
      // 目录都建不出来 ⇒ 后续读写全部降级为空（不阻塞插件启动）
      console.warn('Memora 会话目录创建失败，降级为空', err);
      return;
    }
    // 迁移与扫描外置在 `sessionFileMigration.ts`（判据与限制随该模块头部注释走）
    const migrationPaths: SessionMigrationPaths = {
      legacyFilePath: this.legacyFilePath,
      legacyMigratedPath: this.legacyMigratedPath,
      legacyGlobalPath: this.legacyGlobalPath,
      legacyGlobalMigratedPath: this.legacyGlobalMigratedPath,
      sessionFilePath: (sessionId) => this.sessionFilePath(sessionId),
    };
    migrateLegacySessionFile(migrationPaths);
    // 旧档把 roundIds 内联在会话 JSON 里；本形态下 JSON 只装属性 ⇒ 摊进 journal 后摘字段。
    // 必须排在 global 迁移之前：后者会重建 JSON，若此时内联数组还在，重建会把它丢掉。
    migrateInlineRoundIds(this.sessionsDir);
    migrateLegacyGlobalState(migrationPaths);
    for (const file of readSessionFiles(this.sessionsDir)) {
      if (file.meta) this.metas.set(file.sessionId, file.meta);
      if (file.roundIds.length > 0) this.roundIdsStore.set(file.sessionId, file.roundIds);
      // 会话自身属性：归档标记 / 上次停留时刻（缺省即未归档 / 从未停留）
      if (file.archived) this.archivedIdsSet.add(file.sessionId);
      if (file.lastActiveAt) this.lastActiveAtStore.set(file.sessionId, file.lastActiveAt);
    }
  }

  /** 会话文件的物理路径（文件名 = encodeURIComponent(sessionId)，避免分隔符污染目录树） */
  private sessionFilePath(sessionId: string): string {
    return join(this.sessionsDir, `${encodeURIComponent(sessionId)}.json`);
  }

  /**
   * 启用跨进程会话写锁（**生产装配的唯一开关**）
   *
   * 由 extension.ts 在 `load()` 之后显式调用；未启用时本存储按「单进程 / 测试模式」工作
   * （写盘不加锁断言）。开关只此一处，避免把 `lockless` 参数撒进每个写方法。
   */
  enableCrossProcessLock(): void {
    this.crossProcessLockEnabled = true;
  }

  /**
   * 获取某会话的跨进程写锁（**不等待**，拿不到立即返回 false）
   *
   * 拿锁成功后**必须重读该会话文件**：本进程内存里的 roundIds 可能落后于另一个窗口
   * 刚写入的轮次，不重读就写会把它覆盖掉（锁白加）。重读后内存 = 盘上真相。
   *
   * @param sessionId 会话标识（空串视为「尚无会话」，直接成功）
   * @returns true = 本进程持有（含已持有 / 未启用锁）；false = 被其他进程持有
   */
  async acquireSessionLock(sessionId: string): Promise<boolean> {
    if (!this.crossProcessLockEnabled || !sessionId) return true;
    if (this.sessionLock.isHeld(sessionId)) return true;
    const acquired = await this.sessionLock.tryAcquire(sessionId);
    if (acquired) {
      // 已被本进程接管 ⇒ 不再走「无锁新建」豁免（后续覆盖必须持锁）
      this.locklessCreated.delete(sessionId);
      this.reloadSessionFile(sessionId);
    }
    return acquired;
  }

  /** 释放某会话的写锁（未持有则忽略；进程退出时由 OS 兜底释放） */
  releaseSessionLock(sessionId: string): void {
    if (!this.crossProcessLockEnabled) return;
    this.sessionLock.release(sessionId);
  }

  /** 释放本进程持有的全部会话锁（扩展停用 / 测试收尾用） */
  releaseAllSessionLocks(): void {
    this.sessionLock.releaseAll();
  }

  /**
   * 不持锁时的元数据补写（**延后到持短锁完成**，不产生任何无锁写）
   *
   * 背景：内核 `SessionArchiver` / `SessionNamer` 会把 `summary` / `keyTopics` / `autoName`
   * 异步写回 `updateSessionMeta`，而自动归档是**离场 fire-and-forget**
   * （`AGENT_EVENTS.sessionSwitched` / `sessionForked` → `archiveCoordinator`；内核零改动约束下
   * 宿主拿不到归档完成时刻）。切走后仍长持有锁（切走不释放）；无锁 = 面板已销毁 / 从未进入，归档稍后返回。
   *
   * 为什么不能「只替换盘上 meta」：JSON 文件没有字段级原子写——所谓「只替换 meta」仍是
   * 「读整份 → 写整份」，读与写之间对方新写入的轮次会被这份快照覆盖（**会缩短 roundIds**）。
   * 所以这里不写盘，只记下待补字段，随后**拿同一个短锁 → 重读 → 持锁整写**：
   * 对方的轮次写入也必须持同一把锁 ⇒ 两写被 OS 命名管道串行化，不存在读旧写新的交错。
   *
   * 拿不到锁（对方正持有该会话）⇒ 本次补写放弃：`meta` 是派生展示数据，丢了只影响
   * 摘要/标题显示，绝不为它去覆盖别人的会话内容。待补字段留在内存，下次同名会话再
   * 触发 `updateSessionMeta` 时重试。
   */
  private readonly pendingMeta = new Map<string, Partial<SessionMeta>>();
  /** 已排队、尚未执行的补写（防同一会话重复排队） */
  private readonly metaFlushScheduled = new Set<string>();
  /** 在跑的补写任务（供测试 / 关停前等待） */
  private readonly metaFlushTasks = new Set<Promise<void>>();

  /**
   * 写盘前判据：本次写能否整文件覆盖（与 `assertSessionWriteAllowed` **同一份判据**）
   *
   * 三态：
   *   - `locked`：持锁（内容可整写）
   *   - `create`：文件尚不存在（首次创建豁免，登记进 `locklessCreated`）
   *   - `denied`：不持锁而要覆盖已存在文件 ⇒ 整文件写禁止
   */
  private resolveWriteScope(sessionId: string): 'locked' | 'create' | 'denied' {
    if (!this.crossProcessLockEnabled) return 'locked';
    if (this.sessionLock.isHeld(sessionId)) return 'locked';
    if (this.locklessCreated.has(sessionId)) return 'locked';
    if (!existsSync(this.sessionFilePath(sessionId))) {
      this.locklessCreated.add(sessionId);
      return 'create';
    }
    return 'denied';
  }

  /**
   * 写盘前的跨进程锁断言（**fail-closed**：宁可写失败，也不静默覆盖别人的会话）
   *
   * 合法无锁写只有一种：本进程第一次创建**尚不存在**的会话文件（内核新建/分叉的同步连写，
   * 会话 id 由时间戳 + 随机后缀生成，跨进程不可能撞）。已存在的会话文件必须持锁。
   * 迁移（`sessionFileMigration.ts`，由 `load()` 调用）与崩溃打捞直走
   * `atomicWriteFileSync`，根本不进本断言。
   */
  private assertSessionWriteAllowed(sessionId: string): void {
    if (this.resolveWriteScope(sessionId) === 'denied') {
      throw new Error(`Memora 会话文件写入缺少跨进程锁：${sessionId}`);
    }
  }

  /**
   * 排队一次「持短锁的元数据补写」
   *
   * 与 `updateSessionMeta` 的同步部分解耦：内存态已立即更新（读路径不受影响），
   * 只有盘上落盘被延后到拿到锁之后。
   */
  private scheduleMetaFlush(sessionId: string, meta: Partial<SessionMeta>): void {
    const merged = { ...(this.pendingMeta.get(sessionId) ?? {}), ...meta };
    this.pendingMeta.set(sessionId, merged);
    if (this.metaFlushScheduled.has(sessionId)) return;
    this.metaFlushScheduled.add(sessionId);
    const task = this.flushMetaUnderLock(sessionId).finally(() => {
      this.metaFlushScheduled.delete(sessionId);
      this.metaFlushTasks.delete(task);
    });
    this.metaFlushTasks.add(task);
  }

  /**
   * 补写主体：短锁 → 重读盘面 → 叠加待补字段 → 持锁整写
   *
   * 三态拿锁（不能直接用 `acquireSessionLock`）：必须区分「本进程早已持有长锁」与
   * 「本次临时拿到的短锁」——前者若在收尾 `release`，会把用户正在使用的当前会话长锁误放掉
   * （此后该会话的**属性整写**会一律 fail-closed，直到面板重新拿锁）。
   *
   * 轮引用不再受影响：`appendRoundId` 已改为无锁追加 journal（见该方法）。
   */
  private async flushMetaUnderLock(sessionId: string): Promise<void> {
    let acquiredByUs = false;
    try {
      const partial = this.pendingMeta.get(sessionId);
      if (!partial) return;
      if (!this.sessionAliveOnDiskForFlush(sessionId)) {
        this.pendingMeta.delete(sessionId);
        return;
      }
      if (!this.crossProcessLockEnabled) {
        // 单进程模式：不需要锁，直接写
        this.metas.set(sessionId, this.mergeSessionMeta(sessionId, partial));
        this.writeSessionFile(sessionId);
        this.pendingMeta.delete(sessionId);
        return;
      }
      if (!this.sessionLock.isHeld(sessionId)) {
        if (!(await this.acquireSessionLock(sessionId))) return; // 对方持锁 ⇒ 放弃本次补写
        acquiredByUs = true;
      }
      if (!this.sessionAliveOnDiskForFlush(sessionId)) {
        this.pendingMeta.delete(sessionId);
        return;
      }
      this.metas.set(sessionId, this.mergeSessionMeta(sessionId, partial));
      this.writeSessionFile(sessionId); // 持锁整写：与对方的轮次写入同一把锁串行化
      // 落盘成功才销账（写失败保留待补字段，下次同名会话再触发重试）
      this.pendingMeta.delete(sessionId);
    } catch (err) {
      // 补写失败不阻断任何对话路径；内存态仍在，下次同名会话写元数据时重试
      console.warn('Memora 会话元数据补写失败（保留内存态）', err);
    } finally {
      // 只放本次临时拿到的短锁；长锁（本面板进入过的会话）归面板销毁 / 实例关闭释放（切走不释放）
      if (acquiredByUs) this.releaseSessionLock(sessionId);
    }
  }

  /**
   * 补写前的盘面存活检查：文件不存在 ⇒ 会话已被另一窗口删除（写回会复活幽灵）
   *
   * 单进程模式不做该判据（没有跨进程删除者，保持既有行为）。
   */
  private sessionAliveOnDiskForFlush(sessionId: string): boolean {
    if (!this.crossProcessLockEnabled) return true;
    return existsSync(this.sessionFilePath(sessionId));
  }

  /** 等待所有排队中的元数据补写结束（测试收口 / 将来的关停收口共用） */
  async waitForPendingMetaWrites(): Promise<void> {
    while (this.metaFlushTasks.size > 0) {
      await Promise.all(Array.from(this.metaFlushTasks));
    }
  }

  /**
   * 拿锁后重读单个会话文件（盘上真相覆盖内存，防「拿锁了但内存过期」）
   *
   * 文件不存在 ⇒ 清空该会话的内存态（新会话 / 刚被删除）；坏 JSON ⇒ 保留内存旧值并告警
   * （坏档本身已丢数据，此时再清内存只会扩大损失）。
   */
  private reloadSessionFile(sessionId: string): void {
    const path = this.sessionFilePath(sessionId);
    if (!existsSync(path)) {
      this.metas.delete(sessionId);
      this.roundIdsStore.delete(sessionId);
      this.archivedIdsSet.delete(sessionId);
      this.lastActiveAtStore.delete(sessionId);
      return;
    }
    let data: SessionFileShape;
    try {
      data = JSON.parse(readFileSync(path, 'utf8')) as SessionFileShape;
    } catch (err) {
      console.warn(`Memora 会话文件重读失败（保留内存态）：${sessionId}`, err);
      return;
    }
    const meta = data.meta && typeof data.meta === 'object' ? data.meta : null;
    if (meta) this.metas.set(sessionId, meta);
    else this.metas.delete(sessionId);
    // roundIds 真相 = journal；JSON 内联数组是迁移期遗留，用同一合并点（SSOT）接入
    const inline = Array.isArray(data.roundIds)
      ? data.roundIds.filter((id): id is string => typeof id === 'string')
      : [];
    const roundIds = mergeRoundIds(inline, readRoundIdsFile(path));
    if (roundIds.length > 0) this.roundIdsStore.set(sessionId, roundIds);
    else this.roundIdsStore.delete(sessionId);
    if (data.archived === true) this.archivedIdsSet.add(sessionId);
    else this.archivedIdsSet.delete(sessionId);
    if (typeof data.lastActiveAt === 'string' && data.lastActiveAt) {
      this.lastActiveAtStore.set(sessionId, data.lastActiveAt);
    } else {
      this.lastActiveAtStore.delete(sessionId);
    }
  }

  /**
   * 整写会话属性文件（只触碰该会话，不重写其他会话）
   *
   * **不写 roundIds**：轮的真相在同名 `.rounds`（追加由 `appendRoundId` 直落）。
   * 因此本方法的读写竞态面只剩 meta / archived / lastActiveAt 三项属性，
   * 与轮引用彻底解耦——「meta 补写缩短 roundIds」这一整类事故不再可能发生。
   */
  private writeSessionFile(sessionId: string): void {
    if (!isStorageCompatible(this.workspacePath)) {
      console.error('Memora 数据目录版本高于本版，跳过会话文件落盘', sessionId);
      return;
    }
    ensureSchemaAnchor(this.workspacePath);
    this.assertSessionWriteAllowed(sessionId);
    const meta = this.metas.get(sessionId) ?? null;
    const roundIds = this.roundIdsStore.get(sessionId) ?? [];
    if (!meta && roundIds.length === 0) {
      // 会话已无任何内容 ⇒ 不落空壳文件
      this.removeSessionFile(sessionId);
      return;
    }
    const archived = this.archivedIdsSet.has(sessionId);
    const lastActiveAt = this.lastActiveAtStore.get(sessionId);
    const body: SessionFileShape = {
      sessionId,
      meta,
      ...(archived ? { archived: true } : {}),
      ...(lastActiveAt ? { lastActiveAt } : {}),
    };
    atomicWriteFileSync(this.sessionFilePath(sessionId), JSON.stringify(body, null, 2));
  }

  /** 删除单个会话的两份文件（JSON 属性 + rounds journal；不存在则忽略） */
  private removeSessionFile(sessionId: string): void {
    // 版本锚点比本版新 ⇒ 整档拒写（删除也是写）
    if (!isStorageCompatible(this.workspacePath)) {
      console.error('Memora 数据目录版本高于本版，跳过会话文件删除', sessionId);
      return;
    }
    // 删除也是写：未持锁且文件存在 ⇒ 拒绝（防止删掉另一个窗口正在用的会话）
    this.assertSessionWriteAllowed(sessionId);
    try {
      const path = this.sessionFilePath(sessionId);
      if (existsSync(path)) unlinkSync(path);
      // journal 与 JSON 同生共死：只删 JSON 会让下次同 id 会话「复活」旧轮
      const roundsPath = roundIdsPath(path);
      if (existsSync(roundsPath)) unlinkSync(roundsPath);
    } catch (err) {
      console.warn(`Memora 会话文件删除失败：${sessionId}`, err);
    }
  }

  /** 加载指定会话的完整消息列表（从 roundIds → RoundStore 展开） */
  loadMessages(date: string, session: string): SessionMessage[] {
    // 组装 sessionId（SSOT 契约 buildSessionId，date+session 双向一致）
    const sessionId = buildSessionId(date, session);
    const roundIds = this.getRoundIds(sessionId);
    if (roundIds.length === 0) return [];
    const rounds = this.roundStore.getByIds(roundIds);
    const messages: SessionMessage[] = [];
    // 历史图片窗口衰减（真机验收 IMG-2 第 13 子块断点B修复）：与内核
    // `messageHistory.loadRoundBasedMessages` / `inMemorySessionStore.loadMessages`
    // **三处同判据同构**（含 `indexOf` 取位方式）——本方法是 restoreHistory 生产路径
    // 唯一上游，漏带 attachments = 重启后历史图全灭（模型只见纯文本，连占位都没有）；
    // 不带衰减则窗口外图片灌爆上下文。索引以 roundIds 序为准（getByIds 会跳过缺失项）。
    const currentIdx = roundIds.length - 1;
    for (const round of rounds) {
      const idx = roundIds.indexOf(round.id);
      const withImages = currentIdx - idx < LOOP_CONSTANTS.RETAIN_IMAGE_ROUNDS;
      const userAttachments = withImages ? round.userMessage.attachments : undefined;
      messages.push({
        role: round.userMessage.role,
        content: round.userMessage.content,
        timestamp: round.userMessage.timestamp,
        roundId: round.id,
        ...(userAttachments ? { attachments: userAttachments } : {}),
      });
      // 判据收口 isRoundSettled：中断轮（interrupted）同样计入——本方法是 LLM 历史注入
      // （restoreHistory）唯一上游，漏计会让中断轮回复从上下文消失（与内核
      // inMemorySessionStore.loadMessages 逐字同构，勿单侧改判据）
      if (round.assistantMessage && isRoundSettled(round.status)) {
        messages.push({
          role: round.assistantMessage.role,
          content: round.assistantMessage.content,
          timestamp: round.assistantMessage.timestamp,
          roundId: round.id,
        });
      }
    }
    return messages;
  }

  /**
   * 删除整条会话（历史浮层垃圾桶触发）：Round ID 列表 + 元数据 + 检查点。
   *
   * 物理回收沿用 sweepOrphans 的 24h 存活保护（`DEFAULT_SWEEP_MIN_AGE_MS`）：`referencedIds()` 扫盘
   * 不持锁，别窗口刚 fork 的会话文件可能尚未落盘 ⇒ 超龄才删（漏掉的引用由下一次 sweepOrphans 兜住）。
   *
   * @param sessionId 会话标识（YYYY-MM-DD-sessionName）
   * @returns 被移入回收站的 Round ID 列表，供调用方联动软删其记忆摘要（⑥）
   */
  deleteSession(sessionId: string): string[] {
    const roundIds = this.roundIdsStore.get(sessionId) ?? [];
    // ① 先注销会话（引用真源 = roundIds；引用消失必须先于物理回收，派生结果才准确）
    this.roundIdsStore.delete(sessionId);
    this.metas.delete(sessionId);
    // 留存区标记 / 导航指针 / 停留时刻随会话失效一并摘除（「近期」「留存区」同一条删除链路）
    this.archivedIdsSet.delete(sessionId);
    if (this.lastActiveSessionId === sessionId) this.lastActiveSessionId = '';
    this.lastActiveAtStore.delete(sessionId);
    // 只删该会话文件（不碰其他会话；没有任何全局共享文件需要重写）
    this.removeSessionFile(sessionId);

    // ② 现场重算引用集合：仍被其他会话（含**另一窗口**分叉出的会话）引用的轮保留；内存名单不参与判定。
    const referenced = new Set(this.referencedIds());
    const removedIds: string[] = [];
    const now = Date.now();
    for (const roundId of roundIds) {
      if (referenced.has(roundId)) continue;
      const round = this.roundStore.getById(roundId);
      if (!round) continue;
      const createdAtMs = new Date(round.createdAt).getTime();
      // 时间不可解析 = 不删（与 listOrphaned 同一条 fail-closed 判据，不各写一份）
      if (!Number.isFinite(createdAtMs) || now - createdAtMs < DEFAULT_SWEEP_MIN_AGE_MS) continue;
      if (this.roundStore.delete(roundId)) removedIds.push(roundId);
    }
    return removedIds;
  }

  // ─── 留存区分组标签（宿主扩展能力，非 ISessionStore 契约） ───

  /**
   * 把会话移入留存区（纯视图改位，**不动任何数据**）
   *
   * 刻意不改的东西（这是本方法的核心不变式，改动前必读）：
   *   - **不收缩会话 `roundIds`**：引用真源是 roundIds，留存区保留引用，轮就不会成为孤儿；
   *     `WorkspaceRoundStore.sweepOrphans`（宿主启动清理，默认 24h 存活保护）按引用集合
   *     现场派生候选，故「存了但 24 小时后被自家保洁清空」不会发生——与立项目的
   *     （保住记忆溯源的原文）一致。
   *   - **不移 files、不改 Round 内容**：Round 原地留在 `.memora/rounds/`，记忆里的 roundId
   *     依旧可指到原文。
   *
   * 幂等：重复打标无副作用（Set 语义）。
   *
   * @param sessionId 会话标识（YYYY-MM-DD-sessionName）
   * @returns 是否为本次新增标记（false = 已在留存区，或会话不存在）
   */
  archiveSession(sessionId: string): boolean {
    if (!this.roundIdsStore.has(sessionId) && !this.metas.has(sessionId)) return false;
    if (this.archivedIdsSet.has(sessionId)) return false;
    this.archivedIdsSet.add(sessionId);
    // 归档只写该会话自己的文件（`archived: true`），不存在跨进程共享写点
    this.writeSessionFile(sessionId);
    return true;
  }

  /**
   * 把会话移回归属列表（留存区标记的逆操作，同样只动视图层）
   *
   * @returns 是否移回成功（false = 本就不在留存区）
   */
  unarchiveSession(sessionId: string): boolean {
    if (!this.archivedIdsSet.delete(sessionId)) return false;
    // 只写该会话自己的文件（`archived` 键随之移除）
    this.writeSessionFile(sessionId);
    return true;
  }

  /** 该会话是否在留存区（供 host 侧渲染分组，纯查询） */
  isArchived(sessionId: string): boolean {
    return this.archivedIdsSet.has(sessionId);
  }

  /**
   * 留存区标记全集（**单一真源**，webview 侧据此给列表分组）
   *
   * 为何只下发 id 集合、不下发「近期 / 留存」两份列表：同一份会话数据切成两个数组 = 两份真相源，
   * 一旦某会话的标记与数组归属不同步就会出现「两边都有 / 两边都没有」。故保持单数据源 +
   * 前端按本集合过滤，任何时刻的出入口都是本方法。
   */
  listArchivedIds(): string[] {
    return [...this.archivedIdsSet];
  }

  /**
   * 截断会话：删除指定轮及其之后的所有轮（`delete_turn` / `regenerate` 共用唯一截断面）。
   *
   * 锚 = `roundId`（**轮身份**）：`roundIds` 本就是有序真源，`indexOf` 即定位；未命中 ⇒
   * `ok:false` 且一轮不删（陈旧 DOM / 该轮已被别处删除），调用方如实回「删除失败」。
   *
   * 为什么不按 ts：旧实现用「首条 assistant ts >= 锚」作下界匹配，再对无 assistant 的
   * 中断轮做**单层**折回——两支都是在时间窗上猜身份。相邻两个中断轮时折回只退一层，仍落在
   * 更靠后的完成轮上（DELETE-ANCHOR-1 实测：点第一轮的删除，第三轮被删、第一轮原地不动）。
   * ts 是 Round 的投影（一次落盘时刻），不能反过来当身份用。
   *
   * @param date 会话日期 YYYY-MM-DD
   * @param session 会话标识
   * @param roundId 目标轮 `Round.id`（底栏 / 菜单从容器 dataset.roundId 取，非时间戳）
   * @returns 截断结果（ok = 锚点命中并完成；removedIds = 引用归零被物理删除的 Round，供联动软删记忆摘要）
   */
  truncateFrom(date: string, session: string, roundId: string): RoundTruncateResult {
    // 版本锚点比本版新 ⇒ 整档拒写（截断会改写 journal 与属性文件）
    if (!isStorageCompatible(this.workspacePath)) {
      console.error('Memora 数据目录版本高于本版，拒绝截断会话', session);
      return { ok: false, removedIds: [] };
    }
    // 组装 sessionId（SSOT 契约 buildSessionId）
    const sessionId = buildSessionId(date, session);
    const roundIds = this.roundIdsStore.get(sessionId);
    if (!roundIds || roundIds.length === 0) return { ok: false, removedIds: [] };
    const idx = roundIds.indexOf(roundId);
    if (idx === -1) return { ok: false, removedIds: [] };
    // 截断起点 Round 的 user 原文（regenerate 重发真源；在删除循环前取，防对象状态歧义）。
    // 只取该轮而非整批 `getByIds(roundIds)`：后者会跳过缺失项（见 loadMessages 注释），
    // 整批下标与 roundIds 不同源，按下标取位会错轮。
    const removedUserText = this.roundStore.getByIds([roundId])[0]?.userMessage?.content;
    // 截断 [idx, 末尾) 的全部 Round：**先收缩 roundIds 真源**，再派生引用集合判 0
    const kept = roundIds.slice(0, idx);
    this.roundIdsStore.set(sessionId, kept);
    // 同步元数据（roundIds 真源为 roundIdsStore，读时派生；此处仅更新 messageCount）
    const existing = this.metas.get(sessionId);
    if (existing) {
      this.metas.set(sessionId, { ...existing, messageCount: this.deriveMessageCount(sessionId) });
    }
    // 只重写本会话（先收缩 roundIds 真相再落属性）：journal 整写表达「删」，故仍需持锁。
    // ⚠️ 鉴权必须在写 journal **之前**：写在 writeSessionFile 内会晚一步——journal 已被清空
    // 才抛错，另一窗口刚追加的轮就被冲掉了（fail-closed 变成「先破坏再报错」）。
    this.assertSessionWriteAllowed(sessionId);
    writeRoundIdsFile(this.sessionFilePath(sessionId), kept);
    this.writeSessionFile(sessionId);

    const removed = roundIds.slice(idx);
    // 现场重算（同上，扫盘）：被其他会话（含另一窗口分叉）仍引用的轮保留，无人引用才移入回收站
    const referenced = new Set(this.referencedIds());
    const removedIds: string[] = [];
    for (const id of removed) {
      if (referenced.has(id)) continue;
      if (this.roundStore.delete(id)) removedIds.push(id);
    }
    return { ok: true, removedIds, removedUserText };
  }

  listSessions(): string[] {
    // 收集 round-based 模式的会话
    const sessions = new Set<string>(this.roundIdsStore.keys());
    // 收集有元数据的会话（可能没有消息但有 meta）
    for (const sessionId of this.metas.keys()) {
      sessions.add(sessionId);
    }
    return [...sessions];
  }

  /**
   * 读取会话标题元数据
   *
   * round-based 单一模式：会话仅持 roundIds，无 legacy 扁平消息；占位元数据按 roundIds 推导。
   * 仅当会话存在 roundIds 或 meta 时才返回，否则视为会话不存在（如已删除）返回 undefined，
   * 避免删除后又被占位元数据「复活」（deleteSession 契约：删除后 getSessionMeta 应为 undefined）。
   */
  getSessionMeta(sessionId: string): SessionMeta | undefined {
    // SSOT：SessionMeta 为纯展示 DTO（无 roundIds），Round ID 需经 getRoundIds() 真源读取
    const meta = this.metas.get(sessionId);
    if (meta) {
      // 计数读值现场派生（O(1)），与占位路径同口径；标题兜底也在**读点**补（占位串不写回）
      return {
        ...meta,
        displayName: sessionDisplayTitle(sessionId, meta, this.l10n),
        messageCount: this.deriveMessageCount(sessionId),
      };
    }
    // round-based 会话兜底：有 Round ID 列表但缺 meta ⇒ 创建占位元数据
    const roundIds = this.roundIdsStore.get(sessionId);
    if (roundIds && roundIds.length > 0) {
      return {
        sessionId,
        displayName: sessionDisplayTitle(sessionId, undefined, this.l10n), // 占位=创建时刻（读侧兜底，不写回 meta）
        // updatedAt **不得取 now()**（占位 meta 每次查询重生成 ⇒ 该会话恒排「最近活跃」第一，启动时
        // 抢走最近写入位）；取会话 id 前缀日期（buildSessionId 契约编码的真实数据）当日零点 = 具体时刻未知。
        updatedAt: `${sessionId.slice(0, 10)}T00:00:00.000Z`,
        messageCount: this.deriveMessageCount(sessionId),
      };
    }
    return undefined;
  }

  /**
   * 合成 LLM 生成的只读元数据（合并语义的**单点实现**）：
   * autoName/keyTopics/summary 由内核 SessionNamer/SessionArchiver 写入；displayName
   * 由用户手动改名（renameSession）写入。setSessionTitle 亦收口于此，避免双路径分叉
   * （缺此实现时内核 updateSessionMeta 调用静默 no-op，自动命名/改名失效）。
   *
   * 合并语义 = **既有 meta 基底 + 传入 Partial 覆盖**（与内核
   * `inMemorySessionStore.updateSessionMeta` 同构），使非本次入参字段（`createdAt` 等）
   * 一并留存——纯白名单式重建会静默丢弃它们，而内核在分叉路径显式传 `createdAt`
   * （`messageHistory.forkSession` 内的 `updateSessionMeta(newSessionId, { createdAt })`），
   * 丢一次即永久不可恢复（本文件是落盘真相源）。
   *
   * 末位显式覆盖（不用纯 spread 的理由与语义）：
   *   - autoName/displayName/keyTopics/summary/origin：调用方可传显式 `undefined`（`Partial` 允许）
   *     → 语义是「缺省 = 保留既有」，`?? existing` 才是该语义；纯 spread 会把既有值抹掉
   *   - updatedAt：改名/命名都不是活跃事件 → 保留既有，不刷新
   *   - messageCount：命名不重置计数 → 保留既有；**无既有 meta 时由 `deriveMessageCount` 派生，禁写 0**
   *
   * ⚠️ 无既有 meta 分支为何必须派生：内核
   * `messageHistory.forkSession` 是「先 `setRoundIds(newSessionId, ...)` 再
   * `updateSessionMeta(newSessionId, {createdAt})`」——调用时刻 roundIds 已就位而 meta
   * 尚不存在（`setRoundIds` 内的计数回写因 `if (!meta) return` 提前退出）。写 0 会让
   * 分叉会话在 meta 上留下假值 0，而 `getSessionMeta` 见 meta 即直接返回（不走
   * roundIds 占位兜底），于是 `getMessageCount()` 对它返回 0（真值 N*2）。
   */
  private mergeSessionMeta(sessionId: string, meta: Partial<SessionMeta>): SessionMeta {
    const existing = this.metas.get(sessionId);
    const merged: SessionMeta = {
      // 基底 + 覆盖：非本次入参字段（createdAt 等）随基底留存，不被白名单重建丢弃
      ...existing,
      ...meta,
      sessionId,
      // 以下显式行：入参未给时回退既有值（而非被 spread 抹成 undefined）
      autoName: meta.autoName ?? existing?.autoName,
      // ⚠️ 不得回退占位串：占位是「读侧展示兜底」不是数据；写回会压住 autoName（真机实锤）
      displayName: meta.displayName ?? existing?.displayName,
      keyTopics: meta.keyTopics ?? existing?.keyTopics,
      summary: meta.summary ?? existing?.summary,
      // 归档防重快照（同族保护，显式 undefined 不抹既有）：被抹则重启后判「无归档记录」又烧一次 LLM
      archivedMessageCount: meta.archivedMessageCount ?? existing?.archivedMessageCount,
      // 会话级角色包名（同族保护，显式 undefined 不抹既有）：被抹 = 重启回兜底包，只读变可写且无人察觉
      activeRolePackName: meta.activeRolePackName ?? existing?.activeRolePackName,
      origin: meta.origin ?? existing?.origin, // 同族保护：显式 undefined 不抹既有（来源标记不静默丢失）
      pinnedItems: meta.pinnedItems ?? existing?.pinnedItems, // 同族保护：undefined 不抹，清空传 `[]` 仍覆盖
      // 改名/命名非活跃事件：不重置 updatedAt 与计数
      updatedAt: existing?.updatedAt ?? new Date().toISOString(),
      messageCount: existing?.messageCount ?? this.deriveMessageCount(sessionId),
    };
    // 席位不变式（唯一强制点）：本函数是全部 meta 写入的汇合处（`updateSessionMeta` 与
    // 补写都经它），故在这里压一次 = 没有任何调用点能把非法值写进内存或盘上。
    const pin = this.pinnedSeatRolePack(sessionId);
    if (pin && normalizeRolePackName(merged.activeRolePackName) !== pin) {
      this.noteSeatRolePackRejection(sessionId, merged.activeRolePackName);
      merged.activeRolePackName = pin;
    }
    return merged;
  }

  /**
   * 记下「这个席位会话的角色包被拒过的原值」（同一会话只留第一次，取走即清）
   *
   * 为什么留痕点必须与强制点同一处：**两个会强制**的入口（写入点合并、显示期就地纠正）
   * 都要能被用户看见。真机 2026-12-23 实测的漏法就是「纠正跑了、话没说」——`ensureSeatRolePack`
   * 自己把值改成固定包（传入的是**合法值**），写入点因此没有「非法值」可留痕，提示素材恒空。
   */
  private noteSeatRolePackRejection(sessionId: string, rejected: string | undefined): void {
    if (this.seatRolePackCorrections.has(sessionId)) return;
    this.seatRolePackCorrections.set(sessionId, normalizeRolePackName(rejected) ?? '');
  }

  /**
   * 注入席位角色包不变式（协作装配期单点调用；再调用即换判据，便于测试与多工作区复用）
   *
   * @param pin 席位判据：该会话 id 固定用这个包（`resolveSessionId` 现读指针，不缓存值）
   */
  setSeatRolePackPin(pin: { resolveSessionId: () => string | undefined; packName: string }): void {
    this.seatRolePackPin = pin;
  }

  /** 本会话的固定角色包（不是该席位 ⇒ undefined；判据单点，写入点与纠正面共用） */
  private pinnedSeatRolePack(sessionId: string): string | undefined {
    const pin = this.seatRolePackPin;
    if (!pin || pin.resolveSessionId() !== sessionId) return undefined;
    return pin.packName;
  }

  /**
   * 只读形态：某会话此刻的席位固定包（不是席位 ⇒ undefined）
   *
   * 为什么需要一个公开读口：**切包动作必须问在动作之前**。写入点的强制只能保证「盘上不落
   * 非法值」，而切包是「先改活实例、再写盘」两步——写入点纠正盘上值时活实例已经切过去了，
   * 结果是**内存跑非法包、盘上写固定包**的静默分裂（真机 2026-12-22/23 那条缺陷的另一半：
   * 用户切完看着界面没变、盘上也没变，可这一轮的 Agent 行为已经按新包跑了）。
   * 判据仍只有这一处实现，本口只把它露出来，不复制任何比较逻辑。
   *
   * @param sessionId 目标会话
   * @returns 固定包名；不是席位会话 / 未注入席位判据 ⇒ undefined
   */
  public seatRolePackPinFor(sessionId: string): string | undefined {
    return this.pinnedSeatRolePack(sessionId);
  }

  /**
   * 立即把某会话的角色包纠正到席位固定包，并交出「被纠正掉的原值」（未发生 ⇒ undefined）
   *
   * 与写入点强制的分工：写入点保证**任何一次写都不会把非法值落盘**；本口只解决「不用
   * 等到下一次写」——面板显示一条会话时就地问一次，盘上的非法值当场改回。
   *
   * 返回值即提示素材（`assistantRolePackResetNotice(requested, packName)` 的入参）；
   * 取走即清（同一件事只告知一次）。
   *
   * @param sessionId 目标会话
   */
  ensureSeatRolePack(sessionId: string): string | undefined {
    const pin = this.pinnedSeatRolePack(sessionId);
    const meta = this.metas.get(sessionId);
    if (pin && meta && normalizeRolePackName(meta.activeRolePackName) !== pin) {
      // 先留痕（原值当场就看不见了）再写：写入点自己也会强制，但它这轮收到的是**合法值**，
      // 它那边没有「非法值」可留痕 —— 漏掉这一句就是真机 2026-12-23 的「盘上改了、界面不说话」。
      this.noteSeatRolePackRejection(sessionId, meta.activeRolePackName);
      this.updateSessionMeta(sessionId, { activeRolePackName: pin });
    }
    const asked = this.seatRolePackCorrections.get(sessionId);
    if (asked === undefined) return undefined;
    this.seatRolePackCorrections.delete(sessionId);
    return asked;
  }

  /**
   * 更新会话元数据（**唯一写点**）
   *
   * @param sessionId 会话标识（YYYY-MM-DD-sessionName）
   * @param meta 部分元数据（autoName/displayName/keyTopics/summary/createdAt）
   */
  updateSessionMeta(sessionId: string, meta: Partial<SessionMeta>): void {
    this.metas.set(sessionId, this.mergeSessionMeta(sessionId, meta));
    // 盘上已无该会话（只有「不持锁 + 非本进程新建」才可能是被另一窗口删除）：
    // 此时任何补写都会用本进程旧内存复活一个幽灵会话，故放弃并清空内存镜像
    if (
      this.crossProcessLockEnabled &&
      !this.sessionLock.isHeld(sessionId) &&
      !this.locklessCreated.has(sessionId) &&
      !existsSync(this.sessionFilePath(sessionId))
    ) {
      this.metas.delete(sessionId);
      return;
    }
    if (this.resolveWriteScope(sessionId) === 'denied') {
      // 不持锁 ⇒ 延后到持短锁的补写（见 pendingMeta 声明处论证），绝不无锁整写
      this.scheduleMetaFlush(sessionId, meta);
      return;
    }
    this.writeSessionFile(sessionId);
  }

  /**
   * 修改会话标题：手动改名不改 updatedAt，收口到 updateSessionMeta 单一写点
   */
  setSessionTitle(sessionId: string, title: string): void {
    this.updateSessionMeta(sessionId, { displayName: title });
  }

  /**
   * 列出全部会话标题元数据：按 updatedAt 降序（最新在前）
   *
   * 覆盖所有已持久化会话：先取 metas，再补全有 roundIds 但无 meta 的会话。
   */
  listSessionMetas(): SessionMeta[] {
    const all = new Map(this.metas);
    // 补全 round-based 模式的会话（有 roundIds 但无 meta）
    for (const key of this.roundIdsStore.keys()) {
      if (!all.has(key)) {
        const derived = this.getSessionMeta(key);
        if (derived) all.set(key, derived);
      }
    }
    return [...all.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  // ─── Round-based 模式方法 ─────────────────────────────────

  /**
   * 追加 Round ID 到会话（round-based 模式）
   *
   * **同步追加 journal，不整写、不需要锁**：这是「建轮即入会话」（ADR-044）的落盘面。
   * 追加只写自己的行、不读旧内容 ⇒ 另一窗口同时写同一会话也不会互相覆盖；返回即盘面可见
   * ⇒ 视图销毁 / 进程被杀 / 重启都不丢已产生的轮引用。
   *
   * 旧实现整写会话 JSON 并由 `assertSessionWriteAllowed` 把关，代价是「不持锁即拒写」：
   * 面板释放长锁（视图折叠 / 派发租约归还）后，活实例的新轮被判成非法而静默丢失。
   * 轮引用是单调追加，本来就不需要互斥——互斥留给真正会「删」的整写。
   *
   * @param sessionId - 会话 ID
   * @param roundId - 要追加的 Round ID
   */
  /**
   * 登记新轮：去重口径唯一（appendFreshRoundIds），内存态与 journal 同一步更新
   *
   * `fresh` 为空时必须早退——否则 `updateRoundBasedMessageCount` 会做无意义的计数写、
   * `persistAppendedRoundIds` 会为重复 id 白写一行。
   */
  private commitFreshRoundIds(sessionId: string, incoming: readonly string[]): void {
    // 版本锚点比本版新 ⇒ 整档拒写（journal 追加与内存登记都不做）
    if (!isStorageCompatible(this.workspacePath)) {
      console.error('Memora 数据目录版本高于本版，跳过轮引用追加', sessionId);
      return;
    }
    const { fresh } = appendFreshRoundIds(this.roundIdsStore.get(sessionId) ?? [], incoming);
    if (fresh.length === 0) return;
    // 先同步落盘再更新内存：journal 因可疑半行拒绝追加时，不能留下「本进程已登记」
    // 的假象（否则当前视图看似有轮，下次重启却丢失引用）。
    this.persistAppendedRoundIds(sessionId, fresh);
    // persist 在「journal 先于 JSON」时会先并回磁盘旧轮；这里必须基于落盘后的最新
    // 内存再合并，不能用追加前算出的 merged 覆盖掉那些旧轮。
    this.roundIdsStore.set(
      sessionId,
      mergeRoundIds(this.roundIdsStore.get(sessionId) ?? [], incoming),
    );
    // 更新元数据（roundIds 真源为 roundIdsStore，读时派生）
    this.updateRoundBasedMessageCount(sessionId);
    // 刷新后的 updatedAt / messageCount 必须当场落盘（见 persistMetaAfterActivity 论证）
    this.persistMetaAfterActivity(sessionId);
  }

  /**
   * 把活跃事件刷新的 meta 落盘（appendRoundId 之后调用）
   *
   * 病根（2026-12-22 真机）：`commitFreshRoundIds` 只追加 journal，meta 的 updatedAt /
   * messageCount 仅在内存刷新（旧注释写「等下一次属性写落盘」，而属性写可能整轮不来），
   * 于是「本进程看列表是最新的、盘上还是会话创建那一刻」——杀掉扩展宿主重启后，
   * 手机列表从「刚刚 · 已完成」回退成「今天 14:23」，而盘上末轮实际是 17:08。
   * 会话列表时间戳是**盘上事实**，不能只活在内存里。
   *
   * 写盘纪律沿用 `updateSessionMeta` 同一套：不持锁 → 交给持短锁的补写排队，
   * 绝不无锁整写（同文件会被另一窗口的轮次追加覆盖）。
   */
  private persistMetaAfterActivity(sessionId: string): void {
    if (!this.metas.has(sessionId)) return; // 占位 meta 在读点派生，不落一份假 meta
    if (this.resolveWriteScope(sessionId) === 'denied') {
      this.scheduleMetaFlush(sessionId, {});
      return;
    }
    this.writeSessionFile(sessionId);
  }

  appendRoundId(sessionId: string, roundId: string): void {
    this.commitFreshRoundIds(sessionId, [roundId]);
  }

  /**
   * 追加 journal + 保证会话实体（`.json`）存在
   *
   * 两份文件必须同生：`readSessionFiles` 只按 `.json` 枚举会话，**只有 journal 没有 JSON
   * 的会话在扫描面根本不存在** ⇒ 它的轮永远不显示、还会被启动清扫当无引用轮回收。
   * 生产时序里 `createSession` / `setRoundIds` 先于 append，此处是防御（异常时序 / 手工恢复）。
   *
   * 写实体走 `writeSessionFile`（文件不存在 ⇒ 首次创建豁免，不需要持锁）。
   */
  private persistAppendedRoundIds(sessionId: string, ids: readonly string[]): void {
    const jsonPath = this.sessionFilePath(sessionId);
    const needsEntity = !existsSync(jsonPath);
    appendRoundIdsFile(jsonPath, ids);
    if (!needsEntity) return;
    // 实体缺失 ⇒ 本进程从未 load 到这个会话（journal 先于 JSON 的异常形态）：
    // 盘上已有的轮要先并回内存，否则本进程视图缺轮（要等下次启动才看见）
    const onDisk = readRoundIdsFile(jsonPath);
    this.roundIdsStore.set(
      sessionId,
      mergeRoundIds(onDisk, this.roundIdsStore.get(sessionId) ?? []),
    );
    this.writeSessionFile(sessionId);
  }

  /**
   * 批量追加 Round ID 到会话（round-based 模式）
   *
   * 与 appendRoundId 同型：同步追加 journal，一批行一次写入。
   *
   * @param sessionId - 会话 ID
   * @param roundIds - 要追加的 Round ID 数组
   */
  appendRoundIds(sessionId: string, roundIds: string[]): void {
    this.commitFreshRoundIds(sessionId, roundIds);
  }

  /**
   * 获取会话的 Round ID 列表（round-based 模式）
   *
   * @param sessionId - 会话 ID
   * @returns Round ID 数组（按顺序）
   */
  getRoundIds(sessionId: string): string[] {
    return this.roundIdsStore.get(sessionId) ?? [];
  }

  /**
   * 设置会话的 Round ID 列表（round-based 模式）
   *
   * 用于创建新会话或完整替换（如分叉操作）
   *
   * @param sessionId - 会话 ID
   * @param roundIds - 新的 Round ID 列表
   */
  setRoundIds(sessionId: string, roundIds: string[]): void {
    // 版本锚点比本版新 ⇒ 整档拒写（journal 整写与属性文件都不做）
    if (!isStorageCompatible(this.workspacePath)) {
      console.error('Memora 数据目录版本高于本版，跳过设置会话轮引用', sessionId);
      return;
    }
    this.roundIdsStore.set(sessionId, [...roundIds]);

    // 更新元数据（roundIds 真源为 roundIdsStore，读时派生）
    this.updateRoundBasedMessageCount(sessionId);
    // 完整替换表达「删」（分叉裁剪 / 新建），与此前追加语义相反 ⇒ 仍走整写 + 持锁鉴权。
    // 顺序：先鉴权（首次创建在此登记 create 豁免）→ 写 journal → 写属性（建立会话实体）。
    this.assertSessionWriteAllowed(sessionId);
    writeRoundIdsFile(this.sessionFilePath(sessionId), roundIds);
    this.writeSessionFile(sessionId);
  }

  /**
   * 创建新会话元数据（round-based 模式）
   *
   * @param meta - 会话元数据
   */
  createSession(meta: SessionMeta): void {
    // SSOT：SessionMeta 为纯展示 DTO（无 roundIds），设置轮次请走 setRoundIds 真源
    this.metas.set(meta.sessionId, { ...meta });
    this.writeSessionFile(meta.sessionId);
  }

  // ─── 私有辅助方法 ─────────────────────────────────────

  /**
   * 更新已有 meta 的计数与 updatedAt；无 meta 时直接返回，占位项由 getSessionMeta 派生。
   * 计数沿用 roundIds.length * 2，不读取 Round 状态，因此 pending 轮也按两条计，
   * 不等于 countMessagesInRounds 对 pending 只计 user 的真实消息数。
   */
  private updateRoundBasedMessageCount(sessionId: string): void {
    const meta = this.metas.get(sessionId);
    if (!meta) return;

    this.metas.set(sessionId, {
      ...meta,
      messageCount: this.deriveMessageCount(sessionId),
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * 派生会话消息数（round-based 固有语义：`roundIds.length * 2`）——**单一真源**。
   *
   * 与内核 `inMemorySessionStore.deriveMessageCount` 同款（内核注释明示「派生逻辑单一真源
   * = deriveMessageCount」）：本文件四处消费（`getSessionMeta` 占位兜底、`truncateFrom`
   * 截断同步、`append/setRoundIds` 计数回写、`updateSessionMeta` 无 meta 兜底）一律经本
   * 方法，**禁止各写一遍 `length * 2`**——派生口径一旦变化（如改为只计已收场轮），
   * 散落实现必漏改其一，meta 与 roundIds 立刻分叉。
   */
  private deriveMessageCount(sessionId: string): number {
    const roundIds = this.roundIdsStore.get(sessionId) ?? [];
    return roundIds.length * 2;
  }

  // ─── 上次停留时刻（会话级属性，宿主扩展能力，非 ISessionStore 契约） ───

  /**
   * 某会话能否在本地解析出实体（有 meta 或有 roundIds）
   *
   * 与 `getInitialSessionId` 的采信判据同源（那里原本是内联两行，这里抽出来给形态恢复复用）：
   * 形态 + 座位恢复时必须先确认「这条会话磁盘上真存在」，否则会把已删会话恢复成座位，
   * 用户看到的是空屏却零报错（与停留记录的坑同一个）。
   */
  isResolvable(sessionId: string): boolean {
    return this.metas.has(sessionId) || this.roundIdsStore.has(sessionId);
  }

  /**
   * 形态恢复一次取全「这条会话还在不在 / 是不是托管出生」
   *
   * 两件事同源（会话存储），合成一个查询是为了让面板依赖只多一行；判据本身不新增：
   * 存在性复用 `isResolvable`（与 `getInitialSessionId` 同一口径），出生来源取 `origin`。
   *
   * @param sessionId 目标会话
   * @returns `resolvable` = 本地能解析出实体；`hostedBorn` = 出生来源是托管
   */
  sessionFacts(sessionId: string): { resolvable: boolean; hostedBorn: boolean } {
    return {
      resolvable: this.isResolvable(sessionId),
      hostedBorn: this.metas.get(sessionId)?.origin === 'hosted',
    };
  }

  /**
   * 启动初始会话 = **唯一判据点**（chatPanel 构造时消费）
   *
   * 优先级：本进程内刚停留的会话 → 会话文件里 `lastActiveAt` 最大者 → 不可用则退回
   * 「最近写入」的会话（updatedAt 降序 [0]）→ 再无则空串（空串的语义 = 从未有过会话，
   * 由宿主 `ensureInitialSession` 建首个会话）。
   *
   * 为何必须做存在性校验：内核 `switchToSession` 对**不存在的会话不报错**（加载消息返空、
   * 循环工作记忆清空）⇒ 陈旧记录的后果是「静默切到一个空会话」，用户看到空屏却零报错，
   * 比抛错更难排查。故停留记录必须能在本地解析出实体（有 meta 或有 roundIds）才采信。
   *
   * 为何不记住空会话：新建后未发消息的会话在其会话文件里既无 meta 也无 roundIds
   * ⇒ 重启后无法与「已被删除的会话」区分。不赌，统一退回最近写入的会话；
   * 用户丢的只是一个还没写东西的空壳，而赌输的代价是空屏（不带伤优先）。
   */
  getInitialSessionId(): string {
    // 本进程内的停留（setLastActiveSession 刚写过的情况）优先，且必须能解析出实体
    const inMemory = this.lastActiveSessionId;
    if (inMemory && this.isResolvable(inMemory)) {
      return inMemory;
    }
    // 持久化真源 = 会话文件里的 `lastActiveAt`（会话自身属性，取最大者）；同样只采信可解析的会话
    let latestSessionId = '';
    let latestAt = '';
    for (const [sessionId, at] of this.lastActiveAtStore) {
      if (!this.isResolvable(sessionId)) continue;
      if (at > latestAt) {
        latestSessionId = sessionId;
        latestAt = at;
      }
    }
    if (latestSessionId) return latestSessionId;
    // 旧数据 / 从未停留过：退回「最近写入」（updatedAt 降序的 [0]）
    return this.listSessionMetas()[0]?.sessionId ?? '';
  }

  /**
   * 记录「用户正停在这个会话」——宿主在切会话 / 新建 / 分叉三条路径上调用
   *
   * 幂等：同值不重复落盘。切会话在 UI 上可能被重复触发（含 `switchToSession` 的提前返回
   * 路径），每次重写会话文件毫无收益，且会放大写入失败面。
   *
   * 落盘位置 = **该会话自己的文件**（`lastActiveAt`），不是全局共享文件：导航只触碰被停留
   * 的那个会话文件；两进程停在不同会话时互不覆盖。空壳会话（无 meta/roundIds）不落盘。
   *
   * 同步写（非异步排队）：这是「关掉插件前排最后发生的事」，异步写会在进程退出瞬间丢。
   * 本字段**非数据路径**：丢了只退回「最近写入」会话，不影响任何会话 / 轮次可见性。
   * 因此写盘失败（典型：该会话正被另一窗口持有，本进程无写权）只降级为内存态，**不上抛**——
   * 非数据字段不该把「切会话」变成一条错误提示。
   */
  setLastActiveSession(sessionId: string): void {
    if (!sessionId || this.lastActiveSessionId === sessionId) return;
    this.lastActiveSessionId = sessionId;
    this.lastActiveAtStore.set(sessionId, new Date().toISOString());
    try {
      this.writeSessionFile(sessionId);
    } catch (err) {
      console.warn(`Memora 停留时刻未落盘（仅内存生效）：${sessionId}`, err);
    }
  }
}

/**
 * 聊天面板消费的会话存储契约（**宿主扩展面的单一真源**）
 *
 * 迁自 chatPanel 内联定义：该文件已逼近 `max-lines` 基线（新增优先外置，不再往主文件堆），而本类型描述的
 * 正是本文件实现的类，放这里语义更近、面板也不必为契约变更反复腾行。
 *
 * 组成 = 内核 `ISessionStore` + 宿主扩展能力（删会话返回被回收轮 / 截断 / 标题元数据 /
 * 留存分组 / 导航指针）。`Omit<ISessionStore,'deleteSession'>` 的理由：避免内核契约
 * `void` 签名与宿主扩展 `string[]` 签名做方法交集导致返回类型坍缩。
 */
export type HostSessionStore = Omit<ISessionStore, 'deleteSession'> & {
  deleteSession: (sessionId: string) => string[];
  truncateFrom: (date: string, session: string, roundId: string) => RoundTruncateResult;
  listSessionMetas: () => SessionMeta[];
  getSessionMeta: (sessionId: string) => SessionMeta | undefined;
  archiveSession: (sessionId: string) => boolean;
  unarchiveSession: (sessionId: string) => boolean;
  isArchived: (sessionId: string) => boolean;
  listArchivedIds: () => string[];
  /** 启动初始会话（导航指针优先，见 `getInitialSessionId`）：SESSION-RESUME-1 */
  getInitialSessionId: () => string;
  /**
   * 该会话能否在本地解析出实体（有 meta 或有 roundIds）
   *
   * 形态 + 座位的启动恢复用它做「座位还在不在」的校验：已删会话不能被恢复成座位。
   */
  isResolvable: (sessionId: string) => boolean;
  /** 恢复形态时一次取全「还在不在 / 是不是托管出生」（判据同 `isResolvable`） */
  sessionFacts: (sessionId: string) => { resolvable: boolean; hostedBorn: boolean };
  /** 记录上次停留会话：切会话 / 新建 / 分叉三条路径的单一写点 */
  setLastActiveSession: (sessionId: string) => void;
  /**
   * 获取会话跨进程写锁（不等待）；false = 该会话正在另一个窗口中使用
   *
   * 长持有：本面板进入过的会话（切换/新建/分叉时拿，切走不释放，面板销毁 / 实例关闭时放）；
   * 短持有：历史菜单归档/删除这类对非当前会话的一次性写（拿→写→放）。
   */
  acquireSessionLock: (sessionId: string) => Promise<boolean>;
  /** 释放会话跨进程写锁（未持有则忽略） */
  releaseSessionLock: (sessionId: string) => void;
  /**
   * 就地纠正席位角色包并交出「被纠正掉的原值」（未被纠正 ⇒ undefined）
   *
   * 面板显示某条会话时调一次（回放时机）；判据与写入点强制是同一个不变式（{@link setSeatRolePackPin}）。
   */
  ensureSeatRolePack: (sessionId: string) => string | undefined;
};

/**
 * 记忆管理器 — 统一的记忆读写入口。
 * 写方法多以 writeXxx 前缀区分写操作（`softDeleteRoundSummaries` 是联动软删例外）。同步返回避免数据不一致；每层只返回前 N 条 + 总数（轻量）。
 * 职责边界：本类只做存储读写与查询。**记忆的写时治理**（supersede 取代判定）不在此——
 * 它在 `roundSummaryGenerator` 的写入路径上。曾有「语义去重归 DedupManager、冲突检测/建议归
 * MemoryAdvisor」的分工，二者已随 GOVERNANCE-SRC-1（2026-10-18）整链退役，勿按旧注释查找。
 */
import type { Memory } from '@/memory/types.js';
import { SOURCE_LABELS } from '@/memory/types.js';
import type { IMemoryStorage } from '@/memory/storageInterface.js';
import { hasActiveSuperseder } from '@/memory/supersedeResolve.js';
import { findRoundSummaries } from '@/memory/roundSummaryLookup.js';
import type { MessageHistory } from '@/agent/messageHistory.js';
import type { AgentLoop } from '@/agent/loop.js';
import { configError } from '@/utils/errors.js';
import { truncate } from '@/utils/strings.js';

// ─── 常量 ────────────────────────────────────────────────

/** 工作记忆预览条数（最近 N 条） */
const WORKING_PREVIEW = 5;
/** 内容预览字符数（快照层） */
const CONTENT_PREVIEW_LEN = 80;
/** 搜索结果内容预览字符数（比快照层略长，便于用户判断相关性） */
const SEARCH_PREVIEW_LEN = 120;

// ─── 类型 ────────────────────────────────────────────────

/** 记忆快照（3 层：工作 / Bootstrap / 归档） */
export interface MemorySnapshot {
  /** 第 1 层：工作记忆（messages 数组） */
  working: WorkingMemorySnapshot;
  /** 第 2 层：Bootstrap 记忆 */
  bootstrap: BootstrapSnapshot;
  /** 第 3 层：归档记忆（round-summary） */
  archive: ArchiveSnapshot;
}

/** 第 1 层：工作记忆快照 */
export interface WorkingMemorySnapshot {
  total: number;
  preview: Array<{
    role: 'system' | 'user' | 'assistant' | 'tool';
    contentPreview: string;
    contentLength: number;
  }>;
}

/** 第 2 层：Bootstrap 记忆快照 */
export interface BootstrapSnapshot {
  total: number;
  items: Array<{
    id: string;
    /** 来源标签（开放字符串） */
    source: string;
    name: string;
    contentPreview: string;
  }>;
}

/** 第 3 层：归档记忆快照（round-summary） */
export interface ArchiveSnapshot {
  archiveCount: number;
  currentSession: string;
  /** 当前会话全名（含日期前缀） */
  currentSessionName: string;
  hint: string;
  /** 归档记忆来源分布 */
  stats: {
    'round-summary': number;
  };
}

/** Agent 记忆搜索结果（cli 友好的扁平结构） */
export interface AgentSearchHit {
  /** 记忆唯一标识（存储层 memory.id 原样透传；round-summary 为三段式 `round-summary:${sessionName}:${roundId}`，见 roundSummaryMemoryId） */
  id: string;
  name: string;
  /** 来源标签 */
  source: string;
  /** 内容预览（截断到 120 字符） */
  contentPreview: string;
  /** 创建时间（ISO 8601，供 UI 时间筛选） */
  createdAt?: string;
  /** 最近使用时间（ISO 8601，工具命中即 touch 刷新，§3.3/§5.2 事实字段：LLM 按此定「最近使用优先」） */
  accessedAt?: string;
  /** 溯源（round-summary 命中项）：会话标识（YYYY-MM-DD-sessionName，trace_summary 参数直通） */
  sessionId?: string;
  /** 溯源（round-summary 命中项）：轮次 ID（trace_summary 参数直通），LLM 零解析直用 */
  roundId?: string;
}

/** 记忆库统计数据 */
export interface AgentStats {
  /** 按来源标签分组的记忆数量 */
  bySource: Record<string, number>;
  /** 记忆总数 */
  total: number;
}

// ─── 类 ──────────────────────────────────────────────────

export class MemoryInspector {
  /**
   * 构造记忆管理器。本类不持有任何 advisor——原 `sourceHealth` / `suggest` 曾由 Agent 门面直连
   * `MemoryAdvisor`（消除 3 层代理），该类已随 GOVERNANCE-SRC-1（2026-10-18）整链退役。
   */
  constructor(
    private readonly index: IMemoryStorage,
    private readonly loop: AgentLoop,
    private readonly history: MessageHistory,
  ) {}

  // ─── 只读查询（IMemoryStorage 透传） ───────────────────

  /** 列出回收站软删除记忆。limit<=0 或 undefined 表示不设上限，否则返回最近 N 条（默认 undefined=全部）。 */
  listDeleted(limit?: number): Memory[] {
    return this.index.listDeleted(limit);
  }

  /** 按 ID 获取软删除记忆（用于 restore/purge 前存在性校验，单条精确查询免全量扫描） */
  getDeletedById(id: string): Memory | null {
    return this.index.getDeletedById(id);
  }

  /** 按 ID 获取单条活跃记忆（已软删除的返回 null） */
  getById(id: string): Memory | null {
    return this.index.getById(id);
  }

  /** 按来源标签获取记忆列表（生产唯一实指 = 'round-summary'；'persona'/'rule' 等为残留兼容标签，不写入记忆库） */
  getBySource(source: string): Memory[] {
    return this.index.getBySource(source);
  }

  /**
   * 列出活跃记忆（供宿主记忆管理面板），按 accessedAt 降序。
   * searchByKeyword() 拒绝空查询防"静默全量返回"误用；list() 是显式声明列举——但**默认仍带 50 条上限**
   * （安全默认，与 listDeleted 的 undefined=全部 语义刻意不同）。需要全量的调用方须
   * 显式传入上限（如 stats().total），否则静默截断。
   */
  list(limit = 50): Memory[] {
    return this.index.search('', limit);
  }

  // ─── 快照 ─────────────────────────────────────────────

  /** 统一查看记忆快照（3 层）：纯只读、同步返回、每层只返回前 N 条 + 总数。 */
  snapshot(): MemorySnapshot {
    // 第 1 层：工作记忆（AgentLoop 的 messages 数组）
    const workingFull = this.loop.getMessages();
    const workingTotal = workingFull.length;
    const working = workingFull.slice(-WORKING_PREVIEW);

    // 第 2 层 Bootstrap 恒空：设定记忆唯一归角色包，索引不再新增，rolePackPrompt 承载规则注入。
    // 保留空壳形状。本快照方法当前无生产消费（宿主治理面走 stats/list/searchByKeyword），
    // 此层仅为三段形状兼容保留，勿当作活跃数据源。

    // 第 3 层：归档记忆计数（round-summary，记忆库唯一对话记忆）
    const roundSummaryCount = this.index.countBySource(SOURCE_LABELS.ROUND_SUMMARY);
    const archiveTotal = roundSummaryCount;

    return {
      working: {
        total: workingTotal,
        preview: working.map(
          (m: { role: 'system' | 'user' | 'assistant' | 'tool'; content: string }) => ({
            role: m.role,
            contentPreview: m.content.slice(0, CONTENT_PREVIEW_LEN),
            contentLength: m.content.length,
          }),
        ),
      },
      bootstrap: {
        total: 0,
        items: [],
      },
      archive: {
        archiveCount: archiveTotal,
        currentSession: this.history.session ?? '(none)',
        currentSessionName: this.history.currentSessionName ?? '(none)',
        hint: '调 listAllSessions() 获取文件清单',
        stats: {
          'round-summary': roundSummaryCount,
        },
      },
    };
  }

  // ─── 搜索 ─────────────────────────────────────────────

  // ⚠️ 原 `search()`（同步关键词搜索）已于 **4.0.0 移除**：被下方 `searchByKeyword()` 完全取代
  // （后者含 superseded 过滤 / excludeRoundIds 互斥 / accessedAt 刷新 + 溯源揭示），
  // 移除前已实测零生产消费、零宿主消费（宿主只调 `searchByKeyword`）。
  // 旧版它标 `@deprecated` 却仍列在随包 API 文档里当正常方法——属「退役不彻底」的僵尸出口，
  // 在 major 版本一并清掉。勿按旧文档找回该入口，一律用 `searchByKeyword()`。

  /**
   * 搜索记忆（纯关键词单通道，无向量通道、无融合排序）。
   *
   * 边界声明（分层分轨）：searchByKeyword 是「记忆搜索工具」，不是召回管线——不应用 L1/L2 分层、
   * 不进池策略（preference 无条件进池 / intent 排除）、不做 cap 内分配（capTokens / minSemanticShare）。
   * 分层分轨原属「召回编排」`recall()`；**现行实现中已无任何召回编排**，
   * 搜索工具只暴露过滤后的结果，供宿主/上层按需自取（见 memory-as-summary §4.5 边界标注）。
   *
   * 无语义（向量）通道：embedding 写端从未接通，语义通道生产从未生效，已随 B0 收编整体移除
   * （vectorStore / embedding 配置段全删），工具描述亦已明文否认——此处仅存「为何无向量通道」的
   * 历史说明，非现行能力宣称。设计依据：主流 agent（Anthropic Memory tool / Claude Code /
   * Librarian Pattern）已实证「LLM 消费者 + 小语料」下纯关键词足用，LLM 会自主改述重试（工具
   * 描述已提示）。cache-recompute 形态为预留补回位（见 memory-as-summary §4.5），等真实
   * 「关键词搜不到」复现再按缓存重算形态补回。
   *
   * @param excludeRoundIds 排除的轮次 ID 集合（可选）：这些轮次的 round-summary 已被装配期载入正文，
   *                       不重复返回（工具召回与装配期正文互斥，§5.1）；缺省不过滤。
   */
  async searchByKeyword(
    query: string,
    limit = 10,
    excludeRoundIds?: ReadonlySet<string>,
  ): Promise<AgentSearchHit[]> {
    if (!query || query.trim() === '') {
      throw configError('搜索关键词为空', 'searchByKeyword() 需要非空 query', [
        '传入非空字符串关键词',
      ]);
    }
    if (limit <= 0 || !Number.isInteger(limit)) {
      throw configError('无效 limit', `limit 必须是正整数，收到 ${limit}`, [
        '使用 limit = 10（默认值）',
      ]);
    }

    // 单个通道：纯关键词搜索（无向量通道、无融合排序、**无 FTS 索引**）——顺序由存储层
    // 按 `accessedAt` 倒序给出（§5.2 2026-10-19 改定案：承认时间主序），命中本身不产生次序。
    const keywordResults = this.index.search(query, limit);
    // 前置 superseded 过滤：被「现存且活跃」摘要取代的摘要不作为当前事实返回
    // （仍保留可回溯，trace_summary 可精确取原文）；悬空指针（替代物已移除/软删）视为未取代，
    // 旧摘要回退为当前版本——判据见 supersedeResolve.hasActiveSuperseder。
    // 本过滤在 index.search 取回 top-limit 之后执行、被取代者不补位——已知边界：被取代条目
    // 占槽位时返回可能少于 limit（不扩量重查；与 excludeRoundIds 的「不补位」同形态）。
    const active = keywordResults.filter((m) => !hasActiveSuperseder(m, this.index));
    // 工具召回与装配期内容互斥（§5.1）：排除「正文或摘要已在眼前」轮次的 round-summary，
    // 避免 LLM 拿回眼前内容的摘要重复（excludeRoundIds 由调用方按 loop.getExclusionRoundIds 精确派生，
    // = 视图内 ∪ 被替换 ∪ 在途，天然不含当轮）。
    // 被排除者不补位（工具语义）：返回更聚焦的结果即可，不强制凑满 limit。
    const unexcluded =
      excludeRoundIds && excludeRoundIds.size > 0
        ? active.filter((m) => !m.roundId || !excludeRoundIds.has(m.roundId))
        : active;
    // 截断到 limit。排序**不由本层再动**：存储层已按 accessedAt 倒序（§5.2 2026-10-19 改定案），
    // 本层只做过滤与截断，不重排/不分档（重排会造第二种次序判据）。accessedAt 同时随命中项
    // 作为事实字段揭示（工具命中 touch 刷新），供 LLM 判断新鲜度。
    const result = unexcluded.slice(0, limit);

    return result.map((memory) => ({
      id: memory.id,
      name: memory.name,
      source: memory.source,
      contentPreview: truncate(memory.content, SEARCH_PREVIEW_LEN),
      createdAt: memory.createdAt,
      accessedAt: memory.accessedAt,
      // 结构化溯源（§3.3「返回」行）：round-summary 命中项显式附 sessionId/roundId，
      // 与 trace_summary 参数直通——LLM 零解析直用，不得隐式编码进 name 字段。
      // 字段值源：round-summary 顶层持久化 sessionName（= YYYY-MM-DD-sessionName，即 trace_summary 的 sessionId）
      // + roundId；metadata 不在存储契约的保证范围内，故不从 metadata 读。
      sessionId: memory.sessionName,
      roundId: memory.roundId,
    }));
  }

  // ─── 统计 ─────────────────────────────────────────────

  /** 记忆库统计：用 getAllSources() 一次查询来源分布（含宿主自定义标签），避免逐 source 多次 count */
  stats(): AgentStats {
    const total = this.index.count();

    const sourceMap = this.index.getAllSources();
    const bySource: Record<string, number> = {};
    for (const [source, count] of sourceMap) {
      if (count > 0) bySource[source] = count;
    }

    return { bySource, total };
  }

  // ─── 写操作（writeXxx 前缀，IMemoryStorage 透传） ───

  /** 插入或更新记忆 */
  writeUpsert(memory: Memory): void {
    this.index.upsert(memory);
  }

  /** 软删除记忆（写入 deletedAt） */
  writeDelete(id: string): void {
    this.index.delete(id);
  }

  /**
   * 随问答闭环删除的摘要记忆软删：Round 引用归 0 被物理删除后联动。
   *
   * 软删即脱钩：命中 roundId 的 round-summary 清空溯源（sessionName/roundId）后再软删——
   * 原会话/轮已不存在（物理回收），溯源悬空无意义；恢复后即为「无需溯源的独立记忆」。
   * metadata 不在存储契约的保证范围内，故不用标记位，直接清顶层溯源字段最简。
   * 治理页单条软删（writeDelete）不清溯源：误删恢复仍保留关联。
   *
   * @param roundIds 被物理删除（引用归 0）的 Round ID 集合
   * @returns 软删的摘要数量（0 = 无可联动记忆）
   */
  softDeleteRoundSummaries(roundIds: string[]): number {
    if (roundIds.length === 0) return 0;
    const idSet = new Set(roundIds);
    // 寻址单源：与 GC 的 cleanUpRoundSummary 共用同一选择集（roundSummaryLookup），
    // 分叉仅在处置动作（软删+脱钩 vs 物理 purge，见 memory-as-summary.md §5.1）
    const roundSummaries = findRoundSummaries(this.index, idSet);
    let count = 0;
    for (const memory of roundSummaries) {
      // 脱钩溯源（覆盖写为无溯源副本，仅清除顶层字段不动内容/权重）→ 软删进回收站
      this.index.upsert({ ...memory, sessionName: undefined, roundId: undefined });
      this.index.delete(memory.id);
      count++;
    }
    // 无需在此收敛悬空取代指针：消费侧 hasActiveSuperseder 把悬空指针视为未取代，
    // 被移除替代物的旧摘要自动回退为当前版本（见 supersedeResolve.ts），与移除路径解耦。
    return count;
  }

  /** 恢复软删除记忆（清除 deletedAt） */
  writeRestore(id: string): void {
    this.index.restore(id);
  }

  /**
   * 物理删除记忆（不可恢复）。IMemoryStorage.purge 为同步 void（无返回值、无异步弧），
   * 宿主经 IPC 同步消费——无 fire-and-forget/catch 可言，注释按事实陈述。
   */
  writePurge(id: string): void {
    this.index.purge(id);
  }

  /** 清理 deletedAt 早于 before 的软删除记忆（宿主入口显式调用；保留期归宿主策略，当前默认 30 天） */
  writePurgeExpired(before: Date): number {
    return this.index.purgeExpired(before);
  }
}

/**
 * Memora — 通用 Agent 纯逻辑库（Node.js，零 native 依赖）
 * 公共导出面：宿主项目通过本入口 import 接入；持久化/搜索/会话等宿主能力均经接口注入。
 * 导出面口径（2026-10-06 收敛定案）：只收「宿主生产/测试消费」或「README / docs/memora-api-reference.md §十六
 * 明文承诺」的符号；其余一律为内部实现，不挂公共面（新增导出前先过这两条判据）。
 * 机器对账：publicApiSurfaceGuard.test.ts 双向断言（未登记公开 / 手册幻觉符号均红），挂面动作先过守卫。
 * 类型依赖方向单向（agent → memory → utils；agent → llm；agent → security），详见 module-inventory.md。
 */

// ─── 库导出：供宿主项目 import 接入 ──────────────────────
export { Agent } from '@/agent/agent.js';
// 宿主退出中止信号理由工厂（DSK-253）：宿主下线中止在途轮时构造 AbortSignal.reason，
// 内核据此把 stopReason 判为 'shutdown'（区别于用户停止）；宿主不手写 reason 名称。
export { createHostShutdownAbortReason } from '@/agent/abortReason.js';
// 插话受理三态（`queued` / `queued-unpersisted` / `rejected-limit`）：宿主据此分别
// 「静默上屏」「提示已生效但未写入历史」「提示达上限未送出」，折叠成 boolean 必误导用户重发。
export type { InterjectOutcome } from '@/agent/agent.js';
export type {
  AgentChunk,
  ThinkingPhase,
  LlmErrorCategory,
  UIMessages,
  ArchiveMode,
  AgentOptions,
  AgentContext,
} from '@/agent/types.js';
export { AGENT_CONSTANTS, LOOP_CONSTANTS } from '@/agent/constants.js';
// 上下文窗口解析（单一真理源公式）：宿主在构造 Agent 前将 provider.contextWindow 与
// 用户全局上限解析为单一 maxContextTokens 数字，避免跨宿主镜像 min 逻辑
export { resolveContextWindow } from '@/agent/budget.js';
// 上下文占用快照组装（SSOT 单点）：宿主历史会话重算占用时与内核 prepare 共用同一收敛口径
export { estimateOccupancy } from '@/agent/budget.js';
// token 估算（CJK 感知，零状态纯函数）：消息序列口径（先累计后取整，与运行时 prepare 同源），
// 宿主历史会话重算占用用它。estimateTokensText 原为内部实现（「不挂公共面」是当时无消费面的
// 决定），2026-10-20 起**宿主注入量归因（HOST-CTX-6②）**需要单段文本计量——若宿主自估
// （自写 CHARS_PER_TOKEN）就是第二真理源，与内核运行时口径漂移只是时间问题，故挂出。
// ⚠️ 单段用本函数；逐段调用会放大取整误差，多段一律 estimateTokensMessages。
export { estimateTokensMessages, estimateTokensText } from '@/agent/contextManager.js';
export { type AgentForkResult } from '@/agent/managers/sessionManager.js';
// 第二级压缩的目标枚举（target 值域）。
// ⚠️ 中文标签表 `COMPRESS_TARGET_LABELS` **不进公开面**（SSOT-OWNERSHIP-1）：展示文案归消费者，
// 内核只出枚举；消费者自建 `Record<CompressTarget, string>` —— 穷尽键仍在消费者侧编译期兜住，
// 「加枚举忘补文案」依旧是红闸，只是红在消费者的构建里。
export type { CompressTarget } from '@/agent/loop.js';
export type { SessionManager } from '@/agent/managers/sessionManager.js';
export type {
  ToolDefinition,
  ToolHandler,
  ToolContext,
  WriteExtensions,
} from '@/agent/toolExecutor.js';
// WRITE_PATH_EXTRACTORS：「按 args.path 改盘的内置工具」清单（契约钉 + 宿主派生面）。
// 「什么算写盘工具」的唯一判据 = `builtinTools.resolveWriteCapability`（读定义行 `diskWrite` 声明，
// 缺省 fail-closed 归 'opaque'）；loop 写序闸 / 写后缓存失效 / 护栏 / 确认入口派生全部经它。
// 本表不再是串行闸判据；宿主改动追踪（fileChangeTracker）仍据其 keys 派生**旧事件兜底**集合
//（现行事件已按该派生点上报 diskWrite）。
export { WRITE_PATH_EXTRACTORS } from '@/agent/toolResultCache.js';
// 内置工具面清单（可发现性 SSOT）：宿主角色包编辑 UI 经本函数取「内核内置工具名 + 分组」候选，
// 派生自 builtinTools.ALL_BUILTIN_TOOL_DEFS（禁另造名字表）。是内置子集非全集（宿主/MCP/包内
// 工具不在内）⇒ UI 只能作候选提示 + 保留手输，勿画封闭多选框（详见本函数注释）。
export { listBuiltinToolFaces } from '@/agent/builtinTools.js';
// 角色包（Role Pack）：文件夹形态（manifest.json 核心控制 + 独立内容文件）。
// 只挂宿主/文档消费的装配元类型；装配结果/策略/团队/能力等子类型随签名推断可用，为内部实现
export type { RolePackMeta, RolePackTool, RolePackToolApproval } from '@/role-pack/types.js';
export { BUILTIN_FALLBACK_PACK, MAX_TEAM_MEMBERS } from '@/role-pack/constants.js';
export { RolePackManager } from '@/role-pack/rolePackManager.js';
// 挂载解析（S1a）：宿主装配期唯一解析点（记录 → 该角色可见的池内物件引用）；内核只收展开后的名字
export { resolveMounts, findDanglingMounts, NO_SKILL_MOUNT_REF } from '@/role-pack/mounts.js';
export type { MountRecord } from '@/role-pack/mounts.js';
// 多根工作区路径解析（DSK-404）：宿主与内核共用同一前缀/歧义判据与规范相对路径口径。
export { resolveProjectPath, formatWorkspacePath } from '@/utils/projectRoots.js';
export type { ProjectRoot } from '@/utils/projectRoots.js';
// 技能管理器：宿主「无 Agent 的配置面编目」用（草稿页技能清单 / 冷启动无会话实例）。
// 与 RolePackManager 同一先例：装配期 Agent 内部构造该类，宿主只读式独立构造（不碰会话/写盘）。
export { SkillManager } from '@/skill/skillManager.js';
// UI 键面唯一来源：宿主角色编辑 UI 从这里取键名/控件形态/值域，禁自维护键清单副本
export { describeStrategyKeys } from '@/role-pack/strategyKeys.js';
export type { StrategyKeyFace } from '@/role-pack/strategyKeys.js';
// 角色包格式校验器（文本形态入口）：manifest.json 唯一核心控制文件 + companion 内容红线检测
// （宿主持有文件文本，经 validateManifestText 保存前校验，宿主不重写判据——
//   方案-角色包编辑UI / role-pack-validation-flow 承诺面；内存对象形态 validateManifest
//   为内核内部实现，随签名推导可用）
export { validateManifestText } from '@/role-pack/validator.js';
export type {
  MemoryInspector,
  MemorySnapshot,
  WorkingMemorySnapshot,
  BootstrapSnapshot,
  ArchiveSnapshot,
  AgentSearchHit,
  AgentStats,
} from '@/agent/managers/memoryInspector.js';
// 作品投影只出类型不出类：Manager 为 Agent 实例级组件（宿主经 agent.works 访问器消费），
// 出类会引导宿主绕过 Agent 生命周期自建实例
export type { RegisterWorkResult, WorkProjectionEntry } from '@/agent/managers/workProjection.js';
// accumulateStream: 宿主可复用的 LLM 流式响应累积工具（用于生成标题、描述等短文本）
export { accumulateStream } from '@/agent/managers/streamAccumulator.js';
// agent.polish getter 返回值类型，消费者可独立标注变量类型
export type { PolishResult } from '@/agent/managers/textPolishManager.js';
// 记忆即摘要架构：轮次摘要生成器为内核内部组件（Agent init 装配），不挂公共面
export { loadConfig } from '@/config/loader.js';
// LLM Provider 构造（边界：provider 选择/默认值归宿主，内核只做实例构造与校验）：
//   createProviderFromConfig —— 【规范入口】宿主传入 baseUrl+model+apiKey，校验后创建。
//   createLlmProvider（从整份 Config 解析激活 provider）为内核内部便利实现，不挂公共面。
export { createProviderFromConfig } from '@/llm/factory.js';
export type { ProviderConfig } from '@/llm/factory.js';
export type { LlmProvider, ChatOptions } from '@/llm/provider.js';
// 图片引用模型（多模态输入）：宿主采集侧构造 ImageRef 并经 ImageResolver 端口物化 base64。
// ImageResolver 是 type 别名（函数签名），公开成员面守卫对其无成员可查，导出不触基线；
// ImageRef 是 interface，须在 publicMemberSurfaceGuard EXPECTED 补登记（见该测试）。
export type { ImageRef, ImageResolver } from '@/llm/provider.js';
// 图片按路径摄取端口（read_image）：内核只定类型、宿主实现。含「从磁盘读图」的宿主语义，
// 故归 agent 层（不进 llm 层）；ImageReadResult 是联合 type 别名，公开成员面守卫无成员可查。
export type { ImageReadPort, ImageReadResult } from '@/agent/types.js';

// 单图 token 折算（方案 §5.9）：宿主入口限额要用「图片 token ≤ contextWindow 25%」（§6.7 / G3）
// 做准入判断。若宿主另写一份 ceil(w/28)×ceil(h/28) 与上界 clamp，就是同一公式的第二份实现——
// 将来调上界时必漂移（现行 1568 已登记为 OpenAI high 低估的已知缺口）。故在此**单点导出**，
// 宿主 import 复用，不在任何侧重算。函数公开不触成员面守卫，登记见 publicApiSurfaceGuard。
export { imageTokens } from '@/agent/contextManager.js';
export type { LlmChunk, ProviderRouter } from '@/llm/types.js';
// OpenAICompatibleProvider 为内部实现类：构造函数不做 baseUrl/model 校验，须经 createProviderFromConfig
// 工厂校验后创建。不对外暴露，外部宿主一律走 createProviderFromConfig。
export type { Config } from '@/config/loader.js';
// 事件系统（事件名常量表 AGENT_EVENTS 为内核内部实现，订阅用字符串字面量或 AgentEventName 类型）
export { TypedEventEmitter } from '@/utils/eventEmitter.js';
export type { AgentEventMap, AgentEventName, AgentEventHandler } from '@/utils/eventEmitter.js';
// 会话标识格式契约（SSOT 单点）：date/session 双向转换唯一真理源，宿主导入后不再手写 slice/split
export { buildSessionId, splitSessionId } from '@/utils/time.js';

// ─── 可观测性导出 ────────────────────────────────────────
export type { ITracer, ISpan, AgentMetrics } from '@/agent/tracer.js';
// NOOP_TRACER 为内核内部兜底实现（未注入 tracer 时的零开销降级），不挂公共面
// （PUB-API-PRUNE-4 收面：宿主零消费；要「不追踪」只需不传 tracer，无需引用它）
export { TRACE_SPANS } from '@/agent/tracer.js';

// ─── 记忆层导出 ──────────────────────────────────────────
export { SOURCE_LABELS, SUMMARY_TYPES } from '@/memory/types.js';
// 冲突检测基于 supersededBy 判定，无需记忆关系图谱
export type { Memory } from '@/memory/types.js';
/**
 * 记忆解析器（宿主读档复用内核校验，避免宿主另写一份字段白名单）
 * 白名单构造：剥离未知字段（旧档 score 等），见 src/memory/types.ts
 */
export { parseMemory } from '@/memory/types.js';
// escapeLike 为记忆层内部 SQL LIKE 转义工具（内核 SQLite 实现自用；宿主 SQL 后端须自行转义 `%`/`_`），不挂公共面
export { validateSource } from '@/memory/sourceValidation.js';
export type { SourceValidationSeverity } from '@/memory/sourceValidation.js';
// 存储层抽象：宿主项目可实现 IMemoryStorage 接口注入 Agent
// （InMemoryStorage 内存实现为内核内部/测试默认，不挂公共面——PUB-API-PRUNE-2 收面）
export type { IMemoryStorage, ReadOnlyMemoryStorage } from '@/memory/storageInterface.js';
// SQLite 落盘实现（node:sqlite 内建模块，零第三方依赖）：只出工厂不出实现类——
// 宿主经 createNodeSqliteStorage(dbPath) 消费；不可用时抛专属错误（errorCode=NOT_AVAILABLE）
// 作为「能否用 SQLite」的唯一判据（禁宿主自行解析版本号）。{ readOnly: true } 重载返回
// ReadOnlyMemoryStorage 只读视图（写方法结构上不存在），供只读宿主零并列复用。
export { createNodeSqliteStorage } from '@/memory/nodeSqliteStorage.js';
// 取代状态判据：所有消费 supersededBy 的位置（含宿主治理展示）统一经此判定，
// 与移除路径解耦（见 supersedeResolve.ts）。
export { hasActiveSuperseder } from '@/memory/supersedeResolve.js';

// ─── 网络搜索导出 ──────────────────────────────────────────
// IWebSearchProvider 接口：宿主项目可实现此接口注入自定义搜索引擎
export type {
  IWebSearchProvider,
  SearchResult,
  WebSearchOptions,
  SearchEndpoint,
} from '@/web-search/types.js';
// FetchWebSearchProvider：默认搜索实现（零依赖开箱即用）；safeSearch 包装为内部实现，不挂公共面
export { FetchWebSearchProvider } from '@/web-search/fetchWebSearchProvider.js';
// buildSearchEndpoints：构建搜索端点降级链。入参为「内核预设名 | 宿主自定义 SearchEndpoint」混排；
//   主推宿主接入——生产环境宿主自建 SearchEndpoint[]（自带 URL+解析）注入，内核预设仅作零配置保底。
export {
  buildSearchEndpoints,
  type SearchEngineName,
} from '@/web-search/fetchWebSearchProvider.js';

// ─── 网页抓取导出（搜索→抓取闭环第二段） ──────────────────────
// IFetchProvider 接口：宿主项目可实现此接口注入自定义抓取实现
export type { IFetchProvider, FetchedPage, FetchOptions } from '@/web-fetch/types.js';
// FetchWebFetchProvider：默认抓取实现（零依赖开箱即用）；safeFetch 为内核 toolExecutor
// 调注入 provider 时的超时降级包装（内部机制，不挂公共面——PUB-API-PRUNE-2 收面）
export { FetchWebFetchProvider } from '@/web-fetch/fetchWebFetchProvider.js';

// ─── 代码执行导出（通用计算底座） ────────────────────────────
// ICodeExecutionProvider 接口：宿主项目可实现此接口注入沙箱执行器（内核不内置执行器，保持零依赖）
export type {
  ICodeExecutionProvider,
  CodeExecutionResult,
  CodeExecutionOptions,
} from '@/code-exec/types.js';
// safeExecuteCode：内核 toolExecutor 调注入 provider 时的超时降级包装（内部机制，不挂公共面——PUB-API-PRUNE-2 收面）

// ─── 宿主环境导出（运行环境事实上报） ───────────────────────────
// IEnvironmentProvider 接口 + HostEnvironmentInfo 载荷：宿主上报 OS/shell/可用运行时，
// 内核注入 system prompt（命令执行能力方案 §10.4-②）；内核零解释转发，环境事实不升级为内核判据
export type { IEnvironmentProvider, HostEnvironmentInfo } from '@/agent/types.js';

// ─── 项目搜索导出（等价 IDE 全局搜索） ─────────────────────────
// IProjectSearchProvider 接口：宿主项目可实现此接口注入项目内搜索（VS Code 用 workspace.findFiles/findTextInFiles）
export type {
  IProjectSearchProvider,
  ProjectFileMatch,
  ProjectFileSearchOptions,
  ProjectFileSearchResult,
  ProjectTextMatch,
  ProjectTextSearchOptions,
  ProjectTextSearchResult,
} from '@/project-search/types.js';
// safeSearchProjectFiles/safeSearchProjectText：内核 toolExecutor 调注入 provider 时的
// 超时降级包装（内部机制，不挂公共面——PUB-API-PRUNE-2 收面）
// PROJECT_SEARCH_RESULT_MAX_LEN / IGNORED_DIR_NAMES：search_project 调用面与宿主实现方共享的单一真理源
// （宿主 projectSearchProvider import 对齐，避免结果上限 / 忽略目录数值漂移）
export { PROJECT_SEARCH_RESULT_MAX_LEN } from '@/agent/toolExecutor.js';
export { IGNORED_DIR_NAMES } from '@/agent/builtinToolHandlers.js';
// 项目注册表整链已随 PR-SWITCH-1 删除（2026-10-18）：多项目由宿主各建一个 Agent 实例，
// 内核既不切换项目、也不维护跨项目名单（`switchProject` / `agent.projects` / `registryDir` /
// `ProjectEntry` / `projectSwitched` 事件 / `projects.json` 写入一并删除）。项目名只从路径
// 推断，见 `projectManager.ts` 的模块级 `inferProjectName`。
// 会话存储抽象：宿主项目可实现 ISessionStore 接口注入 Agent
export type {
  ISessionStore,
  SessionMessage,
  SessionMeta,
  // 会话级钉住清单条目（只存指针）：宿主按此类型映射会话元数据
  SessionPinnedItem,
} from '@/memory/sessionStore.js';
// 会话显示名回退单一真理源（displayName→autoName），宿主从内核取，避免重复实现
export { getSessionDisplayName } from '@/memory/sessionStore.js';

// ─── 问答闭环（Round）存储导出 ─────────────────────────────
// Round 数据结构和存储接口
export type { Round, RoundMessage, RoundStatus, IRoundStore } from '@/memory/roundStore.js';
// 问答闭环内交互输入：主动提问回答/补充输入的类型与归属语义
export type { InteractiveInputKind } from '@/memory/roundStore.js';
// 过程事件（每轮 UI 状态重建真相源，v1.5 单文件内聚，见 process-event-log-replay-design）
export type {
  ProcessEvent,
  ProcessThinkingPhase,
  ProcessMetaPayload,
  ProcessMetricsPayload,
} from '@/memory/roundStore.js';
// Round 辅助函数：只挂三个判据——「轮是否已收场」（isRoundSettled：宿主与内核共用，
// 禁止各端自写 status === 'complete'，否则中断轮会被静默排除出会话视图与 LLM 历史）、
// 「轮是否成功收场」（isRoundSuccessful：**status 面**判据，宿主 metrics.success 用）、
// 「轮交付是否完整」（judgeRoundDelivery / isRoundDeliveryComplete：**证据面**判据，
// 撞顶与截断的轮仍记 complete，只有它能分出「说完了」与「没给完」）。
// ID 生成/轮创建/收场流转为内核内部实现
export {
  isRoundSettled,
  isRoundSuccessful,
  judgeRoundDelivery,
  isRoundDeliveryComplete,
} from '@/memory/roundStore.js';
export type { RoundDeliveryVerdict } from '@/memory/roundStore.js';
// 启动期残留轮清扫：宿主启动时把「被引用但没人写」的 pending 轮收场为 interrupted。
// 收场动作内部复用 MessageHistory.appendInterrupted（不另写一份终态）。
// 依赖 / 结果类型与阈值常量**不进包根**（PUBLIC-API-SURFACE-1「向 A」：每个导出须有真实
// 消费方）——宿主按参数结构传对象、按返回值推导字段，签名漂移仍由宿主 typecheck 抓住。
export { sweepStalePendingRounds } from '@/memory/pendingRoundSweep.js';

// ─── 会话视图加载器导出 ─────────────────────────────────────
// SessionViewLoader：将 Round ID 列表展开为完整对话视图
// 注：flattenRoundsToMessages / truncateRoundsUpTo / countMessagesInRounds 为加载器内部实现，
// 宿主持有 InMemorySessionViewLoader 即获全部能力，无需直接 import 这三个内部工具（收回误暴露的公共面）。
export type {
  ISessionViewLoader,
  SessionView,
  SessionSummary,
} from '@/memory/sessionViewLoader.js';
// 通用会话视图加载器实现（宿主注入存储后直接委托；非仅测试/开发用）
export { InMemorySessionViewLoader } from '@/memory/inMemorySessionViewLoader.js';

// InMemoryRoundStore 为内核内部测试实现，不挂公共面；
// InMemorySessionStore 内存版为内核内部/测试默认，同不挂公共面（PUB-API-PRUNE-2 收面；
// README「接口 + 内存默认实现」的架构叙述仍成立——内核内部仍备该实现）
// ⚠️ 会话占位标题（`新会话 HH:MM`）**不进公开面**（SSOT-OWNERSHIP-1）：这是展示文案，归消费者。
// 内核 `defaultTitle` 保留为模块内实现（自测用），不再对外承诺格式——否则内核任何措辞改动
// 都会变成消费者的显示变更。
// 不中断工作模型类型（API 参考 §6.3 createCheckpoint/getCheckpoint 的返回值契约）
export type { SessionCheckpoint } from '@/agent/types.js';
// 后台任务只读投影（宿主 UI 列表出口：`agent.listBackgroundTasks()` / `killBackgroundTask()`
// 的载荷类型）。只出类型不出注册表类——注册表是 Agent 实例级，出类会让宿主跨会话 kill。
export type { BackgroundTask } from '@/agent/backgroundTasks.js';
// ⚠️ 后台任务状态中文词表 **不进公开面**（SSOT-OWNERSHIP-1）：该表仍是内核后台通知（进模型上下文）
// 的唯一真源、逐字不变；但**上屏文案**归消费者自持（键域经 `BackgroundTask['status']` 可得）。
// 一个字符串既是模型事实又是 UI 文案时，只能有一个归属方——模型面归内核，展示面归消费者。
// 命令派发 shell 映射（「命令实际派发到哪个 shell」的唯一真源）：宿主环境快照的 shell 字段
// 经本函数派生（environmentProvider），禁自写平台三元副本——两侧映射漂移 = 对模型说假话
// （模型按 A shell 语法写命令却在 B shell 下执行，每次必败）。
export { resolveShellCommand } from '@/skill/skillScriptRunner.js';
// 进程树终止原语（TOOL-ABORT-KILL-1）：宿主 ICodeExecutionProvider（run_code）中断/超时时
// 必须用它杀自己 spawn 的整棵树——禁止宿主自写一份（内核对超时路径用同一份 = 单点）。
// 返回终止结果（ok/error）使宿主能如实上报「终止未确认」，而不是假装成功。
export { killProcessTree } from '@/skill/skillScriptRunner.js';
// MessageHistory.forkSession() 返回值（Agent.forkSession() 返回 AgentForkResult）
export type { ForkResult } from '@/agent/messageHistory.js';
// 注：extractKeywords 为 keywordsTouch 导出的内核分词 SSOT（project-search/terms.ts 同源消费，不另造分词器），
// 宿主生产代码零直接消费，故不再挂公共面（收回误暴露）。

// ─── 日志抽象 ────────────────────────────────────────────
export type { ILogger } from '@/logging/loggerInterface.js';
export { setLogger, logger } from '@/logging/logger.js';

// ─── 工具导出 ────────────────────────────────────────────
// segmentLower（分词）/ parseFrontmatter（读 frontmatter）供宿主复用；
// segmentText / isPlainObject / serializeFrontmatter / 安全定时器族为内核内部通用工具，
// 宿主零消费，不挂公共面（收回误暴露）。
export { segmentLower } from '@/utils/segmenter.js';
export { parseFrontmatter } from '@/utils/frontmatter.js';
// 技能主文件约定名（文件夹形态入口）：宿主复制校验「目录式技能包根须含入口」时复用同一 SSOT，
// 不在宿主硬编码 'SKILL.md'（硬编码即第二套判据，与扫描器大小写不敏感口径会漂移）。
export { SKILL_MAIN_FILE } from '@/utils/scanner.js';
export type { SkillEntry } from '@/skill/types.js';

// ─── 安全层导出 ────────────────────────────────────────────
// 审计日志类型（SecurityGuard.onAudit 回调的 event 参数）
export type {
  AuditEvent,
  AuditListener,
  Permission,
  WriteDecision,
  WriteConfirmationInfo,
  WriteConfirmationRequest,
} from '@/security/pathGuard.js';
// MAX_DIFF_CONTENT_LENGTH：diff 内容上限的**单一真理源**，宿主 UI 展示阈值 import 对齐（防数值漂移）。
// ⚠️ 两侧超限行为不同：内核 = 截断后追加「已截断」标记照常展示；宿主 = 跳过对比只提示——只统一数值，不统一行为
export { MAX_DIFF_CONTENT_LENGTH } from '@/security/pathGuard.js';

// ─── 错误类型导出 ────────────────────────────────────────
export { MemoraError, ToolErrorCode, isRetryableErrorCode } from '@/utils/errors.js';
// toError（任意值转 Error）为内核内部通用工具，宿主零消费，不挂公共面（收回误暴露）。
export type { ToolErrorCodeValue } from '@/utils/errors.js';

// ─── 通用工具导出 ────────────────────────────────────────
// formatDateKey / todayDate 供宿主复用：主进程可直接 import 本入口（渲染进程因浏览器环境保留 shared 副本）；
// isWithinLocalDay = 本地日期 ↔ UTC 时间戳换算判据单点（宿主 WorkspaceRoundStore 打捞过滤同源消费）；
// truncate（字符串截断）为内核内部通用工具，宿主零消费，不挂公共面（收回误暴露）；
// isValidConfigName / parseConfigId / MAX_CONFIG_NAME_LENGTH 为配置名内部校验，不挂公共面
export { formatDateKey, todayDate, isWithinLocalDay, sessionIdCreatedAt } from '@/utils/time.js';

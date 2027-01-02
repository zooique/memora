/**
 * Agent 门面类 — Memora 宿主项目接入入口
 *
 * 宿主通过 `import { Agent } from '@zooique/memora'` 一行接入。
 * 负责组件组装和核心对话编排，领域专属操作委托给专职 Manager
 * （RolePackManager / ToolExecutor / SkillManager / MemoryInspector）。
 */
import { AGENT_CONSTANTS } from '@/agent/constants.js';
import type { AgentLoop, InterjectQueueOutcome } from '@/agent/loop.js';
import type {
  AgentChunk,
  ArchiveMode,
  AgentOptions,
  AgentContext,
  AgentConfig,
  SessionCheckpoint,
} from '@/agent/types.js';
import type { InteractiveInputKind, Round } from '@/memory/roundStore.js';
import type { SessionMeta } from '@/memory/sessionStore.js';
import type { BackgroundTask } from '@/agent/backgroundTasks.js';
import type { ToolExecutor, ToolHandler } from '@/agent/toolExecutor.js';
import type { MessageHistory } from '@/agent/messageHistory.js';
import { ProjectManager, type ProjectContext } from '@/memory/projectManager.js';
import { SecurityGuard } from '@/security/pathGuard.js';
import type { SkillManager } from '@/skill/skillManager.js';
import type { RolePackManager } from '@/role-pack/rolePackManager.js';
import { DEFAULT_BEHAVIOR_STRATEGY } from '@/role-pack/strategyResolver.js';
import {
  isTemperature,
  MAX_OUTPUT_LIMIT,
  normalizeDisableTools,
  type ToolGroup,
} from '@/role-pack/strategyKeys.js';
import type {
  BehaviorStrategy,
  RolePackAssembly,
  RolePackTool,
  RolePackToolApproval,
} from '@/role-pack/types.js';
import { resolveCapabilityTools } from '@/role-pack/capabilityMap.js';
import type { SessionArchiver, SessionArchiveResult } from '@/agent/managers/sessionArchiver.js';
import { SessionNamer } from '@/agent/managers/sessionNamer.js';
import type { TextPolishManager } from '@/agent/managers/textPolishManager.js';
import type { RoundSummaryGenerator } from '@/agent/managers/roundSummaryGenerator.js';
import type { WorkProjectionManager } from '@/agent/managers/workProjection.js';
import type {
  ResidentRulesManager,
  ResidentSegmentReport,
} from '@/agent/managers/residentRules.js';
import type { ProjectRulesManager } from '@/agent/managers/projectRules.js';
import { combineRuleSegments } from '@/agent/managers/projectRules.js';
import type { MemoryInspector } from '@/agent/managers/memoryInspector.js';
import { createDefaultGCService, type GCService, type GCResult } from '@/memory/gcService.js';
import {
  assembleComponents,
  buildSystemPromptPrefix,
  buildEnvironmentContextBlock,
  buildWorkOrderContextBlock,
  buildDelegationRuleContextBlock,
} from '@/agent/assembler.js';
import { SeedOrchestrator } from '@/agent/seed/index.js';
// 输入增强管线（角色/记忆/技能增强，Agent 只保留编排调用点）
import type { ContextPreparer } from '@/agent/contextPreparer.js';
import { chatBusyError, configError, toolError, ToolErrorCode } from '@/utils/errors.js';
import { formatScriptResult, runSkillScript } from '@/skill/skillScriptRunner.js';
import { stripControlChars } from '@/agent/textSanitize.js';
import type { ToolDefinition } from '@/agent/builtinTools.js';
// 执行流消费的纯逻辑（正文累积 + 中止/失败分类），与子会话共用同一真源
import {
  classifyExecutionStreamError,
  createExecutionStreamState,
  observeExecutionChunk,
} from '@/agent/executionStream.js';
import { toError } from '@/utils/toError.js';
// SessionManager 实例由组装器创建，Agent 仅持有类型引用
import type { SessionManager, AgentForkResult } from '@/agent/managers/sessionManager.js';
import { ChatLockManager } from '@/agent/managers/chatLockManager.js';
import {
  ArchiveCoordinator,
  type ArchiveTriggerOptions,
} from '@/agent/managers/archiveCoordinator.js';
import {
  TypedEventEmitter,
  type AgentEventMap,
  AGENT_EVENTS,
  AGENT_EVENT_SET,
} from '@/utils/eventEmitter.js';
import type { LlmProvider, Message, ChatOptions, ImageRef } from '@/llm/provider.js';
import { resolveBackgroundProvider } from '@/llm/backgroundProvider.js';
import type { ProviderRouter } from '@/llm/types.js';
import { logger } from '@/logging/logger.js';
import { isValidSessionId, splitSessionId } from '@/utils/time.js';
import type { AgentMetrics } from '@/agent/tracer.js';
import type { BackgroundTaskScheduler } from '@/utils/backgroundTask.js';

// ─── 模块级常量 ─────────────────────────────────────────

/**
 * 插话受理结果（`Agent.interject` 的唯一返回值形状）
 *
 * = loop 的入队结果（`InterjectQueueOutcome`）+ Agent 层独有的持久化结果，**同一词表不另造**。
 * 🔴 三态必须区分，不可折叠成 boolean：`'queued-unpersisted'` 是「**已生效但历史没存**」——
 * 折成 true 会让宿主无从提示（用户重发即双执行），折成 false 会让宿主诱导用户重发（同样双执行）。
 */
export type InterjectOutcome = InterjectQueueOutcome | 'queued-unpersisted';

// ─── Agent 门面类 ───────────────────────────────────────

/**
 * Memora Agent 门面类
 *
 * 单 Agent，单配置，单记忆：每个实例拥有独立的对话管线、消息历史与运行时状态。
 * 多实例只需 dataDir 不同即可彻底隔离记忆库与会话；forkSession() 分叉对话历史但记忆索引全局共享。
 * skill 为当轮实时注入，不跨轮缓存。
 */
export class Agent extends TypedEventEmitter<AgentEventMap> {
  // 构造参数分组
  #config: AgentConfig;
  /** 前台 Provider（独立字段，因 setProvider() 可变） */
  #provider: LlmProvider;
  /** 后台 Provider（独立字段，因 setBackgroundProvider() 可变） */
  #backgroundProvider: LlmProvider | null;
  /** Provider 路由选择器（多模型路由基础，可选） */
  #providerRouter: ProviderRouter | null = null;

  // 运行时组件（init 后填充）——宿主 getter 契约字段（memory/works/polish/sessionManager 等）保持独立
  private projectManager: ProjectManager | null = null;
  private history: MessageHistory | null = null;
  private loop: AgentLoop | null = null;
  private toolExec: ToolExecutor | null = null;

  // 新模块
  private skillManager: SkillManager | null = null;
  /** 角色包管理器（角色+技能+规则的唯一真理源） */
  private _rolePackManager: RolePackManager | null = null;
  /**
   * 包内工具批准记录（宿主用户级配置注入；空 = 一律未批准 ⇒ 一个包内工具都不注册）。
   *
   * 匹配按「包名 + 工具名 + 脚本 hash」三键（§8.1 #10）：只按包名记会 fail-open——
   * 包更新新增的工具会被旧批准自动放行。
   */
  private rolePackToolApprovals: readonly RolePackToolApproval[] = [];
  /**
   * 上次应用到 ToolExecutor 的「包内工具指纹」（唯一用途 = 去抖，避免每轮 Prepare 重复清/注册）。
   *
   * ⚠️ 这不是工具名单真源（真源 = ToolExecutor.rolePackToolNames，§8.4 R4），只是应用缓存键；
   * 指纹含脚本 hash / 组 / 只读 / 说明，任一变化即重放。
   */
  private rolePackToolsAppliedKey: string | null = null;

  // 拆分出的专职 Manager
  private memoryInspector: MemoryInspector | null = null;
  /** TextPolishManager（文本润色管理器，LLM 语法修正 + 表达优化） */
  private textPolisher: TextPolishManager | null = null;
  /** 会话管理器（从 Agent 拆分出的会话管理职责） */
  private _sessionManager: SessionManager | null = null;
  /** WorkProjectionManager（作品投影极简 JSON 索引，宿主经 works getter 消费） */
  private workProjection: WorkProjectionManager | null = null;
  /**
   * ResidentRulesManager（项目规则层：清单里 resident=true 的条目正文每轮注入 system prompt）。
   * turn 入口 await `refresh()`，同步刷新链读 `contextBlock()`；宿主经 `residentSegmentReport`
   * getter 只读消费本轮求值快照（失效徽标）。
   */
  private residentRules: ResidentRulesManager | null = null;
  /** ProjectRulesManager（固定目录 `.memora/rules` 项目规则层，文件头字段驱动生效） */
  private projectRules: ProjectRulesManager | null = null;

  // ─── 纯内部组件聚合（无宿主 getter 契约，init 后填充、close 统一清空） ───
  /**
   * 内部组件聚合对象——收敛一批「仅门面内部消费、不对宿主暴露」的专职组件，
   * 减少门面扁平字段数；宿主 getter 契约字段（memory/works/polish 等）不在此列。
   */
  private internals: {
    /** SessionArchiver（会话归档器，负责生成/更新 SessionMeta） */
    sessionArchiver: SessionArchiver | null;
    /** 会话命名器（新建会话首次问答自动命名标题） */
    sessionNamer: SessionNamer | null;
    /** 轮次摘要生成器（记忆即摘要架构） */
    roundSummaryGenerator: RoundSummaryGenerator | null;
    /** 输入增强管线（角色/记忆/技能增强，Agent 只保留编排调用点） */
    contextPreparer: ContextPreparer | null;
    /**
     * 后台任务槽位调度器（实例级，装配期由 assembler 创建并返回）：
     * 承载摘要/会话命名/命中 touch 的 fire-and-forget 限流，close() 单点等待 + 清队列（防关后写入）。
     */
    backgroundTasks: BackgroundTaskScheduler | null;
    /** chat() 并发锁管理器（并发锁 + token 校验 + 超时保护 + 外部 signal 合并，init 时创建、close 时销毁） */
    chatLockManager: ChatLockManager | null;
    /** 归档协调器（归档操作委托给 ArchiveCoordinator） */
    archiveCoordinator: ArchiveCoordinator | null;
    /**
     * 种子 turn 编排器（turn 的唯一编排真理源）：prepare → act → reflect。
     * chat() 委托 runChat()；续跑（continueAfterPause）走 runResume()，复用同一 turn 编排。
     * 经 getParts() getter 取当前组件——组件重装配（init / reloadConfig）后仍取到最新引用。
     */
    seedOrchestrator: SeedOrchestrator | null;
    /** 孤儿 Round 垃圾回收服务（引用计数归零 + 超龄才清理，init 时启动周期任务、close 时停止） */
    gcService: GCService | null;
  } = {
    sessionArchiver: null,
    sessionNamer: null,
    roundSummaryGenerator: null,
    contextPreparer: null,
    backgroundTasks: null,
    chatLockManager: null,
    archiveCoordinator: null,
    seedOrchestrator: null,
    gcService: null,
  };

  private _initialized = false;
  // 项目上下文（AgentContext 与 ProjectContext 等价，直接使用后者避免重复字段）
  private pctx: ProjectContext | null = null;

  /** 最近一次 chat() 调用的时间戳 */
  private _lastInteractionAt: Date | null = null;
  /**
   * 流活跃标志：chat()/resumeExecution() 的 AsyncGenerator 生命周期内置 true、finally 置 false。
   * 与 chatLock.isBusy（并发锁，180s 超时后自动释放但**不中断生成流**）语义解耦——
   * requestPause 空闲守卫必须用「流是否在产出」而非「锁是否持有」判任务是否结束，
   * 否则长任务运行超锁期后点暂停会被误判为「任务已结束」——锁超时会自动释放但生成流仍在跑，
   * 故判据只能是流活跃，不能是锁持有。
   */
  private _flowActive = false;
  /**
   * 对话中因 chatLock 冲突暂存的配置重载请求（锁释放后补执行，兑现"对话后自动加载"）；
   * 用 Set 去重——同一 source 只需补执行一次。
   */
  private pendingConfigReload = new Set<string>();

  /**
   * 对话期间被 chatLock 拒掉的归档模式切换：**末次为准**（不排队——VS Code 设置本身也是后写覆盖）。
   *
   * 与 pendingConfigReload 同族：轮终（chat() / resumeExecution() 的 frame 退出）统一补执行，
   * 语义见 flushPendingTurnEndTasks。null = 无待补执行的切换。
   */
  private pendingArchiveMode: ArchiveMode | null = null;

  constructor(opts: AgentOptions) {
    super();
    this.#config = {
      projectPath: opts.projectPath,
      dataDir: opts.dataDir,
      maxContextTokens: opts.maxContextTokens ?? AGENT_CONSTANTS.DEFAULT_MAX_CONTEXT_TOKENS,
      // per-LLM 输出预算默认值（token）：宿主 per-LLM 配置透传；undefined = 不传 max_tokens
      //（回服务端默认）。与角色包策略 act.outputLimit 的最终关系由 buildChatOptions 取更小值。
      maxTokens: opts.maxTokens,
      permission: opts.permission ?? 'owner',
      allowedPaths: opts.allowedPaths ?? [],
      projectRoots: [...(opts.projectRoots ?? [])],
      // 删后注记（2026-11-05 · 6.0.0 · DEPRECATE-1）：原 `noOverwriteRoots` 装配期透传已移除；
      // 禁止覆盖根判据保留，运行期经 `agent.security.setNoOverwriteRoots(paths)` 启用。
      confirmWrites: opts.confirmWrites ?? false,
      confirmScripts: opts.confirmScripts ?? false,
      confirmWebFetch: opts.confirmWebFetch ?? false,
      storage: opts.storage,
      sessionStore: opts.sessionStore,
      roundStore: opts.roundStore,
      configDir: opts.configDir,
      // 启动时激活的角色包名（宿主注入持久化值，init 时优先激活——§4.1 单链第一层）
      activeRolePack: opts.activeRolePack,
      // 组（宿主装配级）：组长角色包 + 组员名单（会议名单容器，非选择对象；组员仅会议参与）
      // 内部运行态归一化必选（外部未配 = 无团队），保证装配链必传
      rolePackTeams: opts.rolePackTeams ?? [],
      // 程序级内置兜底角色（可选）：覆盖内核常量 BUILTIN_FALLBACK_PACK；须指向存在的包，否则回退内核常量
      builtinFallbackRole: opts.builtinFallbackRole,
      tracer: opts.tracer,
      messages: opts.messages,
      enableContextSummary: opts.enableContextSummary ?? true,
      archiveMode: opts.archiveMode ?? 'full',
      // GC 自动启动开关（缺省 true）：宿主多实例时传 false，由宿主共享调度点单点驱动
      autoStartGc: opts.autoStartGc ?? true,
      webSearchProvider: opts.webSearchProvider,
      fetchProvider: opts.fetchProvider,
      codeExecutionProvider: opts.codeExecutionProvider,
      projectSearchProvider: opts.projectSearchProvider,
      // 图片摄取端口（宿主注入）：必须在此转发——漏了会让 read_image 被 loop 永久裁成
      // `host-no-port`（工具面静默消失），而它是可选字段，AgentConfig 类型系统不会报错。
      imageReadPort: opts.imageReadPort,
      // 工具 deny 集（工具面第二根轴 · 减法）：透传装配 → toolExec.setDenyTools。
      // 默认 undefined ⇒ 装配期不调用，父会话行为零变化；子会话 v1 只传 SUBAGENT_DENIED_TOOLS。
      denyTools: opts.denyTools,
      // 工具 allow-only 集（工具面排他轴）：与 denyTools 同形态透传 → toolExec.setToolAllowOnly。
      // 漏这一段的后果不是类型错误，而是字段停在 AgentOptions 上、执行器静默全开——
      // 装配函数的 Pick 与单元测试都覆盖不到 Agent 自己的这段显式转发。
      allowOnlyTools: opts.allowOnlyTools,
      // 宿主环境提供者（可选）：system prompt 注入运行环境事实段（命令执行能力方案 §10.4-②）
      environmentProvider: opts.environmentProvider,
      // 越界交回规则提供者（可选）：宿主提供固定协议文本；内核仅在存在 workOrder 时投影
      delegationRuleProvider: opts.delegationRuleProvider,
      // 脚本执行 node 路径（可选）：宿主注入真实 node 路径，避免无独立 node 时 ENOENT
      scriptNodePath: opts.scriptNodePath,
      // 禁用技能清单（配置形态启停）：透传装配 → SkillManager 过滤 L1/L2/L3
      disabledSkills: opts.disabledSkills ?? [],
      // 挂载清单（S1a）：透传装配（undefined 原样保留——技能侧 undefined = 默认全挂，不得归一成 []）
      toolMounts: opts.toolMounts,
      skillMounts: opts.skillMounts,
      // 工作区信任态（宿主 vscode.workspace.isTrusted 的现读快照）：唯一消费面 = 旧作品投影常驻规则层
      // fail-closed 闸（判据见 residentRules.isResidentLayerEnabled）；非 true 一律按未信任。
      // 固定目录 .memora/rules 项目规则层不受它约束（只看文件头字段）。
      // 无默认值归一（保持 undefined 原样）——「缺省」必须与「false」同一结论，不得在配置层补 true。
      workspaceTrusted: opts.workspaceTrusted,
      // 宿主审批/审计/参数改写通道，透传供装配阶段与内部幂等检查组合为一处执行前检查点
      preExecutionCheck: opts.preExecutionCheck,
      // 宿主装配级策略覆盖（能力边界）：透传 #config → 装入策略解析链（resolveActiveStrategy）。
      // 非权限类字段由覆盖值胜出；toolReadonly / toolMode 只能收紧（readonly 严于 full、block 严于
      // allow），判据唯一真源 = role-pack/strategyResolver.ts 的 PERMISSION_FIELD_LENIENCE。
      //（v0.13 后无宿主注入默认值；机制保留供宿主产品能力边界使用）
      strategyOverride: opts.strategyOverride,
    };
    this.#provider = opts.provider;
    this.#backgroundProvider = opts.backgroundProvider ?? null;
    this.#providerRouter = opts.providerRouter ?? null;
    // 如需自定义日志，请在创建 Agent 前调用 `import { setLogger } from '@zooique/memora'` 全局设置
  }

  // ─── 生命周期 ─────────────────────────────────────────

  /**
   * 初始化 Agent：加载索引、组装内部组件
   *
   * ⚠️ **项目在构造时钉死**（`AgentOptions.projectPath`），`init()` **不接受路径覆盖参数**——
   * 形态定案「一个 Agent = 一个项目」：换项目请宿主新建一个 Agent 实例，不要在单实例内改绑
   * （原 `init(projectPathOverride?)` 于 PR-SWITCH-2 删除：它与该原则直接冲突，且全仓零调用）。
   */
  async init(): Promise<ProjectContext> {
    await this.disposePreviousInstance();

    const pctx = await this.initializeProject();
    await this.assembleComponents(pctx);
    this.pctx = pctx;

    this.validateCoreComponents();
    this.createPostInitComponents(pctx);

    // 标记初始化完成
    this._initialized = true;

    // 注册暂停超时归档（同进程暂停超时：paused 逾 30min 即清检查点 + 重置状态机 + 归档；
    // 判据看暂停时长，心跳已与判据解耦、刷新心跳不推迟超时）
    this.registerPauseTimeoutArchiver();
    // 注册会话离场归档（切换/分叉使会话脱离当前态时归档其摘要元数据）
    this.registerSessionArchiveOnLeave();
    this.registerWorkProjectionRefresh();

    // 注：不加载持久化检查点——中止/断电一律走
    // 「中断轮补全为完整 turn 身份 → 参与下一轮」，不存在跨重启恢复；
    // 运行时暂停是同 turn 内续跑（内存态），无需磁盘载体。
    return pctx;
  }

  /**
   * 登记作品投影实时刷新处理器：register_work 工具 / 右键登记成功后，
   * 内核 WorkProjectionManager 触发 workProjectionGenerated 事件（携带已写入内存 entries 的投影），
   * 立即重建 AgentLoop 的 systemPromptPrefix，使 AI 在下一轮对话即可感知新索引——
   * 否则需切角色包 / reloadConfig / 开新会话才生效。
   * 与 registerPauseTimeoutArchiver 同生命周期（init 内注册，close 的 removeAllListeners 兜底）。
   */
  private registerWorkProjectionRefresh(): void {
    this.on(AGENT_EVENTS.workProjectionGenerated, () => {
      this.refreshRolePackPrefixOnLoop();
    });
  }

  /**
   * 注册暂停超时归档处理器（SessionManager 两条超时路径——启动加载与运行时定时器——统一在此消费）
   * 注册在 init() 内（close() 的 removeAllListeners + init 起始的 disposePreviousInstance 保证实例周期内恰好一个监听器），
   * 挂在生命周期稳定的 Agent 上，组件重装配后仍有效。
   */
  private registerPauseTimeoutArchiver(): void {
    this.on(AGENT_EVENTS.sessionPauseTimedOut, (payload) => {
      // pendingPauseReason 由 resetToRunning() 内部统一清理
      //（checkPauseTimeout 经 sessionManager resetToRunning 已覆盖，此处无需再补 cancelPendingPause）。
      //
      // 在途提问清理（配对不变量守卫）：宿主侧 ASK_TIMEOUT 定时器活在 webview 里，
      // 而本面板未启用 retainContextWhenHidden ⇒ 面板隐藏/销毁即失，提问超时只能由
      // 内核 30min 暂停超时兜底。兜底路径若只清检查点、不清在途提问，messages 尾部会留下
      // assistant(tool_calls) 而 ask_user 无配对 tool 消息——下一次 chat 装配即被
      // OpenAI 兼容端以 400 拒绝。补此调用后与宿主超时路径同构（同一守卫，非新增判据）。
      // cancelAsk 对「无在途提问」天然 no-op，无条件调用安全；失败不阻断归档（隔离而非吞没）。
      try {
        this.cancelAsk();
      } catch (err) {
        logger.warn({ err }, '暂停超时清理在途提问失败（不阻断会话归档）');
      }
      const { sessionId, date, session } = payload;
      if (!date || !session) return;
      // fire-and-forget：归档失败不阻塞主流程，仅记录
      this.internals.archiveCoordinator
        ?.archiveSession(date, session, { autoTriggered: true })
        .catch((err) => {
          logger.warn({ err, sessionId }, '暂停超时会话自动归档失败');
        });
    });
  }

  /**
   * 注册「会话离场归档」处理器：会话因切换/分叉不再是当前会话时，对其做会话级归档
   * （summary/keyTopics 写入 SessionMeta，供 list_sessions 路标与宿主历史菜单悬停摘要）。
   * 两条触发源：
   *   - sessionSwitched（switchToSession 切走旧会话）：载荷已含旧会话 date/session；
   *   - sessionForked（forkSession 从源会话分出新支）：载荷 from 为完整会话标识，此处拆解。
   * 注册在 init() 内（与 registerPauseTimeoutArchiver 同生命周期，close 的 removeAllListeners 兜底）。
   * fire-and-forget：归档失败不阻塞切换/分叉主流程，仅记录。
   */
  private registerSessionArchiveOnLeave(): void {
    this.on(AGENT_EVENTS.sessionSwitched, (payload) => {
      const { date, session, fromSessionId } = payload;
      this.internals.archiveCoordinator
        ?.archiveSession(date, session, { autoTriggered: true })
        .catch((err) => {
          logger.warn({ err, sessionId: fromSessionId }, '会话切走后自动归档失败');
        });
    });
    this.on(AGENT_EVENTS.sessionForked, (payload) => {
      // from 为完整会话标识（YYYY-MM-DD-会话名）；非法格式无归档对象，静默跳过
      if (!isValidSessionId(payload.from)) return;
      const { date, session } = splitSessionId(payload.from);
      this.internals.archiveCoordinator
        ?.archiveSession(date, session, { autoTriggered: true })
        .catch((err) => {
          logger.warn({ err, sessionId: payload.from }, '分叉源会话自动归档失败');
        });
    });
  }

  /**
   * 关闭旧实例（如果已初始化），失败不阻塞重建
   */
  private async disposePreviousInstance(): Promise<void> {
    if (!this._initialized) return;
    try {
      await this.close();
    } catch (err) {
      logger.warn({ err }, 'init() 中 close() 旧实例失败，继续重建');
    }
  }

  /**
   * 创建 ProjectManager 并初始化项目上下文
   */
  private async initializeProject(): Promise<ProjectContext> {
    this.projectManager = new ProjectManager({
      dataDir: this.#config.dataDir,
      storage: this.#config.storage,
      // SecurityGuard 由 Agent 层创建，解除 memory→security 反向依赖
      createSecurityGuard: (
        projectPath: string,
        memoraDir: string,
        configDir?: string,
        agentDataDir?: string,
      ) =>
        new SecurityGuard(
          projectPath,
          memoraDir,
          this.#config.allowedPaths,
          this.#config.confirmWrites,
          this.#config.permission,
          this.#config.confirmScripts,
          configDir ?? this.#config.configDir,
          agentDataDir ?? this.#config.dataDir,
          // 禁止覆盖根初始值：装配期不再有配置入口（6.0.0 移除 AgentOptions.noOverwriteRoots），
          // 恒传空 = 初始不启用；需要时由消费者运行期调 `agent.security.setNoOverwriteRoots(...)`。
          [],
          // 联网抓取确认（AgentOptions.confirmWebFetch 的默认值解析结果；追加在末位保持兼容）
          this.#config.confirmWebFetch,
          // 多根工作区成员根：全部进入基准信任根，setAllowedPaths 不会移除
          (this.#config.projectRoots ?? []).map((root) => root.path),
        ),
    });

    return this.projectManager.initProject(
      this.#config.projectPath,
      undefined,
      this.#config.configDir,
    );
  }

  /**
   * 校验核心组件（loop / history）非空
   */
  private validateCoreComponents(): void {
    if (!this.loop || !this.history) {
      throw configError(
        'Agent 初始化失败',
        '组件组装后 loop 或 history 为空（可能 assembleComponents 抛异常被静默吞掉）',
        [
          '检查 assembleComponents() 是否有未捕获的异常',
          '检查传入的 provider 参数是否有效',
          '确认 API Key 已配置（环境变量或配置文件）',
        ],
      );
    }
  }

  /**
   * 创建 init() 后期组件（初始化完成后才需要的组件）
   */
  private createPostInitComponents(_pctx: ProjectContext): void {
    // chat() 并发锁管理器（生命周期与 Agent 实例一致）
    this.internals.chatLockManager = new ChatLockManager();

    // 孤儿 Round 垃圾回收服务：roundStore+storage 均为构造期稳定注入（不随组件重装配变化），
    // 每日周期清理「不在任何会话 roundIds 中」且超龄的孤立问答闭环（崩溃残留 pending / 已删会话遗留），防止存储膨胀。
    // shouldSkip：对话进行中跳过本次（minAgeMs 判龄对长任务不可靠，防进行中轮被误清）
    if (this.#config.roundStore && this.#config.storage) {
      this.internals.gcService = createDefaultGCService(
        this.#config.roundStore,
        this.#config.storage,
        // 忙碌检查：chatLock busy = 对话/长任务进行中，跳过本次 GC
        () => this.internals.chatLockManager?.isBusy ?? false,
      );
      // 周期定时器只在 autoStartGc 时挂载：多实例宿主（共享同一对 store 单例）
      // 由宿主共享调度点单点驱动 `gcNow()`，避免 N 个实例重复扫同一份存储（E6 定案）
      if (this.#config.autoStartGc) {
        this.internals.gcService.startPeriodic(AGENT_CONSTANTS.GC_INTERVAL_MS);
      }
    }

    // 归档操作委托给 ArchiveCoordinator（content 会话归档）
    this.internals.archiveCoordinator = new ArchiveCoordinator({
      getSessionArchiver: () => this.internals.sessionArchiver,
      getArchiveMode: () => this.#config.archiveMode,
      emit: (event, payload) => this.emit(event, payload),
    });

    // 会话命名器：新建会话首次问答自动命名标题；惰性获取当前 provider（切换后仍命中最新模型）
    // 注入 onTitleUpdated 回调：标题生成后发射 sessionTitleUpdated 事件，宿主据此刷新 UI
    this.internals.sessionNamer = new SessionNamer({
      getProvider: () => this.#provider,
      sessionStore: this.#config.sessionStore,
      onTitleUpdated: (sessionId, title) => {
        this.emit(AGENT_EVENTS.sessionTitleUpdated, { sessionId, title });
      },
    });

    // 种子 turn 编排器（turn 唯一编排真理源）：依赖 sessionManager/loop/history 等
    // 均已就绪（assembleComponents 已完成 + sessionNamer 本方法前段创建），在此构造一次。
    // getParts() 惰性取当前组件——组件重装配后仍取到最新引用。
    this.internals.seedOrchestrator = this.createSeedOrchestrator();
  }

  /**
   * 构造种子闭环编排器，注入门面稳定能力（getParts 快照 + 工具暴露 + 流收口协议）
   *
   * 构造偏好在 agent.ts 而非 assembler.ts（方案的"assembler 构造"）：seed 依赖
   * sessionNamer（post-init 才创建）与 consumeExecutionStream（门面私有流收口协议），
   * 二者均无法在 assembler 阶段就绪，故收敛到 post-init 门面组装处。
   *
   * @returns 已接线门面能力的 SeedOrchestrator
   */
  private createSeedOrchestrator(): SeedOrchestrator {
    return new SeedOrchestrator({
      // 组件快照经 getter 惰性取当前引用：组件重装配后仍读到最新（关键）
      getParts: () => ({
        loop: this.loop!,
        history: this.history!,
        sessionManager: this._sessionManager,
        rolePackManager: this._rolePackManager,
        contextPreparer: this.internals.contextPreparer!,
        sessionNamer: this.internals.sessionNamer,
        roundSummaryGenerator: this.internals.roundSummaryGenerator,
      }),
      // 后台任务槽位调度器（实例级，装配期由 assembler 创建）：摘要/会话命名 fire-and-forget 经此
      backgroundTasks: this.internals.backgroundTasks!,
      tracer: this.#config.tracer ?? null,
      // 归档模式经 getter 惰性取：setArchiveMode 轮内/轮终改值后 span 标注仍为真（同 getParts）
      archiveMode: () => this.#config.archiveMode,
      messages: this.#config.messages,
      // 门面私有能力经回调注入 seed（物理实现仍在门面）
      applyRolePackToolExposure: () => this.applyRolePackToolExposure(),
      // 会议机制：按本轮表层装配视角刷新 loop 前缀（roundRole=null 回落 activePack）
      refreshRolePackPrefixForRound: (roundRole) => this.refreshRolePackPrefixForRound(roundRole),
      // 常驻规则刷新：turn 入口（prepare.run / runResume）await 本回调读盘，
      // 随后同一条链里的 refreshRolePackPrefixForRound 同步读缓存注入段（顺序由 refreshTurnAssembly 固定）
      refreshResidentRulesContext: async (turnInput) => {
        await this.residentRules?.refresh();
        await this.projectRules?.refresh(turnInput);
      },
      consumeExecutionStream: (source, signal) => this.consumeExecutionStream(source, signal),
      getBackgroundProvider: () => this.#backgroundProvider,
      // 宿主装配级策略覆盖（能力边界）：传给策略解析链（单一语义键不变）。
      // 非权限类字段由覆盖值胜出；toolReadonly / toolMode 只能收紧（真源 = PERMISSION_FIELD_LENIENCE）
      strategyOverride: this.#config.strategyOverride,
      // 事件发射回调：orchestrator.runSummary 完成后 emit roundSummaryGenerated，
      // 让宿主感知后台摘要收口 → 解锁 UI 生命周期（删除/分叉按钮解禁，防孤儿记忆）
      emit: (event, payload) => {
        if (AGENT_EVENT_SET.has(event)) {
          this.emit(event as keyof AgentEventMap, payload as never);
        }
      },
    });
  }

  /**
   * 流式对话（核心 API）
   *
   * @param attachments 图片附件（可选，多模态输入）；透传到种子编排器 → 装配两跳 → 持久化（方案 §7 P0）。
   *   不传 = 纯文本输入，行为与历史完全一致（零兼容回归）。
   * @param opts 输入来源标记（`origin`）、发送者名称（`senderName`，落 `RoundMessage.name`）与
   *   派发归属（`dispatchedBy`，落 `Round.dispatchedBy`：谁派来、是派发还是新建）。
   *   不传 = 历史行为（origin 缺省，读侧按 `'user'` 解释；dispatchedBy 缺省 = 非助手派发）。
   */
  async *chat(
    input: string,
    signal?: AbortSignal,
    attachments?: readonly ImageRef[],
    opts?: {
      origin?: Round['origin'];
      senderName?: string;
      dispatchedBy?: Round['dispatchedBy'];
    },
  ): AsyncGenerator<AgentChunk, void, unknown> {
    this.assertInitialized('chat');
    this.validateChatInput(input);

    const lockCtx = this.acquireChatLock(signal);
    const { myToken, combinedSignal, cleanupExternalSignal } = lockCtx;
    try {
      // 流活跃置位：requestPause 空闲守卫据此判「任务进行中」——锁 180s 超时释放后
      // isBusy=false 但流仍在产出，必须以流生命周期（而非锁持有）为准（09-03 锁语义变更回归修补）
      this._flowActive = true;
      // E2 会话漂移判据：快照本轮入口的会话身份；turn 内写点（appendUser / createCheckpoint /
      // clearPlanOnTurnEnd）逐点比对，漂移即抛 sessionDriftError（防绕过闸直接改会话）。
      this.history!.beginTurnSessionSnapshot();
      // 状态机翻转是副作用，必须在并发闸门内执行——PAUSED 态收到 chat = 自动恢复 + 继续（作为补充注入）；ERROR 态仍拒绝
      if (!this.autoResumeIfPaused()) {
        yield {
          type: 'error',
          message: '会话已超时，无法自动恢复，请重新开始新对话',
          category: 'timeout',
        };
        return;
      }
      this._lastInteractionAt = new Date();

      // 委托种子编排器：对话路径完整闭环（prepare → act → reflect）
      yield* this.internals.seedOrchestrator!.runChat(input, combinedSignal, attachments, opts);
    } finally {
      // 流已退出：清除活跃标志（与置位对称；无论正常/异常退出都复位）
      this._flowActive = false;
      // 仅当本调用仍是当前锁持有者时才清理资源（token 校验）
      this.internals.chatLockManager?.release(myToken);
      cleanupExternalSignal();
      // turn 结束自动收尾：非暂停态无条件清理任务表（turn 内能力，不跨 turn 残留）；
      // 清空前产出 plan_snapshot 快照 chunk（任务项完成态落盘真源）
      try {
        yield* this.clearPlanOnTurnEnd();
        await this.flushPendingTurnEndTasks();
      } finally {
        // E2：快照只在本次 chat 生成器生命周期内有效（异常/暂停边界也必须清，防泄漏到下一轮）
        this.history?.endTurnSessionSnapshot();
      }
    }
  }

  /**
   * 校验 chat 输入
   */
  private validateChatInput(input: string): void {
    if (input.length > AGENT_CONSTANTS.CHAT_INPUT_MAX_LENGTH) {
      throw configError(
        '输入过长',
        `输入超过最大长度限制（${AGENT_CONSTANTS.CHAT_INPUT_MAX_LENGTH / 1024}KB）`,
        ['缩短输入内容', '分多次对话发送'],
      );
    }
  }

  /**
   * 获取对话锁 — 返回锁上下文
   */
  private acquireChatLock(signal?: AbortSignal) {
    const chatLock = this.internals.chatLockManager;
    if (!chatLock) throw configError('ChatLockManager', 'ChatLockManager 未初始化', []);
    if (chatLock.isBusy) {
      throw chatBusyError('发起新对话');
    }
    const { token: myToken, internalAbort } = chatLock.acquire(
      AGENT_CONSTANTS.CHAT_LOCK_TIMEOUT_MS,
      // 无超时回调（超时仅释放锁，行为与既有路径一致）
      undefined,
    );
    const cleanupExternalSignal = chatLock.attachExternalSignal(signal, internalAbort);
    return { myToken, internalAbort, cleanupExternalSignal, combinedSignal: internalAbort.signal };
  }

  /**
   * 补执行对话期间暂存的**轮终任务**（当前两类：配置重载 source、归档模式切换）
   *
   * 挂载点 = **两处**都必须挂，缺一即同族缺陷（见 clearPlanOnTurnEnd 的「单一收口点」注释）：
   *   - chat() 的 finally（本文件 chat() 生成器收尾块）
   *   - resumeExecution() 的 finally——缺它则「暂停→续跑」期间暂存的项滞留到下一次 chat()，
   *     用户若不再发问则**永久丢失**（2026-10-16 实证：此前仅 chat() 挂点存在，该缺陷为空头承诺）。
   *
   * 位置约束：必须在 release(myToken) **之后** ⇒ 到达时 chatLock 已释放，此处再申请不会撞 busy。
   * 语义 = 「流退出」（generator frame exit）而非「turn 真正收场（非 paused）」：
   *   暂停边界同样会执行本方法，这与「暂停期间直接改 = 即时生效」的现状一致（ADR-041 §2）。
   *
   * 失败策略：**成功才清槽**。失败保留暂存 + logger.warn，顺延下一个安全点（幂等保证重复应用无害）。
   *   ⚠ 下方 reloadConfig 段仍是既有的「先 clear 再尝试」（失败即丢失）——同族债已登记，本批不动其行为。
   */
  private async flushPendingTurnEndTasks(): Promise<void> {
    if (this.pendingArchiveMode !== null) {
      const mode = this.pendingArchiveMode;
      try {
        // 复用公开入口而非直改字段：幂等判定与 archiveModeChanged 回执走同一条路径
        this.setArchiveMode(mode);
        this.pendingArchiveMode = null; // 仅成功后清槽
      } catch (err) {
        logger.warn({ err, mode }, '轮终补执行归档模式切换失败，保留暂存待下一个安全点');
      }
    }
    if (this.pendingConfigReload.size === 0) return;
    const pending = Array.from(this.pendingConfigReload);
    this.pendingConfigReload.clear();
    for (const src of pending) {
      try {
        await this.reloadConfig(src);
        this.emit(AGENT_EVENTS.configReloaded, { source: src });
      } catch (err) {
        logger.warn({ err, source: src }, '补执行配置重载失败');
      }
    }
  }

  // 删后注记（2026-10-16 · 5.0.0）：曾有公开 forceReleaseChatLock()——注释称宿主在「无进展超时」
  // 后调用以强行释放对话锁，实际宿主全仓零真实调用（仅一句注释提及），承诺的兜底从未接线。
  // 底层 ChatLockManager.forceRelease 随之无调用者，一并拆除（close 路径仍用 dispose 释放锁）。勿加回。

  /**
   * 发送用户消息，非流式返回完整回复
   */
  async chatSync(input: string, signal?: AbortSignal): Promise<string> {
    let result = '';
    for await (const chunk of this.chat(input, signal)) {
      if (chunk.type === 'text') {
        result += chunk.content;
      }
    }
    return result;
  }

  // ─── 不中断工作模型 v2.0：公开 API ──────────────────────

  /**
   * 软暂停后续跑（不中断工作模型 v2.1）
   *
   * 翻状态机为 RUNNING（触发 sessionResumed → 宿主转发 STATUS{running}），
   * 驱动 loop.continueAfterPause 续跑并转发 chunk，完成后追加历史 + 后处理（同 chat 尾处理）。
   * 硬停止（signal.abort）仍是唯一霸道中止路径，与软暂停严格区分。
   *
   * 归属：补充输入归属当前问答闭环（复用 prepare 分配的闭环节点 roundId，不分裂新轮），
   * 以 kind 区分交互类型（question-answer=主动提问回答 / supplement=暂停/流中补充）。
   *
   * @param input - 可选补充输入（空=续跑原路径；有=注入修正后续轮）
   * @param signal - 可选 AbortSignal（硬停止仍走此路径）
   * @param kind - 交互输入类型（默认 supplement；对主动提问的回答传 'question-answer'）
   */
  async *resumeExecution(
    input?: string,
    signal?: AbortSignal,
    kind: InteractiveInputKind = 'supplement',
  ): AsyncGenerator<AgentChunk, void, unknown> {
    const resumeStatus = this._sessionManager?.status;
    // 错误态续跑须明确失败而非静默吞没：error 态由检查点恢复回填进入，运行时异常走
    // yield { type: 'error' } 不翻状态机，生产链路不会自然离开，必须显式提示重新开始。
    // 2026-10-27 拍板：维持不接线、宿主不建恢复入口（宿主策略 = error 视作终态；
    // 内核 recover() 仍为库级公开 API）——详见状态机头注释与台账 HOST-ERR-1
    if (resumeStatus === 'error') {
      this.emit(AGENT_EVENTS.sessionResumeFailed, {
        sessionId: this._sessionManager?.getCheckpoint()?.sessionId,
        reason: '会话处于错误态，无法续跑',
      });
      yield {
        type: 'error',
        message: '当前会话处于错误态，无法续跑，请重新开始',
        category: 'unknown',
      };
      return;
    }
    if (resumeStatus !== 'paused') return;

    // resumeExecution 与 chat() 同构，必须加并发锁
    const lockCtx = this.acquireChatLock(signal);
    const { myToken, combinedSignal, cleanupExternalSignal } = lockCtx;
    try {
      // 流活跃置位：与 chat() 同构（requestPause 空闲守卫判据——续跑也是活跃流）
      this._flowActive = true;
      // 翻状态机为 RUNNING（触发 sessionResumed）
      if (!this.resume()) {
        // resume() 返回 false 时 yield error + 发事件，让宿主感知失败原因而非静默吞没
        this.emit(AGENT_EVENTS.sessionResumeFailed, {
          sessionId: this._sessionManager?.getCheckpoint()?.sessionId,
          reason: 'resume() 返回 false，可能因暂停超时或状态机拒绝',
        });
        yield {
          type: 'error',
          message: '会话已超时，无法自动恢复，请重新开始新对话',
          category: 'timeout',
        };
        return;
      }

      // 委托种子编排器：续跑路径闭环（交互落盘 → blocked 停滞判定 / act → reflect）。
      // 锁与状态机守卫留在门面，执行语义收在编排器内。
      yield* this.internals.seedOrchestrator!.runResume(input, combinedSignal, kind);
    } finally {
      // 流已退出：清除活跃标志（与置位对称；无论正常/异常退出都复位）
      this._flowActive = false;
      // 与 chat() 同构：释放锁 + 清理外部 signal
      this.internals.chatLockManager?.release(myToken);
      cleanupExternalSignal();
      // 续跑轮（resumeExecution）是同一 turn 的收尾半程：turn 真正结束 → 与 chat() 同构，
      // 无条件清空任务表（除非再次暂停——pauseMeta 由 loop 在边界重新挂起，guard 保留）。
      // 必须无条件清：若仅全 done 才清，resume 以非 done 且未重暂停结束（如某任务项标 blocked
      // 后收尾）时 plan 残留 → 跨 turn 污染下一个 chat()。
      // 两处 turn-end 清理统一为 clearPlanOnTurnEnd（单一收口点），plan 严格 turn 内、不跨 turn 残留；
      // 清空前产出 plan_snapshot 快照 chunk（任务项完成态落盘真源）
      yield* this.clearPlanOnTurnEnd();
      // 与 chat() 同构：补执行对话期间暂存的轮终任务（归档模式 / 配置重载）。
      // 缺本行 ⇒ 「暂停→续跑」半程内被拒切的偏好滞留到下一次 chat()，用户不再发问则永久丢失。
      await this.flushPendingTurnEndTasks();
    }
  }

  /**
   * 消费执行流的单一真理源
   *
   * chat() 与续跑（continueAfterPause）必须共用同一份消费逻辑——两份同构实现会漂移
   * （实证：续跑漏 paused 分支导致三方分叉）；收口于此，新增 chunk 类型只需改一处。
   * 暂停幂等锁的释放放 finally——清理是"退出本作用域的不变式"而非某分支动作，新增 return 分支无遗漏。
   *
   * @returns 消费结果；failed 为 true 时调用方应立即 return（错误 chunk 已 yield）
   */
  private async *consumeExecutionStream(
    source: AsyncGenerator<AgentChunk, void, unknown>,
    signal?: AbortSignal,
  ): AsyncGenerator<
    AgentChunk,
    { content: string; aborted: boolean; paused: boolean; failed: boolean },
    unknown
  > {
    // 软暂停标记：loop 在 step 边界挂起（用户 requestPause / ask_user 主动提问）时置真，
    // 供编排器据此推迟摘要——回合未完成不产摘要，保摘要与外部输入 1:1
    let paused = false;
    // 正文累积/终态标志的纯逻辑与子会话共用（executionStream），此处只持有同一份累积态
    const streamState = createExecutionStreamState();

    try {
      for await (const chunk of source) {
        // 内核事实驱动：loop 在 step 边界真正挂起时状态机才翻 PAUSED，非申请即翻转
        if (chunk.type === 'paused') {
          const pendingInfo = this._sessionManager?.consumePendingPause();
          // 原因/来源唯一真源 = 状态机 pendingPause：用户暂停与提问挂起**同源**注册
          // （提问挂起经 assembler 的 onPendingQuestion → requestPause(reason,'agent')，
          //   见 assembler.ts）。此处不另设第二载体，否则同一事实两个真源即漂移。
          const pauseReason = pendingInfo?.reason ?? '用户主动暂停';
          const pauseSource = pendingInfo?.source ?? 'user';
          // pauseMeta 不在此写——唯一写入点已收口到 SessionManager.pause()（本方法转发调用）。
          this.pause(pauseReason, pauseSource);
          paused = true;
        }
        yield chunk;
        // 累积 assistantContent 用于持久化到 history：只累积正常回答（stage≠self_review）。
        // 规则真源 = executionStream.observeExecutionChunk（与子会话同一份实现）。
        observeExecutionChunk(streamState, chunk);
      }
    } catch (err) {
      // 异常三分类（用户取消 / 连接中断 / 失败）真源 = executionStream.classifyExecutionStreamError
      const classified = classifyExecutionStreamError(err, signal);
      if (classified.kind === 'internal-abort') {
        logger.warn({ err }, 'LLM 请求非用户取消原因中断，判为连接中断');
      }
      yield classified.chunk;
      return {
        content: streamState.content,
        aborted: classified.aborted,
        paused: streamState.paused || paused,
        failed: classified.failed,
      };
    } finally {
      // 释放暂停幂等锁覆盖三路——残留会让 requestPause 的幂等检查永久拒绝后续暂停请求
      this._sessionManager?.cancelPendingPause();
      // 同步清理 loop 的 pause 申请（clearPauseRequest 委托 interruptQueue 过滤 kind='pause' 条目）
      this.requireLoop.clearPauseRequest();
    }

    return {
      content: streamState.content,
      aborted: streamState.aborted,
      paused: streamState.paused || paused,
      // done.failed 是 loop 对「空响应兜底 / 半截工具调用 / 降级结果」的终态裁决。
      // 此前正常流结束恒返 false，导致主会话把这些轮 appendAssistant 成 complete；
      // 子会话因直接读 streamState.failed 不受影响，两条消费链曾因此结论相反。
      failed: streamState.failed,
    };
  }

  /**
   * 暂停会话（用户/Agent/系统均可触发，暂停前自动创建检查点）
   */
  pause(reason: string, source: 'user' | 'agent' | 'system' = 'user'): boolean {
    this.assertInitialized('pause');
    return this.requireSessionManager.pause(reason, source);
  }

  /**
   * 恢复会话（从 PAUSED 恢复到 RUNNING）
   */
  resume(): boolean {
    this.assertInitialized('resume');
    return this.requireSessionManager.resume();
  }

  /**
   * 自动恢复暂停状态（chat() 与续跑共用）：
   * ERROR 态直接 throw（拒绝，须先 recover 保持状态一致）；PAUSED 态尝试自动恢复。
   * 续跑（continueAfterPause）不走自动恢复，由独立的暂停恢复短路逻辑处理。
   *
   * @returns true=恢复成功或无需恢复；false=恢复失败（暂停超时等）
   */
  private autoResumeIfPaused(): boolean {
    const sm = this._sessionManager;
    if (!sm) return true;
    const status = sm.status;
    if (status === 'error') {
      throw configError('会话异常', '会话处于异常状态，无法接收新消息', [
        '先标记 error.recovered=true 并调用 agent.sessionManager.recover()',
      ]);
    }
    if (status === 'paused') {
      return this.resume();
    }
    return true;
  }

  /**
   * 请求软暂停（不中断工作模型 v2.1）
   *
   * 经 sm.requestPause 暂存 pending（SessionStateMachine 是 pending 真理源）+ loop.pauseRequested
   * 入 interruptQueue（在下一 step 边界挂起，不 abort）。
   * 状态机翻 PAUSED 延后到 loop 边界真正挂起时——内核事实驱动而非申请即翻转；与硬停止（abort）严格区分，
   * 软暂停保留历史、可经 resumeExecution 续跑。
   *
   * @returns true=请求已注册（下一 step 边界生效）；false=无法暂停
   */
  requestPause(reason: string, source: 'user' | 'agent' | 'system' = 'user'): boolean {
    this.assertInitialized('requestPause');

    const sm = this._sessionManager;
    if (!sm) return false;

    // 状态机阻止：已暂停/已异常时禁止再申请暂停
    const status = sm.status;
    if (status === 'paused') {
      logger.debug('requestPause 忽略：会话已处于暂停状态');
      return false;
    }
    if (status === 'error') {
      logger.debug('requestPause 忽略：会话处于异常状态，无法暂停');
      return false;
    }

    // 空闲守卫：无活跃流时暂停无消费方——若此时同步翻状态机并落盘 checkpoint，
    // 「turn 已完成后的暂停」会把会话钉在 paused，后续新输入被宿主路由成
    // supplement（新意图被吞成"上一个回答的补充"，毒化闭环节点；loop 无流消费的延迟翻转亦无意义）。
    // 任务已结束 = 暂停申请作废，返回 false 供宿主明确反馈；ask_user 提问挂起在
    // 流中（_flowActive=true）不经过此分支，不受影响。
    // ⚠ 判据必须用 _flowActive（流活跃）而非 chatLock.isBusy（锁持有）——chatLock 锁
    // 180s 超时后自动释放（不中断生成流），长任务运行超锁期后 isBusy=false 但流
    // 仍在产出，用锁判据会把「进行中的暂停申请」误作废成「任务已结束」；_flowActive 由 chat()/resumeExecution()
    // 的流生命周期显式维护，与锁超时无关，是「任务是否仍在运行」的准确判据。
    if (!this._flowActive) {
      logger.debug({ reason, source }, 'requestPause 空闲守卫：任务已结束，暂停申请作废');
      return false;
    }

    // 委托 SessionStateMachine 管理 pending 暂停状态（含幂等检查）
    if (!sm.requestPause(reason, source)) {
      logger.debug('requestPause 忽略：已有待处理的暂停请求');
      return false;
    }

    this.requireLoop.requestPause();
    return true;
  }

  /**
   * 取消待处理的软暂停请求：清空 loop 的 pauseRequested 标志（与 requestPause 对称），
   * 并同步清理 SessionStateMachine 的 pending 暂停状态。
   */
  cancelPauseRequest(): void {
    this.assertInitialized('cancelPauseRequest');
    this.requireLoop.clearPauseRequest();
    this._sessionManager?.cancelPendingPause();
  }

  /**
   * 是否存在待处理的暂停申请（申请已发、尚未在 loop 边界挂起）
   *
   * 供宿主 UI 区分三态：无申请（暂停）/ 申请在途（取消暂停）/ 已暂停（继续）。
   * 状态真理源 SessionStateMachine.isPausePending()：流中 requestPause 置位、边界挂起后 consumePendingPause 消费、
   * cancelPauseRequest 主动清理；空闲态由 requestPause 空闲守卫作废（见上，return false 不触达状态机）——
   * isPausePending 仅在流中「申请在途」时为 true（空闲态不翻 PAUSED）。
   */
  isPausePending(): boolean {
    return this._sessionManager?.isPausePending() ?? false;
  }

  /**
   * 放弃当前暂停检查点（宿主 stop 语义的内核出口）
   *
   * 与 pause() 对称：pause 创建检查点；discardCurrentCheckpoint 销毁检查点。
   * 宿主 handleStop 在 paused 态调用——用户决定彻底放弃暂停执行，不再 resume。
   *
   * 除转发 SessionManager.discardCheckpoint（清内存 + 状态机 resetToRunning——检查点不落盘，无存储清理动作），
   *  还须协同 loop.clearPendingInterjections() 清排队插话——pause 生效时 step 边界优先返回不消费 queue，
   *  只清 checkpoint 会留孤儿 queue，下次 chat() 首个 step 误消费残留（坑）。
   *  返回值以 checkpoint 清理为主（queue 有残留不判失败）。
   * @returns true=成功清理；false=无暂停检查点（空闲态调了个空）
   */
  discardCurrentCheckpoint(): boolean {
    this.assertInitialized('discardCurrentCheckpoint');
    // 协同清理暂停上下文的两个组成部分：checkpoint（内存态暂停点，不落盘）+ pendingInterjections（排队插话）
    //  暂停上下文 = checkpoint + queue，stop 语义下两者必须同清，不留孤儿
    const checkpointCleared = this._sessionManager?.discardCheckpoint() ?? false;
    // queue 清理独立：即使 checkpoint 已不存在（空闲态调），残留 queue 也应顺手清掉
    const queueCleared = this.loop?.clearPendingInterjections() ?? 0;
    if (queueCleared > 0) {
      logger.info({ count: queueCleared }, 'discardCheckpoint 协同清理残留 pendingInterjections');
    }
    return checkpointCleared;
  }

  /**
   * 执行中插话（申请）：把用户补充输入排队，当前 step 完成后在 step 边界统一注入为 user 消息。
   *
   * 与 requestPause（step 边界挂起待续跑）同为「申请 → 气口生效」——不中断当前 LLM/工具执行，
   * 只在边界拿到补充输入后开始下一轮 step。插话是唯一写入口（interject → pendingInterjections 排队），
   * 无「立即中断」模式：只有单一申请模式（无 inputInterrupt 立即中断通道）。
   *
   * 归属：插话同时以「补充」交互输入持久化到当前闭环节点（interactiveInputs），
   * 保证跨重启重放时插话内容不丢失、不分裂新轮。
   *
   * 🔴 顺序即语义 =「先入队、后落盘」，且**落盘失败不回滚队列**：
   * 插话的执行面是 loop 队列（step 边界必注入），不依赖历史落盘——落盘只服务跨重启重放。
   * 若因落盘失败就中断/回滚，用户会以为「这条没送出」而重发 ⇒ 同一条被注入两次（双执行）。
   * 故落盘失败只如实上报（`'queued-unpersisted'`），执行与当前轮照常走到收场，由宿主提示
   * 「已生效但未写入历史」。
   *
   * 上限裁决：loop 待注入插话达 LOOP_CONSTANTS.MAX_PENDING_INTERJECTIONS 时**整条拒收**——
   * 拒收时零入队、零落盘、零上屏（调用方据此提示用户）。
   *
   * @returns 受理结果（`'queued'` 已入队且已落盘；`'queued-unpersisted'` 已入队但历史未写入；
   *   `'rejected-limit'` 已达上限被拒收，未入队未落盘）
   */
  async interject(content: string): Promise<InterjectOutcome> {
    this.assertInitialized('interject');
    // 🔴 先入队（上限裁决 + push 在 loop 同一个同步段内完成，且**位于本方法第一个 await 之前**）：
    // 满员拒收时不可写盘——队列没进、落盘却写 = 数据不一致；并发两条也不会双双越过限额。
    const accepted = this.requireLoop.interject(content);
    if (accepted === 'rejected-limit') return 'rejected-limit';
    // 持久化插话为闭环节点交互补充输入（roundId 非空时才写；空=无在途闭环，跳过）
    const closureRoundId = this.loop?.getCurrentRoundId();
    if (!closureRoundId) return 'queued';
    const outcome = await this.history?.appendUser(content, closureRoundId, {
      interactive: true,
      kind: 'supplement',
    });
    // 交互归属被 fail-closed 拒绝（目标轮不存在）：插话已在队列生效，不得回滚，
    // 只把「未能写入历史」如实交给宿主提示。
    return outcome === 'round-missing' ? 'queued-unpersisted' : 'queued';
  }

  /**
   * 删除待注入的插话（宿主 UI 层用户后悔）。与 interject 对称。
   * 注意：interject 时已持久化到 history（交互输入归属），此处只从内核队列移除，不删除已落盘记录——
   * 未来若需完整"撤回"需额外方案（如软删标记），当前先保证 step 边界不会注入已删除的补充。
   * @param index 要删除的插话在队列中的位置（宿主镜像数组与内核队列同序同长度）
   * @returns true=成功删除；false=index 越界或队列为空
   */
  removePendingInterject(index: number): boolean {
    this.assertInitialized('removePendingInterject');
    return this.requireLoop.removePendingInterject(index);
  }

  /**
   * 清空全部待注入插话（宿主「全部清空」按钮触发，或 stop→discard 协同清理）。
   *
   * 逻辑下沉 loop.clearPendingInterjections 原子方法——清队列唯一入口在内核，
   *  宿主不维护队列镜像，避免镜像与内核双写不一致；discardCurrentCheckpoint 经同一方法协同清理。
   *  @returns 被清除的条目数（宿主可用于 notice 反馈；无队列时返回 0）
   */
  clearPendingInterjections(): number {
    this.assertInitialized('clearPendingInterjections');
    return this.requireLoop.clearPendingInterjections();
  }

  /**
   * 读取当前待注入插话队列快照（宿主渲染层只读镜像，不修改内核状态）。
   * 返回副本，宿主无法暗改内核 queue；宿主渲染直接读本快照，不另维护队列镜像。
   */
  getPendingInterjections(): readonly string[] {
    this.assertInitialized('getPendingInterjections');
    return this.requireLoop.getPendingInterjections();
  }

  /**
   * 放弃在途主动提问（ask_user 工具挂起后，宿主「跳过/取消提问」时调用）：
   * 委托 loop.cancelAsk 补占位 tool 结果（防 assistant.tool_calls 无配对 → 400），
   * 随后 resumeExecution() 续跑。与 answerQuestion 二选一消费在途提问。
   */
  cancelAsk(): void {
    this.assertInitialized('cancelAsk');
    this.requireLoop.cancelAsk();
  }

  /**
   * 当前在途轮次 id（`''` = 无在途轮）
   *
   * 为什么必须由内核给：宿主投影 `TurnState` 的 **waiting 相位不携带 roundId**
   * （ask 挂起时轮身份从快照里消失），而 ask 期停止恰恰需要轮身份来做收场归属
   * （折叠区归属 / 容器底栏时间与复制按钮 / 分叉锚点）。宿主侧任何「上次见过的
   * roundId」缓存都是投影记忆，会与内核真源脱钩。
   *
   * 与 `loop.getCurrentRoundId` 同源同值，不缓存副本（单点直接读）。
   * 保留裁决（对照 PUB-API-PRUNE-2「纯转发门面不留」）：该方法**有真实宿主消费**
   * （`AskCoordinator.abandonOnStop` 取轮身份随中断收场下发），非零调用门面；
   * 真身在 loop、而 loop 不对外暴露，故此处转发即最短可达路径。
   */
  currentRoundId(): string {
    this.assertInitialized('currentRoundId');
    return this.requireLoop.getCurrentRoundId();
  }

  /**
   * 放弃当前轮（宿主 stop 语义的**收场**出口 · ADR-044 决策 3）
   *
   * 与 `discardCurrentCheckpoint` 的分野：后者只丢暂停上下文（检查点 + 排队插话），
   * 调用后轮仍是 pending。**提问挂起轮尤其如此**——ask 轮通常无正文，而
   * `appendAssistant` 有空正文守卫（`if (!content.trim()) return`）⇒ 该轮压根没有收场调用点。
   * 停止若只丢检查点，盘上就留下「pending + 残留 pendingAsk」的僵尸轮：视图里永挂，
   * 超时保底又因无可续跑检查点而无从接续。
   *
   * 故 stop = **明确地以中断收场**（不是「不处理」），三步同源：
   * ① `cancelAsk` 补 `[ASK_ABORTED]` 占位 tool 结果——`assistant.tool_calls` 恒有配对，
   *    否则 OpenAI 兼容端 400；无在途提问时天然 no-op；
   * ② `appendInterrupted` 收场当前轮——把盘上残留 `pendingAsk` **整组**转成
   *    `kind:'unanswered'` 交互输入（题面与候选不丢），状态标 interrupted；已收场轮
   *    由该方法自身幂等跳过（complete / interrupted 均终态）；
   * ③ `discardCurrentCheckpoint` 丢暂停上下文（用户不再续跑）。
   *
   * ① 与 ② 的先后不影响题面：`cancelAsk` 只动进程内 `pendingAsk`（保 tool 配对），
   * 盘上快照不受影响，而 ② 读的正是盘上那份；先做 ① 只为缩短「调用无配对」窗口。
   *
   * @returns 是否清掉了暂停检查点（宿主据此给「检查点已清理」类提示；无则 false）
   */
  async abandonTurn(): Promise<boolean> {
    this.assertInitialized('abandonTurn');
    this.cancelAsk();
    const roundId = this.requireLoop.getCurrentRoundId();
    if (roundId && this.history) {
      try {
        await this.history.appendInterrupted(roundId);
      } catch (err) {
        logger.warn({ err, roundId }, 'abandonTurn: 中断收场写入失败');
      }
    }
    return this.discardCurrentCheckpoint();
  }

  /**
   * 回答在途主动提问（ask_user 工具）：
   * 答案以 ask_user 的 tool result 回填（与 assistant.tool_calls 配对，结构合法）。
   * 调用后宿主以 resumeExecution(回答文本, undefined, 'question-answer') 续跑——
   * 回答文本同时作为新 user 输入注入并记录为闭环节点交互输入（round 不分裂），
   * 与既有续跑主流程一致（本方法只负责结构化回填，不做历史记录，避免双写）。
   * 返回 false 表示无在途提问（提供方未调用 / 已消费）。
   */
  answerQuestion(answers: readonly string[]): boolean {
    this.assertInitialized('answerQuestion');
    return this.requireLoop.answerQuestion(answers);
  }

  // 删后注记（2026-10-17 · 5.0.0，PUB-API-PRUNE-2）：Agent 面类曾有 4 个纯转发门面——
  // appendPlanItem / triggerError / recover / injectSystemMessage——均 3-13 行薄委托
  // （sessionManager / loop 层实现），宿主零调用 + 手册零承诺 + 真身在对应类公开可用
  // （sessionManager.appendPlanItem/triggerError/recover、loop.injectSystemMessage）。
  // 与 loadSessionMessages 同型裁决：转门口不留。getActiveStrategy 经复核**保留**——
  // 它不是转发门面（rolePackManager 无同名方法），是 Agent 级策略读取器且内部自用
  // （buildChatOptionsFromStrategy），「读当前生效策略」属合理外部能力。

  /**
   * 卸载运行态挂载物：清空检查点计划与任务项推进日志（宿主任务流结束/停止/异常广播 idle 前调用），
   * 回到"空闲 = 无挂载物"的资源层常态；会话历史与记忆等资源层内容不受影响。
   */
  clearPlan(): void {
    this.assertInitialized('clearPlan');
    this.requireSessionManager.clearPlan();
  }

  /**
   * turn 结束自动收尾：非暂停态 → 无条件 clearPlan（任务表收紧为 turn 内能力，不跨 turn 残留）。
   *
   * 任务表生命周期 = 单个 turn：LLM 在 turn 内编排并完成任务表；chat() 流退出（turn 真正结束）
   * 时，无论任务项是否全部标记完成，都清空运行时挂载物（checkpoint.plan 与 planItemLog）。这样：
   * ① 宏任务一个 turn 完不成 → 本 turn 结束兜底丢弃，下个 turn 由 LLM 重新规划全新任务表；
   * ② 续跑轮（resumeExecution = ask_user 问答/暂停补充）是同一 turn 的闭环收尾，与 chat() 同构
   * 走本方法——turn 真正结束即无条件清空，chat() 与续跑轮共用本收口点。
   *
   * 唯一例外是暂停态（pauseMeta）：turn 尚未真正结束，暂停恢复后要继续用 plan 推进，
   * 故保留不清；恢复完成后该 turn 最终退出时仍会走本方法无条件清空。
   *
   * 运行时状态（plan/planItemLog）清空，但对话记录里的 round-block 折叠块已沉淀为历史（不落盘删除）。
   * 挂点：chat() 与 resumeExecution 的 finally 块（generator close 时触发，确保所有 yield 已被宿主消费）。
   *
   * 清空前产出一条 `plan_snapshot` chunk（任务表全量终态）：turn 结束后宿主落盘轨由此获得
   * 任务项完成态的唯一结构化真源（重放恢复绿勾用）；中断轮同样经过本方法 → 中断轮也拍。
   * 委托为同步 generator（`yield*` 消费），快照 chunk 尽力交付、清空动作经内部 try/finally
   * 无条件执行——即使宿主提前终止流（快照未被消费），plan 也不跨 turn 残留（行为与改造前一致）。
   */
  private *clearPlanOnTurnEnd(): Generator<AgentChunk, void, unknown> {
    // E2 会话漂移判据：任务表归属当前会话，turn 内会话被替换时拒绝清理（放在所有早退之前）
    this.history?.assertTurnSessionStable('turn 结束清理任务表');
    const sm = this._sessionManager;
    if (!sm) return;
    const cp = sm.getCheckpoint();
    if (!cp?.plan || cp.plan.length === 0) return;
    if (cp.pauseMeta) return; // 暂停态：turn 未真正结束，恢复时需继续用 plan，保留不清
    try {
      // 清空前拍快照：此刻 plan 仍完整（含各任务项最终 status）
      yield {
        type: 'plan_snapshot',
        items: cp.plan.map((item) => ({ planItemId: item.id, status: item.status })),
      };
    } finally {
      sm.clearPlan();
    }
  }

  /**
   * 创建会话检查点：快照当前运行时状态（热记忆等），生成纯内存态快照
   * （不落盘、无序列化/恢复路径——中止/断电走「中断轮补全为完整 turn」）。
   * 返回值恒非空：未 init 时由 assertInitialized/requireSessionManager 抛错（configError），
   * 不返回 null——null 仅属于 getCheckpoint()（首个检查点尚未创建）。
   */
  createCheckpoint(): SessionCheckpoint {
    this.assertInitialized('createCheckpoint');
    return this.requireSessionManager.createCheckpoint();
  }

  /**
   * 获取当前检查点
   */
  getCheckpoint(): SessionCheckpoint | null {
    this.assertInitialized('getCheckpoint');
    return this.requireSessionManager.getCheckpoint();
  }

  // 删后注记（2026-10-16 · 5.0.0，按 SSOT/不带伤裁决提前于 DEPRECATE-1 周期删除）：曾有公开
  // getRecentToolExecutions()——聚合检查点 completedToolCalls 的「工具执行历史」出口，
  // 内核+宿主+手册三面零消费（loop 域 tool_start/tool_result 事件流才是宿主可自聚合的真源，
  // 本出口是多余中间层）。勿加回；观测需求经事件流自聚合。

  /**
   * 后台任务只读快照（宿主 UI 出口 · 见 `docs/方案-后台任务可见性与kill入口-20261004.md` §2.1）
   *
   * 委托 loop → `BackgroundTaskRegistry.list()`。返回**只读投影**
   * （taskId / command / startedAt / status / result?），不含进程句柄——
   * 宿主拿它渲染列表，但**无从操纵进程**（注册表按 Agent 实例隔离，
   * 导出注册表类会让宿主跨会话 kill，故只出方法不出类）。
   *
   * ⚠️ 未初始化**抛 `configError`**（与既有门面同构，`assertInitialized` 是门面统一契约）——
   * 调用方须自行保证 init 完成，本方法不做静默降级（静默返回空会把「未初始化」
   * 伪装成「没有后台任务」）。
   */
  listBackgroundTasks(): readonly BackgroundTask[] {
    this.assertInitialized('listBackgroundTasks');
    return this.requireLoop.getBackgroundTasks();
  }

  /**
   * 终止后台任务（宿主 UI 出口 · 同上 §2.1）
   *
   * 委托 loop → `BackgroundTaskRegistry.kill()`：先取已捕获输出快照再杀树，
   * 返回终态投影（用户点「终止」即等价于模型调 `kill_command`）。
   *
   * @returns 终态投影；`taskId` 不存在 → `null`
   * @throws 未初始化时抛 `configError`（同 `listBackgroundTasks`）
   */
  killBackgroundTask(taskId: string): BackgroundTask | null {
    this.assertInitialized('killBackgroundTask');
    return this.requireLoop.killBackgroundTask(taskId);
  }

  /**
   * 从指定 Round 位置分叉当前会话（委托至 SessionManager）：
   * round-based 模式唯一分叉方式——创建新会话，复制 Round ID 列表（指针复制），
   * 新会话是完全平等的普通会话。记忆索引全局共享不受影响。
   *
   * 自动命名场景（未传 targetSession）：分叉后异步触发 SessionNamer 为新会话生成标题
   * （best-effort，不阻塞分叉返回）；用户显式指定会话名时尊重用户命名，不触发 LLM 覆盖。
   *
   * @param roundId - 分叉点的 Round ID（可选；不传默认使用最后一个 Round）
   * @param targetSession - 可选，自定义新会话名
   * @param origin - 可选，新会话自身的来源标记（由发起分叉的调用方传入，不从源会话抄）
   */
  forkSession(roundId?: string, targetSession?: string, origin?: Round['origin']): AgentForkResult {
    this.assertInitialized('forkSession');
    const result = this.requireSessionManager.forkSession(roundId, targetSession, origin);

    // 分叉会话首轮命名：仅自动命名（未传 targetSession）时触发，
    // 以分叉点首轮用户消息为标题依据（与新会话首次问答命名同源语义）
    if (!targetSession) {
      void this.ensureForkSessionTitle(result).catch((err) => {
        logger.debug(
          { err, session: result.newSession },
          '分叉会话首轮命名失败（best-effort，不影响分叉结果）',
        );
      });
    }

    return result;
  }

  /**
   * 分叉会话首轮命名（best-effort，fire-and-forget）
   *
   * 分叉新会话是平等普通会话，自动命名（未提供 targetSession）时应拥有 LLM 生成的语义标题。
   * 取新会话第一个 Round 的用户消息作为命名输入（分叉点即新会话起点，语义=首轮问答）；
   * SessionNamer 内部已有 autoName 存在即跳过（幂等），LLM 失败/无价值降级占位标题。
   *
   * @param result - 分叉结果（含新会话名/日期/Round 列表）
   */
  private async ensureForkSessionTitle(result: AgentForkResult): Promise<void> {
    const namer = this.internals.sessionNamer;
    if (!namer) {
      logger.debug('ensureForkSessionTitle: sessionNamer 未创建，跳过分叉会话命名');
      return;
    }
    const roundStore = this.#config.roundStore;
    const firstRoundId = result.roundIds[0];
    if (!roundStore || !firstRoundId) {
      logger.debug(
        { hasRoundStore: !!roundStore },
        'ensureForkSessionTitle: 无 RoundStore/新会话为空，跳过',
      );
      return;
    }
    // 分叉点首轮用户消息 = 新会话的"首条消息"，作为标题生成输入
    const firstRound = roundStore.getById(firstRoundId);
    const firstUserContent = firstRound?.userMessage?.content;
    if (!firstUserContent) {
      logger.debug({ roundId: firstRoundId }, 'ensureForkSessionTitle: 首轮无用户消息，跳过');
      return;
    }
    await namer.ensureSessionTitle(result.date, result.newSession, firstUserContent);
  }

  // ─── 组件组装 ─────────────────────────────────────────

  /**
   * 组装所有运行时组件（一行委托给 assembler 工厂）
   *
   * 接线回调（工具幂等 outbox / 任务表 / loop 回调 / createSessionManager）与装配私有状态
   * （暂存队列 / 停滞计数器）全部由 assembler 组装收口——Agent 只注入稳定能力（hooks）。
   */
  private async assembleComponents(pctx: ProjectContext): Promise<void> {
    const result = await assembleComponents(pctx, {
      provider: this.provider,
      backgroundProvider: this.#backgroundProvider,
      providerRouter: this.#providerRouter,
      projectPath: this.#config.projectPath,
      projectRoots: this.#config.projectRoots,
      configDir: this.#config.configDir,
      activeRolePack: this.#config.activeRolePack,
      // 组数据（宿主装配级）：组长角色包 + 组员名单（会议名单容器）
      rolePackTeams: this.#config.rolePackTeams,
      // 兜底角色覆盖：漏转发 ⇒ 装配端恒落内核常量 BUILTIN_FALLBACK_PACK，
      // 宿主设置的兜底角色静默失效（可选字段，类型系统不报错；只有宿主 UI 表现为「设置没生效」）。
      builtinFallbackRole: this.#config.builtinFallbackRole,
      maxContextTokens: this.#config.maxContextTokens,
      // per-LLM 输出预算默认值：透传组装器 → AgentLoop.defaultMaxTokens（buildChatOptions 填底座）
      maxTokens: this.#config.maxTokens,
      sessionStore: this.#config.sessionStore,
      roundStore: this.#config.roundStore,
      tracer: this.#config.tracer,
      messages: this.#config.messages,
      enableContextSummary: this.#config.enableContextSummary,
      webSearchProvider: this.#config.webSearchProvider,
      fetchProvider: this.#config.fetchProvider,
      codeExecutionProvider: this.#config.codeExecutionProvider,
      projectSearchProvider: this.#config.projectSearchProvider,
      // 图片摄取端口：透传装配 → toolExec 与 loop（read_image 暴露面按此 + 视觉位逐 step 裁剪）
      imageReadPort: this.#config.imageReadPort,
      // 工具 deny 集（工具面第二根轴 · 减法）：透传装配 → toolExec.setDenyTools。
      // 默认 undefined ⇒ 不注入，父会话行为零变化；子会话 v1 只传 SUBAGENT_DENIED_TOOLS。
      denyTools: this.#config.denyTools,
      // 工具 allow-only 集（工具面排他轴）：与 denyTools 同形态，从 #config 透传进装配器。
      // 与构造段成对——少任何一段，字段都到不了执行器（类型系统不会报，暴露面静默全开）。
      allowOnlyTools: this.#config.allowOnlyTools,
      // 运行环境提供者：漏转发 ⇒ 装配期初始前缀缺「## 运行环境」段（固定开销也随之偏小）；
      // 每轮 prepare 刷新会按 #config 重建前缀自愈，故只在首轮前可见，但装配期快照应与运行期同源。
      environmentProvider: this.#config.environmentProvider,
      // 脚本执行 node 路径（可选）：透传装配 → toolExecutor/assembler 脚本执行回调
      scriptNodePath: this.#config.scriptNodePath,
      // 禁用技能清单：透传装配 → SkillManager.setDisabledSkills
      disabledSkills: this.#config.disabledSkills,
      // 挂载清单（S1a）：透传装配 → ToolExecutor.setToolMounts / SkillManager.setMountedSkills
      toolMounts: this.#config.toolMounts,
      skillMounts: this.#config.skillMounts,
      // 工作区信任态：透传装配 → 旧 ResidentRulesManager 的 fail-closed 闸（非 true = 旧层不装配）；
      // 固定目录 .memora/rules 的 ProjectRulesManager 不消费此值
      workspaceTrusted: this.#config.workspaceTrusted,
      existingSkillManager: this.skillManager,
      // 策略覆盖不经组装器：AssembleInput 零消费，真实消费链 = 本类
      // 构造 SeedOrchestrator deps 时直传（见 #createSeedOrchestrator 的 strategyOverride），
      // 由 resolveActiveStrategy 解析——非权限类字段由覆盖值胜出，toolReadonly / toolMode 只能收紧
      //（判据唯一真源 = role-pack/strategyResolver.ts 的 PERMISSION_FIELD_LENIENCE）；策略解析唯一链在 seed 侧。
      // Agent 稳定能力（emit/守卫/暂停/角色切换）：接线下沉后仅传能力，接线语义在组装器唯一实现
      hooks: {
        // 桥接 SessionManager 宽类型事件到 Agent 强类型 emit（校验事件名在 AgentEventMap 内，避免不安全断言）
        emit: (event, data) => {
          if (AGENT_EVENT_SET.has(event)) {
            this.emit(event as keyof AgentEventMap, data as AgentEventMap[keyof AgentEventMap]);
          }
        },
        isChatBusy: () => this.internals.chatLockManager?.isBusy ?? false,
        requestPause: (reason, source) => {
          this.requestPause(reason, source);
        },
        preExecutionCheck: this.#config.preExecutionCheck,
        // 检查点恢复协议角色契约重注入 → Agent 生命周期（工具暴露面 / loop 前缀刷新）
        applyRolePackToolExposure: () => this.applyRolePackToolExposure(),
        refreshRolePackPrefixOnLoop: () => this.refreshRolePackPrefixOnLoop(),
        // 会议逐项切换：随 active 任务项刷新本轮装配视角
        applyActivePlanItemAssembly: () => this.applyActivePlanItemAssemblyIfChanged(),
      },
    });

    this.history = result.history;
    this.loop = result.loop;
    // 有效窗口变更 → 同步 ContextPreparer。有效窗口的**唯一计算点在 loop**
    // （min(provider 窗口, 角色包 contextLimit)），此处只做分发；用闭包读最新
    // internals.contextPreparer，避免与装配顺序耦合。
    this.loop.onContextWindowChanged = (effectiveTokens: number) => {
      this.internals.contextPreparer?.setMaxContextTokens(effectiveTokens);
    };
    // 后台任务自然终态 → Agent 事件面（脱管后 turn 已结束，宿主挂在 turn 生命周期上的
    // 推送时机覆盖不到「任务自然跑完」，缺此事件 UI 会一直显示假活跃的「运行中」。见方案文档 §5.2.2）。
    // 走既有 TypedEventEmitter：宿主 bindAgentNoticeEvents 的「先 off 再 on」幂等模式适用。
    // 主动 kill 不发此事件（注册表刻意不回调），kill 后的 UI 刷新由宿主 kill 路径自行回推。
    this.loop.setBackgroundTaskSettledEmitter((task) => {
      this.emit('backgroundTaskSettled', {
        taskId: task.taskId,
        command: task.command,
        status: task.status,
      });
    });
    this.toolExec = result.toolExec;
    this.skillManager = result.skillManager;
    this._rolePackManager = result.rolePackManager;
    // 角色包切换锁定事件：rolePackManager 触发锁定时，Agent 向宿主发射 rolePackSwitchLocked 事件
    this._rolePackManager.onRolePackSwitchLocked((reason, lockedSeconds) => {
      this.emit(AGENT_EVENTS.rolePackSwitchLocked, { reason, lockedSeconds });
    });
    this.memoryInspector = result.memoryInspector;
    this.workProjection = result.workProjection;
    this.residentRules = result.residentRules;
    this.projectRules = result.projectRules;
    this.internals.sessionArchiver = result.sessionArchiver;
    this.textPolisher = result.textPolisher;
    this.internals.roundSummaryGenerator = result.roundSummaryGenerator;
    // 会话管理器由组装器创建（先于 loop），Agent 直接持有
    this._sessionManager = result.sessionManager;
    // 输入增强管线由组装器创建，Agent 只保留编排调用点
    this.internals.contextPreparer = result.contextPreparer;
    // 后台任务槽位调度器（实例级）：assembler 创建时已注入 toolExec（命中 touch）；
    // 此处持有 → 下方创建 seedOrchestrator 时注入 SeedDeps（摘要/命名）+ close() 单点等待。
    this.internals.backgroundTasks = result.backgroundTasks;
  }

  // ─── Provider 管理 ────────────────────────────────────

  setProvider(provider: LlmProvider): void {
    // 对话中切换会导致同循环内前后两次 LLM 调用命中不同 Provider（上下文窗口假设/工具格式不一致）
    this.assertNotBusy('切换 Provider');
    this.#provider = provider;
    if (this.loop) {
      this.loop.setProvider(provider);
    }
    // 前台也是后台通道的解析原料（未配置后台模型时结果就是前台实例，配置了则是升级目标）⇒
    // 前台一换必须重算并重注入，否则三个后台消费者仍停在装配期旧前台实例上（见 applyBackgroundChannel）
    this.applyBackgroundChannel();
    logger.info({ provider: this.#provider.name }, 'Provider 已切换');
  }

  /**
   * 运行时更新上下文窗口上限（token）
   *
   * 模型热切换配套：同步三处装配期值拷贝（loop 截断/软上限、ContextManager 阈值、
   * ContextPreparer 预算与占用快照），全部对新窗口即刻生效。对话进行中禁止更新
   * （与 setProvider 同守卫）。
   *
   * @param tokens 新窗口 token 数
   */
  setContextWindow(tokens: number): void {
    this.assertNotBusy('切换上下文窗口');
    this.#config.maxContextTokens = tokens;
    if (this.loop) {
      // loop 内部按 min(provider 窗口, 角色包 contextLimit) 重算**有效窗口**，并经
      // onContextWindowChanged 回调把有效值同步到 contextPreparer —— 计算点唯一（在 loop）。
      this.loop.setContextWindow(tokens);
    } else if (this.internals.contextPreparer) {
      // loop 尚未装配（早期阶段）：无角色策略可叠加，直接用 provider 窗口
      this.internals.contextPreparer.setMaxContextTokens(tokens);
    }
    logger.info({ providerWindow: tokens }, 'provider 上下文窗口已更新');
  }

  /**
   * 运行时更新 per-LLM 输出预算默认值（token）
   *
   * Provider 热切换配套（与 setContextWindow 同链路）：同步 #config 拷贝并即时生效于 loop——
   * 切换 Provider 后新配置的 maxTokens 无需重装 Agent。undefined = 清除（回服务端默认）。
   * 不设 assertNotBusy：maxTokens 是请求参数（非上下文结构），轮内下一迭代即用新值，无一致性风险。
   *
   * @param tokens 新输出预算（token）；undefined 清除
   */
  setMaxTokens(tokens: number | undefined): void {
    this.#config.maxTokens = tokens;
    if (this.loop) {
      this.loop.setDefaultMaxTokens(tokens);
    }
    logger.info({ maxTokens: tokens }, 'per-LLM 输出预算已更新');
  }

  /**
   * 读取本轮请求体**实际**携带的 max_tokens（生效值），供宿主取证面写 meta。
   *
   * 薄委托：优先级裁决收敛在 AgentLoop.buildChatOptions（见其注释），此处不复制规则——
   * 否则「谁压过谁」会在宿主侧长出第二真理源。loop 未装配时返回 undefined。
   */
  getEffectiveMaxTokens(): number | undefined {
    return this.loop?.getEffectiveMaxTokens();
  }

  setBackgroundProvider(provider: LlmProvider | null): void {
    // 与 setProvider 一致，对话进行中禁止切换后台 Provider
    this.assertNotBusy('切换后台 Provider');
    // 对外快照保留宿主原值（不含装饰器）：`getBackgroundProvider()` 上报的是「用户选的后台 Provider」
    this.#backgroundProvider = provider;
    // 解析与注入归 applyBackgroundChannel（与 setProvider 共用，判据不在这里重写一份）
    this.applyBackgroundChannel();
    logger.info({ hasBackground: !!provider }, '后台 Provider 已切换');
  }

  /**
   * 重新解析「后台通道 Provider」并注入三个后台消费者（归档 / 摘要 / 润色）。
   *
   * 唯一解析点 = `resolveBackgroundProvider`（装配期 `assembler` 同源），本方法只做分发，
   * 不重写「后台失败怎么办」的判据。
   *
   * **两个调用点（缺一即假生效）**：
   * - `setBackgroundProvider`：用户改**后台**模型；
   * - `setProvider`：用户改**前台**模型——未配置后台模型时解析结果就是**当前前台实例**，
   *   前台一换必须重注入，否则三个消费者永久停在装配期那个旧前台实例上
   *   （表现为「换了模型，摘要 / 归档 / 润色仍走旧模型」，且没有任何测试会红）。
   *
   * 必须传**解析后的实例**而非 `null`：消费者内部的 `defaultProvider` 是装配期快照，
   * 传 null 只会回退到旧实例 —— 热切换对它无效（这正是此前前台热切换的缺口所在）。
   * 新增第四个后台消费者时在本方法登记（两个调用点自动覆盖）。
   */
  private applyBackgroundChannel(): void {
    const effective = resolveBackgroundProvider(this.#backgroundProvider, this.#provider);
    // 逐个注入：勿改写成「所有后台组件」——全称句会随新增消费者静默失真
    if (this.internals.roundSummaryGenerator) {
      this.internals.roundSummaryGenerator.setBackgroundProvider(effective);
    }
    if (this.internals.sessionArchiver) {
      this.internals.sessionArchiver.setBackgroundProvider(effective);
    }
    if (this.textPolisher) {
      this.textPolisher.setBackgroundProvider(effective);
    }
  }

  // ─── 归档模式管理 ───────────────────────────

  /**
   * 运行时切换归档模式：**对话进行中不即时生效** → 暂存期望值 + 抛错，由 flushPendingTurnEndTasks 补执行。
   *
   * 契约与 reloadConfig(source) 逐字同构：
   *   - busy 时 **既暂存、又抛错**——抛错是「已排期到轮终」的传输方式，不是「静默接受」。
   *     宿主据此走 catch 分支向用户如实说明「运行时将在当前对话结束后生效」（settingsPanel.setArchiveMode）。
   *   - 补执行点：chat() / resumeExecution() 的 finally（流退出），见 flushPendingTurnEndTasks。
   *
   * ⚠ 守卫用 chatLock.isBusy（`assertNotBusy` 同源），而该锁 180s 超时会**自动释放且不中断生成流**
   *   （见 ChatLockManager.acquire 计时器）⇒ 长轮跑过 180s 后本方法会即时生效而非暂存，
   *   此时本轮的**后半程**即按新模式归档。这是既有判据的缺陷，非本方法引入；
   *   判据统一问题已登记专项（本批不动判据），此处如实注明而非回避。
   */
  setArchiveMode(mode: ArchiveMode): void {
    if (this.internals.chatLockManager?.isBusy) {
      // 先暂存后抛：任何一次拒切都排期到轮终，用户偏好既不会丢也不会被伪造为「已生效」
      // （最坏情况还有「装配期读持久化配置注入」兜底，见宿主 `buildAssembleOptions`）。
      this.pendingArchiveMode = mode;
      logger.info({ mode }, '对话进行中，归档模式切换已暂存，将在流退出时补执行');
      throw chatBusyError('切换归档模式');
    }
    // 清槽落点必须在幂等 return **之前**（三条出口全覆盖）：
    // 否则「即时改成当前值」会命中幂等直接 return，旧暂存仍在轮终覆盖用户最后一次表态。
    this.pendingArchiveMode = null;
    const prev = this.#config.archiveMode;
    if (prev === mode) return; // 幂等：无变更直接返回
    this.#config.archiveMode = mode;
    this.emit(AGENT_EVENTS.archiveModeChanged, { from: prev, to: mode });
    logger.info({ from: prev, to: mode }, '归档模式已切换');
  }

  /**
   * 查询当前归档模式（宿主 UI 可据此同步显示）
   */
  getArchiveMode(): ArchiveMode {
    return this.#config.archiveMode;
  }

  /**
   * 获取角色包切换锁定状态（透传 RolePackManager，宿主 IPC 层据此区分"切换失败"原因）
   * @returns locked 是否锁定；unlockAt 锁定自动恢复时间戳（ms epoch），未锁定时为 null
   */
  getRolePackSwitchLockStatus(): { locked: boolean; unlockAt: number | null } {
    this.assertInitialized('getRolePackSwitchLockStatus');
    if (!this._rolePackManager) return { locked: false, unlockAt: null };
    return this._rolePackManager.getSwitchLockStatus();
  }

  /**
   * 获取当前激活角色包的 traits（宿主情感计算 API）
   *
   * @returns traits 键值对，无激活角色包或无 traits 时返回 undefined
   */
  getActiveTraits(): Record<string, number> | undefined {
    return this._rolePackManager?.getActiveTraits();
  }

  /**
   * 刷新 AgentLoop 的 systemPromptPrefix（SSOT：buildSystemPromptPrefix）
   *
   * 角色包是 system prompt 的唯一注入源。调用时机：手动切换成功后、reloadConfig 重载后；
   * loop 为 null 时静默跳过（init 前或 close 后边界）。统一走 buildSystemPromptPrefix 真理源，
   * 全局技能清单也在该前缀内（不能只拼 rolePackPrompt）。等价于「按 activePack 视角刷新」（roundRole=null）。
   */
  private refreshRolePackPrefixOnLoop(): void {
    this.refreshRolePackPrefixForRound(null);
  }

  /**
   * 会议阶梯推进：按当前 active 任务项的 rolePack 派生本轮装配视角。
   *
   * 由 assembler.getTaskTable 每轮注入时驱动（hooks.applyActivePlanItemAssembly），与任务表渲染同源，
   * 保证后继 step 换角色即时生效（装配视角不能只在 prepare.run 设一次，否则展示层正确/装配层冻结）。
   * roundRole=candidate（可能为 null，无有效覆盖时回落 activePack 组长），调 refreshRolePackPrefixForRound 重建前缀。
   * 防重：candidate 与 rolePackManager 当前 roundAssemblyPerspective 一致则跳过，避免每轮迭代重复重建。
   */
  private applyActivePlanItemAssemblyIfChanged(): void {
    const plan = this._sessionManager?.getCheckpoint()?.plan ?? [];
    const active = plan.find((s) => s.status === 'active');
    const candidate = this._rolePackManager?.resolveRoundAssemblyRole(active?.rolePack) ?? null;
    if (candidate === this._rolePackManager?.roundAssemblyPerspective) return;
    this._rolePackManager?.setRoundAssemblyRole(candidate);
    this.refreshRolePackPrefixForRound(candidate);
    logger.debug({ roundAssemblyRole: candidate }, '会议装配视角随 active 任务项切换');
  }

  /**
   * 按本轮表层装配视角刷新 AgentLoop 前缀（会议机制）
   *
   * roundRole=null（日常态）→ 回落 activePack 前缀；roundRole 为任务项角色 → 该角色
   * persona/rules/skills 全量表层装配（buildSystemPrompt(name)）。策略键恒为 activePack：
   * ChatOptions（temperature/outputLimit）由 activePack 策略构建，不随视角变（键不换防抖动）。
   * 由 seed prepare 每轮调用（`refreshRolePackPrefixForRound` 契约），保证前缀始终匹配本轮装配角色。
   */
  private refreshRolePackPrefixForRound(roundRole: string | null): void {
    if (!this.loop) return;
    const assemblyName = roundRole ?? this._rolePackManager?.activeName ?? undefined;
    const rolePackPrompt = this._rolePackManager?.buildSystemPrompt(assemblyName) ?? '';
    const globalSkillList = this.skillManager?.buildSkillList() ?? '';
    // 作品投影装配块：缓存于 manager（装配时刷新 + register_work 更新），同步读取即可
    const workProjectionContext = this.workProjection?.contextBlock() ?? '';
    // 项目规则段：同步读缓存（本轮入口已 await refresh；`.memora/rules` 空段与旧常驻段空段自动跳过）。
    // 禁止在此做 IO —— 本函数是同步 void 刷新链，读盘必须在 turn 入口（refreshTurnAssembly）。
    const residentRulesContext = combineRuleSegments(
      this.projectRules?.contextBlock(),
      this.residentRules?.contextBlock(),
    );
    // 运行环境事实段（命令执行能力方案 §10.4-②）：同步取宿主快照并格式化（未注入 → 空串不注入）。
    // getEnvironment 为同步接口，刷新路径（本函数为同步 void）可无等待拉取最新快照；
    // 环境事实是低频变化数据，宿主可自行缓存，内核每次重建前缀即拉最新。
    const environmentContext = buildEnvironmentContextBlock(
      this.#config.environmentProvider?.getEnvironment() ?? null,
    );
    // 本会话职责边界段（托管派活 mandate）：同步读当前会话 SessionMeta（内存 Map，零 IO）。
    // 真机 T5：App 只把边界落 workOrder、Worker 首轮只拿 text ⇒ Worker 不知道边界存在而越界改文件；
    // HAND-BACK-UNREACHABLE-1：协议原先只在 Router 工具描述里，Worker 收不到 ⇒ 只知边界、
    // 不会交回。现由宿主常量注入（delegationRuleProvider）。
    const currentMeta = this.readCurrentSessionMeta();
    const workOrderContext = buildWorkOrderContextBlock(currentMeta?.workOrder);
    // 交回/自报协议的注入判据 = 「是不是派活开的会话」，不是「填没填 mandate」。
    // mandate 在 create_session 里可选（DECOUPLE-1）：只按 workOrder 判会让「派活但未写边界」
    // 的 Worker 静默拿不到协议（工具不报错、行为降级），而 declaredPaths 由同一创建入口四键必填写入，
    // 两者任一存在即派活会话。注意 boundary 段仍只在 workOrder 非空时出现（语义边界≠技术范围）。
    const isDelegatedSession =
      Boolean(currentMeta?.workOrder?.trim()) || (currentMeta?.declaredPaths?.length ?? 0) > 0;
    const delegationRuleContext = isDelegatedSession
      ? buildDelegationRuleContextBlock(this.#config.delegationRuleProvider?.() ?? '')
      : '';
    const newPrefix = buildSystemPromptPrefix(
      rolePackPrompt,
      globalSkillList,
      undefined,
      workProjectionContext,
      environmentContext,
      residentRulesContext,
      workOrderContext,
      delegationRuleContext,
    );
    this.loop.refreshRolePackPrefix(newPrefix);
    // 底盘占用无需另报：refreshRolePackPrefix 已重建 messages[0]，loop 侧固定开销/占用快照
    // 从同一真源（getFixedOverheadTokens）实时派生（含工具 schema），不再有「切包后旧值残留」。
    // 同步注入角色包策略的 ChatOptions 覆盖项（temperature / outputLimit）
    // 键恒为 activePack：buildChatOptionsFromStrategy 读激活包策略，不随本轮装配视角变
    this.loop.setChatOptions(this.buildChatOptionsFromStrategy());
  }

  /**
   * 取当前会话的元数据（`SessionMeta`，托管派活的 workOrder / declaredPaths 均在此）
   *
   * 同步内存读：SessionStore 的 meta 是启动期加载的 Map，零 IO，可放进同步刷新链。
   * 未注入 sessionStore / 会话管理器未就绪 / 无当前会话 → undefined，
   * 由各消费方按「无该事实」降级（`buildWorkOrderContextBlock` 转空串、协议段不注入）。
   */
  private readCurrentSessionMeta(): SessionMeta | undefined {
    const manager = this._sessionManager;
    const current = manager?.getCurrentSessionInfo();
    if (!manager || !current) return undefined;
    // SessionManager 的读口本身是可选链（未注入 sessionStore / store 未实现 getSessionMeta
    // 均返回 undefined）：与改动前一样按「无元数据」降级，不让提示词刷新链因辅助能力缺失而中断。
    return manager.getSessionMeta(`${current.date}-${current.session}`);
  }

  /**
   * 从当前激活的角色包策略构建 ChatOptions 覆盖项
   * 将 act.temperature / act.outputLimit 映射到 ChatOptions 字段；输出上限最终与 per-LLM 默认值
   * 取**更小值**（两者皆为「上限」，须同时满足）——收敛在 `buildChatOptions`，此处不裁决大小。
   */
  private buildChatOptionsFromStrategy(): Partial<ChatOptions> | undefined {
    const strategy = this.getActiveStrategy();
    if (!strategy) return undefined;

    const chatOptions: Partial<ChatOptions> = {};
    const act = strategy.act;

    // act.temperature → ChatOptions.temperature（限 0-2；边界 SSOT = strategyKeys.isTemperature，不重复字面量）
    const temperature = act?.temperature;
    if (isTemperature(temperature)) {
      chatOptions.temperature = temperature;
    }

    // act.outputLimit → ChatOptions.maxTokens（需 ∈ [1, MAX_OUTPUT_LIMIT]，越界忽略防资源失控）
    const outputLimit = act?.outputLimit;
    if (typeof outputLimit === 'number' && outputLimit > 0 && outputLimit <= MAX_OUTPUT_LIMIT) {
      chatOptions.maxTokens = outputLimit;
    }

    return Object.keys(chatOptions).length > 0 ? chatOptions : undefined;
  }

  /**
   * 角色包系统的唯一切换入口（自动匹配 + 手动切换共用）：activate 更新激活态 → 发射 rolePackSwitched 事件
   * → 刷新 AgentLoop 前缀 → 同步工具白名单。
   * @returns 是否切换成功。false 有两种成因（**均不发射切换事件**）：角色包不存在、
   * 切换锁已激活（30s 内已满 5 次即限流）；调用方须以 getRolePackSwitchLockStatus() 区分，
   * 不可由「返回 false + 未收到 rolePackSwitchLocked」推断为"不存在"（被锁时该事件不发射，
   * 仅在**触发锁定**的那一次切换中发射，而那一次返回 true）。同名切换幂等返回 true。
   */
  switchRolePack(name: string): boolean {
    this.assertInitialized('switchRolePack');
    const rpm = this._rolePackManager;
    if (!rpm) return false;
    const prevName = rpm.activeName;
    if (prevName === name) return true;
    const ok = rpm.activate(name);
    if (!ok) {
      logger.warn({ name }, '切换角色包失败（不存在或切换锁已激活）');
      return false;
    }
    // 装配期核对 disableTools 是否都是已注册工具名（tasks/01 §7.6 锚点 3）：
    // validator 无 IO 判不了未知名，拼错的条目在 isToolExposed 里永远匹配不上 = 静默失效，
    // 故在此（切换入口、每次用户动作只跑一次）报出来。
    this.reportUnknownDisableTools();
    this.emit(AGENT_EVENTS.rolePackSwitched, { from: prevName ?? '', to: name });
    this.refreshRolePackPrefixOnLoop();
    this.applyRolePackToolExposure();
    logger.info({ rolePack: name }, '角色包切换');
    return true;
  }

  /**
   * 核对激活角色包的 `disableTools` 是否都是已注册工具名（tasks/01 §7.6 锚点 3）。
   *
   * 为什么只能在这里报：`validator` 是纯函数、拿不到工具注册表（无 IO），判不了「这个名字存不存在」；
   * 而拼错的条目在 `isToolExposed` 里永远匹配不上 ⇒ **用户以为关了、实际开着**（禁用方向 fail-open）。
   * 只在切换入口跑（每次用户动作一次），不在每轮 Prepare 跑——否则日志会被同一条错误刷屏。
   *
   * 只报不拦：拦下会让整个角色包切不过去，用户连「哪个名字写错了」都看不到；
   * 而包的其余能力（persona / 能力位 / 技能）并无问题，为一条工具名全盘拒绝过重。
   *
   * **刻意不挂到 init**：装配期宿主工具可能尚未 `registerTool`（宿主在 assemble 之后注入），
   * 此刻核对会把合法的宿主 / MCP 工具名误报成「未注册」——假警报比晚报一次更伤信任。
   * 用户切的第一次包（或任何一次 switchRolePack）时一切已就绪，是安全且足够的时机。
   */
  private reportUnknownDisableTools(): void {
    if (!this.toolExec) return;
    const act = this._rolePackManager?.getActive()?.strategy.act;
    const names = normalizeDisableTools(act?.disableTools ?? []) ?? [];
    if (names.length === 0) return;
    const unknown = names.filter((n) => !this.toolExec!.isKnownTool(n));
    if (unknown.length > 0) {
      logger.error(
        { rolePack: this._rolePackManager?.activeName, unknown },
        '角色包 disableTools 含未注册工具名：这些条目不会生效（工具仍然可见），请改正 manifest 后重新切换',
      );
    }
  }

  /**
   * 手动归档会话（更新 SessionMeta，委托 ArchiveCoordinator）
   *
   * 适用于 manual 模式（用户手动触发；自动归档由内核监听器在会话切走/分叉离场/暂停超时时触发）。
   * options 透传给 ArchiveCoordinator：内核自动触发传 { autoTriggered: true }（按其模式判断），
   * 用户手动触发省略 options（默认 autoTriggered=false，无条件执行）。
   *
   * @returns 归档结果（updatedFields 可能为空，表示无归档价值或 LLM 失败）
   */
  async archiveSession(
    date: string,
    session: string,
    options?: ArchiveTriggerOptions,
  ): Promise<SessionArchiveResult> {
    this.assertInitialized('archiveSession');
    return this.requireArchiveCoordinator.archiveSession(date, session, options);
  }

  // ─── 配置重载（事件驱动） ───────────────────────

  /**
   * 从 configDir 重新扫描指定 source 并更新内存缓存（设定记忆纯文件装载，不写记忆库）。
   * **空闲时**使当前会话立即生效（无需重启）；**对话进行中**则暂存 source 并抛错（见下方 busy 分支），
   *   由 flushPendingTurnEndTasks 在流退出时补执行——故此处不宜读作「无条件立即生效」。
   * - 'skill' → SkillManager.reload() 重扫 skills/
   * - 'rolePack' → RolePackManager.reload() 重扫 role-packs/（保持激活角色，刷新 AgentLoop 前缀）
   * - 'rule' → 经角色包管理机制热更新（即 rolePack）
   * - undefined → 全量重载 skill + rolePack
   */
  async reloadConfig(source?: string): Promise<{ skill: number; rolePack: number }> {
    this.assertInitialized('reloadConfig');
    if (this.internals.chatLockManager?.isBusy) {
      // 对话中无法热重载：暂存 source 待锁释放后补执行；undefined（全量）不暂存——无具体来源，补执行语义不明
      if (source) {
        this.pendingConfigReload.add(source);
        logger.info({ source }, '对话进行中，配置重载已暂存，将在对话结束后补执行');
      }
      throw chatBusyError('重载配置');
    }

    // rule 是角色包的一部分，重载走 rolePack 路径
    if (source === 'rule') {
      logger.info('rule 类型重载：触发角色包重新扫描');
      return this.reloadConfig('rolePack');
    }

    const result = { skill: 0, rolePack: 0 };
    const errors: Error[] = [];

    // 按需重载：source 缺省时全量重载，否则只重载指定类型
    const shouldReloadSkill = !source || source === 'skill';
    const shouldReloadRolePack = !source || source === 'rolePack';

    if (shouldReloadSkill && this.skillManager) {
      try {
        result.skill = await this.skillManager.reload();
      } catch (err) {
        errors.push(toError(err));
        logger.warn({ err: toError(err) }, 'reloadConfig: skillManager.reload 失败');
      }
    }

    if (shouldReloadRolePack && this._rolePackManager) {
      try {
        result.rolePack = await this._rolePackManager.reload();
        // 角色重载后刷新 AgentLoop 前缀
        if (this.loop) {
          this.refreshRolePackPrefixOnLoop();
        }
        // 角色重载后必须重放工具暴露面：包内工具的脚本 hash 可能已变（旧批准须失效，
        // §8.1 #10 / §8.7 锚点 7），capabilities / kind / disable* 也可能已变。
        // 只刷 prompt 前缀而不重放工具面 ⇒ 旧注册闭包残留，脚本换了内容仍在跑（安全缺口）。
        this.applyRolePackToolExposure();
      } catch (err) {
        errors.push(toError(err));
        logger.warn({ err: toError(err) }, 'reloadConfig: rolePackManager.reload 失败');
      }
    }

    if (errors.length > 0) {
      logger.warn({ source, ...result, errorCount: errors.length }, '配置热重载部分失败');
    } else {
      logger.info({ source, ...result }, '配置已热重载');
    }
    return result;
  }

  // ─── 组件访问 ─────────────────────────────────────────

  // ─── 守卫方法 ───────────────────────────────────────────

  /**
   * 检查 Agent 是否已初始化（methodName 用于错误消息，requires 为需检查的组件列表）
   */
  private assertInitialized(
    methodName: string,
    requires: Array<'history' | 'loop' | 'projectManager' | 'provider'> = ['history', 'loop'],
  ): void {
    if (!this._initialized) {
      throw configError('Agent 未初始化', '请先调用 init()', [
        `在 ${methodName}() 前调用 await agent.init()`,
      ]);
    }
    const deps: Record<string, unknown> = {
      history: this.history,
      loop: this.loop,
      projectManager: this.projectManager,
      provider: this.provider,
    };
    for (const dep of requires) {
      if (!deps[dep]) {
        throw configError('Agent 未初始化', `${dep} 组件不可用`, [
          `在 ${methodName}() 前调用 await agent.init()`,
        ]);
      }
    }
  }

  /**
   * 断言对话未进行中（统一守卫）：破坏状态一致性的入口统一在此做 isBusy 检查。
   * reloadConfig 不使用本方法——它在 isBusy 时需暂存 source 而非直接抛错。
   */
  private assertNotBusy(operation: string): void {
    if (this.internals.chatLockManager?.isBusy) {
      throw chatBusyError(operation);
    }
  }

  // 断言 getter：非空或抛明确错误，替代 this.loop!/history!/pctx! 非空断言
  private get requireLoop(): AgentLoop {
    if (!this.loop)
      throw configError('AgentLoop 未初始化', undefined, ['在调用此方法前执行 await agent.init()']);
    return this.loop;
  }

  private get requireArchiveCoordinator(): ArchiveCoordinator {
    if (!this.internals.archiveCoordinator)
      throw configError('ArchiveCoordinator 未初始化', undefined, [
        '在调用此方法前执行 await agent.init()',
      ]);
    return this.internals.archiveCoordinator;
  }

  private get requireSessionManager(): SessionManager {
    if (!this._sessionManager)
      throw configError('SessionManager 未初始化', undefined, [
        '在调用此方法前执行 await agent.init()',
      ]);
    return this._sessionManager;
  }

  /**
   * 获取角色包管理器（system prompt 的唯一注入源，返回 null 表示 Agent 未初始化）
   */
  get rolePackManager(): RolePackManager | null {
    return this._rolePackManager;
  }

  /**
   * 注入角色包工具批准记录（宿主用户级配置 `memora.approvedPackTools` 的投递入口）。
   *
   * 批准记录是**内核唯一的生产者入口**：没有它，包内工具一律视为未批准、不注册（§8.9 R1）。
   * 注入后立即重放工具暴露面——宿主保存批准即生效，无需重开会话。
   *
   * @param approvals 批准记录（包名 + 工具名 + 脚本 hash；空数组 = 全部撤销批准）
   */
  setRolePackToolApprovals(approvals: readonly RolePackToolApproval[]): void {
    this.rolePackToolApprovals = approvals;
    this.applyRolePackToolExposure();
  }

  /**
   * 获取当前激活的 L2 行为策略：从激活角色包读取，未激活时用全局默认值；供各阶段按策略调整行为
   */
  getActiveStrategy(): BehaviorStrategy {
    return this._rolePackManager?.getActive()?.strategy ?? DEFAULT_BEHAVIOR_STRATEGY;
  }

  /**
   * 应用当前角色包的工具暴露面（换角色 → 工具集切换）。
   * 🔴 三态（CAP-TRISTATE-1）：`undefined` = 未声明能力（**内置特权工具**放行全部，向后兼容旧包；
   * 池内 MCP 工具仍受角色挂载轴约束，不因本态放行，见 `toolMounts` / 挂载表）；
   * `[]` = 显式空能力（仅常驻工具）；非空数组 = 白名单。
   * **必须判 `undefined`，不得判 `length > 0`**——后者把「显式空」与「未声明」折叠成同一个「全开」。
   * toolMode=block 全禁与此正交；变更经 setToolWhitelist → onToolsChanged 链路同步 loop 快照与 system prompt。
   */
  private applyRolePackToolExposure(): void {
    if (!this.toolExec) return;
    const active = this._rolePackManager?.getActive();
    // 包内工具与组面/能力面正交：先按「当前包 + 批准集」重放注册。
    // 注册本身不按 capabilities / kind 过滤（§8.4 R7）：暴露判据在 isToolExposed 查询期执行，
    // 入口层预判能力位会造出「入口说能、执行说不能」的双头语义。
    this.applyRolePackTools(active);
    const capabilities = active?.capabilities;
    // undefined ⇒ null（setToolWhitelist(null) = 不设白名单）；[] ⇒ resolveCapabilityTools([]) = []（仅常驻）
    const whitelist = capabilities === undefined ? null : resolveCapabilityTools(capabilities);
    this.toolExec.setToolWhitelist(whitelist);

    // ── 组面派生（tasks/01 §7.2 · 判据在 ToolExecutor.isToolExposed 查询期执行）──
    const kind = active?.meta.kind;
    const act = active?.strategy.act;
    const disabledGroups = act?.disableGroups;
    // kind 的正向授权组（§7.3 kind 表）：assistant 只给 orchestrate；
    // work / 未声明 ⇒ null（不设正向面 = 默认全开，ADR-045）。本行是该映射的唯一定义点。
    const allowedGroups: ReadonlySet<ToolGroup> | null =
      kind === 'assistant' ? new Set<ToolGroup>(['orchestrate']) : null;
    // disableTools 双形态（JSON 数组 / 宿主表单逗号串）在此归一。
    // 非法值已在装载期被 validator 拦下（error 级包进不了这里），故归一失败只可能是
    // 绕过校验的内存态——按空表处理（不扩大禁用面，也不改判 kind）。
    const disabledToolNames = normalizeDisableTools(act?.disableTools ?? []) ?? [];
    const hasDisable = (disabledGroups?.length ?? 0) > 0 || disabledToolNames.length > 0;

    // 未声明 kind 且无禁用表 ⇒ 不启用组面（存量零变化：宿主 allowOnly / deny 逐字继续生效）
    if (allowedGroups === null && !hasDisable) {
      this.toolExec.setToolGroupSurface(null);
      return;
    }

    // 注意：这里**不动**宿主 allowOnlyTools。组面只做收紧，isToolExposed 里与之取交集；
    // 若在此清掉 allowOnly，切回 work 包时没有任何地方能恢复它（宿主只在装配期设一次）
    // ⇒ 封闭工具面被永久炸开（fail-open）。kind 的收紧靠「组谓词遮蔽」实现，不靠清除。
    this.toolExec.setToolGroupSurface({
      allowedGroups,
      disabledGroups: new Set(disabledGroups ?? []),
      disabledTools: new Set(disabledToolNames),
    });
  }

  /**
   * 按「当前激活包 + 批准集」重放包内工具注册（`applyRolePackToolExposure` 的执行段）。
   *
   * 三条不变量：
   *   1. **三键匹配**（包名 + 工具名 + 脚本 hash）：hash 变即回到未批准，须重新批准（§8.1 #10）；
   *   2. **先清后注册**：顺序不可倒——不清旧的话，自家上一版工具会被 `registerRolePackTools`
   *      预检判成「已注册」冲突，导致全量放弃（一个都不注册）；
   *   3. **指纹去抖**：每轮 Prepare 都会调本方法，未见变化即跳过，避免每轮重复触发
   *      `onToolsChanged` 与日志抖动。
   *
   * @param active 当前激活的角色包装配视图（未激活 = null/undefined ⇒ 清空全部包内工具）
   */
  private applyRolePackTools(active: RolePackAssembly | null | undefined): void {
    const tools = active?.tools ?? [];
    const packName = active?.meta.name ?? '';
    // 批准匹配：三键全等才算已批准；未批准的声明不注册（模型看不见，§8.7 锚点 5）
    const approved = tools.filter((t) =>
      this.rolePackToolApprovals.some(
        (a) =>
          a.packName === packName && a.toolName === t.name && a.scriptHash === t.impl.scriptHash,
      ),
    );
    // 指纹 = 包名 + 应注册集合的完整描述（含脚本真实路径与 hash：换包 / 脚本一改即重放；
    // 含说明/组/只读/参数表：定义变了也重放）。
    // ⚠️ 必须含 packName 与 resolvedPath：两个包若脚本内容相同（hash 相同）但路径不同，
    // 只按 name+hash 判会误判「已应用」而沿用旧包的路径闭包。
    // ⚠️ 必须含 parameters：manifest 改参数表但脚本没改时 hash 不变，漏了它就会
    // 跳过重放 ⇒ 模型手里的仍是旧 schema（没有任何测试会红）。
    const appliedKey = JSON.stringify([
      packName,
      approved.map((t) => [
        t.name,
        t.impl.resolvedPath,
        t.impl.scriptHash,
        t.group,
        t.readonly,
        t.description,
        t.parameters,
      ]),
    ]);
    if (appliedKey === this.rolePackToolsAppliedKey) return;
    this.rolePackToolsAppliedKey = appliedKey;

    // 先清旧工具（上一包 / 上一版批准集），再注册新工具
    this.toolExec!.clearRolePackTools();
    if (approved.length === 0) return;

    const entries = approved.map((tool) => ({
      definition: this.buildRolePackToolDefinition(tool),
      handler: this.createRolePackToolHandler(tool, active?.packageRoot),
    }));
    // 名字真源仍在 ToolExecutor（§8.4 R4）：冲突时它会全量放弃并逐个报出冲突名
    this.toolExec!.registerRolePackTools(entries);
  }

  /**
   * 由包内工具声明构造 `ToolDefinition`（模型可见契约面）。
   *
   * `confirmPolicy: 'audit'` 在此**强制**写死（§8.9 R2）：包内工具必然执行第三方脚本，
   * 免弹窗但**不免审计**；manifest 不得声明该字段（validator 已拦，防止包作者自降审批）。
   *
   * @param tool 装配期解析出的包内工具（缺省值已归一）
   */
  private buildRolePackToolDefinition(tool: RolePackTool): ToolDefinition {
    return {
      name: tool.name,
      description: tool.description,
      parameters: {
        type: 'object',
        // 浅拷贝：ToolDefinition 要求可变 Record/数组，角色包声明是 readonly（防下游改到真源）
        properties: { ...tool.parameters.properties },
        required: [...tool.parameters.required],
      },
      group: tool.group,
      readonly: tool.readonly,
      // 免弹窗不免审计：过闸自动放行，仍落 write-auto 审计
      confirmPolicy: 'audit',
      // 脚本改盘目标不可静态定位 ⇒ 显式声明 opaque（与 fail-closed 缺省同义，显式防止未来默认放宽）
      diskWrite: 'opaque',
    };
  }

  /**
   * 由包内工具声明构造执行处理器：模型参数经 **stdin（JSON）** 投喂脚本，复用 `runSkillScript`
   * 这一既有唯一执行面（不另写一套 spawn，避免进程治理/杀树/超时两套实现漂移）。
   *
   * 结果契约：脚本须向 stdout 输出一个 JSON 值；非 JSON / 空输出一律工具错误，且**不回原文**
   * （原文可能含注入内容，回原文等于把不可信文本当工具结果喂给模型）。
   *
   * @param tool 装配期解析出的包内工具
   * @param cwd 角色包根（脚本可据此读包内相对资源；undefined 时由 node 取当前进程目录）
   */
  private createRolePackToolHandler(tool: RolePackTool, cwd: string | undefined): ToolHandler {
    return async (args, ctx) => {
      // 参数走 stdin 而非 argv：避免引号 / 空格 / 超长内容在 argv 拼接处被二次解释
      const result = await runSkillScript(
        tool.impl.resolvedPath,
        tool.impl.runtime,
        [], // argv 留空（参数全部经 stdin）
        undefined, // 默认超时（60s）
        cwd,
        this.#config.scriptNodePath,
        ctx.signal,
        JSON.stringify(args ?? {}),
      );
      // 失败三态（超时 / 中断 / 非零退出）→ 工具错误，附脚本 stdout/stderr 事实。
      // 控制字符必须在本层剥掉（与 builtin run_skill_script 同源，那里是
      // sanitizeExternalText = stripControlChars + 定长截断）：脚本 stderr 是第三方内容，
      // ESC 序列原样回喂 = 把不可信字节当工具结果。长度维度**不在本层重复上限**——
      // token 级 offload 已兜，且定长常量真源在 toolExecutor，此处再写一份必漂移。
      if (result.timedOut || result.aborted || result.exitCode !== 0) {
        throw toolError(
          `角色包工具 ${tool.name} 执行失败`,
          stripControlChars(formatScriptResult(result)),
          ['检查脚本逻辑与传入参数是否正确'],
          undefined,
          ToolErrorCode.CUSTOM_TOOL_FAILED,
        );
      }
      const stdout = result.stdout.trim();
      if (!stdout) {
        throw toolError(
          `角色包工具 ${tool.name} 无输出`,
          '脚本成功退出但 stdout 为空；包内工具必须向 stdout 输出一个 JSON 值',
          ['让脚本把结果以 JSON 写进 stdout'],
          undefined,
          ToolErrorCode.CUSTOM_TOOL_FAILED,
        );
      }
      try {
        JSON.parse(stdout);
      } catch {
        // 不回原文：错误文案只陈述事实，避免把不可信脚本输出当工具结果注入上下文
        throw toolError(
          `角色包工具 ${tool.name} 输出不是合法 JSON`,
          '脚本 stdout 无法解析为 JSON（内容已隐去，避免把不可信文本当工具结果）',
          ['让脚本只向 stdout 输出一个 JSON 值'],
          undefined,
          ToolErrorCode.CUSTOM_TOOL_FAILED,
        );
      }
      return stdout;
    };
  }

  // ─── 记忆生命周期 ───────────────────────────────────────

  /**
   * 立即执行一次孤儿 Round 垃圾回收（宿主手动触发入口）。
   *
   * roundStore+storage 未注入时返回空统计（降级不报错）；
   * 对话进行中（chatLock busy）经 shouldSkip 跳过并返回空统计。
   *
   * @returns GC 结果统计（scanned/deleted/memoryCleaned 等）
   */
  gcNow(): GCResult {
    const gc = this.internals.gcService;
    if (!gc) {
      logger.debug('gcNow: roundStore/storage 未注入，GCService 未创建（降级为空转）');
      return {
        scanned: 0,
        orphaned: 0,
        deleted: 0,
        failedDueToRefCount: 0,
        memoryCleaned: 0,
        elapsedMs: 0,
      };
    }
    return gc.run();
  }

  // ─── 关闭 ─────────────────────────────────────────────

  /**
   * 关闭 Agent，释放存储连接等资源
   *
   * @param options.timeoutMs 后台摘要/命名/归档的收口等待上限（毫秒，缺省
   *   `AGENT_CONSTANTS.SHUTDOWN_ARCHIVE_TIMEOUT_MS`）。超时后不再阻塞关闭，同时关闭
   *   `RoundSummaryGenerator` / `SessionNamer` 的迟到写入入口——迟到的 LLM 结果直接丢弃，
   *   不碰已关闭或即将关闭的共享存储（DSK-019）。
   */
  async close(options: { timeoutMs?: number } = {}): Promise<void> {
    const timeoutMs = Math.max(0, options.timeoutMs ?? AGENT_CONSTANTS.SHUTDOWN_ARCHIVE_TIMEOUT_MS);
    const deadline = Date.now() + timeoutMs;
    // 清理 chat 锁管理器（递增 token 使进行中 chat() 的 finally 跳过清理，close 已接管）
    this.internals.chatLockManager?.dispose();
    this.internals.chatLockManager = null;
    // 孤儿 Round GC 停止定时任务（须先于下方 projectManager.shutdown——其会关闭 storage）
    this.internals.gcService?.stopPeriodic();
    this.internals.gcService = null;
    // 等待 WorkProjection 无 inflight 概念（作品投影改为用户主动触发同步写，无后台 LLM 任务）
    // 背景任务统一由下方调度器等待兜底
    // 关键约束：等待**本实例**后台任务在途任务完成（如 touchScores）。
    // 否则 close 后后台任务仍可能 upsert 已关闭的 storage，触发写失效或异常。
    const backgroundTasks = this.internals.backgroundTasks;
    if (backgroundTasks) {
      try {
        const awaited = await backgroundTasks.awaitPending(timeoutMs);
        // 超时后丢弃**未启动**的排队任务（只清队列，不中断在途）——防关后从队列启动新任务写已关 storage
        const discarded = backgroundTasks.cancelPending();
        if (awaited > 0) {
          logger.debug(
            { awaited, discarded },
            'close: 背景任务等待结束（awaited = 初始在途数，超时放弃时非完成数）',
          );
        }
      } catch (err) {
        logger.warn({ err: toError(err) }, 'close: 后台任务等待失败');
      }
    }
    // 等待窗口结束即封住后台 LLM 任务的迟到写入：摘要/命名在 await LLM 返回后才写存储，
    // 超时放行关闭后 storage 会被宿主关掉；此处关闭写入口，迟到结果直接丢弃（DSK-019）。
    this.internals.roundSummaryGenerator?.close();
    this.internals.sessionNamer?.close();
    // 后台「命令」任务实例终态收割——与上方 BackgroundTaskScheduler 是同名异物：
    // 上方等的是归档/打分/命名类内存副作用，此处杀的是注册表（BackgroundTaskRegistry）持有的 shell 子进程。
    // turn 终态刻意脱管不杀（跨轮存活），但注册表按 Agent 实例隔离，实例销毁后任务
    // 不可寻址，不杀就是 OS 层孤儿（观察点 ⑧ 真机实锤：父进程退出后 ping.exe 仍在）。
    // 本调用同时注销注册表的 exit 兜底钩子（close 内同步杀树若因关窗窗口赶不上，
    // exit 钩子是第二触发通路——两通路共用 terminate 单点，非两套机制）。
    // 须在 nullifyAllComponents（loop 置 null）之前。
    const killedBackgroundCommands = this.loop?.shutdownBackgroundTasks() ?? 0;
    if (killedBackgroundCommands > 0) {
      logger.info({ count: killedBackgroundCommands }, 'close: 收割存活后台命令任务');
    }
    // 处理 pending 暂停残留：关闭前确保状态机与检查点一致
    const sm = this._sessionManager;
    if (sm?.isPausePending()) {
      const pendingInfo = sm.pendingPauseInfo;
      logger.warn(
        { reason: pendingInfo?.reason, source: pendingInfo?.source },
        'close() 时存在未消费的暂停请求，已自动清理',
      );
      // 若状态机仍 running，同步翻 paused 使检查点内存态一致（无需触发挂起，仅修正一致性）
      if (sm.status === 'running') {
        sm.pause('close 清理残留暂停', 'system');
      }
      sm.cancelPendingPause();
    }

    // 清理 SessionManager（须先于 nullifyAllComponents，destroy 需访问其内部状态）
    if (this._sessionManager) {
      this._sessionManager.destroy();
    }
    // ArchiveCoordinator 无定时器，仅释放引用
    this.internals.archiveCoordinator = null;
    // 清理 RolePackManager 切换防抖锁计时器，防止关闭后回调触发
    if (this._rolePackManager) {
      this._rolePackManager.close();
    }

    // 顺序敏感：先等后台归档完成再移除监听器，否则 await 期间归档 reject 的 emit 变 no-op、事件丢失
    if (this.history) {
      try {
        // 与后台任务共用同一个 close 截止时间，避免两个 5s 等待叠成 10s
        await this.history.awaitPendingArchives(Math.max(0, deadline - Date.now()));
      } catch (err) {
        logger.warn({ err: toError(err) }, 'close: awaitPendingArchives 失败');
      }
    }
    this.removeAllListeners();

    if (this.projectManager) {
      try {
        await this.projectManager.shutdown();
      } catch (err) {
        logger.warn({ err: toError(err) }, 'close: projectManager.shutdown 失败');
      }
    }
    this._initialized = false;
    this.nullifyAllComponents();
    // 清理次要状态字段，防止 re-init 后残留上一会话状态
    this._lastInteractionAt = null;
    this.pendingConfigReload.clear();
    this.pendingArchiveMode = null;
  }

  /**
   * 统一 null 化所有组件字段（新增 Manager 时在此追加一行）；带副作用的清理仍由 close() 显式调用，顺序敏感不可合并
   */
  private nullifyAllComponents(): void {
    this.#backgroundProvider = null;
    this.history = null;
    this.loop = null;
    this.toolExec = null;
    // 去抖键必须清空：组件重装配会造一个新的空 ToolExecutor，键若残留会让重放被跳过
    // （判定「已应用」→ 不注册 → 包内工具在重装配后静默消失）。
    // 批准记录本身不清（外部真源，宿主重装配后仍应生效）。
    this.rolePackToolsAppliedKey = null;
    this.skillManager = null;
    this._rolePackManager = null;
    this.memoryInspector = null;
    this.workProjection = null;
    this.residentRules = null;
    this.projectRules = null;
    this.textPolisher = null;
    this._sessionManager = null;
    this.projectManager = null;
    this.pctx = null;
    // 纯内部组件聚合整体置 null（新增内部组件只需在字段声明与 createPostInitComponents 登记）
    this.internals = {
      sessionArchiver: null,
      sessionNamer: null,
      roundSummaryGenerator: null,
      contextPreparer: null,
      backgroundTasks: null,
      chatLockManager: null,
      archiveCoordinator: null,
      seedOrchestrator: null,
      gcService: null,
    };
  }

  // ─── 只读访问器 ───────────────────────────────────────

  get initialized(): boolean {
    return this._initialized;
  }

  get context(): AgentContext | null {
    return this.pctx;
  }

  /**
   * 获取 AgentLoop 实例（宿主集成面，用于 restoreHistory 等底层操作；getMessages/getMessageCount 无法替代）
   */
  get agentLoop(): AgentLoop | null {
    return this.loop;
  }

  /**
   * 获取当前消息列表（只读副本，不可绕过编排链路直接修改）
   */
  getMessages(): readonly Message[] {
    return this.loop?.getMessages() ?? [];
  }

  /** 获取当前消息数量 */
  getMessageCount(): number {
    return this.loop?.getMessages().length ?? 0;
  }

  /**
   * 获取 MessageHistory 实例（宿主集成面，用于日期/会话判断等底层操作；
   * currentDateValue/currentSessionValue 等只读属性无替代接口）
   */
  get agentHistory(): MessageHistory | null {
    return this.history;
  }

  /**
   * 注入情感基调到 system prompt：委托 AgentLoop.injectAffect()，在角色前缀与 bootstrap 记忆间插入情感描述；
   * 与角色切换独立（切换角色不清除情感注入），传空串清除。
   */
  injectAffect(affectString: string): void {
    if (!this.loop) throw configError('AgentLoop', 'AgentLoop 未初始化，无法注入 affect', []);
    this.loop.injectAffect(affectString);
  }

  get provider(): LlmProvider {
    return this.#provider;
  }

  get isBusy(): boolean {
    return this.internals.chatLockManager?.isBusy ?? false;
  }

  get lastInteractionAt(): Date | null {
    return this._lastInteractionAt;
  }

  // 删后注记（2026-10-18 · 5.0.0，批次 GOVERNANCE-SRC-1 方案②「整链退役」，用户拍板）：
  // 曾有公开 getter `governance`（MemoryGovernance 门面：deduplicate / detectConflicts /
  // sourceHealth / suggest）。退役理由 = **结构性恒空**，非「暂时没人用」：四个方法里三个
  // 逐 `GOVERNANCE_SOURCES` 取样，而该常量自「设定记忆归角色包」后固定为空数组 ⇒
  // deduplicate 恒 0 条 / detectConflicts 恒 skippedReason / suggest(undefined) 恒 []；
  // 仅 sourceHealth 走 getAllSources() 有效，而其信息已由 `memory.stats().bySource` 覆盖。
  // 治理模型现为写时取代（roundSummaryGenerator 的 supersedeSimilar + supersededBy）。
  // 连带拆除：MemoryAdvisor / DedupManager / GOVERNANCE_SOURCES / llmJudgeHelper /
  // recallDefaults / dedupCompleted 事件 + 宿主 suggestions 通道。勿加回。

  // ─── 运行时指标 ────────────────────────────────

  // 删后注记（2026-10-16 · 5.0.0，按 SSOT/不带伤裁决提前于 DEPRECATE-1 周期删除）：曾有公开
  // getBackgroundTaskStats()——转发 utils 后台任务统计快照（pending/completed/failed），
  // 宿主零消费；连带 utils 层 getBackgroundTaskStats 函数、BackgroundTaskStats 接口与
  // stats 的 completed/failed 只写字段一并拆除（pending 仍服务后台任务等待/收口）。
  // 勿加回；后台健康度观测需求出现时经事件流或专用诊断面重建。

  /**
   * 获取 Agent 运行时指标快照（可观测性）：聚合 AgentLoop 指标与 Agent 层治理指标；
   * 未初始化返回全零默认值（不抛异常），纯只读同步零副作用，适合宿主定期轮询监控面板。
   */
  getMetrics(): AgentMetrics {
    // 未初始化时返回全零指标，避免调用方判空
    if (!this.loop) {
      return {
        llm: {
          callCount: 0,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          actualInputTokens: 0,
          actualOutputTokens: 0,
          emptyResponseCount: 0,
          truncationRecoveryCount: 0,
          pairingGuardFires: 0,
        },
        tools: {
          callCount: 0,
          failureCount: 0,
          unparsedToolIntentCount: 0,
          ledgerStubEchoCount: 0,
          readDedupBlockCount: 0,
          // B4 口径：执行层闸门归 blocked（不再与 failureCount 双计），见字段 JSDoc
          toolBlockedCount: 0,
          toolBlockedWithFailureCount: 0,
        },
        context: { truncationCount: 0, messageCount: 0, estimatedTokens: 0 },
        plan: { taskTableWriteCount: 0, taskTableUpdateCount: 0, planItemBoundaryCount: 0 },
        tasks: {
          totalCount: 0,
          successCount: 0,
          failureCount: 0,
          successRate: 0,
          avgDurationMs: 0,
        },
      };
    }

    const loopMetrics = this.loop.getMetrics();
    return {
      ...loopMetrics,
    };
  }

  // ─── Manager 暴露（调用方直接操作 Manager）──
  // 设计策略：访问器（getter）返回 Manager | null 供链式调用和优雅降级（如 `if (!agent.memory) return []`）；
  // 门面方法经 assertInitialized 抛明确错误；宿主用访问器需自行判空，或用门面方法获得自动错误处理。

  /** 角色包管理器（角色+技能+规则的唯一真理源，system prompt 的唯一注入源） */
  get rolePack(): RolePackManager | null {
    return this._rolePackManager;
  }

  /** 工具执行器（返回 null 表示 Agent 未初始化） */
  get tools(): ToolExecutor | null {
    return this.toolExec;
  }

  /** 技能管理器（返回 null 表示未初始化或技能系统未加载） */
  get skills(): SkillManager | null {
    return this.skillManager;
  }

  /** 角色包管理器（返回 null 表示未初始化或角色包系统未加载） */
  get rolePacks(): RolePackManager | null {
    return this._rolePackManager;
  }

  /** 记忆查看器（快照 + 搜索 + 统计；宿主常用 `const mem = agent.memory; if (!mem) return []`） */
  get memory(): MemoryInspector | null {
    return this.memoryInspector;
  }

  /** 安全守卫（写入确认回调注册：`onWriteConfirmation` 返回 true 放行、false 拒绝；未初始化/projectPath 未设为 null） */
  get security(): SecurityGuard | null {
    return this.pctx?.security ?? null;
  }

  /** 作品投影管理器（用户主动登记的 JSON 极简索引；`registerWork`/`listWorks`/`loadAndGetContextBlock`/`isFileMalformed`） */
  get works(): WorkProjectionManager | null {
    return this.workProjection;
  }

  /**
   * 本轮项目规则求值快照（只读；`null` = 尚未求值——未初始化 / 还没跑过 turn / 工作区未受信任）
   *
   * 宿主只用于展示（失效徽标 / 清单面板），**不得**据此改写清单或本地复算「哪条生效」——
   * 判据唯一实现在 `ResidentRulesManager.refresh()`。
   */
  get residentSegmentReport(): ResidentSegmentReport | null {
    return this.residentRules?.report ?? null;
  }

  /** 会话管理器（会话恢复/切换/分叉功能） */
  get sessionManager(): SessionManager | null {
    return this._sessionManager;
  }

  /** 文本润色管理器（polish 方法） */
  get polish(): TextPolishManager | null {
    return this.textPolisher;
  }
}

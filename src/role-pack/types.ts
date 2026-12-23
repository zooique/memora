/**
 * 角色包（Role Pack）类型定义——以"角色"为单位，把身份/技能/规则组织成可装载的整体。
 *
 * 三层结构：L1 内容层（persona/rule/skill）、L2 策略层（枚举开关，角色只"选择"不"定义"）、
 * L3 代码层（资源 + 脚本，已落地：装载时扫描发现、按需调用，见 `skill/skillLayer3.ts`）。
 * 装配层经"角色包清单"抽象，只认清单不认来源。
 */

// 策略维度名称与可选值定型后不得随意修改——它是未来角色包文件格式的字段契约

import type { ResourceSubdir, ScriptRuntime } from '@/utils/scanner.js';
import type {
  ASK_TRIGGERS,
  ERROR_HANDLINGS,
  MULTI_STEP_REASONINGS,
  PROVIDER_ROUTINGS,
  SUMMARY_MODES,
  TOOL_MODES,
  TOOL_READONLY_MODES,
  USER_FOLLOWUPS,
  ToolGroup,
} from './strategyKeys.js';
import type { RolePackValidationIssue } from './validator.js';

// ── 回答前（Prepare）：认知策略 ──

// 无自动注入召回键（ContextAssembly/MemoryRecallMode/SummaryRecall 等）——记忆纯工具化召回，
// prepare 无自动注入消费端（见 memory-tool-recall-design）。
// 无 understandingConfirm 开放键——confirm 并入 askOn['confirm']/ask_user 通道，
// echo 由 Turn 起始策略指令覆盖。

// ── 回答中（Act）：行动策略 ──

/** 工具调用模式：allow=允许 / block=只回答不执行（标准键 act.toolMode；值域 SSOT = strategyKeys.TOOL_MODES） */
export type ToolMode = (typeof TOOL_MODES)[number];

/** 工具操作范围：readonly=仅允许只读操作 / full=完整权限（值域 SSOT = strategyKeys.TOOL_READONLY_MODES） */
export type ToolReadonly = (typeof TOOL_READONLY_MODES)[number];

/** Provider 路由策略：auto=按任务类型换模型 / fixed=固定模型（值域 SSOT = strategyKeys.PROVIDER_ROUTINGS） */
export type ProviderRouting = (typeof PROVIDER_ROUTINGS)[number];

/** 多步推理模式：auto=自动深度思考 / manual=快速回答（值域 SSOT = strategyKeys.MULTI_STEP_REASONINGS） */
export type MultiStepReasoning = (typeof MULTI_STEP_REASONINGS)[number];

// ── 回答后（Reflect）：沉淀策略 ──

/** 自审查开关（布尔数字语义）：0=关闭 / 任意正整数 >0 = 自审查一次（单次终审，>1 归一为 1） */
export type SelfReviewRounds = number;

/** 摘要生成开关（on=生成摘要 / off=不生成；值域 SSOT = strategyKeys.SUMMARY_MODES） */
export type Summary = (typeof SUMMARY_MODES)[number];

/** 用户追问策略：ask=主动引导对话 / silent=只等输入（值域 SSOT = strategyKeys.USER_FOLLOWUPS） */
export type UserFollowup = (typeof USER_FOLLOWUPS)[number];

// ── 跨阶段：全局策略 ──

/** 错误处理策略：retry=重试 / degrade=降级 / stop=终止（值域 SSOT = strategyKeys.ERROR_HANDLINGS） */
export type ErrorHandling = (typeof ERROR_HANDLINGS)[number];

/** 主动提问触发场景（SSOT 推导自 strategyKeys.ASK_TRIGGERS，增删触发词只改一处） */
export type AskOnTrigger = (typeof ASK_TRIGGERS)[number];

// ── 策略集合接口 ──

/**
 * 回答前（Prepare）认知策略集合
 * 所有字段可选，未配置的维度使用全局默认值；角色只"选择"不"定义"。
 */
export interface PrepareStrategy {
  /** 角色包提炼视角（默认 undefined=通用浓缩；供 round-summary 生成判断「值得记什么」，内核已消费） */
  readonly summaryFocus?: string;
}

/** 回答中（Act）行动策略集合 */
export interface ActStrategy {
  /** 工具调用模式（默认 allow；标准键 act.toolMode） */
  readonly toolMode?: ToolMode;
  /** 工具操作范围（默认 full；内核已消费） */
  readonly toolReadonly?: ToolReadonly;
  /** 单轮工具调用步数上限（默认 20） */
  readonly toolStepLimit?: number;
  /** 生成温度 0.0~2.0（默认 0.7） */
  readonly temperature?: number;
  /** 单轮回答长度上限 token 数（默认 0 = 不干预：听服务端 / per-LLM 配置；正数才设上限） */
  readonly outputLimit?: number;
  /** Provider 路由策略（默认 auto；内核已消费） */
  readonly providerRouting?: ProviderRouting;
  /** 多步推理模式（默认 auto；内核已消费） */
  readonly multiStepReasoning?: MultiStepReasoning;
  /**
   * 同一步可并行的子会话额度（默认 4；内核已消费）。
   *
   * `0` = 关闭派发（装配期不注入派发端口，`delegate_task` 结构性不可见）。
   * 额度只约束「同一批 tool_call 内最多几个子会话同时执行」，**不会让模型自动并行**
   * ——是否并行仍由模型在一次回复里自行决定。
   */
  readonly subagentConcurrency?: number;
  /**
   * 整组关闭（**暴露期摘除**，模型根本看不见）：值 ∈ `TOOL_GROUPS` 三组闭集。
   *
   * 缺省不设 = 全开（ADR-045「默认未定义 = 全开，只有明确禁止才关闭」）。
   * 与 `toolReadonly` 分工不重叠：后者是**执行期**闸（看得见但调用时拒绝，白烧 step），
   * 本键与 `disableTools` 是**暴露期**摘除——纯只读包的正确写法是 `disableGroups: ['act']`。
   * 合并取并集（各层禁的都禁），不走浅合并——见 `strategyResolver.DISABLE_SET_FIELDS`。
   */
  readonly disableGroups?: readonly ToolGroup[];
  /**
   * 单个工具关闭（**暴露期摘除**，同上）：工具名，缺省不设 = 不摘除。
   *
   * 双形态（JSON 数组 / 逗号分隔字符串）由 `normalizeDisableTools` 归一。
   * **拼错的工具名 validator 判不了**（纯函数无 IO，拿不到工具注册表）——须在装配期
   * 对照注册表报错：静默忽略 = 用户以为关了、实际开着（fail-open）。
   */
  readonly disableTools?: readonly string[];
}

/** 回答后（Reflect）沉淀策略集合 */
export interface ReflectStrategy {
  /** 自审查开关（布尔数字，默认 0=关闭）：0=不自审查；正整数 >0 一律在解析层归一为 1=自审查一次（大于 1 算 1）。仅本 turn 执行过工具步后做一次终审 */
  readonly selfReview?: SelfReviewRounds;
  /** 摘要生成开关（默认 on；标准键 reflect.summary） */
  readonly summary?: Summary;
  /** 用户追问策略（默认 silent） */
  readonly userFollowup?: UserFollowup;
}

/** 跨阶段全局策略集合 */
export interface GlobalStrategy {
  /** 角色包上下文上限（0=不设额外上限，跟随 provider 窗口；与 provider 窗口取小值后成为有效窗口） */
  readonly contextLimit?: number;
  /** 每轮工具步数上限（配置缺省 0；运行期 0 兜底 loop.maxIterations，其缺省 DEFAULT_MAX_ITERATIONS=50；内核已消费） */
  readonly stepBudget?: number;
  /** 异常时的处理策略（默认 retry） */
  readonly errorHandling?: ErrorHandling;
  /** 主动提问触发场景（默认 ['ambiguity', 'decision', 'missing_info']） */
  readonly askOn?: AskOnTrigger | readonly AskOnTrigger[];
  /** 主动提问次数上限：按一次用户输入（turn 粒度）计，防单次输入被打断过多次（默认 10） */
  readonly askLimit?: number;
  /** 联网搜索次数上限：按一次用户输入（turn 粒度）计，web_search 硬护栏拦截超限调用（默认 6） */
  readonly webSearchLimit?: number;
}

/**
 * L2 行为策略全集
 * 角色包经此集合声明行为偏好，未配置维度用全局默认值；所有维度为预定义可选值，角色只做"选择"。
 * 诚实化声明：本集合当前 **20 键全部被内核消费**（无预留键）；键集真源 =
 * `strategyKeys.ts` 的 `STRATEGY_KEY_RULES`——validator 校验与宿主 UI 键面（`describeStrategyKeys`
 * 派生、经 `keyface` 下发给 webview）由它派生；**resolver 解析不派生自该表**（逐字段手写，
 * 读取的是同文件的枚举/区间常量）。
 * 此处不再复写键名清单——新增键必须同批落地消费链，否则回退为"预留键非承诺"纪律。
 * 边界纪律：无 understandingConfirm 开放键（并入 askOn['confirm']/ask_user，见文件头注）；无 costBudget 键（内核无定价能力、宿主无执行者，无消费者的策略键不保留，遵循"预留键非承诺"纪律）。
 */
export interface BehaviorStrategy {
  /** 回答前认知策略 */
  readonly prepare?: PrepareStrategy;
  /** 回答中行动策略 */
  readonly act?: ActStrategy;
  /** 回答后沉淀策略 */
  readonly reflect?: ReflectStrategy;
  /** 跨阶段全局策略 */
  readonly global?: GlobalStrategy;
}

// ════════════════════════════════════════════════════════════
// L1 内容层：角色包内容类型
// ════════════════════════════════════════════════════════════

/**
 * L2 运行时策略（loop 运行态，单一策略对象）
 * 由 BehaviorStrategy 经 resolveL2Strategy 解析 + 默认值兜底后，一次性注入 AgentLoop；
 * 只含"角色包可影响"的行为维度，内核内部常数不在此列。
 */
export interface L2RuntimeStrategy {
  /** 工具调用是否被阻止（toolMode==='block' 时为 true） */
  readonly toolCallsBlocked: boolean;
  /** 自审查开关（reflect.selfReview 的解析结果）：true=做一次终审。由 resolveL2Strategy 从布尔数字输入（0=关 / >0=开）映射 */
  readonly selfReviewEnabled: boolean;
  /** 单轮工具调用步数上限（act.toolStepLimit：0=无限制 / N=限制步数） */
  readonly toolStepLimit: number;
  /** 错误处理策略（global.errorHandling） */
  readonly errorHandling: ErrorHandling;
  /** Provider 路由策略（act.providerRouting） */
  readonly providerRouting: ProviderRouting;
  /** 角色包上下文上限（global.contextLimit：0=不设额外上限，有效窗口 = provider 窗口） */
  readonly contextLimit: number;
  /** 步数预算上限（global.stepBudget：0=未声明，走内核 maxIterations 兜底——非「不限」） */
  readonly stepBudget: number;
  /** 多步推理模式（act.multiStepReasoning） */
  readonly multiStepReasoning: MultiStepReasoning;
  /** 主动提问次数上限（global.askLimit：turn 粒度防打扰；ask_user 硬护栏拦截超限调用） */
  readonly askLimit: number;
  /** 联网搜索次数上限（global.webSearchLimit：turn 粒度；web_search 硬护栏拦截超限调用） */
  readonly webSearchLimit: number;
  /** 工具只读模式（act.toolReadonly） */
  readonly toolReadonly: ToolReadonly;
}

/** 能力声明：以中立能力命名空间（`web:search`/`code:execute`）声明，由各实现映射到自有工具（见 capabilityMap.ts 映射表） */
export interface RolePackCapability {
  /** 中立能力名（如 `web:search` / `code:execute` / `llm:summarize`；未登记的格式合法名不解锁任何工具） */
  readonly capability: string;
  /** 可选：能力说明（供 LLM 与校验器理解） */
  readonly description?: string;
}

/**
 * 组（宿主装配级）：组长角色包 + 组员名单。会议名单容器，非选择对象。
 * 组长身份唯一（一个角色包只能是一个组的组长，宿主校验）；组员可被多组引用（引用共享）；
 * 成员名单非空（组员被删光 → 该组失效，仅影响会议不影响日常）；组员仅作小组会议参与者，不用于日常。
 */
export interface RolePackTeam {
  /** 组长角色包名（组的定义者；会议默认汇总者 = activePack） */
  readonly leader: string;
  /** 组员角色包名列表（非空；会议参与者） */
  readonly members: readonly string[];
}

// ── 包内工具（§8：随包启停的角色包专属工具） ──

/** 包内工具参数 schema 的单个属性（JSON Schema 子集：类型 + 说明，够模型正确填参即可） */
export interface RolePackToolParameterProperty {
  /** 参数类型（string / number / boolean / array / object） */
  readonly type: string;
  /** 参数说明（必填：模型靠它决定怎么填） */
  readonly description: string;
}

/** 包内工具参数 schema（顶层必须是 object；`required` 每项必须在 `properties` 里） */
export interface RolePackToolParameters {
  /** 恒为 `object`（工具入参是命名参数对象） */
  readonly type: 'object';
  /** 参数表：名字 → 类型 + 说明 */
  readonly properties: Record<string, RolePackToolParameterProperty>;
  /** 必填参数名列表 */
  readonly required: readonly string[];
}

/** 包内工具的执行声明（本期只支持 `script`：包内脚本文件，复用 runSkillScript 执行面） */
export interface RolePackToolImpl {
  /** 执行形态（闭集：本期仅 script） */
  readonly type: 'script';
  /** 脚本路径（相对角色包根；装配期校验必须仍在包内） */
  readonly path: string;
}

/**
 * 包内工具声明（manifest.tools 的一项，**纯形状**）。
 *
 * 与 `RolePackTool` 的分工：本接口 = manifest 原文形态（validator 只校验它，纯函数无 IO）；
 * `RolePackTool` = 装配期补全后的形态（含 resolvedPath / scriptHash / 缺省值归一）。
 */
export interface RolePackToolDecl {
  /** 工具名（模型可见名；不得与内置 / 已注册工具同名） */
  readonly name: string;
  /** 工具说明（必填：模型据此决定何时调用） */
  readonly description: string;
  /** 所属组（缺省 `act`，fail-closed；三组闭集 SSOT = strategyKeys.TOOL_GROUPS） */
  readonly group?: ToolGroup;
  /** 只读声明（缺省 `false`，fail-closed；`toolReadonly: 'readonly'` 时据此放行） */
  readonly readonly?: boolean;
  /** 参数 schema */
  readonly parameters: RolePackToolParameters;
  /** 执行声明 */
  readonly impl: RolePackToolImpl;
}

/**
 * 包内工具（装配期解析结果）：形状同 `RolePackToolDecl`，但缺省值已归一、脚本已校验落盘。
 *
 * 缺省值归一在装配期完成（`group ?? 'act'` / `readonly ?? false`），下游（ToolExecutor /
 * Agent）不再重复判缺省——两处判缺省 = 两份 fail-closed 语义。
 */
export interface RolePackTool {
  /** 工具名（模型可见名） */
  readonly name: string;
  /** 工具说明 */
  readonly description: string;
  /** 所属组（已归一，非可选） */
  readonly group: ToolGroup;
  /** 只读声明（已归一，非可选） */
  readonly readonly: boolean;
  /** 参数 schema */
  readonly parameters: RolePackToolParameters;
  /** 执行声明（已解析：绝对路径 + 运行时 + 内容 hash） */
  readonly impl: {
    /** 执行形态（本期仅 script） */
    readonly type: 'script';
    /** manifest 声明的相对路径（原样保留，供报错定位） */
    readonly path: string;
    /** 解析后的脚本绝对路径（realpath 后仍须在包目录内） */
    readonly resolvedPath: string;
    /** 运行时（由扩展名推断，值域 SSOT = utils/scanner.ScriptRuntime） */
    readonly runtime: ScriptRuntime;
    /** 脚本内容 sha256（批准记录按此绑定：脚本一改即回到未批准） */
    readonly scriptHash: string;
  };
}

/**
 * 包内工具批准记录（宿主用户级配置注入，`setRolePackToolApprovals` 的入参）。
 *
 * 三键绑定：包名 + 工具名 + 脚本 hash。**只按包名记会 fail-open**——包更新新增的工具
 * 会被旧批准自动放行，故 hash 一变即回到未批准（§8.1 #10）。
 */
export interface RolePackToolApproval {
  /** 角色包名（`RolePackMeta.name`） */
  readonly packName: string;
  /** 工具名 */
  readonly toolName: string;
  /** 批准时的脚本内容 sha256（与装配期重算值不等即视为未批准） */
  readonly scriptHash: string;
}

/** 角色包元数据（manifest.json 解析结果），用于匹配、传播、版本管理 */
export interface RolePackMeta {
  /** 角色包名称（唯一标识） */
  readonly name: string;
  /** UI 展示名（与 name 分离：name 为内部唯一标识，displayName 为本地化展示名，缺省回退 name=displayName ?? name） */
  readonly displayName?: string;
  /** 角色包描述 */
  readonly description?: string;
  /** 版本号 */
  readonly version?: string;
  /** 可选：作者/来源 */
  readonly author?: string;
  /** 格式版本（缺省按 1.0.0 处理） */
  readonly formatVersion?: string;
  /** 拟人化场景声明（tool_assistant=工具型默认 / companion=拟人化陪伴） */
  readonly interactionType?: 'tool_assistant' | 'companion';
  /**
   * 角色包工种（工具面判据，缺省 `work` = 存量包行为零变化）：
   * - `work`      ：**不设正向组限制**（ADR-045 默认全开，注册了什么就能看见什么）；
   * - `assistant` ：只有 `orchestrate` 组（定案 S1「Router 不配技术工具」）。
   * 与 `interactionType`（拟人化）是两根正交轴，不得合并成一个枚举。
   */
  readonly kind?: 'work' | 'assistant';
  /** AI 身份标注（默认强制 true） */
  readonly aiIdentityDisclosure?: boolean;
  /** 未成年人保护（默认 required） */
  readonly minorProtection?: 'required';
  /** 接手衔接提示词：被宿主「带入对话」时预填的特色话术；角色包只描述自己，缺省由宿主回退通用话术 */
  readonly handoffPrompt?: string;
}

/**
 * 角色包（Role Pack）—— L1 内容层 + L2 策略层
 * 从角色包文件夹的 manifest.json（唯一权威控制文件）+ 独立内容文件（persona.md/rules.md/skills/*）装配而成。
 * 实现 ConfigResource 约束：name 从 meta 派生，content 从 personaContent 派生。
 */
export interface RolePack {
  /** 角色包名称（派生自 meta.name，满足 ConfigResource 约束） */
  readonly name: string;
  /** 内容正文（派生自 personaContent，满足 ConfigResource 约束） */
  readonly content: string;
  /** 来源文件路径（manifest.json 绝对路径，满足 ConfigResource 约束） */
  readonly filePath: string;
  /**
   * 资产包根（绝对路径）：复制 / 迁移的**唯一单元**，与 `SkillEntry.packageRoot` 同名字同语义。
   * 角色包 = 包目录（含 manifest.json）；本字段由内核在装配时给出，宿主不得再按入口路径反推。
   */
  readonly packageRoot?: string;

  /** 角色包元数据（manifest.json） */
  readonly meta: RolePackMeta;

  // ── L1 内容层（独立内容文件装载） ──

  /** 角色身份设定正文（来自 persona.md；persona 允许缺省，此时为空串） */
  readonly personaContent: string;
  /** 角色性格特征（traits），从 persona.md frontmatter 解析（traits.xxx = 0-1 数值），供宿主情感计算 */
  readonly traits?: Record<string, number>;
  /** 确定性规则列表（来自 rules.md，逐行解析）。安全规则，装载时全量注入，不可丢失 */
  readonly rules: readonly string[];
  /** 内嵌技能注册（manifest.skills 对象数组，各自引用包内技能文件 file 路径；能力声明已独立为顶层 capabilities） */
  readonly skills: readonly RolePackManifestSkill[];
  /**
   * 包内工具（manifest.tools 装配期解析结果）：随包启停——切走即注销，切回再注册。
   * 与 `skills`（内容面）正交：本字段是**工具面**声明（模型可见的 ToolDefinition + 执行脚本）。
   */
  readonly tools?: readonly RolePackTool[];
  /**
   * 能力声明（manifest.capabilities 顶层数组，独立于 skills——「能力面（权限）」与「内容面（技能正文）」分离）。
   * 🔴 三态（CAP-TRISTATE-1）：`undefined` = 未声明（**内置特权工具**放行全部；池内 MCP 工具仍须
   * 角色挂载，不受能力位放行）；`[]` = 显式空能力（仅常驻工具）；非空数组 = 白名单。
   * **不得**用 `?? []` 折叠（会把「显式空」误读成「全开」）。
   */
  readonly capabilities?: readonly RolePackCapability[];

  // ── L2 策略层 ──

  /** 行为策略声明（manifest.strategy）；未配置的维度使用全局默认值 */
  readonly strategy?: BehaviorStrategy;

  /** 装配结果缓存（由 parseManifestPack 预计算；角色包装载后不可变，缓存安全） */
  readonly _cachedAssembly?: RolePackAssembly;
}

// ════════════════════════════════════════════════════════════
// 运行时类型
// ════════════════════════════════════════════════════════════

/** 角色包装载结果：供装配层直接注入 system prompt；strategy 已合并默认值成为完整策略 */
export interface RolePackAssembly {
  /** 角色包元数据 */
  readonly meta: RolePackMeta;
  /** 来源文件路径（manifest.json 绝对路径，供宿主区分内置/用户来源） */
  readonly filePath: string;
  /**
   * 资产包根（绝对路径）= 包目录：复制 / 迁移的唯一单元，从 `RolePack.packageRoot` 直通。
   * 宿主拿到的是 Assembly（`rpm.get(name)`），故本字段必须随装配一起带出，不能只留在 RolePack。
   */
  readonly packageRoot?: string;
  /** 合并后的 persona prompt（含规则注入与主动提问指令） */
  readonly personaPrompt: string;
  /**
   * persona prompt 的**基础段**（persona 正文 + 规则，**不含**主动提问指令）。
   *
   * 为什么要单独带出：子会话（delegate_task）禁用了 ask_user，`userFollowup='ask'` 注入的
   * 「主动提问规则」对它只会有害（引导调用一个不可见工具）。子装配跳过该段需要一份
   * 「不带提问指令」的原文，而不是在 personaPrompt 上做字符串手术（正文里出现同名标题即误切）。
   * 与 personaPrompt 同源构建：追加提问指令前的那一份 promptParts，父子两段不会漂移。
   */
  readonly personaBasePrompt: string;
  /** 内嵌技能注册（manifest.skills，对象数组，支持多个） */
  readonly skills: readonly RolePackManifestSkill[];
  /**
   * 包内工具（随包启停），从 `RolePack.tools` 直通。
   * 宿主经 `rpm.get()` / `getActive()` 拿的是 Assembly，故本字段必须随装配带出——
   * 否则宿主批准命令拿不到「当前包有哪些工具」。
   */
  readonly tools?: readonly RolePackTool[];
  /**
   * 能力声明列表（manifest 顶层 capabilities）。
   * 🔴 三态（CAP-TRISTATE-1）原样透传：`undefined` = 未声明（**内置特权工具**放行全部；池内 MCP
   * 工具仍须角色挂载）；`[]` = 显式空能力（仅常驻工具）。
   * 消费方必须判 `undefined`，**不得**判 `length > 0`（后者把两者折叠成「全开」）。
   */
  readonly capabilities?: readonly RolePackCapability[];
  /** 完整行为策略（所有维度都有值，未声明维度用默认值，异于 RolePack.strategy） */
  readonly strategy: BehaviorStrategy;
  /** 角色性格特征（traits），从 persona.md frontmatter 解析（traits.xxx = 0-1 数值），供宿主情感计算 */
  readonly traits?: Record<string, number>;
  /** manifest 校验问题（健康徽章数据源）：装载时 validateManifest 全量 issues（含 warning）。
   *  可选；宿主 UI 据此叠加健康徽章 + 问题列表，镜像技能徽章模式。 */
  readonly validationIssues?: readonly RolePackValidationIssue[];
}

// manifest.json 内容注册（文件夹形态核心控制文件）

/** manifest.json 中注册的技能对象：以对象数组引用包内技能文件（相对包根路径），可选 name/description */
export interface RolePackManifestSkill {
  /** 技能文件路径（相对角色包文件夹根）；装载时由 parseManifestPack 预缓存正文（skillsWithContent），正文经渐进披露 L2（read_skill）直取缓存，磁盘 IO 已消除 */
  readonly file?: string;
  /** 技能名（可选，缺省取文件名去扩展名） */
  readonly name?: string;
  /** 技能说明（可选，供 LLM 与校验器理解） */
  readonly description?: string;
  /** L3 层数据（资源 + 脚本）：由 scanPackSkills 装载时自动发现；L3 不进 system prompt，按需调用 */
  readonly layer3?: {
    readonly resources: ReadonlyArray<{
      readonly path: string;
      readonly size: number;
      /** 资源来源子目录（resources/references，兼容主流 references/ 辅助文档目录），read_resource 据此选择读取基目录；取值 SSOT 在 `utils/scanner` */
      readonly subdir?: ResourceSubdir;
    }>;
    readonly scripts: ReadonlyArray<{
      readonly path: string;
      /** 运行时（值域 SSOT = utils/scanner.ScriptRuntime，由 SCRIPT_RUNTIME_MAP 扩展名映射推断） */
      readonly runtime: ScriptRuntime;
      readonly size: number;
    }>;
  };
  /** 技能正文缓存（load 时预装载，readSkillContent 直取；null=未缓存，undefined=未装载懒加载） */
  readonly content?: string | null;
}

/**
 * 策略键名 SSOT：集中定义角色包策略键名，rolePackManager 与 validator 改一处即可（validator 依赖它校验未知键）。
 *
 * 区间纪律：所有"开放给角色包填写的数值键"都必须有上下限（防呆防滥用），由内核统一控制——
 * 下限防负值/零值语义错误，上限防资源失控（token/步数/轮数）或业务荒谬值。
 * 区间常量在此集中定义（SSOT），validator（校验报错）与 resolver（解析）共用同一来源；
 * 多数数值键越界由 resolver 回退默认，subagentConcurrency 是例外——显式声明越界即报错。
 */

/**
 * 单策略键规则：枚举（enum）或断言（check）。角色包对策略维度只"选择"不"定义，
 * 故枚举外取值是 error（机器可判读）而非忽略。
 */
export type KeyRule =
  | { readonly kind: 'enum'; readonly values: readonly unknown[] }
  | {
      readonly kind: 'check';
      readonly check: (value: unknown) => boolean;
      /** 数值区间元数据（仅 check 且为数值键时存在）：供 validator 报错信息展示区间，与 check 同源派生不双写 */
      readonly range?: { readonly min: number; readonly max: number };
    };

// ════════════════════════════════════════════════════════════
// 数值键上下限常量（SSOT 单一来源：validator + resolver + 文档共用）
// 上界选值原则：宽松防呆而非限制能力——覆盖真实使用上限即可，杜绝无条件填写导致的资源失控
//
// stepBudget 三层设计：
//   DEFAULT_MAX_ITERATIONS=50 → 内核兜底（resolveStepBudget 缺省回退 + loop 的 stepBudget=0 回落）
//   MIN_STEP_BUDGET=10 / MAX_STEP_BUDGET=500 → 角色包声明合法区间（validator 拦截越界）
//   角色包配 stepBudget → loop.runIterationLoop 动态计算 effectiveMax，配多少给多少
// ════════════════════════════════════════════════════════════

/**
 * 内核兜底迭代上限（SSOT 单一来源）。
 *
 * 定义位置：role-pack 策略边界层——resolveStepBudget 缺省回退与 loop 的 0 回落都引用这里，
 * 是迭代上限的唯一常量来源（**没有第二个由构造选项传入的兜底轮**）。
 * agent→role-pack 单向依赖，方向正确。
 *
 * 业界参考：LangGraph=25, Claude Code=25-50, CrewAI=25。
 * 迭代 = 一次 LLM call + N 并行工具。50 足以覆盖复杂多步任务。
 */
export const DEFAULT_MAX_ITERATIONS = 50;

/** 单轮回答长度上限（token）：65536 覆盖当前所有模型 max_tokens 能力上限 */
export const MAX_OUTPUT_LIMIT = 65536;
/** 单轮工具调用步数上限：100 步足够复杂任务单轮调用 */
export const MAX_TOOL_STEP_LIMIT = 100;
/**
 * 子会话并发额度的**声明上界**：16。
 *
 * 它只是「一笔 tool_call 批量派发打爆 provider 配额」的**保险丝**，不是性能建模，
 * 也不是资源上限（不探测 CPU / 内存）：唯一真实瓶颈是 model provider 的配额，属 provider 层，
 * 不在此处解决。缺省值不在此常量，见 DEFAULT_BEHAVIOR_STRATEGY.act.subagentConcurrency
 * （缺省值唯一真源）。显式声明越界 = 报错，不静默按缺省值运行。
 */
export const MAX_SUBAGENT_CONCURRENCY = 16;

/**
 * 子会话并发额度的键规则（校验 + 区间的单一来源）
 *
 * 导出同一对象供 `resolveSubagentConcurrency` 复用：validator 与本解析器不再各写一份
 * 「整数 + 区间」判断，避免两处校验随上界调整而漂移。
 */
export const SUBAGENT_CONCURRENCY_RULE = intRange(0, MAX_SUBAGENT_CONCURRENCY);
/**
 * selfReview 的**输入校验上界**，非运行时上限（勿据常量名推导运行时行为）。
 * 布尔数字语义下任意正整数都在解析层归一为 1=终审一次，故本值仅作 schema / validator 的防御上界，
 * 不代表「可自审查 10 轮」。
 */
export const MAX_SELF_REVIEW_ROUNDS = 10;
/** 主动提问次数上限：按一次用户输入（turn 粒度）计，10 次防打扰失控 */
export const MAX_ASK_LIMIT = 10;
/**
 * 联网搜索次数上限的**角色包声明上界**：20。
 * 上界选值依据（2026-10-14 联网检索）：同类 agent 搜索预算普遍 15~30 次/任务
 * （mcp-web-hound 默认 15 搜索 + 30 抓取；通用实践为「显式预算 + 程序化拒绝」），
 * 20 覆盖真实研究型任务上限、防资源失控（搜索 API 计费）。
 * 缺省值 6 不在本常量——见 DEFAULT_BEHAVIOR_STRATEGY.global.webSearchLimit（缺省值唯一真源）。
 */
export const MAX_WEB_SEARCH_LIMIT = 20;
/**
 * 角色包上下文上限的**声明上界**：2_000_000，与 provider 窗口上界对齐（`src/config/loader.ts`
 * 的 `MAX_CONTEXT_WINDOW`）—— 使角色包在任何 provider 窗口下都能表达「收紧」意图。
 * 因有效窗口**取小值**，本上界永不放大窗口（2M provider 下声明 2M 等价于不设上限）。
 * 语义 = 角色包自设的上下文规模上限，与 provider 窗口取小值后成为有效窗口（非独立资源池、非终止条件）。
 */
export const MAX_CONTEXT_LIMIT = 2_000_000;
/**
 * 上下文上限的**正数声明下限**：120_000。
 * ⚠️ **真源 = `src/agent/constants.ts` 的 `DEFAULT_MAX_CONTEXT_TOKENS`**，本键是其**镜像**（改真源须同步本值；
 * 依赖方向为 `agent → role-pack` 单向，本层不可 import agent，故按本仓既有做法「重复 + 注释对冲」）。
 * 语义与 `MIN_STEP_BUDGET` 同构：`0` = 不设额外上限（走 provider 窗口）；
 * 非 0 声明必须落在 [本值, MAX_CONTEXT_LIMIT]——低于内核默认窗口的「收紧」无实际意义。
 */
export const MIN_CONTEXT_LIMIT = 120_000;
/** 步数预算声明下限：角色包 stepBudget 声明区间下限（0=未声明走兜底，正数声明不得低于此），低于此视为越界回退默认值 */
export const MIN_STEP_BUDGET = 10;
/**
 * 步数预算声明上限：角色包声明区间为 {0} ∪ [MIN_STEP_BUDGET, MAX_STEP_BUDGET]（0=未声明 → 兜底，无「不限步数」路径）。
 * 角色作者想让这个角色跑得久就配大值，想保守就配小值。
 * 角色包不声明 stepBudget 时，resolveStepBudget 回退 DEFAULT_MAX_ITERATIONS。
 * loop 运行时只读 strategy.stepBudget 一个来源——声明多少给多少，内核只兜底默认。
 */
export const MAX_STEP_BUDGET = 500;
/** 提炼视角（summaryFocus）字符串长度上限（字符）：防止巨型字符串注入 prompt */
export const MAX_SUMMARY_FOCUS_LENGTH = 500;

/**
 * 整数区间断言工厂：生成「整数且 ∈ [min, max]」的 check 规则。
 * 同时返回 range 元数据，validator 据此拼出可读的越界错误消息——区间单点定义，无第二处副本。
 */
function intRange(min: number, max: number): KeyRule & { readonly kind: 'check' } {
  return {
    kind: 'check',
    check: (value) =>
      typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max,
    range: { min, max },
  };
}

/** 温度断言：0.0~2.0（act.temperature）。类型谓词，供装配端复用同一 SSOT 边界做窄化 */
export function isTemperature(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 2;
}

/** 提炼视角长度断言：非空字符串且 ≤ MAX_SUMMARY_FOCUS_LENGTH 字符（防巨型注入） */
export function isSummaryFocus(value: unknown): boolean {
  return (
    typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_SUMMARY_FOCUS_LENGTH
  );
}

/** askOn 触发枚举（SSOT 单一来源：类型推导与运行时校验共用，types.ts 的 AskOnTrigger 由本数组推导） */
export const ASK_TRIGGERS = ['ambiguity', 'decision', 'missing_info', 'confirm'] as const;

/** askOn 触发枚举运行时集合（由 ASK_TRIGGERS 派生，O(1) 判定） */
const ASK_TRIGGER_SET: ReadonlySet<string> = new Set(ASK_TRIGGERS);

/** askOn 断言：单枚举或元素∈四枚举的数组（可组合）；数组长度 ≤ 枚举数（**只限条数，不折叠重复项**——
 * 重复触发项属等价冗余，不影响消费语义） */
export function isAskOn(value: unknown): boolean {
  if (typeof value === 'string') return ASK_TRIGGER_SET.has(value);
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    // 数量上限：可组合触发项最多 4 条（只限条数，不去重），防数组无限膨胀
    value.length <= ASK_TRIGGERS.length &&
    value.every((v) => typeof v === 'string' && ASK_TRIGGER_SET.has(v))
  );
}

// ════════════════════════════════════════════════════════════
// 策略枚举值常量（SSOT 单一来源：types.ts 类型推导 + validator 校验 + resolver 归位共用）
// 与 ASK_TRIGGERS 同构——枚举键值域单点定义，增删取值只改此处，类型/校验/归位自动跟随，
// 杜绝「类型字面量 / KeyRule.values / normalizeEnum 白名单」三副本漂移。
// ════════════════════════════════════════════════════════════

/** 工具调用模式枚举值（SSOT：types.ts ToolMode 推导 + act.toolMode 校验/归位） */
export const TOOL_MODES = ['allow', 'block'] as const;
/** 工具操作范围枚举值（SSOT：types.ts ToolReadonly 推导 + act.toolReadonly 校验/归位） */
export const TOOL_READONLY_MODES = ['full', 'readonly'] as const;
/** Provider 路由策略枚举值（SSOT：types.ts ProviderRouting 推导 + act.providerRouting 校验/归位） */
export const PROVIDER_ROUTINGS = ['auto', 'fixed'] as const;
/** 多步推理模式枚举值（SSOT：types.ts MultiStepReasoning 推导 + act.multiStepReasoning 校验/归位） */
export const MULTI_STEP_REASONINGS = ['auto', 'manual'] as const;
/** 摘要生成开关枚举值（SSOT：types.ts Summary 推导 + reflect.summary 校验/归位） */
export const SUMMARY_MODES = ['on', 'off'] as const;
/** 用户追问策略枚举值（SSOT：types.ts UserFollowup 推导 + reflect.userFollowup 校验） */
export const USER_FOLLOWUPS = ['ask', 'silent'] as const;
/** 错误处理策略枚举值（SSOT：types.ts ErrorHandling 推导 + global.errorHandling 校验/归位） */
export const ERROR_HANDLINGS = ['retry', 'degrade', 'stop'] as const;
/**
 * 工具分组枚举值（SSOT 单一来源：`ToolDefinition.group` 类型推导 +
 * `act.disableGroups` 校验 + `describeStrategyKeys` 键面 options 三处共用）。
 *
 * 分组只回答「这个工种能不能用」；「谁注册、何时注销」是另一根轴（来源），两者不折叠。
 * 缺省 fail-closed 归 `act`——新工具漏标只会被纯只读包一起禁掉，不会漏进助手包。
 */
export const TOOL_GROUPS = ['readonly', 'act', 'orchestrate'] as const;
/** 工具分组类型（types.ts 与 agent 层 ToolDefinition.group 均由本数组推导，同 AskOnTrigger 范式） */
export type ToolGroup = (typeof TOOL_GROUPS)[number];
/** 工具分组运行时集合（由 TOOL_GROUPS 派生，O(1) 判定） */
const TOOL_GROUP_SET: ReadonlySet<string> = new Set(TOOL_GROUPS);
/** `disableTools` 单个工具名长度上限（字符）：防巨型字符串注入 prompt */
export const MAX_TOOL_NAME_LENGTH = 64;
/**
 * 合法工具名格式（字母/下划线开头，只含字母数字下划线）
 *
 * **判据唯一真源**：消费面有三处——`ToolExecutor.registerTool`（宿主/自定义工具注册门）、
 * `ToolExecutor.registerRolePackTools`（包内工具预检）、`validator`（manifest 声明校验）。
 * 曾各自内联同一条正则（三份副本），改名规则时必然漏改其一且**没有任何测试会红**；
 * 本层无任何依赖，两个方向都能 import，故按 `TOOL_GROUPS` 同款收敛到单点。
 */
export const TOOL_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
/** `disableTools` 条目数上限：覆盖全量内置 + 宿主工具仍有富余，超出即视为误填 */
export const MAX_DISABLE_TOOLS = 64;
/** `disableTools` 表单文本总长上限（字符）：略小于 `MAX_DISABLE_TOOLS` ×（名长 + 分隔符）= 64×65 = 4160
 * 的理论最大，留实现余量（不是「余量上界」——4096 本身即上界，且小于理论最大） */
export const MAX_DISABLE_TOOLS_TEXT_LENGTH = 4096;

/**
 * `disableGroups` 断言：非空字符串数组，元素 ∈ 三组闭集，条数 ≤ 组数（**只限条数，不折叠重复项**）。
 *
 * 写错组名必须**报错**而不是被忽略——静默忽略 = 用户以为关了、实际开着（fail-open）。
 */
export function isDisableGroups(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= TOOL_GROUPS.length &&
    value.every((v) => typeof v === 'string' && TOOL_GROUP_SET.has(v))
  );
}

/**
 * `disableTools` 归一：把双形态输入拆成工具名数组；**非法形态返回 `null`**（不静默折成空数组——
 * 空数组与「未声明」同义，折过去等于把错值洗成「全开」，正是 fail-open）。
 *
 * 双形态（同 `isAskOn` 的单值/数组双形态先例）：
 *   - **JSON 数组**：manifest 作者面（`["run_command"]`）；
 *   - **逗号分隔字符串**：宿主表单 `text` 控件面（`"run_command, write_file"`）——
 *     `disableTools` 是开放集（内置 + 宿主 + MCP + 自定义），内核静态键面枚举不出全集，
 *     画不出多选框，只能给文本输入；两入口一个真源，故校验层必须两者都接。
 *
 * 空白项被剔除（`["a", ""]` ≡ `["a"]`），剔完为空 ⇒ 返回 `[]`，由调用方按「至少一条」判错。
 */
export function normalizeDisableTools(value: unknown): string[] | null {
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  if (Array.isArray(value)) {
    if (!value.every((v) => typeof v === 'string')) return null;
    return value.map((v) => v.trim()).filter((s) => s.length > 0);
  }
  return null;
}

/** `disableTools` 断言：归一后非空、条数与单项长度均在上限内（上限防 prompt 注入膨胀） */
export function isDisableTools(value: unknown): boolean {
  const names = normalizeDisableTools(value);
  if (names === null) return false;
  return (
    names.length > 0 &&
    names.length <= MAX_DISABLE_TOOLS &&
    names.every((n) => n.length <= MAX_TOOL_NAME_LENGTH)
  );
}

/**
 * 单键键面（纯数据，可过协议）：宿主 UI 渲染策略编辑控件所需的全部元数据。
 * 无函数/闭包——KeyRule.check 是闭包不可序列化，键面对外只出结论不出函数（见 describeStrategyKeys）。
 */
export interface StrategyKeyFace {
  /** 所属策略阶段（prepare / act / reflect / global） */
  readonly stage: string;
  /** 键名（camelCase，与 STRATEGY_KEY_RULES 同名） */
  readonly key: string;
  /** UI 控件形态：enum=下拉 / number=数字框 / text=文本框 / multi=多选 */
  readonly kind: 'enum' | 'number' | 'text' | 'multi';
  /** 枚举可选值（kind=enum 时存在，派生自各枚举常量） */
  readonly values?: readonly string[];
  /** 多选可选值（kind=multi 时存在） */
  readonly options?: readonly string[];
  /**
   * 数值区间（kind=number 时存在；text 时为字符长度区间）。
   * 0 哨兵键已折算：0 与「未声明」同义的键（outputLimit/contextLimit/stepBudget 等）UI 下限为 0，
   * 非「正数声明下限」（后者是 validator 报错文案口径，不适合直接当输入框 min）。
   */
  readonly range?: { readonly min: number; readonly max: number };
}

/**
 * UI 键面唯一来源：把 STRATEGY_KEY_RULES 派生为纯数据键面清单（宿主零清单维护，加键自动跟随）。
 *
 * 派生规则（全部在本文件内收口，宿主不逐键特判）：
 *   - enum 规则 → kind='enum'，values 来自各枚举常量；
 *   - askOn → kind='multi'，可选值带出 ASK_TRIGGERS（其可选值藏在常量而非 rule 内）；
 *   - summaryFocus → kind='text'（字符串长度区间 1~MAX_SUMMARY_FOCUS_LENGTH，非数值键）；
 *   - disableGroups → kind='multi'（三组闭集，可选值带出 TOOL_GROUPS）；
 *   - disableTools → kind='text'（开放集枚举不出全集，只能文本输入，逗号分隔）；
 *   - 其余 check+range → kind='number'，并用 check 闭包在内核内探测 0 是否合法
 *     （闭包不出内核只出结论）：接受 0 的键（0 哨兵语义）UI 下限折算为 0。
 */
export function describeStrategyKeys(): StrategyKeyFace[] {
  const faces: StrategyKeyFace[] = [];
  for (const [stage, rules] of Object.entries(STRATEGY_KEY_RULES)) {
    for (const [key, rule] of Object.entries(rules)) {
      if (rule.kind === 'enum') {
        faces.push({ stage, key, kind: 'enum', values: rule.values as readonly string[] });
      } else if (key === 'askOn') {
        faces.push({ stage, key, kind: 'multi', options: ASK_TRIGGERS });
      } else if (key === 'summaryFocus') {
        faces.push({ stage, key, kind: 'text', range: rule.range });
      } else if (key === 'disableGroups') {
        // 三组闭集可枚举 → 多选框；可选值带出 TOOL_GROUPS（藏在常量而非 rule 内，同 askOn 范式）
        faces.push({ stage, key, kind: 'multi', options: TOOL_GROUPS });
      } else if (key === 'disableTools') {
        // 开放集（工具名由各注册方动态决定），内核静态键面枚举不出全集 ⇒ 画不出多选框，
        // 只能给文本输入（逗号分隔）。**不能落 number 兜底**——那会渲染成数字输入框（假 UI 面）。
        faces.push({ stage, key, kind: 'text', range: rule.range });
      } else if (rule.range) {
        // 0 哨兵折算：0 合法的键 UI 下限为 0（输入框可填 0 = 不干预），否则用正数声明下限
        const zeroAllowed = rule.check(0) === true;
        faces.push({
          stage,
          key,
          kind: 'number',
          range: { min: zeroAllowed ? 0 : rule.range.min, max: rule.range.max },
        });
      } else {
        // 已登记的未来路径（由不变式测试守卫，当前不可达）：
        // check 无 range 的数值键当前不存在——askOn/summaryFocus 有专属分支，
        // 其余 check 键全带 range。新增此类键时不变式测试会红，逼作者当场决策
        // （补 range，或加专属分支，或有意识地更新本测试放行）。
        // 保留此分支为将来合法路径的显式兜底（不删：删了则静默丢 UI 键面）。
        faces.push({ stage, key, kind: 'number' });
      }
    }
  }
  return faces;
}

/**
 * L2 策略键集：camelCase 统一命名。无标注 = 冻结（memora 真实消费）；
 * [草案] = 尚无消费，保留征集验证。只有被消费的键保留在校验器；未知键 validator 报 warning。
 * 数值键全部带上下限（intRange）：下限防语义错误，上限防资源失控（SSOT 区间常量见文件头）。
 */
export const STRATEGY_KEY_RULES: Readonly<Record<string, Readonly<Record<string, KeyRule>>>> = {
  prepare: {
    // 领域无关机制，内容由角色包提供（≤ MAX_SUMMARY_FOCUS_LENGTH 字符）
    summaryFocus: {
      kind: 'check',
      check: isSummaryFocus,
      range: { min: 1, max: MAX_SUMMARY_FOCUS_LENGTH },
    },
  },
  act: {
    toolMode: { kind: 'enum', values: TOOL_MODES },
    // 角色包可控温度（0.0~2.0）/输出长度（0 或 1~MAX_OUTPUT_LIMIT token）
    temperature: { kind: 'check', check: isTemperature, range: { min: 0, max: 2 } },
    // 输出上限：0 = 不干预（回服务端默认 / 听 per-LLM 配置）∪ [1, MAX_OUTPUT_LIMIT]。
    // 与 contextLimit / stepBudget 同构（0 承载"未声明"语义、正数走声明区间），故不用 intRange
    // 而自定义 check；range.min 是"正数声明下限"（schema 层 minimum=0 是 JSON-Schema 接受层）。
    // 消费点（agent.buildChatOptionsFromStrategy）已有 `> 0` 守卫，0 自然落空 ⇒ 写 0 ≡ 不写。
    outputLimit: {
      kind: 'check',
      check: (value) =>
        typeof value === 'number' &&
        Number.isInteger(value) &&
        (value === 0 || (value >= 1 && value <= MAX_OUTPUT_LIMIT)),
      range: { min: 1, max: MAX_OUTPUT_LIMIT },
    },
    // 工具步数上限（0~MAX_TOOL_STEP_LIMIT，0=无限制）
    toolStepLimit: intRange(0, MAX_TOOL_STEP_LIMIT),
    providerRouting: { kind: 'enum', values: PROVIDER_ROUTINGS },
    multiStepReasoning: { kind: 'enum', values: MULTI_STEP_REASONINGS },
    toolReadonly: { kind: 'enum', values: TOOL_READONLY_MODES },
    // 子会话并发额度（0~MAX_SUBAGENT_CONCURRENCY，0=关闭派发；缺省值唯一真源 =
    // DEFAULT_BEHAVIOR_STRATEGY.act.subagentConcurrency）。0 是合法哨兵，UI 下限自动折算为 0。
    // 校验/区间复用命名规则常量（resolver 也读它），不在此再写一份。
    subagentConcurrency: SUBAGENT_CONCURRENCY_RULE,
    // 工具面禁用表（暴露期摘除，与 toolReadonly 的执行期闸分工）：缺省不设 = 全开（ADR-045）。
    // 数组键**不进 PERMISSION_FIELD_LENIENCE**（那张秩表值域是标量 number|null，表达不了集合严度），
    // 也**不走 mergeActStrategy 的浅合并**（覆盖侧整体胜 = 放松）——两键合并取并集，见 DISABLE_SET_FIELDS。
    disableGroups: { kind: 'check', check: isDisableGroups },
    // 开放集（内置 + 宿主 + MCP + 自定义），range 是表单文本长度上界（validator 另判条数与单项长度）
    disableTools: {
      kind: 'check',
      check: isDisableTools,
      range: { min: 1, max: MAX_DISABLE_TOOLS_TEXT_LENGTH },
    },
  },
  reflect: {
    summary: { kind: 'enum', values: SUMMARY_MODES },
    // 自审查（布尔数字：0=关闭；正整数>0 归一为 1=自审查一次，大于 1 算 1；校验区间 0~MAX_SELF_REVIEW_ROUNDS）
    selfReview: intRange(0, MAX_SELF_REVIEW_ROUNDS),
    userFollowup: { kind: 'enum', values: USER_FOLLOWUPS },
  },
  global: {
    askOn: { kind: 'check', check: isAskOn },
    // 每轮主动提问次数（1~MAX_ASK_LIMIT）
    askLimit: intRange(1, MAX_ASK_LIMIT),
    // 每问答闭环联网搜索次数（1~MAX_WEB_SEARCH_LIMIT；0 哨兵不适用——搜索无「不限」语义，同 askLimit 正数区间）
    webSearchLimit: intRange(1, MAX_WEB_SEARCH_LIMIT),
    errorHandling: { kind: 'enum', values: ERROR_HANDLINGS },
    // 角色包上下文上限：0 = 不设额外上限（跟随 provider 窗口）∪ [MIN_CONTEXT_LIMIT, MAX_CONTEXT_LIMIT]。
    // 与 stepBudget 同构（0 承载"未声明"语义、正数走声明区间），故不用 intRange 而自定义 check；
    // range.min 是"正数声明下限"（schema 层 minimum=0 是 JSON-Schema 接受层，见守卫测试说明）。
    contextLimit: {
      kind: 'check',
      check: (value) =>
        typeof value === 'number' &&
        Number.isInteger(value) &&
        (value === 0 || (value >= MIN_CONTEXT_LIMIT && value <= MAX_CONTEXT_LIMIT)),
      range: { min: MIN_CONTEXT_LIMIT, max: MAX_CONTEXT_LIMIT },
    },
    // 每轮步数预算：0 或未声明 = 不声明（loop 侧回落 DEFAULT_MAX_ITERATIONS），或 ∈ [MIN_STEP_BUDGET, MAX_STEP_BUDGET]（角色包声明区间）
    // 注意：0 ≠「不限步数」——stepBudget 无不受限路径（防死循环设计），0 仅表示走内核兜底
    stepBudget: {
      kind: 'check',
      check: (value) =>
        typeof value === 'number' &&
        Number.isInteger(value) &&
        (value === 0 || (value >= MIN_STEP_BUDGET && value <= MAX_STEP_BUDGET)),
      range: { min: MIN_STEP_BUDGET, max: MAX_STEP_BUDGET },
    },
  },
};

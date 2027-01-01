/**
 * 种子 turn 契约类型 — turn（问答闭环，含回答前/中/后）的类型定义
 *
 * 种子哲学（turn = 最小单元，单一真理源）：一次触发 → 回答前 → 回答中 → 回答后。
 * 本文件定义这三阶段的输入/输出契约，以及 seed 模块所需的依赖接口。
 *
 * 设计纪律：
 *   - getParts() 以「快照 getter」形式提供当前组件引用——组件重装配（init / reloadConfig）
 *     会更换 loop/history/sessionManager，seed 每次运行经 getParts() 取最新引用，
 *     否则重装配后 seed 将残留陈旧组件引用（关键正确性约束）。
 *   - consumeExecutionStream 是「统一流收口协议」，物理实现仍在门面（Agent），
 *     本处仅声明类型，回答中阶段经依赖注入消费（方案的流收口协议归门面）。
 */

import type { AgentLoop } from '@/agent/loop.js';
import type { MessageHistory } from '@/agent/messageHistory.js';
import type { AgentChunk, ArchiveMode, UIMessages } from '@/agent/types.js';
import type { ContextPreparer } from '@/agent/contextPreparer.js';
import type { SessionManager } from '@/agent/managers/sessionManager.js';
import type { RoundSummaryGenerator } from '@/agent/managers/roundSummaryGenerator.js';
import type { SessionNamer } from '@/agent/managers/sessionNamer.js';
import type { RolePackManager } from '@/role-pack/rolePackManager.js';
import type { LlmProvider } from '@/llm/provider.js';
import type { ITracer } from '@/agent/tracer.js';
import type { BackgroundTaskScheduler } from '@/utils/backgroundTask.js';
import type { BehaviorStrategy } from '@/role-pack/types.js';

/**
 * 流消费结果（consumeExecutionStream 的返回约定）
 *
 * content = 累积的文本；aborted = 是否被中断（用户取消/超时）；paused = 是否在 step 边界
 * 软暂停挂起（回合未完成，摘要应推迟到续跑最终轮，保摘要 1:1）；failed = 是否执行出错
 * （错误 chunk 已 yield 给调用方）。
 *
 * aborted 与 failed **同属「本轮未正常完成」**：act() 按结果分流收场——aborted 走
 * appendInterrupted 落 `interrupted`，failed（且非 aborted）走 appendFailed 落 `error`；
 * 返回值里保留各自布尔位，供调用方决定后续动作（如是否触发续跑）。见 orchestrator.act 的 SSOT 收口注释。
 */
export interface StreamConsumeResult {
  content: string;
  aborted: boolean;
  paused: boolean;
  failed: boolean;
}

/**
 * 种子三阶段运行所需的组件快照（getParts 的返回值）
 *
 * 各 field 对应门面当前持有的组件实例；null 表示尚未创建（如 sessionNamer 在
 * createPostInitComponents 才创建）。seed 只读不持有，全部由门面提供。
 */
export interface SeedParts {
  loop: AgentLoop;
  history: MessageHistory;
  sessionManager: SessionManager | null;
  rolePackManager: RolePackManager | null;
  contextPreparer: ContextPreparer;
  sessionNamer: SessionNamer | null;
  roundSummaryGenerator: RoundSummaryGenerator | null;
}

/**
 * 种子模块的依赖注入接口（门面稳定能力的窄面）
 *
 * 与 ContextPreparerDeps / AgentHooks 同构：只传稳定能力，不传可变私有状态。
 * getParts() 惰性取当前组件（见文件头设计纪律）；applyRolePackToolExposure 与
 * consumeExecutionStream 是门面私有能力，经回调注入 seed（物理实现仍在门面）。
 */
export interface SeedDeps {
  /** 取当前组件快照（rebuild 后仍为最新引用） */
  getParts(): SeedParts;
  /**
   * 后台任务槽位调度器（实例级）：摘要生成（round-summary）/ 会话命名（session-title）
   * 经此 fire-and-forget 启动。**归属 Agent 实例**（SSOT：一个 Agent = 一个项目），
   * 与 builtinToolHandlers 的命中 touch 共用同一实例 → close() 单点等待。必填。
   */
  backgroundTasks: BackgroundTaskScheduler;
  /** 可观测性 Tracer（缺省 Noop，reflect 阶段 span 用） */
  tracer: ITracer | null;
  /** 归档模式取当前值（reflect 阶段 span 标注用；getter 而非快照：setArchiveMode 改值后仍为真） */
  archiveMode(): ArchiveMode;
  /** 界面文案（中断标记 / 用户中断提示，缺省用内置默认） */
  messages?: UIMessages;
  /** 门面能力：应用当前角色包的工具暴露面（回答前换角色后工具集切换） */
  applyRolePackToolExposure(): void;
  /**
   * 门面能力：按本轮表层装配视角刷新 loop 前缀（会议机制）。
   * roundRole=null（日常态）→ 回落 activePack 前缀；roundRole 为任务项角色 → 该角色 persona/rules/skills。
   * 键（strategy/ChatOptions）恒为 activePack，不随视角变。缺省 no-op（纯工厂单测）。
   */
  refreshRolePackPrefixForRound?(roundRole: string | null): void;
  /**
   * 门面能力：刷新项目规则上下文（异步读盘，随后由同步刷新链消费本轮求值快照）。
   *
   * 为什么单独一个异步入口：`refreshRolePackPrefixForRound` 是**同步 void**（前缀重建链全程同步），
   * 磁盘 IO 不能塞进同步函数；两个 turn 入口（`prepare.run` / `runResume`）必须在调用同步刷新
   * **之前** await 本函数，否则本轮用的是上一轮缓存（规则晚一轮生效）。
   * 读盘异常**不得中断** turn：门面内部 catch 并降级（清单读失败 ⇒ 空段 + 日志；条目失效 ⇒ 剔该条 + 段首汇总；
   * **不缓存、不沿用上次内容**）。
   * 缺省 no-op（纯工厂单测）。
   */
  refreshResidentRulesContext?(turnInput?: string): Promise<void>;
  /** 门面能力：统一流收口协议（消费 loop 执行流 → AgentChunk；物理实现在 Agent）。
   *  signal 透传：consumeExecutionStream 据此区分「宿主/插话真取消」（signal.aborted）
   *  与「provider/网络内部中断」（signal 未 abort 却抛 AbortError）——避免连接中断谎报为用户取消 */
  consumeExecutionStream(
    source: AsyncGenerator<AgentChunk, void, unknown>,
    signal?: AbortSignal,
  ): AsyncGenerator<AgentChunk, StreamConsumeResult, unknown>;
  /**
   * 宿主配置的后台 Provider（运行时可变，故取函数式）；供后台通道（轮次摘要 / 会话归档 /
   * 文本润色）的解析使用，判据真源在 `llm/backgroundProvider.ts` 的 `resolveBackgroundProvider`。
   * 为 null 表示宿主未配置后台通道 → 解析结果回退前台 Provider，不影响主回答。
   */
  getBackgroundProvider(): LlmProvider | null;
  /**
   * 宿主装配级策略覆盖（可选）：表达宿主产品能力边界，只影响 override 声明过的键。
   * **非权限类字段由覆盖值胜出；`toolReadonly` / `toolMode` 只能收紧**（`readonly` 严于 `full`、
   * `block` 严于 `allow`），判据唯一真源 = `role-pack/strategyResolver.ts` 的 `PERMISSION_FIELD_LENIENCE`。
   *（v0.13 后无内置示例键；机制保留供宿主能力边界使用）
   */
  strategyOverride?: Partial<BehaviorStrategy>;
  /**
   * 门面事件发射回调（可选，默认 no-op）。种子编排器在摘要生成完成后触发 roundSummaryGenerated，
   * 让宿主感知后台任务收口、解锁 UI 生命周期（删除/分叉按钮解禁）。
   * 接口设计同 assembler 的 AgentHooks.emit——门面层桥接 TypedEventEmitter。
   */
  emit?: (event: string, payload: unknown) => void;
}

/**
 * 回答前（Prepare）运行结果
 *
 * input = 原始输入；aborted = 回答前阶段已中断（调用方应 yield aborted chunk 并返回，不进回答中）；
 * roundId 不在此结果中——round 归属以 loop 的 currentRoundId 为单一真理源。
 *
 * 注：不设 recalledMemories 之类恒空占位字段（占位符的存在本身即在宣称一件不存在的事）。
 * 记忆检索唯一入口 = LLM 经 `search_memories` 工具主动触发（见 memory-tool-recall-design §3/§4）。
 */
export interface SeedPrepareResult {
  input: string;
  aborted: boolean;
}

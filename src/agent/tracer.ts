/**
 * Agent 可观测性接口 — 零依赖轻量 Span/Trace 抽象。
 * 宿主注入 ITracer 实现（如 OpenTelemetry）；默认 NoopTracer 静默丢弃所有 span，零运行时开销。
 * 约束：只留 span 名契约（宿主按名过滤建监控面板）；Span 收集 fire-and-forget 不阻塞主流程；未注入时自动降级不抛异常。
 */

import type { ContextBudget, ContextOccupancy } from '@/agent/budget.js';

// ─── 类型定义 ───────────────────────────────────────────

/** Span 属性值类型 */
type SpanAttributeValue = string | number | boolean;

// ─── ISpan 接口 ─────────────────────────────────────

/** 一次可观测操作的基本单元 */
export interface ISpan {
  /** 设置 Span 属性（键值对元数据） */
  setAttribute(key: string, value: SpanAttributeValue): void;
  /** 标记 Span 结束 */
  end(): void;
  /** 记录异常意图（不中断 span；是否落错误状态由实现决定——当前宿主实现为空操作） */
  recordException(error: Error): void;
}

// ─── ITracer 接口 ────────────────────────────────────

/** Tracer 接口 — 宿主注入的可观测性实现 */
export interface ITracer {
  /** 开始新 Span（name 如 'llm.call'、'tool.execute'；attributes 可选） */
  startSpan(name: string, attributes?: Record<string, SpanAttributeValue>): ISpan;
}

// ─── Noop 实现（默认，零开销）───────────────────────

/** 空 Span 实现（静默丢弃所有操作，无实际作用） */
class NoopSpan implements ISpan {
  setAttribute(_key: string, _value: SpanAttributeValue): void {
    /* noop */
  }
  end(): void {
    /* noop */
  }
  recordException(_error: Error): void {
    /* noop */
  }
}

/** 空 Tracer 实现（始终返回共享的 NoopSpan） */
class NoopTracer implements ITracer {
  startSpan(_name: string, _attributes?: Record<string, SpanAttributeValue>): ISpan {
    // 共享同一 NoopSpan 实例，避免分配开销
    return NOOP_SPAN;
  }
}

/** 共享 NoopSpan 单例（避免每次 startSpan 分配新对象） */
const NOOP_SPAN = new NoopSpan();

/** NoopTracer 单例（未注入 tracer 时使用） */
export const NOOP_TRACER: ITracer = new NoopTracer();

// ─── AgentLoop 预定义 Span 名称 ─────────────────────

/**
 * AgentLoop 关键节点 Span 名称常量——供宿主按名过滤建监控面板。
 * 各 span 名称/用途契约（span 名是宿主监控依赖，勿改）：
 *
 * 记忆检索耗时看 TOOL_EXEC span（search_memories 工具）；内核无召回类 span 发射点，
 * 勿凭旧契约重新加名。
 *
 * DIFFICULTY / REPORT 是**预留名**（规划能力尚未落地），内核同样零 emit 点——
 * 不得把注释写成正在进行的行为，否则宿主按名建监控面板会永远收不到数据。
 */
export const TRACE_SPANS = {
  /** LLM API 调用 */
  LLM_CALL: 'llm.call',
  /** 工具执行 */
  TOOL_EXEC: 'tool.execute',
  /** 最终响应生成 */
  RESPONSE: 'response.generate',
  /** 上下文摘要生成——消息超 maxContextTokens 触发截断时生成"遗忘补偿"摘要：优先复用已存 round-summary，仅无已存摘要才调 LLM；观察截断频率/耗时/失败率 */
  CONTEXT_SUMMARY: 'context.summary',
  /** 对话后归档 span——铺在回答后的 round-summary 生成路径（策略门控 off 时零产出）；观察归档耗时/失败率。角色/技能匹配不在此 span */
  POST_PROCESS: 'archive.postProcess',
  /** 难度分级——**预留名**：规划能力（回答前判定简单/复杂），内核当前**零 emit 点** */
  DIFFICULTY: 'round.difficulty',
  /** 汇报闭环——**预留名**：规划能力（复杂任务收敛后独立汇报），内核当前**零 emit 点** */
  REPORT: 'round.report',
} as const;

// ─── 运行时指标快照类型（可观测性增强）────────

/**
 * Agent 运行时指标快照——Agent.getMetrics() 聚合 AgentLoop+Agent 两层指标产出，供宿主做监控/健康度面板。
 * 只读快照（不修改状态）、同步返回（不触发 LLM/IO）、累计值（init 起累加，close() 后清零）。
 * 分 4 维度：LLM 调用、工具调用、上下文管理、任务级 SLO（无衰减/记忆召回维度：对应指标零写点）。
 */
export interface AgentMetrics {
  /** LLM 调用指标 */
  llm: {
    /** 调用总次数（含重试，每次 provider.chat 算一次） */
    callCount: number;
    /** 累计输入 token（estimateTokens 估算） */
    totalInputTokens: number;
    /** 累计输出 token（estimateTokens 估算） */
    totalOutputTokens: number;
    /** 实际 API 返回的输入 token 累计值（仅在 Provider 支持 usage 时填充，否则为 0） */
    actualInputTokens: number;
    /** 实际 API 返回的输出 token 累计值（仅在 Provider 支持 usage 时填充，否则为 0） */
    actualOutputTokens: number;
    /**
     * LLM 空响应兜底次数：provider 返回无文本且无工具调用（重试耗尽后）时用户看到兜底文案、
     * 任务零产出却被 success 盖章。宿主据此识别「瞬态抽风」（可期望重试救回）vs「模型拒绝」（重试也空）。
     * 判据是结果内容为空、非 HTTP 状态码；重试内部的瞬时空响应不计入（仅最终仍空落账）。
     */
    emptyResponseCount: number;
    /**
     * 截断救回次数：截断型空响应（finishReason='length'）换策略重试后成功产出的次数。
     * 与 `emptyResponseCount` 互补（最终仍空 = 救回失败归彼计）：救回成功的轮正文是真实
     * 模型产出（不影响成功收尾），但「曾发生截断」只在本计数留痕——真机验证换策略重试
     * 效力的唯一观测面。
     */
    truncationRecoveryCount: number;
    /**
     * tool_call 批次成形守卫（`auditToolCallPairing` 发送边界）实际拒发次数。
     * N>0 代表内核真拦下了坏批次（孤立 tool 消息 / 空函数名 / 重复 id / 名称超长）。
     * 与 `unparsedToolIntentCount` 互补：后者是「模型想干却没干成」（模型侧），
     * 本值是「内核拦下了会发出去的坏批次」（内核侧守门）。
     */
    pairingGuardFires: number;
  };
  /** 工具调用指标 */
  tools: {
    /** 工具调用总次数 */
    callCount: number;
    /**
     * 失败次数（主判据 = `ToolOutcome.status === 'failed'`，SCRIPT-2 B4 判据切换）。
     * 另有后台任务自然终局失败（timedOut / 退出码非 0）不经 ToolOutcome 直接落账。
     * **口径变更（Breaking）**：执行层闸门（宿主审批拒绝 / 只读拒绝 / 幂等跳过）归
     * `blocked`、不再计入本值 ⇒ 数字较双轨期下降且历史不可比；主动挡下看 `toolBlockedCount`。
     */
    failureCount: number;
    /**
     * 未解析工具意图数（文本骨架 <tool_call>/<function=> 但无常原生 toolCalls）。
     * 让「想干活却一步没干成」不被静默盖「完成」；宿主可据 N>0 不显示该轮成功收尾。
     */
    unparsedToolIntentCount: number;
    /**
     * read_file 覆盖度台账回显（分支② `formatLedgerStub` 拦截）命中次数。
     * 用于观测防重补缝是否过度拦截：0 代表防重没在替身层拦截
     * （可能是护住也可能是拦不住），N 增大代表替身频繁顶替「拿回整份视角」的合法重读（规避行为红旗）。
     * 健康判定需连同真机规避信号交叉看，本计数仅提供可观测的量化基线。
     */
    ledgerStubEchoCount: number;
    /** read_dedup 护栏硬拦命中（同主体重复获取且结果仍在上下文）次数。
     *  与 ledgerStubEchoCount 互补：本计数 = L2 精确判重（模型乒乓信号，撞墙升级文案的量化基线）。 */
    readDedupBlockCount: number;
    /**
     * 主动挡下总数（SCRIPT-2）：loop 护栏 + 旁路拒绝 + 台账替身 + 执行层闸门
     * （宿主审批拒绝 / 只读拒绝 / 幂等跳过）。B4 起本计数从 `failureCount` 剥离
     * 独立承载「主动挡下」语义 ⇒ `failureCount` 下降且历史不可比（CHANGELOG 登记）。
     */
    toolBlockedCount: number;
    /** 挡下中藏真失败的次数（`read_failed` 子集；独立于 failureCount） */
    toolBlockedWithFailureCount: number;
  };
  /** 上下文管理指标 */
  context: {
    /** 上下文截断次数（messages 超 maxContextTokens 触发截断） */
    truncationCount: number;
    /** 当前工作记忆消息数 */
    messageCount: number;
    /** 当前估算 token 数（estimateTokens） */
    estimatedTokens: number;
    /** 最近一次输入装配的上下文预算构成（可选：prepare 计算并透出，供宿主展示预算分配） */
    budget?: ContextBudget;
    /** 上下文占用快照（可选：prepare 期真实用量，供输入区指示器展示） */
    occupancy?: ContextOccupancy;
    /**
     * 固定开销（真源 = `AgentLoop.getFixedOverheadTokens()`）：`messages[0]` 的 system prompt
     * 全文 + 当前激活工具 schema（OpenAI Function Calling 下发形态）的估算 token。
     * 与 `occupancy.rolePackBaseTokens` 是**同一个量**（同一公式实时派生，不依赖跑过 prepare）：
     * 冷启动 / 重启后首屏即可显示真实占比；切包 / 工具定义刷新后下一次读取即更新，
     * 不存在「旧包底盘残留」窗口。未 prepare 时 occupancy 缺省，本字段仍可用。
     */
    rolePackBaseTokens?: number;
  };
  /** 任务级 SLO 度量（AgentLoop 层填充） */
  tasks: {
    /** 任务总执行次数（每次 processUserInput 算一次） */
    totalCount: number;
    /** 任务成功次数（正常完成，未被 abort/暂停） */
    successCount: number;
    /** 任务失败次数（被中止、超时、或迭代耗尽） */
    failureCount: number;
    /** 任务成功率（0-1，totalCount 为 0 时为 0） */
    successRate: number;
    /** 平均任务耗时（毫秒，0 表示尚无数据） */
    avgDurationMs: number;
  };
  /** 任务表触发观测量（实证任务表是否被 LLM 触发，驱动 plan_item_boundary/折叠） */
  plan: {
    /** 累计调用 task_table_write 次数（= 建表/重建次数，0 = 从未触发） */
    taskTableWriteCount: number;
    /** 累计调用 task_table_update 次数（= 任务项状态推进次数，0 = 建了表却从不推进） */
    taskTableUpdateCount: number;
    /** 累计产出 plan_item_boundary 次数（= 思考折叠分块边界数，同 0 即布局骨血空转） */
    planItemBoundaryCount: number;
  };
}

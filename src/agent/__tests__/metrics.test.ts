/**
 * 可观测性 — 运行时指标测试
 *
 * 覆盖 AgentLoop.getMetrics() 和 Agent.getMetrics() 的指标统计正确性：
 *   - LLM 调用指标（callCount、totalInputTokens、totalOutputTokens）
 *   - 工具调用指标（callCount、failureCount）
 *   （记忆召回命中率指标已随自动注入退役删除，见下）
 *   - 上下文管理指标（truncationCount、messageCount、estimatedTokens）
 *   - Agent.getMetrics() 聚合行为
 *   - 后台命令自然终局失败计数（METRICS-BGTASK-1 · B3：注册表 completion 点结算）
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { AgentLoop } from '@/agent/loop.js';
import { BackgroundTaskRegistry } from '@/agent/backgroundTasks.js';
import { blockedOutcome, type ToolOutcome } from '@/agent/managers/toolCallHelpers.js';
import type { AgentChunk } from '@/agent/types.js';
import type { LlmProvider, Message } from '@/llm/provider.js';
import type { AgentMetrics } from '@/agent/tracer.js';
import { estimateTokensText } from '@/agent/contextManager.js';
import type { ToolDefinition } from '@/agent/toolExecutor.js';

// ═══════════════════════════════════════════════════════════════
// Mock 工具
// ═══════════════════════════════════════════════════════════════

type ChunkItem = { content?: string; toolCalls?: Message['toolCalls']; finishReason?: string };

/**
 * 创建单轮模拟 LLM Provider，每次 chat() 返回同样的一组 chunks
 */
function mockProvider(chunks: ChunkItem[]): LlmProvider {
  return {
    name: 'mock',
    async *chat() {
      for (const chunk of chunks) {
        yield chunk;
      }
    },
  } as unknown as LlmProvider;
}

/**
 * 创建多轮模拟 LLM Provider，每轮 chat() 按顺序消费 turns 中的一个
 */
function mockMultiTurnProvider(turns: ChunkItem[][]): LlmProvider {
  let turnIndex = 0;
  return {
    name: 'mock',
    async *chat() {
      const chunks = turns[turnIndex] ?? [];
      turnIndex++;
      for (const chunk of chunks) {
        yield chunk;
      }
    },
  } as unknown as LlmProvider;
}

/**
 * 消费 AsyncGenerator 的所有 chunk
 */
async function consumeGenerator(gen: AsyncGenerator<AgentChunk>): Promise<AgentChunk[]> {
  const chunks: AgentChunk[] = [];
  for await (const chunk of gen) {
    chunks.push(chunk);
  }
  return chunks;
}

// ═══════════════════════════════════════════════════════════════
// 初始状态测试
// ═══════════════════════════════════════════════════════════════

describe('AgentLoop · getMetrics 初始状态', () => {
  it('新构造的 AgentLoop 指标应全为零', () => {
    const loop = new AgentLoop({
      provider: mockProvider([]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });

    const metrics = loop.getMetrics();

    expect(metrics.llm.callCount).toBe(0);
    expect(metrics.llm.totalInputTokens).toBe(0);
    expect(metrics.llm.totalOutputTokens).toBe(0);
    expect(metrics.llm.actualInputTokens).toBe(0);
    expect(metrics.llm.actualOutputTokens).toBe(0);
    expect(metrics.tools.callCount).toBe(0);
    expect(metrics.tools.failureCount).toBe(0);
    expect(metrics.context.truncationCount).toBe(0);
    // messageCount 为 1（仅 system prompt）
    expect(metrics.context.messageCount).toBe(1);
    // estimatedTokens > 0（system prompt 有内容）
    expect(metrics.context.estimatedTokens).toBeGreaterThan(0);
    // tasks 初始状态全零
    expect(metrics.tasks.totalCount).toBe(0);
    expect(metrics.tasks.successCount).toBe(0);
    expect(metrics.tasks.failureCount).toBe(0);
    expect(metrics.tasks.successRate).toBe(0);
    expect(metrics.tasks.avgDurationMs).toBe(0);
  });

  it('getMetrics 返回的对象应是快照（不可变副本）', () => {
    const loop = new AgentLoop({
      provider: mockProvider([{ content: '回复' }]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });

    // 消费一轮对话触发指标累加
    return consumeGenerator(loop.processUserInput('测试')).then(() => {
      const metrics1 = loop.getMetrics();
      const metrics2 = loop.getMetrics();
      // 两次调用返回的值应相同（纯只读快照）
      expect(metrics1.llm.callCount).toBe(metrics2.llm.callCount);
      expect(metrics1.tools.callCount).toBe(metrics2.tools.callCount);
    });
  });
});

// ═══════════════════════════════════════════════════════════════
// LLM 调用指标测试
// ═══════════════════════════════════════════════════════════════

describe('AgentLoop · LLM 调用指标', () => {
  it('单轮对话后 callCount 应为 1，token 数应大于 0', async () => {
    const loop = new AgentLoop({
      provider: mockProvider([{ content: '你好，我是助手' }]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });

    await consumeGenerator(loop.processUserInput('你好'));

    const metrics = loop.getMetrics();
    expect(metrics.llm.callCount).toBe(1);
    // 输入 token = system prompt + user 消息的估算
    expect(metrics.llm.totalInputTokens).toBeGreaterThan(0);
    // 输出 token = assistant 回复的估算
    expect(metrics.llm.totalOutputTokens).toBeGreaterThan(0);
  });

  it('多轮对话后 callCount 应累加', async () => {
    const loop = new AgentLoop({
      provider: mockProvider([{ content: '回复' }]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });

    await consumeGenerator(loop.processUserInput('第一轮'));
    await consumeGenerator(loop.processUserInput('第二轮'));
    await consumeGenerator(loop.processUserInput('第三轮'));

    const metrics = loop.getMetrics();
    expect(metrics.llm.callCount).toBe(3);
  });

  it('工具调用循环中多次 LLM 调用都应计数', async () => {
    const toolExecutor = vi.fn().mockResolvedValue('工具结果');
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([
        // 第一轮：返回 toolCalls
        [
          {
            toolCalls: [
              { id: 'tc1', type: 'function', function: { name: 'test_tool', arguments: '{}' } },
            ],
          },
        ],
        // 第二轮：返回纯文本
        [{ content: '完成' }],
      ]),
      bootstrapMemories: [],
      toolExecutor,
    });

    await consumeGenerator(loop.processUserInput('调用工具'));

    const metrics = loop.getMetrics();
    // 两次 LLM 调用（第一次返回 toolCalls，第二次返回纯文本）
    expect(metrics.llm.callCount).toBe(2);
  });
});

// ═══════════════════════════════════════════════════════════════
// 工具调用指标测试
//
// 记忆召回指标维度（recall.totalCount/hitCount/hitRate）已随
// LoopMetrics/AgentMetrics 中的字段一并物理删除：自动召回退役后三者零写点、
// hitRate 恒 0（假指标）。记忆检索唯一入口 = search_memories 工具（TOOL_EXEC span）。
// ═══════════════════════════════════════════════════════════════

describe('AgentLoop · 工具调用指标', () => {
  it('成功执行工具后 callCount 应累加，failureCount 为 0', async () => {
    const toolExecutor = vi.fn().mockResolvedValue('工具结果');
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([
        [
          {
            toolCalls: [
              { id: 'tc1', type: 'function', function: { name: 'test_tool', arguments: '{}' } },
            ],
          },
        ],
        [{ content: '完成' }],
      ]),
      bootstrapMemories: [],
      toolExecutor,
    });

    await consumeGenerator(loop.processUserInput('调用工具'));

    const metrics = loop.getMetrics();
    expect(metrics.tools.callCount).toBe(1);
    expect(metrics.tools.failureCount).toBe(0);
  });

  it('工具执行失败时 failureCount 应累加', async () => {
    const toolExecutor = vi.fn().mockRejectedValue(new Error('工具执行失败'));
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([
        [
          {
            toolCalls: [
              { id: 'tc1', type: 'function', function: { name: 'test_tool', arguments: '{}' } },
            ],
          },
        ],
        [{ content: '工具失败了，我换个方式' }],
      ]),
      bootstrapMemories: [],
      toolExecutor,
    });

    await consumeGenerator(loop.processUserInput('调用工具'));

    const metrics = loop.getMetrics();
    expect(metrics.tools.callCount).toBe(1);
    expect(metrics.tools.failureCount).toBe(1);
  });

  it('多个工具调用都应计数', async () => {
    const toolExecutor = vi.fn().mockResolvedValue('结果');
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([
        [
          {
            toolCalls: [
              { id: 'tc1', type: 'function', function: { name: 'tool1', arguments: '{}' } },
              { id: 'tc2', type: 'function', function: { name: 'tool2', arguments: '{}' } },
              { id: 'tc3', type: 'function', function: { name: 'tool3', arguments: '{}' } },
            ],
          },
        ],
        [{ content: '完成' }],
      ]),
      bootstrapMemories: [],
      toolExecutor,
    });

    await consumeGenerator(loop.processUserInput('调用多个工具'));

    const metrics = loop.getMetrics();
    expect(metrics.tools.callCount).toBe(3);
    expect(metrics.tools.failureCount).toBe(0);
  });

  it('B4 口径：执行层闸门 emit blocked → toolBlockedCount 累加且不计 failureCount', async () => {
    // 执行器同点 emit 结构化 blocked + 返回成功形文本：status 权威，文本只是渲染面。
    // 口径变更（Breaking）：拦截从「文本算失败」改归 blocked ⇒ failureCount 下降历史不可比。
    const toolExecutor = vi.fn(async (_n: string, _a: string, emit?: (o: ToolOutcome) => void) => {
      emit?.(blockedOutcome('permission_denied', '[ERR:TOOL:PERMISSION_DENIED] 宿主拒绝'));
      return '[ERR:TOOL:PERMISSION_DENIED] 宿主拒绝';
    });
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([
        [
          {
            toolCalls: [
              { id: 'tc1', type: 'function', function: { name: 'test_tool', arguments: '{}' } },
            ],
          },
        ],
        [{ content: '收到拦截' }],
      ]),
      bootstrapMemories: [],
      toolExecutor: toolExecutor as never,
    });

    const chunks = await consumeGenerator(loop.processUserInput('调用工具'));

    const metrics = loop.getMetrics();
    expect(metrics.tools.toolBlockedCount).toBe(1);
    expect(metrics.tools.failureCount).toBe(0); // 拦截 ≠ 失败（口径变更锁定）
    // chunk 侧同步呈现「已拦截」语义（UI 据此区别于失败）
    const toolResult = chunks.find((c) => c.type === 'tool_result') as
      { blocked?: boolean; ok: boolean } | undefined;
    expect(toolResult?.blocked).toBe(true);
    expect(toolResult?.ok).toBe(false);
  });

  it('B4 口径：remember_intel 缺 note = 旁路主动挡下 → toolBlockedCount 累加且不计 failureCount', async () => {
    // remember_intel 由 loop 拦截自执行（不经 ToolExecutor）：缺 note → blocked(invalid_intel_note)。
    // 重归类前它是「无失败前缀 = 成功」，B4 起如实归 blocked（方案 §六决策四补完）。
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([
        [
          {
            toolCalls: [
              {
                id: 'tc1',
                type: 'function',
                function: { name: 'remember_intel', arguments: '{"note":"  "}' },
              },
            ],
          },
        ],
        [{ content: '好的' }],
      ]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });

    await consumeGenerator(loop.processUserInput('记个笔记'));

    const metrics = loop.getMetrics();
    expect(metrics.tools.toolBlockedCount).toBe(1);
    expect(metrics.tools.failureCount).toBe(0); // 旁路拒绝不计失败（口径变更锁定）
  });
});

// ═══════════════════════════════════════════════════════════════
// 上下文管理指标测试
// ═══════════════════════════════════════════════════════════════

describe('AgentLoop · 上下文管理指标', () => {
  it('未触发截断时 truncationCount 为 0', async () => {
    const loop = new AgentLoop({
      provider: mockProvider([{ content: '回复' }]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
      maxContextTokens: 8000, // 足够大，不触发截断
    });

    await consumeGenerator(loop.processUserInput('你好'));

    const metrics = loop.getMetrics();
    expect(metrics.context.truncationCount).toBe(0);
    // system + user + assistant = 3
    expect(metrics.context.messageCount).toBe(3);
    expect(metrics.context.estimatedTokens).toBeGreaterThan(0);
  });

  it('触发截断时 truncationCount 应累加', async () => {
    // 设置极小的 maxContextTokens 强制触发截断
    // 注意：truncateMessages 要求 messages.length > 3 且 estimated > maxContextTokens
    // system prompt 本身约 17 tokens，需要用户输入足够长才能超 50 tokens
    const longInput =
      '这是一段非常长的用户输入内容用于确保总 token 数超过 maxContextTokens 阈值从而触发上下文截断逻辑';
    const loop = new AgentLoop({
      provider: mockProvider([{ content: '回复' }]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
      maxContextTokens: 50, // 极小，必然触发截断
    });

    // 第一轮：messages = [system, user, assistant] = 3 条，不截断（length <= 3）
    await consumeGenerator(loop.processUserInput(longInput));
    // 第二轮：messages = [system, user1, assistant1, user2] = 4 条，token 超 50，触发截断
    await consumeGenerator(loop.processUserInput(longInput));

    const metrics = loop.getMetrics();
    expect(metrics.context.truncationCount).toBeGreaterThanOrEqual(1);
  });
});

// ═══════════════════════════════════════════════════════════════
// AgentLoop · 任务表观测量（实证任务表是否被 LLM 触发）
// ═══════════════════════════════════════════════════════════════

describe('AgentLoop · 任务表观测量', () => {
  it('调用 task_table_write 后 plan.taskTableWriteCount 累加', async () => {
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([
        [
          {
            toolCalls: [
              {
                id: 'tc1',
                type: 'function',
                function: {
                  name: 'task_table_write',
                  arguments:
                    '{"mode":"overwrite","items":[{"description":"任务项1"},{"description":"任务项2"}]}',
                },
              },
            ],
          },
        ],
        [{ content: '完成' }],
      ]),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('[OK] 任务表已更新'),
    });

    await consumeGenerator(loop.processUserInput('执行多步任务'));

    const metrics = loop.getMetrics();
    expect(metrics.plan.taskTableWriteCount).toBe(1);
    // 对偶断言：write 不计入 update（两个计数各自独立，否则「建表却不推进」判不出来）
    expect(metrics.plan.taskTableUpdateCount).toBe(0);
  });

  it('调用 task_table_update 后 plan.taskTableUpdateCount 累加（ME-7-METRIC-1）', async () => {
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([
        [
          {
            toolCalls: [
              {
                id: 'tc1',
                type: 'function',
                function: {
                  name: 'task_table_update',
                  arguments: '{"plan_item_id":"1","status":"done"}',
                },
              },
            ],
          },
        ],
        [{ content: '完成' }],
      ]),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('[OK] 任务项已更新'),
    });

    await consumeGenerator(loop.processUserInput('推进任务表'));

    const metrics = loop.getMetrics();
    expect(metrics.plan.taskTableUpdateCount).toBe(1);
    // 对偶断言：update 不计入 write（一次 update 不得让「建表次数」虚增）
    expect(metrics.plan.taskTableWriteCount).toBe(0);
  });

  it('产生 active 任务项边界后 plan.planItemBoundaryCount 累加', async () => {
    const loop = new AgentLoop({
      provider: mockProvider([{ content: '完成' }]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });
    // 模拟已有任务表 active step（真实场景由 assembler 装配 getActivePlanItemMeta）
    loop.getActivePlanItemMeta = () => ({ planItemId: 's1', title: '任务项1' });

    await consumeGenerator(loop.processUserInput('任务'));

    const metrics = loop.getMetrics();
    expect(metrics.plan.planItemBoundaryCount).toBe(1);
  });

  // ── 守卫：lastBoundaryPlanItemId 跨 turn 不重置的无害性实证——
  //    active 单向链式推进 + overwrite 产生全新 UUID，去噪缓存不可能误吞跨轮首边界；
  //    且「重置」方案有害（跨 turn 延续时会重复 emit 边界 → 两用例同时锁死该回归）。
  it('B6：跨 turn 延续同一 active step 不重复 emit 边界（去噪正确，非丢边界）', async () => {
    const loop = new AgentLoop({
      provider: mockProvider([{ content: '完成' }]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });
    // 模拟 plan 残留：同一 active step 跨两个 turn 延续（多轮任务，LLM 未推进）
    loop.getActivePlanItemMeta = () => ({ planItemId: 's1', title: '任务项1' });

    await consumeGenerator(loop.processUserInput('任务一'));
    expect(loop.getMetrics().plan.planItemBoundaryCount).toBe(1);
    // turn 2：active 未变（未推进）→ 不重复 emit；若在 turn 入口重置 lastBoundaryPlanItemId 会
    // 对同一 step 重复发边界（UI 重复分组）→ 此处断言为 1 即锁死该回归
    await consumeGenerator(loop.processUserInput('任务二'));
    expect(loop.getMetrics().plan.planItemBoundaryCount).toBe(1);
  });

  it('B6：overwrite 新 plan 后首边界正常 emit（新 UUID 不撞旧去噪缓存）', async () => {
    const loop = new AgentLoop({
      provider: mockProvider([{ content: '完成' }]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });
    // 模拟 active step 随计划重建变化（overwrite 后 step1 为全新 UUID）
    let current: { planItemId: string; title: string } | null = {
      planItemId: 'old-step',
      title: '旧计划',
    };
    loop.getActivePlanItemMeta = () => current;

    await consumeGenerator(loop.processUserInput('任务一'));
    expect(loop.getMetrics().plan.planItemBoundaryCount).toBe(1);
    // turn 2：新 plan 的 step1 是新 UUID → 必须 emit 首边界（去噪缓存不得误吞）
    current = { planItemId: 'new-step', title: '新计划' };
    await consumeGenerator(loop.processUserInput('任务二'));
    expect(loop.getMetrics().plan.planItemBoundaryCount).toBe(2);
  });

  it('needsPlanning 命中 → 首迭代注入命令式任务表引导', async () => {
    const loop = new AgentLoop({
      provider: mockProvider([{ content: '完成' }]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
      needsPlanningOverride: () => true,
    });

    await consumeGenerator(loop.processUserInput('重构这个模块'));

    expect(loop.getMessages().some((m) => m.content.includes('任务表强制提示'))).toBe(true);
  });

  it('needsPlanning 未命中 → 零打扰（不注入任务表引导）', async () => {
    const loop = new AgentLoop({
      provider: mockProvider([{ content: '完成' }]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
      needsPlanningOverride: () => false,
    });

    await consumeGenerator(loop.processUserInput('你好，简单回答即可'));

    expect(loop.getMessages().some((m) => m.content.includes('任务表强制提示'))).toBe(false);
  });

  it('已有在途任务表（hasInflightPlan 为真）→ 命中 needsPlanning 也不注入引导', async () => {
    const loop = new AgentLoop({
      provider: mockProvider([{ content: '完成' }]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
      needsPlanningOverride: () => true,
    });
    // 在途信号由装配注入（真实来源 = assembler 装配 SessionManager.hasInflightPlan；
    // 装配链端到端见 assembler.test「在途任务表判定」用例）
    loop.hasInflightPlan = () => true;

    // 已建表时 nudge 的「先拆解建表」是冗余/误导 → 不注入
    await consumeGenerator(loop.processUserInput('小组会议：继续讨论 A、B、C 的选型'));

    expect(loop.getMessages().some((m) => m.content.includes('任务表强制提示'))).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════
// AgentMetrics 类型结构验证
// ═══════════════════════════════════════════════════════════════

describe('AgentMetrics · 类型结构', () => {
  it('getMetrics 返回的对象应包含所有 5 个维度', () => {
    const loop = new AgentLoop({
      provider: mockProvider([]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });

    const metrics: AgentMetrics = loop.getMetrics();

    // 验证 4 个维度都存在
    expect(metrics).toHaveProperty('llm');
    expect(metrics).toHaveProperty('tools');
    expect(metrics).toHaveProperty('context');
    expect(metrics).toHaveProperty('tasks');

    // 验证 LLM 维度字段
    expect(metrics.llm).toHaveProperty('callCount');
    expect(metrics.llm).toHaveProperty('totalInputTokens');
    expect(metrics.llm).toHaveProperty('totalOutputTokens');
    expect(metrics.llm).toHaveProperty('actualInputTokens');
    expect(metrics.llm).toHaveProperty('actualOutputTokens');
    expect(metrics.llm).toHaveProperty('emptyResponseCount');
    expect(metrics.llm).toHaveProperty('truncationRecoveryCount');

    // 验证 tools 维度字段
    expect(metrics.tools).toHaveProperty('callCount');
    expect(metrics.tools).toHaveProperty('failureCount');

    // 验证 context 维度字段
    expect(metrics.context).toHaveProperty('truncationCount');
    expect(metrics.context).toHaveProperty('messageCount');
    expect(metrics.context).toHaveProperty('estimatedTokens');

    // 验证 tasks 维度字段
    expect(metrics.tasks).toHaveProperty('totalCount');
    expect(metrics.tasks).toHaveProperty('successCount');
    expect(metrics.tasks).toHaveProperty('failureCount');
    expect(metrics.tasks).toHaveProperty('successRate');
    expect(metrics.tasks).toHaveProperty('avgDurationMs');

    // 验证 plan 维度字段（任务表触发观测量）
    expect(metrics.plan).toHaveProperty('taskTableWriteCount');
    expect(metrics.plan).toHaveProperty('taskTableUpdateCount');
    expect(metrics.plan).toHaveProperty('planItemBoundaryCount');
  });

  it('recordBudget 后 getMetrics().context.budget 透出（④ 预算可视化）', () => {
    const loop = new AgentLoop({
      provider: mockProvider([]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });

    // 未记录时 budget 缺省
    expect(loop.getMetrics().context.budget).toBeUndefined();

    // prepare 期 recordBudget → 快照透出最近一轮预算构成
    loop.recordBudget({
      availableTokens: 97_000,
      anchorTokens: 200,
      remainingTokens: 96_800,
      dialogueBudgetTokens: 87_120,
    });
    const budget = loop.getMetrics().context.budget;
    expect(budget).toBeDefined();
    expect(budget!.dialogueBudgetTokens).toBe(87_120);
  });

  it('recordOccupancy 后 getMetrics().context.occupancy 透出（④ 预算可视化·真实占用）', () => {
    const loop = new AgentLoop({
      provider: mockProvider([]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });

    // 未记录时 occupancy 缺省
    expect(loop.getMetrics().context.occupancy).toBeUndefined();

    // prepare 期 recordOccupancy → 快照透出最近一轮真实占用
    loop.recordOccupancy({
      totalTokens: 120_000,
      rolePackBaseTokens: 3_000,
      dynamicSystemTokens: 0,
      dialogueTokens: 12_000,
      dialogueCount: 3,
      inputAnchorTokens: 800,
      outputReserveTokens: 18_000,
      freeTokens: 86_200,
    });
    const occ = loop.getMetrics().context.occupancy;
    expect(occ).toBeDefined();
    expect(occ!.totalTokens).toBe(120_000);
    expect(occ!.dialogueTokens).toBe(12_000);
  });

  it('对话占用实时刷新：user 输入后 dialogueCount 按问答闭环重算（+1），容量含新输入', () => {
    const loop = new AgentLoop({
      provider: mockProvider([]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });
    // 预置 3 个已落库 user 消息（模拟已有 3 个问答闭环）
    const msgs = loop as unknown as { messages: Array<{ role: string; content: string }> };
    msgs.messages.push(
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: 'a2' },
      { role: 'user', content: 'q3' },
    );
    // 模拟 prepare 期已记录快照（dialogueCount 占位 99，验证会被真实重算覆盖）
    loop.recordOccupancy({
      totalTokens: 120_000,
      rolePackBaseTokens: 3_000,
      dynamicSystemTokens: 0,
      dialogueTokens: 12_000,
      dialogueCount: 99,
      inputAnchorTokens: 0,
      outputReserveTokens: 18_000,
      freeTokens: 87_000,
    });
    // 用户输入第 4 条（一个问答闭环）→ 触发占用实时刷新
    (loop as unknown as { appendUserMessage: (c: string) => void }).appendUserMessage('新问题');
    const occ = loop.getMetrics().context.occupancy!;
    // 计数标准：user 消息数 = 4（占位 99 被真实重算覆盖）
    expect(occ.dialogueCount).toBe(4);
    // 容量诚实统计：dialogueTokens 重算为真实 messages 估算（含新用户输入，>0 且等于直接估算）
    const conv = (
      loop as unknown as { getConversationMessages: () => Array<{ role: string }> }
    ).getConversationMessages();
    expect(occ.dialogueTokens).toBe(loop.estimateTokens(conv as never));
    expect(occ.dialogueTokens).toBeGreaterThan(0);
    // rolePackBase 已随 messages[0] 同源重算（不再沿用快照占位 3_000）
    expect(occ.rolePackBaseTokens).toBe(loop.getFixedOverheadTokens());
    // 其余段不被重算（守 SSOT，沿用快照）
    expect(occ.inputAnchorTokens).toBe(0);
    expect(occ.outputReserveTokens).toBe(18_000);
  });

  it('对话占用实时刷新：assistant 落盘后容量补含回答（残缺/中止回复如实计入容量）', () => {
    const loop = new AgentLoop({
      provider: mockProvider([]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });
    const msgs = loop as unknown as { messages: Array<{ role: string; content: string }> };
    msgs.messages.push({ role: 'user', content: 'q1' });
    loop.recordOccupancy({
      totalTokens: 120_000,
      rolePackBaseTokens: 3_000,
      dynamicSystemTokens: 0,
      dialogueTokens: 5_000,
      dialogueCount: 99,
      inputAnchorTokens: 0,
      outputReserveTokens: 18_000,
      freeTokens: 94_000,
    });
    // user 输入第 2 条 → dialogueCount 重算为 2
    (loop as unknown as { appendUserMessage: (c: string) => void }).appendUserMessage('问题');
    expect(loop.getMetrics().context.occupancy!.dialogueCount).toBe(2);
    const beforeTokens = loop.getMetrics().context.occupancy!.dialogueTokens;
    // assistant 落盘（哪怕残缺/被中止也如实 append）→ 容量补含回答全文
    (loop as unknown as { appendAssistantText: (c: string) => void }).appendAssistantText(
      '这是回复',
    );
    const occ = loop.getMetrics().context.occupancy!;
    expect(occ.dialogueCount).toBe(2); // 条数仍以 user 计，assistant 不增条数
    expect(occ.dialogueTokens).toBeGreaterThan(beforeTokens); // 容量含 assistant 全文
  });

  it('固定开销单源（TOKEN-ESTIMATE-TOOLS-1）：rolePackBaseTokens = messages[0] 估算 + 激活工具 schema 估算，冷启动即得', () => {
    const toolDef: ToolDefinition = {
      name: 'demo_tool',
      description: '演示工具',
      parameters: { type: 'object', properties: {}, required: [] },
    };
    const loop = new AgentLoop({
      provider: mockProvider([]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });
    // 无工具定义：固定开销 = messages[0]（system prompt 全文）估算，未跑 prepare 也可得
    const sysTokensBefore = loop.estimateTokens([loop.getMessages()[0]!]);
    expect(sysTokensBefore).toBeGreaterThan(0);
    expect(loop.getFixedOverheadTokens()).toBe(sysTokensBefore);
    expect(loop.getMetrics().context.rolePackBaseTokens).toBe(sysTokensBefore);

    // 注入工具定义：加上的恰是实际下发形态（OpenAI FC type/function{name,description,parameters}）
    // 的序列化估算——同一 estimateTokensText（CJK 分轨 + 一次 ceil）
    loop.refreshToolDefinitions([toolDef]);
    const sysTokensAfter = loop.estimateTokens([loop.getMessages()[0]!]);
    const expectedToolTokens = estimateTokensText(
      JSON.stringify([
        {
          type: 'function',
          function: {
            name: toolDef.name,
            description: toolDef.description,
            parameters: toolDef.parameters as Record<string, unknown>,
          },
        },
      ]),
    );
    expect(expectedToolTokens).toBeGreaterThan(0);
    expect(loop.getFixedOverheadTokens()).toBe(sysTokensAfter + expectedToolTokens);
    expect(loop.getMetrics().context.rolePackBaseTokens).toBe(sysTokensAfter + expectedToolTokens);

    // 工具通道关闭（provider 不支持原生工具调用）：出站不传 tools，固定开销也不计工具 schema
    const noToolLoop = new AgentLoop({
      provider: { ...mockProvider([]), supportsToolCalling: false } as LlmProvider,
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
      toolDefinitions: [toolDef],
    });
    expect(noToolLoop.getFixedOverheadTokens()).toBe(
      noToolLoop.estimateTokens([noToolLoop.getMessages()[0]!]),
    );
  });

  it('切角色包 / 刷新工具定义重建 messages[0] 后，占用快照固定开销同步重算（不残留旧底盘）', () => {
    const loop = new AgentLoop({
      provider: mockProvider([]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
      systemPromptPrefix: '旧',
    });
    loop.recordOccupancy({
      totalTokens: 120_000,
      rolePackBaseTokens: 1, // 旧快照占位（模拟旧包底盘）
      dynamicSystemTokens: 0,
      dialogueTokens: 0,
      dialogueCount: 0,
      inputAnchorTokens: 0,
      outputReserveTokens: 18_000,
      freeTokens: 101_999,
    });
    expect(loop.getMetrics().context.occupancy!.rolePackBaseTokens).toBe(1);

    // 切包等价路径（Agent.switchRolePack → refreshRolePackPrefix）：messages[0] 重建即刷新快照
    loop.refreshRolePackPrefix('新角色包前缀'.repeat(30));
    const occ = loop.getMetrics().context.occupancy!;
    expect(occ.rolePackBaseTokens).toBe(loop.getFixedOverheadTokens());
    expect(occ.rolePackBaseTokens).not.toBe(1);
    expect(occ.rolePackBaseTokens).toBe(loop.getMetrics().context.rolePackBaseTokens);

    // refreshToolDefinitions 同样经 rebuildSystemMessage 重建 messages[0] → 快照同步
    loop.refreshToolDefinitions([
      {
        name: 'demo_tool',
        description: '演示工具',
        parameters: { type: 'object', properties: {}, required: [] },
      },
    ]);
    expect(loop.getMetrics().context.occupancy!.rolePackBaseTokens).toBe(
      loop.getFixedOverheadTokens(),
    );
  });
});

describe('AgentLoop · 空响应兜底计数', () => {
  it('provider 恒空 → 重试耗尽后兜底文案可见 + metrics.llm.emptyResponseCount 递增', async () => {
    const loop = new AgentLoop({
      provider: mockProvider([]), // 空 chunks = 200 但 0 token 的空响应
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });
    await consumeGenerator(loop.processUserInput('你好'));

    // 兜底命中计数（空响应最终落到 loop 英文兜底 = 用户看到零产出的可量化信号）
    expect(loop.getMetrics().llm.emptyResponseCount).toBe(1);
    // 兜底文案出现在 assistant 消息（未把模型拒绝/瞬态空误当合法产出）
    expect(
      loop
        .getMessages()
        .some((m) => m.role === 'assistant' && String(m.content).includes('empty response')),
    ).toBe(true);
  });
});

describe('AgentLoop · 配对守卫计数出闸（僵尸声明消缺）', () => {
  it('getMetrics().llm 必须带 pairingGuardFires —— 只自增不外露的计数等于没记', () => {
    const loop = new AgentLoop({
      provider: mockProvider([]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });
    // 职责分工：**计数会不会递增**由 `llmCaller.test.ts` 守住（守卫真拒发 → +1）；
    // 此处只守**出闸**——内核拦下坏批次是守门行为，宿主 / tracer 看不见即为「僵尸声明」
    // （派生字段零消费者）：花了成本拦，却无人能观测到拦过。
    // 变异验证：删掉出闸行 → tsc(TS2741) 与本用例**双重变红**。
    // **已知未覆盖**：写成硬编码常量（`pairingGuardFires: 0`）时本用例绿——类型仍合规，
    // 而「计数会不会递增」另有 llmCaller.test.ts 守住。补源码扫描守卫可覆盖该形态，
    // 但会锚定代码书写格式（格式微调即误红），性价比低，故登记缺口而非加固。
    expect(loop.getMetrics().llm.pairingGuardFires).toBe(0);
  });

  it('getMetrics().llm 必须带 truncationRecoveryCount —— 截断救回计数不出闸则 T2 真机效力不可验', () => {
    const loop = new AgentLoop({
      provider: mockProvider([]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });
    // 职责分工同上：递增行为由 llmCaller.test.ts「截断救回计数」用例守住，此处只守出闸。
    // 变异验证：删掉出闸行 → tsc(TS2741) 与本用例双重变红。
    expect(loop.getMetrics().llm.truncationRecoveryCount).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════
// 后台命令自然终局失败计数（METRICS-BGTASK-1 · SCRIPT-2 批次 B3）
//
// 后台任务自然终态不经工具结果通道（无 toolCallId / 不产 tool_result），
// B4 判据切换碰不到它——失败可见性只能由注册表 completion 点显式结算：
// timedOut 或退出码非 0 → tools.failureCount +1（与 run_command 同步路径同式）。
// ═══════════════════════════════════════════════════════════════

describe('AgentLoop · 后台命令自然终局失败计数（METRICS-BGTASK-1）', () => {
  // 跨平台命令纪律（双平台实证，同 toolExecutor.test.ts）：`()` 在 POSIX sh 是元字符必须加引号，
  // 而 cmd 会把 `node -e` 的双引号当字面量传给 node（收到字符串而非代码 → 静默 exit 0）⇒ 含 `()`
  // 的表达式只能按平台分叉；不含 `()` 的 `process.exitCode=3` 两侧通吃，优先选。
  /** 零退出命令（打印 node 版本，无元字符） */
  const OK_CMD = 'node -v';
  /** 非零退出命令：无 `()` 无引号，cmd / sh 两侧通吃 */
  const FAIL_CMD = 'node -e process.exitCode=3';
  /** 长驻命令（配合 1s 超时限触发 timedOut）：`setTimeout` 的 `()` 避不开，按平台分叉 */
  const SLEEP_CMD =
    process.platform === 'win32'
      ? 'node -e setTimeout(function(){},20000)'
      : 'node -e "setTimeout(()=>{},20000)"';

  /** 本 describe 建过的注册表（afterEach 统一收割，防孤儿进程 + exit 钩子堆积） */
  const registries: BackgroundTaskRegistry[] = [];

  afterEach(() => {
    // shutdown = 收割 running 任务 + 注销 exit 钩子（注册表终态总出口）
    for (const r of registries) r.shutdown();
    registries.length = 0;
  });

  /**
   * 构造带真实后台注册表的 loop（completion 监听由 setBackgroundTasks 一次性接线）
   */
  function makeLoopWithRegistry(): { loop: AgentLoop; registry: BackgroundTaskRegistry } {
    const loop = new AgentLoop({
      provider: mockProvider([]),
      bootstrapMemories: [],
      toolExecutor: vi.fn(),
    });
    const registry = new BackgroundTaskRegistry();
    loop.setBackgroundTasks(registry);
    registries.push(registry);
    return { loop, registry };
  }

  it('非零退出 → tools.failureCount +1', { timeout: 15_000 }, async () => {
    const { loop, registry } = makeLoopWithRegistry();
    const before = loop.getMetrics().tools.failureCount;
    const taskId = registry.start(FAIL_CMD, process.cwd());
    // settle 先写 status 再同步 notify ⇒ 轮询到终态时 completion 回调必已结算完毕
    // （listener 已被 loop 占用，不能再 setCompletionListener 事件驱动，只能轮询状态）
    await vi.waitFor(() => expect(registry.get(taskId)?.status).toBe('completed'), {
      timeout: 10_000,
    });
    expect(loop.getMetrics().tools.failureCount).toBe(before + 1);
  });

  it('零退出 → tools.failureCount 不变', { timeout: 15_000 }, async () => {
    const { loop, registry } = makeLoopWithRegistry();
    const before = loop.getMetrics().tools.failureCount;
    const taskId = registry.start(OK_CMD, process.cwd());
    await vi.waitFor(() => expect(registry.get(taskId)?.status).toBe('completed'), {
      timeout: 10_000,
    });
    expect(loop.getMetrics().tools.failureCount).toBe(before);
  });

  it('超时 → tools.failureCount +1', { timeout: 15_000 }, async () => {
    const { loop, registry } = makeLoopWithRegistry();
    const before = loop.getMetrics().tools.failureCount;
    // timeoutMs 1000 = 钳制下限（normalizeBackgroundTimeoutMs 收敛于 [1000, 30min]），
    // 20s 长驻命令必超时；waitFor 轮询到 timedOut 即结算完成
    const taskId = registry.start(SLEEP_CMD, process.cwd(), 1000);
    await vi.waitFor(() => expect(registry.get(taskId)?.status).toBe('timedOut'), {
      timeout: 10_000,
    });
    expect(loop.getMetrics().tools.failureCount).toBe(before + 1);
  });
});

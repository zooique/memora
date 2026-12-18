/**
 * 裁决证据写点（悬案取证轨）单元测试
 *
 * 背景：带伤悬案「ADR-031 过度拦截 / 规避行为红旗 / 会议空响应」的裁决需要个案证据——
 * 计数器判不了意图、不落盘重启即失忆。本文件锁 loop 三个写点 + 会议轮操作化判据：
 * 1. **空响应写点**：LLM 200 但无文本无工具调用 → 产 empty_response 证据（含轮内迭代位）。
 * 2. **回显写点**：read_file 台账替身回显命中 → 产 ledger_stub_echo 证据（含 path/覆盖区间/请求区间）。
 * 3. **web_search 留痕写点**（SEARCH-QUALITY-1 P1-1）：toolExecutor 观察者镜像执行事实 →
 *    loop.recordWebSearchEvidence 产 web_search_result 证据（query/endpoint/count/titles）——
 *    「搜不准」归因的第一现场：结果页之外，query 本身落盘可裁。
 * 4. **会议轮判据**（操作化单点 isMeetingRound）：任务表 active 任务项声明 rolePack 才算会议轮。
 * 5. **正文截断写点**（output_truncated）：finish_reason='length' 但**已有正文** → 轮仍以
 *    complete 收场、盘面看不出被切成两半，故必须单独留证（真机症状 = 汇报只剩开头几个字）。
 * 6. **步数撞顶写点**（step_limit_reached）：迭代预算用尽 → 同样是「没给完」，与 5 同后果不同因，
 *    故各留一族证据；同时 done.incomplete 下发给主会话（子 agent 早已按 limitReached 判 incomplete）。
 *
 * 突变验证：写点处的 appendRoundEvidence 回调被摘除 → 本文件全部变红（证据归零）；
 * recordWebSearchEvidence 被摘除 → web_search 两条变红（事件构造归 loop 单点）。
 */
import { describe, it, expect, vi } from 'vitest';
import { AgentLoop } from '@/agent/loop.js';
import type { AgentChunk } from '@/agent/types.js';
import type { RoundEvidenceEvent } from '@/memory/roundStore.js';
import type { LlmProvider, Message } from '@/llm/provider.js';

type ChunkItem = {
  content?: string;
  toolCalls?: Message['toolCalls'];
  thought?: string;
  finishReason?: string;
};

/** 多轮模拟 Provider：每轮 chat() 顺序消费 turns 中的一组 chunk */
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

/** 构造工具调用（镜像 stepBoundary 先例） */
function toolCall(
  id: string,
  name: string,
  args = '{}',
): NonNullable<Message['toolCalls']>[number] {
  return { id, type: 'function', function: { name, arguments: args } };
}

/** 跑一轮输入并收集 chunk（镜像 stepBoundary 先例） */
async function collect(loop: AgentLoop, input: string): Promise<AgentChunk[]> {
  const chunks: AgentChunk[] = [];
  for await (const chunk of loop.processUserInput(input)) {
    chunks.push(chunk);
  }
  return chunks;
}

describe('AgentLoop · 裁决证据写点', () => {
  it('空响应兜底：产 empty_response 证据（含轮内迭代位 + 诊断三字段；无任务表 → 非会议轮）', async () => {
    // 收集的证据 = appendRoundEvidence 钩子收到的全部事件
    const collected: RoundEvidenceEvent[] = [];
    const loop = new AgentLoop({
      // 首轮即空响应（无文本、无工具调用），provider 恒空 → 每次 chat 尝试都空
      provider: mockMultiTurnProvider([[]]),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('ok'),
      // 分型文案覆盖：瞬态型断言可确定性区分（默认英文不影响判定，此处只为观察分型选择）
      messages: {
        emptyResponseFallback: '瞬态兜底文案',
        emptyResponseFallbackTruncated: (n: number) => `截断兜底文案-${n}`,
      },
    });
    loop.appendRoundEvidence = (ev) => collected.push(ev);

    const chunks = await collect(loop, '问题');

    // 两条证据、两件事：empty_response 记「为什么空」（诊断三字段），delivery_failed 记
    // 「这一轮没交出去」（收场 = interrupted，与用户中断同态，只有证据面能分开）
    expect(collected).toHaveLength(2);
    expect(collected[0]).toMatchObject({
      type: 'empty_response',
      meetingRound: false,
      // 诊断三字段：瞬态型口径——无 thinking、无 finishReason、3 次尝试（首试 + 2 重试）
      payload: { iteration: 1, thinkingChars: 0, attempts: 3 },
    });
    expect(collected[1]).toEqual({
      type: 'delivery_failed',
      ts: expect.any(String),
      meetingRound: false,
      payload: { reason: 'empty-response' },
    });
    // finishReason 缺省 = 服务端/中转未回传 → 按瞬态型降级裁决（payload 为判别联合，按 type 收窄后取）
    const first = collected[0];
    const payload = first?.type === 'empty_response' ? first.payload : undefined;
    expect(payload?.finishReason).toBeUndefined();
    // 文案分型：瞬态型走现有兜底文案（非截断文案）
    expect(chunks.some((c) => c.type === 'text' && c.content === '瞬态兜底文案')).toBe(true);
  });

  it('截断型空响应：finishReason=length + thinking 体量入证据，文案走截断分型（末次尝试口径）', async () => {
    const collected: RoundEvidenceEvent[] = [];
    const loop = new AgentLoop({
      // 每次尝试思考体量不同（3/5/7 字符）：thinkingChars 应取末次 7（重试重置非累计）；
      // 末次 finishReason='length'（思考吃满输出预算）+ 无正文 → 截断型
      provider: mockMultiTurnProvider([
        [{ thought: 'abc' }],
        [{ thought: 'abcde' }],
        [{ thought: 'abcdefg', finishReason: 'length' }],
      ]),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('ok'),
      messages: {
        emptyResponseFallback: '瞬态兜底文案',
        emptyResponseFallbackTruncated: (n: number) => `截断兜底文案-${n}`,
      },
    });
    loop.appendRoundEvidence = (ev) => collected.push(ev);

    const chunks = await collect(loop, '问题');

    expect(collected).toHaveLength(2);
    expect(collected[0]).toMatchObject({
      type: 'empty_response',
      meetingRound: false,
      // finishReason='length' 判截断型；thinkingChars=7 末次口径（非 3+5+7=15 累计）
      payload: { iteration: 1, finishReason: 'length', thinkingChars: 7, attempts: 3 },
    });
    // 截断型空响应同样是「没交出东西」：交付失败证据的原因不随分型变化
    expect(collected[1]).toMatchObject({
      type: 'delivery_failed',
      payload: { reason: 'empty-response' },
    });
    // 文案分型：截断型文案带尝试次数（可指导动作：调大输出上限）
    expect(chunks.some((c) => c.type === 'text' && c.content === '截断兜底文案-3')).toBe(true);
    // 分型互斥：截断型不走瞬态文案
    expect(chunks.some((c) => c.type === 'text' && c.content === '瞬态兜底文案')).toBe(false);
  });

  it('截断型默认文案口径守卫：attempts=尝试总数（1 首试 + N 重试），文案用「尝试」不用「重试」（防 off-by-one 改回）', async () => {
    // 不覆盖 messages → 走内核默认英文文案，锁默认实现的口径一致性
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([
        [{ thought: 'abc' }],
        [{ thought: 'abcde' }],
        [{ thought: 'abcdefg', finishReason: 'length' }],
      ]),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('ok'),
    });

    const chunks = await collect(loop, '问题');

    const fallback = chunks.find(
      (c): c is Extract<AgentChunk, { type: 'text' }> => c.type === 'text',
    )?.content;
    // 「尝试 3 次」口径（attempts=3 = 1 首试 + 2 重试）
    expect(fallback).toContain('after 3 attempts');
    // 真实性守卫：禁写「retried 3 times」（重试实为 2 次，写「重试 N 次」恒多报 1）
    expect(fallback).not.toContain('retried 3');
  });

  it('会议轮判据：active 任务项声明 rolePack → meetingRound=true（操作化单点）', async () => {
    const collected: RoundEvidenceEvent[] = [];
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([[]]),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('ok'),
    });
    loop.appendRoundEvidence = (ev) => collected.push(ev);
    // 会议轮数据源：任务表 active 任务项带 rolePack（= 会议逐步切换生效中）
    loop.getActivePlanItemMeta = () => ({ planItemId: 's1', title: '调研', rolePack: 'pack-a' });

    await collect(loop, '会议问题');

    expect(collected).toHaveLength(2);
    // 两条证据都要带会议轮标记：空响应归因与交付失败归因同属该轮，标记不得只挂在一条上
    expect(collected.map((ev) => ev.meetingRound)).toEqual([true, true]);
    expect(collected[0]?.type).toBe('empty_response');
    expect(collected[1]?.type).toBe('delivery_failed');
  });

  it('输出预算截断但有正文：产 output_truncated 证据（contentChars/thinkingChars/attempts）+ done.incomplete', async () => {
    // 真机症状格：模型吐了几个字就被输出上限切断，轮仍以 complete 收场 ⇒
    // 没有本证据时「汇报为什么只有开头几个字」在盘面上不可裁决。
    const collected: RoundEvidenceEvent[] = [];
    const loop = new AgentLoop({
      // 同一条 chunk 里既有正文又有 finish_reason='length'（思考 5 字符 + 正文 5 字符）
      provider: mockMultiTurnProvider([
        [{ thought: 'abcde', content: '已完成前半', finishReason: 'length' }],
      ]),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('ok'),
    });
    loop.appendRoundEvidence = (ev) => collected.push(ev);

    const chunks = await collect(loop, '汇报');

    expect(collected).toHaveLength(1);
    expect(collected[0]).toMatchObject({
      type: 'output_truncated',
      meetingRound: false,
      // 有正文不触发空响应重试 ⇒ attempts=1；contentChars 量「切掉了多少」的量纲
      payload: {
        iteration: 1,
        finishReason: 'length',
        thinkingChars: 5,
        contentChars: 5,
        attempts: 1,
      },
    });
    // 结构化标志同时下发给消费方（宿主据此上屏「本轮不完整」，不靠正文长度猜）
    expect(chunks.find((c) => c.type === 'done')).toMatchObject({
      type: 'done',
      incomplete: true,
    });
  });

  it('步数撞顶：产 step_limit_reached 证据（已用步数/上限）+ done.incomplete（不判失败）', async () => {
    // 与 output_truncated 同后果不同因：跑到步数上限，交付没给完，轮照样 complete。
    const collected: RoundEvidenceEvent[] = [];
    const loop = new AgentLoop({
      // 每轮都要工具 ⇒ 只 continue，跑满预算才收尾；工具名各异避免「重复工具调用拦截器」提前介入
      provider: mockMultiTurnProvider(
        Array.from({ length: 8 }, (_, i) => [{ toolCalls: [toolCall(`t${i}`, `tool_${i}`)] }]),
      ),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('ok'),
    });
    // 用角色包预算（stepBudget > 0 时覆盖 maxIterations）钉住「撞的是哪条线」，
    // 顺带锚住 effectiveMax 的覆盖规则——证据里必须报 3 而不是默认值
    loop.setStrategy({ stepBudget: 3 });
    loop.appendRoundEvidence = (ev) => collected.push(ev);

    const chunks = await collect(loop, '一直读文件');

    expect(collected).toHaveLength(1);
    const ev = collected[0];
    expect(ev?.type).toBe('step_limit_reached');
    if (ev?.type !== 'step_limit_reached') throw new Error('未产 step_limit_reached 证据');
    // 已用步数 == 撞的那条线（不写死常量：预算来自配置 / 角色包，断言两者自洽即可）
    expect(ev.payload.iteration).toBe(ev.payload.limit);
    // 显式 3：角色包 stepBudget 覆盖了默认上限，证据必须报覆盖后的线
    expect(ev.payload.limit).toBe(3);
    expect(chunks.find((c) => c.type === 'done')).toMatchObject({ incomplete: true });
  });

  it('对照：正常收场（无 finishReason）不产 output_truncated（证据不得泛化成「有正文就落」）', async () => {
    const collected: RoundEvidenceEvent[] = [];
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([[{ content: '完整汇报' }]]),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('ok'),
    });
    loop.appendRoundEvidence = (ev) => collected.push(ev);

    const chunks = await collect(loop, '汇报');

    expect(collected).toEqual([]);
    expect(chunks.find((c) => c.type === 'done')).toMatchObject({
      type: 'done',
      incomplete: false,
    });
  });

  it('台账替身回显：二次整读被摘要顶替 → 产 ledger_stub_echo 证据（path/覆盖区间/请求区间齐备）', async () => {
    const collected: RoundEvidenceEvent[] = [];
    // 工具返回整读无脚注文本（3 行）→ 台账记覆盖 1-3/3
    const toolExecutor = vi.fn().mockResolvedValue('line1\nline2\nline3');
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([
        [{ toolCalls: [toolCall('c1', 'read_file', '{"path":"docs/a.md","limit":100}')] }],
        [{ toolCalls: [toolCall('c2', 'read_file', '{"path":"docs/a.md"}')] }],
        [{ content: '完成' }],
      ]),
      bootstrapMemories: [],
      toolExecutor,
    });
    loop.appendRoundEvidence = (ev) => collected.push(ev);

    await collect(loop, '读文件');

    // 第一次真实执行（建覆盖），第二次无 limit 整读被替身回显（有覆盖即冗余）
    expect(toolExecutor).toHaveBeenCalledTimes(1);
    const echoes = collected.filter((e) => e.type === 'ledger_stub_echo');
    expect(echoes).toHaveLength(1);
    expect(echoes[0]).toMatchObject({
      meetingRound: false,
      payload: {
        path: 'docs/a.md',
        coverage: { coverStart: 1, coverEnd: 3, totalLines: 3 },
        request: {},
      },
    });
  });

  it('web_search 留痕：recordWebSearchEvidence 产 web_search_result 证据（toolCallId/query/endpoint/count/titles 透传 + ts/meetingRound 归 loop）', () => {
    const collected: RoundEvidenceEvent[] = [];
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([[]]),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('ok'),
    });
    loop.appendRoundEvidence = (ev) => collected.push(ev);
    // 会议轮数据源同其余写点（isMeetingRound 操作化单点）：active 任务项带 rolePack
    loop.getActivePlanItemMeta = () => ({ planItemId: 's1', title: '调研', rolePack: 'pack-a' });

    loop.recordWebSearchEvidence({
      // toolCallId 透传（宿主渲染据此唯一配对证据回工具行，替代 query 启发式）
      toolCallId: 'call-abc',
      query: 'memora 架构',
      endpoint: 'Bing',
      count: 3,
      titles: ['标题一', '标题二', '标题三'],
    });

    expect(collected).toHaveLength(1);
    expect(collected[0]).toMatchObject({
      type: 'web_search_result',
      // ts/meetingRound 由 loop 构造（透传方只给执行事实，不伪造时间与轮次语境）
      meetingRound: true,
      payload: {
        toolCallId: 'call-abc',
        query: 'memora 架构',
        endpoint: 'Bing',
        count: 3,
        titles: ['标题一', '标题二', '标题三'],
      },
    });
    // ts 是 loop 现造的 ISO 8601（不是透传值——WebSearchExecInfo 无 ts 字段）
    expect(collected[0]?.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('web_search 留痕：零结果搜索同样留痕（count=0；「没搜到」与「搜到了但不对」同为归因现场）', () => {
    const collected: RoundEvidenceEvent[] = [];
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([[]]),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('ok'),
    });
    loop.appendRoundEvidence = (ev) => collected.push(ev);

    loop.recordWebSearchEvidence({ query: '冷门查询', count: 0, titles: [] });

    expect(collected).toHaveLength(1);
    expect(collected[0]).toMatchObject({
      type: 'web_search_result',
      meetingRound: false,
      payload: { query: '冷门查询', count: 0, titles: [] },
    });
    // endpoint 缺省 = 提供方未打标（自定义 IWebSearchProvider 向后兼容形状，不是漏记）
    const first = collected[0];
    const payload = first?.type === 'web_search_result' ? first.payload : undefined;
    expect(payload?.endpoint).toBeUndefined();
    // toolCallId 缺省 = 调用方未透传（旧轮/纯单测）→ 证据不带 ID，宿主回退 query 启发式（保不带伤）
    expect(payload?.toolCallId).toBeUndefined();
    // degraded 缺省 = 真零命中（不是失败）→ 载荷形态与旧版逐字一致，不为「没标记」另造 false
    expect(payload?.degraded).toBeUndefined();
    expect('degraded' in (payload ?? {})).toBe(false);
  });

  it('web_search 留痕：失败搜索透传 degraded 且不占条数位（count=0 + degraded 单向标记）', () => {
    const collected: RoundEvidenceEvent[] = [];
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([[]]),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('ok'),
    });
    loop.appendRoundEvidence = (ev) => collected.push(ev);

    loop.recordWebSearchEvidence({ query: 'Q', count: 0, titles: [], degraded: true });

    const first = collected[0];
    const payload = first?.type === 'web_search_result' ? first.payload : undefined;
    // 失败 = count 0 + degraded true。二者缺一即为另一格语义（单 count=0 会被读成真零命中）
    expect(payload).toMatchObject({ query: 'Q', count: 0, titles: [], degraded: true });
    expect(payload?.endpoint).toBeUndefined();
  });

  it('记忆命中留痕：recordMemoryHitsEvidence 产 memory_hits 证据（重放可重建的落盘副本，MEM-EVENT-3）', () => {
    const collected: RoundEvidenceEvent[] = [];
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([[]]),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('ok'),
    });
    loop.appendRoundEvidence = (ev) => collected.push(ev);
    loop.getActivePlanItemMeta = () => ({ planItemId: 's1', title: '写作', rolePack: 'pack-a' });

    loop.recordMemoryHitsEvidence({
      toolCallId: 'call-mem-1',
      query: '项目 小说 创作',
      count: 2,
      hits: [
        { id: 'content:a', name: '写作偏好', source: 'preference' },
        { id: 'round-summary:b', name: '轮次摘要', source: 'round-summary' },
      ],
    });

    expect(collected).toHaveLength(1);
    expect(collected[0]).toMatchObject({
      type: 'memory_hits',
      // ts/meetingRound 由 loop 构造（与其余四个证据写点同构：透传方只给执行事实）
      meetingRound: true,
      payload: {
        toolCallId: 'call-mem-1',
        query: '项目 小说 创作',
        count: 2,
        hits: [
          { id: 'content:a', name: '写作偏好', source: 'preference' },
          { id: 'round-summary:b', name: '轮次摘要', source: 'round-summary' },
        ],
      },
    });
    expect(collected[0]?.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('记忆命中留痕：无明细 / 空明细不落证据（不为「查了但没查到」造第二条路径）', () => {
    const collected: RoundEvidenceEvent[] = [];
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([[]]),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('ok'),
    });
    loop.appendRoundEvidence = (ev) => collected.push(ev);

    // 4.0.x 形态载荷（无 hits 字段）+ 空数组两种「无明细」形态
    loop.recordMemoryHitsEvidence({ query: 'x', count: 3 });
    loop.recordMemoryHitsEvidence({ query: 'y', count: 0, hits: [] });

    expect(collected).toEqual([]);
  });

  it('记忆命中留痕：toolCallId 缺省 → 证据不带该键（老内核形态，宿主走轮次级兜底）', () => {
    const collected: RoundEvidenceEvent[] = [];
    const loop = new AgentLoop({
      provider: mockMultiTurnProvider([[]]),
      bootstrapMemories: [],
      toolExecutor: vi.fn().mockResolvedValue('ok'),
    });
    loop.appendRoundEvidence = (ev) => collected.push(ev);

    loop.recordMemoryHitsEvidence({
      query: 'z',
      count: 1,
      hits: [{ id: 'm1', name: 'A', source: 'note' }],
    });

    const first = collected[0];
    const payload = first?.type === 'memory_hits' ? first.payload : undefined;
    expect(payload?.toolCallId).toBeUndefined();
    expect(Object.keys(payload ?? {})).toEqual(['query', 'count', 'hits']);
  });
});

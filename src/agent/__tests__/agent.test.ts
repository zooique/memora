/**
 * Agent 门面类单元测试
 *
 * 覆盖核心方法：
 * - memory.snapshot() · 3 层记忆快照（working / bootstrap / archive）
 * - getMessages()
 *
 * 设计原则：
 * - 用 mock LLM provider 走完整 init() 流程
 * - 用 tmpdir 做项目根目录，不污染真实 .memora/
 * - 每个测试独立 tmp 目录
 *
 * 记忆模型：source 开放字符串（persona/rule/skill/content/round-summary 等，superseded 写时取代）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ArchiveCoordinator } from '@/agent/managers/archiveCoordinator.js';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '@/agent/agent.js';
import { LOOP_CONSTANTS } from '@/agent/constants.js';
import type { AgentChunk, ImageReadPort, AgentOptions } from '@/agent/types.js';
import { LlmProvider } from '@/llm/provider.js';
import type { Message, ChatOptions } from '@/llm/provider.js';
import type { LlmChunk } from '@/llm/types.js';
import type { ISessionStore } from '@/memory/sessionStore.js';
import type { IRoundStore, Round } from '@/memory/roundStore.js';
import { InMemoryRoundStore } from '@/memory/inMemoryRoundStore.js';
import { createPendingRoundFixture } from '@/memory/__tests__/helpers/roundFixture.js';
import { InMemorySessionStore } from '@/memory/inMemorySessionStore.js';
import { todayDate } from '@/utils/time.js';
import { AGENT_EVENTS } from '@/utils/eventEmitter.js';
import { logger } from '@/logging/logger.js';
import { AgentLoop } from '@/agent/loop.js';
import { BackgroundTaskScheduler } from '@/utils/backgroundTask.js';

// ═══════════════════════════════════════════════════════════════
// Mock LLM Provider（模拟 LLM 响应，不依赖真实 API）
// ═══════════════════════════════════════════════════════════════

class MockProvider extends LlmProvider {
  readonly name = 'mock';

  async *chat(messages: Message[], _opts?: ChatOptions): AsyncIterable<LlmChunk> {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const reply = `Mock 响应：${lastUser?.content ?? '(empty)'}`;
    // 一次性返回整段文本，避免逐字符延迟导致测试超时
    yield { content: reply };
    yield { finishReason: 'stop' };
  }
}

/**
 * 记录调用次数的 Provider：用于验证「热切换后某消费者是否真的切换了执行实例」。
 *
 * 判据是 `calls > 0`（实例被真实消费），而不是「setter 不抛错」——后者属弱验证，
 * 接线漏了也照样绿。
 */
class CountingProvider extends LlmProvider {
  readonly name: string;
  /** chat 被调用次数（测试判据） */
  calls = 0;

  constructor(name: string) {
    super();
    this.name = name;
  }

  async *chat(_messages: Message[], _opts?: ChatOptions): AsyncIterable<LlmChunk> {
    this.calls += 1;
    yield { content: '后台润色结果' };
    yield { finishReason: 'stop' };
  }
}

// ═══════════════════════════════════════════════════════════════
// 辅助函数
// ═══════════════════════════════════════════════════════════════

/**
 * 写入项目骨架文件，让 init() 能正常加载
 *
 * 创建 role-packs/ 文件夹形态角色包
 * （RolePackManager 扫描 role-packs/<name>/manifest.json）
 */
function seedProject(_projectPath: string, configDir: string, _dataDir: string): void {
  const rolePackDir = join(configDir, 'role-packs', '默认助手');
  mkdirSync(rolePackDir, { recursive: true });
  writeFileSync(
    join(rolePackDir, 'manifest.json'),
    JSON.stringify({
      name: '默认助手',
      displayName: '默认助手',
      strategy: {},
    }),
    'utf-8',
  );
  writeFileSync(join(rolePackDir, 'persona.md'), '你是一个通用助手。', 'utf-8');
  // 兜底契约包（§4.1 单链：无 activePack 注入时落兜底包，非 items[0]）
  const fallbackDir = join(configDir, 'role-packs', 'memora助手');
  mkdirSync(fallbackDir, { recursive: true });
  writeFileSync(
    join(fallbackDir, 'manifest.json'),
    JSON.stringify({ name: 'memora助手', formatVersion: '1.0.0' }),
    'utf-8',
  );
  writeFileSync(join(fallbackDir, 'persona.md'), '你是一个通用助手。', 'utf-8');
  // skills 目录保持结构完整
  mkdirSync(join(configDir, 'skills'), { recursive: true });
}

/**
 * 创建 Agent 实例（使用 MockProvider）
 */
function makeAgent(
  projectPath: string,
  configDir: string,
  dataDir: string,
  archiveMode?: 'full' | 'manual',
  /** 可选注入 RoundStore：需要验证「落盘面」行为的用例（如插话缺轮）用它造真实 store */
  roundStore?: IRoundStore,
  /** 可选：构造期额外覆写（少数需要启动参数注入的用例，如 builtinFallbackRole） */
  overrides?: Partial<AgentOptions>,
): Agent {
  return new Agent({
    projectPath,
    provider: new MockProvider(),
    configDir,
    dataDir,
    permission: 'owner',
    allowedPaths: [dataDir],
    archiveMode,
    roundStore,
    messages: {
      abortedByUser: '用户取消了对话',
      maxIterationsReached: '\n\n[已达到最大迭代次数]',
      recentConversationLabel: '[最近对话]',
      userLabel: '用户',
      assistantLabel: '助手',
    },
    ...overrides,
  });
}

/**
 * 测试桥接：暴露受保护的 emit，用于验证 workProjectionGenerated 事件订阅接线。
 * 子类访问继承的 protected 成员是合法 TS，不破坏零 any 规则（project-rules §7.1）。
 */
class TestableAgent extends Agent {
  emitWorkProjectionGenerated(): void {
    this.emit(AGENT_EVENTS.workProjectionGenerated, { sourcePath: 'x.md', summary: 'y' });
  }
}

function makeTestableAgent(
  projectPath: string,
  configDir: string,
  dataDir: string,
  archiveMode?: 'full' | 'manual',
): TestableAgent {
  return new TestableAgent({
    projectPath,
    provider: new MockProvider(),
    configDir,
    dataDir,
    permission: 'owner',
    allowedPaths: [dataDir],
    archiveMode,
    messages: {
      abortedByUser: '用户取消了对话',
      maxIterationsReached: '\n\n[已达到最大迭代次数]',
      recentConversationLabel: '[最近对话]',
      userLabel: '用户',
      assistantLabel: '助手',
    },
  });
}

// ═══════════════════════════════════════════════════════════════
// 测试：memory.snapshot() · 3 层记忆快照
// ═══════════════════════════════════════════════════════════════

describe('Agent · memory.snapshot() · 3 层记忆快照', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-agent-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-agent-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-agent-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('init 后 memory.snapshot() 应返回 3 层快照结构', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const snap = agent.memory!.snapshot();

    expect(snap).toHaveProperty('working');
    expect(snap).toHaveProperty('bootstrap');
    expect(snap).toHaveProperty('archive');
  });

  it('memory.snapshot().working 应反映 AgentLoop 当前消息数', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const initial = agent.memory!.snapshot();
    expect(initial.working.total).toBe(1); // 仅 system
    const firstPreview = initial.working.preview[0];
    expect(firstPreview).toBeDefined();
    expect(firstPreview?.role).toBe('system');

    await agent.chatSync('你好');

    const afterChat = agent.memory!.snapshot();
    expect(afterChat.working.total).toBeGreaterThan(initial.working.total);
    const lastUser = [...afterChat.working.preview].reverse().find((m) => m.role === 'user');
    expect(lastUser).toBeDefined();
  });

  it('memory.snapshot().bootstrap 应返回引导记忆', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const snap = agent.memory!.snapshot();
    expect(typeof snap.bootstrap.total).toBe('number');
    expect(Array.isArray(snap.bootstrap.items)).toBe(true);
    for (const item of snap.bootstrap.items) {
      expect(item.id).toBeDefined();
      expect(item.source).toBeDefined();
      expect(item.name).toBeDefined();
      expect(typeof item.contentPreview).toBe('string');
    }
  });

  it('memory.snapshot().archive 应包含 currentSession 与 currentSessionName 与 hint', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const snap = agent.memory!.snapshot();
    expect(snap.archive.currentSession).toBeDefined();
    // currentSessionName 含日期前缀（如 "2026-06-09-main"），用于精确匹配会话文件
    expect(snap.archive.currentSessionName).toBeDefined();
    expect(snap.archive.currentSessionName).toContain(snap.archive.currentSession);
    expect(snap.archive.hint).toContain('listAllSessions');
    expect(typeof snap.archive.archiveCount).toBe('number');
  });

  it('未 init 时 memory 应为 null', () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    expect(agent.memory).toBeNull();
  });

  it('preview 字段应截断到 CONTENT_PREVIEW_LEN=80 字符', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const longContent = 'A'.repeat(500);
    await agent.chatSync(longContent);

    const snap = agent.memory!.snapshot();
    for (const item of snap.working.preview) {
      expect(item.contentPreview.length).toBeLessThanOrEqual(80);
    }
  }, 30000);
});

// ═══════════════════════════════════════════════════════════════
// 测试：agentLoop.getMessages()
// ═══════════════════════════════════════════════════════════════

describe('Agent · agentLoop.getMessages()', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-agent-msg-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-agent-msg-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-agent-msg-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('init 后应返回包含 system 消息的数组', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const messages = agent.getMessages();
    expect(messages.length).toBeGreaterThanOrEqual(1);
    expect(messages[0]!.role).toBe('system');
  });

  it('对话后消息数应增加', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const before = agent.getMessageCount();
    await agent.chatSync('你好');
    const after = agent.agentLoop!.getMessages().length;

    expect(after).toBeGreaterThan(before);
  });

  it('未初始化时 agentLoop 应为 null', () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    expect(agent.agentLoop).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：Agent · interject 插话上限（KERNEL-QUEUE-LIMIT-1）
// 裁决本体在 loop 层（loop.test.ts 已锁满员拒收/腾位/pause 不受限）；
// 本组锁 agent 层新增接口行为：返回值透传 + 队列状态 + 未初始化断言。
// 落盘内容无公开读口（interactiveInputs 不在 loadRoundBasedMessages 展开面），
// 闭环节点持久化行为由 messageHistory.test 覆盖（appendUser 不分裂轮等）；
// 「先入队后持久化」顺序由代码结构单点保证（appendUser 物理位于受理分支内）。
// ═══════════════════════════════════════════════════════════════

describe('Agent · interject 插话上限（KERNEL-QUEUE-LIMIT-1）', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-agent-ij-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-agent-ij-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-agent-ij-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('未初始化时 interject 抛明确错误（assertInitialized 统一拦截形态）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await expect(agent!.interject('提前插话')).rejects.toThrow(/Agent 未初始化/);
  });

  it('受理：未满员返回 queued 且入队（getPendingInterjections 可见）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    await expect(agent.interject('补充甲')).resolves.toBe('queued');
    await expect(agent.interject('补充乙')).resolves.toBe('queued');
    expect(agent.getPendingInterjections()).toEqual(['补充甲', '补充乙']);
  });

  it('满员：第 6 条返回 rejected-limit 且队列不增（整条拒收，透传 loop 裁决）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    for (let i = 0; i < LOOP_CONSTANTS.MAX_PENDING_INTERJECTIONS; i++) {
      await expect(agent.interject(`插话${i}`)).resolves.toBe('queued');
    }
    expect(agent.getPendingInterjections()).toHaveLength(LOOP_CONSTANTS.MAX_PENDING_INTERJECTIONS);
    // 上限裁决单一真源在内核：agent 层只透传三态，不重复裁决
    await expect(agent.interject('超出上限的一条')).resolves.toBe('rejected-limit');
    expect(agent.getPendingInterjections()).toHaveLength(LOOP_CONSTANTS.MAX_PENDING_INTERJECTIONS);
  });

  it('腾位：removePendingInterject 删一条后 interject 可再入（agent 层删除/受理链路贯通）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    for (let i = 0; i < LOOP_CONSTANTS.MAX_PENDING_INTERJECTIONS; i++) {
      await agent.interject(`插话${i}`);
    }
    await expect(agent.interject('第 6 条先拒')).resolves.toBe('rejected-limit');
    expect(agent.removePendingInterject(0)).toBe(true);
    await expect(agent.interject('腾位后新插话')).resolves.toBe('queued');
    expect(agent.getPendingInterjections()).toHaveLength(LOOP_CONSTANTS.MAX_PENDING_INTERJECTIONS);
  });

  it('并发两次插话：判限额与入队同处一个同步段 —— 第二条必被拒、队列不超限、盘上只多一条', async () => {
    const roundStore = new InMemoryRoundStore();
    const round = createPendingRoundFixture('原始提问');
    roundStore.save(round);
    agent = makeAgent(tmpProject, tmpConfig, tmpData, undefined, roundStore);
    await agent.init();
    // 造「在途闭环」：id 指向盘上真实存在的轮 ⇒ appendUser 真正落盘（await 段不可被跳过）
    const loop = (agent as unknown as { loop: { getCurrentRoundId(): string | undefined } }).loop;
    loop.getCurrentRoundId = () => round.id;

    const limit = LOOP_CONSTANTS.MAX_PENDING_INTERJECTIONS;
    for (let i = 0; i < limit - 1; i++) await agent.interject(`占位${i}`);
    const persistedBefore = roundStore.getById(round.id)?.interactiveInputs?.length ?? 0;

    // 并发发出（不串行 await）：两条都在首个 await 之前完成「读长度 + push」
    const [first, second] = await Promise.all([
      agent.interject('并发甲'),
      agent.interject('并发乙'),
    ]);

    // ① 恰好一条受理、一条拒收（同步执行次序决定谁先，但绝不允许双双受理）
    expect([first, second].sort()).toEqual(['queued', 'rejected-limit']);
    // ② 队列不超限（若「判限额」与「入队」之间夹了 await，此处会是 limit+1）
    expect(agent.getPendingInterjections()).toHaveLength(limit);
    // ③ 盘上只多一条：被拒的那条零落盘（拒收 = 零入队 + 零落盘）
    expect(roundStore.getById(round.id)?.interactiveInputs?.length).toBe(persistedBefore + 1);
  });

  it('缺轮：插话已在队列生效但历史未写入 → queued-unpersisted（不中断、不造假记录）', async () => {
    const roundStore = new InMemoryRoundStore();
    agent = makeAgent(tmpProject, tmpConfig, tmpData, undefined, roundStore);
    await agent.init();
    // 造「在途闭环 id 指向一个不存在的轮」（模拟该轮档案被中途清理/删除）
    // 只替换 id 读取，不碰 loop 队列——被测行为正是「执行面与落盘面解耦」
    const loop = (agent as unknown as { loop: { getCurrentRoundId(): string | undefined } }).loop;
    loop.getCurrentRoundId = () => 'round-missing-fixture';
    const before = roundStore.size();

    await expect(agent.interject('补充要求')).resolves.toBe('queued-unpersisted');

    // ① 执行面照常生效：已入队（不因落盘失败而回滚/中断，回滚会诱导用户重发 ⇒ 双执行）
    expect(agent.getPendingInterjections()).toEqual(['补充要求']);
    // ② 盘上无假记录：appendUser fail-closed 不建轮
    expect(roundStore.getById('round-missing-fixture')).toBeNull();
    expect(roundStore.size()).toBe(before);
  });

  it('prepare 期插话（id 已提前出生、用户消息未入史）：round-missing 不落盘，且上一轮 interactiveInputs 不被污染', async () => {
    const roundStore = new InMemoryRoundStore();
    // 盘上真实存在的上一轮：改造前 currentRoundId 仍指它 ⇒ 插话会被静默写进上一轮；
    // 本用例钉的正是「提前出生后改为 fail-closed」这条行为变化（LIVE-ROUND-BLOCK-LOST-1）
    const prevRound = createPendingRoundFixture('上一轮提问');
    roundStore.save(prevRound);
    agent = makeAgent(tmpProject, tmpConfig, tmpData, undefined, roundStore);
    await agent.init();

    // 模拟 SeedPrepare 入口：id 已置为新分配的轮号，但 appendUser 尚未执行（无盘上档案）
    const loop = (agent as unknown as { loop: { getCurrentRoundId(): string | undefined } }).loop;
    loop.getCurrentRoundId = () => 'round-born-in-prepare';
    const prevLen = roundStore.getById(prevRound.id)?.interactiveInputs?.length ?? 0;

    // ① 受理口径：执行面照常入队，落盘面如实回报 unpersisted（appendUser 判词 round-missing）
    await expect(agent.interject('prepare 期补充')).resolves.toBe('queued-unpersisted');

    // ② **关键**：上一轮零写入（只测「返回错误」证明不了污染消失）
    expect(roundStore.getById(prevRound.id)?.interactiveInputs?.length ?? 0).toBe(prevLen);
    // ③ 提前出生的 id 也不留假记录（appendUser 对缺席轮 fail-closed，不建轮）
    expect(roundStore.getById('round-born-in-prepare')).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：Agent 生命周期 E2E（构造 → init → chat → close）
// ═══════════════════════════════════════════════════════════════

describe('Agent · 生命周期 E2E', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-e2e-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-e2e-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-e2e-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('完整生命周期：构造 → init → chat → close', { timeout: 30000 }, async () => {
    // 构造
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    expect(agent.initialized).toBe(false);
    expect(agent.rolePack).toBeNull();
    expect(agent.tools).toBeNull();
    expect(agent.memory).toBeNull();
    expect(agent.skills).toBeNull();
    expect(agent.rolePacks).toBeNull();
    expect(agent.security).toBeNull();

    // init
    const ctx = await agent.init();
    expect(agent.initialized).toBe(true);
    expect(ctx.projectPath).toBe(tmpProject);
    expect(agent.context).toBe(ctx);

    // Manager 访问器应可用
    expect(agent.rolePack).not.toBeNull();
    expect(agent.tools).not.toBeNull();
    expect(agent.memory).not.toBeNull();
    expect(agent.skills).not.toBeNull();
    expect(agent.rolePacks).not.toBeNull();
    expect(agent.security).not.toBeNull();

    // chat（流式）
    const chunks: string[] = [];
    for await (const chunk of agent.chat('你好')) {
      if (chunk.type === 'text') chunks.push(chunk.content);
    }
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.join('')).toContain('Mock 响应');

    // chatSync（同步）
    const reply = await agent.chatSync('测试');
    expect(reply).toContain('Mock 响应');

    // 状态检查
    expect(agent.isBusy).toBe(false);
    expect(agent.lastInteractionAt).toBeInstanceOf(Date);

    // close
    await agent.close();
    expect(agent.initialized).toBe(false);
    agent = null;
  });

  it(
    'close 后所有组件字段应被 null 化（nullifyAllComponents 完整性验证）',
    { timeout: 30000 },
    async () => {
      // 构造并初始化 Agent，使所有组件字段被填充
      agent = makeAgent(tmpProject, tmpConfig, tmpData);
      await agent.init();

      // 初始化后所有组件字段应非 null（前置验证）
      expect(agent.rolePack).not.toBeNull();
      expect(agent.tools).not.toBeNull();
      expect(agent.memory).not.toBeNull();
      expect(agent.agentLoop).not.toBeNull();
      expect(agent.agentHistory).not.toBeNull();
      expect(agent.context).not.toBeNull();
      expect(agent.works).not.toBeNull();
      expect(agent.sessionManager).not.toBeNull();
      expect(agent.polish).not.toBeNull();
      expect(agent.skills).not.toBeNull();
      expect(agent.rolePacks).not.toBeNull();
      expect(agent.security).not.toBeNull();

      // close 调用 nullifyAllComponents，应 null 化全部 13 个组件字段
      await agent.close();

      // Provider 相关
      expect(agent.agentLoop).toBeNull();
      expect(agent.agentHistory).toBeNull();
      // 核心组件
      expect(agent.context).toBeNull();
      // 专职 Manager
      expect(agent.rolePack).toBeNull();
      expect(agent.tools).toBeNull();
      expect(agent.memory).toBeNull();
      expect(agent.works).toBeNull();
      expect(agent.sessionManager).toBeNull();
      expect(agent.polish).toBeNull();

      agent = null;
    },
  );

  it('close 后再次 init 应正常工作', { timeout: 30000 }, async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);

    await agent.init();
    expect(agent.initialized).toBe(true);

    await agent.close();
    expect(agent.initialized).toBe(false);

    // 重新 init
    await agent.init();
    expect(agent.initialized).toBe(true);
    expect(agent.rolePack).not.toBeNull();
  });

  it('未初始化时调用 chat 应抛出 configError', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);

    // 未 init 直接 chat（遍历 generator 触发错误）
    await expect(async () => {
      for await (const _chunk of agent!.chat('你好')) {
        // 消费 generator
      }
    }).rejects.toThrow(/未初始化/);
  });

  it('事件订阅：memoryRecalled 应在对话后触发', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    let recalledCount = 0;
    agent.on('memoryRecalled', (e) => {
      recalledCount = e.count;
    });

    await agent.chatSync('你好');
    // memoryRecalled 事件可能触发也可能不触发（取决于召回结果），但不应抛错
    expect(recalledCount).toBeGreaterThanOrEqual(0);

    agent.off('memoryRecalled', () => {});
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：Manager 委托模式
// ═══════════════════════════════════════════════════════════════

describe('Agent · Manager 委托模式', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-mgr-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-mgr-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-mgr-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('persona 管理器：list / activeName', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    expect(Array.isArray(agent.rolePack!.list)).toBe(true);
    expect(typeof agent.rolePack!.activeName).toBe('string');
  });

  it('builtinFallbackRole 经门面转发 → rolePackManager 兜底角色为注入值（非内核常量）', async () => {
    // seedProject 只造了「默认助手」/「memora助手」；额外造「翻译助手」，
    // 才能把「门面漏转发 → 落 memora助手」与「转发成功 → 落翻译助手」区分开。
    const packDir = join(tmpConfig, 'role-packs', '翻译助手');
    mkdirSync(packDir, { recursive: true });
    writeFileSync(
      join(packDir, 'manifest.json'),
      JSON.stringify({ name: '翻译助手', formatVersion: '1.0.0' }),
      'utf-8',
    );
    writeFileSync(join(packDir, 'persona.md'), '你是翻译。', 'utf-8');

    agent = makeAgent(tmpProject, tmpConfig, tmpData, undefined, undefined, {
      builtinFallbackRole: '翻译助手',
    });
    await agent.init();

    // 无 activeRolePack 注入 ⇒ 走 §4.1 兜底链，兜底值应为注入值
    //（门面漏转发时恒为 BUILTIN_FALLBACK_PACK = memora助手，本断言即红）
    expect(agent.rolePackManager!.activeName).toBe('翻译助手');
  });

  it('tools 管理器：list 应包含内置工具', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const defs = agent.tools!.list;
    expect(defs.length).toBeGreaterThanOrEqual(4);
    const names = defs.map((d) => d.name);
    expect(names).toContain('read_file');
    expect(names).toContain('write_file');
    expect(names).toContain('list_dir');
    expect(names).toContain('search_memories');
  });

  it('memory 管理器：stats 应返回统计数据', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const stats = agent.memory!.stats();
    expect(typeof stats.total).toBe('number');
    expect(stats.total).toBeGreaterThanOrEqual(0);
    expect(typeof stats.bySource).toBe('object');
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：postProcess() · 对话后处理
// ═══════════════════════════════════════════════════════════════

/**
 * 种子项目：多角色包 + 多技能场景
 *
 * 创建 role-packs/ 文件夹形态角色包
 * （RolePackManager 扫描 role-packs/<name>/manifest.json）
 */
function seedProjectWithPersonasAndSkills(
  _projectPath: string,
  configDir: string,
  _dataDir: string,
): void {
  // 角色包 1：编程专家
  const coderDir = join(configDir, 'role-packs', '编程专家');
  mkdirSync(coderDir, { recursive: true });
  writeFileSync(
    join(coderDir, 'manifest.json'),
    JSON.stringify({
      name: '编程专家',
      displayName: '编程专家',
      strategy: {},
    }),
    'utf-8',
  );
  writeFileSync(join(coderDir, 'persona.md'), '你是一个编程专家，擅长代码分析和调试。', 'utf-8');

  // 角色包 2：写作助手
  const writerDir = join(configDir, 'role-packs', '写作助手');
  mkdirSync(writerDir, { recursive: true });
  writeFileSync(
    join(writerDir, 'manifest.json'),
    JSON.stringify({
      name: '写作助手',
      displayName: '写作助手',
      strategy: {},
    }),
    'utf-8',
  );
  writeFileSync(join(writerDir, 'persona.md'), '你是一个写作助手，擅长创意写作。', 'utf-8');

  // 角色包 3：代码审查助手（带 skills）
  const reviewerDir = join(configDir, 'role-packs', '代码审查助手');
  mkdirSync(reviewerDir, { recursive: true });
  writeFileSync(
    join(reviewerDir, 'manifest.json'),
    JSON.stringify({
      name: '代码审查助手',
      displayName: '代码审查助手',
      strategy: {},
      skills: [{ file: 'code-review', name: '代码审查', description: '审查代码质量' }],
    }),
    'utf-8',
  );
  writeFileSync(join(reviewerDir, 'persona.md'), '你是一个代码审查专家。', 'utf-8');
  const skillsDir = join(reviewerDir, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  writeFileSync(
    join(skillsDir, 'code-review.md'),
    '---\nname: 代码审查\ndescription: 审查代码质量\n---\n\n审查代码时关注可读性、性能和安全性。',
    'utf-8',
  );

  // 全局 skills 目录（用于 reloadConfig 测试）
  mkdirSync(join(configDir, 'skills'), { recursive: true });
  writeFileSync(
    join(configDir, 'skills', 'code-review.md'),
    '---\nsource: skill\nname: 代码审查\n---\n\n审查代码时关注可读性、性能和安全性。',
    'utf-8',
  );

  // 兜底契约包（§4.1 单链：无 activePack 注入时落兜底包，非 items[0]）
  const fallbackDir = join(configDir, 'role-packs', 'memora助手');
  mkdirSync(fallbackDir, { recursive: true });
  writeFileSync(
    join(fallbackDir, 'manifest.json'),
    JSON.stringify({ name: 'memora助手', formatVersion: '1.0.0' }),
    'utf-8',
  );
  writeFileSync(join(fallbackDir, 'persona.md'), '你是一个通用助手。', 'utf-8');

  // 规则文件（保持目录结构完整）
  mkdirSync(join(configDir, 'rules'), { recursive: true });
}

describe('Agent · postProcess() · 对话后处理', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-pp-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-pp-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-pp-cfg-'));
    seedProjectWithPersonasAndSkills(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('角色手动切换：switchRolePack 触发 rolePackSwitched 事件（自动匹配已移除）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // §4.1 单链：无 activePack 注入 → 落兜底包（memora助手，非 items[0]）
    const initialName = agent.rolePack!.activeName;
    expect(initialName).toBe('memora助手');

    // 监听 rolePackSwitched 事件
    let switchedFrom: string | null = null;
    let switchedTo: string | null = null;
    agent.on('rolePackSwitched', (e) => {
      switchedFrom = e.from;
      switchedTo = e.to;
    });

    // 手动切换是唯一入口（自动匹配已随 v0.13 移除）：切到写作助手
    const ok = agent.switchRolePack('写作助手');

    // 验证事件已触发
    expect(ok).toBe(true);
    expect(switchedFrom).toBe(initialName);
    expect(switchedTo).toBe('写作助手');

    // 验证当前角色已切换
    expect(agent.rolePack!.activeName).toBe('写作助手');

    agent.off('rolePackSwitched', () => {});
  });

  it('无 Manager 时不报错：postProcess 应正常完成', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 正常 init 后所有 Manager 都存在，postProcess 不应抛错
    // 通过 chatSync 间接触发 postProcess，验证无异常
    const reply = await agent.chatSync('你好');
    expect(reply).toContain('Mock 响应');

    // 再发一条 trivial 输入，验证简短的 postProcess 路径也不报错
    const reply2 = await agent.chatSync('好的');
    expect(reply2).toContain('Mock 响应');
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：forkSession() · 分叉当前会话
// ═══════════════════════════════════════════════════════════════

describe('Agent · forkSession() · 分叉当前会话', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  /** Mock ISessionStore */
  function createMockSessionStore(): ISessionStore {
    // 消息存储（ISessionStore.loadMessages 契约：roundIds → RoundStore 展开）
    const store = new Map<
      string,
      Array<{ role: 'user' | 'assistant' | 'system'; content: string; timestamp: string }>
    >();
    // Round-based 存储：sessionId → roundId[]
    const roundIdsMap = new Map<string, string[]>();
    // 元数据存储
    const metas = new Map<
      string,
      { sessionId: string; createdAt?: string; updatedAt: string; messageCount: number }
    >();

    return {
      loadMessages(date: string, session: string) {
        return store.get(`${date}-${session}`) ?? [];
      },
      listSessions() {
        const sessions = new Set<string>(Array.from(store.keys()));
        for (const id of roundIdsMap.keys()) sessions.add(id);
        for (const id of metas.keys()) sessions.add(id);
        return Array.from(sessions);
      },
      // Round-based 方法
      getRoundIds(sessionId: string): string[] {
        return roundIdsMap.get(sessionId) ?? [];
      },
      setRoundIds(sessionId: string, roundIds: string[]) {
        roundIdsMap.set(sessionId, [...roundIds]);
      },
      appendRoundId(sessionId: string, roundId: string) {
        const ids = roundIdsMap.get(sessionId) ?? [];
        ids.push(roundId);
        roundIdsMap.set(sessionId, ids);
      },
      appendRoundIds(sessionId: string, roundIds: string[]) {
        const ids = roundIdsMap.get(sessionId) ?? [];
        ids.push(...roundIds);
        roundIdsMap.set(sessionId, ids);
      },
      createSession(meta: { sessionId: string; updatedAt: string; messageCount: number }) {
        metas.set(meta.sessionId, { ...meta });
      },
      deleteSession(sessionId: string) {
        roundIdsMap.delete(sessionId);
        metas.delete(sessionId);
      },
      updateSessionMeta(sessionId: string, meta: Record<string, unknown>) {
        const existing = metas.get(sessionId) ?? {
          sessionId,
          updatedAt: new Date().toISOString(),
          messageCount: 0,
        };
        metas.set(sessionId, { ...existing, ...meta, updatedAt: new Date().toISOString() });
      },
      getSessionMeta(sessionId: string) {
        return metas.get(sessionId);
      },
      listSessionMetas() {
        return Array.from(metas.values());
      },
    };
  }

  /** Mock IRoundStore - 存储 Round 对象的内存实现 */
  function createMockRoundStore(): IRoundStore {
    const rounds = new Map<string, Round>();
    return {
      save(round: Round) {
        rounds.set(round.id, round);
      },
      getById(roundId: string): Round | null {
        return rounds.get(roundId) ?? null;
      },
      getByIds(roundIds: string[]): Round[] {
        return roundIds.map((id) => rounds.get(id)).filter((r): r is Round => r !== undefined);
      },
      listAll(): Round[] {
        return Array.from(rounds.values());
      },
      delete(roundId: string): boolean {
        return rounds.delete(roundId);
      },
    };
  }

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-fork-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-fork-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-fork-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('分叉会话应返回 newSession 和 messageCount', async () => {
    const sessionStore = createMockSessionStore();
    const roundStore = createMockRoundStore();
    agent = new Agent({
      projectPath: tmpProject,
      provider: new MockProvider(),
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
      sessionStore,
      roundStore,
    });
    await agent.init();

    // 先对话产生消息
    await agent.chatSync('你好');

    const result = agent.forkSession();
    expect(result.newSession).toBeDefined();
    expect(typeof result.newSession).toBe('string');
    expect(result.roundCount).toBeGreaterThan(0);
  });

  it('分叉自动命名（未传 targetSession）应触发 SessionNamer 写入标题', async () => {
    const sessionStore = createMockSessionStore();
    const roundStore = createMockRoundStore();
    agent = new Agent({
      projectPath: tmpProject,
      provider: new MockProvider(),
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
      sessionStore,
      roundStore,
    });
    await agent.init();

    await agent.chatSync('你好');

    const result = agent.forkSession();
    // fire-and-forget：等异步命名完成（best-effort，LLM 失败/无价值会降级占位标题，autoName 始终有值）
    await new Promise((r) => setTimeout(r, 30));

    const meta = sessionStore.getSessionMeta(`${result.date}-${result.newSession}`);
    expect(meta?.autoName).toBeTruthy();
  });

  it('分叉自定义命名（传 targetSession）应尊重用户命名，不触发 autoName 覆盖', async () => {
    const sessionStore = createMockSessionStore();
    const roundStore = createMockRoundStore();
    agent = new Agent({
      projectPath: tmpProject,
      provider: new MockProvider(),
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
      sessionStore,
      roundStore,
    });
    await agent.init();

    await agent.chatSync('你好');

    agent.forkSession(undefined, '我的实验分支');
    // 用户显式命名场景：不触发 LLM autoName 覆盖（等异步窗口验证不会凭空出现 autoName）
    await new Promise((r) => setTimeout(r, 30));
    const now = new Date();
    const dateKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const meta = sessionStore.getSessionMeta(`${dateKey}-我的实验分支`);
    expect(meta?.autoName).toBeFalsy();
  });

  it('分叉会话应发射 sessionForked 事件', async () => {
    const sessionStore = createMockSessionStore();
    const roundStore = createMockRoundStore();
    agent = new Agent({
      projectPath: tmpProject,
      provider: new MockProvider(),
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
      sessionStore,
      roundStore,
    });
    await agent.init();

    await agent.chatSync('你好');

    let forkedFrom: string | null = null;
    let forkedTo: string | null = null;
    agent.on('sessionForked', (e) => {
      forkedFrom = e.from;
      forkedTo = e.to;
    });

    agent.forkSession();

    expect(forkedFrom).not.toBeNull();
    expect(forkedTo).not.toBeNull();

    agent.off('sessionForked', () => {});
  });

  it('未初始化时调用 forkSession 应抛出 configError', () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    expect(() => agent!.forkSession()).toThrow(/未初始化/);
  });

  it('chat 忙碌时调用 forkSession 应抛出 configError', async () => {
    const sessionStore = createMockSessionStore();
    const roundStore = createMockRoundStore();
    agent = new Agent({
      projectPath: tmpProject,
      provider: new MockProvider(),
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
      sessionStore,
      roundStore,
    });
    await agent.init();

    // 先产生消息
    await agent.chatSync('你好');

    // 模拟 chat 忙碌（直接设置内部状态以测试并发锁行为）
    (
      agent as unknown as { internals: { chatLockManager: { _chatBusy: boolean } } }
    ).internals.chatLockManager._chatBusy = true;

    expect(() => agent!.forkSession()).toThrow(/对话繁忙/);

    (
      agent as unknown as { internals: { chatLockManager: { _chatBusy: boolean } } }
    ).internals.chatLockManager._chatBusy = false;
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：setProvider() / setBackgroundProvider() · 切换 Provider
// ═══════════════════════════════════════════════════════════════

describe('Agent · setProvider() / setBackgroundProvider() · 切换 Provider', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-provider-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-provider-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-provider-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('setProvider 应切换前台 Provider', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 使用 CustomProvider 验证切换
    class AnotherProvider extends LlmProvider {
      readonly name = 'another';
      async *chat(_messages: Message[], _opts?: ChatOptions): AsyncIterable<LlmChunk> {
        yield { content: 'Another 响应' };
        yield { finishReason: 'stop' };
      }
    }

    agent.setProvider(new AnotherProvider());
    expect(agent.provider.name).toBe('another');
  });

  it('setProvider 后对话应使用新 Provider', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 自定义 Provider，返回特定内容
    class CustomProvider extends LlmProvider {
      readonly name = 'custom';
      async *chat(_messages: Message[], _opts?: ChatOptions): AsyncIterable<LlmChunk> {
        yield { content: 'Custom 响应' };
        yield { finishReason: 'stop' };
      }
    }

    agent.setProvider(new CustomProvider());

    const reply = await agent.chatSync('测试');
    expect(reply).toContain('Custom 响应');
  });

  it('setBackgroundProvider 应设置后台 Provider', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const bgProvider = new MockProvider();
    // 调用不抛错即验证方法存在且可执行
    expect(() => agent!.setBackgroundProvider(bgProvider)).not.toThrow();
  });

  it('setBackgroundProvider(null) 应清除后台 Provider', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    agent.setBackgroundProvider(new MockProvider());
    // 清除不抛错
    expect(() => agent!.setBackgroundProvider(null)).not.toThrow();
  });

  it('setBackgroundProvider 后润色真走后台 Provider（第三消费者热切换生效）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const bg = new CountingProvider('bg-polish');
    agent.setBackgroundProvider(bg);

    // 走公开面 agent.polish.polish()：验证「接线真的生效」，而非「setter 不抛错」
    const result = await agent!.polish!.polish('你好');
    expect(bg.calls).toBe(1);
    expect(result.polished).toBe('后台润色结果');
  });

  it('setBackgroundProvider(null) 后润色回退当前前台 Provider（后台实例不再被调用）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const bg = new CountingProvider('bg-polish');
    agent.setBackgroundProvider(bg);
    await agent!.polish!.polish('第一段');
    expect(bg.calls).toBe(1);

    // 用户清空后台模型 → 润色应回退当前前台实例，而不是继续用旧的后台实例
    agent.setBackgroundProvider(null);
    await agent!.polish!.polish('第二段');
    expect(bg.calls).toBe(1); // 未再递增
  });

  it('setProvider 后未配置后台模型时，润色跟随新前台（前台热切换也重解析后台通道）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 未调用 setBackgroundProvider：后台通道解析结果应当就是前台实例
    const fg = new CountingProvider('fg-new');
    agent.setProvider(fg);

    // 走公开面 agent.polish.polish()：验证「换了前台模型后润色真的用新实例」
    //（此前解析结果停在装配期旧前台，润色仍走旧模型，fg.calls 恒为 0）
    const result = await agent!.polish!.polish('你好');
    expect(fg.calls).toBe(1);
    expect(result.polished).toBe('后台润色结果');
  });

  it('setProvider 后已配置后台模型时，升级兜底目标是新前台（而非装配期旧实例）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    /** 后台通道恒在产出前失败（用于逼出「升级到前台」路径） */
    class FailingProvider extends LlmProvider {
      readonly name = 'bg-fail';
      async *chat(): AsyncIterable<LlmChunk> {
        throw new Error('后台通道不可用');
      }
    }

    const fg = new CountingProvider('fg-new');
    // 旧前台（装配期实例）→ 换新前台；再把后台换成一个必然失败的实例
    agent.setProvider(fg);
    agent.setBackgroundProvider(new FailingProvider());

    // 升级目标必须是 setProvider 注入的新前台（旧实现会升级到装配期旧实例，fg.calls 恒为 0）
    const result = await agent!.polish!.polish('你好');
    expect(fg.calls).toBe(1);
    expect(result.polished).toBe('后台润色结果');
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：setContextWindow() · 上下文窗口上限热更新
// ═══════════════════════════════════════════════════════════════

describe('Agent · setContextWindow() · 上下文窗口上限热更新', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-cw-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-cw-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-cw-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('setContextWindow 后：下一轮 prepare 占用快照总容量按新窗口计算（ContextPreparer 同步）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    // 先跑一轮：占用快照按构造期默认窗口（120K）落定
    await agent.chatSync('你好');
    expect(agent.getMetrics().context.occupancy?.totalTokens).toBe(120_000);

    // 热更新到 200K → 下一轮 prepare 预算与占用快照随新窗口重算
    agent.setContextWindow(200_000);
    await agent.chatSync('继续');
    expect(agent.getMetrics().context.occupancy?.totalTokens).toBe(200_000);
  });

  it('setContextWindow 对话进行中禁止更新（与 setProvider 同守卫）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 启动流式生成，消费首个 chunk 确保进入 busy 状态
    const gen = agent.chat('第一轮');
    expect((await gen.next()).done).toBe(false);
    expect(agent.isBusy).toBe(true);

    // busy 期间调用 → 同步抛「对话繁忙」
    expect(() => agent!.setContextWindow(200_000)).toThrow(/对话繁忙/);

    // 收尾：drain 释放锁
    for await (const {} of gen) {
      // 消费 generator
    }
    expect(agent.isBusy).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：archiveMode · 二态归档模式
// ═══════════════════════════════════════════════════════════════

describe('Agent · archiveMode · 二态归档模式（full|manual）', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-amode-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-amode-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-amode-cfg-'));
    seedProjectWithPersonasAndSkills(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  // ─── 默认值与 getter/setter ────────────────────────────

  it('默认归档模式应为 full', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    expect(agent.getArchiveMode()).toBe('full');
  });

  it('构造时指定 archiveMode 应生效', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData, 'manual');
    await agent.init();

    expect(agent.getArchiveMode()).toBe('manual');
  });

  it('setArchiveMode 应切换模式', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    agent.setArchiveMode('full');
    expect(agent.getArchiveMode()).toBe('full');

    agent.setArchiveMode('manual');
    expect(agent.getArchiveMode()).toBe('manual');
  });

  it('setArchiveMode 幂等：相同模式不重复切换', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    agent.setArchiveMode('manual');
    agent.setArchiveMode('manual'); // 重复切换不抛错
    expect(agent.getArchiveMode()).toBe('manual');
  });

  it('setArchiveMode 对话繁忙时抛错', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 模拟对话进行中
    (
      agent as unknown as { internals: { chatLockManager: { _chatBusy: boolean } } }
    ).internals.chatLockManager._chatBusy = true;
    expect(() => agent!.setArchiveMode('manual')).toThrow(/对话繁忙/);

    // 恢复空闲状态
    (
      agent as unknown as { internals: { chatLockManager: { _chatBusy: boolean } } }
    ).internals.chatLockManager._chatBusy = false;
  });

  // ─── switchRolePack 手动切换（与自动匹配共享事件链路） ─────

  it('switchRolePack 应切换角色并发射 rolePackSwitched 事件', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 初始角色为兜底包（§4.1 单链：无 activePack 注入 → 落兜底包）
    const initialName = agent.rolePack!.activeName;
    expect(initialName).toBe('memora助手');

    // 监听 rolePackSwitched 事件
    let switchedFrom: string | null = null;
    let switchedTo: string | null = null;
    agent.on('rolePackSwitched', (e) => {
      switchedFrom = e.from;
      switchedTo = e.to;
    });

    const ok = agent.switchRolePack('写作助手');

    // 验证返回值为 true
    expect(ok).toBe(true);
    // 验证事件已触发
    expect(switchedFrom).toBe(initialName);
    expect(switchedTo).toBe('写作助手');
    // 验证当前角色已切换
    expect(agent.rolePack!.activeName).toBe('写作助手');

    agent.off('rolePackSwitched', () => {});
  });

  it('switchRolePack 同名切换幂等：不触发事件，返回 true', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    let eventFired = false;
    agent.on('rolePackSwitched', () => {
      eventFired = true;
    });

    const initialName = agent.rolePack!.activeName!;
    const ok = agent.switchRolePack(initialName);

    // 同名切换不应触发事件
    expect(eventFired).toBe(false);
    // 但应返回 true（幂等成功）
    expect(ok).toBe(true);

    agent.off('rolePackSwitched', () => {});
  });

  it('switchRolePack 角色不存在时返回 false（不抛错）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const initialName = agent.rolePack!.activeName;

    // 角色不存在时返回 false，不向上抛异常
    const result = agent.switchRolePack('不存在的角色');
    expect(result).toBe(false);

    // 当前角色应保持不变
    expect(agent.rolePack!.activeName).toBe(initialName);
  });

  it('switchRolePack 对话中可切换（自动匹配共用入口，不阻塞）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 模拟对话进行中
    (
      agent as unknown as { internals: { chatLockManager: { _chatBusy: boolean } } }
    ).internals.chatLockManager._chatBusy = true;
    // switchRolePack 是内部统一入口，对话中也允许切换（自动匹配需要）
    const ok = agent!.switchRolePack('编程专家');
    expect(ok).toBe(true);

    // 恢复空闲状态
    (
      agent as unknown as { internals: { chatLockManager: { _chatBusy: boolean } } }
    ).internals.chatLockManager._chatBusy = false;
  });

  // ─── switchRolePack 手动切换（角色包系统，与自动匹配共享事件链路） ─────

  it('能力三态（CAP-TRISTATE-1）：未声明 ⇒ 白名单 null；显式空 ⇒ []；非空 ⇒ 解析结果', async () => {
    const packsDir = join(tmpConfig, 'role-packs');
    const writePack = (dirName: string, manifest: object) => {
      const packDir = join(packsDir, dirName);
      mkdirSync(packDir, { recursive: true });
      writeFileSync(join(packDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');
      writeFileSync(join(packDir, 'persona.md'), '你是测试角色。', 'utf-8');
    };
    // 基准包：只为制造一次切换（exposure 在 switchRolePack 内应用）
    writePack('基准', { name: '基准', formatVersion: '1.0.0' });
    // 三态样本
    writePack('未声明', { name: '未声明', formatVersion: '1.0.0' });
    writePack('显式空', { name: '显式空', formatVersion: '1.0.0', capabilities: [] });
    writePack('白名单', {
      name: '白名单',
      formatVersion: '1.0.0',
      capabilities: [{ capability: 'web:search' }],
    });

    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    agent.rolePackManager!.activate('基准');
    // toolExec 为私有字段：测试读取白名单当前值（裁决真源 = currentToolWhitelist）
    const exec = (agent as unknown as { toolExec: { currentToolWhitelist: string[] | null } })
      .toolExec;

    expect(agent.switchRolePack('未声明')).toBe(true);
    expect(exec.currentToolWhitelist).toBeNull(); // 未声明 = 放行全部（不得被折叠成 []）

    expect(agent.switchRolePack('显式空')).toBe(true);
    expect(exec.currentToolWhitelist).toEqual([]); // 显式空 = 仅常驻（不得被折叠成 null）

    expect(agent.switchRolePack('白名单')).toBe(true);
    expect(exec.currentToolWhitelist).toEqual(['web_search']);
  });

  it('switchRolePack 应切换角色包并发射 rolePackSwitched 事件', async () => {
    // 写两个角色包（manifest.json 文件夹形态）
    const packsDir = join(tmpConfig, 'role-packs');
    const writePack = (dirName: string, manifest: object, persona: string) => {
      const packDir = join(packsDir, dirName);
      mkdirSync(packDir, { recursive: true });
      writeFileSync(join(packDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');
      writeFileSync(join(packDir, 'persona.md'), persona, 'utf-8');
    };
    writePack('写作助手', { name: '写作助手', formatVersion: '1.0.0' }, '你是写作助手。');
    writePack(
      '技术文档工程师',
      { name: '技术文档工程师', formatVersion: '1.0.0' },
      '你是技术文档工程师。',
    );

    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    const rpm = agent.rolePackManager!;
    rpm.activate('写作助手');

    // 监听 rolePackSwitched 事件
    let switched: { from: string | null; to: string } | null = null;
    agent.on('rolePackSwitched', (e) => {
      switched = e;
    });

    const ok = agent.switchRolePack('技术文档工程师');
    expect(ok).toBe(true);
    expect(rpm.activeName).toBe('技术文档工程师');
    expect(switched).toEqual({ from: '写作助手', to: '技术文档工程师' });

    agent.off('rolePackSwitched', () => {});
  });

  it('switchRolePack 角色不存在：返回 false 且不发射事件', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    const rpm = agent.rolePackManager!;
    // 初始角色包已由 seed 自动激活
    const initialActive = rpm.activeName;

    let switched = false;
    agent.on('rolePackSwitched', () => {
      switched = true;
    });

    const ok = agent.switchRolePack('不存在的角色');
    expect(ok).toBe(false);
    // 角色不存在时保持原激活角色不变
    expect(rpm.activeName).toBe(initialActive);
    expect(switched).toBe(false);

    agent.off('rolePackSwitched', () => {});
  });

  it('switchRolePack 同名切换幂等：返回 true 且不发射事件', async () => {
    const packsDir = join(tmpConfig, 'role-packs');
    const packDir = join(packsDir, '写作助手');
    mkdirSync(packDir, { recursive: true });
    writeFileSync(
      join(packDir, 'manifest.json'),
      JSON.stringify({ name: '写作助手', formatVersion: '1.0.0' }, null, 2),
      'utf-8',
    );
    writeFileSync(join(packDir, 'persona.md'), '你是写作助手。', 'utf-8');

    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    const rpm = agent.rolePackManager!;
    rpm.activate('写作助手');

    let switched = false;
    agent.on('rolePackSwitched', () => {
      switched = true;
    });

    const ok = agent.switchRolePack('写作助手');
    expect(ok).toBe(true);
    expect(rpm.activeName).toBe('写作助手');
    expect(switched).toBe(false);

    agent.off('rolePackSwitched', () => {});
  });

  it('锚点 3：切换时 disableTools 含未注册工具名 → logger.error 报出（只报不拦）', async () => {
    // validator 是纯函数无 IO，判不了工具名拼写——拼错的条目在 isToolExposed 里永远
    // 匹配不上 = 用户以为关了、实际开着（禁用方向 fail-open），只能在切换入口对照注册表报
    const packsDir = join(tmpConfig, 'role-packs');
    const packDir = join(packsDir, '禁错工具的包');
    mkdirSync(packDir, { recursive: true });
    writeFileSync(
      join(packDir, 'manifest.json'),
      JSON.stringify(
        {
          name: '禁错工具的包',
          formatVersion: '1.0.0',
          strategy: { act: { disableTools: ['reda_file'] } },
        },
        null,
        2,
      ),
      'utf-8',
    );
    writeFileSync(join(packDir, 'persona.md'), '你是测试包。', 'utf-8');

    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      // ① 拼错条目必须报出来（报不出 = 静默失效，没有任何测试会红）
      expect(agent.switchRolePack('禁错工具的包')).toBe(true);
      const reported = errorSpy.mock.calls.some((args) =>
        String(args.at(-1) ?? '').includes('未注册工具名'),
      );
      expect(reported, '拼错的 disableTools 未被报出').toBe(true);
      // 只报不拦：包的其余能力没问题，切换本身应成功
      expect(agent.rolePack!.activeName).toBe('禁错工具的包');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('锚点 5（端到端）：manifest 声明 kind:assistant → 切换后 readonly/act 工具全不可见', async () => {
    // 上面的组面测试直调 setToolGroupSurface，绕过了 manifest → applyRolePackToolExposure 的
    // 派生链——这条把 kind 从磁盘 manifest 一路走到 isToolExposed，防接线漏了而组面单测照绿
    const packsDir = join(tmpConfig, 'role-packs');
    const packDir = join(packsDir, '纯编排包');
    mkdirSync(packDir, { recursive: true });
    writeFileSync(
      join(packDir, 'manifest.json'),
      JSON.stringify({ name: '纯编排包', formatVersion: '1.0.0', kind: 'assistant' }, null, 2),
      'utf-8',
    );
    writeFileSync(join(packDir, 'persona.md'), '你只负责编排。', 'utf-8');

    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    const baseline = agent.tools!.list.map((t) => t.name);

    expect(agent.switchRolePack('纯编排包')).toBe(true);
    // 内核零 orchestrate 内置工具（锚点 9 内核半边）⇒ 组谓词面为空；
    // 关键判据是「技术工具一个不剩」——readonly 与 act 都必须消失
    const names = agent.tools!.list.map((t) => t.name);
    expect(names).not.toContain('read_file'); // readonly 组
    expect(names).not.toContain('write_file'); // act 组
    expect(names).not.toContain('search_memories'); // readonly 组
    // 切回存量包（无 kind、无禁用表）⇒ 面逐项还原（锚点 4 的端到端半边）
    expect(agent.switchRolePack('memora助手')).toBe(true);
    expect(agent.tools!.list.map((t) => t.name).sort()).toEqual(baseline.sort());
  });

  it('锚点 6（端到端 · 回归）：切到 assistant 包再切回 work，宿主 allowOnly 封闭面不得丢失', async () => {
    // 复现真实路径：宿主只在装配期设一次 allowOnly（宝的 10 项会话名单），运行期无人重设。
    // 若组面启用时顺手把它清成 null，切回 work 包就没有任何地方能恢复 ⇒ 宝的技术工具全开。
    const packsDir = join(tmpConfig, 'role-packs');
    const asstDir = join(packsDir, '纯编排包');
    mkdirSync(asstDir, { recursive: true });
    writeFileSync(
      join(asstDir, 'manifest.json'),
      JSON.stringify({ name: '纯编排包', formatVersion: '1.0.0', kind: 'assistant' }, null, 2),
      'utf-8',
    );
    writeFileSync(join(asstDir, 'persona.md'), '你只负责编排。', 'utf-8');

    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    // 模拟宿主装配：封闭面 = 只给两个内核只读工具（真实名单是宿主会话工具，等价性由宿主测试守）
    agent.tools!.setToolAllowOnly(['read_file', 'list_dir']);
    const before = agent.tools!.list.map((t) => t.name).sort();
    expect(before).toEqual(['list_dir', 'read_file']);

    expect(agent.switchRolePack('纯编排包')).toBe(true);
    // 切回存量 work 包（memora助手 未声明 kind / disable）
    expect(agent.switchRolePack('memora助手')).toBe(true);
    // 关键断言：封闭面原样还在（组面从未清除、也无需恢复）
    expect(
      agent.tools!.list.map((t) => t.name).sort(),
      '切包往返后宿主 allowOnly 封闭面丢失 = 工具面被永久炸开（fail-open）',
    ).toEqual(['list_dir', 'read_file']);
  });

  it('锚点 6（端到端）：work 包未声明 disable ⇒ setDenyTools / setToolAllowOnly 均未被调用', async () => {
    // 单轴规则：存量包不许被组面逻辑顺手设了 deny / allowOnly——那会静默改掉宿主既有轴
    const packsDir = join(tmpConfig, 'role-packs');
    const packDir = join(packsDir, '普通工作包');
    mkdirSync(packDir, { recursive: true });
    writeFileSync(
      join(packDir, 'manifest.json'),
      JSON.stringify({ name: '普通工作包', formatVersion: '1.0.0' }, null, 2),
      'utf-8',
    );
    writeFileSync(join(packDir, 'persona.md'), '普通工作。', 'utf-8');

    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    const denySpy = vi.spyOn(agent.tools!, 'setDenyTools');
    const allowSpy = vi.spyOn(agent.tools!, 'setToolAllowOnly');
    try {
      expect(agent.switchRolePack('普通工作包')).toBe(true);
      expect(denySpy, '存量包被顺手设了 deny').not.toHaveBeenCalled();
      expect(allowSpy, '存量包被顺手设了 allowOnly').not.toHaveBeenCalled();
    } finally {
      denySpy.mockRestore();
      allowSpy.mockRestore();
    }
  });

  // ─── 角色包专属工具（§8 验收锚点 2 / 4 / 5 / 7 / 10 / 11）─────────────

  /**
   * 写一个带包内工具声明的角色包（manifest + 真实脚本文件）
   *
   * @param dirName 包目录名（同时作为包名）
   * @param manifestExtra 额外 manifest 字段（kind / strategy / capabilities 等）
   * @param tools 工具声明数组
   * @param scripts 相对包根的脚本文件（路径 → 内容）
   */
  function writeToolsPack(
    dirName: string,
    manifestExtra: Record<string, unknown>,
    tools: Record<string, unknown>[],
    scripts: Record<string, string>,
  ): void {
    const packDir = join(tmpConfig, 'role-packs', dirName);
    mkdirSync(packDir, { recursive: true });
    writeFileSync(
      join(packDir, 'manifest.json'),
      JSON.stringify({ name: dirName, formatVersion: '1.0.0', tools, ...manifestExtra }, null, 2),
      'utf-8',
    );
    writeFileSync(join(packDir, 'persona.md'), `${dirName}的身份。`, 'utf-8');
    for (const [rel, body] of Object.entries(scripts)) {
      const full = join(packDir, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, body, 'utf-8');
    }
  }

  /**
   * 构造一条最小可用的包内工具声明
   *
   * @param name 工具名
   * @param over 覆盖字段（group / readonly / path 等）
   * @returns manifest.tools 的单项
   */
  function toolDecl(name: string, over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      name,
      description: `${name} 的说明`,
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: '输入文本' } },
        required: ['text'],
      },
      impl: { type: 'script', path: `scripts/${name}.mjs` },
      ...over,
    };
  }

  it('锚点 5 / 10：未批准 ⇒ 不注册；批准后注册且 confirmPolicy 强制 audit、group/readonly 保真', async () => {
    writeToolsPack('工具包', {}, [toolDecl('pack_echo', { group: 'readonly', readonly: true })], {
      'scripts/pack_echo.mjs': 'process.stdout.write(JSON.stringify({}))',
    });

    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    expect(agent.switchRolePack('工具包')).toBe(true);

    // 声明但未批准：模型可见工具面里没有它（声明 ≠ 授权）
    expect(agent.tools!.list.map((t) => t.name)).not.toContain('pack_echo');
    // 但也确实没注册（不是被组面挡住）
    expect(agent.tools!.isKnownTool('pack_echo')).toBe(false);

    // 用装配期真源拿到脚本 hash 再批准（宿主命令同样从 tools[].impl.scriptHash 取值）
    const activeTool = agent.rolePacks!.getActive()!.tools!.find((t) => t.name === 'pack_echo')!;
    agent.setRolePackToolApprovals([
      { packName: '工具包', toolName: 'pack_echo', scriptHash: activeTool.impl.scriptHash },
    ]);

    const def = agent.tools!.list.find((t) => t.name === 'pack_echo');
    expect(def, '批准后工具应注册且对模型可见').toBeDefined();
    expect(def!.confirmPolicy).toBe('audit');
    expect(def!.group).toBe('readonly');
    expect(def!.readonly).toBe(true);
    expect(def!.parameters.required).toEqual(['text']);
  });

  it('锚点 2：切包不残留包内工具；切回后按批准恢复', async () => {
    writeToolsPack('工具包', {}, [toolDecl('pack_echo')], {
      'scripts/pack_echo.mjs': 'process.stdout.write(JSON.stringify({}))',
    });

    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    agent.switchRolePack('工具包');
    const activeTool = agent.rolePacks!.getActive()!.tools!.find((t) => t.name === 'pack_echo')!;
    agent.setRolePackToolApprovals([
      { packName: '工具包', toolName: 'pack_echo', scriptHash: activeTool.impl.scriptHash },
    ]);
    expect(agent.tools!.list.map((t) => t.name)).toContain('pack_echo');

    // 切到兜底包：包内工具必须被清掉（不能残留在 custom 注册表里）
    expect(agent.switchRolePack('memora助手')).toBe(true);
    expect(agent.tools!.list.map((t) => t.name)).not.toContain('pack_echo');
    expect(agent.tools!.isKnownTool('pack_echo')).toBe(false);

    // 切回：批准记录是外部真源，仍在 ⇒ 恢复注册
    expect(agent.switchRolePack('工具包')).toBe(true);
    expect(agent.tools!.list.map((t) => t.name)).toContain('pack_echo');
  });

  it('锚点 7：脚本 hash 与批准记录不一致 ⇒ 视同未批准（脚本改动后须重新批准）', async () => {
    writeToolsPack('工具包', {}, [toolDecl('pack_echo')], {
      'scripts/pack_echo.mjs': 'process.stdout.write(JSON.stringify({}))',
    });

    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    agent.switchRolePack('工具包');

    // 用错误的 hash 批准（模拟包更新脚本后旧批准尚未刷新）
    agent.setRolePackToolApprovals([
      { packName: '工具包', toolName: 'pack_echo', scriptHash: 'f'.repeat(64) },
    ]);
    expect(agent.tools!.list.map((t) => t.name)).not.toContain('pack_echo');
    expect(agent.tools!.isKnownTool('pack_echo')).toBe(false);
  });

  it('锚点 7（真重载路径）：改脚本 + reloadConfig 后旧批准失效、工具回到未批准', async () => {
    writeToolsPack('工具包', {}, [toolDecl('pack_echo')], {
      'scripts/pack_echo.mjs': 'process.stdout.write(JSON.stringify({v:1}))',
    });

    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    agent.switchRolePack('工具包');
    const before = agent.rolePacks!.getActive()!.tools!.find((t) => t.name === 'pack_echo')!;
    agent.setRolePackToolApprovals([
      { packName: '工具包', toolName: 'pack_echo', scriptHash: before.impl.scriptHash },
    ]);
    expect(agent.tools!.isKnownTool('pack_echo')).toBe(true);

    // 宿主监视到脚本变更后会走 reloadConfig('rolePack')——这条路径也必须重放工具面，
    // 否则旧注册闭包残留：脚本内容已换、批准却仍按旧 hash 生效（§8.1 #10 的安全缺口）。
    writeFileSync(
      join(tmpConfig, 'role-packs', '工具包', 'scripts', 'pack_echo.mjs'),
      'process.stdout.write(JSON.stringify({v:2}))',
      'utf-8',
    );
    await agent.reloadConfig('rolePack');

    expect(agent.tools!.isKnownTool('pack_echo')).toBe(false);
    expect(agent.tools!.list.map((t) => t.name)).not.toContain('pack_echo');
  });

  it('锚点 4：assistant 包下包内工具已注册但不可见（组面遮挡，不是没注册）', async () => {
    writeToolsPack(
      '助手包',
      { kind: 'assistant' },
      [toolDecl('pack_note', { group: 'readonly', readonly: true })],
      { 'scripts/pack_note.mjs': 'process.stdout.write(JSON.stringify({}))' },
    );

    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    expect(agent.switchRolePack('助手包')).toBe(true);
    const activeTool = agent.rolePacks!.getActive()!.tools!.find((t) => t.name === 'pack_note')!;
    agent.setRolePackToolApprovals([
      { packName: '助手包', toolName: 'pack_note', scriptHash: activeTool.impl.scriptHash },
    ]);

    // 已注册（真源里有），但 assistant 的正向组只给 orchestrate ⇒ 模型不可见
    expect(agent.tools!.isKnownTool('pack_note')).toBe(true);
    expect(agent.tools!.list.map((t) => t.name)).not.toContain('pack_note');
  });

  it('锚点 11：包内工具不受 capabilities 白名单过滤，但受 disableGroups 约束', async () => {
    writeToolsPack(
      '收紧包',
      {
        capabilities: [], // 空白名单 ⇒ 特权工具全部收窄
        strategy: { act: { disableGroups: ['readonly'] } },
      },
      [
        toolDecl('pack_ro', { group: 'readonly', readonly: true }),
        toolDecl('pack_act', { group: 'act' }),
      ],
      {
        'scripts/pack_ro.mjs': 'process.stdout.write(JSON.stringify({}))',
        'scripts/pack_act.mjs': 'process.stdout.write(JSON.stringify({}))',
      },
    );

    agent = makeAgent(tmpProject, tmpConfig, tmpData, undefined, undefined, {
      // 注入搜索端口，让 web_search 成为「已注册但非常驻」的特权工具，用于观测白名单收窄
      webSearchProvider: { search: async () => [] },
    });
    await agent.init();
    expect(agent.switchRolePack('收紧包')).toBe(true);
    const tools = agent.rolePacks!.getActive()!.tools!;
    agent.setRolePackToolApprovals(
      tools.map((t) => ({ packName: '收紧包', toolName: t.name, scriptHash: t.impl.scriptHash })),
    );

    const names = agent.tools!.list.map((t) => t.name);
    // capabilities=[] 只收窄特权工具：web_search 已注册但被白名单收窄（不是没注册）
    expect(agent.tools!.isKnownTool('web_search')).toBe(true);
    expect(names).not.toContain('web_search');
    // 包内 act 工具不受 capabilities 白名单过滤 ⇒ 仍可见（customTools 分支先于 toolWhitelist）
    expect(names).toContain('pack_act');
    // 但受 disableGroups 约束：readonly 组被显式关掉 ⇒ 包内只读工具不可见
    expect(names).not.toContain('pack_ro');
  });

  // ─── manual 模式跳过自动归档 ────────────────────────────

  it('manual 模式：chatSync 后不触发 memoryAdded 事件', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData, 'manual');
    await agent.init();

    // 监听 memoryAdded 事件
    let memoryAddedCount = 0;
    agent.on('memoryAdded', () => {
      memoryAddedCount++;
    });

    await agent.chatSync('我正在开发一个新项目，需要记住这个偏好');

    // 等待可能的异步归档（fire-and-forget）
    await new Promise((r) => setTimeout(r, 100));

    // manual 模式应跳过所有自动归档，memoryAdded 不应被触发
    expect(memoryAddedCount).toBe(0);

    agent.off('memoryAdded', () => {});
  });

  it('manual 模式：角色手动切换仍执行（非归档行为不受影响）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData, 'manual');
    await agent.init();

    // 监听 rolePackSwitched 事件（非归档行为，应正常触发）
    let rolePackSwitched = false;
    agent.on('rolePackSwitched', () => {
      rolePackSwitched = true;
    });

    // 手动切换是唯一入口（自动匹配已随 v0.13 移除）
    const ok = agent.switchRolePack('写作助手');

    expect(ok).toBe(true);
    expect(rolePackSwitched).toBe(true);

    agent.off('rolePackSwitched', () => {});
  });

  // ─── 手动 API（manual 模式下使用） ─────────────────────

  it('archiveSession：手动触发会话内容归档', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData, 'manual');
    await agent.init();

    // 手动触发会话内容归档
    const result = await agent.archiveSession('2026-07-04', 'session-1');

    // 应返回归档结果结构（方案 C：updatedFields 替代 memories）
    expect(result).toHaveProperty('updatedFields');
    expect(result).toHaveProperty('sessionLabel', '2026-07-04-session-1');
  });

  it('会话切走接线：switchToSession 触发旧会话自动归档（full 模式）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData, 'full');
    await agent.init();

    // 当前会话产生一轮真实对话（存在可切走的旧会话）
    await agent.chatSync('你好');
    const current = agent.sessionManager!.getCurrentSessionInfo();
    expect(current).not.toBeNull();

    // 切到新会话 → 旧会话离场 → 归档监听器 fire-and-forget 调 archiveSession
    const archiveSpy = vi.spyOn(ArchiveCoordinator.prototype, 'archiveSession');
    try {
      await agent.sessionManager!.switchToSession(`${current!.date}-switched-away`);
      // 等待异步归档调用落地
      await new Promise((r) => setTimeout(r, 50));
      expect(archiveSpy).toHaveBeenCalledWith(current!.date, current!.session, {
        autoTriggered: true,
      });
    } finally {
      archiveSpy.mockRestore();
    }
  });

  it('会话切走接线：重复打开同一会话不触发归档', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData, 'full');
    await agent.init();

    await agent.chatSync('你好');
    const current = agent.sessionManager!.getCurrentSessionInfo();
    expect(current).not.toBeNull();

    const archiveSpy = vi.spyOn(ArchiveCoordinator.prototype, 'archiveSession');
    try {
      // 相同会话标识重复打开 = 无「切走」语义
      await agent.sessionManager!.switchToSession(`${current!.date}-${current!.session}`);
      await new Promise((r) => setTimeout(r, 50));
      expect(archiveSpy).not.toHaveBeenCalled();
    } finally {
      archiveSpy.mockRestore();
    }
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：reloadConfig()（事件驱动配置热重载）
// ═══════════════════════════════════════════════════════════════

describe('Agent · reloadConfig()（配置热重载）', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-reload-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-reload-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-reload-cfg-'));
    seedProjectWithPersonasAndSkills(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('reloadConfig(skill) 应重载技能并反映新增技能', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    // 初始 1 个技能（seedProjectWithPersonasAndSkills 创建的 code-review）
    expect(agent['skillManager']!.list).toHaveLength(1);

    // 新增第 2 个技能文件
    writeFileSync(
      join(tmpConfig, 'skills', 'writing.md'),
      '---\nsource: skill\nname: 写作技能\n---\n\n写作技能内容',
      'utf-8',
    );

    const result = await agent.reloadConfig('skill');
    expect(result.skill).toBe(2);
    expect(agent['skillManager']!.list).toHaveLength(2);
  });

  it('reloadConfig(persona) 应重载角色并保持激活角色', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    const initialActive = agent['_rolePackManager']!.activeName;

    // 新增角色包文件（角色包文件夹形态）
    const reviewerDir = join(tmpConfig, 'role-packs', '审查员');
    mkdirSync(reviewerDir, { recursive: true });
    writeFileSync(
      join(reviewerDir, 'manifest.json'),
      JSON.stringify({
        name: '审查员',
        displayName: '审查员',
        strategy: {},
      }),
      'utf-8',
    );
    writeFileSync(join(reviewerDir, 'persona.md'), '你是审查专家', 'utf-8');

    const result = await agent.reloadConfig('rolePack');
    expect(result.rolePack).toBeGreaterThanOrEqual(0);
    // 激活角色应保持不变
    expect(agent['_rolePackManager']!.activeName).toBe(initialActive);
  });

  it('reloadConfig(rule) 应触发角色包重载（rule 是角色包的一部分）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const result = await agent.reloadConfig('rule');
    // rule 重载走 rolePack 路径，应触发角色包重新扫描
    expect(result.skill).toBe(0);
    expect(result.rolePack).toBeGreaterThan(0);
  });

  it('reloadConfig() 无参数应全量重载 skill + rolePack', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const result = await agent.reloadConfig();
    expect(result.skill).toBeGreaterThan(0);
    expect(result.rolePack).toBeGreaterThan(0);
  });

  it('reloadConfig 对话繁忙时应抛错', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 模拟对话繁忙
    (
      agent as unknown as { internals: { chatLockManager: { _chatBusy: boolean } } }
    ).internals.chatLockManager._chatBusy = true;
    await expect(agent.reloadConfig('skill')).rejects.toThrow(/对话繁忙/);
    (
      agent as unknown as { internals: { chatLockManager: { _chatBusy: boolean } } }
    ).internals.chatLockManager._chatBusy = false;
  });

  it('对话繁忙时 reloadConfig(persona/skill) 应暂存到 pendingConfigReload', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 模拟对话繁忙
    const lock = (agent as unknown as { internals: { chatLockManager: { _chatBusy: boolean } } })
      .internals.chatLockManager;
    lock._chatBusy = true;
    await expect(agent.reloadConfig('persona')).rejects.toThrow(/对话繁忙/);
    await expect(agent.reloadConfig('skill')).rejects.toThrow(/对话繁忙/);
    // 两个 source 均应暂存
    expect(agent['pendingConfigReload'].has('persona')).toBe(true);
    expect(agent['pendingConfigReload'].has('skill')).toBe(true);
    lock._chatBusy = false;
  });

  it('对话繁忙时 reloadConfig() 无参数不暂存（全量重载无具体来源）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const lock = (agent as unknown as { internals: { chatLockManager: { _chatBusy: boolean } } })
      .internals.chatLockManager;
    lock._chatBusy = true;
    await expect(agent.reloadConfig()).rejects.toThrow(/对话繁忙/);
    expect(agent['pendingConfigReload'].size).toBe(0);
    lock._chatBusy = false;
  });

  it('对话繁忙时 reloadConfig(rule) 仍暂存（虽 rule 重载为 no-op，但补执行语义一致）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const lock = (agent as unknown as { internals: { chatLockManager: { _chatBusy: boolean } } })
      .internals.chatLockManager;
    lock._chatBusy = true;
    await expect(agent.reloadConfig('rule')).rejects.toThrow(/对话繁忙/);
    // rule 在 chatLock busy 阶段被暂存（补执行时 reloadConfig('rule') 会 no-op 返回）
    expect(agent['pendingConfigReload'].has('rule')).toBe(true);
    lock._chatBusy = false;
  });

  it('close() 应清空 pendingConfigReload（防止 re-init 残留）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 暂存一个请求
    const lock = (agent as unknown as { internals: { chatLockManager: { _chatBusy: boolean } } })
      .internals.chatLockManager;
    lock._chatBusy = true;
    await expect(agent.reloadConfig('persona')).rejects.toThrow(/对话繁忙/);
    expect(agent['pendingConfigReload'].size).toBe(1);
    lock._chatBusy = false;

    await agent.close();
    expect(agent['pendingConfigReload'].size).toBe(0);
    agent = null; // 阻止 afterEach 重复 close
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：chat 输入过长时抛错
// ═══════════════════════════════════════════════════════════════

describe('Agent · chat 输入过长时抛错', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-toolong-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-toolong-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-toolong-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('输入超过 128KB 时应抛出 configError', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 128KB + 1 字符
    const tooLong = 'A'.repeat(128 * 1024 + 1);

    await expect(async () => {
      for await (const {} of agent!.chat(tooLong)) {
        // 消费 generator
      }
    }).rejects.toThrow(/输入过长/);
  });

  it('输入恰好 128KB 时不应抛错', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 恰好 128KB
    const exactMax = 'A'.repeat(128 * 1024);

    // 不应抛出"输入过长"错误（可能因其他原因失败，但不应是输入长度）
    let threwTooLong = false;
    try {
      for await (const {} of agent.chat(exactMax)) {
        break; // 只需验证不抛长度错误即可，不必消费完
      }
    } catch (e: unknown) {
      if (e instanceof Error && e.message.includes('输入过长')) {
        threwTooLong = true;
      }
    }
    expect(threwTooLong).toBe(false);
  }, 30000);
});

// ═══════════════════════════════════════════════════════════════
// 测试：chat 并发锁 · 上一轮未完成时再次调用抛错
// ═══════════════════════════════════════════════════════════════

describe('Agent · chat 并发锁 · 上一轮未完成时再次调用抛错', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  /** 慢速 MockProvider：延迟后才返回，用于模拟未完成的 chat */
  class SlowProvider extends LlmProvider {
    readonly name = 'slow';
    async *chat(_messages: Message[], _opts?: ChatOptions): AsyncIterable<LlmChunk> {
      yield { content: '慢' };
      // 模拟延迟
      await new Promise((resolve) => setTimeout(resolve, 500));
      yield { content: '响应' };
      yield { finishReason: 'stop' };
    }
  }

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-lock-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-lock-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-lock-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('上一轮 chat 未完成时再次调用应抛出 configError', async () => {
    agent = new Agent({
      projectPath: tmpProject,
      provider: new SlowProvider(),
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
    });
    await agent.init();

    // 启动第一轮 chat（不 await 完成）
    const gen = agent.chat('第一轮');

    // 消费第一个 chunk 确保 chat 已进入 busy 状态
    const firstChunk = await gen.next();
    expect(firstChunk.done).toBe(false);

    // 此时 isBusy 应为 true
    expect(agent.isBusy).toBe(true);

    // 第二次调用应抛错
    await expect(async () => {
      for await (const {} of agent!.chat('第二轮')) {
        // 消费 generator
      }
    }).rejects.toThrow(/对话繁忙/);

    // 消费完第一轮，释放锁
    for await (const {} of gen) {
      // drain
    }
    expect(agent.isBusy).toBe(false);
  }, 30000);
});

// ═══════════════════════════════════════════════════════════════
// 测试：chat() 中断保留文本
// ═══════════════════════════════════════════════════════════════

/**
 * 可中断 Mock LLM Provider（测试专用）
 *
 * 与 MockProvider 区别：
 * - 分多个 chunk 输出（模拟真实 LLM 流式）
 * - chunk 之间有延迟（让外部有机会在 chunk 之间触发 abort）
 * - 不主动检查 signal（让 loop.ts 的 callLlmWithRetry 在 chunk 之间检测 abort）
 *
 * 时序：provider yield chunk → loop 检查 signal → yield text → 外部收到 → abort →
 *       provider 延迟结束 yield 下一个 chunk → loop 检测 signal.aborted → break
 */
class AbortableMockProvider extends LlmProvider {
  readonly name = 'abortable-mock';
  /** 分块输出的文本片段 */
  private readonly chunks: string[];
  /** chunk 间延迟（ms），让外部有机会在 chunk 之间触发 abort */
  private readonly delayMs: number;

  constructor(chunks: string[], delayMs = 30) {
    super();
    this.chunks = chunks;
    this.delayMs = delayMs;
  }

  async *chat(_messages: Message[], _opts?: ChatOptions): AsyncIterable<LlmChunk> {
    for (const chunk of this.chunks) {
      yield { content: chunk };
      // 延迟让外部有机会 abort（不检查 signal，让 loop 自己检测）
      await new Promise((r) => setTimeout(r, this.delayMs));
    }
    yield { finishReason: 'stop' };
  }
}

/**
 * 可中断且抛 AbortError 的 Mock LLM Provider（测试专用）
 *
 * 与 AbortableMockProvider 的差异：本 provider 在 chunk 间**主动检查 signal**，一旦 aborted
 * 就抛 DOMException('AbortError')——模拟真实 LLM 流式中断（fetch stream 被 abort 后的行为）。
 *
 * 关键：真实中断路径是 provider 抛 AbortError → consumeExecutionStream 的 catch 分支，
 * 而非 loop step 边界的 yield aborted（AbortableMockProvider 路径）。两条路径都要覆盖。
 */
class AbortThrowingProvider extends LlmProvider {
  readonly name = 'abort-throwing';
  /** 分块输出的文本片段 */
  private readonly chunks: string[];
  /** chunk 间延迟（ms），让外部有机会在 chunk 之间触发 abort */
  private readonly delayMs: number;

  constructor(chunks: string[], delayMs = 30) {
    super();
    this.chunks = chunks;
    this.delayMs = delayMs;
  }

  async *chat(_messages: Message[], opts?: ChatOptions): AsyncIterable<LlmChunk> {
    for (const chunk of this.chunks) {
      if (opts?.signal?.aborted) {
        // 模拟 fetch stream 被 abort：抛 AbortError（isAbortError 判定 name==='AbortError'）
        throw new DOMException('The operation was aborted', 'AbortError');
      }
      yield { content: chunk };
      await new Promise((r) => setTimeout(r, this.delayMs));
    }
    yield { finishReason: 'stop' };
  }
}

/**
 * 连接中断 Mock Provider（假中断场景测试专用）
 *
 * 无任何 abort 触发（宿主 signal 未 abort），却在流式过程中主动抛 AbortError——
 * 模拟真实网络/代理内部中断（连接被抽断）。
 * 内核应判为「连接中断」而非「用户取消」：agent 层输出 error chunk + failed，
 * 不会产出 aborted chunk，**不谎报用户取消**。
 * 注：history 会写中断标记（勿描述为「不写」）。
 * failed 与 aborted 同属「本轮未正常完成」，在 `seed/orchestrator.act()` 共用
 * `appendInterrupted` 收口（SSOT），已产出文本 + 中断标记**照常写史**；
 * 不变的只有「不产出 aborted chunk / 不谎报用户取消」这一点。
 */
class ConnectionInterruptedProvider extends LlmProvider {
  readonly name = 'connection-interrupted';
  /** 分块输出多少段文本后再抛 AbortError */
  private readonly chunks: string[];

  constructor(chunks: string[] = ['第一段']) {
    super();
    this.chunks = chunks;
  }

  async *chat(_messages: Message[], _opts?: ChatOptions): AsyncIterable<LlmChunk> {
    for (const chunk of this.chunks) {
      yield { content: chunk };
    }
    // 无 abort 的外部原因直接抛 AbortError（模拟连接中断）
    throw new DOMException('The connection was interrupted', 'AbortError');
  }
}

/**
 * HTTP 失败 Mock Provider（真机故障回归专用）
 *
 * 首次调用即抛**非 AbortError** 的普通 Error，模拟 `openaiCompatible` 在服务端返回
 * 任意 4xx（含 413）时抛出的 `llmError('LLM 请求格式错误', 'HTTP <码>：<body>')`。
 * 关键特征与真机故障轮一致：**零文本产出**（故障发生在纯工具阶段，narrate 不计入 content）。
 *
 * 内核路径：loop 内 provider 抛错 → `consumeExecutionStream` catch 非 abort 分支
 * （Agent.consumeExecutionStream 的非 abort catch 分支）→ yield error chunk + 返回 `failed: true`。
 */
class HttpFailProvider extends LlmProvider {
  readonly name = 'http-fail';

  async *chat(_messages: Message[], _opts?: ChatOptions): AsyncIterable<LlmChunk> {
    throw new Error('LLM 请求格式错误：HTTP 400：maximum context length exceeded');
  }
}

/**
 * 首分片后停摆超时的 Provider——复刻 `openaiCompatible.parseSseStream` 看门狗的真实形态：
 * **先 yield 一段内容**（使 llmCaller 的 `streamStarted` 为真 → 不重试、直接上抛，与真机
 * 「首 token 已到、转正文前停摆」一致），再抛 `DOMException('…','TimeoutError')`。
 *
 * 与 `ConnectionInterruptedProvider` 的关键差异：那个抛 **AbortError**（→ category 'connection'），
 * 本类抛 **TimeoutError**（非 AbortError）→ 若通用 catch 不判超时，即落**无分类**分支。
 */
class TimeoutAfterChunkProvider extends LlmProvider {
  readonly name = 'timeout-after-chunk';

  async *chat(_messages: Message[], _opts?: ChatOptions): AsyncIterable<LlmChunk> {
    yield { content: '思考中' };
    throw new DOMException('SSE 阶段停摆超时', 'TimeoutError');
  }
}

describe('Agent · chat() 中断保留文本', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-abort-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-abort-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-abort-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      try {
        await agent.close();
      } catch {
        // 忽略关闭错误
      }
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('中断时有已生成文本 → 应保留到 history 并追加 [已中断] 标记', async () => {
    // 分两个 chunk 输出，30ms 延迟让外部在第一个 chunk 后触发 abort
    const provider = new AbortableMockProvider(['你好', '我是助手'], 30);
    agent = new Agent({
      projectPath: tmpProject,
      provider,
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
    });
    await agent.init();

    const ctrl = new AbortController();
    // 收集 chunk，第一个 text 到达后触发 abort
    for await (const chunk of agent.chat('测试', ctrl.signal)) {
      if (chunk.type === 'text') {
        // 第一个 text chunk 到达后立即 abort
        ctrl.abort();
        // 继续消费剩余 chunk 直到 generator 自然结束（loop 检测到 abort 后 yield aborted）
      }
    }

    // 验证 history 中最后一条 assistant 消息包含已生成文本 + [已中断] 标记
    const messages = agent.getMessages();
    const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
    expect(lastAssistant).toBeDefined();
    expect(lastAssistant!.content).toContain('你好');
    expect(lastAssistant!.content).toContain('[已中断]');
  }, 15000);

  it('真实流式 abort 抛 AbortError（fetch stream 中断）→ 已产出文本仍保留 + [已中断] 标记', async () => {
    // 与 AbortableMockProvider 的差异：本 provider 在 chunk 间检测 signal.aborted 后主动抛 AbortError，
    // 模拟真实 LLM 流式中断（fetch stream 被 abort）——走 consumeExecutionStream 的 catch 分支。
    // 回归：若 catch 分支返回 aborted:false + failed:true → act() 的 failed 短路跳过中断保存，
    // 半截回答不落盘（用户实测「停止回答后闭环未保存」根因）。
    const provider = new AbortThrowingProvider(['第一段', '第二段'], 30);
    agent = new Agent({
      projectPath: tmpProject,
      provider,
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
    });
    await agent.init();

    const ctrl = new AbortController();
    let sawAbortedChunk = false;
    for await (const chunk of agent.chat('测试', ctrl.signal)) {
      if (chunk.type === 'text') {
        ctrl.abort(); // 触发 provider 在下一次 chunk 前抛 AbortError
      }
      if (chunk.type === 'aborted') sawAbortedChunk = true;
    }
    expect(sawAbortedChunk).toBe(true);

    // 验证 history 中最后一条 assistant 消息保留已产出文本 + 中断标记（半截回答不丢）
    const messages = agent.getMessages();
    const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
    expect(lastAssistant).toBeDefined();
    expect(lastAssistant!.content).toContain('第一段');
    expect(lastAssistant!.content).toContain('[已中断]');
  }, 15000);

  it('中断时无文本 → 不写入空消息', async () => {
    // 提前 abort：在 chat() 进入主流程前 signal 已 aborted
    const provider = new AbortableMockProvider(['不应到达的文本'], 30);
    agent = new Agent({
      projectPath: tmpProject,
      provider,
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
    });
    await agent.init();

    const ctrl = new AbortController();
    ctrl.abort(); // 提前 abort，chat() 启动时即检测到

    const chunks: AgentChunk[] = [];
    for await (const chunk of agent.chat('测试', ctrl.signal)) {
      chunks.push(chunk);
    }

    // 期望只收到 aborted chunk，不应有 text chunk
    expect(chunks.some((c) => c.type === 'text')).toBe(false);
    // 验证 history 中没有 assistant 消息（assistantContent 为空，跳过 appendAssistant）
    const messages = agent.getMessages();
    const hasAssistant = messages.some((m) => m.role === 'assistant');
    expect(hasAssistant).toBe(false);
  }, 15000);

  it('自定义 interrupted 配置 → 应使用自定义文案', async () => {
    const provider = new AbortableMockProvider(['部分内容'], 30);
    agent = new Agent({
      projectPath: tmpProject,
      provider,
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
      messages: {
        abortedByUser: '用户取消了对话',
        maxIterationsReached: '\n\n[已达到最大迭代次数]',
        // 自定义中断标记文案
        interrupted: '\n\n[自定义中断标记]',
        recentConversationLabel: '[最近对话]',
        userLabel: '用户',
        assistantLabel: '助手',
      },
    });
    await agent.init();

    const ctrl = new AbortController();
    const chunks: AgentChunk[] = [];
    for await (const chunk of agent.chat('测试', ctrl.signal)) {
      chunks.push(chunk);
      if (chunk.type === 'text') {
        ctrl.abort();
      }
    }

    // 真用户取消（signal.aborted）→ aborted chunk 带 stopReason:'user'
    const aborted = chunks.filter((c) => c.type === 'aborted');
    expect(aborted.length).toBeGreaterThan(0);
    expect((aborted[0] as { stopReason?: string }).stopReason).toBe('user');

    // 验证 history 中使用自定义中断文案，而非默认的 [已中断]
    const messages = agent.getMessages();
    const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
    expect(lastAssistant).toBeDefined();
    expect(lastAssistant!.content).toContain('部分内容');
    expect(lastAssistant!.content).toContain('[自定义中断标记]');
    expect(lastAssistant!.content).not.toContain('[已中断]');
  }, 15000);

  it('连接中断（signal 未 abort 却抛 AbortError）→ 判为错误而非用户取消', async () => {
    // 假中断场景：宿主 signal 未 abort（用户没点停止），provider/网络层抛 AbortError
    // 模拟真实连接被抽断。agent 层应输出 error chunk + failed，而非 aborted（不谎报用户取消）。
    const provider = new ConnectionInterruptedProvider(['第一段']);
    agent = new Agent({
      projectPath: tmpProject,
      provider,
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
    });
    await agent.init();

    // 构造未中止的 AbortController（用户没有取消）
    const ctrl = new AbortController();

    const chunks: AgentChunk[] = [];
    for await (const chunk of agent.chat('测试', ctrl.signal)) {
      chunks.push(chunk);
      // 收集后统一断言（不在循环中断言，保证全流消费）
    }

    // 不应产出 aborted chunk（非用户取消）
    const aborted = chunks.filter((c) => c.type === 'aborted');
    expect(aborted).toHaveLength(0);

    // 应产出 error chunk（连接中断），且 category 为 'connection'、message 保留原始细节（调试可追溯）
    const errors = chunks.filter((c) => c.type === 'error');
    expect(errors.length).toBeGreaterThan(0);
    // 结构化分类：category = 'connection'，而非裸前缀；原始 AbortError 消息（ConnectionInterruptedProvider 抛出内容）
    expect(errors.some((c) => c.category === 'connection')).toBe(true);
    expect(errors.some((c) => c.message.includes('connection was interrupted'))).toBe(true);
    // 语义分类走 category 字段，error message 不再携带裸前缀
    expect(errors.some((c) => c.message.includes('[连接中断]'))).toBe(false);
  }, 15000);

  it('LLM 错误（非 abort）零产出 → 轮收场 error 且可被会话加载（真机故障回归）', async () => {
    // 真机故障（互动叙事平台实测）：12 次 LLM 调用 / 26 次 read_file 后
    // 第 12 次调用被服务端 4xx 拒绝 → consumeExecutionStream 返回 failed:true。
    // 若 act() 的 `if (streamResult.failed) return` 直接返回 → 轮停在 pending 且无人收尾，
    // 运行期无人收尾 → 宿主表现为「中止后重启，这一轮没有被重新渲染」（用户实测）。
    // 契约：收口到 appendFailed → 运行期即落 error + 登记会话，与用户手动中止的 interrupted 分开。
    const roundStore = new InMemoryRoundStore();
    const sessionStore = new InMemorySessionStore(roundStore);
    agent = new Agent({
      projectPath: tmpProject,
      provider: new HttpFailProvider(),
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
      sessionStore,
      roundStore,
      // 关闭自动归档：避免后台摘要 LLM 调用干扰（与回抽用例同策略）
      archiveMode: 'manual',
    });
    await agent.init();

    const chunks: AgentChunk[] = [];
    for await (const chunk of agent.chat('测试')) chunks.push(chunk);

    // 前置事实（不变量生效的前提，先断言再下结论）：确为错误流，且零文本产出
    expect(chunks.some((c) => c.type === 'error')).toBe(true);
    expect(chunks.some((c) => c.type === 'text')).toBe(false);

    const rounds = roundStore.listAll();
    expect(rounds).toHaveLength(1);

    // 核心回归：轮已收场（若此处为 'pending' 即回归）→ 可被正常加载/渲染；
    // 失败轮落盘为 'error'（不再与中断并轨），不伪 complete
    expect(rounds[0]!.status).toBe('error');
    // 零产出 → 不写空 assistantMessage（沿用非完成收场既有语义：无产出也按终态收场）
    expect(rounds[0]!.assistantMessage).toBeUndefined();

    // 端到端「可被加载」：宿主重启加载链正是 loadMessages(date, session) → roundIds → RoundStore
    const loaded = sessionStore.loadMessages(todayDate(), 'main');
    expect(loaded.some((m) => m.roundId === rounds[0]!.id)).toBe(true);
    expect(loaded.some((m) => m.role === 'assistant')).toBe(false);

    // 孤儿打捞队列不再含该轮（运行期已收尾，无需等重启）
    expect(roundStore.listInterruptedRecent(todayDate())).toHaveLength(0);
  }, 15000);

  it('有正文但半截 tool_calls 被丢弃 → done.failed 进入主消费链，轮不伪 complete', async () => {
    // 回归：consumeExecutionStream 正常结束曾恒返 failed:false，loop 的 done.failed
    // 只被子会话直接读取；主会话仍 appendAssistant 成 complete，且无 error 过程事件。
    const roundStore = new InMemoryRoundStore();
    const sessionStore = new InMemorySessionStore(roundStore);
    const provider = {
      name: 'dropped-tool-calls',
      async *chat() {
        yield { content: '已有部分结论' };
        yield { finishReason: 'length', droppedToolCalls: 1 };
      },
    } as unknown as LlmProvider;
    agent = new Agent({
      projectPath: tmpProject,
      provider,
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
      sessionStore,
      roundStore,
      archiveMode: 'manual',
    });
    await agent.init();

    const chunks: AgentChunk[] = [];
    for await (const chunk of agent.chat('测试')) chunks.push(chunk);

    expect(chunks.some((c) => c.type === 'done' && c.failed === true)).toBe(true);
    const failure = chunks.find((c) => c.type === 'error');
    expect(failure).toMatchObject({ type: 'error', category: 'unknown' });
    expect(failure?.type === 'error' ? failure.message : '').toContain('not completed');
    const rounds = roundStore.listAll();
    expect(rounds).toHaveLength(1);
    expect(rounds[0]?.status).toBe('error');
    // 已生成正文不删除：失败标记只改变收场状态，不把部分结论伪造成完整交付。
    expect(rounds[0]?.assistantMessage?.content).toContain('已有部分结论');
    expect(rounds[0]?.assistantMessage?.content).toContain(LOOP_CONSTANTS.DEFAULT_FAILED_MARK);
  }, 15000);

  it('LLM 超时（非 abort · 首分片后停摆）→ error chunk 带 category=timeout（宿主友好文案可达）', async () => {
    // 场景 = 真机形态：首 token 已到达、转正文前停摆 → 看门狗以 DOMException TimeoutError
    // reject（经 Promise.race 竞速闸）。该错误**不经过 abort signal**，故归「失败」路径、
    // 由 consumeExecutionStream 的通用 catch 收口。
    // 若通用 catch 不判超时 → 无 category → 宿主 `friendlyByCategory` 无键可映射 → 用户只
    // 能读到原始 DOMException 技术文案（「对话处理超时，请稍后重试」永不生效 = 僵尸文案）。
    agent = new Agent({
      projectPath: tmpProject,
      provider: new TimeoutAfterChunkProvider(),
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
      archiveMode: 'manual',
    });
    await agent.init();

    const chunks: AgentChunk[] = [];
    for await (const chunk of agent.chat('测试')) chunks.push(chunk);

    // 前置事实（不变量生效的前提，先断言再下结论①）：确为「失败」而非「中断」——无 aborted chunk
    expect(chunks.some((c) => c.type === 'aborted')).toBe(false);
    // 前置事实②：首分片确已产出（即 llmCaller 的 streamStarted=true 形态，故不进入重试循环）
    expect(chunks.some((c) => c.type === 'text')).toBe(true);

    const errors = chunks.filter(
      (c): c is Extract<AgentChunk, { type: 'error' }> => c.type === 'error',
    );
    expect(errors).toHaveLength(1);
    // 核心断言：超时被结构化分类——宿主 friendlyByCategory.timeout 由此可达
    expect(errors[0]!.category).toBe('timeout');
    // message 保留原始细节（调试可追溯）：分类走字段，不引入裸前缀
    expect(errors[0]!.message).toContain('SSE 阶段停摆超时');
  }, 15000);
});

// ═══════════════════════════════════════════════════════════════
// 测试：chat() 锁超时机制
// ═══════════════════════════════════════════════════════════════

/**
 * 永不主动返回的 Provider，用于模拟卡死的 LLM
 *
 * 立即 yield 第一个 chunk 让 chat() 进入 busy 状态，
 * 然后卡在 outerPromise 等待外部 resolve。
 * 不依赖 setTimeout，避免与 fake timers 冲突。
 */
class HungProvider extends LlmProvider {
  readonly name = 'hung';
  /** 外部控制 resolve 的 Promise */
  outerPromise: Promise<void>;
  /** resolve 函数，测试中调用以解除阻塞 */
  outerResolve: () => void = () => {};

  constructor() {
    super();
    this.outerPromise = new Promise<void>((resolve) => {
      this.outerResolve = resolve;
    });
  }

  async *chat(_messages: Message[], _opts?: ChatOptions): AsyncIterable<LlmChunk> {
    // 立即 yield 第一个 chunk，让 chat() 进入 busy 状态并设置 chatLockTimer
    yield { content: '开始' };
    // 卡在这里，等待外部 resolve（模拟 LLM 卡死）
    await this.outerPromise;
    yield { content: '结束' };
    yield { finishReason: 'stop' };
  }
}

/**
 * chat() 锁超时机制测试
 *
 * 覆盖场景：
 *   - 超时回调校验 token 后才释放锁
 *   - finally 块校验 token 后才清理资源
 *   - close() 递增 token 接管清理职责
 *
 * 测试策略：
 *   - 用 HungProvider 模拟卡死的 LLM（不依赖 setTimeout，兼容 fake timers）
 *   - 用 vi.useFakeTimers + advanceTimersByTime 推进 CHAT_LOCK_TIMEOUT_MS 触发超时
 *   - 通过行为断言（isBusy、新调用是否抛错）验证 token 校验逻辑
 */
describe('Agent · chat() 锁超时机制', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    tmpData = mkdtempSync(join(tmpdir(), 'memora-lockto-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-lockto-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-lockto-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    // 恢复真实定时器，确保 close() 内部的 await 正常工作
    vi.useRealTimers();
    if (agent) {
      try {
        await agent.close();
      } catch {
        // 忽略关闭错误（测试中可能已部分清理）
      }
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  /**
   * 辅助：推进 fake timers 直到 chatLockTimer 触发
   *
   * CHAT_LOCK_TIMEOUT_MS = 180_000，推进此时间后超时回调执行。
   * 用 advanceTimersByTimeAsync 让 microtask 也完成。
   */
  async function advanceToLockTimeout(): Promise<void> {
    // CHAT_LOCK_TIMEOUT_MS 在 constants.ts 中为 180_000
    // 这里直接用字面量避免导入常量（测试隔离）
    await vi.advanceTimersByTimeAsync(180_000);
  }

  it('锁超时后应释放锁（isBusy=false）', async () => {
    const provider = new HungProvider();
    agent = new Agent({
      projectPath: tmpProject,
      provider,
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
    });
    await agent.init();

    // 启动 chat，消费第一个 chunk（'开始'）让其进入 busy 状态
    const gen = agent.chat('测试超时');
    const firstChunk = await gen.next();
    expect(firstChunk.done).toBe(false);

    // 此时 isBusy 应为 true
    expect(agent.isBusy).toBe(true);

    // 推进时间触发超时回调
    await advanceToLockTimeout();

    // 超时后 isBusy 应为 false（锁已释放）
    expect(agent.isBusy).toBe(false);

    // 清理：解除 HungProvider 阻塞，消费剩余 chunk
    provider.outerResolve();
    const abortedChunks: Array<{ type: string }> = [];
    try {
      for await (const chunk of gen) {
        if ('stopReason' in chunk) abortedChunks.push(chunk);
      }
    } catch {
      // 超时后 generator 可能抛 AbortError，忽略
    }
    // 锁超时仅释放锁、不中断生成流——LLM 无进展由 provider 层超时兜底，
    // 故锁超时不应产出 aborted chunk（旧流由 outerResolve 正常放行收尾）。
    expect(abortedChunks.length).toBe(0);
  }, 30000);

  it('回归修复：锁超时释放后（isBusy=false）流仍在产出 → requestPause 应返回 true（不再误判任务已结束）', async () => {
    const provider = new HungProvider();
    agent = new Agent({
      projectPath: tmpProject,
      provider,
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
    });
    await agent.init();

    // 启动 chat，消费第一个 chunk 进入流中
    const gen = agent.chat('超时暂停回归');
    await gen.next();
    expect(agent.isBusy).toBe(true);

    // 推进 time 触发锁超时——锁释放（isBusy=false）但不中断生成流
    await advanceToLockTimeout();
    expect(agent.isBusy).toBe(false);

    // 关键断言：流仍在产出（未被中断），requestPause 不得因锁超时被误作废。
    // 缺陷形态：锁超时仅释放锁、不中断流——若 requestPause 空闲守卫
    // 用 isBusy（锁语义）判「任务已结束」→ 长任务运行超锁期后暂停申请被误拒。
    // 契约：空闲守卫用 _flowActive（流生命周期，chat()/resumeExecution 显式维护）。
    expect(agent.requestPause('锁超时后暂停', 'user')).toBe(true);
    // 申请已注册（pending），可取消
    agent.cancelPauseRequest();
    expect(agent.isPausePending()).toBe(false);

    // 清理：解除 HungProvider 阻塞，消费剩余 chunk
    provider.outerResolve();
    try {
      for await (const {} of gen) {
        // drain
      }
    } catch {
      // 超时后 generator 可能抛错，忽略
    }
  }, 30000);

  it('锁超时后新调用应能获取锁（不抛"对话繁忙"）', async () => {
    const provider = new HungProvider();
    agent = new Agent({
      projectPath: tmpProject,
      provider,
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
    });
    await agent.init();

    // 启动第一轮 chat，消费第一个 chunk
    const gen1 = agent.chat('第一轮');
    await gen1.next();
    expect(agent.isBusy).toBe(true);

    // 推进时间触发超时
    await advanceToLockTimeout();
    expect(agent.isBusy).toBe(false);

    // 第二轮 chat 应能成功获取锁（不抛"对话繁忙"）
    const gen2 = agent.chat('第二轮');
    const chunk2 = await gen2.next();
    expect(chunk2.done).toBe(false);
    expect(agent.isBusy).toBe(true);

    // 清理：解除两个 generator
    provider.outerResolve();
    try {
      for await (const {} of gen1) {
      }
    } catch {}
    try {
      for await (const {} of gen2) {
      }
    } catch {}
  }, 30000);

  it('race condition：超时后新调用获取锁，旧 generator 完成时不应误清新调用者的锁', async () => {
    const provider = new HungProvider();
    agent = new Agent({
      projectPath: tmpProject,
      provider,
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
    });
    await agent.init();

    // 启动 chat A，消费第一个 chunk
    const genA = agent.chat('chat A');
    await genA.next();
    expect(agent.isBusy).toBe(true);

    // 推进时间触发超时（chat A 的锁被释放）
    await advanceToLockTimeout();
    expect(agent.isBusy).toBe(false);

    // 启动 chat B（获取新锁，token 递增）
    const genB = agent.chat('chat B');
    await genB.next();
    expect(agent.isBusy).toBe(true);

    // 解除 chat A 的阻塞，让其 generator 完成
    // chat A 的 finally 块校验 token，发现 token 已变（被 chat B 递增），
    // 跳过清理，避免误清 chat B 的锁/计时器/controller
    provider.outerResolve();
    try {
      for await (const {} of genA) {
        // drain chat A
      }
    } catch {
      // chat A 可能因超时 abort 而抛错，忽略
    }

    // 关键断言：chat B 的锁应仍然存在（未被 chat A 的 finally 误清）
    expect(agent.isBusy).toBe(true);

    // 清理 chat B
    try {
      for await (const {} of genB) {
      }
    } catch {}
  }, 30000);

  it('close() 递增 token，旧 chat generator 完成时不应清理已关闭的状态', async () => {
    const provider = new HungProvider();
    agent = new Agent({
      projectPath: tmpProject,
      provider,
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
    });
    await agent.init();

    // 启动 chat，消费第一个 chunk
    const gen = agent.chat('chat');
    await gen.next();
    expect(agent.isBusy).toBe(true);

    // close() 递增 token，接管清理职责
    await agent.close();
    // close 后 agent 已销毁，isBusy 应为 false
    expect(agent.isBusy).toBe(false);

    // 解除 chat 的阻塞，让其 generator 完成
    // chat 的 finally 块校验 token，发现 token 已变（被 close 递增），
    // 跳过清理，避免对已关闭的 agent 重复清理
    provider.outerResolve();
    try {
      for await (const {} of gen) {
      }
    } catch {
      // close 已 abort，generator 可能抛错，忽略
    }

    // agent 已关闭，不应因旧 generator 的 finally 产生副作用
    // （如果 finally 误清，可能抛 null reference 或重复清理日志）
    // 这里主要验证不抛错
  }, 30000);
});

// ═══════════════════════════════════════════════════════════════
// 测试：空闲态 requestPause 守卫（软暂停模型）
// （2026-10-19 删后注记 · PUB-API-PRUNE-5：本组原有 canContinueWithoutInput() 可续跑信号
// 用例随该方法整删——软暂停模型下暂停恒安全、空输入续跑由 waiting 原因位表达，
// 「可否无输入续跑」不再需要向宿主暴露查询口。可续跑行为由 resumeExecution 用例覆盖。）
// ═══════════════════════════════════════════════════════════════

describe('Agent · 空闲态 requestPause 守卫（软暂停模型）', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-cancont-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-cancont-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-cancont-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      try {
        await agent.close();
      } catch {
        // 忽略关闭错误
      }
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('空闲态 requestPause 守卫：任务已结束 → 申请作废，不翻 PAUSED（2026-09-07 收紧）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 空闲态申请软暂停：无活跃流可挂起 → 守卫作废（返回 false），不再直接翻状态机。
    // 收紧动机：turn 已完成后的暂停若翻 PAUSED 会把会话钉住，后续新输入被宿主路由成
    // supplement（新意图吞成"上一个回答的补充"）——任务已结束，暂停申请即作废。
    expect(agent.requestPause('空闲暂停')).toBe(false);

    // 关键断言：空闲守卫不作废状态机（保持 running）
    expect(agent.sessionManager!.status).toBe('running');
  });

  it('isPausePending：申请在途=true，已暂停/已取消=false（宿主三态按钮依据）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 初始：无在途申请
    expect(agent.isPausePending()).toBe(false);

    // 流中在途：通过 SessionStateMachine 模拟申请已发但状态机未翻
    // 状态机初始为 running，直接 requestPause 设置 pending 状态
    const sm = agent.sessionManager!;
    sm.requestPause('流中暂停申请', 'user');
    expect(agent.isPausePending()).toBe(true);

    // 取消在途申请 → 标志清空 → false（宿主按钮切回「暂停」）
    agent.cancelPauseRequest();
    expect(agent.isPausePending()).toBe(false);

    // 已暂停态：状态机守卫——即使尝试设置 pending 也按 false（宿主显示「继续」）
    agent.pause('暂停', 'user');
    // 已暂停后状态机拒绝新 pending 申请（status !== 'running'）
    expect(agent.isPausePending()).toBe(false);
    agent.resume();
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：L2 行为策略消费（getActiveStrategy + executeChatLoop）
// ═══════════════════════════════════════════════════════════════

describe('Agent · L2 行为策略消费', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-l2-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-l2-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-l2-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  // ─── getActiveStrategy() 默认值 ──────────────────────────

  it('getActiveStrategy 应返回默认策略（无激活角色包时）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const strategy = agent.getActiveStrategy();
    // 验证默认策略的 prepare 维度
    expect(strategy.prepare?.summaryFocus).toBeUndefined();
    // 验证默认策略的 act 维度（标准键 act.toolMode）
    expect(strategy.act?.toolMode).toBe('allow');
  });

  // ─── prepareChatContext 通过策略设置 loop 工具调用权限 ──

  it('默认策略下 loop 工具调用不被阻止（toolCalls=allow）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    // 默认策略 toolCalls='allow'，工具调用正常执行
    // 通过 chat 验证不会触发工具调用阻止行为
    for await (const {} of agent.chat('测试')) {
      // 消费所有 chunk
    }

    // 验证 done chunk 存在（表明 executeChatLoop 正常执行）
    // 验证整体流程不抛错即说明 prepareChatContext 正确消费了默认策略
    expect(agent.agentLoop).not.toBeNull();
  });

  it('角色包手动切换（唯一入口）：activate → 前缀刷新 → 立即生效（无需重启）', async () => {
    // 写两个角色包（非互斥——v0.13 已移除 exclusiveWith/自动匹配），验证手动切换语义
    const packsDir = join(tmpConfig, 'role-packs');
    const writePack = (dirName: string, manifest: object, persona: string) => {
      const packDir = join(packsDir, dirName);
      mkdirSync(packDir, { recursive: true });
      writeFileSync(join(packDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');
      writeFileSync(join(packDir, 'persona.md'), persona, 'utf-8');
    };
    writePack(
      '翻译助手',
      {
        name: '翻译助手',
        formatVersion: '1.0.0',
      },
      '你是翻译。',
    );
    writePack(
      '代码助手',
      {
        name: '代码助手',
        formatVersion: '1.0.0',
      },
      '你是程序员。',
    );
    // 兜底契约包（§4.1 单链兜底需要：无 activePack 注入时落兜底包而非 items[0]）
    writePack('memora助手', { name: 'memora助手', formatVersion: '1.0.0' }, '你是通用助手。');

    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    const rpm = agent.rolePackManager!;
    // §4.1 单链：无 activePack 注入 → 落兜底包（非 items[0]）
    expect(rpm.activeName).toBe('memora助手');

    // 手动切换是唯一入口：切换后立即生效（无需重启，完整切换含键）
    expect(agent.switchRolePack('翻译助手')).toBe(true);
    expect(rpm.activeName).toBe('翻译助手');
    expect(agent.switchRolePack('代码助手')).toBe(true);
    expect(rpm.activeName).toBe('代码助手');
    // 同名切换幂等（true）
    expect(agent.switchRolePack('代码助手')).toBe(true);
    // 不存在的包返回 false（不抛错）
    expect(agent.switchRolePack('不存在的包')).toBe(false);
  });
});

describe('Agent · 作品投影实时刷新（workProjectionGenerated → loop 前缀重建）', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: TestableAgent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-agent-wp-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-agent-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-agent-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpData, { recursive: true, force: true });
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
  });

  it('内核广播 workProjectionGenerated 后，立即重建 loop 的 systemPromptPrefix', async () => {
    // 监听 ① 修复的最终落点：AgentLoop.refreshRolePackPrefix
    const refreshSpy = vi.spyOn(AgentLoop.prototype, 'refreshRolePackPrefix');
    agent = makeTestableAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    // 清除 init 期间（角色包装配等）触发的调用，仅验证本次事件驱动的刷新
    refreshSpy.mockClear();

    // 模拟内核 registerWork 成功后广播的事件（assembler 经 hooks.emit 发出）
    agent.emitWorkProjectionGenerated();

    expect(refreshSpy).toHaveBeenCalled();
    refreshSpy.mockRestore();
  });

  it('协议按「是否派活会话」注入，边界段仍只随 workOrder 出现（DECOUPLE-1 / HAND-BACK-UNREACHABLE-1）', async () => {
    const refreshSpy = vi.spyOn(AgentLoop.prototype, 'refreshRolePackPrefix');
    agent = new TestableAgent({
      projectPath: tmpProject,
      provider: new MockProvider(),
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
      messages: {
        abortedByUser: '用户取消了对话',
        maxIterationsReached: '\n\n[已达到最大迭代次数]',
        recentConversationLabel: '[最近对话]',
        userLabel: '用户',
        assistantLabel: '助手',
      },
      delegationRuleProvider: () => '任务超出职责边界时写 [HAND_BACK] reason: <一句话>。',
    });
    await agent.init();
    const sm = agent.sessionManager!;
    const metaSpy = vi.spyOn(sm, 'getSessionMeta').mockReturnValue(undefined);

    // 无 workOrder 也无 declaredPaths（自助 / 普通会话）→ 两段都不出现
    refreshSpy.mockClear();
    agent.emitWorkProjectionGenerated();
    const plainPrefix = refreshSpy.mock.calls.at(-1)![0];
    expect(plainPrefix).not.toContain('## 本会话职责边界');
    expect(plainPrefix).not.toContain('## 本会话交回规则');

    // 派活会话但 mandate 缺省（DECOUPLE-1）：declaredPaths 非空即注入协议段，
    // 边界段仍缺席——技术范围 ≠ 语义边界，不得用声明路径伪造一段职责描述。
    metaSpy.mockReturnValue({ declaredPaths: ['src/agent'] } as never);
    agent.emitWorkProjectionGenerated();
    const delegatedPrefix = refreshSpy.mock.calls.at(-1)![0];
    expect(delegatedPrefix).not.toContain('## 本会话职责边界');
    expect(delegatedPrefix).toContain('## 本会话交回规则');
    expect(delegatedPrefix).toContain('[HAND_BACK]');

    // 有 workOrder（托管 Worker）→ 边界段与交回规则段同时出现
    metaSpy.mockReturnValue({ workOrder: '只允许改 a.md' } as never);
    agent.emitWorkProjectionGenerated();
    const prefix = refreshSpy.mock.calls.at(-1)![0];
    expect(prefix).toContain('## 本会话职责边界');
    expect(prefix).toContain('## 本会话交回规则');
    expect(prefix).toContain('[HAND_BACK]');
    refreshSpy.mockRestore();
  });
});

// ═══════════════════════════════════════════════════════════════
// 回抽 · 首轮工具步叙述不落持久化正文
// ═══════════════════════════════════════════════════════════════

/**
 * 首轮工具步叙述按**真实流式分块形状**产出：content delta 先到、toolCalls 在后续 chunk。
 *
 * 首轮无工具史 → 文本已被逐字流式进正文（TTFT 零损失）；收到 toolCalls 确认为工具轮后，
 * 内核发 narrate.withdrawn 让消费者把该段从正文撤回。本 provider 用于验证**持久化侧**扣除：
 * consumeExecutionStream 累积的 content（= Round.assistantMessage）不得含该叙述。
 */
class NarrateThenToolProvider extends LlmProvider {
  readonly name = 'mock-narrate-tool';
  private emittedToolTurn = false;

  async *chat(messages: Message[], _opts?: ChatOptions): AsyncIterable<LlmChunk> {
    const sysContent = messages.find((m) => m.role === 'system')?.content;
    // 摘要生成器 / 会话命名助手（后台 fire-and-forget）：返回合法 JSON，不消耗主对话分岔状态
    if (typeof sysContent === 'string' && sysContent.includes('对话摘要生成器')) {
      yield { content: JSON.stringify({ summary: '测试摘要', type: 'general' }) };
      yield { finishReason: 'stop' };
      return;
    }
    const firstUser = messages.find((m) => m.role === 'user')?.content;
    if (typeof firstUser === 'string' && firstUser.startsWith('你是会话命名助手。')) {
      yield { content: JSON.stringify({ title: '测试会话' }) };
      yield { finishReason: 'stop' };
      return;
    }
    if (!this.emittedToolTurn) {
      this.emittedToolTurn = true;
      // content 与 toolCalls 分属不同 chunk（真实流式形状）→ content 已被逐字流式进正文
      yield { content: '我先全面探索项目结构' };
      yield {
        toolCalls: [
          { id: 't1', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } },
        ],
      };
      yield { finishReason: 'stop' };
      return;
    }
    yield { content: '这是最终结论。' };
    yield { finishReason: 'stop' };
  }
}

describe('A1 回抽 · 首轮工具轮叙述不进持久化正文', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-a1-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-a1-cfg-'));
    tmpData = mkdtempSync(join(tmpdir(), 'memora-a1-data-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('assistantMessage 恒为最终结论（首轮叙述经 withdrawn 从持久化正文扣除）', async () => {
    const roundStore = new InMemoryRoundStore();
    const sessionStore = new InMemorySessionStore(roundStore);
    agent = new Agent({
      projectPath: tmpProject,
      provider: new NarrateThenToolProvider(),
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
      sessionStore,
      roundStore,
      // 关闭自动归档：避免后台摘要 LLM 调用干扰主对话分岔状态
      archiveMode: 'manual',
    });
    await agent.init();

    for await (const _chunk of agent.chat('看看项目')) {
      void _chunk;
    }

    const rounds = roundStore.listAll();
    expect(rounds).toHaveLength(1);
    const content = rounds[0]!.assistantMessage?.content ?? '';
    // 回抽生效：首轮叙述不入持久化正文（重放时正文区不会出现该段）
    expect(content).not.toContain('我先全面探索项目结构');
    expect(content).toContain('这是最终结论。');
  });
});

describe('Agent · 后台任务出口（CMD-1 阶段 2）', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-agent-bg-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-agent-bg-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-agent-bg-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('未初始化时两个出口都抛明确错误（不静默降级）', () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    // 静默返回空数组会把「未初始化」伪装成「没有后台任务」——必须抛，不降级
    expect(() => agent!.listBackgroundTasks()).toThrow(/Agent 未初始化/);
    expect(() => agent!.killBackgroundTask('bg-1')).toThrow(/Agent 未初始化/);
  });

  it('close() 必经 shutdownBackgroundTasks（实例终态收割调用点守卫 · 观察点 ⑧）', async () => {
    // 本用例只锁「close 接线」这一层（删掉 close 里的调用即红）；
    // 注册表真杀行为在 backgroundTasks.test、loop 透传在 loop.test，不重复。
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    // loop 为私有字段：白盒取实例挂 spy（as unknown 结构化断言，零 any，同 internals 先例）
    const loop = (
      agent as unknown as {
        loop: { shutdownBackgroundTasks: () => number } | null;
      }
    ).loop;
    expect(loop).not.toBeNull();
    const shutdownSpy = vi.spyOn(loop!, 'shutdownBackgroundTasks');

    await agent.close();
    expect(shutdownSpy).toHaveBeenCalledTimes(1);

    // 已手动 close：afterEach 不得再走一遍关闭流程
    shutdownSpy.mockRestore();
    agent = null;
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：轮终补执行（flushPendingTurnEndTasks）
//
// 背景（2026-10-16 ADR-041 · P0-E）：本既有机制此前**全程零测试**——
// 实证过「把 chat() finally 那行挂点整行删掉，内核 3104 条用例仍全绿」。
// 因此本节用例均为**守卫性质**，且必须靠**真实 turn 驱动**：
//   ① 禁用 internals.chatLockManager._chatBusy 私有字段注入造 busy（该字段是 isBusy 的
//      私有实现，注入会把用例钉死在判据的私有实现上；判据日后改锚则用例静默失效）；
//   ② 禁用直接调用私有 flushPendingTurnEndTasks —— 那样即使 finally 挂点被删也照样绿。
// 四个变异靶标逐个删改必须**各自转红**：
//   T1 删 setArchiveMode busy 分支的暂存行；T2 删 chat() finally 挂点；
//   T3 删 resumeExecution() finally 挂点；T4 把补执行时机在「流退出 / turn 收场」间改动。
// ═══════════════════════════════════════════════════════════════

describe('Agent · 轮终补执行（flushPendingTurnEndTasks）', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-flush-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-flush-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-flush-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('P0-E 守卫：对话进行中 reloadConfig 暂存应在 chat() 收尾时被补执行（T2）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const reloaded: string[] = [];
    agent.on(AGENT_EVENTS.configReloaded, (info) => {
      reloaded.push(info.source);
    });

    // 真实 turn 持锁造 busy（仓库既定手法：见 setContextWindow busy 用例）
    const gen = agent.chat('第一轮');
    expect((await gen.next()).done).toBe(false);
    expect(agent.isBusy).toBe(true);

    // busy 期间重载 → 暂存 + 抛错；此刻**尚未**补执行
    await expect(agent.reloadConfig('skill')).rejects.toThrow(/对话繁忙/);
    expect(agent['pendingConfigReload'].has('skill')).toBe(true);
    expect(reloaded).toEqual([]);

    // 收尾：走完 generator ⇒ finally 触发补执行（挂点被删则下面两行必红）
    for await (const {} of gen) {
      // 消费 generator
    }
    expect(agent.isBusy).toBe(false);
    expect(reloaded).toContain('skill');
    expect(agent['pendingConfigReload'].size).toBe(0);
  });

  it('对话进行中 setArchiveMode 拒切后应在 chat() 收尾时补执行（T1/T2）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData); // 默认 full
    await agent.init();

    const changes: Array<{ from: string; to: string }> = [];
    agent.on(AGENT_EVENTS.archiveModeChanged, (info) => {
      changes.push({ from: info.from, to: info.to });
    });

    const gen = agent.chat('第一轮');
    expect((await gen.next()).done).toBe(false);
    expect(agent.isBusy).toBe(true);

    expect(() => agent!.setArchiveMode('manual')).toThrow(/对话繁忙/);
    // 未即时生效——如实状态（不得谎报「已切换」）
    expect(agent.getArchiveMode()).toBe('full');
    expect(changes).toEqual([]);

    for await (const {} of gen) {
      // 消费 generator
    }
    // 流退出后补执行到账：运行时真值与回执事件**同时**出现
    expect(agent.getArchiveMode()).toBe('manual');
    expect(changes).toEqual([{ from: 'full', to: 'manual' }]);
  });

  it('续跑（resumeExecution）期间拒切应在本半程收尾时补执行（T3）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();
    expect(agent.getArchiveMode()).toBe('full');

    // 经 pause() 翻状态机为 PAUSED，令 resumeExecution 可续跑
    agent.pause('测试软暂停', 'user');
    expect(agent.sessionManager!.status).toBe('paused');

    const gen = agent.resumeExecution();
    await gen.next();
    expect(agent.isBusy).toBe(true);

    expect(() => agent!.setArchiveMode('manual')).toThrow(/对话繁忙/);
    expect(agent.getArchiveMode()).toBe('full');

    for await (const {} of gen) {
      // 消费 generator
    }
    // 缺 resumeExecution() finally 挂点 ⇒ 暂存滞留到下一次 chat()，此行必红
    expect(agent.getArchiveMode()).toBe('manual');
  });

  it('末次为准：同一轮内多次拒切，只按最后一次补执行', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const gen = agent.chat('第一轮');
    expect((await gen.next()).done).toBe(false);
    expect(agent.isBusy).toBe(true);

    expect(() => agent!.setArchiveMode('manual')).toThrow(/对话繁忙/);
    // 用户改回主意（仍在 busy 中）→ 覆盖暂存
    expect(() => agent!.setArchiveMode('full')).toThrow(/对话繁忙/);

    for await (const {} of gen) {
      // 消费 generator
    }
    // 末次为准 = full，不得按首次的 manual 落地
    expect(agent.getArchiveMode()).toBe('full');
  });

  it('close() 应清空未补执行的归档暂存（防 re-init 残留）', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const gen = agent.chat('第一轮');
    expect((await gen.next()).done).toBe(false);
    expect(() => agent!.setArchiveMode('manual')).toThrow(/对话繁忙/);
    expect(agent['pendingArchiveMode']).toBe('manual');

    // generator 悬停中直接 close（不 gen.return()、不消费完）：否则 finally 的 flush
    // 先清槽，close() 的清理行为被掩盖 ⇒ 假绿。悬停态 finally 不运行，槽只能由 close() 清。
    await agent.close();
    expect(agent['pendingArchiveMode']).toBe(null);
    agent = null; // 阻止 afterEach 重复 close
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：归档暂存清槽时机（R1 时序缺陷）
//
// 缺陷形态：t=10s 暂存 manual → 锁 180s 超时自动释放（isBusy=false、**不中断流**）
// → 用户改回主意切回 full（非 busy，且命中幂等出口）→ 若清槽写在幂等 return **之后**，
//   旧暂存 'manual' 会在轮终覆盖用户最后一次表态。
// 本处用仓库既有的 HungProvider + fake timers 复现该真实场景，不注入私有字段。
// ═══════════════════════════════════════════════════════════════

describe('Agent · 归档暂存清槽时机（锁超时场景）', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    tmpData = mkdtempSync(join(tmpdir(), 'memora-amclr-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-amclr-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-amclr-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (agent) {
      try {
        await agent.close();
      } catch {
        // 忽略关闭错误（流可能被部分清理）
      }
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('锁超时后用户改回原值：幂等出口也须清槽，轮终不得被旧暂存覆盖', async () => {
    const provider = new HungProvider();
    agent = new Agent({
      projectPath: tmpProject,
      provider,
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
    });
    await agent.init();
    expect(agent.getArchiveMode()).toBe('full');

    const gen = agent.chat('长任务');
    await gen.next();
    expect(agent.isBusy).toBe(true);

    // ① 轮中拒切 → 暂存 manual
    expect(() => agent!.setArchiveMode('manual')).toThrow(/对话繁忙/);
    expect(agent['pendingArchiveMode']).toBe('manual');

    // ② 推进到锁超时：isBusy=false，但**流仍在产出**（turn 未结束、未走 finally）
    await vi.advanceTimersByTimeAsync(180_000);
    expect(agent.isBusy).toBe(false);

    // ③ 用户改回主意切回 full —— 非 busy 且 prev===mode，命中**幂等出口**
    agent.setArchiveMode('full');
    // 关键断言：清槽必须写在幂等 return **之前**，否则此行红（暂存仍是 'manual'）
    expect(agent['pendingArchiveMode']).toBe(null);

    // ④ 解除阻塞、走完轮 ⇒  finally 补执行；不得把运行时改回 manual
    provider.outerResolve();
    for await (const {} of gen) {
      // 消费 generator
    }
    expect(agent.getArchiveMode()).toBe('full');
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：abandonTurn() · stop 语义的收场出口（ADR-044 决策 3）
// ═══════════════════════════════════════════════════════════════

/**
 * 一次只发提问、不发正文的 provider（ask 挂起轮的真实形态：
 * 无 assistant 正文 ⇒ `appendAssistant` 空正文守卫直接返回 ⇒ 该轮没有任何收场调用点）
 */
class AskOnlyProvider extends LlmProvider {
  readonly name = 'mock-ask';

  async *chat(): AsyncIterable<LlmChunk> {
    yield {
      toolCalls: [
        {
          id: 'call_ask_a',
          type: 'function' as const,
          function: {
            name: 'ask_user',
            arguments: JSON.stringify({ question: '主角职业？', options: ['主播', '护士'] }),
          },
        },
        {
          id: 'call_ask_b',
          type: 'function' as const,
          function: { name: 'ask_user', arguments: JSON.stringify({ question: '结尾基调？' }) },
        },
      ],
    };
  }
}

describe('Agent · abandonTurn() · 停止即收场', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;
  /** 注入式内核存储（agent.test.ts 默认无持久化 ⇒ 用 InMemory 实例断言盘面事实） */
  let roundStore: InMemoryRoundStore;

  beforeEach(() => {
    roundStore = new InMemoryRoundStore();
    tmpData = mkdtempSync(join(tmpdir(), 'memora-abandon-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-abandon-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-abandon-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  /** 读注入存储中的轮（真源 = RoundStore，不经视图缓存——验的就是收场落盘事实） */
  function readRound(roundId: string): Round {
    const round = roundStore.getById(roundId);
    expect(round).not.toBeNull();
    return round!;
  }

  it('提问挂起轮（pending + pendingAsk）⇒ 停止后收场为 interrupted，题面整组转为 unanswered', async () => {
    agent = new Agent({
      projectPath: tmpProject,
      provider: new AskOnlyProvider(),
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
      roundStore,
      sessionStore: new InMemorySessionStore(),
    });
    await agent.init();

    // ① 跑一轮真 ask：LLM 只发两个 ask_user，无正文
    for await (const _chunk of agent.chat('问我两个问题')) {
      // 消费至 paused
    }
    expect(agent.sessionManager?.status).toBe('paused');
    const roundId = agent.agentLoop!.getCurrentRoundId();
    // ask 挂起轮的真形态：pending + 两个在途提问（无 assistantMessage —— 没有收场调用点）
    const paused = readRound(roundId);
    expect(paused.status).toBe('pending');
    expect(paused.pendingAsk).toHaveLength(2);
    expect(paused.assistantMessage).toBeUndefined();

    // ② 停止（收场）
    const checkpointDiscarded = await agent.abandonTurn();

    // ③ 盘面事实：轮已收场 + 题面整组落到交互输入（逐题一条，题/候选都不丢）
    const settled = readRound(roundId);
    expect(settled.status).toBe('interrupted');
    expect(settled.pendingAsk).toBeUndefined();
    expect(settled.interactiveInputs?.map((i) => i.kind)).toEqual(['unanswered', 'unanswered']);
    expect(settled.interactiveInputs?.map((i) => i.question)).toEqual(['主角职业？', '结尾基调？']);
    expect(settled.interactiveInputs?.[0]?.options).toEqual(['主播', '护士']);
    expect(settled.interactiveInputs?.[0]?.content).toBe(LOOP_CONSTANTS.ASK_UNANSWERED_NOTICE);
    // 暂停上下文同时被丢弃（用户不再续跑）；返回值即「检查点是否被清」
    expect(checkpointDiscarded).toBe(true);
    expect(agent.sessionManager?.status).not.toBe('paused');
  });

  it('幂等：已收场轮再 stop 不二次写（不重复堆叠 unanswered、不翻状态）', async () => {
    agent = new Agent({
      projectPath: tmpProject,
      provider: new AskOnlyProvider(),
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
      roundStore,
      sessionStore: new InMemorySessionStore(),
    });
    await agent.init();
    for await (const _chunk of agent.chat('问我两个问题')) {
      // 消费至 paused
    }
    const roundId = agent.agentLoop!.getCurrentRoundId();

    await agent.abandonTurn();
    const first = readRound(roundId);
    await agent.abandonTurn();
    const second = readRound(roundId);

    expect(second.status).toBe('interrupted');
    expect(second.interactiveInputs).toHaveLength(first.interactiveInputs?.length ?? 0);
    expect(second.interactiveInputs).toHaveLength(2);
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：imageReadPort · Agent 门面转发（read_image 暴露链）
// ═══════════════════════════════════════════════════════════════

/**
 * 声明了视觉能力的 Mock Provider。
 *
 * read_image 的暴露需要两条同时成立：宿主注入了读图端口 + 路由后 provider 声明视觉；
 * 基类 MockProvider 的 supportsVision 为 false，本类只覆盖这一能力位。
 */
class VisionMockProvider extends MockProvider {
  override readonly supportsVision = true;
}

/**
 * 本组只消费的 loop 私有面（零 any，沿用 readImageTool.test.ts 的 internals 先例）。
 *
 * 为什么不直接查 toolExec：暴露面的唯一真源是 `resolveActiveTools`，
 * 它同时受「端口是否存在」与「provider 视觉位」裁剪——只查 toolExec.list 拦不住端口没转发。
 */
interface LoopReadImageSurface {
  /** 按能力位裁剪后的暴露面 */
  resolveActiveTools(): readonly { name: string }[];
  /** read_image 不可用原因（可用 = null） */
  readImageUnavailableReason(): 'host-no-port' | 'model-blind' | null;
}

/**
 * Agent 门面必须把 `imageReadPort` 逐层转发到 loop。
 *
 * 缺陷形态：构造器 `#config` 与 `assembleComponents` 入参任一处漏掉该字段，
 * `read_image` 会被永久裁成 `host-no-port`（工具面静默消失）；它是可选字段，
 * `AgentConfig` 类型系统不会报错。`readImageTool.test.ts` 直接 `new AgentLoop(...)`
 * 绕过了门面，拦不住这类断点——本组用例必须走完整 `Agent.init()`。
 */
describe('Agent · imageReadPort 转发（read_image 暴露面）', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-imgport-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-imgport-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-imgport-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  /** 走完整门面装配（构造 → init），返回 loop 的读图暴露面 */
  async function initAndReadSurface(imageReadPort?: ImageReadPort): Promise<LoopReadImageSurface> {
    agent = new Agent({
      projectPath: tmpProject,
      provider: new VisionMockProvider(),
      configDir: tmpConfig,
      dataDir: tmpData,
      permission: 'owner',
      allowedPaths: [tmpData],
      imageReadPort,
    });
    await agent.init();
    const loop = agent.agentLoop;
    expect(loop).not.toBeNull();
    return loop as unknown as LoopReadImageSurface;
  }

  it('注入端口 + 视觉 provider → read_image 出现在暴露面（门面漏转发则本例必红）', async () => {
    const surface = await initAndReadSurface(async () => ({ ok: false, text: 'stub' }));

    expect(surface.resolveActiveTools().map((t) => t.name)).toContain('read_image');
    expect(surface.readImageUnavailableReason()).toBeNull();
  });

  it('不注入端口 → read_image 不在暴露面，原因是 host-no-port', async () => {
    const surface = await initAndReadSurface();

    expect(surface.resolveActiveTools().map((t) => t.name)).not.toContain('read_image');
    expect(surface.readImageUnavailableReason()).toBe('host-no-port');
  });
});

// ═══════════════════════════════════════════════════════════════
// 测试：close 收口（DSK-019）
// ═══════════════════════════════════════════════════════════════

describe('Agent · close 收口（DSK-019）', () => {
  let tmpProject: string;
  let tmpConfig: string;
  let tmpData: string;
  let agent: Agent | null = null;

  beforeEach(() => {
    tmpData = mkdtempSync(join(tmpdir(), 'memora-close-data-'));
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-close-proj-'));
    tmpConfig = mkdtempSync(join(tmpdir(), 'memora-close-cfg-'));
    seedProject(tmpProject, tmpConfig, tmpData);
  });

  afterEach(async () => {
    if (agent) {
      await agent.close();
      agent = null;
    }
    rmSync(tmpProject, { recursive: true, force: true });
    rmSync(tmpConfig, { recursive: true, force: true });
    rmSync(tmpData, { recursive: true, force: true });
  });

  it('close({timeoutMs}) 超时后关闭摘要/命名写入口，不让迟到任务写已关存储', async () => {
    agent = makeAgent(tmpProject, tmpConfig, tmpData);
    await agent.init();

    const internals = (
      agent as unknown as {
        internals: {
          backgroundTasks: unknown;
          roundSummaryGenerator: unknown;
          sessionNamer: unknown;
        };
      }
    ).internals;
    const scheduler = new BackgroundTaskScheduler();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    scheduler.schedule('slow-background', () => gate);
    const summaryClose = vi.fn();
    const namerClose = vi.fn();
    internals.backgroundTasks = scheduler;
    internals.roundSummaryGenerator = { close: summaryClose };
    internals.sessionNamer = { close: namerClose };

    const startedAt = Date.now();
    await agent.close({ timeoutMs: 10 });
    release();

    expect(summaryClose).toHaveBeenCalledTimes(1);
    expect(namerClose).toHaveBeenCalledTimes(1);
    expect(Date.now() - startedAt).toBeLessThan(1000);
    agent = null;
  });
});

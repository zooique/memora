/**
 * 消息历史单元测试
 *
 * 覆盖：
 *   - switchSession 切换会话
 *   - appendUser / appendAssistant 消息追加
 *   - listAllSessions 返回空数组
 *   - registerPendingArchive / awaitPendingArchives
 */
import { describe, it, expect, vi } from 'vitest';
import { MessageHistory } from '@/agent/messageHistory.js';
import { LOOP_CONSTANTS } from '@/agent/constants.js';
import { ASK_TIMEOUT_NOTICE } from '@/agent/seed/orchestrator.js';
import { InMemoryRoundStore } from '@/memory/inMemoryRoundStore.js';
import { InMemorySessionStore } from '@/memory/inMemorySessionStore.js';
import { generateRoundId } from '@/memory/roundStore.js';
import type { RoundMessage, Round } from '@/memory/roundStore.js';
import type { SessionMessage } from '@/memory/sessionStore.js';
import { todayDate } from '@/utils/time.js';

describe('MessageHistory · 基本操作', () => {
  it('构造函数应初始化默认日期和会话', () => {
    const history = new MessageHistory();
    expect(history.session).toBe('main');
    expect(history.currentSessionName).toContain('main');
  });

  it('构造函数应接受自定义初始日期和会话', () => {
    const history = new MessageHistory(undefined, '2026-06-01', 'custom-session');
    expect(history.session).toBe('custom-session');
    expect(history.currentSessionName).toBe('2026-06-01-custom-session');
  });

  it('switchSession 应更新当前会话', () => {
    const history = new MessageHistory();
    const newName = history.switchSession('new-session');
    expect(history.session).toBe('new-session');
    expect(newName).toContain('new-session');
  });

  it('appendUser 不应抛错', async () => {
    const history = new MessageHistory();
    await expect(history.appendUser('你好')).resolves.toBe('ok');
  });

  it('appendAssistant 不应抛错', async () => {
    const history = new MessageHistory();
    await expect(history.appendAssistant('你好')).resolves.toBeUndefined();
  });

  it('appendAssistant 空内容应跳过', async () => {
    const history = new MessageHistory();
    await expect(history.appendAssistant('')).resolves.toBeUndefined();
    await expect(history.appendAssistant('   ')).resolves.toBeUndefined();
  });

  it('跨天追加不漂移：currentDateValue 保持会话锚定日期（延续会话，不自动新建）', async () => {
    // round-based 单一模型下，append 不写 legacy 扁平列表；会话日期锚点由
    // 构造/loadSessionMessages/forkSession 决定，绝不随输入漂移到"今天"（
    // 剪枝「跨天自动新建」残留：跨天继续对话 = 延续当前会话，用户显式新建才切会话）
    const mockStore = {
      loadMessages: () => [],
      listSessions: () => [],
      getRoundIds: () => [],
      setRoundIds: () => {},
      appendRoundId: () => {},
      appendRoundIds: () => {},
      createSession: () => {},
      deleteSession: () => {},
      getSessionMeta: () => undefined,
      updateSessionMeta: () => {},
      listSessionMetas: () => [],
    };
    // 构造一个"昨天"的初始化日期，模拟跨日后继续同一会话
    const history = new MessageHistory(mockStore, '2000-01-01', 'main');
    expect(history.currentDateValue).toBe('2000-01-01');

    await history.appendUser('跨日后继续对话');
    // 会话日期锚点保持不变：跨天 = 延续「昨天-main」，不漂移到今天自动新建
    expect(history.currentDateValue).toBe('2000-01-01');
    expect(history.currentSessionName).toBe('2000-01-01-main');

    await history.appendAssistant('继续回复');
    expect(history.currentDateValue).toBe('2000-01-01');
    expect(history.currentSessionName).toBe('2000-01-01-main');
  });
});

describe('MessageHistory · listAllSessions', () => {
  it('应返回空数组', async () => {
    const history = new MessageHistory();
    const sessions = await history.listAllSessions();
    expect(sessions).toEqual([]);
  });
});

describe('MessageHistory · loadSessionMessages', () => {
  it('应返回空数组并更新当前会话', async () => {
    const history = new MessageHistory();
    const messages = await history.loadSessionMessages('2026-06-01', 'old-session');
    expect(messages).toEqual([]);
    // 应更新当前会话为请求的会话
    expect(history.session).toBe('old-session');
  });
});

describe('MessageHistory · appendEvidence（裁决证据挂载）', () => {
  /** 构造带 InMemory 双存储的 history（镜像 roundRefLifecycle 先例） */
  function createRoundBackedHistory(): { history: MessageHistory; roundStore: InMemoryRoundStore } {
    const roundStore = new InMemoryRoundStore();
    const sessionStore = new InMemorySessionStore();
    const history = new MessageHistory(sessionStore, todayDate(), 'main', roundStore);
    sessionStore.createSession({
      sessionId: history.currentSessionName,
      messageCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    return { history, roundStore };
  }

  it('派发归属随轮落盘：给了就写、不给就不写（缺省 = 老数据读路径）', async () => {
    const { history, roundStore } = createRoundBackedHistory();

    // 派发（send_to_session）：创建者 + 动作类型
    const delegated = generateRoundId();
    await history.appendUser('派发过来的活', delegated, {
      origin: 'hosted',
      dispatchedBy: { from: '2000-01-01-creator', via: 'delegate' },
    });
    expect(roundStore.getById(delegated)?.dispatchedBy).toEqual({
      from: '2000-01-01-creator',
      via: 'delegate',
    });

    // 助手开会话的首句：同一字段，动作类型不同 ⇒ 盘上两种来源可分辨
    const created = generateRoundId();
    await history.appendUser('助手开的新会话首句', created, {
      origin: 'hosted',
      dispatchedBy: { from: '2000-01-01-creator', via: 'create' },
    });
    expect(roundStore.getById(created)?.dispatchedBy?.via).toBe('create');

    // 用户自己打的字：不传就不写（老轮同理：读侧拿到 undefined，不猜创建者）
    const plain = generateRoundId();
    await history.appendUser('用户自己打的字', plain);
    expect(roundStore.getById(plain)).not.toHaveProperty('dispatchedBy');
  });

  it('证据挂在在途轮且随收场保留（pendingRounds 同步——漏同步则收场以旧对象覆盖即丢证据）', async () => {
    const { history, roundStore } = createRoundBackedHistory();
    const roundId = generateRoundId();
    await history.appendUser('问题', roundId);
    await history.appendEvidence(roundId, {
      type: 'empty_response',
      ts: new Date().toISOString(),
      meetingRound: true,
      payload: { iteration: 1, thinkingChars: 0, attempts: 3 },
    });
    await history.appendEvidence(roundId, {
      type: 'ledger_stub_echo',
      ts: new Date().toISOString(),
      meetingRound: false,
      payload: {
        path: 'docs/a.md',
        coverage: { coverStart: 1, coverEnd: 3, totalLines: 10 },
        request: {},
      },
    });
    await history.appendAssistant('回答', roundId);

    // 收场（appendAssistant 以 pendingRounds 对象落盘）后证据仍在 = 挂载与收场同一对象链
    const round = roundStore.getById(roundId);
    expect(round?.evidence?.map((e) => e.type)).toEqual(['empty_response', 'ledger_stub_echo']);
  });

  it('轮缺失时 warn 丢弃、不新建轮（证据缺失不伪造第二轨道补写）', async () => {
    const { history, roundStore } = createRoundBackedHistory();
    await history.appendEvidence('round-not-exist', {
      type: 'empty_response',
      ts: new Date().toISOString(),
      meetingRound: false,
      payload: { iteration: 0, thinkingChars: 0, attempts: 1 },
    });
    expect(roundStore.size()).toBe(0);
  });
});

describe('MessageHistory · 历史只读（重复建轮拒绝 / 缺失轮不造轮）', () => {
  /** 构造带 InMemory 双存储的 history（同 appendEvidence 先例） */
  function createRoundBackedHistory(): {
    history: MessageHistory;
    roundStore: InMemoryRoundStore;
  } {
    const roundStore = new InMemoryRoundStore();
    const sessionStore = new InMemorySessionStore();
    const history = new MessageHistory(sessionStore, todayDate(), 'main', roundStore);
    sessionStore.createSession({
      sessionId: history.currentSessionName,
      messageCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    return { history, roundStore };
  }

  it('appendUser 同一 roundId 二次调用 → 拒绝整体替换，user 原文保持首次内容', async () => {
    const { history, roundStore } = createRoundBackedHistory();
    const roundId = generateRoundId();
    await history.appendUser('第一次原文', roundId);
    // 异常路径（旧写法会用全新 pending 轮覆盖，历史正文被静默抹掉）
    await history.appendUser('第二次覆盖', roundId);

    expect(roundStore.size()).toBe(1);
    expect(roundStore.getById(roundId)?.userMessage.content).toBe('第一次原文');
  });

  it('appendAssistant 轮不存在 → fail-closed 不造轮，盘面无 <历史消息> 假原文', async () => {
    const { history, roundStore } = createRoundBackedHistory();
    const roundId = generateRoundId();
    await history.appendAssistant('助手回复', roundId);

    // 判据一：不凭空造轮
    expect(roundStore.size()).toBe(0);
    expect(roundStore.getById(roundId)).toBeNull();
    // 判据二：不出现假造的 user 原文（旧写法写死 `<历史消息>`）
    expect(roundStore.listAll().some((r) => r.userMessage.content === '<历史消息>')).toBe(false);
  });
});

describe('MessageHistory · 在途提问落盘与收场转化（E2E-ASK-LOSS-1）', () => {
  /** 构造带 InMemory 双存储的 history（同 appendEvidence 先例） */
  function createRoundBackedHistory(): {
    history: MessageHistory;
    roundStore: InMemoryRoundStore;
    sessionStore: InMemorySessionStore;
  } {
    const roundStore = new InMemoryRoundStore();
    const sessionStore = new InMemorySessionStore();
    const history = new MessageHistory(sessionStore, todayDate(), 'main', roundStore);
    sessionStore.createSession({
      sessionId: history.currentSessionName,
      messageCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    return { history, roundStore, sessionStore };
  }

  it('markPendingAsk 挂起前落盘：多题快照、无选项时省略 options（形状 = RoundPendingAsk）', async () => {
    const { history, roundStore } = createRoundBackedHistory();
    const roundId = generateRoundId();
    await history.appendUser('帮我看看怎么配', roundId);
    await history.markPendingAsk(roundId, [{ question: '用哪种方案？', options: ['A', 'B'] }]);
    await history.markPendingAsk(roundId, [{ question: '再来一题' }]); // 同轮二批覆盖（前批已消费即清，此处验证覆盖语义）
    const round = roundStore.getById(roundId);
    expect(round?.pendingAsk).toEqual([{ question: '再来一题' }]);
    expect(JSON.stringify(round?.pendingAsk)).not.toContain('options'); // 无选项时零冗余
  });

  it('暂停时保存正文但不完成轮、不清 pendingAsk；停止后才转 interrupted/unanswered', async () => {
    const { history, roundStore } = createRoundBackedHistory();
    const roundId = generateRoundId();
    await history.appendUser('输入', roundId);
    await history.markPendingAsk(roundId, [{ question: '选哪个？', options: ['A', 'B'] }]);

    await history.appendAssistant('先给出一点说明，再提问', roundId, { settle: false });

    const paused = roundStore.getById(roundId);
    expect(paused?.status).toBe('pending');
    expect(paused?.completedAt).toBeUndefined();
    expect(paused?.pendingAsk).toEqual([{ question: '选哪个？', options: ['A', 'B'] }]);
    expect(paused?.assistantMessage?.content).toBe('先给出一点说明，再提问');

    await history.appendInterrupted(roundId);
    const interrupted = roundStore.getById(roundId);
    expect(interrupted?.status).toBe('interrupted');
    expect(interrupted?.pendingAsk).toBeUndefined();
    expect(interrupted?.interactiveInputs?.some((item) => item.kind === 'unanswered')).toBe(true);
  });

  it('轮缺失时 warn 丢弃、不新建轮（同 appendEvidence 降级语义）', async () => {
    const { history, roundStore } = createRoundBackedHistory();
    await history.markPendingAsk('round-not-exist', [{ question: '孤儿题' }]);
    expect(roundStore.size()).toBe(0);
  });

  it('交互输入目标轮缺失：fail-closed 拒绝建轮且不落盘（系统文案不得冒充用户输入）', async () => {
    const { history, roundStore } = createRoundBackedHistory();
    const missingRoundId = generateRoundId();
    // FAKE-ROUND-TIMEOUT-1 现场：timeout 续跑但目标轮已不存在
    await expect(
      history.appendUser(ASK_TIMEOUT_NOTICE, missingRoundId, {
        interactive: true,
        kind: 'timeout',
      }),
    ).resolves.toBe('round-missing');
    // ① 未新建轮（缺轮不得降级建 pending 轮）
    expect(roundStore.getById(missingRoundId)).toBeNull();
    expect(roundStore.size()).toBe(0);
    // ② 盘上无该文案（系统文案不进任何 userMessage）
    expect(JSON.stringify(roundStore.listAll())).not.toContain('用户未在时限内回答');
  });

  it('作答记录落盘同一次 save 内原子清 pendingAsk（question-answer / timeout 二值；supplement 不动）', async () => {
    const { history, roundStore } = createRoundBackedHistory();
    const roundId = generateRoundId();
    await history.appendUser('输入', roundId);
    await history.markPendingAsk(roundId, [{ question: '选哪个？', options: ['x', 'y'] }]);
    // supplement（暂停后补充）：提问仍在途
    await history.appendUser('补充一点', roundId, { interactive: true, kind: 'supplement' });
    expect(roundStore.getById(roundId)?.pendingAsk).toHaveLength(1);
    // question-answer：作答记录与清除同一次 save，无双记录窗口
    await history.appendUser('方案 x', roundId, {
      interactive: true,
      kind: 'question-answer',
      question: '选哪个？',
      options: ['x', 'y'],
    });
    const settled = roundStore.getById(roundId);
    expect(settled?.pendingAsk).toBeUndefined();
    expect(settled?.interactiveInputs).toHaveLength(2);
    expect(settled?.interactiveInputs?.[1]?.kind).toBe('question-answer');
    // timeout 同样清
    await history.markPendingAsk(roundId, [{ question: '再来一题' }]);
    await history.appendUser('[超时]', roundId, { interactive: true, kind: 'timeout' });
    expect(roundStore.getById(roundId)?.pendingAsk).toBeUndefined();
  });

  // ─── ADR-044：存在性由「创建」决定，不由「收场」决定 ───────────────
  // 变异锚：把 appendRoundId 移回收场侧 ⇒ 本用例前两条断言红。
  it('ADR-044 建轮即入会话：新建 pending 轮立即归属会话，收场不重复登记', async () => {
    const { history, roundStore, sessionStore } = createRoundBackedHistory();
    const roundId = generateRoundId();
    await history.appendUser('输入', roundId);
    const sessionId = history.currentSessionName;
    // 存在性由「创建」决定：建轮那一刻就在会话 roundIds 里，无需等收场
    expect(sessionStore.getRoundIds(sessionId)).toContain(roundId);
    const created = roundStore.getById(roundId);
    expect(created?.status).toBe('pending');
    // 收场只改状态：roundIds 不重复登记
    await history.appendAssistant('回答完毕', roundId);
    const settled = roundStore.getById(roundId);
    expect(settled?.status).toBe('complete');
    expect(sessionStore.getRoundIds(sessionId).filter((id) => id === roundId)).toHaveLength(1);
  });

  it('旧档无归属轮：收场不补登记（引用真源 = 会话 roundIds）', async () => {
    const { history, roundStore, sessionStore } = createRoundBackedHistory();
    const roundId = generateRoundId();
    const ts = new Date().toISOString();
    // 直接落一个「旧档」轮：不在会话（模拟 ADR-044 之前落盘）
    roundStore.save({
      id: roundId,
      userMessage: {
        id: `msg-${roundId}-user`,
        role: 'user',
        content: '旧输入',
        timestamp: ts,
      } as RoundMessage,
      status: 'pending',
      createdAt: ts,
    });
    const sessionId = history.currentSessionName;
    expect(sessionStore.getRoundIds(sessionId)).not.toContain(roundId);
    await history.appendInterrupted(roundId);
    const settled = roundStore.getById(roundId);
    expect(settled?.status).toBe('interrupted');
    // 不补登记（由用户/宿主显式恢复，而非收场暗中迁移）
    expect(sessionStore.getRoundIds(sessionId)).not.toContain(roundId);
  });

  it('appendUser 题身份单源（ADR-043）：草稿带 id 即用题身份落盘，缺省回退轮内序号', async () => {
    const { history, roundStore } = createRoundBackedHistory();
    const roundId = generateRoundId();
    await history.appendUser('输入', roundId);
    await history.appendUser('答一', roundId, {
      interactive: true,
      group: [
        // 题身份由内核产出（工具调用 id），落盘直用 ⇒ 运行时行与盘面行同一身份
        { content: '答一', kind: 'question-answer', id: 'call-1', question: 'Q1' },
        // 无题身份来源（supplement / 历史数据）⇒ 回退轮内序号，行为与历史一致
        { content: '补充', kind: 'supplement' },
      ],
    });
    const inputs = roundStore.getById(roundId)?.interactiveInputs ?? [];
    // 变异锚：buildInteractiveInputs 忽略 draft.id ⇒ 首条 id 退回序号公式 ⇒ 本例红在判据上
    expect(inputs[0]?.id).toBe('call-1');
    expect(inputs[1]?.id).toBe(`msg-${roundId}-input-2`);
  });

  it('appendUser 整组形态（ASK-MULTI-Q-1）：多题批次逐题落档、id 递增、原子清 pendingAsk', async () => {
    const { history, roundStore } = createRoundBackedHistory();
    const roundId = generateRoundId();
    await history.appendUser('输入', roundId);
    await history.markPendingAsk(roundId, [{ question: 'Q1' }, { question: 'Q2' }]);
    // 与 runResume 同构的批次草稿：Q1 已答 + Q2 跳过（unanswered）
    await history.appendUser('答一', roundId, {
      interactive: true,
      group: [
        { content: '答一', kind: 'question-answer', question: 'Q1', options: ['x', 'y'] },
        { content: LOOP_CONSTANTS.ASK_ABORTED_RESULT, kind: 'unanswered', question: 'Q2' },
      ],
    });
    const settled = roundStore.getById(roundId);
    // unanswered 批次同样代表快照已被消费 → 原子清（不清则收场转化二次记账）
    expect(settled?.pendingAsk).toBeUndefined();
    const inputs = settled?.interactiveInputs ?? [];
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toMatchObject({
      kind: 'question-answer',
      content: '答一',
      question: 'Q1',
      options: ['x', 'y'],
    });
    expect(inputs[1]).toMatchObject({
      kind: 'unanswered',
      content: LOOP_CONSTANTS.ASK_ABORTED_RESULT,
      question: 'Q2',
    });
    expect(inputs[1]?.options).toBeUndefined(); // 无选项题零冗余
    expect(inputs[0]!.id).not.toBe(inputs[1]!.id); // id 递增唯一（渲染按 id 寻址）
  });

  it('appendInterrupted 收场转化：残留 pendingAsk 逐题整组转 unanswered（Q2..N 不丢）+ 字段清空', async () => {
    const { history, roundStore } = createRoundBackedHistory();
    const roundId = generateRoundId();
    await history.appendUser('输入', roundId);
    await history.markPendingAsk(roundId, [
      { question: '崩溃前的问题', options: ['甲', '乙'] },
      { question: '第二题' },
    ]);
    await history.appendInterrupted(roundId, { content: '半截正文' });
    const round = roundStore.getById(roundId);
    expect(round?.status).toBe('interrupted');
    expect(round?.pendingAsk).toBeUndefined();
    // 多题逐条落档：Q1/Q2 各一条 unanswered，question/options 全量保留（取首问即丢 Q2）
    const unanswered = round?.interactiveInputs?.filter((i) => i.kind === 'unanswered');
    expect(unanswered).toHaveLength(2);
    expect(unanswered?.[0]?.question).toBe('崩溃前的问题');
    expect(unanswered?.[0]?.options).toEqual(['甲', '乙']);
    expect(unanswered?.[0]?.content).toBe(LOOP_CONSTANTS.ASK_UNANSWERED_NOTICE);
    expect(unanswered?.[1]?.question).toBe('第二题');
    expect(unanswered?.[1]?.options).toBeUndefined(); // 无选项题零冗余
    // id 递增唯一（渲染按 id 寻址，撞 id 即两行坍塌成一行）
    expect(unanswered?.[0]?.id).not.toBe(unanswered?.[1]?.id);
  });

  it('无在途提问的中断轮不产 unanswered 条目（零冗余）；appendAssistant 防御清异常残留', async () => {
    const { history, roundStore } = createRoundBackedHistory();
    const roundId = generateRoundId();
    await history.appendUser('输入', roundId);
    await history.appendInterrupted(roundId);
    expect(roundStore.getById(roundId)?.interactiveInputs).toBeUndefined();

    const roundId2 = generateRoundId();
    await history.appendUser('输入2', roundId2);
    await history.markPendingAsk(roundId2, [{ question: '残留题' }]);
    await history.appendAssistant('回答', roundId2);
    expect(roundStore.getById(roundId2)?.pendingAsk).toBeUndefined();
  });
});

describe('MessageHistory · forkSession', () => {
  it('分叉后切换身份不能卡在旧日期：currentDate 锚定今天（与建键一致）', () => {
    // forkSession 走 getSessionMeta / getRoundIds / setRoundIds / updateSessionMeta
    const store = {
      loadMessages: () => [],
      listSessions: () => [],
      getRoundIds: () => ['r1', 'r2'],
      setRoundIds: vi.fn(),
      appendRoundId: () => {},
      appendRoundIds: () => {},
      createSession: () => {},
      deleteSession: () => {},
      getSessionMeta: () => ({
        sessionId: '2000-01-01-main',
        roundIds: ['r1', 'r2'],
        updatedAt: '2000-01-01T00:00:00Z',
        messageCount: 4,
      }),
      updateSessionMeta: vi.fn(),
      listSessionMetas: () => [],
    };
    // "昨天"会话内发起分叉：源会话日期 2000-01-01
    const history = new MessageHistory(store, '2000-01-01', 'main');
    const result = history.forkSession('r2');

    // 分叉键与当前身份同锚今天：写入不会漂到源会话旧日期（输入不自动刷新日期；
    // fork 显式锚定即唯一新建路径）
    expect(result.date).toBe(todayDate());
    expect(history.currentDateValue).toBe(todayDate());
    expect(history.currentSessionName).toBe(`${todayDate()}-${result.newSession}`);
    expect(store.setRoundIds).toHaveBeenCalledWith(`${todayDate()}-${result.newSession}`, [
      'r1',
      'r2',
    ]);
  });

  it('分叉继承父会话角色包名（「从这一支长出来」⇒ 能力不突然回落默认）', () => {
    const updateSessionMeta = vi.fn();
    const store = {
      loadMessages: () => [],
      listSessions: () => [],
      getRoundIds: () => ['r1', 'r2'],
      setRoundIds: vi.fn(),
      appendRoundId: () => {},
      appendRoundIds: () => {},
      createSession: () => {},
      deleteSession: () => {},
      getSessionMeta: () => ({
        sessionId: '2000-01-01-main',
        updatedAt: '2000-01-01T00:00:00Z',
        messageCount: 4,
        activeRolePackName: '只读项目顾问',
      }),
      updateSessionMeta,
      listSessionMetas: () => [],
    };
    const history = new MessageHistory(store, '2000-01-01', 'main');
    const result = history.forkSession('r2');

    expect(updateSessionMeta).toHaveBeenCalledWith(
      `${todayDate()}-${result.newSession}`,
      expect.objectContaining({ activeRolePackName: '只读项目顾问' }),
    );
  });

  it('父会话从未选过角色 ⇒ 子会话不写假选择记录（反向守卫）', () => {
    const updateSessionMeta = vi.fn();
    const store = {
      loadMessages: () => [],
      listSessions: () => [],
      getRoundIds: () => ['r1'],
      setRoundIds: vi.fn(),
      appendRoundId: () => {},
      appendRoundIds: () => {},
      createSession: () => {},
      deleteSession: () => {},
      getSessionMeta: () => ({
        sessionId: '2000-01-01-main',
        updatedAt: '2000-01-01T00:00:00Z',
        messageCount: 2,
      }),
      updateSessionMeta,
      listSessionMetas: () => [],
    };
    const history = new MessageHistory(store, '2000-01-01', 'main');
    const result = history.forkSession('r1');

    const childMeta = updateSessionMeta.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(childMeta).not.toHaveProperty('activeRolePackName');
    expect(result.newSession).toBeTruthy();
  });

  it('分叉是引用复制：历史轮 origin 原样保留，新会话 origin 取调用方传入值', () => {
    // 真实内存轮存储：若 fork 走「读轮 → 深拷贝重建」，本用例才会暴露 origin 丢失 / 被改写
    const roundStore = new InMemoryRoundStore();
    /** 最小可用轮：只填 Round 必填字段 + 本次要验证的 origin */
    const makeRound = (id: string, origin: 'user' | 'hosted'): Round => ({
      id,
      origin,
      userMessage: {
        id: `msg-${id}`,
        role: 'user',
        content: id,
        timestamp: '2000-01-01T00:00:00Z',
      },
      status: 'complete',
      createdAt: '2000-01-01T00:00:00Z',
    });
    roundStore.save(makeRound('r1', 'hosted'));
    roundStore.save(makeRound('r2', 'user'));
    // 分叉开始后不得再写轮文件：这是「引用复制而非深拷贝重建」的直接机判
    const saveSpy = vi.spyOn(roundStore, 'save');

    const updateSessionMeta = vi.fn();
    const store = {
      loadMessages: () => [],
      listSessions: () => [],
      getRoundIds: () => ['r1', 'r2'],
      setRoundIds: vi.fn(),
      appendRoundId: () => {},
      appendRoundIds: () => {},
      createSession: () => {},
      deleteSession: () => {},
      // 父会话来源 = 'user'，与下面传入的 'hosted' 故意不同：证明子会话不抄父会话
      getSessionMeta: () => ({
        sessionId: '2000-01-01-main',
        updatedAt: '2000-01-01T00:00:00Z',
        messageCount: 4,
        origin: 'user' as const,
      }),
      updateSessionMeta,
      listSessionMetas: () => [],
    };
    const history = new MessageHistory(store, '2000-01-01', 'main', roundStore);
    const result = history.forkSession('r2', undefined, 'hosted');

    // 1) 历史事实：两轮的 origin 与分叉前逐字一致
    expect(roundStore.getById('r1')?.origin).toBe('hosted');
    expect(roundStore.getById('r2')?.origin).toBe('user');
    // 2) 分叉过程零轮写入（引用复制，不重建 Round）
    expect(saveSpy).not.toHaveBeenCalled();
    // 3) 新会话身份：origin = 调用方传入值，不是父会话的 'user'
    const childId = `${todayDate()}-${result.newSession}`;
    expect(updateSessionMeta).toHaveBeenCalledWith(
      childId,
      expect.objectContaining({ origin: 'hosted' }),
    );
    // 4) 子会话 roundIds = 父会话前缀 ID 引用（同一批轮文件，不拷贝正文）
    expect(store.setRoundIds).toHaveBeenCalledWith(childId, ['r1', 'r2']);
  });

  it('分叉未传 origin ⇒ 子会话不继承父会话 origin（不伪造来源）', () => {
    const updateSessionMeta = vi.fn();
    const store = {
      loadMessages: () => [],
      listSessions: () => [],
      getRoundIds: () => ['r1'],
      setRoundIds: vi.fn(),
      appendRoundId: () => {},
      appendRoundIds: () => {},
      createSession: () => {},
      deleteSession: () => {},
      // 父会话是托管会话；未传 origin 时子会话不得抄成 'hosted'
      getSessionMeta: () => ({
        sessionId: '2000-01-01-main',
        updatedAt: '2000-01-01T00:00:00Z',
        messageCount: 2,
        origin: 'hosted' as const,
      }),
      updateSessionMeta,
      listSessionMetas: () => [],
    };
    const history = new MessageHistory(store, '2000-01-01', 'main');
    history.forkSession('r1');

    const childMeta = updateSessionMeta.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(childMeta).not.toHaveProperty('origin');
  });
});

describe('MessageHistory · forkSession 错误分支', () => {
  /** 捕获 forkSession 抛出的 MemoraError，返回 detail 用于断言具体原因 */
  function catchForkDetail(fn: () => unknown): string | undefined {
    try {
      fn();
      return undefined;
    } catch (e) {
      const err = e as { detail?: string };
      return err.detail;
    }
  }

  it('未注入 sessionStore 时抛错', () => {
    const history = new MessageHistory(undefined, '2026-01-01', 'main');
    expect(catchForkDetail(() => history.forkSession('r1'))).toContain('ISessionStore 未注入');
  });

  it('当前会话不存在时抛错', () => {
    const store = new InMemorySessionStore(new InMemoryRoundStore());
    const history = new MessageHistory(store, '2026-01-01', 'main');
    expect(catchForkDetail(() => history.forkSession('r1'))).toContain('当前会话不存在');
  });

  it('当前会话无问答闭环时抛错', () => {
    const store = new InMemorySessionStore(new InMemoryRoundStore());
    store.createSession({ sessionId: '2026-01-01-main', updatedAt: 't', messageCount: 0 });
    const history = new MessageHistory(store, '2026-01-01', 'main');
    expect(catchForkDetail(() => history.forkSession('r1'))).toContain('无问答闭环');
  });

  it('分叉点 Round 不存在于会话时抛错', () => {
    const store = new InMemorySessionStore(new InMemoryRoundStore());
    store.createSession({ sessionId: '2026-01-01-main', updatedAt: 't', messageCount: 0 });
    store.setRoundIds('2026-01-01-main', ['r1', 'r2']);
    const history = new MessageHistory(store, '2026-01-01', 'main');
    expect(catchForkDetail(() => history.forkSession('r9'))).toContain('Round 不存在');
  });

  it('目标会话当天已存在时抛错', () => {
    const store = new InMemorySessionStore(new InMemoryRoundStore());
    store.createSession({ sessionId: '2026-01-01-main', updatedAt: 't', messageCount: 0 });
    store.setRoundIds('2026-01-01-main', ['r1']);
    // 预置一个"今天"的同名目标会话
    store.createSession({ sessionId: `${todayDate()}-dup`, updatedAt: 't2', messageCount: 0 });
    const history = new MessageHistory(store, '2026-01-01', 'main');
    expect(catchForkDetail(() => history.forkSession('r1', 'dup'))).toContain('已存在');
  });
});

describe('MessageHistory · pendingArchives', () => {
  it('registerPendingArchive 应注册并等待完成', async () => {
    const history = new MessageHistory();
    let resolved = false;
    const p = new Promise<void>((resolve) => {
      setTimeout(() => {
        resolved = true;
        resolve();
      }, 50);
    });

    history.registerPendingArchive(p);
    const allDone = await history.awaitPendingArchives(1000);
    expect(allDone).toBe(true);
    expect(resolved).toBe(true);
  });

  it('awaitPendingArchives 应等待所有挂起的归档', async () => {
    const history = new MessageHistory();

    // 注册多个归档
    const p1 = new Promise<void>((resolve) => setTimeout(resolve, 30));
    const p2 = new Promise<void>((resolve) => setTimeout(resolve, 60));
    history.registerPendingArchive(p1);
    history.registerPendingArchive(p2);

    const allDone = await history.awaitPendingArchives(1000);
    expect(allDone).toBe(true);
  });

  it('超时时应返回 false', async () => {
    const history = new MessageHistory();

    // 注册一个永不完成的归档
    const p = new Promise<void>(() => {
      /* never resolves */
    });
    history.registerPendingArchive(p);

    const allDone = await history.awaitPendingArchives(100);
    expect(allDone).toBe(false);
  });
});

describe('MessageHistory · getFirstRoundId（会话起点背景互斥排除）', () => {
  /** 构造带 roundId 的 sessionStore mock */
  function mockStoreWithMessages(
    messages: Array<Pick<SessionMessage, 'role' | 'content' | 'roundId'>>,
  ) {
    return {
      loadMessages: () =>
        messages.map((m) => ({ timestamp: '2026-01-01T00:00:00.000Z', ...m }) as SessionMessage),
      listSessions: () => [],
      getRoundIds: () => [],
      setRoundIds: () => {},
      appendRoundId: () => {},
      appendRoundIds: () => {},
      createSession: () => {},
      deleteSession: () => {},
      getSessionMeta: () => undefined,
      updateSessionMeta: () => {},
      listSessionMetas: () => [],
    };
  }

  it('返回第一条带 roundId 的消息的 roundId', () => {
    const history = new MessageHistory(
      mockStoreWithMessages([
        { role: 'user', content: '第一问', roundId: 'round-1' },
        { role: 'assistant', content: '答', roundId: 'round-1' },
        { role: 'user', content: '第二问', roundId: 'round-2' },
      ]),
      '2026-01-01',
      'main',
    );
    expect(history.getFirstRoundId()).toBe('round-1');
  });

  it('首条无 roundId 时跳过取下一条有 roundId 的', () => {
    const history = new MessageHistory(
      mockStoreWithMessages([
        { role: 'user', content: '旧消息' },
        { role: 'user', content: '新消息', roundId: 'round-9' },
      ]),
      '2026-01-01',
      'main',
    );
    expect(history.getFirstRoundId()).toBe('round-9');
  });

  it('无 sessionStore / 无 roundId 时返回 null', () => {
    const empty = new MessageHistory();
    expect(empty.getFirstRoundId()).toBeNull();

    const noRounds = new MessageHistory(
      mockStoreWithMessages([{ role: 'user', content: '无 roundId' }]),
      '2026-01-01',
      'main',
    );
    expect(noRounds.getFirstRoundId()).toBeNull();
  });
});

describe('MessageHistory · appendInterrupted（崩溃残留轮升级为 stop turn，T1）', () => {
  /** 构造「崩溃残局」：真实 Round/Session 存储 + 仅 appendUser 的中断轮（已登记会话、未收场） */
  function createCrashScene(): {
    roundStore: InMemoryRoundStore;
    sessionStore: InMemorySessionStore;
  } {
    const roundStore = new InMemoryRoundStore();
    const sessionStore = new InMemorySessionStore(roundStore);
    sessionStore.createSession({
      sessionId: `${todayDate()}-main`,
      messageCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    // 崩溃重启 = 新建 MessageHistory（共享同一存储单例，无 pendingRounds 缓存）——
    // 与宿主「重启后 Agent 重建、roundStore/sessionStore 为同一工作区单例」等价
    return { roundStore, sessionStore };
  }

  it('中断轮（带恢复文本）升级为 interrupted：写 assistantMessage（含中断标记）+ 会话归属保留', async () => {
    const { roundStore, sessionStore } = createCrashScene();
    const roundId = generateRoundId();
    const first = new MessageHistory(sessionStore, todayDate(), 'main', roundStore);
    // 崩溃前形态：appendUser 后 pending（建轮即入会话），宿主 step 检查点已落盘 processEvents
    await first.appendUser('帮我梳理架构', roundId);

    // 重启后打捞升级：宿主从 narrate 派生文本 → 内核收场
    const restarted = new MessageHistory(sessionStore, todayDate(), 'main', roundStore);
    await restarted.appendInterrupted(roundId, { content: '已整理出一版草稿' });

    const round = roundStore.getById(roundId)!;
    expect(round.status).toBe('interrupted');
    expect(round.completedAt).toBeDefined();
    // 收场文本 = 恢复内容 + 默认中断标记（与运行期中断收场默认文案同源 SSOT）
    expect(round.assistantMessage?.content).toBe(
      '已整理出一版草稿' + LOOP_CONSTANTS.DEFAULT_INTERRUPTED_MARK,
    );
    expect(sessionStore.getRoundIds(`${todayDate()}-main`)).toContain(roundId);
  });

  it('无恢复文本的中断轮仍按 stop 语义收场：interrupted 但无 assistantMessage，会话归属保留', async () => {
    const { roundStore, sessionStore } = createCrashScene();
    // 工具阶段崩溃：无任何 narrate 文本，processEvents 仅有 tool 事件
    const roundId = generateRoundId();
    const first = new MessageHistory(sessionStore, todayDate(), 'main', roundStore);
    await first.appendUser('执行任务', roundId);
    const stored = roundStore.getById(roundId)!;
    stored.processEvents = [
      {
        type: 'tool_start',
        seq: 1,
        ts: new Date().toISOString(),
        payload: { toolCallId: 't1', name: 'web_search' },
      },
    ];
    roundStore.save(stored);

    const restarted = new MessageHistory(sessionStore, todayDate(), 'main', roundStore);
    await restarted.appendInterrupted(roundId, { content: '' });

    const round = roundStore.getById(roundId)!;
    expect(round.status).toBe('interrupted');
    // 准备期已落盘的用户原文不得随中断收场丢失（重启后的新 history 也读得到）。
    expect(round.userMessage?.content).toBe('执行任务');
    expect(round.assistantMessage).toBeUndefined(); // §一·五：无摘要也按 stop 语义收场
    expect(sessionStore.getRoundIds(`${todayDate()}-main`)).toContain(roundId);
    // processEvents 原样保留（宿主 step 检查点落盘数据不被升级破坏）
    expect(round.processEvents?.[0]?.type).toBe('tool_start');
  });

  it('轮缺失：防御性降级，不抛错、不登记', async () => {
    const { roundStore, sessionStore } = createCrashScene();
    const restarted = new MessageHistory(sessionStore, todayDate(), 'main', roundStore);
    await expect(
      restarted.appendInterrupted('round-does-not-exist', { content: '任意' }),
    ).resolves.toBeUndefined();
    expect(sessionStore.getRoundIds(`${todayDate()}-main`)).toEqual([]);
    expect(roundStore.size()).toBe(0);
  });

  it('重复升级幂等：roundIds 不重复登记（T3 宿主不双重复放的底座）', async () => {
    const { roundStore, sessionStore } = createCrashScene();
    const roundId = generateRoundId();
    const first = new MessageHistory(sessionStore, todayDate(), 'main', roundStore);
    await first.appendUser('问题', roundId);

    const restarted = new MessageHistory(sessionStore, todayDate(), 'main', roundStore);
    await restarted.appendInterrupted(roundId, { content: '回答' });
    // 宿主 once-guard 异常/双 ready 时的防御重跑：
    await restarted.appendInterrupted(roundId, { content: '回答' });
    await restarted.appendInterrupted(roundId, { content: '回答' });

    const ids = sessionStore.getRoundIds(`${todayDate()}-main`);
    expect(ids.filter((id) => id === roundId)).toHaveLength(1); // 只登记一次
  });

  it('appendFailed：运行失败轮落 error + 失败标记（不写中断标记），已终态后追加中断不覆盖', async () => {
    const { roundStore, sessionStore } = createCrashScene();
    const roundId = generateRoundId();
    const history = new MessageHistory(sessionStore, todayDate(), 'main', roundStore);
    await history.appendUser('跑个任务', roundId);
    await history.appendFailed(roundId, { content: '已有半截产出' });

    const failed = roundStore.getById(roundId)!;
    expect(failed.status).toBe('error');
    expect(failed.completedAt).toBeDefined();
    expect(failed.assistantMessage?.content).toBe(
      '已有半截产出' + LOOP_CONSTANTS.DEFAULT_FAILED_MARK,
    );
    expect(failed.assistantMessage?.content).not.toContain(LOOP_CONSTANTS.DEFAULT_INTERRUPTED_MARK);

    // 已收场幂等：重复 appendFailed / 后续 appendInterrupted 都不再改状态与归属
    await history.appendFailed(roundId, { content: '重复' });
    await history.appendInterrupted(roundId, { content: '迟到停止' });
    const after = roundStore.getById(roundId)!;
    expect(after.status).toBe('error');
    expect(after.assistantMessage?.content).toBe(
      '已有半截产出' + LOOP_CONSTANTS.DEFAULT_FAILED_MARK,
    );
    const ids = sessionStore.getRoundIds(`${todayDate()}-main`);
    expect(ids.filter((id) => id === roundId)).toHaveLength(1);
  });

  it('appendFailed：无产出失败轮不写空 assistantMessage，仍按 error 终态收场', async () => {
    const { roundStore, sessionStore } = createCrashScene();
    const roundId = generateRoundId();
    const history = new MessageHistory(sessionStore, todayDate(), 'main', roundStore);
    await history.appendUser('无产出任务', roundId);
    await history.appendFailed(roundId, { content: '' });

    const failed = roundStore.getById(roundId)!;
    expect(failed.status).toBe('error');
    expect(failed.assistantMessage).toBeUndefined();
    expect(sessionStore.getRoundIds(`${todayDate()}-main`)).toContain(roundId);
    // 失败轮是已收场终态，不再进崩溃打捞口
    expect(roundStore.listInterruptedRecent(todayDate())).toHaveLength(0);
  });
});

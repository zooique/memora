/**
 * 输入收口验收测试
 *
 * 验证 `handleInput` 单一入口按 turn 相位路由（单一判据）：
 *   - running 态 supplement → agent.interject 排队（显式补充，不发起新 chat）；
 *     running 态 send 已于 INPUT-DUAL-TRACK-1 改走默认档排队（等收场开新轮），另有用例锁住
 *   - waiting(ask) 态 answer → answerQuestion 回填 + resumeExecution('question-answer') 续跑
 *     （提问原文从 `_turnState.waiting.questions` 读，ask 域在途提问整体清空）
 *   - waiting(ask) 态 send（底部输入框回车）→ **整条拒收**：既不走 answer、也不退化成
 *     supplement。走 answer 会让内核按序一对一配对，单条文本只能配第 1 题、其余题落
 *     `[ASK_ABORTED]`——多题批次下用户「随便打一句回车」就静默把第 2..N 题判成「未回答」；
 *     走 supplement 则让在途提问被兜底成「用户未回答」且原文不落盘。
 *     答题唯一入口 = 内联提问卡（逐题承载 `askCallId`，走 kind:'answer'）
 *   - 错位输入（相位不符）→ 丢弃并落 console.warn 留痕（T2 观测：对用户仍静默、
 *     不改变路由裁决，但「答了没反应」的排障线索必须在扩展宿主日志可查）
 *
 * 替身策略：agent 桩 + cast 注入私有状态（`runtimeFor()`（会话级 streaming / abortController）/
 * `_turnState` / `askFor()`（ask 域协调器）/ `_currentSessionId`），与 chatPanelHistory.test 既有模式一致。
 *
 * ⚠️ HOST-SPLIT-1 第 4 刀 + E4 批 1：ask 域经 `askFor()` 按会话取协调器，**闸门字段随迁**——
 * 驱动经 `setPending` / `clearPending`，断言经 `pendingQuestions()`。
 * 🔴 不改成直接改 tracker 内部字段会**静默失效**（给不存在的字段赋值不报错、运行时不抛），
 * 而本文件多数用例先 `setPending` 再经宿主读同一状态 ⇒ 自洽仍绿，但生产逻辑已不经该字段。
 */
// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { join } from 'node:path';
import type { Agent, ImageRef, InterjectOutcome } from '@zooique/memora';
import { MAX_PENDING_INTERJECTIONS } from '../../shared/constants.js';
import type { PendingQuestionDto, TurnState } from '../../shared/protocol.js';
import { WorkspaceSessionStore } from '../../extension/host/sessionStore.js';
import { WorkspaceRoundStore } from '../../extension/host/workspaceRoundStore.js';
import { MemoraChatViewProvider } from '../panels/chatPanel.js';

// mock vscode：提供 chatPanel 构造最小 API（与 chatPanelHistory.test 同款）
/** l10n.t 替身：{0}/{1} 占位符按参替换（vi.hoisted——mock 工厂先于 import 执行，import 绑定不可用） */
const tStub = vi.hoisted(() => (msg: string, ...args: unknown[]): string => {
  let out = msg;
  args.forEach((arg, i) => {
    out = out.replaceAll(`{${i}}`, String(arg));
  });
  return out;
});

vi.mock('vscode', async () => ({
  l10n: { t: tStub },
  Uri: {
    joinPath: (base: unknown, ...p: string[]) => ({ base, segments: p }),
    fsPath: '/mock/path',
    // 附件预览 URL 走 asWebviewUri(Uri.file(...))：不提供 file 会在派生处直接抛
    file: (p: string) => ({ fsPath: p }),
  },
  window: {
    showInputBox: vi.fn(),
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
    activeTextEditor: undefined,
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/mock/workspace' } }],
    getConfiguration: vi.fn(() => ({ get: vi.fn(() => false) })),
    textDocuments: [],
  },
  // HOST-CTX-4：@problems 在**发送时刻**经本 API 取数（挂载只记通道标记，不取数）
  languages: { getDiagnostics: vi.fn(() => []) },
}));

/** agent 桩：覆盖输入路由 + consumeFlow 尾部依赖的最小面 */
function inputAgentStub() {
  // 默认受理（内核未满员常态）：内核返回三态之一，宿主按字符串判分支
  const interject = vi.fn(async (): Promise<InterjectOutcome> => 'queued');
  const answerQuestion = vi.fn();
  const getPendingInterjections = vi.fn((): string[] => []);
  // 显式参数类型：mock.calls 元组元素可索引（TS2493：无参推导为空 tuple）
  const resumeExecution = vi.fn(async function* (
    _text?: string,
    _signal?: AbortSignal,
    _kind?: string,
  ) {
    // 空流：立即结束，测试只验证路由入参，不关心流内容
  });
  const chat = vi.fn(async function* (_input?: string, _signal?: AbortSignal) {});
  const agent = {
    sessionManager: {
      status: 'running',
      switchToSession: vi.fn().mockResolvedValue(0),
      renameSession: vi.fn(),
      getCurrentSessionInfo: vi.fn(() => undefined),
    },
    memory: { softDeleteRoundSummaries: vi.fn().mockReturnValue(0) },
    on: vi.fn(),
    off: vi.fn(),
    // consumeFlow 尾部四依赖（postPlanUpdate / postMetrics / postContextOccupancy / 摘要）
    getMetrics: () => ({
      llm: { totalInputTokens: 0, totalOutputTokens: 0 },
      tools: { unparsedToolIntentCount: 0 },
      context: {},
    }),
    getCheckpoint: () => undefined,
    isPausePending: () => false,
    cancelPauseRequest: vi.fn(),
    currentRoundId: () => 'r-input',
    interject,
    answerQuestion,
    getPendingInterjections,
    resumeExecution,
    chat,
  } as unknown as Agent;
  return { agent, interject, answerQuestion, getPendingInterjections, resumeExecution, chat };
}

/** 构造 provider + agent 桩，cast 注入私有状态，返回可驱动句柄 */
function setupInput() {
  const dir = __dirname; // 复用临时目录（store 构造只做落盘路径，不读内容）
  const roundStore = new WorkspaceRoundStore(dir);
  roundStore.load();
  const store = new WorkspaceSessionStore(dir, roundStore);
  store.load();
  // 测试自给会话元数据：mount() 固定用 '2026-09-23-test'，装配与恢复路径会查 store。
  // 曾依赖 __dirname 下 gitignored 的 .memora/sessions/2026-09-23-test.json 残留——
  // 本地「假绿」、CI 干净 checkout 必红（2026-11-23 0.12.0 发版实证 4 红 + 4 skip）。
  store.createSession({
    sessionId: '2026-09-23-test',
    updatedAt: '2026-09-23T00:00:00.000Z',
    messageCount: 0,
  });
  const provider = new MemoraChatViewProvider(
    { fsPath: '/mock/uri' } as never,
    store,
    // IMG-8 兜底会经 providerStore 取窗口真源：给最小 stub（未配置 ⇒ getActive 返回 undefined）
    {
      getActive: vi.fn(async () => undefined),
      getActiveName: () => undefined,
      listMasked: vi.fn(async () => []),
    } as never,
    '/mock/workspace',
  );
  const posted: unknown[] = [];
  const webviewView = {
    webview: {
      asWebviewUri: () => ({ toString: () => 'mock://script' }),
      options: {},
      html: '',
      postMessage: (msg: unknown) => {
        posted.push(msg);
        return Promise.resolve(true);
      },
    },
    onDidDispose: () => ({ dispose: () => {} }),
    onDidReceiveMessage: () => ({ dispose: () => {} }),
  } as never;
  (provider as unknown as { _view: unknown })._view = webviewView;
  return { provider, store, roundStore, posted, cast: provider as unknown as InputCast };
}

/** 可 cast 注入的私有状态集合 */
interface InputCast {
  /** 会话级流运行态（E4 批 1：原 _streaming / _abortController 已按 sessionId 命名空间化） */
  runtimeFor(sessionId?: string): { streaming: boolean; abortController?: AbortController };
  /** ask 域协调器（E4 批 1：原 _ask 已按 sessionId 命名空间化） */
  askFor(sessionId?: string): {
    setPending(q: PendingQuestionDto[]): void;
    clearPending(): void;
    pendingQuestions(): PendingQuestionDto[];
  };
  /** HOSTED-SEAT-SESSION-1：turn 状态按会话分片（房主读 `turnStateFor`，缺省 idle） */
  _turnStates: Map<string, TurnState>;
  _currentSessionId: string;
  _agent: Agent;
  /** IMG-8 兜底取窗口用；个别用例覆写 getActive 返回值（默认 undefined = 未配置） */
  _providerStore: { getActive(): Promise<{ contextWindow?: number } | undefined> };
  /**
   * 排队 feature（A8 后「写当前轮」唯一入口 = 排队记录上的操作）
   *
   * 输入口只负责入队；本用例集要验证「补到本轮」时直接经 feature 触发，
   * 与 webview 点按钮同一条路（`onQueuedMessage({action:'supplement'})`）。
   */
  _queueFeature: {
    enqueue(sessionId: string, input: { text: string }): boolean;
    onQueuedMessage(
      msg: { action: 'remove' | 'supplement' | 'clear'; index?: number },
      sessionId?: string,
    ): void;
    view(sessionId: string): readonly { id: number; text: string }[];
  };
  handleInput(msg: {
    kind: 'send' | 'answer' | 'resume' | 'pin';
    text?: string;
    answers?: string[];
    skillName?: string;
    skillPinned?: boolean;
    refs?: {
      path: string;
      kind: 'file' | 'folder';
      range?: { start: number; end: number };
      pinned?: boolean;
    }[];
    injections?: 'problems'[];
    attachments?: readonly ImageRef[];
    /** 会话引用（SESSION-REF-1）：只传身份指针，宿主发送前校验 sid 存在 */
    sessionRefs?: { sessionId: string; title?: string }[];
  }): Promise<void>;
}

/** 标准装配：真实 agent 桩 + 有效会话 id（handleInput 的两个前置守卫通过） */
function mount(h: ReturnType<typeof setupInput>, agentStub = inputAgentStub()) {
  h.provider.setAgent(agentStub.agent);
  h.cast._currentSessionId = '2026-09-23-test';
  return agentStub;
}

describe('M4 输入收口：handleInput 相位路由（R2 单一判据）', () => {
  it('排队记录「补到本轮」→ interject 写当前轮（不发起新 chat），成功后该条出队', async () => {
    const h = setupInput();
    const { interject, chat } = mount(h);
    // 相位：running（流在跑 + 非挂起）
    h.cast.runtimeFor().streaming = true;
    h.cast.runtimeFor().abortController = new AbortController();
    h.cast._turnStates.set(h.cast._currentSessionId, { phase: 'running' });
    // A8：输入口只有排队一个动作；先入队，再在排队记录上改主意（补到本轮）
    h.cast._queueFeature.enqueue(h.cast._currentSessionId, { text: '补充要求' });

    h.cast._queueFeature.onQueuedMessage(
      { action: 'supplement', index: 0 },
      h.cast._currentSessionId,
    );
    await new Promise((r) => setTimeout(r, 0)); // supplementAt 是 fire-and-forget

    // interject 入队成功即投回执（同一次落盘事实，带真实轮身份；助手形态即时上屏）
    expect(interject).toHaveBeenCalledTimes(1);
    expect(interject).toHaveBeenCalledWith('补充要求');
    expect(
      h.posted.some(
        (m) =>
          (m as { type?: string }).type === 'user' && (m as { echo?: string }).echo === 'enqueued',
      ),
    ).toBe(true);
    // 不中断旧流、不发起新 chat
    expect(chat).not.toHaveBeenCalled();
    expect(h.posted.filter((m) => (m as { type?: string }).type === 'status')).toHaveLength(0);
    // 已写入当前轮 ⇒ 该条不再等收场
    expect(h.cast._queueFeature.view(h.cast._currentSessionId)).toEqual([]);
  });

  it('running 态 send → 默认档排队开新轮（不 interject、不发起新 chat），投影带排队项', async () => {
    const h = setupInput();
    const { interject, chat } = mount(h);
    h.cast.runtimeFor().streaming = true;
    h.cast.runtimeFor().abortController = new AbortController();
    h.cast._turnStates.set(h.cast._currentSessionId, { phase: 'running' });

    await h.cast.handleInput({ kind: 'send', text: '排队下一轮再执行' });

    // 默认档与显式补充档分家（方案 F6）：send 不进 interject 队列，也不立刻开新轮
    expect(interject).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
    expect(
      h.posted.some(
        (m) =>
          (m as { type?: string }).type === 'turn_update' &&
          ((m as { queuedInputs?: readonly unknown[] }).queuedInputs?.length ?? 0) === 1,
      ),
    ).toBe(true);
  });

  it('running 态 send 已有排队项 → 满员拒收并给可见提示（不静默吞第二条）', async () => {
    const h = setupInput();
    const { interject, chat } = mount(h);
    h.cast.runtimeFor().streaming = true;
    h.cast.runtimeFor().abortController = new AbortController();
    h.cast._turnStates.set(h.cast._currentSessionId, { phase: 'running' });
    // 上限 1（A6）：先占一条
    expect(h.cast._queueFeature.enqueue(h.cast._currentSessionId, { text: '第一条' })).toBe(true);

    await h.cast.handleInput({ kind: 'send', text: '第二条' });

    // 第二条不入队（投影仍只有第一条）、不插话、不开新轮
    expect(h.cast._queueFeature.view(h.cast._currentSessionId).map((x) => x.text)).toEqual([
      '第一条',
    ]);
    expect(interject).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
    // 不静默：满员必须可见（notice 走既有会话投递通道，零新增协议）
    expect(
      h.posted.some(
        (m) =>
          (m as { type?: string }).type === 'notice' &&
          String((m as { message?: string }).message ?? '').includes('already queued'),
      ),
    ).toBe(true);
  });

  it('waiting(ask) 态 send（composer）→ 整条拒收：不 answerQuestion、不上屏、不续跑', async () => {
    const h = setupInput();
    const { answerQuestion, resumeExecution, chat } = mount(h);
    const question: PendingQuestionDto = {
      slot: 'q1',
      question: '继续吗？',
      options: ['继续', '停止'],
    };
    // 相位：waiting/ask（提问挂起中，用户在**底部输入框**打字回车）
    // 真实语义：内核 yield paused chunk 后 consumeFlow break → finally 复位 streaming=false。
    // sendInput 第一分支（流式插话）因此不可命中。
    h.cast.runtimeFor().streaming = false;
    h.cast.runtimeFor().abortController = undefined;
    h.cast.askFor().setPending([question]);
    h.cast._turnStates.set(h.cast._currentSessionId, {
      phase: 'waiting',
      reason: 'ask',
      questions: [question],
    });

    await h.cast.handleInput({ kind: 'send', text: '继续' });

    // ask 期 send 不是合法答题载荷：内核 answerQuestion 按序一对一回填，单条文本只能覆盖
    // 第 1 题、其余题落 [ASK_ABORTED]（用户「随便打一句回车」⇒ 第 2..N 题被静默判未答）；
    // 单题时又与内联卡完全重复。故拒收——答题唯一入口 = 内联提问卡（kind:'answer'）。
    // 变异锚：删掉 sendInput 的 ask 守卫（回退成 answerInput([input])）⇒ 本例四个断言全红。
    expect(answerQuestion).not.toHaveBeenCalled();
    expect(resumeExecution).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
    // 不上屏 user 行：拒收不得伪造「已答」痕迹（旧实现会 post question-answer 行）
    expect(h.posted.filter((m) => (m as { type?: string }).type === 'user')).toHaveLength(0);
    // 拒收必须可见（静默拒收 = 背刺，用户不知道该怎么办）
    const { window } = await import('vscode');
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('answer the question card'),
    );
  });

  it('waiting(ask) 态 answer → answerQuestion 回填 + resumeExecution("question-answer")', async () => {
    const h = setupInput();
    const { answerQuestion, resumeExecution } = mount(h);
    const question: PendingQuestionDto = {
      slot: 'q1',
      question: '继续吗？',
      options: ['继续', '停止'],
    };
    // 相位：waiting/ask（内核 yield paused → 流已收场，会话级 streaming=false）
    h.cast.runtimeFor().streaming = false;
    h.cast.runtimeFor().abortController = undefined;
    h.cast.askFor().setPending([question]);
    h.cast._turnStates.set(h.cast._currentSessionId, {
      phase: 'waiting',
      reason: 'ask',
      questions: [question],
    });

    await h.cast.handleInput({ kind: 'answer', answers: ['继续'] });

    // R1：提问原文从 _turnState.waiting.questions 读 → “你答”行带 question/options（同构重放）
    expect(h.posted).toContainEqual(
      expect.objectContaining({
        type: 'user',
        kind: 'question-answer',
        text: '继续',
        question: '继续吗？',
        options: ['继续', '停止'],
      }),
    );
    // 内核入口：answerQuestion 数组回填 + resumeExecution 以 join 全文注入
    expect(answerQuestion).toHaveBeenCalledTimes(1);
    expect(answerQuestion).toHaveBeenCalledWith(['继续']);
    expect(resumeExecution).toHaveBeenCalledTimes(1);
    expect(resumeExecution.mock.calls[0][0]).toBe('继续');
    expect(resumeExecution.mock.calls[0][2]).toBe('question-answer');
    // ask 域在途提问整体清空（overwrite 语义，非消费式 splice）
    expect(h.cast.askFor().pendingQuestions()).toEqual([]);
  });

  it('多 ask 聚合 answer（P2）：answers 与提问按序一对一，逐条透出 + join 续跑', async () => {
    const h = setupInput();
    const { answerQuestion, resumeExecution } = mount(h);
    const qs: PendingQuestionDto[] = [
      // ADR-043：题身份随行（内核 ask_user 工具调用 id）——运行时行与盘面/重放行同 id ⇒ 跨面可配对
      { slot: 'q1', askCallId: 'call-lang', question: '语言？' },
      { slot: 'q2', askCallId: 'call-len', question: '篇幅？' },
    ];
    h.cast.runtimeFor().streaming = false;
    h.cast.runtimeFor().abortController = undefined;
    h.cast.askFor().setPending(qs);
    h.cast._turnStates.set(h.cast._currentSessionId, {
      phase: 'waiting',
      reason: 'ask',
      questions: qs,
    });

    await h.cast.handleInput({ kind: 'answer', answers: ['中文', '长篇'] });

    // 透出两行，question 各配其位
    const qaRows = h.posted.filter((m) => (m as { kind?: string }).kind === 'question-answer') as {
      text: string;
      question?: string;
      inputId?: string;
    }[];
    expect(qaRows).toHaveLength(2);
    expect(qaRows[0]).toMatchObject({ text: '中文', question: '语言？', inputId: 'call-lang' });
    expect(qaRows[1]).toMatchObject({ text: '长篇', question: '篇幅？', inputId: 'call-len' });
    expect(answerQuestion).toHaveBeenCalledWith(['中文', '长篇']);
    expect(resumeExecution.mock.calls[0][0]).toBe('中文\n长篇');
  });

  it('ASK-PARTIAL-ANSWER-1：漏答第 1 题只答第 2 题 ⇒ 答案按位落第 2 题，未答位出 unanswered 行', async () => {
    const h = setupInput();
    const { answerQuestion, resumeExecution } = mount(h);
    const qs: PendingQuestionDto[] = [
      { slot: 'q1', askCallId: 'call-lang', question: '语言？' },
      { slot: 'q2', askCallId: 'call-len', question: '篇幅？' },
    ];
    h.cast.runtimeFor().streaming = false;
    h.cast.runtimeFor().abortController = undefined;
    h.cast.askFor().setPending(qs);
    h.cast._turnStates.set(h.cast._currentSessionId, {
      phase: 'waiting',
      reason: 'ask',
      questions: qs,
    });

    // 等长同序：第 1 题空串（未答）、第 2 题有答案。压缩位次会让「长篇」前移贴到「语言？」头上。
    await h.cast.handleInput({ kind: 'answer', answers: ['', '长篇'] });

    // 判据①（位次）：内核收到的是**等长**数组，空位不删——压缩即错位
    expect(answerQuestion).toHaveBeenCalledWith(['', '长篇']);
    // 判据②（屏面同构）：未答位出「未回答」行而不是「你答：」空行；有答案位仍是 question-answer
    const rows = h.posted.filter((m) => (m as { type?: string }).type === 'user') as {
      kind?: string;
      text?: string;
      question?: string;
      inputId?: string;
    }[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ kind: 'unanswered', question: '语言？', inputId: 'call-lang' });
    expect(rows[0].text).toContain('[ASK_ABORTED]');
    expect(rows[1]).toMatchObject({
      kind: 'question-answer',
      text: '长篇',
      question: '篇幅？',
      inputId: 'call-len',
    });
    // 持续输入注入不含空答案（空行不进 prompt）
    expect(resumeExecution.mock.calls[0][0]).toBe('长篇');
  });

  it('ASK-PARTIAL-ANSWER-1：答案数与提问数不匹配 ⇒ 拒收留痕，不回填不续跑', async () => {
    const h = setupInput();
    const { answerQuestion, resumeExecution } = mount(h);
    const qs: PendingQuestionDto[] = [
      { slot: 'q1', askCallId: 'call-lang', question: '语言？' },
      { slot: 'q2', askCallId: 'call-len', question: '篇幅？' },
    ];
    h.cast.runtimeFor().streaming = false;
    h.cast.runtimeFor().abortController = undefined;
    h.cast.askFor().setPending(qs);
    h.cast._turnStates.set(h.cast._currentSessionId, {
      phase: 'waiting',
      reason: 'ask',
      questions: qs,
    });

    // 2 道题只给 1 条答案：位次已无从推断 ⇒ 宁可拒收，不按位瞎配
    await h.cast.handleInput({ kind: 'answer', answers: ['中文'] });

    expect(answerQuestion).not.toHaveBeenCalled();
    expect(resumeExecution).not.toHaveBeenCalled();
    expect(h.posted).toContainEqual(expect.objectContaining({ type: 'notice', level: 'error' }));
    // 拒收不得消费在途提问（用户还能重答）
    expect(h.cast.askFor().pendingQuestions()).toHaveLength(2);
  });

  it('ADR-043 回退面：内核未给题身份 ⇒ 批内仍逐条唯一（不退回「同批共享 ts 互相吃掉」）', async () => {
    const h = setupInput();
    mount(h);
    // 旧 dist / 身份缺失形态：askCallId 缺省，回退批内序号。
    // 判据不是「值等于什么」（回退值本就无跨面配对语义），而是「同批 N 条互不相同且非空」——
    // 否则去重键退化成 ts，同批共享 ms 级 ts ⇒ 只活第 1 条（ASK-MULTI-Q-1 真机实锤的返场伤）。
    const qs: PendingQuestionDto[] = [
      { slot: 'q1', question: '语言？' },
      { slot: 'q2', question: '篇幅？' },
    ];
    h.cast.runtimeFor().streaming = false;
    h.cast.runtimeFor().abortController = undefined;
    h.cast.askFor().setPending(qs);
    h.cast._turnStates.set(h.cast._currentSessionId, {
      phase: 'waiting',
      reason: 'ask',
      questions: qs,
    });

    await h.cast.handleInput({ kind: 'answer', answers: ['中文', '长篇'] });

    const qaRows = h.posted.filter((m) => (m as { kind?: string }).kind === 'question-answer') as {
      inputId?: string;
    }[];
    expect(qaRows).toHaveLength(2);
    expect(qaRows[0]!.inputId).toBeTruthy();
    expect(qaRows[1]!.inputId).toBeTruthy();
    expect(qaRows[0]!.inputId).not.toBe(qaRows[1]!.inputId);
  });

  it('错位 answer（waiting(pause) 相位收回答）→ 丢弃 + console.warn 留痕', async () => {
    const h = setupInput();
    const { answerQuestion, resumeExecution } = mount(h);
    const warnSpy = vi.spyOn(console, 'warn');
    // 相位：waiting/pause（非 ask——迟到/错位回答）
    h.cast.runtimeFor().streaming = false;
    h.cast.runtimeFor().abortController = undefined;
    h.cast.askFor().clearPending(); // 无在途提问
    h.cast._turnStates.set(h.cast._currentSessionId, { phase: 'waiting', reason: 'pause' });

    await h.cast.handleInput({ kind: 'answer', answers: ['迟到回答'] });

    // 内核零入口（不 answerQuestion / 不续跑）、无“你答”上屏
    expect(answerQuestion).not.toHaveBeenCalled();
    expect(resumeExecution).not.toHaveBeenCalled();
    expect(
      h.posted.filter((m) => (m as { kind?: string }).kind === 'question-answer'),
    ).toHaveLength(0);
    // T2 留痕：丢弃事实必须落日志（带相位上下文），排障时可查「为什么答了没反应」
    // （console.warn('错位回答已丢弃', phase, reason, answers.length) 首串 + 参数形态）
    const discardWarns = warnSpy.mock.calls.filter((args) =>
      String(args[0]).includes('错位回答已丢弃'),
    );
    expect(discardWarns).toHaveLength(1);
    expect(discardWarns[0][1]).toBe('waiting');
    expect(discardWarns[0][2]).toBe('pause');
    warnSpy.mockRestore();
  });

  it('错位 resume（idle 相位收继续）→ 丢弃 + console.warn 留痕', async () => {
    const h = setupInput();
    const { resumeExecution } = mount(h);
    const warnSpy = vi.spyOn(console, 'warn');
    // 相位：idle（无流、无挂起——resume 无意义）
    h.cast.runtimeFor().streaming = false;
    h.cast._turnStates.set(h.cast._currentSessionId, { phase: 'idle' });

    await h.cast.handleInput({ kind: 'resume' });

    expect(resumeExecution).not.toHaveBeenCalled();
    // T2 留痕：错位续跑同样必须落日志
    const discardWarns = warnSpy.mock.calls.filter((args) =>
      String(args[0]).includes('错位续跑已丢弃'),
    );
    expect(discardWarns).toHaveLength(1);
    expect(String(discardWarns[0][0])).toContain('idle');
    warnSpy.mockRestore();
  });

  it('waiting(pause) 态 resume → 纯续跑（resumeExecution 无文本身份）', async () => {
    const h = setupInput();
    const { resumeExecution } = mount(h);
    // 相位：waiting/pause（软暂停后流已收场，会话级 streaming=false）
    h.cast.runtimeFor().streaming = false;
    h.cast.runtimeFor().abortController = undefined;
    h.cast.askFor().clearPending();
    h.cast._turnStates.set(h.cast._currentSessionId, {
      phase: 'waiting',
      reason: 'pause',
      pausePending: false,
    });

    await h.cast.handleInput({ kind: 'resume' });

    expect(resumeExecution).toHaveBeenCalledTimes(1);
    expect(resumeExecution.mock.calls[0][0]).toBeUndefined();
    expect(resumeExecution.mock.calls[0][2]).toBeUndefined();
  });

  it('pausePending 窗口 send → 仍走插话（不得被默认档排队吞掉）', async () => {
    const h = setupInput();
    const { interject, chat } = mount(h);
    // 相位：waiting/pause + pausePending（用户刚点暂停、当前 step 未结束 ⇒ streaming 仍为真）。
    // 既有语义 = 插话 + 取消暂停（sendInput 的 streaming 分支）；默认档若不排等待态，
    // 这句会被静默改成「排队等续跑收场后另开一轮」——同一句话两种后果，属于行为改判。
    h.cast.runtimeFor().streaming = true;
    h.cast.runtimeFor().abortController = new AbortController();
    h.cast._turnStates.set(h.cast._currentSessionId, {
      phase: 'waiting',
      reason: 'pause',
      pausePending: true,
    });

    await h.cast.handleInput({ kind: 'send', text: '先别停，改成方案 B' });

    expect(interject).toHaveBeenCalledWith('先别停，改成方案 B');
    expect(chat).not.toHaveBeenCalled();
  });

  it('空文本 / 空 answers → 不发任何内核入口', async () => {
    const h = setupInput();
    const { interject, answerQuestion, resumeExecution, chat } = mount(h);
    h.cast.runtimeFor().streaming = true;
    h.cast.runtimeFor().abortController = new AbortController();
    h.cast._turnStates.set(h.cast._currentSessionId, { phase: 'running' });

    await h.cast.handleInput({ kind: 'send', text: '   ' });
    await h.cast.handleInput({ kind: 'answer', answers: [] });
    await h.cast.handleInput({ kind: 'answer' });

    expect(interject).not.toHaveBeenCalled();
    expect(answerQuestion).not.toHaveBeenCalled();
    expect(resumeExecution).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
  });

  it('INPUT-LIMIT-1：插话队列达上限 → 整条拒收，不排队不上屏，警告提示', async () => {
    const h = setupInput();
    const { interject, chat } = mount(h);
    // 上限裁决单一真源在内核：agent.interject() 达上限返回 'rejected-limit'（零入队零落盘），
    // 宿主只消费返回值——桩模拟内核满员拒收
    interject.mockResolvedValue('rejected-limit');
    h.cast.runtimeFor().streaming = true;
    h.cast.runtimeFor().abortController = new AbortController();
    h.cast._turnStates.set(h.cast._currentSessionId, { phase: 'running' });
    h.cast._queueFeature.enqueue(h.cast._currentSessionId, { text: '第 6 条' });

    h.cast._queueFeature.onQueuedMessage(
      { action: 'supplement', index: 0 },
      h.cast._currentSessionId,
    );
    await new Promise((r) => setTimeout(r, 0));

    // 整条拒收：不上屏（user 气泡 = 已入队的视觉镜像，判定后置）、不续跑
    expect(h.posted.filter((m) => (m as { type?: string }).type === 'user')).toHaveLength(0);
    expect(chat).not.toHaveBeenCalled();
    // 拒收必须提示（走既有 showWarningMessage 通道，零新增协议；文案 = l10n 英文键 + 数字）
    const { window } = await import('vscode');
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('pending interjections hit the'),
    );
  });

  it('INPUT-LIMIT-1：插话未达上限 → 正常入队即投回执（带真实轮身份）', async () => {
    const h = setupInput();
    const { interject } = mount(h);
    // 内核受理（未满员）→ 宿主投带真实 roundId 的入队回执
    interject.mockResolvedValue('queued');
    h.cast.runtimeFor().streaming = true;
    h.cast.runtimeFor().abortController = new AbortController();
    h.cast._turnStates.set(h.cast._currentSessionId, { phase: 'running' });
    h.cast._queueFeature.enqueue(h.cast._currentSessionId, { text: '第 5 条' });

    h.cast._queueFeature.onQueuedMessage(
      { action: 'supplement', index: 0 },
      h.cast._currentSessionId,
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(interject).toHaveBeenCalledTimes(1);
    expect(h.posted.filter((m) => (m as { echo?: string }).echo === 'enqueued')).toHaveLength(1);
  });

  it('INTERJECT-PERSIST-1：插话已生效但历史未写入 → 上屏 error 提示且不诱导重发', async () => {
    const h = setupInput();
    const { interject, chat } = mount(h);
    // 内核三态之一：'queued-unpersisted'（入队成功、appendUser 因目标轮不存在被 fail-closed）
    interject.mockResolvedValue('queued-unpersisted');
    h.cast.runtimeFor().streaming = true;
    h.cast.runtimeFor().abortController = new AbortController();
    h.cast._turnStates.set(h.cast._currentSessionId, { phase: 'running' });
    h.cast._queueFeature.enqueue(h.cast._currentSessionId, { text: '补充要求' });

    h.cast._queueFeature.onQueuedMessage(
      { action: 'supplement', index: 0 },
      h.cast._currentSessionId,
    );
    await new Promise((r) => setTimeout(r, 0));

    // ① 可见提示（复用流内 error 消息协议，零新增通道）
    // 文案真源已迁至 windowNotices.interjectUnsavedNotice（`vscode.l10n.t`，测试替身返回英文键），
    // 故断言键面语义而非中文：必须明说「已生效」且「无需重发」——后者是防双执行的文案判据。
    const errorMsg = h.posted.find((m) => (m as { type?: string }).type === 'error') as
      { message?: string } | undefined;
    expect(errorMsg?.message).toContain('took effect');
    expect(errorMsg?.message).toContain('No need to resend');
    // ② 不双执行：不发起新 chat、不重复入队
    expect(interject).toHaveBeenCalledTimes(1);
    expect(chat).not.toHaveBeenCalled();
  });

  it('INPUT-LIMIT-1：webview 镜像常量与内核真源同值（跨包数值漂移守卫）', async () => {
    // shared/constants.ts 的 MAX_PENDING_INTERJECTIONS 是内核真源的 webview 镜像
    // （webview 无法 import 内核包）——两处声明靠本守卫锁同值，任一侧改值漂移即红
    const { LOOP_CONSTANTS } = await import('@zooique/memora');
    expect(MAX_PENDING_INTERJECTIONS).toBe(LOOP_CONSTANTS.MAX_PENDING_INTERJECTIONS);
  });
});

// ═══════════════════════════════════════════════════════════
// HOST-CTX-4 注入型上下文：`@problems` 发送时刻采集 + 按源归因
//
// 守两条（对应四问的 ② 与 ④）：
//   ④ 采集时机 —— 上行只带**通道标记**，宿主在发送时刻才 getDiagnostics()；
//      挂载即取数 / 缓存快照都会让模型看到过期的一份（CTX-3 缓存撒谎同款病根）。
//   ② 承载位 —— 本轮注入量按源分项回推，合计 = 分项之和（webview 不得再算一遍）。
// ═══════════════════════════════════════════════════════════
describe('HOST-CTX-4 注入型上下文（@problems）', () => {
  /** 造一个落在首根 `/mock/workspace` 下的诊断分组（getDiagnostics 的返回形） */
  function diagGroup(rel: string, message: string, severity = 0) {
    const fsPath = join('/mock/workspace', ...rel.split('/'));
    return [
      { toString: () => `file://${fsPath}`, fsPath },
      [{ message, severity, range: { start: { line: 0, character: 0 } } }],
    ];
  }

  it('挂载 @problems → 发送时刻取数并注入信封（上行只带通道标记，不带任何内容）', async () => {
    const h = setupInput();
    const { chat } = mount(h);
    const vscodeMock = await import('vscode');
    (vscodeMock.languages.getDiagnostics as ReturnType<typeof vi.fn>).mockReturnValue([
      diagGroup('src/a.ts', 'boom'),
    ]);

    await h.cast.handleInput({ kind: 'send', text: '帮我修', injections: ['problems'] });

    const sent = chat.mock.calls[0][0] as string;
    expect(sent).toContain('[工作区诊断]');
    expect(sent).toContain('src/a.ts');
    expect(sent).toContain('boom');
    // 用户请求仍在信封末尾（剥离契约：回放可还原）
    expect(sent).toContain('帮我修');
  });

  it('未挂载 → 信封不含诊断块（反向守卫：不悄悄塞内容）', async () => {
    const h = setupInput();
    const { chat } = mount(h);
    const vscodeMock = await import('vscode');
    (vscodeMock.languages.getDiagnostics as ReturnType<typeof vi.fn>).mockReturnValue([
      diagGroup('src/a.ts', 'boom'),
    ]);

    await h.cast.handleInput({ kind: 'send', text: '普通提问' });

    expect(chat.mock.calls[0][0]).not.toContain('[工作区诊断]');
    expect(chat.mock.calls[0][0]).not.toContain('boom');
  });

  it('零诊断仍注入“事实行”（用户挂了标签却什么都没送出去 = 静默失败）', async () => {
    const h = setupInput();
    const { chat } = mount(h);
    const vscodeMock = await import('vscode');
    (vscodeMock.languages.getDiagnostics as ReturnType<typeof vi.fn>).mockReturnValue([]);

    await h.cast.handleInput({ kind: 'send', text: '有错吗', injections: ['problems'] });

    const sent = chat.mock.calls[0][0] as string;
    expect(sent).toContain('[工作区诊断]');
    expect(sent).toContain('没有错误或警告诊断');
  });

  it('回推 injection_summary：按源分项，合计 = 分项之和（唯一真源，webview 不再算）', async () => {
    const h = setupInput();
    mount(h);
    const vscodeMock = await import('vscode');
    (vscodeMock.languages.getDiagnostics as ReturnType<typeof vi.fn>).mockReturnValue([
      diagGroup('src/a.ts', 'boom'),
    ]);

    await h.cast.handleInput({ kind: 'send', text: '帮我修', injections: ['problems'] });

    const summary = h.posted.find((m) => (m as { type?: string }).type === 'injection_summary') as {
      summary: {
        segments: { source: string; injected: boolean; tokens?: number }[];
        total: number;
      };
    };
    expect(summary).toBeTruthy();
    // 活动文件也降为一个分项（本例无活动编辑器 ⇒ injected=false、无 tokens）
    const af = summary.summary.segments.find((s) => s.source === 'active-file');
    const pb = summary.summary.segments.find((s) => s.source === 'problems');
    expect(af?.injected).toBe(false);
    expect(pb?.injected).toBe(true);
    expect(typeof pb?.tokens).toBe('number');
    expect(summary.summary.total).toBe(
      summary.summary.segments.reduce((n, s) => n + (s.tokens ?? 0), 0),
    );
  });

  it('汇总先于活动文件投影回推（同批发、顺序在先：否则 chip 借不到本轮数字）', async () => {
    const h = setupInput();
    mount(h);
    const vscodeMock = await import('vscode');
    (vscodeMock.languages.getDiagnostics as ReturnType<typeof vi.fn>).mockReturnValue([]);

    await h.cast.handleInput({ kind: 'send', text: '走一轮', injections: ['problems'] });

    const types = h.posted.map((m) => (m as { type?: string }).type);
    const iSummary = types.indexOf('injection_summary');
    const iActive = types.lastIndexOf('active_file');
    expect(iSummary).toBeGreaterThanOrEqual(0);
    expect(iActive).toBeGreaterThanOrEqual(0);
    expect(iSummary).toBeLessThan(iActive);
  });

  it('取数失败不得让整条发送挂掉（信封里留一句事实，而非静默空块）', async () => {
    const h = setupInput();
    const { chat } = mount(h);
    const vscodeMock = await import('vscode');
    // getDiagnostics 抛错（现实中极少，但若发生：没有兜底 = 用户点发送后毫无反应，
    // 正是本项目已踩过四次的「静默失败」族）
    (vscodeMock.languages.getDiagnostics as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('diagnostics blew up');
    });

    await h.cast.handleInput({ kind: 'send', text: '帮我修', injections: ['problems'] });

    // ① 消息照常发出（不挂）
    expect(chat).toHaveBeenCalledTimes(1);
    const sent = chat.mock.calls[0][0] as string;
    // ② 信封里有**事实**：挂了但没拿到 ⇒ 模型知道，而不是收到空块后凭空编诊断
    expect(sent).toContain('[工作区诊断]');
    expect(sent).toContain('采集失败');
    expect(sent).toContain('帮我修');
  });

  it('带图 send：回声消息带 attachments + attachmentUris（运行时这条路不经 rounds 投影）', async () => {
    const h = setupInput();
    const { chat } = mount(h);
    const image: ImageRef = {
      sha256: 'a1b2c3d4e5f6',
      mime: 'image/png',
      width: 8,
      height: 8,
      bytes: 64,
      name: '截图.png',
    };

    await h.cast.handleInput({ kind: 'send', text: '看图', attachments: [image] });

    // 内核侧拿到同一份真值（chat 第三参）；上屏回声必须带同一份，否则「刚发出的图」
    // 要等重放才有缩略图——那是半修（渲染层无法自造 URL）
    expect((chat.mock.calls[0] as unknown[])[2]).toEqual([image]);
    const echo = h.posted.find((m) => (m as { type?: string }).type === 'user') as {
      attachments?: readonly ImageRef[];
      attachmentUris?: Record<string, string>;
    };
    expect(echo.attachments).toEqual([image]);
    // 替身 asWebviewUri 恒定返回 mock://script ⇒ 键必须是 sha256（不是下标、不是文件名）
    expect(echo.attachmentUris).toEqual({ a1b2c3d4e5f6: 'mock://script' });
  });

  it('无图 send：回声消息不多出任何附件字段（形状与升级前逐字一致）', async () => {
    const h = setupInput();
    mount(h);

    await h.cast.handleInput({ kind: 'send', text: '纯文字' });

    const echo = h.posted.find((m) => (m as { type?: string }).type === 'user') as Record<
      string,
      unknown
    >;
    expect('attachments' in echo).toBe(false);
    expect('attachmentUris' in echo).toBe(false);
  });
});

describe('IMG-8 · 宿主兜底：三维聚合限额（与 webview 预检同判据，拒收走可见通知）', () => {
  function makeImage(i: number, over: Partial<ImageRef> = {}): ImageRef {
    return {
      sha256: `img-${i}`,
      mime: 'image/png',
      width: 8,
      height: 8,
      bytes: 64,
      name: `img-${i}.png`,
      ...over,
    };
  }

  it('张数超限（6 张）⇒ showWarningMessage 拒收 + 不进内核 chat（窗口真源 = providerStore）', async () => {
    const h = setupInput();
    const { chat } = mount(h);
    (
      h.cast as unknown as { _providerStore: { getActive: () => Promise<unknown> } }
    )._providerStore.getActive = async () => ({ contextWindow: 8000 });
    const { window } = await import('vscode');

    await h.cast.handleInput({
      kind: 'send',
      text: '看图',
      attachments: Array.from({ length: 6 }, (_, i) => makeImage(i)),
    });

    expect(chat).not.toHaveBeenCalled();
    // 拒收提示 = l10n 英文键（数字由共享判据字段带入，此处只钉键面语义，不钉内核常量数值）
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('exceed the limit of'),
    );
    // 拒收也**不回声**：图没发出去，屏上不能出现「已发送」假象
    expect(h.posted.find((m) => (m as { type?: string }).type === 'user')).toBeUndefined();
  });

  it('token 维超限（单张图 vs 极小窗口）⇒ 同判据拦下（宿主按内核 imageTokens 累计）', async () => {
    const h = setupInput();
    const { chat } = mount(h);
    (
      h.cast as unknown as { _providerStore: { getActive: () => Promise<unknown> } }
    )._providerStore.getActive = async () => ({ contextWindow: 2000 });
    const { window } = await import('vscode');

    await h.cast.handleInput({
      kind: 'send',
      text: '看大图',
      // 单张封顶 1568 token（内核 IMAGE_TOKEN_UPPER_BOUND）⇒ 单张触发须窗口 × 25% < 1568
      attachments: [makeImage(0, { width: 10000, height: 10000 })],
    });

    expect(chat).not.toHaveBeenCalled();
    expect(window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('token'));
  });

  it('反例：窗口未配置（getActive 返回 undefined）⇒ token 维跳过，小图照常发送', async () => {
    const h = setupInput();
    const { chat } = mount(h);
    (
      h.cast as unknown as { _providerStore: { getActive: () => Promise<unknown> } }
    )._providerStore.getActive = async () => undefined;

    await h.cast.handleInput({ kind: 'send', text: '看图', attachments: [makeImage(0)] });

    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe('会话结构操作 · 删除问答后 live 现场必须作废（防已删内容被重放复活）', () => {
  it('truncateTurnCore 删除成功 ⇒ 清 liveBuffer：已删轮的 user 气泡不得由软暂停现场并回', async () => {
    const h = setupInput();
    mount(h);
    const c = h.cast as unknown as {
      runtimeFor(sessionId?: string): { streaming: boolean; liveBuffer?: unknown };
      sessionStore: unknown;
      _viewLoader: unknown;
      /** 删除问答已随域外置（B9-D-3），经面板字段 `_turnOps` 驱动 */
      _turnOps: { deleteTurnFrom(roundId: string): Promise<void> };
    };
    c.runtimeFor().streaming = false;
    c._viewLoader = () => [];
    // 数据层不参与本判据：只验「删成功后现场作废」这个副作用（truncateFrom 本身有独立单测）
    c.sessionStore = {
      truncateFrom: () => ({ ok: true, removedIds: [], removedUserText: '已删轮的提问' }),
    };
    // 软暂停刻意保留的 live 现场（consumeFlow finally 的 pausedOnPurpose）：
    // 轮已删而现场还在 ⇒ 重放经 buildLiveTurnFromBuffer 把 seedUserMessage 并回投影 ⇒ 气泡复活
    c.runtimeFor().liveBuffer = {
      sessionId: '2026-09-23-test',
      eventsByRound: new Map(),
      textByRound: new Map(),
      currentRoundKey: 'round-a',
      seedUserMessage: { content: '已删轮的用户提问' },
    };
    const { window } = await import('vscode');
    vi.mocked(window.showWarningMessage).mockResolvedValue('Delete' as never);

    await c._turnOps.deleteTurnFrom('round-a');

    // 变异锚：删掉 `runtimeFor().liveBuffer = undefined` ⇒ 本例红在 toBeUndefined
    //（真机实证：删除中断轮后残留提问气泡，重启才消失；重启即现场为空）
    expect(c.runtimeFor().liveBuffer).toBeUndefined();
  });

  it('反例：锚未命中（truncateFrom 未删任何轮）⇒ 现场保留，不白丢软暂停内容', async () => {
    const h = setupInput();
    mount(h);
    const c = h.cast as unknown as {
      runtimeFor(sessionId?: string): { streaming: boolean; liveBuffer?: unknown };
      sessionStore: unknown;
      /** 删除问答已随域外置（B9-D-3），经面板字段 `_turnOps` 驱动 */
      _turnOps: { deleteTurnFrom(roundId: string): Promise<void> };
    };
    c.runtimeFor().streaming = false;
    c.sessionStore = { truncateFrom: () => ({ ok: false, removedIds: [] }) };
    const buffer = {
      sessionId: '2026-09-23-test',
      eventsByRound: new Map(),
      textByRound: new Map(),
    };
    c.runtimeFor().liveBuffer = buffer;
    const { window } = await import('vscode');
    vi.mocked(window.showWarningMessage).mockResolvedValue('Delete' as never);

    await c._turnOps.deleteTurnFrom('round-miss');

    // 什么都没删 ⇒ 不得清现场（否则暂停中的半截正文丢失，见 consumeFlow finally 注释）
    expect(c.runtimeFor().liveBuffer).toBe(buffer);
  });
});

// ═══════════════════════════════════════════════════════════
// E4 批 1：流运行态 / ask 协调器按会话命名空间化（结构判据，行为不变）
// ═══════════════════════════════════════════════════════════
// 变异锚：把 runtimeFor / askFor 改回「单份字段」⇒ 本例红在 B 会话读到 A 的 streaming/提问。
// 本文件其余用例全绿也拦不住该退化（它们只跑单会话，单份字段恰好多相吻合）——
// 这正是本片必须先立这条判据的原因。
describe('E4 批 1 · 流运行态按会话命名空间化', () => {
  it('同会话恒同一对象；A 会话的流状态与在途提问不渗到 B 会话', () => {
    const h = setupInput();
    const c = h.cast;
    c._currentSessionId = 'sid-a';
    // 同会话取两次 = 同一引用（懒建后不再新建）
    expect(c.runtimeFor('sid-a')).toBe(c.runtimeFor('sid-a'));
    c.runtimeFor().streaming = true;
    c.askFor().setPending([{ slot: 'q1', question: 'A 会话的提问' } as never]);

    // 切到 B：读到的是 B 自己的空记录（旧单份字段会让 A 的 streaming / 提问原样泄漏）
    c._currentSessionId = 'sid-b';
    expect(c.runtimeFor().streaming).toBe(false);
    expect(c.askFor().pendingQuestions()).toEqual([]);
    // 不同会话 = 不同对象
    expect(c.runtimeFor('sid-b')).not.toBe(c.runtimeFor('sid-a'));

    // 切回 A：状态还在（「切走不杀实例」的同一条语义）
    c._currentSessionId = 'sid-a';
    expect(c.runtimeFor().streaming).toBe(true);
    expect(c.askFor().pendingQuestions()).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════════════════════
// 0.9.0 会话级钉住：`input.kind='pin'` 即时落盘 / 无会话受理 / running 受理 / merge 不抹
// ═══════════════════════════════════════════════════════════
// 变异锚：删掉 `kind='pin'` 分支 ⇒「即时落盘」「running 受理」红；把它挪到 `isDraft` / 无会话
// 守卫之后 ⇒「无会话受理」红（该态会被守卫拦成「请先新建会话」提示）。
// ⚠️ 不设「send 草稿补落」的锚：本文件没有能真正 flush 草稿的夹具（`mount()` 直注会话 id、
// `_draft` 未进入草稿态），该分支在此测不出差别——只断言「函数被调用」的锚是假绿，故不写。
describe('0.9.0 会话级钉住 · 落盘语义', () => {
  it('pin 即时落盘：锁/解锁是动作、动作即写会话元数据（不建轮、不发 chat）', async () => {
    const h = setupInput();
    const { chat } = mount(h);
    h.cast._turnStates.set(h.cast._currentSessionId, { phase: 'idle' });

    await h.cast.handleInput({
      kind: 'pin',
      refs: [
        { path: 'src/foo.ts', kind: 'file', pinned: true },
        { path: 'src/bar.ts', kind: 'file' }, // 未锁的不得进清单
      ],
      skillName: '正常技能',
      skillPinned: true,
    });

    expect(h.store.getSessionMeta('2026-09-23-test')?.pinnedItems).toEqual([
      { kind: 'file', path: 'src/foo.ts' },
      { kind: 'skill', name: '正常技能' },
    ]);
    expect(chat).not.toHaveBeenCalled();
    expect(h.posted.some((m) => (m as { type?: string }).type === 'user')).toBe(false);
  });

  it('pin 解锁清空：再次 pin 未带钉住项 ⇒ pinnedItems 变空数组（不残留旧锁）', async () => {
    const h = setupInput();
    mount(h);
    await h.cast.handleInput({
      kind: 'pin',
      refs: [{ path: 'src/foo.ts', kind: 'file', pinned: true }],
    });
    await h.cast.handleInput({ kind: 'pin', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    expect(h.store.getSessionMeta('2026-09-23-test')?.pinnedItems).toEqual([]);
  });

  it('pin 在 running 相位也受理（不插话、不中断），且不依赖 agent 存在', async () => {
    const h = setupInput();
    const { interject } = mount(h);
    h.cast.runtimeFor().streaming = true;
    h.cast.runtimeFor().abortController = new AbortController();
    h.cast._turnStates.set(h.cast._currentSessionId, { phase: 'running' });

    await h.cast.handleInput({
      kind: 'pin',
      refs: [{ path: 'src/foo.ts', kind: 'file', pinned: true }],
    });

    expect(h.store.getSessionMeta('2026-09-23-test')?.pinnedItems).toEqual([
      { kind: 'file', path: 'src/foo.ts' },
    ]);
    expect(interject).not.toHaveBeenCalled();
  });

  it('无会话态 pin 直接受理：不惊动「请先新建会话」守卫，且不写任何元数据（草稿期无载体 ⇒ 不落盘）', async () => {
    const h = setupInput();
    mount(h);
    h.cast._currentSessionId = '';
    // 装配期可能已有下行消息：只看 pin 之后新增的那一段
    const before = h.posted.length;

    await h.cast.handleInput({
      kind: 'pin',
      refs: [{ path: 'src/foo.ts', kind: 'file', pinned: true }],
      skillName: '正常技能',
      skillPinned: true,
    });

    // 守卫链（isDraft / _agent / 无会话）都在 pin 分支之后：一旦该分支挪位，
    // 这一段会多出「请先点击上方「＋」新建会话」的 info 提示（用户锁一下就被打断）
    const after = h.posted.slice(before);
    expect(after.some((m) => (m as { type?: string }).type === 'notice')).toBe(false);
    // 无会话 = 无元数据载体 ⇒ 本次加锁没有任何落点（这就是「草稿期锁了没发会白锁」的成因）
    expect(h.store.getSessionMeta('')).toBeUndefined();
  });

  it('merge 保护：更新无关字段（显式 undefined）不抹既有钉住清单', () => {
    const h = setupInput();
    const id = '2026-09-23-test';
    // 先造一条会话（createSession 之外的直接 meta 写入按 store 契约即可）
    h.store.updateSessionMeta(id, { pinnedItems: [{ kind: 'skill', name: '正常技能' }] });
    // 模拟「其它写方只改别的字段」：pinnedItems 显式 undefined（缺省不提供）
    h.store.updateSessionMeta(id, { activeRolePackName: '某个角色包', pinnedItems: undefined });
    expect(h.store.getSessionMeta(id)?.pinnedItems).toEqual([{ kind: 'skill', name: '正常技能' }]);
    // 清空钉住传 `[]`（已定义）⇒ 正常覆盖（保护不得把「主动清空」也吞掉）
    h.store.updateSessionMeta(id, { pinnedItems: [] });
    expect(h.store.getSessionMeta(id)?.pinnedItems).toEqual([]);
  });
});

describe('会话引用（SESSION-REF-1）：发送前校验 sid 存在', () => {
  it('存在会话 → 信封含会话指针块（只给摘要读法），用户请求仍居末', async () => {
    const h = setupInput();
    const { chat } = mount(h);
    const warning = (await import('vscode')).window.showWarningMessage as ReturnType<typeof vi.fn>;
    warning.mockClear();

    await h.cast.handleInput({
      kind: 'send',
      text: '看看那边进展',
      sessionRefs: [{ sessionId: '2026-09-23-test', title: '旧会话' }],
    });

    const sent = chat.mock.calls[0][0] as string;
    expect(sent).toContain('[引用会话]');
    expect(sent).toContain('2026-09-23-test');
    expect(sent).toContain('read_memory_summary');
    expect(sent).toContain('看看那边进展');
    expect(warning).not.toHaveBeenCalled();
  });

  it('失效 sid → 剔除 + 可见警告，不喂死指针（消息照发）', async () => {
    const h = setupInput();
    const { chat } = mount(h);
    const warning = (await import('vscode')).window.showWarningMessage as ReturnType<typeof vi.fn>;
    warning.mockClear();

    await h.cast.handleInput({
      kind: 'send',
      text: '看看那边进展',
      sessionRefs: [{ sessionId: '2025-01-01-gone', title: '已删会话' }],
    });

    expect(chat).toHaveBeenCalledTimes(1);
    const sent = chat.mock.calls[0][0] as string;
    // 死指针整块不出现（连 sid 都不给模型），用户请求照常发出
    expect(sent).not.toContain('[引用会话]');
    expect(sent).not.toContain('2025-01-01-gone');
    expect(sent).toContain('看看那边进展');
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('已删会话'));
  });

  it('混合（一个有效一个失效）→ 只保留有效项，警告点名失效项', async () => {
    const h = setupInput();
    const { chat } = mount(h);
    const warning = (await import('vscode')).window.showWarningMessage as ReturnType<typeof vi.fn>;
    warning.mockClear();

    await h.cast.handleInput({
      kind: 'send',
      text: '对比一下',
      sessionRefs: [
        { sessionId: '2026-09-23-test', title: '旧会话' },
        { sessionId: '2025-01-01-gone', title: '已删会话' },
      ],
    });

    const sent = chat.mock.calls[0][0] as string;
    expect(sent).toContain('2026-09-23-test');
    expect(sent).not.toContain('2025-01-01-gone');
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('已删会话'));
    expect(warning).toHaveBeenCalledWith(expect.not.stringContaining('旧会话'));
  });
});

/**
 * 插话「吸收时上屏」宿主侧测试（方案：呈现 ⟺ 事实——排队中不上屏，消费/丢弃按事实分流）
 *
 * 覆盖三件事：
 *   ① 入队受理即 post type:'user' 回执（带真实 roundId/ts/echo）——interject 已
 *      「先入队、后落盘」，呈现同一次落盘事实而非超前消息；拒收零上屏；
 *   ② 三条丢弃路径（删除单条 / 全部清空 / 停止放弃检查点）发 pending_discarded 信号，
 *      载荷 = 被丢条目文本（先读后丢），且信号先于新快照 turn_update（FIFO 时序契约）；
 *   ③ 丢弃信号唯一发点 postPendingDiscarded 的空载荷 no-op。
 *
 * webview 侧 diff 分流（消失条目命中信号 = 丢弃不上屏；未命中 = 消费上屏）归
 * chatViewInterject.test.ts（jsdom），本文件只管宿主出口。
 */
// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import type { Agent } from '@zooique/memora';
import { WorkspaceSessionStore } from '../../extension/host/sessionStore.js';
import { WorkspaceRoundStore } from '../../extension/host/workspaceRoundStore.js';
import { MemoraChatViewProvider } from '../panels/chatPanel.js';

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
    file: (p: string) => ({ fsPath: p, toString: () => 'mock://file' }),
    fsPath: '/mock',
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
    // 活动文件 chip 的两条 workspace 侧订阅（同文件被编辑 / 保存翻 isDirty）
    onDidChangeTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
    onDidSaveTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
  },
}));

/** 可变队列桩：interject/remove/clear 真实改数组（宿主「先读后丢」依赖读删间的真实变化） */
function interjectAgentStub(items: string[]): Agent {
  return {
    interject: async (text: string) => {
      items.push(text);
      // 三态受理结果：默认走「已入队且已落盘」
      return 'queued' as const;
    },
    getPendingInterjections: () => [...items],
    removePendingInterject: (index: number) => {
      if (index < 0 || index >= items.length) return false;
      items.splice(index, 1);
      return true;
    },
    clearPendingInterjections: () => {
      const n = items.length;
      items.length = 0;
      return n;
    },
    isPausePending: () => false,
    discardCurrentCheckpoint: () => true,
    // 停止 = 收场（ADR-044 决策 3）：pending 态 handleStop 经内核 abandonTurn 收场 + 弃检查点
    currentRoundId: () => 'r-interject', // 在途轮身份：随 interrupted 收场透出（底栏归属用）
    abandonTurn: async () => true,
    security: { onWriteConfirmation: () => () => {}, onAudit: () => () => {} },
  } as unknown as Agent;
}

interface HostCast {
  _agent: Agent;
  _currentSessionId: string;
  _view: unknown;
  _sessionAgents: Map<string, Agent>;
  /** 视图路由替身：只认 sid 绑定，捕获按会话投影的帧 */
  _views: {
    hasSession: (sessionId: string) => boolean;
    post: (msg: unknown, primary: unknown, opts?: { sessionId?: string }) => unknown;
  };
  _flowGate: { run<T>(sessionId: string, fn: () => T): T };
  /** E4 批 1：原 _streaming / _abortController 单份字段已按会话命名空间化 */
  runtimeFor(sessionId?: string): { streaming: boolean; abortController?: AbortController };
  sendInput(
    input: string,
    skillName?: string,
    refs?: unknown,
    injections?: unknown,
    attachments?: unknown,
    sessionId?: string,
  ): Promise<void>;
  /** 远程桥插话入口（运行控制域窄面，与 sendInput 的流式分支同一实现） */
  hostedRunControl: {
    interjectInput(
      sessionId: string,
      input: string,
    ): Promise<'queued' | 'queued-unpersisted' | 'rejected-limit' | 'not-running'>;
  };
  syncPendingQueue(force?: boolean, sessionId?: string): void;
}

/** 装配：provider + postMessage 捕获 + resolveWebviewView 真实注册（路由驱动） */
function setup(items: string[]) {
  const dir = __dirname;
  const roundStore = new WorkspaceRoundStore(dir);
  roundStore.load();
  const store = new WorkspaceSessionStore(dir, roundStore);
  store.load();
  const provider = new MemoraChatViewProvider(
    { fsPath: '/mock/uri' } as never,
    store,
    {} as never,
    '/mock/workspace',
  );
  // 与本用例无关的三件事桩掉：HTML 渲染 / 编辑器追踪 / Agent 装配（后者 async 且要真配置）
  const p = provider as unknown as {
    render(): void;
    ensureAgent(): Promise<void>;
  };
  p.render = () => {};
  p.ensureAgent = async () => {};
  const posted: Array<Record<string, unknown>> = [];
  let receive: ((msg: unknown) => void) | undefined;
  const webviewView = {
    webview: {
      asWebviewUri: () => ({ toString: () => 'mock://script' }),
      options: {},
      html: '',
      postMessage: (msg: unknown) => {
        posted.push(msg as Record<string, unknown>);
        return Promise.resolve(true);
      },
      onDidReceiveMessage: (cb: (msg: unknown) => void) => {
        receive = cb;
        return { dispose: () => {} };
      },
    },
    onDidDispose: () => ({ dispose: () => {} }),
  } as never;
  (provider as unknown as { _view: unknown })._view = webviewView;
  provider.resolveWebviewView(webviewView, {} as never, {} as never);
  const cast = provider as unknown as HostCast;
  cast._agent = interjectAgentStub(items);
  return {
    posted,
    cast,
    receive: (msg: unknown): void => receive?.(msg),
  };
}

/** 取丢弃信号消息（无则 null） */
function takeDiscarded(posted: Array<Record<string, unknown>>): { items: string[] } | null {
  const d = posted.find((m) => m.type === 'pending_discarded');
  return d ? (d as { items: string[] }) : null;
}

describe('插话吸收时上屏 · 宿主出口（chatPanel）', () => {
  it('interject 入队受理即 post 回执：带真实 roundId/ts/echo（变异删 echo 或 roundId 即红）', async () => {
    const h = setup([]);
    h.cast.runtimeFor().streaming = true;
    h.cast.runtimeFor().abortController = new AbortController();
    await h.cast.sendInput('排队中的补充');
    const echo = h.posted.find((m) => m.type === 'user' && m.echo === 'enqueued');
    expect(echo).toBeDefined();
    expect(echo!.text).toBe('排队中的补充');
    expect(echo!.kind).toBe('supplement');
    expect(echo!.roundId).toBe('r-interject');
    expect(typeof echo!.ts).toBe('string');
  });

  it('删除单条 → pending_discarded 携带被删文本，且先于新快照 turn_update（FIFO 时序契约）', async () => {
    const items = ['甲补充', '乙补充'];
    const h = setup(items);
    h.receive({ type: 'remove_pending_item', index: 0 });
    const d = takeDiscarded(h.posted);
    expect(d).not.toBeNull();
    expect(d!.items).toEqual(['甲补充']);
    // 时序契约：信号帧必须先于携带新快照的 turn_update 帧
    const signalIdx = h.posted.findIndex((m) => m.type === 'pending_discarded');
    const snapshotIdx = h.posted.findIndex(
      (m) => m.type === 'turn_update' && m.pendingQueue !== undefined,
    );
    expect(signalIdx).toBeGreaterThanOrEqual(0);
    expect(snapshotIdx).toBeGreaterThan(signalIdx);
  });

  it('全部清空 → pending_discarded 携带全部被丢文本，且先于新快照 turn_update（FIFO 时序契约）', async () => {
    const items = ['甲补充', '乙补充', '丙补充'];
    const h = setup(items);
    h.receive({ type: 'clear_pending_queue' });
    const d = takeDiscarded(h.posted);
    expect(d).not.toBeNull();
    expect(d!.items).toEqual(['甲补充', '乙补充', '丙补充']);
    // 时序契约：信号帧必须先于携带新快照的 turn_update 帧（与删除单条路径同款断言）
    const signalIdx = h.posted.findIndex((m) => m.type === 'pending_discarded');
    const snapshotIdx = h.posted.findIndex(
      (m) => m.type === 'turn_update' && m.pendingQueue !== undefined,
    );
    expect(signalIdx).toBeGreaterThanOrEqual(0);
    expect(snapshotIdx).toBeGreaterThan(signalIdx);
  });

  it('停止（paused 态放弃检查点）→ 协同清理的排队插话同样发丢弃信号，且先于新快照 turn_update（FIFO 时序契约）', async () => {
    const items = ['暂停前的补充'];
    const h = setup(items);
    // 造 paused 相位：sessionManager.status = 'paused'（handleStop 走收场分支的判据）
    (h.cast._agent as unknown as { sessionManager: unknown }).sessionManager = {
      status: 'paused',
    };
    h.receive({ type: 'stop' });
    // handleStop 自 ADR-044 起为 async（收场要等内核 appendInterrupted 落盘）⇒ 必须等微任务排空
    await new Promise((r) => setTimeout(r, 0));
    const d = takeDiscarded(h.posted);
    expect(d).not.toBeNull();
    expect(d!.items).toEqual(['暂停前的补充']);
    // 时序契约（三条丢弃路径同款断言）：信号后必跟快照帧——变异：删掉 handleStop 的
    // syncPendingQueue() 调用 ⇒ 快照缺失，本断言红（缓冲残留契约被锁定）
    const signalIdx = h.posted.findIndex((m) => m.type === 'pending_discarded');
    const snapshotIdx = h.posted.findIndex(
      (m) => m.type === 'turn_update' && m.pendingQueue !== undefined,
    );
    expect(signalIdx).toBeGreaterThanOrEqual(0);
    expect(snapshotIdx).toBeGreaterThan(signalIdx);
  });

  it('删除越界（队列未变）→ 零信号零误报', () => {
    const h = setup(['甲补充']);
    h.receive({ type: 'remove_pending_item', index: 5 });
    expect(takeDiscarded(h.posted)).toBeNull();
  });

  it('助手会话 sid ≠ current：入队与消费在流内都按 sid 投影，给 webview 成对快照', async () => {
    const sid = '2026-11-22-assistant';
    const currentItems: string[] = [];
    const sidItems: string[] = [];
    const h = setup(currentItems);
    h.cast._sessionAgents.set(sid, interjectAgentStub(sidItems));
    h.cast.runtimeFor(sid).streaming = true;
    h.cast.runtimeFor(sid).abortController = new AbortController();
    // 先让侧栏会话投一个非空长度：单份缓存会据此把助手会话的入队误判成「长度未变」
    currentItems.push('侧栏补充');
    h.cast.syncPendingQueue(false);

    const sidPosted: Array<Record<string, unknown>> = [];
    h.cast._views = {
      hasSession: (id) => id === sid,
      post: (msg, _primary, opts) => {
        if (opts?.sessionId === sid) sidPosted.push(msg as Record<string, unknown>);
        return true;
      },
    };
    await h.cast.sendInput('跨会话补充', undefined, undefined, undefined, undefined, sid);
    // 消费发生在助手流的异步上下文里：旧「当前会话后台闸」会在此早退
    h.cast._flowGate.run(sid, () => {
      sidItems.length = 0;
      h.cast.syncPendingQueue(false, sid);
    });

    const snapshots = sidPosted
      .filter((m) => m.type === 'turn_update' && m.pendingQueue !== undefined)
      .map((m) => m.pendingQueue);
    expect(snapshots).toEqual([['跨会话补充'], []]);
  });
});

describe('远程桥插话入口 · interjectInput', () => {
  it('非运行态 → not-running：零入队、零回执（不静默当已发送）', async () => {
    const items: string[] = [];
    const h = setup(items);
    // runtime 默认 streaming=false：没有可在下一 step 边界消费插话的活轮
    await expect(
      h.cast.hostedRunControl.interjectInput(h.cast._currentSessionId, '补充'),
    ).resolves.toBe('not-running');
    expect(items).toEqual([]);
    expect(h.posted.find((m) => m.type === 'user' && m.echo === 'enqueued')).toBeUndefined();
  });

  it('运行中 → queued：入队一次 + 回执，且不调用 chat（不新开轮）', async () => {
    const items: string[] = [];
    const h = setup(items);
    const chatSpy = vi.fn();
    (h.cast._agent as unknown as { chat: unknown }).chat = chatSpy;
    h.cast.runtimeFor().streaming = true;
    h.cast.runtimeFor().abortController = new AbortController();
    await expect(
      h.cast.hostedRunControl.interjectInput(h.cast._currentSessionId, '排队中的补充'),
    ).resolves.toBe('queued');
    // 插话落的是内核队列（下一 step 边界消费），不是新开一轮 chat()
    expect(items).toEqual(['排队中的补充']);
    expect(chatSpy).not.toHaveBeenCalled();
    const echo = h.posted.find((m) => m.type === 'user' && m.echo === 'enqueued');
    expect(echo).toBeDefined();
    expect(echo!.text).toBe('排队中的补充');
  });

  it('内核满员 → rejected-limit：原样透传，零回执零上屏', async () => {
    const items: string[] = [];
    const h = setup(items);
    (h.cast._agent as unknown as { interject: unknown }).interject = async () =>
      'rejected-limit' as const;
    h.cast.runtimeFor().streaming = true;
    h.cast.runtimeFor().abortController = new AbortController();
    await expect(
      h.cast.hostedRunControl.interjectInput(h.cast._currentSessionId, '补充'),
    ).resolves.toBe('rejected-limit');
    expect(h.posted.find((m) => m.type === 'user' && m.echo === 'enqueued')).toBeUndefined();
  });
});

/**
 * chatPanel 流完整性 + agent 强制依赖面守卫（2026-10-17 补测批次）
 *
 * 两类此前的结构性盲区：
 *
 * ① **流被静默截断无人知晓**（P1-1）
 *    `postTurnUpdate` 现在是 `_agent` 的多个方法的强制消费者（如 `isPausePending()`），
 *    替身缺任一方法即 TypeError。关键在于**这个错从哪里冒出来**：
 *      · `postTurnUpdate` 的运行态起点投影在 `consumeFlow` 的 try **之前**
 *        ⇒ 抛出逃出 consumeFlow，被 **runFlow 的 catch** 捕获并降级成一条
 *        `post({type:'error'})` notice ⇒ **整条流被截断，而 await 方的 promise 正常 resolve**；
 *      · `consumeFlow` 内的续跑投影点在 try **内部** ⇒ 被 consumeFlow 的 catch 吞掉，
 *        只丢一次投影。
 *    ⇒ 凡「只看 interject/resumeExecution 调用次数」的用例（如 chatPanelInput.test.ts 的多条），
 *       在这类截断面前**全部保持全绿**。本文件把「流没有静默中断」钉成显式契约。
 *
 * ② **没有任何守卫界定「哪些 agent 方法是强制依赖」**（P1-2）
 *    同一个 `postTurnUpdate` 内并存两套**互相矛盾**的写法：
 *      - 严格（缺方法必抛）：`isPausePending` / `getEffectiveMaxTokens`
 *      - 宽松（给替身开后门）：`getPendingInterjections?.()` —— 双 optional，
 *        且 `syncPendingQueue` 注释明文写着「测试桩可能缺该方法——缺则跳过」。
 *    ⇒ 把方法上下游挪一挪（给严格项补 `?.`、或给宽松项去掉 `?.`）**不会有任何测试变红**。
 *   本文件从源码提取真实写法并与显式登记的表比对 ⇒ 新增/改动阳离子面孔必须自觉登记。
 *
 * ⚠ 变异验证靶标：
 *   把 `chatPanel` 里 `isPausePending` 的调用改成 `isPausePending?.()` → 「依赖面」+「矩阵」两处转红；
 *   把 `getPendingInterjections?.()` 的双 optional 去掉 → 「宽松面」断言转红；
 *   在 chatPanel 里新增一个 `this._agent?.foo()` 而不登记 → 「登记完整性」转红；
 *   把 runFlow 的 catch 去掉（让流错误直接抛）→ 「流截断可见性」用例转红。
 */
// @vitest-environment node
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach } from 'vitest';
// 临时目录统一入口：建目录 + 模块顶层注册清理（禁止裸 mkdtempSync，见 helpers/tmpDir.ts）
import { makeTempDir } from '../../__tests__/helpers/tmpDir.js';
import type { Agent } from '@zooique/memora';
import type * as vscode from 'vscode';
import { ProviderStore } from '../../extension/providers/providerStore.js';
import { WorkspaceSessionStore } from '../../extension/host/sessionStore.js';
import { WorkspaceRoundStore } from '../../extension/host/workspaceRoundStore.js';
import { MemoraChatViewProvider } from '../panels/chatPanel.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CHAT_PANEL_PATH = join(HERE, '..', 'panels', 'chatPanel.ts');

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
  },
}));

/** 单轮正常结束的 chat 流：thinking + step_boundary + 文本，收场走 done 分支 */
function normalFlow(
  roundId: string,
): AsyncGenerator<{ type: string; roundId: string; [k: string]: unknown }> {
  return (async function* () {
    yield { type: 'thinking', phase: 'processing', roundId };
    yield { type: 'text', content: 'hi', roundId };
    yield { type: 'step_boundary', roundId };
  })();
}

interface FlowStubOptions {
  /** 省略任意一个方法 ⇒ 模拟「替身缺该强制依赖」的完整补给链断裂 */
  omit?: string[];
}

/**
 * 完整 agent 替身（字段按 chatPanel 强制依赖面逐项补齐）
 *
 * ⚠ 替身契约单点：这里的每个方法都是 `postTurnUpdate` / 流尾的真实消费面，
 *   缺任一项都会让 pytest 走 ranFlow catch 的 error 消息路径，而非「测试正常通过」。
 */
function flowAgentStub(opts: FlowStubOptions = {}): Agent {
  const omitted = new Set(opts.omit ?? []);
  const members: Record<string, unknown> = {
    chat: () => normalFlow('round-1'),
    sessionManager: {
      status: 'running',
      getCurrentSessionInfo: () => ({ date: '2026-10-06', session: 's1' }),
      switchToSession: async () => 0,
    },
    getMetrics: () => ({
      llm: {
        totalInputTokens: 0,
        totalOutputTokens: 0,
        emptyResponseCount: 0,
        truncationRecoveryCount: 0,
      },
      tools: { callCount: 0, failureCount: 0, unparsedToolIntentCount: 0 },
      context: { occupancy: { usedTokens: 0, windowTokens: 0, ratio: 0 } },
    }),
    getCheckpoint: () => null,
    isPausePending: () => false,
    getEffectiveMaxTokens: () => undefined,
    getPendingInterjections: () => [],
    clearPendingInterjections: () => [],
    removePendingInterject: () => true,
    listBackgroundTasks: () => [],
    memory: { softDeleteRoundSummaries: vi.fn() },
    on: vi.fn(),
    off: vi.fn(),
  };
  for (const key of omitted) delete members[key];
  return members as unknown as Agent;
}

interface PanelHandle {
  provider: MemoraChatViewProvider;
  posted: { type: string; message?: string; state?: unknown }[];
  /** 真实轮存储（INPUT-DUAL-TRACK-1 收场钩子用例要按 id 伪造盘面终态） */
  roundStore: WorkspaceRoundStore;
  cast: {
    _agent: Agent;
    /** E4 批 1：原 _streaming 单份字段已按会话命名空间化 */
    runtimeFor(sessionId?: string): { streaming: boolean };
    _currentSessionId: string;
    sendInput(p: string): Promise<void>;
  };
}

function setupPanel(agent: Agent): PanelHandle {
  const dir = makeTempDir('memora-flow-integrity-');
  const roundStore = new WorkspaceRoundStore(dir);
  roundStore.load();
  const store = new WorkspaceSessionStore(dir, roundStore);
  store.load();
  // 第三个构造参数必须是**真的** ProviderStore：传空对象会让流尾的
  // `this._providerStore.getActive()` 抛错 ⇒ 经 runFlow catch 降级成一条 error 消息、
  // 收场代码整段不执行（与本守卫要抓的「流被静默截断」完全同型，属 harness 自伤）。
  // 教训：替身缺口往往先表现为「一条看不懂的 error 消息」，而不是测试报错。
  const secrets = {
    get: async () => undefined,
    store: async () => {},
    delete: async () => {},
    onDidChange: () => ({ dispose: () => {} }),
  } as unknown as vscode.SecretStorage;
  const provider = new MemoraChatViewProvider(
    { fsPath: '/mock/uri' } as never,
    store,
    new ProviderStore(secrets) as never,
    '/mock/workspace',
  );
  const posted: { type: string; message?: string; state?: unknown }[] = [];
  (provider as unknown as { _view: unknown })._view = {
    webview: {
      asWebviewUri: () => ({ toString: () => 'mock://script' }),
      options: {},
      html: '',
      postMessage: (msg: never) => {
        posted.push(msg);
        return Promise.resolve(true);
      },
    },
    onDidDispose: () => ({ dispose: () => {} }),
    onDidReceiveMessage: () => ({ dispose: () => {} }),
  };
  (provider as unknown as { _viewLoader: unknown })._viewLoader = () => [];
  // 真轮存储注入：默认档收场钩子（INPUT-DUAL-TRACK-1）的终态判据读它取 `status`；
  // 不注入时 `settledRound` 恒 undefined，钩子永不触发（不是缺口，是「盘面未知不触发」）。
  provider.setRoundStore(roundStore);
  provider.setAgent(agent);
  return {
    provider,
    posted,
    roundStore,
    cast: provider as unknown as PanelHandle['cast'],
  };
}

const turnUpdates = (posted: { type: string }[]) => posted.filter((m) => m.type === 'turn_update');
const errorMessages = (posted: { type: string; message?: string }[]) =>
  posted.filter((m) => m.type === 'error');

describe('chatPanel 流完整性（P1-1：不得被静默截断）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('完整替身：跑完一轮须有 turn_update 投影 + 零 error 消息 + 生成态复位', async () => {
    // 基线条约的三件套。缺任何一条，流被 `runFlow` catch 静默吞掉都无法察觉。
    const h = setupPanel(flowAgentStub());
    h.cast._currentSessionId = '2026-10-17-s1';

    await h.cast.sendInput('你好');

    expect(turnUpdates(h.posted).length).toBeGreaterThan(0);
    expect(errorMessages(h.posted)).toEqual([]);
    // 生成态必须复位（否则会话切换/重放被永久拒绝）
    expect(h.cast.runtimeFor().streaming).toBe(false);
  });

  it('强制依赖缺方法时，上述三条契约必须同时可见地破裂（证明它们是承重的）', async () => {
    // 这条是上一例的对照：如果抽掉一个强制依赖后三条断言依然全绿，
    // 就说明这套断言没有实际承重 ⇒ 现有 chatPanelInput 那批「只看调用次数」的用例
    // 正是因为这个原因保持了全绿。
    const h = setupPanel(flowAgentStub({ omit: ['isPausePending'] }));
    h.cast._currentSessionId = '2026-10-17-s1';

    await h.cast.sendInput('你好');

    // 缺 persone 时：`postTurnUpdate` 抛 TypeError →
    // runFlow catch 降级为 error notice ⇒ 至少有「error 消息」这一条必须成立
    expect(errorMessages(h.posted).length).toBeGreaterThan(0);
  });
});

describe('chatPanel · prepare 期归轮（LIVE-ROUND-BLOCK-LOST-1）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * 构造「prepare 期首枚 thinking」流，并在**首枚已被宿主消费完、第二枚尚未生成**的时刻触发 observe。
   *
   * 这个时刻的语义 = 「首枚 thinking/assembling 到达宿主」：consumeFlow 的 chunk 循环已跑完
   * 归轮判据 + meta 补齐 + 首枚事件分发，因此它读到的正是该 chunk 到达造成的后果。
   *
   * @param tagFirst 首枚 chunk 是否携带 roundId（false = 对照：模拟内核未在 prepare 期下发 id）
   * @param observe 首枚消费完后的取证回调
   */
  function preparePhaseAgent(tagFirst: boolean, observe: () => void): Agent {
    const agent = flowAgentStub() as unknown as Record<string, unknown>;
    const roundId = 'round-born';
    agent.chat = () =>
      (async function* () {
        yield tagFirst
          ? { type: 'thinking', phase: 'assembling', roundId }
          : { type: 'thinking', phase: 'assembling' };
        // ← 首枚已消费完（第二枚尚未 yield）
        observe();
        yield { type: 'thinking', phase: 'processing', roundId };
        yield { type: 'text', content: 'hi', roundId };
        yield { type: 'step_boundary', roundId };
      })();
    return agent as unknown as Agent;
  }

  /** 首枚消费完瞬间的取证：归轮键 + 已下发的 process_event 列表 */
  interface FirstChunkSnapshot {
    currentRoundKey: string | undefined;
    processEvents: { event?: { type: string } }[];
  }

  function snapshotWhenFirstChunkArrives(tagFirst: boolean): {
    handle: PanelHandle;
    sent: Promise<void>;
    snap: Promise<FirstChunkSnapshot>;
  } {
    let resolveSnap: (v: FirstChunkSnapshot) => void = () => {};
    const snap = new Promise<FirstChunkSnapshot>((r) => {
      resolveSnap = r;
    });
    let h: PanelHandle;
    h = setupPanel(
      preparePhaseAgent(tagFirst, () => {
        const live = (
          h.cast.runtimeFor() as unknown as {
            liveBuffer?: { currentRoundKey?: string };
          }
        ).liveBuffer;
        resolveSnap({
          currentRoundKey: live?.currentRoundKey,
          processEvents: h.posted.filter(
            (m) => m.type === 'process_event',
          ) as FirstChunkSnapshot['processEvents'],
        });
      }),
    );
    h.cast._currentSessionId = '2026-11-08-s1';
    return { handle: h, sent: h.cast.sendInput('你好'), snap };
  }

  it('首枚 prepare chunk 带 roundId ⇒ 到达瞬间已置位 currentRoundKey，且 meta 为该轮首条', async () => {
    const { sent, snap } = snapshotWhenFirstChunkArrives(true);

    const observed = await snap;
    await sent;

    // ① 首枚到达瞬间已归轮（改造前此处为空——把 allocRoundId 移回原位即红）
    expect(observed.currentRoundKey).toBe('round-born');
    // ② 段内首条事件是 meta（webview 的「真新轮 → 建流式骨架」分支据此触发）
    expect(observed.processEvents.map((m) => m.event?.type)).toEqual(['meta', 'thinking']);
  });

  it('对照：首枚不带 roundId ⇒ 到达瞬间仍未归轮、meta 尚未下发（证明上一例的断言是承重的）', async () => {
    const { sent, snap } = snapshotWhenFirstChunkArrives(false);

    const observed = await snap;
    await sent;

    expect(observed.currentRoundKey).toBeUndefined();
    // 只有 thinking 事件，没有 meta（骨架无法建立）
    expect(observed.processEvents.map((m) => m.event?.type)).toEqual(['thinking']);
  });

  it('prepare 期中断：interrupted 携提前出生的 roundId（webview 据此把骨架收口进本轮）', async () => {
    const roundId = 'round-born-abort';
    const agent = flowAgentStub() as unknown as Record<string, unknown>;
    let h: PanelHandle;
    agent.chat = () =>
      (async function* () {
        yield { type: 'thinking', phase: 'assembling', roundId };
        // 模拟用户在 prepare 期点停止：宿主 controller 置 aborted ⇒ 收场按中断路径走
        (
          h.cast.runtimeFor() as unknown as { abortController?: AbortController }
        ).abortController?.abort();
        yield { type: 'aborted', reason: 'stop', stopReason: 'user' };
      })();
    h = setupPanel(agent as unknown as Agent);
    h.cast._currentSessionId = '2026-11-08-s1';

    await h.cast.sendInput('你好');

    // 中断消息必须带**提前出生的** id（SSOT = liveBuffer.currentRoundKey）——
    // 否则 webview 无轮可归，骨架会挂在容器外（本改动要防的新症状）
    expect(h.posted.find((m) => m.type === 'interrupted')).toMatchObject({
      type: 'interrupted',
      roundId: 'round-born-abort',
    });
  });
});

describe('chatPanel · 默认档收场钩子（INPUT-DUAL-TRACK-1 自动开新轮）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** 组装「可计数 chat」的替身：每次开流追加一条调用记录，返回同一形态的正常流 */
  function countingAgent(): { agent: Agent; calls: string[] } {
    const agent = flowAgentStub() as unknown as Record<string, unknown>;
    const calls: string[] = [];
    agent.chat = (input: string) => {
      calls.push(input);
      return normalFlow('round-1');
    };
    return { agent: agent as unknown as Agent, calls };
  }

  /** 把盘面终态伪造成指定 status（真实轮文件不参与；这里只验钩子判据与接线） */
  const fakeStatus = (h: PanelHandle, status: 'complete' | 'interrupted' | 'pending') =>
    vi.spyOn(h.roundStore, 'getById').mockReturnValue({ id: 'round-1', status } as never);

  const queueOf = (h: PanelHandle) =>
    (
      h.provider as unknown as {
        _queueFeature: {
          enqueue(sid: string, i: { text: string }): boolean;
          view(sid: string): readonly { id: number; text: string }[];
        };
      }
    )._queueFeature;

  it('盘面终态收场 → 排队那条自动发成新轮（同一会话，第二次 chat）', async () => {
    const { agent, calls } = countingAgent();
    const h = setupPanel(agent);
    h.cast._currentSessionId = '2026-10-17-s1';
    const sid = '2026-10-17-s1';
    fakeStatus(h, 'complete');
    expect(queueOf(h).enqueue(sid, { text: '排队那条' })).toBe(true);

    await h.cast.sendInput('第一轮');
    // 钩子是 fire-and-forget：等它把第二轮拉起来（微任务 + 一次会话对齐）
    await new Promise((r) => setTimeout(r, 30));

    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('排队那条');
    expect(queueOf(h).view(sid)).toEqual([]); // 成功才清槽
  });

  it('盘面未收场（pending）→ 不发新轮，排队项原样保留', async () => {
    const { agent, calls } = countingAgent();
    const h = setupPanel(agent);
    const sid = '2026-10-17-s1';
    h.cast._currentSessionId = sid;
    fakeStatus(h, 'pending');
    queueOf(h).enqueue(sid, { text: '别急着发' });

    await h.cast.sendInput('第一轮');
    await new Promise((r) => setTimeout(r, 30));

    expect(calls).toHaveLength(1); // 只有用户这一轮
    expect(queueOf(h).view(sid)).toHaveLength(1);
  });
});

describe('chatPanel · agent 强制依赖面守卫（P1-2）', () => {
  /**
   * 从源码提取「三类写法」的机械真值，与显式登记表比对。
   *
   * 写法语义：
   *   strict  = `this._agent?.foo()` —— `_agent` 存在但 foo 缺失 ⇒ **TypeError**（替身必须补）
   *   lenient = `this._agent?.foo?.()` —— 缺失则静默 undefined（给替身开的后门）
   * 两者混用且无守卫区分，正是本次要堵的结构性问题。
   */
  const source = readFileSync(CHAT_PANEL_PATH, 'utf8');
  // S2 外置：buildRoundMeta 取证面已迁至 helpers/chatProjection.ts（守 chatPanel max-lines），
  // getEffectiveMaxTokens 的严格调用随实现落在外置件，守卫同扫该文件（不放松严格语义）。
  const projectionSource = readFileSync(
    CHAT_PANEL_PATH.replace(/panels[\\/]chatPanel\.ts$/, 'helpers/chatProjection.ts'),
    'utf8',
  );

  // 本流 agent 严格调用（2026-11-21 ROLE-META-FLOW-1）：buildRoundMeta 的取证面从显示会话
  // 迁到本流实例后，getEffectiveMaxTokens 的严格形态不能脱离守卫——只点名该方法，
  // 其余 agent.foo() 在各自消费点已有守卫，全扫会引入无关登记项。
  const flowStrict =
    (source.match(/agent\.getEffectiveMaxTokens\(/g)?.length ?? 0) +
    (projectionSource.match(/agent\.getEffectiveMaxTokens\(/g)?.length ?? 0);
  const strictCalls = [
    ...[...source.matchAll(/this\._agent\?\.([A-Za-z_][\w]*)\(/g)].map((m) => m[1] as string),
    ...(flowStrict > 0 ? (['getEffectiveMaxTokens'] as const) : []),
  ];
  const lenientCalls = [...source.matchAll(/this\._agent\?\.([A-Za-z_][\w]*)\?\.\(/g)].map(
    (m) => m[1] as string,
  );

  /** 已登记的强制依赖（严格写法）：缺方法必抛，替身不得省略 */
  const REGISTERED_STRICT = [
    'clearPendingInterjections',
    'getEffectiveMaxTokens',
    // 复制诊断摘要：getDiagnosticData 读运行指标（严格依赖，替身已实现 getMetrics）
    'getMetrics',
    'isPausePending',
    'removePendingInterject',
  ];
  /** 已登记的宽松项（双 optional 后门）：允许替身缺失，须有注释说明为什么 */
  const REGISTERED_LENIENT = ['getPendingInterjections'];

  it('提取口径有效（防正则失效导致的空集假绿）', () => {
    expect(strictCalls.length).toBeGreaterThan(0);
    expect(lenientCalls.length).toBeGreaterThan(0);
  });

  it('登记完整性：源码里每个严格调用都必须已登记（新方法/Iain 需自觉补表）', () => {
    // ⚠ 这条是整个 P1-2 的核心：在 chatPanel 里新增 `this._agent?.newMethod()`
    // 而不在此登记表出现 ⇒ 本例转红，强制作者当面决定「严格还是宽松」。
    const unregistered = strictCalls.filter((n) => !REGISTERED_STRICT.includes(n));
    expect(
      unregistered,
      `以下 _agent 方法以严格形态被依赖但未登记（请补进 REGISTERED_STRICT 并在替身里对齐）：\n${unregistered.join(', ')}`,
    ).toEqual([]);
  });

  it('反向锁定：登记表里的每一项都必须在源码中仍是严格形态（不得被悄悄加 `?.` 掩护）', () => {
    for (const name of REGISTERED_STRICT) {
      // 严格形态必须存在
      expect(strictCalls, `缺少严格调用：${name}`).toContain(name);
      // ⚠ 不得同时出现双 optional 掩护——那会让「替身缺方法」变成静默绿
      expect(
        lenientCalls.includes(name),
        `${name} 出现了 ?.${name}?.() 掩护形态：替身缺方法将静默通过，违反「替身缺方法即抛错」纪律`,
      ).toBe(false);
    }
  });

  it('宽松面：后门项必须显式登记且保持双 optional 形态（防止无声升级为强制依赖）', () => {
    const unregisteredLenient = lenientCalls.filter((n) => !REGISTERED_LENIENT.includes(n));
    expect(
      unregisteredLenient,
      `以下方法用了后门写法但未登记（请补进 REGISTERED_LENIENT 并注明理由）：\n${unregisteredLenient.join(', ')}`,
    ).toEqual([]);
    for (const name of REGISTERED_LENIENT) {
      expect(lenientCalls).toContain(name);
    }
  });

  it.each([
    {
      name: 'isPausePending',
      // 真实投影入口：缺方法必须让同步取值失败，而不是由测试自己调用空对象。
      drive: (h: PanelHandle) => () => h.provider.projectSession('2026-10-17-s1'),
    },
    {
      name: 'getEffectiveMaxTokens',
      // buildRoundMeta 是私有方法；这里只绕过 TS 可见性，方法体与调用依赖仍是生产实现。
      drive: (h: PanelHandle) => () =>
        (
          h.provider as unknown as {
            buildRoundMeta(config: undefined, agent: Agent): unknown;
          }
        ).buildRoundMeta(undefined, h.cast._agent),
    },
    {
      name: 'getMetrics',
      drive: (h: PanelHandle) => () => h.provider.getDiagnosticData(),
    },
    {
      name: 'clearPendingInterjections',
      drive: (h: PanelHandle) => () =>
        (
          h.provider as unknown as {
            handleWebviewMessage(msg: { type: 'clear_pending_queue' }): void;
          }
        ).handleWebviewMessage({ type: 'clear_pending_queue' }),
    },
    {
      name: 'removePendingInterject',
      drive: (h: PanelHandle) => () =>
        (
          h.provider as unknown as {
            handleWebviewMessage(msg: { type: 'remove_pending_item'; index: number }): void;
          }
        ).handleWebviewMessage({ type: 'remove_pending_item', index: 0 }),
    },
  ])('严格依赖 $name：真实消费入口缺方法时必须抛 TypeError', ({ name, drive }) => {
    // 每个用例只删一个方法，并断言错误确实来自该方法；若先被其他缺方法打断，
    // toThrow(name) 会失败，防止“任意 TypeError 都算通过”的假阳性。
    const h = setupPanel(flowAgentStub({ omit: [name] }));
    h.cast._currentSessionId = '2026-10-17-s1';
    expect(drive(h), `${name} 缺失时真实消费入口必须抛错`).toThrow(name);
  });
});

/**
 * REMOTE-RICH-DELTA-1：收场 settled 信号是远程桥补快照收口落盘正文的唯一触发口。
 * 该接线只有一行、没有可被现有行为用例观测的差异——改回单参会静默失效，
 * 故沿用本文件既有的「源码提取 + 显式登记」守卫形态钉住。
 */
describe('chatPanel · 远程桥收场信号守卫（REMOTE-RICH-DELTA-1）', () => {
  it('onTurnProjected 必须把收场 live（非回放）作为第二参传给桥', () => {
    const source = readFileSync(CHAT_PANEL_PATH, 'utf8');
    const call = source.match(/onTurnProjected\?\.\([^\n]*/)?.[0];
    expect(call, 'onTurnProjected 调用必须存在').toBeDefined();
    expect(call).toBe('onTurnProjected?.(sessionId, !!live && !replay);');
  });

  it('narrate.withdrawn 必须从 live 正文扣除，桥才不会把过渡叙述当增量发手机', () => {
    const source = readFileSync(CHAT_PANEL_PATH, 'utf8');
    const call = source.match(/withdrawLiveText\([^\n]*/)?.[0];
    expect(call, 'live 正文回抽接线必须存在').toBeDefined();
    expect(call).toContain('textByRound');
    expect(call).toContain('chunk.withdrawn');
  });
});

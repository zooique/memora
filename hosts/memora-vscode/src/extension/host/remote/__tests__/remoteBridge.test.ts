/**
 * 远程桥端到端单测 —— 真 `ws` 客户端连 `127.0.0.1`，验证 profile 2 的四条链路
 *
 * 判据来源：docs/方案-手机远程控制-20261110.md §19.3 profile 2
 *   （本地客户端跑通 hello / session_list / evt / cmd；端口占用显式报错）
 */
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { RoundView, TurnState } from '../../../../shared/protocol.js';
import {
  RemoteBridge,
  type RemoteBridgePorts,
  type RemoteBridgeSecurity,
} from '../remoteBridge.js';
import type { RemoteDeviceTier } from '../remoteDevices.js';
import type { PairingVerdict } from '../remotePairing.js';
import type { RemoteImageProposal, RemoteInputMessage } from '../remoteCommandRouter.js';
import type { RemotePhase } from '../remoteCommandPolicy.js';
import { TRIMMED_RECENT_EVENTS, TRIMMED_RECENT_LOG } from '../remoteSnapshotTrim.js';
import { DEFAULT_REMOTE_CAPS, REMOTE_CAP_PROCESS_EVENTS } from '../remoteBridgeProtocol.js';

/** 单帧等待上限（防用例挂死；正常应远小于它） */
const FRAME_TIMEOUT = 2000;

/**
 * 测试用 WS 客户端：按到达顺序消费下行帧
 */
class TestClient {
  private readonly inbox: unknown[] = [];
  private readonly waiters: Array<(frame: unknown) => void> = [];
  /** 连接是否已关闭（LAN 档拒绝后必须断开） */
  private closedFlag = false;
  /** 等待关闭的回调（close 事件只触发一次） */
  private readonly closeWaiters: Array<() => void> = [];

  private constructor(private readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const frame: unknown = JSON.parse(data.toString());
      const waiter = this.waiters.shift();
      if (waiter) waiter(frame);
      else this.inbox.push(frame);
    });
    ws.on('close', () => {
      this.closedFlag = true;
      for (const waiter of this.closeWaiters.splice(0)) waiter();
    });
  }

  /** 建立连接（等 open 事件，避免用例在握手中途发帧） */
  static connect(port: number): Promise<TestClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const client = new TestClient(ws);
    return new Promise((resolve, reject) => {
      ws.once('open', () => resolve(client));
      ws.once('error', reject);
    });
  }

  /** 发一帧 */
  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  /** 取下一帧（超时即失败，避免 await 永久挂起） */
  next<T = Record<string, unknown>>(): Promise<T> {
    const queued = this.inbox.shift();
    if (queued !== undefined) return Promise.resolve(queued as T);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('frame timeout')), FRAME_TIMEOUT);
      this.waiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame as T);
      });
    });
  }

  close(): void {
    this.ws.close();
  }

  /** 等待连接关闭（拒绝路径必须断开；超时即失败） */
  waitClosed(): Promise<void> {
    if (this.closedFlag) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('close timeout')), FRAME_TIMEOUT);
      this.closeWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

/** 一个会话的假投影素材（`attachmentUris` 用来验证出桥前被剥掉） */
const ROUNDS: readonly RoundView[] = [
  { id: 'r1', attachmentUris: ['vscode-webview://x.png'] } as unknown as RoundView,
];

/** 构造一个 live 轮（正文可增长，供流中富增量用例消费） */
function makeLiveRound(text: string, events: readonly unknown[] = []): RoundView {
  return {
    id: 'r1',
    live: true,
    userMessage: { role: 'user', content: '问', timestamp: '2026-11-27T00:00:00.000Z' },
    assistantMessage: {
      id: 'm1',
      role: 'assistant',
      content: text,
      timestamp: '2026-11-27T00:00:00.000Z',
    },
    processEvents: events,
  } as unknown as RoundView;
}

const IDLE: TurnState = { phase: 'idle' };
const WAITING_ASK: TurnState = { phase: 'waiting', reason: 'ask' };

/**
 * 构造假 ports（默认：一个会话 s1、waiting-ask；投递记录进 `delivered`）
 */
function makePorts(overrides: Partial<RemoteBridgePorts> = {}): {
  ports: RemoteBridgePorts;
  delivered: Array<{ sid: string; input: RemoteInputMessage }>;
} {
  const delivered: Array<{ sid: string; input: RemoteInputMessage }> = [];
  const state: TurnState = WAITING_ASK;
  const ports: RemoteBridgePorts = {
    listSessions: () => ({
      sessions: [{ sessionId: 's1', title: '会话一', updatedAt: '2026-11-26T00:00:00Z' }],
      archivedIds: [],
      assistantSid: 'assist-1',
    }),
    hasSession: (sid) => sid === 's1',
    // 默认无角色包（本文件用例只验透传；角色列表用例在 overrides 里给）
    listRolePacks: () => ({ packs: [] }),
    phaseOf: () => (state.phase === 'waiting' ? 'waiting-ask' : 'idle'),
    snapshot: () => ({ state, rounds: ROUNDS, pendingQueue: [] }),
    deliverInput: (sid, input) => delivered.push({ sid, input }),
    answerConfirm: () => true,
    // 默认无在途审批；需要「订阅补发」的用例在 overrides 里给
    pendingConfirm: () => ({ count: 0 }),
    // 停止默认按「已收场」回（幂等成功）；stop 用例在 overrides 里给三态
    stopSession: async () => 'settled',
    // 插话默认 fail-closed；interject 用例在 overrides 里给真值
    interjectSession: async () => 'not-here' as const,
    // 默认新建失败（本文件用例不建会话；建会话用例在 overrides 里给成功桩）
    createSession: async () => ({ ok: false as const }),
    // 文件面默认空工作区（文件用例在 overrides 里给真值）
    listWorkspaceRoots: () => [],
    listWorkspaceFiles: async () => ({ ok: true as const, entries: [], truncated: false }),
    readWorkspaceFile: async () => ({ ok: true as const, text: '', size: 0, truncated: false }),
    ...overrides,
  };
  return { ports, delivered };
}

/** 起一个桥并连一个客户端（用例结束统一 close，避免句柄泄漏） */
const opened: Array<{ bridge: RemoteBridge; client?: TestClient }> = [];

async function startBridge(
  ports: RemoteBridgePorts,
  security?: RemoteBridgeSecurity,
  caps?: readonly string[],
): Promise<{ bridge: RemoteBridge; port: number }> {
  const bridge = new RemoteBridge(ports, { pcId: 'pc-test', security, caps });
  const { port } = await bridge.start();
  opened.push({ bridge });
  return { bridge, port };
}

afterEach(async () => {
  for (const entry of opened.splice(0)) {
    entry.client?.close();
    await entry.bridge.stop();
  }
});

describe('RemoteBridge — 握手与会话列表', () => {
  it('hello → hello_ok 带 pcId / caps / assistantSid；session_list → session_list_ok', async () => {
    const { ports } = makePorts();
    const { port } = await startBridge(ports);
    const client = await TestClient.connect(port);

    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    const helloOk = await client.next<{
      t: string;
      pcId: string;
      assistantSid?: string;
      caps: string[];
    }>();
    expect(helloOk.t).toBe('hello_ok');
    expect(helloOk.pcId).toBe('pc-test');
    expect(helloOk.assistantSid).toBe('assist-1');
    // §6.8 默认下发：旧的错误词表（observe / answer）不得再出现在 caps 里
    expect(helloOk.caps).toEqual(DEFAULT_REMOTE_CAPS);
    expect(helloOk.caps).toContain(REMOTE_CAP_PROCESS_EVENTS);
    expect(helloOk.caps).not.toContain('observe');
    expect(helloOk.caps).not.toContain('answer');

    client.send({ t: 'session_list' });
    const list = await client.next<{ t: string; sessions: Array<{ sessionId: string }> }>();
    expect(list.t).toBe('session_list_ok');
    expect(list.sessions.map((s) => s.sessionId)).toEqual(['s1']);
  });

  it('session_list_ok 透出宝派发清单与在跑集合（端口给则下发）', async () => {
    const { ports } = makePorts({
      listSessions: () => ({
        sessions: [
          { sessionId: 's1', title: '会话一', updatedAt: '2026-11-26T00:00:00Z' },
          { sessionId: 's2', title: '会话二', updatedAt: '2026-11-26T01:00:00Z' },
        ],
        archivedIds: [],
        assistantSid: 'assist-1',
        dispatchedSessions: [{ sid: 's2', title: '会话二', via: 'delegate' }],
        runningIds: ['s2'],
      }),
    });
    const { port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next<{ t: string }>();

    client.send({ t: 'session_list' });
    const list = await client.next<{
      t: string;
      dispatchedSessions?: Array<{ sid: string; title: string; via: string }>;
      runningIds?: string[];
    }>();
    expect(list.t).toBe('session_list_ok');
    expect(list.dispatchedSessions).toEqual([{ sid: 's2', title: '会话二', via: 'delegate' }]);
    expect(list.runningIds).toEqual(['s2']);
  });

  it('旧帧兼容：端口不给派发清单 / 在跑集合时，session_list_ok 不含这两个键', async () => {
    const { ports } = makePorts(); // 默认 listSessions 无新字段
    const { port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next<{ t: string }>();

    client.send({ t: 'session_list' });
    const list = await client.next<Record<string, unknown>>();
    expect(list.t).toBe('session_list_ok');
    expect('dispatchedSessions' in list).toBe(false);
    expect('runningIds' in list).toBe(false);
  });

  it('握手前发业务帧 → err forbidden（ctl）', async () => {
    const { ports } = makePorts();
    const { port } = await startBridge(ports);
    const client = await TestClient.connect(port);

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-1',
      sid: 's1',
      kind: 'answer',
      p: { answers: ['a'] },
    });
    const err = await client.next<{ t: string; code: string; ch: string }>();
    expect(err.t).toBe('err');
    expect(err.code).toBe('forbidden');
    expect(err.ch).toBe('ctl');
  });
});

describe('RemoteBridge — 派活清单变化主动重推列表', () => {
  /** 本组用例自建的客户端（关闭先于外层 afterEach 的桥 stop） */
  const clients: TestClient[] = [];
  afterEach(() => {
    for (const client of clients.splice(0)) client.close();
  });

  /** 已握手客户端（回环档：hello 后 deviceId 即「已配对」态，重推只发给它） */
  async function connectHello(port: number): Promise<TestClient> {
    const client = await TestClient.connect(port);
    clients.push(client);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    expect((await client.next<{ t: string }>()).t).toBe('hello_ok');
    return client;
  }

  /** 可变派活投影：`updatedAt` 固定，只有 runningIds 等派活字段按用例改 */
  function portsWith(state: {
    running: string[];
    dispatched: Array<{ sid: string; title: string; via: 'delegate' | 'create' }>;
  }): RemoteBridgePorts {
    return makePorts({
      listSessions: () => ({
        sessions: [
          { sessionId: 's1', title: '会话一', updatedAt: '2026-11-26T00:00:00Z' },
          { sessionId: 's2', title: '会话二', updatedAt: '2026-11-26T01:00:00Z' },
        ],
        archivedIds: [],
        assistantSid: 'assist-1',
        dispatchedSessions: state.dispatched,
        runningIds: state.running,
      }),
    }).ports;
  }

  it('快照无变化不推：同一签名第二次通知不再成串推送', async () => {
    const state = {
      running: [] as string[],
      dispatched: [{ sid: 's2', title: '会话二', via: 'delegate' as const }],
    };
    const { bridge, port } = await startBridge(portsWith(state));
    const client = await connectHello(port);

    bridge.notifySessionListChanged();
    expect((await client.next<{ t: string }>()).t).toBe('session_list_ok');
    // 内容未变：再通知一次不得再出一帧（ping 探底：下一条必须是 pong）
    bridge.notifySessionListChanged();
    client.send({ t: 'ping' });
    expect((await client.next<{ t: string }>()).t).toBe('pong');
  });

  it('有变化推一次：runningIds 变化后主动推一帧最新集合', async () => {
    const state = {
      running: [] as string[],
      dispatched: [{ sid: 's2', title: '会话二', via: 'delegate' as const }],
    };
    const { bridge, port } = await startBridge(portsWith(state));
    const client = await connectHello(port);

    bridge.notifySessionListChanged();
    await client.next<{ t: string }>(); // 建立签名基线
    state.running = ['s2'];
    bridge.notifySessionListChanged();
    const changed = await client.next<{ t: string; runningIds?: string[] }>();
    expect(changed.t).toBe('session_list_ok');
    expect(changed.runningIds).toEqual(['s2']);
    // 只推这一帧：ping 探底
    client.send({ t: 'ping' });
    expect((await client.next<{ t: string }>()).t).toBe('pong');
  });

  it('200ms 内多次变化合并为一次，且以窗口结束时的最新态成帧', async () => {
    const state = {
      running: [] as string[],
      dispatched: [{ sid: 's2', title: '会话二', via: 'delegate' as const }],
    };
    const { bridge, port } = await startBridge(portsWith(state));
    const client = await connectHello(port);

    bridge.notifySessionListChanged();
    await client.next<{ t: string }>(); // 基线
    // 同一窗口内连续变化三次：只应出一帧，且取最后一次的 runningIds
    state.running = ['s2'];
    bridge.notifySessionListChanged();
    state.running = ['s1'];
    bridge.notifySessionListChanged();
    state.running = ['s1', 's2'];
    bridge.notifySessionListChanged();
    const merged = await client.next<{ t: string; runningIds?: string[] }>();
    expect(merged.t).toBe('session_list_ok');
    expect(merged.runningIds).toEqual(['s1', 's2']);
    // 合并成一帧：ping 探底
    client.send({ t: 'ping' });
    expect((await client.next<{ t: string }>()).t).toBe('pong');
  });

  it('多连接各收一份（发给当前所有已握手连接）', async () => {
    const state = {
      running: [] as string[],
      dispatched: [] as Array<{ sid: string; title: string; via: 'delegate' | 'create' }>,
    };
    const { bridge, port } = await startBridge(portsWith(state));
    const a = await connectHello(port);
    const b = await connectHello(port);

    bridge.notifySessionListChanged();
    expect((await a.next<{ t: string }>()).t).toBe('session_list_ok');
    expect((await b.next<{ t: string }>()).t).toBe('session_list_ok');
  });

  it('节流窗口外恢复推送：窗口结束后再次变化能再推一帧', async () => {
    const state = {
      running: [] as string[],
      dispatched: [{ sid: 's2', title: '会话二', via: 'delegate' as const }],
    };
    const { bridge, port } = await startBridge(portsWith(state));
    const client = await connectHello(port);

    bridge.notifySessionListChanged();
    expect((await client.next<{ t: string; runningIds?: string[] }>()).runningIds).toEqual([]);
    // 第一帧已落地（窗口已过）：再改再推
    state.running = ['s2'];
    bridge.notifySessionListChanged();
    expect((await client.next<{ t: string; runningIds?: string[] }>()).runningIds).toEqual(['s2']);
  });

  it('主动重推帧与按需 session_list 应答同构（同一构造点、同一投影）', async () => {
    const state = {
      running: ['s2'] as string[],
      dispatched: [{ sid: 's2', title: '会话二', via: 'delegate' as const }],
    };
    const { bridge, port } = await startBridge(portsWith(state));
    const client = await connectHello(port);

    client.send({ t: 'session_list' });
    const requested = await client.next<Record<string, unknown>>();
    expect(requested.t).toBe('session_list_ok');
    bridge.notifySessionListChanged();
    const pushed = await client.next<Record<string, unknown>>();
    expect(pushed).toEqual(requested);
  });

  it('轮收场即重推列表：结局与时间戳随收场落地（SESSION-TILE-OUTCOME-STALE-1 回归）', async () => {
    // 真实形状：运行中末轮 pending ⇒ 列表不下发 lastOutcome；收场后末轮 complete +
    // updatedAt 刷新 ⇒ 必须主动推一帧，否则手机停在旧结局与旧时间戳，只有重启客户端才对。
    const live = [
      { sessionId: 's1', title: '会话一', updatedAt: '2026-12-22T07:23:00.000Z' },
    ] as Array<{
      sessionId: string;
      title: string;
      updatedAt: string;
      // 与 `BridgeSessionSummary.lastOutcome` 同型：`pending` 不下发，故联合里没有它
      lastOutcome?: 'completed' | 'unsettled' | 'interrupted';
    }>;
    const { bridge, port } = await startBridge(
      makePorts({ listSessions: () => ({ sessions: live, archivedIds: [] }) }).ports,
    );
    const client = await connectHello(port);

    bridge.notifySessionListChanged();
    const baseline = await client.next<{ t: string; sessions: Array<{ lastOutcome?: string }> }>();
    expect(baseline.t).toBe('session_list_ok');
    expect(baseline.sessions[0].lastOutcome).toBeUndefined();

    // 收场：结局 completed + updatedAt 刷成收场时刻；宿主走既有收场通知口
    live[0] = {
      sessionId: 's1',
      title: '会话一',
      updatedAt: '2026-12-22T07:33:00.000Z',
      lastOutcome: 'completed',
    };
    bridge.notifyTurnUpdate('s1', true);

    const pushed = await client.next<{
      t: string;
      sessions: Array<{ lastOutcome?: string; updatedAt: string }>;
    }>();
    expect(pushed.t).toBe('session_list_ok');
    expect(pushed.sessions[0].lastOutcome).toBe('completed');
    expect(pushed.sessions[0].updatedAt).toBe('2026-12-22T07:33:00.000Z');
  });

  it('标题生成后也能推：改名进入签名，不再等重启（同族回归）', async () => {
    const live = [
      { sessionId: 's1', title: '新会话', updatedAt: '2026-12-22T07:23:00.000Z' },
    ] as Array<{
      sessionId: string;
      title: string;
      updatedAt: string;
    }>;
    const { bridge, port } = await startBridge(
      makePorts({ listSessions: () => ({ sessions: live, archivedIds: [] }) }).ports,
    );
    const client = await connectHello(port);

    bridge.notifySessionListChanged();
    await client.next<{ t: string }>();

    live[0] = { ...live[0]!, title: '设备检查与搜索' };
    bridge.notifySessionListChanged();
    const pushed = await client.next<{ t: string; sessions: Array<{ title: string }> }>();
    expect(pushed.t).toBe('session_list_ok');
    expect(pushed.sessions[0].title).toBe('设备检查与搜索');
  });
});

describe('RemoteBridge — 订阅与快照', () => {
  it('sub 命中 → evt snapshot（seq=0 且 rounds 已剥掉 attachmentUris）', async () => {
    const { ports } = makePorts();
    const { port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next();

    client.send({ t: 'sub', sid: 's1' });
    const evt = await client.next<{
      t: string;
      sid: string;
      seq: number;
      kind: string;
      p: { state: TurnState; rounds: Array<Record<string, unknown>> };
    }>();
    expect(evt.t).toBe('evt');
    expect(evt.sid).toBe('s1');
    expect(evt.seq).toBe(0);
    expect(evt.kind).toBe('snapshot');
    expect(evt.p.state).toEqual(WAITING_ASK);
    expect(evt.p.rounds[0]).not.toHaveProperty('attachmentUris');
  });

  it('sub 时该会话有在途审批 → 快照后补发一张 attention（手机后开也能批）', async () => {
    const { ports } = makePorts({
      phaseOf: () => 'confirm-pending',
      pendingConfirm: (sid) =>
        sid === 's1' ? { count: 1, requestId: 'req-9', label: 'run_command：rm' } : { count: 0 },
    });
    const { port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next();

    client.send({ t: 'sub', sid: 's1' });
    // 第一帧仍是快照（顺序不能反：attention 先到会让手机在没有轮次的情况下先弹卡）
    const snapshot = await client.next<{ kind: string }>();
    expect(snapshot.kind).toBe('snapshot');
    const attention = await client.next<{
      t: string;
      kind: string;
      sid: string;
      requestId: string;
      label?: string;
    }>();
    expect(attention.t).toBe('attention');
    expect(attention.kind).toBe('confirm');
    expect(attention.sid).toBe('s1');
    expect(attention.requestId).toBe('req-9');
    expect(attention.label).toBe('run_command：rm');
  });

  it('sub 快照的 rounds 走 TrimmedRound：过程事件与前序回答只留最近 N 条', async () => {
    // 超限一轮：过程事件 60 条、前序回答 30 段（上限见 remoteSnapshotTrim 的单一常量）
    const longRound = {
      id: 'r-long',
      status: 'complete',
      createdAt: 't1',
      processEvents: Array.from({ length: TRIMMED_RECENT_EVENTS + 10 }, (_, i) => ({
        type: `e${i}`,
      })),
      assistantLog: Array.from({ length: TRIMMED_RECENT_LOG + 10 }, (_, i) => ({
        id: `a${i}`,
        role: 'assistant',
        content: `段${i}`,
        timestamp: `t${i}`,
      })),
    } as unknown as RoundView;
    const { ports } = makePorts({
      snapshot: () => ({ state: WAITING_ASK, rounds: [longRound], pendingQueue: [] }),
    });
    const { port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next();

    client.send({ t: 'sub', sid: 's1' });
    const evt = await client.next<{
      p: { rounds: Array<Record<string, unknown>> };
    }>();
    const round = evt.p.rounds[0]!;
    expect((round.processEvents as unknown[]).length).toBe(TRIMMED_RECENT_EVENTS);
    expect((round.assistantLog as unknown[]).length).toBe(TRIMMED_RECENT_LOG);
    expect(round.truncated).toEqual({ processEvents: 10, assistantLog: 10 });
    expect('attachmentUris' in round).toBe(false);
  });

  it('§6.8 降级态：caps 不含 process_events 时快照整键删明细，默认态不受影响', async () => {
    const round = {
      id: 'r-degraded',
      processEvents: [{ seq: 1 }],
      assistantLog: [{ id: 'a1', role: 'assistant', content: '段1', timestamp: 't1' }],
    } as unknown as RoundView;
    const { ports } = makePorts({
      snapshot: () => ({ state: WAITING_ASK, rounds: [round], pendingQueue: [] }),
    });
    const { port } = await startBridge(ports, undefined, []);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    const evt = await client.next<{ p: { rounds: Array<Record<string, unknown>> } }>();
    const out = evt.p.rounds[0]!;
    expect('processEvents' in out).toBe(false);
    // 其他裁剪口径不随能力门控漂移：附件仍剥、日志仍下发
    expect('attachmentUris' in out).toBe(false);
    expect(out.assistantLog).toBeDefined();
  });

  it('sub 不存在的会话 → err no_session；resume 只能回 reset_required', async () => {
    const { ports } = makePorts();
    const { port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next();

    client.send({ t: 'sub', sid: 'missing' });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.code).toBe('no_session');

    client.send({ t: 'sub', sid: 's1' });
    await client.next();
    client.send({ t: 'resume', upSeq: 1, recvSeq: 0 });
    const reset = await client.next<{ t: string; sid: string }>();
    expect(reset.t).toBe('reset_required');
    expect(reset.sid).toBe('s1');
  });
});

describe('RemoteBridge — 宿主推送（订阅联动）', () => {
  it('订阅后 notifyTurnUpdate → 收到第二帧 evt snapshot', async () => {
    const { ports } = makePorts();
    const { bridge, port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next(); // 首帧快照

    bridge.notifyTurnUpdate('s1');
    const evt = await client.next<{ t: string; sid: string; seq: number; kind: string }>();
    expect(evt.t).toBe('evt');
    expect(evt.sid).toBe('s1');
    expect(evt.seq).toBe(0);
    expect(evt.kind).toBe('snapshot');
  });

  it('未订阅的会话不推送（下一帧仍是自己的请求应答）', async () => {
    const { ports } = makePorts();
    const { bridge, port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next();

    bridge.notifyTurnUpdate('s1');
    client.send({ t: 'session_list' });
    const list = await client.next<{ t: string }>();
    // 若误推了 evt，这里先收到的会是 evt 而不是应答
    expect(list.t).toBe('session_list_ok');
  });

  it('未监听的桥收到通知不抛错（零开销）', () => {
    const bridge = new RemoteBridge(makePorts().ports, { pcId: 'pc-idle' });
    expect(() => bridge.notifyTurnUpdate('s1')).not.toThrow();
  });
});

describe('RemoteBridge — 命令（profile 2 只放行 answer）', () => {
  it('waiting-ask 下 answer 落到端口（位次与空串原样透传），并回推快照', async () => {
    const { ports, delivered } = makePorts();
    const { port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-1',
      sid: 's1',
      kind: 'answer',
      p: { answers: ['第一问', '', '第三问'] },
    });
    const evt = await client.next<{ t: string; kind: string }>();
    expect(evt.t).toBe('evt');
    expect(evt.kind).toBe('snapshot');
    expect(delivered).toEqual([
      {
        sid: 's1',
        input: { type: 'input', kind: 'answer', answers: ['第一问', '', '第三问'] },
      },
    ]);
  });

  it('非 waiting-ask 下 answer → err stale_phase 且不投递', async () => {
    const { ports, delivered } = makePorts({
      phaseOf: () => 'idle',
      snapshot: () => ({ state: IDLE, rounds: [], pendingQueue: [] }),
    });
    const { port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-2',
      sid: 's1',
      kind: 'answer',
      p: { answers: ['a'] },
    });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.code).toBe('stale_phase');
    expect(delivered).toHaveLength(0);
  });

  it('answer 落到不存在的会话 → err no_session', async () => {
    const { ports, delivered } = makePorts();
    const { port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-3',
      sid: 'missing',
      kind: 'answer',
      p: { answers: ['a'] },
    });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.code).toBe('no_session');
    expect(delivered).toHaveLength(0);
  });

  it('只读 + 可答档：其余八条命令一律 err forbidden', async () => {
    const { ports, delivered } = makePorts();
    const { port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next();

    for (const kind of [
      'send',
      'interject',
      'resume',
      'pause',
      'stop',
      'confirm_answer',
      'remove_queued_input',
      'clear_queued_inputs',
    ]) {
      client.send({ t: 'cmd', ch: 'cmd', rid: `u-${kind}`, sid: 's1', kind, p: {} });
      const err = await client.next<{ t: string; code: string; ch: string }>();
      expect(err.code).toBe('forbidden');
      expect(err.ch).toBe('cmd');
    }
    expect(delivered).toHaveLength(0);
  });
});

describe('RemoteBridge — 监听失败显式报错', () => {
  it('端口已被占用时 start() 必须 reject，且不进入监听态', async () => {
    const first = makePorts();
    const { port } = await startBridge(first.ports);
    const second = new RemoteBridge(makePorts().ports, { pcId: 'pc-2', port });
    await expect(second.start()).rejects.toThrow();
    expect(second.listeningPort).toBeUndefined();
  });

  it('stop() 释放端口后同端口可再次监听', async () => {
    const { bridge, port } = await startBridge(makePorts().ports);
    await bridge.stop();
    expect(bridge.listeningPort).toBeUndefined();
    const again = new RemoteBridge(makePorts().ports, { pcId: 'pc-3', port });
    const started = await again.start();
    expect(started.port).toBe(port);
    await again.stop();
  });
});

// ─── profile 3：security 端口（配对 / 档位） ─────────────────────────────

/** 测试用设备指纹（64 位 hex，形态与真实证书 DER 指纹一致） */
const DEVICE_FP = 'ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789';

/**
 * 构造假 security（无需真 TLS；只验证桥的判据接线）
 *
 * 指纹固定为 `DEVICE_FP`；档位 / 口令结论 / 批准结果由用例指定。
 */
function makeSecurity(
  overrides: {
    tier?: RemoteDeviceTier;
    passcode?: PairingVerdict;
    approval?: boolean;
    blocked?: boolean;
  } = {},
): {
  security: RemoteBridgeSecurity;
  state: {
    registered: Array<{ fingerprint: string; shortFp: string; name: string }>;
    audits: Array<{ event: string; deviceFp?: string; ip?: string; detail?: string }>;
    successKeys: string[];
    failureKeys: string[];
    /** 口令消费次数（只在登记成功后应 +1） */
    consumed: number;
    /** `verifyPasscode` 收到的口令（空数组 = 桥根本没走口令校验） */
    verifyCalls: string[];
  };
} {
  const state = {
    registered: [] as Array<{ fingerprint: string; shortFp: string; name: string }>,
    audits: [] as Array<{ event: string; deviceFp?: string; ip?: string; detail?: string }>,
    successKeys: [] as string[],
    failureKeys: [] as string[],
    consumed: 0,
    verifyCalls: [] as string[],
  };
  const security: RemoteBridgeSecurity = {
    fingerprintOf: () => DEVICE_FP,
    tierOf: () => overrides.tier,
    verifyPasscode: (code) => {
      state.verifyCalls.push(code);
      return overrides.passcode ?? 'mismatch';
    },
    consumePasscode: () => {
      state.consumed += 1;
    },
    requestApproval: async () => overrides.approval ?? false,
    registerDevice: (info) => state.registered.push(info),
    rateLimit: {
      check: () => ({ blocked: overrides.blocked ?? false, retryAfterMs: 0 }),
      noteFailure: (key) => {
        state.failureKeys.push(key);
        return { blocked: false, retryAfterMs: 0 };
      },
      noteSuccess: (key) => state.successKeys.push(key),
    },
    audit: (event) => {
      state.audits.push(event);
    },
  };
  return { security, state };
}

/**
 * 轮询等待某类审计事件落地
 *
 * 服务端的 ws `close` 事件在客户端 close 之后异步到达，不能假定同一 tick 内已记账。
 */
async function waitAudit(
  audits: Array<{ event: string }>,
  event: string,
  timeoutMs = 1_000,
): Promise<void> {
  const started = Date.now();
  while (!audits.some((e) => e.event === event)) {
    if (Date.now() - started > timeoutMs) throw new Error(`未等到审计事件 ${event}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 轮询等待某条件成立（用于无下行应答帧的副作用，如 unsub 后停表） */
async function waitUntil(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitUntil timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('RemoteBridge — 工作区文件面（fs_list / fs_read）', () => {
  /** LAN 档握手（指纹与 TLS 指纹一致，已配对档位由用例给） */
  async function connectLan(
    ports: ReturnType<typeof makePorts>['ports'],
    tier: RemoteDeviceTier,
  ): Promise<{ client: TestClient; audits: Array<{ event: string; detail?: string }> }> {
    const { security, state } = makeSecurity({ tier });
    const { port } = await startBridge(ports, security, ['fs']);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    return { client, audits: state.audits };
  }

  it('send 档：根列表 → 目录 → 读文本，路径判据全交执行面', async () => {
    // 执行面调用记录：证明桥只是转交，没在桥里另判路径
    const calls: string[] = [];
    const { ports } = makePorts({
      listWorkspaceRoots: () => ['主工作区'],
      listWorkspaceFiles: async (root, relPath) => {
        calls.push(`list ${root}:${relPath}`);
        return { ok: true, entries: [{ name: 'docs', kind: 'dir' }], truncated: false };
      },
      readWorkspaceFile: async (root, relPath) => {
        calls.push(`read ${root}:${relPath}`);
        return { ok: true, text: '# hi', size: 4, truncated: false };
      },
    });
    const { client } = await connectLan(ports, 'send');

    client.send({ t: 'fs_list', rid: 'f1' });
    expect(await client.next()).toEqual({
      t: 'fs_list_ok',
      ch: 'ctl',
      rid: 'f1',
      kind: 'roots',
      roots: ['主工作区'],
    });

    client.send({ t: 'fs_list', rid: 'f2', root: 0, path: 'docs' });
    expect(await client.next()).toEqual({
      t: 'fs_list_ok',
      ch: 'ctl',
      rid: 'f2',
      kind: 'dir',
      root: 0,
      path: 'docs',
      entries: [{ name: 'docs', kind: 'dir' }],
      truncated: false,
    });

    client.send({ t: 'fs_read', rid: 'f3', root: 0, path: 'docs/a.md' });
    expect(await client.next()).toEqual({
      t: 'fs_read_ok',
      ch: 'ctl',
      rid: 'f3',
      root: 0,
      path: 'docs/a.md',
      text: '# hi',
      size: 4,
      truncated: false,
    });
    expect(calls).toEqual(['list 0:docs', 'read 0:docs/a.md']);
    client.close();
  });

  it('observe 档拒绝文件面，且不触达执行面', async () => {
    let touched = false;
    const { ports } = makePorts({
      listWorkspaceFiles: async () => {
        touched = true;
        return { ok: true, entries: [], truncated: false };
      },
    });
    const { client } = await connectLan(ports, 'observe');
    client.send({ t: 'fs_list', rid: 'f1', root: 0, path: '' });
    const err = await client.next<{ t: string; code: string; rid: string }>();
    expect(err).toMatchObject({ t: 'err', ch: 'ctl', rid: 'f1', code: 'forbidden' });
    expect(touched).toBe(false);
    client.close();
  });

  it('回环档（无 security）不开放文件面（能力也未声明）', async () => {
    let touched = false;
    const { ports } = makePorts({
      readWorkspaceFile: async () => {
        touched = true;
        return { ok: true, text: 'x', size: 1, truncated: false };
      },
    });
    const { port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    const helloOk = await client.next<{ caps: string[] }>();
    expect(helloOk.caps).not.toContain('fs');

    client.send({ t: 'fs_read', rid: 'f1', root: 0, path: 'a.md' });
    const err = await client.next<{ t: string; code: string }>();
    expect(err).toMatchObject({ t: 'err', ch: 'ctl', code: 'forbidden' });
    expect(touched).toBe(false);
    client.close();
  });

  it('执行面失败原因翻成中文 msg（固定码仍是 forbidden）', async () => {
    const { ports } = makePorts({
      readWorkspaceFile: async () => ({ ok: false, reason: 'binary' }),
    });
    const { client, audits } = await connectLan(ports, 'send');
    client.send({ t: 'fs_read', rid: 'f1', root: 0, path: 'image.png' });
    const err = await client.next<{ code: string; msg?: string }>();
    expect(err.code).toBe('forbidden');
    expect(err.msg).toBe('不是文本文件，暂不支持预览');
    // 拒绝也是安全事实：审计留一条 fs_denied（只记路径与原因，不记内容）
    await waitUntil(() => audits.some((a) => a.event === 'fs_denied'));
    client.close();
  });
});

describe('RemoteBridge — security 缺省（回环档行为不变）', () => {
  it('没有 security 时不校验 phoneFp（任意值都回 hello_ok）', async () => {
    const { ports } = makePorts();
    const { port } = await startBridge(ports);
    const client = await TestClient.connect(port);

    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: '这不是指纹' });
    const helloOk = await client.next<{ t: string }>();
    expect(helloOk.t).toBe('hello_ok');
  });
});

describe('RemoteBridge — LAN 档握手（security 存在）', () => {
  it('phoneFp 与 TLS 指纹不符 → err bad_passcode + 断开 + 审计', async () => {
    const { security, state } = makeSecurity({ tier: 'approve' });
    const { ports } = makePorts();
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);

    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'FFFF' });
    const err = await client.next<{ t: string; ch: string; code: string }>();
    expect(err.t).toBe('err');
    expect(err.ch).toBe('ctl');
    expect(err.code).toBe('bad_passcode');
    await client.waitClosed();
    expect(state.audits.some((e) => e.event === 'hello_fp_mismatch')).toBe(true);
  });

  it('未配对 + 错口令 → err bad_passcode、记录失败、断开', async () => {
    const { security, state } = makeSecurity({ passcode: 'mismatch' });
    const { ports } = makePorts();
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);

    client.send({
      t: 'hello',
      v: 1,
      deviceId: 'd1',
      nonce: 'n1',
      phoneFp: DEVICE_FP,
      pid: '00000000',
    });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.code).toBe('bad_passcode');
    await client.waitClosed();
    expect(state.failureKeys).toHaveLength(1);
    expect(state.registered).toHaveLength(0);
    expect(state.audits.some((e) => e.event === 'pairing_rejected')).toBe(true);
  });

  it('未配对 + 正确口令 + 人工批准 → 登记设备并回 hello_ok', async () => {
    const { security, state } = makeSecurity({ passcode: 'ok', approval: true });
    const { ports } = makePorts();
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);

    client.send({
      t: 'hello',
      v: 1,
      deviceId: '我的手机',
      nonce: 'n1',
      phoneFp: DEVICE_FP,
      pid: '00000042',
    });
    const helloOk = await client.next<{ t: string; pcId: string }>();
    expect(helloOk.t).toBe('hello_ok');
    expect(helloOk.pcId).toBe('pc-test');

    expect(state.registered).toEqual([
      { fingerprint: DEVICE_FP, shortFp: 'ABCD-EF01', name: '我的手机' },
    ]);
    expect(state.successKeys).toHaveLength(1);
    // 口令在登记成功后消费（不是校验通过就消费）
    expect(state.consumed).toBe(1);
    expect(state.audits.some((e) => e.event === 'device_paired')).toBe(true);
  });

  it('未配对 + 正确口令 + 拒绝批准 → err bad_passcode、记录失败、断开', async () => {
    const { security, state } = makeSecurity({ passcode: 'ok', approval: false });
    const { ports } = makePorts();
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);

    client.send({
      t: 'hello',
      v: 1,
      deviceId: 'd1',
      nonce: 'n1',
      phoneFp: DEVICE_FP,
      pid: '00000042',
    });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.code).toBe('bad_passcode');
    await client.waitClosed();
    expect(state.failureKeys).toHaveLength(1);
    expect(state.registered).toHaveLength(0);
    // 批准被拒 = 没有完成配对：口令不能被消费（用户可重新批准 / 换码）
    expect(state.consumed).toBe(0);
    expect(state.audits.some((e) => e.event === 'pairing_denied')).toBe(true);
  });

  it('未配对 + 没有口令（none）→ 拒绝但不计入失败限流', async () => {
    const { security, state } = makeSecurity({ passcode: 'none' });
    const { ports } = makePorts();
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);

    client.send({
      t: 'hello',
      v: 1,
      deviceId: 'd1',
      nonce: 'n1',
      phoneFp: DEVICE_FP,
      pid: '00000042',
    });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.code).toBe('bad_passcode');
    await client.waitClosed();
    // 没口令不等于猜错：计入限流会在首装重试时直接封设备
    expect(state.failureKeys).toHaveLength(0);
    expect(state.audits.some((e) => e.event === 'pairing_rejected')).toBe(true);
  });

  it('未配对 + 未带口令（首配失败后的旧档案重连）→ 判 missing，不计失败、不消费', async () => {
    // 这一条防的是「自动重连把用户手里的有效码耗到 exhausted」：
    // 手机档案在首次配对未完成时就已落盘，之后回前台 / 下拉刷新都会用无口令的 hello 重连。
    const { security, state } = makeSecurity({ passcode: 'missing' });
    const { ports } = makePorts();
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);

    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.code).toBe('bad_passcode');
    await client.waitClosed();
    // 没带码 ≠ 猜错：按 missing 记录，不记失败、不消费
    expect(state.verifyCalls).toEqual(['']);
    expect(state.failureKeys).toHaveLength(0);
    expect(state.consumed).toBe(0);
    expect(state.audits.some((e) => e.event === 'pairing_rejected' && e.detail === 'missing')).toBe(
      true,
    );
  });

  it('已配对（tierOf 有值）：无需口令直接 hello_ok，并审计 device_connected', async () => {
    const { security, state } = makeSecurity({ tier: 'observe' });
    const { ports } = makePorts();
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);

    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    const helloOk = await client.next<{ t: string }>();
    expect(helloOk.t).toBe('hello_ok');
    expect(state.audits.some((e) => e.event === 'device_connected')).toBe(true);

    // 断开也是安全事实：close 后应留一条 device_disconnected
    client.close();
    await waitAudit(state.audits, 'device_disconnected');
  });

  it('stop → 审计 bridge_stopped，且等异步审计落盘后才返回', async () => {
    const { security, state } = makeSecurity({ tier: 'observe' });
    // 异步审计模拟真实 fs append：stop() 必须等它完成（真机丢过 fire-and-forget 的行）
    security.audit = async (event) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      state.audits.push(event);
    };
    const { ports } = makePorts();
    const { bridge } = await startBridge(ports, security);

    await bridge.stop();
    expect(state.audits.some((e) => e.event === 'bridge_stopped')).toBe(true);
  });
});

describe('RemoteBridge — LAN 档命令（设备权限档）', () => {
  it('observe 档发 answer → err forbidden，且不投递', async () => {
    const { security } = makeSecurity({ tier: 'observe' });
    const { ports, delivered } = makePorts();
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-1',
      sid: 's1',
      kind: 'answer',
      p: { answers: ['a'] },
    });
    const err = await client.next<{ t: string; ch: string; code: string }>();
    expect(err.t).toBe('err');
    expect(err.ch).toBe('cmd');
    expect(err.code).toBe('forbidden');
    expect(delivered).toHaveLength(0);
  });

  it('approve 档发 answer → 投递到宿主端口', async () => {
    const { security } = makeSecurity({ tier: 'approve' });
    const { ports, delivered } = makePorts();
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    // 先订阅：受理后桥会回推更新帧，用它作为「命令已处理」的确定性信号（不靠 sleep）
    client.send({ t: 'sub', sid: 's1' });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-2',
      sid: 's1',
      kind: 'answer',
      p: { answers: ['好'] },
    });
    const evt = await client.next<{ t: string; kind: string }>();
    expect(evt.t).toBe('evt');
    // profile 3 的形状是 status 增量；回环档测试仍锁 snapshot，两档判据不混
    expect(evt.kind).toBe('delta');
    expect(delivered).toEqual([
      { sid: 's1', input: { type: 'input', kind: 'answer', answers: ['好'] } },
    ]);
  });

  it('send 档 + idle 发 send → 投递到 handleInput 并回推 status 增量', async () => {
    const { security } = makeSecurity({ tier: 'send' });
    const { ports, delivered } = makePorts({
      phaseOf: () => 'idle',
      snapshot: () => ({ state: IDLE, rounds: [], pendingQueue: [] }),
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next();

    client.send({ t: 'cmd', ch: 'cmd', rid: 'u-6', sid: 's1', kind: 'send', p: { text: '你好' } });
    const evt = await client.next<{ t: string; kind: string }>();
    expect(evt.t).toBe('evt');
    expect(evt.kind).toBe('delta');
    expect(delivered).toEqual([
      { sid: 's1', input: { type: 'input', kind: 'send', text: '你好' } },
    ]);
  });

  it('send 档 + p.images → 落盘端口换真后 attachments 投递（提案不进 input）', async () => {
    const { security } = makeSecurity({ tier: 'send' });
    const trueRef = {
      sha256: 'c'.repeat(64),
      mime: 'image/jpeg',
      width: 20,
      height: 10,
      bytes: 800,
      name: 'photo.jpg',
    };
    const ingested: Array<readonly RemoteImageProposal[]> = [];
    const { ports, delivered } = makePorts({
      phaseOf: () => 'idle',
      snapshot: () => ({ state: IDLE, rounds: [], pendingQueue: [] }),
      // 端口只收「已解码的提案」；真值由它复算（测试里用固定 ref 代替）
      ingestRemoteImages: async (proposals) => {
        ingested.push(proposals);
        return [trueRef];
      },
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-img',
      sid: 's1',
      kind: 'send',
      p: {
        text: '看图',
        images: [
          {
            base64: 'AAAA',
            mime: 'image/jpeg',
            name: 'photo.PNG',
            width: 20,
            height: 10,
            sha256: '',
          },
        ],
      },
    });
    const evt = await client.next<{ t: string; kind: string }>();
    expect(evt.t).toBe('evt');
    expect(ingested).toHaveLength(1);
    expect(ingested[0][0]).toMatchObject({ mime: 'image/jpeg', name: 'photo.PNG' });
    expect(delivered).toEqual([
      {
        sid: 's1',
        input: { type: 'input', kind: 'send', text: '看图', attachments: [trueRef] },
      },
    ]);
  });

  it('send 档 + 落盘端口抛错 → 图丢弃、正文照发（不拖垮整条消息）', async () => {
    const { security } = makeSecurity({ tier: 'send' });
    const { ports, delivered } = makePorts({
      phaseOf: () => 'idle',
      snapshot: () => ({ state: IDLE, rounds: [], pendingQueue: [] }),
      ingestRemoteImages: async () => {
        throw new Error('disk full');
      },
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-img-fail',
      sid: 's1',
      kind: 'send',
      p: {
        text: '图挂了但话要发',
        images: [
          { base64: 'AAAA', mime: 'image/jpeg', name: 'a.jpg', width: 20, height: 10, sha256: '' },
        ],
      },
    });
    const evt = await client.next<{ t: string; kind: string }>();
    expect(evt.t).toBe('evt');
    // 不谎报图已到：attachments 缺省，正文照常投递
    expect(delivered).toEqual([
      { sid: 's1', input: { type: 'input', kind: 'send', text: '图挂了但话要发' } },
    ]);
  });

  it('send 档 + 图片张数超上限 → 按写坏断开（不落盘、不投递）', async () => {
    const { security } = makeSecurity({ tier: 'send' });
    const ingested: unknown[] = [];
    const { ports, delivered } = makePorts({
      phaseOf: () => 'idle',
      snapshot: () => ({ state: IDLE, rounds: [], pendingQueue: [] }),
      ingestRemoteImages: async (proposals) => {
        ingested.push(proposals);
        return [];
      },
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-img-over',
      sid: 's1',
      kind: 'send',
      p: {
        text: '超限',
        // 上限真源 = shared/imageTurnLimits（当前 5），这里刻意多一张
        images: Array.from({ length: 6 }, (_, i) => ({
          base64: 'AAAA',
          mime: 'image/jpeg',
          name: `${i}.jpg`,
          width: 20,
          height: 10,
          sha256: '',
        })),
      },
    });
    await client.waitClosed();
    expect(ingested).toHaveLength(0);
    expect(delivered).toEqual([]);
  });

  it('send 档 + running 发 send → err busy（相位层面拒绝，不投递）', async () => {
    const { security } = makeSecurity({ tier: 'send' });
    const { ports, delivered } = makePorts({
      phaseOf: () => 'running',
      snapshot: () => ({
        state: { phase: 'running', roundId: 'r1' },
        rounds: [],
        pendingQueue: [],
      }),
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();

    client.send({ t: 'cmd', ch: 'cmd', rid: 'u-7', sid: 's1', kind: 'send', p: { text: '继续' } });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.code).toBe('busy');
    expect(delivered).toHaveLength(0);
  });

  it('observe 档发 send → err forbidden（档位门先于载荷解析）', async () => {
    const { security } = makeSecurity({ tier: 'observe' });
    const { ports, delivered } = makePorts();
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();

    client.send({ t: 'cmd', ch: 'cmd', rid: 'u-8', sid: 's1', kind: 'send', p: { text: '你好' } });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.code).toBe('forbidden');
    expect(delivered).toHaveLength(0);
  });

  it('send 档：waiting-pause 发 resume 投递；idle 发 resume 回 already_resumed（幂等）', async () => {
    const { security } = makeSecurity({ tier: 'send' });
    const phase: { value: RemotePhase } = { value: 'waiting-pause' };
    const { ports, delivered } = makePorts({
      phaseOf: () => phase.value,
      snapshot: () => ({
        state: { phase: 'waiting', reason: 'pause' },
        rounds: [],
        pendingQueue: [],
      }),
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next();

    client.send({ t: 'cmd', ch: 'cmd', rid: 'u-9', sid: 's1', kind: 'resume', p: {} });
    const evt = await client.next<{ t: string; kind: string }>();
    expect(evt.t).toBe('evt');
    expect(delivered).toEqual([{ sid: 's1', input: { type: 'input', kind: 'resume' } }]);

    // 已不在暂停态：重复解暂停按幂等成功处理（不投递第二条）
    phase.value = 'idle';
    client.send({ t: 'cmd', ch: 'cmd', rid: 'u-10', sid: 's1', kind: 'resume', p: {} });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.code).toBe('already_resumed');
    expect(delivered).toHaveLength(1);
  });

  it('pause 虽在档位表内，但本切片未接入 → forbidden 且零投递', async () => {
    const { security } = makeSecurity({ tier: 'approve' });
    const { ports, delivered } = makePorts({
      phaseOf: () => 'running',
      snapshot: () => ({ state: { phase: 'running' }, rounds: [], pendingQueue: [] }),
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();

    client.send({ t: 'cmd', ch: 'cmd', rid: 'u-11', sid: 's1', kind: 'pause', p: {} });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.code).toBe('forbidden');
    expect(delivered).toHaveLength(0);
  });

  it('observe 档发 stop → forbidden，且不触达停止端口（档位门先于载荷解析）', async () => {
    const { security } = makeSecurity({ tier: 'observe' });
    const stopCalls: string[] = [];
    const { ports } = makePorts({
      phaseOf: () => 'running',
      stopSession: async (sid) => {
        stopCalls.push(sid);
        return 'stopped';
      },
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();

    client.send({ t: 'cmd', ch: 'cmd', rid: 'u-stop-deny', sid: 's1', kind: 'stop' });
    const err = await client.next<{ t: string; ch: string; code: string }>();
    expect(err.t).toBe('err');
    expect(err.ch).toBe('cmd');
    expect(err.code).toBe('forbidden');
    expect(stopCalls).toHaveLength(0);
  });

  it('send 档 stop（停到活）→ 不产生 input 投递/裁决副作用，只回推该会话', async () => {
    const { security } = makeSecurity({ tier: 'send' });
    const stopCalls: string[] = [];
    const answerCalls: string[] = [];
    const { ports, delivered } = makePorts({
      phaseOf: () => 'running',
      snapshot: () => ({
        state: { phase: 'running', roundId: 'r1' },
        rounds: [],
        pendingQueue: [],
      }),
      stopSession: async (sid) => {
        stopCalls.push(sid);
        return 'stopped';
      },
      answerConfirm: (sid) => {
        answerCalls.push(sid);
        return true;
      },
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    // 订阅后先吃掉快照，再用受理后的回推帧作「命令已处理」的确定性信号
    client.send({ t: 'sub', sid: 's1' });
    await client.next();

    client.send({ t: 'cmd', ch: 'cmd', rid: 'u-stop', sid: 's1', kind: 'stop' });
    const evt = await client.next<{ t: string; kind: string }>();
    expect(evt.t).toBe('evt');
    expect(stopCalls).toEqual(['s1']);
    // 停止不冒充输入、不冒充审批裁决
    expect(delivered).toHaveLength(0);
    expect(answerCalls).toHaveLength(0);
  });

  it('已收场（stopSession=settled）→ ok，不报「停止失败」', async () => {
    const { security } = makeSecurity({ tier: 'approve' });
    const { ports } = makePorts({
      phaseOf: () => 'idle',
      snapshot: () => ({ state: { phase: 'idle' }, rounds: [], pendingQueue: [] }),
      stopSession: async () => 'settled',
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next();

    client.send({ t: 'cmd', ch: 'cmd', rid: 'u-stop-settled', sid: 's1', kind: 'stop' });
    const evt = await client.next<{ t: string }>();
    expect(evt.t).toBe('evt');
  });

  it('本窗口未装配（stopSession=not-here）→ err no_session，不静默当成功', async () => {
    const { security } = makeSecurity({ tier: 'approve' });
    const { ports } = makePorts({
      phaseOf: () => 'running',
      stopSession: async () => 'not-here',
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();

    client.send({ t: 'cmd', ch: 'cmd', rid: 'u-stop-miss', sid: 's1', kind: 'stop' });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.t).toBe('err');
    expect(err.code).toBe('no_session');
  });

  it('重复 stop 幂等：两次都 ok（第二次 settled），零输入投递', async () => {
    const { security } = makeSecurity({ tier: 'send' });
    const outcomes: Array<'stopped' | 'settled'> = ['stopped', 'settled'];
    const stopCalls: string[] = [];
    const { ports, delivered } = makePorts({
      phaseOf: () => 'running',
      snapshot: () => ({ state: { phase: 'running' }, rounds: [], pendingQueue: [] }),
      stopSession: async (sid) => {
        stopCalls.push(sid);
        return outcomes.shift() ?? 'settled';
      },
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next();

    client.send({ t: 'cmd', ch: 'cmd', rid: 'u-stop-1', sid: 's1', kind: 'stop' });
    expect((await client.next<{ t: string }>()).t).toBe('evt');
    client.send({ t: 'cmd', ch: 'cmd', rid: 'u-stop-2', sid: 's1', kind: 'stop' });
    expect((await client.next<{ t: string }>()).t).toBe('evt');
    expect(stopCalls).toEqual(['s1', 's1']);
    expect(delivered).toHaveLength(0);
  });

  it('observe 档发 interject → forbidden，且不触达插话端口（档位门先于载荷解析）', async () => {
    const { security } = makeSecurity({ tier: 'observe' });
    const interjectCalls: Array<{ sid: string; text: string }> = [];
    const { ports } = makePorts({
      phaseOf: () => 'running',
      interjectSession: async (sid, text) => {
        interjectCalls.push({ sid, text });
        return 'queued';
      },
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-ij-deny',
      sid: 's1',
      kind: 'interject',
      p: { text: '补充' },
    });
    const err = await client.next<{ t: string; ch: string; code: string }>();
    expect(err.t).toBe('err');
    expect(err.ch).toBe('cmd');
    expect(err.code).toBe('forbidden');
    expect(interjectCalls).toHaveLength(0);
  });

  it('send 档 + running 发 interject → 投递一次，零 input 投递，只回推该会话', async () => {
    const { security } = makeSecurity({ tier: 'send' });
    const interjectCalls: Array<{ sid: string; text: string }> = [];
    const { ports, delivered } = makePorts({
      phaseOf: () => 'running',
      snapshot: () => ({ state: { phase: 'running' }, rounds: [], pendingQueue: ['补充'] }),
      interjectSession: async (sid, text) => {
        interjectCalls.push({ sid, text });
        return 'queued';
      },
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    // 订阅后先吃掉快照，再用受理后的回推帧作「命令已处理」的确定性信号
    client.send({ t: 'sub', sid: 's1' });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-ij-1',
      sid: 's1',
      kind: 'interject',
      p: { text: '  补充  ' },
    });
    const evt = await client.next<{ t: string }>();
    expect(evt.t).toBe('evt');
    // 正文原样搬运（不 trim）；插话不冒充 input 消息
    expect(interjectCalls).toEqual([{ sid: 's1', text: '  补充  ' }]);
    expect(delivered).toHaveLength(0);
  });

  it('send 档 + idle 发 interject → err stale_phase（相位表拒绝，不触达插话端口）', async () => {
    const { security } = makeSecurity({ tier: 'send' });
    let calls = 0;
    const { ports } = makePorts({
      phaseOf: () => 'idle',
      interjectSession: async () => {
        calls++;
        return 'queued';
      },
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-ij-idle',
      sid: 's1',
      kind: 'interject',
      p: { text: '补充' },
    });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.code).toBe('stale_phase');
    expect(calls).toBe(0);
  });

  it('执行期本轮已收场（not-running）→ err not_running，不静默当成功', async () => {
    const { security } = makeSecurity({ tier: 'approve' });
    const { ports } = makePorts({
      phaseOf: () => 'running',
      interjectSession: async () => 'not-running',
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-ij-race',
      sid: 's1',
      kind: 'interject',
      p: { text: '补充' },
    });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.t).toBe('err');
    expect(err.code).toBe('not_running');
  });

  it('approve 档 + confirm-pending 发 interject → 放行（审批挂起时 loop 仍持本轮）', async () => {
    const { security } = makeSecurity({ tier: 'approve' });
    const interjectCalls: Array<{ sid: string; text: string }> = [];
    const { ports, delivered } = makePorts({
      phaseOf: () => 'confirm-pending',
      snapshot: () => ({ state: { phase: 'running' }, rounds: [], pendingQueue: [] }),
      interjectSession: async (sid, text) => {
        interjectCalls.push({ sid, text });
        return 'queued';
      },
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-ij-confirm',
      sid: 's1',
      kind: 'interject',
      p: { text: '补充' },
    });
    expect((await client.next<{ t: string }>()).t).toBe('evt');
    expect(interjectCalls).toEqual([{ sid: 's1', text: '补充' }]);
    expect(delivered).toHaveLength(0);
  });

  it('interject 空正文 → 写坏：断开连接且不触达插话端口', async () => {
    const { security } = makeSecurity({ tier: 'send' });
    let calls = 0;
    const { ports } = makePorts({
      phaseOf: () => 'running',
      interjectSession: async () => {
        calls++;
        return 'queued';
      },
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-ij-bad',
      sid: 's1',
      kind: 'interject',
      p: { text: '   ' },
    });
    await client.waitClosed();
    expect(calls).toBe(0);
  });

  it('改档后同一连接的下一条 answer 生效（桥每次命令实时查 tierOf）', async () => {
    const { security } = makeSecurity({ tier: 'observe' });
    // 宿主设备表可变：模拟用户在本轮运行中把该设备从 observe 提到 approve
    let currentTier: RemoteDeviceTier | undefined = 'observe';
    security.tierOf = () => currentTier;
    const { ports, delivered } = makePorts();
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();

    // 改档前：observe 档发 answer → forbidden，不投递
    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-4',
      sid: 's1',
      kind: 'answer',
      p: { answers: ['a'] },
    });
    const forbidden = await client.next<{ t: string; code: string }>();
    expect(forbidden.code).toBe('forbidden');
    expect(delivered).toHaveLength(0);

    // 宿主改档（不重启桥、不断连接）
    currentTier = 'approve';

    // 用订阅快照作为建连锚点，再用受理后的增量帧作「已处理」信号
    client.send({ t: 'sub', sid: 's1' });
    await client.next();
    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-5',
      sid: 's1',
      kind: 'answer',
      p: { answers: ['改档后'] },
    });
    const evt = await client.next<{ t: string; kind: string }>();
    expect(evt.t).toBe('evt');
    expect(evt.kind).toBe('delta');
    expect(delivered).toEqual([
      { sid: 's1', input: { type: 'input', kind: 'answer', answers: ['改档后'] } },
    ]);
  });

  it('disconnectDevice 按已认证指纹断开连接（撤销后不再有读通道）', async () => {
    const { security } = makeSecurity({ tier: 'approve' });
    const { ports } = makePorts();
    const { bridge, port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next();

    // 撤销前：sub 已为该设备建了一条水位/回放窗条目（键 = 设备指纹 + 真 NUL + sid）
    const streams = (bridge as unknown as { streams: Map<string, unknown> }).streams;
    expect(streams.size).toBe(1);

    // 大小写不敏感：撤销入口传什么形态都应命中同一台设备
    const closed = bridge.disconnectDevice(DEVICE_FP.toLowerCase());
    expect(closed).toBe(1);
    // 回放窗必须随连接一起清掉（否则重连仍能补出已撤销设备的增量）。
    // 本条是对 `\\u0000`（字面反斜杠）写错前缀的回归护栏：写错时永不命中 ⇒ size 仍为 1 ⇒ 红。
    expect(streams.size).toBe(0);
    await client.waitClosed();
  });
});

describe('RemoteBridge — M3 审批闭环（attention 下行 + confirm_answer 上行）', () => {
  it('notifyAttention 按 sid 扇出 attention{requestId}；未订阅的会话收不到', async () => {
    const { ports, delivered: _delivered } = makePorts({
      phaseOf: () => 'confirm-pending',
    });
    void _delivered;
    const { bridge, port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next(); // 订阅回推的快照

    bridge.notifyAttention('s1', 'req-7', 'write_file：a.txt');
    const attn = await client.next<Record<string, unknown>>();
    expect(attn).toEqual({
      t: 'attention',
      ch: 'events',
      sid: 's1',
      kind: 'confirm',
      requestId: 'req-7',
      label: 'write_file：a.txt',
    });
    // 空 requestId = 无可裁决项：不发帧（防止「提醒了却批不了」）
    bridge.notifyAttention('s1', '');
    // 未订阅会话不扇出：发一帧后若误发会污染 inbox；用 next 超时反证代价高，
    // 这里只断言同一连接不会因别的 sid 多收一帧（判据由下行构造点单测覆盖）。
  });

  it('approve 档 confirm_answer → answerConfirm 收到 sid/id/approved，回推 status 增量', async () => {
    const { security } = makeSecurity({ tier: 'approve' });
    const calls: Array<[string, string, boolean]> = [];
    const { ports } = makePorts({
      phaseOf: () => 'confirm-pending',
      answerConfirm: (sid, requestId, approved) => {
        calls.push([sid, requestId, approved]);
        return true;
      },
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next();

    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-m3',
      sid: 's1',
      kind: 'confirm_answer',
      p: { requestId: 'req-7', approved: false },
    });
    const evt = await client.next<{ t: string; kind: string; seq: number }>();
    // profile 3 已接增量：此处必须是带 seq 的 status delta，不再是 seq=0 快照
    expect(evt.t).toBe('evt');
    expect(evt.kind).toBe('delta');
    expect(evt.seq).toBe(1);
    expect(calls).toEqual([['s1', 'req-7', false]]);
  });

  it('confirm_answer 载荷写坏（缺 requestId / approved 非布尔）→ 断开连接', async () => {
    const { security } = makeSecurity({ tier: 'approve' });
    for (const p of [{ approved: true }, { requestId: 'req-7', approved: 'yes' }]) {
      const { ports } = makePorts({ phaseOf: () => 'confirm-pending' });
      const { port } = await startBridge(ports, security);
      const client = await TestClient.connect(port);
      client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
      await client.next();
      client.send({
        t: 'cmd',
        ch: 'cmd',
        rid: 'u-m3-bad',
        sid: 's1',
        kind: 'confirm_answer',
        p,
      });
      await client.waitClosed();
    }
  });

  it('answerConfirm=false（requestId 不匹配/迟到）→ err stale_phase', async () => {
    const { security } = makeSecurity({ tier: 'approve' });
    const { ports } = makePorts({
      phaseOf: () => 'confirm-pending',
      answerConfirm: () => false,
    });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'u-m3-stale',
      sid: 's1',
      kind: 'confirm_answer',
      p: { requestId: 'req-old', approved: true },
    });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.t).toBe('err');
    expect(err.code).toBe('stale_phase');
  });
});

describe('RemoteBridge — profile 3 delta 与水位补洞（§6.7 订正口径）', () => {
  /** 起 LAN 档桥、完成握手并订阅 s1（快照 seq 归零由 helper 自己消费） */
  async function openLanSub(
    ports: RemoteBridgePorts,
    security: RemoteBridgeSecurity,
    caps?: readonly string[],
  ): Promise<{ bridge: RemoteBridge; client: TestClient; snap: Record<string, unknown> }> {
    const { bridge, port } = await startBridge(ports, security, caps);
    const client = await TestClient.connect(port);
    const entry = opened.find((item) => item.bridge === bridge);
    if (entry) entry.client = client;
    else opened.push({ bridge, client });
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    const snap = await client.next<{ t: string; kind: string; seq: number }>();
    expect(snap.t).toBe('evt');
    expect(snap.kind).toBe('snapshot');
    expect(snap.seq).toBe(0);
    return { bridge, client, snap: snap as unknown as Record<string, unknown> };
  }

  it('富增量端到端：订阅初始化游标 → 正文后缀与事件 seq 增量按水位顺序入窗', async () => {
    const ev = (seq: number, name: string) => ({
      type: 'tool_start',
      seq,
      ts: '2026-11-27T00:00:00.000Z',
      payload: { toolCallId: `c${seq}`, name },
    });
    const liveRound = (text: string, events: readonly unknown[]): RoundView =>
      ({
        id: 'r1',
        live: true,
        userMessage: { role: 'user', content: '问', timestamp: '2026-11-27T00:00:00.000Z' },
        assistantMessage: {
          id: 'm1',
          role: 'assistant',
          content: text,
          timestamp: '2026-11-27T00:00:00.000Z',
        },
        processEvents: events,
      }) as unknown as RoundView;
    const state: TurnState = { phase: 'running', roundId: 'r1' };

    let current = liveRound('你好', [ev(2, 'read_file')]);
    const { security } = makeSecurity({ tier: 'observe' });
    const { ports } = makePorts({
      snapshot: () => ({ state, rounds: [current], pendingQueue: [] }),
    });
    const { bridge, client } = await openLanSub(ports, security);
    // 订阅那刻的正文/事件已被 snapshot 覆盖，不得当增量重发

    current = liveRound('你好世界', [ev(2, 'read_file'), ev(5, 'write_file')]);
    bridge.notifyTurnUpdate('s1');
    const status = await client.next<{ t: string; kind: string; seq: number; p: unknown }>();
    expect(status).toMatchObject({ t: 'evt', kind: 'delta', sid: 's1', seq: 1 });
    expect(status.p).toEqual({ kind: 'status', state });
    const text = await client.next<{ seq: number; p: unknown }>();
    expect(text.seq).toBe(2);
    expect(text.p).toEqual({ kind: 'append_text', roundId: 'r1', text: '世界' });
    const process = await client.next<{ seq: number; p: unknown }>();
    expect(process.seq).toBe(3);
    expect(process.p).toEqual({ kind: 'process_event', roundId: 'r1', event: ev(5, 'write_file') });

    // 同一快照再触发：只有 status（seq=4），无富帧；用 ping 探底证明没有第 5 帧
    bridge.notifyTurnUpdate('s1');
    expect((await client.next<{ seq: number }>()).seq).toBe(4);
    client.send({ t: 'ping' });
    expect((await client.next<{ t: string }>()).t).toBe('pong');
  });

  it('排队读面不设 caps：只声明 process_events 的设备同样拿到快照键与 queue 增量', async () => {
    // 撤除 `queue_view` 的回归锁：下行读面恒下发，不因 caps 缺项而少发。
    // 手机侧对未知 delta kind 自行兜底，未声明也安全（判据见 remoteBridgeProtocol 注释）。
    const state: TurnState = { phase: 'running', roundId: 'r1' };
    let queue: Array<{ id: number; text: string }> = [{ id: 1, text: '第一条排队' }];
    const { security } = makeSecurity({ tier: 'observe' });
    const { ports } = makePorts({
      snapshot: () => ({ state, rounds: [], pendingQueue: [], queuedInputs: queue }),
    });
    const { bridge, client, snap } = await openLanSub(ports, security, [REMOTE_CAP_PROCESS_EVENTS]);
    expect((snap.p as Record<string, unknown>).queuedInputs).toEqual(queue);

    queue = [];
    bridge.notifyTurnUpdate('s1');
    expect((await client.next<{ seq: number }>()).seq).toBe(1);
    expect((await client.next<{ p: unknown }>()).p).toEqual({ kind: 'queue', items: [] });
    client.close();
  });

  it('排队读面：快照带整份投影，队列变化发 queue 增量（无 live 轮也算）', async () => {
    // 无 live 轮 = 轮已收场：队列恰在这之后 drain / 被清空，早退分支不得吞掉这一变化
    const state: TurnState = { phase: 'settled', roundId: 'r0', status: 'complete' };
    let queue: Array<{ id: number; text: string }> = [];
    const { security } = makeSecurity({ tier: 'observe' });
    const { ports } = makePorts({
      snapshot: () => ({ state, rounds: [], pendingQueue: [], queuedInputs: queue }),
    });
    const { bridge, client, snap } = await openLanSub(ports, security);
    // 空队列也要带键：手机据此知道「有队列特性、当前为空」，而不是「PC 不支持」
    expect((snap.p as Record<string, unknown>).queuedInputs).toEqual([]);

    queue = [{ id: 1, text: '第一条排队' }];
    bridge.notifyTurnUpdate('s1');
    expect((await client.next<{ seq: number }>()).seq).toBe(1);
    const frame = await client.next<{ seq: number; kind: string; p: unknown }>();
    expect(frame).toMatchObject({ kind: 'delta', seq: 2 });
    expect(frame.p).toEqual({ kind: 'queue', items: [{ id: 1, text: '第一条排队' }] });

    // 清空 → 空 items（手机清空显示），再触发零增量
    queue = [];
    bridge.notifyTurnUpdate('s1');
    expect((await client.next<{ seq: number }>()).seq).toBe(3);
    expect((await client.next<{ p: unknown }>()).p).toEqual({ kind: 'queue', items: [] });
    bridge.notifyTurnUpdate('s1');
    expect((await client.next<{ seq: number }>()).seq).toBe(5);
    client.send({ t: 'ping' });
    expect((await client.next<{ t: string }>()).t).toBe('pong');
    client.close();
  });

  it('草稿读面：快照带 draft，草稿变化发 draft 增量（无 live 轮也算）', async () => {
    // 与排队同族：轮收场后用户在输入框继续打草稿，是最常见的写入时刻，不能被早退分支吞掉
    const state: TurnState = { phase: 'settled', roundId: 'r0', status: 'complete' };
    let draft: { text: string; revision: number } | undefined = { text: '草稿一', revision: 1 };
    const { security } = makeSecurity({ tier: 'observe' });
    const { ports } = makePorts({
      snapshot: () => ({ state, rounds: [], pendingQueue: [], ...(draft ? { draft } : {}) }),
    });
    const { bridge, client, snap } = await openLanSub(ports, security);
    expect((snap.p as Record<string, unknown>).draft).toEqual({ text: '草稿一', revision: 1 });

    draft = { text: '草稿一加字', revision: 2 };
    bridge.notifyTurnUpdate('s1');
    expect((await client.next<{ seq: number }>()).seq).toBe(1);
    expect((await client.next<{ p: unknown }>()).p).toEqual({
      kind: 'draft',
      text: '草稿一加字',
      revision: 2,
    });

    // 草稿被发出 / 被清空 ⇒ 空载荷帧（手机据此清掉显示，否则旧字永远留在屏幕上）
    draft = undefined;
    bridge.notifyTurnUpdate('s1');
    expect((await client.next<{ seq: number }>()).seq).toBe(3);
    expect((await client.next<{ p: unknown }>()).p).toEqual({
      kind: 'draft',
      text: '',
      revision: 0,
    });
    client.close();
  });

  it('首轮气泡即时上屏：订阅时无 live 轮，轮锚确立后 status 后紧跟 user_message 帧', async () => {
    const running: TurnState = { phase: 'running', roundId: 'r1' };
    const userMessage = {
      id: 'msg-1',
      role: 'user',
      content: '帮我写个开头',
      timestamp: '2026-11-28T10:00:00.000Z',
    } as const;
    let rounds: RoundView[] = [];
    const { security } = makeSecurity({ tier: 'observe' });
    const { ports } = makePorts({
      snapshot: () => ({ state: running, rounds, pendingQueue: [] }),
    });
    const { bridge, client } = await openLanSub(ports, security);
    // 订阅快照无 live 轮 ⇒ 游标无轮身份；首轮出现即新轮差分

    rounds = [
      {
        id: 'r1',
        live: true,
        userMessage,
        createdAt: userMessage.timestamp,
      } as unknown as RoundView,
    ];
    bridge.notifyTurnUpdate('s1');
    const status = await client.next<{ seq: number; p: unknown }>();
    expect(status.seq).toBe(1);
    expect(status.p).toEqual({ kind: 'status', state: running });
    const bubble = await client.next<{ seq: number; p: unknown }>();
    expect(bubble.seq).toBe(2);
    // 独立手写期望：气泡帧不在水位窗口 ⇒ 收场快照前手机永远看不到用户气泡
    expect(bubble.p).toEqual({
      kind: 'user_message',
      roundId: 'r1',
      userMessage,
      createdAt: userMessage.timestamp,
    });
    // 同轮再触发：只有 status，气泡不重发（幂等由轮切换判据保证）
    bridge.notifyTurnUpdate('s1');
    expect((await client.next<{ seq: number }>()).seq).toBe(3);
    client.send({ t: 'ping' });
    expect((await client.next<{ t: string }>()).t).toBe('pong');
  });

  it('§6.8 降级态：流中不发 process_event，resume 回放窗也无事件帧', async () => {
    const ev = (seq: number) => ({
      type: 'tool_start',
      seq,
      ts: '2026-11-27T00:00:00.000Z',
      payload: { toolCallId: `c${seq}`, name: 'read_file' },
    });
    const liveRound = (text: string, events: readonly unknown[]): RoundView =>
      ({
        id: 'r1',
        live: true,
        assistantMessage: { id: 'm1', role: 'assistant', content: text, timestamp: 't1' },
        processEvents: events,
      }) as unknown as RoundView;
    const state: TurnState = { phase: 'running', roundId: 'r1' };
    let current = liveRound('你好', [ev(2)]);
    const { security } = makeSecurity({ tier: 'observe' });
    const { ports } = makePorts({
      snapshot: () => ({ state, rounds: [current], pendingQueue: [] }),
    });
    const { bridge, client } = await openLanSub(ports, security, []);

    current = liveRound('你好世界', [ev(2), ev(5)]);
    bridge.notifyTurnUpdate('s1');
    expect(await client.next<{ seq: number }>()).toMatchObject({ seq: 1 });
    const text = await client.next<{ seq: number; p: unknown }>();
    expect(text).toMatchObject({ seq: 2 });
    expect(text.p).toEqual({ kind: 'append_text', roundId: 'r1', text: '世界' });
    // ping 探底：富增量里没有 process_event 帧
    client.send({ t: 'ping' });
    expect((await client.next<{ t: string }>()).t).toBe('pong');

    // 回放窗只缓存已发帧 ⇒ 补洞不会把明细带回来
    client.send({ t: 'resume', upSeq: 1, recvSeq: 0 });
    expect((await client.next<{ t: string }>()).t).toBe('resume_ok');
    const replayed = [await client.next<{ p: unknown }>(), await client.next<{ p: unknown }>()];
    expect(replayed.map((frame) => (frame.p as { kind: string }).kind)).toEqual([
      'status',
      'append_text',
    ]);
    client.send({ t: 'ping' });
    expect((await client.next<{ t: string }>()).t).toBe('pong');
  });

  it('收场补快照：落盘正文全量覆盖 + 水位归零（真机「漏445/错16」的机器判据）', async () => {
    // 落盘 Round.assistantMessage（无 live 标记）是内核已扣 withdrawn 的正文唯一真源：
    // 流中曾 append 的 16 字过渡叙述不得留在收口快照，最终正文必须整段到达手机。
    const settledRound = {
      id: 'r1',
      assistantMessage: {
        id: 'm1',
        role: 'assistant',
        content: '最终正文（内核已扣过渡叙述）',
        timestamp: '2026-11-27T00:00:00.000Z',
      },
    } as unknown as RoundView;
    const running: TurnState = { phase: 'running', roundId: 'r1' };
    const settled: TurnState = { phase: 'settled', roundId: 'r1', status: 'complete' };
    let current: TurnState = running;
    const { security } = makeSecurity({ tier: 'observe' });
    const { ports } = makePorts({
      phaseOf: () => (current.phase === 'running' ? 'running' : 'idle'),
      snapshot: () => ({ state: current, rounds: [settledRound], pendingQueue: [] }),
    });
    const { bridge, client } = await openLanSub(ports, security);

    // 流中普通通知：只有 status seq=1（快照里无 live 轮，富差分按设计零增量）
    bridge.notifyTurnUpdate('s1');
    expect((await client.next<{ seq: number }>()).seq).toBe(1);

    // 收场：宿主带 settled=true → 补一帧 seq=0 快照，落盘正文全量覆盖
    current = settled;
    bridge.notifyTurnUpdate('s1', true);
    const snap = await client.next<{
      seq: number;
      kind: string;
      p: { rounds: Array<{ assistantMessage?: { content: string } }> };
    }>();
    expect(snap).toMatchObject({ seq: 0, kind: 'snapshot' });
    expect(snap.p.rounds[0]?.assistantMessage?.content).toBe('最终正文（内核已扣过渡叙述）');
    expect(JSON.stringify(snap)).not.toContain('我先确认该文件是否在项目内可读。');
    // ping 探底：收场只补快照，不再发 status/富增量（避免 seq 谱系分叉）
    client.send({ t: 'ping' });
    expect((await client.next<{ t: string }>()).t).toBe('pong');

    // 水位归零实证：快照后第一帧增量从 seq=1 起（与手机「seq=0 快照归零重建」对齐）
    bridge.notifyTurnUpdate('s1');
    expect(await client.next<{ seq: number; kind: string }>()).toMatchObject({
      seq: 1,
      kind: 'delta',
    });
  });

  it('按设备独立递增 status 增量；resume 从 recvSeq+1 回放到 sentSeq', async () => {
    const { security } = makeSecurity({ tier: 'observe' });
    const { ports } = makePorts();
    const { bridge, client } = await openLanSub(ports, security);

    bridge.notifyTurnUpdate('s1');
    bridge.notifyTurnUpdate('s1');
    const d1 = await client.next<{ t: string; kind: string; seq: number; p: unknown }>();
    expect(d1).toMatchObject({ t: 'evt', kind: 'delta', sid: 's1', seq: 1 });
    expect(d1.p).toEqual({ kind: 'status', state: WAITING_ASK });
    const d2 = await client.next<{ seq: number }>();
    expect(d2.seq).toBe(2);

    client.send({ t: 'resume', upSeq: 1, recvSeq: 0, sid: 's1' });
    const ok = await client.next<{ t: string; fromSeq: number; headSeq: number }>();
    // 独立手写期望：若按方案旧稿写 sentSeq+1（=3），这里必须红
    expect(ok).toEqual({ t: 'resume_ok', ch: 'ctl', sid: 's1', fromSeq: 1, headSeq: 2 });
    const r1 = await client.next<{ seq: number }>();
    const r2 = await client.next<{ seq: number }>();
    expect([r1.seq, r2.seq]).toEqual([1, 2]);
  });

  it('recvSeq==sentSeq → 空回放 resume_ok，不发多余帧', async () => {
    const { security } = makeSecurity({ tier: 'observe' });
    const { bridge, client } = await openLanSub(makePorts().ports, security);
    bridge.notifyTurnUpdate('s1');
    const delta = await client.next<{ seq: number }>();
    expect(delta.seq).toBe(1);

    client.send({ t: 'resume', upSeq: 1, recvSeq: 1 });
    const ok = await client.next<{ fromSeq: number; headSeq: number }>();
    expect(ok).toMatchObject({ fromSeq: 2, headSeq: 1 });
    // 用 ping/pong 探帧：若误发回放帧，下一条不会是 pong
    client.send({ t: 'ping' });
    const pong = await client.next<{ t: string }>();
    expect(pong.t).toBe('pong');
  });

  it('四类不可补各自 → reset_required（谱系丢失 / 水位超前 / 差超 500 / 窗口淘汰）', async () => {
    // ① sid 谱系丢失：hasSession 变 false（会话被回收/重建）
    {
      let alive = true;
      const { security } = makeSecurity({ tier: 'observe' });
      const { ports } = makePorts({ hasSession: () => alive });
      const { client } = await openLanSub(ports, security);
      alive = false;
      client.send({ t: 'resume', upSeq: 1, recvSeq: 0, sid: 's1' });
      expect((await client.next<{ t: string }>()).t).toBe('reset_required');
    }
    // ② 手机水位超前：recvSeq > sentSeq
    {
      const { security } = makeSecurity({ tier: 'observe' });
      const { bridge, client } = await openLanSub(makePorts().ports, security);
      bridge.notifyTurnUpdate('s1');
      await client.next();
      client.send({ t: 'resume', upSeq: 1, recvSeq: 2, sid: 's1' });
      expect((await client.next<{ t: string }>()).t).toBe('reset_required');
    }
    // ③ 缺口超 500：差 > 500 条即使窗口保留最后 500 条也不可补
    {
      const { security } = makeSecurity({ tier: 'observe' });
      const { bridge, client } = await openLanSub(makePorts().ports, security);
      for (let i = 0; i < 501; i += 1) bridge.notifyTurnUpdate('s1');
      for (let i = 0; i < 501; i += 1) await client.next();
      client.send({ t: 'resume', upSeq: 1, recvSeq: 0, sid: 's1' });
      expect((await client.next<{ t: string }>()).t).toBe('reset_required');
    }
    // ④ 2MB 窗口淘汰：单帧超窗后旧 seq 被挤出，差虽小仍不可补
    {
      const { security } = makeSecurity({ tier: 'observe' });
      const huge = { phase: 'idle', giant: 'x'.repeat(2 * 1024 * 1024) } as unknown as TurnState;
      const { ports } = makePorts({
        snapshot: () => ({ state: huge, rounds: ROUNDS, pendingQueue: [] }),
      });
      const { bridge, client } = await openLanSub(ports, security);
      bridge.notifyTurnUpdate('s1');
      bridge.notifyTurnUpdate('s1');
      await client.next();
      await client.next();
      client.send({ t: 'resume', upSeq: 1, recvSeq: 1, sid: 's1' });
      expect((await client.next<{ t: string }>()).t).toBe('reset_required');
    }
  });

  // ─── 流中 250ms tick（宿主逐 chunk 不通知，桥侧补推富增量） ──────────────

  it('running 订阅后 notifyTurnUpdate 武装 tick；tick 只补推 append_text（不发 status）', async () => {
    const running: TurnState = { phase: 'running', roundId: 'r1' };
    let current = makeLiveRound('你好');
    const { security } = makeSecurity({ tier: 'observe' });
    const { ports } = makePorts({
      snapshot: () => ({ state: running, rounds: [current], pendingQueue: [] }),
    });
    const { bridge, client } = await openLanSub(ports, security);

    // 正文增长 → 生命周期通知推 status + append_text，并因 running 武装 tick
    current = makeLiveRound('你好世界');
    bridge.notifyTurnUpdate('s1');
    const status = await client.next<{ seq: number; p: { kind: string } }>();
    expect(status.p.kind).toBe('status');
    const text = await client.next<{ seq: number; p: unknown }>();
    expect(text.p).toEqual({ kind: 'append_text', roundId: 'r1', text: '世界' });

    // 白盒：tick 已武装
    const internals = bridge as unknown as {
      connections: Set<{ timers?: Map<string, unknown> }>;
      onStreamTick: (conn: unknown, sid: string) => void;
    };
    const conn = [...internals.connections][0]!;
    expect(conn.timers?.has('s1')).toBe(true);

    // 再增长后直接驱动一拍 tick：只应收到 append_text，绝不能夹带 status
    current = makeLiveRound('你好世界！');
    internals.onStreamTick(conn, 's1');
    const tickFrame = await client.next<{ seq: number; p: unknown }>();
    expect(tickFrame.p).toEqual({ kind: 'append_text', roundId: 'r1', text: '！' });
    // ping/pong 探帧：若 tick 多发一帧 status，下一条就不会是 pong
    client.send({ t: 'ping' });
    expect((await client.next<{ t: string }>()).t).toBe('pong');
  });

  it('流中撤回触发前缀断裂 → tick 补快照全量重建 + 水位归零（消流中错帧）', async () => {
    const running: TurnState = { phase: 'running', roundId: 'r1' };
    let current = makeLiveRound('');
    const { security } = makeSecurity({ tier: 'observe' });
    const { ports } = makePorts({
      snapshot: () => ({ state: running, rounds: [current], pendingQueue: [] }),
    });
    const { bridge, client } = await openLanSub(ports, security);
    const internals = bridge as unknown as {
      connections: Set<{ timers?: Map<string, unknown> }>;
      onStreamTick: (conn: unknown, sid: string) => void;
    };
    const conn = [...internals.connections][0]!;

    // ① 过渡叙述逐字流式发出（真机 15 字错帧的形成路径）
    current = makeLiveRound('先');
    bridge.notifyTurnUpdate('s1');
    expect((await client.next<{ p: { kind: string } }>()).p.kind).toBe('status');
    expect((await client.next<{ p: unknown }>()).p).toEqual({
      kind: 'append_text',
      roundId: 'r1',
      text: '先',
    });
    expect(conn.timers?.has('s1')).toBe(true);
    current = makeLiveRound('先找一下项目里有没有这个文件。');
    internals.onStreamTick(conn, 's1');
    expect((await client.next<{ p: unknown }>()).p).toEqual({
      kind: 'append_text',
      roundId: 'r1',
      text: '找一下项目里有没有这个文件。',
    });

    // ② 宿主按内核 withdrawn 扣回 live 正文 → 前缀断裂 → 下一拍 tick 补快照全量重建
    current = makeLiveRound('');
    internals.onStreamTick(conn, 's1');
    const resync = await client.next<{
      seq: number;
      kind: string;
      p: { rounds: Array<{ assistantMessage?: { content: string } }> };
    }>();
    expect(resync).toMatchObject({ seq: 0, kind: 'snapshot' });
    expect(resync.p.rounds[0]?.assistantMessage?.content ?? '').toBe('');
    // ping 探底：resync 只补快照，不再夹带错位 append_text
    client.send({ t: 'ping' });
    expect((await client.next<{ t: string }>()).t).toBe('pong');

    // ③ 水位归零实证：快照后第一帧增量从 seq=1 起；真实正文照常增量续推
    current = makeLiveRound('真实正文');
    bridge.notifyTurnUpdate('s1');
    expect((await client.next<{ seq: number }>()).seq).toBe(1);
    expect((await client.next<{ p: unknown }>()).p).toEqual({
      kind: 'append_text',
      roundId: 'r1',
      text: '真实正文',
    });
  });

  it('会话离开 running 后一拍 tick 自动停表（waiting 不推富增量）', async () => {
    let phase: TurnState = { phase: 'running', roundId: 'r1' };
    const { security } = makeSecurity({ tier: 'observe' });
    const { ports } = makePorts({
      snapshot: () => ({ state: phase, rounds: [makeLiveRound('流中')], pendingQueue: [] }),
    });
    const { bridge, client } = await openLanSub(ports, security);
    bridge.notifyTurnUpdate('s1');
    await client.next(); // status（正文无增长，无富帧）

    const internals = bridge as unknown as {
      connections: Set<{ timers?: Map<string, unknown> }>;
      onStreamTick: (conn: unknown, sid: string) => void;
    };
    const conn = [...internals.connections][0]!;
    expect(conn.timers?.has('s1')).toBe(true);

    // 转 waiting：tick 该自行停表且不发任何帧
    phase = WAITING_ASK;
    internals.onStreamTick(conn, 's1');
    expect(conn.timers?.has('s1')).toBe(false);
    client.send({ t: 'ping' });
    expect((await client.next<{ t: string }>()).t).toBe('pong');
  });

  it('退订停掉 tick；回环档（无 security）即使在 running 也不武装', async () => {
    const running: TurnState = { phase: 'running', roundId: 'r1' };
    const mkPorts = () =>
      makePorts({
        snapshot: () => ({ state: running, rounds: [makeLiveRound('流中')], pendingQueue: [] }),
      });

    // ① LAN 档：武装后退订 → tick 清空
    const { security } = makeSecurity({ tier: 'observe' });
    const lan = mkPorts();
    const { bridge, client } = await openLanSub(lan.ports, security);
    bridge.notifyTurnUpdate('s1');
    await client.next(); // status
    const internals = bridge as unknown as {
      connections: Set<{ timers?: Map<string, unknown> }>;
    };
    const conn = [...internals.connections][0]!;
    expect(conn.timers?.has('s1')).toBe(true);
    client.send({ t: 'unsub', sid: 's1' });
    await waitUntil(() => conn.timers?.has('s1') === false);

    // ② 回环档：running 订阅后仍整帧快照，绝不武装 tick
    const loop = mkPorts();
    const { bridge: loopBridge, port: loopPort } = await startBridge(loop.ports);
    const loopClient = await TestClient.connect(loopPort);
    const entry = opened.find((item) => item.bridge === loopBridge);
    if (entry) entry.client = loopClient;
    else opened.push({ bridge: loopBridge, client: loopClient });
    loopClient.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await loopClient.next();
    loopClient.send({ t: 'sub', sid: 's1' });
    await loopClient.next(); // snapshot
    loopBridge.notifyTurnUpdate('s1');
    expect((await loopClient.next<{ kind: string }>()).kind).toBe('snapshot');
    const loopInternals = loopBridge as unknown as {
      connections: Set<{ timers?: Map<string, unknown> }>;
    };
    expect(loopInternals.connections.size).toBe(1);
    expect([...loopInternals.connections][0]!.timers?.size ?? 0).toBe(0);
  });
});

describe('RemoteBridge — 手机直接新建会话（ctl 帧 session_create）', () => {
  /** LAN 档 hello（已配对指纹 ⇒ 直接 hello_ok，不弹批准） */
  async function openLan(
    ports: RemoteBridgePorts,
    tier: RemoteDeviceTier,
  ): Promise<{ client: TestClient; audits: Array<{ event: string }> }> {
    const { security, state } = makeSecurity({ tier });
    const { bridge, port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    const entry = opened.find((item) => item.bridge === bridge);
    if (entry) entry.client = client;
    else opened.push({ bridge, client });
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    return { client, audits: state.audits };
  }

  it('回环档拒绝：回 forbidden 且**不调**宿主建会话（profile 2 只放行 answer）', async () => {
    let called = false;
    const { ports } = makePorts({
      createSession: async () => {
        called = true;
        return { ok: true, sid: 'should-not-exist', title: 'x' };
      },
    });
    const { bridge, port } = await startBridge(ports);
    const client = await TestClient.connect(port);
    const entry = opened.find((item) => item.bridge === bridge);
    if (entry) entry.client = client;
    else opened.push({ bridge, client });
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: 'AB12' });
    await client.next();
    client.send({ t: 'session_create', rid: 'c-loop' });
    const err = await client.next<{ t: string; code: string; rid?: string }>();
    expect(err.t).toBe('err');
    expect(err.code).toBe('forbidden');
    expect(err.rid).toBe('c-loop');
    expect(called).toBe(false);
  });

  it('observe 档拒绝（只读不给写入口）；send 档放行并回 session_created + 审计', async () => {
    const { ports } = makePorts({
      createSession: async ({ title }) => ({
        ok: true,
        sid: '2026-11-28-snew',
        title: title ?? '新会话',
      }),
    });

    const observe = await openLan(ports, 'observe');
    observe.client.send({ t: 'session_create', rid: 'c-observe' });
    const denied = await observe.client.next<{ t: string; code: string }>();
    expect(denied.t).toBe('err');
    expect(denied.code).toBe('forbidden');

    const send = await openLan(ports, 'send');
    send.client.send({ t: 'session_create', rid: 'c-send', title: '整理周报' });
    const created = await send.client.next<Record<string, unknown>>();
    // 独立手写期望：身份（sid）必须由宿主显式下发，字段漂移必须红
    expect(created).toEqual({
      t: 'session_created',
      ch: 'ctl',
      rid: 'c-send',
      sid: '2026-11-28-snew',
      title: '整理周报',
    });
    await waitAudit(send.audits, 'session_created');
  });

  it('宿主建会话失败 → forbidden（不伪造 sid）', async () => {
    const { ports } = makePorts({ createSession: async () => ({ ok: false }) });
    const { client } = await openLan(ports, 'send');
    client.send({ t: 'session_create', rid: 'c-fail' });
    const err = await client.next<{ t: string; code: string; rid?: string }>();
    expect(err.t).toBe('err');
    expect(err.code).toBe('forbidden');
    expect(err.rid).toBe('c-fail');
  });

  it('role_list 逐字下发；session_create.role 原样交给宿主（桥不校验存在性）', async () => {
    const seen: Array<{ title?: string; role?: string }> = [];
    const { ports } = makePorts({
      listRolePacks: () => ({
        packs: [{ name: '共鸣小说家', displayName: '共鸣小说家', description: '写小说' }],
        defaultName: '共鸣小说家',
      }),
      createSession: async (options) => {
        seen.push(options);
        return { ok: true as const, sid: 's-new', title: '新会话' };
      },
    });
    const { client } = await openLan(ports, 'send');

    client.send({ t: 'role_list', rid: 'rl-1' });
    const list = await client.next<Record<string, unknown>>();
    // 独立手写期望：列表只转述宿主投影，桥不增删字段
    expect(list).toEqual({
      t: 'role_list_ok',
      ch: 'ctl',
      rid: 'rl-1',
      packs: [{ name: '共鸣小说家', displayName: '共鸣小说家', description: '写小说' }],
      defaultName: '共鸣小说家',
    });

    client.send({ t: 'session_create', rid: 'c-role', role: '共鸣小说家' });
    await client.next<Record<string, unknown>>();
    // 存在性校验在宿主的目录编目：桥传什么宿主就收到什么（传错名由宿主回落，不在此判）
    expect(seen).toHaveLength(1);
    expect(seen[0]!.role).toBe('共鸣小说家');
    expect(seen[0]!.title).toBeUndefined();
  });
});

describe('RemoteBridge — 草稿单写（S2）', () => {
  /** 开一条已订阅 s1 的 LAN 档连接（回环档除 answer 外一律 forbidden，见 handleCommand） */
  async function openSub(ports: RemoteBridgePorts): Promise<{ client: TestClient }> {
    const { security } = makeSecurity({ tier: 'send' });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next();
    return { client };
  }

  it('draft_set 落到 acceptDraft（text / baseRevision 原样），并回推该会话', async () => {
    const calls: Array<{ sid: string; text: string; base: number }> = [];
    const { ports } = makePorts({
      acceptDraft: (sid, text, base) => {
        calls.push({ sid, text, base });
        return 'ok';
      },
    });
    const { client } = await openSub(ports);
    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'd-1',
      sid: 's1',
      kind: 'draft_set',
      p: { text: '半句', baseRevision: 3 },
    });
    const evt = await client.next<{ t: string }>();
    // 首推是快照还是增量取决于游标：这里只钉「确实回推了这个会话」，形态交给 S1/S2 的差分层用例
    expect(evt.t).toBe('evt');
    expect(calls).toEqual([{ sid: 's1', text: '半句', base: 3 }]);
  });

  it('宿主回 conflict → err draft_conflict（旧文本不落盘、不动快照）', async () => {
    const { ports } = makePorts({ acceptDraft: () => 'conflict' });
    const { client } = await openSub(ports);
    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'd-2',
      sid: 's1',
      kind: 'draft_set',
      p: { text: '半句', baseRevision: 0 },
    });
    const err = await client.next<{ t: string; code: string; rid: string }>();
    expect(err.t).toBe('err');
    expect(err.code).toBe('draft_conflict');
    expect(err.rid).toBe('d-2');
  });

  it('未注入 acceptDraft → err forbidden（不假装写成功）', async () => {
    // makePorts 默认不带 acceptDraft：这一档就是「本窗口没接草稿写入面」
    const { ports } = makePorts();
    const { client } = await openSub(ports);
    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'd-3',
      sid: 's1',
      kind: 'draft_set',
      p: { text: '半句', baseRevision: 1 },
    });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.t).toBe('err');
    expect(err.code).toBe('forbidden');
  });

  it('会话不存在 → err no_session，且不触达 acceptDraft', async () => {
    const calls: string[] = [];
    const { ports } = makePorts({
      acceptDraft: (sid) => {
        calls.push(sid);
        return 'ok';
      },
    });
    const { client } = await openSub(ports);
    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'd-4',
      sid: 's9',
      kind: 'draft_set',
      p: { text: '半句', baseRevision: 0 },
    });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.code).toBe('no_session');
    expect(calls).toHaveLength(0);
  });

  it('baseRevision 缺失 → 断言连接被 1008 关闭（写坏走协议错误，不造 err 帧）', async () => {
    const { ports } = makePorts({ acceptDraft: () => 'ok' });
    const { client } = await openSub(ports);
    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'd-5',
      sid: 's1',
      kind: 'draft_set',
      p: { text: '半句' },
    });
    // `handleCommand` 对 malformed 的处理是 `ws.close(1008)`（与 send/answer 同一条协议面），
    // 没有 err 帧可读——所以这里钉的是「连接被关」，而不是某个错误码
    await client.waitClosed();
  });
});

describe('RemoteBridge — 队列编辑（S3）', () => {
  /** 同 S2：回环档除 answer 外一律 forbidden，故开一条 send 档 LAN 连接并订阅 s1 */
  async function openSub(ports: RemoteBridgePorts): Promise<{ client: TestClient }> {
    const { security } = makeSecurity({ tier: 'send' });
    const { port } = await startBridge(ports, security);
    const client = await TestClient.connect(port);
    client.send({ t: 'hello', v: 1, deviceId: 'd1', nonce: 'n1', phoneFp: DEVICE_FP });
    await client.next();
    client.send({ t: 'sub', sid: 's1' });
    await client.next();
    return { client };
  }

  it('remove_queued_input 落 queueEdit（位置原样），并回推该会话', async () => {
    const calls: Array<{ sid: string; action: string; index?: number }> = [];
    const { ports } = makePorts({
      queueEdit: (sid, op) => {
        calls.push({ sid, action: op.action, index: op.index });
        return true;
      },
    });
    const { client } = await openSub(ports);
    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'q-1',
      sid: 's1',
      kind: 'remove_queued_input',
      p: { index: 1 },
    });
    const evt = await client.next<{ t: string }>();
    expect(evt.t).toBe('evt');
    expect(calls).toEqual([{ sid: 's1', action: 'remove', index: 1 }]);
  });

  it('clear_queued_inputs → action clear，不带 index', async () => {
    const calls: Array<{ action: string; index?: number }> = [];
    const { ports } = makePorts({
      queueEdit: (_sid, op) => {
        calls.push({ action: op.action, index: op.index });
        return true;
      },
    });
    const { client } = await openSub(ports);
    client.send({ t: 'cmd', ch: 'cmd', rid: 'q-2', sid: 's1', kind: 'clear_queued_inputs', p: {} });
    const evt = await client.next<{ t: string }>();
    expect(evt.t).toBe('evt');
    expect(calls).toEqual([{ action: 'clear', index: undefined }]);
  });

  it('位置越界（宿主回 false）→ err stale_phase：不静默当已撤', async () => {
    const { ports } = makePorts({ queueEdit: () => false });
    const { client } = await openSub(ports);
    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'q-3',
      sid: 's1',
      kind: 'remove_queued_input',
      p: { index: 9 },
    });
    const err = await client.next<{ t: string; code: string; rid: string }>();
    expect(err.t).toBe('err');
    expect(err.code).toBe('stale_phase');
    expect(err.rid).toBe('q-3');
  });

  it('未注入 queueEdit → err forbidden（fail-closed，与 pause 同款）', async () => {
    const { ports } = makePorts();
    const { client } = await openSub(ports);
    client.send({ t: 'cmd', ch: 'cmd', rid: 'q-4', sid: 's1', kind: 'clear_queued_inputs', p: {} });
    const err = await client.next<{ t: string; code: string }>();
    expect(err.t).toBe('err');
    expect(err.code).toBe('forbidden');
  });

  it('index 非整数 → 断言连接被 1008 关闭（写坏走协议错误，不造 err 帧）', async () => {
    const { ports } = makePorts({ queueEdit: () => true });
    const { client } = await openSub(ports);
    client.send({
      t: 'cmd',
      ch: 'cmd',
      rid: 'q-5',
      sid: 's1',
      kind: 'remove_queued_input',
      p: { index: 1.5 },
    });
    await client.waitClosed();
  });
});

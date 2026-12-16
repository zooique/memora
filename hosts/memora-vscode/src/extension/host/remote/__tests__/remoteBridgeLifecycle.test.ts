/**
 * 远程桥运行时启停（2026-11-28）
 *
 * 守住三件事：
 *   ① 运行时开关启动的桥进同一份实例登记，状态回推读得到；
 *   ② 停桥真实清运行时登记 / 句柄，且幂等；
 *   ③ 设置页只上报 toggle，宿主按 isRunning 真值决定翻转方向。
 *
 * 说明：extension.ts 是零测试覆盖区，这里的生命周期函数属 `remoteBridgeHost.ts`，
 * 可测；扩展里把生命周期注册进来的接线仍由 tsc / 产物实读兜底。
 */
// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { Server as HttpsServer } from 'node:https';
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { createRemoteIdentity, type RemoteIdentity } from '../remoteIdentity.js';

const h = vi.hoisted(() => ({
  l10n: { t: (s: string) => s },
  info: vi.fn(),
  warning: vi.fn(),
  /** 工作区信任是 LAN 启动硬前置；用可变值覆盖信任 / 未信任两种场景 */
  trusted: true,
}));

vi.mock('vscode', () => ({
  l10n: h.l10n,
  window: { showInformationMessage: h.info, showWarningMessage: h.warning },
  workspace: {
    workspaceFolders: [],
    get isTrusted() {
      return h.trusted;
    },
  },
}));

import {
  createAuditSink,
  getActiveRemoteBridge,
  getRemoteBridgeLastError,
  getRemoteBridgeRuntime,
  registerRemoteBridgeLifecycle,
  remoteBindConfig,
  startRemoteBridge,
  stopActiveRemoteBridge,
  toggleRemoteBridge,
} from '../remoteBridgeHost.js';
import { RemoteAuditLog } from '../remoteAudit.js';

/** 测试用 SecretStorage 中保存的 PC 身份（缺失时由启动流程生成） */
const pcIdentityStore = new Map<string, string>();
/** 测试用 globalState（设备表 / 上次监听端口等） */
const globalStateStore = new Map<string, unknown>();

/** 构造带真实临时审计目录与内存密钥 / 状态的 VS Code 上下文替身 */
function makeLanContext(storageDir: string): never {
  return {
    subscriptions: [],
    secrets: {
      get: async (key: string) => pcIdentityStore.get(key),
      store: async (key: string, value: string) => {
        pcIdentityStore.set(key, value);
      },
    },
    globalState: {
      get: <T>(key: string): T | undefined => globalStateStore.get(key) as T | undefined,
      update: async (key: string, value: unknown) => {
        globalStateStore.set(key, value);
      },
    },
    globalStorageUri: { fsPath: storageDir },
  } as never;
}

/** 等待条件成立（真实 TLS / WS 事件顺序不能靠固定 sleep 猜） */
async function waitForCondition(predicate: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`waitForCondition 超时：${message}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 打开一条 wss 连接并完成一次 hello；等连接关闭后返回首帧（无业务帧 = 被传输层拒绝） */
function helloOverTls(
  port: number,
  identity: RemoteIdentity,
  phoneFp: string,
  pid?: string,
): Promise<{ firstFrame: Record<string, unknown> | undefined; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}`, {
      key: identity.keyPem,
      cert: identity.certPem,
      rejectUnauthorized: false,
    });
    /** 第一条业务帧；TLS 层直接断开时保持 undefined */
    let firstFrame: Record<string, unknown> | undefined;
    /** 防止超时与 close 竞争导致 Promise 落定两次 */
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      ws.terminate();
      reject(new Error('helloOverTls 超时'));
    }, 5_000);
    ws.on('message', (data) => {
      if (!firstFrame) firstFrame = JSON.parse(data.toString()) as Record<string, unknown>;
    });
    ws.on('error', () => {
      // 被限流的连接可能在 upgrade 前由服务端销毁；close 事件随后统一结算。
      // 这里不吞掉所有错误后立刻 resolve，否则断言可能跑到连接真正关闭之前。
    });
    ws.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ firstFrame, closed: true });
    });
    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          t: 'hello',
          v: 1,
          deviceId: 'guard-phone',
          nonce: `n-${Date.now()}-${Math.random()}`,
          phoneFp,
          ...(pid === undefined ? {} : { pid }),
        }),
      );
    });
  });
}

/** 回环档用最小上下文（LAN 才读 secrets / globalState） */
function makeContext(): never {
  return {
    subscriptions: [],
    secrets: { get: async () => undefined, store: async () => undefined },
    globalState: { get: () => undefined, update: async () => undefined },
    globalStorageUri: { fsPath: '' },
  } as never;
}

/** 桥端口只需 start() 不触碰的部分；start 阶段不会调会话投影 */
function makeDeps(): never {
  return {
    panel: {
      projectSession: () => ({ state: { phase: 'idle' }, rounds: [], pendingQueue: [] }),
      buildLiveTurnFromBuffer: () => undefined,
      handleInput: async () => undefined,
      getAssistantSessionId: () => undefined,
      answerConfirm: () => false,
      pendingConfirm: () => ({ count: 0 }),
    },
    store: { listSessions: () => [] },
    log: () => undefined,
    createSession: async () => false,
    listRolePacks: () => ({ packs: [] }),
  } as never;
}

afterEach(async () => {
  await stopActiveRemoteBridge();
  h.trusted = true;
  vi.clearAllMocks();
});

describe('remoteBridgeHost · tunnel 档绑定判据（§19.3 profile 4 / §4.6.1）', () => {
  it('隧道档只绑回环 127.0.0.1，不破 R1 不监听公网的例外', () => {
    expect(remoteBindConfig('tunnel', '192.168.1.10')).toEqual({
      host: '127.0.0.1',
      handleAddress: '',
    });
  });

  it('隧道档句柄地址恒空：即便识别到 LAN 地址也不塞进配对串候选', () => {
    expect(remoteBindConfig('tunnel', '192.168.1.10').handleAddress).toBe('');
    expect(remoteBindConfig('tunnel', undefined).handleAddress).toBe('');
  });

  it('LAN 档行为逐字不变（不带伤边界）', () => {
    expect(remoteBindConfig('lan', '192.168.1.10')).toEqual({
      host: '0.0.0.0',
      handleAddress: '192.168.1.10',
    });
    expect(remoteBindConfig('lan', undefined)).toEqual({
      host: '0.0.0.0',
      handleAddress: '0.0.0.0',
    });
  });
});

describe('remoteBridgeHost · LAN 启动硬前置（G1 / 工作区信任）', () => {
  it('未信任工作区：不加载证书、不监听、不写运行时状态，并显式记录拒绝原因', async () => {
    h.trusted = false;
    const bridge = await startRemoteBridge(makeDeps(), { context: makeContext() }, 'lan', 0);
    expect(bridge).toBeUndefined();
    expect(getActiveRemoteBridge()).toBeUndefined();
    expect(getRemoteBridgeRuntime()).toBeUndefined();
    expect(getRemoteBridgeLastError()).toContain('未受信任');
    expect(h.warning).toHaveBeenCalledTimes(1);
    expect(String(h.warning.mock.calls[0][0])).toContain('未受信任');
  });

  it('loopback 不受 LAN 信任闸影响（开发档仍可启动，且实际只监听回环）', async () => {
    h.trusted = false;
    const bridge = await startRemoteBridge(makeDeps(), { context: makeContext() }, 'loopback');
    expect(bridge).toBeDefined();
    expect(bridge?.listeningPort).toBeGreaterThan(0);
    expect(getRemoteBridgeRuntime()).toMatchObject({ mode: 'loopback' });
  });
});

describe('remoteBridgeHost · LAN 真实安全装配（G1 / G3 / G5）', () => {
  /** 本用例创建的临时目录，afterEach 统一清理 */
  const tempDirs: string[] = [];
  /** 端口占用用例的占位 TCP server，确保断言失败时也释放端口 */
  const blockers: TcpServer[] = [];

  afterEach(async () => {
    // 先停桥并等 bridge_stopped 审计写完，再删临时根目录，避免删除后又被 sink 重建。
    await stopActiveRemoteBridge();
    await Promise.all(
      blockers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            if (!server.listening) {
              resolve();
              return;
            }
            server.close(() => resolve());
          }),
      ),
    );
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('真实启动：hello 失败累计到封禁后，TLS 层对新证书连接失败关闭；审计落 globalStorage', async () => {
    const storageDir = mkdtempSync(join(tmpdir(), 'memora-lan-e2e-'));
    tempDirs.push(storageDir);
    pcIdentityStore.clear();
    globalStateStore.clear();
    const bridge = await startRemoteBridge(
      makeDeps(),
      { context: makeLanContext(storageDir) },
      'lan',
      0,
    );
    expect(bridge?.listeningPort).toBeGreaterThan(0);
    const port = bridge!.listeningPort!;
    // G1 实际绑定面：纯函数 remoteBindConfig 之外，再确认启动时把 0.0.0.0 交给了 server。
    // 测试环境可能没有可用 LAN 地址，但绑定通配地址在本机必然可连。
    const address = (
      bridge as unknown as { externalServer?: HttpsServer }
    ).externalServer?.address();
    expect(address).toMatchObject({ address: '0.0.0.0', port });
    const phone = await createRemoteIdentity();

    // 与生产默认阈值一致：5 次错误口令；每次都应收到 bad_passcode，而不是超时 / 假成功。
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = await helloOverTls(port, phone, phone.fingerprint, '00000000');
      expect(result.firstFrame).toMatchObject({ t: 'err', code: 'bad_passcode' });
    }

    // 第 6 次走同一条真实 wss 链路：host 的 TLS 层必须复用 hello 的限流器，
    // 在 secureConnection 阶段直接断开，因而收不到任何业务帧。
    const blocked = await helloOverTls(port, phone, phone.fingerprint, '00000000');
    expect(blocked.firstFrame).toBeUndefined();
    expect(blocked.closed).toBe(true);

    const auditFile = join(storageDir, 'remote-audit.log');
    await waitForCondition(() => {
      try {
        const text = readFileSync(auditFile, 'utf8');
        return (
          text.includes('"event":"tls_peer_rejected"') && text.includes('"detail":"rate_limited"')
        );
      } catch {
        return false;
      }
    }, 'tls_peer_rejected/rate_limited 审计落盘');
    const events = readFileSync(auditFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event: string; detail?: string });
    expect(events.some((event) => event.event === 'bridge_listening')).toBe(true);
    expect(
      events.filter((event) => event.event === 'pairing_rejected').length,
    ).toBeGreaterThanOrEqual(5);
    // 第 6 次在 TLS 层被拒，审计 detail=rate_limited；若桥仍走到 hello，则会记 pairing_rate_limited。
    expect(
      events.some(
        (event) => event.event === 'tls_peer_rejected' && event.detail === 'rate_limited',
      ),
    ).toBe(true);
  }, 30_000);

  it('G1 监听失败：真实端口占用时返回 undefined、不登记运行时，并保留可见错误', async () => {
    const storageDir = mkdtempSync(join(tmpdir(), 'memora-lan-bind-fail-'));
    tempDirs.push(storageDir);
    pcIdentityStore.clear();
    globalStateStore.clear();

    // 先占住 0.0.0.0 的随机端口；LAN 启动也绑 0.0.0.0，因此必然 EADDRINUSE。
    const blocker = createTcpServer();
    blockers.push(blocker);
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '0.0.0.0', () => resolve());
    });
    const address = blocker.address();
    if (!address || typeof address === 'string') throw new Error('占位 TCP server 未取得端口');

    const bridge = await startRemoteBridge(
      makeDeps(),
      { context: makeLanContext(storageDir) },
      'lan',
      address.port,
    );
    expect(bridge).toBeUndefined();
    expect(getActiveRemoteBridge()).toBeUndefined();
    expect(getRemoteBridgeRuntime()).toBeUndefined();
    expect(getRemoteBridgeLastError()).toContain(String(address.port));
    expect(getRemoteBridgeLastError()).toMatch(/占用|EADDRINUSE|already in use/i);
    expect(h.warning).toHaveBeenCalledTimes(1);
  }, 30_000);
});

describe('remoteBridgeHost · 审计真实落盘（G5）', () => {
  /** 本用例创建的临时目录，afterEach 统一清理 */
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('globalStorage 不存在时自动建目录，两条事件以 NDJSON 追加且重启实例后仍保留', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memora-audit-'));
    tempDirs.push(root);
    // 目录刻意不存在：验证 sink 自己 mkdir recursive，而不是依赖 VS Code 预建 globalStorage。
    const storageDir = join(root, 'nested-global-storage');
    const nowValues = [1_700_000_000_000, 1_700_000_001_000];
    let call = 0;
    const makeLog = (): RemoteAuditLog =>
      new RemoteAuditLog(
        createAuditSink(storageDir),
        () => nowValues[Math.min(call++, nowValues.length - 1)],
      );

    await makeLog().record({ event: 'bridge_listening', detail: '127.0.0.1:47831' });
    // 第二个 log 实例模拟窗口重启：追加必须落在同一文件，不能覆盖第一行。
    await makeLog().record({ event: 'bridge_stopped' });

    const text = readFileSync(join(storageDir, 'remote-audit.log'), 'utf8');
    const lines = text.trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines.every((line) => !line.includes('\n'))).toBe(true);
    expect(JSON.parse(lines[0])).toMatchObject({
      at: 1_700_000_000_000,
      event: 'bridge_listening',
      detail: '127.0.0.1:47831',
    });
    expect(JSON.parse(lines[1])).toMatchObject({
      at: 1_700_000_001_000,
      event: 'bridge_stopped',
    });
  });

  it('审计写入失败：record 不 reject、错误进日志，且不阻断调用方继续服务', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memora-audit-fail-'));
    tempDirs.push(root);
    // 用一个普通文件占据 sink 要创建的目录：mkdir 必然 EEXIST，且不是 mock 出来的失败。
    const blockedDir = join(root, 'not-a-directory');
    writeFileSync(blockedDir, 'occupied');
    const logs: string[] = [];
    const audit = new RemoteAuditLog(
      createAuditSink(blockedDir),
      () => 1,
      (message) => logs.push(message),
    );

    await expect(audit.record({ event: 'bridge_listening' })).resolves.toBeUndefined();
    expect(logs.some((line) => line.includes('追加审计行失败'))).toBe(true);
    expect(readFileSync(blockedDir, 'utf8')).toBe('occupied');
  });
});

describe('remoteBridgeHost · 运行时实例登记', () => {
  it('显式 mode 启动后运行时与实例同步可见（不读环境变量）', async () => {
    const bridge = await startRemoteBridge(makeDeps(), { context: makeContext() }, 'loopback');
    expect(bridge).toBeDefined();
    expect(bridge?.listeningPort).toBeGreaterThan(0);
    expect(getActiveRemoteBridge()).toBe(bridge);
    expect(getRemoteBridgeRuntime()).toEqual({ mode: 'loopback', port: bridge?.listeningPort });
  });

  it('重复启动共用同一监听，不开第二个端口', async () => {
    const [first, second] = await Promise.all([
      startRemoteBridge(makeDeps(), { context: makeContext() }, 'loopback'),
      startRemoteBridge(makeDeps(), { context: makeContext() }, 'loopback'),
    ]);
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  it('停桥清登记且幂等（第二次不抛错）', async () => {
    await startRemoteBridge(makeDeps(), { context: makeContext() }, 'loopback');
    await stopActiveRemoteBridge();
    expect(getActiveRemoteBridge()).toBeUndefined();
    expect(getRemoteBridgeRuntime()).toBeUndefined();
    await expect(stopActiveRemoteBridge()).resolves.toBeUndefined();
  });
});

describe('remoteBridgeHost · 设置页 toggle 意图', () => {
  it('未运行 → start；运行中 → stop（方向由宿主真值裁决）', async () => {
    const calls: string[] = [];
    let running = false;
    registerRemoteBridgeLifecycle({
      isRunning: () => running,
      start: async () => {
        calls.push('start');
        running = true;
        return { ok: true };
      },
      stop: async () => {
        calls.push('stop');
        running = false;
        return { ok: true };
      },
    });
    await expect(toggleRemoteBridge()).resolves.toEqual({ ok: true });
    await expect(toggleRemoteBridge()).resolves.toEqual({ ok: true });
    expect(calls).toEqual(['start', 'stop']);
  });

  it('执行面如实回传失败，不吞成成功', async () => {
    registerRemoteBridgeLifecycle({
      isRunning: () => false,
      start: async () => ({ ok: false, message: 'start failed' }),
      stop: async () => ({ ok: true }),
    });
    await expect(toggleRemoteBridge()).resolves.toEqual({ ok: false, message: 'start failed' });
  });
});

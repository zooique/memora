/**
 * 远程设置页「开关持久化 + 内网端口」动作执行面单测
 *
 * 锁四件事：
 *   ① 开关动作把用户意图落盘（开 / 关），未运行但已开启时点击是「关掉意图」不重试；
 *   ② 端口非法不落盘、回可读错误；
 *   ③ 端口合法且桥在跑时「停 → 起」立即生效，失败原因不吞；
 *   ④ 状态快照的三态字段同源（enabled / configuredListenPort / listenError）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  l10n: { t: (message: string, ...args: (string | number)[]) => `${message}|${args.join(',')}` },
  env: { clipboard: { writeText: vi.fn(async () => undefined) } },
  window: { showInformationMessage: vi.fn(), showWarningMessage: vi.fn() },
}));

vi.mock('../remoteBridgeHost.js', () => ({
  applyDeviceAction: vi.fn(),
  getRemoteBridgeLastError: vi.fn(() => undefined),
  getRemoteBridgeRuntime: vi.fn(() => undefined),
  getRemoteLanHandle: vi.fn(() => undefined),
  regenerateLanPairingCode: vi.fn(),
  REMOTE_AUDIT_FILE_NAME: 'remote-audit.log',
  toggleRemoteBridge: vi.fn(async () => ({ ok: true })),
}));

import * as host from '../remoteBridgeHost.js';
import { applyRemoteSettingsAction, readRemoteSettingsStatus } from '../remoteSettingsOps.js';
import {
  readRemoteEnabled,
  readRemoteListenPort,
  REMOTE_ENABLED_KEY,
  REMOTE_LISTEN_PORT_KEY,
} from '../remoteHostPrefs.js';

describe('remoteSettingsOps 监听偏好', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(host.getRemoteBridgeRuntime).mockReturnValue(undefined);
    vi.mocked(host.getRemoteBridgeLastError).mockReturnValue(undefined);
    vi.mocked(host.toggleRemoteBridge).mockResolvedValue({ ok: true });
  });

  /** 最小 Memento 桩（与对外地址测试同款） */
  function makeMemento() {
    const values = new Map<string, unknown>();
    return {
      values,
      get<T>(key: string): T | undefined {
        return values.get(key) as T | undefined;
      },
      update(key: string, value: unknown): Thenable<void> {
        if (value === undefined) values.delete(key);
        else values.set(key, value);
        return Promise.resolve();
      },
    };
  }

  it('未运行未开启 → 点开关：先落意图为开，再启动', async () => {
    const memento = makeMemento();
    const result = await applyRemoteSettingsAction({ action: 'toggle' }, memento);
    expect(result).toEqual({ ok: true });
    expect(readRemoteEnabled(memento)).toBe(true);
    expect(host.toggleRemoteBridge).toHaveBeenCalledTimes(1);
  });

  it('运行中 → 点开关：落意图为关，再停止', async () => {
    vi.mocked(host.getRemoteBridgeRuntime).mockReturnValue({ mode: 'lan', port: 47831 });
    const memento = makeMemento();
    await applyRemoteSettingsAction({ action: 'toggle' }, memento);
    expect(readRemoteEnabled(memento)).toBe(false);
    expect(host.toggleRemoteBridge).toHaveBeenCalledTimes(1);
  });

  it('已开启但未运行（上次监听失败）→ 点开关只关意图，不反复重试', async () => {
    const memento = makeMemento();
    memento.values.set(REMOTE_ENABLED_KEY, true);
    const result = await applyRemoteSettingsAction({ action: 'toggle' }, memento);
    expect(result).toEqual({ ok: true });
    expect(readRemoteEnabled(memento)).toBe(false);
    expect(host.toggleRemoteBridge).not.toHaveBeenCalled();
  });

  it('端口非法：不落盘、错误可读', async () => {
    const memento = makeMemento();
    const result = await applyRemoteSettingsAction(
      { action: 'set_listen_port', port: '80' },
      memento,
    );
    expect(result.ok).toBe(false);
    expect(result.message).toContain('Invalid port');
    expect(memento.values.has(REMOTE_LISTEN_PORT_KEY)).toBe(false);
  });

  it('端口合法但桥未运行：保存即可，说明下次开启生效', async () => {
    const memento = makeMemento();
    const result = await applyRemoteSettingsAction(
      { action: 'set_listen_port', port: '50000' },
      memento,
    );
    expect(result.ok).toBe(true);
    expect(result.message).toContain('takes effect');
    expect(readRemoteListenPort(memento)).toBe(50000);
    expect(host.toggleRemoteBridge).not.toHaveBeenCalled();
  });

  it('端口合法且 LAN 运行中：停 → 起立即生效', async () => {
    vi.mocked(host.getRemoteBridgeRuntime).mockReturnValue({ mode: 'lan', port: 47831 });
    const memento = makeMemento();
    const result = await applyRemoteSettingsAction(
      { action: 'set_listen_port', port: '50000' },
      memento,
    );
    expect(result.ok).toBe(true);
    expect(result.message).toContain('50000');
    expect(readRemoteListenPort(memento)).toBe(50000);
    expect(host.toggleRemoteBridge).toHaveBeenCalledTimes(2);
  });

  it('状态：enabled / configuredListenPort / listenError 同源且只在「想开没开成」时给错误', async () => {
    const memento = makeMemento();
    memento.values.set(REMOTE_ENABLED_KEY, true);
    vi.mocked(host.getRemoteBridgeLastError).mockReturnValue('端口 47831 已被占用');
    const context = {
      globalState: memento,
      globalStorageUri: { fsPath: '/nonexistent-memora-audit-dir' },
    } as never;

    const errorState = await readRemoteSettingsStatus(context);
    expect(errorState.mode).toBe('off');
    expect(errorState.enabled).toBe(true);
    expect(errorState.configuredListenPort).toBe(47831);
    expect(errorState.listenError).toContain('已被占用');

    // 用户关掉意图后：旧错误不再展示（不是「想开没开成」了）
    memento.values.set(REMOTE_ENABLED_KEY, false);
    const offState = await readRemoteSettingsStatus(context);
    expect(offState.enabled).toBe(false);
    expect(offState.listenError).toBeUndefined();
  });
});

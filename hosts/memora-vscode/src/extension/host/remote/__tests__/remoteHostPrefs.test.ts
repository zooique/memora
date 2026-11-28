/**
 * 远程监听偏好（开关 + 端口）判据单测
 *
 * 锁三件事：
 *   ① 端口只认 1024–65535 整数（0 / 越界 / 小数 / 非数字一律拒绝）；
 *   ② 开关严格布尔：只有存进去的 `true` 才算开启，`"true"` / `1` 是未开启（fail-closed）；
 *   ③ 坏值不落盘：写入口拒绝时存储保持原值。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REMOTE_LISTEN_PORT,
  normalizeListenPort,
  readRemoteEnabled,
  readRemoteListenPort,
  REMOTE_ENABLED_KEY,
  REMOTE_LISTEN_PORT_KEY,
  writeRemoteEnabled,
  writeRemoteListenPort,
  type RemotePrefsMemento,
} from '../remoteHostPrefs.js';

/** 最小 Memento 桩（与对外地址 / 设备表同款窄接口） */
function makeMemento(): RemotePrefsMemento & { values: Map<string, unknown> } {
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

describe('normalizeListenPort', () => {
  it('收敛推荐端口与合法边界', () => {
    expect(normalizeListenPort(DEFAULT_REMOTE_LISTEN_PORT)).toBe(47831);
    expect(normalizeListenPort('47831')).toBe(47831);
    expect(normalizeListenPort(' 47831 ')).toBe(47831);
    expect(normalizeListenPort(1024)).toBe(1024);
    expect(normalizeListenPort(65535)).toBe(65535);
  });

  it('0 / 越界 / 小数 / 非数字一律拒绝', () => {
    // 0 = 系统随机端口，会让手机档案失效 ⇒ 用户面不允许
    expect(normalizeListenPort(0)).toBeUndefined();
    expect(normalizeListenPort('0')).toBeUndefined();
    expect(normalizeListenPort(80)).toBeUndefined();
    expect(normalizeListenPort(65536)).toBeUndefined();
    expect(normalizeListenPort(47831.5)).toBeUndefined();
    expect(normalizeListenPort('abc')).toBeUndefined();
    expect(normalizeListenPort('')).toBeUndefined();
    expect(normalizeListenPort('   ')).toBeUndefined();
    expect(normalizeListenPort(undefined)).toBeUndefined();
    expect(normalizeListenPort(true)).toBeUndefined();
  });
});

describe('开关持久化', () => {
  it('默认未开启；写入 true 后才算开启', async () => {
    const memento = makeMemento();
    expect(readRemoteEnabled(memento)).toBe(false);
    await writeRemoteEnabled(memento, true);
    expect(readRemoteEnabled(memento)).toBe(true);
    await writeRemoteEnabled(memento, false);
    expect(readRemoteEnabled(memento)).toBe(false);
  });

  it('严格布尔：字符串 "true" / 数字 1 都按未开启（fail-closed）', () => {
    const memento = makeMemento();
    memento.values.set(REMOTE_ENABLED_KEY, 'true');
    expect(readRemoteEnabled(memento)).toBe(false);
    memento.values.set(REMOTE_ENABLED_KEY, 1);
    expect(readRemoteEnabled(memento)).toBe(false);
  });
});

describe('端口持久化', () => {
  it('默认未配置（undefined，由调用方用推荐端口兜底）', () => {
    expect(readRemoteListenPort(makeMemento())).toBeUndefined();
  });

  it('合法值落盘为数字，读回一致', async () => {
    const memento = makeMemento();
    await expect(writeRemoteListenPort(memento, '50000')).resolves.toBe(50000);
    expect(memento.values.get(REMOTE_LISTEN_PORT_KEY)).toBe(50000);
    expect(readRemoteListenPort(memento)).toBe(50000);
  });

  it('非法值不落盘，原配置不被覆盖', async () => {
    const memento = makeMemento();
    await writeRemoteListenPort(memento, 47831);
    await expect(writeRemoteListenPort(memento, '80')).resolves.toBeUndefined();
    expect(readRemoteListenPort(memento)).toBe(47831);
  });

  it('旧坏值按未配置回落（读时再校验）', () => {
    const memento = makeMemento();
    memento.values.set(REMOTE_LISTEN_PORT_KEY, 'not-a-port');
    expect(readRemoteListenPort(memento)).toBeUndefined();
  });
});

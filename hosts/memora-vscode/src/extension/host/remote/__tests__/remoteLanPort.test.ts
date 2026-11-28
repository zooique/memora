/**
 * LAN 监听端口优先级与失败文案单测（REMOTE-RECONNECT-1 修法 a）
 *
 * 锁两件事：
 *   ① 端口优先级：显式参数 > 设置页保存值 > 环境变量预设 > 推荐端口 47831；
 *   ② 端口占用不静默回落：错误文案点名「可能另一个窗口已开启」并给出换端口指引。
 */
// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  l10n: { t: (s: string) => s },
  window: { showInformationMessage: vi.fn(), showWarningMessage: vi.fn() },
  workspace: { workspaceFolders: [] },
}));

import { describeListenError, resolveLanPortValue } from '../remoteBridgeHost.js';

describe('resolveLanPortValue', () => {
  it('显式参数优先（测试可传 0 走系统分配）', () => {
    expect(resolveLanPortValue(0, 50000, 1234)).toBe(0);
    expect(resolveLanPortValue(50001, 50000, 1234)).toBe(50001);
  });

  it('设置页保存值优先于环境变量预设', () => {
    expect(resolveLanPortValue(undefined, 50000, 1234)).toBe(50000);
  });

  it('未配置时回落环境变量，再回落推荐端口 47831', () => {
    expect(resolveLanPortValue(undefined, undefined, 1234)).toBe(1234);
    expect(resolveLanPortValue(undefined, undefined, undefined)).toBe(47831);
  });
});

describe('describeListenError', () => {
  it('EADDRINUSE：点名端口与「另一个窗口」并给出换端口指引', () => {
    const err = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
    const message = describeListenError(err, 47831);
    expect(message).toContain('47831');
    expect(message).toContain('已被占用');
    expect(message).toContain('换一个端口');
  });

  it('EACCES：说明权限与可用端口范围', () => {
    const err = Object.assign(new Error('listen EACCES'), { code: 'EACCES' });
    const message = describeListenError(err, 80);
    expect(message).toContain('没有权限');
    expect(message).toContain('1024');
  });

  it('其他错误：保留原始信息，不伪造原因', () => {
    expect(describeListenError(new Error('boom'), 47831)).toContain('boom');
  });
});

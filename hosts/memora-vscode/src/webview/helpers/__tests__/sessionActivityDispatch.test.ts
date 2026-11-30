/**
 * sessionActivity 派活集合签名与「变化才回调」判据（远程桥主动重推列表的触发真源）
 *
 * 钉住三件事：
 *   - 签名只取派活卡依赖字段（`assistantSid` + 派发 sid/标题 + `runningIds`）；
 *   - pending / 角标 / 非派发会话标题变化**不触发**回调（否则桥会被无关变化叫醒）；
 *   - 返回两个去重基准：整帧序列化（webview）与派活签名（远程桥）互不干扰。
 */
import { describe, expect, it, vi } from 'vitest';
import { dispatchSetSignature, pushPanelSessionActivity } from '../sessionActivity.js';

/** 派活会话样例（形状与快照同构） */
const DISPATCHED = [{ sid: 's2', title: '会话二', via: 'delegate' as const }];

/**
 * 跑一次活跃度推送并捕获「派活集合变化」回调
 *
 * @param overrides 用例想改的输入
 * @param lastDispatchSignature 上一次的派活签名（缺省 = 首推）
 */
function run(
  overrides: {
    agentSessionIds?: string[];
    isStreaming?: (id: string) => boolean;
    isWaiting?: (id: string) => boolean;
    titleFor?: (id: string) => string;
    dispatchedSessions?: typeof DISPATCHED;
  } = {},
  lastDispatchSignature?: string,
) {
  const onDispatchSetChanged = vi.fn();
  const result = pushPanelSessionActivity({
    currentSessionId: 's1',
    agentSessionIds: overrides.agentSessionIds ?? ['s1', 's2'],
    askSessionIds: [],
    isStreaming: overrides.isStreaming ?? (() => false),
    isWaiting: overrides.isWaiting ?? (() => false),
    titleFor: overrides.titleFor ?? ((id) => id),
    dispatchedSessions: overrides.dispatchedSessions ?? [],
    assistantSid: 'assist',
    lastSerialized: undefined,
    force: false,
    lastDispatchSignature,
    onDispatchSetChanged,
    post: () => {},
  });
  return { result, onDispatchSetChanged };
}

describe('sessionActivity 派活集合签名', () => {
  it('首推（无上一次签名）→ 回调一次；签名与整帧序列化各自返回', () => {
    const { result, onDispatchSetChanged } = run();
    expect(onDispatchSetChanged).toHaveBeenCalledTimes(1);
    expect(result.serialized).toContain('runningIds');
    expect(result.dispatchSignature).toContain('assistantSid');
  });

  it('只有 pending / 无关会话标题变化 → 签名不变、不回调', () => {
    const first = run();
    const second = run(
      {
        // 等用户状态与角标变化（s1 未派发）——都不属派活卡依赖字段
        isWaiting: () => true,
        titleFor: (id) => (id === 's2' ? '会话二·已改名' : id),
      },
      first.result.dispatchSignature,
    );
    expect(second.result.dispatchSignature).toBe(first.result.dispatchSignature);
    expect(second.onDispatchSetChanged).not.toHaveBeenCalled();
  });

  it('runningIds 变化 → 签名变化并回调', () => {
    const first = run();
    const second = run({ isStreaming: (id) => id === 's2' }, first.result.dispatchSignature);
    expect(second.result.dispatchSignature).not.toBe(first.result.dispatchSignature);
    expect(second.onDispatchSetChanged).toHaveBeenCalledTimes(1);
  });

  it('派发清单标题变化 → 签名变化并回调', () => {
    const first = run({ dispatchedSessions: DISPATCHED });
    const second = run(
      { dispatchedSessions: [{ sid: 's2', title: '会话二·已改名', via: 'delegate' }] },
      first.result.dispatchSignature,
    );
    expect(second.result.dispatchSignature).not.toBe(first.result.dispatchSignature);
    expect(second.onDispatchSetChanged).toHaveBeenCalledTimes(1);
  });

  it('签名不含 via（同一会话的派发方式变化不触发重推）', () => {
    const a = dispatchSetSignature({
      assistantSid: 'assist',
      dispatchedSessions: [{ sid: 's2', title: '会话二', via: 'delegate' }],
      runningIds: ['s2'],
    });
    const b = dispatchSetSignature({
      assistantSid: 'assist',
      dispatchedSessions: [{ sid: 's2', title: '会话二', via: 'create' }],
      runningIds: ['s2'],
    });
    expect(a).toBe(b);
  });
});

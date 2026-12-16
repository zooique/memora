/**
 * 流尾成功态判据测试（TERMINUS-SSOT-1 的 done.failed 补充）
 *
 * 盘面状态优先于进程内标志：内核已完成落盘时，不允许宿主仅凭「收到过 error」翻案；
 * 盘面缺失才使用 abort / paused / done.failed 组合出的 fallback。
 */
// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { Round } from '@zooique/memora';
import type { ExtensionToWebviewMessage } from '../../../shared/protocol.js';
import { finishFlowPresentation, isSettledFlowSuccessful } from '../roundSettlement.js';

/** 构造流尾呈现依赖的观测替身 */
function presentationHarness(
  overrides: {
    aborted?: boolean;
    paused?: boolean;
    succeeded?: boolean;
    failed?: boolean;
    roundStatus?: 'complete' | 'interrupted';
  } = {},
) {
  const posted: ExtensionToWebviewMessage[] = [];
  const onSuccess = vi.fn();
  const postTurnUpdate = vi.fn();
  finishFlowPresentation({
    roundId: 'r1',
    settledRound: overrides.roundStatus
      ? ({
          id: 'r1',
          status: overrides.roundStatus,
          userMessage: { id: 'u1', role: 'user', content: '任务', timestamp: 't' },
          createdAt: 't',
          processEvents: [],
          evidence: [],
        } satisfies Round)
      : undefined,
    flowFailed: overrides.failed ?? false,
    flowSucceeded: overrides.succeeded ?? true,
    aborted: overrides.aborted ?? false,
    paused: overrides.paused ?? false,
    changedFilesField: { changedFiles: ['src/a.ts'] },
    post: (m) => posted.push(m),
    postTurnUpdate,
    onSuccess,
  });
  return { posted, onSuccess, postTurnUpdate };
}

describe('isSettledFlowSuccessful', () => {
  it('盘面 complete ⇒ 成功（即使 fallback 为 false，盘面是收场真源）', () => {
    expect(isSettledFlowSuccessful({ status: 'complete' }, false)).toBe(true);
  });

  it('interrupted / pending / error ⇒ 不成功（不自写状态字面量比较）', () => {
    expect(isSettledFlowSuccessful({ status: 'interrupted' }, true)).toBe(false);
    expect(isSettledFlowSuccessful({ status: 'pending' }, true)).toBe(false);
    expect(isSettledFlowSuccessful({ status: 'error' }, true)).toBe(false);
  });

  it('盘面缺失 ⇒ 用流内兜底：只有 fallback=true 才算成功', () => {
    expect(isSettledFlowSuccessful(undefined, true)).toBe(true);
    expect(isSettledFlowSuccessful(null, false)).toBe(false);
  });
});

describe('finishFlowPresentation', () => {
  it('成功轮 ⇒ done + 轮投影 + 成功副作用，不额外立即发 done 解锁（交给摘要门）', () => {
    const h = presentationHarness({ roundStatus: 'complete' });
    expect(h.posted.map((m) => m.type)).toEqual(['done']);
    expect(h.posted[0]).toMatchObject({
      type: 'done',
      roundStatus: 'complete',
      changedFiles: ['src/a.ts'],
    });
    expect(h.postTurnUpdate).toHaveBeenCalledTimes(1);
    expect(h.onSuccess).toHaveBeenCalledWith('r1');
  });

  it('失败轮 ⇒ done 后立即 status:done，且绝不执行成功副作用', () => {
    const h = presentationHarness({
      roundStatus: 'interrupted',
      succeeded: false,
    });
    expect(h.posted.map((m) => m.type)).toEqual(['done', 'status']);
    expect(h.posted[1]).toMatchObject({ type: 'status', state: 'done' });
    expect(h.onSuccess).not.toHaveBeenCalled();
  });

  it('盘面缺失但 done.failed ⇒ done 携带 failed=true；成功态由调用方传入 false', () => {
    const h = presentationHarness({ failed: true, succeeded: false });
    expect(h.posted[0]).toMatchObject({ type: 'done', failed: true });
    expect(h.onSuccess).not.toHaveBeenCalled();
  });

  it('abort ⇒ interrupted + done，不走 done 成功分支；paused ⇒ 只发 paused', () => {
    const aborted = presentationHarness({ aborted: true, succeeded: false });
    expect(aborted.posted.map((m) => m.type)).toEqual(['interrupted', 'status']);
    expect(aborted.onSuccess).not.toHaveBeenCalled();

    const paused = presentationHarness({ paused: true, succeeded: false });
    expect(paused.posted.map((m) => m.type)).toEqual(['status']);
    expect(paused.posted[0]).toMatchObject({ type: 'status', state: 'paused' });
    expect(paused.onSuccess).not.toHaveBeenCalled();
  });
});

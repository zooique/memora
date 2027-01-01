/**
 * 轮中止触因判据单测（DSK-253 / ADR-139）
 *
 * 钉住跨层契约：宿主退出 signal 理由（createHostShutdownAbortReason）→ abortStopReasonOf
 * 必须判成 shutdown，不被超时/用户分支吞掉；执行流异常分类同源消费同一判据与文案。
 */
import { describe, expect, it } from 'vitest';
import {
  HOST_SHUTDOWN_ABORT_NAME,
  abortReasonText,
  abortStopReasonOf,
  createHostShutdownAbortReason,
  isHostShutdownAbortSignal,
} from '@/agent/abortReason.js';
import { classifyExecutionStreamError } from '@/agent/executionStream.js';

function abortedSignal(reason?: unknown): AbortSignal {
  const ac = new AbortController();
  if (reason === undefined) ac.abort();
  else ac.abort(reason);
  return ac.signal;
}

describe('abortReason · 中止触因唯一判据', () => {
  it('按 signal.reason 区分 timeout / shutdown / user，互不串档', () => {
    expect(abortStopReasonOf(abortedSignal(new DOMException('超时', 'TimeoutError')))).toBe(
      'timeout',
    );
    expect(abortStopReasonOf(abortedSignal(createHostShutdownAbortReason()))).toBe('shutdown');
    // 无 reason 的普通 abort（用户点停止）仍是 user
    expect(abortStopReasonOf(abortedSignal())).toBe('user');
    expect(abortStopReasonOf(abortedSignal(new DOMException('停止', 'AbortError')))).toBe('user');
  });

  it('宿主退出理由的 name 是跨层契约且按 name 识别（不依赖 instanceof）', () => {
    const reason = createHostShutdownAbortReason('应用退出');
    expect(reason.name).toBe(HOST_SHUTDOWN_ABORT_NAME);
    expect(reason.message).toBe('应用退出');
    expect(isHostShutdownAbortSignal(abortedSignal(reason))).toBe(true);
    // 仅 name 相同即可识别（不同 realm 构造的同名错误也成立）
    expect(isHostShutdownAbortSignal(abortedSignal({ name: HOST_SHUTDOWN_ABORT_NAME }))).toBe(true);
    // 未 aborted 的 signal 不算（即便 reason 属性被人为塞入）
    expect(isHostShutdownAbortSignal(undefined)).toBe(false);
    expect(isHostShutdownAbortSignal(new AbortController().signal)).toBe(false);
  });

  it('文案单点：默认英文兜底，宿主注入按档位覆盖', () => {
    expect(abortReasonText('shutdown')).toBe('Host is shutting down');
    expect(abortReasonText('timeout')).toBe('LLM request timed out (no response)');
    expect(abortReasonText('user')).toBe('User cancelled the conversation');
    expect(
      abortReasonText('shutdown', {
        abortedByUser: 'u',
        abortedByTimeout: 't',
        abortedByShutdown: '宿主退出中',
      }),
    ).toBe('宿主退出中');
    expect(abortReasonText('user', { abortedByUser: '用户取消' })).toBe('用户取消');
  });
});

describe('classifyExecutionStreamError · 宿主退出归因', () => {
  it('外部 signal 因宿主退出已 abort → aborted chunk 带 stopReason:shutdown（非 user）', () => {
    const signal = abortedSignal(createHostShutdownAbortReason());
    const classified = classifyExecutionStreamError(
      new DOMException('The operation was aborted', 'AbortError'),
      signal,
    );
    expect(classified.aborted).toBe(true);
    expect(classified.failed).toBe(false);
    expect(classified.kind).toBe('external-abort');
    expect(classified.chunk).toMatchObject({
      type: 'aborted',
      reason: 'Host is shutting down',
      stopReason: 'shutdown',
    });
  });

  it('超时 signal 仍判 timeout（回归）', () => {
    const signal = abortedSignal(new DOMException('超时', 'TimeoutError'));
    const classified = classifyExecutionStreamError(
      new DOMException('aborted', 'AbortError'),
      signal,
    );
    expect(classified.chunk).toMatchObject({ type: 'aborted', stopReason: 'timeout' });
  });

  it('真机 fetch 载体：抛出 signal.reason 本身（HostShutdownError）仍判外部中断 shutdown，不误判失败', () => {
    const reason = createHostShutdownAbortReason('宿主退出或发起者断开，中止在途轮（DSK-253）');
    const signal = abortedSignal(reason);
    const classified = classifyExecutionStreamError(reason, signal);
    expect(classified.aborted).toBe(true);
    expect(classified.failed).toBe(false);
    expect(classified.kind).toBe('external-abort');
    expect(classified.chunk).toMatchObject({ type: 'aborted', stopReason: 'shutdown' });
  });

  it('超时 reason 被原样抛出也按外部中断收口（stopReason:timeout）', () => {
    const reason = new DOMException('托盘常驻兜底超时', 'TimeoutError');
    const signal = abortedSignal(reason);
    const classified = classifyExecutionStreamError(reason, signal);
    expect(classified.aborted).toBe(true);
    expect(classified.failed).toBe(false);
    expect(classified.chunk).toMatchObject({ type: 'aborted', stopReason: 'timeout' });
  });

  it('signal 已中止但抛出无关错误（name 不匹配）仍按失败收口，不冒充中断', () => {
    const signal = abortedSignal(createHostShutdownAbortReason());
    const classified = classifyExecutionStreamError(new Error('无关故障'), signal);
    expect(classified.aborted).toBe(false);
    expect(classified.failed).toBe(true);
    expect(classified.kind).toBe('error');
  });
});

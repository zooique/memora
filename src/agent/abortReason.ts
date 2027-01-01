/**
 * 轮中止触因（AbortStopReason）唯一判据与文案单点（DSK-253 / ADR-139）
 *
 * 为什么单独成文件：内核有 5 个 aborted 产生点（loop 3 处、seed/orchestrator、executionStream），
 * 过去每处手写「超时 ? timeout : user」三元——接入宿主退出（shutdown）时任何一处漏改都会把
 * 「退出应用」谎报成「用户停止」。判据、信号理由构造、默认文案各自只保留一份。
 *
 * 跨层契约：宿主以 `createHostShutdownAbortReason()` 构造 AbortSignal.reason；
 * 内核按 `reason.name === HOST_SHUTDOWN_ABORT_NAME` 识别（与 TimeoutError 同构，不依赖跨 realm 的 instanceof）。
 */

import type { AbortStopReason, UIMessages } from '@/agent/types.js';
import { isTimeoutAbortSignal } from '@/utils/errors.js';

/** 宿主退出中止信号的 reason.name（跨层契约：宿主经工厂构造，不手写字面量） */
export const HOST_SHUTDOWN_ABORT_NAME = 'HostShutdownError';

/** 运行时可由 signal 判定的中止原因子集（interrupted 只由宿主崩溃打捞补写，connection 为预留语义） */
export type RuntimeAbortStopReason = Extract<AbortStopReason, 'user' | 'timeout' | 'shutdown'>;

/**
 * 构造宿主退出收场用的 AbortSignal.reason。
 * 宿主下线（正常退出 / 服务关闭）中止在途轮时使用，与用户主动停止、超时中断明确区分。
 */
export function createHostShutdownAbortReason(message = 'Host is shutting down'): DOMException {
  return new DOMException(message, HOST_SHUTDOWN_ABORT_NAME);
}

/** signal.reason 是否为宿主退出收场理由（不要求 DOMException 同 realm，按 name 判） */
export function isHostShutdownAbortSignal(signal: AbortSignal | undefined): boolean {
  if (signal?.aborted !== true) return false;
  const reason: unknown = signal.reason;
  return (
    typeof reason === 'object' &&
    reason !== null &&
    (reason as { name?: unknown }).name === HOST_SHUTDOWN_ABORT_NAME
  );
}

/**
 * 按 signal.reason 唯一判定运行时中止触因：
 * - 超时（TimeoutError）→ 'timeout'
 * - 宿主退出（HostShutdownError）→ 'shutdown'
 * - 其余外部中止（含用户停止 / 无 reason 的 abort）→ 'user'
 */
export function abortStopReasonOf(signal: AbortSignal | undefined): RuntimeAbortStopReason {
  if (isTimeoutAbortSignal(signal)) return 'timeout';
  if (isHostShutdownAbortSignal(signal)) return 'shutdown';
  return 'user';
}

/** 内核默认中止原因文案（宿主未注入 UIMessages 时逐字上屏的契约值） */
const DEFAULT_ABORT_REASON_TEXT: Record<RuntimeAbortStopReason, string> = {
  user: 'User cancelled the conversation',
  timeout: 'LLM request timed out (no response)',
  shutdown: 'Host is shutting down',
};

/** 中止原因文案单点：宿主注入文案优先，未注入回落内核英文默认 */
export function abortReasonText(
  stopReason: RuntimeAbortStopReason,
  messages?: Pick<UIMessages, 'abortedByUser' | 'abortedByTimeout' | 'abortedByShutdown'>,
): string {
  if (stopReason === 'timeout')
    return messages?.abortedByTimeout ?? DEFAULT_ABORT_REASON_TEXT.timeout;
  if (stopReason === 'shutdown')
    return messages?.abortedByShutdown ?? DEFAULT_ABORT_REASON_TEXT.shutdown;
  return messages?.abortedByUser ?? DEFAULT_ABORT_REASON_TEXT.user;
}

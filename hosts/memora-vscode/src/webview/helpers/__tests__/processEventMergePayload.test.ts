/**
 * 流尾 metrics 载荷构造测试
 *
 * 只锁本次从面板抽出的增量计算：累计差量不得为负、成功态必须原样来自盘面判据，
 * 工具失败计数继续复用 processFlowModel 的既有口径。
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  buildFlowMetricsPayload,
  type FlowMetricsBaseline,
  type FlowMetricsTotals,
} from '../processEventMerge.js';

const BEFORE: FlowMetricsBaseline = {
  in: 100,
  out: 50,
  unparsed: 2,
  emptyResp: 1,
  truncRecover: 3,
};

const NOW: FlowMetricsTotals = {
  llm: {
    totalInputTokens: 180,
    totalOutputTokens: 90,
    emptyResponseCount: 2,
    truncationRecoveryCount: 4,
  },
  tools: { unparsedToolIntentCount: 5 },
};

describe('buildFlowMetricsPayload', () => {
  it('累计差量 = now - before，success 原样透传', () => {
    const payload = buildFlowMetricsPayload({
      durationMs: 1234,
      before: BEFORE,
      now: NOW,
      events: [],
      success: false,
    });
    expect(payload).toMatchObject({
      durationMs: 1234,
      tokenIn: 80,
      tokenOut: 40,
      unparsedToolIntentCount: 3,
      emptyResponseCount: 1,
      truncationRecoveryCount: 1,
      toolFailureCount: 0,
      success: false,
    });
  });

  it('计数回退时钳到 0，不向盘面写负数', () => {
    const payload = buildFlowMetricsPayload({
      durationMs: 1,
      before: BEFORE,
      now: {
        llm: {
          totalInputTokens: 0,
          totalOutputTokens: 0,
          emptyResponseCount: 0,
          truncationRecoveryCount: 0,
        },
        tools: { unparsedToolIntentCount: 0 },
      },
      events: [],
      success: true,
    });
    expect(payload.tokenIn).toBe(0);
    expect(payload.tokenOut).toBe(0);
    expect(payload.unparsedToolIntentCount).toBe(0);
    expect(payload.emptyResponseCount).toBe(0);
    expect(payload.truncationRecoveryCount).toBe(0);
  });
});

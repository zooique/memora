/**
 * 流尾 metrics 载荷构造测试
 *
 * 只锁本次从面板抽出的增量计算：累计差量不得为负、成功态必须原样来自盘面判据，
 * 工具失败计数继续复用 processFlowModel 的既有口径。
 *
 * 2026-12-17 追加：`deliveryComplete`（证据面）与 `success`（流程面）是两条正交信号——
 * 撞顶 / 截断轮会是 success:true + deliveryComplete:false，两者不得压进一个布尔；
 * 多流续跑合并时取末段（终局只有最后一段能答）。
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  buildFlowMetricsPayload,
  mergeMetricsPayload,
  type FlowMetricsBaseline,
  type FlowMetricsTotals,
} from '../processEventMerge.js';
import type { ProcessMetricsPayload } from '@zooique/memora';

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
    // 未求值（盘面缺轮）不得伪造该信号
    expect(payload).not.toHaveProperty('deliveryComplete');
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

  it('撞顶 / 截断轮：success:true 与 deliveryComplete:false 并存（两信号不被压平）', () => {
    const payload = buildFlowMetricsPayload({
      durationMs: 10,
      before: BEFORE,
      now: NOW,
      events: [],
      success: true,
      deliveryComplete: false,
    });
    expect(payload.success).toBe(true);
    expect(payload.deliveryComplete).toBe(false);
  });
});

describe('mergeMetricsPayload · deliveryComplete 取末段', () => {
  const base: ProcessMetricsPayload = {
    durationMs: 1,
    tokenIn: 0,
    tokenOut: 0,
    toolFailureCount: 0,
    success: true,
  };

  it('前段有、末段缺 → 保留前段（缺省不是 false，不能当成「没给完」）', () => {
    const merged = mergeMetricsPayload({ ...base, deliveryComplete: true }, { ...base });
    expect(merged.deliveryComplete).toBe(true);
  });

  it('末段有值 → 以末段为准（续跑后的终局只有最后一段能答）', () => {
    const merged = mergeMetricsPayload(
      { ...base, deliveryComplete: true },
      { ...base, deliveryComplete: false },
    );
    expect(merged.deliveryComplete).toBe(false);
  });

  it('两段都缺 → 保持缺省（不伪造旧数据没有的信号）', () => {
    const merged = mergeMetricsPayload({ ...base }, { ...base });
    expect(merged).not.toHaveProperty('deliveryComplete');
  });
});

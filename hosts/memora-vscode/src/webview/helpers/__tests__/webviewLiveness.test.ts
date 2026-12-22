/**
 * 下行存活判据单测（WEBVIEW-RENDER-STALL-1）
 *
 * 钉这些事：无在途探针时每周期发一条；连续未应答到上限才判失联；冷却期内只清计数不重载；
 * 回音清账；投递失败是硬证据（不等两轮）；`reset()` 不吃旧账但**不动冷却**（防抖环）。
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  createWebviewLiveness,
  LIVENESS_MAX_MISSES,
  LIVENESS_PING_INTERVAL_MS,
  LIVENESS_REPAIR_COOLDOWN_MS,
} from '../webviewLiveness.js';

const T0 = 1_000_000;
const STEP = LIVENESS_PING_INTERVAL_MS;

describe('webviewLiveness', () => {
  it('空表第一拍就发探针，序号从 1 开始且进在途态', () => {
    const lv = createWebviewLiveness();
    expect(lv.tick(T0)).toBe('ping');
    expect(lv.pendingSeq()).toBe(1);
    expect(lv.tick(T0 + STEP)).toBe('ping'); // 第一拍缺席 = 1 次，未到上限
    expect(lv.pendingSeq()).toBe(2);
  });

  it(`连续 ${LIVENESS_MAX_MISSES} 次无回音 → 判失联（repair）并清空在途`, () => {
    const lv = createWebviewLiveness();
    lv.tick(T0); // 发第 1 条
    lv.tick(T0 + STEP); // 第 1 次缺席 → 再发
    expect(lv.tick(T0 + 2 * STEP)).toBe('repair'); // 第 2 次缺席 → 重载
    expect(lv.pendingSeq()).toBe(0);
  });

  it('回音清账：慢到的 pong 也算活着，不因序号错位判死', () => {
    const lv = createWebviewLiveness();
    lv.tick(T0);
    lv.onPong(); // 任意 pong（含旧 seq）
    expect(lv.pendingSeq()).toBe(0);
    // 清账后下一拍只是「发探针」，不是「缺席 +1」
    expect(lv.tick(T0 + STEP)).toBe('ping');
    expect(lv.tick(T0 + 2 * STEP)).toBe('ping');
  });

  it('冷却期内不再重载（只清计数），冷却过后才允许第二次', () => {
    const lv = createWebviewLiveness();
    lv.tick(T0);
    lv.tick(T0 + STEP);
    expect(lv.tick(T0 + 2 * STEP)).toBe('repair');
    // 冷却期内再走满两拍：不重载
    const t1 = T0 + 3 * STEP;
    lv.tick(t1);
    lv.tick(t1 + STEP);
    expect(lv.tick(t1 + 2 * STEP)).toBe('none');
    // 冷却过后：允许重载
    const t2 = T0 + LIVENESS_REPAIR_COOLDOWN_MS + STEP;
    lv.tick(t2);
    lv.tick(t2 + STEP);
    expect(lv.tick(t2 + 2 * STEP)).toBe('repair');
  });

  it('投递失败是硬证据：一次即重载（不等两轮），且同样受冷却约束', () => {
    const lv = createWebviewLiveness();
    expect(lv.onDeliveryFailure(T0)).toBe(true);
    expect(lv.onDeliveryFailure(T0 + 1000)).toBe(false); // 冷却内不再重载
  });

  it('reset 清在途与缺席计数，但不动冷却（重建后的抖动不得连着重载）', () => {
    const lv = createWebviewLiveness(5 * STEP);
    lv.tick(T0);
    lv.tick(T0 + STEP);
    expect(lv.tick(T0 + 2 * STEP)).toBe('repair'); // 首次重载，冷却 5 个周期
    lv.reset();
    expect(lv.pendingSeq()).toBe(0);
    // 冷却未过（还差 2 个周期）：再走满两拍仍不重载
    const t = T0 + 2 * STEP + 10;
    lv.tick(t);
    lv.tick(t + STEP);
    expect(lv.tick(t + 2 * STEP)).toBe('none');
  });
});

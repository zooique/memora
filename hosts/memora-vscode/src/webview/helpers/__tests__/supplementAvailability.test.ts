/**
 * 显式补充档可用性判据（A3/A5/A7，方案 §六 / F5）
 *
 * 钉住三条拍板：最近轮未收场才显；ask / pause 等待态不显；confirm 不排除。
 * 判据若退化成 `streaming` 或 `isTargetTakenOver`，本用例会红（等待态 / 托管轮误藏）。
 */
// @vitest-environment node
import { describe, it, expect } from 'vitest';
import type { TurnState } from '../../../shared/protocol.js';
import { buildRoundView } from '../../__tests__/fixtures/realRound-1789565571934.js';
import { canSupplementNow } from '../supplementAvailability.js';

const running: TurnState = { phase: 'running' };
const ask: TurnState = { phase: 'waiting', reason: 'ask', questions: [] };
const pause: TurnState = { phase: 'waiting', reason: 'pause' };
const round = (status: 'pending' | 'complete' | 'interrupted') => ({
  ...buildRoundView(),
  status,
});

describe('canSupplementNow · 补充按钮可用性（A3/A5/A7）', () => {
  it('最近轮未收场（pending）→ 可用', () => {
    expect(canSupplementNow([round('pending')], running)).toBe(true);
  });

  it('最近轮已收场（complete / interrupted）→ 不可用（该走默认档开新轮）', () => {
    expect(canSupplementNow([round('complete')], running)).toBe(false);
    expect(canSupplementNow([round('interrupted')], running)).toBe(false);
  });

  it('无轮 → 不可用（没有「本轮」可补）', () => {
    expect(canSupplementNow([], running)).toBe(false);
  });

  it('A5：ask 挂起态不可用（answerQuestion 按序一对一，不撞作答序）', () => {
    expect(canSupplementNow([round('pending')], ask)).toBe(false);
  });

  it('A5：暂停挂起态不显（沿用既有 resume 输入，不动清单）', () => {
    expect(canSupplementNow([round('pending')], pause)).toBe(false);
  });

  it('A7：confirm 相位不在排除项内（interject 等审批后消费）', () => {
    // confirm-pending 在 turn_update 上仍是 running 相位；判据只排 ask / pause
    expect(canSupplementNow([round('pending')], running)).toBe(true);
  });
});

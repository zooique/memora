/**
 * 收场后自动发新轮判据（queueDrainGate）的契约测试。
 *
 * 变异验证：若去掉 `aborted` / `pausedOnPurpose` 任一否决（把「runFlow 退出」误当收场），
 * 或去掉 `hasQueued` / 盘面 settled 判据，本文件对应用例会红。
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { shouldDrainQueue, type QueueDrainInput } from '../queueDrainGate.js';

const base: QueueDrainInput = {
  status: 'complete',
  aborted: false,
  pausedOnPurpose: false,
  hasQueued: true,
};

describe('shouldDrainQueue', () => {
  it('正常收场 + 队列非空 ⇒ 触发（含已收场的 error 失败轮，队列继续跑）', () => {
    expect(shouldDrainQueue(base)).toBe(true);
    expect(shouldDrainQueue({ ...base, status: 'interrupted' })).toBe(true);
    expect(shouldDrainQueue({ ...base, status: 'error' })).toBe(true);
  });

  it('软暂停不算收场（即便盘面 status 已 settled）⇒ 不触发', () => {
    expect(shouldDrainQueue({ ...base, pausedOnPurpose: true })).toBe(false);
  });

  it('abort（停止 / 切轮）不算正常收场 ⇒ 不触发', () => {
    expect(shouldDrainQueue({ ...base, aborted: true })).toBe(false);
  });

  it('队列空 ⇒ 不触发', () => {
    expect(shouldDrainQueue({ ...base, hasQueued: false })).toBe(false);
  });

  it('盘面状态缺失（读盘异常）⇒ 不触发，fail-closed', () => {
    expect(shouldDrainQueue({ ...base, status: undefined })).toBe(false);
  });

  it('盘面未收场（pending）⇒ 不触发', () => {
    expect(shouldDrainQueue({ ...base, status: 'pending' })).toBe(false);
  });
});

// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createSendReceiptWatchdog } from '../helpers/sendReceiptWatchdog.js';
import { dispatch, mountChatView } from './helpers/chatViewTestEnv.js';

/**
 * `HOST-WEBVIEW-STALE-SEND-1`：宿主重启后 webview 通道死掉，消息静默进黑洞
 *
 * 真机现场（2026-12-22 15:44）：扩展宿主自己重启，助手模式面板保留旧对话；
 * 用户发送 → 输入框清空、无气泡、不落盘、零报错，`Developer: Reload Webviews` 才恢复。
 * 宿主侧无从察觉（它没收到消息），只有 webview 能发现「发出去却一条下行帧都没回来」。
 *
 * 判据（台账原文）：重启宿主后不重载 webview 直接发一句话，要么正常送达、
 * 要么 3 秒内明确提示。本文件守后半句。
 */
describe('发送回执看门狗（纯模块）', () => {
  /** 手搓定时器：只跑「到点」那一刻，用来断言「arming / 撤销」的精确语义 */
  function harness(timeoutMs = 3000) {
    const fired: number[] = [];
    const timers = new Map<number, () => void>();
    let nextId = 1;
    const onSilent = vi.fn(() => fired.push(1));
    const watchdog = createSendReceiptWatchdog({
      timeoutMs,
      onSilent,
      setTimer: (fn) => {
        const id = nextId++;
        timers.set(id, fn);
        return id;
      },
      clearTimer: (handle) => {
        timers.delete(handle as number);
      },
    });
    const runAll = () => {
      for (const [id, fn] of [...timers]) {
        timers.delete(id);
        fn();
      }
    };
    return { watchdog, timers, runAll, onSilent, fired };
  }

  it('arm 后到期无任何下行帧 → 报一次沉默', () => {
    const h = harness();
    h.watchdog.arm();
    expect(h.watchdog.pending).toBe(true);
    h.runAll();
    expect(h.onSilent).toHaveBeenCalledTimes(1);
    expect(h.watchdog.pending).toBe(false);
  });

  it('到期前收到任意宿主消息 → 撤销，不再报', () => {
    const h = harness();
    h.watchdog.arm();
    h.watchdog.noteHostMessage();
    expect(h.watchdog.pending).toBe(false);
    h.runAll();
    expect(h.onSilent).not.toHaveBeenCalled();
  });

  it('连发两次 = 重启计时，不叠加（否则第一条会提前误报）', () => {
    const h = harness();
    h.watchdog.arm();
    h.watchdog.arm();
    expect(h.timers.size).toBe(1);
    h.runAll();
    expect(h.onSilent).toHaveBeenCalledTimes(1);
  });

  it('disarm 后不触发（面板销毁不留后台动作）', () => {
    const h = harness();
    h.watchdog.arm();
    h.watchdog.disarm();
    expect(h.timers.size).toBe(0);
    h.runAll();
    expect(h.onSilent).not.toHaveBeenCalled();
  });
});

describe('发送回执看门狗（chatView 接线）', () => {
  beforeEach(() => {
    mountChatView();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('发出后 3 秒零下行帧 → 活动条红条提示「可能没送达」', () => {
    vi.useFakeTimers();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '这条发不出去';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    (document.getElementById('send') as HTMLElement).click();
    // 计时刚起：还没到点，不许提前报
    const bar = document.getElementById('activityBar') as HTMLElement;
    expect(bar.dataset.level ?? '').not.toBe('error');
    vi.advanceTimersByTime(3000);
    expect(bar.dataset.level).toBe('error');
    expect(bar.textContent ?? '').toContain('Message may not have reached the extension host');
  });

  it('期间收到任意宿主下行帧 → 不报（判通道而非判内容）', () => {
    vi.useFakeTimers();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '这条应该正常';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    (document.getElementById('send') as HTMLElement).click();
    // 宿主收到并回了第一帧（此处用容器状态帧，内容无关紧要——存在即通道活）
    dispatch({ type: 'container', hidden: false });
    vi.advanceTimersByTime(3000);
    const bar = document.getElementById('activityBar') as HTMLElement;
    expect(bar.dataset.level ?? '').not.toBe('error');
  });
});

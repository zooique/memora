/**
 * 面板自检编排的兜底等待（`WEBVIEW-RENDER-STALL-1` 取证面的补口）
 *
 * 为什么需要这一条：真机取证一直卡在「真死循环」与「还没跑到」在日志上同形——只有
 * `panel_selfcheck_run` 一行，没有 report 也无从判断是页面死了还是没跑完。本测试锁的是
 * **没收到 report 这件事本身落盘**（`panel_selfcheck_timeout`），以及三条不该误报的路径：
 *   ① report 到了 ⇒ 撤等待、不写 timeout；
 *   ② 面板销毁 ⇒ 撤等待（视图没了不该留下假的卡死证据）；
 *   ③ 视图未解析 ⇒ 什么都没发，也不该留任何等待。
 */
// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/** 审计落盘口替身（本测试只关心事件名与载荷，不关心文件） */
const auditPanelMock = vi.hoisted(() => vi.fn());

vi.mock('../../extension/host/panelAudit.js', () => ({ auditPanel: auditPanelMock }));

import {
  createPanelSelfCheckOps,
  SELFCHECK_REPORT_GRACE_MS,
  type PanelPrimaryPoster,
} from '../helpers/panelSelfCheckOps.js';

/** 取某个事件名的全部载荷 */
function eventsOf(name: string): unknown[] {
  return auditPanelMock.mock.calls.filter((call) => call[0] === name).map((call) => call[1]);
}

/** 主视图投递口替身（记录投出去的自检指令；签名按真实入参标注，不用 `as never` 掩盖漂移） */
function makePoster(): PanelPrimaryPoster & { postPrimary: ReturnType<typeof vi.fn> } {
  return { postPrimary: vi.fn() } as unknown as PanelPrimaryPoster & {
    postPrimary: ReturnType<typeof vi.fn>;
  };
}

/** 视图桩（只要 webview 这一格） */
function makeView(): { webview: { postMessage: () => void } } {
  return { webview: { postMessage: () => undefined } };
}

/** 一条合法的自检回报（字段按协议 `phase: 'report'` 全集给足，避免用 `as never` 掩盖漂移） */
function reportOf(seq: number): {
  type: 'webview_selfcheck';
  phase: 'report';
  seq: number;
  blockMs: number;
  blockedMs: number;
  timeOrigin: number;
  uptimeMs: number;
  pingCount: number;
  lastPingSeq: number;
  noticeCount: number;
  lastNotice: string | null;
  epoch: number;
} {
  return {
    type: 'webview_selfcheck',
    phase: 'report',
    seq,
    blockMs: 0,
    blockedMs: 0,
    timeOrigin: 1,
    uptimeMs: 2,
    pingCount: 0,
    lastPingSeq: 0,
    noticeCount: 0,
    lastNotice: null,
    epoch: 3,
  };
}

describe('panelSelfCheckOps —— 装配戳与握手留痕（`STALE-DOC-AFTER-HOST-RESTART-1`）', () => {
  beforeEach(() => {
    auditPanelMock.mockClear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stamp 返回的戳与落盘载荷是同一个值（日志里的戳就是烙进 html 的那个）', () => {
    vi.setSystemTime(1_700_000_000_123);
    const ops = createPanelSelfCheckOps(() => undefined, makePoster());

    const stamp = ops.stamp();

    expect(stamp).toBe(1_700_000_000_123);
    const assemblies = eventsOf('webview_assembly') as { stamp: number }[];
    expect(assemblies).toHaveLength(1);
    expect(assemblies[0]?.stamp).toBe(stamp);
  });

  it('noteReady 只落一行握手（不附带任何文档身份：页面自述不了它拿的是哪份）', () => {
    const ops = createPanelSelfCheckOps(() => undefined, makePoster());

    ops.noteReady();

    const readies = eventsOf('webview_ready') as { at: number }[];
    expect(readies).toHaveLength(1);
    expect(Object.keys(readies[0] ?? {})).toEqual(['at']);
    expect(typeof readies[0]?.at).toBe('number');
  });

  it('未解析视图也照记：装配/握手是「发生过的事实」，与能不能投递无关', () => {
    const ops = createPanelSelfCheckOps(() => undefined, makePoster());

    ops.stamp();
    ops.noteReady();

    expect(eventsOf('webview_assembly')).toHaveLength(1);
    expect(eventsOf('webview_ready')).toHaveLength(1);
  });
});

describe('panelSelfCheckOps —— 没收到 report 也要落盘', () => {
  beforeEach(() => {
    auditPanelMock.mockClear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('发指令后页面不回 ⇒ 越过「阻塞时长 + 宽限」记一条 timeout（seq 与 blockMs 原样带上）', () => {
    const view = makeView();
    const ops = createPanelSelfCheckOps(() => view as never, makePoster());

    expect(ops.run(45_000)).toBe(true);
    expect(eventsOf('panel_selfcheck_run')).toHaveLength(1);
    expect(eventsOf('panel_selfcheck_timeout')).toHaveLength(0);

    vi.advanceTimersByTime(45_000 + SELFCHECK_REPORT_GRACE_MS);

    const timeouts = eventsOf('panel_selfcheck_timeout');
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toEqual({
      seq: 1,
      blockMs: 45_000,
      waitedMs: 45_000 + SELFCHECK_REPORT_GRACE_MS,
    });
  });

  it('timeout 记的是**实际**等了多久，不是回填阈值（时钟被推后 5s ⇒ 50.5s 而不是 45.5s）', () => {
    const base = 1_798_000_000_000;
    vi.setSystemTime(base);
    const view = makeView();
    const ops = createPanelSelfCheckOps(() => view as never, makePoster());

    expect(ops.run(45_000)).toBe(true);
    expect(eventsOf('panel_selfcheck_run')[0]).toMatchObject({ seq: 1, sentAt: base });

    // 模拟定时器晚了 / 系统时钟被推后：回调跑起来时已经距发送过了 5 秒
    vi.setSystemTime(base + 5_000);
    vi.advanceTimersByTime(45_000 + SELFCHECK_REPORT_GRACE_MS);

    expect(eventsOf('panel_selfcheck_timeout')[0]).toEqual({
      seq: 1,
      blockMs: 45_000,
      waitedMs: 50_000 + SELFCHECK_REPORT_GRACE_MS,
    });
  });

  it('report 准时到达 ⇒ 撤等待，不写 timeout', () => {
    const view = makeView();
    const ops = createPanelSelfCheckOps(() => view as never, makePoster());

    ops.run(0);
    ops.onReport(reportOf(1));

    vi.advanceTimersByTime(SELFCHECK_REPORT_GRACE_MS * 2);

    expect(eventsOf('panel_selfcheck_report')).toHaveLength(1);
    expect(eventsOf('panel_selfcheck_timeout')).toHaveLength(0);
  });

  it('两次指令各算各的：第一次没回、第二次回了 —— 只有第一次留 timeout', () => {
    const view = makeView();
    const ops = createPanelSelfCheckOps(() => view as never, makePoster());

    ops.run(0);
    ops.run(0);
    ops.onReport(reportOf(2));

    vi.advanceTimersByTime(SELFCHECK_REPORT_GRACE_MS * 2);

    const timeouts = eventsOf('panel_selfcheck_timeout') as { seq: number }[];
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]?.seq).toBe(1);
  });

  it('等待期间视图已销毁（折叠 / 关闭）⇒ 不写 timeout（页面是被关掉，不是卡死）', () => {
    const view = makeView();
    let alive: typeof view | undefined = view;
    const ops = createPanelSelfCheckOps(() => alive as never, makePoster());

    ops.run(10_000);
    alive = undefined; // 等价于面板 `onDidDispose` 把 `_view` 置空

    vi.advanceTimersByTime(10_000 + SELFCHECK_REPORT_GRACE_MS * 2);
    expect(eventsOf('panel_selfcheck_timeout')).toHaveLength(0);
  });

  it('视图未解析 ⇒ 什么都没发，也不留等待', () => {
    const poster = makePoster();
    const ops = createPanelSelfCheckOps(() => undefined, poster);

    expect(ops.run(5_000)).toBe(false);

    vi.advanceTimersByTime(5_000 + SELFCHECK_REPORT_GRACE_MS * 2);
    expect(poster.postPrimary).not.toHaveBeenCalled();
    expect(eventsOf('panel_selfcheck_run')).toHaveLength(0);
    expect(eventsOf('panel_selfcheck_timeout')).toHaveLength(0);
  });
});

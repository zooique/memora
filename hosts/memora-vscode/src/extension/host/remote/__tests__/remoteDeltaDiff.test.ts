/**
 * 富增量差分单测（§6.4.1 / §6.7）—— 直接对拍游标与快照，验「不重不漏」
 *
 * 判据：订阅初始化游标（防历史当增量）、正文前缀只发后缀、事件按 seq 去重、
 * 重复快照零增量（幂等）、轮切换整轮重置。每条都用独立手写期望，
 * 字段漂移或判据反转必须红。
 */
import { describe, expect, it } from 'vitest';
import type { ProcessEvent } from '@zooique/memora';
import type { RoundView, TurnState } from '../../../../shared/protocol.js';
import type { SnapshotPayload } from '../remoteBridgeProtocol.js';
import { diffRichDelta, initRichCursor } from '../remoteDeltaDiff.js';

const RUNNING: TurnState = { phase: 'running', roundId: 'r1' };

function toolEvent(seq: number, name: string): ProcessEvent {
  return {
    type: 'tool_start',
    seq,
    ts: '2026-11-27T00:00:00.000Z',
    payload: { toolCallId: `call-${seq}`, name },
  };
}

function liveRound(overrides: Partial<RoundView> = {}): RoundView {
  return {
    id: 'r1',
    live: true,
    userMessage: { role: 'user', content: '问', timestamp: '2026-11-27T00:00:00.000Z' },
    ...overrides,
  } as RoundView;
}

function snapshot(rounds: readonly RoundView[]): SnapshotPayload {
  return { state: RUNNING, rounds, pendingQueue: [] };
}

describe('remoteDeltaDiff — 宿主侧排队队列（§6.8 queue_view）', () => {
  const QUEUE_A = [{ id: 1, text: '第一条排队' }];
  const QUEUE_AB = [
    { id: 1, text: '第一条排队' },
    { id: 2, text: '第二条排队' },
  ];
  const SETTLED = [{ id: 'r1', status: 'complete' } as unknown as RoundView];

  it('无 live 轮时队列变化仍产 spec：早退分支不得吞掉收场后的排队/清空', () => {
    // 这是本读面最容易静默失效的一刻：轮已收场（无 live 轮 ⇒ 富增量早退），
    // 而队列恰在此刻被 drain / 被清空。若队列判据写在早退之后，手机永远看不到变化。
    const withQueue: SnapshotPayload = { ...snapshot(SETTLED), queuedInputs: QUEUE_A };
    const cursor = { roundId: undefined, text: '', eventSeq: 0, queue: '', draft: '' };
    const { specs, next, resync } = diffRichDelta(withQueue, cursor);
    expect(specs).toEqual([{ kind: 'queue', items: QUEUE_A }]);
    expect(resync).toBe(false);
    // 游标必须前进，否则下一拍会把同一份队列重发（「重」的伤）
    expect(next.queue).not.toBe('');
    expect(diffRichDelta(withQueue, next).specs).toEqual([]);
  });

  it('签名变化才发；队列内容变（同 id 改文本）也算变化', () => {
    const base: SnapshotPayload = { ...snapshot(SETTLED), queuedInputs: QUEUE_A };
    const grown: SnapshotPayload = { ...snapshot(SETTLED), queuedInputs: QUEUE_AB };
    const edited: SnapshotPayload = {
      ...snapshot(SETTLED),
      queuedInputs: [{ id: 1, text: '改过的一条' }],
    };
    const fromA = initRichCursor(base);
    expect(diffRichDelta(grown, fromA).specs).toEqual([{ kind: 'queue', items: QUEUE_AB }]);
    expect(diffRichDelta(edited, fromA).specs).toEqual([
      { kind: 'queue', items: [{ id: 1, text: '改过的一条' }] },
    ]);
    // 同签名 ⇒ 零增量（重复快照不重发）
    expect(diffRichDelta(base, fromA).specs).toEqual([]);
  });

  it('队列被清空（有 → 空数组）要发空 spec；缺省键（未注入队列）不发', () => {
    const cursor = { roundId: undefined, text: '', eventSeq: 0, queue: '1:第一条排队', draft: '' };
    const emptied: SnapshotPayload = { ...snapshot(SETTLED), queuedInputs: [] };
    // 空数组是「有队列特性但队列空」= 手机必须清空显示，所以照发
    expect(diffRichDelta(emptied, cursor).specs).toEqual([{ kind: 'queue', items: [] }]);
    // 缺省键是「没有队列特性」= 不发（旧宿主/非会话上下文不得凭空清空手机队列）
    expect(diffRichDelta(snapshot(SETTLED), cursor).specs).toEqual([]);
  });
});

describe('remoteDeltaDiff — 富增量不重不漏', () => {
  it('订阅初始化游标 = 当前快照；紧接同一快照零增量', () => {
    const snap = snapshot([
      liveRound({
        assistantMessage: {
          id: 'm1',
          role: 'assistant',
          content: '历史正文',
          timestamp: '2026-11-27T00:00:00.000Z',
        },
        processEvents: [toolEvent(1, 'read_file'), toolEvent(3, 'write_file')],
      }),
    ]);
    const cursor = initRichCursor(snap);
    expect(cursor).toEqual({ roundId: 'r1', text: '历史正文', eventSeq: 3, queue: '', draft: '' });

    const { specs, next } = diffRichDelta(snap, cursor);
    // 独立手写期望：订阅即重发历史（正文或事件）必须红
    expect(specs).toEqual([]);
    expect(next).toEqual(cursor);
  });

  it('正文单调追加只发后缀；事件按 seq 过滤，重复触发零增量', () => {
    const cursor = initRichCursor(
      snapshot([
        liveRound({
          assistantMessage: {
            id: 'm1',
            role: 'assistant',
            content: '你好',
            timestamp: '2026-11-27T00:00:00.000Z',
          },
          processEvents: [toolEvent(2, 'read_file')],
        }),
      ]),
    );
    const grown = snapshot([
      liveRound({
        assistantMessage: {
          id: 'm1',
          role: 'assistant',
          content: '你好世界',
          timestamp: '2026-11-27T00:00:00.000Z',
        },
        processEvents: [toolEvent(2, 'read_file'), toolEvent(5, 'write_file')],
      }),
    ]);
    const first = diffRichDelta(grown, cursor);
    expect(first.specs).toEqual([
      { kind: 'append_text', roundId: 'r1', text: '世界' },
      { kind: 'process_event', roundId: 'r1', event: toolEvent(5, 'write_file') },
    ]);
    expect(first.next).toEqual({
      roundId: 'r1',
      text: '你好世界',
      eventSeq: 5,
      queue: '',
      draft: '',
    });

    // 同一快照再差分：必须零增量（幂等），否则重复推送
    expect(diffRichDelta(grown, first.next).specs).toEqual([]);
  });

  it('轮切换整轮重置：新轮正文与事件全量发出，不串上一轮游标', () => {
    const cursor = initRichCursor(
      snapshot([
        liveRound({
          assistantMessage: {
            id: 'm1',
            role: 'assistant',
            content: '旧轮正文',
            timestamp: '2026-11-27T00:00:00.000Z',
          },
          processEvents: [toolEvent(9, 'old')],
        }),
      ]),
    );
    const nextRound = snapshot([
      liveRound({
        id: 'r2',
        assistantMessage: {
          id: 'm2',
          role: 'assistant',
          content: '新轮',
          timestamp: '2026-11-27T00:00:00.000Z',
        },
        processEvents: [toolEvent(1, 'new')],
      }),
    ]);
    // 轮锚确立那一刻同时带出本轮用户气泡（上屏时机判据）——先于正文/事件
    expect(diffRichDelta(nextRound, cursor).specs).toEqual([
      {
        kind: 'user_message',
        roundId: 'r2',
        userMessage: { role: 'user', content: '问', timestamp: '2026-11-27T00:00:00.000Z' },
      },
      { kind: 'append_text', roundId: 'r2', text: '新轮' },
      { kind: 'process_event', roundId: 'r2', event: toolEvent(1, 'new') },
    ]);
  });

  it('首轮从无锚到有锚：用户气泡随新轮带出；订阅快照已有的轮不重推', () => {
    // 开流首拍无 roundId（buildLiveTurnFromBuffer 护栏）⇒ 游标无轮身份
    const noAnchor = { roundId: undefined, text: '', eventSeq: 0, queue: '', draft: '' };
    const firstRound = snapshot([
      liveRound({
        userMessage: {
          id: 'msg-first',
          role: 'user',
          content: '首条',
          timestamp: '2026-11-28T10:00:00.000Z',
        },
        createdAt: '2026-11-28T10:00:00.000Z',
      }),
    ]);
    const first = diffRichDelta(firstRound, noAnchor);
    expect(first.specs).toEqual([
      {
        kind: 'user_message',
        roundId: 'r1',
        userMessage: {
          id: 'msg-first',
          role: 'user',
          content: '首条',
          timestamp: '2026-11-28T10:00:00.000Z',
        },
        createdAt: '2026-11-28T10:00:00.000Z',
      },
    ]);

    // 订阅那一刻快照已含气泡 ⇒ 游标已指向该轮，下一拍零增量（不把历史当用户新输入）
    const subscribed = initRichCursor(firstRound);
    expect(diffRichDelta(firstRound, subscribed).specs).toEqual([]);
  });

  it('正文异常回退（非前缀）不发正文帧；无 live 轮静默零增量', () => {
    const cursor = initRichCursor(
      snapshot([
        liveRound({
          assistantMessage: {
            id: 'm1',
            role: 'assistant',
            content: '完整正文',
            timestamp: '2026-11-27T00:00:00.000Z',
          },
        }),
      ]),
    );
    const reverted = snapshot([
      liveRound({
        assistantMessage: {
          id: 'm1',
          role: 'assistant',
          content: '被改写',
          timestamp: '2026-11-27T00:00:00.000Z',
        },
      }),
    ]);
    // 宁可漏一次也不发错位正文；但须标 resync 让桥补快照全量重建（否则错字永久留手机）
    const broken = diffRichDelta(reverted, cursor);
    expect(broken.specs).toEqual([]);
    expect(broken.resync).toBe(true);

    // 收场后无 live 轮：落盘内容由下一次快照覆盖，不发富增量、也不触发 resync
    const settled = snapshot([{ id: 'r1', status: 'complete' } as unknown as RoundView]);
    expect(diffRichDelta(settled, cursor).specs).toEqual([]);
    expect(diffRichDelta(settled, cursor).resync).toBe(false);
  });

  it('正常单调追加不误报 resync；空游标不算断裂', () => {
    const cursor = initRichCursor(
      snapshot([
        liveRound({
          assistantMessage: {
            id: 'm1',
            role: 'assistant',
            content: '先',
            timestamp: '2026-11-27T00:00:00.000Z',
          },
        }),
      ]),
    );
    const grown = snapshot([
      liveRound({
        assistantMessage: {
          id: 'm1',
          role: 'assistant',
          content: '先找一下项目里有没有这个文件。',
          timestamp: '2026-11-27T00:00:00.000Z',
        },
      }),
    ]);
    const normal = diffRichDelta(grown, cursor);
    expect(normal.resync).toBe(false);
    expect(normal.specs).toEqual([
      { kind: 'append_text', roundId: 'r1', text: '找一下项目里有没有这个文件。' },
    ]);

    const emptyCursor = { roundId: 'r1', text: '', eventSeq: 0, queue: '', draft: '' };
    const fromEmpty = diffRichDelta(grown, emptyCursor);
    expect(fromEmpty.resync).toBe(false);
    expect(fromEmpty.specs).toEqual([
      { kind: 'append_text', roundId: 'r1', text: '先找一下项目里有没有这个文件。' },
    ]);
  });
});

describe('remoteDeltaDiff — 未发送草稿（S2）', () => {
  const SETTLED = [{ id: 'r1', status: 'complete' } as unknown as RoundView];
  const EMPTY = { roundId: undefined, text: '', eventSeq: 0, queue: '', draft: '' };

  it('无 live 轮时草稿变化仍产 spec：轮收场后继续打草稿是最常见的写入时刻', () => {
    const withDraft: SnapshotPayload = {
      ...snapshot(SETTLED),
      draft: { text: '还没发的一句', revision: 3 },
    };
    const result = diffRichDelta(withDraft, EMPTY);
    // 判据落在早退之前：否则「任务跑完、用户在输入框打字」这条路径手机永远看不到
    expect(result.specs).toEqual([{ kind: 'draft', text: '还没发的一句', revision: 3 }]);
    expect(result.next.draft).toBe('3:还没发的一句');
  });

  it('从有到无（草稿被发出 / 被清空）发空载荷：手机据此清掉显示', () => {
    const before = initRichCursor({
      ...snapshot(SETTLED),
      draft: { text: '已发出的字', revision: 4 },
    });
    const after = snapshot(SETTLED); // 发送成功 ⇒ clear ⇒ 快照不再带 draft
    // 空文本 + revision 0 是**合法载荷**（与 queue 的空 items 同族），不是「没内容所以不发」
    expect(diffRichDelta(after, before).specs).toEqual([{ kind: 'draft', text: '', revision: 0 }]);
  });

  it('版本变、文本没变也要发：否则手机拿到的 baseRevision 会无预警过期', () => {
    const before = initRichCursor({
      ...snapshot(SETTLED),
      draft: { text: '同一段字', revision: 1 },
    });
    const after: SnapshotPayload = {
      ...snapshot(SETTLED),
      draft: { text: '同一段字', revision: 2 },
    };
    // 直接把改后的同一份快照再触发一次：若签名只比文本就会零增量，手机永远停在 rev=1
    const result = diffRichDelta(after, before);
    expect(result.specs).toEqual([{ kind: 'draft', text: '同一段字', revision: 2 }]);
  });

  it('未注入草稿（旧宿主替身）：恒零增量，不得冒出一帧空草稿', () => {
    const noDraft = snapshot(SETTLED);
    expect(diffRichDelta(noDraft, initRichCursor(noDraft)).specs).toEqual([]);
    // 游标里也没有草稿签名（空串 = 既没有草稿、也没有该能力）
    expect(initRichCursor(noDraft).draft).toBe('');
  });
});

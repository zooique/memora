/**
 * remoteSnapshotTrim 单测 —— 钉住 §6.4 `TrimmedRound` 的三条差异
 *
 * 判据来源：docs/方案-手机远程控制-20261110.md §6.4
 *   ① `attachmentUris` 一律不下发；② 过程事件 / 前序回答只留最近 N；
 *   ③ 裁剪发生时才带 `truncated` 计数。
 */
import { describe, expect, it } from 'vitest';
import type { RoundView } from '../../../../shared/protocol.js';
import { TRIMMED_RECENT_EVENTS, TRIMMED_RECENT_LOG, trimRound } from '../remoteSnapshotTrim.js';

/**
 * 造一个带附件 URL 的轮（字段用 `as unknown as` 补齐，本测只关心被裁的三处）
 *
 * @param eventCount 过程事件条数
 * @param logCount   前序回答段数
 */
function makeRound(eventCount: number, logCount: number): RoundView {
  return {
    id: 'r1',
    userMessage: { id: 'm1', role: 'user', content: '问题', timestamp: 't1' },
    assistantMessage: { id: 'm2', role: 'assistant', content: '回答', timestamp: 't2' },
    status: 'complete',
    createdAt: 't1',
    completedAt: 't2',
    attachmentUris: { abc: 'vscode-webview://abc.png' },
    processEvents: Array.from({ length: eventCount }, (_, i) => ({ type: `e${i}` })),
    assistantLog: Array.from({ length: logCount }, (_, i) => ({
      id: `a${i}`,
      role: 'assistant',
      content: `段${i}`,
      timestamp: `t${i}`,
    })),
  } as unknown as RoundView;
}

describe('remoteSnapshotTrim — TrimmedRound', () => {
  it('attachmentUris 整键删除（连键名都不出现）', () => {
    const trimmed = trimRound(makeRound(1, 1));
    expect('attachmentUris' in trimmed).toBe(false);
  });

  it('未超限：过程事件与前序回答原样保留，且不带 truncated', () => {
    const round = makeRound(2, 1);
    const trimmed = trimRound(round);
    expect(trimmed.processEvents).toEqual(round.processEvents);
    expect(trimmed.assistantLog).toEqual(round.assistantLog);
    expect('truncated' in trimmed).toBe(false);
  });

  it('超限：只留尾部 N 条，计数如实进 truncated', () => {
    const eventCount = TRIMMED_RECENT_EVENTS + 7;
    const logCount = TRIMMED_RECENT_LOG + 3;
    const round = makeRound(eventCount, logCount);
    const trimmed = trimRound(round);
    expect(trimmed.processEvents).toHaveLength(TRIMMED_RECENT_EVENTS);
    // 留的是尾部：最后一条必须与原文最后一条相同
    expect(trimmed.processEvents?.at(-1)).toEqual(round.processEvents?.at(-1));
    expect(trimmed.assistantLog).toHaveLength(TRIMMED_RECENT_LOG);
    expect(trimmed.truncated).toEqual({ processEvents: 7, assistantLog: 3 });
  });

  it('空数组保持空数组（纯问答轮的 processEvents: [] 是有效形状，不丢弃）', () => {
    const trimmed = trimRound(makeRound(0, 0));
    expect(trimmed.processEvents).toEqual([]);
    expect(trimmed.assistantLog).toEqual([]);
    expect('truncated' in trimmed).toBe(false);
  });

  it('§6.8 能力关闭：processEvents 整键删除，truncated 只记日志裁剪', () => {
    const round = makeRound(TRIMMED_RECENT_EVENTS + 5, TRIMMED_RECENT_LOG + 2);
    const trimmed = trimRound(round, false);
    expect('processEvents' in trimmed).toBe(false);
    expect(trimmed.assistantLog).toHaveLength(TRIMMED_RECENT_LOG);
    expect(trimmed.truncated).toEqual({ processEvents: 0, assistantLog: 2 });
    expect(round.processEvents).toHaveLength(TRIMMED_RECENT_EVENTS + 5);
  });

  it('不修改入参（宿主投影可能仍被 webview 侧使用）', () => {
    const round = makeRound(TRIMMED_RECENT_EVENTS + 1, 1);
    const before = round.processEvents?.length;
    trimRound(round);
    expect(round.processEvents?.length).toBe(before);
    expect(round.attachmentUris).toBeDefined();
  });

  it('每轮文件改动清单原样透传（不被 50 条事件上限裁掉）', () => {
    // 清单是轮级字段，裁剪只作用于 processEvents / assistantLog；浅拷贝自动带走它。
    const round = { ...makeRound(0, 0), changedFiles: ['src/a.ts', 'lib/b.dart'] };
    const trimmed = trimRound(round);
    expect(trimmed.changedFiles).toEqual(['src/a.ts', 'lib/b.dart']);
  });

  it('派发记录（dispatchedTo）从裁剪前的完整事件解析：事件被裁光仍随帧下发', () => {
    // 派发事件在最前面，其后 60 条填充事件 ⇒ 派发事件会全部被尾部 50 条裁掉。
    const filler = Array.from({ length: TRIMMED_RECENT_EVENTS + 10 }, (_, i) => ({
      type: 'narrate',
      seq: i + 3,
      ts: 't',
      payload: {},
    }));
    const round = {
      ...makeRound(0, 0),
      processEvents: [
        {
          type: 'tool_start',
          seq: 1,
          ts: 't',
          payload: {
            name: 'send_to_session',
            toolCallId: 'c1',
            args: JSON.stringify({ sid: 'w-1', text: '接着写' }),
          },
        },
        {
          type: 'tool_result',
          seq: 2,
          ts: 't',
          payload: {
            name: 'send_to_session',
            toolCallId: 'c1',
            ok: true,
            summary: '{"ok":true,"accepted":true}',
          },
        },
        ...filler,
      ],
    } as unknown as RoundView;
    const trimmed = trimRound(round);
    // 事件里已看不到任何派发工具（被裁），但记录仍在
    expect(
      trimmed.processEvents?.some((ev) => (ev as { type?: string }).type === 'tool_start'),
    ).toBe(false);
    expect(trimmed.dispatchedTo).toEqual([{ sid: 'w-1', via: 'delegate', text: '接着写' }]);
    expect(trimmed.truncated).toEqual({ processEvents: 12, assistantLog: 0 });
  });

  it('无派发 / 业务未受理：不带 dispatchedTo 键', () => {
    const plain = trimRound(makeRound(2, 0));
    expect('dispatchedTo' in plain).toBe(false);
    const rejected = trimRound({
      ...makeRound(0, 0),
      processEvents: [
        {
          type: 'tool_start',
          seq: 1,
          ts: 't',
          payload: {
            name: 'send_to_session',
            toolCallId: 'c1',
            args: JSON.stringify({ sid: 'w-1', text: '派活' }),
          },
        },
        {
          type: 'tool_result',
          seq: 2,
          ts: 't',
          payload: {
            name: 'send_to_session',
            toolCallId: 'c1',
            ok: true,
            summary: '{"ok":false,"code":"E_BUSY"}',
          },
        },
      ],
    } as unknown as RoundView);
    expect('dispatchedTo' in rejected).toBe(false);
  });

  it('§6.8 关闭过程事件明细时，派发记录仍随帧下发（记录不是过程事件明细）', () => {
    const round = {
      ...makeRound(0, 0),
      processEvents: [
        {
          type: 'tool_start',
          seq: 1,
          ts: 't',
          payload: {
            name: 'create_session',
            toolCallId: 'c1',
            args: JSON.stringify({ text: '开个会话' }),
          },
        },
        {
          type: 'tool_result',
          seq: 2,
          ts: 't',
          payload: {
            name: 'create_session',
            toolCallId: 'c1',
            ok: true,
            summary: '{"ok":true,"sid":"w-2"}',
          },
        },
      ],
    } as unknown as RoundView;
    const trimmed = trimRound(round, false);
    expect('processEvents' in trimmed).toBe(false);
    expect(trimmed.dispatchedTo).toEqual([{ sid: 'w-2', via: 'create', text: '开个会话' }]);
  });
});

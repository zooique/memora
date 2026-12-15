/**
 * 正文截断判据单元测试（OUTPUT-TRUNC-VISIBLE-1）
 *
 * 钉住「判据来自内核证据、不按正文长度猜」：只有 `output_truncated` 命中才算截断，
 * 其它证据（空响应 / 台账回显等）与无证据轮一律不提示——否则正常短回答会被误报。
 *
 * 变异靶标：把判据改成 `evidence.length > 0`（或恒 true）→ 对照组转红。
 */
import { describe, it, expect } from 'vitest';
import type { Round } from '@zooique/memora';
import { isTruncatedReply } from '../replyTruncation.js';

/** 证据元素类型（真源 = 内核 Round.evidence，不另造镜像） */
type Evidence = NonNullable<Round['evidence']>[number];

/** 造一条截断证据（真源形状 = 内核 RoundEvidenceEvent） */
function truncatedEvidence(): Evidence {
  return {
    type: 'output_truncated',
    ts: '2026-12-15T00:00:00.000Z',
    meetingRound: false,
    payload: {
      iteration: 1,
      finishReason: 'length',
      thinkingChars: 900,
      contentChars: 2,
      attempts: 1,
    },
  };
}

describe('isTruncatedReply', () => {
  it('命中 output_truncated → true（轮已是 complete，判据只在证据里）', () => {
    expect(isTruncatedReply([truncatedEvidence()])).toBe(true);
  });

  it('无证据 / undefined → false（旧轮无该证据 = 不判，不推测）', () => {
    expect(isTruncatedReply(undefined)).toBe(false);
    expect(isTruncatedReply([])).toBe(false);
  });

  it('其它证据不算截断（空响应兜底 / 台账回显不是同一件事）', () => {
    const other: Evidence[] = [
      {
        type: 'empty_response',
        ts: '2026-12-15T00:00:00.000Z',
        meetingRound: false,
        payload: { iteration: 1, thinkingChars: 0, attempts: 1 },
      },
      {
        type: 'ledger_stub_echo',
        ts: '2026-12-15T00:00:00.000Z',
        meetingRound: false,
        payload: {
          path: 'docs/a.md',
          coverage: { coverStart: 1, coverEnd: 3, totalLines: 3 },
          request: {},
        },
      },
    ];
    expect(isTruncatedReply(other)).toBe(false);
  });
});

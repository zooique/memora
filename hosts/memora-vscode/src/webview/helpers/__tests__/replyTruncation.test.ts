/**
 * 正文不完整判据单元测试（OUTPUT-TRUNC-VISIBLE-1 + ROUND-INCOMPLETE-TERMINUS-1）
 *
 * 钉住三件事：
 *  ① 判据来自内核证据，不按正文长度猜——只有 `output_truncated` / `step_limit_reached` 命中才算；
 *  ② 两因各自归位（截断 ≠ 撞顶），消费方据此给不同后果与补救手段；
 *  ③ 其它证据（空响应 / 台账回显等）与无证据轮一律 null——否则正常短回答会被误报。
 *
 * 变异靶标：把判据改成 `evidence.length > 0`（或恒非 null）→ 对照组转红；
 * 把两因都返回 'truncated' → 撞顶例转红。
 */
import { describe, it, expect } from 'vitest';
import type { Round } from '@zooique/memora';
import { classifyReplyIncompleteness } from '../replyTruncation.js';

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

/** 造一条撞顶证据（真源形状 = 内核 RoundEvidenceEvent） */
function stepLimitEvidence(): Evidence {
  return {
    type: 'step_limit_reached',
    ts: '2026-12-16T00:00:00.000Z',
    meetingRound: false,
    payload: { iteration: 3, limit: 3 },
  };
}

describe('classifyReplyIncompleteness', () => {
  it('命中 output_truncated → truncated（轮已是 complete，判据只在证据里）', () => {
    expect(classifyReplyIncompleteness([truncatedEvidence()])).toBe('truncated');
  });

  it('命中 step_limit_reached → step_limit（撞顶与截断是两因，不合并成一档文案）', () => {
    expect(classifyReplyIncompleteness([stepLimitEvidence()])).toBe('step_limit');
  });

  it('无证据 / undefined → null（旧轮无该证据 = 不判，不推测）', () => {
    expect(classifyReplyIncompleteness(undefined)).toBeNull();
    expect(classifyReplyIncompleteness([])).toBeNull();
  });

  it('两因并存时按内核优先级判撞顶（step_limit 优先于 truncated，不自写扫描）', () => {
    expect(classifyReplyIncompleteness([truncatedEvidence(), stepLimitEvidence()])).toBe(
      'step_limit',
    );
  });

  it('交付失败证据不算「正文不完整」（delivery-failed 档归「没交付」，返回 null）', () => {
    const failed: Evidence = {
      type: 'delivery_failed',
      ts: '2026-12-17T00:00:00.000Z',
      meetingRound: false,
      payload: { reason: 'empty-response' },
    };
    expect(classifyReplyIncompleteness([failed])).toBeNull();
  });

  it('其它证据不算不完整（空响应兜底 / 台账回显不是同一件事）', () => {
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
    expect(classifyReplyIncompleteness(other)).toBeNull();
  });
});

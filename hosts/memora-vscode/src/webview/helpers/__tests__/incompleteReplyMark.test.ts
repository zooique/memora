/**
 * 「正文不完整」轮面标记投影（ROUND-INCOMPLETE-TERMINUS-1 判据 ③）——幂等 / 零 DOM / 定位
 *
 * 钉住四件事：
 *  ① 判据吃的是轮证据（`output_truncated` / `step_limit_reached`），完整轮一个字不加；
 *  ② 标记落在该轮**最后一个**助手正文块尾部（正文可见、随轮持久）；
 *  ③ 幂等：同一轮重复投影只留一行（重放 / 实时先后投影也不长第二条）；
 *  ④ 无归属不撒标记：roundId 缺省、容器不存在一律 no-op（不往别人的轮上挂）。
 *
 * 变异靶标：把「先撤后加」删掉 → 幂等例转红；把判据换成 `evidence.length > 0` → 零 DOM 例转红；
 * 把 `bodies[bodies.length - 1]` 改成 `bodies[0]` → 定位例转红。
 */
// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import type { Round } from '@zooique/memora';
import { INCOMPLETE_REPLY_CLASS, projectIncompleteReplyMark } from '../incompleteReplyMark.js';

/** 证据元素类型（真源 = 内核 Round.evidence） */
type Evidence = NonNullable<Round['evidence']>[number];

/** 截断证据 */
function truncated(): Evidence {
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

/** 撞顶证据 */
function stepLimit(): Evidence {
  return {
    type: 'step_limit_reached',
    ts: '2026-12-16T00:00:00.000Z',
    meetingRound: false,
    payload: { iteration: 3, limit: 3 },
  };
}

/** 造一个带两段助手正文的轮容器（中间段在前、最终回答在后） */
function mountRound(id: string): HTMLElement {
  const group = document.createElement('div');
  group.className = 'round-group';
  group.dataset.roundId = id;
  for (const text of ['中间段', '最终回答']) {
    const msg = document.createElement('div');
    msg.className = 'msg assistant';
    const body = document.createElement('div');
    body.className = 'msg-body';
    body.textContent = text;
    msg.appendChild(body);
    group.appendChild(msg);
  }
  document.body.appendChild(group);
  return group;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('projectIncompleteReplyMark', () => {
  it('截断证据 → 原文落在最后一段正文尾部', () => {
    const group = mountRound('r1');
    projectIncompleteReplyMark(document, document.body, 'r1', [truncated()]);
    const marks = group.querySelectorAll(`.${INCOMPLETE_REPLY_CLASS}`);
    expect(marks).toHaveLength(1);
    const bodies = group.querySelectorAll('.msg.assistant .msg-body');
    expect(bodies[bodies.length - 1].contains(marks[0])).toBe(true);
    expect(marks[0].textContent).toContain('output limit');
  });

  it('撞顶证据 → 换句不换位', () => {
    const group = mountRound('r1');
    projectIncompleteReplyMark(document, document.body, 'r1', [stepLimit()]);
    const mark = group.querySelector(`.${INCOMPLETE_REPLY_CLASS}`);
    expect(mark?.textContent).toContain('step limit');
  });

  it('完整轮（无证据 / 无关证据）→ 零 DOM', () => {
    const group = mountRound('r1');
    projectIncompleteReplyMark(document, document.body, 'r1', undefined);
    projectIncompleteReplyMark(document, document.body, 'r1', [
      { type: 'search_degraded', ts: '2026-12-16T00:00:00.000Z', meetingRound: false, payload: {} },
    ] as unknown as Round['evidence']);
    expect(group.querySelector(`.${INCOMPLETE_REPLY_CLASS}`)).toBeNull();
  });

  it('幂等：先不完整后完整 → 撤旧；连续两次不完整 → 只剩一行', () => {
    const group = mountRound('r1');
    projectIncompleteReplyMark(document, document.body, 'r1', [truncated()]);
    projectIncompleteReplyMark(document, document.body, 'r1', [truncated()]);
    expect(group.querySelectorAll(`.${INCOMPLETE_REPLY_CLASS}`)).toHaveLength(1);
    projectIncompleteReplyMark(document, document.body, 'r1', undefined);
    expect(group.querySelector(`.${INCOMPLETE_REPLY_CLASS}`)).toBeNull();
  });

  it('无归属不撒标记：roundId 缺省 / 容器不存在 → 别人的轮零改动', () => {
    const group = mountRound('r1');
    projectIncompleteReplyMark(document, document.body, undefined, [truncated()]);
    projectIncompleteReplyMark(document, document.body, 'r-unknown', [truncated()]);
    expect(group.querySelector(`.${INCOMPLETE_REPLY_CLASS}`)).toBeNull();
  });
});

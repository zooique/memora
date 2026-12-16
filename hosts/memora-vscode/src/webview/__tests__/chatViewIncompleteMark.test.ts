/**
 * 「正文不完整」标记的重放面（ROUND-INCOMPLETE-TERMINUS-1 判据 ③：重放面与实时面同判据）
 *
 * 被测事实：历史轮由重放重建时，正文尾同样出现标记——刷新 / 切会话后「半截正文 + 已完成」
 * 不再变回静默。判据与文案复用实时同一份（`replyTruncation` / `incompleteNotice`），本文件
 * 只证明重放路径接上了投影、且完整轮零 DOM。
 *
 * 注意：标记**不进**底栏（助手形态底栏 hover 才显形），故选择器取正文内的
 * `.round-group__incomplete`；若有人把它挪回底栏，末例的「标记在正文块内」断言会红。
 */
// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import type { Round } from '@zooique/memora';
import type { RoundView } from '../../shared/protocol.js';
import { dispatch, mountChatView } from './helpers/chatViewTestEnv.js';
import { INCOMPLETE_REPLY_CLASS } from '../helpers/incompleteReplyMark.js';

/** 证据元素类型（真源 = 内核 Round.evidence） */
type Evidence = NonNullable<Round['evidence']>[number];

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

function stepLimit(): Evidence {
  return {
    type: 'step_limit_reached',
    ts: '2026-12-16T00:00:00.000Z',
    meetingRound: false,
    payload: { iteration: 3, limit: 3 },
  };
}

/** 单轮 RoundView（最小形状，够 renderReplayRound 消费） */
function makeRound(id: string, content: string, evidence?: Round['evidence']): RoundView {
  return {
    id,
    userMessage: {
      id: `${id}-user`,
      role: 'user',
      content: '跑个长任务',
      timestamp: '2026-12-16T00:00:00.000Z',
    },
    assistantMessage: {
      id: `${id}-reply`,
      role: 'assistant',
      content,
      timestamp: '2026-12-16T00:00:02.000Z',
    },
    ...(evidence ? { evidence } : {}),
    status: 'complete',
    origin: 'user',
    createdAt: '2026-12-16T00:00:00.000Z',
    completedAt: '2026-12-16T00:00:02.000Z',
  };
}

/** 分发一条重放快照（单轮 · replay:true） */
function dispatchReplay(view: RoundView): void {
  dispatch({
    type: 'turn_update',
    rounds: [view],
    state: { phase: 'settled', roundId: view.id, status: view.status },
    replay: true,
  });
}

/** 全屏标记节点 */
function marks(): NodeListOf<Element> {
  return document.querySelectorAll(`.${INCOMPLETE_REPLY_CLASS}`);
}

beforeEach(() => {
  mountChatView('self');
});

describe('重放面的不完整标记', () => {
  it('截断轮重放 → 正文尾出现「输出预算」句', () => {
    dispatchReplay(makeRound('r1', '汇报到此为止', [truncated()]));
    expect(marks()).toHaveLength(1);
    expect(marks()[0].textContent).toContain('output limit');
    // 位置契约：落在助手正文块内（不是底栏、不是容器旁）
    expect(marks()[0].closest('.msg-body')).not.toBeNull();
  });

  it('撞顶轮重放 → 出现「步数上限」句（与截断不同因）', () => {
    dispatchReplay(makeRound('r2', '正文停在半途', [stepLimit()]));
    expect(marks()).toHaveLength(1);
    expect(marks()[0].textContent).toContain('step limit');
  });

  it('完整轮重放 → 零 DOM（普通对话轮骨架不变）', () => {
    dispatchReplay(makeRound('r3', '这是一句完整的回答'));
    expect(marks()).toHaveLength(0);
  });

  it('实时 done 带截断证据 → 同一条投影上屏（实时面与重放面同判据）', () => {
    dispatch({
      type: 'process_event',
      event: {
        type: 'meta',
        seq: 1,
        ts: '2026-12-16T00:00:00.000Z',
        payload: { role: 'AI', llm: 'm' },
      },
    });
    dispatch({ type: 'chunk', content: '半截正文' });
    dispatch({ type: 'done', roundId: 'r-live', evidence: [truncated()], changedFiles: [] });
    expect(marks()).toHaveLength(1);
    expect(marks()[0].textContent).toContain('output limit');
    expect(marks()[0].closest('.msg-body')).not.toBeNull();
  });

  it('中断轮重放 → 不加标记（不完整 ≠ 中止，档位不串）', () => {
    const interrupted: RoundView = { ...makeRound('r4', ''), status: 'interrupted' };
    dispatchReplay(interrupted);
    expect(marks()).toHaveLength(0);
  });
});

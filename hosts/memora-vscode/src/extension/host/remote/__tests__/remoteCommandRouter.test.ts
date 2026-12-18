/**
 * remoteCommandRouter 单测 —— 钉住三条不变量
 *
 *  ① 桥层只定址 + 映射错误码：会话不存在 → no_session，相位不符 → 对应固定码；
 *  ② 放行时载荷**零加工**（answers 位次 / 空串 / 长度不动，text 不 trim）；
 *  ③ 重复答复不靠额外去重判据：第一次答复后相位离开等待态，第二次自然落 stale_phase。
 */
import { describe, it, expect } from 'vitest';
import {
  routeDraftSet,
  routeInterjectCommand,
  routeQueueEdit,
  routeRemoteCommand,
  routeStopCommand,
  type RemoteCommandPorts,
  type RemoteDraftPorts,
  type RemoteInputCommand,
  type RemoteInputMessage,
  type RemoteInterjectOutcome,
  type RemoteInterjectPorts,
  type RemoteQueuePorts,
  type RemoteStopOutcome,
  type RemoteStopPorts,
} from '../remoteCommandRouter.js';
import type { RemotePhase } from '../remoteCommandPolicy.js';

/** 可变的桩：相位可在用例中途改写，模拟「命令执行后相位跃迁」 */
function ports(overrides: Partial<RemoteCommandPorts> = {}) {
  const delivered: Array<{ sessionId: string; input: RemoteInputMessage }> = [];
  const state = { phase: 'waiting-ask' as RemotePhase, has: true };
  const value: RemoteCommandPorts = {
    hasSession: (sid: string) => (sid === 's-a' ? state.has : false),
    phaseOf: (sid: string) => (sid === 's-a' ? state.phase : 'idle'),
    deliverInput: (sessionId: string, input: RemoteInputMessage) => {
      delivered.push({ sessionId, input });
    },
    ...overrides,
  };
  return { value, delivered, state };
}

describe('routeRemoteCommand — 定址与错误码映射', () => {
  it('会话不存在 → no_session，且不投递', () => {
    const h = ports();
    expect(routeRemoteCommand({ kind: 'answer', answers: ['a'] }, 's-missing', h.value)).toEqual({
      ok: false,
      code: 'no_session',
    });
    expect(h.delivered).toHaveLength(0);
  });

  it.each<RemotePhase>(['idle', 'running', 'waiting-pause', 'confirm-pending'])(
    'answer @ 相位 %s → stale_phase，且不投递（裁决在 handleInput，桥层不绕过）',
    (phase) => {
      const h = ports();
      h.state.phase = phase;
      expect(routeRemoteCommand({ kind: 'answer', answers: ['a'] }, 's-a', h.value)).toEqual({
        ok: false,
        code: 'stale_phase',
      });
      expect(h.delivered).toHaveLength(0);
    },
  );

  it('waiting-ask → answer 放行且投到该会话', () => {
    const h = ports();
    expect(routeRemoteCommand({ kind: 'answer', answers: ['a'] }, 's-a', h.value)).toEqual({
      ok: true,
    });
    expect(h.delivered).toEqual([
      { sessionId: 's-a', input: { type: 'input', kind: 'answer', answers: ['a'] } },
    ]);
  });

  it('answers 原样透传：空串占位不被过滤、顺序不变（桥层零加工）', () => {
    const h = ports();
    const command: RemoteInputCommand = { kind: 'answer', answers: ['第一问', '', '第三问'] };
    routeRemoteCommand(command, 's-a', h.value);
    // 位次不变量：空串是内核契约的占位符，过滤会让后答错位
    expect(h.delivered[0].input).toEqual({
      type: 'input',
      kind: 'answer',
      answers: ['第一问', '', '第三问'],
    });
  });

  it('重复答复落入 stale_phase（相位跃迁即判据，不另建去重判据）', () => {
    const h = ports();
    expect(routeRemoteCommand({ kind: 'answer', answers: ['a'] }, 's-a', h.value)).toEqual({
      ok: true,
    });
    // 首次答复后，域内 pending 清空 ⇒ 宿主投影相位离开 waiting-ask
    h.state.phase = 'running';
    expect(routeRemoteCommand({ kind: 'answer', answers: ['a'] }, 's-a', h.value)).toEqual({
      ok: false,
      code: 'stale_phase',
    });
    expect(h.delivered).toHaveLength(1);
  });
});

describe('routeRemoteCommand — send / resume 落到同一条 input 路', () => {
  it('idle + send → 放行，input.kind=send 且 text 不 trim', () => {
    const h = ports();
    h.state.phase = 'idle';
    expect(routeRemoteCommand({ kind: 'send', text: '  你好  ' }, 's-a', h.value)).toEqual({
      ok: true,
    });
    expect(h.delivered[0].input).toEqual({ type: 'input', kind: 'send', text: '  你好  ' });
  });

  it('send 带已落盘真 ImageRef → input.attachments 原样转发（不丢、不重排）', () => {
    const h = ports();
    h.state.phase = 'idle';
    const refs = [
      {
        sha256: 'a'.repeat(64),
        mime: 'image/jpeg',
        width: 10,
        height: 8,
        bytes: 512,
        name: 'a.jpg',
      },
      {
        sha256: 'b'.repeat(64),
        mime: 'image/png',
        width: 4,
        height: 4,
        bytes: 64,
        name: 'b.png',
      },
    ];
    expect(
      routeRemoteCommand({ kind: 'send', text: '看图', attachments: refs }, 's-a', h.value),
    ).toEqual({ ok: true });
    expect(h.delivered[0].input).toEqual({
      type: 'input',
      kind: 'send',
      text: '看图',
      attachments: refs,
    });
  });

  it('running + send → busy（相位层面拒绝，不投递）', () => {
    const h = ports();
    h.state.phase = 'running';
    expect(routeRemoteCommand({ kind: 'send', text: '继续' }, 's-a', h.value)).toEqual({
      ok: false,
      code: 'busy',
    });
    expect(h.delivered).toHaveLength(0);
  });

  it('waiting-pause + resume → 放行；idle + resume → already_resumed（幂等语义）', () => {
    const h = ports();
    h.state.phase = 'waiting-pause';
    expect(routeRemoteCommand({ kind: 'resume' }, 's-a', h.value)).toEqual({ ok: true });
    expect(h.delivered[0].input).toEqual({ type: 'input', kind: 'resume' });

    const again = ports();
    again.state.phase = 'idle';
    expect(routeRemoteCommand({ kind: 'resume' }, 's-a', again.value)).toEqual({
      ok: false,
      code: 'already_resumed',
    });
    expect(again.delivered).toHaveLength(0);
  });
});

/**
 * 停止端口的可变桩：记录被停的 sid，返回预设三态
 *
 * @param outcome 本次停止的宿主事实
 * @param overrides 只改需要的端口成员（相位 / 定址）
 */
function stopPorts(outcome: RemoteStopOutcome, overrides: Partial<RemoteStopPorts> = {}) {
  const calls: string[] = [];
  const value: RemoteStopPorts = {
    hasSession: (sid: string) => sid === 's-a',
    phaseOf: () => 'running',
    stopSession: async (sid: string) => {
      calls.push(sid);
      return outcome;
    },
    ...overrides,
  };
  return { value, calls };
}

describe('routeStopCommand — 停止控制路由', () => {
  it('会话不存在 → no_session，且不触达 stopSession', async () => {
    const h = stopPorts('stopped');
    await expect(routeStopCommand('s-missing', h.value)).resolves.toEqual({
      ok: false,
      code: 'no_session',
    });
    expect(h.calls).toHaveLength(0);
  });

  // 五相位逐格：stop 列恒放行（安全出口），且每次都真的触达到停止端口
  it.each<RemotePhase>(['idle', 'running', 'waiting-ask', 'waiting-pause', 'confirm-pending'])(
    'stop @ 相位 %s → 放行，且调用一次 stopSession',
    async (phase) => {
      const h = stopPorts('stopped', { phaseOf: () => phase });
      await expect(routeStopCommand('s-a', h.value)).resolves.toEqual({ ok: true });
      expect(h.calls).toEqual(['s-a']);
    },
  );

  it('已收场（settled）→ ok：幂等成功，不报「停止失败」', async () => {
    const h = stopPorts('settled');
    await expect(routeStopCommand('s-a', h.value)).resolves.toEqual({ ok: true });
    expect(h.calls).toEqual(['s-a']);
  });

  it('未装配（not-here）→ no_session：不静默当成功', async () => {
    const h = stopPorts('not-here');
    await expect(routeStopCommand('s-a', h.value)).resolves.toEqual({
      ok: false,
      code: 'no_session',
    });
    expect(h.calls).toEqual(['s-a']);
  });

  it('重复停止幂等：首次 stopped、再次 settled，两次都 ok', async () => {
    const h = stopPorts('settled');
    await expect(routeStopCommand('s-a', h.value)).resolves.toEqual({ ok: true });
    await expect(routeStopCommand('s-a', h.value)).resolves.toEqual({ ok: true });
    expect(h.calls).toEqual(['s-a', 's-a']);
  });
});

/**
 * 插话端口的可变桩：记录 (sid, text)，返回预设受理事实
 *
 * @param outcome 本次插话的宿主事实
 * @param overrides 只改需要的端口成员（相位 / 定址）
 */
function interjectPorts(
  outcome: RemoteInterjectOutcome,
  overrides: Partial<RemoteInterjectPorts> = {},
) {
  const calls: Array<{ sid: string; text: string }> = [];
  const value: RemoteInterjectPorts = {
    hasSession: (sid: string) => sid === 's-a',
    phaseOf: () => 'running',
    interjectSession: async (sid: string, text: string) => {
      calls.push({ sid, text });
      return outcome;
    },
    ...overrides,
  };
  return { value, calls };
}

describe('routeInterjectCommand — 插话控制路由', () => {
  it('会话不存在 → no_session，且不触达 interjectSession', async () => {
    const h = interjectPorts('queued');
    await expect(
      routeInterjectCommand({ kind: 'interject', text: '补充' }, 's-missing', h.value),
    ).resolves.toEqual({ ok: false, code: 'no_session' });
    expect(h.calls).toHaveLength(0);
  });

  // idle / 各 waiting 相位：没有可插话的活轮次 ⇒ 相位表回 stale_phase，且不触达宿主
  it.each<RemotePhase>(['idle', 'waiting-ask', 'waiting-pause'])(
    'interject @ 相位 %s → stale_phase，且不触达 interjectSession',
    async (phase) => {
      const h = interjectPorts('queued', { phaseOf: () => phase });
      await expect(
        routeInterjectCommand({ kind: 'interject', text: '补充' }, 's-a', h.value),
      ).resolves.toEqual({ ok: false, code: 'stale_phase' });
      expect(h.calls).toHaveLength(0);
    },
  );

  it.each<RemotePhase>(['running', 'confirm-pending'])(
    'interject @ 相位 %s → 放行，正文原样交给宿主一次',
    async (phase) => {
      const h = interjectPorts('queued', { phaseOf: () => phase });
      await expect(
        routeInterjectCommand({ kind: 'interject', text: '  补充  ' }, 's-a', h.value),
      ).resolves.toEqual({ ok: true });
      // 桥层零加工：空格不 trim（正文判据归载荷层与内核）
      expect(h.calls).toEqual([{ sid: 's-a', text: '  补充  ' }]);
    },
  );

  it('queued-unpersisted 仍算受理（已生效、仅历史未写）→ ok', async () => {
    const h = interjectPorts('queued-unpersisted');
    await expect(
      routeInterjectCommand({ kind: 'interject', text: '补充' }, 's-a', h.value),
    ).resolves.toEqual({ ok: true });
  });

  it('rejected-limit → busy（队列满，重试无用，不新造错误码）', async () => {
    const h = interjectPorts('rejected-limit');
    await expect(
      routeInterjectCommand({ kind: 'interject', text: '补充' }, 's-a', h.value),
    ).resolves.toEqual({ ok: false, code: 'busy' });
  });

  it('not-running → not_running（执行期相位已变，不静默成功、不转 send）', async () => {
    const h = interjectPorts('not-running');
    await expect(
      routeInterjectCommand({ kind: 'interject', text: '补充' }, 's-a', h.value),
    ).resolves.toEqual({ ok: false, code: 'not_running' });
  });

  it('not-here → no_session（本窗口未装配）', async () => {
    const h = interjectPorts('not-here');
    await expect(
      routeInterjectCommand({ kind: 'interject', text: '补充' }, 's-a', h.value),
    ).resolves.toEqual({ ok: false, code: 'no_session' });
  });

  it('一条命令只触达一次（桥不重复投递；同文本两条是两次独立用户动作，去重/限额归内核）', async () => {
    const h = interjectPorts('queued');
    await routeInterjectCommand({ kind: 'interject', text: '同一句' }, 's-a', h.value);
    expect(h.calls).toHaveLength(1);
    await routeInterjectCommand({ kind: 'interject', text: '同一句' }, 's-a', h.value);
    // 两条独立命令 = 两次触达；桥层不造内容去重（内核 `loop.interject` 无去重）
    expect(h.calls).toEqual([
      { sid: 's-a', text: '同一句' },
      { sid: 's-a', text: '同一句' },
    ]);
  });
});

/**
 * 草稿端口的可变桩：记录 (sid, text, baseRevision)，返回预设写入结果
 *
 * @param outcome 本次写入的结果（`ok` = 已落盘 / `conflict` = 版本不符未落盘）
 * @param overrides 只改需要的端口成员（相位 / 定址 / 是否接线）
 */
function draftPorts(outcome: 'ok' | 'conflict', overrides: Partial<RemoteDraftPorts> = {}) {
  const calls: Array<{ sid: string; text: string; base: number }> = [];
  const value: RemoteDraftPorts = {
    hasSession: (sid: string) => sid === 's-a',
    phaseOf: () => 'idle',
    acceptDraft: (sid: string, text: string, baseRevision: number) => {
      calls.push({ sid, text, base: baseRevision });
      return outcome;
    },
    ...overrides,
  };
  return { value, calls };
}

describe('routeDraftSet — 草稿写入路由', () => {
  it('会话不存在 → no_session，且不触达 acceptDraft', () => {
    const h = draftPorts('ok');
    expect(
      routeDraftSet({ kind: 'draft_set', text: '半句', baseRevision: 3 }, 's-x', h.value),
    ).toEqual({
      ok: false,
      code: 'no_session',
    });
    expect(h.calls).toHaveLength(0);
  });

  // 五相位恒放行：草稿不是轮次，相位与它无关（表里只为不绕过那张唯一判据）
  it.each<RemotePhase>(['idle', 'running', 'waiting-ask', 'waiting-pause', 'confirm-pending'])(
    'draft_set @ 相位 %s → 放行一次，正文与 baseRevision 原样交给宿主',
    (phase) => {
      const h = draftPorts('ok', { phaseOf: () => phase });
      expect(
        routeDraftSet({ kind: 'draft_set', text: '半句', baseRevision: 7 }, 's-a', h.value),
      ).toEqual({ ok: true });
      expect(h.calls).toEqual([{ sid: 's-a', text: '半句', base: 7 }]);
    },
  );

  it('宿主回 conflict → draft_conflict（不是 stale_phase：变的是版本不是相位）', () => {
    const h = draftPorts('conflict');
    expect(
      routeDraftSet({ kind: 'draft_set', text: '半句', baseRevision: 1 }, 's-a', h.value),
    ).toEqual({
      ok: false,
      code: 'draft_conflict',
    });
    expect(h.calls).toHaveLength(1);
  });

  it('未接线（acceptDraft 缺省）→ forbidden，且不假装成功、不假装冲突', () => {
    const h = draftPorts('ok', { acceptDraft: undefined });
    expect(
      routeDraftSet({ kind: 'draft_set', text: '半句', baseRevision: 0 }, 's-a', h.value),
    ).toEqual({
      ok: false,
      code: 'forbidden',
    });
    expect(h.calls).toHaveLength(0);
  });

  it('空文本（清空草稿）也走同一条路径，不被当写坏', () => {
    const h = draftPorts('ok');
    expect(routeDraftSet({ kind: 'draft_set', text: '', baseRevision: 2 }, 's-a', h.value)).toEqual(
      {
        ok: true,
      },
    );
    expect(h.calls).toEqual([{ sid: 's-a', text: '', base: 2 }]);
  });
});

/** 队列编辑桩：默认「位置都存在」，`applied=false` 用来演越界 */
function queuePorts(applied = true, overrides: Partial<RemoteQueuePorts> = {}) {
  const calls: Array<{ sid: string; op: { action: 'remove' | 'clear'; index?: number } }> = [];
  const value: RemoteQueuePorts = {
    hasSession: (sid: string) => sid === 's-a',
    phaseOf: () => 'idle',
    queueEdit: (sid, op) => {
      calls.push({ sid, op });
      return applied;
    },
    ...overrides,
  };
  return { value, calls };
}

describe('routeQueueEdit — 队列编辑路由', () => {
  it('会话不存在 → no_session，且不触达 queueEdit', () => {
    const h = queuePorts();
    expect(routeQueueEdit({ kind: 'remove_queued_input', index: 0 }, 's-x', h.value)).toEqual({
      ok: false,
      code: 'no_session',
    });
    expect(h.calls).toHaveLength(0);
  });

  // 五相位恒放行：改队列不碰轮次（与 draft_set 同族）
  it.each<RemotePhase>(['idle', 'running', 'waiting-ask', 'waiting-pause', 'confirm-pending'])(
    'remove_queued_input @ 相位 %s → 放行一次，位置原样交给宿主',
    (phase) => {
      const h = queuePorts(true, { phaseOf: () => phase });
      expect(routeQueueEdit({ kind: 'remove_queued_input', index: 1 }, 's-a', h.value)).toEqual({
        ok: true,
      });
      expect(h.calls).toEqual([{ sid: 's-a', op: { action: 'remove', index: 1 } }]);
    },
  );

  it('clear_queued_inputs → 只带 action，不传 index（清空不接受「清哪几条」）', () => {
    const h = queuePorts();
    expect(routeQueueEdit({ kind: 'clear_queued_inputs' }, 's-a', h.value)).toEqual({ ok: true });
    expect(h.calls).toEqual([{ sid: 's-a', op: { action: 'clear' } }]);
  });

  it('宿主回 false（位置越界）→ stale_phase：手机该重拉快照，不是重发同一帧', () => {
    const h = queuePorts(false);
    expect(routeQueueEdit({ kind: 'remove_queued_input', index: 5 }, 's-a', h.value)).toEqual({
      ok: false,
      code: 'stale_phase',
    });
    expect(h.calls).toHaveLength(1);
  });

  it('未接线（queueEdit 缺省）→ forbidden，且不假装撤成功', () => {
    const h = queuePorts(true, { queueEdit: undefined });
    expect(routeQueueEdit({ kind: 'clear_queued_inputs' }, 's-a', h.value)).toEqual({
      ok: false,
      code: 'forbidden',
    });
    expect(h.calls).toHaveLength(0);
  });
});

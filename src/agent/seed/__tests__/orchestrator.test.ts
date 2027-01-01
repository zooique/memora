/**
 * 种子 turn 编排器独立单元测试
 *
 * 覆盖 SeedOrchestrator（最小 turn 唯一编排真理源）的显式命名入口：
 *   - runChat：完整 turn prepare → act(processUserInput) → reflect
 *   - runResume：act(continueAfterPause) → reflect（无回答前）
 * 注：原 runEvent（SessionEvent 结构化事件路径）已随 composer 剪枝移除。
 *
 * 入口共用短路语义：回答前中断 yield aborted；回答中失败/中断不触发回答后。
 */

import { describe, it, expect, vi } from 'vitest';
import { BackgroundTaskScheduler } from '@/utils/backgroundTask.js';
import { SeedOrchestrator } from '@/agent/seed/index.js';
import { createHostShutdownAbortReason } from '@/agent/abortReason.js';
import { ASK_TIMEOUT_NOTICE } from '@/agent/seed/orchestrator.js';
import { LOOP_CONSTANTS } from '@/agent/constants.js';
import {
  createHarness,
  collectGen,
  textStream,
  makeStrategy,
  useStrategy,
  type SeedMocks,
} from './harness.js';

/** 让 loop.processUserInput 返回一个文本流（runChat 的 produce 入口） */
function stubProcessUserInput(mocks: SeedMocks, contentPart: string): void {
  mocks.loop.processUserInput.mockReturnValue(textStream(contentPart));
}

/** 让 loop.continueAfterPause 返回一个文本流（runResume 的 produce 入口） */
function stubContinue(mocks: SeedMocks, contentPart: string): void {
  mocks.loop.continueAfterPause.mockReturnValue(textStream(contentPart));
}

describe('SeedOrchestrator 最小 turn', () => {
  // ── runChat ────────────────────────────────────────────
  it('runChat 完整 turn：prepare → act → reflect 顺序产出', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubProcessUserInput(mocks, '完成回复');
    consumeControl.result = { content: '完成回复', aborted: false, paused: false, failed: false };

    await collectGen(new SeedOrchestrator(deps).runChat('用户输入', new AbortController().signal));
    await vi.waitFor(() => {
      expect(mocks.roundSummaryGenerator.generate).toHaveBeenCalledTimes(1);
    });

    // prepare 已跑（用户消息入史）
    expect(mocks.history.appendUser).toHaveBeenCalledWith('用户输入', expect.any(String));
    // act 已跑（助手消息入史）
    expect(mocks.history.appendAssistant).toHaveBeenCalledWith('完成回复', expect.any(String));
    // reflect 已委托摘要生成
    expect(mocks.roundSummaryGenerator.generate).toHaveBeenCalledTimes(1);
  });

  it('reflect 守卫：reflect.summary=off 时跳过摘要生成（不沉淀）', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubProcessUserInput(mocks, '完成回复');
    consumeControl.result = { content: '完成回复', aborted: false, paused: false, failed: false };
    // summary=off → runSummary 门控跳过（一次性对话不沉淀）
    useStrategy(mocks, makeStrategy({ summary: 'off' }));

    await collectGen(new SeedOrchestrator(deps).runChat('用户输入', new AbortController().signal));
    await new Promise((r) => setTimeout(r, 0));

    // 摘要生成不被调用（reflect 门控生效）
    expect(mocks.roundSummaryGenerator.generate).not.toHaveBeenCalled();
    // 其余闭环仍完整：act 入史
    expect(mocks.history.appendAssistant).toHaveBeenCalledWith('完成回复', expect.any(String));
  });

  it('reflect 守卫：prepare.summaryFocus 透传给摘要生成（提炼视角注入）', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubProcessUserInput(mocks, '完成回复');
    consumeControl.result = { content: '完成回复', aborted: false, paused: false, failed: false };
    const focus = '聚焦代码结构与 diff 变更';
    useStrategy(mocks, makeStrategy({ summaryFocus: focus }));

    await collectGen(new SeedOrchestrator(deps).runChat('用户输入', new AbortController().signal));
    await vi.waitFor(() => expect(mocks.roundSummaryGenerator.generate).toHaveBeenCalledTimes(1));

    // 第五参 = 角色包提炼视角（透传非 undefined）
    expect(mocks.roundSummaryGenerator.generate).toHaveBeenCalledWith(
      '用户输入',
      '完成回复',
      expect.any(String),
      expect.any(String),
      focus,
    );
  });

  it('runChat 回答前中断：yield aborted，不进回答中', async () => {
    const ac = new AbortController();
    ac.abort();
    const { mocks, deps } = createHarness();

    const { chunks } = await collectGen(new SeedOrchestrator(deps).runChat('输入', ac.signal));

    // aborted chunk 带 stopReason:'user'（stopReason 为可选字段，用 toMatchObject 兼容）
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: 'aborted',
        reason: 'User cancelled the conversation',
        stopReason: 'user',
      }),
    );
    // 用户原文先于装配建轮；中止只做 interrupted 收场，不进入回答或摘要。
    expect(mocks.loop.setCurrentRoundId).toHaveBeenCalledTimes(1);
    expect(mocks.loop.setCurrentRoundId).toHaveBeenCalledWith(expect.any(String));
    expect(mocks.history.appendUser).toHaveBeenCalledTimes(1);
    expect(mocks.history.appendInterrupted).toHaveBeenCalledTimes(1);
    expect(mocks.history.appendAssistant).not.toHaveBeenCalled();
  });

  it('runChat 回答前宿主退出（shutdown）：yield aborted 带 stopReason:shutdown，不冒充 user', async () => {
    const ac = new AbortController();
    ac.abort(createHostShutdownAbortReason());
    const { mocks, deps } = createHarness();

    const { chunks } = await collectGen(new SeedOrchestrator(deps).runChat('输入', ac.signal));

    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: 'aborted',
        reason: 'Host is shutting down',
        stopReason: 'shutdown',
      }),
    );
    // 归因仍是中断收场（不是失败轮），且不进入回答或摘要。
    expect(mocks.history.appendInterrupted).toHaveBeenCalledTimes(1);
    expect(mocks.history.appendFailed).not.toHaveBeenCalled();
    expect(mocks.history.appendAssistant).not.toHaveBeenCalled();
  });

  it('runChat 回答中失败：不触发回答后，失败轮走 appendFailed 落 error（与中断分开）', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubProcessUserInput(mocks, '');
    consumeControl.result = { content: '半截产出', aborted: false, paused: false, failed: true };

    await collectGen(new SeedOrchestrator(deps).runChat('输入', new AbortController().signal));
    await new Promise((r) => setTimeout(r, 0));

    expect(mocks.roundSummaryGenerator.generate).not.toHaveBeenCalled();
    // 失败与中断分流：failed → appendFailed（Round.status = error），不再调用 appendInterrupted。
    // 若此处直接 `return streamResult` → 轮停在 pending 且无人收尾，运行期无人收尾
    // → 孤儿轮（宿主须等下次重启才由 upgradeInterruptedRounds 打捞）。
    expect(mocks.history.appendFailed).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ content: '半截产出' }),
    );
    expect(mocks.history.appendInterrupted).not.toHaveBeenCalled();
    expect(mocks.history.appendAssistant).not.toHaveBeenCalled();
  });

  it('runChat 回答中无产出即失败：仍按失败终态收场（真实故障轮形态）', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubProcessUserInput(mocks, '');
    // 真实故障轮形态：LLM 4xx 中断在纯工具阶段，content 为空（narrate 不计入 content）
    consumeControl.result = { content: '', aborted: false, paused: false, failed: true };

    await collectGen(new SeedOrchestrator(deps).runChat('输入', new AbortController().signal));
    await new Promise((r) => setTimeout(r, 0));

    // 无产出也必须登记终态（appendAssistant 会跳过空内容，故必须走 appendFailed）
    expect(mocks.history.appendFailed).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ content: '' }),
    );
    expect(mocks.history.appendInterrupted).not.toHaveBeenCalled();
  });

  it('runChat 回答中中断：不触发回答后', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubProcessUserInput(mocks, '');
    consumeControl.result = { content: '部分', aborted: true, paused: false, failed: false };

    await collectGen(new SeedOrchestrator(deps).runChat('输入', new AbortController().signal));
    await new Promise((r) => setTimeout(r, 0));

    // 中断走 appendInterrupted（与失败 appendFailed 分流）。
    expect(mocks.history.appendInterrupted).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ content: '部分' }),
    );
    expect(mocks.history.appendFailed).not.toHaveBeenCalled();
    expect(mocks.history.appendAssistant).not.toHaveBeenCalled();
    expect(mocks.roundSummaryGenerator.generate).not.toHaveBeenCalled();
  });

  it('runChat 回答中软暂停（paused）：问题全文入史但不产摘要（摘要 1:1）', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubProcessUserInput(mocks, '');
    // 主动提问挂起：streamResult.paused=true，本轮回合未完成
    consumeControl.result = {
      content: '这个颜色你喜欢吗？',
      aborted: false,
      paused: true,
      failed: false,
    };

    const { chunks } = await collectGen(
      new SeedOrchestrator(deps).runChat('输入', new AbortController().signal),
    );
    await new Promise((r) => setTimeout(r, 0));

    // 暂停轮问题全文仍入史，但只保存正文、不完成轮/不清在途提问，也不触发归档指示。
    expect(mocks.history.appendAssistant).toHaveBeenCalledWith(
      '这个颜色你喜欢吗？',
      expect.any(String),
      { settle: false },
    );
    expect(chunks).not.toContainEqual({ type: 'thinking', phase: 'archiving' });
    // 摘要推迟到续跑最终轮：本轮不产摘要
    expect(mocks.roundSummaryGenerator.generate).not.toHaveBeenCalled();
  });

  // ── runResume ───────────────────────────────────────────
  it('runResume：act(continueAfterPause) → reflect；无回答前', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubContinue(mocks, '续跑回复');
    consumeControl.result = { content: '续跑回复', aborted: false, paused: false, failed: false };

    await collectGen(new SeedOrchestrator(deps).runResume(undefined, new AbortController().signal));
    await vi.waitFor(() => expect(mocks.roundSummaryGenerator.generate).toHaveBeenCalledTimes(1));

    // 不重新装配上下文（无 prepare）：不加用户消息、不生成 roundId
    expect(mocks.history.appendUser).not.toHaveBeenCalled();
    expect(mocks.loop.setCurrentRoundId).not.toHaveBeenCalled();
    // act 驱动 continueAfterPause + 追加助手消息
    expect(mocks.loop.continueAfterPause).toHaveBeenCalledTimes(1);
    expect(mocks.history.appendAssistant).toHaveBeenCalledWith('续跑回复', expect.any(String));
    // reflect 走摘要
    expect(mocks.roundSummaryGenerator.generate).toHaveBeenCalledTimes(1);
  });

  it('runResume 走 refreshTurnAssembly：常驻规则先读盘、再刷新装配视角（与 prepare 同一组合函数）', async () => {
    const { mocks, deps } = createHarness();
    stubContinue(mocks, '续跑回复');
    // active 任务项声明角色包：谓词由组合函数单点解析
    mocks.sessionManager.getCheckpoint.mockReturnValue({
      plan: [{ id: 's1', description: '步骤1', status: 'active', order: 0, rolePack: '成员A' }],
    });
    mocks.rolePackManager.resolveRoundAssemblyRole.mockReturnValue('成员A');
    const order: string[] = [];
    mocks.refreshResidentRulesContext.mockImplementation(async () => {
      order.push('resident');
    });
    mocks.refreshRolePackPrefixForRound.mockImplementation(() => {
      order.push('prefix');
    });

    await collectGen(new SeedOrchestrator(deps).runResume(undefined, new AbortController().signal));

    expect(order).toEqual(['resident', 'prefix']);
    expect(mocks.refreshRolePackPrefixForRound).toHaveBeenCalledWith('成员A');
  });

  it('runResume 透传续跑输入给常驻规则刷新（用于 @规则 / globs 生效判定）', async () => {
    const { mocks, deps } = createHarness();
    stubContinue(mocks, '续跑回复');
    await collectGen(
      new SeedOrchestrator(deps).runResume('继续看 src/foo.ts', new AbortController().signal),
    );
    expect(mocks.refreshResidentRulesContext).toHaveBeenCalledWith('继续看 src/foo.ts');
  });

  it('摘要排队后才执行：仍使用调度时的 roundId/sessionName，不挂到后续轮或会话', async () => {
    const scheduler = new BackgroundTaskScheduler();
    const releaseSlots: Array<() => void> = [];
    for (let i = 0; i < 5; i++) {
      scheduler.schedule(
        'test-slot',
        () =>
          new Promise<void>((resolve) => {
            releaseSlots.push(resolve);
          }),
      );
    }
    const emit = vi.fn();
    const { mocks, deps } = createHarness({ backgroundTasks: scheduler, emit });
    // buildParts 的 history 是每次取 parts 时展开的 getter；用可变当前会话模拟切换。
    let currentSession = 'session-A';
    const originalGetParts = deps.getParts;
    deps.getParts = () => {
      const parts = originalGetParts();
      Object.defineProperty(parts.history, 'currentSessionName', {
        configurable: true,
        get: () => currentSession,
      });
      return parts;
    };
    stubProcessUserInput(mocks, 'A 的回答');

    await collectGen(new SeedOrchestrator(deps).runChat('A 的问题', new AbortController().signal));
    // 第 6 个任务（A 的摘要）已入队但尚未执行。
    expect(mocks.roundSummaryGenerator.generate).not.toHaveBeenCalled();

    mocks.loop.getCurrentRoundId.mockReturnValue('round-B');
    currentSession = 'session-B';

    for (const release of releaseSlots) release();
    await scheduler.awaitPending(5000);

    expect(mocks.roundSummaryGenerator.generate).toHaveBeenCalledWith(
      'A 的问题',
      'assistant-答',
      'round-alloc-1',
      'session-A',
      undefined,
    );
    expect(emit).toHaveBeenCalledWith('roundSummaryGenerated', {
      roundId: 'round-alloc-1',
      success: true,
    });
  });

  it('runResume：常驻规则刷新抛错不中断续跑（注入边界防御位）', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubContinue(mocks, '续跑回复');
    consumeControl.result = { content: '续跑回复', aborted: false, paused: false, failed: false };
    mocks.refreshResidentRulesContext.mockRejectedValue(new Error('注入面意外抛错'));

    await collectGen(new SeedOrchestrator(deps).runResume(undefined, new AbortController().signal));
    // 续跑仍完整执行到 act
    expect(mocks.loop.continueAfterPause).toHaveBeenCalledTimes(1);
  });

  it('runResume question-answer：快照整组逐题落盘（作答+跳过两形态，Q2..N 不丢）', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubContinue(mocks, '续跑回复');
    consumeControl.result = { content: '续跑回复', aborted: false, paused: false, failed: false };
    // 模拟 answerQuestion 转存的多题快照：Q1 已答 + Q2 跳过（无 answer 字段 = 未答归一）
    mocks.loop.takeAnsweredAsk.mockReturnValue([
      { slot: 'ask', askCallId: 'call-1', question: 'Q1？', options: ['a', 'b'], answer: '选 a' },
      { slot: 'ask', askCallId: 'call-2', question: 'Q2？' },
    ]);

    await collectGen(
      new SeedOrchestrator(deps).runResume('选 a', new AbortController().signal, 'question-answer'),
    );
    await new Promise((r) => setTimeout(r, 0));

    // 一次 appendUser 携整组草稿（单次 save 原子落 N 条，无双记录窗口）；
    // 变异锚：回退「取首问单条落盘」⇒ group 消失/长度回 1 ⇒ 本用例红在判据上
    expect(mocks.history.appendUser).toHaveBeenCalledTimes(1);
    const call = mocks.history.appendUser.mock.calls[0]!;
    expect(call[0]).toBe('选 a');
    expect(call[2]).toMatchObject({
      interactive: true,
      group: [
        // ADR-043：题身份随行（内核工具调用 id），运行时行与盘面行同一 id ⇒ 去重可配对
        {
          content: '选 a',
          kind: 'question-answer',
          id: 'call-1',
          question: 'Q1？',
          options: ['a', 'b'],
        },
        {
          content: LOOP_CONSTANTS.ASK_ABORTED_RESULT,
          kind: 'unanswered',
          id: 'call-2',
          question: 'Q2？',
        },
      ],
    });
  });

  it('runResume timeout：快照逐题落 timeout 记录（每题带各自 question/options）', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubContinue(mocks, '续跑回复');
    consumeControl.result = { content: '续跑回复', aborted: false, paused: false, failed: false };
    // 模拟 cancelAsk 转存的多题快照：整批未答（无 answer 字段）
    mocks.loop.takeAnsweredAsk.mockReturnValue([
      { slot: 'ask', askCallId: 'tc-1', question: 'Q1？', options: ['a', 'b'] },
      { slot: 'ask', askCallId: 'tc-2', question: 'Q2？' },
    ]);

    await collectGen(
      new SeedOrchestrator(deps).runResume(undefined, new AbortController().signal, 'timeout'),
    );
    await new Promise((r) => setTimeout(r, 0));

    const call = mocks.history.appendUser.mock.calls[0]!;
    expect(call[0]).toBe(ASK_TIMEOUT_NOTICE);
    expect(call[2]).toMatchObject({
      interactive: true,
      group: [
        {
          content: ASK_TIMEOUT_NOTICE,
          kind: 'timeout',
          id: 'tc-1',
          question: 'Q1？',
          options: ['a', 'b'],
        },
        { content: ASK_TIMEOUT_NOTICE, kind: 'timeout', id: 'tc-2', question: 'Q2？' },
      ],
    });
    // 盘上清理不在此处：清盘是 MessageHistory.appendUser 在同一次 save 内的事（见其 askConsumed）
  });

  it('全 blocked 时提问超时：先落 timeout，再保存阻塞提示并正常 done，不调用 LLM', async () => {
    const { mocks, deps } = createHarness();
    mocks.sessionManager.isPlanAllBlocked.mockReturnValue(true);
    mocks.loop.takeAnsweredAsk.mockReturnValue([
      { slot: 'ask', askCallId: 'tc-blocked', question: 'Q1？' },
    ]);

    const { chunks } = await collectGen(
      new SeedOrchestrator(deps).runResume(undefined, new AbortController().signal, 'timeout'),
    );

    expect(mocks.history.appendUser).toHaveBeenCalledTimes(1);
    expect(mocks.history.appendUser.mock.calls[0]?.[2]).toMatchObject({
      interactive: true,
      group: [{ kind: 'timeout', question: 'Q1？' }],
    });
    expect(mocks.history.appendAssistant).toHaveBeenCalledTimes(1);
    expect(mocks.history.appendAssistant.mock.calls[0]?.[0]).toContain('全部处于阻塞');
    expect(mocks.loop.continueAfterPause).not.toHaveBeenCalled();
    expect(chunks.at(-1)).toEqual({ type: 'done' });
    expect(mocks.roundSummaryGenerator.generate).not.toHaveBeenCalled();
  });

  it('runResume timeout 遇交互归属拒绝（轮缺失）：中止续跑并给用户 error chunk，不进入 act', async () => {
    const { mocks, deps } = createHarness();
    // timeout 快照存在（说明宿主确实发起了超时续跑），但盘上目标轮已不存在
    mocks.loop.takeAnsweredAsk.mockReturnValue([
      { slot: 'ask', askCallId: 'tc-1', question: 'Q1？', options: ['a', 'b'] },
    ]);
    mocks.history.appendUser.mockResolvedValue('round-missing');

    const { chunks } = await collectGen(
      new SeedOrchestrator(deps).runResume(undefined, new AbortController().signal, 'timeout'),
    );

    // ③ 用户侧收到明确提示：走 error chunk（宿主既有上屏通道），文案点明「中止 + 原因」
    expect(chunks).toContainEqual(
      expect.objectContaining({ type: 'error', message: expect.stringContaining('续跑已中止') }),
    );
    // 不继续 act：否则回答可见却无法落盘（appendAssistant 同 fail-closed），用户会误以为成功
    expect(mocks.loop.continueAfterPause).not.toHaveBeenCalled();
    expect(mocks.roundSummaryGenerator.generate).not.toHaveBeenCalled();
  });

  it('runResume 提问类 kind 但未取到快照 ⇒ 输入仍按原样归档（不因缺快照而丢用户输入）', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubContinue(mocks, '续跑回复');
    consumeControl.result = { content: '续跑回复', aborted: false, paused: false, failed: false };
    // 快照已被前次取空（同轮二次 runResume）：kind 仍标 question-answer，但无 group 可展开。
    // 判据 = 用户输入不因此丢失（降级为单条归档），且**不伪造**一个空的 group。

    await collectGen(
      new SeedOrchestrator(deps).runResume('补充', new AbortController().signal, 'question-answer'),
    );
    await new Promise((r) => setTimeout(r, 0));

    // 变异锚：无快照时改成 return（不落档）⇒ 本例红在 appendUser 调用次数上；
    // 或改成 always group: [] ⇒ 红在 group 为 undefined 上
    expect(mocks.history.appendUser).toHaveBeenCalledTimes(1);
    const call = mocks.history.appendUser.mock.calls[0]!;
    expect(call[0]).toBe('补充');
    expect(call[2]).toMatchObject({ interactive: true, kind: 'question-answer' });
    expect(call[2]?.group).toBeUndefined();
  });

  // ── 形态② 兜底收尾 ─────────────────────────
  it('runChat 正常完成：act 触发「LLM 未显式 update 即收尾」兜底（摘要前 200 字作 planItemLog 摘要）', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubProcessUserInput(mocks, '完成回复');
    consumeControl.result = { content: '完成回复', aborted: false, paused: false, failed: false };

    await collectGen(new SeedOrchestrator(deps).runChat('输入', new AbortController().signal));
    await new Promise((r) => setTimeout(r, 0));

    // 正常收尾分支调用兜底（与助手消息入史同一路径）
    expect(mocks.sessionManager.concludeActivePlanItemIfPlanFullyReached).toHaveBeenCalledTimes(1);
    expect(mocks.sessionManager.concludeActivePlanItemIfPlanFullyReached).toHaveBeenCalledWith(
      '完成回复'.slice(0, 200),
    );
  });

  it('runChat 暂停轮：不触发兜底（现场保留供续跑）', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubProcessUserInput(mocks, '问题？');
    consumeControl.result = { content: '问题？', aborted: false, paused: true, failed: false };

    await collectGen(new SeedOrchestrator(deps).runChat('输入', new AbortController().signal));
    await new Promise((r) => setTimeout(r, 0));

    expect(mocks.sessionManager.concludeActivePlanItemIfPlanFullyReached).not.toHaveBeenCalled();
  });

  it('runChat 中断/失败轮：不触发兜底（与 appendInterrupted 同路径提前返回）', async () => {
    const { mocks, deps, consumeControl } = createHarness();
    stubProcessUserInput(mocks, '半截');
    consumeControl.result = { content: '半截', aborted: true, paused: false, failed: false };

    await collectGen(new SeedOrchestrator(deps).runChat('输入', new AbortController().signal));
    await new Promise((r) => setTimeout(r, 0));

    expect(mocks.sessionManager.concludeActivePlanItemIfPlanFullyReached).not.toHaveBeenCalled();
  });
});

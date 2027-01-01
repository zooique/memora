/**
 * 种子 turn 编排器 — 单 turn 动态 step 循环承载所有复杂度。
 *
 * 「如何串联一个 turn」全部收在此处，门面只做一行委托 + 生命周期守卫。
 * 宿主是插座——只调 runChat / runResume，内核自主决定 step 循环长度与任务表策略。
 * 复杂任务（task_table_write + 动态规划）在一个 turn 的 step 循环里自然生长，
 * 不拆成多 turn 编排。
 *
 * 两个显式命名入口（turn 只认 Trigger、不认来源）：
 *   - runChat   （对话 Trigger）   完整 turn：prepare → act(processUserInput) → reflect
 *   - runResume （续跑 Trigger）   act(continueAfterPause) → reflect（无 prepare）
 */

import type { AgentChunk } from '@/agent/types.js';
import type { InteractiveInputKind, Round } from '@/memory/roundStore.js';
import type { ImageRef } from '@/llm/provider.js';
import { LOOP_CONSTANTS } from '@/agent/constants.js';
import { logger } from '@/logging/logger.js';
import { isTimeoutAbortSignal } from '@/utils/errors.js';
import { resolveActiveStrategy } from '@/role-pack/strategyResolver.js';
import { type StreamConsumeResult, type SeedDeps, type SeedParts } from './types.js';
import { SeedPrepare, refreshTurnAssembly } from './prepare.js';
import { resolveSummary, resolveSummaryFocus } from '@/role-pack/strategyResolver.js';
import { TRACE_SPANS, NOOP_TRACER } from '@/agent/tracer.js';

/**
 * ask_user 提问超时未答的交互记录正文：
 * 宿主计时超时 → cancelAsk（tool result 注入 [ASK_ABORTED]）+ resumeExecution('timeout')
 * → 本常量作为该交互输入的 content 落盘（重放渲染「问 + 未回答」行的正文）。
 * 宿主侧镜像同文案 post 给 webview 即时渲染（运行时 = 重放同构），改此须同步
 * 宿主 `askCoordinator.ts` 的 `ASK_TIMEOUT_NOTICE` 镜像。
 *
 * **一个字符串服务两个语境**（渲染气泡给用户看 + 作 user 消息进模型上下文），故措辞必须
 * 两端都成立：前半句陈述事实（用户可见），后半句给出代选指令（模型可见，同时让用户知道
 * 助手会交代它替自己选了什么）。
 *
 * **为什么要显式要求「代选 + 声明」**（生产实证 round-1791449684099）：旧文案只说「已自动
 * 继续」，模型据此**暗中**替用户决策——写完第 4 章后直接写死「下一步默认开工第 5 章」，
 * 全程未声明这是它代选的，用户回来只看到既定事实，无从否决。代选本身是既定保底语义
 * （ask 超时自动继续，与 confirm 超时自动拒绝**刻意不同**——详见 `askCoordinator.ts` 的
 * `ASK_TIMEOUT_MS` 与 `confirmCoordinator.ts` 的 `CONFIRM_TIMEOUT_MS` 注释，勿统一），本常量补的是**可观测性**：代选必须说出来，且交代理由，用户回来看得见、
 * 改得动。
 */
export const ASK_TIMEOUT_NOTICE =
  '用户未在时限内回答，已自动继续——请从上面的选项里选一项你推荐的方案继续推进，并在答复中说明这是你代选的及理由；不可逆操作仍需向我确认';

/**
 * 种子 turn 编排器
 *
 * 聚合回答前/中/后三阶段，提供 turn 编排的全部入口（runChat/runResume）。
 * prepare / act / reflect 各自可测；编排语义只在 orchestrator 唯一实现。
 * turn 结束即流结束 + done 消息——不对外产出 handoff chunk。
 */
export class SeedOrchestrator {
  /** 依赖注入（门面稳定能力窄面） */
  private readonly deps: SeedDeps;
  /** 回答前（装配上下文 + 召回 + 技能 + 用户消息入史） */
  private readonly prepare: SeedPrepare;

  constructor(deps: SeedDeps) {
    this.deps = deps;
    this.prepare = new SeedPrepare(deps);
  }

  /**
   * 对话路径完整 turn：回答前 → 回答中(processUserInput) → 回答后。
   * 所有复杂度（含 LLM 动态建任务表）在一个 turn 的 step 循环里承载。
   * turn 结束即流结束 + done 消息，不再产出 handoff chunk。
   *
   * @param input 用户输入
   * @param signal 中止信号
   * @param opts 输入来源标记（origin）、发送者名称（senderName）与派发归属（dispatchedBy）；不传 = 历史行为
   * @yields AgentChunk 事件流（thinking / 透传 loop 执行流 chunk）
   */
  async *runChat(
    input: string,
    signal: AbortSignal,
    attachments?: readonly ImageRef[],
    opts?: {
      origin?: Round['origin'];
      senderName?: string;
      dispatchedBy?: Round['dispatchedBy'];
    },
  ): AsyncGenerator<AgentChunk, void, unknown> {
    // 回答前：装配上下文 + 召回记忆
    const prepared = yield* this.prepare.run(input, signal, attachments, opts);
    if (prepared.aborted) {
      yield {
        type: 'aborted',
        reason: isTimeoutAbortSignal(signal)
          ? 'LLM request timed out (no response)'
          : this.abortedReasonByUser(),
        stopReason: isTimeoutAbortSignal(signal) ? 'timeout' : 'user',
      };
      return;
    }

    // 回答中：消费 loop.processUserInput 执行流
    const produce = () =>
      this.deps
        .getParts()
        .loop.processUserInput(
          input,
          signal,
          this.deps.getParts().loop.getCurrentRoundId(),
          attachments,
        );
    const acted = yield* this.act(produce, signal);
    if (acted.failed || acted.aborted || acted.paused) return;

    // 回答后：摘要
    this.backgroundReflect(input, acted.content);
  }

  /**
   * 续跑路径 turn：回答中(continueAfterPause) → 回答后。无回答前。
   *
   * 续跑是已在暂停点保留上下文的继续执行，故不重新装配上下文——差异源于 Trigger 的续跑语义，收在编排器内。
   *
   * 问答闭环归属：交互输入不分配新 roundId——续跑延续 prepare 分配的 turn 节点
   * roundId（loop.currentRoundId），appendUser 以交互归属（interactive）追加到该轮
   * interactiveInputs，round 记录不因交互输入分裂。
   *
   * @param input 可选补充输入（空=续跑原路径；有=注入修正后续轮，同一 turn 节点内）
   * @param signal 中止信号
   * @param kind 交互输入类型（question-answer=主动提问回答；supplement=暂停后补充，默认）
   * @yields AgentChunk 事件流
   */
  async *runResume(
    input: string | undefined,
    signal: AbortSignal,
    kind: InteractiveInputKind = 'supplement',
  ): AsyncGenerator<AgentChunk, void, unknown> {
    const parts = this.deps.getParts();
    // 会议装配视角 + 常驻规则：续跑与 prepare 开头**走同一组合函数**（refreshTurnAssembly）——
    // 续跑不重装配上下文，但每轮的系统前缀都要重建：跨重启续跑时 roundAssemblyRole 已复位为 null，
    // 不刷新会以组长前缀回答组员任务项（loop 迭代内经 getTaskTable→applyActivePlanItemAssembly 的刷新
    // 晚于 buildChatOptions，首迭代仍有一轮窗口）；常驻规则同理必须在本轮读盘后注入，不许沿用旧缓存。
    // active 任务项谓词只在组合函数里出现一次——入口再抄一份 = 双份判据漂移且无测试会红。
    await refreshTurnAssembly(this.deps, input);

    // 交互输入归属当前 turn 节点（SSOT：roundId 唯一锚点=prepare appendUser 的 head roundId，
    // 不重新 alloc——turn 不在交互输入处分裂）。空 roundId 时 fallback alloc。
    // timeout：ask 超时未答无用户文本——仍落「未回答」交互记录（content =
    // ASK_TIMEOUT_NOTICE），宿主在 resume 前已 cancelAsk 转存提问快照，此处取走逐题落盘。
    const isTimedOutAsk = kind === 'timeout';
    const content = isTimedOutAsk ? ASK_TIMEOUT_NOTICE : input?.trim();
    if (content) {
      const closureRoundId = parts.loop.getCurrentRoundId() || parts.loop.allocRoundId();
      parts.loop.setCurrentRoundId(closureRoundId);
      // 取走已作答提问快照（answerQuestion/cancelAsk 转存），随作答/超时记录整组落盘。
      // ASK-MULTI-Q-1：整组**逐题展开**（Q1..N 每题一条，与崩溃收场转化 appendInterrupted
      // 同宽，question/options 逐题随行）。形态与 LLM
      // 实际收到的 tool result 同构：[ASK_ANSWER] ↔ question-answer + 各自答案；
      // [ASK_ABORTED]（批次内跳过题）↔ unanswered + ASK_ABORTED_RESULT 占位；
      // 超时整批 ↔ timeout + ASK_TIMEOUT_NOTICE。supplement（无快照来源）不取。
      const answeredAsk =
        kind === 'question-answer' || isTimedOutAsk ? parts.loop.takeAnsweredAsk() : undefined;
      // 盘上 pendingAsk 的清除不在此处、也不需在此处：`MessageHistory.appendUser` 会把答案组与
      // 清除写在**同一次 save** 内（见其 askConsumed 判据），二者之间无中间态；收场侧另有
      // appendAssistant / appendInterrupted 兜底。**勿在此加提前清盘层**——此刻答案尚未落盘
      // （tool 消息只在进程内 loop.messages），提前清只会抹掉崩溃后那条诚实的 unanswered 记录。
      const askGroup = answeredAsk?.length
        ? answeredAsk.map((entry) => {
            // ADR-043：题身份单点装配（三形态共用，不自造、不三写）。
            // 宿主运行时行与盘面行取同一 id ⇒ 去重可配对；并列写法改一处漏两处且编译器不报警。
            const identity = entry.askCallId ? { id: entry.askCallId } : {};
            if (isTimedOutAsk) {
              return {
                content,
                kind: 'timeout' as const,
                ...identity,
                question: entry.question,
                options: entry.options,
              };
            }
            // answerQuestion 出生时已归一：无 answer 字段 = 该题未答（空串同义）
            if (entry.answer === undefined) {
              return {
                content: LOOP_CONSTANTS.ASK_ABORTED_RESULT,
                kind: 'unanswered' as const,
                ...identity,
                question: entry.question,
                options: entry.options,
              };
            }
            return {
              content: entry.answer,
              kind: 'question-answer' as const,
              ...identity,
              question: entry.question,
              options: entry.options,
            };
          })
        : undefined;
      try {
        const outcome = await parts.history.appendUser(content, closureRoundId, {
          interactive: true,
          ...(askGroup ? { group: askGroup } : { kind }),
        });
        // 🔴 fail-closed 拒绝的**可见后果**（FAKE-ROUND-TIMEOUT-1）：交互归属要求目标轮已存在，
        // 轮缺失 = 本轮已被删除/清理（或身份错位），续跑的任何内容都无法落盘。
        // 走 error chunk（宿主既有分支：即时上屏 + 落 processEvents），不新造 notice 机制；
        // 也不继续 loop.continueAfterPause——否则回答可见却无法持久化（appendAssistant 同 fail-closed），
        // 用户会以为这轮成功了。宁可当场明示失败，不静默吞掉。
        if (outcome === 'round-missing') {
          yield {
            type: 'error',
            message:
              '续跑已中止：本轮历史记录不存在（可能已被删除或清理），回答无法落盘。请重新发起对话。',
            category: 'unknown',
          };
          return;
        }
      } catch (err) {
        logger.warn({ err }, '续跑用户回答历史写入失败');
      }
    }
    // 全 blocked 短路必须排在交互记录落盘之后：提问超时/跳过虽然 input 为空，
    // 仍须保存整组记录、清 pendingAsk 并正常完成轮次，不能直接 done 留下 pending 孤儿。
    // 有新增输入、自主步骤或非全 blocked 时仍唤醒 LLM；全 done / 无计划不拦。
    if (!input && parts.sessionManager?.isPlanAllBlocked() && !parts.loop.isInAutonomousStep) {
      const content = '计划任务项当前全部处于阻塞状态，无法自动推进。请提供新指令或修改计划';
      const roundId = parts.loop.getCurrentRoundId();
      try {
        await parts.history.appendAssistant(content, roundId);
      } catch (err) {
        logger.warn({ err }, 'blocked 提示的助手消息写入失败');
      }
      yield { type: 'text', content };
      yield { type: 'done' };
      return;
    }

    // 回答中：消费 loop.continueAfterPause 执行流
    const produce = () => parts.loop.continueAfterPause(input, signal);
    const acted = yield* this.act(produce, signal);
    if (acted.failed || acted.aborted || acted.paused) return;

    // 续跑正常完成：摘要
    this.backgroundReflect(input ?? '', acted.content);
  }

  /**
   * 回答后统一 fire-and-forget 封装：非阻塞生成轮次摘要，失败仅记日志。
   * @param input 用户输入（摘要输入侧）
   * @param assistantContent 助手回答（摘要输出侧）
   */
  private backgroundReflect(input: string, assistantContent: string): void {
    // 排队期间可能开始下一轮或切换会话：身份必须在**调度时**快照，不能等任务执行时再读当前值。
    const parts = this.deps.getParts();
    const roundId = parts.loop.getCurrentRoundId();
    const sessionName = parts.history.currentSessionName;
    // 后台槽位调度器归属本 Agent 实例（SeedDeps 注入）——摘要 fire-and-forget 不阻塞回答返回
    this.deps.backgroundTasks.schedule('round-summary', () =>
      this.reflect(input, assistantContent, roundId, sessionName),
    );
  }

  /** 回答中：消费 produce() 生成的 loop 执行流，统一尾处理。
   * chat/resume 路径共用（驱动不同 loop 入口），非正常收场/追加助手消息尾处理收在此。
   * @param produce 生成 loop 执行流的闭包
   * @param signal 中止信号（透传 consumeExecutionStream 区分真取消 vs 连接中断）
   */
  private async *act(
    produce: () => AsyncGenerator<AgentChunk, void, unknown>,
    signal?: AbortSignal,
  ): AsyncGenerator<AgentChunk, StreamConsumeResult, unknown> {
    // 流消费统一收口于门面的 consumeExecutionStream（对话/事件/续跑共用同构实现）
    const streamResult = yield* this.deps.consumeExecutionStream(produce(), signal);

    // ── 非正常收场统一收口（SSOT）────────────────────────────────────────
    // 中断（用户取消/超时）与失败（LLM/网络错误、交付失败）都属「本轮未正常完成」，但终态
    // 不再并轨：`aborted` → `appendInterrupted` 落 `status:'interrupted'`；`failed`（且非
    // aborted）→ `appendFailed` 落 `status:'error'`。裁决见 `memory/roundStore.ts` 的
    // RoundStatus 文档：中断是「被叫停」，失败是「运行出错」，宿主据此分别显示已停止/失败。
    // 两者均保留 processEvents 原始现场、状态诚实区分（防「假性 complete 吞现场」）。
    //
    // 无产出分支也必须走本原语收场：failed 直接 return 或 aborted 仅有产出才写史，都会在
    // 无产出时留下未收场的 pending 孤儿轮——运行期无人收尾，只能等宿主重启由
    // chatPanel.upgradeInterruptedRounds 打捞升级（真实故障：LLM 4xx 中断的长任务轮）。
    // 两种收场都覆盖有产出 / 无产出：有产出 → 写 assistantMessage + 标记；无产出 →
    // 不写 assistantMessage，仍按终态收场。
    if (streamResult.aborted || streamResult.failed) {
      const parts = this.deps.getParts();
      const roundId = parts.loop.getCurrentRoundId();
      try {
        if (streamResult.aborted) {
          // 中断标记默认文案与 loop 统一走 LOOP_CONSTANTS（SSOT），避免宿主未注入 messages 时两处降级不一致
          const interruptedMark =
            this.deps.messages?.interrupted ?? LOOP_CONSTANTS.DEFAULT_INTERRUPTED_MARK;
          await parts.history.appendInterrupted(roundId, {
            content: streamResult.content,
            interruptedMark,
          });
        } else {
          await parts.history.appendFailed(roundId, { content: streamResult.content });
        }
      } catch (err) {
        logger.warn({ err, aborted: streamResult.aborted }, '非正常收场轮历史写入失败');
      }
      return {
        content: streamResult.content,
        aborted: streamResult.aborted,
        paused: false,
        failed: streamResult.failed,
      } satisfies StreamConsumeResult;
    }

    const assistantContent = streamResult.content;
    const history = this.deps.getParts().history;
    const loop = this.deps.getParts().loop;

    // 正常完成：助手消息写历史（失败仅记日志，不阻断回答后）
    try {
      const roundId = loop.getCurrentRoundId();
      if (streamResult.paused) {
        await history.appendAssistant(assistantContent, roundId, { settle: false });
      } else {
        await history.appendAssistant(assistantContent, roundId);
      }
    } catch (err) {
      logger.warn({ err }, '助手消息历史写入失败');
    }

    // 暂停挂起轮：本轮无摘要/无归档动作，不产出归档指示（避免 UI 暂停态被 "archiving" 覆盖）
    if (streamResult.paused) {
      return streamResult satisfies StreamConsumeResult;
    }

    // 形态② 兜底收尾：「LLM 未显式 update 即收尾」——turn 正常
    // 完成（非暂停/中断/失败）且计划已「全部到达」（无 pending 任务项）时，闭合当前 active 任务项，
    // 使计划达到全 done（仍可能残留改为 blocked 的任务项，交由 turn 结束兜底清理）；真实多轮任务
    // （仍有 pending）不受影响。
    this.deps
      .getParts()
      .sessionManager?.concludeActivePlanItemIfPlanFullyReached(assistantContent.slice(0, 200));

    yield { type: 'thinking', phase: 'archiving' };
    return streamResult satisfies StreamConsumeResult;
  }

  /** 回答后普通摘要：round-summary fire-and-forget，进后台收口 */
  private async reflect(
    input: string,
    assistantContent: string,
    roundId: string,
    sessionName: string,
  ): Promise<void> {
    await this.runSummary(input, assistantContent, TRACE_SPANS.POST_PROCESS, roundId, sessionName);
  }

  /** 摘要生成统一委托：铺 span + 收敛 round-summary（记忆即摘要单轨），策略门控开才生成 */
  private async runSummary(
    input: string,
    assistantContent: string,
    spanName: string,
    roundId: string,
    sessionName: string,
  ): Promise<void> {
    const tracer = this.deps.tracer ?? NOOP_TRACER;
    const span = tracer.startSpan(spanName, { archiveMode: this.deps.archiveMode() });
    try {
      const { history, roundSummaryGenerator, rolePackManager } = this.deps.getParts() as SeedParts;

      // reflect.summary='off' 或 generator 不存在 → 无摘要，直接 emit 让宿主解锁 UI
      const summaryOn =
        !!roundSummaryGenerator &&
        resolveSummary(resolveActiveStrategy(rolePackManager, this.deps.strategyOverride)) === 'on';

      if (summaryOn) {
        try {
          // 提炼视角：激活角色包 prepare.summaryFocus → 注入摘要生成（无则通用归纳框架）
          const summaryFocus = resolveSummaryFocus(
            resolveActiveStrategy(rolePackManager, this.deps.strategyOverride),
          );
          const summaryPromise = roundSummaryGenerator.generate(
            input,
            assistantContent,
            roundId,
            sessionName,
            summaryFocus,
          );
          history.registerPendingArchive(summaryPromise);
          // 摘要完成后 emit roundSummaryGenerated → 宿主据此解锁 UI（删除/分叉按钮解禁）
          // 关键：不能等 await——runSummary 是后台 fire-and-forget，不能把 chat() generator
          // 的收尾阻塞在摘要 LLM 调用上。用 .then/.catch 非阻塞挂起回调。
          summaryPromise.then(
            () => this.deps.emit?.('roundSummaryGenerated', { roundId, success: true }),
            () => this.deps.emit?.('roundSummaryGenerated', { roundId, success: false }),
          );
        } catch (err) {
          logger.warn({ err }, '轮次摘要生成初始化失败');
          this.deps.emit?.('roundSummaryGenerated', { roundId, success: false });
        }
      } else {
        // 摘要关闭 → 无后台任务需等待，直接 emit 让宿主解锁
        this.deps.emit?.('roundSummaryGenerated', { roundId, success: true });
      }
    } finally {
      span.end();
    }
  }

  /**
   * 用户中断原因文案（SSOT：优先宿主注入，回退内置默认）
   * @returns 中断原因文案
   */
  private abortedReasonByUser(): string {
    return this.deps.messages?.abortedByUser ?? 'User cancelled the conversation';
  }
}

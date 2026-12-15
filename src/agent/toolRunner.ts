/**
 * 工具执行器（ToolRunner）— 从 AgentLoop 抽出的「单工具执行」独立单元
 *
 * 承载一个工具的完整生命周期：执行前检查（两层闸门）→ 并发/中断竞争执行 → 异常转结构化错误串。
 * 状态独立（不触碰 loop 工作记忆 / 指标 / 自主步标志），输入工具调用元素、输出结构化
 * ToolOutcome（status 为判据面真源）并触发 onToolExecuted，故可独立单测。
 * loop 的 executeToolCalls 做批量编排与执行前判定：护栏拦截 / 台账替身回显 / read_image 未暴露 /
 * compress_context 与 remember_intel 等 loop 自有通道就地产出 outcome，只有放行到执行的调用才委托本执行器。
 *
 * 依赖经 deps 注入（execute / allTools / preExecutionCheck / onToolExecuted / getStrategy / tracer），
 * 其中 getStrategy 每次执行读最新策略——setStrategy 的动态更新在此依然生效。
 */

import type { PreExecutionResult } from '@/agent/types.js';
import type { ToolDefinition } from '@/agent/toolExecutor.js';
import type { L2RuntimeStrategy } from '@/role-pack/types.js';
import type { ITracer } from '@/agent/tracer.js';
import { TRACE_SPANS } from '@/agent/tracer.js';
import { MemoraError, ToolErrorCode } from '@/utils/errors.js';
import { toError } from '@/utils/toError.js';
import { logger } from '@/logging/logger.js';
import {
  failedOutcome,
  failedOutcomeWithCode,
  okOutcome,
  blockedOutcome,
  type ToolOutcome,
  type BlockedReason,
} from '@/agent/managers/toolCallHelpers.js';

/** 工具调用元素契约（OpenAI 协议结构）——单一真源 llm/types.ToolCall（Message.toolCalls 同源） */
import type { ToolCall } from '@/llm/types.js';

/** 一次工具调用（LLM 输出的工具调用元素）——SSOT：形状真源在 llm/types.ToolCall（协议契约单一实现；re-export 保留本文件测试判据点） */
export type { ToolCall };

/** 执行前检查决策：单点聚合的多重顺序检查结果（denied 拒绝 / skip 幂等跳过 / execute 放行）。
 *  denied/skip 必带 blocked 原因（执行层闸门的「为什么挡下」，经 outcome 一并上报）。 */
type PreCheckDecision =
  | { kind: 'denied'; result: string; reason: BlockedReason }
  | { kind: 'skip'; result: string; reason: BlockedReason }
  | { kind: 'execute'; args: string };

/** 工具执行器依赖注入（loop 稳定的窄面；策略动态经 getStrategy 读取） */
export interface ToolRunnerDeps {
  /** 执行单个工具（loop 的 opts.toolExecutor）。
   *  第 3 参 emitOutcome：执行器按调用独立产出原生 outcome 的通道（见 toolExecutor.execute）
   *  第 4 参 toolCallId：本次工具调用唯一 ID（web_search 证据配对通道，透传至 toolExecutor.execute）
   *  第 5 参 signal：turn 中止信号（TOOL-ABORT-KILL-1）——子进程执行面据此先杀进程树再返回 */
  execute: (
    name: string,
    args: string,
    emitOutcome?: (outcome: ToolOutcome) => void,
    toolCallId?: string,
    signal?: AbortSignal,
  ) => Promise<string>;
  /**
   * 全部工具定义提供者（内置 + 自定义；只读闸查 readonly 标记，与暴露面无关）
   *
   * 🔴 必须是**惰性函数**而非数组快照：自定义工具可在 AgentLoop 构造后经 registerTool
   * 动态注入（宿主 MCP 工具注册就是此路径）。传快照会让「闸声称覆盖全部工具」在注册后
   * 变成假话——闸查不到新工具 ⇒ 只读模式放行未声明 readonly 的写工具（安全洞）。
   * 每次判定实时向真源取全量列表。
   */
  allTools?: () => readonly ToolDefinition[];
  /** 宿主执行前检查（拒绝 / 跳过 / 改写参数） */
  preExecutionCheck?: (name: string, args: string) => PreExecutionResult;
  /** 工具执行完成回调（outbox 幂等记录是否已执行） */
  onToolExecuted?: (name: string, args: string, result: string, ok: boolean) => void;
  /** 读最新 L2 策略（toolReadonly 随 setStrategy 动态生效） */
  getStrategy: () => L2RuntimeStrategy;
  /** 可观测性 Tracer */
  tracer: ITracer;
}

/**
 * 工具执行器：单工具执行单元（异常捕获转结构化错误串回传 LLM，不中断对话）。
 */
export class ToolRunner {
  constructor(private readonly deps: ToolRunnerDeps) {}

  /**
   * 执行单个工具（并行独立执行单元，无共享状态，可安全并发）。
   * @param tc 工具调用元素
   * @param signal 中止信号（与工具执行 race，signal 先 abort 返回 ABORTED 错误串）
   * @returns 结构化结果（`status` 为判据面唯一真源，`text` 为渲染面——判据切到 status 后
   *   编排层全部决策读 `status`，文本只喂 LLM / 渲染，不再参与成败判定）
   */
  async runOne(tc: ToolCall, signal?: AbortSignal): Promise<ToolOutcome> {
    // 工具执行 Span（并发时多个 span 时间重叠，tracer 可观测并发度）
    const span = this.deps.tracer.startSpan(TRACE_SPANS.TOOL_EXEC, {
      toolName: tc.function.name,
    });

    try {
      // 记录工具调用参数到 Span（可观测性增强：宿主可通过 span 详情看到每次工具调用的完整参数）
      span.setAttribute('args', tc.function.arguments);

      // 执行前检查：两层闸门输出三态决策（denied / skip / execute）
      const decision = this.applyPrechecks(tc);
      if (decision.kind === 'denied') {
        span.setAttribute('denied', true);
        // denied = 主动挡下（只读拒绝 / 宿主审批拒绝）⇒ blocked，原因随该闸门事实带出
        return blockedOutcome(decision.reason, decision.result);
      }
      if (decision.kind === 'skip') {
        span.setAttribute('skipped', true);
        // skip = outbox 幂等跳过（主动挡下）⇒ blocked（idempotent_skip）
        return blockedOutcome(decision.reason, decision.result);
      }

      // 每调用独立的原生 outcome 捕获器：执行器在返回字符串的同点按事实产出。
      let nativeOutcome: ToolOutcome | undefined;
      // raceToolWithSignal 兼容 signal 中断（每个调用独立 race，监听器无并发副作用）
      const result = await this.raceToolWithSignal(
        tc.function.name,
        decision.args,
        signal,
        (native) => {
          nativeOutcome = native;
        },
        // 工具调用唯一 ID 透传：web_search 执行时随证据一并留痕，供宿主唯一配对渲染
        tc.id,
      );
      // 失败事实一律由执行器在同点显式 emit（结构化产出，status 与 text 同源）；
      // 未 emit = 工具正常完成（裸文本含软降级说明与成功输出），runOne 统一兜底 ok——兜底不扫文本前缀。
      const outcome = nativeOutcome ?? okOutcome(result);
      // 通知上层工具执行完成（供 outbox 幂等模式记录是否已执行）；
      // ok 判据单点 = outcome.status（与文本派生/native 产出同源，无第二次独立判断）
      this.deps.onToolExecuted?.(
        tc.function.name,
        decision.args,
        outcome.text,
        outcome.status === 'ok',
      );

      // 记录工具执行结果摘要到 Span（可观测性增强：宿主可追踪每次工具调用的结果）
      span.setAttribute('result', outcome.text.slice(0, 200));
      span.setAttribute('ok', outcome.status === 'ok');
      return outcome;
    } catch (err) {
      // 捕获异常转为结构化错误串回传 LLM 自行调整策略，避免传播中断对话
      const e = toError(err);
      span.recordException(e);
      if (err instanceof MemoraError) {
        const code = err.errorCode ?? 'UNKNOWN';
        // 失败串末尾附带 suggestions（人读的「下一步」也要进 LLM 上下文）：
        // 若建议只在 `error.format()` 给宿主 UI、LLM 只收 title+detail——首击失败后
        // LLM 收不到「使用 list_dir 查看目录结构」这类确切指令，只能凭证据自己悟（多绕一次）。
        // 证据（siblingDirHint 清单）在 detail 内，本拼接补上命令式建议，双管齐下。
        // 错误码与文本前缀经 failedOutcomeWithCode **同源产出一次**：
        // 此前 `code` 算了却只拼进文本、结构化面被丢弃 ⇒ 重试分类（isRetryableToolError）
        // 只能回头解析前缀，正是 ToolOutcome 自述文档痛批的「判据与渲染耦合」反模式。
        const failed = failedOutcomeWithCode(
          code,
          `错误：${err.title}${err.detail ? ` — ${err.detail}` : ''}` +
            (err.suggestions.length > 0 ? ` 建议：${err.suggestions.join('；')}` : ''),
        );
        logger.warn(
          { tool: tc.function.name, errorCode: code, title: err.title },
          '工具执行失败，错误已回传给 LLM',
        );
        this.deps.onToolExecuted?.(tc.function.name, tc.function.arguments, failed.text, false);
        return failed;
      } else {
        // 非 MemoraError 归入 UNKNOWN；同样经带码构造器产出，前缀不手抄
        const failed = failedOutcomeWithCode('UNKNOWN', `错误：工具执行异常 — ${e.message}`);
        logger.error({ tool: tc.function.name, err }, '工具执行异常');
        this.deps.onToolExecuted?.(tc.function.name, tc.function.arguments, failed.text, false);
        return failed;
      }
    } finally {
      span.end();
    }
  }

  /**
   * 执行前检查：按顺序叠加两层闸门——只读 → 宿主 preExecutionCheck，任一命中提前返回。
   * （本执行器只叠加这两层；自定义工具的 confirmPolicy 审批闸由更内层 toolExecutor
   * 转 security 确认闸处理（'always' 经宿主确认回调、'audit' 自动放行仍落审计），不在本层叠加。）
   */
  private applyPrechecks(tc: ToolCall): PreCheckDecision {
    const name = tc.function.name;
    const args = tc.function.arguments;
    const strategy = this.deps.getStrategy();

    // ① 只读闸：toolReadonly='readonly' 阻止非只读工具
    //    判据查「全部工具定义」（内置 + 自定义），不查暴露面——白名单过滤只影响 LLM 可见性，
    //    不改变 readonly 语义覆盖面。未声明 readonly 的自定义工具按契约（缺省 false）被拒。
    if (strategy.toolReadonly === 'readonly') {
      const toolDef = this.deps.allTools?.().find((t) => t.name === name);
      if (toolDef && !toolDef.readonly) {
        logger.warn({ tool: name }, '工具只读模式：阻止写入工具执行');
        // 只读拦截前缀 [ERR:TOOL:READONLY_DENIED] 是独立登记标签（非 ToolErrorCode 枚举成员，
        // 见 toolFailurePrefixGuard TOOL_RESULT_TAGS）；denied 通道机器维度用 reason（readonly_denied）。
        return {
          kind: 'denied',
          result: `[ERR:TOOL:READONLY_DENIED] 工具 "${name}" 是写入操作，在只读模式下不可用`,
          reason: 'readonly_denied',
        };
      }
    }

    // ② 宿主 preExecutionCheck：拒绝 / 跳过 / 放行（可改写参数）
    const preCheck = this.deps.preExecutionCheck?.(name, args);
    if (preCheck?.denied) {
      const reason = preCheck.reason ?? '工具调用被拒绝';
      logger.warn({ tool: name, reason }, '工具调用被拒绝（执行前检查）');
      // 前缀经 failedOutcomeWithCode 由错误码派生（SSOT 单源出口），与 builtinToolHandlers 同口径；
      // PERMISSION_DENIED 不可重试，LLM 见后会调整策略而非重试。denied 通道机器维度仍用 reason。
      return {
        kind: 'denied',
        result: failedOutcomeWithCode(ToolErrorCode.PERMISSION_DENIED, reason).text,
        reason: 'permission_denied',
      };
    }
    if (preCheck?.skip) {
      const result =
        preCheck.previousResult ?? '[SKIP:TOOL:IDEMPOTENT] 工具已执行（outbox 模式跳过）';
      logger.debug(
        { tool: name, argsSignature: args.slice(0, 80) },
        '工具已执行，跳过（仅一次语义）',
      );
      return {
        kind: 'skip',
        result,
        // outbox 幂等跳过：idempotent_skip
        reason: 'idempotent_skip',
      };
    }

    // 放行：有改写参数则用改写后的执行（审计/参数改写）
    return { kind: 'execute', args: preCheck?.overrideArgs ?? args };
  }

  /**
   * 工具执行与 signal abort 竞争包裹。
   *
   * TOOL-ABORT-KILL-1 后的语义：signal **同时透传给 execute**，子进程执行面收到 abort
   * 会先杀进程树、再返回真实中断结果。故 abort 发生时不能像旧实现那样立刻夺回返回值
   * （那会让用户看到「已中止」时进程还在跑）——本函数先给 execute 一个结算宽限
   * （`ABORT_SETTLE_GRACE_MS`，略大于内核杀树确认上限 1.5s），让真实的「进程树已终止」
   * 结果优先胜出；仅当 execute 在宽限内仍未返回（进程内工具无法被杀）才由编排层兜底
   * 返回 [ERR:TOOL:ABORTED]。
   *
   * @param emitOutcome 原生 outcome 回调（透传给 execute；abort 兜底出口也经它显式 emit failed，
   *   保证 runOne 兜底（nativeOutcome ?? ok）读到中断事实而非误判 ok）
   * @param toolCallId 工具调用唯一 ID（透传给 execute，web_search 证据配对通道）
   */
  private async raceToolWithSignal(
    name: string,
    args: string,
    signal: AbortSignal | undefined,
    emitOutcome: (outcome: ToolOutcome) => void,
    toolCallId?: string,
  ): Promise<string> {
    const { execute } = this.deps;
    // 无 signal 时直接执行工具（保持原行为，测试场景常用）
    if (!signal) {
      return execute(name, args, emitOutcome, toolCallId, undefined);
    }

    // signal 已 abort：直接返回中断错误，不发起工具调用
    if (signal.aborted) {
      const abortedText = '[ERR:TOOL:ABORTED] 错误：工具执行被中断';
      // 中断 = 失败事实（执行被夺走），显式 emit 防兜底误判 ok
      emitOutcome(failedOutcome(abortedText));
      return abortedText;
    }

    // abort 监听：不立即 resolve，先给 execute 杀树的机会（见方法注释）；宽限计时器
    // 需在 race 结束后清掉，否则会留下一个悬挂定时器
    let onAbort: (() => void) | null = null;
    let graceTimer: NodeJS.Timeout | undefined;
    const abortPromise = new Promise<string>((resolve) => {
      onAbort = () => {
        const abortedText = '[ERR:TOOL:ABORTED] 错误：工具执行被中断';
        graceTimer = setTimeout(() => {
          // 中断兜底 = 失败事实（execute 仍未返回，结果丢弃），显式 emit 防兜底误判 ok
          emitOutcome(failedOutcome(abortedText));
          resolve(abortedText);
        }, ABORT_SETTLE_GRACE_MS);
        if (typeof graceTimer.unref === 'function') graceTimer.unref();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });

    // race 结束清理监听器与宽限计时器，避免并发工具调用累积残留资源
    // （{ once: true } 不保证未触发时被移除）。
    return Promise.race([
      execute(name, args, emitOutcome, toolCallId, signal),
      abortPromise,
    ]).finally(() => {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (graceTimer) clearTimeout(graceTimer);
    });
  }
}

/**
 * abort 后等待执行面自行结算的宽限（毫秒）。
 *
 * 为什么必须存在：子进程面（run_command / 项目脚本 / 技能脚本 / run_code）收到 signal
 * 后要跑一次 `taskkill /T /F`（实测 212–287ms）并等 close，才能保证「返回时进程已死」。
 * 若像旧实现那样 abort 即刻 resolve，就会出现「界面说已中止、后台进程还在写文件」——
 * 这正是 TOOL-ABORT-KILL-1 要消灭的缺陷。
 *
 * 1.8s > 内核杀树确认上限 1.5s，< 判据上限 2s：子进程面正常在 ~300ms 内返回真实结果；
 * 进程内工具（自定义 handler / 内置文件工具）无法被强杀，1.8s 后由本层兜底返回 ABORTED。
 */
const ABORT_SETTLE_GRACE_MS = 1_800;

/**
 * 骨架（会话控件）状态派生层 —— `SkeletonState` → UI 三态 → 按钮语义
 *
 * 设计源：docs/architecture/turn-runtime-render-ssot.md
 *
 * 职责边界：把 webview 侧散落的骨架自变量（会话三态 / 申请在途 / 输入内容）
 * **集中为一次纯函数派生**——本文件不读 DOM、不发消息、不碰内核，便于单测与变异验证。
 *
 * 真源：容器由 `turn_update.state`（完整 `TurnState`）直接赋值——`TurnState` 可赋值给
 * `SkeletonState`（投影子集，`Pick` 同族手法），派生链不依赖赋值来源。
 */

// TurnState 纯类型导入（仅编译期用，esbuild 剥离，不影响 browser bundle）
import type { TurnState, UiForm } from '../../shared/protocol.js';
// webview 侧本地化器（namespace 导入是守卫 ⑯ 的形态要求）
import * as l10n from '@vscode/l10n';

/**
 * 骨架可见的 turn 状态（`TurnState` 的**投影子集**）
 *
 * 为什么不用完整 `TurnState`：骨架只需要「在跑 / 在等 / 已收场」+「等的是什么」
 * +「申请是否在途」，**不需要 `roundId` / `RoundStatus`**。要求完整 `TurnState` 会逼调用方
 * 造假的 `roundId` 去满足类型——那是往容器里塞假事实（比缺字段更危险）。
 *
 * 与 `TurnState` 的关系 = 结构兼容投影（同 `RoundView` 对 `Round` 的 `Pick<>` 手法）：
 * `TurnState` 的每个分支都能赋值给这里的对应分支，故换源时**直接赋值即可**；
 * 该投影兼容性由 `webview/helpers/__tests__/turnUiState.test.ts` 的「契约守卫」用例逐分支赋值锁定（编译期 + 运行期双查）。
 */
export type SkeletonState =
  | { phase: 'idle' }
  | { phase: 'running' }
  | { phase: 'waiting'; reason: 'pause' | 'ask'; pausePending?: boolean }
  | { phase: 'settled' };

/**
 * `TurnState` → `SkeletonState` 投影（容器由此直接赋值）
 *
 * 剥掉骨架用不到的 `roundId` / `RoundStatus` / `questions`——`TurnState.running.roundId`
 * 可选（宿主流起始投影时未知）也不影响投影：骨架输出根本不消费它。
 * 本函数是**纯投影**：`turn_update.state` 本身就是完整状态快照，无前值、无副作用。
 */
export function skeletonFromTurnState(state: TurnState): SkeletonState {
  switch (state.phase) {
    case 'idle':
      return { phase: 'idle' };
    case 'running':
      return { phase: 'running' };
    case 'waiting':
      return { phase: 'waiting', reason: state.reason, pausePending: state.pausePending };
    case 'settled':
      return { phase: 'settled' };
  }
}

/**
 * 会话 UI 三态（骨架据此施加 DOM 按钮行为）
 *
 * - `thinking` —— 运行中：暂停按钮可用（申请在途时呈可反悔形态），发送按钮承担「停止」
 * - `paused`   —— 挂起（pause 与 ask 在三值态层同形）：发送按钮仍是硬停止；续跑键按
 *   `waiting.reason` 分叉（见 `deriveButtonSemantics`），并非一律「继续」
 * - `done`     —— 无进行中 turn：发送按钮恢复发送语义
 */
export type SessionUiState = 'thinking' | 'done' | 'paused';

/**
 * `SkeletonState` → 会话 UI 三态
 *
 * 🔴 **判据**：`waiting{pausePending:true}`（暂停申请在途）映射 **`thinking`**（不映射
 * `paused`）——用户申请了暂停但 step 边界未到，turn **仍在运行**：按钮只把「暂停」切成
 * 可反悔的「继续 ▶」，**发送按钮职责不变**（空输入仍是「停止生成」）。若误映射 `paused`，
 * 发送按钮文案会在申请在途窗口被改成挂起态文案（坑）。
 *
 * ask 也映射 `paused`：宿主对 ask 与 pause **同走** `pausedOnPurpose` 分支并同样发
 * `{ type: 'status', state: 'paused' }`（ask 走 `turn_update.state.waiting.ask` 渲染内联提问）。三值态只收
 * 「运行/挂起/收场」共性；ask 与 pause 的差异（续跑键职责）由 `deriveButtonSemantics`
 * 按 `waiting.reason` 分叉消费——内联提问块由 renderAskPhase 渲染，不属骨架矩阵。
 */
export function deriveSessionUiState(state: SkeletonState): SessionUiState {
  switch (state.phase) {
    case 'running':
      return 'thinking';
    case 'waiting':
      return state.pausePending ? 'thinking' : 'paused';
    case 'settled':
    case 'idle':
      return 'done';
  }
}

/**
 * `SkeletonState` → 「暂停申请在途」布尔量
 *
 * 只有 `waiting{reason:'pause', pausePending:true}`（申请已入队、step 边界未到）为真：
 * 内核已挂起（`waiting` 无 `pausePending`）或运行中都不算申请在途。
 */
export function derivePausePending(state: SkeletonState): boolean {
  return state.phase === 'waiting' && state.pausePending === true;
}

/** 按钮语义派生入参（webview 侧骨架自变量的只读快照） */
export interface ButtonSemanticsInput {
  /** 骨架状态真源——须给完整 `SkeletonState`（含 `waiting.reason`）：续跑键职责随 reason
   *  分叉，先折成三值态再传入会把该区分抹掉（ask 死键曾因此被宣告） */
  state: SkeletonState;
  /** 输入框是否有非空内容（决定发送按钮是「停止」还是「补充/发送」） */
  hasInput: boolean;
  /** 面板形态（缺省 `'self'`）：助手座位 = 微信心智模型——发送了就脱手，**没有运行时**。
   *  发送键恒为发送语义（空输入禁用、有输入排队），暂停键恒无职责；连发走 interjection
   *  排队（链路两形态共用）。自助保持原矩阵（运行时控制是自助会话的既有能力）。 */
  form?: UiForm;
  /**
   * ask 作答期快照（ASK-DOCK-1）：给定时 `waiting(ask)` 的发送键改派「记录本题 / 提交全部」，
   * **不再宣告硬停止**——停止出口移到复答条头部的「跳过本轮」，同一槽位不能再身兼二义。
   * 不给（缺省）= 旧行为，供未接复答条的环境（旧 bundle / 测试夹具）原样运行。
   */
  ask?: { allowsCustom: boolean; allAnswered: boolean };
}

/**
 * 会话按钮语义（**数据**，不直接操作 DOM——施加由调用方完成）
 *
 * `pause: null` 表示该按钮在本态无职责（隐藏）；**null 时不得写 icon/title/aria**，
 * 否则会把隐藏按钮的属性改成与可见态不一致的值（无意义的状态污染）。
 */
export interface ButtonSemantics {
  /** 暂停 / 继续按钮语义；null = 隐藏（`done` 态无职责；`waiting(ask)` 空输入无纯续跑能力，不宣告） */
  pause: { icon: 'pause' | 'play'; title: string; ariaLabel: string } | null;
  /** 发送按钮语义（`loading` = 呈现为停止方块） */
  send: { loading: boolean; title: string; ariaLabel: string; disabled: boolean };
  /**
   * 润色按钮可用态（POLISH-EMPTY-1）：**只由 `hasInput` 决定**（`disabled === !hasInput`），
   * 与 turn 状态（thinking / paused / done）无关。润色只改写待发送文本、不改变提交语义，
   * 运行时补充输入（interject / 续跑补充）同样需要润色，故不随运行态禁用。不另立阈值、
   * 不读 `composer_state`（那是宿主落定判据，拿来做 UI 态就是第二真源）。
   */
  polish: { disabled: boolean };
}

/**
 * 按钮语义矩阵：`SkeletonState × hasInput` → 语义数据
 *
 * 与 `syncButtonSemantics` 的 DOM 施加行为逐分支等价（该函数委托本矩阵输出；文案、
 * `loading`、`disabled` 三者均对齐），等价性由 `webview/__tests__/chatView.test.ts` 的
 * 按钮矩阵用例锁定。
 *
 * 续跑键宣告纪律：**按钮只宣告路由真实收下的意图**——`resume` 路由只收 pause，故
 * `waiting(ask)` 的续跑键**恒不渲染**：空输入无纯续跑能力（不回答的兜底 = ask 超时自动
 * 续跑，产品定案无「跳过提问」按钮）；有输入也无「发送补充并继续」能力——若不拦截，
 * 会直接开新轮，内核在新轮第一次迭代把在途提问整批作废（每题回填 `[ASK_ABORTED]` 占位），
 * 用户输入也就答非所问（一条文本无法定位到 N 题）。
 * 故提交当前由 webview `sendMessage` 与宿主 `sendInput` 双层拒收，答题唯一入口 = 内联提问卡。
 *
 * `disabled` 判据（发送键）：**只有 `done` + 空输入**才禁用——运行中（thinking/paused）无论有无输入
 * 都可用（有输入 = interject 排队 / 带补充续跑；ask 期按 `input.ask` 改派为「记录本题」
 * 或「提交全部」，本题仅可点选且未答满时禁用）。
 *
 * `polish.disabled` 判据：**恒等于 `!hasInput`**，不随 turn 状态分叉（运行中补充输入同样可润色）。
 */
export function deriveButtonSemantics(input: ButtonSemanticsInput): ButtonSemantics {
  const { state, hasInput } = input;
  const form: UiForm = input.form ?? 'self';
  const sessionUiState = deriveSessionUiState(state);
  const pausePending = derivePausePending(state);
  // 润色只看输入是否有内容（与 turn 状态无关）：运行中补充输入同样可润色，四分支统一取此值
  const polishDisabled = !hasInput;

  // 助手座位 = 微信心智模型（2026-11-16 用户拍板）：发送了就脱手，没有运行时。
  // 发送键恒为发送语义——空输入禁用（微信空消息不可发），有输入 = 排队（interjection
  // 链路两形态共用，thinking 态走「Send follow-up (queued)」路径）；暂停键恒无职责。
  // 挂起态在助手座位理论不可达（无 pause 入口），真出现也按发送语义兜底、不宣告硬停止。
  if (form === 'assistant') {
    return {
      pause: null,
      send: {
        loading: false,
        title: hasInput
          ? l10n.t('Send follow-up (queued until step boundary)')
          : l10n.t('Send (Enter)'),
        ariaLabel: hasInput ? l10n.t('Send follow-up') : l10n.t('Send'),
        disabled: !hasInput,
      },
      polish: { disabled: polishDisabled },
    };
  }

  if (sessionUiState === 'thinking') {
    return {
      // 暂停按钮在 running 相位**恒暴露**，不再由「暂停后能否无输入续跑」门控。
      //
      // 🔴 为什么撤掉该门控（ARCH-GAP-F1 真机 2026-10-19 实证）：宿主在流**启动前**采样
      // canContinueWithoutInput()（该方法后随内核 5.0.0 整删），此刻 isInAutonomousStep
      // 尚未置位、计划尚未建立 →
      // 恒为 false → 整轮隐藏暂停按钮；而流内没有重投影点，用户整个回合都无法暂停。
      // 撤除判据而非「补事件重投影」的原因：门控的价值（不宣告无收尾能力的意图）远小于
      // 代价（用户丧失中断能力），且判据的采样时机在架构上不可靠（状态在流内持续变化）。
      // 暂停请求本身由内核软暂停模型兜底：无在途计划时暂停即收场，不是错误路径。
      pause: pausePending
        ? {
            icon: 'play',
            title: l10n.t('Continue (click to cancel pause request)'),
            ariaLabel: l10n.t('Continue (cancel pause request)'),
          }
        : {
            icon: 'pause',
            title: l10n.t('Pause generation'),
            ariaLabel: l10n.t('Pause generation'),
          },
      send: hasInput
        ? {
            loading: false,
            title: l10n.t('Send follow-up (queued until step boundary)'),
            ariaLabel: l10n.t('Send follow-up'),
            disabled: false,
          }
        : {
            loading: true,
            title: l10n.t('Stop generating'),
            ariaLabel: l10n.t('Stop generating'),
            disabled: false,
          },
      polish: { disabled: polishDisabled },
    };
  }

  if (sessionUiState === 'paused') {
    // 纯续跑（空输入点续跑）仅 waiting(pause) 为真能力——waiting(ask) 的 resume 会被
    // handleInput 静默丢弃 → ask 期续跑键整体隐藏（null，applyButtonSemantics 不写 title/aria）
    const plainResume = state.phase === 'waiting' && state.reason === 'pause';
    // ask 期「有输入」同样不宣告：那会显示「发送补充并继续」，而实际提交走 answerQuestion
    // （只配第 1 题、其余 [ASK_ABORTED]）——标签与行为分裂，见函数头「续跑键宣告纪律」
    const askWaiting = state.phase === 'waiting' && state.reason === 'ask';
    // ASK-DOCK-1：作答期发送键回收为「记录 / 提交」——文本入口只有一个（底部输入框），
    // 点下去必须落在「记下这题的答案」上，而不是把在途提问整批作废（旧行为的直接后果）。
    // 停止能力不丢：复答条头部有「跳过本轮」（走 `{type:'stop'}`），职责分家、各占一个出口。
    if (askWaiting && input.ask) {
      const { allowsCustom, allAnswered } = input.ask;
      const canRecord = allowsCustom && hasInput;
      const canSubmit = allAnswered && !hasInput;
      return {
        pause: null,
        send: {
          loading: false,
          title: canRecord ? l10n.t('Record this answer') : l10n.t('Submit all answers'),
          ariaLabel: canRecord ? l10n.t('Record this answer') : l10n.t('Submit answers'),
          // 本题仅可点选 且 尚未全部答完 ⇒ 输入框无从记录、也无提交面：禁用（不改文案）
          disabled: !canRecord && !canSubmit,
        },
        polish: { disabled: polishDisabled },
      };
    }
    const showPause = !askWaiting && (hasInput || plainResume);
    return {
      // 已挂起：pause 按钮承担「继续」（有输入 = 带补充续跑；空输入 = 纯续跑，仅 pause 相位）
      pause: showPause
        ? {
            icon: 'play',
            title: hasInput ? l10n.t('Send follow-up and continue') : l10n.t('Continue generating'),
            ariaLabel: hasInput
              ? l10n.t('Send follow-up and continue')
              : l10n.t('Continue generating'),
          }
        : null,
      // 发送按钮在挂起态始终承担「硬停止」（丢弃检查点）
      send: {
        loading: true,
        title: l10n.t('Stop generating (discard checkpoint)'),
        ariaLabel: l10n.t('Stop generating'),
        disabled: false,
      },
      polish: { disabled: polishDisabled },
    };
  }

  return {
    pause: null,
    send: {
      loading: false,
      title: l10n.t('Send (Enter)'),
      ariaLabel: l10n.t('Send'),
      disabled: !hasInput,
    },
    polish: { disabled: polishDisabled },
  };
}

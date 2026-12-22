/**
 * 多视图广播器（HOSTED-SEAT-SESSION-1）
 *
 * 两个视图各绑一条会话：侧栏（主视图）绑「当前显示的工作会话」，助手窗（附加视图，编辑器页）
 * 绑「助手会话」。本器只做两件事：
 *   1. **按会话路由**——会话级消息只投给绑定该会话的视图，互不串台；
 *   2. **按视图取景**——助手窗只收气泡级消息，过程面消息在投递层丢弃（不落在源头，
 *      侧栏打开同一会话时仍是完整过程）。
 *
 * 三条纪律：
 * - **主视图由调用方显式传**：侧栏 `_view` 不进本器集合，即便测试直注 `_view` 也照样收消息。
 * - **绑定是现场读取**：`sessionId()` 是 getter 不是快照——助手会话可后建、指针可失效。
 * - **全局消息不受会话约束**：`post()` 不传目标 + `postRaw()` 都是全局广播（配置面 / 活跃度）。
 */
import type * as vscode from 'vscode';
import type { ExtensionToWebviewMessage } from '../../shared/protocol.js';
import {
  createWebviewLiveness,
  LIVENESS_PING_INTERVAL_MS,
  type LivenessRepairReason,
} from './webviewLiveness.js';
import { repairLogLine, repairNoticeText, type Translate } from './webviewRepairNotice.js';

/**
 * 会话级投递目标
 *
 * `primarySessionId` 由调用方现场给（侧栏当前会话），本器不读面板状态——
 * 纯 helper 只执行路由判据，不新造第二份「当前是谁」。
 */
export interface PostTarget {
  /** 这条消息属于哪条会话 */
  sessionId: string;
  /** 主视图（侧栏）此刻显示的会话；与 `sessionId` 相等才投主视图 */
  primarySessionId: string | undefined;
}

/**
 * 视图注册绑定
 *
 * 两个字段都是必需语义（默认值只在测试的省略路径上出现）：
 * - `sessionId`：该视图绑定哪条会话（每帧现读）；
 * - `bubbleOnly`：是否只收气泡级消息（助手窗 = true）。
 */
export interface ViewBinding {
  sessionId: () => string | undefined;
  bubbleOnly: boolean;
}

/**
 * 助手窗不投递的消息类型（过程面）
 *
 * 白名单式的反向表：只列**明确不属于对话气泡**的类型。新增过程面消息时在这里补一行，
 * 否则它会出现在助手窗——症状是「窗口里突然多出工具轨迹 / 任务看板」，没有编译错。
 * `process_event` 已覆盖 tool_start / tool_result / thought / diff 等全部过程事件。
 */
const BUBBLE_DENIED_TYPES: ReadonlySet<ExtensionToWebviewMessage['type']> = new Set([
  'process_event',
  'tool_pending',
  'step_boundary',
  'plan_update',
  'background_tasks',
  'context_occupancy',
  'injection_summary',
  'narrate_withdraw',
]);

/** 某次投递的失败形态（记账口径，判定失联时只认「主视图投递失败」这一档） */
export type DeliveryFailureKind = 'rejected' | 'false' | 'threw';

/**
 * 存活判定所需的调用方事实（WEBVIEW-RENDER-STALL-1）
 *
 * 本器只做「投递是否还有消费端」的判定与探针投递；**重建面板文档**是面板的事
 * （`render()` 会重出 HTML 骨架，与用户手动 Reload Webviews 同一条路径），故只回调不代劳。
 */
export interface LivenessHost {
  /**
   * 重建面板文档（新文档就绪会再调 `armLiveness`，回放随之补齐现场）
   *
   * 入参 = 判失联的证据档（`no-pong` / `delivery-failed`）：调用方据此落盘留痕，
   * 而不是只知道「要重建了」。
   */
  rebuild: (reason: LivenessRepairReason) => void;
  /**
   * 判失联时给用户的一句说明
   *
   * 说明**不能在重载前投**（旧文档正是没有消费端的那只），本器先寄存、下一次就绪再发
   * ⇒ 「自动重载」这件事对用户可见，不是静默改写。
   */
  notice: (reason: LivenessRepairReason) => string;
}

/** 广播器接口（便于测试注入替身，不绑定具体 Webview 实现） */
export interface ViewBroadcaster {
  /**
   * 注册一个附加视图（助手窗），返回注销句柄（视图销毁时调用）
   *
   * @param binding 省略 = 绑定「无会话」的中性视图（只收全局消息），供既有测试兼容
   */
  register(webview: vscode.Webview, binding?: Partial<ViewBinding>): vscode.Disposable;
  /**
   * 投递一条消息
   *
   * `target` 省略 = 全局广播（主视图 + 全部附加视图）；
   * 给定 = 会话级——主视图只在目标等于 `primarySessionId` 时收，附加视图只在目标等于
   * 自身 `sessionId()` 时收。
   */
  post(
    msg: ExtensionToWebviewMessage,
    primary: vscode.Webview | undefined,
    target?: PostTarget,
  ): void;
  /** 全局广播（跨会话信号，如 session_activity；语义与旧 postRaw 相同） */
  postRaw(msg: ExtensionToWebviewMessage, primary: vscode.Webview | undefined): void;
  /**
   * 只投主视图（侧栏），**不**扇出附加视图
   *
   * 唯一用途 = 下行存活探针：判据要回答「**这一只**视图还在不在消费下行」，附加视图
   * （助手窗）活着不能替它作证。业务消息一律用 `post`/`postRaw`，不要借本口绕过会话路由。
   * 失败照样进「主视图投递失败」这一档记账。
   */
  postPrimary(msg: ExtensionToWebviewMessage, primary: vscode.Webview | undefined): void;
  /**
   * 只投附加视图（助手窗的空态类消息：此时还没有会话 id 可路由）
   *
   * 仍走同一张气泡过滤表——它不是「绕过路由的旁路」，只是目标集合 = 附加视图。
   */
  postToExtras(msg: ExtensionToWebviewMessage): void;
  /** 某会话此刻是否有视图在显示（主视图不算，由调用方自己判） */
  hasSession(sessionId: string): boolean;
  /** 当前已注册附加视图数（测试断言用，不含 primary） */
  size(): number;
  /**
   * 起探针循环（webview 就绪时调用；幂等）
   *
   * 为什么由「就绪」而不是「视图解析」驱动：脚本没就绪时探针必然无回音，提前开表等于把
   * 正常启动判成失联。每次就绪都复位——重建后的新脚本重新计时，不吃上一个文档的旧账。
   * 探针只投 `view`，附加视图（助手窗）不参与本判据；可见性也现场读 `view.visible`
   * （隐藏脚本被 VS Code 挂起，对挂起的脚本判失联会自伤）。
   */
  armLiveness(view: vscode.WebviewView, host: LivenessHost): void;
  /** 撤探针循环（视图销毁时调用：定时器不随视图自动释放） */
  stopLiveness(): void;
  /** 收到 webview 存活回音（脚本真的读到并处理了那条探针） */
  onPong(): void;
}

/**
 * 创建一个广播器
 *
 * 本器不再持有「后台流闸」：会话级投递按目标路由后，后台流只会投给它自己的视图
 * （或无人接收），源头不再需要整批丢弃。
 *
 * 下行存活（`WEBVIEW-RENDER-STALL-1`）也归本器：`postMessage` 的投递结果与「有没有回音」
 * 是同一件事的两个观测面，分居两处就会各自漂移（旧实现 `void` 掉返回值 ⇒ 失败静默消失）。
 */
export function createViewBroadcaster(): ViewBroadcaster {
  /** 附加视图 → 绑定（Map 保序，便于按注册顺序投递） */
  const extras = new Map<vscode.Webview, ViewBinding>();
  /** 下行存活：状态机（判据）+ 循环句柄 + 目标视图 + 宿主钩子，全部本器自有（面板零裁决） */
  const liveness = createWebviewLiveness();
  let livenessTimer: ReturnType<typeof setInterval> | undefined;
  /** 本轮就绪的那只视图（附视图不参与判据；可见性现场读 `view.visible`） */
  let livenessView: vscode.WebviewView | undefined;
  let livenessHost: LivenessHost | undefined;
  /** 待补发的「已自动重载」说明（重载前投 = 投给没有消费端的那只，故寄到下一次就绪） */
  let pendingNotice: string | undefined;
  /** 失败日志节流（stdout 不许被一次雪崩式投递失败刷满） */
  let lastFailureLogAt = 0;
  /** 判失联 → 唯一动作：寄存说明 + 回调调用方重建文档（冷却与计数复位已在状态机内） */
  const requestRepair = (reason: LivenessRepairReason): void => {
    const host = livenessHost;
    if (!host) return;
    liveness.reset();
    console.warn(repairLogLine(reason));
    try {
      pendingNotice = host.notice(reason);
      host.rebuild(reason);
    } catch (repairError) {
      // 重建入口抛错不许把探针循环带崩（下一次 tick 仍要能继续判定）
      console.warn('Memora 面板自愈入口抛错', repairError);
    }
  };
  /** 推进一个探针周期：该做什么归纯状态机，怎么做（投递 / 重建）在这里 */
  const tickLiveness = (): void => {
    const view = livenessView;
    if (!view) return;
    // 不可见时脚本已被 VS Code 挂起：判失联即「收起面板就每分钟重载」的自伤
    if (!view.visible) {
      liveness.reset();
      return;
    }
    const action = liveness.tick(Date.now());
    if (action === 'ping') {
      deliver(
        view.webview,
        { type: 'webview_liveness', phase: 'ping', seq: liveness.pendingSeq() },
        false,
      );
      return;
    }
    if (action === 'repair') requestRepair('no-pong');
  };
  /**
   * 投递失败记账（本器是 `postMessage` 唯一出口，故失败事实只有这一处能观测）
   *
   * 分两档：别的视图（助手窗）失败只留日志；探针目标那只失败是硬证据，立刻走自愈
   * （不等探针轮次）。
   */
  const fail = (
    view: vscode.Webview,
    msg: ExtensionToWebviewMessage,
    kind: DeliveryFailureKind,
    err?: unknown,
  ): void => {
    const now = Date.now();
    if (now - lastFailureLogAt > 5_000) {
      lastFailureLogAt = now;
      console.warn(`Memora 下行投递失败（${kind} / ${msg.type}）：面板可能已销毁或持旧实例`, err);
    }
    const target = livenessView;
    if (!target || view !== target.webview) return;
    if (target.visible && liveness.onDeliveryFailure(now)) requestRepair('delivery-failed');
  };
  /** 投给一只视图（气泡过滤只作用于附加视图的气泡模式） */
  const deliver = (
    view: vscode.Webview,
    msg: ExtensionToWebviewMessage,
    bubbleOnly: boolean,
  ): void => {
    if (bubbleOnly && BUBBLE_DENIED_TYPES.has(msg.type)) return;
    // 投递结果**必须**接住：`postMessage` 解 false = 视图已销毁 / 非活跃，reject = 通道异常。
    // 两者旧实现都静默丢弃，正是 WEBVIEW-RENDER-STALL-1 的盲区（宿主侧零记录）。
    let pending: PromiseLike<boolean> | undefined;
    try {
      pending = view.postMessage(msg) as PromiseLike<boolean> | undefined;
    } catch (error) {
      fail(view, msg, 'threw', error);
      return;
    }
    if (!pending || typeof pending.then !== 'function') return;
    pending.then(
      (ok) => {
        if (ok === false) fail(view, msg, 'false');
      },
      (error: unknown) => fail(view, msg, 'rejected', error),
    );
  };
  /** 全局扇出：主视图 + 全部附加视图（同一 webview 去重） */
  const fanout = (msg: ExtensionToWebviewMessage, primary: vscode.Webview | undefined): void => {
    const seen = new Set<vscode.Webview>();
    if (primary) {
      deliver(primary, msg, false);
      seen.add(primary);
    }
    for (const [view, binding] of extras) {
      if (seen.has(view)) continue;
      deliver(view, msg, binding.bubbleOnly);
      seen.add(view);
    }
  };
  return {
    register(webview, binding) {
      extras.set(webview, {
        sessionId: binding?.sessionId ?? (() => undefined),
        bubbleOnly: binding?.bubbleOnly ?? false,
      });
      return {
        dispose: () => {
          extras.delete(webview);
        },
      };
    },
    post(msg, primary, target) {
      if (!target) {
        fanout(msg, primary);
        return;
      }
      const seen = new Set<vscode.Webview>();
      // 主视图：目标会话 = 侧栏当前会话才投（切走后不再串台）
      if (primary && target.primarySessionId === target.sessionId) {
        deliver(primary, msg, false);
        seen.add(primary);
      }
      for (const [view, binding] of extras) {
        if (seen.has(view)) continue;
        if (binding.sessionId() !== target.sessionId) continue;
        deliver(view, msg, binding.bubbleOnly);
        seen.add(view);
      }
    },
    postRaw(msg, primary) {
      fanout(msg, primary);
    },
    postPrimary(msg, primary) {
      if (primary) deliver(primary, msg, false);
    },
    postToExtras(msg) {
      for (const [view, binding] of extras) deliver(view, msg, binding.bubbleOnly);
    },
    hasSession(sessionId) {
      for (const binding of extras.values()) {
        if (binding.sessionId() === sessionId) return true;
      }
      return false;
    },
    size() {
      return extras.size;
    },
    armLiveness(view, host) {
      livenessView = view;
      livenessHost = host;
      liveness.reset();
      // 补发寄存的「已自动重载」说明：新文档就绪才可能投递（决定已做，说明随后）
      const notice = pendingNotice;
      pendingNotice = undefined;
      if (notice) deliver(view.webview, { type: 'notice', level: 'info', message: notice }, false);
      if (livenessTimer) return;
      livenessTimer = setInterval(tickLiveness, LIVENESS_PING_INTERVAL_MS);
    },
    stopLiveness() {
      if (livenessTimer) {
        clearInterval(livenessTimer);
        livenessTimer = undefined;
      }
      livenessView = undefined;
      livenessHost = undefined;
      liveness.reset();
    },
    onPong() {
      liveness.onPong();
    },
  };
}
/**
 * 面板侧起探针的一步式入口（`WEBVIEW-RENDER-STALL-1`）
 *
 * 存在的唯一理由：`chatPanel.ts` 有行数闸（只降不升），而起探针要拼一个四字段的钩子对象。
 * 判据不在这里——全部在 {@link ViewBroadcaster.armLiveness} 与纯状态机里。
 *
 * @param views 广播器
 * @param view 本次就绪的视图
 * @param rebuild 重建面板文档（与手动 Reload Webviews 同路径；入参是判失联的证据档）
 * @param t 翻译函数（宿主侧传 `vscode.l10n.t`）
 */
export function armPanelLiveness(
  views: ViewBroadcaster,
  view: vscode.WebviewView,
  rebuild: (reason: LivenessRepairReason) => void,
  t: Translate,
): void {
  views.armLiveness(view, { rebuild, notice: (reason) => repairNoticeText(reason, t) });
}

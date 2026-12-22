/**
 * 发送回执看门狗（`HOST-WEBVIEW-STALE-SEND-1`）
 *
 * 场景（真机取证 2026-12-22 15:44）：扩展宿主自己重启后，助手模式 webview 进程仍然活着
 * （对话还在），但它手里的 `vscode.postMessage` 通道已随旧宿主死掉——用户按发送后
 * **输入框清空、没有气泡、没有落盘、零报错**，`Developer: Reload Webviews` 才恢复。
 *
 * 为什么只能由 webview 侧守：宿主根本没收到那条消息，它无从知道「有人发过」；
 * 也没有任何错误事件会冒出来（`postMessage` 到死通道是静默丢弃）。唯一能观察到的事实是
 * **「我发出去了，此后一条宿主消息都没来」**——正常链路上，一次 send 必然引来至少一条
 * 下行帧（骨架 / 过程 / 回放 / 状态），所以「安静」本身就是判据。
 *
 * 本模块只做「发现并如实报告」：不做自动重载（重载会清掉用户可恢复的界面状态，
 * 该由用户点），也不缓存/重放正文（重放可能造成重复发送，比丢一条更糟）。
 */

/** 定时器句柄（浏览器与 node 的 setTimeout 返回值类型不同，测试注入假实现时可忽略） */
export type TimerHandle = unknown;

/** 看门狗的注入面（全部可选，默认用全局 setTimeout/clearTimeout 与 Date.now） */
export interface SendReceiptWatchdogDeps {
  /** 沉默多久算通道可疑（毫秒） */
  timeoutMs?: number;
  /** 超时回调（只报事实，调用方负责把它渲染成用户可见的提示） */
  onSilent: () => void;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
}

/** 看门狗对外只暴露三个动作（arm / noteHostMessage / disarm） */
export interface SendReceiptWatchdog {
  /** 一条用户消息已 post 出去：开始计时（重复调用 = 重启计时，不叠加多个定时器） */
  arm(): void;
  /** 收到任意宿主下行帧：通道活着，撤掉本轮待定（幂等） */
  noteHostMessage(): void;
  /** 主动撤掉（面板销毁 / 用例结束） */
  disarm(): void;
  /** 当前是否有待定回执（诊断与用例断言用） */
  readonly pending: boolean;
}

/**
 * 造一个发送回执看门狗
 *
 * 语义细节（三条，都是为了「不误报」）：
 *   ① `arm` 可重入：已有定时器时先清再设——连发两次不等于要求两条回执，
 *      否则第一条的定时器会提前报「沉默」；
 *   ② 任意宿主帧都算活：不区分帧类型。判的是通道，不是某条消息的处理结果；
 *   ③ `onSilent` 只会因「计时到期」触发一次，触发后自动解除待定，
 *      不会靠后续 arm 反复刷屏（用户重发一次 = 重新计时，这符合预期）。
 *
 * @param deps 注入面（超时毫秒 / 回调 / 定时器实现）
 * @returns 看门狗
 */
export function createSendReceiptWatchdog(deps: SendReceiptWatchdogDeps): SendReceiptWatchdog {
  const timeoutMs = deps.timeoutMs ?? 3000;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer =
    deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let handle: TimerHandle | undefined;

  const disarm = (): void => {
    if (handle !== undefined) {
      clearTimer(handle);
      handle = undefined;
    }
  };

  return {
    arm(): void {
      disarm();
      handle = setTimer(() => {
        handle = undefined;
        deps.onSilent();
      }, timeoutMs);
    },
    noteHostMessage(): void {
      disarm();
    },
    disarm,
    get pending(): boolean {
      return handle !== undefined;
    },
  };
}

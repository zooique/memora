/**
 * 默认档排队「面板接线」的单一装配点（INPUT-DUAL-TRACK-1 分期 2）
 *
 * 为什么聚合：`chatPanel.ts` 贴 max-lines 硬闸（2200，沿革「只降不升」）。本模块把
 * 队列字段、出队依赖、收场钩子三块接线收在一处，面板只留一个 feature 字段 + 单行调用。
 * 真源仍只有 `InputQueue` 一份（宿主内存），本模块是**编排**不是第二份状态。
 *
 * 三关：SSOT=判据走 `queueDrainGate` / 队列单点；自然生长=复用 `sendInput` 与现成投影；
 * 不带伤=ask / pause 态不在此分流（isRunActive 只判 streaming），停止清队列。
 */
import type { ChatRef, InjectionSource, SessionRef } from '../../shared/protocol.js';
import type { ImageRef } from '@zooique/memora';
import type { RoundStatus } from '@zooique/memora';
import { createInputQueue, type QueuedInput } from './inputQueue.js';
import { createQueueDrainDeps, maybeDrainQueue } from './queueDrainOps.js';

/** 面板注入的运行态（只取 streaming + 有无 abortController 两事实） */
export interface QueueRuntime {
  streaming: boolean;
  abortController?: unknown;
}

/** 面板注入的窄依赖（全部延迟闭包，装配期不调用） */
export interface QueueFeatureDeps {
  runtimeFor: (sessionId: string) => QueueRuntime;
  currentSessionId: () => string;
  send: (
    text: string,
    skillName?: string,
    refs?: ChatRef[],
    injections?: Exclude<InjectionSource, 'active-file'>[],
    attachments?: ImageRef[],
    sessionId?: string,
    sessionRefs?: SessionRef[],
  ) => Promise<void>;
  postNotice: (sessionId: string, message: string) => void;
  retryNotice: string;
  syncProjection: (sessionId: string) => void;
}

/** 默认档排队 feature 外露面（面板只经此调用，不直接摸队列对象） */
export interface QueuedInputFeature {
  isRunActive: (sessionId: string) => boolean;
  enqueue: (sessionId: string, input: QueuedInput) => void;
  drain: (
    sessionId: string,
    status: RoundStatus | undefined,
    aborted: boolean,
    pausedOnPurpose: boolean,
  ) => Promise<void>;
  /**
   * 排队区撤回 / 清空。
   * @param sessionId 目标会话；缺省 = 侧栏当前会话。助手窗必须显式传它的绑定会话——
   *   队列按 sid 分片，走默认会被侧栏当前会话截走（跨窗串台）。
   */
  onQueuedMessage: (
    msg: { action: 'remove' | 'clear'; index?: number },
    sessionId?: string,
  ) => void;
  /** 停止：先清排队再走宿主停止逻辑（面板 handleStop 只转发本方法，保持单行） */
  stopAndThen: (sessionId: string, stop: () => Promise<boolean>) => Promise<boolean>;
  forget: (sessionId: string) => void;
  view: (sessionId: string) => readonly { id: number; text: string }[];
}

/**
 * 面板一行装配：接收已 bind 的面板方法函数值 + 当前会话读口 + l10n.t
 *
 * 为什么 bind 而非传回调对象：chatPanel 贴 max-lines 硬闸，六路回调的逐行装配占 10 行
 * 有效代码会顶破阈值。private 方法 `.bind(this)` 取出后是普通函数值（不含 private 标记），
 * 可满足接口签名，面板因此只留一行装配。helper 全程不碰 vscode，node 可单测。
 */
export function createQueueFeatureFor(
  runtimeFor: (sessionId: string) => QueueRuntime,
  send: QueueFeatureDeps['send'],
  postNotice: (sessionId: string, message: string) => void,
  syncProjection: (sessionId: string) => void,
  currentSessionId: () => string,
  t: (key: string) => string,
): QueuedInputFeature {
  return createQueuedInputFeature({
    runtimeFor,
    send,
    postNotice,
    syncProjection,
    currentSessionId,
    retryNotice: t('Queued message was not sent; it stays in the queue and will be retried'),
  });
}

/** 组装默认档排队 feature（队列 + 出队依赖 + 全部面板回调，一处收口） */
export function createQueuedInputFeature(deps: QueueFeatureDeps): QueuedInputFeature {
  const queue = createInputQueue();
  const drainDeps = createQueueDrainDeps({
    queue,
    sendRaw: deps.send,
    postNotice: deps.postNotice,
    retryNotice: deps.retryNotice,
    syncProjection: deps.syncProjection,
  });
  return {
    isRunActive: (sid) => {
      const runtime = deps.runtimeFor(sid);
      return runtime.streaming && runtime.abortController !== undefined;
    },
    enqueue: (sid, input) => {
      queue.enqueue(sid, input);
      deps.syncProjection(sid);
    },
    drain: async (sid, status, aborted, pausedOnPurpose) => {
      await maybeDrainQueue(drainDeps, sid, { status, aborted, pausedOnPurpose });
    },
    onQueuedMessage: (msg, sessionId) => {
      const sid = sessionId ?? deps.currentSessionId();
      if (msg.action === 'clear') queue.clear(sid);
      else if (msg.index !== undefined) queue.removeAt(sid, msg.index);
      deps.syncProjection(sid);
    },
    stopAndThen: async (sid, stop) => {
      // 顺序契约：内核插话的停止路径会发 `pending_discarded` 信号，webview 按
      // 「信号帧 → 快照帧」成对消耗。若先在这里 syncProjection（推 turn_update 快照），
      // 快照就跑到信号前面，丢弃缓冲吃不到信号 → 表现为「撤回条目又冒出来」（实测回归）。
      // 故先执行 stop（信号先发），再清本队列并推最终快照（快照后发）。
      const result = await stop();
      queue.clear(sid); // 停止 = 叫停一切（A6）：取消排队
      deps.syncProjection(sid);
      return result;
    },
    forget: (sid) => queue.forget(sid),
    view: (sid) => queue.view(sid),
  };
}

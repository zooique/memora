/**
 * 默认档「收场后自动发新轮」的执行面（INPUT-DUAL-TRACK-1 分期 2）
 *
 * 从 chatPanel 外置（贴 max-lines 基线）。判据在 `queueDrainGate.shouldDrainQueue`，
 * 本模块只做副作用：原子出队一条 → 发新轮 → 未落地才按身份回填。注入窄依赖，便于单测。
 *
 * 失败策略（F3，同族 `flushPendingTurnEndTasks` 先例）：**成功才清**——两种失败都把同一条
 * （原 id）回填原位 + 告警：(a) 面板 `sendInput` 同步拒收（返回 `false`，本条根本没落到任何地方）；
 * (b) `send` 抛错。⚠️ 进入执行后的失败（如内核 chatLock busy）由 `runFlow` 内部 catch 转
 * error 通道、`sendInput` 仍返回 `true`，此处不回填——回填会重复开轮；该轮用户原文已
 * 上屏可见，失败经既有 error 消息暴露。
 *
 * 为什么不再有 `commit`：出队是原子动作（`take` 取走即移出）。旧形态「看一眼 → 发出去 → 回头
 * 删队首」在两步之间给队列留了窗口：撤回 A 后再入队 B，A 那轮结束按队首删就吃掉了 B
 * （`QUEUE-INFLIGHT-1`）。现在「在途」在队列里根本不存在，删无可删。
 * 一次只发一条——新轮收场后钩子再自然触发下一条（方案 R7 逐条开轮）。
 */
import type { ChatRef, InjectionSource, SessionRef } from '../../shared/protocol.js';
import type { ImageRef } from '@zooique/memora';
import type { InputQueue, QueuedInput } from './inputQueue.js';
import { shouldDrainQueue, type QueueDrainInput } from './queueDrainGate.js';

/** 发新轮所需参数（与 sendInput 参数同形，会话 id 由队列归属提供） */
export type SendQueued = (sessionId: string, input: QueuedInput) => Promise<boolean | void>;

/** 出队执行面依赖（窄口：队列 + 发送 + 投影 + 告警，全由面板注入） */
export interface QueueDrainDeps {
  queue: InputQueue;
  send: SendQueued;
  postNotice: (sessionId: string, message: string) => void;
  /** 失败告警文案（面板注入，helper 不碰 vscode，便于 node 单测） */
  retryNotice: string;
  syncProjection: (sessionId: string) => void;
}

/**
 * 组装出队依赖（面板只留一行；QueuedInput → send 的载荷展开收在此处防 chatPanel 超行）
 *
 * `sendRaw` 与面板 `sendInput` 同签名（会话 id 在末位附近）；本地化文案由面板注入。
 * 返回值透传面板 `sendInput` 的成功态：`false` = 进入执行前被同步拒收（见 L7）。
 */
export function createQueueDrainDeps(input: {
  queue: InputQueue;
  sendRaw: (
    text: string,
    skillName?: string,
    refs?: ChatRef[],
    injections?: Exclude<InjectionSource, 'active-file'>[],
    attachments?: ImageRef[],
    sessionId?: string,
    sessionRefs?: SessionRef[],
  ) => Promise<boolean | void>;
  postNotice: (sessionId: string, message: string) => void;
  retryNotice: string;
  syncProjection: (sessionId: string) => void;
}): QueueDrainDeps {
  return {
    queue: input.queue,
    send: (sid, q) =>
      input.sendRaw(
        q.text,
        q.skillName,
        q.refs ? [...q.refs] : undefined,
        q.injections ? [...q.injections] : undefined,
        q.attachments ? [...q.attachments] : undefined,
        sid,
        q.sessionRefs ? [...q.sessionRefs] : undefined,
      ),
    postNotice: input.postNotice,
    retryNotice: input.retryNotice,
    syncProjection: input.syncProjection,
  };
}

/**
 * 收场钩子入口：判据为真才出队发新轮（判据 + 执行合一，面板收场段只留一次调用）
 *
 * @param input 收场判据（status / aborted / pausedOnPurpose 来自 runFlow 收场段）
 * @returns 是否真的发了一条（判据假 / 队列空 = false）
 */
export async function maybeDrainQueue(
  deps: QueueDrainDeps,
  sessionId: string,
  input: Omit<QueueDrainInput, 'hasQueued'>,
): Promise<boolean> {
  if (
    !shouldDrainQueue({
      ...input,
      hasQueued: deps.queue.size(sessionId) > 0,
    })
  ) {
    return false;
  }
  return drainOneQueuedInput(deps, sessionId);
}

/** 执行一条排队输入的自动发送，返回是否成功（未落地才回填） */
export async function drainOneQueuedInput(
  deps: QueueDrainDeps,
  sessionId: string,
): Promise<boolean> {
  const taken = deps.queue.take(sessionId);
  if (!taken) return false;
  try {
    const sent = await deps.send(sessionId, taken.input);
    // L7：`send` 返回 false = 进入执行前被同步拒收（Agent 未就绪 / 图片限额 / ask 挂起 /
    // 切会话失败）。此时本条**没有落到任何地方**，必须按原身份放回队列并告警。
    // `undefined` 视为成功（旧注入方/桩未返回值，保持既有语义）。
    if (sent === false) {
      console.warn('Memora 排队输入被同步拒收，文本回填队列待重试', sessionId);
      deps.queue.releaseBack(sessionId, taken);
      deps.postNotice(sessionId, deps.retryNotice);
      return false;
    }
    deps.syncProjection(sessionId);
    return true;
  } catch (err) {
    // 失败回填（F3）：不吞错，用户可见告警 + 留痕。队列净变化为零，故不推投影。
    console.warn('Memora 排队输入自动发送失败，文本回填待下一安全点', sessionId, err);
    deps.queue.releaseBack(sessionId, taken);
    deps.postNotice(sessionId, deps.retryNotice);
    return false;
  }
}

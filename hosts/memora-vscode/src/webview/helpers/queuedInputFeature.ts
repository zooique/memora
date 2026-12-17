/**
 * 默认档排队「面板接线」的单一装配点（INPUT-DUAL-TRACK-1 分期 2）
 *
 * 为什么聚合：`chatPanel.ts` 贴 max-lines 硬闸（2200，沿革「只降不升」）。本模块把
 * 队列字段、出队依赖、收场钩子三块接线收在一处，面板只留一个 feature 字段 + 单行调用。
 * 真源仍只有 `InputQueue` 一份（宿主内存），本模块是**编排**不是第二份状态。
 *
 * 三关：SSOT=判据走 `queueDrainGate` / 队列单点；自然生长=复用 `sendInput` 与现成投影；
 * 不带伤=ask / pause 态不在此分流（isRunActive 只判 streaming），停止清队列**但撤回文本**（A9）。
 */
import type {
  ChatRef,
  ExtensionToWebviewMessage,
  InjectionSource,
  SessionRef,
} from '../../shared/protocol.js';
import type { ImageRef } from '@zooique/memora';
import type { RoundStatus } from '@zooique/memora';
import * as l10n from '@vscode/l10n';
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
  ) => Promise<boolean | void>;
  /** 会话定向投递（告警 notice / 停止撤回同走这一口；助手窗按 sid 定向，不串台） */
  post: (sessionId: string, msg: ExtensionToWebviewMessage) => void;
  /**
   * 该会话此刻是否有视图（`viewsMayShow` 事实）
   *
   * 只服务「停止撤回的落点」二选一：有视图 = 回填输入框（用户当场看见）；无视图 = 转草稿。
   * 不在这里复制投影逻辑——有无视图是宿主事实，helper 只读这个布尔。
   */
  mayShow: (sessionId: string) => boolean;
  /** 并入草稿（无视图撤回 / 停用前兜底；追加不覆盖，规则见 `ComposerDrafts.append`） */
  appendDraft: (sessionId: string, text: string) => void;
  retryNotice: string;
  syncProjection: (sessionId: string) => void;
}

/**
 * 远端队列编辑操作（S3）
 *
 * 刻意**不含** `supplement`：那是「把这条改成现在就写进当前轮」，会驱动一轮发送，
 * 属 PC 交互。远端只能改队列形状（撤一条 / 清空），不能借一条远端命令替用户开轮。
 */
export type QueueOp = { action: 'remove' | 'clear'; index?: number };

/** 默认档排队 feature 外露面（面板只经此调用，不直接摸队列对象） */
export interface QueuedInputFeature {
  /**
   * 远端队列编辑窄口（`remove_pending_item` / `clear_pending_queue` 的落点）
   *
   * 与 {@link onQueuedMessage} 分开：后者是 webview 上行入口（含 supplement 与 side effects 的
   * 一轮发送），这里只动队列 + 推投影。
   * @returns `true` = 已生效（清空空队列按幂等算成功）；`false` = 位置越界（桥映射 `stale_phase`）
   */
  queueOp: (sessionId: string, op: QueueOp) => boolean;
  isRunActive: (sessionId: string) => boolean;
  /**
   * 入队（上限 1 条，A8）：返回 false = 已有排队项、本条未入队（调用方须给可见提示）
   *
   * 满员不静默吞：入口在 webview 已按投影预检，这里是竞态兜底。
   */
  enqueue: (sessionId: string, input: QueuedInput) => boolean;
  drain: (
    sessionId: string,
    status: RoundStatus | undefined,
    aborted: boolean,
    pausedOnPurpose: boolean,
  ) => Promise<void>;
  /**
   * 排队区操作：撤回 / 补充到本轮 / 清空。
   * @param sessionId 目标会话；缺省 = 侧栏当前会话。助手窗必须显式传它的绑定会话——
   *   队列按 sid 分片，走默认会被侧栏当前会话截走（跨窗串台）。
   */
  onQueuedMessage: (
    msg: { action: 'remove' | 'supplement' | 'clear'; index?: number },
    sessionId?: string,
  ) => void;
  /**
   * 撤回该会话全部排队文本（A9 唯一落点：有视图回填输入框 / 无视图转草稿）
   *
   * 只做「清队列 + 投影 + 回填」，**不含任何停止动作**——停止归运行控制域
   * `handleStop`，它在 abort 之后调用本方法。此前 `stopAndThen` 把两件事合成
   * 面板专用编排，四条非面板入口（手机 / 主控 / 子会话 / 桥）绕不过去 ⇒ 停止
   * 之后队列仍在，等下一次正常收场被 drain 自动发出（`STOP-QUEUE-RECALL-1`）。
   *
   * @returns 撤回条数（0 = 无排队项）
   */
  recall: (sessionId: string) => number;
  /**
   * 停用 / 归档：把排队文本并入草稿（A6-d）
   *
   * @param sessionId 缺省 = 全部会话（扩展停用）；归档传该会话
   * @returns 并入条数（0 = 无排队项）
   */
  flushToDrafts: (sessionId?: string) => number;
  /** 取走该会话全部排队文本并清队列（删除前计数用；空槽随后由 `forget` 回收） */
  takeAll: (sessionId: string) => readonly string[];
  forget: (sessionId: string) => void;
  view: (sessionId: string) => readonly { id: number; text: string }[];
}

/**
 * 面板一行装配：接收已 bind 的面板方法函数值 + 当前会话读口 + l10n.t
 *
 * 为什么 bind 而非传回调对象：chatPanel 贴 max-lines 硬闸，逐路回调的逐行装配占有效代码
 * 会顶破阈值。private 方法 `.bind(this)` 取出后是普通函数值（不含 private 标记），
 * 可满足接口签名，面板因此只留一行装配。helper 不碰 `vscode` 宿主 API（文案只用
 * `@vscode/l10n`，node 侧可加载），node 可单测。
 */
export function createQueueFeatureFor(
  runtimeFor: (sessionId: string) => QueueRuntime,
  send: QueueFeatureDeps['send'],
  post: QueueFeatureDeps['post'],
  syncProjection: (sessionId: string) => void,
  currentSessionId: () => string,
  mayShow: QueueFeatureDeps['mayShow'],
  appendDraft: QueueFeatureDeps['appendDraft'],
): QueuedInputFeature {
  return createQueuedInputFeature({
    runtimeFor,
    send,
    mayShow,
    appendDraft,
    // 面板只交一个「按会话投递」的口：告警消息由 helper 自己成帧（端文案仍走 l10n）
    post,
    syncProjection,
    currentSessionId,
    retryNotice: l10n.t('Queued message was not sent; it stays in the queue and will be retried'),
  });
}

/** 组装默认档排队 feature（队列 + 出队依赖 + 全部面板回调，一处收口） */
export function createQueuedInputFeature(deps: QueueFeatureDeps): QueuedInputFeature {
  const queue = createInputQueue();
  /**
   * 在途会话集合（同一会话同一时刻只允许一条发送在途）
   *
   * 2026-12-17 起**不再承担「防重复发同一条」**：出队已原子化（`take` / `takeAt` 取走即移出），
   * 同一队首在结构上不可能被取两次。保留本集合只剩一条职责——drain 与 supplement 共用同一
   * 发送面，两者并发会为同一会话各开一轮；当前上限 1 条使并发取到的必然是不同条目（或取空），
   * 但「一条一轮」是语义约束，不该随容量常量变化而失效，故仍在 feature（唯一执行入口）单飞。
   */
  const inFlight = new Set<string>();
  /** 告警（重试 / 失败）成帧点：level 与文案组合只在 helper 内一份，面板不拼消息 */
  const postNotice = (sid: string, message: string) =>
    deps.post(sid, { type: 'notice', level: 'error', message });
  /**
   * 排队文本的撤回落点（A9 唯一分流点）
   *
   * 有视图 → 走输入区预填通道的 append 模式（用户当场看见字回到输入框）；
   * 无视图 → 没有落笔处，转该会话草稿（跨重启可读）——这是 A9「投递边界」的根治，
   * 与 A6-d「停用不丢」共用同一落笔（`ComposerDrafts.append`），不新开第三条通道。
   */
  const recallText = (sid: string, text: string): void => {
    if (deps.mayShow(sid)) {
      deps.post(sid, { type: 'prefill_input', text, append: true });
      return;
    }
    deps.appendDraft(sid, text);
  };
  const drainDeps = createQueueDrainDeps({
    queue,
    sendRaw: deps.send,
    postNotice,
    retryNotice: deps.retryNotice,
    syncProjection: deps.syncProjection,
  });
  /**
   * 把第 index 条改成「现在就写进当前轮」
   *
   * 不做自己的相位判断：直接交给 `sendInput`，由它按真实相位路由
   * （streaming → `interjectInput` 插话 / pause → 带文本续跑 / ask → 拒收），
   * 这样补充动作与「输入框插话」共用同一条守卫链，不会出现第二套相位口径。
   * 成功才出队（同 F3 出队纪律）：失败按**原身份**回填原位并告警，绝不静默丢文本。
   * 出队是原子动作（`takeAt`），不是「发完再按下标删」——下标在 await 期间会漂移，
   * 按下标删会删掉用户新入队的那条（`QUEUE-INFLIGHT-1`）。
   */
  const supplementAt = async (sid: string, index: number): Promise<void> => {
    // 该会话已有一条在途发送（这条正被送出）⇒ 不重复发表
    if (inFlight.has(sid)) return;
    const taken = queue.takeAt(sid, index);
    if (!taken) return;
    inFlight.add(sid);
    try {
      const sent = await drainDeps.send(sid, taken.input);
      // L7：同步拒收（进入执行前被拒）⇒ 本条没落到任何地方，按原身份回填原位并告警。
      if (sent === false) {
        console.warn('Memora 排队项补充到本轮被同步拒收，文本回填', sid);
        queue.releaseBack(sid, taken, index);
        postNotice(sid, deps.retryNotice);
        return;
      }
      deps.syncProjection(sid);
    } catch (err) {
      console.warn('Memora 排队项补充到本轮失败，文本回填待重试', sid, err);
      queue.releaseBack(sid, taken, index);
      postNotice(sid, deps.retryNotice);
    } finally {
      inFlight.delete(sid);
    }
  };
  return {
    queueOp: (sid, op) => {
      if (op.action === 'clear') {
        queue.clear(sid);
        deps.syncProjection(sid);
        return true;
      }
      // 位置定址（不用 `QueuedInputView.id`：那是会话内递增序号，跨设备读到的旧 id 必然错位）
      const items = queue.snapshot(sid);
      if (op.index === undefined || op.index < 0 || op.index >= items.length) return false;
      queue.removeAt(sid, op.index);
      deps.syncProjection(sid);
      return true;
    },
    isRunActive: (sid) => {
      const runtime = deps.runtimeFor(sid);
      return runtime.streaming && runtime.abortController !== undefined;
    },
    enqueue: (sid, input) => {
      if (queue.enqueue(sid, input) === null) return false; // 满员：队列未变，不推投影
      deps.syncProjection(sid);
      return true;
    },
    drain: async (sid, status, aborted, pausedOnPurpose) => {
      // 单飞闸（见 inFlight 注释）：上一条还在 drive 一整轮时，本次收场钩子跳过
      if (inFlight.has(sid)) return;
      inFlight.add(sid);
      try {
        await maybeDrainQueue(drainDeps, sid, { status, aborted, pausedOnPurpose });
      } finally {
        inFlight.delete(sid);
      }
    },
    onQueuedMessage: (msg, sessionId) => {
      const sid = sessionId ?? deps.currentSessionId();
      if (msg.action === 'clear') {
        queue.clear(sid);
        deps.syncProjection(sid);
        return;
      }
      if (msg.index === undefined) return;
      if (msg.action === 'supplement') {
        void supplementAt(sid, msg.index);
        return;
      }
      queue.removeAt(sid, msg.index);
      deps.syncProjection(sid);
    },
    recall: (sid) => {
      // 顺序契约（与旧 `stopAndThen` 同构）：调用方已同步先发 abort / 丢弃信号，
      // 这里再 clear + 投影 + 回填。若先推投影，快照会跑到信号前面，webview 丢弃
      // 缓冲吃不到信号 ⇒ 表现为「撤回条目又冒出来」（实测回归）。
      // 回填消息排在快照之后：先撤条、再见到字，避免同帧「条还在 + 框里也有」。
      // 在途条目不在队列里（`take` 已移出），故 clear 取不到它——停止不会把一条已经
      // 开轮的字再回填一次（`QUEUE-INFLIGHT-1` 的第二个后果）。
      const recalled = queue.clear(sid);
      deps.syncProjection(sid);
      if (recalled.length > 0) recallText(sid, recalled.join('\n'));
      return recalled.length;
    },
    flushToDrafts: (sessionId) => {
      // 停用 = 全部会话；归档 = 该会话。只搬文本，不依赖任何视图。
      const sessions = sessionId === undefined ? queue.pendingSessionIds() : [sessionId];
      let moved = 0;
      for (const sid of sessions) {
        const texts = queue.clear(sid);
        if (texts.length === 0) continue;
        deps.appendDraft(sid, texts.join('\n'));
        deps.syncProjection(sid);
        moved += texts.length;
      }
      return moved;
    },
    takeAll: (sid) => queue.clear(sid),
    forget: (sid) => queue.forget(sid),
    view: (sid) => queue.view(sid),
  };
}

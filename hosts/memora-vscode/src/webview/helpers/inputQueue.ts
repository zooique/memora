/**
 * 默认档（排队开新轮）的宿主会话级内存队列
 *
 * 归属按会话：`Map<sessionId, QueuedInput[]>`。队列是**宿主侧新对象**，与内核
 * `interruptQueue`（pause / interject / command-result 三 kind 共用）物理隔离——
 * 排队文本要等本轮终态收场才以 `processUserInput` 开新轮，绝不进内核队列（方案 R3）。
 *
 * 为什么不落盘：重启 / 窗口重载即丢且用户可见（方案 §2.2 / A6「重启 / 删除 / 归档给一次可见提示」）。
 * 不进 `workspaceState`、不写 `.memora`——排队是瞬态意图，不是对话历史。
 *
 * 四纪律（与 `pendingQueueActions.ts` 同构）：
 * - **真源单点**：宿主持真相，webview 只读投影；禁止第二份队列；
 * - **先读后变**：撤回 / 清空前先取被丢文本，供「丢弃信号帧 → 快照帧」成对消耗；
 * - **出队即移出、失败按身份回填**：`take` / `takeAt` 取走即离开队列——「在途」在结构上不再
 *   是队列成员，故撤回 / 清空不可能重复回填一条已开轮的字；发送被同步拒收或抛错时
 *   `releaseBack` 把**同一条（原 id）**放回原位（F3「成功才清」的等价形态）。
 *   禁止按位置删队首：撤回 A 后再入队 B，A 那轮结束按队首删会吃掉 B。
 * - **会话删除即 forget**：调用点 = 面板删会话成功路径。
 *
 * 为什么外置：`chatPanel.ts` 贴 max-lines 基线，面板只留字段与单行调用。
 */
import type { ImageRef } from '@zooique/memora';
import { MAX_QUEUED_INPUTS } from '../../shared/constants.js';
import type {
  ChatRef,
  InjectionSource,
  QueuedInputView,
  SessionRef,
} from '../../shared/protocol.js';

/** 排队条目：一条普通用户输入 + 其随行载荷（与 `sendInput` 参数同形，收场后原样重放开新轮） */
export interface QueuedInput {
  text: string;
  skillName?: string;
  refs?: ChatRef[];
  injections?: Exclude<InjectionSource, 'active-file'>[];
  attachments?: ImageRef[];
  sessionRefs?: SessionRef[];
}

/** 出队结果：身份（会话内递增序号）+ 载荷。`releaseBack` 靠这个 id 回填同一条 */
export interface TakenInput {
  id: number;
  input: QueuedInput;
}

/** 输入队列外露面（窄口：只暴露路由 / 收场 / 投影三处用到的能力） */
export interface InputQueue {
  /**
   * 入队：返回新序号；**满员返回 null 且不入队**（A8：上限 `MAX_QUEUED_INPUTS`）
   *
   * 满员判据落在队列内部而非调用方：上限是队列自身属性，散写 `size() >= 1` 会让
   * 「容量」出现第二处定义（改上限时必漏一处）。
   */
  enqueue(sessionId: string, input: QueuedInput): number | null;
  /** 查看会话队列快照（只读数组，调用方不得改） */
  snapshot(sessionId: string): readonly QueuedInput[];
  /** 投影视图（带 id，供 webview 渲染与撤回） */
  view(sessionId: string): readonly QueuedInputView[];
  /** 条数（满员预检 / 空态门控） */
  size(sessionId: string): number;
  /** 逐条撤回：先读被丢文本再删，返回被丢条目（无则空数组 = no-op，不发信号） */
  removeAt(sessionId: string, index: number): readonly string[];
  /** 清空（停止 / 切轮取消）：返回全部被丢文本（空 = no-op） */
  clear(sessionId: string): readonly string[];
  /**
   * 出队首条（收场钩子发新轮用）：**原子**——取走即移出，返回身份 + 载荷
   *
   * 「在途」= 已不在队列。发送失败由 {@link releaseBack} 按原 id 放回；
   * 成功则无需二次动作（不存在「回头删队首」这一步，因此不可能删掉别人）。
   * @returns 空队列 = undefined
   */
  take(sessionId: string): TakenInput | undefined;
  /**
   * 指定位置出队（「补到本轮」用）：同样取走即移出，返回身份 + 载荷
   * @returns 位置越界 = undefined
   */
  takeAt(sessionId: string, index: number): TakenInput | undefined;
  /**
   * 发送未能落地时按**原身份**回填（同 id、同载荷），默认放回队首
   *
   * 唯一用途 = F3：同步拒收 / 抛错时文本不得丢。回填不是「重排新条目」——
   * 保留原 id，投影与撤回定位都仍指向同一条。
   * 会话已 `forget`（被删）时**丢弃回填**：不复活已删会话的槽。
   * @param index 回填位置（`takeAt` 的补充路径传原位置；缺省 0 = 队首）
   */
  releaseBack(sessionId: string, taken: TakenInput, index?: number): void;
  /** 会话永久删除：整条忘记 */
  forget(sessionId: string): void;
  /**
   * 仍有排队项的会话 id 列表（空槽不返回）
   *
   * 唯一消费面 = 宿主停用前把排队文本并入草稿（A6-d：内存队列随进程消失，但文本不丢）。
   * 只读遍历，不建槽：没有排队项的会话不会因这次调用进入列表。
   */
  pendingSessionIds(): string[];
}

/**
 * 构造输入队列（纯内存，零 I/O；未注入也可用于单测）
 *
 * 内部条目带 id 与文本，撤回 / 清空返回被丢文本供宿主发信号帧。
 */
export function createInputQueue(): InputQueue {
  type Entry = QueuedInput & { id: number };
  const bySession = new Map<string, { items: Entry[]; nextId: number }>();

  const slotOf = (sessionId: string) => {
    let slot = bySession.get(sessionId);
    if (!slot) {
      slot = { items: [], nextId: 0 };
      bySession.set(sessionId, slot);
    }
    return slot;
  };

  const toQueued = ({ id: _id, ...input }: Entry): QueuedInput => input;

  return {
    enqueue(sessionId, input) {
      const slot = slotOf(sessionId);
      // 满员拒收（A8 上限 1）：返回 null 让调用方给可见提示，绝不静默丢用户输入
      if (slot.items.length >= MAX_QUEUED_INPUTS) return null;
      const id = slot.nextId++;
      slot.items.push({ ...input, id });
      return id;
    },
    snapshot(sessionId) {
      return bySession.get(sessionId)?.items.map(toQueued) ?? [];
    },
    view(sessionId) {
      return bySession.get(sessionId)?.items.map(({ id, text }) => ({ id, text })) ?? [];
    },
    size(sessionId) {
      return bySession.get(sessionId)?.items.length ?? 0;
    },
    removeAt(sessionId, index) {
      const slot = bySession.get(sessionId);
      if (!slot) return [];
      const removed = slot.items[index];
      if (!removed) return [];
      slot.items.splice(index, 1);
      return [removed.text];
    },
    clear(sessionId) {
      const slot = bySession.get(sessionId);
      if (!slot || slot.items.length === 0) return [];
      const discarded = slot.items.map((item) => item.text);
      slot.items = [];
      return discarded;
    },
    take(sessionId) {
      const first = bySession.get(sessionId)?.items.shift();
      return first ? { id: first.id, input: toQueued(first) } : undefined;
    },
    takeAt(sessionId, index) {
      const slot = bySession.get(sessionId);
      if (!slot || index < 0) return undefined;
      const removed = slot.items.splice(index, 1)[0];
      return removed ? { id: removed.id, input: toQueued(removed) } : undefined;
    },
    releaseBack(sessionId, taken, index = 0) {
      // 会话已 forget（被删）⇒ 丢弃回填：不能用 slotOf 无条件建槽，否则会复活已删会话
      // （pendingSessionIds 报它、停用并入草稿时给它落草稿）
      const slot = bySession.get(sessionId);
      if (!slot) return;
      const at = Math.min(Math.max(index, 0), slot.items.length);
      slot.items.splice(at, 0, { ...taken.input, id: taken.id });
    },
    forget(sessionId) {
      bySession.delete(sessionId);
    },
    pendingSessionIds() {
      return [...bySession.entries()]
        .filter(([, slot]) => slot.items.length > 0)
        .map(([sessionId]) => sessionId);
    },
  };
}

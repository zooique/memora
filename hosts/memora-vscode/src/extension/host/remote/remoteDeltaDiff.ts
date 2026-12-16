/**
 * 富增量差分（§6.4.1 的 `append_text` / `process_event`）—— 纯函数，零 IO / 零 vscode
 *
 * 为什么是独立纯函数而不是塞进桥：桥负责连接、水位、回放窗等有状态职责，差分判据若散在
 * 其中，测试只能靠端到端帧序间接覆盖；收成纯函数后「不重不漏」可直接对拍游标与快照。
 *
 * 判据来源：docs/方案-手机远程控制-20261110.md §6.4.1（判别联合三类逐字段）、§6.7
 * （文本流 200–300ms 合并、watermark 回放）。本文件只产规格（载荷描述），帧构造一律
 * 回 `remoteBridgeProtocol` 的唯一构造点，避免第二真源。
 */

import type { ProcessEvent, RoundMessage } from '@zooique/memora';
import type { QueuedInputView } from '../../../shared/protocol.js';
import type { SnapshotPayload } from './remoteBridgeProtocol.js';

/**
 * 富增量游标（每设备每会话一份，挂在 `DeviceStreamState` 上）
 *
 * - `roundId`：上次差分的 live 轮身份；`RoundView.id` 即 `PendingLiveRound.roundId`
 *   （`toRoundView` 单点赋值），轮切换即整轮重置，避免跨轮正文/事件串味。
 * - `text`：上次已发的正文字串（前缀）。流内正文单调追加，新文本必以它为前缀；
 *   若不满足（异常回退），本轮不发正文帧、游标仍推进——宁可漏一次也不发重复/错位正文。
 * - `eventSeq`：上次已发的最大 `ProcessEvent.seq`（轮内序号，非封套水位）；事件按它过滤，
 *   重复触发同一快照时零增量。
 */
export interface RichCursor {
  roundId?: string;
  text: string;
  eventSeq: number;
  /**
   * 上次已发的排队队列签名（`id:text` 逐条拼接）
   *
   * 用签名而非数组：游标要能在重复快照上幂等（同签名 ⇒ 零增量），也避免把整份队列
   * 常驻在每个设备的游标里。跨重启时签名可能偶然相同（`id` 从 1 起重排），但那种时刻
   * 必然伴随重订阅 → 快照重建 → `initRichCursor` 以当前快照为基线，不会把旧队列当增量发。
   */
  queue: string;
  /**
   * 上次已发的草稿签名（`revision:text`）
   *
   * 草稿只有一份，签名同时锁「版本」与「文本」。为什么必须带 revision：手机写草稿要带
   * `baseRevision`，若签名只比文本，改一个字但版本变了（PC 侧 accept 递增）会被判成
   * 「没有变化」而漏推版本 —— 手机拿旧版本去写就是必然冲突。
   */
  draft: string;
}

/** 差分规格（载荷形状；帧由协议层唯一构造点落） */
export type RichDeltaSpec =
  | { kind: 'append_text'; roundId: string; text: string }
  | { kind: 'process_event'; roundId: string; event: ProcessEvent }
  /**
   * 本轮用户气泡（§6.4.2 · 上屏时机挂在轮锚确立这一刻，不挂队列消费）。
   *
   * 为什么需要独立 kind：手机只从 `rounds[].userMessage` 画气泡，而 `append_text` /
   * `process_event` 都不带它 ⇒ 收场快照到达前手机只能画空壳正文，表现为「用户输入后
   * 要等任务结束才出现气泡」。本规格与 `toRoundView` 同源：`userMessage` 逐字透传、
   * `createdAt` 取 `userMessage.timestamp`（不另造 ts，对齐 PC 的 `fmtTime` 口径）。
   *
   * 时机边界：只在**轮切换**分支产出——订阅那刻的快照已含 userMessage（游标 roundId
   * 已初始化为该轮），重推等于把历史当用户新输入；首轮无 roundId 时不产（无锚气泡）。
   */
  | { kind: 'user_message'; roundId: string; userMessage: RoundMessage; createdAt?: string }
  /**
   * 宿主侧排队队列（**整份替换**，不是增删项）
   *
   * 与上面三类不同：它不是「某一轮的增量」——队列的生命周期跨轮（等本轮收场再开新轮），
   * 所以 spec 不带 `roundId`，也**不受**「无 live 轮」早退影响（见 `diffRichDelta`）。
   */
  | { kind: 'queue'; items: readonly QueuedInputView[] }
  /**
   * 未发送草稿（**整份替换**：文本 + 版本）
   *
   * 与 `queue` 同族：跨轮、不受「无 live 轮」早退影响。但与 `queue` 有一处**故意不同**——
   * 队列的「没有」= 该宿主不支持队列读面（缺省不发），草稿的「没有」= 输入框空了
   * （必须发一帧空载荷让手机清掉显示）。故判据只比签名，不额外要求 `snapshot.draft` 存在。
   */
  | { kind: 'draft'; text: string; revision: number };

/** 一个 live 轮内的最大事件 seq（无事件返回 0） */
function maxEventSeq(events: readonly ProcessEvent[] | undefined): number {
  let max = 0;
  if (!events) return max;
  for (const event of events) {
    if (event.seq > max) max = event.seq;
  }
  return max;
}

/** live 轮的正文（末段 `assistantMessage.content`；无流返回空串） */
function liveText(snapshot: SnapshotPayload): string {
  const live = snapshot.rounds.find((round) => round.live === true);
  return live?.assistantMessage?.content ?? '';
}

/**
 * 排队队列签名（游标比较用；缺省与空队列同签名 = 都表示「没有排队」）
 *
 * @param items 排队投影（`{id,text}`）
 */
function queueSignature(items: readonly QueuedInputView[] | undefined): string {
  return (items ?? []).map((item) => `${item.id}:${item.text}`).join('\n');
}

/**
 * 草稿签名（游标比较用）
 *
 * 无草稿（`text` 空）与「宿主没注入草稿」都折算成空串：前者本来就等于空输入框，
 * 后者是宿主替身场景（不该为此冒出一帧）。两者的差别只体现在会不会从「有」变成「空」。
 *
 * @param draft 宿主投影的草稿条目
 */
function draftSignature(draft: SnapshotPayload['draft']): string {
  if (!draft || draft.text.length === 0) return '';
  return `${draft.revision}:${draft.text}`;
}

/**
 * 用当前快照初始化游标（`sub` / 重订阅必调）
 *
 * 不初始化会把订阅那刻已有的正文与历史事件当增量重发——手机刚拿到整帧 snapshot，
 * 紧接又收一份重复正文，就是「重」。这是富 delta 的第一道 fail-closed。
 */
export function initRichCursor(snapshot: SnapshotPayload): RichCursor {
  const live = snapshot.rounds.find((round) => round.live === true);
  return {
    roundId: live?.id,
    text: liveText(snapshot),
    eventSeq: maxEventSeq(live?.processEvents),
    queue: queueSignature(snapshot.queuedInputs),
    draft: draftSignature(snapshot.draft),
  };
}

/**
 * 从当前快照与上游标差分出富增量规格，并给出推进后的游标
 *
 * 返回空 `specs` 表示本次无新增正文/事件——调用方**仍可发 status 帧**（相位是独立维度），
 * 但不得伪造富帧。新游标取当前快照的真实状态（等价于 `initRichCursor`），故重复调用
 * 同一快照必零增量（幂等）。
 *
 * 轮切换（`roundId` 变化）视为新轮：把当前正文与事件全量作为增量发出——此时手机侧
 * 上一轮已收场、新一轮未见过，全量即「不漏」，不是把历史重发。
 */
export interface RichDeltaResult {
  specs: RichDeltaSpec[];
  next: RichCursor;
  /**
   * 正文前缀断裂（内核 `narrate.withdrawn` 回抽等回退）：append-only 增量无法撤回已发正文，
   * 桥必须补一帧 `snapshot` 让手机全量重建；单靠游标推进会把错字永久留在手机上。
   */
  resync: boolean;
}

export function diffRichDelta(snapshot: SnapshotPayload, cursor: RichCursor): RichDeltaResult {
  const next = initRichCursor(snapshot);
  const live = snapshot.rounds.find((round) => round.live === true);
  const specs: RichDeltaSpec[] = [];
  // 队列是与轮无关的维度：**必须在下面「无 live 轮」早退之前**算——否则「轮已收场、
  // 队列还在（等收场钩子 drain）」这一最常见的排队时刻，手机永远收不到队列变化（fail-open）。
  // 签名变化才发；`queuedInputs` 缺省（未注入队列）时不产 spec（不发空帧）。
  if (next.queue !== cursor.queue && snapshot.queuedInputs) {
    specs.push({ kind: 'queue', items: snapshot.queuedInputs });
  }
  // 草稿同族，也必须在早退之**前**：轮收场后用户在输入框里继续打草稿是最常见的写入时刻。
  // 与 queue 的唯一差别是**不要求 `snapshot.draft` 存在**——从「有草稿」变成「空」也必须发帧
  // （空载荷 = 让手机清掉显示），否则手机屏幕上会永远留着一条已发出 / 已删除的旧字。
  if (next.draft !== cursor.draft) {
    specs.push({
      kind: 'draft',
      text: snapshot.draft?.text ?? '',
      revision: snapshot.draft?.revision ?? 0,
    });
  }
  // 流已收场（无 live 轮）：富增量无可指轮，静默零增量；落盘内容由下一次 snapshot 覆盖。
  if (!live || !next.roundId) return { specs, next, resync: false };
  const roundId = next.roundId;

  if (cursor.roundId !== roundId) {
    // 新轮整轮基础事实：用户气泡先于正文/过程事件上屏——轮锚已确立，真实 ts 同源可取。
    // 只在 userMessage 存在时产（resume 轮无 seed 且落盘未补时整轮本就不并入，见 mergeLiveRound）。
    if (live.userMessage) {
      specs.push({
        kind: 'user_message',
        roundId,
        userMessage: live.userMessage,
        ...(live.createdAt ? { createdAt: live.createdAt } : {}),
      });
    }
    if (next.text.length > 0) specs.push({ kind: 'append_text', roundId, text: next.text });
    for (const event of live.processEvents ?? []) {
      specs.push({ kind: 'process_event', roundId, event });
    }
    return { specs, next, resync: false };
  }

  // 前缀差分：只在正文单调追加时发后缀；回退标 resync 让桥补快照全量重建（手机端全量替换语义）
  const broken = cursor.text.length > 0 && !next.text.startsWith(cursor.text);
  if (!broken && next.text.length > cursor.text.length) {
    specs.push({ kind: 'append_text', roundId, text: next.text.slice(cursor.text.length) });
  }
  // 事件按轮内 seq 过滤；序号不回退（内核单调打标），故 `>` 即严格新增
  for (const event of live.processEvents ?? []) {
    if (event.seq > cursor.eventSeq) specs.push({ kind: 'process_event', roundId, event });
  }
  return { specs, next, resync: broken };
}

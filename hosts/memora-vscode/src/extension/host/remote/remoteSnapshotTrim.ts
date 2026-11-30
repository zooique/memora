/**
 * 远程快照裁剪（§6.4 `TrimmedRound`）—— 出桥前的唯一裁剪点（纯函数，无 IO / 无 vscode 依赖）
 *
 * 设计源：docs/方案-手机远程控制-20261110.md
 *   - §6.4 第 1 条：`turn_update` 每次携带完整 `rounds[]`（含 `assistantLog` 全文 + 全部
 *     `processEvents`），手机上等于每步重传整段历史 ⇒ 下发前必须裁剪；
 *   - §6.4 第 2 条：`attachmentUris` 是 `asWebviewUri` 产物，手机 origin 不同必然 404
 *     ⇒ **一律不下发**，改走 blob 通道（尚未实现）。
 *
 * 为什么收成纯函数而不是散在宿主适配里：回环档与 LAN 档各有一份投影实现，
 * 若各自裁剪一次，两份上限必然漂移；收在这里后桥的 `pushSnapshot` 单点调用，
 * 任何宿主实现自动共享同一口径。
 */

import type { RoundView } from '../../../shared/protocol.js';
// 派发记录解析的唯一实现（与 PC 派活卡同一判据：内核 ok + 回执业务 ok:true 才算受理）。
// 放在 webview/helpers 是既有落点；本文件只调用、不复制解析规则（第二份判据必漂移）。
import { dispatchedSidTextsFromEvents } from '../../../webview/helpers/processEventText.js';

/**
 * 每轮保留的最近过程事件条数（单一常量）
 *
 * 取值口径：手机首屏只需「最近发生了什么」，更早的历史由后续 blob 通道按需拉取。
 * 与 §6.7 的 500 条 / 2MB **补洞窗口不是同一个量**——那个是断线重连的增量回放窗口，
 * 这里是快照体积上限；两者不合并，避免「调一个顺手改了另一个」。
 */
export const TRIMMED_RECENT_EVENTS = 50;

/** 每轮保留的最近 `assistantLog` 段数（跨暂停-续跑的前序段；末段在 `assistantMessage`） */
export const TRIMMED_RECENT_LOG = 20;

/**
 * 本轮成功派发的记录（出桥投影；派活卡的轮锚真源）
 *
 * 为什么由宿主投影而不是手机解析：快照对 `processEvents` 只留尾部 N 条，
 * 派发事件一旦被裁断，手机就拼不出「这轮派了哪些会话」。轮内过程事件是**持久化且未裁剪**
 * 的记录（真源），宿主在出桥前把它投影成这个小字段，手机照记录贴卡即可。
 *
 * 字段与 `webview/helpers/processEventText.ts` 的 `DispatchedSidText` 同形；
 * `text` 是派活原文（跨会话定位锚），缺省 = 该次调用没有原文。
 */
export interface DispatchedToRecord {
  /** 目标工作会话 id */
  sid: string;
  /** 派发形态：派给已有会话 / 新建会话后首轮 */
  via: 'delegate' | 'create';
  /** 派活原文（缺省 = 不产定位锚，点击只打开会话） */
  text?: string;
}

/**
 * 出桥的单轮投影（§6.4 `TrimmedRound`）
 *
 * 相对 `RoundView` 的四处差异：
 *   ① `attachmentUris` **整键删除**（不是置 `undefined`——键存在本身就会诱导消费方去拼地址）；
 *   ② `processEvents` / `assistantLog` 只保留最近 N 条；
 *   ③ 发生裁剪时带 `truncated` 计数（缺省 = 未裁剪）；
 *   ④ 新增 `dispatchedTo`（本轮派发记录；由裁剪前的完整事件解析，见 {@link DispatchedToRecord}）。
 *
 * `truncated` 是 blob 通道落地前**唯一的诚实信号**：手机据此知道「这不是全部历史」，
 * 不得把它当完整轮次渲染。它不携带原文，不构成第二个真源。
 */
export type TrimmedRound = Omit<RoundView, 'attachmentUris' | 'processEvents' | 'assistantLog'> & {
  /** 最近 N 条过程事件（原数组未超限时逐字保留） */
  processEvents?: RoundView['processEvents'];
  /** 最近 N 段前序回答（原数组未超限时逐字保留） */
  assistantLog?: RoundView['assistantLog'];
  /**
   * 本轮成功派发的会话记录（缺省 = 本轮无派发 / 旧数据不可解析）
   *
   * 由**裁剪前的完整过程事件**解析而来 ⇒ 过程事件被裁光或整键关闭本字段仍在，
   * 这正是「手机不再靠被裁的事件流水猜轮锚」的落点。
   */
  dispatchedTo?: DispatchedToRecord[];
  /** 被裁掉的更早条目数（0 / 缺省 = 未裁剪；两者都 > 0 时才会出现该字段） */
  truncated?: { processEvents: number; assistantLog: number };
};

/**
 * 把一轮 webview 投影裁成出桥形态
 *
 * 不修改入参（`projectSession` 的产物可能被 webview 侧继续使用），返回新对象；
 * 未超限的数组**原样引用**（不做无意义的拷贝，顺序与内容逐字不变）。
 *
 * 除裁剪外，本函数还做一项**新增投影**：把裁剪前的完整过程事件解析成
 * `dispatchedTo`（本轮派发了哪些会话），供手机贴派活卡——手机侧事件被裁也不丢轮锚。
 *
 * @param round 宿主投影出的单轮（`RoundView`）
 * @param includeProcessEvents 是否下发过程事件明细；缺省 true。§6.8 能力门控源头之一：
 *   关闭时**整键删除** `processEvents`（不是留空数组——空数组会诱导消费方当成「本轮无事件」）；
 *   派发记录不受该门控影响（它是事实投影，不是明细）
 */
export function trimRound(round: RoundView, includeProcessEvents = true): TrimmedRound {
  // ① 先浅拷贝再**整键删除**附件 URL：保留键（哪怕值为 undefined）会诱导消费方去拼地址
  const trimmed = { ...round } as TrimmedRound & {
    attachmentUris?: RoundView['attachmentUris'];
    processEvents?: RoundView['processEvents'];
  };
  delete trimmed.attachmentUris;
  if (!includeProcessEvents) delete trimmed.processEvents;
  // ② 过程事件：只留尾部（`slice(-0)` 会返回整段，故 0 条时单独处理）
  const { processEvents, assistantLog } = round;
  if (includeProcessEvents && processEvents !== undefined) {
    trimmed.processEvents =
      processEvents.length > TRIMMED_RECENT_EVENTS
        ? processEvents.slice(-TRIMMED_RECENT_EVENTS)
        : processEvents;
  }
  // ③ 前序回答段：同上
  if (assistantLog !== undefined) {
    trimmed.assistantLog =
      assistantLog.length > TRIMMED_RECENT_LOG
        ? assistantLog.slice(-TRIMMED_RECENT_LOG)
        : assistantLog;
  }
  // ④ 派发记录：从**裁剪前**的完整事件解析（与能力门控 / 50 条上限无关）——
  //    它是「这轮派了谁」的事实投影，不是过程事件明细；手机据此贴卡，不再猜。
  const dispatchedTo = dispatchedSidTextsFromEvents(round.processEvents ?? []).map((item) => ({
    sid: item.sid,
    via: item.via,
    ...(item.text ? { text: item.text } : {}),
  }));
  if (dispatchedTo.length > 0) trimmed.dispatchedTo = dispatchedTo;
  // ⑤ 裁剪发生时才带计数（未裁剪的快照形状与升级前一致，少一个可选字段）
  const droppedEvents = includeProcessEvents
    ? (processEvents?.length ?? 0) - (trimmed.processEvents?.length ?? 0)
    : 0;
  const droppedLog = (assistantLog?.length ?? 0) - (trimmed.assistantLog?.length ?? 0);
  if (droppedEvents > 0 || droppedLog > 0) {
    trimmed.truncated = { processEvents: droppedEvents, assistantLog: droppedLog };
  }
  return trimmed;
}

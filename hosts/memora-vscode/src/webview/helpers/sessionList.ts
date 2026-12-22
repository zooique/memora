/**
 * session_list_data 的唯一构建点：SessionMeta + 末位轮状态 → 列表 DTO。
 *
 * - 排除调用方传入的 currentSessionId 与 assistantSessionId；远程列表传空 currentSessionId，
 *   因而不排除手机端当前会话。排除只影响投影，不删除存储。
 * - origin='hosted' 的工作会话仍在列表中，并原样下发 origin；只有助手窗自身那条会话被排除。
 * - 按 updatedAt 降序；已有 meta 的会话在新轮登记时刷新它，无 meta 的占位会话取会话 ID 日期。
 *   archivedIds 是分组标记，sessions 不按归档或 origin 拆成多份。
 * - lastOutcome 读取末位轮的 RoundStatus 后映射，不向 SessionMeta 写第二份终态；
 *   未注入读取口或查不到状态时为 undefined，消费端不渲染终态。
 */
import {
  isRoundSettled,
  isRoundSuccessful,
  type SessionMeta,
  type RoundStatus,
  type IRoundStore,
} from '@zooique/memora';
import { sessionDisplayTitle, type SessionTitleL10n } from '../../extension/host/sessionTitle.js';
import { hasRoundStatusIndex } from '../../extension/host/workspaceRoundStore.js';
import type { HostSessionStore } from '../../extension/host/sessionStore.js';
import { readSessionRolePackName } from '../../extension/host/sessionRolePack.js';
import type { ExtensionToWebviewMessage } from '../../shared/protocol.js';

/** `session_list_data` 消息类型（从协议联合中提取，宿主不另写一份 DTO） */
type SessionListMessage = Extract<ExtensionToWebviewMessage, { type: 'session_list_data' }>;

/** 构建 session_list_data；currentSessionId 传空串时不按当前会话排除。 */
export function buildSessionListMessage(
  store: HostSessionStore,
  currentSessionId: string,
  l10n: SessionTitleL10n,
  readLastRoundStatus?: (roundId: string) => RoundStatus | undefined,
  assistantSessionId?: string,
): SessionListMessage {
  // 排序与协议注释同源；origin/archived 只下发标记，由消费端分组，不在此拆列表。
  const metas = store
    .listSessionMetas()
    .filter((m) => m.sessionId !== currentSessionId && m.sessionId !== assistantSessionId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return {
    type: 'session_list_data',
    sessions: metas.map((meta) => toSessionSummary(store, meta, l10n, readLastRoundStatus)),
    archivedIds: store.listArchivedIds(),
  };
}

/** webview 列表推送的读口与投递口。 */
export interface SessionListPushDeps {
  store: HostSessionStore;
  currentSessionId: string;
  l10n: SessionTitleL10n;
  /** 支持状态索引时才投影 lastOutcome。 */
  roundStore?: IRoundStore;
  assistantSessionId?: string;
  post: (msg: SessionListMessage) => void;
}

/**
 * webview 与远程列表共用同一状态索引探测；不支持时返回 undefined，
 * 由调用方将 lastOutcome 置为 undefined，而不是各自实现探测导致投影不一致。
 */
export function makeLastRoundStatusReader(
  roundStore?: IRoundStore,
): ((roundId: string) => RoundStatus | undefined) | undefined {
  return roundStore && hasRoundStatusIndex(roundStore)
    ? (roundId: string) => roundStore.getStatus(roundId)
    : undefined;
}

/** 读取末位轮状态索引并推送列表；不加载整轮正文，探测失败时不投影 lastOutcome。 */
export function postSessionList(deps: SessionListPushDeps): void {
  const readLastRoundStatus = makeLastRoundStatusReader(deps.roundStore);
  deps.post(
    buildSessionListMessage(
      deps.store,
      deps.currentSessionId,
      deps.l10n,
      readLastRoundStatus,
      deps.assistantSessionId,
    ),
  );
}

/**
 * complete → completed；已收场的停 turn → interrupted；历史 `error` → unsettled；
 * **`pending`（正在跑）不下发**——「上一轮结局」在轮收场前根本不存在，硬塞 `unsettled`
 * 就是把「正在跑」写成「上次未正常结束」（真机实测：轮还在跑，手机列表已挂「未收场」）。
 * PC 侧不怕这一格是因为它有实时活跃度（`pending` 压过 `lastOutcome`）；手机没有活跃度源，
 * 只能靠「不下发」保持诚实——手机 `_outcomeLabel` 对缺省值不渲染任何标签。
 * 成功与收场判据必须调用内核函数，避免宿主另写状态比较。
 * unsettled 不表示「暂停中、可续跑」：暂停检查点只在内存，重启后不可续跑。
 */
function toLastOutcome(status: RoundStatus): 'completed' | 'interrupted' | 'unsettled' | undefined {
  if (isRoundSuccessful(status)) return 'completed';
  if (isRoundSettled(status)) return 'interrupted';
  // 到这里只剩 pending / error：error 是历史数据里「未收场」的既有形态，语义仍成立；
  // pending 还没收场，没有结局可报。
  return status === 'error' ? 'unsettled' : undefined;
}

/** 单条会话摘要投影；字段口径以 protocol.ts 的 session_list_data 为准。 */
function toSessionSummary(
  store: HostSessionStore,
  meta: SessionMeta,
  l10n: SessionTitleL10n,
  readLastRoundStatus?: (roundId: string) => RoundStatus | undefined,
): SessionListMessage['sessions'][number] {
  // roundIds 有序，末位轮即最近一次执行；不另存 currentRoundId。
  const roundIds = store.getRoundIds(meta.sessionId);
  const lastRoundId = roundIds[roundIds.length - 1];
  const lastStatus =
    lastRoundId && readLastRoundStatus ? readLastRoundStatus(lastRoundId) : undefined;
  return {
    sessionId: meta.sessionId,
    // 占位标题只在读点生成，不写回 meta。
    title: sessionDisplayTitle(meta.sessionId, meta, l10n),
    // 已有 meta 时新轮登记刷新 updatedAt；占位 meta 取会话 ID 日期，改名不刷新。
    updatedAt: meta.updatedAt,
    messageCount: meta.messageCount,
    keyTopics: meta.keyTopics,
    summary: meta.summary,
    // 只归一化并下发会话记录中的名字，不检查该角色包当前是否仍安装。
    activeRolePackName: readSessionRolePackName(store, meta.sessionId),
    // undefined 即用户会话（含历史数据），不是「来源未知」；消费端按 user 解释。
    origin: meta.origin,
    lastOutcome: lastStatus ? toLastOutcome(lastStatus) : undefined,
  };
}

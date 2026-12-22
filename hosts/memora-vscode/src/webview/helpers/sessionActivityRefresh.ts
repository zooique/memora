/**
 * 面板活跃度刷新的整体流程（`WORK-PROJECTION-MOVE-1` 同族：**先腾行、后加功能**）
 *
 * 这里只搬「读口装配 → 盖章列表 → 判据去重 → 投递」这条流水线的编排，判据本体仍在
 * `sessionActivity` / `dispatchedSessions`（单点不变）。外置的理由和当初 settingsStatusPush
 * 一样：`chatPanel.ts` 有 2200 行闸（只降不升），而这段编排每加一个来源就长三行。
 */
import type {
  SessionActivityPushResult,
  SessionActivityInputs,
  SessionActivitySnapshot,
} from './sessionActivity.js';
import { pushPanelSessionActivity } from './sessionActivity.js';
import type { DispatchedSessionsSources, DispatchedSession } from './dispatchedSessions.js';
import { collectDispatchedSessions } from './dispatchedSessions.js';

/** 刷新所需的全部读口（与面板字段一一对应，面板不在此处持有任何判据） */
export interface PanelActivityRefreshSources {
  /** 助手会话 id（派活归属锚点；未建 = undefined） */
  assistantId: string | undefined;
  /** 本进程创建者账本（实时） */
  childrenOf: DispatchedSessionsSources['childrenOf'];
  /** 会话轮 id 列表（反查用） */
  readRoundIds: DispatchedSessionsSources['readRoundIds'];
  /** 按轮 id 读整轮 */
  readRound: DispatchedSessionsSources['readRound'];
  /** 全部会话 id（反查候选面） */
  listSessionIds: DispatchedSessionsSources['listSessionIds'];
  /** 会话展示名真源 */
  titleFor: DispatchedSessionsSources['titleFor'];
  /** 会话最近 turn 时间（真源 = SessionMeta.updatedAt） */
  lastTurnAt: DispatchedSessionsSources['lastTurnAt'];
  /** 侧栏当前显示的会话 */
  currentSessionId: string;
  /** 已装配实例的会话（遍历面来源之一） */
  agentSessionIds: Iterable<string>;
  /** 已建 ask 协调器的会话（遍历面来源之一） */
  askSessionIds: Iterable<string>;
  isStreaming: SessionActivityInputs['isStreaming'];
  isWaiting: SessionActivityInputs['isWaiting'];
  /** 上一次成功投递的序列化快照（去重基准） */
  lastSerialized: string | undefined;
  /** 上一次已通知的派活集合签名 */
  lastDispatchSignature: string | undefined;
  /** 派活集合签名变化回调（远程桥重推列表） */
  onDispatchSetChanged?: () => void;
  /** true = 忽略去重强制重发（视图重建 / webview ready） */
  force: boolean;
  /** 投递口（面板绑定到当前主视图） */
  post: (snapshot: SessionActivitySnapshot) => void;
}

/**
 * 重算并推送活跃度快照
 *
 * 盖章列表只在本会话有助手归属时才算：没有助手会话 ⇒ 不存在派活面（空列表，不编造）。
 *
 * @param sources 读口装配
 * @returns 两个去重基准（整帧序列化 + 派活签名），调用方各自存回去供下次比较
 */
export function refreshPanelSessionActivity(
  sources: PanelActivityRefreshSources,
): SessionActivityPushResult {
  const dispatchedSessions: DispatchedSession[] = sources.assistantId
    ? collectDispatchedSessions({
        orchestratorId: sources.assistantId,
        childrenOf: sources.childrenOf,
        readRoundIds: sources.readRoundIds,
        readRound: sources.readRound,
        listSessionIds: sources.listSessionIds,
        titleFor: sources.titleFor,
        lastTurnAt: sources.lastTurnAt,
      })
    : [];
  return pushPanelSessionActivity({
    currentSessionId: sources.currentSessionId,
    agentSessionIds: sources.agentSessionIds,
    askSessionIds: sources.askSessionIds,
    excludeSessionIds: [sources.assistantId],
    isStreaming: sources.isStreaming,
    isWaiting: sources.isWaiting,
    titleFor: sources.titleFor,
    dispatchedSessions,
    lastSerialized: sources.lastSerialized,
    force: sources.force,
    assistantSid: sources.assistantId,
    lastDispatchSignature: sources.lastDispatchSignature,
    onDispatchSetChanged: sources.onDispatchSetChanged,
    post: sources.post,
  });
}

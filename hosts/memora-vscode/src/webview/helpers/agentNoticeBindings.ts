/**
 * 会话级可观测事件的装订表（`E5` / 外置守 max-lines）
 *
 * 判据不在这里：这里只回答「哪些内核事件要接哪个处理器」。绑定形态（先 `off` 再 `on`、
 * 解绑闭包收进作用域）由面板传进来的 `on` 提供——因为幂等语义与作用域是面板的生命周期，
 * 装订表只该是一个可读的清单。
 *
 * 为何必须清单化：内核新增 / 删除事件时，遗漏订阅表现为「事件发了没人听」的静默缺口（无编译错）。
 * 清单集中在一处才便于与 `AGENT_EVENTS` 对拍（`protocolGuard` 的 V-2 守卫扫的就是面板内订阅）。
 */
import type { AgentEventMap } from '@zooique/memora';

/** 装订所需的处理器集合（真源 = 面板的 `chatNoticeOps` 实例） */
export interface AgentNoticeHandlers {
  onSessionError: (p: AgentEventMap['sessionError']) => void;
  onSessionResumeFailed: (p: AgentEventMap['sessionResumeFailed']) => void;
  onSessionResumeBlocked: (p: AgentEventMap['sessionResumeBlocked']) => void;
  onSessionPauseTimedOut: (p: AgentEventMap['sessionPauseTimedOut']) => void;
  onContextTruncated: (p: AgentEventMap['contextTruncated']) => void;
  onContextCompressed: (p: AgentEventMap['contextCompressed']) => void;
  onArchiveFailed: (p: AgentEventMap['archiveFailed']) => void;
  onSessionArchived: (p: AgentEventMap['sessionArchived']) => void;
  onRolePackSwitched: (p: AgentEventMap['rolePackSwitched']) => void;
  onWorkProjectionGenerated: (p: AgentEventMap['workProjectionGenerated']) => void;
  onConfigReloaded: (p: AgentEventMap['configReloaded']) => void;
  onArchiveModeChanged: (p: AgentEventMap['archiveModeChanged']) => void;
  onRolePackSwitchLocked: (p: AgentEventMap['rolePackSwitchLocked']) => void;
  onMemoryRecalled: (p: AgentEventMap['memoryRecalled']) => void;
  onInputTooLarge: (p: AgentEventMap['inputTooLarge']) => void;
  onSessionForked: (p: AgentEventMap['sessionForked']) => void;
  onSessionPaused: (p: AgentEventMap['sessionPaused']) => void;
  onSessionResumed: (p: AgentEventMap['sessionResumed']) => void;
  onSessionRecovered: (p: AgentEventMap['sessionRecovered']) => void;
  onSessionTitleUpdated: (p: AgentEventMap['sessionTitleUpdated']) => void;
  /** 后台任务自然终态（真源 = 面板的 `_snapshots.onTaskSettled`） */
  onTaskSettled: (p: AgentEventMap['backgroundTaskSettled']) => void;
}

/** 装订器：先 off 再 on（幂等），解绑闭包由面板收进作用域 */
export type AgentEventBinder = <K extends keyof AgentEventMap>(
  event: K,
  handler: (payload: AgentEventMap[K]) => void,
) => void;

/** 处理器集合里除「后台任务终态」以外的部分（真源 = 面板的 `chatNoticeOps` 实例） */
export type AgentNoticeMethods = Omit<AgentNoticeHandlers, 'onTaskSettled'>;

/**
 * 装订入口
 *
 * @param notice 会话级处理器集合（`chatNoticeOps` 实例）
 * @param onTaskSettled 后台任务终态处理器（真源 = 面板的 `_snapshots.onTaskSettled`）
 * @param on 装订器（先 off 再 on 幂等 + 解绑闭包进作用域）
 */
export function registerAgentNoticeHandlers(
  notice: AgentNoticeMethods,
  onTaskSettled: (payload: AgentEventMap['backgroundTaskSettled']) => void,
  on: AgentEventBinder,
): void {
  on('sessionError', notice.onSessionError);
  on('sessionResumeFailed', notice.onSessionResumeFailed);
  on('sessionResumeBlocked', notice.onSessionResumeBlocked);
  on('sessionPauseTimedOut', notice.onSessionPauseTimedOut);
  // 低扰信息（截断/压缩/归档失败）→ info 级提示条
  on('contextTruncated', notice.onContextTruncated);
  // LLM 主动压缩（与 contextTruncated 的内核自动截断区分）
  on('contextCompressed', notice.onContextCompressed);
  on('archiveFailed', notice.onArchiveFailed);
  // 归档写入成功 → 重拉会话列表（条目摘要 / keyTopics 否则停在切走时的快照）
  on('sessionArchived', notice.onSessionArchived);
  // 角色包切换 → UI 角色选择器实时对齐（内核粘性切换 / 显式激活）
  on('rolePackSwitched', notice.onRolePackSwitched);
  // 后台任务自然终态 → 推 UI 快照（脱管后周期推送点都已过、也没有 kill 动作）
  on('backgroundTaskSettled', onTaskSettled);
  // 项目切换：projectSwitched 随内核 PR-SWITCH-1 退役（多项目改为各建一个 Agent），勿加回
  on('workProjectionGenerated', notice.onWorkProjectionGenerated);
  on('configReloaded', notice.onConfigReloaded);
  on('archiveModeChanged', notice.onArchiveModeChanged);
  on('rolePackSwitchLocked', notice.onRolePackSwitchLocked);
  on('memoryRecalled', notice.onMemoryRecalled);
  on('inputTooLarge', notice.onInputTooLarge);
  on('sessionForked', notice.onSessionForked);
  // 删后注记：dedupCompleted 已随 GOVERNANCE-SRC-1 退役，勿加回
  on('sessionPaused', notice.onSessionPaused);
  on('sessionResumed', notice.onSessionResumed);
  on('sessionRecovered', notice.onSessionRecovered);
  // SSOT 标题同步：LLM 自动生成标题后刷新 webview 顶部标题
  on('sessionTitleUpdated', notice.onSessionTitleUpdated);
}

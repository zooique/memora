/**
 * 对话面板的轮次取证与角色投影（自 chatPanel 外置，守 max-lines 只降不升）
 *
 * 两块都是纯投影（读内核状态 → 组装协议载荷），不含面板状态机；调用点保留在面板，
 * 本模块只做拼装，避免两处口径漂移。
 */
import { resolveContextWindow, type Agent, type ProcessMetaPayload } from '@zooique/memora';
import type { ExtensionToWebviewMessage, LlmProviderConfig } from '../../shared/protocol.js';
import { roleDisplayName } from './roleDisplayName.js';
import { activeTeamForProtocol, capabilityBadgePayload } from './roleCapabilityProjection.js';

/**
 * 组装轮次 meta 取证包（生效值快照；口径见原 chatPanel.buildRoundMeta 注释）
 *
 * @param providerConfig 流首取到的激活 Provider 配置快照
 * @param agent 本流实例
 * @param activeProviderDisplayName 活跃 Provider 展示名
 * @param fallbackActiveName ProviderStore 当前激活名（展示名为空时回落）
 */
export function buildRoundMetaOf(
  providerConfig: LlmProviderConfig | undefined,
  agent: Agent,
  activeProviderDisplayName: string,
  fallbackActiveName: string,
): ProcessMetaPayload {
  const role = roleDisplayName(agent.rolePackManager?.activeName ?? '', agent) || 'AI';
  const llm = activeProviderDisplayName || fallbackActiveName || '';
  const model = providerConfig?.model;
  const reasoningMode = agent.rolePackManager?.getActive()?.strategy.act?.multiStepReasoning;
  return {
    role,
    llm,
    model,
    contextWindow: resolveContextWindow(providerConfig?.contextWindow),
    maxTokens: agent.getEffectiveMaxTokens() ?? providerConfig?.maxTokens,
    reasoningEffort: reasoningMode === 'manual' ? 'low' : undefined,
    providerKind: 'openai-compatible',
  };
}

/**
 * 推送能力徽章（角色切换后能力面随之变化；投影真源在 roleCapabilityProjection）
 *
 * @param postToSession 会话定向投递
 * @param agent 目标 Agent
 * @param sessionId 目标会话 id
 */
export function postCapabilityBadgeTo(
  postToSession: (sessionId: string, msg: ExtensionToWebviewMessage) => void,
  agent: Agent | undefined,
  sessionId: string,
): void {
  const badge = capabilityBadgePayload(agent);
  if (badge) postToSession(sessionId, badge);
}

/**
 * 投影一条 `chat_role_pack`（角色徽章 / 选择器当前项的唯一上屏点）
 *
 * @param postToSession 会话定向投递
 * @param name 角色包名（空 = 清标签）
 * @param traitsAgent 读取 traits 的 Agent
 * @param displayAgent 反查展示名 / team 的 Agent
 * @param sessionId 目标会话 id
 */
export function postRolePackProjection(
  postToSession: (sessionId: string, msg: ExtensionToWebviewMessage) => void,
  name: string | undefined,
  traitsAgent: Agent | undefined,
  displayAgent: Agent | undefined,
  sessionId: string,
): void {
  if (!name) {
    postToSession(sessionId, { type: 'chat_role_pack', rolePack: '', traits: undefined });
    return;
  }
  postToSession(sessionId, {
    type: 'chat_role_pack',
    rolePack: roleDisplayName(name, displayAgent),
    traits: traitsAgent?.rolePackManager?.getActive()?.traits,
    team: activeTeamForProtocol(displayAgent),
  });
}

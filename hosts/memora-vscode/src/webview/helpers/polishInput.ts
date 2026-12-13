/**
 * 输入框润色执行面（自 chatPanel 外置）
 *
 * 风格来源固定为**发起会话**当前角色包的 personaBasePrompt；回执也只投回该会话。
 * requestId 原样回传，由发起视图认领，避免同会话双视图或切会话后的旧回执改写别的输入框。
 */
import { l10n } from 'vscode';
import type { Agent } from '@zooique/memora';
import type { ExtensionToWebviewMessage } from '../../shared/protocol.js';
import { toNoticeText } from '../../extension/host/noticeText.js';

export interface PolishInputDeps {
  /** 按发起时的 sid 装配 / 读取 Agent；实现不得在 await 后改读侧栏当前会话 */
  agentForSession: (sessionId: string) => Promise<Agent | undefined>;
  /** 空 sid 的历史调用兜底（草稿 / 直注测试）；生产有会话时不走这里 */
  agentForEmptySession: () => Promise<Agent | undefined>;
  postToSession: (sessionId: string, message: ExtensionToWebviewMessage) => void;
  currentSessionId: () => string;
}

export async function polishInput(
  deps: PolishInputDeps,
  text: string,
  sessionId: string,
  requestId?: string,
): Promise<void> {
  const targetSessionId = sessionId || deps.currentSessionId();
  const receiptId = requestId === undefined ? {} : { requestId };
  const fail = (message: string): void =>
    deps.postToSession(targetSessionId, {
      type: 'polish_input_result',
      ok: false,
      message,
      ...receiptId,
    });

  try {
    const agent = targetSessionId
      ? await deps.agentForSession(targetSessionId)
      : await deps.agentForEmptySession();
    if (!agent) {
      fail(l10n.t('Memora: Agent is not ready; retry shortly'));
      return;
    }
    const polisher = agent.polish;
    if (!polisher) {
      fail(l10n.t('Polish service unavailable'));
      return;
    }

    // personaBasePrompt = 角色包「正文 + 规则」的既有装配真源；不在宿主另建风格映射表。
    const styleHint = agent.rolePackManager?.getActive()?.personaBasePrompt;
    const result = await polisher.polish(text, undefined, styleHint);
    deps.postToSession(targetSessionId, {
      type: 'polish_input_result',
      ok: true,
      text: result.changed && result.polished ? result.polished : text,
      ...receiptId,
    });
  } catch (err) {
    fail(toNoticeText(err));
  }
}

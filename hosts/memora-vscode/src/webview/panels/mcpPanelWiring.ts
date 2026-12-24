/**
 * MCP 页与设置面板之间的接线外置（S1b：为权限页腾 settingsPanel 的 max-lines 预算）
 *
 * 语义原样搬运自 settingsPanel 的 `pushMcpStatus` / `mcpOpsDeps`（两份实现会分叉，故只留这一份）：
 *   - 状态快照真源 = runtime.getMcpServerStatus(readMcpServers())；
 *   - `connect` 走懒装配 + `reconcileMcpConfig`（按当前配置追平运行态）；
 *   - `restart` 只走已装配实例（不懒装配）；
 *   - S1b 新增 `onServerAdded`：新 server 进池后回调「进池即弹一次」（宿主提示挂载去向）。
 */
import * as vscode from 'vscode';
import type { Agent } from '@zooique/memora';
import {
  getMcpServerStatus,
  reconcileMcpConfig,
  restartMcpServer,
} from '../../extension/host/mcp/runtime.js';
import { readMcpServers, readMcpToolAllowlist } from '../../extension/mcpConfig.js';
import type { ExtensionToWebviewMessage, McpWriteAckDto } from '../../shared/protocol.js';
import type { McpOpsDeps } from './mcpServerOps.js';

/** 面板提供给 MCP 页的读口 / 投递口（全部现读闭包，避免缓存成第二份状态） */
export interface McpPanelPort {
  post: (msg: ExtensionToWebviewMessage) => void;
  /** 懒装配当前会话 Agent（失败由窗口层提示；这里只给 undefined） */
  ensureAgent: () => Promise<Agent | undefined>;
  /** 探视已登记实例（不装配） */
  peekAgent: () => Agent | undefined;
  /** 新 server 进池后回执（S1b 进池即弹一次） */
  onServerAdded: (names: readonly string[]) => void | Promise<void>;
}

/** 推送 MCP 状态快照（`ack` 只在写操作收尾那次带；视图按 reqId 认领） */
export function pushMcpStatusOf(port: McpPanelPort, ack?: McpWriteAckDto): void {
  const configured = readMcpServers();
  const { servers, omitted } = getMcpServerStatus(configured);
  port.post({ type: 'mcp_status', servers, omitted, ...(ack ? { ack } : {}) });
}

/**
 * 构造 MCP 写操作依赖（注入给 mcpServerOps —— 写操作实现不持有 panel 实例）
 *
 * 三件事都是回调注入：回推 / 回执 / 重启/接入。`restart` 只走**已装配**的 agent
 * （不懒装配：重启是「恢复现有运行时」，不该顺手把 Agent 拉起来）；`connect` 正相反，
 * 它就是「待接入」那张卡的唯一出路——走 `ensureAgent()`（与对话面板共用同一
 * `AgentRegistry` 按会话取用面，不会出现第二个 MCP 运行时）。
 */
export function mcpOpsDepsOf(port: McpPanelPort): McpOpsDeps {
  return {
    // ack 原样透传：写操作的收尾回执只在「带着 ack 的那一次」回推里有（视图按 reqId 认领）
    pushStatus: (ack) => pushMcpStatusOf(port, ack),
    notice: (level, message) => port.post({ type: 'notice', level, message }),
    onServerAdded: port.onServerAdded,
    connect: async () => {
      // 「接入」= 按当前配置让运行态追平（pending 的判据 = 「该名没进 applied」，
      // 本动作就是让它进 applied）。**不能**拿「Agent 是否装配过」当完成条件：
      // 装配早于配置变更 / 热更被静默跳过时两者会同时成立，按钮就成了假动作。
      const agent = await port.ensureAgent();
      // ensureAgent 的失败已在窗口层提示过（无工作区 → warning / 装配异常 → error），
      // 这里只补一条指向它的回执：让用户知道「点了接入、没成功」而不是按钮失灵。
      if (!agent) {
        return {
          ok: false,
          error: vscode.l10n.t('Assembly did not complete (see the window notice)'),
        };
      }
      const result = await reconcileMcpConfig(agent, readMcpServers(), {
        allowlist: readMcpToolAllowlist(),
      });
      // 差分内部已 notifyStatus；这里兜底再推一次，覆盖「状态无变化时监听器不触发」的路径
      pushMcpStatusOf(port);
      return result;
    },
    restart: async (name) => {
      // 只探视已登记实例：未装配时「按当前配置启动」是下次装配的天然行为，不为重启而装配
      const agent = port.peekAgent();
      if (!agent) {
        return {
          ok: false,
          error: vscode.l10n.t(
            'Agent not assembled (it starts with the current config on the next assembly; no restart needed)',
          ),
        };
      }
      // 日志/版本不在此传：runtime 沿用最近一次应用配置时的注入值（单点，不为此加面板字段）
      return restartMcpServer(agent, name);
    },
  };
}

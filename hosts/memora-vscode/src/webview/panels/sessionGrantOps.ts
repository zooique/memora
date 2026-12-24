/**
 * 输入区会话授权（S2 · `session_grant` 消息的唯一实现 · 只覆盖工具面）
 *
 * 语义边界（方案 §5.4 / §7 S2 / §8.2）：
 *   - 真源 = 本模块闭包内的**宿主内存集合**，随会话销毁、切会话清空、不落盘
 *     （不写 `memora.mounts`、不写 `memora.mcpServers`，除非用户确认拉起未连接 server）；
 *   - 粒度 = server（与挂载表一致，不逐工具）；池面板列**已连接且当前角色未挂载**的 server
 *     （可直接勾选）以及**未连接但可拉起**（有效配置且非 running；`invalid` 不列）的池内 server
 *     （勾选先走 §5.4 确认，确认并拉起成功才写入授权）；
 *   - 下穿内核只走 `setAgentSessionGrantedServers`（来源 a），不改变模型路由依据（D3）；
 *   - 撤销 / 清空后立即重算展开集并推快照，pill 常驻由 webview 按 `granted` 非空渲染。
 *
 * 未连接 server 被指定（§5.4）：先弹一次性确认，确认后才启用配置并触发热更；拉起失败
 * 不改授权、错误走 notice + `failureLedger` 既有通道（runtime 启动失败已记账），不得静默。
 */
import * as vscode from 'vscode';
import { resolveMounts, type Agent } from '@zooique/memora';
import {
  MCP_SERVERS_KEY,
  readMcpServers,
  readMcpToolAllowlist,
} from '../../extension/mcpConfig.js';
import { readMounts } from '../../extension/host/mounts.js';
import { normalizeServerName } from '../../extension/host/mcp/mcpConfigGuard.js';
import {
  getMcpServerStatus,
  reconcileMcpConfig,
  setAgentSessionGrantedServers,
} from '../../extension/host/mcp/runtime.js';
import { choiceModal } from '../../extension/host/ui/confirmModal.js';
import { writeErrorText, writeSetting } from '../../extension/settingsWrite.js';
import type {
  ExtensionToWebviewMessage,
  SessionGrantActionPayload,
  SessionGrantStateDto,
} from '../../shared/protocol.js';

/** 会话授权操作依赖（由 chatPanel 注入；实现不持有 panel 实例） */
export interface SessionGrantDeps {
  /** 投递到对话 webview（当前显示会话） */
  post: (msg: ExtensionToWebviewMessage) => void;
  /** 当前显示会话的 Agent（未装配时 undefined） */
  getAgent: () => Agent | undefined;
  /** 懒装配并取回当前会话 Agent（未连接 server 确认拉起时用） */
  ensureAgent: () => Promise<void>;
  /** 当前会话激活角色包名（无激活返回 null） */
  activeRolePack: () => string | null;
  /** 当前显示会话 id（异步动作防跨会话串写） */
  getSessionId: () => string;
}

/** 会话授权宿主操作面（由 chatPanel 单实例持有） */
export interface SessionGrantOps {
  /** 处理上行 `session_grant` 动作（refresh / toggle） */
  handleAction(msg: SessionGrantActionPayload): Promise<void>;
  /** 重算并推送快照（webview 面板打开 / 宿主 ready 时用） */
  refresh(): void;
  /** Agent 装配完成后重放本会话授权并推送快照（不丢已授权 server） */
  onAgentReady(): void;
  /** 切会话：清空已授权集合并向新会话推送空快照 */
  clear(): void;
}

/** 把错误收成可见文案（notice 通道） */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 当前 MCP 池快照（配置 + 运行态）
 *
 * 每次现读模块真值，不缓存跨调用状态（配置可能在另一窗口变更）。
 */
function readServerStatuses() {
  return getMcpServerStatus(readMcpServers()).servers;
}

/**
 * 计算当前快照 + 规范化已授权集合
 *
 * 规范化规则：已授权 server 必须仍在池内且**当前角色未挂载**（已被挂载的授权冗余，
 * 直接摘除，避免撤销 pill 后行为无变化造成误解）；结果写回传入集合。
 *
 * @param granted 已授权集合（原地规范化）
 * @param activeRolePack 当前角色包名（null = 无激活角色 ⇒ 无已挂载项）
 */
function buildState(granted: Set<string>, activeRolePack: string | null): SessionGrantStateDto {
  const statuses = readServerStatuses();
  const mounted = new Set(
    activeRolePack ? resolveMounts(activeRolePack, readMounts()).servers : [],
  );
  const known = new Set(statuses.map((server) => server.name));
  for (const name of [...granted]) {
    if (!known.has(name) || mounted.has(name)) granted.delete(name);
  }
  return {
    granted: [...granted],
    candidates: statuses
      .filter((server) => server.state === 'running' && !mounted.has(server.name))
      .map((server) => server.name),
    // §5.4 未连接入口：池内未挂载、当前非 running 且配置有效（invalid 不列 = 拉起必然失败）；
    // 已授权者不在此列（仍随 granted 渲染并标「未连接」，取消勾选即撤销）
    disconnected: statuses
      .filter(
        (server) =>
          server.state !== 'running' &&
          server.state !== 'invalid' &&
          !mounted.has(server.name) &&
          !granted.has(server.name),
      )
      .map((server) => server.name),
  };
}

/** 错误必达（notice error；不静默吞） */
function noticeError(deps: SessionGrantDeps, message: string): void {
  deps.post({ type: 'notice', level: 'error', message });
}

/**
 * 创建会话授权宿主操作面
 *
 * @param deps 面板读口与回推通道
 */
export function createSessionGrantOps(deps: SessionGrantDeps): SessionGrantOps {
  /** 已授权的 server 名集合（会话层内存真源；仅当前显示会话有效） */
  const granted = new Set<string>();
  /** 会话纪元：clear / 切会话后丢弃在途异步动作的结果（防跨会话串写） */
  let epoch = 0;

  const stateMessage = (): { type: 'session_grant'; state: SessionGrantStateDto } => ({
    type: 'session_grant',
    state: buildState(granted, deps.activeRolePack()),
  });

  const applyToAgent = (): void => {
    const agent = deps.getAgent();
    if (agent) setAgentSessionGrantedServers(agent, [...granted]);
  };

  /** 规范化授权集合 → 同步内核执行器 → 推送快照（唯一收口：三处必须同序） */
  const syncAndPush = (): void => {
    const msg = stateMessage();
    applyToAgent();
    deps.post(msg);
  };

  /**
   * §5.4：未连接的池内 server 被指定 ⇒ 先问，确认后启用配置 + 触发热更
   *
   * @param name 归一后的 server 名
   * @returns 是否最终处于 running（true 才允许写入会话授权）
   */
  async function confirmAndConnect(name: string): Promise<boolean> {
    const choice = await choiceModal({
      message: vscode.l10n.t('"{0}" is not connected. Connect it now?', name),
      primaryLabel: vscode.l10n.t('Connect and grant'),
      secondaryLabel: vscode.l10n.t('Cancel'),
      detail: vscode.l10n.t(
        'Connecting starts this MCP server. If it fails, the error stays visible on the MCP page.',
      ),
    });
    if (choice !== 'primary') return false;
    const configs = readMcpServers();
    const index = configs.findIndex(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        normalizeServerName(item.name) === normalizeServerName(name),
    );
    if (index < 0) {
      noticeError(deps, vscode.l10n.t('MCP server "{0}" is not in the pool', name));
      return false;
    }
    if (configs[index]!.enabled === false) {
      const next = configs.map((item, i) => (i === index ? { ...item, enabled: true } : item));
      const written = await writeSetting(MCP_SERVERS_KEY, next);
      if (!written.ok) {
        noticeError(deps, writeErrorText(vscode.l10n.t('MCP configuration'), written));
        return false;
      }
    }
    let agent: Agent | undefined;
    try {
      await deps.ensureAgent();
      agent = deps.getAgent();
    } catch (err) {
      noticeError(deps, errorText(err));
      return false;
    }
    if (!agent) {
      noticeError(deps, vscode.l10n.t('Agent is not ready; the server was not connected'));
      return false;
    }
    const reconciled = await reconcileMcpConfig(agent, readMcpServers(), {
      allowlist: readMcpToolAllowlist(),
    });
    if (!reconciled.ok) {
      noticeError(
        deps,
        vscode.l10n.t(
          'Failed to connect "{0}": {1}',
          name,
          reconciled.error ?? vscode.l10n.t('unknown reason'),
        ),
      );
      return false;
    }
    const status = readServerStatuses().find((server) => server.name === name);
    if (!status || status.state !== 'running') {
      noticeError(
        deps,
        vscode.l10n.t(
          'Failed to connect "{0}": {1}',
          name,
          status?.error ?? status?.problem ?? vscode.l10n.t('unknown reason'),
        ),
      );
      return false;
    }
    return true;
  }

  async function handleAction(msg: SessionGrantActionPayload): Promise<void> {
    const token = epoch;
    const sessionId = deps.getSessionId();
    const stale = (): boolean => token !== epoch || sessionId !== deps.getSessionId();
    try {
      if (msg.action === 'toggle') {
        const name = typeof msg.server === 'string' ? msg.server.trim() : '';
        if (!name) throw new Error(vscode.l10n.t('MCP server name is empty'));
        if (msg.granted) {
          const found = readServerStatuses().find((server) => server.name === name);
          if (!found) {
            throw new Error(vscode.l10n.t('MCP server "{0}" is not in the pool', name));
          }
          if (found.state !== 'running') {
            const connected = await confirmAndConnect(name);
            if (stale()) return;
            if (!connected) {
              syncAndPush();
              return;
            }
          }
          granted.add(name);
        } else {
          granted.delete(name);
        }
      } else if (msg.action === 'refresh') {
        // 仅重算快照 + 重放，不改授权集合（规范化在 buildState 内完成）
      }
      if (stale()) return;
    } catch (err) {
      noticeError(deps, errorText(err));
    }
    if (stale()) return;
    syncAndPush();
  }

  return {
    handleAction,
    refresh: syncAndPush,
    onAgentReady: syncAndPush,
    clear: () => {
      epoch += 1;
      granted.clear();
      syncAndPush();
    },
  };
}

/**
 * MCP 挂载一次性迁移的宿主弹窗入口（S1a）
 *
 * 纯迁移逻辑在 `mcpMountMigration.ts`（注入式、可单测）；本文件只负责把 vscode 窗口、
 * 配置读取与「当前角色」来源接上。弹窗关闭未选择时由纯逻辑保持未完成态（下次启动再问）。
 */
import * as vscode from 'vscode';
import type { Memento } from 'vscode';
import { BUILTIN_FALLBACK_PACK } from '@zooique/memora';
import { readMcpServers } from '../mcpConfig.js';
import { indexValidConfigs } from './mcp/mcpConfigGuard.js';
import { readSessionRolePackName, type SessionMetaReader } from './sessionRolePack.js';
import { runMcpMountMigrationOnce } from './mcpMountMigration.js';
import { choiceModal } from './ui/confirmModal.js';

/** 弹窗入口依赖的最小面（启动会话 id + 会话元数据读取） */
type MigrationSessionStore = SessionMetaReader & { getInitialSessionId(): string };

/**
 * 首次启动弹一次二选一（fire-and-forget 可调用；异常自吞进日志不阻断启动）
 *
 * 「当前角色」= 启动会话的角色包；该会话未主动选过角色时取内核兜底包（与装配期单链一致）。
 * 迁移写入的 server 名经 `indexValidConfigs` 归一（trim / 跳过非法 / 跳过停用 / 重名先到先得）：
 * 与运行时寻址同一判据，不把带空格或已停用的条目抄进挂载表。
 *
 * @param globalState 宿主 globalState（只读 / 写一次性迁移完成标记；挂载表在 `memora.mounts`）
 * @param sessionStore 会话存储（取启动会话的角色包作为「当前角色」）
 * @param output 输出通道（失败留痕）
 */
export async function promptMcpMountMigration(
  globalState: Memento,
  sessionStore: MigrationSessionStore,
  output?: { appendLine(line: string): void },
): Promise<void> {
  try {
    const initialSessionId = sessionStore.getInitialSessionId();
    const currentRolePack =
      (initialSessionId ? readSessionRolePackName(sessionStore, initialSessionId) : undefined) ??
      BUILTIN_FALLBACK_PACK;
    const servers = [...indexValidConfigs(readMcpServers()).keys()];
    await runMcpMountMigrationOnce({
      state: globalState,
      configuredServers: servers,
      currentRolePack,
      prompt: async () => {
        const picked = await choiceModal({
          message: vscode.l10n.t(
            'Memora: MCP tools now require mounting to a role. Mount the {0} existing MCP server(s) to role "{1}"?',
            String(servers.length),
            currentRolePack,
          ),
          primaryLabel: vscode.l10n.t('Keep current behavior (mount to current role)'),
          secondaryLabel: vscode.l10n.t('I will reassign them myself'),
        });
        if (picked === 'primary') return 'keep';
        if (picked === 'secondary') return 'reassign';
        // 系统 Cancel / 关闭弹窗 = 未决定（不置完成标记，下次启动再问）
        return null;
      },
    });
  } catch (err) {
    output?.appendLine(`[MCP] 挂载迁移提示失败：${String(err)}`);
  }
}

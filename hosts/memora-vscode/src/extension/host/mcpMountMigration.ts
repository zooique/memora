/**
 * MCP 挂载一次性迁移（S1a · 首次启动二选一）
 *
 * 背景：S1a 之前 MCP 工具注册即暴露；S1a 起 MCP 工具须挂载到角色才可见（D2 / D4）。
 * 为**不静默改变既有用户行为**，首次启动（有已配置 server 且尚未问过）弹一次二选一：
 *   ① 保持现状：把现有 server 挂到当前角色（写挂载记录，行为与升级前等价）；
 *   ② 我自己重新分配：不写任何记录（默认不挂，之后在角色权限页自行分配）。
 *
 * 边界：
 *   - 用户关闭弹窗未选择 ⇒ **不置完成标记**，下次启动再问（不得把「没选」当默认拒绝）；
 *   - 已有任何 server 挂载记录 ⇒ 视为用户已显式分配过，不覆盖、不再问；
 *   - 无已配置 server ⇒ 标记完成（此后新装 server 属 D4 显式挂载，不进本迁移）；
 *   - 技能侧无迁移（默认全挂 = 现状等价，§5.6）。
 *
 * 注入式依赖（prompt / 状态 / 配置清单）——纯逻辑可单测，不直接依赖 vscode 窗口。
 */
import type { Memento } from 'vscode';
import { MCP_MOUNT_MIGRATION_KEY, readMounts, upsertMount } from './mounts.js';

/** 迁移二选一的结果（'skipped' = 本轮无需询问） */
export type McpMountMigrationOutcome = 'keep' | 'reassign' | 'dismissed' | 'skipped';

/** 一次性迁移的注入依赖 */
export interface McpMountMigrationDeps {
  /** globalState（Memento；只存一次性迁移完成标记，挂载表本身在用户设置 `memora.mounts`） */
  state: Memento;
  /** 当前已配置且有效的 MCP server 名（归一后；过滤非法 / 停用 / 重名） */
  configuredServers: readonly string[];
  /** 当前角色包身份（manifest name；无可用角色 = null，此时「保持现状」不写记录） */
  currentRolePack: string | null;
  /** 弹二选一；返回 null = 用户关闭弹窗未选择 */
  prompt: () => Promise<'keep' | 'reassign' | null>;
}

/**
 * 执行一次性迁移（幂等）
 *
 * @param deps 注入依赖（见 McpMountMigrationDeps）
 * @returns 实际动作；'skipped' = 已问过 / 无存量 server / 已有挂载记录
 */
export async function runMcpMountMigrationOnce(
  deps: McpMountMigrationDeps,
): Promise<McpMountMigrationOutcome> {
  const { state, configuredServers, currentRolePack, prompt } = deps;
  if (state.get<string>(MCP_MOUNT_MIGRATION_KEY) === 'done') return 'skipped';
  if (configuredServers.length === 0) {
    // 没有存量 server 可迁移：标记完成（新装 server 走 D4 显式挂载，不进本迁移）
    await state.update(MCP_MOUNT_MIGRATION_KEY, 'done');
    return 'skipped';
  }
  if (readMounts().some((record) => record.kind === 'server')) {
    // 已有挂载表事实（用户已显式分配过）：不覆盖、不再问
    await state.update(MCP_MOUNT_MIGRATION_KEY, 'done');
    return 'skipped';
  }
  const choice = await prompt();
  if (choice === null) {
    // 未选择不置标记：下次启动再问（不得把「关闭弹窗」当成「重新分配」）
    return 'dismissed';
  }
  if (choice === 'keep' && currentRolePack) {
    for (const server of configuredServers) {
      await upsertMount({ rolePack: currentRolePack, kind: 'server', ref: server });
    }
  }
  await state.update(MCP_MOUNT_MIGRATION_KEY, 'done');
  return choice;
}

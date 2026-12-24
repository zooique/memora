/**
 * 挂载表设置变更分支（S1a · `extension.ts` 的 `onDidChangeConfiguration` 挂载分支）
 *
 * 为什么单独成模块：`extension.ts` 的 activate 依赖整棵 VS Code 宿主，无法起端到端单测；
 * 把这一分支（判键 → 全部已装配 Agent 重算挂载面）抽成纯依赖注入函数，行为可单测，
 * 接线则由 `mountsConfigChange.test.ts` 的源码锚定守卫兜底（与 `attentionWiring` 同口径）。
 *
 * 语义与装配期 / 角色切换期同源：读口 = `readMounts()`（用户级设置 `memora.mounts`，现读不缓存），
 * 对账 = `applyAgentMounts(agent, mounts)`（唯一对账点），失败由调用方 `runOnAssembledAgent` 降级日志。
 */
import type { Agent } from '@zooique/memora';
import { MOUNTS_SETTING_KEY, readMounts } from './mounts.js';
import { applyAgentMounts } from './mountSync.js';

/** `vscode.ConfigurationChangeEvent` 的最小形状（便于单测替身） */
export interface MountsConfigChangeEvent {
  affectsConfiguration(section: string): boolean;
}

/** `runOnAssembledAgent` 的注入签名（与 extension.ts 模块级函数同形） */
export type RunOnAssembledAgent = (
  action: (agent: Agent) => void | Promise<void>,
  failLabel: string,
) => void;

/**
 * 配置变更事件 → 若涉及挂载表则对全部已装配 Agent 重算挂载面
 *
 * 非挂载表配置不触发（`affectsConfiguration('memora.mounts')` 为假直接返回，不调用 run）。
 *
 * @param e                  配置变更事件
 * @param runOnAssembledAgent 对已装配 Agent 执行热更新的宿主包装（不触发懒装配）
 */
export function handleMountsConfigChange(
  e: MountsConfigChangeEvent,
  runOnAssembledAgent: RunOnAssembledAgent,
): void {
  if (!e.affectsConfiguration(MOUNTS_SETTING_KEY)) return;
  runOnAssembledAgent((agent) => applyAgentMounts(agent, readMounts()), 'role mounts sync');
}

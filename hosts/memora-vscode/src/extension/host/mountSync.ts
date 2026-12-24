/**
 * 挂载对账（S1a · 宿主唯一对账点）
 *
 * 一次解析（内核 `resolveMounts`）→ 两个出口消费同一份结果：
 *   - 技能面：`agent.skills.setMountedSkills(...)`（有显式 skill 记录才收窄；无记录传 null 复位 = 默认全挂）
 *   - 工具面：`setAgentMountedServers(agent, server 名)`（写该注册面挂载集并即刻按运行态展开下穿内核）
 *   - 未激活任何角色包：技能面复位默认全挂、工具面挂载集清空（池内物件一律不放行）
 *
 * 调用时机（三处，同一函数，幂等）：
 *   1. 装配期（assemble.ts 6.3，`startMcpServers` 之前先把挂载集写进注册面）；
 *   2. 角色包激活态变更（assemble.ts 7.1 订阅 `rolePacks.onRolePackActivated`：手动切换 / 回退 / 重扫）；
 *   3. 挂载表设置变更（extension.ts `onDidChangeConfiguration('memora.mounts')`）。
 * 不重读角色包、不重启 MCP 子进程：只重算对模型可见面。
 */
import { resolveMounts, type Agent, type MountRecord } from '@zooique/memora';
import { setAgentMountedServers } from './mcp/runtime.js';

/**
 * 按当前激活角色包与挂载表对账一个已装配 Agent 的挂载面
 *
 * @param agent 已装配 Agent
 * @param mounts 挂载表全量记录（`readMounts()`；由调用方注入，本模块不读 vscode 配置）
 */
export function applyAgentMounts(agent: Agent, mounts: readonly MountRecord[]): void {
  const activePackName = agent.rolePacks?.activeName ?? null;
  if (!activePackName) {
    // 未激活：技能面复位默认全挂，工具面不放行任何池内 MCP server
    agent.skills?.setMountedSkills(null);
    setAgentMountedServers(agent, []);
    return;
  }
  const resolved = resolveMounts(activePackName, mounts);
  const hasSkillRecords = mounts.some(
    (record) => record.rolePack === activePackName && record.kind === 'skill',
  );
  // 无显式 skill 记录 ⇒ 必须传 null 复位（覆盖「切到无记录角色 / 删光记录」留下的上一次收窄）
  agent.skills?.setMountedSkills(hasSkillRecords ? resolved.skills : null);
  setAgentMountedServers(agent, resolved.servers);
}

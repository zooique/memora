/**
 * 挂载对账（S1a · 宿主唯一对账点）
 *
 * 一次解析（内核 `resolveMounts`）→ 两个出口消费同一份结果：
 *   - 技能面：`agent.skills.setMountedSkills(...)`（`resolved.skillMountExplicit` 为真才收窄；
 *     无显式 skill 记录传 null 复位 = 默认全挂）
 *   - 工具面：`setAgentMountedServers(agent, server 名)`（写该注册面挂载集并即刻按运行态展开下穿内核）
 *   - 未激活任何角色包：技能面复位默认全挂（用户级技能按缺省口径全部可见）、工具面挂载集清空
 *     （池内 MCP server 一律不放行）
 *
 * 调用时机（三处，同一函数，幂等）：
 *   1. 装配期（assemble.ts 6.3，`startMcpServers` 之前先把挂载集写进注册面）；
 *   2. 角色包激活态变更（assemble.ts 7.1 订阅 `rolePacks.onRolePackActivated`：手动切换 / 回退 / 重扫）；
 *   3. 挂载表设置变更（extension.ts `onDidChangeConfiguration('memora.mounts')`）。
 * 不重读角色包、不重启 MCP 子进程：只重算对模型可见面。
 *
 * 另提供装配期悬空告警 {@link warnDanglingMounts}（判据 = 内核 `findDanglingMounts`，
 * 与权限页清理同源；只告警、不阻断装配、不自动删记录）。
 */
import {
  findDanglingMounts,
  resolveMounts,
  type Agent,
  type ILogger,
  type MountRecord,
} from '@zooique/memora';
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
  // 无显式 skill 记录 ⇒ 必须传 null 复位（覆盖「切到无记录角色 / 删光记录」留下的上一次收窄）
  agent.skills?.setMountedSkills(resolved.skillMountExplicit ? resolved.skills : null);
  setAgentMountedServers(agent, resolved.servers);
}

/**
 * 装配期悬空挂载告警（方案 §5.3 的「装配期 warning」落点；不阻断装配、不自动删记录）
 *
 * 池成员全部来自真源：角色包 = `agent.rolePacks.listMeta()`；MCP server 名 = 调用方按运行时
 * 同一口径（`getMcpServerStatus(configured).servers`）传入；用户级技能 = `agent.skills.poolSkillNames`
 * （含被项目级同名覆盖者 —— 不传 `skills` 表示池成员此刻不可知，技能类悬空不判，防误删）。
 * 清理仍在「设置 → 角色权限」页（本函数只写日志，不落任何状态）。
 *
 * @returns 悬空记录条数（0 = 无悬空 / 无 logger）
 */
export function warnDanglingMounts(
  agent: Agent,
  mounts: readonly MountRecord[],
  serverNames: readonly string[],
  logger?: Pick<ILogger, 'warn'>,
): number {
  const skills = agent.skills?.poolSkillNames;
  const dangling = findDanglingMounts(mounts, {
    roles: (agent.rolePacks?.listMeta() ?? []).map((meta) => meta.name),
    servers: serverNames,
    ...(skills !== undefined ? { skills } : {}),
  });
  if (dangling.length > 0) {
    logger?.warn(
      { count: dangling.length, dangling },
      '挂载表存在悬空记录（角色包 / server / 用户级技能已不在池内），可在「设置 → 角色权限」清理',
    );
  }
  return dangling.length;
}

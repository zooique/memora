/**
 * 角色权限页宿主侧操作（S1b · `role_permissions` 消息的唯一实现）
 *
 * 页面职责边界（方案 §8.2）：
 *   - 本页只写挂载表 `memora.mounts`（归属：哪台 server / 哪个用户级技能挂给哪个角色），
 *     写口全部复用 `host/mounts.ts`（记录级 upsert / 按主键删除 / 角色技能集物化）；
 *   - 不写 MCP 配置、不连接 / 重启 server（连接与审批档位归 MCP 设置页）；
 *   - 角色包编辑页不出现本页控件（17b：编辑页只管 persona / rules / skills / strategy / 包内 tools）。
 *
 * 默认全挂与空集哨兵（S1b 必修的 fail-open）：
 *   用户级技能无显式记录 = 默认全挂；权限页取消某角色最后一个技能时，由
 *   `writeRoleSkillMounts(rolePack, [])` 写一条空集哨兵（`NO_SKILL_MOUNT_REF`），
 *   使「显式零挂载」在持久层有记录，不再回落默认全挂。
 *
 * 「全部工作角色」快捷项（P4）：不排除只读包（只读角色仍只能用只读工具——由策略面裁决），
 * 写入形态 = 逐包 upsert 一条记录（一条记录一个事实），不是批量覆盖。
 */
import * as vscode from 'vscode';
import {
  findDanglingMounts,
  resolveMounts,
  type MountRecord,
  type RolePackManager,
} from '@zooique/memora';
import { readMcpServers } from '../../extension/mcpConfig.js';
import {
  readMounts,
  removeMounts,
  upsertMount,
  writeRoleSkillMounts,
  type MountKey,
} from '../../extension/host/mounts.js';
import { getMcpServerStatus } from '../../extension/host/mcp/runtime.js';
import { choiceModal, threeWayModal } from '../../extension/host/ui/confirmModal.js';
import type {
  ExtensionToWebviewMessage,
  RolePermissionsActionPayload,
  RolePermissionsDanglingDto,
  RolePermissionsSkillDto,
  RolePermissionsSnapshotDto,
} from '../../shared/protocol.js';
import { loadPanelSkills, type PanelSkillSource } from '../helpers/panelSkillList.js';

/** 角色权限页操作依赖（由 settingsPanel 注入；实现不持有 panel 实例） */
export interface PermissionsDeps {
  /** 投递到设置面板 webview */
  post: (msg: ExtensionToWebviewMessage) => void;
  /** 角色包读取面（草稿期退回目录加载器，不触发装配） */
  readRolePacks: () => Promise<RolePackManager | undefined>;
  /** 角色包来源层判定（builtin / user / project） */
  rolePackSource: (filePath: string | undefined) => 'builtin' | 'user' | 'project';
  /** 面板技能清单读取面（技能池成员真源 = 内核 poolSkillNames，经 loadPanelSkills 带出） */
  readSkills: () => Promise<PanelSkillSource>;
  /** 当前激活角色包名（提示「当前角色」用；无激活返回 null） */
  activeRolePack: () => string | null;
}

/** 池内可用物件的当前真值（角色 / server / 用户级技能，供快照与校验共用一份） */
interface PoolView {
  readonly roles: RolePermissionsSnapshotDto['roles'];
  readonly servers: RolePermissionsSnapshotDto['servers'];
  readonly skills: RolePermissionsSnapshotDto['skills'];
  readonly roleNames: ReadonlySet<string>;
  readonly serverNames: ReadonlySet<string>;
  readonly skillNames: ReadonlySet<string>;
  /** 用户级池成员是否可知（false = 内核未给出池账本 ⇒ 悬空判定跳过技能类、拒写技能挂载） */
  readonly skillNamesKnown: boolean;
}

/**
 * 派生池视图（角色目录 + MCP 连接态 + 用户级技能池）
 *
 * 只读、不写盘：快照渲染与 toggle 校验用同一份，避免「页面显示可勾、点了宿主说不在池里」。
 * 用户级技能池成员真源 = 内核 `SkillManager.poolSkillNames`（用户级目录扫描所得，含被项目级
 * 同名覆盖者）；不再按合并列表的 `layer === 'user'` 自推（被项目级覆盖的池成员会掉出池并
 * 被误判悬空，MCP-MOUNT-REVIEW-1 排雷）。
 */
async function derivePool(deps: PermissionsDeps): Promise<PoolView> {
  const manager = await deps.readRolePacks();
  const metas = manager?.listMeta() ?? [];
  const roles: RolePermissionsSnapshotDto['roles'] = metas.map((meta) => ({
    name: meta.name,
    displayName: meta.displayName ?? meta.name,
    source: deps.rolePackSource(manager?.get(meta.name)?.filePath),
    readOnly: manager?.get(meta.name)?.strategy.act?.toolReadonly === 'readonly',
    mountedServers: [],
    skillMount: 'defaultAll',
    mountedSkills: [],
  }));
  const status = getMcpServerStatus(readMcpServers());
  const servers = status.servers.map((server) => ({
    name: server.name,
    connected: server.state === 'running',
  }));
  const { skills: rawSkills, poolSkillNames } = await loadPanelSkills(await deps.readSkills());
  const mergedByName = new Map(rawSkills.map((skill) => [skill.name, skill]));
  // 展示信息取合并列表（displayName / 全局禁用）；成员资格只认内核池账本
  const skills: RolePermissionsSkillDto[] = (poolSkillNames ?? []).map((name) => {
    const merged = mergedByName.get(name);
    // 合并列表里同名胜者覆盖了用户级那份（overriddenLayer='user'）⇒ 标出覆盖来源（§5.6 处置①）
    const overriddenBy = merged?.overriddenLayer === 'user' ? ('project' as const) : undefined;
    return {
      name,
      displayName: merged?.displayName ?? name,
      disabled: merged?.disabled === true,
      ...(overriddenBy ? { overriddenBy } : {}),
    };
  });
  return {
    roles,
    servers,
    skills,
    roleNames: new Set(roles.map((role) => role.name)),
    serverNames: new Set(servers.map((server) => server.name)),
    skillNames: new Set(skills.map((skill) => skill.name)),
    skillNamesKnown: poolSkillNames !== undefined,
  };
}

/**
 * 从挂载表算悬空记录（判据唯一 = 内核 `findDanglingMounts`，与装配期 warning 同源）
 *
 * 池成员全部来自真源：角色包 / server 池 / 内核用户级技能池账本；池成员不可知时
 * 不传 `skills`（不判技能类悬空，防把合法记录误判后一键清掉）。
 *
 * @param pool 池视图
 * @param mounts 挂载表全量记录
 */
function deriveDangling(
  pool: PoolView,
  mounts: readonly MountRecord[],
): RolePermissionsDanglingDto[] {
  return findDanglingMounts(mounts, {
    roles: [...pool.roleNames],
    servers: [...pool.serverNames],
    ...(pool.skillNamesKnown ? { skills: [...pool.skillNames] } : {}),
  });
}

/**
 * 构建权限页快照（纯读；webview 只渲染不裁决）
 *
 * @param deps 依赖
 */
export async function buildPermissionsSnapshot(
  deps: PermissionsDeps,
): Promise<RolePermissionsSnapshotDto> {
  const pool = await derivePool(deps);
  const mounts = readMounts();
  const roles = pool.roles.map((role) => {
    const resolved = resolveMounts(role.name, mounts);
    return {
      ...role,
      // 挂载列表只报「池内有效挂载」：悬空记录单列在 dangling（UI 不把它们误算成已勾选）
      mountedServers: resolved.servers.filter((name) => pool.serverNames.has(name)),
      skillMount: resolved.skillMountExplicit ? ('explicit' as const) : ('defaultAll' as const),
      mountedSkills: resolved.skillMountExplicit
        ? resolved.skills.filter((name) => pool.skillNames.has(name))
        : [],
    };
  });
  return {
    roles,
    servers: pool.servers,
    skills: pool.skills,
    dangling: deriveDangling(pool, mounts),
    activeRolePack: deps.activeRolePack(),
  };
}

/** 推送权限页快照（唯一推放入口） */
export async function pushPermissionsStatus(deps: PermissionsDeps): Promise<void> {
  deps.post({ type: 'role_permissions', snapshot: await buildPermissionsSnapshot(deps) });
}

/** 错误文案收口（写失败 / 校验失败一律可见，不静默） */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 应用一条 `role_permissions` 动作（toggle / cleanup；写后必重推快照）
 *
 * @param deps 依赖
 * @param msg 动作载荷（判别联合 action）
 */
export async function applyPermissionsAction(
  deps: PermissionsDeps,
  msg: RolePermissionsActionPayload,
): Promise<void> {
  try {
    const pool = await derivePool(deps);
    if (msg.action === 'toggle') {
      if (!pool.roleNames.has(msg.rolePack)) {
        throw new Error(vscode.l10n.t('Role pack "{0}" no longer exists', msg.rolePack));
      }
      if (msg.kind === 'server') {
        if (!pool.serverNames.has(msg.ref)) {
          throw new Error(vscode.l10n.t('MCP server "{0}" is not in the pool', msg.ref));
        }
        if (msg.mounted) {
          await upsertMount({ rolePack: msg.rolePack, kind: 'server', ref: msg.ref });
        } else {
          await removeMounts([{ rolePack: msg.rolePack, kind: 'server', ref: msg.ref }]);
        }
      } else {
        if (!pool.skillNamesKnown) {
          throw new Error(vscode.l10n.t('User-level skill pool is not ready; try again'));
        }
        if (!pool.skillNames.has(msg.ref)) {
          throw new Error(vscode.l10n.t('Skill "{0}" is not in the user-level pool', msg.ref));
        }
        const mounts = readMounts();
        const resolved = resolveMounts(msg.rolePack, mounts);
        // 默认全挂 ⇒ 首次取消时把「当前实际勾选的全集」物化成显式记录（一条记录一个事实）
        const current = resolved.skillMountExplicit ? resolved.skills : [...pool.skillNames];
        const next = new Set(current);
        if (msg.mounted) next.add(msg.ref);
        else next.delete(msg.ref);
        // 空集 → writeRoleSkillMounts 写空集哨兵（堵住「删光 = 默认全挂」的 fail-open）
        await writeRoleSkillMounts(msg.rolePack, [...next]);
      }
    } else if (msg.action === 'cleanup') {
      const mounts = readMounts();
      const keys: MountKey[] = deriveDangling(pool, mounts).map((item) => ({
        rolePack: item.rolePack,
        kind: item.kind,
        ref: item.ref,
      }));
      const removed = await removeMounts(keys);
      deps.post({
        type: 'notice',
        level: 'info',
        message:
          removed > 0
            ? vscode.l10n.t('Removed {0} dangling mount record(s)', removed)
            : vscode.l10n.t('No dangling mount records'),
      });
    }
  } catch (err) {
    deps.post({ type: 'notice', level: 'error', message: errorText(err) });
  }
  await pushPermissionsStatus(deps);
}

/**
 * 「进池即弹一次」（§8.3 ①）：新 MCP server 加入可用池后让用户选挂载去向
 *
 * 三个按钮都是用户按的（D4：进池 ≠ 自动挂载）：
 *   - primary   = 挂到当前角色（当前激活角色；无激活角色时此按钮不出现，改用「全部」/「先放着」）；
 *   - secondary = 挂到全部工作角色（**不排除只读包**，逐包写 N 条记录；只读包仍只能用只读工具）；
 *   - tertiary / 系统 Cancel = 「先放着」：什么都不写。
 *
 * 写失败必报（notice error），不谎报挂载成功；无论结果都重推快照。
 *
 * @param deps 依赖
 * @param serverName 新进池的 server 名（已归一化）
 */
export async function promptMountNewServer(
  deps: PermissionsDeps,
  serverName: string,
): Promise<void> {
  const active = deps.activeRolePack();
  const detail = vscode.l10n.t(
    "Mounted servers become visible to that role's model. Read-only roles can still only use read-only tools. You can change this later under Settings → Role permissions.",
  );
  if (active) {
    const choice = await threeWayModal({
      message: vscode.l10n.t('"{0}" joined the MCP pool. Mount it to which roles?', serverName),
      primaryLabel: vscode.l10n.t('Mount to current role ({0})', active),
      secondaryLabel: vscode.l10n.t('Mount to all working roles'),
      tertiaryLabel: vscode.l10n.t('Leave it for now'),
      detail,
    });
    if (choice === 'primary') {
      try {
        await upsertMount({ rolePack: active, kind: 'server', ref: serverName });
        deps.post({
          type: 'notice',
          level: 'info',
          message: vscode.l10n.t('Mounted "{0}" to role "{1}"', serverName, active),
        });
      } catch (err) {
        deps.post({ type: 'notice', level: 'error', message: errorText(err) });
      }
    } else if (choice === 'secondary') {
      await mountServerToAllRoles(deps, serverName);
    }
  } else {
    const choice = await choiceModal({
      message: vscode.l10n.t(
        '"{0}" joined the MCP pool. Mount it to all working roles?',
        serverName,
      ),
      primaryLabel: vscode.l10n.t('Mount to all working roles'),
      secondaryLabel: vscode.l10n.t('Leave it for now'),
      detail,
    });
    if (choice === 'primary') await mountServerToAllRoles(deps, serverName);
  }
  await pushPermissionsStatus(deps);
}

/**
 * 把一台 server 逐包挂到全部工作角色（不排除只读包；一条记录一个事实）
 *
 * 逐包 upsert（不是批量覆盖）：中途失败即停并如实报「哪些角色已挂 / 失败原因」，
 * 已写入的记录是真实事实，不回滚（回滚会额外制造第二轮写失败风险）。
 */
async function mountServerToAllRoles(deps: PermissionsDeps, serverName: string): Promise<void> {
  try {
    const manager = await deps.readRolePacks();
    const names = (manager?.listMeta() ?? []).map((meta) => meta.name);
    for (const rolePack of names) {
      await upsertMount({ rolePack, kind: 'server', ref: serverName });
    }
    deps.post({
      type: 'notice',
      level: 'info',
      message: vscode.l10n.t('Mounted "{0}" to {1} role(s)', serverName, names.length),
    });
  } catch (err) {
    deps.post({
      type: 'notice',
      level: 'error',
      message: vscode.l10n.t('Some roles were not mounted: {0}', errorText(err)),
    });
  }
}

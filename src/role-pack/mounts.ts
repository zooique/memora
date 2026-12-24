/**
 * 挂载解析（S1a · 唯一解析点）
 *
 * 挂载表（持久层）存宿主用户级设置 `memora.mounts`（machine 作用域，不进角色包 manifest）：
 * `{ rolePack, kind: 'server' | 'skill', ref }[]`，主键 `(rolePack, kind, ref)`，一条记录一个事实。
 * 本文件只做一件事：给定角色包身份 → 该角色可见的池内物件引用（server 名 / 技能名）。
 *
 * 🔴 边界：内核不认识 MCP——这里只按 `kind` 分桶，不做 `server → 工具名` 展开；
 * 展开由宿主在装配期 / 角色切换期单点完成（`registerServerTools` 逐 server 调用点），
 * 内核只收展开后的名字清单。
 */

/**
 * 挂载表记录（持久层形状 · 一条记录一个事实）
 *
 * `rolePack` = 角色包身份（manifest `name`，缺省回落目录名——与 `rolePackTeams` 同源）。
 * 允许携带未知字段（宿主记录级 upsert 保留，向前兼容）。
 */
export interface MountRecord {
  /** 角色包身份（manifest `name`） */
  readonly rolePack: string;
  /** 池内物件类型：MCP server（按 server 名）/ 用户级技能（按技能名） */
  readonly kind: 'server' | 'skill';
  /** 池内物件引用：server 名或技能名 */
  readonly ref: string;
}

/** 挂载解析结果：该角色可见的池内物件引用（保持挂载表顺序、去重） */
export interface ResolvedMounts {
  /** 该角色挂载的池内 server 名（宿主据此展开成工具名） */
  servers: string[];
  /** 该角色挂载的池内技能名（直接进 SkillManager 挂载维度） */
  skills: string[];
}

/**
 * 解析某角色可见的池内物件
 *
 * 纯函数：不读盘、不缓存、不落盘。调用方 = 宿主挂载对账（装配期 + 角色包激活态变更 + 挂载表变更，
 * 一次解析 → 工具面 / 技能面 / S0 出口消费同一份注入清单，不各自解析挂载表）。
 *
 * @param rolePack 角色包身份（manifest `name`，缺省回落目录名——与 `rolePackTeams` 同源）
 * @param mounts 挂载表全量记录
 * @returns 该角色挂载的 server 名与技能名（按主键去重）
 */
export function resolveMounts(rolePack: string, mounts: readonly MountRecord[]): ResolvedMounts {
  const servers = new Set<string>();
  const skills = new Set<string>();
  for (const record of mounts) {
    if (record.rolePack !== rolePack) continue;
    if (record.kind === 'server') servers.add(record.ref);
    else if (record.kind === 'skill') skills.add(record.ref);
  }
  return { servers: [...servers], skills: [...skills] };
}

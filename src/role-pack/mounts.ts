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

/**
 * 「该角色显式不挂任何用户级技能」的空集哨兵 ref（S1b · 修 fail-open）
 *
 * 为什么需要：用户级技能默认全挂（该角色无任何 skill 记录 ⇒ `setMountedSkills(null)` 复位）。
 * 没有哨兵时，用户在权限页取消该角色最后一个技能 ⇒ 记录删光 ⇒ 被判成「无记录 = 默认全挂」，
 * 刚取消的技能又全回来了。真实技能名不可能是空串，所以 `ref: ''` 可无歧义地承载
 * 「此角色显式挂载了 0 个技能」这一条事实；宿主读到它时 `hasSkillRecords=true` 且解析结果为空集。
 */
export const NO_SKILL_MOUNT_REF = '';

/** 挂载解析结果：该角色可见的池内物件引用（保持挂载表顺序、去重） */
export interface ResolvedMounts {
  /** 该角色挂载的池内 server 名（宿主据此展开成工具名） */
  servers: string[];
  /** 该角色挂载的池内技能名（直接进 SkillManager 挂载维度） */
  skills: string[];
  /**
   * 该角色是否存在显式 skill 记录（含空集哨兵 `NO_SKILL_MOUNT_REF`）
   *
   * 语义真源：`false` = 无任何 skill 记录 ⇒ 挂载维度未启用（默认全挂）；
   * `true` = 有显式记录 ⇒ `skills` 就是该角色完整的技能挂载集（可能为空）。
   * 宿主对账（`applyAgentMounts`）与权限页（显式 / 默认全挂、首次取消物化）都读本字段，
   * 不在调用方另数一遍挂载表（否则同一判据三处各写一份）。
   */
  skillMountExplicit: boolean;
}

/**
 * 解析某角色可见的池内物件
 *
 * 纯函数：不读盘、不缓存、不落盘。调用方 = 宿主挂载对账（装配期 + 角色包激活态变更 + 挂载表变更，
 * 一次解析 → 工具面 / 技能面 / S0 出口消费同一份注入清单，不各自解析挂载表）。
 *
 * @param rolePack 角色包身份（manifest `name`，缺省回落目录名——与 `rolePackTeams` 同源）
 * @param mounts 挂载表全量记录
 * @returns 该角色挂载的 server 名与技能名（按主键去重）+ 是否存在显式 skill 记录
 */
export function resolveMounts(rolePack: string, mounts: readonly MountRecord[]): ResolvedMounts {
  const servers = new Set<string>();
  const skills = new Set<string>();
  let skillMountExplicit = false;
  for (const record of mounts) {
    if (record.rolePack !== rolePack) continue;
    if (record.kind === 'server') servers.add(record.ref);
    else if (record.kind === 'skill') {
      // 空集哨兵也是显式记录：它承载「此角色显式挂载 0 个技能」，不能被当成「无记录」
      skillMountExplicit = true;
      // 哨兵不是技能名，不进挂载集
      if (record.ref !== NO_SKILL_MOUNT_REF) skills.add(record.ref);
    }
  }
  return { servers: [...servers], skills: [...skills], skillMountExplicit };
}

/**
 * 悬空挂载记录（挂载表里有、可用池里已没有的引用）
 *
 * 读时派生、不落盘、不自动删：宿主权限页标灰 + 一键清理、装配期 warning 共用同一判据。
 */
interface DanglingMount {
  readonly rolePack: string;
  readonly kind: 'server' | 'skill';
  readonly ref: string;
  readonly reason: 'missingRole' | 'missingServer' | 'missingSkill';
}

/**
 * 可用池快照（悬空判定的唯一入参形状）
 *
 * `skills` 缺省（`undefined`）= 池成员此刻不可知（例如装配期技能管理器尚未就绪）⇒
 * **不判**技能类悬空（宁可漏报，不可把合法记录误判成悬空让人一键清掉）。
 */
interface MountPoolSnapshot {
  readonly roles: readonly string[];
  readonly servers: readonly string[];
  readonly skills?: readonly string[];
}

/**
 * 从挂载表派生悬空记录（唯一判据 · SSOT）
 *
 * 判定顺序与旧宿主实现一致：角色缺失优先于物体缺失；空集哨兵（`NO_SKILL_MOUNT_REF`）
 * 永不悬空。池成员边界（尤其 `skills` = 用户级目录扫描所得，含被项目级同名覆盖者）
 * 由调用方按真源给全，本函数不猜。
 *
 * @param mounts 挂载表全量记录
 * @param pool 可用池快照（见 {@link MountPoolSnapshot}）
 * @returns 悬空记录（保持挂载表顺序）
 */
export function findDanglingMounts(
  mounts: readonly MountRecord[],
  pool: MountPoolSnapshot,
): DanglingMount[] {
  const roles = new Set(pool.roles);
  const servers = new Set(pool.servers);
  const skills = pool.skills === undefined ? undefined : new Set(pool.skills);
  const dangling: DanglingMount[] = [];
  for (const record of mounts) {
    let reason: DanglingMount['reason'] | undefined;
    if (!roles.has(record.rolePack)) reason = 'missingRole';
    else if (record.kind === 'server' && !servers.has(record.ref)) reason = 'missingServer';
    else if (
      record.kind === 'skill' &&
      record.ref !== NO_SKILL_MOUNT_REF &&
      skills !== undefined &&
      !skills.has(record.ref)
    ) {
      reason = 'missingSkill';
    }
    if (reason) {
      dangling.push({ rolePack: record.rolePack, kind: record.kind, ref: record.ref, reason });
    }
  }
  return dangling;
}

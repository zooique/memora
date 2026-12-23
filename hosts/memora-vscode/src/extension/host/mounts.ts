/**
 * 挂载表（用户级持久事实 · S1a）
 *
 * 存储形态 = 内核 `MountRecord[]`（`{ rolePack, kind: 'server' | 'skill', ref }`），存宿主
 * globalState（用户级，不进角色包 manifest；D5 红线）。主键 `(rolePack, kind, ref)`，
 * 一条记录一个事实。
 *
 * 写入一律**记录级 upsert**（保留同主键记录上的未知字段、保留未知条目），不做整表重建——
 * 避免后写一方静默抹掉先写一方或未来版本字段（复用同一份数据前四问 · 写所有权）。
 *
 * 缺省值（D6 风险分级 · 同一机制两个取值）：
 *   - MCP server：默认不挂（无记录 = 对该角色不可见，须显式挂载）；
 *   - 用户级技能：默认全挂（该角色无显式 skill 记录 ⇒ 不传 skillMounts，挂载维度不启用 = 现状等价）。
 */
import type { Memento } from 'vscode';
import type { MountRecord } from '@zooique/memora';

/** 挂载表 globalState 键（与 ROLE_PACK_TEAMS_KEY 同风格：`memora.<域>`） */
export const MOUNTS_KEY = 'memora.mounts';

/** 一次性迁移标记：MCP 首次启动二选一已完成（值为 'done' 才视为已问过） */
export const MCP_MOUNT_MIGRATION_KEY = 'memora.mcpMountMigration';

/**
 * 判据：是否一条合法挂载记录
 *
 * 缺字段 / 类型不符 ⇒ 非挂载记录（读取时过滤，写入时原样保留在存储里，不静默删用户数据）。
 *
 * @param value 存储条目原值
 */
function isMountRecord(value: unknown): value is MountRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record['rolePack'] === 'string' &&
    (record['kind'] === 'server' || record['kind'] === 'skill') &&
    typeof record['ref'] === 'string'
  );
}

/**
 * 读全量挂载记录（未知条目保留在存储里，读取时过滤掉非记录项）
 *
 * @param state globalState（Memento）
 * @returns 合法挂载记录数组（无记录 / 形态损坏 = 空数组）
 */
export function readMounts(state: Memento): MountRecord[] {
  const raw = state.get<unknown>(MOUNTS_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.filter(isMountRecord);
}

/**
 * 读原始条目数组（含未知条目，upsert 时原样保留）
 *
 * @param state globalState（Memento）
 */
function readRawEntries(state: Memento): unknown[] {
  const raw = state.get<unknown>(MOUNTS_KEY);
  return Array.isArray(raw) ? [...raw] : [];
}

/**
 * 记录级 upsert：同主键覆盖（保留该记录上的未知字段），无则追加；未知条目原样保留
 *
 * @param state globalState（Memento）
 * @param record 要写入的挂载记录
 */
export async function upsertMount(state: Memento, record: MountRecord): Promise<void> {
  const raw = readRawEntries(state);
  const index = raw.findIndex(
    (entry) =>
      isMountRecord(entry) &&
      entry.rolePack === record.rolePack &&
      entry.kind === record.kind &&
      entry.ref === record.ref,
  );
  if (index >= 0) {
    // 保留同主键记录上的未知字段（未来版本加的键不被本次写覆盖掉）
    raw[index] = { ...(raw[index] as Record<string, unknown>), ...record };
  } else {
    raw.push({ ...record });
  }
  await state.update(MOUNTS_KEY, raw);
}

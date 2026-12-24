/**
 * 挂载表（用户级持久事实 · S1a）
 *
 * 存储形态 = 内核 `MountRecord[]`（`{ rolePack, kind: 'server' | 'skill', ref }`），存宿主
 * 用户级设置 `memora.mounts`（machine 作用域，与 `memora.mcpServers` 同构：可手编、不进角色包
 * manifest、不随 Settings Sync 同步；D5 红线）。主键 `(rolePack, kind, ref)`，一条记录一个事实。
 *
 * 读口只此一处（{@link readMounts}）：装配期、角色激活态变更、配置变更事件（`memora.mounts`）
 * 三方都经它读；写口只此一处（{@link upsertMount}）。
 *
 * 写入一律**记录级 upsert**（保留同主键记录上的未知字段、保留未知条目），不做整表重建——
 * 避免后写一方静默抹掉先写一方或未来版本字段（复用同一份数据前四问 · 写所有权）。
 * 落盘经 `writeSetting` 整键覆盖写回：`getConfiguration().update()` 在只读 / 受管设置上可能永不
 * settle，`writeSetting` 带 5s 超时必返回结果；失败在此 throw，让调用方停掉后续步骤（不谎报成功）。
 *
 * 缺省值（D6 风险分级 · 同一机制两个取值）：
 *   - MCP server：默认不挂（无记录 = 对该角色不可见，须显式挂载）；
 *   - 用户级技能：默认全挂（该角色无显式 skill 记录 ⇒ 不传 skillMounts，挂载维度不启用 = 现状等价）。
 */
import * as vscode from 'vscode';
import type { MountRecord } from '@zooique/memora';
import { writeErrorText, writeSetting } from '../settingsWrite.js';

/** 挂载表配置全键（`onDidChangeConfiguration` 的 `affectsConfiguration` 用全键） */
export const MOUNTS_SETTING_KEY = 'memora.mounts';

/** 配置 section 与短键（与 `writeSetting` 的 section `'memora'` 对齐） */
const MOUNTS_SECTION = 'memora';
const MOUNTS_SETTING = 'mounts';

/** 一次性迁移标记：MCP 首次启动二选一已完成（值为 'done' 才视为已问过；仍在 globalState，不是挂载事实） */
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
 * 读全量挂载记录（唯一读口；未知条目保留在设置里，读取时过滤掉非记录项）
 *
 * @returns 合法挂载记录数组（无记录 / 形态损坏 / 非数组 = 空数组）
 */
export function readMounts(): MountRecord[] {
  const raw = vscode.workspace.getConfiguration(MOUNTS_SECTION).get<unknown>(MOUNTS_SETTING, []);
  if (!Array.isArray(raw)) return [];
  return raw.filter(isMountRecord);
}

/**
 * 读原始条目数组（含未知条目，upsert 时原样保留以防静默删用户数据）
 */
function readRawEntries(): unknown[] {
  const raw = vscode.workspace.getConfiguration(MOUNTS_SECTION).get<unknown>(MOUNTS_SETTING, []);
  return Array.isArray(raw) ? [...raw] : [];
}

/**
 * 记录级 upsert：同主键覆盖（保留该记录上的未知字段），无则追加；未知条目原样保留
 *
 * @param record 要写入的挂载记录
 * @throws Error 写盘失败 / 超时（`writeSetting` 返回 ok=false 时 throw 其统一失败文案）
 */
export async function upsertMount(record: MountRecord): Promise<void> {
  const raw = readRawEntries();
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
  const result = await writeSetting(MOUNTS_SETTING, raw);
  if (!result.ok) {
    throw new Error(writeErrorText(vscode.l10n.t('Role mount table'), result));
  }
}

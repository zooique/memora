/**
 * 挂载表（用户级持久事实 · S1a）
 *
 * 存储形态 = 内核 `MountRecord[]`（`{ rolePack, kind: 'server' | 'skill', ref }`），存宿主
 * 用户级设置 `memora.mounts`（machine 作用域，与 `memora.mcpServers` 同构：可手编、不进角色包
 * manifest、不随 Settings Sync 同步；D5 红线）。主键 `(rolePack, kind, ref)`，一条记录一个事实。
 *
 * 读口只此一处（{@link readMounts}）：装配期、角色激活态变更、配置变更事件（`memora.mounts`）
 * 三方都经它读；写口统一在本文件（{@link upsertMounts} / {@link removeMounts} /
 * {@link writeRoleSkillMounts}，共用一条串行队列，防并发读改写互相覆盖）。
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
import { NO_SKILL_MOUNT_REF, type MountRecord } from '@zooique/memora';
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

/** 挂载记录主键（record-level 定位用） */
export interface MountKey {
  readonly rolePack: string;
  readonly kind: 'server' | 'skill';
  readonly ref: string;
}

/** 主键相等判据（唯一一份；upsert / remove / 写权限页共用，避免三处各写一遍三元比较） */
export function sameMountKey(
  entry: { rolePack: string; kind: string; ref: string },
  key: MountKey,
): boolean {
  return entry.rolePack === key.rolePack && entry.kind === key.kind && entry.ref === key.ref;
}

/** 写盘并统一失败收口（失败 throw，不谎报成功） */
async function writeRawEntries(raw: unknown[]): Promise<void> {
  const result = await writeSetting(MOUNTS_SETTING, raw);
  if (!result.ok) {
    throw new Error(writeErrorText(vscode.l10n.t('Role mount table'), result));
  }
}

/**
 * 写队列（进程内串行化 · MCP-MOUNT-REVIEW-1）
 *
 * 所有写口都是「读原始条目 → 改 → 整键写回」；两次写并发（例如权限页快速连点两个开关）
 * 会各自读到同一份旧值，后写覆盖先写。全部写口在此排队，保证「读-改-写」整体互斥；
 * 前一任务失败不阻断后续任务（各取各自的结果）。
 */
let writeQueue: Promise<unknown> = Promise.resolve();

function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(task, task);
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * 记录级批量 upsert（写盘一次；同主键覆盖并保留未知字段，无则追加，未知条目原样保留）
 *
 * 单一写路径：{@link upsertMount} 只是本函数的一元调用。批量只用于「同一动作的多条事实」
 * （如权限页首次取消默认全挂的技能：把剩余技能逐条物化），不是整表覆盖。
 * 与其它写口共用串行队列：读-改-写整体在队列内完成。
 *
 * @param records 要写入的挂载记录（主键去重，后者覆盖前者）
 * @throws Error 写盘失败 / 超时
 */
export async function upsertMounts(records: readonly MountRecord[]): Promise<void> {
  if (records.length === 0) return;
  await enqueueWrite(async () => {
    const raw = readRawEntries();
    for (const record of records) {
      const index = raw.findIndex((entry) => isMountRecord(entry) && sameMountKey(entry, record));
      if (index >= 0) {
        // 保留同主键记录上的未知字段（未来版本加的键不被本次写覆盖掉）
        raw[index] = { ...(raw[index] as Record<string, unknown>), ...record };
      } else {
        raw.push({ ...record });
      }
    }
    await writeRawEntries(raw);
  });
}

/**
 * 记录级 upsert：同主键覆盖（保留该记录上的未知字段），无则追加；未知条目原样保留
 *
 * @param record 要写入的挂载记录
 * @throws Error 写盘失败 / 超时（`writeSetting` 返回 ok=false 时 throw 其统一失败文案）
 */
export async function upsertMount(record: MountRecord): Promise<void> {
  await upsertMounts([record]);
}

/**
 * 记录级删除（按主键；未知条目与其它记录原样保留；一条都没命中则不写盘）
 *
 * @param keys 要删除的主键
 * @returns 实际删除的记录数
 * @throws Error 写盘失败 / 超时
 */
export async function removeMounts(keys: readonly MountKey[]): Promise<number> {
  if (keys.length === 0) return 0;
  return enqueueWrite(async () => {
    const raw = readRawEntries();
    const kept = raw.filter(
      (entry) => !(isMountRecord(entry) && keys.some((key) => sameMountKey(entry, key))),
    );
    const removed = raw.length - kept.length;
    if (removed > 0) await writeRawEntries(kept);
    return removed;
  });
}

/**
 * 写某角色的显式技能挂载集（权限页开关技能的单一写口）
 *
 * 语义：把该角色的 skill 记录物化成「恰好这些 ref」。空集时写入空集哨兵
 * （`NO_SKILL_MOUNT_REF`）——否则记录删光会被 `applyAgentMounts` 判成「无记录 = 默认全挂」
 * （fail-open），刚取消的最后一个技能又全回来了。只替换该角色的 skill 记录；其它角色、
 * server 记录、未知条目一律原样保留。
 *
 * @param rolePack 角色包身份
 * @param refs 目标技能名集合（空 = 显式一个都不挂）
 * @throws Error 写盘失败 / 超时
 */
export async function writeRoleSkillMounts(
  rolePack: string,
  refs: readonly string[],
): Promise<void> {
  const next = [...new Set(refs.filter((ref) => ref !== NO_SKILL_MOUNT_REF))];
  const targets = next.length > 0 ? next : [NO_SKILL_MOUNT_REF];
  await enqueueWrite(async () => {
    const raw = readRawEntries();
    const kept: unknown[] = [];
    const existing = new Map<string, Record<string, unknown>>();
    for (const entry of raw) {
      if (isMountRecord(entry) && entry.rolePack === rolePack && entry.kind === 'skill') {
        existing.set(entry.ref, entry as unknown as Record<string, unknown>);
        continue;
      }
      kept.push(entry);
    }
    for (const ref of targets) {
      const old = existing.get(ref);
      kept.push(old ? { ...old, rolePack, kind: 'skill', ref } : { rolePack, kind: 'skill', ref });
    }
    await writeRawEntries(kept);
  });
}

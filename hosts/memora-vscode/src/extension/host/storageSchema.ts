import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveProjectDataDir } from './projectDataDir.js';
import { atomicWriteFileSync } from './atomicWriteSync.js';

/**
 * 工作区数据目录的**版本锚点**（唯一真源）
 *
 * 为什么需要：宿主三处 JSON 落盘（`memories.json` / `rounds/` / `sessions/`）此前没有任何
 * 版本标记，旧版读新版数据只能靠「字段宽容」推断——解析得到什么、丢了什么，事后无从判断。
 * 本模块在工作区数据目录放一个 `schema-version.json`，写侧首次落盘时创建、读侧先核对。
 *
 * 语义（**显式拒绝，不降级**）：
 * - 无锚点文件 ⇒ 视为 `1`（老工作区，本版之前的数据本来就没有标记），**读取不写盘**；
 * - 锚点 `> STORAGE_SCHEMA_VERSION`（由更新版本写过）⇒ 本版**拒绝读取**并把写入一并挡下，
 *   理由：新版可能加了本版不认识的字段/结构，按老逻辑读进来再写回会静默丢掉那些字段；
 *   宁可本版这一次什么都不做（用户看到空库 + 一条明确日志），也不制造不可逆的覆盖。
 *   闸口覆盖面：三处主存储的整档 load/save（`memories.json` / `rounds/` / `sessions/`）、
 *   会话 journal 追加 / 整写 / 删除、Round 删除（回收站）、派活账本读写、以及记忆库装配入口
 *   （`createHostMemoryStorage` 判闸后不打开 `memories.db`）；会话目录迁移只经 `sessionStore`
 *   已判闸的入口调用，不另设直连。
 * - 锚点 `<=` 当前 ⇒ 正常读写（低版本数据靠各存储自己的字段宽容升级）。
 *
 * 只在**写侧**创建锚点：恢复链有「激活期只读」纪律，读路径不落盘。
 */
export const STORAGE_SCHEMA_VERSION = 1;

/** 锚点文件名（工作区数据目录下，与 `memories.json` 同级） */
export const SCHEMA_FILE_NAME = 'schema-version.json';

/** 锚点文件绝对路径 */
export function resolveSchemaFilePath(workspacePath: string): string {
  return join(resolveProjectDataDir(workspacePath), SCHEMA_FILE_NAME);
}

/**
 * 读锚点版本
 *
 * @returns 无文件 / 坏文件 ⇒ `1`（老数据）；否则取 `schemaVersion` 的整数值
 */
export function readSchemaVersion(workspacePath: string): number {
  const filePath = resolveSchemaFilePath(workspacePath);
  if (!existsSync(filePath)) return 1;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    const value =
      parsed && typeof parsed === 'object'
        ? (parsed as { schemaVersion?: unknown }).schemaVersion
        : undefined;
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : 1;
  } catch {
    return 1;
  }
}

/** 本版能否读写该工作区数据（`false` = 锚点比本版新，必须整体拒绝） */
export function isStorageCompatible(workspacePath: string): boolean {
  return readSchemaVersion(workspacePath) <= STORAGE_SCHEMA_VERSION;
}

/**
 * 写侧创建锚点（幂等）
 *
 * 已存在 ⇒ 不写（避免每次保存都碰一次文件）；不存在 ⇒ 创建为当前版本。
 * 调用点集中在各存储的 save 内，故锚点天然「随第一次落盘出现」。
 */
export function ensureSchemaAnchor(workspacePath: string): void {
  const filePath = resolveSchemaFilePath(workspacePath);
  if (existsSync(filePath)) return;
  atomicWriteFileSync(filePath, JSON.stringify({ schemaVersion: STORAGE_SCHEMA_VERSION }, null, 2));
}

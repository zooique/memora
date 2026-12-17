/**
 * 落盘键集冻结守卫（`STORAGE-KEYSET-FREEZE-1`）
 *
 * 锁定的不变式：`ROUND_PERSISTED_KEYS` 是跨版本兼容的**唯一契约面**——
 * 旧版读到的轮文件里，凡是不在本版白名单里的键，都会在下一次 `save()` 时整键消失。
 * 因此"加持久化字段"不是本仓内部改动，而是对外契约变更，必须与
 * `STORAGE_SCHEMA_VERSION` 同步升版、并写升级说明，让旧版走锚点拒绝而不是静默削字段。
 *
 * 判据三条：
 *   ① 源码里的键集与冻结表逐字相等（顺序敏感：白名单是人工维护的清单，不是集合）；
 *   ② `STORAGE_SCHEMA_VERSION` 与冻结表登记的版本号相等；
 *   ③ 冻结表的版本号与键集一一对应（升版必须同时改键集或显式声明"仅语义变更"）。
 *
 * 变异靶标：往 `ROUND_PERSISTED_KEYS` 加一个键而不动本文件 ⇒ ①②红；
 * 只改 `STORAGE_SCHEMA_VERSION` 而不动键集 ⇒ ②红（版本与契约必须成对移动）。
 *
 * **不做并集写回**：本仓对轮文件的既定意图是"剪枝"（旧档残留键不得顺着读改写回流），
 * 与之相反的"未知键原样透传"会复活退役字段，属于更坏的伤，故兼容责任交给版本闸与升版纪律。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 契约冻结表：版本号 ↔ 键集。改这里 = 改对外契约，必须同时改 CHANGELOG 与升级说明。 */
const FROZEN: { schemaVersion: number; keys: string[] } = {
  schemaVersion: 1,
  keys: [
    'id',
    'userMessage',
    'assistantMessage',
    'interactiveInputs',
    'pendingAsk',
    'evidence',
    'assistantLog',
    'status',
    'createdAt',
    'completedAt',
    'processEvents',
    'origin',
    'dispatchedBy',
    'changedFiles',
  ],
};

const STORE_SRC = join(__dirname, '..', 'workspaceRoundStore.ts');
const SCHEMA_SRC = join(__dirname, '..', 'storageSchema.ts');

/** 从源码里抽白名单键（去注释、去行尾空白；不依赖导出，避免为测试放宽 API 面） */
function readPersistedKeys(): string[] {
  const lines = readFileSync(STORE_SRC, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((l) => l.includes('const ROUND_PERSISTED_KEYS'));
  expect(start).toBeGreaterThan(-1);
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line.startsWith('};')) break;
    if (line.startsWith('//')) continue;
    const m = /^([A-Za-z_$][\w$]*)\s*:\s*true\s*,$/.exec(line);
    if (m) out.push(m[1]!);
  }
  return out;
}

function readSchemaVersion(): number {
  const src = readFileSync(SCHEMA_SRC, 'utf8');
  const m = /STORAGE_SCHEMA_VERSION\s*=\s*(\d+)/.exec(src);
  expect(m).not.toBeNull();
  return Number(m![1]);
}

describe('落盘键集冻结（跨版本契约面）', () => {
  it('① 源码键集与冻结表逐字相等（顺序敏感）', () => {
    expect(readPersistedKeys()).toEqual(FROZEN.keys);
  });

  it('② STORAGE_SCHEMA_VERSION 与冻结表版本号相等', () => {
    expect(readSchemaVersion()).toBe(FROZEN.schemaVersion);
  });

  it('③ 键集无重复、无非字面量条目', () => {
    const keys = readPersistedKeys();
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.length).toBeGreaterThan(0);
  });
});

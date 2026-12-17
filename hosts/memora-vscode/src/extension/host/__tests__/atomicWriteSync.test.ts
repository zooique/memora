/**
 * 宿主同步原子写用例（`HOST-ATOMIC-WRITE-EPERM-1` 的判定面）。
 *
 * 为什么补：全量套件里三次间歇 EPERM 都落在这一条函数上（`rounds/index.json` / `memories.json`
 * 迁移 / zip 导入 commit），但此前**没有一处用例直接钉它的行为**——红项只能靠隔离复跑猜。
 * 这里钉三件事：覆盖写完整、失败不残留临时文件、失败时不影响目标文件原内容。
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../../__tests__/helpers/tmpDir.js';
import { atomicWriteFileSync } from '../atomicWriteSync.js';

/** 本文件改动过权限、需要还原的目录（临时目录本身由 helpers/tmpDir 登记清理） */
const chmodRestored: string[] = [];

afterEach(() => {
  for (const dir of chmodRestored.splice(0)) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // 目录可能已不存在
    }
  }
});

describe('atomicWriteFileSync：原子覆盖写', () => {
  it('覆盖既有文件：内容完整替换，且目录内无 .tmp 残留', () => {
    const dir = makeTempDir();
    const target = join(dir, 'memories.json');
    writeFileSync(target, '{"old":true}', 'utf-8');
    atomicWriteFileSync(target, '{"new":true}');
    expect(readFileSync(target, 'utf-8')).toBe('{"new":true}');
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('目录不存在时自动创建目标目录', () => {
    const dir = makeTempDir();
    const nested = join(dir, 'a', 'b');
    expect(existsSync(nested)).toBe(false);
    atomicWriteFileSync(join(nested, 'x.json'), 'ok');
    expect(readFileSync(join(nested, 'x.json'), 'utf-8')).toBe('ok');
  });

  it('写不进去时抛错，目标文件原内容不变且不留临时文件（不掩盖真实权限错误）', () => {
    if (process.platform === 'win32') {
      // Windows 上 chmod 对目录不生效（NTFS ACL 另说），此用例只在 POSIX 判定
      return;
    }
    // 用「目录不可写」制造确定性失败：写临时文件那一步就撞 EACCES/EPERM
    const dir = makeTempDir();
    const target = join(dir, 'locked.json');
    writeFileSync(target, 'old', 'utf-8');
    mkdirSync(join(dir, 'sub'), { recursive: true });
    chmodRestored.push(dir);
    chmodSync(dir, 0o500);
    expect(() => atomicWriteFileSync(target, 'new')).toThrow();
    chmodSync(dir, 0o700);
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(readFileSync(target, 'utf-8')).toBe('old');
  });
});

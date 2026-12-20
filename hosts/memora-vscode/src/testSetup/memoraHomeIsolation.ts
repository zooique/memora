/**
 * 宿主测试全局设置：把用户级数据根 `$MEMORA_HOME` 隔离到每个测试文件独立临时目录。
 *
 * 为什么必须：2026-12-20 起项目运行时数据默认落 `~/.memora/projects/<项目键>/`（ADR-051）。
 * 没有隔离时，调用 `resolveProjectDataDir(ws)` 的用例会把会话/记忆写进**真实用户目录**，
 * 既污染开发机数据又让用例间互相串数据。每个测试文件（vitest 独立 worker）一份临时根，
 * 文件内需要自定义根的用例可自行覆写 `process.env.MEMORA_HOME`（用完恢复）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const isolatedHome = mkdtempSync(join(tmpdir(), 'memora-host-test-home-'));
process.env.MEMORA_HOME = isolatedHome;

afterAll(() => {
  try {
    rmSync(isolatedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Windows 上个别用例未关闭的 SQLite 句柄会让临时目录清理失败（EBUSY）；
    // 临时目录留给系统回收，不能让它把用例判红
  }
});

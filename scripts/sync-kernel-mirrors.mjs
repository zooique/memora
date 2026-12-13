#!/usr/bin/env node
/**
 * 刷新所有宿主的「内核镜像」——`file:../..` 依赖在 pnpm 下是 `.pnpm/` 里的**拷贝**，
 * 内核 `build` 之后不会自动更新；不刷新则宿主 `tsc` / esbuild / vitest 全都读到旧一代。
 *
 * 为什么是脚本而不是在 `package.json` 里写两行 `pnpm -C ... install`：
 *   宿主清单的唯一真源是「`hosts/` 下各宿主的 `package.json` 声明了 `@zooique/memora`」
 *   （`listKernelConsumers`）。写死两条命令 = 第二份清单，新增宿主必然漏刷。
 *
 * 为什么 `CI=true`：非 TTY 下 pnpm 遇到「由别的 pnpm 版本建的 node_modules」会拒删拒建
 * （`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`，2026-10-30 实锤）；CI 模式 = 明确授权重建
 * + 锁文件必须与 package.json 同代（`frozen-lockfile`），顺带关掉「刷新顺手改写 lock」的路径。
 *
 * 用法：
 *   node scripts/sync-kernel-mirrors.mjs   # 逐个宿主 `pnpm install --offline`
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMirrorLive, listKernelConsumers } from './lib/kernel-generation.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const hosts = listKernelConsumers(ROOT);
if (hosts.length === 0) {
  console.error('[sync-kernel-mirrors] ❌ 未找到依赖 @zooique/memora 的宿主——清单判据失效？');
  process.exit(1);
}

for (const host of hosts) {
  // 直连形态（软链到内核根）：读的永远是当前产物，刷新无对象、且离线安装可能因元数据缺失误红
  if (isMirrorLive(host.dir, ROOT)) {
    console.log(`[sync-kernel-mirrors] ${host.label} 直连内核根（无拷贝），跳过`);
    continue;
  }
  process.stdout.write(`[sync-kernel-mirrors] ${host.label} ← pnpm install --offline … `);
  const r = spawnSync('pnpm', ['install', '--offline'], {
    cwd: host.dir,
    stdio: 'pipe',
    shell: process.platform === 'win32',
    env: { ...process.env, CI: 'true' },
    encoding: 'utf8',
  });
  if (r.status !== 0) {
    console.log('❌');
    console.error(r.stdout ?? '');
    console.error(r.stderr ?? '');
    process.exit(1);
  }
  console.log('✅');
}

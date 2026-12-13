#!/usr/bin/env node
/**
 * 代号戳校验 — 「宿主读到的内核」是不是当前源码那一代
 *
 * 判据与措辞全部在 `scripts/lib/kernel-generation.mjs`（唯一实现）；本文件只负责
 * 打印与退出码，不复制任何口径。
 *
 * 两个消费点：
 *   ① 本地门禁 `kernel:generation:verify`（full 档，紧随 `host:sync`）——证明刷新真的生效；
 *   ② 门禁前置断言（不含 `kernel:build` 的档，如 fast）——不重建就没有「刷新生效」可证明，
 *      只能先证明「当下这一代是自洽的」，否则拒绝出证（fail-closed）。
 *
 * 用法：
 *   node scripts/verify-kernel-generation.mjs   # 通过 exit 0；不通过 exit 1 并给出修复命令
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectGeneration } from './lib/kernel-generation.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const verdict = inspectGeneration(ROOT);
if (verdict.ok) {
  console.log('[kernel-generation] ✅ 代号戳一致：src → dist → 宿主镜像 同为一代');
} else {
  console.error(`[kernel-generation] ❌ ${verdict.message}`);
  console.error(`[kernel-generation] 判据代码：${verdict.code}`);
  console.error(`[kernel-generation] 修复：${verdict.fix}`);
  process.exit(1);
}

#!/usr/bin/env node
/**
 * 构建收尾：把「这一代 dist 由哪份 src 生成」写成代号戳
 *
 * 位置约束：必须是 `npm run build` 的**最后一环**（`tsc` + `tsc-alias` 都落盘之后），
 * 否则戳会记录上一代的 dist 哈希，判据随即变成自欺。
 *
 * 为什么不写成 `node -e "..."`：`package.json` 里的内联脚本跨平台引号/转义易错，
 * 且判据口径要 import 同一实现（`scripts/lib/kernel-generation.mjs`），不该在 JSON 里重写一遍。
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeGeneration } from './lib/kernel-generation.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

try {
  const { srcHash, distHash } = writeGeneration(ROOT);
  console.log(
    `✅ 代号戳写入：dist/.generation.json（srcHash=${srcHash.slice(0, 12)} distHash=${distHash.slice(0, 12)}）`,
  );
} catch (err) {
  console.error(`❌ 写代号戳失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

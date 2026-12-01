#!/usr/bin/env node
/**
 * 发布 vsix 到 Open VSX（Trusted Publishing），把「版本已存在」视为成功。
 *
 * 为什么单独成脚本，而不是在 workflow 里写两段 bash：
 *   tag 发布与「仅补发」dispatch 两条入口共用同一段判定。Open VSX 的版本号永久保留
 *   （同版本永不能再发），首跑 30 秒超时但服务端已入库、或人工重跑，都会得到
 *   `already published`。这段语义若两处各写一遍，迟早只改一处。
 *
 * 用法：node scripts/publish-open-vsx.mjs <vsix 路径>
 * 退出码：0 = 发布成功或该版本已存在；1 = 真失败（非「已存在」）。
 */
import { spawn } from 'node:child_process';

/** ovsx 版本锁定（发布链不被上游 minor 变更偷袭，与 vsce 同纪律） */
const OVSX_VERSION = '1.3.0';

/** 待发布的 vsix 路径（必填；workflow 传刚过闸的产物或 Release 下载件） */
const vsix = process.argv[2];
if (!vsix) {
  console.error('用法：node scripts/publish-open-vsx.mjs <vsix 路径>');
  process.exit(2);
}

/**
 * 运行 `npx ovsx publish`，边回显边累积输出。
 *
 * 为什么要累积输出：失败时只能从 CLI 文本区分「版本已存在」与真故障，
 * 退出码两者都是 1（ovsx 不提供细分码）。
 *
 * @returns {Promise<{code: number|null, output: string}>} 退出码与合并后的输出
 */
function runPublish() {
  return new Promise((resolve) => {
    // OIDC 走 Trusted Publishing：CI 需 id-token: write，无任何密钥
    const child = spawn(
      'npx',
      ['--yes', `ovsx@${OVSX_VERSION}`, 'publish', vsix, '--trusted-publishing'],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        // Windows 下 npx 是 .cmd，只有经 shell 才能直接执行；CI（linux）不受影响
        shell: process.platform === 'win32',
      },
    );
    /** 合并后的 stdout/stderr（CI 日志里保持原有先后顺序） */
    let output = '';
    const forward = (chunk) => {
      output += chunk.toString();
      process.stdout.write(chunk);
    };
    child.stdout.on('data', forward);
    child.stderr.on('data', forward);
    child.on('close', (code) => resolve({ code, output }));
  });
}

const { code, output } = await runPublish();
if (code === 0) process.exit(0);
// 「已存在」= 该出口在更早的一次尝试里已经完成（超时断连 / 重跑），不能算失败
if (/already published/i.test(output)) {
  console.log('Open VSX 已有该版本 → 视为发布成功（版本号不可回收）');
  process.exit(0);
}
process.exit(1);

/**
 * esbuild 构建配置 — 将 @zooique/memora 内核内联，vscode 标为 external
 *
 * 目的：
 *   - 解决 file: 依赖的 junction 导致 vsix 把整个项目打包进去的问题
 *   - 减少 vsix 大小（从 150MB+ 降到百 KB 级）
 *   - 加快插件加载速度（单文件，无需 node_modules 解析）
 *
 * 输出结构：
 *   dist/
 *   ├── extension/extension.js    ← 主入口（内联内核 + 插件代码）
 *   ├── shared/protocol.js        ← 类型声明（webview 编译用；tsc 直出、不再打包）
 *   ├── webview/panels/*.js       ← 面板源码（tsc 直出、不再打包；import vscode + 内核运行时
 *   │                                ⇒ 运行在**扩展宿主**侧，不在 webview 里）
 *   ├── webview/scripts/*.js      ← webview **运行时入口**（**由本文件步骤 3 另行 esbuild
 *   │                                打包**为 browser/iife，如 chatView.js / settingsView.js）；
 *   │                                scripts|helpers|components|styles 的浏览器侧代码随入口
 *   │                                一并 bundle 进 IIFE。webview 运行时对内核只有 import type、
 *   │                                无运行时依赖 ⇒ webview 侧任何内核语义（如日期键格式化）
 *   │                                只能**镜像**，不能 import
 *   ├── extension/role-packs      ← 内置角色包（manifest.json + persona/rules/skills .md，copy 处理）
 *   ├── extension/skills          ← 全局技能池（.md，所有角色共享，SkillManager 扫描）
 *   └── .build-stamp.json         ← 构建戳（记录构建时的内核 dist 哈希）
 *
 * 构建戳：
 *   内联意味着「内核改了、宿主 bundle 仍是旧的」是一种**静默**失败——门禁看不见。
 *   故构建期把内核 dist 内容哈希写进 dist/.build-stamp.json，由
 *   `scripts/verify-dist-contract.mjs` 在门禁里比对，判「用户实际运行的 bundle 是否与内核同代」。
 *
 * 角色包单一真理源（机制化同步）：
 *   宿主不再自持角色包源，dist/extension/role-packs 从内核 role-packs/（仓库根）
 *   构建期复制生成——内核改一处即全量同步，消除复制分叉漂移。
 */
import * as esbuild from 'esbuild';
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  existsSync,
  renameSync,
  statSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
// 兜底契约包名：取内核常量（SSOT），不在本构建脚本另写字面量——
// 宿主 bundle 本就要解析 @zooique/memora，此处复用同一依赖、无新增耦合；
// 内核未 build 时构建即失败（fail fast，优于静默沿用旧值漂移）。
import { BUILTIN_FALLBACK_PACK } from '@zooique/memora';
// 内核 dist 内容哈希：与 scripts/verify-dist-contract.mjs 共用**同一实现**（SSOT，勿各自重写）
import { hashKernelDist } from '../../scripts/lib/dist-hash.mjs';
// 代号戳判据（src→dist→镜像 三腿）：与门禁 `verify-kernel-generation` 共用同一实现（SSOT）
import { inspectGeneration } from '../../scripts/lib/kernel-generation.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const KERNEL_ROOT = join(__dirname, '..', '..');
const DIST = join(__dirname, 'dist');
const SRC = join(__dirname, 'src');

/**
 * 复制规划：递归复制资产目录（esbuild 不处理 .md/.json，插件内置角色包和全局技能需随 dist 分发）
 *
 * 角色包目录由内核 RolePackManager 从 configDir/role-packs/ 扫描装载
 * （manifest.json + persona.md + rules.md + skills/）。
 * 全局技能目录（src/extension/skills/）由内核 SkillManager 从 configDir/skills/
 * 扫描装载（所有角色共享的通用技能）。
 *
 * @param srcDir 源资产目录
 * @param outDir 输出资产目录
 * @param cleanTop 顶层调用是否先清空 outDir（仅顶层传 true；递归子目录不重复清理——
 *                 嵌套 rmSync 递归删目录会触发原生崩溃，也保证改名/删除源文件不残留旧副本）
 */
function copyAssetsRecursive(srcDir, outDir, cleanTop = false) {
  if (!existsSync(srcDir)) return;
  // 先清后拷保证构造 parity：目标目录为全派生资产（role-packs / skills），
  // 源码中删除/改名的文件不会残留旧副本。
  if (cleanTop) rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const entry of readdirSync(srcDir)) {
    const srcPath = join(srcDir, entry);
    const outPath = join(outDir, entry);
    if (statSync(srcPath).isDirectory()) {
      copyAssetsRecursive(srcPath, outPath);
    } else {
      copyFileSync(srcPath, outPath);
    }
  }
}

/**
 * 复制内置角色包目录（manifest.json + persona.md + rules.md + skills/）
 *
 * 单一真理源（机制化同步）：宿主不持有角色包源，从内核
 * role-packs/（仓库根）复制到 dist，避免与内核分叉漂移——
 * 内核改一处，宿主构建期全量跟上。
 *
 * 兜底契约包构建期校验：`BUILTIN_FALLBACK_PACK` 锁定的兜底包
 * 是机制底线（随内核分发、宿主 UI 禁删），缺失即构建失败——校验前移，失败尽早
 * （运行时缺失则退化为「无 persona 运行 + warning」，不装配失败）。
 */
function copyRolePacks() {
  // 仓库根 role-packs/（内核角色包，随 npm 发布，兼作宿主生产角色包源）
  const kernelRolePacks = join(__dirname, '..', '..', 'role-packs');
  // 内核常量 BUILTIN_FALLBACK_PACK 锁定名（SSOT：直接取内核导出，不在此处镜像字面量）
  const fallbackPackDir = BUILTIN_FALLBACK_PACK;
  if (!existsSync(join(kernelRolePacks, fallbackPackDir))) {
    throw new Error(
      `[BUILD:ROLE_PACK] 兜底契约包缺失：role-packs/${fallbackPackDir}/ 不存在，` +
        `无法构建（BUILTIN_FALLBACK_PACK 锁定，改名须走 ADR）`,
    );
  }
  copyAssetsRecursive(kernelRolePacks, join(DIST, 'extension', 'role-packs'), true);
}

/** 复制全局技能池（.md 文件，所有角色共享） */
function copyGlobalSkills() {
  copyAssetsRecursive(join(SRC, 'extension', 'skills'), join(DIST, 'extension', 'skills'), true);
}

async function main() {
  // 0. 打包前先证明「要内联进来的内核 == 当前内核 dist」——否则后面写的构建戳会替一份
  //    **没被打包进来**的 dist 背书（KERNEL-GENERATION-GATE-1 的第二种形状：戳取自内核
  //    仓库的 dist，而 esbuild 实际读的是 node_modules 里的 file: 拷贝）。
  //    判据与措辞全部来自 scripts/lib/kernel-generation.mjs，本处只做「不新鲜就拒绝打包」。
  const generation = inspectGeneration(KERNEL_ROOT, [{ label: 'memora-vscode', dir: __dirname }]);
  if (!generation.ok) {
    console.error(
      `❌ 拒绝打包：宿主将读到与当前内核源码不同代的产物（${generation.code}）\n` +
        `   ${generation.message}\n` +
        `   修复：${generation.fix}`,
    );
    process.exit(1);
  }

  // 1. 复制内置角色包 + 全局技能（esbuild 不处理 .md/.json）
  copyRolePacks();
  copyGlobalSkills();

  // 2. esbuild 打包 extension 入口（内联 @zooique/memora）
  // 输入与输出为同一文件会冲突，先输出到临时文件再替换
  const entry = join(DIST, 'extension', 'extension.js');
  const tmp = join(DIST, 'extension', 'extension.bundle.js');
  await esbuild.build({
    entryPoints: [entry],
    outfile: tmp,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    sourcemap: true,
    minify: false,
    keepNames: true,
    // vscode 由宿主运行时提供，不打包
    external: ['vscode'],
    // ⚠️ 勿删：ESM 产物里补上 CJS 的 require 通道。
    // 背景（2026-10-24 真机实测）：MCP SDK 的 ESM 产物 `client/stdio.js` 依赖
    // cross-spawn@7，后者是**纯 CJS**、内部 `require("child_process")`；esbuild 输出
    // ESM 时会把它包成 `__commonJS` + `__require(...)`，而 ESM 里没有 `require`
    // ⇒ shim 抛 `Dynamic require of "child_process" is not supported`，**扩展激活即失败**。
    // shim 是 `typeof require !== "undefined" ? require : ...` 且在顶层立即求值 ⇒
    // banner 插在最前，让这里的 `require` 先于 shim 就位（用别名避开与产物内同名导入冲突）。
    // 守护 = scripts/verify-bundle-loadable.mjs（构建后真实加载产物，已挂 compile 末尾）。
    banner: {
      js: [
        "import { createRequire as __memoraCreateRequire } from 'node:module';",
        'const require = __memoraCreateRequire(import.meta.url);',
      ].join('\n'),
    },
  });
  // 用打包产物替换原生编译产物
  renameSync(tmp, entry);

  console.log('✅ esbuild 打包完成：dist/extension/extension.js');

  // 3. esbuild 打包 webview 运行时脚本（browser/iife，供 webview.asWebviewUri 引用）
  //    以 *Main 入口打包「定义 + 自执行」IIFE（CSP 'self' 下无法用
  //    内联脚本调用工厂）；outfile 与面板引用的 chatView.js/settingsView.js 对齐，
  //    覆盖 tsc 的同名 ESM 编译产物（tsc 负责类型检查，esbuild 负责产出）。
  //    注：纯 tsc watch 开发模式下 webview 脚本不 bundle（生产 compile 才正确），
  //    如需 watch 可后续补 webview 脚本的 esbuild --watch。
  const webviewScripts = [
    { entry: 'chatViewMain.ts', out: 'chatView.js' },
    { entry: 'settingsViewMain.ts', out: 'settingsView.js' },
    // 工作台 v0：编辑器区只读面板的运行时入口（不保活，ready 后全量渲染快照）
    { entry: 'workbenchViewMain.ts', out: 'workbenchView.js' },
  ];
  for (const { entry, out } of webviewScripts) {
    await esbuild.build({
      entryPoints: [join(SRC, 'webview', 'scripts', entry)],
      outfile: join(DIST, 'webview', 'scripts', out),
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: 'es2022',
      sourcemap: true,
      minify: false,
      keepNames: true,
      // 守卫：webview 运行时**禁止值导入内核**（上方文件头「webview 只 import type」的机检）。
      // 没有它时，同样的错误会炸成 32 条 `Could not resolve "node:*"`（2026-10-28 事故）——
      // 报错指不到根因，下一个人得从 barrel 一路反推才知道是哪一行 import 引进来的。
      // `import type` 会在 TS 转换阶段被剥离 ⇒ 不触发本 resolve，故不误伤纯类型导入。
      plugins: [
        {
          name: 'webview-no-kernel-runtime-import',
          setup(build) {
            build.onResolve({ filter: /^@zooique\/memora$/ }, () => ({
              errors: [
                {
                  text:
                    'webview 运行时禁止值导入内核 @zooique/memora：webview 打包是 platform=browser，' +
                    '内核 barrel 会把 node:fs/node:path 整个拖进浏览器包 ⇒ 插件打不出来。' +
                    '解法：① 需要的若是纯函数/常量，按消费侧下沉到独立模块并让 node 侧持有（参照 ' +
                    'src/shared/imageTokenBudget.ts）；② 需要内核算式的值，由宿主算好回传；' +
                    '③ 纯类型可用 import type。详见本文件头部「webview 运行时对内核只有 import type」。',
                },
              ],
            }));
          },
        },
      ],
    });
  }
  console.log('✅ esbuild webview 打包完成：dist/webview/scripts/');

  // 4. 写构建戳：记录本次构建所基于的内核 dist 内容哈希（供 verify-dist-contract 判同代）
  //    第 0 步已断言「镜像 dist == 内核 dist」，故这个哈希与被内联进来的内核是**同一个东西**
  //    ——此前没有这一步断言，戳写的是内核 dist 的哈希，而 bundle 里可能是旧镜像（假绿）。
  const kernelDistHash = hashKernelDist(KERNEL_ROOT);
  writeFileSync(
    join(DIST, '.build-stamp.json'),
    `${JSON.stringify({ schema: 1, kernelDistHash, builtAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8',
  );
  console.log(
    `✅ 构建戳写入：dist/.build-stamp.json（kernelDistHash=${String(kernelDistHash).slice(0, 12)}）`,
  );
}

main().catch((err) => {
  console.error('❌ esbuild 构建失败:', err);
  process.exit(1);
});

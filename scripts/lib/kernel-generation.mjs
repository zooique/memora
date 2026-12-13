/**
 * 内核「代号戳」— 判「宿主读到的类型/产物」是不是当前源码那一代
 *
 * 为什么存在（缺口，2026-12-14 实锤）：
 *   宿主以 `file:../..` 依赖内核，`node_modules/@zooique/memora` 是 `.pnpm/` 下的**拷贝**
 *   （硬链镜像，非软链到仓库根）⇒ 内核 `build` 之后镜像**不会自动更新**，宿主 `tsc`
 *   读到的是**上一代** `.d.ts`。门禁此前既没有「dist 与 src 同代」的判据，也没有
 *   「镜像与 dist 同代」的判据，于是「宿主 typecheck 全绿」可以与「宿主看到的内核是旧的」
 *   并存——`HOST-REGISTER-RESULT-1`（truthy 判真）就是被旧 `dist` 掩盖出来的假绿。
 *
 * 三条腿（缺一不可，判的是三份**内容**是否同一代）：
 *   ① `src` → `dist`：`srcHash` 是构建时对 `src/**` 源码算的哈希，当前重算必须相等；
 *   ② `dist` 自身：`distHash` 是构建结束时对 `dist/**` 算的哈希，当前重算必须相等
 *      （防「半建」「手改产物」「清了一半又中断」）；
 *   ③ `dist` → 宿主镜像：每个宿主 `node_modules/@zooique/memora/dist` 的内容哈希
 *      必须等于 `distHash`（防「build 完忘了 sync」，即 2026-10-16 那次 5 红同根）。
 *
 * 为什么用内容哈希而不是 mtime：
 *   mtime 会被 `git checkout` / `restore` 任意改写（检出旧提交后 `src` 的 mtime 可能比
 *   `dist` 还新），据此判同代会产生**随机的假绿/假红**；内容哈希与「谁碰过文件」无关。
 *
 * 为什么戳放在 `dist/` 里跟着产物走：
 *   镜像拷贝的是整个包目录 ⇒ 戳随 `dist` 一起被复制，镜像自带「我是哪一代」的凭据；
 *   放在仓库根或 `.workbuddy/` 下则镜像无从携带，判据只能回读内核侧，无法证明镜像本身。
 *
 * 口径（改口径 = 改判据，须带观测与退出条件）：
 *   - `src` 侧与 `tsconfig.build.json#exclude` 对齐：排除 `__tests__` 段、`*.test.ts`、
 *     `*.spec.ts`、`*.d.ts`——构建不产出它们的产物，纳入会让「只动测试」判成换代；
 *   - `dist` 侧复用 `scripts/lib/dist-hash.mjs`（宿主构建戳、契约校验共用同一实现）；
 *   - 哈希输入按相对路径字典序排序后逐个喂 `relpath\0content\0`，与遍历顺序无关。
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { hashKernelDist } from './dist-hash.mjs';

/** 代号戳文件名（落在 `dist/` 内，随镜像一起被拷贝） */
export const GENERATION_FILE = '.generation.json';

/** 宿主以 `file:../..` 依赖内核时，内核的包名 */
const KERNEL_PACKAGE_NAME = '@zooique/memora';

/** 修复命令的唯一出处（判据措辞引用它，不在各处手写命令行） */
const FIX = {
  rebuild: 'npm run build:clean',
  syncMirrors: 'node scripts/sync-kernel-mirrors.mjs',
  syncAll: 'npm run kernel:generation:sync',
};

/**
 * 列出依赖内核的宿主包（判据与镜像刷新共用的唯一清单）
 *
 * 真源 = `hosts/` 下各宿主的 `package.json` 是否声明 `@zooique/memora`：新增宿主只要声明依赖就自动
 * 进判据，不依赖任何手维护的数组（「忘了加一行」不会再变成漏判）。
 *
 * @param {string} kernelRoot 内核仓库根
 * @returns {Array<{label:string, dir:string}>} label 取目录名，供措辞使用
 */
export function listKernelConsumers(kernelRoot) {
  const hostsDir = join(kernelRoot, 'hosts');
  if (!existsSync(hostsDir)) return [];
  /** @type {Array<{label:string, dir:string}>} */
  const hosts = [];
  for (const entry of readdirSync(hostsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(hostsDir, entry.name);
    const pkgPath = join(dir, 'package.json');
    if (!existsSync(pkgPath)) continue;
    /** @type {{dependencies?:Record<string,string>,devDependencies?:Record<string,string>}} */
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    } catch {
      continue;
    }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps[KERNEL_PACKAGE_NAME] === undefined) continue;
    hosts.push({ label: entry.name, dir });
  }
  return hosts;
}

/**
 * 是否属于「构建不消费」的源码文件（与 `tsconfig.build.json#exclude` 对齐）
 *
 * @param {string} relPosix 以 `/` 分隔的相对路径
 * @returns {boolean} true = 排除
 */
function isExcludedSrc(relPosix) {
  if (relPosix.split('/').includes('__tests__')) return true;
  return /\.(?:test|spec)\.ts$/.test(relPosix) || relPosix.endsWith('.d.ts');
}

/**
 * 计算内核源码面哈希（`src/**` 中参与构建的那部分）
 *
 * @param {string} kernelRoot 内核仓库根（含 `src/` 的那一层）
 * @returns {string} 小写十六进制 sha256；`src/` 不存在时抛错（配置错误而非「无源码」）
 */
export function hashKernelSrc(kernelRoot) {
  const srcDir = join(kernelRoot, 'src');
  if (!existsSync(srcDir)) {
    throw new Error(`[kernel-generation] 找不到源码目录：${srcDir}`);
  }

  /** @type {string[]} */
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__') continue;
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts')) continue;
      const rel = relative(srcDir, full).split(sep).join('/');
      if (isExcludedSrc(rel)) continue;
      files.push(full);
    }
  };
  walk(srcDir);
  files.sort();

  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(relative(srcDir, file).split(sep).join('/'));
    hash.update('\0');
    hash.update(readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * 读并校验代号戳的形态
 *
 * 形态不合法与「没有戳」分开报（前者是手改/截断，后者是旧构建产物），
 * 但两者对判据都是「不可信」——不猜、不放行。
 *
 * @param {string} distDir 内核 `dist/` 绝对路径
 * @returns {{srcHash:string, distHash:string, builtAt:string} | null}
 *          合法戳；缺失返回 null；存在但形态不合法抛错
 */
export function readGeneration(distDir) {
  const path = join(distDir, GENERATION_FILE);
  if (!existsSync(path)) return null;
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`[kernel-generation] 代号戳不是合法 JSON（${path}）：${message}`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`[kernel-generation] 代号戳不是对象（${path}）`);
  }
  const rec = /** @type {{schema?:unknown,srcHash?:unknown,distHash?:unknown,builtAt?:unknown}} */ (
    parsed
  );
  if (
    rec.schema !== 1 ||
    typeof rec.srcHash !== 'string' ||
    typeof rec.distHash !== 'string' ||
    typeof rec.builtAt !== 'string'
  ) {
    throw new Error(`[kernel-generation] 代号戳字段不合 schema=1（${path}）`);
  }
  return { srcHash: rec.srcHash, distHash: rec.distHash, builtAt: rec.builtAt };
}

/**
 * 构建结束时写代号戳（**必须在产物落盘之后调用**）——`npm run build` 的最后一环
 *
 * @param {string} kernelRoot 内核仓库根
 * @returns {{srcHash:string, distHash:string}} 写入的两条内容哈希（供调用方打印）
 */
export function writeGeneration(kernelRoot) {
  const distDir = join(kernelRoot, 'dist');
  const distHash = hashKernelDist(kernelRoot);
  if (distHash === null) {
    throw new Error(`[kernel-generation] 构建结束时 dist/ 不存在：${distDir}`);
  }
  const srcHash = hashKernelSrc(kernelRoot);
  writeFileSync(
    join(distDir, GENERATION_FILE),
    `${JSON.stringify(
      { schema: 1, srcHash, distHash, builtAt: new Date().toISOString() },
      null,
      2,
    )}\n`,
    'utf8',
  );
  return { srcHash, distHash };
}

/**
 * 宿主侧「内核镜像」的 dist 绝对路径（按 pnpm 真实解析结果，不假设布局）
 *
 * 为什么不直接 `join(hostDir,'node_modules','@zooique','memora','dist')`：
 *   那是一层软链，指向 `.pnpm/... /node_modules/@zooique/memora`；esbuild / tsc 读的是
 *   **解链后的拷贝**，判据必须落在同一处，否则判的是软链而打包的是拷贝（同语义两实现）。
 *
 * @param {string} hostDir 宿主包根（含 `node_modules/` 的那一层）
 * @returns {string | null} 镜像 dist 路径；宿主未安装该依赖时返回 null
 */
export function resolveHostMirrorDist(hostDir) {
  const link = join(hostDir, 'node_modules', ...KERNEL_PACKAGE_NAME.split('/'));
  if (!existsSync(link)) return null;
  try {
    return join(realpathSync(link), 'dist');
  } catch {
    return null;
  }
}

/**
 * 该宿主的「内核镜像」是否**直连**内核仓库（软链直达根，没有拷贝）
 *
 * 为什么需要区分：pnpm 对 `file:` 依赖有两种落地形态——`.pnpm/` 下的**拷贝**（会陈旧，
 * 必须 `pnpm install` 刷新）与**软链直达仓库根**（永远读当前产物，无陈旧可言）。
 * `memora-mcp` 实为后者（`node_modules/@zooique/memora -> <内核根>`），
 * 若对它也跑刷新，只会因离线元数据缺失而误红——**判「要不要刷」需要事实，不是一律刷**。
 *
 * @param {string} hostDir 宿主包根
 * @param {string} kernelRoot 内核仓库根
 * @returns {boolean} true = 直连，无需刷新
 */
export function isMirrorLive(hostDir, kernelRoot) {
  const link = join(hostDir, 'node_modules', ...KERNEL_PACKAGE_NAME.split('/'));
  if (!existsSync(link)) return false;
  try {
    return realpathSync(link) === realpathSync(kernelRoot);
  } catch {
    return false;
  }
}

/**
 * 三腿判据 + 措辞的唯一实现（两个消费点：门禁前置断言 / `verify-kernel-generation`）
 *
 * 一次只报**第一条**不满足的腿：后续腿的结论依赖前一条（src 已换代时，镜像之差不携带
 * 新信息），报一串并列原因会把「先修哪个」变成猜谜。
 *
 * @param {string} kernelRoot 内核仓库根
 * @param {Array<{label:string, dir:string}>} [hosts] 参与判据的宿主；缺省 = 所有依赖内核的宿主
 * @returns {{ok:true} | {ok:false, code:string, message:string, fix:string}} 判据结论
 */
export function inspectGeneration(kernelRoot, hosts = listKernelConsumers(kernelRoot)) {
  const distDir = join(kernelRoot, 'dist');
  const distNow = hashKernelDist(kernelRoot);
  if (distNow === null) {
    return {
      ok: false,
      code: 'dist-missing',
      message: '内核 dist/ 不存在——宿主类型检查与打包都无产物可用（读到的是空/旧类型）',
      fix: FIX.syncAll,
    };
  }

  const gen = readGeneration(distDir);
  if (gen === null) {
    return {
      ok: false,
      code: 'generation-unknown',
      message: `dist/ 无代号戳（${GENERATION_FILE}）——该产物由旧版构建生成，无法证明与当前源码同代`,
      fix: FIX.syncAll,
    };
  }

  const srcNow = hashKernelSrc(kernelRoot);
  if (gen.srcHash !== srcNow) {
    return {
      ok: false,
      code: 'src-newer',
      message:
        `dist/ 与 src/ 不同代（戳 srcHash=${gen.srcHash.slice(0, 12)}，当前 srcHash=` +
        `${srcNow.slice(0, 12)}）——宿主会按旧 .d.ts 判类型，改过的内核签名对宿主不可见`,
      fix: FIX.syncAll,
    };
  }

  if (gen.distHash !== distNow) {
    return {
      ok: false,
      code: 'dist-tampered',
      message:
        `dist/ 内容与构建时不一致（戳 distHash=${gen.distHash.slice(0, 12)}，当前 distHash=` +
        `${distNow.slice(0, 12)}）——产物被手改或构建中断（半建），不能作为判定依据`,
      fix: FIX.rebuild,
    };
  }

  for (const host of hosts) {
    const mirrorDist = resolveHostMirrorDist(host.dir);
    if (mirrorDist === null) {
      return {
        ok: false,
        code: 'mirror-missing',
        message: `宿主 ${host.label} 未安装 ${KERNEL_PACKAGE_NAME}（node_modules 缺该依赖），无法证明读到的内核是当前代`,
        fix: FIX.syncMirrors,
      };
    }
    const mirrorHash = hashKernelDist(dirname(mirrorDist));
    if (mirrorHash !== gen.distHash) {
      return {
        ok: false,
        code: 'mirror-stale',
        message:
          `宿主 ${host.label} 的内核镜像是旧代（镜像 ${String(mirrorHash).slice(0, 12)} ≠ ` +
          `dist ${gen.distHash.slice(0, 12)}）——内核 build 后未刷新 file: 镜像，宿主读到旧 .d.ts/旧实现`,
        fix: FIX.syncMirrors,
      };
    }
  }

  return { ok: true };
}

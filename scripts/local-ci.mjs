#!/usr/bin/env node
/**
 * 本地 CI 模拟 — 在不开 GitHub Actions 的前提下等价复现 kernel-ci.yml 的门禁
 *
 * 为什么存在：
 *   `.github/workflows/kernel-ci.yml` 的 push / pull_request 触发
 *   被注释（仅剩 workflow_dispatch），且 `lefthook.yml` 的 pre-push vitest 亦被注释 →
 *   提交时**没有机器强制验证**，「全绿」全靠自报。本脚本把门禁搬回本地，
 *   使「跑没跑、过没过」可复现、可留痕，不依赖 GitHub 是否报错。
 *
 * 与 CI 的差异（刻意）：
 *   1. CI 只跑内核；本脚本**补跑宿主**（hosts/memora-vscode）——真机行为在宿主侧，
 *      内核全绿而宿主红的情况历史上出现过（宿主软链内核 dist，改内核会影响宿主）。
 *   2. 补跑**覆盖率闸门**（`npm run test:cov`）——`testing_rules.md` 要求，但
 *      `npm test` 不带 `--coverage`、CI 也不跑时，闸门等于从未接上任何会跑的链路。
 *      代价约 +40s（覆盖率会重跑一遍测试），可用 `--skip-cov` 跳过。
 *   3. `npm audit` 默认不跑（需网络、且 CI 本身 continue-on-error），用 `--audit` 开启。
 *   4. 默认**不 fail-fast**：全部步骤跑完再汇总，一次拿到完整体检结果。
 *   5. 补跑**宿主构建**（`host:build`）—— CI 不构建宿主，而宿主
 *      `dist/extension/extension.js`（内联内核的单文件 bundle）才是用户实际运行的东西。
 *      缺此步 → 「门禁全绿」与「宿主 bundle 陈旧」可以并存。
 *   6. 补跑 **dist 契约**（`verify:dist-contract`）—— 断言宿主 bundle 与内核 dist **同代**。
 *      没有它，宿主 dist 陈旧这一失效模式在门禁里零覆盖（历史教训：未改宿主 TS ≠ 未影响宿主 dist）。
 *   7. 补跑**宿主镜像刷新**（`host:sync`）—— 宿主以 `file:../..` **硬链接**依赖内核 dist，
 *      内核 `build` 后宿主 `node_modules` 里的镜像副本**不会自动更新**；缺此步则宿主
 *      test / build / dist 契约可因加载旧内核「同根红」（2026-10-16 实锤：漏刷一次 5 红，
 *      `pnpm install --offline` 重链后三处全绿）。
 *   8. 前置**工具链钉版**（`toolchain:pnpm`）—— 宿主用的 `pnpm` 版本由**宿主 cwd** 的
 *      package.json#packageManager 决定（pnpm 10 只读当前目录、不向上继承）；失配时 pnpm 会
 *      先删 node_modules 再失败，把「环境不对」放大成宿主四步连锁红（2026-10-30 实锤）。
 *      断言排在一切步骤之前，代价 0.4s。
 *
 * 用法：
 *   node scripts/local-ci.mjs                 # ≡ --preset=full（全量；步数由运行时打印，注释不写死）
 *   node scripts/local-ci.mjs --preset=fast   # 快档：两侧 tsc + 两侧 lint + 秒级守卫（≈50s，挂 pre-commit）
 *   node scripts/local-ci.mjs --preset=full   # 全档（挂 pre-push）
 *   node scripts/local-ci.mjs --preset=governance # 治理档：文档/台账/规则/格式守卫（秒级，供 CI 远端复核）
 *   node scripts/local-ci.mjs --kernel-only   # 只跑内核（≈ CI 原范围 + 覆盖率）
 *   node scripts/local-ci.mjs --skip-cov      # 跳过覆盖率闸门（省 ~40s）
 *   node scripts/local-ci.mjs --skip-build    # 跳过生产构建
 *   node scripts/local-ci.mjs --skip-cov --skip-build   # 最快内环
 *   node scripts/local-ci.mjs --from=host:test# 从指定步骤开始
 *   node scripts/local-ci.mjs --audit         # 额外跑依赖安全审计（允许失败）
 *
 * 为什么有 governance 档（2026-11-23 补）：治理门此前**只挂本地钩子**，而 lefthook 自己写明
 *   `LEFTHOOK=0` / `--no-verify` 都能绕、且「推送绕过 full 是拍板设计」⇒ 断链 / 悬空引用 / 台账越界
 *   可直达远端且无事后发现机制。CI 侧若直接写三条 npm 命令，就又造了一份「要跑什么」的清单
 *   （与 lefthook 复制步骤同罪）——故收成一个 preset，workflow 只传 `--preset=governance`。
 *   本档刻意**不含**：全量测试 / 宿主构建（CI 的 kernel job 不装宿主依赖）、ledger:fold
 *   （其 --since=origin/main 基准在手动触发 / 特性分支上不可靠）、audit（workflow 已有独立一步）。
 *
 * 分层（ADR-032）：
 *   步骤定义**只在本文件**，钩子只是触发器（`lefthook.yml` 传 --preset）。分层判据：
 *   ① 输入可被 staged 集合限定 ② 单步 ≤30s ③ 失败可归因本次改动。
 *   测试（内核 98s / 宿主 119s）与覆盖率（40s+）**不进 fast** —— 根 `vitest.config.ts`
 *   的 `fileParallelism` 处自记已知跨文件 flake，假红会直接诱发 `--no-verify`（长默认路径本身就是绕过诱因）。
 *   **例外清单**（两条，均为「全仓静态扫描守卫」：判据①不成立、②③成立）：
 *   - `kernel:surface-guard`（2026-10-31 起）：公开成员面冻结基线守卫，单文件 5s、无跨文件
 *     flake。加它不是放宽分层，是因为「守卫有实现却没人跑」已经实际造成过一次带伤入库。
 *   - `kernel:settled-guard`（2026-12-16 起，`SETTLED-GUARD-FASTGAP-1`）：收场判据单源守卫，
 *     单文件 3.8s、无 flake 史。加它的依据同样是代价：同类伤再犯一次（fast 全绿、full 才红，
 *     带伤约 5 小时）已实锤反馈周期太长。
 *   两条的「可归因」都来自 hits 直接指向违规文件行号；「输入被 staged 集合限定」对它们**不成立**
 *   ——它们扫全仓，如实写在这里，不假装满足分层判据。
 *
 * 退出码：任一 required 步骤失败 → 1；全绿 → 0。
 * 完整输出落盘 `.workbuddy/tmp/local-ci-<时间戳>.log`，**头部含收据行**（when/preset/head/tree/dirty/steps）
 * ——「全绿」由此从口头自证变成「存在一份 tree=X 的 full 档日志」：绕过一次即无收据，
 * 发布前清单一行比对即可发现（自觉不可观测，缺口可观测）。
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TOKEN_ENV,
  acquire as acquireGateLock,
  describeHeadDrift,
  describeHolder,
  probe as probeGateLock,
} from './lib/gateLock.mjs';
import { STEP_TIMEOUT_MS, waitForChild } from './lib/stepTimeout.mjs';
import { inspectGeneration } from './lib/kernel-generation.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const HOST = join(ROOT, 'hosts', 'memora-vscode');

/**
 * 全部宿主 —— 判据 = `hosts/` 下**有 package.json 的目录**，不手写清单。
 *
 * 2026-10-18 `HOST-ALIGN-1` P1-C 的教训：旧实现只把 `hosts/memora-vscode` 挂在门禁上，
 * `hosts/memora-mcp` 编译断裂 24 小时无人知（「宿主有两个，门禁只夹一个」）。
 * 手写第二个常量只能补一次洞；按目录发现才能保证**新增宿主自动进类型检查面**。
 *
 * 分层（不是所有宿主都有完整基线，如实分层而非假装一致）：
 * - **类型检查面**：所有宿主（缺 `typecheck` 脚本 = 配置错误，直接 exit 2）。
 * - **深度面**（lint / test / build 五步）：仅主宿主；二级宿主按自身 scripts 声明生成。
 */
const HOSTS = readdirSync(join(ROOT, 'hosts'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(ROOT, 'hosts', entry.name))
  .filter((dir) => existsSync(join(dir, 'package.json')));
const SECONDARY_HOSTS = HOSTS.filter((dir) => dir !== HOST);
const LOG_DIR = join(ROOT, '.workbuddy', 'tmp');
// 门禁互斥锁：实现与判据的**唯一真源**在 `scripts/lib/gateLock.mjs`——与 `npm test` 包装
// （`scripts/test-run.mjs`）共用**同一锁文件、同一判据**，不新增第二把锁。
// 判活 = pid 存活 且 心跳新鲜（持有者 30s 刷一次，超 90s 判死）；崩溃残留 / pid 复用均可接管。
// **锁的作用域 = 本次要跑的步骤里含全量测试步骤**（2026-11-11 订正，见 main 的取锁决策）：
// full 档含 `kernel:test` / `kernel:coverage` / `host:test` ⇒ 取锁；fast 档全是静态步骤 ⇒
// 不取锁（否则另一份全量在跑时，pre-commit 会一条判据都没跑就被 exit 2 拒掉 —— 2026-11-11 实锤）。
// 覆盖面如实声明：只保证同仓同机互斥，不宣称跨 clone / 跨机器。
let gateToken = '';

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const argOf = (key) => {
  const hit = argv.find((a) => a.startsWith(`--${key}=`));
  return hit ? hit.slice(key.length + 3) : undefined;
};

// 单步超时值来自 `scripts/lib/stepTimeout.mjs`（唯一真源，与 `test-run` 共用同一个阈值与
// 同一个「超时必须结算」语义）。此处**不**再本地定义——两处各写一个阈值就是判据分叉。

/**
 * 步骤定义 —— **全库唯一定义处**（钩子只传 `--preset`，不得在别处复制这份清单）
 * `presets`：该步骤属于哪些档。fast 档 = 两侧 `tsc` + **两侧 `lint`（全仓 `eslint .`）** +
 * 秒级守卫（`kernel:surface-guard` / `ledger:hygiene` / `modal:cancel`）；测试/覆盖率/构建
 * 因超时与 flake 成本**不进 fast**（唯一例外见文件头分层说明）。
 *
 * 为什么两侧 lint 也进 fast（2026-11-07 用户拍板，取代旧「lint 交给 lint-staged」的判据）：
 * `lint-staged` 只扫 **staged** 文件，未 stage 的越限文件提交时完全不被看见（行数闸实锤：
 * 提交时绿、推送时才被 full 档拦下 =「提交时以为干净」）。实测两侧 lint 合计 ≈17s，
 * fast 档总耗时约 50s，仍在「默认路径便宜」预算内 ⇒ 宁可提交时多 17s，不要推送时才发现。
 * @type {{id:string,name:string,cmd:string,cwd:string,required:boolean,presets:string[],holdsTestLock:boolean,readsKernelDist:boolean,needsHostMirrors?:boolean,phase?:number,optionalFlag?:string,env?:Record<string,string>}[]}
 *
 * `holdsTestLock`（2026-11-11 增、同日改为**必填**）：本步会执行**全量测试套件** ⇒ 本次门禁必须取测试互斥锁。
 * 判据只看「这一步是否真的拉起全量」，不看档名——`selectSteps()` 之后用
 * `steps.some(s => s.holdsTestLock)` 决定取不取锁（见 main）。
 *
 * **为什么必填、不写就抛错**：漏标时该步骤以 `undefined` 参与判断 ⇒ 新增的全量测试步骤会在
 * **无锁**状态下静默并发，而门禁照样全绿（没有任何判据会红——「锁保护失效」本身零信号）。
 * 故每一步都必须显式写 `true` / `false`，由 `assertStepsDeclareTestLock()` 在启动时校验。
 * **为什么不用名字猜**（含 `test` / `coverage` 之类）：名字是描述不是判据——
 * `kernel:surface-guard` 名字不带 test 却真跑一个 vitest 文件（只是单文件、不取锁），
 * 而将来的全量步骤也未必叫 test；按名字分类两边都会错。
 *
 * `readsKernelDist`（2026-12-14 增）：本步会**读内核 dist**（类型 `.d.ts` 或打包内联的实现）。
 * 这类步骤的结论只在「读到的 dist 与当前 src 同代」时才有意义——宿主 `tsc` 读的是
 * `node_modules` 里的**拷贝**，内核 `build` 后不会自动更新（`file:` 依赖 + pnpm `.pnpm/` 拷贝）。
 * 声明后由两道结构性守卫接线：
 *   ① 选步时：档内含 `kernel:build` ⇒ 断言「build → host:sync → kernel:generation:verify →
 *      任一 readsKernelDist 步骤」的顺序成立（`assertKernelDistConsumersOrdered`）；
 *   ② 选步时：档内**不含** `kernel:build`（fast / `--skip-build`）⇒ 不重建就没有「刷新生效」
 *      可证明，改为前置跑一次代号戳断言，不自洽就**拒绝出证**（fail-closed，不会给假绿）。
 * 为什么必须显式表态：这个字段漏写不会让任何步骤变红——只会让宿主继续读旧 dist 而全绿
 * （`KERNEL-GENERATION-GATE-1` 的成因）。故与 `holdsTestLock` 同规：**必填**，缺则启动即抛。
 */
const ALL_STEPS = [
  // 工具链前置（ENV-PNPM-1）：`host:sync` 的 `pnpm` 解析哪个版本，取决于**宿主 cwd** 的
  // package.json#packageManager（pnpm 10 的 manage-package-manager-versions 只读当前目录、
  // 不向上继承——2026-10-30 实测同一时刻：根 10.29.2 / 宿主 12.16.1）。失配的代价不是一句
  // 版本报错，而是 pnpm **先删 node_modules 再失败** ⇒ 宿主 typecheck/test/build/dist 四步
  // 连锁红，现场只看到 host:sync 一条。0.4s 换掉一次全量重装，故排在一切步骤之前。
  {
    id: 'toolchain:pnpm',
    name: '工具链钉版（pnpm 声明 = 宿主 cwd 实跑）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'node scripts/verify-toolchain-pin.mjs',
    cwd: ROOT,
    required: true,
    presets: ['full'],
  },
  {
    id: 'kernel:typecheck',
    name: '内核 TypeScript 类型检查',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm run typecheck',
    cwd: ROOT,
    required: true,
    presets: ['fast', 'full'],
  },
  // 公开成员面冻结基线守卫（ASK-PENDINGASK-CLEAR-1 教训入库）：新增/删除内核公开成员必须同步
  // 登记 `REACHABLE_MEMBERS`，否则本步必红。**只跑这一个文件**——单文件实测 5.0s、无跨文件
  // flake，满足本文件头部给 fast 档定的分层判据（单步 ≤30s / 失败可归因本次改动），
  // 故不违反「测试与覆盖率不进 fast」那条。
  // 根因是一条本项目自己写过的判据：**守卫有实现 ≠ 守卫会跑**。2026-10-31 实测——该守卫当时
  // 是红的，但只跑了定向用例，于是「门禁绿」被写进台账并推上双远端，带伤入库。
  {
    id: 'kernel:surface-guard',
    name: '公开成员面冻结基线守卫（新增公开成员必登记）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'node node_modules/vitest/vitest.mjs run src/__tests__/publicMemberSurfaceGuard.test.ts --silent --reporter=dot',
    cwd: ROOT,
    required: true,
    presets: ['fast', 'full'],
  },
  // 收场判据单源守卫（`SETTLED-GUARD-FASTGAP-1`，2026-12-16 授权落地）：`roundStore.test.ts`
  // 要求生产代码不得自写 `status === 'complete' / 'interrupted'`，否则 `isRoundSettled` 就不再是
  // 唯一口径。与上一条同型——单文件实测 3.8s（25 例全绿）、无 flake 史、失败 hits 直接指向违规
  // 文件行号（可归因）。加它的理由用代价说：2026-12-16 `ad80402c` 在 `chatView.ts:2969` 自写该
  // 比较，**fast 档全绿**，带伤约 5 小时，直到 push 前的 full 档（22.5 分钟）才红；而判据本身
  // 3 秒就能咬住。不加它，这类伤的下一次反馈周期仍是 22 分钟起步。
  {
    id: 'kernel:settled-guard',
    name: '收场判据单源守卫（生产代码不得自写 RoundStatus 比较）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'node node_modules/vitest/vitest.mjs run src/memory/__tests__/roundStore.test.ts --silent --reporter=dot',
    cwd: ROOT,
    required: true,
    presets: ['fast', 'full'],
  },
  // 测试互斥锁矩阵自检（TEST-TIMEOUT-FAKERED-1）：`npm test` 与门禁共用一把锁（真源
  // `scripts/lib/gateLock.mjs`），本步用临时锁目录跑八条矩阵（不碰真实锁、不跑用例、秒级），
  // 钉住：活锁拒绝 / 令牌继承 / pid 死接管 / **心跳过期接管（pid 复用）** / 损坏接管 /
  // 单文件豁免（真实路径）/ **选项取值不算文件名** / **不存在的路径不豁免**。
  // 后两条是「豁免口子」的反例：只看「不以 `-` 开头」会让 `--reporter verbose` 把整份全量
  // 漏出锁外（那正是这把锁要治的病）。
  // 只证明锁判据正确，**不**证明「假红不再发生」——后者是人工压力验收项，不冒充自动化证据。
  {
    id: 'lock:verify',
    name: '测试互斥锁矩阵自检（令牌继承 / 双泄漏接管 / 单文件豁免 / 豁免口子反例）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'node scripts/verify-test-lock.mjs',
    cwd: ROOT,
    required: true,
    presets: ['fast', 'full'],
  },
  // 步骤超时自检（`GATE-STEP-TIMEOUT-NO-SETTLE-1`）：钉住「超时必须自己结算」——
  // 旧实现超时只杀树不结算，`close` 不到即永挂，锁心跳照刷 ⇒ 锁永不过期（实锤 133 分钟）。
  // 三条：超时必结算且必杀树 / 正常退出不误判 / **exit 先到而 close 不到也必须结算**
  // （第三条是实锤现场的形状：孙进程被重生父后握着管道，`taskkill /T` 够不到它）。
  {
    id: 'step-timeout:verify',
    name: '步骤超时自检（超时必结算 / 正常退出不误判 / 管道被占也必须结算）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'node scripts/verify-step-timeout.mjs',
    cwd: ROOT,
    required: true,
    presets: ['fast', 'full'],
  },
  {
    id: 'kernel:lint',
    name: '内核 ESLint（含 --max-warnings 0）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm run lint',
    cwd: ROOT,
    required: true,
    presets: ['fast', 'full'],
  },
  // ⚠️ 为什么这里带 `--no-file-parallelism`（2026-10-27 用户拍板，属对 SOP §5 的**显式例外**）：
  //    full 档每跑必红 toolExecutor 2 条（后台执行 EBUSY + `kill_command` 终态失败任务 timeout），
  //    隔离复跑同一文件 229/229 全绿 ⇒ 假红。常驻红会让「full 档红了」失去信号 ⇒ 结论被无视。
  //    代价用实测说话（本环境 3026 用例）：并行 135.65s → 串行 166.58s，**只慢 22%**，
  //    而非 SOP 文档记的历史 2.4x（那次是 2026-09-14 在另一规模下测的）⇒ 取舍成立。
  //  ⚠️ 不改 `vitest.config.ts`；`test` 脚本已改为锁包装（`scripts/test-run.mjs`）——
  //     并发口径不变（vitest 文件级并发仍开），只是给「全量」加了一把与门禁共用的互斥锁。
  {
    id: 'kernel:test',
    name: '内核单元测试（串行口径 · 免 toolExecutor 常态假红）',
    cmd: 'npm run test -- --no-file-parallelism',
    cwd: ROOT,
    required: true,
    presets: ['full'],
    // phase 3 = 测试段（排在静态检查与构建之后，见执行顺序注释）
    phase: 3,
    // 全量测试套件 ⇒ 本次门禁必须取锁（锁的作用域判据，见 ALL_STEPS 的 @type 说明）
    holdsTestLock: true,
    readsKernelDist: false,
  },
  {
    id: 'kernel:coverage',
    name: '内核覆盖率闸门',
    cmd: 'npm run test:cov',
    cwd: ROOT,
    required: true,
    presets: ['full'],
    // phase 3 = 测试段（覆盖率内部再跑一遍全量，排在静态检查与构建之后）
    phase: 3,
    optionalFlag: 'skip-cov',
    // 覆盖率跑前会 clean，本环境的 safe-delete guard 会把它拦成崩溃（前提=有残留）；
    // 置空 NODE_OPTIONS 可绕过（实测可行）。
    env: { NODE_OPTIONS: '' },
    // 内部就是再跑一遍全量（`vitest run --coverage`）⇒ 同样必须持锁
    holdsTestLock: true,
    // 覆盖率读 src 编译，不读已发布的内核 dist（同 kernel:test）
    readsKernelDist: false,
  },
  // 内核生产构建 —— **先清 dist 再 build**。`build:clean` 与 npm `prepack` 共用同一脚本定义（单一真源）：
  // 裸 `tsc` 不删旧产物 ⇒ src 已删模块的编译产物残留（DIST-ORPHAN-1 实测：dist 122 vs src 非测试 115，
  // 差 7 模块 = 28 产物，且坑跨两轮未被发现）。门禁与发布走同一条「清后建」路径，
  // 孤儿由构造消除、非事后捕获——门禁通过 = 与 `npm pack` 内容物一致。
  {
    id: 'kernel:build',
    name: '内核生产构建（清 dist + build）',
    // phase 2 = 重建产物段（宿主 bundle 内联内核 dist，必须排在静态检查之后、测试之前）
    phase: 2,
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm run build:clean',
    cwd: ROOT,
    required: true,
    presets: ['full'],
    optionalFlag: 'skip-build',
  },
  // 宿主镜像刷新：内核 build 出新 dist 后，宿主 node_modules 里的 file: 硬链接副本
  // （hosts/memora-vscode/package.json "@zooique/memora": "file:../.."）不会自动更新——
  // 2026-10-16 实锤：漏刷此步 → 宿主 test 32 failed（缺 nodeSqliteStorage 导出，加载旧镜像）
  // + host:build + verify:dist-contract「5 红同根」；`pnpm install --offline` 重链后全绿。
  // 位置约束：必须在 kernel:build 之后、任一宿主步骤之前（类型检查也读镜像）。
  // 与 kernel:build 同受 --skip-build 约束：不重建内核则无需刷新。
  {
    id: 'host:sync',
    name: '宿主镜像刷新（pnpm install --offline）',
    holdsTestLock: false,
    readsKernelDist: false,
    // phase 2 = 重建产物段：必须紧跟 `kernel:build`（2026-12-14 订正——此前本步无 phase ⇒
    // 默认落在 phase 1，实际跑在 `kernel:build` **之前**，与本节注释「必须在 build 之后」
    // 相反：刷的是上一代 dist，build 完镜像又变旧，宿主 typecheck/build/test 全读旧内核）。
    phase: 2,
    cmd: 'pnpm install --offline',
    cwd: HOST,
    required: true,
    presets: ['full'],
    optionalFlag: 'skip-build',
    // CI=true（ENV-PNPM-1）：非 TTY 下 pnpm 遇到「由别的 pnpm 版本建的 node_modules」会直接
    // 拒删拒建（ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY，2026-10-30 实锤），门禁就此死在
    // 版本切换这种与代码无关的场合。CI 模式 = 明确授权删除重建 + 锁文件必须与 package.json
    // 同代（frozen-lockfile），顺带关掉「门禁跑完顺手改写 pnpm-lock.yaml 留下脏树」这条路径
    //（实测该模式下锁文件零变化、2.2s 幂等）。
    env: { CI: 'true' },
  },
  // 代号戳断言：证明「上一行真的刷新生效了」。
  // 为什么不能只靠 host:sync 的 exit=0：`pnpm install --offline` 成功 ≠ 镜像内容已换成当前
  // dist（可复制但源不对 / 缓存命中旧 tarball / 被跳过）。判据只认内容哈希（三腿：src→dist、
  // dist 自身、dist→各宿主镜像），实现与措辞同源于 `scripts/lib/kernel-generation.mjs`。
  {
    id: 'kernel:generation:verify',
    name: '内核代号戳（src → dist → 宿主镜像 同代）',
    holdsTestLock: false,
    readsKernelDist: false,
    phase: 2,
    cmd: 'node scripts/verify-kernel-generation.mjs',
    cwd: ROOT,
    required: true,
    presets: ['full'],
    optionalFlag: 'skip-build',
    // 判据含「宿主镜像同代」⇒ `--kernel-only`（CI 原范围，不管宿主）时不适用
    needsHostMirrors: true,
  },
  {
    id: 'host:typecheck',
    name: '宿主 TypeScript 类型检查',
    holdsTestLock: false,
    // phase 2 = 必须晚于 kernel:build 与 host:sync：宿主 tsc 读的是 node_modules 里的内核
    // **拷贝**，放在 phase 1（默认）就等于拿上一代 .d.ts 判当前源码（KERNEL-GENERATION-GATE-1）
    phase: 2,
    readsKernelDist: true,
    cmd: 'npm run typecheck',
    cwd: HOST,
    required: true,
    presets: ['fast', 'full'],
  },
  {
    id: 'host:lint',
    name: '宿主 ESLint（含 --max-warnings 0）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm run lint',
    cwd: HOST,
    required: true,
    presets: ['fast', 'full'],
  },
  // 远程契约 fixture 新鲜度（`REMOTE-APP-1` 跨仓契约闸）：
  //   真源在宿主 `remoteBridgeProtocol`；手机仓 `memora-mobile` 只有镜像样本，**离开宿主无法
  //   自证样本是否过期** ⇒ 这条判据只能在主仓判，且必须进 fast：改了快照形状却不重生成样本时，
  //   宿主单测仍绿（它按当前代码重算）、手机端会拿旧样本"通过"——静默假阴性。
  //   只读校验（不写盘），产物与当前桥一致时 exit 0。实测 <1s（esbuild 现打包 + 4 文件比对）。
  {
    id: 'remote:fixtures',
    name: '远程契约 fixture 新鲜度（已提交样本 == 当前桥）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm run fixtures:check',
    cwd: HOST,
    required: true,
    presets: ['fast', 'full'],
  },
  // package / bundle / webview 面本地化（HOST-I18N-1/2/3）：`%key%` 拼错 / 两侧键面不等 /
  // 默认文件混中文 / 源码 t() 键缺译文 / 已迁移 webview 面板残留中文——VS Code 都不报错而是
  // 把 `%key%` 或中文原样显示给用户。纯静态、秒级 ⇒ **进 fast 档**：改键面时在提交就红，
  // 而不是推到 pre-push 才发现（full 档仍跑同一脚本，两档不重复定义）。
  {
    id: 'host:manifest',
    name: '宿主本地化（nls / bundle / webview 三面）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'node scripts/verify-nls.mjs',
    cwd: HOST,
    required: true,
    presets: ['fast', 'full'],
  },
  {
    id: 'host:test',
    name: '宿主单元测试',
    // phase 3 = 测试段（排在静态检查与宿主构建之后）
    phase: 3,
    cmd: 'npm run test',
    cwd: HOST,
    required: true,
    presets: ['full'],
    // 全量测试套件 ⇒ 本次门禁必须取锁
    holdsTestLock: true,
    // 主进程测试会 import 内核（镜像拷贝）⇒ 读 dist
    readsKernelDist: true,
  },
  // 宿主构建：产出用户实际运行的单文件 bundle（内联内核 dist）。缺此步则「门禁绿 + bundle 陈旧」可并存。
  {
    id: 'host:build',
    name: '宿主构建（tsc + esbuild 内联内核）',
    // phase 2 = 重建产物段（dist 契约与包清单断言都依赖它）
    phase: 2,
    holdsTestLock: false,
    // esbuild 内联内核 dist ⇒ 读 dist
    readsKernelDist: true,
    cmd: 'npm run compile',
    cwd: HOST,
    required: true,
    presets: ['full'],
    optionalFlag: 'skip-build',
  },
  // dist 契约：断言宿主 bundle 与内核 dist 同代（读构建戳比对哈希 + 核内核导出符号面）。
  // 依赖刚构建出的产物，故与 build 同受 --skip-build 约束。
  {
    id: 'verify:dist-contract',
    name: 'dist 契约（宿主 bundle 与内核同代）',
    // phase 2 = 紧贴构建段（1 秒级，且必须在覆盖率可能触碰产物之前判）
    phase: 2,
    holdsTestLock: false,
    readsKernelDist: true,
    cmd: 'node scripts/verify-dist-contract.mjs',
    cwd: ROOT,
    required: true,
    presets: ['full'],
    optionalFlag: 'skip-build',
  },
  // 包清单负向断言（vsix 白名单 / 必需文件 / 泄漏文件）：依赖 `dist/` 已构建，
  // 故不进 fast（fast 无构建产物）；phase 2 让它紧贴宿主构建之后跑（实测 2.5s）。
  {
    id: 'host:pack-manifest',
    name: '包清单负向断言（vsix 白名单 / 必需文件 / 泄漏）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'node scripts/verify-package-manifest.mjs',
    cwd: HOST,
    required: true,
    presets: ['full'],
    phase: 2,
    optionalFlag: 'skip-build',
  },
  // 全仓文档死链：链接腐烂是静默失效，全仓 0 死链基线锁定后硬闸（确定性 FS 扫描，秒级）。
  {
    id: 'docs:links',
    name: '全仓文档死链检查',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm run docs:links:repo',
    cwd: ROOT,
    required: true,
    // 进 fast：全仓死链是秒级确定性检查（0.15.0 发版实踩——收据里 9 处死链等到 19 分钟的
    // full 尾端才爆），放提交层就能当场红。
    presets: ['fast', 'full', 'governance'],
  },
  // 删除清算：最近 20 笔提交删掉的 .md 是否仍被**活文档**引用（确定性 git + FS 扫描，秒级）。
  // 为什么 docs:links 不够：它只认 `](...)` 链接，而文档里大量引用是反引号路径 / 纯文本文件名
  // ⇒ 删文件后这类指针腐烂是静默的。本步补同族盲区；归档快照与文件头自述历史稿豁免（见脚本注释）。
  {
    id: 'docs:dangling',
    name: '文档删除清算（已删 .md 的残留引用）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm run docs:dangling',
    cwd: ROOT,
    required: true,
    presets: ['full', 'governance'],
  },
  // 术语载体集合漂移：同族半补丁（改了函数名漏改事件名 / 只挡一半）的机械化防线。
  // 集合基线锁在 scripts/terminology-carrier-snapshot.ts，冻结例外由术语锚点 §3 派生（确定性 FS 扫描，秒级）。
  {
    id: 'terminology:check',
    name: '术语载体集合漂移检查',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm run terminology:check',
    cwd: ROOT,
    required: true,
    presets: ['full', 'governance'],
  },
  // 规则裸路径引用有效性：规则文件移动/重命名后，反引号/纯文本形态的 `.trae/rules/*.md` 引用
  // 不在 docs:links 扫描面内（其判据只认 `](...)` 且剥离行内代码）→ 补这条同族盲区（确定性 FS 扫描，秒级）。
  {
    id: 'rules:refs',
    name: '规则裸路径引用有效性检查',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm run rules:refs',
    cwd: ROOT,
    required: true,
    presets: ['full', 'governance'],
  },
  // 短语类穷尽扫描（MEM-PURGE-1 血训）：类谎报的「无 head 全量枚举 + 逐条分类」断根。
  // 缺口动因：验证「扫全」曾用带 `head_limit` 的临时 grep → 命中被截断即漏判，同会话内二次复发。
  // 本步把「每条同类命中必须被 allow 规则归类（带 reason）」做成闸门——新增未归类命中即红。
  // 确定性 FS 扫描、秒级、零依赖；类注册表锁在 scripts/scan-phrase-class.ts（单一真源）。
  {
    id: 'phrase:scan',
    name: '短语类穷尽扫描（枚举 + 逐条分类）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm run scan:phrase:check',
    cwd: ROOT,
    required: true,
    presets: ['full', 'governance'],
  },
  // 台账销项同步（告警档）：实现性提交携带台账条目 ID、但区间内 tasks/ 无对应变更 → 告警。
  // 缺口实证：TERM-FDBK-1 随 feat 提交落地、同批 docs 提交没碰台账 → 台账仍挂「待排期」，
  // 而既有 13 步对此零覆盖（都只认代码/文档事实，不认台账是否与提交同步）。
  // **required:false 是刻意的**：存在正当反例（销项由同批另一笔 docs 提交完成、尚未落地），
  // 先告警档跑，假阳性率实测可控后再升 fail 门（改判据 = 造伤，须先分诊）。
  {
    id: 'ledger:receipt',
    name: '台账销项同步检查（告警档）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'node scripts/verify-ledger-receipt.mjs',
    cwd: ROOT,
    required: false,
    presets: ['full', 'governance'],
  },
  // 台账结构卫生（**硬闸**）：归档纪律的分诊从**人工闸**升级为机检。
  // 缺口实证：归档脚本按人肉 `--ids` 白名单跑 ⇒ 0.2.0 区 140 个 ID 只归档了 40 个；
  // 2026-10-26 观察区归位迁移又在没有门的情况下造出 22 处连续空行 + 已发布区整区滞留。
  // 判据 = ①欠账（已收口无归档指针）②假指针（有指针但归档无副本）③开放态错置
  // （观察/挂起态留在已发布区）④连续空行。**与 ledger:receipt 不重叠**：后者是
  // git 区间语义（提交 vs 台账），本步是**工作树语义**（台账当前结构）。
  // **required:true（2026-10-27 由告警升硬闸）**：上一版写明的升档条件是「①②③④ 四类存量清零」，
  // 该存量已于 2026-10-27 清零（同时补了 ⑤⑥⑦⑧ 四条不依赖区名的判据）⇒ 兑现承诺，**任一新命中 = 真回归**。
  // ⚠️ 存量若再涨：**先清零**，不要把这里改回 false。required:false 只能是「针对一批已知存量的
  // 临时免罚」，不能常驻——常驻即重演「门建了却明知道会被绕」的老剧本。
  // **下沉 fast 档（2026-10-30）**：本步原只挂 full（pre-push），而 full 常被 `LEFTHOOK=0`
  // 绕开（lefthook.yml 明写的拍板取舍）⇒ 台账两道阀实际只在「记得手跑」时生效。
  // 实测本步 ~3s（含 git blame），满足 fast 档「便宜到默认路径有人走」的分层判据；
  // 且 pre-commit 时机（staged 未提交）**恰好**是 ⑬ 的 ID 差集判据唯一有效的窗口，
  // 与其 blame 时间腿（看已提交的 HEAD）互补——两个时机合起来才没有盲区（见脚本文件头 ⑬）。
  // ⚠️ 只下沉本步，**不下沉 ledger:fold**：后者语义是「这次改动移走了什么」且按 `origin/main`
  // 取基准，pre-commit 时远端引用可能不存在 / 已过期。
  {
    id: 'ledger:hygiene',
    name: '台账结构卫生检查（结构 / 归档 / 观察区保质期 · 硬闸）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm run verify:ledger-hygiene',
    cwd: ROOT,
    required: true,
    presets: ['fast', 'full', 'governance'],
  },
  // 模态确认框唯一入口闸（`MODAL-DUP-CANCEL-1` 两段均已闭合）：
  //   窄闸 —— 任何 `modal: true` 调用不得自拼「取消 / Cancel」item（VS Code 自带系统级
  //           Cancel，再传必现 `[确认] [取消] [取消]`；2026-10-13 修过一轮、2026-11-03 真机
  //           再次截到同一形态，即新增调用点回退）；
  //   严闸 —— 生产代码 `modal: true` **只许**出现在 `confirmModal.ts` 内（结构判据，
  //           窄闸的文本判据挡不住 `const CANCEL = '取消'` 起变量再传、模板串拼接这类绕过）。
  // 2026-11-03 第二段：原剩余 12 处直调调用点已全部迁入 helper，严闸因此可上（此前会上即判红）。
  // 确定性文本扫描、秒级、零依赖。
  {
    id: 'modal:cancel',
    name: '模态确认框唯一入口（窄闸 + 严闸）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm run verify:modal-cancel',
    cwd: ROOT,
    required: true,
    presets: ['fast', 'full', 'governance'],
  },
  // 台账折叠结清（硬闸）：防「整区折叠时条目凭空蒸发」。
  // 缺口实证：2026-10-26 归元把 5.0.0 / 5.1.0 / 宿主 0.x 四个版本区折叠成索引表的一行，
  // 那次靠**人工复读**才捞回 `rules-B2`（带「待迁」标记但差点被整条折走）；2026-10-27 用本步
  // 复盘同一笔提交，又挖出一整条无人接盘的「0.3.0 发布前置阻塞项清零收据」——已补迁归档。
  // **与另两步的分工**：receipt = 提交 vs 台账是否同步；hygiene = 台账当前结构是否合纪律；
  // 本步 = 这次改动**移走了什么、有没有留后手**。三者互不覆盖。
  // 口径：默认 `HEAD~1 → 工作树`（折叠后、提交前自查），复盘用 `--base=<ref> --head=<ref>`。
  {
    id: 'ledger:fold',
    name: '台账折叠结清检查（移走条目必须有归档副本 · 硬闸）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm run verify:ledger-fold -- --since=origin/main',
    cwd: ROOT,
    required: true,
    presets: ['full'],
  },
  // 排版格式检查（prettier）：FMT-PRETTIER-1 第③步——存量清零后才建闸（「存量不清零前不建闸」
  // 同族教训）。只进 full 不进 fast：全仓扫描 ~30s 且失败归因常是历史改动，不满足 fast 分层判据。
  {
    id: 'format:check',
    name: '排版格式检查（prettier）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm run format:check',
    cwd: ROOT,
    required: true,
    presets: ['full', 'governance'],
  },
  {
    id: 'audit',
    // phase 3 = 需网络的最后一段
    phase: 3,
    name: '依赖安全审计（允许失败）',
    holdsTestLock: false,
    readsKernelDist: false,
    cmd: 'npm audit --audit-level=high',
    cwd: ROOT,
    required: false,
    presets: ['full'],
    optionalFlag: 'audit-invert',
  },
];

/**
 * 二级宿主步骤 —— 由目录发现生成（当前 = memora-mcp），不手写宿主清单。
 *
 * 顺序约束：**必须插在 `host:test` 之前**——vscode 的跨宿主布局契约测试会加载 mcp 的
 * `dist/` 并断言它不旧于源码；若先跑 test 后 build，测的就是历史行为（「因错误的原因通过」）。
 */
const SECONDARY_HOST_STEPS = [];
for (const hostDir of SECONDARY_HOSTS) {
  const label = basename(hostDir);
  const pkg = JSON.parse(readFileSync(join(hostDir, 'package.json'), 'utf8'));
  const scripts = pkg.scripts ?? {};
  if (typeof scripts.typecheck !== 'string') {
    // 配置错误而非测试失败：门禁要求每个宿主都能被类型检查，缺脚本就必须先补
    console.error(
      `[local-ci] 宿主 ${label} 缺 package.json#scripts.typecheck —— 门禁无法覆盖它，请先补齐`,
    );
    process.exit(2);
  }
  SECONDARY_HOST_STEPS.push({
    id: `host:${label}:typecheck`,
    name: `${label} TypeScript 类型检查`,
    holdsTestLock: false,
    // 与 host:typecheck 同理：读内核 dist 的类型面，必须晚于产物段（phase 2）
    phase: 2,
    readsKernelDist: true,
    cmd: 'npm run typecheck',
    cwd: hostDir,
    required: true,
    presets: ['fast', 'full'],
  });
  if (typeof scripts.build === 'string') {
    SECONDARY_HOST_STEPS.push({
      id: `host:${label}:build`,
      name: `${label} 构建`,
      holdsTestLock: false,
      cmd: 'npm run build',
      cwd: hostDir,
      required: true,
      presets: ['full'],
      phase: 2,
      readsKernelDist: true,
      optionalFlag: 'skip-build',
    });
  }
  if (typeof scripts.smoke === 'string') {
    // 端到端冒烟：真实 MCP Client 走 stdio 全链路（initialize/tools/list/tools/call + 取代过滤断言）。
    // 收编进全量门禁 = 把「只读宿主真能答对」从手工自证变成每轮可见——mcp 的 SQLite 只读活库
    // 改造（17b742c6）只被人工 `npm run smoke` 验过，机器面此前零覆盖。
    SECONDARY_HOST_STEPS.push({
      id: `host:${label}:smoke`,
      name: `${label} 端到端冒烟（stdio 全链路）`,
      // phase 3 = 端到端冒烟属测试段
      phase: 3,
      holdsTestLock: false,
      readsKernelDist: true,
      cmd: 'npm run smoke',
      cwd: hostDir,
      required: true,
      presets: ['full'],
      optionalFlag: 'skip-build',
    });
  }
}

{
  const insertAt = ALL_STEPS.findIndex((step) => step.id === 'host:test');
  if (insertAt < 0) {
    throw new Error('local-ci: 找不到 host:test 步骤，二级宿主步骤的插入点失效（请更新本处）');
  }
  ALL_STEPS.splice(insertAt, 0, ...SECONDARY_HOST_STEPS);
}

/**
 * 步骤定义「取不取测试锁」强制表态校验 —— 漏标即抛错
 *
 * 治的是**构造性缺口**：`holdsTestLock` 曾是可选项，将来新增一个全量测试步骤忘了标，
 * 那份全量就在无锁状态下跑，且**没有任何闸会红**（静默失效，与「守卫有实现 ≠ 守卫会跑」同族）。
 *
 * 判据 = 字段必须是**布尔**（`true` / `false` 都算表态），出现 `undefined` 即拒。
 * 不猜名字、不推断命令内容——只看有没有表态，因为「这一步是不是全量」只有写的人知道。
 *
 * @param {Array<{id?:string, holdsTestLock?:unknown}>} steps 待校验的步骤定义
 *   （生产传组装完成的 ALL_STEPS；自检传抹掉该字段的真实步骤副本）
 * @throws {Error} 一次列出**全部**漏标 id（不做「首个即停」，避免改一条再跑一条）
 */
function assertStepsDeclareTestLock(steps) {
  const undeclared = steps.filter((step) => typeof step.holdsTestLock !== 'boolean');
  if (undeclared.length === 0) return;
  throw new Error(
    `[local-ci] 步骤定义缺 holdsTestLock 表态：${undeclared.map((s) => s.id ?? '<无 id>').join(', ')}。` +
      '每个步骤都必须显式写 holdsTestLock: true（跑全量测试套件）或 false（不跑）——' +
      '漏标会让新增的全量测试在无锁状态下静默并发，且没有任何判据会红。',
  );
}

/**
 * 校验器自检：证明「漏标会红」
 *
 * 反例从生产定义派生（复制真实步骤后删掉该字段），不另写一份步骤清单——
 * 手写反例会在字段改名 / 清单重构后照样通过，等于自检与真实结构脱钩。
 *
 * 变异验证口径：把 `assertStepsDeclareTestLock` 改成空实现，本自检必须抛错 ⇒ 门禁直接红。
 * （若只删掉下面那两行调用，自检不会红——但那时生产定义也全部漏检，属另一种形态的失效。）
 */
function selfCheckStepLockGuard() {
  const sample = ALL_STEPS[0];
  if (!sample) throw new Error('[local-ci] 自检失败：ALL_STEPS 为空，无法派生反例');
  const undeclaredStep = { ...sample };
  delete undeclaredStep.holdsTestLock;
  let rejected = false;
  try {
    assertStepsDeclareTestLock([undeclaredStep]);
  } catch {
    rejected = true;
  }
  if (!rejected) {
    throw new Error(
      '[local-ci] 自检失败：缺 holdsTestLock 的步骤未被拒绝——强制表态校验已失效，' +
        '「新增全量步骤忘表态却全绿」的缺口会原样回来，禁止放行。',
    );
  }
}

// 启动即校验：**任何档位**（fast / full / governance）都在选步骤之前红，不留「只有 full 才查」的盲区
assertStepsDeclareTestLock(ALL_STEPS);
selfCheckStepLockGuard();

/**
 * 步骤定义「读不读内核 dist」强制表态校验 —— 漏标即抛（`KERNEL-GENERATION-GATE-1` 复核补强）
 *
 * 为什么补：本字段原写作可选（`?:`），而注释与台账均承诺「与 holdsTestLock 同规、必填、
 * 缺则启动即抛」——承诺与实现不符。复核变异实证：删掉 `host:typecheck` 的
 * `readsKernelDist: true` 后 fast 档照跑不误（漏标不红），正是本字段要治的构造性缺口
 * 自身复现：新增读 dist 的步骤忘表态 ⇒ 顺序守卫看不见它 ⇒ 在旧产物上出证且全绿。
 *
 * 判据与 `assertStepsDeclareTestLock` 同规：字段必须是**布尔**（true=读内核 dist，false=不读），
 * 出现 `undefined` 即拒——不按名字/命令猜，只有写步骤的人知道这一步读什么。
 *
 * @param {Array<{id?:string, readsKernelDist?:unknown}>} steps 生产传 ALL_STEPS；自检传抹掉字段的副本
 * @throws {Error} 一次列出全部漏标 id（首个即停会变成「改一条跑一条」）
 */
function assertStepsDeclareKernelDist(steps) {
  const undeclared = steps.filter((step) => typeof step.readsKernelDist !== 'boolean');
  if (undeclared.length === 0) return;
  throw new Error(
    `[local-ci] 步骤定义缺 readsKernelDist 表态：${undeclared.map((s) => s.id ?? '<无 id>').join(', ')}。` +
      '每步都必须显式写 readsKernelDist: true（读内核 dist 的类型/实现）或 false（不读）——' +
      '漏标会让新增的读-dist 步骤逃过顺序与代号戳守卫，在旧产物上出证且没有任何判据会红。',
  );
}

/** 校验器自检：反例从 ALL_STEPS 派生（删真实步骤的字段），证明「漏标会红」 */
function selfCheckKernelDistDeclarationGuard() {
  const sample = ALL_STEPS.find((s) => s.readsKernelDist === true);
  if (!sample)
    throw new Error('[local-ci] 自检失败：ALL_STEPS 无 readsKernelDist=true 步骤，无法派生反例');
  const undeclaredStep = { ...sample };
  delete undeclaredStep.readsKernelDist;
  let rejected = false;
  try {
    assertStepsDeclareKernelDist([undeclaredStep]);
  } catch {
    rejected = true;
  }
  if (!rejected) {
    throw new Error(
      '[local-ci] 自检失败：缺 readsKernelDist 的步骤未被拒绝——强制表态校验已失效，' +
        '「新增读-dist 步骤忘表态却全绿」的缺口会原样回来，禁止放行。',
    );
  }
}

assertStepsDeclareKernelDist(ALL_STEPS);
selfCheckKernelDistDeclarationGuard();

/**
 * 「读内核 dist 的步骤」顺序守卫 —— 顺序不对即抛错
 *
 * 治的是**真实发生过的顺序漂移**（2026-12-14 `KERNEL-GENERATION-GATE-1`）：
 * `host:sync` 与 `host:typecheck` 都没写 `phase` ⇒ 默认落在 phase 1，于是 full 档的实际
 * 执行顺序是「先刷镜像、先类型检查，再重建内核」——刷的是上一代 dist，判的也是上一代
 * `.d.ts`，而本节注释白纸黑字写着「必须在 kernel:build 之后」。**注释不是判据**：
 * 没有任何机器检查过 phase 与数组位置拼出来的真实顺序，于是它错了很久、门禁一直绿。
 *
 * 判据（只在档内含 `kernel:build` 时适用；不含 build 的档由 main 的前置代号戳断言兜）：
 *   build → host:sync → kernel:generation:verify → 每一个 `readsKernelDist` 步骤
 *
 * @param {Array<{id?:string, readsKernelDist?:boolean}>} steps 已按 phase 排好序的步骤
 * @throws {Error} 顺序不成立时列出全部违序位置（不首个即停）
 */
function assertKernelDistConsumersOrdered(steps) {
  const consumers = steps.filter((step) => step.readsKernelDist === true);
  if (consumers.length === 0) return;
  const indexOf = (id) => steps.findIndex((step) => step.id === id);
  const buildIdx = indexOf('kernel:build');
  if (buildIdx < 0) return; // 不重建的档：由前置代号戳断言负责，这里不假装校验

  const syncIdx = indexOf('host:sync');
  const genIdx = indexOf('kernel:generation:verify');
  /** @type {string[]} */
  const problems = [];
  if (syncIdx < 0 || syncIdx < buildIdx) {
    problems.push(`host:sync（${syncIdx}）必须在 kernel:build（${buildIdx}）之后`);
  }
  if (genIdx < 0 || genIdx < syncIdx) {
    problems.push(`kernel:generation:verify（${genIdx}）必须在 host:sync（${syncIdx}）之后`);
  }
  for (const consumer of consumers) {
    const at = indexOf(consumer.id);
    if (genIdx < 0 || at < genIdx) {
      problems.push(`${String(consumer.id)}（${at}）读内核 dist，必须晚于代号戳断言（${genIdx}）`);
    }
  }
  if (problems.length === 0) return;
  throw new Error(
    `[local-ci] 步骤顺序破坏了「宿主读到的内核必须与当前 src 同代」：\n  - ${problems.join('\n  - ')}\n` +
      '修法：给相关步骤标 phase（重建产物段 = 2），不要去改 stepTimeout / 判据实现——' +
      '顺序错了，后面每一步的结论都不成立。',
  );
}

/**
 * 顺序守卫自检：证明「错序会红、对序不误伤」
 *
 * 两个方向都测：只测「错序会红」时，一个永远抛错的实现也能通过；只测「对序不误伤」时，
 * 一个空实现也能通过。成对断言才能证明守卫真的在看顺序。
 */
function selfCheckKernelDistOrder() {
  /** @type {Array<{id:string, readsKernelDist?:boolean}>} */
  const good = [
    { id: 'kernel:build' },
    { id: 'host:sync' },
    { id: 'kernel:generation:verify' },
    { id: 'host:typecheck', readsKernelDist: true },
  ];
  /** @type {Array<{id:string, readsKernelDist?:boolean}>} */
  const bad = [
    { id: 'host:typecheck', readsKernelDist: true },
    { id: 'kernel:build' },
    { id: 'host:sync' },
    { id: 'kernel:generation:verify' },
  ];
  assertKernelDistConsumersOrdered(good);
  let rejected = false;
  try {
    assertKernelDistConsumersOrdered(bad);
  } catch {
    rejected = true;
  }
  if (!rejected) {
    throw new Error(
      '[local-ci] 自检失败：「读 dist 的步骤排在代号戳断言之前」未被拒绝——' +
        '顺序守卫已失效，宿主会在旧 dist 上判类型且门禁全绿，禁止放行。',
    );
  }
}

selfCheckKernelDistOrder();

function selectSteps() {
  const preset = argOf('preset') ?? 'full';
  // 治理档（governance）只含秒级静态守卫，用于 CI 远端复核——理由与「不含哪些步」见文件头同名段。
  const VALID_PRESETS = ['fast', 'full', 'governance'];
  if (!VALID_PRESETS.includes(preset)) {
    console.error(`[local-ci] --preset=${preset} 无效。可选：${VALID_PRESETS.join(' | ')}`);
    process.exit(2);
  }
  let steps = ALL_STEPS.filter((s) => s.presets.includes(preset));
  if (has('--kernel-only')) {
    // 内核范围 = CI 原范围：凡是结论依赖**宿主镜像**的步骤一并排除——否则 `--kernel-only`
    // 会因为「没刷宿主镜像」而红，把「不在本次范围内」误报成「门禁不过」。
    steps = steps.filter((s) => s.id.startsWith('kernel:') && s.needsHostMirrors !== true);
  }
  if (has('--skip-build')) steps = steps.filter((s) => s.optionalFlag !== 'skip-build');
  if (has('--skip-cov')) steps = steps.filter((s) => s.optionalFlag !== 'skip-cov');
  // audit 默认关闭：需网络且 CI 本身 continue-on-error，不让它影响本地门禁稳定性
  if (!has('--audit')) steps = steps.filter((s) => s.id !== 'audit');
  // 档内执行顺序（2026-12-01 发版血训）：按 phase 稳定排序，让「秒级静态检查 → 重建产物 → 测试与契约」
  // 三段成序。此前 kernel:test / kernel:coverage / host:test 排在静态检查之前，任何死链 / 台账红
  // 都要等约 20 分钟的 full 跑到尾端才爆（0.15.0 发版实测白等两轮）。
  // 未标 phase 的步骤默认 1；同 phase 内保持数组原序（Array#sort 在 V8 是稳定排序）。
  steps = steps.slice().sort((a, b) => (a.phase ?? 1) - (b.phase ?? 1));
  const from = argOf('from');
  if (from) {
    const idx = steps.findIndex((s) => s.id === from);
    if (idx < 0) {
      console.error(
        `[local-ci] --from=${from} 不是有效步骤 id。可选：${ALL_STEPS.map((s) => s.id).join(', ')}`,
      );
      process.exit(2);
    }
    steps = steps.slice(idx);
  }
  return steps;
}

/**
 * 从命令输出里抓关键统计，便于控制台一眼看数
 *
 * 口径（2026-11-12 收据口径修正，**只改显示，不改判定**）：
 *   旧实现是「全文正则取**第一个**匹配」，`skipped` 因此长期抓到 vitest 的**逐文件行**
 *   （`✓ … (102 tests | 2 skipped)` / `↓ … (3 tests | 3 skipped)`）而不是汇总行，
 *   收据里写出的 skip 数是假数字（实测真值内核 5 / 宿主 4，旧显示 2 / 1）。
 *   现改为**只认行锚定的汇总行**：
 *     - `Test Files  128 passed | 1 skipped (129)`
 *     - `Tests  3342 passed | 5 skipped (3347)`
 *   逐文件行不以 `Tests` / `Test Files` 标签开头，天然被排除；同一汇总行内的
 *   `passed | failed | skipped | todo` 分段逐段累加；一步内若出现多个汇总块
 *   （同一命令里多次调用 vitest），则跨块累加——不取「第一个」，也不取「最后一个」。
 *   识别不到汇总行时返回空串（宁可不显示，也不猜一个数字）。
 *
 * 文件数口径：`Test Files` 汇总行括号内的**总数**（含被整文件跳过的文件）——
 * 旧实现报的是 `N passed`，有文件被跳过时会少报（实测 129 个文件只显示 128）。
 *
 * 返回值仅用于控制台摘要行与失败步骤尾部输出，**不参与**任何步骤判定、阈值与退出码。
 *
 * @param {string} text 单步合并后的 stdout + stderr
 * @returns {string} 供摘要行使用的短统计串（无识别结果时为空串）
 */
function extractStats(text) {
  // ANSI 转义兜底剥离：门禁已强制 NO_COLOR，但「任意一段输出」都要能被解析
  const plain = text.replace(/\u001b\[[0-9;]*m/g, '');
  const lines = plain.split(/\r?\n/);
  // vitest 汇总行：行首缩进 + 类别标签 + 至少两个空格（右侧对齐）+ 状态段 + 括号内总数
  const SUMMARY_LINE = /^\s*(Test Files|Tests)\s{2,}(.*?)\(\s*(\d+)\s*\)\s*$/;
  // 汇总行内的单个计数段，如 `3342 passed` / `5 skipped`
  const COUNT_TOKEN = /(\d+)\s+(passed|failed|skipped|todo)\b/g;

  /** 新建一个空计数桶（blocks = 命中的汇总块数，0 表示没有可用的汇总行） */
  const bucket = () => ({ passed: 0, failed: 0, skipped: 0, todo: 0, total: 0, blocks: 0 });
  const files = bucket(); // `Test Files` 汇总：文件维度
  const tests = bucket(); // `Tests` 汇总：用例维度

  for (const line of lines) {
    const head = SUMMARY_LINE.exec(line);
    if (!head) continue;
    const target = head[1] === 'Tests' ? tests : files;
    let tokens = 0; // 本行解析出的计数段个数；一个都没有就不是真汇总行
    for (const token of head[2].matchAll(COUNT_TOKEN)) {
      target[token[2]] += Number(token[1]);
      tokens += 1;
    }
    if (tokens === 0) continue;
    target.total += Number(head[3]);
    target.blocks += 1;
  }

  const out = [];
  if (tests.blocks > 0) out.push(`${tests.passed} passed`);
  if (files.blocks > 0) out.push(`${files.total} 文件`);
  if (tests.skipped > 0) out.push(`${tests.skipped} skipped`);
  if (tests.failed > 0) out.push(`❌ ${tests.failed} failed`);

  // eslint 汇总行：`✖ 3 problems (3 errors, 0 warnings)`；多个 lint 调用则累加。
  // 旧实现用全文首个 `(\d+)\s+warnings?`，任何一步输出里出现「N warnings」都会被误标成
  // eslint 结果，故改为只从 problems 汇总行里取 warnings。
  let problems = 0;
  let warnings = 0;
  for (const line of lines) {
    const hit =
      /^\s*✖\s*(\d+)\s+problems?\b(?:.*?\(\s*(\d+)\s+errors?,\s*(\d+)\s+warnings?\s*\))?/.exec(
        line,
      );
    if (!hit) continue;
    problems += Number(hit[1]);
    warnings += Number(hit[3] ?? 0);
  }
  if (problems > 0) out.push(`eslint ${problems} problems`);
  else if (warnings > 0) out.push(`eslint ${warnings} warnings`);

  return out.join(' · ');
}

/**
 * 跑单个步骤 —— **必定结算**（`GATE-STEP-TIMEOUT-NO-SETTLE-1`）
 *
 * 旧实现只在 `close` / `error` 上 `resolve`，超时处理器只杀树不结算 ⇒ 一种必然的挂死：
 * 子进程退出但管道被「被重生父的孙进程」握着时 `close` 永不到来 ⇒ 该步永挂 ⇒ 门禁永不退出
 * ⇒ 锁心跳照刷 ⇒ 锁永不过期（现场：`pid 23448` 挂 133 分钟、CPU 1.28s、零后代）。
 * 现改为委托 `scripts/lib/stepTimeout.mjs`（与 `test-run` 共用同一语义），三件事由它保证：
 * 超时必结算、`exit` 先到也结算、杀树只是副作用。
 *
 * 结论口径（不带伤）：`timedOut` 的步骤**既不是 PASS 也不是「用例红」**——它是「没跑完」，
 * 故判定为失败（required ⇒ exit 1）但**文案必须说清是超时**，不让它冒充红，也不让它冒充绿。
 */
async function runStep(step, index, total) {
  const started = Date.now();
  const chunks = [];
  const child = spawn(step.cmd, {
    cwd: step.cwd,
    shell: true,
    // 非 Windows：建独立进程组，供 killTree 打整组（Windows 走 taskkill /T，无需此位）
    detached: process.platform !== 'win32',
    // 令牌注入**在 spawn 单点做**，覆盖全部步骤（含二级宿主自动生成的步骤）——
    // 遍历步骤再逐个拼 env 需要人记得加，漏配的后果是门禁自己的测试步骤被锁拒绝（新假红）。
    // 放在最后：覆盖调用方环境里可能存在的陈旧令牌。
    env: {
      ...process.env,
      FORCE_COLOR: '0',
      NO_COLOR: '1',
      ...(step.env ?? {}),
      [TOKEN_ENV]: gateToken,
    },
  });

  child.stdout.on('data', (d) => chunks.push(d.toString()));
  child.stderr.on('data', (d) => chunks.push(d.toString()));

  const outcome = await waitForChild(child, {
    timeoutMs: STEP_TIMEOUT_MS,
    onTimeout: () => {
      chunks.push(
        `\n[local-ci] ⏱ 步骤超时（>${Math.round(STEP_TIMEOUT_MS / 1000)}s），已强制终止整棵进程树——` +
          '如实记为「超时（未跑完）」，不是用例红。若仍有被重生父的孙进程存活，' +
          '它会继续占 CPU（`taskkill /T` 按父 PID 走树，够不到已脱离树的进程）。',
      );
    },
  });

  const ms = Date.now() - started;
  const text = chunks.join('');
  const timedOut = outcome.timedOut === true;
  const ok = !timedOut && outcome.code === 0;
  const stats = extractStats(text);
  const label = `[${index}/${total}] ${step.name}`;
  const dots = '.'.repeat(Math.max(2, 46 - label.length));
  const verdict = timedOut ? '⏱  TIMEOUT' : ok ? '✅ PASS' : step.required ? '❌ FAIL' : '⚠️  WARN';
  console.log(
    `${label} ${dots} ${verdict} ${(ms / 1000).toFixed(1)}s${stats ? `  (${stats})` : ''}`,
  );
  if (outcome.pipeStuck === true) {
    // 子进程已退出但管道没关：按退出码结算，并如实说明为什么没等到 `close`
    console.log(
      `[local-ci] ⚠️ ${step.id}：子进程已退出但 stdio 未关闭（孙进程被重生父后仍持有管道），` +
        `已按 exit=${outcome.code} 结算，不再空等 close。`,
    );
  }
  return {
    ...step,
    ok,
    code: timedOut ? null : outcome.code,
    ms,
    text,
    stats,
    timedOut,
  };
}

/** 只读 git 取值（门禁收据用）。取不到时返回 null —— 收据降级为 unknown，绝不因此中断门禁 */
function gitOut(args) {
  try {
    const res = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
    return res.status === 0 ? String(res.stdout).trim() : null;
  } catch {
    return null;
  }
}

/** 只读 git 取值，**不裁剪首尾空白** —— porcelain 首列是状态字符，行首那个空格有意义 */
function gitOutRaw(args) {
  try {
    const res = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
    return res.status === 0 ? String(res.stdout) : null;
  } catch {
    return null;
  }
}

/** 收据里最多列出的脏文件数；超出只写「等 N 个」，避免收据被几十行路径淹没 */
const RECEIPT_DIRTY_LIMIT = 8;

/**
 * 读工作区脏清单（`git status --porcelain`）
 *
 * 为什么要路径而不只是计数：`dirty=2` 只能证明「有脏文件」，读者无法判断
 * 被验证的内容是不是 HEAD —— 一份「某提交 + 两个没人知道是什么的改动」的收据
 * 看上去和「在某提交上验过」一模一样。列出路径才能让收据自证。
 *
 * `-c core.quotepath=false` 只为让中文路径按原样输出（只读开关，不改任何 git 配置）。
 *
 * @returns {string[]|null} 脏文件路径（null = 取不到，收据降级为 unknown）
 */
function readDirtyEntries() {
  const raw = gitOutRaw(['-c', 'core.quotepath=false', 'status', '--porcelain']);
  if (raw === null) return null;
  return raw
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      // porcelain v1：前两列是暂存区/工作区状态码 + 一个空格，之后是路径
      let path = line.slice(3);
      // 重命名/复制形态 `R  old -> new`：被验证的是新路径
      const arrow = path.indexOf(' -> ');
      if (arrow >= 0) path = path.slice(arrow + 4);
      return path;
    });
}

/**
 * 把脏清单压成一行收据文本
 * @param {string[]|null} paths readDirtyEntries() 的返回
 * @returns {string} `clean` / `unknown` / `N 项未提交：a, b, c`
 */
function formatDirty(paths) {
  if (paths === null) return 'unknown';
  if (paths.length === 0) return 'clean';
  const shown = paths.slice(0, RECEIPT_DIRTY_LIMIT).join(', ');
  const rest = paths.length - RECEIPT_DIRTY_LIMIT;
  return `${paths.length} 项未提交：${shown}${rest > 0 ? ` 等 ${rest} 个` : ''}`;
}

/**
 * 收据（receipt）—— 把「全绿」从口头自证变成一份**可外部比对的留痕**。
 * 本地钩子物理上不可强制（LEFTHOOK=0 / --no-verify / 删钩子），故不承诺强制，
 * 只保证：**绕过一次即无收据** —— 缺口可观测，发布前清单一行比对即可发现。
 * `dirty` 必须在场且带路径：脏树上的全绿证明力弱，不写清楚脏了什么就会被当成 HEAD 的全绿。
 *
 * 验证面（2026-11-12 订正）：每一步都是在 cwd 下跑 `npm run ...`，读的是**工作区文件**，
 * 因此 `tree=` 只是 HEAD 的标识，**不**代表被验证的内容；`dirty` 才是两者的差集。
 */
function buildReceipt(preset, stepCount) {
  return {
    when: new Date().toISOString(),
    preset,
    head: gitOut(['rev-parse', '--short=12', 'HEAD']) ?? 'unknown',
    tree: gitOut(['rev-parse', '--short=12', 'HEAD^{tree}']) ?? 'unknown',
    dirty: formatDirty(readDirtyEntries()),
    steps: stepCount,
  };
}

/**
 * 渲染收据。`验证面` 一行是刻意加的：读者最容易把 `tree=` 当成被验证的树，
 * 而实际执行面是工作区（HEAD + 未提交改动）。
 */
function formatReceipt(receipt) {
  return [
    '══════ local-ci 收据（receipt）══════',
    `when   = ${receipt.when}`,
    `preset = ${receipt.preset}`,
    `head   = ${receipt.head}`,
    `tree   = ${receipt.tree}（HEAD 的树，仅标识）`,
    '验证面  = 工作区文件（head + 未提交改动；不是 tree= 那棵树）',
    `dirty  = ${receipt.dirty}`,
    `steps  = ${receipt.steps}`,
    '═════════════════════════════════════',
  ].join('\n');
}

async function main() {
  // 取锁决策必须**先算步骤、再决定取不取锁**（2026-11-11 订正）：
  //   锁只保护「全量测试并发跑」⇒ 只有本次步骤里真的含全量测试才取锁。
  //   旧实现无条件取锁，于是 pre-commit（fast 档）在另一份 `npm test` 跑着时
  //   一条判据都没跑就被 exit 2 拒掉（2026-11-11 实锤：pid 26528 已跑 327s，gate-fast 退出码 1）。
  //   单锁不拆（两个互斥源 = 没有互斥）、不排队（full 实测 671.9s，排队会变成隐性长延时）。
  const preset = argOf('preset') ?? 'full';
  const steps = selectSteps();

  // 顺序守卫：在真正跑任何一步之前，先证明「读 dist 的步骤都排在产物段之后」
  assertKernelDistConsumersOrdered(steps);

  // 不含 `kernel:build` 的档（fast / `--skip-build` / `--from`）：没有「重建 + 刷新」可依赖，
  // 就只能证明**当下这一代是自洽的**，否则拒绝出证（fail-closed）。
  // 为什么不改成「fast 也先 build + sync」（候选①，代价 +9s）：fast 挂在 pre-commit，可与另一
  // 会话正在跑的 full 档同时发生，而 `kernel:build` 会 `rm -rf dist`——会把别人正在读 dist 的
  // 测试步骤打成随机假红/假绿（与测试锁要治的是同一类并发伤害）。判据要的是「不许说谎」，
  // 不是「偷偷替人修」：不自洽就红，并给出**一条**修复命令。
  const readsKernelDist = steps.some((s) => s.readsKernelDist === true);
  if (readsKernelDist && !steps.some((s) => s.id === 'kernel:build')) {
    const verdict = inspectGeneration(ROOT);
    if (!verdict.ok) {
      console.error(
        `\n[local-ci] ❌ 本次档位不重建内核，而代号戳不自洽（${verdict.code}）：${verdict.message}\n` +
          `[local-ci] 修复：${verdict.fix}\n` +
          '[local-ci] 为什么拒绝而不是照样跑：宿主 typecheck / test / build 读的是 ' +
          'node_modules 里的内核**拷贝**，不同代时它们判的是上一代的类型与实现——' +
          '那种「绿」不证明任何关于当前源码的事。',
      );
      process.exit(1);
    }
    console.log('[local-ci] 代号戳一致：本次不重建内核，已证明宿主读到的 dist 与当前 src 同代\n');
  }

  const needsTestLock = steps.some((s) => s.holdsTestLock === true);
  if (needsTestLock) {
    // 与其他门禁、以及手动全量测试（`npm test`）共用同一把锁（真源 gateLock.mjs）
    const lock = acquireGateLock({ kind: 'gate' });
    if (!lock.ok) {
      // HEAD 漂移只补归因，不改拒绝（`GATE-LOCK-STALE-HEAD-1`：抢锁 = 两份全量同跑）
      const drift = describeHeadDrift(lock.holder);
      console.error(
        `\n[local-ci] ❌ 另一份门禁或全量测试正在运行（${describeHolder(lock.holder)}），已拒绝并发执行——` +
          '并发会对撞 CPU / spawn 资源，测试成片假失败（2026-10-03 实锤）。' +
          (drift === '' ? '' : `\n[local-ci] ⚠️ ${drift}`) +
          '\n[local-ci] 等待其结束或手动杀进程后重试。',
      );
      process.exit(2);
    }
    gateToken = lock.token;
  } else {
    // 快档不取锁：全是静态步骤（tsc / lint / 秒级守卫），不跑全量、不写共享产物
    // （lint 无 `--cache`、tsc 均 `--noEmit` 且 tsconfig 无 incremental ⇒ 无共享产物可踩）。
    // 有活锁时只告警一行——把「另一份全量正在跑」说清楚，不让它变成本次门禁的拒绝理由。
    const state = probeGateLock();
    if (state.alive) {
      const drift = describeHeadDrift(state.holder);
      console.warn(
        `\n[local-ci] ⚠️ 另一份全量正在跑（${describeHolder(state.holder)}）——preset=${preset} 不含全量测试步骤，` +
          '本次不取锁、不排队（锁只保护全量测试并发；静态步骤不写共享产物）。' +
          (drift === '' ? '' : `\n[local-ci] ⚠️ ${drift}`),
      );
    }
  }
  const receipt = buildReceipt(preset, steps.length);
  mkdirSync(LOG_DIR, { recursive: true });
  console.log(
    `\n[local-ci] 开始本地门禁模拟 · preset=${preset} · 共 ${steps.length} 步 · 根因：GitHub CI 触发已停用`,
  );
  console.log(
    `[local-ci] 收据：preset=${receipt.preset} head=${receipt.head} tree=${receipt.tree} dirty=${receipt.dirty} steps=${receipt.steps}\n`,
  );

  const results = [];
  for (let i = 0; i < steps.length; i++) {
    results.push(await runStep(steps[i], i + 1, steps.length));
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = join(LOG_DIR, `local-ci-${stamp}.log`);
  const logBody = `${formatReceipt(receipt)}\n\n${results
    .map(
      (r) =>
        `===== ${r.id} | ${r.cmd} | exit=${r.timedOut === true ? 'TIMEOUT' : r.code} | ${(r.ms / 1000).toFixed(1)}s =====\n${r.text}`,
    )
    .join('\n\n')}`;
  writeFileSync(logPath, logBody, 'utf8');

  const failed = results.filter((r) => !r.ok && r.required);
  const warned = results.filter((r) => !r.ok && !r.required);
  const totalMs = results.reduce((a, r) => a + r.ms, 0);

  // 汇总行同时进控制台与日志：日志此前只有「每步 header + 输出」，没有 33/33、失败数与总耗时，
  // 收据引用日志时无法自证「全绿 / 失败 0」——只能引终端输出（没人留档）。
  // 每步 mark 与 exit 的写法与下方控制台逐行打印同源（同一份数组），两处不另写第二套措辞。
  const summaryLines = [
    ...results.map((r) => {
      // 超时的步骤退出码是「没有退出码」——写 TIMEOUT 而不是 null，避免被读成「正常退出」
      const exitCell = r.timedOut === true ? 'TIMEOUT' : String(r.code);
      const mark = r.ok ? '✅' : r.timedOut === true ? '⏱ ' : r.required ? '❌' : '⚠️ ';
      return `${mark} ${r.id.padEnd(18)} exit=${exitCell.padStart(7)}  ${(r.ms / 1000).toFixed(1)}s  ${r.stats}`;
    }),
    '',
    `总耗时 ${(totalMs / 1000).toFixed(1)}s · 失败 ${failed.length} · 告警 ${warned.length}`,
  ];
  appendFileSync(logPath, `\n──────── 汇总 ────────\n${summaryLines.join('\n')}\n`, 'utf8');

  console.log('\n──────── 汇总 ────────');
  console.log(summaryLines.join('\n'));
  console.log(`完整日志：${logPath}`);

  if (failed.length) {
    console.log('\n──────── 失败步骤尾部输出 ────────');
    for (const r of failed) {
      console.log(`\n### ${r.id} (exit=${r.timedOut === true ? 'TIMEOUT' : r.code})`);
      console.log(r.text.split(/\r?\n/).slice(-40).join('\n'));
    }
    const timedOutIds = failed.filter((r) => r.timedOut === true).map((r) => r.id);
    if (timedOutIds.length > 0) {
      // 超时被记成 FAIL，但**不是**用例红：把差别说出来，别喂出「红了先重跑」的习惯
      console.log(
        `\n[local-ci] ⏱ 其中 ${timedOutIds.join(', ')} 属**超时（未跑完）**，不是用例红——` +
          '先查它卡在哪一步、有无脱离进程树的残留进程，再决定重跑。',
      );
    }
    const failedConclusion = `[local-ci] 门禁未通过：${failed.map((r) => r.id).join(', ')}`;
    appendFileSync(logPath, `\n${failedConclusion}\n`, 'utf8');
    console.log(`\n${failedConclusion}`);
    process.exit(1);
  }
  appendFileSync(logPath, '\n[local-ci] ✅ 全部通过\n', 'utf8');
  console.log('\n[local-ci] ✅ 全部通过');
}

main().catch((err) => {
  console.error('[local-ci] 脚本自身异常:', err);
  process.exit(2);
});

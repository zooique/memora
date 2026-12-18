# 测试并发确定性与 flake 判定 SOP

> **SSOT**：本文件是内核测试并发策略与 flake 判定的唯一权威。配置侧声明见 `vitest.config.ts` 的 `fileParallelism` 注释。
>
> **适用边界**：内核（`@zooique/memora`）纯逻辑库 —— 根 vitest 配置纳入内核 `src/**/__tests__/*.test.ts` **+ 1 个跨包守卫**（`hosts/memora-vscode/src/shared/__tests__/protocolGuard.test.ts`，纯源码解析、无宿主运行时依赖）。**include 判据 SSOT = `vitest.config.ts`**；文件数与通过数随改动漂移，勿在本文件写死数字。宿主 `webview/__tests__` 已于 2026-09-19 收敛出根 include（此前双 include 致 webview 全套跑两遍并拖慢根门禁），一律归宿主 vitest 独立跑（`host:test`）；宿主其余测试各自配置不在本文件范围，但 flake 判定思想通用。

## 1. 当前并发策略（显式声明）

- **文件级并发保持开启**（`vitest.config.ts: fileParallelism: true`，即 vitest 默认）。
- 含义：vitest 在多个 worker 进程**并行跑不同测试文件**；单文件内测试仍可并发。
- **为什么开**：跨文件并发是本地与 CI 速度的主要来源。**实测（2026-09-14，提交 e771d262）：并行 57s，串行（`--no-file-parallelism`）136s ≈ 2.4x**。（此前版记「约 4 分钟 / 约 9 分钟」，已按实测校正。）
- **代价（已知）**：跨文件共享态竞争会引发偶发 flake（见 §2）。这是**速度换确定性**的取舍，团队选择保速度、用 SOP 兜底，而非默认序列化。
- **宿主 `host:test` 已是串行（2026-10-27 订正事实）**：`hosts/memora-vscode/package.json` 的 `test` 脚本自带 `--no-file-parallelism`（独立包配置，非本 SOP 管辖），故 `local-ci` 无需再加；「host:test 是否也改串行」一题**前提不成立**，不另设改动。
- **另有一层「份数」并发控制（与文件级并发正交）**：`npm test` 与门禁共用一把互斥锁，禁止**两份全量**同时跑（那不是 flake 根因，是「假红发生器」，见 §7）。**范围限定（2026-11-11 订正）**：门禁侧**只在本次要跑的步骤里含全量测试步骤时**才取锁（判据 `steps.some(s => s.holdsTestLock)`）；`fast` 档不含 `kernel:test` / `kernel:coverage` / `host:test` ⇒ **不取锁**，只跑 tsc / lint 等静态步骤，有活锁时仅告警一行。

## 2. 已知 flake 根因（对抗式实锤）

| 测试 | 现象 | 根因 | 是否缺陷 |
| --- | --- | --- | --- |
| `agent.test.ts` > `memory.snapshot().working 应反映 AgentLoop 当前消息数` | 仅**并发**跑随机红；单独跑 / 加 `--no-file-parallelism` 全量均绿 | 跨文件共享态竞争（同工作区 `.memora` / 单例未隔离，时序敏感） | **否**（flake，非逻辑缺陷） |
| `llmIntegration.test.ts` ×3 | **配好凭据后真跑**，偶发 `MemoraError: 对话繁忙`（实测两次并行：一次 3 红、一次全绿；单文件复跑绿） | **文件内共享态**：3 个 `it` 共享 `beforeAll` 创建的 agent，chat 结束后仍有后置后台任务（测试内 `await setTimeout(2000)` 即等它）→ 前一个 it 未收尾时下一个撞 `ChatLockManager.isBusy`；并行负载放大该时序窗口。**非跨文件共享锁**——`ChatLockManager` 是纯实例级字段（无模块级单例） | **否**（测试自身共享态，非生产缺陷——生产为单会话串行） |
| `roundRefLifecycle.test.ts` ×2 | 基线偶发失败（与报告环境一致） | 基线脆弱，非本次改动引入 | **否**（基线，非回归） |
| `toolExecutor.test.ts` > `background=true → 立即返回 taskId` | 仅**并行**跑失败：`EBUSY: resource busy or locked, rmdir '…/memora-cmd-proj-XXXX'` | 临时目录删除与其它 worker 争用；串行（隔离复跑或 `--no-file-parallelism` 全量）**必绿** | **否**（环境 I/O，非逻辑缺陷） |
| `toolExecutor.test.ts` > `★ 已终态的**失败**任务 → kill 回传 status=ok` | 仅**并行**跑失败：`Test timed out in 5000ms`（**非** `AssertionError`） | 本容器文件系统删除慢（见 §3 根因归因，2026-09-26 三组对照实测）+ 并行负载；串行 357ms 通过 | **否**（超时型假红，判法见 §3） |
| **（宿主侧）** `codeExecutor.test.ts` > `支持 javascript/js/nodejs/node，不支持其他语言返回明确提示` | full 档 `host:test` 步偶发 `Test timed out in 5000ms`（**非**断言失败）；按 §3 隔离复跑该文件 6/6 全绿，其中本用例 **1424ms** 通过 | 同属本容器环境慢 + 并行负载（该次 full 的 `environment` 项达 75.40s，加载被拖慢） | **否**（超时型假红）。判红前先看是 `Timeout` 还是 `AssertionError`，并按 §3 隔离复跑 |
| `agent.test.ts` > `memory.snapshot()` ×2 | **`Hook timed out in 10000ms`**（`afterEach` 的 `agent.close()` + 3× 递归 `rmSync`）——单文件隔离重跑仍红，放宽 hookTimeout 后 **101/101 全绿** | 环境 I/O 慢（本环境全量耗时约为参考环境 7 倍），非逻辑缺陷 | **否**（环境性能型假红，判法见 §3「超时型假红」） |

> **判定铁证**：`agent.test.ts` 在并发下失败数波动（子集 2 / 全量① 9 / 全量② 5，历史观测），通过数随运行浮动 → 为 flake 非回归。
>
> **时效校正（2026-09-14 双向实测，提交 e771d262）**：并行 **117 files / 3006 passed / 1 skipped / 0 failed**（57s），串行 `--no-file-parallelism` **同数字**（136s）→ 上表三类 flake **本次均未复现**。其中 `llmIntegration` 已有「两次并行一红一绿」的实证 = **偶发确认**；另两类**一次全绿 ≠ 消失**（flake 本为偶发，**勿因单次全绿删除登记**）。**同时校正**：本表上一版将 `llmIntegration` 失败归因为「沙箱无凭据」→ **该结论成立于配置凭据之前，已过期**。

## 3. flake 判定 SOP（三步，勿跳步）

**原则：并发红灯先不归因代码、先不碰代码。**

1. **记录**：记下失败测试名（如 `agent.test.ts > memory.snapshot().working`）与「是否并发跑出」。
2. **隔离重跑**：`npx vitest run src/agent/__tests__/agent.test.ts`
   - **绿** → flake 确诊（跨文件竞争），走 §4 缓解，不追代码。
3. **全量确定性筛查**（步骤 2 仍不稳时）：`npx vitest run --no-file-parallelism`
   - **绿** → 确认跨文件竞争类 flake，结案为 flake。
   - **仍红** → 可能为真回归，转入正常排错（读错误、定位根因、一次性修复、修复后重跑验证）。

> **判定公式**：并发红 + 隔离绿 = flake（非代码缺陷）；隔离也红 = 真回归。
>
> **超时型假红（环境性能 · 第三类，2026-09-24 实证补）**：失败信息为 `Hook timed out in Nms` /
> `Test timed out` 而**非断言失败**时，先怀疑环境 I/O 慢，勿直接归因代码。典型形态：
> `afterEach` 里 `agent.close()` + 递归 `rmSync` 删临时目录（`agent.test.ts` 的 memory.snapshot 块）。
> **诊断**：`vitest run --hookTimeout=120000 --testTimeout=120000 <file>`——转绿即确诊环境性能，
> 既非回归也非跨文件竞争。实测佐证：同一份代码在默认 10s 下 2 红，放宽后 101/101 全绿。
> ⚠️ 这两个参数**仅作一次性诊断**，不得写进 `vitest.config.ts` / `package.json`——那是改判据，不是修问题。
>
> **⚠️ 本诊断的适用边界（2026-10-07 补 · 两个参数分管两类超时）**：
> `--hookTimeout` 管 `Hook timed out`、`--testTimeout` 管 `Test timed out`，**两者各自有效**。
> ⚠️ **唯一的失效场景**：`Test timed out` 且该用例**自带内联 timeout**
> （`it('…', fn, 30_000)` 第三参 / `describe` 第四参）—— 此时**内联值优先级高于 CLI**，
> `--testTimeout` **静默无效**：不报错、不提示，只是没生效。执行者会以为诊断做了，实际没做。
> ⚠️ 反之**「用例带内联 timeout」本身不等于失效**：`Hook timed out` 归 `--hookTimeout` 管，
> 与内联 test timeout 无关（实测 `hostIntegration.test.ts` 带内联仍因放宽而转绿）。
> **实测佐证**：同批 3 条红，`hostIntegration` / `allowedPaths` 放宽后**转绿**（确诊环境慢），
> 而 `projectSearchProvider.test.ts:549`（无 Hook 超时、只有内联 test timeout）**仍红**
> ⇒ 未确诊、亦未排除，结论开放。
> **动手前先识别**：`grep -rE '\}, [0-9_]{4,}\);' src hosts/memora-vscode/src --include='*.test.ts'`
> ——有命中**且**该用例报 `Test timed out` 时，本诊断不适用。实测规模约 **50 处**
> （内核 40 / 宿主 10；2026-10-07 实测，重算用上面那条 grep）。确需确诊该形态者，
> 走「改判据」流程（带观测 + 退出条件），**不得**为跑绿而随手放宽内联值。
> **机制归属（为何不能就地放宽）**：内联 timeout 同时承载两种目的 ——「被测代码自身的超时契约」
> 与「诊断旋钮」。二者共用同一个参数 ⇒ 为诊断临时放宽会**同时削弱被测约束**。
>
> **首选筛查（2026-09-26 补；2026-11-11 从「结案判据」降级为「筛查信号」）**：**先数 `AssertionError` 的条数**
> —— 这是**成本最低的筛查**，**不是判决**。
> - **条数 > 0** ⇒ 可能是真回归，转 §3 步骤 2；
> - **条数为 0 且失败信息全是 `timed out`** ⇒ 只说明「**没走到断言**」，仍须按 §3 步骤 2 隔离复跑并留痕，
>   **不得直接结案**。
> **为什么不能结案（本文件此前写「可以直接结案、不必进隔离复跑」，那句是错的）**：死锁 / 永不 resolve 的
> `await` / 重试放大 / 资源泄漏累积，表现**同样是纯超时**——它们都只是「没走到断言」，与「环境慢」在日志上同形。
> 单凭「0 条 `AssertionError`」放行，等于给这四类真缺陷发免检证。
> **本文件内的自相矛盾（本次一并订正）**：下面 §3 判定公式是「并发红 + 隔离绿 = flake」；§7 单文件豁免的理由也写着
> 「§3 步骤 2 的复核手段必须随时可用」。若 0 条断言即可结案，这两处就成了为一个「§3 说不必用」的手段专门留的口子。
> 台账判据行（`TEST-TIMEOUT-FAKERED-1`）的要求是「**超时类失败必须单跑复核并留痕，禁止用偶发 / 负载 / 环境噪声收口**」
> ——本段向它对齐。
> 辅助信号：**两次跑失败集合不同**（同一 commit、同一命令，红者换了一批）亦指向假红——同样是信号，不是结论。
>
> **根因归因（2026-09-26 三组对照实测，纠正旧归因）**：慢的**不是**文件级代码、**不是** safe-delete
> shim，而是**运行容器的文件系统删除路径**。同脚本 150 文件、仅换环境变量的对照：
> 原样 / `CODEBUDDY_SAFE_DELETE_ENABLED=0` / `NODE_OPTIONS=`（完全不加载 shim）→ 同步 `unlinkSync`
> 分别 **104.8 / 74.1 / 78.2 ms/文件**，三组同量级、无质变 ⇒ 与 shim 无关
> （shim 的 `shouldBypassSafeDelete` 对 `os.tmpdir()` 本就 bypass）。
> 两个形状特征锁定「外部串行化」而非磁盘：① **写 1.3–1.7 ms/文件、删 ~78 ms/文件**（不对称）；
> ② **并发 32 路删除降到 29.6 ms/文件**（可摊薄 = 单点串行队列）。
> ⇒ 本环境「跑得完 compile / 全量测试」的判据不是速度；可用「**超时成片 + `AssertionError` 为零**」做**初筛**，
> 但结论仍须走 §3 步骤 2（见上方 2026-11-11 订正：纯超时 ≠ 环境慢）。
> **真实开发终端无此现象**（实测 `npm run compile` 顺利通过），故**不得据此改仓库任何东西**。
>
> **⚠️ 与 §7 的关系（2026-11-13 补）**：本段的「超时 = 环境慢」只在**未持锁**时成立。持锁跑全量仍超时
> ⇒ 负载变量已被锁移除，按 §7 末条「锁与超时的联合判据」当真缺陷查，收据按该条的五项填写。

## 4. 缓解选项（按成本升序）

| 选项 | 命令 / 做法 | 成本 | 适用 |
| --- | --- | --- | --- |
| (a) 重跑 | SOP §3 步骤 2 | 0 | 默认；绝大多数 flake 在此确诊 |
| (b) 诊断全量 | `vitest run --no-file-parallelism` | 慢（2x） | 步骤 2 不稳时确认根因 |
| (c) CI 加固（可选） | vitest `test.retry: N` 失败文件自动重跑 | 偶发重试开销 | 降低 CI 偶发红；**retry 后仍红须当真回归，勿盲目 merge** |

## 5. 禁区（勿做）

- ❌ **勿在并发红灯上直接归因代码缺陷** —— 先走 §3 判定。
- ❌ **勿为让并发过而改测试/生产代码** —— 掩盖竞争而非修复，真 bug 会被藏。
- ❌ **勿默认禁用文件并发**（`fileParallelism: false` 或把 `--no-file-parallelism` 写进 `package.json` test 脚本）—— 2x 慢，违反速度/复杂度守恒；(b) 仅作诊断手段，不进常驻脚本。
  - **✅ 已批例外（2026-10-27 · 用户拍板）**：`scripts/local-ci.mjs` 的 `kernel:test` 步**常驻** `npm run test -- --no-file-parallelism`。
    - 理由：full 档每跑必红上述 `toolExecutor` 2 条（假红，见 §2 表），**常驻红会让 full 的结论失去信号**；`local-ci` 是本地 pre-push 的最后一道统一口径，宁慢勿疑。
    - 代价**实测**（本环境，3026 用例，2026-10-27）：并行 135.65s / 串行 166.58s ⇒ **仅 +22%**，远小于本 SOP 记的历史 2.4x（2026-09-14 在另一规模下测，勿据历史倍数推当前代价）。
    - 边界：例外**只**覆盖这一步。`vitest.config.ts` 仍 `fileParallelism: true`、`package.json` 的 `test` 脚本（现为 `node scripts/test-run.mjs kernel`）仍不带该参数 ⇒ 日常手工跑維持并行。
    - 🔴 若将来这一步的串行也出现红 ⇒ **那是真回归信号**，不得再放宽口径，按 §3 转入排错。
- ❌ **勿把「retry 绿」当「已修复」** —— retry 只证明 flake，仍须按 §3 核实是否真回归。
- ❌ **勿为绕过容器慢 I/O 而改测试的清理实现** —— 例如把 `rmSync` 换成异步/并发删除。实测（2026-09-26）
  并发 32 路只从 93.7 降到 29.6 ms/文件，收益有限；且该慢是本容器特有、真实终端无此现象，
  属「用代码掩盖环境」。判据 = §3 的 `AssertionError` 计数，不是删得快不快。

## 6. 配置落点

- `vitest.config.ts`：`fileParallelism: true`（显式声明策略意图，= vitest 默认，行为零变更）＋ 注释指向本 SOP。
- `package.json`：`"test": "node scripts/test-run.mjs kernel"` —— 包装体只做锁决策后原样拉起 `vitest run`，**不带 `--no-file-parallelism`**（保持并发加速；并发口径与旧脚本逐字一致）。
- `scripts/lib/gateLock.mjs`：锁的**唯一实现处**（门禁与 `npm test` 共用同一锁文件、同一判据）；`scripts/local-ci.mjs` 负责**取锁决策**（2026-11-11 订正：仅当本次步骤含全量测试时才取锁——判据 `steps.some(s => s.holdsTestLock)`，`fast` 档零全量步骤 ⇒ 不取锁），取锁后向**所有**子步骤注入 `MEMORA_GATE_TOKEN`。详见 §7。
- **`scripts/local-ci.mjs` 的 `kernel:test` 步：常驻 `npm run test -- --no-file-parallelism`** —— §5「勿进常驻」的**已批例外**（2026-10-27 用户拍板，实测代价 +22%，详见 §5 该项批注）。**本 SOP 与那处注释互为引用，改一处必须同步改另一处**。
- CI（`.github/workflows/kernel-ci.yml` 的 `npm test`）：保持并发；偶然红按 §3 重跑判定，不盲目 revert。（上一版记「`build.yml` 三处 `npx vitest run`」——该 workflow 文件**已不存在**，2026-09-14 实测仅剩 `kernel-ci.yml`。）

> 对抗式实锤（2026-09-14 复核实测）：grep 确认 `agent.test.ts` 的 `memory.snapshot().working` 用例为唯一内核**跨文件共享态** flake（`llmIntegration` 属**文件内**共享态，另一类）；全仓测试文件（2026-09-14 实测 **117** 个，时点早于 webview include 收敛，当前数以 `vitest.config.ts` 为准）无 `fileParallelism: false`/`pool`/`retry` 配置（仅 `vitest.config.ts` 一处 `fileParallelism: true` 显式声明策略意图）；CI（`kernel-ci.yml`）无 `--no-file-parallelism`。**另**：本 SOP 为并发策略与 flake 判定的**唯一权威**，不依赖 `tasks/` 编号（原记「对应 T5」——该编号已不在台账，勿据它回溯）。

## 7. 互斥锁：禁止两份全量同时跑（2026-11-08 落地）

**为什么这条属于本 SOP**：它不改变任何用例判据，只消除一种**假红发生器** —— 两份全量并发抢 CPU ⇒ 超时类假红 ⇒ §3「先数 `AssertionError`」的诊断被污染 ⇒ 训练出「红了先重跑」的习惯 ⇒ 那个习惯迟早放行一个真红。**价值不在省时间，在红灯的可信度。**

- **唯一真源**：`scripts/lib/gateLock.mjs`（门禁与 `npm test` 共用同一锁文件 `.workbuddy/tmp/local-ci.lock`、同一判据，**不设第二把锁**）。锁目录在 `.workbuddy/`（已 gitignore）。
- **锁的作用域 = 含全量测试步骤的执行（2026-11-11 订正）**：`scripts/local-ci.mjs` 先 `selectSteps()` 再决定取不取锁；`holdsTestLock` 是**每个步骤必填的布尔字段**（`true` 仅 `kernel:test` / `kernel:coverage` / `host:test` 三个全量步骤，其余显式 `false`），漏写由 `assertStepsDeclareTestLock()` 在启动时抛错（任何档位直接红，不留「只有 full 才查」的盲区；另有一条自检反例证明漏标必拒）。`fast` 档（pre-commit `gate-fast`）零全量步骤 ⇒ **不取锁、不排队**，有活锁时只打一行「另一份全量正在跑（…），本次不取锁」告警。
  - **为什么必须改**：旧实现无条件取锁 ⇒ 2026-11-11 实锤另一份 `npm test`（pid 26528，已跑 327s）在跑时，pre-commit 的 `gate-fast` **一条判据都没跑**就被 `acquireGateLock` 拒掉（`exit status 2` → gate-fast 退出码 1）。判据没红，是锁挡的。
  - **为什么不拆锁 / 不排队**：拆两把 = 两个互斥源 = 没有互斥（台账判据① 不新造第二把锁）；排队 = full 实测 671.9s，commit 挂十分钟 ⇒ 人只会 Ctrl+C 或加逃生开关（`test-run.mjs` 原文已否过排队）。
- **`fast` 不取锁的写冲突核查（2026-11-11，查完结论：无真实写冲突）**：两侧 `lint` 均无 `--cache`（`eslint . --max-warnings 0`，`eslint.config.mjs` 无 cache）⇒ 不写 `.eslintcache`；两侧 `typecheck` 均 `tsc --noEmit` 且 tsconfig 无 `incremental` / `composite` ⇒ 不写 `.tsbuildinfo`、无产物；`verify-nls` / `ledger:hygiene` / `modal:cancel` 三个校验脚本 grep 无 `writeFileSync` / `appendFileSync` / `rmSync`（纯只读）；`lock:verify` 用独立临时锁目录；唯一跑 vitest 的 `kernel:surface-guard` 是单文件、无 `--coverage`，且 `node_modules/.vite` 的 mtime 停在 2026-10-17（此后多次全量未触碰）⇒ 不写共享缓存。每个门禁只额外写一份按时间戳命名的日志（`local-ci-<ISO>.log`）。
  - **残余风险（推断，未实测）**：`fast` 的 tsc / lint 与并发的 full 争 CPU，可能放大 full 的超时类假红——正是本锁原本要消除的东西。接受它，因为 `fast` 仅 ~56s 且只跑静态检查，而反向（671.9s 的全量挡住秒级提交）代价更大。
- **脚本化全量启动点只有一处**：`scripts/test-run.mjs`（根 `package.json` 的 `test` / `test:cov`、宿主 `package.json` 的 `test`、`scripts/report-surface.mjs --with-tests` 全部经它）。任何脚本再直接 `node node_modules/vitest/vitest.mjs run` 都是绕锁的第二入口（`report-surface.mjs` 曾如此，已改）。技能/文档里给人手敲的 `vitest run` 示例属人工操作，口径仍按 §7——跑全量用 `npm test`。
- **判活三段式**：锁文件可解析 → pid 存活 → **心跳新鲜**（持锁方每 30s 刷 `heartbeatAt`，超 90s 判死锁）。心跳同时消掉两种误判：崩溃残留（进程已死）与 **pid 复用**（进程活着但不是锁主，旧实现会永久拒绝）。
- **锁内容与「锁主 HEAD」字段（2026-12-13 加 · 台账 `GATE-LOCK-STALE-HEAD-1`）**：锁文件 = `{pid, token, kind, startedAt, heartbeatAt, headAt}`。`headAt` 记锁主**启动时**的 HEAD 短哈希，用途只有一条——让拒绝文案说得出「你等的这份结果属于哪个 HEAD」。取锁被拒时，若 `headAt` 与当前 HEAD 不等（**两侧都读得到**才判），`test-run` / `local-ci` 各补一行「锁主起点 HEAD=… ≠ 当前 HEAD=…：结论属于旧代码，但 CPU 占用仍在，不要据此判绿/红，也不要抢锁」。判据与措辞只在上游 `describeHeadDrift()` 一处，两个入口只负责渲染。
  - **为什么不顺手做成「HEAD 不一致即接管」**：接管只保证新锁可获取、**不保证旧进程已退出**（见下「孤儿进程」），两个 gate 于是在跑 —— 那正是本锁要治的病，方向反了。锁回答的是「有没有人在跑」，不是「它跑的是哪份代码」；后者只能靠归因，不能靠改判。
  - **`headAt` 必须可选**：字段上线之前写的锁没有它。若把这字段判成必填 ⇒ 一把**活着的**旧锁被判 `corrupt` ⇒ 死锁接管 ⇒ 两份全量同跑（静默并发）。`lock:verify` 用例 ⑩ 钉死这一条；变异「收紧成必填」实测红 **7** 条，正是该陷阱的形状。
  - **读不到就别说**：无 git / spawn 超时 / 旧锁缺字段 ⇒ `describeHeadDrift()` 返回空串，拒绝文案**不加**该行。靠猜的「HEAD 可能过期」会训练出「忽略告警」的习惯。
- **接管不是原子的（如实登记，不写「原子接管」）**：接管路径是「删残留 → 重试 `wx`」，两步之间有窗口。命中条件 = **两个进程同时判同一个残留锁为死锁**：A 判死 → B 判死 → B 删+写成功 → A 的 `rmSync` 把 **B 刚写的锁**删掉 → A 再写成功 ⇒ **两个都自认持锁**，后果是静默并发（即假红回归）。概率低（需同毫秒级判死），但后果无声无息 —— 代码这一刀先不修（改为「临时文件 + rename」才能真原子），遇到时的处理建议：① 看到两份全量同时在跑，直接杀其一；② 以 `kind` 与 `pid` 对照 `.workbuddy/tmp/local-ci.lock` 判断谁是真持有者；③ 若锁文件已丢，等两进程都结束再重跑（`rmSync` 残留锁后重来）。
- **令牌继承**：门禁取锁后向**所有**子步骤注入 `MEMORA_GATE_TOKEN`；`scripts/test-run.mjs` 见到与锁文件一致的令牌即直接跑。**这不是优化，是前置条件**——门禁的 `kernel:test` 本身是子进程，不与父进程共享令牌就会「自己锁死自己」。令牌不一致（旧 shell 残留变量）按未持锁处理。**`fast` 档无令牌**（不取锁 ⇒ `gateToken` 为空串）：该档没有任何 `test-run.mjs` 入口（令牌的唯一消费方），故缺令牌不会挂；`lock:verify` 自带临时锁目录并主动剔除父进程令牌。`test-run.mjs` 对空串令牌按「未持锁」处理（`if (inherited && inherited === lock.token)`）。
- **单文件豁免（硬条件）**：`npm test -- <文件/目录>` 带位置参数**且该路径真实存在**时**不取锁**，打印「单文件复核，已跳过互斥」。理由：§3 步骤 2 的复核手段必须随时可用，锁若罩住它等于把假红判定纪律锁死。
  - **判据必须查存在性，不能只看「不以 `-` 开头」**：选项的**取值**也不以 `-` 开头（`--reporter verbose` 的 `verbose`、`--testNamePattern foo` 的 `foo`）——只看前缀会把它们当文件名 ⇒ 整份全量从豁免口子漏出锁外（本锁要治的病从自己的口子漏回来）。代价是路径打错字时不享受豁免、退回取锁跑全量（宁慢不错）。两条反例（选项取值 / 不存在的路径）已由 `lock:verify` 钉住。
- **逃生开关**：`MEMORA_TEST_ALLOW_CONCURRENT=1` 或 `npm test -- --concurrent` ⇒ 放行 + 醒目告警（自担假红判断成本）。**门禁自身没有逃生开关**（避免「绕过即静默」）。
- **覆盖面（如实声明，勿外推）**：只保证**同仓同机**互斥；**不**宣称跨 clone / 跨机器（锁文件在 gitignore 目录，天然不共享）。
- **孤儿进程（如实登记，不假装干净）**：接管只保证「新锁可获取」，**不保证旧进程已退出** —— Windows 下强杀 npm 父进程后其 vitest 子树可能存活，此时心跳停止、锁可接管，但孤儿仍在抢 CPU。接管告警会把这句话打给用户。
- **自检**：fast 档步骤 `lock:verify`（`scripts/verify-test-lock.mjs`）跑十条矩阵 —— ①活锁拒绝 ②令牌继承（同用例另断言陈旧令牌被拒）③pid 死接管 ④心跳过期接管 ⑤锁文件损坏接管 ⑥单文件豁免（真实路径）⑦选项取值不算文件名 ⑧不存在的路径不豁免 ⑨锁主 HEAD 漂移 ⇒ 仍拒绝但文案归因、不接管 ⑩旧锁缺 `headAt` ⇒ 仍按活锁拒绝、不得判损坏。已做**变异验证**（判活恒 true ⇒ ③④⑤ 必红；删豁免分支 ⇒ ⑥ 必红；位置参数判据改回宽松版 ⇒ ⑦⑧ 必红；`describeHeadDrift` 恒返空 ⇒ 只红 ⑨；`headAt` 收紧成必填 ⇒ 红 ①、②（陈旧变量子断言）、③、④、⑦、⑧、⑩ 共 7 条，还原后必绿）。
- **边界**：`lock:verify` 只证明**锁的判据**正确，**不**证明「假红不再发生」—— 后者依赖真实负载，属人工压力验收项，不冒充自动化证据。
- **心跳只证明「进程活着」，不证明「它在干活」（2026-12-13 补 · `GATE-STEP-TIMEOUT-NO-SETTLE-1`）**：判活是 pid 存活 + 心跳新鲜，两条都能被一个**挂死但仍在跑心跳**的进程满足 —— 现场：门禁 `pid 23448` 挂死 133 分钟、CPU 1.28s、零后代，心跳照刷，锁永不过期，之后所有门禁与 `npm test` 被永久拒绝且文案写着「正在运行」。
  - **根因不在锁，在门禁**：`local-ci` 的 `runStep` 只在 `close` / `error` 上 `resolve`，超时处理器只杀树不结算；`test-run` 干脆没有上限。`close` 一旦不到（子进程退出而管道被残存后代握着），包装进程就永不退出。故修法是**让包装层必然结算**，不是给锁加「进展」判据 —— 锁去猜「它在不在干活」只会猜错。
  - **判据唯一处**：`scripts/lib/stepTimeout.mjs` 的 `waitForChild`（三条结算路径：`close` / `exit` + 排空窗口标 `pipeStuck` / 超时 + 杀树 + 宽限标 `timedOut`），两个入口共用；阈值 `STEP_TIMEOUT_MS` = 20 分钟。
  - **阈值依据（2026-12-17 修订）**：原 15 分钟按「本机最坏单步 `host:test` 272s、3.3 倍余量」定；2026-12-17 实测 `host:test` 一次 896s（贴线过）、复跑 >900s 被强杀。逐文件核对确认**不是用例变慢**（同一批文件的用例时间合计仅 237s，其余约 660s 是逐文件启动/收集开销，未改动过的文件同样 8s 级）⇒ 阈值调至 20 分钟。
  - **「再次贴线就削开销」这条默认动作已撤销（2026-12-18 · 台账 `GATE-HOST-TEST-BUDGET-1` 订正）**：**同一 head `eb78df27d625`（`dirty=clean`）**两次 full 档一次 `TIMEOUT 1200.4s`、一次 `530.9s`（2.26 倍），紧接再测 `543.7s`，其 vitest 自报分解 = `transform 15.08s / import 90.19s / tests 219.72s / environment 98.32s`（309 文件 / 4428 例）⇒ **稳态 ≈530–545s，占 20 分钟上限 45%**；977/980/1105/1200 那组是「同一台机并发跑第二份全量或别的 vitest」的产物（88 次本地全量日志分布：典型 310–430s，12-15 起 584–822s，12-18 早 977–1200s，12-18 午 531/544s）。
    ⇒ 见到贴线**先做归因三问**：① 有没有第二份全量在跑（`§7` 锁 + 有无另一份 `local-ci-*.log` 在写）；② 当时是否还有别的 vitest / tsc 并发；③ 冷却后单跑复测。**只有单跑仍贴线**才谈削成本，届时目标面是 `environment 98s + import 90s`（309 个文件各自装载 jsdom 与替身）。把「先削开销」当默认动作，等于用本可避免的改造去治一个由并发造成的读数。
  - **超时的结论口径**：既不是 PASS，也不是「用例红」—— 渲染为 `⏱ TIMEOUT` 并明说「未跑完」，退出码仍非零（不得冒充绿）。把它写成红会喂出「红了先重跑」的习惯，那正是 §3 要治的病。
  - **自检**：fast 档 `step-timeout:verify`（`scripts/verify-step-timeout.mjs`）六条，含「杀不动也不退出 ⇒ 超时仍必须结算」与「超时已响后 `close` 到达 ⇒ `timedOut` 不得被抹掉」（后一条是真踩过的伤）。变异 M-a/M-b/M-c 红面互不重叠。
  - **处置挂死 gate 的纪律**：下刀前先证「CPU 增量 ≈ 0 + 真子进程树核实（扫全进程表，别只筛 node 族——cmd.exe 中间层会让 BFS 断链，误判成『零后代』）」，再 `taskkill /PID <pid> /T /F`，**不手删锁文件**（让既有 `pid-dead` 接管路径带告警接管）。
- **锁与超时的联合判据（2026-11-13 补 · `TEST-TIMEOUT-FAKERED-1` 完成判据 ③）**：**持锁状态下**跑全量仍出现超时类失败（`Test timed out` / `Hook timed out`），**不再具备「并发抢 CPU」这一解释** —— 锁已把「同一时刻第二份全量」从环境里移除，剩下的只有「用例自身慢 / 死锁 / 永不 resolve / 资源泄漏累积 / 真实回归」⇒ **按真缺陷查**（§3 步骤 2 → 3），**禁止**再以「负载」「环境噪声」收口。
  - **「持锁状态」的认定**：门禁收据里该步骤 `holdsTestLock: true` 且取锁成功；或 `scripts/test-run.mjs` 打印了取锁成功、且**未**经 `MEMORA_TEST_ALLOW_CONCURRENT` / `--concurrent` 放行。逃生开关放行的执行**不算持锁**，仍按 §3 常规判定。
  - **超时类失败的收据必填五项**（提交信息或本轮收据）：① 失败用例名；② 超时阈值及来源（内联第三参 / `vitest.config.ts` / CLI）；③ 隔离单跑耗时（`npx vitest run <file>` 的原样数字，不是「过了」）；④ 当时**是否持锁**（门禁收据 / 取锁输出行）；⑤ 结论分类 —— `flake（并发且未持锁）` 或 `回归（持锁仍超时）`。五项缺一，不得宣称「已复核」。
  - **为什么单列成条**：§3 的「超时 = 环境慢」诊断公式建立在「负载可以解释超时」之上；锁把这个变量从环境里拿掉了。继续沿用旧公式，等于给「持锁下超时」留一个已经失效的豁免口子 —— 而这正是 `TEST-TIMEOUT-FAKERED-1` 要堵的那种「红灯可信度」流失。

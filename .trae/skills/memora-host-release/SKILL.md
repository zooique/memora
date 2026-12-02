---
name: memora-host-release
description: "VS Code 宿主插件（hosts/memora-vscode）的发版执行流程：Step 0 前置闸（发版前质量审查：审上一宿主 tag→HEAD 的 git 区间 + 未提交改动，按 SSOT / 自然生长 / 不带伤 修完放行；再验内核先行）→ 文档对齐（宿主文档 + CHANGELOG 宿主区）→ 版本号核对（tag vscode@X.Y.Z ↔ 宿主 package.json）→ 台账归档（宿主项）→ 打 tag 触发 host-release.yml（build 内核 dist + 出 vsix + GitHub Release 自动）→ Open VSX / VS Code Marketplace 自动分发（Trusted Publishing）→ 市场展示面核对（Changelog 标签 / Resources 链接 / 分类词表 … 版本号可见 ≠ 页面完整）。触发场景：用户说『发宿主版 / 宿主发版 / vscode@ 发版 / 插件上架 / 扩展发布』时。"
agent_created: true
---

# 宿主发版执行（memora-host-release）

> 把 `hosts/memora-vscode` 宿主从「就绪」推到「已上架」的端到端执行流程。
> 与 `memora-kernel-release`（内核 npm 发版）互补：内核管 `npm publish`，宿主管 `vsce` / marketplace；二者 tag 轴不同（内核 `v*`，宿主 `vscode@*`），互不复用 workflow。
> 设计依据同内核：**tag 是发布动作的唯一不可逆点**；文档/版本/归档须在 `git tag vscode@X.Y.Z` 前定稿并提交到该 tag 指向的 commit。

## 头号铁律（违反即永久瑕疵）

**tag 是不可逆点，一切须在打 `git tag vscode@X.Y.Z` 前定稿并提交到该 tag 指向的 commit。**
- 市场拒收「同版本重发」：GitHub Release asset 虽可 `--clobber` 覆盖同名，但 Open VSX / VS Code Marketplace 对**已发布版本号**的重新上传一律拒绝。一旦带伤的 `.vsix` 进了市场，只能 bump 版本号重发（旧版带伤常驻）。
- 故：CHANGELOG 宿主区日期/内容、宿主文档去发布态陈述、版本号、台账归档 —— **全部在 tag 之前提交**。tag 触发 `host-release.yml` 从那个 commit 构建 `.vsix`，构建产物即上架物。
- 🔴 **推送顺序不可合并**：本地提交 + tag 齐备后，**先单独 `git push origin main` 并只读核验远端 main == 本地 HEAD，再单独 `git push origin vscode@X.Y.Z`**。禁止合并成 `git push origin main vscode@X.Y.Z`（2026-11-25 0.13.0 实踩：合并推被工具安全层整体 SIGTERM，远端 main 与 tag 同时落空，无法判断是 main 还是 tag 出问题；拆开后 main 先行落地、tag 成为唯一待决点）。tag push 才是发版不可逆点，main 先推不触发任何 workflow。

## tag 格式真源（ADR-033 决策 2）

- **宿主 tag = `vscode@X.Y.Z`**（如 `vscode@0.1.0`）。`host-release.yml` 触发条件 = `vscode@*`。
- ⚠️ 宿主 tag 一律用 `vscode@X.Y.Z`。**勿与内核 `vX.Y.Z` 混**（那是内核轴，触发的是 `release.yml`）；**勿用 `memora@`**（既不触发内核也不触发宿主链，静默不发版）。内核 `memora@` 漂移教训见 `memora-kernel-release` 技能「tag 格式真源」段与 ADR-033 决策 2「偏离原案」注释。
- 枚举宿主历史：`git tag -l "vscode@*"`。

## 六步法（Step 0 是前置闸，不属六步）

> **顺序不可换：先审、再修、后验。** 审查与修复会改代码，任何在修复前跑的门禁都必须重跑 ⇒ 质量审查（0.1）必须排在版本号核对与本地预检之前。
> **成本提示**：0.2 只是一条 `npm view`；若已知内核尚未发 npm，先判 0.2 会终止，别先投入 0.1。

### Step 0：前置闸（0.1 质量审查 → 0.2 内核先行 → 0.3 放行判定）

#### Step 0.1：发版前质量审查（闸前闸）
> 判据、产出模板、阻断条件 = `../memora-kernel-release/references/pre-release-audit.md`（**内核 / 宿主共用一份**，避免第二份真理源；与 Step 3 复用内核归档脚本同一依赖方向）。本技能只列**宿主轴**的调用形式。

1. **取范围**（PowerShell，`;` 连接；`--match 'vscode@*'` 必须带，否则 `git describe` 可能取到更近的内核 tag）：
   ```powershell
   $prev = git describe --tags --abbrev=0 --match 'vscode@*'
   git log ($prev + '..HEAD') --oneline --stat
   git status --porcelain; git diff --stat; git diff --cached --stat
   git rev-parse --short HEAD; git rev-list --count ($prev + '..HEAD')
   ```
2. **面归属**：区间含内核 commit（单仓库单历史），宿主闸判**宿主面**（`hosts/`、上架文档、宿主 `package.json` manifest）+「是否消费 npm 上不存在的内核能力」；内核面细节由内核发版那一轮的收据负责——但**跨面改动（内核导出形状 + 宿主消费点）两面各判自己那一半**，只判一半 = 半补丁。
3. **修 + 落账**：用户可见修复进 CHANGELOG 宿主区；缺陷 / 未收敛项进台账（规则交 `memora-ledger-governance`）。
4. **复核**：每条修复跑受影响面定向验证，原始输出进收据；**全量门禁证据由 Step 2 本地预检提供——命令真源在 Step 2，本节不复制第二份清单**。
5. **阻断**（判据 §4）：命中即停在 0.1 报告；**不得进入 Step 1，更不得 `git tag vscode@X.Y.Z`**——宿主 tag 一推即由 `host-release.yml` 自动发 Open VSX，同版本永久不可重发，且**没有 2FA 那种人工审批闸**。

#### Step 0.2：内核已先行发布（硬前置，不重复内核流程）
宿主 bundle 由 esbuild **内联**内核 dist ⇒ 产物里带的是本地构建的内核代次。若内核未先发 npm，市场上会出现「宿主依赖一个 npm 上不存在的内核版本」。
- 校验：`npm view @zooique/memora version`（= npm latest）== 本仓库根 `package.json` `version`（即已发内核版本）。
- 不等 ⇒ **终止**，先发内核（打 `vX.Y.Z` tag 走 `memora-kernel-release`），再回来发宿主。
- 这是 `host-release.yml` gate ② 的本地预演；tag 前人工跑一遍，避免推上去才红。

#### Step 0.3：放行判定（进 Step 1 / 进 Step 4 的两道判据）
- **进 Step 1（文档对齐）**：① 问题清单无未处置项；② 每条修复已提交且定向验证转绿；③ 落账完成；④ 审查端点与「端点后记账提交清单」符合判据（→ `../memora-kernel-release/references/pre-release-audit.md` §1.3 / §4，本节不复述）；⑤ 收据已按 §3.4 落盘（判据 = §4）。缺任一 ⇒ 停在 Step 0 报告，不得进入 Step 1。
- **进 Step 4（打 tag）的追加条件**：放行总收据的 §3.4 字段齐全且全绿——值一律取 Step 2 本地预检的原始输出，**不得转述**；未齐不得打 tag（Step 2 未全绿同样不得打 tag）。
- **收据落盘（本步必做，不许只活在回报里）**：写入 `tasks/archive/<x.y.z>-host.md` 文件头——文件不存在则按 `../memora-kernel-release/references/pre-release-audit.md` §3.4 骨架预建（状态标「待上架」，含 `---` 分隔行），Step 2 产出后把该表各字段值补进同一处。读者 = 同轮 Step 2→4（tag 前唯一凭据）/ Step 6（订正为已发布）/ 下一轮 Step 0.1（追溯遗留项）。
  - 文件已预建 ⇒ Step 3 归档**必须** `--append`（不带会对已存在文件整体覆盖，收据会被毁）。

### Step 1：对齐发版文档（必须在 tag 前提交）
1. **CHANGELOG.md 宿主区**（`## [Unreleased] · 宿主（随做随用 · 不占内核版本号）`，含 `### Added（宿主）` / `### Fixed（宿主）`）：目标版本标题改为 `## [x.y.z] · YYYY-MM-DD`（合法日历日期，发布日 ±1 天窗口），删开发期合法存在的「未发布 / Unreleased」字样（**仅该区**，内核区不动）。
2. **内核代次陈述核对**（与 Step 0 查得的 npm latest 对拍，两处）：
   - `hosts/memora-vscode/README.md`「内核」行：`基于 npm 包 @zooique/memora X.Y.Z 开发（本版本内联的内核代次，随宿主版本发布核对）`——版本号必须等于本次内联的内核版本（0.2.0 曾滞后写 4.0.0，2026-10-23 DOC-CTX-1 批次订正）。
   - CHANGELOG 宿主区引言补一句「**随包内核代次 = X.Y.Z**（esbuild 内联 dist）」——宿主 bundle 内联内核，用户对账「这版宿主内置什么内核」须有处可查；这是版本对账文档，不是 README 的重复（README 讲现状、CHANGELOG 讲该版事实）。
3. **宿主文档去发布态陈述**：`hosts/memora-vscode/` 下随包/上架文档若写了「最新已发布为 X」「Y 待发布」类发布态**值**，改为指向真源（如「以 VS Code Marketplace / Open VSX 上架版本为准」）。
4. `git` 提交文档改动。
> ⚠️ 内核 `release.yml` 有 `verify:changelog` / `verify:publish-docs` 两道 CI 闸；**`host-release.yml` 没有**（gate ③ 只含 format:check / typecheck / lint / 测试 / package）。故 CHANGELOG 日期窗 + 文档发布态**须人工在 tag 前确认**，CI 不会替你拦。

### Step 2：核对版本号（宿主专属三方一致 + 本地预检）
- **判号（SEMVER-GATE-1）**：宿主版本同样按「改动形态 → 版本号」判据走，真源 =
  [`../memora-kernel-release/references/pre-release-audit.md`](../memora-kernel-release/references/pre-release-audit.md)
  §2.5（本技能不复制表格）。宿主对外面 = 命令 / 配置键 / webview 协议与可见文案；**结论写进
  CHANGELOG 宿主区该条 + 台账该条**；例外三项（承担方 + 举证 / CHANGELOG 写法 / 台账 `版本例外` 行）
  缺一即本步不放行。
- **三方一致**：`hosts/memora-vscode/package.json` `version` = CHANGELOG 宿主区标题版本 = 即将推送的 tag `vscode@X.Y.Z`。
  - 🔴 **是宿主 `package.json`（`hosts/memora-vscode/`），不是根 `package.json`**（根的是内核版本，宿主发版不动它）。
- **本地预检**（host-release.yml 不替你跑 changelog 闸，须手动在 tag 前跑，避免 tag 推上去才红）：
  - `npm run format:check`（根，prettier）
  - `cd hosts/memora-mcp && npm run build`（**测试前置**：`crossHostLayout.test.ts` 跨宿主契约测试加载 mcp 构建产物且有 mtime 守卫（dist 不旧于 src）——新 clone 或 mcp src 变更后必跑，缺它宿主测试必红）
  - `cd hosts/memora-vscode && npm run typecheck && npm run lint && npm test`
  - `cd hosts/memora-vscode && node scripts/gen-changelog.mjs && node scripts/verify-package-manifest.mjs`
    （**包内容物闸**：前者从根 CHANGELOG 的 `· 宿主` 区**重建**包内 `CHANGELOG.md`（生成物、幂等、不入库；抽不到区即 fail-closed 红），后者真跑 `vsce ls`，断言白名单 + **必含 `CHANGELOG.md`**。⚠️ **不要用 `--check` 替代第一条**——它不写盘，干净 clone 里紧随其后的包清单闸会因「缺 `CHANGELOG.md`」必红（2026-10-30 实测：`--check` EXIT=0、包清单闸 EXIT=1）；`--check` 只用于确认「根文件还能抽出宿主区」这一件事）
  - CHANGELOG 宿主区日期人工核对（合法日期 + 发布日窗口）
- **证据复用（不是免检）**：发版时可复用「代码子树未变 + 同一代内核产物」下已通过的全量门禁证据，不必重跑贵的步骤。
  - 复用判据（**两个条件都成立**才可复用）：
    1. **代码子树无改动**：`git diff --stat <全绿记录里的 commit>..HEAD -- src hosts/memora-vscode/src hosts/memora-mcp/src` 输出为空；
    2. `hosts/memora-vscode/dist/.build-stamp.json` 的 `kernelDistHash` 与那次记录一致。
    任一不成立 ⇒ 证据失效，可复用项全部重跑。
  - 为何不用整树 hash：`HEAD^{tree}` 把台账、CHANGELOG、README、技能文档一起算进去，任何记账提交都会让证据作废，规矩等于永不生效。证据真正的失效边界是「代码或内核产物变了」，所以判据落在**代码子树 + kernelDistHash**，不是整树。
  - 可复用（免跑）：`typecheck` / 单测（内核 + 宿主）/ 变异验证这类耗时步骤。
  - 不可复用（必跑，与代码子树无关的独立判据）：`verify-nls`、CHANGELOG 新鲜度（`gen-changelog.mjs` + `verify-changelog-fresh.mjs`）、包清单负向断言（`verify-package-manifest.mjs`）、`docs:links`、`ledger:hygiene`、vsix 文件清单（`verify-vsix-paths.mjs` / `unzip -l` 实测）。
  - 🔴 **措辞纪律**：这叫「证据复用」，**不是「免检」**——判据是「代码子树逐字未变 + 内核产物同代」，不是「看起来没改」。代码或内核产物任一变化 ⇒ 可复用项立即失效。禁止把它当跳过门禁的借口，收据里须写明复用的是哪次 full 的 `head=` / 代码子树判定命令与结果。
- 任一项失败 ⇒ 修完重跑，勿带伤打 tag。
- ⚠️ **本地全绿 ≠ CI 绿**：本地是 Windows 暖环境（pnpm store 已热、平台 API 走 win32 语义），CI 是 ubuntu 冷环境。平台相关断言只验本机形态的用例要写成 `runIf(平台)` 互斥孪生（见「已知坑」），CI 首跑仍可能红，红了解因再修、修完重打 tag（见 Step 4）。

### Step 3：归档台账（必须在 tag 前提交，状态标「待上架」）
> **规则与执行细节见 `memora-ledger-governance` 技能**（坐标纪律 / 状态字典 / 三道台账门的跑法）；宿主线规则与内核相同，本技能**不复制第二份**，只列宿主特有的调用形式。
> 规则真源 = `tasks/archive/README.md` 七条纪律。内核技能的 `references/archive-discipline.md` **已于 2026-10-27 删除**（其纪律 7 与真源字面相反，git 历史可查），勿从历史版本转抄。
>
> 以下只列**宿主线特有的约束**：

1. 复用内核技能的归档脚本（带 `--kind host`）：
   `node ../memora-kernel-release/scripts/archive-kernel-release.mjs --kind host --version x.y.z --ids ID1,ID2,... --dry-run` 预览 → 逐字节核对 → `--apply`。文件已由 Step 0.3 预建 ⇒ **一律加 `--append`**（不带会对已存在文件整体覆盖，收据会被毁）。
2. `tasks/archive/<x.y.z>-host.md`（Step 0.3 已预建；**不存在 = 0.3 漏写**，先回去补收据）迁入**该宿主版已关闭（✅）项**（内核相关项不在此归档，由内核发版单独归档）；条目 **ID 沿用不改**。
3. 归档文件头确认仍为 **「待上架」**（Step 0.3 已标；Step 6 再订正为「已发布」）。
4. **提交前必跑台账硬闸**（命令 / 判据 / 数量一律以 `memora-ledger-governance` 闸门表为准，本技能不复制、不写死数量）。
5. 🔴 **ID 白名单靠人肉编 ⇒ 漏扫是常态**（0.2.0 漏 45 条，欠账 `ARCH-DRAIN-1`；后补 9 条）。兜底 = 上一条的机检门；任何计数以**当场重扫实测**为准，不采信清点快照（快照会算术不闭合 + 随台账编辑漂移）。

### Step 4：发版（先推 main，再推 tag 触发 host-release.yml）
1. 确认 Step 0–3 全部已提交到当前 HEAD。
2. **先推 main（不触发发版）**：Bash 走 `env -u NODE_OPTIONS git push origin main`（push 不设 `LEFTHOOK=0`，pre-push 默认必须跑；如 shell 拦 credential-manager 按「已知坑」授权规则处理）。推完**只读核验** `git ls-remote origin refs/heads/main` == 本地 `git rev-parse HEAD`；不等 ⇒ 停在 main 这步排障，不得推 tag。
3. **再单独推 tag（唯一不可逆点）**：`git tag vscode@x.y.z`（annotated，PowerShell）→ `env -u NODE_OPTIONS git push origin vscode@x.y.z`（Bash）。
   - 🔴 **两步必须分命令**：禁止 `git push origin main vscode@x.y.z` 一次推双 ref（0.13.0 实踩：合并推被整体拦截时 main 与 tag 同时落空，无法判断哪一步失败；拆开则 main 先落地、tag 单独可控）。
   - ⚠️ 仓库 origin 双推 gitee+github，GitHub 收到 tag 触发 `host-release.yml`；gitee 端无对应 workflow，不重复发。
4. 流水线（详见 `references/host-release-gates.md`）：① tag↔宿主 package.json version → ② 内核已发 npm → ③ format:check → build 内核 dist → build memora-mcp dist（跨宿主契约测试前置）→ 宿主依赖安装 `pnpm install --frozen-lockfile`（重链内核 dist——任何 pnpm install 都会重链 `file:../..`，否则测到上一代内核硬链接副本）→ typecheck → lint → 串行 test → package vsix → GitHub Release 自动挂 asset（`memora-vscode-x.y.z.vsix`，幂等 `--clobber`）。
   - **tag 前可选预演**：`host-release.yml` 带 `workflow_dispatch`（dry-run——门禁全跑到打包为止，不挂 Release，tag 校验自动跳过）。本地全绿后若想提前暴露 CI 冷环境差异，从 main 手动空跑一次再打 tag。
   - 无 npm 2FA 审批（宿主不发 npm；内核那段已在发内核时批过）。
5. 🔴 **CI 红先分类，再决定「删 tag 重打」还是「仅补发」**：
   - **门禁 / 构建红**（workflow 或测试需要修）：tag 触发的 CI 用 **tag 指向 commit 里的 workflow 文件版本**——改完 push 到 main 后重跑旧 run 用的还是旧 workflow，必须删远端+本地 tag → 在含修复的新 HEAD 重打 → 再推（0.2.0 实证两次：`pnpm install --offline` 冷 store 炸、平台相关用例 ubuntu 红）。
   - 🔴 **出口红（版本已进市场）⇒ 禁止删 tag 重打**：市场版本号不可回收，重打同一版本只会每个出口都撞「已存在」。改用「仅补发」dispatch 入口（`republish_version` + `republish_target`）单独补投被跳过的出口。2026-12-02 0.15.1 实证：Open VSX 首跑 30s 超时但服务端已入库，重跑撞 `already published`、Marketplace 被整体跳过；补发 run `46769049922` 不重打 tag、不重跑门禁，单独补投成功。
   - **先判产物是否已在市场**：`open-vsx.org/api/<ns>/<name>` 的 `version` + Marketplace `vspackage` 端点（带不存在版本反证 404），两个都查过再决定走哪条。

### Step 5：分发出口核对（三市场 live 态）

> 🔴 **判据纪律：上架成败只认市场 live 态，不认 run 状态 API、不认页面快照**（2026-10-29 / 10-30 双实证）。
> - **Actions run 状态 API 有快照延迟**：`api.github.com/.../runs/<id>` 的 `status` 长期停在 `in_progress`、`conclusion` 恒 `null`、`updated_at` 冻结在某一刻、不随 step 完成刷新（0.4.0 实证：冻结 14:00:50Z，而末步实际 14:05:21Z 才退出）。据它判「失败」⇒ 会去删 tag 重打，而 Open VSX 同版本不可重发（见 ②）⇒ 灾难。
> - **判成功的两个真信号**：GitHub Release 已建且挂上正确 asset + Open VSX 公开 API `version` 翻到目标版本。二者为真即发布已成功，run 页面随后自会翻绿。
> - **Marketplace 页面有传播延迟**：发布后抓扩展页，正文可能仍是上一版 README（0.4.0 手动上传实证：页面仍写随包内核 `5.1.0`，而仓库 README 已是 `5.2.0`；服务端延迟，与上传方式无关）⇒ **不可据此判上传失败**。沿用惯例：**版本号以扩展页 Version History 为准，台账不写死版本快照**。

1. **① GitHub Release**：`host-release.yml` 已自动创建/更新 Release 并挂 `.vsix` asset。核对 Release 存在 + asset 名正确（`memora-vscode-<VER>.vsix`）+ **body 结构化齐全**——workflow 注入「随包内核代次 / sha256 / 字节数 / Marketplace 自动发布说明」四项（0.2.0 实证缺口：body 只剩 auto changelog 链接，「随包内核代次」这条对账信息在发布面丢失，只活在 CHANGELOG 里）。
   - 🔴 **重跑只覆盖 asset，不刷新 body**：`gh release upload --clobber` 只换文件，说明里的 sha256 / 字节数仍是上一轮构建值（0.15.1 实证：asset = `867cd66d…`，body 仍写首跑的 `fdb02668…`）。**上传步必须在「Release 已存在」分支同步刷新说明**（`gh release edit --notes-file`；`host-release.yml` 已补）。核对时若 body 的 sha256 ≠ 下载 asset 的实算值，按「说明过期」订正 body，**不要反过来怀疑资产**。
2. **② Open VSX**：✅ **已自动化（2026-10-26）**——`host-release.yml` 末尾两步已带（发布 + 回查），打 `vscode@*` tag 即发；前置（namespace ownership / 手动首发 0.2.0 / Trusted Publisher 登记）均已完成。核对 = 回查步断言 <https://open-vsx.org/api/zooique/memora-vscode> 的 `version` == 本次 tag 版本。
   - 🔴 **发布脚本对「版本已存在」幂等**：`already published` = 该出口**已成功**，不是失败。唯一实现 = `scripts/publish-open-vsx.mjs`（仅该文案视为成功，其余错误照旧非零退出），tag 发布与「仅补发」两条入口共用（0.15.1 实证：首跑 `No response ... 30000 ms` 但服务端已入库，重跑 `already published` 退 1 ⇒ 同 job 后续步骤被跳过）。
   - 🔴 **假红判读**：`ovsx` 日志里的「令牌将于 … 到期」只是提示；真失败看业务回复（`already published` / 连接超时）与回查 API 的 `version`，**不看日志中的提示行**。
   - 🔴 **发版前必须升 `hosts/memora-vscode/package.json` 的 version**：Open VSX 版本号**永久保留**（删除后仍保留），同版本不可重发 ⇒ 已发的 0.2.0 若重打 tag，门禁与 GitHub Release 都能过、**只有 Open VSX 那步红**。
   - 🔴 **Trusted Publisher 按 workflow 文件名匹配**（`host-release.yml`，非数字 ID）⇒ 本文件**不得改名**（改名须删掉 Open VSX 注册重来）。
3. **③ VS Code Marketplace**：✅ **已接入 Trusted Publishing（2026-11-16）**——后台策略 `host-release`（zooique / memora / host-release.yml，Active）已建，`host-release.yml` 末步 `vsce publish --oidc -i <同一过闸vsix>` 发同一产物；打 `vscode@*` tag 即自动发。原「定案保持手动」（2026-10-23）的依据「`--oidc` 未进稳定版 + 无策略注册 UI」已失效（VS Code 1.144 起官方支持，vsce ≥4.0.2）。
   - ⚠️ **OIDC 首发的分工**：Trusted Publishing 要求扩展在市场**已有 active 版本**才能走 OIDC ⇒ 首发只有两条路——先在市场手动发一次建立版本（0.2.0 即此形态），或先用其它渠道制造 active 版本。**首发失败先核策略三字段**（owner / repo / workflow 文件名逐字匹配）；兜底 = 手动上传**同一个 GitHub Release asset**（不本地重出包），两条路互不冲突，「仅补发」入口同样适用。CI 途径已从「首跑未验证」转为实测通过（2026-12-01 0.15.0 tag 首发 + 2026-12-02 0.15.1 经补发入口补投）。
   - 上传物 = **① 的同一个 GitHub Release asset**（下载后直接传），**不本地重出包**。
   - 🔴 **「上传物 = 同一 asset」禁按字节 sha256 判**（2026-11-01 实测证伪）：Marketplace 对上传包做**服务端重打包 + gzip 传输**，字节必然变（0.5.0：2,020,850 → 1,994,559；同源 0.4.0 同比例）⇒ sha256 比对**永远不等**，只会把判断带向「传错包」，而市场同版本不可覆盖（见 ② 的「同版本重发」坑）= 死路。**对账真源改为内容级**：两包各自解包后 `diff -r` 零差异 + 包内 `extension/package.json` 的 `name`/`version`/`publisher` 匹配；sha256 只用于 GitHub Release asset 自身完整性（workflow body 那项）。
4. **④ 市场展示面核对（不是只对版本号）** —— 0.4.0 实证缺口：版本号对，但扩展详情页的 **Changelog 标签是空的**，Resources 区**没有报问题入口**。版本号由 Marketplace 的 Version History 自己记，**必然可见**；展示面则全靠包内容物与 `package.json`，不会自愈。逐条扫：

   | 展示面 | 来源 | 核对法 |
   | --- | --- | --- |
   | Changelog 标签 | **包内 `changelog.md`**（不是仓库根 CHANGELOG） | `unzip -l <vsix> \| grep -i changelog` |
   | 详情页正文 | 包内 `readme.md` | `unzip -p <vsix> extension/readme.md \| head` |
   | Resources 四项 | `package.json` 的 `bugs` / `repository` / `homepage` / `license` | 人工一眼：**缺 `bugs` = 用户没有报问题入口** |
   | 分类 / 图标 | `package.json` 的 `categories` / `icon` | `categories` 只能用官方词表内的值（**词表内没有 `AI` / `Chat`**，见下） |

   - **Changelog 生成链真源**：`scripts/gen-changelog.mjs` 从根 `CHANGELOG.md` 抽标题带 `· 宿主` 的区 → 扩展根 `CHANGELOG.md`（**生成物，不入库**，真源永远只有根文件一份）→ `.vscodeignore` 的 `!CHANGELOG.md` 放行 → `vscode:prepublish` 与 `package` 两条路都会重建。
   - ⚠️ **vsce 会把 `CHANGELOG.md` / `README.md` 重命名成小写**（`changelog.md` / `readme.md`）写进 vsix，而 `vsce ls` 清单里仍是大写 —— **两处形态不同是正常的**，别据此判「没打进去」；包清单闸的白名单按大写写才对。
   - ⚠️ **vsce 还会对 markdown 做后处理**：把 `#204845` 这类 issue 引用自动转成指向仓库 issues 的链接（2026-10-30 实测：包内 60,415 字节 / 生成物 60,364 字节，行数同为 166，唯一差异是这一处自动链接）⇒ **包内文件与生成物字节不等是正常的**，别用 sha256 比对判「内容是否最新」，改看行数 / 首行 / 抽样段落。
   - **Changelog 标签只能随「含该文件的版本」出现**：已发布版本不可覆盖 ⇒ 空白标签无法补，只有后续版本才有（本条即 0.4.0 的既成事实）。
   - **宿主区最低到 0.2.0 为止是既定事实，不是漏抽**：0.1.0 宿主发版早于「`· 宿主` 区」格式，根 CHANGELOG 里没有该版宿主区；2026-10-30 拍板**不回填**（回填等于重造历史版本内容）。核对时别把「缺 0.1.0」当缺陷；此后每版各增一区，**数量会变，别拿数字核对**。
   - `categories` 官方词表：`Programming Languages` / `Snippets` / `Linters` / `Themes` / `Debuggers` / `Formatters` / `Keymaps` / `SCM Providers` / `Other` / `Extension Packs` / `Language Packs` / `Data Science` / `Machine Learning` / `Visualization` / `Notebooks` / `Education` / `Testing`。填词表外的值 = 市场侧报错或降级，别凭「AI 插件应该选 AI」想当然（本条 2026-10-30 查官方 manifest 文档确认）。

### Step 6：发版后订正
1. 将 Step 3 的「待上架」订正为「已发布」：`tasks/archive/<x.y.z>-host.md` 文件头 + **本步新补**主台账**版本索引**该版一行（tag 前该行**不存在**，Step 3 不得预加——`ledger:hygiene` ⑤「版本索引行 ⇔ git tag 存在」在 tag 前加行当场红；且上架时刻在 tag 前不存在，提前写只能靠猜）（归档文件不在 `files` 白名单，订正在 tag 之后不影响已发 `.vsix`）。
2. 核对三市场上架状态：GitHub Release（asset）/ Open VSX / VS Code Marketplace 均可见目标版本。
   - **Marketplace 侧按「可用时间」排序，别拿最慢的那个判失败**：① **vspackage 端点最早可用**——`/_apis/public/gallery/publishers/<publisher>/vsextensions/<name>/<ver>/vspackage`（VS Code 装扩展走的就是它）→ ② `extensionquery` 索引滞后约 2–5 分钟（0.5.0 实测：01:56–01:58 三度探测仍回 0.4.0，01:59:05Z 翻到 0.5.0）→ ③ 扩展列表页最慢（0.4.0 实证正文仍是上一版 README）。
   - 🔴 **先做中间层反证，再信那个 `200`**：本机加速代理会把该域名 DNS 改写到 `127.0.0.1`（响应头 `Server: FastGithub`，`--noproxy '*'` 也绕不过）⇒ 必须用**必然不存在的版本**（如 `0.9.9`）请求同一端点，只有它返回 `404` 才能证明端点是按版本真实应答、目标版本的 `200` 不是兜底缓存。
   - **台账写法**：外部服务状态是**时点快照**，不是终态——要么等稳定再写，要么写「观测时刻 + 待刷新后订正」。2026-11-01 反例：把「索引仍回 0.4.0」写进归档，3 分钟后就过期，白跑一次纯订正提交（本条是上文「判据纪律」块末条「台账不写死版本快照」的同族实证）。
3. `git show --stat` 核对本次提交文件归属 ↔ 标题（PowerShell 回显中文乱码是显示层，勿据此重提交；字节用 `git log -1 --format=%B | od -c` 校验）。
4. 🔴 **Marketplace 手动兜底上传完成后，回头订正归档里的「未执行」标记**（0.4.0 实证缺口；③ 已自动化后仅当兜底走手动时适用，且**大概率跨会话**——用户上传往往在发版次日）：
   - Step 6 第 1 条订正为「已发布」时，若 Marketplace 尚未上传，头标会留下一句「**未执行** = VS Code Marketplace 手动上传」。这是**一次性快照，不会自动跟进后续收口**；用户上传完成后须订正 `tasks/archive/<x.y.z>-host.md` 头标 + `tasks/archive/README.md` 归档表该行**两处**，补执行日期与「上传物 = 同一 asset、未本地重出包」。
   - **连带回扫上一版**：该标记从写下到被订正跨越整个发版周期，0.3.0 的同类标记自 2026-10-27 遗留到 2026-10-30 才暴露，且长期与本文件 H6 正文收据**自相矛盾**。订正本版时顺手 grep 前一版归档头 + 归档表，一并清掉同类遗留。
   - ⚠️ grep `未执行` 会命中大量无关语义（「尚未执行」「断言中断未执行」等）⇒ **逐条判语义，严禁批量替换**。
   - 订正提交同样必跑台账硬闸（命令与判据同上，不复制）。
5. 🔴 **「首装可用」类修复必须全新设备取证**：修复首装阻断（配对 / 冷启动 / 模型选择）的版本，验收证据只能来自**没装过上一版的电脑 + 手机**；在已装环境上升级只能证明「升级路径」，证明不了首装。取证不到 ⇒ 条目写「随本版发布，待全新设备复核」并留在主台账，**不得标 ✅ 归档**（`PAIRING-FIRST-RUN-BLOCK-1` 即此形态：代码随 0.15.1 / 手机 0.1.1 发出，真机取证未完成）。
6. **归档收据与 Release 说明对齐**：`tasks/archive/<x.y.z>-host.md` 里写的 asset sha256 / 字节数必须与 GitHub Release 实际资产一致（取 `gh release view <tag> --json assets` 实读）；body 里过期的 sha256 按 Step 5 ① 订正。归档、台账、Release 三处同一字段不一致 = 收据不可信。

## 已知坑（对抗式核查清单）
- 🔴 **内核未先行**：宿主 bundle 内联内核 dist，内核未发 npm 会在市场出现「依赖不存在的内核版本」（host-release.yml gate ② 拦，但 tag 前人工跑更省一次 CI 往返）。
- 🔴 **tag 格式**：`vscode@X.Y.Z`，非 `vX.Y.Z`（内核轴）、非 `memora@`（不触发任何链）。
- 🔴 **宿主 package.json 路径**：`hosts/memora-vscode/package.json`，别改根 `package.json`。
- 🔴 **CHANGELOG 双区**：宿主发版只动 `## [Unreleased] · 宿主` 区，内核区（`## [5.0.0] …`）不动。
- 🔴 **host-release.yml 不含 `verify:changelog` / `verify:publish-docs`** ⇒ 须人工跑/核对（内核有、宿主无，这是两链最易踩的差异）。
- 🔴 **Open VSX 与 VS Marketplace 的 Trusted Publishing 都绑定 workflow 文件名** ⇒ `host-release.yml` 不得改名（改名两边注册都要重来）。
- 🔴 **Windows 上 Bash 跑 git 写操作会污染索引**（曾致 `tasks/` 十余文件被误标删除）——归档/提交/打 tag 用 PowerShell 直接命令或 `node -e`，忌用 Bash 流。push 走 Bash `env -u NODE_OPTIONS git push`，**不设 `LEFTHOOK=0`**——pre-push 默认必须跑；确需绕行按 `memora-kernel-release-readiness` 提交环节的三件（用户显式授权并引原话 / 写明原因 / 补跑同一门禁并进收据）。
- 🔴 **push 分两次、顺序 main → tag**（0.13.0 实踩）：一次合并推 `git push origin main <tag>` 一旦被工具安全层 SIGTERM，远端 main 与 tag 同时未落，难以定位；先单独推 main 并用 `git ls-remote` 坐实 == 本地 HEAD，再单独推 tag。main 推送不触发 `host-release.yml`，tag 推送才是发版点。
- 🔴 **CI 冷 store 勿用 `--offline`**（0.2.0 首跑实证，run 39889566947）：根与宿主是两个独立 pnpm 工程（无 workspace），CI 只装了根依赖；宿主 lockfile 239 包中 ~187 个根没有（vsce/@vscode 系）⇒ 冷 store offline 解析必炸。workflow 安装步已定 `--frozen-lockfile`，**勿改回 `--offline`**；本地 store 已暖，本地跑 `--offline` 仍可。
- 🔴 **平台相关 API 的断言写 `runIf(平台)` 互斥孪生**（0.2.0 二跑实证，run 39890131524）：`path.relative` / findFiles `fsPath` 等语义随 OS 变，反斜杠形态只在 Windows 运行时出现，ubuntu 上喂 Windows 路径必错。win32 用例 `runIf(process.platform === 'win32')` + POSIX 孪生 `runIf(!win32)` 各跑真实形态——**不产生隐藏 skip**，任一平台都有在跑的用例。
- 🔴 **跨宿主契约测试的前置是 memora-mcp dist**：`crossHostLayout.test.ts` 加载 `hosts/memora-mcp/dist` 产物（非源码）且有 mtime 守卫。workflow 已带构建步（mcp 无 lockfile ⇒ `--no-frozen-lockfile`，mcp 出包补 lockfile 后收紧为 frozen）；本地新 clone 同样先 build mcp。
- 🔴 **归档白名单靠人肉编 ⇒ 漏扫是常态**（0.2.0 漏 45 条，欠账 `ARCH-DRAIN-1`；4.0.0 前的 copy 式归档在主台账留过无指针原文）。兜底 = Step 3 第 4 条的两道机检门，`local-ci` full 档会强制跑；任何计数以**当场重扫实测**为准，不采信清点快照（快照会算术不闭合 + 随台账编辑漂移）。
- 🔴 **归档迁移会把相对链接搬成死链**（0.15.0 实踩）：迁移脚本原样搬条目，在 `tasks/待完成任务.md` 里写对的 `../docs/...` 进了 `tasks/archive/` 后少一层 ⇒ 解析成 `tasks/docs/...`。`docs:links`（出货白名单）不报，`docs:links:repo`（pre-push full 才跑）当场红、push 被拦。**迁完必跑 `npm run docs:links:repo`，并把 `../` 补成 `../../`**；同一处若已有旧归档写法，按它对齐。
- 🔴 **发布链的「假红」有三类，别据此删 tag**：① `ovsx` 的「令牌将于 … 到期」是提示行，不是错误；② `already published` = 该出口已成功（`publish-open-vsx.mjs` 已按成功处理），不是失败；③ Actions run 状态 API 有快照延迟（见 Step 5 判据纪律）。真判据 = GitHub Release asset 存在 + Open VSX API `version` + Marketplace `vspackage` 端点（带不存在版本反证 `404`）。
- 🔴 **同一 tag 重跑不会刷新 Release 说明**：`--clobber` 只换资产，body 里的 sha256 / 字节数会停留在首跑构建值（0.15.1 实证）；上传步必须在「Release 已存在」分支同步 `gh release edit --notes-file`。
- 🔴 **判 CI 成败别信 run 状态 API**（快照延迟：`status` 恒 `in_progress` / `conclusion` 恒 `null`）⇒ 误判会诱导「删 tag 重打」，而 Open VSX 同版本不可重发 ⇒ 只能 bump 版本号。判据与传播延迟容忍见 **Step 5 判据纪律**。
- 🔴 **`.vscodeignore` 的 `*.md` 会静默吃掉市场展示文件**：CHANGELOG / SUPPORT 都落在 `*.md` 覆盖范围内，只放行 README 就会让 Changelog 标签空白。0.4.0 实测：vsix 根目录只有 `readme.md`；社区同族实证写着「Restored Changelog tab by re-including CHANGELOG.md in packaged VSIX」。**放行清单与 `verify-package-manifest.mjs` 的必需文件清单必须同源改**——改一处漏一处 = 静默缺失，且不报错。
- 🔴 **市场核对只对版本号 = 漏掉整个展示面**：版本号进 Version History 是 Marketplace 自己记的，必然绿；而 Changelog / Resources 链接来自包内容物与 `package.json`，**不会自愈**。Step 5 ④ 四项逐条过，别用「版本能搜到」代替「页面完整」。

## 发版节律（2026-12-01 内核 7.7.0 + 宿主 0.15.0 双发血训）

- 🔴 **秒级检查必须前置**：`docs:links:repo`、`verify-nls`、包清单负向断言、`ledger:hygiene` 这类「秒级 / 确定性 / 不依赖构建产物」的判据，归属 `fast` 档（pre-commit）；`full` 档内部顺序固定为「**秒级静态检查 → 重建产物 → 测试与变异验证**」。反例（本轮实踩）：收据里 9 处相对链接死链在 19 分钟的 full 尾端才爆，白等一轮。步骤归属真源 = `scripts/local-ci.mjs` 的 `presets` 数组，本文件不复述步骤清单。
- 🔴 **新增收据 / 归档文档，提交前先自检链接**：`npm run docs:links:repo`（全仓口径）。`docs:links` 只扫出货白名单，归档文件不在白名单里 ⇒ 它绿不代表没事。
- 🔴 **「快发」省的是本地那一轮 full，不是 pre-push 的 full**：pre-push 仍照跑 full 档（约 20 分钟）。别把「证据复用」在心理上当成「这次推送不跑」。复用判据只有两条：代码子树为空 + `kernelDistHash` 同代。
- 🔴 **文档先定稿，再跑 full**：收据要与 full 的 tree 对上，而补文档会改 tree ⇒ 顺序反了就得为「同树收据」补跑一轮。正确顺序 = 版本号 / CHANGELOG / 收据正文先定稿 → 跑 full → 只补收据字段。
- 🔴 **台账复查日不要排在同一天**：`ledger:hygiene` ⑭ 对过期复查日是硬闸，同一天堆积 = 发版前一天集中爆红（本轮两条 2026-11-30 到期即拦下 push）。登记观察项时按周错开。
- 🔴 **tag 推送不做全量复跑**：tag 指向的 commit 若已通过 full 且已作为 main 推上远端，tag 推送只做**轻量校验**——`git rev-parse <tag>^{commit}` == 已验证 commit、`git status --porcelain` 为空、`ls-remote` main == 本地 HEAD；三项成立即推，不再触发 full。反例（本轮实踩）：main 推完后推 tag 又跑了一轮 19 分钟，纯浪费；github 那端还因 GCM 无 TTY 挂死，最后用非交互 `--no-verify` 补推。
- 🔴 **多 push URL 的推送要盯第二个远端**：`origin` 配了 gitee + github 两个 push URL，gitee 成功不代表 github 成功——单独 `git ls-remote <url> <ref>` 逐地核，别只看命令整体退出码。

## 验收门槛
GitHub Release 存在 + body 含随包内核代次与 sha256（**sha256 / 字节数须与资产实算值一致**）+ Open VSX / VS Code Marketplace live 态正确 + 归档文件 `tasks/archive/<x.y.z>-host.md` 存在且 ✅ 项全迁、开放项留主台账 + 主台账指针齐全 + CHANGELOG 宿主区无「未发布」且引言注明随包内核代次 + README 内核行 = 本次内联内核版本 + 门禁全绿 = 完成。
> 「首装可用」类修复额外加一条：**全新设备（电脑 + 手机）首装取证**；取证不到只能记「随本版发布，待全新设备复核」，不算完成。

**外加市场展示面**（0.4.0 缺口的补丁，缺一不算完成）：`.vsix` 内含 `readme.md` **与 `changelog.md`**（`unzip -l` 实证）+ 市场页 Changelog 标签有正文、Resources 区有 Issues 链接（`bugs`）+ 分类在官方词表内。

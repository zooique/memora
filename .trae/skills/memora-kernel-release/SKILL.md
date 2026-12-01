---
name: memora-kernel-release
description: "内核（@zooique/memora）npm 发版的端到端执行流程：Step 0 前置闸（发版前质量审查：审上一内核 tag→HEAD 的 git 区间 + 未提交改动，按 SSOT / 自然生长 / 不带伤 修完放行，再跑就绪度核查）→ 发版前文档对齐（CHANGELOG 日期 + 随包文档去发布态陈述）→ 版本号三方核对 → 台账归档 → 打 tag 触发 release.yml（OIDC 免令牌暂存发布 + 本人 2FA 审批）→ 发版后订正。触发场景：用户说『发内核版 / 走发版流程 / 内核 X.Y.Z 发版 / 内核发布』，或 memora-kernel-release-readiness 确认就绪后要执行发布动作时。"
agent_created: true
---

# 内核发版执行（memora-kernel-release）

> 把 `@zooique/memora` 内核从「就绪」推到「已发布 npm」的端到端执行流程。
> 与 `memora-kernel-release-readiness`（发布前就绪度核查）互补：readiness 管「能不能发」，本技能管「怎么发」。
> 与 `memora-host-release` 互补：本技能管内核 npm 发版（tag `vX.Y.Z`），那个管宿主 marketplace 发版（tag `vscode@X.Y.Z`）；双轴互不复用 workflow（ADR-033）。
> 设计依据：tarball 不可变 + 已发布版本不可重发 ⇒ **tag 是发布动作的唯一不可逆点**；文档/版本/归档须在 tag 前定稿。

## 头号铁律（违反即永久瑕疵）

**tag 是不可逆点，一切须在打 `git tag vX.Y.Z` 前定稿并提交到该 tag 指向的 commit。**
- npm tarball 不可变、已发布版本不可重发。5.0.0 实证：CHANGELOG 标题漏改「未发布」、`待发布` 陈述进随包文档，都随第一版 tarball **永久带伤**（台账 `RELEASE-CHLOG-DATE-1` / `RELEASE-DOCS-STATE-1`）。
- 故：CHANGELOG 日期/内容、随包文档去发布态陈述、版本号、台账归档 —— **全部在 tag 之前提交**。tag 触发 `release.yml` 从该 commit 构建，构建产物即上架物。

## tag 格式真源（已订正；ADR-033 决策 2 偏离注释）

- **内核 tag = `vX.Y.Z`**（如 `v5.0.0`）。内核 `release.yml` 触发条件 = `v[0-9]*`（`v` 后必须紧跟数字，与宿主 `vscode@*` 互斥）。
- ✅ 内核 tag 一律用 `vX.Y.Z`。ADR-033 决策 2 原案写 `memora@X.Y.Z`，已于 2026-10-23 订正为 `vX.Y.Z`（详见 ADR-033 决策 2「偏离原案」注释）；`memora-kernel-release-readiness` 技能末尾「发布动作链」亦同步订正。**`memora@` 不会触发发布链（静默不发版）**，勿再用。
- 宿主 tag = `vscode@X.Y.Z`（另一条 workflow，勿混）。

## 五步法（Step 0 是前置闸，不属五步）

> **顺序不可换：先审、再修、后验。** 审查与修复会改代码，任何在修复前跑的门禁都必须重跑 ⇒ 质量审查（0.1）必须排在就绪度核查（0.2）之前。
> 若已先按 readiness 结论进入本流程：0.1 仍须先做——审查产生的修复会作废旧的 readiness 结论，修复后由 0.2 重跑拿新收据。

### Step 0：前置闸（0.1 质量审查 → 0.2 就绪核查 → 0.3 放行判定）

#### Step 0.1：发版前质量审查（闸前闸）
> 判据、产出模板、阻断条件 = `references/pre-release-audit.md`（**内核 / 宿主共用一份**，勿另抄）。本技能只列内核轴的调用形式。

1. **取范围**（PowerShell，`;` 连接；`--match` 必须带，否则 `git describe` 可能取到更近的宿主 tag）：
   ```powershell
   $prev = git describe --tags --abbrev=0 --match 'v[0-9]*'
   git log ($prev + '..HEAD') --oneline --stat
   git status --porcelain; git diff --stat; git diff --cached --stat
   git rev-parse --short HEAD; git rev-list --count ($prev + '..HEAD')
   ```
2. **按三原则审**：SSOT / 自然生长 / 不带伤——判据见 `references/pre-release-audit.md` §2，四条实证错判见 §2.4。
3. **修 + 落账**：用户可见修复进 CHANGELOG 对应版本区（发版时由 Step 1 折叠日期）；缺陷 / 未收敛项进台账（规则交 `memora-ledger-governance`，本技能不复制）。
4. **复核**：每条修复跑受影响面定向验证，原始输出进收据；**门禁 / 测试 / 契约的全量证据由 0.2 的 readiness 输出提供——本节不列第二份命令清单**。
5. **阻断**（判据 §4）：命中即停在 0.1 报告（已定性 / 已排除 / 待拍板）；**不得进入 Step 1，更不得 `git tag vX.Y.Z` / stage publish**。

#### Step 0.2：确认就绪（前置，不重复 readiness）

调用 `memora-kernel-release-readiness` 完成发布前核查：门禁全绿、宿主 dist 同代、测试零失败、变异验证通过、包清单核对。未过就绪度不动本流程。

**五项验收 → 证据映射（判据 → 命令 → 出处 → 通过标准）**
> 🔴 命令**本体**只在 readiness（`memora-kernel-release-readiness`「执行顺序」1–8 步 + 铁律三 / 四 / 五），本表只给**单条入口 + 判据 + 出处指针**——把 8 步链抄进来 = 第二份命令清单，两份必漂移（判据 = `single-truth-source-mindset.md` §「清单 / 命令 / 步数双写」）。

| 验收项 | 判据 | 命令（单条入口） | 命令出处 | 通过标准 |
| --- | --- | --- | --- | --- |
| 门禁全绿 | full 档全部步骤 exit=0 | `npm run ci:local -- --preset=full` | 步骤定义真源 = `scripts/local-ci.mjs`；readiness「铁律一补」段 | 汇总行 `失败 0 · 告警 0`；步数取运行时自报（**禁写死**） |
| 宿主 dist 同代 | 宿主 bundle 内联的内核 dist 与内核 `src` 同代 | `node scripts/verify-dist-contract.mjs` | readiness「执行顺序」第 6 步 +「铁律一」 | 内核 dist ↔ src 项数一致、零孤儿零缺失；宿主 `hash` 与内核同值 |
| 测试零失败 | 内核 + 宿主全量 0 失败；有红先按假红四步法定性 | full 档内含（同「门禁全绿」单入口） | readiness「铁律五」 | 两边均 `0 failed`；判假红须给 `AssertionError = 0` 证据 |
| 变异验证 | 新增 / 修改护栏后：临时改坏 → 仅该护栏转红 → 恢复后全绿 | 无单条命令：按被测文件手工改坏 + 跑该测试文件 + 恢复（步骤见出处） | readiness「铁律四」四步法 | 变异期仅目标用例红；恢复后 `includes('<变异文本>') === false` |
| 包清单核对 | 实际打进包的内容 ↔ `package.json#files` 逐项对账 | `npm pack --dry-run` | readiness「铁律三」 | 无越界、关键产物（`dist` / `README` / `LICENSE` / 随包 `docs`）齐全、`files` 未临时扩容 |

**full 档覆盖 vs 必须单跑**：第 1 / 2 / 3 项由 full 档覆盖（含 `verify:dist-contract` 与内核 / 宿主测试）；第 4 项（变异验证）与第 5 项（包清单）**full 档不覆盖，必须单跑**。

**随包文档两道门（本步首次取证据 → Step 2 文档改动后复跑）**
```powershell
# RELEASE_DATE 必设：不设时脚本打印「未处于发版模式，跳过日期校验」并 exit 0 ⇒ 等于没校验
$env:RELEASE_DATE = 'YYYY-MM-DD'; npm run verify:changelog; npm run verify:publish-docs
```
- 判据 / 命令本体：`scripts/verify-changelog-version.mjs` / `scripts/verify-publish-docs.mjs`（二者**不在** `local-ci`，只在 `release.yml` 与手工预检里跑）；通过标准 = 两条 `exit=0`。
- 🔴 **`verify:changelog` 裸跑 = 空转（实测）**：脚本在既无 `RELEASE=1` 又无 `RELEASE_DATE` 时打印 `⏭️ [changelog-version] 未处于发版模式，跳过日期校验` 并 `process.exit(0)`（`scripts/verify-changelog-version.mjs` 头注释已声明该「发版模式闸」）。故必须显式给 `RELEASE_DATE`（CI 流水线里等价于 `RELEASE=1` + 发布日）；收据里引用裸跑的 `exit=0` = 把「没校验」记成「通过」。
- **时序唯一口径（避免两处各写一套）**：这两道门**跟着文档改动走**——Step 0.2 首次跑，使 0.3 收据「门禁」字段有值；Step 1 若改了 `CHANGELOG.md` / 随包 md，0.2 的结果即失效，Step 2 **必须重跑**。两处跑的是同两条命令、同一判据，不构成两套时序：**「何时跑」在本节定义，readiness 只留命令本体与通过标准**。

#### Step 0.3：放行判定（进 Step 1 / 进 Step 4 的两道判据）
- **进 Step 1（文档对齐）**：① 问题清单无未处置项；② 每条修复已提交且定向验证转绿；③ CHANGELOG + 台账落账完成；④ 审查端点与「端点后记账提交清单」符合判据（→ `references/pre-release-audit.md` §1.3 / §4，本节不复述）；⑤ 收据已按 §3.4 落盘（判据 = §4）。缺任一 ⇒ 停在 0.3 报告，不得进入 Step 1。
- **进 Step 4（打 tag）的追加条件**：放行总收据的 §3.4 字段齐全且全绿——值一律取 0.2 的原始输出，**不得转述**；未齐不得打 tag。
- **收据落盘（本步必做，不许只活在回报里）**：写入 `tasks/archive/<X.Y.Z>-kernel.md` 文件头——文件不存在则按 `references/pre-release-audit.md` §3.4 骨架预建（状态标「待上架」，含 `---` 分隔行），并把 0.2 的各字段原始输出填入该节。读者 = 同轮 Step 4（tag 前唯一凭据）/ Step 5（订正为已发布）/ 下一轮 Step 0.1（追溯遗留项）。
  - 文件已预建 ⇒ Step 3 归档**必须** `--append`（不带会对已存在文件整体覆盖，收据会被毁）。
- 本轴不可逆点 = 已 published 不可重发（staged 可 Reject 后重打同 tag）⇒ 阻断最晚必须落在 tag 前。

### Step 1：对齐发版文档到最新版（必须在 tag 前提交）
1. **CHANGELOG.md**：目标版本标题须为 `## [X.Y.Z] · YYYY-MM-DD`（合法日历日期，落在发布日 ±1 天窗口）。删除开发期合法存在的「未发布」「Unreleased」字样（仅该版本区，历史区不动）。
2. **随包文档去发布态陈述**：`files` 白名单内任何 md（含 `docs/memora-api-reference.md` / `docs/memora-接入指南.md`）不得写「最新已发布为 X」「Y 待发布」类发布态**值**。改法 = 指向真源：「最新已发布版本以 npm registry 为准（`npm view @zooique/memora dist-tags.latest`），不在包内复述」。
   - ⚠️ 解释段里**不要引用反例**（如「v5.0.0 待发布」会被 `verify-publish-docs` 命中误伤）——解释出包，只落台账。
   - CHANGELOG 历史区保留，不走此闸。
3. `git` 提交文档改动。

### Step 2：核对版本号（三方一致 + 本地预检）
- **判号（SEMVER-GATE-1）**：版本号由「改动形态 → 版本号」判据决定，真源 =
  [`references/pre-release-audit.md`](./references/pre-release-audit.md) §2.5（本技能不复制表格）。
  取证对**已发布包**，不对工作树；**结论写进 CHANGELOG 该条 + 台账该条**；判出 breaking 却按
  minor / patch 发 = **例外**，例外三项（承担方 + 举证 / CHANGELOG 写法 / 台账 `版本例外` 行）
  缺一即本步不放行。
- **三方一致**：`package.json` `version` = CHANGELOG 标题版本 = 即将推送的 tag `vX.Y.Z`。
- **本地预检**（`format:check` / typecheck / lint / test 已含 `local-ci` full，此处前置跑是为省一次 CI 往返；两道随包文档门的**时序**见 0.2，本步只是复跑）：
  - `$env:RELEASE_DATE = 'YYYY-MM-DD'; npm run verify:changelog`（`scripts/verify-changelog-version.mjs`：标题须含合法日期 + 发布日窗口）——**Step 1 改过 CHANGELOG 后必重跑**；漏设 `RELEASE_DATE` 时本闸打印「未处于发版模式，跳过日期校验」并 exit 0（空转，`§3.5` 记「完全空转」态）
  - `npm run verify:publish-docs`（`scripts/verify-publish-docs.mjs`：随包 md 无发布态陈述）——**Step 1 改过随包 md 后必重跑**
  - `npm run format:check`（prettier）
  - 另跑 `npm run typecheck` / `npm run lint` / `npm test` 兜底（虽 local-ci 会跑，tag 前确认省一次 CI 往返）。
- 🔴 **预检退出码禁接管道取**：Bash 里 `npm run format:check | tail` 拿到的是 `tail` 的退出码（5.2.0 实证：`FMT_EXIT=0` 假绿、真实 EXIT=1，拦路的是宿主文件格式伤——带伤打 tag 必被 release.yml 治理门（含 `format:check`）打红）。写法 = 重定向到文件后 `echo $?`。
- 任一项失败 ⇒ 修完重跑，勿带伤打 tag。
- **证据复用（不是免检）**：判据与必跑清单见 `../memora-host-release/SKILL.md`「Step 2 · 证据复用」一节——本轴复用条件 = **代码子树无改动**（`git diff --stat <全绿记录 commit>..HEAD -- src` 为空；内核轴无宿主 `kernelDistHash`，故不适用该子判据）；可复用 typecheck / 单测 / 变异验证，**不可复用**本步的 `verify:changelog`（带 `RELEASE_DATE`）/ `verify:publish-docs` / `npm pack --dry-run` 与 `docs:links` / `ledger:hygiene`。措辞纪律同该节：证据复用 ≠ 免检。

### Step 3：归档台账（必须在 tag 前提交，状态标「待上架」）
> **规则与执行细节见 `memora-ledger-governance` 技能**（坐标纪律 / 状态字典 / 三道台账门的跑法）；本技能**不复制第二份**。
> 规则真源 = `tasks/archive/README.md` 七条纪律。`references/archive-discipline.md` **已于 2026-10-27 删除**——它的纪律 7 与真源**字面相反**（真源：不再逐条留指针；旧件：原位置留一行指针），git 历史可查，勿从历史版本转抄。
>
> 以下只列**本时点特有的约束**：

1. 确认 `tasks/archive/<X.Y.Z>-kernel.md` 已由 Step 0.3 预建（含审查收据与 `---` 分隔行）；**不存在 = 0.3 漏写**，先回到 0.3 补收据再归档。迁入主台账**该版已关闭项**——口径对齐 `tasks/archive/README.md` 纪律 3 真源：**✅ 销项 / ❌ 证伪关闭 / 全案闭合**三类都迁（开放 / 观察 / 明确不做项留主台账）；条目 **ID 沿用不改**（防跨文档引用断裂）。⚠️ 清点只盯 ✅ 必漏：`ledger:hygiene` ⑧ 会抓「落态早于发版线且无归档副本」的**任何**落态条目，含 ❌ 证伪关闭（5.3.0 实证：`ASK-PENDINGASK-CLEAR-1` 证伪回滚条目 Step 5 时被 ⑧ 当场打红，靠 `--append` 补批迁入）。
2. 归档文件头确认仍为 **「待上架」**（Step 0.3 已标；Step 5 再订正为「已发布」）。
3. **提交前必跑台账硬闸**（命令 / 判据 / 数量一律以 `memora-ledger-governance` 闸门表为准，本技能不复制、不写死数量）。
4. 机械搬运用 `.trae/skills/memora-kernel-release/scripts/archive-kernel-release.mjs --version X.Y.Z --ids ID1,ID2,... --dry-run` 预览、核对逐字节无损后再 `--apply`；文件已由 Step 0.3 预建 ⇒ **一律加 `--append`**（不带会对已存在文件整体覆盖，收据与既有归档一起被毁）。脚本**整块移出、不逐条留指针**（归元纪律 7；块边界连续空行压 1 行）。
5. 🔴 **tag 前先做轴归属扫查（错置条目归位）**：主台账内核轴里若滞留宿主面 / 仓库文档面条目，**须在 tag 前搬回对应轴**。**判据真源 = `references/pre-release-audit.md` §1.2「按闸的扫描目标定轴，不按放置目录定轴」**：闸扫 `hosts/**` ⇒ 宿主轴；闸扫 `src/**` ⇒ 内核轴；同一脚本两面都扫 ⇒ **双轴并列、两面各判**。⚠️ 根 `scripts/` 只是存放位置，**不构成内核轴证据**；`hosts/` 里的文件也可能被内核闸扫到——按「文件在 `hosts/` 或根 `scripts/`」判轴必漏判（2026-11-04 订正，本条旧口径已废）。否则 tag 一打，内核轴发版线生效，`ledger:hygiene` ⑧（落态早于发版线且无归档副本）在 Step 5 补索引行时**当场硬红**，被迫在发版窗口中途做结构手术（5.2.0 实证：`CHATVIEW-SLIM-1` / `IMG-12` / `IMG-13` 三条被 ⑧ 强制归位）。
6. 🔴 **同批新增的批注 / 收据小标题须带语义后缀**：多条注记若逐字相同，`ledger:hygiene` ⑩（跨条目逐字克隆）当场红（5.2.0 实证：三条归位注记同文 ×3 被打红）。
7. 🔴 **ID 白名单靠人肉编 ⇒ 漏扫是常态**（0.2.0 漏 45 条 / 5.0.0 收口无指针 22 条，均欠账 `ARCH-DRAIN-1`）。兜底已改为上面第 3 条的机检门；**计数以当场重扫实测为准，不采信任何清点快照**（快照自身算术不闭合，且随台账编辑漂移）。

8. 🔴 **发版区间 commit ↔ archive 条目完整性人工核对（专防「从未登记」漏账盲区）**：`ledger:fold` 只核「已登记 ID 的消失 ⇒ archive 须有副本」、`ledger:hygiene` 只查「已登记得对不对」，**两者都不验证「commit 是否都登记了 ID」的完整性**——对「从未在主台账登记过」的 commit，归档脚本（只迁既有 ID）必然漏迁，且任何现闸门都抓不到，这是双门守卫的结构性盲区。**执行时机**：第 4 条归档脚本 `--dry-run` 预览、确认逐字节无损之后，`--apply` 提交之前。
   - **做法**：`git log <prev-tag>..HEAD --oneline`（prev-tag = 上一个已发内核版，如 `v5.1.0`）列出发版期全部 commit，逐笔确认每笔都对应主台账顶层 ID 或 archive 条目。
   - **面归属先定、再逐笔核对（防「只数 commit 不数文件」）**：面路径表**与轴判据同源** = `references/pre-release-audit.md` §1.2（扫 `hosts/**` ⇒ 宿主轴 / 扫 `src/**` ⇒ 内核轴 / 两面都扫 ⇒ 双轴各判），**不得另造第二张面表**。先跑两行命令拿两个视角，交叉核对「文件落在 A 面、条目登记在 B 轴」的错配：
     - `git log <prev-tag>..HEAD --name-only --format='--- %h %s'`（逐笔带文件）
     - `git diff <prev-tag>..HEAD --stat`（按目录汇总）
   - ⚠️ 判读只看**实际改动文件**，不看 commit 标题措辞——标题写「宿主」也可能动了内核文件（反之亦然）。
   - **重点防区**：仓库级工程基建 commit（`scripts/` / `package.json` 非版本号改动 / CI 配置 / `.trae/` 技能脚本）最易漏登——它们不对应业务功能条目、常被忽视；此类改动须确认已有 `GATE-*` / `CI-*` / 技能类 ID 覆盖，否则补登后再归档。
   - **实证**：5.2.0 发版后暴露 `b05aa124`（双门升硬闸）、`16ac90d4`（决策指针落注释）两笔随版发布却从未登记、归档漏载，发版后才以 `LEDGER-GATE-1` / `DEC-PTR-1` 补登 truth-source。

### Step 4.0：tag 前四项硬判据（缺一不得打 tag）
> **为何单列**：推 tag 时 pre-push 的 `gate-full` 被 lefthook 判 `no matching push files` **直接 skip**（0.8.0 上架实证：日志 `gate-full (skip)`）⇒ **被 tag 的 commit 从未被本地全量门禁跑过**。下列四项是该缺口的替代证据，逐项附原始命令输出，**禁转述**。
1. **commit 在分支上**：`git branch --contains HEAD` 的输出里有 `*` 行（= 当前分支包含它；`--show-current` 不能与该选项组合，实测 exit 129）；`git rev-list --count '@{u}..HEAD'` = 0（tag 目标不是本地独有提交）。
2. **该 commit 的 full 是绿的**：full 实跑的汇总行原文 + `exit=0`，且**实跑时刻的 `git rev-parse HEAD` 等于**将要 tag 的 commit（收据头即打印 `head=` / `tree=`，见 `local-ci` 输出首行「收据：preset=full head=… tree=… dirty=…」）。
3. **tree 与 full 记录一致**：`git status --porcelain` 在 tag 前只剩收据 / 归档类文档写入；`git rev-parse HEAD^{tree}` 与 full 收据里的 `tree=` 相同（差异只允许落在收据文件，且须在该次 full 之后写入）。
4. **tag 目标 = 本次审查端点**：`git rev-parse HEAD` = 收据「审查端点」字段（`references/pre-release-audit.md` §1.3）；端点后有代码类提交 ⇒ 先补审再打。
- 任一项给不出原始输出 ⇒ 写「未查实」并停在 Step 4；**不得用「CI 会替我跑」替代**（CI 不跑 `ledger:*` 与本机差异面，且本机绿 ≠ CI 绿）。

### Step 4：发版（打 tag 触发流水线）
1. 确认 Step 1–3 全部已提交到当前 HEAD。
2. `git tag -a vX.Y.Z -F <msgfile> && git push origin main vX.Y.Z`（中文 tag 信息经 Write 工具写 UTF-8 msgfile 避开 shell 引号坑；**单次命令同时推 main + tag**，origin 双 URL 一次同步两远端）。
   - ⚠️ 仓库 origin 双推 gitee+github，GitHub 收到 tag 触发 `release.yml`；gitee 端无对应 workflow，不重复发。
   - 数字带口径：`git rev-parse vX.Y.Z` 返回 **annotated tag object** 的 sha（**非** commit）；查 tag 指向哪个 commit 用 `git rev-parse 'vX.Y.Z^{commit}'`。
3. 流水线（`release.yml`，详见 `references/release-gates.md`）：校验 tag↔version → `verify:changelog` → `verify:publish-docs` → 治理门（`--preset=governance`，含 `format:check`）→ typecheck → lint → 串行 test → build → `npx npm@latest stage publish`（**OIDC 免令牌暂存**）。
4. **本人 2FA 审批**：登录 npmjs.com → Staged Packages → Approve（硬前提：npm 账号已启用 2FA；Trusted Publisher 已登记 `release.yml`）。
   - ⚠️ 不要在 npm 勾「允许 npm 发布」= 跳过审批直接上架（供应链风险）；本流程走 staged + 2FA 拦截。

### Step 5：发版后订正（2FA Approve 上架后做）
1. 确认 `npm view @zooique/memora version` = `X.Y.Z`、`dist-tags.latest` = `X.Y.Z`。
2. 三处「待上架→已发布」订正 + 两表补行（**只能在 tag 后做**——`ledger:hygiene` ⑤「版本索引行 ⇔ git tag 存在」与 ⑦「版本索引 ↔ archive/README.md 归档表文件名集合双向相等」两闸在 tag 前预加**当场红**，5.2.0 实证）：
   - `tasks/archive/<X.Y.Z>-kernel.md` 文件头：待上架 → 已发布（附 tag 指向 commit 短哈希 + 上架时刻；**收据值一律取第 1 条 `npm view` 实查结果**——version / `dist-tags.latest` / `time` 的上架时刻，勿凭口头「已上架」转写）；
   - 主台账**版本索引**表**补该版一行**（日期口径真源 = `tasks/待完成任务.md` 版本索引段「2026-11-11 统一 · 全仓按 tag 日」，本处不复述；上架时刻只进该版归档文件，不进本表）；
   - `tasks/archive/README.md` 归档表**补该版一行**（迁移 ID 清单 + 留守项）。
3. `git show --stat` 核对本次提交文件归属 ↔ 标题（PowerShell 回显中文乱码是显示层，勿据此重提交；字节用 `git log -1 --format=%B | od -c` 校验）。
4. 若需重发同版本：已 staged 版本**不可再 stage**（npm 规则），须先在 npm 网页 Reject 排队中的版本，再重打同 tag 到修复 commit。

## 已知坑（对抗式核查清单）
- 🔴 **Windows 上 Bash 跑 git 写操作会污染索引**（曾致 `tasks/` 十余文件被误标删除）——归档/提交/打 tag 用 PowerShell 直接命令或 `node -e`，忌用 Bash 流。
- 🔴 **`memora@` 漂移**（见上）：内核 tag 用 `vX.Y.Z`，勿照抄 ADR-033 / readiness 技能旧写法。
- 🔴 **已 staged 不可再 stage**：重发同版本前必须 npm 网页 Reject。
- `npx` 子进程无 bash 环境 EXIT=127——发布脚本宁可 `node -e`。
- 宿主更新要锁定 bundle 内核版本 + `verify:dist-contract` 同代（内核先行、宿主跟进；宿主发版走 `host-release.yml`）。
- 🔴 **归档白名单靠人肉编 ⇒ 漏扫是常态**（0.2.0 漏 45 条 / 5.0.0 收口无指针 22 条，欠账 `ARCH-DRAIN-1`）。兜底 = Step 3 第 3 条的两道机检门，`local-ci` full 档会强制跑；任何计数以**当场重扫实测**为准，不采信清点快照（快照会算术不闭合 + 随台账编辑漂移）。

## 发版节律（2026-12-01 双发血训 · 与宿主轴共用）

细则与反例见 `../memora-host-release/SKILL.md` 的「发版节律」一节（同一套节律，两轴共用，本文件不复制正文）。内核轴额外记三条：

- **文档先定稿再跑 full**：版本号 / CHANGELOG / 收据正文定稿 → 跑 full → 只补收据字段；顺序反了就得为「同树收据」补跑一轮（本轮回跑过一次）。
- **tag 推送不复跑 full**：`git rev-parse <tag>^{commit}` == 已通过 full 且已推上远端的那笔 commit、工作树干净、`ls-remote` main == 本地 HEAD —— 三项成立直接推 tag。
- **`git push origin main` 有两个 push URL**（gitee + github）：逐地 `git ls-remote` 核，别只看命令总退出码。

## 验收门槛
`npm latest = X.Y.Z` + 归档文件存在且 ✅ 项全迁、开放项留主台账 + 版本索引与 archive/README 归档表两行齐备 + 文档无发布态陈述 + 门禁全绿 = 完成。

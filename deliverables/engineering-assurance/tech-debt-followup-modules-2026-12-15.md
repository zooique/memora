# memora 注释剪枝后续任务 · 模块化分工与技术债评估

**日期**：2026-12-15
**工作流**：工作流 5（技术债评估）
**参与成员**：Cody（代码审查师）/ Archi（系统架构师）/ Tessa（测试专家）/ Rex（SRE 工程师）/ Docu（技术文档师）
**主理人**：甄宇航（Zhen）· 工程督导

---

## 📌 TL;DR（执行摘要）

- 整体结论：后续工作可切成 6 个模块并行研究、串行写盘；**四批注释订正（B14–B17）内容已基本可复核，但按台账复核口径，本机同 git 身份下一批都不能升 ✅**——卡点是「谁复核」，不是「测没测」。
- 严重度分布：🔴严重 2 项 / 🟠高 4 项 / 🟡中 3 项 / 🟢低 1 项。
- 阻塞 / 非阻塞：复核升格被用户拍板阻塞；推送被用户「不推送」指令阻塞；其余均为非阻塞、可立即排期。
- 最大意外：`sessionViewLoader.test.ts` 里「两口径恒等」的**论证前提已被 ADR-044 推翻**（roundIds 现含 pending 轮），结论仍对但理由错了——纯注释订正、优先级最高。

---

## 🎯 核心结论卡片

| 项目 | 内容 |
|------|------|
| 整体评级 | 🟡 有条件通过（内容正确、流程未闭环） |
| 阻塞项数量 | 2（复核升格需第二机/第二身份；推送需用户授权） |
| 关键行动项 | 8 条（按 `Priority = (Impact + Risk) × (6 - Effort)` 排序） |
| 建议下一步 | 先做两处高性价比注释订正（SESSION-MSGCOUNT-1 过期理由 + 测试占位符真 bug），再补完 B17 剩余两文件；推送保持不动，复核保持「待独立复核」。 |

---

## 📋 债务清单 + 优先级

评分口径：Impact / Risk / Effort 各 1–5（Effort 越大工作量越高），`Priority = (Impact + Risk) × (6 - Effort)`。

| # | 债务项 | Impact | Risk | Effort | Priority | 严重度 | 来源 |
|---|--------|--------|------|--------|----------|--------|------|
| 1 | `SESSION-MSGCOUNT-1` 测试注释「两口径恒等」的**理由**被 ADR-044 推翻（roundIds 含 pending 轮，两口径正在分叉）；附测试名「读路径现场派生」与实现不符 | 4 | 4 | 1 | **40** | 🔴 | Archi |
| 2 | `settingsPanelSearchEngines.test.ts` 一处 `{n}` 插值丢占位符，语义与生产相反（真 bug） | 4 | 4 | 2 | **32** | 🔴 | Docu / Archi |
| 3 | 台账两处 ahead 快照（`=3` 已漂到 4）未标落笔 HEAD；台账笔 `c0ec1ad6` 待下一笔回填 | 2 | 3 | 1 | **25** | 🟠 | Docu |
| 4 | §六 9 项待拍板中 3 项**早已拍板但台账没回写**（两线制 / 手机远程 §17 八条 / KILLTREE 归档） | 3 | 2 | 1 | **25** | 🟠 | Archi |
| 5 | B17 剩余两文件 `fmtTokens` / `scrollToBottom` 未做；整批处于「部分完成」，易被误结清 | 3 | 3 | 2 | **24** | 🟠 | Tessa / Cody |
| 6 | HEAD `c0ec1ad6` 上无 full 档收据（上次干净树 full 在旧 HEAD，16.1 分钟 / 32 步） | 4 | 4 | 3 | **24** | 🟠 | Rex |
| 7 | B14/B15/B16/B17 四批卡在「待独立复核」，无第二机/第二身份可核证据 | 5 | 4 | 4 | **18** | 🟡 | Cody |
| 8 | `chatPanel` 内部批次代号无归属批次（无信息价值、无触发） | 1 | 1 | 4 | **4** | 🟢 | Docu / Archi |

**成员冲突仲裁（主理人裁定，不两边都写）**：

- Docu 主张 §七 三项挂账全部升 📌；Archi 主张剔除「39 处统一抽取」与「identityTranslate 补直测」。裁定：只保留 `settingsPanelSearchEngines.test.ts` **一处丢占位符真 bug** 升 📌；「39 处统一抽取」属对称性增强（复杂度守恒 + D6 触发驱动）剔除；identityTranslate 零直测不等于 bug，保持观察、不补测试。`helpers/README.md` 漏列 `fmtMonthDay` 属假事实，搭 B17 剩余批次顺手改，不单开。
- 理由：第一性原理——「测试文件多」不是问题，「测试语义与生产相反」才是问题。只修根因，不动症状面。

---

## 🔍 模块依赖与并行性

```mermaid
flowchart LR
  M3["M3 拍板归一<br/>3项回写+4项待拍"]
  M2["M2 B17补完<br/>fmtTokens/scrollToBottom"]
  M1["M1 复核升格<br/>需第二机/第二身份"]
  M4["M4 挂账治理<br/>占位符bug+README"]
  M5["M5 推送门禁<br/>HEAD无full收据"]

  M3 --> M2
  M3 --> M4
  M2 -->|补完才谈整批| M1
  M1 -.-> M5
  M4 --> M5
```

- **可并行**：M1 / M3 / M4 的只读分析可与任意写盘线并行；多批只读复核可合并进一条只读线。
- **必须串行**：写盘（M2/M4 都改台账）须错开 turn，否则撞 `index.lock`；推送 M5 是收尾节点，依赖写盘完成 + 门禁绿。
- **硬上限**：全仓单一 git 身份 + 单工作区 ⇒ 当前环境无法产生真正的「复核方 ≠ 写盘方」。异 turn 复核 PASS ≠ 独立复核；能否升 ✅ 由复核方按 `tasks/待完成任务.md` 头部口径裁定。

---

## 🧪 测试覆盖与验证策略（Tessa）

- `fmtTokens` 有直测（`helpers/__tests__/fmtTokens.test.ts`，约 12 断言，覆盖 K/M/千分位/1024K/非法兜底/precision）。
- `scrollToBottom` 直测在 `webview/__tests__/scrollToBottom.test.ts`（**不在 helpers 目录**），只覆盖 `followIfPinned` + `trackScroll`；`scrollToBottom` / `forceScrollToBottom` / `jumpToBottom` 的 rAF 与同步契约由 `chatView.test.ts` 覆盖，**chatView 必须隔离单跑**，避免并行超时假红。
- 两文件维持**抽查档两线制**，不升必排：`STICKY_THRESHOLD=48` 命中阈值信号但属纯 UI 手势且有单测锁定，沿 B16「toast 8s/2.5s 命中但成立不升档」先例。
- **异靶标变异设计**（复核方执行，禁复用写盘方 transpile 收据）：
  - 靶标 A：`git show <写盘笔>` 逐 hunk 审计 + `git diff --word-diff` 过滤注释——红=越界改代码，绿=写盘边界守住。
  - 靶标 B：`TOKENS_PER_K` 1000→1024 跑 `fmtTokens.test.ts`——红=测试真锁住 ×1000，绿=断言无守卫。
  - 靶标 C：`STICKY_THRESHOLD` 48→700 跑 `scrollToBottom.test.ts`——红=48 被测试锁定（48→200 不敏感，必须跨界）。
  - 靶标 D：`jumpToBottom` 包进 `requestAnimationFrame` 跑 `chatView.test.ts`——红=同步契约被坐实。

---

## 🚦 推送 Go/No-Go（Rex）

- **现状**：HEAD=`c0ec1ad6`，ahead=4，工作区干净；4 笔只动 3 个文件（两处纯注释 + 台账），内核 `src/dist/scripts/package.json/lefthook.yml` 零改动；代号戳 `verify-kernel-generation.mjs` exit 0。
- **pre-push 实况**：`lefthook.yml` 只有一条 `gate-full`。full 默认 32 步（31 required + 1 warn `ledger:receipt`），上次干净树 full 在旧 HEAD `d9d88625`，967.1s ≈ 16.1 分钟（297 文件 / 4275 用例）。
- **不绕闸正解**：A（推荐）不带 `LEFTHOOK=0`，让钩子真实跑 full（`Bash` 用 `env -u NODE_OPTIONS`；PowerShell 设 `LEFTHOOK_BIN` 指向 windows 二进制）；B 先手动跑等价 full 拿干净收据再推——`lefthook.yml` 里「推送绕过 full」是 2026-10-21 的省算力设计，可作设计陈述，不能当「不验证就推」的借口。
- **必须绿**：clean 树 / HEAD 一致 / full exit 0 且收据 `head=dirty=steps` 匹配 / 代号戳绿 / 无并发门禁抢锁（exit 2 就等，不杀锁强推）/ 推后双远端 ref 均等于本地 HEAD。
- **回滚**：单 remote 双 URL ⇒ `git push origin main` 一次写两端。禁改写历史、禁 force；用 `git revert --no-edit c0ec1ad6 650f0c27 15e9673b 4450f775` 生成新提交再正常推。一端成功一端失败时重跑同一 push（对已更新端是幂等 no-op）。

---

## ✅ 行动清单（按优先级排序）

| # | 行动 | 负责角色 | 紧急度 | 预期完成 |
|---|------|---------|--------|---------|
| 1 | 订正 `sessionViewLoader.test.ts` 中「两口径恒等」的过期理由（改指 ADR-044「建轮即登记」、分叉点是 pending 轮），并把 `chatPanelHistory.test.ts` 用例名「读路径现场派生」改为「取缓存计数（已有 meta）」；**不改行为** | 写盘方（新 turn） | P0 | 下一写盘批次 |
| 2 | 修复 `settingsPanelSearchEngines.test.ts` 丢占位符处，使替身语义与生产一致；不顺手统一其余 39 处 | 写盘方（新 turn） | P0 | 下一写盘批次 |
| 3 | 回填台账笔 `c0ec1ad6` 提交号；给两处 ahead 快照标落笔 HEAD；把 §六 3 项已拍板未回写项订正 | Docu / 写盘方 | P1 | 下一次台账笔 |
| 4 | 补完 B17 两文件 `fmtTokens`/`scrollToBottom`（抽查两线制，F8/S5 两处疑点最小限定或判定不改），顺带搭车补 `helpers/README.md` 的 `fmtMonthDay` | Tessa 排雷 → 写盘方 | P1 | 下一写盘批次 |
| 5 | 用户拍板 4 项：中途推送 vs 收口 / 是否 squash（建议不）/ 墓碑注释口径 / 历史计数保留否；另 Marketplace 手动传 vsix 需用户执行 | 用户 | P1 | 用户定 |
| 6 | 用户指定独立复核方或改写真源口径；在此之前四批维持「待独立复核」，不自贴 ✅ | 用户 + Cody | P2 | 阻塞解除后 |
| 7 | 若用户授权推送：先确认 clean + 代号戳绿，再不带 `LEFTHOOK=0` 跑 full（约 16 分钟），推后核对双远端 ref | Rex / 写盘方 | P2 | 授权后 |
| 8 | `chatPanel` 内部批次代号无归属批次 → 🗄 封存（触发条件：下次真改该文件时 grep 命中再唤醒） | Docu | P3 | 下一次台账治理 |

---

## ⚠️ 待完善 / 已知局限

- 本报告全部结论基于**只读分析**，5 位成员均未改文件、未提交、未推送；执行动作需另开写盘 turn。
- 「两口径正在分叉」的判定来自 ADR-044 与 `messageHistory.ts` 现行实现；真实用户是否被「N 条」误导**未有证据**，故推荐维持口径 A、只做注释订正，不动行为。
- full 档耗时 16.1 分钟为旧 HEAD 的历史值，新 HEAD 上未实测；实际推送前必须重跑取新收据。
- origin 的 `fetch` 只覆盖 Gitee，GitHub 镜像漂移在 `git status` 里看不见，须显式 `git ls-remote` 核对。
- 独立复核的充分条件（第二机 / 第二 git 身份）在本仓均不满足；第二检出目录按头部字面仍属「本机同 git 身份」，只能作辅助线索，不能单独升格。

---

## 📚 数据来源 & 成员产出索引

- **Cody（代码审查师）**：四批复核就绪表、升格独立性判定、各批最小证据集与异靶标变异点、风险排序（B15 最高、B17 次高）。
- **Archi（系统架构师）**：9 项拍板三分类、SESSION-MSGCOUNT-1 双口径分析与 ADR-044 发现、模块依赖图、D6 剔除清单。
- **Tessa（测试专家）**：`fmtTokens` / `scrollToBottom` 逐条事实断言取证表、测试落点、4 个异靶标变异设计、抽查档不升档结论。
- **Rex（SRE 工程师）**：4 笔提交差异审计、pre-push full 实况、Go/No-Go 清单、`LEFTHOOK=0` 口径判断、回滚方案。
- **Docu（技术文档师）**：台账一致性审计、B15 混合提交如实留账核对、ahead 快照 drift、挂账升档/封存建议。
- **真源**：`F:/zooique/memora/.trae/documents/注释线进度-托管注释剪枝-20261113.md`、`tasks/待完成任务.md`（头部复核口径）、`.trae/skills/memora-comment-audit/SKILL.md`、`lefthook.yml`、`package.json`、`src/agent/messageHistory.ts`、`src/memory/inMemorySessionStore.ts`、`hosts/memora-vscode/src/extension/host/sessionStore.ts`。
- **基线**：HEAD=`c0ec1ad6`，工作区干净，`origin/main..HEAD=4`，单一 git 身份 `zooique <641689744@qq.com>`。

---

## 🔧 同轮排雷订正（SSOT 自然生长 + 不带伤 · 2026-12-15）

> 本节由主理人在报告落盘后**同轮**复核写入。**与上表冲突时以本节为准**——上表是只读分析的时点快照，本节是回源后的裁定时点。结论已拆入唯一台账 `tasks/待完成任务.md`，本节只记「哪些原推荐被推翻」，不再充当状态真源。

| 原结论 | 回源裁定 | 处置 |
|---|---|---|
| 行动 2「丢占位符真 bug」P0 | ❌ **误判**。替身 `?? ''` 写法至少 5 处（非「一处」），生产 `validateCustomEngines` 所有带 `{0}` 的调用都传实参，无参数缺失路径、无断言受影响 | 剔除，不立项；注释线进度台账 §七第 1 项消解 |
| 行动 1「改指 ADR-044」 | ⚠️ **修法带伤**：复制真源推导链 = 把已漂移过一次的事实再登记第二份 | 改为符号引用 `registerRoundInSession` + 最小结论，另立 `AUDIT-STALE-REASON-1` |
| 行动 5「4 项待拍板」 | ❌ 原 §六 9 项中 6 项已有真源 / 已拍板 / 事实消解，再问即开第二决策点 | 归一为仅 2 项仍需人；台账不重复问 |
| 行动 3「ahead 快照标落笔 HEAD」 | ⚠️ 只缓解漂移不消除；`git rev-list --count` 随时可查 | 不写死数字，只留决策状态「未推送」 |
| — | 🆕 `helpers/README.md` 的 `cardList` 条目仍写两面板（B16 已按代码改真三方），第二真源已漂 | 并入 `COMMENT-SLIM-B17-REMAIN-1` 完成判据 |

**保留不变**：四批订正内容本机基本可复核，但本机同 git 身份无人可升 ✅；HEAD 无 full 收据、推送待授权——两条维持原状，不因排雷松动。

> 本报告由工程保障团队 AI 协作生成，关键决策请由人类工程负责人复核。

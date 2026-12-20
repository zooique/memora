---
alwaysApply: false
description: 宿主运行时数据迁至用户目录（~/.memora/projects/<项目键>/）：项目 .memora 只留配置与资产；项目键 = 规范路径摘要；旧数据一次性迁移（staging → 整体改名 → 写 meta → 删旧）；内核 memoraDir = 宿主注入 dataDir；MCP 同算法跟随
---

# ADR-051 · 运行时数据迁至用户目录（按项目键隔离）

> **状态**：✅ 已接受
> **日期**：2026-12-20 用户拍板（"可以搬过去……按推荐思路推进落地"）
> **修订**：ADR-041 §决策 1 中「记忆库固定为 `<工作区>/.memora/memories.db`」的**位置条款**由本 ADR 取代；
> ADR-041 的其余条款（只读宿主不建库/不回退 JSON、契约测试作判据、缺失三态诊断、宿主集合按目录发现）**继续有效**
> **相关**：ADR-011（项目 `.memora` = 项目配置，用户级目录 = 用户数据）、ADR-002（内核不感知数据目录布局）、ADR-041、ADR-MCP-001

## 背景

旧布局把会话、轮次、记忆库、附件、工具卸载输出全部写在 `<工作区>/.memora/`：

1. **泄漏面在用户仓库里**：只靠仓库自身 `.gitignore` 挡；宿主无任何 `git check-ignore` 防护，
   用户项目一次 `git add -A` 就会把对话、附件、记忆（乃至手填的 `config.json` apiKey）提交上去；
2. **数据与项目目录绑死**：移动 / 删除 / 重新 clone / 第二 worktree ⇒ 记忆丢失或成孤儿；
   落在同步盘还会破坏 SQLite WAL 与 `.pid` 锁；
3. **与 ADR-011 原始三层相反**：项目 `.memora` 本意是项目配置（rules/skills，可随项目版本控制），
   运行时数据本应在用户级目录。

## 决策

1. **两处落点分离**（`hosts/memora-vscode/src/extension/host/projectDataDir.ts` 唯一计算点）：
   - **项目配置目录** `<工作区>/.memora/`：只留 `config.json`、`skills/`、`role-packs/` 等项目级配置与资产；
   - **项目运行时数据目录** `<用户数据根>/projects/<项目键>/`：记忆库、会话、轮次、附件、卸载输出、
     工作投影、dispatch 台账、版本锚点、`.lock` 与 `meta.json`。
   - 用户数据根 = `$MEMORA_HOME`（测试隔离 / 多配置隔离可重定向）否则 `~/.memora`。
2. **项目键 = `<目录名前缀>-<sha256(规范路径)前12位>`**。规范路径 = `resolve` →（存在则 `realpathSync.native`）
   → 统一 `/` → Windows 整体小写。不用有损编码（`/`→`-` 会撞名）；键在创建时确定，项目移动/改名视为新项目。
3. **旧数据一次性迁移**（`projectDataMigration.ts`，`ensureProjectDataDir`）：
   - 白名单只迁运行时条目，配置与未知条目原地不动；`.lock` 不迁；
   - 先 `cpSync` 到目标盘 staging → 整体改名进目标 → 写 `meta.json`（记录 `migratedFrom`）→ 最后删旧条目；
     任一步失败抛错、旧数据原样保留；**失败时宁可不激活，也不带着空的新库遮蔽旧数据**；
   - 幂等：目标已有运行时条目 ⇒ 不覆盖、不合并、warn 跳过；仅当 `meta.migratedFrom` 指向本项目时补删旧残留；
   - 旧数据来源目录由 `resolveLegacyRuntimeDataDir` 单点给出：普通项目 = `<工作区>/.memora`；
     **无工作区窗口 = `<用户数据根>/.memora`**（旧版 `homedir()` 兜底再拼一次 `.memora`，
     实际落点 `~/.memora/.memora`；新兜底根换成 `<根>/no-workspace` 后不能照普通项目取源，
     否则这部分存量永远认不到）；
   - 调用点：`extension.ts` 激活期（所有存储 `load()` 之前）与 `assemble.ts`（演示区/独立装配）。
4. **内核不再拼 `<project>/.memora`**：`ProjectManager` 的 `memoraDir` = 宿主注入的 `dataDir`
   （输出卸载 `outputs/`、`work-projections.json`、`.lock` 随之落到项目数据目录）。
   这把 ADR-002「内核不感知数据目录布局」从口号落成事实。
5. **只读宿主同算法跟随**：`hosts/memora-mcp/src/projectDataDir.ts` 复刻同一算法；库缺失诊断增第 ① 态
   「旧位置 `<工作区>/.memora/memories.db` 还在 ⇒ 用新版插件打开该项目一次完成迁移」。
6. **信任根**：`SecurityGuard` 的 `memoraDir` / `agentDataDir` 均指向项目数据目录（用户目录下），
   卸载输出仍可被 `read_file` 回读；无工作区兜底改为 `~/.memora/no-workspace` 专用空目录
   （只作伪项目根与信任根，**不把整个 home 放行**）。

## 判据（可红）

- `hosts/memora-vscode/src/__tests__/crossHostLayout.test.ts`：两宿主同路径、库落在
  `<根>/projects/<键>/memories.db` 且不在工作区内、不同项目隔离、同一路径写法归一；
- `hosts/memora-vscode/src/extension/host/__tests__/projectDataDir.test.ts`：布局 / 键 / 规范化 / 符号链接 / 附件；
- `hosts/memora-vscode/src/extension/host/__tests__/projectDataMigration.test.ts`：迁移 / 幂等 / 双份不覆盖 /
  补删残留 / 失败不丢数据；
- `src/memory/__tests__/projectManager.test.ts`：`ctx.memoraDir` 与 `.lock` 跟随注入的 `dataDir`、项目内不产生 `.lock`；
- `dataDirLiteralGuard.test.ts`：宿主生产代码 `.memora` 字面量仍只允许在 `projectDataDir.ts`。

## 为什么不做 / 边界

- **不带来跨项目记忆**：按项目分目录只解决「数据放哪」；跨项目用户画像需另设用户级作用域，是产品决策。
- **不迁 `skills/` / `role-packs/` / `config.json`**：它们是项目配置与资产，随项目版本控制是特性不是缺陷。
- **不合并新旧两份数据**：目标已有数据时保留原样并告警，交由人工核对（静默合并 = 两个真源）。
- **旧版插件读不到新目录的数据**：降级回旧版前需把 `projects/<键>/` 运行时条目拷回 `.memora/`（未做自动回迁，
  写进台账为已知缺口）。

## 何时回顾

- 出现「跨项目记忆」产品诉求（需另设用户级作用域时）；
- 需要支持多机同步或团队共享项目记忆（用户目录按机器隔离，本 ADR 不解决同步）。
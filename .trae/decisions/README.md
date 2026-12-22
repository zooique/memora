---
alwaysApply: false
description: Memora 关键决策年轮
---

# ADR 索引 · Memora 关键决策年轮

> **创建日期**：2026-06-02 **播种批次**：模式 A v1 **范围**：内核 + 插件宿主（memora-vscode）

---

## 索引

| ID                                          | 标题                                                      | 状态      | 类别   |
| ------------------------------------------- | --------------------------------------------------------- | --------- | ------ |
| [ADR-001](./ADR-001-runtime-stack.md)       | 选用 Node.js 22 LTS + TypeScript 5 + ESM 作为运行时栈     | ✅ 已接受 | 运行时 |
| [ADR-002](./ADR-002-storage-layer.md)       | 存储层抽象：IMemoryStorage 接口 + 可插拔实现 | ✅ 已接受 | 数据层 |
| [ADR-003](./ADR-003-llm-adapter.md)         | LLM 适配层使用 OpenAI Chat Completions 兼容协议           | ✅ 已接受 | 集成层 |
| [ADR-004](./ADR-004-memory-unification.md)  | 记忆统一为"source 开放字符串"基元驱动模型                  | ✅ 已接受 | 架构   |
| ADR-005                                      | （序号保留，未使用）                                      | —        | —      |
| [ADR-006](./ADR-006-security-model.md)      | 安全采用两级权限 + 工具白名单 + 路径白名单                | ✅ 已接受 | 安全   |
| [ADR-007](./ADR-007-testing-strategy.md)    | 测试使用 Vitest + MSW（Mock LLM）                         | ✅ 已接受 | 质量   |
| [ADR-008](./ADR-008-directory-structure.md) | 目录结构按"职责分层"而非"按类型分层"                      | ✅ 已接受 | 工程   |
| [ADR-010](./ADR-010-agent-facade.md)        | Agent 门面类（宿主项目接入入口）                          | ✅ 已接受 | 架构   |
| [ADR-011](./ADR-011-multi-project.md)       | 多项目并发（ProjectManager + 锁文件）                     | ✅ 已接受 | 架构   |
| [ADR-015](./ADR-015-archive-mode.md)        | Agent 归档模式二态控制（full / manual，insights-only 已随洞察层移除收敛，GAP-2 已落地 2026-07-03）   | ✅ 已接受 | 架构   |
| [ADR-016](./ADR-016-vector-store-interface.md) | 向量存储接口化（IVectorStore + JsonVectorStore）       | ❌ 已废弃（2026-09-18 B0 收编，序号不再复用） | 数据层 |
| [ADR-017](./ADR-017-natural-growth-redefinition.md) | 自然生长原则重新定义：分层适用（架构先行 + 枝叶 2 次提取） | ✅ 已接受 | 工程 |
| [ADR-017-web-search](./ADR-017-web-search-module.md) | Web 搜索模块（IWebSearchProvider 接口 + FetchWebSearchProvider，条件暴露给 LLM） | ✅ 已接受 | 集成层 |
| [ADR-018](./ADR-018-css-scoping-convention.md) | CSS 作用域规范：面板前缀 + BEM + 单一真理源（消除 BARE 类跨面板污染） | ✅ 已接受 | 前端 |
| [ADR-021](./ADR-021-memory-conflict-supersede-write-path.md) | 记忆冲突消解（写路径取代检测）与闭环透明契约 | ✅ 已接受 | 架构 |
| [ADR-022](./ADR-022-context-trust-boundary-and-agent-evals.md) | 上下文信任边界与 Agent 行为评估视角 | ✅ 已接受 | 架构 |
| [ADR-023](./ADR-023-context-cost-injection-defense-loop-convergence.md) | 上下文成本重构、即时注入防御与最小闭环收敛 | ✅ 已接受 | 架构 |
| [ADR-024](./ADR-024-session-title-layer.md) | 会话标题层：身份与展示标题解耦，首轮闭环自动命名 + 手动改名透传 | ✅ 已接受 | 架构 |
| [ADR-025](./ADR-025-memory-role-pack-boundary.md) | 记忆系统 × 角色包边界收敛：设定记忆归角色包，记忆库 = round-summary 摘要单轨，会话级摘要归 SessionMeta | ✅ 已接受 | 架构 |
| [ADR-027](./ADR-027-process-event-log.md) | 过程事件日志 + 重放重建（Round.processEvents 单文件内聚 + 展示层 process_event 单形态 + currentRoundMeta 身份单源） | ✅ 已接受 | 架构 |
| [ADR-028](./ADR-028-role-pack-manual-switch-teams-meeting.md) | 角色包体系：手动切换 + 组（组长+组员）+ 小组会议（任务表应用，内核零会议代码） | ✅ 已接受 | 架构 |
| [ADR-029](./ADR-029-context-window-resolution-host-injection.md) | 上下文窗口解析归宿主注入（内核只消费不解析，resolveContextWindow 单一公式，角色包不声明绝对 token 配额） | ✅ 已接受 | 架构 |
| [ADR-030](./ADR-030-context-occupancy-input-indicator.md) | 输入区上下文占用指示器（内核算、宿主传、webview 渲，输入区常驻比例条 + hover 明细） | ✅ 已接受 | 架构 |
| [ADR-031](./ADR-031-tool-read-ledger-account-vs-occupancy.md) | 工具读取台账：账本与占用解耦（判据只记「发生过」，结构化台账 + 拦截三分支 + 压缩摘要替代 + 失败硬闸，CTX-1b 定案） | ✅ 已接受 | 架构 |
| [ADR-032](./ADR-032-gate-ownership-loop.md) | 门禁所有权闭环（本地钩子接管闸门：分层 fast/full + 步骤单一定义 + 收据；补 `host:build` 与 `verify:dist-contract`，**不承诺强制**） | ✅ 已接受 | 工程 |
| [ADR-033](./ADR-033-dual-version-line-and-tag-scheme.md) | 双包双版本线与发布 tag 规范（内核 npm / 扩展 marketplace 各自独立 semver；tag 内核 `vX.Y.Z` / 宿主 `vscode@x.y.z` 两轴互斥防撞车（2026-10-23 订正，原 `memora@` 不触发发布链），存量裸 v tag 冻结；宿主定位第一方参考宿主；不引发布管理工具） | ✅ 已接受 | 工程 |
| [ADR-034](./ADR-034-plan-item-boundary-emit-timing.md) | 任务项边界产出时机前移（plan_item_boundary 产于迭代开始、LLM 调用之前——边界语义「以下内容属于该任务项」决定先于所罩内容；顺序契约与装配时序分叉一并定案） | ✅ 已接受 | 架构 |
| [ADR-035](./ADR-035-max-tokens-intersection-adjudication.md) | 输出上限裁决收口（maxTokens 生效值 = min(per-LLM, 角色包 outputLimit) 单点裁决；0-哨兵装配层过滤；取证面记生效值不记配置快照；内核不设上限校验） | ✅ 已接受 | 架构 |
| [ADR-036](./ADR-036-background-task-lifecycle-boundary.md) | 后台命令任务双生命周期边界（turn 终态脱管不杀 + 回流跨 turn 留存；Agent 实例终态 killAllRunning 真杀；主动终止单点不回调 listener；诚实边界仅覆盖正常退出） | ✅ 已接受 | 架构 |
| [ADR-037](./ADR-037-dock-morphology-constitution.md) | 底部状态形态宪法：动/静分离抽屉化四条（决策贴输入区+留痕 / 状态不自己消失 / 常驻的是入口 / 抽屉不自动弹）+ 唯一折叠轴 + 入口常驻判据 | ✅ 已接受 | 前端 |
| [ADR-038](./ADR-038-tool-outcome-three-state-contract.md) | 工具结果三值契约（status ok/failed/blocked 判据面唯一真源 + B5 文本判据桥物理删除 + B4 blocked 不计失败口径 + blockedReason 穷尽登记） | ✅ 已接受 | 架构 |
| [ADR-039](./ADR-039-public-export-surface-admission.md) | 公共导出面挂面判据（宿主消费 OR 文档承诺两条准入 + 收编≠删除 + 守卫四向机器化对账 · REL-3.1） | ✅ 已接受 | 工程 |
| [ADR-040](./ADR-040-script-run-security-three-forms.md) | 脚本运行三形态与安全防线（技能/临时/项目三形态统一执行单元 + 暴露/边界/执行三层防线 + confirmScriptRun 统一确认闸：owner 默认放行审计、guest 恒确认、confirmScripts 单开关约束全脚本；沙箱与 classifier 不进内核） | ✅ 已接受 | 安全 |
| [ADR-041](./ADR-041-host-data-layout-contract.md) | 宿主数据布局契约（写宿主定义 `.memora/memories.db`、只读宿主跟随且不建库/不回退 JSON；一致性判据 = 跨宿主契约测试而非文档；库缺失 `FILE_NOT_FOUND` 三态诊断；门禁宿主集合按目录发现） | ✅ 已接受（位置条款由 ADR-051 修订） | 数据层 |
| [ADR-042](./ADR-042-package-surface-localization.md) | package 面本地化（原生 `package.nls*` 两文件：默认英文 + `zh-cn`；语言真源 = VS Code 显示语言，不设 `memora.language`；键命名契约 + 七条机检判据含射程下限；本切片只做元数据面，运行时 UI 不在范围 = 半本地化边界如实登记） | ✅ 已接受 | 前端 |
| [ADR-043](./ADR-043-ask-batch-identity-kernel-single-source.md) | ask 批次题身份内核单源（题身份真源 = `ask_user` 工具调用 id，内核挂起即下发、宿主纯消费不自造；去重从「时序巧合」升级为「身份保证」；分三刀落地，第一刀内核产出保持回退兼容） | ✅ 已接受 | 架构 |
| [ADR-044](./ADR-044-turn-existence-decoupled-from-settlement.md) | 轮的存在性与收场解耦：建轮即入会话（存在性由创建决定、不由收场决定）；中断三路统一收场；超时保底去相位化；GC 孤儿判据换轴，`refCount` 只表达引用不再兼职孤儿标记 | ✅ 已落地（四刀全部完成） | 架构 |
| [ADR-045](./ADR-045-readonly-mode-single-gate.md) | 工作区只读模式：`toolReadonly` 单一总闸（默认未定义 = 全开 + 三层取最严 + 执行判据唯一落点 `applyPrechecks`；任务表也禁；宿主开关 = 运行时 override 不落盘） | ✅ 已接受（实现待排期） | 安全 |
| [ADR-046](./ADR-046-permission-surface-convergence.md) | 角色包权限面收敛：能力声明不用工具名禁用表、能力小标不按钮化、入口收敛为一枚 pill + popover（三态语义全链修复；暴露面 ≠ 安全边界） | ✅ 已接受（实现待排期） | 安全 |
| [ADR-047](./ADR-047-ask-dock-single-input-slot.md) | 输入区单槽：ask 提问出消息流、底部输入框就地改派为作答代理、活动入口改「有事才现」 | 🟡 形态条款被 ADR-050 取代（位置红线仍有效） | 前端 |
| [ADR-048](./ADR-048-stop-is-absolute.md) | 停止是唯一硬出口：按 controller 判定（不信任 streaming 标记）+ 无相位不静默（归位 + 明确告知）+ 3s 看门狗强制收场 + 强制收场后流尾去重；用户中断不再误报超时 | ✅ 已落地 | 前端 |
| [ADR-049](./ADR-049-status-entry-on-context-ring.md) | 状态入口迁到上下文占用环：环可见时它是唯一入口（透明命中面 + 角标 +N/未读点），chip 退为兜底；hover=占用明细、click=状态抽屉分工写进 hover 卡片提示行；角标不染环色；折叠轴与判据不变 | ✅ 已落地 | 前端 |
| [ADR-050](./ADR-050-ask-dock-inline-with-composer.md) | 提问区与输入卡同体：`#askDock` 进 `#inputWrap` 内部（无自有盒子，一条分隔线）、提交只走输入框发送键、选项=预填（消掉 chosenOption 平行状态）、× 按题退场、多题才有极窄的「提交已答」收尾 | ✅ 已落地 | 前端 |
| [ADR-051](./ADR-051-runtime-data-in-user-dir.md) | 运行时数据迁至用户目录 `<根>/projects/<项目键>/`：项目 `.memora` 只留配置与资产；项目键 = 规范路径摘要；旧数据 staging→改名→meta→删旧一次性迁移；内核 `memoraDir` = 注入的 `dataDir`；MCP 同算法跟随 | ✅ 已落地 | 架构/宿主 |
| [ADR-052](./ADR-052-user-data-reset-three-scopes.md) | 用户数据清理三范围（配置凭据 / 项目会话与记忆 / 全清）：`projects/<键>/` 下会话记忆归类为用户级数据（翻案 ADR-051 归类条款，位置条款不动）；范围真源复用迁移白名单 `listRuntimeEntries`；全清用根目录端点而非按钮编排（根删除 ≠ 全清：VS Code 侧四通道仍要跑）；句柄前置 + 失败即如实带出 | ✅ 已接受（数据层已落，UI 批次待落） | 数据层 |

### 插件宿主（VC 系列）

| ID                                                  | 标题                                              | 状态      | 类别   |
| --------------------------------------------------- | ------------------------------------------------- | --------- | ------ |
| [ADR-VC-001](./ADR-VC-001-vscode-plugin-host.md)   | VS Code 插件作为 memora 内核宿主 | ✅ 已接受 | 形态   |

### 服务端宿主（MCP 系列）

| ID                                                          | 标题                                                        | 状态      | 类别   |
| ----------------------------------------------------------- | ----------------------------------------------------------- | --------- | ------ |
| [ADR-MCP-001](./ADR-MCP-001-mcp-server-host.md)            | MCP 服务器作为 memora 内核宿主（第三个部署面，面向**其他 agent** 消费记忆）：SSOT 委托边界（检索/解析/取代判据全归内核）+ 只读切片 + stdio 传输 | ✅ 已接受 | 形态   |

> **跳号说明**：ADR-005（内核）序号保留未使用（初始设计被 ADR-004 合并）；ADR-009/012/013/014/019/020/026 已删除（零消费或已废弃/替代，git 历史可溯）；ADR-017-web-search 为**历史补录遗留**（2026-07-30 回溯补录时误用 017 子号命名——017 序号唯一对应 [natural-growth-redefinition](./ADR-017-natural-growth-redefinition.md)，web-search 序号保持现状不重编，序号是历史稳定标识，**不再新增子号**）；ADR-VC 系列为插件宿主（VS Code）专用前缀、**ADR-MCP 系列为服务端宿主（MCP 服务器）专用前缀**，两者均与内核序号互不占用（**每个宿主一个前缀**，先例为 ADR-VC-001，服从同一「物理同仓 + file: 依赖 + git 可拆」工程组织，发布面则不同：VC 发 Marketplace、MCP 发 npm）。
>
> **深度剪枝（2026-08-19）**：删除 ADR-009（专注模式，零消费）与 ADR-012（领域切换，已废弃）。序号保持空缺不重用——编号是历史的稳定标识，废弃即让位，避免序号错乱。
>
> **精灵宿主独立（2026-08-21）**：ADR-SP 系列（精灵宿主决策，SP-001~008/015~018）随精灵独立仓库开发，已从本仓库 decisions 移除并归档至精灵仓库。本仓库决策年轮仅保留内核 + 插件宿主（memora-vscode，第一宿主）。
>
> **年轮修剪（2026-09-04）**：删除 ADR-013（零外部引用，实现代码已移除）、ADR-014（已废弃，被 ADR-021 写取代检测取代）、ADR-019（精灵宿主 CSS 分组，精灵移出）、ADR-020（精灵宿主错误体系，精灵移出）、ADR-026（已被 ADR-028 替代）。ADR-018 保留更新（CSS 三层模型被 vscode 宿主继承消费），去精灵宿主死链并加宿主迁移注记。

---

## 类别分布

| 类别   | 数量 | ADR 列表             |
| ------ | ---- | -------------------- |
| 运行时 | 1    | ADR-001 |
| 数据层 | 3    | ADR-002, ADR-016, ADR-041 |
| 集成层 | 2    | ADR-003, ADR-017-web-search |
| 架构   | 20   | ADR-004, ADR-010~011, ADR-015, ADR-021~025, ADR-027~031, ADR-034~036, ADR-038, ADR-043~044 |
| 安全   | 4    | ADR-006, ADR-040, ADR-045~046 |
| 质量   | 1    | ADR-007 |
| 工程   | 5    | ADR-008, ADR-017, ADR-032, ADR-033, ADR-039 |
| 前端   | 6    | ADR-018, ADR-037, ADR-047~050 |
| 形态   | 1    | ADR-VC-001 |

---

## ADR 模板

```markdown
# ADR-{NNN} · {标题}

> **状态**：✅ 已接受 / 🚧 草案 / ❌ 已废弃 / 🔄 替代 {被替代的 ADR}
> **日期**：YYYY-MM-DD **播种批次**：{批次名} **来源**：{项目决策表 §X
> / 设计文档 §X}

## 背景

{问题描述}

## 决策

{选择内容}

## 理由

{为什么这么选}

## 替代方案

| 方案    | 放弃原因 |
| ------- | -------- |
| {方案1} | {原因1}  |
| {方案2} | {原因2}  |

## 影响

{对项目其他部分的影响}

## 何时回顾

{什么情况下需要重新评估}
```

---

## 追溯链

```
(历史设计文档已归档：创意设计单页纸.md → 核心矛盾 + 主要任务)
  ↓
(历史设计文档已归档：土壤分析报告.md → 环境 + 约束)
  ↓
(历史设计文档已归档：项目决策表.md → 具体技术选型)
  ↓
.trae/decisions/          →  关键决策的不可逆约束（ADR）
  ↓
.trae/rules/              →  编码规范与架构约束
  ↓
src/                      →  代码实现
```

**任何代码改动违反 ADR 时，必须先更新 ADR 状态（改为 🚧 草案 → 重新评估）**。

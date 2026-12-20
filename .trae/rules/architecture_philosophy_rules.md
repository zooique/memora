---
alwaysApply: false
description: 架构哲学原则（12 条：摘要即记忆（memory-as-summary）、永久性分级、冷热分离、模型分工、领域无关、增量召回、降级优先、自然遗忘、专注模式、单 Agent 模型（一个 Agent = 一个项目）、角色包插卡、可观测性边界；附 UI/UX 维度 Annex：Agent 信任设计 §13）
---

# 架构哲学原则（精简版）

> 本文件只留**现生效的可执行铁律**；演进历史、示意图、哲学铺陈已删。设计推导见 `docs/architecture/` 与 ADR。

## 1. 摘要即记忆（memory-as-summary）

记忆只有单一轨道——**对话记忆 = round-summary**（每轮问答闭环一条摘要；会话级摘要归会话记录存储 SessionMeta，不进记忆库）。**设定**（persona/rule/skill）是角色包内容，归角色包管理，不属记忆库（ADR-025）。

- 设定记忆**唯一归角色包**（`role-packs/<名>/` manifest 控制 + persona.md/rules.md/skills/*），纯文件 + 内存缓存装载，**不写 SQLite / 记忆库**（ADR-025）。旧 `configDir/personas|rules|skills + SQLite` 模型及其 Manager / 引导链路**已全部移除**。
- Persona：`persona.md` 约定名；确定性注入 systemPromptPrefix；**手动切换唯一入口**（无 autoSwitch/自动匹配/exclusiveWith，切换只经宿主 `switchRolePack`）；角色包可建组（组长 + 组员名单，组员仅小组会议内表层装配发言）。能力声明在 manifest 顶层 `capabilities`。
- Skill：全局池 `configDir/skills/`（全局激活）+ 角色包 `skills/`（角色激活才激活），两级渐进披露（L1 元数据常驻 / L2 `read_skill` 读正文 / L3 `read_resource`·`run_skill_script`），目录动态扫描。
- Rule：`rules.md` 约定名；确定性注入、始终在线。
- 桥梁：`summaryFocus` 提炼视角指导摘要生成；记忆为**单一摘要单轨**（摘要即记忆），无 `autoConfigRefiner` 独立链路。
- 冲突消解用 `supersededBy` 布尔标记（写路径取代检测，读时过滤），无关系图谱侧车（ADR-021）。

**禁止**：

- ❌ 创建 `RulesService`/`SkillsService`/`TopicsService` 等独立子系统（`RolePackManager`/`SkillManager` 是装载入口，不属此类）
- ❌ 为不同记忆类型建立不同存储后端
- ❌ 引入"系统提示词硬编码"
- ❌ 将 Persona/Skill 数据写入 SQLite（无召回消费者，纯浪费）

## 2. 永久性分级决定召回确定性

按 source 标签决定召回策略：

| source | 召回策略 |
| --- | --- |
| `persona` | 设定记忆，不参与 recall |
| `rule` | 设定记忆，不参与 recall（角色包 rules.md 确定性注入，始终在线） |
| `skill` | 设定记忆，不参与 recall |
| `content` | 参与关键词检索（排序 = `accessedAt` 倒序；治理页手动写入轨，非内核自动） |
| `work-projection` | 不参与 recall（残留兼容标签；投影为项目级 `<memoraDir>/work-projections.json` 指针索引） |
| `round-summary` | 参与关键词检索（排序 = `accessedAt` 倒序；唯一自动轨） |
| `profile` | 参与关键词检索（存量兼容，不再新写入） |

> **存量兼容注**：`persona` / `rule` / `skill` 三个 source 已随「设定记忆归角色包」（ADR-025）退役——不再有新写入，保留仅作存量行解析兼容（宿主经一次性迁移软删出记忆库）。设定内容的**唯一载体是角色包**，不属记忆库（§1）。

## 3. 冷热分离（File vs DB）

记忆本体落**单库**（现代环境 = `<用户目录>/projects/<项目键>/memories.db` 的 `memories` 表，ADR-051；老环境降级 JSON 文件），**无文件副本、无 FTS5 索引**；宿主经 `IMemoryStorage` 注入实现，内核只经接口读写。检索 = 纯关键词子串匹配 + `accessedAt` 倒序（定案见 `docs/architecture/memory-tool-recall-design.md` §5.2）。

## 4. 代码与模型分工

**代码做确定性工作（信号采集），模型做不确定性工作（语义判断）**。

- ✅ 代码：关键词匹配、频次统计、阈值比较等确定性计算，结果作为信号注入 LLM prompt（如关键词命中/频次统计等确定性信号）。
- ❌ 代码做语义判断（理解意图、生成情绪化回应）——由 LLM 完成。
- 判断标准：能写成"if 关键词命中 then 数值 += delta"是信号采集；需理解上下文语义才决策是语义判断。

**反模式**：❌ 让 LLM 决定"要不要检索更多记忆"（应由 token 预算代码触发）；❌ 代码做语义判断；❌ 让 LLM 直接写数据库（应 LLM 调工具、代码执行工具）。

## 5. 领域无关

核心代码不耦合任何领域，领域特性经角色包注入。**验证标准**：切到小说/编程/日程领域，不改 `src/` 一行代码、只换 `.memora/` 目录。

## 6. 记忆按需召回（工具化，不预加载）

- 对话记忆**不进启动加载**——检索唯一入口 = `search_memories` 工具（**纯关键词单通道**，语义向量通道已移除），由 LLM / 宿主主动取用、按需拉取（非常驻预算）
- 命中即刷新 `accessedAt`（最近使用事实字段）；冲突经 `supersededBy`（ADR-021）；`DEFAULT_RECALL_EXCLUDE_SOURCES = []`
- 归档经记忆归档三原则过滤，拒绝低价值重复信息

**禁止**：❌ 启动时全量加载摘要/话题文件；❌ 把「可能用到」的不相关记忆塞进 prompt 预加载。

## 7. 降级优先

非关键操作失败时降级服务而非中断对话：

| 优先级 | 操作 | 失败策略 |
| --- | --- | --- |
| P0 | 对话响应 | 不可降级（核心路径无 try/catch） |
| P1 | 消息持久化 | 记日志，不抛异常（`appendMessage` catch-only-log） |
| P2 | 轮次摘要归档 | 跳过本次，不阻塞（fire-and-forget） |
| P3 | 启动补执归档 | 跳过，5s 超时兜底 |
| P4 | 项目切换释放锁 | warn，继续切换 |

**禁止**：❌ 归档失败中断对话（归档 ≠ 对话）；❌ 消息写入失败抛出；❌ 启动归档补执阻塞初始化超 3 秒。

## 8. 自然遗忘优于完美记忆

**无主动衰减**（`MemoryDecayScheduler` 已移除）。治理 = **supersede（写时取代）+ 命中刷新 accessedAt（只 touch、不做重要度加权；score 已物理退役）**；物理清理靠回收站（保留期归宿主策略、当前默认 30 天；由宿主入口显式触发，无自动清理）。

- round-summary 记忆有效性由 superseded 写时取代判定；**type 不设时效**（有效否由 superseded 判定，不由时间）。检索只决定「能否被关键词召回」，**不参与有效性判定、无相关度评分**（返回排序 = `accessedAt` 倒序，§5.2 2026-10-19 改定案）。
- `writePurgeExpired(before)`（memoryInspector）清理过期软删除记忆；内核不做主动衰减/沉底清理（记忆无时间归档语义）。

**禁止**：❌ 永不删除任何记忆；❌ 所有记忆一视同仁；❌ 召回越多越好（会击穿上下文窗口）。

## 9. 专注模式

**默认专注、支持显式切换**：默认值偏向沉浸，切换保留。

**禁止**：❌ 启动预载全量话题记忆；❌ 用户每次说话全量检索；❌ 话题切换阈值过低；❌ 鼓励多线程并行处理多话题。

**显式切换**：显式命令（如 `switchSession()`）最高优先级直接切换，切换后重新组装上下文；专注是默认、切换是例外。

## 10. 单 Agent 模型（一个会话一个 Agent 实例，项目是存储与记忆边界）

**形态定案（身份 2026-10-18；执行边界 2026-11-07 / 6.0.0 E4 更新）**：
**项目 = 一套存储 + 一个会话域；会话 = 执行单元**。宿主为**每个会话**装配一个 Agent 实例
（`AgentRegistry`，生产唯一取用面）；一个项目因此可同时存在 N 个 Agent 实例。
**多项目不由内核管**：内核既不提供项目切换（`switchProject` 已删），也不维护跨项目名单
（`projects.json` 注册表 / `agent.projects` / `AgentOptions.registryDir` / `ProjectEntry`
已随 `PR-SWITCH-1` 整链删除）。
**配置文件仍是真理源**：设定类内容归角色包文件，记忆库只是运行时索引。

- **身份边界在项目，执行边界在会话**：一个项目拥有 N 个会话，**每个会话一个 Agent 实例**
  （同会话实例唯一：按键复用、在途去重）。跨会话可同时跑，各自持自己的流与工作记忆。
- **单个实例内仍严格串行**：`chat` 串行 + `assertNotBusy` 是**实例级**约束，只保证
  「同一会话不会并发两轮」，**不限制**别的会话同时跑。旧口径「并行度按项目计」已作废。
- **多实例必须共享同一份存储单例**：`sessionStore` / `roundStore`（记忆存储同理）由宿主
  注入**同一单例**，并由类型强制（`ProjectStoreSingletons`）。各实例自建一份时，
  `rounds/index.json` 的整份覆盖写会互相抹掉——现象是「轮文件在、视图不可见」。
- **同一项目的多个会话共享同一个记忆库**：`searchByKeyword(query, limit, excludeRoundIds)`
  **无 sessionId 过滤**（`sessionId` 只是命中项的溯源字段）⇒ 会话 A 的轮次摘要能被会话 B
  召回。这是 memory-as-everything 的立身之本，也是记忆边界仍在**项目**而非会话的理由。
- **数据落点**：项目级 `<projectPath>/.memora/` 放什么**由宿主定**（rules/skills + 记忆 + 会话 +
  项目锁 `.lock`）；`dataDir` 只是 Agent 级资源目录——内核仅确保目录存在，宿主注入
  `IMemoryStorage` 时内核在其下**零写入**。
- **跨进程边界不变**：同进程多实例共享单例；跨进程写同一会话仍由会话锁排序（fail-closed），
  轮文件本身**没有**跨进程锁（`ROUNDSIDX-SHARED-1` 在册）。
- **旧取舍已作废**：原「不对标一会话一 Agent、同项目不能并行两个会话」随 `MULTI-SESS-1`
  （2026-11-07 销项：三形态定案 + 触发兑现）失效，**勿按旧文档找回**。
- 配置持久化由宿主直接落文件（历史 `ConfigManager` 两段式契约已移除；设定记忆纯文件装载见 §1）。

**禁止**：❌ 内核实现跨项目切换 / 项目注册表 / 跨项目名单（概念已废，勿按旧文档找回）；
❌ 同一**会话**建多个 Agent 实例（实例按会话唯一，重复登记即替换而非并存）；
❌ 每个 Agent 实例各建一份 `sessionStore` / `roundStore` / 记忆存储（必须共享宿主单例）；
❌ 把记忆库按会话切分（记忆库与项目同边界，切会话只换执行实例、不换库）。

## 11. 角色包是参数集，插卡解耦（通用引擎 ↔ 专业卡）

> **术语分工**：领域术语（含角色包类词）的**唯一定义**见 [terminology-anchor-rules.md](./terminology-anchor-rules.md)（常驻加载）§5。**本 §11 不重复定义**，只保留角色包「插卡解耦」的论证——定义两处即漂移。

内核是 turn（问答闭环）的通用引擎，角色包是参数集（persona/rules/capabilities/strategy 四件套），正交解耦。**memora 不需要知道自己是谁——只需知道当前插的是什么卡。**

- 卡：**可插拔**（role-pack-spec 标准格式，实现无关）、**可共享**（纯文本可分发/版本管理，manifest 唯一核心控制）、**不自洽**（不含执行引擎，是纯声明）。
- **任何时候只有一个角色包生效**（v0.13 定案：手动切换单一角色包 + 组长角色包会议名单，组员仅会议内发言，ADR-028）。
- 校验/管理/能力映射都非独立系统，是闭环各阶段行为（Prepare/Act/后台 Reflect）。
  > **Handoff 阶段已删除**：turn 结束即 done，`seed/orchestrator.ts` 只聚合 prepare/act/reflect——气口（step 边界暂停）是 loop 内 step 编排的天然属性，不属独立闭环阶段。
- 技能两级（见 §1 Skill）：通用技能全局一份，角色包不重复（避免复制）；`manifest.capabilities`（能做什么）与 `manifest.skills`（技能正文）分离。

**禁止**：❌ 角色包包含执行引擎逻辑；❌ 内核 hardcode 任何领域知识；❌ 角色包与内核版本强耦合（用 formatVersion 兼容）。

## 12. 可观测性边界

"模型看到了什么"由 ITracer 承载指纹 hash，**不入记忆存储（sessionStore）**。内核提供机制（埋点接口），宿主负责策略。

- `llm.call` span 记 `systemPromptHash`；`recall.recall` span 记 `attachedMemoryCount`/`fingerprint`。
- 除 `systemPromptHash` 与记忆指纹外，**当轮实际暴露给模型的工具清单**也必须可追溯——否则「某工具到底能不能被看见」只能靠读码回答。
- 仅宿主注入真实 Tracer 时计算指纹（NOOP 零开销）；指纹用 `sha256Fingerprint` 纯函数。

**禁止**：❌ 在 sessionStore 存储完整上下文快照；❌ 未注入 Tracer 时执行指纹计算；❌ 指纹 hash 与记忆内容存储耦合。

## 13. Agent 信任设计（UI/UX 维度 · Annex）

> **维度归属**：本原则偏 Agent 产品 UX 且项目专属，原属通用 UI 设计哲学文件（`generic/ui-design-philosophy-rules.md`），现并入本架构文件（项目根）统管，避免项目专属内容散落通用文件夹。

**原则**：Agent 产品的核心 UX 不是"好不好看"，而是"用户敢不敢让它做"。信任不是预设的，靠一次次小成功积累——每次正确执行 = 信任 +1，每次出错 = 信任 -N。UI 必须让用户**看得见信任的建立过程，随时有撤销的权力**。

| 原则 | 心智规则 |
| ---- | -------- |
| **信任即货币，增量建立** | 信任不是"你必须信任我"的宣言，而是"我通过 5 次正确操作赢得了你的信任"。UI 体现：首次建议模式 → 3 次成功后升级执行模式 → 用户可随时回退。信任等级与自主权限绑定 |
| **置信度可视化** | Agent 输出须显示置信度（绿 / 琥珀 / 红三级）。高置信可直接执行，中置信需确认，低置信建议但标注"不确定"。让用户知道"何时该介入、何时可放手" |
| **逃逸舱原则** | 每个 Agent 操作须有「撤销 / 中断 / 覆盖」三条通道。撤销：30s 内可回滚破坏性操作（软确认）。中断：执行中随时可停。覆盖：用户可在 Agent 输出基础上修改再执行——AI 是协作者，不是决策者 |
| **上下文感知三要素** | agentic 界面 = **context-aware**（在正确的上下文出现）+ **transparent**（让用户知道发生了什么）+ **controllable**（让用户掌控节奏）。Agent 建议应在用户正在操作的文件 / 面板旁 inline 出现，而非凭空出现在对话框 |
| **自主等级显式化** | 自主模式不是系统内部决策，而是用户可见的状态标记。当前模式（建议 / 执行 / 审批）须以视觉徽章常驻任务旁，"扫一眼就知道 Agent 现在能做什么、不能做什么" |
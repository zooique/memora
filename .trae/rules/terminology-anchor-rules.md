---
alwaysApply: true
description: 领域术语唯一定义处（turn / loop / step / planItem / round / 气口 / 角色包类词 + 存储层词 + 历史别名）——命名、注释、UI 文案、方案写作前必读；防止 step 被复用于「任务表」语义
---

# 领域术语锚点（唯一定义处）

> **全库领域术语只在此定义**，常驻加载。命名 / 注释 / UI 文案 / 方案写作前必读。
> **收敛纪律**：他处一律不得重复定义，只放指针 `→ 术语锚点`。发现他处有定义 = 并入本文件 + 该处改指针。
> **分工**：`project-rules.md §4` 管**怎么写**（大小写/分隔符），本文件管**指什么**（语义归属）。

## 1. `step`（唯一定义 · 红线）

> **step = loop 内一次迭代 = 一次 LLM 调用 + 该次调用触发的工具执行。**

- 🔴 **重试算同一步**（真源 `AgentLoop.roundStepIndex` 递增点在 `callLlmWithRetry` **之外**）。不得把「一次 HTTP 请求 / 一次重试」当成一步。
- 编号真源 = `AgentLoop.roundStepIndex`（轮内单调：续跑续号、新轮起数）。
- step **不是**任务表的一行，也**不是**一次工具调用（一次 step 可触发多个并发工具调用）。

## 2. 任务表阵营（与 `step` 严格分离）

| 概念 | 现行名 | 含义 |
| ---- | ------ | ---- |
| 任务表一行 | `PlanItem` / `planItem` | 任务条目；UI 显示「**任务项 N**」 |
| 任务项推进信号 | `plan_item_boundary` | 任务项级边界（**不**叫 step 边界） |
| 任务表工具参数 | `plan_item_id` / `items` | LLM 可见契约面：`task_table_update` 寻址用 `plan_item_id`、`task_table_write` 列表用 `items`（旧名 `step_id` / `steps`，2026-09-25 改名） |
| 迭代边界信号 | `step_boundary` | step 级边界（落盘点） |

**判定口诀**：「第几步」= step 阵营；「第几项 / 任务项 N」= planItem 阵营。不可互换，不可同屏用同一个词。

## 3. 冻结例外（存量不可改，且不得据此推论）

| 名字 | 实际含义 | 为何不动 |
| ---- | -------- | -------- |
| `stepBudget` / `multiStepReasoning` / `toolStepLimit` | loop 迭代相关（**属 step 阵营，语义合法**） | v3.0.0 冻结策略键 |
| `handoffPrompt`（角色包 manifest 字段） | **角色接手话术**（装载角色时预填的开场提示），与已废弃的「Handoff 衔接决策」（turn 出口 wait/loop/end）**同名异义** | 角色包对外契约键（宿主与 schema 消费），改名破坏兼容 |
| `step-end` / `data-step-bucket` / `animation-iteration-count` | CSS 动画关键字 / thought 按 step 分桶的 DOM 属性 / CSS 标准属性名 | 前两者属 **step 阵营**合法命名（桶按 `stepIndex` 分，见 §1）；`animation-iteration-count` 是 W3C 标准属性名——均为外部生态词，改名即破坏样式语义 |

> `handoffPrompt` 是**同名异义**：其 `handoff` = 英文「交接/接手」，与 §5 废弃的「Handoff 衔接决策」无关；见到它**不得**推论 Handoff 机制复活。

## 4. 增量纪律（违反即伤）

1. 新增标识符（含**工具参数名**）/ 事件名 / CSS 类 / DOM 属性：**不得**用 `step` 表示任务表语义（一律 `planItem`）。
2. 新增 UI 文案：**不得再造「第 N 步」**——屏上已有一个「步」属 step 阵营；工具类用「第 N 批」或纯计数（如「读取 3 个文件 · 搜索 2 次」）。
3. 方案 / 注释 / 台账里的「步骤」，凡指任务表一律写「**任务项**」。
4. 新术语先自查是否与已有词撞车；无撞车则登记进 §5。撞车后先答「同一实体的两个侧面 / 两个实体挤进同一载体」——后者按共享数据四问处理（见 single-truth-source-mindset §自然生长）。
5. 用户可见文案禁用内部实现词（暴露面、白名单、装配、增量），必须翻译成用户动作与后果（如「这个角色只能用常驻工具」而不是「白名单收窄」）。

## 5. 完整术语表（现行定义 · 唯一）

| 术语 | 含义 |
| ---- | ---- |
| **turn（问答闭环，Round）** | 最小完整单元：一次「用户输入 → 最终回答」，三阶段闭环，分配 roundId；记忆摘要在其级产出 |
| **step** | 一次 LLM 调用 + 可选工具执行（`runIterationLoop` 内循环体） |
| **loop（Agent Loop）** | 对 step 的编排：反复拉起 step（推理 → 工具 → 回填 → 再推理）直至可输出最终回答（代码 `runIterationLoop`；决定「一轮有多深」） |
| **round** | **turn 的落盘形态**（同 roundId，非独立层）——「这一轮」=「这个 turn」 |
| **气口** | **step 之间的暂停点**（LLM 提问 / 用户插话 / 暂停续跑）。🔴 turn 边界是**新的问答闭环**，不是气口 |
| **Trigger** | 外部驱动，拉起一个 turn 的入口 |
| **回答前（Prepare）** | turn 第一阶段：理解触发、召回、装配上下文 |
| **回答中（Act）** | turn 第二阶段：由 loop 驱动生成回答、执行工具 |
| **回答后（Reflect）** | turn 第三阶段：提炼记忆、生成摘要 |
| **thought** | 模型思考流（CoT，不进正文），按 **step** 归属（`thought.stepIndex`） |
| **PlanItem（任务项）** | 任务表一行；UI 显示「任务项 N」。**不属 step 阵营** |
| **目标模式（G-Mode，远期）** | 对多个 turn 的编排：只给目标文档、全自动至达成（未实现） |
| **自助（Self-service）** | memora 的一种**使用模式**：用户自己创建会话、自行协调各会话推进，用户是信息的汇总处 |
| **托管（Managed）** | memora 的一种**使用模式**：由 trae 宝理解需求、撰写任务提示词、创建与追问会话并推进任务，用户只提需求与拍板；**它自己发起的轮出了岔子（提问 / 完成 / 中止）由它去接**。**确认按可逆性分档**：可逆操作（写工作区、跑测试）直接做；不可逆操作（「恒询问清单」：git 写、发布类）**不许它自己批**，把命令原文摆给用户等一句明确授权，期间不阻塞本轮。**加法不是归属授权**：没有「托管态」，也没有「收回托管」——只有两条不落的来源戳（会话谁开的、轮谁发起的）。授权是对**某条具体不可逆命令**的一次明确同意（按一次任务失效），不改变归属，也不是可查询的状态。**同名不同指**：仓库里「托管」还有第二个所指——[delegation-discipline-rules.md](./generic/delegation-discipline-rules.md) 的「托管执行纪律」（派发 / 并发 / 自证 / 汇报 / 边界）。模式名说的是「谁负责推进」，纪律说的是「AI 干活时该守什么规矩」；纪律对自助模式下派发子 agent 的会话同样适用，两者不可互相替代 |
| **子 agent** | 会话内 `delegate_task` 派出的执行体：父 turn 内同步递归，不落 Round、不进会话列表、无 session id，results 用完即弃；**工作会话内部的执行体只有这一个名字，不得称「子会话」**；代码标识符保持 `subagent`（`subagentConcurrency` / `SUBAGENT_DENIED_TOOLS` / `[SUBAGENT:*]`）；历史与引用写法 `子 Agent` 视为同一术语 |
| **子会话（= 工作会话）** | **宝模式（托管）专属**：由宝（路由 agent）派发的独立工作会话；**「子会话」与「工作会话」是同一实体的两个叫法，可互换**。有 session id、可单独停止与读取、落 Round、进会话列表；**已实现**（`create_session` / `list_work_sessions` / `send_to_session` 的操作对象即宿主工作会话）。与「子 agent」是两个层级，不可互称 |
| **角色包（Role Pack）** | 角色为单位的固定范式：L1 内容 + L2 行为策略（+远期 L3），可插拔整体 |
| **角色池（Role Pool）** | 角色包集合：可下载、可共享，手动装载 |
| **插卡式** | 内核提供固定卡槽，角色包自含内容，换卡即变 |
| **作品投影（workProjection）** | 项目级作品索引的一行（`.memora/work-projections.json`）：源文件相对路径 + 一句话描述 + 可选 `resident`。只读展示面 = 宿主设置面板「作品和规则」选项卡（2026-11-09 由侧边栏树迁入），单击行可打开原文件；**动作执行面** = `runWorkProjectionAction()`（动作集 `load\|open\|toggle\|unregister`），消费入口 = 文件右键 / QuickPick / 设置页行内按钮。登记**不在此执行面**（走 `agent.works.registerWork`）—— 「四入口共用执行面」是把两层折叠成一个词，勿再这样写 |
| **项目规则（resident）** | 作品投影里 `resident === true` 的条目，正文每轮注入 system prompt。**严格布尔**：`"true"` / `1` 等一律视为未开启（fail-closed；误配进完整失效集但不进模型段首） |
| **行为策略** | L2 策略层枚举项：角色的行为开关（理解确认 / 工具权限 / 记忆模式） |
| **派活回执凭证（派活承诺对账）** | 跨会话派发只有拿到 `send_to_session` / `create_session` 的**业务受理回执**，才算有系统事实：助手形态气泡下出现一行凭证（单派报会话名，多派报总数），无回执的轮一个字不加。凭证判据唯一 = `dispatchedSidTextsFromEvents` 非空，不读正文、不读轮状态；进行中 / 中断轮只要有回执也显示，因为回执本身是事实。**补派门**（`DISPATCH-REPAIR-1`，宿主侧）另判「是否起一轮补派检查」：成功收场（内核 `isRoundSuccessful`）+ 派发话术 / 会话创建话术 /（零工具 AND 用户派活意图）+ `origin='user'` + 无回执；`delegate_task` 不在回执口径内。两者都只表达证据，不改正文 / `Round.status` / `metrics.success` |
| **预检停顿** | 回答前确认点：总结输入 → 提问确认 → 确认后进入回答中 |
| **验收锚点** | 目标文档中的确定性检查项（文件存在 / 测试通过 / 清单勾选） |
| **远期锚点** | 不实现、但约束接口形状的未来目标 |
| ~~多 turn 任务编排~~ | ~~对多个 turn 的编排（`externalTaskLoop`）~~ **已废弃（2026-09-04）**：复杂度在单 turn 内生长 |
| ~~Handoff（衔接决策）~~ | ~~turn 的出口（wait/loop/end）~~ **已废弃（2026-09-05）**：turn 结束即 done |

### 5.1 存储层术语

| 术语 | 含义 |
| ---- | ---- |
| **Round** | 问答闭环（= turn 的落盘形态），含一轮完整 User + AI 对话 |
| **Round ID** | 问答闭环的**全局唯一物理存储标识**（SSOT：跨会话溯源全靠它） |
| **Session** | 会话：Round ID 的**有序列表**（不持有内容，只持引用） |
| **Session ID** | 会话的唯一标识 |
| **Memory（记忆）** | 以 Round ID 为核心标识的摘要（`Memory ID` = `round-summary:{roundId}`） |
| **SessionView** | 会话的逻辑视图：展开后的完整对话 |
| **引用计数** | 一个 Round 被多少个 Session 引用 |
| **GC** | 垃圾回收：清理无引用的孤立 Round |

### 5.2 轮终态词（`successful` / `settled` / `incomplete` / `failed`）

> 四个词回答四个不同问题，**不可互换**；判据真源是内核两谓词（`src/memory/roundStore.ts`），他处一律调函数，禁止自写 `status === 'complete'`。

| 词 | 回答什么 | 判据真源 | 载体 |
| - | - | - | - |
| **settled（已收场）** | 这轮还能不能当上下文用 | `isRoundSettled` = `complete \| interrupted \| error` | `Round.status` |
| **successful（成功）** | 这轮算不算跑成功 | `isRoundSuccessful` = 仅 `complete` | `Round.status` |
| **failed（失败）** | 这一轮是否以运行失败收场（LLM/网络错误、交付失败） | `Round.status === 'error'`（`appendFailed` 写点）；旧盘面 `interrupted` + `done.failed` / error 事件 / `delivery_failed` 证据按历史兼容仍判失败 | `Round.status`（失败事实）；`Round.evidence` 的 `delivery_failed` 仅细分交付失败原因 |
| **incomplete（未完整）** | 跑完了，但有内容没给全（步数撞顶 / 输出截断） | 证据上的两族标记：`output_truncated` / `step_limit_reached`（宿主统一谓词 `classifyReplyIncompleteness`，消费方禁自拼） | **不在** `Round.status`；`done.incomplete:true` 随收场下发，展示面 = **正文气泡尾一行标记**（`incompleteReplyMark`） |

- `RoundStatus` 四值 `pending / complete / interrupted / error`：`pending` 是唯一未收场态；`interrupted` = 用户停止 / 超时 / 崩溃打捞；`error` = 运行失败（`appendFailed`，与中断分开）。打捞条件只看 `pending`，`error` 不再是未收场预留态。
- **盘面可区分成败**：`error` 即失败终态；宿主协议与 UI 把 `error` 投为 `failed`。旧盘面里已落成 `interrupted` 的失败轮仍可从 `done.failed` / `error` 过程事件 / `delivery_failed` 证据读回告警与通知（历史兼容，不写回改状态）。
- **关系**：`successful ⊂ settled`；`failed ⊂ settled` 且与 `successful` 互斥（失败轮必已收场，收场轮不必失败）；`incomplete` 与 `failed` 互斥——撞顶不是错，是「没给完」，**不得判失败**。
- **`incomplete` 不得进 `TerminusKind`**：终态档位表达「这一轮怎么结束的」，`incomplete` 表达「回答给没给完」，一属性背两种事实（`statusAttrs` 文件头已明令禁止）。展示落正文尾，实时与重放共用同一投影入口（`incompleteReplyMark`）；落底栏（hover 才显形）或单靠活动条通知（抽屉默认收起）都等于静默，已否决。

### 5.3 池与归属术语（MCP 与全局技能归属治理 · 2026-12-23 登记）

| 术语 | 含义 |
| ---- | ---- |
| **可用池（池）** | 装进来但未必可用的外部物件集合：MCP 工具（按 server 归组）+ 用户级全局技能。池成员边界：MCP 全量进池；技能仅用户级进池（内置 / 项目级 / 角色包内嵌不进池，恒可见）。**刻意避开「绑定」**：绑定易与「会话绑定 / 事件绑定」混读，且暗示自动生效；池与角色之间只有「挂载」这一种关系 |
| **挂载** | 用户动作：把池内物件（一台 MCP server / 一个用户级技能）记到某个角色包名下，使其进入该角色可见面。持久事实存用户级设置 `memora.mounts`（machine 作用域、可手编，不进角色包 manifest），主键 `(rolePack, kind, ref)`，一条记录一个事实；悬空判据唯一在内核 `findDanglingMounts`（装配期告警 + 管理页清理同源）。缺省值按风险分级：MCP 默认不挂（须显式动作）；用户级技能默认全挂（现状等价，显式记录才收窄，空集用 `NO_SKILL_MOUNT_REF` 哨兵）。**未挂载 ≠ 禁用**：挂载与 `disabledSkills` 是两个独立维度，取交集、互不覆盖 |
| **会话授权** | （S2，已落地）输入区「本会话 MCP」为本会话指定池内未挂载的 MCP server 可用（已连接直接勾选；未连接但配置有效的先确认再拉起）；只写内存态、随会话销毁，不写 `capabilities`、不写持久配置。只穿透暴露面、不穿透执行面 |

### 层级关系（勿并列）

- **向下**：`step`（原子）⊂ `loop`（turn 内 Act 阶段的 step 编排）⊂ `turn`（Prepare + Act + Reflect）。**loop 不构成新层**。
- **向上**：`turn` ⊂ ~~多 turn 编排~~（已废）⊂ `目标模式`（远期）。
- **`round` 与 `turn` 是同一实体两种说法**（运行时 / 存储），**不参与层级比较**。
- **阶段 ≠ step**：一个 turn 只有一个 Act 阶段，但可有多个 step。
- **会话层级（宝模式，逐层包含、不得同层互称）**：宝（用户亲自开的托管会话）⊃ **子会话（= 工作会话）** ⊃ **子 agent**（`delegate_task`，不落盘）。「子会话」只指工作会话，「子 agent」只指工作会话内的执行体；把 `delegate_task` 叫「子会话」= 层级折叠，禁止。

## 6. 历史别名对照（读旧文档时用）

| 现行名 | 历史别名 |
| ------ | -------- |
| turn（问答闭环） | 执行闭环、单轮闭环、单轮执行闭环、最小执行闭环 |
| step | 迭代、iteration、内循环 |
| loop（step 编排） | 内循环、迭代循环 |
| ~~多 turn 任务编排~~ | Loop 编排、外循环（已废） |
| 气口 | 闭环边界暂停点（旧称 Handoff 出口，已废） |
| 任务表工具参数 `plan_item_id` / `items` | `step_id` / `steps`（任务表语义的旧参数名，2026-09-25 正名；旧名只可用于读懂历史记录） |
| `task_table_write` 的 `mode` 值 `replace` | `update`（2026-09-28 正名：与工具 `task_table_update` 撞名；旧名只可用于读懂历史记录） |

> 代码标识符不改：`runIterationLoop` / `currentIteration` / `AgentLoop` / `Round` 保持原名。别名只用于**阅读理解**，不用于改名。

## 7. 违反后果

`step` 若被复用于「任务表一行」，连带产生**一整条链**的错位：事件名撞车（`step_boundary` 该归谁）→ 落盘时机挂错分支 → 无任务表的长工具循环零增量落盘 → UI 两套编号同屏（「任务项 3」与「第 3 步」）→ 用户与 LLM 各自误读。

# Changelog

本文件记录 **@zooique/memora（内核 npm 包）**的版本变更。**宿主**（`hosts/memora-vscode`）不在发布包 `files` 白名单内（见 `package.json`），不占内核版本号：内核与宿主各按自己的版本号成区（ADR-033），**已发布与否以 npm registry 为准**（内核 `npm view @zooique/memora dist-tags.latest`；宿主见 Marketplace / Open VSX）——本文件不复述该状态，只记各版本改了什么。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

> **版本定位（v7.x）**：**Node.js 专属 · 零第三方运行时依赖的 Agent 内核**（依赖 `node:*` 内置模块，不引第三方运行时依赖 / native / 宿主 API）。**4.0.0**：导出面收敛（−54）+ `agent.memory.search()` 退役（唯一入口 `searchByKeyword()`）。**5.0.0**：公开面大收面（删 23 导出 + 32 成员 + 3 事件）+ 多项目形态定案（一个 Agent = 一个项目）+ 三套空转机制退役 + SQLite 存储——逐项改法见[升级指南](docs/memora-升级指南-4.x-到-5.0.0.md)。**5.1.0**：MCP 工具接入的内核接口（`ToolDefinition.confirmPolicy` + `SecurityGuard` 单一确认入口）+ 脚本族执行面四面按正文裁决（`CMD-1-BYPASS` / `CMD-1-CONTENT`）——零删除、零既有签名变更。**4.0.0 及更早版本全文**：`docs/CHANGELOG-归档.md`（仓库内归档，npm 包不含）。内核不内置 agent 级行为评估（eval）/ 独立验证——由宿主基于内核可观测性（ITracer / 事件 / 指纹）自行承担；内核对接口契约与全量单测负责，不对"agent 整体行为稳定"作承诺。
>
> 本文件 2026-10-19 起按 `CHLOG-TRIM-1` 精简：只记「改了什么 + 为什么 + 对消费者的影响」；逐批拍板过程、变异验证收据、台账叙事的 SSOT 在仓库台账 `tasks/待完成任务.md` 对应 ID 条目（npm 包不含），此处只留 ID 锚保交叉引用。

## [Unreleased]

### Added（内核）

- **记忆 `touch` 批量写口（`MEMORY-TOUCH-BATCH-1` / 桌面 DSK-418）**：`IMemoryStorage` 新增可选方法 `touchMany?(ids: string[], now: string): void`（与 `touch` 同语义：刷新活跃记忆的 `accessedAt`，缺失 / 已软删的 id 静默跳过，重复 id 不报错），内置 `InMemoryStorage` 与 `NodeSqliteStorage` 均已实现（后者去重后在单个 `BEGIN IMMEDIATE … COMMIT` 事务中批量更新，失败 `ROLLBACK` 不掩盖原错）。内核 `touchScores` 改为优先调用一次 `storage.touchMany(ids, now)`，宿主未实现该可选方法时回退逐条 `storage.touch`（行为与旧版一致）。**对消费者**：纯可选增量——不实现 `touchMany` 的宿主零改动、行为不变；实现后一次检索命中多条记忆只提交一次写事务。公开成员面仅在 `IMemoryStorage` 新增可选成员 `touchMany`，导出面零变化；`docs/memora-api-reference.md` §5.2 同步为 16 方法（14 必需 + 可选 `touchMany` / `close`）。验证见台账 `MEMORY-TOUCH-BATCH-1`。

- **多根工作区路径解析与工具根路由（`PROJECT-ROOTS-MULTI-1` / 桌面 DSK-404）**：新增 `ProjectRoot`（`{ id, path }`）与纯函数 `resolveProjectPath` / `formatWorkspacePath` 并挂公共导出；`AgentOptions.projectRoots?: readonly ProjectRoot[]` 可选字段缺省/单根时行为与旧版逐字一致，多根时成员根全部进入 `SecurityGuard` 基准信任根（`setAllowedPaths` 不会移除），内置工具与脚本共用同一解析器：相对路径必须带「成员 id/路径」或「唯一目录名/路径」前缀，目录名重名返回歧义错误并列候选，缺前缀/未知前缀报错列全部可用前缀，不回落主目录；带前缀相对路径不得用 `..` 越出所选成员根；`run_project_script` 与 `run_code` 的 `script_path` 模式 cwd 锚定所选脚本所在成员根，`run_command` 缺省 cwd 为主根、显式 `cwd` 支持多根前缀；子会话经子任务运行时参数继承成员根与同一判据。**对消费者**：不传 `projectRoots` 的宿主行为不变；公开面仅新增 `ProjectRoot`、`resolveProjectPath`、`formatWorkspacePath` 与可选字段 `AgentOptions.projectRoots`，零删除。**已知边界**：多根「搜索/引用/文件树」消费面由桌面端逐面接线；内核只保证工具与脚本路径路由及守卫判定。验证见台账 `PROJECT-ROOTS-MULTI-1`。

- **项目规则对齐主流：固定目录 `.memora/rules` + 文件头四档（`PROJECT-RULES-FIXED-DIR-1` / 桌面 DSK-344）**：新增 `ProjectRulesManager` 与 `combineRuleSegments`（`src/agent/managers/projectRules.ts`，仅内部装配、不挂公共导出），扫描 `<projectPath>/.memora/rules/` 下 `.md` 文件，支持最多 3 层子文件夹递归、按相对路径排序、32KB 原始文件总字节预算（含 frontmatter，超限文件跳过），逐轮刷新并容错跳过坏规则。生效方式完全由文件头字段决定：`alwaysApply: true` 恒注入正文、`globs`（逗号分隔通配，非法模式只判该条失败）在当前轮输入提及匹配路径时注入、`description` 仅列元数据提示模型按需用 `read_file`、无上述字段或 `alwaysApply: false` 仅在 `@规则名` / `@Rule <规则名>` 文本提及时注入。**不依赖 `workspaceTrusted` 或任何信任确认**——`workspaceTrusted` 仅继续作用于旧 `workProjections.json` 常驻规则兼容层。`AssembleOutput` 增内部字段 `projectRules`（14→15）；`agent.ts` 与 seed 刷新链路透传本轮输入。**对消费者**：桌面/宿主无需改代码或传信任态，只要项目内有 `.memora/rules/*.md`，下一轮对话自动生效；公开导出面零新增、零删除。**已知边界**：globs 只匹配用户输入里的路径候选，不监听工具读盘路径；smart 模式不做独立动态加载工具，依赖模型 `read_file`；首刀不做规则管理 UI。验证见台账 `PROJECT-RULES-FIXED-DIR-1`。

- **LLM `ProviderEntryConfig` 新增 `displayName` / `maxTokens` 字段解析（`PROVIDER-DISPLAY-MAXTOKENS-1` / 桌面 DSK-314）**：`ProviderEntryConfig`（`src/llm/types.ts`）新增可选 `displayName?: string` 与 `maxTokens?: number`，`loader.parseProviders`（`src/config/loader.ts`）对 `llm.providers.<别名>.displayName` 去首尾空白后保真（空白 / 非字符串按 `undefined`）、对 `maxTokens` 按有限且 ≥1 向下取整（非法按 `undefined`，不做上限裁决——超模型能力由 API 可见报错）。此前内核 `AgentOptions.maxTokens` / `Agent.setMaxTokens` / `getEffectiveMaxTokens` 与 `buildChatOptions` 已消费输出预算，但配置装载层不解析这两项，导致配置文件里写的展示名与输出上限被静默丢弃。**对消费者**：仅新增两个可选配置字段（纯增量），不读它们的宿主行为不变；`displayName` 仅由宿主界面消费，内核不参与路由或日志身份；`maxTokens` 作为 Agent 每轮默认输出上限，与角色包 `outputLimit` 取小。验证见台账 `PROVIDER-DISPLAY-MAXTOKENS-1`。

- **LLM `ProviderEntryConfig` 新增 `supportsVision` 三态能力位解析（`PROVIDER-VISION-SCHEMA-1` / 桌面 DSK-311 跨仓根因）**：`ProviderEntryConfig`（`src/llm/types.ts`）新增可选 `supportsVision?: boolean`，`loader.parseProviders`（`src/config/loader.ts`）对 `llm.providers.<别名>.supportsVision` 按三态解析——布尔原样保留（`true` / `false`），缺失或非布尔一律 `undefined`（与 `supportsToolCalling` 同口径，不把字符串 `"true"` 当 true）。此前内核 `ProviderConfig` / `createProviderFromConfig` / `OpenAICompatibleProvider` 早已消费 `supportsVision`（缺省 `false`），但配置装载层不解析导致配置文件里写的能力位被静默丢弃、每个条目都被当成不支持视觉。**对消费者**：仅新增一个可选配置字段（纯增量），不读它的宿主行为不变；读了并以 `ProviderConfig.supportsVision` 传入的宿主，配置里的 `true` 首次真正生效。**已知边界**：只补配置装载层的解析与三态口径，`dist` 需重新构建后宿主才能拿到新字段；`supportsToolCalling` / `contextWindow` 本已解析，未改动。验证见台账 `PROVIDER-VISION-SCHEMA-1`。

- **web_fetch 联网安全收口（`WEB-FETCH-SSRF-1`）**：① 默认 `FetchWebFetchProvider` 新增目标地址策略（`src/web-fetch/fetchAddressPolicy.ts`）：本机/私网/链路本地/保留/CGNAT/文档/组播等地址段一律拒绝，IP 字面量直接判定、域名解析到任一屏蔽地址即拒，重定向改为手动逐跳复核（最多 5 跳、整链共用 10s deadline），地址策略**始终生效**、不受确认开关影响；拒绝时 `safeFetch` 如实返回「不在允许抓取范围」而不回「请稍后重试/检查网络连接」。② `AgentOptions.confirmWebFetch`（缺省 `false`）与 `SecurityGuard.requestWebFetchConfirmation(url, description?)`（走既有 `confirmGate`，`tool='web_fetch'`、`source='builtin'`、`hasDiff=false`；guest 或开关开启时弹确认，未注入 handler fail-closed）；`web_fetch` 拒绝时返回 `[ERR:WEB_FETCH_DECLINE]` 并 emit `blocked / permission_denied`、不调用抓取器。**对消费者**：不设 `confirmWebFetch` 的宿主行为保持不变（仅多出始终生效的内网地址拦截，若原本故意抓本机/内网地址会被拒）；公开面仅增 `AgentOptions.confirmWebFetch` 与 `SecurityGuard` 的 `confirmWebFetch` / `requestWebFetchConfirmation` 三处成员，零删除、零导出变更。**已知边界**：出站前 DNS 预检与 `fetch` 内部解析之间的极小 DNS rebinding 窗口未完全封死（需要替换传输层才能根除），台账如实登记。

### Fixed（内核）

- **打开损坏 / 不兼容记忆库失败时不再泄漏 SQLite 句柄（`NODESQLITE-CONSTRUCT-LEAK-1` / 桌面 DSK-405）**：`createNodeSqliteStorage` 在 `new DatabaseSync(...)` 成功后由 `NodeSqliteStorage` 构造器执行 PRAGMA / prepare；遇到损坏文件（`file is not a database`）、合法 SQLite 但缺 `memories` 表、表名恰为 `memories` 但列结构不兼容时构造器抛错，已创建的 `DatabaseSync` 此前不会关闭，Windows 上句柄锁住库文件到进程退出（桌面只读总览清理临时目录实测 `EBUSY`）。现在构造失败路径用 `try/catch` 关闭 `DatabaseSync` 后再抛原始错误（关闭失败不掩盖原错）。**对消费者**：零公开面变化，成功路径行为逐字不变，仅失败路径的句柄生命期修正；桌面端可撤下因本缺陷加上的坏库预探针。验证见台账 `NODESQLITE-CONSTRUCT-LEAK-1`。

- **宿主退出 / 页面关闭不再被记成「用户停止」（`HOST-SHUTDOWN-STOP-REASON-1` / 桌面 DSK-253）**：`AbortStopReason` 新增 `'shutdown'`；新增内部模块 `src/agent/abortReason.ts` 作为轮中止触因唯一判据与文案单点（`HOST_SHUTDOWN_ABORT_NAME`、`isHostShutdownAbortSignal` 按 `signal.reason.name` 结构识别、`abortStopReasonOf` 按 timeout → shutdown → user 判因、`abortReasonText` 宿主文案优先并回落默认），公开导出面只新增工厂 `createHostShutdownAbortReason(message?)`，供宿主下线中止在途轮时构造 `AbortSignal.reason`。内核五处 aborted 产生点（`loop.ts` 三处、`seed/orchestrator.ts` 回答前、`executionStream.ts` 异常分类）全部改走该判据，step 边界不再一律硬编码 `'user'`；`UIMessages` 新增可选 `abortedByShutdown`（默认 `"Host is shutting down"`）；`ExecutionStreamErrorKind` 的 `'user-abort'` 改名 `'external-abort'`。**对消费者**：仍用普通 `abort()` 的宿主行为不变（判 `'user'`）；要在退出应用 / 服务关闭 / 发起者断开时如实记 `stopReason:'shutdown'`，须在 abort 前用 `createHostShutdownAbortReason()` 作为 `controller.abort(reason)` 理由，并对新的 `'shutdown'` 值补显示映射（旧 VS Code 宿主已同代适配：`InterruptStopper` / `toStopReason` / `WorkbenchStopKind` / `processFlowModel` 新终态 `shutdown-interrupted` / `hostedSessionNotice` / `workbenchView` / `l10n`）。旧盘历史上已落成 `'user'` 的退出轮不改写、仍按原值显示。新增内部判据 `isSignalAbortError` 识别 fetch/SSE reader 原样抛出的 `signal.reason`（`HostShutdownError` / `TimeoutError` 等自定义 name），`openaiCompatible` 外部中止保留 `reason.name`，`llmCaller` / `executionStream` / `contextManager` 同源消费，避免真实流式请求上退出被误判为运行失败轮。验证见台账 `HOST-SHUTDOWN-STOP-REASON-1`。

- **运行失败轮不再伪装成 `interrupted`（`ROUND-FAILED-STATE-1` / 桌面 DSK-365）**：新增 `LOOP_CONSTANTS.DEFAULT_FAILED_MARK` 与 `MessageHistory.appendFailed(roundId, opts?)`，与 `appendInterrupted` 共用同一条收场尾部（store-first 读、幂等闸、`pendingAsk` 转 `unanswered`、`completedAt`、清 `pendingRounds`）。orchestrator 把 `aborted` 分流到 `appendInterrupted`，其余 `failed` 走 `appendFailed` 写 `Round.status = 'error'` 并追加「[本轮失败]」断点摘要，交付失败证据 `delivery_failed` 保留。`isRoundSettled` 扩展为 `complete | interrupted | error`（`isRoundSuccessful` 仍只认 `complete`）；`InMemoryRoundStore` / `pendingRoundSweep` / 宿主 `WorkspaceRoundStore` / `interruptedSalvage` 的打捞条件收窄为仅 `pending`，不再把已收场的 `error` 当崩溃残留。**对消费者**：真实运行失败轮盘面 `status` 为 `error`，桌面侧栏按 `failed` 展示；旧盘面已记为 `interrupted` 且带失败证据的轮仍按历史兼容识别；打捞/清扫不再碰 `error`。验证见台账 `ROUND-FAILED-STATE-1`。

- **asar 内目录级 `fs.access` 恒 ENOENT，角色包/技能目录被判「不存在」而静默扫成空（`ASAR-DIR-ACCESS-1` / 桌面 DSK-169）**：Electron 打包成 asar 后，`fs.promises.access(<目录>)` 对**目录**恒报 `ENOENT`（对文件正常，`existsSync` / `readdir` / `stat` 均正常）——而内核四处用它做「目录在不在」的前置判断，于是「目录明明在，扫出来是 0 个」：`RolePackManager.buildFromDir` 直接 catch 成 `[]`，`scanner.ts` 的 `scanMarkdownDir` / `discoverLayer3` 的 `scripts/` / `scanResourceSubdir` 同理。现四处一律去掉 `access` 前置，存在性交给 `readdir` 自己承担，`ENOENT` 在 catch 里分档（debug / warn 并带 err 对象）。**对消费者**：零公开面变化，纯内部调用方式；未做「asar 特判」（那会把只在普通文件系统成立的路径固化），改后两种形态行为一致。**已知边界**：只收口「目录级存在性判断」这一类，asar 内写盘与 `realpath` 等其它目录级语义未逐个实测。验证见台账 `ASAR-DIR-ACCESS-1`。

- **上下文估算漏计工具 schema：预算 / 占用 / 漂移判定系统性偏低（`TOKEN-ESTIMATE-TOOLS-1` / 桌面 DSK-009）**：`opts.tools` 与 messages 同属请求输入载荷（openaiCompatible 原样进 `body.tools`，文本化网关拼进 system prompt），但三处估算此前都只算 messages。① 新增 `estimateToolsTokens(tools)`（`src/agent/contextManager.ts`；对下发形态整体 `JSON.stringify` 后走 `estimateTokensText`——CJK/其他分轨 + 一次 ceil，结构字符同样计费；**不挂公开导出面**）。② 新增 `AgentLoop.getFixedOverheadTokens()` = `messages[0]` + 当前激活工具 schema（`activeToolSchemas()` 单点派生，与 `buildChatOptions()` 下发清单同源，按 step 裁剪的 `web_search` / `read_image` 同步生效），`contextPreparer` 的预算固定开销与占用快照 `rolePackBaseTokens` 同取此值。③ `llmCaller` 的估算输入（`estimatedInputTokens` / span `inputTokens` / `metrics.llm.totalInputTokens`）加上 `estimateToolsTokens(effectiveOpts.tools)`，实测漂移比值不再被工具 schema 撑高。④ 同名不同量收口：删 `AgentLoopOptions.rolePackBaseTokens` 与 `setRolePackBaseTokens` / `getRolePackBaseTokens`（此前只存 `systemPromptPrefix` 估算，与 `ContextOccupancy.rolePackBaseTokens` 同名不同量），`AgentMetrics.context.rolePackBaseTokens` 与 `occupancy.rolePackBaseTokens` 改为同一公式实时派生（`rebuildSystemMessage` / `refreshOccupancyFromMessages` 同步刷新 `occ.rolePackBaseTokens`，切包、工具定义刷新后不再残留旧包底盘）。**对消费者**：`AgentMetrics.context.rolePackBaseTokens` 数值变大（system prompt 全文 + 工具 schema 口径）；`AgentLoop` 可达成员面增 `getFixedOverheadTokens`、删 `getRolePackBaseTokens` / `setRolePackBaseTokens`（`publicMemberSurfaceGuard` EXPECTED 已同步）；`AgentLoopOptions` 删 `rolePackBaseTokens` 选项；`ContextOccupancy` 字段集与宿主协议零变化。

- **关闭时后台摘要/命名迟到写库撞已关闭存储（`SHUTDOWN-LATE-WRITER-1` / 桌面 DSK-019）**：`Agent.close({ timeoutMs? })` 现在可配等待上限（缺省仍为 `AGENT_CONSTANTS.SHUTDOWN_ARCHIVE_TIMEOUT_MS` 5s），后台任务等待与 `history.awaitPendingArchives` 共用同一个截止时间（避免两次 5s 叠加）；等待窗口结束即调用 `RoundSummaryGenerator.close()` / `SessionNamer.close()`，在途 LLM 返回后直接丢弃、不再 upsert / updateSessionMeta / 触发回调，迟到异常也只记 debug 不再告警。**对消费者**：`close()` 不传参行为与旧版兼容（仍先等后台任务）；宿主可传 `{ timeoutMs }` 缩短或延长，超时后的摘要/命名可能丢一次但不再向已关存储写入。

- **外部 abort 的 `reason` 被锁管理器吞掉（`ABORT-REASON-LOST-1` / 桌面 DSK-077）**：`ChatLockManager.attachExternalSignal` 把外部 signal 桥到内部 controller 时丢了 `externalSignal.reason`（原 `internalAbort.abort()` 无参），导致外部 `TimeoutError` 到循环层一律被误判为 `stopReason:'user'`。现改为 `internalAbort.abort(externalSignal.reason)`（已 aborted 分支同改）；无外部 signal 时行为不变，公开面零变化。

### Changed（内核）

- **活跃访问排序部分索引（`MEMORY-ACCESS-INDEX-1` / 桌面 DSK-419）**：`NodeSqliteStorage` 建表脚本新增 `idx_memories_active_accessed ON memories(accessed_at DESC) WHERE deleted_at IS NULL`，写模式打开时由 `CREATE INDEX IF NOT EXISTS` 为旧库补建；空查询按 `accessedAt` 倒序取前 N 与分页排序由部分索引覆盖，不再每次全表排序（本机 10 万条源记忆基准：空查询整页 1.7–1.9s → 0.9–1.2s，2 万条 0.39–0.42s → 0.18–0.23s，桌面侧同时消除逐候选本地库点查）。**对消费者**：零公开面与行为变化，仅新增 SQLite 索引；只读打开不建索引，未写过该库的旧库在首次写模式打开或宿主下次打开工作区时补建，此前仍按旧路径全表排序。验证见台账 `MEMORY-ACCESS-INDEX-1`。

- **角色包 `memora宝` 补多成员工作区路径口径（`ASSISTANT-MULTI-ROOT-RULES-1` / 桌面 DSK-404 / ADR-155）**：`role-packs/memora宝/rules.md` 两处补充——`create_session.paths` 在多成员工作区用 `list_work_sessions` 返回的 `workspace.members` 成员 id 作前缀（`.` 表示整个工作区，不猜目录名、不省略前缀）；交付自检里改过的文件路径在多成员下带成员 id 前缀。**对消费者**：只改模型可见的角色包规则文本，不改工具闭包、公开导出、运行时逻辑与默认单根行为；不传 `projectRoots` 的宿主/角色包使用方式不变。验证见台账 `ASSISTANT-MULTI-ROOT-RULES-1`。

## [10.0.0] · 2026-12-24

> **版本号判定：major**——依据（SEMVER-GATE 形态 2「合法输入语义反转」· B 类受众静默变化）：`9.0.0` 包内 MCP 桥接工具「注册即暴露」，同一份合法角色包 manifest 在 `10.0.0` 下变成「须把 server 挂载到该角色才对模型可见」。A 类受众（直接 import 的 TS 消费者）为纯增量（形态 4：新增 `resolveMounts` / `findDanglingMounts` / `NO_SKILL_MOUNT_REF` 导出，`registerTool` 第三参 `options.source` 可选），**B 成立即 major，即使 A 不成立**。区间（`v9.0.0..HEAD`）导出面零删。
> **B 受众迁移（同一份合法 manifest 该怎么改）：manifest 侧零改动**——挂载表**不进**角色包 manifest，改在宿主用户级设置 `memora.mounts`（`{ rolePack, kind: 'server' | 'skill', ref }[]`，一条记录一个物件，主键 `(rolePack, kind, ref)`）里为该角色补 `kind: 'server'` 记录。宿主首次启动会弹一次二选一：「保持现状」= 把有效存量 server 挂到当前角色（与升级前等价）/「我自己重新分配」= 默认不挂。技能侧无迁移：用户级技能无记录时默认全挂，有记录才收窄（取消到最后一个时写空集哨兵 `NO_SKILL_MOUNT_REF = ''`，不回退成默认全挂）。
> **对 C 受众（内建宿主）**：`hosts/memora-vscode` 已同代适配（`MCP-MOUNT-HOST-1` 起装配期 / 角色切换期经 `resolveMounts` 单点对账）。

### Added（内核）

- **会话授权（S2 · 暴露面来源 a）**：`ToolExecutor.setSessionGrant(names)` 允许宿主把「本会话临时指定」的 MCP 工具名集下穿执行器；与 `toolMounts` 并列且为 OR，只穿透暴露面，不穿透组面前置否决 / `allowOnlyTools` / `denyTools` / 只读闸（只读包下仍返回 `[ERR:TOOL:READONLY_DENIED]`）。`publicMemberSurfaceGuard.test.ts` 与 `toolSurfaceMounts.test.ts` 同步守卫。另导出 `NO_SKILL_MOUNT_REF`（空集哨兵：显式「一个技能都不挂」的挂载记录 `ref`，`resolveMounts` 跳过），供宿主权限页把技能从默认全挂切到显式空集。**对消费者**：不调用 `setSessionGrant` 即与旧行为逐字一致。

- **挂载治理审查修复的内核口**（`MCP-MOUNT-REVIEW-1` · 方案 §15「审查回写」）：① `SkillManager.poolSkillNames`（只读 getter）——用户级技能目录扫描成功过的全部技能名（含被项目级同名覆盖者），作为「用户级技能池成员」唯一真源，宿主权限页据此判成员与悬空，不再从合并列表按层自推；② `resolveMounts(rolePack, mounts)` 返回新增 `skillMountExplicit: boolean`（该角色存在任意 `skill` 记录，含空集哨兵），宿主三处重复判据统一消费此字段；③ 新增导出 `findDanglingMounts(mounts, pool)`：悬空记录唯一判据（角色包 / server / 技能三类；空集哨兵永不悬空；`pool.skills` 不可知时跳过技能类，防误删）。`publicApiSurfaceGuard.test.ts` 快照同步补登 `findDanglingMounts` 与此前漏登的 `NO_SKILL_MOUNT_REF`。**对消费者**：纯增量（新导出 + 返回对象多一字段），不消费新字段则行为逐字不变。

### Changed（内核）

- **BREAKING**：MCP 桥接工具不再「注册即暴露」——须由用户把对应 server 挂载到当前角色才可见（`docs/方案-MCP与全局技能归属治理-20261222.md` §5.1 / S1a）。`ToolExecutor.registerTool` 新增可选 `source: 'host' | 'mcp'`（缺省 `'host'`，既有宿主原生工具行为不变）；MCP 注册入口显式传 `'mcp'`，判定链按来源二分：`'mcp'` 未命中角色挂载展开集即对 LLM 不可见、执行闸同拒，`toolWhitelist === null` 不再构成对 MCP 的放行。新增 `AgentOptions.toolMounts` / `AgentOptions.skillMounts` 与 `resolveMounts(rolePack, mounts)`（宿主对账唯一解析点）、`ToolExecutor.explainToolSurface()` 诊断出口；`SkillManager` 新增挂载维度（只约束用户级技能，未启用时默认全挂 = 现状等价，技能侧无迁移）；`ToolExecutor.setToolMounts` / `SkillManager.setMountedSkills` 支持运行期更新；`RolePackManager.onRolePackActivated` 由单槽改为多监听订阅（同一激活态可挂多个监听者，单个抛错不影响其余）——宿主据此在切角色包后即时重算挂载面。**对消费者**：升级后既有 MCP server 的工具默认不可见，首次启动弹一次二选一（保持现状：挂到当前角色 / 我自己重新分配）。
- **未暴露工具的执行闸回喂改为按挡下层精确归因**（`MCP-MOUNT-GAP-1` · 方案 §8.3 #3）：此前五轴收窄共用一段笼统原因；现经唯一判定链 `exposureBlockLayer` 取首个挡下层，非 `mount` 层复用 S0 同源原因，`mount` 层回喂可操作提示（指路「设置 → 角色权限」或输入区「本会话 MCP」，仅提示、不自动挂载、不新增事件 / 控件）。**对消费者**：只改模型可见的拒绝文案，`[ERR:TOOL:NOT_EXPOSED]` 前缀与 `blocked / not_exposed` 语义不变。

## [0.18.0] · 2026-12-25 · 宿主

> **随包内核代次 = `10.0.0`**（同批先发；esbuild 内联 `dist`，宿主打包时内联当期内核）。**版本号判定：minor（0.x 线例外，见下）**——按 SEMVER-GATE 形态 2「合法输入语义反转」，MCP 工具由「注册即暴露」收紧为「须挂载到角色才可见」判 **major**；本版实发 **0.18.0（minor）**，与内核 `10.0.0`（major）同批，按 0.x 线惯例以 minor 承载不兼容变更。⚠️ **这是行为收紧，不是纯 bugfix**：已安装宿主升级后，既有 MCP server 的工具默认不再进入模型工具列表，未挂载时调用会被执行闸拒绝（`[ERR:TOOL:NOT_EXPOSED]`）；升级要做的 = 首次启动弹窗选「保持现状」（自动把有效存量 server 挂到当前角色，与升级前等价）或「我自己重新分配」，也可在设置 `memora.mounts` 或「角色权限」页逐角色授权；技能侧无迁移。**承担方与举证** = 已安装宿主用户（VS Code Marketplace / Open VSX 升级路径），有首次启动二选一迁移弹窗、`memora.mounts` 用户级可手编设置与本区 B 受众迁移说明兜底；台账 `**版本例外**` 行见 `MCP-MOUNT-HOST-1`。除 BREAKING 外，本区新增「角色权限」页 / 会话授权 / 三档数据清理 / 对话面板内容列单点收口等属新行为与新形态，既有命令 / 配置键 / 远程协议零删除。本区收 `vscode@0.17.0..HEAD` 区间内**用户/消费者可感知**的宿主改动：区间 77 笔（`git log vscode@0.17.0..HEAD --oneline`，2026-12-25 实测），触及 `hosts/` 32 笔，归并为下述 16 条；纯测试、纯注释、纯台账、纯门禁/CI、纯文档的提交一律不收。部分条目同时改内核，内核侧行为见 `10.0.0` 内核区。

### Added（宿主）

- **「角色权限」设置页（S1b · 挂载管理）**：设置新增 `permissions` 页签，按角色列 MCP server 与用户级技能挂载；只写用户级设置 `memora.mounts`，不写 MCP 配置 / 不连接 server（连接与审批仍在 MCP 设置页；两页互相跳转，MCP 页只留「管理角色挂载」入口）。用户级技能无记录 = 默认全挂；取消某角色最后一个技能时写空集哨兵 `NO_SKILL_MOUNT_REF`，不再回落默认全挂。悬空记录（角色包已删 / server 或技能不在池）标出并可一键清理。新装 MCP server「进池即弹一次」：当前角色三选一（挂当前角色 / 挂全部工作角色 / 先放着），无当前角色二选一；「全部工作角色」不排除只读包，逐包写 N 条记录，文案说明只读角色仍只能用只读工具。角色包编辑页不出现任何 MCP / 全局技能挂载控件（文案守卫）。
- **输入区会话授权（S2）**：输入区状态行新增轻入口与常驻 pill（有授权即显示、一键撤销 ×，无授权不占位），可把「当前角色未挂载」的池内 MCP server 临时授权给本会话；只覆盖工具、不覆盖技能，粒度 = server。授权只存宿主内存、随会话清空、不落盘，不改变模型路由依据。池内未连接但配置有效（停用 / 失败 / 待连）的 server 也列入面板并标「未连接」，勾选时先弹一次确认，确认后才启用配置并触发热更，确认 running 才写入授权（失败走既有 notice / failureLedger 通道）；`invalid` 配置不列。
- **挂载治理审查修复（`MCP-MOUNT-REVIEW-1` · 方案 §15「审查回写」）**：① 角色权限页技能池改读内核 `poolSkillNames`，被项目级同名覆盖的用户级技能不再从池中消失 / 被误判悬空可清理，并显示「被项目级同名技能覆盖」状态与说明（取消用户级挂载不会移除项目级同名技能）；池不可知时不判技能类悬空且拒绝技能写入。② 悬空判定统一调内核 `findDanglingMounts`（删宿主自写判据）；装配期 `assemble.ts` 6.3.1 新增 `warnDanglingMounts` 告警日志（只写日志，不阻断装配、不自动删）。③ `host/mounts.ts` 三个写口（`upsertMounts` / `removeMounts` / `writeRoleSkillMounts`）共用一条进程内串行队列，堵「读-改-写」并发丢写；前任务失败不阻断后续。④ 「该角色有无显式技能记录」三处重复判据改读 `resolveMounts().skillMountExplicit`。⑤ 修复 S1b/S2 新增样式遗留的 `tokensClosure` / `narrowWidthGuard` 守卫红灯（`sessionGrantStyles.ts` 的 3 个幽灵令牌 `--bg-secondary` / `--border` / `--shadow-lg` 改回既有 `--surface-card` / `--border-panel` / `--shadow-modal`，`--font-sm` 回退值 12px→11px，常驻 pill 的 `max-width` 补 `min(200px, calc(100vw - var(--sp-6)))` 视口兜底；两处一次性面板尺寸按 C 类补账，`--lh-` / `--line-` 新增合法消费计数同步：裸值 29→31、lh 67→68、line 103→105）。**对消费者**：修复权限页误报与并发丢写，无配置格式变化。

- **面板装配与握手可观测**（`STALE-DOC-AFTER-HOST-RESTART-1` 的取证面）：审计日志新增 `webview_assembly{stamp}`（每次装配一行，戳与烙进 html 的是同一个值）与 `webview_ready{at}`（每次 `ready` 一行）。判据因此可机检：装配之后必须跟一条 ready；「装配了却没有 ready」就是旧文档没换、页面再也不会握手。两行都由 `panelSelfCheckOps` 写（唯一审计出口，不新增通道、不判 UI 状态）。另把 `panel_selfcheck_timeout` 的 `waitedMs` 从「回填阈值常量」改为**实际等待**（`Date.now() - sentAt`），这样「准点触发」与「定时器晚了几分钟」在日志里不再同形。**对消费者**：遇到「发了消息面板不动」，日志里能直接分辨是没装配、装配了没握手，还是握了手没回放，不必再靠人肉盯面板。

- **「恢复初始状态」升级为三个清理范围（ADR-052）**（`USER-DATA-RESET-3BTN-1`）：设置页「安全」tab 与命令面板从 1 个入口变 3 个，各自是独立**端点**而非同一动作的粒度调节——① **配置与凭据**（原按钮，清理逻辑与四通道顺序逐字保留，只改文案说清真实范围）；② **项目会话与记忆**（清所有项目 `projects/<项目键>/` 下的会话 / 轮次 / 记忆库 / 附件 / 输出 / 投影 / 台账，并连带清旧布局目录的同一批条目，否则下次启动会被迁回来；配置与凭据、`meta.json` / `.lock` / `.memora/` 全部保留）；③ **全部清空**（删整个用户数据根 `~/.memora`，连同 `no-workspace/`、旧版 `<根>/.memora` 这类不在任何类别清单里的残留，并同时跑 ①，因为 globalState / SecretStorage / 用户设置 / globalStorage 不在根里）。新命令 `memora.resetProjectData` / `memora.resetAllUserData`。删除前先释放已装配实例的库句柄（`memories.db` 是打开中的 WAL 库，Windows 上删打开中的文件必 `EPERM`），句柄释放失败则一个字节都不删；`$MEMORA_HOME` 被设成盘符根 / 家目录 / 工作目录时拒绝执行。**对消费者**：想只清记忆和会话、保留模型配置与 API Key 时，不必再被迫「全清后重新配置」；原先那个按钮的文案不再声称「项目数据完全保留」——它只清配置与凭据，会话与记忆确实保留，但这句话在三档并存后必须说清是哪个范围。

### Changed（宿主）

- **对话面板内容列由 `body` 单点收口**（`CHAT-COL-ANCHOR-SSOT-1`）：此前 720px 阅读列宽只覆盖部分子元素，顶部身份条 / 工作台抽屉 / 标题条等仍是全宽，面板出现「限宽列」与「全宽块」两种风格；现列边距由 `tokens.ts` 的 `--chat-col-inset` 单点定义、`body` 的 `padding-inline` 一次消费，所有流式子元素（含消息区、输入卡、审批确认卡）自然同列，会话入口卡按标题文字自然伸缩并与气泡同左缘，滚动条与圆点导航条同侧。**对消费者**：宽视口下全面板对齐为同一列，窄视口自动退回 12px 内距；真机复验口径见台账 `CHAT-COL-ANCHOR-SSOT-1`。

- **角色权限页技能状态徽章区分「已禁用（全局）」/「未挂载（本角色）」**（`MCP-MOUNT-GAP-1` · 方案 §9-10）：全局停用的技能标「已禁用（全局）」；未全局停用但未挂载到当前角色的技能标「未挂载（本角色）」并取消绿色启用态，不再在未勾选复选框旁显示「Enabled」。另补真实 `assembleAgent` 挂载接线测试（6.3 装配期收窄 / 7.1 角色切换重算；`MCP-MOUNT-COVERAGE-1`），并把 `extension.ts` 的 `onDidChangeConfiguration('memora.mounts')` 分支抽到 `host/mountsConfigChange.ts`、补行为单测与源码锚定接线守卫（`mountsConfigChange.test.ts`，3 例），`MCP-MOUNT-COVERAGE-1` 闭合。**对消费者**：仅文案与测试，无行为变化。

- **MCP 设置页只保留连接与审批，挂载归属移交「角色权限」页（S1b）**：MCP 页不再展示「哪个角色能用」，新增「管理角色挂载」跳转；空态文案改为指向 Settings → Role permissions 并说明未挂载工具不进模型工具列表。写口侧 `host/mounts.ts` 新增 `upsertMounts`（一次写盘批量记录级合并）、`removeMounts`（按主键删除并返回实际删除数）、`writeRoleSkillMounts`（替换某角色显式技能集，空集写 `NO_SKILL_MOUNT_REF`）；`mcpServerOps` 新增 `onServerAdded` 回调（新增 / 导入 server 成功后触发进池弹窗，编辑既有 server 不触发）。

- **BREAKING：MCP 工具须挂载到角色才对模型可见**（`MCP-MOUNT-HOST-1` / `MCP-MOUNT-KERNEL-1` · S1a，`docs/方案-MCP与全局技能归属治理-20261222.md`）：此前 MCP server 一连接，它的工具就进每个会话的模型工具列表；现拆成「可用池 / 挂载 / 会话授权」三层的第一段落地——池 = `memora.mcpServers` 全部 + 用户级技能；挂载表 = 用户级设置 `memora.mounts`（machine 作用域，可手编，不进角色包 manifest），每条记录 `{ rolePack, kind: 'server' | 'skill', ref }` 只挂一个物件。MCP server 默认不挂：每个角色只看见挂载到它的 server 的工具；切换角色包、改 `memora.mounts`（设置页或手编 settings.json 均可）即时重算可见面，不重启 MCP 子进程。用户级技能默认全挂（该角色有显式 `skill` 记录才收窄）。首次启动若已有存量 server 且挂载表无任何 server 记录，弹一次二选一：保持现状（把有效存量 server 挂到当前角色，行为与升级前等价）/ 我自己重新分配（默认不挂）；存量清单按运行时同一口径归一（trim、跳过停用 / 非法 / 重名）。同时「未声明能力 = 放行全部」的外延收窄为只指内置特权工具——池内 MCP 工具仍须挂载。**对消费者**：升级后既有 MCP 工具默认不可见，按首次弹窗选择或在 `memora.mounts` 里授权即可恢复；技能侧无迁移。

### Fixed（宿主）

- **设置面板内「管理角色挂载」与「返回 MCP」按钮点击无反应**（`MCP-TAB-NAV-DEAD-BUTTON-1`）：两颗按钮发出的 `open_settings_tab` 消息此前只有对话面板消费，设置面板的消息路由漏了同一分支，点击零反应且无报错；现补上分支并复用 `memora.openSettings` → `openSettingsAt` 唯一入口，与对话面板同口径。**对消费者**：MCP 页与角色权限页可互相跳转，2026-12-24 真机已确认通过。

- **扩展宿主重启后，新轮送达却不上屏**（`STALE-DOC-AFTER-HOST-RESTART-1`，2026-12-23 真机）：宿主重启会重跑 `resolveWebviewView`，而 `render()` 之前只在自愈时烙时间戳，正常装配产出的串与旧文档**一模一样**——VS Code 对同一串 html 的重复赋值**不重置文档**，于是旧文档活过宿主重启，却再也不会发 `ready`。`ready` 是唯一的回放入口，旧文档不发它，回放就永不发生：宿主按自己的会话继续路由，页面停在旧内容，真机表现为「回复已落盘 `complete`，面板一帧不动，整窗 Reload 才补出来」。改法：`chatPanel.render()` 去掉 `reload` 形参，**每次装配恒传 `Date.now()`** 作身份戳（`buildChatHtml` 只是多烙一枚注释，不新增消息或通道），自愈路径与正常装配回到同一写点。托管页（编辑器页）未动——它有自己的就绪时序，未按同判据验证过。**对消费者**：重启扩展宿主后不必再手动 Reload Window 才看得见新对话。

- **审计写入「卡住」与「写成功」外观完全一样**（`WEBVIEW-RENDER-STALL-1` 的取证链在 2026-12-23 真机上整条断在这里）：`RemoteAuditLog.record()` 只 `await sink.append()`，而 sink 的 append 第一句是 `await fs.promises.mkdir()`。当天窗口里 `remote-audit.log` 一行都写不出来，五层探针把范围压到底：`initPanelAudit` 被调用且目录正确、`auditPanel` 收到 `panel_selfcheck_run`/`panel_selfcheck_report`（`log=true`）、`append` 也被调用且目标路径正确，**却零异常零文件**；把写入换成同步直写同一路径仍然没有文件，后台 200 ms 轮询 20 s 也没捕捉到文件瞬间存在。唯一自洽解释是那个 `await` 没有 settle（探针证明了「进入了 append」，其后的同步写既没执行也没报错）——于是「写了」与「一个字节都没写」在外部没有任何差别，`record` 的 catch 永不触发，`log` 默认 noop 再把唯一线索吞掉。改法：① `createAuditSink` 的目录改成首次 append 时**同步建一次**（`mkdirSync` recursive + 一次性标志），`append` 只剩一次 `appendFile`；② `record` 给 append 加 `AUDIT_WRITE_TIMEOUT_MS = 5 s` 上限，超时即判「这条没落盘」并走既有日志出口（`record` 仍永不 reject，审计不拖垮桥）；③ `initPanelAudit` 增加日志落点参数，激活期接 `memoraOutput`。**对消费者**：审计一旦写不进去，「Memora」输出通道会留下明确的失败记录，不再出现「命令说已写出、文件里什么都没有」这种只能靠猜的状态。

- **助手席位切角色包仍会被「切到内存里」**（`ASSISTANT-PACK-SILENT-RESET-1` 的另一半）：写入点的强制只保证**盘上**不落非固定包，而切包是「先改活实例、再写盘」两步——用户点选后 `agent.switchRolePack()` 已经生效，随后的 `updateSessionMeta` 才把盘上写回固定包，于是出现「盘上是 `memora宝`、这一轮的 Agent 却按新包作答」的分裂；旧实现连一句提示都不给，用户只看到「选了又变回去」。改法：切包动作在**动手之前**问席位判据（新增 `WorkspaceSessionStore.seatRolePackPinFor()`，只是既有私有判据的只读露出面，不复制比较逻辑），助手席位收到非固定包名即拒绝并向界面投同一条纠正提示（与写点共用 `assistantRolePackResetNotice` 这一个构造点），活实例与盘面因此天然一致。**对消费者**：在助手会话里切角色包会当场得到「这个席位固定用 `memora宝`」的说明，不再出现「切了好像生效、重开又变回来」。本条由代码推演定案（真机仅验过写点纠正，未验过切包前置拒绝）。

- **面板自检「没收到回报」在日志里看不出来**（`WEBVIEW-RENDER-STALL-1` 取证面补口）：真死循环（页面永不返回）与「还没跑完」在 `remote-audit.log` 上同形——只有一行 `panel_selfcheck_run`，事后无从区分，只能靠两段对照反推。改法：每次下发指令同时武装一条 `blockMs + 30s` 的兜底等待，超时补写 `panel_selfcheck_timeout{seq,blockMs,waitedMs}`；回报到达即撤，视图已销毁则**不写**（页面被关掉不是卡死，判据就地从视图读口现读，不另存「面板已销毁」布尔）。**对消费者**：遇到真卡死时日志里会有一条明确的「这次的回报没来」证据，不必再依赖时好时坏的 Webview DevTools。

- **「全部清空」会把未清干净的目录报成成功**（`USER-DATA-RESET-3BTN-3`，真实 vsix 窗口实测发现）：`skills/` 删除重建后仍留着一个 0 字节旧技能文件，而整条命令按成功走完并自动重载——`rm` 返回成功只是「调用没报错」，不等于目录已空。改法：删完 `readdir` 数一遍（新增 `assertDirCleared`），非空即抛错并列出残留文件名，落到失败分支（提示 + 4 秒重载）。同批把「全部清空」的保留项清单补全：设备身份密钥（`SecretStorage` 的 `memora.remote.identity.v1`）与扩展审计日志（`globalStorage\remote-audit.log`）不被清也不属用户数据，原文案「只保留项目配置与项目设置」与实测不符，确认框与设置页说明已同步写明。**对消费者**：点「全部清空」后若个别目录没删净，会明确报出残留文件名而不是假装回到首装态。

- **三档清理在真机上必失败 / 半删 / 失败后面板报内部错误**（`USER-DATA-RESET-3BTN-2`，本机 Windows 窗口实测发现）：① 宿主记忆库单例（`hostMemoryStorage`）由宿主持有、`agent.close()` 只借不关，故「当前工作区有会话」时清理永远死在 `memories.db` 的 `EBUSY` 上；② 因 `readdirSync` 是名字序，失败前已把同项目 `attachments` 删掉（报错了但附件没了），另一项目被整体清空；③ 失败不重载，面板缓存指向已关闭实例，再发消息直接报「Agent 未初始化 / 请先调用 init()」；④ `Reset failed: {0}` 中文误译为「初始化失败」。改法：释放句柄时连带关闭记忆库单例（与 deactivate 同款）；删除顺序把 `memories.db` 及其 `-wal`/`-shm`/`-journal` 排到最前，删不掉则一个字节不删；失败分支同样重载窗口（提示显示 4 秒，完整原因落输出通道）；译文改「清理失败：{0}」。**对消费者**：开着对话点清理不再「报错但数据半删」，失败后窗口自愈，不必手动关闭重开。

## [0.17.0] · 2026-12-21 · 宿主

> **随包内核代次 = `9.0.0`**（同批先发；esbuild 内联 `dist`，宿主打包时内联当期内核）。**版本号判定：minor**——项目运行时数据迁至用户目录（ADR-051，用户可见的数据位置变化 + 启动自动迁移）、停止硬出口 / 看门狗、ask 同体卡与设置页宽度收口等属新行为与新形态；既有命令 / 配置键 / 远程协议零删除。本区收 `vscode@0.16.0..HEAD` 区间内**用户/消费者可感知**的宿主改动：审查起点时区间 46 笔（`git log vscode@0.16.0..HEAD --oneline`，2026-12-21 实测），触及宿主 src 22 笔，归并为下述 13 条（含发版 CI 首跑暴露并修复的 1 条）；纯测试、纯注释、纯台账、纯门禁/CI、纯文档的提交一律不收。部分条目同时改内核，内核侧行为见对应内核版本区。

### Added（宿主）

- **项目运行时数据迁至用户目录 `projects/<项目键>/`（ADR-051）**（`RUNTIME-DATA-USERDIR-1` · `47d0f9e1` / `f226b542`）：会话、轮次、记忆库、附件、工具卸载输出等本机私有数据从 `<工作区>/.memora/` 迁到 `$MEMORA_HOME`（缺省 `~/.memora`）下的 `projects/<项目键>/`；项目内 `.memora/` 只留配置与资产（`config.json`、`skills/`、`role-packs/`），不再随 `git add -A` 进仓库。旧数据在启动时一次性迁移（含无工作区旧数据），迁移失败不激活、目标已有数据不覆盖；旧版插件读不到新目录，降级需手工回迁。**对消费者**：升级后首次打开项目自动迁库；随包文档与设置页「恢复初始状态」说明同步指向新位置。

- **启动期清扫崩溃残留轮 + 收场幂等闸**（`PENDING-ROUND-SWEEP-GAP-1` · `ebe7c39b` / `e93fcb98`）：宿主激活时调用内核 `sweepStalePendingRounds`，把被会话引用但无进程在写的 `pending` / `error` 轮收场为 `interrupted`；打捞与清扫接上 `requireUnsettled` 幂等闸，双窗口并发不会叠第二份终态。**对消费者**：崩溃后打开会话不再永久停在「执行中」。

- **停止做成唯一硬出口**（`STOP-HARD-1` · `427942ba` / `f64c1d88`）：任何相位点停止都能落地——入口判据放宽、宿主按 controller 判定、无相位时幂等归位并提示；abort 后 3s 看门狗强制收场（清运行态 + interrupted/done + error 留痕），且不会误杀停止后新起的一轮、挂题时走弃题收场。**对消费者**：模型卡死时点停止不再毫无反应。

- **ask 提问区与输入卡同体**（`ASK-DOCK-1` / `ASK-DOCK-2` / `ASK-PICK-1` / `ASK-PLACEHOLDER-TONE-1` · `3b3b2d4d` / `9ee9b951` / `4aab1096` / `bc710d9d`）：ask 卡从消息流搬到输入区正上方并与输入卡收进同一容器；选项改编号行，点选 = 预填进输入框（再点同一条撤销，预填字弱化显示），提交统一走发送键；只能点选的题占位改引导口吻（手机端同句对齐）；活动入口 `#dockChip` 改为「有事才现」。**对消费者**：作答手势只剩一个，不再同屏两个文本入口。

- **状态入口迁到上下文占用环**（`ENTRY-ON-RING-1` · `a79a371c`）：环可见时点环开状态抽屉（角标 `+N` / 未读圆点，hover 提示「点环查看」），环不可见时回落 chip，两者不并存。**对消费者**：左上角不再凭空冒出孤立按钮。

- **设置页宽度收口**（`SETTINGS-WIDE-1` · `54572225` / `6f5947f2`）：新增 `--settings-col-w` 令牌，设置页内容列、页签与添加 API 弹窗同源限宽 720（窄视口随 `100vw` 收缩），不再按侧栏时代宽度挤成窄条或横跨整屏。

- **角色包键盘可达**（`ROLES-KEYBOARD-A11Y-1` · `e3aacc8b`）：角色卡进 Tab 序列，Enter 等价打开详情，焦点可见复用设置页既有范式。

### Fixed（宿主）

- **暂停取消撞上已生效暂停时的假提示**（`PAUSE-RACE-1` · `49f7e6c9`）：取消分支按真实会话状态分派文案——本轮已挂起时明说「点继续即可续跑」，不再谎称「任务已结束、暂停未生效」。

- **角色卡「全部工具」说两遍**（`SETTINGS-CHIP-DUP-1` · `60c05eea`）：能力面 chip 与策略 chip 同文案并排的重复渲染已去重（默认态不占位，只读与常驻维度照常保留）。

- **读感与文案修正**（`UI-READABILITY-1` / `MEM-FOOTER-COPY-FACT-1` · `e3aacc8b`）：设置/记忆/技能/作品四页页脚说明字号 10px→11px、记忆页「清理过期」降为描边次级按钮、助手在编辑器标签页内加内容列宽上限；记忆页页脚「按重要度排序」改为事实陈述「按最近更新时间排序」。

- **用户级数据重置说明对齐新数据目录**（`RUNTIME-DATA-USERDIR-1` 同批）：确认弹窗与安全页说明不再声称记忆/会话在 `.memora/`，改为指向用户数据目录 `projects/<项目键>/`；宿主 README 两语数据存储表同步改写（项目 `.memora/` = 配置与资产；运行时数据在用户目录）。

- **POSIX 崩溃后会话锁回收失败**（`RUNTIME-DATA-USERDIR-1` 随迁缺陷 · 发版 CI 首跑暴露）：ADR-051 把锁 socket 放进用户数据目录后路径超过 `sun_path` 上限被 libuv 静默截断，强杀进程后残留 socket 按完整路径 `unlink` 落空、重试仍撞 `EADDRINUSE` ⇒ 新窗口拿不到锁。修：POSIX 锁 socket 改放短临时目录 `<tmpdir>/ml-<uid>/l-<digest>.sock`（digest 仍含数据目录 + sessionId，隔离不变），Windows 命名管道不动。

- **随包内核代次对齐 `9.0.0`**：LLM 请求与 web 工具不再走宿主补丁版 `fetch`、用户主动中断不再被报成超时等内核修复随本版生效，详见内核 `[9.0.0]` 区。

## [9.0.0] · 2026-12-21

> **版本号判定：major**——依据（SEMVER-GATE 形态 2「合法输入语义反转」· B 类受众静默变化）：`ProjectManager.initProject()` 产出的 `ProjectContext.memoraDir` 不再是 `<projectPath>/.memora`，改为宿主注入的 `dataDir`；锁文件 `.lock`、上下文卸载 `outputs/`、作品投影 `work-projections.json` 随迁至该目录（`resolveMemoraDir` 删除）。同区间其余改动为兼容扩张（新增导出 + 可选参数）与缺陷修复。区间（`v8.0.0..HEAD`）导出面零删。**对消费者**：直接 import 内核且依赖「`memoraDir` = 项目内 `.memora`」的调用方，请把项目运行时数据目录传给 `dataDir`（项目内 `.memora/` 只留配置与资产）；内建宿主（`hosts/memora-vscode`）已同代适配（ADR-051：运行时数据迁至用户目录 `projects/<项目键>/`）。

### Breaking（内核）

- **`ProjectContext.memoraDir` 改指宿主注入的 `dataDir`，锁 / 输出卸载 / 作品投影随迁**（`RUNTIME-DATA-USERDIR-1` · **消费者可感知 · 无编译错误**）：此前 `initProject()` 把 `memoraDir` 拼成 `<projectPath>/.memora` 并在此落 `.lock` / `outputs/` / `work-projections.json`；现删除 `resolveMemoraDir`，`memoraDir = this.agentDataDir`（构造时传入的 `dataDir`）。**对消费者**：若宿主依赖内核往 `<projectPath>/.memora` 写锁或卸载产物，把该路径作为 `dataDir` 传入即可保持原布局；若把 `dataDir` 指向用户目录（如第一宿主 `projects/<项目键>/`），项目内 `.memora/` 只剩配置与资产。升级动作：检查 `new Agent({ dataDir })` / `ProjectManager` 的 `dataDir` 与后续读 `ctx.memoraDir` 的位置。

### Added（内核）

- **`sweepStalePendingRounds` 从包根导出**（`PENDING-ROUND-SWEEP-GAP-1` · **消费者可感知 · 入口扩张**）：启动期把「被会话引用、但没有任何进程在写」的 `pending` / `error` 轮收场为 `interrupted`，解决崩溃残留轮在不再打开的会话里永久停在「执行中」的问题。跳过三条判据：无会话引用（孤儿归 GC）/ 本次启动之后创建（可能是另一窗口的新轮）/ 轮文件 mtime 距今不足静默阈值（缺省 120s）；收场复用 `MessageHistory.appendInterrupted`，不自造第二份终态；依赖与结果类型不进包根（按参数结构传对象、按返回值取字段）。**对消费者**：不调用它的既有行为逐字不变；宿主可在激活期紧邻孤儿清扫挂一次。
- **`IRoundStore.save(round, opts?)` 与 `MessageHistory.appendInterrupted(roundId, opts?)` 增可选参数 `requireUnsettled`**（收场幂等闸）：为真且盘上已是终态（`complete` / `interrupted`）时拒绝写入，防双窗口同时清扫 / 打捞把第二份终态叠上去；不传 = 既有「历史只读」闸原样（`checkpoint` 读改写不受影响）。**对消费者**：接口扩张为可选参数，旧实现不改也能编译运行；自定义 `IRoundStore` 若要参与幂等语义需自行实现该参数。

### Fixed（内核）

- **出站 HTTP 不再直连宿主补丁版 `fetch`**（`ADR-048`）：VS Code 扩展宿主把 `globalThis.fetch` 换成代理感知的补丁版，该补丁在部分宿主进程会永久挂住且 `AbortSignal` 不生效；新增 `resolveHostFetch()`（`src/utils/hostFetch.ts`，不进包根）——宿主暴露 `__vscodeOriginalFetch` 时直连原始实现，否则回落全局。LLM 请求（`openaiCompatible.ts`）与 `web_fetch` / `web_search` 的 `fetchWithDeadline` 共用这一份解析。**对消费者**：在 VS Code 宿主内不再受代理补丁挂死影响；Node / 其他宿主行为不变。
- **用户主动中断不再被报成「LLM 请求超时」**：外部 `signal` 已 abort 时先于超时分支判掉，改抛「LLM 请求已停止」（同为 `AbortError` 的两种来源不再混归因）。
- **随包文档与源码注释对齐运行时数据目录布局**：`memora-api-reference.md` 与 `memora-接入指南.md` 里「锁固定落 `<projectPath>/.memora/.lock`」「`memoraDir` = `.memora/`」「项目数据隔离在项目自己的 `.memora/` 下」等旧陈述按现行实现订正；`projectManager` / `lockManager` / `workProjection` / `inMemoryRoundStore` 四处注释同步。

## [0.16.0] · 2026-12-19 · 宿主

> **随包内核代次 = `8.0.0`**（同批先发；esbuild 内联 `dist`，宿主打包时内联当期内核）。**版本号判定：minor**——输入归属双轨新增「补到本轮」显式入口与排队轨道、远程协议扩张 `queuedInputs` 下行 / `draft_set` 上行 / 队列编辑命令，属 SEMVER-GATE 形态「入口 / 协议扩张」；不启用远程控制时本地路径既有行为不变。本区收 `vscode@0.15.1..HEAD` 区间内**用户/消费者可感知**的宿主改动：区间 225 笔（`git log vscode@0.15.1..HEAD --oneline`，2026-12-18 实测），触及宿主 src 47 笔（触及 `hosts/` 目录 49 笔），归并为下述 13 条；纯测试、纯注释、纯台账、纯门禁/CI、纯文档的提交一律不收。部分条目同时改内核，内核侧行为见对应内核版本区。

### Added（宿主）

- **输入归属双轨：运行中默认排队开新轮，「补到本轮」显式补充**（`INPUT-DUAL-TRACK-1` · `8ffa28cd` / `a1105971` / `2bdaef13`）：此前唯一输入口在轮运行时 = 补充进当前轮、空闲时 = 开新轮，一个入口两套心智模型，用户不知道打的字去了哪。现在默认输入一律进排队、本轮收场后自动开新轮，想续当前轮改点显式「补到本轮」；暂停 / 插话 / 暂停后补充三条既有路径全部保留，刚点暂停的 pausePending 窗口仍走插话不被排队吞掉。**对消费者**：运行中发指令的归属由自己显式选择，不再被系统按状态猜。

- **排队文本的撤回与草稿保护**（A9 / A6-d · `93420747` / `aad105db` / `fb5a1e59`）：停止时排队文本撤回回填输入框，不再静默吞掉已提交的文字；撤回下沉到运行控制域，面板 / 手机 / 主控 / 远程桥四条停止入口全覆盖——此前只有面板入口撤回，手机停止后队列留内存、下次收场会被自动发出，用户看不见这条幽灵待发。停用、归档、删除会话时排队文本并入既有草稿（跨重启可读），删除会话给带条数的可见提示。**对消费者**：排队中的文字不会因停止、关面板或删会话凭空消失。

- **手机端排队与草稿的读写面**（S1 / S2 / S3 · `ee621404` / `156c6427` / `173c6b17` / `ed650b09` / `c15f7721`）：快照与增量下发 `queuedInputs`，手机能看到当前排队了哪些输入；草稿带 `revision` 版本读面 + `draft_set` 上行（版本冲突返回 conflict、旧文本一字不动）；接入 `remove_queued_input` / `clear_queued_inputs` 两条队列编辑命令。首版给纯下行排队读面造的 caps 门控经复核为伪门控（下行未知 kind 手机侧本就兜底），已撤改为恒下发。**对消费者**：手机上能查看、清理排队项，跨端同步输入草稿且不会互相覆盖。

### Fixed（宿主）

- **远程审批卡中途被抹、事后清不掉**（`REMOTE-SNAPSHOT-PENDING-CONFIRM-1` · `79baf1a8` / `0dab842e`）：快照与 status 增量从不携带宿主的待裁决计数，「相位不是待审批 ⇒ 清卡」条件恒真，审批卡和角标在跑一轮的中途就被抹掉；会话列表又只在 pending>0 时写 `pendingConfirmCount`，手机「计数为 0 才清卡」的分支在真实链路永不触发。改为快照恒写该字段（含 0，省略 = 旧宿主），手机侧计数为 0 才清卡、正数只校角标。**对消费者**：审批卡在途中不消失、裁决完毕后能正常清掉。

- **崩溃残留轮打捞：跨天会话捞不回 + 归属口径订正**（`6f594760` / `dd484e46`）：打捞日期此前由调用方按会话 id 前缀猜，跨天会话的残留 pending 轮永远捞不回（真机三个 pending 轮即此因）；现改按会话 `roundIds` 枚举残留轮（不限创建日），只收当前会话自己的轮，不碰其他窗口在跑的轮（未传 `roundIds` 的旧调用路径仍按 `dateKey` 单日过滤）。同批订正「残留轮由 GC 兜底」的错误口径（引用中的 pending 轮不进 GC 面，只有会话被删后才回收）并补打捞归属回归闸。**对消费者**：重启后中断的轮（无论哪天创建）在打开所属会话时能正确恢复显示，既不丢也不会收走别的会话的轮。

- **撞顶 / 截断 / 交付失败不再静默成「已完成」**（`d8102b66` / `b479d28f` / `e27a6e96` / `ad80402c` / `b4749f02`）：撞步数上限、被输出上限截断、空响应 / 半截调用的轮此前都显示「半截正文 + 已完成」；现在正文气泡尾有一行「未完整」标记，判据收敛到单一入口、实时与重放同源（刷新 / 切会话后不丢），交付失败轮改记 interrupted 并有中文落定通知。**对消费者**：一眼分清「说完了」和「没给全」，托管轮被截断时也不会被当成完整交付转述。

- **排队输入不会被自动发两遍，重放不丢排队显示**（`0372fd31` / `e272c38d`）：drain 自动开新轮的收场会再次触发 drain，而该条尚未出队，同一条排队输入被自动发两次；改为「取走即离队」（在途不在队列），在途期间停止不回填、撤回 A 不吞 B，同步拒收时保留条目并给可见告警。重放渲染整块移到 reset 之后，历史回看不再被抹掉排队内容。**对消费者**：排队指令只发一次，回看历史仍能看到当时排了什么；删除会话后的在途回填直接丢弃，不会复活已删会话的队列槽或给它落草稿。

- **作品登记失败不再谎报成功**（`369a5e8b`）：宿主用 truthy 判真，而内核 `registerWork` 返回已是判别联合，path-denied / list-malformed / write-failed 三种失败同样返回对象 → 弹「Work registered: undefined」并回推刷新。改按 `reason === 'registered'` 判定，失败因由进输出通道，守卫是类型系统（改回 truthy 则 tsc 立即红）。**对消费者**：登记失败能看到真实原因，不再假成功。

- **搜索面两处误报修复**（`8068cdca` / `97c38e68`）：搜索失败此前占条数位、宿主证据块渲染「Results: 1」，把失败说成搜到一条——降级标记改进证据轨，伪结果不进 count/titles。搜索策略探针此前把内核「所有端点失败」的聚合异常当结论返回，差分分支永远进不去，「策略配错」被误诊成「所有端点都失败」；修复后主策略异常先存后用、照常进差分。**对消费者**：搜不到时不会被告知「找到 1 条」，配错搜索引擎能拿到可行动的诊断。

- **Windows 原子写占用失败重试**（`HOST-ATOMIC-WRITE-EPERM-1` · `e272c38d` / `4e0b0e47`）：固定 `.tmp` 名导致同目录并发互踩、Windows 上 rename 覆盖被占用文件报 EPERM；改为 pid+uuid 临时名、排他创建、占用类错误短退避重试、失败清理临时文件。备份 / zip 提交 / 回滚 / 恢复标记四处换名收成单一 `renameWithRetry`（非占用错误码立刻抛，不把权限真拒拖成超时）。**对消费者**：保存瞬间偶发的「文件被占用」不再造成写失败。

- **全量自查修复：会话导航、润色定向与投影保留**（`f6a8e3aa`）：修会话切换代际与失败回滚、整批历史严格预读、live/replay 持久字段合并；润色执行面外置并按发起会话与请求 id 回执；统一 ask 底部兜底卡、删除重复的 clarify 输入路径；补存储引用完整性、扫描锁、远程短名别名判据、MCP 日志脱敏与旧配置迁移回滚。**对消费者**：切会话不再串代际 / 丢数据，润色结果回到正确会话。

### Changed（宿主）

- **草稿清空改墓碑 + 存储版本锚点**（`ad8fc0ac`）：清空草稿不再删键，改写 `{text:'', revision+1}` 墓碑，旧客户端拿 base=0 写回旧稿会收到 conflict 而不是把清掉的稿子复活；新增 `.memora/schema-version.json` 锚点，高于本版的数据读写全拒并打日志（读路径不落盘、拒读时连回收站清理都不做；闸口覆盖三处主存储的 load/save、会话 journal 追加/整写/删除、Round 删除、派活账本读写与记忆库装配入口）。**对消费者**：清掉的草稿不会被旧版本悄悄写回；跨版本混用时宁可明确拒绝也不损坏数据。

- **远程队列编辑命令换 `queued_input` 词根**（`REMOTE-QUEUE-KIND-RENAME-1` · `79baf1a8`）：`remove_pending_item` / `clear_pending_queue` → `remove_queued_input` / `clear_queued_inputs`——旧名与 webview 编辑内核插话队列的命令同名，两个通道两个下游，靠守卫钉住只是把风险往后推；双仓 8.0.0 同版发、不留兼容期。**对消费者**：仅在手机与 PC 版本错配时可见，需同步升级手机端。

## [8.0.0] · 2026-12-19

> **版本号判定：major**——依据见下三处破坏性；其中两处**不产生编译错误**（B 类受众：照收旧值、行为悄悄变），按更严的一类定档。区间（`v7.7.0..HEAD`）内的**导出面零删**（`src/index.ts` 仅新增一个类型），破坏全部落在返回形状 / 参数面 / 收场语义三处非符号级位置。**逐项改法与 30 秒自查见[升级指南 7.x → 8.0.0](docs/memora-升级指南-7.x-到-8.0.0.md)**。本区同时收录区间内已落地但此前从未在版本面登记的行为收紧——不补记会让「升级后行为变了」无处可查。

### Breaking（内核）

- **`registerWork` 返回面改为判别联合**（`WORK-REGISTER-RESULT-1` · **消费者可感知 · 编译期红**）：`Promise<WorkProjectionEntry | null>` → `Promise<RegisterWorkResult>`（`reason` 四态：`registered` / `path-denied` / `list-malformed` / `write-failed`，只有 `registered` 带 `entry`）。旧形态把三种失败成因塌缩成一个 `null`，宿主分不出「该换路径」还是「该重试落盘」。**对消费者**：`=== null` 判定需改写为 `switch (reason)`；`RegisterWorkResult` 与 `UnregisterWorkResult` 同源词表，判定只走 `reason`，不设 `ok` 布尔。

- **`run_project_script` 超时参数改名并换单位**（`TIMEOUT-UNIT-1` · **消费者可感知 · 静默破坏**）：`timeoutMs`（毫秒）→ `timeout_seconds`（秒；缺省 60、同步上限 600）。旧键不在新 schema 里，早期分支会**静默回落 60s**（长脚本被提前强杀、日志上像「自己挂了」）；本版补齐为**当场报参数错误**并给出「除以 1000」的换算建议，不再静默。`run_command` 未变（仍 `timeoutMs` 毫秒）；两条工具目前异名异义，手册已明写不可互抄。**对消费者**：凡给 `run_project_script` 传过 `timeoutMs` 的提示词模板 / 宿主脚本必须改成秒值并除以 1000（`tsc` 抓不到，见升级指南 §3）。

- **「已 `complete`」不再等价于「交付完整」**（`DELIVERY-FERMINUS-1` · **消费者可感知 · 指标语义收紧**）：撞步数上限、输出被截断的轮仍以 `complete` 收场（「撞顶 = 交付没给完，不是失败」），但带 `step_limit_reached`（且 `done.incomplete === true`）/ `output_truncated` 证据；交付失败（空响应 / 半截工具调用 / 请求失败 / 流中断）改记 `interrupted`，不再静默成已完成。`isRoundSuccessful` 的语义已收窄为「`status` 面判据」——用它判「用户拿到了完整答案」即把 incomplete 记成 success。**对消费者**：凡「这一轮算不算成功交付」的判定，改调本版新增的 `judgeRoundDelivery` / `isRoundDeliveryComplete`（或读 `metrics.deliveryComplete`）；`metrics.success` 保持原义（流程跑完没有），**不随本版改语义**——它同时是宿主「提醒 / 补派 / 摘要」等成功副作用的闸门，收紧会把截断轮的收尾动作一并砍掉，属于换一种伤法。

### Added（内核）

- **`RegisterWorkResult` 从包根导出**（§十六 承诺面同批登记）：需要显式标注返回类型时可直接 `import type`，不必再用 `Awaited<ReturnType<...>>` 推导。
- **`ToolErrorCode.NOT_FOUND`**：与 `FILE_NOT_FOUND` 分列（「路径在、内容里没有」vs「路径不在」）。穷举 `switch` 的调用方需补分支（`tsc` 的 `never` 检查会提示）。
- **`AgentOptions.messages.deliveryFailureNotice`**（可选钩子）：收尾不可交付时按 `reason`（四值）生成提示文案，宿主可覆盖为本地语言；不接则用英文默认。
- **`ProcessMetaPayload.model`**（可选）：轮 meta 记录本次调用所用模型显示名；旧数据缺省即「不知道」，不推测、不回填。
- **`judgeRoundDelivery` / `isRoundDeliveryComplete` 从包根导出**（`DELIVERY-COMPLETE-1`）：证据面的交付完整性单一判据，返回 `delivered` / `step-limit` / `truncated` / `delivery-failed` / `not-complete`（`delivery-failed` 优先于另两档，撞顶与截断并存时撞顶优先）；状态面仍走 `isRoundSuccessful`，两者不许互替。宿主据此写入下面的新指标字段。
- **`@zooique/memora/roundStore` 子路径导出**：`roundStore` 是零运行时依赖的纯叶子模块，宿主 webview 浏览器包据此复用 `judgeRoundDelivery`（不拉入 Node 内核 barrel）；包根导出面不变。
- **`RoundEvidenceEvent` 新增 `delivery_failed`**：交付失败轮的收场是 `interrupted`，与「用户主动停」在 `status` 面完全同态；本证据（`payload.reason` 四值 + 可选 `detail`）是盘面上唯一能分开两者的点，也是 `judgeRoundDelivery` 给出 `delivery-failed` 档的依据。空响应另有 `empty_response` 证据记「为什么空」，两条证据不合并。
- **`ProcessMetricsPayload.deliveryComplete`**（可选）：与 `success` 正交的「交付是否完整」信号——撞顶 / 截断轮会是 `success: true` + `deliveryComplete: false`。缺省 = 未求值（旧数据 / 盘面缺轮），读方**不得按 true 解释**；不还原、不回填。

### Fixed（内核）

- **随包文档与代码相反处订正**（`DOC-FACT-ANCHOR-1`）：`ThinkingPhase` 值域（`'recalling'` 已随召回链退役，实际为 `assembling|processing|llm_calling|archiving`）；`run_project_script` 的超时口径与缺失参数；`run_command` 超时单位说明；`CodeExecutionOptions.timeoutMs` 的缺省（120s 兜底，非「默认 30s / 最大 120s」）；后台任务参数名；`registerWork` 示例返回形态；§14.1 错误码表缺 `NOT_FOUND`；接入指南写死「N 种错误码」。**这类漂移全部落在三个既有文档守卫的盲区**（它们只比标识符、不比值域/数值/计数），故新增 `docFactAnchorGuard` 把四类事实钉到代码真源（值域读类型声明、参数名读工具 schema、数值调行为、错误码双向比集合），并已用变异探针实证能红。
- **`isRoundSuccessful` 注释语义订正**：删掉「成功判据唯一收口点」这句越界全称句，改为「`status` 面判据」并写明完整性判据在证据面。
- **`src/index.ts` 注释写错访问器名**：`agent.workProjection` → `agent.works`（真实访问器），免得读者按注释去摸不存在的成员。
- **`pathGuard` 两处符号链接用例静默 `return`** → `ctx.skip()`：无创建符号链接权限时，报告此前记「通过」而断言一条没跑（假绿）。
- **`readBoundedBody` 截断落在多字节码点中间**：退到最后一个完整 UTF-8 序列，不再输出带 U+FFFD 的乱码尾巴；补直接用例（此前仅被 provider 的 mock 间接跑过，函数自身「读到上限即停 + 取消 body」从未被断言）。
- **`atomicWriteFile` 落盘 rename 加瞬时空窗重试**（`ATOMIC-WRITE-EPERM-RETRY-1`）：Windows 上目标文件被索引器 / 杀软短暂持句柄时 `rename` 瞬抛 `EPERM` / `EACCES` / `EBUSY`，此前整笔写入失败（旧内容保住、新内容丢）。现按 20/50/130/300ms 有界退避重试（累计约 0.5s，覆盖不住即认失败抛出）；`EXDEV` / `ENOENT` 立即抛、不重试（跨设备与目录被删靠重试无意义）。原子性语义不变：失败时目标仍是旧内容，临时文件照旧清理。

## [0.15.1] · 2026-12-02 · 宿主

> **随包内核代次 = `7.7.0`**（本版不改内核代码）。**版本号判定：patch**——只修远程控制首次配对的阻断缺陷；远程桥协议帧形状、命令、配置键与既有行为均不变。

### Fixed（宿主）

- **全新电脑 + 全新手机首次配对必失败**（`PAIRING-FIRST-RUN-BLOCK-1` · **消费者可感知 · 首装阻塞**）：三条链叠加——① 一次性口令在 PC 人工批准**之前**就被消费，手机在等待批准时超时重连只剩 `bad_passcode`；② 失败重试会累计限流（含 TLS 半途断开、无口令重连），约 5 次即封禁 30 分钟；③ 封禁只写审计日志，设置页看不到。现在口令只在设备登记成功后消费；只有「确实提供了错误口令」才计失败（未带口令判 `missing`、口令过期、TLS 半途断开均不计）；重新生成配对码立即清零失败计数；设置页「首次配对」区如实显示被封来源数与解封倒计时，并提示生成新码可立即解除。**对消费者**：首装按「PC 生成连接串 → 手机导入 → PC 点允许」一次完成，在批准弹窗上停留超过 4 秒也不再失败；首配失败后直接点「重新连接」即可用同一条连接串重试（口令在登记成功前不被消费，且只留在手机内存）；被限流时能当场看见原因。手机端需同步使用 `0.1.1` 及以后（连接 4 秒 / 批准 2 分钟分段与同串重试均在手机仓）。

## [7.7.0] · 2026-12-01

### Added（内核）

- **轮档案新增「本轮改动文件」快照字段**（`ROUND-CHANGED-FILES-1` · **消费者可感知 · 公开类型扩张**）：`Round` 增可选字段 `changedFiles?: string[]`——轮收场那一刻钉住的本轮改动路径快照（主根相对、POSIX 分隔）。语义边界写进字段注释：只记助手经写盘工具 / 脚本**实际改成功**的文件，不记用户手改与外部进程改动；只覆盖主工作区（`workspaceFolders[0]`）；是历史快照而非 live 未确认改动的真源（后者仍是宿主 `FileChangeTracker`）。零迁移：历史轮缺该字段即「不知道」，不推测、不回填；空改动不落空数组。**对消费者**：不读该字段的既有调用行为逐字不变；宿主采集后 PC 与手机按轮只读展示（用户可见效果随宿主 0.15.0 交付）。

## [0.15.0] · 2026-12-01 · 宿主

> **随包内核代次 = `7.7.0`**（esbuild 内联 `dist`；内核 7.7.0 给 `Round` 增可选 `changedFiles` 快照字段，本版宿主负责采集与展示，用户可见效果由本版交付）。**版本号判定：minor**——新增命令 `memora.remoteDevices`、设置页「远程控制」入口与远程桥协议帧族（SEMVER-GATE-1 形态 4「入口 / 协议扩张」）；不启用远程控制时，本地对话路径与既有命令、既有配置键行为逐字不变。远程控制的开关与监听端口存用户级持久状态，**不新增 VS Code 配置键**。本区收 `vscode@0.14.0` 之后动 `hosts/` 的 68 笔提交（去 `docs(` / `test(` / `style(` / `chore(` 后按功能簇归并）。

### Added（宿主）

- **设置 › 远程控制页**（`REMOTE-LAN-1` · **消费者可感知 · 新入口**）：状态台显示已启用 / 监听端口 / 已配对 N 台 · 在线 M 台；启停开关；内网监听端口可配（1024–65535，优先级 = 显式 > 保存值 > 环境变量 > 推荐 47831，端口被占如实报错而非回退随机端口）；「首次配对」与「设备档案」分区——一次性配对码 5 分钟有效、一台手机一条，设备档案长期有效、撤销后需重配；新增「手机端」卡片给下载入口（指向 releases/latest，不绑版本号，手机端发版无需改插件）。**对消费者**：不用远程控制的人看不到任何变化；启用后可从手机接管当前工作区会话。

- **手机配对与重连**（`REMOTE-LAN-1` / `REMOTE-RECONNECT-1` · **消费者可感知 · 安全面**）：TLS 证书指纹身份 + 一次性口令配对串（内含证书 DER），支持 3 台设备上限、一码一身份；配对串可附对外地址与候选端点（家宽公网场景）；连接串 v2 支持「一次授权永久重连」（单设备策略 + 设备在线状态），重启后自动重连、不必重新配对；新配对默认档 = 完整控制（approve），已存在设备的档位不迁移、不改写。隧道档（Mode T）只留代码口子：绑定回环、配对串须走用户自配的对外地址，未配时 fail-closed。**对消费者**：配一次即可长期用；档位默认更宽，但既有设备不被静默降级或升级。

- **手机端操作面**（`REMOTE-APP-1` / `REMOTE-STOP-MOBILE-1` / `REMOTE-INTERJECT-MOBILE-1` / `BLOB-CHANNEL-CONTRACT-1` / `REMOTE-FS-BROWSE-1` · **消费者可感知 · 远程桥**）：手机可发消息、停止、插话、直接新建会话（可选角色包）、看会话列表（`lastOutcome` 接真）；审批问答闭环打通（attention 下行 + confirm_answer 上行，审批挂起时手机可直接答复）；手机发图经桥落盘换回真 ImageRef 后进入既有输入链（提案不进 `input.attachments`、不造假回执帧，落盘失败只记日志、正文照发）；按需回看图片走 blob 通道（64KB 分片）；新增工作区文件面 `fs_list` / `fs_read`（词法包含 + realpath 双闸、隐藏段拒绝、NUL 二进制嗅探、单次读取上限，**仅 LAN 档声明能力位**，回环档不开文件面）。**对消费者**：手机上能完成「看—说—批—停」整条链路；文件面只读、只列工作区、不跟随符号链接。

- **流式正文与富增量**（`REMOTE-RICH-DELTA-1` / `REMOTE-DELTA-WATERMARK-1` · **消费者可感知 · 远程桥**）：回环桥切片 → 订阅联动（turn 变更即推快照）→ 快照接 live 取数口 → 流中 250ms 富增量 + 回放窗、水位补洞、流中撤回成对收口；用户气泡随轮锚确立即时上屏，不等任务收场。**对消费者**：手机端正文是流式的、断线回来能补齐缺口，不再等整轮结束才看到内容。

- **每轮文件改动清单**（`ROUND-CHANGED-FILES-1` · **消费者可感知 · 随包内核能力**）：PC 对话区底部按轮展示本轮助手实际写成功的文件（主根相对、只读），默认折叠、摘要行点开；手机端同源只读展示。语义边界：只记助手经写盘工具 / 脚本改成功的文件，不记用户手改与外部改动；只覆盖主工作区；是轮收场那一刻的历史快照，不是未确认改动的 live 真源。**对消费者**：一轮改了什么不用再翻 diff 历史；缺该字段的历史轮不显示、不推测。

- **工具行参数级卡片**（`TOOL-CARD-BODY-2` · **消费者可感知 · webview**）：对话里工具行的展开体改为参数级卡片（长字段摘要 + 原始参数可折叠），长命令截断不再撑破卡片。**对消费者**：跑长命令时能看到参数，而不是一坨被截断的文本。

- **助手页引用会话（读摘要）**（`SESSION-REF-1` · **消费者可感知 · 协议扩张**）：附件行新增「引用会话」chip（标题 · sid 尾段、按 sid 去重、发送即清），docContext 注入 `[引用会话]` 指针块且只指 `read_memory_summary`、不含原始对话；发送前校验 sid 存在，失效项剔除并给可见警告。**对消费者**：可以把另一个会话的摘要带进当前对话，不会喂死指针。

### Changed（宿主）

- **快照帧收成唯一构造点 + 契约 fixture 新鲜度闸**（前置改造）：远程快照帧改由单一构造点产出并据此生成远程契约 fixture；新增只读校验 `fixtures:check` 进 fast 档——改了快照形状却忘记重生成样本时，提交当场红，而不是等手机端拿旧样本「通过」。**对消费者**：无行为变化；改的是宿主内部构造与门禁。

### Fixed（宿主）

- **新装冷启动下角色与技能不可用**（`FIRST-RUN-COLDSTART-1` · **消费者可感知 · 首装阻塞**）：草稿页无会话时按设计不装配 Agent，而设置页的角色 / 技能 / 开关 / 刷新都把数据源绑在已装配 Agent 上 ⇒ 首装用户看到空列表与假的「装配失败」提示。现角色列表 / 详情 / 保存 / handoff 共用 `rolePackManagerForRead`（已登记实例 → 冷启动目录加载器），技能改两态数据源（冷启动复用草稿页同一份三源聚合），`ensureAgent` 在「草稿 + 无会话」时静默返回。**对消费者**：装完就能选角色、看技能，不用先发一条消息。

- **配好 LLM 后输入区模型列表仍为空**（`FIRST-RUN-MODEL-PICKER-1`）：`chat_providers` 原先只在「Agent 已装配」分支推送，草稿页配好模型后选择器仍是空快照、只能重载窗口。现在未装配且面板已打开时按 ProviderStore 重推，已装配分支仍走原热刷新（保住 `is-new` 差集语义）。**对消费者**：首次配置完模型立刻能在输入区选到。

- **无法删除当前激活的 Provider**（`PROV-DELETE-1`）：删除时同步清空激活态，不再留下指向已删 Provider 的激活值。**对消费者**：可以正常删掉正在用的模型配置。

- **LAN 首次配对死路 + 握手层无限流**（`REMOTE-RECONNECT-1`）：修正首次配对走不通的判据，并补齐握手层限流与审计。**对消费者**：新手机第一次配对能一次成功。

- **远程文件面把缺失文件误报成越界 / 权限**：改为如实返回 `not_found`。**对消费者**：手机上点开已被删除的文件，看到的是「不存在」而不是「没权限」。

- **手机发图落盘异常拖垮正文**（`PHONE-IMAGE-DISPLAY-1` 同族）：落盘失败只记日志、正文照发；桥层图片张数边界同步收紧。**对消费者**：图片有问题不等于消息发不出去。

- **远程契约审计六处带伤**：按审计结论逐处修正（帧构造点、档位门、回执与投影边界等）。**对消费者**：修的是契约边界，正常路径行为不变。

- **Prettier 格式欠账**：补齐前几轮遗留的格式漂移（full 门禁 `format:check` 拦下的文件）。**对消费者**：零行为变化。

## [0.14.0] · 2026-11-26 · 宿主

> **随包内核代次 = `7.6.0`**（esbuild 内联 `dist`；内核 7.6.0 把润色风格注入做成可选第三参，本版宿主单向接入角色包 `personaBasePrompt`，用户可见效果由本版交付）。**版本号判定：minor**——协议仅两处可选字段扩张（`open_settings_tab` / `settings_switch_tab` 各加 `addProvider?`）、`memora.openSettings` 命令多接可选第二参，旧调用逐字不变；零新消息 type、零必填字段（SEMVER-GATE-1 形态 4「协议 / 入口扩张」）。

### Added（宿主）

- **润色接入角色包风格**（`POLISH-STYLE-1` · **消费者可感知 · 随包内核能力**）：宿主从当前会话角色包装配结果 `personaBasePrompt` 单向读取风格透传给内核 7.6.0 的 `polish()` 可选第三参；切不同角色包润色同一段文本风格有差异、语义不变，未选角色包时与历史行为逐字一致。角色包定义 / 协议 / 命令映射零改动。**对消费者**：润色输出开始体现当前角色包表达风格，无需额外配置。

- **输入区 Row1 加号挂载门**（`COMPOSER-PLUS-1` / `COMPOSER-PLUS-HIT-1` / `COMPOSER-PLUS-FLAT-1` / `COMPOSER-PLUS-VISUAL-1` · **消费者可感知 · webview 交互**）：最左 `+` 一处收拢技能 / 图片 / 引用文件，修折叠技能容器吞点击；技能菜单内联进加号面板一步直出（隐藏 treedd 退役）；面板宽度按真机红框 280→264→192 收敛、动作项带图标、搜索框分层。**对消费者**：输入区更整齐，选技能从两步变一步。

- **模型弹窗「添加模型」一步直达 + 菜单宽度弹性**（`MODEL-PICKER-ADD-1` / `CONFIG-MODAL-FIT-1` · **消费者可感知**）：设置页新增弹窗限高滚动、模型名单行省略；深链新增模型保存后焦点回对话侧栏并给「刚保存的那个」加 `is-new` 角标（`DEEPLINK-RETURN-1` / `MODEL-PICKER-NEW-1`）。**对消费者**：从模型菜单加模型无需再手动找设置页，返回后能一眼认出新加的项。

- **对话工具行成功态文件链接**：工具行成功态复用 `open_ref` 展示可点文件链接（白名单 + 成功门双重约束）。**对消费者**：跑工具生成文件后可直接从对话点开，不用切资源管理器。

### Fixed（宿主）

- **输入区 Row1 视觉与语义归位**（`COMPOSER-GEOM-1` / `COMPOSER-FORM-1` · **消费者可感知 · 纯 CSS / DOM 属性**）：控件统一 28px 正方、Skill 与模型均显名、润色改四角星 / 图片改相框、润色左缘分组缝由 16px 收至 10px（真机反馈驱动，守卫已钉死）。**对消费者**：同排控件高度一致、图标语义与交付一致、模型名与润色星之间不再空旷。

- **润色空态禁用与无障碍**（`POLISH-EMPTY-1` / `POLISH-A11Y-1`）：输入框无文字时润色按钮置灰，运行中不再误禁用（改判为只按有无输入判定）；loading 态补 `aria-busy`。**对消费者**：空输入不再触发无效润色，读屏用户可感知忙态。

- **文件改动确认条主位态外框**：恢复主位态三边 `var(--line-solid)` 外框。**对消费者**：确认条在浮动层叠场景下边界清晰。

## [7.6.0] · 2026-11-26

### Added（内核）

- **文本润色支持可选角色包风格注入**（`POLISH-STYLE-1` · **消费者可感知 · 公开入口扩张**）：`TextPolishManager.polish(text, signal?)` 增可选第三参 `styleHint?: string`；`buildPolishMessages` 同步接受风格文本，按 600 字符截断（截断点单点在内核），仅在提供风格时把 prompt 里「不修改语气、风格」那条改为条件化并追加风格段，同时强调忽略 persona 中的工具调用 / 提问 / 流程指令。**对消费者**：不传第三参的既有调用 prompt 逐字不变、结果逐字不变；宿主单向从当前角色包 `personaBasePrompt` 取风格传入（角色包定义、协议 type、命令映射零改动），本版只发布内核能力，用户可见效果随宿主版本交付。

## [7.5.1] · 2026-11-25

### Fixed（内核）

- **内置角色包 `匠码工程师` 目录名改为 ASCII**（`VSIX-PATH-COLLAPSE-1` · **消费者可感知 · 随包资源路径变更**）：原中文目录名与 `共鸣小说家` 同为 5 个中文字（UTF-8 各 15 字节）。VS Marketplace 服务端解析 vsix 条目路径时按单字节编码解读，非 ASCII 逐字节变成 `?`，两者塌缩成同一个键，宿主发版卡在 Marketplace 那一步并被拒整包。**本版把目录改为 `role-packs/jiangma-engineer`**，`manifest.json` 的 `name: 匠码工程师` 文章不变 ⇒ 角色显示名、已装载状态、工具与技能面全部逐字不变。**对消费者**：按目录路径引用该包的自定义代码须改用新路径；按 `manifest.name` 引用者零变化。**npm 发布通道本身不受此问题影响**（tar 无「按名建字典」的解析环节，7.5.0 带同名中文目录已成功发布）——本版只为让 npm 代次与源码内容严格一致。

## [7.5.0] · 2026-11-25

### Added（内核）

- **角色包工具分组与组面收窄**（`PACKTOOL-1` · **消费者可感知 · 公开面扩张**）：manifest 增顶层 `kind`（缺省 `work`，`assistant` 切正向工具组），`act` 增 `disableGroups`（三组闭集）与 `disableTools`（开放集按名收窄）；`ToolExecutor.setToolGroupSurface(...)` 把三组正向名单与禁用集装配进执行器，`isToolExposed` 在**查询期**按组过滤（入口层不预判能力位）。**对消费者**：不声明这些键的包行为逐字不变；`kind` 写错报 `INVALID_KIND` 不静默折叠，未知 disable 条目装配期告警。
- **角色包专属工具：manifest `tools` 声明 + 三键批准闸**（`PACKTOOL-1` · **消费者可感知 · 公开面扩张**）：包可在 manifest 声明专属脚本工具（≤50 项，`impl.type` 仅 `script`），装配期 realpath 防逃逸（Windows 大小写归一）、扩展名推 runtime、算脚本 sha256——任一失败**整包拒绝装载**（坏声明是 error 不是 warning）。**声明 ≠ 授权**：只有批准记录按「包名 + 工具名 + 脚本 hash」三键全等命中才注册给模型，脚本一改 hash 即失效、须重新批准；注册强制 `confirmPolicy:'audit'`（免弹窗不免审计）；批内同名冲突全量放弃、逐个报冲突名；切包先清后注册不残留。执行复用 `runSkillScript`：参数经 stdin 收 JSON、stdout 必须 JSON（非 JSON / 空输出报工具错误且**不回原文**）。新增公开类型 `RolePackTool` / `RolePackToolApproval` 与 `Agent.setRolePackToolApprovals()`；`reloadConfig('rolePack')` 重载后按新 hash 重放工具面。**对消费者**：无 `tools` 声明的包零变化；`runSkillScript` 的 `stdinData` 为可选第 8 参，缺省行为逐字不变。
- **首个助手角色包 `memora宝`**（`ROLEPACK-KIND-CONSUMER-1` · **消费者可感知 · 新增随包资源**）：manifest 声明 `kind: assistant`，工具面只放 `orchestrate` 组（会话管理），不含写盘 / 执行 / 挂起工具；`persona.md` / `rules.md` 承载 Router 调度纪律（派活只写 mandate、提问代答、如实回报、不可逆操作交回用户）；`rules.md` 另定四段式汇报（结论 / 证据 / 未闭合 / 下一步）、证据三来源标注、「受理 ≠ 完成」，提问代答对不可逆题留用户决定（`ASSISTANT-REPORT-GRADE-1`）。**对消费者**：角色包列表会多出该条目；它是独立包，`memora助手` 保持工作角色包与兜底契约身份不变，工作会话降级链零变化；助手会话绑定与宿主名单退役的判据见台账 `ROLEPACK-KIND-CONSUMER-1`。

- **派活字段契约订正：追认 `text` 并补齐必填性**（`DESIGN-B2-TEXT-DRIFT-1` · **消费者可感知 · 随包规则订正**）：`memora宝` 的规则原写「title / paths 可选」，与派活工具的实际契约相悖——`rolePack` / `title` / `text` / `paths` 四键必填，其中 `text` 是 Worker 首轮唯一收到的指令（`mandate` 落 `workOrder` 作语义边界，不回传首轮）。已改为「四键必填 + `mandate` 派活时必填」（`mandate` 是 Worker 唯一的语义边界：要解决什么、不解决什么），并写明 `text` 只写「这一轮做什么」，不写文件 / 命令 / 实现路径。同时删去「证据来源含『我自核』」——助手包没有读工具，该来源不存在。**对消费者**：按旧规则省略 title / paths 会被工具直接拒收；其余包的派活行为零变化。
- **派活协议注入与 `mandate` 解耦**（`DECOUPLE-1` · **消费者可感知 · 提示词行为**）：交回协议与收场自报两段原先挂在「有职责边界」上，而 `mandate` 是可选的 ⇒ 派活不填边界时两段静默不到 Worker（工具不报错、行为降级）。现判据改为「本会话是不是派活开出的」= `declaredPaths` 非空或 `workOrder` 非空——`declaredPaths` 由 `create_session` 四键必填的 `paths` 写入，比可选 `mandate` 可靠；职责边界段本身仍只在 `workOrder` 非空时出现（技术范围 ≠ 语义边界）。**对消费者**：派活未写 `mandate` 的 Worker 从此也能收到交回 / 自报协议；自助与普通会话提示词逐字不变。

## [0.13.1] · 2026-11-25 · 宿主

> **随包内核代次 = `7.5.1`**（内核 7.5.1 仅把内置角色包目录名改 ASCII，见内核区；本版宿主无功能变更）。**版本号判定：patch**——零功能变更、零协议变更、零新增入口。

### Fixed（宿主）

- **vsix 中文路径塌缩冲突致 Marketplace 发布失败**（`VSIX-PATH-COLLAPSE-1` · **消费者可感知 · 发布通道可用性**）：0.13.0 打出的 vsix 含 `role-packs/共鸣小说家` 与 `role-packs/匠码工程师` 两个各 5 个中文字的目录（UTF-8 同为 15 字节）；Marketplace 服务端解析 vsix 条目路径时按单字节编码解读，非 ASCII 逐字节变成 `?`，两者塌缩成同一个键，服务端抛 `An item with the same key has already been added` 拒绝整包——本地 `vsce package`、Open VSX（Java 侧）均不报错，故障只在 Marketplace 那一步暴露（0.12.0 能过是因为当时只有一个 5 字中文目录）。**修法**：`匠码工程师` 目录改为 ASCII 名 `jiangma-engineer`（`manifest.json` 的 `name` 仍是权威身份，角色显示名与已装载状态不变；`memora助手` / `memora宝` 因被 `BUILTIN_FALLBACK_PACK` / `ASSISTANT_ROLE_PACK` 及多处测试硬编码而保持原名）；新增打包期守卫 `scripts/verify-vsix-paths.mjs`（挂在 `npm run package` 末尾）复现同一塌缩判据，撞车即 exit 1，把这类故障从「发版时」前移到「打包时」。**对消费者**：功能与 0.13.0 完全一致；Open VSX 的 0.13.0 已存在且不可重发，本版为补齐 Marketplace 的唯一通道。

## [0.13.0] · 2026-11-25 · 宿主

> **随包内核代次 = `7.5.0`**（esbuild 内联 dist，内核自身变更见内核区）。本区收 `vscode@0.12.0`（2026-11-23）之后全部动 `hosts/` 的提交中**消费者可感知**的部分（纯注释 / 测试 / 台账整理不逐条列出）——对拍 `git log vscode@0.12.0..HEAD --oneline -- hosts/` 共 **33** 笔、去 `docs(` / `test(` / `chore(` / `style(` 后 **26** 笔，按功能簇归并。**版本号判定：minor**——新增命令 / 配置键 / 设置页入口与角色包工具点选面板（SEMVER-GATE-1 形态 4「协议 / 入口扩张」：不声明新键、不点新入口的既有调用行为逐字不变；协议 `general_setting` 按 kind 复用，零新 message type）。
>
> ⚠️ **〔开发中〕标注沿用**：助手会话 / 派活账本 / Worker 收场整批仍标开发中——本版收口「宿主手写工具名单退役」（改由工具分组派生，真机全绿），其余设计口径仍可能在后续版本调整；标注只作预期管理，不表示未随包发布。

### Added（宿主）

- **角色包工具批准入口**（`PACKTOOL-1` · **消费者可感知 · 新增入口**）：新配置 `memora.approvedPackTools`（**application 用户级，禁项目级**——项目级可被他人提交、静默把第三方脚本授予模型）+ 命令「批准角色包工具」（`memora.approvePackTools`：QuickPick 多选当前激活包的工具、写回三键记录，取消勾选即撤销）。装配期注入 + 配置变更即时同步，批准后无需重开会话。**对消费者**：未批准的包内工具对模型不可见；脚本更新后批准自动失效需重新批准。
- **助手会话固定接入 `memora宝` + 角色包选择只列工作包**（`ROLEPACK-KIND-CONSUMER-1` · **消费者可感知 · 〔开发中〕托管簇**）：助手会话建档与旧数据矫正改指独立的 `kind: assistant` 包 `memora宝`（固定包名真源在宿主 `shared/rolePackKind.ts`，不改内核兜底包契约）；`memora助手` 保持工作包与兜底身份。设置页角色列表 / 聊天页角色列表 / 主控 `list_role_packs` 三处按 `RolePackMeta.kind` 白名单过滤，助手包不进任何选择面（未知工种亦不展示，fail-closed）。**对消费者**：普通会话不再能选到助手包、避免空工具面；助手人格由助手包承载；宝可只读核对会话的语义边界与路径范围（`list_work_sessions` 返回新增 `workOrder` / `declaredPaths`），复用会话改按「摘要或最近派发至少一项可核」判定，不再因缺归档摘要就新建重复活（`WORKSESSION-BRIEF-SCOPE-1` / `SUMMARY-ROUTE-CRITERIA-1`）；宿主手写工具名单本版退役，改由工具定义的 `group` 派生（真机验收全绿）。
- **派活账本上下文补对账键**（`DISPATCH-LEDGER-ID-1` · **消费者可感知 · 〔开发中〕托管簇**）：每轮注入给模型内部用的账本快照，每条前面带目标会话 `sid`（该条已有收场轮时再带 `round`），与「托管会话已落定」通知**同一组标识、同一函数产出**（宿主 `shared/dispatchKey.ts` 单一产地，两处不再各写模板）；同一轮派多条活也能逐条对上号；注入文本另明说这些标识只供对账、不向用户报。**对消费者**：回执与工具契约零变化（不新增字段、不碰 100 字符 sid 互锁、不暴露账本内部 id），宝汇报「这活现在怎样了」不再靠标题猜。
- **派活收场自报四件事**（`WORKER-ARTIFACT-VISIBLE-1` · **消费者可感知 · 〔开发中〕托管簇**）：Worker 的系统段除「越界交回」外新增一条——收场汇报**首段**写清四件事：三态（做完了 / 部分做完 / 没做成）、改了哪些文件（路径，≤5 个）、验证命令与结果（命令原文 + 退出码或通过数，没跑则明写「没验证」）、未闭合项。动因：派活方没有读工具，它判断「完成」只靠 Worker 正文的「实质开头 + 截断」投影，证据写在末尾等于没写。**对消费者**：宝转述「已完成」时能带上可回源的证据，且仍无读权限、只能标「未独立复核」；协议注入按「是否派活会话」判定（`declaredPaths` 非空或 `workOrder` 非空），未写 `mandate` 也照常注入，只是不出现边界段。
- **设置面板新增「常规」页并升为默认首页**（`SETTINGS-GENERAL-TAB-1` / `SETTINGS-GENERAL-HOMEPAGE-1` / `SETTINGS-GENERAL-ITEMS-1` / `ARCHIVE-MODE-TO-GENERAL-1` · **消费者可感知 · 新入口**）：回答语言支持「自动（跟随 VS Code）/ 手动指定」，界面语言给只读说明与原生命令指引；提示音开关、活动指标开关与「复制诊断」按钮进常规卡；会话归档模式入口从记忆卡迁入常规卡（消息仍走 `archive_mode_set` / `archive_mode_status`，行为零变化）。`memora.showMetrics` 写既有键，复制诊断只执行命令不写盘。**对消费者**：打开设置默认见常规页；记忆卡不再有归档模式入口，功能与写入语义不变。
- **对话区文字三档：小 / 常规 / 大**（`SETTINGS-CHAT-TEXT-SCALE-1` · **消费者可感知 · 新配置**）：新配置 `memora.chatTextScale`（application 用户级，默认 `normal` = 现状逐字等价），只作用 AI 正文与用户气泡；工具行 / 输入区 / 设置面板不随档。切换经首帧属性 + 配置变更广播即时生效，不重建 webview；常规卡提供三档单选。**对消费者**：不设置该键的既有行为逐字不变。
- **角色包工具禁用改为可点选的内核内置工具清单 + 制作脚本保留名补齐**（`PACKTOOL-1` / `ASSISTANT-PACK-NAME-RESERVED-1` · **消费者可感知 · 交互面扩张**）：角色包管理页按组展示内核 `builtinToolFaces` 复选框，点选回写 `disableTools` 文本框；清单只列内置工具，框外仍可手输（宿主 / MCP / 包内工具属开放集）；会话管理工具选项标注「仅助手会话」。制作技能与校验脚本的保留名同时挡 `memora助手` 与内置助手包 `memora宝`，同名包无法再被创建顶替。**对消费者**：不必手打工具名；同名创建被拒而非静默覆盖内置人格。
- **内置工作包「匠码工程师」**（`20cf50be` · **消费者可感知 · 新增随包资源**）：面向工程角色的内置包（manifest + persona + rules + 8 份技能稿），声明的 capabilities 从「全开」收窄为常驻集加三项映射工具；写盘 / 任意命令等常驻能力仍受既有裁决链护栏约束。**对消费者**：角色包列表多出一个可选工作包；其余包零变化。

### Fixed（宿主）

- **落定通知加轮级归属闸**（`HOSTED-NOTICE-TURN-OWNER-1` · **消费者可感知 · 真机缺陷修复**）：宝创建的会话里，用户自己接着输入开的 turn 完成后不再误唤醒宝——`noteFlowEnd` 在会话级判据后按 `Round.dispatchedBy` 交叉核对派发方；账本核销与内部注入仍在闸前完成。**对消费者**：只有宝自己盖章的轮次才回执给宝。
- **草稿态首条发送不再被吞**（`DRAFT-FIRST-SEND-1` · **消费者可感知 · 真机缺陷修复**）：flush 建会话后回读新会话 id 再取 Agent，不再因空 sessionId 弹「Agent is not ready」并丢整条消息。**对消费者**：草稿首条一次发送成功，无需先失败重试。
- **常规页三处文案与重复项收口**（`SETTINGS-ANSWER-LANG-LABEL-1` / `SETTINGS-SECURITY-DUP-1` · **消费者可感知**）：中文界面「Automatic」误译「自动归档」拆为独立键，与归档模式的「自动归档」分开；安全卡两个重复的「Adjust in Settings」跳转卡删除，真控件只在常规卡。**对消费者**：语言自动 = 「自动」，归档自动 = 「自动归档」，不再串味或重复描述同一配置。
- **不可逆题超时不代答**（`ASK-TIMEOUT-IRREVERSIBLE-1` · **消费者可感知 · 安全行为补强**）：提问超时后的自动续跑遇到题面 / 选项命中不可逆判据词表（推送 / 发布 / 发版 / 删除 / 覆盖 / 改规则）时不消费、不续跑，保留提问并给可见提示；判据词表与宝代答共用单点常量。**对消费者**：超时不会替你拍不可逆的板。
- **助手气泡与图片的视觉细节**（`FOOTER-GAP-1` / `79c32dc9` · **消费者可感知**）：收紧助手气泡底边到图标行的间距（只在助手形态覆写，self 与基础样式不动）；缩小用户气泡里的图片缩略图降噪。**对消费者**：仅视觉变化，发送与预览行为不变。

## [0.12.0] · 2026-11-23 · 宿主

> **随包内核代次 = `7.4.0`**（esbuild 内联 dist，内核自身变更见内核区）。本区收 `vscode@0.11.0`（2026-11-16）之后全部动 `hosts/` 的提交中**消费者可感知**的部分（纯注释 / 测试 / 台账整理不逐条列出）——对拍 `git log vscode@0.11.0..HEAD --oneline -- hosts/` 去 `docs(` / `test(` / `chore(` / `style(` 后 **116 笔**，按功能簇归并。**版本号判定：minor**——助手形态与工作台新增入口、协议字段扩张（SEMVER-GATE-1 形态 4「协议 / 入口扩张」：新入口不传也兼容，旧调用行为逐字不变）。删去的三条命令（`memora.revokeManagedSession` / `form.assistant` / `form.self`）全部出自 0.11.0 已标 **〔开发中〕** 的托管簇，随该簇收口作废，不构成稳定契约 breaking。
>
> ⚠️ **〔开发中〕标注沿用**：助手形态 / 工作台 / 主控工具面 / 派发与 Hand back 整批仍标开发中——设计口径多处待复核，行为与文案可能在后续版本调整；标注只作预期管理，不表示未随包发布。**撤回项如实记**：区间内曾落地的异步授权三态（`HOSTED-CONFIRM-AUTH-1`）已在发版前回撤（内核三态未进入任何已发版），本版产物不含该流，不作为已实现特性登载。

### Added（宿主）

- **〔开发中〕助手形态按微信心智重排与连续输入上屏**（`72265f86` · `0c66fe6c` · `f02be30d` · `c073e060` · `ef9ce993` · `5072efed` · `6a787ac7` · `b3720945` · **消费者可感知 · 交互面扩张**）：助手页身份条上顶、标题条收起，输入区复用自助能力面并按微信「脱手」模型把发送键恒为发送语义；同轮多段视觉合并为单气泡、相邻 assistant 段等宽拉伸；补充输入「入队即上屏」并按会话投影待发送区快照，避免切会话 / 重启后错位；派发凭证从气泡下独立常显行收进复制底栏（悬停显形），重置低频入口收进工作台抽屉、与「在标签页打开」同款并置于左侧。**对消费者**：自助形态零变化；助手页文案与按钮位置按本版形态，重置仍需宿主确认弹窗。
- **〔开发中〕工作台就地抽屉化与会话卡第三信息形态**（`8ec1832a` · `0ab0daf9` · `7203ea16` · `3012a2fe` · `e7a2fa3c` · `03290819` · `fe90aec9` · `af622d28` · `bcce67c1` · `818c48c9` · `3a4bc221` · **消费者可感知 · 新增面**）：工作台从独立面板并入助手页就地展开抽屉，头部说明行点明两个入口分工；会话条目卡片化、实体化去会话按钮并三档分层折叠已收场活；派活会话卡作为独立第三信息形态按触发轮穿插进对话流（只归助手会话，self 工作会话不投影），按运行态即时出卡、不等首个 tool_result；抽屉补四态着色与就地末轮摘要。新增命令 `memora.openHosted` / `memora.addToAssistant`（右键「添加到助手」复用既有解析链并自动打开助手页）。**对消费者**：会话卡点击直达目标轮；旧独立面板不再恢复空壳，入口收敛到助手页抽屉与命令面板。
- **〔开发中〕派活账本快照与查询汇报**（`ac7fac1b` · `5ee7c439` · `9a091e5f` · `fa1341b6` · `28ea5e24` · `5eb92de0` · `4609a793` · **消费者可感知 · 能力面扩张**）：账本数据层按 create / send 两条路径落盘，create 记账前移并补 `aborted` 终态，send 记账早于起流、起流抛错也留痕；每轮注入账本快照并要求模型用自己的话讲、不丢细节，防模型编造账本外记录；新增只读工具 `get_dispatch_progress` 按目标轮盘上原文汇报派活进展（进行中只报状态，不编造内容）。**对消费者**：不在电脑前也能问出真实进度；账本为空时不注入、不额外输出。
- **〔开发中〕派发承诺对账与回执凭证**（`93a3b06a` · `4fa8647e` · `c2d35087` · `f5f4bb40` · `c4aaea14` · `691762ff` · `3501b5e5` · `e2ae4e91` · `c484cc04` · `8a2ac7e6` · `b1fe555d` · `81867ad2` · **消费者可感知**）：派发受理回执单点判据（业务受理成功才盖章，内核 ok 但业务失败不盖）；同轮多派合并报总数；声称已派而零回执时自动起补派检查；派发前由宿主在正文写清「派给谁、派什么活」并上屏。**对消费者**：气泡盖章统一「memora宝」（`dispatchedBy` 退为纯数据不直接展示），汇报正文引盘上原文而非模型自述。
- **〔开发中〕Hand back 交回协议与 Worker 边界**（`4042eb08` · `d8504a81` · `a1845e26` · `b1439e75` · `00dc525f` · `1d3c3ea6` · `70cfceea` · `ae5f1c8f` · **消费者可感知**）：P1 Router/Worker 分层 + P2 Hand back 骨架钉死通道格式 / 解析 / 消费者，交回规则经宿主常量送达 Worker；岗位纪律进主控工具契约；用户手动打断时 `workOrder` 暂停生效；修复装配层吞掉 `mandate` 导致 `workOrder` 永不落盘。**对消费者**：交回有唯一投递面，Worker 看得见任务边界；工具面切 allow-only 闭合，非授权工具不进装配。
- **文件改动浮层与拖入图片体验**（`e9b4dbcd` · `a327889a` · `83b007a9` · `2fa3f7fc` · `7c20e42a` · `09485f87` · `2421308e` · **消费者可感知**）：浮层加固（单文件回退 / 多语言键面对齐）、文件改动条可展开打开；缩略图点开预览并补资源根、修图片串窗；拖入非图片不再静默开文件，空声明 MIME 交 magic bytes 裁决。**对消费者**：图片拖入与预览同源，误拖不再打断当前会话。

### Fixed（宿主）

- **〔开发中〕托管状态读口与主控工具修复**（`cb8db595` · `ee79becc` · `5a1bdcd6` · `4c38e144` · `05d47ca3` · `37a46255` · `5b223e44` · `14493d8d` · `696e8ec3` · **消费者可感知**）：状态读口补 `readMeta` 端口（缺它 pause / stop / resume / list 四主控静默回落轮次投影）；修工厂裸方法引用致建会话 100% `E_HOST`；派发目标被用户接管态补 fail-open 门禁；确认代批判据改为按轮读 `Round.origin`；ask 续跑锁原位续写锚、一轮只留一个角色名头；唤醒种子按档位分家；后台托管会话提问秒级唤醒创建者代答。**对消费者**：主控四态不再静默错报，会话创建与代答可用。
- **会话与导航稳定性**（`68959b19` · `d2712b6e` · `2fb20f17` · `d941ed5f` · `14c096d9` · `5e40f05a` · `50da7746` · `00e73ed9` · **消费者可感知**）：`roundIds` 改 append-only journal 消除重启丢轮；VS Code 重启不再恢复独立面板空壳；历史记录按最后 turn 时间排序置顶；崩溃打捞补中断成因并改用盘上新鲜读；托管工作会话从用户可见导航隐藏。**对消费者**：重启后轮次与排序不漂移，崩溃轮有可查成因。

## [7.4.0] · 2026-11-23

> **版本判定（SEMVER-GATE-1）**：形态 4（协议 / 入口扩张 ⇒ minor）。取证对已发布 `@zooique/memora@7.3.0` 的 npm 实物解包，与本版 `dist/**/*.d.ts` 逐行对拍：声明 +8 / −1（−1 为内部 `buildSystemPromptPrefix` 签名加两个可选参数的同名替换），主入口零删除；无公开类型收紧、无合法输入语义反转。异步授权三态从未进入 7.3.0，回撤不构成 breaking。

### Removed（内核）

- **回撤未发版的异步授权三态**（`HOSTED-CONFIRM-SOFT-1` · **消费者零影响**）：删 `ConfirmDeferral` / `WriteConfirmationResult` / `WriteConfirmationInfo.verdict` / `BlockedReason.auth_required` / `AuditEvent` 的 `write-deferred` 审计值，以及 `toolExecutor` 四处 deferred 分支与两条 `[ERR:*AUTH_DEFERRED]` 文案。2026-11-17 定案后宿主异步授权流已反向收口，这条三态链成为零消费面；且它**从未进入任何已发版**（引入提交不是 `v7.3.0` 的祖先），故本次回撤**不是 breaking change、不单独占版本号**，下一个内核版本由本区 allow-only 的公共面扩张决定。**对消费者**：7.3.0 及更早版本的公开面逐字不变（本来就没有这三态）；`WriteConfirmationRequest` 恢复为 `Promise<boolean>`，返回 `'deferred'` 的自定义实现（若有）会类型报错——该形态只存在于未发版区间。内核裁决链 `classifyCommand` / `CommandVerdict`、恒拦（`deny`）与恒弹（`always-ask`）判据一字未动。

### Added（内核）

- **托管 Worker 的会话边界 / 状态 / 交回规则进入内核数据面**（P1 Router/Worker · `HAND-BACK-UNREACHABLE-1` · **消费者可感知 · 公开面扩张**）：`SessionMeta.workOrder?` 记录语义边界（解决什么、不解决什么，与 `declaredPaths?` 的技术范围正交），`workStatus?` 取 `'working' | 'blocked' | 'completed' | 'failed'` 四值；内核每轮把 `workOrder` 原文零解释投影给本会话 Worker（`buildWorkOrderContextBlock`），宿主经新增 `AgentOptions.delegationRuleProvider?` 提供交回规则文本——只在存在 `workOrder` 时成段注入，解决「协议原先只在 Router 工具描述里、Worker 收不到」的缺口。**对消费者**：三字段均可选，不传 / 旧会话行为逐字不变；`workOrder` 是事实边界不是权限，`workStatus` 由宿主事件钩子写、Worker loop 不写；读侧遇缺省如实降级，不猜边界或状态。内部 `buildSystemPromptPrefix` 追加两个可选段参数，旧调用不变。
- **工具 allow-only 排他轴**（`KERNEL-TOOL-ALLOW-ONLY-1` · **消费者可感知 · 公开面扩张**）：新增 `AgentOptions.allowOnlyTools?: readonly string[]` 与 `ToolExecutor.setToolAllowOnly(...)`。此前表达「只给这几个工具」只能写 deny 补集，而 `isToolExposed` 先走 `customTools` / 常驻集，新工具与 MCP 桥接工具默认漏进封闭工具面（危险方向是漏，不是缺）。新轴判定排在 `isToolExposed` 首行：未列入的工具既不进提示词清单 / `chatOpts.tools`，执行闸也拒绝硬点名；`customTools` 与 `DEFAULT_EXPOSED_TOOLS` 常驻集不再豁免。空数组 `[]` 是「一个都不给」的显式形态而非默认值。与 `denyTools` 语义互斥，两者同时给出时装配期抛错（fail-closed，避免同一工具两处裁决）。**对消费者**：`undefined`（默认）行为逐字不变；宿主可据此装配封闭工具面（如助手会话只给会话管理工具），宿主接入见台账 `HOSTED-ROUTER-TOOL-SURFACE-1`，不在本版。

## [7.3.0] · 2026-11-16

> 收 **7.2.0（2026-11-12）之后**的内核变更。本版集中扩张「会话与轮次来源」的数据层：`Round.origin` / `SessionMeta.origin`（输入来源，二值、可选、零迁移）、`Round.dispatchedBy`（派发归属）、`SessionMeta.declaredPaths`（开活范围声明），并让 `Agent.chat()` 与 `forkSession()` 把来源透传到落盘与视图投影。另开放 `SkillManager` 导出，供宿主在无会话实例时编目技能池。本片只打通数据层，界面渲染属后续版本。

### Added（内核）

- **`Round.origin` / `SessionMeta.origin` 新增 `'user' | 'hosted'` 来源标记**（`origin` · **消费者可感知 · 数据模型扩张**）：把「这次输入 / 这个会话由谁发起」变成一等字段，供宿主区分真人输入与托管通道输入。`Agent.chat()` 新增可选第 4 参 `{ origin, senderName }`，经 `runChat → prepare → appendUser` 写入 `Round.origin` 与 `RoundMessage.name`；`forkSession()` 新增可选第 3 参传入新会话自身来源（**不从父会话继承**），历史轮的 origin 随 Round ID 指针复制天然保留。零迁移：旧数据的 `undefined` 就地解释为 `'user'`，不回填（回填等于伪造历史）。**对消费者**：两字段均可选，不传或旧数据读取行为逐字不变；`loadRoundBasedMessages` 仍只取 `role/content/attachments`，模型面零影响。
- **`metrics.plan` 新增 `taskTableUpdateCount`**（`5da524cf` · **消费者可感知 · 观测面扩张**）：plan 指标此前只有建表次数（`taskTableWriteCount`），`task_table_update` 的触发率只能人工核对，「建了表却从不推进」判不出来。现按工具名分列累加，一次 update 不虚增 write；不改事件流、不改工具契约，宿主侧零消费方。**对消费者**：`agent.getMetrics().plan` 多出 `taskTableUpdateCount`，既有字段值与含义不变。
- **`Round.dispatchedBy` 记录派发归属**（`15d81031` · **消费者可感知 · 数据模型扩张**）：「这一轮是助手从哪条会话、以什么动作送进来的」此前只在宿主内存，重启即丢、无法反查。现 `Round.dispatchedBy` 记 `{ from, via }`：`from` = 创建者会话 id（不是本轮所属的目标会话），`via` = `'delegate'`（派发到已有会话）/ `'create'`（助手新建会话后的首轮）；`appendUser` 新增可选入参透传。只记**真的落了轮**的动作——被拒 / 超时 / 目标不存在在走到建轮前就结束，天然不写本字段。**对消费者**：可选字段，历史轮没有它，`undefined` 本身就是「不知道创建者」的事实（回填等于伪造）；不读该字段的既有调用行为逐字不变。
- **`SessionMeta.declaredPaths` 记录开活范围声明**（`aeef2c61` · **消费者可感知 · 数据模型扩张**）：托管开活时声明「这条活动哪块路径」，供范围门禁判重叠。声明存会话元数据（创建时与标题同批写入），读侧直接读元数据、**不反推历史轮次**（历史有 60 轮上限，窗口一满声明就查不到）。已规范化（统一 `/`、小写；`''` = 整仓）。**对消费者**：可选字段；`forkSession` 不复制（分叉是另一条活，范围须重声明）；老会话读不到 ⇒ 按「没有声明」如实降级，不猜范围；**记录不是权限**，不表达父子关系。
- **导出 `SkillManager` 供宿主「无 Agent 的配置面编目」**（`8be558a6` · **消费者可感知 · 公开面扩张**）：先例同 `RolePackManager`——装配期由 `Agent` 内部构造，而宿主在**没有会话实例**时（启动落在草稿页）仍需独立扫描 `<configDir>/skills` 做技能清单投影。仅新增导出一项，不新增方法、不改既有签名。**对消费者**：可用 `new SkillManager(configDir)` 只读扫描技能池，需自行按装配期顺序 `load()` → 设禁用集 → `loadExtraDir(...)`（顺序错则同名覆盖方向与装配结果不一致）。

### Changed（内核）

- **`ask_user` 作答回填文案去掉「用户回答」主语**（`781705df` · **消费者可感知 · 语义订正**）：子会话的提问可能由主控代理代答，原 tool result `[ASK_ANSWER] 用户回答：X` 会在它的上下文里写下一句假话（作答者不是用户）。现改为 `[ASK_ANSWER] 回答：X`：只陈述回答本身，不声称是谁答的。`[ASK_ANSWER]` 前缀、tool 配对、提问 / 回答落盘形态均不变。**对消费者**：自助模式下用户本人作答时同句为真、语义不变；差异仅在无人代答的场景下多了一个中性说法。

### Fixed（内核）

- **环境变量缺失时保留 `${NAME}` 占位符，不再替换成空串**（`208eef16` · **消费者可感知**）：此前未设置的变量会被展成空串——`apiKey` 变空后请求 401、`baseUrl` 变空后 `new URL()` 抛错，且从现象看不出是哪个变量缺失。现整段 `${NAME}` 原样保留；刻意不抛配置错误（一个占位符没设不该让整份配置失败）。**对消费者**：配置读出来能直接看到缺哪个变量；已设变量、显式空串、非字符串入参的行为逐字不变。
- **日志脱敏递归覆盖数组**（`78f7e37c` · **消费者可感知 · 安全面**）：`redactSensitiveKeys` 此前遇到数组直接透传，`logger.info({ args: [{ apiKey: 'sk-xxx' }] })` 里的敏感键会原样进日志。现按元素递归脱敏且保持数组形态（不重建为 `{0:…}`）。**对消费者**：数组载荷里的 `apiKey` / `token` 等同样显示为 `[REDACTED]`；对象分支与非敏感值不变。
- **DDG 跳转链接剥前缀兼容绝对地址**（`560210df` · **消费者可感知**）：DuckDuckGo 返回 `https://duckduckgo.com/l/?uddg=…` 时，旧正则只剥协议相对形式，残留的 `https:` 会拼出 `https:https://…` 畸形 URL。现兼容协议相对 / `https://` / `http://` 三种前缀。**对消费者**：绝对地址形态的搜索结果能正常打开，不再产出畸形链接。
- **POSIX 上 `kill ESRCH` 归为「根已先行退出」，中断不再误报终止失败**（`90806c85` · `22759bd8` · `920f9498` · **消费者可感知**）：POSIX 杀进程树时，目标若在终止指令到达前自行退出，`kill(-pid)` 抛 ESRCH，旧实现一律记 `error`，与 Windows `taskkill 128` 归 `alreadyExited` 的语义不对称。现 ESRCH → `{ ok: false, alreadyExited: true }`；中断回调按 `alreadyExited` 分档，已确认根先行退出走 INFO，其余（如 EPERM、目标可能仍存活）仍 WARN。同一处改动的余波：ESRCH 判成「已先行退出」后 `terminationError` 不再留空，补一句原因句（与 Windows `taskkill 128` 同构），避免消费端用 `error ?? '进程树终止未确认'` 把「已先行退出」写成「未确认」、并让 `formatExecutionResult` 拼出重复病句；「已先行退出 ≠ 进程树已清空」的语义边界不变。**对消费者**：`ProcessTreeKillResult.alreadyExited` 在 POSIX 上不再误报；正常竞态不再打「终止失败」WARN，失败结果也总带可读原因。

## [0.11.0] · 2026-11-16 · 宿主

> **随包内核代次 = `7.3.0`**（esbuild 内联 dist，内核自身变更见内核区）。本区收 `vscode@0.10.0`（2026-11-12）之后全部动 `hosts/` 的提交中**消费者可感知**的部分（纯注释 / 测试 / 台账整理不逐条列出）。**版本号判定：minor**——新增形态系统、工作台、主控工具面与多条命令 / 协议入口（SEMVER-GATE-1 形态 4「协议 / 入口扩张」：新字段均可选、新入口不传也兼容，不传新字段的既有行为逐字不变），无删除、无既有默认值变更。
>
> ⚠️ **托管模式相关改动（助手形态、工作台、主控工具面、派发与确认代批、来源标记）整批随本版发布，但标注「开发中」**：设计口径多处仍标「暂定 · 待复核」、判据未全数复核，**行为与文案可能在后续版本调整**——该簇条目标题带 **〔开发中〕**。标注只作预期管理，不表示未随包发布。非托管的通用改动（草稿持久化、列表终态、图标与打包修复）不受此标注影响。远程控制底座（R0）同标 **〔开发中〕**：准入真值表与应答路由已落地，但**入口未开放**（无监听 / 无网络依赖），ask 远程答复半边未实现。

### Added（宿主）

- **〔开发中〕会话与输入来源标记 `origin` 贯通数据层与界面**（`02f09445` · `363d99d4` · **消费者可感知 · 数据模型 + 展示面扩张**）：新建会话、分叉会话、发送输入三处显式写 `'user' | 'hosted'`；轮次持久化白名单登记 `origin`（漏登记会静默丢字段），历史加载 / 运行时 live 轮投影 / 会话列表均透出，`mergeSessionMeta` 按「显式 undefined 不抹既有」口径保护它。界面侧：`origin === 'hosted'` 的用户气泡右上角显示「由 X 发送」（X 取发送者名，缺失走中性文案、不硬编码助手名），会话列表仅托管会话显示助手来源图标，历史重放复用同一渲染入口。**对消费者**：旧数据 `undefined` 就地解释为 `'user'`、不回填；`'user'` / undefined 的气泡与列表零标记，现有界面不变。
- **〔开发中〕托管模式主控工具面（切片）**（`3daed365` · `3538d13c` · `f482f275` · `8843be16` · `3671b626` · `69c051d1` · `eece91d2` · `c1e93f37` · `3cb80418` · `924b3959` · `849d9083` · `61bb9b10` · `0178d05d` · **消费者可感知 · 能力面扩张**）：托管座位的主控装配期新增一组会话工具——`list_work_sessions`（每项带 `status` / `createdBy` / `summary` / `rolePack` / `lastDispatch`，顶层带 `coverage` / `scan`；读不到如实标 `unreadable` 不冒充空闲，状态判据与工作台共用同一份）、`create_session`（**`rolePack` 必填**，缺包回 `E_ROLE_PACK`；出生来源与首轮落 `hosted`）、`send_to_session`（按 sid 派发原文，`E_BUSY` 取目标真实运行态、`E_DENIED` 按调用方 mode 判、宿主故障回 `E_HOST`）、`answer_session_question`（主控代答子会话提问，条数不符整批拒收）、`pause_work_session` / `resume_work_session` / 停止复用用户同一条路径、`list_role_packs`（直读内核 `listMeta()`，不建第二份列表）、`read_memory_summary`（只收 sid、不暴露 roundId，同批 deny 原始 `trace_summary`）。命令面板新增「收回本会话（我自己聊）」：mode 回 `self` 重装、主控工具随装配自然消失，历史轮 `origin` 与标记原样保留，会话运行中拒绝撤销。**对消费者**：主控工具只在托管装配面注册，**非托管会话的工具面与自助行为逐字不变**；所有工具按目标 sid 取既有实例，取不到如实回执、不凭空装配。
- **〔开发中〕开活范围声明与重叠拒绝**（`2d97d564` · `aeef2c61` · `42a3a5d4` · `a586d4a8` · **消费者可感知**）：`create_session` 必填 `paths`（相对工作区根的文件 / 目录，单独一个 `.` 表示整仓 = 自愿独占），规范化与重叠判定单点（统一分隔符与大小写、按路径段判祖先），重叠即拒 `E_SCOPE_CONFLICT` 并回双方 `conflicts`；声明存 `SessionMeta.declaredPaths`（创建时与标题同批写入，读元数据、不反推历史轮——历史 60 轮窗口一满就查不到）。核不清时**如实降级告知**：成功回执必带 `scopeCheck`（coverage / 轮数 / 未声明在跑活数 + 模型可见 note），不再默认「无冲突」、也不再推荐整仓；占写面 = running / waiting / queued / unreadable。**对消费者**：只保证「核得清时重叠不派」——不做文件锁、不做事后对账，文档与回执如实写；老会话无声明按「没有声明」处理，`forkSession` 不继承声明。
- **〔开发中〕工作台 v0：编辑器区只读面板 + 来源反查**（`8ad70d58` · `0b1c2063` · `77a7d415` · `dfaf79bf` · `c03c1d8c` · `794a14e0` · `834ff38e` · `3bf84b1e` · `1859b6d1` · `2123f674` · `49b64c8d` · **消费者可感知 · 新增面**）：命令面板 `memora.openWorkbench` 打开两块只读视图——代理座位身份 + 在管会话清单；清单在重启 / 重建后按代理轮里的 `create_session` / `send_to_session` 历史**只读重建**（单次最多扫最近 60 轮，超限如实说读不全、不悄悄截断当完整），并按 `Round.dispatchedBy` 反查被派过活的会话、来源分档展示，空态在历史可读时补「另有 N 条由其他助手会话派出」。座位来源新增第四档 `restored`（重启恢复的座位可见、不被说成「已从助手收回」），反查 / 历史座位不再被实时驱动权过滤整片隐藏。标题栏公文包图标删除（工作台入口收口到命令面板与助手形态输入区，`memora.openWorkbench` 命令本身保留）。**对消费者**：状态全部读既有事实，边缘事实如实标（未收场 / 无轮 / 读不到），不用 unknown 兜底、不补默认值。
- **〔开发中〕侧栏形态系统（自助 / 助手）与跨重启恢复**（`d201a041` · `73282cb5` · `e16ab417` · `a241bf2a` · `4aeff090` · `25493f91` · `b4476373` · `be080bd0` · `5c38e266` · `427c2994` · **消费者可感知 · 新增面**）：`UiForm` 作为界面的一个维度（非会话属性）+ 两条互斥标题栏命令，由 `memora.form` context key 让 VS Code 自己裁决显隐；切助手自动切到已有助手会话（没有则进托管草稿），切回自助回到切进前那条、位置不丢；助手形态输入区专属结构与样式（占位文案换「告诉助手你想做什么」、品牌色描边淡底、机器人图标、小字条 + 工作台入口，运行控制排只隐藏不删 DOM），首帧即正确形态不闪。形态 + 座位按 `workspaceState` **成对跨重启恢复**（持久值只当种子，运行期不读第二遍；座位已删回落自助）。助手形态下隐藏标题条「＋」并拒收用户侧新建会话（命令面板与 `new_session` 执行面同判据、回同一句提示，切回自助即恢复）。命令面板新增 `memora.newSession`（QuickPick 选运行模式，上次模式置顶并标注，建造成功才记住）。空态与草稿提示改说用户语言（「助手替你干活 / 我自己聊」），删掉「托管 / 自助 / 主控」等内部实现词。**对消费者**：自助形态是默认态、零变化；升级后形态默认仍为自助。
- **〔开发中〕托管确认代批与落定主动汇报**（`c0039f2c` · `17fedff6` · `bccc640c` · `8b476dd3` · `d24167c3` · `2217a9bd` · `f2a7b2c9` · **消费者可感知**）：托管 / 代理驱动会话的确认请求不再挂到 30 分钟超时被 fail-closed 自动拒——请求照常入队 / 推送 / 计时，差别只在「代理代按批准」（标记 `autoApprove`，轮到时经既有 `answerFor` 应答入口代按，与用户点确认同一条通路、同一决策记录发点，留痕写「托管代批」）；恒拦 deny 档仍由内核拦截、不进确认流程，自助会话行为逐字不变。被驱动会话落定（成功 / 失败 / 中断三档）后，主控空闲时经既有托管通道主动起一轮汇报（忙 / 待答 / 暂停 / 用户正在打字不抢、压待办等本轮收场合并浮现，一次落定只报一次）；创建者实例未装配时通知压待办、装配后放出，不再静默丢弃。
- **未发送草稿落盘、回填与清理**（`a7ef7c24` · `e29ba111` · `4ef510e0` · **消费者可感知 · 新增面**）：草稿按会话落 `workspaceState`（空白草稿页用固定标记作键、不借用任何 sessionId，存量数据零迁移），视图重建 / 切会话 / 重启统一经 `composer_draft_restore` 回填——恢复**只填框**：不回报「正在打字」翻转、不把上一会话的打字态飘到新会话压住落定汇报；「上次停在空白页」有独立标记，启动先落回空白页再走形态恢复；离开空白页的唯一写点同刻清键复位标记（文本要么已发出、要么随页面作废，**绝不迁到真会话**、不留孤儿键）；会话删除同步清理对应草稿，迟到上报经 `isResolvable` 挡掉。**对消费者**：关窗口 / 重启 / 切会话后未发送的输入不再丢。
- **会话列表投影上一轮终态**（`87f01690` · `577fe3e7` · **消费者可感知**）：列表每项显示上一轮的 completed / interrupted / unsettled 三态，判据改为组合内核 `isRoundSettled` / `isRoundSuccessful`（消除宿主自写比较构成的并列真相源），未登记豁免、未新增内核出口。
- **〔开发中〕远程控制底座（R0）落地、入口未开放**（`bd937248` · `6950cec1` · `80626ced` · `e7991e76` · **开发中 · 无生产入口**）：相位 × 命令准入真值表（9 种 `cmd.kind` × 5 相位 = 45 格纯函数查表，调用点不得自造错误码）、会话投影抽为 shared 纯函数（给定任一会话素材，`{state, rounds}` 只由素材决定、与当前显示会话无关）、确认按会话应答入口 `answerFor`（受理判据与 `answer` 委托同一份）、ask 答复按 sid 路由的桥层（只做定址与错误码映射，不复制业务判断）。**对消费者**：**当前无监听 / 无网络依赖 / 无 activationEvents，用户不可达**——是后续远程能力的地基，不是本版可用功能；ask 远程答复半边未实现（实现前提与设计稿不符，按「先报不擅自改」留待验收）。

### Fixed（宿主）

- **草稿页（无会话）也加载模型列表与技能清单**（**消费者可感知**）：此前启动若落在空白草稿页（`lastDraftPage` 标记 / 本工作区无历史），`replaySession()` 的草稿分支直接返回，`chat_providers` 与 `skills_loaded` 一条都不推，表现为底部模型下拉与输入区技能下拉全空；切任一历史会话立刻恢复。现草稿分支补推这两条配置面投影，技能清单用内核 `SkillManager` + 角色包加载器**独立聚合**（与会话页共用同一个 `listVisibleSkills` 去重 / 排序 / 禁用判据），草稿仍不装配 Agent、不建空会话记录。**对消费者**：停在草稿页即可看到设置里配置的 LLM 与「草稿默认角色包技能 + 全局技能（内置 / 用户 / 项目）」，选完直接发消息开正式会话；点「＋」、在设置页换角色包后清单同步刷新。
- **非法 `contextWindow` 不再毒化会话，也不再被保存/删除顺带抹掉**（`d6b2f238` · `300cfe3b` · **消费者可感知**）：`contextWindow` 手写成 `0` / 负数 / 非整数时，内核 `resolveContextWindow` 的 `??` 不兜 `0`，会把它当真窗口——`availableTokens` / `remainingTokens` 均为 `0`，每轮都判「输入过大」并跳过召回与最近对话注入，表现为会话像失忆。现 `ProviderStore` 的读面（`list` / `listMasked` / `getActive` / `getBackground` / `getActiveVision`）统一经 `readConfig` 归一：非整数或落在 `1024–128000` 之外一律按「未配置」处理，交给内核回落默认窗口；同一 `(服务名, 原始值)` 首次出现时在输出面板打一条告警，不弹 UI。写入面 `save` / `remove` 改为按磁盘原样取表，只改目标条——此前整表经归一再写回，会静默抹掉**其他**服务的非法 `contextWindow`，后续迁移还会把它当成「没配过」灌入旧全局值。**对消费者**：手改 `settings.json` 或从旧配置迁移留下的非法窗口值不再让会话失忆；保存 / 删除一个服务不再改写另一个服务的配置。
- **启动 / 激活期恢复改为只读，扩展不再激活失败、重启不丢空白页草稿**（`932535d7` · `842bf957` · **消费者可感知**）：真机 2/2 激活期面板全白——形态 / 座位恢复走 `adoptSession → setCurrentSessionId` 整写会话文件，而构造期不持跨进程锁，fail-closed 守卫抛错即整个扩展激活失败；另有「助手形态下点＋打字 → 重启 → 落在座位会话上、`composerDraftPage` 与草稿双双消失、那段字被删」。恢复链整体改**只读**（不切页面 / 不写盘 / 不删键，页面优先），欠下的「上次停留」挪到拿到锁之后补写（指针本就指向它则不动盘）；空白页归属随 `composer_draft_restore` 下发，`isDraft` 为事实优先、不再被写成真实会话 id。**对消费者**：重启后停在空白页则字与页面都在；激活期不再崩白屏。
- **运行期草稿不再被迟到删键吞掉，清空草稿放行落定汇报**（`851065bc` · **消费者可感知**）：运行期插话 / 暂停补充的 await 横跨整轮，发送分支 await 之后按「当前会话」删草稿键，会把期间新打的字一并删掉；现删掉宿主侧这行 clear，改由 webview 在提交点立即上报空串删键（不等 250ms 防抖），归属不可解析时回落当前会话再落盘（丢用户文本的代价远高于留一条随后可清的键）。落定汇报在收到「清空草稿」时补一次 `flushPending` 浮现（置真方向不放行，避免刚开始打字就被顶出来）。**对消费者**：轮次运行中继续打字不再丢字；清空输入框后被压住的落定汇报会浮现。
- **〔开发中〕派发前先拿目标会话写锁，派发写锁改租约**（`d2b7420a` · `cc57afae` · **消费者可感知**）：派发必然在目标会话建轮，而未持锁时内核 fail-closed 守卫只 warn 就丢 `roundIds` 引用 ⇒ 轮文件成孤儿轮（重启后这一轮从会话历史消失），触发条件是「派给用户自建会话」；现派发前先拿锁，拿不到回 `E_LOCKED`（文案补「稍后重试，或换一条会话」）。锁由面板长锁改**租约**：派发轮收场归还、用户正在看则保留，起流前抛错当场归还，轮内抛错与窗口关闭各走同一收尾——目标会话不再在别的窗口被判占用。**对消费者**：派给自建会话不再产生孤儿轮；`E_LOCKED` 给出可操作的下一步。
- **〔开发中〕托管驱动权判据收敛为一处**（`57e276a9` · `7ca71e06` · `7672ff71` · `6399feb7` · **消费者可感知**）：停止 / 暂停 / 恢复 / 中断通知 / 工作台清单原先各读一套归属真源（出生记录、账本、创建者 mode），用户点「收回」后界面说已归用户、代理侧仍按出生时归属放行；现统一改读 `SessionModeStore.isAgentDriven`（收回时清除、delete 一并清理），回执话术改「当前不由代理驱动」。代理开的子会话按 self 装配、拿不到主控工具集（不再一层套一层开下去，`origin` 仍如实落 `hosted`）。重启恢复座位不再被实时驱动权过滤整片隐藏；收回当前会话后侧栏就地回自助并如实说明「收不回什么」（仍在跑的派发 / 压在待办的汇报不再报回本会话），发送当口补归属提示但**刻意不拦发送**。
- **〔开发中〕后台确认的提醒与决策记录不再静默丢失**（`2f5f732e` · `5346325f` · **消费者可感知**）：后台入队的确认原先完全静默（提示音只挂卡上屏钩子），现补发同一条离屏提醒并复用既有去重（切回补推同一张卡不响第二声）；卡上屏后被切走的确认，其超时决策运行在原会话上下文里曾被后台闸整条丢弃（或写进当前显示会话的时间线），现先入该会话 `pendingDecisions`、`setForeground` 时按序补上屏——切回原会话能看到「它替你拒了什么」。fail-closed 语义与前台路径行为不变。
- **〔开发中〕托管卡与工作台界面修复**（`671430d2` · `49b64c8d` · **消费者可感知**）：托管输入卡恢复 1px 整圈描边、聚焦改三边焦点色（左缘 2px 强调条不被染蓝、不加 outline 压掉拖拽提示）；工作台样式补内嵌令牌表（此前只引 `var(--…)` 却未内嵌 tokens，整页 padding / border / background 全空），链接改走前景档链接色，形态声明升为「圆点 + 短标签」状态签、空态只留「怎么切回自助」。
- **活动栏图标按 24×24 网格重绘，缩到 24px 不再发灰不可辨**（`22776c04` · **消费者可感知**）：旧图 viewBox 为 50×40，等比塞进 24px 槽位后整图仅约 11.5px、线宽 1 缩到 0.48px 亚像素化，深色主题下几乎看不见；改按 24 网格落点（线宽 1.5）重绘，拓扑不变。
- **打包清单不再混入日志文件**（`e2fa20cf` · **消费者可感知 · 包内容物**）：`.vscodeignore` 的 `*.log` 只匹配根目录，`logs/host-*.log` 会漏进 vsix 包清单；改为 `**/*.log` 并整体排除 `logs/**`（清单 348 文件、负向断言全绿）。

## [7.2.0] · 2026-11-12

> 收 **7.1.0（2026-11-12）之后**的内核变更。本版内核可见变化只一条：`delegate_task` 回执新增可选字段（协议扩张，minor）；其余改动不触及内核公开面。

### Added（内核）

- **`delegate_task` 回执新增可选字段 `excerptTruncated`**（`b5f82f10` · **消费者可感知 · 协议扩张**）：`extractDelegateExcerpt` 一直会把超长结论定长截断，但回执只带截断后的 `excerpt`，消费方只能拿「长度是否顶到上限」反推是否真发生过截断——上限常量一改就静默失准（宿主侧正是这么猜的）。现截断判定与截断动作收在同一次比较里，`excerptTruncated` 由 `extractDelegateExcerpt` **唯一生产**，**新记录**的消费方不再需要自持第二份上限常量；但**历史轮次**落盘时没有该字段、永远补不回来，消费方仍须保留一个刻意冻结的 800 做兼容（宿主侧即有这一常驻兼容层，不随内核升级删除）。**对消费者**：字段声明为可选——历史轮次落盘的 `delegate` 回执没有它，判定须写 `=== true`，`undefined` 走历史轮次兼容兜底；不读该字段的既有调用行为逐字不变。

## [7.1.0] · 2026-11-12

> 收 **7.0.0（2026-11-10）之后**的内核变更。三条能力面变化（读图支持目录多图、子会话并发额度可配、`delegate_task` 进常驻集）、两条错误面订正（并发额度越界改为报错、读图不可用原因分列），以及两条读盘错误引导修复（`read_image` 因门面漏转发而永不进工具面、二进制建议把 PDF / ZIP 谎报为改用 `read_image`）**对消费者可感知**；其余为读盘健壮性收口。过程与判据以仓库台账对应 ID 为准。

### Added（内核）

- **`read_image` 支持目录多图读取**（`357de856` · `9686a466`）：`path` 既可传单文件也可传目录；传目录时**不递归**、按文件名排序、逐张调用读图端口（端口契约仍是「读一张」），坏 1 张不影响其余。限额：单张 5 MiB、单次 8 张 / 合计 20 MiB、同一轮附图 12 张；超过单次张数或总量时**直接报错并列出候选（文件名 + 大小）**，不静默只附前几张。工具结果写明【附件去重】/【本轮附图上限】结论，单轮超限时点名哪几张留到下一轮。**对消费者**：纯新增入参语义，传单文件的行为逐字不变；错误文案去掉了内部术语。
- **`read_file` 二进制嗅探与 UTF-16 BOM 文本支持**（`c58a258a` · `ed40f95b`）：解码前用共享判据 `decodeTextBuffer` 判定——**有 BOM 按 BOM 声明的编码严格解码**（UTF-8 / UTF-16LE / UTF-16BE），无 BOM 时含 NUL 字节或严格 UTF-8 解码失败即判二进制。读 JPEG / PNG 等不再静默返回一屏 U+FFFD 乱码，而是可执行的工具错误：识别 PNG / JPEG / GIF / WebP 图片后，若本轮工具清单里有 `read_image` 才指向它（清单里没有时分列两因，见 Fixed）；PDF 与 ZIP **不指向读图工具**——PDF 明确「没有内置 PDF 解析工具，需要文本请先转 TXT / Markdown」，ZIP 明确「容器格式，先解压出具体文件再读」（`d05693a6` 起按形态分流，本条原文曾把 PDF / ZIP 一并写成「指引用 `read_image`」，与实现相反，已订正）。**对消费者**：UTF-8 无 BOM 文本、空文件、分段截断行为逐字不变；Windows 导出的 UTF-16 CSV 不再被 NUL 误杀；项目规则读盘复用同一判据（规则段额外的剥离与净化见 Fixed）。
- **子会话并发额度改由 `act.subagentConcurrency` 驱动**（`e3b217bb` · `d0dc1992`）：删除非公开固定常量 `SUBAGENT_MAX_CONCURRENT`（原值 2），改为角色包策略键：取值 `0~16`、缺省 `4`（缺省值唯一真源 = `DEFAULT_BEHAVIOR_STRATEGY.act.subagentConcurrency`），`0` = 关闭派发——装配期不注入派发端口，`delegate_task` 结构性不可见。额度只约束「同一批 tool_call 内最多同时跑几个子会话」，**不会让模型自动并行**。**对消费者**：不写该键的既有角色包，并发上限从固定 2 变为缺省 4；写 `0` 可关闭派发。
- **角色包未登记能力名产生 warning 诊断**（`1c1b8148`）：`capabilities` 项格式合法但内核未登记时，校验期给出 `UNREGISTERED_CAPABILITY` warning，明确「它不会解锁任何工具」以及「声明 `capabilities` 会把工具面从全开收窄为常驻集 + 已登记能力映射」。解析期仍只跳过、不产诊断（诊断归校验期，避免解析层副作用）。级别为 warning：现有角色包不会因这条新检查装不上。**对消费者**：只是多一条可见诊断，装载结果不变。

### Changed（内核）

- **`act.subagentConcurrency` 显式越界 / 非法值改为报错**（`2b7b8428` · `75406d80` · **消费者可感知**）：此前越界值静默回退缺省，填了 20 实际按缺省跑——人以为自己配好了，比不填更危险。现只有**未声明**（`undefined`）才走内核缺省；显式写非整数或超出 `0~16` 直接抛配置错误，文案给出合法区间与唯一真实可写路径（角色包 `manifest.json` 的 `strategy.act.subagentConcurrency`；`AgentOptions.strategyOverride` 在装配期不参与该键解析）。**对消费者**：写错值的角色包升级后会拿到错误，而不是被宽容回退；不写该键的角色包零变化。
- **`delegate_task` 进入常驻工具集**（`74e34f8f` · **消费者可感知 · 能力面扩张**）：此前显式声明 `capabilities` 的只读角色包看不到 `delegate_task`，无法派发子会话；现列入常驻集，所有角色包无条件可见。**暴露 ≠ 可调**：装配层未注入派发端口时它不进工具清单，子会话深度仍为 1；子会话本身强制只读 + deny 全部写盘/执行工具 + 不注入代码执行 provider 与派发端口。**对消费者**：只读角色包现在也能派发子会话。

### Fixed（内核）

- **`read_image` 重新进入工具面：Agent 门面补转发 `imageReadPort`**（`ff83b0eb` · **消费者可感知**）：构造器 `#config` 与 `assembleComponents` 入参两处都漏了 `imageReadPort` 转发——该字段可选、类型系统不报错，loop 因此每 step 判定 `host-no-port` 并累进「不可用」集合，**宿主已注入读图端口的场景下工具仍永远不进工具面，原因还被误报成运行环境不支持**。现两处各补一行转发，并补门面级回归用例：注入端口 + 视觉 provider 时 `read_image` 出现在暴露面；不注入时不在且原因为 `host-no-port`（变异验证：注释掉装配转发即转红）。**对消费者**：VS Code 宿主下 `read_image` 真正可用；修复前的错误引导指向「配置大模型 / 换宿主」，而真实病因在门面漏转发。真机验收见台账 `IMAGE-TOOL-MESSAGE-1`。
- **Agent 门面补转发 `builtinFallbackRole` / `environmentProvider`**（`4539efef`）：两处 `AgentOptions` 声明了、门面却没转发到装配入口。前者漏转发 ⇒ 装配端恒落内核常量兜底角色，**宿主设置的兜底角色静默失效**；后者漏转发 ⇒ 装配期初始系统前缀缺「## 运行环境」段（之后每轮刷新自愈，影响小）。补两组用例：装配器直接经 `toolExec.execute('read_image')` 断言执行面拿到端口（不只看暴露面）；门面注入 `builtinFallbackRole` 后断言 `rolePackManager` 的兜底角色为注入值。**对消费者**：宿主注入的兜底角色不再被内核常量顶掉；首轮 system prompt 起就有运行环境段。
- **`read_file` 二进制建议按形态分流，不再把 PDF / ZIP 谎报为「用 `read_image`」**（`d05693a6` · **消费者可感知**）：魔数识别扩为「图片 / PDF / ZIP / 未知」四类，各给可执行的下一步——图片走条件句（清单里有 `read_image` 才指路）；PDF 写明「没有内置 PDF 解析工具，需要文本请先转 TXT / Markdown」；ZIP 写明「容器格式（也可能内嵌 docx / xlsx），先解压出具体文件再读」；未知形态给「查路径 / 查编码」两步。图片「两因并列」与未知形态的「支持格式清单」是**同批后续订正**（`fc60841a`，见下条），不在本笔名下。**对消费者**：此前连 PDF / ZIP 也建议改用 `read_image`，模型会白试一轮；现每种形态都有能落地的一步。**边界**：handler 看不到本轮工具清单（暴露面在 loop 里逐 step 按视觉位裁剪），所以图片这条只写条件句，不在建议层另算一份可用性判据。
- **图片建议改为两因并列，不再把「模型没开视觉」与「环境没给读图」混为一谈**（`fc60841a`）：`read_file` 遇到受支持图片时，若清单里没有 `read_image`，旧文案只指向「配置大模型里勾选支持图片输入」；宿主不提供读图能力（如 MCP）时这条引导是错的。现并列两因：① 模型未开启「支持图片输入」；② 当前运行环境未提供读图能力（非配置问题，需换宿主或入口）。同批给未知二进制补「若确认是图片但未被识别，当前只支持 …」清单。**对消费者**：错误文案与真实病因对齐，少一轮「改了配置还是不生效」的往返。
- **`read_image` 两种「不可用」按精确原因分列，不再笼统说不可用**（`d1ffb72a` · `67cde4fd`）：`read_image` 被暴露面裁掉后模型仍硬点名调用时，loop 在执行前按原因拦下——宿主未注入读图端口（`host-no-port`，如 MCP 宿主）与 provider 未声明 `supportsVision`（`model-blind`）分列，且都明确「**不是文件问题**」，避免模型误判成文件缺失而换路径反复重试。判据与暴露面裁剪同源（单点 `readImageUnavailableReason`），每 step 现算以跟随 provider 热切换。同批收口单张上限常量 `READ_IMAGE_MAX_BYTES_PER_FILE`（与宿主 `MAX_IMAGE_BYTES` 的契约由测试锁定）。**对消费者**：零接口变更；错误文案从一句笼统的「不可用」变为可区分的排查方向。
- **项目规则段读盘剥 BOM 并净化控制字符**（`4c42d354` · `ed40f95b`）：规则段会被原样拼进 system prompt，而渲染层没有第二道净化——「BOM 优先于 NUL」的共享判据会让 BOM+NUL 文本里的 NUL 随正文进入模型上下文。现 `readResidentSource` 显式剥掉开头 BOM，并复用 `stripControlChars` 净化正文；`read_file` 的「返回文件原貌」口径不变（两处目标不同：一个要可读规则，一个要原始内容）。**对消费者**：零接口变更；带 BOM / 控制字符的规则文件不再把不可见字符注入提示词。

## [0.10.0] · 2026-11-12 · 宿主

> **随包内核代次 = `7.2.0`**（esbuild 内联 dist，内核自身变更见内核区）。本区收 `vscode@0.9.0` 之后全部动 `hosts/` 的提交中**消费者可感知**的部分（纯注释 / 测试 / 台账整理不逐条列出）。**版本号判定：minor**——新增工具能力面与展示面，无删除、无既有默认值变更。

### Added（宿主）

- **`read_image` 宿主执行端口：图片按路径摄取**（`d2636952` · `ab497962` · **消费者可感知**）：新增 `createImageReadPort`——stat 预检体积 → readFile → sha256 → `validateImageCandidate` 校验 → `ImageCache.ingestBytes` 入缓存；失败一律返回 `{ ok: false, text }`，不抛。端口内部再查 `ProviderStore.getActiveVision()`，视觉关直接拒绝（不读盘、不入缓存），与内核 `resolveActiveTools()` 的能力位同源。`assemble` / `extension` 完成接线；webview 补 `read_image` 的显示名与动作叙述（露出图片路径、归到 `read` 型，不再落 `other` 被轮收尾摘要跳过），中英两份 l10n 键成对补齐。**对消费者**：视觉 provider 下 `read_image` 真正可用；工具行能看出读的是哪张图。
- **`delegate_task` 过程行呈现为派发回执（四态）**（`21c00e4d` · `c61c3f9e` · `4f3a1626` · **消费者可感知**）：主行改为「派发子任务 · <task 首行≤60 字> 〔四态〕」，展开体分「派发」（task 全文 + capabilities）与「回执」（excerpt 800 字 + 执行耗时）两段；四态文案与视觉由内核枚举经 l10n 映射，**不解析 `[SUBAGENT:*]` 文本**；老数据没有 `delegate` 字段时诚实回退 Succeeded / Failed 两态。轮指标 `toolFailureCount` 只统计 `failed`，`incomplete` / `interrupted` 不再被算成工具失败。主行文案的唯一产地标注为 `toolActionLabel`，展开体里的 task 原文只作数据面。**对消费者**：子 agent 不再只有一个「unknown」工具行；排队耗时一段随内核字段一并移除，回执尾部只显示「执行 Ns」。
- **`kill_command` 专属动作叙述**（`ade5d90d`）：工具行显示被终止的任务 id，不再套用通用叙述；同步补两份 l10n 键与用例。
- **附件行汇流：图片 chip 并入引用行**（`12f6944d` · `4b6dc0cd`）：`#imageChips` 行退役，图片与引用合并到同一条附件行（`#refChips`）；附件行渲染域整体外置为 `attachmentRowView.ts`，清行与显隐收归单点。**对消费者**：一次附图 + 引用只占一行，既有按钮行为不变。

### Changed（宿主）

- **引用行范围越界时如实提示并停在末尾**（`8c657e30`）：点击引用时复用 `open_ref` 已打开的文档判 `range.end > 文档行数`（文件被改短），命中则走既有提示条告知引用区间与现有行数，`reveal` 到末尾但**不设 selection**——选中末尾会暗示「这段就是该引用」。不新增协议字段、不改 chip 灰显。**边界**：只覆盖「文件被改短、行号越界」，不覆盖「行数不变但内容被换」。**对消费者**：文件改短后点旧引用不再静默落到错误位置。
- **子 agent 并发额度设置项文案与角色包文档对齐**（`e3b217bb` · `2b7b8428` · `d0dc1992` · `6f78163e` · `f3dd89fc` · `b93516f4`）：设置页 `act.subagentConcurrency` 的合法区间由键面统一下发（`0~16`，越界由内核直接报错、不再静默回退）；`role-pack-creator` 的技能文档 / 模板 / 速查表同批订正（模板 `stepBudget` 归零、`contextLimit` 补明 `1~119999` 非法）；角色包规范里已不映射的五个能力键改标为草案。**对消费者**：设置页少一次「填了不生效」的困惑；新建角色包不再抄到非法区间或过期能力键。
- **宿主 MCP 只读工具显式声明 `diskWrite: 'none'`**（`dc8dd805` 宿主侧）：内核把「未声明的写盘能力」fail-closed 归为 `opaque`，宿主 MCP 的只读工具此前未声明，会被当成不透明写盘参与串行屏障与写后缓存失效；现逐个显式声明 `none`。**对消费者**：只读 MCP 工具不再无谓触发写后失效。

### Fixed（宿主）

- **`read_image` 失败文案改走 l10n，不再印出英文键与未替换占位符**（`a6ceaf98` · **消费者可感知**）：端口原先把校验模块返回的 l10n 键原样拼进中文句子，用户会看到「校验第 3 步未通过，Unsupported image format (PNG / JPEG / WebP / GIF only)」这类中英混排，带占位的键还会露出 `{0}`。现改为 `vscode.l10n.t(messageKey, ...messageArgs)` 解析，外壳保留中文「读图失败：不是可用图片（校验第 N 步未通过：…）」。**对消费者**：读图失败原因变成可读中文，不再出现 `{0}`。
- **`delegate_task` 截断标注改读回执字段 `excerptTruncated`，历史轮次保留冻结 800 兼容**（`fa11d68e`）：判据从「摘录长度 ≥ 800 猜」改为读内核 7.2.0 新增的回执字段；字段缺失（老轮次 / 老内核）仍按**刻意冻结**的 800 判定，该值不随内核上限变化。**对消费者**：恰好 800 字的完整结论不再被误标「已截断」。
- **`ImageCache.put` 同一 sha256 重复摄取不再重复累加字节账**（`d42766e7`）：`put` 改为先扣旧长度再累加，覆盖语义与 LRU 位置刷新一致；字节上限不再因同一张图被多次摄取而提前触发淘汰。**对消费者**：重复附图不会挤掉缓存里的其他图片。
- **`read_image` 支持目录多图：宿主侧随包内核带出，同笔补齐失败文案**（`357de856` · **消费者可感知 · 发布后补记**）：目录展开、按文件名排序与各项限额都在**内核执行面**（见内核 7.1.0 区），宿主图端口契约仍是「读一张」、不含目录逻辑；同一笔提交在宿主侧的实际改动是 `createImageReadPort` 的失败文案——单张超过 5 MiB 时写明实际大小、超出量与缩小办法（降低分辨率，或转 JPEG / WebP），视觉位关闭时补上开启路径（命令面板「Memora: 配置大模型」→ 编辑当前模型服务 → 勾选「支持图片输入」）。**对消费者**：0.10.0 起 `read_image` 可传目录批量读图；读大图、未开视觉时的提示可直接照做，不再只剩一句「超过上限，未读取」。**补记边界**：本条不回填已上架的 vsix——市场页 CHANGELOG 是打包时的快照，补记只落在根文件。

## [7.0.0] · 2026-11-10

> 收 **6.0.0（2026-11-07）之后**的内核变更。本版把三项「已登记但欠一次公开面动作」的条目一次性关掉（引用计数残骸退役 / 错误渲染器归还消费者 / 内部废弃常量清算）；**破坏面只此三族，其余为新增与订正**（新增见 Added 五条，订正见 Changed / Fixed）。宿主侧变更见带 `· 宿主` 的区（ADR-033 两轴各自成区）。过程与判据以仓库台账对应 ID 为准。

### Added（内核）

- **项目规则求值上限首发形态：单条 5000 / 合计 10000 字符，读失败不沿用缓存**（`d8c74d11` · **新能力首发形态，非行为回归**）：该能力在 6.0.0 里**零命中**（无旧上限、无旧缓存实现可退），因此这里记录的是它长成的第一版形态，而不是「从 10000 / 20000 收紧」——旧数值从未作为已发布能力存在过。已信任但读取失败的条目为「本次不进段 + 段内明示下轮重试」，不把过期内容伪装成当前规则。`setResident` 失败码分四态 `not-found` / `untrusted` / `too-long` / `source-unreadable`（精确原因只留文案与日志）。对外名统一为「项目规则」，代码标识符 `residentRules` / `resident` 不变。**对消费者**：长规则文件按清单顺序截断丢弃；不存在「沿用缓存」的旧语义可依赖。

- **`HostEnvironmentInfo.responseLanguageDirective`：宿主可随环境快照自定一行 system prompt 指令**（`HOST-I18N-LLM-1`）：新增**可选**字段，取值是宿主产出的**完整一行文本**（含列表前缀），内核 `buildEnvironmentContextBlock` 原样转发、置于「## 运行环境」段末，**不解析、不判定、不追加引导语**。内核零语言耦合：locale → 措辞的映射全在宿主（默认跟随 `vscode.env.language`，可被用户设置覆盖），新增支持语言不改内核。缺省 `undefined` ⇒ 该段与既有 system prompt 逐字不变。**对消费者**：纯新增可选字段，零签名 / 零行为变更；本字段是宿主自定指令，内核不据此进任何判据。
- **会话级钉住的指针类型与落盘字段**（`57dada6b` · `HOST-0.10.0-DEBT-1`）：包入口新增导出 `SessionPinnedItem`（`file` / `folder` 带可选 `range`，或 `skill` 带 `name`），`SessionMeta` 新增可选 `pinnedItems?: SessionPinnedItem[]`——**只存指针、不存正文**。内核只承载字段与类型，装配 / 回种策略归宿主。**对消费者**：纯新增导出 + 可选字段，零签名变更；缺省 `undefined` 与 `[]` 同义（本会话无钉住）。
- **项目规则求值报告只读上浮**（`985782f2` · `WORK-PROJECTION-MOVE-1` 前置）：`Agent` 新增 `residentSegmentReport` getter，返回每轮 turn 入口**全量覆盖**的只读快照（`null` = 未求值 / 未信任），供宿主回答「这条是不是项目规则、本轮有没有真的注入」。报告类型 `ResidentSegmentReport` **未**从包入口导出，外部只经 `Agent` 成员消费。**对消费者**：新增只读成员，零既有签名 / 行为变化。
- **`RolePackManager.listSkills()` 返回项新增可选 `contentChars`**（`57dada6b`）：技能正文字符数，只服务宿主「钉住大技能」的成本提示——**不是预算判据**，不得据此裁剪或拦截技能；角色包技能列表不带正文时缺省。**对消费者**：可选字段，既有解构零变化。

### Changed（内核）

- **非布尔 `resident` 进完整失效集；段首投影改显式列举**（`985782f2`）：字段存在但非布尔 = 误配，按「未设规则」处理并留日志；段首只映射 `read-failed` / `too-long`，禁止未来原因码被静默折叠成「下轮重试」——失效集与段首投影是两层事实，不互相顶替。**对消费者**：误配条目的注入与显示更如实，正常清单零变化。

### Fixed（内核）

- **轮身份在 prepare 入口即刻出生，不再由「首个携带该 id 的数据块」反向派生**（`6539957e`）：`roundId` 的分配从「装配完成之后」提前到「prepare 入口」，因此从「用户发送」到「首个数据块到达」之间，这一轮在内存快照 / 会话视图里**已经存在**（正文尚空），不再表现为「它不存在」。同批收口一个静默写错轮：prepare 窗口内的 `interject()` 原先会把内容写进**上一轮**的历史，现按 `round-missing` fail-closed，返回 6.0.0 已有的 `'queued-unpersisted'`（**该返回值不是本版新增枚举**）。**对消费者**：`thinking` chunk 新增可选 `roundId`（`RoundTagged`，纯新增字段，既有解构零变化），宿主据此在生成期把一轮归到正确轮号；prepare 窗口的插话落盘结果从「写错轮」变为「明确未落盘」。
- **作品投影写入改为保留未知字段的 upsert，并按文件串行**（`eb70cb3e`）：`registerWork()` 命中同 `source` 时原先整条替换为只带三字段的新对象，自己写入的额外字段被静默丢弃且无测试会红；现改为读-合并-写，并在进程内按绝对路径排队串行（跨进程仍按「最后落盘者胜」）。**对消费者**：`agent.works.registerWork()` 不再抹掉自己写入的额外字段；同进程内多会话并发登记不再互相覆盖。
- **项目规则「绝对路径」判定改为跨平台双形态，同一输入不再两平台两个 reason**（首次 `v7.0.0` 流水线 red 暴露）：原先只依赖 `path.isAbsolute`，而该函数平台相关——POSIX 上 `C:/Windows/win.ini` 被判为相对路径，绕过「绝对路径」分支后被当成工作区内文件名，最终 reason 从 `outside-workspace` 退化成 `blocked-path`；Windows 上同一输入给出 `outside-workspace`。现显式补齐 Windows 盘符形态（`^[A-Za-z]:[\\/]`，POSIX 的 `/` 开头仍由 `isAbsolute` 覆盖），两平台判定一致。**对消费者**：项目规则读取失败的 reason 不再随宿主平台漂移；仍是 fail-closed（两种形态都不读正文）。

### Breaking（内核）

- **引用计数残骸退役：删 `Round.refCount` 与 `IRoundStore.incrementRef` / `decrementRef`**（`DEPRECATE-1` · **源级破坏**）：这三个符号是「引用真相迁到会话 `roundIds`」之后留下的旧机制残骸——两个方法自 6.0.0 起已是 no-op，字段被冻结为存在性标记，**任何读取方都拿不到真实引用数**。本次随 major 一次删净：`Round` 不再有必填 `refCount`，`IRoundStore` 只剩读写与孤儿查询，内核建轮侧与宿主写入侧同批停写。**旧档相容已实测**（非注释推断）：带 `refCount` 的旧 `rounds/*.json` 与旧 `index.json` 条目走一次真实反序列化——未知键被忽略、正文与状态照常可用、孤儿 / 打捞判据不读该字段；新写入的文件与索引不再出现该键。**对消费者**：7.x 升级者若自行构造 `Round`，删掉该字段即可；读取旧数据零动作。
- **删 `MemoraError.format()`：错误渲染归还消费者**（`DEPRECATE-1` · **源级破坏**）：`format()` 把三个中文标签（`❌` / `原因：` / `建议：`）硬编码在核心里 ⇒ 旧形态**整段都是中文**（连可替换的英文键都不存在），英文界面只能看中文，内核也无法在不改签名的情况下提供第二套语言。现内核只保留**结构化字段**（`title` / `detail` / `suggestions` / `category` / `errorCode` / `cause`），渲染由消费者自持：本仓宿主走 `vscode.l10n.t`（**三个标签**随界面语言变，中文界面逐字不变），MCP 服务端按 CLI 习惯拼接。⚠️ **这不等于「英文界面从此全英文」**：`title` / `detail` / `suggestions` 仍是内核产出的中文散文，宿主原样上屏 ⇒ 英文界面的错误通知实际是「英文标签 + 中文正文」混排（`noticeText.test.ts` 钉的正是 `❌ Error: 无法分叉会话` 这一形态）。该正文缺口与 `UIMessages` 的 5 条中文默认同族，登记为**已知缺口、无批次承接**（正文英文化 = 改模型行为契约，另案）。**为什么不加 `labels?` 参数**：那会把一个注定要再破的宽签名留给下一个 major，等于用一次兼容换两次破坏。**对消费者**：直接 `err.format()` 的外部代码需改为自行拼接（字段全为只读公开成员，无信息损失）；自行拼接时注意**正文语言仍由内核决定**，不随消费者界面语言变。
- **内部废弃常量 `OPAQUE_WRITE_TOOL_NAMES` 清算**（`DEPRECATE-1` · 非公开面）：该表 6.0.0 已退出包入口、仅留内核内部 `export`，标注「6.0.0 移除」。现删表与注释，判据统一为工具定义行的 `ToolDefinition.diskWrite === 'opaque'`（内核契约钉与安全入口登记表均改由定义行派生，不再有第二份手工清单）。**对消费者**：零影响（从未在包入口导出）。

- **三张展示标签表退出公开面，展示文案所有权归还消费者**（`KERNEL-I18N-CLOSE-1` · `SSOT-OWNERSHIP-1` · **源级破坏**）：`COMPRESS_TARGET_LABELS` / `BACKGROUND_TASK_STATUS_LABELS` / `defaultSessionTitle` 三个**值导出**同批收回（`CompressTarget` 与 `BackgroundTask` 类型继续导出；状态值域经 `BackgroundTask['status']` 可得）。定性 = **纠错非删能力**：三者都是展示文案，按「模型面归内核、展示面归消费者」归还所有权——内核只出稳定值域，消费者自持词表并可用**穷尽 `Record`** 把「内核加枚举值、消费者忘补文案」变成消费者构建期的红，而不是运行期的错标签。
  **模型可见面逐字不变**：`BACKGROUND_TASK_STATUS_LABELS` 仍在内核内部喂后台回流通知与收尾报告（进模型上下文），值区零 diff；本批改的只是「是否对外承诺这张表」，不是内核内部用什么字。`MemoraError.format()` 的三个中文标签与 `UIMessages` 的中文默认值在当时维持现状（**6.0.0 的已知缺口**；`format()` 已于 7.0.0 删除，`UIMessages` 仍待处理）。
  **为什么不做内核双语**：内核最大的中文面是**模型行为契约**（错误散文 / system prompt 文案），换语言 = 换行为；三张展示表的正确解法是所有权归还，不是给内核加第二套双语表。
  **对消费者**：6.x 升级者失去三个值导出（须自建词表；本仓宿主已同代适配），内核内部行为零变化。**这三张表在 6.0.0 仍为导出态**（`git show v6.0.0:src/index.ts` 实查：`COMPRESS_TARGET_LABELS` / `defaultSessionTitle` / `BACKGROUND_TASK_STATUS_LABELS` 三行 `export` 均在）——删掉它们是**本版（7.0.0）的源级破坏**，不是 6.0.0 的既成事实。词表随所有权移交后，**英文界面上这几条文案由中文转为英文**（压缩目标 / 后台状态 / 占位标题），中文界面逐字不变——这是归还所有权带来的既有收益，不是本批的副作用。

## [6.0.0] · 2026-11-07

> **为什么是 major（6.0.0）**：内核本版的两条语义依据——① **存储所有权变更**：`ProjectManager.shutdown()` 不再关闭外部注入的存储（只有内部兜底存储由它关闭），所有权归注入方；按旧语义理解的外部调用方会漏收尾。② **会话标题口径收敛**：占位标题从「读取时刻」改为「会话创建时刻」（新增 `sessionIdCreatedAt` + `defaultSessionTitle(createdAt?)` 可选参数），命名失败不再把占位串写成 `autoName`。**SemVer 归类**：① 是行为契约变更，② 本身属 minor 级（新增导出 + 可选参数）；真正把版本推到 major 的是下方 Breaking 的**公开面源级破坏**（`Agent.interject()` 返回值三态、`RolePack.capabilities` 必填→可选、三处导出/成员/键删除），三者共同构成 6.0.0。用户可见的多会话 / 草稿形态归宿主区，此处不重复。

### Added（内核）

- **公开 `sessionIdCreatedAt(sessionId)` + `defaultSessionTitle` 新增可选 `createdAt`**（`05e51b97`）：未命名会话的占位标题「新会话 HH:MM」时间口径从「读取时刻」改为「会话创建时刻」——旧实现每次读取都现算 `new Date()`，同一条会话每刷新一次就换一个时间。创建时刻从 id 的 `-s<base36>` 段解析（宿主新建会话的固定命名规则），解析不到（历史 `-main` 等自定义名）由调用方按当日 00:00 降级；`sessionIdCreatedAt` 带时间戳合理区间（约 2001–2096 年）护栏，防止把普通单词会话名误当时间戳。`defaultSessionTitle(createdAt?)` 的参数**可选**，省略取当前时刻 ⇒ 既有零参调用零变化，非法时刻回退「新会话」。**对消费者**：纯新增一个导出 + 一个可选参数，SemVer = minor。
- **`SessionMeta.activeRolePackName?`：会话级角色包名的落盘字段**（`ROLEPACK-SESSION-PERSIST-1`）：角色包选择此前只有运行时内存态（宿主重启后各会话回兜底包——用户选的只读包变回带写权限的包）。本字段让宿主把名字**随会话文件**落盘、装配时读回注入 `AgentOptions.activeRolePack`。**语义边界**：① 只是名字快照，不保证该包仍可用（解析不到内核回落兜底包 §4.1）；② **装配期一次性解析**——重装同名包不会自动热切回已装配的 Agent，需重新装配或手动切回；③ 缺省 `undefined` = 该会话从未选过角色，走兜底链。**对消费者**：可选字段，零签名变更；内核侧只读（写入与 UI 告知归宿主）。

- **LLM 调用观测新增「本次实际下发的工具名清单」**（`LLM-TOOLSNAPSHOT-1`）：LLM 调用 span 新增属性 `llmToolNames`，取值 = **实际下发载荷** `effectiveOpts.tools`，不取暴露面列表。**纯观测**：只记录、无消费方、不参与判据、不加闸、不改行为、不加 UI；无工具通道时记 `[]`——**空集照记**，与「完全没记录」可区分。**为什么**：暴露面与下发面是两层事实，先落一个只记不判的地基，避免将来拿暴露面冒充下发面（快照真源仍待定，本条不裁决）。**对消费者**：零签名 / 零行为变更；trace 多一个属性。
- **同名技能覆盖对上层可解释**（`1144ebd1` · 技能覆盖可见化）：合并内置 / 用户 / 项目级技能时，同名条目的「覆盖」事实此前只存在于日志 ⇒ 上层只看到一份合并结果，用户无从知道自己的同名技能被谁盖掉。现 `SkillEntry` 新增**可选**字段 `overriddenLayer`（记录**被淘汰一方**的来源层级；未发生覆盖时为 `undefined`，既有条目零变化）。该字段只在覆盖分支写入，不参与生效判定、不进模型面；宿主据此显示中性提示「已覆盖用户同名技能（被覆盖的版本不在本列表中）」。协议只加可选字段、不新增消息类型。**对消费者**：新增一个可选字段，SemVer = minor。

### Added（内核 · 测试守卫）

- **技能文件校验双份一致性漂移测试**（`32576ec0` · **无行为变更**）：技能文件读写校验在宿主与内核各有一份实现（宿主需在无内核装配时也能校验落盘），两份判据长期靠人工对齐 ⇒ 悄悄漂移时没有任何测试会红。现抽公共样例夹具 + 双份对照用例：任一侧判据漂移即转红；不同轴的合法差异（如 `overriddenLayer` 只属内核侧）走显式 skip 分支并写明理由，避免把「合法差异」误判成漂移。**对消费者**：零接口 / 零行为变化，仅测试资产。

### Added（内核 · Minor：进程治理共享原语）

- **导出进程树终止原语 `killProcessTree` + 结果类型 `ProcessTreeKillResult`**（`TOOL-ABORT-KILL-1`）：中断 / 硬超时杀树原为内核私有实现，宿主够不着 ⇒ 曾只能自写一份 `taskkill` 逻辑（双轨腐化）。现提为共享原语，宿主经包入口复用**同一份**判据。结果三态：`ok`（仅 `taskkill` 退出码 0 / POSIX `kill(-pid)` 成功才为 `true` = **已确认终止**）、`alreadyExited`（Windows 128 = **根 pid 已不在**，⚠️ **不蕴含树已清空**——根先退出时孙进程可能仍存活且无人收割）、`error`（未确认原因）。**定位 = 宿主进程治理的共享原语、面向内部使用**，**不是**给第三方直接调用的稳定 API：签名与语义随内核进程治理需要调整，不承诺第三方兼容。**SemVer = minor**（纯新增导出，零既有签名变更）。**已知边界**：128 孤儿需 Windows Job Object 才能收回，Node 无原生接口；本轮只做到「不谎报成功」，台账 `TOOL-ABORT-KILL-1` 记残余。
- **执行面中断信号与结果字段（均为可选）**（`TOOL-ABORT-KILL-1`）：`CodeExecutionOptions.signal`（宿主执行器收到中断后先杀进程树、确认后结算）；`CodeExecutionResult.aborted`（结果由中断产生，与 `timedOut` 分列）；`CodeExecutionResult.terminationError`（终止**未确认**的原因，空 = 已确认；非空时文案须如实写「可能仍有残留进程」）；`ToolContext.signal`（进程内自定义工具只能协作式感知，**无可杀进程**，编排层 1.8s 上限兜底返回 `ABORTED`）。**对消费者**：不传 `signal` / 不读新字段的代码零行为变化。**SemVer = minor**。

### Changed（内核）

- **白名单外工具在执行侧 fail-closed 拒绝**（`EXPOSURE-GATE-1` · `c7aa7a93` · **行为变更**）：此前「工具暴露」只在装配面过滤 LLM 可见列表，执行侧对任何已装配工具都照常分发——模型若从历史消息 / 技能文档拿到一个未暴露的工具名，仍能直接调用。现 `ToolExecutor` 在执行前按同一份暴露集合复核（常驻豁免集 ∪ 角色能力白名单，单点 `isToolExposed`），命中白名单外即返回 `[ERR:TOOL:NOT_EXPOSED]`，**不执行、不落副作用**。**边界**：只读闸先于暴露闸执行（只读角色下调写工具先得 `READONLY_DENIED`）——两道闸的判定面不同，文案分列、不得互相顶替（真机 E3 以此区分；原始实证 `tasks/真机测试结果-6.0.0.md` §3 已随 2026-11-23 过程稿清洗删除，git 历史可溯）。**对消费者**：经暴露面取工具的正常调用零变化；绕过暴露面直调白名单外工具从「静默执行」变为「显式拒绝」。

- **`ProjectManager.shutdown()` 不再关闭外部注入的存储**（`AGENTREGISTRY-PREEMPT-1` 多 Agent 第一片 · **行为变更**）：外部注入的存储在 `shutdown()` 后不再被关闭，由注入方负责；原因：多 Agent 共享同一存储单例，先关的实例会断掉其余实例。旧语义（5.5.0 起）是「调用 `shutdown()` 即关闭 `agentIndex`」——注入方把一份共享实例注入给多个 Agent 后，任一方 `Agent.close()` 都会把其余实例的存储一起关掉。现按**所有权**分判：只有**未注入**时内部兜底的存储才由 `shutdown()` 关闭，外部注入的一律只解除引用。**对消费者**：不传 `ProjectManagerOptions.storage` 的代码零行为变化；**注入过存储的外部调用方须自行在不再共享时关闭该实例**——按旧语义理解会漏收尾。宿主侧同批落地见本文件「宿主」区。
- **运行时策略覆盖只能收紧权限类字段，不能放松**（`READONLY-MODE-1` / ADR-045）：`mergeStrategy` 的 `act` 段此前整段「后写覆盖」⇒ 角色包声明 `act.toolReadonly: 'readonly'` 时，运行时覆盖传 `'full'` 会把只读锁直接去掉。现 `act` 段经单点秩表 `PERMISSION_FIELD_LENIENCE` 裁决：权限类字段（`toolReadonly`：`readonly` 严于 `full`；`toolMode`：`block` 严于 `allow`）**只取更严、不可放松**，覆盖侧非法值按「不生效」处理（不落回 `'full'`）；其余行为字段（temperature / outputLimit / toolStepLimit / providerRouting / multiStepReasoning）仍由覆盖赢。**对消费者**：不传 `strategyOverride` 的代码零行为变化；「覆盖可放松权限」从未是承诺路径，现已关闭。验收判据与变异收据见台账 `READONLY-MODE-1`。
- **`capabilities` 三态：拆开「未声明」与「显式空能力」**（`CAP-TRISTATE-1`）：此前 manifest 无 `capabilities` 与显式 `capabilities: []` 在解析层被折叠成同一个 `[]`，装配层再以 `length > 0` 判「有无声明」⇒ 两者都按「全开」放行，**「显式空能力」这一意图无法表达**。现 `RolePack.capabilities` / `RolePackAssembly.capabilities` 与解析返回值均为可选：`undefined` = 未声明（放行全部）；`[]` = 显式空（仅常驻工具，特权工具全关）；非空数组 = 白名单。**读侧影响**：该字段由必填改为可选 ⇒ 读侧类型变为 `string[] | undefined`，既有 `pack.capabilities.length` / `.map()` 一类直接解引用的消费者**会编译失败**，须先判空再分支（`undefined` = 全部工具、`[]` = 仅常驻）。装配层去掉 `?? []`，应用层改判 `undefined` 而非 `length > 0`（宿主侧已同代改为按已判定的三态渲染，不参与裁决）。**对直接 import 内核并读取 `capabilities` 的第三方，从 5.5.0 升上来是源级破坏**：该字段由必填变可选，`.length` / `.map()` 需先判空；本仓宿主已同代适配，终端用户无感。**⚠️ 这是公开 manifest 语义的收紧，不是纯 bugfix**：既有外部角色包若显式写 `capabilities: []`，行为从「全开」变为「仅常驻工具」——旧折叠让该写法永远拿不到想要的收紧效果，现按字面生效。**证据边界**：仓内三个内置包均无显式 `[]`，本机与仓库内全部包已核对（行为不变）；**外部包状态不可知**。**对消费者**：不写 `capabilities` 的包零变化；显式写 `[]` 的包若要全开请删掉该字段，若要白名单请补能力项。验收判据与变异收据见台账 `CAP-TRISTATE-1`。
- **只读会话向模型如实列出「哪些工具会被拒绝」**（`UNAVAILABLE-WRITE-HINT-1`）：只读模式（`act.toolReadonly: 'readonly'`）下，系统提示新增「## 只读会话」一段，列出本会话中调用会被拒绝的工具名——判据复用 `ToolDefinition.readonly`（与 `toolRunner.applyPrechecks` 同一判据，不另立写工具名单）。**定性 = 降低概率的止血，不是修复**：应用层只读闸仍是唯一执行判据，模型仍可能被用户指令推着去试（真机已见模型改走代码执行绕过路径限制），这段文字只把确定会被拒的项提前讲清——不承诺、不闭环、不替代任何闸，不得据此宣称原事故已解决（病因未定，见台账 `AGENT-FAKE-CREATE-1`）。**触发边界**：仅当不可用工具集非空时出现；非只读会话、以及全部工具都标了 `readonly: true` 的会话零变化。**只讲事实不讲禁令**：只列工具名与「会被拒绝」这一事实，并说明本会话无法执行写入（需写入时由用户调整角色包设置），不对模型下达「不许 / 禁止」类行为禁令。**同族补齐**：`setStrategy()` 此前不重建系统消息 ⇒ 只读会话首轮按旧口径（冷启动时按默认口径）下发，现每次策略变更后重建 `messages[0]`。**对消费者**：零接口变更；仅在只读角色包会话里多一段提示文案。

### Fixed（内核）

- **自动命名失败不再把占位串写成 `autoName`**（`05e51b97`）：LLM 失败 / 无价值时此前降级写入「新会话 HH:MM」占位串，等于把「一次失败」永久记成「已命名」——后续每轮都被 `existing.autoName` 命中而跳过，真机表现为标题永远是占位名。现失败 / 无价值**什么都不写**（只留一条 warn，下一轮可重试），占位标题改由读侧按创建时刻现算。**同批修同族**：`prepare` 调度命名前先快照会话名（闭包原先读 `history.current*`，后台排队后被切会话改写 ⇒ 标题写到别的会话上）；宿主 `mergeSessionMeta` 去掉占位 `displayName` 兜底（部分写不再往盘上盖占位串）。**对消费者**：零接口变更。
- **`roundId` 毫秒撞车会覆盖已完成轮**（`ROUND-ID-COLLIDE-1` · `a06d46e3`）：`allocRoundId` 原为 `round-${Date.now()}`，同一毫秒内再次建轮会与已有轮撞 ID，`appendUser` 的「创建语义」随即把已完成轮**整体替换成 pending**，正文不可恢复。现改接既有 `generateRoundId()`（保留 `round-` 前缀）；轮序真源仍是会话 `roundIds`、时间序按 `createdAt`，全库无 ID 格式依赖。**对消费者**：轮 ID 形态变化（仍以 `round-` 开头），不承诺旧形态可解析。
- **删除生产零调用的内部导出 `completeRound`**（`COMPLETE-ROUND-DEADAPI-1`）：真实收尾唯一路径是 `MessageHistory.appendAssistant`（写 AI 消息 + 置 complete + 清 pendingAsk 同一次 save）；`completeRound` 只被 7 个存储 / 视图 / GC 测试当作「造完成态现场」的夹具。**该函数未在包入口 `src/index.ts` 导出 ⇒ 不属公开面**，删除不构成 breaking；测试夹具迁为 `memory/__tests__/helpers/roundFixture.ts` 的 `completeRoundFixture`。**对消费者**：零影响。
- **`AgentLoop.interject` 返回值 `boolean` → `InterjectQueueOutcome`**（`KERNEL-QUEUE-LIMIT-1` 同族 · 内部口径统一）：`AgentLoop` 未从包入口导出 ⇒ 非公开面；但它被 `Agent.interject` 转调，原先「外层三态 / 内层布尔」两套口径。现内层返回 `'queued' | 'rejected-limit'`——与 `InterjectOutcome` **同一词表、真子集**（loop 看不到落盘态，不谎报 `'queued-unpersisted'`）。**并发不变量**：判限额与入队必须在同一同步段（方法内无 await），且位于 `Agent.interject` 的第一个 await 之前；新增并发用例锁死（第二条 `'rejected-limit'` / 队列不超限 / 盘上只多一条）。变异实测：把两段之间插入 await ⇒ 用例转红（双受理、队列 limit+1）；把两段整体移到 await 之后 ⇒ 仍绿（continuation 串行，check+push 仍原子）——真正的不变量是「同段」，不是「在 await 之前」。
- **`MessageHistory.appendUser` 缺轮时返回 `'round-missing'`**（`INTERJECT-PERSIST-1` / `FAKE-ROUND-TIMEOUT-1` 共用判定点 · 内部语义变更）：交互 / 补充两类输入在目标轮缺失时不再降级建轮或静默 warn，而是 **fail-closed 返回 `'round-missing'`**（不建轮、不落盘）。`MessageHistory` **不在包入口导出**，故不进 Breaking；但它让调用方能区分「已生效但历史未写入」，是 `Agent.interject` 三态与「续跑中止提示」的唯一判据来源。**对消费者**：零公开面变化。
- **历史只读的内核侧写入守卫**（`ROUND-HISTORY-READONLY-1` 内核侧）：`appendUser` 非交互分支同 ID 轮已存在即**拒绝整体替换**（只记日志、不落盘），不再用「创建语义」抹掉已收场轮的正文与过程事件；`appendAssistant` 轮不存在时 **fail-closed**（不造轮、不登记），删除原先写死 `<历史消息>` 的假原文兜底——没有真实 user 原文时凭空造轮等于编造用户从未发过的历史。**对消费者**：自实现 `IRoundStore` 者接口不变；上述两条异常路径从「静默覆盖 / 造假」变为「拒绝并留日志」。
- **写盘成功后的缓存 / 覆盖度台账失效补齐 `opaque` 写工具**（`WRITECAP-1` · `58be64a1` · `05c21c25` · `c069341e`）：此前只有可静态定位的写路径会失效，`opaque` 写工具（脚本 / 命令 / MCP 等目标不可知）成功后旧缓存照旧存活 ⇒ 模型可能拿着过期正文被去重误拦重读。现按 `diskWrite` 声明分判，**三个视图一个不漏**：① `opaque` 成功后 `ToolResultCache.invalidateAllReads()` + `invalidateAllDirs()` + `FileExposure.clear()` —— **`read_file` 缓存、`list_dir` 缓存、覆盖度台账全量清空**（目录视图必须单独失效：写可能增删目录条目，只清正文会让重列目录拿到写前快照）；② 可定位写仍精确失效该文件 `read_file` + 父目录及**祖先链** `list_dir` + 该文件覆盖度替身（祖先链缺失时，深层新文件不会让上层目录的重列失效）；③ `list_dir` 去重键纳入 `recursive` / `maxDepth`——同一路径的浅列与递归列不再互相误拦。**对消费者是用户可感知的代价**：紧接写操作的去重收益短时归零、重读 token 上升——这是用确定性换「不把过期内容当最新」的取舍。

### Breaking（内核 · 6.0.0 废弃清账）

- **`OPAQUE_WRITE_TOOL_NAMES` 不再导出**（`DEPRECATE-1`）：该常量只是「内置写工具中目标不可静态定位者」的静态索引，事实载体已长期是工具定义行的 `diskWrite: 'opaque'` 声明（`tool_start` 事件原样上报），宿主与内核生产均零消费。**删除的是公开面那一行**（导出 / 手册镜像 / 守卫快照），常量保留内核内部，内部契约钉测试零改动。**迁移**：需要「目标不可静态定位」这一事实请读 `ToolDefinition.diskWrite`，不要依赖该名单。
- **`ToolExecutor.builtinDefinitions` 已删除**（`DEPRECATE-1`）：5.5.0 更名 `allToolDefinitions` 后保留的转发 getter，逐行等价同一 getter、全仓零调用。**迁移**：一律改读 `allToolDefinitions`（或直接读 `ToolDefinition` 声明），行为零差异。
- **`LlmProvider.supportsStructuredOutput` 能力位整链删除**（`STRUCT-OUTPUT-DEADAPI-1`）：该位在 T1-TOOL-SELECTION-1（2026-11-07）删除 `response_format` 回落分支后**已无任何行为消费**——内核不据它选通道，宿主设置页也从未暴露它；继续保留只会让配置里的 `supportsStructuredOutput: true` 被读成「存在 JSON mode 工具通道」（实际不存在）。现删净：`LlmProvider` 成员、`OpenAICompatibleConfig` / `ProviderConfig` / `ProviderEntryConfig` 字段、工厂与后台装饰器的透传 / 镜像、`config.example.json` 示例键（宿主 DTO / 存储 / 装配同步移除）。**迁移**：从配置里删掉该键即可。**旧配置残留该键不报错、不刷警告，被静默忽略**（加载器只挑已知键）。**不保留「字段在、永远 undefined」的中间态**：公共面守卫基线已同步为两能力位。
- **`Agent.interject()` 返回值由 `boolean` 改为 `Promise<InterjectOutcome>`**（`INTERJECT-PERSIST-1` · 公开面源级破坏）：`Agent` 在包入口可达，故此变化破坏第三方调用点。三态 `'queued' | 'queued-unpersisted' | 'rejected-limit'` **不可折叠**：`queued-unpersisted` = 插话已在 loop 队列生效、但本轮历史已不存在（执行不依赖落盘）；若按 `true` 处理让用户重发，同一条会被注入两次（**双执行**）。**迁移**：`await agent.interject(x)` 后按三态分支；旧写法 `if (agent.interject(x)) {…}` 会拿到恒真 Promise（未 await ⇒ 永远为真），是最危险的静默误用。本仓调用点只有宿主 `chatPanel.ts`（已同代适配）与内核测试。
- **`AgentOptions.noOverwriteRoots` 装配期配置键已删除**（`DEPRECATE-1`）：**能力未撤**——「禁止覆盖根」判据（`SecurityGuard.assertNotOverwrite`）与 `agent.security.setNoOverwriteRoots(paths)` 均保留，入口从「Agent 构造期」改为「运行期热更新」。**为什么**：该键在本仓宿主装配期传入的用户资产目录已不在 `allowedPaths`，目标文件先被白名单拒绝、判据生产不可达；继续保留键只会让调用方误以为装配期配置生效。**迁移**：在 `new Agent(...)` 之后调用 `agent.security.setNoOverwriteRoots([...])`；不调用即不启用（行为与原默认值 `[]` 一致）。

## [5.5.0] · 2026-11-03

### Added（内核）

- **`ToolExecutor.builtinDefinitions` 兼容别名**（`DEPRECATE-1`）：5.4.0 将「全部工具定义」getter 更名为 `allToolDefinitions`，`builtinDefinitions` 属源级破坏（宿主 / 第三方引用会编译失败）。现补 `@deprecated` 别名 getter 转指同一实现，5.x 保持可用，6.0.0 按 `DEPRECATE-1` 移除清单删除。**对消费者**：既有 `builtinDefinitions` 引用零改动继续可用；新代码一律用 `allToolDefinitions`。（2026-11-05 订正：更名实际落在 **5.5.0**——`v5.4.0` 打 tag 于 11-02 09:33，`2d9f0b8b` 不在其内。原写「5.4.0」系笔误，按留痕法保留原话 + 订正锚，不改写已发布史。）
- **技能用户目录真重扫**（`SKILL-REFRESH-1`）：`SkillManager` 此前只在装配期经 `loadExtraDir` 读一遍用户技能目录，`reload()` 只重扫 `configDir` ⇒ 用户往 `<globalStorage>/skills/` 手工放新技能后，除 Reload Window 外没有任何重扫入口。现管理器自持已登记的用户目录（`extraDirs`），覆写 `reload()` 统一重扫「`configDir` + 已登记用户目录 + 项目级目录（三段）」；额外目录注入项（`extraSkillNames`）与 `register()` 运行时项分开记账，重扫只摘前者，不误删运行时技能。**为什么**：若刷新时由宿主再传一次路径，就会形成「装配期一份、刷新期一份」的路径双源，第二个入口漏传即静默失效。**对消费者**：零签名变更；`loadExtraDir` 新增目录 / 档位登记供重扫复用，同名处置增加分档记账（见本区 `ASSET-PROJECT-SCOPE-1`），既有单参调用零改动。
- **新增公开窄口 `resyncUserSkills()`**（`SKILL-REFRESH-1` / `SKILL-CREATE-1`）：重扫已登记的用户技能目录并回报净差 `{added, removed, updated}`（形态对齐 `RolePackManager.resyncUserPacks`），供设置页刷新与新建技能后立即生效。**对消费者**：纯新增成员，零既有签名变更。
- **技能 / 角色包支持项目级来源，优先级项目 > 用户 > 内置**（`ASSET-PROJECT-SCOPE-1`）：`loadExtraDir` 的额外目录由「用户级」扩为**三段**——内置（`configDir/skills`）→ 用户级（`globalStorage/skills`）→ 项目级（`<workspace>/.memora/skills`）；角色包侧同构（内置 → 用户 → 项目）。**覆盖由加载顺序决定**（先加载者被后加载者覆盖），档位 `SkillExtraTier` / `RolePackExtraTier` 只用于记账与「顺序写反」守卫。技能侧项目覆盖单独记 `projectOverrides`，不混入 `userOverrides`；角色包侧同名处置经 `ExtraDirLoadResult.conflicts` 返回并可经 `lastExtraConflicts` 读取（胜出 / 被跳过均留日志，不再静默）。目录不存在时扫描返回空数组（首次使用前未建目录不报错）。**对消费者**：`loadExtraDir(dir, tier?)` 新增可选第二参（缺省 `'user'`，既有调用零改动）；新增 getter `userOverrideNames` / `projectOverrideNames` / `lastExtraConflicts`。
- **`AgentOptions.noOverwriteRoots`：与 `allowedPaths` 并列的「禁止覆盖根」判据**（`ASSET-WRITE-SCOPE-1`）：目标文件落在这些目录内且**已存在** ⇒ `write_file` 拒绝覆盖（结构化错误 + `path-deny` 审计），提示「请换名写入（同名已存在的一律拒写）」——**无「与用户确认」路径**（界面从未提供，不得据此理解为可确认覆盖）。**为什么**：`write_file` 的确认档是 `idempotent-key`（owner 默认不弹窗），无本判据即无覆盖拦截。**现状（2026-11-04 订正）**：宿主装配期仍传参（`assemble.ts`），但用户资产目录不在 `allowedPaths` ⇒ 白名单阶段即拒、本判据生产不可达；保留键，计划 6.0.0 按 `DEPRECATE-1` 退役（判据重写见 `ASSET-WRITE-SCOPE-1`）。（2026-11-04 订正留痕：本条原写作「本键成**保留键、生产零消费者**」——「零消费者」字面暗示宿主不再传参，与 `assemble.ts` 实际仍注入相反；已发布版本区按「原话 + 订正锚」修正、不回删，见台账 `NOOVERWRITE-WORD-1`。）**方向与白名单相反**：白名单放宽可写面，本键收紧覆盖面；工具侧不硬编码任何路径字符串。**对消费者**：纯新增可选字段，缺省 `[]` = 不启用，既有调用零行为变化。
- **资产包根 `packageRoot` + 公开 `SKILL_MAIN_FILE`**（`ASSET-PACKAGE-ROOT-1`）：`SkillEntry` 与 `RolePack` 各新增**可选只读字段** `packageRoot`（绝对路径），语义统一为「复制 / 迁移的唯一单元」——单文件技能 = 该文件本身；目录式技能 = 技能目录（资源随包）；角色包 = 包目录。**为什么**：宿主此前拿入口 `filePath` 反推包根，角色包（`manifest.json`）成立但**单文件技能**取 `dirname` 就是 `skills/` 根、会误搬兄弟技能；旧修法只堵住角色包一支。现由内核在扫描 / 装配时给出（技能包根由扫描分支直接产出——形态在扫描时已知，不按文件名反推；角色包 = 包目录），宿主零推导。同时导出 `SKILL_MAIN_FILE`，供宿主校验「目录式技能包根须含入口」而不硬编码文件名。**对消费者**：纯新增**可选**字段 + 一个常量导出，自行构造 `SkillEntry` 传给 `register()` 的代码无需改动（`packageRoot` 缺失时宿主复制入口直接拒绝并报错，不猜）。**SemVer = minor**：可选成员与新增导出不改变既有契约；若声明为**必填**则会破坏外部 `SkillEntry` 构造点，故刻意取可选。

### Changed（内核）

- **角色包 `reload()` 与技能 `reload()` 语义对齐**（`ROLEPACK-RELOAD-1`）：`RolePackManager.reload()` 此前只重扫内置 `configDir` 并保留旧运行时注入项，**不重读额外目录磁盘** ⇒ 宿主「重载技能与角色包」命令对角色包半失效（用户改 / 新增的角色包内容不生效）。现与 `resyncUserPacks` 共用同一重扫序（`rescanAllSources`），按已登记目录顺序重新读盘并保留运行时注入项；`updated` 口径统一为「同名留存，不比对内容」。**对消费者**：零签名变更；`reload()` 现在真的读取用户级 / 项目级目录的磁盘变化。
- **系统提示不再承诺「用户资产不可改写」**（`ASSET-WRITE-SCOPE-1`）：真机实证——模型被 `delete_file` 拒绝后改写临时 `.mjs` 执行 `unlinkSync`，用户资产被真实删除，应用层路径闸对代码执行无效。原提示里「用户级写入会直接被拒绝 / 须换名写入」属守不住的承诺，且「需要改动用户资产时先与用户确认」指向一个**界面从未提供**的确认路径。现改为中性表述：① 模型只写项目级 `.memora/skills`，**不要**直接写入用户级资产；② **不要**静默覆盖用户级同名资产，需要改动时交由用户处理；③ 行为边界「能通过执行代码绕过路径限制，但不应绕过」——这是行为约束，不是安全承诺，也不承诺任何确认路径（`run_code` / `run_skill_script` / `run_project_script` 仍可绕过，已如实登记）。`noOverwriteRoots` 判据本身不变（仍只约束 `write_file` / `delete_file`）。**对消费者**：零接口 / 零行为变更，仅系统提示文案。

### Fixed（内核）

- **只读闸覆盖自定义工具与四个内置读工具**（`READONLY-CUSTOM-1` / `READONLY-BUILTIN-1`）：`toolReadonly='readonly'` 的只读闸此前只查暴露面 `tools.list`（受 `toolWhitelist` 过滤）⇒ 宿主 `registerTool` 注册的自定义 / MCP 工具完全不在射程（未声明 `readonly` 的写工具照常执行）；同时 `read_skill` / `read_resource` / `list_resources` / `list_skills` 四个渐进披露读工具漏标 `readonly`，只读模式下被误拦。现闸改查「全部工具定义」——来源单点 `ToolExecutor.allToolDefinitions`（原 `builtinDefinitions` 更名，含内置全量 + 自定义，**不过白名单过滤**），四个读工具补 `readonly: true`。**行为变更**：注册自定义工具时未声明 `readonly` ⇒ 按契约缺省 false = 写操作，只读模式下**将被拒**（此前因闸查不到定义而放行）——这是修正不是回归；需在只读模式使用的自定义工具请显式声明 `readonly: true`。**为什么**：暴露面 ≠ 覆盖面，闸查可见面等于「工具不可见即不受约束」。**对消费者**：不使用 `toolReadonly='readonly'` 的代码零影响；`ToolExecutor.allToolDefinitions` 为公开 getter 更名，原 `builtinDefinitions` 已补 `@deprecated` 别名转指同一实现（见本区 Added），既有引用无需改名，6.0.0 删除。

- **`allowedPaths` 超上限由静默截断改为如实抛错**（`ASSET-WRITE-SCOPE-1`）：截断会让被截掉的路径静默失效，属假阴性。现 `loadConfig` 与 `SecurityGuard.setAllowedPaths` 共用同一常量 `MAX_ALLOWED_PATHS`（禁止同值手抄两份）：配置层按**声明条数**校验（不触碰文件系统，无法 realpath 去重），运行时白名单按 **realpath 去重后**条数校验，超 50 条即抛错并提示删几条。**方向订正（2026-11-03）**：本区曾记「宿主把两个用户资产目录并入 `allowedPaths` 使其可写」——该做法已撤回（见宿主区「收回 LLM 用户级资产写权限」）；用户级装载改由设置页「添加到用户级」复制入口完成，正常工具路径对用户资产目录的写仍被基准根判据拒绝。**对消费者**：`allowedPaths > 50` 抛 `allowedPaths 超过上限`（此前静默丢弃超额项）；不再有「用户目录自动可写」的注入。
- **路径守卫 realpath 回退在文件系统根终止，修复栈溢出**（`PATH-GUARD-REALPATH-1`）：`resolveRealpath` 在目标不存在时逐级向上解析父目录，Windows 根的 `dirname` 自指（`dirname('Z:\\') === 'Z:\\'`），配置里写一个不存在的盘符即可无限递归直至调用栈溢出。现以「`dirname` 不再变短」为终止判据。**对消费者**：零签名 / 零可见行为变更，只消除极端路径下的崩溃。
- **删除用户级角色包后无法恢复内置版本**（`ROLEPACK-OVERWRITE-REVERSIBLE-1`）：重扫序此前只重扫内置 `configDir` 并保留旧运行时注入项，用户包胜出的内存态不会因磁盘上用户包消失而回退。现重扫先摘除额外目录注入项（连同 `extraPackDirs` / `extraOverrides` 记账一并清空），再按目录顺序重读磁盘重放；删除 / 改名用户包后刷新即恢复内置版本。**对消费者**：`reload()` / `resyncUserPacks()` 对齐「按磁盘现状重建」，零签名变更。

## [0.9.0] · 2026-11-11 · 宿主

> **随包内核代次 = `7.0.0`**（esbuild 内联 dist，内核自身变更见内核区）。**本版定位 = 中英双语本地化 + 会话级钉住 + 作品投影迁入设置页**。2026-11-09 用户真机复验八项观察点「全部通过」⇒ 视觉 / 交互验收结论已解除暂缓；**编号截图收据未随交付物入档**，证据链形式缺口按 `real-device-acceptance-rules.md` §三/§七 在仓库台账如实留痕（本区不代替截图存档、不宣称收据齐备）。

### Added（宿主）

- **宿主运行时 UI 本地化：切片 2 落地（含前置批订正）**（`HOST-I18N-2` · ADR-042 切片 2）：宿主进程侧窗口通知 / 守卫提示改 `vscode.l10n.t()`，键 = 英文原文（原生机制硬约束：默认语言必须是英文）；`package.json` 声明 `"l10n": "./l10n"`，新增 `l10n/bundle.l10n.json`（键面真源，值恒空）与 `l10n/bundle.l10n.zh-cn.json`（中文译文）——中文界面用户取译文，英文用户见英文键面。**三处标题硬债**：`addToChat` / `registerWork` / `toggleResidentRule` 守卫提示原硬编码菜单标题原文，VS Code 无运行时命令标题 API ⇒ 新增 `host/manifestNls.ts` 按 locale 解析 `package.nls.<locale>.json`（与 VS Code `%key%` 解析同构；zh-tw 无对应文件时回落英文，不假设回落 zh-cn），注册期单次解析传入命令体；`residentRules` 空列表提示改写为不嵌标题形态，避免扩解析链。**内核回执按码渲染（真机反馈收口）**：作品投影 toggle/unregister 的窗口通知不再透传内核中文散文（真机缺陷：英文界面弹中文回执），改按内核结构化 `reason` 码本地化渲染（`kernelResultNotice` 单点；`reason` 类型从 `Agent.works` 方法返回类型推导，内核扩码即 tsc 红，`default` 走 `never` 穷尽断言 + 原文兜底 fail-visible）；内核散文仍是聊天/工具回执面的文案真源，零内核改动。**其余窗口面补漏**：「恢复初始状态」modal 与结果消息、图片三维限额提示（共享判据层加结构化维度字段，宿主按「维度+数字」渲染，公式仍单点）、插话上限拒收提示、流内错误窗口提示（实时路走 `windowNotices.flowError`；webview 重放路仍中文映射，切片 4 统一两路）。**`CHINESE_MESSAGES`**：`assemble` 按 `vscode.env.language` 对 zh* locale 供给中文框架文案（显式供给决策），非 zh 用户**不注入** ⇒ 走内核默认（`UIMessages` 为**混合默认**：其余键英文，`softLimitWrapup` / `duplicateToolCallWarning` / `interrupted` / `reflectionHint` / `selfReviewPrompt` 这 5 条中文——即这 5 条对非 zh 用户仍是中文，已登记缺口）；**前置批订正**：宿主版有损镜像删除 `interrupted` / `reflectionHint` / `selfReviewPrompt` 三键（内核默认本就是中文，复制即双轨镜像；实证宿主版 `interrupted` 停在升级前短文案，遮蔽内核「断点摘要…不要重复已输出的内容」指令，导致中文用户流式中断后模型重复输出）。
  **前置批（2026-11-09）其余订正**：① 覆盖确认 / 文件对话框 / QuickPick 标题占位 / CodeLens 标题 / 状态栏文案 / `fileChangeView` 富文本明细与 `fileChangeView` 恢复失败原因全部 `l10n.t()` 化（原为中文裸串）；② `source-unreadable` 通知不再断言「读不到源文件」——内核把「源文件读不到」与「清单写入失败」折进同一码，宿主改出口径中性文案（不制造反向误导）；③ `verify-nls.mjs` 判据扩到 ⑬-⑮：窗口面扫描面从「只扫 `show*Message` 首参」扩到 QuickPick 项 / 开框 `title`·`openLabel`·`filters` 键 / 输入框 / 状态栏 / CodeLens·TreeItem 文案，并新增「已迁移模块登记」（登记项不存在或清零即红）与「动态键源标记 `@nls-keys`」（标记塌空即红，改表名不再脱管）；④ `--self-test` 变异至 19 条 + 1 条真实文件反例回归。
  **`MemoraError` 渲染：标签本地化、正文仍中文（7.0.0 收口）**：内核 `7.0.0` 已删 `MemoraError.format()`（`DEPRECATE-1`），宿主 `noticeText.ts` 改为按结构化字段**自渲染**——只把三个标签交给 `vscode.l10n.t`（`❌ Error: {0}` / `   Reason: {0}` / `   Suggestions:`；zh 译文 `❌ {0}` / `   原因：{0}` / `   建议：` 与旧 `format()` 逐字对齐），`title` / `detail` / `suggestions` 仍是内核中文散文、原样上屏 ⇒ **英文界面为「英文标签 + 中文正文」混排**。宿主**不为正文自建英文模板**（正文英文化归内核，自建即第二套错误渲染真源）；该缺口在 `noticeText.ts` 与对应测试文件头显式登记，测试钉「三层信息不被宿主边界吞掉」+「标签随 locale」，不钉正文语言。
  **守卫**：判据 ⑧-⑮（bundle 键面相等 / 源码 t() 键全覆盖 / 无孤儿 / 译文非空 / `t()` 首参须静态字面量 / 窗口面中文残留 / 已迁移模块登记完整 / 动态键源标记），挂打包前置与 full 档；采集器按运行时键面还原转义（多行键比对假红修复）；反例实测：往已迁移文件塞中文裸串 ⇒ 判据红（2026-11-09 实证）。**对消费者**：英文 UI 用户的通知、QuickPick、CodeLens、状态栏、文件对话框从中文变英文；中文用户文案不变（译文即原措辞）；webview 面板文案已随 B 批全量倒英文（2026-11-10 实测：面板文件用户可见中文 0 行，见下方「webview 面板全量本地化」条）——仍在开放的是**宿主→webview 通知串**（切片 4 剩余）与内核散文正文（`MemoraError` 正文归内核），半本地化边界如实保留，但**面板层面已无中文**。
- **webview l10n 注入基建（P1 · 用户不可见）**（`HOST-I18N-2` · ADR-042 切片 4 前置 · 提交 `3daba2ca`）：新增运行时依赖 `@vscode/l10n`（零依赖，esbuild 内联进 webview bundle，不进扩展主进程）。宿主把 `vscode.l10n.bundle` 内联进 chat / settings 两面板 HTML（`<script type="application/json">` 数据块，`<` 转义防 `</script>` 截断；**默认语言 / 无 bundle 不注入** ⇒ en 用户零增量），webview 入口启动时 config 装配（元素 id 单点真源 `shared/constants.L10N_BUNDLE_ELEMENT_ID`，写端读端禁各写字面量；注入块损坏降级为「不 config、按原文显示」而非抛错，守面板不塌）。**本批零可见变化（按提交范围 = P1 批 · `3daba2ca`）**：既有中文裸串一个未动，文案迁移自 P2 起逐面板推进（垂直切，不整面中英混排）。⚠️ 这句只对**那一批**成立：HEAD 上这些串已全部迁移完成，现状见下方「webview 面板全量本地化」条。**守卫**：`verify-nls` 新判据⑯（`@vscode/l10n` 必须 namespace 导入——裸导 `t` 令 ⑨ 键面采集静默失明）+ ⑨⑫⑯ 采集前按行剥注释（注释里的调用样例不再被当真实调用，残余边界 = 行尾行内注释，已登记判据边界）；注入存在性三面测试（写端序列化 / 面板透传 en·zh-cn 两态 / 读端未配置返回原文），三项变异（去转义 / 读端不 config / 面板忘传）逐一实测红。**对消费者**：无任何可见与行为变化，本条只是切片 4 的管线铺底；真机两态冒烟并入 P2 批执行（冒烟判据 = 两态下面板正常打开、无 CSP 报错），不宣称 P1 已单独真机验收。
- **回答语言：跟随 VS Code 显示语言（软默认 + 让位），可自由文本覆盖**（`HOST-I18N-LLM-1` / `-2`）：默认按界面语言注入——`zh-cn` ⇒「默认简体中文；若用户本轮用其他语言提问则跟随」，`zh-tw` ⇒ 对应繁体，其余（`en` / 未支持语言 / 取不到）⇒ 英文软默认 + 同一让位条款。**让位条款是关键**：只写「请用 X 回答」会把用户主动改用英文的提问也拽回 X；而只靠模型自己猜也不行——本仓 system prompt（角色包 / 工具描述 / UI 消息）整体中文，短消息与贴英文报错时会被拉回中文。新设置 `memora.answerLanguage`（**自由文本**，空或 `auto` = 不覆盖）可硬指定任意语言，填了即优先于界面语言、不再让位；改完**下一轮回答即生效**（内核每轮重建前缀时现读，不必重启）。**不新增 UI 语言开关**（ADR-042 决策 1 仍成立：本项不改任何界面文案）；未来加语言仍只改 `DIRECTIVE_BY_LOCALE` 一张表。⚠️ 界面文案本地化随切片推进：切片 2 已落宿主通知面（见上文切片 2 条），切片 3-4 的 **webview 面板部分已于 B 批完成**（见下方「webview 面板全量本地化」条），未完成的是切片 4 的宿主→webview 通知串。顺带订正 `<html lang>` 兜底 `zh-CN` → `en`，与 manifest 英文默认文件对齐。**对消费者**：中文用户行为不变；英文 / 日文等用户得到英文软默认，改用其它语言提问时自动跟随；需要恒定某语言时把设置填成语言名（如 `日语`）。
- **会话级钉住：文件 / 文件夹 / 技能可锁在本会话**（`57dada6b` · `HOST-0.10.0-DEBT-1`）：锁是**动作**，动作发生即落盘（不等发送），跨轮 / 跨重启保留；技能反过来默认「选中即用、发完即清」。切会话不跟过去——`clear_ok` 清空 composer 后按本会话元数据单向回种，修掉「A 会话挂的技能跟到 B」的泄漏；⚠️ **该配对目前只靠调用方记得配、无机器守卫**（已登记欠账，不影响既有会话的正常路径）。协议扩张：`WebviewInputKind` 新增 `'pin'`；`ChatRef` 新增可选 `pinned?` / `missing?`；`input` 载荷新增 `skillPinned?`；状态推送新增 `pinnedSkillName?`；技能 DTO 新增 `contentChars?`。**对消费者**：全是可增字段 / 新枚举成员，不传即走原路径；`missing` 只由宿主下发、UI 灰显而**不静默过滤**（静默消失会被读成「自己没锁」）。**已知边界**：草稿期（会话尚未建立）加锁无处可写，须等首条消息把草稿 flush 成会话后由宿主补落——「草稿期锁了、没发就关窗」会白锁，另见台账 ①。
- **设置页第 7 个选项卡「作品和规则」**（`0b3b1890` · `9286f7cb` · `WORK-PROJECTION-MOVE-1`）：作品投影清单从侧边栏 TreeView 迁入设置面板，**默认首页仍是「记忆」**。逐条显示是不是项目规则、最近一次装配有没有真的注入（读取失败 / 单条超限 / 合计超限各有标）、一句话简介直接落在卡片内；**单击行打开原文件且可编辑**（host 侧先与内核清单对拍、再走既有 `resolveUnderPrimaryRoot` 解析，挡伪造路径 / 绝对路径 / `..`），行内两颗按钮不冒泡触发打开。**动作执行面** = `runWorkProjectionAction`（动作集 `load` / `open` / `toggle` / `unregister`），消费入口 = 文件右键 / QuickPick / 设置页行内按钮；**登记不在此执行面**（走 `agent.works.registerWork`，含开框 / 多选 / 批量回执）—— 旧表述「四个入口共用执行面」把两层折叠成一个词，已订正。新增**同名双向**消息 `work_projection`（W→E 四动作 `load` / `open` / `toggle` / `unregister`；E→W 视图状态），DTO `WorkProjectionAction` / `WorkProjectionViewState` / `WorkProjectionRow`（第二批新增 `description` 字段），`SettingsTab` 联合新增 `'works'`；协议计数按守卫去重口径只 +1（阈值 138→139），载荷判别一律 `kind` / `action`。**对消费者**：新增一条消息通道与一组 DTO，既有消息类型零改动。清单改动即时可见，**失效原因由内核在每轮装配时重算** ⇒ 改完文件需发起一轮完整对话才刷新（中断轮不产生摘要，靠切走再切回设置页触发 `refreshAll`，属正常形态）。
- **webview 面板全量本地化（B1–B11）**（`HOST-I18N-2` · ADR-042 切片 3-4 的面板部分）：chat / settings 两个面板的**静态与动态文案全部改走 `@vscode/l10n`** —— 键 = 英文原文（与 `l10n/bundle.l10n.json` 键面同源，非另建一套），zh-cn 用户取 `bundle.l10n.zh-cn.json` 译文，其余语言见英文键面。覆盖面 = 两个 HTML 生成器 + 全部面板 / 视图脚本 + 设置页 7 个选项卡的标签与 aria 名（`SETTINGS_TAB_LABELS` / `SETTINGS_TAB_ARIA_LABELS` 值改为英文后经 `l10n.t()` 包装）+ 空态 / 错误态 / 工具行 / 计划栏 / 权限卡 / 等待态等动态分支。**守卫**：`verify-nls` 判据 ⑨⑫⑬⑭⑮ 覆盖 webview 面（键面相等 / 无孤儿 / 译文非空 / 已迁移模块登记 / 动态键源标记），`WEBVIEW_PANELS` 清单登记两个面板。**对消费者**：英文界面用户的面板从中文变英文；中文界面用户的措辞不变（zh-cn 译文与原文逐条对齐）。**边界（如实登记）**：宿主→webview 的**通知串**（切片 4 剩余）仍是中文 ⇒ 英文界面下会看到「英文面板 + 中文通知」的混排；日志（`console` / OutputChannel）按 ADR-042 保持中文，不属 UI 面（2026-11-10 实测：面板与视图文件用户可见中文 0 行，剩余 17 行 CJK 全在日志面）。
- **项目规则：单文件切换 + 清单管理两条命令**（`HOST-0.10.0-DEBT-1`）：`memora.toggleResidentRule` 在资源管理器右键 / 编辑器标签上切换该文件的常驻态；`memora.manageResidentRules` 用 QuickPick 管理整份清单（切换 / 移除登记）。两条命令**只做「调用 + 显示结果」**，动作执行体统一收口在 `runWorkProjectionAction()`（动作集 `load | open | toggle | unregister`），与设置页「作品和规则」的行内按钮共用同一执行面，差异段只有「意图从哪来」。命令标题走 `package.nls` 占位（不再硬编码菜单标题）；旧侧边栏 TreeView 的命令 / 视图 / nls 键一并退役。
- **默认角色包设置 `memora.defaultRolePack`**（`DEFAULT-ROLEPACK-1`）：用户级设置，决定**此后新建会话**初始装载哪个角色包；配置键只在 `rolePackDefault.ts` 单点读取（有测试钉「读默认的调用只出现在该文件」）。**不碰任何既有会话的 meta** —— 改设置只影响新建会话；指定的角色包不可用 / 无法核验时回落并给一次窗口提示，草稿态徽章投影的是「即将生效」的那个名字。未设置时走内核单链兜底。

### Changed（宿主）

- **市场详情页正文改英文，中文全文并存于仓库**（`HOST-MARKET-README-LANG-1` · ADR-042 决策 8）：扩展详情页正文从中文改为**英文**——`README.md` 是 vsce 唯一当作商店正文的文件，改它即改所有访客打开市场页第一眼看到的内容（与 `package.nls.json` 默认英文、`bundle.l10n.json` 默认英文同向，不再是「卡片英文 + 正文中文」的半翻译店面）。原中文全文**不删**，完整挪到 `README.zh-cn.md`，与英文**同构**（功能 / 界面预览 / 安装 / 快速上手 / 给 AI 添上下文 / 命令 / 数据存储 / 排障），两份顶部用**相对链接**互跳。中文正文**不进 vsix**（`.vscodeignore` 的 `*.md` + `!README.md` 已天然排除；市场不渲染非 `README.md` 的正文，进包只增体积）。顺带订正正文三处失效事实：内核代次 `6.0.0` → `7.0.0`；移除已不存在的 `doc-review` 角色表述、补齐漏列的 `只读项目顾问`（现为 `memora助手` / `只读项目顾问` / `白话方案设计师` / `共鸣小说家` 四个，其中 `只读项目顾问` 工具集只读、不修改项目文件）；两条指向 MCP 接入文档的 gitee `blob/main` 绝对 URL 改回相对路径。**对已安装用户**：功能、界面、命令零变化，唯一可见差异是**商店详情页的语言**（中文 → 英文），外加同一详情页多一条通往中文全文的链接；不看市场页则感受不到任何变化。**已知限制**：市场侧如何解析正文内的相对链接（含中文全文那条）本地无法验证，须发版后人工看一眼。
- **共享类样式逐页接管 + 接线守卫零豁免**（`9286f7cb` 第二批 / 本批）：设置页 `.header` / `.stat-bar` / `.header-actions` / `.hint` / `.footer-hint` / `.btn-icon-solo` / `.btn-icon` 是**共享类名**，缺 `#<tab>-root` 前缀规则就退回默认块级布局（真机截图实证：标题 / 计数 / 刷新按钮竖向堆叠、说明贴边）。works 页首版七项零规则已补齐；本批补齐 `skills` 的计数徽标与页尾脚注、`security` 的页头，并订正守卫判据——DOM 侧精确分词 ↔ 样式侧选择器词边界**两侧对称**（原样式侧用前缀子串，改个类名就能假绿，变异实证红→绿）。**对消费者**：纯样式与守卫，零协议 / 零 DOM 结构变化；视觉仍待真机复核。
- **作品页可见名与信息层级**（`9286f7cb`）：tab 由「作品」改「作品和规则」，页内标题与说明同步点明「作品可升级为项目规则」；`description` 从 hover tooltip **移进卡片**（不在 tooltip 重复显示），卡片重排为「名称 + 状态 / 简介 / 源路径」三行。**对消费者**：仅设置页该选项卡的呈现变化。
- **轮次文件写侧改「只挑已知字段」，兑现「旧档键不回写」承诺**（`workspaceRoundStore`）：`loadRoundFromFile` 是 `JSON.parse(raw) as Round`（不剥未知键）、`getByIdFresh` 原样交出，而生产路径 `roundEventCheckpoint` 对已收场旧轮正是「fresh 读 → 改 → save」⇒ 旧档里的历史键会随整对象回写，与文件头「读入不判、不改、不回写」自相矛盾。现 `save()` 落盘前按**穷尽 `keyof Round` 的白名单**挑字段（与索引侧只写 4 个派生字段的口径对齐），值为 `undefined` 的键不写。**对消费者**：升级后轮文件只会更干净，读旧档零动作；新增用例钉「旧档轮 fresh 读 → 改 → save 后盘上无历史键」（变异实证：去掉白名单即红）。

## [0.8.0] · 2026-11-07 · 宿主

> **随包内核代次 = `6.0.0`**（esbuild 内联 dist，内核自身变更见内核区）。**本版定位 = 存储升级 + 多会话呈现**（**原说法已订正（2026-11-11）**：原「唯一真源 = `tasks/6.0.0-落地排产表-临时.md` §1」随临时排产表删除而失效；本版排产见当次提交历史，不再留现行排产文档）。内核 6.0.0 侧只交付**多实例基础设施**，不声称存储层架构升级。

### Added（宿主）

- **草稿会话页：新建先进空白页，首次发送才落会话**（`05e51b97` · `7c986a48`）：点「新建会话」不再立即在盘上建空会话，而是进入**只存面板内存**的草稿态——草稿无会话 id、不写 store、不进历史列表、不占会话锁、不装配 Agent；首次非空发送才落会话（空文本不触发，不造空会话）。草稿页的会话级投影全部归零：标题显示「新会话」且**禁改名**、角色徽章隐藏、上下文占用环清零、任务看板清空；草稿期拒绝切换角色包（无会话可落盘）。协议只新增**可选**字段 `session_title.draft`（普通会话不传，语义不变）。**用户可见**：反复点新建不再攒一串空会话；草稿页是空白页而不是「已存在的空会话」。**对消费者**：协议只增可选字段；既有会话的 id / 落盘 / 锁行为零变化。
- **历史会话列表显示会话角色包名**（`3af6ed89` · `835e3939`）：列表条目副标题并槽「角色：X」，来源 = 会话记录里的 `activeRolePackName`（`SessionMeta` 单点读出），缺省（从未选过角色）不显示——旧会话零差异。**列表不判断包是否仍可用**（2026-11-07 用户拍板）：在列表侧判可用性等于造第二份状态源，回落责任归「进会话后的角色徽章」；包已卸载仍显示旧名是为守住单点**有意接受的代价**，不是遗漏。协议 `session_list_data.sessions.activeRolePackName?` 只增可选字段。
- **多会话并行：一个会话一个 Agent 实例**（`BG-SESS-RUN-1` · `AGENTREGISTRY-PREEMPT-1`）：切换会话不再复用同一执行面，改为按会话取用或装配独立 `Agent` 实例（所有实例共享**同一份**记忆存储单例与**同一套** `sessionStore` / `roundStore`）；新建 / 切换 / 删除 / 分叉五个入口全部按会话寻址。**用户可见**：同一项目内多个会话可同时运行、互不串轮；同一会话仍由会话锁保证只有一个执行者。装配期 **fail-closed**：扩展停用后在途装配 resolve 即关闭且不登记，不留下「停用后才出现的实例」。**对消费者**：命令与 UI 入口不变，属宿主内部装配形态变化。
- **后台会话继续运行 + 生成中可切**（`BG-SESS-RUN-1` 批 2）：宿主「流中禁切换」闸拆除；切走后原会话的流继续执行与落盘，只把 UI 投递整批丢弃（`BackgroundFlowGate` 按流的归属会话判定），切回即接续显示。**用户可见**：生成中可以新建 / 切换到别的会话，原来那个不会停。
- **会话活跃度：列表状态标识 + 入口角标**（`BG-SESS-RUN-1` 批 4）：新增协议消息 `session_activity`（全量快照 `runningIds` / `pendingIds` / `badgeCount`），入口角标显示**待处理会话数**（一个会话里 3 个问题仍计 1——唯一动作是「切到该会话」）；会话列表项同源显示「运行中 / 待处理」。视图关闭重开**不丢运行态**（运行态归面板而非视图），后台会话的提问 / 确认同样点亮角标。**对消费者**：新增一条宿主→webview 消息类型，协议只增不改。
- **只读项目顾问角色包**（`READONLY-RUNTIME-1` 前置样本）：内置 `role-packs/readonly-advisor`，显示名「只读项目顾问」，能力面只给联网与读取类工具；写入类工具在只读闸下被拒，聊天面徽章同时标明只读（见 Changed 区）。
- **存储升级（本版定位之一）**：① 会话清单拆为 `sessions/<id>.json`（一会话一文件：元数据 + `roundIds`），全局信息随 `_global.json` 取消落到会话自有文件；② 引用真源移出轮次文件——`round-<id>.json` 写完即冻结，`refCount` 只作存在性标记、不参与判定、不再回写轮次文件；③ 每会话一把跨进程写锁（Windows 命名管道 / Unix socket，进程退出由 OS 回收），同一会话第二写者**直接拒绝并提示「已在别处运行」**，不等待；④ 启动时按盘上轮文件校正派生索引（「轮文件已写、索引未写」的崩溃窗口不再让轮次永久隐形，`.trash` 已删轮不复活）。**用户可见**：两个窗口开同一项目可分别跑不同会话；强退 / 崩溃后轮次不丢、已删轮不复活。
- **真机实测流程技能入库**（`3ca9bd86` · **仓内流程资产，不随 npm / vsix 发布**）：`F5` 启动开发宿主、按标题 `EnumWindows` 找窗口、Computer Use 取证、`.memora\.lock` 清场这一整套流程此前只存在于一次性操作记录里，每次真机验收都要重新摸索（还踩过「坐标点击 vs UIA 元素点击」「DevTools 上下文选错」两类坑）。现固化为 `.trae/skills/real-device-test/SKILL.md`：只管环境与取证口径，用例由调用方给。**收尾纪律写进技能**：关窗后必须确认 `.memora\.lock` 消失、无残留窗口；持锁 pid 已退出时按陈旧锁手工清理并登记。**归属说明**：仓库内流程资产，**不进** npm `files` 白名单，也不随 vsix 发布；列在此处只为版本可追溯。

### Breaking（宿主 · 6.0.0）

- **provider 配置项 `supportsStructuredOutput` 已删除**（`STRUCT-OUTPUT-DEADAPI-1`）：该能力位**从未影响行为**（设置页无入口、内核无消费），现从协议 `LlmProviderDto`、`providerStore` 存档读回、`llmConfig` 装配与官方 `config.example.json` 示例中一并移除。**旧 provider 存档 / 旧配置文件里残留该键不报错、不刷警告，被静默忽略**；无需迁移动作。

### Changed（宿主）

- **正文排版统一：字号单一来源 + 双档行高**（`fb779f58` · `de8f87a8` · `537ef226`）：正文此前字号 / 行高按消息类型各写一套（长文 14px、常规 13px、代码块与表格又各自覆写），同一屏内三种行距基线 ⇒ 阅读节奏断裂、改一处要翻四处。现统一为 **正文 13px**，行高收敛到两个 CSS 变量：`--lh-relaxed`（1.7，长文 / 常规正文）与 `--lh-normal`（1.6，代码块 / 表格等密排内容）；字号与行高不再在组件内硬编码，颜色一并归到同一组语义变量。**用户可见**：正文更紧凑，代码块与表格不跟着正文一起拉松。**对现有主题 / 自定义 CSS**：覆写这两个变量的写法仍有效；覆写零散 `line-height` 的写法需改指变量。
- **未命名会话标题按创建时刻稳定显示，不再每次刷新换一个时间**（`05e51b97`）：历史列表 / 面板标题条 / `getSessionMeta` 三处共用 `sessionDisplayTitle` 单点，时刻来源三档兜底——id `-s<base36>` 段（普通会话）→ `meta.createdAt`（分叉会话，其 id 为 `session-<base36>`、**无 `-s` 段**）→ id 日期 `T00:00:00`（旧会话）。**修复的真伤**：分叉会话此前只认 id 段 ⇒ 标题显示「新会话 00:00」（错误时刻），而它的 `createdAt` 在分叉时就已写盘。**用户可见**：同一未命名会话刷新 / 重开面板标题不再漂移；分叉会话显示真实创建时刻。
- **生成中放开会话导航，写窗口锁收窄为「会话结构写窗口」**（`d39ca879` · `7d2d444e`）：会话导航（历史 / 新建 / 切换 / 重命名）此前随运行态整体置灰，与宿主「流中可切换 / 可新建」的能力互相矛盾；现导航恒可用，禁用态只在 `turn_update` 单写点派生。`done` 的落盘窗口锁语义收窄——只约束会重写会话文件的截断（删除 / 重新生成）与分叉，不护导航。**同批修**：面板折叠 / 展开重建后锁态回初值，写窗口内的截断 / 分叉被错误放开，`handleWebviewReady` 末尾补推 status（流在跑 → thinking，会话挂起 → paused）。**用户可见**：生成中可正常切换 / 新建 / 改名；写窗口内仍不能删轮或分叉。
- **写文件不再确认（写确认全链退役）**：宿主 `confirmWrites` 全链退役——偏好键 `CONFIRM_WRITES_KEY` / 设置页开关 / 协议 `target` / 装配参数 / `isConfirmWrites` 判据 / fileChange 自动打开条件全部删除。**界内写一律直接落盘**；界外仍由内核 `assertPathAllowed` **硬拒**（越界不是确认，拆确认不放大越界）。内核 `AgentOptions.confirmWrites` 公开面保留（guest 语义仍在）。**用户可见**：界内写文件不再弹确认框，也不再自动打开变更面板。
- **历史会话只读：已收场轮不被后台动作改写**（`ROUND-HISTORY-READONLY-1`）：`WorkspaceRoundStore.save()` 单点加写闸——已收场轮只有「所有引用它的会话都把它当末位」（全局末位）才允许续跑改写；`checkpointRound` 对已收场轮改为取盘上现值再只并 `processEvents`（缺失即 fail-closed 不回写）。用户删轮 / 截断 / 删整个会话照常允许：先收缩 / 移除会话文件的 `roundIds` 再删轮，身份由不可伪造的前置事实承载，不设可由调用方伪造的 `origin:'user'` 参数。**用户可见**：历史正文与过程事件不会被后台收尾悄悄改写。
- **删除会话时保留仍被共享的轮（24h 保护）**：删会话不再直接删轮，改为复用 `sweepOrphans` 的引用集合判定与 24 小时存活保护 ⇒ 分叉仍在引用的轮不被连带删除。
- **设置面板按会话取用（去缓存）**：设置面板不再持有装配期 Agent 快照，改为按当前会话取用——修掉「切到 B 会话后设置页仍显示 A 的策略 / 技能」的陈旧投影；角色包监听同批按会话解绑，避免切走后仍挂在旧实例上。
- **聊天面徽章接只读策略投影**：输入区角色徽章在能力三态之外追加显示只读策略（复用既有 `strategyHint` 投影，协议零改）；只读角色包在聊天面即能看出「写入会被拒」。
- **中断即真停：宿主执行器接入共享杀树原语**（`TOOL-ABORT-KILL-1`）：宿主 `codeExecutor` 接入内核 `killProcessTree`，中断后先杀进程树、确认后结算；结果把 `aborted` 与 `timedOut` 分列，终止未确认时文案如实写「可能仍有残留进程」。**用户可见**：点停止后脚本进程真的结束，不再「界面说已中止、进程继续跑完并写盘」；Windows `taskkill` 退出码 128（根进程已不在）不再被谎报为「进程树已终止」。
- **工具权限徽章不再把「显式空能力」显示成「全部工具」**（`CAP-TRISTATE-1` 显示面）：内核把「未声明 `capabilities`」与「显式 `[]`」折叠后，宿主显示层又按 `capabilities.length === 0` 判「全部工具」⇒ 显式声明空能力（意图 = 仅常驻工具）在界面上被读成「全部工具」，与内核语义相反。现协议改为传**已判定的三态**（`CapabilityStateDto`：`all` / `residentOnly` / `list`），判定只在 host 单点 `deriveCapabilityState()` 发生，输入区徽章（`roleBadgeView`）、角色卡（`rolesView`）、设置页数据装配（`settingsPanel`）一律只按 `kind` 分支渲染、不再自行判 `length`。显示口径：未声明 ⇒「全部工具」（原样）；显式空 ⇒「仅基础工具」（悬停说明「联网、代码执行等特权工具已关闭」）；非空 ⇒ 能力列表（原样）。**角色卡同源展示**：`all` / `residentOnly` 此前两者都留空、在卡片上读成同一件事，现各显一枚状态标记，文案与输入区徽章共用 `capabilityLabels` 的同一份真源。**对消费者**：不写 `capabilities` 与非空白名单的角色包界面零变化；显式写 `capabilities: []` 的角色包此前显示「全部工具」，现显示「仅基础工具」——这是修正，不是回归。
- **角色包选择改为会话级落盘；解析不到不再静默回落**（`ROLEPACK-SESSION-PERSIST-1`）：此前切换角色只改运行时内存，「只读项目顾问」等选择**重启即失效**——该会话回兜底包（带写权限），把「可以安心用只读包」的承诺变成重启前的临时状态。现切换成功后把包名写进**该会话文件**（`SessionMeta.activeRolePackName`），装配该会话时读回注入；**部分写（归档 / 命名）不会抹掉它**。**解析失败显式告知**：会话里的包名找不到（删包 / 改名 / 换工作区）时，装配仍成功并回落默认角色，同时在对话面板下发一条 error 级提示：「原角色包「X」已不可用，当前使用默认角色「Y」。」——**不静默**。**语义（非热恢复）**：解析发生在装配期、一次性；重装同名包**不会**自动切回已装配的会话，需重开会话 / 重启宿主或手动切回。**用户可见**：重启后各会话仍是自己选过的角色包；包没了会看到明确提示。**对消费者**：新增一条 notice 文案与一个会话字段，未删除任何既有行为。

## [0.7.0] · 2026-11-04 · 宿主

> **随包内核代次 = `5.5.0`**（esbuild 内联 dist，内核自身变更见内核区）。

### Added（宿主）

- **项目级资产注入与工作区信任门**（`ASSET-TRUST-GATE-1`）：项目级技能 / 角色包目录取自 `workspaceFolders[0]` 的 `.memora/`（工作区数据目录单点 `resolveProjectDataDir`），**仅在 `vscode.workspace.isTrusted === true` 时注入**；未受信任时状态栏显示 `$(shield) Memora：项目级资产未启用` 并指向 `workbench.action.manageTrust`，装配期也不向 Agent 透传项目目录。授予信任由 `onDidGrantWorkspaceTrust` 监听：立即注入 `'project'` 档位并触发技能 / 角色包重扫 + 刷新技能列表，**无需重启窗口**。**单点约束**：项目目录推导与信任判定只在 `projectAssetDirsFor(ctx)` 一处发生（`extension.ts` 不再自行拼 `.memora/{skills,role-packs}`），任何调用方只消费其结果。**限制**：多根工作区只加载第一个文件夹的项目级资产。**对消费者**：未信任工作区行为零变化（仍只有内置 + 用户级）；已信任工作区新增项目级来源，同名时按加载顺序覆盖。
- **压缩包导入技能 / 角色包（.zip）**（`ASSET-ZIP-IMPORT-1`）：设置页技能区、角色包区与命令面板三入口共用同一命令处理器 `memora.importAsset`（webview 只发 `import_asset_zip` 路由，开框 / 选目标级 / 校验 / 落盘 / 重扫只有一份实现）。默认**用户级**；工作区受信任时可选项目级（未信任时该项标注「不可选：工作区未受信任」并在选中后明确拒绝，不静默降级）。校验流水线六步：① 解压前条目数（500）/ 单条解压后大小（5 MB）/ 总解压量（20 MB）上限（防 zip bomb）；② 逐条目路径校验（拒绝对路径、盘符、`..`、反斜杠、空名与符号链接条目，最终路径必须落在目标根内）；③ 类型识别（含 `manifest.json` ⇒ 角色包；否则含带 `description` 的 `.md` ⇒ 技能；都不像 ⇒ 拒绝并说明）；④ 格式校验（技能走 `validateSkillAsset`，角色包走 `validateManifestText` 且 `formatVersion` 缺省 `1.0.0`）；⑤ 同名必须询问「覆盖 / 取消」，取消则零写入；⑥ 落盘后重扫内核池并刷新面板，toast 显示类型、名称、落点与文件数。**不执行包内任何脚本**，只落盘。**对消费者**：新增一条命令与一条 webview→host 消息通道（两区按钮合并为单条 `import_asset_zip`；本版另新增 `skills_refresh` / `asset_copy_to_user` 两条消息，未删除任何既有类型）。
- **「添加到用户级」复制入口**（`ASSET-COPY-USER-1`）：设置页项目级技能 / 角色包卡片新增「添加到用户级」按钮，把一个项目级资产复制进 `globalStorage`。落盘复用 `zipImport.ts` 的 `copyAssetToRoot`（暂存 → 备份 → 换名 → 失败回滚，取消**零写入**），复制单元 = 内核给出的 `packageRoot`（单文件技能 = 文件本身；目录式技能 / 角色包 = 整包复制，资源随行），宿主不再按 `filePath` 反推（反推会把单文件技能的兄弟技能一起搬走）。技能与角色包共用同一条协议通道 `asset_copy_to_user`（`assetKind` 仅区分校验与文案）。**对消费者**：新增按钮与一条 webview→host 消息；`packageRoot` 缺失（外部 `register()` 自行构造的条目）时明确拒绝并提示，不猜。

### Changed（宿主）

- **输入区状态行增加主题分隔线**（`UI-STATUS-DIVIDE-1`）：Row 2 状态行（角色 / 能力徽章 + 上下文圆环）与 Row 1 按钮行原本只隔 `#inputFooter` 的 4px gap、同底色无色差 ⇒ 按钮在 `UI-CTL-BORDER-1` 去边框后被读成一块。现给状态行加 `padding-top: sp-2`（6px）与 `border-top: var(--line-solid)`（1px 面板边框色，与 `.context-ring__injection` 同源同值，不新造颜色令牌、不加实体边框）。**对消费者**：仅视觉分隔，输入区高度增加 6px；交互、DOM 层级与按钮无边框契约均不变。

- **收回 LLM 用户级资产写权限**（`ASSET-WRITE-SCOPE-1`）：此前宿主装配与 `allowedPaths` 热更新会把 `globalStorage` 的技能 / 角色包目录并入白名单，使 `write_file` 可写用户资产；真机实证该约束对代码执行面无效（模型可改写临时脚本直接删改），且「可写但禁止覆盖」只在 `write_file` 分支生效，属守不住的承诺。现装配与热更新**不再**注入用户目录，用户级装载改由「添加到用户级」复制入口完成；项目级写入与用户级目录**读取**链路保留。**射程边界**：`run_code` / `run_skill_script` / `run_project_script` 仍可绕过，如实登记、本轮不设防（不造沙箱、不加字符串拦截、不改权限模型）。**对消费者**：`write_file` 写用户资产目录由「可写」回到「被基准根拒绝」；手工往 `globalStorage` 投放仍可用（无提示、无回退，见台账 `ASSET-SNAPSHOT-GAP-1`）。

- **角色包同名策略反转：由「内置优先、用户静默跳过」改为项目 > 用户 > 内置**（`ASSET-PROJECT-SCOPE-1`）：此前额外目录（用户级）的同名角色包会被**静默跳过**，内置包恒胜；现按加载顺序覆盖（内置 → 用户 → 项目，后加载者胜），同名胜出 / 被跳过都会留**可见痕迹**（`logger.warn/info` + `loadExtraDir` 返回值 `conflicts` + `lastExtraConflicts`）。**这是面向用户的可见行为变化**：原先被静默忽略的用户同名包现在会接管内置包；设置页角色包来源徽章新增「项目」，项目级包可覆盖用户级与内置。**对消费者**：依赖「用户同名包不生效」旧行为的用户需重命名该包；技能侧同名策略不变（仍允许覆盖，两翼方向差异见 `SKILL-CREATE-1` 补注）。

- **设置页「刷新技能」改为真重扫**（`SKILL-REFRESH-1`）：此前只重读内核内存快照，用户新增技能文件必须 Reload Window 才可见；现刷新走 `agent.skills.resyncUserSkills()` 后重推技能列表（`userAssetRefresh.ts` 薄委托，技能 / 角色包两个刷新按钮共用同一套净差文案）。**对消费者**：点刷新即可看到手工投放或新建的技能，无需重启窗口。

- **输入区控件统一为无边框 `.ctl` 基类；选中态由边框改为图标染色**（`UI-INPUT-CTL-1`）：skill / 模型触发器与润色 / 上传 / 暂停按钮改由单一 `.ctl` 基类提供形态（`border:none`、2px 圆角、hover 底色 + 前景提亮、`[aria-disabled]` 统一置灰），各自不再自写 `border` / `border-color` / `border-radius`；发送按钮（实心、不挂 `.ctl`）补 1px 紧凑焦点环（全局 2px 对 32px 方钮偏重）。**选中态**（已挂载 Skill）由「accent 边框」改由「常驻图标染色（`.ctl--on` 的 accent 前景）」承载——**不写常驻底色**：`--accent-bg-hover` 实际映射 `--vscode-list-hoverBackground`（中性灰），常驻灰底会让选中态「看起来一直处于 hover」且与 hover 同底，三态不可分。**为什么**：边框在输入区同时承担了两种互斥语义（常驻选中 vs 瞬时 hover），去边框后必须让「常驻」走常驻通道（颜色）、「瞬时」走瞬时通道（底色）。**对消费者**：纯样式，零协议 / 零 DOM 结构变化（仅给既有按钮与下拉触发器追加 `ctl` class，`buildDropdownHtml` 增可选 `triggerClass` 入参）。

- **角色包来源徽章判定与技能聚合统一**（审查轮 `P2-8`）：设置面板此前用裸 `startsWith(projectRolePacksDir)` 判来源，既无 `resolve` 规范化也无 `path.sep` 边界，与技能聚合的口径不一致 ⇒ 兄弟目录 `role-packs-x` 会被误判为项目级。现两处共用 `isPathWithin`（`resolve` 规范化 + `root + sep` 前缀），面板内第二份判定副本删除；该函数同时接受 `undefined` 根，调用方无需先判空。**对消费者**：来源徽章在兄弟目录同名前缀场景下不再误判。
- **覆盖确认文案与事务化实现对齐**（审查轮 `P2-9`）：导入覆盖弹窗原写「会先删除原内容」，而实现早已是「先备份再替换、失败回滚」——文案描述的是被退役的旧路径。现改为「会备份并替换原内容，失败自动回滚」。**对消费者**：仅提示文案变化，无行为变化。
- **设置页两个「刷新」提示改为实际覆盖面**（`SKILL-REFRESH-1`）：两个 tooltip 此前都写「重扫**用户**…目录」，而执行面 `resyncUserSkills` / `resyncUserPacks` 均重扫**全部已登记额外目录**（项目级 + 用户级，且含内置复活）——真机实测：把文件放进 `<项目>/.memora/skills/`、不重启窗口、点刷新即出现。现两处提示改为「重扫项目与用户…目录」，协议注释与相关行内注释同步订正。**对消费者**：仅文案与注释变化，零行为变化（两个入口的实际重扫范围本就一致）。
- **输入区控件悬停底色改为可感知**（`UI-INPUT-CTL-1`）：`.ctl` 族悬停底色原用 `--accent-bg-hover`（映射 `list.hoverBackground`），与输入卡底色 `input.background` 近似同色（Dark Modern Δ≈7/255、Light Modern Δ≈15/255）⇒ 真机逐像素比对读成「悬停无变化」。现只把该族悬停底色换成既有 `--surface-hover`（`toolbar.hoverBackground`，全站其它 hover 已用它），不动全局 token 映射、不新增变量；选中态仍只靠前景 accent 染色、无常驻底色，选中 + 悬停 = 染色保留 + 底色出现。**对消费者**：悬停可感知，三态仍可分。

### Fixed（宿主）

- **MCP `readOnlyHint` 映射进只读闸**（`READONLY-CUSTOM-1`）：内核只读闸改为查「全部工具定义」后，`toToolDefinition` 此前从不写 `readonly` 字段的 MCP 工具会按缺省 false 被一律拒绝——只读 server 工具在只读模式全部不可用。现按既有判据 `readOnlyDeclaration`（`annotations.readOnlyHint === true && annotations.destructiveHint !== true`）显式映射：声明只读 ⇒ `readonly: true`；缺省 / false / 与 `destructiveHint: true` 矛盾 ⇒ 显式 `readonly: false`（不靠字段缺省，边界可审计）。与 `diskWrite` 同源镜像（同一份 `readOnlyDeclaration`，避免「写序说只读、只读闸说会写」的双头语义）。**对消费者**：MCP 读工具在只读模式恢复可用；`readOnlyHint` 仍是 server 自报，谎报只读同时绕过写串行闸与只读闸——该残余风险随本条一并放大，见仓库台账 `READONLY-CUSTOM-1`。
- **压缩包导入覆盖写到一半失败会毁掉原有资产**（`ASSET-ZIP-IMPORT-1`）：此前覆盖路径是「先删旧目标 → 再逐条写」，磁盘满 / 进程被杀 / 断电都会留下半包，且旧包已被删除、无法恢复（既有用例只覆盖「取消不动」与「成功替换」，失败中断无射程）。现改为**暂存 + 换名**：内容先写进目标同父目录的隐藏暂存区（同卷 ⇒ `rename` 原子），目标已存在时先换名成备份、提交成功才删备份；写入或换名任一步失败即反向换名回滚，旧目标按字节原样恢复，暂存与备份一并清理（清理失败只记日志，不误报导入失败）。残留按「严格命名 + 超过 1 小时」双判据在下次导入时清理，不删并发进行中的暂存。**对消费者**：成功路径的最终结果与文件数不变；失败时新增两种可读原因（「写入失败（目标未改动）」/「换名提交失败，已回滚」）。
- **导入与内置同名的角色包改为前置拒绝**（`ASSET-ZIP-IMPORT-1`）：同名判定此前只针对目标目录——内置包不在用户 / 项目根下，与内置同名的压缩包会直接落成用户包；按加载顺序（后加载者胜）它会接管内置包，用户可能以为内置功能消失。现构建期导入新增可选 `isNameTaken` 判据（判定留在命令层：内核 `rolePackManager.get(name)` 的 `filePath` 落在内置目录即命中，并另扫一遍内置目录清单，覆盖 `get` 未命中与 Agent 未就绪），命中在**解析目标 / 建目录之前**返回，原因写明「已存在同名角色包（内置）……请改名后再导入」，零写入。**对消费者**：与内置同名的压缩包导入改为明确拒绝；用户 / 项目级同名仍走既有覆盖确认，行为不变。**样本订正（2026-11-03）**：该现象**未获真机样本证实**——真机那次是模型把中文名同时写进 `name` 与 `displayName`，库内并无同名内置包（内置角色包仅 `memora助手` / `共鸣小说家` / `白话方案设计师` 三个）；本条保留为「同名输入的前置守卫」，不记为「已复现缺陷的修复」，显示名与标识的冲突面另见台账 `ROLEPACK-DISPLAYNAME-COLLIDE-1`。
- **回滚失败的备份会被后续清理删掉**（`ASSET-ZIP-IMPORT-1`）：覆盖提交回滚失败时旧内容留在 `<目标>.bak-<hex>`，而残留清理对 `.bak-` 一视同仁（仅按 1 小时过期）⇒ 用户旧内容的**唯一副本**会在下一次导入时被删除，与回执里「备份保留在磁盘，请手工恢复」自相矛盾。现回滚失败即把备份改名为 `.<目标名>.recovery-<hex>`（前导点让技能 / 角色包扫描器跳过，避免旧目录被当作同名包重新装载），清理逻辑对该形态**无条件跳过**，回执与日志给出绝对路径。**对消费者**：覆盖失败不再静默销毁旧内容；`.recovery-` 需人工确认后方可删除。

- **重载技能后已打开的面板仍是旧快照**（`SKILL-REFRESH-1`）：`memora.reloadSkills` 空闲路径只重扫内核池，没有主动回推已打开的设置页与对话面板；用户随后点「刷新」时 `resync` 已无净差，面板继续显示重载前列表。现空闲重载后同时刷新设置页技能 / 角色包两份列表与对话区技能下拉，忙碌路径仍按带 `source` 的两条请求提交后由内核补执行。**对消费者**：重载 / 新建技能后已打开面板即时更新，无需重开面板。
- **模态确认框 12 处调用点收口为单一 helper**（`MODAL-DUP-CANCEL-1` 第二段）：第一段只迁入了两个「同名覆盖」调用点，其余 12 处（`settingsPanel` 5 / `chatPanel` 3 / `fileChangeView` 2 / `memory` 1 / `userDataReset` 1）仍各自直调 `showWarningMessage(..., { modal: true }, ...)`，判据写法不统一（存在 `choice !== '删除'` 这类负判据）。现全部迁入 `host/ui/confirmModal.ts`，判据统一为「`resolved === confirmLabel`」，取消分支零写入；`scripts/verify-modal-cancel.mjs` 同步上**严闸**：生产代码 `modal: true` 只许出现在 helper 内，违规非零退出并挂进门禁。**对消费者**：可见行为等价（确认文案不变、取消仍走系统 Cancel），只是按钮集与判据收进唯一入口。
- **Linux / macOS 上中断执行后孙进程残留**（`TOOL-ABORT-KILL-1` 宿主侧补齐）：宿主执行器 `spawn` 子进程时未设 `detached`，而内核 `killProcessTree` 的 POSIX 分支按 `process.kill(-pid)` 杀**进程组**——`-pid` 指向的组从未存在 ⇒ 每次 `ESRCH` 后降级为「只杀直接子进程」，脚本再派生的孙进程成孤儿继续运行（Windows 走 `taskkill /T`，不受影响，故此前只在 ubuntu CI 暴露）。现 POSIX 上让子进程自成进程组（`detached: true`），中断即杀整组。**对消费者**：Linux / macOS 上中止代码执行后不再残留子进程；Windows 行为不变。

### Removed（宿主）

- **退役零调用方的资产写盘器与僵尸常量**（`UI-CREATE-PRUNE-1`）：`host/userAssets/write.ts` 的技能单文件落盘与角色包模板复制两套写盘函数在生产侧零调用——表单新建入口剪除后，真实写盘只剩「对话走内核 `write_file`」与「压缩包导入 `zipImport`」两条，留着它就是第二套覆盖语义（`pathExists` → `writeFile` 还带 TOCTOU）。现只把**校验能力**迁到独立的 `validateSkill.ts`（`validateSkillAsset` 只校验、不落盘，由 `zipImport` 复用），写盘函数、`ROLE_PACK_TEMPLATE_REL_PATH` 僵尸常量及其测试一并删除；执行面 / 零写入判据的模块边界写进 `path.ts` 头注释。**对消费者**：零行为变化、零公开导出变动，纯内部收敛。

## [5.4.0] · 2026-11-02

### Deprecated（内核）

- **`OPAQUE_WRITE_TOOL_NAMES` 转废弃登记（本版不移除，6.0.0 移除）**（`DISKWRITE-CUSTOM-1` 尾刀）：该派生集（内置 `diskWrite:'opaque'` 写工具名集）此前挂公共面只为**宿主 `chatPanel` 的旧事件兜底**；判据收敛为 `tool_start` 上报的 `diskWrite` 声明后，宿主已零真实消费、文档亦无承诺。按「公开面只留真实消费或明文承诺」政策，本版**保留导出**并标 `@deprecated`（声明 JSDoc + 手册 §十六 承诺面同批登记），**6.0.0 移除**——移除清单真源 = `tasks/待完成任务.md` · `DEPRECATE-1`。**为什么**：无消费者的公共导出是「顺手 export」的遗留形态，但直接删除会让外部接入者失去预警期；走完一个 major 周期的废弃登记更稳。**对消费者**：本版零行为变化、零编译影响；请改用 `ToolDefinition.diskWrite` 声明自行筛选。

### Added（内核）

- **技能显示名 `SkillEntry.displayName`**（`SKILL-DISPLAYNAME-1`）：`SkillEntry` 增可选 `displayName`，值 = 技能正文首个 H1（解析单点 `utils/scanner.extractDisplayName`，`SkillManager` / `RolePackManager` 共用；围栏内的 `# 注释` 不算标题）。**只供 UI 展示、不进模型面**——L1 清单真源 `SkillManager.formatSkillForPrompt` 仍只读 `name` + `description`（把显示名写进清单，模型会拿中文名去 `read_skill`，而内核按 `name` 寻址，每次必落空）。**为什么**：Agent Skills 规范的 `name` 限定小写英文 / 数字 / 连字符，中文技能只能挂英文 id，宿主的选择器 / 输入盒 chip / 设置页卡片上全是英文。**对消费者**：纯新增可选字段，零既有签名变更、零行为变化；缺失（正文无 H1 / 角色包技能正文未缓存）时由展示面回退 `name`，内核不做兜底拼装。

### Changed（内核）

- **内置角色包技能内容对齐显示名契约**（`role-packs/` 30 个技能）：正文 H1 去掉 `# <id>：` 前缀，收敛为纯中文显示名（如 `# 单一真理源（SSOT）自检`）——此前 H1 重复了 `name` 里的英文 id，界面会显示成「id：中文」。作者规范同步：`docs/architecture/role-pack-spec.md` 的 frontmatter 示例与 skills 条目写明「正文首个 H1 = UI 显示名、不进 L1 清单」；新增守卫用例（`builtinPackCoverage.test.ts`）钉死「每个内置技能有 H1 且不与 name 重复」，防新增技能静默退化为英文 id 展示。
- **后台通道失败升级前台一次**（`BG-ESCALATE-1`）：新增 `src/llm/backgroundProvider.ts` 的 `resolveBackgroundProvider(background, foreground)`，把「后台 Provider 选谁 + 后台失败怎么办」收敛为唯一判定点（装配期与热切换两处接入点各产出一份结果，均注入同一组三个后台消费者）。后台通道（轮次摘要 / 会话归档 / 文本润色）在**未产出任何增量**时调用失败 → 自动用前台 Provider 重试一次；已流出内容、或用户已取消 → 不重试（重发会产生重复正文）。**为什么**：原实现是 `backgroundProvider ?? provider` 裸回退，后台模型一次抖动 = 该次摘要丢失 / 归档跳过，而前台 Provider 明明可用。**对消费者**：零签名变更；未配置后台 Provider 时**原样返回前台实例**（不包装、零开销）；已配置时行为变化仅限「后台失败多一次前台请求」。**边界**：主对话 `AgentLoop` 完全不经过本模块（主对话换档属动态分档，已拒枝）。**同日收口**：`TextPolishManager` 补 `setBackgroundProvider`（形态与 `SessionArchiver` / `RoundSummaryGenerator` 同构），热切换从「归档 + 摘要跟随」补成三个消费者全覆盖——此前用户改后台模型后点「润色」仍走装配期实例；该方法经 `Agent.polish` 对消费者可达，已登记进公开成员面基线。
- **前台换档重解析后台通道**（`BG-ESCALATE-1` 第三刀）：`Agent.setProvider` 此前只替换前台 Provider，后台消费者（轮次摘要 / 会话归档 / 文本润色）仍持有上一次解析结果 ⇒ 未配置后台模型的会话在前台换档后，后台任务继续发往**旧前台实例**。现 `setProvider` 与 `setBackgroundProvider` 两入口统一走私有 `applyBackgroundChannel()`，每次按当前「后台配置 + 前台实例」重新求值，且不再向消费者传 `null`（消费者的 `null` 语义是「回退装配期只读快照」，对热切换无效）。**为什么**：`resolveBackgroundProvider` 的判定点只在这两个入口被调用，腐化形态 = 后加的入口忘了重解析。**对消费者**：零签名变更；未配置后台 Provider 时，换前台后的后台任务改用新前台；已配置后台时升级兜底同样指向新前台。

### Fixed（内核）

- **`diskWrite` 声明覆盖自定义工具**（`DISKWRITE-CUSTOM-1`）：写序判据从「内置工具静态名集」改为「工具定义行 `diskWrite` 声明」（查找序 = 当前定义快照（含自定义工具）→ 内置全量兜底），三处消费面同步收口——① 同路径写串行闸 + opaque 屏障；② 写后 `read_file` 缓存与覆盖度台账失效；③ `tool_start` 事件新增可选 `diskWrite` 字段供宿主改盘追踪，宿主 opaque 分支的 `tool_result` 侧一并改为消费写前登记（写前扫快照 / 写后按登记 diff，一次判定双向对称）。**为什么**：宿主经 `registerTool` 注册的写工具此前绕过串行闸（同一 step 内并行 `insert` + `append` 会静默丢内容）且不触发宿主改盘追踪（扩展安全契约不完整）。**对消费者**：`ToolDefinition.diskWrite` 自本版起对**所有**工具生效（含自定义）；`PATH_WRITE_TOOL_NAMES` / `OPAQUE_WRITE_TOOL_NAMES` / `WRITE_PATH_EXTRACTORS` 保留作内置契约钉与旧事件兜底，不再是唯一判据来源。
- **写侧止损覆盖声明型自定义写工具**（`DISKWRITE-CUSTOM-1` 补面）：`write_loop` 原只 `matches('write_file')` ⇒ 自定义写工具的「同路径连续失败」不进止损。现按工具声明 `diskWrite:'path'` 接入失败连击判据（只依赖目标路径 + 执行失败，与写入模式无关）；**整文件覆盖连写仍只认内置 `write_file`**（自定义工具无 `mode` 约定，缺省不得当成 overwrite，否则会冤拦正常增量写）。自定义写成功只清本路径失败计数、不推进内置连写链（防污染）。**对消费者**：注册 `diskWrite:'path'` 的自定义写工具连续失败达阈值会被 `[WRITE_FAIL_STOP]` 拦截；`diskWrite:'opaque'` 不接入（路径不可静态定位，无计数主体）。

## [5.3.0] · 2026-10-31

### Added（内核）

- **`Agent.currentRoundId()`**（`INTERRUPT-SETTLE-1`）：读当前在途轮次 id（`''` = 无在途轮），与 loop 层同源同值、不缓存副本。**为什么**：`TurnState.waiting` 投影**不含** roundId（ask 挂起时轮身份从快照里消失），而 ask 期停止收场需要轮身份做归属（折叠区归属 / 容器底栏时间与复制/分叉/删除 / 分叉锚点）；缺它时宿主 `settleRoundFooter` 首行 `if (!roundId) return` 直接早退，中断轮底栏整块不出现（真机 2026-10-31 实证）。**对消费者**：纯新增成员，零既有签名变更、零行为变化；放弃动作走独立的 `abandonTurn()` 读口（见下），轮身份与放弃结果互不耦合、两个读口各管一件事。

- **`Agent.abandonTurn()`**（`TURN-EXISTENCE-1` · ADR-044 二/三刀）：主动放弃当前在途轮的单点原语——① `cancelAsk()` 取消在途提问（只动进程内 `pendingAsk`，保 tool 配对不变量）；② `appendInterrupted` 中断收场落盘（盘面得一条诚实的中断记录，失败降级告警不抛）；③ 清当前暂停检查点并以结果作 `boolean` 返回（宿主据此提示「检查点已清理」；无检查点返回 `false`）。**为什么**：停止一个停在 ask / 长循环的轮此前没有内核原语，「放弃」语义散在宿主各处。**对消费者**：纯新增成员，零既有签名变更、零删除。
- **导出 `isRoundSuccessful`**（`METRICS-OWNER-1` 缓冲 · `INTERRUPT-SETTLE-1` 顺手修）：「轮是否成功收场」判据单点（盘面 `status === 'complete'` 投影），与既有 `isRoundSettled` 同文件同族挂出。**为什么**：宿主 `metrics.success` 原为宿主私有口径（`!aborted && !paused`），会把内核 failed 收场（盘面 `interrupted`）误标成功；判据收口内核后宿主不再自写状态比较。**对消费者**：需要「成功/失败」口径的面直接消费该函数，勿再自写 `status` 比较（与 `isRoundSettled` 同一条禁令）。
- **导出 `isWithinLocalDay`**（`E2E-TZ-SALVAGE-1`）：本地日期 ↔ UTC 时间戳换算判据单点（本地日区间 `[D 00:00, D+1 00:00)` → UTC 比较）。**为什么**：会话 ID 用本地日期、轮 `createdAt` 用 UTC 的双口径换算此前内核与宿主各写一份（宿主那份写错即漏打捞，见 Fixed）。**对消费者**：任何「按本地日过滤 UTC 时间戳」的面复用同一函数，不另立换算。
- **`AskQuestion` 增可选 `askCallId`**（`ASK-BATCH-IDENTITY-1` · ADR-043）：多问批次每题的身份 = 对应 `ask_user` 工具调用 id，由 `parseAskCalls` 按序单点填入（第 i 题 ↔ 第 i 个 toolCallId，与 `pendingAsk.toolCallIds` 同序同源，零新增状态），并随 `onPendingQuestion` / `question_pending` chunk / `takeAnsweredAsk` 快照贯通到落盘链路。**为什么**：运行时行 id（宿主自造）与盘面行 id（内核装配）两个产地、永不相遇，「实时行-重放行」配对只靠时序巧合。**对消费者**：纯新增可选字段，零既有签名变更；不做身份配对者可忽略。

### Fixed（内核）

- **ask_user 整批空问题不再挂起**（`ASK-QGUARD-1`）：`question` 空 / 纯空白的整批调用此前照常挂起等用户作答，只能干等 ask 超时（默认 30 分钟）。现整批空当场拒收：以明确错误回喂 tool result，让模型同轮重问。不变量保持：整批逐条回填 tool 消息（配对不变量不破）；`askCountThisTurn` 不计未发出的提问（askLimit 语义是防打扰，空问题不构成打扰）。**对消费者**：行为变更——全空批次立即收到错误而非静默等待；含至少一个非空问题的混合批仍正常挂起（混合批里的空问题单列 `ASK-MIXED-BATCH-1` 观察中）。
- **在途提问崩溃前落盘**（`E2E-ASK-LOSS-1`）：AI 已提问、用户未答时进程死亡 ⇒ 问题文本此前**完全丢失**（盘上轮只有 user 消息，重启只剩「没有问题的中断」，真杀进程实测）。现提问在挂起前随轮落盘，重启后收场转化出逐题 `unanswered` 记录——「问了什么、给了什么候选项」重启可回看。**对消费者**：自实现 `IRoundStore` 者无需改接口（落盘走既有 `pendingAsk` 字段）；崩溃重启后提问不再丢。
- **多问批次逐题落盘**（`ASK-MULTI-Q-1`）：作答 / 超时 / 批次内跳过三形态每题各落一条持久记录——作答题 `question-answer` + 各自答案、跳过题 `unanswered` + `[ASK_ABORTED]` 占位（与 LLM 收到的 tool result 同构）、超时整批 `timeout` + 超时通知。此前落盘只取首问，Q2..N 的问题与候选项只存活在内存。**对消费者**：重启回放多题批次可见完整 N 条问答对；`takeAnsweredAsk` 返回元素结构扩宽（成员名不动，旧读者结构兼容）。
- **凌晨崩溃轮打捞的时区口径**（`E2E-TZ-SALVAGE-1`）：会话 ID 用本地日期、轮 `createdAt` 用 UTC ⇒ 本地 00:00–08:00 创建的中断轮打捞不到（UTC+8 下每天 8 小时窗口静默丢轮）。换算判据收敛为单点 `isWithinLocalDay`（见 Added），内核 `inMemoryRoundStore` 与宿主 `WorkspaceRoundStore` 同一函数同判据（单侧改 = 分叉，已被测试钉死）。**对消费者**：打捞过滤如自行实现，复用该单点，勿再手写换算。
- **未收场轮不再「凭空消失」**（`TURN-EXISTENCE-1` · ADR-044 一/四刀）：轮的存在性不再绑死「收场」——建轮即入会话视图（此前一轮要等收场才可见；ask 超时等停滞轮在会话视图不可见、重启后也不被当「需打捞的中断轮」，用户体感「说过的话凭空消失」而盘上仍在，真机 2026-10-31 实证）；ask 超时兜底去相位化（停滞轮有确定性收场兜底）；孤儿判据口径随之收窄。**对消费者**：自实现会话视图 / 回收判定者将看到轮在创建期即出现；`Round.refCount` 语义以 `roundStore.ts` 注释为准。

## [5.2.0] · 2026-10-29

> **本区归属**：仅**内核**变更；SemVer 定档**随本区收口复核**——本区现有三批：①**文档 + 测试守卫**（**运行时代码零变更、公开面零变更**），含**三件契约守卫增量**（公开面 diff 快照 / 可达成员面冻结表 / 随包接入指南一致性，封住三处「消费者可感知的契约变更会静默通过」的真实漏洞）与**一件文本卫生守卫**（全仓 U+FFFD 乱码扫描）；②**一处运行时行为修复**（`ISessionStore.loadMessages` 的附件契约补齐，见 Fixed 小节，**公开面零变更、零签名变更**）；③**一处运行时功能项**（图片输入内核面，见 Added 小节——`ImageRef` / `ImageResolver` / `imageTokens` 三导出与三个 `attachments?` 字段在 5.1.0 中均不存在，**公开面纯新增、零删除、零既有签名变更**）。③ 使本区按 SemVer 定档 **minor（5.2.0）**——与 2026-10-27 拍板的版本号自洽；①②单看是 patch，被③吸收。
> **收据与拍板过程**：见仓库台账（npm 包不含）ID 锚 `RUNTIME-TIER-1`（运行时门槛）/ `PUB-SNAPSHOT-1`（公开面快照守卫）/ `PUB-REACHABLE-1`（可达成员面守卫）/ `GUIDE-AUDIT-1`（接入指南核查）/ `GUIDE-GUARD-1`（接入指南守卫）/ `ONBOARD-MIN-1`（最小接入面叙事）/ `FFFD-GUARD-1`（全仓乱码清零与扫描守卫）/ `IMG-1`（图片内核面）/ `IMG-3`（能力位透传链）。
> **发版纪律**：本区标题日期须在打 tag 前改为实际发布日（`scripts/verify-changelog-version.mjs` 挂 `release.yml` 校验；已发布 tarball 不可变，见 `RELEASE-CHLOG-DATE-1`）。

### Added（内核）

- **公开面 diff 守卫「向 E」**（`PUB-SNAPSHOT-1`）：`publicApiSurfaceGuard.test.ts` 新增公开面 ↔ **冻结快照**（2026-10-27 冻结，计数以快照数组自身为准）逐位对账——删除或改名任一 `src/index.ts` 导出即红。**为什么**：原向 A/B/C/D 全部从「现存集合」出发迭代，符号一旦被删就不再被任何闸门检查——**任何被删除的导出都会全库静默**（实测：删 `isRoundSettled`，它**宿主真实消费**但不挂文档承诺面 ⇒ 仅向 E 变红、其余全绿）。**对消费者**：零运行时行为变化；此后删除公开导出必走「清算 README / 手册承诺与全部消费方 → major」的显式流程。新增导出仍先过向 A，同批补进快照（快照注释写明二选一更新纪律，不存在「改断言让它绿」的第三选项）。
- **可达成员面守卫**（`PUB-REACHABLE-1`）：`publicMemberSurfaceGuard.test.ts` 新增「可达成员面」层——冻结**经已登记符号的公开 getter 返回、但未挂 `src/index.ts` 导出面**的类的公开成员清单（实测 **7 类型 / 133 成员** = `AgentLoop` / `ToolExecutor` / `MessageHistory` / `SkillManager` / `SecurityGuard` / `WorkProjectionManager` / `TextPolishManager`），增删即红。**为什么**：该守卫原只遍历**导出符号** ⇒ 不挂导出面的类完全不在射程——`SecurityGuard` 虽未从包入口导出，但 `Agent.get security` 返回它，消费者（宿主设置面板 / 装配层）**真实在调** `agent.security.setConfirmWrites(...)` 等方法，而 5.1.0 新增的 `requestToolCallConfirmation` 也在该面上 ⇒ **删改这些方法此前任何闸门都不红**（消费侧仅 TS 编译期拦截）。**对消费者**：零运行时行为变化；此后这类「经公开 getter 可达」的方法增删同样必走审查（新增 = 真能力还是谎报？删除 = 纠谎还是误删？），不再静默。冻结范围经三轮收紧（排除 TS 内置类型 / 内部协作对象 / 零消费类型），避免「为完整性而完整性」给内部实现上枷锁。
- **随包接入指南一致性守卫**（`GUIDE-GUARD-1`）：`integrationGuideGuard.test.ts` 把 `docs/memora-接入指南.md`（**随包发布**、22 个可照抄的 TS 代码块）纳入机检——① 代码块 `import` 的符号必须存在于 `src/index.ts` 导出面；② 代码块与行内 `agent.X` 必须是 `Agent` 公开成员（**解析 `extends` 链**，故 `agent.on` 不假红）；③ 文档**自称「接口全集」**时示例类必须实现接口全部必需成员；④ 扫描面归零即红（防路径漂移导致恒绿）。**为什么**：该文档此前**不在任何文档守卫射程**（既有守卫只对账 README 与 API 手册），两处真伤因此长期存活——示例里的 `appendMessage` **内核全仓不存在**（`ISessionStore` 有 11 个必需方法，示例只写 3 个 ⇒ 消费者照抄必编译失败）、`agent.projects` 僵尸引用（该 getter 已于 5.0.0 随项目层退役）。**对消费者**：零运行时行为变化；此后该指南的 API 引用与「照抄可编译」承诺随内核一起被机检。判据全部**实时读源码**（不建冻结表 ⇒ 无第二份真源）；**历史留痕**（明写「已移除 / 已退役」的表述）与**合法节选**示例均豁免，不误伤正确写法。
- **全仓 U+FFFD 乱码清零 + 替换字符扫描守卫**（`FFFD-GUARD-1`）：新增 `src/__tests__/replacementCharGuard.test.ts`——对全仓十二种文本后缀（含 `.trae` / `.github` 等隐藏目录）扫 U+FFFD 替换字符，判据为「零违例 + 扫描面下限断言（防空集假绿）+ 判据探针自检 + 与 `scan:phrase` 排除集的逐元素同源契约（防双写漂移）」；同批清零 **4 处存量乱码**（内核 `textSanitize.ts` 生产注释、宿主 `chatView.ts` 注释、仓库台账与方案文档各 1 处——生产注释**随编译进 dist .js 出货**，见 `package.json` 构建无 `removeComments`）。**为什么**：乱码是「没有任何测试会红」的伤（读者肉眼可见、机器不报错，与措辞折叠同族），4 处经 git 溯源均 **born corrupt**（入仓即带、原文不可从 VCS 恢复，只能语义重构），此前无任何闸门扫描此类损坏。**对消费者**：dist 注释里一处乱码的文本修复（零运行时行为变化）；此后文本文件混入替换字符在测试闸门即红。
- **图片输入（多模态用户输入）内核面**（`IMG-1` / `IMG-3`）：公开面**纯新增**——① `ImageRef`（宿主采集侧构造的图片引用：`sha256` / `mime` / `width` / `height` / `bytes` / 必填 `name`）；② `ImageResolver`（宿主持有的**运行时回调**，把 `ImageRef` 物化为 `{url}` 或 `{text}` 占位文案——内核零外部 IO，回调不可持久化、不进任何配置 DTO）；③ `imageTokens`（单图 token 估算**单点公式**，入参只要宽高子集，宿主入口限额直接复用，不各写一份数学）；④ `Message` / `RoundMessage` / `SessionMessage` 各增可选 `attachments` 字段（随 `loadMessages` 恢复链带回，见 Fixed 小节）；⑤ `ProviderConfig` 增 `supportsVision`（缺省 `false`——「声称看得见图却看不懂」比「坦承不支持」危害更大）与 `imageResolver`；⑥ `Agent.chat` / `AgentLoop.processUserInput` 增可选 `attachments` 参（仅流式入口承载）。带图请求发往未声明 `supportsVision` 的模型时**一级门禁 fail-closed 明确拒绝**（读**路由后** provider，非配置快照）；resolver 未命中的图推**可见占位文本块**，绝不静默丢。**为什么**：多模态输入的内核契约与执行面——OpenAI `image_url` 形态序列化、token 计量与占用环复用同一公式、无附件请求体**字节级不变**（快照守门）。**对消费者**：不用图片的既有代码零影响（`attachments` 不带即字段不存在）；要用图须三件齐备——模型声明 `supportsVision` + 注入 `imageResolver` + 调 `chat()` 时传 `attachments`。

### Fixed（内核）

- **`ISessionStore.loadMessages` 的附件契约补齐：历史图片随轮恢复，并按窗口衰减**（`IMG-2` 断点B）：`ISessionStore.loadMessages` 的 JSDoc 新增契约句——user 消息**必须**带 `attachments`，且经 `LOOP_CONSTANTS.RETAIN_IMAGE_ROUNDS` 窗口衰减；内核 `InMemorySessionStore.loadMessages` 与宿主 `WorkspaceSessionStore.loadMessages` 同批落地，两实现与 `messageHistory.loadRoundBasedMessages` **同判据同构**（`当前索引 − 消息索引 < 4`，索引一律 `roundIds.indexOf(round.id)` 取位——`getByIds` 会跳过缺失轮，用返回数组下标必错位）。**为什么**：本方法是内核 `restoreHistory` 的**唯一上游**，此前只透传 `role / content / timestamp / roundId`，漏掉了 5.0.0 起就存在于 `RoundMessage` 的 `attachments` ⇒ **重启宿主后历史图片全灭**（模型只见纯文本，连 D7 占位都没有；真机验收实锤）。**对消费者**：`loadMessages` 返回的 user 消息此后**会带** `attachments`（仅窗口内轮次）——自行实现 `ISessionStore` 的消费者不补该字段不会有任何报错，但历史图对其模型不可见；不需要该行为者可忽略该字段。**零签名变更、零公开面变更**；`RETAIN_IMAGE_ROUNDS` 仍是单点常量（其注释已同步登记**四个消费点**：三处窗口衰减 + 一处预读量）。

### Changed（内核 · 文档）

- **运行时门槛双档口径**（`RUNTIME-TIER-1`）：README 中英各三处对齐（「运行时要求」声明块 / 技术栈表行 / IMemoryStorage 表行）——包门槛 Node.js ≥ 22.0.0（与 `package.json#engines` 同源，**engines 刻意不收紧**，2026-10-16 A1 拍板）；SQLite 落盘工厂 `createNodeSqliteStorage`（`node:sqlite`）需 **Node ≥ 22.13**（22.13 起免 `--experimental-sqlite` 标志）。低于 22.13 时包可正常加载、内存存储照常可用，仅调用该工厂抛「需 Node ≥22.13」的 `NOT_AVAILABLE` 明确错误，**不会静默失败**。**对消费者**：npm 安装面此前只见 22.0.0 门槛、不知第二档能力线，现补齐双档事实。
- **最小接入面叙事**（`ONBOARD-MIN-1`）：README 中英边界声明后各增一段——构造 `Agent` 必填仅 **`projectPath` / `provider` / `dataDir` 三项**（`dataDir` 无缺省值，与 API 手册 §〇.5 同口径）；`storage` 缺省为内置内存实现（对话与记忆闭环照常，仅不持久化），`sessionStore` / `roundStore` / `tracer` 与五个外部工具 provider（`web_search` / `web_fetch` / `run_code` / `search_project` / 环境上报）均可选，不配只是不启用对应能力、不阻塞启动。**对消费者**：纠正「接入需自实现一整套存储/会话接口」的错觉——要落盘直接用内置 `createNodeSqliteStorage` 工厂，无需自实现存储接口。

## [5.1.0] · 2026-10-25

> **本区归属**：仅**内核**变更；SemVer = **minor**（零删除 / 零既有签名变更；**行为变化共三处、均为修复方向、不构成破坏性**：① 脚本族执行面按正文裁决，命中黑名单/恒弹清单的执行行为收紧；② 写侧护栏判据改为「无进展」（`write_loop` 只计整文件覆盖与连续失败写，增量写不再计数）；③ `task_table_update` 不再被跨轮幂等跳过（防回喂旧任务表）。三者均见 Fixed 区）。公开面**分两层**：① **包入口符号面**增量 = **仅** `ToolDefinition` 加可选字段 `confirmPolicy`（类型面）——`SecurityGuard` 类与 `SCRIPT_READ_MAX_LEN` 均**未**从包入口 `src/index.ts` 导出；② **公开成员面**零新增（`publicMemberSurfaceGuard` 成员表未增元素），但 `agent.security` 本就是公开成员，其新增方法 `requestToolCallConfirmation(toolName, summary, needConfirm)` 对消费者**可达**（文档见 `docs/memora-api-reference.md` §2.6）。宿主侧 MCP 消费面（连接 / 设置页 / 审批卡）随宿主下一版独立成区、不占内核版本号（ADR-033）。逐条拍板与变异验证收据见仓库台账（npm 包不含），**按条目 ID 检索**（`tasks/待完成任务.md` 与 `tasks/archive/5.1.0-kernel.md`，不按区名——已发行版本区已于 2026-10-26 归元折叠）：`D1-MCP`（顶层条目仍留主台账 `tasks/待完成任务.md`）；`CMD-1-BYPASS` 的实现收据见主台账 `㉔` 条、最后一面见 `tasks/archive/5.1.0-kernel.md` 的 `CMD-1-CONTENT` 条目；`CMD-1-CONTENT` / `GUARD-WRITE-PROGRESS-1` / `IDEM-TASK-TABLE-1` 均在 `tasks/archive/5.1.0-kernel.md`。
> **发版纪律**：本区标题日期即**实际发布日**——`scripts/verify-changelog-version.mjs`（挂 `release.yml`，不进 pre-push）校验「合法日历日期 + 与发布日相差 ≤1 天」；已发布版本的 npm tarball 不可变、改不回来（`RELEASE-CHLOG-DATE-1` 血训），故日期须在打 tag 前定稿。
> **日期口径（2026-10-27 澄清）**：本区标题日期 = **打 tag 的那个日历日（本地时区）**；台账「版本索引」的发布日期列 = **npm 上架日（北京时间）**。二者可能差一天（5.1.0 = 本区 10-25 / 上架 10-26，跨午夜）⇒ **两者都正确，非笔误**。

### Added（内核）

**MCP 工具接入的内核接口（`D1-MCP` 切片 0 · 2026-10-23）**——MCP SDK 与传输全在宿主依赖，内核仍不认识 MCP、零第三方运行时依赖不变

- `ToolDefinition.confirmPolicy?: 'always' | 'audit'`：自定义/外部工具（如宿主接入的 MCP 工具）声明审批意图的**唯一字段**。**缺省 = 字段不存在 = 不过闸 = 现状**；刻意不设 `'never'`——宿主只需「关弹窗」，不需「关审计」。
- `SecurityGuard.requestToolCallConfirmation(toolName, summary, needConfirm)`：复用私有 `confirmGate` 的**单一确认入口**（一次入口、两种模式），`ToolExecutor.execute()` 的 custom 分支按上述字段过闸——`'always'` 弹确认、`'audit'` 自动放行但仍落审计，拒绝则不调 handler（`[ERR:TOOL_DECLINE]` + blocked outcome）。**为什么重要**：此前 custom 分支完全不过闸 = 动态工具源（MCP）零审批；补后**全仓仍只有一条审批路径**，不存在第二条。
- 审计**零新增类型**：确认统一走后恒落既有三值（`write-auto` / `write-confirm` / `write-decline`），工具调用补 `source: 'custom'` + `tool` + `path`（= 调用摘要，与 `run_command` 把命令塞 `path` 同构）；`confirmGate` 加可选 `source` 末参并透传**全部四个**审计出口（写入类不传 = `undefined`，零行为变化）⇒ 宿主既有「denied 计数」自动覆盖 MCP，宿主审计面零改动。
- `ToolExecutor.removeTool()` 的 JSDoc 由「供测试场景使用」扩为「运行时可注销」（`K2`，零代码改动）——宿主据此实现 MCP server 停用与工具集整换。
- **对消费者**：纯增量。不声明 `confirmPolicy` 的既有自定义工具行为完全不变；要接入动态工具源的宿主声明字段即得审批 + 审计。
- ⚠️ **本期刻意不做**（`K3`，有判据的拒绝）：不放宽 `ToolDefinition.parameters` 的 schema 类型（不支持嵌套 object / enum / anyOf）——`loop.ts` 的 prompt 渲染器只读顶层 `type`/`description`，放宽须连带改模型可见文案并回归全部内置工具，收益不抵风险；宿主侧以「结构映射 + 约束搬 description」适配。

**内置角色包 L1 增「编辑纪律基线」（`GUARD-WRITE-PROGRESS-1` 配套 · 2026-10-25）**

- 三个内置包（`memora助手` / `共鸣小说家` / `白话方案设计师`）的 `rules.md` 增一条**领域无关的编辑纪律**：增量写入优先（`replace` / `insert` / `append`）、同一文件多处修订在**同一回复内连续发出**、整文件覆盖仅用于确需重建且不反复覆盖、复核只读改动片段。`role-packs/` 在 `package.json#files` 内，**消费者可见**。
- 作者指南 §2.4 同步该基线，并明示 **L1（`rules.md` / `persona.md`）不得写运行时拒绝令牌**（`[WRITE_LOOP_STOP]` / `[WRITE_FAIL_STOP]`）——L1 常驻 system prompt，令牌会干扰「按令牌定位运行时拒绝消息」的消费方（纪律真源 `src/agent/guardRail.ts` GUIDELINES）。
- **为什么**：写侧护栏只拦「无进展」，**不拦「慢」**——真正决定模型行为的纪律必须写在 L1；真机 `round-1792904123909`（7 次被拦、5 处修订拖到下轮、27 分钟 / 116 万输入 token）即缺该条所致。

### Fixed（内核）

**脚本面内容裁决（`CMD-1-BYPASS` · 2026-10-25）**

- `SecurityGuard.confirmScriptRun` 接受可选第 4 参 `content`（= 将被执行的脚本/代码正文），内部喂给**同一个** `classifyCommand`：`deny` 恒拦（任何档位/权限，不进确认流程）／`always-ask` 恒弹（`owner` + `confirmScripts=false` 也弹）／`normal` 回落原档位判据。**为什么**：此前 `classifyCommand` 的唯一调用点是 `confirmCommandRun`，脚本面只看档位不看内容 ⇒「把 `git push` / `rm -rf` 写进脚本」零护栏，恒弹清单成了纸墙（一次工具调用即可绕过）。
- 已接入两面：`run_code`（内联代码传正文）、`run_project_script`（确认前读脚本文本）；正文 > `SCRIPT_READ_MAX_LEN`（20 万字符）**拒绝执行**（fail-closed，不给「读不动就放行」的口子）。
- `ALWAYS_ASK` 清单补 `git clean`（此前落 normal 档 = 默认档直接执行，真洞）。
- `BuiltinToolHandlers.readScriptFile` 加可选 `label`（默认 `run_code script_path`）：复用读正文时审计归属不再写死 `run_code`（原会把项目脚本的路径审计记到 `run_code` 头上 = 归属说谎）。
- 三处 decline 文案改中性措辞（「未获执行许可（命中恒拦 / 用户拒绝 / fail-closed）」）——原写「未获确认（用户拒绝…）」会把命中黑名单说成用户拒绝。

**技能脚本内容裁决（`CMD-1-CONTENT` · 2026-10-25）**

- `run_skill_script` 是脚本族最后一面（此前只判档位）。现确认点经装配期新注入字段 `ToolExecutor.resolveSkillScript`（与执行回调**共用** assembler 的 `resolveSkillScriptTarget`：角色包 → 全局池，解析顺序天然单点）定位脚本文件读正文，喂同一个 `classifyCommand`。
- 长度上限复用 `SCRIPT_READ_MAX_LEN`（本轮改为导出常量，三消费面共用，**不造第二上限**）；**不走项目根白名单**——技能目录 = 可信根（脚本经作者审阅），路径防逃逸由解析器自身保证（角色包 layer3 白名单 + `resolveSafePath` 边界 / 全局 `resolveLayer3ScriptPath` + 存在性校验）。
- fail-closed 分级：解析不到 = 不传正文（维持 `[ERR:SCRIPT_NOT_FOUND]`，执行点同一解析必返 null）；读失败 / 超长 = `[ERR:SCRIPT_DECLINE]` 拒绝执行。
- **对消费者**：`runSkillScript`（执行回调）契约与行为不变；不注入 `resolveSkillScript` 的装配（含既有单测）行为与补齐前完全一致。**至此四个执行面（`run_command` / `run_code` / `run_project_script` / `run_skill_script`）全部按正文裁决。**

> **不声称的内容（防误读）**：`classifyCommand` 是**字符串判据**——拦「模型手滑 / 幻觉 / 提示注入直接写出危险命令」，不是「危险执行总闸」；正文之外的间接载体（变量展开、编码混淆、执行期才决定的路径）拦不住。语义防护由**用户审批 + 审计溯源**承担，不由 denylist 承担。

**写侧护栏判据改为「无进展」（`GUARD-WRITE-PROGRESS-1` · 2026-10-25）**

- `write_loop` 原判据 = 「同路径连续写 N 次」，把 `mode=replace` 的逐处修订与整文件覆盖混算：第 5 次写入即硬拦，且被拦后 `read_file` **不复位**计数（`notifyExec` 原先只按 `matches` 分发，读事件根本喂不到该护栏）⇒ 该路径在**本 turn 内永久封死**。真机 `round-1792904123909` 实证：7 次被拦、5 处修订拖到下轮、27 分钟 / 116 万输入 token。
- 现判据 = **无进展信号**：① 仅整文件覆盖（`mode=overwrite`，缺省）计入连写（阈值 `writeLoop` 不变 = 5）；② 增量写（`replace` / `insert` / `append`）每次改不同片段，**永不计数**；③ 同路径连续**失败写**达新增静态阈值 `writeFail`（= 3）即拦，读成功 / 写成功即清；④ `failed` 不再被当作一次写（原实现会推进 streak）。
- `notifyExec` 改为**全量分发**（各护栏在 `onExec` 内按工具自过滤）——原「借 `matches` 路由」让一个字段担两份职责，护栏文案承诺的「先读再写」出口从未生效。
- 新增**放行钩子** `onAllow` / `notifyAllow`（同批洞补丁，真机 `round-1792919558093`）：同批工具调用先集中判定、后统一执行，判定阶段看不到结果 ⇒ 只靠执行后回喂的连写计数会被「一条回复内连发 N 次整文件覆盖」整批绕过（实测 6 次全部放行）。现于派发时**预登记整文件覆盖意图**，第 5 次同批覆盖即拦；执行回喂消费预登记（一次写只计一次），被拦未执行则撤销。增量写不登记（批量逐处修订仍零计数）。`write_fail` 刻意不预登记——批内看不到失败结果，预拦会误伤同批中本可成功的写。
- 文案：`[WRITE_LOOP_STOP]` 的出口改为**可执行**的「改用 replace/insert/append 增量写入」；新增 `[WRITE_FAIL_STOP]`（先读最新原文再写）。
- **对消费者**：`BlockedReason` 未新增/未改名（仍是 `write_loop`）、零公开签名变更、零新增 metrics 字段（拦截事实已在 round 事件的 `tool_result.blocked` 中，另立计数即第二真理源）。行为向修复：同一 turn 内对同一文件的增量修订不再被封顶。

**任务表更新不再被跨轮幂等跳过（`IDEM-TASK-TABLE-1` · 2026-10-25）**

- `BUILTIN_TOOL_IDEMPOTENCY.task_table_update`：`idempotent` → `non-idempotent`。**为什么**：幂等键只有 `name + 完整 args`，而 `task_table_update` 的 `plan_item_id` 是**位置序号**——跨轮 `task_table_write` 重写任务表后，同序号可能指向另一个任务项；此时同 args 重发会被「仅一次语义」跳过并回喂上一轮的旧任务表摘要 = **向模型谎报「已更新」而实际未更新**（真机观测：回显旧任务项）。重跑本身无害（状态确定），故与 `delete_file` 同判据——归入「禁止跳过」而非「重跑有害」。
- **对消费者**：`IdempotencyLevel` 枚举未变、零签名变更；仅该工具不再被跳过。内置映射现**无** `idempotent` 级工具（级别本身保留，供宿主自定义工具声明）。
- 同族**未改**（登记观察，不随本版动）：`write_file`（`idempotent-key`）跨轮「同 path + 同 content」仍会跳过——若文件在两次调用间被外部删除/改动，同内容重写不会落盘。无真机实证，且该跳过是核心重试去重通道，改动面大。

## [5.0.0] · 2026-10-23

> **📖 升级必读**：[`docs/memora-升级指南-4.x-到-5.0.0.md`](docs/memora-升级指南-4.x-到-5.0.0.md) —— 本区所有 Breaking 项的**改法**逐项在那篇，本区不重复**怎么改**。
> 本区归属：仅**内核**变更；SemVer = **major**（编译期破坏：删 23 个导出符号 + 32 个公开成员 + 3 个事件）。

### ⚠️ Breaking Removed（内核）

**多项目链整体删除（形态定案：一个 Agent = 一个项目 · `PR-SWITCH-1` / `PR-SWITCH-2` / `PUB-API-PRUNE-3`）**

- 删：`Agent.switchProject()` / `projectSwitched` 事件 / `AgentOptions.registryDir` / `agent.projects`（`list`·`registerProject`·`unregisterProject`）/ `ProjectRegistry` 类导出 / `ProjectEntry` 类型 / `projects.json` 写入 / `Agent.init(projectPathOverride?)` 的路径参数（变无参）/ `Agent.rebuildComponents()`。
- 为什么：注入的 storage **不随切换重建**——切了项目、存储不跟着换，**用了会错**（不是「没人用」）。多项目改用「宿主为每个项目各建一个 Agent 实例」；项目名推断摘为 `projectManager` 模块级纯函数保留。

**目标漂移检测链退役（`GOAL-DRIFT-1`）**

- 删：`SessionManager.updateGoal()` / `goalDriftDetected` 事件 / `SessionCheckpoint` 的 `mainGoal`·`currentGoal`·`goalChangeSeq` / `createCheckpoint(mainGoal?)` 入参（变无参，返回类型收窄为非 null）/ `goalConsistencyChecker` 整模块。
- 为什么：字面相似度判据实测**零区分度**（12 组正常子任务 12/12 判漂移，与 6 组真漂移完全不可分）；「两段文本是否意图一致」属语义判断，内核零依赖架构下永无可接模型。目标偏离防范交还用户在环 + `ask_user`（引导句属角色包 `rules.md` 范畴，当前零配置，见台账 `GOAL-DRIFT-2`）。

**记忆治理门面退役（`GOVERNANCE-SRC-1`）**

- 删：`MemoryGovernance` 类导出 / `agent.governance` getter / `dedupCompleted` 事件 / 装配产物 `dedupManager`·`memoryAdvisor`。
- 为什么：`deduplicate()` / `detectConflicts()` / `suggest()` 逐 `GOVERNANCE_SOURCES` 取样，而该常量是**字面量空数组**——代码路径永远拿不到输入，去重数恒 0、冲突报告恒空、推荐恒 `[]`。唯一有效的 `sourceHealth()` 计数口径已由 `agent.memory.stats().bySource` 覆盖（`daysSinceLastAccess` / `diagnosedAt` 无替代，宿主从未消费）。**写时治理不受影响**：`supersede` 写时取代 + `supersededBy` 软指针才是真实生效的治理路径。

**公开面通用工具收面（`PUB-API-PRUNE-1`，函数本体保留在内核内部）**

- 删导出：`truncate` / `isPlainObject` / `safeSetTimeout` / `safeSetInterval` / `clearSafeTimeout` / `clearSafeInterval` / `segmentText` / `escapeLike` / `serializeFrontmatter` / `toError`（11 个通用小工具，均与 Agent 领域无关、宿主零 import）+ `createLlmProvider`（与规范入口 `createProviderFromConfig` 重复）。唯一本体同删：`escapeLikeSnippet`（收面后零调用；SQLite 后端自实现仍须转义 `%`/`_` 并 `LIKE ? ESCAPE '\'`，规则在 `IMemoryStorage` 接口注释）。

**内部机制与默认实现收面（`PUB-API-PRUNE-2` / `PUB-API-PRUNE-4`，能力不撤、只收回公开位）**

- 删导出：`safeFetch` / `safeExecuteCode` / `safeSearchProjectFiles` / `safeSearchProjectText`（provider 超时包装，保护仍生效）/ `InMemoryStorage` / `InMemorySessionStore` / `LockManager`（默认实现收回——显式实现接口或用 `createNodeSqliteStorage`）/ `NOOP_TRACER`（不传 `tracer` 即可）/ `RolePackManager.tryBuildMeetingPlan`（队伍数据改经 `getActiveTeam()` / `getTeam()` 取）。
- 删 Agent 转发门面：`appendPlanItem` / `triggerError` / `recover`（经 `agent.sessionManager.*` 可达）；`injectSystemMessage` 无公开替代（需引导模型写在 `chat()` 输入或角色包 rules）。

**Agent / SessionManager 成员删除（`PUB-API-PRUNE-5` · 2026-10-16 两批 · `CHKPT-1/2/3`）**

- Agent：`canContinueWithoutInput()`（软暂停模型下暂停恒安全，可续跑性由 waiting 原因位表达，方法本身是采样时机不可靠的带陷阱死面）/ `getRecentToolExecutions()`（订阅 `tool_start`/`tool_result` 事件自聚合）/ `getBackgroundTaskStats()` / `forceReleaseChatLock()`（承诺的超时兜底从未接线）/ `heartbeat()`（私有 `touchCheckpoint` 的机制外漏）。
- SessionManager：`flushNow()` / `flushOnShutdown()`（检查点不落盘，二者是 no-op 清脏，方法名谎报持久化）/ `loadSessionMessages()`（改锚点不 restore 工作记忆的陷阱出口）/ `restoreSession(date, session)` / `restoreMostRecentSession()`（恢复双入口并入 `switchToSession('YYYY-MM-DD-session')` 复合 ID，最近会话从自己的 store `listSessionMetas()[0]` 取）/ `isPauseLimitReached()` / `getConsecutivePauseCount()` / `resetConsecutivePauseCount()`（连续暂停计数链从未通电，生产恒传 `lowRisk=true`）/ `compensateTool()` / `compensateAllNonIdempotent()`（只生成文案、零状态变更）/ `isPaused()` / `isRunning()`（三态 `'running'|'paused'|'error'` 被两布尔吞掉 error 态——看 `status`）。
- ⚠️ 上述多项随 4.0.0 已发布，直删失去 deprecation 预警期，由本 Breaking 明示；`loadSessionMessages` 原走 `DEPRECATE-1` 周期，用户拍板提前直删。决策依据 = 三面零消费 + 5.0.0 定档时点未发布（npm 最新 4.0.0）零外部破坏窗口。

**选项与常量**

- 删 `AgentOptions.fileConsistencyCheck`（透传链路先删后字段零读取的僵尸）/ `LOOP_CONSTANTS.MAX_WEB_SEARCH_CALLS`（搜索上限改策略键后零读取的幽灵旋钮，缺省 6 真源归 `DEFAULT_BEHAVIOR_STRATEGY.global.webSearchLimit`）。

### Added（内核）

- **SQLite 存储切片**（2026-10-16，服务 `DSH-1` / `MCP-SERVER-1`）：`createNodeSqliteStorage(dbPath[, { readOnly: true }])` 工厂 + `ReadOnlyMemoryStorage` 类型导出。基于 `node:sqlite` 内建模块**延迟加载**，零三方依赖、`engines` 不收紧（不可用抛 `NOT_AVAILABLE`）；**可用性判据唯一来源 = 调用工厂结果**（宿主禁自行解析 `process.versions.node`）。只读形态写方法结构上不存在、连接只读模式打开不建库（库缺失抛 `MemoraError{FILE_NOT_FOUND}`，`HOST-ALIGN-1`）。语义与 InMemoryStorage 逐位对齐（共用契约套件参数化跑两实现）；写模式 `journal_mode = WAL`。
- **归档防重意图解耦 + 跨进程持久化**（`ARCH-GAP-2`，2026-10-19）：`ArchiveTriggerOptions.skipIfUnchanged?: boolean`（显式优先，否则随 `autoTriggered`，既有语义不动）；防重快照落盘副本 `SessionMeta.archivedMessageCount`（内存 Map 优先双源读写）——宿主重启后不再对「内容未变」的会话重复烧 LLM。
- **记忆命中可见**（`MEM-EVENT-1` / `MEM-EVENT-2` / `MEM-EVENT-3`，2026-10-19）：`memoryRecalled` 载荷补可选 `hits`（命中条目）与 `toolCallId`（与工具调用 1:1 配对，缺省不带键）；`Round.evidence` 新增 `memory_hits` 变体——**实时面走事件、回看面走证据轨**，宿主重放历史轮不再丢命中明细。同批载荷扩展（`MEM-UI-1`）：`hits[]` 元素补可选 `contentPreview`、`memoryAdded` 载荷补可选 `content`（实时轨与 evidence 落盘轨同批，支撑宿主记忆显示正文为主位）。
- **web_search 增强**（`GUARD-SEARCH-1` / `SEARCH-QUALITY-1` P1-1）：联网搜索硬上限抬为角色包策略键 `webSearchLimit`（1~20，默认 6，与 `askLimit` 同构——只解决「不能调」，不改护栏）；新增裁决证据 `web_search_result`（query/endpoint/count/titles 随 Round 持久化，`toolCallId` 配对根治证据错配，0 结果同样留痕）。
- **悬空取代单一判据**（2026-10-16）：`hasActiveSuperseder()` 导出——替代物经物理删/软删移除时旧摘要回退为当前版本可正常召回；判据与移除路径解耦（原「移除点 eager 收敛」是半修复），零数据删除、不改写入语义。
- **单段文本 token 估算挂公共面**（2026-10-20）：`estimateTokensText(text)` 导出——宿主注入量归因（`HOST-CTX-6②`）需要单段计量，原「不挂公共面」是当时无消费面的决定；若宿主自写换算即与运行时口径漂移（第二真理源）。单段用本函数；多段一律 `estimateTokensMessages`（逐段调用会放大取整误差）。

### Fixed（内核）

- **上下文占用快照补动态注入段**（`CTX-OCC-1`，2026-10-16）：此前漏计全部动态 system 注入（最近对话块/情报区/任务表/压力提示等）⇒ `usedPct` 偏小、用户误以为剩余很多。`ContextOccupancy` 增**必填** `dynamicSystemTokens`（杜绝漏填静默归零），段值单点 `loop.getDynamicSystemTokens()`；截断超窗加观测守卫 + 复用摘要 20% 封顶；估算/实测比 >1.5 告警。
- **登录墙识别 + Bing 摘要错位**（`SEARCH-QUALITY-1` P2，2026-10-15）：HTTP 200 登录页不再被洗成正文交付（保守判墙宁漏勿误）；Bing 解析改 `<li>` 块内提取，根除「标题 + 干扰摘要」错位；`FetchedPage.fetchFailed?: true` 区分抓取失败与空内容（失败不谎报为需登录）。
- **技能脚本 cwd 逃逸**（`SKILL-CWD-1`，2026-10-15）：`run_skill_script` 子进程 cwd 由宿主进程 cwd 改为项目根（实锤事故：29 个文件落进 VS Code 安装目录）；`run_code` 内联模式同批对称收口，四执行面 cwd 判据对称。
- **归档模式顺延契约**（`ARCH-GAP-1` / ADR-041，2026-10-17）：`setArchiveMode` busy 时暂存 + 抛错，`chat()` / `resumeExecution()` 双挂点轮终补执行——「对话结束后生效」从文案承诺变真实现。
- **会话替换入口状态闸对称**（2026-10-16）：`assertSessionReplaceable` 单一前置闸，5 个替换入口全部受「非 running 态拒绝」保护（原仅 `switchSession` 有，暂停/错误态替换会留脏快照）。
- **提问链路收口**（2026-10-15）：回答缺答案落 `[ASK_ABORTED]` 占位（杜绝回填他题答案）；暂停记账统一收口 `pause()`，超时清理在途提问。
- **文档与守卫修正**（`DOC-CLAIM-1` / `GUARD-METHOD-1` / `DIST-ORPHAN-1`，2026-10-18）：README 中英 6 处退役能力宣称收回（「发版即失信」级）；API 手册补 9 字段 + 删幻觉符号；`prepublishOnly` 改 `prepack`（堵 `npm pack` 打出含已删模块的 tarball）；新增手册 interface 成员双向守卫（面 B）。

### Changed（内核）

- **后台任务槽位按 Agent 实例隔离**（`MULTI-AGENT-1`，2026-10-18）：模块级槽位 → `class BackgroundTaskScheduler` 实例级，同进程多 Agent 不再交叉等待/挤占（形态定案后多实例是必然）。非公开 API 变更。

## [0.6.0] · 2026-11-02 · 宿主

> **随包内核代次 = `5.4.0`**（esbuild 内联 dist，内核自身变更见内核区）。

### Added（宿主）

- **输入框键入 `/` 直接触发技能选择器（第二入口，零新增界面）**（`SKILL-SLASH-1`）：在输入框行首或空白后键入半角 `/`，即在既有技能菜单上方弹出选择器——此前只能点输入框下方的技能触发入口。触发判据是**文本事实**（`input` / `compositionend`），不认 keydown：中文输入法经 `insertCompositionText` 打出的 `/` 同样能触发；`A/B`、`1/2`、`2026/11/01`、URL 里的斜杠一律不触发。弹窗是**非模态被动提示**：焦点留在输入框，继续键入（字母 / 中文 / 标点 / 粘贴）即自动收起且正文原样保留，不会把 token 当搜索词；`Esc` 收起时已打的字与 `/` 都留在正文；选中后仅当光标前一位确为合法起点的 `/` 才撤该字符。菜单开合以 `.is-open` class 为单一真源，无落点状态、无镜像搜索词。**同日四修**：菜单项改 `<button>` 修键盘导航（原 `div` 无 tab 序）；斜杠态退出（遇空白 / 删到 `/` 前）收起弹窗；「继续输入变搜索」改为直接收起；删掉推测性的 `isComposing` 守卫（真机主路径本就是组合态）。**同批**把输入框占位提示精简为功能说明（去掉「在文档上打磨你的想法……」，保留 `@` 引用文件 / `/` 选择技能 / Enter 发送）。**对消费者**：多一个入口、旧入口不变；Enter 仍是发送（不抢作选中）。

### Changed（宿主）

- **技能显示名贯穿三处 UI**（`SKILL-DISPLAYNAME-1`）：技能选择器菜单项 / 输入盒已选技能 chip / 设置页技能卡标题统一显示 `displayName ?? name`；搜索同时匹配显示名与描述，**选中回传与禁用集仍恒用 `name`**（id 与展示分离）。`skills_loaded` 改为整条 `SkillDto` 透传，不再逐字段拷贝（新协议字段在第二个消费面静默丢失的腐化点一并消掉）。**为什么**：中文技能只能以英文 id 命名，界面上满屏英文 id。**对消费者**：中文命名的技能在界面上显示中文标题；内部寻址、禁用、回传载荷不变。

- **内置技能资源对齐显示名契约**：`code-review` / `summarize` / `web-search` 补中文正文 H1（`# 代码审查` / `# 摘要提炼` / `# 联网搜索`）并统一声明 `layer: agent`（此前三者缺 `layer`，内核按缺失回退 `project`，与「内置来源」自相矛盾）；`role-pack-creator` 的模板说明与校验清单补「正文首个 H1 = 纯中文显示名」一条，新造角色包不再漏写。
- **opaque 快照判据单点化**（`DISKWRITE-CUSTOM-1` 收口）：`chatPanel` 的 opaque 工具判断原带静态名集兜底（`SCRIPT_WRITE_TOOLS`），与同文件「写后按写前登记、不重判工具名」的注释自相矛盾。现统一为事件字段 `chunk.diskWrite === 'opaque'` 单点，常量与内核 `OPAQUE_WRITE_TOOL_NAMES` 的 import 一并退役。**为什么**：`tool_start` 由内核唯一产地恒定携带声明，兜底分支不可达（宿主与内核 dist 同代由 `verify:dist-contract` 保证）。**对消费者**：零行为变化。

### Fixed（宿主）

- **MCP 写工具补上改盘声明**（`DISKWRITE-CUSTOM-1`）：`toolRegistry.toToolDefinition` 映射 MCP 工具时此前从不带 `diskWrite` ⇒ MCP 写工具在内核按「未声明 = 不改盘」处理，绕过同路径写串行闸与宿主改盘追踪。现 fail-closed 映射：server 未声明只读（`annotations.readOnlyHint === true` 且 `destructiveHint !== true`）⇒ 一律 `diskWrite:'opaque'`（与一切写互斥的屏障）；声明只读 ⇒ 无字段（读工具维持完全并发）。**为什么**：MCP 是宿主唯一的动态工具源，声明源头空洞会同时绕过串行闸与「执行前后快照 diff」两条安全面。**对消费者**：MCP 写工具与内置写工具同受串行保护、改动可在改动清单中看到；**残余风险**——`readOnlyHint` 是 server 自报（MCP SDK 明言 ToolAnnotations 不可作工具使用决策依据），谎报只读仍可绕过串行闸。

## [0.5.0] · 2026-11-01 · 宿主

> **本区归属**：仅**宿主**（`hosts/memora-vscode`）变更，随 `vsce package` 定版，不进内核 npm 包（ADR-033）。**开区原因**：`vscode@0.4.0` tag 早于宿主面收口（停止/中断收场链、操作菜单单源、Marketplace 中英双语）。**主体条目随 `git log vscode@0.4.0..HEAD -- hosts/` 补齐**；切片叙事不复述，逐笔变更以该 tag 区间为准。**对外文档不引用内部台账坐标**（区名会随台账重组失效，tag 区间不会）。
> **随包内核代次 = `5.3.0`**（esbuild 内联 dist，内核自身变更见内核区）。

### Added（宿主）

- **Marketplace 元数据中英双语**（`HOST-I18N-1`）：新增 `package.nls.json`（英文）+ `package.nls.zh-cn.json`（中文）+ `%key%` 占位，Marketplace 展示与扩展详情页不再全中文硬编码。**为什么**：此前打包面元数据只有中文，非中文 VS Code 环境下显示中文、且不符 Marketplace 惯例。**对消费者**：扩展在 Marketplace / Open VSX 的中英文展示随系统 locale 切换；运行时 UI 本地化不在本版（仅包面最小切片，决策真源 ADR-042）。
- **右键上下文菜单语义级操作**（`COPY-2`）：对话消息条右键新增「重新生成 / 分叉 / 删除 / 复制 / 引用回复」语义级操作。**为什么**：此前这些动作只能从容器底栏触发，消息条缺右键入口。**对消费者**：在消息条上右键即可执行这些操作；与容器底栏动作收敛为同一真源（见 Changed，两边永远同名同序）。

### Changed（宿主）

- **操作菜单收敛为单一真源**（`ACTIONS-SSOT-1`）：右键菜单与容器底栏的操作动作原本各维护一套、易漂移。现收敛为单一派生源，右键五项 = 底栏三键 + 复制，两边永远同名同序。**为什么**：同一组动作两份实现 = 迟早不一致（实测曾出现右键有「重新生成」而底栏无）。**对消费者**：两处菜单行为完全一致；「重新生成」为破坏性动作（重发整轮），操作前有明确提示。
- **停止 / 中断收场链补齐**（`INTERRUPT-SETTLE-1`）：ask 期停止、异常中断不再「悬着」——过程收进折叠块，底栏出现时间与复制 / 分叉 / 删除按钮，终态标签三态判据归一（异常收场不再被「已完成」抹掉）。**为什么**：此前停止后提问卡悬空、无终态标签、无底栏，用户看不到「已中断」。**对消费者**：正常完成 / 用户中断 / 异常中断三种场景，结束后过程都收起、可展开回看，底栏终态标签正确；真机三场景验收通过。

### Fixed（宿主）

- **多问批次部分作答答案错位**（`ASK-PARTIAL-ANSWER-1`）：提交入口过滤未答项后按位配对，答案串到别人头上。`parseAskCalls` 改用身份配对（与内核 `askCallId` 同序同源），同批多问每题答案落在对应题上。**对消费者**：多问批次部分作答不再答错对象。
- **引用回复事务修复**（`COPY-2-QUOTE-TXN-1`）：引用草稿在发送早退路径被提前消费（丢引用 + chip 与状态分叉），已修。
- **消息条锚点修复**（`COPY-2-ANCHOR-1`）：用户消息条缺 `dataset` 锚导致删除 / 分叉在用户条缺位，已修。
- **截断契约修复**（`COPY-2-OK-CONTRACT-1`）：`truncateTurnCore` 恒返回 `ok: true` 与自身注释契约相反，已修。
- **底栏「重新生成」图标尺寸归位**（`ICON-REFRESH-SCALE-1`）：刷新图标的弧线撑满画布（含描边占 96%，同排图标 72%~78%），视觉上比复制 / 分叉 / 删除大一圈、两个箭头间距过宽。改为圆心居中的真圆弧并内收折角，占位与同排图标一致。**为什么**：同画布同描边下唯一的变量是路径几何，撑满即失真。**对消费者**：底栏动作行四个图标视觉重量统一。
- **多中断轮重放记录消失**（`INTERRUPT-MULTI-1`）：一个会话里停过多次时，重载后除最后一个中断轮外，其余轮的过程记录、问答行、底部操作条全部不见（屏上只剩用户气泡，且该轮无法删除）。根因 = 重放渲染「本轮」时仍在清理「上一轮」的容器，而容器正包着过程块 / 问答行 / 底栏。**为什么**：旧的逐条事件流模型下需要一个跨轮清理，切到「整批重放 + 先整体重置」后这个前提已不存在，清理只剩破坏。**对消费者**：多次中断的会话重开后每一轮记录都在，每轮底栏都能单独删除。
- **删除 / 重新生成删错轮**（`DELETE-ANCHOR-1`）：这两个动作的截断锚原本是时间戳——先找「首条 assistant ts ≥ 锚」的轮，再对无 assistant 的中断轮做**单层**折回。会话里出现相邻两个中断轮时折回退不到目标：点第一轮的删除，被删掉的是它后面那轮（后面是完成轮时 = 静默销毁别的内容、目标轮还在）；后面全是中断轮时则提示「删除失败」、什么都不删。「重新生成」同锚，且会把**别人的原文**重发出去。现锚改为轮身份 `roundId`（`roundIds` 有序真源 `indexOf` 精确定位），三支时间窗启发式（assistant 下界 / 末尾锚定 / 上折回）整体删除；`ts` 降级为底栏时间显示，不再参与任何动作判据。**为什么**：ts 是 Round 的落盘投影（一次落盘时刻），中断轮没有 assistant ts 可锚，用投影反推身份只能靠猜。**对消费者**：任意轮次组合下「删除 / 重新生成」只作用于你点的那一轮；锚失效（该轮已在别处删除）时如实报失败而不是误删；用户提问条右键的「删除」仍在（两半同锚 roundId），分叉仍只在 AI 段出现。
- **「发完就停」的轮在重载后整轮消失**（`REPLAY-EMPTY-INTERRUPT-1`）：消息发出后立刻停止、或崩溃后被打捞的中断轮，这一轮没有任何过程事件；重载会话后它既没有过程折叠块，也没有底部操作条——屏上只剩用户气泡，那行「未回答」还落在下一轮的位置上，整轮不可删除 / 复制 / 分叉。根因 = 重放拿「有没有过程事件」当「是不是中断收场」的判据，空事件轮被挡在渲染分支之外。**为什么**：停止时内核的收场信号不携带轮身份，宿主一条过程事件都收不到（崩溃打捞轮数据同形），空事件是正常形态而非缺数据。**对消费者**：发完即停的轮重开后仍有底部操作条，时间是发送时刻（不是重载时刻），可正常删除。
- **重启后打开的是「最近写过消息的会话」而不是「你关闭时正在看的会话」**（`SESSION-RESUME-1`）：切到旧会话翻历史（没发消息）后重载窗口，回来的是另一个会话。根因 = 初始会话取 `listSessionMetas()[0]`，而该排序的时间只在「有一轮落盘」时刷新 ⇒「只看不发」的停留态在磁盘上零痕迹。现新增会话导航指针（与留存分组标签同文件、同一份 `sessions.json`，不新增存储位置）：切会话 / 新建 / 分叉三条路径同步记录，启动优先回到它；指针不可解析（会话已删 / 旧档无字段）时退回最近写入的会话，绝不返回悬空 id。同批修一处陪跑缺陷——缺元数据的会话（新建首轮刚落盘、自动命名未回写时）占位时间原取「当前时刻」，每次查询都被标成「刚刚」而恒排第一，现改取会话 id 自带日期的零点。**对消费者**：关闭时停在哪个会话，重启就回到哪个；新建后未发消息的空会话不被记住（退回上一个有内容的会话），删除会话不会在重启后复活。

## [0.4.0] · 2026-10-29 · 宿主

> **本区归属**：仅**宿主**（`hosts/memora-vscode`）变更，随 `vsce package` 定版，不进内核 npm 包（ADR-033）。**开区原因**：`vscode@0.3.0` tag 早于图片输入全链（`IMG-1`~`IMG-13` 宿主面 + `IMG-3` 视觉能力位宿主面），已发布版无图片输入能力。**主体条目随 `git log vscode@0.3.0..HEAD -- hosts/` 补齐**；切片叙事不复述，逐笔变更以该 tag 区间为准。**对外文档不引用内部台账坐标**（区名会随台账重组失效，tag 区间不会）。
> **随包内核代次 = `5.2.0`**（esbuild 内联 dist，内核自身变更见内核区）。

### Added（宿主）

- **图片输入全链（多模态用户输入）**：对话里现在能直接发图片——四种入口汇流到**同一执行面**（落盘 / 校验 / 真 chip 建连），无第二份循环 / 第二份扩展名表 / 第二份能力判据：**① 粘贴**图片到输入框；**② 上传按钮**选本地图片（模型未声明支持视觉时按钮置灰并跳设置——这是可发现性，不是裁决）；**③ 资源管理器 / 编辑器右键「Memora: 添加到对话」**命中真图时直入摄取面（不再是「拒挂 + 指路」）；**④ 从文件系统拖入**（外部 OS 文件须按住 `Shift`，VS Code 1.140+ 资源管理器内拖入受上游回归阻塞、等 1.142）。**为什么**：此前模型看不到图，图文混聊要绕文件引用。**对消费者**：发图即建可发送的图片 chip；模型未声明 `supportsVision` 时一级门禁 fail-closed 明确拒绝并给理由（不静默丢）；字节只走 base64（不过 `postMessage` 传 `File`/`Blob`），host→webview 单向高效传输；未命中推可见占位而非静默丢。回执复用既有 `image_picked` 消息（协议零新 op）；历史图片随对话轮次恢复（窗口衰减）。视觉能力位在设置面板 Provider 配置新增「支持图片输入（多模态视觉理解）」复选框（五跳透传，内核面见 `IMG-3`），由 `IMG-2` / `IMG-5` 承载宿主侧落地与热刷新。

### Fixed（宿主）

- **对话记录选区复制兜底（修复 WebviewView 原生复制失效）**（`COPY-1`）：选中消息正文后 Ctrl+C / 右键「复制」都不落盘。根因：VS Code WebviewView 里非输入区原生剪贴板不可靠，且原 `copyText` 只服务 hover 动作按钮（整条 / 原始文本 / 代码块），**自由选区（选一句 / 一段）无入口**——「选中对话记录复制不出」与「右键菜单能弹但复制无效」是同一根因（都走原生复制）。现 webview 侧复制逻辑抽单点 `webview/helpers/selectionClipboard.ts`——`installSelectionCopyGuard` 在 document `copy` 事件**同步**写 `clipboardData`（`if (!sel) return` 仅接管文档选区、放行输入框原生复制，不与图片粘贴 / 原生剪贴板打架）；`copyText` 从 `chatView` 外置到此（4 处调用方不变）。**为什么**：13 处 `user-select:none` 全挂标签 / 日期分隔、document 唯一 keydown 只处理 Esc、全仓无清选择逻辑、CSP 无 `clipboard` 限制——均逐符号排除假凶手。行数闸：`chatView.ts` 5097→5091（抽 `copyText` 定义 −11 + 导入 / 调用 +2，守 5098 闸门）；新文件 `selectionClipboard.ts` 58 行不计入四闸门文件。**对消费者**：选中消息正文 Ctrl+C / 右键复制 → 字节落盘；输入框内选中仍走原生（不被吞）；无选区时平台菜单复制行为不变。测试 `selectionClipboard.test.ts` 5 条（有选区写盘 + preventDefault / 无选区放行 / textarea 选区放行 / 幂等 / copyText 优先 `navigator.clipboard`）。

- **占用圆环「空态」滞留修复**（`OCC-STALE-1`）：配置热刷新（改窗口 / 切 Provider）重推 `chat_providers` 触发空态渲染后，圆环显示「0 条对话 · 100% 可用」且与真实占用矛盾，切会话才恢复。根因（两缺口叠加，均既有代码）：① `renderOccupancyLimit` 空态语义假设「首轮对话前」、配置变更也走同一分支 = 假事实（`contextLimitShown` 防误清零只比对数值，「变过去再变回来」即放行空态）；② 真实快照到达时机族漏了「配置热刷新」面，拦截类不发消息则空态无限滞留（非 IMG-8 引入，occupancy 链路零触碰）。现 `chatPanel.applyActiveProviderRefresh`（IMG-5 热刷新唯一入口，覆盖配置监听 / 切 Provider / 发送前 stale 补做 3 调用方）在 `refreshActiveProvider` 返回后补推 `postHistoryOccupancy()`；`handleSetProvider` 回滚分支 `pushProviders` 后同样补推。**对消费者**：改窗口配置保存后、无需发生 round，圆环即恢复真实占用；切 Provider 失败回滚后回到 prev 口径真实占用；切会话 / 流尾既有路径不回归（守内核 / 宿主边界，webview 侧零改动）。协议零新增（复用 `context_occupancy`，计数不变）。守卫 `chatPanelHistory.test.ts` 新增「配置热刷新（retryAgentAssembly）→ 补推 context_occupancy 纠正空态」——修复前红（`expected 0 ≥ 1`，红在判据上）、修复后绿。

- **中断兜底行直出裸英文 `interrupted`**（`TERM-REASON-1`）：`decideTerminus` 兜底分支构造对象写 `reason: 'interrupted'`（语义键）却当展示文案用，`stopReasonLabel` 无 `stopReason` 时回落原文 ⇒ 中断行出现裸英文。`decideTerminus` 兜底改传 `stopReason: 'interrupted'`（`reason` 仍填同键保可追溯），下游 `appendInterruptedRow` 对 `verdict.reason` 仅 `textContent` 纯展示、无字符串匹配（grep 实证零破坏面）。**为什么**：文案回落判据与调用点意图不同源（语义键 ≠ 展示文案）；取「构造点改字段」单点修正，不破坏 `stopReasonLabel` 的自由文本原文回落契约（调试可追溯）。**对消费者**：中断行显示「对话已中断」（中文），不再出裸英文。测试判据随事实更新（`'interrupted'` → `'对话已中断'`），prettier / tsc / eslint / processFlowModel 23 例 / 宿主全量 vitest 绿。

- **能力徽章链路补断言覆盖**（`CAPB-1`）：`#currentCapabilityBadge` 在生产骨架与测试夹具都存在、骨架 id 三方一致性守卫也覆盖其存在性，但全仓**无任何用例** dispatch `capability_badge`、也没断言过 `textContent` / `title` / `hidden` ⇒ 三分支（block 纯 LLM / allow + 无能力「全部工具」/ allow + 能力列表）全无守护。属静默失测形态（节点在、链路可跑、断言缺失），非代码缺陷。现补 4 例（block / allow + 空 / allow + 能力列表含重复 label 验去重 / 骨架初始 hidden）断言文案与 title；顺带修正 `roleBadgeView` 注释撒谎（实为骨架初始 hidden、无隐藏分支）。**为什么**：CHATVIEW-SLIM-3 第三刀搬迁前扫覆盖发现，行为等价不受影响，但缺口不补下次改动该链路无网可守。**对消费者**：无行为变化；能力徽章（模型支持的工具 / 视觉等能力）的展示逻辑此后有测试钉住。

## [0.3.0] · 2026-10-26 · 宿主

> **本区归属**：仅**宿主**（`hosts/memora-vscode`）变更，随 `vsce package` 定版，不进内核 npm 包（ADR-033）。**开区原因**：`vscode@0.2.0` tag 早于宿主 MCP 接入 ⇒ 已发布版没有任何 MCP 能力。**主体条目（MCP 接入）已于 2026-10-26 按 `git log vscode@0.2.0..vscode@0.3.0 -- hosts/` 补齐**（该区间实测 63 笔宿主提交，其中 33 笔属 MCP 接入）；切片叙事不复述，逐笔变更以该 tag 区间为准。**对外文档不引用内部台账坐标**（区名会随台账重组失效，tag 区间不会）。
> **随包内核代次 = `5.1.0`**（esbuild 内联 dist，内核自身变更见内核区）。

### Added（宿主）

- **MCP 工具接入（本地 stdio）：对话里可以直接调用外部工具服务器**（2026-10-23 ~ 10-25 落地，2026-10-26 补记）：Memora 现在是一个 **MCP 客户端**——你告诉它有哪些工具服务器，它把这些服务器暴露的工具注册进 Agent，模型在对话里能像调内置工具一样调用，工具名形如 `mcp__<服务器名>__<工具名>`。配置在**设置面板 → MCP** 页（每台服务器一张卡片 + 表单增删改），写用户级 `memora.mcpServers`；工作区级配置**不读**（可被他人提交进仓库 = 让任意仓库拉起任意命令，2026-10-25 定案不开放）。启动前做一次**静态预检**（命令是否存在 / 是否把脚本当命令 / 工作目录是否存在），不通过就不拉起并把原因写在卡片上。卡片给的是**真实状态**而非「我以为连上了」：已连接 / 启动失败（附原因）/ **待接入**（配置在、运行态还没追平——不是故障）/ 已停用 / 配置不完整。配置**改完即时生效**：新增立即拉起、改参数先停后起、停用与删除立即注销工具、改白名单只重算档位不重连；配置没变但连接已坏（子进程被外部杀掉）时热更不触发，用卡片「重启」按名字重建。也支持**粘贴 JSON 片段批量导入**（Claude Desktop / Cursor / VS Code `mcp.json` 均可），同名与字段不合法的条目逐条跳过、不覆盖已有配置。**为什么**：`vscode@0.2.0` tag 早于本接入，已发布版**没有任何 MCP 能力**，这 33 笔提交（占 0.2.0 之后宿主提交的六成）此前在本区一条未记。**对消费者**：这是 0.3.0 唯一的功能级新增；调用面如实登记四条边界——单次转发 60s 超时（超时不断连接，其余工具照常可调）、单条结果超 20,000 字符截断、图片/音频等非文本内容丢弃并注明类型、合计工具数 > 64 时在输出面板告警（工具过多会降低模型选对工具的概率，可停用部分服务器收敛）。**排障入口**：输出面板 → Memora（server 的 stderr 与宿主接入告警都在此处）；完整用法见 `hosts/memora-vscode/docs/mcp-setup.md`。

- **MCP 免确认白名单（工具级 / 整台级）**（2026-10-23 ~ 10-25 落地，2026-10-26 补记）：默认**每次调用都弹确认**（MCP 工具来源不可信，宁多弹窗不静默放行）；写进 `memora.mcpToolAllowlist` 后免弹窗但**仍写审计**（`write-auto`，可在审计记录里回查）。两种键都按**原始名**寻址：`mcp__<服务器名>__<工具名>` 只放行一个工具，`mcp__<服务器名>__*` 放行整台。最省事的做法是在 MCP 页的工具行勾「免确认」，写的就是这个键。**为什么**：只给「全问」或「全不问」两端，用户会在第三次弹窗时去关掉整个功能；放行必须逐台/逐工具显式表达才既能用又不失控。**对消费者**：① 没有「一次放行所有服务器」的写法（`mcp__*` 不是合法键，防「自动化默认」）；② 键若写成**显示名**（如 `my-tool` 被清洗成 `mcp__fs__my_tool`）**不命中**、回落为每次确认——写错的表现是「还在问」，不是「悄悄放行」（fail-closed）；③ 删除服务器**不联动**清白名单（那是逐条授予的信任记录），重新添加同名服务器时档位自动恢复；④ **整台级键是服务器级授权，不是工具名快照**——该台之后新增的工具（server 升级后多出工具、或同名换了另一台）**自动**落进免确认范围，不会重新问你，批准时也不存在「我当初批了哪几个工具」的记录可回查；工具名无法预知 ⇒ 想让新工具仍需确认的只能用工具级键逐个放行。

- **MCP 远程服务器接入（Streamable HTTP，无 OAuth）**（2026-10-25 落地，2026-10-26 补记）：配置项新增 `transport: 'http'` + `url`；**stdio 仍是缺省**，既有配置零迁移（写盘只在 http 时落 `transport`）。从外部格式导入时 `type: "http"` 映射到本仓 `transport`（别名只在写入点映射一次，读面零第二字段名）。**为什么**：远程 MCP 是社区主流形态，只支持本地子进程等于把一半生态排除在外。**对消费者**：① 远程服务器**没有表单编辑**（本期未做）——用页脚「粘贴 JSON」导入或手写 settings.json，面板只读标注 `http · <url>`，卡片上的「编辑」按钮对远程**置灰**（表单里没有 `url` / `headers` 字段，打开也只能填 command，而 command 与 http 互斥 ⇒ 那会是个点了必然失败的假动作）；② **SSE 已定案不支持**（只接 Streamable HTTP）；③ 本期**不含 OAuth**，需要鉴权的远程服务器会在 401 时落到「启动失败」（归因见下方 Fixed 条）；④ **`headers` 一律明文落盘**——作用域 `machine` 只表示不随 Settings Sync 同步到别的设备，**不是**加密存储，本机任何能读 `settings.json` 的程序都能看到里面的令牌；当前版本**没有** SecretStorage 托管入口，别把长期有效的高权限令牌放进去。

- **设置面板入口：侧栏「对话」视图标题栏齿轮**（2026-10-26）：`menus.view/title` 挂 `memora.openSettings`（`when: view == memora.chat`，icon `$(settings-gear)`），点开即 editor tab 形态的设置面板（默认落「记忆」页，单例复用已开面板）。**为什么**：设置整体迁 editor tab 后侧栏不再有设置入口，只剩命令面板——真机反馈「输入框没有直接打开设置页的按钮」，可发现性不足。**取舍**：走 VS Code 原生 view 标题栏而非 webview 内自建按钮 ⇒ **零协议改动、零 webview 改动**；刻意不给「当前角色徽章」挂齿轮（图标承诺全局设置、行为却落角色页 = 视觉谎报），也未给徽章加常驻描边（齿轮方案落地后即取代该思路，两处都做 = 同一问题双补丁）。角色徽章维持原职（点开落角色页），与齿轮职责不同、不构成双入口。

### Changed（宿主）

- **设置六页从侧栏 view 迁到 editor tab（L3 设置分家）**（2026-10-26）：`MemoraSettingsViewProvider`（`registerWebviewViewProvider`）→ `MemoraSettingsPanel`（`createWebviewPanel`）；package.json 侧栏 `memora.settings` 视图贡献项删除，对话 view 独占侧栏。导航仍走既有 `switchTab` + `_pendingTab` + ready 握手单点（`memora.configureModel` / `memora.openRoles` 落点不变）；panel 单例 reveal-or-create，**设 `retainContextWhenHidden: true` 保上下文**（切走 tab 是 editor tab 的常态用法，不设则每次失焦销毁上下文 ⇒ 六页表单草稿全丢；隐藏态投递语义官方注释两说，故导航在隐藏期只记 pending、转可见时补发，数据面同一时机补刷兜底，见下方条目），关 tab 仍走 dispose 后重开 + ready 握手重建；协议**零新增消息**、内核 `src/` 零改动、设置样式 / HTML 零逻辑改动（九条判据全过，收据见台账「L3 设置分家方案」条）。**为什么**：真机 UI 评审实测设置六页挤占对话空间、对话→设置→返回三层级导航、危险按钮贴脸、回执离视线远。**对消费者**：活动栏不再有设置入口，改用 `memora.openSettings` 命令或侧栏标题栏齿轮（见 Added）。

- **设置面板：上下文保留 + 打开入口收 tab 参数 + 挂载链数据驱动**（2026-10-26，L3 落地后审查修复）：
  **① 假前提订正（先认错再改）**：L3 落地时记「panel 无 `retainContextWhenHidden` 选项（API 本就不存在）」，据此判定「与侧栏隐藏销毁语义等价」——**该前提是假的**。`createWebviewPanel` 的 options 类型是 `WebviewPanelOptions & WebviewOptions`，后者明载 `retainContextWhenHidden?: boolean`，且默认行为是「面板不可见即销毁 html context」。后果真实存在：editor tab 切走是常态用法（改一半配置去看代码），而 webview 侧零 `setState` 兜底 ⇒ 六页表单草稿每次切换全丢。现设 `retainContextWhenHidden: true`。**代价不是「消息全丢」，而是官方文档在此自相矛盾**：`retainContextWhenHidden` 的注释写「You cannot send messages to a hidden webview, even with retainContextWhenHidden enabled」，同一份 `index.d.ts` 里 `Webview.postMessage` 的注释却把「hidden webviews that set retainContextWhenHidden」算作 live（可投递）——两句不可能同时为真。处理方式是不赌任何一侧：隐藏期导航只记 pending、转可见时补发（见下方条目），重新可见时另全量补刷一次作为**收敛网**（覆盖那些没有推送路径的宿主侧变更）。**对消费者**：切走再切回的设置页保状态，回来看到的是当前态。
  **② 打开入口收 `tab` 参数**：`memora.openSettings` 接受可选 `SettingsTab`，`memora.configureModel` / `memora.openRoles` 变为它的薄包装（命令名保留，既有 keybinding 不断）。`chatPanel` 的「tab → 命令名」映射表删除，`open_settings_tab` 的 tab 由 `Extract<…,'config'|'roles'>` 放宽回全集——收窄的前提（其余页无导航入口）已不成立。**对消费者**：无行为变化；**对后续加页**：不必新增命令或映射表，`executeCommand('memora.openSettings', '<tab>')` 直达。
  **③ 挂载链数据驱动**：`settingsView.ts` 六段手抄 try/catch → 一张 `mounts` 表，异常隔离语义不变（每项独立 try/catch，不截断末尾 ready 握手）。**为什么**：手抄版漏一段不会让任何测试红（该页有按钮无内容，只有真机能发现）；`settingsTabs.ts` 旧注释承诺「加 tab = 一行数组 + 两张 Record」与实际改动面差 5 处，已按实测订正为完整清单。
  **守卫**：`settingsPanelRoles.test.ts` 新增两例（创建参数含 `retainContextWhenHidden` / 仅由隐藏转可见才补刷），`settingsTabs.test.ts` 新增一例类型级（tab 收窄即 TS2322）。变异实测三条全红：`expected false to be true` / `expected "refreshAll" to not be called at all` / `TS2322: Type '"skills"' is not assignable to type '"config" | "roles"'`。

- **设置面板：导航落点可靠性 + 遗留四项收口**（2026-10-26，`L3-AUDIT-FIX-2`）：
  **① 导航判据从「panel 存在」改为「可投递」**：`_panel` 有值只说明 tab 存在，不说明脚本已注册监听器——`postMessage` 契约原文「A response of `true` does not mean that the message was actually received … no message listeners may have been hooked up」，而隐藏态又两说（见上条）。旧实现「投出即清 `_pendingTab`」在这两类时机（open→ready 之间 / 面板在后台）会把导航指令丢掉且宿主侧无痕，用户落在默认「记忆」页。现单点：`isDeliverable()`（`_panel` ∧ `_webviewReady` ∧ `visible`）+ `flushPendingTab()`（唯一投递点与唯一清空点，`switchTab` / `ready` / 由隐藏转可见三个时机共用）；不可投递时只记 pending。**对消费者**：设置已开但还在加载、或设置 tab 在后台时点角色徽章，仍会落在「角色」页。
  **② `settingsPanelHostDiag` 补接线自证**：`expect(posted).toHaveLength(0)` 是负向断言，`post → postMessage` 通道断线时照样绿（只证明「没发」，证明不了「发得出」）。现每例先投一条已知消息断言被捕获，再清空验零下行。
  **③ `memora.settings.focus` 消失记入 Removed**（见下）。
  **④ 闸门数字与注释对齐**：eslint 的 `settingsPanel.ts` 注「一 class 扛 5 个 tab」改为六页；三条 `max-lines` 按「闸门自报」口径下调（chatView 6716→6715 / chatPanel 4516→4515 / settingsPanel 2041→2037，只降不升）。
  **守卫**：`settingsPanelRoles.test.ts` 新增两例（未 ready 不投递且 pending 保留 / 已 ready 但后台不投递、转可见补发），`settingsPanelHostDiag.test.ts` 加接线自证。变异实测三条全红：判据退回 `_panel !== undefined` ⇒ 两例 `expected [ { …(2) } ] to deeply equal []`；去掉 `visible` ⇒ 后台例同上；`post()` 断线 ⇒ `接线自证失败：post → webview.postMessage 捕获链断了: expected [] to have a length of 1 but got +0`。

- **设置面板：切走再切回不再丢列表态（重推非破坏化）**（2026-10-26，`L3-CTX-KEEP-1` + `L3-CTX-KEEP-2`）：
  **现象**：`retainContextWhenHidden` 只保住了「输入框里还没提交的草稿」，保不住「列表正在看哪一页」——面板由隐藏转可见时宿主会重推一次数据（`refreshAll` 收敛网，覆盖那些没有推送路径的宿主侧变更），而 webview 侧把每次重推都当「新数据」处理：技能页 `pager.show(1, …)` + `contentMap.clear()` ⇒ 翻到第 N 页被打回第 1 页、已展开的技能正文收起并需要重新向宿主取；记忆页回第 1 页，且**搜索框里的词没清、列表却回全量**（界面自相矛盾）。**即：草稿保住了，列表态被反向洗掉 = 只保一半。**
  **修法（留触发、消代价）**：不删重推触发——「隐藏期消息是否可达」VS Code 自己的两份注释互相矛盾（`retainContextWhenHidden` 注说不可投递，`Webview.postMessage` 注把设了该选项的隐藏 webview 算作 live），两边各赌一半是最坏组合。改为让重推**非破坏**：① 技能页把展开态收进 `expanded` 集合（唯一真源，DOM 只做投影），`skills_loaded` 改为「留在原页（页数变少时向前夹取）+ 按名字逐出已消失技能」，不再整体清缓存；「整体清空」只保留给用户显式点刷新（显式意图与被动重推判据不同源，刻意不合并）。② 记忆页三条分支：搜索框有词 ⇒ 按原词重放 `memory_search`（检索只走一条路，不在 webview 本地过滤数组）；当前页 > 1 ⇒ 走既有 `memory_page` 增量通道取该页（首屏载荷只含第 1 页，直接铺会把第 1 页数据贴上第 N 页页码）；其余直接填充。③ 角色页同样漏扫（`roles_loaded` 无条件回第 1 页），本批一并收口，并把「保持当前页 + 越界夹取」的判据下沉到 `PagerController.showKeepingPage` 单点——调用方不得再各写一份 `Math.min(getPage(), pageCount)`。
  **对消费者**：切去别的 tab 再切回设置页，页面停在你离开时的那一页，展开的技能正文仍展开，搜索词与结果仍在同一上下文。**代价**：重推数据变了（例如角色包被删除）时按新页数向前夹取，落到最后一个有内容的页而不是空页。
  **守卫**：`settingsView.test.ts` 3 例（留在当前页 / 已展开正文保持展开 / 页数变少向前夹取）、`memoryView.test.ts` 2 例（第 2 页不被第 1 页数据顶替 / 搜索词重放且输入框与列表同上下文）、`pager.test.ts` 3 例（保持当前页 / 变少夹取 / 空数据集收敛）、`rolesView.test.ts` 2 例（重推保页 / 重推变少夹取），全部变异验证。

- **设置面板：子视图挂载表可被测试钉住**（2026-10-26，`L3-CTX-KEEP-2`）：`settingsView.ts` 的六页挂载表原在 `createSettingsView` 函数作用域内 ⇒ `settingsTabs.ts` 承诺的「加一页 = 挂载表一行」**没有任何测试能守住**，而漏一行的表现是「该页有按钮、无内容」：tsc 不报错、其余测试全绿，只有真机能发现。现提到模块级导出 `SETTINGS_VIEW_MOUNTS`，由 `settingsView.test.ts` 断言「表内 name 集合 == `SETTINGS_TABS`」+ 无重复 + 每项工厂为函数（断言集合相等而非顺序相等：UI 顺序与初始化时序刻意不同源）。**对消费者**：无行为变化；**对后续加页**：漏挂载从「真机才发现」变成「测试红」。

- **MCP 两键作用域 `application` → `machine`**（`H0-2`，2026-10-25）：`memora.mcpServers` / `memora.mcpToolAllowlist` 不再随 VS Code Settings Sync 同步。**为什么**：`application` 会把 `headers` 里的明文令牌与免确认批准带到同账号的其他设备——批准的语义是「本机用户同意本机进程」，跨机继承等于替另一台机器点同意。**对消费者**：① 只写用户设置、工作区 / 文件夹写入仍被忽略（`.mcp.json` 不读的红线不变）；② **升级后每台机器需各配一次**，原先靠设置同步带过来的 MCP 配置不会再自动出现；③ 本机已有配置不受影响。断言钉在 `mcpConfig.test.ts`（结构机制不在代码里，改 scope 只有这条测试能拦住）。

### Removed（宿主）

- **`memora.settings.focus` 命令**（2026-10-26，L3 设置分家的连带影响）：该命令**不是本扩展显式贡献的**——VS Code 为每个 `contributes.views` 视图自动提供 `<viewId>.focus`（本仓全历史 grep 无一处置，键位设置里却能搜到），`memora.settings` 视图贡献项删除后它随之消失。**对消费者**：若曾绑过该命令的快捷键，绑定会**静默失效**（按 id 调用不抛错，只是不再发生）；聚焦设置请改用 `memora.openSettings`。

### Fixed（宿主）

- **安装包夹带本地文件（出包前复核发现，2026-10-26）**：0.3.0 首版 `memora-vscode.vsix`（183 条目）里实际混进了 `mcp-acceptance-server.mjs`（手工验收脚本）、`.workbuddy/*.log` ×3（本地调试日志）、`.tmp-vsce.log`（vsce 自身临时日志）、`dist/.bundle-smoke/vscode-stub.mjs`（打包前门禁探针）。**成因**：`.gitignore` 与 `.vscodeignore` 是**两套判据**——前三个前缀都已在 `.gitignore` 里，`git status` 干净，但 `vsce` **不读 `.gitignore`** ⇒ 「仓库干净」被当成了「包内干净」。**修法**：`.vscodeignore` 补 `.workbuddy/**` / `*.log` / `.tmp-vsce.log` / `mcp-acceptance-server.mjs` / `dist/.bundle-smoke/**`，本地日志与临时产物同批删除。**对消费者**：安装包不再包含验收脚本与本地日志（183 → 177 条目，1,852,326 → 1,809,088 字节），运行时行为零变化。**守卫缺口如实登记**：无自动闸门——`vsce ls` 断言只查「该有的在」（`dist/extension/host/mcp/*.js`），不查「不该有的不在」，本次靠人工按条目清单逐条核对，登记于台账 F 段。

- **MCP 连接失败归因订正**（`H0-1`，2026-10-25）：没有 `tools` 能力的 server 此前被判成「server 未声明 tools 能力」并置 `failed`——但纯 `resources` / `prompts` 的 server 是**合法形态**，这是本宿主只接 tools 的**覆盖面边界**，不是对方故障。现文案改为「本宿主当前只接 tools 能力；该 server 只提供 X / Y，暂不支持（不是 server 故障）」，并对连上后被忽略的非 tools 能力打一次 info 日志（不静默）。**为什么**：谎报成因与谎报能力同族——原文案会让用户去查一台没坏的 server。**对消费者**：仅失败原因文案变化；无 tools 的 server 仍不注册空工具清单（不静默成功）。**登记**：方案-MCP工具接入 §10 新增「`resources` / `prompts` 零接入（能力边界 · 非功能缺口）」行。

- **角色页：角色包被清空后不再留着幽灵分页条**（2026-10-26，`L3-ROLES-SLIM-1`）：`roles_loaded` 收到空列表时，列表正确地换成了「暂无角色包」空态，但**分页条没被收掉**——它保留着上一轮的页码与条数（实测：17 个角色翻到第 2 页后角色包被清空 ⇒ 条上仍写「第 2 / 2 页（共 16 条）」且上下页都能点）。于是页面上同时存在「一个声称有 16 条内容、可双向翻页的条」和「一个永远空着的列表」，点翻页也翻不出任何东西。**成因**：空态分支渲染完空态引导就 `return`，跳过了分页态的收敛（`othersAll` 因早退没被清、`pager` 也没被重置 ⇒ 翻页切的是上一轮的旧数组）。现空态分支同批收敛两件事：`othersAll` 随 `lastData` 一并清空（派生数据必须随源更新），`pager.showKeepingPage([])` 让分页条隐藏、页码回到 1/1、上下页均禁用。**对消费者**：角色包全删光 / 切到没有角色包的工作区时，看到的是干净的空态，不会再有翻不出内容的条。**守卫**：`rolesView.test.ts` 新增一例（先翻到第 2 页，再投空载荷，断言分页条 `hidden`、双向 `disabled`、卡片数 0），变异实测：删掉收敛 ⇒ `expected false to be true`。

## [0.2.0] · 2026-10-23 · 宿主

> 仅**宿主**（`hosts/memora-vscode`）变更，随 `vsce package` 定版。**随包内核代次 = `5.0.0`**（esbuild 内联 dist，内核自身变更见内核区）。逐条拍板与变异验证收据见台账对应 ID。

### Added（宿主）

- **`@problems`：把工作区错误 / 警告挂进对话（有界注入第一笔）**（`HOST-CTX-4`，2026-10-21）：对话框原本只能挂「文件 / 目录 / 当前文件」——它们都只给**指针**，内容由模型自己读。但 VS Code 的诊断是**瞬态派生数据**，内核工具箱里没有 diagnostics（也没有 git / 终端读取），「提示模型去看」这条路根本不通 ⇒ 定案（`HOST-CTX-0`）为这类数据开了**唯一一处例外**：允许有界注入。本笔只落 `@problems` 一源（同版另有 `@git-changes` 有界注入二笔，见下条；terminal 源 spike 结论 = 不做、维持触发登记）。用法：输入框打 `@` → 列表置顶多一项「诊断（问题面板）」→ 选中挂一枚**与引用 chip 明显不同长相**的 chip（圆角矩形 + warn 色 + ⚠，形状/颜色/图标三通道可辨；**无锁**）→ 发送。**体验要点**：① 选中那一刻**不取数**，按下发送那刻才去问题面板拉最新（按严重度取前 20 条，每条带 `文件:行:列` + 错误文案 + 该行源码，超限明说「已截断」）；② chip **发完即消**——注入的是那一刻的快照，钉住就是下轮拿过期数据糊弄模型，要新鲜的下轮重点；③ 圆环 hover 卡片底部出「本轮注入 N」回执（分项明细同屏：当前文件正文 / 工作区诊断），下一轮发送覆盖；④ 历史里你的消息仍只显示你打的字（注入块回放时剥掉），但模型确实收到了。**同一笔的类型级重构**：`ActiveFileProjection.injectedTokens` 迁出为 `injection_summary.segments` 的 `active-file` 分项（三个源各挂一个字段 = 并列腐化 + 违反「与 CTX-6 同一处呈现」），本轮注入量自此**按源分项**回推、「渲染两处、数据一次」。协议 +2 条（消息计数 126 → **128**，治理阈值 130，**余 2**）。逐条拍板过程与 14 次变异验证签名见台账 `HOST-CTX-4`。**真机验收第一项通过**（2026-10-21 用户实测功能通过；反馈「徽记突然出现在状态行有点奇怪」⇒ 已按 `.injection-badge` 样式注释里预登记的回退方向，把回执从状态行徽记整模迁入圆环 hover 卡片底部、分项明细同屏可见，新形态与浅色主题 chip 对比度均于 2026-10-23 真机复验通过，`HOST-CTX-4` 关账）。
- **`@git-changes`：把 git 未提交改动挂进对话（有界注入二笔）**（`HOST-CTX-4`，2026-10-21 落地 · 10-22 三轮硬化）：@ 提及置顶项「未提交改动（git）」→ **发送时刻**宿主只读采集（`git status --porcelain -z` + `git diff` + `git diff --cached`；固定开关防中文路径八进制转义、防 ANSI 污染、防仓库配置借 diff 执行外部程序；子目录工作区按工作区根换算坐标），有界三道闸（≤20 文件 / 单文件 ≤200 行 / 合计 ≤12K 字符，超出明示截断），非 git 仓库 / git 缺失 / 执行失败一律给**事实行**、不给空。语义给的是真 `git diff`（未提交），不是「本会话助手改动快照」——「帮我的改动写提交信息」场景下模型看到的即 git 所见；未跟踪文件只给 `?? 路径`（git 不对未跟踪文件做 diff，如实为限）。注入形态与 `@problems` 同款（chip 无锁 · 发送即取即清 · 回执按源归因）。
- **输入框 @ 提及挂引用**（`HOST-CTX-1`，2026-10-20）：主输入框键入 `@` 弹出工作区文件 QuickPick（多选、模糊过滤），选中即挂引用 chip——想加文件不再必须去资源管理器右键。引用模式红线守住：@ 只是「挂引用的快捷入口」，宿主侧零内容注入。触发时 `@` 先留在正文（Esc 取消文本零扰动），mention 通道挂载成功后按触发点精准撤除该字符（判据不猜，其余入口不带信源不撤——防误删正文里邮箱等合法 `@` 字样）；文件列表逐项过首根归属判据（`relativeUnderPrimaryRoot`，第二根 / 根外连列表都不进，与 addToChat 拒挂同一契约两半）。协议最小改动：W→E `mention_open`（只报意图不传过滤词）+ E→W `addRef.source?: 'mention'`。守卫 webview 3 例 + 宿主 2 例，变异验证摘撤除调用即红。
- **@ 提及落地补强：判据守卫 + 截断明示 + 防重入**（`HOST-CTX-11`，2026-10-20，CTX-1 落地次日对抗式审查后当日修）：① 撤除 `@` 的判据中真正带语义的只有「落点恰为 `@`」一条（另两条 null / 越界删掉行为等价），而它此前**零测试**——实测删掉该行 chatView 448 例全绿；现补 2 例守卫（触发后文本被编辑 / @ 已被删，均不撤不猜），并订正「判据三重」的夸大措辞。② `findFiles` 上限命中即**静默截断**（大仓里搜不到目标文件还以为仓库里没有）——现上限提为导出常量 `MENTION_FILE_LIMIT`，命中时 placeholder 明示「已截断，请输入关键词缩小范围」（不用「提示项」进列表：QuickPickItem 无 disabled，选中即变伪引用）。③ 连按 `@` 会各开一个 QuickPick、后开的静默覆盖先开的且只撤一个 `@`——现加 in-flight 守卫（try/finally 保证异常路径也归位）。④ 订正退化分支注释的**描述性撒谎**：该分支唯一可达场景是「QuickPick 打开期间视图被销毁」，不是注释原写的「webview 未就绪」；代价如实改写为「多出一个延迟注入的引用」。守卫 chatView 450 / chatPanelMention 4，变异三次均红后还原。
- **修复输入 `@` 无反应：未知消息不再静默丢弃 + 消息链获得可测入口**（`HOST-CTX-12`，2026-10-20，真机验收发现当日修）：真机输入 `@` 字符正常落入输入框但 QuickPick 毫无反应。根因不是 `@` 分支写错，而是 **webview 脚本与扩展宿主不是同一版本**——webview 脚本是外部文件（`dist/webview/scripts/chatView.js`，从磁盘读 ⇒ 重编译后是新的），而宿主的消息分发活在进程内存里（旧的）⇒ 新 webview 朝旧宿主发 `mention_open`，旧宿主**没有任何分支匹配、静默丢弃**。修法第一动作是 Reload Window 重启扩展宿主，但真正的伤是「静默丢弃」本身：消息链**没有 else 兜底**，123 个类型里任何一个因版本错位不到达都表现为功能凭空消失、零反馈（「静默失败」族第三次踩）。① 加 else 兜底，未知类型落 `console.warn`（含类型名与「最可能原因：扩展宿主未重启」），不驱动 UI 不弹提示；② 🔴 把整条 120+ 分支的消息链从匿名回调**摘为 `private handleWebviewMessage`**——它原先零可测入口（加上兜底后立刻发现「有守卫却验证不了」），摘出后与 `handleInput` 等同构、测试可直接驱动。守卫 +1 例，变异（摘 `console.warn`）红后还原。
- **中文输入法 / 粘贴也能触发 `@` 提及**（`HOST-CTX-13`，2026-10-20，真机验收反馈当日修）：原触发判据是 `keydown` 的 `e.key === '@'`——那是**按键事实**，依赖键盘布局与 IME 行为；中文输入法插入的 `@` 不保证走 keydown，粘贴 `@` 根本不产生 keydown，两条路都表现为「要英文 @ 才有反应」。改为在既有 `input` 监听里加兜底：`inputType` 属 `insert` 家族 + 光标前恰为 `@`（**文本事实**）。`inputType` 判据不可省——删除文本同样触发 `input`，用户在「帮我@x」里删掉「我」后光标仍停在 `@` 后，不判 inputType 会把删除误判成插入而误弹列表。keydown 快路径保留（offset 语义更直接），英文键盘一次 `@` 两条路径都 fire 由 CTX-11 的 in-flight 守卫拦掉（复用既有机制，不新建第二套防抖）。守卫 chatView 453（+3），变异红后还原。
- **当前文件 chip：上下文附加可见 + 本会话可关**（`HOST-CTX-3`，2026-10-20）：输入框上方新增第三种 chip，把「当前打开文件会不会进本轮上下文」摊开——干净文件显示 `📄 docs/白话设计文档.md`（只给指针、不占预算），**有未保存修改 / 未命名 / 工作区外**时显示 `… · 未保存·全文已附`（这三类磁盘不是真相，注入正文），因此用户第一次能看懂「这条消息为什么突然贵了」。chip 上的 ✕ = **本会话**不再附加（关掉后整枚变虚线胶囊「当前文件未附加 · 点击启用」，点一下即回开，不留死角；重开面板复位为开）。开关状态与注入判据归宿主单点（同一份快照既拼信封又产出 chip），webview 只渲染不推断。
- **上下文透明性：指针提示 + 注入量归因**（`HOST-CTX-6`，2026-10-20）：①引用 chip 的 title 首句改为「仅挂指针，正文由模型按需读取（不占预算）」——挂了 ≠ 注入了，目录引用尤其如此（信封只给一张目录地图，内容按需 `list_dir`）；②发送后的本轮 chip 徽记短显注入规模（`未保存·全文已附 ≈3.3k`），title 给全数（`注入约 N token`）——「这轮贵在哪」有归因入口（圆环只示总量，这里示出处）。取数纪律：估算**只在发送时刻**取（正文块已在手，零额外读取），token 口径与内核 `estimateTokensText` 同源（宿主自估即第二真理源）；实时投影刻意不带此字段，正文惰性（CTX-3 收尾）不被显示需求破坏。
- **会话大纲导航条**（`HOST-NAV-1`，2026-10-20）：对话流右缘一列细横条，每轮用户输入一根；**视口内当前轮加粗高亮**，hover 弹浮层列出各轮输入预览（当前轮粗体），点击滚动定位——长会话「回到我上次说了什么」不再滚轮硬扒（ChatGPT 同款范式）。不足两轮或不可滚动时整条隐形。预览文本 = 上屏文本过 `stripInjectedContextPrefix` 归一（重放带注入前缀 / 运行时无前缀两路同源）；条列重建挂既有 MutationObserver 拍子（签名比对防流式期每帧重建）；点击定位后显式重算吸底标记（对齐一键到底纪律）。**2026-10-20 二轮加固（边界收口）**：长会话极端轮数不再外溢——改为**全量条 + 自适应压密**（轮数超出可用高时先压间隙、再压条高至下限，极端仍不足交条列自身滚动兜底，绝不画到输入区上）；高度上限按视口高内联下发（**条列** CSS 不再设 `max-height`，上限单一真源；浮层面板的 `max-height` 与该比例同判、另留在 CSS）；条更短、右缘更紧（条宽 `--sp-6`→`--sp-5`、`right` `--sp-2`→`--sp-1`、去横向内距）；修复重建指纹「条数 + 首尾长」在重放 / 分叉（中段变化而首尾同长）下静默失效（改全量预览拼接）；`resize` 触发压密重算。**2026-10-20 三轮复核（SSOT / 不带伤）**：轮次收集锚由 `.msg-wrapper` 改为 `.msg.user`——该外壳由 `append()` 的 else 分支创建、**同包 user 与 error**（错误气泡会被误算作一轮、错误文案进条列与预览），锚 `.msg.user` 天然筛除；压密常量（条高 / 间隙 / 高度比例）与设计令牌的镜像补**测试守卫**（漂移即红，闭合「仅注释自认」的静默风险）。
- **文档上下文改按引用模式注入**（`HOST-CTX-0` 落地，2026-10-20）：活动文件**干净**时不再把全文塞进每轮消息（此前最多 12000 字符 ≈ 3~4k token），改为一行指针（`当前打开文件：path`）让模型按需 `read_file`；文件**有未保存修改 / 未命名 / 不在工作区内**时仍注入正文（这三种情形磁盘不是真相，只给指针会让模型读到旧版或读不到）。对消费者：预算显著下降；未保存编辑的可见性与「编辑器随手一开就注入」的旧观感不同——现在只有脏文件才注入。
- **引用 chip 点击跳回编辑器**（`HOST-CTX-8`，2026-10-20）：chip 的路径与行号是两个独立可点域（补 `role=button` / `tabindex` / Enter-Space），点击打开文件并选中该行区间，目录则在资源管理器露出；失败走面板内提示单一出口。
- **编辑器选区引用带行号**（`HOST-CTX-2`，2026-10-20）：右键「添加到对话」对当前编辑器文件挂 `path#L{start}-L{end}` 指针（1-based 闭区间，0→1 基准只在宿主转一次），信封把 `read_file` 的 `offset`/`limit` 预先算好给模型——选中 20 行不必读整个文件，引用模式仍不注入内容。
- **manual 归档入口**（`ARCH-GAP-2`，2026-10-19）：历史浮层「移入留存区」双动作 = 本地留存 + `agent.archiveSession(…, { skipIfUnchanged: true })`；「归档」（LLM 摘要）与「留存」（视图分组）术语显式分家；按钮文案 = 运行时真值（`chat_archive_mode` 推送）。真机验收通过（跨进程防重真实生效）。
- **自定义搜索引擎**（2026-10-13）：五档预设 + 自定义引擎；保存前实测验证门禁 + 差分探针（区分「策略选错」与「0 命中」）；紧凑手风琴编辑器；重名/非 http(s) 护栏；装配侧脏配置过滤。
- **归档模式设置接线**（2026-10-16）：设置面板「记忆」选项卡接 `agent.setArchiveMode()` 三段式，繁忙顺延不谎报「已生效」。
- **暂停按钮投影**（2026-10-16）：TurnState 单通道投影接线——后被 `ARCH-GAP-F1` 撤除门控改恒显示（见 Fixed）。
- **webview 错误边界 + 丢弃留痕**（2026-10-11）：error/unhandledrejection 兜底卡片 + `host_diag` 通道上报扩展日志（装配期错误也能抓）；错位输入丢弃落日志可观测。
- **文件改动可视化**（DIFF-1~4，2026-09-26~28）：真实文件行内高亮 + 标题栏文件级确认/回退 + 块级「接受/拒绝此处」（git `add -p` 同构模型）+ 脚本类写工具 workspace 快照 diff 追踪（`OPAQUE_WRITE_TOOL_NAMES` 单源派生）+ 未保存编辑 fail-closed 模态（W2）+ 大仓库扫描上限守卫。
- **后台任务可见性**（`CMD-1` 阶段 2）：StatusDock 第四条 + 终止按钮；内容签名去重 + ready 全量对齐（防「面板重开条凭空消失」）。
- **角色包策略键编辑**（`RP-EDIT-1`）：16 键键面单源内核 `describeStrategyKeys()`（宿主零清单维护）；保存全链路 extension 侧（全量保真 + 校验拦截 + reload 失效缓存）。
- **命令注册面守卫 + 默认快捷键**（2026-10-11 / `HOST-KB-1`）：`contributes` ↔ `registerCommand` ↔ `keybindings` 四向对拍；`memora.open` 默认 `ctrl+alt+m`。
- **skill 菜单搜索**（`UI-INPUT-3`，2026-10-11）：名称+描述过滤；分容器重建保焦点（真机打字丢焦实锤修复）。附件行 skill chip 归位输入盒内（`UI-INPUT-1`）。
- **角色包「刷新」按钮**（2026-10-08）：用户角色包目录改动免重启生效（`roles_refresh` → `resyncUserPacks`）。
- **终态标签收口底栏**（2026-10-13）：勾/用户中断/异常中断三档统一 `data-status` 载体契约。

### Fixed（宿主）

- **当前文件气泡也只显示文件名**（`HOST-CTX-18`，2026-10-20 真机验收 CTX-16/17 通过后即修，CTX-17 同族延伸）：输入盒上方「当前文件」chip 的可见文本同步降噪为文件名（`docs/白话设计文档.md` → `白话设计文档.md`）——复用 CTX-17 同一纯函数，不新建第二份判据；完整路径保留在 title 末尾括号（注入语义仍是第一问）与 ✕ 的 aria-label。活动文件永远只有一个，不存在引用气泡的同名撞车，纯文件名零歧义代价。守卫 +1 例、原「干净文件」例断言同步订正；变异（退回全路径）红后还原。

- **@ 提及列表收起后焦点自动回到输入框**（`HOST-CTX-16`，2026-10-20 真机验收通过后反馈即修）：Esc 取消或确认选中文件后，VS Code 不会把焦点还给 webview 输入框（QuickPick 是宿主全局 UI，焦点被它拿走就不还）⇒ 想继续打字得先用鼠标点一下。协议加 E→W `focus_input`，宿主在 QuickPick dispose 后、确认/取消分叉前发一条（两条收场路共用一个出口；未开工作区 / findFiles 抛错时 QuickPick 从未开出，天然不发），webview 只 focus、不动文本（@ 撤不撤归 addRef 的 source 分支）。守卫 accept/cancel 两路 + webview focus 例，变异双红后还原。
- **引用气泡只显示文件名**（`HOST-CTX-17`，2026-10-20 真机反馈即修）：附件行引用 chip 的可见文本从完整相对路径改为文件名（`src/webview/scripts/chatView.ts` → `chatView.ts`）——信息不丢：chip title 末尾括号（hover 消歧同名文件）、pin/remove 的 aria-label（屏幕阅读器）、open_ref 载荷与发送信封三处各司其职。范围只及用户添加的引用；活动文件 chip（自动投射）语义不同不动。已知限制：同名文件可见标签相同靠 hover 区分（刻意不上父目录消歧，复杂度守恒）。

- **@ 文件列表不再被 node_modules 挤爆 + 排除语义注释谎言订正**（`HOST-CTX-14`，2026-10-20 当日三审发现即修）：输入 `@` 弹出的文件 QuickPick 此前给 `findFiles` 传 `undefined` 排除——VS Code 源码一手实读：legacy `findFiles` 只应用 `files.exclude`、**不应用** `search.exclude`、`.gitignore` **默认不尊重**（1.87 起硬编码，PR #204845）⇒ `node_modules`（本仓实测 32,040 文件）/ `dist` / `coverage` 全进列表、撞 2,000 上限**静默截断**，用户想引的源码文件随机缺席，而 placeholder 只说「已截断」不说原因（搜不到还以为没有）。修：① 新建 `extension/host/ignoredDirs.ts` 单一真源（派生自内核 `IGNORED_DIR_NAMES`，与 `search_project` / `list_dir` 同一套忽略规则），mention 与 `projectSearchProvider` 两处 `findFiles` 同挂（消一份行内第二基线）；② placeholder 补「内置忽略目录已排除、仍超上限」；③ 订正两处注释的三项断两项谎话。守卫 chatPanelMention +1 例 + 截断例 +1 断言；变异三连均红后还原；全量 78 套件 1396 passed / 2 skipped。

- **编辑器右键「登记作品投影」在选中行时仍出现**（`HOST-MENU-2`，2026-10-20）：该命令只登记整个文件（`works` 存储无区间字段），带选区时出现会让人以为「登记了这几行」⇒ `editor/context` 的 `when` 加 `!editorHasSelection`，编辑器入口只在无选区时出现；命令面板入口不变。
- **引用标签与定位的四处漂移**（`HOST-CTX-2` / `HOST-CTX-8` 收尾，2026-10-20）：① `#L` 标签改由 `shared/refKey.formatRefRange` 单点产出——此前键 / chip / 行号 span / 信封各写一套，单行引用在 chip 显示 `#L7`、喂给模型却是 `#L7-L7`；② `open_ref` 定位改用与内核 `read_file` cwd **同源的首个工作区根**（原「逐根取第一个存在」在多根工作区会打开另一根的同名文件，用户核对的和模型读到的不是同一个）；③ 非法行区间（`start > end`）统一降级为整文件引用，不再算出 0 或负数 `limit`；④ 目录引用的读取工具名改为 `list_dir`（原写 `read_file`，而 `read_file` 只读文件——等于给模型一条必然失败的指令）。
- **当前文件上下文：显示订阅不再每次击键读全文**（`HOST-CTX-3` 收尾，2026-10-20）：为修「缓存撒谎」把快照改为发送时实时读之后，显示订阅（换文件 / 同文件被编辑 / 保存）按**每次击键**取快照，而旧快照顺带产出注入正文（`getText()` 全篇）⇒ 大文件下**每敲一个字就全量读一遍文档**。已拆为「廉价事实快照（文件名 / 脏态 / 相对路径，不读正文）+ `readDocBody` 惰性读取」，`resolveActiveFile(withBody)` 显示路径恒 `withBody=false`（零 `getText`）、仅发送且本轮**真要注入**时才读。守卫 `chatPanelHistory` +1 例（快照 `getText` 读取次数恒 0）。
- **多根工作区右键「添加到对话」挂出模型读不到的引用**（`HOST-CTX-9` 创建侧，2026-10-20）：原 `addToChat` 用 `asRelativePath` 生成 `ref.path`（相对**「所在根」**），而模型 `read_file` 的 cwd 与 `open_ref` 定位都恒取**首个工作区根** ⇒ 在**第二根**下落引用，chip 显示正常、模型却按首根读到同名路径（不存在即失败）。新增根归属纯函数 `extension/host/refPath.relativeUnderPrimaryRoot`（以首根为唯一基准，越出即拒），`addToChat` 改为 **fail-closed**：不在首根下的目标不挂引用并提示（挂一条注定读错的指针比不挂更坏）。同批把**消费侧**（`open_ref` 点击定位的越界守卫）也收口到同一模块（`refPath.resolveUnderPrimaryRoot`，含规范形往返校验）——此前生成 / 消费两半各写一套判据且消费侧零测试，属第二真理源。
- **引用文件失效后信封仍给出死指针**（`HOST-CTX-9` 发送侧，2026-10-20）：引用挂上后文件被删 / 改名，下一轮信封仍写 `- 参考文件：old/path.ts（offset=… limit=…）`，模型照读撞一次错、用户只看到「模型读文件失败」，不知道引用已过期。发送前新增**无状态**存在性核实 `extension/host/refProbe.collectMissingFileRefPaths(refs, rootFsPath, stat)`（`stat` 注入式、`Promise.all` 并发、空 root / 零文件引用短路；解析器**复用** `refPath.resolveUnderPrimaryRoot` 首根 SSOT，不另写守卫），失效者在 `docContext.refItemLine` 降级为**裸指针 + 「注意：添加后已不存在，请向用户确认」**，并**去掉 `#L` 区间与 `offset/limit`**（死文件上的精确读参数同样注定读空——纪律「绝不给 `read_file` 一条必然失败的指令」）。刻意**不维护「失效引用集合」**（那是第二真理源、必与磁盘漂移）。**偏离登记**：① 台账原写 `fs.stat`，实现改用 `vscode.workspace.fs.stat`（异步、兼容远程 / 虚拟 FS，与 `extension.ts` 既有用法同源）；② 标记文案原拟 `⚠`，改**纯文本**——`iconLanguage` 守卫把 `⚠` 列为 webview 代码内禁用的字符图标，且该块被剥离契约从 UI 隐藏、只喂模型，纯文本无损。守卫 `refProbe.test.ts` 6 例（存在 / 不存在 / 目录忽略 / 解析失败计入 / 空 root / 多引用并发）+ `docContext.test.ts` +4 例（失效带 range 去参数 / 无 range / 目录不标 / 未命中与缺省原样）。
- **引用 chip 行缺批量出口**（`HOST-CTX-7`，2026-10-20）：挂 6 个引用要逐个点 ✕ 六次。引用行在引用存在时追加**「清空全部引用（含常驻）」**按钮（范式照抄待发送行的 `pending-queue-bar__clear`），点击 = webview 本地清 `currentRefs` 并重渲染——**刻意不走上行消息**：待发送队列清空走 `clear_pending_queue` 是因为其 SSOT 在宿主，而引用 SSOT 在 webview（单删 ✕ 同为纯本地过滤），上行等于让宿主镜像一份引用状态（第二真理源）。范围**只及引用**：活动文件 chip（CTX-3 本会话开关、宿主投影）不受牵连；pinned 一并清（与 ✕ 语义一致，🔒 只管「发送后是否保留」）。样式零新增规则（`.ref-chips__clear` 并列进 `.skill-chip__remove` 既有选择器组，一份规则多锚点）。守卫 `chatView.test.ts` +4 例（批量清空 + 断言无上行 / pinned 一并清 / 活动文件 chip 不受牵连 / 无引用无按钮）。
- **运行时整轮无暂停按钮**（`ARCH-GAP-F1`，2026-10-19）：撤除 `canContinue` 门控全链（采样时机在流前恒 false 且架构上不可靠），running 相位暂停按钮恒显示。
- **记忆命中明细三连修**（`MEM-EVENT-2/3` 宿主侧，2026-10-19）：明细收进对应工具折叠行（不再沉底遮挡运行时状态）；重渲染改读 `Round.evidence` 证据轨（100 字截断副本退位）；中断轮一并补齐；磁盘实证 3 条命中与 toolCallId 1:1 配对零悬空。
- **底栏终态偶尔不显示**（2026-10-19）：运行态 `data-status` 与终态 `data-terminus` 拆为双通道（SSOT 收敛），终态展示不再依赖容器存在。
- **历史浮层滚动分层**（2026-10-19）：tab/搜索框恒置顶、条目容器成唯一滚动面（纯 CSS，含 dropdown display 特异性回归排雷）。
- **悬空取代展示判据归一**（2026-10-16）：「已被取代」徽标与治理统计改用内核 `hasActiveSuperseder`（原 `!== undefined` 会把悬空指针误标）。
- **提问等待态输入走 answer 通道**（2026-10-15）：修复同一意图两种落盘形态（答案退化成补充、提问原文不落盘）；「拒答也是回答」。
- **真机复盘三连**（2026-10-13）：提问等待对齐 30 分钟（`ASK-TIMEOUT-1`，与 confirm 超时「数值巧合、判据独立、禁合并」）；token 累计口径标注（`ROUND-ANALYTICS-1`）；成文文件分区纪律入技能文档（`ROLEPACK-BODY-1`）。
- **内核错误诊断不再被吞**（2026-10-13）：`MemoraError` 经 `toNoticeText` 全文呈现（此前 37 处边界截断只留标题）；CSP 补 `img-src data:`。
- **启动会话对齐**（2026-10-13）：修「启动即分叉报当前会话不存在」（宿主 current 与内核惰性初值错位），挂 `refreshAfterAssemble` 唯一收口点。
- **配置 LLM 后免重启**（`HOST-BUG-1`，2026-10-12）：装配失败 catch 重置缓存 + `retryAgentAssembly()` + 配置变更监听触发重试（僵尸 Promise 根因）。
- **角色页详情/编辑不可达回归**（`RP-EDIT-1` 后续，2026-10-04）：重挂判据把首挂场景整体挡死，改到达即渲染（纪律：新增判定分支必须补「分支被走到」的用例）。
- **多流续跑 metrics 同轮合并**（2026-10-10）：前段指标不再被静默清零（求和合并、success 取末段）。
- **队伍对账只检测不删除**（`TEAM-GHOST-1`，2026-10-08）：清理写回退役、删除权交还用户（真机事故：瞬时扫描失败被当「全部卸载」静默物理删除队伍）；空池护栏；内核 `effectiveMembers` 同口径收口。
- **历史条目悬停假显「当前会话」+ 归档后不刷新**（`HIST-INFO-1`）：title 移内层防泄漏；订阅 `sessionArchived` 重拉列表。
- **异常终态轮缺底部栏**（2026-10-10）：`settleRoundFooter` 单点收口（锚 roundId 不依赖 DOM 连通性），早相位中断也能拿到复制/分叉/删除/时间戳。
- **消息区自动吸底**（2026-10-10）：`MutationObserver` 收口「高度变更不派发 scroll」整类缺口（思考折叠块/工具流式/长气泡）。
- **设计令牌 SSOT 收口弧**（2026-10-12，四批，`UI-TOKEN-PAIR-1` / `UI-TOKEN-MENU-1` / `UI-TOKEN-WARN-1` / `UI-TOKEN-LAYER-2`）：同变量不同回退 8 组 → 0；`--dim-*` / `--line-*` / z-index / 行高 / 不透明度刻度收口，裸值债 74→20 升硬门；无障碍对比度、`--menu-*` 幻影变量（引不存在的 VS Code 主题键致暗色白底黑字）、角色包卡片双箭头修复。
- **工具批断段与口径收口**（2026-09-25~26，`TOOL-RUN-1`）：思考换步即断段（反转「按 step 分组」前置决议，依据=前提变了）；叙述词表统一到工具显示名、取消「第 N 批」序号；问答卡纳入断面（`BATCH-SPLIT-1`）；任务项组位置判据归位 (ts, seq)、组外条目不再沉底。
- **diff 可视化复盘收口**（2026-09-28）：对照回滚为 git 同款左右分栏（真机定案）、删行尾红色预览；文案口径单源 `COMPARE_LABEL`；台账/docs 失真订正 + 退役概念回扫清单补第 8 层（`tasks/`）。
- **空响应计数假阳**（`EMPTY-RESP-1`，2026-09-29 复核推翻 09-29 验收）：截断救回计数补 `!aborted`（用户中断不再记成救回成功）；取证面改记生效值 `getEffectiveMaxTokens()`（宿主不再重算裁决规则）。
- **市场上传撞键**（2026-10-14）：截图文件名 ASCII 化（门户把非 ASCII 字节替换成 `?` 后等长撞键）。
- **插话丢弃信号成对契约**（2026-10-09）：停止路径补 `syncPendingQueue`，`_lastPendingQueueLen` 折叠 0 误判修为 `undefined`。
- **渲染异常用户侧静默**（2026-10-10）：`onMessage` 兜底补非阻断红条。
- **挂起/插话补充输入渲染根治**（2026-10-07）：user 消息一律不删骨架 + 正文单块续写统一（打断分段形态退役）。
- **任务项组层级与折叠箭头右置**（`TOP-UI-2`/`TOP-UI-3`，2026-10-04）+ **待发送区空条常驻**（`STATUS-DOCK-FIX`，2026-10-04）+ **`backgroundProvider` 声明收口**（`HOST-RESET-2`，2026-10-13：删硬编码补丁，键清单回归纯派生）。

### Changed（宿主）

- **附件行改单轨横向滚动**（`HOST-CTX-10`，2026-10-20）：输入框上方的技能 chip 行与引用 chip 行不再换行堆高（挂 3 枚以上就顶起输入区、压扁对话区），改为单轨排列、超出横向滚动、滚动条隐藏，**鼠标滚轮直接横切查看**（触控板原生横滑不受影响）；两侧按溢出位置做边缘渐隐，作为「这一侧还有 chip」的唯一可见线索。拦截只在**真的溢出**时发生——装得下时滚轮照旧滚对话，不劫持。
- **记忆显示正文为主位**（`MEM-UI-1`，2026-10-19）：设置记忆卡片（含回收站）与聊天命中项不再默认展示机器 id/name，改显示记忆正文预览（内核 `contentPreview`/`content` 新字段，旧内核按 name→id 回退链降级）；id 保留于 dataset 反馈寻址与 tooltip、卡片详情保留全文与溯源。
- **输入条进度信号去重**（2026-10-18）：占用构成条移入圆环 hover 卡片（四段→五段含「动态注入」，`CTX-OCC-1` 宿主侧 + 跨包字段对账守卫）；会话记录量词订正。
- **输出上限裁决改取交集**（2026-09-28）：per-LLM 面板与角色包 `act.outputLimit` 取 min（原角色包直接覆盖 = 允许把用户配的小值顶大）；默认 4096 隐形天花板改 0（不干预），0-哨兵与 `contextLimit`/`stepBudget` 同构。
- **token 显示诚实口径**（`MAXTOKEN-SSOT-1` 销项）：「估算/正文」标注 + 生效上限亮明。
- **示例包行为参数对齐**（2026-09-28）：共鸣小说家 `stepBudget`/`toolStepLimit` → 100、`multiStepReasoning` manual→auto（思考深度听服务端默认）。
- **工程 SSOT 收敛**（2026-10-15）：默认窗口同族数字指针化 ×16；删 `package-lock.json`（`HOST-LOCK-1`）。零行为变化。
- **0.1.0 定版与市场门面对齐**（2026-10-12）：manifest 0.0.1→0.1.0、打包链三缺陷修复、README 市场定稿；真机装包实测通过。

## 历史版本

> 全文见 `docs/CHANGELOG-归档.md`（仓库内归档，npm 包不含；原文迁入，未改写）。

- **[4.0.0] · 2026-10-08** — 首个 major：导出面收敛（−54，桶导出时代收场）+ `agent.memory.search()` 退役（唯一入口 `searchByKeyword()`）+ 角色包 16 策略键定型。
- **[3.0.1] · 2026-09-30** — 开源归口翻转：GitHub 升主仓库。
- **[3.0.0] · 2026-09-30** — 架构收敛后第一个稳定基线（Node.js 专属 · 零第三方运行时依赖）。
- **[2.1.0] · 2026-08-08 / [2.0.3] · 2026-08-01 / [2.0.2] · 2026-07-27** — 探索性迭代期。
- **[1.0.2] · 2026-07-11 / [1.0.1] · 2026-07-08 / [1.0.0] · 2026-07-08 / [0.3.0] · 2026-06-27** — 早期版本。

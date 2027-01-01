import type {
  ArchiveMode,
  BackgroundTask,
  ImageRef,
  InteractiveInputKind,
  ProcessEvent,
  Round,
  RoundMessage,
  RoundStatus,
  StrategyKeyFace,
} from '@zooique/memora';
// 设置面板选项卡标识（type-only：运行时常量不进协议，与 injectionSourceMeta.ts 同取向）
import type { SettingsTab } from './settingsTabs.js';
// 作品投影 DTO 与动作名（type-only；形状定义在 shared/workProjectionDto.ts，不进通道计数）
import type { WorkProjectionAction, WorkProjectionViewState } from './workProjectionDto.js';
// 工作台快照 DTO（type-only；形状定义在 shared/workbenchDto.ts，不进通道计数）
import type { WorkbenchSnapshot } from './workbenchDto.js';

/**
 * 消息协议 — extension host ↔ Webview 通信契约
 *
 * 单一真理源：所有 postMessage 载荷类型在此定义，extension 侧与 webview 侧共用，
 * 避免两侧手写消息类型漂移（对齐 memora-sprite 的 shared/ 跨进程契约思路）。
 *
 * 方向：
 *   - Webview → extension：用户动作（send 发送消息）
 *   - extension → Webview：Agent 流式输出（user/chunk/done/error）
 */

/**
 * LLM Provider 配置（大模型配置面板的数据模型）
 *
 * 对齐 memora-sprite 的 LlmProviderConfig 模式 + 内核 ProviderConfig：
 * - name 为唯一别名（持久化 key，编辑时禁用）
 * - apiKey 存 SecretStorage（不落盘 settings.json），模型/baseUrl 存用户级 configuration
 *   （ConfigurationTarget.Global——Provider 是用户级偏好）
 * - provider 标识（'cloud'|'local'）是**行为锚点**（非纯展示标签）：
 *   驱动「支持原生工具调用」能力位落值——cloud → supportsToolCalling=undefined（内核回落 true，
 *   存量云行为零回归）；local → 用户在配置面板显式声明（默认 true）。见下方 supportsToolCalling 字段。
 */
export interface LlmProviderConfig {
  /** 唯一别名（持久化 key，仅允许英文数字.-_） */
  name: string;
  /** 显示名称 */
  displayName: string;
  /** 模型标识（如 deepseek-chat） */
  model: string;
  /** OpenAI 兼容 API Base URL */
  baseUrl: string;
  /** API Key（SecretStorage 存储；传输给 webview 时不回传真实值） */
  apiKey: string;
  /** 脱敏后的 API Key（仅 Host→Webview 传输时填充，如 `sk-••••1234`，供编辑回显） */
  maskedKey?: string;
  /**
   * 该 Provider 的 apiKey 读取失败痕迹（仅 Host→Webview 传输时填充，用户可见文案）
   *
   * 钥匙串不可用时逐条留痕：面板必须打开、列表必须完整，静默空列表/空 maskedKey
   * 都是谎报（见 providerStore.listMasked）。webview 据此在卡片上展示警告，
   * 不把「状态未知」渲染成「没有 key」。
   */
  keyError?: string;
  /** Provider 标识（'cloud' | 'local'） */
  provider?: string;
  /**
   * 是否支持原生工具调用（OpenAI Function Calling tools 协议）。
   * 本地运行时（Ollama/LM Studio 等）是否支持原生 FC 无法从 baseUrl 推断，由用户在配置面板显式声明；
   * 未填（undefined）→ 内核回落 true（云 LLM 工具能力的缺省值）。
   */
  supportsToolCalling?: boolean;
  /**
   * 是否支持图片输入（多模态 vision / content parts）；未填 → 回落 **false**（失败必闭）
   *
   * 与上面的能力位透传结构完全相同，但**取值来源不同**：
   * - `supportsToolCalling` 可由 provider 标识（cloud/local）驱动缺省；
   * - **视觉能力无法从 cloud/local 推断**——同一个 OpenAI 兼容 endpoint 下，gpt-4o 看得见图、
   *   deepseek-chat 看不懂，宿主不预置模型对照表（同 contextWindow 的立场：不维护第二真理源）。
   *   故本字段**恒由用户在配置面板显式勾选**，且缺省为假。
   *
   * 缺省取 false 而非 true 的理由：图片路径上「声称看得见却看不懂」的代价远高于「坦承不支持」——
   * 前者表现为图片被静默丢弃、用户无法归因（最坏的失败形态）；后者由内核一级门禁明确拒收并给出
   * 可执行建议。宁可要求用户勾一次，不可默认说谎。
   *
   * ⚠️ 建房链路约束（审查 IMG-3 的教训）：新增任何能力位，**必须同时**在
   * `factory.ProviderConfig`（内核建房入参）与 `llmConfig`（前台 + 后台两处构造）落透传，
   * 否则字段会卡在本 DTO 里「存得进、读得出、传不到」，且类型系统不会报任何错。
   * 已由 `src/extension/host/__tests__/capabilityPassthroughGuard.test.ts` 机检。
   */
  supportsVision?: boolean;
  /**
   * 上下文窗口上限（token）—— 该 LLM 唯一真理源
   *
   * 每个用户添加的 LLM 独立配置自己的上下文上限（如 deepseek-chat 64K、gpt-4o 128K、
   * 本地模型 8K）。宿主无「模型真上限」权威（用户可能添加任意 OpenAI 兼容 endpoint，
   * 宿主不预置静态表、不动态探测），故本字段即窗口真相源，由用户在配置面板填写。
   * 未填（undefined）→ 装配时经内核 resolveContextWindow 回落内核默认窗口（真源 = AGENT_CONSTANTS.DEFAULT_MAX_CONTEXT_TOKENS，数字不在此落账）。
   * 仅护栏 = 宿主 save 校验正整数 + 合理范围（防 0 / 防天文数字撑爆预算），不构成第二真理源。
   */
  contextWindow?: number;
  /**
   * 单次回复输出上限（token）—— 该 LLM 的输出预算**底座**（T1 / EMPTY-RESP-1 根因修复）
   *
   * 背景：推理模型（mimo v2.6-pro 等）thinking 与正文共享输出预算；不传 max_tokens 时
   * 服务端默认上限不可见、不可控，thinking 吃满默认值 → 正文被挤空（空响应）。
   * 配置面板「输出上限 (K)」填写（K = ×1000 口径，如输入 64 = 64,000 tokens），随请求体透传 max_tokens。
   * 未填（undefined）→ 内核不传（回服务端默认，盲区语义与 contextWindow 同构）。
   * 护栏 = 宿主 save 校验 1–65536（独立 sanity，非与内核对齐——内核上限不裁决，超限透传由服务端可见报错）；
   * ⚠️ 非最终生效值：与角色包策略 act.outputLimit **取更小值**（两者都是「上限」性质，须同时满足；
   * 对齐上下文窗口 min(provider 窗口, 角色包 contextLimit) 的语义）。裁决只在内核 buildChatOptions
   * 单点进行，宿主不重算；实际请求值由 `Agent.getEffectiveMaxTokens()` 读取——面板显示与取证包均须
   * 以生效值为准。角色包未声明或声明 `0` 时不参与取小（0 = 不干预哨兵，与 contextLimit/stepBudget
   * 同构：不写 = 默认立场、写 0 = 让路、写正数 = 显式上限）。
   */
  maxTokens?: number;
}

/** Webview → extension 消息 */
/**
 * 宿主设置面板暴露的预设搜索引擎（auto + 内核 SearchEngineName 全集）。
 * 单一真理源：settingsView / settingsPanel 共用，禁散点硬编码
 * （修复旧 package.json enum 比内核窄 + settingsView 守卫重复列表两处带伤）。
 */
export const PRESET_SEARCH_ENGINES = ['auto', 'bing', 'duckduckgo', 'baidu', 'sogou'] as const;

/** 宿主预置的自定义搜索引擎结果解析策略（结构化结果源，与内核 4 个 HTML 解析器零重叠） */
export type HostParseStrategy = 'openSearchRss' | 'jsonApi';

/** 用户自定义网页搜索引擎配置（memora.customSearchEngines 设置形态） */
export interface CustomSearchEngineConfig {
  /** 引擎显示名（唯一；同时作为选择器值） */
  name: string;
  /** 搜索 URL 模板，查询占位符用 {query} */
  urlTemplate: string;
  /** 结果解析策略（宿主预置，用户不可自定义解析逻辑——RCE 红线） */
  parseStrategy: HostParseStrategy;
}

/**
 * 自定义搜索引擎连通性验证结果（host 实测抓取+解析后回传 webview）。
 * sample 仅取 title/url/snippet 预览，与内核 SearchResult 同源字段、不引入内核类型耦合。
 */
export interface SearchEngineTestResult {
  /** 被验证的引擎名（与编辑器行对应，用于回显定位） */
  engineName: string;
  /** 是否通过：抓取后解析出 ≥1 条结果 */
  ok: boolean;
  /** 解析出的结果条数 */
  count: number;
  /** 前几条样例（供 UI 预览） */
  sample?: { title: string; url: string; snippet?: string }[];
  /** 失败原因（网络错误 / 超时 / 异常信息） */
  error?: string;
}

/**
 * 当前激活的网页搜索引擎（预设名或自定义引擎名）。
 * auto = 默认降级链（Bing→DuckDuckGo）；其余为内核预设或自定义引擎名。
 */
export type SearchEngineSetting = string;

/**
 * 「恢复初始状态」的清理范围（ADR-052 三按钮方案的协议面）
 *
 * 三档不是「同一动作的粒度调节」，而是三个**端点**（谁被删、谁被留各不相同）：
 * - `config`：VS Code 侧用户级存储（API Key / 用户设置 / 用户级 globalState / 用户技能与角色包）；
 * - `projectData`：用户数据目录里项目运行时数据（会话 / 轮次 / 记忆库 / 附件 / 输出等）；
 * - `home`：整个用户数据根（含任何未分类残留）+ 同 `config`（后者不在根里，必须一起跑）。
 */
export type UserDataResetKind = 'config' | 'projectData' | 'home';

/**
 * 输入意图——四类输入的意图级分类
 *
 * kind 是「用户意图」，非结果分类：webview 不预知自己的输入最终会成为 chat / interject /
 * supplement / question-answer 中的哪一种——那由宿主按当前 turn 相位路由时决定（客户端-服务端
 * 职责分离：意图由操作者声明，结果由状态机裁决）。
 *   - `send`：把文本送进对话（宿主按相位路由：idle/settled→chat、running→interject、
 *     waiting(pause)→带文本续跑、waiting(ask)→补充续跑（ask 卡专用入口实际不可达））
 *   - `answer`：回答在途主动提问（恒带 answers 数组，单问=单元素；宿主 answerQuestion + 续跑）
 *   - `resume`：纯续跑（不携带文本；仅 waiting(pause) 相位有效）
 *   - `regenerate`：重新生成（COPY-2 右键菜单）——仅携带 `roundId` 锚点，宿主先截断该
 *     问答及之后所有（与 delete_turn 同一截断原语 + 同强度 modal 确认），再以截断起点
 *     Round 的 user 原文（store 真源）重开闭环。仅对已落盘轮次可发（生成中由 webview
 *     入口禁用 + 宿主会话级 streaming 守卫双保险）。协议扩张走枚举成员 + 字段（PROTO-CAP-1
 *     纪律：0.5.0 禁开新 type）。
 *   - `pin`：更新本会话钉住清单（**不发送任何消息**）。锁/解锁/移除都是「动作」，
 *     动作发生即上报（不等发送）。宿主在任何 turn 相位**直接受理**：不建草稿会话、
 *     不触发 Agent；载荷复用 `refs`（带 `pinned`）+ `skillName` + `skillPinned`。
 *     ⚠️ 已知限制：**草稿期**（会话尚未建立、无元数据载体）的加锁无处可写，要等首条
 *     消息把草稿 flush 成会话后由宿主补落——「草稿期锁了、没发就关窗」会白锁。
 */
/**
 * 输入语义（INPUT-DUAL-TRACK-1 · A8 收敛后）
 *
 * 输入口**只有一个动作**：`send`。运行中 ⇒ 入宿主排队队列（上限 1 条），等当前轮终态
 * 收场后开新轮；空闲 ⇒ 新轮起点。
 *
 * 「写当前轮」不再是一条独立输入档，而是**排队条目上的一个操作**（`queued_input`
 * `action:'supplement'`）：用户先在唯一输入口回车（动作不存在歧义），再在排队区那条
 * 记录上决定「撤回 / 补充到本轮」。这样同一个输入框不再需要在提交时猜归属——原
 * `kind:'supplement'` 因与该操作重复而退役（零引用后删除，不同时留两条通道）。
 */
export type WebviewInputKind = 'send' | 'answer' | 'resume' | 'regenerate' | 'pin';

/**
 * 默认档排队条目的投影形状（宿主队列 → webview 只读）
 *
 * `id` = 会话内单调序号（撤回按 `index` 定位，不按 id——index 是数组位置）。
 * ⚠️ 预留字段：当前渲染每帧按 `index` 重建、未把 id 用作 key；保留它是为「撤回精确定位 /
 * 未来去重」留位，**不是**在用的判据（别据此推导已有 id 寻址能力）。
 * `text` 随投影下发，撤回时 webview 据此乐观回填输入框，不等宿主回执文本。
 * 形状定义在此（协议 DTO 单点），helper 与两侧渲染都 import 它，禁止各自复述。
 */
export type QueuedInputView = { id: number; text: string };

/**
 * 对话引用（右键「添加到对话」挂到下一轮上下文）：文件或目录
 *
 * **契约 = 引用模式**：只挂**指针**（路径 + 形态 + 可选行号），**不携内容**——
 * 内容由模型按需读取（文件走 `read_file`，目录走 `list_dir`；宿主上下文策略定案，
 * 见台账 HOST-CTX-0；唯一例外是无引用对象的瞬态派生数据，见同条「定案例外清单」）。
 */
export type ChatRef = {
  path: string;
  kind: 'file' | 'folder';
  /**
   * 行范围（**1-based 闭区间**）。基准对齐内核 `read_file` 工具的 `offset` 参数
   * （其描述明写「起始行号（从 1 开始）」）；整文件引用时缺省。
   *
   * ⚠️ **基准转换只在宿主侧做一次**：VS Code `selection.line` 是 0-based，
   * 协议与 webview 一律 1-based——两处各转一次必漂移（SSOT）。
   * ⚠️ 行号是**指针不是快照**：引用后文件被改动，行号指向的内容会变（已知代价，
   * 由 `buildRefContextBlock` 在信封里提示模型以实际内容为准，不做拦截）。
   */
  range?: { start: number; end: number };
  /**
   * 会话级钉住（锁）——**锁即持久**，跨轮 / 跨重启保留；缺省 = 发完即清。
   *
   * 双向同义：W→E 随 `input` 上行（宿主据此把钉住清单写进会话元数据，锁是动作、动作即落盘），
   * E→W 随 `addRef` 回种（切会话时按元数据单向回种）。
   */
  pinned?: boolean;
  /**
   * 指针已失效（文件/文件夹已被删除）——**仅宿主下发投影**，上行忽略。
   *
   * UI 据此灰显「已失效」，**不得静默过滤**：静默消失会让用户以为「自己没锁」。
   */
  missing?: boolean;
};

/**
 * 会话引用（助手页工作台抽屉「引用会话（读摘要）」挂到下一轮上下文）
 *
 * **契约 = 指针模式**（与 ChatRef 同一立场）：只挂**会话标识**，不携原始对话。
 * 模型按需调用 `read_memory_summary`（参数 `{ sid }`）读取该会话的**轮次摘要**；
 * 原始对话不进上下文，也不在点击引用时读取（挂载零 IO）。
 *
 * 与 ChatRef 分开定义而不复用一个判别联合：文件引用有 path / kind / range 等形态，
 * 会话引用只有身份 + 可选标题，字段交集为空；塞进同一类型会长出大量可选字段。
 * `title` 只是**挂载时刻的显示快照**（会话标题首轮后不再更新，已知限制），
 * 模型侧一律以 `sessionId` 为准。
 */
export type SessionRef = {
  /** 会话标识（与 store / read_memory_summary 的 sid 同一真源） */
  sessionId: string;
  /** 挂载时刻的展示标题（缺省 = 未知，UI 只显示 sid 尾段） */
  title?: string;
};

/**
 * 活动文件投影（E→W，**显示用**）：把「当前打开文件会不会进这一轮上下文」摊在用户眼前
 *
 * 三种状态互斥、无非法组合（判别联合，不用可选字段拼）：
 *   - `none`：没有活动编辑器 ⇒ 不渲染 chip（本轮无当前文件上下文）；
 *   - `suppressed`：用户主动关掉了「附加当前文件」⇒ 渲染为可点回开的关闭态；
 *   - `attached`：会附加。`injected` 区分两种附加方式——`false` = 只给一行指针
 *     （磁盘是真相，模型按需读），`true` = 注入正文（`reason` 说明为什么必须注入）。
 *
 * ⚠️ **这是判据结果的投影，不是判据本身**：宿主用同一份快照既拼信封又产出本投影
 * （见 `chatPanel.resolveActiveFile`），webview 只渲染、**不得据本状态反推会不会注入**。
 * 曾用「活动编辑器缓存」当注入判据（覆盖不到同一文件被编辑 ⇒ 每轮注入磁盘旧版），
 * 故此处刻意只做单向投影。
 */
export type ActiveFileProjection =
  | { kind: 'none' }
  | { kind: 'suppressed' }
  | {
      kind: 'attached';
      /** 展示标签（工作区相对路径；未命名 / 工作区外回落文件名） */
      label: string;
      /** 是否注入正文（false = 只给指针，不占预算） */
      injected: boolean;
      /** 必须注入的原因（`injected=false` 时缺省） */
      reason?: 'dirty' | 'untitled' | 'outside';
    };

/**
 * 注入型上下文的来源（HOST-CTX-4 定案）
 *
 * `HOST-CTX-0` 定案 = 引用模式（只挂指针、模型自取）；本枚举承载的是该定案**唯一**的
 * 例外——无引用对象的瞬态 / 派生数据（内核工具箱里没有 git / 诊断 / 终端读取，
 * 「提示模型去看」此路不通）⇒ 允许有界注入。四条硬约束（有界 / 计预算 / 明示 / 不泛化）
 * 的真源在台账 HOST-CTX-0「定案例外清单」，此处只登记枚举。
 *
 * ⚠️ **不预建未落地的源**：除既有的 `active-file` 外，本枚举当前另含 `problems` 与
 * `git-changes`；新增源随其落地一并追加，把未来源写进来等于给「未拍板的语义」发身份证
 * （D6：不预支）。
 * `active-file` 是既有的注入源（脏 / 未命名 / 工作区外时注入正文），随 CTX-4 ② 一起
 * 降为本枚举的一个分项（原先它的 token 数长在 `ActiveFileProjection` 私有字段上）。
 */
export type InjectionSource = 'active-file' | 'problems' | 'git-changes';

/** 注入汇总的一个分项（**按源归因**，HOST-CTX-4 ②） */
export type InjectionSegment = {
  source: InjectionSource;
  /**
   * 本轮该源**是否真的注入了内容**。
   *
   * `false` 的两种形态（都必须在 UI 上如实表达，不得静默）：① 挂了标记但发送时刻
   * 无内容可取（如当前工作区零诊断）⇒ 信封里给一行「当前无诊断」，模型知道用户
   * 挂了、也知道确实没有；② 该源本轮未挂载。
   */
  injected: boolean;
  /** token 估算（内核 `estimateTokensText` 同源口径）；仅**发送后回推**携带 */
  tokens?: number;
};

/**
 * 本轮注入汇总（E→W，**发送后**回推一次）
 *
 * ⚠️ 这是「本轮注入了多少」的**唯一真源**：原先该数字长在 `ActiveFileProjection`
 * 的私有字段上（CTX-6②），三个注入源各挂一个字段 = 并列腐化 + 违反硬约束②「与
 * CTX-6 同一处呈现」。现统一按源分项，活动文件降为其中一个分项。
 *
 * ⚠️ `total` **恒等于各分项之和**（由发送侧单点计算，webview 不得再算一遍；
 * 另算一个整块估算 = 第二真理源，两口径必然漂移）。
 */
export type InjectionSummary = {
  segments: InjectionSegment[];
  total: number;
};

/**
 * 引用的身份键与去重规则见 `shared/refKey.ts`（**独立小模块**，非本文件）。
 *
 * 不放本文件的理由：webview 需**值导入**这两个函数（不是 type），若放本协议文件
 * 会把千行级协议文件的运行时常量一并打进 webview bundle；独立模块零依赖、体积可控。
 */

/**
 * 侧栏形态（`self` = 自助会话列表 + 对话；`assistant` = 助手形态）
 *
 * 形态是**界面的一个维度**，不是会话属性：它只决定输入区长什么样、切换入口指向哪，
 * 不描述任何会话的身份（会话身份仍是 `SessionMode`）。
 * 形态不落盘（重启一律回 `self`），与 `SessionMode` 的「不持久」同源纪律。
 */
export type UiForm = 'self' | 'assistant';

// ─── 远程控制（设置面板 remote 页）──────────────────────────────────────
// 权限档的唯一类型定义：宿主设备表（`extension/host/remote/remoteDevices.ts`）直接复用
// 本类型，不另写一份字面量联合——档位一旦有两份定义，改一处就会与桥的 `tierOf` 漂移。

/** 远程设备权限档（§5.9：只读 / 可发 / 可答；配对默认只读） */
export type RemoteDeviceTier = 'observe' | 'send' | 'approve';

/** 已配对设备（设备表一行的 wire 形态；不含任何密钥材料） */
export interface RemoteDeviceDto {
  /** 设备证书 DER 的 SHA-256（全大写 hex；授权判据的唯一身份） */
  fingerprint: string;
  /** 指纹短码（仅展示，不参与判据；可能为空串） */
  shortFp: string;
  /** 手机在 hello 里声明的展示名 */
  name: string;
  /** 当前权限档 */
  tier: RemoteDeviceTier;
  /** 首次配对时刻（epoch ms） */
  pairedAt: number;
  /**
   * 此刻是否有在线连接（真源 = 桥的已认证连接，不是设备表）
   *
   * 「已配对」与「已连接」是两个事实：拔网 / 关 App 后设备仍配对但不在线，
   * 页面必须能区分，不能把设备表的一行读成「正在使用中」。
   */
  online: boolean;
}

/** 审计尾的一行（只取展示所需字段；`at` 由审计日志统一盖戳） */
export interface RemoteAuditTailDto {
  /** 事件时刻（epoch ms） */
  at: number;
  /** 事件名（如 `device_paired` / `pairing_rejected`） */
  event: string;
  /** 补充说明（拒绝原因、档位变更等） */
  detail?: string;
}

/**
 * 远程桥当前运行时模式
 *
 * `off` = 未监听；`loopback` = 开发回环；`lan` = 局域网；
 * `tunnel` = 隧道档（回环监听 + 用户自接隧道，复用 LAN 安全接线，§19.3 profile 4）。
 */
export type RemoteBridgeModeDto = 'off' | 'loopback' | 'lan' | 'tunnel';

/**
 * 远程控制页的状态快照（E→W 唯一推送形态）
 *
 * 真源分工：`mode/port` 来自桥启动登记（loopback 也有），
 * `address/pcShortFp/pairing/devices` 只在 LAN 句柄存在时才有值。
 * 未启动时字段缺省 = 如实表达「没有」，不填占位值。
 */
export interface RemoteSettingsStatus {
  /** 当前桥模式 */
  mode: RemoteBridgeModeDto;
  /**
   * 远程控制是否「应处于开启」（运行中，或用户已持久开启但监听失败）
   *
   * 开关文案与翻转方向都读它：只看 `mode` 会把「已开启但端口被占用」显示成未开启（假态）。
   */
  enabled: boolean;
  /** 监听端口（`mode !== 'off'` 时有值） */
  port?: number;
  /**
   * 已保存的 LAN 监听端口（未配置时 = 推荐端口 47831）
   *
   * 页面输入框回显读它；运行中时与 `port` 同值（改端口会立即重启到新端口）。
   */
  configuredListenPort?: number;
  /** 上次启动监听失败的原因（有值 = 已开启但没监听上；UI 必须如实显示，不得渲染成「已关闭」） */
  listenError?: string;
  /** 主局域网地址（仅 LAN；回环档固定 127.0.0.1 不入本字段） */
  address?: string;
  /**
   * 用户配置的对外地址（规范化后的 `host` 或 `host:port`；未配置时缺省）
   *
   * 配对串的 h / p 以此为准，回落本机 LAN 地址。输入框回显也读本字段——
   * 页面不持有第二份配置真值。顶层消息类型不变（DTO 字段扩展）。
   */
  publicAddress?: string;
  /** PC 身份短指纹（仅 LAN；配对时与手机核对） */
  pcShortFp?: string;
  /** 当前有效配对口令（仅 LAN；没有有效口令时缺省） */
  pairingCode?: string;
  /** 配对口令过期时刻（epoch ms） */
  pairingExpiresAt?: number;
  /**
   * 配对连接串（v2；含地址 + 服务端证书 DER + 一次性口令 + 一次性客户端身份）
   *
   * 只在「监听中 + 地址可用 + 口令未过期」时下发；含口令与客户端私钥 ⇒
   * **禁止**写入日志 / 审计，只允许用户主动复制。
   */
  pairingLink?: string;
  /** 已配对设备（LAN 未启动时为空数组） */
  devices: RemoteDeviceDto[];
  /**
   * 配对失败封禁概况（限流器内存态；缺省 = 没有封禁）
   *
   * 手机连不上时用户第一眼要能看到「是被封了还是没配对」：只写审计日志不够，
   * 日志要展开面板才看得到。重新生成配对码会立即清空（宿主侧唯一解除点）。
   */
  pairingBlocked?: {
    /** 当前处于封禁的来源数 */
    count: number;
    /** 最近一个来源的解封剩余毫秒 */
    retryAfterMs: number;
  };
  /** 审计尾（最新在后；文件不存在 = 空数组） */
  audit: RemoteAuditTailDto[];
  /** 审计读取失败原因（显式降级：不把「读不到」伪装成「没有记录」） */
  auditError?: string;
}

/**
 * 远程控制页可执行的动作（W→E）
 *
 * 与 `RemoteSettingsStatus` 共用 `remote_settings` 这一个 type 字面量
 * （同 `general_setting` 的上下行同名先例）：方向由「谁发」隐含，
 * 载荷形状不同、不会混淆。高风险动作（改「可答」/ 撤销）的确认与审计在宿主侧复用
 * 命令层同一函数（`applyDeviceAction`），webview 不做二次确认。
 */
export type RemoteActionPayload =
  | { action: 'refresh' }
  /** 启停开关：只上报意图，宿主读运行时真值决定开或关（webview 不持有第二份状态） */
  | { action: 'toggle' }
  | { action: 'regenerate' }
  /**
   * 设置配对串的对外地址（DDNS 域名 / 隧道域名，可带对外端口）
   *
   * 只上报原文，host 校验与规范化在宿主单点完成；写坏值会被拒绝并回推旧真值。
   * 复用同一条远程设置消息的动作分流，不新增顶层通道。
   */
  | { action: 'set_public_address'; address: string }
  /**
   * 设置 LAN 监听端口（内网端口；与对外地址的「外网端口」是两个概念）
   *
   * 只上报原文，1024–65535 整数校验在宿主单点完成；运行中保存会「停 → 起」立即生效，
   * 端口占用等失败由宿主如实回报（不静默回落随机端口）。
   */
  | { action: 'set_listen_port'; port: string }
  /** 复制配对连接串到系统剪贴板（口令敏感，只走用户主动复制，不回显到通知） */
  | { action: 'copy_pairing' }
  | { action: 'set_tier'; fingerprint: string; tier: RemoteDeviceTier }
  | { action: 'revoke'; fingerprint: string };

/**
 * 角色权限页动作（W→E · 设置 → 角色权限 · S1b）
 *
 * 与下行 `role_permissions` 快照共用同一个 type 字面量（`remote_settings` 先例）：方向由发送方
 * 隐含。本页只写挂载表（`memora.mounts`），不写 MCP 配置（连接与审批档位归 MCP 设置页）。
 */
export type RolePermissionsActionPayload =
  /** 切换某角色对某池内物件的挂载（server / 用户级技能）；skill 的空集由宿主写空集哨兵 */
  | { action: 'toggle'; rolePack: string; kind: 'server' | 'skill'; ref: string; mounted: boolean }
  /** 清理悬空挂载记录（角色包已删 / server 或技能已不在池内） */
  | { action: 'cleanup' };

/** 角色权限页：单个角色行（宿主已按内核 resolveMounts 折算成展示态，webview 不重算挂载规则） */
export interface RolePermissionsRoleDto {
  name: string;
  displayName: string;
  source: 'builtin' | 'user' | 'project';
  /** 只读角色包（strategy.act.toolReadonly === 'readonly'）；挂载照常可写，但只读角色仍只能用只读工具 */
  readOnly: boolean;
  /** 显式挂载的 server 名（无记录 = 空） */
  mountedServers: readonly string[];
  /** 技能挂载态：defaultAll = 无显式 skill 记录（默认全挂）；explicit = 有显式记录（含空集哨兵） */
  skillMount: 'defaultAll' | 'explicit';
  /** 显式挂载的技能名（skillMount = 'defaultAll' 时为空，展示态由 webview 取全池勾选） */
  mountedSkills: readonly string[];
}

/** 角色权限页：池内 MCP server（连接态只作标签，连接细节归 MCP 设置页） */
export interface RolePermissionsServerDto {
  name: string;
  connected: boolean;
}

/** 角色权限页：池内用户级技能（仅 layer='user'；内置 / 项目 / 角色包内嵌技能不进池） */
export interface RolePermissionsSkillDto {
  name: string;
  displayName: string;
  disabled: boolean;
  /**
   * 池内用户级技能被更高优先级同名技能覆盖（当前只有 `'project'`：项目级覆盖用户级）
   *
   * 该技能仍在用户级池里（挂载记录不悬空、可勾选/取消）；覆盖后实际生效的是项目级那份，
   * 挂载过滤只在用户级那份上生效（§5.6 已知副作用，UI 须显示覆盖来源、不承诺关掉就消失）。
   */
  overriddenBy?: 'project';
}

/** 角色权限页：悬空挂载记录（标灰展示 + 一键清理；读时派生，不自动删） */
export interface RolePermissionsDanglingDto {
  rolePack: string;
  kind: 'server' | 'skill';
  ref: string;
  reason: 'missingRole' | 'missingServer' | 'missingSkill';
}

/** 角色权限页快照（下行 `role_permissions`；ready / 写后 / 配置变更后推送） */
export interface RolePermissionsSnapshotDto {
  roles: readonly RolePermissionsRoleDto[];
  servers: readonly RolePermissionsServerDto[];
  skills: readonly RolePermissionsSkillDto[];
  dangling: readonly RolePermissionsDanglingDto[];
  /** 当前激活角色包名（无激活 = null；只用于提示「当前角色」，不决定可写范围） */
  activeRolePack: string | null;
}

/**
 * 会话授权动作（W→E · 输入区轻入口 · S2）
 *
 * 与下行 `session_grant` 快照共用同一个 type 字面量。会话授权只存在宿主内存、随会话销毁，
 * 不落盘（不改挂载表、不改角色包 manifest）；粒度 = server。只穿透工具暴露面（来源 a），
 * 不穿透执行面（只读闸 / 确认档 / deny / 组面）。
 */
export type SessionGrantActionPayload =
  /** 拉取当前快照（输入区面板打开时发；ready / 变更后宿主也会主动推） */
  | { action: 'refresh' }
  /** 勾选 / 取消：granted=true 为本会话临时放行该 server；false 即撤销 */
  | { action: 'toggle'; server: string; granted: boolean };

/** 会话授权下行快照（`session_grant` · E→W） */
export interface SessionGrantStateDto {
  /** 本会话已授权的 server 名（常驻 pill 的数据源；空 = 无 pill） */
  granted: readonly string[];
  /** 池内已连接、但当前角色未挂载的 server（可直接勾选授权，§8.2） */
  candidates: readonly string[];
  /**
   * 池内未挂载、当前未连接但**可拉起**（有效配置且未在运行；`invalid` 非法配置不列）的
   * server（§5.4）：勾选先弹确认，确认后才启用配置并触发热更，拉起成功才写入授权
   */
  disconnected: readonly string[];
}

export type WebviewToExtensionMessage =
  /** Webview 脚本已就绪（监听器已注册），extension 可安全回放会话/推送数据 */
  | { type: 'ready' }
  /**
   * 存活应答（W→E · 对宿主 `webview_liveness` ping 的回声，WEBVIEW-RENDER-STALL-1）
   *
   * 语义只有一条：**这条消息被 webview 的脚本真的读到并处理了**。因此它能切开三种「面板
   * 一帧都不上屏」的成因——投递没到（webview 已销毁 / 旧实例）、投递到了但脚本挂起
   * （长任务卡死）、脚本活着但消息链断了。宿主据此判定「下行是否还有消费端」。
   *
   * 为什么必须由 webview 侧回、宿主侧不能自证：`postMessage` 的 thenable 只说明
   * 「宿主把消息交给了 webview 宿主进程」，**不代表页面脚本收到了它**。
   *
   * 与 E→W 那条**同名共用一条通道**（`general_setting` 先例：方向由发送方隐含，`phase`
   * 分流）：一次探针一问一答属同一语义，拆成两个 type 只是为了区分方向就是把一条通道
   * 记成两条（协议通道计数守卫按 type 字面量计）。
   */
  | { type: 'webview_liveness'; phase: 'pong'; seq: number }
  /**
   * 面板自检回报（W→E · 对下行 `webview_selfcheck` 指令的应答，WEBVIEW-RENDER-STALL-1 取证面）
   *
   * 语义 = **这个文档自报身份与消费记录**。四组字段回答四个不同的问题：
   *   - `timeOrigin`（文档创建时刻）↔ 宿主记下的发送时刻：**小** ⇒ 页面是旧文档、自愈没有
   *     真的换掉它（这正是「卡死 45 s 宿主判死并 rebuild、文档没换」的硬证据）；
   *   - `blockedMs`（实测阻塞时长）：指令里的 `blockMs` 是要求，这一格才是真的挡住了多久；
   *   - `pingCount` / `lastPingSeq`：探针是否真到过这个文档（不必再开 devtools 才看得见）；
   *   - `noticeCount` / `lastNotice`：这个文档收到过哪些提示——「已自动重载」这类说明
   *     到底有没有到达页面，由页面自述，不由宿主断言。
   *
   * 为什么用自检而不是读日志/查 devtools：`Developer: Open Webview Developer Tools` 是真机
   * 上时好时坏的通道（2026-12-22 连续两次打不开），而这条回报是**脚本自己算出来的数**，
   * 宿主只负责把它写进 `remote-audit.log`。
   */
  | {
      type: 'webview_selfcheck';
      phase: 'report';
      /** 对号用的序号（宿主指令里给的那个） */
      seq: number;
      /** 指令要求阻塞的毫秒数（回显，便于对照） */
      blockMs: number;
      /** 实测阻塞毫秒数（受控忙等，不是 sleep） */
      blockedMs: number;
      /** 本页面的 `performance.timeOrigin`（epoch ms）：文档身份，换文档必变 */
      timeOrigin: number;
      /** 回报时刻的 `performance.now()`（毫秒）：文档已活了多久 */
      uptimeMs: number;
      /** 本页面收到的存活探针条数 */
      pingCount: number;
      /** 本页面最后收到的探针序号（0 = 一条都没收到） */
      lastPingSeq: number;
      /** 本页面收到的 notice 条数 */
      noticeCount: number;
      /** 本页面最后收到的 notice 文本（截断到 120 字符；null = 没收到过） */
      lastNotice: string | null;
    }
  /**
   * 引用 chip 点击 → 宿主在编辑器打开并定位（W→E）
   *
   * 引用是指针，**点指针就该跳过去看**——用户由此确认「我到底加了哪几行」：
   * 文件（无论有无行区间）= 打开 + reveal，有区间再加选中高亮（用户直接看到是哪几行）；
   * 目录 = 资源管理器露出（目录没有「打开成文档」的概念）。
   * 定位细节（1-based → 0-based 逆转换）归宿主单点，webview 只上报意图。
   */
  | { type: 'open_ref'; ref: ChatRef }
  /**
   * 输入框键入 @ → 宿主开文件 QuickPick（W→E，HOST-CTX-1）
   *
   * 语义 =「挂引用的快捷入口」：宿主开多选 QuickPick（列表真源 = findFiles，首根
   * fail-closed），选中后经 addRef（source='mention'）回推挂 chip，**零内容注入**。
   * webview 只上报意图、不传过滤词（QuickPick 自带模糊过滤）；取消即无后续（@ 留在正文）。
   */
  | { type: 'mention_open' }
  /**
   * 开关「附加当前打开文件」（W→E）——当前文件 chip 上的 ✕ / 关闭态点击
   *
   * 语义 = **本会话**是否把活动文件作为上下文带上（`enabled:false` 连指针都不挂）。
   * 开关状态归宿主（注入判据的唯一持有者），webview 只上报意图；宿主改态后回推
   * `active_file` 投影，chip 以回推为准（不回显式确认，单通道）。
   * 会话级而非持久设置：重开面板即复位为开——不留「关掉后找不到再启用入口」的死角。
   */
  | { type: 'set_active_file_attach'; enabled: boolean }
  /**
   * webview 运行时诊断上报（错误边界的唯一上行出口）
   *
   * 由 installWebviewErrorBoundary（chatViewMain / settingsViewMain 各装配一次）捕获
   * 未处理异常（error / unhandledrejection）时 post：webview console 只进开发者工具，
   * 用户报障时拿不到，故经本通道落宿主日志留痕。同帧的界面呈现（错误卡片）由 webview
   * 就地渲染，本通道只负责留痕，**不驱动任何 UI 状态**（chat / settings 两面板路由
   * 分支各消费自己 webview 的上报，均仅 console.warn）。
   */
  | { type: 'host_diag'; source: string; message: string; stack?: string }
  /**
   * 图片采集落盘（W→E · 采集即写盘，IMG-2 Q1 定案）
   *
   * 时机 = 采集完成即发（粘贴 / 文件选择框产出字节后立刻发），**不等发送**：面板
   * `retainContextWhenHidden=false`（真机实测：隐藏侧栏再唤回 chip 全丢），字节不落盘
   * 就会随 webview 上下文销毁蒸发——这是 Q1 反转「发送时才交付」的实测依据
   * （论证见 `docs/边界-图片采集UI-VSCode能力边界-20261028.md` §7 第 7 条）。
   *
   * 通道走治理评估扩位 +2 而非嫁接（拍板 = 台账 IMG-2 第 6 子块：全量清单无现成图片载体，
   * 硬塞既有通道 = 第二消费面语义扭曲）。
   *
   * 载荷 = 字节 + **提案值**（sha/mime/宽高由采集侧算出，供 chip 即时渲染与去重粗筛）；
   * 真相在宿主落盘点复算（sha256 单一生产点 = extension），回执 `image_ingest_result`
   * 带真相 `ImageRef` 换真。字节只能 base64 过通道——
   * `File`/`Blob` 非 JSON 可序列化，官方明文不可投递（边界文档 §2 B1/B2）。
   */
  | {
      type: 'image_ingest';
      /** 图片字节的 base64 编码（JSON 可序列化的唯一字节形态） */
      base64: string;
      /**
       * 展示名（D29）：`image_ingest` 只有两种来源——`paste` 置空按 sha256 派生，
       * `drop-file` 用 `file.name`；文件选择框与资源管理器拖入走 `image_pick_request`，
       * 名称由宿主按 `basename` 产出；真相仍在宿主落盘点复算。
       */
      name: string;
      /** MIME 提案（magic bytes 嗅探产出，禁用 `file.type` 声明值——方案 D18） */
      mime: string;
      /** 像素宽提案（同上，嗅探产出） */
      width: number;
      /** 像素高提案 */
      height: number;
      /** sha256 提案（chip 去重粗筛；落盘真值由宿主复算，不一致以回执 `ref` 为准） */
      sha256: string;
    }
  /**
   * 请求宿主摄取图片（W→E · Q3 文件选择框，IMG-2 第 6 子块拍板路径④）
   *
   * 为什么必须由宿主读盘：`showOpenDialog` 与工作区文件字节都只有扩展宿主拿得到
   * （webview 无此 API、`localResourceRoots` 只放行自身脚本），这是资源管理器拖入
   * 被平台边界判死（外部拖入事件止于 workbench 层，webview iframe 零事件）之后
   * **不依赖平台 Drag&Drop 的图片入口**。
   *
   * 触发入口汇于同一执行面：webview 上传按钮（当前 Provider 已声明视觉能力时）、
   * `memora.attachImage` 命令、资源管理器拖入的 URI 报送（IMG-13）与右键「添加到对话」
   * 命中的真图（IMG-12）。按钮在**未声明**视觉能力时不发本消息（点击跳设置开启）；
   * 拖入 / 右键路径刻意**不预判能力位**（第二份判据违反单点，交内核一级门禁 fail-closed）。
   *
   * `paths` 缺省 = 开原生文件选择框拾取；携带 = 已知绝对路径直入摄取（拖入 URI 由宿主
   * `Uri.parse` 换算 fsPath，非 `file:` 方案已在 webview 过滤）。拾取的文件由宿主
   * 读盘 → 校验 → 落盘，逐张经 `image_picked` 回执（一次可多选，回执多条；取消选择
   * 不回执——「没有发生任何事」不需要事件）。
   */
  | { type: 'image_pick_request'; paths?: string[] }
  /**
   * 输入统一入口
   *
   * 宿主与 webview 同仓发布、同步切换，无过渡兼容窗：不保留已收口的旧消息类型
   * （留着即死代码）。
   * 宿主侧 handleInput 按当前 turn 相位（turn_update.state）单一路由（见 WebviewInputKind 注释）。
   *
   * 错位语义（单一判据）：answer 仅 waiting(ask) 相位生效，resume 仅 waiting(pause) 相位
   * 生效；相位不符（如迟到回答）丢弃——对用户静默，宿主落日志留痕（扩展宿主日志可查）。
   */
  | {
      type: 'input';
      kind: WebviewInputKind;
      text?: string;
      answers?: string[];
      skillName?: string;
      /**
       * 技能是否钉住（会话级锁）——`skillName` 的伴随标记
       *
       * 缺省 = 未钉住（选中即用、发完即清，与引用对齐）。`kind='pin'` 时它是落盘真值；
       * `kind='send'` 时宿主用它把「草稿期已锁」的清单补落进新会话元数据（草稿态无会话可写）。
       */
      skillPinned?: boolean;
      refs?: ChatRef[];
      /**
       * 本轮挂载的**会话引用**（指针，不携原始对话；见 {@link SessionRef}）
       *
       * 与 `refs` 并列而非合并：文件引用与会话引用的载体、读取工具、失效判据均不同源。
       * 宿主在发送前校验 sid 仍存在，缺失项**不喂死指针**（剔除并给可见警告）。
       * 无钉住语义：发送后 webview 即清空，宿主不落盘。
       */
      sessionRefs?: SessionRef[];
      /**
       * 本轮挂载的**注入型**上下文来源（HOST-CTX-4 ④：挂载只记通道标记）
       *
       * 与 `refs` 的关键差别：引用挂载即定值（路径 / 行号点下那刻就定了），注入类是
       * **瞬态数据**——挂载时**不取数**，宿主收到本字段后在**发送时刻**才去采集
       * （`getDiagnostics()` / 未来的 diff、终端），保证模型看到的是最新的一份。
       * 宿主不持有注入态（无第二真理源），组合态归 webview，本字段只作「本轮要哪些」的声明。
       *
       * `Exclude<…,'active-file'>`：活动文件是宿主自动附加（CTX-3），不是用户挂载项。
       */
      injections?: Exclude<InjectionSource, 'active-file'>[];
      /**
       * 本轮图片附件（IMG-2 发送交付面）：**只接受已落盘的真相** `ImageRef`，即
       * `image_ingest_result.status='ok'` 换真后的 `ref`——禁止把上行提案值直接塞进来，
       * 那等于让未复算的 mime / sha 进模型上下文（提案值只服务 chip 渲染与去重粗筛）。
       *
       * 与 `refs` 的分野：`refs` 是**指针**（路径 + 行号，模型按需 read_file）；图片是
       * **内容**（随轮落盘进 `RoundMessage.attachments`、参与 token 计量）。故两者不可合并。
       */
      attachments?: ImageRef[];
      /**
       * 重新生成锚点（仅 `kind: 'regenerate'` 携带）：目标轮 `Round.id`。
       *
       * 与 `delete_turn.roundId` 同锚同截断面——**轮身份只认 roundId，不认时间戳**：
       * ts 是 Round 的投影（一次落盘时刻），同一毫秒可撞、中断轮更无 assistant ts 可锚，
       * 以 ts 反推轮次只能靠时间窗猜测（历史事故 DELETE-ANCHOR-1：相邻两个中断轮删错轮）。
       * 重发文本由宿主从截断起点 Round 取 user 原文（store 真源），webview 不传文本。
       */
      roundId?: string;
    }
  /**
   * 导航到设置面板的指定选项卡（对话面板空态引导按钮 / 角色徽章点击触发）
   *
   * 由对话面板两处导航触发：空态「去配置模型」→ 大模型选项卡；输入区下方当前角色徽章 →
   * 角色选项卡。host 只做一次转发：`executeCommand('memora.openSettings', tab)`——
   * 打开逻辑（先缓存待切页再打开 + ready 补发 {@link settings_switch_tab}）在命令实现里单点。
   * ⚠️ 本消息**只负责导航**：切换执行仍走各视图既有单路径（如角色视图「设为当前」→
   * roles_set_active → agent.switchRolePack），对话侧不新增切换逻辑（零并行推送路径）。
   * **tab 取全集 `SettingsTab`**（2026-10-26 放宽，原为 `Extract<…,'config'|'roles'>`）：
   * 收窄的前提是「其余选项卡无导航入口」，而 `memora.openSettings(tab)` 已使所有选项卡皆可达
   * （集合真源 = `SettingsTab`，见 `shared/settingsTabs.ts`）⇒ 收窄反而要求每加一页就新增
   * 一条命令与映射，把这份债固化进协议。
   * 放宽不新增消息类型（protocolGuard 计数不变），只放宽字面量取值面。
   * 2026-10-24 协议治理：原 open_config / open_roles 两条同构通道合并为一条。
   *
   * `addProvider`（2026-11-26 MODEL-PICKER-ADD-1）：可选标记，仅 `tab:'config'` 有意义——
   * 落页后顺带展开「新增 API」弹窗（模型选择器「添加模型」入口）。仍是导航意图，
   * 弹窗展开复用设置页既有 `#btnAdd`，不在协议里搬表单数据；不传 = 只切页（既有行为不变）。
   */
  | { type: 'open_settings_tab'; tab: SettingsTab; addProvider?: true }
  /**
   * 打开 VS Code 原生设置中的指定配置项（设置面板「在设置中调整」按钮触发）
   *
   * 只负责导航：配置的读写真源仍是 VS Code settings（webview 不复制第二套读写 UI，
   * 否则键名 / 默认值 / scope 各存一份，改一处漏一处）。key 必须是本扩展
   * package.json 声明过的配置键（如 `memora.showMetrics`）；宿主用
   * `workbench.action.openSettings` 带键名打开，输入框 / 校验 / scope 提示由 VS Code 提供。
   */
  | { type: 'open_setting'; key: string }
  /**
   * 新建会话（标题条「＋」按钮触发）
   *
   * 由标题条新建按钮触发，host 调 newSessionFromCommand 生成唯一会话名并切入空会话；
   * 旧会话随之归档进历史记录（可经 session_list 弹窗加载回来或删除）。
   */
  | { type: 'new_session' }
  /**
   * 分叉当前会话（AI 回答底部「分叉」按钮触发）
   *
   * webview 从目标消息 dataset.roundId 携带本轮 id；host 调 agent.forkSession() 将当前对话
   * 复制为新分支会话并切入，UI 回放新分支；无 roundId 时回退当前会话最后一个 round（兜底）。
   * 当前会话为空或对话繁忙时内核会拒绝并通知（host 兜底提示）。记忆索引全局共享，
   * fork 仅分叉对话历史不隔离记忆空间。
   */
  | { type: 'fork_session'; roundId?: string }
  /**
   * 请求历史会话列表（标题条「历史」按钮触发）
   *
   * host 返回 session_list_data（非当前会话，按 updatedAt 降序），webview 渲染模态浮层。
   */
  | { type: 'session_list' }
  /**
   * 加载指定历史会话（历史浮层点击条目触发）：host 调 switchToSession 切入并回放
   *
   * roundId 可选 = 助手对话 turn 卡的身份锚（DISPATCH-CARD-TURN-1）；text 可选 = 该卡的
   * 派活原文（DISPATCH-CARD-LOCATE-1）——跨会话定位只认 text（助手轮 roundId 在目标
   * 会话里不存在，拿它定位必然落空）。两者都缺省保持「打开会话看最新 turn」的既有语义
   * （工作台 `Go to this session` / 历史浮层）。
   */
  | { type: 'switch_session'; sessionId: string; roundId?: string; text?: string }
  /**
   * 删除指定历史会话（历史浮层条目垃圾桶触发）：host 侧确认不可恢复后删除该会话记录
   *
   * 当前会话不进历史记录，故正常不会删除到当前会话；
   * host 侧对目标是当前会话做保护（拒绝 + 提示）。
   *
   * 留存区条目走**同一条**删除链路（留存只是显示分组，不是数据状态），
   * 故不另设「彻底删除」消息——删掉谁都是删掉它，标记随会话一并清理。
   */
  | { type: 'delete_session'; sessionId: string }
  /**
   * 把会话移入留存区（历史浮层「移入留存」按钮触发）
   *
   * **只改显示分组，不动任何数据**：Round 文件原地不动、引用计数不减、会话内容一字不变，
   * 与「删除」是两种完全不同强度的动作（删除 = 物理删 Round + 摘要软删进回收站；
   * 移入留存 = 什么都没删）。立项目的：会话原文是摘要记忆的溯源原文，值得保留但不该污染近期列表。
   */
  | { type: 'archive_session'; sessionId: string }
  /**
   * 把会话移回会话记录列表（留存区条目「移回」按钮触发）
   *
   * `archive_session` 的逆操作，同样只改显示分组。不涉及数据恢复——数据从头到尾没动过。
   */
  | { type: 'restore_session'; sessionId: string }
  /**
   * 重命名当前会话（标题条改名笔触发）：host 弹 InputBox 输入新标题写入元数据
   */
  | { type: 'rename_request' }
  /**
   * 删除单个问答闭环（truncate-from-turn）
   *
   * 由轮容器底栏 / 右键菜单的「删除」触发，携带该轮 `Round.id` 作锚点（**身份而非时间**：
   * 宿主以 `roundIds` 序 `indexOf` 精确定位，不做时间窗猜测）。host 调
   * sessionStore.truncateFrom 删除【该问答及其之后所有】轮，随后 replaySession
   * 重放会话（保证剩余上下文自洽）。需 host 侧确认不可恢复后执行。
   * 锚未命中（轮已被别处删除 / 陈旧 DOM）⇒ 什么都不删，如实回「删除失败」。
   */
  | { type: 'delete_turn'; roundId: string }
  /** Chat Panel 切换激活 Provider（底部模型下拉框） */
  | { type: 'chat_set_provider'; name: string }
  /**
   * 角色管理面板设置角色（**一个通道、两种作用域**；`scope` 缺省 = `session`）
   *
   * - `scope: 'session'`（缺省，兼容既有消息）：切换**当前会话**的激活角色。由「设为当前」
   *   触发，host 调 agent.switchRolePack(name)（内核单一切换入口：activate + emit
   *   rolePackSwitched + 刷新 loop 前缀），成功后把名字写回**该会话的文件**
   *   （`SessionMeta.activeRolePackName`，切换写 / 装配读）。各视图刷新统一由
   *   rolePackSwitched 事件驱动（设置→loadRoles，对话→chat_role_pack），无并行推送路径。
   * - `scope: 'default'`：设置 / 取消「新建会话默认角色包」（用户级配置
   *   `memora.defaultRolePack`），**不碰任何会话的 meta**，只影响此后新建会话
   *   （名字在建会话时快照进 meta，改默认不追溯老会话）；`name` 空串 = 取消默认。
   *
   * 为什么不单开 `roles_set_default`：协议消息类型计数守卫已到治理阈值
   * （protocolGuard.test.ts），两者差异只是「写到哪一层」——用显式 `scope` 字段表达，
   * 比新增 op 更小；字段名标出作用域，不构成两个层面的措辞折叠。
   */
  | { type: 'roles_set_active'; name: string; scope?: 'session' | 'default' }
  /**
   * 角色 handoff：将指定角色包带入对话
   *
   * 由角色管理视图的「带入对话」触发：host 复用 activateRole 切换激活角色包（与
   * roles_set_active 同路径），随后聚焦对话视图（memora.chat.focus）。单 Agent 模型下
   * 上下文由共享记忆（round-summary）承载，角色切换即完成"上下文传递"，无需额外搬运。
   */
  | { type: 'roles_handoff'; name: string }
  /**
   * 保存角色包组（会议名单）：组长 + 组员名单。
   *
   * 由角色管理视图的小组管理触发。host 校验后（组长唯一 / 名单非空 / 引用存在）持久化
   * 用户级 globalState（ROLE_PACK_TEAMS_KEY）+ 热更新 agent.rolePackManager.setRolePackTeams。
   * 组 = 组长角色包的会议名单（非选择对象）；组员仅作小组会议参与者，不用于日常。
   */
  | { type: 'roles_team_save'; leader: string; members: string[] }
  /** 删除角色包组（会议名单）：host 持久化移除 + 热更新内核组数据。 */
  | { type: 'roles_team_delete'; leader: string }
  /**
   * 打开用户角色包目录：host 调用 VS Code 命令在系统文件
   * 管理器中显示用户角色包目录（globalStorageUri/role-packs/），便于用户放置自定义角色包。
   */
  | { type: 'roles_open_dir' }
  /**
   * 重扫项目与用户角色包目录（角色视图「刷新」按钮触发）
   *
   * host 调 rolePackManager.resyncUserPacks(userRolePacksDir)：摘除旧运行时注入项 →
   * 重新扫描注入（新增 / 改名 / 内容修改生效，已删包摘除，激活悬空走兜底单链）。
   * 完成后回发 notice（新增 / 移除 / 激活回退；同名留存不计数）+ 刷新 roles_loaded。
   */
  | { type: 'roles_refresh' }
  /**
   * 导入 .zip 资产（技能区 / 角色包区「导入」按钮触发）
   *
   * host 统一执行 `memora.importAsset` 命令（与命令面板共用同一处理器）：
   * 开文件框 → 选用户级/项目级 → 校验流水线 → 落盘 → 重扫 → 回推列表。
   * 本消息不带参数：技能 / 角色包由压缩包内容识别 ⇒ 两个按钮共用**同一条通道**
   * （不为「哪个区点的」新增通道：入口差异只是 UI 位置，不含语义差异）。
   */
  | { type: 'import_asset_zip' }
  /**
   * 请求角色包键面配置详情（角色卡「查看配置」弹窗打开时触发）
   *
   * host 读 manifest 原文 strategy 段回发 roles_detail_data。初值真源 = **原文**：
   * 禁读装配值 rpm.get().strategy（那是合并默认值后的完整策略，回填保存会把默认值固化成显式声明）。
   */
  | { type: 'roles_detail'; name: string }
  /**
   * 保存角色包策略键配置（详情弹窗编辑模式保存触发）
   *
   * host 侧按序执行：内置包真拒绝（直接发本消息也必须被拒，不依赖 webview 隐藏按钮）
   * → 全量保真写回（读原文只换 strategy 段，skills/capabilities 等原样保留）
   * → validateManifestText 校验（失败不写盘）→ 写盘 → rpm.reload()（装配缓存失效防线）
   * → 回发 roles_detail_data + 刷新 roles_loaded。
   * strategy 为表单收集结果：仅含填写的键（空格子 = 不写入该键，保持「未声明」语义）。
   */
  | { type: 'roles_save'; name: string; strategy: Record<string, Record<string, unknown>> }
  /**
   * 停止生成：用户主动中断当前流式输出（mvp-scope 打断能力）
   *
   * 由 webview 停止按钮触发，host 调用 AbortController.abort() 中断进行中的
   * chat() / resumeExecution() 流；流中断后 host 发送 interrupted 通知 webview。
   * 可安全重复发送（无进行中流时 no-op）。
   */
  | { type: 'stop' }
  /**
   * 暂停生成：用户暂停当前 Agent 执行（暂停/恢复）
   *
   * 由 webview 暂停按钮触发，host 调 agent.requestPause()（step 边界软暂停），
   * 发送 status:'paused' 通知 webview。
   */
  | { type: 'pause' }
  /**
   * 清空 interject 队列（thinking 态待发送补充区的清空按钮）
   *
   * 由 webview 待发送区触发，宿主调 agent.clearPendingInterjections() 清内核队列，
   * 经 syncPendingQueue → postTurnUpdate() 投影空 pendingQueue。
   */
  | { type: 'clear_pending_queue' }
  /**
   * 删除单条 interject（待发送区每条的独立删除按钮）
   *
   * 由 webview 待发送区某条补充的 × 按钮触发：宿主先用 getPendingInterjections() 取被删条目
   * （丢弃信号需要它的文本），再调 agent.removePendingInterject(index) 从内核队列删除
   * （越界 / 负数由内核静默 no-op 并返回 false），成功后发丢弃信号，最后经 syncPendingQueue
   * → postTurnUpdate() 投影更新后的 pendingQueue。
   */
  | { type: 'remove_pending_item'; index: number }
  /**
   * 默认档排队区操作（排队开新轮的输入项撤回 / 补充到本轮 / 清空）
   *
   * 与上方 `remove_pending_item` / `clear_pending_queue` **刻意分开**：那两条编辑的是
   * 内核 interject 队列（写当前轮），本条编辑宿主会话级排队队列（等收场开新轮）——
   * 合并即把「删补充」与「撤排队」两套语义揉进一条通道（方案 F6）。
   * 用 `action` 分流（撤回 / 补充 / 清空）而非各开一条 type，复用 `general_setting` 先例，
   * 协议治理只 +1 条通道。webview 投影自带 text，撤回后由 webview 乐观回填输入框，
   * 宿主回推 `turn_update.queuedInputs` 新快照确认。
   *
   * `supplement` = 「这条不等收场了，现在写进当前轮」：宿主取该条交给 `sendInput`，
   * 由它按相位自行路由（streaming → interject 插话 / pause → 续跑）；**成功才移出队列**，
   * 失败保留该条并告警（同出队纪律）。它是原 `kind:'supplement'` 唯一存续的入口。
   */
  | { type: 'queued_input'; action: 'remove'; index: number }
  | { type: 'queued_input'; action: 'supplement'; index: number }
  | { type: 'queued_input'; action: 'clear' }
  // ─── 大模型配置面板消息 ───
  /** 请求加载 Provider 列表 */
  | { type: 'cfg_load' }
  /** 保存（新增/编辑）一个 Provider */
  | { type: 'cfg_save'; config: LlmProviderConfig; isEditing: boolean }
  /** 删除一个 Provider */
  | { type: 'cfg_delete'; name: string }
  /** 设为当前激活 Provider */
  | { type: 'cfg_set_active'; name: string }
  /**
   * 设置后台模型 Provider（多 Provider 路由）
   *
   * 由大模型面板「后台模型」下拉触发：host 持久化后台 Provider 选择（空串 = 与实时对话
   * 相同，不清除后台任务通道），并热更新 agent.setBackgroundProvider。
   */
  | { type: 'cfg_set_background'; name: string }
  /** 测试 Provider 连接 */
  | { type: 'cfg_test'; config: LlmProviderConfig }
  // ─── 记忆管理面板消息 ───
  /**
   * 请求加载记忆列表（记忆视图打开/刷新时触发）
   *
   * host 调 MemoryInspector.list() + stats() 返回：记忆按 accessedAt 降序（最近使用优先），
   * 附带按 source 分布统计；agent.memory 未就绪时返回空列表（webview 渲染空态）。
   */
  | { type: 'memory_load' }
  /**
   * 请求搜索记忆（记忆视图搜索框触发，query 非空才发送）
   *
   * host 调 MemoryInspector.searchByKeyword(query, limit)（纯关键词检索，无向量通道），
   * 返回带 accessedAt 的命中列表。空 query 不应发送本消息（走 memory_load）。
   */
  | { type: 'memory_search'; query: string; limit?: number }
  /**
   * 请求记忆列表翻页（记忆视图分页组件「上一页/下一页」）
   *
   * host 调 MemoryInspector.list(page*pageSize) 取前 N 条后按页切片返回（accessedAt 降序稳定），
   * 应答 memory_page_result。首屏不发送本消息（memory_loaded 已带第 1 页数据）。
   */
  | { type: 'memory_page'; page: number; pageSize: number }
  // ─── 记忆治理：单条删除 / 恢复 / 回收站 ───
  /**
   * 删除单条记忆（双发送方：记忆列表「删除」按钮 / chat 命中行 ✕ 反馈）
   *
   * host 弹确认框后调 agent.memory.writeDelete(id) 软删除（进入回收站，可恢复），
   * 完成后推送 memory_deleted；后续动作**分路径**——settings 路径刷新记忆列表与
   * 治理统计，chat 路径不刷新（chat webview 自按 data-memory-id 摘行）。
   */
  | { type: 'memory_delete'; id: string }
  /**
   * 恢复单条记忆（回收站「恢复」按钮）
   *
   * host 调 agent.memory.writeRestore(id) 从回收站恢复，完成后推送 memory_restored + 刷新。
   */
  | { type: 'memory_restore'; id: string }
  /** 加载回收站列表（回收站展开时触发） */
  | { type: 'memory_recycle_load' }
  /**
   * 永久删除回收站单条记忆（回收站条目「永久删除」按钮）
   *
   * host 弹确认框后调 agent.memory.writePurge(id) 物理删除（不可恢复），
   * 完成后推送 memory_purged + 刷新回收站/列表/治理统计。
   */
  | { type: 'memory_purge'; id: string }
  /**
   * 清空回收站（回收站「清空回收站」按钮）
   *
   * host 弹确认框后遍历 listDeleted() 逐个 writePurge 物理删除全部软删记忆（不可恢复），
   * 完成后推送 memory_recycle_cleared + 刷新回收站/列表/治理统计。
   */
  | { type: 'memory_recycle_clear' }
  /**
   * 编辑记忆内容（记忆列表「编辑」按钮）
   *
   * host 经 agent.memory.getById(id) 取真实 Memory 做 read-modify-write，仅改 content
   * 并标记 isModified（人工修改），再 writeUpsert 落盘，推送 memory_edited + 刷新列表/治理。
   * 零内核改动：复用既有 writeUpsert。
   */
  | { type: 'memory_edit'; id: string; content: string }
  // ─── 记忆治理面板消息 ───
  /**
   * 请求加载记忆治理数据（记忆视图挂载/治理操作后触发）
   *
   * host 返回 GovernanceStatsDto：活跃数 + 回收站（软删除）数 + 来源分布 + 已被取代数。
   * agent.memory 未就绪时返回全零统计。
   */
  | { type: 'governance_load' }
  /**
   * 清理过期软删除记忆（治理区「清理过期」按钮）
   *
   * host 弹确认框后调 agent.memory.writePurgeExpired(now - 保留期) 永久删除软删除记忆，
   * 保留期取自 shared/constants 的 MEMORY_RECYCLE_RETENTION_DAYS（与 memora.cleanupMemories
   * 命令同源）；完成后推送 governance_result + 刷新治理数据与记忆列表。
   */
  | { type: 'governance_cleanup' }
  // ─── 技能管理面板消息 ───
  /**
   * 请求加载全局技能列表（技能视图打开/刷新时触发）
   *
   * host 调 SkillManager.list() 返回：全局技能列表。
   */
  | { type: 'skills_load' }
  /**
   * 请求打开用户技能目录（技能视图的「打开目录」按钮触发）
   *
   * host 调用 VS Code 命令在系统文件管理器中打开用户技能目录。
   */
  | { type: 'skills_open_dir' }
  /**
   * 重扫项目与用户技能目录（技能视图「刷新」按钮触发）
   *
   * host 调 SkillManager.resyncUserSkills()（管理器自持用户目录清单，无需宿主再传路径）：
   * 摘除旧用户注入项 → 重扫 configDir + 各 extraDir（新增 / 内容修改生效，已删文件摘除）。
   * 完成后回发 notice（新增 / 移除；同名留存不计数）+ 刷新 skills_loaded。
   *
   * ⚠️ 不能用 skills_load 代替：那只读内存快照，磁盘新增文件不会出现在列表
   * （「建了不生效」的根因），必须触发真实重扫。
   */
  | { type: 'skills_refresh' }
  /**
   * 把**项目级**资产复制到用户级（设置页项目级卡片「添加到用户级」按钮触发）
   *
   * `assetKind` 区分技能 / 角色包，**共用一条通道**（与 `import_asset_zip` 同口径：
   * 两入口的差异只是 UI 位置，执行语义相同 ⇒ 不为入口各开一条）。
   *
   * 语义：**拷贝，不是同步**——复制后项目级与用户级是两份独立资产，任一侧后续变更
   * 不会传播到另一侧。宿主经 `copyAssetToRoot`（与压缩包导入同一暂存 / 备份 / 换名原语）
   * 落盘；同名已存在必须由用户明确确认「覆盖」（先备份、失败可回滚），绝不静默覆盖。
   * 完成回执 = notice（落点绝对路径 + 文件数 + 「副本非同步」说明）+ 重扫后回推列表。
   */
  | { type: 'asset_copy_to_user'; assetKind: 'skill' | 'rolePack'; name: string }
  /**
   * L2 渐进披露：请求读取技能正文（技能视图的「查看正文」按钮触发）
   *
   * host 调 SkillManager.get(name).content 或 RolePackManager.readSkillContent()
   * 读取技能 markdown 正文，返回 skill_content 消息。
   */
  | { type: 'skills_read_content'; skillName: string }
  /**
   * 切换单个技能的禁用状态（技能列表延长线开关）
   *
   * 由技能管理卡片上的真实开关触发：host 以内核生效集 `disabledSkillNames` 为基做
   * 增量增/删（禁用=补名 / 启用=移名），随后**整组写回** `memora.disabledSkills`
   * （ConfigurationTarget.Global——该键 scope=application，写 workspace 设置不生效）。
   * 本消息后无需另行回推列表：配置写回即触发 host 既有 `onDidChangeConfiguration`
   * 监听（syncDisabledSkills → 内核 setDisabledSkills + chat/settings 双通道
   * refreshSkillList），webview 以 skills_loaded 回推刷新为准，不做本地乐观翻转。
   * 仅全局技能池（builtin/user）携带；角色包技能对禁用清单免疫，
   * 卡片不渲染开关、不发送本消息。
   */
  | { type: 'toggle_skill_disabled'; name: string; disabled: boolean }
  /** 输入框文本润色请求（输入框旁「润色」按钮触发）
   *
   * requestId 标识**发起视图的这一次请求**：原样随结果返回，供同会话的多个视图及
   * 切换会话后的旧回执认领自己的输入框。旧调用方缺省时保持原行为。
   */
  | { type: 'polish_input'; text: string; requestId?: string }
  // ─── 安全/写入审批消息（W→E 方向） ───
  /**
   * 切换安全类二次确认开关（设置面板「安全」选项卡的 toggle 开关）
   *
   * 由设置面板「安全」选项卡的执行确认开关触发：host 持久化到 globalState + 热更新
   * agent.security（setConfirmScripts）。无需重启 Agent。写入确认开关已退役（见上）。
   * 语义：confirmScripts 开 = run_code / run_project_script / run_command（普通命令）
   * 执行前弹窗询问；关（默认）= 自动批准。⚠️ git 写操作与 npm publish 属 ALWAYS_ASK
   * 档，**不受本开关影响**（恒询问不可豁免，内核 `pathGuard.classifyCommand` 裁决），
   * 故开关关闭时它们仍会弹窗。
   */
  | { type: 'security_toggle'; enabled: boolean }
  /**
   * 写入审批应答（对 write_confirm_request 的应答）
   *
   * 用户在审批卡点击「确认」或「拒绝」后，webview 发送此消息。
   * ⚠️ 动作词中性：本卡同样承载命令 / 代码 / 脚本执行确认，写「写入」即对命令场景失实。
   * host 根据 approved 结果回调内核 confirmationHandler。
   */
  | { type: 'write_confirm_answer'; approved: boolean; requestId: string }
  /**
   * 设置白名单额外允许路径（allowed_paths_set 消息处理）
   *
   * 由设置面板「允许路径白名单」增删后整体下发：host 持久化到**用户级**设置
   * （memora.allowedPaths，ConfigurationTarget.Global——目录信任是机器级，个人路径不进项目 settings）
   * + 热更新 agent.security.setAllowedPaths()。无需重启 Agent。
   * paths = 完整用户额外数组（不含 projectPath 基准根），host 为真理源。
   */
  | { type: 'allowed_paths_set'; paths: string[] }
  /**
   * 设置内部网页搜索引擎（search_engine_set 消息处理）
   *
   * 由设置面板「网页搜索引擎」下拉触发：host 持久化到**用户级**设置
   * （memora.searchEngine，ConfigurationTarget.Global——用户偏好不进项目 settings）。
   * 装配期一次性注入，修改需重载窗口（或重建会话）后生效。
   */
  | { type: 'search_engine_set'; engine: SearchEngineSetting }
  /**
   * 设置会话归档模式（设置面板「常规」选项卡的归档模式下拉触发；2026-11-25 自记忆卡迁入）
   *
   * full=自动归档（切换/分叉离开会话时自动生成会话摘要元数据，供历史列表检索）；
   * manual=仅手动归档。轮次摘要不受影响（无模式开关，总是生成）。
   * host 侧：校验枚举 → 持久化用户级设置 memora.archiveMode（ConfigurationTarget.Global）
   * → 热更新 agent.setArchiveMode()（内核 assertNotBusy：对话进行中拒切，拒切时偏好
   * 仍落盘、运行时顺延到对话结束——提示如实说明，不谎报「已生效」）。
   */
  | { type: 'archive_mode_set'; mode: ArchiveMode }
  /**
   * 常规设置的写入（设置 → 常规卡）
   *
   * 与下行同名消息共用一条通道（去重按 `type` 字面量）：上行是写入意图，下行是
   * 当前持久值回推。`kind` 覆盖三个持久键 + 一个只读动作（复制诊断），收口在宿主
   * `settingsPanel`：持久键走 writeSetting 唯一封装，动作 kind 在写入前分流，
   * 绝不写出幽灵配置键。回答语言只有 value 一个真值（空串 = 自动），**不另设 mode
   * 键**——mode 只是同一配置值在 UI 上的派生显示，第二份存储必漂移。
   */
  | { type: 'general_setting'; kind: 'answerLanguage'; value: string }
  | { type: 'general_setting'; kind: 'attentionSound'; value: boolean }
  | { type: 'general_setting'; kind: 'showMetrics'; value: boolean }
  | { type: 'general_setting'; kind: 'chatTextScale'; value: string }
  | { type: 'general_setting'; kind: 'copyDiagnostics' }
  /**
   * 远程控制页动作（设置 → 远程控制）
   *
   * 与下行 `remote_settings`（状态回推）共用同一 type 字面量：上行是动作意图，
   * 下行是状态快照。动作执行面全部落在宿主 `remoteSettingsOps`（复用桥句柄与
   * 命令层同一函数），webview 只上报意图、不碰设备表。
   */
  | ({ type: 'remote_settings' } & RemoteActionPayload)
  /**
   * 角色权限页动作（设置 → 角色权限 · S1b）
   *
   * 与下行 `role_permissions`（快照回推）共用 type 字面量；写口 = 宿主挂载表单点
   * （`host/mounts.ts`），写后由宿主重推快照（webview 不做乐观翻转）。
   */
  | ({ type: 'role_permissions' } & RolePermissionsActionPayload)
  /**
   * 会话授权动作（输入区轻入口 · S2）
   *
   * 与下行 `session_grant`（快照）共用 type 字面量；真源 = 宿主会话内存，
   * 写后宿主立刻重推快照并下穿内核 `ToolExecutor.setSessionGrant`（来源 a）。
   */
  | ({ type: 'session_grant' } & SessionGrantActionPayload)
  /**
   * MCP 域写操作（**唯一**写通道，按 `op` 分流；2026-10-24 协议治理）
   *
   * 为什么合成一条而不是每个动作一条：协议类型计数是稀缺预算（见 protocolGuard 阈值），
   * 而这些动作同属一个域（MCP 配置写入）+ 同一落点（`memora.mcpServers` /
   * `memora.mcpToolAllowlist` 两个用户级键），分流由 `op` 承担 —— 与
   * `security_toggle { target }`、`open_settings_tab` 同款先例
   * （**合不是省事，是同一个语义面本来就只有一条通道**）。
   *
   * 落点分工（host 侧唯一写入路径，均为 ConfigurationTarget.Global）：
   *   - `allow`     → `memora.mcpToolAllowlist`（逐工具免确认，键由 host 下发的 allowKey 原样回传）
   *   - `upsert`    → `memora.mcpServers`（按 name 覆盖或追加；未知字段原样保留）
   *   - `remove`    → `memora.mcpServers`（按 name 删除）
   *   - `setEnabled`→ `memora.mcpServers`（`enabled` 置真/假；可撤销，等价于停用而非删除）
   *   - `import`    → `memora.mcpServers`（批量追加粘贴的 JSON 片段；**只追加不覆盖**，逐条回执）
   *   - `restart` / `connect` → 不写配置（恢复/追平运行态，见各 op 自身说明）
   *
   * 生效语义：写配置的 op 都走**既有** onDidChangeConfiguration 热更链（不新建第二条
   * 生效路径）；写回后 host 立即回推一次 `mcp_status`，热更生效后再回推一次覆盖
   * （幂等渲染，非乐观翻转）。
   */
  | ({ type: 'mcp_write' } & McpWritePayload)
  /**
   * 设置用户自定义网页搜索引擎清单（custom_search_engines_set 消息处理）
   *
   * 由设置面板「自定义搜索引擎」增删改后整体下发：host 持久化到**用户级**设置
   * （memora.customSearchEngines，ConfigurationTarget.Global）。修改需重载窗口生效。
   */
  | { type: 'custom_search_engines_set'; engines: CustomSearchEngineConfig[] }
  /**
   * 验证单个自定义搜索引擎连通性（host 实测抓取+解析），供 UI 在保存前先验证。
   * 与 custom_search_engines_set 的 host 探针同源（均走 probeSearchEngine），属预览性探针。
   */
  | { type: 'custom_search_engine_test'; engine: CustomSearchEngineConfig }
  /**
   * 「恢复初始状态」请求（设置面板「安全」tab 的三个清理按钮，ADR-052）
   *
   * `scope` 决定清理范围（缺省 `config`，与三按钮方案落地前的单按钮行为一致）：
   * - `config`：只清 VS Code 侧用户级存储（SecretStorage 的 API Key / 用户级 settings /
   *   globalState 用户键 / globalStorage 的 skills 与 role-packs），项目会话与记忆保留；
   * - `projectData`：只清**所有项目**的用户数据目录运行时数据（会话 / 轮次 / 记忆库 /
   *   附件 / 输出 / 投影 / 台账），并连带清旧布局目录的同一批条目（防下次 activate 迁回），
   *   配置与凭据保留、项目 `meta.json` / `.lock` / `.memora/config.json` 保留；
   * - `home`：**真全清**——删掉整个用户数据根（`~/.memora` 或 `$MEMORA_HOME` 目标，
   *   覆盖 `projects/`、`no-workspace/`、旧版 `<根>/.memora` 等任何残留），并同时跑
   *   `config`（globalState / SecretStorage / 用户设置 / globalStorage 不在根里）。
   *
   * host 侧形态：modal 二次确认（列明删/留）→ 先释放库句柄（删打开中的 memories.db 必 EPERM）
   * → 清理 → 自动 reload window。与命令面板入口共用同一处理函数（单一路径）。
   */
  | { type: 'reset_user_data'; scope?: UserDataResetKind }
  // ─── 文件改动（DIFF-1 · 对话区常驻条）───
  /**
   * 全部确认文件改动（对话区常驻条「全部确认」按钮触发）
   *
   * 语义 = 一次性确认**所有文件**的未确认改动。宿主侧是**纯内存清理**（清装饰 / 释放虚拟文档 /
   * 清缓存 / 注销记录），**不写盘、不改文件内容**（改动早已落盘生效）⇒ 幂等、零风险，
   * **无需二次确认**。
  /**
   * host 侧复用已注册命令 `memora.confirmAllFileChanges`（与文件内 CodeLens、状态栏 QuickPick、
   * 命令面板**同一实现**——SSOT）。
   *
   * `path`（可选，2026-11-21 单文件确认按钮）：省略 = 全部确认（原语义，命令无参）；
   * 带值 = 只确认清单中的这一个文件——webview 从 `file_changes.files` 原样回传的相对路径，
   * 宿主须先与当前清单对拍 + `resolveUnderPrimaryRoot` 解析（与 `open_changed_file` 同款安全
   * 契约，不新造第二套字符串守卫），再走已注册的 `CONFIRM_FILE_COMMAND`。**复用既有通道加可选
   * 字段而非新增 type**：两者都是「确认改动、只清装饰不写盘」同一语义，只是作用范围不同，
   * 协议守卫按 type 字面量计数，合并保零差值。
   */
  | { type: 'confirm_all_file_changes'; path?: string }
  /**
   * 全部回退文件改动（对话区常驻条「全部回退」按钮触发）
   *
   * 语义 = 把每个文件写回 agent 介入**之前**的旧内容（原本为新建的文件则**删除该文件**）。
   * 与「确认」相反，它**会写盘且不可撤销**（无 git 时无法恢复，且会覆盖用户在 agent 改动之后
   * 的手动编辑）⇒ host 侧必须先弹**模态二次确认**（列出文件清单 + 其中新建文件数），
   * 用户确认后才逐个执行，并逐个统计成败（单个失败不中断整批）。
   * host 侧复用已注册命令 `memora.revertAllFileChanges`。
   *
   * `path?`：清单行独立「回退此文件」按钮带上（单文件写盘回退，host 复用已注册
   * `RESTORE_FILE_COMMAND`——与编辑器标题栏那颗同实现，含 dirty 模态确认）。
   * 无 `path` = 头部「全部回退」（原样走 REVERT_ALL 命令）；两种语义共用一个 type，
   * 协议计数零扩张。path 是 webview 从 file_changes.files 原样回传，host 侧必对拍 + 越界守卫。
   */
  | { type: 'revert_all_file_changes'; path?: string }
  /**
   * 打开单个改动文件（对话区常驻条展开清单 → 点某一行 → 在编辑器打开原文件）
   *
   * 与 `confirm_all_file_changes` / `revert_all_file_changes` 的差别：那两条是**处置**改动
   * （清装饰 / 写盘回退），本条是**查看**改动——只把文件在原生文本编辑器打开，不改任何内容、
   * 不动 tracker 记录。宿主 `showChangeList` 的 compare 打开的是 diff（旧 vs 新），与本条
   * 的「打开工作区里的当前文件」是两种意图，互不替代。
   *
   * `path` 是 webview 从 `file_changes.files` 清单里**原样回传**的相对路径，webview 不解析、
   * 不拼接。宿主侧须先与当前清单对拍（防伪造路径打开任意文件），再走
   * `refPath.resolveUnderPrimaryRoot` 单点解析 + `openTextDocument`——与 workProjectionBridge
   * 的 `open` 同构（同一条上行通道安全契约，不新造第二套字符串守卫）。对拍失败/路径越界
   * 一律走 notice 拒开，不静默改开别的文件。
   */
  | { type: 'open_changed_file'; path: string }
  /**
   * 后台任务条的动作（见 `docs/方案-后台任务跨轮存活-20261004.md` §5.2.4）
   *
   * `reason` 决定**两件完全不同**的事，靠单通道区分而非开第二条：
   *   - `terminate`（**缺省**，兼容旧 webview）：用户点「终止」⇒ 调
   *     `agent.killBackgroundTask(taskId)`，**进程真被杀**（杀树 + 取回截至当时输出）。
   *   - `dismiss`：用户点终态行的 `×` ⇒ **仅从视图收起**，**进程留着、输出留着**，
   *     `kill_command` 随时可取回。**可逆 > 不可逆**（反悔还能捞回来）。
   *
   * ⚠️ running 行**只有 `terminate`**：进程在跑必须可见（不变量），
   * 绝不能让它能被藏起来——那正是本缺口最初的样子（「派了人出去办事却不知道他还在不在」）。
   */
  | { type: 'background_kill'; taskId: string; reason?: 'terminate' | 'dismiss' }
  /**
   * 作品投影（设置页「作品和规则」选项卡）：同一条通道按 action 判别，不为每个按钮单开通道
   *
   * `load` = 请求当前清单；`open` = 单击行打开原文件（可编辑）；`toggle` = 切换项目规则；
   * `unregister` = 仅移除登记。四个动作共用 `runWorkProjectionAction` 执行面。
   * ⚠️ `source` 由 webview 回传 = 一条「打开任意文件」的上行通道，host 侧**必须**先与内核
   * 清单对拍、再走 `refPath.resolveUnderPrimaryRoot`；详见 `workProjectionBridge.ts` 头注释。
   */
  | { type: 'work_projection'; action: WorkProjectionAction; source?: string }
  /**
   * 工作台「去这个会话」（W→E）
   *
   * 语义 = 切换聊天面板的显示会话并聚焦侧栏；**不发送任何消息**，也不在工作台里
   * 开对话线（工作台只读，不是第二个聊天对象）。会话存在性 / 锁 / 装配全部由
   * 聊天面板既有的 `switchToSession` 链路裁决，webview 只上报意图。
   */
  | { type: 'workbench_open_session'; sessionId: string }
  /**
   * 工作台抽屉「在独立 tab 打开」（W→E，ASSISTANT-RESET-UI-1 同批收口）
   *
   * 来源 = 助手窗工作台抽屉展开后的入口按钮。与 `assistant_open_workbench` 的差别：
   * 后者被 hostedPanel 拦截成「就地展开抽屉快照」（INLINE-WORKBENCH-1 定案，拦截按
   * `type === 'assistant_open_workbench'` 硬匹配），本消息不被拦截 ⇒ 直达 chatPanel 调
   * `memora.openWorkbench` 命令开独立 editor tab（常驻并排看板）。两者最终走同一命令、
   * 选座判据全在命令里（真源单点），本消息只多一个「绕过抽屉拦截」的差异段。
   *
   * 取舍（SSOT · 已知非最优）：更纯的做法是给 `assistant_open_workbench` 加可选
   * `seat: 'drawer' | 'tab'` 字段（同一意图的座位参数），无需新 type；但那要改 hostedPanel
   * 的拦截判据（`type` 匹配 → `type + seat` 匹配），触碰 INLINE-WORKBENCH-1 的稳定闸。
   * 当前选新 type = 零触碰拦截层、回归风险更低，代价是 type 枚举多一项。留待独立复核
   * 裁决是否收敛为字段形态（见台账 UI-SEAT-AUDIT-20261118-1 ③ 张力登记）。
   */
  | { type: 'open_workbench_tab' }
  /**
   * 打开助手工作台（W→E）
   *
   * 来源 = 助手形态输入区上方那行小字旁的「工作台」入口。为什么不复用 `open_*` 系列：
   * 工作台的选座逻辑（当前会话是托管会话 → 用它；唯一一条 → 用它；多条 → QuickPick）
   * 已收口在 `memora.openWorkbench` 命令里，本消息只转达「用户点了这个入口」，
   * 宿主执行该命令即可——webview 不得自己判断该看哪一条会话（第二真理源）。
   */
  | { type: 'assistant_open_workbench' }
  /**
   * 重置助手会话（W→E，ASSISTANT-RESET-UI-1）
   *
   * 来源 = 助手窗身份条的「重置」入口。助手会话按 HOSTED-SEAT-SESSION-1 从工作列表
   * 排除，无删除入口 ⇒ 测试 / 日常需要清空助手会话时无路可走。本消息触发宿主：
   * 取当前助手指针 → 确认 → 删会话 + 清指针（sessionModes.delete 单点）→ 回空态，
   * 首次发送重建。不走通用 delete_session 链（那条保护当前会话不可删）。
   */
  | { type: 'reset_assistant' }
  /**
   * 输入框是否有未发送文本（W→E，翻转时才上行）
   *
   * 唯一用途 = 落定汇报的「不抢用户正在打的字」判据：用户正在输入时，主动一轮压回待办，
   * 等当前轮收场后再浮现（宁晚不打断）。刻意只在**翻转**时发，不做按键级高频上行；
   * 不参与发送 / 相位 / 按钮语义任何判据，宿主只存一个布尔。
   */
  | { type: 'composer_state'; hasText: boolean }
  /**
   * 输入框的未发送文本（W→E，webview 侧防抖 250ms 上报）
   *
   * 与 `composer_state` 的分工是刻意的：那个只搬「有没有字」的翻转（落定汇报不打断打字），
   * 这条只搬**文本**（宿主按会话落 workspaceState，供视图重建 / 切会话 / 重启恢复）。
   * 恢复路径绝不走这条——否则「上次留下的草稿」会被宿主误认成「用户此刻在打字」。
   *
   * `sessionId` 是宿主最近一次 `composer_draft_restore` 里给的归属（原样回传，不是 webview
   * 自己推断的第二真源）。为什么必须回传：防抖窗口内切走 / 点「＋」时，宿主 `_currentSessionId`
   * 已经变了，若按「当前显示会话」归属，会把这几个字写进另一条会话（或空白草稿页直接丢掉）。
   */
  | { type: 'composer_draft'; sessionId: string; text: string };

/** extension → Webview 消息 */
export type ExtensionToWebviewMessage =
  /**
   * 下行存活探针（E→W，WEBVIEW-RENDER-STALL-1）
   *
   * 宿主按固定间隔发一条，webview 原样回同名 `phase: 'pong'`。用途**只有一个**：发现「宿主已
   * 收场、面板一帧都不上屏」时到底是下行没了还是脚本不消费了——两种成因都表现为回音
   * 断流，宿主据此自动重载面板（重载后脚本就绪发 `ready`，回放补齐现场）。
   *
   * 为什么不用现成消息当探针：任何业务消息都可能被气泡过滤 / 会话路由挡掉，探针必须
   * **无条件到达**并且**不改变任何 UI 状态**，所以它是独立通道而不是 `session_activity` 之类的复用。
   * `seq` 只用于日志对号，判定以「有没有回音」为准（慢到的旧回音也算活着）。
   */
  | { type: 'webview_liveness'; phase: 'ping'; seq: number }
  /**
   * 面板自检指令（E→W · WEBVIEW-RENDER-STALL-1 的取证半条）
   *
   * 让页面**受控阻塞** `blockMs`，解除阻塞后立刻按 `phase: 'report'` 回报身份与消费记录。
   * 用途 = 把「自愈到底换了文档没有」「探针真到页面了吗」从只有 devtools 能看见，
   * 变成一条可落盘、可回查的硬证据（宿主写 `remote-audit.log`）。
   *
   * 为什么必须由 webview 侧回报：宿主的 `webview.html` 赋值 / `postMessage` 都只表示
   * 「交给了 webview 宿主进程」，一个挂起的脚本能把两者都吞掉且宿主零感知（真机 2026-12-22）。
   *
   * 阻塞是**真阻塞**（忙等，不用 setTimeout）：要复现的正是「主线程被占住 ⇒ 消息链停摆」，
   * `blockMs: 0` 表示只取数不阻塞。与 `webview_liveness` 的区别：探针只问「还活着吗」，
   * 自检还问「你是哪个文档、你收过什么」——故不复用那条通道（不同名不同义）。
   */
  | { type: 'webview_selfcheck'; phase: 'run'; seq: number; blockMs: number }
  /**
   * 图片落盘回执（E→W，对 `image_ingest` 的应答 · 采集即写盘闭环的下行半条）
   *
   * 三态分工：
   * - `ok`：已写入数据目录 `attachments/`（路径见 `host/projectDataDir.ts` 单点），
   *   `ref` = 宿主单点复算的**真相** `ImageRef`（sha/mime/宽高），webview 据此把 chip
   *   的提案值换真（提案与真值不一致时以本回执为准，不静默错图）；
   * - `rejected`：字节层不可用（base64 解码失败 / 文件头嗅不出任何图片 magic）——
   *   落盘点的必要最小自检（坏字节不写盘），**不是**六步校验的复跑（那在采集侧已跑过，
   *   第二套公式必漂移）；`reason` 文案直接上屏，chip 转拒收态；
   * - `failed`：IO 故障（磁盘满 / 权限），`reason` 提示可重试。
   *
   * 不设「已收到」中间确认：采集即写盘只值得 UI 等**落盘终态**一个事件，
   * 加 ack 中间态 = 每张图两条回执、两处状态机（协议计数与状态面同步膨胀）。
   */
  | {
      type: 'image_ingest_result';
      /** 落盘终态（三态语义见上） */
      status: 'ok' | 'rejected' | 'failed';
      /**
       * 关联键 = 上行 `image_ingest.sha256` 的**原样回显**（提案值，非真值）。
       *
       * 为什么必须回显而不能省：三态里的 `rejected`/`failed` 不携带 `ref`，多图并发时
       * webview 只能靠这个键把回执对回**具体哪一张 chip**；若按文件名/顺序猜，就是
       * 「A 的失败记到 B 头上」的静默错态。`ok` 时真值一律以 `ref.sha256` 为准。
       */
      sha256: string;
      /** 真相图片引用（仅 `ok` 携带；字段语义 = 内核 `ImageRef` 契约） */
      ref?: ImageRef;
      /**
       * 该图的单图 token 折算（仅 `ok` 携带；IMG-8：宿主按内核 `imageTokens` 单点换算）。
       *
       * 为什么宿主算而不是 webview 算：token 公式在内核 `imageTokens`，webview 引内核会把
       * Node 内核拖进浏览器包（2026-10-28 真实事故）⇒ 宿主算好随回执回传，webview 只求和。
       * 缺省（旧版本回执未带）= 该候选 token 未知 ⇒ webview 整轮预检的 token 维**整体跳过**
       * （宁跳过不拿部分求和假算，见 `checkImageTurnLimits.totalTokens`）。
       */
      tokens?: number;
      /**
       * 该附件在 webview 里**可直接加载**的 URL（仅 `ok` 携带；悬停预览的唯一来源）
       *
       * 为什么由宿主给、webview 不自己拼：`asWebviewUri` 只有扩展宿主拿得到（webview 侧无此
       * API，且 URL 含 origin 与路径编码规则，手拼必错）。载荷只传**结果**、不传磁盘路径——
       * 路径是宿主私有布局，且落在 `localResourceRoots` 之外的地址 webview 根本读不到。
       *
       * 缺失的两种真实原因：① 宿主视图已销毁（生成时拿不到 asWebviewUri）；② 非 `ok` 终态。
       * 两种都要在 UI 上如实表现为「暂无预览」，不得编造地址。
       */
      uri?: string;
      /** 拒绝 / 失败的用户可见文案（`rejected`/`failed` 必带，直接上屏不改写） */
      reason?: string;
    }
  /**
   * 文件选择框拾取回执（E→W · 对 `image_pick_request` 的应答，Q3 拾取路径）
   *
   * 与 `image_ingest_result` 的**时序分野**（同族不同道，禁合并）：粘贴路径是
   * 「先有提案 chip → 回执换真」，本路径**没有提案阶段**——文件由宿主直接读盘校验
   * 落盘，webview 收到 `ok` 才第一次建 chip，`ref` 即真相（webview 从未见过字节，
   * 提案值概念在此不存在）。三态语义与 `image_ingest_result` 同源：
   * - `ok`：已落盘，`ref` = 宿主复算真相，`uri` = 悬停预览地址（缺省 = 无预览，同上）；
   * - `rejected`：字节层不可用（扩展名不可信 ⇒ **不传声明 mime**，嗅探说了算）；
   * - `failed`：读盘 / 写盘 IO 故障，可重试。
   * `rejected`/`failed` 转**可见**拒收 chip（与粘贴路径同构），绝不静默丢——
   * 用户选了文件却什么都没发生，是和「以为图已发出」同级的静默错态。
   */
  | {
      type: 'image_picked';
      /** 落盘终态（三态语义见上，与 `image_ingest_result` 同源） */
      status: 'ok' | 'rejected' | 'failed';
      /** 展示名（拾取文件 basename；`rejected`/`failed` 时是拒收 chip 的唯一可读标识） */
      name: string;
      /** 真相图片引用（仅 `ok` 携带；字段语义 = 内核 `ImageRef` 契约） */
      ref?: ImageRef;
      /** 该图的单图 token 折算（仅 `ok` 携带；语义同 `image_ingest_result.tokens`，IMG-8） */
      tokens?: number;
      /** 该附件在 webview 里可直接加载的 URL（仅 `ok` 携带；语义同 `image_ingest_result.uri`） */
      uri?: string;
      /** 拒绝 / 失败的用户可见文案（`rejected`/`failed` 必带，直接上屏不改写） */
      reason?: string;
    }
  /**
   * 用户消息：kind 存在 = 问答闭环内交互输入（折叠块渲染，不分裂新轮）——
   * question-answer=对 LLM 主动提问的回答；supplement=补充（插话/暂停续跑输入）。
   * 普通新闭环输入不携带 kind。
   * question/options：question-answer 重放时携带该回答所对的 ask_user 提问原文与
   * 候选选项（随轮落盘，roundStore RoundInteractiveInput 透出），供 webview 还原问答对；
   * supplement / 普通输入 / 旧数据不携带。
   */
  | {
      type: 'user';
      text: string;
      ts?: string;
      roundId?: string;
      kind?: InteractiveInputKind;
      question?: string;
      options?: string[];
      /**
       * 输入来源标记（平铺；缺省 = 旧宿主 / 旧数据，读侧按 `'user'` 解释）
       *
       * `'hosted'` 时与 `senderName` 配合表达「由 X 发送」；气泡标签渲染属下一片，
       * 本片只把字段打通到数据层。
       */
      origin?: 'user' | 'hosted';
      /** 发送者名称（仅 `'hosted'` 有值；用户输入恒缺省，不写空串占位） */
      senderName?: string;
      /**
       * 交互输入条目身份（批内唯一；去重键真源——ts 只作归位键）。
       *
       * 多问批次逐条 post 共享同一 ms 级 ts，重建去重若按 ts 会把第 2..N 条当
       * 「双轨重复」吃掉（ASK-MULTI-Q-1 真机回放实锤）。缺省（supplement 单条 /
       * 旧宿主）退化按 ts 去重，与现状一致。重放路径的身份 = 内核
       * RoundInteractiveInput.id（msg-{roundId}-input-{序号}），两轨各自同源自洽。
       */
      inputId?: string;
      /**
       * 入队回执标记（流式插话唯一值 `'enqueued'`）：宿主在 interject 受理后带真实
       * roundId/ts 投本会话。助手形态据此即时上屏（与重放同轮同形），工作形态忽略、
       * 仍由队列消费上屏——同一事件两种形态各按既有真源消费，不新增消息类型。
       */
      echo?: 'enqueued';
      /**
       * 本条的图片附件（仅普通新闭环输入携带；插话 / 问答 / 暂停补充三类续接
       * 通道内核不收图，故恒缺省）
       *
       * 与 `RoundView.userMessage.attachments` 是**同一份事实的两条通道**（运行时回声
       * 走本条，重放走 rounds），不是两套数据：两者都由宿主投影层从同一个 `ImageRef[]`
       * 派生，渲染共用 `helpers/attachmentStrip.ts` 一个函数。
       */
      attachments?: readonly ImageRef[];
      /**
       * 附件预览 URL 表（键 = `ImageRef.sha256`），语义与 `RoundView.attachmentUris`
       * **逐字相同**（含「缺键 = 无预览、不编造地址」）——同一契约两处载体，勿各自加语义。
       */
      attachmentUris?: Record<string, string>;
    }
  /**
   * 流式 assistant 消息（流式输出经 chunk 拼接，仅承载主回答正文）
   *
   * 注：自审查文本不走本通道（host 按 text_self_review 过程事件转发，
   * 渲染进 round-block 自审查输出）——chunk 只负责最终答案正文。
   * 本变体**不携带任何安全信号**：阻断文案由内核 content 承载，宿主刻意不弹 banner——避免双份
   * 提示 + 输入/输出语义错位。唯一真实安全信号是 metrics.securityAudit（见下），新增安全类
   * UI 请挂那里，勿在本变体重建护栏标记。
   */
  | {
      type: 'chunk';
      content: string;
      ts?: string;
      /**
       * turn roundId（单轨）：宿主从内核 chunk.roundId 透传，
       * webview 端「同环续接」判定统一走 roundId 相等（运行时与重放共用单一判定源，
       * 不依赖独立时序标志）。持久化落盘归属由宿主用同源 roundId 完成，此处仅供展示判定。
       */
      roundId?: string;
    }
  | {
      type: 'done';
      /**
       * 本轮问答闭环的 roundId（round-based 会话消息底部分叉按钮回填用）：
       * webview 据此启用刚完成回答的分叉按钮；无 roundId（异常/空会话）时可缺省。
       */
      roundId?: string;
      /**
       * 本轮裁决证据（与 roundId 同族：本轮收场信息，同源取自 Round.evidence）。
       * 轮末即时可见缺口补齐：证据轨只在轮末落盘，历史重放走 TurnState 整批轮已带 evidence，
       * 但运行时 settle 早于落盘可见，故宿主在收场时从 RoundStore 读出随本消息下发——webview
       * 在 finalizeRound 全量重建里补渲 web_search 归因三件套。无证据轮（未触发可取证工具）缺省。
       */
      evidence?: RoundView['evidence'];
      /**
       * 本轮盘面收场状态投影（TERMINUS-SSOT-1，2026-10-31）：内核 RoundStatus 原样透传
       * （roundStore 单点定义）——内核收场写盘（appendAssistant/appendInterrupted/appendFailed）在 chat()
       * 返回前 await，宿主收尾段读到已收场值，无时序窗口。webview 据此落底栏终态标签：
       * complete=已完成（打勾）；interrupted=用户停止/崩溃打捞；error=运行失败；pending=未收场。
       * 旧 webview 对非 complete 均落「异常中断」（兼容三态旧展示，不伪已完成）。
       * 缺省（无 store / 无 roundId / 旧消息）按已完成处理（兼容回放不破）。
       */
      roundStatus?: 'pending' | 'complete' | 'error' | 'interrupted';
      /**
       * 盘面轮缺失时的流内失败兜底（done.failed：空响应 / 半截工具调用 / 降级）。
       * 盘面可读时不下发，webview 只以 roundStatus 为终态真源；仅无 store / 缺轮时使用，
       * 避免旧兼容分支把「没有 roundStatus」一律显示成已完成。
       */
      failed?: boolean;
      /**
       * 本轮文件改动清单（主根相对 POSIX；与落盘 `Round.changedFiles` 同源）
       *
       * 收场时宿主从盘面读出随 done 下发；缺省 = 无改动 / 旧数据 / 无 store，webview 不显示。
       * 这是「轮收场历史快照」，与全局未确认改动条（live 真源）语义分开，允许不一致。
       */
      changedFiles?: string[];
    }
  | { type: 'error'; message: string; category?: 'connection' | 'timeout' | 'unknown' }
  /**
   * 流被用户中断（stop 的应答）
   *
   * host 在 AbortController.abort() 后发送：告知 webview 本轮输出已中止，
   * 用于：(1) 恢复输入框/停止按钮状态；(2) 渲染「已停止」提示；
   * (3) 区分「正常结束(done)」与「用户主动打断(interrupted)」。同时携带本轮
   * roundId（与 done 同语义）：打断也可能产生部分回答，允许从该轮分叉。
   * evidence 同 done：本轮裁决证据随收场下发（见 done 注释），供 finalizeRound 重建补渲。
   */
  | {
      type: 'interrupted';
      roundId?: string;
      evidence?: RoundView['evidence'];
      /** 本轮文件改动清单（同 done.changedFiles：盘面快照 + 缺省不显示） */
      changedFiles?: string[];
    }
  /**
   * 回抽正文
   *
   * 成因：首轮（无工具史）消息级分类前无法预判是否工具轮，为保 TTFT 零损失叙述文本已逐字
   * 流式进正文区；内核收到 toolCalls 确认工具轮后，随 narrate chunk 下发 withdrawn 原文，
   * 宿主透传本消息让 webview 把该段从正文移除（正文全量重渲染自 streamingRaw，去后缀即可），
   * 该段随后由 narrate 过程事件渲染进过程叙述折叠行——运行时与后续轮同构。
   *
   * 运行时瞬态：不入 processEvents、不落盘。重放的一致由 Round.assistantMessage 已在
   * 持久化侧（内核 consumeExecutionStream）扣除该段保证，不依赖本消息。
   */
  | { type: 'narrate_withdraw'; text: string }
  /**
   * 工具意图预告：内核在 LLM 流式生成 tool_call 参数期间（name 一成形即触发）
   * 上报的瞬态消息——工具**尚未执行**。webview 据此提前渲染「准备中」工具行，消除大参数工具
   * （如 write_file 全量写入）数十秒参数生成段的 UI 真空。属展示轨：**不入 processEvents、不落盘**；
   * 后续 tool_start（process_event）按 toolCallId 与前置 pending 行配对升级为执行态。
   */
  | { type: 'tool_pending'; toolCallId?: string; name: string; roundId?: string }
  /**
   * 迭代落盘点（瞬态信号）：一次 LLM 迭代（含其工具执行）结束、增量落盘完成的时刻。
   * 属展示轨：**不入 processEvents、不落盘**（与 tool_pending 同族，宿主 consumeFlow 在
   * step_boundary chunk 处消费后透传）。webview 据此注销未升级的「（准备中）」预告行——
   * 本步工具宿命已定（截断批/重试孤儿的 tool_start 永不到达），生命周期契约见
   * webview `dropStalePendingToolRows`。
   */
  | { type: 'step_boundary' }
  /**
   * 过程事件（运行时单形态渲染投影）
   *
   * 由 extension host 在 consumeFlow 旁路将 AgentChunk / 主机事件归一为 ProcessEvent 后逐条推送；
   * webview 一律 append 到当前轮 events[] 由 renderRoundBlock 统一渲染。
   * thinking / tool_start / tool_result / self_review / memory 等过程渲染统一走本通道。
   * roundId 可选 = 内核 chunk 自带的本轮身份（RoundTagged）；webview 据此把派活事件登记到
   * 对应 turn 卡（DISPATCH-CARD-TURN-1），首 chunk 前仍可缺省，不造假占位。
   */
  | { type: 'process_event'; event: ProcessEvent; roundId?: string }
  /**
   * 任务看板更新（任务驱动多步闭环 · 最小可视化）
   *
   * 由 extension host 在监听到 LLM 调用 task_table_write / task_table_update 工具时推送：
   * 从 agent.getCheckpoint().plan 提取当前计划快照，webview 据此渲染/刷新任务进度看板。
   * 仅当 plan 非空时推送（空计划不产生看板）。状态任一（pending/active/done/blocked）
   * 映射由 webview 转为中文标签 + 配色。只读展示，不参与 LLM 执行（薄壳装配铁律）。
   * 任务看板归 checkpoint 执行态，不参与 processEvents 复原。
   */
  | { type: 'plan_update'; items: PlanItemDto[] }
  /**
   * LLM 调用重试（对齐内核 retry chunk）
   *
   * 内核在 LLM 失败重试时产出；webview 渲染低扰提示条「LLM 重试 n/m…」。
   */
  | { type: 'retry'; attempt: number; maxRetries: number; delayMs: number; error: string }
  /**
   * Agent 暂停（对齐内核 paused chunk）
   *
   * 内核在输入待定/step 边界软暂停时产出；webview 渲染提示条「Agent 已暂停」。
   */
  | { type: 'paused' }
  /**
   * 活动指标快照（透明面板指纹可见）
   *
   * 每轮流式结束后由 extension host 推送：本轮指纹（系统提示 hash 前 12 位，只记 hash
   * 不记内容）+ 累计指标（LLM 调用 / 工具失败 / 截断）。
   * webview 渲染为默认折叠的「活动指标」区。
   */
  | {
      type: 'metrics';
      fingerprints: {
        systemPromptHash?: string;
      };
      metrics: {
        llmCallCount: number;
        toolFailureCount: number;
        /**
         * 未解析文本工具意图累计数（诊断面板透出）。
         * 与过程轨增量 unparsedToolIntentCount 同源（AgentMetrics.tools），累计口径。
         */
        unparsedToolIntentCount?: number;
        truncationCount: number;
        /** LLM token 用量（输入/输出，口径见 alignment-iteration.md） */
        llmTokenIn?: number;
        llmTokenOut?: number;
        /** 最近一次输入装配的上下文预算构成（可选：内核 AgentMetrics.context.budget 透传，缺省不显示） */
        budget?: {
          availableTokens: number;
          anchorTokens: number;
          remainingTokens: number;
          dialogueBudgetTokens: number;
        };
      };
      /**
       * 最近操作流：透明面板渲染的操作序列 span 标签（新→旧）。
       * 由 host 从 vscodeTracer 提取，只含**展现标签**（默认语言英文源键，经 `vscode.l10n.t`
       * 本地化）不含量化属性；缺省为无。
       */
      trace?: { label: string }[];
      /**
       * 路径守卫审计概要（安全/装配透明）
       *
       * 累计安全审计次数 + 拒绝次数 + 最近若干条（只含 basename 路径，防折叠区冗长）。
       * 数据源 = 内核 SecurityGuard.onAudit（路径守卫读/写/审计事件，是当前唯一真实安全信号）。
       */
      securityAudit?: {
        total: number;
        denied: number;
        recent: { type: string; path: string; tool?: string; reason?: string }[];
      };
    }
  /**
   * 上下文占用快照（预算可视化 · 输入区常驻指示器数据源）
   *
   * 每轮流式结束后由 extension host 推送（脱离 memora.showMetrics 独立常驻）：内核
   * AgentMetrics.context.occupancy 透传，各段为当前工作记忆**实际占用** token（含动态 system
   * 注入），互斥分段拼满窗口总容量 totalTokens。webview 在输入区渲染比例条 + hover 明细。
   * ⚠️ 字段集须与内核 `ContextOccupancy`（src/agent/budget.ts）双向相等——守卫见
   * host 侧 occupancyContract.test.ts（内核加/删段而宿主漏跟即红）。
   */
  | {
      type: 'context_occupancy';
      occupancy: {
        /** 窗口总容量（token）= maxContextTokens */
        totalTokens: number;
        /** 角色包/系统基础设定占用（system prompt） */
        rolePackBaseTokens: number;
        /**
         * 动态注入占用（messages[0] 之外的 system 消息：最近对话块 / 情报区 / 任务表 /
         * 软上限与压力提示 / 搜索收敛提示 / 反思与自审查提示等运行时注入）。
         */
        dynamicSystemTokens: number;
        /**
         * 完整对话层实际占用 = **全量** user+assistant 问答闭环 token（非"最近轮次注入正文"）。
         * 口径 SSOT = 内核 loop.getConversationMessages()；N1 订正：旧注释误写为"最近轮次"。
         */
        dialogueTokens: number;
        /**
         * 完整对话层注入的对话条数 = **user 消息数**（计数标准：一个问答闭环 = 1，
         * 残缺回答如实记录）。与 dialogueTokens 取自同一消息数组但**投影不同**：
         * 条数只数 user，token 计全量消息。口径 SSOT = 内核 loop/contextPreparer。
         */
        dialogueCount: number;
        /** 当前输入锚点（本轮用户输入独立划块） */
        inputAnchorTokens: number;
        /** 输出预留（窗口 × 输出预留比例，留作模型回答容量） */
        outputReserveTokens: number;
        /** 剩余可用（total − 各段，≥ 0） */
        freeTokens: number;
      };
    }
  /**
   * 角色能力徽章（工具权限白名单可见性）
   *
   * 角色包激活时由 host 推送：工具模式（allow/block）+ **已判定的能力面三态** + 策略指示器。
   * 注意这里是**判定结果**而非原始数组——`capabilities` 的「未声明 / 显式空 / 白名单」三态
   * 已由 host 唯一出口判定，webview 只按 `capabilityState.kind` 分支渲染，不得自行判 `length`
   * （否则三态在显示层再次折叠，见台账 `CAP-TRISTATE-1`）。
   *   - block：纯 LLM 模式，无工具暴露（此时 capabilityState 不参与渲染）
   *   - allow + all：角色包未声明 capabilities ⇒ 全部工具
   *   - allow + residentOnly：显式 `capabilities: []` ⇒ 仅常驻工具（联网 / 代码执行已关）
   *   - allow + list：非空白名单 ⇒ 按名单显示能力标签
   * 新增 strategyHint 提供策略级提示（只读模式/审批模式/温度），让用户感知角色行为偏好。
   */
  | {
      type: 'capability_badge';
      toolMode: 'allow' | 'block';
      /** 能力面三态判定结果（host 单点派生；webview 只渲染，不裁决） */
      capabilityState: CapabilityStateDto;
      /** 关键策略指示器（供渲染只读/审批/温度等策略徽章） */
      strategyHint?: RoleStrategyIndicatorDto;
    }
  /**
   * Agent 运行状态（状态可视化 + 暂停/恢复）
   *
   * 让用户看见 Agent 正在做什么，而非静默等待：
   *   - 'thinking'：Agent 正在生成（展示加载动画，输入框禁用）
   *   - 'done'：本轮结束（恢复输入框）
   *   - 'paused'：Agent 已暂停（用户可点击「继续」恢复执行）
   * 与 done/error 配合，构成完整的「进行中 → 结束」状态机。
   */
  | { type: 'status'; state: 'thinking' | 'done' | 'paused' }
  /** 清空会话完成（webview 收到后清空消息区） */
  | { type: 'clear_ok' }
  /**
   * 历史消息加载完成（宿主回放会话历史后推送）
   *
   * 宿主在 replaySession() 中发送完所有历史消息后推送此信号，
   * webview 收到后强制滚到底部（不走吸底逻辑），确保打开会话时
   * 默认显示最新消息而非历史顶部。
   */
  | { type: 'history_loaded' }
  /**
   * 打开会话后的 turn 级落点（DISPATCH-CARD-TURN-1 / 定位判据订正 DISPATCH-CARD-LOCATE-1）
   *
   * 语义 ≠ `history_loaded`（那条专指回放完成、滚到流尾）：本条专指「已经在这个会话里，
   * 现在滚到那次派活对应的轮」。`text` = 派活原文，webview 在目标会话 `.msg.user` 里按它
   * 逐字配对定位（roundId 是助手轮 id，跨会话不通，仅留作兼容不被当作定位判据）。
   * 点助手对话里的 turn 卡时发出；同会话重复点另一张卡也能生效，不被 `switchToSession`
   * 的「已在目标会话」早退吞掉。工作台 `Go to this session` 不发本条。
   */
  | { type: 'focus_round'; roundId: string; text?: string }
  /**
   * 当前会话标题
   *
   * host 在会话回放/新建/切换/改名时推送当前会话标题，webview 顶部展示，
   * 让用户识别当前在哪个会话（主动可见）。title 为未命名会话时占位。
   */
  | {
      type: 'session_title';
      title: string;
      /**
       * 草稿页标记（可选，最小面扩张）：草稿没有会话 id，**不可改名**。
       * webview 据此禁用标题条改名笔；普通会话不传该字段（语义不变）。
       */
      draft?: boolean;
    }
  /**
   * 把某会话留存的未发送文本放回输入框（E→W，随回放一起下发）
   *
   * 只填框，**不回发** `composer_state`：留存的旧草稿不是「用户此刻在打字」，不能让宿主
   * 把落定主动汇报永久压住。webview 恢复时把本地翻转基准重置为 false，用户敲第一下才会
   * 重新上行该信号（详见 `composer_state` 的注释）。
   *
   * `sessionId` = 这份文本归属的会话（'' = 空白草稿页）。webview 记下它，后续
   * `composer_draft` 原样回传，避免防抖窗口内切换会话导致串会话；同一条会话的重复回放
   * （截断 / 重新生成等）webview 直接忽略，不覆盖用户正在敲的内容。
   */
  | { type: 'composer_draft_restore'; sessionId: string; text: string }
  /**
   * 历史会话列表（对 session_list 的应答）
   *
   * webview 的 session_list 应答不含当前会话；同一 DTO 的远程列表可传空 currentSessionId，
   * 因而不排除当前项。列表按 updatedAt 降序，日期分组、组间顺序与相对时间同用该字段；
   * 刷新与占位口径见下方 updatedAt 字段注释，不按 sessionId 创建日期分组。
   *
   * **分组（三组）**：会话记录 / 留存区 / 助手建的，数据只有一份——
   * `sessions` 是**全量**，`archivedIds` 标出留存区成员，`origin` 标出助手派发的
   * 工作会话，webview 侧据此前端过滤。刻意不出三份数组：多份列表 = 多份真相源，
   * 标记与归属一旦不同步就会出现「两边都有 / 两边都没有」；单数据源 + 过滤是唯一
   * 无同步成本形态。归属优先级（hosted > 留存 > 会话记录）在 webview 单点实现。
   *
   * 排除项只有「当前会话」与「助手窗那一条会话」（后者由宿主持久指针认定）；
   * 助手派发创建的工作会话 `origin='hosted'` **在列表内**，不属于排除项。
   */
  | {
      type: 'session_list_data';
      sessions: {
        sessionId: string;
        title: string;
        /**
         * 列表排序 / 分组 / 相对时间的同一时间字段。
         * 已有 meta 的会话在新轮登记时刷新；无 meta 的占位会话取会话 ID 日期，改名不刷新。
         */
        updatedAt: string;
        /**
         * 会话消息计数：每个已登记 roundId 按 User+AI 两条计，pending 轮也不按实际消息数修正。
         * 列表投影直接取 SessionMeta.messageCount；新轮登记会更新已有 meta 的计数，
         * 无 meta 的占位项由 getSessionMeta 从 roundIds 派生。并非所有列表项都在读时重算。
         */
        messageCount?: number;
        /** 会话关键主题（内核写入；缺省 = 尚未生成）。FD-3-A 元数据搜索匹配域之一 */
        keyTopics?: string[];
        /** 会话级摘要（内核写入；缺省 = 尚未生成）。FD-3-A 元数据搜索匹配域之一 */
        summary?: string;
        /**
         * 会话记录的角色包名快照（宿主经 `readSessionRolePackName` 单点判据读出；缺省 = 从未选过角色）。
         * 只是名字快照，**不是**「该包仍可用」的保证——列表不判断可用性，避免第二份状态源；
         * 包已卸载时打开会话由既有回落 notice 告知。
         */
        activeRolePackName?: string;
        /**
         * 上一轮结局（读侧投影，真源 = 该会话末位轮的 `RoundStatus`）。
         *
         * - `completed` = 正常跑完；`interrupted` = 已收场的停 turn；
         * - `unsettled` = 旧协议兼容值，当前宿主不再下发（error 已是已收场失败轮，按已收场非成功归 interrupted）；
         *   旧客户端展示文案仍是「上次未正常结束」（暂停检查点只在内存，重启后不可续跑，写「暂停中」会误导用户）。
         * - **`pending`（正在跑）不下发**：还没收场就没有「上一轮结局」，写成 `unsettled`
         *   等于把运行中报成「上次未正常结束」（2026-12-22 真机实测）。
         *
         * 缺省 = 该轮正在跑 / 索引查不到该轮 / 宿主未注入读取口，webview 不渲染终态标签（不猜状态）。
         * 刻意**不写 `SessionMeta`**：终态真源已在 RoundStore，写第二份必然与 `mergeSessionMeta`
         * 的整对象合并长期漂移。
         */
        lastOutcome?: 'completed' | 'interrupted' | 'unsettled';
        /**
         * 会话来源标记（缺省 = 旧数据，读侧按 `'user'` 解释）
         *
         * 值直取 `SessionMeta.origin`，宿主不另立真源。webview 消费两处：
         * ① 归入「助手建的」分组（与 archivedIds 同型的前端过滤）；
         * ② 条目来源图标。助手窗自己的那一条**不在此列表内**（持久指针排除）。
         */
        origin?: 'user' | 'hosted';
      }[];
      /** 属于留存区（视图分组标签）的会话 id；**不是**状态字段，会话本身与近期条目无任何差别 */
      archivedIds: string[];
    }
  /**
   * 会话活跃度快照（列表条目标识 + 历史入口角标的**唯一**数据源）
   *
   * host 在「运行态 / 待处理态」变化时推送**全量快照**（非增量补丁）：
   *   - `runningIds` = 正在跑流的会话（真源 = 宿主会话级运行态表，跨视图重建存活）；
   *   - `pendingIds` = 等用户处理的会话（ask 在途提问 **或** 确认队列有待处理请求）；
   *   - `badgeCount` = 除当前显示会话外的待处理会话数（入口角标数字 = **会话数**而非事项数：
   *     角标的唯一动作是「切到那个会话」，事项数无法表达切哪个）。
   *
   * 为什么不把这些字段塞进 `session_list_data`：列表是**请求-应答**（用户点历史才拉一次），
   * 而活跃度是**实时推送**（每步起止都变）。两处都放 = 静态字段与实时字段双源，必漂移；
   * 且每次活跃度变化都重发整份列表会在用户浏览历史时反复重建菜单 DOM。
   */
  | {
      type: 'session_activity';
      /** 正在跑流的会话 id */
      runningIds: string[];
      /** 等用户处理的会话 id（ask 未答 / 确认未裁决） */
      pendingIds: string[];
      /** 入口角标数字（当前显示会话不计入：它的待处理已在屏上可见） */
      badgeCount: number;
      /**
       * sid → 展示名（真源 = 宿主 sessionTitleFor，与工作台标题同源）
       *
       * 供派活会话卡显示「派给哪个会话」：webview 侧无 SessionMeta 读口，标题只能由宿主
       * 随本快照投影下发。只收遍历面内的会话（与 runningIds 同源），改名后随下次快照刷新。
       */
      titleById: Record<string, string>;
      /**
       * 被助手会话盖章启动的工作会话（对话流内穿插会话卡的存在性真源，DISPATCH-CARD-INLINE-1；
       * 位置锚点不在此协议内，webview 现场从触发轮事件解析）
       *
       * 按助手会话算：`dispatchedBy.from === 助手会话` 的会话，本进程取创建者账本、
       * 重启后取轮次反查。名字逐条走宿主 sessionTitleFor 真源（不依赖 titleById 的遍历面，
       * 会话存在性快照按 sid 去重（名字只给展示用）；**卡片身份不在本协议内**——
       * 助手对话按 `(sid, roundId)` 出多张同名卡，轮锚点由 webview 现场从事件解析。
       */
      dispatchedSessions: Array<{ sid: string; title: string; via: 'delegate' | 'create' }>;
    }
  /**
   * Chat Panel Provider 列表同步（底部模型下拉框的数据）
   *
   * 扩展侧在渲染/切换时推送最新 Provider 列表及激活状态，
   * webview 下拉框据此刷新选项。
   * limitTokens = 该 Provider 的上下文窗口上限（宿主经内核 resolveContextWindow 解析：
   * 用户 per-LLM 配置的 contextWindow，未配置回落内核默认窗口）——webview 据此在
   * 首轮对话前实时渲染输入区上下文占用条的容量上限，不重复引入内核默认值。
   */
  | {
      type: 'chat_providers';
      providers: {
        name: string;
        displayName: string;
        contextWindow?: number;
        limitTokens: number;
        /**
         * 该 Provider 是否声明视觉能力（IMG-2 Q3：上传按钮置灰判据的唯一来源）。
         * SSOT = 宿主 DTO `LlmProviderConfig.supportsVision`，本字段只是**投影**——
         * webview 不维护第二份能力位（按钮置灰态与设置面板复选框同源同值）。
         * 缺省 = 未声明（按钮走置灰态，点击跳设置）。
         */
        vision?: boolean;
      }[];
      activeName?: string;
    }
  /**
   * 通用提示条（低扰 info / 错误级 error）
   *
   * 由 extension host 转发的非消息区通知，webview 用同一提示条分级呈现：
   *   - info：记忆召回/沉淀、上下文截断、记忆冲突等低扰信息（短暂显示）
   *   - error：会话异常/恢复失败/确认超时等错误级反馈（醒目、停留更久）
   * 统一走提示条而不插入消息区，避免污染对话历史。
   * 注：运行时的「已召回 N 条 / 已沉淀：xx」提示由 webview 解析 process_event 本地派生，
   * 不经本消息通道（记忆活动走 ProcessEvent 单源）。
   */
  | {
      type: 'notice';
      level: 'info' | 'error';
      message: string;
      /** 时间线第三类事件「决策记录」标记（C2）：批准/拒绝/超时自动拒，只记工具面+裁决结果，不记载荷 */
      kind?: 'decision';
    }
  /**
   * 记忆命中明细（HOST-S3-1 / MEM-EVENT-2）：LLM 经 search_memories 查询记忆命中 → 宿主监听
   * 内核 memoryRecalled 事件后**透明转发**（宿主零加工），webview 把明细挂进**对应那次
   * search_memories 调用的工具折叠块**（按 toolCallId 配对；一次调用一块，块内按 id 去重）。
   *
   * 实时专属：内核 processEvents 落盘轨无此事件 ⇒ 重放历史轮不渲染（诚实降级，
   * 「无数据源的段不得新造」——不伪造重放数据源；本次挂载位迁移不改变该边界）。
   * hits 可选 = 跨 dist 契约：4.0.x 内核不发此字段，webview 收到缺 hits 的本消息时
   * **单点降级**为 notice 条数提示（降级逻辑收敛在 webview 渲染层，宿主只转发）。
   * id 字段为 S3-3 反馈通道寻址键（data-memory-id，✕ → memory_delete 软删）。
   * toolCallId 可选 = 配对键（4.1.x 内核起可选透出）：存在且**目标工具行已在 DOM**时明细
   * 收进该行折叠体；缺失 / 行未就绪 → 回退轮次级聚合行（信息不丢，位置退回旧行为）。
   */
  | {
      type: 'memory_hits';
      count: number;
      query: string;
      /** contentPreview 可选 = 跨 dist 契约：4.x 内核 hits 元素无此字段，webview 容错缺失回退 name */
      hits?: { id: string; name: string; source: string; contentPreview?: string }[];
      toolCallId?: string;
    }
  /**
   * Chat Panel 当前激活角色包（消息区顶部角色徽章数据）
   *
   * 面板为通用对话宿主，定位由内置角色包承载。host 在就绪回放时推送，
   * webview 据此在消息区顶部渲染角色徽章——主动可见：用户始终知道当前用哪个角色
   * （不依赖角色匹配事件，避免普通对话不匹配时徽章永远不显示）。
   */
  | {
      type: 'chat_role_pack';
      rolePack: string;
      /** 角色性格特征简要，用于徽章/顶栏展示（可选，无 trait 时不展示） */
      traits?: Record<string, number>;
      /** 当前 activePack 作为组长的队伍（可选；无队伍或非组长时 undefined）
       *  team.members 已由内核走 activeTeamMembers 截断（超限不参与），
       *  保证宿主 UI 看到的参与名单与内核会议实际消费一致（SSOT）。 */
      team?: { leader: string; members: readonly string[] };
    }
  /**
   * Chat Panel 角色包列表（身份条角色切换下拉的数据）
   *
   * 由 host 在就绪回放时推送：全部角色包（displayName 供下拉展示）+ 当前激活名。
   * description 为角色包定位描述（manifest.description，可选）——供下拉列表展示副标题，
   * 让用户"查看内置角色包"时能读懂每个包的定位再决定切换。
   * webview 据此渲染身份条角色选择器选项；activeName 变化时高亮当前项。
   */
  | {
      type: 'chat_role_packs';
      packs: { name: string; displayName: string; description?: string }[];
      activeName: string;
      /** 记录里请求但已解析不到的角色包名（当前正用默认角色）；UI 常驻显示差异，缺省不显示 */
      unavailableName?: string;
    }
  // ─── 角色管理面板消息 ───
  /** 角色能力项（capability 为中立能力名「域:动作」，label 为中文可读文案，由 host 生成） */
  | {
      type: 'roles_loaded';
      packs: {
        name: string;
        displayName: string;
        description?: string;
        /** 来源层：builtin=内置（configDir/role-packs），user=用户（globalStorageUri/role-packs），
         *  project=项目级（<workspaceFolder>/.memora/role-packs） */
        source?: 'builtin' | 'user' | 'project';
        /** 能力面三态判定结果（host 单点派生；webview 只渲染，不裁决） */
        capabilityState: CapabilityStateDto;
        /** 角色性格特征（从 persona.md frontmatter traits 解析，0-1 数值） */
        traits?: Record<string, number>;
        /** 接手衔接提示词（带入对话时预填的特色话术） */
        handoffPrompt?: string;
        /** 关键策略指示器（从内核完整策略提取的 UI 友好摘要） */
        strategyHint?: RoleStrategyIndicatorDto;
        /** 拟人化类型（tool_assistant=工具型 / companion=陪伴型） */
        interactionType?: 'tool_assistant' | 'companion';
        /** 版本号 */
        version?: string;
        /** 兜底契约包标记（BUILTIN_FALLBACK_PACK，宿主 UI 禁删） */
        isFallback?: boolean;
        /** manifest 校验问题（健康徽章数据源，镜像 skills_loaded 的 SkillIssueDto 结构） */
        issues?: readonly RoleIssueDto[];
      }[];
      /**
       * 组（会议名单）：组长 + 组员（宿主用户级数据）。
       * 受损组附加检测字段（读期派生视图，不落盘）：leaderMissing=组长已卸载（遗留队伍），
       * missingMembers=已卸载组员名单（缺员）。健康组不带标记字段。
       */
      teams: {
        leader: string;
        members: string[];
        leaderMissing?: boolean;
        missingMembers?: string[];
      }[];
      activeName: string;
      /**
       * 用户级「新建会话默认角色包」名（空串 = 未设置，新建会话落内核兜底包）。
       * 与 `activeName` 语义分离：activeName = 当前会话/草稿的激活角色；
       * defaultName = 仅影响**此后新建**会话的默认，改它不追溯已有会话。
       */
      defaultName: string;
      /**
       * 小组会议组员数量上限（SSOT 下发）：由宿主从内核常量
       * `MAX_TEAM_MEMBERS` 透传——webview 运行在浏览器沙箱，不可直连内核包，
       * 故经本字段下发，UI 侧禁止另写字面量。
       */
      maxTeamMembers: number;
      /**
       * 策略键面（纯数据，全局一份几百字节）：内核 describeStrategyKeys() 透传——
       * 键名/控件形态/枚举值域/数值区间。SSOT：键面唯一来源在内核（strategyKeys.ts），
       * 宿主零清单维护，内核加键自动跟随；缺省（旧载荷）= 编辑模式不可用。
       */
      keyface?: StrategyKeyFace[];
      /**
       * 内置工具候选清单（SSOT 透传）：内核 listBuiltinToolFaces() 的派生投影，
       * 供角色包编辑 UI 的 disableTools 画可点选工具面板（勾选即填入文本框）。
       * 只含内置工具，非全集——宿主注册 / MCP / 包内工具不在内，故保留手输。
       * webview 沙箱不可直连内核，故由此下发；缺省（旧载荷）= 不画候选面板，手输仍可用。
       */
      builtinToolFaces?: readonly BuiltinToolFaceDto[];
    }
  /**
   * 角色包键面配置详情（对 roles_detail 的应答；roles_save 成功后复用回发新原文）
   *
   * strategy 为 manifest 原文该段（未装配合并、仅含显式声明的键）——
   * 未声明的键不渲染 = 走默认值，不是「留空」。source 供弹窗区分只读（内置）/可编辑（用户）。
   */
  | {
      type: 'roles_detail_data';
      name: string;
      source: 'builtin' | 'user' | 'project';
      /** manifest 原文 strategy 段（阶段 → 键 → 原始值）；未配置或缺省 = 全走默认 */
      strategy?: Record<string, Record<string, unknown>>;
    }
  // ─── 大模型配置面板消息 ───
  /** Provider 列表加载完成（apiKey 为脱敏值，供展示） */
  | {
      type: 'cfg_loaded';
      providers: LlmProviderConfig[];
      activeName: string | undefined;
      backgroundName?: string;
    }
  /** 配置操作结果（保存/删除/设当前/测试） */
  | {
      type: 'cfg_result';
      ok: boolean;
      message?: string;
      action: 'save' | 'delete' | 'set_active' | 'test';
    }
  // ─── 记忆管理面板消息 ───
  /**
   * 记忆列表加载完成（对 memory_load 的应答）
   *
   * host 返回按 accessedAt 降序的记忆列表 + source 分布统计；agent.memory 未就绪时
   * memories 为空、stats.total 为 0，webview 渲染空态引导。
   */
  | {
      type: 'memory_loaded';
      stats: MemoryStatsDto;
      memories: MemoryItemDto[];
    }
  /**
   * 记忆搜索结果（对 memory_search 的应答）
   *
   * hits 为 searchByKeyword 命中（带 accessedAt），content 为截断预览
   * （与列表的全文 content 区分——搜索场景看相关性即可）。
   */
  | { type: 'memory_search_result'; query: string; hits: MemoryItemDto[] }
  /**
   * 记忆列表翻页结果（对 memory_page 的应答）
   *
   * page 与请求页一致（webview 据 pager.getPage() 竞态校验，防滞后响应覆盖新页）。
   */
  | { type: 'memory_page_result'; page: number; items: MemoryItemDto[] }
  // ─── 记忆治理：删除/恢复结果 + 回收站列表 ───
  /**
   * 删除记忆结果（对 memory_delete 的应答，双接收方 = settings / chat）
   *
   * ok=true：settings 接收方刷新回收站（若展开，host 已刷列表 + 治理统计）；
   * chat 接收方按 data-memory-id 全局摘除命中行（host 不刷列表）。
   */
  | { type: 'memory_deleted'; ok: boolean; id: string; message?: string }
  /**
   * 恢复记忆结果（对 memory_restore 的应答）
   *
   * ok=true 时 host 已恢复并刷新；webview 据此重新拉取回收站列表（若展开）。
   */
  | { type: 'memory_restored'; ok: boolean; id: string; message?: string }
  /** 回收站列表加载完成（对 memory_recycle_load 的应答） */
  | { type: 'memory_recycle_loaded'; items: MemoryItemDto[] }
  /**
   * 永久删除回收站单条记忆结果（对 memory_purge 的应答）
   *
   * ok=true 时 host 已 writePurge（不可恢复）并刷新回收站/列表/治理；ok=false 显示错误。
   */
  | { type: 'memory_purged'; ok: boolean; id: string; message?: string }
  /**
   * 清空回收站结果（对 memory_recycle_clear 的应答）
   *
   * ok=true 时 host 已物理删除全部软删记忆（不可恢复）；count 为清除数量。
   */
  | { type: 'memory_recycle_cleared'; ok: boolean; count: number; message?: string }
  /**
   * 编辑记忆结果（对 memory_edit 的应答）
   *
   * ok=true 时 host 已 writeUpsert 并刷新记忆列表 + 治理统计（webview 收到后编辑态随
   * 卡片重建自然消失）；ok=false 时 webview 显示 message 错误提示。
   */
  | { type: 'memory_edited'; ok: boolean; id: string; message?: string }
  // ─── 记忆治理面板消息 ───
  /**
   * 记忆治理数据加载完成（对 governance_load 的应答）
   *
   * 含活跃数 / 回收站（软删除）数 / 来源分布。agent.memory 未就绪时
   * active/deleted 为 0、bySource 为空，webview 渲染全零统计。
   */
  | { type: 'governance_loaded'; stats: GovernanceStatsDto }
  /**
   * 记忆治理操作结果（对 governance_cleanup 的应答）
   *
   * ok=false 时 message 为失败原因；成功时 message 为操作摘要。
   * webview 据此在治理区展示结果提示，并重新拉取治理数据与记忆列表。
   */
  | { type: 'governance_result'; ok: boolean; message?: string; action: 'cleanup' }

  // ─── 设置面板消息 ───
  /**
   * 切换设置面板的子选项卡（host → webview 指令；tab 清单真源 = settingsTabs.ts）
   *
   * `addProvider`（MODEL-PICKER-ADD-1）：与上行 `open_settings_tab` 同名的可选标记，
   * 由 ready 握手缓冲透传；webview 切页后据此触发既有 `#btnAdd` 展开新增弹窗。
   */
  | { type: 'settings_switch_tab'; tab: SettingsTab; addProvider?: true }
  /**
   * MCP 服务器状态（host 主动推；**列表基线 = 配置原值，状态 = 运行态 ∪ 失败表**）
   *
   * 两个真源分工（混用必错，本页两版各错一次）：配置回答「该有哪些」，运行态回答
   * 「实际到了哪」。只按运行态出列表会漏掉「配了但还没装配」的台（设置页先于对话面板
   * 打开时列表谎报空态）；只看运行态又会把「配了但起不来」的整条抹掉。合并逻辑单点在
   * 宿主 `runtime.getMcpServerStatus(configured)`，面板只渲染不判断。
   *
   * 推送时机（无独立「拉取」消息——2026-10-24 协议治理：原 mcp_status_load 通道并入
   * ready 握手的统一推送，省一条通道）：设置面板 ready 握手 / Agent 装配完成 /
   * MCP 配置热更生效 / `mcp_write` 写回后 / 运行态变化（启动失败、连接断开、重启）经
   * 状态监听器回推。
   * 空数组 = **没有任何配置**（合法空态，面板按空态文案渲染）；「配置在但运行态没追平」
   * 不是空数组——那是 `pending`（待接入）态。
   *
   * `omitted` **必填**（不给可选缺省）：`servers` 只包含「有寻址键」的条目，缺 name 与
   * 重名的两类**整条不在列表里**。少了这份计数，面板上「配置 2 条、显示 1 条」和
   * 「配置 1 条」渲染完全一致（2026-10-24 实测：两类都是静默消失，只留一行 logger.warn）。
   * 必填 = 每一个发送点都被迫面对这件事（漏传是编译错，不是悄悄少说一句）。
   *
   * `ack` 只有「写操作的收尾回推」才带（见 {@link McpWriteAckDto}）：ready 握手 / 热更 /
   * 运行态变化触发的推送没有它。视图只认领 `reqId` 对得上的那一条。
   */
  | {
      type: 'mcp_status';
      servers: McpServerStatusDto[];
      omitted: McpOmittedDto;
      ack?: McpWriteAckDto;
    }

  // ─── 技能管理面板消息 ───
  /** 全局技能列表加载完成（对 skills_load 的应答） */
  | {
      type: 'skills_loaded';
      skills: SkillDto[];
      /**
       * 禁用集里**未匹配任何技能**的名字：即用户填进 `memora.disabledSkills`
       * 但三源清单（内置/角色包/用户）中找不到对应技能的名字。供设置页渲染非阻断提示——语义是
       * 「未找到需要禁用的技能」（如实报告匹配结果），不是「用户写错了」（不归咎、允许提前
       * 禁用尚未安装的技能）。判定真源 = `listVisibleSkills` 聚合结果（与 UI 展示同一份名单）。
       */
      unmatchedDisabled?: string[];
      /**
       * 本会话钉住的技能名（会话元数据真源的**单向回种**）
       *
       * 只在对话面板推送时可能带（切会话/重开面板后回种 composer）；技能管理面板忽略它。
       * 只有 name、不带 DTO——显示状态一律按本消息同批的 `skills` 现查（**禁用优先**：
       * 同批里 `disabled` 的技能 chip 必须标「已禁用」）。名字不在同批 `skills` 里 ⇒
       * webview 渲染灰色「已失效」，**不得静默过滤**（静默消失 = 用户以为自己没锁）。
       */
      pinnedSkillName?: string;
    }
  /** 渐进披露：技能正文响应（对 skills_read_content 的应答） */
  | { type: 'skill_content'; skillName: string; content: string }
  // ─── 对话输入区消息（预填 / 引用 / 焦点 / 上下文注入 / 润色回执） ───
  /**
   * 预填输入框（角色 handoff 上下文传递）
   *
   * host 在 roles_handoff 切换激活角色包并聚焦对话视图后，推送一句"以新角色视角继续"的
   * 提示文案填入对话输入框（不自动发送，用户可编辑后回车）。复用 chat 面板 post 通道；
   * 对话视图未就绪时由 chatPanel 缓冲，待 webview ready 后补发（消除时序竞态）。
   *
   * `append` = 写入方式分流（同一条通道，零新 type；先例同 `general_setting` 的 kind 分流）：
   * - 缺省 / false：**覆盖**——角色 handoff 就是换掉整段上下文，旧文案必须让位；
   * - true：**追加**到现有草稿之后（换行分隔，不覆盖、不抢内容）——A9「停止 = 撤回排队」
   *   用它把被停止清掉的排队文本原路送回。之所以复用本通道而非新开一条：落点完全相同
   *   （都是"把宿主手里的文本放进输入框"），差别只在覆盖语义，属同操作的两种 mode；
   *   协议通道计数已贴治理阈值，不为一个布尔再开一条通道（见 protocolGuard 沿革）。
   *   清队列的点在宿主（`queuedInputFeature.recall`，由运行控制域 `handleStop` 在 abort
   *   之后调用），停止可由面板 / 手机 / 主控 / 工具任一入口发起 ⇒ 只有宿主知道"这次撤回了
   *   哪条"，故由宿主推、webview 只回填。
   */
  | { type: 'prefill_input'; text: string; append?: boolean }
  /**
   * 宿主→webview 推送文件/目录引用（右键「添加到对话」触发）：webview 把 refs 挂到
   * 输入盒上方气泡行，发送时随 input 消息的 refs 字段带走（仅挂引用，不注入内容）。
   * webview 未就绪时由宿主 _pendingRefs 缓冲，ready 后补发（与 prefill_input 同构）。
   *
   * `source?: 'mention'`（HOST-CTX-1）：标记本轮 refs 来自输入框 @ 提及通道——webview
   * 收到时须撤掉输入框里触发 QuickPick 的那个 '@' 字符（否则键入的 @ 残留在正文里）。
   * 右键/右键批量等其余入口不携带该字段（不撤除，防止误删正文里合法的 @ 字样）。
   * @ 提及触发时 webview 未就绪的退化路径不带 source（ready 补发后 @ 不撤——无害：只是多留一个字符）。
   */
  | { type: 'addRef'; refs: ChatRef[]; source?: 'mention' }
  /**
   * 宿主→webview：把焦点还给主输入框（HOST-CTX-16）
   *
   * 场景：@ 提及 QuickPick 收场后（确认选中 / Esc 取消两条路）——QuickPick 是宿主
   * 全局 UI，开启时焦点被它拿走，收场后 VS Code **不会**自动还给 webview 里的输入框
   * ⇒ 用户想继续打字得先用鼠标点一下输入框。宿主在 QuickPick dispose 后发本消息。
   * webview 只 focus、不改文本（@ 撤不撤归 addRef 的 source='mention' 分支——焦点
   * 与文本是两个关注点，不混在一条消息里）。通知类消息，无回复。
   */
  | { type: 'focus_input' }
  /**
   * 活动文件投影推送（E→W）：当前打开文件是否进本轮上下文、以指针还是注入正文
   *
   * 推送时机（宿主侧三处，同一份快照派生，不各算一遍）：
   *   ① 活动编辑器切换 / 文档内容变化（含未保存标记翻转）——空闲态显示；
   *   ② webview ready（重建后补推，否则折叠展开一次 chip 就消失）；
   *   ③ 每次发送后——用**本轮实际使用的快照**回推，保证「你看到的 = 发出去的」。
   * webview 未就绪时无需缓冲：②承担补齐（状态可随时由宿主重算，不像 refs 是用户输入）。
   */
  | { type: 'active_file'; projection: ActiveFileProjection }
  /**
   * 挂载一枚注入型上下文 chip（E→W，HOST-CTX-4）
   *
   * 由宿主 @ 提及 QuickPick 里的**特殊关键字项**（label / description 值真源 =
   * `shared/injectionSourceMeta.ts`）选中后发出，
   * 与 `addRef` 同构（宿主发、webview 挂），但**刻意不复用 `addRef`**——`ChatRef`
   * 的契约是「只挂指针不携内容」，把注入源塞进去会当场破掉该不变量（CTX-4 前置边界）。
   *
   * 挂载是**幂等**的：同一 `source` 重复挂载保持一枚（身份判据 = 来源枚举，不是内容
   * 哈希——瞬态数据每轮内容都变，哈希判据会把「新一轮」误判为重复吞掉）。
   *
   * `via: 'mention'` 与 `addRef` 的 `source: 'mention'` **同义**（入口通道标记）：本条由
   * @ 提及通道触发，webview 收到后撤掉输入框里那个 '@'（只选了关键字项时若不撤，'@'
   * 会当正文一起发出去）。字段名不能也叫 `source`——本消息的 `source` 已是**来源枚举**。
   */
  | {
      type: 'add_injection';
      source: Exclude<InjectionSource, 'active-file'>;
      via?: 'mention';
    }
  /**
   * 本轮注入汇总回推（E→W，HOST-CTX-4 ②）：按源分项 + 合计
   *
   * **只在发送后推一次**——token 数只有在发送时刻才量得准（此刻内容已在手，零额外读取）；
   * 实时投影（每击键）刻意不发 ⇒ 不为显示需求恢复惰性读取（CTX-3 收尾的同款纪律）。
   * 呈现落点：上下文圆环 hover 卡片底部「本轮注入 N」回执行（分项明细同屏，2026-10-21
   * 由输入条状态区徽记迁入——真机反馈瞬态回执混在稳定身份徽章行里突兀，且它与圆环
   * 同属预算域）；活动文件 chip 的徽记也读本消息（渲染两处、数据一次）。
   *
   * ⚠️ 与 `active_file` **同批发且本条在先**（sendInput 内相邻两行）：本消息只把数字
   * 「预备」下来，由紧随其后的 `active_file` 投影认领后才上 chip——顺序颠倒 chip 就借
   * 不到本轮数字；而中途（编辑器切换等）不带本消息的投影推送一律清零，不借用上一轮
   * 的数字给新文件（数字错配比不显示更坏）。
   */
  | { type: 'injection_summary'; summary: InjectionSummary }
  /**
   * 输入框文本润色结果（对 polish_input 的应答）
   *
   * ok=true 时 text 为润色后文本，webview 替换输入框内容；
   * ok=false 时 message 为失败原因（如超时、润色服务不可用）。
   * requestId 与请求对应；缺省只可能来自旧调用链，新视图不据此认领。
   */
  | {
      type: 'polish_input_result';
      ok: boolean;
      text?: string;
      message?: string;
      requestId?: string;
    }
  // ─── 安全/写入审批消息（E→W 方向） ───
  /**
   * 确认请求（E→W：内核触发任一确认时，由 host 推送到 chat webview）
   *
   * 触发面 = 命令执行（classifyCommand 需确认档）/ 脚本与代码执行（confirmScripts）/
   * guest 模式写入。**写文件（owner 模式）不再触发**（2026-11-06 E4 批 4：写文件一律直接落盘，
   * 前后台一致）。webview 渲染审批卡（目标文件、工具名、diff 预览），用户点击确认/拒绝后
   * 发送 write_confirm_answer 回传结果。协议名沿用 write_* 历史命名（改协议面 = breaking，不值）。
   */
  | {
      type: 'write_confirm_request';
      requestId: string;
      targetPath: string;
      tool: string;
      description?: string;
      permission: string;
      beforeContent?: string | null;
      afterContent?: string;
      /**
       * 本审批卡是否有 diff 对比域（判据归内核 `WriteConfirmationInfo.hasDiff` 单点，
       * 宿主不再用 beforeContent/afterContent truthy 自猜——命令/代码/脚本执行三类恒 false，
       * 即使载荷意外带了内容字段也不渲染 diff 域）。
       */
      hasDiff: boolean;
      /**
       * 本请求的超时时长（ms）——真源在宿主 `CONFIRM_TIMEOUT_MS`，**透传供 webview 投影倒计时**。
       * webview 侧不得自算超时（自算即真源双写，末段倒计时会与宿主计时漂移）。
       */
      timeoutMs: number;
    }
  /**
   * 写入审批终结通知（E→W：请求已终结，webview 必须收起卡片）
   *
   * 终结两种来源：①用户点了确认/拒绝（宿主收到 answer）②超时自动拒绝。
   * 不推这条的话，超时场景 webview 不知道请求已死：卡片残留、按钮点了无反应
   * —— 属「终态仍可交互」的僵尸交互，项目纪律不留（对照后台任务行终态去掉「终止」按钮）。
   */
  | { type: 'write_confirm_closed'; requestId: string }
  /**
   * 安全设置状态推送（设置面板加载 / 开关切换后）
   *
   * 只剩执行确认一个开关；写入确认开关已退役（写文件一律直接落盘）。
   */
  | { type: 'security_status'; confirmScripts: boolean }
  /**
   * 常规设置当前持久值回推（ready / 隐藏转可见 / 写入后各推一次）
   *
   * `mode` 由宿主 `responseLanguage.ts` 的判定派生（空 / auto = 自动，其余 = 手动），
   * webview 只读回显、不自行判 `auto` 字面量——判定唯一在宿主那一个函数。
   */
  | { type: 'general_setting'; kind: 'answerLanguage'; mode: 'auto' | 'manual'; value: string }
  | { type: 'general_setting'; kind: 'attentionSound'; value: boolean }
  | { type: 'general_setting'; kind: 'showMetrics'; value: boolean }
  | { type: 'general_setting'; kind: 'chatTextScale'; value: string }
  /**
   * 远程控制页状态回推（ready / 转可见 / 动作执行后各推一次）
   *
   * 与上行 `remote_settings`（动作意图）共用 type 字面量；本侧只承载状态快照，
   * 字段缺省即如实表达「当前没有」（如未启动时无端口 / 无口令）。
   */
  | { type: 'remote_settings'; status: RemoteSettingsStatus }
  /**
   * 角色权限页快照回推（S1b · ready / 隐藏转可见 / 每次写挂载表后 / 挂载或 MCP 配置变更后）
   *
   * 与上行 `role_permissions` 动作共用 type 字面量；载荷由宿主从角色包目录 + 挂载表 +
   * MCP 运行态 + 用户级技能池派生，webview 只渲染、不裁决。
   */
  | { type: 'role_permissions'; snapshot: RolePermissionsSnapshotDto }
  /**
   * 会话授权快照回推（S2 · 输入区轻入口打开 / 授权变更 / 切会话清空 / MCP 连接态变更）
   *
   * 与上行 `session_grant` 动作共用 type 字面量；`granted` 非空则输入区常驻 pill。
   */
  | { type: 'session_grant'; state: SessionGrantStateDto }
  /**
   * 白名单额外允许路径状态推送（设置面板加载时推送当前列表）
   *
   * 由 host 在 settings 视图 ready / 增删后推送，webview 据此渲染列表。
   * projectPath 用于渲染只读基准行；paths 为用户额外目录数组（不含基准根）。
   */
  | { type: 'allowed_paths_status'; projectPath: string; paths: string[] }
  /**
   * turn 投影更新（状态 + 重放的 SSOT 通道）
   *
   * 承载 turn 的**状态职责 + 重放职责**：webview 侧只维护 `rounds` + `state` 两个容器，
   * UI 一律由 render(rounds, state) 派生。正文流式仍走 chunk 增量通道（唯一允许的局部优化，性能）。
   * `pendingQueue` 是待发送区渲染真源：宿主投影 turn 时顺带携带当前内核 interject 队列快照；
   *   可选字段，缺省 = 不刷新待发送区。
   * `replay` 区分重放快照与运行时投影：rounds-based 会话回放由单条 `turn_update` 承载全量
   *   rounds，webview 收到 `replay:true` 才整批重建；缺省 = 运行时投影（rounds 仅作骨架/后续
   *   重建备用，不触发整批渲染，杜绝 settle 重绘重复）。
   *   之所以必须显式 discriminator：运行时投影 phase 也会过 settled 且 rounds 常在，
   *   单靠 phase/reason 无法区分「重放快照」与「每次运行态投影」。
   */
  | {
      type: 'turn_update';
      rounds: RoundView[];
      state: TurnState;
      pendingQueue?: readonly string[];
      /**
       * 默认档排队区投影（宿主会话级队列快照；缺省 = 不刷新）
       *
       * 与 `pendingQueue`（内核 interject 队列，写当前轮）刻意分开——两者归属与收场语义不同，
       * 合并即语义偷换（方案 F6）。webview 自带 text，撤回可乐观回填输入框。
       */
      queuedInputs?: readonly QueuedInputView[];
      /**
       * 显式「补充到本轮」按钮是否可用（INPUT-DUAL-TRACK-1 分期 3 · A3/A5/A7）
       *
       * 由宿主按 `!isRoundSettled(最近轮)` ∧ ¬waiting(ask) ∧ ¬waiting(pause) 算出；
       * webview 只读本布尔，不复制内核终态判据（SSOT）。缺省 = 隐藏（旧宿主兼容）。
       * confirm-pending 不在排除项内（A7：interject 进内核队列等审批后消费）。
       */
      canSupplement?: boolean;
      /** true = 会话重放快照，webview 整批重建 rounds；缺省 = 运行时每步投影 */
      replay?: boolean;
    }
  /**
   * 网页搜索引擎状态推送（设置面板加载时推送当前选择）
   *
   * 由 host 在 settings 视图 ready / 用户修改后推送，webview 据此渲染下拉选中项。
   */
  | { type: 'search_engine_status'; engine: SearchEngineSetting }
  /**
   * 会话归档模式状态推送（设置面板「常规」选项卡下拉的回显真源；2026-11-25 自记忆卡迁入）
   *
   * 推送时机：settings 视图 ready 握手 + 用户切换后回推。mode = 用户级设置
   * memora.archiveMode 的持久值（与 search_engine_status 同口径：下拉反映偏好，
   * 运行时热更新失败的顺延语义由 notice 说明，不伪造「已生效」）。
   */
  | { type: 'archive_mode_status'; mode: ArchiveMode }
  /**
   * 会话归档模式**运行时**真值推送（chat webview「移入留存区」按钮文案的回显真源）
   *
   * 与上方 `archive_mode_status`（**持久偏好**，设置面板下拉用）**刻意分开，不可复用**：
   * 偏好保存后运行时可能顺延未生效（内核 assertNotBusy 拒切 → 轮终补执行），两者此刻不同值；
   * 按钮文案必须反映**点击时真实发生什么**（运行时），用偏好值会在顺延窗口内说谎
   * （文案说「归档并留存」、点击却只留存）。
   *
   * 推送时机：chat webview ready + `archiveModeChanged` 事件（内核 setArchiveMode 成功）。
   * 真源 = `agent.getArchiveMode()`（宿主不维护副本镜像）。
   */
  | { type: 'chat_archive_mode'; mode: ArchiveMode }
  /**
   * 自定义搜索引擎清单推送（设置面板加载时先于 search_engine_status 推送当前配置，
   * 供 webview 渲染下拉选项与编辑器）
   */
  | { type: 'custom_search_engines_status'; engines: CustomSearchEngineConfig[] }
  /** 自定义搜索引擎验证结果回传（对应 custom_search_engine_test 请求） */
  | { type: 'custom_search_engine_test_result'; result: SearchEngineTestResult }
  /**
   * 「恢复初始状态」执行结果（设置面板「安全」tab 按钮的回执）
   *
   * 由 host 在 reset_user_data 处理完成后推送。三态：
   *   - ok=true：清理已提交、窗口即将重载（webview 保持按钮禁用）；
   *   - cancelled=true：用户在确认弹窗选择取消（webview 恢复按钮，中性提示，非错误）；
   *   - 其余 = 失败（webview 恢复按钮 + 错误提示，host 侧各步骤幂等可重试）。
   * ⚠️ 取消与失败必须分开——把取消显示成红色错误是谎报状态（用户主动取消不是故障）。
   */
  | {
      type: 'reset_user_data_result';
      ok: boolean;
      cancelled?: boolean;
      message?: string;
      /** 回执对应的清理范围（webview 据此恢复**被点的那一个**按钮，不能恢复错按钮） */
      scope?: UserDataResetKind;
    }
  /**
   * 未确认文件改动快照（对话区常驻条数据源 · DIFF-1）
   *
   * 推送**两个时机缺一即漏面**（项目里踩过四次的「时间面」漏面）：
   *   ① 改动集变化时（新增/更新/确认/回退/淘汰）；
   *   ② webview ready 回放时**补推一次**——否则关掉面板再打开，常驻条凭空消失。
   * `count === 0` 时 webview 隐藏常驻条。
   * `files` 为**相对项目根**的路径清单（供 title 悬停展示；不下发绝对路径，避免在 UI 暴露无关信息）。
   * 真源 = 宿主 `FileChangeTracker`（webview **不自维护计数副本**，只按收到的快照渲染）。
   */
  | { type: 'file_changes'; count: number; files: string[] }
  /**
   * 后台任务快照（后台任务浮层数据源 · CMD-1 阶段 2）
   *
   * 真源 = 内核 `agent.listBackgroundTasks()` 的只读投影；**webview 不自维护副本**。
   * `items` 为空 → webview 隐藏后台任务条（无任务时零占用）。
   * 推送时机 = 宿主侧多个事件点（无定时器、无轮询）：`step_boundary`（任务刚启动）/
   * `background_report`（turn 终态批量变化）/ `background_kill` 处理后回推 /
   * 内核 `backgroundTaskSettled` 事件（turn 结束后自然终态）/ webview ready（force，
   * 重建对齐）/ 会话切换重投影 / 收起终态行等。各点共用 `postBackgroundTasks()` 的
   * **内容签名去重**——快照未变不推，kill 导致的「条数不变而状态变」也能被捕获。
   */
  | { type: 'background_tasks'; items: BackgroundTaskView[] }
  /**
   * 插话丢弃信号（边沿事件 · 吸收时上屏机制的另一半）
   *
   * 语义二分：队列条目消失只有两种原因——**消费**（内核 step 边界吸收 → appendUserMessage
   * 落盘入史）与**丢弃**（删除/清空/停止放弃 → 蒸发，不落盘）。快照 diff 只能看出「消失」，
   * 区分不出原因；本事件由宿主在**全部丢弃路径**（remove_pending_item / clear_pending_queue /
   * handleStop 放弃暂停检查点）显式发出，载荷 = 被丢条目文本。
   * webview 以此把「消失条目」分流：命中本事件载荷 = 丢弃不上屏；未命中 = 消费 → 上屏「你补充」行。
   * **时序契约**：宿主必须先 post 本事件、后 post 携带新队列快照的 turn_update（同一 handler
   * 内顺序调用，postMessage FIFO 保证到达序）——webview 的丢弃缓冲按帧消耗，乱序 = 误上屏。
   */
  | { type: 'pending_discarded'; items: string[] }
  /** 作品投影视图状态（对 work_projection(load) 的应答，也是四个重推面的统一推送格式） */
  | { type: 'work_projection'; state: WorkProjectionViewState }
  /**
   * 工作台全量快照（E→W）
   *
   * 只在 `ready` 握手与可见期刷新时整份重发：工作台面板**不保活**（隐藏即销毁
   * webview 上下文），任何增量 / 补发机制都会与「重建后全量回放」形成第二套状态。
   * `jobs` 为空数组 = 空态（webview 显示「还没有交给助手的活」，不摆空表格）。
   */
  | { type: 'workbench_snapshot'; snapshot: WorkbenchSnapshot };

/**
 * 后台任务 UI 投影（**Pick 约束**——改内核字段名即编译报错，禁另立第二套字段）
 *
 * 刻意**不含 `result`**：命令输出体量可至 KB~MB 级，UI 不呈现输出
 * （输出归模型消费，经 `kill_command` / 回流通道给 LLM），避免无谓搬运。
 *
 * `statusLabel` 由 **extension 侧**自持词表填充后下发（SSOT-OWNERSHIP-1：内核只出状态值域
 * `BackgroundTask['status']`，展示文案归消费者；内核那张中文表已退出公开面）——走协议只为
 * **避免 webview 值导入内核包**（webview 侧只做 type import，值导入会把内核打进 bundle）。
 *
 * ⚠️ **2026-10-04 自审订正（刀 3）**：初版 Pick 了 `startedAt`，但 UI 三个消费点
 * （命令原文 / 状态标签 / 终止按钮）**零消费它** ⇒ 属于「预支复杂度」的僵尸载荷字段。
 * 已删；真需要「启动时间」来识别卡死任务时按触发驱动再加，不预留。
 */
export type BackgroundTaskView = Pick<BackgroundTask, 'taskId' | 'command' | 'status'> & {
  statusLabel: string;
};

// ─── turn 投影层类型（SSOT）────────────────────────
// 设计源：docs/architecture/turn-runtime-render-ssot.md
// 铁律：RoundView 只能是内核 `Round` 的**投影**（Pick 类型约束）——改 Round 字段名即编译报错，
// 禁止在协议侧另立第二套 Round 字段（并列即腐化）。运行时与重放共用本结构，不走第二套形状。

/** 待回答提问（UI 投影；供 TurnState.waiting(ask) 携带，问答卡渲染真源） */
export interface PendingQuestionDto {
  /** 提问槽位标识（内核 AskQuestion.slot 同源） */
  slot: string;
  /**
   * 题身份（ADR-043 真源 = `ask_user` 工具调用 id，内核 `AskQuestion.askCallId` 同源）
   *
   * 运行时行与盘面行**共用本值** ⇒ 跨面去重可配对（此前运行时自造 `live-input-*`
   * 与内核 `msg-<roundId>-input-<n>` 两个产地永不相遇，不重复渲染只靠时序巧合）。
   * 可选 = 跨 dist 契约（旧内核 dist 无此字段）：缺失时宿主回退批内序号，
   * 仅保「同批不互相吃掉」，无跨面配对语义（真身份恒由内核产出，宿主不自造）。
   */
  askCallId?: string;
  /** 提问原文 */
  question: string;
  /** 候选选项（LLM 提供时） */
  options?: string[];
  /** 是否允许自定义输入（非选项作答） */
  allowCustom?: boolean;
}

/**
 * 单轮 UI 投影 = 内核 Round 的投影（字段不漂移）
 *
 * 运行时（增量生长）与重放（整批重建）产出同一结构，`live` 是两者唯一差异标记。
 */
export type RoundView = Pick<
  Round,
  | 'id'
  | 'userMessage'
  | 'interactiveInputs'
  | 'assistantLog'
  | 'status'
  | 'createdAt'
  | 'completedAt'
  | 'evidence'
  // 输入来源标记（缺省 = 旧数据，读侧按 'user' 解释）；本片只透出数据，渲染属下一片
  | 'origin'
  // 派发归属（谁派来 / 派发还是新建；缺省 = 非助手派发）——真源=`Round.dispatchedBy`，随轮落盘
  // 供手机端按 `(sid, roundId)` 复用「这轮是谁派的」；可选 = 旧轮无此字段（读侧按缺省解释）
  | 'dispatchedBy'
  // 每轮文件改动清单（轮收场快照，主根相对 POSIX 路径；缺省 = 旧数据 / 无改动）
  | 'changedFiles'
> & {
  /** 末段回答（pending 轮无值）；跨暂停-续跑的前序段在 assistantLog */
  assistantMessage?: RoundMessage;
  /** 过程事件（运行时逐条增长，收场后定型；与重放同一渲染函数） */
  processEvents?: ProcessEvent[];
  /**
   * 本轮附件在 webview 里**可直接加载**的 URL 表（键 = `ImageRef.sha256`）
   *
   * 为什么是派生字段、且只能宿主给：`asWebviewUri` 是扩展宿主独有的 API，URL 含
   * origin 与路径编码规则（webview 手拼必错）；而 origin 随视图重建而变 ⇒ **不落盘、
   * 不进任何缓存**，每次投影现算（纯字符串拼接，零 IO）。
   *
   * 键取 sha256 而非下标：附件数组的次序不是契约，sha 才是跨层通用的同一把钥匙
   * （落盘文件名 / 字节缓存键 / 去重键同源）。
   *
   * 缺键（或整字段缺省）= 该附件无预览（视图已销毁 / mime 不在支持集内）。
   * 消费方必须按「无预览」处理，**不得编造地址**——`ImageRef` 本身仍可渲染文字态。
   */
  attachmentUris?: Record<string, string>;
  /**
   * 运行时标记：true = 本轮仍在流式生长（UI 显示骨架 + 停止/暂停按钮）。
   * 收场后置 false，**不落盘**——它是运行时相位而非持久化数据。
   */
  live?: boolean;
};

/**
 * turn 运行时状态（UI 唯一状态源）
 *
 * ⚠️ 内核侧 ask_user 与 pause **刻意不同源**（`InterruptRequest` 队列注释 + 工具分支独立 yield，
 * 见 docs/architecture/pause-ask-resume-design.md），二者不在内核合一套队；
 * 本枚举只在**投影层**把它俩统一为「turn 正在等外部输入」，内核写入路径不动。
 */
export type TurnState =
  /** 无进行中 turn（可发送新提问） */
  | { phase: 'idle' }
  /**
   * 正在生成；roundId 与 chunk.roundId 同源，供同环续接判定。
   * 可选：宿主在流起始投影时（首个 chunk 前）roundId 尚不可知，此刻如实缺省
   * 而非造假占位（webview 骨架不消费 roundId，见 `SkeletonState` 投影）；
   * 流内已知后（`postTurnUpdate(live)`）补填。
   */
  | {
      phase: 'running';
      roundId?: string;
    }
  /**
   * 等待外部输入：pause（用户申请/已生效）与 ask（LLM 提问）UI 形态同构，
   * 差别只在 reason 与是否带 questions。
   * pausePending = 申请在途（step 边界未到）→ 沿用「站台等车」语义，UI 即时切可反悔形态。
   */
  | {
      phase: 'waiting';
      reason: 'pause' | 'ask';
      pausePending?: boolean;
      questions?: PendingQuestionDto[];
    }
  /** 已收场（turn 级；不等于 round 级判据 isRoundSettled） */
  | { phase: 'settled'; roundId: string; status: RoundStatus };

/** 角色策略指示器（从内核 BehaviorStrategy 提取的关键策略摘要，供 UI 渲染图标/徽章） */
export interface RoleStrategyIndicatorDto {
  /** 工具只读模式（readonly=仅只读操作 / full=完整权限） */
  toolReadonly?: 'readonly' | 'full';
  /** 生成温度分组（high=0.8+ / low=0.4- / mid=之间） */
  tempGroup?: 'high' | 'mid' | 'low';
  /** 多步推理模式 */
  reasoningMode?: 'auto' | 'manual';
  /** 摘要聚焦方向（如 'code' / 'creative' / 'general'） */
  summaryFocus?: string;
  /** 单轮输出上限（token，0=不限制） */
  outputLimit?: number;
}

/** 记忆库统计（记忆视图顶栏，对齐内核 AgentStats 扁平化） */
export interface MemoryStatsDto {
  /** 按来源标签分组的记忆数量 */
  bySource: Record<string, number>;
  /** 记忆总数 */
  total: number;
}

/** 记忆治理统计（治理区：对齐 memory.stats + listDeleted） */
export interface GovernanceStatsDto {
  /** 活跃记忆数（未软删除） */
  active: number;
  /** 回收站记忆数（软删除） */
  deleted: number;
  /** 按来源标签分组的活跃记忆数量（供治理区展示分布） */
  bySource: Record<string, number>;
  /** 已被取代的记忆数（supersededBy 非空的活跃记忆，对齐内核 supersede 治理模型） */
  superseded: number;
}

/** 记忆条目（记忆视图列表/搜索结果，host 从内核 Memory/AgentSearchHit 归一化） */
export interface MemoryItemDto {
  /** 记忆唯一标识（${source}:${name} 格式） */
  id: string;
  /** 记忆名称 */
  name: string;
  /** 来源标签（round-summary / profile / work-projection 等） */
  source: string;
  /** 内容（列表=全文；搜索结果=截断预览，供详情展开展示） */
  content: string;
  /** 创建时间（ISO 8601，可选） */
  createdAt?: string;
  /** 最近访问时间（ISO 8601，可选；排序依据 accessedAt 降序，工具命中即 touch 刷新） */
  accessedAt?: string;
  /** 软删除时间（ISO 8601，仅回收站条目携带，可选） */
  deletedAt?: string;
  /** round-summary 摘要类型（preference/fact/decision/intent/general），仅 round-summary 有意义；对齐内核 SummaryType */
  summaryType?: 'preference' | 'fact' | 'decision' | 'intent' | 'general';
  /** round-summary 归属会话标识（${date}-${session}），供会话内/外分层召回 */
  sessionName?: string;
  /** round-summary 归属轮次标识，供互斥轮次排除与回溯 */
  roundId?: string;
  /** 摘要是否已被人工修改（可能与原始对话不一致）；仅 round-summary 有意义 */
  isModified?: boolean;
  /** 写路径取代标记：非 undefined 表示已被更新的摘要覆盖（值为取代它的新摘要 id） */
  supersededBy?: string;
}

/** 技能校验问题项（技能视图逐条展示的不可生效 / 变弱原因，不是技能条目本身——条目见 `SkillDto`） */
export interface SkillIssueDto {
  /** 级别：error=不可生效 / warning=可加载但变弱 */
  level: 'error' | 'warning';
  /** 问题描述（含影响说明，供 UI 错误定位） */
  message: string;
}

/**
 * MCP 工具状态（设置面板 MCP 选项卡的数据面；映射宿主 `runtime.McpToolStatus`）
 *
 * `allowKey` 由宿主现算下发（真源 = `policy.allowlistKey`），**webview 不得自行拼字符串**——
 * 键按「server 原名 + 工具原名」寻址，与模型列表里的派生显示名不同源，手拼必错且错法
 * 是静默失效。面板做成点选，就是要让用户不必知道键长什么样。
 */
export interface McpToolStatusDto {
  /** server 侧原始工具名（调用时回传；allowlist 寻址的一半） */
  originalName: string;
  /** 注册进内核的派生名（模型列表里看到的那个） */
  derivedName: string;
  /** 免确认寻址键（可直接写进 `memora.mcpToolAllowlist`） */
  allowKey: string;
  /**
   * 是否已免确认（**生效态**；真源 = 宿主按「工具级键 ∪ server 级键」派生，不是面板的本地勾选态）
   *
   * 整台免确认打开时，未单独勾选的工具此项为 true（实际不弹窗）⇒ 面板据此把单工具勾
   * 渲染成「已勾 + 禁用」，取消路径只有关掉整台勾一条，避免出现"点了没反应"。
   */
  allowlisted: boolean;
}

/**
 * MCP server 的**配置形状**（`memora.mcpServers` 一项；宿主侧 `McpServerConfig`
 * 直接 `extends` 本接口 ⇒ 字段只有这一份定义，加字段必两边同源）
 *
 * 为什么放 shared 而不是 host/mcp：webview 要画编辑表单，但不能 import 宿主 MCP 模块
 * （那会把 MCP SDK 拖进 webview bundle）。
 */
export interface McpServerDraftDto {
  /** server 名（工具名前缀，须唯一） */
  name: string;
  /**
   * 传输形态（**缺省 = stdio**）；`stdio` 在本机拉起子进程，`http` 连接远程 Streamable HTTP 服务器
   *
   * 只认 `transport`，**不认外部格式的 `type`**：同一语义两个字段名 = 双真源。外部片段里的
   * `type` 只由导入通道映射一次（见 `mcpServerOps.parseImportEntry`）；手写 `type` 由
   * `configProblem` 报错指路。SSE 已定案不做（理由见方案 §5.5-1）。
   */
  transport?: McpTransport;
  /**
   * 拉起命令（如 node / npx / python）；`transport=stdio`（缺省）时必填
   *
   * 类型上可选是 S1 的类型面放开：远程配置在类型层必须能表达出来。运行/保存前的完整性
   * 仍由 `configProblem` 裁决（判据单点），不要用「类型已可选」推断「可以不填」。
   */
  command?: string;
  /** 命令参数 */
  args?: string[];
  /** 追加/覆盖的环境变量 */
  env?: Record<string, string>;
  /** 子进程工作目录（缺省继承扩展宿主） */
  cwd?: string;
  /** 远程服务器地址（`transport=http` 时必填；只认 http/https，非回环地址强制 https） */
  url?: string;
  /**
   * 远程请求头（`transport=http` 时可选）
   *
   * 用户自填、愿意随设置落盘的值（J3）。**OAuth 令牌不走这里**（必须丢 SecretStorage）。
   * 读取点不做字段裁剪 ⇒ 运行时形态可能是脏的，形状校验归 `configProblem`。
   */
  headers?: Record<string, string>;
  /** 是否启用（缺省 true）；false = 不拉起、工具对模型不存在 */
  enabled?: boolean;
}

/**
 * MCP 传输形态的**取值集合（运行期真源）**
 *
 * SSE 不在集合内 = 已定案不做，不是遗漏：SDK 自己标 `@deprecated`、Claude Code 已停收。
 * 重开条件 = 出现「只有 SSE 且无法升级」的具名 server（方案 §5.5-1）。
 *
 * 为什么落成运行期常量而不是只写类型：`package.json#contributes.configuration` 的
 * `enum` 是**第二个真源**（VS Code 设置界面按它渲染下拉），而 JSON 引不到 TS 类型。
 * 有了本常量，`resolveTransportMode` 的校验与设置 schema 的对拍测试都从这里取集合，
 * 加形态时只有这一处要改（漂移由 `mcpConfig.test.ts` 的 enum 对拍钉住）。
 */
export const MCP_TRANSPORTS = ['stdio', 'http'] as const;

/** MCP 传输形态（**只此两种**；由 {@link MCP_TRANSPORTS} 派生，不另写字面量） */
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

/**
 * MCP server 的**运行态**（面板状态点 / 失败原因的唯一判据）
 *
 * 五态的语义边界（勿混）：
 *   - `running`  配置合法、已启用、连接与工具注册都成功（已连接 ≠ 对模型可见：还须该角色挂载这台 server）；
 *   - `failed`   配置合法且启用、**进过装配**，但最近一次启动失败或连接已断（error 有内容）；
 *   - `pending`  配置合法且启用、**还没进过装配**（Agent 未装配时打开设置页）。既不是失败
 *                （没试过），也不是停用（用户没这意图）——把它算成任一都是谎报；
 *   - `disabled` 配置合法但 `enabled: false`（用户显式停用，非错误）；
 *   - `invalid`  配置本身不完整（缺 command），永远起不来（problem 有内容）。
 *
 * 为什么要多态而不是一个 `running` 布尔：单态会把「配了 3 台、2 台起不来」渲染成「1 台」，
 * 用户最需要排查时页面恰好是空的。`pending` 另有一条理由：列表若只按运行态派生，**配置存在
 * 但尚未装配**时会显示「还没有配置任何服务器」，用户添加一台、拿到「已添加」回执，卡片仍
 * 不出现——点完没反应的第二种成因（第一种是死按钮）。
 */
export type McpServerState = 'running' | 'failed' | 'pending' | 'disabled' | 'invalid';

/** MCP 服务器状态（一台 server 一行；列表 = 配置原值，状态 = 运行时快照 ∪ 失败表；面板不记账） */
export interface McpServerStatusDto extends McpServerDraftDto {
  /** 连接状态（判据见 {@link McpServerState}） */
  state: McpServerState;
  /** 配置里的启用位（解析后的真值，非可选）；与 state 正交——`disabled` 就是 enabled:false */
  enabled: boolean;
  /** 已注册工具数（非 running 态恒 0） */
  toolCount: number;
  /** 工具明细（只读：宿主侧来源是运行时快照，webview 不得就地改） */
  tools: readonly McpToolStatusDto[];
  /**
   * 整台免确认的寻址键（`mcp__<server>__*`；宿主由 `policy.serverAllowlistKey` 现算下发）
   *
   * 与工具级 `allowKey` 同纪律：**webview 不得自行拼这个字符串**，键格式真源只有一处。
   */
  serverAllowKey: string;
  /** 整台是否已免确认（server 级键命中 ⇒ 该台全部工具生效态为免确认） */
  serverAllowlisted: boolean;
  /** `state='failed'` 的失败原因（运行时最近一次尝试的错误文本，已截断） */
  error?: string;
  /** `state='invalid'` 缺什么（判据真源 = 宿主的 configProblem，不在面板重写一遍） */
  problem?: string;
}

/**
 * 被状态列表**隐藏**的配置条目（面板上看不见的那部分）
 *
 * 为什么需要（2026-10-24 实测）：`servers` 只能渲染「有寻址键」的条目——缺 name 的无键可寻址、
 * 重名的按先到先得只留第一条。这两类**整条从列表消失**，只留一行 `logger.warn` ⇒
 * 面板上「配置 2 条、显示 1 条」与「配置 1 条」长得一模一样，用户没有任何线索。
 *
 * 为什么不给它们加 `skipped` / `malformed` 两态：态是**卡片属性**，而这两类条目恰恰没有卡片
 * （缺 name 的连标题都拼不出来）；加态还要动 `McpServerState` 与 `STATE_LABELS`（Record 穷尽）
 * 花协议预算。计数 + 一句说明是「面板看不见的东西必须有一句可见解释」的最小满足。
 *
 * 派生点与 `servers` **同一处循环**（`runtime.getMcpServerStatus`）：分开算 = 第二份 skip 判据，
 * 迟早出现「卡片 1 条 + 隐藏 1 条 ≠ 配置 2 条」的自相矛盾。
 */
export interface McpOmittedDto {
  /** 配置原值条目数（不变量：`=== servers.length + missingName + duplicate`） */
  configured: number;
  /** 缺 name（无寻址键：既当不了工具名前缀，也没法被 restart/编辑定位） */
  missingName: number;
  /** 与前面条目重名（先到先得，启动侧按同一规则跳过后者） */
  duplicate: number;
}

/**
 * 一次 `mcp_write` 的结论（随写后那一次 `mcp_status` 回推带回）
 *
 * **为什么不新开 `mcp_write_result` 通道**（2026-10-24）：① 协议去重计数是稀缺预算，
 * 为一条 ack 花掉余量不划算（治理规则要求「加类型前先合并/删通道」）；② ack 与
 * 状态本就是同一次回推的产物（`upsertServer` 结尾既推状态、也知道写没写成），拆成两条消息
 * 反而要保证顺序。字段加在既有类型上 = 0 协议成本。
 *
 * **为什么必须带 `reqId`**：`mcp_status` 还会被 ready 握手 / 配置热更 / 运行态变化触发，
 * 那些推送不带 ack；凭「收到第一条状态就算写完了」会把别人的回推当成自己的结论。
 *
 * 语义边界：这是**写入是否落盘**的结论，不是「server 是否连上」（后者看 `state`）。
 */
export interface McpWriteAckDto {
  /** webview 在 `mcp_write` 里带的 `reqId`，原样回传（视图据此认领） */
  reqId: string;
  /** true = 配置已落盘（或本 op 无需写盘）；false = 未落盘（表单内容必须保住，见 mcpView） */
  ok: boolean;
  /** 失败原因（`ok=false` 时必有；直接可显示，不再二次加工） */
  error?: string;
  /**
   * 操作明细（批量导入的「新增 N / 跳过 M + 每条原因」；其余 op 不传）
   *
   * 为什么不塞进 `error`：部分成功不是失败（`ok=true`），但用户必须看清哪几条被跳过、
   * 为什么跳过——把这些理由压成一句 toast 会随消失而丢，视图需要能留在面板上的明细。
   */
  detail?: string;
}

/**
 * `mcp_write` 的载荷（按 op 判别；见 {@link WebviewToExtensionMessage} 该成员的注释）
 *
 * `upsert.server` 用 {@link McpServerDraftDto}：host 按 name 定位旧项后**展开合并**
 * （未知字段原样保留），因此表单只提交它认识的字段，不会把将来新增的键冲掉。
 * 表单**认识**的三个可清空字段（`args` / `env` / `cwd`）是全量覆盖：空值即删除——
 * 否则用户清空后旧值会复活（2026-10-24 修，见 `mcpServerOps.clearEmptyFields`）。
 */
export type McpWritePayload =
  | {
      /** 切换单个工具的免确认档位（键 = host 下发的 allowKey，webview 不构造） */
      op: 'allow';
      key: string;
      allowlisted: boolean;
    }
  | {
      op: 'upsert';
      server: McpServerDraftDto;
      /**
       * 保存请求的关联 id（webview 生成、宿主原样回传在 `mcp_status.ack` 里）
       *
       * 只 `upsert` 需要：它是唯一一条**带用户输入**的写操作——写失败时表单若已关闭，用户
       * 刚填的 args/env/cwd 就无处可取（2026-10-24 探针复现）。其余 op 失败只需一条 toast。
       */
      reqId?: string;
      /**
       * 编辑前的原名（新增不传）。宿主据此区分「编辑保存自己」与「撞已有名」：
       * 归一化后等于 `server.name` ⇒ 放行（覆盖自己是保存的本义）；否则命中同名即拒绝——
       * 否则新增填了已存在的名会被**静默覆盖**，回执还说「已更新」（2026-10-24 探针复现，
       * 用户以为新建）。同名可选字段 = 0 协议计数成本。
       */
      originalName?: string;
    }
  | { op: 'remove'; name: string }
  | { op: 'setEnabled'; name: string; enabled: boolean }
  /**
   * 批量导入（粘贴标准 `mcpServers` JSON 片段）
   *
   * **只追加不覆盖**：同名条目不静默盖掉已有配置（与 `upsert` 的重名预检同一条纪律），
   * 而是逐条跳过并在 ack 的 `detail` 里说明原因。解析与校验全在宿主侧完成（判据复用
   * `configProblem`，与启动侧同源）；webview 只负责把原文搬过来，不做预解析——两份解析器
   * 迟早给出两份结论。
   *
   * 被拒绝的形态（逐条跳过或整体报错，见 `parseMcpServersJson`）：`type: sse`（已定案不做）、
   * 形态非法的条目（完整性问题由 `configProblem` 裁决）、含 `inputs` 变量提示的片段
   * （`${input:…}` 无法解析，静默导入会得到跑不起来的配置）。
   *
   * 远程形态**接受**：`type: http`（或只给 `url` 不写 `type`）映射为 `transport: "http"`，
   * `url` / `headers` 原样落盘。外部格式的 `type` 只在这一条通道映射一次，写盘只存
   * `transport`（别名口径见方案 §5.1.1）。
   */
  | { op: 'import'; raw: string; reqId?: string }
  | { op: 'restart'; name: string }
  /**
   * 接入一台「待接入」的 server（`pending` 态的**唯一出路**）
   *
   * `pending` 的判据 = **该名还没进 `appliedConfigs`**（运行态没追上），所以这个 op 的语义是
   * 「**按当前配置让运行态追平一次**」：未装配则先懒装配（宿主 `ensureAgent` 走对话面板同一个
   * `AgentRegistry`，取/建该会话的已登记实例，不新起运行时），已装配则直接走配置热更。⚠️ 「装配完成」**不等于**
   * 追平——装配早于配置变更、或热更被静默跳过时两者会同时成立，拿装配当完成条件就是假动作。
   * 追平后状态自然从 `pending` 走到 `running` / `failed`。
   * 与 `restart` 刻意分开：`restart` 只恢复**已有**运行时、拒绝懒装配（重启不该顺手拉起
   * Agent），两者前置条件相反，合成一个 op 就会有一半情形是假动作。
   */
  | { op: 'connect'; name: string };

/** 角色包校验问题（健康徽章数据源，镜像 SkillIssueDto；映射内核 RolePackValidationIssue） */
export interface RoleIssueDto {
  /** 级别：error=拒绝装载语义 / warning=可装载但提示 */
  level: 'error' | 'warning';
  /** 问题描述（映射内核 issue.message） */
  message: string;
}

/**
 * 内置工具面候选（映射内核 listBuiltinToolFaces() 的派生投影）。
 * 值域真源在内核，宿主只透传；webview 不可直连内核，故走 roles_loaded 下发。
 */
export interface BuiltinToolFaceDto {
  /** 工具名（可直接填入 act.disableTools） */
  readonly name: string;
  /** 分组（readonly / act / orchestrate，对应 act.disableGroups 的三组） */
  readonly group: string;
}
/**
 * 能力面三态判定结果（`CAP-TRISTATE-1`）
 *
 * 语义真源在内核：`RolePack.capabilities === undefined` = 未声明（放行全部工具），
 * `[]` = 显式空（仅常驻工具），非空 = 白名单。三者**各自可区分**，不可折叠。
 *
 * 本 DTO 承载的是**已判定结果**，由 host 唯一出口 `deriveCapabilityState()` 产出：
 * 判定只做一次，webview（`roleBadgeView` / `rolesView`）只按 `kind` 分支渲染，
 * 禁止在显示层再判 `length`——两处判 = 两份语义，必然漂移。
 */
export type CapabilityStateDto =
  /** 未声明：角色包没写 capabilities 字段 ⇒ 全部工具可用 */
  | { kind: 'all' }
  /** 显式空：`capabilities: []` ⇒ 仅常驻工具（联网 / 代码执行等特权工具已关） */
  | { kind: 'residentOnly' }
  /** 空白名单：`capabilities` 为该名单的可读标签（label 由 host 翻译） */
  | { kind: 'list'; capabilities: { capability: string; label: string }[] };

export interface SkillDto {
  /** 技能名称（唯一 id：选择回传 / 禁用集 / 正文读取一律用它） */
  name: string;
  /** 技能描述 */
  description: string;
  /**
   * 人类可读显示名（内核 `SkillEntry.displayName` 直通，来源 = 技能正文首个 H1）。
   *
   * **仅作展示**（选择器菜单项 / 输入盒 chip / 设置页卡片标题）；为缺失时若不回退会
   * 露出英文 id，故展示面统一 `displayName ?? name`。禁止用它做 id / 禁用集 / 回传载荷。
   */
  displayName?: string;
  /** 技能文件路径（用于定位来源） */
  filePath?: string;
  /**
   * 资产包根（绝对路径，内核 `SkillEntry.packageRoot` 直通）：**复制 / 迁移的唯一单元**。
   * 单文件技能 = 文件本身；目录式技能 = 技能目录（资源随包）。
   * 角色包内嵌技能无此项（不可复制）。宿主不得按 `filePath` 自行反推包根。
   */
  packageRoot?: string;
  /** 技能来源四分类（SSOT）：'project'（项目级 .memora/skills）/ 'builtin'（系统内置）/
   *  'rolepack'（启用角色包内置）/ 'user'（用户本地目录自定义） */
  layer?: 'project' | 'builtin' | 'rolepack' | 'user';
  /**
   * 是否已被用户禁用（配置形态启停）：true = 对模型语义不存在
   * （不进技能清单 / read_skill 读不到 / L3 资源与脚本不可达），但本 UI **不隐藏**它，
   * 而是以「已禁用」徽章标注——便于用户对照确认启停是否生效（静默消失会造成
   * 「功能没做」的误判）。
   * 真源 = 内核 `SkillManager.disabledSkillNames`（实际生效的判据集），宿主不自读配置副本。
   */
  disabled?: boolean;
  /** 健康状态（写→验→用）：error=未生效（不进 LLM 清单）/ warn=可加载但可优化 / 缺省=角色包等未校验项按可用处理 */
  health?: 'ok' | 'warn' | 'error';
  /** 校验问题清单（health!=='ok' 时携带，供列表/展开区错误定位） */
  issues?: SkillIssueDto[];
  /**
   * 本条覆盖掉的同名技能来源（覆盖事实，供 UI 把「静默覆盖」说清）。
   *
   * 跨源同名是**合法覆盖语义**（后加载者胜），本字段绝不用于报错或改变生效者；
   * 缺省 = 本条未覆盖任何同名项。真源两段、互不重叠：
   * - 全局池加载覆盖（builtin → user → project）→ 内核 `SkillEntry.overriddenLayer` 直通；
   * - 角色包与全局同名（`DEDUP_PRIORITY` 裁决）→ `skillAggregation.ts` 的去重分支现场记录。
   */
  overriddenLayer?: 'project' | 'builtin' | 'rolepack' | 'user';
  /**
   * 技能正文的字数（仅用于「钉住大技能」的成本提示；**不是**预算判据）
   *
   * 宿主从内核 `SkillEntry.content` 直通计数（全局池可用；角色包技能列表不带正文 ⇒ 缺省）。
   * 缺省 = 字数未知 ⇒ UI 不显示提示（不猜、不按文件大小反推）。
   * ⚠️ 正文照旧整篇拼进消息信封——本字段只服务提示文案，**不得**据此裁剪/拦截技能。
   */
  contentChars?: number;
}

/** 任务看板任务项条目（对齐内核 PlanItem 扁平化） */
export interface PlanItemDto {
  /** 任务项唯一标识 */
  id: string;
  /** 任务项描述 */
  description: string;
  /** 任务项状态（pending/active/done/blocked，由 webview 映射为中文标签） */
  status: 'pending' | 'active' | 'done' | 'blocked';
  /** 执行顺序（从 0 开始） */
  order: number;
  /** 该任务项已关联的任务项推进记录（来自 checkpoint.planItemLog 的 planItemId 关联，可为空数组） */
  planItemLog: { planItemId: string; summary: string; completedAt?: number }[];
}

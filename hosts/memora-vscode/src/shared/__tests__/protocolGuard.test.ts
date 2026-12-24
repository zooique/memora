/**
 * 协议消息类型计数守卫
 *
 * 治理背景：VSCode 宿主没有 memora-sprite 那样的运行时 IPC 通道注册表（ipcMain 通道），
 * 其「IPC 通道」实际 = shared/protocol.ts 中 WebviewToExtensionMessage + ExtensionToWebviewMessage
 * 两个联合类型的消息类型（type 字面量）——webview 与 extension 两侧需为每个 type 实现
 * postMessage 投递 + 监听分发，属真实可度量、可治理的通信通道。
 *
 * 守卫语义（最低成本护栏，对齐 project-rules.md「IPC 通道接近阈值时启动治理评估」）：
 * 统计 protocol.ts 中全部去重消息类型数，达到阈值即测试失败，促使治理评估——
 * 而非靠文档/记忆自觉（换人换会话易静默越线）。
 *
 * 口径说明：
 *   - 仅统计联合类型中的 `type: '...'` 字面量（去重：同名消息类型 W→E 与 E→W 共用一条通道，
 *     如 skills_read_content 双向同名，按 1 条计）；
 *   - 联合类型是消息类型唯一权威源——无 MESSAGE_TYPES 运行时镜像表（镜像表会与联合类型
 *     长期不同步、成纯僵尸镜像，统计只会把死键虚增计数）。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

/**
 * IPC 消息类型治理阈值 = 135（判据类计数：数字 + 时点 + 重算指引，缺一即裸快照）
 *
 * 沿革：原 130 = 用户口径治理评估触发线（sprite 侧亦从 150 收紧至 130）。
 * 2026-10-28 IMG-2 走「治理评估扩位 +2」——新增 `image_ingest`（W→E）与
 * `image_ingest_result`（E→W）两条图片落盘通道；拍板依据与被否路线见台账
 * IMG-2 第 6 子块。同日 Q3 文件选择框再扩位 +2——新增 `image_pick_request`（W→E）
 * 与 `image_picked`（E→W）两条拾取通道（拍板 = IMG-2 第 6 子块路径④：拖入被平台
 * 边界判死后的唯一不依赖 Drag&Drop 入口）。
 * 2026-11-02 用户级资产创建 +3——新增 `skills_refresh` / `skills_create_request`（W→E）
 * 与 `roles_create_request`（W→E）：前者把「刷新技能」从读内存快照改为真实重扫，
 * 后者两入口（设置页按钮 / 命令面板）各只发一条消息、写盘统一走命令处理器。
 * 2026-11-02 同日剪枝 −2（`UI-CREATE-PRUNE-1`）：表单新建入口属错位设计，两条 create
 * 消息随按钮 / 命令一起删除（`skills_refresh` 保留）⇒ 类型数回退，阈值同步回退。
 * 2026-11-02 压缩包导入 +1（`ASSET-ZIP-IMPORT-1`）：初版按「哪个区点的」加了两条
 * （`roles_import_zip` / `skills_import_zip`），**当日按治理口径自剪为单条 `import_asset_zip`**
 * ——技能 / 角色包由压缩包内容识别，入口差异只是 UI 位置，不含语义差异 ⇒ 两按钮共用一条通道。
 * 2026-11-03 复制到用户级 +1（`ASSET-COPY-USER-1`）：技能 / 角色包复用单条
 * `asset_copy_to_user`（`assetKind` 区分），同 `import_asset_zip` 的合并口径。
 * ⚠️ 本阈值每次协议治理重估即过期：引用前先跑本测试取当前类型集计数，
 * 按「阈值 = 当前计数 + 1 余量」口径重算
 * （2026-10-28 实测 131 ⇒ 132，Q3 后 133 ⇒ 134；2026-11-02 增三条后 136 ⇒ 137，
 *  同日剪枝后实测 134 ⇒ 135；同日压缩包导入合并为单条后实测 135 ⇒ 136；
 *  2026-11-03 复制通道合并为单条后实测 136 ⇒ 137；
 *  2026-11-06 增会话活跃度快照 `session_activity` 后实测 137 ⇒ 138；
 *  2026-11-09 作品投影迁入设置页 +1（WORK-PROJECTION-MOVE-1）：新增**同名双向**
 *  `work_projection`（W→E 四个动作 / E→W 视图状态）。按既有「同名消息类型共用一条通道」
 *  去重口径只占 1 条，未给每个按钮 / 每个触发面单开通道 ⇒ 实测 137 ⇒ 138，
 *  阈值按「当前计数 + 1 余量」重算 139。载荷判别字段一律叫 `kind` / `action`，
 *  禁叫 `type`——本守卫按 `type: '...'` 字面量计数，DTO 里多一个同名字段即被误计。
 *  2026-11-14 工作台 v0 +2（`WORKBENCH-V0`）：新增 `workbench_snapshot`（E→W 全量
 *  快照）与 `workbench_open_session`（W→E 切会话）；握手复用既有 `ready`，不另开通道。
 *  两条语义不可合并（一条是下行快照、一条是上行动作）⇒ 实测 140，阈值按同一口径
 *  重算 141（当前计数 + 1 余量）。
 *  2026-11-15 侧栏形态（`ASSISTANT-FORM`）+2：新增 `ui_form`（E→W 形态下行）与
 *  `assistant_open_workbench`（W→E「点开工作台」意图）。两条不可合并（一上一下），
 *  也无法搭既有通道的便车：形态与「哪条会话」正交（`session_title` 不描述形态），
 *  工作台选座逻辑已在 `memora.openWorkbench` 命令里（不需要 webview 传参）。
 *  实测 142，阈值同口径重算 143。
 *  2026-11-15 落定主动浮现（`SETTLEMENT-WAKE`）+1：新增 `composer_state`（W→E，
 *  输入框是否有未发送文本）。既有上行通道里没有「用户正在打字」这一事实：`input` 只在
 *  按下发送时发、`mention_open` 只认 `@`，宿主无从判断「此刻唤醒会不会抢掉用户正在敲的字」。
 *  刻意只在翻转时上行（不是按键级），且只服务一个布尔判据，不与 `ui_form` / `input` 合并。
 *  实测 143，阈值同口径重算 144。
 *  2026-11-15 未发送草稿（`O5`）+2：新增 `composer_draft`（W→E 文本上行）与
 *  `composer_draft_restore`（E→W 填回输入框）。刻意不复用 `composer_state`：那条只表达
 *  「有没有字」的翻转（一个布尔），拿它搬文本会让「恢复旧草稿」被误读成「用户正在打字」；
 *  也不能搭 `input`（发送动作）或 `session_history`（历史回放）的便车。
 *  实测 145，阈值同口径重算 146。
 *  2026-11-16 异步授权流（`HOSTED-CONFIRM-AUTH-1`）+3：新增 `auth_request`（E→W
 *  授权请求卡）、`auth_answer`（W→E 允许/拒绝回传）与 `auth_closed`（E→W 终结通知）。
 *  三条不可合并：授权卡与内核确认卡（`write_confirm_request` 族）是**两条判据流**——
 *  前者是代理转述的「要不要允许这条不可逆命令」（无超时、归属托管座位、按命令原文授权），
 *  后者是内核确认闸的「批准/拒绝这一次执行」（有超时、归属请求会话）；载荷形态（命令原文
 *  vs 路径+diff）与生命周期（TTL vs CONFIRM_TIMEOUT_MS）均不同源，合并即把两套判据
 *  揉进一个载荷。`auth_closed` 单列而不搭 `write_confirm_closed`：requestId 空间独立，
 *  复用会让确认卡的收卡逻辑误关授权卡。
 *  实测 148，阈值同口径重算 149。
 *  2026-11-16 侧栏形态退役（`HOSTED-UI-SEAT-DECOUPLE-1`）−1：删 `ui_form`（E→W 形态下行）——
 *  形态从「侧栏运行时切换」降为「视图挂载常量」，换形态 = 换一个 webview 挂载，不再有运行时消息。
 *  实测 147，阈值同口径重算 148。
 *  2026-11-18 异步授权流退役（`HOSTED-CONFIRM-SOFT-1`）−3：删 `auth_request` / `auth_answer` /
 *  `auth_closed`——带戳轮改内联代批后宿主不再产生 `deferred`，三协议零生产消费；
 *  授权卡 / `ConfirmAuthFlow` 同批删除（`HOSTED-CLEANUP-1` ①），不留并行的第二套确认判据。
 *  实测 144，阈值同口径重算 145。
 *  2026-11-19 单文件改动打开（`OPEN-CHANGED-FILE-1`）+1：新增 `open_changed_file`（W→E）——
 *  常驻条从 hover 清单升级为「点开 → 展开文件列表 → 点单行打开原文件」；与 compare（diff）
 *  是查看意图的两种形态，不复用同一通道。path 由 webview 原样回传，宿主先与改动清单对拍、
 *  再走 refPath 单点解析，见 workProjectionBridge 同构契约。
 *  实测 145，阈值同口径重算 146。
 *  2026-11-21 turn 级会话卡（`DISPATCH-CARD-TURN-1`）+1：新增 `focus_round`（E→W）——
 *  点助手对话里的 turn 卡要滚到指定轮，语义与 `history_loaded`（回放完成滚流尾）不同，
 *  工作台「去这个会话」也不发本条，不能借既有通道冒充。切会话载荷只在 `switch_session`
 *  加可选 `roundId`、过程事件只在 `process_event` 加可选 `roundId`，均不新增 type。
 *  实测 146，阈值同口径重算 147。
 *  2026-11-21 跨会话定位订正（`DISPATCH-CARD-LOCATE-1`）：`switch_session` / `focus_round`
 *  各加可选 `text`（派活原文，跨会话定位锚），均为既有 type 的可选字段，不新增 type ⇒
 *  阈值仍 147（只记沿革，不调阈值）。
 *  2026-11-21 助手重置 + 工作台 tab 入口（`ASSISTANT-RESET-UI-1` + `UI-SEAT-AUDIT`）+2：
 *  新增 `reset_assistant`（W→E 助手会话重置：删会话回空态，不走 delete_session 的当前会话保护）
 *  与 `open_workbench_tab`（W→E 抽屉开独立 editor tab：hostedPanel 拦截 assistant_open_workbench
 *  走抽屉，故需独立消息直达 executeCommand）。两条语义正交不可合并，也无法搭既有通道便车。
 *  实测 148，阈值同口径重算 149（当前计数 + 1 余量）。
 *  2026-11-25 常规页 +1（`general_setting`）：回答语言模式与提示音两项写入 / 回推
 *  共用同一 type 字面量（上下行同名，按 kind 分流），没有为两个配置项各开一条通道；
 *  实测 149，阈值同口径重算 150。
 *  2026-11-25 常规页再加活动指标开关与复制诊断动作：沿用 `general_setting` 的
 *  kind 分流（动作 kind 在宿主写入前拦下），零新 type ⇒ 实测仍 149，阈值不动。
 *  2026-11-27 远程控制页 +1（`remote_settings`）：动作意图（refresh/regenerate/
 *  set_tier/revoke）与状态快照**共用同一 type 字面量**（同 `general_setting` 先例，
 *  方向由发送方隐含），没有为每个动作各开一条通道；既有通道里没有能承载「设备表 +
 *  配对状态 + 审计尾」的语义面（硬塞 = second consumer 语义扭曲），故必须新增一条。
 *  实测 150，阈值同口径重算 151。
 *  2026-11-28 远程控制页启停开关：复用 `remote_settings` 的 action 分流，零新 type ⇒ 实测仍 150，阈值不动。
 *  2026-11-28 配对串对外地址：DTO 加字段 + action 分流加一分支，仍走同一条通道，
 *  零新 type ⇒ 实测仍 150，阈值不动。
 *  2026-11-30 会话引用（`SESSION-REF-1`）：`input` 加可选 `sessionRefs`（SessionRef 指针数组，
 *  只带 sessionId + 标题快照），复用既有发送通道，零新 type ⇒ 实测仍 150，阈值不动。
 *  2026-12-14 默认档排队（`INPUT-DUAL-TRACK-1` 分期 2）+1（`queued_input`，W→E）：
 *  撤回 / 清空共用一条、以 `action` 分流（复用 `general_setting` 先例），不各开通道；
 *  `turn_update.queuedInputs` 是 DTO 加字段、零新 type。刻意不复用 `remove_pending_item`
 *  （那条编辑内核 interject 队列，写当前轮，合并即语义偷换 F6）。实测 151，阈值重算 152。
 *  2026-12-14 停止撤回排队（`INPUT-DUAL-TRACK-1` · A9）：复用输入区预填通道的 `append`
 *  写入方式分流（缺省 = 覆盖，供角色 handoff；`append:true` = 追加，供停止撤回），
 *  **零新 type** ⇒ 实测仍 151，阈值不动（不为一处"把文本放进输入框"的语义再开通道）。
 *  2026-12-22 下行存活探针 +1（`WEBVIEW-RENDER-STALL-1`）：新增**同名双向** `webview_liveness`
 *  （E→W `phase:'ping'` / W→E `phase:'pong'`）。治理评估：这条探针不能搭任何业务通道的便车——
 *  业务消息会被气泡过滤（`BUBBLE_DENIED_TYPES`）与会话路由挡掉，而探针必须**无条件到达**
 *  且不改任何 UI 状态；也不能只在宿主侧自证（`postMessage` 的 thenable 只证明交给了 webview
 *  宿主进程，不证明页面脚本读到了），所以必须有一条脚本会回答的通道。问答两向共用同一 type
 *  字面量（`general_setting` 先例：方向由发送方隐含、`phase` 分流），按既有「同名共用一条」
 *  口径只占 1 条 ⇒ 实测 152，阈值同口径重算 153（当前计数 + 1 余量）。
 *  2026-12-22 面板自检 +1（`WEBVIEW-RENDER-STALL-1` 取证面）：新增**同名双向** `webview_selfcheck`
 *  （E→W `phase:'run'` / W→E `phase:'report'`）。治理评估：**不搭 `webview_liveness` 的便车**——
 *  存活探针的问答只表达「页面还活着」，而自检问的是「页面自述的时间原点 / 阻塞实测值 / 见过
 *  几条探针与重载说明」，字段语义与探针互不相容，硬塞进探针会污染那条判据（探针一改，判据
 *  就得跟着改）。两向仍共用同一 type 字面量、靠 `phase` 分流 ⇒ 只占 1 条 ⇒ 实测 153，阈值同
 *  口径重算 154（当前计数 + 1 余量）。
 *  2026-12-24 MCP 归属治理落地 S1b + S2（方案 v2.8）+2：新增**同名双向** `role_permissions`
 *  （W→E toggle / cleanup，E→W 快照）与**同名双向** `session_grant`（W→E refresh / toggle，
 *  E→W 快照）。治理评估：两处都沿用 `remote_settings` / `general_setting`「动作意图与状态快照
 *  共用一条 type 字面量」先例（方向由发送方隐含、`action` 分流）⇒ 各只占 1 条；权限页写的是
 *  挂载表、会话授权写的是会话内存授权，与 MCP 配置写入、通用设置均不同域，无法搭现有通道。
 *  实测 155，阈值同口径重算 156（当前计数 + 1 余量）。
 */
const IPC_CHANNEL_GOVERNANCE_THRESHOLD = 156;

/** 从 protocol.ts 源码提取去重消息类型集合（过滤注释，仅统计 `type: '...'` 字面量） */
function extractMessageTypes(source: string): Set<string> {
  // 去块注释（/** ... */）：联合类型注释中可能出现 type 字样，须先剥离防误计
  const noBlockComments = source.replace(/\/\*[\s\S]*?\*\//g, '');
  // 去行注释（// ...）：同上，防注释内 type: 'xxx' 误计
  const noComments = noBlockComments.replace(/\/\/[^\n]*/g, '');
  // 匹配联合类型成员中的 type 字面量（协议无常量表镜像，联合类型即唯一权威源）
  const types = new Set<string>();
  const re = /type:\s*'([^']+)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(noComments)) !== null) {
    types.add(m[1]);
  }
  return types;
}

/** 宿主包根目录（__dirname = src/shared/__tests__，上跳三级） */
const HOST_PACKAGE_ROOT = join(__dirname, '../../..');
/** 宿主 tsconfig：让 TypeScript 按生产编译选项解析消息变量的真实声明类型 */
const HOST_TSCONFIG_PATH = join(HOST_PACKAGE_ROOT, 'tsconfig.json');

/** 一次扫描的完整结果；同一测试文件内复用一个 Program，避免重复类型检查 */
interface ProtocolDispatchAnalysis {
  /** 两个协议联合的全部上行消息键（同 type 的 action 变体在此去重） */
  readonly webviewToHostKeys: Set<string>;
  /** 两个协议联合的全部下行消息键 */
  readonly hostToWebviewKeys: Set<string>;
  /** 宿主真实消费分支读取到的上行消息键 → 首个证据文件 */
  readonly consumedByHost: Map<string, string>;
  /** webview 真实消费分支读取到的下行消息键 → 首个证据文件 */
  readonly consumedByWebview: Map<string, string>;
  /** 上行联合的判别值模型（action / kind / op） */
  readonly webviewToHostDiscriminants: ProtocolDiscriminantModel;
  /** 下行联合的判别值模型（action / kind / op） */
  readonly hostToWebviewDiscriminants: ProtocolDiscriminantModel;
  /** 上行生产 / 消费代码中实际出现的判别值 → 首个证据文件 */
  readonly observedWebviewToHostVariants: Map<string, string>;
  /** 下行生产 / 消费代码中实际出现的判别值 → 首个证据文件 */
  readonly observedHostToWebviewVariants: Map<string, string>;
}

/** 同一 type 下用于区分联合成员的候选属性；只收集字符串字面量值 */
const DISCRIMINANT_PROPERTIES = ['action', 'kind', 'op'] as const;

/** 协议联合中判别值的完整枚举 */
interface ProtocolDiscriminantModel {
  /** 所属协议联合，用于判断消费表达式的方向（避免上下行同名 kind 互相打卡） */
  readonly unionType: ts.Type;
  /** 全部 type 键 */
  readonly typeKeys: Set<string>;
  /** `type/property` → 协议当前承认的字面量值集合 */
  readonly valuesByProperty: Map<string, Set<string>>;
  /**
   * 需要“至少一个生产 / 消费 witness”的变体全集。
   *
   * 只覆盖「同一 type 有多个联合成员且该属性承担分流」的组；
   * 其他 kind（如 input.kind）仍进入 valuesByProperty 做未知值对拍，
   * 但不要求每个值都有独立对象字面量，避免把动态构造误报成缺失。
   */
  readonly requiredVariants: Set<string>;
}

/** 缓存的分析结果（undefined = 尚未创建 Program） */
let analysisCache: ProtocolDispatchAnalysis | undefined;

/**
 * 读取两个协议联合的全部 `type` 字面量。
 *
 * 用类型检查器而不是第二个正则：联合成员可能是类型引用，正则会漏；
 * 任一成员取不到字符串 type 时直接抛错，绝不把“没解析到”当成“没有成员”。
 *
 * @param checker  TypeScript 类型检查器
 * @param source   protocol.ts 源文件
 * @param aliasName 联合类型别名
 * @returns 去重后的消息键集合
 */
function readProtocolUnionKeys(
  checker: ts.TypeChecker,
  source: ts.SourceFile,
  aliasName: 'WebviewToExtensionMessage' | 'ExtensionToWebviewMessage',
): Set<string> {
  // 只找顶层类型别名；找不到说明协议结构已变，必须让守卫显式失败。
  const alias = source.statements.find(
    (statement): statement is ts.TypeAliasDeclaration =>
      ts.isTypeAliasDeclaration(statement) && statement.name.text === aliasName,
  );
  if (!alias) throw new Error(`无法定位协议联合 ${aliasName}（protocol.ts 结构可能已变）`);
  const aliasType = checker.getTypeAtLocation(alias.name);
  const members = aliasType.isUnion() ? aliasType.types : [aliasType];
  const keys = new Set<string>();
  for (const member of members) {
    const typeProperty = checker.getPropertyOfType(member, 'type');
    if (!typeProperty) {
      throw new Error(`${aliasName} 存在没有 type 属性的成员：${checker.typeToString(member)}`);
    }
    const propertyType = checker.getTypeOfSymbolAtLocation(
      typeProperty,
      typeProperty.valueDeclaration ?? alias,
    );
    const literals = propertyType.isUnion() ? propertyType.types : [propertyType];
    let stringLiteralCount = 0;
    for (const literal of literals) {
      if (literal.isStringLiteral()) {
        keys.add(literal.value);
        stringLiteralCount += 1;
      }
    }
    if (stringLiteralCount === 0) {
      throw new Error(
        `${aliasName} 的 type 不是字符串字面量联合：${checker.typeToString(propertyType)}`,
      );
    }
  }
  if (keys.size === 0) throw new Error(`${aliasName} 解析出的消息键为空`);
  return keys;
}

/**
 * 读取某个成员上指定字符串属性的全部字面量值。
 *
 * @param checker 类型检查器
 * @param member 联合成员
 * @param propertyName 属性名（type / action / kind / op）
 */
function readLiteralPropertyValues(
  checker: ts.TypeChecker,
  member: ts.Type,
  propertyName: string,
): string[] {
  const property = checker.getPropertyOfType(member, propertyName);
  if (!property) return [];
  const propertyType = checker.getTypeOfSymbolAtLocation(
    property,
    property.valueDeclaration ?? member.symbol?.declarations?.[0] ?? undefined!,
  );
  const literals = propertyType.isUnion() ? propertyType.types : [propertyType];
  return literals
    .filter((literal): literal is ts.StringLiteralType => literal.isStringLiteral())
    .map((literal) => literal.value);
}

/**
 * 为一个协议联合建立判别值模型。
 *
 * 这里按**展平后的联合成员**逐个读取，不从正则猜 action/op。
 * `RemoteActionPayload` / `McpWritePayload` 经交叉类型进入联合后，类型检查器
 * 仍能给出每个成员的属性，因此不需要在守卫里复制一份动作清单。
 *
 * @param checker 类型检查器
 * @param unionType 协议联合类型
 * @param typeKeys 已解析的顶层消息键（用于防空集）
 */
function buildDiscriminantModel(
  checker: ts.TypeChecker,
  unionType: ts.Type,
  typeKeys: Set<string>,
): ProtocolDiscriminantModel {
  const members = unionType.isUnion() ? unionType.types : [unionType];
  /** 每个 type 下的成员；用于判断哪些属性真的承担同 type 分流 */
  const membersByType = new Map<string, ts.Type[]>();
  const valuesByProperty = new Map<string, Set<string>>();

  for (const member of members) {
    const typeValues = readLiteralPropertyValues(checker, member, 'type');
    // 一个消息成员只能属于一个 type。若未来出现 `type: 'a' | 'b'` 的合并成员，
    // 这里必须显式拆开并定义消费语义；静默按多值建组会让变体身份重新变模糊。
    if (typeValues.length !== 1) {
      throw new Error(
        `${typeKeys.size} 个协议键中存在 type 字面量数量不为 1 的成员：${checker.typeToString(member)} → [${typeValues.join('|')}]`,
      );
    }
    for (const typeValue of typeValues) {
      const group = membersByType.get(typeValue) ?? [];
      group.push(member);
      membersByType.set(typeValue, group);
    }
    for (const typeValue of typeValues) {
      for (const propertyName of DISCRIMINANT_PROPERTIES) {
        for (const value of readLiteralPropertyValues(checker, member, propertyName)) {
          const key = `${typeValue}/${propertyName}`;
          const values = valuesByProperty.get(key) ?? new Set<string>();
          values.add(value);
          valuesByProperty.set(key, values);
        }
      }
    }
  }

  const requiredVariants = new Set<string>();
  for (const [typeValue, group] of membersByType) {
    if (group.length < 2) continue;
    // 同一 type 的每个成员必须有唯一的判别身份。否则「删任一成员」无法通过
    // action/kind/op 枚举观测，守卫必须显式失败，而不是假装完整覆盖。
    const signatures = new Map<string, number>();
    for (const member of group) {
      const signature = DISCRIMINANT_PROPERTIES.map((propertyName) => {
        const values = readLiteralPropertyValues(checker, member, propertyName).sort();
        return `${propertyName}=${values.length > 0 ? values.join('|') : '<absent>'}`;
      }).join(';');
      signatures.set(signature, (signatures.get(signature) ?? 0) + 1);
    }
    const ambiguous = [...signatures.entries()].filter(([, count]) => count > 1);
    if (ambiguous.length > 0) {
      throw new Error(
        `${typeValue} 有 ${group.length} 个联合成员，但判别身份不唯一：${ambiguous
          .map(([signature, count]) => `${signature} × ${count}`)
          .join('；')}`,
      );
    }
    for (const propertyName of DISCRIMINANT_PROPERTIES) {
      const values = new Set(
        group.flatMap((member) => readLiteralPropertyValues(checker, member, propertyName)),
      );
      // 只有该属性能区分多个成员时才要求逐值 witness；
      // 例如 input.kind 有多个值但 type 成员本身可能已展开，仍按实际结构判断。
      if (values.size <= 1) continue;
      for (const value of values) {
        requiredVariants.add(`${typeValue}/${propertyName}=${value}`);
      }
    }
  }

  return { unionType, typeKeys, valuesByProperty, requiredVariants };
}

/**
 * 取消息表达式的**声明类型**，而不是当前 if 分支里已收窄的类型。
 *
 * 收窄后的类型会让后续 `else if` 分支只剩剩余联合，无法证明它原本属于哪个协议方向；
 * 参数 / `event.data` 的符号声明则始终保留完整的上行或下行联合。
 *
 * @param checker 类型检查器
 * @param expression `msg` / `event.data` 等消息表达式
 * @returns 表达式声明处的类型
 */
function declaredMessageType(checker: ts.TypeChecker, expression: ts.Expression): ts.Type {
  if (ts.isParenthesizedExpression(expression)) {
    return declaredMessageType(checker, expression.expression);
  }
  if (ts.isIdentifier(expression)) {
    const symbol = checker.getSymbolAtLocation(expression);
    if (symbol?.valueDeclaration) {
      return checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration);
    }
  }
  if (ts.isPropertyAccessExpression(expression)) {
    const symbol = checker.getSymbolAtLocation(expression.name);
    if (symbol) return checker.getTypeOfSymbolAtLocation(symbol, expression);
  }
  return checker.getTypeAtLocation(expression);
}

/**
 * 判断表达式是否整体属于目标协议联合。
 *
 * `any` / `unknown` 不算：否则任意测试替身或未类型化事件都会同时给两个方向打卡，
 * 守卫会再次退化成“看到字符串就算消费”。`never` 分支也不算有效证据。
 *
 * @param checker 类型检查器
 * @param type 待判定的声明类型
 * @param protocolUnion 目标方向的协议联合
 */
function belongsToProtocol(
  checker: ts.TypeChecker,
  type: ts.Type,
  protocolUnion: ts.Type,
): boolean {
  // any 会让 isTypeAssignableTo 恒真，必须先排除；unknown 同理不能提供方向证据。
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
  const parts = type.isUnion() ? type.types : [type];
  const meaningfulParts = parts.filter((part) => !(part.flags & ts.TypeFlags.Never));
  if (meaningfulParts.length === 0) return false;
  return meaningfulParts.every((part) => checker.isTypeAssignableTo(part, protocolUnion));
}

/**
 * 收集指定目录内真实的消息类型比较点。
 *
 * 支持两种现有分发形态：`msg.type === 'x'`（含 `!==` 早退）与 `switch (msg.type)`。
 * 只接受声明类型属于目标协议方向的表达式，因此不会把 `round.status`、DTO 的 `kind`
 * 或另一方向的消息误记为消费证据。测试文件整体排除，防止断言自己替生产分支打卡。
 *
 * @param program 宿主 TypeScript Program
 * @param protocolFile protocol.ts 源文件
 * @param protocolUnion 目标方向的协议联合
 * @param allowedRoots 允许作为消费方的 src 相对目录（斜杠统一为 `/`）
 * @returns 消息键 → 首个证据文件
 */
function collectConsumedMessageTypes(
  program: ts.Program,
  protocolFile: ts.SourceFile,
  protocolUnion: ts.Type,
  allowedRoots: readonly string[],
): Map<string, string> {
  const checker = program.getTypeChecker();
  const consumed = new Map<string, string>();

  /**
   * 记录一个类型比较点；类型不属于目标协议方向时直接忽略。
   *
   * @param key 比较中的字符串字面量
   * @param messageExpression `.type` 左侧的消息表达式
   * @param evidenceFile 当前文件（用于失败信息定位）
   */
  const record = (key: string, messageExpression: ts.Expression, evidenceFile: string): void => {
    const declaredType = declaredMessageType(checker, messageExpression);
    if (!belongsToProtocol(checker, declaredType, protocolUnion)) return;
    if (!consumed.has(key)) consumed.set(key, evidenceFile);
  };

  for (const sourceFile of program.getSourceFiles()) {
    const absolutePath = sourceFile.fileName;
    // 只扫宿主 src；Node 内置声明、内核 dist 类型与其他 package 都不是消费方。
    const relativePath = relative(HOST_PACKAGE_ROOT, absolutePath).replaceAll('\\', '/');
    if (!relativePath.startsWith('src/')) continue;
    if (relativePath.includes('/__tests__/') || relativePath.endsWith('.test.ts')) continue;
    if (absolutePath === protocolFile.fileName) continue;
    const sourceRelative = relativePath.slice('src/'.length).toLowerCase();
    if (!allowedRoots.some((root) => sourceRelative.startsWith(root))) continue;

    /** 递归遍历当前源文件的 AST，收集二元比较与 switch case。 */
    const visit = (node: ts.Node): void => {
      if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
      ) {
        // 同时覆盖 `msg.type === 'x'` 与反向写法 `'x' === msg.type`。
        for (const [left, right] of [
          [node.left, node.right],
          [node.right, node.left],
        ] as const) {
          if (
            ts.isPropertyAccessExpression(left) &&
            left.name.text === 'type' &&
            ts.isStringLiteral(right)
          ) {
            record(right.text, left.expression, relativePath);
          }
        }
      }
      if (
        ts.isSwitchStatement(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'type'
      ) {
        for (const clause of node.caseBlock.clauses) {
          if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) {
            record(clause.expression.text, node.expression.expression, relativePath);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return consumed;
}

/**
 * 收集判别值（action / kind / op）的真实生产与消费证据。
 *
 * 两类证据都收：
 * - 对象字面量里同时出现 `type` 与判别属性（webview 发送 / host 回推）；
 * - 声明类型属于目标协议联合的 `payload.action === 'x'` / `switch (payload.op)`。
 *
 * 后者覆盖 `revoke` 这类“兜底分支没有独立 case”的消费面；前者覆盖动态 action
 * 无法被静态比较枚举的发送面。扫描排除测试与 protocol.ts 自身。
 *
 * @param program TypeScript Program
 * @param model 目标方向的判别值模型
 * @param allowedRoots 允许扫描的生产 / 消费目录
 * @param objectLiteralRoots 该方向真实生产方所在目录（上行 = webview，下行 = extension）
 */
function collectObservedDiscriminants(
  program: ts.Program,
  model: ProtocolDiscriminantModel,
  allowedRoots: readonly string[],
  objectLiteralRoots: readonly string[],
): Map<string, string> {
  const checker = program.getTypeChecker();
  const observed = new Map<string, string>();

  /** 记录 `type/property=value`；不知道所属 type 时不收，避免同名 action 串台 */
  const record = (
    typeValue: string | undefined,
    propertyName: string,
    value: string,
    evidenceFile: string,
  ): void => {
    if (!typeValue || !model.typeKeys.has(typeValue)) return;
    // 只接收当前方向确实声明了该判别属性的组合。
    // 上下行有同名 type（general_setting / remote_settings），不能因对象字面量
    // 里出现同名 action/kind 就把另一方向的值记进来。删除单个变体后该属性组仍在，
    // 所以遗留的已删值依然会进入 observed，并被 unknown 断言抓住。
    if (!model.valuesByProperty.has(`${typeValue}/${propertyName}`)) return;
    const key = `${typeValue}/${propertyName}=${value}`;
    if (!observed.has(key)) observed.set(key, evidenceFile);
  };

  for (const sourceFile of program.getSourceFiles()) {
    const absolutePath = sourceFile.fileName;
    const relativePath = relative(HOST_PACKAGE_ROOT, absolutePath).replaceAll('\\', '/');
    if (!relativePath.startsWith('src/')) continue;
    if (relativePath.includes('/__tests__/') || relativePath.endsWith('.test.ts')) continue;
    if (absolutePath.endsWith('shared/protocol.ts')) continue;
    const sourceRelative = relativePath.slice('src/'.length).toLowerCase();
    if (!allowedRoots.some((root) => sourceRelative.startsWith(root))) continue;

    /** 从对象字面量的显式属性读取 `type` 与某个判别属性的字符串值 */
    const readLiteralProperty = (
      object: ts.ObjectLiteralExpression,
      name: string,
    ): string | undefined => {
      for (const property of object.properties) {
        if (
          ts.isPropertyAssignment(property) &&
          (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
          property.name.text === name &&
          ts.isStringLiteral(property.initializer)
        ) {
          return property.initializer.text;
        }
      }
      return undefined;
    };

    /**
     * 从当前控制流收窄后的消息表达式推导唯一 type。
     *
     * 不能用声明类型的第一个字面量：完整联合含多个 type，取首个会把 action 证据
     * 归错组；也不能手工向外层 if 回溯，因为 `else` / `!==` 分支的方向相反。
     * 推导不出唯一 type（例如无 type 的独立 payload 参数）时返回 undefined，
     * 该比较点不提供证据；变体覆盖由真实生产对象字面量兜底。
     */
    const inferSingleType = (messageExpression: ts.Expression): string | undefined => {
      const narrowedType = checker.getTypeAtLocation(messageExpression);
      if (!belongsToProtocol(checker, narrowedType, model.unionType)) return undefined;
      const typeValues = readLiteralPropertyValues(checker, narrowedType, 'type');
      return typeValues.length === 1 ? typeValues[0] : undefined;
    };

    /** 递归遍历 AST，收集对象生产点与属性比较点 */
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        const typeValue = readLiteralProperty(node, 'type');
        // 对象字面量只认该方向的生产方，避免把反方向发送的同名 type 算成自己的证据。
        const isProducerFile = objectLiteralRoots.some((root) => sourceRelative.startsWith(root));
        if (typeValue && isProducerFile) {
          for (const propertyName of DISCRIMINANT_PROPERTIES) {
            const value = readLiteralProperty(node, propertyName);
            if (value) record(typeValue, propertyName, value, relativePath);
          }
        }
      }
      if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
      ) {
        for (const [left, right] of [
          [node.left, node.right],
          [node.right, node.left],
        ] as const) {
          if (
            ts.isPropertyAccessExpression(left) &&
            DISCRIMINANT_PROPERTIES.includes(
              left.name.text as (typeof DISCRIMINANT_PROPERTIES)[number],
            ) &&
            ts.isStringLiteral(right)
          ) {
            // 只接受目标协议方向且已收窄到唯一 type 的消息；any / 无关 DTO 不提供证据。
            const typeValue = inferSingleType(left.expression);
            record(typeValue, left.name.text, right.text, relativePath);
          }
        }
      }
      if (
        ts.isSwitchStatement(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        DISCRIMINANT_PROPERTIES.includes(
          node.expression.name.text as (typeof DISCRIMINANT_PROPERTIES)[number],
        )
      ) {
        const directType = inferSingleType(node.expression.expression);
        for (const clause of node.caseBlock.clauses) {
          if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) {
            record(directType, node.expression.name.text, clause.expression.text, relativePath);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return observed;
}

/**
 * 执行一次完整协议分析（惰性 + 缓存）。
 *
 * 不 import 内核源码、不把任何 src 文件拉进测试运行时：只读宿主 tsconfig 构建
 * 内存中的 TypeScript Program，因此没有 rootDir 越界或跨代 dist 问题。
 */
function analyzeProtocolDispatches(): ProtocolDispatchAnalysis {
  if (analysisCache) return analysisCache;
  const configFile = ts.readConfigFile(HOST_TSCONFIG_PATH, ts.sys.readFile);
  if (configFile.error) {
    throw new Error(
      `读取宿主 tsconfig 失败：${ts.flattenDiagnosticMessageText(configFile.error.messageText, '\n')}`,
    );
  }
  const parsedConfig = ts.parseJsonConfigFileContent(configFile.config, ts.sys, HOST_PACKAGE_ROOT);
  // 测试文件不参与生产消费枚举；排除它们也避免把测试里的构造消息误认成分支。
  const productionRootNames = parsedConfig.fileNames.filter(
    (fileName) => !fileName.replaceAll('\\', '/').includes('/__tests__/'),
  );
  const program = ts.createProgram(productionRootNames, {
    ...parsedConfig.options,
    noEmit: true,
  });
  const protocolPath = join(HOST_PACKAGE_ROOT, 'src', 'shared', 'protocol.ts');
  // TS 在 Windows 上可能保留 tsconfig 里的正斜杠；比较前统一斜杠，不能拿原始路径串直接比。
  const normalizePath = (value: string): string => value.replaceAll('\\', '/').toLowerCase();
  const protocolFile = program
    .getSourceFiles()
    .find((sourceFile) => normalizePath(sourceFile.fileName) === normalizePath(protocolPath));
  if (!protocolFile) throw new Error('TypeScript Program 未包含 shared/protocol.ts');
  const checker = program.getTypeChecker();

  const webviewToHostAlias = protocolFile.statements.find(
    (statement): statement is ts.TypeAliasDeclaration =>
      ts.isTypeAliasDeclaration(statement) && statement.name.text === 'WebviewToExtensionMessage',
  );
  const hostToWebviewAlias = protocolFile.statements.find(
    (statement): statement is ts.TypeAliasDeclaration =>
      ts.isTypeAliasDeclaration(statement) && statement.name.text === 'ExtensionToWebviewMessage',
  );
  if (!webviewToHostAlias || !hostToWebviewAlias) {
    throw new Error('无法定位两个协议消息联合（protocol.ts 结构可能已变）');
  }
  const webviewToHostType = checker.getTypeAtLocation(webviewToHostAlias.name);
  const hostToWebviewType = checker.getTypeAtLocation(hostToWebviewAlias.name);
  const webviewToHostKeys = readProtocolUnionKeys(
    checker,
    protocolFile,
    'WebviewToExtensionMessage',
  );
  const hostToWebviewKeys = readProtocolUnionKeys(
    checker,
    protocolFile,
    'ExtensionToWebviewMessage',
  );
  const webviewToHostDiscriminants = buildDiscriminantModel(
    checker,
    webviewToHostType,
    webviewToHostKeys,
  );
  const hostToWebviewDiscriminants = buildDiscriminantModel(
    checker,
    hostToWebviewType,
    hostToWebviewKeys,
  );

  analysisCache = {
    webviewToHostKeys,
    hostToWebviewKeys,
    // 上行由扩展宿主 / 面板 / 共享面板助手消费；webview 发消息的脚本不在此列。
    consumedByHost: collectConsumedMessageTypes(program, protocolFile, webviewToHostType, [
      'extension/',
      'webview/panels/',
      'webview/helpers/',
    ]),
    // 下行只认浏览器侧脚本与被它们调用的渲染助手；宿主生产点不能给自己打卡。
    consumedByWebview: collectConsumedMessageTypes(program, protocolFile, hostToWebviewType, [
      'webview/scripts/',
      'webview/helpers/',
      'webview/components/',
    ]),
    webviewToHostDiscriminants,
    hostToWebviewDiscriminants,
    // 上行：webview 是生产方，宿主 / 面板是消费方；两面都扫才能覆盖动态构造与兜底分支。
    observedWebviewToHostVariants: collectObservedDiscriminants(
      program,
      webviewToHostDiscriminants,
      ['webview/', 'extension/'],
      // 浏览器脚本才是上行生产方；webview/panels 与 webview/helpers 是扩展宿主侧。
      ['webview/scripts/', 'webview/components/'],
    ),
    // 下行：宿主是生产方，webview 是消费方。
    observedHostToWebviewVariants: collectObservedDiscriminants(
      program,
      hostToWebviewDiscriminants,
      ['extension/', 'webview/'],
      // panels / helpers 运行在扩展宿主，是下行生产方；scripts / components 只消费。
      ['extension/', 'webview/panels/', 'webview/helpers/'],
    ),
  };
  return analysisCache;
}

/**
 * 断言一组判别值：协议声明的每个变体都有真实 witness，代码中出现的变体也都被协议承认。
 *
 * @param direction 失败信息中的方向名
 * @param model 协议判别值模型
 * @param observed 源码中实际观测到的变体
 */
function expectDiscriminantCoverage(
  direction: string,
  model: ProtocolDiscriminantModel,
  observed: Map<string, string>,
): void {
  const missing = [...model.requiredVariants].filter((variant) => !observed.has(variant)).sort();
  const unknown = [...observed.keys()]
    .filter((variant) => {
      const separator = variant.indexOf('/');
      const equal = variant.indexOf('=', separator);
      if (separator < 0 || equal < 0) return false;
      const propertyKey = variant.slice(0, equal);
      const value = variant.slice(equal + 1);
      return !model.valuesByProperty.get(propertyKey)?.has(value);
    })
    .sort();
  expect(
    missing,
    `${direction} 以下协议判别变体没有生产对象或类型匹配的消费分支：[${missing.join(', ')}]`,
  ).toEqual([]);
  expect(
    unknown,
    `${direction} 以下代码中的判别值不在协议联合中（删除 / 改名成员后遗留？）：[${unknown.join(', ')}]`,
  ).toEqual([]);
}

describe('协议消息类型计数守卫（V-1）', () => {
  // 在所有用例之前构建一次 Program。不能只给首个 it 放宽超时：
  // 单跑后续用例（例如变异取证 -t）时缓存为空，默认 5s 会把有效断言变成超时假红。
  // 60s 的依据（2026-12-18 实测）：这是全宿主 ts.createProgram 的真实编译开销，不是空转——
  // 隔离单跑 12~24s；kernel:test 全量并发 16s 绿；kernel:coverage 全量下 v8 插桩
  // 连 TypeScript 编译器自身一起放大，30s 连续三轮（12-18 01:12 / 01:48 / 02:12）撞顶假红；
  // 改 60s 后同口径全量实测绿（12-18，3563 passed · 5 skipped）。
  // 断言与判据一字未动，只让预算覆盖最慢档（coverage）的实测耗时。
  // 若再贴线：先削 Program 构建开销（如增量编译），不许继续抬本值。
  beforeAll(() => {
    analyzeProtocolDispatches();
  }, 60_000);

  it('正则提取集必须与两个联合的完整消息键一致，且总数低于治理阈值', () => {
    // 读取协议单一真理源源码（与运行时同一文件，非复制品，避免守卫自身漂移）
    const source = readFileSync(join(__dirname, '../protocol.ts'), 'utf-8');
    const types = extractMessageTypes(source);
    const analysis = analyzeProtocolDispatches();
    const unionKeys = new Set([...analysis.webviewToHostKeys, ...analysis.hostToWebviewKeys]);
    // 完整枚举对拍：任一联合键被正则漏掉，或正则把非消息 type 字段计进来，都会红。
    // 这比 input / ready 两个锚更强：删除任意一个唯一消息键都不可能继续假绿。
    expect(types, '正则提取的消息键与协议联合完整枚举不一致').toEqual(unionKeys);
    const count = types.size;
    expect(
      count,
      `协议消息类型已达 ${count} 条（阈值 ${IPC_CHANNEL_GOVERNANCE_THRESHOLD}），需启动通道合并/收敛治理评估`,
    ).toBeLessThan(IPC_CHANNEL_GOVERNANCE_THRESHOLD);
  });

  it('上行每个消息键都有宿主消费分支，且没有协议外分支（删任一成员必红）', () => {
    const analysis = analyzeProtocolDispatches();
    const missing = [...analysis.webviewToHostKeys]
      .filter((key) => !analysis.consumedByHost.has(key))
      .sort();
    const unknown = [...analysis.consumedByHost.keys()]
      .filter((key) => !analysis.webviewToHostKeys.has(key))
      .sort();
    expect(
      missing,
      `以下上行消息在宿主 / 面板 / 共享助手中没有类型匹配的消费分支：[${missing.join(', ')}]`,
    ).toEqual([]);
    expect(unknown, `以下宿主分支比较了不在上行协议联合中的 type：[${unknown.join(', ')}]`).toEqual(
      [],
    );
  });

  it('下行每个消息键都有 webview 消费分支，且没有协议外分支（删任一成员必红）', () => {
    const analysis = analyzeProtocolDispatches();
    const missing = [...analysis.hostToWebviewKeys]
      .filter((key) => !analysis.consumedByWebview.has(key))
      .sort();
    const unknown = [...analysis.consumedByWebview.keys()]
      .filter((key) => !analysis.hostToWebviewKeys.has(key))
      .sort();
    expect(
      missing,
      `以下下行消息在 webview 脚本 / 渲染助手中没有类型匹配的消费分支：[${missing.join(', ')}]`,
    ).toEqual([]);
    expect(
      unknown,
      `以下 webview 分支比较了不在下行协议联合中的 type：[${unknown.join(', ')}]`,
    ).toEqual([]);
  });

  it('上行同 type 的 action/kind/op 变体完整对拍（删任一成员必红）', () => {
    const analysis = analyzeProtocolDispatches();
    expectDiscriminantCoverage(
      '上行',
      analysis.webviewToHostDiscriminants,
      analysis.observedWebviewToHostVariants,
    );
  });

  it('下行同 type 的 kind 变体完整对拍（删任一成员必红）', () => {
    const analysis = analyzeProtocolDispatches();
    expectDiscriminantCoverage(
      '下行',
      analysis.hostToWebviewDiscriminants,
      analysis.observedHostToWebviewVariants,
    );
  });
});

// ──────────────────────────────────────────────────────────────
// Agent 事件宿主消费对账守卫
//
// 治理背景：eventEmitter.ts 的 AGENT_EVENTS 是内核→宿主广播事件的真理源。
// 宿主 chatPanel.ts + settingsPanel.ts 必须为每个事件提供消费入口（handler 可以
// 只做 info/error toast，但必须 on 订阅，防止事件"发了没人听"静默堆积）。
//
// 守卫语义：提取 AGENT_EVENTS 键集（真理源），与宿主 `.on('xxx')` 消费求差集，
// 差集非空即失败——新增事件时强制同步宿主订阅，防止再出现 goalUpdated 发两年
// 宿主才清的情况。
//
// 排除规则：只检查 agent 事件（与 AGENT_EVENTS 键集求交集自动排除 Node 原生
// 事件 close/data/error 等），宿主其他文件的 `.on` 不纳入对账范围。
// ──────────────────────────────────────────────────────────────

/** eventEmitter.ts 路径（__dirname → shared → src → memora-vscode → hosts → 项目根 → src/utils） */
const EVENT_EMITTER_PATH = join(__dirname, '../../../../../src/utils/eventEmitter.ts');
/** chatPanel.ts 路径（__dirname → shared → src → webview/panels） */
const CHAT_PANEL_PATH = join(__dirname, '../../webview/panels/chatPanel.ts');
/** settingsPanel.ts 路径（同上） */
const SETTINGS_PANEL_PATH = join(__dirname, '../../webview/panels/settingsPanel.ts');
/**
 * 会话级事件装订表（E5 外置）：`chatPanel.ts` 因 `max-lines: 2200` 闸把 `on('event', handler)`
 * 清单整体搬到本文件（只搬清单，幂等绑定器与作用域仍在面板），故对账范围必须跟着搬——
 * 漏掉这里，清单里的订阅在本守卫眼里等同「没人听」，会报 19 条假缺口。
 */
const AGENT_NOTICE_BINDINGS_PATH = join(__dirname, '../../webview/helpers/agentNoticeBindings.ts');

/**
 * 切出 AGENT_EVENTS 的对象字面量（含最外层花括号）。
 * 键集提取与运行时值集求值共用此入口，避免两套定位坐标各自漂移。
 */
function readAgentEventObjectLiteral(source: string): string {
  // end 用 `} as const;` 锚定，避免匹配后面的 AgentEventMap 接口。
  const blockStart = source.indexOf('AGENT_EVENTS = {');
  const blockEnd = source.indexOf('} as const;', blockStart);
  if (blockStart < 0 || blockEnd < 0) {
    throw new Error('无法定位 AGENT_EVENTS 块（eventEmitter.ts 结构可能已变）');
  }
  const objectStart = source.indexOf('{', blockStart);
  return source.slice(objectStart, blockEnd + 1);
}

/**
 * 从 eventEmitter.ts 源码提取 AGENT_EVENTS 键集（真理源）
 * 先切片出 AGENT_EVENTS = { ... } 块，再剥注释、匹配 `  key: 'value'` 键行
 */
function extractAgentEventKeys(source: string): Set<string> {
  const block = readAgentEventObjectLiteral(source);
  // 去块注释
  const noBlockComments = block.replace(/\/\*[\s\S]*?\*\//g, '');
  // 去行注释
  const noComments = noBlockComments.replace(/\/\/[^\n]*/g, '');
  const keys = new Set<string>();
  // 匹配块内 `  eventName: 'eventName',` 形式键（AGENT_EVENTS 块内无接口属性，不会误计 target/level 等）
  const re = /^\s+(\w+):\s*'/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(noComments)) !== null) {
    keys.add(m[1]);
  }
  return keys;
}

/**
 * 从宿主文件源码提取事件消费名（.on / .once，排除注释）
 * 同时读取 chatPanel + settingsPanel 两个宿主核心消费入口
 */
function extractHostConsumedEvents(filePaths: string[]): Set<string> {
  const consumed = new Set<string>();
  for (const filePath of filePaths) {
    const source = readFileSync(filePath, 'utf-8');
    // 去注释防止注释内的 .on('xxx') 被误计
    const noBlockComments = source.replace(/\/\*[\s\S]*?\*\//g, '');
    const noComments = noBlockComments.replace(/\/\/[^\n]*/g, '');
    // 同时匹配 .on 和 .once（TypedEventEmitter 两种订阅方法）
    // 另接受本地装订器形态 `on('event', handler)`（E5 面板订阅作用域 AgentEventScope 的
    // binder）：词边界 `\b` 同时覆盖 `agent.on(` 与裸 `on(`，且不会误匹配 `fooOn(`。
    const re = /\b(?:on|once)\(['"]([^'"]+)['"]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(noComments)) !== null) {
      consumed.add(m[1]);
    }
  }
  return consumed;
}

/**
 * 内核自消费事件豁免（宿主零消费 = 刻意设计，非遗漏）：
 *   - sessionSwitched：内核内部事件——sessionManager 发（旧会话切走时广播）、agent 归档
 *     监听器收（触发旧会话离场归档）。宿主是切换发起方，命令响应即知结果，无增量信息。
 *
 * ⚠ 分表触发器：内核自消费事件继续增多时，应拆独立内部事件通道（AGENT_EVENTS 语义 =
 * 「内核→宿主广播」），而非继续扩本豁免清单。
 */
const KERNEL_SELF_CONSUMED_EVENTS: ReadonlySet<string> = new Set(['sessionSwitched']);

describe('Agent 事件宿主消费对账守卫（V-2）', () => {
  it('AGENT_EVENTS 全部事件应有宿主消费入口（chatPanel + settingsPanel 至少一处 on 订阅）', () => {
    // 真理源：内核事件定义
    const eventEmitterSource = readFileSync(EVENT_EMITTER_PATH, 'utf-8');
    const allEvents = extractAgentEventKeys(eventEmitterSource);
    // 与同一份 AGENT_EVENTS 对象字面量对拍：只求值常量块，不 import 整个内核模块。
    // 直接 import 会把内核 src 拉进宿主 rootDir；读 dist 又可能受跨代构建影响。
    const eventObjectLiteral = readAgentEventObjectLiteral(eventEmitterSource)
      // 块内 JSDoc 可含任意说明文字，求值前剥注释；对象本身只有字符串字面量。
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    const runtimeEvents = new Set<string>(
      Object.values(runInNewContext(`(${eventObjectLiteral})`) as Record<string, string>),
    );
    expect(allEvents, 'AGENT_EVENTS 源码提取结果必须与运行时键集完全一致').toEqual(runtimeEvents);

    // 宿主消费：chatPanel + settingsPanel + 外置装订表（三处任一即可）
    const consumedFromHost = extractHostConsumedEvents([
      CHAT_PANEL_PATH,
      SETTINGS_PANEL_PATH,
      AGENT_NOTICE_BINDINGS_PATH,
    ]);

    // 求交集得到宿主消费的 agent 事件名（自动排除 Node 原生事件 close/data/error 等）
    const consumedAgentEvents = new Set<string>();
    for (const name of consumedFromHost) {
      if (allEvents.has(name)) consumedAgentEvents.add(name);
    }

    // 差集：真理源有但宿主没消费的事件（显式登记的内核自消费事件除外）
    const missingConsumption: string[] = [];
    for (const event of allEvents) {
      if (!consumedAgentEvents.has(event) && !KERNEL_SELF_CONSUMED_EVENTS.has(event)) {
        missingConsumption.push(event);
      }
    }

    expect(
      missingConsumption,
      `以下 Agent 事件定义在 eventEmitter.ts 中但宿主未消费（chatPanel + settingsPanel + agentNoticeBindings 均无 on 订阅）：[${missingConsumption.join(', ')}]。新增事件时需同步宿主订阅入口。`,
    ).toEqual([]);
  });
});

// ──────────────────────────────────────────────────────────────
// ProcessEvent 宿主桥接对账守卫
//
// 治理背景：`ProcessEvent` 是「UI 状态重建真相源」（重放轨）。宿主 `chatPanel.consumeFlow`
// 是内核 AgentChunk → ProcessEvent 的**唯一桥接入库点**（`emitEvent`），新增 union 成员时若
// 忘记在此桥接，该类事件**永不落盘** → 重放静默缺失。
//
// 为何必须有守卫（现场教训）：消费侧一律 `e.type === 'x'` **正匹配**、无穷尽 switch，
// 且 `emitEvent` 签名是弱类型（`payload: ProcessEvent['payload']` + `as ProcessEvent`）——
// 因此「新增成员却无人落盘」**不会产生任何编译错误或类型检查拦截**，只能靠守卫兜住。
//
// 实例：`error` chunk 长期只 `post`（实时提示条）不 `emitEvent`（重放轨）→ 实时可见、回看不可见，
// 失败原因永久丢失（缺口）。
//
// 守卫语义：内核联合成员集（真理源）与宿主桥接集求差集，差集非空即失败 —— 强制新增事件时
// 同步桥接点，而非靠记忆自觉。
// ──────────────────────────────────────────────────────────────

/** roundStore.ts 路径（__dirname → shared → src → memora-vscode → hosts → 项目根 → src/memory） */
const ROUND_STORE_PATH = join(__dirname, '../../../../../src/memory/roundStore.ts');

/**
 * 从 roundStore.ts 提取 ProcessEvent 联合成员类型集（真理源）。
 *
 * 切片锚 = `export type ProcessEvent =` → `// ─── 问答闭环`；结构漂移时**抛错**而非静默返回空集
 * （空集会让差集恒空 = 假绿，是本守卫最危险的失效形态）。
 */
function extractProcessEventTypes(source: string): Set<string> {
  const blockStart = source.indexOf('export type ProcessEvent =');
  const blockEnd = source.indexOf('// ─── 问答闭环', blockStart);
  if (blockStart < 0 || blockEnd < 0) {
    throw new Error('无法定位 ProcessEvent 联合块（roundStore.ts 结构可能已变）');
  }
  // 剥注释：联合内注释含 `type:'x'` 形式的说明文字，不剥会误计为成员
  const block = source.slice(blockStart, blockEnd);
  const noBlockComments = block.replace(/\/\*[\s\S]*?\*\//g, '');
  const noComments = noBlockComments.replace(/\/\/[^\n]*/g, '');
  const types = new Set<string>();
  const re = /type:\s*'([a-z_]+)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(noComments)) !== null) {
    types.add(m[1]);
  }
  return types;
}

/** 从 chatPanel 源码提取 `emitEvent('x', ...)` 桥接的 ProcessEvent 类型名集（剥注释，防注释示例误计） */
function extractHostBridgedEventTypes(source: string): Set<string> {
  const noBlockComments = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const noComments = noBlockComments.replace(/\/\/[^\n]*/g, '');
  const types = new Set<string>();
  const re = /emitEvent\(\s*'([a-z_]+)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(noComments)) !== null) {
    types.add(m[1]);
  }
  return types;
}

describe('ProcessEvent 宿主桥接对账守卫（V-3）', () => {
  it('测量工具自证：剥注释有效（注释/块注释内的 emitEvent 示例不得计入）', () => {
    const fake = "// emitEvent('ghost', {})\nconst x = 1;\n/* emitEvent('phantom', {}) */\n";
    expect(extractHostBridgedEventTypes(fake).size).toBe(0);
  });

  it('ProcessEvent 每个成员都应有宿主 emitEvent 桥接点（否则永不落盘 → 重放静默缺失）', () => {
    const kernelTypes = extractProcessEventTypes(readFileSync(ROUND_STORE_PATH, 'utf-8'));
    const bridged = extractHostBridgedEventTypes(readFileSync(CHAT_PANEL_PATH, 'utf-8'));

    // 前置事实（防「因错误的原因通过」）：两集均须非空且含已知成员 —— 若正则失配导致双空，
    // 差集也会空而假绿；这两条断言把该失效形态钉死。
    expect(kernelTypes.size, 'ProcessEvent 成员解析为空（切片/正则失配）').toBeGreaterThan(0);
    expect(bridged.size, 'emitEvent 桥接解析为空（正则失配）').toBeGreaterThan(0);
    expect(kernelTypes.has('aborted')).toBe(true);
    expect(bridged.has('aborted')).toBe(true);

    const missing: string[] = [];
    for (const t of kernelTypes) {
      if (!bridged.has(t)) missing.push(t);
    }
    expect(
      missing,
      `以下 ProcessEvent 成员在内核定义但宿主 chatPanel 无 emitEvent 桥接：[${missing.join(', ')}]。` +
        `该事件将永不落盘 → 重放静默缺失（无编译错误）。新增成员时须同步桥接点。`,
    ).toEqual([]);
  });
});

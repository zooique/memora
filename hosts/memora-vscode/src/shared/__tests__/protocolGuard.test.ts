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
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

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
 */
const IPC_CHANNEL_GOVERNANCE_THRESHOLD = 152;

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

describe('协议消息类型计数守卫（V-1）', () => {
  it('protocol.ts 消息类型总数应低于治理阈值（达阈值即失败，提示启动治理评估）', () => {
    // 读取协议单一真理源源码（与运行时同一文件，非复制品，避免守卫自身漂移）
    const source = readFileSync(join(__dirname, '../protocol.ts'), 'utf-8');
    const types = extractMessageTypes(source);
    // 解析器自证：空集或只剩零散步进字面量时，阈值判断会失去意义。
    // 两个锚只证明基础结构仍可解析，不替代各消息分支的行为测试。
    expect(types.size, '协议消息提取结果为空：正则或联合类型结构已失效').toBeGreaterThan(0);
    expect(types, '协议提取缺少已知基础消息，疑似只解析到部分结构').toContain('input');
    expect(types, '协议提取缺少已知就绪消息，疑似只解析到部分结构').toContain('ready');
    const count = types.size;
    expect(
      count,
      `协议消息类型已达 ${count} 条（阈值 ${IPC_CHANNEL_GOVERNANCE_THRESHOLD}），需启动通道合并/收敛治理评估`,
    ).toBeLessThan(IPC_CHANNEL_GOVERNANCE_THRESHOLD);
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

    // 宿主消费：chatPanel + settingsPanel 两个核心入口
    const consumedFromHost = extractHostConsumedEvents([CHAT_PANEL_PATH, SETTINGS_PANEL_PATH]);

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
      `以下 Agent 事件定义在 eventEmitter.ts 中但宿主未消费（chatPanel + settingsPanel 均无 on 订阅）：[${missingConsumption.join(', ')}]。新增事件时需同步宿主订阅入口。`,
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

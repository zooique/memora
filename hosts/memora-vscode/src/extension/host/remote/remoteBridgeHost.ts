/**
 * 远程桥的宿主适配（端口实现）—— 把宿主既有能力收成 `RemoteBridgePorts` / `RemoteBridgeSecurity`
 *
 * 设计源：docs/方案-手机远程控制-20261110.md
 *   - §19.2（真源 = 按 sid 的命令执行面）
 *   - §19.3 profile 2（`loopback`：只绑 127.0.0.1、只读 + 可答、仅开发验证不交付）
 *     / profile 3（`lan`：显式开启 + 设备指纹批准，新配对默认完整控制 `approve`，可下调）
 *   - §16.2 六项安全底线（绑定地址 / 配对 / TLS / 限流 / 审计 / 监听失败显式报错）
 *   - §5.7 密钥与设备表的存放位置（`secrets` / `globalState` / `globalStorage`）
 *
 * 为什么单独一层：桥核心（`remoteBridge.ts`）刻意不 import 面板、不碰 vscode。
 * 本文件就是那段「差异段」——只回答「sid / 载荷 / 投影素材 / 身份材料 / 审批窗口从哪来」，
 * 不复制任何裁决：
 *   - 会话列表 → `buildSessionListMessage`（webview 历史列表的同一构建点）
 *   - 投影     → `chatPanel.projectSession`（与侧栏共用 `deriveSessionProjection`）
 *   - 相位     → `remotePhaseOf`（唯一折算点）
 *   - 输入投递 → `chatPanel.handleInput`（answer / send / resume 落到同一个 `handleInput`）
 *   - 身份/设备/限流/审计 → 本目录新模块（各自单一职责）
 *
 * ⚠️ 证书栈惰性加载（激活成本约束）：本文件在**扩展激活路径**上（`extension.ts` 静态
 * import `startRemoteBridge`），但 `@peculiar/x509` / `reflect-metadata` 只在 LAN 分支
 * 里用 `await import('./remoteIdentity.js')` / `await import('./remoteSecureServer.js')`
 * 动态拉起。因此远程桥未开（缺省态）时，激活过程**不会**加载证书栈——这里是唯一的
 * 加载边界，新增对这两个模块的引用时必须保持 `import type` 或在 LAN 分支内动态 import。
 * 设置页运行时开关点开启也走同一个 `startRemoteBridge(..., 'lan')`，不另开加载路径。
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { HostSessionStore } from '../sessionStore.js';
// 只引类型：轮存储实现由调用方注入，本文件不实例化（也不增加激活期加载）
import type { IRoundStore } from '@zooique/memora';
import {
  buildSessionListMessage,
  makeLastRoundStatusReader,
} from '../../../webview/helpers/sessionList.js';
// 盖章会话清单的唯一计算点（与 PC `session_activity.dispatchedSessions` 同源判据，禁另写反查）
import { collectDispatchedSessions } from '../../../webview/helpers/dispatchedSessions.js';
import type { WebviewToExtensionMessage } from '../../../shared/protocol.js';
import type { SessionViewProjection } from '../../../shared/sessionProjection.js';
import type { PendingLiveRound } from '../../../shared/turnProjection.js';
import { remotePhaseOf, type RemotePhase } from './remoteCommandPolicy.js';
import type { RemoteInterjectOutcome, RemoteStopOutcome } from './remoteCommandRouter.js';
import {
  DEFAULT_REMOTE_CAPS,
  REMOTE_CAP_FS,
  type BridgeRolePackMeta,
} from './remoteBridgeProtocol.js';
import { RemoteBridge, type RemoteBridgePorts } from './remoteBridge.js';
// 工作区文件读取执行面（纯逻辑 + 注入 IO）；本文件只提供真实 fs 实现
import { createRemoteFs, type RemoteFs, type RemoteFsEntry } from './remoteFs.js';
import { readAttachmentBytes } from './remoteAttachment.js';
// 会话 id 形态单点（草稿首发送 / 启动建空会话 / 主控建会话 / 远程新建共用，禁本文件另拼）
import { newSessionId } from '../../../webview/helpers/draftSession.js';
// 会话展示标题读口（与列表 / 标题条同一口径：标题不在这里另造第二份取法）
import { sessionTitleFor } from '../sessionTitle.js';
// 会话角色包名读口（与列表投影同一判据：`SessionMeta.activeRolePackName`）
import { readSessionRolePackName } from '../sessionRolePack.js';
// 只引类型：运行期的证书 / TLS 模块必须在 LAN 分支内动态 import（见文件头「惰性加载」）
import type { RemoteIdentity } from './remoteIdentity.js';
import {
  pairingAdmission,
  registeredTier,
  REMOTE_MAX_PAIRED_DEVICES,
  RemoteDeviceStore,
  type RemoteDeviceRecord,
} from './remoteDevices.js';
import { RemotePairing, type PairingChallenge } from './remotePairing.js';
// 用户级监听偏好（是否开启 + 内网端口）：唯一真源，环境变量启动只读不回写
import {
  DEFAULT_REMOTE_LISTEN_PORT,
  readRemoteEnabled,
  readRemoteListenPort,
  type RemotePrefsMemento,
} from './remoteHostPrefs.js';
import { RemoteFailureLimiter } from './remoteRateLimiter.js';
import { RemoteAuditLog, type RemoteAuditEvent, type RemoteAuditSink } from './remoteAudit.js';
import type { RemoteSecureServer } from './remoteSecureServer.js';
import {
  buildConfirm,
  buildDeviceActions,
  buildDeviceList,
  deviceMenuLabel,
  requiresConfirmation,
  tierLabel,
  type RemoteDeviceMenuSelection,
} from './remoteDeviceMenu.js';
import { confirmModal } from '../ui/confirmModal.js';
// 手机发图落盘端口（复用 imageIngest 真值链；本文件只装配，不复制校验）
import { ingestRemoteImages } from './remoteImageIngest.js';
import { createComposerDrafts } from '../../../webview/helpers/composerDrafts.js';
import type { ImageCache } from '../imageCache.js';

/** 桥需要的面板窄接口（只列本适配用到的三个方法，防止顺手把整个面板传进桥） */
export interface RemotePanelPort {
  /** 任意 sid 的投影（无副作用：不写 `_turnStates`、不投递、不盖章附件 URL） */
  projectSession: (sessionId: string, live?: PendingLiveRound | undefined) => SessionViewProjection;
  /**
   * 流中未落盘的 live 轮（只读；`buildLiveTurnFromBuffer` 的薄委托，§6.4.1）
   *
   * 桥的 snapshot 必须把本口结果传给 `projectSession(sid, live)`：缺了它快照只有落盘
   * history，流中正文 / 过程事件在手机上整段消失。取数真源在 chatPanel 的纯函数，
   * 本口只转交，不复制缓冲拼装逻辑（禁第二真源）。
   */
  buildLiveTurnFromBuffer: (sessionId: string) => PendingLiveRound | undefined;
  /** 远程命令投递（与 webview 落到同一个 `handleInput`；**参数顺序照抄面板**，不重排） */
  handleInput: (
    msg: Extract<WebviewToExtensionMessage, { type: 'input' }>,
    sessionId: string,
  ) => Promise<void>;
  /** 助手会话 id（工作区指针；宿主的唯一身份来源，桥不推断） */
  getAssistantSessionId: () => string | undefined;
  /**
   * 按 sid + requestId 裁决执行类审批（薄委托 `ConfirmCoordinator.answerFor`）
   *
   * 桥拿它做 `confirm_answer` 的落点：裁决真源仍在协调器（复用 `_logDecision`/`_settle`），
   * 本端口只转交事实，不自己 resolve Promise。
   */
  answerConfirm: (sessionId: string, requestId: string, approved: boolean) => boolean;
  /**
   * 该会话在途审批的只读快照（`count` + 当前卡 id/label）
   *
   * 一份快照同时喂两处：主页角标（count）与订阅补发（requestId/label）。
   * 真源 = `ConfirmCoordinator.pendingSnapshot`，桥与面板都不缓存。
   */
  pendingConfirm: (sessionId: string) => { count: number; requestId?: string; label?: string };
}

/** 适配所需的宿主依赖 */
export interface RemoteBridgeHostDeps {
  /** 面板（投影 + 投递口） */
  panel: RemotePanelPort;
  /** 会话存储（定址判据 + 列表投影素材） */
  store: HostSessionStore;
  /** 日志口（扩展输出通道） */
  log: (message: string) => void;
  /**
   * 草稿工作区存储（`cmd.kind:'draft_set'` 的落点素材；未注入 = 该入口关闭）
   *
   * 传面板同一个 `workspaceState` 即可：草稿模块是**纯 Memento 读写、无内存缓存**，
   * 因此桥侧自持一个实例与面板那个实例读写的仍是同一张表——写口唯一（同一个模块同一个
   * `acceptAt`），不是两份真源。这么接线是为了不往 `chatPanel.ts` 增成员：该文件已顶
   * `max-lines` 闸（台账 `CHATPANEL-EXTRACT-1`），为一条远端命令加 getter 就得先外置。
   */
  draftStore?: vscode.Memento;
  /**
   * 远程建会话执行面（桥的 `session_create` 落点；由调用方绑定面板的 `createSession`）
   *
   * 为什么单独注入而不放进 {@link RemotePanelPort}：端口按**结构类型**匹配整个面板实例，
   * 成员名一旦与面板同名 `createSession` 而签名不同（这里是窄口 `(sessionId, options)`），
   * 面板就整体不可赋值给端口（TS2322）。拆出来也让「远程建会话」这一件事显式可见。
   * 实现方负责：`background: true`（不把 PC 正在看的页面顶走）+ 出生来源缺省 `user`
   * + **角色包名校验**（远端传来的名字不是已校验事实，须过目录编目）。
   */
  createSession: (
    sessionId: string,
    options?: { title?: string; role?: string },
  ) => Promise<boolean>;

  /**
   * 按 sid 停止本窗口该会话的运行（`cmd.kind:'stop'` 的宿主落点）
   *
   * 实现方 = 装配点（extension.ts）的组合：先问「本窗口是否装配了该会话实例」
   * （`AgentRegistry.get`，只读探视、**不触发装配**），再把运行控制域 `handleStop` 的
   * 布尔结果折成三态。三态语义见 `RemoteStopOutcome`。
   *
   * 缺省 = 未接线：端口回 `not-here`（fail-closed）——**绝不**把「不知道」当「已停」，
   * 否则手机会在未装配 / 跨窗口时收到一个假成功。
   */
  stopSession?: (sessionId: string) => Promise<RemoteStopOutcome>;

  /**
   * 按 sid 向该会话的在途轮插话（`cmd.kind:'interject'` 的宿主落点）
   *
   * 实现方 = 装配点（extension.ts）的组合：先问本窗口是否装配了该会话实例
   * （`AgentRegistry.get`，只读探视、不触发装配），再交给运行控制域的插话执行面。
   * 结果语义见 `RemoteInterjectOutcome`：运行中入队 → queued / queued-unpersisted，
   * 满员 → rejected-limit，本轮已收场 → not-running，未装配 → not-here。
   *
   * 缺省 = 未接线：端口回 `not-here`（fail-closed）——绝不把「不知道」当「已入队」，
   * 否则手机会看到一条从未进入任何队列的「已发送」。
   */
  interjectSession?: (sessionId: string, text: string) => Promise<RemoteInterjectOutcome>;

  /**
   * 按 sid 改排队队列（`remove_queued_input` / `clear_queued_inputs` 的宿主落点，S3）
   *
   * 实现方 = 装配点（extension.ts）转发面板队列特性的 `queueOp`：同一位置定址、
   * 同一 `syncProjection`，不另造队列链。**不进 `RemotePanelPort`** 的理由与
   * `draftStore` 同款：端口按结构类型匹配整个面板实例，加成员会让既有替身集体补字段。
   *
   * `false` = 位置越界（端口把它映射为 `stale_phase`）。缺省 = 未接线：两条命令回
   * `forbidden`（fail-closed，绝不把「没改到」说成「已撤」）。
   */
  queueEdit?: (sessionId: string, op: { action: 'remove' | 'clear'; index?: number }) => boolean;

  /**
   * 角色包列表投影（跨会话只读；手机「＋」建会话前取）
   *
   * 为什么不放进 {@link RemotePanelPort}：列表是**跨会话**事实（与 `listSessions` 同族），
   * 而面板端口按结构类型匹配整个面板实例；装配点（extension.ts）手里已经有「当前实例探视」
   * 的读法，由它注入可直接复用，不必为读一次目录给面板加方法（面板还有行数上限）。
   * 没有实例（冷启动未装配）时返回空列表——手机按「不指定角色」建会话，不伪造目录。
   */
  listRolePacks: () => { packs: readonly BridgeRolePackMeta[]; defaultName?: string };
  /**
   * 轮存储（可选）：注入后会话列表才投影 `lastOutcome`（已完成 / 已中断 / 未收场），
   * 手机主页据此显示状态标签。
   *
   * 不注入 = 该字段缺省、标签不显示（信息少一项，不是错误）；但**手机端已消费该字段**，
   * 此处长期传 `undefined` 会让那部分 UI 成为死代码——要么接真，要么删 UI，不留中间态。
   */
  roundStore?: IRoundStore;
  /**
   * 工作区根（绝对路径）：手机发图落盘的目录推导参数
   *
   * 与 `MemoraChatViewProvider` / `Agent` 共用同一份 `resolveWorkspacePath()` 结果——
   * 不在桥里另算，否则图写到 A 目录、模型从 B 目录读 ⇒ 首发 `[图片不可用]`。
   */
  workspacePath: string;
  /** 图片字节缓存（落盘后预热；不传会让新会话首发丢图，装配点必须传） */
  imageCache: ImageCache;
}

/** 适配所需的 VS Code 环境（密钥 / 设备表 / 审计目录都从这里取） */
export interface RemoteBridgeHostEnv {
  /** 扩展上下文（secrets / globalState / globalStorageUri） */
  context: vscode.ExtensionContext;
}

/**
 * LAN 档运行时句柄（设备管理命令的**唯一取数口**）
 *
 * 为什么要句柄而不是让命令重建一套对象：设备表 / 口令 / 审计必须在**同一个实例**上
 * 读写——命令若新建 `RemoteDeviceStore`，桥的 `tierOf` 与命令的写入会各自看一份缓存，
 * 出现「UI 改了档、桥还按旧档拒绝」的两份判据。句柄在 LAN 启动成功后赋值，未启动 /
 * 回环档恒为 `undefined`。
 */
export interface RemoteLanHandle {
  /** 设备表（改档 / 撤销的唯一写入面；桥的 `tierOf` 也读它） */
  devices: RemoteDeviceStore;
  /** PC 身份（配对口令提示里的指纹短码） */
  identity: RemoteIdentity;
  /**
   * 与当前口令**同一代**的客户端身份（一次配对码 = 一把身份）
   *
   * 为什么要绑定口令代号：每台手机必须拿到**独立**的客户端证书，否则三台手机共用
   * 一个指纹，设备表只有一行、撤销一台等于全断。生成新口令时同时铸新身份，
   * 用户「给哪台手机复制哪条串」即决定哪台设备占哪个名额。
   *
   * 读取方（`remotePairingLink`）必须校验 `challengeCode` 与当前口令一致：
   * 换代瞬间（异步铸证尚未完成）宁可暂时不产出连接串，也不能给出「新口令 + 旧身份」的错配组合。
   */
  pairingIdentity: RemotePairingIdentity;
  /** 一次性口令状态机（重新生成口令时复用同一实例） */
  pairing: RemotePairing;
  /** 主局域网地址（展示用；取不到时为 `0.0.0.0`） */
  address: string;
  /** 实际监听端口 */
  port: number;
  /** 重新生成配对口令 + 同批铸造该代的客户端身份（覆盖旧口令、重置尝试计数、TTL 从头算） */
  regeneratePairingCode: () => Promise<PairingChallenge>;
  /** 断开该设备的全部在线连接（撤销配对时用；返回断开数） */
  disconnectDevice: (fingerprint: string) => number;
  /** 当前已连接设备的指纹（设置页「在线」真源；回环档不适用） */
  listConnectedFingerprints: () => string[];
  /** 当前配对失败封禁概况（设置页可见性真源；0 = 无封禁） */
  pairingBlocked: () => { count: number; retryAfterMs: number };
  /** 审计写入（与桥共用同一个 `RemoteAuditLog`；失败不抛出） */
  audit: (event: Omit<RemoteAuditEvent, 'at'>) => void;
  /** 输出通道日志（与桥共用同一个日志口） */
  log: (message: string) => void;
}

/** 一代配对材料：口令代号 ↔ 客户端身份（同代才可组合成连接串） */
export interface RemotePairingIdentity {
  /** 该身份绑定的口令（与 `RemotePairing.current().code` 相等才有效） */
  challengeCode: string;
  /** 该代客户端身份（随配对连接串交给手机，PC 端不持久化） */
  identity: RemoteIdentity;
}

/** 当前 LAN 句柄（仅 LAN 启动成功后赋值；deactivate 时由订阅清理） */
let remoteLanHandle: RemoteLanHandle | undefined;

/**
 * 桥的运行时登记（**两种档位都有**，用于设置页如实区分「未启动 / 开发回环 / 局域网」）
 *
 * 为什么不能只靠 {@link remoteLanHandle}：回环档没有设备表 / 口令句柄，但它在监听是事实；
 * 只按句柄判断会让 UI 把运行中的回环档显示成「未启动」——那是谎报。
 * 成功监听后赋值，deactivate 时由订阅清理（与句柄同一退出路径）。
 */
let remoteBridgeRuntime: { mode: RemoteBridgeMode; port: number } | undefined;

/**
 * 当前桥实例登记（**实例唯一**，供停止与启动去重共用）
 *
 * 为什么宿主侧也要一份：设置页的运行时开关走 `remoteSettingsOps`，它不能直接碰
 * extension.ts 里的局部回调接线。把实例与它的运行时清理绑在同一登记上，停止后状态
 * 回推、回调接线与端口占用才不会分叉。
 */
interface ActiveRemoteBridgeRegistration {
  bridge: RemoteBridge;
  /** 清运行时登记（按实例身份守卫，误清不了后来启动的新桥） */
  dispose: () => void;
}
let activeRemoteBridge: ActiveRemoteBridgeRegistration | undefined;
/** 启动在途：重复点击 / 初始启动与开关并发时只开一个监听 */
let startInFlight: Promise<RemoteBridge | undefined> | undefined;

/**
 * 最近一次启动监听失败的原因（进程内记忆，不是配置真值）
 *
 * 为什么需要：`enabled` 是持久化意图，监听失败时运行时登记仍是 `undefined`——
 * 若状态只有 `mode` 一个字段，设置页会把「已开启但端口被占用」显示成「未开启」，
 * 用户看到的是假态。这里只记录**事实**（何时失败、为什么），成功 / 停止即清空。
 */
let remoteBridgeLastError: string | undefined;

/** 取最近一次监听失败原因（无失败 = undefined；设置页状态组装用） */
export function getRemoteBridgeLastError(): string | undefined {
  return remoteBridgeLastError;
}

/**
 * 设置页开关的宿主执行面（扩展激活期注册）
 *
 * 判据由宿主持有：`isRunning` 读运行时登记，`start/stop` 负责真实启停。
 * webview 只上报 `toggle`，不传「它认为的目标状态」——那是过期 UI 制造的第二真源。
 */
export interface RemoteBridgeLifecycle {
  isRunning: () => boolean;
  start: () => Promise<{ ok: boolean; message?: string }>;
  stop: () => Promise<{ ok: boolean; message?: string }>;
}
let remoteBridgeLifecycle: RemoteBridgeLifecycle | undefined;

/** 取当前桥实例（未启动 / 启动失败 = undefined；配置页回调接线用） */
export function getActiveRemoteBridge(): RemoteBridge | undefined {
  return activeRemoteBridge?.bridge;
}

/** 按实例身份清运行时登记（LAN 句柄只在 LAN 实例退场时清） */
function clearRemoteBridgeRuntime(runtime: { mode: RemoteBridgeMode; port: number }): void {
  if (remoteBridgeRuntime !== runtime) return;
  remoteBridgeRuntime = undefined;
  // tunnel 档与 lan 档共用同一套安全句柄（配对 / 指纹 / 限流 / 审计），退场都要清
  if (runtime.mode === 'lan' || runtime.mode === 'tunnel') remoteLanHandle = undefined;
}

/** 登记新桥实例，并把同一份身份守卫挂进扩展订阅表（deactivate 与运行时开关共用） */
function registerActiveRemoteBridge(
  bridge: RemoteBridge,
  context: vscode.ExtensionContext,
  runtime: { mode: RemoteBridgeMode; port: number },
): void {
  const registration: ActiveRemoteBridgeRegistration = {
    bridge,
    dispose: () => clearRemoteBridgeRuntime(runtime),
  };
  activeRemoteBridge = registration;
  context.subscriptions.push({
    dispose: () => {
      if (activeRemoteBridge === registration) activeRemoteBridge = undefined;
      registration.dispose();
    },
  });
}

/**
 * 停止当前桥（幂等；关闭监听 + 清运行时登记/句柄）
 *
 * 先摘登记再 await：并发的第二次调用直接空转，不会同时对同一 server 调两次 close。
 */
export async function stopActiveRemoteBridge(): Promise<void> {
  const registration = activeRemoteBridge;
  activeRemoteBridge = undefined;
  // 用户主动停止 = 失败记忆失效（否则设置页会拿旧原因解释「已关闭」）
  remoteBridgeLastError = undefined;
  if (!registration) return;
  try {
    await registration.bridge.stop();
  } finally {
    registration.dispose();
  }
}

/** 注册设置页开关的执行面（扩展激活期调用一次） */
export function registerRemoteBridgeLifecycle(lifecycle: RemoteBridgeLifecycle): void {
  remoteBridgeLifecycle = lifecycle;
}

/** 翻转远程桥：当前运行时为真 → 停，否则按 LAN 档启动（目标态由宿主裁决） */
export async function toggleRemoteBridge(): Promise<{ ok: boolean; message?: string }> {
  const lifecycle = remoteBridgeLifecycle;
  if (!lifecycle) {
    return { ok: false, message: vscode.l10n.t('Remote control is unavailable in this window.') };
  }
  return lifecycle.isRunning() ? lifecycle.stop() : lifecycle.start();
}

/**
 * 取 LAN 运行时句柄
 *
 * @returns 句柄；LAN 未启动 / 启动失败 / 回环档 = `undefined`
 */
export function getRemoteLanHandle(): RemoteLanHandle | undefined {
  return remoteLanHandle;
}

/**
 * 取桥的运行时登记（含回环档）
 *
 * @returns `{ mode, port }`；未监听 / 启动失败 = `undefined`
 */
export function getRemoteBridgeRuntime(): { mode: RemoteBridgeMode; port: number } | undefined {
  return remoteBridgeRuntime;
}

/**
 * 把宿主能力收成桥端口
 *
 * @param deps 面板 + 会话存储 + 日志口
 */
export function createRemoteBridgePorts(deps: RemoteBridgeHostDeps): RemoteBridgePorts {
  const { panel, store, createSession: createSessionOnHost } = deps;
  // 文件访问器：无状态（每次调用现读 `workspaceFolders`），两份桥档位各建一份也不共享缓存
  const remoteFs: RemoteFs = createHostRemoteFs();
  // 相位折算单点：端口 `phaseOf` 与 `listSessions` 在跑集合共用，避免两处各写一份判据而漂移
  const phaseOfSession = (sessionId: string): RemotePhase =>
    remotePhaseOf(
      // live 并入投影：流中首帧前 state 就该是 running，不能等落盘（§6.4.1）
      panel.projectSession(sessionId, panel.buildLiveTurnFromBuffer(sessionId)).state,
      panel.pendingConfirm(sessionId).count > 0,
    );
  return {
    // 列表：currentSessionId 传空串 = 不排除任何会话（手机端有自己的「当前」概念）；
    // 助手会话仍排除（它不是工作会话，助手身份经 hello_ok.assistantSid 单独下发）
    listSessions: () => {
      const assistantSid = panel.getAssistantSessionId();
      // 末位轮状态读取口与 webview 历史列表同源（makeLastRoundStatusReader 单点能力探测）
      const message = buildSessionListMessage(
        store,
        '',
        vscode.l10n,
        makeLastRoundStatusReader(deps.roundStore),
        assistantSid,
      );
      // 待审批数：主页角标的唯一来源（真源在确认协调器，此处只做逐条转述）。
      // 恒写（含 0）：0 是「PC 端已裁决、待裁决清空」的显式证据，手机靠「读到 0」清旧
      // 审批卡；0 一旦省略就与「旧宿主没这个字段」不可区分，清卡分支永不触发
      // （与快照 pendingConfirmCount 同一理由，两层发射口径必须一致）。
      const sessions = message.sessions.map((session) => ({
        ...session,
        pendingConfirmCount: panel.pendingConfirm(session.sessionId).count,
      }));
      // 宝派发的会话清单：复用 `collectDispatchedSessions`（与 PC `session_activity` 同一判据
      // `Round.dispatchedBy.from === 助手会话`）。桥层不持本进程创建者账本 ⇒ `childrenOf` 传空，
      // 只做「轮次反查」——落盘 `dispatchedBy` 即归属真源，重启后也准（账本只影响首轮未落盘的实时性）。
      const dispatchedSessions = assistantSid
        ? collectDispatchedSessions({
            orchestratorId: assistantSid,
            childrenOf: () => [],
            readRoundIds: (sid) => store.getRoundIds(sid),
            readRound: (rid) => deps.roundStore?.getById(rid) ?? undefined,
            listSessionIds: () => store.listSessions(),
            titleFor: (sid) => sessionTitleFor(store, sid, vscode.l10n),
            lastTurnAt: (sid) => store.getSessionMeta(sid)?.updatedAt ?? '',
          })
        : [];
      // 在跑集合：只列派发清单内、相位折算为 `running` 的会话（最小实现）。
      // 全局在跑集合与实时推送属待复核项（见台账）；此处随列表请求现算，不引入轮询。
      const runningIds = dispatchedSessions
        .filter((d) => phaseOfSession(d.sid) === 'running')
        .map((d) => d.sid);
      return {
        sessions,
        archivedIds: message.archivedIds,
        assistantSid,
        dispatchedSessions,
        runningIds,
      };
    },
    // 角色包列表：投影与默认名都由装配点注入（本文件不判目录、不读配置）
    listRolePacks: () => deps.listRolePacks(),
    // 文件面：根名称 / 列目录 / 读文本全部落 `remoteFs`（路径判据与截断只在那里）
    listWorkspaceRoots: () => remoteFs.roots(),
    listWorkspaceFiles: (root, relPath) => remoteFs.list(root, relPath),
    readWorkspaceFile: (root, relPath) => remoteFs.read(root, relPath),
    // 图片字节：按 sha256 + mime 经 projectDataDir 同源定位（blob 通道，与文本面不同族）
    readAttachment: (ref, mime) =>
      readAttachmentBytes(ref, mime, {
        workspacePath: deps.workspacePath,
        io: {
          stat: async (absPath) => {
            const stat = await fs.promises.stat(absPath);
            return { isFile: stat.isFile(), size: stat.size };
          },
          readFile: (absPath) => fs.promises.readFile(absPath),
        },
      }),
    // 手机发图：提案 → 落盘换真（真值链复用 imageIngest，缓存预热同一实例）
    ingestRemoteImages: (proposals) =>
      ingestRemoteImages(proposals, {
        workspacePath: deps.workspacePath,
        imageCache: deps.imageCache,
        log: deps.log,
      }),
    // 定址：只认存储里的会话 id（草稿态无 id，天然落空 ⇒ no_session，§6.6 断路器）
    hasSession: (sessionId) => store.listSessions().includes(sessionId),
    // 相位：素材来自实时投影（不是 `_turnStates` —— 那份只在有视图时更新）；
    // confirmPending 接真源：待裁决期间即使 TurnState=running 也折算为 confirm-pending，
    // 该相位下准入由相位表裁决（`confirm_answer` 可答、`stop` 恒放行、其余按列拒绝）。
    // 折算逻辑收敛到本地 `phaseOfSession`（与 listSessions 在跑集合同源，防两份判据漂移）。
    phaseOf: (sessionId) => phaseOfSession(sessionId),
    // 快照带 live：流中正文 / 过程事件在手机上可见（§6.4.1 唯一取数口）。
    // 待裁决数在桥层贴上去（真源仍是 `ConfirmCoordinator`，经 `panel.pendingConfirm` 转述）：
    // 不塞进 `projectSession` 的返回值——那是 webview 与桥共用的投影，webview 不消费该字段，
    // 放进去等于让一份「远程专用载荷」污染共用投影。
    snapshot: (sessionId) => {
      const projection = panel.projectSession(sessionId, panel.buildLiveTurnFromBuffer(sessionId));
      return { ...projection, pendingConfirmCount: panel.pendingConfirm(sessionId).count };
    },
    // 投递：与 webview 同一个入口；失败只记日志（投递可靠性不靠桥重试，靠手机重拉快照）
    deliverInput: (sessionId, input) => {
      void panel.handleInput(input, sessionId).catch((err: unknown) => {
        deps.log(`[REMOTE-BRIDGE] 输入投递失败 sid=${sessionId}: ${String(err)}`);
      });
    },
    // 审批裁决：转交确认协调器的既有 answerFor（不自己 resolve、不另建裁决链）
    answerConfirm: (sessionId, requestId, approved) =>
      panel.answerConfirm(sessionId, requestId, approved),
    // 停止：装配点已把「本窗口是否装配 + handleStop 布尔」折成三态；未接线时 fail-closed
    stopSession: deps.stopSession ?? (async () => 'not-here' as const),
    // 插话：落运行控制域的在途轮；未接线时 fail-closed（不静默当已入队）
    interjectSession: deps.interjectSession ?? (async () => 'not-here' as const),
    // 队列编辑（S3）：落面板队列特性（同一位置定址 / 同一投影同步）；未注入即未接线
    queueEdit: deps.queueEdit,
    // 草稿单写（S2）：落 `composerDrafts.acceptAt`（唯一写口）；未注入 draftStore 时保持未接线
    acceptDraft: deps.draftStore
      ? (() => {
          const drafts = createComposerDrafts(() => deps.draftStore);
          return (sessionId: string, text: string, baseRevision: number) =>
            drafts.acceptAt(sessionId, text, baseRevision);
        })()
      : undefined,
    // 在途审批快照：订阅时补发审批卡（审批真源仍在 ConfirmCoordinator）
    pendingConfirm: (sessionId) => panel.pendingConfirm(sessionId),
    // 手机「＋」建会话：id 由宿主生成（身份归上游，手机不得自造 / 差分反推），
    // 执行面复用面板 createSession（background：不把 PC 正在看的页面顶走）；
    // 出生来源缺省即 user——手机是用户的手，不传 agentCreated（冒充宝 = 第二真源）
    createSession: async ({ title, role }) => {
      const sessionId = newSessionId();
      const ok = await createSessionOnHost(sessionId, { title, role });
      if (!ok) return { ok: false };
      // 标题 / 角色都读会话元数据（与列表 / 标题条同一读口），不拿手机传入值冒充实际落成
      const landedRole = readSessionRolePackName(store, sessionId);
      return {
        ok: true,
        sid: sessionId,
        title: sessionTitleFor(store, sessionId, vscode.l10n),
        ...(landedRole ? { role: landedRole } : {}),
      };
    },
  };
}

/** 开发启动开关（缺省不启动；`1` 兼容旧值，等同 `loopback`） */
export const REMOTE_BRIDGE_ENV = 'MEMORA_REMOTE_BRIDGE';
/** 端口覆盖（开发预设；用户面端口走设置页，持久值优先于它） */
export const REMOTE_BRIDGE_PORT_ENV = 'MEMORA_REMOTE_BRIDGE_PORT';

/**
 * 桥档位（§19.3 profile 2 / 3 / 4）
 *
 * - `loopback`：开发验证，无安全接线，仅绑 127.0.0.1；
 * - `lan`：局域网档，完整安全接线，绑 0.0.0.0；
 * - `tunnel`：隧道档（profile 4），**复用 lan 的完整安全接线**但只绑 127.0.0.1，
 *   对外由用户自接隧道进程转发（§4.6.1 第 5 条：R1 不破例）。
 */
export type RemoteBridgeMode = 'loopback' | 'lan' | 'tunnel';

/**
 * LAN / 隧道两档的绑定配置（安全判据唯一实现，纯函数）
 *
 * 两档共用同一套安全接线，差别只有两个值：
 * - 绑定地址：LAN 绑 `0.0.0.0`；隧道绑 `127.0.0.1`（§4.6.1 第 5 条，R1 不破例）；
 * - 句柄地址：LAN 用识别到的 LAN 地址；隧道**置空** ⇒ 配对串必须走用户配置的对外地址，
 *   且不会把手机拨不到的 LAN 地址塞进 `hp` 附加候选（fail-closed，§5.3）。
 *
 * @param mode       安全档位
 * @param lanAddress 识别到的 LAN 地址（隧道档忽略）
 */
export function remoteBindConfig(
  mode: 'lan' | 'tunnel',
  lanAddress: string | undefined,
): { host: string; handleAddress: string } {
  return mode === 'tunnel'
    ? { host: '127.0.0.1', handleAddress: '' }
    : { host: '0.0.0.0', handleAddress: lanAddress ?? '0.0.0.0' };
}

/** 审计文件名（放 `globalStorage`，不写 `.memora`，§16.2 G5；写入侧与设置页读取侧共用本常量） */
export const REMOTE_AUDIT_FILE_NAME = 'remote-audit.log';

/**
 * 解析启动档位
 *
 * 优先级：显式参数（设置页开关 / 测试）> 环境变量预设 > 持久化的用户开启状态。
 * 环境变量写错词仍然 fail-closed（不启动），不拿持久开关兜底——那会让人以为环境变量生效了。
 * 持久开关只**读**不写：激活恢复不是用户动作，回写会让「环境预设」伪装成「用户意图」。
 */
function resolveMode(
  modeOverride?: RemoteBridgeMode,
  memento?: RemotePrefsMemento,
): { mode?: RemoteBridgeMode; raw?: string } {
  // 运行时开关显式传 LAN：用户在本页点开启就是「显式开启」，不再读启动期环境变量。
  if (modeOverride) return { mode: modeOverride };
  const raw = process.env[REMOTE_BRIDGE_ENV]?.trim().toLowerCase();
  if (raw) {
    if (raw === '1' || raw === 'loopback') return { mode: 'loopback', raw };
    if (raw === 'lan') return { mode: 'lan', raw };
    // 隧道档只做启动预设：页内开关固定走 lan（§19.3「启动预设 ≠ 运行时开关」），
    // 用户要在隧道场景用，须显式设 MEMORA_REMOTE_BRIDGE=tunnel 后重载窗口。
    if (raw === 'tunnel') return { mode: 'tunnel', raw };
    return { raw };
  }
  // 无环境预设：恢复用户上次在设置页显式开启过的 LAN 状态（REMOTE-RECONNECT-1 修法 b）
  if (memento && readRemoteEnabled(memento)) return { mode: 'lan', raw: 'enabled' };
  return {};
}

/**
 * 读端口环境变量
 *
 * @returns 合法端口（0 = 系统分配）；未设置 / 非法值 = undefined（由各档自己兜底）
 */
function resolveEnvPort(): number | undefined {
  const raw = process.env[REMOTE_BRIDGE_PORT_ENV];
  if (raw === undefined || raw.trim() === '') return undefined;
  const port = Number.parseInt(raw, 10);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : undefined;
}

/**
 * LAN 监听端口优先级（纯函数，便于单测）
 *
 * 显式参数（测试 / 内部调用）> 设置页保存值 > 环境变量预设 > 推荐端口 47831。
 * 为什么持久值排环境变量之前：用户面端口是设置页的事实，环境变量只是开发预设；
 * 两者都在时以用户显式保存为准（否则「设置页显示 50000、实际监听 4123」= 双真源）。
 *
 * @param override  显式传入的端口（测试用；缺省不参与）
 * @param persisted 设置页保存的端口（未配置 = undefined）
 * @param envPort   环境变量预设（未设置 = undefined）
 */
export function resolveLanPortValue(
  override: number | undefined,
  persisted: number | undefined,
  envPort: number | undefined,
): number {
  if (override !== undefined) return override;
  if (persisted !== undefined) return persisted;
  if (envPort !== undefined) return envPort;
  return DEFAULT_REMOTE_LISTEN_PORT;
}

/**
 * 把监听失败翻译成用户可读文案
 *
 * 端口占用必须显式点名「可能另一个窗口已开启远程控制」：固定端口后的常见后果，
 * 静默回落随机端口会让手机档案再次失效（那道回退已按纪律移除）。
 *
 * @param err  监听抛出的异常
 * @param port 尝试监听的端口
 */
export function describeListenError(err: unknown, port: number): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'EADDRINUSE') {
    return `端口 ${port} 已被占用（可能另一个 VS Code 窗口已开启远程控制），请在「设置 → 远程控制」换一个端口后重试。`;
  }
  if (code === 'EACCES') {
    return `没有权限监听端口 ${port}（1024 以下端口通常需要管理员权限），请改用 1024–65535 之间的端口。`;
  }
  return String(err);
}

/**
 * 按环境变量启动远程桥
 *
 * - `loopback`（或旧值 `1`）：回环档，行为与 profile 2 完全一致（只绑 127.0.0.1）；
 * - `lan`：局域网档，TLS + 指纹配对 + 限流 + 审计（§16.2 六项底线）；
 * - 未设置 / 未知值：不创建实例、不开端口。
 *
 * 监听失败必须显式报错并保持未监听态（§16.2），故异常转成用户可见的警告，不静默吞。
 *
 * @param deps         宿主能力
 * @param hostEnv      扩展上下文（密钥 / 设备表 / 审计目录 / 用户偏好）
 * @param modeOverride 运行时开关显式指定的档位（缺省才读环境变量的启动预设）
 * @param portOverride 显式监听端口（仅测试 / 内部调用；缺省走设置页保存值 → 环境预设 → 47831）
 * @returns 桥实例（未监听时返回 undefined）
 */
export async function startRemoteBridge(
  deps: RemoteBridgeHostDeps,
  hostEnv: RemoteBridgeHostEnv,
  modeOverride?: RemoteBridgeMode,
  portOverride?: number,
): Promise<RemoteBridge | undefined> {
  // 已在监听 / 正在启动时不重复开端口：开关的 isRunning 与这里同源。
  if (activeRemoteBridge) return activeRemoteBridge.bridge;
  if (startInFlight) return startInFlight;
  // 持久开关只在「没有显式档位 / 没有环境预设」时才参与（见 resolveMode 注释）
  const { mode, raw } = resolveMode(modeOverride, hostEnv.context.globalState);
  if (!mode) {
    if (raw) deps.log(`[REMOTE-BRIDGE] 未知开关值 ${raw}，不启动（可用：loopback / lan）`);
    return undefined;
  }
  if (raw === 'enabled') deps.log('[REMOTE-BRIDGE] 恢复上次开启的远程控制（LAN 档）');
  const pending = (
    mode === 'loopback'
      ? startLoopbackBridge(deps, hostEnv.context)
      : startLanBridge(deps, hostEnv.context, portOverride, mode)
  ).finally(() => {
    startInFlight = undefined;
  });
  startInFlight = pending;
  return pending;
}

/**
 * 回环档（profile 2 · 仅开发验证）
 *
 * @param deps    宿主能力
 * @param context 扩展上下文（仅用于 deactivate 时清理运行时登记）
 */
async function startLoopbackBridge(
  deps: RemoteBridgeHostDeps,
  context: vscode.ExtensionContext,
): Promise<RemoteBridge> {
  const bridge = new RemoteBridge(createRemoteBridgePorts(deps), {
    pcId: 'memora-loopback',
    // 回环档只做开发验证：默认系统分配（0），环境变量可覆盖
    port: resolveEnvPort() ?? 0,
    log: deps.log,
  });
  try {
    const started = await bridge.start();
    // 运行时登记：回环档没有设备句柄，但「在监听」是设置页必须如实显示的事实
    const runtime = { mode: 'loopback' as const, port: started.port };
    remoteBridgeRuntime = runtime;
    // 监听成功即清失败记忆：设置页不该继续显示上一次的失败原因
    remoteBridgeLastError = undefined;
    registerActiveRemoteBridge(bridge, context, runtime);
    deps.log(`[REMOTE-BRIDGE] listening on 127.0.0.1:${started.port}（profile 2 · 仅开发验证）`);
    void vscode.window.showInformationMessage(
      `Memora 远程桥（开发验证）已监听 127.0.0.1:${started.port}`,
    );
  } catch (err) {
    // 端口占用 / 权限不足：显式报错 + 保持未监听（禁止「失败但 UI 显示已连接」）
    const message = describeListenError(err, resolveEnvPort() ?? 0);
    remoteBridgeLastError = message;
    deps.log(`[REMOTE-BRIDGE] 启动失败: ${message}`);
    void vscode.window.showWarningMessage(`Memora 远程桥启动失败：${message}`);
  }
  return bridge;
}

/**
 * 局域网档（profile 3）—— 六项安全底线的宿主接线
 *
 * 身份 / 设备表 / 限流 / 审计全部落在宿主持久层：
 *   - 私钥 → `context.secrets`（§5.7，绝不落工作区）
 *   - 设备表 → `context.globalState`（不含密钥）
 *   - 审计 → `globalStorage/remote-audit.log`（只追加）
 *
 * @param deps    宿主能力
 * @param context 扩展上下文
 * @param portOverride 显式端口（测试 / 内部调用；缺省走设置页保存值 → 环境预设 → 47831）
 * @param mode 档位：`lan` 绑 0.0.0.0；`tunnel` 绑 127.0.0.1（安全接线逐字共用，§4.6.1 第 5 条）
 */
async function startLanBridge(
  deps: RemoteBridgeHostDeps,
  context: vscode.ExtensionContext,
  portOverride?: number,
  mode: 'lan' | 'tunnel' = 'lan',
): Promise<RemoteBridge | undefined> {
  const isTunnel = mode === 'tunnel';
  const { log } = deps;
  // 本次实际要监听的端口：固定端口是「重启后手机还能连」的前提（REMOTE-RECONNECT-1 修法 a）
  const port = resolveLanPortValue(
    portOverride,
    readRemoteListenPort(context.globalState),
    resolveEnvPort(),
  );
  // §16.2 另两条硬前置之一：工作区未受信任 ⇒ 拒绝入站（不静默降级成只读）
  if (!vscode.workspace.isTrusted) {
    const message = '当前工作区未受信任，局域网档未启动。请先信任工作区再重试。';
    remoteBridgeLastError = message;
    log(`[REMOTE-BRIDGE] ${message}`);
    void vscode.window.showWarningMessage(`Memora 远程桥（局域网）未启动：${message}`);
    return undefined;
  }
  let secure: RemoteSecureServer | undefined;
  try {
    // 证书栈（@peculiar/x509 + reflect-metadata）**只在这一支惰性加载**：
    // 扩展激活路径（extension.ts → 本文件）不 import 它们，远程桥未开时零加载成本。
    const { loadOrCreateRemoteIdentity, createRemoteIdentity } =
      await import('./remoteIdentity.js');
    const { createRemoteSecureServer } = await import('./remoteSecureServer.js');
    // ① 身份：SecretStorage 里的长期证书 / 私钥（缺失或损坏自动重建）
    const identity: RemoteIdentity = await loadOrCreateRemoteIdentity(
      {
        get: async (key) => context.secrets.get(key),
        store: async (key, value) => {
          await context.secrets.store(key, value);
        },
      },
      log,
    );
    // ①b 第一代客户端身份：与启动时生成的口令配对（同代才可组合成连接串）
    const clientIdentity: RemoteIdentity = await createRemoteIdentity();
    // ② 设备表：globalState（只存指纹 / 档位 / 时间，不含密钥）
    const devices = new RemoteDeviceStore(context.globalState, log);
    // ③ 审计：globalStorage 下的追加式文件
    const auditLog = new RemoteAuditLog(
      createAuditSink(context.globalStorageUri.fsPath),
      Date.now,
      log,
    );
    // ④ 一次性口令 + 失败限流（均为进程内状态，重启即重置）
    const pairing = new RemotePairing();
    const limiter = new RemoteFailureLimiter({ log });
    // ⑤ TLS 面：证书指纹映射 + 握手层失败限流 / 审计（与 hello 共用同一限流器与审计文件）
    const secureServer = createRemoteSecureServer({
      identity,
      log,
      security: {
        // 封禁判据与桥的 hello 直连同一个 limiter：TLS 层与业务层不各记一套账
        isBlocked: (ip) => limiter.check(ip).blocked,
        noteFailure: (ip) => {
          limiter.noteFailure(ip);
        },
        // 握手层审计与桥共用同一追加式文件（record 永不 reject）
        audit: (event) => auditLog.record(event),
      },
    });
    // 供 catch 分支关闭半启动的 server（正常路径由 bridge.stop() 关闭）
    secure = secureServer;
    const bridge = new RemoteBridge(createRemoteBridgePorts(deps), {
      pcId: `memora-${isTunnel ? 'tunnel' : 'lan'}-${identity.shortFp}`,
      port,
      // 安全边界（§4.6.1 第 5 条）：绑定地址判据唯一实现在 remoteBindConfig
      host: remoteBindConfig(mode, undefined).host,
      server: secureServer.server,
      // LAN / 隧道档都声明文件能力：此函数只服务两档，均要求已配对档位（≥ send）；
      // 回环档走 startLoopbackBridge、没有档位表且可能被任意本地进程连上 ⇒ 不给 `fs`
      // 声明，手机不显示文件入口。隧道档虽只绑回环，但安全接线与 LAN 逐字共用。
      // 排队读面**不在 caps 里**（2026-12-16 撤除 `queue_view`）：它是纯下行载荷，
      // 手机对未知 delta kind 自行兜底，声明与否都不改变行为——理由见 remoteBridgeProtocol。
      caps: [...DEFAULT_REMOTE_CAPS, REMOTE_CAP_FS],
      security: {
        fingerprintOf: (socket) => secureServer.fingerprintOf(socket),
        tierOf: (fingerprint) => devices.get(fingerprint)?.tier,
        verifyPasscode: (code) => pairing.verify(code),
        // 口令只在设备登记成功后消费（批准期间手机超时重连不得烧码）
        consumePasscode: () => pairing.consume(),
        // 批准弹窗要如实说出「这是第几台 / 是否已满额」——上限是用户可见的后果，不能静默拒绝
        requestApproval: (info) => requestDeviceApproval(info, devices.list()),
        registerDevice: (info) => {
          // 写入面与批准弹窗共用同一份准入判据（`pairingAdmission`）；走到这里已通过批准，
          // 因此这里只做「新设备默认档 / 重新配对保留原档位」的落地，不重复弹窗。
          const existing = devices.get(info.fingerprint);
          void devices
            .upsert({
              fingerprint: info.fingerprint,
              shortFp: info.shortFp,
              name: info.name,
              // 2026-11-30 拍板：设备由用户自己生成配对码添加，新配对默认「完整控制」（approve）；
              // 只读 / 可发两档仍由用户在设备管理里手动下调。重新配对保留原档位（`registeredTier` 单一判据）。
              tier: registeredTier(existing),
              // 重新配对保留首次配对时刻（它是「何时登记的」事实，不该被重连改写）
              pairedAt: existing?.pairedAt ?? Date.now(),
            })
            .catch((err: unknown) => log(`[REMOTE-BRIDGE] 写设备表失败: ${String(err)}`));
        },
        rateLimit: {
          check: (key) => limiter.check(key),
          noteFailure: (key) => limiter.noteFailure(key),
          noteSuccess: (key) => limiter.noteSuccess(key),
        },
        // record 约定永不 reject；返回 Promise，桥 stop() 会等 bridge_stopped 落盘
        audit: (event) => auditLog.record(event),
      },
      log,
    });
    const started = await bridge.start();
    // 运行时登记（lan / tunnel 共用一份安全接线）：设置页据此显示「局域网 / 隧道 · 端口」
    const runtime: { mode: 'lan' | 'tunnel'; port: number } = {
      mode: isTunnel ? 'tunnel' : 'lan',
      port: started.port,
    };
    remoteBridgeRuntime = runtime;
    // 监听成功即清失败记忆（设置页不再显示上一次的端口占用等旧原因）
    remoteBridgeLastError = undefined;
    // ⑥ 监听成功后才生成口令并展示：TTL 从「用户看到」开始算
    const challenge = pairing.start();
    // 口令与身份必须同代：把启动时铸好的第一把身份绑定到刚生成的口令上。
    // 之后每次「新配对码」都走 regeneratePairingCode（换口令 + 换身份，一台手机一把）。
    const pairingIdentity: RemotePairingIdentity = {
      challengeCode: challenge.code,
      identity: clientIdentity,
    };
    const addresses = listLanAddresses();
    const where = addresses.length > 0 ? addresses.join(' / ') : '（未找到局域网地址）';
    // 隧道档只绑回环：日志与审计如实说 127.0.0.1，不拿 LAN 地址冒充拨号地址（§4.6.1 第 5 条）
    const listenWhere = isTunnel ? '127.0.0.1' : where;
    // 监听成功 / 停止都是安全事实（§16.2 G5）：地址 + 端口与用户看到的提示同源
    void auditLog.record({ event: 'bridge_listening', detail: `${listenWhere}:${started.port}` });
    // 设备管理命令的运行时句柄：与桥共用同一套设备表 / 口令 / 审计实例（不重建第二份）
    remoteLanHandle = {
      devices,
      identity,
      pairingIdentity,
      pairing,
      // 隧道档句柄地址置空（判据见 remoteBindConfig）：配对串必须走用户配置的对外地址，
      // 且不会把手机拨不到的 LAN 地址塞进 hp 附加候选拖长失败等待。
      address: remoteBindConfig(mode, addresses[0]).handleAddress,
      port: started.port,
      // 换代：换口令 + 铸新身份（顺序上先换口令；铸证完成前 pairingMaterialOfHandle 会因
      // challengeCode 不匹配而不产出连接串，宁可短暂隐藏也不给错配组合）
      regeneratePairingCode: async () => {
        const nextChallenge = pairing.start();
        // 用户换码 = 主动发起新尝试：旧码连错造成的封禁不能继续挡住这台手机
        limiter.reset();
        pairingIdentity.identity = await createRemoteIdentity();
        pairingIdentity.challengeCode = nextChallenge.code;
        return nextChallenge;
      },
      disconnectDevice: (fingerprint) => bridge.disconnectDevice(fingerprint),
      listConnectedFingerprints: () => bridge.connectedFingerprints(),
      pairingBlocked: () => limiter.blockedSummary(),
      audit: (event) => {
        void auditLog.record(event);
      },
      log,
    };
    // 同一份登记供 deactivate 与运行时开关共用（stop 与 deactivate 是同一退出路径）
    registerActiveRemoteBridge(bridge, context, runtime);
    const label = isTunnel ? '隧道' : '局域网';
    // 口令只走用户可见通知 / 配对链接，不进输出通道或导出日志（日志可能被收集）。
    log(
      `[REMOTE-BRIDGE] listening on ${listenWhere}:${started.port}（${label}，PC 指纹 ${identity.shortFp}）`,
    );
    void vscode.window.showInformationMessage(
      `Memora 远程桥（${label}）已监听 ${listenWhere}:${started.port}；` +
        `配对口令 ${challenge.code}（5 分钟内有效、一次即废）；PC 指纹 ${identity.shortFp}`,
    );
    return bridge;
  } catch (err) {
    // 监听失败 / 身份材料不可用：显式报错 + 保持未监听（禁止「失败但 UI 显示已连接」）
    const message = describeListenError(err, port);
    remoteBridgeLastError = message;
    log(`[REMOTE-BRIDGE] ${isTunnel ? '隧道' : 'LAN'} 档启动失败: ${message}`);
    void vscode.window.showWarningMessage(
      `Memora 远程桥（${isTunnel ? '隧道' : '局域网'}）启动失败：${message}`,
    );
    await secure?.close().catch(() => undefined);
    return undefined;
  }
}

/**
 * 首次配对的人工批准（模态框）
 *
 * 拒绝 / 关闭一律视为拒绝（fail-closed）；不阻塞 VS Code 其他窗口。
 *
 * 上限必须在弹窗里如实说出：已登记 {@link REMOTE_MAX_PAIRED_DEVICES} 台时**直接拒绝**
 * （先撤销一台再来），不自动挤掉任何设备——静默替换会让用户以为只是新增一台。
 *
 * @param info     待批准设备（指纹短码 + 展示名 + 来源 IP）
 * @param existing 当前设备表快照（用于判定名额与如实展示「这是第几台」）
 */
async function requestDeviceApproval(
  info: {
    fingerprint: string;
    shortFp: string;
    name: string;
    ip?: string;
  },
  existing: readonly RemoteDeviceRecord[],
): Promise<boolean> {
  const verdict = pairingAdmission(existing, info.fingerprint);
  if (verdict === 'full') {
    // 满额不是错误操作，是资源约束：用信息提示说清「先撤销哪一步」，不弹确认框
    void vscode.window.showWarningMessage(
      `这台手机无法配对：已登记 ${REMOTE_MAX_PAIRED_DEVICES} 台设备（上限）。` +
        '请先在「设置 → 远程控制」或「Memora 远程设备」里撤销一台，再重新生成配对码。',
    );
    return false;
  }
  const from = info.ip ? `，来自 ${info.ip}` : '';
  // 名额口径：已登记 + 1（repair 不占新名额，如实写「重新配对」）
  const quota =
    verdict === 'repair'
      ? '这台设备此前已登记（重新配对，不占新名额）。'
      : `这将是第 ${existing.length + 1} 台设备（上限 ${REMOTE_MAX_PAIRED_DEVICES} 台）。`;
  // 模态确认必须走唯一入口（系统自带 Cancel 解析为 undefined ⇒ fail-closed）
  return confirmModal({
    message: `手机「${info.name}」请求配对（指纹 ${info.shortFp}${from}）`,
    detail: `允许后该设备获得完整控制（approve 档：看会话、发消息、答复执行类审批），之后免口令重连；可随时下调为只读或可发。${quota}取消或关闭窗口视为拒绝。`,
    confirmLabel: '允许',
  });
}

/**
 * 工作区文件访问器的真实 IO 实现
 *
 * 判据全在 `remoteFs`（路径逃逸 / 隐藏面 / 排序 / 截断 / 二进制）；本函数只回答两件事：
 *   - 「这个目录里有什么」（符号链接一律不列：链接可指向工作区外，是逃逸通道）；
 *   - 「这个文件的前 N 字节是什么 + 总大小」（用文件句柄读，不把整文件读进内存）。
 *
 * 根来源用函数而不是快照：工作区文件夹可随时增删，快照会让手机看到已关闭的根。
 */
function createHostRemoteFs(): RemoteFs {
  return createRemoteFs({
    roots: () =>
      (vscode.workspace.workspaceFolders ?? []).map((folder) => ({
        name: folder.name,
        path: folder.uri.fsPath,
      })),
    io: {
      readdir: async (absPath) => {
        const dirents = await fs.promises.readdir(absPath, { withFileTypes: true });
        const entries: RemoteFsEntry[] = [];
        for (const dirent of dirents) {
          // 不跟随符号链接：即使链接落在工作区内，目标也可能在外部（判据不依赖解析时机）
          if (dirent.isSymbolicLink()) continue;
          if (dirent.isDirectory()) entries.push({ name: dirent.name, kind: 'dir' });
          else if (dirent.isFile()) entries.push({ name: dirent.name, kind: 'file' });
        }
        return entries;
      },
      readHead: async (absPath, maxBytes) => {
        const handle = await fs.promises.open(absPath, 'r');
        try {
          const stat = await handle.stat();
          if (!stat.isFile()) {
            // 目录 / 设备节点不给读：映射成 `not_file`（不把 EISDIR 的原文透给手机）
            const err: NodeJS.ErrnoException = new Error('EISDIR');
            err.code = 'EISDIR';
            throw err;
          }
          const length = Math.min(stat.size, maxBytes);
          const buffer = Buffer.alloc(length);
          if (length > 0) await handle.read(buffer, 0, length, 0);
          return { bytes: buffer, size: stat.size };
        } finally {
          await handle.close();
        }
      },
      // 真实路径：用于「工作区内软链指向区外」的第二道包含判据（见 remoteFs 注释）
      realpath: (absPath) => fs.promises.realpath(absPath),
    },
  });
}

/**
 * 审计落盘口（`globalStorage/remote-audit.log`，一条一行，只追加）
 *
 * @param dir `context.globalStorageUri.fsPath`
 */
export function createAuditSink(dir: string): RemoteAuditSink {
  const file = path.join(dir, REMOTE_AUDIT_FILE_NAME);
  /** 目录建过没有（只建一次，同步）：见下方 append 注释 */
  let dirReady = false;
  /**
   * 建目录（同步、幂等）
   *
   * 为什么不在 `append` 里每次 `await mkdir`：那是「写不进去」被拖成「永远不返回」的唯一入口——
   * 2026-12-23 真机实测中 append 被调用、路径正确、零异常，可文件一行都没有；把首个 await
   * 换成同步建目录后，append 只剩一次 appendFile，失败必然落进 `RemoteAuditLog` 的 catch。
   */
  const ensureDir = (): void => {
    if (dirReady) return;
    fs.mkdirSync(dir, { recursive: true });
    dirReady = true;
  };
  return {
    append: async (line) => {
      ensureDir();
      await fs.promises.appendFile(file, `${line}\n`, 'utf8');
    },
  };
}

/**
 * 列出局域网 IPv4 地址（排除回环）
 *
 * 只用于「监听地址」展示（§16.2 G1：必须显示当前绑定地址），不参与绑定决策。
 * 注意：`internal` 只标回环，不排除 169.254 / 私网段——它们恰恰就是手机要连的地址。
 */
function listLanAddresses(): string[] {
  const addresses: string[] = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      addresses.push(entry.address);
    }
  }
  return addresses;
}

// ─── 设备管理命令（`memora.remoteDevices`）──────────────────────────────

/**
 * 设备管理命令（`memora.remoteDevices`）
 *
 * 两层 QuickPick：
 *   ① 首项「生成新的配对口令」+ 每台已配对设备（`名称 · AB12-CD34` + 当前档位）；
 *   ② 选中设备后选择动作（改为只读 / 可发 / 可答 / 撤销配对）。
 *
 * 失败口径：桥未启动只给**信息提示**（不是错误——用户可能只是没设环境变量），
 * 不弹错误框、不抛异常。设备表写入 / 审计全部经 LAN 句柄，命令层不重建实例。
 */
export async function remoteDevicesCommand(): Promise<void> {
  const handle = getRemoteLanHandle();
  if (!handle) {
    void vscode.window.showInformationMessage(
      '远程桥当前未启动。可在「设置 → 远程控制」点开启，或设置 MEMORA_REMOTE_BRIDGE=lan 后重载窗口。',
    );
    return;
  }
  const picked = await vscode.window.showQuickPick(buildDeviceList(handle.devices.list()), {
    title: 'Memora 远程设备',
    placeHolder: '选择设备调整权限，或生成新的配对口令',
  });
  if (!picked) return;
  if (picked.selection.kind === 'regenerate') {
    await regenerateLanPairingCode(handle);
    return;
  }
  // 设备可能在菜单弹出期间被撤销：以设备表实时读取为准
  const device = handle.devices.get(picked.selection.fingerprint);
  if (!device) {
    void vscode.window.showInformationMessage('该设备已不在设备表中（可能已被撤销）。');
    return;
  }
  const action = await vscode.window.showQuickPick(buildDeviceActions(device.fingerprint), {
    title: `设备：${deviceMenuLabel(device)}`,
    placeHolder: '选择要执行的操作',
  });
  if (!action) return;
  await applyDeviceAction(handle, device, action.selection);
}

/**
 * 重新生成配对口令并展示（口令 + PC 指纹短码 + 监听地址:端口）
 *
 * TTL 从「用户看到」开始算（`pairing.start()` 覆盖旧口令并重置尝试计数）；
 * **同时铸造这一代的客户端身份**（一次配对码 = 一把身份 ⇒ 每台手机独立指纹、独立撤销）。
 * 写 `pairing_code_regenerated` 审计，便于事后回查谁在何时重发过口令。
 *
 * 异步原因：身份铸造需要生成 ECDSA 证书；调用方（命令 / 设置页动作）均为异步上下文。
 * 铸证失败必须如实报错，不能只换口令而沿用旧身份——那会让「新码配旧机」再次共用指纹。
 *
 * @param handle LAN 运行时句柄
 */
export async function regenerateLanPairingCode(handle: RemoteLanHandle): Promise<void> {
  let challenge: PairingChallenge;
  try {
    challenge = await handle.regeneratePairingCode();
  } catch (err) {
    handle.log(`[REMOTE-BRIDGE] 重新生成配对码失败: ${String(err)}`);
    void vscode.window.showWarningMessage(`生成新的配对码失败：${String(err)}`);
    return;
  }
  const where = `${handle.address}:${handle.port}`;
  handle.audit({ event: 'pairing_code_regenerated' });
  handle.log(
    `[REMOTE-BRIDGE] 已重新生成配对口令（监听 ${where}，PC 指纹 ${handle.identity.shortFp}）`,
  );
  void vscode.window.showInformationMessage(
    `新的配对口令 ${challenge.code}（5 分钟内有效、一次即废）；` +
      `PC 指纹 ${handle.identity.shortFp}；监听 ${where}`,
  );
}

/**
 * 执行第二层菜单选中的动作（改档 / 撤销）
 *
 * 高风险动作（可答 / 撤销）先过 `confirmModal`；只读 / 可发直接生效。
 * 每次变更都写审计（`device_tier_changed` 的 detail = `from→to`；`device_revoked`），
 * 并弹一条信息提示。设备已被撤销时如实提示，不静默成功。
 *
 * @param handle    LAN 运行时句柄
 * @param device    目标设备（菜单选中时的快照；写前以设备表为准判存在）
 * @param selection 第二层菜单的选中结果
 */
export async function applyDeviceAction(
  handle: RemoteLanHandle,
  device: RemoteDeviceRecord,
  selection: RemoteDeviceMenuSelection,
): Promise<void> {
  if (selection.kind !== 'set_tier' && selection.kind !== 'revoke') return;
  if (requiresConfirmation(selection)) {
    const confirmed = await confirmModal(buildConfirm(device, selection));
    if (!confirmed) return;
  }
  if (selection.kind === 'set_tier') {
    const before = device.tier;
    const changed = await handle.devices.setTier(device.fingerprint, selection.tier);
    if (!changed) {
      void vscode.window.showInformationMessage('该设备已不在设备表中（可能已被撤销）。');
      return;
    }
    // 审计 detail 用档位代码（机器可读），用户提示用话术（人可读）
    handle.audit({
      event: 'device_tier_changed',
      deviceFp: device.fingerprint,
      detail: `${before}→${selection.tier}`,
    });
    handle.log(
      `[REMOTE-BRIDGE] 设备 ${device.name}（${device.shortFp}）权限 ${before} → ${selection.tier}`,
    );
    void vscode.window.showInformationMessage(
      `「${device.name}」的权限已改为${tierLabel(selection.tier)}。`,
    );
    return;
  }
  const removed = await handle.devices.remove(device.fingerprint);
  if (!removed) {
    void vscode.window.showInformationMessage('该设备已不在设备表中。');
    return;
  }
  handle.audit({ event: 'device_revoked', deviceFp: device.fingerprint });
  // 撤销必须连在线读权限一起终止：只删设备表的话，已订阅的快照仍会继续推送
  const closed = handle.disconnectDevice(device.fingerprint);
  handle.log(
    `[REMOTE-BRIDGE] 已撤销设备 ${device.name}（${device.shortFp}）的配对，断开 ${closed} 条连接`,
  );
  void vscode.window.showInformationMessage(`已撤销「${device.name}」的配对。`);
}

/**
 * 远程桥协议（L2 封套）—— 27 条 `t` 的唯一类型与解析点（纯函数，零 IO / 零 vscode）
 *
 * 设计源：docs/方案-手机远程控制-20261110.md
 *   - §6.5：封套类型 27 条 = 控制帧 6 + 通道/生命周期 6 + 业务载荷 15
 *     （`session_create` / `session_created` 为手机直接新建会话，2026-11-28 拍板补登；
 *     `role_list` / `role_list_ok` 为手机新建会话前选角色包，同日补登；
 *     `fs_list` / `fs_list_ok` / `fs_read` / `fs_read_ok` 为手机浏览工作区文件，同日补登）
 *   - §6.1：帧封套字段（`t` / `ch` / `sid` / `rid` / `seq` / `kind` / `p`）与固定错误码
 *   - §6.2：`hello` / `hello_ok` 的字段（`hello_ok.assistantSid?` 为字段扩展）
 *
 * 为什么要有本文件：桥要**先按 `t` 分派通道、再按 `kind` 分派业务**（§6.3 的层级约定），
 * 而 `cmd.kind` 的封闭集合已经是 `remoteCommandPolicy.REMOTE_COMMANDS`。若在桥里另抄一份
 * 「能收哪些命令」，第二份清单会与真值表各自漂移（含测试都拦不住）。故：
 *   - 封套类型清单只此一份（`BRIDGE_ENVELOPE_TYPES`）
 *   - 命令动词**直接复用** `REMOTE_COMMANDS`，不新抄
 *
 * 边界：本文件只回答「这条帧是否合法、属于哪条通道」，**不判相位、不判权限档**——
 * 那两件事分别归 `remoteCommandPolicy`（相位真值表）与桥的设备档位（profile 3）。
 */

import {
  REMOTE_COMMANDS,
  type RemoteCommand,
  type RemoteCommandCode,
  type RemoteCtlCode,
} from './remoteCommandPolicy.js';
import { trimRound } from './remoteSnapshotTrim.js';
import type { QueuedInputView, RoundView, TurnState } from '../../../shared/protocol.js';
import type { ProcessEvent } from '@zooique/memora';

/**
 * 封套类型全集（27 条 · 唯一枚举来源）
 *
 * 分组与方案 §6.5 表格逐条对应；`snapshot` / `delta` **不在**此表——它们是 `t:'evt'` 的 `kind`，
 * 属封套内的第二层分派（§6.3 层级约定）。
 */
export const BRIDGE_ENVELOPE_TYPES = [
  // 控制帧（6）
  'hello',
  'hello_ok',
  'resume',
  'resume_ok',
  'reset_required',
  'host_state',
  // 通道 / 生命周期（6）
  'ping',
  'pong',
  'ack',
  'err',
  'sub',
  'unsub',
  // 业务载荷（11）
  'evt',
  'cmd',
  'attention',
  'blob_get',
  'blob_data',
  'session_list',
  'session_list_ok',
  // 手机直接新建会话：跨会话帧（**不带 sid**）——新建的那一刻 sid 还不存在，
  // 所以不能复用 `cmd`（`cmd` 的定址前提就是 sid）。与 `session_list` 同属「跨会话例外」。
  'session_create',
  'session_created',
  // 角色包列表：与 `session_list` 同族（跨会话、只读），手机「＋」先取列表再建会话。
  // 不塞进 `hello_ok`：角色包可随时安装/移除，一次性的握手快照会说谎。
  'role_list',
  'role_list_ok',
  // 工作区文件：同样跨会话、不带 sid（文件不属于某个会话）+ 只读。
  // 目录按需懒加载（每次现读盘），因此不塞进 `hello_ok`：全树快照从下发那刻就开始过期。
  'fs_list',
  'fs_list_ok',
  'fs_read',
  'fs_read_ok',
] as const;

/** 封套类型名（由常量数组派生，禁止调用点自写字面量联合） */
export type BridgeEnvelopeType = (typeof BRIDGE_ENVELOPE_TYPES)[number];

/** 桥通道（`ch`；ctl 帧可省） */
export type BridgeChannel = 'ctl' | 'events' | 'cmd' | 'blob';

/** 业务下行事件的 `kind`（§6.4：先快照、后增量） */
export type BridgeEventKind = 'snapshot' | 'delta';

// `attention` 的 kind 取值（§6.5 四种）直接写在下方判别联合里，不另建导出类型：
// 宿主另有 `attentionNotice.AttentionKind`（confirm|ask|settled，本地提醒域），
// 两份同名类型取值不同，导出第二份会诱导调用点混用——判别联合字面量即唯一契约。

/** 会话摘要（§6.3「会话列表 = `session_list_data` 的子集」；桥只透传宿主投影，不另造 DTO） */
export interface BridgeSessionSummary {
  sessionId: string;
  title: string;
  updatedAt: string;
  messageCount?: number;
  origin?: 'user' | 'hosted';
  lastOutcome?: 'completed' | 'interrupted' | 'unsettled';
  /**
   * 该会话当前待裁决的审批数（可选 = **旧宿主可以没这个字段**；新宿主**恒写，含 0**）
   *
   * 为什么放进列表：手机主页要在**不订阅每个会话**的前提下显示「待审批」角标。
   * 真源 = 宿主的 `ConfirmCoordinator.pendingSnapshot().count`，列表只转述，不缓存。
   * 0 也要显式写：它是「待裁决已清空」的清卡证据，省略就与旧宿主不可区分——与
   * `SnapshotPayload.pendingConfirmCount` 同口径（恒写含 0）。
   */
  pendingConfirmCount?: number;
  /**
   * 该会话记录的角色包名（可选；从未选过 / 旧档案缺省）
   *
   * 真源 = `SessionMeta.activeRolePackName`（与 webview 的 `session_list_data` 同一读口），
   * 桥只透传。手机据此在会话详情顶部显示「当前角色」——**不用 `processEvents.meta` 反推**：
   * 快照裁剪只留尾部 N 条，长轮重开时 meta 已被裁掉。
   */
  activeRolePackName?: string;
}

// ─── 上行帧（手机 → PC） ───────────────────────────────────────────────

/**
 * 握手帧（连接后第一帧）
 *
 * `mode` 三取值：省略 = Mode R（中继/直连回环），`tunnel` = Mode T，`direct` = Mode D；
 * 后两者必须带一次性口令 `pid`（§5.3）。回环档永远不带 `pid`。
 */
export interface HelloFrame {
  t: 'hello';
  ch?: 'ctl';
  v: 1;
  deviceId: string;
  nonce: string;
  phoneFp: string;
  mode?: 'relay' | 'tunnel' | 'direct';
  pid?: string;
}

/** 心跳（应用层保活） */
export interface PingFrame {
  t: 'ping';
  ch?: 'ctl';
}

/** 订阅 / 退订某会话的事件流（**仅上行**；下行用 `evt` 或 `err` 回应） */
export interface SubFrame {
  t: 'sub';
  ch?: 'ctl';
  sid: string;
}

export interface UnsubFrame {
  t: 'unsub';
  ch?: 'ctl';
  sid: string;
}

/** 手机确认 PC 的下行（背压 credit 回收，§6.2；profile 2 不启用 credit，仅解析不拒） */
export interface AckFrame {
  t: 'ack';
  ch: 'events' | 'cmd' | 'blob';
  seq: number;
}

/** 重连水位恢复（§6.7；profile 2 无增量水位，桥一律回 `reset_required`） */
export interface ResumeFrame {
  t: 'resume';
  ch?: 'ctl';
  upSeq: number;
  recvSeq: number;
  sid?: string;
}

/** 业务命令（`kind` 十条复用真值表，不新造动词） */
export interface CmdFrame {
  t: 'cmd';
  ch: 'cmd';
  rid: string;
  sid: string;
  kind: RemoteCommand;
  p?: unknown;
}

/** 会话列表请求（跨会话帧，**不带 `sid`**——§6.5 补登说明里的唯一例外） */
export interface SessionListFrame {
  t: 'session_list';
  ch?: 'ctl';
  rid?: string;
}

/**
 * 手机直接新建会话（跨会话帧，**不带 `sid`**）
 *
 * 为什么不复用 `cmd.kind` 十条：`cmd` 的定址前提就是 `sid`，而新建会话正是「sid 尚不存在」
 * 的那件事——放进 `cmd` 会让定址判据与业务语义互相矛盾。这跟 `session_list` 同族
 * （跨会话例外），故用 ctl 帧。
 *
 * 权限口径：与 `send` 同档（`observe` 只读档不给写入口）；新建出的会话出生来源是
 * `user`（用户自助开的），不是 `hosted`——手机不能冒充宝。
 */
export interface SessionCreateFrame {
  t: 'session_create';
  ch?: 'ctl';
  rid: string;
  title?: string;
  /**
   * 新建会话要用的角色包名（可选；缺省 = 宿主取用户级默认 → 内核兜底包）
   *
   * 手机传的是**用户选择**，不是已校验的事实——宿主必须过角色包目录编目再采用
   * （PC 草稿路径「选择时已校验」的前提在远端不成立）。校验失败按「未指定」处理，
   * 不拦住建会话。
   */
  role?: string;
}

/**
 * 角色包列表请求（跨会话帧，**不带 `sid`**）
 *
 * 与 `session_list` 同族：手机「＋」在**建会话之前**就要知道有哪些角色包可选，
 * 此刻没有任何 `sid` 可定址。`rid` 可选（与 `session_list` 同口径：只为对账，不参与定址）。
 */
export interface RoleListFrame {
  t: 'role_list';
  ch?: 'ctl';
  rid?: string;
}

/**
 * 列工作区请求（跨会话帧，**不带 `sid`**）
 *
 * 两种用法共用一个封套（判别靠 `root` 在不在）：
 *   - `root` 省略：只要**根名称列表**（手机首次进文件页；只给名字，绝不下发绝对路径）；
 *   - `root` 给出：列该根下 `path` 目录（`path` 省略 = 根目录）。
 *
 * 为什么不给根列表单开一对封套：根列表与目录列表是**同一件事的两层**（同一执行面、同一权限门、
 * 同一错误口径）；分开会让「根列表」变成第二个只读来源，而它随时与目录内容不一致。
 */
export interface FsListFrame {
  t: 'fs_list';
  ch?: 'ctl';
  rid: string;
  root?: number;
  path?: string;
}

/**
 * 读文本文件请求（跨会话帧）
 *
 * `rid` 必填：回执 / 错误都按它配对（手机可能同时点开多个文件）。
 */
export interface FsReadFrame {
  t: 'fs_read';
  ch?: 'ctl';
  rid: string;
  root: number;
  path: string;
}

/**
 * 取图片字节请求（`blob_get`，跨会话帧）
 *
 * `ref` 取值域**封闭**到「图片 = `ImageRef.sha256`」（64 位十六进制摘要），**不接受路径**：
 * 宿主据此经 `projectDataDir.resolveAttachmentFilePath` 定位 `.memora/attachments/{sha}.{ext}`，
 * 任何路径段都在宿主判据里被拒（见 `remoteAttachment.ts`）。`mime` 决定扩展名，缺省/不支持 = 查不到。
 */
export interface BlobGetFrame {
  t: 'blob_get';
  ch: 'blob';
  rid: string;
  ref: string;
  mime?: string;
}

/** 桥可解析的上行帧联合 */
export type BridgeClientFrame =
  | HelloFrame
  | PingFrame
  | SubFrame
  | UnsubFrame
  | AckFrame
  | ResumeFrame
  | CmdFrame
  | SessionListFrame
  | SessionCreateFrame
  | RoleListFrame
  | FsListFrame
  | FsReadFrame
  | BlobGetFrame;

// ─── 下行帧（PC → 手机） ───────────────────────────────────────────────

/** 握手应答（`assistantSid` = 助手会话 id，由宿主按工作区指针下发；§19.6.1 第 8 条） */
export interface HelloOkFrame {
  t: 'hello_ok';
  ch: 'ctl';
  serverTime: number;
  pcId: string;
  caps: readonly string[];
  limits: { maxFrame: number; credit: number };
  assistantSid?: string;
}

/**
 * §6.8 唯一能力名：PC 声明下发 `process_event` 明细（**非档位、非命令、非帧版本**）
 *
 * `hello` 无上行 caps 字段 ⇒ 这是 PC 单向声明，不是设备协商；取值域只列**手机真实消费**的两项，
 * 不为「未来可能的能力」预留无消费点的名字（免造判据）。
 */
export const REMOTE_CAP_PROCESS_EVENTS = 'process_events' as const;

/**
 * §6.8 能力名：PC 支持 ctl 帧 `role_list`（手机「＋」建会话前选角色包）
 *
 * **为什么必须声明而不是直接发**：旧宿主把未知 `t` 当畸形帧、直接关连接（`onMessage` 的 1008），
 * 新手机对旧 PC 一发 `role_list` 就会断线。手机据此判：没有该能力就跳过选择器、
 * 按「不指定角色」建会话（`session_create.role` 是可选字段，旧宿主忽略不影响建会话）。
 */
export const REMOTE_CAP_ROLE_LIST = 'role_list' as const;

/**
 * §6.8 能力名：PC 支持 `fs_list` / `fs_read`（手机端浏览工作区文件）
 *
 * **为什么不进 {@link DEFAULT_REMOTE_CAPS}**：文件读取要求「已配对设备的档位 ≥ send」，
 * 回环档（profile 2）没有任何档位、且可能被任意本地进程连上——它**不支持**文件读取。
 * 若默认声明该能力，回环档就是在对外撒谎（手机按声明显示入口，点进去全被拒绝）。
 * 故只有 LAN 档在启动参数里显式追加该能力（见 `remoteBridgeHost.startLanBridge`）。
 */
export const REMOTE_CAP_FS = 'fs' as const;

/**
 * ⚠️ 已撤除 `queue_view` 能力名（2026-12-16，S2 前排雷）
 *
 * S1 首版给**下行**排队读面造了一个 `caps` 门控：不进默认集、由 LAN 档追加、
 * 快照与富增量各带一态。落地复核判定这是**伪门控**，三条理由：
 *
 * - `caps` 的真实用途只有一个：挡住「旧端遇到不认识的**上行** `t` 会断连」（见
 *   {@link REMOTE_CAP_ROLE_LIST}——手机给旧宿主发 `role_list` 即 1008）。下行不同：
 *   手机对未知 `delta.p.kind` 走 `UnknownFrame` 兜底、对快照多出来的键只取所需
 *   （`memora-mobile` 231 例已实测），**不会断连也不会崩**。
 * - 即便声明该能力，手机是否显示入口仍由客户端版本决定；`caps` 本身不会生成 UI。
 *   对不认识该能力的旧手机，声明与否都不会改变排队区行为。原稿担心的「按声明给入口、
 *   点进去什么都没有」只在手机**已有**入口时成立（`fs_list` 的看文件面板）。
 * - 于是门控的唯一实际效果是：宿主多一份两态、两态各一套 fixture、多一组「未声明」用例，
 *   而两态在手机侧的可见行为**完全一致**。恒定为真的判据就是造判据。
 *
 * 现口径：`snapshot.p.queuedInputs` **恒下发**——空队列给 `[]`，不省略整键（快照构造直接取
 * `inputQueue.view()`，而 `view()` 对空槽也返回数组）。手机侧按「数组长度」判入口显隐，省略键
 * 会让旧手机拿到 `undefined` 而静默不刷新；delta `kind:'queue'` 只在该队列变化时发帧。
 * 不设 caps。以后若真出现「只有部分设备能给的下行能力」，判据必须是「老手机因此显示错误入口」，
 * 不是「以后可能要协商」。
 */

/** §6.8 默认能力集：与 hello_ok 声明同源（**不含 `fs`**，原因见 {@link REMOTE_CAP_FS}） */
export const DEFAULT_REMOTE_CAPS: readonly string[] = [
  REMOTE_CAP_PROCESS_EVENTS,
  REMOTE_CAP_ROLE_LIST,
];

/**
 * 该桥是否声明下发过程事件明细（缺省 = 默认下发）
 *
 * 唯一判据：`hello_ok.caps` 的同一份取值。门控落点只在两个生产源头
 * （快照裁剪 / 富增量 spec），回放窗只缓存已发帧，禁止在回放时再过滤。
 */
export function hasProcessEventsCap(caps: readonly string[] | undefined): boolean {
  return (caps ?? DEFAULT_REMOTE_CAPS).includes(REMOTE_CAP_PROCESS_EVENTS);
}

/** 事件帧（profile 2 只发 `snapshot`，`seq` 恒 0；增量与水位随 profile 3） */
export interface EvtFrame {
  t: 'evt';
  ch: 'events';
  sid: string;
  seq: number;
  kind: BridgeEventKind;
  p: unknown;
}

/** 心跳应答 */
export interface PongFrame {
  t: 'pong';
  ch?: 'ctl';
}

/** 水位不可补 → 手机重拉快照（§6.7 第 2 分支；profile 2 对任何 `resume` 都走这条） */
export interface ResetRequiredFrame {
  t: 'reset_required';
  ch: 'ctl';
  sid: string;
}

/**
 * 水位可补（§6.7 第 1 分支 · profile 3）
 *
 * `fromSeq = recvSeq + 1`、`headSeq = PC 已发最后一帧`；回放区间 `[fromSeq, headSeq]`。
 * 方案原文曾写 `fromSeq = sentSeq + 1`（会跳过已发未收帧），已按 SSOT 排雷订正。
 * 带 `sid` 是因为 `resume` 可不带 sid（一次恢复全部订阅会话），必须逐会话回执。
 */
export interface ResumeOkFrame {
  t: 'resume_ok';
  ch: 'ctl';
  sid: string;
  fromSeq: number;
  headSeq: number;
}

/** 错误帧（`code` 只从固定集合取：命令面 `REMOTE_COMMAND_CODES` + 控制面 `REMOTE_CTL_CODES`，禁自造字符串） */
export interface ErrFrame {
  t: 'err';
  ch: 'ctl' | 'events' | 'cmd' | 'blob';
  rid?: string;
  sid?: string;
  code: RemoteCommandCode | RemoteCtlCode;
  msg?: string;
}

/** 会话列表应答（载荷逐字沿用 §6.3 的 `session_list_data` 子集口径） */
export interface SessionListOkFrame {
  t: 'session_list_ok';
  ch: 'ctl';
  sessions: readonly BridgeSessionSummary[];
  archivedIds: readonly string[];
  assistantSid?: string;
  /**
   * 宝（助手会话）派发过的工作会话清单（可选；缺省 = 旧宿主无此投影 / 未装配助手会话）
   *
   * 形状与 `session_activity.dispatchedSessions` 同构（sid/title/via，SSOT 单点复用）。
   * 判据唯一 = `Round.dispatchedBy.from === 助手会话`（轮次反查）；名字走宿主 sessionTitleFor 真源。
   * 可选 = 跨 dist 契约：旧宿主 / 旧手机缺此字段时按「无派发信息」降级，不报错。
   */
  dispatchedSessions?: ReadonlyArray<{ sid: string; title: string; via: 'delegate' | 'create' }>;
  /**
   * 正在跑流的会话 id 集合（可选；缺省 = 旧宿主无此投影）
   *
   * 真源 = 宿主相位折算（`remotePhaseOf`），只列**派发清单内**的在跑会话（最小实现）：
   * 全局在跑集合 + 实时推送属待复核项（见台账）。可选 = 旧宿主 / 旧手机缺此字段即不显示运行态。
   */
  runningIds?: readonly string[];
}

/**
 * 新建会话回执（`session_create` 的唯一下行）
 *
 * `sid` 由宿主在创建那一刻生成并立即下发——**不得**由手机生成或从会话列表差分反推：
 * 身份必须由创建方（上游）生产，派生型身份会让「创建」与「首个事件」之间出现无身份窗口。
 * `rid` 与上行同值，手机据此配对（错误帧 `err` 也带同一 `rid`）。
 */
export interface SessionCreatedFrame {
  t: 'session_created';
  ch: 'ctl';
  rid: string;
  sid: string;
  title: string;
  /**
   * 宿主实际落进 `SessionMeta.activeRolePackName` 的角色包名（可选；未指定 / 校验失效 = 缺省）
   *
   * 为什么回带：手机选了角色后要立刻显示「当前角色」，若手机拿自己选的名字回填，
   * 一旦宿主因目录校验回落成默认包，界面就是在造假事实。这里给宿主读过的事实。
   */
  role?: string;
}

/** 角色包列表条目的最小读面（与 PC 输入区下拉 `chat_role_packs.packs` 同一投影） */
export interface BridgeRolePackMeta {
  /** 角色包名（写进 `SessionMeta.activeRolePackName` 的值；**不是**展示名） */
  name: string;
  /** 展示名（缺省时宿主已回落为 name） */
  displayName: string;
  description?: string;
}

/**
 * 角色包列表应答（`role_list` 的唯一下行）
 *
 * `defaultName` = 用户级默认角色包（`memora.defaultRolePack`）；缺省 = 没设过，
 * 手机按「不指定角色」建会话即可（宿主再走内核兜底包）。手机只用来预选，不据此写 meta。
 */
export interface RoleListOkFrame {
  t: 'role_list_ok';
  ch: 'ctl';
  rid?: string;
  packs: readonly BridgeRolePackMeta[];
  defaultName?: string;
}

/** 目录项（与宿主 `remoteFs.RemoteFsEntry` 同形；文件面只认两种类型） */
export interface BridgeFsEntry {
  /** 条目名（不含目录前缀） */
  name: string;
  /** 类型：目录 / 文件 */
  kind: 'file' | 'dir';
}

/**
 * 列文件应答（判别联合：根列表 / 目录内容）
 *
 * 用 `kind` 判别而不是「一堆可选字段」：可选字段会让「既有 roots 又有 entries」这种
 * 自相矛盾的帧通过编译器，手机端只能靠猜。两根分支各自字段必填。
 */
export type FsListOkFrame =
  | {
      t: 'fs_list_ok';
      ch: 'ctl';
      rid: string;
      kind: 'roots';
      /** 根名称（顺序即手机端定址序号；**不含绝对路径**） */
      roots: readonly string[];
    }
  | {
      t: 'fs_list_ok';
      ch: 'ctl';
      rid: string;
      kind: 'dir';
      /** 根序号（与上行的 `root` 同值，手机据此确认回执归属） */
      root: number;
      /** 已归一化的相对路径（空串 = 根目录） */
      path: string;
      entries: readonly BridgeFsEntry[];
      /** 是否因条目过多被截断（手机提示「只显示前 N 项」） */
      truncated: boolean;
    };

/**
 * 读文本应答（`fs_read` 的唯一下行）
 *
 * `size` 是**文件真实字节数**，`truncated` 表示只回了前 N 字节——
 * 手机据此显式提示「仅显示开头」，不能把截断内容当完整文件展示。
 */
export interface FsReadOkFrame {
  t: 'fs_read_ok';
  ch: 'ctl';
  rid: string;
  root: number;
  path: string;
  text: string;
  size: number;
  truncated: boolean;
}

/**
 * 图片字节分片应答（`blob_data`，`blob_get` 的唯一下行）
 *
 * 字段与分片口径见方案 §6.9 与台账 `BLOB-CHANNEL-CONTRACT-1`：
 *   - `seq` 0 起、`total` 分片总数、`base64` = **该片原始字节**的 base64；
 *   - 手机逐片 base64 解码后按 `seq` 拼接，**不是**把整段 base64 拼接（各片独立编码）；
 *   - `ref` 原样回显，手机据此确认归属（一次可能同时取多张图）。
 *
 * 为什么必须分片：单帧有 1MB 上限，图片 base64 后可达数 MB；单片原始 64KB
 * （base64 后 < 90KB）留足封套与转义余量，超限一律分片而不是拆协议。
 */
export interface BlobDataFrame {
  t: 'blob_data';
  ch: 'blob';
  rid: string;
  ref: string;
  seq: number;
  total: number;
  base64: string;
}

/**
 * 提醒帧（§6.5 `attention`）—— 事件通知，手机据此知道"有审批要处理"
 *
 * `requestId` 只在 `kind:'confirm'` 时必带（手机回执 `confirm_answer` 的定址凭据）；
 * 其余 kind 省略。用**判别联合**表达"confirm 必带、其余不带"，而非一个可选字段——
 * 可选字段会让编译器放过 `buildAttentionFrame('s','confirm',{})` 这种缺凭据的构造，
 * 正是上轮"只加可选 requestId"会造出的僵尸字段伤。
 */
export type AttentionFrame =
  | {
      t: 'attention';
      ch: 'events';
      sid: string;
      kind: 'confirm';
      requestId: string;
      label?: string;
    }
  | {
      t: 'attention';
      ch: 'events';
      sid: string;
      kind: 'ask' | 'settled' | 'error';
      requestId?: never;
      label?: string;
    };

/** 桥会主动下发的帧联合（其余封套由 profile 3 补，profile 2 不构造） */
export type BridgeServerFrame =
  | HelloOkFrame
  | PongFrame
  | ResetRequiredFrame
  | ResumeOkFrame
  | EvtFrame
  | ErrFrame
  | SessionListOkFrame
  | SessionCreatedFrame
  | RoleListOkFrame
  | FsListOkFrame
  | FsReadOkFrame
  | BlobDataFrame
  | AttentionFrame;

/** 解析成功 */
export interface ParseOk {
  ok: true;
  frame: BridgeClientFrame;
}
/** 解析失败（`reason` 供日志与开发客户端排障；**不**回给手机——错误码是封闭集合） */
export interface ParseFail {
  ok: false;
  reason: string;
}
/** 解析结果 */
export type ParseResult = ParseOk | ParseFail;

/** 非空字符串判据（帧字段一律要求非空，空串等价于缺字段） */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** 有限非负整数判据（`seq` / `upSeq` / `recvSeq`） */
function isSeqNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** `cmd.kind` 是否在真值表的封闭集合内（复用 REMOTE_COMMANDS，不新抄十条） */
function isRemoteCommand(value: unknown): value is RemoteCommand {
  return typeof value === 'string' && (REMOTE_COMMANDS as readonly string[]).includes(value);
}

/**
 * 解析一条上行帧
 *
 * @param raw WebSocket 文本帧原文（JSON）
 * @returns 合法帧，或带原因的拒绝（拒绝理由只进日志，不回给手机）
 */
export function parseBridgeFrame(raw: string): ParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'not json' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'not an object' };
  }
  const frame = parsed as Record<string, unknown>;
  const t = frame.t;
  if (typeof t !== 'string' || !(BRIDGE_ENVELOPE_TYPES as readonly string[]).includes(t)) {
    return { ok: false, reason: `unknown t: ${String(t)}` };
  }
  switch (t) {
    case 'hello': {
      // Mode T / Mode D 必须带一次性口令；回环档不带（带了也不拒，由 profile 3 的握手判）
      if (frame.v !== 1) return { ok: false, reason: 'hello.v must be 1' };
      if (!isNonEmptyString(frame.deviceId)) return { ok: false, reason: 'hello.deviceId missing' };
      if (!isNonEmptyString(frame.nonce)) return { ok: false, reason: 'hello.nonce missing' };
      if (!isNonEmptyString(frame.phoneFp)) return { ok: false, reason: 'hello.phoneFp missing' };
      return { ok: true, frame: frame as unknown as HelloFrame };
    }
    case 'ping':
      return { ok: true, frame: { t: 'ping' } };
    case 'sub':
    case 'unsub': {
      if (!isNonEmptyString(frame.sid)) return { ok: false, reason: `${t}.sid missing` };
      return { ok: true, frame: { t, sid: frame.sid } as SubFrame | UnsubFrame };
    }
    case 'ack': {
      if (!isNonEmptyString(frame.ch)) return { ok: false, reason: 'ack.ch missing' };
      if (!isSeqNumber(frame.seq)) return { ok: false, reason: 'ack.seq invalid' };
      return { ok: true, frame: frame as unknown as AckFrame };
    }
    case 'resume': {
      if (!isSeqNumber(frame.upSeq)) return { ok: false, reason: 'resume.upSeq invalid' };
      if (!isSeqNumber(frame.recvSeq)) return { ok: false, reason: 'resume.recvSeq invalid' };
      return { ok: true, frame: frame as unknown as ResumeFrame };
    }
    case 'cmd': {
      if (frame.ch !== 'cmd') return { ok: false, reason: 'cmd.ch must be cmd' };
      if (!isNonEmptyString(frame.rid)) return { ok: false, reason: 'cmd.rid missing' };
      if (!isNonEmptyString(frame.sid)) return { ok: false, reason: 'cmd.sid missing' };
      if (!isRemoteCommand(frame.kind)) return { ok: false, reason: 'cmd.kind unknown' };
      return { ok: true, frame: frame as unknown as CmdFrame };
    }
    case 'session_list':
      return { ok: true, frame: { t: 'session_list', rid: frame.rid as string | undefined } };
    case 'role_list':
      return { ok: true, frame: { t: 'role_list', rid: frame.rid as string | undefined } };
    case 'fs_list': {
      // rid 必填：目录 / 根列表都可能并发请求（用户连点两个目录），错误帧按它配对
      if (!isNonEmptyString(frame.rid)) return { ok: false, reason: 'fs_list.rid missing' };
      if (frame.root !== undefined && !isSeqNumber(frame.root)) {
        return { ok: false, reason: 'fs_list.root invalid' };
      }
      if (frame.path !== undefined && typeof frame.path !== 'string') {
        return { ok: false, reason: 'fs_list.path must be string' };
      }
      // 根列表请求不许带非空 path：带了就是写坏（不猜「先列根还是先列目录」）
      if (frame.root === undefined && typeof frame.path === 'string' && frame.path.length > 0) {
        return { ok: false, reason: 'fs_list.path without root' };
      }
      return {
        ok: true,
        frame: {
          t: 'fs_list',
          rid: frame.rid,
          ...(typeof frame.root === 'number' ? { root: frame.root } : {}),
          ...(typeof frame.path === 'string' && frame.path.length > 0 ? { path: frame.path } : {}),
        },
      };
    }
    case 'fs_read': {
      if (!isNonEmptyString(frame.rid)) return { ok: false, reason: 'fs_read.rid missing' };
      if (!isSeqNumber(frame.root)) return { ok: false, reason: 'fs_read.root invalid' };
      if (!isNonEmptyString(frame.path)) return { ok: false, reason: 'fs_read.path missing' };
      return {
        ok: true,
        frame: { t: 'fs_read', rid: frame.rid, root: frame.root, path: frame.path },
      };
    }
    case 'blob_get': {
      // rid 必填：回执 / 错误都按它配对（手机可能同时取多张图）
      if (!isNonEmptyString(frame.rid)) return { ok: false, reason: 'blob_get.rid missing' };
      // ref 必填字符串；**取值域校验归宿主判据**（remoteAttachment），这里只判类型不判形状
      if (!isNonEmptyString(frame.ref)) return { ok: false, reason: 'blob_get.ref missing' };
      if (frame.mime !== undefined && typeof frame.mime !== 'string') {
        return { ok: false, reason: 'blob_get.mime must be string' };
      }
      return {
        ok: true,
        frame: {
          t: 'blob_get',
          ch: 'blob',
          rid: frame.rid,
          ref: frame.ref,
          ...(typeof frame.mime === 'string' && frame.mime.length > 0 ? { mime: frame.mime } : {}),
        },
      };
    }
    case 'session_create': {
      // rid 必填：错误帧 / 回执都按它定址，缺了手机就不知道「这条结果对应哪次点击」
      if (!isNonEmptyString(frame.rid)) return { ok: false, reason: 'session_create.rid missing' };
      if (frame.title !== undefined && typeof frame.title !== 'string') {
        return { ok: false, reason: 'session_create.title must be string' };
      }
      if (frame.role !== undefined && typeof frame.role !== 'string') {
        return { ok: false, reason: 'session_create.role must be string' };
      }
      // 空串 / 纯空白标题按「未给标题」处理：宿主会回落到默认标题，不把空串当用户意图
      const rawTitle = typeof frame.title === 'string' ? frame.title.trim() : '';
      // 角色包名同样归一：空串 = 未指定（宿主走「默认 → 兜底包」链）。
      // 这里**只校验类型**、不校验存在性——目录编目在宿主侧，桥不得自造第二份判据
      const rawRole = typeof frame.role === 'string' ? frame.role.trim() : '';
      return {
        ok: true,
        frame: {
          t: 'session_create',
          rid: frame.rid,
          ...(rawTitle.length > 0 ? { title: rawTitle } : {}),
          ...(rawRole.length > 0 ? { role: rawRole } : {}),
        },
      };
    }
    default:
      // 其余都是下行帧（hello_ok / evt / err / pong …）：手机不应上行
      return { ok: false, reason: `downlink-only type from client: ${t}` };
  }
}

/**
 * 快照载荷（宿主只读投影的最小入参）
 *
 * 与 `RemoteBridgePorts.snapshot` 的返回结构同源；桥与 golden fixture 生成器
 * 共用这一份形状，避免「桥一套、生成器一套」的第二真源。
 */
export interface SnapshotPayload {
  /** turn 相位原始对象（`state.phase`） */
  state: TurnState;
  /** 未裁剪的宿主投影（裁剪在 [buildSnapshotFrame] 内统一做） */
  rounds: readonly RoundView[];
  /** 待处理队列（宿主端口类型是 `readonly string[]`） */
  pendingQueue: readonly string[];
  /**
   * 宿主侧排队投影（**不是** pendingQueue 的另一个视图）
   *
   * 缺省 = 没有队列可投影（非会话上下文 / 未注入队列特性）；`buildSnapshotFrame` 在该键
   * 缺省时不写任何东西，故旧形状逐字节不变（fixture 不漂移）。
   */
  queuedInputs?: readonly QueuedInputView[];
  /**
   * 未发送输入草稿投影（宿主 `ComposerDrafts.readEntry` 的只读拷贝）
   *
   * 空草稿（`text` 空 = revision 0）由调用方**整键省略**（不写空对象）：手机看到键即「有草稿」，
   * 看不到即「输入框是空的」，不必再解析一层「有没有字」。
   *
   * 与 `queuedInputs` 同口径：不设 caps——它是纯下行载荷，手机对未知 `delta.p.kind` 自行兜底。
   * `revision` 是单写凭证（见 `composerDrafts` 头注释），手机写入时用最近收到的这一份作
   * `baseRevision`，不得自增、不得缺省。
   */
  draft?: { readonly text: string; readonly revision: number };
  /**
   * 该会话当前待裁决的审批数（**恒下发**，0 也要写）
   *
   * 为什么必须显式写 0：手机此前只能靠「相位是 `settled` / `idle`」反推「不可能还有待裁决」，
   * 其余相位一律保守留着旧审批卡（否则每次重拉快照都会误清活的卡）。代价是 running / waiting
   * 相位下已失效的卡要留到用户点它才消失。给了计数才可能「收到 0 才清」——而 0 一旦省略，
   * 手机无法区分「没有待裁决」与「旧宿主没这个字段」，只能退回保守判据，本字段等于白加。
   *
   * 真源 = 宿主 `ConfirmCoordinator.pendingSnapshot().count`（经 `panel.pendingConfirm(sid).count`
   * 转述），桥不缓存、不自算——与 `BridgeSessionSummary.pendingConfirmCount` 同源**同口径**
   * （两层都恒写含 0，省略=旧宿主）、不同层：那个是列表行的角标 + 清卡证据，这个是当前订阅
   * 会话的精确态。
   */
  pendingConfirmCount?: number;
}

/**
 * 构造下行快照帧（`evt` + `kind:'snapshot'`）
 *
 * **唯一构造点**：桥的 `pushSnapshot` 与 golden fixture 生成器都调用它。
 * 若在桥里内联构造、生成器另写一份，两份形状会从落笔那刻开始漂移且无测试会红。
 *
 * @param sid 会话定址
 * @param snapshot 宿主只读投影（内部经 `trimRound` 统一裁剪）
 * @param options 能力门控；**只剩** `includeProcessEvents`（`process_events` 是既有九轮真机
 *   行为，默认开启、不得改变）。排队读面**不设门控**：从未声明即下发的口径落成恒下发，
 *   理由见文件上方「已撤除 `queue_view`」注释。
 */
export function buildSnapshotFrame(
  sid: string,
  snapshot: SnapshotPayload,
  options: { includeProcessEvents?: boolean } = {},
): EvtFrame {
  return {
    t: 'evt',
    ch: 'events',
    sid,
    seq: 0,
    kind: 'snapshot',
    p: {
      state: snapshot.state,
      // 出桥前统一裁剪（§6.4）：剥 attachmentUris（远端 origin 必 404）+
      // processEvents / assistantLog 只留最近 N 条。裁剪口径只在 remoteSnapshotTrim 一处；
      // 能力声明不含 process_events 时整键删明细（§6.8 门控源头之一）
      rounds: snapshot.rounds.map((round) =>
        trimRound(round, options.includeProcessEvents !== false),
      ),
      pendingQueue: snapshot.pendingQueue,
      // 宿主侧排队：既有条目只含 { id, text }，无载荷可裁；
      // 无队列可投影 ⇒ 整键不写（旧形状逐字节不变）
      ...(snapshot.queuedInputs ? { queuedInputs: snapshot.queuedInputs } : {}),
      // 未发送草稿同理：空草稿整键不写（「有没有草稿」由键在不在表达）
      ...(snapshot.draft ? { draft: snapshot.draft } : {}),
      // 待裁决审批数：**恒写**（缺省按 0 写），因为手机要靠「读到 0」才敢清旧审批卡——
      // 省略 0 会让它与「旧宿主没这个键」不可区分，只能退回保守判据，字段失去意义。
      pendingConfirmCount: snapshot.pendingConfirmCount ?? 0,
    },
  };
}

/**
 * 构造下行状态增量帧（`evt` + `kind:'delta'` + `p.kind:'status'`）
 *
 * **唯一构造点**：桥的增量推送与 golden fixture 生成器都调用它。本函数只承载
 * `status`（相位变化）；文本 / 过程事件有各自的唯一构造点，不借本构造点偷渡。
 * `seq` 从 1 起（快照恒 0），由每设备每会话的水位分配，构造点只校验不分配。
 */
export function buildStatusDeltaFrame(sid: string, seq: number, state: TurnState): EvtFrame {
  if (sid.length === 0) throw new Error('delta.sid must be non-empty');
  if (!isSeqNumber(seq) || seq < 1) throw new Error('delta.seq must be >= 1');
  return { t: 'evt', ch: 'events', sid, seq, kind: 'delta', p: { kind: 'status', state } };
}

/**
 * 构造宿主侧排队队列增量帧（`evt` + `kind:'delta'` + `p.kind:'queue'`）
 *
 * **唯一构造点**：桥的富增量推送调用它。payload 是**整份替换**，不是增删项——手机不需要
 * 队列状态机，收到就重画；`InputQueue` 的 `id` 是会话内递增序号，跨设备 / 重启不稳定，
 * 拿它当「删第几条」的地址必然错位（S3 的手机侧撤回改用位置索引，届时另评）。
 */
export function buildQueueDeltaFrame(
  sid: string,
  seq: number,
  items: readonly QueuedInputView[],
): EvtFrame {
  if (sid.length === 0) throw new Error('delta.sid must be non-empty');
  if (!isSeqNumber(seq) || seq < 1) throw new Error('delta.seq must be >= 1');
  return { t: 'evt', ch: 'events', sid, seq, kind: 'delta', p: { kind: 'queue', items } };
}

/**
 * 构造未发送草稿增量帧（`evt` + `kind:'delta'` + `p.kind:'draft'`）
 *
 * **唯一构造点**：桥的富增量推送调用它。载荷是**整份替换**（`text` + `revision`）——
 * 草稿只有一份，没有可 diff 的条目结构；`revision` 随帧下发，手机据此拿到下次写入的
 * `baseRevision`，不必为此专程重拉快照（否则每打几个字都要一次全量重建）。
 *
 * 空文本是**合法载荷**（= 草稿被发出 / 被清空，让手机清掉显示），与 `queue` 的空 `items`
 * 同族；空 sid / seq<1 / 非整数 version 仍构造即抛（头校验与其它 delta 同源）。
 */
export function buildDraftDeltaFrame(
  sid: string,
  seq: number,
  draft: { readonly text: string; readonly revision: number },
): EvtFrame {
  if (sid.length === 0) throw new Error('delta.sid must be non-empty');
  if (!isSeqNumber(seq) || seq < 1) throw new Error('delta.seq must be >= 1');
  if (!Number.isInteger(draft.revision) || draft.revision < 0) {
    throw new Error('delta.draft.revision must be a non-negative integer');
  }
  return {
    t: 'evt',
    ch: 'events',
    sid,
    seq,
    kind: 'delta',
    p: { kind: 'draft', text: draft.text, revision: draft.revision },
  };
}

function assertDeltaHead(sid: string, seq: number, roundId: string): void {
  if (sid.length === 0) throw new Error('delta.sid must be non-empty');
  if (!isSeqNumber(seq) || seq < 1) throw new Error('delta.seq must be >= 1');
  if (roundId.length === 0) throw new Error('delta.roundId must be non-empty');
}

/**
 * 构造流内正文增量帧（`evt` + `delta` + `p.kind:'append_text'`；§6.4.1）
 *
 * **唯一构造点**：桥的差分推送调用它。`roundId` 与 `RoundView.id` 同源（live 轮 `id` 即
 * `PendingLiveRound.roundId`，`toRoundView` 单点赋值）；`text` 是本次新增的**后缀**，不是
 * 整段正文——整段重发等于每 token 重传历史，正是 §6.4 要消除的伤。
 */
export function buildAppendTextDeltaFrame(
  sid: string,
  seq: number,
  roundId: string,
  text: string,
): EvtFrame {
  assertDeltaHead(sid, seq, roundId);
  if (text.length === 0) throw new Error('delta.append_text.text must be non-empty');
  return {
    t: 'evt',
    ch: 'events',
    sid,
    seq,
    kind: 'delta',
    p: { kind: 'append_text', roundId, text },
  };
}

/**
 * 构造本轮用户气泡增量帧（`evt` + `delta` + `p.kind:'user_message'`；§6.4.2）
 *
 * **唯一构造点**：桥的差分推送调用它。`userMessage` 逐字透传 `RoundView.userMessage`
 * （不重塑字段，防第二份 DTO）；`createdAt` 取 `userMessage.timestamp` 同源于
 * `toRoundView`，手机底栏时钟据此渲染，不用本机当前时间冒充提问时刻。
 */
export function buildUserMessageDeltaFrame(
  sid: string,
  seq: number,
  roundId: string,
  userMessage: RoundView['userMessage'],
  createdAt?: string,
): EvtFrame {
  assertDeltaHead(sid, seq, roundId);
  return {
    t: 'evt',
    ch: 'events',
    sid,
    seq,
    kind: 'delta',
    p: { kind: 'user_message', roundId, userMessage, ...(createdAt ? { createdAt } : {}) },
  };
}

/**
 * 构造过程事件增量帧（`evt` + `delta` + `p.kind:'process_event'`；§6.4.1）
 *
 * **唯一构造点**：桥的差分推送调用它。`event` 逐字透传内核 `ProcessEvent` 判别联合
 * （含其 `type` / `seq` / `ts` / `payload`），桥与协议层都不猜字段、不重造 DTO——
 * 手机端复用同一形状，字段漂移由契约冒烟全等断言拦。
 *
 * 注意：`ProcessEvent` 自带 `seq` 是**事件在轮内的序号**，与封套 `EvtFrame.seq`（水位）是
 * 两个不同维度，不可互相代替；幂等差分按事件 `seq` 过滤，水位 `seq` 只按发帧递增。
 */
export function buildProcessEventDeltaFrame(
  sid: string,
  seq: number,
  roundId: string,
  event: ProcessEvent,
): EvtFrame {
  assertDeltaHead(sid, seq, roundId);
  return {
    t: 'evt',
    ch: 'events',
    sid,
    seq,
    kind: 'delta',
    p: { kind: 'process_event', roundId, event },
  };
}

/**
 * 构造水位不可补回执（`reset_required`；§6.7 第 2 分支）
 *
 * **唯一构造点**：桥的 `sendResetRequired` 调用它，手机侧 DTO 以本函数为形状真源
 * （`sid` 必带，逐会话回执）。此前桥内联拼字面量，手机复刻即第二真源——
 * 加字段时两端各自漂移且无测试会红，故收口到此处。
 */
export function buildResetRequiredFrame(sid: string): ResetRequiredFrame {
  if (sid.length === 0) throw new Error('reset_required.sid must be non-empty');
  return { t: 'reset_required', ch: 'ctl', sid };
}

/**
 * 构造水位可补回执（`resume_ok`；§6.7 订正口径）
 *
 * **唯一构造点**：桥的 `resume` 分派调用它，后续 golden fixture 生成器复用同一形状。
 * `headSeq + 1 === fromSeq` 表示空回放（手机已对齐），合法；其余倒挂即拒绝。
 */
export function buildResumeOkFrame(sid: string, fromSeq: number, headSeq: number): ResumeOkFrame {
  if (sid.length === 0) throw new Error('resume_ok.sid must be non-empty');
  if (!isSeqNumber(fromSeq) || fromSeq < 1 || !isSeqNumber(headSeq) || headSeq + 1 < fromSeq) {
    throw new Error('resume_ok range invalid');
  }
  return { t: 'resume_ok', ch: 'ctl', sid, fromSeq, headSeq };
}

/**
 * 构造下行审批提醒帧（`attention` + `kind:'confirm'`）
 *
 * **唯一构造点**：桥的 `notifyAttention` 与 golden fixture 生成器都调用它（后者随 profile 3
 * 补）。`requestId` 必填且非空——它是手机回执的定址凭据，缺了就是"提醒了却批不了"的假闭环。
 *
 * 为什么只构造 `confirm`：`ask` / `settled` / `error` 三种是 §6.5 的完整 kind 集合，
 * 但 M3 里程碑只落执行类审批提醒；未落地的 kind 不造构造点（僵尸容器拒入库）。
 *
 * @param sid       会话定址
 * @param requestId 待裁决请求的 id（与 `ConfirmCoordinator` 的 `current.requestId` 同源）
 * @param label     `工具：文件名` 简写（与决策记录同一取法；禁传 diff 全文）
 */
export function buildConfirmAttentionFrame(
  sid: string,
  requestId: string,
  label?: string,
): AttentionFrame {
  if (sid.length === 0) throw new Error('attention.sid must be non-empty');
  if (requestId.length === 0) throw new Error('attention.requestId must be non-empty');
  return { t: 'attention', ch: 'events', sid, kind: 'confirm', requestId, label };
}

/**
 * 构造新建会话回执（`session_created`）
 *
 * **唯一构造点**：桥的 `handleSessionCreate` 调用它。`sid` 必须由创建方（宿主）给出，
 * 构造点只校验非空——它不生产身份，只把身份送上网。
 *
 * @param rid 与上行 `session_create.rid` 同值（手机据此配对）
 * @param sid 宿主创建出的会话 id
 * @param title 会话标题（宿主实际写入的展示名，非手机传入值）
 */
export function buildSessionCreatedFrame(
  rid: string,
  sid: string,
  title: string,
  role?: string,
): SessionCreatedFrame {
  if (rid.length === 0) throw new Error('session_created.rid must be non-empty');
  if (sid.length === 0) throw new Error('session_created.sid must be non-empty');
  return { t: 'session_created', ch: 'ctl', rid, sid, title, ...(role ? { role } : {}) };
}

/**
 * 构造角色包列表应答（`role_list_ok`）
 *
 * **唯一构造点**：桥的 `handleRoleList` 调用它（不另写一份形状）。
 * 过滤 / 排序由宿主投影负责（与 PC 输入区下拉同一 `listMeta` 真源），本函数只搬字段。
 *
 * @param packs 宿主投影出的角色包最小面
 * @param defaultName 用户级默认角色包名（未设置 = 缺省）
 * @param rid 与上行 `role_list.rid` 同值（未带则不回填）
 */
export function buildRoleListOkFrame(
  packs: readonly BridgeRolePackMeta[],
  defaultName: string | undefined,
  rid?: string,
): RoleListOkFrame {
  return {
    t: 'role_list_ok',
    ch: 'ctl',
    ...(rid !== undefined ? { rid } : {}),
    packs,
    ...(defaultName ? { defaultName } : {}),
  };
}

/**
 * 构造根列表应答（`fs_list_ok` + `kind:'roots'`）
 *
 * **唯一构造点**：桥的 `handleFsList` 调用它。只搬名称——绝对路径留在 PC，
 * 不下发给手机（远端拿到盘符 / 用户名没有用途，只有泄漏面）。
 *
 * @param rid 与上行 `fs_list.rid` 同值
 * @param roots 根名称（顺序即手机端定址序号）
 */
export function buildFsRootsFrame(rid: string, roots: readonly string[]): FsListOkFrame {
  if (rid.length === 0) throw new Error('fs_list_ok.rid must be non-empty');
  return { t: 'fs_list_ok', ch: 'ctl', rid, kind: 'roots', roots };
}

/**
 * 构造目录内容应答（`fs_list_ok` + `kind:'dir'`）
 *
 * @param rid       与上行 `fs_list.rid` 同值
 * @param root      根序号（与上行同值）
 * @param relPath   已归一化的相对路径（空串 = 根目录）
 * @param entries   目录项（宿主排序 / 过滤后）
 * @param truncated 是否截断
 */
export function buildFsDirFrame(
  rid: string,
  root: number,
  relPath: string,
  entries: readonly BridgeFsEntry[],
  truncated: boolean,
): FsListOkFrame {
  if (rid.length === 0) throw new Error('fs_list_ok.rid must be non-empty');
  if (!isSeqNumber(root)) throw new Error('fs_list_ok.root must be a non-negative integer');
  return { t: 'fs_list_ok', ch: 'ctl', rid, kind: 'dir', root, path: relPath, entries, truncated };
}

/**
 * 构造读文本应答（`fs_read_ok`）
 *
 * @param rid       与上行 `fs_read.rid` 同值
 * @param root      根序号
 * @param relPath   已归一化的相对路径
 * @param text      文本内容（可能被截断，见 `truncated`）
 * @param size      文件真实字节数
 * @param truncated 是否只回了前 N 字节
 */
export function buildFsReadOkFrame(
  rid: string,
  root: number,
  relPath: string,
  text: string,
  size: number,
  truncated: boolean,
): FsReadOkFrame {
  if (rid.length === 0) throw new Error('fs_read_ok.rid must be non-empty');
  if (!isSeqNumber(root)) throw new Error('fs_read_ok.root must be a non-negative integer');
  return { t: 'fs_read_ok', ch: 'ctl', rid, root, path: relPath, text, size, truncated };
}

/**
 * 图片字节分片大小（原始字节；单片 base64 后 < 90KB，远低于 1MB 帧上限）
 *
 * 与 1MB 帧上限不是同一个量：帧上限是「整条 JSON」的硬顶，这里是「每片原始字节」的取值，
 * 留出 base64 膨胀（4/3）+ JSON 转义 + 其它字段的余量。
 */
export const BLOB_CHUNK_BYTES = 64 * 1024;

/**
 * 构造一片图片字节应答（`blob_data`）
 *
 * **唯一构造点**：桥的 `handleBlobGet` 调用它。分片越界 / 序号非法属于编程错误，直接抛。
 *
 * @param rid    与上行 `blob_get.rid` 同值
 * @param ref    与上行 `blob_get.ref` 同值（原样回显，手机据此确认归属）
 * @param seq    分片序号（0 起）
 * @param total  分片总数（>=1；空文件按 1 处理）
 * @param base64 该片原始字节的 base64（客户端逐片解码后拼接）
 */
export function buildBlobDataFrame(
  rid: string,
  ref: string,
  seq: number,
  total: number,
  base64: string,
): BlobDataFrame {
  if (rid.length === 0) throw new Error('blob_data.rid must be non-empty');
  if (ref.length === 0) throw new Error('blob_data.ref must be non-empty');
  if (!isSeqNumber(seq)) throw new Error('blob_data.seq must be a non-negative integer');
  if (!isSeqNumber(total) || total < 1) throw new Error('blob_data.total must be >= 1');
  if (seq >= total) throw new Error('blob_data.seq must be < total');
  return { t: 'blob_data', ch: 'blob', rid, ref, seq, total, base64 };
}

/**
 * 构造会话列表应答（`session_list_ok` 唯一构造点）
 *
 * 桥的 `handleSessionList` 与 golden fixture 生成器都调用它：两处若各自内联拼帧，新增字段
 * 必有一处漏写且无测试会红（与 `buildSnapshotFrame` 同一「唯一构造点」纪律）。
 *
 * `dispatchedSessions` / `runningIds` 只在**有值**时展开键：缺省即不下发该键（旧宿主 / 无派发
 * 情形保持零差异，手机按缺省降级），避免多出 `undefined` 键污染全等形状断言。
 *
 * @param params 列表投影（sessions/archivedIds/assistantSid）+ 可选派发清单与在跑集合
 */
export function buildSessionListOkFrame(params: {
  sessions: readonly BridgeSessionSummary[];
  archivedIds: readonly string[];
  assistantSid?: string;
  dispatchedSessions?: ReadonlyArray<{ sid: string; title: string; via: 'delegate' | 'create' }>;
  runningIds?: readonly string[];
}): SessionListOkFrame {
  return {
    t: 'session_list_ok',
    ch: 'ctl',
    sessions: params.sessions,
    archivedIds: params.archivedIds,
    ...(params.assistantSid ? { assistantSid: params.assistantSid } : {}),
    ...(params.dispatchedSessions ? { dispatchedSessions: params.dispatchedSessions } : {}),
    ...(params.runningIds ? { runningIds: params.runningIds } : {}),
  };
}

/**
 * 序列化一条下行帧
 *
 * @param frame 下行帧
 * @returns 可直接 `ws.send()` 的 JSON 文本
 */
export function serializeBridgeFrame(frame: BridgeServerFrame): string {
  return JSON.stringify(frame);
}

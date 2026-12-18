/**
 * 远程命令路由（桥层执行面）—— 定址 + 查相位表 + 投递，三件事都不在桥里重写
 *
 * 设计源：docs/方案-手机远程控制-20261110.md
 *   - §6.6：上行命令**不新造动词**，`send` / `answer` / `resume` 全部落既有的
 *     `handleInput({ type:'input', kind, ... })` 那一条路；
 *   - §6.1：错误码固定集合（本文件只映射，不新增码，也不自造字符串）。
 *
 * ⚠️ 边界（这一段是给下一个改这里的人看的，不是修辞）：
 *   本文件**只**回答三件事——① 该 sid 的会话在不在；② 现在这个相位准不准这条命令；
 *   ③ 准了就交给宿主注入的 `deliverInput`。**业务判断一条都不复制**：
 *     - 不校验 answers 位次（空串占位是内核契约，桥层过滤就会错位）；
 *     - 不判断「是否重复答复」（第一次答复后相位即离开等待态，
 *       重复答复自然落进 `stale_phase`，无需第二个去重判据）；
 *     - 不判断答案 / 文本是否为空、是否越界（那是 `handleInput` 与内核的判据）。
 *   若这里加任何一条业务判断，就会与 `handleInput` 形成两套真相，
 *   且桥层看起来像「可以绕过相位裁决」——**恰恰不能绕过**，裁决仍在 handleInput。
 *
 * 与 `remoteCommandPolicy` 的分工：相位 → 准入的真值表、档位 → 命令的准入表都在那里，
 * 本文件只**消费**（`evaluateRemoteCommand`），不改写、不另存一份。
 */

import type { WebviewToExtensionMessage } from '../../../shared/protocol.js';

/**
 * 手机发图的**提案**（未落盘、未复算真值）
 *
 * 字段与手机 `send_image.dart` 的 `ImageProposal.toJson()` 同形；与 webview 协议
 * `image_ingest` 载荷同字段（去掉 `type`）。**禁止**直接塞进 `input.attachments`——
 * 必须先经宿主 `ingestImage` 复算 sha / mime / 尺寸并落盘，换回真 `ImageRef`。
 */
export interface RemoteImageProposal {
  readonly base64: string;
  readonly mime: string;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly sha256: string;
}

/**
 * 宿主落盘后换回的真值
 *
 * 从 `input.attachments` 取型而非直接 import `ImageRef`：`protocol.ts` 只从内核
 * 引入该类型、未 re-export，取型既保持与 `handleInput` 同一形状，又不新增导入源。
 */
export type RemoteCommandAttachments = NonNullable<
  Extract<WebviewToExtensionMessage, { type: 'input' }>['attachments']
>;
import {
  REMOTE_COMMAND_CODES,
  evaluateRemoteCommand,
  type RemoteCommandCode,
  type RemotePhase,
} from './remoteCommandPolicy.js';

/** 落 `handleInput` 的那条输入消息类型（桥与路由共用的唯一形状来源） */
export type RemoteInputMessage = Extract<WebviewToExtensionMessage, { type: 'input' }>;

/**
 * 本执行面承载的命令（有 input 落点的那三条）
 *
 * 用判别联合而不是 `{ command, input }` 两字段：`kind` 只写一次，
 * 相位查表与投递必然指向同一条命令，杜绝「按 send 查表、投递 answer」的错配。
 * 其余命令各有落点：`confirm_answer` 走 `routeConfirmAnswer`（裁决面），
 * `stop` 走 `routeStopCommand`、`interject` 走 `routeInterjectCommand`（运行控制面），
 * `remove_queued_input` / `clear_queued_inputs` 走 `routeQueueEdit`（队列编辑面）；
 * 只剩 `pause` 未接入（命令面直接回 `forbidden`）。
 */
export type RemoteInputCommand =
  | {
      readonly kind: 'send';
      readonly text: string;
      /**
       * 已由宿主落盘换真的 `ImageRef[]`（手机发图）
       *
       * 类型取自 `input.attachments` 的同一来源：桥层只搬运，不复算 sha / mime / 尺寸。
       * **禁止**把手机提案值直接塞这里——`protocol.ts` 明确只接受 `ingestImage` 的 ok 回执 ref。
       * 落盘在桥的 `ingestRemoteImages` 端口完成（见 remoteBridge.ts），这里只收结果。
       */
      readonly attachments?: RemoteCommandAttachments;
      /**
       * 未落盘的图片提案（仅桥内部：解析 → 落盘端口 → 换成 `attachments` 后即丢弃）
       *
       * 不进 `toInputMessage`：提案值绝不能冒充真 `ImageRef` 流到 `handleInput`。
       */
      readonly proposals?: readonly RemoteImageProposal[];
    }
  | { readonly kind: 'answer'; readonly answers: readonly string[] }
  | { readonly kind: 'resume' };

/**
 * 审批裁决命令（M3）—— 与三条 input 命令**分开的投递面**
 *
 * `send`/`answer`/`resume` 落 `handleInput`（输入消息）；`confirm_answer` 落
 * `ConfirmCoordinator.answerFor`（裁决入口），两者不是同一条链。若把裁决塞进
 * `RemoteInputCommand`，`toInputMessage` 就得为它造一条假 input 消息——那是把裁决
 * 伪装成输入，绕过 `_logDecision` / `_settle` 的唯一发点。故单列一个联合成员。
 */
export interface ConfirmAnswerCommand {
  readonly kind: 'confirm_answer';
  readonly requestId: string;
  readonly approved: boolean;
}

/**
 * 桥层依赖（由宿主注入；`deliverInput` 的实现必须就是 `panel.handleInput(input, sid)`
 * 那一条路，不得另建投递链）
 */
export interface RemoteCommandPorts {
  /** 会话是否存在且已装配（定址判据的唯一来源） */
  hasSession: (sessionId: string) => boolean;
  /** 该会话当前相位（宿主投影给出，见 remoteCommandPolicy.remotePhaseOf） */
  phaseOf: (sessionId: string) => RemotePhase;
  /** 投递到既有输入入口（不返回业务结果：受理与否由相位决定，不由这里二次判定） */
  deliverInput: (sessionId: string, input: RemoteInputMessage) => void;
}

/** 路由结果：受理，或带固定错误码的拒绝 */
export type RemoteCommandDecision = { ok: true } | { ok: false; code: RemoteCommandCode };

/** 审批裁决的宿主端口（由宿主注入；实现必须就是 `ConfirmCoordinator.answerFor`） */
export interface RemoteConfirmPorts {
  /** 会话是否存在且已装配（定址判据的唯一来源，与 input 路由同一份） */
  hasSession: (sessionId: string) => boolean;
  /** 该会话当前相位（同一份 `remotePhaseOf`） */
  phaseOf: (sessionId: string) => RemotePhase;
  /**
   * 裁决在途审批（实现 = `answerFor(sid, requestId, approved)`）
   *
   * `false` = 无在途 / id 不匹配 / 迟到回执 ⇒ 桥映射为 `stale_phase`（相位已变，本次输入失效）。
   */
  answerConfirm: (sessionId: string, requestId: string, approved: boolean) => boolean;
}

/**
 * 停止命令（`cmd.kind:'stop'`，无业务载荷）
 *
 * 与三条 input 命令、`confirm_answer` 都分开：停止落到宿主的**运行控制域**
 * （`_runOps.handleStop`），既不是输入消息，也不是审批裁决。放进 `RemoteInputCommand`
 * 就得为它造一条假 input，绕过相位路由；故单列一个控制命令形状。
 */
export interface StopCommand {
  readonly kind: 'stop';
}

/**
 * 宿主对一次停止请求的三态事实（由注入端口给出，桥只映射）
 *
 * - `stopped`：本窗口该会话确有活运行，已被停止（含 abort 流 / 收场暂停轮）；
 * - `settled`：本窗口该会话已收场 / 无活可停——**幂等成功**，不是失败；
 * - `not-here`：本窗口未装配该会话的实例（会话可能在别的窗口 / 未加载）——
 *   桥映射为 `no_session`，绝不静默当成功（否则手机以为停了，实际什么都没发生）。
 */
export type RemoteStopOutcome = 'stopped' | 'settled' | 'not-here';

/** 停止路由的宿主端口（实现必须复用运行控制域的 `handleStop`，不另造停止链） */
export interface RemoteStopPorts {
  /** 会话是否存在且已装配（定址判据的唯一来源，与其他路由同一份） */
  hasSession: (sessionId: string) => boolean;
  /** 该会话当前相位（同一份 `remotePhaseOf`；`stop` 列恒放行，查表只为不绕过真值表） */
  phaseOf: (sessionId: string) => RemotePhase;
  /** 执行停止并给出三态事实（`not-here` = 本窗口未装配） */
  stopSession: (sessionId: string) => Promise<RemoteStopOutcome>;
}

/**
 * 插话命令（`cmd.kind:'interject'`，载荷只有一段文本）
 *
 * 与三条 input 命令、`confirm_answer`、`stop` 都分开：插话落到宿主**运行控制域**的
 * `agent.interject()`（内核 `loop.pendingInterjections` 是唯一队列真源），既不是 input 消息
 * （webview input kind 没有 interject，伪装成 send 会走新轮 chat 或撞 running=busy），
 * 也不是审批裁决。故单列一个控制命令形状，只带正文。
 */
export interface InterjectCommand {
  readonly kind: 'interject';
  readonly text: string;
}

/**
 * 草稿单写命令（`cmd.kind:'draft_set'`，S2 · 2026-12-16）
 *
 * 单独成类而不是塞进 `RemoteInputCommand`：它**不产生轮次**，落的是面板草稿存取面
 * （`ComposerDrafts.acceptAt`）。若塞进 input，就得为它造一条假 `input` 消息——那正是
 * §6.6 断路器要防的形态（`send` 绝不走 isDraft 路径，否则手机会凭空造会话并抢焦点）。
 *
 * `baseRevision` 是并发凭证：与宿主当前版本不符即拒绝（`draft_conflict`），不做静默覆盖。
 */
export interface DraftSetCommand {
  readonly kind: 'draft_set';
  readonly text: string;
  readonly baseRevision: number;
}

/**
 * 排队队列编辑命令（`remove_queued_input` / `clear_queued_inputs`，S3 · 2026-12-16）
 *
 * 与 `stop` 分开：它**不改运行态**（不停轮、不回填输入框），只改「下一次收场要发什么」；
 * 也不走 `handleInput`（队列不是输入消息的落点）。
 *
 * `index` 是**位置**（0-based，对应当前投影里 `queuedInputs` 的下标）。不用
 * `QueuedInputView.id`——那是会话内递增序号，跨设备读到的旧 id 必然错位（S1 已踩过）。
 */
export type QueueEditCommand =
  | { readonly kind: 'remove_queued_input'; readonly index: number }
  | { readonly kind: 'clear_queued_inputs' };

/** 草稿写入的宿主端口（实现必须就是面板 `composerDrafts.acceptAt`，不另建第二条写链） */
export interface RemoteDraftPorts {
  /** 会话是否存在且已装配（定址判据的唯一来源，与其他路由同一份） */
  hasSession: (sessionId: string) => boolean;
  /** 该会话当前相位（`draft_set` 列恒放行，查表只为不绕过真值表这张唯一判据） */
  phaseOf: (sessionId: string) => RemotePhase;
  /**
   * 写草稿；`conflict` = 版本不符且**未落盘**（旧文本一字不动）
   *
   * 唯一写口（面板 `acceptAt`，冲突映射为固定码 `draft_conflict`）。
   *
   * 可选：未注入 = 本窗口还没接草稿写入面，按 `forbidden` 如实拒绝（fail-closed，
   * 与 `queueEdit` 端口未注入时同款），不假装写成功、也不假装版本冲突。
   */
  acceptDraft?: (sessionId: string, text: string, baseRevision: number) => 'ok' | 'conflict';
}

/**
 * 路由一条草稿写入命令
 *
 * 三段与 `routeInterjectCommand` 同构（定址 → 查相位表 → 落到专有执行面），差别在最后一段：
 * 唯一写口是注入的 `acceptDraft`（面板 `acceptAt`），冲突映射为固定码 `draft_conflict`。
 *
 * 为什么冲突码不复用 `stale_phase`：相位没变、变的是**版本**。手机据此就知道该去
 * `delta.p.kind:'draft'` 取新 revision 再写，而不是重发同一帧——两个码给的是两条动作。
 */
export function routeDraftSet(
  command: DraftSetCommand,
  sessionId: string,
  ports: RemoteDraftPorts,
): RemoteCommandDecision {
  if (!ports.hasSession(sessionId)) {
    return { ok: false, code: REMOTE_COMMAND_CODES.NO_SESSION };
  }
  const verdict = evaluateRemoteCommand(command.kind, ports.phaseOf(sessionId));
  if (!verdict.allow) return { ok: false, code: verdict.code };
  const accept = ports.acceptDraft;
  // 未接线：如实拒绝（相位放行过但本窗口没有写入口，静默成功会让手机以为草稿已在 PC）
  if (!accept) return { ok: false, code: REMOTE_COMMAND_CODES.FORBIDDEN };
  return accept(sessionId, command.text, command.baseRevision) === 'ok'
    ? { ok: true }
    : { ok: false, code: REMOTE_COMMAND_CODES.DRAFT_CONFLICT };
}

/** 队列编辑的宿主端口（实现必须就是面板队列特性，不另建第二条队列链） */
export interface RemoteQueuePorts {
  /** 会话是否存在且已装配（定址判据的唯一来源，与其他路由同一份） */
  hasSession: (sessionId: string) => boolean;
  /** 该会话当前相位（两条队列编辑列恒放行，查表只为不绕过真值表这张唯一判据） */
  phaseOf: (sessionId: string) => RemotePhase;
  /**
   * 改队列形状；`false` = 位置越界（该条已不在队列，桥映射为 `stale_phase`）
   *
   * 可选：未注入 = 本窗口还没接队列编辑面，按 `forbidden` 如实拒绝（fail-closed，
   * 与 `pause` 同款：相位放行过但没有落点，静默成功会让手机以为条目已撤）。
   */
  queueEdit?: (sessionId: string, op: { action: 'remove' | 'clear'; index?: number }) => boolean;
}

/**
 * 路由一条队列编辑命令
 *
 * 三段与 `routeDraftSet` 同构（定址 → 查相位表 → 落到专有执行面）。差别在最后一段的
 * 失败码：**位置越界**用 `stale_phase`——手机据此重拉快照（那条已被另一台设备撤走
 * 或已被 drain 发出去），而不是重发同一帧（重发只会再越界一次）。
 */
export function routeQueueEdit(
  command: QueueEditCommand,
  sessionId: string,
  ports: RemoteQueuePorts,
): RemoteCommandDecision {
  if (!ports.hasSession(sessionId)) {
    return { ok: false, code: REMOTE_COMMAND_CODES.NO_SESSION };
  }
  const verdict = evaluateRemoteCommand(command.kind, ports.phaseOf(sessionId));
  if (!verdict.allow) return { ok: false, code: verdict.code };
  const edit = ports.queueEdit;
  // 未接线：如实拒绝（相位放行过但本窗口没有落点）
  if (!edit) return { ok: false, code: REMOTE_COMMAND_CODES.FORBIDDEN };
  const applied =
    command.kind === 'clear_queued_inputs'
      ? edit(sessionId, { action: 'clear' })
      : edit(sessionId, { action: 'remove', index: command.index });
  return applied ? { ok: true } : { ok: false, code: REMOTE_COMMAND_CODES.STALE_PHASE };
}

/**
 * 宿主对一次插话请求的事实（由注入端口给出，桥只映射）
 *
 * - `queued`：已入队且已写入当前轮历史（内核 `'queued'`）；
 * - `queued-unpersisted`：已入队生效、但历史未写入（内核 `'queued-unpersisted'`）——仍是受理；
 * - `rejected-limit`：待注入插话满员，零入队零落盘（内核 `'rejected-limit'`）；
 * - `not-running`：执行时该会话已没有活的在途轮（相位判 running 后本轮刚收场的竞态）——
 *   必须如实报错，**不得**静默当成功，也**不得**转成 `send` 新开一轮；
 * - `not-here`：本窗口未装配该会话实例（跨窗口 / 未加载）——映射 `no_session`。
 */
export type RemoteInterjectOutcome =
  'queued' | 'queued-unpersisted' | 'rejected-limit' | 'not-running' | 'not-here';

/** 插话路由的宿主端口（实现必须复用运行控制域的插话执行面，不另造队列） */
export interface RemoteInterjectPorts {
  /** 会话是否存在且已装配（定址判据的唯一来源，与其他路由同一份） */
  hasSession: (sessionId: string) => boolean;
  /** 该会话当前相位（同一份 `remotePhaseOf`；插话列只放行 running / confirm-pending） */
  phaseOf: (sessionId: string) => RemotePhase;
  /** 执行插话并给出事实（`not-here` = 本窗口未装配） */
  interjectSession: (sessionId: string, text: string) => Promise<RemoteInterjectOutcome>;
}

/**
 * 路由一条停止命令
 *
 * 三段与 `routeConfirmAnswer` 同构（定址 → 查相位表 → 落到专有投递面），差别只在
 * 最后一段是 `stopSession`。相位表仍复用 `evaluateRemoteCommand`（`stop` 列五相位恒放行），
 * 不在本文件另写「停止永远允许」的第二份判据。
 *
 * 两个非错误态都映射为 `ok`：`settled`（已收场）是幂等成功；`stopped` 是实际停到活。
 * `not-here` 映射 `no_session`——语义与既有错误码注释一致（「会话不存在或未装配 Agent」）。
 *
 * @param sessionId 目标会话（桥从 `cmd.sid` 取，不改写）
 * @param ports     宿主注入的三个窄接口
 */
export async function routeStopCommand(
  sessionId: string,
  ports: RemoteStopPorts,
): Promise<RemoteCommandDecision> {
  if (!ports.hasSession(sessionId)) {
    return { ok: false, code: REMOTE_COMMAND_CODES.NO_SESSION };
  }
  const verdict = evaluateRemoteCommand('stop', ports.phaseOf(sessionId));
  if (!verdict.allow) return { ok: false, code: verdict.code };
  const outcome = await ports.stopSession(sessionId);
  if (outcome === 'not-here') {
    return { ok: false, code: REMOTE_COMMAND_CODES.NO_SESSION };
  }
  return { ok: true };
}

/**
 * 路由一条插话命令
 *
 * 三段与 `routeStopCommand` 同构（定址 → 查相位表 → 落到专有执行面），差别只在最后一段是
 * `interjectSession`。相位表仍复用 `evaluateRemoteCommand`（`interject` 列只放行 running /
 * confirm-pending，idle 与各 waiting 相位回 `stale_phase`），不在本文件另写一份判据。
 *
 * 结果映射（逐条有意，不折叠）：
 *   - `queued` / `queued-unpersisted` → `ok`：内核已入队，下一 step 边界消费（未落盘仍生效）；
 *   - `rejected-limit` → `busy`：队列满，重试也无用（等下一步消费）；固定码集里没有
 *     「已满」格，不新增第二码，用 `busy` 表达「本刻不受理、稍后再来」；
 *   - `not-running` → `not_running`：执行期相位已变（本轮刚收场），如实报错；
 *   - `not-here` → `no_session`：本窗口未装配该会话实例。
 *
 * @param command   已解析的插话命令（正文原样搬运，不 trim —— 空正文已在载荷层判写坏）
 * @param sessionId 目标会话（桥从 `cmd.sid` 取，不改写）
 * @param ports     宿主注入的三个窄接口
 */
export async function routeInterjectCommand(
  command: InterjectCommand,
  sessionId: string,
  ports: RemoteInterjectPorts,
): Promise<RemoteCommandDecision> {
  if (!ports.hasSession(sessionId)) {
    return { ok: false, code: REMOTE_COMMAND_CODES.NO_SESSION };
  }
  const verdict = evaluateRemoteCommand(command.kind, ports.phaseOf(sessionId));
  if (!verdict.allow) return { ok: false, code: verdict.code };
  const outcome = await ports.interjectSession(sessionId, command.text);
  switch (outcome) {
    case 'queued':
    case 'queued-unpersisted':
      return { ok: true };
    case 'rejected-limit':
      return { ok: false, code: REMOTE_COMMAND_CODES.BUSY };
    case 'not-running':
      return { ok: false, code: REMOTE_COMMAND_CODES.NOT_RUNNING };
    case 'not-here':
      return { ok: false, code: REMOTE_COMMAND_CODES.NO_SESSION };
  }
}

/**
 * 路由一条审批裁决命令
 *
 * 三段与 `routeRemoteCommand` 同构，但投递面不同：这里调 `answerConfirm`（裁决入口），
 * 不碰 `handleInput`。相位表仍复用 `evaluateRemoteCommand` 同一份（`confirm_answer` 列），
 * 不改判据、不另抄一张表。
 */
export function routeConfirmAnswer(
  command: ConfirmAnswerCommand,
  sessionId: string,
  ports: RemoteConfirmPorts,
): RemoteCommandDecision {
  if (!ports.hasSession(sessionId)) {
    return { ok: false, code: REMOTE_COMMAND_CODES.NO_SESSION };
  }
  const verdict = evaluateRemoteCommand(command.kind, ports.phaseOf(sessionId));
  if (!verdict.allow) return { ok: false, code: verdict.code };
  // 裁决是否被受理由确认协调器按 sessionId + requestId 判（排队中/迟到 → false）
  return ports.answerConfirm(sessionId, command.requestId, command.approved)
    ? { ok: true }
    : { ok: false, code: REMOTE_COMMAND_CODES.STALE_PHASE };
}

/**
 * 把远程命令映射成宿主既有的 input 消息（§6.6 的「落到宿主」一列）
 *
 * 只做形状搬运：`answers` 复制一份是为了满足协议侧的可变数组类型，
 * **不 trim、不过滤、不改位次**（位次不变量归内核与 handleInput）。
 */
function toInputMessage(command: RemoteInputCommand): RemoteInputMessage {
  switch (command.kind) {
    case 'send':
      return {
        type: 'input',
        kind: 'send',
        text: command.text,
        ...(command.attachments?.length ? { attachments: [...command.attachments] } : {}),
      };
    case 'answer':
      return { type: 'input', kind: 'answer', answers: [...command.answers] };
    case 'resume':
      return { type: 'input', kind: 'resume' };
  }
}

/**
 * 把一条远程命令路由到指定会话
 *
 * @param command   已解析的上行命令（载荷校验在桥层完成，此处不再看原始帧）
 * @param sessionId 目标会话（定址由调用方从命令载荷取，桥层不再改写）
 * @param ports     宿主注入的三个窄接口
 */
export function routeRemoteCommand(
  command: RemoteInputCommand,
  sessionId: string,
  ports: RemoteCommandPorts,
): RemoteCommandDecision {
  // ① 定址：会话不存在（或未装配 Agent）→ no_session（方案 §6.1）
  if (!ports.hasSession(sessionId)) {
    return { ok: false, code: REMOTE_COMMAND_CODES.NO_SESSION };
  }
  // ② 相位：复用真值表（send 仅 idle；answer 仅 waiting-ask；resume 仅 waiting-pause）
  const verdict = evaluateRemoteCommand(command.kind, ports.phaseOf(sessionId));
  if (!verdict.allow) return { ok: false, code: verdict.code };
  // ③ 投递：交给既有入口；不做任何业务加工——加工就是第二套判据
  ports.deliverInput(sessionId, toInputMessage(command));
  return { ok: true };
}

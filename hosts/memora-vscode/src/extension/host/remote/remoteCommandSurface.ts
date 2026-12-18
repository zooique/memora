/**
 * 命令路由 / 应答面（`cmd` 帧的**唯一执行段**）
 *
 * 为什么单独成文：桥在 `max-lines` 闸顶（1000 有效行）后被 S3 的两条队列命令继续挤压，
 * 而命令段恰好是每次新增命令都要动的那一片。外置本段后桥只留「收帧 → 交本文件」的薄入口，
 * S3 的新分支落在这里，不再靠删注释过闸。
 *
 * 边界（与桥的硬约束一致，§16.4）：
 *   - **不碰连接内部**：只收窄函数（`sendErr` / `repushIfSubscribed` / `closeMalformed`），
 *     不拿 `ws` / `conn`，故不 import 桥的任何类型；
 *   - **判据不搬第二份**：档位查表仍走 `evaluateTierGate`，定址 / 相位 / 投递仍走 `route*`
 *     系列，本文件只负责「按什么顺序调它们、失败时回哪个码」；
 *   - 顺序不可换：**先档位门、再载荷解析、最后定址 / 相位 / 投递**（原注释见 `remoteBridge`）。
 */
import {
  routeConfirmAnswer,
  routeDraftSet,
  routeInterjectCommand,
  routeQueueEdit,
  routeRemoteCommand,
  routeStopCommand,
  type ConfirmAnswerCommand,
  type RemoteCommandAttachments,
  type RemoteImageProposal,
  type RemoteInputCommand,
  type RemoteInputMessage,
  type RemoteInterjectOutcome,
  type RemoteStopOutcome,
} from './remoteCommandRouter.js';
import { parseCommand } from './remoteCommandParse.js';
import {
  REMOTE_COMMAND_CODES,
  evaluateTierGate,
  type RemoteCommandCode,
  type RemotePhase,
} from './remoteCommandPolicy.js';
import type { RemoteDeviceTier } from './remoteDevices.js';
import type { RemoteBridgeSecurity } from './remoteBridge.js';
import type { BridgeClientFrame } from './remoteBridgeProtocol.js';

/**
 * 命令执行需要的宿主能力（**只读 + 投递**，与桥的 `RemoteBridgePorts` 同名同义）
 *
 * 单独声明而不是复用 `RemoteBridgePorts`：本面只消费命令用到的子集，
 * 复用整接口会让「命令段能拿到什么」与「桥能拿到什么」混为一谈。
 */
export interface CommandSurfaceDeps {
  /** 已认证设备指纹（LAN 档；undefined = 回环档 / 未认证） */
  deviceFp?: string;
  /** 安全端口（提供 = LAN 档：走档位门；缺省 = 回环档：只放 `answer`） */
  security?: RemoteBridgeSecurity;
  hasSession: (sessionId: string) => boolean;
  phaseOf: (sessionId: string) => RemotePhase;
  stopSession: (sessionId: string) => Promise<RemoteStopOutcome>;
  interjectSession: (sessionId: string, text: string) => Promise<RemoteInterjectOutcome>;
  /** 未注入 = 宿主没接草稿写面 ⇒ `draft_set` 回 `forbidden`（fail-closed） */
  acceptDraft?: (sessionId: string, text: string, baseRevision: number) => 'ok' | 'conflict';
  /** 未注入 = 宿主没接队列编辑面 ⇒ 两条队列编辑命令回 `forbidden`（fail-closed） */
  queueEdit?: (sessionId: string, op: { action: 'remove' | 'clear'; index?: number }) => boolean;
  /** 未注入 = 宿主不接图片 ⇒ `p.images` 被忽略（正文照发） */
  ingestRemoteImages?: (
    proposals: readonly RemoteImageProposal[],
  ) => Promise<RemoteCommandAttachments>;
  answerConfirm: (sessionId: string, requestId: string, approved: boolean) => boolean;
  deliverInput: (sessionId: string, input: RemoteInputMessage) => void;
  /** 回一条 `err{ch:'cmd'}`（rid / sid 由调用方带入，本文件不自己拼封套） */
  sendErr: (code: RemoteCommandCode) => void;
  /** 受理后按订阅回推（订阅判据归桥：它才知道本连接订了哪些 sid） */
  repushIfSubscribed: () => void;
  /** 载荷写坏 → 由桥按协议错误关闭连接（不伪装成业务错误码） */
  closeMalformed: (reason: string) => void;
  log?: (message: string) => void;
}

/**
 * 执行一条 `cmd` 帧
 *
 * ⚠️ 未接入 ≠ 相位 / 档位拒绝：`pause` 在档位表内是允许的，但宿主尚无按 sid 的落点，
 * 这里回 `forbidden`（固定错误码集合里没有「未实现」格，不新增码）。队列编辑两条已接入
 * （S3），但端口未注入时同样走 `forbidden`（fail-closed：没有落点就不假装改成功）。
 */
export async function executeCommandFrame(
  frame: Extract<BridgeClientFrame, { t: 'cmd' }>,
  deps: CommandSurfaceDeps,
): Promise<void> {
  const { sid, kind } = frame;
  if (deps.security) {
    // 档位判定放在这一层是因为「这台设备能不能发这个命令」是桥的授权面（§5.6 L3），
    // 但档位本身由宿主设备表给出（`tierOf`），这里只查表，不维护第二份权限表
    const tier: RemoteDeviceTier | undefined = deps.deviceFp
      ? deps.security.tierOf(deps.deviceFp)
      : undefined;
    if (!tier) {
      deps.sendErr(REMOTE_COMMAND_CODES.FORBIDDEN);
      return;
    }
    const gate = evaluateTierGate(tier, kind);
    if (!gate.allow) {
      deps.sendErr(gate.code);
      return;
    }
  } else if (kind !== 'answer') {
    // 回环档可能被任意本地进程连上：写命令一律拒绝（缺省拒绝写在分支里，不靠档位缺省值）
    deps.sendErr(REMOTE_COMMAND_CODES.FORBIDDEN);
    return;
  }
  const parsed = parseCommand(kind, frame.p);
  if (parsed === 'malformed') {
    // 载荷写坏了 → 协议错误（不是相位问题，也不是权限问题）
    deps.closeMalformed('cmd payload malformed');
    return;
  }
  if (!parsed) {
    // 本切片未接入的命令：如实拒绝，不伪造执行
    deps.sendErr(REMOTE_COMMAND_CODES.FORBIDDEN);
    return;
  }
  // 停止是独立的控制路由：不造 input 消息、不进 RemoteInputCommand（见 routeStopCommand 注释）
  if (parsed.kind === 'stop') {
    const decision = await routeStopCommand(sid, {
      hasSession: (id) => deps.hasSession(id),
      phaseOf: (id) => deps.phaseOf(id),
      stopSession: (id) => deps.stopSession(id),
    });
    if (!decision.ok) {
      deps.sendErr(decision.code);
      return;
    }
    deps.repushIfSubscribed();
    return;
  }
  // 插话同样是独立控制路由：落运行控制域的在途轮，不造 input、不转成 send
  if (parsed.kind === 'interject') {
    const decision = await routeInterjectCommand(parsed, sid, {
      hasSession: (id) => deps.hasSession(id),
      phaseOf: (id) => deps.phaseOf(id),
      interjectSession: (id, text) => deps.interjectSession(id, text),
    });
    if (!decision.ok) {
      deps.sendErr(decision.code);
      return;
    }
    // 受理即回推该会话：手机据此看到待发送队列 / 回执，无需再发 sub
    deps.repushIfSubscribed();
    return;
  }
  // 草稿单写（S2）：独立控制路由，落的不是 handleInput（不产生轮次）
  if (parsed.kind === 'draft_set') {
    const decision = routeDraftSet(parsed, sid, {
      hasSession: deps.hasSession,
      phaseOf: deps.phaseOf,
      acceptDraft: deps.acceptDraft,
    });
    if (!decision.ok) {
      deps.sendErr(decision.code);
      return;
    }
    // 受理即回推：手机从这次推送上拿到新 revision（不必为此再 sub 一次）
    deps.repushIfSubscribed();
    return;
  }
  // 队列编辑（S3）：改「下一次收场要发什么」，不停轮、不回填、不进 handleInput
  if (parsed.kind === 'remove_queued_input' || parsed.kind === 'clear_queued_inputs') {
    const decision = routeQueueEdit(parsed, sid, {
      hasSession: deps.hasSession,
      phaseOf: deps.phaseOf,
      queueEdit: deps.queueEdit,
    });
    if (!decision.ok) {
      deps.sendErr(decision.code);
      return;
    }
    // 受理即回推：手机据此看到队列变短（不必再 sub 一次才发现条目还在）
    deps.repushIfSubscribed();
    return;
  }
  // 图片提案落盘换真：唯一发生点。先把提案换成真 ImageRef 再投递——
  // 落盘失败时 proposals 丢弃、正文照发（不谎报图已到，也不因一张图拖垮整条消息）。
  let command: RemoteInputCommand | ConfirmAnswerCommand = parsed;
  if (parsed.kind === 'send' && parsed.proposals?.length) {
    // 落盘链路异常不拖垮整条消息：图丢弃、正文照发，日志如实记（不谎报图已到）
    let attachments: RemoteCommandAttachments = [];
    try {
      attachments = deps.ingestRemoteImages ? await deps.ingestRemoteImages(parsed.proposals) : [];
    } catch (err) {
      deps.log?.(`[REMOTE-BRIDGE] image ingest failed: ${String(err)}`);
    }
    command = {
      kind: 'send',
      text: parsed.text,
      ...(attachments.length ? { attachments } : {}),
    };
  }
  // 两条投递面在此分流，判据仍各归其源（相位表只读一份、裁决只走 answerFor）
  const decision =
    command.kind === 'confirm_answer'
      ? routeConfirmAnswer(command, sid, {
          hasSession: (id) => deps.hasSession(id),
          phaseOf: (id) => deps.phaseOf(id),
          answerConfirm: (id, requestId, approved) => deps.answerConfirm(id, requestId, approved),
        })
      : routeRemoteCommand(command, sid, {
          hasSession: (id) => deps.hasSession(id),
          // 相位素材来自宿主投影（`remotePhaseOf` 是唯一折算点，不在这里从 TurnState 推第二遍）
          phaseOf: (id) => deps.phaseOf(id),
          deliverInput: (id, input) => deps.deliverInput(id, input),
        });
  if (!decision.ok) {
    deps.sendErr(decision.code);
    return;
  }
  // 受理后立刻回推该会话变化：开发客户端无需再发一次 sub 就能看到相位变化
  deps.repushIfSubscribed();
}

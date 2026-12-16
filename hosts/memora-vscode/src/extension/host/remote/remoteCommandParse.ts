/**
 * 远程命令载荷解析（纯函数，零 IO / 零 vscode）
 *
 * 为什么外置：`remoteBridge.ts` 已顶 `max-lines` 上限，而这段「载荷 → 已解析命令」
 * 与桥实例无关（入参只有 `kind` 与未信任的 `p`），外置后桥只留接线。
 * 与 `remoteImageProposal.ts` 同刀法：判据只此一份，桥不另抄。
 *
 * 边界：本文件只回答「载荷形状是否可接受」，不判相位、不判档位、不投递——
 * 那三件事分别归 `remoteCommandPolicy`、桥的档位门与 `remoteCommandRouter`。
 */

import type {
  ConfirmAnswerCommand,
  DraftSetCommand,
  InterjectCommand,
  QueueEditCommand,
  RemoteInputCommand,
  StopCommand,
} from './remoteCommandRouter.js';
import type { RemoteCommand } from './remoteCommandPolicy.js';
import { isImagesKeyPresent, readImageProposals } from './remoteImageProposal.js';

/**
 * 载荷解析结果：已解析命令 / 未接入（`undefined`）/ 写坏（`'malformed'`）
 *
 * 三种结果对应三条不同的处置：正常路由 / 回固定码 `forbidden` / 断开连接，
 * 所以不用 `undefined` 同时表达两种失败——那会把「协议错误」与「未实现」混成一句话。
 */
export type ParsedCommand =
  | RemoteInputCommand
  | ConfirmAnswerCommand
  | InterjectCommand
  | StopCommand
  | DraftSetCommand
  | QueueEditCommand
  | 'malformed'
  | undefined;

/** 从命令载荷里取答复数组（**不做 trim / 过滤**：答案位次不变量归内核与 handleInput） */
function readAnswers(payload: unknown): readonly string[] | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const answers = (payload as { answers?: unknown }).answers;
  if (!Array.isArray(answers)) return undefined;
  if (!answers.every((a): a is string => typeof a === 'string')) return undefined;
  return answers;
}

/**
 * 从命令载荷里取 send 正文
 *
 * 空串 / 纯空白按「写坏」处理：发一条空消息没有意义，还会白占一次 turn
 * （真正的空态拦截在 webview，这里只是不替它兜底造行为）。
 */
function readText(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const text = (payload as { text?: unknown }).text;
  if (typeof text !== 'string') return undefined;
  return text.trim().length > 0 ? text : undefined;
}

/** 从载荷取审批回执的 `{ requestId, approved }`（§6.6；两者缺一 / 类型错即写坏） */
function readConfirmAnswer(payload: unknown): { requestId: string; approved: boolean } | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const fields = payload as { requestId?: unknown; approved?: unknown };
  if (typeof fields.requestId !== 'string' || fields.requestId.length === 0) return undefined;
  if (typeof fields.approved !== 'boolean') return undefined;
  return { requestId: fields.requestId, approved: fields.approved };
}

/**
 * 从载荷取草稿写入的 `{ text, baseRevision }`（S2）
 *
 * 与 `readText` 有两处**刻意不同**：
 * - `text` **允许空串**：清空草稿是合法操作（手机删掉输入框里的字），与「发一条空消息」
 *   不是一回事；
 * - `baseRevision` **必填**且必须是非负整数。它是并发凭证——缺了就只剩盲写，
 *   「两台设备互相覆盖」这一点会原样回来。缺字段 / 类型错 / 负数 / 小数一律按写坏处理。
 */
function readDraftSet(payload: unknown): { text: string; baseRevision: number } | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const fields = payload as { text?: unknown; baseRevision?: unknown };
  if (typeof fields.text !== 'string') return undefined;
  const revision = fields.baseRevision;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) return undefined;
  return { text: fields.text, baseRevision: revision };
}

/**
 * 从载荷取队列条目的位置（S3 单条撤回）
 *
 * 必须是**非负整数**：小数 / 负数 / 字符串都按写坏处理——位置不是「值」而是「下标」，
 * 容错解析（如 `Math.floor`）只会让「撤第 1.5 条」这种帧看起来可执行，实际落空。
 */
function readQueueIndex(payload: unknown): number | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const index = (payload as { index?: unknown }).index;
  return typeof index === 'number' && Number.isInteger(index) && index >= 0 ? index : undefined;
}

/**
 * 把上行命令解析成本切片执行面的命令（§6.6 的载荷形状）
 *
 * @param kind    命令名（已过档位门）
 * @param payload 原始载荷（`frame.p`，未信任）
 */
export function parseCommand(kind: RemoteCommand, payload: unknown): ParsedCommand {
  switch (kind) {
    case 'send': {
      const text = readText(payload);
      if (text === undefined) return 'malformed';
      const proposals = readImageProposals(payload);
      // 有 images 键但形状坏 ⇒ 按写坏处理（不静默当成「没发图」，那会让用户以为图已到）
      if (proposals === undefined && isImagesKeyPresent(payload)) return 'malformed';
      return { kind: 'send', text, ...(proposals?.length ? { proposals } : {}) };
    }
    case 'answer': {
      const answers = readAnswers(payload);
      return answers === undefined ? 'malformed' : { kind: 'answer', answers };
    }
    case 'resume':
      // 业务命令 resume（解暂停）≠ ctl 帧 `t:'resume'`（重连水位），此处无载荷
      return { kind: 'resume' };
    case 'confirm_answer': {
      const answer = readConfirmAnswer(payload);
      return answer === undefined
        ? 'malformed'
        : { kind: 'confirm_answer', requestId: answer.requestId, approved: answer.approved };
    }
    case 'stop':
      // 停止无业务载荷：控制路由只按 sid 定址，p 一律忽略（不让手机用载荷表达第二套语义）
      return { kind: 'stop' };
    case 'interject': {
      // 插话只需一段正文：与 send 同取 `p.text`，空串 / 纯空白按写坏处理（空插话没有意义）
      const text = readText(payload);
      return text === undefined ? 'malformed' : { kind: 'interject', text };
    }
    case 'draft_set': {
      const draft = readDraftSet(payload);
      return draft === undefined
        ? 'malformed'
        : { kind: 'draft_set', text: draft.text, baseRevision: draft.baseRevision };
    }
    case 'remove_pending_item': {
      const index = readQueueIndex(payload);
      // 缺 index / 类型错 ⇒ 写坏（不是「撤全部」：那条路是 clear_pending_queue）
      return index === undefined ? 'malformed' : { kind: 'remove_pending_item', index };
    }
    case 'clear_pending_queue':
      // 清空无业务载荷：p 一律忽略（不让手机用载荷表达「清哪几条」）
      return { kind: 'clear_pending_queue' };
    default:
      // 只剩 `pause`：真值表放行，但宿主尚无按 sid 的暂停落点，故未接入
      return undefined;
  }
}

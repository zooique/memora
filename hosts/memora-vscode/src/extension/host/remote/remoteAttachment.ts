/**
 * 远程图片附件读取（纯逻辑 · 零 vscode / 零直连 fs）—— blob 通道的唯一判据面
 *
 * 设计源：docs/方案-手机远程控制-20261110.md §6.9（blob 契约）与台账
 * `BLOB-CHANNEL-CONTRACT-1`（历史 / PC 图显示的协议前置）。
 *
 * 为什么单独成模块（不塞进 remoteBridgeHost）：
 *   - 附件字节读盘是**安全面**（`ref` 若不受限就是一个任意文件读取口），判据必须能逐条机测；
 *   - 定位公式必须与写盘侧同源：一律走 `projectDataDir.resolveAttachmentFilePath`
 *     （`<项目>/.memora/attachments/{sha}.{ext}` 的唯一计算点），**禁路径拼接**；
 *   - IO 以窄接口注入，可用假 IO 覆盖「不存在 / 过大 / 无权限」三种真实分支。
 *
 * 与 `remoteFs`（文本预览面）**不同族**：那边走 `normalizeRelPath` 拒绝点开头段（`.memora` 是隐藏段），
 * 图片字节不能也不该经它读——这是台账明确写下的边界，勿合并。
 */

import { resolveAttachmentFilePath } from '../projectDataDir.js';
import { MAX_IMAGE_BYTES } from '../../../shared/imageValidation.js';

/**
 * SHA-256 十六进制摘要（附件物理文件名的形态）
 *
 * `ref` 取值域封闭到「图片 = `ImageRef.sha256`」：只接受 64 位十六进制，
 * 任何 `..` / `/` / 盘符都会在这里被拒，从源头上封死路径穿越与任意文件读取。
 */
const SHA256_HEX = /^[a-f0-9]{64}$/i;

/**
 * 读取失败原因（封闭集合 · 桥映射成固定错误码 + 一句中文 msg）
 *
 * 刻意不新增协议错误码：blob 失败与文件面同族，复用固定码 `forbidden` + `msg` 承载真因。
 */
export type RemoteAttachmentFailure =
  | 'bad_ref' // ref 不是合法 sha256（含路径 / 空串 / 长度不符）
  | 'unsupported_mime' // mime 不在图片支持集内（无法推出扩展名）
  | 'not_found' // 文件不存在（未落盘 / 已被清理）
  | 'too_large' // 超过图片上限（不把整文件读进内存后才发现）
  | 'denied'; // 权限不足或其它 IO 拒绝（fail-closed）

/** 读取结果（成功 = 原始字节；失败 = 封闭原因） */
export type RemoteAttachmentReadResult =
  | { readonly ok: true; readonly bytes: Buffer }
  | { readonly ok: false; readonly reason: RemoteAttachmentFailure };

/**
 * 附件 IO 窄接口（宿主注入；本模块只调这两个）
 *
 * 先 `stat` 再 `readFile`：超限文件在**读之前**就被挡下，避免一个坏文件把内存撑爆。
 */
export interface RemoteAttachmentIo {
  /** 取文件元信息（`isFile` 为 false = 目录 / 设备节点，按不存在处理） */
  stat: (absPath: string) => Promise<{ isFile: boolean; size: number }>;
  /** 读整文件字节（仅在已通过 ref / mime / 大小判据后调用） */
  readFile: (absPath: string) => Promise<Buffer>;
}

/** 构造参数 */
export interface RemoteAttachmentOptions {
  /** 工作区根（与 `ingestRemoteImages` 同源；附件目录由它推导） */
  workspacePath: string;
  /** 真实 IO（宿主注入；单测传假实现） */
  io: RemoteAttachmentIo;
  /** 单次读取上限（缺省 = 图片落盘上限 {@link MAX_IMAGE_BYTES}，不另造第二把尺子） */
  maxBytes?: number;
}

/**
 * `ref` 是否为合法 sha256 摘要
 *
 * @param ref 手机传来的原样字符串
 * @returns 合法 = true；任何非 64 位十六进制 = false
 */
export function isValidAttachmentRef(ref: unknown): ref is string {
  return typeof ref === 'string' && SHA256_HEX.test(ref);
}

/**
 * 按 sha256 + mime 读取附件字节
 *
 * 判据顺序（不可换）：ref 合法 → mime 支持 → 存在 → 不超限 → 读字节。
 * 任一步失败都返回封闭原因，不把 errno 原文透给手机。
 *
 * @param ref     图片摘要（`ImageRef.sha256`）
 * @param mime    图片 MIME（决定扩展名；缺省 / 不支持 ⇒ 查不到文件）
 * @param options 工作区根 + IO + 上限
 */
export async function readAttachmentBytes(
  ref: string,
  mime: string,
  options: RemoteAttachmentOptions,
): Promise<RemoteAttachmentReadResult> {
  // ① ref 封闭取值域：不是合法摘要就不进定位公式
  if (!isValidAttachmentRef(ref)) return { ok: false, reason: 'bad_ref' };
  // ② 定位公式单点（与写盘侧同源）：mime 不在支持集 ⇒ undefined
  const absPath = resolveAttachmentFilePath(options.workspacePath, ref, mime);
  if (!absPath) return { ok: false, reason: 'unsupported_mime' };
  const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  let stat: { isFile: boolean; size: number };
  try {
    stat = await options.io.stat(absPath);
  } catch (err) {
    return { ok: false, reason: failureOf(err) };
  }
  // ③ 不是普通文件 = 不存在（目录 / 设备节点不给读）
  if (!stat.isFile) return { ok: false, reason: 'not_found' };
  // ④ 超限在读之前挡下（既不读整文件，也不让坏文件撑爆内存）
  if (stat.size > maxBytes) return { ok: false, reason: 'too_large' };
  // ⑤ 读字节
  try {
    return { ok: true, bytes: await options.io.readFile(absPath) };
  } catch (err) {
    return { ok: false, reason: failureOf(err) };
  }
}

/**
 * IO 异常 → 封闭失败原因
 *
 * @param err 任意抛出物
 */
function failureOf(err: unknown): RemoteAttachmentFailure {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return 'not_found';
  if (code === 'EACCES' || code === 'EPERM') return 'denied';
  // 未知异常按拒绝对待（fail-closed）：远端读盘不做「大概是权限问题」的猜测
  return 'denied';
}

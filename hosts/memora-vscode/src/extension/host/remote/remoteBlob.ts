/**
 * blob 通道的分片工具与失败文案（纯函数 · 零 vscode / 零 IO）
 *
 * 为什么单独成模块：`remoteBridge.ts` 受 `max-lines`（1000）硬闸约束，blob 的
 * 「失败原因 → 中文」映射与「整段字节 → 多片帧」循环是**无状态纯逻辑**，
 * 外置后桥只留接线（判据单点 `remoteAttachment`，协议构造单点 `remoteBridgeProtocol`）。
 *
 * 字段与分片口径见方案 §6.9 与台账 `BLOB-CHANNEL-CONTRACT-1`。
 */

import {
  buildBlobDataFrame,
  BLOB_CHUNK_BYTES,
  type BlobDataFrame,
} from './remoteBridgeProtocol.js';
import type { RemoteAttachmentFailure, RemoteAttachmentReadResult } from './remoteAttachment.js';

/**
 * blob 失败原因 → 中文说明（与文件面同族：固定码 `forbidden`，真因放 `msg`）
 *
 * 手机直接显示这句；不新增协议错误码（封闭集合里没有「图片取不到」格）。
 */
export const BLOB_FAILURE_TEXT: Readonly<Record<RemoteAttachmentFailure, string>> = {
  bad_ref: '图片标识不合法',
  unsupported_mime: '该图片类型暂不支持',
  not_found: '图片不存在',
  too_large: '图片过大，暂不预览',
  denied: '没有读取权限',
};

/**
 * 把整段字节切成若干 `blob_data` 帧（分片循环的唯一实现）
 *
 * 单片原始 `BLOB_CHUNK_BYTES`（64KB），base64 后 <90KB，留足 1MB 帧上限余量。
 * 各片**独立** base64 编码——客户端逐片解码后拼接字节，不是把 base64 字符串相连。
 *
 * @param rid   与上行 `blob_get.rid` 同值
 * @param ref   与上行 `blob_get.ref` 同值（原样回显）
 * @param bytes 整段原始字节（空字节按 1 片空片处理）
 * @returns 按 `seq` 升序的帧列表
 */
export function chunkBlobFrames(rid: string, ref: string, bytes: Buffer): BlobDataFrame[] {
  const total = Math.max(1, Math.ceil(bytes.length / BLOB_CHUNK_BYTES));
  const frames: BlobDataFrame[] = [];
  for (let seq = 0; seq < total; seq += 1) {
    const slice = bytes.subarray(seq * BLOB_CHUNK_BYTES, (seq + 1) * BLOB_CHUNK_BYTES);
    frames.push(buildBlobDataFrame(rid, ref, seq, total, slice.toString('base64')));
  }
  return frames;
}

/**
 * `blob_get` 的接线依赖（由桥注入；本模块只编排「门 → 读 → 分片 → 审计」四个动作）
 *
 * 为什么用依赖注入而不是直接 import 桥：`remoteBridge.ts` 受 max-lines 硬闸约束，
 * 且这段编排与文件面**共用同一档位门**（`admit`）——抽出来让两条命令的接线同形，不易漏判。
 */
export interface BlobServeDeps {
  /** 档位门：放行返回不透明审计句柄，拒绝返回 undefined（且已回错误帧） */
  admit: (rid: string) => object | undefined;
  /** 读字节（undefined = 该宿主不接图片） */
  readAttachment?: (ref: string, mime: string) => Promise<RemoteAttachmentReadResult>;
  /** 下发若干已构造好的分片帧 */
  sendFrames: (frames: readonly BlobDataFrame[]) => void;
  /** 回 blob 错误帧（固定码 forbidden + msg） */
  sendError: (rid: string, message?: string) => void;
  /** 审计（security = admit 放行时返回的句柄） */
  audit: (security: object, event: 'blob_get' | 'blob_denied', detail: string) => void;
}

/**
 * 取图片字节的编排：档位门 → 宿主读字节（ref/mime/大小判据都在 `remoteAttachment`）→ 分片下发。
 *
 * @param deps  桥注入的接线依赖
 * @param frame 已解析的 `blob_get`（rid / ref / mime）
 */
export async function serveBlobGet(
  deps: BlobServeDeps,
  frame: { rid: string; ref: string; mime?: string },
): Promise<void> {
  const security = deps.admit(frame.rid);
  if (!security) return;
  if (!deps.readAttachment) {
    deps.sendError(frame.rid, '当前连接的 PC 版本不支持图片预览');
    return;
  }
  const result = await deps.readAttachment(frame.ref, frame.mime ?? '');
  if (!result.ok) {
    deps.audit(security, 'blob_denied', `blob ${frame.ref.slice(0, 12)}… (${result.reason})`);
    deps.sendError(frame.rid, BLOB_FAILURE_TEXT[result.reason]);
    return;
  }
  const frames = chunkBlobFrames(frame.rid, frame.ref, result.bytes);
  deps.sendFrames(frames);
  deps.audit(
    security,
    'blob_get',
    `${frame.ref.slice(0, 12)}… ${result.bytes.length}B / ${frames.length} 片`,
  );
}

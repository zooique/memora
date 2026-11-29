/**
 * 手机发图的落盘适配（`ingestRemoteImages` 端口的唯一实现）
 *
 * ## 为什么单独成模块（不塞进 remoteBridgeHost）
 * `remoteBridgeHost.ts` 是适配装配层（sid / 投影 / 身份 / 审批），把字节校验与写盘塞进去
 * 会同时踩「职责边界」与「可机测」两条线。本模块**零 vscode 依赖**（只用 `node:*` +
 * `imageIngest` 纯函数），可在 vitest 里用真临时目录完整机测。
 *
 * ## 复用的真值链（禁另起第二套）
 * - 字节解码 / base64 往返 / magic 嗅探 / 声明一致 / 尺寸 / 写盘 / sha256 复算：
 *   全部走 `imageIngest.ingestImage`——webview 粘贴、拖入、手机发图**同一条落盘真值链**；
 * - 文件名 → 扩展名映射：`projectDataDir.resolveAttachmentFilePath`（同一目录同一公式）；
 * - 缓存预热：`ImageCache.preload`（新会话首发不丢图，断点A 同一判据）。
 *
 * ## 与 webview 路径的三处刻意差异
 * 1. **没有 chip 状态机** ⇒ `post` 回执不发给任何 webview，只由本模块闭包收集；
 * 2. **没有 `toWebviewUri`** ⇒ `asWebviewUri` 地址在手机 origin 必 404（`remoteSnapshotTrim`
 *    已整键剥离 `attachmentUris`），传了就是假预览；
 * 3. **失败不造假** ⇒ rejected / failed 的图丢弃、正文照发，日志如实记一条；不把手机
 *    提案值当 `ImageRef` 塞进 `input.attachments`（协议 `input.attachments` 字段注释明令禁止）。
 */
import { createHash } from 'node:crypto';
import type { ImageRef } from '@zooique/memora';
import type { WebviewToExtensionMessage } from '../../../shared/protocol.js';
import { identityTranslate } from '../../../shared/l10nTranslate.js';
import { ingestImage } from '../imageIngest.js';
import type { ImageCache } from '../imageCache.js';
import type { RemoteImageProposal } from './remoteCommandRouter.js';

/** `image_ingest` 上行载荷（协议联合取型，禁手写第二份字段表） */
type ImageIngestMessage = Extract<WebviewToExtensionMessage, { type: 'image_ingest' }>;

/** 落盘适配依赖（窄接口，便于机测时注入假缓存） */
export interface RemoteImageIngestDeps {
  /** 工作区根（绝对路径；目录推导仍归 projectDataDir 单点） */
  workspacePath: string;
  /** 图片字节缓存（写盘后预热；不传 = 新会话首发可能丢图，调用方应始终传） */
  imageCache?: Pick<ImageCache, 'preload'>;
  /** 日志口（失败如实记；不抛给桥，不打断正文发送） */
  log?: (message: string) => void;
}

/**
 * 把手机图片提案逐张落盘，返回真 `ImageRef[]`
 *
 * 顺序与提案一致（位次即语义，与 `readAnswers` 同纪律）；任一张拒收即跳过该张，
 * 其余照常落盘——「一张坏图拖垮整条消息」比「少一张图」更伤。
 */
export async function ingestRemoteImages(
  proposals: readonly RemoteImageProposal[],
  deps: RemoteImageIngestDeps,
): Promise<ImageRef[]> {
  const refs: ImageRef[] = [];
  for (const proposal of proposals) {
    // 手机侧 sha256 是空声明位（真值由宿主复算）；这里按同一份字节算真摘要填回 msg，
    // 保持「提案与回执同键」的 webview 纪律，绝不拿手机值当真相。
    let sha256: string;
    try {
      sha256 = createHash('sha256').update(Buffer.from(proposal.base64, 'base64')).digest('hex');
    } catch {
      deps.log?.('[REMOTE-IMAGE] 图片摘要计算失败，已跳过该张');
      continue;
    }
    const msg: ImageIngestMessage = {
      type: 'image_ingest',
      base64: proposal.base64,
      name: proposal.name,
      mime: proposal.mime,
      width: proposal.width,
      height: proposal.height,
      sha256,
    };

    // post 闭包只收 ok 回执的真 ref；手机没有 chip，rejected/failed 不构造假帧。
    let landed: ImageRef | undefined;
    await ingestImage(
      deps.workspacePath,
      msg,
      (result) => {
        if (result.type === 'image_ingest_result' && result.status === 'ok' && result.ref) {
          landed = result.ref;
        } else if (result.type === 'image_ingest_result') {
          deps.log?.(
            `[REMOTE-IMAGE] 图片落盘${result.status === 'rejected' ? '拒收' : '失败'}: ${
              result.reason ?? '未知原因'
            }`,
          );
        }
      },
      undefined, // 不传 toWebviewUri：手机 origin 加载不了 PC 的 asWebviewUri
      deps.imageCache ? (ref) => deps.imageCache!.preload(ref, deps.workspacePath) : undefined,
      identityTranslate,
    );
    if (landed) refs.push(landed);
  }
  return refs;
}

/**
 * 手机上行图片提案的形状解析（`send.p.images` 的桥层入口）
 *
 * 为什么外置：`remoteBridge.ts` 已顶 `max-lines` 上限，而这段判据与桥实例无关
 * （纯函数、零 IO），外置后既能机测又不挤压桥的接线余额。
 *
 * 边界：**只校验形状，不复算真值**——sha / mime / 尺寸的真相在宿主 `ingestImage`，
 * 这里信任 proposal 只用于判断「拼帧是否合法」，绝不把它当 `ImageRef` 使用。
 */
import { MAX_IMAGES_PER_TURN } from '../../../shared/imageTurnLimits.js';
import type { RemoteImageProposal } from './remoteCommandRouter.js';

/**
 * 从 `send` 载荷取图片提案（可选扩张字段）
 *
 * 返回 `undefined` = 无图（旧帧兼容）；写了 `images` 但形状坏（含张数超限）
 * ⇒ 由调用方判 `malformed`，不静默当成「没发图」。
 *
 * @param payload 上行命令的 `p` 载荷（未信任的任意 JSON）
 * @returns 形状合法的提案数组或 `undefined`
 */
export function readImageProposals(payload: unknown): readonly RemoteImageProposal[] | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const raw = (payload as { images?: unknown }).images;
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  // 张数边界：上限取输入链同一真源；超出属协议违约（手机侧已预裁），不静默丢图
  if (raw.length > MAX_IMAGES_PER_TURN) return undefined;
  const out: RemoteImageProposal[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) return undefined;
    const p = item as Record<string, unknown>;
    if (
      typeof p.base64 !== 'string' ||
      p.base64.length === 0 ||
      typeof p.mime !== 'string' ||
      p.mime.length === 0 ||
      typeof p.name !== 'string' ||
      typeof p.width !== 'number' ||
      !Number.isFinite(p.width) ||
      p.width <= 0 ||
      typeof p.height !== 'number' ||
      !Number.isFinite(p.height) ||
      p.height <= 0 ||
      typeof p.sha256 !== 'string'
    ) {
      return undefined;
    }
    out.push({
      base64: p.base64,
      mime: p.mime,
      name: p.name,
      width: p.width,
      height: p.height,
      sha256: p.sha256,
    });
  }
  return out;
}

/** 载荷里是否显式带了 `images` 键（区分「无此键」与「写了但写坏」） */
export function isImagesKeyPresent(payload: unknown): boolean {
  return typeof payload === 'object' && payload !== null && 'images' in payload;
}

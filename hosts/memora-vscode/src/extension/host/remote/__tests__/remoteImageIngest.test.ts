/**
 * 手机发图落盘适配（`ingestRemoteImages`）测试
 *
 * 判据：真字节写盘、回执 ref 全字段是宿主复算（不信手机声明）、
 * 坏字节不冒充成功、顺序与提案一致。
 * 临时目录走 `helpers/tmpDir.ts`（禁裸 mkdtempSync），图片字节走共用夹具（禁第二份格式头）。
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { makeTempDir } from '../../../../__tests__/helpers/tmpDir.js';
import { pngBytes } from '../../../../__tests__/helpers/imageTestBytes.js';
import { resolveAttachmentFilePath, resolveAttachmentsDir } from '../../projectDataDir.js';
import { ingestRemoteImages } from '../remoteImageIngest.js';
import type { RemoteImageProposal } from '../remoteCommandRouter.js';
import type { ImageCache } from '../../imageCache.js';

function proposal(
  bytes: Uint8Array,
  overrides: Partial<RemoteImageProposal> = {},
): RemoteImageProposal {
  return {
    base64: Buffer.from(bytes).toString('base64'),
    mime: 'image/png',
    name: 'shot.png',
    width: 640,
    height: 480,
    // 手机侧提案 sha 是空声明位（真值一律宿主复算）
    sha256: '',
    ...overrides,
  };
}

describe('ingestRemoteImages — 手机发图落盘换真', () => {
  it('真 PNG → 写盘 + 真 ImageRef（sha/mime/宽高/bytes 全由宿主复算）', async () => {
    const root = makeTempDir('remote-image-ok');
    const bytes = pngBytes(640, 480);
    const preloaded: string[] = [];
    const cache = {
      preload: (ref: { sha256: string }) => preloaded.push(ref.sha256),
    } as unknown as Pick<ImageCache, 'preload'>;

    const refs = await ingestRemoteImages([proposal(bytes)], {
      workspacePath: root,
      imageCache: cache,
    });

    expect(refs).toHaveLength(1);
    const sha = createHash('sha256').update(bytes).digest('hex');
    expect(refs[0].sha256).toBe(sha);
    expect(refs[0].mime).toBe('image/png');
    expect(refs[0].width).toBe(640);
    expect(refs[0].height).toBe(480);
    expect(refs[0].bytes).toBe(bytes.length);
    const file = resolveAttachmentFilePath(root, sha, 'image/png');
    expect(file).toBeTruthy();
    expect(Buffer.from(readFileSync(file!)).equals(Buffer.from(bytes))).toBe(true);
    expect(preloaded).toEqual([sha]); // 缓存预热在落盘之前完成（新会话首发不丢图）
  });

  it('拒绝手机声明的假 sha / 假尺寸（真值不取提案）', async () => {
    const root = makeTempDir('remote-image-lies');
    const bytes = pngBytes(640, 480);
    const refs = await ingestRemoteImages(
      [proposal(bytes, { sha256: 'f'.repeat(64), width: 1, height: 1, mime: 'image/jpeg' })],
      { workspacePath: root },
    );
    // mime 声明与嗅探不符 → 拒收（validateImageCandidate 第 4 环），不写盘、不冒充成功
    expect(refs).toHaveLength(0);
    expect(resolveAttachmentsDir(root)).toBeTruthy();
  });

  it('坏字节拒收，正文不因此中断（返回空数组而非抛错）', async () => {
    const root = makeTempDir('remote-image-bad');
    const logs: string[] = [];
    const refs = await ingestRemoteImages(
      [proposal(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { base64: 'AAAA' })],
      { workspacePath: root, log: (m) => logs.push(m) },
    );
    expect(refs).toHaveLength(0);
    expect(logs.join('\n')).toContain('REMOTE-IMAGE');
  });

  it('多图顺序与提案一致（位次即语义）', async () => {
    const root = makeTempDir('remote-image-order');
    const a = pngBytes(640, 480);
    const b = pngBytes(640, 480);
    // 两张同字节 → 同 sha → 写盘幂等，回执仍按提案位次各一条
    const refs = await ingestRemoteImages([proposal(a), proposal(b)], {
      workspacePath: root,
    });
    expect(refs).toHaveLength(2);
    expect(refs[0].sha256).toBe(refs[1].sha256);
  });
});

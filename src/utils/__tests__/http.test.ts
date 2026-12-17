/**
 * `readBoundedBody` 直接用例（此前只有间接覆盖：web-search / web-fetch 的 provider 测试里
 * 借 mock Response 顺带跑过，函数本身的「读到上限即停 + 取消 body + 字节边界」从未被断言）。
 *
 * 为什么值得单独钉：它是两个 provider 的**唯一正文读取口**（`fetchWebSearchProvider` 与
 * `fetchWebFetchProvider` 共用，防整段缓冲打爆内存），回归一旦只改调用方不改这里，
 * 间接用例仍会绿——典型「下游正确、上游失守」的假绿形态。
 */
import { describe, expect, it } from 'vitest';
import { readBoundedBody } from '@/utils/http.js';

/** 造一个按块吐字节的流式 Response，并记录 cancel 是否被调用 */
function streamingResponse(chunks: Uint8Array[]): { response: Response; cancelled: string[] } {
  const cancelled: string[] = [];
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[index];
      if (next) {
        controller.enqueue(next);
        index += 1;
        return;
      }
      controller.close();
    },
    cancel(reason) {
      cancelled.push(String(reason));
    },
  });
  return { response: new Response(stream), cancelled };
}

const chunk = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf8'));

describe('readBoundedBody：有界正文读取', () => {
  it('未超限：多块正文完整拼接，且不取消 body', async () => {
    const { response, cancelled } = streamingResponse([chunk('abc'), chunk('def'), chunk('é中')]);
    const text = await readBoundedBody(response, 1024);
    expect(text).toBe('abcdefé中');
    expect(cancelled).toEqual([]);
  });

  it('超限：读到恰好 maxBytes 字节即停，并取消剩余 body（不整段缓冲）', async () => {
    // 每块 40 字节、共 120 字节，预算 100 ⇒ 只读 40+40+20
    const { response, cancelled } = streamingResponse([
      chunk('a'.repeat(40)),
      chunk('a'.repeat(40)),
      chunk('a'.repeat(40)),
    ]);
    const text = await readBoundedBody(response, 100);
    expect(Buffer.byteLength(text, 'utf8')).toBe(100);
    expect(text).toBe('a'.repeat(100));
    expect(cancelled.length).toBe(1);
    expect(cancelled[0]).toContain('exceeds');
  });

  it('超限截断落在多字节码点中间时，退到完整序列边界，不留 U+FFFD 乱码尾巴', async () => {
    // '中' = 3 字节；预算 16 ⇒ 前 15 字节是 5 个完整「中」，第 16 字节是半个码点
    const { response } = streamingResponse([chunk('中'.repeat(10))]);
    const text = await readBoundedBody(response, 16);
    expect(text).toBe('中'.repeat(5));
    expect(text).not.toContain('\uFFFD');
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(16);
  });

  it('无 body（非流式响应）：回退 text() 并按预算截断', async () => {
    const fake = {
      body: null,
      text: async (): Promise<string> => 'x'.repeat(500),
    } as unknown as Response;
    const text = await readBoundedBody(fake, 10);
    expect(text).toBe('x'.repeat(10));
  });
});

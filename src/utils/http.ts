/**
 * HTTP 网络工具：浏览器 User-Agent 常量 + 带超时、有界正文读取的 fetch。
 * web-search / web-fetch 默认实现共享，避免同语义逻辑双处维护（SSOT 下沉）。
 */
/** 通用浏览器 User-Agent（避免被目标站当作爬虫拒绝） */
export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export interface FetchDeadline {
  response: Response;
  /** 正文读取完毕后清理超时与外部信号监听 */
  dispose: () => void;
}

/**
 * 带正文 deadline 的 fetch：内部超时覆盖响应头与 body，调用方读完后必须 dispose。
 * 外部 signal 与内部控制器联动；获取响应失败时清理内部控制器与定时器。
 */
export async function fetchWithDeadline(
  url: string,
  timeoutMs: number,
  userAgent?: string,
  signal?: AbortSignal,
): Promise<FetchDeadline> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = (): void => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  const dispose = (): void => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  };
  try {
    const response = await fetch(url, {
      headers: userAgent ? { 'User-Agent': userAgent } : undefined,
      signal: controller.signal,
    });
    return { response, dispose };
  } catch (err) {
    dispose();
    throw err;
  }
}

/**
 * 读取最多 maxBytes 的响应正文；超限立即取消 body 并截断，避免 response.text() 全量缓冲。
 * 无 body 的测试/非流式响应回退 text()，调用方仍应传入足够小的可信响应。
 */
export async function readBoundedBody(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return (await response.text()).slice(0, maxBytes);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      chunks.push(value.subarray(0, remaining));
      total += Math.min(value.byteLength, remaining);
      if (value.byteLength > remaining) {
        exceeded = true;
        break;
      }
    }
    if (total >= maxBytes) exceeded = true;
    if (exceeded)
      await reader.cancel('response body exceeds configured limit').catch(() => undefined);
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
  } finally {
    reader.releaseLock();
  }
}

/**
 * HTTP 网络工具：浏览器 User-Agent 常量 + 带超时、有界正文读取的 fetch。
 * web-search / web-fetch 默认实现共享，避免同语义逻辑双处维护（SSOT 下沉）。
 */
import { resolveHostFetch } from '@/utils/hostFetch.js';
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
  /** 重定向策略；默认 follow。默认抓取器传 manual 自行逐跳复核目标地址（WEB-FETCH-SSRF-1） */
  redirect: 'follow' | 'error' | 'manual' = 'follow',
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
    // 同 LLM 出站链路：不用宿主代理补丁版 fetch（实测会永久挂住且 AbortSignal 不生效），
    // 见 `resolveHostFetch` / ADR-048
    const response = await resolveHostFetch()(url, {
      headers: userAgent ? { 'User-Agent': userAgent } : undefined,
      signal: controller.signal,
      redirect,
    });
    return { response, dispose };
  } catch (err) {
    dispose();
    throw err;
  }
}

/**
 * 去掉被字节预算切断的**半个 UTF-8 序列**：节约的预算可能落在码点中间，直接 decode 会把
 * 尾字节变成 U+FFFD（乱码尾巴）。预算本就是字节语义，截断处退到完整序列边界即可——
 * 只影响「超限截断」这一路，未超限的正文原样返回。
 */
function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  const MIN_LEAD = 0xc0;
  for (let back = 1; back <= 3 && back <= buf.length; back += 1) {
    const byte = buf[buf.length - back] as number;
    if ((byte & 0xc0) === 0x80) continue; // 续字节：继续往前找起点
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= MIN_LEAD ? 2 : 1;
    return need > back ? buf.subarray(0, buf.length - back) : buf;
  }
  return buf;
}

/**
 * 读取最多 maxBytes 的响应正文；超限立即取消 body 并截断，避免 response.text() 全量缓冲。
 * 无 body 的测试/非流式响应回退 text()，调用方仍应传入足够小的可信响应。
 *
 * 流式分支的预算量纲是**字节**：超限时退到最后一个完整 UTF-8 序列，产物不会带 U+FFFD 乱码尾巴。
 * ⚠️ 无 body 的回退分支不走这套护栏：`response.text()` 已全量缓冲，`slice(0, maxBytes)` 按
 * UTF-16 码元截断且不退让代理对边界——调用方须保证该分支的响应足够小且可信（见上句）。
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
    const buf = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
    return (exceeded ? trimIncompleteUtf8Tail(buf) : buf).toString('utf8');
  } finally {
    reader.releaseLock();
  }
}

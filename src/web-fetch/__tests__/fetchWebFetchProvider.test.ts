/**
 * FetchWebFetchProvider 单元测试
 *
 * 覆盖 FetchWebFetchProvider 类：
 *   - fetch() 通过 mock fetch 验证 HTML 解析逻辑（去 script/style/head + 去标签 + 实体解码）
 *   - <title> 标题提取
 *   - HTTP 错误处理（4xx/5xx）
 *   - maxChars 截断
 *   - 网络错误降级（抛出异常，由 safeFetch 上层降级）
 *   - 地址策略（WEB-FETCH-SSRF-1）：本机/内网地址不发请求直接拒；重定向逐跳复核；
 *     公网重定向正常跟随；重定向次数上限
 *
 * 地址说明：测试统一用公网 IP 字面量（93.184.216.34）作为请求目标，跳过真实 DNS，
 * 保证单测离线可跑；域名解析规则由 fetchAddressPolicy.test.ts 注入假解析器覆盖。
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { FetchWebFetchProvider } from '@/web-fetch/fetchWebFetchProvider.js';

const PUBLIC_URL = 'https://93.184.216.34/page';

/** 模拟一个典型网页 HTML（含 title / script / style / 实体字符 / 多空白） */
const MOCK_PAGE_HTML = `<!DOCTYPE html>
<html>
<head>
  <title>示例页面 &amp; 标题</title>
  <style>.main { color: red; }</style>
  <script>const hidden = '不应出现';</script>
</head>
<body>
  <h1> 欢迎 </h1>
  <p>这是第一段&nbsp;&nbsp;内容，含 &lt;标签&gt; 与 &quot;引号&quot;。</p>
  <div>尾部<div>段落</div></div>
</body>
</html>`;

/** 将 vi mock 断言为 fetch 类型（赋值 globalThis.fetch 用，兼容不同 tsconfig 下的 vi.fn 推断） */
function asFetch(mock: unknown): typeof globalThis.fetch {
  return mock as typeof globalThis.fetch;
}

/** 构造 HTTP 200 + HTML 的响应对象 */
function htmlResponse(
  html: string,
  overrides: Partial<{ url: string; headers: Record<string, string> }> = {},
): {
  ok: boolean;
  status: number;
  statusText: string;
  url: string;
  headers: { get: (k: string) => string | null };
  text: () => Promise<string>;
} {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    // 缺省不伪造 response.url：真实 Response.url 为空或当前请求地址，由 provider 回退到 currentUrl
    url: overrides.url ?? '',
    headers: { get: (k: string) => overrides.headers?.[k] ?? null },
    text: () => Promise.resolve(html),
  };
}

/** 真实 Response 形态的重定向响应（302 + Location） */
function redirectResponse(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

describe('FetchWebFetchProvider', () => {
  let provider: FetchWebFetchProvider;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    provider = new FetchWebFetchProvider();
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('应解析 HTML 为纯文本（去 script/style/head/标签 + 解实体 + 压缩空白）', async () => {
    globalThis.fetch = asFetch(vi.fn().mockResolvedValue(htmlResponse(MOCK_PAGE_HTML)));
    const page = await provider.fetch(PUBLIC_URL);
    expect(page.content).toContain('欢迎');
    expect(page.content).toContain('这是第一段 内容');
    expect(page.content).toContain('<标签>');
    expect(page.content).toContain('"引号"');
    // script/style/head 内容必须剔除
    expect(page.content).not.toContain('hidden');
    expect(page.content).not.toContain('.main');
  });

  it('应提取 <title> 并解码实体', async () => {
    globalThis.fetch = asFetch(vi.fn().mockResolvedValue(htmlResponse(MOCK_PAGE_HTML)));
    const page = await provider.fetch(PUBLIC_URL);
    expect(page.title).toBe('示例页面 & 标题');
  });

  it('应返回最终响应 URL 与 content-type', async () => {
    globalThis.fetch = asFetch(
      vi.fn().mockResolvedValue(
        htmlResponse(MOCK_PAGE_HTML, {
          url: 'https://example.com/final',
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      ),
    );
    const page = await provider.fetch(PUBLIC_URL);
    expect(page.url).toBe('https://example.com/final');
    expect(page.contentType).toContain('text/html');
  });

  it('HTTP 非 2xx 应抛出异常（由 safeFetch 上层降级）', async () => {
    globalThis.fetch = asFetch(
      vi.fn().mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' }),
    );
    await expect(provider.fetch(PUBLIC_URL)).rejects.toThrow('404');
  });

  it('maxChars 应截断正文', async () => {
    globalThis.fetch = asFetch(vi.fn().mockResolvedValue(htmlResponse(MOCK_PAGE_HTML)));
    const page = await provider.fetch(PUBLIC_URL, { maxChars: 6 });
    // 截断后长度 <= 6（截断符 … 计入）
    expect(page.content.length).toBeLessThanOrEqual(7);
    expect(page.content).toContain('…');
  });

  it('流式响应超过原始字节上限时取消读取，不全量缓冲', async () => {
    let cancelled = false;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new TextEncoder().encode('x'.repeat(64 * 1024)));
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = asFetch(
      vi
        .fn()
        .mockResolvedValue(
          new Response(stream, { status: 200, headers: { 'content-type': 'text/html' } }),
        ),
    );

    const page = await provider.fetch(PUBLIC_URL);

    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(10);
    expect(page.content.length).toBeLessThanOrEqual(8_001);
  });

  it('网络异常应向上抛出（由 safeFetch 上层降级）', async () => {
    globalThis.fetch = asFetch(vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    await expect(provider.fetch(PUBLIC_URL)).rejects.toThrow('ECONNREFUSED');
  });

  it('空正文页面应返回空 content', async () => {
    globalThis.fetch = asFetch(
      vi.fn().mockResolvedValue(htmlResponse('<html><body></body></html>')),
    );
    const page = await provider.fetch(PUBLIC_URL);
    expect(page.content).toBe('');
  });

  // ─── 地址策略（WEB-FETCH-SSRF-1） ─────────────────────────────────────────
  it('本机/内网目标应在发请求前被拒（fetch 零调用）', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = asFetch(fetchMock);
    await expect(provider.fetch('http://127.0.0.1:8080/admin')).rejects.toThrow(
      /目标地址不允许抓取/,
    );
    await expect(provider.fetch('http://169.254.169.254/latest/meta-data')).rejects.toThrow(
      /目标地址不允许抓取/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('重定向指向内网时拒绝跟随（只请求首跳，内网目标零请求）', async () => {
    const fetchMock = vi.fn().mockResolvedValue(redirectResponse('http://127.0.0.1:8080/internal'));
    globalThis.fetch = asFetch(fetchMock);
    await expect(provider.fetch('https://93.184.216.34/start')).rejects.toThrow(
      /目标地址不允许抓取/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('公网重定向逐跳复核后正常跟随，并使用 manual 模式', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse('https://93.184.216.34/final'))
      .mockResolvedValueOnce(htmlResponse(MOCK_PAGE_HTML));
    globalThis.fetch = asFetch(fetchMock);
    const page = await provider.fetch('https://93.184.216.34/start');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[0]![1] as RequestInit).redirect).toBe('manual');
    expect((fetchMock.mock.calls[1]![1] as RequestInit).redirect).toBe('manual');
    expect(page.url).toBe('https://93.184.216.34/final');
    expect(page.title).toBe('示例页面 & 标题');
  });

  it('相对路径 Location 按当前 URL 解析并复核', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse('/next'))
      .mockResolvedValueOnce(htmlResponse(MOCK_PAGE_HTML));
    globalThis.fetch = asFetch(fetchMock);
    const page = await provider.fetch('https://93.184.216.34/start');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![0]).toBe('https://93.184.216.34/next');
    expect(page.url).toBe('https://93.184.216.34/next');
  });

  it('重定向次数超过上限应报错（不无限跟随）', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => redirectResponse('/again'));
    globalThis.fetch = asFetch(fetchMock);
    await expect(provider.fetch('https://93.184.216.34/loop')).rejects.toThrow(
      /重定向次数过多（超过 5 次）/,
    );
    // 首跳 + 最多 5 次跟随 = 6 次请求，第 7 个重定向不再发请求
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
});

/**
 * FetchWebSearchProvider 单元测试
 *
 * 覆盖 FetchWebSearchProvider 类：
 *   - 多后端降级链：Bing 优先，DuckDuckGo 降级
 *   - search() 通过 mock fetch 验证 HTML 解析逻辑（Bing + DuckDuckGo 两种格式）
 *   - HTTP 错误处理（4xx/5xx）
 *   - limit 参数传递
 *   - 空结果处理
 *   - 网络错误降级
 *   - URL 构造格式
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  FetchWebSearchProvider,
  buildSearchEndpoints,
} from '@/web-search/fetchWebSearchProvider.js';
import type { SearchEndpoint } from '@/web-search/types.js';

/** 模拟 DuckDuckGo HTML 响应（含两个搜索结果） */
const MOCK_DDG_HTML = `<!DOCTYPE html>
<html>
<body>
  <div class="results">
    <div class="result">
      <a class="result__a" href="https://example.com/1">测试结果标题一</a>
      <a class="result__snippet">这是第一个搜索结果的摘要描述</a>
    </div>
    <div class="result">
      <a class="result__a" href="https://example.com/2">测试结果标题二</a>
      <a class="result__snippet">这是第二个搜索结果的摘要描述</a>
    </div>
  </div>
</body>
</html>`;

/** 模拟 Bing HTML 响应（含两个搜索结果） */
const MOCK_BING_HTML = `<!DOCTYPE html>
<html>
<body>
  <ol>
    <li class="b_algo">
      <h2><a href="https://bing-example.com/1">Bing 标题一</a></h2>
      <p class="b_lineclamp2">Bing 摘要一</p>
    </li>
    <li class="b_algo">
      <h2><a href="https://bing-example.com/2">Bing 标题二</a></h2>
      <p class="b_lineclamp4">Bing 摘要二</p>
    </li>
  </ol>
</body>
</html>`;

/** 模拟空结果 HTML（Bing/DDG 均无命中） */
const MOCK_EMPTY_HTML = '<!DOCTYPE html><html><body><div class="results"></div></body></html>';

/** 模拟 DuckDuckGo 跳转链接格式 */
const MOCK_DDG_REDIRECT_HTML = `<!DOCTYPE html>
<html>
<body>
  <div class="result">
    <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fredirected">重定向标题</a>
    <a class="result__snippet">重定向摘要</a>
  </div>
</body>
</html>`;

/** 模拟 DuckDuckGo 跳转链接的绝对地址形式（DDG 可能返回 https:// 前缀而非协议相对） */
const MOCK_DDG_ABSOLUTE_REDIRECT_HTML = `<!DOCTYPE html>
<html>
<body>
  <div class="result">
    <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fabsolute">绝对地址标题</a>
    <a class="result__snippet">绝对地址摘要</a>
  </div>
</body>
</html>`;

/** 按 URL 分发的 fetch mock：Bing 返回 bingResponse，DuckDuckGo 返回 ddgResponse */
function createUrlDispatchFetch(
  bingResponse: () => Promise<{
    ok: boolean;
    status?: number;
    statusText?: string;
    text?: () => Promise<string>;
  }>,
  ddgResponse: () => Promise<{
    ok: boolean;
    status?: number;
    statusText?: string;
    text?: () => Promise<string>;
  }>,
): ReturnType<typeof vi.fn> {
  return vi.fn().mockImplementation((url: string) => {
    if (url.includes('bing.com/search')) return bingResponse();
    return ddgResponse();
  });
}

/** 将 vi mock 断言为 fetch 类型（赋值 globalThis.fetch 用，兼容不同 tsconfig 下的 vi.fn 推断） */
function asFetch(mock: unknown): typeof globalThis.fetch {
  return mock as typeof globalThis.fetch;
}

/** 构造 HTTP 200 + HTML 的响应对象 */
function htmlResponse(html: string): Promise<{ ok: boolean; text: () => Promise<string> }> {
  return Promise.resolve({ ok: true, text: () => Promise.resolve(html) });
}

describe('FetchWebSearchProvider', () => {
  let provider: FetchWebSearchProvider;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    provider = new FetchWebSearchProvider();
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('Bing 解析（首选端点）', () => {
    it('Bing 可达时应直接返回 Bing 结果（不降级）', async () => {
      const fetchMock = createUrlDispatchFetch(
        () => htmlResponse(MOCK_BING_HTML),
        () => htmlResponse(MOCK_EMPTY_HTML),
      );
      globalThis.fetch = asFetch(fetchMock);

      const results = await provider.search('测试查询');

      expect(results).toHaveLength(2);
      expect(results[0]!.title).toBe('Bing 标题一');
      expect(results[0]!.url).toBe('https://bing-example.com/1');
      expect(results[0]!.snippet).toBe('Bing 摘要一');
      expect(results[1]!.title).toBe('Bing 标题二');
      expect(results[1]!.snippet).toBe('Bing 摘要二');
      // 只请求了 Bing，未触发 DDG 降级
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]![0]).toContain('bing.com/search?q=');
    });

    it('Bing HTML 实体应解码（&amp; → &）', async () => {
      const html =
        '<li class="b_algo"><h2><a href="https://x.com/a&amp;b=1">标题</a></h2>' +
        '<p class="b_lineclamp2">摘要</p></li>';
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => htmlResponse(html),
          () => htmlResponse(MOCK_EMPTY_HTML),
        ),
      );

      const results = await provider.search('测试');

      expect(results[0]!.url).toBe('https://x.com/a&b=1');
    });

    it('Bing 错位防护：结果块之外的 b_lineclamp 不得贴到结果标题上（块内配对）', async () => {
      // 缺陷形态（SEARCH-QUALITY-1 P2-2）：旧实现全文收集 titles[]/snippets[] 两个数组
      // 按 index 配对，结果块之外的干扰摘要（推荐位/广告位/侧栏）会把模块摘要贴到
      // 下一个结果标题上——LLM 读到「标题二 + 干扰摘要」的错位组合（搜不准的解析层根因）。
      // 构造：结果块一与结果块二之间放一个块外干扰 b_lineclamp。
      const html =
        '<html><body>' +
        '<li class="b_algo"><h2><a href="https://x.com/1">标题一</a></h2>' +
        '<p class="b_lineclamp2">摘要一</p></li>' +
        '<div class="b_ans"><p class="b_lineclamp4">干扰摘要（不属于任何结果）</p></div>' +
        '<li class="b_algo"><h2><a href="https://x.com/2">标题二</a></h2>' +
        '<p class="b_lineclamp3">摘要二</p></li>' +
        '</body></html>';
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => htmlResponse(html),
          () => htmlResponse(MOCK_EMPTY_HTML),
        ),
      );

      const results = await provider.search('测试');

      expect(results).toHaveLength(2);
      // 块内配对：每条结果的摘要必须取自同一结果块（旧 index 配对会把「干扰摘要」贴给标题二）
      expect(results[0]).toMatchObject({ title: '标题一', snippet: '摘要一' });
      expect(results[1]).toMatchObject({ title: '标题二', snippet: '摘要二' });
    });
  });

  describe('DuckDuckGo 降级解析', () => {
    it('Bing 无结果时应降级 DuckDuckGo 并解析', async () => {
      const fetchMock = createUrlDispatchFetch(
        () => htmlResponse(MOCK_EMPTY_HTML),
        () => htmlResponse(MOCK_DDG_HTML),
      );
      globalThis.fetch = asFetch(fetchMock);

      const results = await provider.search('测试查询');

      expect(results).toHaveLength(2);
      expect(results[0]!.title).toBe('测试结果标题一');
      expect(results[0]!.url).toBe('https://example.com/1');
      expect(results[0]!.snippet).toBe('这是第一个搜索结果的摘要描述');
      // Bing 空结果 → 降级 DDG（两次请求）
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('Bing 网络失败时应降级 DuckDuckGo', async () => {
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (url.includes('bing.com/search')) return Promise.reject(new Error('ENOTFOUND bing'));
        return htmlResponse(MOCK_DDG_HTML);
      }) as unknown as typeof globalThis.fetch;
      globalThis.fetch = asFetch(fetchMock);

      const results = await provider.search('测试');

      expect(results).toHaveLength(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('应解码 DuckDuckGo 跳转链接为原始 URL', async () => {
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => htmlResponse(MOCK_EMPTY_HTML),
          () => htmlResponse(MOCK_DDG_REDIRECT_HTML),
        ),
      );

      const results = await provider.search('测试');

      expect(results).toHaveLength(1);
      expect(results[0]!.url).toBe('https://example.com/redirected');
    });

    it('DDG 错位防护：缺摘要的结果不得吞掉后一条摘要（块内配对）', async () => {
      // 缺陷形态（与 Bing 侧 SEARCH-QUALITY-1 P2-2 同型）：旧实现全文收 titles[] 与
      // snippets[] 两个数组再按 index 配对，而 snippets 只收**非空**摘要 ⇒ 中间某条缺
      // result__snippet 时，其后所有摘要整体前移一位，产出「标题二 + 摘要一」错位组合。
      // 构造：三条结果，中间一条只有 result__a、无 result__snippet（纯链接结果常见形态）。
      const html =
        '<html><body><div class="results">' +
        '<div class="result"><a class="result__a" href="https://x.com/1">标题一</a>' +
        '<a class="result__snippet">摘要一</a></div>' +
        '<div class="result"><a class="result__a" href="https://x.com/2">标题二</a></div>' +
        '<div class="result"><a class="result__a" href="https://x.com/3">标题三</a>' +
        '<a class="result__snippet">摘要三</a></div>' +
        '</div></body></html>';
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => htmlResponse(MOCK_EMPTY_HTML),
          () => htmlResponse(html),
        ),
      );

      const results = await provider.search('测试');

      // 块内配对：缺摘要的那条是空串，不得借用相邻块的摘要
      expect(results).toHaveLength(3);
      expect(results[0]).toMatchObject({ title: '标题一', snippet: '摘要一' });
      expect(results[1]).toMatchObject({ title: '标题二', snippet: '' });
      expect(results[2]).toMatchObject({ title: '标题三', snippet: '摘要三' });
    });

    it('DDG 真实结果容器（嵌套 div + rel/target 属性）应块内成对提取', async () => {
      // 夹具是简化的 `<div class="result">`，真实 html.duckduckgo.com 的结果容器长这样：
      // 容器 class 是一串（含 web-result），内部还有 links_main / result__extras /
      // result__extras__url 三层嵌套 div，锚点上夹着 rel 与 target。
      // 本条守两件事：① 块边界必须取「下一个容器起点」，用 `</div>` 闭合会在
      // result__extras 处截断、摘要落到块外（等于没修）；② 取 href 不得假设它紧跟 class。
      const html =
        '<html><body><div class="results">' +
        '<div class="result results_links results_links_deep web-result ">' +
        '<div class="links_main links_deep result__body">' +
        '<h2 class="result__title">' +
        '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Freal.example%2Fa">真实标题一</a>' +
        '</h2>' +
        '<div class="result__extras"><div class="result__extras__url">real.example</div></div>' +
        '<a class="result__snippet" href="https://real.example/a" target="_blank">真实摘要一</a>' +
        '</div></div></div></body></html>';
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => htmlResponse(MOCK_EMPTY_HTML),
          () => htmlResponse(html),
        ),
      );

      const results = await provider.search('测试');

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        title: '真实标题一',
        url: 'https://real.example/a',
        snippet: '真实摘要一',
      });
    });

    it('绝对地址形式的 DDG 跳转链接应剥净前缀（不产生 https:https:// 畸形 URL）', async () => {
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => htmlResponse(MOCK_EMPTY_HTML),
          () => htmlResponse(MOCK_DDG_ABSOLUTE_REDIRECT_HTML),
        ),
      );

      const results = await provider.search('测试');

      expect(results).toHaveLength(1);
      expect(results[0]!.url).toBe('https://example.com/absolute');
    });

    it('畸形 uddg 百分号序列：单条坏链不得毁整页（退回原串，其余结果照常）', async () => {
      // 缺陷形态（K4-OBS-1 ⑤）：`decodeURIComponent` 在解析器内部裸抛，`URIError` 冒到
      // `search` 的外层 catch ⇒ 整个端点被判失败，同页其余命中一起消失（若另有端点已
      // 走完，则最终落在空数组 = 模型看到「未找到」）。修法 = 逐条解码兜底：坏的那条退回
      // 原串（不可点击好过整页消失），其余照常。
      const html =
        '<html><body><div class="results">' +
        '<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.example%2Fbad%ZZ">坏链标题</a>' +
        '<a class="result__snippet">坏链摘要</a></div>' +
        '<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fb.example%2Fok">好链标题</a>' +
        '<a class="result__snippet">好链摘要</a></div>' +
        '</div></body></html>';
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => htmlResponse(MOCK_EMPTY_HTML),
          () => htmlResponse(html),
        ),
      );

      const results = await provider.search('测试');

      expect(results).toHaveLength(2);
      // 坏链退回原串（仍是百分号编码态，不谎称已解码）
      expect(results[0]!.url).toBe('https%3A%2F%2Fa.example%2Fbad%ZZ');
      expect(results[1]).toMatchObject({ title: '好链标题', url: 'https://b.example/ok' });
    });
  });

  describe('通用行为', () => {
    it('应携带 User-Agent 请求头', async () => {
      const fetchMock = createUrlDispatchFetch(
        () => htmlResponse(MOCK_EMPTY_HTML),
        () => htmlResponse(MOCK_EMPTY_HTML),
      );
      globalThis.fetch = asFetch(fetchMock);

      await provider.search('测试');

      const options = fetchMock.mock.calls[0]![1] as RequestInit;
      const headers = options.headers as Record<string, string>;
      expect(headers['User-Agent']).toContain('Mozilla/5.0');
    });

    it('应传递 limit 参数限制结果数量', async () => {
      const manyDdg = Array.from(
        { length: 6 },
        (_, i) => `
        <div class="result">
          <a class="result__a" href="https://example.com/${i}">结果${i}</a>
          <a class="result__snippet">摘要${i}</a>
        </div>
      `,
      ).join('');
      const html = `<!DOCTYPE html><html><body><div class="results">${manyDdg}</div></body></html>`;

      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => htmlResponse(MOCK_EMPTY_HTML),
          () => htmlResponse(html),
        ),
      );

      const results = await provider.search('测试', { limit: 1 });

      expect(results).toHaveLength(1);
      expect(results[0]!.title).toBe('结果0');
    });

    it('默认 limit 应为 5', async () => {
      const manyDdg = Array.from(
        { length: 6 },
        (_, i) => `
        <div class="result">
          <a class="result__a" href="https://example.com/${i}">结果${i}</a>
          <a class="result__snippet">摘要${i}</a>
        </div>
      `,
      ).join('');
      const html = `<!DOCTYPE html><html><body><div class="results">${manyDdg}</div></body></html>`;

      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => htmlResponse(MOCK_EMPTY_HTML),
          () => htmlResponse(html),
        ),
      );

      const results = await provider.search('测试');

      expect(results).toHaveLength(5);
    });

    it('HTTP 错误时应抛出异常（含端点名与状态码）', async () => {
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => Promise.resolve({ ok: false, status: 403, statusText: 'Forbidden' }),
          () => Promise.resolve({ ok: false, status: 429, statusText: 'Too Many Requests' }),
        ),
      );

      await expect(provider.search('测试')).rejects.toThrow('HTTP 403');
    });

    it('两端点均返回空结果时应返回空数组', async () => {
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => htmlResponse(MOCK_EMPTY_HTML),
          () => htmlResponse(MOCK_EMPTY_HTML),
        ),
      );

      const results = await provider.search('测试');

      expect(results).toEqual([]);
    });

    // ─── parsedOk 语义矩阵（降级链 × 失败位次） ───
    // 单一判据 `parsedOk` 撑起四种组合，判据的两侧都必须钉死：
    //   · 太松（只看 HTTP ok）⇒ 读体中断被报成「没搜到」（K4-SEARCH-FAIL-AS-EMPTY-1）；
    //   · 太紧（要求全部端点完成）⇒ Bing 真搜了但没结果、DDG 恰好挂掉时，
    //     一次成功的搜索被报成「搜索失败」，同样谎报（只是方向相反）。
    // 下列三条守「太紧」这一侧，与「读体失败两端点」那条合起来才封住判据。
    it('前端点读体失败、后端点有结果 ⇒ 返回后端点结果（降级链不被读体失败打断）', async () => {
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => Promise.resolve({ ok: true, text: () => Promise.reject(new Error('ECONNRESET')) }),
          () => htmlResponse(MOCK_DDG_HTML),
        ),
      );

      const results = await provider.search('测试');

      expect(results).toHaveLength(2);
      expect(results[0]!.endpoint).toBe('DuckDuckGo');
    });

    it('前端点真零命中、后端点读体失败 ⇒ 返回空数组（搜索已完成，不是失败）', async () => {
      // Bing 走完了「读体 + 解析」，其结果就是「没有命中」——这是一次成功的搜索。
      // 若判据写成「全部端点都成功才算完成」，这里会抛错 ⇒ 模型看到「搜索失败」，
      // 而事实是「搜到了，只是没有结果」。
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => htmlResponse(MOCK_EMPTY_HTML),
          () => Promise.resolve({ ok: true, text: () => Promise.reject(new Error('ECONNRESET')) }),
        ),
      );

      const results = await provider.search('测试');

      expect(results).toEqual([]);
    });

    it('前端点 HTTP 失败、后端点读体失败 ⇒ 抛聚合错误（两端点均未完成搜索）', async () => {
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => Promise.resolve({ ok: false, status: 403, statusText: 'Forbidden' }),
          () => Promise.resolve({ ok: true, text: () => Promise.reject(new Error('ECONNRESET')) }),
        ),
      );

      await expect(provider.search('测试')).rejects.toThrow('所有搜索端点均失败');
    });

    it('网络错误时应抛出聚合异常', async () => {
      globalThis.fetch = vi
        .fn()
        .mockRejectedValue(new Error('ENOTFOUND')) as unknown as typeof globalThis.fetch;

      await expect(provider.search('测试')).rejects.toThrow('ENOTFOUND');
    });

    it('端点 HTTP 200 但正文读取失败时应抛聚合异常（不得报成「真零命中」）', async () => {
      // 缺陷形态（K4-SEARCH-FAIL-AS-EMPTY-1）：置位点曾放在 `if (!response.ok)` 之后、
      // readBoundedBody **之前** —— HTTP 头通了就算「成功响应」，于是读体中断（连接重置）
      // 只往 errors 塞一条，置位仍为真 ⇒ search 返回 []，消费方渲染「（未找到…）」。
      // 修法把置位条件改成「正文读取 + 解析都成功」，全部端点都没走到即抛聚合错误，
      // 由 safeSearch 的既有降级行承载真因。
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => Promise.resolve({ ok: true, text: () => Promise.reject(new Error('ECONNRESET')) }),
          () => Promise.resolve({ ok: true, text: () => Promise.reject(new Error('ECONNRESET')) }),
        ),
      );

      await expect(provider.search('测试')).rejects.toThrow('ECONNRESET');
    });

    it('应携带超时信号防止端点挂起', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(MOCK_EMPTY_HTML),
      });
      globalThis.fetch = asFetch(fetchMock);

      await provider.search('测试');

      const options = fetchMock.mock.calls[0]![1] as RequestInit;
      expect(options.signal).toBeDefined();
    });

    it('Bing 返回无结果 HTML 但 DDG 有结果时应降级', async () => {
      // Bing 返回有标题但无摘要的残缺 HTML
      const bingPartial =
        '<html><body><li class="b_algo"><h2><a href="https://x.com/1">标题</a></h2></li></body></html>';
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => htmlResponse(bingPartial),
          () => htmlResponse(MOCK_DDG_HTML),
        ),
      );

      const results = await provider.search('测试');

      // Bing 解析出的标题无摘要，仍视为有结果，不降级
      expect(results).toHaveLength(1);
      expect(results[0]!.title).toBe('标题');
      expect(results[0]!.snippet).toBe('');
    });

    it('Bing 解析无任何匹配时降级 DDG', async () => {
      // Bing 返回完全无关的 HTML（无 b_algo 结构）
      const bingNoise = '<html><body><div>无关内容</div></body></html>';
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (url.includes('bing.com/search')) return htmlResponse(bingNoise);
        return htmlResponse(MOCK_DDG_HTML);
      }) as unknown as typeof globalThis.fetch;
      globalThis.fetch = asFetch(fetchMock);

      const results = await provider.search('测试');

      // Bing 解析出 0 条结果 → 降级 DDG
      expect(results).toHaveLength(2);
      expect(results[0]!.title).toBe('测试结果标题一');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('query 为空字符串时应正常搜索（不抛错）', async () => {
      globalThis.fetch = asFetch(
        createUrlDispatchFetch(
          () => htmlResponse(MOCK_EMPTY_HTML),
          () => htmlResponse(MOCK_EMPTY_HTML),
        ),
      );

      // 空字符串 query 应被 encodeURIComponent 处理为 ''，不抛错
      await expect(provider.search('')).resolves.toEqual([]);
    });
  });

  // ─── 降级端点透出（endpoint 打标） ───
  describe('降级端点透出（endpoint 打标）', () => {
    it('Bing 首选命中 → 结果打标 endpoint: "Bing"', async () => {
      const fetchMock = createUrlDispatchFetch(
        () => htmlResponse(MOCK_BING_HTML),
        () => htmlResponse(MOCK_DDG_HTML),
      );
      globalThis.fetch = asFetch(fetchMock);

      const results = await provider.search('测试');
      expect(results[0]!.endpoint).toBe('Bing');
      expect(results[1]!.endpoint).toBe('Bing');
    });

    it('Bing 无命中降级 DDG → 结果打标 endpoint: "DuckDuckGo"', async () => {
      const fetchMock = createUrlDispatchFetch(
        () => htmlResponse(MOCK_EMPTY_HTML),
        () => htmlResponse(MOCK_DDG_HTML),
      );
      globalThis.fetch = asFetch(fetchMock);

      const results = await provider.search('测试');
      expect(results).toHaveLength(2);
      expect(results[0]!.endpoint).toBe('DuckDuckGo');
    });

    it('Bing 网络失败降级 DDG → 结果打标 endpoint: "DuckDuckGo"', async () => {
      const fetchMock = createUrlDispatchFetch(
        () => Promise.reject(new Error('ENOTFOUND bing')),
        () => htmlResponse(MOCK_DDG_HTML),
      );
      globalThis.fetch = asFetch(fetchMock);

      const results = await provider.search('测试');
      expect(results[0]!.endpoint).toBe('DuckDuckGo');
    });
  });

  // ─── 多端点：百度/搜狗 + buildSearchEndpoints 工厂 ───
  describe('方案 A · 内置多搜索引擎端点（百度/搜狗）', () => {
    /** 模拟百度结果页（h3.c-title > a[href] + span[class*=content-right] 摘要） */
    const BAIDU_HTML = `<!DOCTYPE html>
<html><body>
  <div class="result c-container" data-click="{}">
    <h3 class="c-title c-title-index"><a href="https://baidu-example.com/1">百度标题一</a></h3>
    <div class="c-span-last"><span class="content-right_8Zs40">百度摘要一</span></div>
  </div>
</body></html>`;

    /** 模拟搜狗结果页（h3.vr-title > a[href] + div.str_info 摘要） */
    const SOGOU_HTML = `<!DOCTYPE html>
<html><body>
  <div class="vrwrap">
    <h3 class="vr-title"><a href="https://sogou-example.com/1">搜狗标题一</a></h3>
    <div class="str_info">搜狗摘要一</div>
  </div>
</body></html>`;

    it('百度端点命中 → 解析标题/URL/摘要且打标 "Baidu"，优先不降级', async () => {
      const engineProvider = new FetchWebSearchProvider(buildSearchEndpoints(['baidu', 'bing']));
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (url.includes('baidu.com/s')) return htmlResponse(BAIDU_HTML);
        return htmlResponse(MOCK_EMPTY_HTML);
      });
      globalThis.fetch = asFetch(fetchMock);

      const results = await engineProvider.search('测试查询');

      expect(results).toHaveLength(1);
      expect(results[0]!.title).toBe('百度标题一');
      expect(results[0]!.url).toBe('https://baidu-example.com/1');
      expect(results[0]!.snippet).toBe('百度摘要一');
      expect(results[0]!.endpoint).toBe('Baidu');
      // Baidu 为首选且命中 → 仅一次请求（未降级 Bing）
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]![0]).toContain('baidu.com/s?wd=');
    });

    it('搜狗端点解析 → 标题/URL/摘要正确', async () => {
      const engineProvider = new FetchWebSearchProvider(buildSearchEndpoints(['sogou']));
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (url.includes('sogou.com/web')) return htmlResponse(SOGOU_HTML);
        return htmlResponse(MOCK_EMPTY_HTML);
      });
      globalThis.fetch = asFetch(fetchMock);

      const results = await engineProvider.search('测试查询');

      expect(results[0]!.title).toBe('搜狗标题一');
      expect(results[0]!.url).toBe('https://sogou-example.com/1');
      expect(results[0]!.snippet).toBe('搜狗摘要一');
      expect(results[0]!.endpoint).toBe('Sogou');
    });

    it('百度反爬（无结果结构）→ 降级到链上 Bing 兜底', async () => {
      const engineProvider = new FetchWebSearchProvider(buildSearchEndpoints(['baidu', 'bing']));
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (url.includes('baidu.com/s')) return htmlResponse(MOCK_EMPTY_HTML);
        return htmlResponse(MOCK_BING_HTML);
      });
      globalThis.fetch = asFetch(fetchMock);

      const results = await engineProvider.search('测试查询');

      // Baidu 空 → 降级 Bing（两次请求），结果打标 Bing
      expect(results[0]!.endpoint).toBe('Bing');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('buildSearchEndpoints 空名单 → 回退默认链（Bing→DuckDuckGo）', async () => {
      const engineProvider = new FetchWebSearchProvider(buildSearchEndpoints([]));
      const fetchMock = createUrlDispatchFetch(
        () => htmlResponse(MOCK_BING_HTML),
        () => htmlResponse(MOCK_EMPTY_HTML),
      );
      globalThis.fetch = asFetch(fetchMock);

      const results = await engineProvider.search('测试');

      expect(results[0]!.endpoint).toBe('Bing');
      expect(results[0]!.title).toBe('Bing 标题一');
    });

    // ─── 宿主接入路径：宿主可注入自定义 SearchEndpoint，内核预设仅作保底 ───
    it('宿主自定义 SearchEndpoint 注入 → 走宿主 URL，不经内核预设清单', async () => {
      const CUSTOM_HTML = `<!DOCTYPE html><html><body>
        <h3><a href="https://host-custom.com/x">宿主标题</a></h3>
      </body></html>`;
      const customEndpoint: SearchEndpoint = {
        name: 'HostCustom',
        buildUrl: (q) => `https://host-custom.com/search?q=${encodeURIComponent(q)}`,
        parse: (html) => {
          const m = /<h3><a href="([^"]+)">([\s\S]*?)<\/a>/.exec(html);
          return m
            ? [{ title: m[2]!.trim(), url: m[1]!.trim(), snippet: '', endpoint: 'HostCustom' }]
            : [];
        },
      };
      const engineProvider = new FetchWebSearchProvider(buildSearchEndpoints([customEndpoint]));
      const fetchMock = vi
        .fn()
        .mockImplementation((url: string) =>
          url.includes('host-custom.com')
            ? htmlResponse(CUSTOM_HTML)
            : htmlResponse(MOCK_EMPTY_HTML),
        );
      globalThis.fetch = asFetch(fetchMock);

      const results = await engineProvider.search('宿主查询');

      expect(results).toHaveLength(1);
      expect(results[0]!.url).toBe('https://host-custom.com/x');
      expect(results[0]!.endpoint).toBe('HostCustom');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]![0]).toContain('host-custom.com/search?q=');
    });

    it('buildSearchEndpoints 混排（自定义端点 + 内核预设名）→ 自定义优先且不被覆盖', () => {
      const customEndpoint: SearchEndpoint = {
        name: 'HostCustom',
        buildUrl: (q) => `https://host-custom.com/search?q=${encodeURIComponent(q)}`,
        parse: () => [{ title: '宿主标题', url: 'https://host-custom.com/x', snippet: '' }],
      };
      const chain = buildSearchEndpoints([customEndpoint, 'bing']);
      expect(chain).toHaveLength(2);
      expect(chain[0]!.name).toBe('HostCustom');
      expect(chain[1]!.name).toBe('Bing');
    });
  });
});

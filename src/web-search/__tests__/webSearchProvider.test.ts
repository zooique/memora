/**
 * 网络搜索集成入口单元测试
 *
 * 覆盖 safeSearch 函数：
 *   - 成功返回搜索结果
 *   - 搜索失败时降级返回友好提示
 *   - 搜索超时时降级返回友好提示
 *   - 限制结果数量
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { IWebSearchProvider, SearchResult } from '@/web-search/types.js';
import { safeSearch } from '@/web-search/webSearchProvider.js';

/** 创建一个模拟的搜索提供者 */
function createMockProvider(results: SearchResult[] = [], delayMs = 0): IWebSearchProvider {
  return {
    async search(_query, _options) {
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      return results;
    },
  };
}

/** 创建一个模拟的搜索提供者（总是抛异常） */
function createFailingProvider(errorMsg = 'API 连接失败'): IWebSearchProvider {
  return {
    async search() {
      throw new Error(errorMsg);
    },
  };
}

describe('safeSearch', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('应返回搜索提供者返回的结果', async () => {
    const mockResults: SearchResult[] = [
      { title: '结果1', url: 'https://example.com/1', snippet: '摘要1' },
      { title: '结果2', url: 'https://example.com/2', snippet: '摘要2' },
    ];
    const provider = createMockProvider(mockResults);
    const results = await safeSearch(provider, '测试查询');
    expect(results).toEqual(mockResults);
  });

  it('应传递 limit 参数给搜索提供者', async () => {
    const spy = vi.fn(async (_query: string, _options?: { limit?: number }) => []);
    const provider: IWebSearchProvider = { search: spy };
    await safeSearch(provider, '测试', { limit: 3 });
    expect(spy).toHaveBeenCalledWith('测试', { limit: 3 });
  });

  it('搜索失败时应降级返回友好提示而非抛出异常', async () => {
    const provider = createFailingProvider('网络错误');
    const results = await safeSearch(provider, '测试查询');
    // 降级返回一条提示结果
    expect(results).toHaveLength(1);
    expect(results[0]!.title).toBe('网络搜索暂不可用');
    expect(results[0]!.snippet).toContain('搜索失败');
    expect(results[0]!.snippet).toContain('网络错误');
  });

  it('搜索超时时应降级返回友好提示而非抛出异常', async () => {
    // 使用 fake timers 模拟超时场景
    vi.useFakeTimers();

    // 直接测试超时降级逻辑
    const provider = createFailingProvider('网络搜索超时（30s）');
    const results = await safeSearch(provider, '测试查询');
    expect(results).toHaveLength(1);
    expect(results[0]!.title).toBe('网络搜索暂不可用');

    vi.useRealTimers();
  });

  it('超时文案的秒数由超时常量派生（文案 ⇔ 实际定时器延迟，不写死数字）', async () => {
    // K4-OBS-1 ① 的守卫形态：不 import 常量，而是读**实际**传给 setTimeout 的延迟，
    // 再要求文案里的秒数 = 延迟 / 1000。写死「30s」在当前常量下能蒙过（延迟恰好 30s），
    // 但谁都把常量调成 60s 时文案不跟随 ⇒ 立刻红——这正是「同一事实两份判据」的形态。
    vi.useFakeTimers();
    try {
      const delaySpy = vi.spyOn(globalThis, 'setTimeout');
      // 永不 settle 的提供者：唯一能让 race 落地的只有定时器
      const neverSettles: IWebSearchProvider = {
        search: () => new Promise<SearchResult[]>(() => {}),
      };

      const pending = safeSearch(neverSettles, '测试查询');
      const scheduled = delaySpy.mock.calls[delaySpy.mock.calls.length - 1];
      const delay = scheduled?.[1] as number;
      expect(typeof delay).toBe('number');

      await vi.advanceTimersByTimeAsync(delay);
      const results = await pending;

      expect(results[0]!.snippet).toContain(`搜索超时（${delay / 1000}s）`);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('空结果列表应原样返回', async () => {
    const provider = createMockProvider([]);
    const results = await safeSearch(provider, '测试查询');
    expect(results).toEqual([]);
  });

  it('非 Error 类型的异常应降级处理', async () => {
    const provider: IWebSearchProvider = {
      async search() {
        throw '字符串异常';
      },
    };
    const results = await safeSearch(provider, '测试查询');
    expect(results).toHaveLength(1);
    expect(results[0]!.snippet).toContain('搜索失败');
  });
});

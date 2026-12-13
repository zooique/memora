/**
 * 网络搜索集成入口：提供带超时保护的加载包装，组合默认实现或宿主自定义实现。
 * 搜索失败时降级返回友好错误信息，不中断对话流程（超时时长由 `SEARCH_TIMEOUT_MS`
 * 决定，防卡死 Agent 主循环；文案不得另写数字——父注与正文两处数字 = 同一事实两份）。
 * 定时器必须外部持有 + finally 清理，否则残留定时器会拖住进程退出。
 */
import type { IWebSearchProvider, SearchResult, WebSearchOptions } from '@/web-search/types.js';

/** 网络搜索超时时间（毫秒） */
const SEARCH_TIMEOUT_MS = 30_000;

export async function safeSearch(
  provider: IWebSearchProvider,
  query: string,
  options?: WebSearchOptions,
): Promise<SearchResult[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<SearchResult[]>((_, reject) => {
    // 秒数由常量派生：改 `SEARCH_TIMEOUT_MS` 时文案必须跟着变（写死数字即第二份判据）
    timer = setTimeout(
      () => reject(new Error(`网络搜索超时（${SEARCH_TIMEOUT_MS / 1000}s）`)),
      SEARCH_TIMEOUT_MS,
    );
  });

  try {
    return await Promise.race([provider.search(query, options), timeoutPromise]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return [
      {
        title: '网络搜索暂不可用',
        url: '',
        snippet: `搜索失败：${message}。请稍后重试，或检查网络连接。`,
      },
    ];
  } finally {
    clearTimeout(timer);
  }
}

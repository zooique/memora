/**
 * 网络搜索集成入口：提供带超时保护的加载包装，组合默认实现或宿主自定义实现。
 * 搜索失败时降级返回友好错误信息，不中断对话流程（超时时长由 `SEARCH_TIMEOUT_MS`
 * 决定，防卡死 Agent 主循环；文案不得另写数字——父注与正文两处数字 = 同一事实两份）。
 * 定时器必须外部持有 + finally 清理，否则残留定时器会拖住进程退出。
 */
import type { IWebSearchProvider, SearchResult, WebSearchOptions } from '@/web-search/types.js';

/** 网络搜索超时时间（毫秒） */
const SEARCH_TIMEOUT_MS = 30_000;

/**
 * 失败降级记录的标题（**唯一真源**）
 *
 * `safeSearch` 失败时返回**单条降级记录**（而非空数组——空数组与「真零命中」在调用侧
 * 逐字同形，见 `K4-SEARCH-FAIL-AS-EMPTY-1`）。该记录的 title 恒为此串，因此它同时是
 * 「这一条不是搜索结果，是一次失败通知」的**唯一可程序化判据**。
 *
 * 消费方（`toolExecutor` 观测留痕）据此把降级记录与真结果分流：`count` 在证据面是
 * 「搜到几条」的结构化语义（宿主据此渲染 `Results: N`），把降级记录计作 1 条，就是在
 * UI 上把「搜索失败」说成「搜到 1 条」。故本常量导出，判据只此一处——在别处另抄字面量
 * 即判据散点，改文案时会静默失效。
 */
export const WEB_SEARCH_DEGRADED_TITLE = '网络搜索暂不可用';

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
        title: WEB_SEARCH_DEGRADED_TITLE,
        url: '',
        snippet: `搜索失败：${message}。请稍后重试，或检查网络连接。`,
      },
    ];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 网页抓取集成入口：提供带超时保护的加载包装，组合默认实现或宿主自定义实现。
 * 抓取失败时降级返回友好错误信息，不中断对话流程（超时时长由 `FETCH_TIMEOUT_MS`
 * 决定，防卡死 Agent 主循环；文案不得另写数字——父注与正文两处数字 = 同一事实两份）。
 * 定时器必须外部持有 + finally 清理，否则残留定时器会拖住进程退出。
 */
import type { FetchedPage, FetchOptions, IFetchProvider } from '@/web-fetch/types.js';
import { FetchTargetRejectedError } from '@/web-fetch/fetchAddressPolicy.js';

/** 网页抓取超时时间（毫秒） */
const FETCH_TIMEOUT_MS = 30_000;

export async function safeFetch(
  provider: IFetchProvider,
  url: string,
  options?: FetchOptions,
): Promise<FetchedPage> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<FetchedPage>((_, reject) => {
    // 秒数由常量派生：改 `FETCH_TIMEOUT_MS` 时文案必须跟着变（写死数字即第二份判据）
    timer = setTimeout(
      () => reject(new Error(`网页抓取超时（${FETCH_TIMEOUT_MS / 1000}s）`)),
      FETCH_TIMEOUT_MS,
    );
  });

  try {
    return await Promise.race([provider.fetch(url, options), timeoutPromise]);
  } catch (err) {
    // 抓取失败不抛异常，返回降级提示页；fetchFailed 单向标记 = 「这不是一次成功抓取」，
    // 供消费方（toolExecutor 登录墙判断）排除「失败被误报为登录墙」的谎报路径
    const message = err instanceof Error ? err.message : String(err);
    // 地址策略拒绝不是网络故障：不要回「请稍后重试/检查网络连接」（重试多少次都过不了策略）
    const content =
      err instanceof FetchTargetRejectedError
        ? `抓取失败：${message}。该地址不在允许抓取的范围内，请更换公开可访问的地址。`
        : `抓取失败：${message}。请稍后重试，或检查网络连接。`;
    return {
      url,
      title: '网页抓取暂不可用',
      content,
      fetchFailed: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

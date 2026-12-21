/**
 * 选择内核出站 HTTP 实际使用的 fetch 实现。
 *
 * 背景（2026-12-20 真机取证，见 ADR-048「传输层」一节）：
 * VS Code 会在扩展宿主启动时把 `globalThis.fetch` 替换成代理感知的补丁版
 * （`extensionHostProcess.js` 里的 `__vscodePatchedFetch`，同时把原实现存进
 * `globalThis.__vscodeOriginalFetch`）。该补丁在部分宿主进程里会**永久挂住**：
 * 同一进程内裸探针 `fetch("http://127.0.0.1:8792/v1/models")` 6s 不返回，
 * 而被它替下来的 `__vscodeOriginalFetch` 25ms 就返回 401，AbortSignal 也不生效。
 *
 * 内核直接调用全局 fetch，等于把整条出站链路的命脉交给宿主补丁——
 * LLM 调用会停在「调用模型中…」，web_fetch / web_search 同样可能被挂住。
 *
 * 因此：宿主若暴露了原始实现就用它（直连 undici，不绕代理感知层），
 * 否则退回全局 fetch（Node / vitest / 其他宿主，行为与从前一致）。
 *
 * 每次调用都重新读取，不做模块级缓存：一是扩展宿主可能在运行期替换，
 * 二是避免 vitest 里跨用例的全局态残留。
 */
export function resolveHostFetch(): typeof fetch {
  const g = globalThis as typeof globalThis & {
    fetch: typeof fetch;
    __vscodeOriginalFetch?: typeof fetch;
  };
  const original = g.__vscodeOriginalFetch;
  if (typeof original === 'function' && original !== g.fetch) return original;
  return g.fetch;
}

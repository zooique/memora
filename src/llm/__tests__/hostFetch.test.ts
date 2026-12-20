import { describe, it, expect, afterEach } from 'vitest';
import { resolveLlmFetch } from '@/llm/hostFetch.js';

const g = globalThis as typeof globalThis & { __vscodeOriginalFetch?: typeof fetch };

describe('resolveLlmFetch', () => {
  afterEach(() => {
    delete g.__vscodeOriginalFetch;
  });

  it('宿主没替换过 fetch 时，返回全局 fetch', () => {
    expect(resolveLlmFetch()).toBe(globalThis.fetch);
  });

  it('宿主替换过 fetch 时，改用宿主保留的原始实现', () => {
    const original = (() => Promise.resolve(new Response('')) as unknown) as typeof fetch;
    g.__vscodeOriginalFetch = original;
    expect(resolveLlmFetch()).toBe(original);
  });

  it('原始实现与全局是同一个函数时不切换（避免无意义绕行）', () => {
    g.__vscodeOriginalFetch = globalThis.fetch;
    expect(resolveLlmFetch()).toBe(globalThis.fetch);
  });

  it('原始实现不是函数时（脏全局）忽略，回落全局 fetch', () => {
    (g as { __vscodeOriginalFetch?: unknown }).__vscodeOriginalFetch = 'not-a-function';
    expect(resolveLlmFetch()).toBe(globalThis.fetch);
  });
});

/**
 * 宿主 registerTool 调用的 source 覆盖率守卫（S1a）
 *
 * 判据（方案 §7 S1a-1 / 红线）：宿主调用 `registerTool` 的 source 必须可判——
 *   - MCP 入口 `mcp/toolRegistry.ts`：**必须显式**传 `source: 'mcp'`（缺传即红）；
 *   - 宿主原生注册 `workSessionTools.ts`：白名单豁免（缺省 `'host'`，逐调用点补第三参
 *     会触发 prettier 折行、把 1000 行顶格文件推过 max-lines，故按缺省值 + 本白名单守卫；
 *     若显式传则只允许 `'host'`）；
 *   - 其余文件：**一律缺传即红**（新调用点必须先在此登记并说明来源，不得静默新增第三处）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 宿主扩展 src 根 */
const HOST_SRC = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

/**
 * 白名单：文件相对路径 → 该文件 registerTool 调用的 source 口径
 *
 * `'mcp'` = 必须显式传 `source: 'mcp'`；`'host-default'` = 宿主原生注册，缺省即 `'host'`
 * （显式传时只允许 `'host'`）。
 */
const WHITELIST: Record<string, 'mcp' | 'host-default'> = {
  // MCP 入口（registerServerTools 逐 server 调用点）
  'extension/host/mcp/toolRegistry.ts': 'mcp',
  // 宿主原生注册（工作会话工具）：缺省 'host' 白名单
  'extension/host/workSessionTools.ts': 'host-default',
};

/** 递归收集 .ts 源文件（跳过 __tests__） */
function collectSources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === '__tests__') continue;
      collectSources(full, out);
    } else if (name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * 提取每次 `registerTool(` 调用括号内的实参文本
 *
 * 简化扫描：只做括号配对，字符串按单/双引号跳过（这些调用点无复杂模板嵌套）。
 */
function extractRegisterToolCalls(source: string): string[] {
  const calls: string[] = [];
  const needle = '.registerTool(';
  let index = 0;
  while ((index = source.indexOf(needle, index)) !== -1) {
    let depth = 0;
    let quote: string | null = null;
    let i = index + needle.length - 1;
    for (; i < source.length; i += 1) {
      const ch = source[i];
      const prev = source[i - 1];
      if (quote) {
        if (ch === quote && prev !== '\\') quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    calls.push(source.slice(index + needle.length, i));
    index = i;
  }
  return calls;
}

describe('registerTool source 覆盖率守卫（S1a）', () => {
  it('宿主生产代码只有两处白名单文件调用 registerTool；每次调用都显式传对应 source', () => {
    const files = collectSources(HOST_SRC);
    const offenders: string[] = [];
    const hits = new Map<string, number>();

    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      const calls = extractRegisterToolCalls(source);
      if (calls.length === 0) continue;
      const rel = relative(HOST_SRC, file).split(sep).join('/');
      hits.set(rel, calls.length);
      const expected = WHITELIST[rel];
      if (!expected) {
        offenders.push(`${rel}：未登记的白名单外 registerTool 调用（${calls.length} 处）`);
        continue;
      }
      calls.forEach((args, i) => {
        if (expected === 'mcp') {
          if (!/source:\s*['"]mcp['"]/.test(args)) {
            offenders.push(`${rel} 第 ${i + 1} 个调用未显式传 source: 'mcp'`);
          }
          return;
        }
        // host-default：缺省即 'host'；若显式传了 source，只允许 'host'
        if (/source:/.test(args) && !/source:\s*['"]host['"]/.test(args)) {
          offenders.push(`${rel} 第 ${i + 1} 个调用显式传了非 'host' 的 source`);
        }
      });
    }

    // 白名单两处都必须真实存在调用（防「登记了但调用被删」的僵尸白名单）
    expect(hits.get('extension/host/mcp/toolRegistry.ts')).toBeGreaterThan(0);
    expect(hits.get('extension/host/workSessionTools.ts')).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});

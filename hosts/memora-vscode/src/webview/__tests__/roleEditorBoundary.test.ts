/**
 * 角色包编辑页边界守卫（方案 §8.4 / §9-17b · S1b）
 *
 * 编辑页只管 persona / rules / skills / strategy / 包内 tools；MCP 与用户级技能的
 * **归属（挂载）**全部归「角色权限」页。编辑页任何可见文案与提示都不得出现
 * 「MCP」「全局技能 / global skill」，否则用户会以为编辑页也能管挂载。
 */
// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const FILES = ['src/webview/scripts/rolesView.ts', 'src/webview/panels/settingsRolesHtml.ts'];

/** 去掉注释后再查（守卫针对可见文案 / 键名，注释里的设计说明不算产品文案） */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('角色包编辑页边界（17b）', () => {
  it('编辑页源码去掉注释后不含「MCP」「global skill」「全局技能」', () => {
    for (const rel of FILES) {
      const text = stripComments(readFileSync(resolve(process.cwd(), rel), 'utf8'));
      expect(text, `${rel} 不得出现 MCP 归属文案`).not.toMatch(/\bMCP\b/i);
      expect(text, `${rel} 不得出现 global skill 文案`).not.toMatch(/global\s+skill/i);
      expect(text, `${rel} 不得出现 全局技能 文案`).not.toContain('全局技能');
    }
  });
});

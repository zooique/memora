/**
 * 对话文字三档 — 首帧 HTML 注入判据（CHAT-TEXT-SCALE-1）
 *
 * 独立 node 环境：buildHtml 顶层解构 vscode 导出（jsdom 下 mock 命名空间代理会 throw）。
 * 首帧属性必须与脚本热更同源——normal 不写属性（与既往逐字等价），
 * 非 normal 写 data-text-scale，脚本未加载即正确、不闪常规档。
 *
 * 变异验证：把「normal 不写属性」改成恒写 / 把属性名改错 ⇒ 本文用例真红。
 */
// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildHtml } from '../panels/chatPanelHtml.js';
import { buildChatHtml } from '../panels/chatHtmlFrame.js';

const scaleState = vi.hoisted(() => ({ value: 'normal' as string }));

vi.mock('vscode', () => ({
  env: { language: 'en' },
  l10n: { t: (message: string) => message },
  workspace: {
    getConfiguration: () => ({
      get: (key: string) => (key === 'chatTextScale' ? scaleState.value : undefined),
    }),
  },
}));

const fakeUri = { toString: () => 'file:///mock/view.js' } as never;
const csp = 'vscode-resource:';

describe('首帧 data-text-scale 注入', () => {
  it('normal 不写属性（与既往 HTML 逐字等价）', () => {
    const html = buildHtml(fakeUri, csp, 'self', 'normal');
    // 只验 body 起始标签：token 的 JSDoc 注释会被注入 <style>，全文匹配会假命中说明文字
    expect(html).toMatch(/<body data-form="self">/);
    expect(html).not.toMatch(/<body[^>]*data-text-scale/);
  });

  it('small / large 写属性，形态属性不受影响', () => {
    expect(buildHtml(fakeUri, csp, 'assistant', 'small')).toContain(
      '<body data-form="assistant" data-text-scale="small">',
    );
    expect(buildHtml(fakeUri, csp, 'self', 'large')).toContain(
      '<body data-form="self" data-text-scale="large">',
    );
  });

  it('缺省参数 = normal（既有调用不传参也不写属性）', () => {
    expect(buildHtml(fakeUri, csp, 'self')).not.toMatch(/<body[^>]*data-text-scale/);
  });
});

describe('面板 wrapper：读配置 → 传骨架（两入口同源）', () => {
  it('配置 large 时 wrapper 写 large 属性，normal 时不写', () => {
    scaleState.value = 'large';
    expect(buildChatHtml(fakeUri, csp, 'assistant', 1)).toMatch(
      /<body data-form="assistant" data-text-scale="large">/,
    );
    scaleState.value = 'normal';
    expect(buildChatHtml(fakeUri, csp, 'self', 1)).not.toMatch(/<body[^>]*data-text-scale/);
  });

  it('配置非法值回退 normal（wrapper 与消息面共用同一归一化）', () => {
    scaleState.value = 'huge';
    expect(buildChatHtml(fakeUri, csp, 'self', 1)).not.toMatch(/<body[^>]*data-text-scale/);
  });
});

/**
 * 装配身份戳（`STALE-DOC-AFTER-HOST-RESTART-1`）
 *
 * 判据只有一条：**带不同的戳 ⇒ 产出不同的文档串**。VS Code 对同一串 html 的重复赋值
 * 不重置文档，故「串不同」是「换了一份文档」的唯一充分条件（真机两处实测见 chatHtmlFrame 注释）。
 */
describe('装配身份戳：不同戳必须产出不同文档', () => {
  it('带戳 ⇒ 烙注释；两个戳产出的串互不相同（去掉注释后正文一致）', () => {
    const a = buildChatHtml(fakeUri, csp, 'self', 1_000);
    const b = buildChatHtml(fakeUri, csp, 'self', 2_000);
    expect(a).toContain('<!-- memora-rebuild:1000 -->');
    expect(b).toContain('<!-- memora-rebuild:2000 -->');
    expect(a).not.toBe(b);
    expect(a.replace('<!-- memora-rebuild:1000 -->', '')).toBe(
      b.replace('<!-- memora-rebuild:2000 -->', ''),
    );
  });

  it('不带戳 ⇒ 与既往逐字等价（托管页那条路不受影响）', () => {
    expect(buildChatHtml(fakeUri, csp, 'assistant', 'hosted-static')).not.toContain(
      'memora-rebuild:',
    );
  });

  /**
   * 面板侧这一半也要锁住：`chatPanel.render()` 必须**恒**传装配身份戳（`this._selfCheck.stamp()`，
   * 与审计行同值）。为什么用源码扫描而不是实例断言：`render()` 是私有方法，构造一个真面板要拖起
   * 整个宿主面（Agent 装配 / Provider），为一条「装配纪律」建那么重的夹具，成本与收益不成比例。
   * 判据不写成「整串字面量」：格式一动（换行 / 加空格）整串失配，逼人为排版改守卫——那是守卫自己
   * 带伤（2026-12-23 已经红过一次，原因正是改调用形态而非改纪律）。改判「调用形态」。
   * 类型层已把「省略」堵死（`ChatHtmlIdentity` 无第三态），这里守的是「别退回就地取时间」。
   */
  it('面板装配入口恒带身份戳（源码级约束，防退回「首帧不烙」/「戳与日志不同值」）', () => {
    const panelSource = readFileSync(new URL('../panels/chatPanel.ts', import.meta.url), 'utf8');
    // 正常路径：戳由 `_selfCheck.stamp()` 现取现烙——它顺手写一行 `webview_assembly`，
    // 与 html 里那枚注释必须是同一个数，否则「装配了哪份文档」与「哪次装配没等到 ready」对不上。
    expect(panelSource).toMatch(
      /buildChatHtml\(\s*scriptUri,\s*cspSource,\s*'self',\s*this\._selfCheck\.stamp\(\),?\s*\)/,
    );
    // 反例（两条都真出现过）：只给自愈烙戳 / 在这里就地 `Date.now()`（日志拿不到这个值）。
    expect(panelSource).not.toMatch(/const stamp = reload \? Date\.now\(\) : undefined/);
    expect(panelSource).not.toMatch(/buildChatHtml\([^)]*Date\.now\(\)/);
    // 就绪入口必须留一行握手（否则「装配了却没有 ready」这条判据无从判）。
    expect(panelSource).toMatch(/^\s*this\._selfCheck\.noteReady\(\);\s*$/m);
  });

  it('托管页点名叫它不带戳（`hosted-static` 必须写在调用点，不许退化成省略）', () => {
    const hostedSource = readFileSync(new URL('../panels/hostedPanel.ts', import.meta.url), 'utf8');
    expect(hostedSource).toMatch(
      /buildChatHtml\(\s*scriptUri,\s*panel\.webview\.cspSource,\s*'assistant',\s*'hosted-static',?\s*\)/,
    );
  });
});

// @vitest-environment jsdom
/**
 * 工具行参数级卡片（toolCardBody）单测
 *
 * 变异验证锚点：
 *  - 长字段不摘要（content 整段上屏）→ 「content 隐藏、只报字符数」转红；
 *  - run_command 不抽命令原文 → 「命令块存在且不重复进参数表」转红；
 *  - 非 JSON 不回退 → 「坏 args 仍显示原文 pre」转红；
 *  - 原始参数不截断 → 「超长 args 出现截断提示」转红；
 *  - 长命令不截断 → 「命令块超长出现截断提示」转红（TOOL-CARD-BODY-2）。
 */
import { describe, expect, it } from 'vitest';
import type { ProcessEvent } from '@zooique/memora';
import { buildToolBody } from '../toolCardBody.js';

type ToolStart = Extract<ProcessEvent, { type: 'tool_start' }>;

/** 造一条 tool_start 事件（只填本模块消费的字段） */
function startEvent(name: string, args?: unknown): ToolStart {
  return {
    type: 'tool_start',
    seq: 1,
    ts: '2026-11-29T00:00:00.000Z',
    payload: {
      toolCallId: 'call-1',
      name,
      args: args === undefined ? undefined : JSON.stringify(args),
    },
  };
}

describe('buildToolBody', () => {
  it('write_file：文件内容不进可见面，只报字符数', () => {
    const content = 'x'.repeat(5000);
    const body = buildToolBody(document, startEvent('write_file', { path: 'src/a.ts', content }));
    expect(body.textContent).toContain('src/a.ts');
    expect(body.textContent).toContain('5000 characters');
    // 参数表（默认可见面）绝不出现正文；原始参数折叠体允许保留截断后的片段
    const paramsText = body.querySelector('.round-block__tool-params')?.textContent ?? '';
    expect(paramsText).not.toContain('xxxxxxxxxx');
    expect(paramsText).toContain('5000 characters');
  });

  it('run_command：命令用等宽块，参数表不重复 command', () => {
    const body = buildToolBody(
      document,
      startEvent('run_command', { command: 'npm run build', timeoutMs: 60000 }),
    );
    const code = body.querySelector('.round-block__tool-command');
    expect(code?.textContent).toBe('npm run build');
    const keys = Array.from(body.querySelectorAll('.round-block__tool-params dt')).map(
      (el) => el.textContent,
    );
    expect(keys).toContain('timeoutMs');
    expect(keys).not.toContain('command');
  });

  it('run_command 长命令：命令块截断并明示，不撑爆 DOM（TOOL-CARD-BODY-2）', () => {
    const command = `npm run build && ${'x'.repeat(9000)}`;
    const body = buildToolBody(document, startEvent('run_command', { command, timeoutMs: 60000 }));
    const code = body.querySelector('.round-block__tool-command');
    expect(code?.textContent?.length).toBeLessThan(command.length);
    expect(code?.textContent).toContain('Command truncated');
    // 截断的是主内容预览；原始参数折叠体仍在，但自身也受 RAW_LIMIT 4000 约束（双层都明示，都不冒充完整）
    expect(body.querySelector('.round-block__tool-raw')).not.toBeNull();
    expect(body.querySelector('.round-block__tool-raw pre')?.textContent).toContain(
      'Arguments truncated',
    );
  });

  it('普通工具：长值截断到 160 字符并带省略号', () => {
    const longValue = 'a'.repeat(300);
    const body = buildToolBody(document, startEvent('web_fetch', { url: longValue }));
    const dd = body.querySelector('.round-block__tool-params dd');
    expect(dd?.textContent).toHaveLength(161);
    expect(dd?.textContent?.endsWith('…')).toBe(true);
  });

  it('非 JSON args：原样回退 pre（不假装结构化）', () => {
    const start: ToolStart = {
      type: 'tool_start',
      seq: 1,
      ts: '2026-11-29T00:00:00.000Z',
      payload: { toolCallId: 'call-1', name: 'write_file', args: 'not-json{' },
    };
    const body = buildToolBody(document, start);
    expect(body.querySelector('.round-block__tool-params')).toBeNull();
    expect(body.querySelector('pre')?.textContent).toBe('not-json{');
  });

  it('原始参数超长：截断并明示，不冒充完整原文', () => {
    const body = buildToolBody(
      document,
      startEvent('write_file', { path: 'a.ts', content: 'y'.repeat(9000) }),
    );
    const raw = body.querySelector('.round-block__tool-raw pre');
    expect(raw?.textContent?.length).toBeLessThan(9000);
    expect(raw?.textContent).toContain('Arguments truncated');
  });

  it('无 args：不渲染任何占位', () => {
    const body = buildToolBody(document, startEvent('list_dir', undefined));
    expect(body.childElementCount).toBe(0);
  });
});

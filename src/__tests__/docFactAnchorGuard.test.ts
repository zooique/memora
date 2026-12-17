/**
 * 随包文档事实锚点守卫（DOC-FACT-ANCHOR-1）。
 *
 * 三个既有文档守卫（`docSurfaceGuard` / `docInterfaceGuard` / `integrationGuideGuard`）判的都是
 * **符号存在性**：模块清单在不在、成员**名字**在不在、接入指南的 import 对不对。三者自述边界里
 * 各有一句「不夹语义是否说谎」——于是「三个守卫全绿」与「八处字段级漂移同时存活」并不矛盾
 * （2026-12 实测：`ThinkingPhase` 值域过期、`run_project_script`/`run_command` 超时参数名与数值过期、
 * `registerWork` 返回形态过期、错误码表缺 `NOT_FOUND`）。
 *
 * 成因不是「没建守卫」，是**判据形态选错**：漂移发生在值域 / 参数名 / 数值 / 计数四个族，
 * 而既有判据只认标识符。本守卫补这一族，并且**一律从代码取真值**，不复刻第二份清单：
 *  - 值域（`ThinkingPhase`）：类型无运行期值，读 `src/agent/types.ts` 的联合声明（唯一真源）；
 *  - 参数名（工具 schema）：`BUILTIN_TOOLS` 的 `parameters.properties` 键集；
 *  - 数值（超时语义）：直接调 `resolveCommandTimeoutMs` / `normalizeBackgroundTimeoutMs` 取**行为结果**
 *    （不读常量——常量名与数值都可能改，行为是承诺）；
 *  - 计数（错误码）：`ToolErrorCode` 键集与手册 §14.1 表格**双向**相等。
 *
 * 边界（诚实登记）：只钉本轮已实锤漂移过的四类事实，不覆盖散文描述与接口成员类型（后者见
 * `docInterfaceGuard` 的自述边界）。「这处事实值不值得钉」仍属发布审查的判断职责——新增公开字段
 * 若无人钉，漂移照旧能活，本文件不代劳。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BUILTIN_TOOLS } from '@/agent/builtinTools.js';
import {
  normalizeBackgroundTimeoutMs,
  resolveCommandTimeoutMs,
} from '@/skill/skillScriptRunner.js';
import { ToolErrorCode } from '@/utils/errors.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MANUAL = join(ROOT, 'docs', 'memora-api-reference.md');
const GUIDE = join(ROOT, 'docs', 'memora-接入指南.md');
const TYPE_SRC = join(ROOT, 'src', 'agent', 'types.ts');
const CODE_EXEC_SRC = join(ROOT, 'src', 'code-exec', 'codeExecutionProvider.ts');

const manualText = readFileSync(MANUAL, 'utf8');
const guideText = readFileSync(GUIDE, 'utf8');

/** 按行首单元格定位手册表格行（`| \`name\` |` 形态），找不到即视为表格被改形 */
function tableRow(text: string, name: string): string {
  const row = text.split('\n').find((line) => line.startsWith(`| \`${name}\` |`));
  expect(
    row,
    `手册中找不到 \`${name}\` 的表格行（表形变了就先修守卫，别让守卫静默失效）`,
  ).toBeDefined();
  return row ?? '';
}

/** 手册某一节区间的行（用于只在 §14.1 里数错误码，避免被正文同名表格干扰） */
function section(text: string, startMark: string, endMark: string): string {
  const from = text.indexOf(startMark);
  const to = text.indexOf(endMark);
  expect(from, `手册缺 ${startMark} 标记`).toBeGreaterThan(-1);
  expect(to, `手册缺 ${endMark} 标记`).toBeGreaterThan(from);
  return text.slice(from, to);
}

/** 工具 schema 的参数键（真源：`BUILTIN_TOOLS` 里该工具的 `parameters.properties`） */
function toolParamKeys(name: string): string[] {
  const def = BUILTIN_TOOLS.find((tool) => tool.name === name);
  expect(def, `BUILTIN_TOOLS 里没有 ${name}`).toBeDefined();
  const parameters = (def?.parameters ?? {}) as { properties?: Record<string, unknown> };
  return Object.keys(parameters.properties ?? {});
}

describe('随包文档事实锚点（DOC-FACT-ANCHOR-1）', () => {
  it('① ThinkingPhase 值域与类型声明逐值一致，退役值不得回流', () => {
    const src = readFileSync(TYPE_SRC, 'utf8');
    const decl = src.match(/export type ThinkingPhase\s*=\s*([^;]+);/);
    expect(decl?.[1], 'types.ts 里找不到 ThinkingPhase 联合声明').toBeDefined();
    const truth = (decl?.[1] ?? '')
      .split('|')
      .map((part) => part.trim().replace(/^'|'$/g, ''))
      .filter(Boolean);

    const line = manualText.split('\n').find((l) => /`ThinkingPhase`\s*取值/.test(l));
    expect(line, '手册里找不到 `ThinkingPhase` 取值行').toBeDefined();
    const documented = [...(line ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);

    expect([...documented].sort()).toEqual([...truth].sort());
    // 退役值单独钉一条：旧值被「列表长度相同」掩盖的情况（'recalling' ↔ 'llm_calling' 换位）必须红
    expect(line).not.toContain("'recalling'");
  });

  it('② run_command / run_project_script 的参数列与工具 schema 键集逐一相等', () => {
    for (const name of ['run_command', 'run_project_script']) {
      const row = tableRow(manualText, name);
      const keys = toolParamKeys(name);
      expect(keys.length, `${name} 的 schema 没有参数键，守卫会假绿`).toBeGreaterThan(0);

      // 表形固定为「名称 | 用途 | 参数 | 常驻性」：只比第 3 列（参数列），散文里提到别的参数名不误判
      const paramCell = row.split('|')[3] ?? '';
      const documented = [...paramCell.matchAll(/`([A-Za-z_]+)\??`/g)].map((m) => m[1]);
      expect(
        documented.sort(),
        `${name} 参数列与 schema 不一致（schema: ${keys.join('、')}）`,
      ).toEqual([...keys].sort());
    }
  });

  it('③ 超时数值与单位以函数行为为真源，两条工具各自钉各的（毫秒/秒不许互抄）', () => {
    const defaultMs = resolveCommandTimeoutMs(undefined);
    const capMs = resolveCommandTimeoutMs(Number.MAX_SAFE_INTEGER);
    const bgCapMs = normalizeBackgroundTimeoutMs(Number.MAX_SAFE_INTEGER);
    expect(defaultMs).toBeGreaterThan(0);
    expect(capMs).toBeGreaterThanOrEqual(defaultMs);
    expect(bgCapMs).toBeGreaterThanOrEqual(capMs);

    // run_command 的参数单位是毫秒：行内必须出现毫秒原值（写成秒值 = 读者按秒传参 ⇒ 差 1000 倍）
    const commandRow = tableRow(manualText, 'run_command');
    for (const [label, value] of [
      ['缺省', defaultMs],
      ['同步上限', capMs],
      ['后台上限', bgCapMs],
    ] as const) {
      expect(commandRow, `run_command 行没写${label} ${value}ms`).toContain(String(value));
    }
    expect(commandRow, 'run_command 行把后台上限写成无上限').toContain('不限时');

    // run_project_script 的参数单位是秒：行内必须出现秒值，且旧口径「30s / 120s」回流即红
    const scriptRow = tableRow(manualText, 'run_project_script');
    expect(scriptRow, `run_project_script 行没写缺省 ${defaultMs / 1000}s`).toContain(
      `${defaultMs / 1000}s`,
    );
    expect(scriptRow, `run_project_script 行没写上限 ${capMs / 1000}s`).toContain(
      `${capMs / 1000}s`,
    );
    expect(scriptRow).not.toMatch(/30s.*120s/);
    // 单位不许跨工具泄漏：脚本行的参数列不得出现毫秒键名
    expect(scriptRow.split('|')[3] ?? '').not.toContain('timeoutMs');
  });

  it('④ 错误码表与 ToolErrorCode 键集双向相等（新增/漏写都红）', () => {
    const table = section(manualText, '### 14.1', '### 14.2');
    const documented = [...table.matchAll(/^\|\s*`([A-Z_]+)`/gm)].map((m) => m[1]);
    const truth = Object.keys(ToolErrorCode);

    expect(
      documented.sort(),
      `手册 §14.1 缺：${truth.filter((c) => !documented.includes(c)).join('、')}`,
    ).toEqual([...truth].sort());
  });

  it('⑤ 错误码/可重试的条数不在对外文档里写死（计数是时点快照，一写就腐）', () => {
    for (const [label, text] of [
      ['API 手册', manualText],
      ['接入指南', guideText],
    ] as const) {
      const counted = [...text.matchAll(/\d+\s*种\s*(?:错误码|retryable|可重试)/g)].map(
        (m) => m[0],
      );
      expect(counted, `${label} 里出现写死的条数：${counted.join('、')}`).toEqual([]);
    }
  });

  it('⑥ registerWork 返回形态与 RegisterWorkResult 一致，旧 `Entry | null` 不得回流', () => {
    expect(manualText).not.toMatch(/WorkProjectionEntry\s*\|\s*null/);
    const example = manualText
      .split('\n')
      .find((l) => l.includes('registerWork(') && l.includes('await'));
    expect(example, '手册里找不到 registerWork 调用示例').toBeDefined();
    const tail = manualText.slice(manualText.indexOf(example ?? ''));
    expect(tail.slice(0, 400)).toContain('RegisterWorkResult');
  });

  it('⑦ run_code 兜底超时口径与安全执行包装一致（缺省 120s，不存在「默认 30s」）', () => {
    const src = readFileSync(CODE_EXEC_SRC, 'utf8');
    const decl = src.match(/const EXECUTION_TIMEOUT_MS\s*=\s*([\d_]+)\s*;/);
    expect(decl?.[1], 'codeExecutionProvider.ts 里找不到 EXECUTION_TIMEOUT_MS').toBeDefined();
    const truthMs = Number((decl?.[1] ?? '0').replace(/_/g, ''));
    expect(truthMs, 'EXECUTION_TIMEOUT_MS 解析失败').toBeGreaterThan(0);

    const block = section(
      manualText,
      'interface CodeExecutionOptions',
      'interface ICodeExecutionProvider',
    );
    expect(block, `CodeExecutionOptions 注释没写缺省 ${truthMs}`).toContain(String(truthMs));
    expect(block, 'CodeExecutionOptions 仍写「默认 30000」旧口径').not.toContain('30000');
  });
});

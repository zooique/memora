import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  MAX_PROJECT_RULES_TOTAL_BYTES,
  PROJECT_RULES_DIR,
  ProjectRulesManager,
  combineRuleSegments,
} from '../projectRules.js';

describe('ProjectRulesManager（固定目录 .memora/rules）', () => {
  let projectDir: string;
  let manager: ProjectRulesManager;

  beforeEach(async () => {
    projectDir = await mkdtemp(join(tmpdir(), 'memora-project-rules-'));
    manager = new ProjectRulesManager({ projectDir });
  });

  afterEach(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });

  async function writeRule(rel: string, content: string | Buffer): Promise<void> {
    const full = join(projectDir, PROJECT_RULES_DIR, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }

  it('目录不存在 ⇒ 零规则、listReadable=true、不抛错', async () => {
    await manager.refresh();
    expect(manager.contextBlock()).toBe('');
    expect(manager.report).toMatchObject({
      segment: '',
      rules: [],
      failures: [],
      dropped: [],
      listReadable: true,
      totalBytes: 0,
      limitBytes: MAX_PROJECT_RULES_TOTAL_BYTES,
    });
  });

  it('根目录与 3 层递归可读；第 4 层目录忽略并报告；未命中模式不进段', async () => {
    await writeRule(
      'always.md',
      '---\nalwaysApply: true\ndescription: "始终规则"\n---\n始终正文\n',
    );
    await writeRule(
      'a/glob.md',
      '---\nalwaysApply: false\nglobs: "*.ts, src/**/*.tsx"\n---\nGlob 正文\n',
    );
    await writeRule(
      'a/b/smart.md',
      '---\n alwaysApply: false\ndescription: "智能规则描述"\n---\n智能正文\n',
    );
    await writeRule('a/b/c/deep.md', '---\nalwaysApply: true\n---\n第三层正文\n');
    await writeRule('a/b/c/d/fourth.md', '---\nalwaysApply: true\n---\n第四层正文\n');
    await writeRule('manual.md', '---\nalwaysApply: false\n---\n手动正文\n');
    await writeRule('notes.txt', '---\nalwaysApply: true\n---\n非 md 文件\n');

    await manager.refresh();

    const report = manager.report!;
    expect(report.listReadable).toBe(true);
    expect(report.failures).toEqual([
      expect.objectContaining({
        source: '.memora/rules/a/b/c/d',
        reason: 'too-deep',
      }),
    ]);
    expect(report.rules.map((r) => r.source)).toEqual([
      '.memora/rules/a/b/c/deep.md',
      '.memora/rules/a/b/smart.md',
      '.memora/rules/a/glob.md',
      '.memora/rules/always.md',
      '.memora/rules/manual.md',
    ]);

    const deep = report.rules.find((r) => r.name === 'deep')!;
    const smart = report.rules.find((r) => r.name === 'smart')!;
    const glob = report.rules.find((r) => r.name === 'glob')!;
    const always = report.rules.find((r) => r.name === 'always')!;
    const manual = report.rules.find((r) => r.name === 'manual')!;
    expect(always).toMatchObject({ mode: 'always', applied: true, listed: false });
    expect(deep).toMatchObject({ mode: 'always', applied: true });
    expect(glob).toMatchObject({ mode: 'glob', applied: false });
    expect(smart).toMatchObject({ mode: 'smart', applied: false, listed: true });
    expect(manual).toMatchObject({ mode: 'manual', applied: false, listed: false });
    expect(report.rules.some((r) => r.source.endsWith('fourth.md'))).toBe(false);

    const segment = manager.contextBlock();
    expect(segment).toContain('始终正文');
    expect(segment).toContain('第三层正文');
    expect(segment).toContain('### 来源文件：.memora/rules/always.md');
    expect(segment).not.toContain('Glob 正文');
    expect(segment).not.toContain('智能正文');
    expect(segment).not.toContain('手动正文');
    expect(segment).not.toContain('第四层正文');
    expect(segment).not.toContain('alwaysApply:');
    expect(segment).toContain('- 智能规则描述（来源：.memora/rules/a/b/smart.md）');
  });

  it('globs 模式：输入提及匹配路径时注入正文；不匹配时不注入', async () => {
    await writeRule(
      'glob.md',
      '---\nalwaysApply: false\nglobs: "*.ts, src/**/*.tsx"\n---\nGlob 正文\n',
    );

    await manager.refresh('请修改 src/features/App.tsx 的样式');
    expect(manager.contextBlock()).toContain('Glob 正文');
    expect(manager.report!.rules[0]).toMatchObject({ mode: 'glob', applied: true });

    await manager.refresh('看看 docs/readme.md');
    expect(manager.contextBlock()).toBe('');
    expect(manager.report!.rules[0]).toMatchObject({ applied: false });
  });

  it('globs 无斜杠模式按文件名匹配；反斜杠输入归一', async () => {
    await writeRule('js.md', '---\nalwaysApply: false\nglobs: "*.js"\n---\nJS 正文\n');
    await manager.refresh('改一下 src\\legacy\\app.js');
    expect(manager.contextBlock()).toContain('JS 正文');
  });

  it('smart 模式：默认只列 description；被 @规则名 / @Rule 提及时注入正文', async () => {
    await writeRule(
      'smart.md',
      '---\nalwaysApply: false\ndescription: "涉及数据库迁移时遵守"\n---\n智能正文\n',
    );

    await manager.refresh('普通问题');
    expect(manager.contextBlock()).toContain('涉及数据库迁移时遵守');
    expect(manager.contextBlock()).not.toContain('智能正文');
    expect(manager.report!.rules[0]).toMatchObject({ mode: 'smart', applied: false, listed: true });

    await manager.refresh('请按 @smart 处理');
    expect(manager.contextBlock()).toContain('智能正文');
    expect(manager.contextBlock()).not.toContain('### 按需读取的规则');
    expect(manager.report!.rules[0]).toMatchObject({ applied: true, listed: false });

    await manager.refresh('请按 @Rule smart 处理');
    expect(manager.contextBlock()).toContain('智能正文');

    await manager.refresh('请按 @Rule: smart 处理');
    expect(manager.contextBlock()).toContain('智能正文');
  });

  it('@Rule <名> 语法只触发指定规则，不误触发名为 rule 的规则', async () => {
    await writeRule('rule.md', '---\nalwaysApply: false\n---\n名为 rule 的规则正文\n');
    await writeRule(
      'smart.md',
      '---\nalwaysApply: false\ndescription: "智能规则描述"\n---\n智能规则正文\n',
    );

    await manager.refresh('请按 @Rule smart 处理');
    expect(manager.contextBlock()).toContain('智能规则正文');
    expect(manager.contextBlock()).not.toContain('名为 rule 的规则正文');
    expect(manager.report!.rules.find((r) => r.name === 'rule')).toMatchObject({ applied: false });
  });

  it('manual 模式：默认不注入、不列出；被 @ 提及时注入', async () => {
    await writeRule('manual.md', '---\nalwaysApply: false\n---\n手动正文\n');

    await manager.refresh('普通问题');
    expect(manager.contextBlock()).toBe('');
    expect(manager.report!.rules[0]).toMatchObject({
      mode: 'manual',
      applied: false,
      listed: false,
    });

    await manager.refresh('请按 @manual 检查');
    expect(manager.contextBlock()).toContain('手动正文');
    expect(manager.report!.rules[0]).toMatchObject({ applied: true });
  });

  it('引号值 / globs 逗号拆分 / 嵌套目录别名提及都能解析', async () => {
    await writeRule(
      'a/b/quoted.md',
      '---\nalwaysApply: "true"\ndescription: "带空格 描述"\nglobs: "*.ts, src/**/*.ts"\n---\n引号规则正文\n',
    );
    await manager.refresh();
    const rule = manager.report!.rules[0]!;
    expect(rule).toMatchObject({
      alwaysApply: true,
      mode: 'always',
      description: '带空格 描述',
      globs: ['*.ts', 'src/**/*.ts'],
    });
    expect(manager.contextBlock()).toContain('引号规则正文');

    await writeRule(
      'a/b/onlyglob.md',
      '---\nalwaysApply: false\nglobs: "*.ts, src/**/*.ts"\ndescription: "带引号描述"\n---\n仅 Glob 正文\n',
    );
    await manager.refresh('按 @a/b/onlyglob 执行');
    expect(manager.contextBlock()).toContain('仅 Glob 正文');
  });

  it('坏文件头 / 非法 alwaysApply / 空正文进 failures，不注入', async () => {
    await writeRule('unclosed.md', '---\nalwaysApply: true\n未闭合正文\n');
    await writeRule('badbool.md', '---\nalwaysApply: yes\n---\n非法布尔正文\n');
    await writeRule('empty.md', '---\nalwaysApply: true\n---\n\n');
    await writeRule('plain.md', '没有 frontmatter 的规则正文\n');

    await manager.refresh();
    const report = manager.report!;
    expect(report.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: '.memora/rules/unclosed.md',
          reason: 'invalid-frontmatter',
        }),
        expect.objectContaining({
          source: '.memora/rules/badbool.md',
          reason: 'invalid-frontmatter',
        }),
        expect.objectContaining({ source: '.memora/rules/empty.md', reason: 'empty-body' }),
      ]),
    );
    expect(report.rules.map((r) => r.name)).toEqual(['plain']);
    expect(report.rules[0]).toMatchObject({ mode: 'manual', applied: false });
    expect(manager.contextBlock()).toBe('');
  });

  it('非法 globs 模式只判该条规则失败，不阻断其它规则', async () => {
    await writeRule('badglob.md', '---\nalwaysApply: false\nglobs: "[z-a]"\n---\n坏 Glob 正文\n');
    await writeRule('ok.md', '---\nalwaysApply: true\n---\n正常规则正文\n');

    await manager.refresh('检查 src/foo.ts');
    expect(manager.report!.failures).toEqual([
      expect.objectContaining({
        source: '.memora/rules/badglob.md',
        reason: 'invalid-frontmatter',
      }),
    ]);
    expect(manager.report!.rules.map((r) => r.name)).toEqual(['ok']);
    expect(manager.contextBlock()).toContain('正常规则正文');
    expect(manager.contextBlock()).not.toContain('坏 Glob 正文');
  });

  it('二进制 / 非文本 md 文件进 failures，不阻断其它规则', async () => {
    await writeRule('binary.md', Buffer.from([0x00, 0x01, 0x02, 0x41]));
    await writeRule('ok.md', '---\nalwaysApply: true\n---\n正常正文\n');

    await manager.refresh();
    expect(manager.report!.failures).toEqual([
      expect.objectContaining({ source: '.memora/rules/binary.md', reason: 'not-textual' }),
    ]);
    expect(manager.contextBlock()).toContain('正常正文');
    expect(manager.contextBlock()).not.toContain('binary');
  });

  it('总字节数按原始文件大小累计：超过 32KB 的靠后规则丢弃进 dropped，不阻断其余规则', async () => {
    const header = '---\nalwaysApply: true\n---\n';
    await writeRule('a.md', `${header}${'A'.repeat(20000)}\n`);
    await writeRule('b.md', `${header}${'B'.repeat(20000)}\n`);
    await writeRule('c.md', `${header}${'C'.repeat(100)}\n`);

    await manager.refresh();
    const report = manager.report!;
    expect(report.dropped).toEqual([
      expect.objectContaining({ source: '.memora/rules/b.md', reason: 'total-size-exceeded' }),
    ]);
    expect(report.totalBytes).toBeLessThanOrEqual(MAX_PROJECT_RULES_TOTAL_BYTES);
    expect(report.rules.map((r) => r.name)).toEqual(['a', 'c']);
    expect(manager.contextBlock()).toContain('AAAA');
    expect(manager.contextBlock()).toContain('CCCC');
    expect(manager.contextBlock()).not.toContain('BBBB');
  });

  it('combineRuleSegments 过滤空串并保持先后顺序', () => {
    expect(combineRuleSegments('', undefined, '   ', '新规则', '旧规则')).toBe('新规则\n\n旧规则');
  });
});

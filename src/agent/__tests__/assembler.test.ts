/**
 * assembler 单元测试 — Agent 组件组装器工厂函数
 *
 * 覆盖范围：
 *   - security 校验（pctx.security=null 抛 MemoraError）
 *   - 4 阶段组装成功 + 返回值完整性（AssembleOutput 12 个字段）
 *   - systemPromptPrefix 组装（personaPrompt 内部非空 + 当前时间注入）
 *   - skillManager 复用（existingSkillManager 注入 vs 新建）
 *   - 配置透传（activeRolePack / configDir / tracer / enableContextSummary）
 *
 * 测试范式：真实 InMemoryStorage + 真实 SecurityGuard + mock LlmProvider（chat 返回空 AsyncIterable）+
 * mock fileStore + configDir=undefined 走降级路径，聚焦组装逻辑而非各组件自身行为（各组件已有独立测试）。
 *
 * 设计约束：
 * - 生产代码禁止 @ts-ignore / as any / as unknown as（零例外）
 * - 测试 mock 允许 as unknown as（构造部分实现的 mock 对象，TS 社区惯例）
 * - 类型导入使用 import type
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assembleComponents,
  buildSystemPromptPrefix,
  buildEnvironmentContextBlock,
  buildWorkOrderContextBlock,
  buildDelegationRuleContextBlock,
} from '@/agent/assembler.js';
import type { AssembleInput, AgentHooks } from '@/agent/assembler.js';
import { InMemoryStorage } from '@/memory/inMemoryStorage.js';
import { SecurityGuard } from '@/security/pathGuard.js';
import { SkillManager } from '@/skill/skillManager.js';
import { MemoraError } from '@/utils/errors.js';
import { AGENT_EVENTS } from '@/utils/eventEmitter.js';
import type { LlmProvider } from '@/llm/provider.js';
import type { LlmChunk } from '@/llm/types.js';
import type { ProjectContext } from '@/memory/projectManager.js';
import type { Memory } from '@/memory/types.js';
import type { IWebSearchProvider } from '@/web-search/types.js';
import type { RoundEvidenceEvent } from '@/memory/roundStore.js';

// ─── 测试夹具 ─────────────────────────────────────────────

/** 临时项目根目录（每个 it 重建） */
let projectPath: string;
/** 真实 InMemoryStorage（pctx.index，组件依赖的真实存储） */
let storage: InMemoryStorage;
/** 真实 SecurityGuard（projectPath 在白名单内，confirmWrites=false 自动确认） */
let security: SecurityGuard;
/** mock provider（chat 返回空 AsyncIterable，assembleComponents 不调用 chat） */
let provider: LlmProvider;
/** mock backgroundProvider */
let backgroundProvider: LlmProvider;

beforeEach(async () => {
  // 创建临时项目目录
  projectPath = await mkdtemp(join(tmpdir(), 'memora-assembler-'));
  storage = new InMemoryStorage();
  security = new SecurityGuard(projectPath, projectPath);
  provider = createMockProvider('mock-provider');
  backgroundProvider = createMockProvider('mock-background');
});

afterEach(async () => {
  // 清理临时目录
  await rm(projectPath, { recursive: true, force: true });
});

/**
 * 构造 mock LlmProvider
 *
 * chat 返回空 AsyncIterable（assembleComponents 不调用 chat，
 * 但 WorkProjectionManager 等构造时会存储 provider 引用）
 *
 * @param name - provider 名称
 * @returns mock LlmProvider
 */
function createMockProvider(name: string): LlmProvider {
  const chatMock = vi.fn().mockImplementation(() => {
    return (async function* () {
      yield { content: '' } as LlmChunk;
    })();
  });
  return { name, chat: chatMock } as unknown as LlmProvider;
}

/**
 * 构造最小 AssembleInput
 * @param overrides - 字段覆写
 * @returns 完整 AssembleInput
 */
function createInput(overrides: Partial<AssembleInput> = {}): AssembleInput {
  return {
    provider,
    backgroundProvider,
    projectPath,
    configDir: undefined,
    activeRolePack: undefined,
    maxContextTokens: 1000,
    sessionStore: undefined,
    tracer: undefined,
    messages: undefined,
    enableContextSummary: false,
    rolePackTeams: [], // AgentConfig 收敛后必传；直构测试显式空数组
    existingSkillManager: null,
    ...overrides,
  };
}

/**
 * 构造最小 ProjectContext（Partial 断言，仅提供 assembler 用到的字段）
 * @param overrides - 字段覆写
 * @returns 完整 ProjectContext
 */
function createPctx(overrides: Partial<ProjectContext> = {}): ProjectContext {
  return {
    projectPath,
    projectName: 'test-project',
    memoraDir: projectPath,
    index: storage,
    security,
    bootstrapMemories: [],
    ...overrides,
  } as ProjectContext;
}

// ─── security 校验 ────────────────────────────────────────

describe('assembleComponents', () => {
  describe('security 校验', () => {
    it('pctx.security=null 抛 MemoraError（显式校验）', async () => {
      // 安全守卫未注入时，组装器应在起点抛错，避免后续组件拿到 null security
      const pctx = createPctx({ security: null });
      await expect(assembleComponents(pctx, createInput())).rejects.toThrow(MemoraError);
    });

    it('错误信息包含排查建议', async () => {
      // configError 的第三参数是排查建议数组，错误消息应包含可检索的关键词
      const pctx = createPctx({ security: null });
      try {
        await assembleComponents(pctx, createInput());
        expect.fail('应抛 MemoraError');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        const msg = (err as MemoraError).message;
        // 错误消息应包含 security guard 关键词，便于日志检索
        expect(msg).toContain('security guard');
      }
    });
  });

  // ─── 组装成功 + 返回值完整性 ────────────────────────────

  describe('组装成功 + 返回值完整性', () => {
    it('返回 AssembleOutput 包含全部 15 个字段', async () => {
      const output = await assembleComponents(createPctx(), createInput());

      // 15 个字段全部存在（history/loop/toolExec/backgroundTasks/
      // workProjection/residentRules/projectRules/skillManager/memoryInspector/roundSummaryGenerator/
      // sessionArchiver/textPolisher/rolePackManager/
      // sessionManager——由组装器创建，先于 loop/
      // contextPreparer）
      const expectedKeys = [
        'history',
        'loop',
        'toolExec',
        'backgroundTasks',
        'workProjection',
        'residentRules',
        'projectRules',
        'skillManager',
        'memoryInspector',
        'roundSummaryGenerator',
        'sessionArchiver',
        'textPolisher',
        'rolePackManager',
        'sessionManager',
        'contextPreparer',
      ];
      expect(Object.keys(output).sort()).toEqual(expectedKeys.sort());
    });

    it('所有组件实例均已创建（非 undefined/null）', async () => {
      const output = await assembleComponents(createPctx(), createInput());
      // 逐一验证组件实例存在
      expect(output.history).toBeDefined();
      expect(output.loop).toBeDefined();
      expect(output.toolExec).toBeDefined();
      expect(output.workProjection).toBeDefined();
      expect(output.residentRules).toBeDefined();
      expect(output.projectRules).toBeDefined();
      expect(output.skillManager).toBeDefined();
      expect(output.memoryInspector).toBeDefined();
      expect(output.rolePackManager).toBeDefined();
      expect(output.sessionManager).toBeDefined();
    });
  });

  // ─── 项目规则层装配（fail-closed 闸）───────────────

  describe('项目规则层装配（fail-closed 闸）', () => {
    /**
     * 写一份含 resident=true 条目的投影清单 + 对应正文文件（均在临时项目根内，通过路径守卫）
     */
    function writeResidentFixture(): void {
      writeFileSync(
        join(projectPath, 'agent-rules.md'),
        '# 项目规则\n- 本仓库文档一律用中文\n',
        'utf-8',
      );
      writeFileSync(
        join(projectPath, 'work-projections.json'),
        JSON.stringify([
          // resident 只认布尔 true（字符串 "true" 视为未开启，设计 §10 已定边界）
          { name: 'rules', description: '项目规则', source: 'agent-rules.md', resident: true },
        ]),
        'utf-8',
      );
    }

    it('workspaceTrusted 缺省 ⇒ 项目规则层不装配、不读正文（fail-closed）', async () => {
      writeResidentFixture();
      const output = await assembleComponents(createPctx(), createInput());
      // 非 true 一律按未信任：装配期首次求值也必须是空段（不能「看起来能跑」再拒）
      expect(output.residentRules.contextBlock()).toBe('');
    });

    it('workspaceTrusted: true ⇒ 装配期首次求值即注入正文，且项目规则条目从索引块剔除', async () => {
      writeResidentFixture();
      const output = await assembleComponents(
        createPctx(),
        createInput({ workspaceTrusted: true }),
      );
      expect(output.residentRules.contextBlock()).toContain('本仓库文档一律用中文');
      // §4.4：项目规则条目不留索引块（否则同一对象两种描述 + 诱导二次 read_file）
      expect(output.workProjection.contextBlock()).toBe('');
    });

    it('固定目录 `.memora/rules` 不依赖 workspaceTrusted：文件头 alwaysApply: true 即注入正文', async () => {
      mkdirSync(join(projectPath, '.memora', 'rules', 'sub'), { recursive: true });
      writeFileSync(
        join(projectPath, '.memora', 'rules', 'always.md'),
        '---\nalwaysApply: true\ndescription: 固定目录规则\n---\n固定目录规则正文\n',
        'utf-8',
      );
      writeFileSync(
        join(projectPath, '.memora', 'rules', 'sub', 'smart.md'),
        '---\nalwaysApply: false\ndescription: 数据库迁移规则\n---\n智能规则正文\n',
        'utf-8',
      );
      const output = await assembleComponents(createPctx(), createInput());
      const segment = output.projectRules.contextBlock();
      expect(segment).toContain('固定目录规则正文');
      expect(segment).not.toContain('智能规则正文');
      expect(segment).toContain('数据库迁移规则');
      expect(output.projectRules.report?.rules.map((r) => r.mode)).toEqual(['always', 'smart']);
    });
  });

  // ─── skillManager 复用 ─────────────────────────────────

  describe('skillManager 复用', () => {
    it('existingSkillManager=null 时新建 SkillManager 实例', async () => {
      const output = await assembleComponents(
        createPctx(),
        createInput({ existingSkillManager: null }),
      );
      // 返回值应是新建的 SkillManager 实例
      expect(output.skillManager).toBeInstanceOf(SkillManager);
    });

    it('existingSkillManager 提供时复用同一引用（避免重复 load）', async () => {
      // 首次组装创建 skillManager，二次组装传入已创建的实例应复用
      const first = await assembleComponents(createPctx(), createInput());
      const existing = first.skillManager;

      const second = await assembleComponents(
        createPctx(),
        createInput({ existingSkillManager: existing }),
      );
      // 返回值应严格等于传入引用（=== 引用相等）
      expect(second.skillManager).toBe(existing);
    });
  });

  // ─── 技能可见集两通道同源（回归护栏）─────────────
  //
  // 背景（复核实锤）：同一份「模型可看到的技能集」有两个交付通道 ——
  //   ① L1 枚举 `SkillManager.buildSkillList()`（写进 system prompt）
  //   ② `list_skills` 工具（assembler 注入 toolExec.listSkills 回调，>50 技能时的动态查询）
  // 若禁用过滤只落到 ①、② 仍只过滤 description（自写 filter）——
  // 而该处注释早已自称「两通道过滤标准必须一致」——注释声明与实现不同源，即本仓定义的「伤」。
  // 后果：模型改用 list_skills 时仍能看到并激活已禁用技能，禁用形同虚设且静默。
  //
  // 契约 = 两侧共用唯一真理源 `SkillManager.listAvailable()`；本组直接打真实工具链
  // （assembleComponents → toolExec.execute('list_skills')），确保任一侧回退自写 filter 即变红。

  describe('技能可见集两通道同源（L1 枚举 ≡ list_skills 工具）', () => {
    /**
     * 建一个隔离的技能 home：<home>/skills/ 下 a（有描述）/ b（有描述）/ nodesc（缺描述）
     * @returns 临时 home 绝对路径（调用方负责清理）
     */
    async function makeSkillHome(): Promise<string> {
      const home = await mkdtemp(join(tmpdir(), 'memora-assembler-skillhome-'));
      const dir = join(home, 'skills');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'a.md'), '---\nname: a\ndescription: 技能A\n---\n正文A', 'utf-8');
      writeFileSync(join(dir, 'b.md'), '---\nname: b\ndescription: 技能B\n---\n正文B', 'utf-8');
      // 缺 description：渐进披露层面不可用，两通道都不该出现
      writeFileSync(join(dir, 'nodesc.md'), '---\nname: nodesc\n---\n正文', 'utf-8');
      return home;
    }

    it('禁用技能在 list_skills 工具通道同样不出现（与 L1 枚举同集合）', async () => {
      const home = await makeSkillHome();
      try {
        const output = await assembleComponents(
          createPctx(),
          createInput({ existingSkillManager: new SkillManager(home), disabledSkills: ['a'] }),
        );

        // 通道 ②：真实工具链（execute 分派 → toolExec.listSkills 回调）
        const listed = await output.toolExec.execute('list_skills', '{}');

        // 若此处仍列出 a（工具侧只过滤 description）→ 断言变红
        expect(listed).not.toContain('- a：');
        expect(listed).toContain('- b：');

        // 同源断言：通道 ① 与 ② 必须看到同一集合（判据一旦分叉即双轨镜像）
        const l1 = output.skillManager.buildSkillList();
        expect(l1).not.toContain('- a：');
        expect(l1).toContain('- b：');
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    it('缺 description 的技能在 list_skills 工具通道同样不出现（G22 判据同点）', async () => {
      const home = await makeSkillHome();
      try {
        // 与上例对照：不设禁用集，只留「可用性」一条判据生效
        const output = await assembleComponents(
          createPctx(),
          createInput({ existingSkillManager: new SkillManager(home) }),
        );

        const listed = await output.toolExec.execute('list_skills', '{}');
        expect(listed).not.toContain('nodesc');
        // 同源：两判据都收口在 listAvailable，a/b 仍正常可见（防「一刀切清空」假绿）
        expect(listed).toContain('- a：');
        expect(listed).toContain('- b：');
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    it('技能挂载过滤在 list_skills 工具通道同样生效（与 L1 枚举同集合 · S1a）', async () => {
      const home = await makeSkillHome();
      const userDir = await mkdtemp(join(tmpdir(), 'memora-assembler-userskills-'));
      writeFileSync(join(userDir, 'c.md'), '---\nname: c\ndescription: 技能C\n---\n正文C', 'utf-8');
      writeFileSync(join(userDir, 'd.md'), '---\nname: d\ndescription: 技能D\n---\n正文D', 'utf-8');
      try {
        // 装配期注入挂载清单（生产顺序：宿主先装配、再 loadExtraDir 挂用户级目录）
        const output = await assembleComponents(
          createPctx(),
          createInput({ existingSkillManager: new SkillManager(home), skillMounts: ['c'] }),
        );
        await output.skillManager.loadExtraDir(userDir, 'user');

        // 通道 ②：真实工具链；通道 ①：L1 枚举——未挂载的用户级技能 d 两侧都不得出现
        const listed = await output.toolExec.execute('list_skills', '{}');
        expect(listed).toContain('- c：');
        expect(listed).not.toContain('- d：');
        const l1 = output.skillManager.buildSkillList();
        expect(l1).toContain('- c：');
        expect(l1).not.toContain('- d：');
        // 内置技能 a/b 不在池内，不受挂载过滤（挂载只约束用户级）
        expect(listed).toContain('- a：');
        expect(l1).toContain('- a：');
      } finally {
        await rm(home, { recursive: true, force: true });
        await rm(userDir, { recursive: true, force: true });
      }
    });
  });

  // ─── run_skill_script cwd 供给（SKILL-CWD-1 回归护栏）────
  //
  // 背景（2026-10-14 实锤）：assembler 两分支曾把 cwd 传 undefined → spawnOptions 不设 cwd →
  // 子进程继承宿主进程 cwd（VS Code 安装目录）→ 技能脚本相对路径写文件可逃出项目根。
  // 护栏口径：真实 spawn 端到端（与 skillScriptRunner-exec 同范式），断言子进程实际 cwd = 项目根；
  // 修复回退（传回 undefined）时子进程继承 vitest cwd ≠ 临时项目目录 → 断言红。
  // 未覆盖面如实登记：仅锚住全局技能分支——角色包分支夹具需完整 pack manifest + layer3 扫描链，
  // 成本高且两分支同函数同供给源，角色包分支回归由台账收据登记而非本测试覆盖。

  describe('run_skill_script cwd 供给（SKILL-CWD-1）', () => {
    it('技能脚本 process.cwd() = 项目根（真实 spawn，非宿主进程 cwd）', async () => {
      // 文件夹形态技能：skills/cwd-probe/SKILL.md + scripts/cwd-probe.mjs（L3 可发现）
      const home = await mkdtemp(join(tmpdir(), 'memora-assembler-skillhome-'));
      const skillDir = join(home, 'skills', 'cwd-probe');
      mkdirSync(join(skillDir, 'scripts'), { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        '---\nname: cwd-probe\ndescription: cwd 探针技能\n---\n正文',
        'utf-8',
      );
      // 探针脚本：打印自身工作目录（真实子进程，无 mock 层）
      writeFileSync(
        join(skillDir, 'scripts', 'cwd-probe.mjs'),
        'process.stdout.write(process.cwd());',
        'utf-8',
      );
      try {
        const output = await assembleComponents(
          createPctx(),
          createInput({ existingSkillManager: new SkillManager(home) }),
        );
        const result = await output.toolExec.execute(
          'run_skill_script',
          JSON.stringify({ skill_name: 'cwd-probe', script_path: 'cwd-probe.mjs' }),
        );
        // 判据：子进程实际 cwd（stdout 实测值）落在项目根——修复回退即红
        expect(result).toContain(projectPath);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });
  });

  // ─── run_skill_script 路径解析同源（CMD-1-CONTENT 守卫）────
  //
  // 裁决面（resolveSkillScript，供 toolExecutor 读正文）与执行面（runSkillScript）
  // 必须解析到**同一个文件**——两面各写一遍解析顺序 = 裁决读 A、执行跑 B 的漂移
  // （最坏形态：裁决读的是无害脚本，执行的却是被替换的同名恶意脚本）。
  // 本组用例以真实技能目录 + 真实 spawn 钉死：resolver 返的路径 == 执行实际 spawn 的文件。
  //
  // 覆盖 = 两个分支 + 一条优先级：
  //   ① 全局池分支（<home>/skills/<name>/SKILL.md）
  //   ② 角色包分支（<configDir>/role-packs/<pack>/skills/<name>/SKILL.md）
  //   ③ 优先级：技能名两侧并存时，角色包必须压过全局池
  //
  // 为什么 ③ 必须单独锚：①② 共用同一个 resolveSkillScriptTarget 函数 ⇒「两面读不同文件」
  // 结构性不可能（没有第二份实现可漂移），但**解析顺序不在同源守卫的射程内**——把两个 if
  // 对调，两面依然一致（一致地取错分支），同源断言不会红。故用「两侧同名、脚本内容不同」
  // 让顺序错误表现为执行到错分支的标记，而不是靠读代码推断顺序正确。

  describe('run_skill_script 路径解析同源（CMD-1-CONTENT）', () => {
    it('resolveSkillScript 返的路径 = 执行实际 spawn 的文件', async () => {
      const home = await mkdtemp(join(tmpdir(), 'memora-assembler-resolve-'));
      const skillDir = join(home, 'skills', 'resolve-probe');
      const scriptsDir = join(skillDir, 'scripts');
      mkdirSync(scriptsDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        '---\nname: resolve-probe\ndescription: 解析同源探针\n---\n正文',
        'utf-8',
      );
      writeFileSync(
        join(scriptsDir, 'probe.mjs'),
        "process.stdout.write('RESOLVER-SAME-FILE');",
        'utf-8',
      );
      try {
        const output = await assembleComponents(
          createPctx(),
          createInput({ existingSkillManager: new SkillManager(home) }),
        );
        // ① 裁决面：返绝对路径，落在技能 scripts/ 下（存在性由解析器自身保证）
        const resolved = output.toolExec.resolveSkillScript?.('resolve-probe', 'probe.mjs');
        expect(resolved).toBe(join(scriptsDir, 'probe.mjs'));
        // ② 执行面：spawn 的正是该文件（标记只存在于 probe.mjs）
        const result = await output.toolExec.execute(
          'run_skill_script',
          JSON.stringify({ skill_name: 'resolve-probe', script_path: 'probe.mjs' }),
        );
        expect(result).toContain('RESOLVER-SAME-FILE');
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    it('解析不到（未登记脚本）⇒ 两面同判 null（不造第二语义）', async () => {
      const home = await mkdtemp(join(tmpdir(), 'memora-assembler-resolve-miss-'));
      const skillDir = join(home, 'skills', 'resolve-probe');
      mkdirSync(join(skillDir, 'scripts'), { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        '---\nname: resolve-probe\ndescription: 解析同源探针\n---\n正文',
        'utf-8',
      );
      try {
        const output = await assembleComponents(
          createPctx(),
          createInput({ existingSkillManager: new SkillManager(home) }),
        );
        // 未登记的脚本：resolver 与执行面都返 null ⇒ 裁决不传正文 + 执行报 NOT_FOUND
        expect(output.toolExec.resolveSkillScript?.('resolve-probe', 'missing.mjs')).toBeNull();
        const result = await output.toolExec.execute(
          'run_skill_script',
          JSON.stringify({ skill_name: 'resolve-probe', script_path: 'missing.mjs' }),
        );
        expect(result).toContain('[ERR:TOOL:NOT_FOUND]');
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    /**
     * 造一个单技能角色包（文件夹形态，才拥有 layer3 归属权）
     *
     * 落盘形状：<configDir>/role-packs/<pack>/manifest.json + skills/<skill>/SKILL.md
     * + skills/<skill>/scripts/<script>。manifest.skills.file 必须写成**包内相对路径**
     * （正斜杠）——扫出来的条目按 file 精确匹配白名单，写错 = 技能被静默滤掉、
     * 角色包分支退化成「解析不到」而让断言以错误的原因变绿/变红。
     *
     * @returns 脚本目录绝对路径（供断言 resolver 返值与之相等）
     */
    function writeRolePack(opts: {
      configDir: string;
      packName: string;
      skillName: string;
      scriptName: string;
      scriptBody: string;
    }): { scriptsDir: string } {
      const packDir = join(opts.configDir, 'role-packs', opts.packName);
      const skillDir = join(packDir, 'skills', opts.skillName);
      const scriptsDir = join(skillDir, 'scripts');
      mkdirSync(scriptsDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        `---\nname: ${opts.skillName}\ndescription: 角色包解析同源探针\n---\n正文`,
        'utf-8',
      );
      writeFileSync(join(scriptsDir, opts.scriptName), opts.scriptBody, 'utf-8');
      writeFileSync(
        join(packDir, 'manifest.json'),
        JSON.stringify(
          {
            name: opts.packName,
            formatVersion: '1.0.0',
            skills: [{ file: `skills/${opts.skillName}/SKILL.md`, name: opts.skillName }],
          },
          null,
          2,
        ),
        'utf-8',
      );
      return { scriptsDir };
    }

    it('角色包分支：resolver 返角色包内脚本路径 = 执行实际 spawn 的文件', async () => {
      const root = await mkdtemp(join(tmpdir(), 'memora-assembler-pack-'));
      const configDir = join(root, 'cfg');
      const { scriptsDir } = writeRolePack({
        configDir,
        packName: 'pack-probe',
        skillName: 'pack-probe-skill',
        scriptName: 'probe.mjs',
        scriptBody: "process.stdout.write('PACK-BRANCH-SAME-FILE');",
      });
      try {
        const output = await assembleComponents(
          createPctx(),
          createInput({ configDir, activeRolePack: 'pack-probe' }),
        );
        // 前置守卫：角色包确已激活且技能已登记进 layer3 白名单（activeRolePack 与 manifest.name
        // 不匹配时 load 会静默落兜底包 ⇒ 没有这条，后面的断言可能因「包根本没加载」
        // 而以解析不到的结果通过/失败，测的就不是同源而是加载）
        expect(output.rolePackManager.getSkillScriptPath('pack-probe-skill', 'probe.mjs')).toBe(
          join(scriptsDir, 'probe.mjs'),
        );
        // ① 裁决面：返角色包内绝对路径
        expect(output.toolExec.resolveSkillScript?.('pack-probe-skill', 'probe.mjs')).toBe(
          join(scriptsDir, 'probe.mjs'),
        );
        // ② 执行面：spawn 的正是该文件（标记只存在于角色包那份 probe.mjs）
        const result = await output.toolExec.execute(
          'run_skill_script',
          JSON.stringify({ skill_name: 'pack-probe-skill', script_path: 'probe.mjs' }),
        );
        expect(result).toContain('PACK-BRANCH-SAME-FILE');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('优先级：同名技能两侧并存 ⇒ 角色包压过全局池（两面同判同一份）', async () => {
      const root = await mkdtemp(join(tmpdir(), 'memora-assembler-priority-'));
      // 全局池同名技能（标记 GLOBAL-WINS）
      const home = join(root, 'home');
      const globalSkillDir = join(home, 'skills', 'dup-probe');
      mkdirSync(join(globalSkillDir, 'scripts'), { recursive: true });
      writeFileSync(
        join(globalSkillDir, 'SKILL.md'),
        '---\nname: dup-probe\ndescription: 全局同名探针\n---\n正文',
        'utf-8',
      );
      writeFileSync(
        join(globalSkillDir, 'scripts', 'probe.mjs'),
        "process.stdout.write('GLOBAL-WINS');",
        'utf-8',
      );
      // 角色包同名技能（标记 PACK-WINS）
      const configDir = join(root, 'cfg');
      const { scriptsDir } = writeRolePack({
        configDir,
        packName: 'pack-a',
        skillName: 'dup-probe',
        scriptName: 'probe.mjs',
        scriptBody: "process.stdout.write('PACK-WINS');",
      });
      try {
        const output = await assembleComponents(
          createPctx(),
          createInput({
            configDir,
            activeRolePack: 'pack-a',
            existingSkillManager: new SkillManager(home),
          }),
        );
        // 两侧都必须真的装载到**且脚本可解析**（缺一侧本用例就退化成单分支，测不到顺序）：
        // 全局池一份 + 角色包一份，同一个技能名、两份不同内容的脚本
        expect(output.skillManager.get('dup-probe')).toBeTruthy();
        expect(output.skillManager.getScriptPath('dup-probe', 'probe.mjs')).toBe(
          join(globalSkillDir, 'scripts', 'probe.mjs'),
        );
        expect(output.rolePackManager.getSkillScriptPath('dup-probe', 'probe.mjs')).toBe(
          join(scriptsDir, 'probe.mjs'),
        );
        // ① 裁决面取角色包那份
        expect(output.toolExec.resolveSkillScript?.('dup-probe', 'probe.mjs')).toBe(
          join(scriptsDir, 'probe.mjs'),
        );
        // ② 执行面跑的就是角色包那份——两个 if 顺序若被对调，这里吐 GLOBAL-WINS
        const result = await output.toolExec.execute(
          'run_skill_script',
          JSON.stringify({ skill_name: 'dup-probe', script_path: 'probe.mjs' }),
        );
        expect(result).toContain('PACK-WINS');
        expect(result).not.toContain('GLOBAL-WINS');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  // ─── 配置透传 ──────────────────────────────────────────

  describe('配置透传', () => {
    it('activeRolePack 透传到 RolePackManager.load（角色不存在走降级）', async () => {
      // 传入不存在的 activeRolePack，RolePackManager 应降级到默认角色，组装仍成功
      const output = await assembleComponents(
        createPctx(),
        createInput({ activeRolePack: '不存在的角色包' }),
      );
      // rolePackPrompt 仅内部使用，通过 systemPromptPrefix 间接消费
      expect(output.rolePackManager).toBeDefined();
    });

    it('tracer 注入时组装成功（AgentLoop 接收 tracer）', async () => {
      // 传入 mock tracer，AgentLoop 构造时应接收并存储
      const mockTracer = {
        startSpan: vi.fn().mockReturnValue({
          setAttribute: vi.fn(),
          end: vi.fn(),
          recordException: vi.fn(),
        }),
      };
      const output = await assembleComponents(
        createPctx(),
        createInput({ tracer: mockTracer as unknown as AssembleInput['tracer'] }),
      );
      expect(output.loop).toBeDefined();
    });

    it('enableContextSummary=true 时组装成功', async () => {
      // 开启上下文摘要，AgentLoop 构造时接收
      const output = await assembleComponents(
        createPctx(),
        createInput({ enableContextSummary: true }),
      );
      expect(output.loop).toBeDefined();
    });

    it('denyTools 透传到执行器：toolExec.list 与 system prompt 两侧都不含 deny 项', async () => {
      // 装配链路：AgentOptions.denyTools → assembleComponents → toolExec.setDenyTools
      // → loop 的 toolDefinitions 快照（toolExec.list）→ 提示词工具清单。
      const output = await assembleComponents(
        createPctx(),
        createInput({ denyTools: ['write_file', 'ask_user'] }),
      );
      const names = output.toolExec.list.map((t) => t.name);
      expect(names).not.toContain('write_file');
      expect(names).not.toContain('ask_user');
      expect(names).toContain('read_file');
      const prompt = output.loop.getMessages()[0]!.content;
      expect(prompt).not.toContain('write_file');
      expect(prompt).not.toContain('ask_user');
      expect(prompt).toContain('read_file');
    });

    it('imageReadPort 透传执行面：toolExec.execute(read_image) 真实调用宿主端口（区别于只看暴露面）', async () => {
      // 装配链路：AssembleInput.imageReadPort → toolExec.setImageReadPort → BuiltinToolHandlers.readImage。
      // 只断言 toolExec.list / loop 暴露面拦不住这类漏注入（暴露面还可能受视觉位裁剪影响），
      // 因此这里经 execute 走完整执行面：端口被真实调到，才算「执行面拿到了端口」。
      await writeFile(join(projectPath, 'pic.png'), 'not-a-real-png');
      const port = vi.fn(async (_abs: string) => ({
        ok: true as const,
        // 最小合法 ImageRef：只给 handler 拼结果文案用，不代表真实图片校验
        ref: {
          sha256: 'sha-test',
          mime: 'image/png',
          bytes: 68,
          width: 1,
          height: 1,
          name: 'pic.png',
        },
      }));

      const output = await assembleComponents(createPctx(), createInput({ imageReadPort: port }));
      const text = await output.toolExec.execute('read_image', JSON.stringify({ path: 'pic.png' }));

      // 端口收到的是解析后的绝对路径，且只调用一次
      expect(port).toHaveBeenCalledTimes(1);
      expect(port).toHaveBeenCalledWith(join(projectPath, 'pic.png'));
      // 结果文本来自端口返回的 ref，证明执行链真的走到了宿主实现而非本地降级
      expect(text).toContain('已读取图片 pic.png');
    });
  });

  // ─── bootstrapMemories 透传 ────────────────────────────

  describe('bootstrapMemories 透传', () => {
    it('bootstrapMemories 非空时组装成功（AgentLoop 接收）', async () => {
      // 预置启动记忆，AgentLoop 构造时应接收
      const bootstrapMemory: Memory = {
        id: 'test:bootstrap-1',
        content: '用户偏好简洁回复',
        source: 'rule',
        name: 'concise-reply',
        createdAt: '2026-06-27T10:00:00.000Z',
        accessedAt: '2026-06-27T10:00:00.000Z',
      };
      const pctx = createPctx({ bootstrapMemories: [bootstrapMemory] });

      const output = await assembleComponents(pctx, createInput());
      expect(output.loop).toBeDefined();
    });
  });

  // ─── 会议逐步切换 ────────────────────────

  describe('会议逐步切换：getTaskTable 驱动装配视角钩子', () => {
    it('taskTable 每次注入都触发 applyActivePlanItemAssembly，active 任务项推进后仍触发', async () => {
      // 缺陷形态：若装配视角只在 prepare.run 设一次 → 后继 step 换角色不生效。
      // 此测试验证「任务表每轮注入 → applyActivePlanItemAssembly 钩子」的装配导线已接上
      //（真实 Agent 中该钩子由 applyActivePlanItemAssemblyIfChanged 实现换角色；
      //  resolveRoundAssemblyRole / setRoundAssemblyRole 的判定由 rolePackManager.test 会议机制用例覆盖）。
      const applyActivePlanItemAssembly = vi.fn();
      const output = await assembleComponents(
        createPctx(),
        createInput({
          hooks: {
            emit: vi.fn(),
            isChatBusy: () => false,
            requestPause: vi.fn(),
            applyActivePlanItemAssembly,
          },
        }),
      );
      // 建立会话检查点（writePlan 依赖 checkpoint 已建）
      output.sessionManager.createCheckpoint();
      // 预置多步会议计划：组员1 与组员2 各一项（均带 rolePack）
      output.sessionManager.writePlan('overwrite', [
        { description: '组员1发言', rolePack: '组员1' },
        { description: '组员2发言', rolePack: '组员2' },
      ]);
      // 首次注入：应触发钩子（随当前 active step）
      output.loop.getTaskTable!();
      expect(applyActivePlanItemAssembly).toHaveBeenCalledTimes(1);
      // 组员1 发言完成 → 推进到组员2（active step 切换）
      const cp = output.sessionManager.getCheckpoint()!;
      const step1 = cp.plan.find((s) => s.description === '组员1发言')!;
      expect(output.sessionManager.updatePlanItemStatus(step1.id, 'done')).toBe(true);
      // 第二次注入：active step 已推进，钩子仍每轮触发（装配视角可随之切换）
      output.loop.getTaskTable!();
      expect(applyActivePlanItemAssembly).toHaveBeenCalledTimes(2);
    });

    it('无 checkpoint 时 getTaskTable 不触发装配视角钩子（短路）', async () => {
      // 保护性断言：checkpoint 未建立时任务表为空，钩子不应被调用（避免空转）
      const applyActivePlanItemAssembly = vi.fn();
      const output = await assembleComponents(
        createPctx(),
        createInput({
          hooks: {
            emit: vi.fn(),
            isChatBusy: () => false,
            requestPause: vi.fn(),
            applyActivePlanItemAssembly,
          },
        }),
      );
      // 未 createCheckpoint → getCheckpoint 为空 → getTaskTable 返回 '' 且不触发钩子
      expect(output.loop.getTaskTable!()).toBe('');
      expect(applyActivePlanItemAssembly).not.toHaveBeenCalled();
    });
  });

  // ─── 任务表未完成硬约束 ─────────────────────

  describe('任务表未完成硬约束（P3，2026-09-22）', () => {
    it('存在未完成任务项时 getTaskTable 追加「不得收尾」执行约束（首行进度契约不变）', async () => {
      const output = await assembleComponents(
        createPctx(),
        createInput({ hooks: { emit: vi.fn(), isChatBusy: () => false, requestPause: vi.fn() } }),
      );
      output.sessionManager.createCheckpoint();
      output.sessionManager.writePlan('overwrite', [
        { description: '步骤一' },
        { description: '步骤二' },
      ]);
      const table = output.loop.getTaskTable!();
      // 首行 [任务进度: 契约不可变（loop 替换式注入靠此前缀清理旧表）
      expect(table).toContain('[任务进度: 0/2');
      // 未完成 → 追加硬约束（防止 LLM 提前纯文本收尾，真实故障轮实证）
      expect(table).toContain('（执行约束，非历史信息）仍有任务项未标记「已完成」');
      expect(table).toContain('task_table_update');
      // 中止路径必须指向 task_table_update（唯一能改状态的工具：task_table_write 任何 mode 都不改 status）；
      // 且不得残留已废的旧 mode 词与 task_table_write 误引（TASKTABLE-NAME-1 收口：本 nudge 曾写 task_table_write (update)）
      expect(table).toContain('标记为 blocked');
      expect(table).not.toContain('(update)');
      expect(table).not.toContain('task_table_write');
    });

    it('全部任务项 done 时不追加约束（正常收尾不干扰）', async () => {
      const output = await assembleComponents(
        createPctx(),
        createInput({ hooks: { emit: vi.fn(), isChatBusy: () => false, requestPause: vi.fn() } }),
      );
      output.sessionManager.createCheckpoint();
      output.sessionManager.writePlan('overwrite', [{ description: '单步完成' }]);
      const cp = output.sessionManager.getCheckpoint()!;
      expect(output.sessionManager.updatePlanItemStatus(cp.plan[0]!.id, 'done')).toBe(true);
      const table = output.loop.getTaskTable!();
      expect(table).toContain('已完成');
      expect(table).not.toContain('（执行约束');
    });
  });

  // ─── web_search 观测留痕接线（SEARCH-QUALITY-1 P1-1） ───

  describe('web_search 观测留痕接线', () => {
    it('toolExec 观察者 → loop.recordWebSearchEvidence → appendRoundEvidence（摘线即红）', async () => {
      // 缺陷形态：三个部件各自就位但装配线漏接 → 搜索照跑、证据归零（重启即失忆）。
      // 本测试锁 createAgentLoopAndDeps 内的 setSearchResultObserver 接线：
      // 走真实 toolExec.execute('web_search') 触发观察者，验证事件直达 loop 侧证据钩子。
      const searchProvider: IWebSearchProvider = {
        search: vi
          .fn()
          .mockResolvedValue([
            { title: '架构标题', url: 'https://a.com/1', snippet: '摘要', endpoint: 'Bing' },
          ]),
      };
      const output = await assembleComponents(
        createPctx(),
        createInput({ webSearchProvider: searchProvider }),
      );

      // 收集 loop 侧证据事件（替换装配侧 sink：只验证接线两端——观察者在位 + 事件构造正确；
      // sink 归属 history.appendEvidence 的既有行为由 roundEvidence/messageHistory 测试覆盖）
      const evidence: RoundEvidenceEvent[] = [];
      output.loop.appendRoundEvidence = (ev) => evidence.push(ev);

      // 第 5 参 toolCallId 透传：锁「工具调用唯一 ID → 证据 payload.toolCallId」全链，
      // 使宿主渲染能把证据唯一配对回 tool_start（替代 query 文本启发式）
      await output.toolExec.execute(
        'web_search',
        JSON.stringify({ query: 'memora 架构' }),
        undefined,
        undefined,
        'call-integration',
      );

      expect(evidence).toHaveLength(1);
      expect(evidence[0]).toMatchObject({
        type: 'web_search_result',
        // 无 checkpoint → getActivePlanItemMeta 返回 null → 非会议轮（与既有写点同判据）
        meetingRound: false,
        payload: {
          toolCallId: 'call-integration',
          query: 'memora 架构',
          endpoint: 'Bing',
          count: 1,
          titles: ['架构标题'],
        },
      });
    });
  });

  // ─── search_memories 证据留痕接线（MEM-EVENT-3 装配级契约） ───

  describe('search_memories 证据留痕接线', () => {
    it('toolExec 命中 → loop.recordMemoryHitsEvidence → appendRoundEvidence（摘线即红）', async () => {
      // 缺陷形态：recordMemoryHitsEvidence 自身单测全绿，但装配层 setOnMemoryRecalled 漏接
      // → 事件照发、证据归零，重放历史轮仍看不到命中明细（MEM-EVENT-3 真正会复发的回归面）。
      // 与上方 web_search 接线测试同范式：走真实 toolExec.execute 触发回调，验证证据直达 loop。
      const memory: Memory = {
        id: 'round-summary:sess-a:r1',
        content: 'memora 架构：turn 包 loop 包 step',
        source: 'round-summary',
        name: '2026-10-19-sess-a',
        createdAt: '2026-10-19T00:00:00.000Z',
        accessedAt: '2026-10-19T00:00:00.000Z',
      };
      storage.upsert(memory);

      const output = await assembleComponents(createPctx(), createInput());

      // 替换装配侧 sink：只验证接线两端——观察者在位 + 证据构造正确
      // （sink 归属 history.appendEvidence 的既有行为由 roundEvidence 测试覆盖）
      const evidence: RoundEvidenceEvent[] = [];
      output.loop.appendRoundEvidence = (ev) => evidence.push(ev);

      await output.toolExec.execute(
        'search_memories',
        JSON.stringify({ query: 'memora 架构' }),
        undefined,
        undefined,
        'call-mem-integration',
      );

      expect(evidence).toHaveLength(1);
      expect(evidence[0]).toMatchObject({
        type: 'memory_hits',
        payload: {
          toolCallId: 'call-mem-integration',
          query: 'memora 架构',
          count: 1,
          hits: [{ id: 'round-summary:sess-a:r1', source: 'round-summary' }],
        },
      });
    });
  });

  // ─── task_table_update 全链寻址（防 mock 盲区）────────────────

  describe('task_table_update 全链寻址：短 id → 真实 sessionManager 命中', () => {
    async function assembleReal(): Promise<Awaited<ReturnType<typeof assembleComponents>>> {
      return assembleComponents(
        createPctx(),
        createInput({
          hooks: {
            emit: vi.fn(),
            isChatBusy: () => false,
            requestPause: vi.fn(),
          },
        }),
      );
    }

    it('writePlan 返回的 8 位短 id 经 task_table_update 可命中真实任务项（toolExecutor 解析 + 装配 updatePlanItem + sessionManager 全等）', async () => {
      const output = await assembleReal();
      output.sessionManager.createCheckpoint();
      const newPlan = output.sessionManager.writePlan('overwrite', [
        { description: '第一步' },
        { description: '第二步' },
      ]);
      // task_table_write 装配层渲染的短 id = uuid 前 8 位（assembler.writePlan 事实源）
      const shortId = newPlan[1]!.id.slice(0, 8);
      const fullId = newPlan[1]!.id;

      const result = await output.toolExec.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: shortId, status: 'blocked' }),
      );

      // 若短 id 透传到 updatePlanItemStatus 全等匹配 → 查无此项（ARGUMENT_ERROR，断链）
      expect(result).toContain('已标记为 blocked');
      const cp = output.sessionManager.getCheckpoint()!;
      expect(cp.plan.find((s) => s.id === fullId)!.status).toBe('blocked');
    });

    it('行首序号经 task_table_update 在真实装配链同样命中（order 与 id 映射一致）', async () => {
      const output = await assembleReal();
      output.sessionManager.createCheckpoint();
      const newPlan = output.sessionManager.writePlan('overwrite', [
        { description: '步骤甲' },
        { description: '步骤乙' },
      ]);
      const fullId = newPlan[0]!.id; // #1 = order 0

      const result = await output.toolExec.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '1', status: 'done' }),
      );

      expect(result).toContain('已标记为 done');
      const cp = output.sessionManager.getCheckpoint()!;
      expect(cp.plan.find((s) => s.id === fullId)!.status).toBe('done');
    });

    it('未知 8 位短 id → ARGUMENT_ERROR 且不触碰任何任务项', async () => {
      const output = await assembleReal();
      output.sessionManager.createCheckpoint();
      output.sessionManager.writePlan('overwrite', [{ description: '唯一步骤' }]);

      const result = await output.toolExec.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: 'ffffffff', status: 'done' }),
      );

      expect(result).toContain('[ERR:TOOL:ARGUMENT_ERROR]');
      const cp = output.sessionManager.getCheckpoint()!;
      expect(cp.plan.every((s) => s.status !== 'done')).toBe(true);
    });

    it('最后一项标 done（≥3 项无验证任务项）→ 工具结果附收尾验证 nudge（ME-10）', async () => {
      const output = await assembleReal();
      output.sessionManager.createCheckpoint();
      output.sessionManager.writePlan('overwrite', [
        { description: '实现功能 A' },
        { description: '实现功能 B' },
        { description: '接入调用方' },
      ]);

      // 前两项标 done（每项 done 后 ensureActivePlanItem 自动补位下一个）
      await output.toolExec.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '1', status: 'done' }),
      );
      await output.toolExec.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '2', status: 'done' }),
      );
      // 最后一项 done = 宣称完成；无验证任务项 → 命中 nudge
      const finalResult = await output.toolExec.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '3', status: 'done' }),
      );

      expect(finalResult).toContain('已标记为 done');
      expect(finalResult).toContain('收尾提示');
      expect(finalResult).toContain('task_table_write');
      // 状态真实全 done
      const cp = output.sessionManager.getCheckpoint()!;
      expect(cp.plan.every((s) => s.status === 'done')).toBe(true);
    });

    it('全 done 但已有验证任务项 → 不附 nudge（零打扰）', async () => {
      const output = await assembleReal();
      output.sessionManager.createCheckpoint();
      output.sessionManager.writePlan('overwrite', [
        { description: '实现功能 A' },
        { description: '实现功能 B' },
        { description: '验证整体流程可跑通' },
      ]);

      await output.toolExec.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '1', status: 'done' }),
      );
      await output.toolExec.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '2', status: 'done' }),
      );
      const finalResult = await output.toolExec.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '3', status: 'done' }),
      );

      expect(finalResult).toContain('已标记为 done');
      expect(finalResult).not.toContain('收尾提示');
    });
  });
});

// ─── 子会话并发额度接线（act.subagentConcurrency）─────────────

describe('assembler · 子会话并发额度接线', () => {
  /**
   * 造一个只带 strategy 的角色包并完成装配
   *
   * persona/rules 可缺省（内容文件可选），manifest.name 与 activeRolePack 对齐；
   * 装配后先断言包确实激活——否则后面的工具清单断言可能因「包没加载」而测错对象。
   *
   * @param strategy manifest 的 strategy 段（undefined = 不声明，验证内核缺省）
   */
  async function assembleWithPackStrategy(
    strategy: Record<string, unknown> | undefined,
  ): Promise<Awaited<ReturnType<typeof assembleComponents>>> {
    const root = await mkdtemp(join(tmpdir(), 'memora-assembler-quota-'));
    const configDir = join(root, 'cfg');
    const packDir = join(configDir, 'role-packs', 'quota-pack');
    mkdirSync(packDir, { recursive: true });
    writeFileSync(
      join(packDir, 'manifest.json'),
      JSON.stringify({
        name: 'quota-pack',
        formatVersion: '1.0.0',
        ...(strategy ? { strategy } : {}),
      }),
      'utf-8',
    );
    try {
      const output = await assembleComponents(
        createPctx(),
        createInput({ configDir, activeRolePack: 'quota-pack' }),
      );
      expect(output.rolePackManager.activeName).toBe('quota-pack');
      return output;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it('额度 0：装配期不注入派发端口 → 工具清单没有 delegate_task', async () => {
    const output = await assembleWithPackStrategy({ act: { subagentConcurrency: 0 } });
    expect(output.toolExec.list.map((t) => t.name)).not.toContain('delegate_task');
    // 复用 ToolExecutor 既有「端口不存在」路径：手工调用得到 NOT_AVAILABLE，不新增错误码
    const result = await output.toolExec.execute(
      'delegate_task',
      JSON.stringify({ task: '不该被派发的任务' }),
    );
    expect(result).toContain('NOT_AVAILABLE');
  });

  it('未声明额度：走内核缺省（delegate_task 保持可用）', async () => {
    const output = await assembleWithPackStrategy(undefined);
    expect(output.toolExec.list.map((t) => t.name)).toContain('delegate_task');
  });

  it('额度 >0：注入派发端口 → 工具清单含 delegate_task', async () => {
    const output = await assembleWithPackStrategy({ act: { subagentConcurrency: 2 } });
    expect(output.toolExec.list.map((t) => t.name)).toContain('delegate_task');
  });
});

// ─── wireRuntimeCallbacks 运行时回调分支 ─────────────────────

describe('assembler · wireRuntimeCallbacks 运行时回调', () => {
  /** 携带可观测 hooks 的组装辅助 */
  function assembleWithHooks(hooks: Partial<AgentHooks> = {}) {
    return assembleComponents(
      createPctx(),
      createInput({
        hooks: {
          emit: vi.fn(),
          isChatBusy: () => false,
          requestPause: vi.fn(),
          ...hooks,
        },
      }),
    );
  }

  it('onPendingQuestion 空列表：不 emit 不暂停（短路）', async () => {
    const emit = vi.fn();
    const requestPause = vi.fn();
    const out = await assembleWithHooks({ emit, requestPause });
    out.loop.onPendingQuestion!([]);
    expect(emit).not.toHaveBeenCalled();
    expect(requestPause).not.toHaveBeenCalled();
  });

  it('onPendingQuestion 有问题：emit questionPending 事件 + requestPause 暂停', async () => {
    const emit = vi.fn();
    const requestPause = vi.fn();
    const out = await assembleWithHooks({ emit, requestPause });
    out.loop.onPendingQuestion!([{ slot: 'ask', question: '确认执行？' }]);
    expect(emit).toHaveBeenCalledWith(AGENT_EVENTS.questionPending, [
      { slot: 'ask', question: '确认执行？' },
    ]);
    expect(requestPause).toHaveBeenCalled();
  });

  it('onPlanItemBoundary：写入当前 active 任务项的 planItemLog（形态②：不改 plan 状态）', async () => {
    const out = await assembleWithHooks();
    out.sessionManager.createCheckpoint();
    const plan = out.sessionManager.writePlan('overwrite', [{ description: '步骤一' }]);
    const planItemId = plan[0]!.id;
    // 变更前快照：active 未 done（LLM 未显式 update，边界不得自动推进）
    expect(out.sessionManager.getCheckpoint()!.plan[0]!.status).toBe('active');
    out.loop.onPlanItemBoundary!({ summary: '进展摘要' });
    const cp = out.sessionManager.getCheckpoint()!;
    // active 任务项的 planItemLog 追加了该次推进记录
    expect(cp.planItemLog?.length).toBeGreaterThan(0);
    expect(cp.planItemLog?.[0]?.summary).toBe('进展摘要');
    expect(cp.planItemLog?.[0]?.planItemId).toBe(planItemId);
    // 形态② 契约：边界只写日志不推进——任务项状态保持 active，不被自动 done（推进唯一写者 = task_table_update）
    expect(cp.plan[0]!.status).toBe('active');
  });

  it('getActivePlanItemMeta：有 active 任务项返回 planItemId/title', async () => {
    const out = await assembleWithHooks();
    out.sessionManager.createCheckpoint();
    const plan = out.sessionManager.writePlan('overwrite', [{ description: '活动步骤' }]);
    const meta = out.loop.getActivePlanItemMeta!();
    expect(meta).toEqual({ planItemId: plan[0]!.id, title: '活动步骤' });
  });

  it('getActivePlanItemMeta：无 checkpoint 返回 null（短路）', async () => {
    const out = await assembleWithHooks();
    expect(out.loop.getActivePlanItemMeta!()).toBeNull();
  });

  it('hasInflightPlan：装配链上写入计划后为真（存在未完成任务项）', async () => {
    const out = await assembleWithHooks();
    out.sessionManager.createCheckpoint();
    // 空 plan → 不在途
    expect(out.loop.hasInflightPlan!()).toBe(false);
    out.sessionManager.writePlan('overwrite', [{ description: '步骤一' }]);
    // 写入后 ensureActivePlanItem 激活首个 pending → 在途
    expect(out.loop.hasInflightPlan!()).toBe(true);
  });

  it('hasInflightPlan：全部 done → 为假（ensureActivePlanItem 场景 3，无 pending/active）', async () => {
    const out = await assembleWithHooks();
    out.sessionManager.createCheckpoint();
    const plan = out.sessionManager.writePlan('overwrite', [{ description: '唯一步骤' }]);
    out.sessionManager.updatePlanItemStatus(plan[0]!.id, 'done');
    // 全 done：既无 active 也无 pending → 不在途（区别于「表存在」口径）
    expect(out.loop.hasInflightPlan!()).toBe(false);
  });

  it('planManager.writePlan：返回含任务项摘要与角色标注的渲染结果', async () => {
    const out = await assembleWithHooks();
    out.sessionManager.createCheckpoint();
    // 直接触发装配的 planManager（writePlan 分发归 SessionManager）
    const rendered = out.toolExec.planManager!.writePlan('overwrite', [
      { description: '组员发言', rolePack: '组员1' },
    ]);
    expect(rendered).toContain('组员1'); // 角色标注
    expect(rendered).toContain('任务表已更新');
  });

  it('planManager.updatePlanItem：不存在的任务项 → 结构化抛错（B5-e 消亡口径，不再裸文本）', async () => {
    const out = await assembleWithHooks();
    out.sessionManager.createCheckpoint();
    await expect(
      Promise.resolve().then(() => out.toolExec.planManager!.updatePlanItem('nope', 'done')),
    ).rejects.toThrow('未找到任务项 nope');
  });

  it('planManager.getPlan：无 checkpoint 时返回空计划', async () => {
    const out = await assembleWithHooks();
    expect(out.toolExec.planManager!.getPlan()).toEqual([]);
  });

  it('tracer 注入时 contextPreparer 走非空容量来源分支', async () => {
    const tracer = {
      startSpan: vi
        .fn()
        .mockReturnValue({ setAttribute: vi.fn(), end: vi.fn(), recordException: vi.fn() }),
    } as never;
    const out = await assembleComponents(
      createPctx(),
      createInput({
        tracer: tracer as never,
      }),
    );
    expect(out.contextPreparer).toBeDefined();
    expect(out.memoryInspector).toBeDefined();
  });
});

// ─── buildSystemPromptPrefix · Turn 起始策略注入 ──

describe('buildSystemPromptPrefix · Turn 起始策略', () => {
  it('systemPromptPrefix 含三行边界指令（约束式，非步骤脚本）', () => {
    const prefix = buildSystemPromptPrefix('persona', 'skills', 'zh-CN');
    expect(prefix).toContain('## Turn 起始策略');
    expect(prefix).toContain('需要外部信息时，先调用工具调查再回答，不要凭记忆猜测');
    expect(prefix).toContain('任务需要多步推进时，使用任务表工具规划执行');
    expect(prefix).toContain('简单问题直接回答');
  });

  it('策略段在时间戳之后注入（注意力位），分隔线前收尾', () => {
    const prefix = buildSystemPromptPrefix('persona', 'skills', 'zh-CN');
    const tsIdx = prefix.indexOf('当前时间：');
    const strategyIdx = prefix.indexOf('## Turn 起始策略');
    const sepIdx = prefix.indexOf('\n\n---\n\n');
    expect(tsIdx).toBeGreaterThan(-1);
    expect(strategyIdx).toBeGreaterThan(tsIdx);
    expect(sepIdx).toBeGreaterThan(strategyIdx);
  });
});

// ─── buildSystemPromptPrefix · 技能落点提示（对话写入落点，≤5 行） ──

describe('buildSystemPromptPrefix · 技能落点提示', () => {
  it('含可写位置 + 项目级 + 用户级改走行为约束（不直接写入）', () => {
    const prefix = buildSystemPromptPrefix('persona', 'skills', 'zh-CN');
    expect(prefix).toContain('## 技能落点');
    expect(prefix).toContain('项目级 <工作区>/.memora/skills');
    expect(prefix).toContain('只写项目级');
    // 行为约束（「不要」）而非事实承诺（「不由你」）——run_code 可绕过，写成事实即是假话
    expect(prefix).toContain('不要直接写入用户级资产');
    expect(prefix).not.toContain('不由你直接写入');
  });

  it('中性表述：同名不静默覆盖 + 交由用户处理，不承诺确认路径 / 资产受保护', () => {
    const prefix = buildSystemPromptPrefix('persona', 'skills', 'zh-CN');
    // 语义断言（不是只查几个词不存在）：中性约束必须真的存在
    expect(prefix).toContain('不要静默覆盖用户已有的同名资产');
    expect(prefix).toContain('交由用户处理');
    // 反向断言：不能写成「不会被静默覆盖」的事实承诺（代码执行面可绕过）
    expect(prefix).not.toContain('不会被静默覆盖');
    // 旧承诺式表述必须不存在——界面从未提供该确认路径，说「先与用户确认」会让模型
    // 先承诺再被 write_file 硬拒；「须换名写入」与之只差语气词，同样不得残留
    expect(prefix).not.toContain('先与用户确认');
    expect(prefix).not.toContain('须换名写入');
    // 不承诺「资产受保护 / 不可改写 / 拒绝改写」——这类表述与代码执行面不同源
    expect(prefix).not.toContain('受保护');
    expect(prefix).not.toContain('不可改写');
    expect(prefix).not.toContain('拒绝改写');
  });

  it('写明「不应绕过」的行为边界（行为约束，不是安全承诺）', () => {
    const prefix = buildSystemPromptPrefix('persona', 'skills', 'zh-CN');
    expect(prefix).toContain('能通过执行代码绕过路径限制');
    expect(prefix).toContain('不应绕过');
  });

  it('段落不超过 5 行（不许长篇占用上下文）', () => {
    const prefix = buildSystemPromptPrefix('persona', 'skills', 'zh-CN');
    const start = prefix.indexOf('## 技能落点');
    const end = prefix.indexOf('\n\n', start);
    const block = prefix.slice(start, end === -1 ? undefined : end);
    expect(block.split('\n').length).toBeLessThanOrEqual(5);
  });
});

// ─── buildWorkOrderContextBlock · 托管派活边界段（HAND-BACK-UNREACHABLE-1 前半）──

describe('buildWorkOrderContextBlock · 会话职责边界注入', () => {
  it('空 / 纯空白 → 空串（非托管会话不注入空壳段）', () => {
    expect(buildWorkOrderContextBlock(undefined)).toBe('');
    expect(buildWorkOrderContextBlock('')).toBe('');
    expect(buildWorkOrderContextBlock('   \n ')).toBe('');
  });

  it('原文入段：含标题与 mandate 文本，且不携带 [HAND_BACK] 协议符', () => {
    const block = buildWorkOrderContextBlock('只盘点 docs，不改任何文件');
    expect(block).toContain('## 本会话职责边界');
    expect(block).toContain('只盘点 docs，不改任何文件');
    // 边界段只送边界：协议由独立段承载（见下方 buildDelegationRuleContextBlock）
    expect(block).not.toContain('[HAND_BACK]');
  });

  it('经 buildSystemPromptPrefix 注入：位于项目规则之后、全局技能清单之前；无边界则整段缺席', () => {
    const withOrder = buildSystemPromptPrefix(
      'persona',
      '## 可用技能\n- skill-a',
      'zh-CN',
      undefined,
      undefined,
      '## 项目规则\n- 规则一',
      buildWorkOrderContextBlock('只盘点，不改文件'),
    );
    const rulesIdx = withOrder.indexOf('## 项目规则');
    const orderIdx = withOrder.indexOf('## 本会话职责边界');
    const skillsIdx = withOrder.indexOf('## 可用技能');
    expect(rulesIdx).toBeGreaterThan(-1);
    expect(orderIdx).toBeGreaterThan(rulesIdx);
    expect(skillsIdx).toBeGreaterThan(orderIdx);

    const withoutOrder = buildSystemPromptPrefix('persona', 'skills', 'zh-CN');
    expect(withoutOrder).not.toContain('## 本会话职责边界');
  });
});

// ─── buildDelegationRuleContextBlock · 越界交回规则段（HAND-BACK-UNREACHABLE-1）──

describe('buildDelegationRuleContextBlock · 交回规则注入', () => {
  it('空 / 纯空白 → 空串（宿主未提供规则时不注入空壳段）', () => {
    expect(buildDelegationRuleContextBlock(undefined)).toBe('');
    expect(buildDelegationRuleContextBlock('   \n ')).toBe('');
  });

  it('原文入段：含独立标题与宿主文本（内核零解释转发）', () => {
    const block = buildDelegationRuleContextBlock('超出边界时首字符写 [HAND_BACK] reason: …');
    expect(block).toContain('## 本会话交回规则');
    expect(block).toContain('[HAND_BACK]');
  });

  it('经 buildSystemPromptPrefix 注入：紧跟职责边界段、在全局技能清单之前', () => {
    const prefix = buildSystemPromptPrefix(
      'persona',
      '## 可用技能\n- skill-a',
      'zh-CN',
      undefined,
      undefined,
      undefined,
      buildWorkOrderContextBlock('只盘点，不改文件'),
      buildDelegationRuleContextBlock('超出边界时写 [HAND_BACK]'),
    );
    const orderIdx = prefix.indexOf('## 本会话职责边界');
    const ruleIdx = prefix.indexOf('## 本会话交回规则');
    const skillsIdx = prefix.indexOf('## 可用技能');
    expect(ruleIdx).toBeGreaterThan(orderIdx);
    expect(skillsIdx).toBeGreaterThan(ruleIdx);
  });

  it('无职责边界时不出现交回规则段（调用方门控）', () => {
    const prefix = buildSystemPromptPrefix('persona', 'skills', 'zh-CN');
    expect(prefix).not.toContain('## 本会话交回规则');
  });
});

// ─── buildEnvironmentContextBlock · 宿主环境事实段（命令执行能力方案 §10.4-②）──

describe('buildEnvironmentContextBlock · 运行环境注入', () => {
  it('null → 空串（未注入 provider 时不产生环境段）', () => {
    expect(buildEnvironmentContextBlock(null)).toBe('');
  });

  it('全字段缺省 → 空串（不产生空壳标题谎言段）；win32 下仅剩编码行则只产编码行（内核自陈事实独立于宿主快照）', () => {
    // POSIX：无任何字段 → 段整体不产（空壳防线）
    expect(buildEnvironmentContextBlock({}, 'linux')).toBe('');
    expect(buildEnvironmentContextBlock({ runtimes: [] }, 'linux')).toBe('');
    // win32：编码行是内核自陈执行器行为（不依赖宿主上报），宿主快照全空时仍成立——
    // 宿主没配 provider 也不该让模型对 cmd 编码坑失明
    const winOnly = buildEnvironmentContextBlock({}, 'win32');
    expect(winOnly).toContain('## 运行环境');
    expect(winOnly).toContain('- 命令输出编码：');
    expect(winOnly).not.toContain('- 操作系统：');
  });

  it('字段 → 「## 运行环境」段逐行映射（零解释转发，无行为引导语）', () => {
    const block = buildEnvironmentContextBlock({
      os: 'win32 10.0.22631',
      shell: 'PowerShell',
      runtimes: ['node v22.10.0', 'python 3.12.1'],
    });
    expect(block).toContain('## 运行环境');
    expect(block).toContain('- 操作系统：win32 10.0.22631');
    expect(block).toContain('- 默认 Shell：PowerShell');
    expect(block).toContain('- 可用运行时：node v22.10.0、python 3.12.1');
    // 零解释：不添加「你应该…」类行为引导（环境事实自己会说话，方案 §10.2）
    expect(block).not.toContain('应该');
  });

  it('win32 平台追加命令输出编码事实行（OEM 代码页写出 vs 内核 UTF-8 解码，2026-10-08 实证）', () => {
    // platform 显式传 'win32'（参数化可测，不依赖跑测试的本机平台）
    const block = buildEnvironmentContextBlock(
      { os: 'win32 10.0.22631', shell: 'cmd /c' },
      'win32',
    );
    // 纯事实链（无行为引导语）：cmd 输出编码 → 内核解码方式 → 后果边界 → 对照面
    expect(block).toContain('- 命令输出编码：');
    expect(block).toContain('cmd 管道输出按系统 OEM 代码页写出（简中系统为 GBK）');
    expect(block).toContain('内核按 UTF-8 解码');
    expect(block).toContain('非 ASCII 输出会显示为乱码（ASCII 不受影响）');
    expect(block).toContain('Node 脚本输出为 UTF-8');
    expect(block).not.toContain('应该');
    // 编码行紧跟 shell 行（与命令执行强相关），在 runtimes 之前
    const shellIdx = block.indexOf('- 默认 Shell：');
    const encIdx = block.indexOf('- 命令输出编码：');
    expect(encIdx).toBeGreaterThan(shellIdx);
  });

  it('非 win32 平台不追加编码行（POSIX 无 OEM 代码页问题，不给 mac/linux 加噪音）', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const block = buildEnvironmentContextBlock({ os: platform, shell: '/bin/zsh' }, platform);
      expect(block).not.toContain('命令输出编码');
    }
  });

  it('responseLanguageDirective 零解释转发：宿主原文逐字注入段末，缺省不注入', () => {
    const directive = '- 回答语言：请使用简体中文回答用户的问题。';
    const block = buildEnvironmentContextBlock(
      { os: 'win32 10.0.22631', responseLanguageDirective: directive },
      'linux',
    );
    expect(block).toContain('## 运行环境');
    expect(block).toContain(directive);
    // 段末 = 最接近用户消息（os 行在前）；内核不改写、不翻译、不追加引导语
    expect(block.indexOf(directive)).toBeGreaterThan(block.indexOf('- 操作系统：'));
    expect(block).not.toContain('应该');
    // 缺省 = 既有形态逐字不变（向后兼容）
    expect(buildEnvironmentContextBlock({ os: 'win32' }, 'linux')).not.toContain('回答语言');
  });

  it('仅有 responseLanguageDirective 时也产出环境段（不产生空壳标题）', () => {
    const directive = '- 回答语言：Please respond in English.';
    expect(buildEnvironmentContextBlock({ responseLanguageDirective: directive }, 'linux')).toBe(
      `## 运行环境\n\n${directive}`,
    );
  });

  it('environmentContext 作为第 5 参注入 prefix：位于作品投影后、时间戳前', () => {
    const prefix = buildSystemPromptPrefix(
      'persona',
      'skills',
      'zh-CN',
      '## 作品投影',
      buildEnvironmentContextBlock({ os: 'win32 10.0.22631' }),
    );
    const envIdx = prefix.indexOf('## 运行环境');
    const projIdx = prefix.indexOf('## 作品投影');
    const tsIdx = prefix.indexOf('当前时间：');
    expect(envIdx).toBeGreaterThan(projIdx);
    expect(tsIdx).toBeGreaterThan(envIdx);
  });

  it('environmentContext 缺省 → prefix 不含环境段（向后兼容）', () => {
    const prefix = buildSystemPromptPrefix('persona', 'skills', 'zh-CN');
    expect(prefix).not.toContain('## 运行环境');
  });
});

// ─── buildSystemPromptPrefix · 项目规则段（第 6 参） ──

describe('buildSystemPromptPrefix · 项目规则段', () => {
  it('项目规则段紧贴角色包之后、全局技能清单之前（位置即优先级声明）', () => {
    const prefix = buildSystemPromptPrefix(
      '## 角色包 persona',
      '## 技能清单',
      'zh-CN',
      '## 作品投影',
      undefined,
      '## 项目规则（本仓库具体约束；按清单顺序，靠前者优先）',
    );
    const roleIdx = prefix.indexOf('## 角色包 persona');
    const residentIdx = prefix.indexOf('## 项目规则');
    const skillIdx = prefix.indexOf('## 技能清单');
    expect(residentIdx).toBeGreaterThan(roleIdx);
    expect(skillIdx).toBeGreaterThan(residentIdx);
  });

  it('residentRulesContext 缺省 → prefix 不含项目规则段（未信任 / 无条目零痕迹）', () => {
    const prefix = buildSystemPromptPrefix('persona', 'skills', 'zh-CN');
    expect(prefix).not.toContain('## 项目规则');
  });
});

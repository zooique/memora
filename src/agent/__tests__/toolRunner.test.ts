/**
 * 工具执行器（ToolRunner）单测
 *
 * 覆盖单工具执行的生命周期：两层闸门（只读 / 宿主 preCheck，内核侧无审批闸）的 denied/skip/execute、
 * 成功回传 onToolExecuted、异常转结构化错误串、signal 中断竞争（ABORTED）。
 * B4 起 runOne 返回 ToolOutcome（结构化事实）；denied/skip 直接构造 blocked outcome。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ToolRunner, type ToolCall, type ToolRunnerDeps } from '@/agent/toolRunner.js';
import { ALL_BUILTIN_TOOL_DEFS } from '@/agent/builtinTools.js';
import { MemoraError } from '@/utils/errors.js';
import { NOOP_TRACER } from '@/agent/tracer.js';
import type { L2RuntimeStrategy } from '@/role-pack/types.js';
import {
  DEFAULT_BEHAVIOR_STRATEGY,
  DEFAULT_L2_STRATEGY,
  mergeStrategy,
  resolveL2Strategy,
} from '@/role-pack/strategyResolver.js';
// 原生 outcome 类型（执行器回调载荷契约）
import type { ToolOutcome } from '@/agent/managers/toolCallHelpers.js';

/**
 * 无 `readonly` 标记的 10 个内置工具（真源 = ADR-045 决策 §5）
 *
 * 显式列举而非「从 allToolDefinitions 过滤 readonly 缺失」派生：派生等于用被测判据生成期望
 * （循环论证），漏标 readonly 的新工具会被自动豁免。builtinTools 增删写类工具时须同步本清单与 ADR。
 */
const NON_READONLY_TOOLS = [
  'write_file',
  'delete_file',
  'task_table_write',
  'task_table_update',
  'run_skill_script',
  'run_project_script',
  'run_command',
  'kill_command',
  'register_work',
  'run_code',
] as const;

function tc(name = 'echo', args = '{}'): ToolCall {
  return { id: 't1', type: 'function', function: { name, arguments: args } };
}

/** 构造默认策略（默认 toolReadonly 关闭） */
function strategy(overrides: Partial<L2RuntimeStrategy> = {}): L2RuntimeStrategy {
  return { ...DEFAULT_L2_STRATEGY, ...overrides } as L2RuntimeStrategy;
}

/** 装配依赖（execute 默认返回 OK） */
function makeDeps(overrides: Partial<ToolRunnerDeps> = {}): ToolRunnerDeps {
  return {
    execute: vi.fn(async () => 'OK'),
    getStrategy: () => strategy(),
    tracer: NOOP_TRACER,
    ...overrides,
  } as ToolRunnerDeps;
}

describe('ToolRunner 单工具执行', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('execute 路径：执行成功并触发 onToolExecuted(ok=true)', async () => {
    const onToolExecuted = vi.fn();
    const deps = makeDeps({ onToolExecuted });
    const runner = new ToolRunner(deps);

    const result = await runner.runOne(tc());

    expect(result.status).toBe('ok');
    expect(result.text).toBe('OK');
    // raceToolWithSignal 把原生 outcome 回调作第 3 参、工具调用唯一 ID（tc.id）作第 4 参、
    // 中断信号作第 5 参（无 signal 时为 undefined）传入
    expect(deps.execute).toHaveBeenCalledWith('echo', '{}', expect.any(Function), 't1', undefined);
    expect(onToolExecuted).toHaveBeenCalledWith('echo', '{}', 'OK', true);
  });

  it('只读闸：toolReadonly=readonly 且工具非只读 → denied，不入 execute', async () => {
    const validTools = [{ name: 'write_file', readonly: false }] as Array<{
      name: string;
      readonly: boolean;
    }>;
    const deps = makeDeps({
      allTools: () => validTools as never,
      getStrategy: () => strategy({ toolReadonly: 'readonly' }),
    });
    const runner = new ToolRunner(deps);

    const result = await runner.runOne(tc('write_file', '{payload}'));

    expect(result.status).toBe('blocked');
    expect(result.blockedReason).toBe('readonly_denied');
    // 前缀形态锁死（denied 通道 text 须带 [ERR:TOOL:READONLY_DENIED]，防前缀被误改/漏产）
    expect(result.text).toContain('[ERR:TOOL:READONLY_DENIED]');
    expect(deps.execute).not.toHaveBeenCalled();
  });

  it('只读闸（生产全量内置定义）：readonly 放行 web_search/web_fetch/read_file，阻止 run_code/write_file', async () => {
    // 生产注入形态 = assembler 传 toolExec.allToolDefinitions；此处直接用派生合集单源，
    // 不再手写枚举（手工清单曾漏 SEARCH_PROJECT_TOOL，与 builtinTools.ts「禁再独立枚举」同源纪律冲突）
    const allTools = ALL_BUILTIN_TOOL_DEFS;
    const execute = vi.fn(async () => 'OK');
    const deps = makeDeps({
      execute,
      allTools: () => allTools,
      getStrategy: () => strategy({ toolReadonly: 'readonly' }),
    });
    const runner = new ToolRunner(deps);

    // 只读工具（含条件工具 web_search / web_fetch）放行执行
    await runner.runOne(tc('web_search', '{"query":"x"}'));
    await runner.runOne(tc('web_fetch', '{"url":"https://a"}'));
    await runner.runOne(tc('read_file', '{"path":"a"}'));
    expect(execute).toHaveBeenCalledTimes(3);

    // V1（ADR-045 验收判据）：10 个无 readonly 标记的工具必须逐个 denied，不许只抽样
    // 清单 = 文件级常量 NON_READONLY_TOOLS（真源 ADR-045 §5），V2 端到端用例复用同一清单
    for (const name of NON_READONLY_TOOLS) {
      const denied = await runner.runOne(tc(name, '{}'));
      expect(denied.status).toBe('blocked');
      expect(denied.blockedReason).toBe('readonly_denied');
      expect(denied.text).toContain('[ERR:TOOL:READONLY_DENIED]');
    }
    // 拒绝路径不入 execute（execute 仅被上 3 个只读工具调用）
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it('ADR-045 V2（端到端）：角色包 readonly + 运行时覆盖 full ⇒ 仍拦 10 个写工具', async () => {
    // 还原真实装配链：角色包声明 readonly → 运行时 strategyOverride 传 full（同一 mergeStrategy）
    const packStrategy = mergeStrategy(DEFAULT_BEHAVIOR_STRATEGY, {
      act: { toolReadonly: 'readonly' },
    });
    const merged = mergeStrategy(packStrategy, { act: { toolReadonly: 'full' } });
    // L2 解析层不得落回 full（resolveToolReadonly 的 fallback 在此不该被触发）
    const l2 = resolveL2Strategy(merged);
    expect(l2.toolReadonly).toBe('readonly');

    const execute = vi.fn(async () => 'OK');
    const runner = new ToolRunner(
      makeDeps({ execute, allTools: () => ALL_BUILTIN_TOOL_DEFS, getStrategy: () => l2 }),
    );

    for (const name of NON_READONLY_TOOLS) {
      const denied = await runner.runOne(tc(name, '{}'));
      expect(denied.status).toBe('blocked');
      expect(denied.blockedReason).toBe('readonly_denied');
      expect(denied.text).toContain('[ERR:TOOL:READONLY_DENIED]');
    }
    // 只读角色包下没有任何写工具进入执行面
    expect(execute).not.toHaveBeenCalled();
  });

  it('只读闸：自定义工具未声明 readonly（缺省 false）→ denied，声明 readonly:true → 放行', async () => {
    // READONLY-CUSTOM-1：闸查的是全量定义（含自定义），未声明 = 写操作（公开契约的缺省语义）
    const allTools = [
      {
        name: 'custom_write',
        description: '写',
        parameters: { type: 'object', properties: {}, required: [] },
      },
      {
        name: 'custom_read',
        description: '读',
        readonly: true,
        parameters: { type: 'object', properties: {}, required: [] },
      },
    ];
    const execute = vi.fn(async () => 'OK');
    const runner = new ToolRunner(
      makeDeps({
        execute,
        allTools: () => allTools as never,
        getStrategy: () => strategy({ toolReadonly: 'readonly' }),
      }),
    );

    const denied = await runner.runOne(tc('custom_write', '{}'));
    expect(denied.status).toBe('blocked');
    expect(denied.blockedReason).toBe('readonly_denied');
    expect(execute).not.toHaveBeenCalled();

    const allowed = await runner.runOne(tc('custom_read', '{}'));
    expect(allowed.status).toBe('ok');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('只读闸：构造后注册的自定义写工具也受拦（提供者惰性取数，非构造期快照）', async () => {
    // READONLY-LATE-REG-1：宿主可在 AgentLoop 构造后 registerTool（MCP 工具注册路径）。
    // 若闸持有数组快照，新工具查不到 ⇒ 未声明 readonly 的写工具在只读模式被放行（安全洞）。
    const registry: Array<{ name: string; description: string; readonly?: boolean }> = [];
    const execute = vi.fn(async () => 'OK');
    const runner = new ToolRunner(
      makeDeps({
        execute,
        // 只查询 name/readonly 两字段，registry 不含 parameters（用 never 旁路完整定义约束）
        allTools: () => registry as never,
        getStrategy: () => strategy({ toolReadonly: 'readonly' }),
      }),
    );

    // 模拟 registerTool：构造之后才登记一个未声明 readonly 的写工具
    registry.push({ name: 'late_write', description: '后注册写工具' });
    const denied = await runner.runOne(tc('late_write', '{}'));
    expect(denied.status).toBe('blocked');
    expect(denied.blockedReason).toBe('readonly_denied');
    expect(execute).not.toHaveBeenCalled();

    // 同批随后登记只读工具：同一 runner 实时放行（证明取数发生在判定时，而非构造时）
    registry.push({ name: 'late_read', description: '后注册读工具', readonly: true });
    const allowed = await runner.runOne(tc('late_read', '{}'));
    expect(allowed.status).toBe('ok');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('只读闸：渐进披露四个读工具在只读模式放行（READONLY-BUILTIN-1 防回归）', async () => {
    const execute = vi.fn(async () => 'OK');
    const runner = new ToolRunner(
      makeDeps({
        execute,
        allTools: () => ALL_BUILTIN_TOOL_DEFS,
        getStrategy: () => strategy({ toolReadonly: 'readonly' }),
      }),
    );
    for (const name of ['read_skill', 'read_resource', 'list_resources', 'list_skills']) {
      const result = await runner.runOne(tc(name, '{}'));
      expect(result.status, `${name} 在只读模式被误拦`).toBe('ok');
    }
    expect(execute).toHaveBeenCalledTimes(4);
  });

  it('宿主 preCheck 拒绝 → denied', async () => {
    const preExecutionCheck = vi.fn(() => ({ denied: true, reason: '不安全' }));
    const deps = makeDeps({ preExecutionCheck: preExecutionCheck as never });
    const runner = new ToolRunner(deps);

    const result = await runner.runOne(tc());

    expect(result.blockedReason).toBe('permission_denied');
    // 前缀形态锁死（denied 通道 text 须带 [ERR:TOOL:PERMISSION_DENIED]，该前缀经
    // failedOutcomeWithCode 由 ToolErrorCode 派生，防回到手写字面量第二真源）
    expect(result.text).toContain('[ERR:TOOL:PERMISSION_DENIED]');
    expect(deps.execute).not.toHaveBeenCalled();
  });

  it('宿主 preCheck skip → 幂等跳过，回传 previousResult', async () => {
    const preExecutionCheck = vi.fn(() => ({ skip: true, previousResult: '已执行过' }));
    const deps = makeDeps({ preExecutionCheck: preExecutionCheck as never });
    const runner = new ToolRunner(deps);

    const result = await runner.runOne(tc());

    expect(result.status).toBe('blocked');
    expect(result.blockedReason).toBe('idempotent_skip');
    expect(result.text).toBe('已执行过');
    expect(deps.execute).not.toHaveBeenCalled();
  });

  it('工具抛 MemoraError → 结构化错误串并 onToolExecuted(ok=false)', async () => {
    const onToolExecuted = vi.fn();
    const boom = new MemoraError({
      title: '写文件失败',
      detail: '磁盘只读',
      suggestions: ['检查权限'],
      category: 'tool',
    });
    const deps = makeDeps({
      execute: vi.fn(async () => {
        throw boom;
      }),
      onToolExecuted,
    });
    const runner = new ToolRunner(deps);

    const result = await runner.runOne(tc());

    expect(result.status).toBe('failed');
    expect(result.text.startsWith('[ERR:TOOL:')).toBe(true);
    // 建议送达：suggestions 从「人读」下沉进「LLM 上下文」，可执行确切的下一步指令
    expect(result.text).toContain('建议：检查权限');
    expect(result.text).toContain('磁盘只读'); // detail 仍保留
    expect(onToolExecuted).toHaveBeenCalledWith('echo', expect.any(String), result.text, false);
  });

  it('工具抛 MemoraError 且无 suggestions → 失败串不加「建议：」后缀（零噪音）', async () => {
    const boom = new MemoraError({
      title: '未知工具',
      detail: undefined,
      suggestions: [],
      category: 'tool',
    });
    const deps = makeDeps({
      execute: vi.fn(async () => {
        throw boom;
      }),
    });
    const runner = new ToolRunner(deps);

    const result = await runner.runOne(tc());

    expect(result.status).toBe('failed');
    expect(result.text).toBe('[ERR:TOOL:UNKNOWN] 错误：未知工具');
    expect(result.text).not.toContain('建议：');
  });

  it('signal 提前 abort → 返回 ABORTED，不触发 execute', async () => {
    const execute = vi.fn(async () => 'never');
    const runner = new ToolRunner(makeDeps({ execute }));
    const ac = new AbortController();
    ac.abort();

    const result = await runner.runOne(tc(), ac.signal);

    expect(result.status).toBe('failed');
    expect(result.text).toContain('[ERR:TOOL:ABORTED]');
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('SCRIPT-2 B4：runOne 返回 ToolOutcome（结构化事实，文本降为渲染面）', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('执行器 emit 原生 outcome → 原样返回（status 权威，不被文本判据覆盖）', async () => {
    // 执行器在返回字符串的同点 emit：文本是成功形、status 是 blocked —— 原生为唯一权威
    const execute = vi.fn(async (_n: string, _a: string, emit?: (o: ToolOutcome) => void) => {
      emit?.({ status: 'blocked', text: 'OK', blockedReason: 'permission_denied' });
      return 'OK';
    });
    const runner = new ToolRunner(makeDeps({ execute }));

    const result = await runner.runOne(tc());

    expect(result.status).toBe('blocked');
    expect(result.blockedReason).toBe('permission_denied');
    expect(result.text).toBe('OK');
  });

  it('执行器未 emit → 兜底 ok（B5 后无文本判据：失败必须显式 emit，裸文本=正常完成）', async () => {
    // 未 emit + 裸文本：兜底 okOutcome（失败事实若不 emit 会被吞 ⇒
    // 由残留守卫测试锁「生产代码零裸失败前缀 return」）
    const okRunner = new ToolRunner(makeDeps({ execute: vi.fn(async () => 'OK') }));
    expect((await okRunner.runOne(tc())).status).toBe('ok');

    // 即使文本长得像失败前缀，只要执行器没 emit 就不判失败——判据唯一来源 = emit
    const errishRunner = new ToolRunner(makeDeps({ execute: vi.fn(async () => '[ERR:X] 坏了') }));
    expect((await errishRunner.runOne(tc())).status).toBe('ok');
  });

  it('denied/skip 出口直接构造 blocked：readonly_denied / permission_denied / idempotent_skip', async () => {
    // ① 只读闸拒绝 → readonly_denied
    const readonlyTools = [{ name: 'write_file', readonly: false }] as never;
    const r1 = await new ToolRunner(
      makeDeps({
        allTools: () => readonlyTools,
        getStrategy: () => strategy({ toolReadonly: 'readonly' }),
      }),
    ).runOne(tc('write_file'));
    expect(r1.status).toBe('blocked');
    expect(r1.blockedReason).toBe('readonly_denied');

    // ② 宿主 preCheck 拒绝 → permission_denied
    const r2 = await new ToolRunner(
      makeDeps({ preExecutionCheck: vi.fn(() => ({ denied: true })) as never }),
    ).runOne(tc());
    expect(r2.blockedReason).toBe('permission_denied');

    // ③ outbox 幂等跳过 → idempotent_skip
    const r3 = await new ToolRunner(
      makeDeps({ preExecutionCheck: vi.fn(() => ({ skip: true })) as never }),
    ).runOne(tc());
    expect(r3.blockedReason).toBe('idempotent_skip');
  });
});

describe('SCRIPT-2 B5-e：裸失败前缀 return 残留守卫（判据桥消亡后的永久锁）', () => {
  // 文本判据桥已随 SCRIPT-2 B5 物理删除：runOne 兜底 = ok，失败事实的唯一出口 = 执行器显式 emit。
  // 若有人新增「裸 return 失败前缀文本」，失败会被兜底吞成成功（静默假阴性，无测试会红）——
  // 本守卫把方案收尾时的手工 grep 证明固化为永久测试：生产代码零裸失败前缀 return。
  // 覆盖面 = 三个工具执行/装配文件；软降级前缀（[KILLED] / [TASK_ALREADY_SETTLED] /
  // [BACKGROUND_STARTED] / [SEARCH_LIMIT_REACHED] 等）语义非失败，不在守卫范围。
  const PROD_FILES = [
    'src/agent/toolExecutor.ts',
    'src/agent/toolRunner.ts',
    'src/agent/assembler.ts',
  ];

  // 失败前缀两族（与已删除的 TOOL_FAILURE_PATTERNS 同源，须覆盖真实生产前缀形式）：
  // ① `[ERR:TOOL:XXX]` 结构化错误族（含冒号错误码，如 [ERR:TOOL:FILE_NOT_FOUND]）—— ERR 后允许任意非空白非 ] 字符
  // ② 执行三态族（SCRIPT/CODE/COMMAND × ERROR/TIMEOUT，如 [COMMAND_ERROR]/[SCRIPT_TIMEOUT]）
  // 软降级前缀（[KILLED]/[TASK_ALREADY_SETTLED]/[BACKGROUND_STARTED]/[SEARCH_LIMIT_REACHED] 等）语义非失败，不在范围。
  const BARE_FAIL_RETURN =
    /return\s*(?:\(\s*)?['"`]\[(?:ERR[^\s\]]*|(?:SCRIPT|CODE|COMMAND)_(?:ERROR|TIMEOUT))]/;

  it.each(PROD_FILES)('%s 零裸失败前缀 return（失败必须显式 emit）', (rel) => {
    const src = readFileSync(resolve(process.cwd(), rel), 'utf8');
    const hits = src
      .split('\n')
      .map((line, i) => ({ line, n: i + 1 }))
      .filter((l) => BARE_FAIL_RETURN.test(l.line));
    expect(hits).toEqual([]);
  });

  it('abort 出口已结构化（toolRunner 内 ABORTED 文本经 emitOutcome 产出，非裸 return）', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/agent/toolRunner.ts'), 'utf8');
    // abort 两点都必须 emit failedOutcome（中断 = 失败事实，防兜底误判 ok）
    const emitCount = (src.match(/emitOutcome\(failedOutcome\(abortedText\)\)/g) ?? []).length;
    expect(emitCount).toBe(2);
  });

  // 变异验证（testing_rules §5.5 真闸门自证）：证明 BARE_FAIL_RETURN 不是装饰——
  // 既能命中与生产同形的裸失败前缀 return，又不误伤语义非失败的软降级前缀。
  it('变异验证-命中：正则能抓裸失败前缀 return（与生产同形样本）', () => {
    expect(BARE_FAIL_RETURN.test("    return '[ERR:TOOL:FILE_NOT_FOUND] 文件不存在';")).toBe(true);
    expect(BARE_FAIL_RETURN.test('  return (`[COMMAND_ERROR] 命令失败（退出码: 1）`);')).toBe(true);
    expect(BARE_FAIL_RETURN.test("return '[SCRIPT_TIMEOUT] 超时';")).toBe(true);
  });

  it('变异验证-精度：正则不误伤软降级前缀（放行正常降级路径）', () => {
    expect(BARE_FAIL_RETURN.test("    return '[KILLED] 已终止';")).toBe(false);
    expect(BARE_FAIL_RETURN.test("  return '[TASK_ALREADY_SETTLED] 已结算';")).toBe(false);
    expect(BARE_FAIL_RETURN.test("return '[BACKGROUND_STARTED] 后台已启动';")).toBe(false);
    expect(BARE_FAIL_RETURN.test("return '普通结果文本';")).toBe(false);
  });
});

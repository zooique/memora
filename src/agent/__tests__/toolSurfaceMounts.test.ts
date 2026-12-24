/**
 * 工具面挂载轴 × S0 诊断出口 测试（方案-MCP与全局技能归属治理 S1a）
 *
 * 覆盖：
 *   - `resolveMounts` 纯函数：按角色包分桶、server / skill 分列、去重；
 *   - `ToolExecutor.registerTool` 的 `source` 二分：host 恒可见；mcp 未挂载不可见且执行闸同拒，
 *     挂载后可见；`toolWhitelist === null` 不构成对 mcp 的放行；deny 优先于挂载；
 *   - `explainToolSurface`（S0）：visible 与 `list` 逐项相等；blocked 带层号与原因；
 *   - S0 结构性验收：每个内置角色包 × 一台池内 server（假 mcp 工具），出口结果与 list 逐项相等。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolExecutor, type ToolDefinition } from '@/agent/toolExecutor.js';
import type { ToolGroup } from '@/role-pack/strategyKeys.js';
import type { ToolOutcome } from '@/agent/managers/toolCallHelpers.js';
import { assembleComponents, type AssembleInput } from '@/agent/assembler.js';
import { InMemoryStorage } from '@/memory/inMemoryStorage.js';
import { SecurityGuard } from '@/security/pathGuard.js';
import type { ProjectContext } from '@/memory/projectManager.js';
import type { LlmProvider } from '@/llm/provider.js';
import type { LlmChunk } from '@/llm/types.js';
import { resolveMounts, type MountRecord } from '@/role-pack/mounts.js';
import { RolePackManager } from '@/role-pack/rolePackManager.js';
import { ToolRunner } from '@/agent/toolRunner.js';
import { NOOP_TRACER } from '@/agent/tracer.js';
import { DEFAULT_L2_STRATEGY } from '@/role-pack/strategyResolver.js';
import type { L2RuntimeStrategy } from '@/role-pack/types.js';

/** 池内假工具名（内核不认识 MCP 命名约定，这里用中性名模拟宿主展开后的工具名） */
const POOL_TOOL = 'pool_probe_tool';

/** 最小工具定义（自定义注册用） */
const POOL_TOOL_DEF: ToolDefinition = {
  name: POOL_TOOL,
  description: '池内探针工具',
  parameters: { type: 'object', properties: {}, required: [] },
};

/** 仓库根（内置角色包唯一内容源 = <repoRoot>/role-packs/） */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

describe('resolveMounts（唯一解析点 · S1a）', () => {
  it('按角色包分桶、server / skill 分列并去重', () => {
    const mounts: MountRecord[] = [
      { rolePack: '甲', kind: 'server', ref: 'fs' },
      { rolePack: '甲', kind: 'skill', ref: 'skill-a' },
      { rolePack: '乙', kind: 'server', ref: 'github' },
      { rolePack: '甲', kind: 'server', ref: 'fs' },
      { rolePack: '甲', kind: 'skill', ref: 'skill-b' },
    ];
    expect(resolveMounts('甲', mounts)).toEqual({
      servers: ['fs'],
      skills: ['skill-a', 'skill-b'],
      skillMountExplicit: true,
    });
    expect(resolveMounts('乙', mounts)).toEqual({
      servers: ['github'],
      skills: [],
      skillMountExplicit: false,
    });
    expect(resolveMounts('丙', mounts)).toEqual({
      servers: [],
      skills: [],
      skillMountExplicit: false,
    });
  });
});

describe('ToolExecutor 来源二分与挂载轴（S1a · D2）', () => {
  let projectPath: string;
  let executor: ToolExecutor;

  beforeEach(async () => {
    projectPath = await mkdtemp(join(tmpdir(), 'memora-mounts-'));
    executor = new ToolExecutor(
      projectPath,
      new SecurityGuard(projectPath, projectPath),
      new InMemoryStorage(),
    );
  });

  afterEach(async () => {
    await rm(projectPath, { recursive: true, force: true });
  });

  it('host 原生工具（缺省 source）注册即暴露，不受挂载影响', () => {
    executor.registerTool({ ...POOL_TOOL_DEF, name: 'host_native_probe' }, async () => 'ok');
    expect(executor.list.map((t) => t.name)).toContain('host_native_probe');
  });

  it('mcp 来源工具未挂载 ⇒ 不进 list；挂载后进 list（D2 收紧方向）', () => {
    executor.registerTool(POOL_TOOL_DEF, async () => 'ok', { source: 'mcp' });
    expect(executor.list.map((t) => t.name)).not.toContain(POOL_TOOL);

    executor.setToolMounts([POOL_TOOL]);
    expect(executor.list.map((t) => t.name)).toContain(POOL_TOOL);
  });

  it('未挂载的 mcp 工具执行闸同拒（对 LLM 语义不存在，不穿透执行面）', async () => {
    executor.registerTool(POOL_TOOL_DEF, async () => 'ok', { source: 'mcp' });
    const out = await executor.execute(POOL_TOOL, '{}');
    expect(out).toContain('尚未挂载到当前角色');

    executor.setToolMounts([POOL_TOOL]);
    const ok = await executor.execute(POOL_TOOL, '{}');
    expect(ok).toBe('ok');
  });

  it('§8.3 #3 回喂：mount 层给出两个既有入口的可操作提示（只是入口，不是自动挂载）', async () => {
    executor.registerTool(POOL_TOOL_DEF, async () => 'ok', { source: 'mcp' });
    const outcomes: ToolOutcome[] = [];
    const out = await executor.execute(POOL_TOOL, '{}', undefined, (o) => outcomes.push(o));

    expect(out).toContain('[ERR:TOOL:NOT_EXPOSED]');
    expect(out).toContain('尚未挂载到当前角色');
    expect(out).toContain('设置 → 角色权限');
    expect(out).toContain('本会话 MCP');
    expect(out).not.toContain('已自动为你挂');
    expect(outcomes[0]).toMatchObject({ status: 'blocked', blockedReason: 'not_exposed' });
  });

  it('toolWhitelist === null 不构成对 mcp 的放行（全开只覆盖内置特权工具）', () => {
    executor.setToolWhitelist(null);
    executor.registerTool(POOL_TOOL_DEF, async () => 'ok', { source: 'mcp' });
    expect(executor.list.map((t) => t.name)).not.toContain(POOL_TOOL);
  });

  it('deny 仍早于来源二分：已挂载的 mcp 工具被 deny 时仍不可见', () => {
    executor.registerTool(POOL_TOOL_DEF, async () => 'ok', { source: 'mcp' });
    executor.setToolMounts([POOL_TOOL]);
    executor.setDenyTools([POOL_TOOL]);
    expect(executor.list.map((t) => t.name)).not.toContain(POOL_TOOL);
  });

  it('explainToolSurface：visible 与 list 逐项相等，未挂载 mcp 工具归 mount 层', () => {
    executor.registerTool(POOL_TOOL_DEF, async () => 'ok', { source: 'mcp' });
    const explain = executor.explainToolSurface();
    expect(explain.visible).toEqual(executor.list.map((t) => t.name));
    expect(explain.blocked.find((b) => b.name === POOL_TOOL)?.layer).toBe('mount');

    executor.setToolMounts([POOL_TOOL]);
    const mounted = executor.explainToolSurface();
    expect(mounted.visible).toEqual(executor.list.map((t) => t.name));
    expect(mounted.blocked.find((b) => b.name === POOL_TOOL)).toBeUndefined();
  });
});

describe('会话授权（来源 a · S2）', () => {
  let projectPath: string;
  let executor: ToolExecutor;

  beforeEach(async () => {
    projectPath = await mkdtemp(join(tmpdir(), 'memora-session-grant-'));
    executor = new ToolExecutor(
      projectPath,
      new SecurityGuard(projectPath, projectPath),
      new InMemoryStorage(),
    );
    executor.registerTool(POOL_TOOL_DEF, async () => 'ok', { source: 'mcp' });
  });

  afterEach(async () => {
    await rm(projectPath, { recursive: true, force: true });
  });

  it('未挂载的 mcp 工具经会话授权可见且可执行；撤销（空集）后立即消失', async () => {
    expect(executor.list.map((t) => t.name)).not.toContain(POOL_TOOL);
    executor.setSessionGrant([POOL_TOOL]);
    expect(executor.list.map((t) => t.name)).toContain(POOL_TOOL);
    expect(await executor.execute(POOL_TOOL, '{}')).toBe('ok');

    executor.setSessionGrant([]);
    expect(executor.list.map((t) => t.name)).not.toContain(POOL_TOOL);
    expect(await executor.execute(POOL_TOOL, '{}')).toContain('尚未挂载到当前角色');
  });

  it('会话授权不穿透三类前置否决：deny / allowOnly / 组面各自仍挡住', () => {
    executor.setSessionGrant([POOL_TOOL]);
    executor.setDenyTools([POOL_TOOL]);
    expect(executor.list.map((t) => t.name)).not.toContain(POOL_TOOL);
    expect(executor.explainToolSurface().blocked.find((b) => b.name === POOL_TOOL)?.layer).toBe(
      'deny',
    );
    executor.setDenyTools([]);

    executor.setToolAllowOnly(['__another_tool__']);
    expect(executor.list.map((t) => t.name)).not.toContain(POOL_TOOL);
    expect(executor.explainToolSurface().blocked.find((b) => b.name === POOL_TOOL)?.layer).toBe(
      'allowOnly',
    );
    executor.setToolAllowOnly(null);

    executor.setToolGroupSurface({
      allowedGroups: new Set<ToolGroup>(['readonly']),
      disabledGroups: new Set<ToolGroup>(),
      disabledTools: new Set<string>(),
    });
    expect(executor.list.map((t) => t.name)).not.toContain(POOL_TOOL);
    expect(executor.explainToolSurface().blocked.find((b) => b.name === POOL_TOOL)?.layer).toBe(
      'group:allowedGroups',
    );
  });

  it('D6：只读包 + 会话授权非只读 MCP 工具，执行仍被只读闸拒 [ERR:TOOL:READONLY_DENIED]', async () => {
    executor.setSessionGrant([POOL_TOOL]);
    // 工具在暴露面可见（来源 a 只穿透挂载轴），执行面由 ToolRunner 只读闸另判
    expect(executor.list.map((t) => t.name)).toContain(POOL_TOOL);
    const execute = vi.fn(
      async (
        name: string,
        args: string,
        emitOutcome?: (outcome: ToolOutcome) => void,
        toolCallId?: string,
        signal?: AbortSignal,
      ) => executor.execute(name, args, undefined, emitOutcome, toolCallId, signal),
    );
    const runner = new ToolRunner({
      execute,
      getStrategy: () =>
        ({ ...DEFAULT_L2_STRATEGY, toolReadonly: 'readonly' }) as L2RuntimeStrategy,
      allTools: () => executor.allToolDefinitions,
      tracer: NOOP_TRACER,
    });
    const result = await runner.runOne({
      id: 't1',
      type: 'function',
      function: { name: POOL_TOOL, arguments: '{}' },
    });
    expect(result.status).toBe('blocked');
    expect(result.blockedReason).toBe('readonly_denied');
    expect(result.text).toContain('[ERR:TOOL:READONLY_DENIED]');
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('S0 结构性验收：内置角色包 × 池内 server 出口 ≡ list', () => {
  it('每个内置角色包下 explainToolSurface().visible 与 list 逐项相等', async () => {
    // 内置角色包清单从仓库根 role-packs 现读（不写死名字清单）
    const rpm = new RolePackManager(REPO_ROOT);
    await rpm.load();
    const packNames = rpm.listMeta().map((m) => m.name);
    expect(packNames.length).toBeGreaterThan(0);

    const projectPath = await mkdtemp(join(tmpdir(), 'memora-s0-'));
    try {
      const storage = new InMemoryStorage();
      const security = new SecurityGuard(projectPath, projectPath);
      const provider = {
        name: 'mock-provider',
        chat: async function* () {
          yield { content: '' } as LlmChunk;
        },
      } as unknown as LlmProvider;
      const pctx = {
        projectPath,
        projectName: 's0-test',
        memoraDir: projectPath,
        index: storage,
        security,
        bootstrapMemories: [],
      } as ProjectContext;

      for (const packName of packNames) {
        const input: AssembleInput = {
          provider,
          backgroundProvider: provider,
          projectPath,
          configDir: REPO_ROOT,
          activeRolePack: packName,
          maxContextTokens: 1000,
          sessionStore: undefined,
          tracer: undefined,
          messages: undefined,
          enableContextSummary: false,
          rolePackTeams: [],
          existingSkillManager: null,
        };
        const output = await assembleComponents(pctx, input);
        // 池内至少一台 server：注册一个 source='mcp' 的假工具（未挂载）
        output.toolExec.registerTool(POOL_TOOL_DEF, async () => 'ok', { source: 'mcp' });

        const explain = output.toolExec.explainToolSurface();
        expect(explain.visible, `角色包「${packName}」出口与 list 不一致`).toEqual(
          output.toolExec.list.map((t) => t.name),
        );
        // 未挂载的池内工具必被挡在 mount 层（D4：装一台 server 不会自动可见）
        expect(explain.blocked.find((b) => b.name === POOL_TOOL)?.layer).toBe('mount');

        // 挂载后仍与 list 逐项相等
        output.toolExec.setToolMounts([POOL_TOOL]);
        expect(output.toolExec.explainToolSurface().visible).toEqual(
          output.toolExec.list.map((t) => t.name),
        );
        await output.sessionManager?.destroy?.();
      }
    } finally {
      await rm(projectPath, { recursive: true, force: true });
    }
  });
});

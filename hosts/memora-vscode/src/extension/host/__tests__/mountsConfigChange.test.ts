/**
 * 挂载表设置变更分支测试（MCP-MOUNT-COVERAGE-1 闭环）
 *
 * 判据：
 *   ① 行为：`affectsConfiguration('memora.mounts')` 为真 ⇒ 经 runOnAssembledAgent 对已装配 Agent
 *      调唯一对账点 applyAgentMounts（现读 readMounts，技能面 + 工具面同时更新）；
 *   ② 非挂载表配置变更 ⇒ 零调用（不误触发）；
 *   ③ 接线守卫：`extension.ts` 的 onDidChangeConfiguration 回调内确实调了 handleMountsConfigChange
 *      （extension.ts 依赖整棵 VS Code 宿主无法端到端起测，按仓库接线守卫口径锚定契约串）。
 */
// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ configStore: new Map<string, unknown>() }));

vi.mock('vscode', () => ({
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  l10n: {
    t: (message: string, ...args: unknown[]): string =>
      message.replace(/\{(\d+)\}/g, (whole, index: string) => {
        const value = args[Number(index)];
        return value === undefined ? whole : String(value);
      }),
  },
  workspace: {
    getConfiguration: (section: string) => ({
      get: <T>(key: string, defaultValue?: T): T => {
        const full = `${section}.${key}`;
        return (h.configStore.has(full) ? h.configStore.get(full) : defaultValue) as T;
      },
      update: async (): Promise<void> => {},
    }),
  },
  window: { showInformationMessage: vi.fn() },
}));

import type { Agent, ToolDefinition, ToolHandler } from '@zooique/memora';
import { handleMountsConfigChange, type RunOnAssembledAgent } from '../mountsConfigChange.js';
import type { ToolRegistrar } from '../mcp/toolRegistry.js';

/** 记录技能面 / 工具面下穿清单的假 Agent（与 mountSync.test 同形） */
function makeAgent(): {
  agent: Agent;
  skillCalls: Array<string[] | null>;
  mountCalls: string[][];
} {
  const skillCalls: Array<string[] | null> = [];
  const mountCalls: string[][] = [];
  const registrar: ToolRegistrar = {
    registerTool: (_definition: ToolDefinition, _handler: ToolHandler) => {},
    removeTool: () => {},
    setToolMounts: (names) => {
      mountCalls.push([...names]);
    },
    setSessionGrant: () => {},
  };
  const agent = {
    tools: registrar,
    skills: {
      setMountedSkills: (names: Iterable<string> | null) => {
        skillCalls.push(names === null ? null : [...names]);
      },
    },
    rolePacks: {
      get activeName() {
        return '甲';
      },
    },
  } as unknown as Agent;
  return { agent, skillCalls, mountCalls };
}

describe('handleMountsConfigChange（extension 配置变更挂载分支）', () => {
  it('命中 memora.mounts ⇒ 经 runOnAssembledAgent 现读挂载表并对账技能面与工具面', () => {
    h.configStore.clear();
    h.configStore.set('memora.mounts', [
      { rolePack: '甲', kind: 'server', ref: 'fs' },
      { rolePack: '甲', kind: 'skill', ref: 'skill-a' },
    ]);
    const { agent, skillCalls, mountCalls } = makeAgent();
    const labels: string[] = [];
    const run: RunOnAssembledAgent = vi.fn((action, label) => {
      labels.push(label);
      void action(agent);
    });
    const event = {
      affectsConfiguration: (section: string): boolean => section === 'memora.mounts',
    };

    handleMountsConfigChange(event, run);

    expect(labels).toEqual(['role mounts sync']);
    expect(skillCalls).toEqual([['skill-a']]);
    // 本用例无运行中的 MCP server（running = null）⇒ 工具面展开集为空；
    // server → 工具名的真实展开由 mcpRuntime.test.ts 覆盖，这里只锁定对账函数被调用
    expect(mountCalls).toEqual([[]]);
  });

  it('非挂载表配置变更 ⇒ 不调用 runOnAssembledAgent（不误触发其他键）', () => {
    h.configStore.clear();
    const run: RunOnAssembledAgent = vi.fn();
    const event = {
      affectsConfiguration: (section: string): boolean =>
        section === 'memora.disabledSkills' || section === 'memora.providers',
    };

    handleMountsConfigChange(event, run);

    expect(run).not.toHaveBeenCalled();
  });

  it('接线守卫：extension.ts 的 onDidChangeConfiguration 回调调用 handleMountsConfigChange', () => {
    const src = readFileSync(new URL('../../extension.ts', import.meta.url), 'utf8');
    const listenerAt = src.indexOf('vscode.workspace.onDidChangeConfiguration((e) => {');
    const callAt = src.indexOf('handleMountsConfigChange(e, runOnAssembledAgent);');
    expect(listenerAt).toBeGreaterThanOrEqual(0);
    expect(callAt).toBeGreaterThan(listenerAt);
    expect(src).toContain("from './host/mountsConfigChange.js'");
    // 旧内联分支不得残留两条真源
    expect(src).not.toContain('e.affectsConfiguration(MOUNTS_SETTING_KEY)');
    expect(src).not.toContain('applyAgentMounts(agent, readMounts())');
  });
});

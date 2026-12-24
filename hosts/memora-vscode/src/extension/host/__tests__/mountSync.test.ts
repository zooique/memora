// @vitest-environment node
/**
 * 挂载对账单点（host/mountSync.ts）测试（S1a）
 *
 * 被测不变量（技能面可直接观察；工具面落 WeakMap，端到端见 mcpRuntime.test.ts 的对应对账用例）：
 *   1. 有激活角色 + 有显式 skill 记录 ⇒ 技能面收窄为该角色的 skill refs；
 *   2. 无显式 skill 记录 ⇒ 必须传 null 复位（覆盖上一次收窄，不得残留旧清单）；
 *   3. 未激活任何角色 ⇒ 技能面复位 + 工具面清空（不放行池内任何物件）；
 *   4. 同一函数重复调用（角色切换 / 挂载表变更）每次都以当下入参重算，不读旧缓存。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  l10n: {
    t: (message: string, ...args: unknown[]): string =>
      message.replace(/\{(\d+)\}/g, (whole, index: string) => String(args[Number(index)] ?? whole)),
  },
}));

import type { Agent, MountRecord, ToolDefinition, ToolHandler } from '@zooique/memora';
import { applyAgentMounts } from '../mountSync.js';
import type { ToolRegistrar } from '../mcp/toolRegistry.js';

/** 记录技能面与工具面被下穿的清单（技能面 null = 复位默认全挂） */
function setup(activePack: string | null): {
  agent: Agent;
  skillCalls: Array<string[] | null>;
  mountCalls: string[][];
  setActivePack: (name: string | null) => void;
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
  let pack = activePack;
  const agent = {
    tools: registrar,
    skills: {
      setMountedSkills: (names: Iterable<string> | null) => {
        skillCalls.push(names === null ? null : [...names]);
      },
    },
    rolePacks: {
      get activeName() {
        return pack;
      },
    },
  } as unknown as Agent;
  return {
    agent,
    skillCalls,
    mountCalls,
    setActivePack: (name) => {
      pack = name;
    },
  };
}

const RECORDS: readonly MountRecord[] = [
  { rolePack: '甲', kind: 'server', ref: 'fs' },
  { rolePack: '甲', kind: 'skill', ref: 'skill-a' },
  { rolePack: '甲', kind: 'skill', ref: 'skill-b' },
  { rolePack: '乙', kind: 'server', ref: 'git' },
  { rolePack: '乙', kind: 'skill', ref: 'skill-c' },
];

describe('applyAgentMounts（宿主唯一挂载对账点）', () => {
  it('有激活角色 + 显式 skill 记录：技能面收窄为该角色 skill refs（不含其他角色）', () => {
    const { agent, skillCalls } = setup('甲');
    applyAgentMounts(agent, RECORDS);
    expect(skillCalls).toEqual([['skill-a', 'skill-b']]);
  });

  it('该角色无显式 skill 记录：传 null 复位默认全挂（切到无记录角色 / 删光记录不得残留上次收窄）', () => {
    const { agent, skillCalls, setActivePack } = setup('甲');
    applyAgentMounts(agent, RECORDS);
    expect(skillCalls).toEqual([['skill-a', 'skill-b']]);

    // 切到有 server 记录但无 skill 记录的角色 ⇒ 技能面必须复位
    setActivePack('丙');
    applyAgentMounts(agent, [...RECORDS, { rolePack: '丙', kind: 'server', ref: 'fs' }]);
    expect(skillCalls).toEqual([['skill-a', 'skill-b'], null]);

    // 同一角色把 skill 记录删光 ⇒ 同样复位
    applyAgentMounts(agent, []);
    expect(skillCalls).toEqual([['skill-a', 'skill-b'], null, null]);
  });

  it('未激活任何角色包：技能面复位 + 工具面清空（池内物件一律不放行）', () => {
    const { agent, skillCalls, mountCalls } = setup(null);
    applyAgentMounts(agent, RECORDS);
    expect(skillCalls).toEqual([null]);
    expect(mountCalls).toEqual([[]]);
  });
});

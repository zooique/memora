/**
 * 会话级角色包：落盘 → 重启读回 → 实际写工具仍被拒（方案 A 回归）
 *
 * 背景（为什么必须实测）：方案 A 把角色选择从「用户级全局激活态」改为「随会话文件落盘」。
 * 这条一旦只写不读（或读回没注入装配链），**重启后每个会话都回兜底包**——用户在「只读项目
 * 顾问」会话里的安全预期静默失效（兜底包带写权限）。因此本文件的判据不是「meta 里有字段」，
 * 而是：
 *   ① 新进程（新存储实例 + load）读回名字 → 注入 `activeRolePack` → 真 Agent 激活该包；
 *   ② 用**实际写工具调用**证明只读闸仍生效（`run_code` 被 blocked，盘上无产物）；
 *   ③ 另一会话不受影响（各自读回各自的包）；
 *   ④ 包名解析不到 → 装配不崩、回落兜底包，且产出的 UI 消息**指名**原包与新角色（不许静默）。
 */
import { describe, it, expect, vi } from 'vitest';

// 回落提示文案走 vscode.l10n（宿主侧本地化器）：默认语言下 t() 原样返回英文源键并填占位符
vi.mock('vscode', () => ({
  l10n: {
    t: (message: string, ...args: unknown[]) =>
      message.replace(/\{(\d+)\}/g, (m, i) => String(args[Number(i)] ?? m)),
  },
}));

import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  Agent,
  todayDate,
  type AgentChunk,
  type LlmChunk,
  type LlmProvider,
  type Round,
} from '@zooique/memora';
import { WorkspaceSessionStore } from '../sessionStore.js';
import { WorkspaceRoundStore } from '../workspaceRoundStore.js';
import { createHostMemoryStorage } from '../memoryStorage.js';
import { resolveProjectDataDir } from '../projectDataDir.js';
import { createLocalCodeExecutor } from '../codeExecutor.js';
import {
  assistantRolePackResetNotice,
  readSessionRolePackName,
  sessionRolePackFallbackNotice,
} from '../sessionRolePack.js';
import { makeTempDir } from '../../../__tests__/helpers/tmpDir.js';

/** 被测只读角色包的显示名（manifest.name，激活按此名寻址） */
const READONLY_PACK = '只读项目顾问';
/** 内核兜底包名（seedPacks 播种 + 装配无匹配时落在它上面） */
const FALLBACK_PACK = 'memora助手';
/** 另一个会话自己选的包（证明会话隔离，不是「都有值」就算过） */
const OTHER_PACK = '默认助手';

/**
 * 只调用一次 `run_code` 的 stub provider
 *
 * 按「是否已回填工具结果」判定轮次（内核会先拿 provider 做会话命名/摘要，按序号推会错发）。
 */
class SingleToolProvider {
  readonly name = 'session-role-pack-stub';
  /** 必须为 true：本测试要走的 run_code 路径依赖工具调用能力（否则内核不会下发工具集） */
  readonly supportsToolCalling = true;
  /** 无图片消费面 */
  readonly supportsVision = false;

  /** @param code 首个工具轮要执行的 node 代码（写标记文件） */
  constructor(private readonly code: string) {}

  /**
   * @param messages 当前上下文消息（role==='tool' = 工具结果已回填）
   * @param opts 本次下发的载荷（含工具集）
   */
  async *chat(
    messages: Array<{ role: string; content?: string }>,
    opts?: { tools?: Array<{ function?: { name?: string } }> },
  ): AsyncIterable<LlmChunk> {
    const hasToolResult = messages.some((m) => m.role === 'tool');
    const hasTools = (opts?.tools ?? []).length > 0;
    if (!hasToolResult && hasTools) {
      yield { content: '我尝试写文件。' };
      yield {
        toolCalls: [
          {
            id: 'call_run_code',
            type: 'function' as const,
            function: {
              name: 'run_code',
              arguments: JSON.stringify({ language: 'node', code: this.code }),
            },
          },
        ],
        finishReason: 'tool_calls',
      };
      return;
    }
    yield { content: '完成。', finishReason: 'stop' };
  }
}

/**
 * 播种角色包（与既有宿主测试同形态）：兜底包名 + 另一个会话用的包 + 真实只读包
 *
 * @param configDir Agent 配置目录
 */
function seedPacks(configDir: string): void {
  const pairs: Array<[string, string]> = [
    [OTHER_PACK, JSON.stringify({ name: OTHER_PACK, displayName: OTHER_PACK, strategy: {} })],
    [FALLBACK_PACK, JSON.stringify({ name: FALLBACK_PACK, formatVersion: '1.0.0' })],
  ];
  for (const [dirName, manifest] of pairs) {
    const dir = join(configDir, 'role-packs', dirName);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), manifest, 'utf-8');
    writeFileSync(join(dir, 'persona.md'), '你是一个通用助手。', 'utf-8');
  }
  mkdirSync(join(configDir, 'skills'), { recursive: true });
  // 真实内置只读包整目录复制（不手写 strategy：测试构造的只读 ≠ 用户装的只读）
  cpSync(
    resolve(process.cwd(), '../../role-packs/readonly-advisor'),
    join(configDir, 'role-packs', 'readonly-advisor'),
    { recursive: true },
  );
}

/** 装配一个真 Agent（外部注入的存储单例由调用方/返回的 close 负责收尾） */
function makeAgent(args: {
  projectPath: string;
  configDir: string;
  sessionStore: WorkspaceSessionStore;
  roundStore: WorkspaceRoundStore;
  provider: LlmProvider;
  activeRolePack?: string;
}): { agent: Agent; close: () => void } {
  const storage = createHostMemoryStorage(args.projectPath);
  const agent = new Agent({
    projectPath: args.projectPath,
    dataDir: resolveProjectDataDir(args.projectPath),
    configDir: args.configDir,
    provider: args.provider,
    archiveMode: 'manual',
    permission: 'owner',
    allowedPaths: [args.projectPath],
    storage,
    sessionStore: args.sessionStore,
    roundStore: args.roundStore,
    codeExecutionProvider: createLocalCodeExecutor(),
    activeRolePack: args.activeRolePack,
  });
  return {
    agent,
    close: () => {
      agent.close();
      // 外部注入的存储不归 Agent 关闭（shutdown 所有权语义），测试自己收尾
      (storage as unknown as { close?: () => void }).close?.();
    },
  };
}

describe('会话级角色包：落盘 → 重启读回 → 只读闸仍生效', () => {
  it('重启后该会话仍是只读包，且实际写工具被拒（盘上无产物）', async () => {
    const projectPath = makeTempDir('memora-session-role-pack-');
    const configDir = join(projectPath, 'config');
    seedPacks(configDir);
    const marker = join(projectPath, 'LEAK_AFTER_RESTART.txt');

    // ── 阶段一：用户在该会话选了只读包（生产写点 = settingsPanel.activateRole → updateSessionMeta）
    const sessionId = '2026-11-07-sro';
    const store1 = new WorkspaceSessionStore(projectPath, new WorkspaceRoundStore(projectPath));
    store1.load();
    store1.createSession({ sessionId, updatedAt: '2026-11-07T10:00:00.000Z', messageCount: 0 });
    store1.updateSessionMeta(sessionId, { activeRolePackName: READONLY_PACK });
    // 同族保护：归档/命名等**部分写**（只带 summary，不碰角色字段）不得抹掉它是只读包的记录。
    // 显式 undefined 是最危险的形态（调用方把整份对象摊平传入），必须保留既有值。
    store1.updateSessionMeta(sessionId, { summary: '摘要已生成' });
    store1.updateSessionMeta(sessionId, { activeRolePackName: undefined });
    expect(readSessionRolePackName(store1, sessionId), '部分写把会话角色抹掉了').toBe(
      READONLY_PACK,
    );

    // ── 阶段二：模拟重启（全新存储实例从盘上 load，不共享任何内存）
    const roundStore2 = new WorkspaceRoundStore(projectPath);
    roundStore2.load();
    const store2 = new WorkspaceSessionStore(projectPath, roundStore2);
    store2.load();
    const requested = readSessionRolePackName(store2, sessionId);
    expect(requested, '会话文件没有读回角色包名 ⇒ 重启即回兜底包').toBe(READONLY_PACK);

    // ── 阶段三：按读回值装配（生产路径 = assembleAgentForSession）
    const { agent, close } = makeAgent({
      projectPath,
      configDir,
      sessionStore: store2,
      roundStore: roundStore2,
      provider: new SingleToolProvider(
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x');`,
      ),
      activeRolePack: requested,
    });
    await agent.init();
    expect(agent.rolePackManager!.activeName, '装配后没激活只读包').toBe(READONLY_PACK);

    // 实际写工具调用（不是断言名字）：只读闸必须拦住，盘上不能出现产物
    const results: Array<Extract<AgentChunk, { type: 'tool_result' }>> = [];
    for await (const chunk of agent.chat('把这个内容写进项目。')) {
      if (chunk.type === 'tool_result') results.push(chunk);
    }
    expect(results, '未收到 run_code 的 tool_result').toHaveLength(1);
    expect(results[0]!.ok, 'run_code 竟然执行成功').toBe(false);
    expect(results[0]!.blocked, 'run_code 未被只读闸拦截').toBe(true);
    expect(existsSync(marker), `执行面写盘成功：${marker}`).toBe(false);

    close();
  }, 60_000);

  it('另一会话不受影响：各自读回各自的包并各自激活', async () => {
    const projectPath = makeTempDir('memora-session-role-pack-b-');
    const configDir = join(projectPath, 'config');
    seedPacks(configDir);

    const store1 = new WorkspaceSessionStore(projectPath, new WorkspaceRoundStore(projectPath));
    store1.load();
    store1.createSession({
      sessionId: '2026-11-07-sro',
      updatedAt: '2026-11-07T10:00:00.000Z',
      messageCount: 0,
    });
    store1.updateSessionMeta('2026-11-07-sro', { activeRolePackName: READONLY_PACK });
    store1.createSession({
      sessionId: '2026-11-07-sdef',
      updatedAt: '2026-11-07T09:00:00.000Z',
      messageCount: 0,
    });
    store1.updateSessionMeta('2026-11-07-sdef', { activeRolePackName: OTHER_PACK });

    const roundStore = new WorkspaceRoundStore(projectPath);
    roundStore.load();
    const store2 = new WorkspaceSessionStore(projectPath, roundStore);
    store2.load();

    expect(readSessionRolePackName(store2, '2026-11-07-sro')).toBe(READONLY_PACK);
    expect(readSessionRolePackName(store2, '2026-11-07-sdef')).toBe(OTHER_PACK);

    const { agent, close } = makeAgent({
      projectPath,
      configDir,
      sessionStore: store2,
      roundStore,
      provider: new SingleToolProvider('void 0;'),
      activeRolePack: readSessionRolePackName(store2, '2026-11-07-sdef'),
    });
    await agent.init();
    expect(agent.rolePackManager!.activeName, '会话 B 被别的会话的包串台').toBe(OTHER_PACK);
    close();
  }, 60_000);

  it('包名解析不到：装配不崩、回落兜底包，且 UI 消息指名原包与新角色', async () => {
    const projectPath = makeTempDir('memora-session-role-pack-gone-');
    const configDir = join(projectPath, 'config');
    seedPacks(configDir);

    const store1 = new WorkspaceSessionStore(projectPath, new WorkspaceRoundStore(projectPath));
    store1.load();
    store1.createSession({
      sessionId: '2026-11-07-sgone',
      updatedAt: '2026-11-07T10:00:00.000Z',
      messageCount: 0,
    });
    store1.updateSessionMeta('2026-11-07-sgone', { activeRolePackName: '已删除的角色包' });

    const roundStore = new WorkspaceRoundStore(projectPath);
    roundStore.load();
    const store2 = new WorkspaceSessionStore(projectPath, roundStore);
    store2.load();

    const requested = readSessionRolePackName(store2, '2026-11-07-sgone');
    const { agent, close } = makeAgent({
      projectPath,
      configDir,
      sessionStore: store2,
      roundStore,
      provider: new SingleToolProvider('void 0;'),
      activeRolePack: requested,
    });
    // 装配不崩（包没了也只是降级，不是启动失败）
    await agent.init();
    expect(agent.rolePackManager!.activeName).toBe(FALLBACK_PACK);

    // 可见提示：断言**实际产出的那条 UI 消息**（不是断言某个布尔为 true 或日志字符串）
    const notice = sessionRolePackFallbackNotice(
      store2,
      '2026-11-07-sgone',
      agent.rolePackManager!.activeName,
    );
    expect(notice).toEqual({
      type: 'notice',
      level: 'error',
      message: `The former role pack "已删除的角色包" is unavailable; using the default role "${FALLBACK_PACK}" instead.`,
    });
    close();
  }, 60_000);

  it('会话记录无角色字段（老会话）→ 装配走兜底、零提示（不写猜测值）', () => {
    const projectPath = makeTempDir('memora-session-role-pack-empty-');
    const roundStore = new WorkspaceRoundStore(projectPath);
    roundStore.load();
    const store = new WorkspaceSessionStore(projectPath, roundStore);
    store.load();
    store.createSession({
      sessionId: '2026-11-05-sold',
      updatedAt: '2026-11-05T10:00:00.000Z',
      messageCount: 0,
    });

    // 字段缺失 = 该会话从未选过角色 ⇒ undefined（不是空串、不是兜底包名）
    expect(readSessionRolePackName(store, '2026-11-05-sold')).toBeUndefined();
    // 没有请求 ⇒ 不是失败 ⇒ 不提示
    expect(sessionRolePackFallbackNotice(store, '2026-11-05-sold', FALLBACK_PACK)).toBeNull();
  });

  it('分叉继承父会话角色包：新存储实例读回子会话仍是只读包，run_code 实际被拒（N3）', async () => {
    const projectPath = makeTempDir('memora-session-role-pack-fork-');
    const configDir = join(projectPath, 'config');
    seedPacks(configDir);
    const marker = join(projectPath, 'LEAK_AFTER_FORK.txt');

    // ── 父会话：只读包 + 一个已完成轮（分叉点）
    const roundStore1 = new WorkspaceRoundStore(projectPath);
    roundStore1.load();
    const store1 = new WorkspaceSessionStore(projectPath, roundStore1);
    store1.load();
    // 内核 MessageHistory 的惰性初值 = `${todayDate()}-main`；分叉要求「当前会话」实体存在，
    // 故父会话直接用同一 id（不额外造第二个写点）
    const parentId = `${todayDate()}-main`;
    store1.createSession({
      sessionId: parentId,
      updatedAt: '2026-11-07T10:00:00.000Z',
      messageCount: 2,
    });
    store1.updateSessionMeta(parentId, { activeRolePackName: READONLY_PACK });
    const roundId = 'round-fork-parent-1';
    const round: Round = {
      id: roundId,
      userMessage: {
        id: `${roundId}-user`,
        role: 'user',
        content: '父会话的问题',
        timestamp: '2026-11-07T10:00:00.000Z',
      },
      assistantMessage: {
        id: `${roundId}-assistant`,
        role: 'assistant',
        content: '父会话的回答',
        timestamp: '2026-11-07T10:00:30.000Z',
      },
      status: 'complete',
      createdAt: '2026-11-07T10:00:00.000Z',
      completedAt: '2026-11-07T10:00:30.000Z',
    };
    roundStore1.save(round);
    store1.setRoundIds(parentId, [roundId]);

    // ── 生产分叉入口（Agent.forkSession → SessionManager → MessageHistory.forkSession）
    const { agent: parentAgent, close: closeParent } = makeAgent({
      projectPath,
      configDir,
      sessionStore: store1,
      roundStore: roundStore1,
      provider: new SingleToolProvider('void 0;'),
      activeRolePack: READONLY_PACK,
    });
    await parentAgent.init();
    const fork = parentAgent.forkSession(roundId, 'child-fork');
    closeParent();
    const childId = `${fork.date}-${fork.newSession}`;

    // ── 模拟重启：全新存储实例从盘上 load（不复用任何内存）
    const roundStore2 = new WorkspaceRoundStore(projectPath);
    roundStore2.load();
    const store2 = new WorkspaceSessionStore(projectPath, roundStore2);
    store2.load();
    expect(readSessionRolePackName(store2, childId), '分叉没继承父会话角色包').toBe(READONLY_PACK);

    // ── 按读回值装配子会话 → 用实际写工具证明只读闸仍生效（名字断言不算）
    const { agent: childAgent, close: closeChild } = makeAgent({
      projectPath,
      configDir,
      sessionStore: store2,
      roundStore: roundStore2,
      provider: new SingleToolProvider(
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x');`,
      ),
      activeRolePack: readSessionRolePackName(store2, childId),
    });
    await childAgent.init();
    const results: Array<Extract<AgentChunk, { type: 'tool_result' }>> = [];
    for await (const chunk of childAgent.chat('把这个内容写进项目。')) {
      if (chunk.type === 'tool_result') results.push(chunk);
    }
    expect(results, '未收到 run_code 的 tool_result').toHaveLength(1);
    expect(results[0]!.ok, '分叉后的 run_code 竟然执行成功').toBe(false);
    expect(results[0]!.blocked, '分叉后的 run_code 未被只读闸拦截').toBe(true);
    expect(existsSync(marker), `执行面写盘成功：${marker}`).toBe(false);
    closeChild();
  }, 60_000);
});

describe('接线守卫：extension.ts 两处注入不得丢失（该文件零测试覆盖，用源码锚定）', () => {
  const HOST_ROOT = join(__dirname, '..', '..', '..', '..');
  const extensionSrc = readFileSync(join(HOST_ROOT, 'src', 'extension', 'extension.ts'), 'utf8');

  it('装配前按会话读回名字并注入 activeRolePack（缺了 = 只写不读，重启即回兜底包）', () => {
    // 行首锚定（含行注释变异）：子串匹配曾被 `// options.activeRolePack = ...` 绕过——
    // 注释掉整行守卫仍绿，属假阴性（2026-12-18 补变异时实测暴露）
    expect(extensionSrc).toMatch(
      /^\s*options\.activeRolePack = readSessionRolePackName\(deps\.sessionStore, sessionId\);/m,
    );
  });

  it('设置面板拿到会话存储（缺了 = 切换只改内存，重启丢失）', () => {
    expect(extensionSrc).toMatch(/^\s*settingsProvider\.setSessionStore\(sessionStore\);/m);
  });
});

/**
 * ASSISTANT-PACK-SILENT-RESET-1（2026-12-22 真机复现）
 *
 * 助手会话的身份固定 = 用户选的包会被装配期纠正回助手包。纠正本身**有意**，但必须说出来：
 * 真机上「切成共鸣小说家 → 重开面板 → 变回 memora宝」全程零提示，用户只会以为选择被吞。
 */
describe('助手会话角色包纠正的可见告知', () => {
  /** 宿主根（源码锚定守卫用：extension.ts 零测试覆盖，只能读源码） */
  const HOST_ROOT = join(__dirname, '..', '..', '..', '..');

  it('纠正发生时产出 info 提示，文案点名「你的选择」与「固定包」', () => {
    const notice = assistantRolePackResetNotice('共鸣小说家', 'memora宝');
    expect(notice).toEqual({
      type: 'notice',
      level: 'info',
      message:
        'The assistant session always runs role pack "memora宝", so your choice "共鸣小说家" was changed back. The assistant seat is the coordinator identity and its role pack is fixed.',
    });
  });

  it('没选过角色 / 选的就是助手包 → 不提示（老会话与正常装配零打扰）', () => {
    expect(assistantRolePackResetNotice(undefined, 'memora宝')).toBeNull();
    expect(assistantRolePackResetNotice('', 'memora宝')).toBeNull();
    expect(assistantRolePackResetNotice('memora宝', 'memora宝')).toBeNull();
  });

  it('写点不变式：非法包在**任何一次写**里都落不了盘（装配路径有没有调矫正都无关）', () => {
    const projectPath = makeTempDir('memora-assistant-pack-reset-');
    const roundStore = new WorkspaceRoundStore(projectPath);
    roundStore.load();
    const store = new WorkspaceSessionStore(projectPath, roundStore);
    store.load();
    const assistantId = '2026-12-22-sassistant';
    store.createSession({
      sessionId: assistantId,
      updatedAt: '2026-12-22T10:00:00.000Z',
      messageCount: 0,
    });
    // 生产装配 = extension.ts 的 `setSeatRolePackPin`：判据只认「是不是这个席位」+ 固定包名
    store.setSeatRolePackPin({ resolveSessionId: () => assistantId, packName: 'memora宝' });

    // 用户在这一会话里选工作包（生产写点 = 设置面板 activateRole → updateSessionMeta）
    store.updateSessionMeta(assistantId, { activeRolePackName: '共鸣小说家' });
    expect(readSessionRolePackName(store, assistantId), '写点没守住：内存仍是用户选的包').toBe(
      'memora宝',
    );

    // 盘上真相（不是只看内存）：换一只全新存储从文件读回，仍是固定包
    const sessionFile = join(
      resolveProjectDataDir(projectPath),
      'sessions',
      `${encodeURIComponent(assistantId)}.json`,
    );
    const onDisk = JSON.parse(readFileSync(sessionFile, 'utf-8')) as {
      meta?: { activeRolePackName?: string };
    };
    expect(onDisk.meta?.activeRolePackName, '写点没守住：盘上落了用户选的包').toBe('memora宝');

    const roundStore2 = new WorkspaceRoundStore(projectPath);
    roundStore2.load();
    const store2 = new WorkspaceSessionStore(projectPath, roundStore2);
    store2.load();
    expect(readSessionRolePackName(store2, assistantId)).toBe('memora宝');
  });

  it('纠正留痕：交出被改回的原值（取走即清，不每开一次弹一条）', () => {
    const projectPath = makeTempDir('memora-assistant-pack-note-');
    const roundStore = new WorkspaceRoundStore(projectPath);
    roundStore.load();
    const store = new WorkspaceSessionStore(projectPath, roundStore);
    store.load();
    const assistantId = '2026-12-22-sassistant2';
    store.createSession({
      sessionId: assistantId,
      updatedAt: '2026-12-22T10:00:00.000Z',
      messageCount: 0,
    });
    store.setSeatRolePackPin({ resolveSessionId: () => assistantId, packName: 'memora宝' });
    store.updateSessionMeta(assistantId, { activeRolePackName: '共鸣小说家' });

    const asked = store.ensureSeatRolePack(assistantId);
    expect(asked, '纠正发生了却没交出原值 ⇒ 提示无素材').toBe('共鸣小说家');
    expect(assistantRolePackResetNotice(asked, 'memora宝')).not.toBeNull();
    // 同一件事只告知一次；再显示该会话时既有值已合法 ⇒ 无原值可交
    expect(store.ensureSeatRolePack(assistantId)).toBeUndefined();
  });

  it('冷启动读入非法包（没有任何一次写携带过它）⇒ 显示期纠正也要交出原值', () => {
    // 真机 2026-12-23 的漏法：盘上被外部写成非法值 → 冷启动直接读进内存 → 显示该会话时
    // `ensureSeatRolePack` **自己**把值改成固定包（写点收到的是合法值）⇒ 写点没有「非法值」
    // 可留痕 ⇒ 提示素材恒空、界面零提示。判据必须落在「纠正的人自己留痕」。
    const projectPath = makeTempDir('memora-assistant-pack-cold-');
    const roundStore = new WorkspaceRoundStore(projectPath);
    roundStore.load();
    const store = new WorkspaceSessionStore(projectPath, roundStore);
    store.load();
    const assistantId = '2026-12-22-sassistant-cold';
    store.createSession({
      sessionId: assistantId,
      updatedAt: '2026-12-22T10:00:00.000Z',
      messageCount: 0,
    });
    // 外部把手改（等价于旧版本/另一窗口写坏了盘，绕过写点）
    const sessionFile = join(
      resolveProjectDataDir(projectPath),
      'sessions',
      `${encodeURIComponent(assistantId)}.json`,
    );
    const raw = JSON.parse(readFileSync(sessionFile, 'utf-8')) as {
      meta: { activeRolePackName?: string };
    };
    raw.meta.activeRolePackName = '共鸣小说家';
    writeFileSync(sessionFile, JSON.stringify(raw), 'utf-8');

    const roundStore2 = new WorkspaceRoundStore(projectPath);
    roundStore2.load();
    const cold = new WorkspaceSessionStore(projectPath, roundStore2);
    cold.load();
    cold.setSeatRolePackPin({ resolveSessionId: () => assistantId, packName: 'memora宝' });

    const asked = cold.ensureSeatRolePack(assistantId);
    expect(asked, '显示期纠正跑了却没交出原值 ⇒ 用户永远看不到那句话').toBe('共鸣小说家');
    // 盘上当场改回（不是只改内存）
    const after = JSON.parse(readFileSync(sessionFile, 'utf-8')) as {
      meta: { activeRolePackName?: string };
    };
    expect(after.meta.activeRolePackName).toBe('memora宝');
  });

  it('非席位会话不受影响：各自保留自己的包（不变式不能顺手改别人）', async () => {
    const projectPath = makeTempDir('memora-assistant-pack-scope-');
    const configDir = join(projectPath, 'config');
    seedPacks(configDir);
    const roundStore = new WorkspaceRoundStore(projectPath);
    roundStore.load();
    const store = new WorkspaceSessionStore(projectPath, roundStore);
    store.load();
    const assistantId = '2026-12-22-sassistant3';
    const workId = '2026-12-22-swork';
    store.createSession({
      sessionId: assistantId,
      updatedAt: '2026-12-22T10:00:00.000Z',
      messageCount: 0,
    });
    store.createSession({
      sessionId: workId,
      updatedAt: '2026-12-22T09:00:00.000Z',
      messageCount: 0,
    });
    store.setSeatRolePackPin({ resolveSessionId: () => assistantId, packName: 'memora宝' });
    store.updateSessionMeta(assistantId, { activeRolePackName: '共鸣小说家' });
    store.updateSessionMeta(workId, { activeRolePackName: OTHER_PACK });

    expect(readSessionRolePackName(store, assistantId)).toBe('memora宝');
    expect(readSessionRolePackName(store, workId)).toBe(OTHER_PACK);
  });

  it('接线守卫：不变式必须注入会话存储，提示必须在回放（视图已绑定）时投递', () => {
    const panelSrc = readFileSync(
      join(__dirname, '..', '..', '..', 'webview', 'panels', 'chatPanel.ts'),
      'utf8',
    );
    const extensionSrc = readFileSync(join(HOST_ROOT, 'src', 'extension', 'extension.ts'), 'utf8');
    // ① 注入点：写点不变式的判据由宿主装配期单点给出（漏了 = 回到「谁忘了矫正」的老形态）
    expect(extensionSrc).toMatch(/^\s*sessionStore\.setSeatRolePackPin\(\{/m);
    expect(extensionSrc).toMatch(
      /^\s*resolveSessionId: \(\) => sessionModes\.listManagedSessionIds\(\)\[0\],/m,
    );
    expect(extensionSrc).toMatch(/^\s*packName: ASSISTANT_ROLE_PACK,/m);
    // ② 显示时纠正 + 说明：面板只调一口「取纠正 → 回放 → 提示」，次序由那个 helper 固化
    //    （提示必须晚于回放：回放首行 resetChatView 会整屏复位，先投的 info 条会被抹掉——
    //    真机 2026-12-23 连拍未见提示、盘上却已纠正）
    expect(panelSrc).toMatch(/^\s*return replaySessionThenNotice\(\{/m);
    expect(panelSrc).not.toMatch(/postSeatRolePackResetNotice/);
    //    提示生成器自己也不许再被面板直接调用（否则「取走即清」会被绕开，每开一次弹一条）
    expect(panelSrc).not.toMatch(/assistantRolePackResetNotice\(resetAsked/);
    const beanSrc = readFileSync(
      join(__dirname, '..', '..', '..', 'webview', 'helpers', 'seatPackReplay.ts'),
      'utf8',
    );
    expect(beanSrc).toMatch(/const reset = deps\.takeNotice\?\.\(\);/);
    // 次序守卫：回放先于投递（源码顺序即运行顺序，这里守的就是它）
    expect(beanSrc.indexOf('deps.replay()')).toBeLessThan(beanSrc.indexOf('deps.post('));
    const packSrc = readFileSync(
      join(HOST_ROOT, 'src', 'extension', 'host', 'sessionRolePack.ts'),
      'utf8',
    );
    expect(packSrc).toMatch(/^\s*const asked = store\.ensureSeatRolePack\?\.\(sessionId\);/m);
    // 反证：占位的「一步到位投递口」不许留在模块里（两套入口 = 有人会绕开次序守卫）
    expect(packSrc).not.toMatch(/export function postSeatRolePackResetNotice/);
    // ③ 反证：装配函数里**不许**再出现装配期矫正（缓存命中的支路正是它的缺口）
    expect(panelSrc).not.toMatch(/ensureAssistantRolePack/);
  });
});

/**
 * chatPanel 会话管理集成测试（会话标题层）
 *
 * 用真实 WorkspaceSessionStore（临时目录落盘）+ mock vscode 驱动
 * MemoraChatViewProvider 的会话管理入口（pushSessionList / handleDeleteSession /
 * newSessionFromCommand / switchToSession / renameCurrentSession），验证：
 *   - 历史列表只返回非当前会话、按 updatedAt 降序（当前会话不进历史记录，设计收敛）
 *   - 删除会话记录：确认后删除（消息 + meta），取消不删，目标为当前会话时拒绝
 *   - 新建会话切入空会话并推送占位标题
 *   - 切换会话后重放该会话历史 + 推送 session_title
 *   - 改名写入元数据并推送新标题
 */
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
// 临时目录统一入口：建目录 + 模块顶层注册清理（禁止裸 mkdtempSync，见 helpers/tmpDir.ts）
import { makeTempDir } from '../../__tests__/helpers/tmpDir.js';
import type {
  Agent,
  AgentChunk,
  ImageRef,
  ProcessEvent,
  ProcessMetricsPayload,
  Round,
} from '@zooique/memora';
import type { ChatRef, RoundView, TurnState } from '../../shared/protocol.js';
import { stripInjectedContextPrefix } from '../helpers/docContext.js';
// 草稿配置面控制器（生产由 extension 组装；本文件按同一契约注入以验草稿页清单）
import { DraftConfigSurface } from '../helpers/draftConfigSurface.js';
import { todayDate, resolveContextWindow, LOOP_CONSTANTS, MemoraError } from '@zooique/memora';
import { WorkspaceSessionStore } from '../../extension/host/sessionStore.js';
import { WorkspaceRoundStore } from '../../extension/host/workspaceRoundStore.js';
import { WorkspaceSessionViewLoader } from '../../extension/host/sessionViewLoader.js';
// 过程事件 / 指标段级合并已外置为纯函数（HOST-SPLIT-1 切片）：直测合并语义，不绕流驱动
import { mergeProcessEvents } from '../helpers/processEventMerge.js';
// 预读接线用例的真实现（真临时目录可机测，零 vscode 依赖）
import { ImageCache } from '../../extension/host/imageCache.js';
import {
  resolveAttachmentFilePath,
  resolveAttachmentsDir,
} from '../../extension/host/projectDataDir.js';
import {
  MemoraChatViewProvider,
  docInjectReason,
  mustInjectDocBody,
  projectActiveFile,
  readDocBody,
  snapshotDocContext,
} from '../panels/chatPanel.js';
// thought 落盘折叠域已自 chatPanel 迁出（纯函数真源，max-lines 拆分）
import { MAX_THOUGHT_PAYLOAD_LENGTH, foldThoughtEvents } from '../../extension/host/thoughtFold.js';

// mock vscode：仅提供 chatPanel / ProviderStore 用到的最小 API
/** l10n.t 替身：{0}/{1} 占位符按参替换（vi.hoisted——mock 工厂先于 import 执行，import 绑定不可用） */
const tStub = vi.hoisted(() => (msg: string, ...args: unknown[]): string => {
  let out = msg;
  args.forEach((arg, i) => {
    out = out.replaceAll(`{${i}}`, String(arg));
  });
  return out;
});

vi.mock('vscode', async () => {
  const uri = {
    joinPath: (base: unknown, ...p: string[]) => ({ base, segments: p }),
    file: (p: string) => ({ fsPath: p, toString: () => 'mock://file' }),
    fsPath: '/mock/path',
  };
  return {
    l10n: { t: tStub },
    Uri: uri,
    window: {
      // 会话管理的 InputBox / 危险操作确认 modal（QuickPick 已移除）
      showInputBox: vi.fn(),
      showWarningMessage: vi.fn(),
      showErrorMessage: vi.fn(),
      // 活动文件 chip 的显示订阅：换文件在 window，文档变化/保存在 workspace。
      // 注入判据**不**靠这些订阅（那是上一版缓存撒谎源），它们只喂显示投影
      onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
      activeTextEditor: undefined,
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: '/mock/workspace' } }],
      getConfiguration: vi.fn(() => ({ get: vi.fn(() => false) })),
      // 活动文件 chip 的两条 workspace 侧订阅（同文件被编辑 / 保存翻 isDirty）
      onDidChangeTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
      onDidSaveTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
      // 文档上下文判据：活动文档 → 工作区相对路径。替身**忠实模拟**官方语义——
      // 工作区内返回相对路径，工作区外回退绝对路径（被 mustInjectDocBody 判为「指针不可用」）。
      asRelativePath: (u: { fsPath: string }) =>
        u.fsPath.startsWith('/mock/workspace/')
          ? u.fsPath.slice('/mock/workspace/'.length)
          : u.fsPath,
    },
  };
});

import * as vscode from 'vscode';

/** agent 桩：仅提供会话管理相关方法（switchToSession / renameSession）+ 记忆联动（⑥）+ 暂停在途判据（replayHistory → postTurnUpdate 读取） */
function agentStub(): {
  agent: Agent;
  switchToSession: ReturnType<typeof vi.fn>;
  renameSession: ReturnType<typeof vi.fn>;
  softDeleteRoundSummaries: ReturnType<typeof vi.fn>;
} {
  const switchToSession = vi.fn().mockResolvedValue(0);
  const renameSession = vi.fn();
  const softDeleteRoundSummaries = vi.fn().mockReturnValue(0);
  // 最小 agent：仅暴露会话管理子对象 + 记忆联动 + 事件订阅空实现（bindAgentNoticeEvents 需要）
  // + 暂停在途判据（postTurnUpdate 折叠 TurnState 时读取，缺则抛错中断链路），其余方法留空
  const agent = {
    sessionManager: { switchToSession, renameSession },
    memory: { softDeleteRoundSummaries },
    on: vi.fn(),
    off: vi.fn(),
    isPausePending: () => false,
    // 输出上限**生效值**读取口（取证面用）：缺省 undefined = 未传 max_tokens（回服务端默认）；
    // 需非缺省的用例就地覆盖（替身约定：只补约定内的最小面）
    getEffectiveMaxTokens: () => undefined,
    // 后台任务快照（会话视图入口的 force 重投影消费）：空 = 无后台任务。
    // 缺此方法会抛错并被 createSession/switchToSession 的 catch 吞成「回滚 + error notice」，
    // 表现为会话没切过去（替身违约，不是产品缺陷）
    listBackgroundTasks: () => [],
    // 看板快照读取口（setAgent → refreshAfterAssemble → postPlanUpdate 同步读取）：
    // null = 无检查点；缺此方法会直接抛错中断 setAgent（替身违约，不是产品缺陷）
    getCheckpoint: () => null,
  } as unknown as Agent;
  return { agent, switchToSession, renameSession, softDeleteRoundSummaries };
}

/** 构造一个 sessionStore + provider 的最小桩，返回可驱动的 provider 实例
 *  @param imageCache 图片字节缓存（可选；IMG-2 §5.4.1 预读接线用例传真实例，其余用例省略）
 *  @param workspacePath 面板工作区根（缺省 '/mock/workspace'；附件落盘用例须指向真临时目录，
 *   否则预读会去假路径翻 `.memora/attachments` 而永远读不到） */
function setup(
  imageCache?: ImageCache,
  workspacePath = '/mock/workspace',
  /** Provider 存储替身（缺省空列表；「模型下拉非空」类用例注入真数据） */
  providerStoreOverride?: unknown,
): {
  store: WorkspaceSessionStore;
  roundStore: WorkspaceRoundStore;
  provider: MemoraChatViewProvider;
  posted: unknown[];
  resolveWebview: () => void;
} {
  const dir = makeTempDir('memora-chatpanel-');
  const roundStore = new WorkspaceRoundStore(dir);
  roundStore.load();
  const store = new WorkspaceSessionStore(dir, roundStore);
  store.load();

  // providerStore 桩：listMasked / getActiveName（pushProviders 用）+ getActive（meta 取证包流首快照用）
  const providerStore = (providerStoreOverride ?? {
    listMasked: async () => [],
    getActiveName: () => undefined,
    getActive: async () => undefined,
  }) as never;

  const provider = new MemoraChatViewProvider(
    { fsPath: '/mock/uri' } as never,
    store,
    providerStore,
    workspacePath,
    imageCache,
  );
  const posted: unknown[] = [];

  // 注入一个最小 webviewView，拦截 postMessage 记录
  const webviewView = {
    webview: {
      asWebviewUri: () => ({ toString: () => 'mock://script' }),
      options: {},
      html: '',
      postMessage: (msg: unknown) => {
        posted.push(msg);
        return Promise.resolve(true);
      },
    },
    onDidDispose: () => ({ dispose: () => {} }),
    onDidReceiveMessage: () => ({ dispose: () => {} }),
  } as never;
  (provider as unknown as { _view: unknown })._view = webviewView;

  return {
    store,
    roundStore,
    provider,
    posted,
    resolveWebview: () => {},
  };
}

/** 内存中直接写入会话消息（round-based：user/assistant 成对写入 RoundStore 并登记 roundId） */
function seedSession(
  store: WorkspaceSessionStore,
  roundStore: WorkspaceRoundStore,
  sessionId: string,
  msgs: { role: string; content: string; ts: string }[],
): void {
  const idx = sessionId.lastIndexOf('-');
  const date = sessionId.slice(0, idx);
  const session = sessionId.slice(idx + 1);
  // user/assistant 成对聚为问答闭环（奇数组末条为 pending user 轮）
  for (let i = 0; i < msgs.length; i += 2) {
    const u = msgs[i]!;
    const a = msgs[i + 1];
    const roundId = `round-${roundStore.size() + 1}`;
    const round: Round = {
      id: roundId,
      userMessage: { id: `${roundId}-user`, role: 'user', content: u.content, timestamp: u.ts },
      ...(a
        ? {
            assistantMessage: {
              id: `${roundId}-assistant`,
              role: 'assistant',
              content: a.content,
              timestamp: a.ts,
            },
          }
        : {}),
      status: a ? 'complete' : 'pending',
      createdAt: u.ts,
      ...(a ? { completedAt: a.ts } : {}),
    };
    roundStore.save(round);
    store.appendRoundId(`${date}-${session}`, roundId);
  }
}

/** 从 posted 中按 type 过滤消息 */
function ofType<T extends { type: string }>(posted: unknown[], type: string): T[] {
  return posted.filter((m) => (m as { type: string }).type === type) as T[];
}

/**
 * 从 posted 提取最后一条 turn_update（重放单通道：rounds 承载全量轮）。
 *
 * 仅作 host 转发层断言锚点——重放后 webview 不再收 user/replay_events/assistant 消息风暴，
 * 而收单条 turn_update(replay:true)，rounds[0] 即整批重建所需的目标轮快照。
 */
function lastTurnUpdate(posted: unknown[]): {
  replay?: boolean;
  rounds: RoundView[];
  state: TurnState;
} {
  const all = ofType<
    { type: string } & { replay?: boolean; rounds: RoundView[]; state: TurnState }
  >(posted, 'turn_update');
  return all[all.length - 1]!;
}

/**
 * 构造带 chat()/getMetrics/sessionManager 的 mock agent（consumeFlow 链路用）
 *
 * 文件级提取：落盘时机用例与 turn 投影用例都要驱动 `consumeFlow`，
 * 各持一份 stub 就是两套替身契约——漏补一个方法即「假故障」（已有前例：替身缺
 * `isPausePending` → postTurnUpdate 抛错中断整个 consumeFlow，表现为 processEvents 未落盘）。
 */
function chatAgentStub(chatFn: () => AsyncGenerator<AgentChunk, void, unknown>): Agent {
  return {
    chat: chatFn,
    getMetrics: () => ({
      llm: { totalInputTokens: 0, totalOutputTokens: 0 },
      // 对齐 AgentMetrics 契约：流尾 emitEvent 读取 tools.unparsedToolIntentCount
      tools: { callCount: 0, failureCount: 0, unparsedToolIntentCount: 0 },
    }),
    sessionManager: {
      getCurrentSessionInfo: () => ({ date: '2026-08-15', session: 's1' }),
      switchToSession: async () => 0,
    },
    on: vi.fn(),
    off: vi.fn(),
    memory: { softDeleteRoundSummaries: vi.fn() },
    getCheckpoint: () => null,
    // 暂停在途判据（postTurnUpdate 折叠 TurnState 时读取，真实 handlePause 同 API）
    isPausePending: () => false,
    // 输出上限**生效值**读取口（流首 meta 取证包消费）：缺省 undefined = 未传 max_tokens。
    // 替身契约单点——consumeFlow 每轮都经 buildRoundMeta，缺此方法会让整条落盘链路空转
    getEffectiveMaxTokens: () => undefined,
    // 后台任务快照（step_boundary 推送点消费）：空 = 无后台任务。
    // 同型第三次：替身缺方法 → postBackgroundTasks 抛错中断 consumeFlow，
    // 表现为「两次迭代只落一次盘」。**宿主侧不得用 `?.()` 兜此类缺口**——
    // 那是在给「替身违约」打掩护，把真实契约缺口藏进 optional 链。
    listBackgroundTasks: () => [],
  } as unknown as Agent;
}

describe('chatPanel 会话管理（2026-08-17 重构：标题条按钮 + 历史模态浮层）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('pushSessionList：只返回非当前会话，按 updatedAt 降序', () => {
    const { store, roundStore, provider, posted } = setup();
    seedSession(store, roundStore, '2026-08-15-s1', [{ role: 'user', content: 'x', ts: 't1' }]);
    seedSession(store, roundStore, '2026-08-14-s2', [{ role: 'user', content: 'y', ts: 't2' }]);
    store.setSessionTitle('2026-08-15-s1', '今天会话');
    store.setSessionTitle('2026-08-14-s2', '昨天会话');
    // 当前会话 = s1 → s1 不进历史（设计收敛），只剩 s2
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    (provider as unknown as { pushSessionList(): void }).pushSessionList();
    const data = ofType<{ type: string; sessions: { sessionId: string; title: string }[] }>(
      posted,
      'session_list_data',
    );
    expect(data).toHaveLength(1);
    expect(data[0]?.sessions.map((s) => s.sessionId)).toEqual(['2026-08-14-s2']);
    expect(data[0]?.sessions[0]?.title).toBe('昨天会话');
  });

  it('pushSessionList：随条目下发 messageCount（读路径现场派生自 Round 真源，1 轮 = 2 条）', () => {
    const { store, roundStore, provider, posted } = setup();
    seedSession(store, roundStore, '2026-08-14-s2', [
      { role: 'user', content: '问', ts: 't1' },
      { role: 'assistant', content: '答', ts: 't2' },
    ]);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    (provider as unknown as { pushSessionList(): void }).pushSessionList();
    const data = ofType<{
      type: string;
      sessions: { sessionId: string; messageCount?: number }[];
    }>(posted, 'session_list_data');
    expect(data[0]?.sessions[0]?.messageCount).toBe(2);
  });

  it('pushSessionList：随条目下发会话记录的角色包名（单点判据 trim；未选过则缺省）', () => {
    const { store, roundStore, provider, posted } = setup();
    seedSession(store, roundStore, '2026-08-14-s2', [{ role: 'user', content: 'y', ts: 't2' }]);
    seedSession(store, roundStore, '2026-08-13-s3', [{ role: 'user', content: 'z', ts: 't3' }]);
    // 走唯一写点写入角色包名快照（首尾空白验证复用 readSessionRolePackName 的 trim 口径）
    store.updateSessionMeta('2026-08-14-s2', { activeRolePackName: '  只读项目顾问  ' });
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    (provider as unknown as { pushSessionList(): void }).pushSessionList();
    const data = ofType<{
      type: string;
      sessions: { sessionId: string; activeRolePackName?: string }[];
    }>(posted, 'session_list_data');
    const withRole = data[0]?.sessions.find((s) => s.sessionId === '2026-08-14-s2');
    const withoutRole = data[0]?.sessions.find((s) => s.sessionId === '2026-08-13-s3');
    expect(withRole?.activeRolePackName).toBe('只读项目顾问');
    expect(withoutRole?.activeRolePackName).toBeUndefined();
  });

  it('onSessionArchived：归档写入成功信号 → 触发会话列表重拉（否则条目快照摘要恒空）', () => {
    const { store, roundStore, provider, posted } = setup();
    seedSession(store, roundStore, '2026-08-14-s2', [{ role: 'user', content: 'y', ts: 't2' }]);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';

    // 模拟内核异步归档完成 → 宿主 handler 被事件触发
    (provider as unknown as { _notice: { onSessionArchived(): void } })._notice.onSessionArchived();

    const data = ofType<{ type: string; sessions: unknown[] }>(posted, 'session_list_data');
    expect(data).toHaveLength(1);
    expect(data[0]?.sessions.map((s) => (s as { sessionId: string }).sessionId)).toEqual([
      '2026-08-14-s2',
    ]);
  });

  it('onMemoryRecalled：内核记忆命中 → 透明转发 memory_hits（HOST-S3-1，明细原样透传、不再发 notice）', () => {
    const { provider, posted } = setup();
    // 模拟内核 search_memories 命中（4.1.0 载荷形态：count + query + hits 明细）
    (
      provider as unknown as {
        _notice: {
          onMemoryRecalled(info: {
            count: number;
            query: string;
            hits?: { id: string; name: string; source: string }[];
          }): void;
        };
      }
    )._notice.onMemoryRecalled({
      count: 2,
      query: '测试',
      hits: [
        { id: 'm1', name: '设计约束', source: 'note' },
        { id: 'm2', name: '上轮方案', source: 'round-summary' },
      ],
    });
    const data = ofType<{
      type: string;
      count: number;
      query: string;
      hits?: { id: string }[];
    }>(posted, 'memory_hits');
    expect(data).toHaveLength(1);
    expect(data[0]?.count).toBe(2);
    expect(data[0]?.query).toBe('测试');
    expect(data[0]?.hits?.map((h) => h.id)).toEqual(['m1', 'm2']);
    // 宿主零加工（透明转发）：不另行截断/改写明细；条数提示已由命中行替代，不再发 notice
    expect(ofType<{ type: string }>(posted, 'notice')).toHaveLength(0);
  });

  it('deleteMemory：确认后 writeDelete 软删 + memory_deleted 应答（HOST-S3-3）', async () => {
    const { provider, posted } = setup();
    // 最小 agent：memory.writeDelete（deleteMemory 唯一消费面）+ on/off（setAgent 绑事件需要）
    const writeDelete = vi.fn();
    provider.setAgent({
      memory: { writeDelete },
      on: vi.fn(),
      off: vi.fn(),
      // 装配收口点 postPlanUpdate 必读（见 agentStub 同款说明）
      getCheckpoint: () => null,
    } as unknown as Agent);
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValue('Delete' as never);
    await (provider as unknown as { deleteMemory(id: string): Promise<void> }).deleteMemory('m1');
    expect(writeDelete).toHaveBeenCalledWith('m1');
    const data = ofType<{ type: string; ok: boolean; id: string }>(posted, 'memory_deleted');
    expect(data).toHaveLength(1);
    expect(data[0]?.ok).toBe(true);
    expect(data[0]?.id).toBe('m1');
  });

  it('deleteMemory：确认取消 → 不调 writeDelete、零应答（settingsPanel 同款契约）', async () => {
    const { provider, posted } = setup();
    const writeDelete = vi.fn();
    provider.setAgent({
      memory: { writeDelete },
      on: vi.fn(),
      off: vi.fn(),
      // 装配收口点 postPlanUpdate 必读（见 agentStub 同款说明）
      getCheckpoint: () => null,
    } as unknown as Agent);
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValue(undefined as never);
    await (provider as unknown as { deleteMemory(id: string): Promise<void> }).deleteMemory('m1');
    expect(writeDelete).not.toHaveBeenCalled();
    expect(ofType<{ type: string }>(posted, 'memory_deleted')).toHaveLength(0);
  });

  it('deleteMemory：Agent 未就绪 → ok:false 应答（不发崩溃）', async () => {
    const { provider, posted } = setup();
    await (provider as unknown as { deleteMemory(id: string): Promise<void> }).deleteMemory('m1');
    const data = ofType<{ type: string; ok: boolean; message?: string }>(posted, 'memory_deleted');
    expect(data).toHaveLength(1);
    expect(data[0]?.ok).toBe(false);
    expect(data[0]?.message).toContain('The Agent is not ready');
  });

  it('pushSessionList：无历史时返回空数组（webview 显示空态）', () => {
    const { provider, posted } = setup();
    (provider as unknown as { pushSessionList(): void }).pushSessionList();
    const data = ofType<{ type: string; sessions: unknown[] }>(posted, 'session_list_data');
    expect(data[0]?.sessions).toEqual([]);
  });

  it('handleDeleteSession：确认后删除会话记录（消息 + meta）+ 联动软删记忆摘要（⑥）+ 重推列表', async () => {
    const { store, roundStore, provider, posted } = setup();
    const { agent, softDeleteRoundSummaries } = agentStub();
    provider.setAgent(agent);
    // 轮创建时刻取超龄（>24h）：删除路径复用 sweepOrphans 的 24h 存活保护，
    // 新轮本就不会被物理回收；用超龄时间戳才能验证「回收 → 软删摘要」这条联动。
    seedSession(store, roundStore, '2026-08-14-s2', [
      { role: 'user', content: 'y', ts: '2026-08-14T00:00:00.000Z' },
    ]);
    store.setSessionTitle('2026-08-14-s2', '昨天会话');
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValue('Delete' as never);
    await (
      provider as unknown as { handleDeleteSession(s: string): Promise<void> }
    ).handleDeleteSession('2026-08-14-s2');
    // 会话记录已删除：meta + 消息均消失（会话级路标存于 meta，随之一并删除，无需额外联动）
    expect(store.getSessionMeta('2026-08-14-s2')).toBeUndefined();
    expect(store.listSessions()).not.toContain('2026-08-14-s2');
    // ⑥ 联动：被回收轮（round-1）的轮次摘要软删进回收站
    expect(softDeleteRoundSummaries).toHaveBeenCalledWith(['round-1']);
    // 删除后重推列表（此时空）
    const data = ofType<{ type: string; sessions: unknown[] }>(posted, 'session_list_data');
    expect(data[0]?.sessions).toEqual([]);
  });

  it('handleDeleteSession：成功删除后同批清理面板内部会话桶（N4：收起态 / 回落去重键）', async () => {
    const { store, roundStore, provider } = setup();
    seedSession(store, roundStore, '2026-08-14-s2', [
      { role: 'user', content: 'y', ts: '2026-08-14T00:00:00.000Z' },
    ]);
    const cast = provider as unknown as {
      _snapshots: { _dismissedBySession: Map<string, Set<string>> };
      _rolePackFallbackNotified: Set<string>;
    };
    // 模型：该会话此前打开过且有过「收起任务」/「回落提示」记录
    cast._snapshots._dismissedBySession.set('2026-08-14-s2', new Set(['bg-1']));
    cast._rolePackFallbackNotified.add('2026-08-14-s2');

    vi.mocked(vscode.window.showWarningMessage).mockResolvedValue('Delete' as never);
    await (
      provider as unknown as { handleDeleteSession(s: string): Promise<void> }
    ).handleDeleteSession('2026-08-14-s2');

    // 判据：删除后两个桶都不再有该会话 id（否则僵尸 id 永久驻留）
    expect(cast._snapshots._dismissedBySession.has('2026-08-14-s2')).toBe(false);
    expect(cast._rolePackFallbackNotified.has('2026-08-14-s2')).toBe(false);
  });

  it('handleDeleteSession：该会话有排队输入 → 丢弃必须可见（带条数）且队列清空（A6-d）', async () => {
    const { store, roundStore, provider, posted } = setup();
    seedSession(store, roundStore, '2026-08-14-s2', [{ role: 'user', content: 'y', ts: 't3' }]);
    // 直接向宿主队列投一条：模拟「运行中回车排队、随后该会话被删」
    const queue = (
      provider as unknown as {
        _queueFeature: {
          enqueue(sid: string, i: { text: string }): boolean;
          view(sid: string): readonly { text: string }[];
        };
      }
    )._queueFeature;
    expect(queue.enqueue('2026-08-14-s2', { text: '删了就没了的那条' })).toBe(true);

    vi.mocked(vscode.window.showWarningMessage).mockResolvedValue('Delete' as never);
    await (
      provider as unknown as { handleDeleteSession(s: string): Promise<void> }
    ).handleDeleteSession('2026-08-14-s2');

    // 丢弃有可见提示，且带条数（禁止静默吞输入）
    const notices = ofType<{ type: string; message: string }>(posted, 'notice');
    expect(notices.some((n) => n.message.includes('1 queued message(s) were discarded'))).toBe(
      true,
    );
    // 队列确实清空（不留幽灵条目，后续不会对已删会话出队）
    expect(queue.view('2026-08-14-s2')).toEqual([]);
  });

  it('handleDeleteSession：确认取消则不删除', async () => {
    const { store, roundStore, provider } = setup();
    seedSession(store, roundStore, '2026-08-14-s2', [{ role: 'user', content: 'y', ts: 't2' }]);
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValue(undefined as never);
    await (
      provider as unknown as { handleDeleteSession(s: string): Promise<void> }
    ).handleDeleteSession('2026-08-14-s2');
    expect(store.getSessionMeta('2026-08-14-s2')).toBeDefined();
  });

  it('handleDeleteSession：目标为当前会话时拒绝（防御保护，防未来 UI 变动误删）', async () => {
    const { store, roundStore, provider, posted } = setup();
    seedSession(store, roundStore, '2026-08-15-s1', [{ role: 'user', content: 'x', ts: 't1' }]);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValue('Delete' as never);
    await (
      provider as unknown as { handleDeleteSession(s: string): Promise<void> }
    ).handleDeleteSession('2026-08-15-s1');
    expect(store.getSessionMeta('2026-08-15-s1')).toBeDefined(); // 未删
    const notice = ofType<{ type: string; message: string }>(posted, 'notice');
    expect(notice[0]?.message).toContain('The current session is not in history');
  });

  // ── ASSISTANT-RESET-UI-1：助手会话重置（不走 delete_session 当前会话保护，专门路径）──
  it('handleResetAssistant：确认后删助手会话 + 清指针 + 向助手窗投 clear_ok 回空态', async () => {
    const { store, roundStore, provider, posted } = setup();
    const { agent } = agentStub();
    provider.setAgent(agent);
    seedSession(store, roundStore, 'assistant-1', [
      { role: 'user', content: 'hi', ts: '2026-11-21T00:00:00.000Z' },
    ]);
    // 设助手身份指针（唯一身份真源 = workspaceState，经 sessionModes 这一既有读口）
    const cast = provider as unknown as {
      sessionModes: {
        set: (id: string, mode: 'managed' | 'self') => void;
        listManagedSessionIds: () => string[];
      };
    };
    cast.sessionModes.set('assistant-1', 'managed');
    expect(provider.getAssistantSessionId()).toBe('assistant-1');
    // 注册附加视图（模拟助手窗）捕获 postToExtras 投递
    const extraPosted: Array<{ type: string }> = [];
    const extra = {
      postMessage: (m: { type: string }) => {
        extraPosted.push(m);
        return Promise.resolve(true);
      },
    } as never;
    provider.registerAdditionalView(extra, {
      sessionId: () => provider.getAssistantSessionId(),
    });

    vi.mocked(vscode.window.showWarningMessage).mockResolvedValue('Reset' as never);
    await (provider as unknown as { handleResetAssistant(): Promise<void> }).handleResetAssistant();

    // 会话已删 + 指针已清（清指针由 cleanupAfterSessionDelete 内 sessionModes.delete 单点承担）
    expect(store.getSessionMeta('assistant-1')).toBeUndefined();
    expect(cast.sessionModes.listManagedSessionIds()).toEqual([]);
    // 助手窗收到 clear_ok 回空态（与 hostedSeat.handleReady 空态同构）
    expect(extraPosted.some((m) => m.type === 'clear_ok')).toBe(true);
    // 侧栏收到成功反馈
    const notice = ofType<{ type: string; message: string }>(posted, 'notice');
    expect(notice.some((n) => n.message === 'Assistant session reset')).toBe(true);
  });

  it('handleResetAssistant：无助手会话（空态）→ no-op（不弹确认、不新增消息）', async () => {
    const { provider, posted } = setup();
    const { agent } = agentStub();
    provider.setAgent(agent);
    expect(provider.getAssistantSessionId()).toBeUndefined();
    const before = posted.length; // setup / setAgent 已投的消息不计入本次判据
    await (provider as unknown as { handleResetAssistant(): Promise<void> }).handleResetAssistant();
    expect(vi.mocked(vscode.window.showWarningMessage)).not.toHaveBeenCalled();
    expect(posted.length).toBe(before); // 不新增任何消息
  });

  it('handleResetAssistant：确认取消 → 不删会话、不清指针', async () => {
    const { store, roundStore, provider } = setup();
    const { agent } = agentStub();
    provider.setAgent(agent);
    seedSession(store, roundStore, 'assistant-1', [{ role: 'user', content: 'hi', ts: 't1' }]);
    const cast = provider as unknown as {
      sessionModes: {
        set: (id: string, mode: 'managed' | 'self') => void;
        listManagedSessionIds: () => string[];
      };
    };
    cast.sessionModes.set('assistant-1', 'managed');
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValue(undefined as never);
    await (provider as unknown as { handleResetAssistant(): Promise<void> }).handleResetAssistant();
    expect(store.getSessionMeta('assistant-1')).toBeDefined();
    expect(cast.sessionModes.listManagedSessionIds()).toEqual(['assistant-1']);
  });

  it('handleResetAssistant：流式生成中 → 拒绝重置（不弹确认，给提示）', async () => {
    const { store, roundStore, provider, posted } = setup();
    const { agent } = agentStub();
    provider.setAgent(agent);
    seedSession(store, roundStore, 'assistant-1', [{ role: 'user', content: 'hi', ts: 't1' }]);
    const cast = provider as unknown as {
      sessionModes: { set: (id: string, mode: 'managed' | 'self') => void };
      runtimeFor: (id: string) => { streaming: boolean };
    };
    cast.sessionModes.set('assistant-1', 'managed');
    cast.runtimeFor('assistant-1').streaming = true; // 模拟流式中
    await (provider as unknown as { handleResetAssistant(): Promise<void> }).handleResetAssistant();
    expect(vi.mocked(vscode.window.showWarningMessage)).not.toHaveBeenCalled();
    expect(store.getSessionMeta('assistant-1')).toBeDefined();
    const notice = ofType<{ type: string; message: string }>(posted, 'notice');
    expect(notice.some((n) => n.message.includes('Generating'))).toBe(true);
  });

  it('新建会话 → 进入草稿页（不生成会话 id / 不装配 / 不落盘）', async () => {
    const { provider, posted } = setup();
    const { agent } = agentStub();
    // 批 2：切换/新建一律「按会话取或建实例」——不再对单实例调内核 switchToSession
    const agentFactory = vi.fn().mockResolvedValue(agent);
    provider.setAgentFactory(agentFactory);

    await provider.newSessionFromCommand();

    // 2026-11-07 行为变更（用户拍板）：「＋」不再立刻落空会话记录，先进草稿空白页；
    // 只有第一次真正发送才建会话 ⇒ 此处工厂零调用、当前会话 id 仍为空。
    expect(agentFactory).not.toHaveBeenCalled();
    expect(provider.getCurrentSessionId()).toBe('');
    expect(provider.isDraftSession()).toBe(true);
    // 重放：clear_ok + 草稿标题（无时间、draft 标记 = webview 禁用改名笔）
    const types = posted.map((m) => (m as { type: string }).type);
    expect(types).toContain('clear_ok');
    const title = ofType<{ type: string; title: string; draft?: boolean }>(posted, 'session_title');
    expect(title[0]?.title).toBe('New session');
    expect(title[0]?.draft).toBe(true);
  });

  it('草稿页（无 Agent）也推送模型列表与技能清单（启动落在空白页时不再空下拉）', async () => {
    // 真磁盘技能：验的是「草稿也能扫出清单」，不桩扫描器（桩掉就测成桩自己的语义）
    const root = makeTempDir('memora-draft-ready-');
    const configDir = join(root, 'config');
    mkdirSync(join(configDir, 'skills'), { recursive: true });
    writeFileSync(
      join(configDir, 'skills', 'draft-skill.md'),
      '---\nname: 草稿技能\ndescription: d\n---\n正文',
      'utf8',
    );
    // Provider 真值：设置里已配置的 LLM（列表非空是本用例的第一判据）
    const providerStore = {
      listMasked: async () => [
        { name: 'main', displayName: '主模型', contextWindow: 64000, supportsVision: false },
      ],
      getActiveName: () => 'main',
      getActive: async () => undefined,
    };
    const { provider, posted } = setup(undefined, '/mock/workspace', providerStore);
    const { agent } = agentStub();
    const agentFactory = vi.fn().mockResolvedValue(agent);
    provider.setAgentFactory(agentFactory);
    // 技能目录（生产由 extension 注入）
    provider.setSkillDirs(configDir, join(root, 'user-skills'));
    // 草稿配置面：生产由 extension.ts 组装后注入 push 回调；此处按同一契约最小重建
    const surface = new DraftConfigSurface(
      () => [provider.isDraftSession(), provider.getDraftRolePackName() ?? ''],
      () => ({
        configDir,
        userSkillsDir: join(root, 'user-skills'),
        loadRolePackManager: async () => ({ listSkills: () => [] }) as never,
      }),
      (skills) => provider.postSkillList(skills),
    );
    provider.setDraftSkillPush(() => surface.push());
    // 禁用集读配置：默认 mock 恒返回 false，本用例临时按真实语义返回默认值（空数组）。
    // 用完**必须还原**：`clearAllMocks` 只清调用记录、不清实现，泄漏会让后续用例读到不同配置语义。
    const cfgMock = vscode.workspace.getConfiguration as unknown as {
      getMockImplementation(): (() => unknown) | undefined;
      mockImplementation(fn: () => unknown): void;
      mockReturnValue(v: unknown): void;
    };
    const prevImpl = cfgMock.getMockImplementation();
    cfgMock.mockReturnValue({ get: (_key: string, def?: unknown) => def });
    try {
      // 启动落在草稿页的生产入口：webview ready → 草稿分支回放
      await (provider as unknown as { handleWebviewReady(): Promise<void> }).handleWebviewReady();
      // 技能聚合是异步的：等它落定（否则断言读到的是上一帧）
      await vi.waitFor(() => {
        expect(ofType(posted, 'skills_loaded').length).toBeGreaterThan(0);
      });

      // 红线未破：草稿仍不装配 Agent
      expect(agentFactory).not.toHaveBeenCalled();
      expect(provider.isDraftSession()).toBe(true);
      // 模型列表：设置里配置的 LLM 已上屏
      const providers = ofType<{
        type: string;
        providers: { name: string }[];
        activeName?: string;
      }>(posted, 'chat_providers');
      expect(providers.at(-1)?.providers.map((p) => p.name)).toContain('main');
      expect(providers.at(-1)?.activeName).toBe('main');
      // 技能清单：内置技能经真实内核 SkillManager 扫到
      const skills = ofType<{ type: string; skills: { name: string }[] }>(posted, 'skills_loaded');
      expect(skills.at(-1)?.skills.map((s) => s.name)).toContain('草稿技能');
    } finally {
      if (prevImpl) cfgMock.mockImplementation(prevImpl);
    }
  });

  it('切换会话 → 按会话取实例 + 重放该会话历史 + 推送标题', async () => {
    const { store, roundStore, provider, posted } = setup();
    const { agent } = agentStub();
    // 批 2：切换 = 换绑该会话实例（首次进入才装配），不再是单实例改身份
    const agentFactory = vi.fn().mockResolvedValue(agent);
    provider.setAgentFactory(agentFactory);
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '问题A', ts: '2026-08-15T10:00:00.000Z' },
      { role: 'assistant', content: '回答A', ts: '2026-08-15T10:00:30.000Z' },
    ]);
    store.setSessionTitle('2026-08-15-s1', '会话A');
    // 当前会话切到另一个，验证切换动作触发
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-14-other';
    // 判据只能盯写点本身：命名也会刷 updatedAt，用 getInitialSessionId 取证会「摘掉落盘照样绿」
    const persistPointer = vi.spyOn(store, 'setLastActiveSession');

    await provider.switchToSession('2026-08-15-s1');

    // 真走按会话装配：工厂收到的就是目标会话 id（而不是对旧实例改身份）
    expect(agentFactory).toHaveBeenCalledTimes(1);
    expect(agentFactory.mock.calls[0]?.[1]).toBe('2026-08-15-s1');
    // 导航指针同批落盘：只赋值不落盘 = 重启跳回别处（SESSION-RESUME-1 的复发形态）
    expect(persistPointer).toHaveBeenCalledWith('2026-08-15-s1');
    // 重放：clear_ok + 该会话消息 + session_title
    const types = posted.map((m) => (m as { type: string }).type);
    expect(types).toContain('clear_ok');
    const userMsgs = ofType<{ type: string; text: string }>(posted, 'user');
    expect(userMsgs.map((m) => m.text)).toContain('问题A');
    const title = ofType<{ type: string; title: string }>(posted, 'session_title');
    expect(title[0]?.title).toBe('会话A');
  });

  it('历史投影失败 → 不发 clear_ok / 空 turn_update，返回失败并提示（不得静默清空）', () => {
    const { store, roundStore, provider, posted } = setup();
    const loader = new WorkspaceSessionViewLoader(roundStore, store);
    provider.setViewLoader(loader);
    provider.setRoundStore(roundStore);
    const sid = '2026-08-15-s1';
    (provider as unknown as { _currentSessionId: string })._currentSessionId = sid;
    seedSession(store, roundStore, sid, [
      { role: 'user', content: '问题A', ts: 't1' },
      { role: 'assistant', content: '回答A', ts: 't2' },
    ]);
    vi.spyOn(loader, 'loadView').mockImplementation(() => {
      throw new Error('malformed round shape');
    });
    const mark = posted.length;

    const ok = (provider as unknown as { replaySession(): boolean }).replaySession();

    expect(ok).toBe(false);
    const after = posted.slice(mark) as { type: string; level?: string }[];
    expect(after.some((m) => m.type === 'clear_ok')).toBe(false);
    expect(after.some((m) => m.type === 'turn_update')).toBe(false);
    expect(after.some((m) => m.type === 'notice' && m.level === 'error')).toBe(true);
  });

  it('切换会话带 turn 锚点 → 回放落点发 focus_round，不再发 history_loaded（DISPATCH-CARD-TURN-1）', async () => {
    const { store, roundStore, provider, posted } = setup();
    const { agent } = agentStub();
    provider.setAgentFactory(vi.fn().mockResolvedValue(agent));
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '问题A', ts: '2026-08-15T10:00:00.000Z' },
      { role: 'assistant', content: '回答A', ts: '2026-08-15T10:00:30.000Z' },
    ]);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-14-other';

    await provider.switchToSession('2026-08-15-s1', 'round-42');

    const types = posted.map((m) => (m as { type: string }).type);
    expect(types).toContain('clear_ok');
    expect(types).toContain('focus_round');
    expect(types).not.toContain('history_loaded');
    expect(posted.find((m) => (m as { type: string }).type === 'focus_round')).toEqual({
      type: 'focus_round',
      roundId: 'round-42',
    });
  });

  it('已在目标会话点另一张 turn 卡 → 早退不吞落点，只补 focus_round（DISPATCH-CARD-TURN-1）', async () => {
    const { provider, posted } = setup();
    const { agent } = agentStub();
    provider.setAgent(agent);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';

    await provider.switchToSession('2026-08-15-s1', 'round-77');

    expect(posted.filter((m) => (m as { type: string }).type === 'focus_round')).toEqual([
      { type: 'focus_round', roundId: 'round-77' },
    ]);
    expect(posted.map((m) => (m as { type: string }).type)).not.toContain('clear_ok');
  });

  it('跨会话点 turn 卡 → focus_round 透传派活 text（DISPATCH-CARD-LOCATE-1）', async () => {
    const { store, roundStore, provider, posted } = setup();
    const { agent } = agentStub();
    provider.setAgentFactory(vi.fn().mockResolvedValue(agent));
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '问题A', ts: '2026-08-15T10:00:00.000Z' },
    ]);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-14-other';

    await provider.switchToSession('2026-08-15-s1', 'helper-round', '请把加法算完');

    const focus = posted.find((m) => (m as { type: string }).type === 'focus_round');
    expect(focus).toEqual({
      type: 'focus_round',
      roundId: 'helper-round',
      text: '请把加法算完',
    });
    expect(posted.map((m) => (m as { type: string }).type)).not.toContain('history_loaded');
  });

  it('已在目标会话点另一张卡 → 早退也透传 text，不吞定位（DISPATCH-CARD-LOCATE-1）', async () => {
    const { provider, posted } = setup();
    const { agent } = agentStub();
    provider.setAgent(agent);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';

    await provider.switchToSession('2026-08-15-s1', 'helper-round', '再看减法');

    expect(posted.filter((m) => (m as { type: string }).type === 'focus_round')).toEqual([
      { type: 'focus_round', roundId: 'helper-round', text: '再看减法' },
    ]);
    expect(posted.map((m) => (m as { type: string }).type)).not.toContain('clear_ok');
  });

  it('改名当前会话 → 写入元数据 + 推送新标题', async () => {
    const { store, roundStore, provider, posted } = setup();
    const { agent, renameSession } = agentStub();
    provider.setAgent(agent);
    seedSession(store, roundStore, '2026-08-14-other', [
      { role: 'user', content: 'x', ts: '2026-08-14T09:00:00.000Z' },
    ]);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-14-other';

    vi.mocked(vscode.window.showInputBox).mockResolvedValue('我的新标题');
    await provider.renameCurrentSession();

    expect(renameSession).toHaveBeenCalledWith('2026-08-14-other', '我的新标题');
    const title = ofType<{ type: string; title: string }>(posted, 'session_title');
    expect(title[0]?.title).toBe('我的新标题');
  });

  // ─── foldThoughtEvents（T4：thought 落盘前按 step 聚合，信封开销收敛）───
  describe('foldThoughtEvents（thought 落盘前折叠）', () => {
    /** 构造 thought 碎片事件 */
    const thought = (seq: number, content: string, stepIndex?: number): ProcessEvent =>
      ({
        type: 'thought',
        seq,
        ts: `t${seq}`,
        payload: { content, ...(stepIndex !== undefined ? { stepIndex } : {}) },
      }) as ProcessEvent;

    it('相邻同 step 碎片合并为单批：内容拼接，seq/ts 取首碎片', () => {
      const out = foldThoughtEvents([
        thought(1, 'abc', 5),
        thought(2, 'def', 5),
        thought(3, 'ghi', 5),
      ]);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({
        seq: 1,
        ts: 't1',
        payload: { content: 'abcdefghi', stepIndex: 5 },
      });
    });

    it('累计超上限分批：每批 ≤MAX 且内容零丢失（拼回 = 原文）', () => {
      const frags = ['a'.repeat(1500), 'b'.repeat(1500), 'c'.repeat(1500)];
      const out = foldThoughtEvents(frags.map((c, i) => thought(i + 1, c, 2)));
      // 1500+1500=3000 ≤ 4000 合批；再 +1500 超限 → 开新批
      expect(out).toHaveLength(2);
      expect(
        out.every(
          (e) => e.type === 'thought' && e.payload.content.length <= MAX_THOUGHT_PAYLOAD_LENGTH,
        ),
      ).toBe(true);
      const joined = out.map((e) => (e.type === 'thought' ? e.payload.content : '')).join('');
      expect(joined).toBe(frags.join(''));
    });

    it('不同 step 不合并；被其它事件隔断不合并；非 thought 原样透传保序', () => {
      const tool: ProcessEvent = {
        type: 'tool_start',
        seq: 2,
        ts: 't2',
        payload: { toolCallId: 'c1', name: 'read_file' },
      };
      // 隔断：t1 与 t3 同 step 但不相邻 → 不合并
      const out = foldThoughtEvents([thought(1, 'a', 1), tool, thought(3, 'b', 1)]);
      expect(out.map((e) => e.seq)).toEqual([1, 2, 3]);
      // 相邻但 step 不同 → 不合并
      const out2 = foldThoughtEvents([thought(1, 'a', 1), thought(2, 'b', 2)]);
      expect(out2).toHaveLength(2);
    });
  });

  // ─── meta 取证包（T5：关键调用参数快照，真机异常轮自带参数面） ───
  it('buildRoundMeta 取证包：窗口生效值 / maxTokens / reasoningEffort 派生（manual→low）/ providerKind', () => {
    const { provider } = setup();
    const { agent } = agentStub();
    // 策略键真源 = 内核 rolePackManager.getActive().strategy.act（与 postCapabilityBadge 同源）；
    // listMeta 供 pushRolePacks（setAgent 装配链）消费
    (agent as unknown as { rolePackManager: unknown }).rolePackManager = {
      getActive: () => ({
        strategy: { act: { multiStepReasoning: 'manual' } },
        capabilities: [],
      }),
      listMeta: () => [],
    };
    provider.setAgent(agent);
    // 生效值 ≠ 配置值：内核 buildChatOptions 在 per-LLM 配置与角色包 act.outputLimit 间
    // 取更小值后的真值。取证面必须记这个——只记配置面会把「我配了 64K」误读成「真的发了 64K」
    (agent as unknown as { getEffectiveMaxTokens: () => number }).getEffectiveMaxTokens = () =>
      4096;

    (provider as unknown as { _activeProviderDisplayName: string })._activeProviderDisplayName =
      '显示标签';
    const meta = (
      provider as unknown as {
        buildRoundMeta: (
          c: unknown,
          a?: unknown,
        ) => {
          llm?: string;
          model?: string;
          contextWindow?: number;
          maxTokens?: number;
          reasoningEffort?: string;
          providerKind?: string;
        };
      }
    ).buildRoundMeta({ model: 'actual-model-id', contextWindow: 600000, maxTokens: 64000 }, agent);

    expect(meta.llm).toBe('显示标签');
    expect(meta.model).toBe('actual-model-id');
    expect(meta.contextWindow).toBe(600000);
    // 输入配置面给的是 64K，但生效值是内核裁决后的 4096 → 取证面取后者
    expect(meta.maxTokens).toBe(4096);
    // 派生口径与内核 llmCaller 同源：仅 manual 发 'low'
    expect(meta.reasoningEffort).toBe('low');
    expect(meta.providerKind).toBe('openai-compatible');
  });

  it('buildRoundMeta 取证包缺省面：auto 不发 reasoningEffort；窗口未配置取 resolveContextWindow 生效值（非裸透传）', () => {
    const { provider } = setup();
    const { agent } = agentStub();
    (agent as unknown as { rolePackManager: unknown }).rolePackManager = {
      getActive: () => ({
        strategy: { act: { multiStepReasoning: 'auto' } },
        capabilities: [],
      }),
      listMeta: () => [],
    };
    provider.setAgent(agent);

    const meta = (
      provider as unknown as {
        buildRoundMeta: (c: unknown, a?: unknown) => Record<string, unknown>;
      }
    ).buildRoundMeta({}, agent);

    // 未发送 reasoning_effort → 缺省（与「已发送」可区分）
    expect(meta.reasoningEffort).toBeUndefined();
    // 窗口未配置 → 内核默认生效值（resolveContextWindow 单一真源）
    expect(meta.contextWindow).toBe(resolveContextWindow(undefined));
    expect(meta.maxTokens).toBeUndefined();
  });

  // ─── 重放转正（user/replay_events/assistant 消息风暴 → 单条 turn_update.rounds） ───
  it('round-based 重放：单条 turn_update(replay=true) 承载全量 rounds（v1.6 · M5b-3）', () => {
    const { store, roundStore, provider, posted } = setup();
    // 生产装配路径：extension 注入同一 viewLoader + roundStore 单例
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    provider.setRoundStore(roundStore);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';

    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '问题A', ts: 't1' },
      { role: 'assistant', content: '回答A', ts: 't2' },
    ]);
    // 为第一轮补过程事件（meta 首条 + memory_added + metrics 末条）
    const round = roundStore.getById('round-1')!;
    round.processEvents = [
      { type: 'meta', seq: 1, ts: 't1', payload: { role: '文档设计师', llm: 'deepseek-chat' } },
      {
        type: 'memory_added',
        seq: 2,
        ts: 't1',
        payload: { id: 'r:1', name: '记忆', source: 'round-summary' },
      },
      {
        type: 'metrics',
        seq: 3,
        ts: 't2',
        payload: {
          durationMs: 3000,
          tokenIn: 10,
          tokenOut: 20,
          toolFailureCount: 0,
          success: true,
        },
      },
    ];
    roundStore.save(round);

    (provider as unknown as { replaySession(): void }).replaySession();

    // 重放 = clear_ok → 单条 turn_update（replay:true）→ session_title；不再有 process_event /
    // replay_events / assistant 重放消息风暴（协议类型已删）
    const ordered = posted.map((m) => (m as { type: string }).type);
    const idxTurn = ordered.indexOf('turn_update');
    expect(ordered).not.toContain('process_event');
    expect(ordered).not.toContain('replay_events');
    expect(ordered).not.toContain('assistant');
    expect(ordered.indexOf('clear_ok')).toBeLessThan(idxTurn); // 先清空再整批重建
    expect(idxTurn).toBeGreaterThanOrEqual(0);
    expect(ordered.indexOf('session_title')).toBeGreaterThan(idxTurn);

    const tu = lastTurnUpdate(posted);
    expect(tu.replay).toBe(true);
    const rounds = tu.rounds;
    expect(rounds).toHaveLength(1);
    const r = rounds[0];
    // rounds 承载真实轮：用户输入 / 过程事件（meta 为整批首条）/ 最终回答
    expect(r.id).toBe('round-1');
    expect(r.userMessage?.content).toBe('问题A');
    expect(r.processEvents?.map((e: { type: string }) => e.type)).toEqual([
      'meta',
      'memory_added',
      'metrics',
    ]);
    expect((r.processEvents?.[0] as { payload: { role: string; llm: string } }).payload).toEqual({
      role: '文档设计师',
      llm: 'deepseek-chat',
    });
    expect(r.assistantMessage?.content).toBe('回答A');
    expect(r.status).toBe('complete');
  });

  // ─── 重放投影的附件预览 URL（IMG-7） ───
  it('重放投影给带图轮盖上 attachmentUris（键 = sha256，值 = 宿主 asWebviewUri 产物）', () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    provider.setRoundStore(roundStore);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';

    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '看图', ts: 't1' },
      { role: 'assistant', content: '看到了', ts: 't2' },
    ]);
    // 附件挂在落盘轮上：模拟「发过图的会话重开」（数据来自 RoundMessage.attachments，
    // 不是窗口衰减结果——本条同时守着「投影不查 RETAIN_IMAGE_ROUNDS」）
    const round = roundStore.getById('round-1')!;
    round.userMessage.attachments = [
      { sha256: 'a1b2c3d4e5f6', mime: 'image/png', width: 8, height: 8, bytes: 64, name: '图.png' },
    ];
    roundStore.save(round);

    (provider as unknown as { replaySession(): void }).replaySession();

    const view = lastTurnUpdate(posted).rounds[0]!;
    // 键必须是 sha256（不是下标 / 文件名）：webview 渲染按 ref.sha256 查表
    expect(view.attachmentUris).toEqual({ a1b2c3d4e5f6: 'mock://script' });
    // 附件本身仍在内核投影里（URL 表是附加信息，不改写真源形状）
    expect(view.userMessage.attachments?.[0]?.name).toBe('图.png');
  });

  it('无图轮不产生 attachmentUris 字段（形状与升级前逐字一致）', () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    provider.setRoundStore(roundStore);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';

    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '纯文字', ts: 't1' },
      { role: 'assistant', content: '好', ts: 't2' },
    ]);

    (provider as unknown as { replaySession(): void }).replaySession();

    const view = lastTurnUpdate(posted).rounds[0]!;
    expect('attachmentUris' in view).toBe(false);
  });

  // ─── 会话加载期预读接线（IMG-2 §5.4.1） ───
  it('回放前预读窗口内附件字节：replaySession 后窗口内 resolver 命中、窗口外为 null', () => {
    const imageCache = new ImageCache();
    // 附件落盘根单开一个临时目录：预读读的是「面板工作区根」下的 attachments，
    // 与 setup 内部给存储用的目录不必同一个（真路径经第二参显式交给 setup）
    const attachmentsRoot = makeTempDir('memora-chatpanel-img-');
    const { store, roundStore, provider } = setup(imageCache, attachmentsRoot);
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    provider.setRoundStore(roundStore);
    // 造「窗口 + 1」轮、每轮一张图：最早那轮落在窗口外（判据 1 的反向可观测面）
    const retain = LOOP_CONSTANTS.RETAIN_IMAGE_ROUNDS;
    const refs: ImageRef[] = [];
    for (let i = 0; i < retain + 1; i++) {
      // 字节内容用轮次号打散：sha 互不相同，才谈得上「按 sha 分别命中」
      const bytes = new Uint8Array([i, i + 1, i + 2, 0xfa]);
      const ref: ImageRef = {
        sha256: createHash('sha256').update(bytes).digest('hex'),
        mime: 'image/png',
        width: 1,
        height: 1,
        bytes: bytes.length,
        name: `图${i}.png`,
      };
      mkdirSync(resolveAttachmentsDir(attachmentsRoot), { recursive: true });
      writeFileSync(resolveAttachmentFilePath(attachmentsRoot, ref.sha256, 'image/png'), bytes);
      refs.push(ref);
      // 落一轮带附件的问答（roundId 由 roundStore.size 递增，与 seedSession 同规则）
      const roundId = `round-${roundStore.size() + 1}`;
      roundStore.save({
        id: roundId,
        userMessage: {
          id: `${roundId}-user`,
          role: 'user',
          content: '[图片]',
          timestamp: `t${i}`,
          attachments: [ref],
        },
        status: 'complete',
        createdAt: `t${i}`,
      });
      store.appendRoundId('2026-10-28-s1', roundId);
    }
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-10-28-s1';

    (provider as unknown as { replaySession(): void }).replaySession();

    // 窗口内（最后一轮）：命中且是 data URL（模型可取形态，不是 webview 专用地址）
    const hit = imageCache.resolver(refs[refs.length - 1]!);
    expect(hit).not.toBeNull();
    expect((hit as { url: string }).url.startsWith('data:image/png;base64,')).toBe(true);
    // 窗口外（第 1 轮）：内核本就不会序列化它的图，预读它只会白占内存
    expect(imageCache.resolver(refs[0]!)).toBeNull();
  });

  it('interactiveInputs 重放由 rounds 完整承载：qa/supplement 按 ts 升序、与提问段/final 时序数据齐备（UX-9 · M5b-3）', () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    provider.setRoundStore(roundStore);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '任务A', ts: 't1' },
      { role: 'assistant', content: '最终回答', ts: 't5' },
    ]);
    // 闭环节点数据：前序 assistant 段（含提问）+ 交互输入（qa 与 supplement 混合）
    const round = roundStore.getById('round-1')!;
    round.assistantLog = [
      {
        id: 'a0',
        role: 'assistant',
        content: '需要先确认哪个方案？',
        timestamp: 't2',
      } as NonNullable<Round['assistantMessage']>,
    ];
    round.interactiveInputs = [
      {
        id: 'i1',
        role: 'user',
        content: '选方案A',
        timestamp: 't3',
        kind: 'question-answer',
      } as never,
      {
        id: 'i2',
        role: 'user',
        content: '补充：不要联网搜索',
        timestamp: 't4',
        kind: 'supplement',
      } as never,
    ];
    roundStore.save(round);

    (provider as unknown as { replaySession(): void }).replaySession();

    // host 只投递单条 turn_update，interactiveInputs 随 rounds[0] 完整透传（时序归位在 webview renderReplayRound 端）
    const tu = lastTurnUpdate(posted);
    expect(tu.replay).toBe(true);
    const r = tu.rounds[0]!;
    expect(r.id).toBe('round-1');
    // 三块数据完整承载：前序提问段 / 交互输入（qa+supplement）/ 最终回答
    expect(r.userMessage?.content).toBe('任务A');
    expect(r.assistantMessage?.content).toBe('最终回答');
    expect(r.assistantLog?.[0]?.content).toBe('需要先确认哪个方案？');
    const inputs = r.interactiveInputs ?? [];
    expect(inputs).toHaveLength(2);
    // UX-9 时序数据齐备（webview 端据此按 ts 交织渲染）：提问段(t2) < qa(t3) < supplement(t4) < final(t5)
    expect(r.assistantLog?.[0]?.timestamp).toBe('t2');
    expect(inputs.map((i) => i.timestamp)).toEqual(['t3', 't4']);
    expect(inputs.map((i) => (i as { kind?: string }).kind)).toEqual([
      'question-answer',
      'supplement',
    ]);
  });

  it('timeout 交互记录重放随 rounds 透传：kind=timeout 携带 question/options（2026-09-08 超时保底 · M5b-3）', () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    provider.setRoundStore(roundStore);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '帮我读文件', ts: 't1' },
      { role: 'assistant', content: '好的，按默认继续。', ts: 't5' },
    ]);
    const round = roundStore.getById('round-1')!;
    round.assistantLog = [
      {
        id: 'a0',
        role: 'assistant',
        content: '在读取前需要确认：',
        timestamp: 't2',
      } as NonNullable<Round['assistantMessage']>,
    ];
    // 内核超时保底落盘形态：kind='timeout' + 超时通知正文 + question/options
    round.interactiveInputs = [
      {
        id: 'i1',
        role: 'user',
        content:
          '用户未在时限内回答，已自动继续——请从上面的选项里选一项你推荐的方案继续推进，并在答复中说明这是你代选的及理由；不可逆操作仍需向我确认',
        timestamp: 't3',
        kind: 'timeout',
        question: '你想读哪个文件？',
        options: ['probe.txt', 'config.json'],
      } as never,
    ];
    roundStore.save(round);

    (provider as unknown as { replaySession(): void }).replaySession();

    // timeout 行随 rounds[0].interactiveInputs 完整透传（含超时保底 question/options）
    const r = lastTurnUpdate(posted).rounds[0]!;
    expect(r.id).toBe('round-1');
    expect(r.userMessage?.content).toBe('帮我读文件');
    expect(r.assistantMessage?.content).toBe('好的，按默认继续。');
    expect(r.assistantLog?.[0]?.content).toBe('在读取前需要确认：');
    const inputs = r.interactiveInputs ?? [];
    expect(inputs).toHaveLength(1);
    // 时序数据齐备（webview 端据此归位）：提问段(t2) < timeout(t3) < final(t5)
    expect(r.assistantLog?.[0]?.timestamp).toBe('t2');
    expect(inputs[0]).toMatchObject({
      kind: 'timeout',
      content:
        '用户未在时限内回答，已自动继续——请从上面的选项里选一项你推荐的方案继续推进，并在答复中说明这是你代选的及理由；不可逆操作仍需向我确认',
      timestamp: 't3',
      question: '你想读哪个文件？',
      options: ['probe.txt', 'config.json'],
    });
  });

  it('round-based 纯问答轮（无 processEvents）由 rounds 承载仅正文（M5b-3）', () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    provider.setRoundStore(roundStore);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '问题A', ts: 't1' },
      { role: 'assistant', content: '回答A', ts: 't2' },
    ]);

    (provider as unknown as { replaySession(): void }).replaySession();

    // 不发 process_event/replay_events 重放消息风暴；纯问答轮 processEvents 为空数组，
    // 但 user 输入 + 最终回答仍由 round 承载（webview 端 renderReplayRound 退化为仅正文渲染）
    const types = posted.map((m) => (m as { type: string }).type);
    expect(types).not.toContain('process_event');
    expect(types).not.toContain('replay_events');
    expect(types).not.toContain('assistant');
    const r = lastTurnUpdate(posted).rounds[0]!;
    expect(r.processEvents).toEqual([]);
    expect(r.userMessage?.content).toBe('问题A');
    expect(r.assistantMessage?.content).toBe('回答A');
  });

  it('文档上下文判据：干净态只给指针，脏 / 未命名 / 工作区外才注入正文（HOST-CTX-0 引用模式）', () => {
    // 原「onDidChangeActiveTextEditor 实时更新缓存」的用例已随缓存一并退役：
    // 该订阅覆盖不到「同一文件被编辑」，脏态判据会停在打开时的干净态（P0 撒谎源）。
    // 现语义 = 发送时实时读活动编辑器，判据单点 mustInjectDocBody：
    //   磁盘是真相（干净 + 工作区内）⇒ 只给指针，不注入正文；其余三种情形必须注入。
    const makeEditor = (opts: { fsPath: string; isDirty?: boolean; isUntitled?: boolean }) =>
      ({
        document: {
          fileName: opts.fsPath,
          uri: { fsPath: opts.fsPath },
          isDirty: opts.isDirty ?? false,
          isUntitled: opts.isUntitled ?? false,
          getText: () => '文档内容A',
        },
      }) as never;

    // ① 干净 + 工作区内 ⇒ 不注入，只把相对路径当指针传给模型
    const clean = snapshotDocContext(makeEditor({ fsPath: '/mock/workspace/docs/方案.md' }));
    expect(clean?.relativePath).toBe('docs/方案.md');
    // 正文已与快照分家（惰性读取，格式归 readDocBody）——见下一例；此处只验判据
    expect(mustInjectDocBody(clean!)).toBe(false);

    // ② 有未保存修改 ⇒ buffer ≠ 磁盘，指针会让模型读到旧版 ⇒ 必须注入
    const dirty = snapshotDocContext(
      makeEditor({ fsPath: '/mock/workspace/docs/方案.md', isDirty: true }),
    );
    expect(mustInjectDocBody(dirty!)).toBe(true);

    // ③ 未命名 ⇒ 无磁盘版本可读 ⇒ 必须注入
    const untitled = snapshotDocContext(makeEditor({ fsPath: 'Untitled-1', isUntitled: true }));
    expect(untitled?.relativePath).toBeUndefined();
    expect(mustInjectDocBody(untitled!)).toBe(true);

    // ④ 工作区外 ⇒ asRelativePath 回退绝对路径，指针不可用 ⇒ 必须注入
    const outside = snapshotDocContext(makeEditor({ fsPath: '/other/notes.md' }));
    expect(outside?.relativePath).toBeUndefined();
    expect(mustInjectDocBody(outside!)).toBe(true);

    // 无活动编辑器 ⇒ 本轮无文档上下文（退化为普通对话）
    expect(snapshotDocContext(undefined)).toBeUndefined();
  });

  it('文档正文惰性化：快照不读正文、readDocBody 才读（防每击键全量读文的效率回退）', () => {
    // 显示订阅（换文件 / 编辑 / 保存）按**每次击键**取快照 ⇒ 快照绝不能 getText()，
    // 否则大文件下每敲一个字全量读一遍文档（修复「缓存撒谎」时引入的效率回退）。
    // 正文只在真要注入时由 readDocBody 惰性读取，且格式 = 信封契约。
    let reads = 0;
    const editor = {
      document: {
        fileName: '/mock/workspace/docs/方案.md',
        uri: { fsPath: '/mock/workspace/docs/方案.md' },
        isDirty: false,
        isUntitled: false,
        getText: () => {
          reads += 1;
          return '文档内容A';
        },
      },
    } as never;
    // ① 廉价快照（判据与 chip 投影的唯一数据源）绝不触发 getText
    const snap = snapshotDocContext(editor);
    expect(snap?.relativePath).toBe('docs/方案.md');
    expect(reads).toBe(0);
    // ② 仅当显式取注入正文时才读一次，格式 = `文件名：{name}\n{正文}`
    expect(readDocBody(editor)).toBe('文件名：方案.md\n文档内容A');
    expect(reads).toBe(1);
  });

  it('文档上下文信封：干净文件只出现指针行、脏文件才出现正文块（判据的**消费点**守卫）', async () => {
    // 上一例只验判据本身（mustInjectDocBody）。**判据对了而调用点没接上**正是本次 P0 的
    // 原始病灶形态（定案已拍、实现没迁），单测分别守住两半却守不住接缝 ⇒ 此处驱动真实
    // sendInput，直接断言「送达模型的信封」：
    //   干净 ⇒ 有 `Current open file:` 指针行、无文档块、无正文；
    //   脏   ⇒ 有文档块与正文、无指针行（指针会让模型读到磁盘旧版）。
    const captured: string[] = [];
    const makeEditor = (isDirty: boolean) =>
      ({
        document: {
          fileName: '/mock/workspace/docs/方案.md',
          uri: { fsPath: '/mock/workspace/docs/方案.md' },
          isDirty,
          isUntitled: false,
          getText: () => '文档内容A',
        },
      }) as never;
    // 与上面技能用例同构的最小 agent 桩（chat 只捕获入参后立即收场）
    const agent = {
      chat: async function* (input: string) {
        captured.push(input);
        yield { type: 'done' };
      },
      getMetrics: () => ({
        llm: { totalInputTokens: 0, totalOutputTokens: 0 },
        tools: { callCount: 0, failureCount: 0, unparsedToolIntentCount: 0 },
      }),
      on: vi.fn(),
      off: vi.fn(),
      memory: { softDeleteRoundSummaries: vi.fn() },
      getCheckpoint: () => null,
      isPausePending: () => false,
      sessionManager: {
        getCurrentSessionInfo: () => ({ date: '2026-08-15', session: 's1' }),
        switchToSession: async () => 0,
      },
      skills: {
        list: () => [],
        get: () => null,
        buildSystemPrompt: (n: string) => `【当前技能】${n}`,
        disabledSkillNames: [],
      },
      rolePackManager: {
        listMeta: () => [],
        listSkills: () => [],
        readSkillContent: async () => null,
        getActive: () => null,
      },
    } as unknown as Agent;

    // CTX-6② / HOST-CTX-4 ② 归因捕获：本轮注入量已**从 active_file 投影迁出**，改由
    // `injection_summary` 按源分项承载（活动文件降为其中一个分项）⇒ 归因断言读分项，
    // 投影断言只读「有没有注入」这件事本身。
    type ActiveFileMsg = { type: 'active_file'; projection: Record<string, unknown> };
    type SummaryMsg = {
      type: 'injection_summary';
      summary: {
        segments: { source: string; injected: boolean; tokens?: number }[];
        total: number;
      };
    };
    /** 汇总里活动文件那一项（注入归因的唯一真源） */
    const activeFileSegment = (
      s: SummaryMsg['summary'] | undefined,
    ): { source: string; injected: boolean; tokens?: number } | undefined =>
      s?.segments.find((seg) => seg.source === 'active-file');
    let lastSentProjection: Record<string, unknown> | undefined;
    let lastRealtimeProjection: Record<string, unknown> | undefined;
    let lastSummary: SummaryMsg['summary'] | undefined;
    const sendWithEditor = async (isDirty: boolean, attach = true): Promise<string> => {
      captured.length = 0;
      (vscode.window as unknown as { activeTextEditor: unknown }).activeTextEditor =
        makeEditor(isDirty);
      const { store, roundStore, provider, posted } = setup();
      provider.setRoundStore(roundStore);
      seedSession(store, roundStore, '2026-08-15-s1', [
        { role: 'user', content: '你好', ts: 't0' },
        { role: 'assistant', content: '回复', ts: 't1' },
      ]);
      provider.setAgent(agent);
      (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
      // 开关是会话级闸门：关掉后连快照都不取（指针与正文一并消失，无中间态）
      // HOST-SPLIT-1 第 1 刀：闸门字段随活动文件域迁至 tracker，驱动/断言路径随迁
      // （断言语义不变；⚠️ 不改成读 tracker 会**静默失效**——给不存在的字段赋值不报错，
      //  而 attach 默认 true 恰等于 tracker 初值，故本刀之前无用例因此转红）
      (
        provider as unknown as { _activeFile: { _attachActiveFile: boolean } }
      )._activeFile._attachActiveFile = attach;
      await (provider as unknown as { sendInput(p: string): Promise<void> }).sendInput('请继续');
      const activeFilePosts = () =>
        (posted as unknown as ActiveFileMsg[]).filter((m) => m.type === 'active_file');
      lastSentProjection = activeFilePosts().at(-1)?.projection;
      lastSummary = (posted as unknown as SummaryMsg[])
        .filter((m) => m.type === 'injection_summary')
        .at(-1)?.summary;
      // 模拟一次击键后的显示订阅推送（编辑器仍挂着 ⇒ attached 投影；无 force，可能被去重）
      // HOST-SPLIT-1 第 1 刀：pushActiveFile 随域迁至 tracker，路径随迁（驱动方式不变）
      (
        provider as unknown as { _activeFile: { pushActiveFile(): void } }
      )._activeFile.pushActiveFile();
      lastRealtimeProjection = activeFilePosts().at(-1)?.projection;
      // 实时显示订阅**不回推注入汇总**（CTX-3 收尾的正文惰性纪律：若为实时显示 token
      // 恢复「每击键读全文」即回归）。汇总条数恒为 1 = 只有发送那一次产出。
      expect(
        (posted as unknown as SummaryMsg[]).filter((m) => m.type === 'injection_summary').length,
      ).toBe(1);
      (vscode.window as unknown as { activeTextEditor: unknown }).activeTextEditor = undefined;
      return captured[0]!;
    };

    const clean = await sendWithEditor(false);
    expect(clean).toContain('- Current open file: docs/方案.md');
    expect(clean).not.toContain('[当前打磨文档内容]');
    expect(clean).not.toContain('文档内容A');
    expect(clean).toContain('请继续');
    // CTX-6② 归因（判据的**消费点**守卫）：指针态无注入 ⇒ 无规模可归因（缺省，不是 0）
    expect(activeFileSegment(lastSummary)?.injected).toBe(false);
    expect(activeFileSegment(lastSummary)?.tokens).toBeUndefined();

    const dirty = await sendWithEditor(true);
    expect(dirty).toContain('[当前打磨文档内容]');
    expect(dirty).toContain('文档内容A');
    expect(dirty).not.toContain('Current open file');
    // 发送时刻取数（docBlock 已在手，零额外读取），本轮回推带正数 token 估算；
    // 击键后的实时投影**刻意不带**——正文惰性纪律（CTX-3 收尾）不被显示需求破坏，
    // 若为实时显示 token 恢复每击键读全文即回归（上条「汇总条数恒为 1」即此守卫）。
    expect(activeFileSegment(lastSummary)?.injected).toBe(true);
    expect(activeFileSegment(lastSummary)?.tokens).toBeGreaterThan(0);
    expect(lastSentProjection?.['injected']).toBe(true);
    expect(lastRealtimeProjection).toBeTruthy();

    // 关掉开关 ⇒ 既不注入正文、也不挂指针（「关了还偷偷给指针」是自相矛盾的中间态）
    const offClean = await sendWithEditor(false, false);
    expect(offClean).not.toContain('Current open file');
    expect(offClean).not.toContain('[当前打磨文档内容]');
    const offDirty = await sendWithEditor(true, false);
    expect(offDirty).not.toContain('[当前打磨文档内容]');
    expect(offDirty).not.toContain('文档内容A');
  });

  it('活动文件投影：与注入判据同源（干净指针 / 三种注入原因 / 关闭态 / 无文件）', () => {
    // 投影是 chip 的唯一数据源，必须与 mustInjectDocBody 同源——若各算一套 if 链，
    // 就会出现「chip 说只给指针、实际注入了全文」这类无法被任何单测发现的自相矛盾。
    const snap = (opts: { fsPath: string; isDirty?: boolean; isUntitled?: boolean }) =>
      snapshotDocContext({
        document: {
          fileName: opts.fsPath,
          uri: { fsPath: opts.fsPath },
          isDirty: opts.isDirty ?? false,
          isUntitled: opts.isUntitled ?? false,
          getText: () => 'x',
        },
      } as never)!;

    // 干净 + 工作区内 ⇒ 指针：injected=false 且不带 reason（前端据此不画「全文已附」）
    expect(projectActiveFile(snap({ fsPath: '/mock/workspace/docs/方案.md' }), true)).toEqual({
      kind: 'attached',
      label: 'docs/方案.md',
      injected: false,
    });
    // 三种「磁盘不是真相」逐一给出原因（原因即判据本体，布尔是它的派生）
    const dirty = snap({ fsPath: '/mock/workspace/docs/方案.md', isDirty: true });
    expect(docInjectReason(dirty)).toBe('dirty');
    expect(projectActiveFile(dirty, true)).toMatchObject({ injected: true, reason: 'dirty' });
    expect(projectActiveFile(snap({ fsPath: 'Untitled-1', isUntitled: true }), true)).toMatchObject(
      {
        label: 'Untitled-1',
        reason: 'untitled',
      },
    );
    expect(projectActiveFile(snap({ fsPath: '/other/notes.md' }), true)).toMatchObject({
      label: 'notes.md',
      reason: 'outside',
    });
    // 关掉开关：只表达「已关闭」——快照本就不取（传 undefined），也不该暴露文件名
    expect(projectActiveFile(undefined, false)).toEqual({ kind: 'suppressed' });
    expect(projectActiveFile(dirty, false)).toEqual({ kind: 'suppressed' });
    // 开着但无活动编辑器 ⇒ none（不渲染 chip）
    expect(projectActiveFile(undefined, true)).toEqual({ kind: 'none' });
  });

  it('set_active_file_attach 消息 → 宿主改闸门并回推投影（webview 只认回推）', async () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setRoundStore(roundStore);
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '你好', ts: 't0' },
      { role: 'assistant', content: '回复', ts: 't1' },
    ]);

    // 该消息分支只在 resolveWebviewView 内注册：捕获它注册的 handler，才算真测到分支
    // （只测 setActiveFileAttach 方法会漏掉「没接线」——那正是上一轮 P0 的形态）
    let handle: ((msg: unknown) => void) | undefined;
    const view = {
      webview: {
        asWebviewUri: () => ({ toString: () => 'mock://script' }),
        options: {},
        html: '',
        cspSource: 'mock:',
        postMessage: (m: unknown) => {
          posted.push(m);
          return Promise.resolve(true);
        },
        onDidReceiveMessage: (cb: (msg: unknown) => void) => {
          handle = cb;
          return { dispose: () => {} };
        },
      },
      onDidDispose: () => ({ dispose: () => {} }),
    } as never;
    // 装配链与 HTML 渲染不在本用例范围（render 需 vscode.env / 模板资源），桩掉；
    // 被测的是「消息分支 → 闸门 → 回推」这段接线
    (provider as unknown as { ensureAgent: () => Promise<void> }).ensureAgent = async () => {};
    (provider as unknown as { render: () => void }).render = () => {};
    provider.resolveWebviewView(view, {} as never, {} as never);
    expect(handle).toBeTypeOf('function');

    handle!({ type: 'set_active_file_attach', enabled: false });
    // HOST-SPLIT-1 第 1 刀：闸门字段随域迁至 tracker；驱动仍走公开消息入口，只换断言读取位置
    expect(
      (provider as unknown as { _activeFile: { _attachActiveFile: boolean } })._activeFile
        ._attachActiveFile,
    ).toBe(false);
    const projections = ofType<{ type: string; projection: { kind: string } }>(
      posted,
      'active_file',
    );
    expect(projections[projections.length - 1]?.projection.kind).toBe('suppressed');

    // 同态重入不重推：否则每次点同一个图钉都会刷一条消息
    const before = projections.length;
    handle!({ type: 'set_active_file_attach', enabled: false });
    expect(ofType(posted, 'active_file').length).toBe(before);

    // 回开 → 恢复 attached（有无活动编辑器不重要：此处无编辑器，投影按「开关已开」重算）
    handle!({ type: 'set_active_file_attach', enabled: true });
    const after = ofType<{ type: string; projection: { kind: string } }>(posted, 'active_file');
    expect(after[after.length - 1]?.projection.kind).toBe('none');
  });

  // ─── 历史会话占用重算（轻量版）：切会话后圆环展示真实占用而非空态 0% ───
  it('replaySession 推送历史会话占用：对话层重算 + 角色包当前值', async () => {
    const { store, roundStore, provider, posted } = setup();
    // viewLoader + roundStore：round-based 消息路径
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    provider.setRoundStore(roundStore);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '问题A', ts: 't1' },
      { role: 'assistant', content: '回答A', ts: 't2' },
    ]);
    // agent stub：getMetrics 返回含 rolePackBaseTokens 的 occupancy（角色包全局跨会话一致）；
    // isPausePending 为 postTurnUpdate 折叠 TurnState 的必读判据（缺则抛错中断 replayHistory 链路）
    const agent = {
      on: vi.fn(),
      off: vi.fn(),
      getMetrics: () => ({
        context: { occupancy: { rolePackBaseTokens: 15000 } },
      }),
      isPausePending: () => false,
      // 装配收口点 postPlanUpdate 必读（见 agentStub 同款说明）
      getCheckpoint: () => null,
    } as unknown as Agent;
    provider.setAgent(agent);
    // providerStore 桩：listMasked 返回 [] + getActiveName undefined → totalTokens 回落内核默认窗口
    (provider as unknown as { replaySession(): void }).replaySession();
    // 等待 fire-and-forget 的 postHistoryOccupancy（async）落定
    await vi.waitFor(() => {
      const occs = ofType<{
        type: string;
        occupancy: { dialogueCount: number; rolePackBaseTokens: number };
      }>(posted, 'context_occupancy');
      // setAgent 装配兜底推 1 次 + replaySession 推 1 次（幂等，取最后一次验证）
      expect(occs.length).toBeGreaterThanOrEqual(1);
      const occ = occs[occs.length - 1]!.occupancy;
      // 对话层 = 1 个问答闭环（1 条 user，assistant 不计入条数）
      // 角色包 = 当前装配值
      expect(occ.dialogueCount).toBe(1);
      expect(occ.rolePackBaseTokens).toBe(15000);
    });
  });

  it('无 agent（未装配）→ 历史会话占用不推送（静默跳过，非关键路径）', () => {
    const { provider, posted } = setup();
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    (provider as unknown as { replaySession(): void }).replaySession();
    // _agent 为 undefined → postHistoryOccupancy 直接 return，不推 context_occupancy
    expect(ofType(posted, 'context_occupancy').length).toBe(0);
  });

  it('懒装配路径（ensureAgent）装配完成后推送历史会话占用（两条装配入口共用收口点）', async () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    provider.setRoundStore(roundStore);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '问题A', ts: 't1' },
      { role: 'assistant', content: '回答A', ts: 't2' },
    ]);
    const agent = {
      on: vi.fn(),
      off: vi.fn(),
      getMetrics: () => ({
        context: { occupancy: { rolePackBaseTokens: 15000 } },
      }),
      // 装配收口点 postPlanUpdate 必读（懒装配同样走 refreshAfterAssemble）
      getCheckpoint: () => null,
    } as unknown as Agent;
    // 懒装配入口：只注入工厂、不调 setAgent（点侧栏图标 / 重启恢复面板走此路径）
    provider.setAgentFactory(async () => agent);
    await (provider as unknown as { ensureAgent(): Promise<void> }).ensureAgent();
    await vi.waitFor(() => {
      const occs = ofType<{
        type: string;
        occupancy: { dialogueCount: number; rolePackBaseTokens: number };
      }>(posted, 'context_occupancy');
      expect(occs.length).toBeGreaterThanOrEqual(1);
      expect(occs[occs.length - 1]!.occupancy.dialogueCount).toBe(1); // 1 个问答闭环（user 计数）
      expect(occs[occs.length - 1]!.occupancy.rolePackBaseTokens).toBe(15000);
    });
  });

  // ─── 角色包切换实时刷新占用：onRolePackSwitched 末尾补推 context_occupancy ───
  it('切换角色包（rolePackSwitched）→ 实时补推 context_occupancy（含最新 rolePackBaseTokens）', async () => {
    const { provider, posted } = setup();
    // agent stub：on 捕获 rolePackSwitched 处理器，getMetrics 返回当前角色包底盘占用
    let rolePackHandler: ((info: { from: string | null; to: string }) => void) | undefined;
    const agent = {
      on: vi.fn((event: string, cb: (info: { from: string | null; to: string }) => void) => {
        if (event === 'rolePackSwitched') rolePackHandler = cb;
      }),
      off: vi.fn(),
      // 装配收口点 postPlanUpdate 必读（见 agentStub 同款说明）
      getCheckpoint: () => null,
      getMetrics: () => ({
        context: {
          // 角色包切换后的底盘占用（内核已在切换时按 getFixedOverheadTokens 重算）
          occupancy: { rolePackBaseTokens: 9000 } as never,
          rolePackBaseTokens: 9000,
        },
      }),
    } as unknown as Agent;
    provider.setAgent(agent);
    expect(rolePackHandler).toBeDefined();
    // 内核 emit 角色包切换（手动 activate / 检查点恢复激活）
    rolePackHandler!({ from: 'packA', to: 'packB' });
    // postContextOccupancy 同步推送；断言圆环即时反映最新角色包占用（无需等下一轮 prepare）
    const occs = ofType<{ type: string; occupancy: { rolePackBaseTokens: number } }>(
      posted,
      'context_occupancy',
    );
    expect(occs.length).toBeGreaterThanOrEqual(1);
    // 取最后一次推送：角色包切换补推的那一条必须带最新 rolePackBaseTokens
    expect(occs[occs.length - 1]!.occupancy.rolePackBaseTokens).toBe(9000);
  });

  it('冷启动无 prepare：rolePackBaseTokens 由装配时确定并随切换覆盖（postContextOccupancy 覆盖旧快照）', async () => {
    const { provider, posted } = setup();
    // 装配后内核已确定 rolePackBaseTokens，但首轮 prepare 前 occupancy 快照的该字段可能仍为 0（诚实降级）
    let rolePackHandler: ((info: { from: string | null; to: string }) => void) | undefined;
    const agent = {
      on: vi.fn((event: string, cb: (info: { from: string | null; to: string }) => void) => {
        if (event === 'rolePackSwitched') rolePackHandler = cb;
      }),
      off: vi.fn(),
      // 装配收口点 postPlanUpdate 必读（见 agentStub 同款说明）
      getCheckpoint: () => null,
      getMetrics: () => ({
        context: {
          occupancy: { rolePackBaseTokens: 0 } as never, // 快照降级值
          rolePackBaseTokens: 7000, // 真实最新值（切换时重算）
        },
      }),
    } as unknown as Agent;
    provider.setAgent(agent);
    expect(rolePackHandler).toBeDefined();
    rolePackHandler!({ from: null, to: 'packB' });
    const occs = ofType<{ type: string; occupancy: { rolePackBaseTokens: number } }>(
      posted,
      'context_occupancy',
    );
    expect(occs.length).toBeGreaterThanOrEqual(1);
    // postContextOccupancy 用 ctx.rolePackBaseTokens 覆盖快照的 0，圆环展示真实 7000
    expect(occs[occs.length - 1]!.occupancy.rolePackBaseTokens).toBe(7000);
  });

  // ─── 配置热刷新补推占用：热刷新重推 chat_providers，上限变化 ⇒ webview 圆环渲染空态
  // （contextLimitShown 防误清零判据放行）⇒ 须补推历史占用恢复真实态（热刷新面的第二个消费点）
  it('配置热刷新（retryAgentAssembly）→ 补推 context_occupancy 纠正空态', async () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    provider.setRoundStore(roundStore);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '问题A', ts: 't1' },
      { role: 'assistant', content: '回答A', ts: 't2' },
    ]);
    const agent = {
      on: vi.fn(),
      off: vi.fn(),
      getMetrics: () => ({
        context: { occupancy: { rolePackBaseTokens: 15000 } },
      }),
      // 装配收口点 postPlanUpdate 必读（见 agentStub 同款说明）
      getCheckpoint: () => null,
    } as unknown as Agent;
    provider.setAgent(agent);
    // 装配收口点（refreshAfterAssemble）先推一次 occupancy——等它落定后清空 posted，
    // 之后只观察热刷新路径自己的补推（不清空则装配补推会掩护断言，修复前也假绿）
    await vi.waitFor(() =>
      expect(ofType(posted, 'context_occupancy').length).toBeGreaterThanOrEqual(1),
    );
    posted.length = 0;
    // 配置变更入口（extension.ts onDidChangeConfiguration 转发）：agent 已装配 → 热刷新
    await provider.retryAgentAssembly();
    await vi.waitFor(() => {
      const occs = ofType<{ type: string; occupancy: { dialogueCount: number } }>(
        posted,
        'context_occupancy',
      );
      expect(occs.length).toBeGreaterThanOrEqual(1);
      expect(occs[occs.length - 1]!.occupancy.dialogueCount).toBe(1);
    });
  });

  // ─── 软暂停入口：生成中暂停走 step 边界挂起 requestPause（与内核 step 边界软暂停语义一致）
  // handlePause = 先读 isPausePending toggle 再调 requestPause/cancelPauseRequest
  // （chatPanel.ts L2026），mock 必须同步新增 isPausePending + cancelPauseRequest，否则 TypeError。
  // postTurnUpdate 折叠判据同型第四次（isPausePending → getBackgroundTasks/listBackgroundTasks；
  // canContinueWithoutInput 曾并列，已随内核 PUB-API-PRUNE-5 整删）：替身缺方法即抛错中断链路，
  // 宿主侧禁加 `?.()` 掩护（见 L231 注释）。 ───
  function pauseAgentStub(): {
    agent: Agent;
    requestPause: ReturnType<typeof vi.fn>;
    pause: ReturnType<typeof vi.fn>;
    isPausePending: ReturnType<typeof vi.fn>;
    cancelPauseRequest: ReturnType<typeof vi.fn>;
  } {
    const requestPause = vi.fn(() => true);
    const pause = vi.fn(() => true);
    // toggle 依赖：默认无在途暂停申请（走 requestPause 路径，非 cancel）
    const isPausePending = vi.fn(() => false);
    const cancelPauseRequest = vi.fn();
    const agent = {
      requestPause,
      pause,
      isPausePending,
      cancelPauseRequest,
      on: vi.fn(),
      off: vi.fn(),
      // 装配收口点 postPlanUpdate 必读（见 agentStub 同款说明）
      getCheckpoint: () => null,
    } as unknown as Agent;
    return { agent, requestPause, pause, isPausePending, cancelPauseRequest };
  }

  it('handlePause：生成中软暂停走 requestPause（step 边界挂起），不用立即翻态的 pause', () => {
    const { provider, posted } = setup();
    const { agent, requestPause, pause } = pauseAgentStub();
    provider.setAgent(agent);
    // 生成中（流进行中）暂停按钮才可见 → 会话级 streaming=true
    (provider as unknown as { runtimeFor(): { streaming: boolean } }).runtimeFor().streaming = true;
    (provider as unknown as { handlePause(): void }).handlePause();
    // 应调 step 边界软暂停入口 requestPause，而非立即翻态的 pause
    expect(requestPause).toHaveBeenCalledWith('user-pause', 'user');
    expect(pause).not.toHaveBeenCalled();
    // 点击即反馈：申请已发送要明确告知
    const notices = ofType(posted, 'notice');
    expect(notices).toHaveLength(1);
    expect((notices[0] as { message?: string }).message).toContain('Pause requested');
  });

  it('handlePause：requestPause 返回 false → 明确告知申请未生效（作废路径）', () => {
    const { provider, posted } = setup();
    const { agent, requestPause } = pauseAgentStub();
    requestPause.mockReturnValue(false);
    provider.setAgent(agent);
    // handlePause 不再检查会话级 streaming
    (provider as unknown as { runtimeFor(): { streaming: boolean } }).runtimeFor().streaming = true;
    (provider as unknown as { handlePause(): void }).handlePause();
    // 反馈申请未生效（空闲守卫作废 / 幂等 / paused、error 态）——不再保持沉默
    const notices = ofType(posted, 'notice');
    expect(notices).toHaveLength(1);
    expect((notices[0] as { message?: string }).message).toContain('had no effect');
  });

  it('handlePause：空闲态也可 toggle，点击即反馈', () => {
    const { provider, posted } = setup();
    const { agent, requestPause } = pauseAgentStub();
    provider.setAgent(agent);
    // streaming=false 时 UI 本来就隐藏暂停按钮（syncButtonSemantics 控制）；
    // 但如果 handlePause 被调（边缘场景），应该正常调 requestPause 不被拦截
    (provider as unknown as { runtimeFor(): { streaming: boolean } }).runtimeFor().streaming =
      false;
    (provider as unknown as { handlePause(): void }).handlePause();
    expect(requestPause).toHaveBeenCalledWith('user-pause', 'user');
    // 申请已发送（requestPause 默认 true）反馈
    expect(ofType(posted, 'notice')).toHaveLength(1);
  });

  // ─── 首次启动：无记录 → 草稿页（不再自动建会话） ───
  it('无历史会话：ensureInitialSession 进入草稿页（不自动造会话）', async () => {
    const { provider, posted } = setup();
    const { agent } = agentStub();
    const agentFactory = vi.fn().mockResolvedValue(agent);
    provider.setAgentFactory(agentFactory);
    // 首次启动：无任何会话记录 → _currentSessionId 为空
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '';
    await (provider as unknown as { ensureInitialSession(): Promise<void> }).ensureInitialSession();
    // 2026-11-07 行为变更（用户拍板）：旧行为「装配即造空会话」= 空会话记录的来源；
    // 新行为只进草稿页，首次真正发送才建会话 ⇒ 工厂零调用、id 仍为空。
    expect(agentFactory).not.toHaveBeenCalled();
    expect(provider.getCurrentSessionId()).toBe('');
    expect(provider.isDraftSession()).toBe(true);
    // 构造期已按「无历史会话」置为草稿 ⇒ 本方法短路（草稿页投影由 ready/replay 链路统一做）
    expect(ofType(posted, 'session_title')).toHaveLength(0);
  });

  it('已有会话（历史恢复）：ensureInitialSession 不自动创建', async () => {
    const { provider } = setup();
    const { agent, switchToSession } = agentStub();
    provider.setAgent(agent);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-31-s1';
    await (provider as unknown as { ensureInitialSession(): Promise<void> }).ensureInitialSession();
    expect(switchToSession).not.toHaveBeenCalled();
  });

  it('新建会话：clear_ok 之后不应重放旧会话历史（防顶部残留空白块）', async () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    provider.setRoundStore(roundStore);
    // seed 会话 A：2 轮有内容的历史
    seedSession(store, roundStore, '2026-08-31-a', [
      { role: 'user', content: '问题1', ts: 't1' },
      { role: 'assistant', content: '回答1', ts: 't2' },
      { role: 'user', content: '问题2', ts: 't3' },
      { role: 'assistant', content: '回答2', ts: 't4' },
    ]);
    const { agent } = agentStub();
    provider.setAgent(agent);
    // 新建会话 B 需要按会话装配 → 注入工厂（返回同一桩即可）
    provider.setAgentFactory(vi.fn().mockResolvedValue(agent));
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-31-a';
    // 新建会话 B（草稿）→ 触发 clear_ok + 草稿标题（B 尚无 id，不读 A 的历史）
    await (
      provider as unknown as { newSessionFromCommand(): Promise<void> }
    ).newSessionFromCommand();
    // 2026-11-07 行为变更（用户拍板）：草稿不产 id、不装配，B 的 id 在首次发送时才生成
    expect(provider.getCurrentSessionId()).toBe('');
    expect(provider.isDraftSession()).toBe(true);
    // clear_ok 之后的 post 中不应有消息类事件（草稿页不重放 A 的历史）；
    // 旧 wire 消息清单保留作防回归守卫（消息风暴已删，出现即协议回退）
    const clearIdx = posted.findIndex((m) => (m as { type: string }).type === 'clear_ok');
    expect(clearIdx).toBeGreaterThanOrEqual(0);
    const afterClear = posted.slice(clearIdx);
    const msgTypes = [
      'user',
      'assistant',
      'process_event',
      'replay_events',
      'chunk',
      'tool_start',
      'tool_result',
    ];
    const leaked = afterClear.filter((m) => msgTypes.includes((m as { type: string }).type));
    expect(leaked).toHaveLength(0);
    // 历史泄漏真断言：草稿页没有会话可回放 ⇒ 期间不得出现任何 turn_update
    // （旧行为「B 为空会话也要走完 replay 链路」已随草稿态取消：无 id 就没有 replay 请求）
    expect(ofType<{ type: string; rounds: RoundView[] }>(afterClear, 'turn_update')).toHaveLength(
      0,
    );
  });
});

// ═══════════════════════════════════════════════════════════
// consumeFlow 过程事件按 turn roundId 分组落盘
// ═══════════════════════════════════════════════════════════
// 若「流末一次落盘到 roundIds 末尾一个 round」，多 turn 任务编排下归属错误——
// 全部工具堆一个 round（拥挤）+ 部分 round 无 processEvents（丢失）。故按内核 chunk.roundId
// 分组，每个 turn 独立落盘到各自 Round（SSOT：归属由内核唯一提供，非 roundIds 末尾推断）。
describe('consumeFlow 过程事件按 turn roundId 分组落盘（2026-09-02）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * 包装 roundStore.save，记录**每次落盘时** processEvents 的事件类型快照。
   *
   * 观测法刻意不碰私有实现：只看「什么时刻写进去了什么」——落盘时机是行为，不是实现细节。
   * 判据「含 metrics」= 流尾那次终局落盘（metrics 是流尾才 emit 的终态事件）。
   */
  function spySaves(roundStore: WorkspaceRoundStore): string[][] {
    const calls: string[][] = [];
    const orig = roundStore.save.bind(roundStore);
    roundStore.save = (round: Round): void => {
      calls.push((round.processEvents ?? []).map((e) => e.type));
      orig(round);
    };
    return calls;
  }

  // ── 档3 落盘时机：step_boundary = 唯一点 ──────────────────────
  // 档2 把增量落盘挂在 plan_item_boundary（任务项推进）上 → 无任务表的长工具循环零增量落盘，
  // 崩溃即全丢。故改挂 step_boundary（迭代完成），与有无任务表无关。

  it('step_boundary = 增量落盘点：每次迭代落一次（无任务表也落）', async () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setRoundStore(roundStore); // 落盘依赖 _eventLogRoundStore 注入
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '任务', ts: 't0' },
      { role: 'assistant', content: '上一轮回答', ts: 't1' },
    ]);
    const saves = spySaves(roundStore);
    // 全程无 plan_item_boundary（无任务表）：若落盘仍挂它，这一轮全程零增量落盘
    provider.setAgent(
      chatAgentStub(() =>
        (async function* () {
          yield { type: 'thinking', phase: 'processing', roundId: 'round-1' };
          yield { type: 'step_boundary', roundId: 'round-1' };
          yield {
            type: 'tool_start',
            toolCallId: 't1',
            name: 'read_file',
            args: '{}',
            stepIndex: 2,
            roundId: 'round-1',
          };
          yield {
            type: 'tool_result',
            toolCallId: 't1',
            name: 'read_file',
            ok: true,
            summary: 'ok',
            roundId: 'round-1',
          };
          yield { type: 'step_boundary', roundId: 'round-1' };
          yield { type: 'done' };
        })(),
      ),
    );
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    await (provider as unknown as { sendInput(p: string): Promise<void> }).sendInput('任务');

    // 两次迭代边界 → 两次增量落盘；流尾终局再落一次 = 3
    expect(saves).toHaveLength(3);
    // 送达守卫：step_boundary 须随每次迭代**瞬态透传**给 webview（预告行注销钩子的可达性）——
    // 缺此断言时 webview 可挂一条生产永不可达的假消息面（单测手动 dispatch 掩盖，仅 tsc 能拦）
    expect(posted.filter((m) => (m as { type?: string }).type === 'step_boundary')).toHaveLength(2);
    // 第一次落盘时第二迭代的工具还没发生 —— 崩溃只丢未落盘的那一段，这正是落盘的意义
    expect(saves[0]).not.toContain('tool_start');
    // 第二次落盘把第二迭代的工具增量补上
    expect(saves[1]).toContain('tool_start');
    // 工具的 step 归属随事件落盘（与 thought.stepIndex 同构）：重放可读「工具是第几步执行的」
    const toolStarts =
      roundStore
        .getById('round-1')
        ?.processEvents?.filter(
          (e): e is Extract<ProcessEvent, { type: 'tool_start' }> => e.type === 'tool_start',
        ) ?? [];
    expect(toolStarts[0]?.payload.stepIndex).toBe(2);
    // 末次是流尾终局（metrics 为流尾专有事件）
    expect(saves[2]).toContain('metrics');
  });

  it('plan_item_boundary 不再是落盘点（时机单一）：它到场时不写库，全程仅流尾一次', async () => {
    const { store, roundStore, provider } = setup();
    provider.setRoundStore(roundStore);
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '任务', ts: 't0' },
      { role: 'assistant', content: '上一轮回答', ts: 't1' },
    ]);
    const saves = spySaves(roundStore);
    provider.setAgent(
      chatAgentStub(() =>
        (async function* () {
          yield { type: 'thinking', phase: 'processing', roundId: 'round-1' };
          yield {
            type: 'plan_item_boundary',
            planItemId: 'plan-item-1',
            title: '第一步',
            roundId: 'round-1',
          };
          yield { type: 'done' };
        })(),
      ),
    );
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    await (provider as unknown as { sendInput(p: string): Promise<void> }).sendInput('任务');

    // 唯一落盘 = 流尾（含 metrics）；plan_item_boundary 到场时无独立写库 —— 两个落盘点会各写一次，
    // 且崩溃前最后一次写的快照完整性不同（时机单一 = 落盘语义可推理）
    expect(saves).toHaveLength(1);
    expect(saves[0]).toContain('plan_item_boundary');
    expect(saves[0]).toContain('metrics');
  });

  it('历史只读：非末尾已收场轮的事件被拒写，末尾轮事件正常落盘且不串位', async () => {
    const { store, roundStore, provider } = setup();
    provider.setRoundStore(roundStore); // 落盘依赖 _eventLogRoundStore 注入
    // 预造两个turn的 Round（round-1 / round-2），会话 roundIds 末尾 = round-2
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '任务', ts: 't0' },
      { role: 'assistant', content: 'turn1回答', ts: 't1' },
    ]);
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '继续', ts: 't2' },
      { role: 'assistant', content: 'turn2回答', ts: 't3' },
    ]);
    // mock chat：一次流内为两个已收场轮各发事件（round-1 非末尾 / round-2 末尾）
    provider.setAgent(
      chatAgentStub(() =>
        (async function* () {
          yield {
            type: 'tool_start',
            toolCallId: 't1',
            name: 'read_file',
            args: '{}',
            roundId: 'round-1',
          };
          yield {
            type: 'tool_result',
            toolCallId: 't1',
            name: 'read_file',
            ok: true,
            summary: 'ok',
            roundId: 'round-1',
          };
          yield { type: 'text', content: 'turn1回答', roundId: 'round-1' };
          yield { type: 'thinking', phase: 'processing', roundId: 'round-2' };
          yield {
            type: 'tool_start',
            toolCallId: 't2',
            name: 'search',
            args: '{}',
            roundId: 'round-2',
          };
          yield {
            type: 'tool_result',
            toolCallId: 't2',
            name: 'search',
            ok: true,
            summary: 's',
            roundId: 'round-2',
          };
          yield { type: 'text', content: 'turn2回答', roundId: 'round-2' };
          yield { type: 'done' };
        })(),
      ),
    );
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    await (provider as unknown as { sendInput(p: string): Promise<void> }).sendInput('任务');

    // 判据一（历史只读）：round-1 已收场且非末尾 ⇒ save 闸拒写，正文与事件均保持播种态
    const r1 = roundStore.getById('round-1')!;
    expect(r1.processEvents).toBeUndefined();
    expect(r1.assistantMessage?.content).toBe('turn1回答');
    // 判据二（末尾续跑放行）：round-2 是会话末尾 ⇒ 事件正常落盘（meta 段首 + 工具 + 流尾 metrics）
    const r2 = roundStore.getById('round-2')!;
    expect(r2.processEvents?.map((e) => e.type)).toEqual([
      'meta',
      'thinking',
      'tool_start',
      'tool_result',
      'metrics',
    ]);
    // 判据三（不串位）：t2 只在末尾轮，非末尾轮的 t1 不得被挪到末尾轮
    expect(
      r2.processEvents?.some((e) => e.type === 'tool_start' && e.payload.toolCallId === 't2'),
    ).toBe(true);
    expect(
      r2.processEvents?.some((e) => e.type === 'tool_start' && e.payload.toolCallId === 't1'),
    ).toBe(false);
  });

  it('流首 chunk 补推 plan_update：prepare 预置骨架（不经 task_table 工具事件）顶部条开局即可见', async () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setRoundStore(roundStore); // 落盘依赖 _eventLogRoundStore 注入
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '小组会议', ts: 't0' },
      { role: 'assistant', content: '开场', ts: 't1' },
    ]);
    // mock agent：checkpoint 已带 prepare 期预置的会议骨架（3 步）；chat 流首 chunk 前无
    // task_table_* 工具事件（骨架预置走 writePlan 不经工具）——顶部条唯一可见机会 = 首 chunk 补推
    provider.setAgent({
      chat: async function* () {
        yield { type: 'thinking', phase: 'processing', roundId: 'round-1' };
        yield { type: 'text', content: '会议开场', roundId: 'round-1' };
        yield { type: 'done' };
      },
      getMetrics: () => ({
        llm: { totalInputTokens: 0, totalOutputTokens: 0 },
        tools: { callCount: 0, failureCount: 0, unparsedToolIntentCount: 0 },
      }),
      sessionManager: {
        getCurrentSessionInfo: () => ({ date: '2026-08-15', session: 's1' }),
        switchToSession: async () => 0,
      },
      on: vi.fn(),
      off: vi.fn(),
      memory: { softDeleteRoundSummaries: vi.fn() },
      getCheckpoint: () => ({
        plan: [
          { id: 's1', description: '主持人开场', status: 'active', order: 0 },
          { id: 's2', description: '成员一发言', status: 'pending', order: 1 },
          { id: 's3', description: '汇总观点', status: 'pending', order: 2 },
        ],
      }),
      // postTurnUpdate 折叠 TurnState 时读取（真实 handlePause 同 API）
      isPausePending: () => false,
    } as unknown as Agent);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    await (provider as unknown as { sendInput(p: string): Promise<void> }).sendInput('小组会议');

    // 首个 plan_update 即携带骨架（3 步）——顶部条开局可见，不再等首次 task_table_update
    const planMsgs = posted.filter((m) => (m as { type: string }).type === 'plan_update') as {
      items: unknown[];
    }[];
    expect(planMsgs.length).toBeGreaterThanOrEqual(1);
    expect(planMsgs[0]!.items).toHaveLength(3);
  });

  it('thought 思考流落盘为 processEvents（超长截断），重启重放可重建（2026-09-13）', async () => {
    const { store, roundStore, provider } = setup();
    provider.setRoundStore(roundStore); // 落盘依赖 _eventLogRoundStore 注入
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '对比方案', ts: 't0' },
      { role: 'assistant', content: '结论', ts: 't1' },
    ]);
    const longReasoning = 'x'.repeat(MAX_THOUGHT_PAYLOAD_LENGTH + 100);
    // mock chat：思考 → 工具 → 超长思考 → 正文（thought 与 tool 并存）
    provider.setAgent(
      chatAgentStub(() =>
        (async function* () {
          yield {
            type: 'thought',
            content: '思考：先查 A/B 资料',
            stepIndex: 1,
            roundId: 'round-1',
          };
          yield {
            type: 'tool_start',
            toolCallId: 't1',
            name: 'web_search',
            args: '{}',
            roundId: 'round-1',
          };
          yield {
            type: 'tool_result',
            toolCallId: 't1',
            name: 'web_search',
            ok: true,
            summary: 's',
            roundId: 'round-1',
          };
          yield { type: 'thought', content: longReasoning, stepIndex: 2, roundId: 'round-1' };
          yield { type: 'text', content: '结论', roundId: 'round-1' };
          yield { type: 'done' };
        })(),
      ),
    );
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    await (provider as unknown as { sendInput(p: string): Promise<void> }).sendInput('对比方案');

    const r1 = roundStore.getById('round-1')!;
    const thoughts =
      r1.processEvents?.filter(
        (e): e is Extract<ProcessEvent, { type: 'thought' }> => e.type === 'thought',
      ) ?? [];
    expect(thoughts).toHaveLength(2);
    // 短思考原文落盘
    expect(thoughts[0].payload.content).toBe('思考：先查 A/B 资料');
    // step 归属随内容落盘（按 step 分桶的归桶键；emitEvent 联合类型不做成员级校验，此处显式锁）
    expect(thoughts[0].payload.stepIndex).toBe(1);
    expect(thoughts[1].payload.stepIndex).toBe(2);
    // 超长思考落盘截断（SSOT 常量，不超上限；省略标记 …）
    expect(thoughts[1].payload.content.length).toBeLessThanOrEqual(MAX_THOUGHT_PAYLOAD_LENGTH);
    // 与 tool 并存且按 seq 顺序（思考先于工具）
    const types = r1.processEvents?.map((e) => e.type) ?? [];
    expect(types.indexOf('thought')).toBeLessThan(types.indexOf('tool_start'));
    expect(types.indexOf('tool_start')).toBeLessThan(types.lastIndexOf('thought'));
  });

  it('checkpointRound 落盘经折叠：同 step 多碎片持久化为单条（信封开销收敛，T4）', async () => {
    const { store, roundStore, provider } = setup();
    provider.setRoundStore(roundStore);
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '思考题', ts: 't0' },
      { role: 'assistant', content: '答', ts: 't1' },
    ]);
    provider.setAgent(
      chatAgentStub(() =>
        (async function* () {
          yield { type: 'thought', content: '一', stepIndex: 1, roundId: 'round-1' };
          yield { type: 'thought', content: '二', stepIndex: 1, roundId: 'round-1' };
          yield { type: 'thought', content: '三', stepIndex: 1, roundId: 'round-1' };
          yield { type: 'text', content: '答', roundId: 'round-1' };
          yield { type: 'done' };
        })(),
      ),
    );
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    await (provider as unknown as { sendInput(p: string): Promise<void> }).sendInput('思考题');

    const r1 = roundStore.getById('round-1')!;
    const thoughts =
      r1.processEvents?.filter(
        (e): e is Extract<ProcessEvent, { type: 'thought' }> => e.type === 'thought',
      ) ?? [];
    // 3 碎片同 step → 落盘恰 1 条批次（内容拼接、seq/ts 取首碎片；UI 流式仍逐碎片不受影响）
    expect(thoughts).toHaveLength(1);
    expect(thoughts[0].payload.content).toBe('一二三');
    expect(thoughts[0].payload.stepIndex).toBe(1);
  });

  it('连续两次 chat()（第二次问答）：第二次 processEvents 独立落盘到新 Round，不覆盖第一次', async () => {
    const { store, roundStore, provider } = setup();
    provider.setRoundStore(roundStore); // 落盘依赖 _eventLogRoundStore 注入
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '第一次', ts: 't0' },
      { role: 'assistant', content: '第一次回答', ts: 't1' },
    ]);
    // 第一次 chat：round-1 工具（search）
    provider.setAgent(
      chatAgentStub(() =>
        (async function* () {
          yield {
            type: 'tool_start',
            toolCallId: 't1',
            name: 'search',
            args: '{}',
            roundId: 'round-1',
          };
          yield {
            type: 'tool_result',
            toolCallId: 't1',
            name: 'search',
            ok: true,
            summary: 'a',
            roundId: 'round-1',
          };
          yield { type: 'text', content: '第一次回答', roundId: 'round-1' };
          yield { type: 'done' };
        })(),
      ),
    );
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    await (provider as unknown as { sendInput(p: string): Promise<void> }).sendInput('第一次');
    // 第二次 chat 前追加 round-2
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '第二次', ts: 't2' },
      { role: 'assistant', content: '第二次回答', ts: 't3' },
    ]);
    // 第二次 chat：round-2 工具（read_file）
    provider.setAgent(
      chatAgentStub(() =>
        (async function* () {
          yield { type: 'thinking', phase: 'processing', roundId: 'round-2' };
          yield {
            type: 'tool_start',
            toolCallId: 't2',
            name: 'read_file',
            args: '{}',
            roundId: 'round-2',
          };
          yield {
            type: 'tool_result',
            toolCallId: 't2',
            name: 'read_file',
            ok: true,
            summary: 'b',
            roundId: 'round-2',
          };
          yield { type: 'text', content: '第二次回答', roundId: 'round-2' };
          yield { type: 'done' };
        })(),
      ),
    );
    await (provider as unknown as { sendInput(p: string): Promise<void> }).sendInput('第二次');

    // 第一次的 round-1 保留自己的工具记录（不被第二次覆盖）；metrics 归入自己的turn（单turn收尾）
    const r1 = roundStore.getById('round-1')!;
    const r2 = roundStore.getById('round-2')!;
    expect(r1.processEvents?.map((e) => e.type)).toEqual([
      'meta',
      'tool_start',
      'tool_result',
      'metrics',
    ]);
    expect(
      r1.processEvents?.some((e) => e.type === 'tool_start' && e.payload.toolCallId === 't1'),
    ).toBe(true);
    // 第二次独立落盘到 round-2（含 thinking/tool/metrics），不覆盖 round-1 的工具记录
    expect(r2.processEvents?.map((e) => e.type)).toEqual([
      'meta',
      'thinking',
      'tool_start',
      'tool_result',
      'metrics',
    ]);
    expect(
      r2.processEvents?.some((e) => e.type === 'tool_start' && e.payload.toolCallId === 't2'),
    ).toBe(true);
  });
});

describe('chatPanel · 崩溃残留轮打捞升级为正常 stop turn（T1，2026-09-09）', () => {
  /** 构造打捞升级环境：真实 Workspace 存储 + 注入带 agentHistory 的 Agent 桩 */
  function setupSalvage(options?: { seedSession?: boolean }): {
    store: WorkspaceSessionStore;
    roundStore: WorkspaceRoundStore;
    provider: MemoraChatViewProvider;
    appendInterrupted: ReturnType<typeof vi.fn>;
    sessionId: string;
    seedRound: (id: string, createdAt: string, processEvents: ProcessEvent[]) => void;
  } {
    const dir = makeTempDir('memora-salvage-');
    const roundStore = new WorkspaceRoundStore(dir);
    roundStore.load();
    const store = new WorkspaceSessionStore(dir, roundStore);
    store.load();
    const sessionId = `${todayDate()}-restored`;
    // 制造「最近活跃会话」（崩溃前正使用的会话）：meta 的 updatedAt 为最新 → listSessionMetas[0]
    if (options?.seedSession !== false) {
      store.updateSessionMeta(sessionId, {
        autoName: '崩溃恢复测试会话',
        displayName: '崩溃恢复测试会话',
      });
    }

    const providerStore = { listMasked: async () => [], getActiveName: () => undefined } as never;
    const provider = new MemoraChatViewProvider(
      { fsPath: '/mock/uri' } as never,
      store,
      providerStore,
      '/mock/workspace',
    );
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    provider.setRoundStore(roundStore);
    const webviewView = {
      webview: {
        asWebviewUri: () => ({ toString: () => 'mock://script' }),
        options: {},
        html: '',
        postMessage: () => Promise.resolve(true),
      },
      onDidDispose: () => ({ dispose: () => {} }),
      onDidReceiveMessage: () => ({ dispose: () => {} }),
    } as never;
    (provider as unknown as { _view: unknown })._view = webviewView;

    // 注入带 agentHistory 的 Agent 桩（升级登记走内核 appendInterrupted，宿主只负责打捞与派生文本）
    const appendInterrupted = vi.fn().mockResolvedValue(undefined);
    const agent = {
      agentHistory: { appendInterrupted },
      on: vi.fn(),
      off: vi.fn(),
    } as unknown as Agent;
    (provider as unknown as { _agent: Agent })._agent = agent;

    /**
     * 种子「崩溃残局」轮：pending + 宿主已落盘的 processEvents，**并登记进会话 roundIds**。
     * 建轮即登记是生产语义（ADR-044：`registerRoundInSession` 先于执行）——漏掉这一步的夹具
     * 造的是「轮存在但没有任何会话引用」的非法状态，而打捞面按会话 `roundIds` 钉归属（见
     * `interruptedSalvage.roundIds`），非法夹具会让打捞口看起来「不收轮」。
     */
    const seedRound = (id: string, createdAt: string, processEvents: ProcessEvent[]): void => {
      roundStore.save({
        id,
        userMessage: {
          id: `msg-${id}-user`,
          role: 'user',
          content: '帮我梳理架构',
          timestamp: createdAt,
        },
        status: 'pending',
        createdAt,
        processEvents,
      } as Round);
      store.appendRoundId(sessionId, id);
    };

    return { store, roundStore, provider, appendInterrupted, sessionId, seedRound };
  }

  /** 反射调私有打捞方法 */
  function upgrade(provider: MemoraChatViewProvider): Promise<void> {
    return (
      provider as unknown as { upgradeInterruptedRounds(): Promise<void> }
    ).upgradeInterruptedRounds();
  }

  it('打捞当前会话日期内中断轮 → 按 createdAt 升序升级：narrate 文本拼接传给内核收场', async () => {
    const { seedRound, provider, appendInterrupted } = setupSalvage();
    const tBase = `${todayDate()}T10:00:00.000Z`;
    // 两个中断轮（不同 createdAt，processEvents 含多段 narrate）
    seedRound('round-a', `${todayDate()}T11:00:00.000Z`, [
      { type: 'narrate', seq: 1, ts: tBase, payload: { content: '第一段' } },
      { type: 'narrate', seq: 2, ts: tBase, payload: { content: '第二段' } },
    ]);
    seedRound('round-b', `${todayDate()}T12:00:00.000Z`, [
      { type: 'narrate', seq: 1, ts: tBase, payload: { content: 'B段' } },
    ]);

    await upgrade(provider);

    // createdAt 升序登记（round-a 先于 round-b），content = narrate 按 seq 拼接。
    // ⚠️ 换行分隔而非空串：旧断言写的是 `'第一段第二段'`（空串拼接），它把**缺陷锁成了期望**——
    // 那样恢复出来的助手正文是两段被粘成一句的文本，且与 webview「复制整链」的 `\n` 口径分叉。
    expect(appendInterrupted).toHaveBeenCalledTimes(2);
    expect(appendInterrupted.mock.calls[0]?.[0]).toBe('round-a');
    expect(appendInterrupted.mock.calls[0]?.[1]).toEqual({
      content: '第一段\n第二段',
      requireUnsettled: true,
    });
    expect(appendInterrupted.mock.calls[1]?.[0]).toBe('round-b');
    expect(appendInterrupted.mock.calls[1]?.[1]).toEqual({
      content: 'B段',
      requireUnsettled: true,
    });
  });

  it('工具阶段崩溃（无 narrate）→ content 传空串，交由内核按 stop 语义收场（§一·五）', async () => {
    const { seedRound, provider, appendInterrupted } = setupSalvage();
    seedRound('round-tool', `${todayDate()}T11:00:00.000Z`, [
      {
        type: 'tool_start',
        seq: 1,
        ts: `${todayDate()}T11:00:01.000Z`,
        payload: { toolCallId: 't1', name: 'web_search' },
      },
    ]);

    await upgrade(provider);

    expect(appendInterrupted).toHaveBeenCalledTimes(1);
    expect(appendInterrupted.mock.calls[0]?.[1]).toEqual({ content: '', requireUnsettled: true });
  });

  it('once-guard：第二次调用不再重复升级（T3 不双重复放底座）', async () => {
    const { seedRound, provider, appendInterrupted } = setupSalvage();
    seedRound('round-a', `${todayDate()}T11:00:00.000Z`, [
      { type: 'narrate', seq: 1, ts: `${todayDate()}T10:00:00.000Z`, payload: { content: 'A' } },
    ]);

    await upgrade(provider);
    await upgrade(provider); // 重复触发（双 ready / 折叠重建）

    expect(appendInterrupted).toHaveBeenCalledTimes(1);
    expect((provider as unknown as { _salvageUpgraded: boolean })._salvageUpgraded).toBe(true);
  });

  it('别会话的当天残留轮不被本会话收场（归属由 roundIds 钉住）', async () => {
    const { store, roundStore, provider, appendInterrupted, sessionId } = setupSalvage();
    // 同一个本地日、同样 pending，但只挂在另一个会话上
    const other = `${todayDate()}-other`;
    store.updateSessionMeta(other, { autoName: '别的会话', displayName: '别的会话' });
    roundStore.save({
      id: 'round-other',
      userMessage: {
        id: 'msg-round-other-user',
        role: 'user',
        content: '别的会话的消息',
        timestamp: `${todayDate()}T11:30:00.000Z`,
      },
      status: 'pending',
      createdAt: `${todayDate()}T11:30:00.000Z`,
      processEvents: [
        {
          type: 'narrate',
          seq: 1,
          ts: `${todayDate()}T11:30:01.000Z`,
          payload: { content: '别人的' },
        },
      ],
    } as Round);
    store.appendRoundId(other, 'round-other');

    await upgrade(provider);

    // 越界收场会把别会话的中断回执写进对方历史，正是旧实现（无 roundIds）的行为
    expect(appendInterrupted).not.toHaveBeenCalled();
    expect(store.getRoundIds(sessionId)).toHaveLength(0);
  });

  it('无中断轮 → 不调内核收场，但 guard 置位（之后不再空扫）', async () => {
    const { provider, appendInterrupted } = setupSalvage();
    await upgrade(provider);
    expect(appendInterrupted).not.toHaveBeenCalled();
    expect((provider as unknown as { _salvageUpgraded: boolean })._salvageUpgraded).toBe(true);
  });

  it('无当前会话 → 跳过且不置 guard（Agent/会话就绪后等待下次触发再试）', async () => {
    const { provider, appendInterrupted } = setupSalvage({ seedSession: false });
    await upgrade(provider);
    expect(appendInterrupted).not.toHaveBeenCalled();
    expect((provider as unknown as { _salvageUpgraded: boolean })._salvageUpgraded).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════
// 技能启停 · 用户通道「响亮失败」
// ═══════════════════════════════════════════════════════════
// 缺陷：composer 选中已禁用技能后发送 → `skillPromptFor` 按既有契约返回空串
// （= 技能不存在，**不影响正常发送**），于是消息照常发出、技能未注入、界面零提示。
// 契约不改（返回空串是对的），补的是调用方的**响亮失败**。三种落空必须分流：
//   ① 已禁用  → 报（用户配置所致，可自行修复）
//   ② 不存在  → 不报（属另一类缺陷，不属本组范围，勿混报）
//   ③ 未带名  → 不报（普通发送）
describe('技能启停：按名指定已禁用技能 → 响亮失败（SKILL-S2）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** agent 桩：技能两源（全局池 + 空角色包）+ chat 空流（只走 sendInput 前置链路） */
  function skillAgentStub(disabledSkills: string[]): Agent {
    const globalSkills = [
      { name: '启用技能', content: '启用正文', description: 'd' },
      { name: '禁用技能', content: '禁用正文', description: 'd' },
    ];
    return {
      chat: async function* () {
        yield { type: 'done' };
      },
      getMetrics: () => ({
        llm: { totalInputTokens: 0, totalOutputTokens: 0 },
        tools: { callCount: 0, failureCount: 0, unparsedToolIntentCount: 0 },
      }),
      sessionManager: {
        getCurrentSessionInfo: () => ({ date: '2026-08-15', session: 's1' }),
        switchToSession: async () => 0,
      },
      on: vi.fn(),
      off: vi.fn(),
      memory: { softDeleteRoundSummaries: vi.fn() },
      getCheckpoint: () => null,
      skills: {
        list: globalSkills,
        // 与真实 SkillManager.get 同构：禁用名短路 null（桩若漏此判据，「注入落空」前提即假绿）
        get: (n: string) =>
          disabledSkills.includes(n) ? null : (globalSkills.find((s) => s.name === n) ?? null),
        buildSystemPrompt: (n: string) => `【当前技能】${n}`,
        disabledSkillNames: disabledSkills,
      },
      // setAgent → refreshAfterAssemble 会读 listMeta（推角色包清单）；listSkills/readSkillContent
      // 供 listVisibleSkills / resolveSkill 走通。三者缺一即桩不全（与本用例断言无关的前置链路）。
      rolePackManager: {
        listMeta: () => [],
        listSkills: () => [],
        readSkillContent: async () => null,
        getActive: () => null,
      },
    } as unknown as Agent;
  }

  /** 驱动一次带技能名的发送，返回 provider post 出的全部消息 */
  async function sendWithSkill(skillName: string): Promise<unknown[]> {
    const { store, roundStore, provider, posted } = setup();
    provider.setRoundStore(roundStore);
    seedSession(store, roundStore, '2026-08-15-s1', [
      { role: 'user', content: '你好', ts: 't0' },
      { role: 'assistant', content: '回复', ts: 't1' },
    ]);
    provider.setAgent(skillAgentStub(['禁用技能']));
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    await (provider as unknown as { sendInput(p: string, s?: string): Promise<void> }).sendInput(
      '你好',
      skillName,
    );
    return posted;
  }

  it('禁用技能：发 error notice 指名技能与「未注入」，且消息仍照常发送（不拒绝）', async () => {
    const posted = await sendWithSkill('禁用技能');
    const notices = posted.filter((m) => (m as { type: string }).type === 'notice') as {
      level: string;
      message: string;
    }[];
    expect(notices).toHaveLength(1);
    expect(notices[0]!.level).toBe('error');
    expect(notices[0]!.message).toContain('禁用技能');
    expect(notices[0]!.message).toContain('is disabled and was not injected');
    // 不拒绝（变异锁）：修「静默」不得改成「禁止发送」——用户消息仍上屏
    expect(posted.some((m) => (m as { type: string }).type === 'user')).toBe(true);
  });

  it('启用技能：无 notice（反向守卫，防「无条件报错」）', async () => {
    const posted = await sendWithSkill('启用技能');
    expect(posted.filter((m) => (m as { type: string }).type === 'notice')).toHaveLength(0);
  });

  it('技能不存在：无 notice（「不存在」≠「已禁用」，两类落空语义分流）', async () => {
    const posted = await sendWithSkill('根本没有的技能');
    expect(posted.filter((m) => (m as { type: string }).type === 'notice')).toHaveLength(0);
  });

  it('未带技能名：无 notice（普通发送不受影响）', async () => {
    const posted = await sendWithSkill('');
    expect(posted.filter((m) => (m as { type: string }).type === 'notice')).toHaveLength(0);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// 配置变更 / 手动重载后重推技能清单
//
// 背景：`memora.disabledSkills` 变更若**不刷新**对话区下拉 ⇒ 改完设置界面零变化
//（「配置形态启停」承诺改完即生效，会停在旧快照）。修复 = extension 侧监听配置变更
//（及手动重载命令）后调本入口重推。
//
// 本组锁住的是**入口语义**：重推必须读内核**实时**快照（非装配期缓存），且未就绪时不抛。
// ⚠️ 「监听是否注册」发生在 extension.ts（零测试覆盖区，无 vscode mock 基建），
// 本组覆盖不到 —— 该段由 tsc/eslint + 编译产物实读兜底，勿把本组当作闭环证明。
describe('技能启停：重推清单入口（SKILL-S3b）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * agent 桩：禁用集**可变**——模拟内核 `disabledNames` 被 extension 监听重设后的状态。
   * `disabledSkillNames` 必须用 getter 实时读：若桩快照成常量数组，本组第一条用例
   * 会因「读不到变化」而变成测不到的假绿。
   */
  function mutableSkillStub(state: { disabled: string[] }): Agent {
    const globalSkills = [
      { name: '启用技能', content: 'a', description: 'd' },
      { name: '禁用技能', content: 'b', description: 'd' },
    ];
    return {
      skills: {
        list: globalSkills,
        get: (n: string) => globalSkills.find((s) => s.name === n) ?? null,
        buildSystemPrompt: (n: string) => `【当前技能】${n}`,
        get disabledSkillNames(): string[] {
          return state.disabled;
        },
      },
      rolePackManager: {
        listMeta: () => [],
        listSkills: () => [],
        readSkillContent: async () => null,
        getActive: () => null,
      },
      on: vi.fn(),
      off: vi.fn(),
      // 装配收口点 postPlanUpdate 必读（见 agentStub 同款说明）
      getCheckpoint: () => null,
    } as unknown as Agent;
  }

  /** 取最后一次 skills_loaded 携带的技能项（重推即取最新一条） */
  function lastSkills(posted: unknown[]): { name: string; disabled?: boolean }[] {
    const lists = ofType<{ type: string; skills: { name: string; disabled?: boolean }[] }>(
      posted,
      'skills_loaded',
    );
    return lists.at(-1)?.skills ?? [];
  }

  it('重推读到内核**最新**禁用集（非装配期缓存）', () => {
    const { provider, posted } = setup();
    provider.setSkillDirs('/mock/conf', '/mock/user');
    const state = { disabled: [] as string[] };
    provider.setAgent(mutableSkillStub(state));

    // 基线显式走一次重推（不依赖 setAgent 内部补推时序）：此刻未禁用
    provider.refreshSkillList();
    expect(lastSkills(posted).find((s) => s.name === '禁用技能')?.disabled).toBeUndefined();

    // 模拟 extension 监听把新禁用集喂给内核（真源变更），随后重推
    state.disabled = ['禁用技能'];
    provider.refreshSkillList();

    expect(lastSkills(posted).find((s) => s.name === '禁用技能')?.disabled).toBe(true);
    // 同名未禁用技能不得被连坐（防「整表打标」式实现）
    expect(lastSkills(posted).find((s) => s.name === '启用技能')?.disabled).toBeUndefined();
  });

  it('未装配 agent：不推送且不抛（反向守卫）', () => {
    const { provider, posted } = setup();
    provider.setSkillDirs('/mock/conf', '/mock/user');
    expect(() => provider.refreshSkillList()).not.toThrow();
    expect(ofType(posted, 'skills_loaded')).toHaveLength(0);
  });

  // 切会话技能槽复位链的顺序守卫（HOST-0.10.0-DEBT-1 ②）：
  // webview 收到 clear_ok 会清空技能 chip（chatView.ts `skillPickerView.clear()`），
  // 回种靠随后的 skills_loaded.pinnedSkillName —— 两者顺序颠倒即静默丢钉住技能。
  // 本用例对拍**到达顺序**：删掉或前移 replaySession 里的 pushSkillList 即转红。
  it('切会话回种：clear_ok 先于 skills_loaded(pinnedSkillName) 到达', () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setRoundStore(roundStore);
    seedSession(store, roundStore, '2026-08-15-s1', [{ role: 'user', content: '问题A', ts: 't1' }]);
    // 会话元数据预置钉住技能（真源在元数据，不在 composer）
    store.updateSessionMeta('2026-08-15-s1', {
      pinnedItems: [{ kind: 'skill', name: '启用技能' }],
    });
    provider.setSkillDirs('/mock/conf', '/mock/user');
    provider.setAgent(mutableSkillStub({ disabled: [] }));
    // 会话 id 在 setAgent 之后设置：装配期那次 skills_loaded 不带钉住名，
    // 本次断言只认 replaySession 的回种帧（避免把装配期的空推送误当回种）。
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';

    (provider as unknown as { replaySession(): void }).replaySession();

    // 逐条扫描取**最后一次**清空与**最后一次**带钉住名的回种（重放可能含装配期推送）
    let idxClear = -1;
    let idxReseed = -1;
    posted.forEach((m, i) => {
      const msg = m as { type?: string; pinnedSkillName?: string };
      if (msg.type === 'clear_ok') idxClear = i;
      if (msg.type === 'skills_loaded' && msg.pinnedSkillName === '启用技能') idxReseed = i;
    });
    expect(idxClear).toBeGreaterThanOrEqual(0);
    expect(idxReseed).toBeGreaterThan(idxClear);
  });

  it('面板未打开（_view 为空）：静默不抛', () => {
    const { provider, posted } = setup();
    provider.setSkillDirs('/mock/conf', '/mock/user');
    provider.setAgent(mutableSkillStub({ disabled: [] }));
    const before = ofType(posted, 'skills_loaded').length;
    (provider as unknown as { _view: unknown })._view = undefined;
    expect(() => provider.refreshSkillList()).not.toThrow();
    expect(ofType(posted, 'skills_loaded')).toHaveLength(before);
  });
});

// ═══════════════════════════════════════════════════════════
// turn 投影含运行时 live 轮
// ═══════════════════════════════════════════════════════════
// 早先只并行发送 turn_update，且 rounds 恒取落盘历史 —— 运行时当前轮**不入列**（刻意为之：
// 宿主尚无「当前轮运行时对象」）。补法：live 轮由 consumeFlow 流内局部数据投影
// （正文按 roundId 分桶累积 + 过程事件分桶 + seed 的开轮输入），经 mergeLiveRound 并入。
//
// **变异验证锚点**：
//  - 把 `postTurnUpdate(liveTurn)` 的实参去掉 → 「live 轮入列」转红（rounds 无 live:true 轮）
//  - 去掉 textByRound 累积 → 「正文投影为 assistantMessage」转红
//  - mergeLiveRound 改成追加式合并 → 「同一 id 只出现一次」转红
describe('turn_update 含运行时 live 轮（M3b-2a）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** 驱动一轮 chat 流，返回**流尾**那条 turn_update（投影终态） */
  async function driveAndGetLastUpdate(
    chunks: AgentChunk[],
    seedMsgs: { role: string; content: string; ts: string }[],
  ): Promise<{ rounds: RoundView[]; state: TurnState }> {
    const { store, roundStore, provider, posted } = setup();
    provider.setRoundStore(roundStore);
    // 投影的 rounds 走 loadRoundBasedHistory（依赖 _viewLoader）：不装配则恒为空数组，
    // 断言会「假通过」——历史轮压根没进过列表，测不出「并入」还是「替换」。
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    seedSession(store, roundStore, '2026-08-15-s1', seedMsgs);
    provider.setAgent(
      chatAgentStub(() =>
        (async function* () {
          for (const c of chunks) yield c;
        })(),
      ),
    );
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    await (provider as unknown as { sendInput(p: string): Promise<void> }).sendInput('新问题');
    const updates = ofType<{ type: string; rounds: RoundView[]; state: TurnState }>(
      posted,
      'turn_update',
    );
    // 起始（无 live）+ 流尾（带 live）各一次
    expect(updates.length).toBeGreaterThanOrEqual(2);
    return updates[updates.length - 1]!;
  }

  const historyPair = [
    { role: 'user', content: '历史问题', ts: 't0' },
    { role: 'assistant', content: '历史回答', ts: 't1' },
  ];

  it('流尾：运行时当前轮并入 rounds（live:true），id 与 chunk.roundId 同源', async () => {
    const last = await driveAndGetLastUpdate(
      [
        { type: 'thinking', phase: 'processing', roundId: 'round-9' },
        { type: 'text', content: '正在回答', roundId: 'round-9' },
        { type: 'done' },
      ],
      historyPair,
    );
    const live = last.rounds[last.rounds.length - 1]!;
    expect(live.id).toBe('round-9');
    expect(live.live).toBe(true);
    // live 是「并入」而非「替换整个列表」：历史轮仍在列
    expect(last.rounds.map((r) => r.id)).toContain('round-1');
  });

  it('流式正文投影为末段 assistantMessage（运行时与重放同形状）', async () => {
    const last = await driveAndGetLastUpdate(
      [
        { type: 'text', content: '第一段', roundId: 'round-9' },
        { type: 'text', content: '第二段', roundId: 'round-9' },
        { type: 'done' },
      ],
      historyPair,
    );
    const live = last.rounds[last.rounds.length - 1]!;
    expect(live.assistantMessage?.content).toBe('第一段第二段');
    expect(live.assistantMessage?.role).toBe('assistant');
  });

  it('同一 id 在 rounds 中只出现一次（live 原位替换历史，不产生重复条目）', async () => {
    const last = await driveAndGetLastUpdate(
      [{ type: 'text', content: '回答', roundId: 'round-9' }, { type: 'done' }],
      historyPair,
    );
    const ids = last.rounds.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('过程事件随 live 轮入列（与 eventsByRound 同源，供 UI 重建过程轨）', async () => {
    const last = await driveAndGetLastUpdate(
      [
        { type: 'tool_start', toolCallId: 't1', name: 'read_file', args: '{}', roundId: 'round-9' },
        { type: 'done' },
      ],
      historyPair,
    );
    const live = last.rounds[last.rounds.length - 1]!;
    expect(live.processEvents?.some((e) => e.type === 'tool_start')).toBe(true);
  });

  // 变异验证锚点：把 emitEvent 里的 `if (liveBuffer.currentRoundKey)` 守卫去掉（无键也 push）
  // → 本用例 ② 转红。本用例是注释口径「有键才进缓冲」的唯一机械证据。
  it('无归轮键的宿主自造事件只即时投影、不进缓冲（重放时不会被错挂到别的轮）', async () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setRoundStore(roundStore);
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    seedSession(store, roundStore, '2026-08-15-s1', historyPair);
    provider.setAgent(
      chatAgentStub(() =>
        (async function* () {
          // 本流一个带 roundId 的 chunk 都没有 ⇒ currentRoundKey 恒为空
          yield { type: 'aborted', reason: '早停' } as AgentChunk;
          yield { type: 'done' } as AgentChunk;
        })(),
      ),
    );
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    // 流正常收场时 liveBuffer 会被清空（chatPanel 流尾 `runtime.liveBuffer = undefined`）⇒
    // 必须在收到 process_event 的**当下**快照分桶数，等 sendInput 返回就读不到了
    const bucketSizesDuringStream: number[] = [];
    const view = (
      provider as unknown as {
        _view: { webview: { postMessage(m: unknown): Promise<boolean> } };
      }
    )._view;
    const passThrough = view.webview.postMessage.bind(view.webview);
    view.webview.postMessage = (msg: unknown): Promise<boolean> => {
      if ((msg as { type?: string }).type === 'process_event') {
        const buf = (
          provider as unknown as {
            runtimeFor(): { liveBuffer?: { eventsByRound: Map<string, unknown[]> } };
          }
        ).runtimeFor().liveBuffer;
        bucketSizesDuringStream.push(buf?.eventsByRound.size ?? -1);
      }
      return passThrough(msg);
    };
    await (provider as unknown as { sendInput(p: string): Promise<void> }).sendInput('新问题');

    // ① 即时投影不依赖归轮键：webview 照样收到该过程事件
    const events = ofType<{ type: string; event: { type: string } }>(posted, 'process_event');
    expect(events.some((m) => m.event.type === 'aborted')).toBe(true);

    // ② 缓冲区一个分桶都不建：无键时不缓冲（切会话重建不会把它错挂到别的轮）
    expect(bucketSizesDuringStream.length).toBeGreaterThan(0);
    expect(bucketSizesDuringStream.every((n) => n === 0)).toBe(true);
  });

  it('软暂停：live 轮仍入列（该轮正在生长、未收场）', async () => {
    const last = await driveAndGetLastUpdate(
      [{ type: 'text', content: '半截', roundId: 'round-9' }, { type: 'paused' }],
      historyPair,
    );
    const live = last.rounds[last.rounds.length - 1]!;
    expect(live.live).toBe(true);
    expect(live.status).toBe('pending');
  });

  // 变异验证锚点：seed 内容改回 `chatInput`（含信封）→ 本用例转红。
  // 真机症状：运行中切会话，用户气泡里冒出 `[参考文件/目录]` 信封。
  it('seed 只携上屏裸输入：含注入信封的一轮，live 轮 user 文本不泄漏信封', async () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setRoundStore(roundStore);
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    seedSession(store, roundStore, '2026-08-15-s1', historyPair);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    // 捕获真正发给模型的那份：证明本轮确实带信封（否则本用例测不到泄漏路径）
    const sentToModel: string[] = [];
    provider.setAgent({
      ...chatAgentStub(() =>
        (async function* () {
          /* 对照用例不用默认流 */
        })(),
      ),
      chat: ((modelInput: string) => {
        sentToModel.push(modelInput);
        return (async function* () {
          yield { type: 'text', content: '好', roundId: 'round-9' } as AgentChunk;
          yield { type: 'done' } as AgentChunk;
        })();
      }) as Agent['chat'],
      // 展开 chatAgentStub（替身契约单点）后仅覆盖 chat：类私有成员不可被对象字面量满足，按本文件既有口径取脱壳断言
    } as unknown as Agent);
    // 目录引用不核实存在性（refProbe 边界）⇒ 恒产出引用块，用例零依赖真实文件
    const refs: ChatRef[] = [{ path: 'novels/04-大纲', kind: 'folder' }];
    await (
      provider as unknown as {
        sendInput(i: string, s?: string, r?: ChatRef[]): Promise<void>;
      }
    ).sendInput('继续下一章', undefined, refs);

    expect(sentToModel[0]).toContain('[参考文件/目录]');
    const updates = ofType<{ type: string; rounds: RoundView[] }>(posted, 'turn_update');
    const live =
      updates[updates.length - 1]!.rounds[updates[updates.length - 1]!.rounds.length - 1]!;
    expect(live.live).toBe(true);
    // 投影面与历史重放同一份口径：= strip(信封原文)
    expect(live.userMessage.content).toBe('继续下一章');
    expect(live.userMessage.content).toBe(stripInjectedContextPrefix(sentToModel[0]!));
  });
});

// ═══════════════════════════════════════════════════════════
// ready 握手重放并入本流 live 轮（「切界面不显示」修复 · 重建重放通道）
//
// 根因：webview 重建（折叠展开重建 HTML）→ ready 握手重放只读落盘历史——
// 本流未落盘内容（流式正文不落盘、过程事件仅 step 边界增量 checkpoint）无重放通道，
// 用户切回来只见运行中空转、内容全空白。修复：流缓冲提升为**会话级**（runtimeFor().liveBuffer），
// 重放时经 buildLiveTurnFromBuffer 并入投影（原位替换落盘半残快照）。
//
// **变异验证锚点**：
//  - replayHistory 去掉 buildLiveTurnFromBuffer 并入 → 「重放含 live 轮」转红
//  - buildLiveTurnFromBuffer 去掉 sessionId 护栏 → 「跨会话不投影」转红
//  - 收场清除改回无条件 → 「软暂停保留缓冲」转红
//  - buildLiveTurnFromBuffer 去掉落盘事件合并 → 「checkpoint 事件并入」转红
describe('ready 握手重放并入本流 live 轮（切界面不显示修复）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const historyPair = [
    { role: 'user', content: '历史问题', ts: 't0' },
    { role: 'assistant', content: '历史回答', ts: 't1' },
  ];

  /** 造 provider + 落盘历史 + viewLoader + 当前会话，返回驱动句柄 */
  function setupWithHistory(): {
    provider: MemoraChatViewProvider;
    posted: unknown[];
    roundStore: WorkspaceRoundStore;
  } {
    const { store, roundStore, provider, posted } = setup();
    provider.setRoundStore(roundStore);
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    seedSession(store, roundStore, '2026-08-15-s1', historyPair);
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    return { provider, posted, roundStore };
  }

  /** 直挂实例级流缓冲（模拟流中/暂停中的 live 现场） */
  function attachBuffer(
    provider: MemoraChatViewProvider,
    sessionId: string,
    roundId: string,
    events: ProcessEvent[],
    text: string,
  ): void {
    (provider as unknown as { runtimeFor(): { liveBuffer?: unknown } }).runtimeFor().liveBuffer = {
      sessionId,
      eventsByRound: new Map([[roundId, events]]),
      textByRound: new Map([[roundId, text]]),
      currentRoundKey: roundId,
      seedUserMessage: { id: `${roundId}-user`, role: 'user', content: '新问题', timestamp: 't2' },
    };
  }

  /** 最小过程事件构造（seq 必填——mergeProcessEvents 幂等判据） */
  function ev(seq: number, type: ProcessEvent['type']): ProcessEvent {
    return { type, seq, ts: 't', payload: {} } as unknown as ProcessEvent;
  }

  /** metrics 事件构造：payload 有真字段（段级增量口径），供合并断言 */
  function metricsEv(
    seq: number,
    payload: Partial<ProcessMetricsPayload> & Pick<ProcessMetricsPayload, 'durationMs'>,
  ): ProcessEvent {
    return {
      type: 'metrics',
      seq,
      ts: 't',
      payload: {
        tokenIn: 0,
        tokenOut: 0,
        toolFailureCount: 0,
        success: false,
        ...payload,
      },
    };
  }

  /** mergeProcessEvents 直测（HOST-SPLIT-1 切片：已外置为纯函数，调用方签名保留以最小化用例改动） */
  function mergeFn(_provider: MemoraChatViewProvider) {
    return mergeProcessEvents;
  }

  it('metrics 同轮合并：前段 7 次工具失败不被末段清零（计数求和 + success 取末段）', () => {
    const { provider } = setup();
    const merge = mergeFn(provider);
    // 前段流（软暂停）：7 次工具失败 + success=false（这段流程没跑完）
    const prior = [
      ev(1, 'meta'),
      ev(2, 'thinking'),
      metricsEv(3, {
        durationMs: 1000,
        tokenIn: 100,
        tokenOut: 200,
        toolFailureCount: 7,
        success: false,
      }),
    ];
    // 末段流（续跑收尾）：零失败 + success=true；带新 thinking 与末段 metrics
    const incoming = [
      ev(4, 'thinking'),
      metricsEv(5, {
        durationMs: 500,
        tokenIn: 50,
        tokenOut: 80,
        toolFailureCount: 0,
        success: true,
      }),
    ];

    const out = merge(prior, incoming);

    // 前段 metrics 被并入末段单条（不重复、不双计）
    const ms = out.filter((e) => e.type === 'metrics');
    expect(ms).toHaveLength(1);
    const p = (ms[0] as { payload: ProcessMetricsPayload }).payload;
    expect(p.durationMs).toBe(1500); // 两段耗时之和
    expect(p.tokenIn).toBe(150);
    expect(p.tokenOut).toBe(280);
    expect(p.toolFailureCount).toBe(7); // 🔴 修复点：旧实现恒剔 prior metrics → 前段 7 次失败静默清零
    expect(p.success).toBe(true); // success 取末段（终局收尾状态以最后一段为准）
    // seq 保序：前段 metrics(seq3) 已并入 incoming metrics(seq5)，输出按 seq 单调
    expect(out.map((e) => e.seq)).toEqual([1, 2, 4, 5]);
  });

  it('metrics 可选字段：任一段携带即求和（缺段按 0）、两段都缺则保持缺省（不伪造信号）', () => {
    const { provider } = setup();
    const merge = mergeFn(provider);
    // 前段带 unparsedToolIntentCount=2；末段带 unparsedToolIntentCount=1 + emptyResponseCount=1
    const prior = [metricsEv(1, { durationMs: 100, unparsedToolIntentCount: 2 })];
    const incoming = [
      metricsEv(2, { durationMs: 200, unparsedToolIntentCount: 1, emptyResponseCount: 1 }),
    ];

    const merged = (merge(prior, incoming)[0] as { payload: ProcessMetricsPayload }).payload;
    expect(merged.unparsedToolIntentCount).toBe(3); // 求和
    expect(merged.emptyResponseCount).toBe(1); // 单侧携带（前段缺）按 0 计入
    expect(merged.truncationRecoveryCount).toBeUndefined(); // 两段都缺 → 保持缺省

    // 两段都无可选字段 → 输出三个可选字段全缺省（不伪造旧数据没有的信号面）
    const plain = (
      merge([metricsEv(1, { durationMs: 100 })], [metricsEv(2, { durationMs: 50 })])[0] as {
        payload: ProcessMetricsPayload;
      }
    ).payload;
    expect(plain.unparsedToolIntentCount).toBeUndefined();
    expect(plain.emptyResponseCount).toBeUndefined();
    expect(plain.truncationRecoveryCount).toBeUndefined();
  });

  it('step 检查点路径：incoming 无 metrics → prior metrics 原样保留（待流尾合并，防丢前段指标）', () => {
    const { provider } = setup();
    const merge = mergeFn(provider);
    // 前段流尾已写 metrics；本次是 step 检查点（incoming 只有增量 thinking，无流尾 metrics）
    const prior = [
      ev(1, 'meta'),
      metricsEv(2, { durationMs: 1000, toolFailureCount: 7, success: false }),
    ];
    const incoming = [ev(3, 'thinking')];

    const out = merge(prior, incoming);

    // prior metrics 不能被剔——检查点不带 metrics 是常态，剔了前段指标就丢了
    const ms = out.filter((e) => e.type === 'metrics');
    expect(ms).toHaveLength(1);
    expect((ms[0] as { payload: ProcessMetricsPayload }).payload.toolFailureCount).toBe(7);
    expect(out.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  // 变异验证锚点：判据改回 `prior.length > 0` → 第一个断言转红（incoming 身份被当重复剔掉 ⇒ 轮无角色名）。
  it('身份去重按「prior 确实含 meta」判定：检查点只有过程事件时保留 incoming meta', () => {
    const { provider } = setup();
    const merge = mergeFn(provider);
    // 检查点只写了过程事件（无 meta）：prior 非空，但**没有身份可保留**
    const priorOnlyEvents = [ev(1, 'thinking'), ev(2, 'tool_start')];
    const incomingWithMeta = [ev(3, 'meta'), ev(4, 'thinking')];

    const kept = merge(priorOnlyEvents, incomingWithMeta);

    // 身份必须取 incoming 那份（否则重放轮 meta 缺失 → 顶部无角色包名）
    expect(kept.filter((e) => e.type === 'meta').map((e) => e.seq)).toEqual([3]);
    expect(kept.map((e) => e.seq)).toEqual([1, 2, 3, 4]);

    // 反向：prior 已含 meta（真·续跑）仍按原判据剔 incoming meta，身份不重复
    const priorWithMeta = [ev(1, 'meta'), ev(2, 'thinking')];
    const deduped = merge(priorWithMeta, [ev(3, 'meta'), ev(4, 'thinking')]);
    expect(deduped.filter((e) => e.type === 'meta').map((e) => e.seq)).toEqual([1]);
  });

  it('流中重放：replay:true rounds 并入 live 轮（半截正文 + 缓冲事件原位替换）', () => {
    const { provider, posted } = setupWithHistory();
    attachBuffer(
      provider,
      '2026-08-15-s1',
      'round-9',
      [ev(1, 'meta'), ev(2, 'thinking')],
      '半截正文',
    );
    (provider as unknown as { replaySession(): void }).replaySession();
    const last = lastTurnUpdate(posted);
    expect(last.replay).toBe(true);
    const live = last.rounds.find((r) => r.id === 'round-9');
    expect(live?.live).toBe(true);
    expect(live?.assistantMessage?.content).toBe('半截正文');
    expect(live?.processEvents?.map((e) => e.type)).toEqual(['meta', 'thinking']);
    // 历史轮仍在列（原位替换非整表替换）
    expect(last.rounds.map((r) => r.id)).toContain('round-1');
  });

  it('正常收场清缓冲：重放退化为纯历史（无 live 轮，回归保障）', async () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setRoundStore(roundStore);
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    seedSession(store, roundStore, '2026-08-15-s1', historyPair);
    provider.setAgent(
      chatAgentStub(() =>
        (async function* () {
          yield { type: 'text', content: '答完', roundId: 'round-9' } as AgentChunk;
          yield { type: 'done' } as AgentChunk;
        })(),
      ),
    );
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    await (provider as unknown as { sendInput(p: string): Promise<void> }).sendInput('新问题');
    // 收场后缓冲退场（done 非暂停）
    expect(
      (provider as unknown as { runtimeFor(): { liveBuffer?: unknown } }).runtimeFor().liveBuffer,
    ).toBeUndefined();
    (provider as unknown as { replaySession(): void }).replaySession();
    const last = lastTurnUpdate(posted);
    expect(last.rounds.find((r) => r.id === 'round-9')?.live).toBeUndefined();
  });

  it('软暂停保留缓冲（收场不清）：重放含暂停半截正文', async () => {
    const { store, roundStore, provider, posted } = setup();
    provider.setRoundStore(roundStore);
    provider.setViewLoader(new WorkspaceSessionViewLoader(roundStore, store));
    seedSession(store, roundStore, '2026-08-15-s1', historyPair);
    provider.setAgent(
      chatAgentStub(() =>
        (async function* () {
          yield { type: 'text', content: '半截', roundId: 'round-9' } as AgentChunk;
          yield { type: 'paused' } as AgentChunk;
        })(),
      ),
    );
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    await (provider as unknown as { sendInput(p: string): Promise<void> }).sendInput('新问题');
    // 内核 paused 不 appendAssistant（保留现场待续跑）→ 半截正文只在缓冲 → 缓冲必须保留
    expect(
      (provider as unknown as { runtimeFor(): { liveBuffer?: unknown } }).runtimeFor().liveBuffer,
    ).toBeDefined();
    (provider as unknown as { replaySession(): void }).replaySession();
    const last = lastTurnUpdate(posted);
    const live = last.rounds.find((r) => r.id === 'round-9');
    expect(live?.live).toBe(true);
    expect(live?.assistantMessage?.content).toBe('半截');
  });

  it('会话护栏：缓冲归属 ≠ 当前会话 → 不投影（防切走切回跨会话污染）', () => {
    const { provider, posted } = setupWithHistory();
    attachBuffer(provider, '2026-08-14-s2', 'round-9', [ev(1, 'meta')], '别会话正文');
    (provider as unknown as { replaySession(): void }).replaySession();
    const last = lastTurnUpdate(posted);
    expect(last.rounds.find((r) => r.id === 'round-9')).toBeUndefined();
    // 历史重放链路本身走完（防「链路挂掉 → 断言空转」假绿）
    expect(last.rounds.map((r) => r.id)).toContain('round-1');
  });

  it('落盘事件并入：checkpoint 历史 ∪ 缓冲增量（resume 续跑缓冲只含续跑段不丢暂停前事件）', () => {
    const { provider, posted, roundStore } = setupWithHistory();
    // 预置 round-9 落盘（step 边界 checkpoint 形态：暂停前已落部分事件）
    roundStore.save({
      id: 'round-9',
      userMessage: { id: 'round-9-user', role: 'user', content: '新问题', timestamp: 't2' },
      status: 'pending',
      createdAt: 't2',
      processEvents: [ev(1, 'meta'), ev(2, 'tool_start')],
    } as never);
    // 模拟 resume 续跑缓冲：只有续跑段事件（seq 更大），无暂停前事件
    attachBuffer(provider, '2026-08-15-s1', 'round-9', [ev(3, 'tool_result')], '续跑正文');
    (provider as unknown as { replaySession(): void }).replaySession();
    const last = lastTurnUpdate(posted);
    const live = last.rounds.find((r) => r.id === 'round-9');
    // 暂停前 checkpoint 事件（seq1/2）与续跑段（seq3）全在，seq 幂等保序
    expect(live?.processEvents?.map((e) => (e as { seq: number }).seq)).toEqual([1, 2, 3]);
    expect(live?.assistantMessage?.content).toBe('续跑正文');
  });
});

/**
 * 启动会话对齐 alignKernelSession（2026-10-13「启动即分叉报当前会话不存在」根因修复）
 *
 * 根因形态：宿主构造即把 _currentSessionId 指向最近活跃会话（UI 启动回放它），
 * 内核 MessageHistory 惰性初值却是 `${todayDate()}-main`（meta 首轮对话才建）——
 * 启动即分叉 → 内核查**自己** current 的 meta（不存在）→ 报「当前会话不存在」；
 * 切一次会话即恢复，正因 switchToSession 把内核 current 同步到了宿主持有值。
 */
describe('启动会话对齐（启动即分叉根因修复）', () => {
  /** 让装配收口（refreshAfterAssemble）内 void 的 alignKernelSession 走完（同步读判据 + 一次 await 切换） */
  async function flushAlign(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  /**
   * 构造带对齐读取口/切换口的 agent 桩：
   * info = 'absent' 模拟桩缺 getCurrentSessionInfo；null 模拟 history 未初始化（真实 SessionManager 返回 null）
   */
  function alignStub(opts: {
    /** getCurrentSessionInfo 返回值（缺省方法存在返回 null） */
    info?: { date: string; session: string } | null | 'absent';
    /** switchToSession 实现（缺省成功返回 0） */
    switchImpl?: () => Promise<number>;
  }): { agent: Agent; switchToSession: ReturnType<typeof vi.fn> } {
    // 切换口：记录调用轨迹供断言，可注入失败实现
    const switchToSession = vi.fn(opts.switchImpl ?? (() => Promise.resolve(0)));
    // 会话管理器最小面：读取口按 opts 决定存在性与返回值
    const sessionManager: Record<string, unknown> = { switchToSession, renameSession: vi.fn() };
    if (opts.info !== 'absent') {
      sessionManager.getCurrentSessionInfo = () => opts.info ?? null;
    }
    const agent = {
      sessionManager,
      memory: { softDeleteRoundSummaries: vi.fn() },
      on: vi.fn(),
      off: vi.fn(),
      isPausePending: () => false,
      getEffectiveMaxTokens: () => undefined,
      // 装配收口点 postPlanUpdate 必读（见 agentStub 同款说明）
      getCheckpoint: () => null,
    } as unknown as Agent;
    return { agent, switchToSession };
  }

  /** 直接改写宿主持有的当前会话（模拟构造初值 = 最近活跃会话） */
  function setHostSession(provider: MemoraChatViewProvider, sessionId: string): void {
    (provider as unknown as { _currentSessionId: string })._currentSessionId = sessionId;
  }

  it('启动错位：内核 current（今天-main）≠ 宿主持有 → 切到宿主目标会话', async () => {
    const { provider } = setup();
    // 宿主构造初值：最近活跃会话（用户实测复现路径：启动后立即点它分叉）
    setHostSession(provider, '2026-10-07-smuxokj29');
    // 内核惰性初值形态：今天-main（meta 未建 → 分叉必报「当前会话不存在」）
    const { agent, switchToSession } = alignStub({
      info: { date: todayDate(), session: 'main' },
    });
    provider.setAgent(agent);
    await flushAlign();
    expect(switchToSession).toHaveBeenCalledTimes(1);
    expect(switchToSession).toHaveBeenCalledWith('2026-10-07-smuxokj29');
  });

  it('判据一致：内核 current 已等于宿主持有 → 不切（幂等，避开 busy 守卫误报）', async () => {
    const { provider } = setup();
    setHostSession(provider, '2026-08-15-s1');
    const { agent, switchToSession } = alignStub({ info: { date: '2026-08-15', session: 's1' } });
    provider.setAgent(agent);
    await flushAlign();
    expect(switchToSession).not.toHaveBeenCalled();
  });

  it('判据不可得（缺读取口 / history 未初始化 null / 宿主无目标会话）→ 跳过不切不炸', async () => {
    // 形态一：桩缺 getCurrentSessionInfo（TypeError 被 catch 归 null）
    const { provider } = setup();
    setHostSession(provider, '2026-08-15-s1');
    const absent = alignStub({ info: 'absent' });
    provider.setAgent(absent.agent);
    await flushAlign();
    expect(absent.switchToSession).not.toHaveBeenCalled();

    // 形态二：真实 SessionManager 在 history 未初始化时返回 null（不猜、不切）
    const { provider: p2 } = setup();
    setHostSession(p2, '2026-08-15-s1');
    const uninitialized = alignStub({ info: null });
    p2.setAgent(uninitialized.agent);
    await flushAlign();
    expect(uninitialized.switchToSession).not.toHaveBeenCalled();

    // 形态三：首次启动无任何会话（_currentSessionId 为空）→ 无可对齐目标
    const { provider: p3 } = setup();
    setHostSession(p3, '');
    const noTarget = alignStub({ info: { date: todayDate(), session: 'main' } });
    p3.setAgent(noTarget.agent);
    await flushAlign();
    expect(noTarget.switchToSession).not.toHaveBeenCalled();
  });

  it('对齐失败：error notice 含 toNoticeText 全文（MemoraError 原因/建议不被吞）', async () => {
    const { provider, posted } = setup();
    setHostSession(provider, '2026-08-15-s1');
    // 构造带 detail/suggestions 的 MemoraError：若走 .message 则只剩标题（宿主吞 detail 的旧伤形态）
    const kernelErr = new MemoraError({
      title: '打开会话',
      detail: '会话处于 running 态之外',
      suggestions: ['等待当前对话完成后重试'],
      category: 'config',
    });
    const { agent } = alignStub({
      info: { date: todayDate(), session: 'main' },
      switchImpl: () => Promise.reject(kernelErr),
    });
    provider.setAgent(agent);
    await flushAlign();
    const notices = ofType<{ type: string; level: string; message: string }>(posted, 'notice');
    const alignNotice = notices.find((n) =>
      n.message.includes('Failed to align the startup session'),
    );
    expect(alignNotice, '对齐失败必须发 error notice（静默则退回启动即错位原症状）').toBeDefined();
    expect(alignNotice!.level).toBe('error');
    // toNoticeText 全文三件套：标题 / 原因 / 建议都在
    expect(alignNotice!.message).toContain('打开会话');
    expect(alignNotice!.message).toContain('会话处于 running 态之外');
    expect(alignNotice!.message).toContain('等待当前对话完成后重试');
  });

  it('懒装配路径（ensureAgent 懒装配）同样对齐——首版只挂 setAgent 实测返修（2026-10-13）', async () => {
    // 实测复现路径：点活动栏图标 / VS Code 重启恢复面板 → 不走 open 命令的 setAgent，
    // 走 ensureAgent → performAgentAssembly 懒装配——首版对齐只挂 setAgent，
    // 此路径漏对齐 ⇒ 内核 current 停在 today-main，启动即分叉报「当前会话不存在」。
    // 修复 = 对齐收口 refreshAfterAssemble（两条装配路径唯一共用点），本用例锁死覆盖面。
    const { provider } = setup();
    setHostSession(provider, '2026-10-07-smuxokj29');
    const { agent, switchToSession } = alignStub({
      info: { date: todayDate(), session: 'main' },
    });
    // 刻意不调 setAgent——只走懒装配路径（工厂注入 + ensureAgent 触发装配）
    provider.setAgentFactory(async () => agent);
    await (provider as unknown as { ensureAgent(): Promise<void> }).ensureAgent();
    await flushAlign();
    expect(switchToSession).toHaveBeenCalledTimes(1);
    expect(switchToSession).toHaveBeenCalledWith('2026-10-07-smuxokj29');
  });
});

// ═══════════════════════════════════════════════════════════
// COPY-2-OK-CONTRACT-1：截断核返回值必须如实（此前恒 true）
// ═══════════════════════════════════════════════════════════
// regenerate 按 `ok` 决定是否重发，但实现里「锚未命中」与「截断异常」都落进
// `return { ok: true }` ⇒ 与注释契约相反：没删也当删了续做，失败文案还会误导成
// 「没取到原文」。此处直接钉返回值三态——busy 已自带提示、cancel 应静默、
// miss / error 由调用方给可见反馈。
describe('truncateTurnCore 返回值契约（COPY-2-OK-CONTRACT-1）', () => {
  interface TruncateCast {
    _currentSessionId: string;
    /** E4 批 1：原 _streaming 单份字段已按会话命名空间化 */
    runtimeFor(): { streaming: boolean };
    /** 截断核已随域外置（B9-D-3），经面板字段 `_turnOps` 驱动 */
    _turnOps: {
      truncateTurnCore(
        roundId: string,
        confirmMessage: string,
        confirmButton: string,
      ): Promise<{ ok: boolean; reason?: string; userText?: string }>;
    };
  }

  it('锚未命中 → ok=false / reason=miss（不得伪装成功）', async () => {
    const { provider } = setup();
    const cast = provider as unknown as TruncateCast;
    // 锚形态 = roundId（轮身份），不是 ts；空会话内无该 session 的 roundIds ⇒ truncateFrom 返回 ok=false
    cast._currentSessionId = '2026-08-16-empty';
    // 本用例直驱截断核、确认按钮词由入参给定（非生产文案），故回包与入参同词
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValue('删除' as never);
    const outcome = await cast._turnOps.truncateTurnCore('round-missing', '确认？', '删除');
    expect(outcome).toEqual({ ok: false, reason: 'miss' });
  });

  it('用户取消 → ok=false / reason=cancel（调用方应静默）', async () => {
    const { provider } = setup();
    const cast = provider as unknown as TruncateCast;
    cast._currentSessionId = '2026-08-16-empty';
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValue(undefined as never);
    const outcome = await cast._turnOps.truncateTurnCore('round-missing', '确认？', '删除');
    expect(outcome).toEqual({ ok: false, reason: 'cancel' });
  });

  it('生成中 → ok=false / reason=busy，且不弹确认框（核内已自带可见提示）', async () => {
    const { provider } = setup();
    const cast = provider as unknown as TruncateCast;
    cast._currentSessionId = '2026-08-16-empty';
    cast.runtimeFor().streaming = true;
    vi.mocked(vscode.window.showWarningMessage).mockClear();
    const outcome = await cast._turnOps.truncateTurnCore('round-missing', '确认？', '删除');
    expect(outcome).toEqual({ ok: false, reason: 'busy' });
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });
});

// ─── 角色包激活回调接线（B：删激活包 → 对话头部同步兜底包）───

describe('角色包激活回调接线（B：删激活包 → 对话头部同步兜底包，2026-11-03）', () => {
  /**
   * 构造能同时捕获两条通道处理器的 agent 桩。
   *
   * 两条通道：① `agent.on('rolePackSwitched')`（手动切换 / 恢复激活）；
   * ② `agent.rolePacks.onRolePackActivated`（激活态变更，含删除激活包后的兜底回退）。
   *
   * @param displays 角色包内部名 → 显示名（供 roleDisplayName 解析）
   */
  function roleStub(
    displays: Record<string, string>,
    /** 内核该 agent 实际激活的角色包内部名（方案 A 的投影真源；undefined = 无激活） */
    activeName?: string,
  ): {
    agent: Agent;
    onRolePackActivated: ReturnType<typeof vi.fn>;
    getSwitched: () => ((info: { from: string | null; to: string }) => void) | undefined;
    getActivated: () => ((from: string | null, to: string | null) => void) | undefined;
  } {
    let switchedHandler: ((info: { from: string | null; to: string }) => void) | undefined;
    let activatedHandler: ((from: string | null, to: string | null) => void) | undefined;
    const onRolePackActivated = vi.fn((cb: (from: string | null, to: string | null) => void) => {
      activatedHandler = cb;
    });
    const agent = {
      on: vi.fn((event: string, cb: (info: { from: string | null; to: string }) => void) => {
        if (event === 'rolePackSwitched') switchedHandler = cb;
      }),
      off: vi.fn(),
      // 激活态回调的唯一注册面（生产侧唯一注册点 = chatPanel.bindAgentNoticeEvents）
      rolePacks: { onRolePackActivated },
      rolePackManager: {
        listMeta: () =>
          Object.entries(displays).map(([name, displayName]) => ({ name, displayName })),
        getActive: () => undefined,
        getActiveTeam: () => undefined,
        // 方案 A：面板角色名必须投影「当前 agent 实际激活的角色包」，不是宿主自持字段
        activeName,
      },
      getMetrics: () => ({ context: { occupancy: { rolePackBaseTokens: 9000 } } }),
      // replaySession → postPlanUpdate 读检查点（替身契约：缺会抛 getCheckpoint is not a function）
      getCheckpoint: () => null,
    } as unknown as Agent;
    return {
      agent,
      onRolePackActivated,
      getSwitched: () => switchedHandler,
      getActivated: () => activatedHandler,
    };
  }

  it('内核无激活包 ⇒ 角色名投影为空，不出现任何角色名（N2：旧硬编码入口已退役）', () => {
    const { provider, posted } = setup();
    // 本用例判的是「会话回放」面：setup 的空 store 让面板落在草稿态（无 sessionId），
    // 而 replaySession 在草稿态会早退去重建草稿页、投影 defaultRolePackName（草稿判据，
    // 归 draftSession 自测），与这里要验的内核 activeName 投影不是同一层。先写入宿主持有
    // 会话（isDraft getter 要求 _draft.isDraft && !_currentSessionId，有 id 即脱离草稿态）。
    // 注：setHostSession helper 定义在另一 describe 作用域内，此处置入同一语义的一行。
    (provider as unknown as { _currentSessionId: string })._currentSessionId = '2026-08-15-s1';
    // activeName = undefined：内核没有任何激活角色包
    const agent = roleStub({ packA: '包A' }, undefined).agent;
    provider.setAgent(agent);
    (provider as unknown as { replaySession(): void }).replaySession();

    const msgs = ofType<{ type: 'chat_role_pack'; rolePack: string }>(posted, 'chat_role_pack');
    // 判据：最后一条投影必须是空名（webview 据此清标签），而不是某个并没生效的角色名
    expect(msgs.at(-1)!.rolePack).toBe('');
    expect(msgs.some((m) => m.rolePack === '白话方案设计师')).toBe(false);
  });

  it('删激活包 ⇒ 回调注册一次、面板收到新（兜底）包名', () => {
    const { provider, posted } = setup();
    const { agent, onRolePackActivated, getActivated } = roleStub(
      {
        'deleted-pack': '已删包',
        'fallback-pack': '兜底角色包',
      },
      'deleted-pack',
    );
    provider.setAgent(agent);
    // 生产侧唯一注册点：面板绑定 agent 事件时注册一次（onRolePackActivated 是单槽回调）
    expect(onRolePackActivated).toHaveBeenCalledTimes(1);

    posted.length = 0; // 基线：注入时的角色推送不计入本次断言
    // 模拟内核「删除激活包 → 兜底回退」（resyncUserPacks → setActivePackName → onActiveChanged）
    getActivated()!('deleted-pack', 'fallback-pack');

    const msgs = ofType<{ type: 'chat_role_pack'; rolePack: string }>(posted, 'chat_role_pack');
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.rolePack).toBe('兜底角色包');
    expect((provider as unknown as { _activeRolePack: string })._activeRolePack).toBe(
      'fallback-pack',
    );
  });

  it('同一轮回调与事件都到（兜底回退后又补发事件）⇒ 只推一次（防双发）', () => {
    const { provider, posted } = setup();
    const { agent, getSwitched, getActivated } = roleStub(
      {
        'deleted-pack': '已删包',
        'fallback-pack': '兜底角色包',
      },
      'deleted-pack',
    );
    provider.setAgent(agent);
    posted.length = 0;

    getActivated()!('deleted-pack', 'fallback-pack');
    // 同一目标再走事件通道：面板当前值已等于 to ⇒ 不得二次推送
    getSwitched()!({ from: 'deleted-pack', to: 'fallback-pack' });

    expect(ofType(posted, 'chat_role_pack')).toHaveLength(1);
  });

  it('手动切换（activate 回调先、角色事件后）⇒ 只推一次、不误触发双份', () => {
    const { provider, posted } = setup();
    const { agent, getSwitched, getActivated } = roleStub({ packA: '包A', packB: '包B' }, 'packA');
    provider.setAgent(agent);
    posted.length = 0;

    // 内核真实顺序：switchRolePack → rpm.activate（触发 onActiveChanged）→ emit rolePackSwitched
    getActivated()!('packA', 'packB');
    getSwitched()!({ from: 'packA', to: 'packB' });

    const msgs = ofType<{ type: 'chat_role_pack'; rolePack: string }>(posted, 'chat_role_pack');
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.rolePack).toBe('包B');
  });

  it('切会话即按该会话 agent 的 activeName 重刷角色名（方案 A，不残留上一会话）', () => {
    const { provider, posted } = setup();
    // 两会话各自的内核激活角色不同：A 会话 = packA，B 会话 = packB
    const stubA = roleStub({ packA: '包A', packB: '包B' }, 'packA');
    const stubB = roleStub({ packA: '包A', packB: '包B' }, 'packB');

    provider.setAgent(stubA.agent);
    const first = ofType<{ type: 'chat_role_pack'; rolePack: string }>(posted, 'chat_role_pack');
    expect(first[first.length - 1]!.rolePack).toBe('包A');

    posted.length = 0; // 基线：切会话前的推送不计入本次断言
    provider.setAgent(stubB.agent);

    const msgs = ofType<{ type: 'chat_role_pack'; rolePack: string }>(posted, 'chat_role_pack');
    // 旧实现（"仅空时补齐"）在这里不推送、面板继续停留在「包A」——
    // 同一面板 name 来自 A 会话、traits 来自 B 会话（正是本用例要钉死的串台形态）
    expect(msgs[msgs.length - 1]?.rolePack).toBe('包B');
    expect((provider as unknown as { _activeRolePack: string })._activeRolePack).toBe('packB');
  });
});

describe('会话级角色包：解析失败不许静默（2026-11-07）', () => {
  /**
   * 可绑定 agent 桩：只补 bindAgent → refreshAfterAssemble 链路所需最小面
   *
   * @param activeName 装配后内核实际激活的角色包名（= bindAgent 投影值）
   */
  function rolePackAgentStub(activeName: string): Agent {
    return {
      sessionManager: {
        getCurrentSessionInfo: () => null,
        switchToSession: vi.fn(async () => 0),
      },
      rolePackManager: {
        activeName,
        listMeta: () => [],
        getActiveTeam: () => undefined,
        getActive: () => ({ strategy: { act: {} }, capabilities: [], traits: {} }),
      },
      security: { onAudit: () => () => {}, onWriteConfirmation: () => () => {} },
      getMetrics: () => ({ context: {} }),
      on: vi.fn(),
      off: vi.fn(),
      isPausePending: () => false,
      // 会话视图入口的 force 重投影会读注册表（切会话用例经 switchToSession 进入）
      listBackgroundTasks: () => [],
      // 装配收口点 postPlanUpdate 必读（缺失时 setAgent 抛错，会额外多弹一条 error notice）
      getCheckpoint: () => null,
    } as unknown as Agent;
  }

  /** 取 notice 消息（过滤其余推送） */
  function noticesOf(posted: unknown[]): { type: string; level: string; message: string }[] {
    return posted.filter((m) => (m as { type: string }).type === 'notice') as {
      type: string;
      level: string;
      message: string;
    }[];
  }

  it('会话记录写了已不存在的包 → 装配不崩、回落默认，且下发指名原包的 error notice', () => {
    const { store, provider, posted } = setup();
    // 造「包已删除/改名/换工作区」的会话记录：字段在、包解析不到
    const sessionId = '2026-11-07-spackgone';
    store.createSession({
      sessionId,
      updatedAt: '2026-11-07T10:00:00.000Z',
      messageCount: 0,
      activeRolePackName: '已删除的角色包',
    });
    (provider as unknown as { _currentSessionId: string })._currentSessionId = sessionId;

    provider.setAgent(rolePackAgentStub('memora助手'));

    // 断言**实际下发的那条 UI 消息**（不是断言某个布尔为 true）
    const notices = noticesOf(posted);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.level).toBe('error');
    expect(notices[0]!.message).toBe(
      'The former role pack "已删除的角色包" is unavailable; using the default role "memora助手" instead.',
    );
  });

  it('包名解析成功 → 不提示（正常路径零打扰）', () => {
    const { store, provider, posted } = setup();
    const sessionId = '2026-11-07-spackok';
    store.createSession({
      sessionId,
      updatedAt: '2026-11-07T10:00:00.000Z',
      messageCount: 0,
      activeRolePackName: '只读项目顾问',
    });
    (provider as unknown as { _currentSessionId: string })._currentSessionId = sessionId;

    provider.setAgent(rolePackAgentStub('只读项目顾问'));

    expect(noticesOf(posted)).toHaveLength(0);
  });

  it('会话记录无角色字段（老会话）→ 走兜底且零提示（不把默认值当成失败）', () => {
    const { store, provider, posted } = setup();
    const sessionId = '2026-11-05-sold';
    store.createSession({ sessionId, updatedAt: '2026-11-05T10:00:00.000Z', messageCount: 0 });
    (provider as unknown as { _currentSessionId: string })._currentSessionId = sessionId;

    provider.setAgent(rolePackAgentStub('memora助手'));

    expect(noticesOf(posted)).toHaveLength(0);
  });

  it('回落提示每会话每进程只弹一次：切走再切回不重复弹，差异仍由徽章常驻显示（N5）', async () => {
    const { store, provider, posted } = setup();
    const bad = '2026-11-07-sgone-a';
    const ok = '2026-11-07-sok-b';
    store.createSession({
      sessionId: bad,
      updatedAt: '2026-11-07T10:00:00.000Z',
      messageCount: 0,
      activeRolePackName: '已删除的角色包',
    });
    store.createSession({
      sessionId: ok,
      updatedAt: '2026-11-07T09:00:00.000Z',
      messageCount: 0,
      activeRolePackName: 'memora助手',
    });
    // 两个会话都由同一个「回落到默认角色」的实例提供服务（差异只体现在记录里）
    provider.setAgentFactory(async () => rolePackAgentStub('memora助手'));
    /** 取最后一条角色包投影里「记录请求但不可用」的包名（徽章差异真源） */
    const lastUnavailable = () => {
      const msgs = posted.filter(
        (m) => (m as { type: string }).type === 'chat_role_packs',
      ) as unknown as Array<{ unavailableName?: string }>;
      return msgs.at(-1)?.unavailableName;
    };

    await provider.switchToSession(bad);
    expect(noticesOf(posted), '首次进入该会话必须弹一次').toHaveLength(1);
    expect(lastUnavailable(), '徽章必须常驻显示差异').toBe('已删除的角色包');

    posted.length = 0;
    await provider.switchToSession(ok);
    expect(noticesOf(posted), '解析成功的会话不该弹').toHaveLength(0);
    expect(lastUnavailable()).toBeUndefined();

    posted.length = 0;
    await provider.switchToSession(bad);
    expect(noticesOf(posted), '同一会话切回不应再弹').toHaveLength(0);
    expect(lastUnavailable(), '差异仍要可见（靠徽章而不是重复弹窗）').toBe('已删除的角色包');
  });
});

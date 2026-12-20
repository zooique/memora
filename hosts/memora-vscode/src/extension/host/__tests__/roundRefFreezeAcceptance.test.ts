/**
 * 验收：引用真相在会话 roundIds（轮次文件零引用状态；7.0.0 起 `Round.refCount` 已移除）
 *
 * 严格对应派发单的三条验收（不扩范围）：
 *   1. 分叉前后 `rounds/*.json` 全量 sha256 逐一比对：**字节与文件集合均不变**
 *   2. GC：10 轮（5 引用 / 5 孤儿）sweep 后引用 5/5 仍在、孤儿全收；**父会话删除后子会话共享轮仍在**
 *   3. 同进程 20 次「分叉 / 删会话 / 截断」零丢失
 *
 * 明确**不在本步范围**：跨进程并发零丢失（属加锁子步）。
 *
 * 铁律（memora-host-e2e-persistence）：宿主测试跑构建后的内核（dist），
 * 改过内核 src 须先 `npm run build`；store 必须先 load()；免 API Key 用桩 provider。
 */
// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Agent,
  isRoundSettled,
  type LlmChunk,
  type LlmProvider,
  type Round,
} from '@zooique/memora';
import { WorkspaceSessionStore } from '../sessionStore.js';
import { WorkspaceRoundStore } from '../workspaceRoundStore.js';
import { resolveProjectDataDir } from '../projectDataDir.js';

// 宿主持久层间接依赖 vscode；本用例只走文件落盘链路，不需要真实 VS Code 运行时
vi.mock('vscode', () => ({
  Uri: { joinPath: (base: unknown, ...p: string[]) => ({ base, segments: p }), fsPath: '/mock' },
  window: {
    showInputBox: vi.fn(),
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
    activeTextEditor: undefined,
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/mock' } }],
    getConfiguration: vi.fn(() => ({ get: vi.fn(() => false) })),
    onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })),
  },
  commands: { registerCommand: vi.fn(), executeCommand: vi.fn() },
  EventEmitter: class {
    event = vi.fn();
    fire = vi.fn();
    dispose = vi.fn();
  },
}));

/** 桩 provider：init 不调 chat，安全 */
class StubProvider {
  readonly name = 'stub';
  // eslint-disable-next-line require-yield
  async *chat(): AsyncIterable<LlmChunk> {}
}

describe('验收：轮次文件不含引用状态 / 引用真源 = 会话 roundIds', () => {
  /** 临时工作区 */
  let ws: string;
  /** 数据目录（Agent dataDir） */
  let dataDir: string;
  /** 配置目录（Agent configDir） */
  let configDir: string;
  /** 真实宿主轮存储 */
  let roundStore: WorkspaceRoundStore;
  /** 真实宿主会话存储 */
  let sessionStore: WorkspaceSessionStore;
  /** 内核 Agent（只用于取 agentHistory 做真实分叉/落盘） */
  let agent: Agent;
  /** 轮次自增序号（测试内唯一 ID） */
  let seq = 0;

  beforeAll(async () => {
    ws = mkdtempSync(join(tmpdir(), 'memora-ref-freeze-'));
    dataDir = join(ws, 'data');
    configDir = join(ws, 'config');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    roundStore = new WorkspaceRoundStore(ws);
    roundStore.load();
    sessionStore = new WorkspaceSessionStore(ws, roundStore);
    sessionStore.load();
    agent = new Agent({
      projectPath: ws,
      dataDir,
      configDir,
      provider: new StubProvider() as unknown as LlmProvider,
      sessionStore,
      roundStore,
      permission: 'owner',
      allowedPaths: [dataDir],
      archiveMode: 'manual',
    });
    await agent.init();
  }, 120_000);

  afterAll(async () => {
    await agent?.close();
    rmSync(ws, { recursive: true, force: true });
  });

  /** 造一轮问答（真实 appendUser + appendAssistant 落盘） */
  async function appendRound(content: string): Promise<string> {
    const history = agent.agentHistory!;
    const roundId = `round-accept-${++seq}`;
    await history.appendUser(content, roundId);
    await history.appendAssistant(`回答：${content}`, roundId);
    return roundId;
  }

  /** rounds 目录快照：文件名 → sha256（含 index.json；`.trash/` 是目录，不在 *.json 文件清单内） */
  function snapshotRounds(): Map<string, string> {
    const roundsDir = join(resolveProjectDataDir(ws), 'rounds');
    const names = readdirSync(roundsDir)
      .filter((n) => n.endsWith('.json') && statSync(join(roundsDir, n)).isFile())
      .sort();
    const map = new Map<string, string>();
    for (const name of names) {
      const hash = createHash('sha256')
        .update(readFileSync(join(roundsDir, name)))
        .digest('hex');
      map.set(name, hash);
    }
    return map;
  }

  it('验收 1：分叉前后 rounds/*.json 字节与文件集合均不变', async () => {
    const history = agent.agentHistory!;
    // 3 轮（写在当前 main 会话）
    await appendRound('第一问');
    await appendRound('第二问');
    const forkPoint = await appendRound('第三问');

    const before = snapshotRounds();

    // 分叉（真实生产路径：只复制会话 roundIds 指针）
    const fork = history.forkSession(forkPoint);
    expect(fork.roundIds.length).toBe(3);

    const after = snapshotRounds();

    // 文件集合不变
    expect([...after.keys()]).toEqual([...before.keys()]);
    // 逐文件字节（sha256）不变
    for (const [name, hash] of before) {
      expect(after.get(name)).toBe(hash);
    }

    // 清理视角：分叉后新会话确实拿到了共享指针
    const forkSessionId = `${fork.date}-${fork.newSession}`;
    expect(sessionStore.getRoundIds(forkSessionId)).toEqual(fork.roundIds);
  });

  it('验收 3：同进程 20 次「分叉 / 删会话 / 截断」零丢失', async () => {
    const history = agent.agentHistory!;
    // 回到 main（验收 1 的分叉已把 currentSession 切到子会话）
    history.switchSession('main');
    const mainId = history.currentSessionName;
    const date = history.currentDateValue;

    for (let i = 0; i < 20; i++) {
      // 每轮追加 2 个新轮
      const r1 = await appendRound(`迭代${i}-问1`);
      const r2 = await appendRound(`迭代${i}-问2`);
      // 分叉（新会话共享当前全部指针）
      const fork = history.forkSession(r2);
      const forkSessionId = `${fork.date}-${fork.newSession}`;
      // 切回 main，删除分叉会话（共享轮必须因 main 仍引用而存活）
      history.switchSession('main');
      sessionStore.deleteSession(forkSessionId);
      // 截断 main 到 r2（删 r2 及之后；r1 是被保留的锚点，必须仍在）
      const trunc = sessionStore.truncateFrom(date, 'main', r2);
      expect(trunc.ok).toBe(true);

      // 零丢失判据：main 当前 roundIds 全部可解析；r1 必在
      const kept = sessionStore.getRoundIds(mainId);
      expect(kept).toContain(r1);
      for (const id of kept) {
        expect(roundStore.getById(id)).not.toBeNull();
      }
      // 引用集合中的每个 ID 都能读到物理轮（不存在「引用指向已删文件」）
      for (const id of sessionStore.referencedIds()) {
        expect(roundStore.getById(id)).not.toBeNull();
      }
    }
  }, 120_000);

  it('验收 2：GC 10 轮（5 引用 / 5 孤儿）后引用 5/5 在、孤儿全收；父删后子共享轮仍在', async () => {
    const history = agent.agentHistory!;
    history.switchSession('main');
    const mainId = history.currentSessionName;

    // 5 个被 main 引用的轮（直接落盘 + 登记会话 roundIds）
    const referenced: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = `round-accept-ref-${i}`;
      roundStore.save(makeRound(id, `引用轮 ${i}`));
      sessionStore.appendRoundId(mainId, id);
      referenced.push(id);
    }
    // 5 个孤儿轮（不在任何会话 roundIds 中）
    const orphaned: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = `round-accept-orphan-${i}`;
      roundStore.save(makeRound(id, `孤儿轮 ${i}`));
      orphaned.push(id);
    }

    // sweep（minAgeMs=0，聚焦引用集合判据）：引用 5/5 仍在、孤儿全收（移入 .trash）
    const swept = roundStore.sweepOrphans(0);
    expect(swept.sort()).toEqual(orphaned.sort());
    for (const id of referenced) expect(roundStore.getById(id)).not.toBeNull();
    for (const id of orphaned) expect(roundStore.getById(id)).toBeNull();

    // 父会话删除后子会话共享轮仍在：以 main 最后一条轮为分叉点
    const last = sessionStore.getRoundIds(mainId).at(-1)!;
    const fork = history.forkSession(last);
    const forkSessionId = `${fork.date}-${fork.newSession}`;
    const shared = [...fork.roundIds];
    const removed = sessionStore.deleteSession(mainId);
    // 共享轮全部被分叉会话引用 ⇒ 一条都不回收
    expect(removed).toEqual([]);
    for (const id of shared) expect(roundStore.getById(id)).not.toBeNull();
    expect(sessionStore.getRoundIds(forkSessionId)).toEqual(shared);
  }, 120_000);

  it('旧档相容实测：带 refCount 的旧 rounds/*.json 可正常反序列化，新写入不含该字段', () => {
    // 真实旧档形态 = 6.x 落盘的 round 文件 + index.json 条目，两者都带 refCount。
    // 本用例是「删字段不会读挂」的**实测证据**（不是对注释的转述）。
    const legacyWs = mkdtempSync(join(tmpdir(), 'memora-legacy-refcount-'));
    try {
      const roundsDir = join(resolveProjectDataDir(legacyWs), 'rounds');
      mkdirSync(roundsDir, { recursive: true });
      const ts = '2026-11-01T00:00:00.000Z';
      // 旧档轮文件：refCount 是被删字段，旧数据里真实存在
      writeFileSync(
        join(roundsDir, 'round-legacy-1.json'),
        JSON.stringify(
          {
            id: 'round-legacy-1',
            userMessage: {
              id: 'round-legacy-1-u',
              role: 'user',
              content: '旧档问题',
              timestamp: ts,
            },
            assistantMessage: {
              id: 'round-legacy-1-a',
              role: 'assistant',
              content: '旧档回答',
              timestamp: ts,
            },
            status: 'complete',
            createdAt: ts,
            completedAt: ts,
            refCount: 1,
          },
          null,
          2,
        ),
      );
      // 旧档索引：同样带 refCount（派生缓存旧格式）
      writeFileSync(
        join(roundsDir, 'index.json'),
        JSON.stringify(
          [
            {
              id: 'round-legacy-1',
              status: 'complete',
              createdAt: ts,
              file: 'round-legacy-1.json',
              refCount: 1,
            },
          ],
          null,
          2,
        ),
      );

      const legacyStore = new WorkspaceRoundStore(legacyWs);
      // ① 读入不炸：未知键被忽略，正文 / 状态 / 列表全部照常可用
      expect(() => legacyStore.load()).not.toThrow();
      const loaded = legacyStore.getById('round-legacy-1');
      expect(loaded?.assistantMessage?.content).toBe('旧档回答');
      expect(loaded?.status).toBe('complete');
      expect(legacyStore.listAll().map((r) => r.id)).toContain('round-legacy-1');
      // 读侧不判：孤儿 / 打捞判据都不看该字段（旧值原样躺在 JSON 里也不影响任何判定）
      expect(isRoundSettled(loaded!.status)).toBe(true);

      // ② 新写入不带字段：走真实 save() 写一个新轮，落盘 JSON 里不应出现 refCount
      legacyStore.save(makeRound('round-new-1', '新档问题'));
      const newRaw = JSON.parse(
        readFileSync(join(roundsDir, 'round-new-1.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect('refCount' in newRaw).toBe(false);
      // 索引同样只写派生字段
      const idxRaw = JSON.parse(readFileSync(join(roundsDir, 'index.json'), 'utf8')) as Array<
        Record<string, unknown>
      >;
      expect(idxRaw.every((e) => !('refCount' in e))).toBe(true);
    } finally {
      rmSync(legacyWs, { recursive: true, force: true });
    }
  });

  it('旧档回写实测：getByIdFresh 读到带 refCount 的旧轮 → save 后盘上无该键', () => {
    // 与上一条的区别：上条 save 的是 makeRound() 新造的干净对象，**没覆盖「读旧档再写回」**。
    // 生产路径 roundEventCheckpoint 对已收场旧轮正是 fresh 读 → 改 → save，
    // 若写侧不剥未知键，旧档里的 refCount 会被原样带回盘上（文件头「不回写」承诺落空）。
    const ws3 = mkdtempSync(join(tmpdir(), 'memora-legacy-rewrite-'));
    try {
      const roundsDir = join(resolveProjectDataDir(ws3), 'rounds');
      mkdirSync(roundsDir, { recursive: true });
      const ts = '2026-11-01T00:00:00.000Z';
      writeFileSync(
        join(roundsDir, 'round-legacy-2.json'),
        JSON.stringify(
          {
            id: 'round-legacy-2',
            userMessage: {
              id: 'round-legacy-2-u',
              role: 'user',
              content: '旧档问题',
              timestamp: ts,
            },
            assistantMessage: {
              id: 'round-legacy-2-a',
              role: 'assistant',
              content: '旧档回答',
              timestamp: ts,
            },
            status: 'complete',
            createdAt: ts,
            completedAt: ts,
            refCount: 1,
          },
          null,
          2,
        ),
      );
      writeFileSync(
        join(roundsDir, 'index.json'),
        JSON.stringify(
          [
            {
              id: 'round-legacy-2',
              status: 'complete',
              createdAt: ts,
              file: 'round-legacy-2.json',
            },
          ],
          null,
          2,
        ),
      );

      const legacyStore = new WorkspaceRoundStore(ws3);
      legacyStore.load();

      // ① 读侧确实是「原样透传」：旧键此刻还在内存对象上（本用例要防的就是这一段被写回去）
      const fresh = legacyStore.getByIdFresh('round-legacy-2');
      expect(fresh).not.toBeNull();
      expect('refCount' in (fresh as object)).toBe(true);

      // ② 改一个字段后整对象回写（生产 checkpoint 的真实形态）
      fresh!.completedAt = '2026-11-02T00:00:00.000Z';
      legacyStore.save(fresh!);

      // ③ 写侧白名单生效：盘上既保留改动，又不含旧键
      const raw = JSON.parse(
        readFileSync(join(roundsDir, 'round-legacy-2.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect('refCount' in raw).toBe(false);
      expect(raw.completedAt).toBe('2026-11-02T00:00:00.000Z');
      expect((raw.assistantMessage as { content: string }).content).toBe('旧档回答');
    } finally {
      rmSync(ws3, { recursive: true, force: true });
    }
  });

  /** 构造最小完整 Round（仅 GC 判据需要的字段） */
  function makeRound(id: string, content: string): Round {
    const ts = new Date().toISOString();
    return {
      id,
      userMessage: { id: `${id}-u`, role: 'user', content, timestamp: ts },
      assistantMessage: {
        id: `${id}-a`,
        role: 'assistant',
        content: `回答：${content}`,
        timestamp: ts,
      },
      status: 'complete',
      createdAt: ts,
      completedAt: ts,
    };
  }
});

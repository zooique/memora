/**
 * 存储跨版本对拍（两代宿主真实读写）
 *
 * 为什么要有这个脚本：`STORAGE-CROSS-VERSION-1` 的判据②是"旧版读新版产物 / 新版读旧版产物"，
 * 一次性手写探针会随会话消失，且很容易退化成"只断言不报错"。这里把它固化成可复跑流程。
 *
 * 做法：`git worktree add --detach <tmp> <tag>` 取旧代**源码**（不是猜 dist），两侧 node_modules
 * 用硬链接/联结指回主仓依赖；往两棵树里写同一份临时用例，按 `PAIR_ROLE=write|read` 与
 * `PAIR_DIR` 跑四向：
 *
 *   新写→新读 / 新写→旧读 / 旧写→旧读 / 旧写→新读
 *
 * 覆盖面：记忆库 `memories.json` 与轮文件 `rounds/*.json` + `rounds/index.json`
 * + 会话落盘面（`sessions/*.json` 属性的 meta / displayName / lastActiveAt 与
 * `*.rounds` journal；`STORAGE-FORWARD-WRITE-1` 2026-12-18 纳入）。
 * **不覆盖**消息体（RoundStore 之外的运行时拼装）、meta 跨进程防抖时序、跨进程写锁
 * （后两者需要双进程并发，单进程对拍无从观测）。
 *
 * 用法：
 *   node scripts/cross-version-storage-pair.mjs [--tag vscode@0.15.1] [--keep]
 *
 * 退出码：0 = 四向全过；非 0 = 至少一向失败（会打印失败向与 vitest 输出尾部）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir, platform } from 'node:os';

const ROOT = resolve(new URL('..', import.meta.url).pathname.replace(/^\//, ''));
const HOST_REL = join('hosts', 'memora-vscode');
const TEST_REL = join('src', 'extension', 'host', '__tests__', '_pairCheck.generated.test.ts');

const argv = process.argv.slice(2);
const tagIdx = argv.indexOf('--tag');
const TAG = tagIdx >= 0 ? argv[tagIdx + 1] : 'vscode@0.15.1';
const KEEP = argv.includes('--keep');

if (!TAG) {
  console.error('缺少 --tag 值');
  process.exit(2);
}

const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', ...opts });

const PAIR_TEST = `/**
 * 跨版本存储对拍（脚本生成，勿手工留存）
 * PAIR_ROLE=write|read，PAIR_DIR=<固定目录>，两代各跑一次。
 */
import { describe, it, expect } from 'vitest';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { WorkspaceStorage } from '../workspaceStorage.js';
import { WorkspaceRoundStore } from '../workspaceRoundStore.js';
import { WorkspaceSessionStore } from '../sessionStore.js';

const ROLE = process.env.PAIR_ROLE ?? 'write';
const DIR = process.env.PAIR_DIR as string;
const WS = join(DIR, 'ws');

function makeMemory() {
  return {
    id: 'rule:pair',
    content: '## 对拍记忆\\n\\n跨版本读写必须保住正文。',
    source: 'rule',
    name: 'pair',
    createdAt: '2026-12-17T03:00:00.000Z',
    accessedAt: '2026-12-17T03:00:00.000Z',
  };
}

function makeRound() {
  return {
    id: 'round-pair-1',
    userMessage: {
      id: 'u1',
      role: 'user',
      content: '跨版本对拍的问题',
      timestamp: '2026-12-17T03:00:00.000Z',
    },
    messages: [
      { id: 'u1', role: 'user', content: '跨版本对拍的问题', timestamp: '2026-12-17T03:00:00.000Z' },
      { id: 'a1', role: 'assistant', content: '跨版本对拍的答复', timestamp: '2026-12-17T03:00:05.000Z' },
    ],
    status: 'complete',
    createdAt: '2026-12-17T03:00:00.000Z',
    // 证据形状取真源 RoundEvidenceEvent（src/memory/roundStore.ts 的 output_truncated 变体）：
    // 无 at 字段，时刻在 ts、附 meetingRound 与 payload——样本写错形状会让「往返保住证据」的断言
    // 验的是伪样本（旧样本的 at 形态真源里不存在）
    evidence: [
      {
        type: 'output_truncated',
        ts: '2026-12-17T03:00:05.000Z',
        meetingRound: false,
        payload: {
          iteration: 2,
          finishReason: 'length',
          thinkingChars: 120,
          contentChars: 8,
          attempts: 1,
        },
      },
    ],
  };
}

describe(\`存储跨版本对拍（\${ROLE}）\`, () => {
  it('写侧落盘 / 读侧取值', async () => {
    mkdirSync(WS, { recursive: true });
    const storage = new WorkspaceStorage(WS);
    const rounds = new WorkspaceRoundStore(WS);
    // 旧代 load() 返回 void、新代返回 boolean，故不断言返回值
    storage.load();
    rounds.load();

    // 会话落盘面固定 id（每个对拍目录独立 WS，互不串扰）
    const sid = '2026-12-17-pair-s';
    if (ROLE === 'write') {
      storage.upsert(makeMemory() as never);
      rounds.save(makeRound() as never);
      expect(storage.getById('rule:pair')?.content).toContain('跨版本读写必须保住正文');
      expect(rounds.getById('round-pair-1')?.status).toBe('complete');

      // ── 会话落盘面写（STORAGE-FORWARD-WRITE-1 纳入对拍）──
      const sessionStore = new WorkspaceSessionStore(WS);
      sessionStore.load();
      sessionStore.createSession({
        sessionId: sid,
        updatedAt: '2026-12-17T03:00:00.000Z',
        messageCount: 0,
      });
      sessionStore.appendRoundId(sid, 'pair-r-1');
      sessionStore.appendRoundId(sid, 'pair-r-2');
      sessionStore.setSessionTitle(sid, '对拍会话');
      sessionStore.setLastActiveSession(sid);
      // 防抖 meta 写排空后再交棒读侧，否则读侧可能看到半截属性
      await sessionStore.waitForPendingMetaWrites();
    } else {
      const mem = storage.getById('rule:pair');
      expect(mem?.content).toContain('跨版本读写必须保住正文');
      expect(mem?.source).toBe('rule');
      const round = rounds.getById('round-pair-1');
      expect(round?.status).toBe('complete');
      expect(round?.userMessage?.content).toBe('跨版本对拍的问题');
      expect(round?.evidence?.[0]?.type).toBe('output_truncated');
      // 往返断言到 payload 与 ts/meetingRound：只断 type 会让「证据被裁剪成空壳」也通过
      expect(round?.evidence?.[0]).toEqual({
        type: 'output_truncated',
        ts: '2026-12-17T03:00:05.000Z',
        meetingRound: false,
        payload: {
          iteration: 2,
          finishReason: 'length',
          thinkingChars: 120,
          contentChars: 8,
          attempts: 1,
        },
      });

      // ── 会话落盘面读（新进程加载，in-memory 为空 ⇒ 全部走盘上真源）──
      const sessionStore = new WorkspaceSessionStore(WS);
      sessionStore.load();
      const meta = sessionStore.getSessionMeta(sid);
      expect(meta?.displayName).toBe('对拍会话');
      // 消息计数 = roundIds.length * 2（两代 deriveMessageCount 同口径）
      expect(meta?.messageCount).toBe(4);
      expect(sessionStore.getRoundIds(sid)).toEqual(['pair-r-1', 'pair-r-2']);
      // 停留时刻（lastActiveAt）与会话枚举同为盘上属性面
      expect(sessionStore.getInitialSessionId()).toBe(sid);
      expect(sessionStore.listSessions()).toContain(sid);
    }
  });
});
`;

function linkDeps(from, to) {
  if (existsSync(to)) return;
  if (platform() === 'win32') {
    execFileSync('cmd', ['/c', 'mklink', '/J', to, from], { stdio: 'pipe' });
  } else {
    execFileSync('ln', ['-s', from, to], { stdio: 'pipe' });
  }
}

function unlinkDeps(p) {
  if (!existsSync(p)) return;
  if (platform() === 'win32') execFileSync('cmd', ['/c', 'rmdir', p], { stdio: 'pipe' });
  else rmSync(p, { force: true });
}

const wt = join(tmpdir(), `memora-pair-${TAG.replace(/[^a-zA-Z0-9]+/g, '_')}`);
const pairRoot = join(tmpdir(), `memora-pair-data-${Date.now()}`);
const cases = [];
let createdWorktree = false;

try {
  try {
    run('git', ['rev-parse', '--verify', `refs/tags/${TAG}`], { cwd: ROOT });
  } catch {
    console.error(`tag 不存在：${TAG}`);
    process.exit(2);
  }

  mkdirSync(pairRoot, { recursive: true });
  run('git', ['worktree', 'add', '--detach', wt, TAG], { cwd: ROOT });
  createdWorktree = true;

  linkDeps(join(ROOT, 'node_modules'), join(wt, 'node_modules'));
  linkDeps(join(ROOT, HOST_REL, 'node_modules'), join(wt, HOST_REL, 'node_modules'));

  const newTestPath = join(ROOT, HOST_REL, TEST_REL);
  const oldTestPath = join(wt, HOST_REL, TEST_REL);
  writeFileSync(newTestPath, PAIR_TEST, 'utf8');
  writeFileSync(oldTestPath, PAIR_TEST, 'utf8');

  const runOne = (label, tree, role, dir) => {
    cases.push({ label, tree, role, dir });
    const out = execFileSync('npx', ['vitest', 'run', TEST_REL], {
      cwd: join(tree, HOST_REL),
      encoding: 'utf8',
      env: { ...process.env, PAIR_ROLE: role, PAIR_DIR: dir },
      shell: platform() === 'win32',
    });
    return out;
  };

  const plan = [
    { label: '新写→新读', writer: ROOT, reader: ROOT, dir: join(pairRoot, 'a-new') },
    { label: '新写→旧读', writer: ROOT, reader: wt, dir: join(pairRoot, 'b-new') },
    { label: '旧写→旧读', writer: wt, reader: wt, dir: join(pairRoot, 'c-old') },
    { label: '旧写→新读', writer: wt, reader: ROOT, dir: join(pairRoot, 'd-old') },
  ];

  let failed = 0;
  for (const { label, writer, reader, dir } of plan) {
    try {
      runOne(`${label}·写`, writer, 'write', dir);
      runOne(`${label}·读`, reader, 'read', dir);
      console.log(`✅ ${label}`);
    } catch (err) {
      failed++;
      console.error(`❌ ${label}`);
      const tail = String(err.stdout ?? err.message ?? '')
        .split(/\r?\n/)
        .slice(-12)
        .join('\n');
      console.error(tail);
    }
  }

  console.log(
    `\n覆盖面：memories.json / rounds / sessions（属性 + journal，不含跨进程锁）；tag=${TAG}`,
  );
  if (failed > 0) {
    console.error(`四向中 ${failed} 向失败`);
    process.exitCode = 1;
  }
} finally {
  const cells = [join(ROOT, HOST_REL, TEST_REL), join(wt, HOST_REL, TEST_REL)];
  for (const p of cells) {
    try {
      unlinkSync(p);
    } catch {
      /* 已删或不存在 */
    }
  }
  if (KEEP) {
    console.log(`--keep：保留 worktree ${wt} 与数据目录 ${pairRoot}`);
  } else {
    try {
      unlinkDeps(join(wt, HOST_REL, 'node_modules'));
      unlinkDeps(join(wt, 'node_modules'));
    } catch {
      /* 联结可能已被清理 */
    }
    if (createdWorktree) {
      try {
        run('git', ['worktree', 'remove', wt, '--force'], { cwd: ROOT });
      } catch {
        console.error(`worktree 清理失败，请手工执行：git worktree remove ${wt} --force`);
      }
    }
    try {
      rmSync(pairRoot, { recursive: true, force: true });
    } catch {
      /* 数据目录可能被占用 */
    }
  }
}

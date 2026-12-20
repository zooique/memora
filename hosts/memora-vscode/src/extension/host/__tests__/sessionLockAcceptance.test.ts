/**
 * 6.0.0 步 3 验收：每会话跨进程写锁（命名管道 / Unix domain socket）
 *
 * 六条机判（前四条 = 施工方案原定，第五条 = 启动双窗口让位，第六条 = 归档补写交错）：
 *   ① 两进程开同一会话：第二者被拒（false），第一者不受影响仍能写完收尾
 *   ② 强杀持锁进程（`taskkill /F`）：新进程拿锁耗时 ≤2s（OS 关句柄即释放，零僵尸锁）
 *   ③ 两进程开不同会话（含不同工作区**同名**会话）互不阻塞，各 20 轮零丢失
 *   ④ 追加**不需要锁**且不覆盖对方轮；重开拿锁后重读读到对方刚写的轮；整写仍 fail-closed
 *   ⑤ 两窗口同时恢复到最后活跃会话：第二窗口**不被挡死**，按真实判据让位到
 *      最近的可用会话，且首选会话数据完好
 *   ⑥ 归档异步 meta 回写（短锁已释放）与另一窗口「持锁追加轮次」交错：补写要么放弃、
 *      要么在持锁重读后整写 ⇒ 盘上 roundIds 绝不被缩短（内容字段只来自盘面）
 *
 * 判据口径：
 *   - 锁 = 每会话一把，锁名含数据目录哈希（跨工作区同名会话不得互挡）
 *   - **追加（appendRoundId）= journal 行追加，无锁合法**；**整写（截断 / 属性 / 完整替换）
 *     = fail-closed**（已存在会话必须持锁；首次创建才允许无锁）
 *   - 启动让位判据单源 = src/webview/helpers/sessionStartupClaim.ts（生产同款）
 *   - 生产方式由 extension.ts 的 `enableCrossProcessLock()` 开启（静态守卫在下）
 *
 * ⚠️ 子进程通过 tsx 直跑 TS 源，`__tests__/**` 不进安装包。
 */
// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorkspaceSessionStore } from '../sessionStore.js';
import { makeTempDir } from '../../../__tests__/helpers/tmpDir.js';
import { resolveProjectDataDir } from '../projectDataDir.js';

/** 宿主根（本文件位于 src/extension/host/__tests__ 下） */
const HOST_ROOT = join(import.meta.dirname, '..', '..', '..', '..');
/** 仓库根（宿主包在 hosts/memora-vscode，再上两级） */
const REPO_ROOT = join(HOST_ROOT, '..', '..');
/** tsx CLI（直跑 TS 源，免预编译） */
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
/** 跨进程锁验收子进程入口 */
const CHILD_FIXTURE = join(import.meta.dirname, 'fixtures', 'lockChild.ts');

/** `.memora` 数据目录 */
function memoraDir(ws: string): string {
  return resolveProjectDataDir(ws);
}

/** 单会话文件路径（与实现同口径：encodeURIComponent(sessionId)） */
function sessionFile(ws: string, sessionId: string): string {
  return join(memoraDir(ws), 'sessions', `${encodeURIComponent(sessionId)}.json`);
}

/** 单会话 journal 路径（roundIds 真相：与 JSON 同名，后缀 .rounds） */
function roundsFile(ws: string, sessionId: string): string {
  return join(memoraDir(ws), 'sessions', `${encodeURIComponent(sessionId)}.rounds`);
}

/** 读会话的 roundIds（数据完好性判据；真相 = journal，每行一个） */
function readRoundIds(ws: string, sessionId: string): string[] {
  let raw: string;
  try {
    raw = readFileSync(roundsFile(ws, sessionId), 'utf8');
  } catch {
    return []; // 文件不存在 = 该会话从未追加过轮（不是读取失败）
  }
  return raw.split('\n').filter((line) => line.length > 0);
}

/** 子进程句柄：保留 stdout 累积与「等某行出现」能力 */
interface LockChild {
  /** 底层进程（用于 pid / 强杀） */
  child: ChildProcess;
  /** 等 stdout 出现以指定前缀开头的行（超时抛错，防测试挂死） */
  waitForLine: (prefix: string, timeoutMs?: number) => Promise<string>;
  /** 等进程退出（含完整 stdout / stderr） */
  done: Promise<{ code: number | null; stdout: string; stderr: string }>;
}

/** 起一个锁验收子进程 */
function spawnLockChild(
  ws: string,
  mode: string,
  sessionId: string,
  preferred?: string,
): LockChild {
  const args = [TSX_CLI, CHILD_FIXTURE, ws, mode, sessionId];
  if (preferred !== undefined) args.push(preferred);
  const child = spawn(process.execPath, args, {
    cwd: HOST_ROOT,
    env: { ...process.env, NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
    // POSIX：自成进程组（pgid == pid），强杀时用 `kill(-pid)` 连 tsx 派生的孙 node 一起杀。
    // 缺它 ⇒ 只杀死 tsx 主进程，孙进程仍持有 stdout pipe ⇒ `close` 不触发 ⇒
    // 无超时的 `await child.done` 挂死（ubuntu CI 上 ② 用例 20s 超时的真因）。
    ...(process.platform === 'win32' ? {} : { detached: true }),
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (d: Buffer) => {
    stdout += d.toString();
  });
  child.stderr?.on('data', (d: Buffer) => {
    stderr += d.toString();
  });
  const waitForLine = (prefix: string, timeoutMs = 15_000): Promise<string> =>
    new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const timer = setInterval(() => {
        const line = stdout.split('\n').find((l) => l.startsWith(prefix));
        if (line) {
          clearInterval(timer);
          resolve(line);
          return;
        }
        if (Date.now() - startedAt > timeoutMs) {
          clearInterval(timer);
          reject(new Error(`等不到子进程输出「${prefix}」（stdout=${stdout} stderr=${stderr}）`));
        }
      }, 20);
    });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return { child, waitForLine, done };
}

/** 播种一个带 meta 的会话（让 listSessionMetas 能看到它，供启动让位候选） */
function plantSession(ws: string, sessionId: string, rounds: number): void {
  const store = new WorkspaceSessionStore(ws);
  store.load();
  store.updateSessionMeta(sessionId, {});
  for (let i = 0; i < rounds; i += 1) store.appendRoundId(sessionId, `${sessionId}-p${i}`);
}

describe('6.0.0 步 3 验收：每会话跨进程写锁', () => {
  /** 每个用例独立临时工作区（不同目录 ⇒ 不同锁名，测试互不干扰） */
  let ws: string;

  beforeEach(() => {
    ws = makeTempDir('memora-session-lock-');
    mkdirSync(memoraDir(ws), { recursive: true });
  });

  it('① 两进程同会话：第二者被拒，第一者仍能正常收尾', async () => {
    const holder = spawnLockChild(ws, 'holdwait', 's-one');
    await holder.waitForLine('LOCKED');
    const second = spawnLockChild(ws, 'try', 's-one');
    const acquiredLine = await second.waitForLine('ACQUIRED');
    expect(acquiredLine.split(' ')[1]).toBe('false');
    await second.done;
    // 断言完再放行持锁方：`hold` 的固定 1.5s 窗口在全量套件满载（147 文件并行）时
    // 会被 tsx 冷启吃掉 ⇒ 持锁方先退出把锁交出去、第二者误判为 acquired=true（假红）。
    // `holdwait` 用显式哨兵，正是为这种「第二个子进程冷启慢」的场景准备的。
    writeFileSync(join(ws, '.lock-release'), '', 'utf-8');
    // 第一写者不受影响：等它写完第二轮并正常退出
    const holderDone = await holder.done;
    expect(holderDone.code).toBe(0);
    expect(holderDone.stdout).toContain('DONE');
    // 两轮都在盘上（没有「第二窗口覆盖 → 丢轮」）
    const ids = readRoundIds(ws, 's-one');
    expect(ids.filter((id) => id.includes('hold-0'))).toHaveLength(1);
    expect(ids.filter((id) => id.includes('hold-1'))).toHaveLength(1);
  }, 20_000);

  it('② 强杀持锁进程：新进程拿锁耗时 ≤2s（零僵尸锁）', async () => {
    const holder = spawnLockChild(ws, 'kill', 's-kill');
    await holder.waitForLine('LOCKED');
    const pid = holder.child.pid;
    expect(pid).toBeTruthy();
    // 用户口径：`taskkill /F` 强杀（Windows）；非 Windows 用 SIGKILL 等价
    // `-pid` + detached：连 tsx 派生的孙 node 一起杀（只杀直接子进程时孙进程持 pipe，
    // `done` 永不 resolve）。Windows 对应加 `/T` 杀子树。
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' });
    } else {
      try {
        process.kill(-Number(pid), 'SIGKILL');
      } catch {
        // 组已不存在（进程先自行退出）：降级单杀，不留异常
        try {
          process.kill(Number(pid), 'SIGKILL');
        } catch {
          // 已退出
        }
      }
    }
    await holder.done;
    const retry = spawnLockChild(ws, 'try', 's-kill');
    const line = await retry.waitForLine('ACQUIRED', 10_000);
    const [acquired, elapsedRaw] = line.replace('ACQUIRED ', '').split(' ');
    expect(acquired).toBe('true');
    // 拿锁本身（进程内计时）必须 ≤2s：OS 关句柄即释放，不存在需要等心跳的租约
    expect(Number(elapsedRaw)).toBeLessThanOrEqual(2000);
    await retry.done;
  }, 20_000);

  it('③ 不同会话（含跨工作区同名会话）互不阻塞，20 轮零丢失', async () => {
    const wsOther = makeTempDir('memora-session-lock-other-');
    mkdirSync(memoraDir(wsOther), { recursive: true });
    const children = [
      spawnLockChild(ws, 'distinct', 's-a'),
      spawnLockChild(ws, 'distinct', 's-b'),
      // 同名会话、不同工作区：锁名必须含数据目录，否则这一路会被误挡
      spawnLockChild(wsOther, 'distinct', 's-a'),
    ];
    const results = await Promise.all(children.map(async (c) => c.done));
    for (const res of results) {
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('DONE');
    }
    expect(readRoundIds(ws, 's-a')).toHaveLength(20);
    expect(readRoundIds(ws, 's-b')).toHaveLength(20);
    expect(readRoundIds(wsOther, 's-a')).toHaveLength(20);
  }, 30_000);

  it('④ 追加不需要锁且不覆盖对方轮；整写仍 fail-closed；拿锁后重读读到对方刚写的轮', async () => {
    // 两个实例模拟两个进程：s2 先 load（内存里没有 s1 后来写的轮）
    const roundA = new WorkspaceSessionStore(ws);
    const roundB = new WorkspaceSessionStore(ws);
    roundA.load();
    roundB.load();
    roundA.enableCrossProcessLock();
    roundB.enableCrossProcessLock();

    expect(await roundA.acquireSessionLock('s-share')).toBe(true);
    roundA.appendRoundId('s-share', 's-share-a');
    // 未持锁的 s2 追加自己的轮：**合法且不覆盖**——journal 追加只写自己的行，
    // 不存在「读旧写新」即可安全；A 的轮必须原样在盘上（这是本形态的核心安全属性）
    roundB.appendRoundId('s-share', 's-share-x');
    expect(readRoundIds(ws, 's-share')).toEqual(['s-share-a', 's-share-x']);

    // 整写（会「删」的操作）仍是 fail-closed：未持锁不得覆盖已存在会话
    const roundC = new WorkspaceSessionStore(ws);
    roundC.load();
    roundC.enableCrossProcessLock();
    expect(() => roundC.truncateFrom('s', 'share', 's-share-a')).toThrow(/跨进程锁/);
    roundA.releaseSessionLock('s-share');

    expect(await roundB.acquireSessionLock('s-share')).toBe(true);
    // 拿锁后重读：被 s1 写过的轮必须已在内存里（与追加时自己的 x 合并，顺序按盘面）
    expect(roundB.getRoundIds('s-share')).toEqual(['s-share-a', 's-share-x']);
    roundB.appendRoundId('s-share', 's-share-b');
    roundB.releaseSessionLock('s-share');
    expect(readRoundIds(ws, 's-share')).toEqual(['s-share-a', 's-share-x', 's-share-b']);
  }, 15_000);

  it('⑤ 两窗口同时恢复到最后活跃会话：第二窗口让位而不是被挡死', async () => {
    const preferred = 's-preferred';
    const fallback = 's-fallback';
    plantSession(ws, preferred, 3);
    plantSession(ws, fallback, 1);
    // 首选 = lastActiveAt 最大者（与 getInitialSessionId 同口径）
    const store = new WorkspaceSessionStore(ws);
    store.load();
    store.setLastActiveSession(preferred);
    expect(store.getInitialSessionId()).toBe(preferred);

    // 窗口 A 先占住首选会话（模拟第一个窗口已打开）；显式释放信号避免固定睡眠被冷启抖动击穿
    const firstWindow = spawnLockChild(ws, 'holdwait', preferred);
    await firstWindow.waitForLine('LOCKED');
    // 窗口 B 按真实启动判据裁决：首选被占 ⇒ 让位到最近可用的非留存会话
    const secondWindow = spawnLockChild(ws, 'startup', fallback, preferred);
    const claimLine = await secondWindow.waitForLine('CLAIM');
    const [, claimedId, displaced] = claimLine.split(' ');
    expect(displaced).toBe('true');
    expect(claimedId).toBe(fallback);
    const secondDone = await secondWindow.done;
    expect(secondDone.code).toBe(0);
    // 第二窗口确实可用（在自己的会话里写成功）
    expect(readRoundIds(ws, fallback).some((id) => id.includes('claim'))).toBe(true);

    // 断言完再放行窗口 A（哨兵文件 = 唯一释放信号）
    writeFileSync(join(ws, '.lock-release'), '', 'utf8');
    const firstDone = await firstWindow.done;
    expect(firstDone.code).toBe(0);
    // 首选会话数据完好：3 个播种轮 + 2 个 hold 轮，一个不少
    const ids = readRoundIds(ws, preferred);
    for (let i = 0; i < 3; i += 1) expect(ids).toContain(`${preferred}-p${i}`);
    expect(ids.filter((id) => id.includes('hold-0'))).toHaveLength(1);
    expect(ids.filter((id) => id.includes('hold-1'))).toHaveLength(1);
  }, 30_000);

  it('⑥ 归档 meta 短锁补写：对方持锁写轮次时绝不缩短 roundIds', async () => {
    const sessionId = 's-archive';
    plantSession(ws, sessionId, 2); // 盘上已有 2 轮

    // 两个实例模拟两窗口：B 持锁追加轮次；A 是离场归档（只走短锁，不持长锁）
    const writer = new WorkspaceSessionStore(ws);
    const archiver = new WorkspaceSessionStore(ws);
    writer.load();
    archiver.load();
    writer.enableCrossProcessLock();
    archiver.enableCrossProcessLock();

    await writer.acquireSessionLock(sessionId);
    writer.appendRoundId(sessionId, `${sessionId}-w0`); // 持锁写第 3 轮
    // A 不持锁写 meta ⇒ 延后短锁补写；此刻 B 持锁 ⇒ 补写必须整体放弃，不得无锁整写
    archiver.updateSessionMeta(sessionId, { summary: '归档摘要' });
    await archiver.waitForPendingMetaWrites();
    const during = JSON.parse(readFileSync(sessionFile(ws, sessionId), 'utf8')) as {
      roundIds?: string[];
      meta?: { summary?: string };
    };
    // 形态变更后 JSON 不再承载 roundIds（真相在 journal；仍留在 JSON 就是第二真相源）
    expect(during.roundIds).toBeUndefined();
    expect(readRoundIds(ws, sessionId)).toHaveLength(3); // 新轮没被旧快照缩短
    expect(during.meta?.summary).toBeUndefined(); // 也没抢写（内容归持锁方）

    // B 释放后重试：拿到短锁 ⇒ 重读 3 轮 + 合并 meta ⇒ 持锁整写，轮次与摘要都在
    writer.releaseSessionLock(sessionId);
    archiver.updateSessionMeta(sessionId, { summary: '归档摘要' });
    await archiver.waitForPendingMetaWrites();
    const after = JSON.parse(readFileSync(sessionFile(ws, sessionId), 'utf8')) as {
      roundIds?: string[];
      meta?: { summary?: string };
    };
    expect(readRoundIds(ws, sessionId)).toEqual([
      `${sessionId}-p0`,
      `${sessionId}-p1`,
      `${sessionId}-w0`,
    ]);
    expect(after.meta?.summary).toBe('归档摘要');
  }, 20_000);

  it('生产装配守卫：extension.ts 必须启用跨进程锁', () => {
    const source = readFileSync(join(HOST_ROOT, 'src', 'extension', 'extension.ts'), 'utf8');
    // 漏调 = 生产退化为「静默覆盖」，本步所有验收都失去意义——用静态守卫把装配点钉死
    expect(source).toMatch(/sessionStore\.enableCrossProcessLock\(\);/);
  });
});

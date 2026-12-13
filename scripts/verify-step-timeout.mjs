#!/usr/bin/env node
/**
 * 步骤超时自检（门禁 fast 档步骤 `step-timeout:verify` 的执行体）
 *
 * 为什么要有它（`GATE-STEP-TIMEOUT-NO-SETTLE-1`，2026-12-13 实锤）：
 *   旧实现里超时只是**信号**：`local-ci` 的 `runStep` 只在 `close` / `error` 上 `resolve`，
 *   超时处理器只 `taskkill /T /F` 杀树、往输出塞一行提示，**从不结算**。于是只要
 *   `close` 不到来，该步就永挂 ⇒ 门禁永不退出 ⇒ 锁心跳（30s 一次）照刷 ⇒ 锁永不过期
 *   ⇒ 之后所有门禁与 `npm test` 被永久拒绝，而拒绝文案还写着「正在运行」。
 *   现场：`pid 23448` 挂死 133 分钟、累计 CPU 1.28s、全进程树零后代、15 分钟步骤超时
 *   早已过去——心跳僵尸。
 *
 * 四条矩阵（钉的是「结算」，不是「杀树」——旧实现也杀树，一样挂死）：
 *   ① 子进程不退 ⇒ 超时到点必须**自己结算**（`timedOut:true`），且必须真被杀掉；
 *   ② 子进程正常退出 ⇒ **不得**误判超时（退出码原样透传）；
 *   ③ 子进程已退出、`close` 却不到 ⇒ 仍必须在排空窗口内结算并标记 `pipeStuck`；
 *      且**超时已响**时后续事件不得把 `timedOut` 抹掉（首版实现真踩了这一条）。
 *   ④ 只有 `error` 没有 `exit` ⇒ 也必须结算（起不来不是挂住）。
 *
 * 覆盖边界（**如实声明，不冒充**）：
 *   ③④ 在**事件层**复现（桩只发指定事件），不是真进程复现。原因：本机无法构造
 *   「子进程退出而管道仍被后代握着」——实测直接父进程退出时 Windows 会带走其子孙
 *   （实验：孙进程 pid 33664 随父退出即亡），故拿不到那个 OS 状态。生产上的真实触发
 *   是被重生父的孙进程握着管道（见台账 `GATE-STEP-TIMEOUT-NO-SETTLE-1` 的进程验尸），
 *   事件序列与此处注入的一致。①② 是真进程。
 *   本脚本只证明**包装层永不空等**，不证明「vitest 不会挂」——挂住的根因可以是被测代码
 *   或环境，本脚本管的是「挂住不许变成永久占锁」。
 */

import { spawn, spawnSync } from 'node:child_process';
import { waitForChild } from './lib/stepTimeout.mjs';

let failed = 0;

/**
 * 记录一条断言结果
 *
 * @param {string} name 用例名
 * @param {boolean} pass 是否通过
 * @param {string} detail 失败时展示的实测值
 * @returns {void}
 */
function check(name, pass, detail) {
  if (pass) {
    console.log(`[step-timeout:verify] ✅ ${name}`);
    return;
  }
  failed += 1;
  console.error(`[step-timeout:verify] ❌ ${name} —— ${detail}`);
}

/**
 * 探活 pid（跨平台；EPERM 视为活着，与 gateLock 同口径）
 *
 * @param {number|undefined} pid 目标进程
 * @returns {boolean} true = 仍存在
 */
function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * 给等待加**自检自身的**死线：被检实现若「不结算」，这里必须能红而不是陪它一起挂
 *
 * 刻意为之：变异「超时只杀树不结算」若没有本死线，自检会一起挂死，变异验证就退化成
 * 「卡住」而不是「变红」——那等于没有断言。
 *
 * @param {Promise<unknown>} p 被等待的 promise
 * @param {number} ms 死线毫秒数
 * @returns {Promise<{value?:unknown,deadlineHit:boolean}>} 结果
 */
async function withDeadline(p, ms) {
  /** @type {NodeJS.Timeout|null} */
  let timer = null;
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ deadlineHit: true }), ms);
  });
  const value = p.then((v) => ({ value: v, deadlineHit: false }));
  const r = await Promise.race([value, guard]);
  if (timer !== null) clearTimeout(timer);
  return r;
}

/**
 * 杀一棵树（清理用；Windows 用 taskkill /T，POSIX 打进程组）
 *
 * @param {number|undefined} pid 目标 pid
 * @returns {void}
 */
function killPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 已退出
    }
  }
}

/**
 * 事件层桩子进程：只用来注入**指定的事件序列**（不启动真进程）
 *
 * 只为构造「真进程构造不出来的事件顺序」（见文件头「覆盖边界」）。
 *
 * @returns {{pid:number,on:(ev:string,fn:(...a:unknown[])=>void)=>void,emit:(ev:string,...a:unknown[])=>void,kill:()=>boolean}} 桩
 */
function makeStubChild() {
  /** @type {Map<string,((...a:unknown[])=>void)[]>} */
  const handlers = new Map();
  return {
    pid: 999_999,
    on(ev, fn) {
      const list = handlers.get(ev) ?? [];
      list.push(fn);
      handlers.set(ev, list);
    },
    emit(ev, ...args) {
      for (const fn of handlers.get(ev) ?? []) fn(...args);
    },
    kill() {
      return true;
    },
  };
}

/** 待清理的真进程（异常路径也不留垃圾） */
const spawned = [];

// ── 用例 ①：子进程不退 ⇒ 超时必结算 + 必杀树（真进程）
{
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  spawned.push(child.pid);
  /** @type {string[]} */
  const notes = [];
  const t0 = Date.now();
  const r = await withDeadline(
    // `drainMs` 刻意放大到 60s：否则「杀树 → 子进程退出 → exit 排空窗口」会替超时把账结了，
    // 用例就测不出「超时路径自己不结算」（首版实测：M-a 变异仍然全绿）。排空窗口一放大，
    // 唯一能结算的路径就只剩「超时自己 resolve」这条。
    waitForChild(child, {
      timeoutMs: 700,
      graceMs: 400,
      drainMs: 60_000,
      onTimeout: () => notes.push('超时'),
    }),
    8_000,
  );
  const elapsed = Date.now() - t0;
  const outcome = /** @type {{timedOut?:boolean}} */ (r.value ?? {});

  check(
    '①-a 超时到点自己结算（不等 close）',
    !r.deadlineHit && outcome.timedOut === true,
    `deadlineHit=${r.deadlineHit} outcome=${JSON.stringify(r.value)} 用时=${elapsed}ms`,
  );
  check(
    '①-b 结算发生在「超时 + 宽限」之后不久（没有陪子进程一起挂）',
    !r.deadlineHit && elapsed >= 700 && elapsed < 5_000,
    `用时=${elapsed}ms（期望 700ms~5000ms）`,
  );
  check(
    '①-c onTimeout 被调用一次（调用方才有机会如实说明）',
    notes.length === 1,
    `notes=${notes.length}`,
  );

  // 杀树是异步完成的（taskkill 是独立进程），给一个短重试窗口再断言
  let dead = false;
  for (let i = 0; i < 20 && !dead; i++) {
    if (!isAlive(child.pid)) {
      dead = true;
      break;
    }
    await new Promise((res) => setTimeout(res, 100));
  }
  check('①-d 超时同时真的杀了子进程（不是只结算）', dead, `pid=${child.pid} 仍存活`);
}

// ── 用例 ①′：连「杀」都杀不掉（既无 exit、也无 close）⇒ 只有超时结算能救场
//
// 为什么真进程测不出这一条：杀树**本身会带来** `exit` / `close`——超时路径即使不结算，
// 也会被「杀 → 退出 → 排空窗口」的路径替它结账（变异 M-a 实测仍然全绿，就是这个原因）。
// 真实世界里杀不掉的情形是存在的：`taskkill` 无权限、进程处于不可终止状态、或锁主是别的
// 用户跑的。故这条用桩把「杀不动、也不退出」单独封住，让「超时自己 resolve」成为唯一出路。
{
  const stub = makeStubChild();
  const t0 = Date.now();
  const p = waitForChild(stub, { timeoutMs: 300, graceMs: 200 });
  const r = await withDeadline(p, 5_000);
  const elapsed = Date.now() - t0;
  const outcome = /** @type {{code?:number|null,timedOut?:boolean}} */ (r.value ?? {});

  check(
    '①′-a 杀不动且不退出 ⇒ 超时仍必须结算',
    !r.deadlineHit && outcome.timedOut === true,
    `deadlineHit=${r.deadlineHit} outcome=${JSON.stringify(r.value)} 用时=${elapsed}ms`,
  );
  check(
    '①′-b 结算发生在超时 + 宽限附近（300+200ms，未陪挂）',
    !r.deadlineHit && elapsed >= 450 && elapsed < 3_000,
    `用时=${elapsed}ms`,
  );
}

// ── 用例 ②：正常退出 ⇒ 不得误判超时，退出码原样透传（真进程）
{
  const child = spawn(process.execPath, ['-e', 'process.exit(7)'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  spawned.push(child.pid);
  const r = await withDeadline(waitForChild(child, { timeoutMs: 10_000 }), 8_000);
  const outcome = /** @type {{code?:number|null,timedOut?:boolean}} */ (r.value ?? {});

  check(
    '②-a 正常退出不被误判为超时',
    !r.deadlineHit && outcome.timedOut === false,
    `deadlineHit=${r.deadlineHit} outcome=${JSON.stringify(r.value)}`,
  );
  check(
    '②-b 退出码原样透传（exit 7）',
    !r.deadlineHit && outcome.code === 7,
    `code=${String(outcome.code)}（期望 7）`,
  );
  check(
    '②-c 正常退出不带 pipeStuck（不把正常收尾说成管道卡住）',
    !r.deadlineHit && outcome.pipeStuck === undefined,
    `pipeStuck=${String(outcome.pipeStuck)}`,
  );
}

// ── 用例 ③：exit 先到、close 不到 ⇒ 仍须结算并标记（事件层复现，见文件头覆盖边界）
{
  const stub = makeStubChild();
  const p = waitForChild(stub, { timeoutMs: 20_000, drainMs: 200 });
  const t0 = Date.now();
  // 先发事件、再 await：顺序颠倒就成了「等一个永不发生的事件」，测的是自检自己
  stub.emit('exit', 0, null);
  const settled = await withDeadline(p, 5_000);
  const elapsed = Date.now() - t0;
  const outcome = /** @type {{code?:number|null,timedOut?:boolean,pipeStuck?:boolean}} */ (
    settled.value ?? {}
  );

  check(
    '③-a 只发 exit、永不发 close ⇒ 仍在排空窗口后结算',
    !settled.deadlineHit && outcome.timedOut === false && outcome.code === 0,
    `deadlineHit=${settled.deadlineHit} outcome=${JSON.stringify(settled.value)} 用时=${elapsed}ms`,
  );
  check(
    '③-b 如实标记 pipeStuck（不把「管道卡住」说成正常收尾）',
    !settled.deadlineHit && outcome.pipeStuck === true,
    `pipeStuck=${String(outcome.pipeStuck)}`,
  );
}

// ── 用例 ③′：超时已响之后再到的 close 不得把 timedOut 抹掉（首版实现的真伤）
{
  const stub = makeStubChild();
  const p = waitForChild(stub, { timeoutMs: 300, graceMs: 200, drainMs: 50 });
  // 超时到点 → 杀树 → 子进程随之「正常退出」，close 在宽限内到达
  setTimeout(() => stub.emit('exit', 1, null), 350);
  setTimeout(() => stub.emit('close', 1, null), 380);
  const r = await withDeadline(p, 5_000);
  const outcome = /** @type {{code?:number|null,timedOut?:boolean}} */ (r.value ?? {});

  check(
    '③′-a 超时已响后 close 到达 ⇒ timedOut 仍为 true（不伪装成普通失败）',
    !r.deadlineHit && outcome.timedOut === true,
    `deadlineHit=${r.deadlineHit} outcome=${JSON.stringify(r.value)}`,
  );
}

// ── 用例 ④：只有 error 没有 exit / close ⇒ 也必须结算（起不来不是挂住）
{
  const stub = makeStubChild();
  const p = waitForChild(stub, { timeoutMs: 20_000 });
  stub.emit('error', new Error('spawn ENOENT'));
  const r = await withDeadline(p, 5_000);
  const outcome = /** @type {{code?:number|null,timedOut?:boolean}} */ (r.value ?? {});

  check(
    '④-a error 单独到达也必须结算',
    !r.deadlineHit && outcome.timedOut === false && outcome.code === -1,
    `deadlineHit=${r.deadlineHit} outcome=${JSON.stringify(r.value)}`,
  );
}

// ── 收尾：不留活进程
for (const pid of spawned) killPidTree(pid);

if (failed > 0) {
  console.error(
    `[step-timeout:verify] ❌ ${failed} 条失败——「超时必须自己结算」已被改坏，` +
      '门禁可再次挂死并把锁续命成永久占用，先修再跑门禁',
  );
  process.exit(1);
}
console.log(
  '[step-timeout:verify] ✅ 全部通过（超时必结算且必杀树 / 正常退出不误判 / ' +
    'exit 先到也结算 / 超时标记不被后续事件抹掉 / error 也结算）',
);

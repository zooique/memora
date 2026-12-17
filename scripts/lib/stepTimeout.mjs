/**
 * 步骤超时的**唯一实现处** —— 门禁（`local-ci`）与全量测试入口（`test-run`）共用
 *
 * 为什么要有这个文件（`GATE-STEP-TIMEOUT-NO-SETTLE-1`，2026-12-13 实锤）：
 *   旧实现里超时是**信号**而不是**结算事件**——`local-ci` 的 `runStep` 只在子进程
 *   `close` / `error` 两个事件上 `resolve`，超时处理器只做两件事：`taskkill /T /F` 杀树、
 *   往输出里塞一行提示，**从不结算 Promise**。于是出现一种必然状态：
 *
 *     子进程死了 / 或子进程退出但管道未关 ⇒ `close` 永不到来 ⇒ 该步 Promise 永挂
 *     ⇒ 门禁进程永不退出 ⇒ 锁心跳（30s 一次）照刷 ⇒ 锁永不过期
 *     ⇒ 之后所有门禁与 `npm test` 被**永久**拒绝，且拒绝文案显示「正在运行」。
 *
 *   现场读数（2026-12-13 19:23 起的 `pid 23448`）：挂死 133 分钟、累计 CPU 1.28s、
 *   全进程树扫描**零后代**、心跳仍新鲜；15 分钟步骤超时早已过去而进程仍活着。
 *   这就是「心跳僵尸」：锁仍然诚实地回答「进程活着」，但没人问「它在干活吗」。
 *
 * 修法判据（**只此一处**，两个入口共用，禁止各自拼一份）：
 *   1. 超时是**结算事件**：到点必须自己 `resolve`，结算权不得交给可能永不到来的事件。
 *   2. 杀树只是副作用，不是修法本身（旧实现已经杀了树，一样挂死）。
 *   3. `exit` 先到而 `close` 不到 ⇒ 也要结算（给一个短的排空窗口，收下最后一段输出）。
 *      Windows 下「孙进程被重生父」正是这种形状：它握着管道，却已不在 `taskkill /T` 的树里。
 *   4. 超时**不得**被记成绿，也不得被记成用例红——它是「没跑完」，由调用方如实标注。
 *
 * 阈值取值（用实测说话，不是拍的）：
 *   2026-12-13 本机门禁日志单步最坏 `host:test` 272s、`kernel:test` 151s、`kernel:coverage` 29s，
 *   当时定 15 分钟 = 3.3 倍余量。
 *   2026-12-17 实测推翻了这个基线：同机 pre-push full 档里 `host:test` 跑 896s（exit=0，刚好贴线），
 *   紧接着复跑在同一台机上 >900s 未跑完被强杀。逐文件核对后确认**不是用例变慢**——单文件
 *   内部用例仍是几十毫秒级；涨的是每文件启动/收集开销（84 个文件的用例时间合计仅 237s，
 *   其余近 660s 花在逐文件装载上，未改动过的文件同样是 8s 级）。
 *   ⇒ 阈值改为 20 分钟（约 1.3 倍余量）。**这是容量调整，不是「红转绿」**：超时文案仍要求
 *   「先查它卡在哪个文件」，下次再贴线必须去削逐文件开销（复用 worker / 收窄导入面），
 *   不许再把阈值往上抬。
 */

import { spawnSync } from 'node:child_process';

/**
 * 环境覆盖名 —— **仅供自检脚本**（`scripts/verify-step-timeout.mjs`）把阈值压到毫秒级
 *
 * 先例：`gateLock.lockDir()` 的 `MEMORA_GATE_LOCK_DIR`。生产路径不得依赖它；
 * 非法值（非数字 / ≤0）一律退回默认值，绝不因为环境变量写错而把门禁超时变成 0。
 */
export const STEP_TIMEOUT_ENV = 'MEMORA_GATE_STEP_TIMEOUT_MS';

/** 默认单步上限：20 分钟（依据见文件头「阈值取值」，2026-12-17 按实测改） */
export const DEFAULT_STEP_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * `exit` 已到、`close` 未到时的排空窗口
 *
 * 取 1.5s：正常退出时 `close` 通常在 `exit` 后几十毫秒内到，1.5s 足够收下管道里剩余输出；
 * 而在「孙进程握着管道」的病态下，等下去没有终点（实测那个孙进程活了 2 小时+），
 * 故只等一个窗口就按已到手的退出码结算，并标记 `pipeStuck` 让调用方如实说明。
 */
export const EXIT_DRAIN_MS = 1_500;

/** 超时杀树后，等管道收尾的最长时间（到点无论如何结算） */
export const KILL_GRACE_MS = 3_000;

/** 生效的单步上限（env 覆盖经校验，非法值退回默认） */
export const STEP_TIMEOUT_MS = (() => {
  const raw = process.env[STEP_TIMEOUT_ENV];
  if (raw === undefined || raw.trim() === '') return DEFAULT_STEP_TIMEOUT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_STEP_TIMEOUT_MS;
})();

/**
 * 杀**整棵进程树**，而非只杀 shell。
 *
 * 为什么不能只 `child.kill()`：`local-ci` 以 `shell: true` 启动，`child.pid` 是 shell 的 pid；
 * shell 被杀后，它拉起的 `npm` / `vitest` **孙进程仍活着**（孤儿/僵尸，继续吃 CPU 与端口）。
 * 平台分派：
 *   - Windows：`taskkill /PID <pid> /T /F`（/T 杀树、/F 强制）
 *   - POSIX：spawn 时 `detached: true` 建立独立进程组，再 `process.kill(-pid)` 打整组
 *
 * ⚠️ 覆盖面（如实声明，不外推）：`/T` 按 ParentProcessId 走树，**够不到已被重生父的孙进程**
 * ——那种残留杀不到，只能靠调用方如实告警（见 `waitForChild` 的超时提示）。
 *
 * @param {{pid?:number,kill?:(signal?:string)=>boolean}} child 子进程句柄
 * @returns {void}
 */
export function killTree(child) {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // 进程组已消失（子进程先退）——退化为杀 shell 本身
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // 已退出
  }
}

/**
 * 等待子进程结束，**保证结算**（这是本文件的全部理由）
 *
 * 三条结算路径，任一先到即结算（`settled` 闸门保证只结算一次）：
 *   ① `close` —— 正常路径（stdio 已关闭）；
 *   ② `exit` + 排空窗口 —— 子进程已退出但管道没关（孙进程被重生父后仍持有管道）；
 *   ③ 超时 + 杀树 + 宽限 —— 子进程根本不退。
 *
 * 返回的 `timedOut` / `pipeStuck` 是**如实归因**用的：调用方必须把它们说出来，
 * 不许把「没跑完」写成 PASS，也不许把「超时」写成「用例红」。
 *
 * @param {import('node:child_process').ChildProcess} child 已 spawn 的子进程
 * @param {{timeoutMs?:number,graceMs?:number,drainMs?:number,onTimeout?:() => void}} [opts] 参数
 * @returns {Promise<{code:number|null,signal:string|null,timedOut:boolean,pipeStuck?:boolean,error?:Error}>} 结算结果
 */
export function waitForChild(child, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? STEP_TIMEOUT_MS;
  const graceMs = opts.graceMs ?? KILL_GRACE_MS;
  const drainMs = opts.drainMs ?? EXIT_DRAIN_MS;

  return new Promise((resolve) => {
    /** @type {{code:number|null,signal:string|null}|null} */
    let exitInfo = null;
    let settled = false;
    /**
     * 超时是否已经响过
     *
     * 必须记这个状态：超时路径会**主动杀树**，而杀完之后子进程通常会立刻退出 ⇒
     * `close` / `exit` 随之到达。若此时仍按「正常结束」结算，超时就会被伪装成
     * 「正常退出，退出码 1」——`timedOut` 丢掉，调用方于是把「没跑完」读成「用例红」。
     * 自检用例 ①-a 正是钉这一点（首版实现真的踩了）。
     */
    let timeoutFired = false;
    /** @type {NodeJS.Timeout|null} */
    let timeoutTimer = null;
    /** @type {NodeJS.Timeout|null} */
    let drainTimer = null;
    /** @type {NodeJS.Timeout|null} */
    let graceTimer = null;

    /** @param {{code:number|null,signal:string|null,timedOut:boolean,pipeStuck?:boolean,error?:Error}} payload 结算载荷 */
    const settle = (payload) => {
      if (settled) return;
      settled = true;
      for (const t of [timeoutTimer, drainTimer, graceTimer]) if (t !== null) clearTimeout(t);
      resolve(payload);
    };

    // 超时已响：后面到的事件只能提供退出码，**不能**把 timedOut 抹掉
    child.on('close', (code, signal) =>
      settle({ code, signal: signal ?? null, timedOut: timeoutFired }),
    );

    child.on('error', (err) =>
      settle({
        code: -1,
        signal: null,
        timedOut: timeoutFired,
        error: /** @type {Error} */ (err),
      }),
    );

    // ② 退出但管道未关：给一个排空窗口；到点仍无 `close` 就按已到手的退出码结算并如实标记
    child.on('exit', (code, signal) => {
      exitInfo = { code, signal: signal ?? null };
      drainTimer = setTimeout(() => {
        settle({ ...exitInfo, timedOut: timeoutFired, pipeStuck: timeoutFired ? undefined : true });
      }, drainMs);
    });

    // ③ 根本不退：杀树只是副作用，**结算**才是修法本体
    timeoutTimer = setTimeout(() => {
      timeoutFired = true;
      killTree(child);
      opts.onTimeout?.();
      graceTimer = setTimeout(() => {
        settle({ code: null, signal: 'SIGKILL', timedOut: true });
      }, graceMs);
    }, timeoutMs);
  });
}

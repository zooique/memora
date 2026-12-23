/**
 * environmentProvider 测试 — VS Code 宿主环境提供者（命令执行能力方案 §10.4-②）
 *
 * 覆盖：
 *   - getEnvironment 同步返回 OS/shell 基础快照（探测未完成也非 null）
 *   - 异步探测完成后 runtimes 含 node（测试进程本身即 node，必可探测成功）
 *   - python 探测失败不阻断（宁缺勿假：探测不到的运行时不上报，快照仍可用）
 * 用 node 环境执行（探测真实 spawn node --version，CI 可跑）。
 */
import { describe, it, expect, vi } from 'vitest';
import { resolveShellCommand } from '@zooique/memora';
import { createVscodeEnvironmentProvider } from '../environmentProvider.js';

describe('environmentProvider（§10.4-② 宿主环境快照）', () => {
  // 探测超时上限 5s，等待窗口略放余量
  const PROBE_WAIT_MS = 8_000;

  // 内核 shell 派发真源（resolveShellCommand）：判据经**调用**得到，不读源码文本
  // 宿主 shell 字段现经内核公开导出直接派生（单一真源无镜像）；本守卫仍保留：
  // ① 锁「宿主真的在消费内核函数」（改回手写三元且写错即红）；② 锁内核映射形态未漂移。

  it('getEnvironment 同步返回非 null 快照（OS/shell 基础字段先落）', () => {
    const provider = createVscodeEnvironmentProvider();
    const env = provider.getEnvironment();
    expect(env).not.toBeNull();
    // OS = 平台 + 内核版本（形如 "win32 10.0.22631"）；平台与测试进程一致（零解释转发）
    expect(env!.os).toContain(process.platform);
    // shell 恒可得（本会话执行器实际派发的 shell，见下条镜像守卫）
    expect(env!.shell).toBeTruthy();
  });

  it('shell 字段与内核 resolveShellCommand 派发形态同源一致（2026-10-03 审查 P0 守卫）', () => {
    // 谎报后果：shell 字段唯一用途是「供模型避坑」，报集成终端的 shell 而非实际派发 shell
    // ⇒ 模型按 PowerShell 语法写命令却由 cmd 执行，每次必败（本仓真实发生过的伤）。
    //
    // 判据取自内核**行为**（调用公开导出、显式传平台），不读内核源码文本：
    // 读文本 ＝ 拿实现的写法当第二份判据——内核改了写法而映射没变，本测试跟着红；
    // 内核映射真漂移了，文本正则却可能照样匹配上（「因错误的原因通过」）。
    // 旧实现（读 skillScriptRunner.ts + 正则提 shell 名）已在 2026-12-23 质量审查中撤除。
    const win32Command = resolveShellCommand('echo 1', 'win32').command;
    const posixCommand = resolveShellCommand('echo 1', 'darwin').command;

    const env = createVscodeEnvironmentProvider().getEnvironment()!;
    // 宿主上报值必须等于内核实际派发值（本平台）
    expect(env.shell).toBe(process.platform === 'win32' ? win32Command : posixCommand);
    // 点名守卫：Windows 上尤其要防「PowerShell 回归」——这正是本条守卫点名的具体伤
    if (process.platform === 'win32') {
      expect(env.shell).not.toBe('PowerShell');
      expect(env.shell).toBe(win32Command);
    }
  });

  it('异步探测完成后快照含 node 运行时（python 失败不阻断）', async () => {
    const provider = createVscodeEnvironmentProvider();
    // 等待异步探测落快照（node 探测在测试进程内必成功；python 视宿主机而定）
    await vi.waitFor(
      () => {
        expect(provider.getEnvironment()!.runtimes).toBeDefined();
      },
      { timeout: PROBE_WAIT_MS },
    );
    const runtimes = provider.getEnvironment()!.runtimes!;
    // node 必在清单（跑测试的即 node 运行时）；python 仅在探测成功时出现——不硬断言
    expect(runtimes.some((r) => r.startsWith('node '))).toBe(true);
  });

  it('探测成功后 OS/shell 基础字段不被覆盖（合并而非替换）', async () => {
    const provider = createVscodeEnvironmentProvider();
    await vi.waitFor(
      () => {
        expect(provider.getEnvironment()!.runtimes).toBeDefined();
      },
      { timeout: PROBE_WAIT_MS },
    );
    const env = provider.getEnvironment()!;
    expect(env.os).toContain(process.platform);
    expect(env.shell).toBeTruthy();
  });

  it('回答语言指令随快照上报：zh-cn 中文锚点，其余 / 缺省英文软默认', () => {
    expect(
      createVscodeEnvironmentProvider({ answerLanguage: { display: 'zh-cn' } }).getEnvironment()!
        .responseLanguageDirective,
    ).toContain('简体中文');
    expect(
      createVscodeEnvironmentProvider({ answerLanguage: { display: 'ja' } }).getEnvironment()!
        .responseLanguageDirective,
    ).toContain('Respond in English');
    // 语言真源取不到 = 无对应语言，走兜底而不是抛错 / 静默空块
    expect(createVscodeEnvironmentProvider().getEnvironment()!.responseLanguageDirective).toContain(
      'Respond in English',
    );
  });

  it('异步探测合并后回答语言指令不丢（含 runtimes 的快照仍带指令）', async () => {
    const provider = createVscodeEnvironmentProvider({ answerLanguage: { display: 'zh-cn' } });
    await vi.waitFor(
      () => {
        expect(provider.getEnvironment()!.runtimes).toBeDefined();
      },
      { timeout: PROBE_WAIT_MS },
    );
    expect(provider.getEnvironment()!.responseLanguageDirective).toContain('简体中文');
  });

  it('用户改设置后下一次取快照即生效（指令现算，不缓存进快照）', () => {
    let override = '';
    const provider = createVscodeEnvironmentProvider({
      answerLanguage: { display: 'zh-cn', readOverride: () => override },
    });
    expect(provider.getEnvironment()!.responseLanguageDirective).toContain('简体中文');
    override = '日语';
    expect(provider.getEnvironment()!.responseLanguageDirective).toContain('日语');
    override = '';
    expect(provider.getEnvironment()!.responseLanguageDirective).toContain('简体中文');
  });
});

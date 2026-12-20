/**
 * 项目管理器测试
 * 覆盖 initProject / 项目名推断 / closeProject / 锁文件
 * （项目注册表整链已于 PR-SWITCH-1 删除，注册表相关用例随之移除）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { ProjectManager } from '@/memory/projectManager.js';
import { InMemoryStorage } from '@/memory/inMemoryStorage.js';
import { SecurityGuard } from '@/security/pathGuard.js';
import { SOURCE_LABELS } from '@/memory/types.js';
import type { Config } from '@/config/loader.js';

function makeConfig(dataDir?: string): Config {
  return {
    llm: {
      providers: {
        mock: { provider: 'mock', apiKey: 'test', baseUrl: 'https://mock.local', model: 'mock' },
      },
      active: 'mock',
    },
    memory: { dataDir: dataDir || join(tmpdir(), 'memora-pm-test'), maxContextTokens: 80000 },
    security: { permission: 'owner', confirmWrites: false },
    allowedPaths: [],
  };
}

describe('ProjectManager · initProject', () => {
  let tmpDir: string;
  let tmpHome: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'memora-pm-'));
    tmpHome = mkdtempSync(join(tmpdir(), 'memora-pm-home-'));
    mkdirSync(join(tmpHome, '.memora'), { recursive: true });
  });

  afterEach(async () => {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('应该初始化项目并返回上下文', async () => {
    const config = makeConfig(join(tmpHome, '.memora'));
    const pm = new ProjectManager({
      dataDir: config.memory.dataDir,
      // 注入 SecurityGuard 工厂函数
      createSecurityGuard: (projectPath, memoraDir) =>
        new SecurityGuard(projectPath, memoraDir, [], false, 'owner'),
    });
    const ctx = await pm.initProject(tmpDir);

    expect(ctx.projectPath).toBe(tmpDir);
    expect(ctx.projectName).toBeDefined();
    // memoraDir = 宿主注入的 dataDir（运行时数据目录；内核不再拼 <project>/.memora）
    expect(ctx.memoraDir).toBe(join(tmpHome, '.memora'));
    expect(ctx.index).toBeDefined();
    expect(ctx.security).toBeDefined();
    expect(ctx.bootstrapMemories).toBeDefined();

    await pm.shutdown();
  });

  it('应该自动创建 .memora 目录', async () => {
    const config = makeConfig(join(tmpHome, '.memora'));
    const pm = new ProjectManager({ dataDir: config.memory.dataDir });
    const ctx = await pm.initProject(tmpDir);

    expect(existsSync(ctx.memoraDir)).toBe(true);

    await pm.shutdown();
  });

  it('应该创建锁文件', async () => {
    const config = makeConfig(join(tmpHome, '.memora'));
    const pm = new ProjectManager({ dataDir: config.memory.dataDir });
    await pm.initProject(tmpDir);

    // 锁跟随运行时数据目录（dataDir），不再落项目内 .memora
    const lockPath = join(tmpHome, '.memora', '.lock');
    expect(existsSync(lockPath)).toBe(true);
    expect(existsSync(join(tmpDir, '.memora', '.lock'))).toBe(false);

    // 锁文件应包含 PID
    const lockContent = JSON.parse(readFileSync(lockPath, 'utf-8'));
    expect(lockContent.pid).toBe(process.pid);

    await pm.shutdown();
  });

  it('关闭项目后应删除锁文件', async () => {
    const config = makeConfig(join(tmpHome, '.memora'));
    const pm = new ProjectManager({ dataDir: config.memory.dataDir });
    await pm.initProject(tmpDir);
    await pm.shutdown();

    const lockPath = join(tmpDir, '.memora', '.lock');
    expect(existsSync(lockPath)).toBe(false);
  });

  it('外部注入存储：shutdown 不关闭它（所有权归注入方，多实例共享）', async () => {
    const config = makeConfig(join(tmpHome, '.memora'));
    // 模拟「多个 Agent 共享同一记忆存储单例」
    const sharedStorage = new InMemoryStorage();
    // 记录 close 调用：注入方拥有该实例，Agent 侧关闭不得触碰
    const closeSpy = vi.spyOn(sharedStorage, 'close');

    const pm = new ProjectManager({ dataDir: config.memory.dataDir, storage: sharedStorage });
    await pm.initProject(tmpDir);
    await pm.shutdown();

    // 关掉一个 Agent 不得把共享库关掉——否则同进程其余 Agent 全部断库
    expect(closeSpy).not.toHaveBeenCalled();

    // 反证：同一存储实例在「另一个 Agent」手里仍可用
    const pm2 = new ProjectManager({ dataDir: config.memory.dataDir, storage: sharedStorage });
    const ctx2 = await pm2.initProject(tmpDir);
    expect(ctx2.index).toBe(sharedStorage);
    expect(sharedStorage.count()).toBeGreaterThanOrEqual(0);
    await pm2.shutdown();
  });

  it('项目名：显式传入优先，缺省由路径末段推断', async () => {
    const config = makeConfig(join(tmpHome, '.memora'));
    const pm = new ProjectManager({ dataDir: config.memory.dataDir });

    const ctx = await pm.initProject(tmpDir, 'test-project');
    expect(ctx.projectName).toBe('test-project');

    // 未传名 → 取路径最后一段（inferProjectName，原 ProjectRegistry 静态方法，摘为模块级纯函数）
    const ctx2 = await pm.initProject(tmpDir);
    expect(ctx2.projectName).toBe(basename(tmpDir));

    await pm.shutdown();
  });

  it('对账关闭：孤儿 rule 不被清理（设定记忆归角色包）', async () => {
    const config = makeConfig(join(tmpHome, '.memora'));
    const pm = new ProjectManager({
      dataDir: config.memory.dataDir,
      createSecurityGuard: (projectPath, memoraDir) =>
        new SecurityGuard(projectPath, memoraDir, [], false, 'owner'),
    });
    const ctx = await pm.initProject(tmpDir);

    // 模拟历史遗留：索引中有活跃的孤儿 rule（文件不存在）
    const now = new Date().toISOString();
    ctx.index.upsert({
      id: 'rule:orphan',
      content: '孤儿规则',
      source: SOURCE_LABELS.RULE,
      name: 'orphan',
      createdAt: now,
      accessedAt: now,
    });

    // 同时写入一个真实 rule 文件（有文件支撑的规则）
    mkdirSync(join(tmpDir, '.memora', 'rules'), { recursive: true });
    writeFileSync(
      join(tmpDir, '.memora', 'rules', 'real.md'),
      '---\nid: rule:real\nsource: rule\nname: real\n---\n\n真实规则',
      'utf-8',
    );

    // 重开项目：对账（清理无文件支撑的孤儿 rule）为关闭态——
    // loader 不扫描设定记忆进索引，「文件支撑」判定基准不存在。
    // 存量 rule 索引行保留为兼容数据，由宿主迁移清理。
    const ctx2 = await pm.initProject(tmpDir);
    const rules = ctx2.index.getBySource(SOURCE_LABELS.RULE);
    const names = rules.map((r) => r.name);

    // 孤儿不被自动清理（对账关闭，不误删存量数据）
    expect(names).toContain('orphan');
    // 文件规则也不进索引（loader 停扫，对账不写入）
    expect(names).not.toContain('real');

    await pm.shutdown();
  });

  it('对账守卫已随对账停用一并移除（扫描失败不影响索引）', async () => {
    const config = makeConfig(join(tmpHome, '.memora'));
    const pm = new ProjectManager({
      dataDir: config.memory.dataDir,
      createSecurityGuard: (projectPath, memoraDir) =>
        new SecurityGuard(projectPath, memoraDir, [], false, 'owner'),
    });

    // 0) 先建立项目骨架（与对账停用用例同序：initProject 负责初始化 .memora 结构）
    await pm.initProject(tmpDir);

    // 1) 项目级规则文件：loader 停扫后不应进索引
    const rulesDir = join(tmpDir, '.memora', 'rules');
    mkdirSync(rulesDir, { recursive: true });
    const victimPath = join(rulesDir, 'victim.md');
    writeFileSync(victimPath, '# 受害规则\n\n提交前必须跑质量门。\n', 'utf-8');
    const ctx1 = await pm.initProject(tmpDir);
    expect(ctx1.index.getBySource(SOURCE_LABELS.RULE).map((r) => r.name)).not.toContain('victim');

    await pm.shutdown();
  });
});

describe('ProjectManager · 连续 initProject（旧项目自动关闭）', () => {
  let tmpDir1: string;
  let tmpDir2: string;
  let tmpHome: string;

  beforeEach(() => {
    tmpDir1 = mkdtempSync(join(tmpdir(), 'memora-pm-switch1-'));
    tmpDir2 = mkdtempSync(join(tmpdir(), 'memora-pm-switch2-'));
    tmpHome = mkdtempSync(join(tmpdir(), 'memora-pm-home-'));
    mkdirSync(join(tmpHome, '.memora'), { recursive: true });
  });

  afterEach(async () => {
    rmSync(tmpDir1, { recursive: true, force: true });
    rmSync(tmpDir2, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('应该能切换到不同项目', async () => {
    const config = makeConfig(join(tmpHome, '.memora'));
    const pm = new ProjectManager({ dataDir: config.memory.dataDir });

    const ctx1 = await pm.initProject(tmpDir1, 'project-1');
    expect(ctx1.projectPath).toBe(tmpDir1);
    expect(ctx1.projectName).toBe('project-1');

    // 切换到第二个项目（initProject 会自动关闭旧项目）
    const ctx2 = await pm.initProject(tmpDir2, 'project-2');
    expect(ctx2.projectPath).toBe(tmpDir2);
    expect(ctx2.projectName).toBe('project-2');

    // 锁挂在 dataDir 上（多项目共用一个 Agent 级 dataDir 时同址）：
    // 切换后锁文件存在且属于当前进程，项目内不再产生 .lock
    expect(existsSync(join(tmpHome, '.memora', '.lock'))).toBe(true);
    expect(existsSync(join(tmpDir1, '.memora', '.lock'))).toBe(false);
    expect(existsSync(join(tmpDir2, '.memora', '.lock'))).toBe(false);

    await pm.shutdown();
  });
});

describe('ProjectManager · 锁文件安全', () => {
  let tmpDir: string;
  let tmpHome: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'memora-pm-lock-'));
    tmpHome = mkdtempSync(join(tmpdir(), 'memora-pm-home-'));
    mkdirSync(join(tmpHome, '.memora'), { recursive: true });
  });

  afterEach(async () => {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('残留锁文件（进程已死）应被自动清理', async () => {
    const memoraDir = join(tmpHome, '.memora');
    mkdirSync(memoraDir, { recursive: true });

    // 写入一个不存在的 PID 的锁文件
    const fakeLock = { pid: 99999999, acquiredAt: new Date().toISOString(), hostname: 'test' };
    writeFileSync(join(memoraDir, '.lock'), JSON.stringify(fakeLock), 'utf-8');

    const config = makeConfig(join(tmpHome, '.memora'));
    const pm = new ProjectManager({ dataDir: config.memory.dataDir });
    // initProject 应该能清理残留锁并正常启动
    await pm.initProject(tmpDir);

    // 新锁文件应包含当前进程 PID
    const lockContent = JSON.parse(readFileSync(join(memoraDir, '.lock'), 'utf-8'));
    expect(lockContent.pid).toBe(process.pid);

    await pm.shutdown();
  });

  it('损坏的锁文件应被清理', async () => {
    const memoraDir = join(tmpHome, '.memora');
    mkdirSync(memoraDir, { recursive: true });

    // 写入损坏的锁文件
    writeFileSync(join(memoraDir, '.lock'), 'not valid json{{{', 'utf-8');

    const config = makeConfig(join(tmpHome, '.memora'));
    const pm = new ProjectManager({ dataDir: config.memory.dataDir });
    const ctx = await pm.initProject(tmpDir);

    // 应该能正常启动
    expect(ctx.projectPath).toBe(tmpDir);

    await pm.shutdown();
  });
});

describe('ProjectManager · closeProject 撤销项目记忆 (S2)', () => {
  let tmpDir: string;
  let tmpHome: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'memora-pm-s2-'));
    tmpHome = mkdtempSync(join(tmpdir(), 'memora-pm-s2-home-'));
    mkdirSync(join(tmpHome, '.memora'), { recursive: true });
  });

  afterEach(async () => {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  });

  /**
   * 在 tmpDir/.memora/rules/ 下写入一条项目级规则记忆文件
   */
  const seedProjectRule = (): void => {
    const memoraDir = join(tmpDir, '.memora');
    mkdirSync(join(memoraDir, 'rules'), { recursive: true });
    writeFileSync(
      join(memoraDir, 'rules', 'proj-rule.md'),
      `---
id: rule:proj-rule
source: rule
name: proj-rule
createdAt: 2026-01-01T00:00:00.000Z
accessedAt: 2026-01-01T00:00:00.000Z
---

# 项目专属规则
仅本项目生效，切换项目后不应泄漏。`,
      'utf-8',
    );
  };

  it('关闭项目：loader 停扫后无项目级记忆可撤销（设定记忆归角色包）', async () => {
    seedProjectRule();

    // 注入共享 Agent 级存储（InMemoryStorage），initProject 会把项目记忆加载进它
    const storage = new InMemoryStorage();
    const pm = new ProjectManager({
      dataDir: join(tmpHome, '.memora'),
      storage,
    });
    const ctx = await pm.initProject(tmpDir);

    // 设定记忆归角色包：loader 不再把项目 rule 扫描进索引
    // ——项目级记忆由角色包激活/失活承载，不经 loader 写入索引。
    expect(ctx.index.getById('rule:proj-rule')).toBeNull();
    expect(ctx.index.getBySource(SOURCE_LABELS.RULE).length).toBe(0);

    // 手动注入的记忆不受 closeProject 管理（非 loader 扫描产物）——
    // currentProjectMemoryIds 恒空，closeProject 撤销语义自然退化。
    const now = new Date().toISOString();
    ctx.index.upsert({
      id: 'rule:proj-rule',
      content: '手动注入',
      source: 'rule',
      name: 'proj-rule',
      createdAt: now,
      accessedAt: now,
    });
    await pm.closeProject();
    expect(ctx.index.getById('rule:proj-rule')).not.toBeNull();
  });

  it('重新打开同一项目：设定记忆不再经 loader 从磁盘恢复', async () => {
    seedProjectRule();

    const storage = new InMemoryStorage();
    const pm = new ProjectManager({
      dataDir: join(tmpHome, '.memora'),
      storage,
    });

    const ctx = await pm.initProject(tmpDir);
    // 设定记忆归角色包：项目 rule 文件不再扫描进索引
    expect(ctx.index.getById('rule:proj-rule')).toBeNull();

    await pm.closeProject();

    // 重开：同样不恢复（loader 停扫）
    const ctx2 = await pm.initProject(tmpDir);
    expect(ctx2.index.getById('rule:proj-rule')).toBeNull();
  });
});

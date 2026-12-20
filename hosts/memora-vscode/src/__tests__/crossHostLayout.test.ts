/**
 * 跨宿主数据布局契约 —— VS Code 写宿主 与 memora-mcp 只读宿主必须指向同一个库文件
 *
 * ## 为什么需要这条测试
 * 内核按 ADR-002 **不感知**数据目录布局（只收全长 dbPath），于是路径由各宿主自己拼。
 * 这留下一个结构性风险：同一事实（库在哪）有两处定义，改一侧文件名、另一侧会**静默读空**——
 * 正是 2026-10-18 `HOST-ALIGN-1` P0-B 的成因。文档约定拦不住它，只有能红的判据能拦。
 *
 * 2026-12-20 起（ADR-051）运行时数据迁到用户目录 `$MEMORA_HOME|~/.memora/projects/<项目键>/`，
 * 两个宿主各自持同一套「规范路径 → 项目键」算法（跨包不能共模块），本测试即其一致性判据。
 *
 * ## 为什么加载 mcp 的构建产物而不是源码
 * 宿主 `tsconfig.json` 的 `rootDir: "src"` 不允许跨包 import 源码（TS6059/TS6307）。
 * 产物级契约是 monorepo 的标准做法；为防「测的是陈旧 dist」，先断言产物不旧于源码。
 *
 * ## 断言的分工（缺一不可）
 * ① **两侧一致**：`new ReadOnlyFileStore(ws).path === resolveHostMemoryDbPath(ws)` —— 抓「单侧漂移」；
 * ② **库锚定**：库路径 === `<根>/projects/<项目键>/memories.db` 且项目键形态为 `<目录名>-<12位hex>`
 *    —— 抓「两侧一起改错」（一致但不兼容存量，①会误绿）；
 * ③ **目录本尊一致**：vscode 单点 `resolveProjectDataDir(ws)` === mcp 库路径的父目录；
 * ④ **隔离与规范化**：不同工作区落到不同目录；同一工作区的不同写法（斜杠/末尾分隔符/Windows 大小写）
 *    落到同一个目录；数据目录不在工作区内（旧布局泄漏面消失）。
 */
import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  projectKey,
  resolveMemoraHome,
  resolveProjectDataDir,
} from '../extension/host/projectDataDir.js';
import { resolveHostMemoryDbPath } from '../extension/host/memoryStorage.js';

/** 本文件位于 `hosts/memora-vscode/src/__tests__`，上跳三级即 `hosts/` */
const HOSTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MCP_ROOT = join(HOSTS_DIR, 'memora-mcp');
const MCP_SOURCE = join(MCP_ROOT, 'src', 'readOnlyFileStore.ts');
const MCP_DIST = join(MCP_ROOT, 'dist', 'readOnlyFileStore.js');
const MCP_DATA_DIR_SOURCE = join(MCP_ROOT, 'src', 'projectDataDir.ts');
const MCP_DATA_DIR_DIST = join(MCP_ROOT, 'dist', 'projectDataDir.js');

/** mcp 产物对外形状（只取契约需要的最小面，不复制其类型定义） */
interface McpReadOnlyFileStoreCtor {
  new (workspacePath: string): { path: string };
}

describe('跨宿主数据布局契约（vscode 写 ↔ mcp 只读）', () => {
  let McpStore: McpReadOnlyFileStoreCtor;
  let prevMemoraHome: string | undefined;
  const testHome = join(tmpdir(), `memora-xhost-home-${process.pid}`);

  beforeAll(async () => {
    prevMemoraHome = process.env.MEMORA_HOME;
    process.env.MEMORA_HOME = testHome;

    for (const [src, dist] of [
      [MCP_SOURCE, MCP_DIST],
      [MCP_DATA_DIR_SOURCE, MCP_DATA_DIR_DIST],
    ] as const) {
      expect(
        existsSync(dist),
        `mcp 产物缺失：${dist}\n先跑 cd hosts/memora-mcp && npm run build`,
      ).toBe(true);
      // 产物必须不旧于源码：否则断言的是历史行为，属于「因错误的原因通过」
      expect(
        statSync(dist).mtimeMs,
        `mcp 产物早于源码（dist 陈旧）：${dist}——先重新 build，否则本契约测的是旧行为`,
      ).toBeGreaterThanOrEqual(statSync(src).mtimeMs);
    }

    const mod = (await import(pathToFileURL(MCP_DIST).href)) as {
      ReadOnlyFileStore: McpReadOnlyFileStoreCtor;
    };
    McpStore = mod.ReadOnlyFileStore;
  });

  afterAll(() => {
    if (prevMemoraHome === undefined) delete process.env.MEMORA_HOME;
    else process.env.MEMORA_HOME = prevMemoraHome;
  });

  it('同一工作区：两侧解析出同一个记忆库绝对路径（含空格与中文）', () => {
    const workspace = join('F:', 'tmp', 'work space', '项目甲');
    expect(new McpStore(workspace).path).toBe(resolveHostMemoryDbPath(workspace));
  });

  it('库锚定：位于 <用户数据根>/projects/<目录名>-<12位hex>/memories.db，且不在工作区内', () => {
    const ws = join('F:', 'ws');
    const dbPath = resolveHostMemoryDbPath(ws);
    expect(dbPath).toBe(join(resolveMemoraHome(), 'projects', projectKey(ws), 'memories.db'));
    expect(projectKey(ws)).toMatch(/^ws-[0-9a-f]{12}$/);
    expect(dbPath.startsWith(resolveProjectDataDir(ws))).toBe(true);
    expect(resolveProjectDataDir(ws).startsWith(ws)).toBe(false);
  });

  it('目录本尊：vscode 单点 === mcp 库路径的父目录，且父目录是 projects/', () => {
    const ws = join('F:', 'tmp', 'work space', '项目乙');
    expect(dirname(new McpStore(ws).path)).toBe(resolveProjectDataDir(ws));
    expect(dirname(resolveProjectDataDir(ws))).toBe(join(resolveMemoraHome(), 'projects'));
  });

  it('隔离：不同工作区 → 不同数据目录（项目互不可见）', () => {
    const a = join('F:', 'tmp', 'proj-a');
    const b = join('F:', 'tmp', 'proj-b');
    expect(resolveProjectDataDir(a)).not.toBe(resolveProjectDataDir(b));
  });

  it('规范化：同一工作区的不同写法 → 同一个数据目录', () => {
    const base = join('F:', 'tmp', 'Proj-Case');
    const variants = [`${base}${'/'}`, base.replace(/\\/g, '/')];
    if (process.platform === 'win32') variants.push(base.toLowerCase(), base.toUpperCase());
    for (const v of variants) {
      expect(resolveProjectDataDir(v)).toBe(resolveProjectDataDir(base));
      expect(new McpStore(v).path).toBe(resolveHostMemoryDbPath(base));
    }
  });
});

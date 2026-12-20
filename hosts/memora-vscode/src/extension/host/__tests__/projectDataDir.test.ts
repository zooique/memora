/**
 * 项目数据目录单点（projectDataDir.ts）单测 —— 用户目录布局 / 项目键规范化 / 两处落点分离
 */
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  canonicalProjectPath,
  projectKey,
  resolveAttachmentFilePath,
  resolveAttachmentsDir,
  resolveLegacyRuntimeDataDir,
  resolveMemoraHome,
  resolveNoWorkspaceProjectPath,
  resolveProjectConfigDir,
  resolveProjectDataDir,
} from '../projectDataDir.js';

describe('projectDataDir · 用户目录布局', () => {
  let home: string;
  let prev: string | undefined;

  beforeEach(() => {
    prev = process.env.MEMORA_HOME;
    home = mkdtempSync(join(tmpdir(), 'memora-pdd-home-'));
    process.env.MEMORA_HOME = home;
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.MEMORA_HOME;
    else process.env.MEMORA_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  });

  it('用户数据根读 $MEMORA_HOME；未设置时回落 ~/.memora', () => {
    expect(resolveMemoraHome()).toBe(home);
    delete process.env.MEMORA_HOME;
    expect(basename(resolveMemoraHome())).toBe('.memora');
  });

  it('配置目录留项目内，数据目录落用户目录 projects/<项目键>（两者分离）', () => {
    const ws = join(tmpdir(), 'memora-pdd-ws', 'demo');
    expect(resolveProjectConfigDir(ws)).toBe(join(ws, '.memora'));
    const dataDir = resolveProjectDataDir(ws);
    expect(dirname(dataDir)).toBe(join(home, 'projects'));
    expect(basename(dataDir)).toMatch(/^demo-[0-9a-f]{12}$/);
  });

  it('附件目录与附件文件挂在数据目录下（随数据目录一起迁）', () => {
    const ws = join(tmpdir(), 'memora-pdd-ws', 'demo');
    expect(resolveAttachmentsDir(ws)).toBe(join(resolveProjectDataDir(ws), 'attachments'));
    expect(resolveAttachmentFilePath(ws, 'a'.repeat(64), 'image/png')).toBe(
      join(resolveProjectDataDir(ws), 'attachments', `${'a'.repeat(64)}.png`),
    );
    expect(resolveAttachmentFilePath(ws, 'a'.repeat(64), 'text/plain')).toBeUndefined();
  });

  it('不同工作区 → 不同键；相同末段目录名也不会撞', () => {
    const a = projectKey(join(tmpdir(), 'x', 'same'));
    const b = projectKey(join(tmpdir(), 'y', 'same'));
    expect(a).not.toBe(b);
    expect(a.startsWith('same-')).toBe(true);
    expect(b.startsWith('same-')).toBe(true);
  });

  it('规范化：末尾分隔符 / 混用斜杠 → 同一规范路径与同一键', () => {
    const ws = join(tmpdir(), 'pdd-Norm', 'Proj');
    const canonical = canonicalProjectPath(ws);
    expect(canonicalProjectPath(`${ws}/`)).toBe(canonical);
    expect(canonicalProjectPath(ws.replace(/\\/g, '/'))).toBe(canonical);
    expect(projectKey(`${ws}/`)).toBe(projectKey(ws));
  });

  it('不存在的路径用 resolve 结果（不抛错）；Windows 上大小写归一', () => {
    const ws = join(tmpdir(), 'pdd-not-exist-xyz', 'CaseDir');
    expect(() => canonicalProjectPath(ws)).not.toThrow();
    if (process.platform === 'win32') {
      expect(projectKey(ws.toLowerCase())).toBe(projectKey(ws.toUpperCase()));
    }
  });

  it('已存在路径走 realpath：符号链接指向同一真实目录时同键（平台支持时）', () => {
    const real = mkdtempSync(join(tmpdir(), 'memora-pdd-real-'));
    try {
      const link = join(tmpdir(), `memora-pdd-link-${process.pid}-${Date.now()}`);
      try {
        // Windows 上目录联接（junction）不需要管理员权限
        symlinkSync(real, link, 'junction');
      } catch {
        return; // 平台不支持链接 → 跳过（真实路径规则已由其他用例覆盖）
      }
      try {
        expect(projectKey(link)).toBe(projectKey(real));
      } finally {
        rmSync(link, { recursive: true, force: true });
      }
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });

  it('无工作区兜底根在用户数据根内（只作信任根，不放行整个 home）', () => {
    const fallback = resolveNoWorkspaceProjectPath();
    expect(dirname(fallback)).toBe(home);
    expect(basename(fallback)).toBe('no-workspace');
  });

  it('旧版数据来源：普通项目 = <项目>/.memora；无工作区 = <用户数据根>/.memora（非 <伪项目根>/.memora）', () => {
    const ws = join(tmpdir(), 'memora-pdd-ws', 'demo');
    expect(resolveLegacyRuntimeDataDir(ws)).toBe(join(ws, '.memora'));
    const fallback = resolveNoWorkspaceProjectPath();
    expect(resolveLegacyRuntimeDataDir(fallback)).toBe(join(home, '.memora'));
    expect(resolveLegacyRuntimeDataDir(`${fallback}/`)).toBe(join(home, '.memora'));
  });
});

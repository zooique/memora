/**
 * 项目运行时数据目录解析（MCP 只读宿主的契约复刻）
 *
 * 跨包不能共模块，本文件是写宿主 `hosts/memora-vscode/src/extension/host/projectDataDir.ts`
 * 的**同算法副本**（ADR-051）：`<用户数据根>/projects/<项目键>/`，
 * 根 = `$MEMORA_HOME` 否则 `~/.memora`；键 = `<目录名前缀>-<sha256(规范路径)前12位>`，
 * 规范路径 = resolve →（存在则 realpath.native）→ 统一 `/` → Windows 整体小写。
 *
 * 两侧一致性由写宿主 `src/__tests__/crossHostLayout.test.ts` 守护（加载本包构建产物断言同路径）。
 * 改算法必须两边同改，否则契约测试红。
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

/** 用户级数据根目录名 */
const USER_HOME_DIR_NAME = '.memora';
/** 用户级数据根下的项目数据集合目录名 */
const PROJECTS_DIR_NAME = 'projects';
/** 项目键中路径摘要的十六进制位数（与写宿主同一常量） */
const PROJECT_HASH_LEN = 12;
/** 项目键可读前缀的最大长度（与写宿主同一常量） */
const PROJECT_SLUG_MAX_LEN = 32;

/** 用户级数据根：`$MEMORA_HOME` 优先，否则 `~/.memora`（与写宿主同源） */
export function resolveMemoraHome(): string {
  const override = process.env.MEMORA_HOME?.trim();
  return override ? resolve(override) : join(homedir(), USER_HOME_DIR_NAME);
}

/** 项目路径的规范形式（与写宿主 `canonicalProjectPath` 同算法） */
export function canonicalProjectPath(projectPath: string): string {
  let p = resolve(projectPath);
  try {
    p = realpathSync.native(p);
  } catch {
    // 路径不存在 → 用 resolve 结果
  }
  let normalized = p.replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') normalized = normalized.toLowerCase();
  return normalized || '/';
}

/** 项目键（与写宿主 `projectKey` 同算法） */
export function projectKey(projectPath: string): string {
  const canonical = canonicalProjectPath(projectPath);
  const slug =
    basename(canonical)
      .normalize('NFKC')
      .replace(/[^\p{L}\p{N}_-]+/gu, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, PROJECT_SLUG_MAX_LEN)
      .replace(/-+$/g, '') || 'project';
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, PROJECT_HASH_LEN);
  return `${slug}-${digest}`;
}

/** 项目运行时数据目录（用户目录下，按项目键隔离） */
export function resolveProjectDataDir(projectPath: string): string {
  return join(resolveMemoraHome(), PROJECTS_DIR_NAME, projectKey(projectPath));
}

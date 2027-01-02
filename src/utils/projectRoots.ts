/**
 * 多根工作区路径解析（唯一判据）
 *
 * 单根（缺省 / 只有一个不同根目录）：
 *   - 行为与旧版一致：相对路径基于 projectPath 解析，绝对路径原样使用；
 *   - 是否在允许范围内仍由 SecurityGuard 判定（不在这里越权收紧 allowedPaths 语义）。
 *
 * 多根（>= 2 个不同根目录）：
 *   - 相对路径必须带成员前缀：`<成员 id>/<路径>`（稳定、无歧义）或 `<目录名>/<路径>`
 *     （目录名唯一时；大小写不敏感匹配，重名一律报歧义并列候选，不猜、不回落主目录）；
 *   - 绝对路径原样放行，由 SecurityGuard 对全部成员根统一判定；
 *   - 带前缀的相对路径不得用 `..` 越出所选成员根。
 *
 * 多根时的落点：rootId/rootPath 为命中的成员根；不在任何成员根内时二者为空串。
 */
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';

/** 工作区成员根（幂等输入：id 为程序生成稳定标识；path 为成员目录绝对路径） */
export interface ProjectRoot {
  /** 程序生成的稳定成员 id（不可变）；相对路径的无歧义前缀 */
  id: string;
  /** 成员目录绝对路径 */
  path: string;
}

export type ProjectPathErrorCode =
  'PATH_PREFIX_REQUIRED' | 'PATH_PREFIX_AMBIGUOUS' | 'PATH_OUTSIDE_ROOTS';

export type ProjectPathResolution =
  | {
      ok: true;
      absolutePath: string;
      /** 命中的成员根；不在任何成员根内时为空串 */
      rootId: string;
      rootPath: string;
      /** 是否通过多根成员前缀解析 */
      viaPrefix: boolean;
    }
  | {
      ok: false;
      code: ProjectPathErrorCode;
      message: string;
    };

function normalizeForCompare(path: string): string {
  const resolved = resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function rootLabel(root: ProjectRoot): string {
  return basename(root.path) || root.path;
}

function describeRoot(root: ProjectRoot): string {
  return `${root.id || '(无 id)'}（${rootLabel(root)} | ${root.path}）`;
}

function rootGuide(roots: readonly ProjectRoot[]): string {
  const list = roots
    .map((root) =>
      root.id
        ? `${root.id}（目录 ${rootLabel(root)}：${root.path}）`
        : `目录 ${rootLabel(root)}：${root.path}`,
    )
    .join('；');
  return `可用前缀：${list}。相对路径格式：<成员 id>/<路径> 或 <目录名>/<路径>（目录名唯一时）；不会默认落到主目录。`;
}

/**
 * 归一化成员根：主根（projectPath）恒在首位、按真实路径去重。
 * 空数组 / 只有主根 = 单根模式（行为与旧版一致）。
 */
export function normalizeProjectRoots(
  projectPath: string,
  roots?: readonly ProjectRoot[],
): ProjectRoot[] {
  const resolvedPrimary = resolve(projectPath);
  const primaryKey = normalizeForCompare(resolvedPrimary);
  const source: ProjectRoot[] = [];
  for (const root of roots ?? []) {
    if (!root || typeof root.path !== 'string' || root.path.trim().length === 0) continue;
    source.push({
      id: typeof root.id === 'string' ? root.id : '',
      path: resolve(root.path),
    });
  }
  const primaryIdx = source.findIndex((root) => normalizeForCompare(root.path) === primaryKey);
  if (primaryIdx < 0) {
    source.unshift({ id: '', path: resolvedPrimary });
  } else if (primaryIdx > 0) {
    const [primary] = source.splice(primaryIdx, 1);
    source.unshift(primary!);
  }
  const seen = new Set<string>();
  const out: ProjectRoot[] = [];
  for (const root of source) {
    const key = normalizeForCompare(root.path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(root);
  }
  return out;
}

function containingRoot(roots: readonly ProjectRoot[], absPath: string): ProjectRoot | undefined {
  const key = normalizeForCompare(absPath);
  const matches = roots
    .filter((root) => isWithin(root.path, absPath) || normalizeForCompare(root.path) === key)
    .sort((a, b) => b.path.length - a.path.length);
  return matches[0];
}

function keyPrefixError(
  code: 'PATH_PREFIX_REQUIRED' | 'PATH_PREFIX_AMBIGUOUS',
  message: string,
): ProjectPathResolution {
  return { ok: false, code, message };
}

/**
 * 解析工作区路径（解析器只回答「指向哪个绝对路径 + 落在哪个成员根」；白名单/黑名单仍由 SecurityGuard 判定）。
 *
 * 多根时相对路径未带前缀 / 前缀不存在 / 前缀重名一律返回失败并列出全部候选；
 * 带前缀但 `..` 越出所选成员根返回 PATH_OUTSIDE_ROOTS。
 */
export function resolveProjectPath(
  projectPath: string,
  roots: readonly ProjectRoot[] | undefined,
  rawPath: string,
): ProjectPathResolution {
  const normalized = normalizeProjectRoots(projectPath, roots);
  const multi = normalized.length > 1;
  const primary = normalized[0]!;
  const raw = typeof rawPath === 'string' ? rawPath : String(rawPath ?? '');

  // 单根：保持旧语义（相对基于主根解析；绝对原样；范围判定交给 guard）
  if (!multi) {
    const absolutePath = isAbsolute(raw) ? resolve(raw) : resolve(primary.path, raw);
    const matched = containingRoot(normalized, absolutePath);
    return {
      ok: true,
      absolutePath,
      rootId: matched?.id ?? '',
      rootPath: matched?.path ?? '',
      viaPrefix: false,
    };
  }

  // 多根：绝对路径原样放行，交给 guard 对全部成员根判定
  if (isAbsolute(raw)) {
    const absolutePath = resolve(raw);
    const matched = containingRoot(normalized, absolutePath);
    return {
      ok: true,
      absolutePath,
      rootId: matched?.id ?? '',
      rootPath: matched?.path ?? '',
      viaPrefix: false,
    };
  }

  // 多根：相对路径必须带成员前缀
  const slashNormalized = raw.replace(/\\/g, '/');
  const posix = slashNormalized.replace(/^(?:\.\/)+/, '');
  if (posix === '' || posix === '.') {
    return keyPrefixError(
      'PATH_PREFIX_REQUIRED',
      `多根工作区的相对路径必须带成员前缀（收到 "${raw}"）。${rootGuide(normalized)}`,
    );
  }
  const firstSlash = posix.indexOf('/');
  const selector = firstSlash < 0 ? posix : posix.slice(0, firstSlash);
  const remainder = firstSlash < 0 ? '' : posix.slice(firstSlash + 1);
  if (selector === '.' || selector === '..') {
    return keyPrefixError(
      'PATH_PREFIX_REQUIRED',
      `多根工作区的相对路径必须带成员前缀（收到 "${raw}"）。${rootGuide(normalized)}`,
    );
  }

  const idMatches = normalized.filter((root) => root.id !== '' && root.id === selector);
  let matches = idMatches;
  if (matches.length === 0) {
    const lower = selector.toLowerCase();
    matches = normalized.filter((root) => rootLabel(root).toLowerCase() === lower);
  }
  if (matches.length === 0) {
    return keyPrefixError(
      'PATH_PREFIX_REQUIRED',
      `多根工作区的相对路径必须带成员前缀："${raw}" 未匹配任何工作区成员。${rootGuide(normalized)}`,
    );
  }
  if (matches.length > 1) {
    const candidates = matches.map(describeRoot).join('；');
    const usable = matches
      .map((root) => (root.id ? `${root.id}/<路径>` : '（该成员缺少稳定 id，请用绝对路径）'))
      .join(' 或 ');
    return keyPrefixError(
      'PATH_PREFIX_AMBIGUOUS',
      `项目前缀 "${selector}" 同时匹配多个工作区成员：${candidates}。请改用成员 id 前缀：${usable}。`,
    );
  }

  const root = matches[0]!;
  const absolutePath = resolve(root.path, remainder);
  if (!isWithin(root.path, absolutePath)) {
    return {
      ok: false,
      code: 'PATH_OUTSIDE_ROOTS',
      message: `路径越出成员根「${root.id || rootLabel(root)}」（${root.path}）：${raw}`,
    };
  }
  return {
    ok: true,
    absolutePath,
    rootId: root.id,
    rootPath: root.path,
    viaPrefix: true,
  };
}

/**
 * 绝对路径 → 项目内规范相对路径（宿主树 / 搜索 / 改动清单 / 产物共用的唯一格式化口径）
 *
 * - 单根：返回相对主根的 POSIX 路径（根自身为 `.`），与旧版 `toProjectRelative` 一致；
 * - 多根：返回 `<成员 id>/<相对路径>`（根自身为 `<成员 id>`）；不在任何成员根内返回 null。
 */
export function formatWorkspacePath(
  projectPath: string,
  roots: readonly ProjectRoot[] | undefined,
  absolutePath: string,
): string | null {
  const normalized = normalizeProjectRoots(projectPath, roots);
  const abs = resolve(absolutePath);
  const matched = containingRoot(normalized, abs);
  if (!matched) return null;
  const rel = relative(matched.path, abs).split(sep).join('/');
  if (normalized.length <= 1) return rel === '' ? '.' : rel;
  const selector = matched.id || rootLabel(matched);
  return rel === '' ? selector : `${selector}/${rel}`;
}

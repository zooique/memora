/**
 * 远程工作区文件访问（纯逻辑 · 零 vscode / 零直连 fs）—— 手机端浏览 PC 工作区的唯一判据面
 *
 * 设计源：docs/方案-手机远程控制-20261110.md §6.5（封套）与 §16.2（安全底线）
 *
 * 为什么要有本文件：手机要看的不只是「本次改动的文件」，还有文档 / 设计稿 / 小说等**全局文件**。
 * 但远端读盘是**最高权限的只读面**（工作区里可能有密钥、记忆库、私钥），判据不能散在桥的分支里：
 *   - 路径必须落在宿主给出的工作区根内（防 `..` / 绝对路径 / 盘符逃逸）；
 *   - 跟随软链后的**真实路径**也必须仍在真实根内（防「根内软链指向根外」）；
 *   - 点开头的路径段一律拒绝（`.git` / `.memora` / `.env` 这类不该经手机读）；
 *   - 只读文本：二进制（含 NUL）与超大文件按「不支持 / 截断」如实表达，不做静默降级。
 *
 * IO 以窄接口注入（`RemoteFsIo`）而不是直接 `import 'node:fs'`：
 * 判据要能在 node 单测里用假 IO 逐条验证（SOP：注释与实现同源、判据可变异红）。
 * 宿主侧的真实 fs 实现在 `remoteBridgeHost.ts`，本文件不 import vscode、不碰宿主生命周期。
 */

import * as path from 'node:path';

/** 列目录默认上限（超出返回 truncated；手机端提示「只显示前 N 项」） */
export const DEFAULT_MAX_ENTRIES = 500;

/**
 * 单次读取默认上限（字节）
 *
 * 取 256KB 而不是贴着帧上限 1MB：协议里还要留 JSON 转义与其它字段的余量，
 * 且 256KB 对文档 / 代码 / 小说的首屏预览足够；超出走 `truncated` 如实告知。
 */
export const DEFAULT_MAX_READ_BYTES = 256 * 1024;

/** 二进制嗅探窗口（只看前 8KB 是否含 NUL；与常见文本判据同源） */
const BINARY_SNIFF_BYTES = 8 * 1024;

/** 隐藏路径段前缀：点开头的目录 / 文件一律不可见（`.git` / `.memora` / `.env`） */
const HIDDEN_SEGMENT_PREFIX = '.';

/** 工作区根（宿主注入的窄投影；只用于拼绝对路径与包含判据，不下发给手机） */
export interface RemoteFsRoot {
  /** 展示名（手机只按序号定址；名称仅供 PC 侧日志 / 判错用） */
  name: string;
  /** 绝对路径（宿主给；本模块只用它拼路径并做包含判据） */
  path: string;
}

/** 目录项（列目录的唯一形状；`kind` 只有两种，符号链接由 IO 实现方过滤） */
export interface RemoteFsEntry {
  /** 条目名（不含目录前缀） */
  name: string;
  /** 类型：目录 / 文件 */
  kind: 'file' | 'dir';
}

/**
 * 文件访问失败原因（封闭集合 · 桥映射成固定错误码 + 一句中文 msg）
 *
 * 刻意不新增协议错误码：`REMOTE_COMMAND_CODES` 是「相位 × 命令」的产物，
 * 文件面失败只表达「这次请求没成」，手机侧按 `msg` 显示具体原因即可。
 */
export type RemoteFsFailure =
  | 'bad_root' // 根序号不存在（工作区被关闭 / 手机用了过期序号）
  | 'bad_path' // 路径非法（绝对路径 / .. / 盘符 / 隐藏段 / NUL）
  | 'not_found' // 目标不存在（删除了 / 改名了）
  | 'not_dir' // 期望目录，实际不是
  | 'not_file' // 期望文件，实际不是
  | 'binary' // 不是文本（含 NUL）
  | 'denied'; // 权限不足或其它 IO 拒绝（fail-closed）

/** 列目录结果 */
export type RemoteFsListResult =
  | { readonly ok: true; readonly entries: readonly RemoteFsEntry[]; readonly truncated: boolean }
  | { readonly ok: false; readonly reason: RemoteFsFailure };

/** 读文本结果 */
export type RemoteFsReadResult =
  | { readonly ok: true; readonly text: string; readonly size: number; readonly truncated: boolean }
  | { readonly ok: false; readonly reason: RemoteFsFailure };

/**
 * 文件 IO 窄接口（宿主注入；本模块只调这两个）
 *
 * `readdir` 的实现方必须**过滤符号链接**（链接可指向工作区外，是逃逸通道）；
 * `readHead` 只读前 `maxBytes` 字节 + 返回文件总大小（不把整文件读进内存）。
 */
export interface RemoteFsIo {
  /** 列目录（返回名称 + 类型；顺序不重要，本模块统一排序） */
  readdir: (absPath: string) => Promise<readonly RemoteFsEntry[]>;
  /** 读文件前部（最多 `maxBytes`；`size` = 文件总字节数） */
  readHead: (absPath: string, maxBytes: number) => Promise<{ bytes: Buffer; size: number }>;
  /**
   * 解析真实路径（跟随符号链接）
   *
   * 为什么必须有：词法包含判据挡不住「工作区内一个软链指向工作区外」——
   * `open()` / `readdir()` 都会跟随软链。列目录虽然跳过软链条目，但手机可以直接
   * 请求 `linked-dir/file.md` 这类路径；只有把真实路径再与真实的根比一次才是 fail-closed。
   */
  realpath: (absPath: string) => Promise<string>;
}

/** 构造参数 */
export interface RemoteFsOptions {
  /** 当前工作区根（函数形式：宿主可随时增删工作区文件夹） */
  roots: () => readonly RemoteFsRoot[];
  /** 真实 IO（宿主注入；单测传假实现） */
  io: RemoteFsIo;
  /** 列目录上限（缺省 {@link DEFAULT_MAX_ENTRIES}） */
  maxEntries?: number;
  /** 单次读取上限（缺省 {@link DEFAULT_MAX_READ_BYTES}） */
  maxReadBytes?: number;
}

/** 远程文件访问器（一个宿主实例一份；无状态，判据全在纯函数式方法里） */
export interface RemoteFs {
  /** 工作区根名称列表（顺序即手机端序号；不下发绝对路径） */
  roots: () => readonly string[];
  /** 列某根下某相对路径的目录项（`relPath` 为空串 = 根目录） */
  list: (root: number, relPath: string) => Promise<RemoteFsListResult>;
  /** 读某根下某相对路径的文本内容 */
  read: (root: number, relPath: string) => Promise<RemoteFsReadResult>;
}

/**
 * 归一化相对路径（唯一判据点）
 *
 * 合法输入形如 `子目录/文件.md` 或空串（根目录）；其余一律 `undefined`：
 *   - 绝对路径 / 盘符 / 以 `/` 开头 ⇒ 越界；
 *   - 任何 `.` / `..` 段 ⇒ 越界（不靠 `path.resolve` 事后兜底，先拒绝再拼）；
 *   - 任何点开头的段 ⇒ 隐藏面（`.git` / `.memora` / `.env`）；
 *   - 空段（`a//b`）与 NUL ⇒ 写坏。
 *
 * @param raw 手机传来的原样字符串
 * @returns 归一化路径（`/` 分隔、无尾斜杠）；非法 = `undefined`
 */
export function normalizeRelPath(raw: string): string | undefined {
  if (typeof raw !== 'string' || raw.includes('\0')) return undefined;
  // 反斜杠统一成 `/`：手机不该发 Windows 分隔符，但发了也按同一判据处理（不是第二套规则）
  const unified = raw.replace(/\\/g, '/');
  if (unified === '') return '';
  if (unified.startsWith('/')) return undefined;
  if (/^[a-zA-Z]:/.test(unified)) return undefined;
  const segments = unified.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return undefined;
    if (segment.startsWith(HIDDEN_SEGMENT_PREFIX)) return undefined;
  }
  return segments.join('/');
}

/**
 * 解析绝对路径并校验「仍在根内」（包含判据的事后兜底）
 *
 * 归一化已经拒绝了 `..`，这里再按 `path.resolve` 的结果复核一次：
 * 归一化是「按字符串拒绝」，本函数是「按拼接结果确认」，两道判据互补（前者防写法，后者防平台差异）。
 *
 * @param rootPath 根绝对路径
 * @param relPath  已归一化的相对路径（空串 = 根本身）
 * @returns 绝对路径；越界 = `undefined`
 */
function resolveWithinRoot(rootPath: string, relPath: string): string | undefined {
  const rootAbs = path.resolve(rootPath);
  const abs = path.resolve(rootAbs, relPath);
  if (abs === rootAbs) return abs;
  return abs.startsWith(rootAbs + path.sep) ? abs : undefined;
}

/**
 * 真实路径判定（跟随软链后的第二道闸）三态结果
 *
 * 为什么不是 boolean：`realpath` 失败有两种完全不同的含义——「目标不存在」与「不敢肯定
 * 它在根内」。压成一个 `false` 会把「文件被删了」谎报成「路径不合法 / 没有权限」，
 * 用户拿着错原因去排查（2026-11-29 桌面端真机实测：删掉文件后点开报「这台设备没有这个权限」）。
 */
type RealPathVerdict = 'allow' | 'missing' | 'deny';

/**
 * 真实路径包含判据（跟随软链后的第二道闸）
 *
 * 与 {@link resolveWithinRoot} 的分工：那边判「写出的路径字符串是否越界」，这边判
 * 「落到磁盘上的实体是否仍在根内」。两道都过才放行——只有词法判据时，
 * 工作区内一条指向 `/etc` 的软链就是完整逃逸通道（列表看不到它，但直接请求路径能读到）。
 *
 * @param rootPath 根绝对路径（词法）
 * @param absPath  已通过词法判据的目标绝对路径
 * @returns `allow` 放行；`missing` 目标不存在（交上层如实报 `not_found`，安全面不放松：
 *          悬空软链同样读不到内容）；`deny` 无法确认在根内（根解析失败 / 越界 / 权限不足）
 */
async function realPathVerdict(
  io: RemoteFsIo,
  rootPath: string,
  absPath: string,
): Promise<RealPathVerdict> {
  let rootReal: string;
  try {
    rootReal = await io.realpath(path.resolve(rootPath));
  } catch {
    // 连根都解析不出来：工作区状态异常，不能放行
    return 'deny';
  }
  let targetReal: string;
  try {
    targetReal = await io.realpath(absPath);
  } catch (err) {
    // 目标不存在 = 删了 / 改名了 / 悬空软链：报「不存在」，不要冒充越界或权限问题
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' ? 'missing' : 'deny';
  }
  if (targetReal === rootReal) return 'allow';
  if (!targetReal.startsWith(rootReal + path.sep)) return 'deny';

  // 隐藏段不能只检查请求字符串：Windows 8.3 短名（如 SSH~1）与链接别名都不含点，
  // 但 realpath 后会落入 .ssh / .env 等隐藏面。对真实相对路径重跑同一判据。
  const relative = path.relative(rootReal, targetReal);
  if (!relative || path.isAbsolute(relative)) return 'deny';
  for (const segment of relative.split(path.sep)) {
    if (!segment || segment === '.' || segment === '..' || segment.startsWith('.')) {
      return 'deny';
    }
  }
  return 'allow';
}

/**
 * IO 异常 → 封闭失败原因（不把 errno 原文透给手机）
 *
 * @param err 任意抛出物
 */
function failureOf(err: unknown): RemoteFsFailure {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return 'not_found';
  if (code === 'EACCES' || code === 'EPERM') return 'denied';
  if (code === 'ENOTDIR') return 'not_dir';
  if (code === 'EISDIR') return 'not_file';
  // 未知异常按拒绝对待（fail-closed）：远端读盘不做「大概是权限问题」的猜测
  return 'denied';
}

/**
 * 目录项排序：目录在前、文件在后，同类按名称排
 *
 * 为什么要固定顺序：手机端树形列表不做二次排序（判据单点），
 * 乱序会让「同一个目录两次打开顺序不同」看起来像内容变了。
 */
function compareEntry(a: RemoteFsEntry, b: RemoteFsEntry): number {
  if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
  return a.name.localeCompare(b.name);
}

/**
 * 创建远程文件访问器
 *
 * @param options 根来源 + IO + 上限
 */
export function createRemoteFs(options: RemoteFsOptions): RemoteFs {
  /** 列目录上限（构造期定值，避免每次调用重读配置） */
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  /** 单次读取上限（同上） */
  const maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;

  return {
    roots: () => options.roots().map((root) => root.name),

    async list(root, relPath) {
      const rootItem = options.roots()[root];
      if (!rootItem) return { ok: false, reason: 'bad_root' };
      const normalized = normalizeRelPath(relPath);
      if (normalized === undefined) return { ok: false, reason: 'bad_path' };
      const abs = resolveWithinRoot(rootItem.path, normalized);
      if (abs === undefined) return { ok: false, reason: 'bad_path' };
      // 第二道闸：跟随软链后的真实路径仍须在真实根内（防「根内软链指向根外」）
      const verdict = await realPathVerdict(options.io, rootItem.path, abs);
      if (verdict === 'deny') return { ok: false, reason: 'bad_path' };
      if (verdict === 'missing') return { ok: false, reason: 'not_found' };

      let rawEntries: readonly RemoteFsEntry[];
      try {
        rawEntries = await options.io.readdir(abs);
      } catch (err) {
        return { ok: false, reason: failureOf(err) };
      }
      // 隐藏面过滤放在 IO 之后、排序之前：IO 实现方只负责「读到了什么」，可见性归本模块
      const visible = rawEntries.filter(
        (entry) => !entry.name.startsWith(HIDDEN_SEGMENT_PREFIX) && entry.name.length > 0,
      );
      const sorted = [...visible].sort(compareEntry);
      return {
        ok: true,
        entries: sorted.slice(0, maxEntries),
        truncated: sorted.length > maxEntries,
      };
    },

    async read(root, relPath) {
      const rootItem = options.roots()[root];
      if (!rootItem) return { ok: false, reason: 'bad_root' };
      const normalized = normalizeRelPath(relPath);
      if (normalized === undefined || normalized === '') {
        return { ok: false, reason: 'bad_path' };
      }
      const abs = resolveWithinRoot(rootItem.path, normalized);
      if (abs === undefined) return { ok: false, reason: 'bad_path' };
      // 第二道闸：同上（读文件同样会被软链带出根外）
      const verdict = await realPathVerdict(options.io, rootItem.path, abs);
      if (verdict === 'deny') return { ok: false, reason: 'bad_path' };
      if (verdict === 'missing') return { ok: false, reason: 'not_found' };

      let head: { bytes: Buffer; size: number };
      try {
        head = await options.io.readHead(abs, maxReadBytes);
      } catch (err) {
        return { ok: false, reason: failureOf(err) };
      }
      // 二进制判据：前 8KB 出现 NUL 即视为非文本（图片 / 压缩包 / 可执行文件的共性特征）
      const sniff = head.bytes.subarray(0, Math.min(head.bytes.length, BINARY_SNIFF_BYTES));
      if (sniff.includes(0)) return { ok: false, reason: 'binary' };
      return {
        ok: true,
        text: head.bytes.toString('utf8'),
        size: head.size,
        truncated: head.size > head.bytes.length,
      };
    },
  };
}

/**
 * 文件面失败原因 → 中文说明（桥与页面共用的唯一文案表）
 *
 * 归属本模块而不是桥：`RemoteFsFailure` 的封闭集合在这里定义，文案与该集合同源才不会漂移
 * （新增原因时编译器会在此报缺项）。桥只负责把它塞进 `err.msg`。
 */
export const FS_FAILURE_TEXT: Readonly<Record<RemoteFsFailure, string>> = {
  bad_root: '工作区不存在或已关闭',
  bad_path: '路径不合法',
  not_found: '文件或目录不存在',
  not_dir: '不是目录',
  not_file: '不是文件',
  binary: '不是文本文件，暂不支持预览',
  denied: '没有读取权限',
};

/**
 * 项目数据目录单点 —— `.memora` 目录名与用户级项目数据目录布局的唯一计算点（宿主内 SSOT）
 *
 * ## 两处落点（2026-12-20 定案，ADR-051）
 * - **项目级配置目录** `<project>/.memora`：只放随项目版本控制的配置与项目资产
 *   （`config.json`、`skills/`、`role-packs/`），可由用户提交进仓库；
 * - **项目级运行时数据目录** `<用户目录>/projects/<项目键>/`：会话、轮次、记忆库、附件、
 *   工具卸载输出等本机私有数据。按项目路径的规范形式派生稳定键，项目之间互不可见。
 *   根 = `$MEMORA_HOME`（若设置，供测试隔离/多配置隔离）否则 `~/.memora`。
 *
 * 为什么迁：运行时数据放工作区内时，只靠仓库自己 `.gitignore` 挡——用户项目一次
 * `git add -A` 就会把对话、附件、记忆提交上去；项目移动/删除/重新 clone 即丢；
 * 与 ADR-011 原始三层（项目 `.memora` = 项目配置，用户目录 = 用户数据）相反。
 *
 * ## 守护（声明必须绑判据，否则又是一句空话）
 * - **宿主内**：`src/__tests__/dataDirLiteralGuard.test.ts` 扫生产代码字符串字面量，
 *   `'.memora'` 只允许出现在本文件（防未来再写第二份）；
 * - **跨宿主**（`hosts/memora-mcp` 跨包各自持有同一算法，无法共模块）：
 *   `src/__tests__/crossHostLayout.test.ts` 断言两宿主对同一工作区算出**同一数据目录**，
 *   并锚定「位于用户目录 projects/ 下 + 项目键形态」（防两侧一起改错）。
 *
 * 内核不参与：按 ADR-002 内核只收全长路径，不感知目录布局（见 memoryStorage 文件头「路径语义」）。
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { ImageMime } from '../../shared/imageValidation.js';

/** 项目级配置目录名（本契约的字面量只许出现在本文件，见文件头「守护」） */
const PROJECT_CONFIG_DIR_NAME = '.memora';
/** 用户级数据根目录名（`~/.memora`，`$MEMORA_HOME` 可重定向） */
const USER_HOME_DIR_NAME = '.memora';
/** 用户级数据根下的项目数据集合目录名 */
const PROJECTS_DIR_NAME = 'projects';
/** 无工作区兜底「伪项目根」目录名（位于用户级数据根下，SecurityGuard 仍只放行它自身） */
const NO_WORKSPACE_DIR_NAME = 'no-workspace';
/** 项目键中路径摘要的十六进制位数（48 bit：单机千百个项目规模下碰撞可忽略） */
const PROJECT_HASH_LEN = 12;
/** 项目键可读前缀的最大长度（避免过长目录名撞系统路径上限） */
const PROJECT_SLUG_MAX_LEN = 32;
/** 图片附件子目录名（同上：字面量唯一容身处本文件；宿主写盘点与 webview 预览 roots 同源） */
const ATTACHMENTS_DIR_NAME = 'attachments';

/**
 * MIME → 物理文件扩展名（D21：文件名 = `{sha256}.{ext}`）。
 *
 * 扩展名**只由嗅探出的 mime 推导**，不看用户文件名——用户可能把 png 命名成 .jpg，
 * 信文件名就会产出「扩展名与内容不符」的文件。本表是**唯一**的 mime→ext 转换点：
 * 写盘（`imageIngest`）与读盘（`imageCache` 预读）共用，任一侧另写一份即漂移
 * （写出的文件名读不回来，且没有任何测试会红）。
 *
 * ⚠️ **出站专用，入站勿用**：本表是**出站**口径（一个 mime 只给一个规范写法）。
 * **入站**可接受面比它宽（`jpeg` 同样常见），故入站预筛不直接消费本表，而是经
 * `imageExts.INBOUND_IMAGE_EXTS` 派生（本表值 ∪ 同义写法）——把出站表当入站用
 * 会漏拦 `.jpeg`（IMG-9 的原始病灶）。
 */
export const EXT_BY_MIME: Record<ImageMime, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/**
 * 解析用户级数据根目录 —— `~/.memora`（或 `$MEMORA_HOME`）。
 *
 * 读取时机是**调用时**（不是模块加载时）：测试可在用例内改 `process.env.MEMORA_HOME`
 * 把落盘重定向到临时目录，不污染真实用户目录。
 */
export function resolveMemoraHome(): string {
  const override = process.env.MEMORA_HOME?.trim();
  return override ? resolve(override) : join(homedir(), USER_HOME_DIR_NAME);
}

/**
 * 把项目路径规范化为「同一项目的稳定身份串」。
 *
 * 规则：`resolve` → 存在则 `realpathSync.native`（消符号链接/短路径/8.3 名）→ 统一 `/`
 * → Windows 上整体小写（NTFS 大小写不敏感，`F:/Ws` 与 `f:/ws` 必须是同一个项目）。
 * 项目键在创建时确定后不再变；项目被移动/改名的路径视为新项目（与主流 agent 同口径）。
 */
export function canonicalProjectPath(projectPath: string): string {
  let p = resolve(projectPath);
  try {
    p = realpathSync.native(p);
  } catch {
    // 路径不存在（首次打开前/测试路径）→ 用 resolve 结果，规则其余部分不变
  }
  let normalized = p.replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') normalized = normalized.toLowerCase();
  return normalized || '/';
}

/** 由项目路径生成可读前缀：保留字母/数字/汉字/下划线/连字符，其余折成单个连字符 */
function projectSlug(canonicalPath: string): string {
  const base = basename(canonicalPath)
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, PROJECT_SLUG_MAX_LEN)
    .replace(/-+$/g, '');
  return base || 'project';
}

/**
 * 项目键：`<目录名前缀>-<路径摘要12位>`，如 `memora-3f9a1c2b7d4e`。
 *
 * 不能用「把路径分隔符换成连字符」这类有损编码（`a-b/c` 与 `a/b-c` 会撞名）；
 * 摘要基于规范化后的完整路径，目录名只承担可读性。
 */
export function projectKey(projectPath: string): string {
  const canonical = canonicalProjectPath(projectPath);
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, PROJECT_HASH_LEN);
  return `${projectSlug(canonical)}-${digest}`;
}

/**
 * 项目级**配置**目录 —— `<project>/.memora`（留在项目内，可随仓库版本控制）。
 * 只放 `config.json`、`skills/`、`role-packs/` 等项目资产；运行时数据不走这里。
 */
export function resolveProjectConfigDir(projectPath: string): string {
  return join(projectPath, PROJECT_CONFIG_DIR_NAME);
}

/**
 * 项目数据集合目录 —— `<用户数据根>/projects`（全部项目的运行时数据目录的父目录）。
 *
 * 目录名是本文件独占的字面量（同 `PROJECT_CONFIG_DIR_NAME` 的守护）；清理面按目录枚举
 * 时也必须经此推导，不得自己拼一次 `projects`。
 *
 * @param homeDir 用户数据根（缺省按 `$MEMORA_HOME` / `~/.memora` 解析；供清理面在
 *   注入根（仅测试）时复用同一拼装，避免在别处再写一次目录名）
 */
export function resolveProjectsDir(homeDir?: string): string {
  return join(homeDir ? resolve(homeDir) : resolveMemoraHome(), PROJECTS_DIR_NAME);
}

/**
 * 项目级**运行时数据**目录 —— `<用户目录>/projects/<项目键>`。
 *
 * 所有落盘存储（记忆库 / 会话 / 轮次 / 附件 / 内核 dataDir）一律经此推导；
 * 内核的 `memoraDir`（输出卸载、工作投影、`.lock`）也由宿主传入本目录。
 *
 * @param projectPath 项目/工作区根（须为绝对路径——相对路径基于进程 cwd，
 *   VS Code 扩展宿主 cwd 不可控，见 extension.ts resolveWorkspacePath）
 */
export function resolveProjectDataDir(projectPath: string): string {
  return join(resolveMemoraHome(), PROJECTS_DIR_NAME, projectKey(projectPath));
}

/**
 * 无工作区打开时的兜底「伪项目根」—— `<用户目录>/no-workspace`。
 *
 * 它只承担 SecurityGuard 的信任根角色（读写被限制在这个空目录内，不会把整个 home
 * 放行成可读写区）；其运行时数据经 `resolveProjectDataDir` 落到 projects/ 下的独立键。
 */
export function resolveNoWorkspaceProjectPath(): string {
  return join(resolveMemoraHome(), NO_WORKSPACE_DIR_NAME);
}

/**
 * 旧版（≤ 宿主 0.16.0）运行时数据的来源目录 —— 迁移专用，读旧不写新。
 *
 * - 普通项目：旧版把运行时数据和配置混放在 `<工作区>/.memora`（= 配置目录）；
 * - **无工作区窗口（特例）**：旧版 `resolveWorkspacePath()` 回退 `homedir()`，再经旧
 *   `resolveProjectDataDir = join(projectPath, '.memora')` 得 `~/.memora`，而各存储还会
 *   再拼一次 `.memora` ⇒ 旧数据实际落在 `<用户数据根>/.memora`（默认即 `~/.memora/.memora`，
 *   如本机 `C:\Users\SJ\.memora\.memora\{sessions,rounds,memories.db}`）。
 *   新兜底根换成了 `<根>/no-workspace`，若照普通项目取 `<伪项目根>/.memora` 就永远认不到旧位置
 *   ⇒ 无工作区项目改用 `<用户数据根>/.memora` 作迁移源（同样只迁白名单运行时条目）。
 */
export function resolveLegacyRuntimeDataDir(projectPath: string): string {
  const canonical = canonicalProjectPath(projectPath);
  if (canonical === canonicalProjectPath(resolveNoWorkspaceProjectPath())) {
    return join(resolveMemoraHome(), PROJECT_CONFIG_DIR_NAME);
  }
  return resolveProjectConfigDir(projectPath);
}

/**
 * 解析图片附件目录绝对路径 —— `<数据目录>/attachments` 的唯一计算点。
 *
 * 消费双方同源（缺一即漂移）：宿主 `image_ingest` 落盘点写这里，
 * chatPanel 的 `localResourceRoots` 放行这里（悬停预览 `asWebviewUri` 指向它）。
 *
 * @param projectPath 项目/工作区根
 * @returns `<项目数据目录>/attachments`
 */
export function resolveAttachmentsDir(projectPath: string): string {
  return join(resolveProjectDataDir(projectPath), ATTACHMENTS_DIR_NAME);
}

/**
 * 解析图片附件的物理文件绝对路径 —— `<附件目录>/{sha256}.{ext}`。
 *
 * 写盘侧（`imageIngest`）的 mime 来自校验链嗅探结果，**必在支持集内**，故有一个
 * 返回 `string` 的重载；读盘侧（`imageCache` 预读）的 mime 来自持久化历史，
 * 可能是旧数据/未知类型，返回 `string | undefined` 让调用方跳过该条。
 *
 * @param projectPath 项目/工作区根
 * @param sha256 原图字节摘要（物理文件名，也是缓存键）
 * @param mime 图片 MIME（决定扩展名）
 * @returns 文件绝对路径；mime 不在支持集内时返回 undefined
 */
export function resolveAttachmentFilePath(
  projectPath: string,
  sha256: string,
  mime: ImageMime,
): string;
export function resolveAttachmentFilePath(
  projectPath: string,
  sha256: string,
  mime: string,
): string | undefined;
export function resolveAttachmentFilePath(
  projectPath: string,
  sha256: string,
  mime: string,
): string | undefined {
  const ext = EXT_BY_MIME[mime as ImageMime];
  return ext ? join(resolveAttachmentsDir(projectPath), `${sha256}.${ext}`) : undefined;
}

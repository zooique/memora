/**
 * 术语载体 · 同族扫描快照（drift gate · 离线可复现）
 *
 * 定位：
 *   `terminology-anchor-rules.md` 定义了 `step` 的词义（loop 内一次迭代）与任务表阵营
 *   （`PlanItem` / `planItem`）的分离纪律。但同一个词根会落在多种载体上——
 *   标识符 / 事件名 / CSS 类 / DOM 属性 / UI 文案 / 错误码 / 注释 / 文档正文 / 文件名。
 *   历史三次「同族半补丁」的共同根因都是**载体清单不完整**：
 *     ① `.prettierignore` 只挡一半；② 函数名改了、它产出的事件名没改；③ CHANGELOG 过度声明。
 *   本脚本把载体清单机械化：扫全仓 → 抽词根载体 → 锁集合。清单不再靠记性。
 *
 * 关键设计（四项，皆为「为什么这么做」）：
 *   1. **脚本是锚点的执行器，不是第二份例外清单**：`frozen` 集由
 *      `.trae/rules/terminology-anchor-rules.md` §3 表格**解析**得到，不硬编码在本文件。
 *      锚点改了扫描跟着改；解析失败**报错退出**（防「静默返回空集 → 门禁永远绿」）。
 *   2. **只锁「集合」，不锁「次数 / 文件列表」**：次数会因任何一次注释改动而漂移，
 *      锁次数 = 门禁天天红 = 必然被绕过。锁集合只对「新词出现」「旧词消失」报警。
 *   3. **不判断语义对错**：机械判定「这个词用的是不是任务表语义」做不到。本脚本的产出是
 *      **漂移可见性**——新增 / 消失必须被显式确认（更新 BASELINE，git diff 即审计痕迹）。
 *   4. **分层基线（code / text 各锁一份集合，不共用）**：文档 / 台账 / CHANGELOG / ADR 按
 *      「历史不改写」纪律**永久保留旧词**（`step_id` / `PlanStep` / `perStep`…）。若与代码共锁
 *      一份集合，旧词被历史层「续命」，于是 ①「旧词消失」对已正名词永不报警 ②旧词**复活进代码**
 *      也不报警（集合没变）——与「脚本扫自身」是**同一失效模式的另一个载体**（`SELF_REL` 的教训，
 *      历史层是第二个续命源）。故 code 层（`src` / `hosts` / `scripts` = 现行契约）单独锁集合：
 *      旧词从 code 消失 = 正名完成信号；旧词出现在 code = 回归报警（门禁的牙在此）。
 *   5. **`--changed` 是反馈环、不是第二判据（TERM-FDBK-1）**：只扫 git 变更文件、只报分层
 *      「新增词形」——部分扫描下「消失」无意义（未扫文件不在结果里，报消失 = 假红）。
 *      比对对象仍是同一份分层 BASELINE，判定规则零改动；git 清单拿不到则**报错退出**
 *      （静默空集 = 反馈环永远绿，与「解析失败报错」§1 同族失效模式）。
 *
 * 扫描的词根族：
 *   - `step`（正名族，术语锚点 §1）
 *   - `iteration` / `迭代` / `内循环`（§6 历史别名族：只可用于阅读理解，**禁用于命名新代码**）
 *
 * 载体形态：
 *   ASCII 标识符（驼峰 / 下划线，覆盖函数名、变量名、事件名、类型名）
 *   kebab 名（CSS 类、`data-*` 属性、文件名、目录名）
 *   中文词（`步骤` / `步级`；`第 N 步` 归一化为 `第N步`——N 是数字，不构成新载体）
 *
 * 范围边界与已知盲区（**不是**例外清单——不含逐词豁免）：
 *   - 录制 fixture 目录（`__tests__/fixtures/`）：内含当时的**真实输出**，改了即伪造证据。
 *   - 本脚本自身（`scripts/terminology-carrier-snapshot.ts`）：`BASELINE` 字面量会给自己续命，
 *     导致「旧词消失」检测结构性失效（只报新增不报消失）。
 *   - 依赖 / 版本库 / 构建产物 / 覆盖率 / 工具内部状态：node_modules · .git · dist · coverage · .workbuddy · .memora
 *   - 本地会话附件 `.trae/attachments/`（gitignore 的运行时派生 mcp-schemas）：非仓库载体，
 *     本地残留与否不得改变基线（见 `SKIP_REL_DIRS` 注释）
 *   - 🔴 **bare「步」词根不收**（2026-09-25 拍板接受的取舍，勿当漏洞重复报告）：「某步 / 该步 /
 *     逐步 / 多步」这类裸「步」**不在词根表内**——纳入会把「同步 / 进步 / 地步」等通用词全部卷进来，
 *     噪声即刻淹没门禁。代价：此类误用只能靠人眼（每轮审查顺手勘），门禁天然不管。
 *   - 🔴 **text 层是弱判据**：text（文档 / 台账 / CHANGELOG / ADR）按纪律保留旧词 → 旧词**复活进
 *     文档**不会报警（历史层续命仍在 text 层内）。强判据只在 code 层，文档层回归靠审查。
 *
 * 用法：
 *   npx tsx scripts/terminology-carrier-snapshot.ts           # 打印分类报表
 *   npx tsx scripts/terminology-carrier-snapshot.ts --json    # 输出 JSON（供工具消费）
 *   npx tsx scripts/terminology-carrier-snapshot.ts --check   # 与分层 BASELINE 比集合，漂移则 exit 1
 *   npx tsx scripts/terminology-carrier-snapshot.ts --changed # 增量：只扫 git 变更文件，只报分层新增词形（写文档后秒级自检）
 *
 * 验收：--check 下两层集合各自一致 → exit 0；有新增 / 消失 → 按层打印两边清单 + 可直接粘贴的 BASELINE，exit 1。
 *       --changed 下变更文件无新增词形 → exit 0；有 → 打印词形 + 样本文件，exit 1。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// ─── 路径与扫描范围 ───────────────────────────────

/** 仓库根（本文件位于 scripts/ 下，故向上一级） */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 术语锚点：冻结例外（§3）的唯一真理源，本脚本只解析、不复制 */
const ANCHOR_PATH = join(ROOT, '.trae', 'rules', 'terminology-anchor-rules.md');

/**
 * 本脚本自身的相对路径（正斜杠）。
 * 为什么必须排除自己：`BASELINE` 里的字面量本身就是「step 族 token」，
 * 若扫描自己 → 基线里的旧词永远被自己续命 → **「旧词消失」这条检测结构性失效**（只报新增不报消失）。
 * 本文件是门禁工具（元数据），不属于被纪律的载体对象。
 */
const SELF_REL = relative(ROOT, fileURLToPath(import.meta.url))
  .split('\\')
  .join('/');

/** 不进入扫描的目录名（依赖 / 版本库 / 构建产物 / 覆盖率 / 工具内部状态 / 宿主持久化） */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.workbuddy', '.memora']);

/**
 * 按相对路径排除的目录（正斜杠）：`.trae/attachments/` 是 `.gitignore` 挡掉的
 * Trae 会话附件（mcp-schemas 等运行时派生文件，不入库）——属工具产物而非仓库载体。
 * 本地是否残留附件不得改变基线，否则本地全绿、CI 洁净检出必报「消失」
 * （2026-12-19 实证：4 个外部工具词形被本地附件带进 BASELINE_TEXT，致 CI 治理门红）。
 */
const SKIP_REL_DIRS = new Set(['.trae/attachments']);

// ─── 扫描分层（code = 现行契约强判据 / text = 文档台账弱判据） ──────────────

/** 载体所属层：code = 现行代码契约；text = 文档 / 台账 / 历史档（含保留旧词） */
type Layer = 'code' | 'text';

/**
 * code 层路径前缀（正斜杠相对路径）：`src` / `hosts` / `scripts` 是**现行代码契约**——
 * 正名后的旧词不允许回到这里，故对其单独锁集合（回归即报警，见「关键设计 4」）。
 * 其余一切（docs / .trae / tasks / CHANGELOG / role-packs / 根配置 / .github）归 text 层。
 */
const CODE_PREFIXES: readonly string[] = ['src/', 'hosts/', 'scripts/'];

/** 全部层（遍历顺序固定，保证输出跨机可复现） */
const LAYERS: readonly Layer[] = ['code', 'text'];

/** 相对路径归层（前缀匹配；调用方须已把路径归一为正斜杠） */
function layerOf(relPath: string): Layer {
  return CODE_PREFIXES.some((p) => relPath.startsWith(p)) ? 'code' : 'text';
}

/** 参与扫描的文本后缀：术语载体可能出现在代码、文档、样式、配置四类文件中 */
const SCAN_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.css',
  '.html',
  '.vue',
  '.yml',
  '.yaml',
]);

// ─── 词根与载体抽取规则 ───────────────────────────

/** 命中即视为「本族载体」的词根（大小写不敏感） */
const ROOT_PATTERNS: readonly RegExp[] = [/step/i, /iteration/i, /迭代/, /内循环/];

/** 历史别名专用词根（仅用于报表分组；与 step 不重叠） */
const ALIAS_PATTERNS: readonly RegExp[] = [/iteration/i, /迭代/, /内循环/];

/** ASCII 标识符：驼峰 / 下划线 / $ —— 覆盖函数名、变量名、事件名、类型名 */
const ASCII_TOKEN_RE = /[A-Za-z_$][A-Za-z0-9_$]*/g;

/** kebab 名：CSS 类 / `data-*` 属性 / 文件名 / 目录名（如 `data-step-bucket`、`step-atomic-persistence`） */
const KEBAB_TOKEN_RE = /\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b/g;

/** 中文直配载体（「迭代」「内循环」同属历史别名族） */
const CJK_LITERALS: readonly string[] = ['步骤', '步级', '迭代', '内循环'];

/** 「第 N 步」的形态（N 为任意数字，归一化后不产生新载体） */
const CJK_ORDINAL_RE = /第\s*\d+\s*步/g;

/** 「第 N 步」的归一化 token */
const CJK_ORDINAL_TOKEN = '第N步';

/** 冻结例外解析阈值：§3 现有 6 个 step 词根例外，解析数骤降 = 小节格式被改坏，宁可报错也不放行 */
const MIN_FROZEN = 6;

/** 每个载体最多留几个命中文件样本（够定位即可，避免报表被单文件刷屏） */
const SAMPLE_FILE_LIMIT = 5;

// ─── 数据结构 ──────────────────────────────────

/** 载体形态 */
type CarrierKind = 'ascii' | 'kebab' | 'cjk';

/** 一个载体的扫描记录 */
interface Carrier {
  /** 载体词本身 */
  token: string;
  /** 载体形态 */
  kind: CarrierKind;
  /** 出现总次数（仅报表展示，不参与 --check 比对） */
  count: number;
  /** 各层命中次数（分层基线的事实来源：某层 > 0 即该层集合成员） */
  layerCount: Record<Layer, number>;
  /** 命中文件样本（相对仓库根，正斜杠），最多 SAMPLE_FILE_LIMIT 个 */
  sampleFiles: string[];
}

/** 一次完整扫描的结果 */
interface Snapshot {
  /** 冻结例外（自锚点 §3 解析） */
  frozen: string[];
  /** 扫描到的全部载体，按 token 码位排序（保证跨机可复现） */
  carriers: Carrier[];
}

/** 扫描累加器：token → 记录 */
const sink = new Map<string, Carrier>();

// ─── 词根判定 ──────────────────────────────────

/** 该 token 是否命中任一词根族 */
function matchesRoot(token: string): boolean {
  return ROOT_PATTERNS.some((re) => re.test(token));
}

/** 该 token 是否属于历史别名族（iteration / 迭代 / 内循环） */
function isAliasToken(token: string): boolean {
  return ALIAS_PATTERNS.some((re) => re.test(token));
}

/** 统计子串出现次数（中文词不参与正则分词，直接计数） */
function countOccurrences(text: string, needle: string): number {
  let n = 0;
  let at = text.indexOf(needle);
  while (at >= 0) {
    n += 1;
    at = text.indexOf(needle, at + needle.length);
  }
  return n;
}

/** 按码位排序（localeCompare 依赖 ICU，跨机可能不一致，故不用） */
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ─── 扫描实现 ──────────────────────────────────

/** 登记一次命中（layer 决定它计入哪层基线，见「关键设计 4」） */
function hit(token: string, kind: CarrierKind, layer: Layer, relPath: string, times = 1): void {
  let rec = sink.get(token);
  if (!rec) {
    rec = { token, kind, count: 0, layerCount: { code: 0, text: 0 }, sampleFiles: [] };
    sink.set(token, rec);
  }
  rec.count += times;
  rec.layerCount[layer] += times;
  if (rec.sampleFiles.length < SAMPLE_FILE_LIMIT && !rec.sampleFiles.includes(relPath)) {
    rec.sampleFiles.push(relPath);
  }
}

/** 从一段文本中抽取全部词根载体（文件名 / 目录名 / 文件正文都走这里） */
function collect(text: string, relPath: string, layer: Layer): void {
  for (const m of text.matchAll(ASCII_TOKEN_RE)) {
    if (matchesRoot(m[0])) hit(m[0], 'ascii', layer, relPath);
  }
  for (const m of text.matchAll(KEBAB_TOKEN_RE)) {
    if (matchesRoot(m[0])) hit(m[0], 'kebab', layer, relPath);
  }
  for (const lit of CJK_LITERALS) {
    const n = countOccurrences(text, lit);
    if (n > 0) hit(lit, 'cjk', layer, relPath, n);
  }
  const ordinals = text.match(CJK_ORDINAL_RE);
  if (ordinals && ordinals.length > 0)
    hit(CJK_ORDINAL_TOKEN, 'cjk', layer, relPath, ordinals.length);
}

/** 递归遍历仓库，抽取载体 */
function walk(dir: string): void {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      // 录制 fixture = 当时的真实输出，属证据而非纪律对象（改了即伪造证据）→ 整目录排除
      if (ent.name === 'fixtures' && dir.endsWith('__tests__')) continue;
      // 本地附件的运行时派生文件（见 SKIP_REL_DIRS 注释）→ 整目录排除
      if (SKIP_REL_DIRS.has(relative(ROOT, abs).split('\\').join('/'))) continue;
      walk(abs);
      continue;
    }
    if (!SCAN_EXTS.has(extname(ent.name))) continue;
    // 相对路径统一为正斜杠（Windows 下 path.relative 给反斜杠，会污染样本展示）
    const rel = relative(ROOT, abs).split('\\').join('/');
    if (rel === SELF_REL) continue; // 不扫自己（否则 BASELINE 字面量自续命 → 消失检测失效）
    const layer = layerOf(rel); // 归层：决定命中计入 code 还是 text 基线
    // 文件名与目录名本身也是载体（如 `step-atomic-persistence.md`），故对路径再跑一遍抽取
    collect(rel, rel, layer);
    let text: string;
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue; // 读不动（二进制 / 权限）就跳过，不因单个文件中断整轮扫描
    }
    collect(text, rel, layer);
  }
}

// ─── 增量扫描（--changed · 反馈环，非第二判据） ────────────

/**
 * 读取 git 变更文件清单（相对仓库根，正斜杠）：已跟踪文件相对 HEAD 的改动 + 未跟踪新文件。
 * 拿不到清单必须抛错——静默返回空集会让反馈环永远绿（同 §1「解析失败报错」的失效模式）。
 */
function listChangedFiles(): string[] {
  // git 默认对非 ASCII 路径做 `core.quotepath` 转义：加双引号 + 字节转八进制
  // （如 `tasks/\345\276\205\345\256\214...md`）。裸拿这份输出交给 extname → 后缀变成 `.md"`
  // → 不匹配 SCAN_EXTS → **中文路径文件被静默跳过**，增量模式对本仓大量中文文档恒假绿
  // （反馈环形同虚设）。关掉转义是根因修复；不做「剥引号」兜底——那只是把转义后的串洗回可用，
  // 转义本身仍在，属掩盖而非消除。
  const run = (args: string[]): string[] =>
    execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: ROOT, encoding: 'utf8' })
      .split('\n')
      .map((s) => s.split('\\').join('/').trim())
      .filter(Boolean);
  // staged + unstaged 相对 HEAD 的全部改动
  const tracked = run(['diff', '--name-only', 'HEAD']);
  // 未跟踪新文件（写文档/代码时的常见形态：还没 add）
  const untracked = run(['ls-files', '--others', '--exclude-standard']);
  return [...new Set([...tracked, ...untracked])];
}

/** 该相对路径是否落在与 walk() 相同的排除面（SKIP_DIRS / fixture / 自身） */
function isExcludedRel(rel: string): boolean {
  if (rel === SELF_REL) return true;
  if (rel.split('/').some((seg) => SKIP_DIRS.has(seg))) return true;
  for (const dir of SKIP_REL_DIRS) {
    if (rel === dir || rel.startsWith(`${dir}/`)) return true;
  }
  // 与 walk 同判据：__tests__ 目录下的 fixtures 整树是录制证据，不是纪律对象
  if (rel.includes('__tests__/fixtures/')) return true;
  return false;
}

/**
 * 增量快照：只扫给定变更文件，只登记这些文件里的载体。
 * frozen 置空——报表不消费（--changed 走自己的输出），比对只用分层 BASELINE。
 */
function buildChangedSnapshot(relPaths: string[]): { snapshot: Snapshot; scanned: number } {
  sink.clear();
  let scanned = 0;
  for (const rel of relPaths) {
    if (!SCAN_EXTS.has(extname(rel)) || isExcludedRel(rel)) continue;
    const abs = join(ROOT, rel);
    if (!existsSync(abs)) continue; // 已删除文件：无内容可扫（walk 同款不中断）
    const layer = layerOf(rel);
    collect(rel, rel, layer); // 文件名 / 目录名本身也是载体
    let text: string;
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    collect(text, rel, layer);
    scanned += 1;
  }
  const carriers = [...sink.values()];
  for (const c of carriers) c.sampleFiles.sort(byCodeUnit);
  carriers.sort((a, b) => byCodeUnit(a.token, b.token));
  return { snapshot: { frozen: [], carriers }, scanned };
}

/**
 * `--changed` 模式主流程：变更文件 → 分层新增词形 → 有则 exit 1。
 * 只报「新增」不报「消失」——部分扫描下未扫文件不在结果里，报消失 = 假红（见 §5）。
 * 不打印可粘贴 BASELINE：基线更新仍走完整 `--check`（反馈环只指路，不代替门禁裁决）。
 */
function runChangedMode(): void {
  let changed: string[];
  try {
    changed = listChangedFiles();
  } catch (err) {
    console.error(`❌ [--changed] git 变更清单获取失败（禁止静默空集）：${(err as Error).message}`);
    process.exit(1);
  }
  if (changed.length === 0) {
    console.log('✅ [--changed] 工作区无变更文件');
    return;
  }
  const { snapshot, scanned } = buildChangedSnapshot(changed);
  let totalAdded = 0;
  for (const layer of LAYERS) {
    const current = new Set(layerTokenSet(snapshot, layer));
    const baselineSet = new Set(BASELINE_BY_LAYER[layer]);
    const added = [...current].filter((t) => !baselineSet.has(t)).sort(byCodeUnit);
    if (added.length === 0) continue;
    totalAdded += added.length;
    console.log(`\n❌ [--changed] ${layer} 层新增词形 ${added.length} 个：`);
    for (const t of added) {
      const rec = snapshot.carriers.find((c) => c.token === t);
      console.log(`  + ${t}  ${rec?.sampleFiles.join(', ') ?? ''}`);
    }
  }
  if (totalAdded > 0) {
    console.log(
      '\n逐词确认语义（新机制 or 旧词误用），确认后跑完整门禁 npm run terminology:check 更新基线。\n',
    );
    process.exit(1);
  }
  console.log(`\n✅ [--changed] 变更文件无分层新增词形（扫了 ${scanned} 个文件）\n`);
}

// ─── 锚点解析（冻结例外） ─────────────────────────

/**
 * 从锚点 §3 表格解析冻结例外标识符。
 *
 * 为什么不硬编码：例外清单是锚点的**定案**。脚本若自带一份，两处会各自漂移
 * （锚点加了例外而门禁不知道；门禁删了例外而锚点仍是真理源）。
 * 解析失败必须抛错——静默返回空集会让硬闸退化成「永远绿」。
 */
function parseFrozenFromAnchor(): string[] {
  const md = readFileSync(ANCHOR_PATH, 'utf8');
  const lines = md.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith('## 3.'));
  if (start < 0) {
    throw new Error(`锚点未找到「## 3. 」小节标题，格式可能已变：${ANCHOR_PATH}`);
  }
  const cells: string[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.startsWith('## ')) break; // 下一小节，§3 结束
    if (!line.startsWith('|')) continue;
    // 「| 名字 | 含义 | 原因 |」→ 取第 1 格
    const firstCell = line.slice(1).split('|')[0]!;
    if (/^[\s:|-]+$/.test(firstCell)) continue; // 表头分隔行 | --- | --- |
    if (firstCell.trim() === '名字') continue; // 表头行
    cells.push(firstCell);
  }
  if (cells.length === 0) {
    throw new Error(`锚点 §3 未解析到任何表格行：${ANCHOR_PATH}`);
  }
  const ids = new Set<string>();
  for (const cell of cells) {
    // 只取反引号包裹的标识符（自然语言描述不参与，避免把散文当例外）
    for (const m of cell.matchAll(/`([^`]+)`/g)) {
      if (matchesRoot(m[1]!)) ids.add(m[1]!);
    }
  }
  if (ids.size < MIN_FROZEN) {
    throw new Error(
      `锚点 §3 仅解析到 ${ids.size} 个词根例外（期望 ≥${MIN_FROZEN}），请核对小节表格格式：${ANCHOR_PATH}`,
    );
  }
  return [...ids].sort(byCodeUnit);
}

// ─── 快照构建 ──────────────────────────────────

function buildSnapshot(): Snapshot {
  sink.clear();
  walk(ROOT);
  const carriers = [...sink.values()];
  for (const c of carriers) c.sampleFiles.sort(byCodeUnit); // 样本顺序跨机稳定
  carriers.sort((a, b) => byCodeUnit(a.token, b.token));
  return { frozen: parseFrozenFromAnchor(), carriers };
}

/** 取某层的集合形态（--check 的比对载体：只集合，不含次数与文件；分层比对见「关键设计 4」） */
function layerTokenSet(s: Snapshot, layer: Layer): string[] {
  return s.carriers.filter((c) => c.layerCount[layer] > 0).map((c) => c.token);
}

// ─── 分层基准集合（--check 按层比对）──────────────────
// 说明：本常量是「载体集合基线」，不是「目标值 / 白名单」——它不判定语义对错，
//       只记录「当下存在的全部词根载体」。任何新增 / 消失都会让 --check 变红，
//       改动者需显式确认语义（是新机制？还是新代码误用了旧词？）并在此更新，git diff 即审计痕迹。
// 分层理由见「关键设计 4」：code 层是现行契约（强判据），text 层含按纪律保留旧词的历史档（弱判据）。
// 两份数组的并集 = 全部载体（每词可同时属多层）；漂移时 --check 会打印可直接粘贴的分层清单。
const BASELINE_CODE: readonly string[] = [
  'ALL_STEPS',
  'DEFAULT_MAX_ITERATIONS',
  'DEFAULT_MAX_ITERATIONS_REACHED_MARK',
  // 步骤超时判据（2026-12-13 · GATE-STEP-TIMEOUT-NO-SETTLE-1）：`scripts/lib/stepTimeout.mjs`
  // 的常量 / 文件名与两入口的消费点，指的是「门禁或全量运行的单个命令步骤」，「非」任务表语义 ⇒ 补基线。
  'DEFAULT_STEP_TIMEOUT_MS',
  'MAX_STEP_BUDGET',
  'MAX_TOOL_STEP_LIMIT',
  'MEMORA_GATE_STEP_TIMEOUT_MS',
  'MIN_STEP_BUDGET',
  'MULTI_STEP_PATTERNS',
  'MULTI_STEP_REASONINGS',
  'MultiStepReasoning',
  'SECONDARY_HOST_STEPS',
  'STEP',
  'STEP_TIMEOUT_MS',
  'STEP_TIMEOUT_ENV',
  'Step',
  '_emitStepBoundary',
  'a1b2c3d4-step-1',
  'alignment-iteration',
  'animation-iteration-count',
  // 门禁流水线语义（同族：ALL_STEPS / SECONDARY_HOST_STEPS，2026-10-18 已登记）：
  // `scripts/local-ci.mjs` 的步骤定义表态校验族：assertStepsDeclareTestLock = 校验 holdsTestLock
  // 显式声明；assertStepsDeclareKernelDist = 校验 readsKernelDist 显式声明（2026-12-14 补）；
  // selfCheck* = 各自校验器的自检；undeclaredStep = 自检里抹掉字段的门禁步骤副本。
  // 均非任务表语义，2026-11-11 立基线 / 12-14 补第二项
  'assertStepsDeclareKernelDist',
  'assertStepsDeclareTestLock',
  'c9d0e1f2-step-3',
  'cachedAtIteration',
  'currentIteration',
  'currentStep',
  'data-step-bucket',
  'e5f6a7b8-step-2',
  'earliest_steps',
  'emitMaxIterationsReached',
  'findEarliestSteps',
  'handleIteration',
  'handleIterationResult',
  'inAutonomousStep',
  'isInAutonomousStep',
  'iteration',
  'iterations',
  'maxIterations',
  'maxIterationsReached',
  'multiStepReasoning',
  'new-step',
  'old-step',
  // IMG-2 第 3 子块的粘贴用例辅助函数名（判据层面是**假阳性**：`p-a-steP-ng` 只是
  // 「paste」+「Png」跨词界拼出的 `step` 子串，语义与 loop 迭代无关），2026-10-28 补基线
  'pastePng',
  'per-step',
  'posByStep',
  'resolveMultiStepReasoning',
  'resolveStepBudget',
  'resolveToolStepLimit',
  'roundStepIndex',
  'runIteration',
  'runIterationLoop',
  'runStep',
  'selectSteps',
  // 同上门禁流水线语义：`selectSteps()` = 按 preset 从 ALL_STEPS 选门禁步骤；
  // `selfCheckStepLockGuard()` = 步骤锁表态校验器自检，2026-11-11 补基线
  'selfCheckStepLockGuard',
  'step',
  'step$',
  'step-0',
  'step-1',
  'step-active-1',
  'step-atomic-persistence',
  // 2026-11-17：工作台「逐步输出」提示的英文短语（step 阵营，非任务表语义）
  'step-by-step',
  // 2026-12-17 · DELIVERY-COMPLETE-1：`RoundDeliveryVerdict` 的枚举值 `'step-limit'`（交付停在
  // 「步数撞顶」这一因），是判据取值、非任务表语义 ⇒ 补基线。
  'step-limit',
  'step-pending-2',
  'step-timeout',
  'step0',
  'step1',
  'step2',
  'step6',
  'step9',
  'stepBoundary',
  'stepTimeout',
  'stepBucket',
  'stepBudget',
  'stepCount',
  'stepIndex',
  'step_boundary',
  // `stepped` 曾因收回文案「the assistant has stepped back」在此补基线；该文案 2026-11-19
  // 随收回整链作废，code 层已无载体 ⇒ 同步移除本层基线项（text 层因历史文档引用仍保留）。
  'steps',
  'toolIdsInStep',
  'toolStepLimit',
  // 同上门禁流水线语义：自检中抹掉 holdsTestLock 的那份门禁步骤副本，2026-11-11 补基线
  'undeclaredStep',
  'verify-step-timeout',
  'withStepIndex',
  '步骤',
  '第N步',
  '迭代',
  // 2026-12-16 补基线（G5「步数撞顶进轮终态」那批的自有符号）：`step_limit` 指内核迭代上限
  // （与 `MAX_STEP_BUDGET` / `MAX_TOOL_STEP_LIMIT` 同族），不是「任务表步骤」；`r-step` 是
  // roundId 的既有形态（测试夹具）。语义无误，补基线。
  'STEP_LIMIT_SUFFIX',
  'r-step',
  'stepLimit',
  'stepLimitEvidence',
  'step_limit',
  'step_limit_reached',
];
const BASELINE_TEXT: readonly string[] = [
  'ALL_STEPS',
  'DEFAULT_MAX_ITERATIONS',
  // stepTimeout.mjs 头部「阈值取值」与测试 SOP §3 引用该常量名说明 15→20 分钟依据，属 text 层
  // 对现行符号的引用非误用，2026-12-18 补基线（code 层同符号已在册，见 GATE-HOST-TEST-BUDGET-1）
  'DEFAULT_STEP_TIMEOUT_MS',
  // 台账 RUN-COMMAND-WIN-QUOTE-1 如实引用本常量说明顿号信号误判真因，属 text 层对现行符号的合法引用
  // （code 层已在册），2026-12-23 补基线
  'MULTI_STEP_PATTERNS',
  // loop.ts 现行方法名（触顶收尾消费点）：审查方案文档 §10.2 合法引用其「不消费 command-result」
  // 语义以说明修复范围，属 text 层对现行符号的引用非误用，2026-12-13 补基线（code 层 468 行已在册）
  'emitMaxIterationsReached',
  // 台账 IMG-2 第 4 子块④ 点名引用的改名前旧词（「ImageRejectStep 撞车 → ImageRejectStage」的历史
  // 事实陈述），属 text 层「引用历史」非误用，2026-10-28 补基线
  'ImageRejectStep',
  // 2026-12-21 本层移出四个载体（同批：`MAX_STEP_BUDGET` / `MIN_STEP_BUDGET` / `meetingSteps` /
  // `stepGroup`）：唯一引用它们的文档是 `.trae/documents/评估-memora设计质量-20260910.md` 与
  // `qa-折叠块收敛-设计.md`，已在文档瘦身第二批（`1c81362c`）整篇裁走。语义确认：前两个是
  // `src/role-pack/strategyKeys.ts` 的现行常量（code 层仍在册），后两个是已退役的会话步骤词，
  // 属「文档不再引用」而非「符号消失」。
  // 现行 TS 类型名（src/role-pack/strategyResolver.ts）：text 层命中的是文档对现行类型的合法引用，
  // 非退役旧词、长期在册（词边界改造方案已于 2026-10-07 证伪销项，无迁移预期），2026-10-07 补基线
  'MultiStepReasoning',
  'PlanStep',
  'PlanStepDto',
  // 台账 ALIGN-DOC-1 点名引用的门禁常量（local-ci 流水线语义，与 ALL_STEPS 同族），2026-10-18 补基线
  'SECONDARY_HOST_STEPS',
  'STEP',
  'STEP_DESC_MAX_CHARS',
  'STEP_LOG_CAP',
  'STEP_LOG_PER_STEP_LIMIT',
  'STEP_NOT_FOUND',
  'STEP_STATUS_LABEL',
  'STEP_TIMEOUT_MS',
  'Step',
  '_emitIterationBoundary',
  '_emitStepBoundary',
  '_maybeEmitStepBoundary',
  // P1 双轨设施：step 阵营合法词（按 loop 迭代归属，非任务表语义），2026-10-06 补基线
  '_settleStepOutcomeObservations',
  'a1b2c3d4-step-1',
  'animation-iteration-count',
  'appendPlanStep',
  // 台账 / flake SOP 对门禁步骤表态校验族的合法引用（非任务表语义），2026-11-11 立基线 / 12-14 补第二项
  'assertStepsDeclareKernelDist',
  'assertStepsDeclareTestLock',
  'block__step',
  'completeStep',
  'currentIteration',
  'currentStep',
  'currentPlanSteps',
  'data-step',
  'data-step-bucket',
  'earliest_steps',
  'ensureActiveStep',
  // 内核私有方法名（src/agent/loop.ts）：text 层命中的是审查报告对现行实现名的合法引用，2026-10-16 补基线
  'findEarliestSteps',
  'getActiveStepMeta',
  'handleIteration',
  'handleIterationResult',
  // 内核现行生产标识符（loop.ts 私有字段 inAutonomousStep + getter isInAutonomousStep，
  // 消费者 = agent.ts resumeExecution 预判短路；原并列消费 canContinueWithoutInput 已于
  // 2026-10-19 PUB-API-PRUNE-5 删除）：text 层命中为台账 ARCH-GAP-F1
  // 条目对现行实现名的合法引用，2026-10-17 补基线（非旧词误用）
  'inAutonomousStep',
  'insertStepInOrder',
  'isInAutonomousStep',
  'iteration',
  'iterationBoundary',
  'iteration_boundary',
  'maxIterations',
  'multiStepReasoning',
  'nextStep',
  // 台账 IMG-2 第 13 子块收据里的粘贴夹具默认名（text 层引用既有测试标识符，非误用），2026-10-28 补基线
  'pastePng',
  'per-step',
  'perStep',
  'plan-step',
  'planStepId',
  // dsh 插件事件名（agent/pre-step）：text 层命中的是 dsh 方案文档/ADR 对真实事件名的合法引用，2026-10-16 补基线
  'pre-step',
  'resolveMultiStepReasoning',
  'resolveStepBudget',
  'resolveToolStepLimit',
  // 手机仓轮卡 banner key（memora-mobile round_card 的 ValueKey）：台账 DEVICE-TEST-SKIP
  // 首批收口推演链点名引用该 key，属 text 层跨仓现行符号引用非误用，2026-12-18 补基线
  'round-step-limit',
  'roundStepIndex',
  'runIterationLoop',
  'runStepSequence',
  'runStep',
  'step-timeout',
  'stepTimeout',
  // 台账 / flake SOP 对 `selectSteps()`（按 preset 选门禁步骤）与 `selfCheckStepLockGuard()`
  // （步骤锁表态校验器自检）的合法引用，2026-11-11 补基线
  'selectSteps',
  'selfCheckStepLockGuard',
  'step',
  'step-atomic-persistence',
  'step-boundary',
  'step-end',
  // 2026-12-17 · DELIVERY-COMPLETE-1 的文档引用：CHANGELOG / 随包手册 / 升级指南在描述判据时写
  // `step-limit`（枚举值）与 `step_limit`（宿主同族投影 `ReplyIncompleteness` 的取值）⇒ 属引用现行符号。
  'step-limit',
  'step1',
  'step2',
  'step5',
  'stepBoundary',
  'stepBucket',
  'stepBudget',
  'stepContainerFor',
  'stepIndex',
  // 2026-12-18 补基线（step_limit 专用文案批）：手机侧函数名，台账 DELIVERY-COMPLETE-1 引用
  'stepLimitNotice',
  'stepLogLenBefore',
  // P1 双轨设施：step 阵营合法词（按 loop 迭代归属，非任务表语义），2026-10-06 补基线
  'stepOutcomes',
  // B4 退役设施：code 层已物理删除，text 层为退役清单历史档引用（方案/台账/CHANGELOG），2026-10-06 补基线
  'stepBlockedDisagreements',
  'stepUnreportedOutcomes',
  'step_boundary',
  'step_id',
  // 历史巡检记录仍引用旧文案「the assistant has stepped back」，
  // `stepped` 是动词过去式、非 step 语义；text 层按「历史不改写」纪律保留该基线项。
  // 对应 code 层项已随收回文案作废而移除——两层基线各自独立，勿同步增删。
  'stepped',
  'steps',
  // 2026-11-23 移除一项：对应的术语统一历史档已按文档处置删除（内容全并入术语锚点，
  // 见 archive/9.0.0-kernel.md 的 DOC-ZERO-REF-1 处置收据）⇒ 该载体随文件消失，非「历史档被改写」。
  // ⚠️ 勿把该文件名写回本文件：本文件虽被本脚本自排除（`SELF_REL`），却在 `docs:dangling`
  //    的 `.ts` 扫描面内——不带处置词的裸文件名会被判成「已删文档的残留引用」。
  'toolStep',
  'toolStepLimit',
  'updatePlanStepStatus',
  'updateStep',
  'verify-step-timeout',
  'withStepIndex',
  '内循环',
  '步级',
  '步骤',
  '第N步',
  '迭代',
  // 2026-12-16 补基线（同一次 G5 批的文档引用）：台账与规则文档在引用该批符号时的 `STEP_LIMIT_SUFFIX`
  // / `step_limit_reached` 属「引用现行符号」；`_Step` 出现在构建产物与外部工具链命名中，非任务表语义。
  // 2026-12-19 清理：上一轮基线还混入了 `multi-step` / `step_index` / `resolve_recorded_step` /
  // `verify_recorded_step`——它们只来自本地 `.trae/attachments/` 的 mcp-schemas（gitignore 的运行时派生
  // 文件），已改由 SKIP_REL_DIRS 整目录排除并移出基线；本地全绿 CI 洁净检出报「消失 4」的假绿根因。
  'STEP_LIMIT_SUFFIX',
  '_Step',
  'step_limit',
  'step_limit_reached',
];

// ─── 输出 ──────────────────────────────────────

/** 打印人类可读报表（分组：冻结例外 / 历史别名族 / step 正名族） */
function printReport(s: Snapshot): void {
  const frozenSet = new Set(s.frozen);
  const frozen = s.carriers.filter((c) => frozenSet.has(c.token));
  const alias = s.carriers.filter((c) => !frozenSet.has(c.token) && isAliasToken(c.token));
  const main = s.carriers.filter((c) => !frozenSet.has(c.token) && !isAliasToken(c.token));

  console.log('\n📐 术语载体 · 同族扫描\n');
  console.log(`扫描根：${ROOT}`);
  // 分层汇总：code / text 各自的集合规模（分层基线的事实来源，见「关键设计 4」）
  const layerSizes = LAYERS.map((l) => `${l} 层 ${layerTokenSet(s, l).length}`).join(' · ');
  console.log(
    `载体总数：${s.carriers.length}（正名族 ${main.length} · 别名族 ${alias.length} · 冻结例外 ${frozen.length}）｜分层：${layerSizes}`,
  );

  const dump = (title: string, list: Carrier[]): void => {
    console.log(`\n── ${title}（${list.length}）──`);
    for (const c of list) {
      console.log(
        `  ${c.token.padEnd(34)} ${c.kind.padEnd(6)} ${String(c.count).padStart(5)} 处  (code ${c.layerCount.code} / text ${c.layerCount.text})  ${c.sampleFiles.join(', ')}`,
      );
    }
  };

  dump('step 正名族（§1：loop 内一次迭代）', main);
  dump('历史别名族（§6：仅供阅读理解，禁用于命名新代码）', alias);
  dump('冻结例外（锚点 §3 派生）', frozen);

  // 僵尸例外：登记在锚点却已在本仓消失 —— 属「过度放行」，故仅告警不失败
  const present = new Set(s.carriers.map((c) => c.token));
  const stale = s.frozen.filter((t) => !present.has(t));
  if (stale.length > 0) {
    console.log(`\n⚠️  锚点 §3 登记但全仓未命中（例外已僵尸，可考虑清理）：${stale.join(', ')}`);
  }
  console.log('');
}

/** 生成可直接粘贴进本文件的分层 BASELINE 字面量（省去手抄，杜绝抄错） */
function baselineLiteral(name: string, tokens: readonly string[]): string {
  const body = tokens.map((t) => `  '${t}',`).join('\n');
  return `const ${name}: readonly string[] = [\n${body}\n];`;
}

/** 各层基线的取数口（layer → 基线集合；与 layerTokenSet 合成逐层比对的两端） */
const BASELINE_BY_LAYER: Record<Layer, readonly string[]> = {
  code: BASELINE_CODE,
  text: BASELINE_TEXT,
};

function main(): void {
  const argv = process.argv.slice(2);

  // --changed 是独立反馈环（只读不改判据），先于其余模式处理并返回
  if (argv.includes('--changed')) {
    runChangedMode();
    return;
  }

  const snapshot = buildSnapshot();

  if (argv.includes('--json')) {
    console.log(JSON.stringify(snapshot, null, 2));
    return;
  }

  // --check 是门禁模式：逐层比集合（分层基线见「关键设计 4」），只输出裁决与漂移清单
  if (!argv.includes('--check')) {
    printReport(snapshot);
    return;
  }

  let drifted = false; // 任一层漂移即整体失败
  const literals: string[] = []; // 漂移时收集各层可粘贴基线
  for (const layer of LAYERS) {
    const current = layerTokenSet(snapshot, layer);
    const currentSet = new Set(current);
    const baseline = BASELINE_BY_LAYER[layer];
    const baselineSet = new Set(baseline);
    const added = current.filter((t) => !baselineSet.has(t));
    const removed = baseline.filter((t) => !currentSet.has(t));

    if (added.length === 0 && removed.length === 0) {
      console.log(`✅ ${layer} 层集合无漂移（${current.length} 个载体）`);
      continue;
    }

    drifted = true;
    console.log(`\n❌ ${layer} 层漂移：新增 ${added.length} / 消失 ${removed.length}`);
    if (added.length > 0) {
      console.log(
        layer === 'code'
          ? '【新增·code】先判断：新机制引入的新词，还是**旧词复活**/新代码误用 step 表示任务表语义（§4.1）？'
          : '【新增·text】多为文档新提及旧词；确认是「引用历史」还是「误用」再更新基线',
      );
      for (const t of added) console.log(`  + ${t}`);
    }
    if (removed.length > 0) {
      console.log(
        layer === 'code'
          ? '【消失·code】确认正名是否彻底：旧载体没清干净，还是本次确实移除？'
          : '【消失·text】历史档按纪律不改写，消失通常意味着文档被重写——确认非误删历史记录',
      );
      for (const t of removed) console.log(`  - ${t}`);
    }
    literals.push(baselineLiteral(layer === 'code' ? 'BASELINE_CODE' : 'BASELINE_TEXT', current));
  }

  if (!drifted) {
    console.log(`\n✅ 术语载体集合无漂移（冻结例外 ${snapshot.frozen.length} 个）\n`);
    return;
  }

  console.log('\n确认语义无误后，把本文件的分层 BASELINE 更新为：\n');
  console.log(literals.join('\n\n'));
  console.log('');
  process.exit(1);
}

main();

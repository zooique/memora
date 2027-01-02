/**
 * 公开成员面登记守卫（PUBLIC-MEMBER-SURFACE-1）——`publicApiSurfaceGuard` 的成员级姊妹守卫。
 *
 * 立此守卫的血训：成员级守卫缺失曾让两类伤潜伏到 major 窗口才被人工审查揪出——
 * ① no-op 谎报方法（`SessionManager.flushNow` / `flushOnShutdown`，宣称落盘实为清脏，
 *    2026-10-14 随 CHKPT-2 才删）；② 零读取僵尸字段（检查点 goal 三字段，2026-10-15
 *    随 GOAL-DRIFT-1 才删）。两者都是「符号活着、语义说谎」，导出名级守卫全程绿灯。
 *
 * 判据：`src/index.ts` 每个 class / interface / enum / const 对象导出的**公开实例成员清单**
 * 冻结于本文件 EXPECTED——增删即红。**红 ≠ 错**：须人工定性（新成员是真能力还是 no-op 谎报？
 * 删除是纠谎还是误删？按 legacy-contract-audit-rules §3.2.1 三条件裁决）后**显式更新 EXPECTED**。
 * 更新基线 = 审查结论落点；改本文件即登记，不存在无审查覆盖路径。
 *
 * 与 publicApiSurfaceGuard 分工：彼管「哪些符号可挂面」（导出名级），本管「挂面符号有哪些成员」（成员级）。
 *
 * 🔴 **可达成员面（2026-10-27 补 · 闭合 5.1.0 遗留）**：本守卫原只遍历 `src/index.ts` 的**导出符号**
 *   ⇒ **不挂导出面、但经公开成员对消费者可达的类完全不在射程**。实证：`SecurityGuard` 类**未**从
 *   `src/index.ts` 导出（5.1.0 CHANGELOG 明写「未导出」），但 `Agent.get security` 返回它 ⇒
 *   消费者拿得到 `agent.security.setConfirmWrites(...)` / `setConfirmScripts(...)` / `setAllowedPaths(...)`
 *   （宿主 `settingsPanel.ts` / `assemble.ts` 真实在用），而 5.1.0 新增的
 *   `requestToolCallConfirmation` 也在该面上——**删改这些方法，任何闸门都不会红**。
 *   ⇒ 新增「可达成员类型」层（`REACHABLE_MEMBERS`）：从已登记符号的**成员返回类型**出发，
 *   解析其公开成员并冻结；增删同样即红。
 *
 * 已知边界（诚实登记，勿默认为已覆盖）：本守卫只管**清单**、不管**活性**——
 * 成员存在于清单但零消费（僵尸出口形态）不在射程内，活性由 legacy-contract-audit-rules §4
 * 人工审查 + 文档对账覆盖；本守卫的价值是把「成员增删」从静默动作变成必过审查的红灯。
 * ⚠️ 可达层只覆盖**直接返回类型**（getter / 方法返回类型为 class/interface 且不在导出面）；
 *   经数组/Map/联合/泛型间接可达的类型**不在射程**（如 `get memory(): MemoryInspector | null` 中的
 *   `MemoryInspector` 本身**不在导出面**、亦不在本层冻结表内 —— 该缺口诚实登记，见下）。
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/** 仓库根：本文件位于 src/__tests__/，向上两级 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** 包入口真源：公开面的唯一定义处 */
const INDEX_TS = join(ROOT, 'src', 'index.ts');
/** 消费面扫描根：宿主 + 脚本（与姊妹守卫 publicApiSurfaceGuard 同值，口径一致） */
const CONSUMER_ROOTS = [join(ROOT, 'hosts'), join(ROOT, 'scripts')];

/** 用 TS 编译器 API 解析单文件 AST（正则解析在多行声明/重载上必埋坑，弃用） */
function parseAst(full: string, text: string): ts.SourceFile {
  return ts.createSourceFile(full, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
}

/** '@/a/b.js' → src/a/b.ts（包内 @ 别名）；非别名返回 null */
function resolveAlias(spec: string): string | null {
  if (!spec.startsWith('@/')) return null;
  return join(ROOT, 'src', spec.slice(2).replace(/\.js$/, '.ts'));
}

/**
 * 在文件 AST 中按名找声明：class / interface / enum / const 对象字面量；
 * 未命中时跟随 re-export（`export type { A } from ...`）递归到源模块（限深防环）。
 * 返回 null = 纯函数/常量等无成员面的导出（向 A 已由 publicApiSurfaceGuard 覆盖，本守卫跳过）。
 */
function findDecl(
  sf: ts.SourceFile,
  name: string,
  depth = 0,
): { kind: string; decl: ts.Node } | null {
  if (depth > 4) return null;
  for (const st of sf.statements) {
    // export const X = { ... } as const → 对象字面量形态（ToolErrorCode / LOOP_CONSTANTS 同族）
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || d.name.text !== name || !d.initializer) continue;
        let init: ts.Expression = d.initializer;
        if (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression;
        if (ts.isObjectLiteralExpression(init)) return { kind: 'object', decl: init };
        return { kind: 'other', decl: d };
      }
      continue;
    }
    // 命名声明（class/interface/enum/function…）取名比对；无名语句跳过
    const named = st as ts.DeclarationStatement;
    const n = named.name && ts.isIdentifier(named.name) ? named.name.text : null;
    if (n === name) {
      if (ts.isClassDeclaration(st)) return { kind: 'class', decl: st };
      if (ts.isInterfaceDeclaration(st)) return { kind: 'interface', decl: st };
      if (ts.isEnumDeclaration(st)) return { kind: 'enum', decl: st };
      return { kind: 'other', decl: st };
    }
    // re-export 跟随：export { B as C } from '...'（as 前为源名，as 后为公开名）
    if (
      ts.isExportDeclaration(st) &&
      st.moduleSpecifier &&
      st.exportClause &&
      ts.isNamedExports(st.exportClause)
    ) {
      for (const el of st.exportClause.elements) {
        const srcName = (el.propertyName ?? el.name).text;
        if (el.name.text !== name && srcName !== name) continue;
        const target = resolveAlias((st.moduleSpecifier as ts.StringLiteral).text);
        if (target && existsSync(target)) {
          const found = findDecl(
            parseAst(target, readFileSync(target, 'utf8')),
            srcName,
            depth + 1,
          );
          if (found) return found;
        }
      }
    }
  }
  return null;
}

/**
 * 提取声明的公开实例成员名：排 private / protected / `#` 私有字段 / 构造器；
 * 方法重载去重（Set）；getter 记 `get x`、setter 记 `set x`（与属性名 `x` 区分，防清单撞名）。
 */
function collectMembers(kind: string, decl: ts.Node): string[] {
  const names = new Set<string>();
  const add = (n?: string, prefix = '') => {
    if (n) names.add(prefix + n);
  };
  if (kind === 'enum') {
    for (const m of (decl as ts.EnumDeclaration).members) {
      if (m.name && ts.isIdentifier(m.name)) add(m.name.text);
    }
    return [...names].sort();
  }
  if (kind === 'object') {
    // const 对象字面量：取属性键（普通 / shorthand / 字符串字面量），跳过方法与展开
    for (const p of (decl as ts.ObjectLiteralExpression).properties) {
      if (ts.isPropertyAssignment(p)) {
        const kn = p.name;
        if (ts.isIdentifier(kn)) add(kn.text);
        else if (ts.isStringLiteral(kn)) add(kn.text);
      } else if (ts.isShorthandPropertyAssignment(p)) {
        add(p.name.text);
      }
    }
    return [...names].sort();
  }
  for (const m of (decl as ts.ClassDeclaration | ts.InterfaceDeclaration).members) {
    const mods = ts.canHaveModifiers(m) ? ts.getModifiers(m) || [] : [];
    const nonPublic = mods.some(
      (x) => x.kind === ts.SyntaxKind.PrivateKeyword || x.kind === ts.SyntaxKind.ProtectedKeyword,
    );
    if (nonPublic) continue;
    if (ts.isConstructorDeclaration(m)) continue;
    if (!m.name) continue;
    if (ts.isPrivateIdentifier(m.name)) continue;
    if (!ts.isIdentifier(m.name)) continue;
    const n = m.name.text;
    if (ts.isMethodDeclaration(m) || ts.isMethodSignature(m)) add(n);
    else if (ts.isGetAccessorDeclaration(m)) add(n, 'get ');
    else if (ts.isSetAccessorDeclaration(m)) add(n, 'set ');
    else add(n);
  }
  return [...names].sort();
}

/** 收集 index.ts 全部具名导出（公开名 → 源模块说明符） */
function parseIndexExports(): { name: string; module: string }[] {
  const sf = parseAst(INDEX_TS, readFileSync(INDEX_TS, 'utf8'));
  const out: { name: string; module: string }[] = [];
  for (const st of sf.statements) {
    if (!ts.isExportDeclaration(st) || !st.exportClause || !st.moduleSpecifier) continue;
    if (!ts.isNamedExports(st.exportClause)) continue;
    const mod = (st.moduleSpecifier as ts.StringLiteral).text;
    for (const el of st.exportClause.elements) out.push({ name: el.name.text, module: mod });
  }
  return out;
}

/** 实际成员面：导出符号 → { kind, members }（纯函数导出无成员面，不入账） */
function collectActualSurface(): Record<string, { kind: string; members: string[] }> {
  const actual: Record<string, { kind: string; members: string[] }> = {};
  const fileCache = new Map<string, ts.SourceFile>();
  for (const { name, module } of parseIndexExports()) {
    const file = resolveAlias(module);
    if (!file || !existsSync(file)) continue;
    if (!fileCache.has(file)) fileCache.set(file, parseAst(file, readFileSync(file, 'utf8')));
    const found = findDecl(fileCache.get(file)!, name);
    if (!found || found.kind === 'other') continue;
    actual[name] = { kind: found.kind, members: collectMembers(found.kind, found.decl) };
  }
  return actual;
}

/**
 * 可达成员类型（2026-10-27 补）：从**已登记符号**的**公开 getter** 返回类型出发，取出那些
 * **不在 `src/index.ts` 导出面、但经公开 getter 对消费者可达**的 class / interface。
 *
 * 为什么需要：`collectActualSurface` 只遍历导出符号 ⇒ 不挂导出面的类（如 `SecurityGuard`）
 * 完全不在射程，而它们的方法**消费者真的在调**（宿主 `agent.security.setConfirmWrites(...)`）。
 *
 * 🔴 **判据收窄（2026-10-27 三轮收紧 · 不带伤）**：口径迭代过三版，每版都被实测打回：
 *  ① 首版「凡返回类型不在导出面即纳入」⇒ 一次挖出 **25 个类型**，含 `Array` / `Promise` /
 *     `Map` / `Record` / `Date` 等 **TS 内置泛型**（噪音）＋ 零消费的内部实现类
 *     ⇒ 为内部实现建基线 = 上枷锁 + 审查成本爆炸，**是「为完整性而完整性」的伤**。
 *  ② 二版「宿主 import 了该类型名」⇒ **把 `SecurityGuard` 判出局**（宿主不 import 它，
 *     只经 `agent.security.setConfirmWrites(...)` 调用方法）⇒ 可达层恒空 = 守卫失明。
 *  ③ 三版「成员名在宿主侧以调用形态出现」⇒ 抓到了真实消费，但把 `AgentLoop`（59 成员，
 *     经 `Agent.requireLoop` 内部取用）/ `ArchiveCoordinator`（经 `requireArchiveCoordinator`）
 *     等**内部协作对象**也卷进来 —— 冻结它们 = 给内部实现上枷锁。
 *
 * 现行判据（两条同时满足）：
 *  ① 该类型由**已登记符号的公开 getter** 返回（`get security` / `get tools` / `get skills` …）
 *     ⇒ **内部方法**（`requireLoop` / `requireArchiveCoordinator`）返回的协作对象**不算**
 *     （那是内核内部取用，不是消费者 API）；
 *  ② 该类型的**至少一个公开成员**在宿主 / 脚本侧以 `.<成员名>(` 形态被调用（真实消费）。
 *
 * 附加排除：TS 内置类型（`Array` / `Promise` / `Map` / `Record` / `Date` …）与导出面符号
 * （由 `collectActualSurface` 管）一律排除，两层不重叠。
 *
 * 判据 ② 用「调用」而非「文本出现」：`Date` 文本命中 45 处 / `Promise` 93 处，全是无关噪音。
 */
function collectReachableTypeNames(): Set<string> {
  const out = new Set<string>();
  const exported = new Set(parseIndexExports().map((e) => e.name));
  const fileCache = new Map<string, ts.SourceFile>();
  const getSf = (file: string): ts.SourceFile => {
    if (!fileCache.has(file)) fileCache.set(file, parseAst(file, readFileSync(file, 'utf8')));
    return fileCache.get(file)!;
  };

  for (const { name, module } of parseIndexExports()) {
    const file = resolveAlias(module);
    if (!file || !existsSync(file)) continue;
    const found = findDecl(getSf(file), name);
    if (!found || (found.kind !== 'class' && found.kind !== 'interface')) continue;

    for (const m of (found.decl as ts.ClassDeclaration | ts.InterfaceDeclaration).members) {
      // 🔴 只取**公开 getter**（`get x`）的返回类型 —— 两道排除：
      //   ① **private/protected getter 排除**（`requireLoop` / `requireArchiveCoordinator` 是
      //      private getter ⇒ 返回的是内核内部协作对象，不是消费者 API）；
      //   ② **普通方法排除**（`requireLoop()` 这类取用方法同理）。
      if (!ts.isGetAccessorDeclaration(m)) continue;
      const mods = ts.canHaveModifiers(m) ? ts.getModifiers(m) || [] : [];
      if (
        mods.some(
          (x) =>
            x.kind === ts.SyntaxKind.PrivateKeyword || x.kind === ts.SyntaxKind.ProtectedKeyword,
        )
      ) {
        continue;
      }
      const typeNode = m.type;
      if (!typeNode) continue;
      for (const t of flattenTypeNames(typeNode)) {
        if (exported.has(t)) continue; // 导出面已由 collectActualSurface 覆盖
        if (TS_BUILTIN_TYPE_NAMES.has(t)) continue; // TS 内置泛型 = 噪声
        if (!/^[A-Z]/.test(t)) continue; // 小写 = 内置/字面量形态
        if (!hostCallsTypeMember(t)) continue; // 宿主/脚本未真实调用其成员 = 内部实现
        out.add(t);
      }
    }
  }
  return out;
}

/** TS 内置类型名白名单（排除用）：泛型容器 + 全局对象 */
const TS_BUILTIN_TYPE_NAMES = new Set([
  'Array',
  'AsyncGenerator',
  'AsyncIterable',
  'AsyncIterableIterator',
  'Date',
  'Generator',
  'Iterable',
  'Iterator',
  'Map',
  'Partial',
  'Promise',
  'PromiseLike',
  'ReadonlyArray',
  'ReadonlyMap',
  'ReadonlySet',
  'Record',
  'RegExp',
  'Set',
  'WeakMap',
  'WeakSet',
]);

/**
 * 可达类型的**真实消费**判定（2026-10-27 修正）：宿主 / 脚本侧是否真的**调用**了该类型的某个成员。
 *
 * 🔴 为什么不用「宿主 import 了该类型名」（首版口径，实测出错）：宿主**不 import** `SecurityGuard`
 *   —— 它只经 `agent.security.setConfirmWrites(...)` 等**方法调用**使用它
 *   （宿主 `settingsPanel.ts` 的 `agent.security.setConfirmWrites(enabled)` /
 *   `assemble.ts` 的 `agent.security.setConfirmScripts(...)`）
 *   ⇒ 首版判据把 `SecurityGuard` 判出局，可达层恒空 ⇒ 守卫失明（自检用例当场报红）。
 *
 * 为什么用「成员名 + 调用形态」而非「类型名出现」：实测 `Date` 在宿主侧文本命中 45 处、
 *   `Promise` 93 处、`Map` 39 处 —— 全是无关噪音（通用词），按文本命中会把 TS 内置类型
 *   与内部实现类一起卷进来（首版一次挖出 25 个类型即此因）。
 *
 * 判据 = 该类型的**至少一个公开成员名**在宿主 / 脚本源码中以 `.<成员名>(` 形态出现（调用）。
 */
function hostCallsTypeMember(typeName: string): boolean {
  if (hostMemberCallCache === null) {
    const names = new Set<string>();
    for (const root of CONSUMER_ROOTS) {
      if (!existsSync(root)) continue;
      for (const full of listSourceFiles(root)) {
        const txt = readFileSync(full, 'utf8');
        for (const m of txt.matchAll(/\.([A-Za-z_]\w*)\s*\(/g)) {
          if (m[1]) names.add(m[1]);
        }
      }
    }
    hostMemberCallCache = names;
  }
  // 取该类型的公开成员（按类型名在 src/ 内解析），任一成员被调用即算真实消费
  const found = findClassOrInterfaceInSrc(typeName);
  if (!found) return false;
  for (const member of collectMembers(found.kind, found.decl)) {
    const bare = member.replace(/^(get|set) /, '');
    if (hostMemberCallCache.has(bare)) return true;
  }
  return false;
}

let hostMemberCallCache: Set<string> | null = null;

/** 从类型标注中取出候选类型名：`X | null` ⇒ [X]；`X | Y` ⇒ [X, Y]；数组/泛型不解析 */
function flattenTypeNames(typeNode: ts.TypeNode): string[] {
  if (ts.isTypeReferenceNode(typeNode)) {
    const n = typeNode.typeName;
    return ts.isIdentifier(n) ? [n.text] : [];
  }
  if (ts.isUnionTypeNode(typeNode)) {
    return typeNode.types.flatMap((t) => flattenTypeNames(t));
  }
  // 其余形态（数组 / 泛型 / 字面量 / 函数类型 / 类型查询）不在射程，诚实留空
  return [];
}

/** 在 src/ 全量 .ts 文件中按名找 class / interface 声明（可达层用：类型可能来自任意模块） */
function findClassOrInterfaceInSrc(
  name: string,
): { file: string; decl: ts.Node; kind: string } | null {
  const files = listSourceFiles(join(ROOT, 'src'));
  const fileCache = new Map<string, ts.SourceFile>();
  for (const file of files) {
    if (!fileCache.has(file)) fileCache.set(file, parseAst(file, readFileSync(file, 'utf8')));
    const sf = fileCache.get(file)!;
    for (const st of sf.statements) {
      if (ts.isClassDeclaration(st) && st.name?.text === name) {
        return { file, decl: st, kind: 'class' };
      }
      if (ts.isInterfaceDeclaration(st) && st.name?.text === name) {
        return { file, decl: st, kind: 'interface' };
      }
    }
  }
  return null;
}

/** 递归收集 src/ 下全部 .ts 文件（排除测试与产物目录） */
function listSourceFiles(dir: string, out: string[] = []): string[] {
  const EXCLUDED = new Set(['node_modules', 'dist', 'out', 'coverage', '__tests__']);
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (EXCLUDED.has(name)) continue;
    if (statSync(full).isDirectory()) listSourceFiles(full, out);
    else if (/\.(ts|mts)$/.test(name) && !/\.(test|spec)\.(ts|mts)$/.test(name)) out.push(full);
  }
  return out;
}

/**
 * 冻结基线（EXPECTED）——有成员面的公开符号清单。
 *
 * 更新规则：仅在人工按 legacy-contract-audit-rules §3.2.1 定性后，把实际差异显式写进本表；
 * 禁止「先改基线后补审查」。基线生成于 2026-10-16 公开 API 面全量审查（5.0.0 发版前）。
 *
 * ⚠️ **符号量不自称数字（2026-10-17 自审坐实的虚数教训）**：表头曾手写「88 个符号」——
 * 实测自 Guard 诞生即 86（历史虚 2），后续维护照抄该基数算出「85」，而实际为 **83**；
 * 手写计数与实现无机器关联 ⇒ 必然腐化。现改由下方「符号量自检」用例 `toBe()` 机器夹住：
 * 增删符号不同步改数字即红，杜绝「文档数字 = 无人负责的谎」。
 */
const EXPECTED: Record<string, { kind: string; members: string[] }> = {
  Agent: {
    kind: 'class',
    members: [
      'abandonTurn',
      'answerQuestion',
      'archiveSession',
      'cancelAsk',
      'cancelPauseRequest',
      'chat',
      'chatSync',
      'clearPendingInterjections',
      'clearPlan',
      'close',
      'createCheckpoint',
      'currentRoundId',
      'discardCurrentCheckpoint',
      'forkSession',
      'gcNow',
      'get agentHistory',
      'get agentLoop',
      'get context',
      'get initialized',
      'get isBusy',
      'get lastInteractionAt',
      'get memory',
      'get polish',
      'get provider',
      // 2026-11-08 新增（项目规则层 UI 落地 · K 刀）：本轮求值快照 getter。
      // 定性 = 真能力（宿主失效徽标 / 清单面板的唯一只读数据源），非 no-op 谎报；
      // 生产点 ResidentRulesManager.refresh()（每轮全量覆盖），判据不复制到宿主 ⇒ 非第二真源。
      // 🔴 返回类型 `ResidentSegmentReport` **不进包根导出面**（PUBLIC-API-SURFACE-1「向 A」要求
      // 每个导出都有真实消费方）；宿主用 ReturnType<Agent['residentSegmentReport']> 推导，
      // 契约漂移仍被宿主 typecheck 抓住，同时零新增公共符号（符号量基线保持 81）。
      'get residentSegmentReport',
      'get rolePack',
      'get rolePackManager',
      'get rolePacks',
      'get security',
      'get sessionManager',
      'get skills',
      'get tools',
      'get works',
      'getActiveStrategy',
      'getActiveTraits',
      'getArchiveMode',
      'getCheckpoint',
      'getEffectiveMaxTokens',
      'getMessageCount',
      'getMessages',
      'getMetrics',
      'getPendingInterjections',
      'getRolePackSwitchLockStatus',
      'init',
      'injectAffect',
      'interject',
      'isPausePending',
      'killBackgroundTask',
      'listBackgroundTasks',
      'pause',
      'reloadConfig',
      'removePendingInterject',
      'requestPause',
      'resume',
      'resumeExecution',
      'setArchiveMode',
      'setBackgroundProvider',
      'setContextWindow',
      'setMaxTokens',
      'setProvider',
      // 2026-11-24 新增（§8 包内工具）：宿主注入用户级批准记录，注入口是包内工具「声明 ≠ 授权」
      // 的唯一生产者（无它则一律未批准、不注册）。真消费者 = 宿主 assemble.ts / 配置变更监听 /
      // 批准命令。定性 = 真能力：不注入时 rolePackToolApprovals 恒空，既有工具面逐字不变。
      'setRolePackToolApprovals',
      'switchRolePack',
    ],
  },
  UIMessages: {
    kind: 'interface',
    members: [
      'abortedByShutdown',
      'abortedByTimeout',
      'abortedByUser',
      'assistantLabel',
      'contextTruncated',
      'deliveryFailureNotice',
      'duplicateToolCallWarning',
      'emptyResponseFallback',
      'emptyResponseFallbackTruncated',
      'interrupted',
      'maxIterationsReached',
      'recentConversationLabel',
      'reflectionHint',
      'selfReviewPrompt',
      'softLimitWrapup',
      'userLabel',
    ],
  },
  AgentOptions: {
    kind: 'interface',
    members: [
      'activeRolePack',
      'allowedPaths',
      'archiveMode',
      'autoStartGc',
      'backgroundProvider',
      'builtinFallbackRole',
      'codeExecutionProvider',
      'configDir',
      'confirmScripts',
      // 2026-12-25 新增（WEB-FETCH-SSRF-1 · 联网抓取确认，非 Breaking）：
      // 定性 = 真能力（非 no-op 谎报）：唯一消费点 Agent 构造 SecurityGuard + toolExecutor 的
      // web_fetch 执行闸；缺省 false ⇒ 其他宿主行为逐字不变，地址策略独立于本开关始终生效。
      'confirmWebFetch',
      'confirmWrites',
      'dataDir',
      // 2026-11-11 新增（子 agent v1 第一刀 · deny 轴，非 Breaking）：
      // 定性 = 真能力（非 no-op 谎报）：工具面第二根轴（减法）的装配入参，唯一消费点
      // ToolExecutor.isToolExposed 的 deny 分支（组面/allow-only 更前，先于 customTools/常驻集）；
      // 默认 undefined/[] ⇒ 父会话行为零变化。
      // 子会话只允许传 SUBAGENT_DENIED_TOOLS 常量清单（禁止调用方随手拼）。
      'denyTools',
      // 2026-11-18 新增（KERNEL-TOOL-ALLOW-ONLY-1 · 工具面排他轴，非 Breaking）：
      // 定性 = 真能力（非 no-op 谎报）：唯一可表达「封闭工具面」的装配入参，判定在
      // ToolExecutor.isToolExposed 的 allow-only 分支（组面更前且只挡不放行，先于 customTools/常驻集）；
      // 与 denyTools 语义互斥，空数组 = 显式一个都不给。
      // 默认 undefined ⇒ 现有消费者逐字不变。
      'allowOnlyTools',
      // 2026-11-23 新增（HAND-BACK-UNREACHABLE-1 · 越界交回规则，非 Breaking）：
      // 定性 = 真能力（非 no-op 谎报）：宿主提供交回协议文本，内核仅在会话有 workOrder
      // 时作为独立系统段投影给 Worker；缺省 undefined ⇒ 不注入，既有提示词逐字不变。
      'delegationRuleProvider',
      'disabledSkills',
      'enableContextSummary',
      'environmentProvider',
      'fetchProvider',
      // 2026-11-11 新增（模型按路径读图 · IMAGE-TOOL-MESSAGE-1，非 Breaking）：
      // 定性 = 真能力（非 no-op 谎报）：read_image 的**执行面**端口，宿主实现路径→ImageRef
      // 摄取（读盘 + 魔数嗅探 + sha256 落盘）；缺省 undefined ⇒ 暴露面裁剪 read_image，
      // 既有调用零变化。暴露面判定归 resolveActiveTools 逐 step 现算（视觉位真源 = 路由后
      // provider），装配期快照不参与裁决。
      'imageReadPort',
      'maxContextTokens',
      'maxTokens',
      'messages',
      // 删后注记（2026-11-05 · 6.0.0 废弃清账）：`AgentOptions.noOverwriteRoots` 装配期配置键
      // 已移除；「禁止覆盖根」判据保留，入口改为运行期 `agent.security.setNoOverwriteRoots(paths)`。
      'permission',
      'preExecutionCheck',
      'projectPath',
      'projectRoots',
      'projectSearchProvider',
      'provider',
      'providerRouter',
      'rolePackTeams',
      'roundStore',
      'scriptNodePath',
      'sessionStore',
      // 2026-12-23 新增（方案-MCP与全局技能归属治理 S1a · 技能面挂载轴，非 Breaking）：
      // 定性 = 真能力（非 no-op 谎报）：唯一消费点 SkillManager.setMountedSkills（listAvailable /
      // get 两个判据口都读它）；缺省 undefined = 挂载维度未启用（默认全挂，现状等价）。
      'skillMounts',
      'storage',
      'strategyOverride',
      // 2026-12-23 新增（方案-MCP与全局技能归属治理 S1a · 工具面挂载轴，非 Breaking）：
      // 定性 = 真能力（非 no-op 谎报）：唯一消费点 ToolExecutor.setToolMounts（isToolExposed 的
      // source='mcp' 分支）；缺省 / 空 = 全部 MCP 工具未挂载（显式优先于隐式）。
      'toolMounts',
      'tracer',
      'webSearchProvider',
      // 2026-11-08 新增（常驻层 fail-closed 闸的快照入参）：宿主传入工作区信任态，
      // 非 true 一律按未信任（判据唯一实现 = residentRules 的 isResidentLayerEnabled）。
      'workspaceTrusted',
    ],
  },
  AGENT_CONSTANTS: {
    kind: 'object',
    members: [
      'CHAT_INPUT_MAX_LENGTH',
      'CHAT_LOCK_TIMEOUT_MS',
      'COMPLETED_TOOL_CALLS_MAX',
      'DEFAULT_LOCALE',
      'DEFAULT_MAX_CONTEXT_TOKENS',
      'DEFAULT_RECALL_LIMIT',
      'GC_INTERVAL_MS',
      'PAUSE_TIMEOUT_MS',
      'SHUTDOWN_ARCHIVE_TIMEOUT_MS',
    ],
  },
  LOOP_CONSTANTS: {
    kind: 'object',
    members: [
      // ASK_ABORTED_RESULT：ASK-MULTI-Q-1 扩面登记——loop tool result 占位常量上移 LOOP_CONSTANTS
      // （新增第三消费方 orchestrator.runResume 批次跳过题落盘，跨模块共用须入 SSOT 常量表）
      'ASK_ABORTED_RESULT',
      // ASK_INVALID_RESULT / ASK_INVALID_SIBLING_RESULT（ASK-QGUARD-1，2026-10-31 扩面登记）——
      // ask_user 参数非法（整组 question 为空）时的错误回喂文案：ask 调用自身 / 同批非 ask 调用。
      // 定性 = 真能力（模型可见的工具结果事实），非 no-op 谎报。
      'ASK_INVALID_RESULT',
      'ASK_INVALID_SIBLING_RESULT',
      'ASK_UNANSWERED_NOTICE',
      'CHARS_PER_TOKEN',
      'CJK_CHARS_PER_TOKEN',
      'CONTEXT_PRESSURE_HINT',
      'CONTEXT_TOKENS_BUFFER_RATIO',
      'DEFAULT_INTERRUPTED_MARK',
      'DEFAULT_FAILED_MARK',
      'DEFAULT_MAX_ITERATIONS_REACHED_MARK',
      'LLM_TIMEOUT_MS',
      'MAX_INTEL_PREFIX_LEN',
      'MAX_LLM_RETRIES',
      'MAX_PENDING_COMMAND_RESULTS',
      'MAX_PENDING_INTERJECTIONS',
      'MEMORY_SEARCH_TIMEOUT_MS',
      'REASONING_INPUT_CHARS',
      'RETAIN_IMAGE_ROUNDS',
      'RETRY_BASE_DELAY_MS',
      'SEARCH_CONVERGENCE_HINT',
      'SEARCH_CONVERGENCE_THRESHOLD',
      'SINGLE_TOOL_RESULT_MAX_TOKENS',
      'SUMMARY_CACHE_TTL_MSGS',
      'SUMMARY_CONTENT_SLICE',
      'SUMMARY_LAYER_TOKEN_RATIO',
      'SUMMARY_MAX_TOKENS',
      'SUMMARY_MSG_COUNT',
      'TASK_TYPE_WINDOW',
      'TOOL_NARRATION_DISCIPLINE',
      'TOOL_RESULT_OFFLOAD_TAIL_PREVIEW_CHARS',
      'TOOL_RESULT_WRAP_OVERHEAD_TOKENS',
    ],
  },
  SessionManager: {
    kind: 'class',
    members: [
      'appendPlanItem',
      'cancelPendingPause',
      'clearPlan',
      'completePlanItem',
      'concludeActivePlanItemIfPlanFullyReached',
      'consumePendingPause',
      'createCheckpoint',
      'destroy',
      'discardCheckpoint',
      'forkSession',
      'get errorInfo',
      'get pauseInfo',
      'get pendingPauseInfo',
      'get status',
      'getActivePlanItem',
      'getCheckpoint',
      'getCurrentSessionInfo',
      'getNextPendingPlanItem',
      'getSessionMeta',
      'hasInflightPlan',
      'isPausePending',
      'isPlanAllBlocked',
      'logPlanItemBoundary',
      'logToolExecution',
      'pause',
      'recover',
      'renameSession',
      'requestPause',
      'resume',
      'setPauseMeta',
      'switchSession',
      'switchToSession',
      'triggerError',
      'updatePlan',
      'updatePlanItemStatus',
      'writePlan',
    ],
  },
  ToolDefinition: {
    kind: 'interface',
    members: [
      'confirmPolicy',
      'description',
      'diskWrite',
      'group',
      'name',
      'parameters',
      'readonly',
    ],
  },
  ToolContext: { kind: 'interface', members: ['guardPath', 'signal'] },
  WriteExtensions: { kind: 'interface', members: ['onBeforeWrite'] },
  RolePackMeta: {
    kind: 'interface',
    members: [
      'aiIdentityDisclosure',
      'author',
      'description',
      'displayName',
      'formatVersion',
      'handoffPrompt',
      'interactionType',
      'kind',
      'minorProtection',
      'name',
      'version',
    ],
  },
  RolePackManager: {
    kind: 'class',
    members: [
      'activate',
      'buildSystemPrompt',
      'buildTeamContextBlock',
      'close',
      'deriveSkillNameFromFile',
      'get',
      'get activeName',
      'get roundAssemblyPerspective',
      'getActive',
      'getActiveRules',
      'getActiveTeam',
      'getActiveTraits',
      'getSkillScriptInfo',
      'getSkillScriptPath',
      'getSwitchLockStatus',
      'getTeam',
      'listMeta',
      'listSkillResources',
      'listSkills',
      // 2026-11-02 ASSET-PROJECT-SCOPE-1：额外目录同名处置快照（项目 > 用户 > 内置
      // 反转必须可观测，宿主刷新提示消费；与 loadExtraDir 返回值同源）
      'get lastExtraConflicts',
      'load',
      'loadExtraDir',
      'onRolePackActivated',
      'onRolePackSwitchLocked',
      'readSkillContent',
      'readSkillResource',
      'reload',
      'resolveRoundAssemblyRole',
      'resyncUserPacks',
      'setBuiltinFallbackRole',
      'setRolePackTeams',
      'setRoundAssemblyRole',
    ],
  },
  // 2026-12-23 新增（方案-MCP与全局技能归属治理 S1a · 挂载表记录形状，非 Breaking）：
  // 定性 = 真能力（非 no-op 谎报）：消费面 = 宿主 host/mounts.ts 挂载表读写 + resolveMounts 入参；
  // 只读三元组，无方法、无默认值语义。
  MountRecord: {
    kind: 'interface',
    members: ['kind', 'ref', 'rolePack'],
  },
  StrategyKeyFace: {
    kind: 'interface',
    members: ['key', 'kind', 'options', 'range', 'stage', 'values'],
  },
  RolePackTool: {
    // 2026-11-24 新增（§8 包内工具）：装配期解析后的工具声明，宿主批准命令经
    // agent.rolePacks.getActive().tools 读取它（列清单 + 取 impl.scriptHash）。定性 = 真能力。
    kind: 'interface',
    members: ['description', 'group', 'impl', 'name', 'parameters', 'readonly'],
  },
  RolePackToolApproval: {
    // 2026-11-24 新增（§8 包内工具）：批准记录三键（包名 + 工具名 + 脚本 hash），
    // 是 Agent.setRolePackToolApprovals 的入参类型、宿主 memora.approvedPackTools 的条目形态。
    kind: 'interface',
    members: ['packName', 'scriptHash', 'toolName'],
  },
  MemoryInspector: {
    kind: 'class',
    members: [
      'getById',
      'getBySource',
      'getDeletedById',
      'list',
      'listDeleted',
      'searchByKeyword',
      'snapshot',
      'softDeleteRoundSummaries',
      'stats',
      'writeDelete',
      'writePurge',
      'writePurgeExpired',
      'writeRestore',
      'writeUpsert',
    ],
  },
  MemorySnapshot: { kind: 'interface', members: ['archive', 'bootstrap', 'working'] },
  WorkingMemorySnapshot: { kind: 'interface', members: ['preview', 'total'] },
  BootstrapSnapshot: { kind: 'interface', members: ['items', 'total'] },
  ArchiveSnapshot: {
    kind: 'interface',
    members: ['archiveCount', 'currentSession', 'currentSessionName', 'hint', 'stats'],
  },
  AgentSearchHit: {
    kind: 'interface',
    members: [
      'accessedAt',
      'contentPreview',
      'createdAt',
      'id',
      'name',
      'roundId',
      'sessionId',
      'source',
    ],
  },
  AgentStats: { kind: 'interface', members: ['bySource', 'total'] },
  WorkProjectionEntry: {
    kind: 'interface',
    // 2026-11-08 新增 `resident`（项目常驻层）：只认布尔 true（字符串 "true" 视为未开启，
    // 已作为「已定边界」登记在设计文档 §10，不得「修复」为宽容解析）。
    members: ['description', 'name', 'resident', 'source'],
  },
  PolishResult: { kind: 'interface', members: ['changed', 'polished'] },
  ProviderConfig: {
    kind: 'interface',
    members: [
      'apiKey',
      'baseUrl',
      'imageResolver',
      'model',
      'provider',
      'supportsToolCalling',
      'supportsVision',
    ],
  },
  LlmProvider: {
    kind: 'class',
    members: ['chat', 'name', 'supportsToolCalling', 'supportsVision'],
  },
  ImageRef: {
    kind: 'interface',
    members: ['bytes', 'height', 'mime', 'name', 'sha256', 'width'],
  },
  ChatOptions: {
    kind: 'interface',
    members: [
      'maxTokens',
      'model',
      'reasoning_effort',
      'response_format',
      'signal',
      'temperature',
      'timeoutMs',
      'tools',
    ],
  },
  LlmChunk: {
    kind: 'interface',
    members: [
      'content',
      'droppedToolCalls',
      'finishReason',
      'partialToolCall',
      'thought',
      'toolCalls',
      'usage',
    ],
  },
  Config: { kind: 'interface', members: ['allowedPaths', 'llm', 'memory', 'security'] },
  TypedEventEmitter: { kind: 'class', members: ['off', 'on', 'once'] },
  AgentEventMap: {
    kind: 'interface',
    members: [
      'archiveFailed',
      'archiveModeChanged',
      'backgroundTaskSettled',
      'configReloaded',
      'contextCompressed',
      'contextTruncated',
      'inputTooLarge',
      'memoryAdded',
      'memoryRecalled',
      'questionPending',
      'rolePackSwitchLocked',
      'rolePackSwitched',
      'roundSummaryGenerated',
      'sessionArchived',
      'sessionError',
      'sessionForked',
      'sessionPauseTimedOut',
      'sessionPaused',
      'sessionRecovered',
      'sessionResumeBlocked',
      'sessionResumeFailed',
      'sessionResumed',
      'sessionSwitched',
      'sessionTitleUpdated',
      'workProjectionGenerated',
    ],
  },
  ITracer: { kind: 'interface', members: ['startSpan'] },
  ISpan: { kind: 'interface', members: ['end', 'recordException', 'setAttribute'] },
  AgentMetrics: { kind: 'interface', members: ['context', 'llm', 'plan', 'tasks', 'tools'] },
  TRACE_SPANS: {
    kind: 'object',
    members: [
      'CONTEXT_SUMMARY',
      'DIFFICULTY',
      'LLM_CALL',
      'POST_PROCESS',
      'REPORT',
      'RESPONSE',
      'TOOL_EXEC',
    ],
  },
  SOURCE_LABELS: {
    kind: 'object',
    members: ['PERSONA', 'ROUND_SUMMARY', 'RULE', 'SKILL', 'UNKNOWN', 'WORK_PROJECTION'],
  },
  Memory: {
    kind: 'interface',
    members: [
      'accessedAt',
      'content',
      'createdAt',
      'deletedAt',
      'id',
      'isModified',
      'materialFingerprint',
      'metadata',
      'name',
      'roundId',
      'sessionName',
      'source',
      'summaryType',
      'supersededBy',
    ],
  },
  IMemoryStorage: {
    kind: 'interface',
    members: [
      'close',
      'count',
      'countBySource',
      'delete',
      'getAllSources',
      'getById',
      'getBySource',
      'getDeletedById',
      'listDeleted',
      'purge',
      'purgeExpired',
      'restore',
      'search',
      'touch',
      'touchMany',
      'upsert',
    ],
  },
  IWebSearchProvider: { kind: 'interface', members: ['search'] },
  SearchResult: { kind: 'interface', members: ['endpoint', 'snippet', 'title', 'url'] },
  WebSearchOptions: { kind: 'interface', members: ['limit'] },
  SearchEndpoint: { kind: 'interface', members: ['buildUrl', 'name', 'parse'] },
  FetchWebSearchProvider: { kind: 'class', members: ['search'] },
  IFetchProvider: { kind: 'interface', members: ['fetch'] },
  FetchedPage: {
    kind: 'interface',
    members: ['content', 'contentType', 'fetchFailed', 'title', 'url'],
  },
  FetchOptions: { kind: 'interface', members: ['maxChars'] },
  FetchWebFetchProvider: { kind: 'class', members: ['fetch'] },
  ICodeExecutionProvider: { kind: 'interface', members: ['execute', 'supportedLanguages'] },
  CodeExecutionResult: {
    kind: 'interface',
    members: ['aborted', 'exitCode', 'stderr', 'stdout', 'terminationError', 'timedOut'],
  },
  CodeExecutionOptions: { kind: 'interface', members: ['cwd', 'signal', 'timeoutMs'] },
  IEnvironmentProvider: { kind: 'interface', members: ['getEnvironment'] },
  HostEnvironmentInfo: {
    kind: 'interface',
    members: ['os', 'responseLanguageDirective', 'runtimes', 'shell'],
  },
  IProjectSearchProvider: { kind: 'interface', members: ['searchFiles', 'searchText'] },
  ProjectFileMatch: { kind: 'interface', members: ['path'] },
  // DSK-404：多根工作区成员根形状（id 为宿主生成稳定 id，path 为绝对路径）
  ProjectRoot: { kind: 'interface', members: ['id', 'path'] },
  ProjectFileSearchOptions: {
    kind: 'interface',
    members: ['exclude', 'include', 'maxResults', 'query', 'terms'],
  },
  ProjectFileSearchResult: {
    kind: 'interface',
    members: ['failed', 'matches', 'relaxed', 'termsUsed', 'truncated', 'truncatedBy'],
  },
  ProjectTextMatch: { kind: 'interface', members: ['line', 'path', 'preview'] },
  ProjectTextSearchOptions: { kind: 'interface', members: ['pattern'] },
  ProjectTextSearchResult: {
    kind: 'interface',
    members: [
      'failed',
      'matches',
      'partialReadFiles',
      'perFileCapped',
      'relaxed',
      'scannedFiles',
      'termsUsed',
      'truncated',
      'truncatedBy',
      'unreadableSkipped',
    ],
  },
  ISessionStore: {
    kind: 'interface',
    members: [
      'appendRoundId',
      'appendRoundIds',
      'createSession',
      'deleteSession',
      'getRoundIds',
      'getSessionMeta',
      'listSessionMetas',
      'listSessions',
      'loadMessages',
      'setRoundIds',
      'setSessionTitle',
      'updateSessionMeta',
    ],
  },
  SessionMessage: {
    kind: 'interface',
    members: ['attachments', 'content', 'role', 'roundId', 'timestamp'],
  },
  SessionMeta: {
    kind: 'interface',
    members: [
      // 2026-11-07 新增（定性见下方 ⑪）：会话级角色包名快照，可选字段、非破坏
      'activeRolePackName',
      // 2026-10-19 新增（定性见下方 ⑦）：归档防重快照的落盘副本，可选字段、非破坏
      'archivedMessageCount',
      'autoName',
      'createdAt',
      // 2026-11-14 新增（定性见下方 ⑱）：托管开活范围声明，可选字段、非破坏
      'declaredPaths',
      // 2026-11-17 新增（定性见下方 ㉑）：托管开活语义边界，可选字段、非破坏
      'workOrder',
      // 2026-11-17 新增（定性见下方 ㉒）：托管活工作状态，可选字段、非破坏
      'workStatus',
      'displayName',
      'keyTopics',
      'messageCount',
      // 2026-11-14 新增（定性见下方 ⑯）：输入来源标记，可选字段、非破坏
      'origin',
      // 2026-11-08 新增（定性见下方 ⑬）：会话级钉住清单（只存指针），可选字段、非破坏
      'pinnedItems',
      'sessionId',
      'summary',
      'updatedAt',
    ],
  },
  Round: {
    kind: 'interface',
    members: [
      'assistantLog',
      'assistantMessage',
      // 2026-11-29 新增（每轮文件改动清单）：轮收场时钉住的本轮改动路径快照，
      // 可选字段、非破坏；定性 = 真数据（宿主采集 → 落盘 → PC / 手机只读展示）。
      'changedFiles',
      'completedAt',
      'createdAt',
      // 2026-11-15 新增（定性见下方 ⑲）：派发归属，可选字段、非破坏
      'dispatchedBy',
      'evidence',
      'id',
      'interactiveInputs',
      // 2026-11-14 新增（定性见下方 ⑰）：本轮输入来源标记，可选字段、非破坏
      'origin',
      'pendingAsk', // E2E-ASK-LOSS-1：在途提问快照（挂起前落盘；收场转化 unanswered 并清）
      'processEvents',
      'status',
      'userMessage',
    ],
  },
  RoundMessage: {
    kind: 'interface',
    members: ['attachments', 'content', 'id', 'name', 'role', 'timestamp', 'tokenUsage'],
  },
  IRoundStore: {
    kind: 'interface',
    members: [
      'delete',
      'getById',
      'getByIds',
      'listAll',
      'listByStatus',
      'listInterruptedRecent',
      'listOrphaned',
      'save',
    ],
  },
  ProcessMetaPayload: {
    kind: 'interface',
    members: [
      'contextWindow',
      'llm',
      'maxTokens',
      'model',
      'providerKind',
      'reasoningEffort',
      'role',
    ],
  },
  ProcessMetricsPayload: {
    kind: 'interface',
    members: [
      'deliveryComplete',
      'durationMs',
      'emptyResponseCount',
      'success',
      'tokenIn',
      'tokenOut',
      'toolFailureCount',
      'truncationRecoveryCount',
      'unparsedToolIntentCount',
    ],
  },
  ISessionViewLoader: {
    kind: 'interface',
    members: ['getMessageCount', 'loadBatchSummaries', 'loadSummary', 'loadView', 'loadViewUpTo'],
  },
  SessionView: { kind: 'interface', members: ['messages', 'meta', 'rounds', 'sessionId'] },
  SessionSummary: {
    kind: 'interface',
    members: ['lastMessagePreview', 'roundCount', 'sessionId', 'title', 'updatedAt'],
  },
  InMemorySessionViewLoader: {
    kind: 'class',
    members: ['getMessageCount', 'loadBatchSummaries', 'loadSummary', 'loadView', 'loadViewUpTo'],
  },
  SessionCheckpoint: {
    kind: 'interface',
    members: [
      'completedToolCalls',
      'error',
      'lastHeartbeat',
      'pauseMeta',
      'pausedAt',
      'plan',
      'planItemLog',
      'sessionId',
      'status',
    ],
  },
  BackgroundTask: {
    kind: 'interface',
    members: ['command', 'result', 'startedAt', 'status', 'taskId'],
  },
  ForkResult: { kind: 'interface', members: ['date', 'newSession', 'roundIds'] },
  ILogger: { kind: 'interface', members: ['debug', 'error', 'info', 'warn'] },
  logger: { kind: 'object', members: ['debug', 'error', 'info', 'warn'] },
  SkillEntry: {
    kind: 'interface',
    members: [
      'content',
      'description',
      'displayName',
      'filePath',
      'layer',
      'layer3',
      'name',
      'overriddenLayer',
      'packageRoot',
    ],
  },
  // 2026-11-16 · 草稿页配置面编目：SkillManager 自「可达层」升入导出面（公开成员集不变，
  // 与 REACHABLE_MEMBERS 原冻结清单逐字对齐）。定性 = 真能力：宿主在**无会话实例**时
  // （启动落在草稿页）用它独立扫 `<configDir>/skills` 出技能清单，否则草稿页技能下拉全空；
  // 只读能力（load / loadExtraDir / list / setDisabledSkills），不碰会话与写盘。
  SkillManager: {
    kind: 'class',
    members: [
      'buildSkillList',
      'buildSystemPrompt',
      'formatSkillForPrompt',
      'get',
      'get disabledSkillNames',
      // 2026-11-02 ASSET-PROJECT-SCOPE-1：覆盖分账只读快照（用户覆盖 / 项目覆盖互不混账，
      // 宿主与测试据此核对「项目覆盖不计入用户覆盖」）
      'get projectOverrideNames',
      // 2026-12-24 新增（MCP-MOUNT-REVIEW-1 · 非 Breaking）：用户级技能池成员清单
      // （用户级目录扫描所得，含被项目级同名覆盖者）；真消费者 = 宿主权限页的用户级技能池
      // 与悬空判定（`permissionsOps.ts`）——此前宿主按合并列表 `layer==='user'` 自推池成员，
      // 被项目级覆盖的用户级技能会掉出池并被误判悬空，故把池成员真源收回内核。
      'get poolSkillNames',
      'get userOverrideNames',
      'getScriptPath',
      'listAvailable',
      'listResources',
      'listScripts',
      'load',
      'loadExtraDir',
      'readResource',
      'register',
      // 🔴 2026-11-02 USER-SKILL-RESYNC-1（定性 = 真能力，非 no-op 谎报）：
      //   `reload`（覆写基类，统一重扫 configDir + 已登记用户目录 + 项目级目录，三段）与 `resyncUserSkills`
      //   （设置页「刷新技能」的唯一内核落点，形态对齐 RolePackManager.resyncUserPacks）。
      //   缺此两者时，用户目录新增文件后不重启宿主永不生效（「建了不生效」的真伤）。
      //   真消费者 = 宿主 settingsPanel.refreshSkills（`agent.skills.resyncUserSkills()`），
      //   由宿主侧 vitest 用例守住；内核侧由 skillManager.test.ts 的重扫用例守住。
      'reload',
      'resyncUserSkills',
      'setDisabledSkills',
      // 2026-12-23 新增（S1a · 技能面挂载轴，非 Breaking）：设置挂载白名单（只约束用户级技能），
      // 真消费者 = assembler.assembleComponents（AgentOptions.skillMounts 透传）；缺省不调用 =
      // 挂载维度未启用（默认全挂，现状等价）。与 setDisabledSkills 互不覆盖、取交集。
      'setMountedSkills',
      'validateFile',
    ],
  }, // 来源 Agent.skills / 宿主草稿配置面 / 文件 src/skill/skillManager.ts
  AuditEvent: {
    kind: 'interface',
    members: ['decision', 'path', 'reason', 'source', 'timestamp', 'tool', 'type'],
  },
  WriteConfirmationInfo: {
    kind: 'interface',
    members: [
      'afterContent',
      'beforeContent',
      'description',
      'hasDiff',
      'needsConfirm',
      'permission',
      'targetPath',
      'tool',
    ],
  },
  MemoraError: {
    kind: 'class',
    members: ['category', 'cause', 'detail', 'errorCode', 'suggestions', 'title'],
  },
  ToolErrorCode: {
    kind: 'object',
    members: [
      'ARGUMENT_ERROR',
      'CUSTOM_TOOL_FAILED',
      'DIR_NOT_FOUND',
      'FILE_NOT_FOUND',
      'NOT_AVAILABLE',
      'NOT_FOUND',
      'PATH_NOT_ALLOWED',
      'PERMISSION_DENIED',
      'UNKNOWN',
      'UNKNOWN_TOOL',
      'WRITE_REJECTED',
    ],
  },
};

/**
 * 🔴 **可达成员面冻结表（2026-10-27 补 · 闭合 5.1.0 遗留）**
 *
 * 收录**不挂 `src/index.ts` 导出面、但经已登记公开成员的返回类型对消费者可达**的 class /
 * interface 的公开成员清单。增删即红。
 *
 * 为何单列一张表（不并入 EXPECTED）：`EXPECTED` 的键 = **导出符号名**，而本表键 = **类型名**；
 * 两者同名空间会冲突（`diffSurface` 双向比对会误判「符号消失」）。故分层冻结、分别判据。
 *
 * 条目来源（§3.2.1 定性）：`SecurityGuard` 虽未从包入口导出，但 `Agent.get security` 返回它，
 * 消费者（宿主设置面板 / 装配层）**真实在调**其方法 ⇒ 其成员增删属「消费者可感知的能力变更」，
 * 必须走审查（新增 = 真能力？删除 = 纠谎还是误删？），不能静默。
 */
const REACHABLE_MEMBERS: Record<string, { kind: string; members: string[] }> = {
  AgentLoop: {
    kind: 'class',
    members: [
      'allocRoundId',
      'answerQuestion',
      'appendRoundEvidence',
      'cancelAsk',
      'cleanTemporarySystemMessages',
      'clearPauseRequest',
      'clearPendingInterjections',
      'continueAfterPause',
      'enqueueCommandResult',
      'estimateTokens',
      'get isInAutonomousStep',
      'getActivePlanItemMeta',
      'getBackgroundTasks',
      'getConversationMessages',
      'getCurrentRoundId',
      'getDynamicSystemTokens',
      'getEffectiveContextWindow',
      'getEffectiveMaxTokens',
      'getExclusionRoundIds',
      // 2026-12-27 TOKEN-ESTIMATE-TOOLS-1（桌面 DSK-009）：固定开销唯一口径（messages[0] + 激活工具
      // schema 估算）的新增读取面；同批删除两个假口径成员 getRolePackBaseTokens / setRolePackBaseTokens
      // （只存 systemPromptPrefix 估算、与 occupancy 同名不同量 ⇒ 语义说谎的僵尸成员）。
      'getFixedOverheadTokens',
      'getLastBudget',
      'getMessages',
      'getMetrics',
      'getPendingInterjections',
      'getRecentHistoryWithinBudget',
      'getReplacedRoundIds',
      'getTaskTable',
      'getVisibleRoundIds',
      'hasContextCompaction',
      'hasInflightPlan',
      'injectAffect',
      'injectSystemMessage',
      'interject',
      'killBackgroundTask',
      'onContextWindowChanged',
      'onPendingQuestion',
      'onPlanItemBoundary',
      'processUserInput',
      'recordBudget',
      'recordMemoryHitsEvidence',
      'recordOccupancy',
      'recordWebSearchEvidence',
      'refreshBootstrapMemories',
      'refreshRolePackPrefix',
      'refreshToolDefinitions',
      'removePendingInterject',
      'requestPause',
      'resetContextSummary',
      'restoreHistory',
      'setBackgroundTaskSettledEmitter',
      'setBackgroundTasks',
      'setChatOptions',
      'setContextWindow',
      'setCurrentRoundId',
      'setDefaultMaxTokens',
      'setProvider',
      'setStrategy',
      'shutdownBackgroundTasks',
      'takeAnsweredAsk',
    ],
  }, // 来源 Agent.agentLoop / 宿主调用 14 个 / 文件 F:\zooique\memora\src\agent\loop.ts
  MessageHistory: {
    kind: 'class',
    members: [
      'appendAssistant',
      'appendEvidence',
      'appendFailed',
      'appendInterrupted',
      'appendUser',
      'assertTurnSessionStable',
      'awaitPendingArchives',
      'beginTurnSessionSnapshot',
      'endTurnSessionSnapshot',
      'forkSession',
      'get currentDateValue',
      'get currentSessionName',
      'get currentSessionValue',
      'get session',
      'getFirstRoundId',
      'listAllSessions',
      'loadRoundBasedMessages',
      'loadSessionMessages',
      'markPendingAsk',
      'registerPendingArchive',
      'switchSession',
    ],
  }, // 来源 Agent.agentHistory / 宿主调用 2 个 / 文件 F:\zooique\memora\src\agent\messageHistory.ts
  SecurityGuard: {
    kind: 'class',
    members: [
      // 2026-11-02 ASSET-WRITE-SCOPE-1：禁止覆盖根（判据 + setter 均保留）。
      // 2026-11-05 订正：装配期配置键 `AgentOptions.noOverwriteRoots` 已于 6.0.0 移除，
      // 入口改为运行期 `agent.security.setNoOverwriteRoots(paths)` ⇒ 本表该成员不删。
      'assertNotOverwrite',
      'assertPathAllowed',
      'confirmCommandRun',
      'confirmScriptRun',
      'confirmScripts',
      // 2026-12-25 新增（WEB-FETCH-SSRF-1）：web_fetch 确认开关（Agent 装配期注入，guest 仍强制确认）。
      'confirmWebFetch',
      'confirmWrites',
      'onAudit',
      'onWriteConfirmation',
      'requestToolCallConfirmation',
      // 2026-12-25 新增（WEB-FETCH-SSRF-1）：web_fetch 执行闸（toolExecutor 唯一消费点；
      // 与写入/脚本/自定义工具共用 confirmGate，不另造确认路径）。
      'requestWebFetchConfirmation',
      'requestWriteConfirmation',
      'setAllowedPaths',
      'setConfirmScripts',
      'setConfirmWrites',
      'setNoOverwriteRoots',
    ],
  }, // 来源 Agent.security / 宿主调用 6 个 / 文件 F:\zooique\memora\src\security\pathGuard.ts
  // SkillManager 已于 2026-11-16 升入导出面（EXPECTED 内登记，成员集逐字保留）——
  // 「可达但不导出」的旧登记此处退役，避免同一类两面重复冻结。
  TextPolishManager: {
    kind: 'class',
    members: ['polish', 'setBackgroundProvider'],
  }, // 来源 Agent.polish / 宿主调用 1 个 / 文件 F:\zooique\memora\src\agent\managers\textPolishManager.ts
  ToolExecutor: {
    kind: 'class',
    members: [
      // 2026-11-24 新增（§8 包内工具 · tasks/01 §8.4 R3 / R9）：切包时清掉上一包的包内工具，
      // 与 registerRolePackTools 成对（先清后注册，避免自家旧工具被判「已注册」冲突）。
      // 真消费者 = Agent.applyRolePackTools（每轮 Prepare / 切包 / 批准变更时重放）。
      // 定性 = 真能力：不注册包内工具时该方法早退，既有自定义工具表逐字不变。
      'clearRolePackTools',
      // 2026-12-23 新增（S1a · S0 诊断出口 / R15，非 Breaking）：只读解释当前工具面
      // （visible 与 list 逐项相等 + blocked 层号/原因），直接调 isToolExposed、不复制层序。
      // 真消费者 = 诊断与结构性守卫测试（内核 S0 验收）；零运行时行为变化。
      'explainToolSurface',
      'execute',
      'get allToolDefinitions',
      // 删后注记（2026-11-05 · 6.0.0 废弃清账）：`get builtinDefinitions` 为 5.5.0 更名后的
      // 转发别名（逐行等价 `allToolDefinitions`，全仓零调用），按 DEPRECATE-1 移除，不还原。
      'get currentToolWhitelist',
      'get list',
      // 2026-11-24 新增（工具面分组 · tasks/01 §7.6 锚点 3）：装配面已注册性核对口。
      // 真消费者 = Agent.reportUnknownDisableTools（切换角色包时核 strategy.act.disableTools
      // 是否都是已注册工具名）。定性 = 真能力：validator 是纯函数拿不到注册表，拼错的禁用
      // 条目在 isToolExposed 里永远匹配不上 = 静默失效，只有本口能报出来。
      'isKnownTool',
      'listResources',
      'listSkills',
      'planManager',
      'readResource',
      'readSkill',
      // 2026-11-24 新增（§8 包内工具 · tasks/01 §8.4 R9）：包内工具注册口——**全量预检 + 全量
      // 放弃**（批内任一与内置/SWITCH_OWNED/已注册同名 ⇒ 一个都不注册并逐个报冲突名），
      // 避免半注册的半残状态。真消费者 = Agent.applyRolePackTools。定性 = 真能力。
      'registerRolePackTools',
      'registerTool',
      'registerWork',
      'removeTool',
      'resolveSkillScript',
      'runSkillScript',
      'runTeamMeeting',
      'setBackgroundTaskScheduler',
      'setBackgroundTasks',
      'setBudgetProvider',
      // 2026-11-11 新增（子 agent v1 第二刀 · delegate_task）：装配期注入子会话派发端口，
      // 与 setImageReadPort / setDenyTools 同形态（注入后不再变更）。
      // 真消费者 = assembler.assembleComponents（runSubagent 闭包 + 并发计数闸）。
      // 定性 = 真能力：不注入时 delegate_task 结构上不可见（深度 1 的实现方式）。
      'setDelegateTask',
      // 2026-11-11 新增（子 agent v1 第一刀 · deny 轴）：装配期注入工具 deny 集，
      // 与 setToolWhitelist / setImageReadPort 同形态（装配注入后不再变更）。
      // 真消费者 = assembler.assembleComponents（AgentOptions.denyTools 透传）。
      'setDenyTools',
      'setExclusionRoundIdsProvider',
      // 2026-11-11 新增（模型按路径读图 · IMAGE-TOOL-MESSAGE-1）：装配期把
      // AgentOptions.imageReadPort 转交 builtinToolHandlers，与 setBackgroundTaskScheduler
      // 同形态（装配注入后不再变更）。真消费者 = assembler.createAgentLoopAndDeps。
      'setImageReadPort',
      'setMemoryInspector',
      'setOnMemoryRecalled',
      'setOnToolsChanged',
      'setSearchResultObserver',
      // 2026-12-24 新增（方案-MCP与全局技能归属治理 S2 · 工具面来源 a 会话授权，非 Breaking）：
      // 定性 = 真能力（非 no-op 谎报）：唯一消费点 isToolExposed 的 source='mcp' 分支
      // （会话授权命中 ⇒ 未挂载也放行）；只穿透挂载轴，组面 / allowOnly / deny 更前，
      // 只读闸 / 确认档 / 子会话只读在执行面另行裁决（D6）。真消费者 = 宿主会话授权对账
      // （用户勾选 server → 展开成工具名注入；切会话清空）。空集 = 撤销全部授权（默认态）。
      'setSessionGrant',
      // 2026-11-18 新增（KERNEL-TOOL-ALLOW-ONLY-1 · 工具面排他轴）：装配期注入封闭工具面，
      // 与 setDenyTools 同形态且语义互斥。真消费者 = assembler.assembleComponents
      // （AgentOptions.allowOnlyTools 透传）；定性 = 真能力：不注入时现有消费者逐字不变。
      'setToolAllowOnly',
      // 2026-11-24 新增（工具面分组 · tasks/01 §7.2）：组面启用口，与
      // setDenyTools / setToolAllowOnly 同为公开面方法但**不互斥**——三轴在 isToolExposed
      // 里取交集（组面只挡不放行），互斥会迫使清除宿主封闭面并留下无法恢复的 fail-open 窗口。
      // 真消费者 = Agent.applyRolePackToolExposure（每轮 Prepare 按 kind 派生）。
      // 定性 = 真能力：不启用时 toolGroupSurface 恒 null，isToolExposed 既有判据链逐字不变。
      'setToolGroupSurface',
      // 2026-12-23 新增（S1a · 工具面挂载轴，非 Breaking）：设置 MCP 挂载展开集（只对
      // source='mcp' 生效）。真消费者 = assembler（AgentOptions.toolMounts 透传）与宿主
      // mcp/runtime（registerServerTools 逐 server 展开后按 list_changed 重算）。
      // 定性 = 真能力：空集 = 全部未挂载（默认态），宿主原生工具行为零变化。
      'setToolMounts',
      'setToolWhitelist',
    ],
  }, // 来源 Agent.tools / 宿主调用 7 个 / 文件 F:\zooique\memora\src\agent\toolExecutor.ts
  WorkProjectionManager: {
    kind: 'class',
    members: [
      'contextBlock',
      'get isFileMalformed',
      'listWorks',
      'loadAndGetContextBlock',
      'refresh',
      'registerWork',
      // 2026-11-08 新增（常驻层字段翻转）：清单已登记条目的 resident 置/取消，
      // 七态结果码 + 同一写队列 + 只翻字段（不建条目），落点见设计 §5.4 / §6.1
      'setResident',
      // 2026-11-08 新增（宿主入口）：清单管理面的两项能力——归一常驻态的快照（宿主不得二次判
      // resident 字段）与「只删条目、不删源文件」的移除（四态 + 同一写队列）
      'listManagedWorks',
      'unregisterWork',
    ],
  }, // 来源 Agent.works / 宿主调用 3 个 / 文件 F:\zooique\memora\src\agent\managers\workProjection.ts
};

const actual = collectActualSurface();

/** 实际可达成员面：可达类型名 → { kind, members } */
function collectActualReachableSurface(): Record<string, { kind: string; members: string[] }> {
  const out: Record<string, { kind: string; members: string[] }> = {};
  for (const name of collectReachableTypeNames()) {
    const found = findClassOrInterfaceInSrc(name);
    if (!found) continue;
    out[name] = { kind: found.kind, members: collectMembers(found.kind, found.decl) };
  }
  return out;
}

const actualReachable = collectActualReachableSurface();

/** 可达层差异清单：类型增删 + 成员增删（双向），供红时报出可读定位 */
function diffReachableSurface(): string[] {
  const issues: string[] = [];
  const actualKeys = new Set(Object.keys(actualReachable));
  const expectedKeys = new Set(Object.keys(REACHABLE_MEMBERS));
  for (const k of actualKeys) if (!expectedKeys.has(k)) issues.push(`[新可达类型] ${k}`);
  for (const k of expectedKeys) if (!actualKeys.has(k)) issues.push(`[可达类型消失] ${k}`);
  for (const k of actualKeys) {
    const a = actualReachable[k];
    const e = REACHABLE_MEMBERS[k];
    if (!e || !a) continue;
    if (a.kind !== e.kind) issues.push(`[形态变更] ${k}: ${e.kind} → ${a.kind}`);
    const expSet = new Set(e.members);
    const actSet = new Set(a.members);
    for (const m of a.members) if (!expSet.has(m)) issues.push(`[新成员] ${k}.${m}`);
    for (const m of e.members) if (!actSet.has(m)) issues.push(`[成员消失] ${k}.${m}`);
  }
  return issues;
}

/** 成员级差异清单：kind 变更 + 成员增删（双向），供红时报出可读定位 */
function diffSurface(): string[] {
  const issues: string[] = [];
  const actualKeys = new Set(Object.keys(actual));
  const expectedKeys = new Set(Object.keys(EXPECTED));
  for (const k of actualKeys) if (!expectedKeys.has(k)) issues.push(`[新符号] ${k}`);
  for (const k of expectedKeys) if (!actualKeys.has(k)) issues.push(`[符号消失] ${k}`);
  for (const k of actualKeys) {
    const a = actual[k];
    const e = EXPECTED[k];
    if (!e || !a) continue;
    if (a.kind !== e.kind) issues.push(`[形态变更] ${k}: ${e.kind} → ${a.kind}`);
    const expSet = new Set(e.members);
    const actSet = new Set(a.members);
    for (const m of a.members) if (!expSet.has(m)) issues.push(`[新成员] ${k}.${m}`);
    for (const m of e.members) if (!actSet.has(m)) issues.push(`[成员消失] ${k}.${m}`);
  }
  return issues;
}

describe('公开成员面登记守卫（PUBLIC-MEMBER-SURFACE-1）', () => {
  it('扫描面自检：成员面符号量与总导出量非空（防守卫失明假绿）', () => {
    const exportCount = parseIndexExports().length;
    expect(exportCount).toBeGreaterThan(50);
    expect(Object.keys(actual).length).toBeGreaterThan(70);
  });

  /**
   * 符号量自检（2026-10-17 补）：把「EXPECTED 有多少个符号」从表头手写字改成机器夹。
   *
   * 判据 = 冻结基线顶层键数精确值。增删符号必须同步本数字（随 §3.2.1 定性流程一并改），
   * 不同步即红 ⇒ 表头虚数（历史曾自称 88、实为 86；自称 85、实为 83）不再可能。
   */
  it('符号量自检：EXPECTED 冻结符号数精确匹配（防表头自称计数腐化）', () => {
    const count = Object.keys(EXPECTED).length;
    expect(
      count,
      `\nEXPECTED 符号数 = ${count}，与本用例期望不符。\n` +
        `若本次确有增删符号：先在 EXPECTED 表反映差异 + 完成 §3.2.1 定性，再同步本数字；\n` +
        `若未增删：说明改动误触了基线表，撤销。`,
    ).toBe(84); // 2026-12-23：+1 = MountRecord（S1a 挂载表记录形状，已按 §3.2.1 定性为真能力）；2027-01-02：+1 = ProjectRoot（DSK-404 多根工作区成员根，真能力非 Breaking）
  });

  it('成员面与冻结基线一致（增删即红；红须按 §3.2.1 定性后显式更新 EXPECTED）', () => {
    const issues = diffSurface();
    const hint =
      `公开成员面发生增删/形态变更——先按 legacy-contract-audit-rules §3.2.1 人工定性：\n` +
      `  · 新成员：是真能力（补消费/文档）还是 no-op 谎报（删）？\n` +
      `  · 消失成员：是纠谎/收回（更新基线 + CHANGELOG 登记）还是误删（还原）？\n` +
      `定性结论即审查落点：把差异显式写进本文件 EXPECTED（禁止无审查直接对齐）。\n` +
      `已定性记录（2026-10-16 · 5.0.0）：\n` +
      `  ① AgentOptions.fileConsistencyCheck + FileConsistencyCheck 类型删除——全仓零读取僵尸字段\n` +
      `    （透传链路先删、project-rules 已宣告移除），属纠谎非删能力；FileConsistencyCheck 从未过\n` +
      `    index.ts 公开面，删除零破坏。\n` +
      `  ② SessionManager.heartbeat / isPaused / isRunning 提前于 DEPRECATE-1 计划删除（用户按\n` +
      `    SSOT/不带伤裁决）——isPaused/isRunning 是 status getter 的判据重复（三态两布尔吞 error 态）、\n` +
      `    heartbeat 是私有 touchCheckpoint 的机制外漏，三者内核+宿主+手册零消费；提前删除的代价\n` +
      `    = 4.x 升级者失去 deprecation 预警期，已由 CHANGELOG Breaking 段明示。\n` +
      `  ③ PUB-API-PRUNE-2 收面（2026-10-17 · 用户拍板照单全清）：\n` +
      `    - InMemoryStorage / InMemorySessionStore / LockManager 三类从公开面收回——默认实现/内部\n` +
      `      机制不挂公共面，宿主经接口（IStorage / ISessionStore）注入或走 createNodeSqliteStorage；\n` +
      `    - Agent 4 转发门面（appendPlanItem / injectSystemMessage / recover / triggerError）+\n` +
      `      RolePackManager.tryBuildMeetingPlan（摘类为模块级纯函数 buildMeetingPlanSkeleton）——\n` +
      `      纯转发/内部真用，删除不撤能力（真身在 sessionManager / prepare.ts 直调）；\n` +
      `    - 代价：4.x 升级者失去 deprecation 预警期，已由 CHANGELOG Breaking 段明示。\n` +
      `  ④ PUB-API-PRUNE-3 收面（2026-10-18）：ProjectRegistry 类从公开面收回——宿主零消费\n` +
      `    （hosts 全仓 grep 零命中）、能力由 agent.projects（ProjectManager）完全覆盖，且导出类\n` +
      `    会额外放出 register/unregister 无锁写能力（多进程撕裂风险面，读无险写有险不对称）；\n` +
      `    ProjectEntry 条目类型保留——agent.projects.list 返回 ProjectEntry[]，删则宿主无法标注。\n` +
      `    代价：4.x 升级者失去 deprecation 预警期，已由 CHANGELOG Breaking 段明示。\n` +
      `  ⑤ PR-SWITCH-1 整链删除（2026-10-18 · 形态定案「内核单 Agent，多项目由宿主各建实例」）：\n` +
      `    switchProject（Agent 方法）/ projectSwitched（事件）/ registryDir（AgentOptions 字段）/\n` +
      `    agent.projects 的 list·registerProject·unregisterProject / projects.json 写入 /\n` +
      `    ProjectEntry（类型）——六面同属「跨项目注册表」这一个概念，形态定案后全部落空：\n` +
      `    按名分支永不命中（注册表随项目级 dataDir 各一份、只登记自身），且注入 storage\n` +
      `    不随切换重建（换锚点不换配套）⇒ 不是没人用，是用会错。留任一角都会造出僵尸写入。\n` +
      `    ⚠ ④ 保留 ProjectEntry 的理由（agent.projects.list 返回它）**由 ⑤ 推翻**——整链删后\n` +
      `      该返回面不复存在。**推翻留痕、不回改 ④**：决策史按时间顺序保留原貌。\n` +
      `    保留的能力：项目名推断（摘为 projectManager 模块级纯函数 inferProjectName，\n` +
      `      供 ProjectContext.projectName 使用）；项目锁 / 存储编排 / 安全守卫全部不动。\n` +
      `    代价：4.x 升级者失去 deprecation 预警期，已由 CHANGELOG Breaking 段明示。` +
      `\n  ⑥ GOVERNANCE-SRC-1 整链退役（2026-10-18 · 用户拍板方案②，非走完 DEPRECATE-1 周期）：\n` +
      `    MemoryGovernance（类）/ agent.governance（getter）/ AgentEventMap.dedupCompleted 三面同删。\n` +
      `    判据 = **结构性恒空**，不是「暂时零消费」：门面四方法里 deduplicate / detectConflicts /\n` +
      `    suggest(undefined) 均逐 GOVERNANCE_SOURCES 取样，而该常量固定为空数组 ⇒ 恒返回空/零报告；\n` +
      `    唯一有效的 sourceHealth 走 getAllSources()，其信息已由 memory.stats().bySource 覆盖。\n` +
      `    治理模型现为写时取代（roundSummaryGenerator 的 supersedeSimilar + supersededBy 软指针）。\n` +
      `    连带拆除：MemoryAdvisor / DedupManager / GOVERNANCE_SOURCES / llmJudgeHelper /\n` +
      `      recallDefaults / 宿主 suggestions 通道（原恒早退，用户从未见过）。\n` +
      `    代价：4.x 升级者失去 deprecation 预警期，已由 CHANGELOG Breaking 段明示。` +
      `\n  ⑦ SessionMeta.archivedMessageCount 新增（2026-10-19 · ARCH-GAP-2 排雷，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：它是归档防重判据的**落盘副本**，真消费者明确且唯一\n` +
      `    —— SessionArchiver 写入（成功后并入 updateSessionMeta 的 partialMeta）+ 双源读取\n` +
      `    （内存 Map 未命中时回退本字段）；宿主 sessionStore 为「基底 spread + 覆盖」语义，\n` +
      `    透传落盘无损（JSON.parse 亦无损）。要它就是为了跨进程存活：否则宿主重启后对「内容\n` +
      `    未变、早归档过」的会话会重复烧一次 LLM。\n` +
      `    ⚠️ 与既有 messageCount（**当前**消息总数，列表展示用）语义不同、不可复用，故另立字段。\n` +
      `    代价 = 零（可选字段：老数据读不到即「不跳过」，自然降级，无 deprecation 需求）。\n` +
      `  ⑧ TextPolishManager.setBackgroundProvider 新增（2026-11-01 · BG-ESCALATE-1 收口，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：该类经 Agent.polish 对消费者可达，宿主点「润色」即走到它；\n` +
      `    缺此方法时用户改后台模型后润色仍走装配期实例（归档/摘要跟随、润色不跟随的可见不一致）。\n` +
      `    真消费者 = Agent.setBackgroundProvider（内核内调用，与 SessionArchiver / RoundSummaryGenerator 同构），\n` +
      `    行为由公开面 agent.polish.polish() 的 2 例测试 + 变异验证守护（移除注入即转红）。\n` +
      `    代价 = 零（新增方法，既有 polish 签名与语义不变）。\n` +
      `  ⑨ AgentOptions.noOverwriteRoots 新增（2026-11-02 · ASSET-WRITE-SCOPE-1，非 Breaking）：\n` +
      `    定性 = **保留键**：与 allowedPaths 并列但方向相反——白名单放宽可写面，\n` +
      `    本键收紧覆盖面（目标已存在 ⇒ write_file / delete_file 拒绝改写）。宿主装配期仍传参\n` +
      `    （assemble.ts 注入用户目录），但用户资产目录不在 allowedPaths ⇒ 白名单阶段即拒、本判据\n` +
      `    生产不可达 ⇒ 缺它也不会静默覆盖用户技能 / 角色包。计划 6.0.0 按 DEPRECATE-1 退役。\n` +
      `    判据本身仍有效，由 pathGuard.test.ts 的 6 例守护（移除判据即转红）；仅无生产命中点。\n` +
      `    代价 = 零（可选字段：缺省 [] = 不启用，既有调用零变化）。\n` +
      `  ⑩ AgentOptions.autoStartGc 新增（2026-11-05 · 6.0.0 E6，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：false = 「只登记不启动」——GCService 仍创建、\n` +
      `    gcNow() 仍可手动调用，只是不挂本实例的周期定时器。真消费者 = 宿主 assembleAgent\n` +
      `    （extension.ts 固定传 false）+ 宿主 MemoryGcScheduler 单点驱动；\n` +
      `    B 方案 N 实例共享同一对 sessionStore/roundStore 单例，不关自启则 N 个定时器重复扫同一份存储。\n` +
      `    行为由宿主 gcSingleScheduler.test.ts 的计数断言守护（两实例 / 3 周期 ⇒ 扫描恰好 3 次）。\n` +
      `    代价 = 零（可选字段：缺省 true，既有调用与单实例语义零变化）。` +
      `\n  ⑪ SessionMeta.activeRolePackName 新增（2026-11-07 · 角色包会话级落盘，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：它是「会话级角色选择」的**落盘真源**，否则重启后\n` +
      `    每个会话都回兜底包——用户选的「只读项目顾问」在重启后变成可写角色（安全承诺静默失效）。\n` +
      `    真消费者 = 宿主 sessionStore（切换成功后 updateSessionMeta 写）+ 装配期读取注入\n` +
      `    AgentOptions.activeRolePack（见 hosts 的 sessionRolePack.ts）；内核侧只读。\n` +
      `    行为由宿主 sessionRolePackPersistence.test.ts 守护（真写工具被拒 + 解析失败可见 notice）。\n` +
      `    代价 = 零（可选字段：老会话读不到 ⇒ 装配走兜底链，自然降级，无 deprecation 需求）。` +
      `\n  ⑫ SkillEntry.overriddenLayer 新增（2026-11-07 · 同名覆盖可见性，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：同名覆盖是合法语义（后加载者胜），此前被淘汰一方\n` +
      `    从 UI 静默消失（用户不知自己盖掉了谁 / 被谁盖掉）。本字段只在覆盖分支记录**被淘汰来源**，\n` +
      `    不参与生效判定、不进模型面。真消费者 = 宿主 skillAggregation.listVisibleSkills（直通 SkillDto），\n` +
      `    再由 settingsView 渲染为「已覆盖 X 同名技能」；行为由内核 skillManager 三段覆盖测试 +\n` +
      `    宿主 skillAggregation/settingsView 测试守护，变异验证（移除赋值/记录即转红）。\n` +
      `    代价 = 零（可选字段：缺省 = 未覆盖，既有调用与模型面零变化）。\n` +
      `  ⑬ SessionMeta.pinnedItems 新增（2026-11-08 · 会话级钉住清单，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：它是「加锁后留到本会话结束、跨重启接得上」的\n` +
      `    **落盘真源**；不落盘则重启后钉住全丢（用户以为还锁着，实际下一轮就不发了）。\n` +
      `    真消费者 = 宿主 sessionStore（锁定/解锁即 write）+ chatPanel 切会话回种 composer；\n` +
      `    内核不消费。**只存指针**（path/kind/range 或技能 name），正文/缓存一律不进元数据。\n` +
      `    行为由宿主 workspaceSessionStore merge 测试（显式 undefined 不抹既有）+ chatPanel\n` +
      `    pin 落盘测试守护；变异验证（让 merge 失去 undefined 保护 / 改存正文即转红）。\n` +
      `    代价 = 零（可选字段：缺省 = 无钉住，老会话自然降级为空，无 deprecation 需求）。` +
      `\n  ⑭ 三张展示标签表退出公开面（2026-11-10 · SSOT-OWNERSHIP-1，Breaking）：\n` +
      `    BACKGROUND_TASK_STATUS_LABELS / COMPRESS_TARGET_LABELS / defaultSessionTitle 三值导出同批收回。\n` +
      `    定性 = 纠错非删能力：三者都是**展示文案**，按「模型面归内核、展示面归消费者」归还所有权；\n` +
      `    值域仍公开（CompressTarget / BackgroundTask['status']），穷尽键红闸随表迁到消费者构建。\n` +
      `    BACKGROUND_TASK_STATUS_LABELS 继续在内核内部喂回流通知——模型可见面逐字不变（不是行为变更）。\n` +
      `    真消费者 = 宿主 sessionTitle.ts / chatNoticeOps.ts / panelSnapshots.ts（同批自建穷尽表）。\n` +
      `    代价：6.x 升级者失去三个值导出（CHANGELOG Breaking 段明示），内核内部行为零变化。` +
      `\n  ⑮ 引用计数残骸与内置渲染器退役（2026-11-10 · 7.0.0，Breaking）：\n` +
      `    Round.refCount（必填字段）/ IRoundStore.incrementRef / IRoundStore.decrementRef /\n` +
      `    MemoraError.format() 四项同批删除。\n` +
      `    定性 = 纠错非删能力：前三项是「引用真源已迁到会话 roundIds」后留下的旧机制残骸——\n` +
      `    两个方法早已是 no-op、字段冻结为存在性标记，任何读取方都得不到真实引用数；\n` +
      `    format() 是**展示面渲染器**，按「展示面归消费者」归还所有权（宿主与 mcp 各自拼接）。\n` +
      `    旧档相容：带 refCount 的旧 rounds/*.json 反序列化时未知键被忽略（实测，非注释推断）。\n` +
      `    代价：7.x 升级者失去上述四个成员（CHANGELOG Breaking 段明示）。` +
      `\n  ⑯ Round.origin 新增（2026-11-14 · 输入来源标记，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：二值 \`'user' | 'hosted'\`，区分真人输入与托管通道输入；\n` +
      `    零迁移不回填——缺省 \`undefined\` 本身就是「用户输入」的事实，回填等于伪造历史。\n` +
      `    真消费者 = 宿主 \`historyLoad.loadRoundBasedHistory\` / \`turnProjection\` 投影到 \`RoundView\`\n` +
      `    （气泡标签渲染属下一片，本片只打通数据层）；内核写入 = \`appendUser\`，\`forkSession\` 只复制\n` +
      `    Round ID 指针、不重写轮文件 ⇒ 每轮 origin 作为历史事实天然保留。\n` +
      `    代价 = 零（可选字段：老轮次读不到 ⇒ 按用户输入解释，无 deprecation 需求）。` +
      `\n  ⑰ SessionMeta.origin 新增（2026-11-14 · 会话来源标记，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：二值 \`'user' | 'hosted'\`，供会话列表区分来源。\n` +
      `    真消费者 = 宿主 \`sessionList.toSessionSummary\` → \`session_list_data.origin\`（本片只走数据层，\n` +
      `    不渲染图标）；写入方 = 宿主 \`createSession\` / \`forkSession\` 调用方显式传值，**不从父会话继承**。\n` +
      `    代价 = 零（可选字段：老会话读不到 ⇒ 按用户会话解释，无 deprecation 需求）。` +
      `\n  ⑱ SessionMeta.declaredPaths 新增（2026-11-14 · 托管开活范围声明，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：记录这条活声明要动哪块，供主控范围门禁判重叠；\n` +
      `    真消费者 = 宿主 \`workSessionTools\` 的 \`readDeclaredScopes\`（读侧直接读元数据，\n` +
      `    不反推历史轮次——历史有 60 轮上限，窗口一满声明就查不到）；写入方 = 宿主 \`createSession\`\n` +
      `    （创建时与标题同批），\`forkSession\` 不复制（分叉是另一条活，范围须重声明）。\n` +
      `    语义 = **记录不是权限**：不表达父子关系，不当门禁授权依据。\n` +
      `    代价 = 零（可选字段：老会话读不到 ⇒ 按「没有声明」如实降级，不猜范围）。` +
      `\n  ㉑ SessionMeta.workOrder 新增（2026-11-17 · 托管开活语义边界，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：这段话描述「要解决什么问题、不解决什么问题」，\n` +
      `    是 SessionMeta.declaredPaths（技术范围：动哪些路径）的**补充**而非替代——两者不同维度，\n` +
      `    不可互替（Worker 拿到 declaredPaths=['src/agent'] 知道不能动 ui/，但不知道能不能重构 src/agent）。\n` +
      `    真消费者 = Worker loop（消费前检查字段存在）+ 宿主事件钩子更新 workStatus 时对比边界；\n` +
      `    写入方 = 宿主 \`createSession\`（主控 create_session 工具的 mandate 参数，创建时与 title/paths 同批）；\n` +
      `    **不从父会话继承**（分叉是另一条活，边界须重声明）。\n` +
      `    语义 = **记录不是权限**：不表达父子关系，不当门禁授权依据。\n` +
      `    代价 = 零（可选字段：老会话 / 自助会话读不到 ⇒ 如实降级，不猜边界）。` +
      `\n  ㉒ SessionMeta.workStatus 新增（2026-11-17 · 托管活工作状态，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：枚举字符串 'working'/'blocked'/'completed'/'failed'，\n` +
      `    追踪这条活当前状态。AgentLoop 在 src/agent/loop.ts 与 SessionMeta 零耦合（grep 确认），\n` +
      `    所有更新必须经宿主事件钩子：createSession 直接写 'working'（Worker 会话创建后立即执行，\n` +
      `    无 queued 中间态）+ questionPending 钩子写 'blocked' + 终态通知写 'completed'/'failed'。\n` +
      `    真消费者 = 宿主工作台状态投影（优先读本字段，字段为空时 fallback 到轮次状态投影）。\n` +
      `    写入方 = 宿主事件钩子回调（origin='hosted' 判定守卫自助会话零影响）。\n` +
      `    代价 = 零（可选字段：老会话 / 自助会话读不到 ⇒ 工作台用既有投影逻辑，无 deprecation）。` +
      `\n  ⑲ Round.dispatchedBy 新增（2026-11-15 · 派发归属，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：\`{ from, via }\`，\`from\` 是创建者会话 id、\`via\` 是\n` +
      `    \`'delegate'\`（派发到已有会话）/ \`'create'\`（助手开会话的首轮）——盘上两种来源可分辨，\n` +
      `    反查即可回答「这条会话是谁派来的」，无需宿主另存派发台账（用户拍板的 SSOT 约束）。\n` +
      `    真消费者 = 宿主 \`workspaceRoundStore.getDispatch\`（索引级读口）→ \`workbenchHistory\n` +
      `    .collectDispatchedChildren\`（按会话从末尾往前 20 轮、命中即停重建「被派过活」清单）。\n` +
      `    写入方 = 宿主两处 \`agent.chat(opts)\`（\`dispatchHostedInput\` / \`hostedSessionCreate\`），\n` +
      `    只记**真的落了轮**的动作：被拒 / 超时 / 目标不存在不建轮，因此天然不写。\n` +
      `    代价 = 零（可选字段：老轮次读不到 ⇒ 反查不认、也不许倒推创建者，无 deprecation 需求）。\n` +
      `\n  ㉓ ToolDefinition.group + RolePackMeta.kind 新增（2026-11-24 · 工具面分组，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：\n` +
      `      · group 是工具分组唯一分类真源（readonly / act / orchestrate），消费面 =\n` +
      `        ToolExecutor.isToolExposed 的查询期组谓词（strategy.act.disableGroups 判据）。\n` +
      `      · kind 是角色包工种（work / assistant），消费面 = Agent.applyRolePackToolExposure\n` +
      `        按 §7.2 单轴规则派生 allowedGroups（assistant ⇒ 只留 orchestrate 组）。\n` +
      `    缺省即保守：无 group ⇒ fail-closed 归 act；无 kind ⇒ work（存量包行为零变化）。\n` +
      `    代价 = 零（两个都是可选字段：老 manifest / 老工具定义读不到即按缺省解释，\n` +
      `    无 deprecation 需求，不还原、不写 CHANGELOG）。\n` +
      `  ㉔ ProcessMetricsPayload.deliveryComplete 新增（2026-12-17 · 证据面交付完整性，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：消费面 = 宿主流尾 metrics 构造\n` +
      `      （webview/helpers/processEventMerge.buildFlowMetricsPayload 透传、\n` +
      `      mergeMetricsPayload 取末段），值由内核 judgeRoundDelivery 从盘面证据求值。\n` +
      `    为什么必须与 success 并列：撞顶 / 截断轮以 complete 收场 ⇒ success:true，\n` +
      `      把它压回 success 就等于继续把「没给完」记成成功（DELIVERY-COMPLETE-1 的症状）。\n` +
      `    代价 = 零（可选字段：旧数据缺省 = 未求值，读方不得按 true 解释，无需 deprecation）。` +
      `\n  ㉕ ToolExecutor.setSessionGrant(names) 新增（2026-12-24 · 方案-MCP与全局技能归属治理 S2，非 Breaking）：\n` +
      `    定性 = **真能力**（非 no-op 谎报）：会话授权（暴露来源 a）的注入口，消费点 =\n` +
      `    ToolExecutor.exposureBlockLayer 的 source='mcp' 分支（命中即放行未挂载的池内工具）。\n` +
      `    只穿透挂载轴：组面前置否决 / allowOnly / deny 均更前；只读闸 / 确认档 / 子会话只读\n` +
      `    在执行面另行裁决（D6，内核 toolRunner 只读闸测试 + 宿主装配测试守护）。\n` +
      `    真消费者 = 宿主会话授权对账（勾选 server → 展开成工具名注入，切会话清空）；\n` +
      `    代价 = 零（不调用时空集，isToolExposed 既有判据链逐字不变）。`;
    expect(
      issues,
      `\n成员面差异 ${issues.length} 项：\n${issues.map((s) => `  - ${s}`).join('\n')}\n${hint}`,
    ).toEqual([]);
  });

  /**
   * 可达层扫描面自检（2026-10-27 补）：防止「可达层恒空 ⇒ 守卫失明假绿」。
   *
   * 判据三件：① 可达类型集合非空（真解析出类型名）；② `SecurityGuard` 必在其中（实证它
   * 经 `Agent.get security` 可达且**不在导出面**）；③ 可达层实际成员面非空。
   */
  it('可达层扫描面自检：可达类型非空且含 SecurityGuard（防守卫失明假绿）', () => {
    // 显式放宽超时（2026-10-27 实测）：本用例要全仓解析 TS 类型图，覆盖率插桩下耗时约 5-12s
    //   > 默认 5s ⇒ 覆盖率闸门恒红。断言本身是确定性的（集合非空 + 必含 SecurityGuard），
    //   放宽的只是时限，不掩盖任何失败。
    const reachableNames = collectReachableTypeNames();
    expect(reachableNames.size).toBeGreaterThan(0);
    expect([...reachableNames], 'SecurityGuard 必在可达类型集合内').toContain('SecurityGuard');
    expect(Object.keys(actualReachable).length).toBeGreaterThan(0);
  }, 30_000);

  it('可达成员面与冻结基线一致（增删即红；红须按 §3.2.1 定性后显式更新 REACHABLE_MEMBERS）', () => {
    const issues = diffReachableSurface();
    const hint =
      `可达成员面（不挂导出面、但经公开成员返回类型对消费者可达的类）发生增删/形态变更——\n` +
      `先按 legacy-contract-audit-rules §3.2.1 人工定性：\n` +
      `  · 新成员：是真能力（补消费/文档）还是 no-op 谎报（删）？\n` +
      `  · 消失成员：是纠谎/收回（更新基线 + CHANGELOG 登记）还是误删（还原）？\n` +
      `定性结论即审查落点：把差异显式写进 REACHABLE_MEMBERS（禁止无审查直接对齐）。\n` +
      `已定性记录（2026-10-27 · 闭合 5.1.0 遗留）：\n` +
      `  ① SecurityGuard 全表入册——该类虽未从 src/index.ts 导出（5.1.0 CHANGELOG 明写），\n` +
      `    但 Agent.get security 返回它 ⇒ 消费者可达。宿主真实消费 setConfirmWrites /\n` +
      `    setConfirmScripts / setAllowedPaths（设置面板热更新 + 装配层注入），5.1.0 新增的\n` +
      `    requestToolCallConfirmation 亦在其上 ⇒ 删改这些方法此前**零闸门红**（真伤）。\n` +
      `    本层闭合该缺口。\n` +
      `  ② ToolExecutor.setToolGroupSurface / isKnownTool 新增（2026-11-24 · 工具面分组，非 Breaking）：\n` +
      `    定性 = **真能力**：\n` +
      `      · setToolGroupSurface 是组面启用口（Agent.applyRolePackToolExposure 每轮 Prepare 调用），\n` +
      `        与 setDenyTools / setToolAllowOnly 同为公开面方法，但三轴**不互斥**、在 isToolExposed\n` +
      `        里取交集（组面只挡不放行）；互斥会迫使清掉宿主封闭面且切回时无法恢复（fail-open）。\n` +
      `      · isKnownTool 供装配期核对 strategy.act.disableTools 是否都是已注册工具名\n` +
      `        （tasks/01 §7.6 锚点 3）——validator 无 IO 判不了未知名，只有本口能报。\n` +
      `    不注入 / 不启用时 toolGroupSurface 恒 null，isToolExposed 既有判据链逐字不变。`;
    expect(
      issues,
      `\n可达成员面差异 ${issues.length} 项：\n${issues.map((s) => `  - ${s}`).join('\n')}\n${hint}`,
    ).toEqual([]);
  });
});

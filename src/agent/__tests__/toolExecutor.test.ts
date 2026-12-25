/**
 * 工具执行器单元测试
 *
 * 覆盖：
 *   - read_file：成功 / 路径越界 / 黑名单
 *   - write_file：成功（owner+confirmWrites=false 自动批准）/ 父目录自动创建 / 路径越界 / 黑名单
 *   - list_dir：默认项目根 / 递归 / 深度限制 / 忽略 node_modules / 黑名单
 *   - search_memories：match 模式 / near 模式 / 空查询 / 注入限制
 *   - 自定义工具：注册/路由/审批闸（confirmPolicy：always 拒绝与确认 / audit 自动放行 / 缺省不过闸）+ removeTool 注销
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import {
  ToolExecutor,
  sanitizeExternalText,
  BUILTIN_TOOLS,
  DEFAULT_EXPOSED_TOOLS,
  SUBAGENT_DENIED_TOOLS,
  SWITCH_OWNED_TOOL_NAMES,
} from '@/agent/toolExecutor.js';
import type { WebSearchExecInfo } from '@/agent/toolExecutor.js';
// 内置工具定义全量（P2 守卫：deny 清单里的每个名字必须在真实定义中存在）
// resolveWriteCapability：写盘判定的唯一派生点（写盘全集守卫不再按 readonly 标记猜）
import { ALL_BUILTIN_TOOL_DEFS, resolveWriteCapability } from '@/agent/builtinTools.js';
import { LOOP_CONSTANTS } from '@/agent/constants.js';
// 重试分类的唯一判据（本文件用它锚「失败码 → 是否可重试」的结论，不自行复写集合）
import { isRetryableToolError } from '@/agent/managers/toolCallHelpers.js';
import { estimateTokensText } from '@/agent/contextManager.js';
import {
  SecurityGuard,
  type AuditEvent,
  type WriteConfirmationInfo,
} from '@/security/pathGuard.js';
import { InMemoryStorage } from '@/memory/inMemoryStorage.js';
import { BackgroundTaskRegistry } from '@/agent/backgroundTasks.js';
import type { IMemoryStorage } from '@/memory/storageInterface.js';
import type { ICodeExecutionProvider } from '@/code-exec/types.js';
import type { IProjectSearchProvider, ProjectTextSearchResult } from '@/project-search/types.js';
import type { IWebSearchProvider, SearchResult } from '@/web-search/types.js';
// 真实实现（非 mock）：失败语义的守卫必须打在生产代码路径上，mock 提供者测不出置位位次
import { FetchWebSearchProvider } from '@/web-search/fetchWebSearchProvider.js';
import type { IFetchProvider } from '@/web-fetch/types.js';
import { MemoraError, toolError, ToolErrorCode } from '@/utils/errors.js';
import { type ToolOutcome } from '@/agent/managers/toolCallHelpers.js';
// ADR-045 V4：能力声明 → 工具白名单映射（验证「陷阱」链路，而非只验证常量）
import { resolveCapabilityTools } from '@/role-pack/capabilityMap.js';

describe('工具执行器（6 个工具）', () => {
  let tmpProject: string;
  let tmpData: string;
  let index: IMemoryStorage;
  let security: SecurityGuard;
  let executor: ToolExecutor;

  beforeAll(async () => {
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-tool-proj-'));
    tmpData = mkdtempSync(join(tmpdir(), 'memora-tool-data-'));

    // 创建项目结构
    mkdirSync(join(tmpProject, 'src'), { recursive: true });
    mkdirSync(join(tmpProject, 'node_modules'), { recursive: true });
    mkdirSync(join(tmpProject, '.git'), { recursive: true });
    writeFileSync(join(tmpProject, 'src/index.ts'), 'export const x = 1;\n', 'utf-8');
    writeFileSync(join(tmpProject, 'src/utils.ts'), 'export const y = 2;\n', 'utf-8');
    writeFileSync(join(tmpProject, 'README.md'), '# Test Project\n', 'utf-8');
    writeFileSync(join(tmpProject, 'node_modules/should-be-ignored.ts'), 'ignore me\n', 'utf-8');
    writeFileSync(join(tmpProject, '.git/config'), 'ignore me too\n', 'utf-8');

    // SecurityGuard：owner + confirmWrites=false（自动批准）
    security = new SecurityGuard(tmpProject, tmpData, [], false, 'owner');

    // InMemoryStorage（纯内存实现，无需 better-sqlite3）
    index = new InMemoryStorage();

    // 插入一些测试记忆
    await index.upsert({
      id: 'mem-1',
      content: 'Memora 万物皆记忆，记忆统一为类型 + 永久性',
      source: 'rule',
      name: 'core-rule',
      createdAt: '2026-06-01T00:00:00Z',
      accessedAt: '2026-06-01T00:00:00Z',
    });
    await index.upsert({
      id: 'mem-2',
      content: 'TypeScript strict 模式下禁止 any 隐式转换',
      source: 'skill',
      name: 'typescript-skill',
      createdAt: '2026-06-01T00:00:00Z',
      accessedAt: '2026-06-01T00:00:00Z',
    });

    executor = new ToolExecutor(tmpProject, security, index);
  });

  afterAll(async () => {
    await index.close?.();
    // Windows 下 Temp 目录常被系统服务（搜索索引/Defender 扫描）持续握持，
    // rmSync 会 EPERM——清理属 best-effort：EPERM/EBUSY 记警告留路径供追查，
    // 不让环境噪音把 171 个通过用例整个标红；其他错误照抛不吞
    const rmBestEffort = async (p: string): Promise<void> => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          rmSync(p, { recursive: true, force: true });
          return;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== 'EPERM' && code !== 'EBUSY') throw err;
          if (attempt === 3) {
            console.warn(`[test] 临时目录清理失败（系统占用，可忽略）：${p}`);
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, attempt * 200));
        }
      }
    };
    await rmBestEffort(tmpProject);
    await rmBestEffort(tmpData);
  });

  describe('BUILTIN_TOOLS 注册表', () => {
    it('应注册 23 个内置工具', () => {
      const names = BUILTIN_TOOLS.map((t) => t.name);
      expect(names.length).toBe(23);
      expect(names).toContain('delete_file');
      expect(names).toContain('run_team_meeting');
    });

    it('allToolDefinitions 应含全部内置 + 条件工具（只读闸查询源，不受白名单影响）', () => {
      const defs = executor.allToolDefinitions;
      const names = defs.map((t) => t.name);
      // 始终内置 23 + 条件 5（web_search / web_fetch / run_code / search_project / delegate_task）
      expect(names.length).toBe(28);
      expect(names).toContain('write_file');
      expect(names).toContain('web_search');
      expect(names).toContain('web_fetch');
      expect(names).toContain('run_code');
      expect(names).toContain('search_project');
      expect(names).toContain('delegate_task');
      expect(names).toContain('compress_context');
      expect(names).toContain('remember_intel');
      // 只读闸语义完整性：写/执行工具非只读（falsy），读工具只读（含 web_search 4-2 修复）
      expect(defs.find((t) => t.name === 'write_file')!.readonly).toBeFalsy();
      expect(defs.find((t) => t.name === 'run_code')!.readonly).toBeFalsy();
      expect(defs.find((t) => t.name === 'web_search')!.readonly).toBe(true);
      expect(defs.find((t) => t.name === 'web_fetch')!.readonly).toBe(true);
      // search_project 只读搜索，readonly 语义覆盖
      expect(defs.find((t) => t.name === 'search_project')!.readonly).toBe(true);
      // delegate_task 只读：子会话自身只读，父会话 readonly 模式下仍可派活
      expect(defs.find((t) => t.name === 'delegate_task')!.readonly).toBe(true);
      // 渐进披露的四个读工具（READONLY-BUILTIN-1）：只读标记必须显式 true
      for (const name of ['read_skill', 'read_resource', 'list_resources', 'list_skills']) {
        expect(defs.find((t) => t.name === name)!.readonly, `${name} 缺 readonly:true`).toBe(true);
      }
    });

    it('白名单只收窄暴露面，不收窄只读闸查询面（run_code 被过滤仍在 allToolDefinitions）', () => {
      // 白名单只控「LLM 可见/可调」，不改变 execute 路由与只读闸的覆盖面
      executor.setToolWhitelist(['read_file']);
      const exposed = executor.list.map((t) => t.name);
      const all = executor.allToolDefinitions.map((t) => t.name);
      expect(exposed).not.toContain('run_code');
      expect(all).toContain('run_code');
      executor.setToolWhitelist(null);
    });

    it('allToolDefinitions 含自定义工具（未声明 readonly 的写工具也进闸查询面）', () => {
      const customWrite = {
        name: 'custom_write_probe',
        description: '测试写工具',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: '目标路径' } },
          required: ['path'],
        },
      };
      executor.registerTool(customWrite as never, async () => 'ok');
      const defs = executor.allToolDefinitions;
      expect(defs.map((t) => t.name)).toContain('custom_write_probe');
      // 缺省 readonly = false（契约：未声明即写操作）——只读闸据此拒绝
      expect(defs.find((t) => t.name === 'custom_write_probe')!.readonly).toBeFalsy();
      executor.removeTool('custom_write_probe');
    });

    it('每个工具应有 name + description + parameters（含 required 数组）', () => {
      for (const tool of BUILTIN_TOOLS) {
        expect(tool.name).toBeTruthy();
        expect(tool.description).toBeTruthy();
        expect(tool.parameters.type).toBe('object');
        expect(Array.isArray(tool.parameters.required)).toBe(true);
      }
    });
  });

  describe('工具暴露模型（默认常驻 vs 角色启动，tool-exposure-model 探索草稿）', () => {
    afterEach(() => {
      // 复位白名单，避免用例间污染
      executor.setToolWhitelist(null);
    });

    it('toolWhitelist=null 时全部内置暴露（含特权工具 task_table_write）', () => {
      const names = executor.list.map((t) => t.name);
      expect(names).toContain('read_file');
      expect(names).toContain('task_table_write');
    });

    it('DEFAULT_EXPOSED_TOOLS 必须含 read_image（暴露条件化的前提是先在常驻集里有资格）', () => {
      // 防空转守卫：集合被整体清空时，下面的 has() 断言会静默全绿——先钉住集合非空与几个已知成员
      expect(DEFAULT_EXPOSED_TOOLS.size).toBeGreaterThan(0);
      expect(DEFAULT_EXPOSED_TOOLS.has('read_file')).toBe(true);
      expect(DEFAULT_EXPOSED_TOOLS.has('write_file')).toBe(true);
      // read_image 的「常驻」只回答角色包白名单是否豁免；真正暴露由 loop.resolveActiveTools
      // 逐 step 按 provider 视觉位（imageReadPort / supportsVision）条件化裁剪。
      // 若常驻集里删掉它，条件化逻辑永远无从生效——这条断言就是防那个静默失效。
      expect(DEFAULT_EXPOSED_TOOLS.has('read_image')).toBe(true);
    });

    it('DEFAULT_EXPOSED_TOOLS 必须含 run_team_meeting（无能力键 ⇒ 只能靠常驻暴露）', () => {
      // 它没有任何 capabilities 映射键：一旦移出常驻集，声明了 capabilities 的角色包
      // 会永久失去该工具且无键可解锁（静默功能裁剪）。这条断言钉住「能力位只管权限、
      // 不管功能」的边界——删掉常驻集条目即红。
      expect(DEFAULT_EXPOSED_TOOLS.has('run_team_meeting')).toBe(true);
    });

    it('空白名单（[]）时：常驻工具仍暴露（含任务表——内核必要基建，非特权）', () => {
      executor.setToolWhitelist([]);
      const names = executor.list.map((t) => t.name);
      // 常驻豁免集（判据 A：项目内/内核自有）不受白名单影响
      expect(names).toContain('read_file');
      expect(names).toContain('write_file');
      expect(names).toContain('run_project_script');
      expect(names).toContain('read_skill');
      // 任务表是内核多步任务必要基建（直接暴露）→ 空白名单仍可见
      expect(names).toContain('task_table_write');
      expect(names).toContain('task_table_update');
      // 外部网络 / 任意代码类特权仍被过滤
      expect(names).not.toContain('run_code');
    });

    it('声明 web:search 白名单时：常驻 + 任务表暴露，外部网络特权按注入过滤', () => {
      // 未注入 webSearchProvider 时 web_search 条件工具不进入 baseTools；任务表为常驻不受影响
      executor.setToolWhitelist(['web_search']);
      const names = executor.list.map((t) => t.name);
      expect(names).toContain('read_file');
      // 任务表是内核必要基建，非特权 → 声明 web_search 白名单仍暴露
      expect(names).toContain('task_table_write');
    });

    it('delegate_task 在常驻集：端口注入后空白名单仍暴露（角色包声明不再决定可见性）', () => {
      const exec = new ToolExecutor(tmpProject, security, index);
      // 注入派发端口 = 装配层已完成接线；常驻集判定与端口注入是两条独立前提
      exec.setDelegateTask(async () => ({
        status: 'completed',
        text: '[SUBAGENT:completed]\n正文',
        durationMs: 0,
      }));
      exec.setToolWhitelist([]);
      expect(exec.list.map((t) => t.name)).toContain('delegate_task');
    });

    it('delegate_task 的「可见」仍以端口注入为前提：未注入时不进 list（深度 1 的结构性保证）', () => {
      const exec = new ToolExecutor(tmpProject, security, index);
      exec.setToolWhitelist([]);
      // 常驻集只回答「白名单是否豁免」，不负责把未装配的条件工具塞进 assembledTools
      expect(exec.list.map((t) => t.name)).not.toContain('delegate_task');
    });

    it('白名单收窄同步收口执行面（EXPOSURE-GATE-1）：未暴露工具硬点名 → blocked not_exposed', async () => {
      // 旧口径「暴露面控制 ≠ execute 拦截」已被本闸改写：收窄暴露面即收窄可执行面。
      // 样本用宿主动态注册工具 + allow-only 排他轴：2026-12-13 起全部内置工具都有暴露归属
      //（常驻 / 能力键 / 条件注入），默认装配下已无「已装配但非常驻」的内置样本
      //（G1 修复后 run_team_meeting 已归常驻）。用独立实例避免注册污染共享 executor。
      const probeExec = new ToolExecutor(tmpProject, security, index);
      probeExec.registerTool(
        {
          name: 'exposure_fixture_probe',
          description: '测试夹具：验证未暴露工具的执行闸',
          parameters: { type: 'object', properties: {}, required: [] },
        },
        async () => 'ok',
      );
      // 自定义工具（缺省 source='host'）在 isToolExposed 里放行，故用 allow-only 轴收窄（排他，先于 customTools）
      probeExec.setToolAllowOnly(['read_file']);
      const outcomes: ToolOutcome[] = [];
      const text = await probeExec.execute(
        'exposure_fixture_probe',
        JSON.stringify({}),
        undefined,
        (o) => outcomes.push(o),
      );
      expect(text).toContain('[ERR:TOOL:NOT_EXPOSED]');
      expect(outcomes[0]).toMatchObject({ status: 'blocked', blockedReason: 'not_exposed' });
    });
  });

  // ─── EXPOSURE-GATE-1：未暴露工具的执行侧单点拒绝 ───────────────────────
  describe('EXPOSURE-GATE-1 执行闸（暴露面 = 可执行面）', () => {
    afterEach(() => {
      // 复位白名单与 deny 面，避免用例间污染
      executor.setToolWhitelist(null);
      executor.setDenyTools([]);
    });

    it('已注册但本轮未暴露 ⇒ blocked not_exposed，且 provider 零调用', async () => {
      const search = vi.fn().mockResolvedValue([]);
      const exec = new ToolExecutor(tmpProject, security, index, { search });
      // 本轮可见面只有 read_file：web_search 虽已装配，但未暴露
      exec.setToolWhitelist(['read_file']);
      expect(exec.list.map((t) => t.name)).not.toContain('web_search');

      const outcomes: ToolOutcome[] = [];
      const text = await exec.execute(
        'web_search',
        JSON.stringify({ query: '不该执行' }),
        undefined,
        (o) => outcomes.push(o),
      );
      // 可读拒绝：说明「本轮未暴露」而不是空泛失败
      expect(text).toContain('[ERR:TOOL:NOT_EXPOSED]');
      expect(text).toContain('web_search');
      expect(text).toContain('本轮未暴露');
      // 可归因：blocked + not_exposed（非 failed，非 permission_denied）
      expect(outcomes[0]).toMatchObject({ status: 'blocked', blockedReason: 'not_exposed' });
      // 拒绝发生在执行前：provider 一次都没被调
      expect(search).not.toHaveBeenCalled();
    });

    it('deny 轴收窄 ⇒ 文案不单点归因「白名单」（K3-NOTEXPOSED-CAUSE-1）', async () => {
      const search = vi.fn().mockResolvedValue([]);
      const exec = new ToolExecutor(tmpProject, security, index, { search });
      // 子会话 / 宿主按面禁用：走 deny 减法轴，与能力位白名单无关
      exec.setDenyTools(['web_search']);

      const text = await exec.execute('web_search', JSON.stringify({ query: '不该执行' }));
      expect(text).toContain('[ERR:TOOL:NOT_EXPOSED]');
      // 旧文案把四轴收窄一律说成「角色包能力白名单未开启该能力」——错因会把模型
      // 引向错误的排查方向；现在按唯一判定链精确归因到 deny 层，不得回退成白名单或笼统文案
      expect(text).toContain('deny 清单');
      expect(text).not.toContain('白名单');
      expect(search).not.toHaveBeenCalled();
    });

    it('常驻集零变化：空白名单下 read_file 照常执行', async () => {
      executor.setToolWhitelist([]);
      const text = await executor.execute('read_file', JSON.stringify({ path: 'README.md' }));
      // 未落到执行闸 ⇒ 结果就是真实读取内容（不是 NOT_EXPOSED 文本）
      expect(text).toContain('# Test Project');
      expect(text).not.toContain('NOT_EXPOSED');
    });

    it('自定义工具零变化：空白名单下仍可执行（宿主原生 source=host 注册即暴露）', async () => {
      const def = {
        name: 'exposure_probe_tool',
        description: '执行闸豁免探针',
        parameters: { type: 'object' as const, properties: {}, required: [] },
      };
      try {
        executor.setToolWhitelist([]);
        executor.registerTool(def, async () => 'custom-ok');
        const text = await executor.execute('exposure_probe_tool', JSON.stringify({}));
        expect(text).toBe('custom-ok');
      } finally {
        executor.removeTool('exposure_probe_tool');
      }
    });

    it('loop 前置处理工具零变化：常驻豁免集恒在暴露面，本闸不会加 not_exposed', () => {
      // 这三个工具在 loop 进入 executor 前就被旁路处理（compress/remember 分支、ask 挂起），
      // 根本走不到本方法；此前置判定只确认「执行闸没有把它们误标成未暴露」。
      executor.setToolWhitelist([]);
      const visibleNames = executor.list.map((t) => t.name);
      for (const name of ['compress_context', 'remember_intel', 'ask_user']) {
        expect(visibleNames, `${name} 应放行（host 来源注册即暴露）`).toContain(name);
      }
    });

    it('已知代价（口径 b · 执行时现算）：同轮内暴露面收窄会拒掉模型刚看到的 web_search', async () => {
      const search = vi.fn().mockResolvedValue([]);
      const exec = new ToolExecutor(tmpProject, security, index, { search });
      exec.setToolWhitelist(['web_search']);
      // 模型本轮 LLM 调用看到的工具面确实含 web_search
      expect(exec.list.map((t) => t.name)).toContain('web_search');
      // 同一轮内角色切换 / 能力收窄（真实入口 switchRolePack → setToolWhitelist）
      exec.setToolWhitelist([]);

      const outcomes: ToolOutcome[] = [];
      const text = await exec.execute(
        'web_search',
        JSON.stringify({ query: '本轮刚看到' }),
        undefined,
        (o) => outcomes.push(o),
      );
      // 这是**已知接受的代价**（口径 b）：执行时现算无法回溯「本次 LLM 调用下发了什么」，
      // 因此模型刚看到的工具也可能在执行时被判未暴露。不是 bug；改口径 a（消费 LLM 快照）
      // 才能消除，但那要改快照契约，故不做。
      expect(text).toContain('[ERR:TOOL:NOT_EXPOSED]');
      expect(outcomes[0]).toMatchObject({ status: 'blocked', blockedReason: 'not_exposed' });
    });

    it('已知代价（口径 b · 不消费 loop 逐轮过滤）：searchDisabled 不进执行闸判据', async () => {
      const search = vi.fn().mockResolvedValue([]);
      const exec = new ToolExecutor(tmpProject, security, index, { search });
      // 搜索硬上限命中后，loop 用 searchDisabled 从**下一次 LLM 调用**的工具集剔除 web_search
      // （resolveActiveTools），但不回写 executor.list ⇒ 执行闸只认能力面，不认逐轮屏蔽。
      // 同批内的限额拦截仍由 search_limit 护栏负责，避免把「限额」误报成「未暴露」。
      expect(exec.list.map((t) => t.name)).toContain('web_search');
    });
  });

  // ─── deny 轴（工具面第二根轴 · 减法；子 agent v1 第一刀）──────────────
  describe('deny 轴（denyTools：唯一减法，必须压过自定义工具放行分支）', () => {
    afterEach(() => {
      // 复位 deny 集与白名单，避免用例间污染（默认 = 空 deny + null 白名单 = 父会话行为）
      executor.setDenyTools([]);
      executor.setToolWhitelist(null);
    });

    it('deny 内置常驻写工具：list 不含 + 执行闸拒绝（与只读闸是两道不同保证）', async () => {
      executor.setDenyTools(['write_file', 'delete_file']);
      const names = executor.list.map((t) => t.name);
      // deny 的保证是「看不见」：从模型可见面移除（只读闸管的是「跑不动」，见 toolRunner 用例）
      expect(names).not.toContain('write_file');
      expect(names).not.toContain('delete_file');
      // 同族只读工具不受牵连
      expect(names).toContain('read_file');

      // 执行闸复用同一判定：模型硬点名也被拒（防止「看不见但能跑」的假安全）
      const outcomes: ToolOutcome[] = [];
      const text = await executor.execute(
        'write_file',
        JSON.stringify({ path: 'denied.txt', content: 'x' }),
        undefined,
        (o) => outcomes.push(o),
      );
      expect(text).toContain('[ERR:TOOL:NOT_EXPOSED]');
      expect(outcomes[0]).toMatchObject({ status: 'blocked', blockedReason: 'not_exposed' });
    });

    it('变异钉：deny 必须早于 customTools.has(name)，否则自定义写工具绕过 deny', async () => {
      // 变异方向：把 deny 判断挪到 `customTools.has(name)` 之后 ⇒ 本用例必红。
      // 自定义 / MCP 工具都走 customTools 分支（host 放行 / mcp 按挂载；层序上 deny 早于该分支），
      // 只测内置工具覆盖不到这条缝。
      const def = {
        name: 'deny_custom_write_probe',
        description: '宿主注册的写工具探针',
        parameters: {
          type: 'object' as const,
          properties: { path: { type: 'string', description: '目标路径' } },
          required: ['path'],
        },
      };
      try {
        executor.registerTool(def as never, async () => 'custom-write-ok');
        // 对照组：未 deny 时确实走「自定义工具放行」分支（证明探针命中的是那条缝）
        expect(executor.list.map((t) => t.name)).toContain('deny_custom_write_probe');

        executor.setDenyTools(['deny_custom_write_probe']);
        expect(executor.list.map((t) => t.name)).not.toContain('deny_custom_write_probe');

        const outcomes: ToolOutcome[] = [];
        const text = await executor.execute(
          'deny_custom_write_probe',
          JSON.stringify({ path: 'x.txt' }),
          undefined,
          (o) => outcomes.push(o),
        );
        expect(text).toContain('[ERR:TOOL:NOT_EXPOSED]');
        expect(outcomes[0]).toMatchObject({ status: 'blocked', blockedReason: 'not_exposed' });
      } finally {
        executor.removeTool('deny_custom_write_probe');
      }
    });

    it('父会话零变化：deny 默认空集时常驻工具照常可见、可执行', async () => {
      // 未调用 setDenyTools（默认空集）⇒ 行为与改动前完全一致
      const names = executor.list.map((t) => t.name);
      expect(names).toContain('write_file');
      expect(names).toContain('run_command');
      expect(names).toContain('ask_user');
      const text = await executor.execute('read_file', JSON.stringify({ path: 'README.md' }));
      expect(text).toContain('# Test Project');
    });

    it('SUBAGENT_DENIED_TOOLS 常量清单按副作用覆盖：写盘 / 执行 / 交互 / 父状态 + 职责例外', () => {
      // 清单是子会话唯一减法真源：写/执行面、loop 层交互（ask_user）、
      // 以及有副作用但不写盘的常驻工具（改父会话 / 项目状态）都必须在内。
      // 全集比对（排序后）：多一项、少一项、名字改错都会红——arrayContaining 证明不了「该有的都在」。
      const EXPECTED = [
        // 写盘
        'write_file',
        'delete_file',
        // 执行
        'run_command',
        'kill_command',
        'run_project_script',
        'run_skill_script',
        'run_code',
        // 交互（readonly: true，只读闸管不到，靠 deny 从可见面移除）
        'ask_user',
        // 有副作用但不写盘
        'remember_intel',
        'task_table_write',
        'task_table_update',
        'register_work',
        // 职责例外：队长对外的评审端口，唯一不按副作用禁的一项
        'run_team_meeting',
      ];
      expect([...SUBAGENT_DENIED_TOOLS].sort()).toEqual([...EXPECTED].sort());

      // 守卫：每个名字必须在内置工具定义里真实存在——拼错一个名字现在等于静默失效
      const realNames = new Set(ALL_BUILTIN_TOOL_DEFS.map((t) => t.name));
      for (const name of SUBAGENT_DENIED_TOOLS) {
        expect(
          realNames.has(name),
          `SUBAGENT_DENIED_TOOLS 中的 "${name}" 不存在于内置工具定义`,
        ).toBe(true);
      }

      // 清单内不得混入纯读工具（防止有人凭工具名直觉扩大 deny 误伤子会话）
      for (const readOnlyName of ['read_file', 'list_dir', 'search_memories', 'search_project']) {
        expect(SUBAGENT_DENIED_TOOLS).not.toContain(readOnlyName);
      }

      // ── 全集缺口守卫：写盘工具全集由工具定义派生，补上「新增内置写工具却忘登记」的静默缺口 ──
      // 上面 EXPECTED 是手写名单，与常量同改即双绿；本段照 SWITCH_OWNED_TOOL_NAMES 守卫的范式
      // （读定义收集，不维护名单）：凡元数据判定为写盘的内置工具，必须在拒绝集内。
      // 判据只认工具定义行的 `diskWrite` 声明（唯一派生点 `resolveWriteCapability`），不认 `readonly`
      // 标记：search_memories 声明 readonly:true 却写 accessedAt、task_table_write 未声明 readonly
      // 却在拒绝集里——见 toolExecutor.ts SUBAGENT_DENIED_TOOLS 注释「必须按内容判，不按 readonly 标记判」。
      /** 「元数据判定为写盘」（`diskWrite` 非 `none`）的内置工具名全集（含条件工具，不论 provider 是否注入） */
      const diskWriteToolNames = ALL_BUILTIN_TOOL_DEFS.map((tool) => tool.name).filter(
        (name) => resolveWriteCapability(name) !== 'none',
      );
      // 防空转：派生集若因元数据缺失 / 派生逻辑变化变成空集，下面的循环会静默全绿
      expect(diskWriteToolNames.length).toBeGreaterThan(0);
      expect(diskWriteToolNames).toContain('write_file');
      for (const name of diskWriteToolNames) {
        expect(
          SUBAGENT_DENIED_TOOLS,
          `内置写工具「${name}」（diskWrite 非 none）必须登记进 SUBAGENT_DENIED_TOOLS`,
        ).toContain(name);
      }
      // 已知残余（**勿读成全覆盖**）：下面 6 项 diskWrite 均为 'none'，都推不出「必须禁」，
      // 仍靠上方那条手写全集断言（:456）把它们锁在 deny 集里，按进集理由分四类：
      //   · 父状态：remember_intel / task_table_write / task_table_update（改父会话情报区 / 任务表）；
      //   · 交互：ask_user（在 loop 层挂起父会话，子会话没有应答通道）；
      //   · 职责例外：run_team_meeting（唯一按职责而非副作用禁的）；
      //   · 执行面副作用：kill_command（diskWrite:'none'，进集理由与 run_command 同一句，
      //     见 toolExecutor.ts 拒绝集注释「执行：run_command / kill_command」）。
      // 硬边界：本守卫只防**正向缺口**（元数据说写盘却没进 deny）；**反向缺口**
      // （进了 deny 但元数据说 none）它防不住，那 6 项就是反向缺口，靠手写断言兜。
    });

    it('run_team_meeting 属职责例外：deny 生效后从可见面移除（不是靠白名单顺带隐藏）', () => {
      // 对照组：父会话默认（whitelist=null）可见 —— 证明它走的是特权工具分支，
      // 不依赖常驻豁免，也不会被空白名单「顺手」隐藏。
      expect(executor.list.map((t) => t.name)).toContain('run_team_meeting');

      // 只加 deny（不改白名单）：若常量里删掉这一行，本断言会转红
      executor.setDenyTools(['run_team_meeting']);
      expect(executor.list.map((t) => t.name)).not.toContain('run_team_meeting');

      // 子会话完整配置（deny 常量 + toolWhitelist=[]）下同样不可见
      executor.setToolWhitelist([]);
      executor.setDenyTools(SUBAGENT_DENIED_TOOLS);
      expect(executor.list.map((t) => t.name)).not.toContain('run_team_meeting');
    });
  });

  // ─── allow-only 轴（工具面排他轴 · 封闭工具面唯一可表达的形态）─────────
  describe('allow-only 轴（allowOnlyTools：全集即名单，customTools 与常驻集不豁免）', () => {
    afterEach(() => {
      // null = 撤销排他、回既有路径，任何时候都允许（与 deny 是否为空无关）
      executor.setToolAllowOnly(null);
      executor.setDenyTools([]);
      executor.setToolWhitelist(null);
    });

    it('排他收口常驻写工具：未列入的 write_file / run_command 不可见且执行闸拒绝', async () => {
      executor.setToolAllowOnly(['read_file']);
      const names = executor.list.map((t) => t.name);
      expect(names).toContain('read_file');
      // 这四条是变异面：把 allow-only 判定挪到 DEFAULT_EXPOSED_TOOLS 之后，它们全漏
      expect(names).not.toContain('write_file');
      expect(names).not.toContain('delete_file');
      expect(names).not.toContain('run_command');
      expect(names).not.toContain('task_table_write');

      // 暴露面 = 可执行面（EXPOSURE-GATE-1）：硬点名同样拒绝，不是「看不见但能跑」
      const outcomes: ToolOutcome[] = [];
      const text = await executor.execute(
        'write_file',
        JSON.stringify({ path: 'leak.txt', content: 'x' }),
        undefined,
        (o) => outcomes.push(o),
      );
      expect(text).toContain('[ERR:TOOL:NOT_EXPOSED]');
      expect(outcomes[0]).toMatchObject({ status: 'blocked', blockedReason: 'not_exposed' });
    });

    it('变异钉：allow-only 必须早于 customTools.has(name)，否则 MCP / 自定义写工具漏进封闭面', async () => {
      // 变异方向：把排他判定挪到 `customTools.has(name)` 之后 ⇒ 本用例必红。
      // 自定义 / MCP 都走 customTools 分支（host 放行 / mcp 按挂载），只测内置工具覆盖不到这条缝。
      const def = {
        name: 'allow_only_custom_write_probe',
        description: '宿主注册的写工具探针',
        parameters: {
          type: 'object' as const,
          properties: { path: { type: 'string', description: '目标路径' } },
          required: ['path'],
        },
      };
      try {
        executor.registerTool(def as never, async () => 'custom-write-ok');
        // 对照组：未启用排他时确实走「自定义工具放行」分支（证明探针命中那条缝）
        expect(executor.list.map((t) => t.name)).toContain('allow_only_custom_write_probe');

        executor.setToolAllowOnly(['read_file']);
        expect(executor.list.map((t) => t.name)).not.toContain('allow_only_custom_write_probe');

        const outcomes: ToolOutcome[] = [];
        const text = await executor.execute(
          'allow_only_custom_write_probe',
          JSON.stringify({ path: 'x.txt' }),
          undefined,
          (o) => outcomes.push(o),
        );
        expect(text).toContain('[ERR:TOOL:NOT_EXPOSED]');
        expect(outcomes[0]).toMatchObject({ status: 'blocked', blockedReason: 'not_exposed' });
      } finally {
        executor.removeTool('allow_only_custom_write_probe');
      }
    });

    it('空数组是显式「一个都不给」，不是默认值；白名单也不能把特权工具加回来', () => {
      // 独立实例：空数组必须照常注入（判 undefined 而非 length），否则封闭面退化成全开
      const exec = new ToolExecutor(tmpProject, security, index);
      exec.setToolWhitelist(['web_search']);
      exec.setToolAllowOnly([]);
      expect(exec.list).toHaveLength(0);
    });

    it('与 deny 双向互斥：后设的一方装配期抛错，不静默择一（避免两套判据）', () => {
      executor.setDenyTools(['write_file']);
      expect(() => executor.setToolAllowOnly(['read_file'])).toThrow(/语义互斥/);

      executor.setDenyTools([]);
      executor.setToolAllowOnly(['read_file']);
      expect(() => executor.setDenyTools(['write_file'])).toThrow(/语义互斥/);
      // 空 deny 是默认态，不触发冲突
      expect(() => executor.setDenyTools([])).not.toThrow();
    });

    it('撤销排他回到既有路径：null 后常驻工具逐字恢复', () => {
      executor.setToolAllowOnly(['read_file']);
      expect(executor.list.map((t) => t.name)).not.toContain('write_file');
      executor.setToolAllowOnly(null);
      expect(executor.list.map((t) => t.name)).toContain('write_file');
      expect(executor.list.map((t) => t.name)).toContain('run_command');
    });

    it('默认关闭：未调用 setter 时行为与改动前逐字一致', () => {
      const names = executor.list.map((t) => t.name);
      expect(names).toContain('write_file');
      expect(names).toContain('run_command');
      expect(names).toContain('ask_user');
    });
  });

  describe('run_project_script（默认开放：项目内已有脚本执行）', () => {
    // 本族三条为真进程 spawn，与 run_command / run_code 族同口径显式放宽到 20s
    // （5s 缺省在门禁负载下假超时，2026-10-07 实锤；耗时非被测行为，断言全在结果面）
    it('成功执行项目内脚本（扩展名推断运行时，cwd=项目根）', { timeout: 20_000 }, async () => {
      // scripts/ 放脚本，验证相对根路径 + cwd=项目根（脚本可读项目相对文件）
      mkdirSync(join(tmpProject, 'scripts'), { recursive: true });
      writeFileSync(
        join(tmpProject, 'scripts/echo-env.js'),
        "const fs = require('node:fs'); const p = require('node:path'); console.log('cwd-project-root:', fs.existsSync(p.join(process.cwd(), 'README.md'))); console.log('stdout-ok');",
        'utf-8',
      );
      const result = await executor.execute(
        'run_project_script',
        JSON.stringify({ script_path: 'scripts/echo-env.js' }),
      );
      // 成功且 cwd 锚定项目根（能读项目内 README.md）
      expect(result).toContain('cwd-project-root: true');
      expect(result).toContain('stdout-ok');
    });

    it(
      'args 传入单字符串时被类型修正为数组（array 类型自动修正分支）',
      { timeout: 20_000 },
      async () => {
        // scripts/ 放脚本，读取 argv 验证 args 在修正后以数组形式透传
        mkdirSync(join(tmpProject, 'scripts'), { recursive: true });
        writeFileSync(
          join(tmpProject, 'scripts/env-argv.js'),
          "process.argv.forEach((a, i) => console.log('ARG', i, a));",
          'utf-8',
        );
        // args 传 JSON 字符串（非数组）→ validateAndCoerceArgs 修正为 [单值]
        const result = await executor.execute(
          'run_project_script',
          JSON.stringify({ script_path: 'scripts/env-argv.js', args: 'hello' }),
        );
        // 修正后 args=['hello'] 进入脚本 argv
        expect(result).toContain('hello');
      },
    );

    it('路径越界（../ 穿越项目根）时拒绝执行', async () => {
      const result = await executor.execute(
        'run_project_script',
        JSON.stringify({ script_path: '../escape.sh' }),
      );
      expect(result).toContain('PATH_DENIED');
    });

    it('缺少 script_path 参数时抛参数错误（schema 必填校验拦截）', async () => {
      await expect(executor.execute('run_project_script', JSON.stringify({}))).rejects.toThrow(
        '工具参数缺失',
      );
    });

    it('guest 模式（无确认回调）时 fail-closed 拒绝', async () => {
      // guest 强制确认；未注入 confirmationHandler → confirmScriptRun fail-closed → 拒绝
      const guestSecurity = new SecurityGuard(tmpProject, tmpData, [], false, 'guest');
      const guestExecutor = new ToolExecutor(tmpProject, guestSecurity, index);
      const result = await guestExecutor.execute(
        'run_project_script',
        JSON.stringify({ script_path: 'scripts/echo-env.js' }),
      );
      expect(result).toContain('SCRIPT_DECLINE');
    });

    it(
      'timeout_seconds 透传内核执行器：短超时脚本即 [SCRIPT_TIMEOUT]（超时弹性）',
      { timeout: 20_000 },
      async () => {
        // 死循环脚本 + 显式 1s（最小 clamp）超时：验证 timeout_seconds 参数真实生效（不卡默认 60s）
        writeFileSync(join(tmpProject, 'scripts/hang.js'), 'while (true) {}', 'utf-8');
        const result = await executor.execute(
          'run_project_script',
          JSON.stringify({ script_path: 'scripts/hang.js', timeout_seconds: 1 }),
        );
        expect(result).toContain('SCRIPT_TIMEOUT');
      },
    );

    it('旧键 timeoutMs 被显式拒绝（不静默回落 60s，且脚本不执行）', async () => {
      // 8.0.0 改名遗留：schema 不认 timeoutMs，若放过就会按 60s 跑——长脚本被提前杀且日志像「脚本自己挂了」
      mkdirSync(join(tmpProject, 'scripts'), { recursive: true });
      writeFileSync(join(tmpProject, 'scripts/noop.js'), "console.log('should-not-run');", 'utf-8');
      await expect(
        executor.execute(
          'run_project_script',
          JSON.stringify({ script_path: 'scripts/noop.js', timeoutMs: 60_000 }),
        ),
      ).rejects.toThrow(/timeout_seconds/);
    });
  });

  describe('read_skill（渐进披露 L2）', () => {
    it('未注入 readSkill 回调时返回不可用提示', async () => {
      const result = await executor.execute('read_skill', JSON.stringify({ name: 'write' }));
      expect(result).toContain('read_skill 不可用');
    });

    it('注入 readSkill 回调后返回技能正文', async () => {
      executor.readSkill = async (name) =>
        name === 'write' ? '## 写作技能\n1. 起草\n2. 润色' : null;
      const result = await executor.execute('read_skill', JSON.stringify({ name: 'write' }));
      expect(result).toContain('起草');
      expect(result).toContain('润色');
    });

    it('超长技能正文被截断到上限（防超长技能注入上下文）', async () => {
      executor.readSkill = async () => 'x'.repeat(60_000);
      const result = await executor.execute('read_skill', JSON.stringify({ name: 'huge' }));
      // 50KB 上限 + 截断省略号：返回不被超长技能正文撑爆
      expect(result.length).toBeLessThanOrEqual(50_001);
      expect(result.endsWith('…')).toBe(true);
    });

    it('技能不存在时返回 NOT_FOUND（集合查找失败，可重试）', async () => {
      executor.readSkill = async () => null;
      const outcomes: ToolOutcome[] = [];
      const result = await executor.execute(
        'read_skill',
        JSON.stringify({ name: 'nope' }),
        undefined,
        (o) => outcomes.push(o),
      );
      expect(result).toContain('[ERR:TOOL:NOT_FOUND]');
      // 结构化面与文本面同源：码在字段里，重试分类读得到（不再靠前缀是否匹配）
      expect(outcomes[0]!.errorCode).toBe('NOT_FOUND');
      expect(isRetryableToolError(outcomes[0]!)).toBe(true);
    });

    it('缺少 name 参数时应抛 MemoraError（必填参数校验）', async () => {
      await expect(executor.execute('read_skill', JSON.stringify({}))).rejects.toThrow(
        '工具参数缺失',
      );
    });
  });

  describe('register_work（作品投影登记）', () => {
    it('未注入 registerWork 回调时返回不可用提示', async () => {
      const result = await executor.execute(
        'register_work',
        JSON.stringify({ path: 'docs/a.md', description: '说明' }),
      );
      expect(result).toContain('register_work 不可用');
    });

    it('注入 registerWork 回调后返回登记结果', async () => {
      executor.registerWork = async (path, description) => ({
        reason: 'registered' as const,
        text: `✅ 已登记作品索引：${path}（${description}）`,
      });
      const result = await executor.execute(
        'register_work',
        JSON.stringify({ path: 'docs/a.md', description: '说明' }),
      );
      expect(result).toContain('✅ 已登记作品索引');
      expect(result).toContain('docs/a.md');
    });

    it('register_work 失败按原因分出口：三条都发有码 failed（不许被兜底成 ok）', async () => {
      // 回归锚：原实现 `return '[ERR:REGISTER_FAILED] …'` 不 emit outcome，
      // 而 runOne 的兜底是「未 emit ⇒ ok」且明令不扫文本前缀 ⇒ 登记失败在结构面成了成功。
      const cases = [
        { reason: 'path-denied' as const, code: 'PATH_NOT_ALLOWED' },
        { reason: 'list-malformed' as const, code: 'UNKNOWN' },
        { reason: 'write-failed' as const, code: 'UNKNOWN' },
      ];
      for (const c of cases) {
        executor.registerWork = async () => ({ reason: c.reason });
        const outcomes: ToolOutcome[] = [];
        const out = await executor.execute(
          'register_work',
          JSON.stringify({ path: 'docs/a.md', description: '说明' }),
          undefined,
          (o) => outcomes.push(o),
        );
        expect(outcomes, `${c.reason} 必须 emit 一条 outcome`).toHaveLength(1);
        expect(outcomes[0]!.status).toBe('failed');
        expect(outcomes[0]!.errorCode).toBe(c.code);
        expect(out.startsWith(`[ERR:TOOL:${c.code}]`)).toBe(true);
        // 三种原因都不是模型能自纠的：白名单 / 索引文件损坏 / 原子写失败
        expect(isRetryableToolError(outcomes[0]!)).toBe(false);
      }
      executor.registerWork = undefined;
    });

    it('缺少必填参数（path/description）时应抛 MemoraError', async () => {
      executor.registerWork = async () => ({ reason: 'registered' as const, text: 'ok' });
      await expect(
        executor.execute('register_work', JSON.stringify({ path: 'docs/a.md' })),
      ).rejects.toThrow('工具参数缺失');
    });
  });

  describe('run_skill_script（渐进披露 L3）', () => {
    it('未注入 runSkillScript 回调时返回不可用提示', async () => {
      const result = await executor.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'lint.ts' }),
      );
      expect(result).toContain('run_skill_script 不可用');
    });

    it('超长输出被截断到上限（8-1 对齐 run_code 防护，防刷屏撑爆上下文）', async () => {
      // 尾部打标记 TAIL：长输出的失败原因常在尾部（缺口 D），截断必须留住它
      // （B2-a 契约：回调返结构化事实，stdout 载体）
      executor.runSkillScript = async () => ({
        stdout: `${'x'.repeat(50_000)}TAIL`,
        stderr: '',
        exitCode: 0,
        timedOut: false,
      });
      const result = await executor.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'lint.ts' }),
      );
      // 20KB 内容预算（+ 省略标记本身）：返回不被超长输出撑爆
      expect(result.length).toBeLessThanOrEqual(20_000 + 40);
      // 尾部可见（旧契约是纯头截断 + '…' 结尾，已按缺口 D 定案变更）
      expect(result.endsWith('TAIL')).toBe(true);
      // 中间省略量如实标注（静默截断 = 假阴性）
      expect(result).toContain('[省略 ');
    });

    it('正常输出原样返回（不截断）', async () => {
      // 成功脚本（exitCode 0）经 formatScriptResult 后 stdout 原样呈现
      executor.runSkillScript = async () => ({
        stdout: 'lint 通过，0 errors',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      });
      const result = await executor.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'lint.ts' }),
      );
      expect(result).toBe('lint 通过，0 errors');
    });

    it('owner + confirmScripts=false 默认放行（来源可信，无人值守可跑）', async () => {
      executor.runSkillScript = async () => ({
        stdout: 'ok',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      });
      const result = await executor.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'lint.ts' }),
      );
      expect(result).toBe('ok');
    });

    it('guest 模式（无确认回调）时 fail-closed 拒绝（定案：受限权限下技能脚本不豁免确认）', async () => {
      // guest 恒确认；未注入 confirmationHandler → confirmScriptRun fail-closed → 拒绝
      const guestSecurity = new SecurityGuard(tmpProject, tmpData, [], false, 'guest');
      const guestExecutor = new ToolExecutor(tmpProject, guestSecurity, index);
      guestExecutor.runSkillScript = async () => ({
        stdout: '不应执行',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      });
      const result = await guestExecutor.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'lint.ts' }),
      );
      expect(result).toContain('SCRIPT_DECLINE');
    });

    it('owner + confirmScripts=true（无确认回调）时 fail-closed 拒绝（开关对技能脚本生效）', async () => {
      const strictSecurity = new SecurityGuard(tmpProject, tmpData, [], false, 'owner', true);
      const strictExecutor = new ToolExecutor(tmpProject, strictSecurity, index);
      strictExecutor.runSkillScript = async () => ({
        stdout: '不应执行',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      });
      const result = await strictExecutor.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'lint.ts' }),
      );
      expect(result).toContain('SCRIPT_DECLINE');
    });

    it('owner + confirmScripts=true + 确认回调：同意放行 / 拒绝拦截', async () => {
      const strictSecurity = new SecurityGuard(tmpProject, tmpData, [], false, 'owner', true);
      const strictExecutor = new ToolExecutor(tmpProject, strictSecurity, index);

      // 回调同意 → 放行执行（成功 stdout 经 formatScriptResult 原样呈现）
      strictSecurity.onWriteConfirmation(async () => true);
      strictExecutor.runSkillScript = async () => ({
        stdout: 'lint 通过，0 errors',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      });
      const ok = await strictExecutor.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'lint.ts' }),
      );
      expect(ok).toBe('lint 通过，0 errors');

      // 回调拒绝 → SCRIPT_DECLINE，脚本不执行
      strictSecurity.onWriteConfirmation(async () => false);
      strictExecutor.runSkillScript = async () => ({
        stdout: '不应执行',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      });
      const declined = await strictExecutor.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'lint.ts' }),
      );
      expect(declined).toContain('SCRIPT_DECLINE');
    });

    // ─── CMD-1-CONTENT：技能脚本正文裁决（resolver 定位 → 读正文 → 同一个 classifyCommand）───
    //
    // 面板判据与 run_code / run_project_script 同源：正文进 confirmScriptRun(content)，
    // deny 恒拦 / always-ask 恒弹 / normal 回落档位；拿不到正文（resolver 未注入或返 null）
    // = 只判档位（与补齐前一致）；读失败 / 超长 = fail-closed decline。

    /** 写一个技能脚本文件（resolver 的返回值指向它），返回绝对路径 */
    const writeSkillScript = (name: string, content: string): string => {
      const dir = join(tmpProject, '.skill-scripts');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, name);
      writeFileSync(file, content, 'utf-8');
      return file;
    };

    /** 本组专用执行器（owner + confirmScripts=false = 默认自动放行档；独立 guard 防回调串扰） */
    const makeOwnerExecutor = (): { exec: ToolExecutor; sec: SecurityGuard } => {
      const sec = new SecurityGuard(tmpProject, tmpData, [], false, 'owner');
      return { exec: new ToolExecutor(tmpProject, sec, index), sec };
    };

    it('CMD-1-CONTENT：正文命中 deny ⇒ 恒拦（默认放行档也拒，脚本未执行）', async () => {
      const { exec } = makeOwnerExecutor();
      exec.resolveSkillScript = () => writeSkillScript('cleanup.mjs', 'rm -rf /\n');
      let executed = false;
      exec.runSkillScript = async () => {
        executed = true;
        return { stdout: '不应执行', stderr: '', exitCode: 0, timedOut: false };
      };
      const result = await exec.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'cleanup.mjs' }),
      );
      expect(result).toContain('SCRIPT_DECLINE');
      expect(executed).toBe(false);
    });

    it('CMD-1-CONTENT：正文命中 always-ask ⇒ 恒弹（默认放行档也弹）；拒绝 ⇒ decline 不执行', async () => {
      const { exec, sec } = makeOwnerExecutor();
      exec.resolveSkillScript = () =>
        writeSkillScript('deploy.mjs', '#!/bin/sh\ngit push origin main\n');
      let asked = false;
      sec.onWriteConfirmation(async () => {
        asked = true;
        return false;
      });
      let executed = false;
      exec.runSkillScript = async () => {
        executed = true;
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
      };
      const result = await exec.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'deploy.mjs' }),
      );
      expect(asked).toBe(true);
      expect(result).toContain('SCRIPT_DECLINE');
      expect(executed).toBe(false);
    });

    it('CMD-1-CONTENT：正文命中 always-ask + 批准 ⇒ 放行执行', async () => {
      const { exec, sec } = makeOwnerExecutor();
      exec.resolveSkillScript = () => writeSkillScript('commit.mjs', 'git commit -m "chore"');
      sec.onWriteConfirmation(async () => true);
      exec.runSkillScript = async () => ({
        stdout: 'committed',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      });
      const result = await exec.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'commit.mjs' }),
      );
      expect(result).toBe('committed');
    });

    it('CMD-1-CONTENT：正文 normal ⇒ 回落档位（默认自动放行，不弹窗）', async () => {
      const { exec, sec } = makeOwnerExecutor();
      exec.resolveSkillScript = () => writeSkillScript('test.mjs', 'npm test');
      let asked = false;
      sec.onWriteConfirmation(async () => {
        asked = true;
        return true;
      });
      exec.runSkillScript = async () => ({
        stdout: 'ok',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      });
      const result = await exec.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'test.mjs' }),
      );
      expect(asked).toBe(false);
      expect(result).toBe('ok');
    });

    it('CMD-1-CONTENT：resolver 返 null ⇒ 不传正文，维持既有 NOT_FOUND 语义', async () => {
      const { exec } = makeOwnerExecutor();
      exec.resolveSkillScript = () => null;
      let executed = false;
      exec.runSkillScript = async () => {
        executed = true;
        return null;
      };
      const result = await exec.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'ghost.mjs' }),
      );
      expect(result).toContain('[ERR:TOOL:NOT_FOUND]');
      expect(executed).toBe(true);
    });

    it('CMD-1-CONTENT：未注入 resolver ⇒ 不读正文、只判档位（行为与补齐前一致）', async () => {
      // 正文写着 deny 内容，但无 resolver = 拿不到正文 ⇒ 默认放行执行（旧行为钉子）
      writeSkillScript('blacklisted.mjs', 'rm -rf /\n');
      const { exec } = makeOwnerExecutor();
      exec.runSkillScript = async () => ({
        stdout: 'ran-without-content',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      });
      const result = await exec.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'blacklisted.mjs' }),
      );
      expect(result).toBe('ran-without-content');
    });

    it('CMD-1-CONTENT：正文读取失败 ⇒ fail-closed decline（不执行）', async () => {
      const { exec } = makeOwnerExecutor();
      exec.resolveSkillScript = () => join(tmpProject, '.skill-scripts', 'gone.mjs');
      let executed = false;
      exec.runSkillScript = async () => {
        executed = true;
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
      };
      const result = await exec.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'gone.mjs' }),
      );
      expect(result).toContain('SCRIPT_DECLINE');
      expect(result).toContain('正文读取失败');
      expect(executed).toBe(false);
    });

    it('CMD-1-CONTENT：正文超 SCRIPT_READ_MAX_LEN ⇒ fail-closed decline（不执行）', async () => {
      const { exec } = makeOwnerExecutor();
      exec.resolveSkillScript = () => writeSkillScript('huge.mjs', 'x'.repeat(200_001));
      let executed = false;
      exec.runSkillScript = async () => {
        executed = true;
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
      };
      const result = await exec.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'huge.mjs' }),
      );
      expect(result).toContain('SCRIPT_DECLINE');
      expect(result).toContain('字符上限');
      expect(executed).toBe(false);
    });
  });

  describe('★ 原生 outcome（SCRIPT-2 B2-a · 三脚本族 status 断言）', () => {
    /** 构造原生 outcome 捕获器：execute 第 4 参传入，按调用次序收集结构化结果 */
    function makeSink(): { readonly list: readonly ToolOutcome[]; sink: (o: ToolOutcome) => void } {
      // 收集数组：断言 status 与 text 同源关系的唯一事实面
      const list: ToolOutcome[] = [];
      return { list, sink: (o) => list.push(o) };
    }

    /** run_code 用本地执行器（mock provider：boom 脚本退出码 1，其余成功） */
    const codeProvider: ICodeExecutionProvider = {
      async execute(code) {
        if (code.includes('boom')) {
          return { stdout: '', stderr: 'reference error', exitCode: 1, timedOut: false };
        }
        return { stdout: 'code-ok', stderr: '', exitCode: 0, timedOut: false };
      },
    };
    let codeExec: ToolExecutor;

    beforeAll(() => {
      codeExec = new ToolExecutor(
        tmpProject,
        security,
        index,
        undefined,
        undefined,
        undefined,
        codeProvider,
      );
    });

    it('① run_code 成功 → ok；失败（boom 退出码 1）→ failed；decline → blocked+permission_denied', async () => {
      // 成功事实（exitCode 0）→ ok
      const sinkOk = makeSink();
      await codeExec.execute(
        'run_code',
        JSON.stringify({ language: 'node', code: 'console.log(1)' }),
        undefined,
        sinkOk.sink,
      );
      expect(sinkOk.list[0]!.status).toBe('ok');
      expect(sinkOk.list[0]!.text).toContain('code-ok');

      // 失败事实（exitCode 1）→ failed
      const sinkFail = makeSink();
      await codeExec.execute(
        'run_code',
        JSON.stringify({ language: 'node', code: 'boom()' }),
        undefined,
        sinkFail.sink,
      );
      expect(sinkFail.list[0]!.status).toBe('failed');
      expect(sinkFail.list[0]!.text).toContain('CODE_ERROR');

      // 拒绝执行 → blocked（permission_denied），非失败
      const guestSecurity = new SecurityGuard(tmpProject, tmpData, [], false, 'guest');
      const guestExec = new ToolExecutor(
        tmpProject,
        guestSecurity,
        index,
        undefined,
        undefined,
        undefined,
        codeProvider,
      );
      const sinkDecline = makeSink();
      const declineOut = await guestExec.execute(
        'run_code',
        JSON.stringify({ language: 'node', code: 'console.log(1)' }),
        undefined,
        sinkDecline.sink,
      );
      expect(sinkDecline.list[0]!.status).toBe('blocked');
      expect(sinkDecline.list[0]!.blockedReason).toBe('permission_denied');
      expect(declineOut).toContain('SCRIPT_DECLINE');
    });

    it('② run_skill_script 成功 → ok；退出码 3 → failed；未找到脚本 → failed；decline → blocked', async () => {
      // 成功（exitCode 0）→ ok，text 与返回值同源
      executor.runSkillScript = async () => ({
        stdout: 'skill-ok',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      });
      const sinkOk = makeSink();
      const okOut = await executor.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'lint.ts' }),
        undefined,
        sinkOk.sink,
      );
      expect(sinkOk.list[0]!.status).toBe('ok');
      expect(sinkOk.list[0]!.text).toBe(okOut);
      expect(okOut).toContain('skill-ok');

      // 失败（exitCode 3）→ failed
      executor.runSkillScript = async () => ({
        stdout: 'partial',
        stderr: 'boom',
        exitCode: 3,
        timedOut: false,
      });
      const sinkFail = makeSink();
      await executor.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'lint.ts' }),
        undefined,
        sinkFail.sink,
      );
      expect(sinkFail.list[0]!.status).toBe('failed');
      expect(sinkFail.list[0]!.text).toContain('SCRIPT_ERROR');

      // 脚本不存在（回调返 null）→ failed（执行事实失败，非权限拒绝）
      executor.runSkillScript = async () => null;
      const sinkMissing = makeSink();
      const missOut = await executor.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'nope.ts' }),
        undefined,
        sinkMissing.sink,
      );
      expect(sinkMissing.list[0]!.status).toBe('failed');
      expect(missOut).toContain('[ERR:TOOL:NOT_FOUND]');

      // 拒绝执行 → blocked（permission_denied）
      const guestSecurity = new SecurityGuard(tmpProject, tmpData, [], false, 'guest');
      const guestExec = new ToolExecutor(tmpProject, guestSecurity, index);
      guestExec.runSkillScript = async () => ({
        stdout: '不应执行',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      });
      const sinkDecline = makeSink();
      await guestExec.execute(
        'run_skill_script',
        JSON.stringify({ skill_name: 'write', script_path: 'lint.ts' }),
        undefined,
        sinkDecline.sink,
      );
      expect(sinkDecline.list[0]!.status).toBe('blocked');
      expect(sinkDecline.list[0]!.blockedReason).toBe('permission_denied');
    });

    it(
      '③ run_project_script 成功 → ok；退出码 3 → failed；越界 → blocked+permission_denied',
      { timeout: 20_000 }, // 三段真进程连续 spawn（脚本 ×3），5s 缺省在门禁负载下假超时（2026-10-07 实锤）
      async () => {
        // 成功脚本（exitCode 0）→ ok
        mkdirSync(join(tmpProject, 'scripts'), { recursive: true });
        writeFileSync(join(tmpProject, 'scripts/ok-b2a.js'), 'console.log("b2a-ok");', 'utf-8');
        const sinkOk = makeSink();
        const okOut = await executor.execute(
          'run_project_script',
          JSON.stringify({ script_path: 'scripts/ok-b2a.js' }),
          undefined,
          sinkOk.sink,
        );
        expect(sinkOk.list[0]!.status).toBe('ok');
        expect(sinkOk.list[0]!.text).toBe(okOut);
        expect(okOut).toContain('b2a-ok');

        // 失败脚本（process.exit(3)）→ failed
        writeFileSync(join(tmpProject, 'scripts/fail-b2a.js'), 'process.exit(3);', 'utf-8');
        const sinkFail = makeSink();
        await executor.execute(
          'run_project_script',
          JSON.stringify({ script_path: 'scripts/fail-b2a.js' }),
          undefined,
          sinkFail.sink,
        );
        expect(sinkFail.list[0]!.status).toBe('failed');
        expect(sinkFail.list[0]!.text).toContain('SCRIPT_ERROR');

        // 路径越界（安全白名单拦截）→ blocked（permission_denied，B2-a 拍板）
        const sinkDenied = makeSink();
        const deniedOut = await executor.execute(
          'run_project_script',
          JSON.stringify({ script_path: '../escape.sh' }),
          undefined,
          sinkDenied.sink,
        );
        expect(sinkDenied.list[0]!.status).toBe('blocked');
        expect(sinkDenied.list[0]!.blockedReason).toBe('permission_denied');
        expect(deniedOut).toContain('PATH_DENIED');
      },
    );
  });

  describe('web_search（未注入提供者）', () => {
    it('list 不应包含 web_search 工具', () => {
      const names = executor.list.map((t) => t.name);
      expect(names).not.toContain('web_search');
    });

    it('执行 web_search 应返回不可用提示', async () => {
      const result = await executor.execute('web_search', JSON.stringify({ query: 'test' }));
      expect(result).toContain('网络搜索功能未配置');
    });
  });

  describe('web_search（降级端点透出）', () => {
    it('降级结果应透出「搜索来源：<endpoint>」头部', async () => {
      const mockProvider = {
        search: async () => [
          {
            title: '标题一',
            url: 'https://example.com/1',
            snippet: '摘要一',
            endpoint: 'DuckDuckGo',
          },
        ],
      };
      const exec = new ToolExecutor(tmpProject, security, index, mockProvider);
      const result = await exec.execute('web_search', JSON.stringify({ query: 'test' }));
      expect(result).toContain('（搜索来源：DuckDuckGo）');
    });
  });

  // ─── 抓取失败不得报成零命中（K4-SEARCH-FAIL-AS-EMPTY-1 模型可见面守卫） ───
  describe('web_search（失败不得报成零命中）', () => {
    it('端点 HTTP 200 但正文读取失败 → 降级行承载真因，不出现「未找到」文案', async () => {
      // 「搜索坏了」与「真没搜到」在模型可见层必须可区分：置位点若只看 HTTP ok，
      // 读体中断就会被写成「（未找到与 … 相关的搜索结果）」——模型据此断言「没有资料」，
      // 而事实是抓取失败。本用例压在真实 provider + 真实 safeSearch 降级行上。
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.reject(new Error('ECONNRESET')),
      }) as unknown as typeof globalThis.fetch;
      try {
        const exec = new ToolExecutor(tmpProject, security, index, new FetchWebSearchProvider());
        const result = await exec.execute('web_search', JSON.stringify({ query: '测试查询' }));

        expect(result).not.toContain('未找到');
        expect(result).toContain('网络搜索暂不可用');
        expect(result).toContain('ECONNRESET');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  // ─── web_search 观测留痕（SEARCH-QUALITY-1 P1-1） ───
  describe('web_search 观测留痕（setSearchResultObserver）', () => {
    /** mock 搜索提供者（打标 endpoint，镜像 FetchWebSearchProvider 降级透出形状） */
    function mockSearch(results: SearchResult[]): IWebSearchProvider {
      return { search: vi.fn().mockResolvedValue(results) };
    }

    it('非空结果：observer 收到 toolCallId/query/endpoint/count/titles（标题走净化通道）', async () => {
      const exec = new ToolExecutor(
        tmpProject,
        security,
        index,
        mockSearch([
          { title: '标题一', url: 'https://a.com/1', snippet: '摘要一', endpoint: 'Bing' },
          { title: '标题二', url: 'https://a.com/2', snippet: '摘要二', endpoint: 'Bing' },
        ]),
      );
      const seen: WebSearchExecInfo[] = [];
      exec.setSearchResultObserver((info) => seen.push(info));

      // 第 5 参 toolCallId（证据配对通道）：随执行事实一并镜像，供宿主唯一配对渲染
      await exec.execute(
        'web_search',
        JSON.stringify({ query: '测试查询' }),
        undefined,
        undefined,
        'call-xyz',
      );

      expect(seen).toHaveLength(1);
      expect(seen[0]).toEqual({
        toolCallId: 'call-xyz',
        query: '测试查询',
        endpoint: 'Bing',
        count: 2,
        titles: ['标题一', '标题二'],
      });
    });

    it('证据 payload 的 query 已剥控制字符（落地自审 D-4：titles 净化而 query 裸传 = 净化面不对称）', async () => {
      const exec = new ToolExecutor(
        tmpProject,
        security,
        index,
        mockSearch([
          { title: '标题一', url: 'https://a.com/1', snippet: '摘要一', endpoint: 'Bing' },
        ]),
      );
      const seen: WebSearchExecInfo[] = [];
      exec.setSearchResultObserver((info) => seen.push(info));

      // query 带 ANSI 前缀 + 控制字符（JSON 合法承载 \u0001）——落盘证据面须与
      // titles 同标准剥控制字符（长度由 WEB_SEARCH_QUERY_MAX_LEN 校验管，不重复钳制）
      await exec.execute('web_search', JSON.stringify({ query: '\u001b[31m测试\u0001查询' }));

      expect(seen).toHaveLength(1);
      expect(seen[0]!.query).toBe('测试查询');
    });

    it('零结果：observer 仍收到 count=0（「没搜到」是归因现场，不静默跳过）', async () => {
      const exec = new ToolExecutor(tmpProject, security, index, mockSearch([]));
      const seen: WebSearchExecInfo[] = [];
      exec.setSearchResultObserver((info) => seen.push(info));

      const out = await exec.execute('web_search', JSON.stringify({ query: '冷门词' }));

      expect(out).toContain('未找到');
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ query: '冷门词', count: 0, titles: [] });
      // 空数组无首条 → endpoint 缺省（零结果时提供方不打标，与 provider 形状一致）
      expect(seen[0]!.endpoint).toBeUndefined();
      // 真零命中**不带** degraded：否则「没搜到」与「搜索坏了」又被压成同形（② 载体拍板的反向侧）
      expect(seen[0]!.degraded).toBeUndefined();
    });

    it('失败不占条数位：降级记录不计入 count/titles，另以 degraded 标记（失败 ≠ 搜到 1 条）', async () => {
      const failing: IWebSearchProvider = {
        search: vi.fn().mockRejectedValue(new Error('ENOTFOUND')),
      };
      const exec = new ToolExecutor(tmpProject, security, index, failing);
      const seen: WebSearchExecInfo[] = [];
      exec.setSearchResultObserver((info) => seen.push(info));

      const out = await exec.execute('web_search', JSON.stringify({ query: 'Q' }));

      // 模型可见面不变：降级文案照达模型，且不得冒充「未找到」（K4-SEARCH-FAIL-AS-EMPTY-1 已封口）
      expect(out).toContain('网络搜索暂不可用');
      expect(out).not.toContain('未找到');
      // 证据面：count 的语义是「搜到几条真结果」。降级记录是失败通知，计 1 条会让宿主
      // 渲染 `Results: 1` = 在 UI 上把失败说成命中；故 count 归 0、titles 归空、另置 degraded
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ query: 'Q', count: 0, titles: [], degraded: true });
    });

    it('未注入 provider：NOT_AVAILABLE 路径不发射（无执行即无事实）', async () => {
      const exec = new ToolExecutor(tmpProject, security, index);
      const seen: WebSearchExecInfo[] = [];
      exec.setSearchResultObserver((info) => seen.push(info));

      const out = await exec.execute('web_search', JSON.stringify({ query: 'Q' }));

      expect(out).toContain('未配置');
      expect(seen).toHaveLength(0);
    });

    it('未设 observer：搜索正常执行不炸（可选注入，缺省静默）', async () => {
      const exec = new ToolExecutor(
        tmpProject,
        security,
        index,
        mockSearch([
          { title: '标题一', url: 'https://a.com/1', snippet: '摘要一', endpoint: 'Bing' },
        ]),
      );

      const out = await exec.execute('web_search', JSON.stringify({ query: 'Q' }));

      expect(out).toContain('标题一');
    });
  });

  describe('★ 原生 outcome（SCRIPT-2 B5-a · 信息获取族 status 断言）', () => {
    /**
     * 构造原生 outcome 捕获器：execute 第 4 参传入，按调用次序收集结构化结果。
     * （B5 语义裁决：失败点 emit failed；成功点**不 emit**——各族成败不经执行事实
     * 计算，失败即独立事实点，成功 = 裸文本走 runOne 的 ok 兜底。）
     */
    function makeSink(): { readonly list: ToolOutcome[]; sink: (o: ToolOutcome) => void } {
      // 收集数组：断言 status 与 text 同源关系的唯一事实面
      const list: ToolOutcome[] = [];
      return { list, sink: (o) => list.push(o) };
    }

    /** 最小 projectSearchProvider 桩：仅为通过注入闸（mode 校验在其后，桩不会被真正调用） */
    const stubProjectProvider = {
      searchFiles: async () => ({ matches: [] }),
      searchText: async () => ({ matches: [], truncated: false, scannedFiles: 0 }),
    };
    // 注入桩提供者的执行器（第 8 参 = projectSearchProvider）
    let execWithStub: ToolExecutor;
    beforeAll(() => {
      execWithStub = new ToolExecutor(
        tmpProject,
        security,
        index,
        undefined,
        undefined,
        undefined,
        undefined,
        stubProjectProvider,
      );
    });

    it('web_search 未注入提供者 → emit failed（能力缺失属执行失败，非拦截）', async () => {
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'web_search',
        JSON.stringify({ query: 'test' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.blockedReason).toBeUndefined();
      // 结构化面与渲染面同源：text 就是返回值本身，不存在两份文本
      expect(list[0]!.text).toBe(out);
    });

    it('web_fetch 未注入提供者 → emit failed', async () => {
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'web_fetch',
        JSON.stringify({ url: 'https://example.com' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('search_project 未注入提供者 → emit failed', async () => {
      const { list, sink } = makeSink();
      const out = await executor.execute('search_project', JSON.stringify({}), undefined, sink);
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('search_project mode 非法 → emit failed（ARGUMENT_ERROR=failed，参数错可重试）', async () => {
      const { list, sink } = makeSink();
      const out = await execWithStub.execute(
        'search_project',
        JSON.stringify({ query: 'x', mode: 'bogus' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('search_project content 模式缺 query → emit failed', async () => {
      const { list, sink } = makeSink();
      const out = await execWithStub.execute(
        'search_project',
        JSON.stringify({ mode: 'content' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('成功路径不 emit（零 emit = 裸文本走 ok 兜底；B5 契约：失败即事实点）', async () => {
      const { list, sink } = makeSink();
      await execWithStub.execute(
        'search_project',
        JSON.stringify({ query: '**/*.ts', mode: 'name' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(0);
    });
  });

  describe('web_fetch / run_code（未注入提供者）', () => {
    it('list 不应包含 web_fetch 与 run_code 工具', () => {
      const names = executor.list.map((t) => t.name);
      expect(names).not.toContain('web_fetch');
      expect(names).not.toContain('run_code');
    });

    it('执行 web_fetch 应返回不可用提示', async () => {
      const result = await executor.execute(
        'web_fetch',
        JSON.stringify({ url: 'https://example.com' }),
      );
      expect(result).toContain('网页抓取功能未配置');
    });

    it('执行 run_code 应返回不可用提示', async () => {
      const result = await executor.execute(
        'run_code',
        JSON.stringify({ language: 'node', code: 'console.log(1)' }),
      );
      expect(result).toContain('代码执行功能未配置');
    });
  });

  describe('web_fetch（注入提供者）', () => {
    let execWithFetch: ToolExecutor;
    const mockFetchProvider = {
      async fetch(url: string, options?: { maxChars?: number }) {
        return {
          url,
          title: '抓取标题',
          content: `正文内容（${options?.maxChars ?? 8000}）`.repeat(10),
        };
      },
    };

    beforeAll(() => {
      execWithFetch = new ToolExecutor(
        tmpProject,
        security,
        index,
        undefined,
        undefined,
        mockFetchProvider,
      );
    });

    it('注入 fetchProvider 后 list 应包含 web_fetch 工具', () => {
      const names = execWithFetch.list.map((t) => t.name);
      expect(names).toContain('web_fetch');
    });

    it('执行 web_fetch 应返回标题 + 净化后的正文', async () => {
      const result = await execWithFetch.execute(
        'web_fetch',
        JSON.stringify({ url: 'https://example.com/page' }),
      );
      expect(result).toContain('来源：https://example.com/page');
      expect(result).toContain('标题：抓取标题');
      expect(result).toContain('正文内容');
    });

    it('缺少 url 参数应抛 MemoraError（必填参数校验）', async () => {
      await expect(execWithFetch.execute('web_fetch', JSON.stringify({}))).rejects.toThrow(
        '工具参数缺失',
      );
    });

    it('非 http/https 协议的 url 应抛错（协议白名单）', async () => {
      await expect(
        execWithFetch.execute('web_fetch', JSON.stringify({ url: 'file:///etc/passwd' })),
      ).rejects.toThrow(/协议不支持/);
    });

    // ─── 登录墙识别（SEARCH-QUALITY-1 P2-1） ───
    it('登录页（URL 命中登录段）→ 明示可能需登录，不把表单碎片当正文交付', async () => {
      const wallProvider: IFetchProvider = {
        async fetch(url: string) {
          return {
            url, // 重定向后的 finalUrl = 登录页
            title: '用户登录 - 示例站点',
            content: '用户名 密码 登录 忘记密码 注册新账号',
          };
        },
      };
      const exec = new ToolExecutor(
        tmpProject,
        security,
        index,
        undefined,
        undefined,
        wallProvider,
      );
      const result = await exec.execute(
        'web_fetch',
        JSON.stringify({ url: 'https://example.com/login' }),
      );
      // hedged 提示（不谎称「无内容」——内容是登录表单；不交付表单碎片——那是噪声）
      expect(result).toContain('可能需要登录');
      expect(result).not.toContain('用户名');
    });

    it('登录墙判据未命中（普通页）→ 照常交付标题 + 正文（保守取向：漏判=现状）', async () => {
      const result = await execWithFetch.execute(
        'web_fetch',
        JSON.stringify({ url: 'https://example.com/page' }),
      );
      expect(result).toContain('标题：抓取标题');
      expect(result).not.toContain('可能需要登录');
    });

    it('抓取失败 + 登录段 URL → 如实报抓取失败，不谎报「可能需登录」（落地自审 D-2）', async () => {
      // 缺口实录：safeFetch 降级页（网络失败）+ 登录段 URL 会命中 URL 强信号——
      // 把「抓取失败」谎报成「可能需要登录」违反诚实原则（失败语义不得改写）。
      const failingProvider: IFetchProvider = {
        async fetch() {
          throw new Error('ECONNREFUSED');
        },
      };
      const exec = new ToolExecutor(
        tmpProject,
        security,
        index,
        undefined,
        undefined,
        failingProvider,
      );
      const result = await exec.execute(
        'web_fetch',
        JSON.stringify({ url: 'https://example.com/login' }),
      );
      expect(result).toContain('抓取失败');
      expect(result).not.toContain('可能需要登录');
    });

    it('小 limit 截断长教程页 → 不因伪「短正文」误判墙（落地自审 D-3 集成面）', async () => {
      // 缺口实录：LLM 传小 limit → maxChars 截断把长教程截成 < 600 字符 →
      // 弱信号的「短正文」失真。cap < 弱信号阈值时弱信号禁用（强信号仍生效）。
      const longGuideProvider: IFetchProvider = {
        async fetch(_url: string, options?: { maxChars?: number }) {
          const full = '如何登录系统的详细教程，第一步配置密码。'.repeat(200);
          const maxChars = options?.maxChars ?? 8000;
          return {
            url: 'https://example.com/guide',
            title: '如何登录示例站点',
            content: full.slice(0, maxChars),
          };
        },
      };
      const exec = new ToolExecutor(
        tmpProject,
        security,
        index,
        undefined,
        undefined,
        longGuideProvider,
      );
      const result = await exec.execute(
        'web_fetch',
        JSON.stringify({ url: 'https://example.com/guide', limit: 300 }),
      );
      expect(result).toContain('如何登录示例站点');
      expect(result).not.toContain('可能需要登录');
    });

    // ─── 联网抓取确认闸（WEB-FETCH-SSRF-1） ────────────────────────────────
    it('confirmWebFetch=true 且确认拒绝 → 返回 WEB_FETCH_DECLINE（blocked/permission_denied），不调用抓取器', async () => {
      const guarded = new SecurityGuard(
        tmpProject,
        tmpData,
        [],
        false,
        'owner',
        false,
        undefined,
        undefined,
        [],
        true,
      );
      const handler = vi.fn(async () => false);
      guarded.onWriteConfirmation(handler);
      const fetchSpy = vi.fn(async (url: string) => ({
        url,
        title: '不应被抓取',
        content: 'secret',
      }));
      const exec = new ToolExecutor(tmpProject, guarded, index, undefined, undefined, {
        fetch: fetchSpy,
      });
      const outcomes: ToolOutcome[] = [];
      const out = await exec.execute(
        'web_fetch',
        JSON.stringify({ url: 'https://example.com/page' }),
        undefined,
        (o) => outcomes.push(o),
      );
      expect(out).toContain('[ERR:WEB_FETCH_DECLINE]');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(handler).toHaveBeenCalledTimes(1);
      const info = (
        handler.mock.calls[0] as unknown as [{ tool: string; targetPath: string; hasDiff: boolean }]
      )[0];
      expect(info.tool).toBe('web_fetch');
      expect(info.targetPath).toBe('https://example.com/page');
      expect(info.hasDiff).toBe(false);
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]!.status).toBe('blocked');
      expect(outcomes[0]!.blockedReason).toBe('permission_denied');
    });

    it('confirmWebFetch=true 且确认允许 → 照常抓取并返回正文', async () => {
      const guarded = new SecurityGuard(
        tmpProject,
        tmpData,
        [],
        false,
        'owner',
        false,
        undefined,
        undefined,
        [],
        true,
      );
      guarded.onWriteConfirmation(async () => true);
      const fetchSpy = vi.fn(async (url: string) => ({
        url,
        title: '已确认页面',
        content: '确认后可读正文',
      }));
      const exec = new ToolExecutor(tmpProject, guarded, index, undefined, undefined, {
        fetch: fetchSpy,
      });
      const result = await exec.execute(
        'web_fetch',
        JSON.stringify({ url: 'https://example.com/page' }),
      );
      expect(result).toContain('标题：已确认页面');
      expect(result).toContain('确认后可读正文');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('confirmWebFetch 缺省 false（owner）→ 不弹窗直接抓取（其他宿主行为不变）', async () => {
      const fetchSpy = vi.fn(async (url: string) => ({
        url,
        title: '默认直通',
        content: '正文',
      }));
      const exec = new ToolExecutor(tmpProject, security, index, undefined, undefined, {
        fetch: fetchSpy,
      });
      const result = await exec.execute(
        'web_fetch',
        JSON.stringify({ url: 'https://example.com/page' }),
      );
      expect(result).toContain('标题：默认直通');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('guest 模式即使 confirmWebFetch=false 也需确认（未注入 handler 时 fail-closed 拒绝）', async () => {
      const guest = new SecurityGuard(tmpProject, tmpData, [], false, 'guest');
      expect(guest.confirmWebFetch).toBe(false);
      const fetchSpy = vi.fn();
      const exec = new ToolExecutor(tmpProject, guest, index, undefined, undefined, {
        fetch: fetchSpy,
      });
      const out = await exec.execute(
        'web_fetch',
        JSON.stringify({ url: 'https://example.com/page' }),
      );
      expect(out).toContain('[ERR:WEB_FETCH_DECLINE]');
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('run_code（注入提供者）', () => {
    let execWithCode: ToolExecutor;
    // mock 把 cwd 编入 stdout，便于断言 script_path 模式的 cwd=项目根（无需捕获变量，避免 TS 收窄陷阱）
    const mockCodeProvider: ICodeExecutionProvider = {
      async execute(code, language, options) {
        if (code.includes('boom')) {
          return { stdout: '', stderr: 'reference error', exitCode: 1, timedOut: false };
        }
        return {
          stdout: `${language}:ok:cwd=${options?.cwd ?? 'none'}`,
          stderr: '',
          exitCode: 0,
          timedOut: false,
        };
      },
    };

    beforeAll(() => {
      execWithCode = new ToolExecutor(
        tmpProject,
        security,
        index,
        undefined,
        undefined,
        undefined,
        mockCodeProvider,
      );
    });

    it('注入 codeExecutionProvider 后 list 应包含 run_code 工具', () => {
      const names = execWithCode.list.map((t) => t.name);
      expect(names).toContain('run_code');
    });

    // ADR-045 V3/V4 必须用「注入了 provider 的 executor」取证：未注入时 run_code 根本不在
    // baseTools 里，白名单断言会因错误的原因通过（看起来全关，实则工具不存在）
    afterEach(() => {
      // 复位白名单，避免用例间污染
      execWithCode.setToolWhitelist(null);
    });

    it('ADR-045 V3（回归）：未定义工具控制（toolWhitelist=null）⇒ 特权工具 run_code 照常暴露', () => {
      execWithCode.setToolWhitelist(null);
      const names = execWithCode.list.map((t) => t.name);
      // 默认全开：不得把「权限默认值」误改成「默认全关」
      expect(names).toContain('run_code');
    });

    it('ADR-045 V4：capabilities 只写 llm:summarize ⇒ whitelist=[] ⇒ 特权工具全关、常驻工具仍在', () => {
      // 整条链：能力声明映射出 []（陷阱根源），[] 在装配层被当作「有白名单且为空」
      const whitelist = resolveCapabilityTools([{ capability: 'llm:summarize' }]);
      expect(whitelist).toEqual([]);
      execWithCode.setToolWhitelist(whitelist);
      const names = execWithCode.list.map((t) => t.name);
      expect(names).not.toContain('run_code');
      // 常驻豁免集不受白名单影响（不是「全关」）
      expect(names).toContain('read_file');
    });

    it('执行 run_code 成功应返回 stdout', async () => {
      const result = await execWithCode.execute(
        'run_code',
        JSON.stringify({ language: 'node', code: 'console.log(1)' }),
      );
      expect(result).toContain('node:ok');
    });

    it('code 模式（内联）cwd=项目根（SKILL-CWD-1 审查缺口：此前不传 → 继承宿主 cwd）', async () => {
      const result = await execWithCode.execute(
        'run_code',
        JSON.stringify({ language: 'node', code: 'console.log(1)' }),
      );
      // 断言内联模式的子进程 cwd = 项目根——回退为「不指定由执行器决定」即红
      expect(result).toContain(`cwd=${tmpProject}`);
    });

    it('执行 run_code 失败（退出码非 0）应返回 CODE_ERROR', async () => {
      const result = await execWithCode.execute(
        'run_code',
        JSON.stringify({ language: 'node', code: 'boom()' }),
      );
      expect(result).toContain('CODE_ERROR');
      expect(result).toContain('reference error');
    });

    it('code 模式缺 code 参数应抛 MemoraError', async () => {
      await expect(
        execWithCode.execute('run_code', JSON.stringify({ language: 'node' })),
      ).rejects.toThrow('run_code 工具调用缺少 code 参数');
    });

    it('code 模式缺 language 参数应抛 MemoraError', async () => {
      await expect(execWithCode.execute('run_code', JSON.stringify({ code: 'x' }))).rejects.toThrow(
        'run_code 工具调用缺少 language 参数',
      );
    });

    it('script_path 模式：读取脚本 + 按扩展名推断语言 + cwd=项目根', async () => {
      // 写入临时脚本（临时脚本闭环起点）
      writeFileSync(join(tmpProject, 'tmp_analyze.mjs'), 'export const a = 1;\n', 'utf-8');
      const result = await execWithCode.execute(
        'run_code',
        JSON.stringify({ script_path: 'tmp_analyze.mjs' }),
      );
      // 扩展名 .mjs → node，脚本内容被原样执行
      expect(result).toContain('node:ok');
      // cwd=项目根（脚本可 require 项目本地依赖、读取项目数据）
      expect(result).toContain(`cwd=${tmpProject}`);
      // 清理临时脚本（闭环收尾）
      await execWithCode.execute('delete_file', JSON.stringify({ path: 'tmp_analyze.mjs' }));
    });

    it('script_path 模式：显式 language 覆盖扩展名推断', async () => {
      writeFileSync(join(tmpProject, 'tmp_analyze.py'), 'print(1)\n', 'utf-8');
      const result = await execWithCode.execute(
        'run_code',
        JSON.stringify({ script_path: 'tmp_analyze.py', language: 'node' }),
      );
      expect(result).toContain('node:ok');
      await execWithCode.execute('delete_file', JSON.stringify({ path: 'tmp_analyze.py' }));
    });

    it('code 与 script_path 同时传入应抛 MemoraError（两模式互斥）', async () => {
      await expect(
        execWithCode.execute(
          'run_code',
          JSON.stringify({ language: 'node', code: 'x', script_path: 'tmp.mjs' }),
        ),
      ).rejects.toThrow('run_code 参数冲突');
    });

    it('script_path 指向不存在的文件应抛 MemoraError', async () => {
      await expect(
        execWithCode.execute('run_code', JSON.stringify({ script_path: 'no-such-script.mjs' })),
      ).rejects.toThrow('文件不存在');
    });
  });

  describe('delete_file（临时脚本清理）', () => {
    it('删除存在的文件成功', async () => {
      writeFileSync(join(tmpProject, 'tmp_cleanup.txt'), 'x', 'utf-8');
      const result = await executor.execute(
        'delete_file',
        JSON.stringify({ path: 'tmp_cleanup.txt' }),
      );
      expect(result).toContain('已删除');
      // 文件确已删除
      expect(() => readFileSync(join(tmpProject, 'tmp_cleanup.txt'))).toThrow();
    });

    it('删除不存在的文件返回已删除（目标态幂等）', async () => {
      const result = await executor.execute(
        'delete_file',
        JSON.stringify({ path: 'never-exists.txt' }),
      );
      expect(result).toContain('文件不存在（已删除）');
    });

    it('删除目录应被拒绝（仅支持文件）', async () => {
      await expect(
        executor.execute('delete_file', JSON.stringify({ path: 'src' })),
      ).rejects.toThrow('delete_file 目标是目录');
    });

    it('缺少 path 参数应抛 MemoraError（schema 必填校验拦截）', async () => {
      await expect(executor.execute('delete_file', JSON.stringify({}))).rejects.toThrow(
        '工具参数缺失',
      );
    });
  });

  describe('search_project（项目内搜索，等价 IDE 全局搜索）', () => {
    /**
     * 各 pattern 的预置返回（覆盖诚实化通道的全部分支）
     *
     * 注：这些 pattern 经 `buildSearchTerms` 后都能产出非空词表，故会真的走到「放宽轮」路径；
     * 但 mock 不理会 `terms`——它只看 pattern。
     */
    const TEXT_RESULTS: Record<string, ProjectTextSearchResult> = {
      export: {
        matches: [
          { path: 'src/index.ts', line: 1, preview: 'export const x = 1;' },
          { path: 'src/utils.ts', line: 1, preview: 'export const y = 2;' },
        ],
        truncated: false,
        scannedFiles: 3,
      },
      // 零命中 + 扫描达文件上限（说"未找到"必须同时说"没搜完"）
      扫描截断: { matches: [], truncated: true, truncatedBy: 'files', scannedFiles: 500 },
      // 有命中但结果达上限（与上者文案必须可区分）
      结果截断: {
        matches: [{ path: 'src/index.ts', line: 1, preview: 'hit' }],
        truncated: true,
        truncatedBy: 'results',
        scannedFiles: 12,
      },
      // 放宽命中：termsUsed 与内核下发的词表**故意不同**，用于证明内核只认宿主回报值
      '核心 愿景': {
        matches: [{ path: 'docs/a.md', line: 3, preview: 'relaxed hit' }],
        truncated: false,
        scannedFiles: 4,
        relaxed: true,
        termsUsed: ['zebra'],
      },
      // 单文件上限 + 部分检索 + 读取失败
      单文件上限: {
        matches: [{ path: 'src/many.ts', line: 1, preview: 'a' }],
        truncated: false,
        scannedFiles: 7,
        perFileCapped: true,
        partialReadFiles: 2,
        unreadableSkipped: 1,
      },
      // 真零命中（无截断、无跳过）
      零命中: { matches: [], truncated: false, scannedFiles: 5 },
      // 零命中 + 覆盖缺口（部分检索 / 读取失败）的诚实化主路径
      零命中带缺口: {
        matches: [],
        truncated: false,
        scannedFiles: 3,
        partialReadFiles: 1,
        unreadableSkipped: 2,
      },
    };

    const mockProjectProvider: IProjectSearchProvider = {
      async searchFiles(options: { query?: string; maxResults?: number; terms?: string[] }) {
        // name 模式：先按 query 原样 glob 精确匹配；零命中且内核下发 terms 才按名称子串放宽。
        // 返回结果对象（与 content 同构：放宽/截断各有载体）。
        const all = [{ path: 'src/index.ts' }, { path: 'src/utils.ts' }, { path: 'README.md' }];
        const include = options.query || '**/*';
        if (include === '**/*') {
          const m = all.slice(0, options.maxResults);
          return {
            matches: m,
            ...(m.length >= (options.maxResults ?? all.length)
              ? { truncated: true, truncatedBy: 'results' as const }
              : {}),
          };
        }
        if (include === '**/*.ts') return { matches: [all[0]!, all[1]!] };
        // 原样 glob 零命中 → 有 terms 才按名称子串放宽（模拟宿主两轮语义）；
        // 进入放宽轮即标 relaxed（零命中也记"曾放宽"，与真实宿主 toResult 一致）
        const terms = options.terms ?? [];
        if (terms.length === 0) return { matches: [] };
        const relaxed = all.filter((f) =>
          terms.some((t) => f.path.toLowerCase().includes(t.toLowerCase())),
        );
        return { matches: relaxed, relaxed: true, termsUsed: terms };
      },
      async searchText(options: { pattern: string; maxResults?: number; terms?: string[] }) {
        // 抛错 → 由 safeSearchProjectText 统一转为 failed 位（端到端覆盖宿主失败路径）
        if (options.pattern === '触发失败') throw new Error('宿主检索炸了');
        return TEXT_RESULTS[options.pattern] ?? { matches: [], truncated: false, scannedFiles: 0 };
      },
    };

    describe('未注入提供者', () => {
      it('list 不应包含 search_project 工具', () => {
        const names = executor.list.map((t) => t.name);
        expect(names).not.toContain('search_project');
      });

      it('执行 search_project 应返回不可用提示', async () => {
        const result = await executor.execute('search_project', JSON.stringify({}));
        expect(result).toContain('NOT_AVAILABLE');
      });
    });

    describe('注入提供者', () => {
      let execWithProject: ToolExecutor;

      beforeAll(() => {
        execWithProject = new ToolExecutor(
          tmpProject,
          security,
          index,
          undefined,
          undefined,
          undefined,
          undefined,
          mockProjectProvider,
        );
      });

      it('注入 projectSearchProvider 后 list 应包含 search_project 工具', () => {
        const names = execWithProject.list.map((t) => t.name);
        expect(names).toContain('search_project');
      });

      it('name 模式按文件名 glob 搜索返回路径列表', async () => {
        const result = await execWithProject.execute(
          'search_project',
          JSON.stringify({ query: '**/*.ts', mode: 'name' }),
        );
        expect(result).toContain('src/index.ts');
        expect(result).toContain('src/utils.ts');
        expect(result).not.toContain('README.md');
      });

      it('name 模式裸词放宽命中：标注非精确命中，用词只取宿主回报的 termsUsed', async () => {
        // "index main" 经 buildSearchTerms → ['index','main']（与整串不等价），走放宽轮
        const result = await execWithProject.execute(
          'search_project',
          JSON.stringify({ query: 'index main', mode: 'name' }),
        );
        expect(result).toContain('src/index.ts'); // 名称子串命中
        expect(result).toContain('放宽');
        expect(result).toContain('index'); // 宿主回报的实际用词
      });

      it('name 模式裸词放宽仍零命中：文案给"未找到"+放宽说明（可信零，非"不存在"）', async () => {
        // "totally missing" 无任何文件命中 → 放宽轮也零 → 说明放宽但仍是可信零
        const result = await execWithProject.execute(
          'search_project',
          JSON.stringify({ query: 'totally missing', mode: 'name' }),
        );
        expect(result).toContain('未在项目中找到');
        expect(result).toContain('已按名称放宽'); // 明确交代放宽过，避免把放宽零当成精确零
      });

      it('name 模式含 glob 元字符零命中：不进入放宽（原文案可信零）', async () => {
        // "*.md" 含 glob 元字符 → 整串 glob 精确匹配；零命中也**不**放宽（保 glob 语义）
        const result = await execWithProject.execute(
          'search_project',
          JSON.stringify({ query: '*.md', mode: 'name' }),
        );
        expect(result).toContain('未在项目中找到');
        expect(result).not.toContain('放宽'); // 含 glob 元字符不得放宽（否则破坏 glob 语义）
      });

      it('省略 query 时列出项目全部文件（受 maxResults 限制）', async () => {
        const result = await execWithProject.execute(
          'search_project',
          JSON.stringify({ mode: 'name', maxResults: '2' }),
        );
        // 结果行 = 路径行（排除截断诚实化提示行「（结果可能已截断…）」）
        const lines = result.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('（'));
        expect(lines.length).toBe(2);
        expect(result).toContain('src/index.ts');
        // 达上限时诚实化提示（防 LLM 误判项目仅此 2 个文件）
        expect(result).toContain('结果可能已截断');
      });

      it('content 模式按内容关键词搜索返回 路径:行号 定位', async () => {
        const result = await execWithProject.execute(
          'search_project',
          JSON.stringify({ query: 'export', mode: 'content' }),
        );
        expect(result).toContain('src/index.ts:1');
        expect(result).toContain('export const x = 1;');
      });

      it('content 模式未命中返回空结果提示，且未达上限时不得喊截断', async () => {
        const result = await execWithProject.execute(
          'search_project',
          JSON.stringify({ query: '零命中', mode: 'content' }),
        );
        expect(result).toContain('未找到');
        // 反向守卫（验收 §六.7）：防"永远喊截断"被当成诚实
        expect(result).not.toContain('扫描上限');
        expect(result).not.toContain('只检索了前一部分');
        expect(result).not.toContain('读取失败');
      });

      it('零命中 + 扫描达上限：文案必须同时给"未找到"与"没搜完"（缺一即红）', async () => {
        const result = await execWithProject.execute(
          'search_project',
          JSON.stringify({ query: '扫描截断', mode: 'content' }),
        );
        expect(result).toContain('未找到'); // 零命中事实
        expect(result).toContain('扫描上限'); // 截断事实
        expect(result).toContain('500'); // 用宿主**上报的数字**，不是内核持有常量
        expect(result).toContain('不等于'); // 不得把"没搜到"说成"不存在"
      });

      it('检索失败时不得表述为"未找到"（搜索坏了 ≠ 项目里没有）', async () => {
        const result = await execWithProject.execute(
          'search_project',
          JSON.stringify({ query: '触发失败', mode: 'content' }),
        );
        expect(result).not.toContain('未在项目中找到');
        expect(result).not.toContain('未找到');
        expect(result).toContain('检索未完成');
      });

      it('放宽命中：标注非精确命中，且用词只取自宿主回报的 termsUsed（防双轨）', async () => {
        const result = await execWithProject.execute(
          'search_project',
          JSON.stringify({ query: '核心 愿景', mode: 'content' }),
        );
        expect(result).toContain('放宽');
        expect(result).toContain('zebra'); // 宿主实际用词
        // 内核不得改用自己下发的那份词表（否则两份副本需保持一致 = 双轨镜像）
        expect(result).not.toContain('核心');
      });

      it('截断主因 results 与 files 的文案可区分（两个原因不压成一个布尔）', async () => {
        const byResults = await execWithProject.execute(
          'search_project',
          JSON.stringify({ query: '结果截断', mode: 'content' }),
        );
        expect(byResults).toContain('结果可能已截断');
        expect(byResults).not.toContain('扫描上限');
      });

      it('单文件上限 / 部分检索 / 读取失败均如实上报，且不重复宿主魔法数', async () => {
        const result = await execWithProject.execute(
          'search_project',
          JSON.stringify({ query: '单文件上限', mode: 'content' }),
        );
        expect(result).toContain('单文件上限');
        expect(result).toContain('2 个文件只检索了前一部分'); // 宿主上报数字
        expect(result).toContain('1 个文件读取失败');
        // 内核文案不得复述宿主的单文件上限值（跨越层常量镜像）
        expect(result).not.toContain('前 3 条');
      });

      it('零命中 + 覆盖缺口：缺口必须写进文案（不得让 LLM 把"没搜到"读成"不存在"）', async () => {
        const result = await execWithProject.execute(
          'search_project',
          JSON.stringify({ query: '零命中带缺口', mode: 'content' }),
        );
        expect(result).toContain('未找到'); // 零命中事实
        expect(result).toContain('1 个文件只检索了前一部分'); // 部分检索事实
        expect(result).toContain('2 个文件读取失败'); // 读取失败事实
        expect(result).toContain('不等于'); // 不得把"没搜到"说成"不存在"
      });

      it('单段 ASCII 查询不下发放宽词表（与整串等价 → 避免一次徒劳的放宽轮）', async () => {
        const seen: Array<string[] | undefined> = [];
        const spyProvider: IProjectSearchProvider = {
          async searchFiles() {
            return { matches: [] };
          },
          async searchText(options) {
            seen.push(options.terms);
            return { matches: [], truncated: false, scannedFiles: 1 };
          },
        };
        const exec = new ToolExecutor(
          tmpProject,
          security,
          index,
          undefined,
          undefined,
          undefined,
          undefined,
          spyProvider,
        );
        await exec.execute('search_project', JSON.stringify({ query: 'Next.js', mode: 'content' }));
        await exec.execute(
          'search_project',
          JSON.stringify({ query: '核心 愿景', mode: 'content' }),
        );
        expect(seen[0]).toBeUndefined(); // 词表被剔空 → 不下发
        expect(seen[1]).toEqual(['核心', '愿景']); // 与整串不等价 → 下发
      });

      it('content 模式缺少 query 应返回 ARGUMENT_ERROR（可重试的参数错）', async () => {
        const result = await execWithProject.execute(
          'search_project',
          JSON.stringify({ mode: 'content' }),
        );
        expect(result).toContain('ARGUMENT_ERROR');
      });

      it('无效 mode 应返回 ARGUMENT_ERROR（可重试的参数错）', async () => {
        const result = await execWithProject.execute(
          'search_project',
          JSON.stringify({ mode: 'regex' }),
        );
        expect(result).toContain('ARGUMENT_ERROR');
      });

      it('超长 query 应抛 MemoraError（防超长 glob/关键词滥用）', async () => {
        await expect(
          execWithProject.execute('search_project', JSON.stringify({ query: 'x'.repeat(501) })),
        ).rejects.toThrow('query 参数过长');
      });

      it('超长 exclude 应抛 MemoraError（防超长模式滥用）', async () => {
        await expect(
          execWithProject.execute(
            'search_project',
            JSON.stringify({ mode: 'name', exclude: 'e'.repeat(1001) }),
          ),
        ).rejects.toThrow('exclude 参数过长');
      });
    });

    describe('预算下探联动', () => {
      // 模拟宿主返回大量结果（超预算档位 cap），用于验证下探截断
      const manyFilesProvider = {
        async searchFiles(options: { query?: string; maxResults?: number }) {
          const all = Array.from({ length: 50 }, (_, i) => ({ path: `src/file${i}.ts` }));
          const m = all.slice(0, options.maxResults);
          return {
            matches: m,
            ...(m.length >= (options.maxResults ?? all.length)
              ? { truncated: true, truncatedBy: 'results' as const }
              : {}),
          };
        },
        async searchText() {
          return { matches: [], truncated: false };
        },
      };

      it('极紧预算（3000）时结果条数下探到 3 并提示截断', async () => {
        const exec = new ToolExecutor(
          tmpProject,
          security,
          index,
          undefined,
          undefined,
          undefined,
          undefined,
          manyFilesProvider,
        );
        exec.setBudgetProvider(() => 3000);
        const result = await exec.execute(
          'search_project',
          JSON.stringify({ mode: 'name', query: '**/*.ts', maxResults: '100' }),
        );
        // 结果行 = 路径行（排除截断诚实化提示行「（结果可能已截断…）」）
        const lines = result.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('（'));
        expect(lines.length).toBe(3);
        expect(result).toContain('结果可能已截断');
      });

      it('充裕预算（50000）时维持 LLM 请求的 maxResults（不额外下探）', async () => {
        const exec = new ToolExecutor(
          tmpProject,
          security,
          index,
          undefined,
          undefined,
          undefined,
          undefined,
          manyFilesProvider,
        );
        exec.setBudgetProvider(() => 50_000);
        const result = await exec.execute(
          'search_project',
          JSON.stringify({ mode: 'name', query: '**/*.ts', maxResults: '50' }),
        );
        const lines = result.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('（'));
        expect(lines.length).toBe(50);
      });

      it('未注入预算提供者时维持硬上限行为（无下探）', async () => {
        const exec = new ToolExecutor(
          tmpProject,
          security,
          index,
          undefined,
          undefined,
          undefined,
          undefined,
          manyFilesProvider,
        );
        // 不调用 setBudgetProvider：无预算信息，保持原行为
        const result = await exec.execute(
          'search_project',
          JSON.stringify({ mode: 'name', query: '**/*.ts', maxResults: '50' }),
        );
        const lines = result.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('（'));
        expect(lines.length).toBe(50);
      });

      // 档位跳变边界回归：逐个锁定 SEARCH_BUDGET_TIERS 的 minRemaining 边界及其下沿。
      // 用例取相对值而非 100：manyFilesProvider 仅生成 50 个文件，故「充裕档 cap100」不额外下探时有效结果恒为 min(50, cap)=50，
      // 用 50 与下探档（30/10/3）在结果行数上区分开，验证档位切换真实触发且阈值精确。
      it.each([
        // [剩余预算, 期望生效的结果条数上限] —— 对应档位（充裕100 / 中30 / 紧10 / 极紧3）
        [40_000, 50], // 恰好充裕档 minRemaining：cap100 > 50 文件，不额外下探
        [39_999, 30], // 跌破 40000 → 中档 cap30
        [16_000, 30], // 恰好中档 minRemaining：cap30
        [15_999, 10], // 跌破 16000 → 紧档 cap10
        [6_000, 10], // 恰好紧档 minRemaining：cap10
        [5_999, 3], // 跌破 6000 → 极紧档 cap3
      ])('预算档位跳变边界：剩余 %s 时结果条数上限为 %s', async (budget, expected) => {
        const exec = new ToolExecutor(
          tmpProject,
          security,
          index,
          undefined,
          undefined,
          undefined,
          undefined,
          manyFilesProvider,
        );
        exec.setBudgetProvider(() => budget);
        const result = await exec.execute(
          'search_project',
          JSON.stringify({ mode: 'name', query: '**/*.ts', maxResults: '50' }),
        );
        // 结果行 = 路径行（排除截断诚实化提示行「（结果可能已截断…）」）
        const lines = result.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('（'));
        expect(lines.length).toBe(expected);
      });
    });
  });

  describe('read_file', () => {
    it('应能读取项目内文件', async () => {
      const result = await executor.execute('read_file', JSON.stringify({ path: 'src/index.ts' }));
      expect(result).toBe('export const x = 1;\n');
    });

    it('相对项目根的路径不在白名单时应抛 MemoraError（tool 类）', async () => {
      try {
        await executor.execute('read_file', JSON.stringify({ path: '../outside.txt' }));
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        expect((err as MemoraError).category).toBe('tool');
      }
    });

    it('黑名单路径（.ssh）应抛 MemoraError', async () => {
      try {
        await executor.execute('read_file', JSON.stringify({ path: '.ssh/id_rsa' }));
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        expect((err as MemoraError).detail).toMatch(/黑名单/);
      }
    });

    it('缺少 path 参数应抛 MemoraError', async () => {
      try {
        await executor.execute('read_file', JSON.stringify({}));
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        // validateAndCoerceArgs 的 title 是 '工具参数缺失'，detail 包含具体参数名
        expect((err as MemoraError).detail).toContain('path');
      }
    });

    it('超大文件按 token 预算分段：明示行号区间与续读 offset（不再静默截断）', async () => {
      // 2000 行 × 100 字符 ≈ 200,000 字符，远超单次读取预算
      const bigFile = 'src/big-file.txt';
      writeFileSync(
        join(tmpProject, bigFile),
        Array.from({ length: 2000 }, (_, i) => `L${i + 1}:` + 'x'.repeat(96)).join('\n'),
        'utf-8',
      );

      const result = await executor.execute('read_file', JSON.stringify({ path: bigFile }));

      // 1. 同源不变量：产出（含脚注）≤ 单条上限 − 包裹开销 → wrapped 入上下文后仍 ≤ 上限
      //    口径必须含「− 包裹开销」：若用键本身作断言，「预算漏扣余量」这一变异不会红 = 假闸门
      expect(estimateTokensText(result)).toBeLessThanOrEqual(
        LOOP_CONSTANTS.SINGLE_TOOL_RESULT_MAX_TOKENS -
          LOOP_CONSTANTS.TOOL_RESULT_WRAP_OVERHEAD_TOKENS,
      );
      // 2. 诚实告知：已显示区间 / 总行数 / 续读入口三者齐备
      expect(result).toContain('[read_file 分段]');
      expect(result).toContain('共 2000 行');
      expect(result).toContain('继续读用 offset=');
      // 3. 确实是分段而非全量（末行不在首段里）
      expect(result).not.toContain('L2000:');
    });

    it('offset/limit 续读不重不漏（行号语义精确）', async () => {
      const file = 'src/seg.txt';
      writeFileSync(
        join(tmpProject, file),
        Array.from({ length: 50 }, (_, i) => `L${i + 1}`).join('\n'),
        'utf-8',
      );

      const first = await executor.execute(
        'read_file',
        JSON.stringify({ path: file, limit: '10' }),
      );
      expect(first.split('\n').slice(0, 10)).toEqual(
        Array.from({ length: 10 }, (_, i) => `L${i + 1}`),
      );
      expect(first).toContain('已显示第 1–10 行（共 50 行）');
      expect(first).toContain('继续读用 offset=11');

      // 按脚注给出的 offset 续读 → 恰好接上第 11 行，不重不漏
      const second = await executor.execute(
        'read_file',
        JSON.stringify({ path: file, offset: '11', limit: '10' }),
      );
      expect(second.split('\n').slice(0, 10)).toEqual(
        Array.from({ length: 10 }, (_, i) => `L${i + 11}`),
      );
      expect(second).toContain('已显示第 11–20 行（共 50 行）');
    });

    it('读到文件末尾时不追加脚注（零噪音）', async () => {
      const file = 'src/tail.txt';
      writeFileSync(join(tmpProject, file), 'a\nb\nc', 'utf-8');

      const result = await executor.execute('read_file', JSON.stringify({ path: file }));

      expect(result).toBe('a\nb\nc');
      expect(result).not.toContain('[read_file 分段]');
    });

    it('offset 超出文件末尾 → 如实告知而非返回空串', async () => {
      const file = 'src/short.txt';
      writeFileSync(join(tmpProject, file), 'x\ny', 'utf-8');

      const result = await executor.execute(
        'read_file',
        JSON.stringify({ path: file, offset: '99' }),
      );

      expect(result).toContain('共 2 行');
      expect(result).toContain('超出文件末尾');
    });

    it('P2：读取不存在的文件 → 报错附同级目录实际内容（失败即给证据，助模型自查）', async () => {
      // 制造"名字猜错、但旁边有正确文件"场景：同目录放一个真实文件，再读一个猜错的名字
      writeFileSync(join(tmpProject, 'real-guide.md'), '真实文件名', 'utf-8');
      let caught: MemoraError | undefined;
      try {
        await executor.execute('read_file', JSON.stringify({ path: '猜错的名字.md' }));
      } catch (e) {
        caught = e as MemoraError;
      }
      expect(caught).toBeDefined();
      // 正文（detail）附同级目录内容
      expect(caught!.detail).toContain('同级目录内容');
      // 证据要能帮到模型：标注里应出现同级目录里那个真实存在的文件名
      expect(caught!.detail).toContain('real-guide.md');
    });

    it('中文大文件同样守住单次读取预算（CJK 密度更高，字符上限会失准）', async () => {
      const file = 'src/cn-big.txt';
      writeFileSync(
        join(tmpProject, file),
        Array.from({ length: 3000 }, (_, i) => `第${i + 1}行` + '中文内容片段'.repeat(14)).join(
          '\n',
        ),
        'utf-8',
      );

      const result = await executor.execute('read_file', JSON.stringify({ path: file }));

      // 口径同前：含脚注产出 ≤ 键 − 包裹开销（CJK 密度高，字符上限必失准，故按 token 判）
      expect(estimateTokensText(result)).toBeLessThanOrEqual(
        LOOP_CONSTANTS.SINGLE_TOOL_RESULT_MAX_TOKENS -
          LOOP_CONSTANTS.TOOL_RESULT_WRAP_OVERHEAD_TOKENS,
      );
      expect(result).toContain('[read_file 分段]');
    });

    it('含 ANSI 控制字符（ESC）的文件内容应被净化（去控制字符）', async () => {
      // 注：fixture 曾含 \u0000，但 read_file 现按「无 BOM 含 NUL ⇒ 二进制」拒绝
      // （NUL 归二进制嗅探，见 builtinToolHandlers.test.ts）；本用例只锁 ANSI/ESC 净化
      const messyContent = 'line1control\u001bEscape\nline2';
      const messyFile = 'src/messy-file.txt';
      await executor.execute(
        'write_file',
        JSON.stringify({ path: messyFile, content: messyContent }),
      );
      const result = await executor.execute('read_file', JSON.stringify({ path: messyFile }));
      // 控制字符（\u001b）被移除
      expect(result).not.toContain('\u001b');
      // 可打印内容保留
      expect(result).toContain('line1');
    });
  });

  describe('sanitizeExternalText（纯函数）', () => {
    it('ANSI SGR 色码整体剥净（env 继承后 FORCE_COLOR 使子进程输出色码）', () => {
      // 子进程继承 FORCE_COLOR 后的真实输出形态：ESC [33m 包裹文本
      // 单剥 ESC 会留 `[33m` 残渣——净化层须剥整个 CSI 序列
      const colored = 'line1\u001b[33mtrue\u001b[39m line2';
      const cleaned = sanitizeExternalText(colored, 10_000);
      expect(cleaned).not.toContain('[33m');
      expect(cleaned).not.toContain('[39m');
      // 剥色后语义文本保持
      expect(cleaned).toContain('true');
      expect(cleaned).toContain('line2');
    });

    it('普通文本不受 ANSI 剥除影响（回归）', () => {
      const cleaned = sanitizeExternalText('plain [bracket] text', 100);
      expect(cleaned).toBe('plain [bracket] text');
    });

    it('未超限 → 原样返回（含尾部保留参数也不得改动内容）', () => {
      const cleaned = sanitizeExternalText('short', 100, 40);
      expect(cleaned).toBe('short');
    });

    it('tailChars=0（默认）→ 纯头截断 + 省略号（既有语义不变）', () => {
      const cleaned = sanitizeExternalText('abcdefghij', 4);
      expect(cleaned).toBe('abcd…');
    });

    it('tailChars>0 → 头尾各留且**不扩大总预算**，中间如实标注省略量（缺口 D）', () => {
      // 头部标记 HEAD，尾部标记 TAIL：只留头会系统性丢掉 TAIL（构建失败原因常在此）
      const text = `${'H'.repeat(60)}MIDDLE${'T'.repeat(60)}`;
      const cleaned = sanitizeExternalText(text, 40, 10);
      // 总预算严格不超：头 30 + 尾 10（省略标记不计入内容预算）
      expect(cleaned.startsWith('H'.repeat(30))).toBe(true);
      expect(cleaned.endsWith('T'.repeat(10))).toBe(true);
      // 中间省略量如实标注（静默截断 = 假阴性）
      expect(cleaned).toContain('[省略 ');
      expect(cleaned).not.toContain('MIDDLE');
    });
  });

  describe('write_file', () => {
    const testFile = 'src/new-file.ts';

    it('应能写入新文件（owner + confirmWrites=false 自动批准）', async () => {
      const content = 'export const newFile = true;\n';
      const result = await executor.execute(
        'write_file',
        JSON.stringify({ path: testFile, content }),
      );
      expect(result).toContain('已写入');
      expect(result).toContain(`${content.length} 字符`);
      expect(readFileSync(join(tmpProject, testFile), 'utf-8')).toBe(content);
    });

    it('应自动创建不存在的父目录', async () => {
      const deepPath = 'src/deep/nested/file.ts';
      const content = 'export const deep = true;\n';
      await executor.execute('write_file', JSON.stringify({ path: deepPath, content }));
      expect(readFileSync(join(tmpProject, deepPath), 'utf-8')).toBe(content);
    });

    it('应能覆盖已有文件', async () => {
      const content = 'export const overwritten = true;\n';
      await executor.execute('write_file', JSON.stringify({ path: testFile, content }));
      expect(readFileSync(join(tmpProject, testFile), 'utf-8')).toBe(content);
    });

    it('黑名单路径应抛 MemoraError', async () => {
      try {
        await executor.execute(
          'write_file',
          JSON.stringify({ path: '.env', content: 'SECRET=leaked' }),
        );
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        expect((err as MemoraError).detail).toMatch(/黑名单/);
      }
    });

    it('路径越界应抛 MemoraError', async () => {
      try {
        await executor.execute(
          'write_file',
          JSON.stringify({ path: '../escape.txt', content: 'x' }),
        );
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        expect((err as MemoraError).message).toMatch(/不在白名单/);
      }
    });

    it('缺少 content 参数应抛 MemoraError', async () => {
      try {
        await executor.execute('write_file', JSON.stringify({ path: testFile }));
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        // validateAndCoerceArgs 的 title 是 '工具参数缺失'，detail 包含具体参数名
        expect((err as MemoraError).detail).toContain('content');
      }
    });
  });

  describe('list_dir', () => {
    it('默认应列出项目根的非忽略条目', async () => {
      const result = await executor.execute('list_dir', JSON.stringify({}));
      expect(result).toContain('src/');
      expect(result).toContain('README.md');
      // 应忽略 node_modules / .git
      expect(result).not.toContain('node_modules');
      expect(result).not.toContain('.git');
    });

    it('递归模式应展开子目录', async () => {
      const result = await executor.execute(
        'list_dir',
        JSON.stringify({ recursive: 'true', maxDepth: '2' }),
      );
      expect(result).toContain('src/');
      expect(result).toContain('index.ts');
    });

    it('maxDepth=1 应不递归子目录文件', async () => {
      const result = await executor.execute(
        'list_dir',
        JSON.stringify({ recursive: 'true', maxDepth: '1' }),
      );
      expect(result).toContain('src/');
      expect(result).not.toContain('index.ts');
    });

    it('maxDepth=10 应被限制为 3', async () => {
      // maxDepth 强校验：> 3 时降为 3
      const result = await executor.execute(
        'list_dir',
        JSON.stringify({ recursive: 'true', maxDepth: '10' }),
      );
      // 项目结构只有 2 层，maxDepth=3 也能完整列出
      expect(result).toContain('src/');
    });

    it('路径不存在应抛 MemoraError', async () => {
      try {
        await executor.execute('list_dir', JSON.stringify({ path: 'non-existent' }));
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        expect((err as MemoraError).title).toContain('不存在');
      }
    });

    it('文件路径（不是目录）应抛 MemoraError', async () => {
      try {
        await executor.execute('list_dir', JSON.stringify({ path: 'README.md' }));
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        expect((err as MemoraError).title).toContain('不是目录');
      }
    });

    it('黑名单路径应抛 MemoraError', async () => {
      try {
        await executor.execute('list_dir', JSON.stringify({ path: '.ssh' }));
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        expect((err as MemoraError).detail).toMatch(/黑名单/);
      }
    });
  });

  describe('search_memories', () => {
    it('match 模式：单 token 应能匹配', async () => {
      const result = await executor.execute('search_memories', JSON.stringify({ query: 'Memora' }));
      expect(result).toContain('core-rule');
      expect(result).toContain('找到');
    });

    it('match 模式：多 token 用 OR（任一命中即可）', async () => {
      const result = await executor.execute(
        'search_memories',
        JSON.stringify({ query: 'Memora TypeScript' }),
      );
      expect(result).toContain('找到');
      // match 模式两个 token 至少有一个命中
      expect(result.length).toBeGreaterThan(20);
    });

    it('near 模式：所有 token 必须同时出现', async () => {
      const result = await executor.execute(
        'search_memories',
        JSON.stringify({ query: 'Memora 万物', mode: 'near' }),
      );
      expect(result).toContain('找到');
    });

    it('near 模式：部分 token 不命中时该结果应被过滤', async () => {
      // mem-1 包含 "Memora" 但不包含 "TypeScript"；near 模式要求全部命中
      const result = await executor.execute(
        'search_memories',
        JSON.stringify({ query: 'Memora TypeScript', mode: 'near' }),
      );
      // 两条记忆都不同时包含两个关键词，应返回未找到
      expect(result).toContain('未找到');
      expect(result).toContain('near 模式');
    });

    it('near 模式：单 token 等同于 match 模式', async () => {
      const result = await executor.execute(
        'search_memories',
        JSON.stringify({ query: 'Memora', mode: 'near' }),
      );
      expect(result).toContain('找到');
    });

    it('match 模式：结果应包含模式标注', async () => {
      const result = await executor.execute(
        'search_memories',
        JSON.stringify({ query: 'Memora', mode: 'match' }),
      );
      expect(result).toContain('match 模式');
    });

    it('空查询应返回兜底（按 weight 排序）', async () => {
      // Intl.Segmenter 切出空 tokens → 走 getByWeight
      const result = await executor.execute('search_memories', JSON.stringify({ query: '，。' }));
      expect(result).toContain('core-rule');
    });

    it('limit 限制返回数量', async () => {
      const result = await executor.execute(
        'search_memories',
        JSON.stringify({ query: 'memora', limit: '1' }),
      );
      expect(result).toContain('找到 1 条');
    });

    it('未传 limit → 默认 = DEFAULT_RECALL_LIMIT（5）：分发层不得再写一个缺省数（K3-DISPATCH-LIMIT-1）', async () => {
      // 独立索引：需 8 条同 token 记忆，才能区分「默认 5」与「默认 10」
      const localIndex = new InMemoryStorage();
      for (let i = 0; i < 8; i++) {
        await localIndex.upsert({
          id: `limit-mem-${i}`,
          content: `ZetaKeyword 第 ${i} 条记忆`,
          source: 'rule',
          name: `limit-mem-${i}`,
          createdAt: '2026-06-01T00:00:00Z',
          accessedAt: '2026-06-01T00:00:00Z',
        });
      }
      const localExec = new ToolExecutor(tmpProject, security, localIndex);
      try {
        const result = await localExec.execute(
          'search_memories',
          JSON.stringify({ query: 'ZetaKeyword' }),
        );
        // schema 文案写「默认 5」、handler 的 parseLimit 默认 DEFAULT_RECALL_LIMIT=5；
        // 分发层曾写死 strArg('limit','10')，令两处默认值双双成为死代码
        expect(result).toContain('找到 5 条');
      } finally {
        await localIndex.close?.();
      }
    });

    it('limit 超过 50 应被限制为 50', async () => {
      // 仅 2 条记忆，验证参数限制逻辑（不会实际返回 50 条）
      const result = await executor.execute(
        'search_memories',
        JSON.stringify({ query: 'memora', limit: '1000' }),
      );
      expect(result).toContain('找到');
    });

    it('toolCallId（execute 第 5 参）透传到 memoryRecalled 载荷（MEM-EVENT-2 配对通道全链锁）', async () => {
      // 锁的是「执行层 → 处理器 → 事件载荷」这条三级透传链：任何一环丢参，
      // 宿主就拿不到配对键、命中明细只能退回轮次级兜底——此断言是该回归的唯一哨兵。
      const cb = vi.fn();
      executor.setOnMemoryRecalled(cb);

      await executor.execute(
        'search_memories',
        JSON.stringify({ query: 'memora', limit: '1' }),
        undefined,
        undefined,
        'call_pipe_001',
      );

      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: 'call_pipe_001' }));
    });

    it('未传 toolCallId 时载荷不含该键（老载荷形态零变化）', async () => {
      const cb = vi.fn();
      executor.setOnMemoryRecalled(cb);

      await executor.execute('search_memories', JSON.stringify({ query: 'memora', limit: '1' }));

      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0]![0]).not.toHaveProperty('toolCallId');
    });

    it('缺少 query 参数应抛 MemoraError', async () => {
      try {
        await executor.execute('search_memories', JSON.stringify({}));
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        // validateAndCoerceArgs 的 title 是 '工具参数缺失'，detail 包含具体参数名
        expect((err as MemoraError).detail).toContain('query');
      }
    });
  });

  describe('错误处理', () => {
    it('未知工具应抛 MemoraError', async () => {
      try {
        await executor.execute('nonexistent_tool', '{}');
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        expect((err as MemoraError).title).toContain('未知工具');
      }
    });

    it('args JSON 无效应抛 MemoraError', async () => {
      try {
        await executor.execute('read_file', '{ not json');
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        expect((err as MemoraError).title).toContain('解析失败');
      }
    });
  });

  describe('task_table_write（mode 契约：replace 取代 update，旧词必须 fail-loud 可自愈）', () => {
    /** 注入 writePlan 桩：记录实际下发到 sessionManager 的 mode */
    function injectWritePlanSpy(): { modes: string[] } {
      const modes: string[] = [];
      executor.planManager = {
        writePlan: (mode: string) => {
          modes.push(mode);
          return 'ok';
        },
        updatePlanItem: () => 'ok',
        getPlan: () => [],
      };
      return { modes };
    }

    it('mode="replace" 合法下发（正名后的写入路径）', async () => {
      const { modes } = injectWritePlanSpy();
      await executor.execute(
        'task_table_write',
        JSON.stringify({ mode: 'replace', items: [{ description: 'A' }] }),
      );
      expect(modes).toEqual(['replace']);
    });

    it('旧词 mode="update" 必须 fail-loud 且错误文案给出 replace（防改名后静默 no-op 丢写）', async () => {
      const { modes } = injectWritePlanSpy();
      const result = await executor.execute(
        'task_table_write',
        JSON.stringify({ mode: 'update', items: [{ description: 'A' }] }),
      );
      // 旧词不得下发到 sessionManager——writePlan 的 else 兜底是 no-op，下发即静默丢写
      expect(modes).toEqual([]);
      expect(result).toContain('[ERR:TOOL:ARGUMENT_ERROR]');
      // 自愈关键：错误文案必须列出正确词，模型据此重试
      expect(result).toContain('replace');
    });
  });

  describe('★ 原生 outcome（SCRIPT-2 B5-b · 任务表族 status 断言）', () => {
    /**
     * 构造原生 outcome 捕获器（B5 语义裁决：失败点 emit failed、成功点不 emit）。
     */
    function makeSink(): { readonly list: ToolOutcome[]; sink: (o: ToolOutcome) => void } {
      const list: ToolOutcome[] = [];
      return { list, sink: (o) => list.push(o) };
    }

    /** 注入最小 planManager 桩（getPlan 供寻址解析；写入/更新收 no-op） */
    function injectPlanStub(): void {
      executor.planManager = {
        writePlan: () => 'ok',
        updatePlanItem: () => 'ok',
        getPlan: () => [{ id: 'a1b2c3d4-step-1', description: 'A', status: 'pending', order: 0 }],
      };
    }

    it('task_table_write 未装配 planManager → emit failed（能力缺失属执行失败）', async () => {
      // fixture 是 beforeAll 共享实例：前置区块可能注入过 planManager，显式清空还原「未装配」态
      executor.planManager = undefined;
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'task_table_write',
        JSON.stringify({ mode: 'append', items: [{ description: 'A' }] }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('task_table_write mode 非法 → emit failed（ARGUMENT_ERROR=failed）', async () => {
      injectPlanStub();
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'task_table_write',
        JSON.stringify({ mode: 'bogus', items: [{ description: 'A' }] }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('task_table_write items 空 → emit failed', async () => {
      injectPlanStub();
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'task_table_write',
        JSON.stringify({ mode: 'append', items: [] }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('task_table_update plan_item_id 空串 → emit failed（required 校验只挡 undefined/null，空串穿到分支体）', async () => {
      injectPlanStub();
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '', status: 'done' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('task_table_update 寻址失败（ARGUMENT_ERROR，可重试的参数错）→ emit failed', async () => {
      injectPlanStub();
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: 'zzzzzzzz', status: 'done' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('task_table_update status 非法 → emit failed', async () => {
      injectPlanStub();
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '1', status: 'bogus' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('task_table_write 成功路径不 emit（零 emit = 裸文本走 ok 兜底）', async () => {
      injectPlanStub();
      const { list, sink } = makeSink();
      await executor.execute(
        'task_table_write',
        JSON.stringify({ mode: 'append', items: [{ description: 'A' }] }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(0);
    });
  });

  describe('★ 原生 outcome（SCRIPT-2 B5-c · 渐进披露/回调族 status 断言）', () => {
    /**
     * 构造原生 outcome 捕获器（B5 语义裁决：失败点 emit failed、成功点不 emit）。
     * 共享 fixture（beforeAll）＋回调可注入 ⇒ 每条用例显式设/清所需回调，双向防泄漏。
     */
    function makeSink(): { readonly list: ToolOutcome[]; sink: (o: ToolOutcome) => void } {
      const list: ToolOutcome[] = [];
      return { list, sink: (o) => list.push(o) };
    }

    it('read_skill 未装配回调 → emit failed', async () => {
      executor.readSkill = undefined;
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'read_skill',
        JSON.stringify({ name: 'write' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('read_skill 技能未找到（回调返 null）→ emit failed', async () => {
      executor.readSkill = async () => null;
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'read_skill',
        JSON.stringify({ name: 'nope' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('read_skill 命中技能 → 零 emit（裸文本走 ok 兜底）', async () => {
      executor.readSkill = async () => '# 技能正文';
      const { list, sink } = makeSink();
      await executor.execute('read_skill', JSON.stringify({ name: 'write' }), undefined, sink);
      expect(list).toHaveLength(0);
      executor.readSkill = undefined;
    });

    it('read_resource 未装配回调 → emit failed', async () => {
      executor.readResource = undefined;
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'read_resource',
        JSON.stringify({ skill_name: 'write', resource_path: 'a.md' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('read_resource 资源未找到（回调返 null）→ emit failed', async () => {
      executor.readResource = async () => null;
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'read_resource',
        JSON.stringify({ skill_name: 'write', resource_path: 'nope.md' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
      executor.readResource = undefined;
    });

    it('list_resources 未装配回调 → emit failed', async () => {
      executor.listResources = undefined;
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'list_resources',
        JSON.stringify({ skill_name: 'write' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('list_skills 未装配回调 → emit failed', async () => {
      executor.listSkills = undefined;
      const { list, sink } = makeSink();
      const out = await executor.execute('list_skills', JSON.stringify({}), undefined, sink);
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('register_work 未装配回调 → emit failed', async () => {
      executor.registerWork = undefined;
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'register_work',
        JSON.stringify({ path: 'a.md', description: '说明' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('register_work path 空串 → emit failed（required 只挡 undefined，空串穿到分支体）', async () => {
      executor.registerWork = async () => ({ reason: 'registered' as const, text: 'ok' });
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'register_work',
        JSON.stringify({ path: '', description: '说明' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
      executor.registerWork = undefined;
    });

    it('run_team_meeting 未装配回调 → emit failed', async () => {
      executor.runTeamMeeting = undefined;
      const { list, sink } = makeSink();
      const out = await executor.execute(
        'run_team_meeting',
        JSON.stringify({ group: 'g', topic: 't' }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });
  });

  describe('task_table_update（寻址契约：renderer 行首序号 ↔ task_table_write 短 id ↔ 完整 uuid 三源归一）', () => {
    /** 默认三任务项桩（id 前缀各异，8 位短 id 可唯一命中） */
    const DEFAULT_PLAN: Array<{ id: string; description: string; status: string; order: number }> =
      [
        { id: 'a1b2c3d4-step-1', description: '文档设计师发言', status: 'pending', order: 0 },
        { id: 'e5f6a7b8-step-2', description: '小说助手发言', status: 'pending', order: 1 },
        { id: 'c9d0e1f2-step-3', description: '方案设计师汇总', status: 'pending', order: 2 },
      ];

    /** 注入 planManager 桩：记录 updatePlanItem 最终收到的 planItemId（解析后应为完整 uuid） */
    function injectPlanManager(
      plan: Array<{
        id: string;
        description: string;
        status: string;
        order: number;
      }> = DEFAULT_PLAN,
    ): { updateCalls: string[] } {
      const updateCalls: string[] = [];
      executor.planManager = {
        writePlan: () => '',
        updatePlanItem: (planItemId: string) => {
          updateCalls.push(planItemId);
          return `任务项 [${planItemId.slice(0, 8)}] 已更新`;
        },
        getPlan: () => plan,
      };
      return { updateCalls };
    }

    it('plan_item_id 传行首序号 "1"（1 开始）→ 解析到 order=0 的真实 id', async () => {
      const { updateCalls } = injectPlanManager();
      const result = await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '1', status: 'done' }),
      );
      expect(updateCalls).toEqual(['a1b2c3d4-step-1']);
      expect(result).toContain('已更新');
    });

    it('plan_item_id 传第 3 个行首序号 → 解析到 order=2 的 id（1-based 寻址）', async () => {
      const { updateCalls } = injectPlanManager();
      await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '3', status: 'blocked' }),
      );
      expect(updateCalls).toEqual(['c9d0e1f2-step-3']);
    });

    it('序号按 order 匹配而非数组位（order 乱序 plan 仍正确定位——renderer 同键）', async () => {
      const { updateCalls } = injectPlanManager([
        { id: 'a1b2c3d4-step-1', description: 'A', status: 'pending', order: 2 },
        { id: 'e5f6a7b8-step-2', description: 'B', status: 'pending', order: 0 },
        { id: 'c9d0e1f2-step-3', description: 'C', status: 'pending', order: 1 },
      ]);
      await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '1', status: 'done' }),
      );
      // #1 = order 0 = e5f6a7b8-step-2（若按数组位解析会错误命中 a1b2c3d4-step-1）
      expect(updateCalls).toEqual(['e5f6a7b8-step-2']);
    });

    it('plan_item_id 传完整 uuid → 全等命中原样使用', async () => {
      const { updateCalls } = injectPlanManager();
      await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: 'e5f6a7b8-step-2', status: 'done' }),
      );
      expect(updateCalls).toEqual(['e5f6a7b8-step-2']);
    });

    it('plan_item_id 传 8 位短 id（task_table_write 返回格式）→ 前缀命中完整 uuid（P0 断链修复）', async () => {
      const { updateCalls } = injectPlanManager();
      // 'a1b2c3d4-step-1' 前 8 位 = 'a1b2c3d4'
      await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: 'a1b2c3d4', status: 'done' }),
      );
      expect(updateCalls).toEqual(['a1b2c3d4-step-1']);
    });

    it('plan_item_id 8 位纯数字短 id → 按短 id 语义前缀命中，不误判为序号（防 2.3% 全数字错配）', async () => {
      const { updateCalls } = injectPlanManager([
        { id: '12345678-abcd-4efg', description: '纯数字前缀步骤', status: 'pending', order: 0 },
        { id: 'e5f6a7b8-step-2', description: 'B', status: 'pending', order: 1 },
      ]);
      await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '12345678', status: 'done' }),
      );
      expect(updateCalls).toEqual(['12345678-abcd-4efg']);
    });

    it('plan_item_id 短 id 前缀多命中 → ARGUMENT_ERROR 歧义提示（改用行首序号）', async () => {
      const { updateCalls } = injectPlanManager([
        { id: 'dup-prefix-aaaa', description: 'A', status: 'pending', order: 0 },
        { id: 'dup-prefix-bbbb', description: 'B', status: 'pending', order: 1 },
      ]);
      const result = await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: 'dup-pref', status: 'done' }),
      );
      expect(result).toContain('[ERR:TOOL:ARGUMENT_ERROR]');
      expect(result).toContain('不唯一');
      expect(updateCalls).toEqual([]);
    });

    it('plan_item_id 8 位短 id 无命中 → ARGUMENT_ERROR（提示改用行首序号）', async () => {
      const { updateCalls } = injectPlanManager();
      const result = await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: 'zzzzzzzz', status: 'done' }),
      );
      expect(result).toContain('[ERR:TOOL:ARGUMENT_ERROR]');
      expect(updateCalls).toEqual([]);
    });

    it('plan_item_id 非数字非 8 位乱 id → ARGUMENT_ERROR（提示可用格式）', async () => {
      const { updateCalls } = injectPlanManager();
      const result = await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: 'hackme', status: 'done' }),
      );
      expect(result).toContain('[ERR:TOOL:ARGUMENT_ERROR]');
      expect(updateCalls).toEqual([]);
    });

    it('plan_item_id 数字越界（超出 plan 长度）→ ARGUMENT_ERROR 带范围提示（原静默透传升级）', async () => {
      const { updateCalls } = injectPlanManager();
      const result = await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '99', status: 'done' }),
      );
      expect(result).toContain('[ERR:TOOL:ARGUMENT_ERROR]');
      expect(result).toContain('超出任务表范围');
      expect(result).toContain('共 3 个任务项');
      expect(updateCalls).toEqual([]);
    });

    it('plan_item_id 传 "0"（0-based 误用）→ ARGUMENT_ERROR 带范围提示', async () => {
      const { updateCalls } = injectPlanManager();
      const result = await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '0', status: 'done' }),
      );
      expect(result).toContain('[ERR:TOOL:ARGUMENT_ERROR]');
      expect(updateCalls).toEqual([]);
    });

    it('plan_item_id 为空字符串 → [ERR:TOOL:ARGUMENT_ERROR]（实测路径：LLM 传空值的兜底）', async () => {
      const result = await executor.execute(
        'task_table_update',
        JSON.stringify({ plan_item_id: '', status: 'done' }),
      );
      expect(result).toContain('[ERR:TOOL:ARGUMENT_ERROR] plan_item_id 不能为空');
    });

    it('plan_item_id 缺失 → schema 必填校验拦截（工具参数缺失 MemoraError）', async () => {
      await expect(
        executor.execute('task_table_update', JSON.stringify({ status: 'done' })),
      ).rejects.toThrow('工具参数缺失');
    });
  });

  describe('自定义工具注册', () => {
    /** 测试用自定义工具定义 */
    const customDef = {
      name: 'echo_tool',
      description: '回显输入参数',
      parameters: {
        type: 'object' as const,
        properties: {
          message: { type: 'string', description: '要回显的消息' },
        },
        required: ['message'],
      },
    };

    it('registerTool 应成功注册自定义工具', () => {
      executor.registerTool(customDef, async (args) => `Echo: ${args['message']}`);
      // 不抛错即成功
    });

    it('list 应包含内置 + 自定义工具', () => {
      const defs = executor.list;
      const names = defs.map((t) => t.name);
      // 内置 4 个 + 自定义 1 个
      expect(names).toContain('read_file');
      expect(names).toContain('echo_tool');
      expect(defs.length).toBe(BUILTIN_TOOLS.length + 1);
    });

    it('handler 抛普通 Error → 包装为 CUSTOM_TOOL_FAILED（与内置失败同出口）', async () => {
      // G3 对拍（三路失败语义）：三条执行路径在「失败」上同出口
      // （throw → runner catch → failedOutcomeWithCode），但错误码来源不同——
      // 内置工具自报 ARGUMENT_ERROR 等业务码，自定义非 MemoraError 统一包装为
      // CUSTOM_TOOL_FAILED。删掉包装分支即红。
      const boomExec = new ToolExecutor(tmpProject, security, index);
      boomExec.registerTool(
        {
          name: 'boom_tool',
          description: '抛错夹具',
          parameters: { type: 'object', properties: {}, required: [] },
        },
        async () => {
          throw new Error('handler 内部炸了');
        },
      );
      await expect(boomExec.execute('boom_tool', '{}')).rejects.toMatchObject({
        errorCode: ToolErrorCode.CUSTOM_TOOL_FAILED,
      });
    });

    it('execute 应路由到自定义工具 handler', async () => {
      const result = await executor.execute('echo_tool', JSON.stringify({ message: 'hello' }));
      expect(result).toBe('Echo: hello');
    });

    it('confirmPolicy 缺省时不过闸：无审计事件，handler 直接执行（历史行为零变化）', async () => {
      const events: AuditEvent[] = [];
      const off = security.onAudit((e) => events.push(e));
      let called = false;
      try {
        executor.registerTool({ ...customDef, name: 'gate_default_tool' }, async () => {
          called = true;
          return 'ok';
        });
        const result = await executor.execute(
          'gate_default_tool',
          JSON.stringify({ message: 'hi' }),
        );
        expect(result).toBe('ok');
        expect(called).toBe(true);
        // 缺省 = 字段不存在 = 不过闸不审计：连一条确认类审计都不产生
        expect(events).toHaveLength(0);
      } finally {
        off();
        executor.removeTool('gate_default_tool');
      }
    });

    it("confirmPolicy:'always' 未注入确认回调 → fail-closed 拒绝：handler 未被调用，审计落 write-decline 带 source:'custom'", async () => {
      const events: AuditEvent[] = [];
      const off = security.onAudit((e) => events.push(e));
      const outcomes: ToolOutcome[] = [];
      let called = false;
      try {
        executor.registerTool(
          { ...customDef, name: 'gate_always_tool', confirmPolicy: 'always' },
          async () => {
            called = true;
            return 'ok';
          },
        );
        const result = await executor.execute(
          'gate_always_tool',
          JSON.stringify({ message: 'hi' }),
          undefined,
          (o) => outcomes.push(o),
        );
        expect(result).toContain('[ERR:TOOL_DECLINE]');
        // 切片 0 核心验收：被拒后 handler 绝不执行
        expect(called).toBe(false);
        // 主动挡下 ⇒ blocked（与 run_command 拒绝先例同构）
        expect(outcomes[0]?.status).toBe('blocked');
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          type: 'write-decline',
          source: 'custom',
          tool: 'gate_always_tool',
          decision: 'declined',
        });
      } finally {
        off();
        executor.removeTool('gate_always_tool');
      }
    });

    it("confirmPolicy:'always' 用户确认 → handler 执行，审计落 write-confirm 带 source:'custom'", async () => {
      const events: AuditEvent[] = [];
      const off = security.onAudit((e) => events.push(e));
      let seenInfo: WriteConfirmationInfo | null = null;
      try {
        executor.registerTool(
          { ...customDef, name: 'gate_confirm_tool', confirmPolicy: 'always' },
          async () => 'confirmed-ok',
        );
        security.onWriteConfirmation(async (info) => {
          seenInfo = info;
          return true;
        });
        const result = await executor.execute(
          'gate_confirm_tool',
          JSON.stringify({ message: 'hi' }),
        );
        expect(result).toBe('confirmed-ok');
        // 确认卡载荷：工具名正确 + 自定义工具无 diff 域（与命令/代码/脚本同构）
        expect(seenInfo).not.toBeNull();
        expect(seenInfo!.tool).toBe('gate_confirm_tool');
        expect(seenInfo!.hasDiff).toBe(false);
        expect(events[0]).toMatchObject({
          type: 'write-confirm',
          source: 'custom',
          tool: 'gate_confirm_tool',
          decision: 'confirmed',
        });
      } finally {
        off();
        security.onWriteConfirmation(null);
        executor.removeTool('gate_confirm_tool');
      }
    });

    it("confirmPolicy:'audit' 过闸自动放行：不弹确认、handler 执行、审计落 write-auto 带 source:'custom'", async () => {
      const events: AuditEvent[] = [];
      const off = security.onAudit((e) => events.push(e));
      let handlerAsked = false;
      try {
        executor.registerTool(
          { ...customDef, name: 'gate_audit_tool', confirmPolicy: 'audit' },
          async () => 'audit-ok',
        );
        // 即便注入了「拒绝一切」的确认回调，audit 档也不应询问（免弹窗不免审计）
        security.onWriteConfirmation(async () => {
          handlerAsked = true;
          return false;
        });
        const result = await executor.execute('gate_audit_tool', JSON.stringify({ message: 'hi' }));
        expect(result).toBe('audit-ok');
        expect(handlerAsked).toBe(false);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          type: 'write-auto',
          source: 'custom',
          tool: 'gate_audit_tool',
          decision: 'auto-approved',
        });
      } finally {
        off();
        security.onWriteConfirmation(null);
        executor.removeTool('gate_audit_tool');
      }
    });

    it('removeTool 注销后：onToolsChanged 触发且工具从快照消失', () => {
      executor.registerTool({ ...customDef, name: 'gate_remove_tool' }, async () => 'ok');
      expect(executor.list.some((t) => t.name === 'gate_remove_tool')).toBe(true);
      let changed = 0;
      executor.setOnToolsChanged(() => {
        changed++;
      });
      executor.removeTool('gate_remove_tool');
      expect(executor.list.some((t) => t.name === 'gate_remove_tool')).toBe(false);
      expect(changed).toBe(1);
      executor.setOnToolsChanged(undefined);
    });

    it('注册同名内置工具应抛错', () => {
      const builtinClone = {
        name: 'read_file',
        description: '试图覆盖内置工具',
        parameters: {
          type: 'object' as const,
          properties: {},
          required: [],
        },
      };
      expect(() => executor.registerTool(builtinClone, async () => '')).toThrow(/不能覆盖内置工具/);
    });

    it('重复注册同名自定义工具应抛错', () => {
      expect(() => executor.registerTool(customDef, async () => '')).toThrow(/工具已注册/);
    });

    it('registerTool 应触发 onToolsChanged 回调', () => {
      let callCount = 0;
      executor.setOnToolsChanged(() => {
        callCount++;
      });
      const newDef = {
        name: 'callback_test_tool',
        description: '测试回调触发',
        parameters: {
          type: 'object' as const,
          properties: { msg: { type: 'string', description: '消息' } },
          required: ['msg'],
        },
      };
      executor.registerTool(newDef, async () => 'ok');
      expect(callCount).toBe(1);
    });

    it('setOnToolsChanged(undefined) 后 registerTool 不触发回调', () => {
      let callCount = 0;
      executor.setOnToolsChanged(() => {
        callCount++;
      });
      executor.setOnToolsChanged(undefined);
      const newDef = {
        name: 'no_callback_tool',
        description: '测试清除回调',
        parameters: {
          type: 'object' as const,
          properties: {},
          required: [],
        },
      };
      executor.registerTool(newDef, async () => 'ok');
      expect(callCount).toBe(0);
    });

    it('未知工具错误信息应包含自定义工具名', async () => {
      try {
        await executor.execute('truly_unknown', '{}');
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        // suggestions 数组应列出所有已注册工具（含自定义）
        const suggestions = (err as MemoraError).suggestions ?? [];
        const allSuggestions = suggestions.join(' ');
        expect(allSuggestions).toContain('echo_tool');
      }
    });

    it('自定义 handler 抛异常应包装为 MemoraError', async () => {
      // 注册一个会抛错的工具
      const failDef = {
        name: 'fail_tool',
        description: '测试异常包装',
        parameters: {
          type: 'object' as const,
          properties: {},
          required: [],
        },
      };
      executor.registerTool(failDef, async () => {
        throw new Error('handler 内部错误');
      });
      try {
        await executor.execute('fail_tool', '{}');
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        expect((err as MemoraError).title).toContain('自定义工具执行失败');
        expect((err as MemoraError).detail).toContain('fail_tool');
      }
    });

    it('自定义 handler 抛 MemoraError 应原样透传', async () => {
      // 注册一个抛 MemoraError 的工具
      const memErrDef = {
        name: 'memerr_tool',
        description: '测试 MemoraError 透传',
        parameters: {
          type: 'object' as const,
          properties: {},
          required: [],
        },
      };
      executor.registerTool(memErrDef, async () => {
        throw toolError('业务错误', 'handler 抛出的 MemoraError', []);
      });
      try {
        await executor.execute('memerr_tool', '{}');
        throw new Error('应该抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(MemoraError);
        // 应保留原始 title，不被包装为"自定义工具执行失败"
        expect((err as MemoraError).title).toBe('业务错误');
      }
    });

    // 旧断言（not.toThrow）记录的是死承诺：注册确实成功，但 execute() 先命中 case 'web_search'，
    // provider 缺失时恒回 NOT_AVAILABLE ⇒ 自定义 handler 结构性到不了（REGISTER-TOOL-DEAD-PROMISE-1）。
    // 方案 B：注册期无条件拒绝，把「调用期恒失败」提前成「注册期可见的错误」。
    it('未注入 webSearchProvider 时，注册 web_search 应抛错（旧断言记录的是死承诺）', () => {
      const webSearchDef = {
        name: 'web_search',
        description: '宿主自定义 web_search（打开浏览器模式）',
        parameters: {
          type: 'object' as const,
          properties: {},
          required: [],
        },
      };
      expect(() => executor.registerTool(webSearchDef, async () => '')).toThrow(/不能覆盖内置工具/);
    });

    // web_fetch / run_code / search_project 与 web_search 同族：名字恒被 execute() 同名分支占用
    it.each(['web_fetch', 'run_code', 'search_project', 'delegate_task'])(
      '未注入对应 provider / 端口时，注册 %s 也应抛错（同名内置分支结构性占用 handler 落点）',
      (name) => {
        const def = {
          name,
          description: `试图自注册 ${name}`,
          parameters: {
            type: 'object' as const,
            properties: {},
            required: [],
          },
        };
        expect(() => executor.registerTool(def, async () => '')).toThrow(/不能覆盖内置工具/);
      },
    );

    it('provider 注入时四个条件内置仍正常暴露且可执行（防止方案 B 退化成「暴露面拒绝」）', async () => {
      // 方案 A（在 isToolExposed 里按名字拒绝）会连带砍掉 provider 注入后的真内置工具；
      // 本用例钉住 B 的边界：拒绝只发生在自定义注册面，注入路径一字不动。
      const mockWebSearch = {
        async search(query: string) {
          return [{ title: `结果:${query}`, url: 'https://example.com', snippet: '摘要' }];
        },
      };
      const mockFetch = {
        async fetch(url: string) {
          return { url, title: '注入抓取标题', content: '注入抓取正文' };
        },
      };
      const mockCode = {
        async execute() {
          return { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false };
        },
      };
      const mockProjectSearch = {
        async searchFiles() {
          return { matches: [] };
        },
        async searchText() {
          return { matches: [], truncated: false };
        },
      };
      const execAll = new ToolExecutor(
        tmpProject,
        security,
        index,
        mockWebSearch,
        undefined,
        mockFetch,
        mockCode,
        mockProjectSearch,
      );

      const names = execAll.list.map((t) => t.name);
      for (const name of ['web_search', 'web_fetch', 'run_code', 'search_project']) {
        expect(names).toContain(name);
      }
      // 执行面仍走 provider（不是 NOT_AVAILABLE，也不是被拒）
      const fetched = await execAll.execute(
        'web_fetch',
        JSON.stringify({ url: 'https://example.com' }),
      );
      expect(fetched).toContain('注入抓取正文');
      expect(fetched).not.toContain('网页抓取功能未配置');
    });

    it('注入 webSearchProvider 后，注册 web_search 应抛错', () => {
      const mockProvider = { search: async () => [] };
      const executorWithProvider = new ToolExecutor(tmpProject, security, index, mockProvider);
      const webSearchDef = {
        name: 'web_search',
        description: '试图覆盖内核 web_search',
        parameters: {
          type: 'object' as const,
          properties: {},
          required: [],
        },
      };
      expect(() => executorWithProvider.registerTool(webSearchDef, async () => '')).toThrow(
        /不能覆盖内置工具/,
      );
    });

    it('注入 fetchProvider 后，注册 web_fetch 应抛错', () => {
      const mockFetch = { fetch: async () => ({ url: '', title: '', content: '' }) };
      const executorWithFetch = new ToolExecutor(
        tmpProject,
        security,
        index,
        undefined,
        undefined,
        mockFetch,
      );
      const fetchDef = {
        name: 'web_fetch',
        description: '试图覆盖内核 web_fetch',
        parameters: {
          type: 'object' as const,
          properties: {},
          required: [],
        },
      };
      expect(() => executorWithFetch.registerTool(fetchDef, async () => '')).toThrow(
        /不能覆盖内置工具/,
      );
    });

    it('注入 codeExecutionProvider 后，注册 run_code 应抛错', () => {
      const mockCode = {
        async execute() {
          return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
        },
      };
      const executorWithCode = new ToolExecutor(
        tmpProject,
        security,
        index,
        undefined,
        undefined,
        undefined,
        mockCode,
      );
      const codeDef = {
        name: 'run_code',
        description: '试图覆盖内核 run_code',
        parameters: {
          type: 'object' as const,
          properties: {},
          required: [],
        },
      };
      expect(() => executorWithCode.registerTool(codeDef, async () => '')).toThrow(
        /不能覆盖内置工具/,
      );
    });
  });

  /**
   * registerTool 保留名判据的结构性守卫（比名单本身更重要）
   *
   * 判据（与 toolExecutor.ts 内 `SWITCH_OWNED_TOOL_NAMES` 注释同源）：
   * 在 `execute()` 的 switch 里有同名 case、且不在 `BUILTIN_TOOLS` 里的名字，必须全部在拒绝集内。
   * 直接读源码收集 case 名，不在测试里另维护一份手工名单——手工名单会与实现一起漂移，
   * 而这份守卫在「switch 新增同类 case 却忘登记」时直接判红。
   */
  describe('registerTool 保留名判据（结构性守卫）', () => {
    /** toolExecutor.ts 源码路径（相对本测试文件：`__tests__` 的上一级） */
    const sourcePath = fileURLToPath(new URL('../toolExecutor.ts', import.meta.url));
    /** 源码全文（模块加载时只读一次） */
    const source = readFileSync(sourcePath, 'utf-8');
    /** execute() 内 switch 的全部 case 名（本文件只有这一个 switch，正则命中即全集） */
    const switchCaseNames = [...source.matchAll(/^\s+case '([^']+)':/gm)].map(
      (match) => match[1] as string,
    );

    it('switch 有同名 case、且不在 BUILTIN_TOOLS 的名字，必须与拒绝集完全一致', () => {
      /** 第一道 guard 已覆盖的内置名（BUILTIN_TOOLS 是它的判据真源） */
      const builtinNames = new Set(BUILTIN_TOOLS.map((tool) => tool.name));
      /** 判据推导出的应有拒绝集（排序只为断言与登记顺序无关） */
      const expected = switchCaseNames.filter((name) => !builtinNames.has(name)).sort();
      expect([...SWITCH_OWNED_TOOL_NAMES].sort()).toEqual(expected);
    });

    it('拒绝集内每个名字的真实注册行为都是抛错（判据与实际 guard 同源）', () => {
      const probe = new ToolExecutor(tmpProject, security, index);
      for (const name of SWITCH_OWNED_TOOL_NAMES) {
        expect(() =>
          probe.registerTool(
            {
              name,
              description: `守卫探针：${name}`,
              parameters: { type: 'object', properties: {}, required: [] },
            },
            async () => '',
          ),
        ).toThrow(/不能覆盖内置工具/);
      }
    });
  });
});

/**
 * run_command / kill_command 工具层（方案文档 §13.2 裁决链 + §14 后台能力）
 *
 * 命令构造纪律（双平台实证，勿再凭直觉改）：
 *  - POSIX `sh`：`()` 是元字符 ⇒ 含 `()` 的 `node -e` 表达式**必须**双引号包裹，否则
 *    报 `Syntax error: "(" unexpected`、命令秒退（exit 2），退出码/超时断言全崩。
 *  - Windows `cmd`：把 `node -e` 表达式里的双引号**当字面量**传给 node ⇒ node 收到的是
 *    字符串而非代码，静默 exit 0（不是崩溃，是最坏的「假成功」）⇒ cmd 下含 `()` 的表达式
 *    **必须裸写**（cmd 不把 `()` 当元字符）。
 *  - ⇒ 含 `()` 的表达式无单一跨平台形态，按 `process.platform` 分叉（win32 裸写 /
 *    POSIX 加引号），同 `backgroundTasks.test.ts` / `loop.test.ts` 既有先例；
 *    不含 `()` 的表达式（如 `process.exitCode=3`）两侧通吃，优先选它。
 */
describe('run_command / kill_command（命令执行工具层）', () => {
  let tmpProject: string;
  let tmpData: string;
  let index: IMemoryStorage;
  /** 本轮建过的注册表（afterEach 统一收割，否则后台子进程占着 cwd 目录导致删不掉） */
  let registries: BackgroundTaskRegistry[];
  /** 最近一次注入的注册表（供需要直接观察任务态的用例用） */
  let lastRegistry: BackgroundTaskRegistry | null;
  /** 跨平台成功命令（打印 node 版本，无元字符） */
  const OK_CMD = 'node -v';
  /** 工具层命令长度上限（对齐 run_code 的 RUN_CODE_CODE_MAX_LEN；测试按此构造超长命令） */
  const RUN_COMMAND_MAX_LEN_FOR_TEST = 50_000;
  /** 跨平台非零退出命令：无 `()` 无引号，cmd / sh 两侧通吃（实测均 exit 3） */
  const FAIL_CMD = 'node -e process.exitCode=3';
  /** 跨平台长驻命令（供 kill_command 终止）：`setTimeout` 的 `()` 避不开，按平台分叉 */
  const SLEEP_CMD =
    process.platform === 'win32'
      ? 'node -e setTimeout(function(){},20000)'
      : 'node -e "setTimeout(()=>{},20000)"';

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  beforeEach(() => {
    tmpProject = mkdtempSync(join(tmpdir(), 'memora-cmd-proj-'));
    tmpData = mkdtempSync(join(tmpdir(), 'memora-cmd-data-'));
    index = new InMemoryStorage();
    registries = [];
    lastRegistry = null;
  });

  afterEach(async () => {
    // 先终止残留后台进程：它们的 cwd 是 tmpProject，不收完就删目录会 EBUSY（本机实测）。
    // ⚠️ 必须用 kill 而非 detachAll：detachAll 语义是脱管，故意不杀进程，收不掉残留句柄。
    for (const registry of registries) {
      for (const t of registry.list()) registry.kill(t.taskId);
    }
    registries = [];
    await index.close?.();
    // Windows：taskkill 返回后 cmd wrapper 仍可能短暂持有 cwd 句柄 → 删目录重试
    await removeDirWithRetry(tmpProject);
    await removeDirWithRetry(tmpData);
  });

  /** 递归删目录并对 EBUSY/EPERM 重试（Windows 句柄释放有窗口期，全量并行负载下更宽） */
  async function removeDirWithRetry(dir: string, attempts = 12): Promise<void> {
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        return;
      } catch (err) {
        lastErr = err;
        await sleep(300);
      }
    }
    throw lastErr;
  }

  /** 构造执行器：permission / confirmScripts 可变，background 可选注入 */
  function makeExecutor(opts?: {
    permission?: 'owner' | 'guest';
    confirmScripts?: boolean;
    withBackground?: boolean;
    onConfirm?: (info: WriteConfirmationInfo) => Promise<boolean>;
  }): ToolExecutor {
    const guard = new SecurityGuard(
      tmpProject,
      tmpData,
      [],
      false,
      opts?.permission ?? 'owner',
      opts?.confirmScripts ?? false,
    );
    if (opts?.onConfirm) guard.onWriteConfirmation(opts.onConfirm);
    const exec = new ToolExecutor(tmpProject, guard, index);
    if (opts?.withBackground) {
      const registry = new BackgroundTaskRegistry();
      registries.push(registry);
      lastRegistry = registry;
      exec.setBackgroundTasks(registry);
    }
    return exec;
  }

  describe('裁决链（§13.2）', () => {
    it('deny 黑名单：恒拒且不执行（owner + 自动批准档亦拦）', async () => {
      const exec = makeExecutor();
      const out = await exec.execute('run_command', JSON.stringify({ command: 'rm -rf /' }));
      expect(out).toContain('[ERR:COMMAND_DECLINE]');
      // 拒绝语义必须写明「未执行」——否则 LLM 会以为命令跑过了
      expect(out).toContain('未执行任何命令');
    });

    it('ALWAYS_ASK（git commit）：owner + confirmScripts=false 仍进确认流程（无 handler → fail-closed）', async () => {
      const exec = makeExecutor();
      const out = await exec.execute('run_command', JSON.stringify({ command: 'git commit -m x' }));
      expect(out).toContain('[ERR:COMMAND_DECLINE]');
    });

    it('ALWAYS_ASK + handler 同意 → 真执行（确认 UI 收到命令原文）', async () => {
      const seen: WriteConfirmationInfo[] = [];
      const exec = makeExecutor({
        onConfirm: async (info) => {
          seen.push(info);
          return true;
        },
      });
      // 必须命中 ALWAYS_ASK 前缀（`git commit`）才会进确认流程；`git --version` 是 normal 档
      const out = await exec.execute(
        'run_command',
        JSON.stringify({ command: 'git commit -m probe' }),
      );
      expect(seen[0]?.targetPath).toBe('git commit -m probe');
      expect(seen[0]?.needsConfirm).toBe(true);
      expect(out).not.toContain('[ERR:COMMAND_DECLINE]');
    });

    it('handler 拒绝 → 不执行并回传拒绝语义', async () => {
      const exec = makeExecutor({ onConfirm: async () => false });
      const out = await exec.execute('run_command', JSON.stringify({ command: 'git commit -m x' }));
      expect(out).toContain('[ERR:COMMAND_DECLINE]');
    });

    it('guest 模式：普通命令亦强制确认（无 handler → fail-closed）', async () => {
      const exec = makeExecutor({ permission: 'guest' });
      const out = await exec.execute('run_command', JSON.stringify({ command: OK_CMD }));
      expect(out).toContain('[ERR:COMMAND_DECLINE]');
    });
  });

  describe('参数校验', () => {
    it('空命令 → ARGUMENT_ERROR（不是静默通过）', async () => {
      const exec = makeExecutor();
      await expect(exec.execute('run_command', JSON.stringify({ command: '   ' }))).rejects.toThrow(
        /缺少 command 参数/,
      );
    });

    it('传脚本工具的 timeout_seconds → 当场拒绝（不静默回落，不差 1000 倍跑）', async () => {
      // 两个工具异名异义：run_command 只认 timeoutMs（毫秒）。放过 timeout_seconds 就会按缺省秒数跑
      const exec = makeExecutor();
      await expect(
        exec.execute('run_command', JSON.stringify({ command: OK_CMD, timeout_seconds: 60 })),
      ).rejects.toThrow(/timeoutMs/);
    });

    it('cwd 越界 → PATH_DENIED 且不执行', async () => {
      const exec = makeExecutor();
      const out = await exec.execute(
        'run_command',
        JSON.stringify({ command: OK_CMD, cwd: '../..' }),
      );
      expect(out).toContain('[ERR:PATH_DENIED]');
    });

    it('命令超长 → ARGUMENT_ERROR（整条拒收，禁截半条执行）', async () => {
      const exec = makeExecutor();
      // 命令原文会扩散到裁决链 / 确认卡 / 审计 / turn 终态后台任务报告四处，不限长会污染整条链路
      const err = await exec
        .execute(
          'run_command',
          JSON.stringify({ command: 'echo ' + 'a'.repeat(RUN_COMMAND_MAX_LEN_FOR_TEST) }),
        )
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MemoraError);
      const e = err as MemoraError;
      expect(e.errorCode).toBe(ToolErrorCode.ARGUMENT_ERROR);
      // 标题判「是长度问题」，细节给出实际/上限数字（模型据此自己改小）
      expect(e.title).toContain('命令过长');
      expect(e.detail).toContain(String(RUN_COMMAND_MAX_LEN_FOR_TEST));
    });
  });

  describe('同步执行', () => {
    // 真进程 spawn 类用例：耗时（OS 调度 + coverage 插桩开销）不是被测行为，
    // 全局 5s 缺省在门禁负载下偶发假超时（2026-10-07 实锤），显式放宽到 20s
    it('成功命令 → 返回输出（无 COMMAND_ERROR 标签）', { timeout: 20_000 }, async () => {
      const exec = makeExecutor();
      const out = await exec.execute('run_command', JSON.stringify({ command: OK_CMD }));
      expect(out).not.toContain('[COMMAND_ERROR]');
      expect(out).not.toContain('[COMMAND_TIMEOUT]');
      expect(out.trim().length).toBeGreaterThan(0);
    });

    it('非零退出码 → [COMMAND_ERROR] + 退出码（诚实化，不谎报成功）', async () => {
      const exec = makeExecutor();
      const out = await exec.execute('run_command', JSON.stringify({ command: FAIL_CMD }));
      expect(out).toContain('[COMMAND_ERROR]');
      expect(out).toContain('退出码: 3');
    });
  });

  describe('★ 原生 outcome（SCRIPT-2 B1 · 四态 status 断言）', () => {
    /**
     * 构造原生 outcome 捕获器：execute 第 4 参传入，按调用次序收集结构化结果。
     * （第 3 参 extensions 非 run_command 语义，传 undefined 占位。）
     */
    function makeSink(): { readonly list: readonly ToolOutcome[]; sink: (o: ToolOutcome) => void } {
      // 收集数组：断言 status 与 text 同源关系的唯一事实面
      const list: ToolOutcome[] = [];
      return { list, sink: (o) => list.push(o) };
    }

    it('① 成功 → status=ok，无原因；outcome.text 与返回值逐字同源', async () => {
      const exec = makeExecutor();
      const { list, sink } = makeSink();
      const out = await exec.execute(
        'run_command',
        JSON.stringify({ command: OK_CMD }),
        undefined,
        sink,
      );
      expect(list).toHaveLength(1);
      // 成功事实（exitCode 0）直接产 ok，不扫文本
      expect(list[0]!.status).toBe('ok');
      expect(list[0]!.blockedReason).toBeUndefined();
      expect(list[0]!.hasRealFailure).toBeUndefined();
      // 双轨同源：结构化面的 text 就是返回值本身，不存在两份文本
      expect(list[0]!.text).toBe(out);
    });

    it('② 非零退出 → status=failed（读退出码事实，不靠前缀）', { timeout: 20_000 }, async () => {
      const exec = makeExecutor();
      const { list, sink } = makeSink();
      const out = await exec.execute(
        'run_command',
        JSON.stringify({ command: FAIL_CMD }),
        undefined,
        sink,
      );
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
    });

    it('③ 超时 → status=failed（timedOut 事实；文本含 COMMAND_TIMEOUT 由双轨核对兜底）', async () => {
      const exec = makeExecutor();
      const { list, sink } = makeSink();
      // timeoutMs 800 经 resolveCommandTimeoutMs 钳到 1s 下限 ⇒ 约 1s 后超时
      const out = await exec.execute(
        'run_command',
        JSON.stringify({ command: SLEEP_CMD, timeoutMs: 800 }),
        undefined,
        sink,
      );
      expect(list[0]!.status).toBe('failed');
      expect(out).toContain('[COMMAND_TIMEOUT]');
    });

    it('④ 拒绝许可 → status=blocked + reason=permission_denied（双轨期仍被失败计数，已知分歧）', async () => {
      const exec = makeExecutor();
      const { list, sink } = makeSink();
      const out = await exec.execute(
        'run_command',
        JSON.stringify({ command: 'rm -rf /' }),
        undefined,
        sink,
      );
      expect(list[0]!.status).toBe('blocked');
      // blocked 不允许原因不明：构造器强制、断言锁死
      expect(list[0]!.blockedReason).toBe('permission_denied');
      expect(list[0]!.hasRealFailure).toBe(false);
      expect(list[0]!.text).toBe(out);
    });
  });

  describe('后台执行（§14）', () => {
    it('background=true → 立即返回 taskId（不等进程结束）', async () => {
      const exec = makeExecutor({ withBackground: true });
      const t0 = Date.now();
      const out = await exec.execute(
        'run_command',
        JSON.stringify({ command: SLEEP_CMD, background: true }),
      );
      expect(Date.now() - t0).toBeLessThan(5_000); // 未等 20s
      expect(out).toContain('[BACKGROUND_STARTED]');
      expect(out).toContain('bg-1');
    });

    it('未注入注册表 → 如实报 NOT_AVAILABLE（不假装能跑）', async () => {
      const exec = makeExecutor();
      const out = await exec.execute(
        'run_command',
        JSON.stringify({ command: OK_CMD, background: true }),
      );
      expect(out).toContain('[ERR:TOOL:NOT_AVAILABLE]');
    });
  });

  describe('kill_command（§14.1 免裁决链）', () => {
    // 收集数组：断言 status 与 text 同源关系的唯一事实面（同构 run_command describe）
    function makeSink(): { readonly list: ToolOutcome[]; sink: (o: ToolOutcome) => void } {
      const list: ToolOutcome[] = [];
      return { list, sink: (o) => list.push(o) };
    }

    it('不存在的 taskId → NOT_FOUND + status=failed（绝不静默成功）', async () => {
      const exec = makeExecutor({ withBackground: true });
      const { list, sink } = makeSink();
      const out = await exec.execute(
        'kill_command',
        JSON.stringify({ taskId: 'bg-999' }),
        undefined,
        sink,
      );
      expect(out).toContain('[ERR:TOOL:NOT_FOUND]');
      expect(list[0]!.status).toBe('failed');
      expect(list[0]!.text).toBe(out);
      // 后台任务注册表查不到 id = 集合查找失败（换 run_command 返回的真 id 可救）
      expect(list[0]!.errorCode).toBe('NOT_FOUND');
      expect(isRetryableToolError(list[0]!)).toBe(true);
    });

    it('终止运行中的任务 → [KILLED]，且**不谎报**执行失败/退出码', async () => {
      const exec = makeExecutor({ withBackground: true });
      await exec.execute('run_command', JSON.stringify({ command: SLEEP_CMD, background: true }));
      await sleep(500);
      const out = await exec.execute('kill_command', JSON.stringify({ taskId: 'bg-1' }));
      expect(out).toContain('[KILLED]');
      // 强杀没有退出码：贴 [COMMAND_ERROR]/退出码 -1 会让 LLM 以为命令自己挂了
      expect(out).not.toContain('[COMMAND_ERROR]');
      expect(out).not.toContain('退出码');
    });

    it('缺 taskId → ARGUMENT_ERROR（required 校验在参数层拦，措辞不与实现耦合）', async () => {
      const exec = makeExecutor({ withBackground: true });
      const err = await exec.execute('kill_command', JSON.stringify({})).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MemoraError);
      const e = err as MemoraError;
      expect(e.errorCode).toBe(ToolErrorCode.ARGUMENT_ERROR);
      // 细节里点名缺失参数，LLM 才知道该补什么
      expect(e.detail).toContain('taskId');
    });

    it('已终态任务 → [TASK_ALREADY_SETTLED] + 回传其结果 + status=ok（不报错，正当用法）', async () => {
      const exec = makeExecutor({ withBackground: true });
      const registry = lastRegistry!;
      // 事件驱动等待完成（固定 sleep 在全量并行负载下会 flaky——本机已踩）
      const settled = new Promise<void>((resolve) =>
        registry.setCompletionListener(() => resolve()),
      );
      await exec.execute('run_command', JSON.stringify({ command: OK_CMD, background: true }));
      await settled;
      const { list, sink } = makeSink();
      const out = await exec.execute(
        'kill_command',
        JSON.stringify({ taskId: 'bg-1' }),
        undefined,
        sink,
      );
      expect(out).toContain('[TASK_ALREADY_SETTLED]');
      expect(out).toContain('status=completed');
      // 成功终态：kill 回传 status=ok（与下方失败终态用例成对，锁「已终态」本身不等于失败）
      expect(list[0]!.status).toBe('ok');
      expect(list[0]!.text).toBe(out);
    });

    it('★ 已终态的**失败**任务 → kill 回传 status=ok（失败归完成点单点结算 · 双计修复）', async () => {
      const exec = makeExecutor({ withBackground: true });
      const registry = lastRegistry!;
      const settled = new Promise<void>((resolve) =>
        registry.setCompletionListener(() => resolve()),
      );
      await exec.execute('run_command', JSON.stringify({ command: FAIL_CMD, background: true }));
      await settled;
      const { list, sink } = makeSink();
      const out = await exec.execute(
        'kill_command',
        JSON.stringify({ taskId: 'bg-1' }),
        undefined,
        sink,
      );
      // 「已是终态」是控制流事实、「退出码非零」是执行结局事实，两者抢行首会让判据只看见前者
      // ⇒ 原写法（[TASK_ALREADY_SETTLED] 在行首、[COMMAND_ERROR] 在第二行）把失败判成成功。
      // 修法 = 改喂给判据的事实（结果体提到行首），不是改判据。
      // B5-d 口径升级：失败计数由完成点（B3 setBackgroundTasks 回调）单点结算，
      // kill 回传只是「取回输出快照」动作的成功 ⇒ status=ok，不再重复判 failed（双计修复）。
      expect(list[0]!.status).toBe('ok');
      expect(list[0]!.text).toBe(out);
      // 结局信息不因计数口径而丢失：两个事实都必须还在上下文里（给 LLM 看的文本诚实层）
      expect(out).toContain('[TASK_ALREADY_SETTLED]');
      expect(out).toContain('[COMMAND_ERROR]');
      // ⚠️ 引导语方向守卫：附注在结果**之后** ⇒ 必须用回指语（「其结果为」）。
      // 若有人图省事把「以下为其结果」也钉在附注上，它会指向上方 —— 对 LLM 是指代错乱的谎。
      // （成功路径的同一句话是**前置引导**，位置相反、语义也相反，故此处只断言失败路径。）
      expect(out).toContain('其结果为上述内容');
      expect(out).not.toContain('以下为其结果');
    });

    it('免裁决链：终止不经过命令确认闸（无需注入 handler 即成功）', async () => {
      const exec = makeExecutor({ withBackground: true });
      await exec.execute('run_command', JSON.stringify({ command: SLEEP_CMD, background: true }));
      await sleep(300);
      // SecurityGuard 未注入 confirmationHandler：若 kill 走裁决链必 fail-closed
      const out = await exec.execute('kill_command', JSON.stringify({ taskId: 'bg-1' }));
      expect(out).toContain('[KILLED]');
    });
  });

  describe('描述文案红线（§13.3）', () => {
    const defs = BUILTIN_TOOLS.filter((t) => t.name === 'run_command' || t.name === 'kill_command');

    it('两工具均已注册', () => {
      expect(defs).toHaveLength(2);
    });

    it('禁安全承诺词（已校验 / 已过滤 / 安全执行）', () => {
      for (const def of defs) {
        expect(def.description, def.name).not.toMatch(/已校验|已过滤|安全执行|保证安全/);
      }
    });

    it('禁 bypass 提示（不得诱导 LLM 建议用户关闭审批）', () => {
      for (const def of defs) {
        expect(def.description, def.name).not.toMatch(/关闭确认|可绕过|无需确认|跳过审批/);
      }
    });

    it('写明超时语义（超时即强杀并返回已捕获输出）', () => {
      const runDef = defs.find((d) => d.name === 'run_command')!;
      expect(runDef.description).toContain('强杀');
    });
  });
});

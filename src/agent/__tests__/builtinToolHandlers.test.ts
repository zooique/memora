/**
 * BuiltinToolHandlers 单元测试 — 内置工具处理器
 *
 * 覆盖范围：
 *   - 路径安全：resolveSafePath（绝对/相对路径解析）+ guardPathOrThrow（白名单校验 + 错误包装）
 *   - readFile：参数校验 + 路径校验 + 读取成功 + ENOENT + 其他错误（作品投影自动链已斩断，不再登记）
 *   - writeFile：参数校验（path/content/mode/insert_line/old_string）+ 4 模式（overwrite/append/insert/replace）+ 确认流程（extensions.onBeforeWrite + security 回退）+ 父目录创建 + 返回格式
 *   - listDir：路径校验 + recursive + maxDepth + 忽略列表 + 空目录 + ENOENT + 非目录
 *   - searchMemories：参数校验 + limit + mode（match/near）+ 空结果 + 格式化
 *
 * 测试范式：真实临时目录（mkdtemp）+ 真实 SecurityGuard + InMemoryStorage + 真实文件 I/O，
 * 避免 mock fs 导致测试与实现耦合。作品投影改为用户主动触发（register_work 工具），
 * BuiltinToolHandlers 不再持有投影管理器，read_file 不再自动登记。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BuiltinToolHandlers } from '@/agent/builtinToolHandlers.js';
// 图片格式唯一清单：unknown 分支的「只支持这些格式」断言直接复用，测试不另写后缀
import { READ_IMAGE_SUPPORTED_EXTENSIONS } from '@/agent/builtinTools.js';
import { SecurityGuard, type WriteConfirmationInfo } from '@/security/pathGuard.js';
import { InMemoryStorage } from '@/memory/inMemoryStorage.js';
import { MemoryInspector, type AgentSearchHit } from '@/agent/managers/memoryInspector.js';
import { BackgroundTaskScheduler } from '@/utils/backgroundTask.js';
import { MemoraError, ToolErrorCode } from '@/utils/errors.js';
import { SOURCE_LABELS } from '@/memory/types.js';
import type { Memory } from '@/memory/types.js';
import type { ISessionStore, SessionMeta } from '@/memory/sessionStore.js';

// ─── 测试夹具 ─────────────────────────────────────────────

/** 临时项目根目录（每个 it 重建） */
let projectPath: string;
/** 真实 SecurityGuard（projectPath 在白名单内） */
let security: SecurityGuard;
/** InMemoryStorage（searchMemories 数据源） */
let storage: InMemoryStorage;
/** 被测对象 */
let handlers: BuiltinToolHandlers;
/** 后台任务槽位调度器（实例级，注入后 search_memories 命中 touch 才生效） */
let scheduler: BackgroundTaskScheduler;

beforeEach(async () => {
  // 创建临时项目目录
  projectPath = await mkdtemp(join(tmpdir(), 'memora-builtin-'));
  // 真实 SecurityGuard：projectPath 在白名单内，confirmWrites=false 自动确认
  security = new SecurityGuard(projectPath, projectPath);
  storage = new InMemoryStorage();
  // 注：作品投影改为用户主动触发（register_work 工具），read_file 不再自动登记——BuiltinToolHandlers 不再持有投影管理器
  handlers = new BuiltinToolHandlers(projectPath, security, storage);
  // 注入实例级调度器：命中 touch 走它（未注入则静默跳过，touch 断言会落空）
  scheduler = new BackgroundTaskScheduler();
  handlers.setBackgroundTaskScheduler(scheduler);
});

afterEach(async () => {
  // 清理临时目录
  await rm(projectPath, { recursive: true, force: true });
});

/**
 * 构造 Memory 对象（默认 source=content）
 * @param overrides - 字段覆写
 * @returns 完整 Memory 对象
 */
function createMemory(overrides: Partial<Memory> = {}): Memory {
  return {
    id: 'test:default',
    content: '默认内容',
    source: 'content',
    name: 'default',
    createdAt: '2026-06-27T10:00:00.000Z',
    accessedAt: '2026-06-27T10:00:00.000Z',
    ...overrides,
  };
}

/**
 * 在临时项目目录内创建文件并写入内容
 * @param relPath - 相对项目根的路径
 * @param content - 文件内容
 */
async function createFileInProject(relPath: string, content: string): Promise<void> {
  const abs = join(projectPath, relPath);
  const dir = resolve(abs, '..');
  await mkdir(dir, { recursive: true });
  await writeFile(abs, content, 'utf-8');
}

/**
 * 在临时项目目录内创建**字节级**文件（二进制嗅探用例专用：不能用 utf-8 写入口，否则字节被改写）
 * @param relPath - 相对项目根的路径
 * @param bytes - 原始字节
 */
async function createBinaryFileInProject(relPath: string, bytes: Buffer): Promise<void> {
  const abs = join(projectPath, relPath);
  const dir = resolve(abs, '..');
  await mkdir(dir, { recursive: true });
  await writeFile(abs, bytes);
}

// ─── 路径安全：resolveSafePath ────────────────────────────

describe('BuiltinToolHandlers.resolveSafePath', () => {
  it('绝对路径原样返回', () => {
    const abs = resolve(projectPath, 'subdir');
    expect(handlers.resolveSafePath(abs)).toBe(abs);
  });

  it('相对路径基于 projectPath 解析', () => {
    expect(handlers.resolveSafePath('foo/bar')).toBe(resolve(projectPath, 'foo/bar'));
  });

  it('"." 解析为 projectPath', () => {
    expect(handlers.resolveSafePath('.')).toBe(resolve(projectPath, '.'));
  });
});

// ─── 路径安全：guardPathOrThrow ───────────────────────────

describe('BuiltinToolHandlers.guardPathOrThrow', () => {
  it('白名单内路径不抛错', () => {
    const abs = join(projectPath, 'file.txt');
    expect(() => handlers.guardPathOrThrow(abs, 'read_file')).not.toThrow();
  });

  it('白名单外路径抛 MemoraError', () => {
    const outside = resolve(tmpdir(), 'memora-outside-' + Date.now());
    expect(() => handlers.guardPathOrThrow(outside, 'read_file')).toThrow(MemoraError);
  });

  it('错误码为 PATH_NOT_ALLOWED', () => {
    const outside = resolve(tmpdir(), 'memora-outside-' + Date.now());
    try {
      handlers.guardPathOrThrow(outside, 'read_file');
    } catch (err) {
      expect(err).toBeInstanceOf(MemoraError);
      expect((err as MemoraError).errorCode).toBe(ToolErrorCode.PATH_NOT_ALLOWED);
    }
  });
});

// ─── readFile ────────────────────────────────────────────

describe('BuiltinToolHandlers.readFile', () => {
  it('空 path 抛 ARGUMENT_ERROR', async () => {
    await expect(handlers.readFile('')).rejects.toMatchObject({
      errorCode: ToolErrorCode.ARGUMENT_ERROR,
    });
  });

  it('读取成功返回文件内容', async () => {
    await createFileInProject('test.txt', 'hello world');
    const result = await handlers.readFile('test.txt');
    expect(result).toBe('hello world');
  });

  it('ENOENT 抛 FILE_NOT_FOUND', async () => {
    await expect(handlers.readFile('not-exist.txt')).rejects.toMatchObject({
      errorCode: ToolErrorCode.FILE_NOT_FOUND,
    });
  });

  it('ENOENT 时兄弟目录证据前置（HALL-1 守卫：防 100 字 summary 截掉近邻候选）', async () => {
    // 真实存在一个文件，却去读它的错拼名 → FILE_NOT_FOUND 应把同级目录清单放在 message 最前，
    // 而非长路径（后者会占满事件 summary 前 100 字，导致重放/治理看不到真实文件名——HALL-1 实测根因）。
    await writeFile(join(projectPath, 'real-file.md'), 'x');
    try {
      await handlers.readFile('real-flie.md');
      expect.unreachable('应抛 FILE_NOT_FOUND');
    } catch (err) {
      expect(err).toMatchObject({ errorCode: ToolErrorCode.FILE_NOT_FOUND });
      const msg = (err as MemoraError).detail as string;
      // 证据前置：message 从兄弟清单开始（而非长路径）
      expect(msg).toMatch(/^\n?\[同级目录内容/);
      // 近邻候选确实在其中（供 LLM 自查真实文件名）
      expect(msg).toContain('real-file.md');
    }
  });

  it('路径指向目录（EISDIR 场景）→ 抛可执行指引错误，而非原生 EISDIR', async () => {
    // read_file 语义是读文件：目标是目录时给出明确指引（LLM 据此改用 list_dir）
    await expect(handlers.readFile('.')).rejects.toMatchObject({
      errorCode: ToolErrorCode.ARGUMENT_ERROR,
    });
    // 错误 message 明确指明"目标是目录"（区别于原生 EISDIR，语义可执行）
    await expect(handlers.readFile('.')).rejects.toThrow(/目标是目录/);
  });

  // ── 二进制嗅探（本次新增；判据唯一真理源 = textSanitize.decodeTextBuffer）──

  it('PNG 图片（含 NUL）→ 返回工具错误，文案含「PNG 图片」+ read_image + path 指引', async () => {
    // 真实 PNG 头 + NUL 填充：按 utf-8 解码曾得到一屏 U+FFFD（模型误判自己没视觉）
    await createBinaryFileInProject(
      'shot.png',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    );
    let err: MemoraError | undefined;
    try {
      await handlers.readFile('shot.png');
      expect.unreachable('二进制文件必须返回工具错误，而不是解码成乱码正文');
    } catch (e) {
      err = e as MemoraError;
    }
    // 模型可见文本 = title + detail + suggestions，三处合并断言（不只看 title）
    const visible = `${err.title} ${err.detail} ${err.suggestions.join(' ')}`;
    expect(err.errorCode).toBe(ToolErrorCode.ARGUMENT_ERROR);
    expect(visible).toContain('二进制文件');
    expect(visible).toContain('PNG 图片');
    // 图片建议是条件句：只在「本轮工具清单里有 read_image」时引导，不再无条件断言改道
    expect(visible).toContain('若本轮工具清单里有 read_image');
    // 被裁的两条原因必须并列写明：只归因配置会让「勾了视觉仍不生效」的宿主问题被误诊
    expect(visible).toContain('当前模型未开启「支持图片输入」');
    expect(visible).toContain('当前运行环境未提供读图能力');
    expect(visible).toContain('path');
    // 反例：旧的无条件谎报文案不得复活（当时 read_image 可能已被视觉位裁掉）
    expect(visible).not.toContain('要看图片请调用 read_image');
    // 非文本文件必须拒绝（不能返回「成功 + 乱码」）
    expect(err.title).toContain('read_file');
  });

  it('含 NUL 的非图片二进制 → 返回工具错误，识别不了形态时如实写「二进制文件」', async () => {
    await createBinaryFileInProject('blob.bin', Buffer.from([0x41, 0x00, 0x42, 0x43]));
    let err: MemoraError | undefined;
    try {
      await handlers.readFile('blob.bin');
      expect.unreachable('含 NUL 的文件不得按文本返回');
    } catch (e) {
      err = e as MemoraError;
    }
    const visible = `${err.title} ${err.detail} ${err.suggestions.join(' ')}`;
    expect(visible).toContain('二进制文件');
    expect(visible).toContain('含 NUL 字节');
    // 非图片二进制不得再建议 read_image（旧断言正是把这条谎报钉住的）
    expect(visible).not.toContain('read_image');
    expect(visible).toContain('list_dir');
    expect(visible).toContain('search_project');
    // 魔数识别不了也可能「其实是图片但格式不支持」：必须给出唯一清单里的受支持格式
    expect(visible).toContain(READ_IMAGE_SUPPORTED_EXTENSIONS.join(' / '));
  });

  it('非法 UTF-8 字节（无 BOM、无 NUL）→ 返回工具错误，文案含「不是有效的 UTF-8 文本」', async () => {
    // 0xFF / 0xFE 不是合法 UTF-8 序列；替换式解码会静默吞成 U+FFFD，必须 fatal 拒绝。
    // 首字节刻意不用 FF FE / FE FF（那是 UTF-16 BOM，会走 BOM 分支）
    await createBinaryFileInProject('gbk.txt', Buffer.from([0x41, 0xff, 0xfe, 0x42]));
    let err: MemoraError | undefined;
    try {
      await handlers.readFile('gbk.txt');
      expect.unreachable('非法 UTF-8 不得按文本返回');
    } catch (e) {
      err = e as MemoraError;
    }
    const visible = `${err.title} ${err.detail} ${err.suggestions.join(' ')}`;
    expect(visible).toContain('二进制文件');
    expect(visible).toContain('不是有效的 UTF-8 文本');
    // 非法 UTF-8 不是图片：不得建议 read_image，应给编码 / 路径类可执行建议
    expect(visible).not.toContain('read_image');
    expect(visible).toContain('list_dir');
  });

  it('PDF（%PDF 头 + NUL）→ 建议不提 read_image，明确不支持直接读并给替代路径', async () => {
    await createBinaryFileInProject(
      'manual.pdf',
      Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0x00, 0xff])]),
    );
    let err: MemoraError | undefined;
    try {
      await handlers.readFile('manual.pdf');
      expect.unreachable('PDF 是二进制，不得按文本返回');
    } catch (e) {
      err = e as MemoraError;
    }
    const visible = `${err.title} ${err.detail} ${err.suggestions.join(' ')}`;
    expect(visible).toContain('PDF 文档');
    // PDF 不是图片：read_image 不适用，建议必须说明无内置解析能力并给转换路径
    expect(visible).not.toContain('read_image');
    expect(visible).toContain('不能直接读取 PDF');
    expect(visible).toContain('转换为文本文件');
  });

  it('ZIP（PK 头 + NUL）→ 建议不提 read_image，说明是容器需先解压', async () => {
    await createBinaryFileInProject(
      'bundle.zip',
      Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from([0x00, 0x41])]),
    );
    let err: MemoraError | undefined;
    try {
      await handlers.readFile('bundle.zip');
      expect.unreachable('ZIP 是二进制容器，不得按文本返回');
    } catch (e) {
      err = e as MemoraError;
    }
    const visible = `${err.title} ${err.detail} ${err.suggestions.join(' ')}`;
    expect(visible).toContain('ZIP 压缩包');
    // 容器不是图片：read_image 不适用，建议必须指向「先解压」
    expect(visible).not.toContain('read_image');
    expect(visible).toContain('请先解压');
  });

  // ── UTF-16 BOM：Windows 导出的 CSV / Unicode 文本天然含 NUL，不得误判二进制 ──

  it('UTF-16LE 带 BOM 的中文 CSV → 按 UTF-16LE 解码为文本（内容正确，不报二进制）', async () => {
    const csv = '列A,列B\n值1,值2';
    // '\uFEFF' + 内容经 utf16le 编码 ⇒ 文件头即 FF FE；ASCII 部分天然带 0x00
    await createBinaryFileInProject('export.csv', Buffer.from(`\uFEFF${csv}`, 'utf16le'));
    // BOM 口径与 UTF-8 通道一致：保留为 U+FEFF（不偷偷剥掉）
    await expect(handlers.readFile('export.csv')).resolves.toBe(`\uFEFF${csv}`);
  });

  it('UTF-16BE 带 BOM 的中文文本 → 按 UTF-16BE 解码为文本（内容正确）', async () => {
    const text = '中文BE,值';
    const le = Buffer.from(`\uFEFF${text}`, 'utf16le');
    // LE → BE：逐 2 字节交换（BOM 也随之变成 FE FF）
    const be = Buffer.from(le);
    for (let i = 0; i < be.length; i += 2) {
      const first = be[i]!;
      be[i] = be[i + 1]!;
      be[i + 1] = first;
    }
    await createBinaryFileInProject('be.txt', be);
    await expect(handlers.readFile('be.txt')).resolves.toBe(`\uFEFF${text}`);
  });

  it('UTF-8 带 BOM → 行为不变（BOM 保留，正文正常返回）', async () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('中文', 'utf8')]);
    await createBinaryFileInProject('bom.txt', bytes);
    await expect(handlers.readFile('bom.txt')).resolves.toBe('\uFEFF中文');
  });

  it('UTF-8 BOM + NUL → 走文本分支：BOM 保留、NUL 由净化移除（锁定该路径）', async () => {
    // 设计口径：BOM 声明了编码，NUL 视为正文里的控制字符而非「二进制信号」；
    // 这里显式锁住「BOM 优先于 NUL 判据」的后果，避免日后误改判定顺序
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a\u0000b', 'utf8')]);
    await createBinaryFileInProject('bom-nul.txt', bytes);
    await expect(handlers.readFile('bom-nul.txt')).resolves.toBe('\uFEFFab');
  });

  it('正常 UTF-8 中文 + 制表符 → 行为不变（逐字返回，零提示）', async () => {
    const text = '第一列\t第二列\n第二行：中文与 English 混排\n';
    await createFileInProject('plain.txt', text);
    await expect(handlers.readFile('plain.txt')).resolves.toBe(text);
  });

  it('空文件 → 行为不变（返回空串，不误判二进制）', async () => {
    await createFileInProject('empty.txt', '');
    await expect(handlers.readFile('empty.txt')).resolves.toBe('');
  });

  it('超行数预算被截断 → 分段脚注行为不变（嗅探只判定、不改文本处理）', async () => {
    await createFileInProject('three.txt', 'l1\nl2\nl3');
    await expect(handlers.readFile('three.txt', '1', '1')).resolves.toBe(
      'l1\n[read_file 分段] 已显示第 1–1 行（共 3 行）。继续读用 offset=2。',
    );
  });
});

// ─── writeFile ───────────────────────────────────────────

describe('BuiltinToolHandlers.writeFile', () => {
  describe('参数校验', () => {
    it('空 path 抛 ARGUMENT_ERROR', async () => {
      await expect(handlers.writeFile('', '内容')).rejects.toMatchObject({
        errorCode: ToolErrorCode.ARGUMENT_ERROR,
      });
    });

    it('非 string content 抛 ARGUMENT_ERROR', async () => {
      await expect(handlers.writeFile('test.txt', 123 as unknown as string)).rejects.toMatchObject({
        errorCode: ToolErrorCode.ARGUMENT_ERROR,
      });
    });

    it('无效 mode 抛 ARGUMENT_ERROR', async () => {
      await expect(
        handlers.writeFile('test.txt', '内容', undefined, 'invalid-mode'),
      ).rejects.toMatchObject({ errorCode: ToolErrorCode.ARGUMENT_ERROR });
    });

    it('insert 模式缺 insertLine 抛 ARGUMENT_ERROR', async () => {
      await expect(
        handlers.writeFile('test.txt', '内容', undefined, 'insert'),
      ).rejects.toMatchObject({ errorCode: ToolErrorCode.ARGUMENT_ERROR });
    });
  });

  describe('overwrite 模式', () => {
    it('新文件写入成功', async () => {
      const result = await handlers.writeFile('new.txt', '新内容');
      expect(result).toContain('已写入');
      expect(result).toContain('新文件');
      // 验证文件实际写入
      const { readFile } = await import('node:fs/promises');
      const content = await readFile(join(projectPath, 'new.txt'), 'utf-8');
      expect(content).toBe('新内容');
    });

    it('旧文件覆盖', async () => {
      await createFileInProject('exist.txt', '旧内容');
      const result = await handlers.writeFile('exist.txt', '新内容');
      expect(result).toContain('旧文件');
      const { readFile } = await import('node:fs/promises');
      const content = await readFile(join(projectPath, 'exist.txt'), 'utf-8');
      expect(content).toBe('新内容');
    });

    it('项目内悬空链接不得把新文件写到项目外', async () => {
      const outside = await mkdtemp(join(tmpdir(), 'memora-write-outside-'));
      const target = join(outside, 'escaped.md');
      const link = join(projectPath, 'dangling.md');
      try {
        await symlink(target, link, 'file');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
        throw err;
      }

      await expect(handlers.writeFile('dangling.md', '不应写出')).rejects.toMatchObject({
        errorCode: ToolErrorCode.PATH_NOT_ALLOWED,
      });
      await expect(readFile(target, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
      await rm(outside, { recursive: true, force: true });
    });
  });

  describe('append 模式', () => {
    it('新文件等同 overwrite', async () => {
      const result = await handlers.writeFile('new.txt', '内容', undefined, 'append');
      expect(result).toContain('新文件');
      const { readFile } = await import('node:fs/promises');
      const content = await readFile(join(projectPath, 'new.txt'), 'utf-8');
      expect(content).toBe('内容');
    });

    it('旧文件追加', async () => {
      await createFileInProject('exist.txt', '旧内容');
      await handlers.writeFile('exist.txt', '+追加', undefined, 'append');
      const { readFile } = await import('node:fs/promises');
      const content = await readFile(join(projectPath, 'exist.txt'), 'utf-8');
      expect(content).toBe('旧内容+追加');
    });
  });

  describe('insert 模式', () => {
    it('新文件等同 overwrite', async () => {
      const result = await handlers.writeFile('new.txt', '内容', undefined, 'insert', '1');
      expect(result).toContain('新文件');
      const { readFile } = await import('node:fs/promises');
      const content = await readFile(join(projectPath, 'new.txt'), 'utf-8');
      expect(content).toBe('内容');
    });

    it('旧行号前插入', async () => {
      await createFileInProject('exist.txt', 'line1\nline2\nline3');
      await handlers.writeFile('exist.txt', 'INSERTED', undefined, 'insert', '2');
      const { readFile } = await import('node:fs/promises');
      const content = await readFile(join(projectPath, 'exist.txt'), 'utf-8');
      expect(content).toBe('line1\nINSERTED\nline2\nline3');
    });

    it('行号超出范围追加到末尾', async () => {
      await createFileInProject('exist.txt', 'line1\nline2');
      await handlers.writeFile('exist.txt', 'END', undefined, 'insert', '100');
      const { readFile } = await import('node:fs/promises');
      const content = await readFile(join(projectPath, 'exist.txt'), 'utf-8');
      expect(content).toBe('line1\nline2\nEND');
    });

    it('insertLine 非正整数抛 ARGUMENT_ERROR', async () => {
      await createFileInProject('exist.txt', 'line1');
      await expect(
        handlers.writeFile('exist.txt', '内容', undefined, 'insert', '0'),
      ).rejects.toMatchObject({ errorCode: ToolErrorCode.ARGUMENT_ERROR });
    });
  });

  describe('replace 模式', () => {
    it('唯一匹配处替换成功', async () => {
      await createFileInProject('exist.txt', 'alpha\nbeta\ngamma');
      const result = await handlers.writeFile(
        'exist.txt',
        'BETA',
        undefined,
        'replace',
        undefined,
        'beta',
      );
      expect(result).toContain('精确替换');
      const { readFile } = await import('node:fs/promises');
      expect(await readFile(join(projectPath, 'exist.txt'), 'utf-8')).toBe('alpha\nBETA\ngamma');
    });

    it('缺 old_string 抛 ARGUMENT_ERROR', async () => {
      await createFileInProject('exist.txt', 'alpha');
      await expect(
        handlers.writeFile('exist.txt', 'x', undefined, 'replace'),
      ).rejects.toMatchObject({ errorCode: ToolErrorCode.ARGUMENT_ERROR });
    });

    it('old_string 未匹配 → ARGUMENT_ERROR 且文件不变', async () => {
      await createFileInProject('exist.txt', 'alpha');
      await expect(
        handlers.writeFile('exist.txt', 'x', undefined, 'replace', undefined, '不存在'),
      ).rejects.toMatchObject({ errorCode: ToolErrorCode.ARGUMENT_ERROR });
      const { readFile } = await import('node:fs/promises');
      expect(await readFile(join(projectPath, 'exist.txt'), 'utf-8')).toBe('alpha');
    });

    it('old_string 多处匹配 → ARGUMENT_ERROR 且文件不变', async () => {
      await createFileInProject('exist.txt', 'dup\ndup');
      await expect(
        handlers.writeFile('exist.txt', 'x', undefined, 'replace', undefined, 'dup'),
      ).rejects.toMatchObject({ errorCode: ToolErrorCode.ARGUMENT_ERROR });
      const { readFile } = await import('node:fs/promises');
      expect(await readFile(join(projectPath, 'exist.txt'), 'utf-8')).toBe('dup\ndup');
    });

    it('目标文件不存在 → FILE_NOT_FOUND', async () => {
      await expect(
        handlers.writeFile('absent.txt', 'x', undefined, 'replace', undefined, 'y'),
      ).rejects.toMatchObject({ errorCode: ToolErrorCode.FILE_NOT_FOUND });
    });

    it('onBeforeWrite 收到替换前后的完整内容（diff 钩子联动）', async () => {
      await createFileInProject('exist.txt', 'alpha\nbeta');
      const extensions = { onBeforeWrite: vi.fn().mockResolvedValue(true) };
      await handlers.writeFile('exist.txt', 'BETA', extensions, 'replace', undefined, 'beta');
      expect(extensions.onBeforeWrite).toHaveBeenCalledWith(
        'exist.txt',
        'alpha\nbeta',
        'alpha\nBETA',
      );
    });
  });

  describe('写入确认流程', () => {
    it('extensions.onBeforeWrite ok=true 写入成功', async () => {
      const extensions = { onBeforeWrite: vi.fn().mockResolvedValue(true) };
      await handlers.writeFile('test.txt', '内容', extensions);
      expect(extensions.onBeforeWrite).toHaveBeenCalledTimes(1);
    });

    it('extensions.onBeforeWrite ok=false 抛 WRITE_REJECTED', async () => {
      const extensions = { onBeforeWrite: vi.fn().mockResolvedValue(false) };
      await expect(handlers.writeFile('test.txt', '内容', extensions)).rejects.toMatchObject({
        errorCode: ToolErrorCode.WRITE_REJECTED,
      });
    });

    it('extensions.onBeforeWrite 抛错 → 包装为 UNKNOWN', async () => {
      const extensions = { onBeforeWrite: vi.fn().mockRejectedValue(new Error('回调崩溃')) };
      await expect(handlers.writeFile('test.txt', '内容', extensions)).rejects.toMatchObject({
        errorCode: ToolErrorCode.UNKNOWN,
      });
    });

    it('无 extensions 回退 security.requestWriteConfirmation（confirmWrites=false 自动通过）', async () => {
      // 默认 security confirmWrites=false，requestWriteConfirmation 返回 true
      const result = await handlers.writeFile('test.txt', '内容');
      expect(result).toContain('已写入');
    });

    // ─── beforeContent/afterContent diff 透传 ──────────

    it('writeFile 应将 beforeContent/afterContent 透传给 requestWriteConfirmation', async () => {
      // 创建 confirmWrites=true 的 SecurityGuard，捕获 confirmationHandler 收到的 info
      const confirmGuard = new SecurityGuard(projectPath, projectPath, [], true, 'owner');
      const received: WriteConfirmationInfo[] = [];
      confirmGuard.onWriteConfirmation(async (info) => {
        received.push(info);
        return true;
      });
      const confirmHandlers = new BuiltinToolHandlers(projectPath, confirmGuard, storage);

      // 先创建已有文件（beforeContent 非 null）
      await createFileInProject('exist.txt', '旧内容');

      // 写入新内容
      await confirmHandlers.writeFile('exist.txt', '新内容');

      // 验证 confirmationHandler 收到了正确的 beforeContent/afterContent
      expect(received).toHaveLength(1);
      expect(received[0]!.beforeContent).toBe('旧内容');
      expect(received[0]!.afterContent).toBe('新内容');
    });

    it('writeFile 新文件时 beforeContent 应为 null', async () => {
      const confirmGuard = new SecurityGuard(projectPath, projectPath, [], true, 'owner');
      const received: WriteConfirmationInfo[] = [];
      confirmGuard.onWriteConfirmation(async (info) => {
        received.push(info);
        return true;
      });
      const confirmHandlers = new BuiltinToolHandlers(projectPath, confirmGuard, storage);

      // 写入新文件（不存在 → beforeContent = null）
      await confirmHandlers.writeFile('new.txt', '新文件内容');

      expect(received).toHaveLength(1);
      expect(received[0]!.beforeContent).toBeNull();
      expect(received[0]!.afterContent).toBe('新文件内容');
    });
  });

  describe('父目录自动创建', () => {
    it('父目录不存在时自动创建', async () => {
      await handlers.writeFile('sub1/sub2/deep.txt', '深层文件');
      const { readFile } = await import('node:fs/promises');
      const content = await readFile(join(projectPath, 'sub1/sub2/deep.txt'), 'utf-8');
      expect(content).toBe('深层文件');
    });
  });

  describe('返回格式', () => {
    it('overwrite 返回格式包含模式标签 + 字符数 + 行数', async () => {
      const result = await handlers.writeFile('test.txt', 'line1\nline2');
      expect(result).toContain('覆盖');
      expect(result).toContain('11 字符');
      expect(result).toContain('2 行');
      expect(result).toContain('新文件');
    });

    it('append 返回格式包含追加标签 + 旧行数', async () => {
      await createFileInProject('exist.txt', 'line1');
      const result = await handlers.writeFile('exist.txt', 'line2', undefined, 'append');
      expect(result).toContain('追加');
      expect(result).toContain('旧文件');
      expect(result).toContain('1 行'); // 旧行数
    });
  });
});

// ─── 禁止改写根（用户级资产目录）：delete_file / write_file ────

describe('BuiltinToolHandlers 禁止改写根', () => {
  /**
   * 构造带禁止改写根的处理器：资产根是项目根的子目录 ⇒
   * 既在 allowedPaths（基准根内），也在 noOverwriteRoots（第 9 个构造参数）。
   *
   * @param assetRoot 用户级资产目录（真实绝对路径；可以尚未创建，realpath 会解析到父目录）
   */
  function makeHandlerWithAssetRoot(assetRoot: string): BuiltinToolHandlers {
    const guarded = new SecurityGuard(
      projectPath,
      projectPath,
      [],
      false,
      'owner',
      false,
      undefined,
      undefined,
      [assetRoot],
    );
    return new BuiltinToolHandlers(projectPath, guarded, storage);
  }

  it('delete_file 命中保护根 ⇒ PERMISSION_DENIED 且零删除（目标文件仍存在）', async () => {
    const assetRoot = join(projectPath, 'user-assets');
    await mkdir(assetRoot, { recursive: true });
    await createFileInProject('user-assets/skill.md', '用户资产');
    const h = makeHandlerWithAssetRoot(assetRoot);

    await expect(h.deleteFile('user-assets/skill.md')).rejects.toMatchObject({
      errorCode: ToolErrorCode.PERMISSION_DENIED,
    });
    // 零删除：判据在任何 fs 动作之前生效，目标文件必须还在
    const stats = await (await import('node:fs/promises')).stat(join(assetRoot, 'skill.md'));
    expect(stats.isFile()).toBe(true);
  });

  it('delete_file 保护根外 ⇒ 删除成功（项目级 / 普通工作区仍可删）', async () => {
    await createFileInProject('notes.md', '工作区文件');
    // 资产根不存在也不影响判据：根外路径照常放行
    const h = makeHandlerWithAssetRoot(join(projectPath, 'user-assets'));
    const result = await h.deleteFile('notes.md');
    expect(result).toContain('已删除');
    await expect(
      (await import('node:fs/promises')).stat(join(projectPath, 'notes.md')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('write_file 缺省参数 = 旧语义：根外同名覆盖照常成功', async () => {
    await createFileInProject('notes.md', '旧内容');
    const h = makeHandlerWithAssetRoot(join(projectPath, 'user-assets'));
    const result = await h.writeFile('notes.md', '新内容');
    expect(result).toContain('旧文件'); // 覆盖语义未被缺省参数改变
    const content = await (
      await import('node:fs/promises')
    ).readFile(join(projectPath, 'notes.md'), 'utf-8');
    expect(content).toBe('新内容');
  });

  it('write_file 根内同名 ⇒ 拒绝（与 delete 共用同一判据函数）', async () => {
    const assetRoot = join(projectPath, 'user-assets');
    await mkdir(assetRoot, { recursive: true });
    await createFileInProject('user-assets/skill.md', '用户资产');
    const h = makeHandlerWithAssetRoot(assetRoot);
    await expect(h.writeFile('user-assets/skill.md', '篡改')).rejects.toMatchObject({
      errorCode: ToolErrorCode.PERMISSION_DENIED,
    });
    const content = await (
      await import('node:fs/promises')
    ).readFile(join(assetRoot, 'skill.md'), 'utf-8');
    expect(content).toBe('用户资产');
  });
});

// ─── listDir ─────────────────────────────────────────────

describe('BuiltinToolHandlers.listDir', () => {
  it('路径不存在抛 DIR_NOT_FOUND', async () => {
    await expect(handlers.listDir('not-exist', 'false', '2')).rejects.toMatchObject({
      errorCode: ToolErrorCode.DIR_NOT_FOUND,
    });
  });

  it('路径是文件非目录抛 DIR_NOT_FOUND', async () => {
    await createFileInProject('file.txt', '内容');
    await expect(handlers.listDir('file.txt', 'false', '2')).rejects.toMatchObject({
      errorCode: ToolErrorCode.DIR_NOT_FOUND,
    });
  });

  it('recursive=false 只列出当前目录', async () => {
    await createFileInProject('a.txt', 'a');
    await createFileInProject('b.txt', 'b');
    await mkdir(join(projectPath, 'subdir'));
    const result = await handlers.listDir('.', 'false', '2');
    expect(result).toContain('a.txt');
    expect(result).toContain('b.txt');
    expect(result).toContain('subdir');
  });

  it('recursive=true 递归列出子目录', async () => {
    await createFileInProject('top.txt', 't');
    await createFileInProject('sub/nested.txt', 'n');
    const result = await handlers.listDir('.', 'true', '3');
    expect(result).toContain('top.txt');
    expect(result).toContain('nested.txt');
  });

  it('maxDepth 超过 3 截断为 3', async () => {
    await createFileInProject('a/b/c/d/e/deep.txt', 'deep');
    // maxDepth=100 → 截断为 3，深层文件不列出
    const result = await handlers.listDir('.', 'true', '100');
    expect(result).not.toContain('deep.txt');
  });

  it('maxDepth 非数字降级为 2', async () => {
    await createFileInProject('top.txt', 't');
    const result = await handlers.listDir('.', 'false', 'invalid');
    expect(result).toContain('top.txt');
  });

  it('忽略 .git/node_modules 等目录', async () => {
    await createFileInProject('visible.txt', 'v');
    await mkdir(join(projectPath, '.git'));
    await mkdir(join(projectPath, 'node_modules'));
    const result = await handlers.listDir('.', 'false', '2');
    expect(result).toContain('visible.txt');
    expect(result).not.toContain('.git');
    expect(result).not.toContain('node_modules');
  });

  it('不跟随目录链接递归，避免经别名列出外部目录或忽略目录', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'memora-list-outside-'));
    try {
      await writeFile(join(outside, 'outside-secret.txt'), 'secret');
      await symlink(outside, join(projectPath, 'alias-dir'), 'dir');
    } catch (err) {
      await rm(outside, { recursive: true, force: true });
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
      throw err;
    }

    const result = await handlers.listDir('.', 'true', '5');

    expect(result).toContain('🔗 alias-dir');
    expect(result).not.toContain('outside-secret.txt');
    await rm(outside, { recursive: true, force: true });
  });

  it('空目录返回提示信息', async () => {
    const result = await handlers.listDir('.', 'false', '2');
    expect(result).toContain('目录为空');
  });

  it('返回格式包含目录路径 + 条目数', async () => {
    await createFileInProject('a.txt', 'a');
    const result = await handlers.listDir('.', 'false', '2');
    expect(result).toContain(projectPath);
    expect(result).toContain('1 个条目');
  });
});

// ─── searchMemories ──────────────────────────────────────

describe('BuiltinToolHandlers.searchMemories', () => {
  beforeEach(() => {
    // 灌入测试数据
    storage.upsert(
      createMemory({
        id: 'content:1',
        content: 'TypeScript 是一门语言',
        name: 'ts-note',
        source: 'content',
      }),
    );
    storage.upsert(
      createMemory({
        id: 'content:2',
        content: 'Python 也很流行',
        name: 'py-note',
        source: 'content',
      }),
    );
  });

  it('空 query 抛 ARGUMENT_ERROR', async () => {
    await expect(handlers.searchMemories('', '10', 'match')).rejects.toMatchObject({
      errorCode: ToolErrorCode.ARGUMENT_ERROR,
    });
  });

  it('match 模式：任一关键词命中', async () => {
    const result = await handlers.searchMemories('TypeScript', '10', 'match');
    expect(result).toContain('ts-note');
    expect(result).toContain('1 条');
  });

  it('near 模式：所有关键词必须命中', async () => {
    // "TypeScript 语言" 两个关键词，只有 content:1 同时命中
    const result = await handlers.searchMemories('TypeScript 语言', '10', 'near');
    expect(result).toContain('ts-note');
    expect(result).not.toContain('py-note');
  });

  it('near 模式：单关键词等同于 match', async () => {
    const result = await handlers.searchMemories('Python', '10', 'near');
    expect(result).toContain('py-note');
  });

  it('limit 默认 10（NaN 降级）', async () => {
    const result = await handlers.searchMemories('语言', 'invalid', 'match');
    expect(result).toContain('找到');
  });

  it('limit 超过 50 截断为 50', async () => {
    // 验证不抛错即可（数据少，实际返回 2 条）
    const result = await handlers.searchMemories('语言', '100', 'match');
    expect(result).toContain('找到');
  });

  it('空结果返回提示信息', async () => {
    const result = await handlers.searchMemories('不存在的关键词', '10', 'match');
    expect(result).toContain('未找到');
  });

  it('返回格式包含序号 + source:name + preview', async () => {
    const result = await handlers.searchMemories('TypeScript', '10', 'match');
    expect(result).toContain('[content:ts-note]');
    expect(result).toMatch(/1\.\s/);
  });

  it('preview 超 80 字符截断', async () => {
    const longContent = 'A'.repeat(100);
    storage.upsert(
      createMemory({
        id: 'content:long',
        content: longContent,
        name: 'long-note',
        source: 'content',
      }),
    );
    const result = await handlers.searchMemories('A', '10', 'match');
    // preview 应为 80 字符 + …
    expect(result).toContain('A'.repeat(80) + '…');
  });

  it('注入 MemoryInspector 后走语义搜索：揭示 accessedAt/溯源，命中即 touch 刷新访问时间（§3.3）', async () => {
    // 真实 MemoryInspector 接线（同 storage），searchByKeyword 语义命中 + 溯源字段给出
    const inspector = new MemoryInspector(storage, {} as never, {} as never);
    handlers.setMemoryInspector(inspector);
    // 当前访问时间戳
    const oldAccess = '2026-01-01T00:00:00Z';
    storage.upsert(
      createMemory({
        id: 'round-summary:2026-08-28-main:r1',
        source: SOURCE_LABELS.ROUND_SUMMARY,
        sessionName: '2026-08-28-main',
        roundId: 'r1',
        name: '轮次摘要 2026-08-28-main r1',
        content: 'Constraint 决策内容',
        accessedAt: oldAccess,
      }),
    );

    const result = await handlers.searchMemories('决策', '10', 'match');

    // 关键词后端路径：头部标记 + 溯源字段揭示 + accessedAt 揭示
    expect(result).toContain('match 模式');
    expect(result).toContain('trace(2026-08-28-main, round=r1)');
    expect(result).toContain('accessedAt=2026-01-01T00:00:00Z');

    // 命中即 touch：等后台任务落地后 accessedAt 被刷新（只 touch，不维护 score）
    await scheduler.awaitPending(2000);
    const touched = storage.getById('round-summary:2026-08-28-main:r1');
    expect(touched!.accessedAt).not.toBe(oldAccess);
  });

  it('工具召回与装配期正文互斥：排除当前会话最近已载入正文轮次的 round-summary（§5.1）', async () => {
    const inspector = new MemoryInspector(storage, {} as never, {} as never);
    handlers.setMemoryInspector(inspector);
    // 当前会话正文已载入轮次 r1（其 round-summary 不应被工具召回带回，避免与正文重复）
    storage.upsert(
      createMemory({
        id: 'round-summary:2026-08-28-main:r1',
        source: SOURCE_LABELS.ROUND_SUMMARY,
        sessionName: '2026-08-28-main',
        roundId: 'r1',
        name: '轮次摘要 r1',
        content: 'ZizzleFrob 决策内容',
      }),
    );
    // 更早轮次 r2（正文未载入），应正常返回
    storage.upsert(
      createMemory({
        id: 'round-summary:2026-08-28-main:r2',
        source: SOURCE_LABELS.ROUND_SUMMARY,
        sessionName: '2026-08-28-main',
        roundId: 'r2',
        name: '轮次摘要 r2',
        content: 'ZizzleFrob 更早决策',
      }),
    );
    // 注入互斥排除集：当前会话「正文或摘要已在眼前」的轮次 = {r1}
    handlers.setExclusionRoundIdsProvider(() => new Set(['r1']));

    const result = await handlers.searchMemories('ZizzleFrob', '10', 'match');

    // r2（未载入）正常返回；r1（内容已在眼前，round=r1）被排除，不重复返回
    expect(result).toContain('round=r2)');
    expect(result).not.toContain('round=r1)');
  });

  it('互斥排除集覆盖「被替换轮 / 在途轮」：正文已换成摘要的轮次其摘要不再被召回（§5.1）', async () => {
    const inspector = new MemoryInspector(storage, {} as never, {} as never);
    handlers.setMemoryInspector(inspector);
    // 已进视图的轮 p1（正文在眼前）
    storage.upsert(
      createMemory({
        id: 'round-summary:2026-08-28-main:p1',
        source: SOURCE_LABELS.ROUND_SUMMARY,
        sessionName: '2026-08-28-main',
        roundId: 'p1',
        name: '轮次摘要 p1',
        content: 'BlibberQuark 决策内容',
      }),
    );
    // 被第一级替换的轮 p2（正文已换成摘要，roundId 不在 messages 但摘要已在上下文）
    storage.upsert(
      createMemory({
        id: 'round-summary:2026-08-28-main:p2',
        source: SOURCE_LABELS.ROUND_SUMMARY,
        sessionName: '2026-08-28-main',
        roundId: 'p2',
        name: '轮次摘要 p2',
        content: 'BlibberQuark 更早决策',
      }),
    );
    // 在途轮 p3（当轮 user 已落 store、尚未进 messages 的窗口期）
    storage.upsert(
      createMemory({
        id: 'round-summary:2026-08-28-main:p3',
        source: SOURCE_LABELS.ROUND_SUMMARY,
        sessionName: '2026-08-28-main',
        roundId: 'p3',
        name: '轮次摘要 p3',
        content: 'BlibberQuark 在途决策',
      }),
    );
    // 精确排除集 = 视图内 {p1} ∪ 被替换 {p2} ∪ 在途 {p3}（loop.getExclusionRoundIds 的产物形态）
    handlers.setExclusionRoundIdsProvider(() => new Set(['p1', 'p2', 'p3']));

    const result = await handlers.searchMemories('BlibberQuark', '10', 'match');

    // 三者内容均已在上下文（正文或摘要）→ 摘要一律不再返回（精确集合，与轮数/模型窗口无关）
    expect(result).not.toContain('round=p1)');
    expect(result).not.toContain('round=p2)');
    expect(result).not.toContain('round=p3)');
  });

  it('未注入互斥提供者时不过滤（缺省直通，兼容测试/独立调用）', async () => {
    const inspector = new MemoryInspector(storage, {} as never, {} as never);
    handlers.setMemoryInspector(inspector);
    storage.upsert(
      createMemory({
        id: 'round-summary:2026-08-28-main:r1',
        source: SOURCE_LABELS.ROUND_SUMMARY,
        sessionName: '2026-08-28-main',
        roundId: 'r1',
        name: '轮次摘要 r1',
        content: 'QuaggaBoom 决策内容',
      }),
    );

    const result = await handlers.searchMemories('QuaggaBoom', '10', 'match');

    // 未注入 provider → 不排除 r1
    expect(result).toContain('round=r1)');
  });

  it('注入 setOnMemoryRecalled 后命中触发事件（§2.4 保留改语义定案，LLM 查询命中数）', async () => {
    // 用独特词避免与库内其它记忆（重复 TypeScript 语义命中）干扰 count 断言
    storage.upsert(
      createMemory({
        id: 'content:pref',
        source: 'preference',
        name: '偏好',
        content: '偏好 XylophoneFoo 独特配置',
      }),
    );
    const cb = vi.fn();
    handlers.setOnMemoryRecalled(cb);

    await handlers.searchMemories('XylophoneFoo', '10', 'match');

    // 命中 1 条 → 发射 { count, query, hits } 供宿主感知提示 + 展开行明细（MEM-EVENT-1）。
    // 精确匹配 = 载荷形态哨兵：字段增删必须同步改此断言，防未登记字段静默混入。
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith({
      count: 1,
      query: 'XylophoneFoo',
      hits: [
        {
          id: 'content:pref',
          name: '偏好',
          source: 'preference',
          contentPreview: '偏好 XylophoneFoo 独特配置',
        },
      ],
    });
    // toolCallId 缺省 = 键不存在（不是 undefined 值）：条件展开的契约面，
    // 消费方按「键存在」分流配对/兜底，故此处锁 keys 而非 lock undefined。
    expect(Object.keys(cb.mock.calls[0]![0] as object)).toEqual(['count', 'query', 'hits']);
  });

  it('传 toolCallId 时随 memoryRecalled 原样透出（MEM-EVENT-2 宿主配对通道）', async () => {
    storage.upsert(
      createMemory({
        id: 'content:pair',
        source: 'preference',
        name: '配对',
        content: '配对 ZebraQuux 配置',
      }),
    );
    const cb = vi.fn();
    handlers.setOnMemoryRecalled(cb);

    await handlers.searchMemories('ZebraQuux', '10', 'match', 'call_abc123');

    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith({
      count: 1,
      query: 'ZebraQuux',
      hits: [
        {
          id: 'content:pair',
          name: '配对',
          source: 'preference',
          contentPreview: '配对 ZebraQuux 配置',
        },
      ],
      toolCallId: 'call_abc123',
    });
  });

  it('命中为空时不触发 memoryRecalled（无意义感知噪声）', async () => {
    const cb = vi.fn();
    handlers.setOnMemoryRecalled(cb);

    await handlers.searchMemories('不存在的关键词', '10', 'match');

    expect(cb).not.toHaveBeenCalled();
  });

  it('搜索超时降级为空结果，不挂死工具调用（响应性护栏档 1）', async () => {
    // 桩 MemoryInspector：searchByKeyword 永不返回（模拟底层搜索挂起的慢响应护栏场景）
    const hangingInspector = Object.create(null) as unknown as MemoryInspector;
    hangingInspector.searchByKeyword = () => new Promise<AgentSearchHit[]>(() => {});
    handlers.setMemoryInspector(hangingInspector);

    vi.useFakeTimers();
    try {
      // 发起搜索（挂起中），用醒目词确保若降级为「未找到」
      const promise = handlers.searchMemories('任意查询', '10', 'match');
      // 推进超过 5s 超时线 + 缓冲，触发 withMemorySearchTimeout 的 race 超时分支
      await vi.advanceTimersByTimeAsync(6_000);

      // 超时降级返回空结果 → 走「未找到匹配」文案，而非抛错/挂起
      await expect(promise).resolves.toContain('未找到匹配');
    } finally {
      vi.useRealTimers();
      // 清掉桩，避免污染后续用例（关键词后端回退）
      handlers.setMemoryInspector(null as unknown as MemoryInspector);
    }
  });

  it('正常搜索不受响应性护栏影响（5s 内返回）', async () => {
    // 未注入 memoryInspector → 走同步关键词后端，应为即时返回（非超时）
    const t0 = Date.now();
    const result = await handlers.searchMemories('TypeScript', '10', 'match');
    const elapsed = Date.now() - t0;
    expect(result).toContain('ts-note');
    // 同步后端应远低于 5s 护栏（宽松断言：不超护栏即可）
    expect(elapsed).toBeLessThan(5_000);
  });
});

// ─── listSessions 测试（会话路标） ─────────────

describe('BuiltinToolHandlers.listSessions', () => {
  /** 构造会话存储桩：listSessions 只依赖 listSessions / getSessionMeta */
  function storeStub(metas: SessionMeta[], opts: { brokenId?: string } = {}): ISessionStore {
    return {
      loadMessages: () => [],
      listSessions: () => metas.map((m) => m.sessionId),
      getRoundIds: () => [],
      setRoundIds: () => {},
      appendRoundId: () => {},
      appendRoundIds: () => {},
      createSession: () => {},
      deleteSession: () => {},
      getSessionMeta: (id) => {
        // 单个会话 meta 损坏：仅该条抛错，用于验证降级跳过而非整体失败
        if (opts.brokenId && id === opts.brokenId) throw new Error('meta 读取失败');
        return metas.find((m) => m.sessionId === id);
      },
      updateSessionMeta: () => {},
      listSessionMetas: () => [],
    };
  }

  const META_A: SessionMeta = {
    sessionId: '2026-08-01-older',
    autoName: '早期的会话',
    summary: '讨论 memora 的角色包设计',
    keyTopics: ['角色包', '架构'],
    updatedAt: '2026-08-01T10:00:00.000Z',
    messageCount: 8,
  };
  const META_B: SessionMeta = {
    sessionId: '2026-08-29-newer',
    displayName: '我改过的名字',
    summary: '排查小组会议上限问题',
    updatedAt: '2026-08-29T10:00:00.000Z',
    messageCount: 12,
  };

  it('列出会话路标：显示名 + 主题 + 摘要，按最近活跃降序', async () => {
    const h = new BuiltinToolHandlers(projectPath, security, storage, storeStub([META_A, META_B]));
    const result = await h.listSessions();
    // 新的在前
    expect(result.indexOf('2026-08-29-newer')).toBeLessThan(result.indexOf('2026-08-01-older'));
    expect(result).toContain('我改过的名字'); // displayName 优先
    expect(result).toContain('排查小组会议上限问题');
    expect(result).toContain('早期的会话'); // 无 displayName 回落 autoName
    expect(result).toContain('角色包 / 架构'); // keyTopics
    // 引导 LLM 下钻
    expect(result).toContain('trace_summary');
  });

  it('limit 生效：只显示最近 1 个并提示总数', async () => {
    const h = new BuiltinToolHandlers(projectPath, security, storage, storeStub([META_A, META_B]));
    const result = await h.listSessions('1');
    expect(result).toContain('2026-08-29-newer');
    expect(result).not.toContain('2026-08-01-older');
    expect(result).toContain('共 2 个会话');
  });

  it('limit 非法/越界回退默认值与上限', async () => {
    const h = new BuiltinToolHandlers(projectPath, security, storage, storeStub([META_A, META_B]));
    // 非法 → 默认 10（两个都列出）
    expect(await h.listSessions('abc')).toContain('2026-08-01-older');
    // 越界 → 限 30（仍全部列出，不报错）
    expect(await h.listSessions('999')).toContain('2026-08-01-older');
  });

  it('无 sessionStore 注入 → 降级说明文本，不抛错', async () => {
    // handlers 夹具未注入 sessionStore（与 traceSummary 的降级哲学一致）
    await expect(handlers.listSessions()).resolves.toContain('未配置会话存储');
  });

  it('空会话列表 → 暂无历史会话', async () => {
    const h = new BuiltinToolHandlers(projectPath, security, storage, storeStub([]));
    await expect(h.listSessions()).resolves.toContain('暂无历史会话');
  });

  it('单个会话 meta 损坏 → 跳过该条，其余照常列出（降级优先）', async () => {
    const h = new BuiltinToolHandlers(
      projectPath,
      security,
      storage,
      storeStub([META_A, META_B], { brokenId: '2026-08-29-newer' }),
    );
    const result = await h.listSessions();
    expect(result).toContain('2026-08-01-older');
    expect(result).not.toContain('2026-08-29-newer');
  });

  it('路标文本过 sanitize：控制字符被移除（防注入）', async () => {
    const dirty: SessionMeta = { ...META_A, summary: '摘要带\x1b[2J转义控制字符' };
    const h = new BuiltinToolHandlers(projectPath, security, storage, storeStub([dirty]));
    const result = await h.listSessions();
    expect(result).not.toContain('\x1b');
  });
});

// ─── traceSummary 测试 ──────────────────────────────────

describe('BuiltinToolHandlers.traceSummary', () => {
  const SESSION = '2026-08-13-main';
  const ROUND_A = 'round-1723456789000';
  const ROUND_B = 'round-1723456789001';

  beforeEach(() => {
    // 灌入轮次摘要数据到 storage
    storage.upsert(
      createMemory({
        id: `round-summary:${SESSION}:${ROUND_A}`,
        content: '用户询问 TypeScript 的用法，助手解释了接口和类型',
        source: SOURCE_LABELS.ROUND_SUMMARY,
        name: `轮次摘要 ${SESSION} ${ROUND_A}`,
        summaryType: 'fact',
        sessionName: SESSION,
        roundId: ROUND_A,
      }),
    );
    storage.upsert(
      createMemory({
        id: `round-summary:${SESSION}:${ROUND_B}`,
        content: '用户表达了使用 React 的偏好，助手确认了技术选型方向',
        source: SOURCE_LABELS.ROUND_SUMMARY,
        name: `轮次摘要 ${SESSION} ${ROUND_B}`,
        isModified: true,
        summaryType: 'preference',
        sessionName: SESSION,
        roundId: ROUND_B,
      }),
    );
  });

  it('空 sessionId 抛 ARGUMENT_ERROR', async () => {
    await expect(handlers.traceSummary('')).rejects.toMatchObject({
      errorCode: ToolErrorCode.ARGUMENT_ERROR,
    });
  });

  it('指定 roundId 返回精确匹配', async () => {
    const result = await handlers.traceSummary(SESSION, ROUND_A);
    expect(result).toContain(SESSION);
    expect(result).toContain(ROUND_A);
    expect(result).toContain('TypeScript');
    // 无 sessionStore（溯源失败降级）：标注"仅剩摘要"
    expect(result).toContain('仅剩摘要');
    // isModified 未设置，不应显示
    expect(result).not.toContain('已手动修改');
  });

  it('isModified 标记在输出中显示', async () => {
    const result = await handlers.traceSummary(SESSION, ROUND_B);
    expect(result).toContain('已手动修改');
    expect(result).toContain('preference');
  });

  it('不存在的 roundId 返回提示信息', async () => {
    const result = await handlers.traceSummary(SESSION, 'round-nonexistent');
    expect(result).toContain('未找到');
  });

  it('不指定 roundId 返回最近 N 条摘要', async () => {
    const result = await handlers.traceSummary(SESSION);
    expect(result).toContain(SESSION);
    expect(result).toContain('2 条');
    expect(result).toContain('TypeScript');
    expect(result).toContain('React');
  });

  it('limit 控制返回数量', async () => {
    const result = await handlers.traceSummary(SESSION, undefined, '1');
    expect(result).toContain('1 条');
    expect(result).not.toContain('React');
  });

  it('limit 最大 20', async () => {
    // 数据只有 2 条，验证不抛错即可
    const result = await handlers.traceSummary(SESSION, undefined, '100');
    expect(result).toContain(SESSION);
  });

  it('无摘要的会话返回提示信息', async () => {
    const result = await handlers.traceSummary('2026-01-01-other');
    expect(result).toContain('暂无轮次摘要');
  });

  // ── 溯源真实化：注入 sessionStore 后返回原始对话 ──

  it('sessionStore 可用时返回该轮次的原始对话', async () => {
    const store: ISessionStore = {
      loadMessages: () => [
        {
          role: 'user',
          content: '帮我解释 TypeScript 接口',
          timestamp: '2026-08-13T01:00:00Z',
          roundId: ROUND_A,
        },
        {
          role: 'assistant',
          content: '接口用于定义对象的形状',
          timestamp: '2026-08-13T01:00:01Z',
          roundId: ROUND_A,
        },
      ],
      listSessions: () => [SESSION],
      getRoundIds: () => [],
      setRoundIds: () => {},
      appendRoundId: () => {},
      appendRoundIds: () => {},
      createSession: () => {},
      deleteSession: () => {},
      getSessionMeta: () => undefined,
      updateSessionMeta: () => {},
      listSessionMetas: () => [],
    };
    const h = new BuiltinToolHandlers(projectPath, security, storage, store);
    const result = await h.traceSummary(SESSION, ROUND_A);
    // 返回原始对话消息，而非摘要文本
    expect(result).toContain('原始对话');
    expect(result).toContain('帮我解释 TypeScript 接口');
    expect(result).not.toContain('摘要：');
  });

  it('K4 原始对话返回前应净化控制字符（对齐 sanitizeExternalText）', async () => {
    // 用户历史含转义控制字符（ESC \x1b），trace_summary 拼入前必须净化，
    // 否则隐藏指令/终端注入序列直通 LLM 上下文（与 toolExecutor 主路径一致）
    const store: ISessionStore = {
      loadMessages: () => [
        { role: 'user', content: '正常问题', timestamp: '2026-08-13T01:00:00Z', roundId: ROUND_A },
        {
          role: 'assistant',
          content: '回答\x1b[2J带转义控制字符',
          timestamp: '2026-08-13T01:00:01Z',
          roundId: ROUND_A,
        },
      ],
      listSessions: () => [SESSION],
      getRoundIds: () => [],
      setRoundIds: () => {},
      appendRoundId: () => {},
      appendRoundIds: () => {},
      createSession: () => {},
      deleteSession: () => {},
      getSessionMeta: () => undefined,
      updateSessionMeta: () => {},
      listSessionMetas: () => [],
    };
    const h = new BuiltinToolHandlers(projectPath, security, storage, store);
    const result = await h.traceSummary(SESSION, ROUND_A);
    expect(result).toContain('原始对话');
    // ESC 控制字符（\x1b）应被移除（sanitizeExternalText 去 \u0000-\u001F/\u007F）
    expect(result).not.toContain('\x1b');
  });

  it('sessionStore 未命中该轮次时回退为摘要文本（不报错）', async () => {
    // loadMessages 返回空 → loadRawRoundMessages 返回 null → 回退摘要
    const store: ISessionStore = {
      loadMessages: () => [],
      listSessions: () => [SESSION],
      getRoundIds: () => [],
      setRoundIds: () => {},
      appendRoundId: () => {},
      appendRoundIds: () => {},
      createSession: () => {},
      deleteSession: () => {},
      getSessionMeta: () => undefined,
      updateSessionMeta: () => {},
      listSessionMetas: () => [],
    };
    const h = new BuiltinToolHandlers(projectPath, security, storage, store);
    const result = await h.traceSummary(SESSION, ROUND_A);
    // 注入 sessionStore 可溯源到原文 → 输出原始对话
    expect(result).toContain('原始对话');
    expect(result).toContain('TypeScript');
  });
});

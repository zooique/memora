/**
 * 作品投影管理器测试（JSON 单文件极简版）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkProjectionManager } from '../workProjection.js';
import { logger } from '@/logging/logger.js';

describe('WorkProjectionManager (JSON 单文件)', () => {
  let memoraDir: string;
  let projectDir: string;
  let manager: WorkProjectionManager;

  beforeEach(async () => {
    // 创建临时目录作为 memoraDir
    memoraDir = await mkdtemp(join(tmpdir(), 'memora-test-'));
    projectDir = await mkdtemp(join(tmpdir(), 'project-test-'));
  });

  afterEach(async () => {
    // 恢复 mock（如 logger.warn spy）
    vi.restoreAllMocks();
    // 清理临时目录
    if (memoraDir) await rm(memoraDir, { recursive: true, force: true });
    if (projectDir) await rm(projectDir, { recursive: true, force: true });
  });

  describe('registerWork', () => {
    it('成功登记作品索引', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const result = await manager.registerWork('docs/architecture.md', '系统分层设计');

      expect(result.reason).toBe('registered');
      const entry = result.reason === 'registered' ? result.entry : null;
      expect(entry?.name).toBe('architecture');
      expect(entry?.description).toBe('系统分层设计');
      expect(entry?.source).toBe('docs/architecture.md');
    });

    it('登记后触发 onGenerated 回调', async () => {
      let callbackCalled = false;
      let callbackSource = '';
      let callbackDesc = '';

      manager = new WorkProjectionManager(
        memoraDir,
        (src, desc) => {
          callbackCalled = true;
          callbackSource = src;
          callbackDesc = desc;
        },
        projectDir,
      );

      await manager.registerWork('src/index.ts', '入口文件');

      expect(callbackCalled).toBe(true);
      expect(callbackSource).toBe('src/index.ts');
      expect(callbackDesc).toBe('入口文件');
    });

    it('同一 source 再次登记时覆盖旧记录', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      await manager.registerWork('docs/api.md', '旧描述');
      await manager.registerWork('docs/api.md', '新描述');

      const list = await manager.listWorks();
      expect(list).toHaveLength(1);
      expect(list[0]!.description).toBe('新描述');
    });

    it('描述中的换行被清理', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const result = await manager.registerWork('test.md', '第一行\n第二行');

      expect(result.reason).toBe('registered');
      const entry = result.reason === 'registered' ? result.entry : null;
      expect(entry?.description).toBe('第一行 第二行');
    });

    it('过长描述被截断到上限并加省略号（防 system prompt 膨胀）', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const longDesc = '关'.repeat(150); // 远超 100 字上限
      const result = await manager.registerWork('long.md', longDesc);

      expect(result.reason).toBe('registered');
      const entry = result.reason === 'registered' ? result.entry : null;
      expect(entry?.description.length).toBe(101); // 100 字 + '…'
      expect(entry?.description.endsWith('…')).toBe(true);
      // 截断后不应再包含超长原文尾部特征
      expect(entry?.description).not.toBe(longDesc);
    });
  });

  describe('路径穿越防御', () => {
    it('source 指向项目外时返回 path-denied（未触盘）', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const result = await manager.registerWork('../../../etc/passwd', '恶意路径');

      expect(result.reason).toBe('path-denied');

      // 验证没有被保存
      const list = await manager.listWorks();
      expect(list).toHaveLength(0);
    });
  });

  describe('registerWork upsert（保留未知字段）', () => {
    it('命中同 source 时保留既有条目的未知字段，只覆盖 name/description', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const fs = await import('node:fs/promises');
      const filePath = join(memoraDir, 'work-projections.json');
      // 模拟另一写入方（如项目规则层）已落盘的字段
      await fs.writeFile(
        filePath,
        JSON.stringify([
          {
            name: 'architecture',
            description: '旧描述',
            source: 'docs/architecture.md',
            resident: true, // 未知于当前接口的扩展字段（定稿里的 resident 标记）
            'x-extra': 'keep-me', // 任意未来字段：整条替换会静默丢弃它
          },
        ]),
      );

      const result = await manager.registerWork('docs/architecture.md', '新描述');
      expect(result.reason).toBe('registered');

      // 断言落盘真相（raw JSON），而非仅看内存对象
      const raw = JSON.parse(await fs.readFile(filePath, 'utf-8')) as Array<
        Record<string, unknown>
      >;
      expect(raw).toHaveLength(1);
      expect(raw[0]).toMatchObject({
        name: 'architecture',
        description: '新描述',
        source: 'docs/architecture.md',
      });
      expect(raw[0]!.resident).toBe(true); // 既有扩展字段保留
      expect(raw[0]!['x-extra']).toBe('keep-me');
    });

    it('新增 source 时既有条目的未知字段同样不被动到', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const fs = await import('node:fs/promises');
      const filePath = join(memoraDir, 'work-projections.json');
      await fs.writeFile(
        filePath,
        JSON.stringify([{ name: 'a', description: 'A', source: 'a.md', resident: true }]),
      );

      await manager.registerWork('b.md', 'B');

      const raw = JSON.parse(await fs.readFile(filePath, 'utf-8')) as Array<
        Record<string, unknown>
      >;
      expect(raw).toHaveLength(2);
      expect(raw.find((e) => e.source === 'a.md')!.resident).toBe(true);
    });
  });

  describe('registerWork 写路径串行化（进程内按绝对路径互斥）', () => {
    it('两个 manager 实例并发登记不同 source ⇒ 全部落盘，无读-改-写互相覆盖', async () => {
      // 同项目目录的两个会话实例（装配期各建一个）：实例级队列会失效，模块级队列才覆盖
      const managerA = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const managerB = new WorkProjectionManager(memoraDir, undefined, projectDir);

      await Promise.all([
        managerA.registerWork('a.md', 'A'),
        managerB.registerWork('b.md', 'B'),
        managerA.registerWork('c.md', 'C'),
        managerB.registerWork('d.md', 'D'),
      ]);

      const fs = await import('node:fs/promises');
      const raw = JSON.parse(
        await fs.readFile(join(memoraDir, 'work-projections.json'), 'utf-8'),
      ) as Array<{ source: string }>;
      expect(raw.map((e) => e.source).sort()).toEqual(['a.md', 'b.md', 'c.md', 'd.md']);
    });

    it('同一 source 并发登记 ⇒ 只出一条条目（upsert 幂等），未知字段不丢', async () => {
      const fs = await import('node:fs/promises');
      const filePath = join(memoraDir, 'work-projections.json');
      await fs.writeFile(
        filePath,
        JSON.stringify([{ name: 'doc', description: '初始', source: 'doc.md', resident: true }]),
      );

      const managerA = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const managerB = new WorkProjectionManager(memoraDir, undefined, projectDir);
      await Promise.all([
        managerA.registerWork('doc.md', '描述一'),
        managerB.registerWork('doc.md', '描述二'),
      ]);

      const raw = JSON.parse(await fs.readFile(filePath, 'utf-8')) as Array<
        Record<string, unknown>
      >;
      expect(raw).toHaveLength(1);
      expect(raw[0]!.resident).toBe(true);
      // 最后一次落盘的描述胜出（两者之一），但条目唯一
      expect(['描述一', '描述二']).toContain(raw[0]!.description);
    });
  });

  describe('refresh & listWorks', () => {
    it('加载空文件时返回空数组', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const list = await manager.listWorks();
      expect(list).toHaveLength(0);
    });

    it('加载已登记的作品', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      await manager.registerWork('doc1.md', '文档一');
      await manager.registerWork('doc2.md', '文档二');

      // 重新创建 manager 模拟重启
      const newManager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const list = await newManager.listWorks();

      expect(list).toHaveLength(2);
      expect(list.map((e) => e.source).sort()).toEqual(['doc1.md', 'doc2.md']);
    });

    it('过滤无效条目（缺少必要字段）', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      await manager.registerWork('valid.md', '有效');

      // 手动写入一个无效条目
      const fs = await import('node:fs/promises');
      const filePath = join(memoraDir, 'work-projections.json');
      const invalidData = [
        { name: '有效文档', description: '测试', source: 'valid.md' },
        { name: '无效文档' }, // 缺少 source
      ];
      await fs.writeFile(filePath, JSON.stringify(invalidData));

      const list = await manager.listWorks();
      expect(list).toHaveLength(1);
      expect(list[0]!.source).toBe('valid.md');
    });

    it('非数组根（如 {"entries":[...]} 错形态）被忽略并告警，不静默吞入', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const fs = await import('node:fs/promises');
      const filePath = join(memoraDir, 'work-projections.json');
      // 模拟错形态：{entries:[...]} 而非顶层数组
      await fs.writeFile(
        filePath,
        JSON.stringify({ entries: [{ name: 'x', description: 'y', source: 'z.md' }] }),
      );

      const warnSpy = vi.spyOn(logger, 'warn');
      const list = await manager.listWorks();

      expect(list).toHaveLength(0); // 错形态不被当作有效索引
      expect(warnSpy).toHaveBeenCalled(); // 且显式告警，而非静默清空（防覆盖丢数据）
    });
  });

  describe('contextBlock', () => {
    it('无作品时返回空字符串', async () => {
      manager = new WorkProjectionManager(memoraDir);
      const block = manager.contextBlock();
      expect(block).toBe('');
    });

    it('返回格式化的索引清单', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      await manager.registerWork('docs/arch.md', '架构说明');

      const block = manager.contextBlock();

      expect(block).toContain('【项目索引】');
      expect(block).toContain('架构说明');
      expect(block).toContain('docs/arch.md');
      expect(block).toContain('read_file');
    });

    it('项目规则条目从索引块剔除、其余照常列出（设计 §4.4：注入块剔除，清单不剔除）', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const fs = await import('node:fs/promises');
      const filePath = join(memoraDir, 'work-projections.json');
      await fs.writeFile(
        filePath,
        JSON.stringify([
          { name: 'rules', description: '项目规则', source: 'docs/agent-rules.md', resident: true },
          { name: 'arch', description: '架构说明', source: 'docs/arch.md' },
        ]),
      );
      await manager.refresh();

      const block = manager.contextBlock();
      // 非项目规则条目照常出现
      expect(block).toContain('架构说明');
      expect(block).toContain('docs/arch.md');
      // 项目规则条目正文由项目规则段承载，索引块不得再出现（防「同一对象两种描述 + 诱导二次 read_file」）
      expect(block).not.toContain('docs/agent-rules.md');
      expect(block).not.toContain('项目规则');
    });

    it('全部条目均为项目规则时索引块为空串（不产出空壳标题）', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const fs = await import('node:fs/promises');
      const filePath = join(memoraDir, 'work-projections.json');
      await fs.writeFile(
        filePath,
        JSON.stringify([
          { name: 'rules', description: '项目规则', source: 'docs/agent-rules.md', resident: true },
        ]),
      );
      await manager.refresh();

      // 空壳标题 = 谎报段（「【项目索引】」下无任何可用指针）
      expect(manager.contextBlock()).toBe('');
    });
  });

  describe('registerWork 写路径容错（防覆盖丢失）', () => {
    it('预存 {"entries":[...]} 错形态时 registerWork 不覆盖原文件且回 list-malformed', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const fs = await import('node:fs/promises');
      const filePath = join(memoraDir, 'work-projections.json');
      const original = { entries: [{ name: 'x', description: 'y', source: 'z.md' }] };
      await fs.writeFile(filePath, JSON.stringify(original));

      const warnSpy = vi.spyOn(logger, 'warn');
      const result = await manager.registerWork('new.md', '新描述');

      expect(result.reason).toBe('list-malformed'); // fail-safe 中止，不写盘
      expect(warnSpy).toHaveBeenCalled();
      // 原文件未被覆盖
      const after = JSON.parse(await fs.readFile(filePath, 'utf-8'));
      expect(after).toEqual(original);
    });

    it('预存损坏 JSON 时 registerWork 同样不覆盖原文件', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const fs = await import('node:fs/promises');
      const filePath = join(memoraDir, 'work-projections.json');
      const original = '{ this is not valid json';
      await fs.writeFile(filePath, original);

      const result = await manager.registerWork('new.md', '新描述');

      expect(result.reason).toBe('list-malformed');
      const after = await fs.readFile(filePath, 'utf-8');
      expect(after).toBe(original); // 原损坏内容保留，不擅自改写
    });
  });

  describe('isFileMalformed 状态暴露', () => {
    it('初始状态为 false（无文件/格式正常）', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      expect(manager.isFileMalformed).toBe(false);
    });

    it('文件格式错误时被设为 true，刷新恢复后回到 false', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const fs = await import('node:fs/promises');
      const filePath = join(memoraDir, 'work-projections.json');

      // 写入错形态
      await fs.writeFile(filePath, JSON.stringify({ entries: [{ x: 1 }] }));
      await manager.refresh();
      expect(manager.isFileMalformed).toBe(true);

      // 修正为合法数组
      await fs.writeFile(
        filePath,
        JSON.stringify([{ name: 'a', description: 'b', source: 'c.md' }]),
      );
      await manager.refresh();
      expect(manager.isFileMalformed).toBe(false);
    });

    it('损坏 JSON 被检出时 isFileMalformed 为 true', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const fs = await import('node:fs/promises');
      const filePath = join(memoraDir, 'work-projections.json');
      await fs.writeFile(filePath, '{ invalid json');
      await manager.refresh();
      expect(manager.isFileMalformed).toBe(true);
    });

    it('调用方可通过 isFileMalformed 区分「空项目」与「格式错误」', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const fs = await import('node:fs/promises');
      const filePath = join(memoraDir, 'work-projections.json');

      // 场景 1：空项目（无文件）
      const list1 = await manager.listWorks();
      expect(list1).toHaveLength(0);
      expect(manager.isFileMalformed).toBe(false); // 空项目，不是格式错误

      // 场景 2：格式错误文件
      await fs.writeFile(filePath, JSON.stringify({ wrong: 'shape' }));
      const list2 = await manager.listWorks();
      expect(list2).toHaveLength(0);
      expect(manager.isFileMalformed).toBe(true); // 格式错误被标记
    });
  });

  describe('loadAndGetContextBlock (SSOT 读取路径)', () => {
    it('刷新并返回装配块，等价于 refresh() + contextBlock()', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      await manager.registerWork('test.md', '测试文档');

      // 用 loadAndGetContextBlock 验证
      const block = await manager.loadAndGetContextBlock();
      expect(block).toContain('【项目索引】');
      expect(block).toContain('测试文档');
      expect(block).toContain('test.md');
    });

    it('外部修改文件后 loadAndGetContextBlock 能读到最新数据', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      // 先登记一条
      await manager.registerWork('old.md', '旧描述');

      // 外部直接写入新条目（模拟用户手改 JSON）
      const fs = await import('node:fs/promises');
      const filePath = join(memoraDir, 'work-projections.json');
      const externalData = [
        { name: 'old', description: '旧描述', source: 'old.md' },
        { name: 'new', description: '外部新增', source: 'new.md' },
      ];
      await fs.writeFile(filePath, JSON.stringify(externalData));

      // contextBlock() 此时可能仍返回旧缓存（取决于 registerWork 时序）
      // 但 loadAndGetContextBlock() 必须返回最新数据
      const block = await manager.loadAndGetContextBlock();
      expect(block).toContain('外部新增');
      expect(block).toContain('new.md');
    });

    it('文件不存在时返回空串且不抛异常', async () => {
      manager = new WorkProjectionManager(memoraDir);
      const block = await manager.loadAndGetContextBlock();
      expect(block).toBe('');
    });

    it('文件格式错误时返回空串且不抛异常（容错）', async () => {
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);
      const fs = await import('node:fs/promises');
      const filePath = join(memoraDir, 'work-projections.json');
      await fs.writeFile(filePath, '{ invalid json');

      // 不应抛出
      const block = await manager.loadAndGetContextBlock();
      expect(block).toBe('');
      expect(manager.isFileMalformed).toBe(true);
    });
  });

  // ─── setResident（七态）────────────────────────────────

  /** 直接写清单文件（模拟「已登记」与「用户手改 JSON」两种情况） */
  async function writeList(entries: unknown[]): Promise<void> {
    const fs = await import('node:fs/promises');
    await fs.mkdir(memoraDir, { recursive: true });
    await fs.writeFile(
      join(memoraDir, 'work-projections.json'),
      JSON.stringify(entries, null, 2),
      'utf-8',
    );
  }

  /** 读回清单（验证「是否真的落盘」） */
  async function readList(): Promise<Array<Record<string, unknown>>> {
    const fs = await import('node:fs/promises');
    return JSON.parse(await fs.readFile(join(memoraDir, 'work-projections.json'), 'utf-8'));
  }

  /** 在项目根写一个源文件，返回相对路径 */
  async function writeSource(rel: string, body: string): Promise<string> {
    const fs = await import('node:fs/promises');
    const full = join(projectDir, rel);
    await fs.mkdir(dirname(full), { recursive: true });
    await fs.writeFile(full, body, 'utf-8');
    return rel;
  }

  describe('setResident（失败四态 + 成功两态）', () => {
    it('未信任（第 4 参缺省）⇒ untrusted，且**先拒后读**（源文件不存在也报 untrusted）', async () => {
      // 只登记、不建源文件：若实现「先读盘再判信任」，就会返回 not-found —— 本用例钉住判据顺序
      await writeList([{ name: 'rules', description: '项目规则', source: 'missing.md' }]);
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);

      const result = await manager.setResident('missing.md', true);

      expect(result.reason).toBe('untrusted');
      // 未写入：字段保持不变
      expect((await readList())[0]).not.toHaveProperty('resident');
    });

    it('已信任 + 源文件可用 ⇒ enabled，只翻字段并保留未知字段', async () => {
      await writeSource('rules.md', '# 项目规则\n- 文档一律中文\n');
      // 手工写入带未知字段的条目：置为项目规则不得整条重建（否则未知字段被静默丢弃）
      await writeList([
        { name: 'rules', description: '项目规则', source: 'rules.md', extra: 'keep-me' },
      ]);
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir, true);

      const result = await manager.setResident('rules.md', true);

      expect(result.reason).toBe('enabled');
      // 回执必须分方向：置成功与取消成功不得共用同一句形态（否则用户看不出是否生效）
      expect(result.message).toContain('已置为项目规则');
      expect(result.message).not.toContain('已取消');
      const saved = (await readList())[0];
      expect(saved!.resident).toBe(true);
      expect(saved!.extra).toBe('keep-me');
    });

    it('清单无该条目 ⇒ not-found，且**不新建条目**', async () => {
      await writeSource('rules.md', '# 项目规则\n');
      await writeList([]);
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir, true);

      const result = await manager.setResident('rules.md', true);

      expect(result.reason).toBe('not-found');
      expect(await readList()).toEqual([]);
    });

    it('幂等：已是项目规则再置 true ⇒ enabled（文案标明未重复写入）', async () => {
      await writeSource('rules.md', '# 项目规则\n');
      await writeList([
        { name: 'rules', description: '项目规则', source: 'rules.md', resident: true },
      ]);
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir, true);

      const result = await manager.setResident('rules.md', true);

      expect(result.reason).toBe('enabled');
      expect(result.message).toContain('未重复写入');
    });

    it('已登记但源文件不存在 ⇒ not-found（message 说明是文件侧不存在，与清单无条目可区分）', async () => {
      await writeList([{ name: 'rules', description: '项目规则', source: 'gone.md' }]);
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir, true);

      const result = await manager.setResident('gone.md', true);

      expect(result.reason).toBe('not-found');
      // 反向断言：旧的细分码 source-missing 已收敛，不得再出现（只断言新码出现挡不住回退）
      expect(result.reason).not.toBe('source-missing');
      // 机器码粗、文案细：同为 not-found，文案必须说出「源文件不存在」
      expect(result.message).toContain('不存在');
      expect((await readList())[0]).not.toHaveProperty('resident');
    });

    it('source-unreadable 的四类 message 各不相同（工作区外 / 凭据 / 非文本 / 读取失败）', async () => {
      const fs = await import('node:fs/promises');
      // 凭据文件：真实存在但命中黑名单
      await writeSource('.env', 'SECRET=1\n');
      // 非文本：含 NUL 字节
      const binary = join(projectDir, 'blob.bin');
      await fs.writeFile(binary, Buffer.from([0x00, 0x01, 0x02]));
      // 读取失败：源是目录（readFile 报 EISDIR）
      await fs.mkdir(join(projectDir, 'somedir'), { recursive: true });
      // 工作区外：清单里写绝对路径 / ../ 逃逸（registerWork 会拒绝，故直接手写清单）
      await writeList([
        { name: 'a', description: 'a', source: '../outside.md' },
        { name: 'b', description: 'b', source: '.env' },
        { name: 'c', description: 'c', source: 'blob.bin' },
        { name: 'd', description: 'd', source: 'somedir' },
      ]);
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir, true);

      const outside = await manager.setResident('../outside.md', true);
      const blocked = await manager.setResident('.env', true);
      const notTextual = await manager.setResident('blob.bin', true);
      const readError = await manager.setResident('somedir', true);

      for (const r of [outside, blocked, notTextual, readError]) {
        // 四类统一收敛到 source-unreadable（旧细分码 source-rejected 已删除）
        expect(r.reason).toBe('source-unreadable');
        expect(r.reason).not.toBe('source-rejected');
      }
      // 四类文案必须可区分（共用一句「文件不可用」= 宿主的四类动作无法区分）
      const messages = new Set([
        outside.message,
        blocked.message,
        notTextual.message,
        readError.message,
      ]);
      expect(messages.size).toBe(4);
      // 读取失败必须是「可重试」语义（惩罚措辞会误导用户放弃）
      expect(readError.message).toContain('重试');
      // 一律未写入
      expect((await readList()).every((e) => !('resident' in e) || e.resident !== true)).toBe(true);
    });

    it('单条超 5000 ⇒ too-long，文案指向「拆分该文件」，不写入', async () => {
      const body = 'x'.repeat(5100);
      await writeSource('big.md', body);
      await writeList([{ name: 'big', description: '大文件', source: 'big.md' }]);
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir, true);

      const result = await manager.setResident('big.md', true);

      expect(result.reason).toBe('too-long');
      expect(result.message).toContain('5000');
      // 处置必须指向文件本身（拆分），不许让合计去迁就单篇
      expect(result.message).toContain('单文件超上限，请拆分该文件');
      expect((await readList())[0]).not.toHaveProperty('resident');
    });

    it('合计超 10000 ⇒ too-long，并列出会被挤掉的项目规则条目', async () => {
      // 前两条各 4000 字（合计未越 10000），第三条 2100 字加入后越限 ⇒ 按序会丢弃末位 r3
      await writeSource('r1.md', 'y'.repeat(4000));
      await writeSource('r2.md', 'y'.repeat(4000));
      await writeSource('r3.md', 'y'.repeat(2100));
      await writeList([
        { name: 'r1', description: '规则1', source: 'r1.md', resident: true },
        { name: 'r2', description: '规则2', source: 'r2.md', resident: true },
        { name: 'r3', description: '规则3', source: 'r3.md' },
      ]);
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir, true);

      const result = await manager.setResident('r3.md', true);

      expect(result.reason).toBe('too-long');
      expect(result.message).toContain('10000');
      // 「加入后会丢弃谁」必须说清，不让宿主面对一个没有解释的拒绝
      expect(result.message).toContain('按清单顺序丢弃');
      // 第三条仍未写入（全有或全无：不允许后写者静默挤掉先写者）
      expect((await readList())[2]).not.toHaveProperty('resident');
    });

    it('未信任也能取消项目规则（置 false 不做信任/读盘/限额检查）', async () => {
      await writeList([
        { name: 'rules', description: '项目规则', source: 'rules.md', resident: true },
      ]);
      // 第 4 参缺省 = 未信任，且源文件刻意不存在
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir);

      const result = await manager.setResident('rules.md', false);

      expect(result.reason).toBe('disabled');
      // 取消成功必须明确说「已取消」——宿主原样展示，文案真源在内核，不许宿主拼
      expect(result.message).toContain('已取消项目规则');
      expect(result.message).not.toContain('已置为');
      expect((await readList())[0]!.resident).toBe(false);
    });
  });

  // ─── unregisterWork（只删条目，不删文件）───────────────

  describe('unregisterWork（四态）', () => {
    it('removed：只删该条目，其余条目（含未知字段）原样保留，源文件仍在磁盘', async () => {
      await writeSource('a.md', '# A\n');
      await writeSource('b.md', '# B\n');
      await writeList([
        { name: 'a', description: '甲', source: 'a.md', extra: 'keep-me' },
        { name: 'b', description: '乙', source: 'b.md', resident: true },
      ]);
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir, true);

      const result = await manager.unregisterWork('a.md');

      expect(result.reason).toBe('removed');
      // 文案必须显式否认「删文件」，否则用户会以为源文件也没了
      expect(result.message).toContain('未删除');
      const saved = await readList();
      expect(saved).toHaveLength(1);
      expect(saved[0]!.source).toBe('b.md');
      // 未触碰的条目连未知字段都保留（只 splice，不重建）
      expect(saved[0]!.resident).toBe(true);
      // 源文件仍在（删条目 ≠ 删文件）
      const fs = await import('node:fs');
      expect(fs.existsSync(join(projectDir, 'a.md'))).toBe(true);
    });

    it('not-found：未命中不新建、不写盘，文案声明未删除任何文件', async () => {
      await writeList([{ name: 'a', description: '甲', source: 'a.md' }]);
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir, true);

      const result = await manager.unregisterWork('不存在.md');

      expect(result.reason).toBe('not-found');
      expect(result.message).toContain('未删除任何文件');
      expect(await readList()).toHaveLength(1);
    });

    it('list-malformed：清单根节点非数组 ⇒ fail-safe，绝不改写原文件', async () => {
      const fs = await import('node:fs/promises');
      await fs.mkdir(memoraDir, { recursive: true });
      const raw = JSON.stringify({ entries: [] });
      await fs.writeFile(join(memoraDir, 'work-projections.json'), raw, 'utf-8');
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir, true);

      const result = await manager.unregisterWork('a.md');

      expect(result.reason).toBe('list-malformed');
      // 原文件逐字未变（没有为了「修好」而覆盖用户内容）
      expect(await fs.readFile(join(memoraDir, 'work-projections.json'), 'utf-8')).toBe(raw);
    });

    it('listManagedWorks：项目规则态由 SSOT 判据归一（字符串 "true" 不算项目规则）', async () => {
      await writeList([
        { name: 'a', description: '甲', source: 'a.md', resident: true },
        { name: 'b', description: '乙', source: 'b.md', resident: 'true' },
        { name: 'c', description: '丙', source: 'c.md' },
      ]);
      manager = new WorkProjectionManager(memoraDir, undefined, projectDir, true);

      const listed = await manager.listManagedWorks();

      expect(listed.map((e) => e.resident)).toEqual([true, false, false]);
      expect(listed.map((e) => e.source)).toEqual(['a.md', 'b.md', 'c.md']);
    });
  });
});

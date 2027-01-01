/**
 * 单元测试：问答闭环存储（RoundStore）
 * 验证 InMemoryRoundStore 的核心功能
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { InMemoryRoundStore } from '@/memory/inMemoryRoundStore.js';
import {
  generateRoundId,
  generateMessageId,
  isRoundDeliveryComplete,
  isRoundSettled,
  isRoundSuccessful,
  judgeRoundDelivery,
  type ProcessEvent,
  type Round,
} from '@/memory/roundStore.js';
import { completeRoundFixture, createPendingRoundFixture } from './helpers/roundFixture.js';

describe('问答闭环存储', () => {
  let store: InMemoryRoundStore;
  /** 引用真源（模拟会话 roundIds）：孤儿判定现场派生 */
  let referencedIds: Set<string>;

  beforeEach(() => {
    referencedIds = new Set();
    store = new InMemoryRoundStore();
    store.setReferencedIdsProvider(() => referencedIds);
  });

  describe('InMemoryRoundStore', () => {
    it('应该保存和获取问答闭环', () => {
      // 创建 pending Round
      const round = createPendingRoundFixture('你好');

      // 保存
      store.save(round);

      // 获取
      const retrieved = store.getById(round.id);
      expect(retrieved).not.toBeNull();
      expect(retrieved?.id).toBe(round.id);
      expect(retrieved?.status).toBe('pending');
      expect(retrieved?.userMessage.content).toBe('你好');
    });

    it('listInterruptedRecent：只列未收场 pending（error/interrupted/complete 均已收场不入打捞）', () => {
      // 构造崩溃残留轮（判据只看「未收场 + 本地日」）
      const mk = (date: string, min: string, status: Round['status']): void => {
        const base = createPendingRoundFixture(`q-${min}`);
        // status 覆盖（此处仅验证过滤，不做模型完整性校验）
        const round: Round = {
          ...base,
          status,
          // 本地墙上时钟构造（date 无时区标记 = 本地时间 → toISOString 转 UTC）——
          // 打捞按本地日区间判定（E2E-TZ-SALVAGE-1），旧的 `${date}T${min}:00.00.000Z`
          // 手拼 UTC 串是前缀匹配时代的产物（且格式非法，Date.parse 为 NaN）
          createdAt: new Date(`${date}T${min}:00:00`).toISOString(),
        };
        store.save(round);
      };
      // 目标日期：pending 两条（最新在前，分钟序 1 > 0）
      mk('2026-09-09', '00', 'pending');
      mk('2026-09-09', '01', 'pending');
      // 排除项：error 是新收场终态（appendFailed），不再是残留轮；interrupted/complete 同为终态
      mk('2026-09-09', '02', 'error');
      mk('2026-09-09', '03', 'interrupted');
      // 排除项：他日 pending、同日 complete（已收场不属未完成残留）
      mk('2026-09-08', '03', 'pending');
      mk('2026-09-09', '04', 'complete');

      // 全量：仅 2 条目标，按 createdAt 倒序（最新在前，分钟序 01 > 00）
      const all = store.listInterruptedRecent('2026-09-09');
      expect(all).toHaveLength(2);
      expect(all.map((r) => r.userMessage.content)).toEqual(['q-01', 'q-00']);

      // limit 截断：取最新 1 条
      const limited = store.listInterruptedRecent('2026-09-09', 1);
      expect(limited).toHaveLength(1);
      expect(limited[0]?.userMessage.content).toBe('q-01');
    });

    it('收场判据单源：isRoundSettled 含 complete/interrupted/error，isRoundSuccessful 只认 complete', () => {
      expect(isRoundSettled('complete')).toBe(true);
      expect(isRoundSettled('interrupted')).toBe(true);
      expect(isRoundSettled('error')).toBe(true);
      expect(isRoundSettled('pending')).toBe(false);
      expect(isRoundSuccessful('complete')).toBe(true);
      expect(isRoundSuccessful('interrupted')).toBe(false);
      expect(isRoundSuccessful('error')).toBe(false);
      expect(isRoundSuccessful('pending')).toBe(false);
    });

    it('listInterruptedRecent 按本地日区间判定：本地凌晨的轮按本地日期捞得到、邻日不中（E2E-TZ-SALVAGE-1）', () => {
      // 本地 01:30 创建（UTC+8 下其 UTC 日期头 = 前一天）——旧前缀匹配按日期头在本地日漏捞
      const round: Round = {
        ...createPendingRoundFixture('凌晨的提问'),
        status: 'pending',
        createdAt: new Date('2026-09-09T01:30:00').toISOString(),
      };
      store.save(round);

      // 本地日期命中（修复点本体：日期口径 = 会话 ID 同款本地日期，非 UTC 日期头）
      expect(store.listInterruptedRecent('2026-09-09').map((r) => r.id)).toContain(round.id);
      // 半开区间边界：相邻两日本地日均不中
      expect(store.listInterruptedRecent('2026-09-08')).toHaveLength(0);
      expect(store.listInterruptedRecent('2026-09-10')).toHaveLength(0);
    });

    it('应该完成问答闭环', () => {
      // 创建并完成 Round
      const round = createPendingRoundFixture('你好');
      store.save(round);

      const completed = completeRoundFixture(round, '你好！有什么可以帮你的？');
      store.save(completed);

      // 获取并验证
      const retrieved = store.getById(round.id);
      expect(retrieved?.status).toBe('complete');
      expect(retrieved?.assistantMessage?.content).toBe('你好！有什么可以帮你的？');
      expect(retrieved?.completedAt).toBeDefined();
      // 摘要关联不落 Round：ID 由 roundSummaryGenerator 按 roundId 独立构造，Round 侧无反向指针
      expect(retrieved && 'summaryId' in retrieved).toBe(false);
    });

    it('应该批量获取问答闭环', () => {
      // 创建多个 Round
      const round1 = createPendingRoundFixture('第一个问题');
      const round2 = createPendingRoundFixture('第二个问题');
      const round3 = createPendingRoundFixture('第三个问题');

      store.save(round1);
      store.save(round2);
      store.save(round3);

      // 批量获取
      const results = store.getByIds([round1.id, round3.id]);
      expect(results).toHaveLength(2);
      expect(results[0]!.id).toBe(round1.id);
      expect(results[1]!.id).toBe(round3.id);
    });

    it('应该跳过批量获取中不存在的 ID', () => {
      const round1 = createPendingRoundFixture('存在的');
      store.save(round1);

      // 包含不存在的 ID
      const results = store.getByIds([round1.id, '不存在的-id']);
      expect(results).toHaveLength(1);
      expect(results[0]!.id).toBe(round1.id);
    });

    it('应该列出所有问答闭环', () => {
      const round1 = createPendingRoundFixture('问题1');
      const round2 = createPendingRoundFixture('问题2');

      store.save(round1);
      store.save(round2);

      const all = store.listAll();
      expect(all).toHaveLength(2);
      expect(store.size()).toBe(2);
    });

    it('应该按状态筛选问答闭环', () => {
      // 创建不同状态的 Round
      const pendingRound = createPendingRoundFixture('待处理');
      store.save(pendingRound);

      const completedRound = createPendingRoundFixture('已完成');
      const completed = completeRoundFixture(completedRound, '完成');
      store.save(completed);

      // 按状态筛选
      const pendingList = store.listByStatus('pending');
      const completedList = store.listByStatus('complete');

      expect(pendingList.length).toBeGreaterThanOrEqual(1);
      expect(completedList.length).toBeGreaterThanOrEqual(1);
    });

    it('delete 无引用护栏（引用判定由调用方/会话负责）', () => {
      const round = createPendingRoundFixture('待删除');
      store.save(round);

      // 物理层只负责删除；调用方须先确认该轮已不在任何会话 roundIds 中
      const deleted = store.delete(round.id);
      expect(deleted).toBe(true);
      expect(store.getById(round.id)).toBeNull();
      expect(store.size()).toBe(0);
    });

    it('应该列出孤立的问答闭环（引用集合派生）', () => {
      // 创建孤立 Round（不在任何会话 roundIds 中）
      const round1 = createPendingRoundFixture('孤立1');
      const completed1 = completeRoundFixture(round1, '完成1');
      store.save(completed1);

      // 创建非孤立 Round（在引用集合中）
      const round2 = createPendingRoundFixture('非孤立');
      const completed2 = completeRoundFixture(round2, '完成2');
      referencedIds.add(round2.id);
      store.save(completed2);

      // 列出孤立的
      const orphaned = store.listOrphaned(0); // minAgeMs=0 忽略存活时间
      expect(orphaned.length).toBe(1);
      expect(orphaned[0]!.id).toBe(round1.id);
    });

    it('应该尊重最小存活时间', () => {
      // 创建刚完成的 Round（无会话引用）
      const round = createPendingRoundFixture('新的');
      const completed = completeRoundFixture(round, '新完成');
      store.save(completed);

      // 存活时间设置为 1 小时，应该过滤掉
      const orphaned = store.listOrphaned(60 * 60 * 1000);
      expect(orphaned.length).toBe(0); // 不会被列出
    });

    it('未注入引用真源时 listOrphaned 返回空（宁可不回收）', () => {
      const round = createPendingRoundFixture('无真源');
      store.save(round);
      const bare = new InMemoryRoundStore();
      bare.save(round);
      expect(bare.listOrphaned(0)).toHaveLength(0);
    });

    it('应该忽略不存在的 Round 操作', () => {
      // 获取不存在的 ID
      expect(store.getById('不存在的-id')).toBeNull();

      // 删除不存在的 ID（不报错，返回 false）
      expect(store.delete('不存在的-id')).toBe(false);
    });

    it('应该支持清空操作', () => {
      const round = createPendingRoundFixture('测试');
      store.save(round);
      expect(store.size()).toBe(1);

      store.clear();
      expect(store.size()).toBe(0);
    });
  });

  describe('processEvents 过程事件透传', () => {
    it('应该完整透传保存的 processEvents（含 seq 顺序与各类型 payload）', () => {
      // 构造一轮完整的过程事件（meta 首条 → thinking → tool_start → metrics 末条）
      const round = createPendingRoundFixture('你好');
      const completed = completeRoundFixture(round, '你好！');
      const events: ProcessEvent[] = [
        {
          type: 'meta',
          seq: 1,
          ts: '2026-08-28T00:00:00.000Z',
          payload: { role: '文档设计师', llm: 'deepseek-chat' },
        },
        {
          type: 'thinking',
          seq: 2,
          ts: '2026-08-28T00:00:01.000Z',
          payload: { phase: 'processing' },
        },
        {
          type: 'tool_start',
          seq: 3,
          ts: '2026-08-28T00:00:02.000Z',
          payload: { toolCallId: 'tc1', name: 'read_file', args: '{"path":"a.md"}' },
        },
        {
          type: 'tool_result',
          seq: 4,
          ts: '2026-08-28T00:00:03.000Z',
          payload: { toolCallId: 'tc1', name: 'read_file', ok: true, summary: '读取成功' },
        },
        {
          type: 'metrics',
          seq: 5,
          ts: '2026-08-28T00:00:04.000Z',
          payload: {
            durationMs: 4000,
            tokenIn: 100,
            tokenOut: 200,
            toolFailureCount: 0,
            success: true,
          },
        },
      ];
      completed.processEvents = events;
      store.save(completed);

      // 找回后事件完整且顺序一致
      const retrieved = store.getById(completed.id);
      expect(retrieved?.processEvents).toHaveLength(5);
      expect(retrieved?.processEvents?.map((e) => e.type)).toEqual([
        'meta',
        'thinking',
        'tool_start',
        'tool_result',
        'metrics',
      ]);
      expect(retrieved?.processEvents?.[0]).toEqual(events[0]);
      expect(retrieved?.processEvents?.[4]).toEqual(events[4]);
    });

    it('缺省 processEvents（pending 轮无过程数据），不渲染 round-block', () => {
      const round = createPendingRoundFixture('用户问题');
      store.save(round);

      const retrieved = store.getById(round.id);
      expect(retrieved?.processEvents).toBeUndefined();
    });

    it('增量变更 processEvents（Write-once 前宿主追加）后重新保存可覆盖', () => {
      // 模拟宿主流结束后的「读 Round → 附加 processEvents → save」写入路径
      const round = createPendingRoundFixture('问题');
      const completed = completeRoundFixture(round, '回答');
      store.save(completed);

      const current = store.getById(completed.id)!;
      current.processEvents = [
        {
          type: 'meta',
          seq: 1,
          ts: '2026-08-28T00:00:00.000Z',
          payload: { role: 'AI', llm: 'deepseek-chat' },
        },
        {
          type: 'aborted',
          seq: 2,
          ts: '2026-08-28T00:00:01.000Z',
          payload: { reason: 'User cancelled the conversation' },
        },
      ];
      store.save(current);

      const retrieved = store.getById(completed.id);
      expect(retrieved?.processEvents?.map((e) => e.type)).toEqual(['meta', 'aborted']);
    });
  });

  describe('evidence 裁决证据透传', () => {
    it('应该完整透传保存的 evidence（按序、含 coverage/request payload）', () => {
      // 悬案取证轨：证据消费方是人工/抽样裁决，随 Round 整对象持久化
      const round = createPendingRoundFixture('你好');
      const completed = completeRoundFixture(round, '你好！');
      completed.evidence = [
        {
          type: 'empty_response',
          ts: '2026-08-28T00:00:01.000Z',
          meetingRound: true,
          payload: { iteration: 1, thinkingChars: 0, attempts: 3 },
        },
        {
          type: 'ledger_stub_echo',
          ts: '2026-08-28T00:00:02.000Z',
          meetingRound: false,
          payload: {
            path: 'docs/a.md',
            coverage: { coverStart: 1, coverEnd: 3, totalLines: 10 },
            request: { limit: 5 },
          },
        },
      ];
      store.save(completed);

      const retrieved = store.getById(completed.id);
      expect(retrieved?.evidence).toHaveLength(2);
      expect(retrieved?.evidence?.map((e) => e.type)).toEqual([
        'empty_response',
        'ledger_stub_echo',
      ]);
      expect(retrieved?.evidence?.[1]).toEqual(completed.evidence[1]);
    });

    it('缺省 evidence（无证据轮零冗余）', () => {
      const round = createPendingRoundFixture('用户问题');
      store.save(round);

      const retrieved = store.getById(round.id);
      expect(retrieved?.evidence).toBeUndefined();
    });
  });

  describe('辅助函数', () => {
    it('应该生成唯一的 Round ID', () => {
      const id1 = generateRoundId();
      const id2 = generateRoundId();

      expect(id1.startsWith('round-')).toBe(true);
      expect(id2.startsWith('round-')).toBe(true);
      expect(id1).not.toBe(id2); // 唯一
    });

    it('应该生成唯一的消息 ID', () => {
      const id1 = generateMessageId();
      const id2 = generateMessageId();

      expect(id1.startsWith('msg-')).toBe(true);
      expect(id1).not.toBe(id2);
    });

    it('应该创建 pending Round', () => {
      const round = createPendingRoundFixture('测试消息');

      expect(round.id).toBeDefined();
      expect(round.status).toBe('pending');
      expect(round.userMessage.content).toBe('测试消息');
      expect(round.userMessage.role).toBe('user');
      expect(round.createdAt).toBeDefined();
    });

    it('应该完成 Round', () => {
      const round = createPendingRoundFixture('用户问题');
      const completed = completeRoundFixture(round, 'AI 回答', { input: 10, output: 20 });

      expect(completed.status).toBe('complete');
      expect(completed.assistantMessage?.content).toBe('AI 回答');
      expect(completed.assistantMessage?.tokenUsage?.input).toBe(10);
      expect(completed.assistantMessage?.tokenUsage?.output).toBe(20);
      expect(completed.completedAt).toBeDefined();
      // Round 不持有摘要反向指针（summaryId 字段已删除）
      expect('summaryId' in completed).toBe(false);
    });
  });
});

// ══════════════════════════════════════════════════════════════
// 判据单源守卫：「轮是否已收场」只许走 isRoundSettled
// ══════════════════════════════════════════════════════════════
//
// 背景：中断/失败轮的状态是 'interrupted' 而非 complete，各处**自写**的
// `status === 'complete'` 会静默改行为——中断轮的 assistantMessage 被排除出会话视图与
// LLM 历史（`ISessionStore.loadMessages` 是 `restoreHistory` 的唯一上游），违背定案
// `docs/architecture/step-atomic-persistence.md §一·五`「中断轮可作后续上下文」。
// 逐处补 `|| 'interrupted'`（并列 = 腐化）不可取，判据必须单源；本守卫防其再散开。

/**
 * 剥离行尾注释，返回该行的**代码部分**（保守处理单/双/反引号字符串，识别引号外的首个 `//`）。
 *
 * 为什么必须剥：判据行可能被「行尾注释」形态注释掉，如 `assistant: undefined, // <旧判据>`——
 * 此时该行**不再消费**判据，但豁免片段文本仍在行内，`includes` 会通过 → 静默放行。
 * 变异验证实测到该假阴性（改注释后守卫仍全绿），故所有判定一律用代码部分。
 */
function stripTrailingLineComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\')
        i++; // 转义字符跳过（防误判引号闭合）
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') return line.slice(0, i);
  }
  return line;
}

describe('isRoundSettled 判据单源守卫', () => {
  /**
   * 豁免清单（每条必须给出「为何不是收场判据」的理由，不得为省事豁免）
   *
   * **按行内容精确匹配**豁免，而非整文件 / 行号：
   * - 整文件豁免 = 该文件其余位置再自写判据可蒙混过关（chatPanel 是宿主最大文件，口子最宽）；
   * - 行号豁免 = 无关改动导致漂移时误红。
   * 并有「僵尸豁免」闭环：豁免片段必须在目标文件中真实存在，判据删改后仍在 = 敞开的后门。
   *
   * - **渲染分流**判据「是否挂/取 assistant 正文」，回答的是「怎么画」而非「是否已收场」。
   *   消费点（2026-10-28 订正）：**只剩 `chatView.renderReplayRound` 第 4 步**一处。
   *   另一个原消费点 `chatPanel.collectHistoryMessages` 已连同渲染逻辑外置到
   *   `helpers/occupancyHistory.ts`，且在那里**改用内核 `isRoundSettled()`** ——
   *   这正是「能调用单点判据时不自写同级比较」的正确方向：宿主持的唯一职责是调用，不是重写。
   *   中断轮**可能确有** assistantMessage（`appendInterrupted` 有恢复
   *   文本即写，来源 = narrate 拼接 / 运行期 streamResult.content），不挂正文的真正理由 =
   *   **同源去双份**（该文本与 processEvents 平铺区内容相同）。替换为 isRoundSettled 会让中断轮
   *   也挂正文、反而制造双份，语义与收场判据不同，故保留。
   *   注：片段按**当前代码形态**登记（条件顺序 + 变量名参与匹配），无关重排会使其失配——失配是
   *   提示「去确认这行是否仍是渲染分流」，不是提示「换更宽的片段」。
   */
  const ALLOWED_LINES: Record<string, string[]> = {
    // ⚠️ `chatPanel.ts` 的原豁免于 2026-10-28 被本守卫的**闭环二（僵尸豁免）**判定删除：
    // 那段渲染分流随「轮次 → 占用消息」逻辑被外置到 `helpers/occupancyHistory.ts`，
    // 且外置后**改用内核 `isRoundSettled()`**（宿主不应重抄收场判据）⇒ 该豁免失去目标。
    // 留在表里 = 一张空白通行证（该文件下次自写同类判据会被静默放行），故必须随之摘除。
    'hosts/memora-vscode/src/webview/scripts/chatView.ts': [
      "(r.status === 'complete' || r.live) && r.assistantMessage?.content",
      // 重放渲染的终态光标分流：complete 轮正文落「已完成」态（setCursorStatus），回答
      // 「怎么画光标」而非「是否已收场」——变量化命名（settledReplay）使豁免片段自带辨识度
      "const settledReplay = r.status === 'complete';",
    ],
  };

  // 守卫自身的「测量工具」先自证（纪律：先验证测量工具本身，再信它的结论）
  it('stripTrailingLineComment：剥行尾注释，但保留引号内的 //', () => {
    expect(stripTrailingLineComment("const x = 1; // status === 'complete'")).toBe('const x = 1; ');
    expect(stripTrailingLineComment("const u = 'https://a'; y")).toBe("const u = 'https://a'; y");
    expect(stripTrailingLineComment('const u = "a\\"//b"; y')).toBe('const u = "a\\"//b"; y');
    expect(stripTrailingLineComment('const s = `a//b`; y')).toBe('const s = `a//b`; y');
    expect(stripTrailingLineComment('const x = 1;')).toBe('const x = 1;');
  });

  it("生产代码中不得自写 status ==/!= /=== /!== 'complete' 收场判据（豁免须登记理由）", () => {
    const roots = ['src', 'hosts/memora-vscode/src'];
    // 只认比较运算，不匹配写点（`status: 'complete'` 是 appendAssistant 的合法落盘）
    // 单 / 双引号都认：本项目 singleQuote 仅为 prettier 约定，而 prettier **不进门禁**——
    // 只认单引号等于留一条静默逃逸缝（`status === "complete"` 同样绕开了 isRoundSettled）。
    // 已知未覆盖：解构别名（`const { status: st } = round` 之后写 `st === 'complete'`）——
    // 别名无法静态可靠判定，强行放宽会引入假红。缺口登记在此，不做无效加固。
    const forbidden = /status\s*(?:===|!==|==|!=)\s*['"]complete['"]/;
    const hits: string[] = [];
    /** isRoundSettled 定义体出现次数：判据必须**恰好定义一处**（与上方豁免互为闭环，防豁免被滥用） */
    let settledDefCount = 0;
    /** isRoundSuccessful 定义体出现次数：成功判据同样必须恰好定义一处 */
    let successDefCount = 0;
    /** 两个判据的定义体都在豁免区内（判据自身当然要写那个比较） */
    const DEF_STARTS = ['export function isRoundSettled', 'export function isRoundSuccessful'];
    /** 实际用到的豁免条目（用于末尾「僵尸豁免」闭环：登记了却没命中 = 判据已变质而豁免仍在） */
    const usedAllowed = new Set<string>();

    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          // 测试自身与依赖不参与（守卫只约束生产代码）
          if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
          walk(full);
          continue;
        }
        if (!entry.name.endsWith('.ts')) continue;
        const rel = full.split(sep).join('/');
        const allowedHere = ALLOWED_LINES[rel] ?? [];
        // 定义体豁免按「行区间」而非「整文件」给出——否则该文件内其余位置再自写判据就能蒙混过关
        let insideDef = false;
        readFileSync(full, 'utf8')
          .split(/\r?\n/)
          .forEach((line, i) => {
            const defStart = DEF_STARTS.find((start) => line.startsWith(start));
            if (defStart) {
              if (defStart.endsWith('isRoundSettled')) settledDefCount += 1;
              else successDefCount += 1;
              insideDef = true;
              return;
            }
            if (insideDef) {
              if (line === '}') insideDef = false;
              return;
            }
            const code = line.trim();
            // 判定一律用「剥掉行尾注释后的代码部分」——否则 `x, // <被判据>` 形态会被静默放行
            const codePart = stripTrailingLineComment(line);
            // 跳过整行注释（SSOT 文档本身会引用该反模式作为反面说明）
            if (code.startsWith('*') || code.startsWith('//') || code.startsWith('/*')) return;
            if (!forbidden.test(codePart)) return;
            // 行内容精确豁免：仅当该行**正是**登记过的渲染分流判据才放行——同文件新增另一处
            // 自写判据仍会命中（这是把豁免从「整文件」收窄到「行」的全部意义）
            const allowedHit = allowedHere.find((allowed) => codePart.includes(allowed));
            if (allowedHit !== undefined) {
              usedAllowed.add(`${rel}::${allowedHit}`);
              return;
            }
            hits.push(`${rel}:${i + 1} → ${code}`);
          });
      }
    };
    for (const root of roots) walk(root);

    // 失败时 hits 直接指出「哪个文件哪一行」——断言口径 = 不变量本身（判据单源），非装饰
    expect(hits).toEqual([]);
    // 闭环一：判据定义必须唯一（0 = 判据被删/改名，>1 = 又长出并列判据）
    expect(settledDefCount).toBe(1);
    expect(successDefCount).toBe(1);
    // 闭环二：豁免表不得留僵尸——登记片段必须在目标文件中真实存在。判据被改写/删除而豁免仍在，
    // 等于敞开的后门：该位置下次自写同类判据会被静默放行，而豁免理由已与事实脱节。
    const zombieAllowed: string[] = [];
    for (const [relPath, allowedList] of Object.entries(ALLOWED_LINES)) {
      const text = readFileSync(relPath, 'utf8');
      for (const allowed of allowedList) {
        if (!text.includes(allowed)) zombieAllowed.push(`${relPath} :: ${allowed}`);
      }
    }
    expect(zombieAllowed).toEqual([]);
    // 闭环三：登记了却零命中 = 该片段存在但已不被判据行消费（如判据被注释掉）——豁免须与
    // 活跃判据一一对应，否则「豁免」变成了对该文件的一张空白通行证
    const unusedAllowed: string[] = [];
    for (const [relPath, allowedList] of Object.entries(ALLOWED_LINES)) {
      for (const allowed of allowedList) {
        if (!usedAllowed.has(`${relPath}::${allowed}`)) {
          unusedAllowed.push(`${relPath}::${allowed}`);
        }
      }
    }
    expect(unusedAllowed).toEqual([]);
  });
});

describe('judgeRoundDelivery（证据面交付完整性，8.0.0）', () => {
  /** 最小证据条目（字段按 RoundEvidenceEvent 的真实形状给，不造假 payload） */
  const stepLimit = {
    type: 'step_limit_reached' as const,
    ts: '2026-12-17T00:00:00.000Z',
    meetingRound: false,
    payload: { iteration: 3, limit: 3 },
  };
  const truncated = {
    type: 'output_truncated' as const,
    ts: '2026-12-17T00:00:01.000Z',
    meetingRound: false,
    payload: { iteration: 2, thinkingChars: 0, contentChars: 12, attempts: 1 },
  };
  const deliveryFailed = {
    type: 'delivery_failed' as const,
    ts: '2026-12-17T00:00:02.000Z',
    meetingRound: false,
    payload: { reason: 'empty-response' as const },
  };

  it('complete 且无「没给完」证据 → delivered', () => {
    expect(judgeRoundDelivery({ status: 'complete' })).toBe('delivered');
  });

  it('撞顶（step_limit_reached）→ step-limit，且不判失败', () => {
    expect(judgeRoundDelivery({ status: 'complete', evidence: [stepLimit] })).toBe('step-limit');
  });

  it('输出截断（output_truncated）→ truncated', () => {
    expect(judgeRoundDelivery({ status: 'complete', evidence: [truncated] })).toBe('truncated');
  });

  it('两因并存 → step-limit（撞顶优先；步数用尽比「这一次说短了」更接近交付停点）', () => {
    expect(judgeRoundDelivery({ status: 'complete', evidence: [truncated, stepLimit] })).toBe(
      'step-limit',
    );
  });

  it('用户主动中断（interrupted 且无交付失败证据）→ not-complete，其它证据不改判', () => {
    expect(judgeRoundDelivery({ status: 'interrupted', evidence: [truncated] })).toBe(
      'not-complete',
    );
  });

  it('交付失败（error 或旧盘 interrupted + delivery_failed）→ delivery-failed，不被吞进 not-complete', () => {
    // 当前失败轮落 error，旧盘面可能是 interrupted；两者都只有证据面能标出「交付失败」档位
    expect(judgeRoundDelivery({ status: 'error', evidence: [deliveryFailed] })).toBe(
      'delivery-failed',
    );
    expect(judgeRoundDelivery({ status: 'error' })).toBe('not-complete');
    expect(judgeRoundDelivery({ status: 'interrupted', evidence: [deliveryFailed] })).toBe(
      'delivery-failed',
    );
    expect(judgeRoundDelivery({ status: 'interrupted' })).toBe('not-complete');
  });

  it('交付失败优先于撞顶/截断（同轮并存时先把「没交出东西」说清）', () => {
    expect(
      judgeRoundDelivery({
        status: 'complete',
        evidence: [stepLimit, truncated, deliveryFailed],
      }),
    ).toBe('delivery-failed');
  });

  it('isRoundDeliveryComplete 与档位一致（delivered 才为真）', () => {
    expect(isRoundDeliveryComplete({ status: 'complete' })).toBe(true);
    expect(isRoundDeliveryComplete({ status: 'complete', evidence: [stepLimit] })).toBe(false);
    expect(isRoundDeliveryComplete({ status: 'interrupted' })).toBe(false);
    expect(isRoundDeliveryComplete({ status: 'error' })).toBe(false);
  });
});

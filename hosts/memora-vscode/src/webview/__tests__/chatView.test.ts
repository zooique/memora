/**
 * chatView 测试 — clear_ok 消息区清理 + 过程事件单形态（v1.5）
 *
 * clear_ok 必须同时清 type=msg 消息与 .round-block 过程块，否则切换历史/清空后
 * 旧过程块残留 DOM。渲染层为单一形态：process_event（运行时增量）与 turn_update
 * （replay:true，RoundView.processEvents 整批）汇入同一 events[]，由 renderRoundBlock
 * 统一渲染（SSOT：无 tool-card / review-block / thought-block 独立卡片）。
 */
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  REAL_ROUND,
  PLAN_SNAPSHOTS,
  buildRealRoundTimeline,
} from './fixtures/realRound-1789565571934.js';
import {
  collectAllBodyText,
  dispatch,
  dispatchTurn,
  mountChatView,
} from './helpers/chatViewTestEnv.js';
// 时间格式化断言与渲染同源（底栏时间 = fmtTime(本轮起点 ts)）
import { fmtTime } from '../helpers/fmtTime.js';
// 断言与真源同源：上限值消费 shared/constants.ts（非字面量复制）
import {
  HOSTED_SENDER_NAME,
  INTERNAL_SEED_SENDER,
  MAX_ASK_ANSWER_CHARS,
  MAX_INPUT_CHARS,
  MAX_PENDING_INTERJECTIONS,
} from '../../shared/constants.js';
import type {
  RoundView,
  BackgroundTaskView,
  ExtensionToWebviewMessage,
} from '../../shared/protocol.js';
import type { InteractiveInputKind } from '@zooique/memora';
import type { ProcessEvent } from '@zooique/memora';
// 草稿页「当前角色」真源 = 内核兜底契约包常量（不硬编码包名，内核改名即随动）
import { BUILTIN_FALLBACK_PACK } from '@zooique/memora';

/**
 * 2b-2b 换真源：发送 `turn_update` 状态快照（按钮语义唯一真源）
 *
 * 换源后按钮语义（loading/icon/title/disabled）只由 `turn_update.state` 驱动，
 * legacy `status` / `pause_pending` 不再参与骨架容器。本辅助统一收口各用例的
 * 驱动消息构造，rounds 取空数组（按钮语义不消费 rounds）。
 */

// ─── 重放驱动辅助：单条 turn_update(replay:true) 承载 rounds ─────────
//
// 会话重放真源为「单条 turn_update，replay:true 且 rounds[] 承载整批轮」（webview 不消费
// 旧 wire 消息）。下列辅助按「构造 RoundView → 单条 turn_update 分发」驱动重放断言，
// 渲染语义对齐 chatView.ts renderReplayRound（见 protocol.ts turn_update 注释）。

/**
 * 构造单轮 RoundView 工厂（重放断言驱动）
 *
 * 各段未显式声明时走空态（无用户输入 / 无正文 / 无过程事件），渲染侧按内容缺省跳过。
 */
function makeRound(over: {
  id?: string;
  user?: { content: string; ts?: string };
  /** 本轮输入来源（缺省 = 旧数据，渲染侧不显示任何标记） */
  origin?: RoundView['origin'];
  /** 发送者名称（仅 hosted 有值；挂到 userMessage.name，2026-11-20 起即盖章唯一来源） */
  senderName?: string;
  assistantLog?: { content: string; ts?: string }[];
  interactiveInputs?: {
    content: string;
    ts?: string;
    kind: InteractiveInputKind;
    question?: string;
    options?: string[];
  }[];
  assistantMessage?: { content: string; ts?: string };
  processEvents?: unknown[];
  /** 裁决证据（web_search 归因三件套等）；缺省 = 无 evidence 字段 */
  evidence?: RoundView['evidence'];
  /** 运行时相位：true = 本流仍在生长（实时 turn 投影用） */
  live?: boolean;
  status?: 'pending' | 'complete' | 'error' | 'interrupted';
}): RoundView {
  const roundId = over.id ?? 'round-x';
  return {
    id: roundId,
    // userMessage 内核必填：无用户输入用例以空 content 占位（renderReplayRound 按 content 跳过渲染）
    userMessage: over.user
      ? {
          id: `${roundId}-user`,
          role: 'user',
          content: over.user.content,
          timestamp: over.user.ts ?? '',
          // 发送者名称复用 RoundMessage.name（历史重放据此渲染「由 X 发送」）
          ...(over.senderName ? { name: over.senderName } : {}),
        }
      : { id: `${roundId}-placeholder-user`, role: 'user', content: '', timestamp: '' },
    // 来源标记：缺省不展开，保持旧数据形状（无 origin 键）
    ...(over.origin ? { origin: over.origin } : {}),
    ...(over.assistantLog
      ? {
          // 前序 assistant 段数组（UI 上与 final 区分，同 roundId 同容器）
          assistantLog: over.assistantLog.map((a, i) => ({
            id: `${roundId}-seg-${i}`,
            role: 'assistant' as const,
            content: a.content,
            timestamp: a.ts ?? '',
          })),
        }
      : {}),
    ...(over.interactiveInputs
      ? {
          // 交互输入行（qa/supplement/timeout），渲染端按 ts 与前序段交织排序
          interactiveInputs: over.interactiveInputs.map((it, i) => ({
            id: `${roundId}-ii-${i}`,
            role: 'user' as const,
            content: it.content,
            timestamp: it.ts ?? '',
            kind: it.kind,
            ...(it.question ? { question: it.question } : {}),
            ...(it.options ? { options: it.options } : {}),
          })),
        }
      : {}),
    ...(over.assistantMessage
      ? {
          // 末段回答（仅 complete 轮挂正文）
          assistantMessage: {
            id: `${roundId}-reply`,
            role: 'assistant' as const,
            content: over.assistantMessage.content,
            timestamp: over.assistantMessage.ts ?? '',
          },
        }
      : {}),
    ...(over.processEvents ? { processEvents: over.processEvents as ProcessEvent[] } : {}),
    ...(over.evidence ? { evidence: over.evidence } : {}),
    ...(over.live ? { live: true } : {}),
    status: over.status ?? 'complete',
    createdAt: over.user?.ts ?? '',
    ...(over.assistantMessage ? { completedAt: over.assistantMessage.ts ?? '' } : {}),
  };
}

/** 分发一条重放快照：单条 turn_update（replay:true，rounds 单轮承载） */
function dispatchReplay(view: RoundView): void {
  dispatch({
    type: 'turn_update',
    rounds: [view],
    state: { phase: 'settled', roundId: view.id, status: view.status },
    replay: true,
  });
}

/** 分发一条重放快照：单条 turn_update（replay:true，rounds 整批承载） */
function dispatchReplayMany(views: RoundView[]): void {
  dispatch({
    type: 'turn_update',
    rounds: views,
    state: {
      phase: 'settled',
      roundId: views[0]?.id ?? '',
      status: views[0]?.status ?? 'complete',
    },
    replay: true,
  });
}

describe('chatView clear_ok 消息区清理', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('发送 ready 通知 extension 会话可安全回放', () => {
    const { postMessage } = mountChatView();
    expect(postMessage).toHaveBeenCalledWith({ type: 'ready' });
  });

  it('chat_role_pack 渲染当前角色到输入区状态行角色徽章（可点跳转，2026-10-13 起）', () => {
    mountChatView();
    const badge = document.getElementById('currentRoleBadge') as HTMLElement;
    // 初始无角色名 → 徽章隐藏
    expect(badge.hidden).toBe(true);

    // 推送当前角色（rolePackSwitched / 会话回放路径）
    dispatch({ type: 'chat_role_pack', rolePack: '文档打磨' });

    // 徽章显示角色显示名（textContent 赋值防注入）
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe('文档打磨');

    // aria-label 动态拼当前角色名（读屏优先于按钮内容，写死文案会丢失「现在是谁」）
    // 断言写英文源键：单测跑默认语言，l10n.t(键) 返回键本身（中文版式由 zh 译文给）
    expect(badge.getAttribute('aria-label')).toBe(
      'Current role: 文档打磨; click to manage role packs',
    );

    // 切回空名 → 徽章重新隐藏
    dispatch({ type: 'chat_role_pack', rolePack: '' });
    expect(badge.hidden).toBe(true);
  });

  it('回落差异常驻显示：unavailableName ⇒ 徽章后缀 + title（切走切回仍可见，N5）', () => {
    mountChatView();
    const badge = document.getElementById('currentRoleBadge') as HTMLElement;
    // 实际激活名先到（chat_role_pack 路径）
    dispatch({ type: 'chat_role_pack', rolePack: 'memora助手' });
    // 记录里请求的包已不可用：宿主判定后下发差异，webview 只显示
    dispatch({
      type: 'chat_role_packs',
      packs: [],
      activeName: 'memora助手',
      unavailableName: '已删除的角色包',
    });
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe('memora助手(the former "已删除的角色包" is unavailable)');
    expect(badge.getAttribute('aria-label')).toContain('Role pack "已删除的角色包" is unavailable');

    // 差异消失（正常推送）⇒ 后缀撤下，不残留上一次会话的标记
    dispatch({ type: 'chat_role_packs', packs: [], activeName: 'memora助手' });
    expect(badge.textContent).toBe('memora助手');
    expect(badge.getAttribute('aria-label')).not.toContain('is unavailable');
  });

  it('角色徽章点击 → post open_settings_tab(roles)（导航到设置面板角色选项卡，切换逻辑不走本路径）', () => {
    const { postMessage } = mountChatView();
    const badge = document.getElementById('currentRoleBadge') as HTMLButtonElement;
    badge.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'open_settings_tab', tab: 'roles' });
  });

  it('小组会议图标单例幂等：chat_role_pack 重复到达不重复创建（身份即单例引用，非字符串复查找回）', () => {
    mountChatView();
    const icons = () => document.querySelectorAll('.team-meeting-icon');

    // 无队伍 → 懒创建不触发，不渲染图标（不白占 DOM）
    dispatch({ type: 'chat_role_pack', rolePack: '共鸣小说家' });
    expect(icons()).toHaveLength(0);

    // 带队伍推送 → 创建 1 个图标并显示，tooltip 给出组长/组员
    const team = { leader: '共鸣小说家', members: ['编辑', '评论家'] };
    dispatch({ type: 'chat_role_pack', rolePack: '共鸣小说家', team });
    expect(icons()).toHaveLength(1);
    const icon = icons()[0] as HTMLElement;
    expect(icon.parentElement?.classList.contains('composer-status')).toBe(true);
    expect(icon.hidden).toBe(false);
    expect(icon.title).toContain('Leader: 共鸣小说家');
    expect(icon.title).toContain('Members: 编辑 · 评论家');

    // 点击 → 输入框填充「小组会议：」前缀（启动小组会议的唯一交互入口）
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '讨论选题';
    (icon as HTMLButtonElement).click();
    expect(input.value).toBe('Team meeting: 讨论选题');

    // 回归（启动时 replaySession + 装配后补推各推一次）→ 复用同一元素，不得出现第 2 个图标
    dispatch({ type: 'chat_role_pack', rolePack: '共鸣小说家', team });
    dispatch({ type: 'chat_role_pack', rolePack: '共鸣小说家', team });
    expect(icons()).toHaveLength(1);
    expect(icon.isConnected).toBe(true);

    // 队员名单变化 → 复用同一元素，仅刷新 tooltip
    dispatch({
      type: 'chat_role_pack',
      rolePack: '共鸣小说家',
      team: { leader: '共鸣小说家', members: ['校对'] },
    });
    expect(icons()).toHaveLength(1);
    expect(icons()[0]).toBe(icon);
    expect(icon.title).toContain('Members: 校对');

    // 队伍清空（切到非组长 / 无队伍）→ 隐藏但保留单例（再次推送仍复用）
    dispatch({ type: 'chat_role_pack', rolePack: '共鸣小说家' });
    expect(icon.hidden).toBe(true);
    expect(icons()).toHaveLength(1);
    dispatch({ type: 'chat_role_pack', rolePack: '共鸣小说家', team });
    expect(icon.hidden).toBe(false);
    expect(icons()).toHaveLength(1);
  });

  it('输入框文本翻转 → 上行 composer_state（翻转才发，不按键级刷帧）', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    const composerCalls = (): unknown[] =>
      postMessage.mock.calls
        .map((call) => call[0] as { type?: string })
        .filter((msg) => msg?.type === 'composer_state');

    // 有字 → true；同一状态再来一帧也不重复上行
    input.value = '在吗';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new Event('input'));
    expect(composerCalls()).toEqual([{ type: 'composer_state', hasText: true }]);

    // 清空 → 翻回 false（宿主据此恢复「可唤醒」判据）
    input.value = '';
    input.dispatchEvent(new Event('input'));
    expect(composerCalls()).toEqual([
      { type: 'composer_state', hasText: true },
      { type: 'composer_state', hasText: false },
    ]);
  });

  it('clear_ok 同时清空 .msg 与 .round-block 残留，并恢复空状态', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;
    const emptyState = document.getElementById('emptyState') as HTMLElement;

    // 预先塞入一条消息 + 过程折叠区（模拟历史回放后残留）
    const msg = document.createElement('div');
    msg.className = 'msg assistant';
    messages.appendChild(msg);
    const block = document.createElement('details');
    block.className = 'round-block';
    messages.appendChild(block);
    expect(messages.querySelectorAll('.msg, .round-block')).toHaveLength(2);

    dispatch({ type: 'clear_ok' });

    // 消息与过程折叠区都必须被清空，且空状态提示恢复显示
    expect(messages.querySelectorAll('.msg, .round-block')).toHaveLength(0);
    expect(emptyState.hidden).toBe(false);
  });

  it('clear_ok 保留 #emptyState 占位（不整段清空 messages）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;
    dispatch({ type: 'clear_ok' });
    // 占位节点不被删除，仅消息类节点被清理
    expect(messages.querySelector('#emptyState')).not.toBeNull();
  });

  it('self_review 过程事件进入 round-block § 自审查输出（v1.5 单形态）', () => {
    mountChatView();
    // meta 开新轮 → 正文块（挂载 round-block）→ 自审查过程事件 → 收尾渲染
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '回答' });
    dispatch({
      type: 'process_event',
      event: { type: 'self_review', seq: 2, ts: '', payload: {} },
    });
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(rb).not.toBeNull();
    expect(rb.textContent).toContain('Self-review verdict');
    // summary 也有审查计数
    expect(rb.textContent).toContain('Reviews: 1');
  });

  it('流式 chunk 与 process_event 交错后仍追加到同一条 assistant 消息（P0-1 锚点）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    // 模拟「文本 → 工具过程事件 → 文本」循环：过程事件到达不应拆散同一条回复
    dispatch({ type: 'chunk', content: '思考第一段' });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 1,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', args: '{}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 2,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', ok: true, summary: 'ok' },
      },
    });
    dispatch({ type: 'chunk', content: '思考第二段' });
    dispatch({ type: 'chunk', content: '思考第三段' });
    // 流式结束（触发最终收敛渲染，节流渲染未到时也由 done 兜底）
    dispatch({ type: 'done' });

    // 同一条回复应只有一条 assistant 消息，三段文本拼接在其内
    const assistants = messages.querySelectorAll('.msg.assistant');
    expect(assistants).toHaveLength(1);
    // 多段模式：正文可能拆分到多个 .msg-content 段，取所有 body 文本拼接（SSOT 断言结构无关）
    expect(collectAllBodyText(assistants[0])).toBe('思考第一段思考第二段思考第三段');
  });

  it('暂停→继续全时序：resume 的 meta 不建新骨架，chunk 原位续写暂停块（双块分裂防回归）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    // ① 首轮生成：meta 建骨架 + 首段正文（roundId r1）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '暂停前正文', roundId: 'r1' });
    // ② 暂停：记录暂停块锚点（activeAssistantEl 存为 pausedAssistantEl）
    dispatch({ type: 'paused' });
    // ③ resume 后 host 重新 emit meta（真实链路 consumeFlow 每次 runFlow 重发 meta，
    //    pausedResume 分支须不建骨架、保留锚点——若无条件 prepareFlowShell 建块 B，会劫持
    //    后续 chunk → 视觉上两个独立 LLM 回答（坑））
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 2, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    // ④ resume 后首 text chunk（同 roundId）：应原位续写暂停块，不新建第 2 块
    dispatch({ type: 'chunk', content: '暂停后正文', roundId: 'r1' });
    dispatch({ type: 'done', roundId: 'r1' });

    // 同一问答闭环只有一个 assistant 块，两段正文拼接缝合
    const assistants = messages.querySelectorAll('.msg.assistant');
    expect(assistants).toHaveLength(1);
    expect(collectAllBodyText(assistants[0])).toBe('暂停前正文暂停后正文');
  });

  it('暂停后中断（interrupted）：清暂停锚点，下轮新闭环 meta 正常建骨架（对称雷防回归）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    // ① 首轮：meta + 正文（roundId r1）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '暂停前半', roundId: 'r1' });
    // ② 暂停 → 中断（用户放弃暂停态，直接停止）
    dispatch({ type: 'paused' });
    dispatch({ type: 'interrupted', roundId: 'r1' });
    // ③ 新闭环：user（无 kind，新问题）+ meta + chunk —— 应新建骨架块（锚点已清，不残留续写）
    dispatch({ type: 'user', text: '新问题', ts: '2026-09-07T10:00:00.000Z' });
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 3, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '新回答', roundId: 'r2' });
    dispatch({ type: 'done', roundId: 'r2' });

    // 两块各自独立：暂停前的半截块（收尾）+ 新闭环新块（不误续写到旧暂停块）
    const assistants = messages.querySelectorAll('.msg.assistant');
    expect(assistants).toHaveLength(2);
    // 第二个块 = 新回答（未拼接旧正文）
    expect(collectAllBodyText(assistants[1])).toBe('新回答');
  });

  it('暂停态补充输入：user(kind=supplement) → resume meta 分块续接（SSOT 收窄 2026-09-08：与重放穿插同构）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    // ① 首轮生成：meta 建骨架 + 首段正文（roundId r1）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '暂停前正文', roundId: 'r1' });
    // ② 暂停
    dispatch({ type: 'paused' });
    // ③ 暂停态补充输入（宿主 handleSend paused 分支：post user(kind=supplement) + resumeExecution(input)）
    dispatch({
      type: 'user',
      text: '补充：成本标准改 <¥0.5',
      ts: '2026-09-07T11:00:00.000Z',
      kind: 'supplement',
    });
    // ④ resume 重发 meta——交互 resume 一律原位续写同回合：pausedResume 判定优先
    //   （无 `!interactiveRowInserted` 门控），补充行作 turn 内过程、不进续接骨架分块
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 2, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    // ⑤ resume 后正文 chunk（同 roundId）：原位续写原暂停块（单一折叠块语义，与重放整 round 折叠同构）
    dispatch({ type: 'chunk', content: '已按补充调整成本标准', roundId: 'r1' });
    // done 收敛：单一折叠块重渲染（流式渲染 150ms 节流，断言放 done 后读全量聚合）
    dispatch({ type: 'done', roundId: 'r1' });
    // 补充行作 turn 内过程随折叠块折入，正文原位续写合并为单块
    const assistants = messages.querySelectorAll('.msg.assistant');
    expect(assistants).toHaveLength(1);
    expect(collectAllBodyText(assistants[0])).toBe('暂停前正文已按补充调整成本标准');
    const qaRow = messages.querySelector('.round-block__input') as HTMLElement;
    expect(qaRow).not.toBeNull();
  });

  it('error 后可继续：补充行已插 → resume 前 error → 再 resume 原位续写（2026-09-15 方案 C 撤销分块门控）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    // ① 首轮正文（roundId r1）→ 块1（activeAssistantEl=块1）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '前序正文', roundId: 'r1' });
    // ② 暂停（置 pausedAssistantEl=块1）
    dispatch({ type: 'paused' });
    // ③ 暂停态补充输入（交互行上屏，无骨架——resume 尚未开始）
    dispatch({ type: 'user', text: '补充', ts: '2026-09-07T11:05:00.000Z', kind: 'supplement' });
    // ④ resume 流启动即失败（宿主 runFlow 同步抛错路径：error 在 meta 前到达）——
    //    error 属可恢复中断
    dispatch({ type: 'error', message: 'boom' });
    // ⑤ 用户再次继续 → resume meta：无分块门控 → pausedResume 原位续写原暂停块
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 2, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '错误后续写', roundId: 'r1' });
    // done 收敛：单一折叠块重渲染（流式渲染 150ms 节流，断言放 done 后读全量聚合）
    dispatch({ type: 'done', roundId: 'r1' });
    // 块1 被原位续写合并
    const assistants = messages.querySelectorAll('.msg.assistant');
    expect(assistants.length).toBe(1);
    expect(collectAllBodyText(assistants[0])).toBe('前序正文错误后续写');
    const qaRow = messages.querySelector('.round-block__input') as HTMLElement;
    expect(qaRow).not.toBeNull();
  });

  it('暂停补充后再追问：补充轮原位续写、下轮不误续写（2026-09-15 方案 C：resumePending 已消费）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    // ① 首轮：meta + 正文（roundId r1）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '第一段', roundId: 'r1' });
    // ② 暂停 → 补充输入（置 resumePending）
    dispatch({ type: 'paused' });
    dispatch({ type: 'user', text: '补充', ts: '2026-09-07T11:01:00.000Z', kind: 'supplement' });
    // ③ resume meta：pausedResume 优先原位续写（消费 resumePending，不建续接骨架）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 2, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '续写', roundId: 'r1' });
    dispatch({ type: 'done', roundId: 'r1' });
    // ④ 新闭环（无 kind）：真新轮应清空锚点建新骨架（不受残留 resumePending 影响）
    dispatch({ type: 'user', text: '新问题', ts: '2026-09-07T11:02:00.000Z' });
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 3, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '新回答', roundId: 'r2' });
    dispatch({ type: 'done', roundId: 'r2' });

    // 补充轮合并为 1 块（原位续写→单一折叠块语义）、新问题独立建块不误续写
    const assistants = messages.querySelectorAll('.msg.assistant');
    expect(assistants).toHaveLength(2);
    expect(collectAllBodyText(assistants[0])).toBe('第一段续写');
    expect(collectAllBodyText(assistants[1])).toBe('新回答');
  });

  it('ask_user 问答：paused → QA 行 → resume meta 原位续写（QA 作 turn 内过程，2026-09-15 方案 C）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    // ① 提问前正文：meta 建骨架 + 首段正文（roundId r1）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '提问前正文', roundId: 'r1' });
    // ② LLM 调用 ask_user 暂停 → 复答条挂出（输入区上方渲染，此处省略交互 DOM）
    dispatch({ type: 'paused' });
    // ③ 用户回答：宿主 post user(kind=question-answer)（运行时无 question 回顾行，仅回答行）
    dispatch({
      type: 'user',
      text: '选方案 A',
      ts: '2026-09-07T12:00:00.000Z',
      kind: 'question-answer',
      roundId: 'r1',
    });
    // ④ resume 重发 meta——pausedResume 优先原位续写（不移除 QA 锚、不开续接骨架分块）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 2, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    // ⑤ resume 后正文 chunk（同 roundId）：原位续写原暂停块（单一折叠块语义，与重放整 round 折叠同构）
    dispatch({ type: 'chunk', content: '已按方案 A 执行完毕', roundId: 'r1' });
    // done 收敛：单一折叠块重渲染（流式渲染 150ms 节流，断言放 done 后读全量聚合）
    dispatch({ type: 'done', roundId: 'r1' });
    // 单一连续正文块 + QA 行作 turn 内过程随折叠块折入（不分段）
    const assistants = messages.querySelectorAll('.msg.assistant');
    expect(assistants).toHaveLength(1);
    expect(collectAllBodyText(assistants[0])).toBe('提问前正文已按方案 A 执行完毕');
    // 你答行进入本轮折叠块（过程位，随折叠折入）
    const qaRow = messages.querySelector('.round-block__input') as HTMLElement;
    expect(qaRow).not.toBeNull();
    expect(qaRow.querySelector('.round-block__input-tag')?.textContent).toBe('You answered');
  });

  it('同轮连环 ask：resume 无正文再问 → 第二轮 QA 恒插第一轮后（运行时=重放 ts 序，2026-09-09 T2）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    // ① 首段正文 + 首次 ask 挂起（块A 暂停锚，roundId r1）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '第一问前正文', roundId: 'r1' });
    dispatch({ type: 'paused' });
    // ② 第一答（带 question → 「问」行 + 「你答」折叠块）
    dispatch({
      type: 'user',
      text: '选方案 A',
      ts: '2026-09-08T10:00:00.000Z',
      kind: 'question-answer',
      roundId: 'r1',
      question: '选哪个方案？',
      options: ['方案 A', '方案 B'],
    });
    // ③ resume：meta → 续接骨架挂第一问答对之后；LLM 无正文、直接二次 ask_user 再挂起
    //    （骨架空正文，二次回答提交时被 user 分支移除 → activeAssistantEl 回退块A = 倒挂根源）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 2, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'paused' });
    // ④ 第二答（同样带 question）——第二轮 QA 对不得被顶到第一轮之前（锁顺序）
    dispatch({
      type: 'user',
      text: '选方案 B',
      ts: '2026-09-08T10:01:00.000Z',
      kind: 'question-answer',
      roundId: 'r1',
      question: '确认改为 B？',
      options: ['方案 B', '方案 A'],
    });
    // 运行时形态（done 前）：第二轮 QA 条目必须归属本轮 process-flow 过程容器、紧跟第一轮之后——
    // 不得因 assistant 锚回退/失效散落消息流层（形态甲：QA 按 ts 归位过程容器，SSOT 无第二渲染体系）
    const flowRun = document.querySelector<HTMLElement>('.process-flow');
    expect(flowRun).not.toBeNull();
    const flowInputsRun = flowRun
      ? Array.from(flowRun.querySelectorAll<HTMLElement>('.round-block__input'))
      : [];
    expect(flowInputsRun).toHaveLength(2);
    const strayRun = Array.from(messages.children).filter(
      (el) => el instanceof HTMLElement && el.classList.contains('round-block__input'),
    );
    expect(strayRun).toHaveLength(0);

    // ⑤ resume → 续跑正文 → done
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 3, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '已按方案 B 继续', roundId: 'r1' });
    dispatch({ type: 'done', roundId: 'r1' });

    // 期望 = 重放 ts 交织序：[块A] → 条目1（问1+你答1）→ 条目2（问2+你答2）→ [正文续接]（运行时=重放同构）
    // 形态甲：问行+答行合并为单条目（.round-block__input 内含 .input-q 回顾行），按 ts 归位
    const inputs = Array.from(document.querySelectorAll<HTMLElement>('.round-block__input'));
    expect(inputs).toHaveLength(2);
    expect(inputs[0]!.querySelector('.round-block__input-q')?.textContent).toContain(
      '选哪个方案？',
    );
    expect(inputs[1]!.querySelector('.round-block__input-q')?.textContent).toContain(
      '确认改为 B？',
    );
    expect(
      inputs[0]!.querySelector('.round-block__input-row .round-block__input-tag')?.textContent,
    ).toBe('You answered');
    // 时序断言（文档树序，ts 归位）：条目1 在 条目2 前（运行时=重放 ts 序不倒挂）
    const seq = Array.from(document.querySelectorAll<HTMLElement>('.round-block__input'));
    expect(seq.indexOf(inputs[0] as HTMLElement)).toBeLessThan(
      seq.indexOf(inputs[1] as HTMLElement),
    );
  });

  it('交互行渲染异常 → 兜底降级可见：用户输入不丢，resume 后原位续写（ensureUserInputVisible，2026-09-15 方案 C）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // ① 首轮：meta + 正文（roundId r1）—— 建立 activeAssistantEl 锚点（块A）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '前序正文', roundId: 'r1' });
    // ② ask_user 暂停（pausedAssistantEl = 块A）
    dispatch({ type: 'paused' });
    // ③ 注入 DOM 异常：qa 条目经 appendChild 渲染时抛错（形态甲：条目构建走 appendChild/append，
    //    仅拦截下一次调用）
    const spy = vi.spyOn(Element.prototype, 'appendChild').mockImplementationOnce(() => {
      throw new Error('injected-dom-failure');
    });
    dispatch({
      type: 'user',
      text: '我的回答',
      ts: '2026-09-08T15:00:00.000Z',
      kind: 'question-answer',
      roundId: 'r1',
    });
    spy.mockRestore();

    // ④ 兜底降级块可见（输入恒不丢）+ 取证 console.warn 已调用
    const fb = messages.querySelector('.msg-user-fallback') as HTMLElement;
    expect(fb).not.toBeNull();
    expect(fb.textContent).toBe('我的回答');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[memora] 用户输入渲染失败'),
      expect.anything(),
    );

    // ⑤ resume 后原位续写原暂停块（渲染异常不破坏单一折叠块语义）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 2, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '最终正文', roundId: 'r1' });
    dispatch({ type: 'done', roundId: 'r1' });
    const assistants = messages.querySelectorAll('.msg.assistant');
    expect(assistants).toHaveLength(1);
    expect(collectAllBodyText(assistants[0])).toBe('前序正文最终正文');

    warnSpy.mockRestore();
  });

  it('clear_ok 后流式锚点失效，后续 chunk 重建一条 assistant 消息（P0-1）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    dispatch({ type: 'chunk', content: '第一段' });
    dispatch({ type: 'clear_ok' });
    dispatch({ type: 'chunk', content: '重放后' });

    // 清空后仅剩重建的一条 assistant 消息（旧锚点已失效，不残留）
    const assistants = messages.querySelectorAll('.msg.assistant');
    expect(assistants).toHaveLength(1);
    expect(collectAllBodyText(assistants[0])).toBe('重放后');
  });

  it('对话后新建会话：clear_ok 清空全部消息与空骨架（无顶部空白残留）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;
    // 会话 A 对话：用户消息（包 .msg-wrapper）+ AI 回答 + 空骨架轮
    dispatch({ type: 'user', text: '问题A', ts: '2026-08-14T10:00:00.000Z' });
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '回答A' });
    dispatch({ type: 'done', roundId: 'r1' });
    dispatch({ type: 'user', text: '问题B', ts: '2026-08-14T10:01:00.000Z' });
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 2, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'done', roundId: 'r2' });
    // 断言：清空前用户消息外层 .msg-wrapper 存在
    expect(messages.querySelectorAll('.msg-wrapper').length).toBe(2);
    // 新建会话 B：clear_ok 应清空全部（.msg 与 .msg-wrapper 外层都不残留）
    dispatch({ type: 'clear_ok' });
    expect(messages.querySelectorAll('.msg, .msg-wrapper').length).toBe(0);
  });

  it('无缝插话：流式中收到 user 复位锚点，下条 chunk 开新助手块且排在用户消息之后（缺口 B 排序）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    // 生成中用户 Enter 补充（宿主 handleSend → agent.interject → UI 上屏 user）
    dispatch({ type: 'chunk', content: '第一段' }); // 开始流式：assistant 锚点
    dispatch({ type: 'user', text: '补充要求', ts: '2026-08-14T10:00:00.000Z' }); // 插话复位锚点
    dispatch({ type: 'chunk', content: '第二段' }); // 下一条 chunk：开新助手块
    dispatch({ type: 'done' }); // 结束流式（幂等）

    // 应拆成「两块助手 + 一条用户插话」，顺序：assistant → user → assistant
    const order = Array.from(messages.querySelectorAll('.msg')).map((m) => m.className);
    expect(order).toEqual(['msg assistant', 'msg user', 'msg assistant']);
    // 插话后内容落在新的助手块（不与「第一段」拼接）
    const assistants = messages.querySelectorAll('.msg.assistant');
    expect(assistants).toHaveLength(2);
    expect(collectAllBodyText(assistants[0])).toBe('第一段');
    expect(collectAllBodyText(assistants[1])).toBe('第二段');
  });

  it('历史切换重建：clear_ok 后重放 user/assistant 消息正常渲染（ui-redesign 历史加载链路）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;
    const emptyState = document.getElementById('emptyState') as HTMLElement;

    // 会话重放由单条 turn_update(replay:true) 承载——rounds 内同时含用户输入 + 最终回答
    dispatchReplay(
      makeRound({
        id: 'round-yesterday',
        user: { content: '昨天的问题', ts: '2026-08-14T09:00:00.000Z' },
        assistantMessage: { content: '昨天的回答', ts: '2026-08-14T09:00:30.000Z' },
        status: 'complete',
      }),
    );

    // 重放的两条消息都应渲染，且空状态隐藏
    const msgs = messages.querySelectorAll('.msg');
    expect(msgs).toHaveLength(2);
    expect(messages.querySelector('.msg.user .msg-body')?.textContent).toBe('昨天的问题');
    // assistant 经 Markdown 渲染（marked 包 <p>）→ 修剪尾换行后比对原文
    expect(messages.querySelector('.msg.assistant .msg-body')?.textContent?.trim()).toBe(
      '昨天的回答',
    );
    expect(emptyState.hidden).toBe(true);
  });

  it('托管输入气泡：hosted 显示「由 X 发送」，senderName 缺失走中性文案，user/undefined 不显示', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    // ① hosted + senderName ② hosted 无 senderName ③ 用户输入 ④ 旧数据（undefined）
    dispatch({
      type: 'user',
      text: '代发一',
      ts: '2026-08-14T10:00:00.000Z',
      origin: 'hosted',
      senderName: '运营助手',
    });
    dispatch({ type: 'user', text: '代发二', ts: '2026-08-14T10:01:00.000Z', origin: 'hosted' });
    dispatch({ type: 'user', text: '我自己', ts: '2026-08-14T10:02:00.000Z', origin: 'user' });
    dispatch({ type: 'user', text: '旧数据', ts: '2026-08-14T10:03:00.000Z' });

    const tags = messages.querySelectorAll('.msg-origin-tag');
    expect(tags).toHaveLength(2); // 仅两条 hosted 有标签
    expect(tags[0]?.textContent).toBe('Sent by 运营助手');
    // senderName 缺失 ⇒ 中性文案，不得写死任何具体助手名（名字可配置）；
    // 也不能退回「托管」这类模式名（面向用户只说助手）
    expect(tags[1]?.textContent).toBe('Sent by the assistant');

    // 用户输入 / 旧数据：气泡存在但零标记（不造「用户」第二语义）
    const wrappers = messages.querySelectorAll('.msg-wrapper');
    expect(wrappers[2]?.querySelector('.msg-origin-tag')).toBeNull();
    expect(wrappers[3]?.querySelector('.msg-origin-tag')).toBeNull();
  });

  it('托管气泡盖章只认消息发送者名（派发场景也是 memora宝，来源会话名不参与）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    dispatchReplayMany([
      // 派发轮：即使调用方是某个具体助手会话，盖章仍是助手身份名
      makeRound({
        id: 'round-dispatched',
        user: { content: '派给我的活', ts: '2026-11-17T09:00:00.000Z' },
        origin: 'hosted',
        senderName: HOSTED_SENDER_NAME,
        status: 'complete',
      }),
      // 旧数据：盘上留着 name='Memora' 的历史轮不追改，如实展示
      makeRound({
        id: 'round-legacy',
        user: { content: '历史托管轮', ts: '2026-11-17T09:05:00.000Z' },
        origin: 'hosted',
        senderName: 'Memora',
        status: 'complete',
      }),
    ]);

    const tags = messages.querySelectorAll('.msg-origin-tag');
    expect(tags[0]?.textContent).toBe(`Sent by ${HOSTED_SENDER_NAME}`);
    expect(tags[1]?.textContent).toBe('Sent by Memora'); // 旧数据逐字展示，不因常量改名追改
  });

  it('主动汇报带身份：内部种子轮的助手气泡标 memora宝，普通轮不标（判据单点）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    dispatchReplayMany([
      // 主动汇报轮：用户输入是内部种子（不画），助手气泡必须有身份
      makeRound({
        id: 'round-proactive',
        user: { content: '内部触发指令', ts: '2026-11-20T01:00:00.000Z' },
        origin: 'hosted',
        senderName: INTERNAL_SEED_SENDER,
        assistantMessage: {
          content: '它交付了：目录统计脚本已生成。',
          ts: '2026-11-20T01:00:05.000Z',
        },
        status: 'complete',
      }),
      // 普通问答轮：身份标签仍按 2026-11-16 定案隐藏，不因本改动放出来
      makeRound({
        id: 'round-normal',
        user: { content: '普通提问', ts: '2026-11-20T01:05:00.000Z' },
        assistantMessage: { content: '普通回答', ts: '2026-11-20T01:05:05.000Z' },
        status: 'complete',
      }),
    ]);

    // 内部种子仍不上屏（回归 ②）
    expect(messages.querySelectorAll('.msg.user').length).toBe(1);

    const proactive = messages.querySelector<HTMLElement>('.msg.assistant.msg-ai--proactive');
    expect(proactive).not.toBeNull();
    expect(proactive?.querySelector('.msg-ai-label__role')?.textContent).toBe(HOSTED_SENDER_NAME);

    // 普通回答没有主动标注（事实验证：不是所有助手消息都被加类）
    const assistants = Array.from(messages.querySelectorAll<HTMLElement>('.msg.assistant'));
    expect(assistants.filter((el) => !el.classList.contains('msg-ai--proactive')).length).toBe(1);
  });

  it('实时路径：turn_update 带来内部种子 live 轮 ⇒ 当场补上 memora宝 标注（不用等重放）', () => {
    mountChatView();
    // 流起始：meta 建骨架（此刻还拿不到种子身份 —— 真机「当场无标注」的现场）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    const shell = document.querySelector('.msg.assistant');
    expect(shell?.classList.contains('msg-ai--proactive')).toBe(false);

    // 实时 turn 投影带 live 轮：userMessage.name 是内部种子
    dispatch({
      type: 'turn_update',
      rounds: [
        makeRound({
          id: 'round-live',
          user: { content: '内部触发指令' },
          origin: 'hosted',
          senderName: INTERNAL_SEED_SENDER,
          live: true,
          status: 'pending',
        }),
      ],
      state: { phase: 'running', roundId: 'round-live', status: 'pending' },
    });

    const marked = document.querySelector<HTMLElement>('.msg.assistant.msg-ai--proactive');
    expect(marked).not.toBeNull();
    expect(marked?.querySelector('.msg-ai-label__role')?.textContent).toBe(HOSTED_SENDER_NAME);
    // 内部种子仍不上屏（回归 ①）
    expect(document.querySelectorAll('.msg.user').length).toBe(0);
  });

  it('实时路径：普通轮（非内部种子）的 live 投影不补标注（不误伤普通回答）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({
      type: 'turn_update',
      rounds: [
        makeRound({
          id: 'round-plain',
          user: { content: '普通提问' },
          live: true,
          status: 'pending',
        }),
      ],
      state: { phase: 'running', roundId: 'round-plain', status: 'pending' },
    });
    expect(document.querySelectorAll('.msg.assistant.msg-ai--proactive').length).toBe(0);
  });

  it('历史重放同样渲染托管标签：origin + userMessage.name（重开窗口不消失）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    dispatchReplay(
      makeRound({
        id: 'round-hosted',
        user: { content: '托管历史输入', ts: '2026-08-14T09:00:00.000Z' },
        origin: 'hosted',
        senderName: '运营助手',
        status: 'complete',
      }),
    );

    expect(messages.querySelector('.msg.user .msg-body')?.textContent).toBe('托管历史输入');
    expect(messages.querySelector('.msg.user .msg-origin-tag')?.textContent).toBe(
      'Sent by 运营助手',
    );
  });

  it('thinking 过程事件：流式中进入 round-block 实时相位行（进行中展开），收尾后归档 § 过程轨迹', () => {
    mountChatView();
    // 生成中先有 meta → 正文块挂载 round-block；thinking 事件流式中实时投影相位行
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '回答' });
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 2, ts: '', payload: { phase: 'assembling' } },
    });
    // 流式中（v1.8 剪枝）：无 round-block 壳，过程平铺在 .process-flow——thinking 相位轻量行实时显示
    const rbRunning = document.querySelector('.process-flow') as HTMLElement;
    expect(rbRunning).not.toBeNull();
    expect(document.querySelector('.round-block')).toBeNull(); // 运行时绝无大折叠壳
    const phaseRow = rbRunning.querySelector('.process-flow__phase') as HTMLElement;
    expect(phaseRow).not.toBeNull();
    expect(phaseRow.textContent).toContain('Assembling context');
    // 收尾后：折叠区收起（open=false）、相位行移除；§ 过程轨迹保留相位时间线
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 3, ts: '', payload: { phase: 'llm_calling' } },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 4, ts: '', payload: { phase: 'archiving' } },
    });
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLDetailsElement;
    expect(rb.classList.contains('is-running')).toBe(false);
    expect(rb.open).toBe(false);
    expect(rb.querySelector('.round-block__phase')).toBeNull();
    expect(rb.querySelector('.round-block__details')?.textContent).toContain('Assembling context');
    expect(rb.querySelector('.round-block__details')?.textContent).toContain('Calling model');
    expect(rb.querySelector('.round-block__details')?.textContent).toContain('Archiving memory');
  });

  it('过程轨迹聚合：同一 thinking 相位 N 次压缩为「相位 ×N」一行，去视觉噪点（2026-09-09）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '正文' });
    // 同一相位「调用模型中」连续 5 次（LLM 多轮调用）+ 单次「装配上下文中」——模拟真实冗长轨迹
    for (let i = 0; i < 5; i++) {
      dispatch({
        type: 'process_event',
        event: { type: 'thinking', seq: 2 + i, ts: '', payload: { phase: 'llm_calling' } },
      });
    }
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 8, ts: '', payload: { phase: 'assembling' } },
    });
    dispatch({ type: 'done' });
    const details = document.querySelector('.round-block__details') as HTMLElement;
    const rows = Array.from(details.querySelectorAll('.round-block__row')).map(
      (r) => r.textContent,
    );
    // 聚合：同相位合并计次（×5；phaseLabel 输出含「…」省略号），单次相位直显不赘 ×1；
    // 行数 = 相位种类（2），不随事件数（6）膨胀
    expect(rows.some((r) => r.includes('×5'))).toBe(true);
    expect(rows.some((r) => r.includes('Assembling context'))).toBe(true);
    expect(details.querySelectorAll('.round-block__row')).toHaveLength(2);
  });

  it('metrics 渲染 token 用量与记忆治理字段（alignment-iteration.md D）', () => {
    mountChatView();
    const metrics = document.getElementById('activityMetrics') as HTMLElement;
    dispatch({
      type: 'metrics',
      fingerprints: { systemPromptHash: 'abc123' },
      metrics: {
        llmCallCount: 3,
        toolFailureCount: 1,
        truncationCount: 0,
        llmTokenIn: 1000,
        llmTokenOut: 500,
      },
    });
    expect(metrics.hidden).toBe(false);
    expect(metrics.textContent).toContain('1000 cumulative in');
    // 口径标注：输出只计正文、不含思考（旧断言「出 500」对应未标注的误导形态）
    expect(metrics.textContent).toContain('500 (excludes thinking) out');
  });

  it('收起态 dockChip 收为左侧小气泡（is-collapsed），展开态恢复全宽 pill（用户诉求 2026-10-07）', () => {
    mountChatView();
    const dockChip = document.getElementById('dockChip') as HTMLElement;
    // 推一条 metrics ⇒ 时间线有内容 ⇒ 入口常驻可见，且处于收起态
    dispatch({
      type: 'metrics',
      fingerprints: { systemPromptHash: 'abc123' },
      metrics: { llmCallCount: 1, toolFailureCount: 0, truncationCount: 0 },
    });
    expect(dockChip.hidden).toBe(false);
    expect(dockChip.classList.contains('is-collapsed')).toBe(true);
    expect(document.body.classList.contains('dock-collapsed')).toBe(true);
    // 点开抽屉 = 展开态：is-collapsed 撤销，恢复现状全宽 pill + 抽屉
    dockChip.click();
    expect(dockChip.classList.contains('is-collapsed')).toBe(false);
    expect(document.body.classList.contains('dock-collapsed')).toBe(false);
  });

  it('metrics 渲染预算分配构成（④ 策略可视化，可选字段缺省不显示）', () => {
    mountChatView();
    const metrics = document.getElementById('activityMetrics') as HTMLElement;
    dispatch({
      type: 'metrics',
      fingerprints: {},
      metrics: {
        llmCallCount: 1,
        toolFailureCount: 0,
        truncationCount: 0,
        llmTokenIn: 1000,
        llmTokenOut: 500,
        budget: {
          availableTokens: 97_000,
          anchorTokens: 200,
          remainingTokens: 96_800,
          dialogueBudgetTokens: 87_120,
        },
      },
    });
    expect(metrics.hidden).toBe(false);
    // 预算行展示：可用/锚点/对话层/剩余（k 缩写）
    expect(metrics.textContent).toContain('Budget: 97k available');
    expect(metrics.textContent).toContain('200 anchors');
    expect(metrics.textContent).toContain('87k dialogue');
    expect(metrics.textContent).toContain('97k remaining');
  });

  it('metrics 缺省 budget 时不显示预算行（可选字段非必填）', () => {
    mountChatView();
    const metrics = document.getElementById('activityMetrics') as HTMLElement;
    dispatch({
      type: 'metrics',
      fingerprints: {},
      metrics: { llmCallCount: 0, toolFailureCount: 0, truncationCount: 0 },
    });
    expect(metrics.textContent).not.toContain('Budget:');
  });

  it('metrics 渲染最近操作流（B9 透明面板 trace 展示）', () => {
    mountChatView();
    const metrics = document.getElementById('activityMetrics') as HTMLElement;
    dispatch({
      type: 'metrics',
      fingerprints: { systemPromptHash: 'abc123' },
      metrics: {
        llmCallCount: 3,
        toolFailureCount: 1,
        truncationCount: 0,
      },
      trace: [
        { label: 'Response generation' },
        { label: 'Tool · read_file' },
        { label: 'Context summary' },
      ],
    });
    expect(metrics.hidden).toBe(false);
    expect(metrics.textContent).toContain('Operation flow:');
    expect(metrics.textContent).toContain('› Response generation');
    expect(metrics.textContent).toContain('› Tool · read_file');
    expect(metrics.textContent).toContain('› Context summary');
  });

  it('metrics 无操作流时渲染不受影响（trace 缺省）', () => {
    mountChatView();
    const metrics = document.getElementById('activityMetrics') as HTMLElement;
    dispatch({
      type: 'metrics',
      fingerprints: { systemPromptHash: 'abc123' },
      metrics: {
        llmCallCount: 1,
        toolFailureCount: 0,
        truncationCount: 0,
      },
    });
    expect(metrics.hidden).toBe(false);
    // 未携带 trace / trace 为空 → 不出现「Operation flow:」段
    expect(metrics.textContent).not.toContain('Operation flow:');
  });
});

describe('chatView 打断能力（mvp-scope stop / 插话）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('生成中（status thinking）输入框保持可用（支持插话）', () => {
    mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatch({ type: 'status', state: 'thinking' });
    // 插话能力前提：生成中不禁用输入框，用户可输入新消息 → Enter 打断当前生成并重发
    expect(input.disabled).toBe(false);
  });

  it('运行时（thinking）导航控件保持可用：新建/历史不禁用，截断类（删除/重新生成）仍禁用', () => {
    mountChatView();
    dispatch({ type: 'status', state: 'thinking' });
    // 导航类可用态由 turn_update 单写点施加（宿主 E4 批 2 已放开流中切换/新建）；
    // 本用例不派 turn_update，故断言「status 不再改写导航 disabled」这一退场契约
    expect((document.getElementById('newSessionBtn') as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById('historyBtn') as HTMLButtonElement).disabled).toBe(false);
    // 已渲染的 AI 消息删除按钮仍被结构写窗口锁住（重放单条 turn_update 渲染消息，锁态因 thinking 生效）
    dispatchReplay(
      makeRound({
        id: 'round-x',
        assistantMessage: { content: '回答', ts: '2026-08-14T09:00:30.000Z' },
        status: 'complete',
      }),
    );
    const del = document.querySelector(
      '.round-group__footer .msg-delete-icon',
    ) as HTMLButtonElement;
    expect(del.disabled).toBe(true);
    // 重新生成与删除同强度（截断会话结构）：锁态下同样禁用（判据出自同一 available()）
    const regen = document.querySelector('.msg-regenerate-icon') as HTMLButtonElement;
    expect(regen.disabled).toBe(true);
  });

  it('非运行时（done）结构动作恢复：导航保持可用，删除放开', () => {
    mountChatView();
    dispatch({ type: 'status', state: 'thinking' });
    dispatchReplay(
      makeRound({
        id: 'round-x',
        assistantMessage: { content: '回答', ts: '2026-08-14T09:00:30.000Z' },
        status: 'complete',
      }),
    );
    dispatch({ type: 'status', state: 'done' });
    expect((document.getElementById('newSessionBtn') as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById('historyBtn') as HTMLButtonElement).disabled).toBe(false);
    const del = document.querySelector(
      '.round-group__footer .msg-delete-icon',
    ) as HTMLButtonElement;
    expect(del.disabled).toBe(false);
  });

  it('暂停态（paused）导航控件同样可用（结构锁只约束截断 / 分叉）', () => {
    mountChatView();
    dispatch({ type: 'status', state: 'paused' });
    expect((document.getElementById('newSessionBtn') as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById('historyBtn') as HTMLButtonElement).disabled).toBe(false);
  });

  it('生成中发送按钮切换为停止态，点击发送 stop 消息', () => {
    const { postMessage } = mountChatView();
    const send = document.getElementById('send') as HTMLButtonElement;
    // 2b-2b 换真源：按钮语义由 turn_update.state 快照驱动（status 只负责控件锁/焦点）
    dispatchTurn({ phase: 'running' });
    expect(send.classList.contains('loading')).toBe(true);
    expect(send.title).toBe('Stop generating');
    send.click();
    // 生成中点击按钮 = 停止（不是发送），发 stop 消息由 host 中断当前流
    expect(postMessage).toHaveBeenCalledWith({ type: 'stop' });
  });

  it('生成中暴露暂停按钮，点击发 pause 消息（缺口 A · 用户主动暂停）', () => {
    const { postMessage } = mountChatView();
    const pauseBtn = document.getElementById('pauseBtn') as HTMLButtonElement;
    const send = document.getElementById('send') as HTMLButtonElement;
    // 初始（空闲）暂停按钮收回
    expect(pauseBtn.hidden).toBe(true);
    dispatchTurn({ phase: 'running' });
    // 生成中：暂停按钮暴露（软暂停入口），发送按钮仍为「停止」
    expect(pauseBtn.hidden).toBe(false);
    expect(send.title).toBe('Stop generating');
    pauseBtn.click();
    // 点击暂停 → 发 pause 消息，host 调 agent.requestPause() step 边界软暂停（可经「继续」恢复）
    expect(postMessage).toHaveBeenCalledWith({ type: 'pause' });
  });

  it('暂停申请在途态：按钮即时切「继续」形态可反悔（2026-09-07 缺口修复 1）', () => {
    const { postMessage } = mountChatView();
    const pauseBtn = document.getElementById('pauseBtn') as HTMLButtonElement;
    const icon = pauseBtn.querySelector('.btn-icon') as HTMLElement;
    dispatchTurn({ phase: 'running' });
    // 初始：暂停（‖）形态
    expect(icon.dataset.icon).toBe('pause');
    // host 推 turn_update(waiting pausePending)（申请已入队，step 未到）→ 按钮即时切「继续 ▶」可反悔
    dispatchTurn({ phase: 'waiting', reason: 'pause', pausePending: true });
    expect(icon.dataset.icon).toBe('play');
    expect(pauseBtn.title).toContain('cancel pause request');
    // 申请态再点 → 仍发 pause 消息（host 侧 isPausePending → cancelPauseRequest 反悔）
    postMessage.mockClear();
    pauseBtn.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'pause' });
    // host 推 turn_update(running)（取消成功）→ 恢复「暂停」形态
    dispatchTurn({ phase: 'running' });
    expect(icon.dataset.icon).toBe('pause');
    expect(pauseBtn.title).toBe('Pause generation');
  });

  it('暂停态双按钮：暂停按钮换「继续」▶、发送按钮保持「停止」■', () => {
    const { postMessage } = mountChatView();
    const pauseBtn = document.getElementById('pauseBtn') as HTMLButtonElement;
    const send = document.getElementById('send') as HTMLButtonElement;
    dispatchTurn({ phase: 'running' });
    // 生成中 pause 申请获批（step 边界）→ host 推 turn_update(waiting pause)
    dispatchTurn({ phase: 'waiting', reason: 'pause' });
    // 已暂停：pauseBtn 换 play ▶（继续），sendBtn 保持 stop ■（硬停止）——双按钮并存
    expect(pauseBtn.hidden).toBe(false);
    expect(pauseBtn.querySelector('.btn-icon')?.getAttribute('data-icon')).toBe('play');
    expect(send.classList.contains('loading')).toBe(true);
    expect(send.classList.contains('paused')).toBe(false);
    expect(send.title).toContain('Stop generating');
    // pauseBtn 发 resume，sendBtn 发 stop
    postMessage.mockClear();
    pauseBtn.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'input', kind: 'resume' });
    postMessage.mockClear();
    send.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'stop' });
  });

  it('paused 态暂停按钮图标运行时注入 play SVG（2026-09-07：populateIcons 仅初始化跑一次）', () => {
    mountChatView();
    const icon = document.querySelector('#pauseBtn .btn-icon') as HTMLElement;
    // 初始化由 populateIcons 注入 pause 双竖线 SVG
    expect(icon.innerHTML).toContain('x="5" y="3.5" width="2"');
    dispatchTurn({ phase: 'running' });
    // thinking：applyIcon('pause') 显式注入（图标保持暂停语义）
    expect(icon.dataset.icon).toBe('pause');
    expect(icon.innerHTML).toContain('x="5" y="3.5" width="2"');
    // paused：applyIcon('play') 运行时切换 → innerHTML 实时更新为三角（bug 根因：仅改 data-icon 不重注入 SVG）
    dispatchTurn({ phase: 'waiting', reason: 'pause' });
    expect(icon.dataset.icon).toBe('play');
    expect(icon.innerHTML).toContain('M5 3.5l7 4.5-7 4.5z');
  });

  it('done 恢复发送态（loading 移除 + 发送提示）', () => {
    mountChatView();
    const send = document.getElementById('send') as HTMLButtonElement;
    dispatchTurn({ phase: 'running' });
    // 流尾 → turn_update(settled)：发送按钮即时恢复（不等 status done）
    dispatchTurn({ phase: 'settled', roundId: 'round-1', status: 'complete' });
    expect(send.classList.contains('loading')).toBe(false);
    expect(send.title).toBe('Send (Enter)');
  });

  it('空闲点击发送按钮发送输入内容', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    const send = document.getElementById('send') as HTMLButtonElement;
    input.value = '打磨这段';
    input.dispatchEvent(new Event('input', { bubbles: true })); // 输入后按钮解除禁用
    expect(send.disabled).toBe(false);
    send.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'input', kind: 'send', text: '打磨这段' });
  });

  it('生成中按 Enter 仍发送（插话语义：打断当前生成并重发）', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatch({ type: 'status', state: 'thinking' });
    input.value = '补充要求';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(postMessage).toHaveBeenCalledWith({ type: 'input', kind: 'send', text: '补充要求' });
  });

  it('中文输入法组合确认按 Enter 不误触发送（isComposing 守卫）', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '选字中';
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
      }),
    );
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'input', kind: 'send', text: '选字中' });
  });

  it('中文输入法在提问输入框按 Enter 不触发回答提交', () => {
    const { postMessage } = mountChatView();
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [{ slot: 'q1', question: '需要补充什么？' }],
    });
    // 作答期文本入口 = 底部 composer（卡内不再有每题输入框）
    const askInput = document.getElementById('input') as HTMLTextAreaElement;
    askInput.value = '补一段';
    askInput.dispatchEvent(new Event('input', { bubbles: true }));
    askInput.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
      }),
    );
    expect(postMessage).not.toHaveBeenCalledWith({
      type: 'input',
      kind: 'answer',
      answers: ['补一段'],
    });
    expect(askInput.value).toBe('补一段');
  });

  it('interrupted 渲染「已停止生成」提示条', () => {
    mountChatView();
    dispatch({ type: 'interrupted' });
    const activityBar = document.getElementById('activityBar') as HTMLElement;
    expect(activityBar.hidden).toBe(false);
    expect(activityBar.textContent).toContain('Stopped generating');
  });

  /** 造一条实时收场前的正文流（有正文块，标记才有落点）；roundId 与 done 同值 */
  function streamThenDone(roundId: string, evidence: unknown[]): void {
    dispatch({
      type: 'process_event',
      event: {
        type: 'meta',
        seq: 1,
        ts: '2026-12-15T00:00:00.000Z',
        payload: { role: 'AI', llm: 'm' },
      },
    });
    dispatch({ type: 'chunk', content: '半截正文' });
    dispatch({ type: 'done', roundId, roundStatus: 'complete', evidence });
  }

  it('done 带 output_truncated 证据 → 正文尾标记「输出被截断」（轮仍是已完成，不静默）', () => {
    mountChatView();
    streamThenDone('r-trunc', [
      {
        type: 'output_truncated',
        ts: '2026-12-15T00:00:00.000Z',
        meetingRound: false,
        payload: {
          iteration: 1,
          finishReason: 'length',
          thinkingChars: 900,
          contentChars: 2,
          attempts: 1,
        },
      },
    ]);
    // 形态定案：不进 hover 才显形的活动条/底栏，标记挂在正文气泡尾部（与重放同一投影）
    const mark = document.querySelector('.round-group__incomplete');
    expect(mark?.textContent).toContain('cut off by the output limit');
    expect(mark?.closest('.msg-body')).not.toBeNull();
    const activityBar = document.getElementById('activityBar') as HTMLElement;
    expect(activityBar.textContent ?? '').not.toContain('cut off by the output limit');
  });

  it('done 带 step_limit_reached 证据 → 标记「跑到步数上限」（两因各说各的后果）', () => {
    mountChatView();
    streamThenDone('r-step', [
      {
        type: 'step_limit_reached',
        ts: '2026-12-16T00:00:00.000Z',
        meetingRound: false,
        payload: { iteration: 3, limit: 3 },
      },
    ]);
    const mark = document.querySelector('.round-group__incomplete');
    // 与截断句区分：补救手段不同（调步数上限 / 继续推进 ≠ 调输出上限 / 重试）
    expect(mark?.textContent).toContain('step limit');
    expect(mark?.textContent).not.toContain('output limit');
  });

  it('对照：done 无截断证据 → 零标记（不泛化成「每轮都提醒」）', () => {
    mountChatView();
    streamThenDone('r-ok', []);
    expect(document.querySelector('.round-group__incomplete')).toBeNull();
  });

  it('输入为空时发送按钮禁用（空闲态），输入后解除禁用', () => {
    mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    const send = document.getElementById('send') as HTMLButtonElement;
    // 初始输入为空 → 禁用
    expect(send.disabled).toBe(true);
    // 输入内容 → 解除禁用
    input.value = '打磨这段';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(send.disabled).toBe(false);
    // 清空 → 重新禁用
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(send.disabled).toBe(true);
  });

  it('生成中/暂停态发送按钮不因输入为空禁用（停止/继续语义始终可用）', () => {
    mountChatView();
    const send = document.getElementById('send') as HTMLButtonElement;
    // 生成中（loading）：即使输入为空，停止按钮仍可点击
    dispatchTurn({ phase: 'running' });
    expect(send.disabled).toBe(false);
    // 暂停态（paused）：继续按钮仍可点击（空输入继续恢复执行）
    dispatchTurn({ phase: 'waiting', reason: 'pause' });
    expect(send.disabled).toBe(false);
    // 回到空闲（settled 且输入为空）：恢复禁用
    dispatchTurn({ phase: 'settled', roundId: 'round-1', status: 'complete' });
    expect(send.disabled).toBe(true);
  });
});

describe('chatView Phase 4 按钮矩阵（会话态 × 输入内容）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ─── thinking × 输入内容 ───

  it('thinking + 空输入 → 停止方块（loading），禁用态为 false（可停止）', () => {
    mountChatView();
    const send = document.getElementById('send') as HTMLButtonElement;
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatchTurn({ phase: 'running' });
    input.value = '';
    input.dispatchEvent(new Event('input'));
    expect(send.classList.contains('loading')).toBe(true);
    expect(send.classList.contains('paused')).toBe(false);
    expect(send.disabled).toBe(false);
  });

  it('thinking + 有输入 → 发送图标（无 loading/paused），可用态', () => {
    mountChatView();
    const send = document.getElementById('send') as HTMLButtonElement;
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatchTurn({ phase: 'running' });
    input.value = '我插一句话';
    input.dispatchEvent(new Event('input'));
    expect(send.classList.contains('loading')).toBe(false);
    expect(send.classList.contains('paused')).toBe(false);
    expect(send.disabled).toBe(false);
  });

  // ─── paused × 输入内容 ───

  it('paused + 空输入 → send 保持 stop ■（loading 类），pauseBtn 换 play ▶', () => {
    mountChatView();
    const send = document.getElementById('send') as HTMLButtonElement;
    const pauseBtn = document.getElementById('pauseBtn') as HTMLButtonElement;
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatchTurn({ phase: 'waiting', reason: 'pause' });
    input.value = '';
    input.dispatchEvent(new Event('input'));
    // sendBtn 在 paused 态始终是硬停止
    expect(send.classList.contains('paused')).toBe(false);
    expect(send.classList.contains('loading')).toBe(true);
    expect(send.disabled).toBe(false);
    // pauseBtn 显示 play ▶（继续）
    expect(pauseBtn.hidden).toBe(false);
    expect(pauseBtn.querySelector('.btn-icon')?.getAttribute('data-icon')).toBe('play');
  });

  it('paused + 有输入 → send 保持 stop ■，pauseBtn 换 play ▶ + 补充提示', () => {
    mountChatView();
    const send = document.getElementById('send') as HTMLButtonElement;
    const pauseBtn = document.getElementById('pauseBtn') as HTMLButtonElement;
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatchTurn({ phase: 'waiting', reason: 'pause' });
    input.value = '补充一下';
    input.dispatchEvent(new Event('input'));
    // sendBtn 在 paused 态始终是硬停止
    expect(send.classList.contains('paused')).toBe(false);
    expect(send.classList.contains('loading')).toBe(true);
    expect(send.disabled).toBe(false);
    // pauseBtn 显示 play ▶ + 补充提示
    expect(pauseBtn.hidden).toBe(false);
    expect(pauseBtn.querySelector('.btn-icon')?.getAttribute('data-icon')).toBe('play');
    expect(pauseBtn.title).toContain('follow-up');
  });

  it('ask + 空输入 → pauseBtn 隐藏（纯续跑死键不宣告），send 保持 stop ■', () => {
    mountChatView();
    const send = document.getElementById('send') as HTMLButtonElement;
    const pauseBtn = document.getElementById('pauseBtn') as HTMLButtonElement;
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatchTurn({ phase: 'waiting', reason: 'ask' });
    input.value = '';
    input.dispatchEvent(new Event('input'));
    // ask 相位 resume 路由只收 pause → 空输入纯续跑是死键，按钮不渲染（锚点）
    expect(pauseBtn.hidden).toBe(true);
    expect(send.classList.contains('loading')).toBe(true);
  });

  it('ask + 有输入 → pauseBtn 恒隐藏（「发送补充并继续」是假能力：send 路由落 answerQuestion）', () => {
    mountChatView();
    const pauseBtn = document.getElementById('pauseBtn') as HTMLButtonElement;
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatchTurn({ phase: 'waiting', reason: 'ask' });
    input.value = '不回答，先补充背景';
    input.dispatchEvent(new Event('input'));
    // ask 期 send 路由 = AgentLoop.answerQuestion（单条只配第 1 题、其余落 [ASK_ABORTED]）
    // ⇒ 不存在「带补充续跑」，宣告 play + 「发送补充并继续」就是标签撒谎。
    // 变异锚：deriveButtonSemantics 去掉 askWaiting 判据 ⇒ 本例红在 hidden/play/title 三点。
    expect(pauseBtn.hidden).toBe(true);
  });

  it('ask 作答期 Enter 不当作新轮发送：一次回车 = 提交本题（单一手势）', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [{ slot: 'q1', askCallId: 'call_q1', question: '主角职业？' }],
    });
    input.value = '机械师';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    // 旧实现：post {kind:'send'} ⇒ 宿主 answerInput([text]) ⇒ 内核只配第 1 题、
    // 其余题 [ASK_ABORTED]（多题批次静默丢答），且新轮第一次迭代把在途提问整批作废。
    // 新实现（ASK-DOCK-2）：一次回车直接提交本题答案，**不产生任何 kind:'send'**。
    // 变异锚：删掉 sendMessage 的 askDock 分支 ⇒ 本例红（出现 kind:'send' 消息）。
    expect(
      postMessage.mock.calls.filter(
        ([m]) =>
          (m as { type?: string; kind?: string }).type === 'input' &&
          (m as { kind?: string }).kind === 'send',
      ),
    ).toHaveLength(0);
    // 文本已作为本题答案消费（框清空），答案按位回传
    expect(input.value).toBe('');
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'answer',
      answers: ['机械师'],
    });
  });

  it('unanswered 行上屏即收起复答条（强制中断后不得留可提交的答题面）', () => {
    mountChatView();
    // 作答期真机形态：复答条由 renderAskPhase 渲染（另有测试覆盖）；本判据只验「收起」。
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [{ slot: 'q1', askCallId: 'call_q1', question: '主角职业？' }],
    });
    const dockEl = document.getElementById('askDock') as HTMLElement;
    expect(dockEl.hidden).toBe(false);
    // 真机实证：停止后宿主逐条 post kind:'unanswered'，而销毁判据旧实现只认 'timeout'
    // ⇒ 三条「未回答」与仍可提交的答题面同屏（提问已中断，却还能点「提交回答」）。
    // 变异锚：判据回退成 `kind === 'timeout'` ⇒ 本例红在 hidden。
    dispatch({
      type: 'user',
      text: '[ASK_ABORTED] 该提问未被回答（会话在此处中断）',
      ts: 't3',
      roundId: 'round-1',
      kind: 'unanswered',
      inputId: 'call_q1',
      question: '主角职业？',
    });
    expect(dockEl.hidden).toBe(true);
    expect(document.body.classList.contains('is-asking')).toBe(false);
  });

  // ─── done × 输入内容 ───

  it('done + 空输入 → 发送禁用', () => {
    mountChatView();
    const send = document.getElementById('send') as HTMLButtonElement;
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatchTurn({ phase: 'settled', roundId: 'round-1', status: 'complete' });
    input.value = '';
    input.dispatchEvent(new Event('input'));
    expect(send.classList.contains('loading')).toBe(false);
    expect(send.classList.contains('paused')).toBe(false);
    expect(send.disabled).toBe(true);
  });

  it('done + 有输入 → 发送启用', () => {
    mountChatView();
    const send = document.getElementById('send') as HTMLButtonElement;
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatchTurn({ phase: 'settled', roundId: 'round-1', status: 'complete' });
    input.value = '开始吧';
    input.dispatchEvent(new Event('input'));
    expect(send.disabled).toBe(false);
  });

  // ─── pauseBtn 纯投影会话状态机（图标永远 pause，不做本地 toggle） ───

  it('thinking 态 pauseBtn 显示 pause ‖ 图标，点击 post pause 消息', () => {
    const { postMessage } = mountChatView();
    const pauseBtn = document.getElementById('pauseBtn') as HTMLButtonElement;
    const icon = pauseBtn.querySelector<HTMLElement>('.btn-icon');
    // done 初始：隐藏
    expect(pauseBtn.hidden).toBe(true);
    // thinking 态：显示 pause 图标（永远不变）
    dispatchTurn({ phase: 'running' });
    expect(pauseBtn.hidden).toBe(false);
    expect(icon?.dataset.icon).toBe('pause');
    expect(pauseBtn.title).toBe('Pause generation');
    // 点击 → 只 post pause 消息，不做任何视觉变化
    pauseBtn.click();
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'pause' });
    expect(pauseBtn.hidden).toBe(false);
    expect(icon?.dataset.icon).toBe('pause'); // 图标不变
  });

  it('running / paused 态 pauseBtn 显示，done 态隐藏（状态机驱动）', () => {
    mountChatView();
    const pauseBtn = document.getElementById('pauseBtn') as HTMLButtonElement;
    dispatchTurn({ phase: 'running' });
    expect(pauseBtn.hidden).toBe(false);
    // paused 态：显示（换 play ▶ 继续图标，与 sendBtn stop ■ 并列）
    dispatchTurn({ phase: 'waiting', reason: 'pause' });
    expect(pauseBtn.hidden).toBe(false);
    // done 态：隐藏
    dispatchTurn({ phase: 'settled', roundId: 'round-1', status: 'complete' });
    expect(pauseBtn.hidden).toBe(true);
  });

  it('running 相位暂停按钮恒显示（不因内核 canContinue 判据隐藏——ARCH-GAP-F1 回归锁）', () => {
    mountChatView();
    const pauseBtn = document.getElementById('pauseBtn') as HTMLButtonElement;
    // 真机 2026-10-19：流启动前采样的 canContinueWithoutInput 恒 false（该方法后随内核
    // 5.0.0 整删），曾导致整轮无暂停按钮。
    // 判据已从协议/投影/矩阵撤除 ⇒ 只要相位是 running，按钮必须在且可点。
    dispatchTurn({ phase: 'running' });
    expect(pauseBtn.hidden).toBe(false);
    expect(pauseBtn.title).toBe('Pause generation');
    // 申请在途 → 切成可反悔的「继续 ▶」，仍然可见（不因判据转 false 消失）
    dispatchTurn({ phase: 'waiting', reason: 'pause', pausePending: true });
    expect(pauseBtn.hidden).toBe(false);
    // 回到纯运行态 → 恢复「暂停生成」
    dispatchTurn({ phase: 'running' });
    expect(pauseBtn.hidden).toBe(false);
    expect(pauseBtn.title).toBe('Pause generation');
  });

  // ─── pending-queue-bar DOM 渲染（pendingQueue 并入 turn_update 单通道） ───

  it('turn_update.pendingQueue → 懒创建 .pending-queue-bar 并渲染全部条目', () => {
    mountChatView();
    // 待发送区渲染真源由 turn_update.pendingQueue 承载（pending_queue_update 已删）
    dispatch({
      type: 'turn_update',
      rounds: [],
      state: { phase: 'running' },
      pendingQueue: ['我插一句话', '再来一句'],
    });
    const bar = document.querySelector('.pending-queue-bar') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(bar.hidden).toBe(false);
    // 列表模式渲染全部条目 + 序号 + 计数
    const items = bar.querySelectorAll('.pending-queue-bar__item');
    expect(items.length).toBe(2);
    expect(items[0]!.querySelector('.pending-queue-bar__num')!.textContent).toBe('1.');
    expect(items[0]!.querySelector('.pending-queue-bar__text')!.textContent).toBe('我插一句话');
    expect(items[1]!.querySelector('.pending-queue-bar__num')!.textContent).toBe('2.');
    expect(items[1]!.querySelector('.pending-queue-bar__text')!.textContent).toBe('再来一句');
    // 计数为圆形徽章（badge）
    expect(bar.querySelector('.pending-queue-bar__badge')!.textContent).toBe('2');
    expect(bar.querySelector('.pending-queue-bar__label')!.textContent).toBe('Pending');
    // 清空 → 隐藏
    dispatch({ type: 'turn_update', rounds: [], state: { phase: 'running' }, pendingQueue: [] });
    expect(bar.hidden).toBe(true);
  });

  it('首帧 pendingQueue 为空数组 → 不创建待发送区（面板打开零队列零残留）', () => {
    mountChatView();
    // 宿主 postTurnUpdate 恒带 pendingQueue 快照，面板 ready 首帧即空数组（真机回归路径）
    dispatch({ type: 'turn_update', rounds: [], state: { phase: 'settled' }, pendingQueue: [] });
    expect(document.querySelector('.pending-queue-bar')).toBeNull();
    // 连续空帧同样不得懒创建（空投影不得留下任何可残留节点）
    dispatch({ type: 'turn_update', rounds: [], state: { phase: 'running' }, pendingQueue: [] });
    expect(document.querySelector('.pending-queue-bar')).toBeNull();
  });

  it('空态首帧后入队正常创建显示，再清空隐藏（空态提前返回不得阻断后续懒创建）', () => {
    mountChatView();
    dispatch({ type: 'turn_update', rounds: [], state: { phase: 'running' }, pendingQueue: [] });
    expect(document.querySelector('.pending-queue-bar')).toBeNull();
    // 空 → 非空：懒创建 + StatusDock 裁决显示
    dispatch({
      type: 'turn_update',
      rounds: [],
      state: { phase: 'running' },
      pendingQueue: ['插话'],
    });
    const bar = document.querySelector('.pending-queue-bar') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(bar.hidden).toBe(false);
    expect(bar.querySelectorAll('.pending-queue-bar__item').length).toBe(1);
    // 非空 → 空：撤出裁决（true→false 触发 dock.resolve()）
    dispatch({ type: 'turn_update', rounds: [], state: { phase: 'running' }, pendingQueue: [] });
    expect(bar.hidden).toBe(true);
  });

  it('pending-queue-bar 清空按钮 → post clear_pending_queue', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'turn_update',
      rounds: [],
      state: { phase: 'running' },
      pendingQueue: ['插队内容'],
    });
    const clearBtn = document.querySelector('.pending-queue-bar__clear') as HTMLButtonElement;
    clearBtn.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'clear_pending_queue' });
  });

  it('运行期创建节点的图标走 SVG 补填充（图标语言唯一 = icons.ts，2026-09-19）', () => {
    // pending-queue-bar 由 chatView **运行期**创建 → 初始化时的 populateIcons(document.body)
    // 覆盖不到，故在插入 DOM 后显式 populateIcons(_pendingQueueBar) 补填充。
    // 本断言锁死这条链路：若补填充丢失，按钮会静默变成空白（坑）。
    mountChatView();
    dispatch({
      type: 'turn_update',
      rounds: [],
      state: { phase: 'running' },
      pendingQueue: ['插队内容'],
    });
    const clearBtn = document.querySelector('.pending-queue-bar__clear') as HTMLElement;
    expect(
      clearBtn.querySelector('svg'),
      '清空按钮缺 SVG 图标 → populateIcons 补填充链路已断',
    ).not.toBeNull();
    expect(clearBtn.textContent, '清空按钮不应再有字符图标').toBe('');
  });

  // ─── file-changes-bar DOM 渲染（file_changes 单通道 · DIFF-1 对话区常驻条） ───

  it('file_changes → 懒创建 .file-changes-bar 并渲染计数与文件清单', () => {
    mountChatView();
    dispatch({ type: 'file_changes', count: 2, files: ['src/a.md', 'src/b.ts'] });
    const bar = document.querySelector('.file-changes-bar') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(bar.hidden).toBe(false);
    // 计数徽章 + 固定标签（数字由宿主快照驱动，webview 不自维护副本）
    expect(bar.querySelector('.file-changes-bar__badge')!.textContent).toBe('2');
    expect(bar.querySelector('.file-changes-bar__label')!.textContent).toBe(
      'file(s) with unconfirmed changes',
    );
    // 悬停清单 = 宿主下发的相对路径（webview 只展示不解析）
    expect(bar.title).toBe('src/a.md\nsrc/b.ts');
    // count 归零 → 隐藏（宿主「全部确认」后推 0）
    dispatch({ type: 'file_changes', count: 0, files: [] });
    expect(bar.hidden).toBe(true);
  });

  it('常驻条插在输入栏之前（与 pending-queue-bar 同位置范式）', () => {
    mountChatView();
    dispatch({ type: 'file_changes', count: 1, files: ['a.md'] });
    const bar = document.querySelector('.file-changes-bar') as HTMLElement;
    const inputBar = document.getElementById('inputBar') as HTMLElement;
    // 位置断言：插到 inputBar 的**前一个兄弟**（若实现改成 append 会立即变红）
    expect(bar.nextElementSibling).toBe(inputBar);
    // 主位外框选择器真绑定：静态链 #dockPanel → 主位条 → #inputBar（2026-11-26 真机反馈）
    expect(bar.matches('#dockPanel + .file-changes-bar')).toBe(true);
  });

  it('「全部确认」按钮 → post confirm_all_file_changes', () => {
    const { postMessage } = mountChatView();
    dispatch({ type: 'file_changes', count: 1, files: ['a.md'] });
    (document.querySelector('.file-changes-bar__confirm') as HTMLButtonElement).click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'confirm_all_file_changes' });
  });

  it('「全部回退」按钮 → post revert_all_file_changes（二次确认在 host 侧，webview 不做前置拦截）', () => {
    const { postMessage } = mountChatView();
    dispatch({ type: 'file_changes', count: 1, files: ['a.md'] });
    (document.querySelector('.file-changes-bar__revert') as HTMLButtonElement).click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'revert_all_file_changes' });
  });

  it('常驻条标题行 = 展开开关：点一下展开清单、再点收起（aria-expanded 与 hidden 同步）', () => {
    mountChatView();
    dispatch({ type: 'file_changes', count: 2, files: ['src/a.md', 'src/b.ts'] });
    const toggle = document.querySelector('.file-changes-bar__toggle') as HTMLButtonElement;
    const list = document.querySelector('.file-changes-bar__list') as HTMLElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(list.hidden).toBe(true);
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(list.hidden).toBe(false);
    // 清单每行 = 一条原样相对路径，可点
    expect(
      Array.from(list.querySelectorAll('.file-changes-bar__file')).map((r) => r.textContent),
    ).toEqual(['src/a.md', 'src/b.ts']);
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(list.hidden).toBe(true);
  });

  it('展开态：Esc / 点面板外部收起（点清单内部不误收，aria 与 hidden 同步）', () => {
    mountChatView();
    dispatch({ type: 'file_changes', count: 2, files: ['src/a.md', 'src/b.ts'] });
    const toggle = document.querySelector('.file-changes-bar__toggle') as HTMLButtonElement;
    const list = document.querySelector('.file-changes-bar__list') as HTMLElement;
    toggle.click(); // 展开
    expect(list.hidden).toBe(false);
    // 点清单内部的文件行 → 不收起（外部点击委托用 contains 排除内部）
    (list.querySelector('.file-changes-bar__file') as HTMLButtonElement).click();
    expect(list.hidden).toBe(false);
    // Esc 收起
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(list.hidden).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    // 再展开，点面板外部（body）收起
    toggle.click();
    expect(list.hidden).toBe(false);
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(list.hidden).toBe(true);
  });

  it('展开清单的 toggle 无 title 遮蔽：hover 命中 bar 的清单兜底（子 title 不再盖父 title）', () => {
    mountChatView();
    dispatch({ type: 'file_changes', count: 1, files: ['a.md'] });
    const toggle = document.querySelector('.file-changes-bar__toggle') as HTMLButtonElement;
    const bar = document.querySelector('.file-changes-bar') as HTMLElement;
    expect(toggle.hasAttribute('title')).toBe(false);
    expect(bar.title).toBe('a.md');
  });

  it('点展开清单的某一行 → post open_changed_file（路径原样回传，webview 不解析）', () => {
    const { postMessage } = mountChatView();
    dispatch({ type: 'file_changes', count: 2, files: ['src/a.md', 'src/b.ts'] });
    const list = document.querySelector('.file-changes-bar__list') as HTMLElement;
    const rows = list.querySelectorAll('.file-changes-bar__file');
    (rows[1] as HTMLButtonElement).click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'open_changed_file', path: 'src/b.ts' });
  });

  it('清单每行独立「确认」按钮 → post confirm_all_file_changes 带该行 path（FILE-CHANGES-FLOAT-1）', () => {
    const { postMessage } = mountChatView();
    dispatch({ type: 'file_changes', count: 2, files: ['src/a.md', 'src/b.ts'] });
    const list = document.querySelector('.file-changes-bar__list') as HTMLElement;
    const rows = list.querySelectorAll('.file-changes-bar__row');
    expect(rows).toHaveLength(2);
    // 每行 = 打开按钮 + 确认按钮两个兄弟，button 不嵌 button（HTML 合法）
    const secondConfirm = rows[1]!.querySelector(
      '.file-changes-bar__file-confirm',
    ) as HTMLButtonElement;
    expect(secondConfirm).not.toBeNull();
    secondConfirm.click();
    // 带 path 的单文件确认；打开按钮与全量按钮的 payload 都不被改写
    expect(postMessage).toHaveBeenCalledWith({
      type: 'confirm_all_file_changes',
      path: 'src/b.ts',
    });
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'open_changed_file', path: 'src/b.ts' });
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'confirm_all_file_changes' });
  });

  it('清单每行独立「回退」按钮 → post revert_all_file_changes 带该行 path（FILE-CHANGES-FLOAT-1）', () => {
    const { postMessage } = mountChatView();
    dispatch({ type: 'file_changes', count: 2, files: ['src/a.md', 'src/b.ts'] });
    const list = document.querySelector('.file-changes-bar__list') as HTMLElement;
    const rows = list.querySelectorAll('.file-changes-bar__row');
    expect(rows).toHaveLength(2);
    // 每行 = 打开 + 确认 + 回退三兄弟按钮，button 不嵌 button（HTML 合法）
    const firstRevert = rows[0]!.querySelector(
      '.file-changes-bar__file-revert',
    ) as HTMLButtonElement;
    expect(firstRevert).not.toBeNull();
    firstRevert.click();
    // 带 path 的单文件回退；头部全量回退的无字段 payload 不被改写
    expect(postMessage).toHaveBeenCalledWith({
      type: 'revert_all_file_changes',
      path: 'src/a.md',
    });
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'revert_all_file_changes' });
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'open_changed_file', path: 'src/a.md' });
  });

  it('清单随新快照全量重建 + 保留 title 兜底（展开态不被重渲染关掉）', () => {
    mountChatView();
    dispatch({ type: 'file_changes', count: 1, files: ['a.md'] });
    const toggle = document.querySelector('.file-changes-bar__toggle') as HTMLButtonElement;
    const bar = document.querySelector('.file-changes-bar') as HTMLElement;
    toggle.click(); // 展开
    dispatch({ type: 'file_changes', count: 2, files: ['a.md', 'b.ts'] }); // 新快照
    const list = document.querySelector('.file-changes-bar__list') as HTMLElement;
    // 行数随快照更新、展开态保持、hover 清单仍在（不带伤：hover 是补充入口）
    expect(list.querySelectorAll('.file-changes-bar__file').length).toBe(2);
    expect(list.hidden).toBe(false);
    expect(bar.title).toBe('a.md\nb.ts');
    // 归零 → 收起（下次有改动不残留旧展开面板）
    dispatch({ type: 'file_changes', count: 0, files: [] });
    expect(list.hidden).toBe(true);
  });

  // ─── send click 路由统一（验证宿主路由契约） ───

  it('thinking + 空输入点击 send → post stop（停止）', () => {
    const { postMessage } = mountChatView();
    const send = document.getElementById('send') as HTMLButtonElement;
    dispatchTurn({ phase: 'running' });
    send.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'stop' });
  });

  it('paused + 空输入点击 send → post stop（丢弃检查点，硬停止）', () => {
    const { postMessage } = mountChatView();
    const send = document.getElementById('send') as HTMLButtonElement;
    dispatchTurn({ phase: 'waiting', reason: 'pause' });
    send.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'stop' });
  });

  it('thinking + 有输入点击 send → post send（宿主路由 interject）', () => {
    const { postMessage } = mountChatView();
    const send = document.getElementById('send') as HTMLButtonElement;
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatchTurn({ phase: 'running' });
    input.value = '插队';
    input.dispatchEvent(new Event('input'));
    send.click();
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'input', kind: 'send', text: '插队' }),
    );
  });
});

describe('chatView 事件流对齐（P1 事件流 / P2 活动指标）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // chatView.ts 无 type: 'handoff' handler（handoff → 消息已并入 done chunk）

  it('retry 渲染「LLM 重试 n/m」低扰提示条', () => {
    mountChatView();
    dispatch({ type: 'retry', attempt: 1, maxRetries: 3, delayMs: 200, error: 'ECONNRESET' });
    const activityBar = document.getElementById('activityBar') as HTMLElement;
    expect(activityBar.hidden).toBe(false);
    expect(activityBar.textContent).toContain('Retrying LLM call 1/3');
  });

  it('paused 渲染「Agent 已暂停」提示条', () => {
    mountChatView();
    dispatch({ type: 'paused' });
    const activityBar = document.getElementById('activityBar') as HTMLElement;
    expect(activityBar.hidden).toBe(false);
    expect(activityBar.textContent).toContain('Agent paused');
  });

  it('guardrailBlocked chunk 不再弹提示条、文本正常追加（排雷 2026-08-17，阻断文案由内核 content 承载）', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '被阻断的回复', guardrailBlocked: true });
    // 阻断提示不弹 banner（避免与消息体文案双份 + 输入/输出语义错位），提示条保持隐藏
    const activityBar = document.getElementById('activityBar') as HTMLElement;
    expect(activityBar.hidden).toBe(true);
    // 文本正常追加到 assistant 消息（阻断 ≠ 丢弃内容）
    const body = document.querySelector('.msg.assistant .msg-body');
    expect(body?.textContent?.trim()).toBe('被阻断的回复');
  });

  it('metrics 首推渲染进抽屉时间段：入口亮未读徽章，但抽屉不自动弹（C1 宪法④）', () => {
    mountChatView();
    const chip = document.querySelector('.status-dock__chip') as HTMLButtonElement;
    const panel = document.querySelector('.status-dock__panel') as HTMLElement;
    const metrics = document.getElementById('activityMetrics') as HTMLElement;
    // 未推送前：入口/抽屉体皆隐藏（时间线节点静态在骨架中，随 panel 一起不可见）
    expect(chip.hidden).toBe(true);
    expect(panel.hidden).toBe(true);

    dispatch({
      type: 'metrics',
      fingerprints: { systemPromptHash: 'a1b2c3d4e5f6' },
      metrics: { llmCallCount: 5, toolFailureCount: 1, truncationCount: 0 },
    });

    // metrics 只进抽屉时间段，不占用主状态条（P2 不占主条）
    const activityBar = document.getElementById('activityBar') as HTMLElement;
    expect(activityBar.hidden).toBe(true);
    expect(metrics.hidden).toBe(false);
    // C1：首推只让入口可达 + 亮未读徽章，抽屉体仍隐藏（宪法④ 不自动弹）
    expect(chip.hidden).toBe(false);
    expect(chip.textContent).toBe('Activity');
    expect(chip.classList.contains('is-unread')).toBe(true);
    expect(panel.hidden).toBe(true);
    // 用户主动拉开后才看到内容
    chip.click();
    expect(panel.hidden).toBe(false);
    expect(metrics.textContent).toContain('Round fingerprint: system prompt a1b2c3d4e5f6');
    expect(metrics.textContent).toContain('Cumulative: 5 LLM calls');
  });

  it('P0 错误显示期间 P1 低扰不打断（错误优先保护，P1 仅进详情历史）', () => {
    mountChatView();
    const activityBar = document.getElementById('activityBar') as HTMLElement;
    const list = document.getElementById('activityList') as HTMLElement;
    // 先发错误（P0）
    dispatch({ type: 'notice', level: 'error', message: '会话异常：超时' });
    expect(activityBar.textContent).toContain('会话异常');
    expect(activityBar.className).toContain('error');
    // 错误显示期间来低扰 info → 不覆盖主条，仅进历史
    dispatch({
      type: 'process_event',
      event: {
        type: 'memory_added',
        seq: 1,
        ts: '',
        payload: { id: 'm1', name: '决策：数据库用 PG', source: 'round-summary' },
      },
    });
    expect(activityBar.textContent).toContain('会话异常'); // 主条仍保持错误
    expect(activityBar.className).toContain('error');
    // 低扰信息进入详情历史（不丢失）
    expect(list.textContent).toContain('Memory added: 决策：数据库用 PG');
    // 新错误覆盖旧错误（P0 覆盖 P0）
    dispatch({ type: 'notice', level: 'error', message: '护栏规则未生效' });
    expect(activityBar.textContent).toContain('护栏规则未生效');
  });

  it('活动历史有界回溯：被覆盖的提示全部记录进详情（含时间戳）', () => {
    mountChatView();
    const list = document.getElementById('activityList') as HTMLElement;
    dispatch({ type: 'retry', attempt: 1, maxRetries: 3, delayMs: 200, error: 'ECONNRESET' });
    dispatch({
      type: 'process_event',
      event: {
        type: 'memory_added',
        seq: 1,
        ts: '',
        payload: { id: 'm1', source: 'round-summary', name: '决策：数据库用 PG' },
      },
    });
    dispatch({ type: 'paused' });
    // 历史累积三条，全部可见（不互相覆盖丢失）
    expect(list.textContent).toContain('Retrying LLM call 1/3');
    expect(list.textContent).toContain('决策：数据库用 PG');
    expect(list.textContent).toContain('Agent paused');
    // 每条带时间戳（.activity-list__time 存在）
    expect(list.querySelectorAll('.activity-list__time').length).toBeGreaterThanOrEqual(3);
  });
});

// ═══════════════════════════════════════════════════════════
// P4 · 状态抽屉 C1：时间线静态固定 + 未读只亮入口徽章（UI-CONFIRM-P10 收口）
// ═══════════════════════════════════════════════════════════
// 止血版（follower）两处旧伤：①#activityDetail 是随 #activityBar 进出的随从节点——
// 条 2500ms 自动撤，详情被一起陪葬（条撤后历史不可达）；②「详情有自己的 <details>.open
// 折叠轴 + 抽屉展开轴」两套折叠语义并存，靠 reconcileActivityDetailVisibility 缝合。
// C1 终态（ADR-037 四宪法）：时间线**静态固定**在 #dockPanel 第二段，永不参与搬运；
// details 退化为普通 div，折叠轴只剩 #dockChip 点击翻转的 _dockExpanded 一个；
// 未读只亮入口徽章，抽屉从不自动弹；入口判据（2026-12-20 修订）＝
// 「被收纳条>0 ‖ 未读 ‖ 正展开」——历史/指标「有内容」不再等于「该占位」。
describe('P4 状态抽屉：时间线静态固定 + 未读只亮入口徽章（C1 · UI-CONFIRM-P10）', () => {
  const detail = (): HTMLElement => document.getElementById('activityDetail') as HTMLElement;
  const actBar = (): HTMLElement => document.getElementById('activityBar') as HTMLElement;
  /** 瞬态提示浮层槽（UI-TOAST-1）：activity 浮层主位的定位锚（零高度静态节点） */
  const slot = (): HTMLElement => document.getElementById('activityToastSlot') as HTMLElement;
  const panel = (): HTMLElement => document.querySelector('.status-dock__panel') as HTMLElement;
  const chip = (): HTMLButtonElement =>
    document.querySelector('.status-dock__chip') as HTMLButtonElement;
  const controls = (): HTMLElement => document.getElementById('dockControls') as HTMLElement;

  /** 触发一条info 活动（进历史，不标未读——本仓 2026-12-20 起 info 不算「有事」） */
  function pushActivity(text: string): void {
    dispatch({ type: 'notice', level: 'info', message: text });
  }

  /** 触发一条error 活动：唯一「必须让用户知道」的等级，入口据此亮起（有事才现） */
  function pushError(text = '会话异常：超时'): void {
    dispatch({ type: 'notice', level: 'error', message: text });
  }

  /**
   * 模拟用户点抽屉入口（C1 唯一折叠轴；旧 details 的 open/toggle 已整组拆除，
   * jsdom 不再需要手动派发 toggle——chip 点击监听就是生产真实链路）。
   * 每调一次翻转一次：展开＝已读，再调＝收起。
   */
  function toggleDrawer(): void {
    chip().click();
  }

  it('🔴 未读治本：error 只亮入口徽章、抽屉不自动弹；拉开已读，收起后入口随即隐去（有事才现）', () => {
    mountChatView();
    // 初始：入口/抽屉体皆不可达
    expect(chip().hidden).toBe(true);
    expect(panel().hidden).toBe(true);
    pushError('会话异常：超时');
    // 未读 ⇒ 入口可达 + 亮徽章 + 文案「活动」（单条活跃无收纳，rest=0）；抽屉体仍隐藏
    expect(chip().hidden).toBe(false);
    expect(chip().textContent).toBe('Activity');
    expect(chip().classList.contains('is-unread')).toBe(true);
    expect(chip().getAttribute('aria-expanded')).toBe('false');
    expect(panel().hidden).toBe(true); // 宪法④：不自动弹
    // 用户拉开 ⇒ 抽屉体显形、徽章消（拉开＝已读）；内容没丢（历史在时间段里）
    toggleDrawer();
    expect(panel().hidden).toBe(false);
    // 🔴 入口不能在这一刻消失：拉开只清未读不新增收纳条，判据若漏「正展开」则
    // chip 被 !chipVisible 藏起、抽屉同帧被合上 ⇒ 点击表现为毫无反应（首版实测）
    expect(chip().hidden).toBe(false);
    expect(chip().getAttribute('aria-expanded')).toBe('true');
    expect(chip().classList.contains('is-unread')).toBe(false);
    expect(detail().querySelector('#activityList')?.textContent).toContain('会话异常：超时');
    // 🔴 2026-12-20 起与旧语义分道：无事（rest=0、未读已清、已收起）⇒ 入口不再占位。
    // 历史仍在，只是不拿一个常驻按钮去提醒用户「这里有点东西」。
    toggleDrawer();
    expect(panel().hidden).toBe(true);
    expect(chip().hidden).toBe(true);
    // 再出一条 error ⇒ 入口立刻回来（可按需查看，不是一次性的）
    pushError('护栏规则未生效');
    expect(chip().hidden).toBe(false);
    expect(chip().classList.contains('is-unread')).toBe(true);
  });

  it('info 级活动不点亮入口（信息噪点治理）：只进历史，入口保持隐藏；打开抽屉仍能查到', () => {
    mountChatView();
    pushActivity('正在思考');
    expect(chip().hidden).toBe(true); // 主条自己就是全部信息，不需要第二个入口
    // 真有 error 时入口才现身，且历史里 info 一条不丢
    pushError();
    toggleDrawer();
    expect(detail().querySelector('#activityList')?.textContent).toContain('正在思考');
  });

  it('新活动重新标未读（未读不是一次性开关），但始终不自动弹', () => {
    mountChatView();
    pushError('第一条');
    toggleDrawer(); // 拉开（已读）
    expect(panel().hidden).toBe(false);
    toggleDrawer(); // 收起
    expect(panel().hidden).toBe(true);
    expect(chip().hidden).toBe(true); // 无事 ⇒ 入口隐去
    // 真实交互链：读过 → 收起 → 新 error 到达 ⇒ 徽章重新亮，抽屉体仍隐藏
    pushError('第二条');
    expect(chip().classList.contains('is-unread')).toBe(true);
    expect(panel().hidden).toBe(true);
  });

  it('展开态收到新活动不重复标未读（用户正在看，别在他眼皮底下亮徽章）', () => {
    mountChatView();
    pushError('第一条');
    toggleDrawer(); // 拉开＝已读
    // 仍展开 ⇒ 新活动不再标未读，抽屉体保持展开
    pushError('第二条');
    expect(chip().classList.contains('is-unread')).toBe(false);
    expect(panel().hidden).toBe(false);
  });

  it('🔴 控件段收容：activity 被收纳时条进 #dockControls；时间线始终静态固定在抽屉体（变异：条搬进 panel 根或时间线随搬必红）', () => {
    mountChatView();
    // fileChanges(priority 3) 压过 activity(priority 1) ⇒ activity 降为被收纳
    pushActivity('正在思考');
    dispatch({ type: 'file_changes', files: ['a.md'] });
    const fcBar = document.querySelector('.file-changes-bar') as HTMLElement;
    // 主位是 fileChanges：可见、在抽屉体外
    expect(fcBar.hidden).toBe(false);
    expect(panel().contains(fcBar)).toBe(false);
    // 🔴 被收纳的是**条**：进控件段（直接父 = #dockControls）
    expect(controls().contains(actBar())).toBe(true);
    expect(actBar().parentElement).toBe(controls());
    // 🔴 时间线不参与任何搬运：直接父恒为抽屉体，且不在控件段内（两段分离）
    expect(detail().parentElement).toBe(panel());
    expect(controls().contains(detail())).toBe(false);
    // chip = +1（rest=1：被收纳的 activity 条）
    expect(chip().textContent).toBe('+1');
  });

  it('抽屉收起态：被收纳条随抽屉隐藏；时间线可见性也只随抽屉体（不出现「条没了详情还在」）', () => {
    mountChatView();
    pushActivity('正在思考');
    dispatch({ type: 'file_changes', files: ['a.md'] });
    // 抽屉默认收起：体隐藏、被收纳条隐藏（时间线节点本身不挂 hidden，它随 panel 不可见）
    expect(panel().hidden).toBe(true);
    expect(actBar().hidden).toBe(true);
    // 拉开：条与时间线同时可见
    toggleDrawer();
    expect(panel().hidden).toBe(false);
    expect(actBar().hidden).toBe(false);
    // 收起：一起藏回
    toggleDrawer();
    expect(panel().hidden).toBe(true);
    expect(actBar().hidden).toBe(true);
  });

  it('activity 条升主位时只条移出控件段；时间线静态不动（C1 与 follower 时代的根本差异）', () => {
    mountChatView();
    pushActivity('正在思考');
    dispatch({ type: 'file_changes', files: ['a.md'] });
    expect(controls().contains(actBar())).toBe(true);
    expect(detail().parentElement).toBe(panel());
    // fileChanges 撤出 ⇒ activity 升主位
    dispatch({ type: 'file_changes', files: [] });
    expect(actBar().hidden).toBe(false);
    expect(controls().contains(actBar())).toBe(false);
    // 🔴 时间线仍在抽屉体——它不再有「随条回主位区」这回事
    expect(detail().parentElement).toBe(panel());
    expect(panel().hidden).toBe(true); // 不自动弹
    // 升主位的是一条 info：主条已承载信息、无收纳、无未读 ⇒ 入口不占位（有事才现）
    expect(chip().hidden).toBe(true);
  });

  it('静态链：浮层主位定位于 toast 槽，其下恒为静态抽屉体/入口（UI-TOAST-1 · C1 链 = 非活跃条 → chip → panel → inputBar）', () => {
    mountChatView();
    pushActivity('正在思考');
    const inputBar = document.getElementById('inputBar') as HTMLElement;
    // 浮层化（UI-TOAST-1）：activity 主位不再插 inputBar 前（不占流），而是搬进
    // toast 槽 + 打浮层类（CSS 切绝对定位）——消息区不再被提示条生灭挤兑
    expect(slot().contains(actBar())).toBe(true);
    expect(actBar().classList.contains('is-toast')).toBe(true);
    expect(actBar().hidden).toBe(false);
    // 流内链保持干净：inputBar 前一位恒为静态抽屉体；时间线是抽屉体的静态子节点，
    // 永不跑到主位链上（浮层化后「主位条紧贴输入区」的位置纪律由静态链继承）
    expect(inputBar.previousElementSibling).toBe(panel());
    expect(panel().previousElementSibling).toBe(chip());
    expect(detail().parentElement).toBe(panel());
  });

  it('🔴 免重排真行为锁：主位构成不变时浮层主位不被搬动（判据退化必红）', () => {
    // 静态断言锁不住「有没有搬」：搬一个已在位的节点，终态 DOM 完全相同 ⇒
    // 终态断言天生抓不到（探针实测：把判据退回错误写法时静态断言仍全绿，而真机上主位条
    // 每轮瞬移= P8 修掉的闪烁复发）。本条改为**行为观测**：拦截父节点 insertBefore 与
    // toast 槽 appendChild——浮层化后主位的两个可能搬移动作（UI-TOAST-1）。
    //
    // 🔴 场景选「主位**独占**」而非「加一条低优先级 B 类条」：后者会让 head 移入
    // #dockControls（主位换成另一条），属**必要**重排，不是免重排判据要管的事。
    // 只让主位独占时，任何搬移都是纯浪费 = 闪烁。
    mountChatView();
    pushActivity('正在思考');
    const act = actBar();
    const parent = (document.getElementById('inputBar') as HTMLElement).parentNode as HTMLElement;
    const toastSlot = slot();
    const moved: Node[] = [];
    const origInsert = parent.insertBefore.bind(parent);
    const origAppend = toastSlot.appendChild.bind(toastSlot);
    parent.insertBefore = function patched<T extends Node>(n: T, ref: Node | null): T {
      moved.push(n);
      return origInsert(n, ref);
    } as typeof parent.insertBefore;
    toastSlot.appendChild = function patchedAppend<T extends Node>(n: T): T {
      moved.push(n);
      return origAppend(n);
    } as typeof toastSlot.appendChild;
    try {
      // 再来一条同类活动：activity 仍active、仍独占主位、fixed 仍 false ⇒ 链不变
      pushActivity('仍在思考');
    } finally {
      parent.insertBefore = origInsert;
      toastSlot.appendChild = origAppend;
    }
    // 浮层主位一次都不该被搬（搬已在槽内的节点 = 真机上整条瞬移）
    expect(moved).not.toContain(act);
    expect(slot().contains(act)).toBe(true);
    expect(act.classList.contains('is-toast')).toBe(true);
  });

  it('🔴 结构纪律：非活跃条退到 chip 之上，浮层主位不占流（inputBar 前恒为静态抽屉体，变异必红）', () => {
    // 浮层化后（UI-TOAST-1）activity 主位出流（定位于 toast 槽），「主位条 ↔ 输入区」
    // 的位置纪律由静态链继承：inputBar 前一位恒为 #dockPanel。非活跃条仍统一
    // insertBefore(#dockChip)——若错误地退到 anchor 前，隐藏节点会夹在「抽屉体 ↔ inputBar」
    // 中间：破坏位置范式（点击穿透、点击区错位），本条即红。
    // 判据用**物理相邻**（不「跳过隐藏节点」）：隐藏节点夹在中间一样破坏位置范式。
    mountChatView();
    // 先造一条「注册过但已停用」的 B 类条（fileChanges 走 建条→激活→停用 全链）
    dispatch({ type: 'file_changes', files: ['a.md'] });
    dispatch({ type: 'file_changes', files: [] });
    pushActivity('正在思考');
    const inputBar = document.getElementById('inputBar') as HTMLElement;
    expect(inputBar.previousElementSibling).toBe(panel());
    expect(panel().previousElementSibling).toBe(chip());
    // 浮层主位在槽内、带浮层类、可见（出流不占输入区前的流内位）
    expect(slot().contains(actBar())).toBe(true);
    expect(actBar().classList.contains('is-toast')).toBe(true);
    expect(actBar().hidden).toBe(false);
  });

  it('🔴 结构纪律：有第二个 dock 条同活时浮层主位仍在槽内（收纳走控件段，不顶主位）', () => {
    // 上一条只覆盖「有停用条」；本条覆盖有被收纳条时：rest 进 #dockControls（静态节点），
    // 浮层主位定位于 toast 槽不受任何影响，流内链也保持干净。
    mountChatView();
    pushActivity('正在思考');
    // 加一条更低的 B 类条（background 垫底）⇒ chip 显 +1，但主位仍是 activity（浮层）
    dispatch({
      type: 'background_tasks',
      items: [{ id: 'bg1', command: 'ls', status: 'running' }],
    });
    const inputBar = document.getElementById('inputBar') as HTMLElement;
    const bgBar = document.querySelector('.background-tasks-bar') as HTMLElement;
    // 浮层主位：在槽内、带浮层类；被收纳条在控件段（不顶主位、不进流内链）
    expect(slot().contains(actBar())).toBe(true);
    expect(actBar().classList.contains('is-toast')).toBe(true);
    expect(controls().contains(bgBar)).toBe(true);
    expect(inputBar.previousElementSibling).toBe(panel());
    expect(chip().textContent).toBe('+1');
  });

  // ═══════════════════════════════════════════════════════════
  // P4 补审 · 止血期三处残余缺陷在 C1 的落点（信号口径原样保留）
  // ═══════════════════════════════════════════════════════════
  // ① 未读判据曾把 activityMetrics.hidden（**渲染结果**，只置 false 从不复位）当事实，
  //    第二版改「渲染全文快照 diff」仍错：宿主每轮推 metrics，llmCallCount/token 是累计
  //    计数、每轮必涨 ⇒ 每轮弹一次 = 换壳常驻。定案：未读只由**诊断信号**驱动
  //    （metricsSignalOf：失败/截断/未解析意图/安全审计 denied/指纹）。C1 只换呈现面——
  //    从「详情区显形」改为「入口徽章亮」，信号口径一个字段没动。
  // ② ③的止血机制（details.open 第二轴 / follower 随从显隐）已在 C1 整组拆除，
  //    对应守卫改写成「不自动弹 + 时间线静态存活 + 不替用户合抽屉」，见补审 B。
  describe('P4 补审 A：metrics 诊断信号量驱动入口徽章（累计计数不是新闻）', () => {
    const metrics = (): HTMLElement => document.getElementById('activityMetrics') as HTMLElement;

    /**
     * 推一条 metrics（默认指纹与诊断量固定，llmCallCount 单独可控）。
     * 便于构造「只有累计计数变」与「诊断信号真变」两种场景。
     */
    function pushMetrics(llmCallCount: number, extra?: Record<string, unknown>): void {
      dispatch({
        type: 'metrics',
        fingerprints: { systemPromptHash: 'a1b2c3d4e5f6' },
        metrics: { llmCallCount, toolFailureCount: 1, truncationCount: 0, ...extra },
      });
    }

    /** 模拟用户拉开抽屉读过、再收起（真实「读过」动作链；C1 唯一折叠轴 = chip 点击） */
    function readAndCollapse(): void {
      chip().click();
      chip().click();
    }

    it('🔴 核心守卫：读过后仅累计计数增长不重新亮徽章（变异：llmCallCount 纳入信号必红）', () => {
      mountChatView();
      pushMetrics(5);
      // 首推信号出现 ⇒ 入口亮未读徽章，但抽屉体不自动弹
      expect(chip().classList.contains('is-unread')).toBe(true);
      expect(panel().hidden).toBe(true);
      readAndCollapse();
      // 🔴 llmCallCount 5→9 只是仪表盘读数滚动，信号未变 ⇒ **不得**重新亮徽章，
      // 否则「每轮都推 + 每轮必涨」把 metricsUnread 喂成常驻（换壳不换病）
      pushMetrics(9);
      expect(chip().classList.contains('is-unread')).toBe(false);
      expect(panel().hidden).toBe(true);
    });

    it('同信号重复推送不标未读（新闻按信号判，不按「推过」判）', () => {
      mountChatView();
      pushMetrics(5);
      readAndCollapse();
      // 完全相同的信号再推一次 ⇒ 无新东西 ⇒ 不提示
      pushMetrics(5);
      expect(chip().classList.contains('is-unread')).toBe(false);
    });

    it('🔴 诊断信号变化（失败数 / 指纹）收起态重新亮徽章（变异：信号漏收 fail 或 fp 必红）', () => {
      mountChatView();
      pushMetrics(5);
      readAndCollapse();
      // 失败数 1→2 = 真出了事 ⇒ 重新唤起（徽章亮，仍不自动弹）
      pushMetrics(9, { toolFailureCount: 2 });
      expect(chip().classList.contains('is-unread')).toBe(true);
      expect(panel().hidden).toBe(true);
      // 指纹变化（系统提示换了）同属诊断信号 ⇒ 读过后仍应再次唤起
      readAndCollapse();
      dispatch({
        type: 'metrics',
        fingerprints: { systemPromptHash: 'f0e1d2c3b4a5' },
        metrics: { llmCallCount: 10, toolFailureCount: 2, truncationCount: 0 },
      });
      expect(chip().classList.contains('is-unread')).toBe(true);
    });

    it('拉开中到达的新信号当场消费：看着它发生，收起后不反标未读', () => {
      mountChatView();
      pushMetrics(5);
      chip().click(); // 拉开
      // 展开态下诊断信号变化（失败数 1→2）⇒ 当场记为已读，不亮徽章
      pushMetrics(42, { toolFailureCount: 2 });
      expect(chip().classList.contains('is-unread')).toBe(false);
      expect(metrics().textContent).toContain('2 tool failures'); // 内容照常刷新
      // 收起后不反标；同信号继续推也安静
      chip().click();
      pushMetrics(43, { toolFailureCount: 2 });
      expect(chip().classList.contains('is-unread')).toBe(false);
    });

    it('新活动仍能重新亮徽章（metrics 修好不牵连活动路径）', () => {
      mountChatView();
      pushMetrics(5);
      readAndCollapse();
      // 收起态来一条 error ⇒ 活动未读位标未读（徽章统一在入口）
      dispatch({ type: 'notice', level: 'error', message: '会话异常：超时' });
      expect(chip().classList.contains('is-unread')).toBe(true);
      expect(panel().hidden).toBe(true);
    });

    it('指标块渲染与抽屉显隐解耦（渲染职责不被未读判据劫持）', () => {
      // 回归锁：判据一度拿 activityMetrics.hidden 当事实源 ⇒ 渲染结果反向污染显隐决策。
      // 本条锁住「指标块画出来了（hidden=false）但读过收起后抽屉体隐藏、入口也随未读退场」。
      mountChatView();
      pushMetrics(5);
      expect(metrics().hidden).toBe(false); // 指标块已渲染
      readAndCollapse();
      expect(metrics().hidden).toBe(false); // 指标块仍在（内容不丢）
      expect(panel().hidden).toBe(true); // 但抽屉体收起
      // 无事才现：未读已清、无收纳条 ⇒ 入口不占位（旧语义「metrics 常驻入口」已退役）
      expect(chip().hidden).toBe(true);
    });

    it('🔴 审计守卫：path-allow 正常累计（total 涨/denied 不涨）不重亮；新增拒绝才唤起（变异：信号用 total 必红）', () => {
      mountChatView();
      // 局部 helper：模拟内核真实行为——AI 每轮读文件，白名单放行也发 path-allow 审计，
      // 宿主 total 无条件累加；只有 path-deny/write-decline 才让 denied 涨。
      const pushAudit = (llmCalls: number, total: number, denied: number): void => {
        dispatch({
          type: 'metrics',
          fingerprints: { systemPromptHash: 'a1b2c3d4e5f6' },
          metrics: { llmCallCount: llmCalls, toolFailureCount: 1, truncationCount: 0 },
          securityAudit: {
            total,
            denied,
            recent:
              denied > 0
                ? [{ type: 'path-deny', path: 'out.js', reason: '路径越界，不在白名单内' }]
                : [{ type: 'path-allow', path: 'foo.ts' }],
          },
        });
      };
      // 首轮 3 次审计全放行（denied=0）：首推因信号首次出现亮徽章，读过后收起
      pushAudit(3, 3, 0);
      readAndCollapse();
      // 下一轮 AI 又读 4 个文件：llmCallCount 3→7、total 3→7，但 denied 恒 0
      // ⇒ 全是正常操作，**不得**重新亮徽章（total 入信号则此处必红 = 每轮弹一次）
      pushAudit(7, 7, 0);
      expect(chip().classList.contains('is-unread')).toBe(false);
      // 真被拒一次：denied 0→1 = 出了安全事件 ⇒ 重新唤起
      pushAudit(8, 8, 1);
      expect(chip().classList.contains('is-unread')).toBe(true);
    });
  });

  describe('P4 补审 B：条自动撤时时间线存活 + 唯一折叠轴不被裁决翻转（C1 终态）', () => {
    // error 条 8000ms 自动撤是本组的触发源，统一切假钟，afterEach 还原防污染他组
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('🔴 拉开态：未读消费后抽屉保持展开（变异：dock.resolve() 按未读位强制合抽屉必红）', () => {
      mountChatView();
      pushActivity('正在思考');
      toggleDrawer(); // 拉开即消费未读
      expect(chip().classList.contains('is-unread')).toBe(false);
      // 未读位已空，抽屉仍必须保持展开——折叠轴只由用户点击翻转，裁决不替用户合
      expect(panel().hidden).toBe(false);
      expect(chip().getAttribute('aria-expanded')).toBe('true');
    });

    it('🔴 条 2500ms 自动撤：入口与时间线不陪葬，未读徽章仍在；拉开可见历史、收起后入口隐去（变异：入口判据退回 rest>0 必红）', () => {
      mountChatView();
      pushError('正在思考');
      expect(actBar().hidden).toBe(false);
      // error 条 8000ms 到期撤出收纳器
      vi.advanceTimersByTime(8000);
      expect(actBar().hidden).toBe(true);
      // 🔴 C1 闭合的核心缺口：条没了，入口仍可达（未读未消费）、文案退为「活动」
      expect(chip().hidden).toBe(false);
      expect(chip().textContent).toBe('Activity');
      expect(chip().classList.contains('is-unread')).toBe(true);
      expect(panel().hidden).toBe(true); // 不自动弹
      // 用户拉开 ⇒ 历史内容在（条死了历史不死）
      toggleDrawer();
      expect(panel().hidden).toBe(false);
      expect(detail().querySelector('#activityList')?.textContent).toContain('正在思考');
      // 收起 ⇒ 徽章已消、无事 ⇒ 入口退场（历史仍留档，下次有事再拉）
      toggleDrawer();
      expect(panel().hidden).toBe(true);
      expect(chip().hidden).toBe(true);
      expect(chip().classList.contains('is-unread')).toBe(false);
    });

    it('🔴 抽屉拉开时条自动撤：抽屉不被强制合上（变异：空 rest 时无条件收抽屉必红）', () => {
      mountChatView();
      pushError('正在思考');
      toggleDrawer(); // 用户正在看
      vi.advanceTimersByTime(8000); // 条撤
      expect(actBar().hidden).toBe(true);
      // 正在看的东西不许消失：唯一折叠轴不被 dock.resolve() 替用户翻回
      expect(panel().hidden).toBe(false);
      expect(chip().getAttribute('aria-expanded')).toBe('true');
      // 入口从「+N」语义退为「活动」（rest 清空，时间段仍在）
      expect(chip().textContent).toBe('Activity');
    });

    it('控件段随抽屉开合：被收纳条在 #dockControls 内显隐随抽屉，时间线同在抽屉体内', () => {
      mountChatView();
      pushActivity('正在思考');
      // fileChanges(priority 3) 压过 activity(priority 1) ⇒ activity 被收进控件段
      dispatch({ type: 'file_changes', files: ['a.md'] });
      expect(controls().contains(actBar())).toBe(true);
      expect(detail().parentElement).toBe(panel()); // 时间线静态固定
      expect(panel().hidden).toBe(true); // 抽屉收起
      expect(actBar().hidden).toBe(true);
      // 拉开抽屉 ⇒ 被收纳条与时间线同时可见
      chip().click();
      expect(panel().hidden).toBe(false);
      expect(controls().hidden).toBe(false);
      expect(actBar().hidden).toBe(false);
      // 收起抽屉 ⇒ 一起隐藏
      chip().click();
      expect(panel().hidden).toBe(true);
      expect(actBar().hidden).toBe(true);
    });
  });
});

// ═══════════════════════════════════════════════════════════
// UI-TOAST-1 · 瞬态提示浮层化（2026-10-24 真机反馈：「蓝条影响会话记录显示」）
// ═══════════════════════════════════════════════════════════
// 形态演进：B 类瞬态提示（#activityBar 的 info/error）从「流内占位条」改为「浮层」——
// dock.resolve() 主位为 activity 时把它搬进 #activityToastSlot（零高度定位锚）并打
// is-toast 类（CSS 切绝对定位，--z-bar 层浮于消息区底部，盖住消息区不盖抽屉/输入区）。
// 不变式（显隐/归位仍只由 dock.resolve() 单点裁决）：info 2500ms / error 8000ms；
// error 压 info（P0）；历史与未读在抽屉（与条解耦）；confirm 在场自动抑制
// （pickDockHead 首判 confirm ⇒ activity 非主位 ⇒ 不进槽，只进历史 + 未读）。
// 持久条（fileChanges/pendingQueue/background）与 A 类确认卡**不浮**——用户要操作它们。
// 覆盖边界：jsdom 无布局引擎，「浮层是否真的不挤消息区/不盖确认卡」必须真机验收
// （本块只证 DOM 结构、类标记与源码契约）。
describe('UI-TOAST-1 瞬态提示浮层化（活动条出流 · 不挤占消息区）', () => {
  const actBar = (): HTMLElement => document.getElementById('activityBar') as HTMLElement;
  const slot = (): HTMLElement => document.getElementById('activityToastSlot') as HTMLElement;
  const panel = (): HTMLElement => document.querySelector('.status-dock__panel') as HTMLElement;
  const chip = (): HTMLButtonElement =>
    document.querySelector('.status-dock__chip') as HTMLButtonElement;
  const controls = (): HTMLElement => document.getElementById('dockControls') as HTMLElement;
  const inputBar = (): HTMLElement => document.getElementById('inputBar') as HTMLElement;

  it('info 主位 ⇒ 浮层在槽内且出流（不占 flex 流 ⇒ 消息区不被挤兑）', () => {
    mountChatView();
    dispatch({ type: 'notice', level: 'info', message: '已停止生成' });
    // 浮层三件套：在槽内 + 浮层类 + 可见；流内链让位给静态抽屉体
    expect(slot().contains(actBar())).toBe(true);
    expect(actBar().classList.contains('is-toast')).toBe(true);
    expect(actBar().hidden).toBe(false);
    expect(inputBar().previousElementSibling).toBe(panel());
  });

  it('error 主位同样浮层化（fail-visible 不因出流降级）', () => {
    mountChatView();
    dispatch({ type: 'notice', level: 'error', message: '润色失败：boom' });
    expect(actBar().dataset.level).toBe('error');
    expect(slot().contains(actBar())).toBe(true);
    expect(actBar().classList.contains('is-toast')).toBe(true);
    expect(actBar().classList.contains('error')).toBe(true);
    expect(actBar().hidden).toBe(false);
  });

  it('🔴 confirm 在场 ⇒ 浮层抑制（只进收纳器/历史，不盖阻断卡）；收卡后恢复浮层', () => {
    mountChatView();
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_toast1',
      targetPath: '/workspace/p1.ts',
      tool: 'run_command',
      description: 'git push',
      permission: 'owner',
      beforeContent: null,
      hasDiff: false,
      timeoutMs: 30 * 60 * 1000,
    });
    // 阻断期来一条 info：activity 非 dock 主位（confirm 恒主位）⇒ 不进槽、不浮
    dispatch({ type: 'notice', level: 'info', message: '记忆命中 3 条' });
    expect(slot().contains(actBar())).toBe(false);
    expect(actBar().classList.contains('is-toast')).toBe(false);
    expect(controls().contains(actBar())).toBe(true);
    expect(actBar().hidden).toBe(true); // 抽屉收起 ⇒ 收纳条不可见（只进历史 + 未读）
    // 阻断卡恒紧贴输入框（浮层抑制的存在意义：不盖它）
    expect(inputBar().previousElementSibling).toBe(
      document.getElementById('writeConfirmCard') as HTMLElement,
    );
    // 收卡 ⇒ activity 仍在（2.5s 未到）⇒ 回浮层主位
    dispatch({ type: 'write_confirm_closed', requestId: 'wc_toast1' });
    expect(slot().contains(actBar())).toBe(true);
    expect(actBar().classList.contains('is-toast')).toBe(true);
    expect(actBar().hidden).toBe(false);
  });

  it('error 豁免仍胜过 priority：error + fileChanges 同活 ⇒ error 浮层、fileChanges 收纳', () => {
    mountChatView();
    dispatch({ type: 'file_changes', files: ['a.md'] }); // fileChanges 先占主位
    dispatch({ type: 'notice', level: 'error', message: 'boom' }); // error 豁免抢回主位
    expect(slot().contains(actBar())).toBe(true);
    expect(actBar().classList.contains('is-toast')).toBe(true);
    const fcBar = document.querySelector('.file-changes-bar') as HTMLElement;
    expect(controls().contains(fcBar)).toBe(true);
    expect(chip().textContent).toBe('+1');
  });

  it('浮层 → 收纳 → 再浮层：条在槽/控件段之间迁移且浮层类同步增删', () => {
    mountChatView();
    dispatch({ type: 'notice', level: 'info', message: '第一条' });
    expect(slot().contains(actBar())).toBe(true);
    // 高优先级条同活 ⇒ activity 降为收纳（出槽、去类、进控件段）
    dispatch({ type: 'file_changes', files: ['a.md'] });
    expect(slot().contains(actBar())).toBe(false);
    expect(actBar().classList.contains('is-toast')).toBe(false);
    expect(controls().contains(actBar())).toBe(true);
    expect(actBar().hidden).toBe(true); // 抽屉收起态
    // 高优先级条撤出 ⇒ activity 回浮层主位（进槽、加类、显形）
    dispatch({ type: 'file_changes', files: [] });
    expect(slot().contains(actBar())).toBe(true);
    expect(actBar().classList.contains('is-toast')).toBe(true);
    expect(actBar().hidden).toBe(false);
    expect(controls().contains(actBar())).toBe(false);
  });

  it('自动撤除后出槽归位：隐藏 + 去浮层类 + 停放在 chip 之上（timer 收尾不留浮层残迹）', () => {
    vi.useFakeTimers();
    try {
      mountChatView();
      dispatch({ type: 'notice', level: 'error', message: '提示' });
      expect(slot().contains(actBar())).toBe(true);
      vi.advanceTimersByTime(8000); // error 档自动撤
      expect(actBar().hidden).toBe(true);
      expect(slot().contains(actBar())).toBe(false);
      expect(actBar().classList.contains('is-toast')).toBe(false);
      // 停放位置：退到 chip 之前的非活跃区（注册序决定与 chip 之间还夹着谁——
      // confirm 卡同停该区，故不断言具体相邻者，只断言「在 chip 之前、不在流内链上」）
      const siblings = Array.from(inputBar().parentElement?.children ?? []);
      expect(siblings.indexOf(actBar())).toBeLessThan(siblings.indexOf(chip()));
      expect(inputBar().previousElementSibling).toBe(panel());
      // 历史与入口不陪葬（C1 不变式）：条撤了，未读还亮着，入口就在
      expect(chip().hidden).toBe(false);
      expect(chip().textContent).toBe('Activity');
    } finally {
      vi.useRealTimers();
    }
  });

  it('CSS 源码守卫：浮层形态令牌在位（零高度槽 + absolute + z-bar + toast 阴影 + error 变体）', () => {
    // jsdom 无布局引擎证不了「浮不浮/盖不盖」——形态契约用源码守卫钉住（T4 防线边界内：
    // 读生产样式文本，可抓「规则被删/令牌被换/源序被改」）。
    const css = readFileSync(join(__dirname, '..', 'styles', 'chatStyles.ts'), 'utf8');
    const html = readFileSync(join(__dirname, '..', 'panels', 'chatPanelHtml.ts'), 'utf8');
    expect(css).toContain('#activityToastSlot {');
    expect(css).toMatch(/#activityToastSlot \{[^}]*position: relative/);
    expect(css).toMatch(/#activityToastSlot \{[^}]*height: 0/);
    expect(css).toMatch(/\.activity-bar\.is-toast \{[^}]*position: absolute/);
    expect(css).toMatch(/\.activity-bar\.is-toast \{[^}]*z-index: var\(--z-bar\)/);
    expect(css).toMatch(/\.activity-bar\.is-toast \{[^}]*box-shadow: var\(--shadow-toast\)/);
    expect(css).toMatch(/\.activity-bar\.is-toast\.error \{[^}]*var\(--feedback-error-toast-bg\)/);
    // 源序纪律：is-toast 规则必须晚于 .activity-bar.info/.error（同 specificity 靠源序覆盖底色）
    expect(css.indexOf('.activity-bar.is-toast {')).toBeGreaterThan(
      css.indexOf('.activity-bar.info {'),
    );
    // 骨架槽在位（生产模板；夹具由骨架 id 三方一致性守卫钉）
    expect(html).toContain('id="activityToastSlot"');
  });

  it('CSS/HTML 源码守卫：助手形态状态签 = 圆点 + 短标签（不是 11px 整句解释）', () => {
    // 视觉评审结论：那行「助手模式 · 它会替你安排会话」是全卡最小字号却承载最重要的事实，
    // 且与空态两句解释同屏讲了三件事。jsdom 证不了层级 ⇒ 用源码守卫钉住形态与配色归属。
    const css = readFileSync(join(__dirname, '..', 'styles', 'chatStyles.ts'), 'utf8');
    const html = readFileSync(join(__dirname, '..', 'panels', 'chatPanelHtml.ts'), 'utf8');
    expect(html).toContain('assistant-mode-bar__tag');
    expect(html).toContain('assistant-mode-bar__dot');
    expect(html).not.toContain('assistant-mode-bar__text');
    expect(html).not.toContain('Assistant mode · it arranges sessions for you');
    // 签的文字回到前景档；只有装饰圆点用 accent（accent 是按钮底色，不当文字色）
    expect(css).toMatch(/\.assistant-mode-bar__tag \{[^}]*color: var\(--text-primary\)/);
    expect(css).toMatch(/\.assistant-mode-bar__dot \{[^}]*background: var\(--accent\)/);
    // 2026-11-16 用户拍板（微信逻辑）：身份条移到面板顶部（骨架 body 顶部第一个元素），
    // 显隐走 CSS 不走 hidden 属性（首帧即正确形态不闪）；助手形态下会话标题条
    //（会话名称/改名笔/新建/历史）整条隐藏。两条规则缺一即回退。
    expect(css).toMatch(/\.assistant-mode-bar \{\s*display:\s*none;/);
    expect(css).toMatch(
      /body\[data-form='assistant'\] \.session-title-bar \{\s*display:\s*none;\s*\}/,
    );
  });

  it('CSS 源码守卫：托管卡底色走卡片主题面 + 左缘强调条，聚焦换三边描边色', () => {
    // 真机评审：accent 淡底落到 editor-inactiveSelectionBackground（与用户消息气泡同色），
    // 看着像「一条没发出去的消息」；整圈 accent 描边又与聚焦色同档 ⇒ 点进去几乎没变化。
    const css = readFileSync(join(__dirname, '..', 'styles', 'chatStyles.ts'), 'utf8');
    const card = /body\[data-form='assistant'\] #inputWrap \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(card).toContain('background: var(--surface-card)');
    expect(card).toContain('border-left: var(--sp-0');
    // 不再给整圈 accent 描边 / accent 淡底（形态差异只由左缘条承担）
    expect(card).not.toContain('border-color: var(--accent');
    expect(card).not.toContain('--accent-soft');
    // 整圈描边必须在场：聚焦规则改的就是它的颜色；只剩左缘条时「点进前后完全没变化」
    // （真机逐像素实测上边框 rgb 一致，仅多出一圈 2px 淡光晕）——这里钉住描边 + 聚焦三边换色
    expect(card).toContain('border: var(--line-solid)');
    const focusCard =
      /body\[data-form='assistant'\] #inputWrap:focus-within \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(focusCard).toContain('border-top-color: var(--border-focus)');
    // 左缘 accent 强调条不许被聚焦一起染色（否则同卡两套聚焦信号）
    expect(focusCard).not.toContain('border-left');
    expect(focusCard).not.toContain('border-color: var(--border-focus)');
  });
});

describe('chatView 过程事件单形态（round-block，v1.5 SSOT 渲染收敛）', () => {
  /** 构造一个 meta（开新轮，随后 round-block 挂载） */
  function beginRound(): void {
    dispatch({
      type: 'process_event',
      event: {
        type: 'meta',
        seq: 1,
        ts: '',
        payload: { role: '文档设计师', llm: 'deepseek-chat' },
      },
    });
    dispatch({ type: 'chunk', content: '正文' });
  }

  it('process_event 增量渲染 round-block：summary 计数 + details 各小节（工具/已沉淀/执行指标）', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', args: '{"path":"a.md"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', ok: true, summary: '读取成功' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'memory_added',
        seq: 4,
        ts: '',
        payload: { id: 'm1', source: 'round-summary', name: '设计约束' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'metrics',
        seq: 5,
        ts: '',
        payload: {
          durationMs: 62000,
          tokenIn: 100,
          tokenOut: 200,
          toolFailureCount: 0,
          success: true,
        },
      },
    });
    dispatch({ type: 'done' });

    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(rb).not.toBeNull();
    // round-block 挂在本轮 assistant 块内（正文之后、操作行之前）
    const assistant = document.querySelector('.msg.assistant') as HTMLElement;
    expect(assistant.contains(rb)).toBe(true);
    // summary：耗时（metrics）+ 叙述句（工具×1（读取文件 1））
    const summary = rb.querySelector('.round-block__summary') as HTMLElement;
    expect(summary.textContent).toContain('Duration: 1m 2s');
    expect(summary.textContent).toContain('Tools ×1 (Read file 1)');
    // 工具行移入 round-block（任务过程折叠区）工具调用小节，不重复出现在其他档案小节
    const tool = document.querySelector('.round-block__tool') as HTMLElement;
    expect(tool).not.toBeNull();
    expect(tool.textContent).toContain('Read file: a.md (Succeeded)');
    expect(tool.textContent).toContain('读取成功');
    // round-block details 各小节（档案：已沉淀/执行指标）
    const details = rb.querySelector('.round-block__details') as HTMLElement;
    expect(details.textContent).toContain('设计约束');
    // 口径标注：入=本轮全部 LLM 调用输入的**累加**（非窗口占用，每次调用重发全量上下文，
    // 故可远超窗口值——勿据其判超窗）／出为估算且只计正文不含思考
    expect(details.textContent).toContain(
      'Tokens (estimated): 100 in cumulative / 200 out (excludes thinking)',
    );
    // meta 未带 maxTokens（beginRound）→ 生效上限显示服务端默认
    expect(details.textContent).toContain('Output limit (effective): Server default');
    expect(details.textContent).toContain('Complete: Yes');
  });

  it('后台任务收尾小节：background_report 事件 → finalize 渲染多行报告（后台任务跨轮存活方案·脱管定案）', () => {
    // 渲染单点 = renderRoundBlock（finalize 与重放共用）——单点有测试即双路有保障。
    // 无存活后台任务的轮无此事件 → 小节不出现（由上方用例的「无收尾内容」断言天然覆盖）。
    // ⚠️ 假数据必须是**脱管后的新文案**：沿用旧的「已全部终止」= 测试在固化一句对用户
    // 不再成立的假话（真机 2026-10-04 用户截图即此症状）。小节标题同理不得写「收割」。
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'background_report',
        seq: 2,
        ts: '',
        payload: {
          content:
            '[本轮结束 · 后台任务继续运行] 本轮结束时有 1 个后台命令在运行，已转为后台常驻（本轮不终止；正常退出 VS Code 时随扩展终止，崩溃/被强杀除外）。结果不会自动进入上下文：你可以在后续任意一轮用 kill_command 传入该 taskId 取回截至当时的输出。\n- bg_1（仍在运行）：node server.js',
        },
      },
    });
    dispatch({ type: 'done' });

    const details = document.querySelector('.round-block__details') as HTMLElement;
    expect(details).not.toBeNull();
    // 小节标题 + 多行报告逐行渲染（\n 拆行，textContent 防注入）
    expect(details.textContent).toContain('Background wrap-up');
    expect(details.textContent).toContain('[本轮结束 · 后台任务继续运行]');
    expect(details.textContent).toContain('- bg_1（仍在运行）：node server.js');
    // 反向守卫：旧「收割/已全部终止」措辞不得复活（脱管后进程并未被杀）
    expect(details.textContent).not.toContain('已全部终止');
    expect(details.textContent).not.toContain('后台任务收割');
  });

  it('执行指标 · meta.maxTokens 生效值亮明：被角色包收紧时看这行（非面板配置值）', () => {
    mountChatView();
    // 不用 beginRound：自行发带 maxTokens 的 meta（模拟面板 64K 被取小成 4096 的场景）
    dispatch({
      type: 'process_event',
      event: {
        type: 'meta',
        seq: 1,
        ts: '',
        payload: { role: '共鸣小说家', llm: 'mimo', maxTokens: 4096 },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'metrics',
        seq: 2,
        ts: '',
        payload: {
          durationMs: 1000,
          tokenIn: 10,
          // 正文估算很小：推理模型下思考吃大头，正文数不能代表输出预算消耗
          tokenOut: 89,
          toolFailureCount: 0,
          success: true,
        },
      },
    });
    dispatch({ type: 'done' });

    const details = document.querySelector('.round-block__details') as HTMLElement;
    // 生效上限 = meta 里的裁决值（与面板配置无关，取证面不重算）
    expect(details.textContent).toContain('Output limit (effective): 4096');
    expect(details.textContent).toContain('89 out (excludes thinking)');
  });

  it('执行指标 · 空响应兜底诚实信号：emptyResponseCount>0 → 显示计数且不算成功收尾（success 不动）', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'metrics',
        seq: 2,
        ts: '',
        payload: {
          durationMs: 5000,
          tokenIn: 100,
          tokenOut: 33,
          toolFailureCount: 0,
          // 流程正常跑完（success 语义 =「流程跑完没有」），但末段正文是兜底文案而非模型产出
          success: true,
          emptyResponseCount: 1,
        },
      },
    });
    dispatch({ type: 'done' });

    const rb = document.querySelector('.round-block') as HTMLElement;
    const details = rb.querySelector('.round-block__details') as HTMLElement;
    // 诚实信号可见：空响应兜底计数入指标行
    expect(details.textContent).toContain('Empty-response fallbacks: 1');
    // 产出不合格 ≠ 成功收尾：展示层合成 finalSuccess=false（success 字段本身保持 true 不撒谎）
    expect(details.textContent).toContain('Complete: No (interrupted or failed)');
    expect(details.textContent).not.toContain('Complete: Yes');
  });

  it('执行指标 · 截断救回观测信号：truncationRecoveryCount>0 → 显示计数且不否决成功收尾（正文是真实产出）', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'metrics',
        seq: 2,
        ts: '',
        payload: {
          durationMs: 5000,
          tokenIn: 100,
          tokenOut: 200,
          toolFailureCount: 0,
          // 曾截断但换策略重试救回：正文是真实模型产出——观测留痕，不参与成功否决
          success: true,
          truncationRecoveryCount: 1,
        },
      },
    });
    dispatch({ type: 'done' });

    const rb = document.querySelector('.round-block') as HTMLElement;
    const details = rb.querySelector('.round-block__details') as HTMLElement;
    // 观测信号可见：截断救回计数入指标行
    expect(details.textContent).toContain('Truncation retries recovered: 1');
    // 不否决成功收尾（与 emptyResponseCount 语义相反：救回轮正文是真实产出）
    expect(details.textContent).toContain('Complete: Yes');
  });

  it('执行指标 · 截断救回计数缺省（旧数据）不显示该行', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'metrics',
        seq: 2,
        ts: '',
        payload: {
          durationMs: 5000,
          tokenIn: 100,
          tokenOut: 200,
          toolFailureCount: 0,
          success: true,
        },
      },
    });
    dispatch({ type: 'done' });

    const rb = document.querySelector('.round-block') as HTMLElement;
    const details = rb.querySelector('.round-block__details') as HTMLElement;
    expect(details.textContent).not.toContain('Truncation retries recovered');
  });

  it('工具调用二级嵌套折叠：成功/进行中默认折叠，失败默认展开，body 含 args+result', () => {
    mountChatView();
    beginRound();
    // 成功工具：默认折叠（summary 常显名称(状态)，args/result 折叠在 body）
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', args: '{"path":"a.md"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', ok: true, summary: '读取成功' },
      },
    });
    // 失败工具：默认展开（错误可见优先）
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 4,
        ts: '',
        payload: { toolCallId: 't2', name: 'write_file', args: '{"path":"b.md"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 5,
        ts: '',
        payload: { toolCallId: 't2', name: 'write_file', ok: false, summary: '权限不足' },
      },
    });
    // 进行中工具（无 result）：默认折叠
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 6,
        ts: '',
        payload: { toolCallId: 't3', name: 'search', args: '{}' },
      },
    });
    dispatch({ type: 'done' });

    const tools = document.querySelectorAll('.round-block__tool') as NodeListOf<HTMLDetailsElement>;
    expect(tools).toHaveLength(3);
    // 成功：折叠（open=false），summary 含名称(状态)，body 含 args 与 result
    expect(tools[0].open).toBe(false);
    expect(tools[0].querySelector('summary')?.textContent).toBe('Read file: a.md (Succeeded)');
    expect(tools[0].textContent).toContain('{"path":"a.md"}');
    expect(tools[0].textContent).toContain('读取成功');
    // 失败：默认展开（open=true），错误摘要可见
    expect(tools[1].open).toBe(true);
    expect(tools[1].querySelector('summary')?.textContent).toBe('Write file: b.md (Failed)');
    expect(tools[1].textContent).toContain('权限不足');
    // 进行中：TS-11b 默认展开（让正在执行的工具可见）+ 进行中态 class（is-tool-running）
    expect(tools[2].open).toBe(true);
    expect(tools[2].classList.contains('is-tool-running')).toBe(true);
    expect(tools[2].querySelector('summary')?.textContent).toBe('search (Running)');
  });

  it('meta 驱动本轮身份：该轮 assistant 消息挂对应角色/模型标签（与会话级 chat_role_pack 分离）', () => {
    mountChatView();
    // 会话级角色（顶栏）先推一个"当前角色"
    dispatch({ type: 'chat_role_pack', rolePack: '代码审查员' });
    beginRound(); // meta.role = 文档设计师
    const label = document.querySelector('.msg.assistant .msg-ai-label') as HTMLElement;
    expect(label.textContent).toContain('文档设计师');
    expect(label.textContent).toContain('deepseek-chat');
    // 会话级顶栏不被 meta 覆盖（仍是 chat_role_pack 推的角色）
    const badge = document.getElementById('currentRoleBadge') as HTMLElement;
    expect(badge.textContent).toBe('代码审查员');
  });

  it('重放整批渲染与 process_event 同路径（重放 = 运行时同一渲染函数）', () => {
    mountChatView();
    // 重放整批 processEvents 由单条 turn_update(replay:true) 承载（与运行时 process_event 同渲染函数）
    // 附 assistantMessage（复刻原 chunk『历史回答』语义）：round-block 需挂接 assistant 正文块才可见
    dispatchReplay(
      makeRound({
        id: 'r1',
        processEvents: [
          { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
          {
            type: 'memory_added',
            seq: 2,
            ts: '',
            payload: { id: 'm:1', name: '旧记忆', source: 'round-summary' },
          },
          {
            type: 'aborted',
            seq: 3,
            ts: '',
            payload: { reason: 'User cancelled the conversation' },
          },
        ],
        assistantMessage: { content: '历史回答', ts: '' },
        status: 'complete',
      }),
    );
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(rb?.textContent).toContain('旧记忆');
    expect(rb?.textContent).toContain('Stopped');
  });

  it('中断轮重放：interrupted 标志 → 过程独立平铺可见、不进折叠块（2026-09-15 方案）', () => {
    mountChatView();
    const events = [
      { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
      { type: 'thought', seq: 2, ts: '', payload: { content: '先梳理上下文' } },
      {
        type: 'tool_start',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', args: '{}' },
      },
      {
        type: 'tool_result',
        seq: 4,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', ok: false },
      },
      {
        type: 'aborted',
        seq: 5,
        ts: '',
        payload: { reason: 'User cancelled the conversation', stopReason: 'user' },
      },
      {
        type: 'metrics',
        seq: 6,
        ts: '',
        payload: {
          durationMs: 5000,
          tokenIn: 100,
          tokenOut: 0,
          toolFailureCount: 1,
          unparsedToolIntentCount: 0,
          success: false,
        },
      },
    ];
    // 中断轮：独立 round（status=interrupted，无 assistant 正文块），单条 turn_update 承载
    dispatchReplay(makeRound({ id: 'r2', status: 'interrupted', processEvents: events }));

    // 孤儿折叠宿主（形态定案：与 done 轮同构——过程折叠 + 停止行平铺，非孤儿平铺）
    const host = document.querySelector('.msg.is-interrupted-host') as HTMLElement;
    expect(host).not.toBeNull();
    expect(host.dataset.roundId).toBe('r2');
    // 身份标签恢复（角色·模型）
    expect(host.querySelector('.msg-ai-label__role')?.textContent).toBe('AI');
    // 过程收进折叠块（round-block），不再走 process-flow 平铺（呼吸相位行连带消失）
    const rb = host.querySelector('.round-block') as HTMLElement;
    expect(rb).not.toBeNull();
    expect(document.querySelector('.process-flow')).toBeNull();
    // 思考/工具行保留在折叠块 details 内（已完成 step 不丢）
    expect(rb.querySelector('.round-block__thought')?.textContent).toContain('Thinking');
    const toolRow = rb.querySelector('.round-block__details .round-block__tool') as HTMLElement;
    expect(toolRow?.textContent).toContain('Read file');
    expect(toolRow?.textContent).toContain('Failed');
    // 用户中断：停止行退役（2026-10-13 终态标签收口底栏），宿主载体如实定格（底栏 :has 消费）
    expect(host.querySelector('.round-block__interrupted')).toBeNull();
    expect(host.dataset.terminus).toBe('user-interrupted');
    // 收起态摘要含耗时（指标留折叠块，不重复平铺）
    expect(rb.querySelector('.round-block__stats')?.textContent).toContain('Duration');
  });

  it('中断轮重放：交互行在折叠块内且折叠块默认收起（§九二订：收场轮统一收起，展开可回查）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'r-stop',
        status: 'interrupted',
        processEvents: [
          { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
          {
            type: 'aborted',
            seq: 2,
            ts: '',
            payload: { reason: 'User cancelled the conversation', stopReason: 'user' },
          },
        ],
        interactiveInputs: [
          {
            content: '[ASK_ABORTED] 该提问未被回答（会话在此处中断）',
            ts: 't1',
            kind: 'unanswered',
            question: '① 主角职业？',
            options: ['电台主持人', '遗物整理师'],
          },
          {
            content: '[ASK_ABORTED] 该提问未被回答（会话在此处中断）',
            ts: 't2',
            kind: 'unanswered',
            question: '② 故事发生的城市？',
          },
        ],
      }),
    );
    const host = document.querySelector('.msg.is-interrupted-host') as HTMLElement;
    expect(host).not.toBeNull();
    // 中断轮收起（§九二订）：与完成轮同构收起，「可见」= 有记录可查——记录随折叠块展开回查，
    // 终态身份由底栏「用户中断」标签承载，折叠条不重复信号
    const rb = host.querySelector('.round-block') as HTMLDetailsElement;
    expect(rb.open).toBe(false);
    // 交互行在折叠块**内**（单一容器，与完成轮同构）：不另造外置槽
    const inputs = rb.querySelectorAll('.round-block__details .round-block__input');
    expect(inputs).toHaveLength(2);
    expect(rb.textContent).toContain('① 主角职业？');
    expect(host.querySelector('.round-block__qa-outside')).toBeNull();
    // 哨兵不上屏：tag「未回答」已承载语义，正文不再重复机器标记
    expect(rb.textContent).not.toContain('[ASK_ABORTED]');
    // 终态仍定格（底栏标签消费）
    expect(host.dataset.terminus).toBe('user-interrupted');
  });

  it('中断轮重放：error 事件 → §已停止行显示失败原因（LEG-1 缺口②：失败原因重放可见）', () => {
    mountChatView();
    // 真机形态：SSE 停摆看门狗抛 TimeoutError → agent.ts catch → yield error(category:'timeout')
    // → orchestrator.act 收为 interrupted 轮；若该 chunk 不落 processEvents → 重放只剩 generic
    const events = [
      { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
      { type: 'thought', seq: 2, ts: '', payload: { content: '正在读取文件' } },
      {
        type: 'error',
        seq: 3,
        ts: '',
        payload: { message: 'LLM request timed out (no response)', category: 'timeout' },
      },
    ];
    dispatchReplay(makeRound({ id: 'r3', status: 'interrupted', processEvents: events }));

    const host = document.querySelector('.msg.is-interrupted-host') as HTMLElement;
    expect(host).not.toBeNull();
    // 停止行平铺在折叠块外（error → 友好文案，非 generic「对话已中断」）
    const row = host.querySelector('.round-block__interrupted') as HTMLElement;
    // 该文案来自 shared/errorText.ts 的 friendlyErrorMessage（B9-E-4 已迁 l10n）：
    // 单测跑默认语言 ⇒ 断言英文源键本身，中文由 zh bundle 给。
    expect(row?.textContent).toContain('The conversation timed out; please try again later');
    expect(row?.textContent).not.toContain('The conversation was interrupted');
  });

  it('中断轮重放：error 无 category → §已停止行回退原始 message（不吞技术细节）', () => {
    mountChatView();
    const events = [
      { type: 'error', seq: 1, ts: '', payload: { message: 'HTTP 400: invalid request' } },
    ];
    dispatchReplay(makeRound({ id: 'r4', status: 'interrupted', processEvents: events }));

    const host = document.querySelector('.msg.is-interrupted-host') as HTMLElement;
    expect(host.querySelector('.round-block__interrupted')?.textContent).toContain(
      'HTTP 400: invalid request',
    );
  });

  it('中断轮重放：error 与 aborted 并存时 error 优先（保守排序，正常路径二者互斥）', () => {
    mountChatView();
    const events = [
      {
        type: 'aborted',
        seq: 1,
        ts: '',
        payload: { reason: 'User cancelled', stopReason: 'user' },
      },
      {
        type: 'error',
        seq: 2,
        ts: '',
        payload: { message: 'socket hang up', category: 'connection' },
      },
    ];
    dispatchReplay(makeRound({ id: 'r5', status: 'interrupted', processEvents: events }));

    const host = document.querySelector('.msg.is-interrupted-host') as HTMLElement;
    expect(host.querySelector('.round-block__interrupted')?.textContent).toContain(
      'The conversation connection was interrupted and part of the answer was kept; check your network and try again',
    );
  });

  it('中断轮重放：收进 round-group 容器 + footer（复制/分叉/删除 + 时间戳，2026-09-22 修复被停止会话无操作条）', () => {
    // 契约：重启回放时中断轮走 renderInterruptedRound（孤儿宿主）也须与 done 轮同构容器化
    // （round-group 容器 + footer）——若不建容器，底部缺「复制/删除/时间」footer、用户无法
    // 删除被停止的会话（坑）。
    const { postMessage } = mountChatView();
    // 真实重放时序：user（带 ts + roundId）→ 中断轮（status=interrupted，processEvents 首条 meta 带真实起始 ts）
    dispatchReplay(
      makeRound({
        id: 'r6',
        user: { content: '帮我读文件', ts: '2026-09-22T03:00:00.000Z' },
        status: 'interrupted',
        processEvents: [
          {
            type: 'meta',
            seq: 1,
            ts: '2026-09-22T03:00:05.000Z',
            payload: { role: 'AI', llm: 'm' },
          },
          {
            type: 'narrate',
            seq: 2,
            ts: '2026-09-22T03:00:06.000Z',
            payload: { content: '开始读取文件' },
          },
          {
            type: 'tool_start',
            seq: 3,
            ts: '2026-09-22T03:00:07.000Z',
            payload: { toolCallId: 't1', name: 'read_file' },
          },
          {
            type: 'aborted',
            seq: 4,
            ts: '2026-09-22T03:00:08.000Z',
            payload: { reason: 'User cancelled', stopReason: 'user' },
          },
        ],
      }),
    );

    // 孤儿宿主收进 round-group 容器（与 done 轮同构），记录正确 roundId
    const g = document.querySelector('.round-group') as HTMLElement;
    expect(g).not.toBeNull();
    expect(g.dataset.roundId).toBe('r6');
    const host = g.querySelector('.msg.is-interrupted-host') as HTMLElement;
    expect(host).not.toBeNull();
    // 容器 footer 现身：复制 / 分叉 / 删除 + 时间戳（已定稿 → 非 is-pending 直接显示）
    const footer = g.querySelector('.round-group__footer') as HTMLElement;
    expect(footer).not.toBeNull();
    expect(footer.classList.contains('is-pending')).toBe(false);
    const copyBtn = footer.querySelector('.msg-copy-icon') as HTMLButtonElement;
    const forkBtn = footer.querySelector('.msg-fork-icon') as HTMLButtonElement;
    const deleteBtn = footer.querySelector('.msg-delete-icon') as HTMLButtonElement;
    expect(copyBtn).not.toBeNull();
    // 分叉与删除同锚（roundId 可用即均可用）；时间戳 = 闭环起点（meta ts）
    expect(forkBtn.disabled).toBe(false);
    expect(deleteBtn.disabled).toBe(false);
    expect(host.dataset.ts).toBe('2026-09-22T03:00:05.000Z');
    expect(footer.querySelector('.msg-time')?.textContent?.trim().length).toBeGreaterThan(0);
    // 删除点击 → delete_turn 携带轮身份（宿主按 roundIds 序 indexOf 精确定位，不做时间窗猜测）
    deleteBtn.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'delete_turn',
      roundId: 'r6',
    });
  });

  it('中断轮重放：两个相邻中断轮各留一套容器（INTERRUPT-MULTI-1 跨轮清理退役）', () => {
    // 契约：重放批内每轮自洽——renderReplayRound 只重建「本轮」，不得删任何别的轮。
    // 事故形态：interrupted 分支曾 `querySelector('.msg.is-interrupted-host')` 抓上一轮宿主
    // 连 `.round-group` 一起 remove ⇒ 多中断轮会话里除最后一个外，过程块 / 问答行 / 底栏全灭
    //（只剩用户气泡；真机 E:/ceshi 13:29 与 15:00 两轮实证）。
    // ⚠ 必须**单批**驱动：dispatchReplay 每次都 resetChatView，拆成两次调用永远测不出本缺陷。
    mountChatView();
    const interruptedRound = (id: string, hour: string) =>
      makeRound({
        id,
        user: { content: `提问-${id}`, ts: `2026-10-31T${hour}:00:00.000Z` },
        status: 'interrupted',
        processEvents: [
          {
            type: 'meta',
            seq: 1,
            ts: `2026-10-31T${hour}:00:01.000Z`,
            payload: { role: 'AI', llm: 'm' },
          },
          {
            type: 'thought',
            seq: 2,
            ts: `2026-10-31T${hour}:00:02.000Z`,
            payload: { content: '想一想' },
          },
          {
            type: 'metrics',
            seq: 3,
            ts: '',
            payload: {
              durationMs: 100,
              tokenIn: 10,
              tokenOut: 0,
              toolFailureCount: 0,
              unparsedToolIntentCount: 0,
              success: false,
            },
          },
        ],
        interactiveInputs: [
          {
            content: '[ASK_ABORTED] 该提问未被回答（会话在此处中断）',
            ts: `2026-10-31T${hour}:00:03.000Z`,
            kind: 'unanswered',
            question: `问-${id}`,
            options: ['甲', '乙'],
          },
        ],
      });
    dispatchReplayMany([interruptedRound('r1', '05'), interruptedRound('r2', '06')]);

    // 两轮各一套：容器 / 中断宿主 / 底栏 / 未回答行，一个都不许少
    expect(document.querySelectorAll('.round-group')).toHaveLength(2);
    expect(document.querySelectorAll('.msg.is-interrupted-host')).toHaveLength(2);
    expect(document.querySelectorAll('.round-group__footer')).toHaveLength(2);
    expect(document.querySelectorAll('.round-block__input')).toHaveLength(2);
    // 归属正确：r1 的容器里仍是 r1 的过程与问答（不是被 r2 顶掉的空壳）
    const g1 = document.querySelector<HTMLElement>('.round-group[data-round-id="r1"]');
    expect(g1).not.toBeNull();
    expect(g1?.querySelector('.round-block__thought')?.textContent).toContain('想一想');
    expect(g1?.querySelector('.round-block__input')?.textContent).toContain('问-r1');
  });

  it('空过程事件的中断轮：仍建容器与底栏，时间取本轮 createdAt（REPLAY-EMPTY-INTERRUPT-1）', () => {
    // 场景：发完消息立刻点停止——内核 aborted chunk 不带 roundId，宿主收不到任何带轮身份的
    // 过程事件，落盘 Round 的 processEvents 为空（崩溃打捞轮同形：pending→interrupted 无过程数据）。
    // 中断轮判据因此只能是 status，不能是事件条数：旧 `if (events.length > 0)` 把这类轮闸在
    // 渲染分支外 ⇒ 无容器 / 无底栏 / 无宿主块，未回答行落到消息流尾（容器外、底栏之下），
    // 整轮不可删 / 不可复制 / 不可分叉，且该行读起来像下一轮的内容。
    mountChatView();
    const createdAt = '2026-03-05T02:00:00.000Z';
    dispatchReplay(
      makeRound({
        id: 'r-empty',
        user: { content: '发完就停', ts: createdAt },
        status: 'interrupted',
        processEvents: [],
        interactiveInputs: [
          {
            content: '[ASK_ABORTED] 该提问未被回答（会话在此处中断）',
            ts: '2026-03-05T02:00:02.000Z',
            kind: 'unanswered',
            question: '问-empty',
            options: ['甲', '乙'],
          },
        ],
      }),
    );
    const group = document.querySelector<HTMLElement>('.round-group');
    expect(group).not.toBeNull();
    expect(document.querySelectorAll('.round-group__footer')).toHaveLength(1);
    const host = group?.querySelector<HTMLElement>('.msg.is-interrupted-host');
    expect(host).not.toBeNull();
    // 时间锚 = 本轮 createdAt：旧实现取 new Date() ⇒ 底栏显示「现在」，把这一轮真实发生时刻抹掉
    expect(host?.dataset.ts).toBe(createdAt);
    expect(group?.querySelector('.msg-time')?.textContent).toBe(fmtTime(createdAt));
    // 未回答行归位本轮容器且在 footer 之前（容器是本轮内容的边界，footer 恒居底部）
    const row = group?.querySelector<HTMLElement>('.round-block__input');
    expect(row?.textContent).toContain('问-empty');
    expect(row?.parentElement).toBe(group);
    expect(group?.lastElementChild?.classList.contains('round-group__footer')).toBe(true);
    // 底栏动作可用（锚 = roundId）——这正是「不留无底栏、不可删的轮」的收益
    expect(group?.querySelector<HTMLButtonElement>('.msg-delete-icon')?.disabled).toBe(false);
  });

  it('空过程事件的中断轮不继承上一轮身份（currentEvents / currentRoundMeta 按轮复位）', () => {
    // 同一批里前一轮有 meta（角色 + 模型），后一轮无任何事件：后一轮身份标签必须是缺省「AI」，
    // 不得沿用上一轮的角色名 / 模型名（跨轮共享变量未复位 = 张冠李戴）。
    mountChatView();
    dispatchReplayMany([
      makeRound({
        id: 'r-with-meta',
        user: { content: '提问一', ts: '2026-03-05T01:00:00.000Z' },
        assistantMessage: { content: '回答一', ts: '2026-03-05T01:00:09.000Z' },
        processEvents: [
          {
            type: 'meta',
            seq: 1,
            ts: '2026-03-05T01:00:01.000Z',
            payload: { role: '研究员', llm: 'gpt-5' },
          },
        ],
      }),
      makeRound({
        id: 'r-empty-2',
        user: { content: '发完就停', ts: '2026-03-05T02:00:00.000Z' },
        status: 'interrupted',
        processEvents: [],
      }),
    ]);
    const g2 = document.querySelector<HTMLElement>('.round-group[data-round-id="r-empty-2"]');
    expect(g2).not.toBeNull();
    expect(g2?.querySelector('.msg-ai-label__role')?.textContent).toBe('AI');
    expect(g2?.querySelector('.msg-ai-label__model')).toBeNull();
  });

  it('运行时中断（RT 形态定案 2026-09-19 · 收口修订 2026-10-13）：掐半截正文 + 过程折叠 + 底栏「用户中断」标签（停止行退役）', () => {
    mountChatView();
    dispatch({ type: 'user', text: '读文件', ts: 't0', roundId: 'r1' });
    dispatch({
      type: 'process_event',
      event: {
        type: 'meta',
        seq: 1,
        ts: 't1',
        payload: { role: '白话方案设计师', llm: 'mimo-v2.5-pro' },
      },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 2, ts: 't1.1', payload: { phase: 'llm_calling' } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 3,
        ts: 't1.2',
        payload: { toolCallId: 't1', name: 'read_file', args: '{}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 4,
        ts: 't1.3',
        payload: { toolCallId: 't1', name: 'read_file', ok: true },
      },
    });
    // 半截正文已流式上屏
    dispatch({ type: 'chunk', content: '正在读取…', roundId: 'r1' });
    // 中断：正文随之作废（丢弃运行中 step 的内容）
    dispatch({
      type: 'process_event',
      event: {
        type: 'aborted',
        seq: 5,
        ts: 't1.4',
        payload: { reason: 'User cancelled the conversation', stopReason: 'user' },
      },
    });
    dispatch({ type: 'interrupted', roundId: 'r1' });
    // 过程收进折叠块（保留已完成 tool step）
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(rb).not.toBeNull();
    expect(rb.querySelector('.round-block__details .round-block__tool')?.textContent).toContain(
      'Read file',
    );
    // 半截正文被掐断：assistant 块不再有正文容器
    const assistant = document.querySelector('.msg.assistant') as HTMLElement;
    expect(assistant.querySelector('.msg-body')).toBeNull();
    // 用户中断：停止行退役（2026-10-13 底栏标签收口），宿主载体如实定格 + 身份标签保留
    expect(document.querySelector('.round-block__interrupted')).toBeNull();
    expect(assistant.dataset.terminus).toBe('user-interrupted');
    expect(assistant.querySelector('.msg-ai-label__role')?.textContent).toBe('白话方案设计师');
    // 运行时平铺容器已收走（不残留 process-flow 呼吸相位行）
    expect(document.querySelector('.process-flow')).toBeNull();
  });

  it('运行时中断：未回答行与重放同形——在折叠块内，且中断轮折叠块默认收起（§九二订）', () => {
    mountChatView();
    dispatch({ type: 'user', text: '问我三个问题', ts: 't0', roundId: 'r2' });
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: 't1', payload: { role: 'AI', llm: 'm' } },
    });
    // 停止时 ask 域逐条透出未回答行（与 postAnswerRows 同源构造）
    dispatch({
      type: 'user',
      text: '[ASK_ABORTED] 该提问未被回答（会话在此处中断）',
      ts: 't2',
      roundId: 'r2',
      kind: 'unanswered',
      inputId: 'call_q1',
      question: '① 主角职业？',
      options: ['A', 'B'],
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'aborted',
        seq: 2,
        ts: 't3',
        payload: { reason: 'User cancelled the conversation', stopReason: 'user' },
      },
    });
    dispatch({ type: 'interrupted', roundId: 'r2' });
    const assistant = document.querySelector('.msg.assistant') as HTMLElement;
    expect(assistant.dataset.terminus).toBe('user-interrupted');
    // 实时与重放同形：交互行在同一详情区（不换容器），收起态由同一 rb.open 判据裁决
    const rb = assistant.querySelector('.round-block') as HTMLDetailsElement;
    expect(rb.open).toBe(false);
    const inputs = rb.querySelectorAll('.round-block__details .round-block__input');
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.textContent).toContain('① 主角职业？');
    expect(assistant.querySelector('.round-block__qa-outside')).toBeNull();
    // 底栏随收场显形（时间 + 复制/分叉/删除三键）：缺 roundId 时 settleRoundFooter 首行
    // `if (!roundId) return` 会整块早退——真机 2026-10-31 报「复制按钮和时间底栏没有出现」
    const group = assistant.closest('.round-group') as HTMLElement;
    expect(group).not.toBeNull();
    const footer = group.querySelector('.round-group__footer') as HTMLElement;
    expect(footer).not.toBeNull();
    expect(footer.classList.contains('is-pending')).toBe(false);
    expect(footer.querySelector('.msg-copy-icon')).not.toBeNull();
    expect(footer.querySelector('.msg-time')?.textContent).toBeTruthy();
  });

  it('阶段二任务项级折叠：重放 processEvents 含 plan_item_boundary 时 narrate/tool 按任务项归组（有任务表边切组、无边界退回扁平）', () => {
    mountChatView();
    // 整批 processEvents（含 plan_item_boundary）由单条 turn_update 承载
    // 附 assistantMessage（复刻原 chunk『任务开始』语义）：round-block 需挂接 assistant 正文块才可见
    dispatchReplay(
      makeRound({
        id: 'r1',
        processEvents: [
          { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
          {
            type: 'plan_item_boundary',
            seq: 2,
            ts: '',
            payload: { planItemId: 's1', title: '分析需求' },
          },
          { type: 'narrate', seq: 3, ts: '', payload: { content: '正在分析需求文档' } },
          { type: 'tool_start', seq: 4, ts: '', payload: { toolCallId: 't1', name: 'read_file' } },
          {
            type: 'tool_result',
            seq: 5,
            ts: '',
            payload: { toolCallId: 't1', name: 'read_file', ok: true },
          },
          {
            type: 'plan_item_boundary',
            seq: 6,
            ts: '',
            payload: { planItemId: 's2', title: '编写代码' },
          },
          { type: 'narrate', seq: 7, ts: '', payload: { content: '开始编写实现代码' } },
          { type: 'tool_start', seq: 8, ts: '', payload: { toolCallId: 't2', name: 'write_file' } },
          {
            type: 'tool_result',
            seq: 9,
            ts: '',
            payload: { toolCallId: 't2', name: 'write_file', ok: true },
          },
        ],
        assistantMessage: { content: '任务开始', ts: '' },
        status: 'complete',
      }),
    );
    // 两个任务项级折叠块：summary 显示任务项名并可展开
    const planItems = document.querySelectorAll('.round-block__plan-item');
    expect(planItems.length).toBe(2);
    expect(planItems[0]!.querySelector('.round-block__plan-item-summary')?.textContent).toContain(
      'Task item 1',
    );
    expect(planItems[0]!.querySelector('.round-block__plan-item-summary')?.textContent).toContain(
      '分析需求',
    );
    expect(planItems[1]!.querySelector('.round-block__plan-item-summary')?.textContent).toContain(
      '编写代码',
    );
    // 任务项1内：narrate 与 tool 归入第 1 个任务项容器（边界切组、项内平铺）
    const planItem1Host = planItems[0]!.querySelector('.round-block__narrate') as HTMLElement;
    expect(planItem1Host?.textContent).toContain('正在分析需求文档');
    expect(planItems[0]!.querySelector('.round-block__tool')?.textContent).toContain('Read file');
    // 任务项2内：narrate 与 tool 归入第 2 个任务项容器，不越界混入任务项1
    const planItem2Host = planItems[1]!.querySelector('.round-block__narrate') as HTMLElement;
    expect(planItem2Host?.textContent).toContain('开始编写实现代码');
    expect(planItems[1]!.querySelector('.round-block__tool')?.textContent).toContain('Write file');
    // 负向断言：任务项 1 不含任务项 2 的工具——标记物须同步为展示名，否则接入后恒真（因错误的原因通过）
    expect(planItems[0]!.querySelector('.round-block__tool')?.textContent).not.toContain(
      'Write file',
    );
  });

  it('任务项组外条目不沉底：boundary 前置于本轮首个工具时（预置/续会/上一 turn 遗留计划），组外 thought 仍居首个任务项组之前', () => {
    // 场景来自真机 round（会议骨架预置计划）：边界排在**首迭代的建表工具之前**
    // → 该轮所有工具都被边界收进任务项组内，根层只剩组外 thought/输入。
    // 若任务项组不参与 insertPlanItemInOrder 的统一 (ts, seq) 排序，行只与行比、
    // 组只与组比，根层无同层行可锚 → appendChild 把组外 thought 甩到**全部任务项组之下**。
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'r1',
        processEvents: [
          { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
          { type: 'thought', seq: 2, ts: '', payload: { content: '步骤1思考', stepIndex: 1 } },
          {
            type: 'plan_item_boundary',
            seq: 3,
            ts: '',
            payload: { planItemId: 's1', title: '任务甲' },
          },
          {
            type: 'tool_start',
            seq: 4,
            ts: '',
            payload: { toolCallId: 't1', name: 'task_table_write' },
          },
          {
            type: 'tool_result',
            seq: 5,
            ts: '',
            payload: { toolCallId: 't1', name: 'task_table_write', ok: true },
          },
          { type: 'thought', seq: 6, ts: '', payload: { content: '步骤2思考', stepIndex: 2 } },
          {
            type: 'plan_item_boundary',
            seq: 7,
            ts: '',
            payload: { planItemId: 's2', title: '任务乙' },
          },
          { type: 'tool_start', seq: 8, ts: '', payload: { toolCallId: 't2', name: 'read_file' } },
          {
            type: 'tool_result',
            seq: 9,
            ts: '',
            payload: { toolCallId: 't2', name: 'read_file', ok: true },
          },
        ],
        assistantMessage: { content: '答复', ts: '' },
        status: 'complete',
      }),
    );
    const details = document.querySelector('.round-block__details') as HTMLElement;
    const kids = Array.from(details.children);
    const thoughtIdx = kids.findIndex((el) => el.classList.contains('round-block__thought'));
    const firstGroupIdx = kids.findIndex((el) => el.classList.contains('round-block__plan-item'));
    // 两个任务项组都建成（前置条件：本用例确实走到了「组外内容 + 组」共存的形态）
    expect(details.querySelectorAll(':scope > .round-block__plan-item').length).toBe(2);
    expect(thoughtIdx).toBeGreaterThanOrEqual(0);
    expect(firstGroupIdx).toBeGreaterThanOrEqual(0);
    // 组外的 thought 必须排在第一个任务项组**之前**（沉底即 thoughtIdx > firstGroupIdx → 红）
    expect(thoughtIdx).toBeLessThan(firstGroupIdx);
  });

  it('建表工具批不沉到任务项组之间（真机 round-1790411133316 形态：建表在前、边界在后）', () => {
    // 真机事件序（小说项目 round-1790411133316）：建表工具产在**首个边界之前** →
    // 它不在任何任务项组内（根层），却在收尾重建时被摆到了「任务项 2 与 任务项 3」之间——
    // 正是用户报的「工具夹在倒数第一和倒数第二个标题中间」。
    // 成因：narrate 归组循环先跑（建出组 1、组 2），批循环后来给根层批块找锚点时
    // **只与「行」比、不与「组」比** → 找不到更大的同层行 → appendChild 落尾 → 后续组（组 3）再追加到它之后。
    // 判据同源见 insertPlanItemInOrder（任务项组入候选）。
    mountChatView();
    const T = (n: number): string => `2026-09-27T00:00:${String(n).padStart(2, '0')}.000Z`;
    dispatchReplay(
      makeRound({
        id: 'r1',
        processEvents: [
          { type: 'meta', seq: 1, ts: T(0), payload: { role: 'AI', llm: 'm' } },
          { type: 'thought', seq: 2, ts: T(1), payload: { content: '先建任务表', stepIndex: 1 } },
          {
            type: 'tool_start',
            seq: 3,
            ts: T(2),
            payload: { toolCallId: 'ttw', name: 'task_table_write' },
          },
          {
            type: 'tool_result',
            seq: 4,
            ts: T(2),
            payload: { toolCallId: 'ttw', name: 'task_table_write', ok: true },
          },
          {
            type: 'plan_item_boundary',
            seq: 5,
            ts: T(3),
            payload: { planItemId: 'p1', title: '任务甲' },
          },
          { type: 'narrate', seq: 6, ts: T(4), payload: { content: '甲执行' } },
          {
            type: 'plan_item_boundary',
            seq: 7,
            ts: T(5),
            payload: { planItemId: 'p2', title: '任务乙' },
          },
          { type: 'narrate', seq: 8, ts: T(6), payload: { content: '乙执行' } },
          {
            type: 'plan_item_boundary',
            seq: 9,
            ts: T(7),
            payload: { planItemId: 'p3', title: '任务丙' },
          },
          {
            type: 'tool_start',
            seq: 10,
            ts: T(8),
            payload: { toolCallId: 'rf', name: 'read_file' },
          },
          {
            type: 'tool_result',
            seq: 11,
            ts: T(8),
            payload: { toolCallId: 'rf', name: 'read_file', ok: true },
          },
        ],
        assistantMessage: { content: '答复', ts: T(9) },
        status: 'complete',
      }),
    );
    const details = document.querySelector('.round-block__details') as HTMLElement;
    const kids = Array.from(details.children);
    const firstGroupIdx = kids.findIndex((el) => el.classList.contains('round-block__plan-item'));
    const ttwRow = details.querySelector<HTMLElement>(
      '.round-block__tool[data-tool-call-id="ttw"]',
    )!;
    // 单工具批 = 行即批（无批块包裹）→ 落点根元素就是该行
    const ttwEl = (ttwRow.closest('.round-block__tool-batch') ?? ttwRow) as HTMLElement;
    const ttwIdx = kids.indexOf(ttwEl);
    // 三个任务项组都建成（前置条件：确为「组外条目 + 多组」形态）
    expect(details.querySelectorAll(':scope > .round-block__plan-item').length).toBe(3);
    expect(ttwIdx).toBeGreaterThanOrEqual(0);
    // 根层建表工具必须排在**所有**任务项组之前（沉到组间/组下即红）
    expect(ttwIdx).toBeLessThan(firstGroupIdx);
  });

  it('任务项组位置与「任务项 N」编号同源：边界 (ts, seq) 逆序样本下不出现编号序与视觉序分家', () => {
    // 病理样本（时钟回拨 / 历史补写）：两个边界的 ts 与 seq 逆序——后发生的边界（seq 小）
    // 时间戳反而更大。全仓排序键是 (ts, seq)：bounds 排序、任务项编号、行插入三处同源；
    // 组的位置也必须同源，否则「任务项 N」编号与屏幕上组的先后分家。
    mountChatView();
    const T = (n: number): string => `2026-09-27T00:00:${String(n).padStart(2, '0')}.000Z`;
    dispatchReplay(
      makeRound({
        id: 'r1',
        processEvents: [
          { type: 'meta', seq: 1, ts: T(0), payload: { role: 'AI', llm: 'm' } },
          { type: 'narrate', seq: 2, ts: T(1), payload: { content: '组外叙述' } },
          // 边界甲：seq 小、ts 大（逆序的一半）
          {
            type: 'plan_item_boundary',
            seq: 3,
            ts: T(5),
            payload: { planItemId: 'a1', title: '任务甲' },
          },
          { type: 'narrate', seq: 4, ts: T(3), payload: { content: '乙执行' } },
          // 边界乙：seq 大、ts 小（逆序的另一半）
          {
            type: 'plan_item_boundary',
            seq: 5,
            ts: T(2),
            payload: { planItemId: 'a2', title: '任务乙' },
          },
          { type: 'narrate', seq: 6, ts: T(7), payload: { content: '甲执行' } },
        ],
        assistantMessage: { content: '答复', ts: T(8) },
        status: 'complete',
      }),
    );
    const details = document.querySelector('.round-block__details') as HTMLElement;
    const groups = Array.from(
      details.querySelectorAll<HTMLElement>(':scope > .round-block__plan-item'),
    );
    // 前置条件：两个任务项组都建成
    expect(groups.length).toBe(2);
    // 编号真源 = bounds 按 (ts, seq) 排出的名次：乙（ts 小）是「任务项 1」，甲（ts 大）是「任务项 2」；
    // 视觉序必须与编号序一致（若组按纯 seq 摆位 → 甲在前、编号却更大 → 红）
    expect(groups[0]!.querySelector('.round-block__plan-item-summary')?.textContent).toContain(
      'Task item 1',
    );
    expect(groups[0]!.querySelector('.round-block__plan-item-summary')?.textContent).toContain(
      '任务乙',
    );
    expect(groups[1]!.querySelector('.round-block__plan-item-summary')?.textContent).toContain(
      'Task item 2',
    );
    expect(groups[1]!.querySelector('.round-block__plan-item-summary')?.textContent).toContain(
      '任务甲',
    );
  });

  /**
   * BATCH-SPLIT-1 夹具：ask 结构 —— 工具 A（step 1）→ ask_user 工具行（step 2）→ 问答卡 → 工具 B（step 3）。
   *
   * 内核侧事实（`src/agent/loop.ts`）：提问走 `ask_user` 内置工具（唯一通道）。正常路径
   * handleToolCalls 检出即整批挂起（handleAskUser）——**不发 tool_start/tool_result**，
   * 问答记录由交互行（QA 行）承载、宿主不为占位渲染工具行；仅 askLimit 超限的 ask_user
   * 走 executeToolCalls 照常执行（[ASK_LIMIT] 拒绝）⇒ 事件流里**才**可能出现 ask_user
   * 工具行，本夹具取该形态覆盖切段判据（勿据夹具反推「正常轮必有 ask 工具行」）。
   * 工具轮 narrate 为**条件产出**（`if (narration)`，模型未吐文本则无）⇒ 本夹具覆盖「无 narrate、无 thought」
   * 的边界：切段判据 `groupToolBatches` 视三者同批。
   *
   * 时间轴取两位数值（T10–T16），保证 ISO 串的字面序与时间序一致。
   */
  const batchSplitFixture = (): void => {
    mountChatView();
    const T = (n: number): string => `2026-09-27T00:00:${String(n).padStart(2, '0')}.000Z`;
    dispatchReplay(
      makeRound({
        id: 'r1',
        processEvents: [
          { type: 'meta', seq: 1, ts: T(9), payload: { role: 'AI', llm: 'm' } },
          {
            type: 'tool_start',
            seq: 2,
            ts: T(10),
            payload: { toolCallId: 'a', name: 'read_file', args: '{}', stepIndex: 1 },
          },
          {
            type: 'tool_result',
            seq: 3,
            ts: T(11),
            payload: { toolCallId: 'a', name: 'read_file', ok: true, summary: 'A' },
          },
          // 提问 = 一次普通工具调用（ask_user 唯一通道）
          {
            type: 'tool_start',
            seq: 4,
            ts: T(12),
            payload: {
              toolCallId: 'ask',
              name: 'ask_user',
              args: '{"question":"选方案A还是B?"}',
              stepIndex: 2,
            },
          },
          // 用户答案以该工具的 tool result 回填
          {
            type: 'tool_result',
            seq: 5,
            ts: T(13),
            payload: { toolCallId: 'ask', name: 'ask_user', ok: true, summary: '选方案A' },
          },
          {
            type: 'tool_start',
            seq: 6,
            ts: T(15),
            payload: { toolCallId: 'b', name: 'write_file', args: '{}', stepIndex: 3 },
          },
          {
            type: 'tool_result',
            seq: 7,
            ts: T(16),
            payload: { toolCallId: 'b', name: 'write_file', ok: true, summary: 'B' },
          },
        ],
        // 问答卡：可见记录，真实 ts 落在 ask_user(T12) 与 B(T15) 之间
        interactiveInputs: [{ content: '选方案A', ts: T(14), kind: 'question-answer' }],
        assistantMessage: { content: '答复', ts: T(17) },
        status: 'complete',
      }),
    );
  };

  it('BATCH-SPLIT-1 前置自检：问答卡与三段工具均已上屏（防夹具腐化）', () => {
    batchSplitFixture();
    const details = document.querySelector('.round-block__details') as HTMLElement;
    expect(details).not.toBeNull();
    expect(details.querySelector('.round-block__input')).not.toBeNull();
    expect(details.querySelector('.round-block__tool[data-tool-call-id="a"]')).not.toBeNull();
    expect(details.querySelector('.round-block__tool[data-tool-call-id="ask"]')).not.toBeNull();
    expect(details.querySelector('.round-block__tool[data-tool-call-id="b"]')).not.toBeNull();
    expect(details.textContent).toContain('选方案A');
  });

  /**
   * BATCH-SPLIT-1：同容器内的**外部可见条目**（问答卡等 `interactiveInputs` 行）须参与工具批切段
   * ——断言取**与修法无关的不变量**：问答卡必须排在「答完之后才跑的工具 B」之前
   * （truth：A → ask_user → 卡片 → B）。不写死 DOM 结构，不预设切段形态。
   *
   * 原始病理：切段判据 `groupToolBatches` 只吃 events，而问答卡无 seq、对它不可见；批块又锚在
   * 段内首个 `tool_start` 的 ts ⇒ 问答卡被排到整块之后，观感「问答卡之后的工具跑到卡片前面」。
   * 已由 `visibleInputTs` 注入断面 ts 修复（本用例曾以 `it.fails` 封存，实现满足即转红 → 本轮升格为 it）。
   */
  it('BATCH-SPLIT-1：外部可见条目（问答卡）应成为工具批断面', () => {
    batchSplitFixture();
    const details = document.querySelector('.round-block__details') as HTMLElement;
    const qa = details.querySelector('.round-block__input') as HTMLElement;
    const rowB = details.querySelector('.round-block__tool[data-tool-call-id="b"]') as HTMLElement;
    // B 的 DOM 位置须在问答卡之后（FOLLOWING）——否则问答卡被推到了它「答完之后才跑的工具」后面
    expect(qa.compareDocumentPosition(rowB) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  /**
   * BATCH-SPLIT-1 流式对照：同一病理在**运行时流式路径**（renderProcessFlow）也须成立。
   *
   * 上一条守卫走重放（`renderReplayRound`）；本用例按事件到达序逐条 dispatch，验证流式路径
   * 同样以问答卡切开前后两段工具——两条路径共用 `groupToolBatches`，此处对拍防「只修一路」。
   * 时点即真实复现点：问答卡上屏后、工具 B 到达时渲染，若断面未生效则 B 被并进批块排到卡片之前。
   */
  it('BATCH-SPLIT-1 流式：问答卡同样切开前后两段工具（对拍重放路径）', () => {
    mountChatView();
    const T = (n: number): string => `2026-09-27T00:00:${String(n).padStart(2, '0')}.000Z`;
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: T(9), payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: T(10),
        payload: { toolCallId: 'a', name: 'read_file', args: '{}', stepIndex: 1 },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 3,
        ts: T(11),
        payload: { toolCallId: 'a', name: 'read_file', ok: true, summary: 'A' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 4,
        ts: T(12),
        payload: { toolCallId: 'ask', name: 'ask_user', args: '{}', stepIndex: 2 },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 5,
        ts: T(13),
        payload: { toolCallId: 'ask', name: 'ask_user', ok: true, summary: '选方案A' },
      },
    });
    // 用户回答上屏（流式 QA 行，无 seq）
    dispatch({ type: 'user', text: '选方案A', ts: T(14), kind: 'question-answer' });
    // 答完之后才跑的工具 B
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 6,
        ts: T(15),
        payload: { toolCallId: 'b', name: 'write_file', args: '{}', stepIndex: 3 },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 7,
        ts: T(16),
        payload: { toolCallId: 'b', name: 'write_file', ok: true, summary: 'B' },
      },
    });

    const flow = document.querySelector('.process-flow') as HTMLElement;
    expect(flow).not.toBeNull();
    const qa = flow.querySelector('.round-block__input') as HTMLElement;
    const rowB = flow.querySelector('.round-block__tool[data-tool-call-id="b"]') as HTMLElement;
    expect(qa).not.toBeNull();
    expect(rowB).not.toBeNull();
    // 与重放守卫同一不变量：问答卡须在工具 B 之前
    expect(qa.compareDocumentPosition(rowB) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('clear_ok 清空 round-block 状态（切换会话不残留）', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'memory_added',
        seq: 2,
        ts: '',
        payload: { id: 'm:1', name: '旧', source: 'a' },
      },
    });
    expect(document.querySelector('.process-flow')).not.toBeNull(); // v1.8：运行时平铺容器
    expect(document.querySelector('.round-block')).toBeNull(); // 运行时无大折叠壳
    dispatch({ type: 'clear_ok' });
    // DOM 与引用状态同步清空（下一轮 meta 重新挂载）
    expect(document.querySelector('.process-flow')).toBeNull();
    expect(document.querySelector('.round-block')).toBeNull();
  });

  it('meta 到达即建流式骨架：角色·模型标签 + 运行时过程容器立即可见（TTFT 前即时反馈）', () => {
    mountChatView();
    // 仅 meta（LLM 首 token 未到时）：应已有「谁在回答 + 正在做什么」
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: '代码专家', llm: 'deepseek-chat' } },
    });
    const assistant = document.querySelector('.msg.assistant') as HTMLElement;
    expect(assistant).not.toBeNull();
    // 消息标签显示本轮身份
    const label = assistant.querySelector('.msg-ai-label') as HTMLElement;
    expect(label.textContent).toContain('代码专家');
    expect(label.textContent).toContain('deepseek-chat');
    // v1.8：运行时过程平铺容器已挂载（无 round-block 大折叠壳，无 summary 统计条）
    const flow = document.querySelector('.process-flow') as HTMLElement;
    expect(flow).not.toBeNull();
    expect(document.querySelector('.round-block')).toBeNull();
    // 容器挂在本轮 assistant 块内 label 之后
    expect(flow.closest('.msg.assistant')).toBe(assistant);
  });

  it('thinking 到达后运行时平铺相位行实时显示运行阶段（装配上下文中 → 调用模型中…）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 2, ts: '', payload: { phase: 'assembling' } },
    });
    let row = document.querySelector('.process-flow__phase') as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.textContent).toContain('Assembling context');
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 3, ts: '', payload: { phase: 'llm_calling' } },
    });
    row = document.querySelector('.process-flow__phase') as HTMLElement;
    expect(row.textContent).toContain('Calling model');
  });

  it('首个 chunk 复用餐架块：正文流入同一块，不新建第二条 assistant 消息', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    // 骨架已存在（meta 建立）
    expect(document.querySelectorAll('.msg.assistant')).toHaveLength(1);
    dispatch({ type: 'chunk', content: '正文内容' });
    dispatch({ type: 'chunk', content: '继续' });
    dispatch({ type: 'done' });
    // 仍是一条消息，正文完整流入骨架
    const assistants = document.querySelectorAll('.msg.assistant');
    expect(assistants).toHaveLength(1);
    expect(collectAllBodyText(assistants[0])).toBe('正文内容继续');
  });

  it('pause→resume 无输入续跑：原位续写暂停块，不新建第 2 个 assistant 块（2026-09-07 回归）', async () => {
    mountChatView();
    // meta 建骨架 → 首个 chunk 流入块 A（beginStreaming 记录同闭环 roundId）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '前半', roundId: 'r:1' });
    expect(document.querySelectorAll('.msg.assistant')).toHaveLength(1);
    // 暂停：记录暂停块（resume 原位续接锚）+ 清流式态
    dispatch({ type: 'paused' });
    // 无输入 continue：同 roundId 首 chunk → 应原位续写暂停块（复用 pausedAssistantEl），
    // 而非 beginStreaming 新建第 2 个独立回答块（视觉「两个 LLM 回答」bug 根因）
    dispatch({ type: 'chunk', content: '后半', roundId: 'r:1' });
    const blocks = document.querySelectorAll<HTMLElement>('.msg.assistant');
    expect(blocks).toHaveLength(1); // 关键断言：不出现第 2 个块
    // 后续 chunk 走 150ms 节流重渲染（首个 chunk 已立即渲染）——等待节流周期后断言拼接完整
    await new Promise((r) => setTimeout(r, 160));
    expect(collectAllBodyText(blocks[0])).toContain('前半');
    expect(collectAllBodyText(blocks[0])).toContain('后半');
    dispatch({ type: 'done' });
  });

  it('重放路径：processEvents（含 meta）+ 最终回答只产生 1 个 assistant 块（重启不重复块）', () => {
    mountChatView();
    // 重放整批 processEvents + 最终回答由单条 turn_update 承载
    dispatchReplay(
      makeRound({
        id: 'r:100',
        user: { content: '介绍下自己', ts: '2026-08-28T20:15:00Z' },
        processEvents: [
          { type: 'meta', seq: 1, ts: '', payload: { role: '方案设计师', llm: 'mimo-v2.5-pro' } },
          {
            type: 'memory_added',
            seq: 2,
            ts: '',
            payload: { id: 'm:1', name: '设计哲学', source: 'round-summary' },
          },
          {
            type: 'metrics',
            seq: 3,
            ts: '',
            payload: { durationMs: 9600, inputTokens: 500, outputTokens: 120 },
          },
        ],
        assistantMessage: {
          content: '我是Memora Agent，专注于将模糊想法设计为可落地的项目方案。',
          ts: '2026-08-28T20:16:00Z',
        },
        status: 'complete',
      }),
    );
    // 核心断言：只有一条 assistant 消息块（不能出现"运行状态一条 + 正文一条"的双线 bug）
    const assistants = document.querySelectorAll('.msg.assistant');
    expect(assistants).toHaveLength(1);
    // 该块同时承载：身份标签 + 正文 + round-block（三合一，不分裂）
    const el = assistants[0] as HTMLElement;
    expect(el.querySelector('.msg-ai-label')?.textContent).toContain('方案设计师');
    expect(el.querySelector('.msg-ai-label')?.textContent).toContain('mimo-v2.5-pro');
    // 重放路径：单容器一次性渲染正文，这里仍按所有 .msg-body 拼接断言（结构无关）
    expect(collectAllBodyText(el)).toContain('Memora Agent');
    const rb = el.querySelector('.round-block') as HTMLElement | null;
    expect(rb).not.toBeNull();
    expect(rb?.querySelector('.round-block__summary')?.textContent).toContain('Duration: 9.6s');
  });

  it('重放路径不会创建流式骨架引用（flowShellEl 保持 null，无残留副作用）', () => {
    mountChatView();
    // 重放态 processEvents（含 meta）+ 正文由单条 turn_update 承载（不建流式骨架）
    dispatchReplay(
      makeRound({
        id: 'r:200',
        processEvents: [{ type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } }],
        assistantMessage: { content: '回答', ts: 't' },
        status: 'complete',
      }),
    );
    // 现在模拟用户发送下一轮新消息（先 user）——user 消息处理会尝试清 flowShellEl，
    // 如果重放时错误地留下了 flowShellEl 残留，这里会把正文块当作骨架删掉，
    // 从而产生 bug。验证：发送 user 后上一条 assistant 正文块仍健在。
    const before = document.querySelectorAll('.msg.assistant').length;
    dispatch({ type: 'user', text: '下一个问题', ts: 't2' });
    expect(document.querySelectorAll('.msg.assistant')).toHaveLength(before);
    // 重放路径：单容器一次性渲染，按所有 .msg-body 拼接断言（结构无关）
    expect(collectAllBodyText(document.querySelectorAll('.msg.assistant')[0])).toContain('回答');
  });

  it('两轮带过程事件的重放：折叠区各归其轮（第二轮折叠不串到第一轮顶部，2026-09-07 回归）', () => {
    mountChatView();
    // 场景：用户只测 2 个问答后重启，历史重放两轮都带过程事件
    // 两轮整体由单条 turn_update(replay:true) 的 rounds 数组整批承载，各轮折叠各归其块
    dispatchReplayMany([
      makeRound({
        id: 'r:1',
        user: { content: '问题一', ts: 't1' },
        processEvents: [
          { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
          {
            type: 'memory_added',
            seq: 2,
            ts: '',
            payload: { id: 'm:1', name: '设计哲学', source: 'round-summary' },
          },
        ],
        assistantMessage: { content: '回答一', ts: 't2' },
        status: 'complete',
      }),
      makeRound({
        id: 'r:2',
        user: { content: '问题二', ts: 't3' },
        processEvents: [
          { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
          {
            type: 'memory_added',
            seq: 2,
            ts: '',
            payload: { id: 'm:2', name: '角色包', source: 'round-summary' },
          },
          {
            type: 'memory_added',
            seq: 3,
            ts: '',
            payload: { id: 'm:3', name: '任务表', source: 'round-summary' },
          },
        ],
        assistantMessage: { content: '回答二', ts: 't4' },
        status: 'complete',
      }),
    ]);
    // 两个 assistant 块，折叠区总数 = 2（不得在旧块上堆叠）
    const blocks = document.querySelectorAll<HTMLElement>('.msg.assistant');
    expect(blocks).toHaveLength(2);
    expect(document.querySelectorAll('.round-block')).toHaveLength(2);
    // 折叠区各挂各轮：第一轮块含「设计哲学」，第二轮块含「角色包/任务表」，互不串轮
    const rb1 = blocks[0].querySelectorAll('.round-block');
    const rb2 = blocks[1].querySelectorAll('.round-block');
    expect(rb1).toHaveLength(1);
    expect(rb2).toHaveLength(1);
    expect(rb1[0].textContent).toContain('设计哲学');
    expect(rb1[0].textContent).not.toContain('角色包');
    expect(rb2[0].textContent).toContain('角色包');
    expect(rb2[0].textContent).toContain('任务表');
  });

  it('定向复现：任务表现在（task_table 工具）无 narrate + 自审二次输出，done 后折叠块/光标/进度条收口（2026-09-16 round-1789565571934）', () => {
    mountChatView();
    // 真实 round 事件序：meta → chunk(正文全文) → plan_item_boundary → task_table_update 工具 → self_review → text_self_review → thinking(archiving) → metrics → done
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '【组长开场】\n\n## 第一步', roundId: 'r1' });
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 2, ts: '', payload: { phase: 'processing' } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'plan_item_boundary',
        seq: 3,
        ts: '',
        payload: { planItemId: 's1', title: '文档收束' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 4,
        ts: '',
        payload: {
          toolCallId: 't1',
          name: 'task_table_update',
          args: '{"plan_item_id":"0","status":"done"}',
        },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 5,
        ts: '',
        payload: { toolCallId: 't1', name: 'task_table_update', ok: true, summary: '更新成功' },
      },
    });
    // 大事件量（逼近真实 round：1358 个事件中绝大多数是 thought 碎片）
    let seq = 6;
    for (let i = 0; i < 400; i++) {
      dispatch({
        type: 'process_event',
        event: {
          type: 'thought',
          seq,
          ts: '',
          payload: { content: `思考碎片含会议记录质量评估第${i}段` },
        },
      });
      seq += 1;
    }
    dispatch({ type: 'process_event', event: { type: 'self_review', seq, ts: '', payload: {} } });
    seq += 1;
    dispatch({
      type: 'process_event',
      event: {
        type: 'text_self_review',
        seq,
        ts: '',
        payload: { content: '本次会议结论：文档收束 → 项目骨架 → 第一个 API。' },
      },
    });
    seq += 1;
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq, ts: '', payload: { phase: 'archiving' } },
    });
    seq += 1;
    dispatch({
      type: 'process_event',
      event: {
        type: 'metrics',
        seq,
        ts: '',
        payload: {
          durationMs: 120000,
          tokenIn: 100,
          tokenOut: 200,
          toolFailureCount: 0,
          success: true,
        },
      },
    });
    dispatch({ type: 'done', roundId: 'r1' });

    // 现象1/3：任务过程应收进折叠块（round-block 存在且含工具行）
    const rb = document.querySelector('.round-block') as HTMLElement | null;
    expect(rb).not.toBeNull();
    // 现象2：会话结束后光标收口 → 终态定格「已完成」（批次二：运行态消失 + 静默淡勾）
    const body = document.querySelector<HTMLElement>('.msg.assistant .msg-body');
    expect(body?.dataset.terminus).toBe('completed');
    // 过程平铺容器（进度条）finalize 后被移除，不在消息流底部残留
    expect(document.querySelector('.process-flow')).toBeNull();
  });

  it('定向复现：任务表看板在流中刷新（plan_update 非空）→ 收尾 plan_update(空) + done，全局看板清 + 无残留进度条/光标', () => {
    mountChatView();
    // ① meta → 正文流开启（cursor 亮）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '【组长开场】', roundId: 'r1' });
    // ② 任务表现在：plan_item_boundary + task_table_update 工具 → 宿主 postPlanUpdate() 推非空计划
    dispatch({
      type: 'process_event',
      event: {
        type: 'plan_item_boundary',
        seq: 2,
        ts: '',
        payload: { planItemId: 's1', title: '文档收束' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 3,
        ts: '',
        payload: {
          toolCallId: 't1',
          name: 'task_table_update',
          args: '{"plan_item_id":"0","status":"done"}',
        },
      },
    });
    // ≥3 个任务项的计划才常驻（**webview 展示层自身门槛**，非内核 needsPlanning——后者是关键词/
    // 结构式布尔判定、无项数阈值）——3 个任务项触发常驻条
    dispatch({
      type: 'plan_update',
      items: [
        { order: 0, id: '0', description: '文档收束', status: 'active', planItemLog: [] },
        { order: 1, id: '1', description: '补充说明', status: 'pending', planItemLog: [] },
        { order: 2, id: '2', description: '整理结论', status: 'pending', planItemLog: [] },
      ],
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 4,
        ts: '',
        payload: { toolCallId: 't1', name: 'task_table_update', ok: true, summary: '更新成功' },
      },
    });
    // 流中常驻条应出现（任务表模式 ≥3 个任务项 → 单轨 planBar；合并单轨 PLAN-UI-1）
    expect(document.querySelector('#planBar')?.hasAttribute('hidden')).toBe(false);
    // ③ 大事件量 thought 洪流 + 自审二次输出 + archiving + metrics
    let seq = 5;
    for (let i = 0; i < 400; i++) {
      dispatch({
        type: 'process_event',
        event: {
          type: 'thought',
          seq,
          ts: '',
          payload: { content: `思考碎片含会议记录质量评估第${i}段` },
        },
      });
      seq += 1;
    }
    dispatch({ type: 'process_event', event: { type: 'self_review', seq, ts: '', payload: {} } });
    seq += 1;
    dispatch({
      type: 'process_event',
      event: { type: 'text_self_review', seq, ts: '', payload: { content: '本次会议结论。' } },
    });
    seq += 1;
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq, ts: '', payload: { phase: 'archiving' } },
    });
    seq += 1;
    dispatch({
      type: 'process_event',
      event: {
        type: 'metrics',
        seq,
        ts: '',
        payload: {
          durationMs: 120000,
          tokenIn: 100,
          tokenOut: 200,
          toolFailureCount: 0,
          success: true,
        },
      },
    });
    // ④ 宿主流尾：postPlanUpdate() 空计划（清理看板）→ done
    dispatch({ type: 'plan_update', items: [] });
    dispatch({ type: 'done', roundId: 'r1' });

    // 折叠块存在（任务过程收起）
    expect(document.querySelector('.round-block')).not.toBeNull();
    // 常驻条已隐藏；内容区零卡片（过程全在折叠块）
    expect(document.querySelector('#planBar')?.hasAttribute('hidden')).toBe(true);
    expect(document.querySelector('.plan-inline.plan-inline-done')).toBeNull();
    // 光标收口 → 终态「已完成」
    const body = document.querySelector<HTMLElement>('.msg.assistant .msg-body');
    expect(body?.dataset.terminus).toBe('completed');
    // 过程平铺容器已收
    expect(document.querySelector('.process-flow')).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 真实 round 回放回归护栏（用户实测三个 UI 现象）
//
// 数据来源：round-1789565571934 的真实 processEvents（1356 条 / seq 3..1358），
// 经 scripts 层压缩为 fixtures/realRound-1789565571934.ts，事件**类型相对顺序**、
// 7 对工具调用（task_table_write + 4×task_table_update + search_memories + list_dir）、
// 4 个 plan_item_boundary、1324 条 thought 的分布均保持真实。
//
// R1–R3 = 现象现状；R4 = 唯一变量「补发 done」的对照组，用于归因。
// ─────────────────────────────────────────────────────────────────────────────
describe('chatView 真实 round-1789565571934 三现象回归护栏（2026-09-16 用户实测）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * 回放真实 round（含运行期流式 chunk；done 是否补发由入参控制——R4 的唯一变量）。
   *
   * @param withDone 是否在 metrics 之后补发 done（原落盘文件末尾没有 done）
   */
  function replayRealRound(withDone: boolean): void {
    mountChatView();
    const msgs = buildRealRoundTimeline({ withStreaming: true, withDone });
    for (const m of msgs) dispatch(m);
  }

  // 正向断言由下方「R1-期望断言」承担；不设 .plan-inline 现状快照断言——现状快照会把缺陷
  // 行为（锚点退化为 appendChild）锁进用例（坑）。

  it('R1-期望断言：plan 清空 → 常驻条隐藏、内容区零完成卡片（2026-09-17 删完成快照后转绿）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: {
        type: 'meta',
        seq: 1,
        ts: '',
        payload: { role: '白话方案设计师', llm: 'mimo-v2.5-pro' },
      },
    });
    dispatch({
      type: 'chunk',
      content: '【组长开场】介绍会议主题和讨论框架',
      roundId: REAL_ROUND.id,
    });
    // ≥3 个任务项的计划 → 常驻条出现（运行时无 inline 轨）
    dispatch({ type: 'plan_update', items: PLAN_SNAPSHOTS[0]! });
    expect(document.querySelector('#planBar')?.hasAttribute('hidden')).toBe(false);
    expect(document.querySelector('.plan-inline')).toBeNull();
    // plan 清空 → 常驻条隐藏，内容区不留完成快照（过程全由 round-block 折叠块承载）
    dispatch({ type: 'plan_update', items: [] });
    expect(document.querySelector('#planBar')?.hasAttribute('hidden')).toBe(true);
    expect(document.querySelector('.plan-inline.plan-inline-done')).toBeNull();
  });

  // 超时放宽至 30s：R1-R4 是全量真实轮重放（fixture 数千事件），
  // 单跑 ~5.5s；pre-push full 档并发（fileParallelism=true）下被挤爆 15s → flake
  // （kernel:test/kernel:coverage 命中 R2/R3/R4 超时）。放宽不改断言，只消除并发挤占假红。
  it('R2 现象2：真实事件序走到 metrics（未发 done = 合法在途/暂停态）后光标保留 —— 语义快照（非缺陷）', () => {
    replayRealRound(false);
    // 语义快照（**非缺陷**）：done 是宿主 post-message、不落盘为 ProcessEvent，
    // 故 fixtures 末尾无 done 纯属持久化产物。真实 round 的 status=complete 证明宿主正常完成路径**必发 done**
    // （宿主发 done 的路径，见 chatPanel 的 finalizeStreaming）。因此「metrics 之后无 done」只会来自暂停
    // （pausedOnPurpose，见 chatPanel 的 pause 分支）
    // 或其他在途态 —— 此时 finalizeStreaming 不调用、.msg-body[data-status] 运行态保留，是正确语义（轮次未收口，可 resume）。
    // 用户实测的「光标不消失」根因是 finalizeRound 抛 NotFoundError 打断收口，与 done 是否发送无关。
    expect(document.querySelector('.msg-body[data-status]')).not.toBeNull();
  }, 30000);

  it('R3 现象3：真实事件序走到 metrics（未发 done = 合法在途/暂停态）后过程保持平铺 —— 语义快照（非缺陷）', () => {
    replayRealRound(false);
    // 语义快照（同 R2）：轮次未收口 → 不 finalize → 平铺容器 .process-flow 保留、尚未建立 round-block 折叠块。
    expect(document.querySelector('.process-flow')).not.toBeNull();
    expect(document.querySelector('.round-block')).toBeNull();
  }, 30000);

  it('R4 对照：补发 done 后三现象全部收口（round-block 建立 / 过程折叠 / 光标消失）—— F2 修复态', () => {
    // 根因护栏（变异验证加固）：onMessage 的兜底 console.error 是本轮
    // 唯一异常出口。若 insertPlanItemInOrder 的「直接子节点」限定被回退，异常会在此被观测到。
    // ⚠️ 必要性：下面三条「收口」断言可被 finalizeRound 的 finally **单独**满足——
    // 实测回退 :scope > 限定后，flowEl/光标仍被 finally 收掉，三条断言全绿（假绿）。
    // 唯有「兜底未被触发」+「折叠内容完整性」两条能把「根治」与「兜底掩盖」区分开。
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // 与 R2/R3 事件序列完全一致（同一 fixture、同一 withStreaming），唯一变量是末尾补发 done
    replayRealRound(true);
    // 兜底路径未被触发 ⇒ 异常已根治，而非被 onMessage 的 try/catch 吞掉。
    // 判据**不依赖 catch 文案**：旧写法按 `[chatView]` 前缀 filter 后再断言
    // 长度 —— 一旦前缀被改或换到 logger 模块，filter 恒返回空数组 → 断言依然绿 → 又变回假绿，
    // 且无人察觉。故直接对全部 console.error 调用断言。
    // 实测该用例路径内 console.error 唯一来源 = chatView 的 onMessage 兜底分支；webview 侧
    // 其余异常出口是 chatView 的 console.warn 分支，不在本判据范围内。
    expect(errorSpy).not.toHaveBeenCalled();
    // done → finalizeRound 全量重建 round-block 折叠块（任务过程收进折叠区）
    expect(document.querySelector('.round-block')).not.toBeNull();
    // 修复态：finalizeRound 不被 insertPlanItemInOrder 的 NotFoundError 打断 →
    // 运行时平铺容器 .process-flow 被移除（若异常跳过 flowEl.remove() 会残留）
    expect(document.querySelector('.process-flow')).toBeNull();
    // 且 finalizeStreaming 被执行到 → 运行态清 + 终态「已完成」定格
    expect(document.querySelector('.msg-body[data-terminus]')?.getAttribute('data-terminus')).toBe(
      'completed',
    );
    // 折叠内容完整性（兜底掩盖防线）：折叠块必须真的装进过程内容（思考折叠 + 小节）。
    // 若 renderRoundBlock 中途抛错，finally 虽收掉 flow/光标，折叠块却只剩 step 空骨架
    // ——实测回退后 thought/section 双双归零、折叠文本从 37282 字符塌成 1366 字符。
    expect(document.querySelectorAll('.round-block__thought').length).toBeGreaterThan(0);
    expect(document.querySelectorAll('.round-block__section').length).toBeGreaterThan(0);
    // ⇒ 归因闭环：根治（insertPlanItemInOrder 候选限定直接子节点）+ 兜底（收口进 finally）
    //   让「补发 done」这一唯一变量真正完成收口，现象2/3 消失。
  }, 30000);
});

describe('chatView toolbar 剪枝（会话管理收敛到标题条，2026-08-17 重构）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('toolbar 剪枝后 webview 无溢出菜单元素（历史/清空已由标题条按钮 + 历史浮层取代）', () => {
    mountChatView();
    // toolbar 不渲染 overflow-menu / role-pack-badge 等顶部栏元素
    expect(document.querySelector('.overflow-menu')).toBeNull();
    expect(document.querySelector('#toolbar')).toBeNull();
    // chat_history_dates / chat_history_view 消息不触发任何渲染（被静默忽略）
    expect(() => {
      dispatch({ type: 'chat_history_dates', dates: ['2026-08-15'] });
      dispatch({ type: 'chat_history_view', date: '2026-08-15' });
    }).not.toThrow();
  });
});

describe('chatView 会话管理（2026-08-17 重构 v2：标题条按钮 + treedd 历史下拉）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('标题条按钮：改名/新建 发送对应消息；历史按钮请求列表', () => {
    const { postMessage } = mountChatView();
    (document.getElementById('renameSessionBtn') as HTMLElement).click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'rename_request' });
    (document.getElementById('newSessionBtn') as HTMLElement).click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'new_session' });
    (document.getElementById('historyBtn') as HTMLElement).click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'session_list' });
  });

  it('历史按钮：点击请求列表并展开菜单（treedd 开合）', () => {
    const { postMessage } = mountChatView();
    const dd = document.getElementById('historyDd') as HTMLElement;
    const btn = document.getElementById('historyBtn') as HTMLElement;
    expect(dd.classList.contains('is-open')).toBe(false);
    btn.click();
    // treedd 开合 + 本层请求列表（SSOT 单一职责协作）
    expect(postMessage).toHaveBeenCalledWith({ type: 'session_list' });
    expect(dd.classList.contains('is-open')).toBe(true);
  });

  it('session_list_data 渲染历史条目（treedd__item 富内容）；点击条目走委托发送 switch_session', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [
        { sessionId: '2026-08-15-s1', title: '会话A', updatedAt: new Date().toISOString() },
      ],
      archivedIds: [],
    });
    const items = document.querySelectorAll('#historyMenu .treedd__item');
    expect(items.length).toBe(1);
    expect(items[0]?.querySelector('.session-history__item-title')?.textContent).toBe('会话A');
    // 点击条目 → treedd 选择委托 → __historyOnSelect → switch_session
    (items[0] as HTMLElement).click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'switch_session',
      sessionId: '2026-08-15-s1',
    });
  });

  it('历史条目行内不显示消息数（2026-11-20 减法）；宿主下发 messageCount 字段不变', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [
        {
          sessionId: '2026-08-15-s1',
          title: '会话A',
          updatedAt: new Date().toISOString(),
          messageCount: 12,
        },
        { sessionId: '2026-08-15-s2', title: '会话B', updatedAt: new Date().toISOString() },
      ],
      archivedIds: [],
    });
    const items = document.querySelectorAll('#historyMenu .treedd__item');
    // 旧判据「带计数并在时间后追加 12 messages」按用户 2026-11-20 减法拍板作废：
    // 行内只留相对时间，消息数从展示面退出；数据面由 chatPanelHistory 的下发测试保住。
    expect(items[0]?.querySelector('.session-history__item-time')?.textContent).not.toContain(
      'messages',
    );
    expect(items[1]?.querySelector('.session-history__item-time')?.textContent).not.toContain(
      'messages',
    );
    void postMessage;
  });

  it('角色包名移入 tooltip，行内不再并列（2026-11-20 减法）；未选角色仍无角色段', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [
        {
          sessionId: '2026-08-15-s1',
          title: '会话A',
          updatedAt: new Date().toISOString(),
          activeRolePackName: '只读项目顾问',
        },
        { sessionId: '2026-08-15-s2', title: '会话B', updatedAt: new Date().toISOString() },
      ],
      archivedIds: [],
    });
    const items = document.querySelectorAll('#historyMenu .treedd__item');
    const withRole = items[0] as HTMLElement | null;
    const withoutRole = items[1] as HTMLElement | null;
    // 旧判据「副标题并槽 Role: X」按减法拍板作废：名字快照不丢，只是移到 hover。
    expect(withRole?.querySelector('.session-history__item-time')?.textContent).not.toContain(
      'Role:',
    );
    expect(withRole?.title).toContain('Role pack: 只读项目顾问');
    // 未选过角色的旧会话：行内与 tooltip 都不出现角色段
    expect(withoutRole?.querySelector('.session-history__item-time')?.textContent).not.toContain(
      'Role:',
    );
    expect(withoutRole?.title).toBe('');
  });

  it('留存按钮文案随归档模式运行时真值：manual 模式说全「归档并留存」（不瞒报 LLM 调用）', () => {
    mountChatView();
    // 运行时真值后到/先到都成立（按钮文案只读 currentArchiveMode，与列表下发顺序无关）
    dispatch({ type: 'chat_archive_mode', mode: 'manual' });
    dispatch({
      type: 'session_list_data',
      sessions: [
        { sessionId: '2026-08-15-s1', title: '会话A', updatedAt: new Date().toISOString() },
      ],
      archivedIds: [],
    });
    const keep = document.querySelector(
      '#historyMenu .session-history__item-keep',
    ) as HTMLElement | null;
    expect(keep?.title).toBe(
      'Archive and retain: generate a session summary and move it to retained (nothing is lost, just relocated)',
    );
    // aria-label 与 title 同源（无障碍面不得分叉）
    expect(keep?.getAttribute('aria-label')).toBe(keep?.title);
  });

  it('full 模式（含未收推送的缺省）：留存按钮文案与改动前一字不差', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [
        { sessionId: '2026-08-15-s1', title: '会话A', updatedAt: new Date().toISOString() },
      ],
      archivedIds: [],
    });
    const keep = document.querySelector(
      '#historyMenu .session-history__item-keep',
    ) as HTMLElement | null;
    expect(keep?.title).toBe('Move to retained (nothing is lost, just relocated)');
  });

  it('模式后到（列表先渲染、chat_archive_mode 后收）→ 就地重渲染，按钮文案跟着变', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [
        { sessionId: '2026-08-15-s1', title: '会话A', updatedAt: new Date().toISOString() },
      ],
      archivedIds: [],
    });
    const before = document.querySelector(
      '#historyMenu .session-history__item-keep',
    ) as HTMLElement | null;
    expect(before?.title).toBe('Move to retained (nothing is lost, just relocated)');
    dispatch({ type: 'chat_archive_mode', mode: 'manual' });
    const after = document.querySelector(
      '#historyMenu .session-history__item-keep',
    ) as HTMLElement | null;
    expect(after?.title).toContain('Archive and retain');
  });

  it('留存区视图下按钮为「移回会话记录」，不受归档模式影响', () => {
    mountChatView();
    dispatch({ type: 'chat_archive_mode', mode: 'manual' });
    dispatch({
      type: 'session_list_data',
      sessions: [
        { sessionId: '2026-08-15-s1', title: '会话A', updatedAt: new Date().toISOString() },
      ],
      archivedIds: ['2026-08-15-s1'],
    });
    (document.getElementById('historyTabArchived') as HTMLElement).click();
    const keep = document.querySelector(
      '#historyMenu .session-history__item-keep',
    ) as HTMLElement | null;
    expect(keep?.title).toBe('Move back to session records');
  });

  it('历史条目悬停 title 载摘要：keyTopics + summary（超 100 字截断以…收尾）', () => {
    mountChatView();
    const longSummary = '长'.repeat(120);
    dispatch({
      type: 'session_list_data',
      sessions: [
        {
          sessionId: '2026-08-15-s1',
          title: '会话A',
          updatedAt: new Date().toISOString(),
          keyTopics: ['术语锚点', 'SSOT'],
          summary: longSummary,
        },
        { sessionId: '2026-08-15-s2', title: '会话B', updatedAt: new Date().toISOString() },
      ],
      archivedIds: [],
    });
    const items = document.querySelectorAll('#historyMenu .treedd__item');
    const tip = (items[0] as HTMLElement).title;
    expect(tip).toContain('术语锚点 · SSOT');
    expect(tip).toContain('长'.repeat(100) + '…');
    // 无摘要条目不挂空 title
    expect((items[1] as HTMLElement).hasAttribute('title')).toBe(false);
  });

  it('骨架 title 防泄漏：标题条容器无 title（容器级 title 会被无 title 后代继承，历史条目悬停误显示「当前会话」）', () => {
    mountChatView();
    // 容器不得携带 title：历史下拉挂在它内部，无摘要条目会回退显示祖先 title
    expect(document.getElementById('sessionTitleBar')?.hasAttribute('title')).toBe(false);
    // 提示语义保留在内层标题文本上
    expect(document.getElementById('sessionTitleText')?.getAttribute('title')).toBe('当前会话');
  });

  it('历史条目垃圾桶：点击发送 delete_session 且不触发条目加载', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [
        { sessionId: '2026-08-15-s1', title: '会话A', updatedAt: new Date().toISOString() },
      ],
      archivedIds: [],
    });
    const delBtn = document.querySelector('.session-history__item-del') as HTMLElement;
    delBtn.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'delete_session',
      sessionId: '2026-08-15-s1',
    });
    // stopPropagation：不触发条目加载（选择委托）
    expect(postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'switch_session' }),
    );
  });

  it('session_list_data 空数组 → 显示空态（非 item 文本）', () => {
    mountChatView();
    dispatch({ type: 'session_list_data', sessions: [], archivedIds: [] });
    expect(document.querySelector('.session-history__empty')?.textContent).toContain(
      'No session history yet',
    );
    expect(document.querySelectorAll('#historyMenu .treedd__item').length).toBe(0);
  });

  it('session_list_data 按最后 turn 时间（updatedAt）分组；旧会话新活跃也置顶，不按创建日期', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [
        // 下发顺序刻意「旧时间在前」+ sessionId 与活跃日冲突：Map 插入序、创建日期前缀
        // 都不是判据。变异实证：分组键改回 sessionId.slice(0,10) 后本测试红。
        {
          sessionId: '2026-11-16-newly-created',
          title: '新建但久未活跃',
          updatedAt: '2026-11-16T09:00:00.000Z',
        },
        {
          sessionId: '2026-08-01-old-created',
          title: '老会话刚活跃',
          updatedAt: '2026-11-18T09:00:00.000Z',
        },
        {
          sessionId: '2026-08-02-old-created',
          title: '老会话次新活跃',
          updatedAt: '2026-11-18T08:00:00.000Z',
        },
      ],
      archivedIds: [],
    });
    const heads = [...document.querySelectorAll('#historyMenu .session-history__date-group')];
    // 组头取 updatedAt 日期：两个 11-18 条目聚合在前，11-16 在后；
    // 量词口径（2026-10-18 真机订正）：会话 = 多 turn 集合，日期头只计数不量词（「条」留给消息数）
    expect(heads.map((h) => h.textContent)).toEqual([
      '2026-11-18 · 2 sessions',
      '2026-11-16 · 1 sessions',
    ]);
    // 组内沿用宿主下发的 updatedAt 降序：老会话按最后 turn 时间占前两位，创建日期不参与排序
    const items = [...document.querySelectorAll('#historyMenu .treedd__item')];
    expect(items.map((i) => (i as HTMLElement).dataset.treeddId)).toEqual([
      '2026-08-01-old-created',
      '2026-08-02-old-created',
      '2026-11-16-newly-created',
    ]);
  });

  it('日期组头不是 treedd__item（dropdown 键盘导航契约：方向键不得跳到不可选中的组头）', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [
        { sessionId: '2026-08-15-s1', title: '会话A', updatedAt: new Date().toISOString() },
      ],
      archivedIds: [],
    });
    const heads = document.querySelectorAll('#historyMenu .session-history__date-group');
    expect(heads.length).toBe(1);
    for (const h of heads) {
      expect(h.classList.contains('treedd__item')).toBe(false);
      // 纯展示元素不占 menuitem 语义
      expect(h.getAttribute('role')).toBeNull();
    }
    // item 总数 = 会话条目数（组头不计入）
    expect(document.querySelectorAll('#historyMenu .treedd__item').length).toBe(1);
  });

  it('点击外部区域收起历史菜单（treedd 外部关闭机制）', () => {
    mountChatView();
    const dd = document.getElementById('historyDd') as HTMLElement;
    (document.getElementById('historyBtn') as HTMLElement).click();
    expect(dd.classList.contains('is-open')).toBe(true);
    // 点击外部（非下拉区域）→ treedd root 委托关闭
    document.body.click();
    expect(dd.classList.contains('is-open')).toBe(false);
  });
});

describe('留存区分组标签（SESS-KEEP-1）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  const mkSession = (id: string, title: string) => ({
    sessionId: id,
    title,
    updatedAt: new Date().toISOString(),
  });

  it('分组过滤：会话记录只显示未归档条目，切留存区只显示已归档条目', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [mkSession('s1', '会话A'), mkSession('s2', '会话B')],
      archivedIds: ['s2'],
    });
    let titles = [...document.querySelectorAll('#historyMenu .session-history__item-title')];
    expect(titles.map((el) => el.textContent)).toEqual(['会话A']);
    (document.getElementById('historyTabArchived') as HTMLElement).click();
    titles = [...document.querySelectorAll('#historyMenu .session-history__item-title')];
    expect(titles.map((el) => el.textContent)).toEqual(['会话B']);
    expect(
      (document.getElementById('historyTabArchived') as HTMLElement).classList.contains(
        'is-active',
      ),
    ).toBe(true);
  });

  it('留存区计数徽标：有归档显示数量，切视图后计数由同一数据源驱动不变', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [mkSession('s1', '会话A')],
      archivedIds: ['s1'],
    });
    const count = document.getElementById('historyArchivedCount') as HTMLElement;
    expect(count.textContent).toContain('1');
    (document.getElementById('historyTabRecent') as HTMLElement).click();
    expect(count.textContent).toContain('1');
  });

  it('留存区空态显示专属文案（与「暂无历史会话」区分）', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [mkSession('s1', '会话A')],
      archivedIds: [],
    });
    (document.getElementById('historyTabArchived') as HTMLElement).click();
    expect(document.querySelector('#historyMenu .session-history__empty')?.textContent).toContain(
      'retained',
    );
  });

  it('会话记录视图 keepBtn：发送 archive_session，不触发条目加载、不触发删除', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [mkSession('s1', '会话A')],
      archivedIds: [],
    });
    (document.querySelector('.session-history__item-keep') as HTMLElement).click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'archive_session', sessionId: 's1' });
    expect(postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'switch_session' }),
    );
    expect(postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'delete_session' }),
    );
  });

  it('留存区视图 keepBtn：发送 restore_session（同一按钮按视图分型）', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [mkSession('s1', '会话A')],
      archivedIds: ['s1'],
    });
    (document.getElementById('historyTabArchived') as HTMLElement).click();
    (document.querySelector('.session-history__item-keep') as HTMLElement).click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'restore_session', sessionId: 's1' });
  });

  it('数据下发不重置视图：留存区操作后的列表刷新仍停在留存区', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [mkSession('s1', '会话A'), mkSession('s2', '会话B')],
      archivedIds: ['s2'],
    });
    (document.getElementById('historyTabArchived') as HTMLElement).click();
    // 模拟「移回一条」后宿主刷新下发（archivedIds 已空）
    dispatch({
      type: 'session_list_data',
      sessions: [mkSession('s1', '会话A'), mkSession('s2', '会话B')],
      archivedIds: [],
    });
    expect(
      (document.getElementById('historyTabArchived') as HTMLElement).classList.contains(
        'is-active',
      ),
    ).toBe(true);
    expect(document.querySelector('#historyMenu .session-history__empty')?.textContent).toContain(
      'retained',
    );
  });

  it('点历史按钮重置视图：新一轮浏览回到会话记录默认分组', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [mkSession('s1', '会话A')],
      archivedIds: [],
    });
    (document.getElementById('historyTabArchived') as HTMLElement).click();
    (document.getElementById('historyBtn') as HTMLElement).click();
    expect(
      (document.getElementById('historyTabRecent') as HTMLElement).classList.contains('is-active'),
    ).toBe(true);
  });

  it('硬约束：tab 按钮不得携带 .treedd__item（点击委托命中即收起浮层）', () => {
    mountChatView();
    const tabs = [...document.querySelectorAll('#historyTabs button')] as HTMLElement[];
    expect(tabs.length).toBe(3);
    for (const tab of tabs) {
      expect(tab.classList.contains('treedd__item')).toBe(false);
    }
  });
});

describe('会话元数据搜索（FD-3-A）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  const mkSession = (
    id: string,
    title: string,
    extra?: { keyTopics?: string[]; summary?: string },
  ) => ({
    sessionId: id,
    title,
    updatedAt: new Date().toISOString(),
    ...extra,
  });

  /** 模拟输入搜索词（input 事件驱动过滤） */
  const type = (q: string): void => {
    const box = document.getElementById('historySearch') as HTMLInputElement;
    box.value = q;
    box.dispatchEvent(new Event('input'));
  };

  const visibleTitles = (): (string | null)[] =>
    [...document.querySelectorAll('#historyMenu .session-history__item-title')].map(
      (el) => el.textContent,
    );

  it('按标题过滤：命中者可见，未命中者隐藏', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [mkSession('s1', '排序算法实现'), mkSession('s2', '翻译助手调试')],
      archivedIds: [],
    });
    type('排序');
    expect(visibleTitles()).toEqual(['排序算法实现']);
  });

  it('按摘要过滤：summary 命中即可见（标题不含该词）', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [
        mkSession('s1', '随便聊聊', { summary: '讨论了动态规划的边界条件' }),
        mkSession('s2', '翻译助手调试'),
      ],
      archivedIds: [],
    });
    type('动态规划');
    expect(visibleTitles()).toEqual(['随便聊聊']);
  });

  it('按主题过滤：keyTopics 任一命中即可见', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [
        mkSession('s1', '随便聊聊', { keyTopics: ['算法', '记忆子系统'] }),
        mkSession('s2', '翻译助手调试', { keyTopics: ['i18n'] }),
      ],
      archivedIds: [],
    });
    type('记忆');
    expect(visibleTitles()).toEqual(['随便聊聊']);
  });

  it('无匹配空态：区分「没有匹配」与「暂无历史会话」，且回显搜索词', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [mkSession('s1', '排序算法实现')],
      archivedIds: [],
    });
    type('不存在的词');
    const empty = document.querySelector('#historyMenu .session-history__empty');
    expect(empty?.textContent).toContain('No sessions matching');
    expect(empty?.textContent).toContain('不存在的词');
  });

  it('搜索作用于当前分组：留存区视图下搜索不显示会话记录侧的匹配项', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [
        mkSession('s1', '排序算法实现'),
        mkSession('s2', '留存的历史', { summary: '排序话题' }),
      ],
      archivedIds: ['s2'],
    });
    (document.getElementById('historyTabArchived') as HTMLElement).click();
    type('排序');
    expect(visibleTitles()).toEqual(['留存的历史']);
    (document.getElementById('historyTabRecent') as HTMLElement).click();
    expect(visibleTitles()).toEqual(['排序算法实现']);
  });

  it('硬约束：搜索框不得携带 .treedd__item（点击委托命中即收起浮层）', () => {
    mountChatView();
    const box = document.getElementById('historySearch') as HTMLElement;
    expect(box.classList.contains('treedd__item')).toBe(false);
  });

  it('打开浮层清空搜索词（新一轮浏览语义，与视图重置同批）', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [mkSession('s1', '排序算法实现')],
      archivedIds: [],
    });
    type('排序');
    (document.getElementById('historyBtn') as HTMLElement).click();
    expect((document.getElementById('historySearch') as HTMLInputElement).value).toBe('');
  });

  it('数据下发不清搜索词：归档/移回后的刷新仍保持过滤（连续操作场景）', () => {
    mountChatView();
    dispatch({
      type: 'session_list_data',
      sessions: [mkSession('s1', '排序算法实现'), mkSession('s2', '翻译助手调试')],
      archivedIds: [],
    });
    type('排序');
    dispatch({
      type: 'session_list_data',
      sessions: [mkSession('s1', '排序算法实现'), mkSession('s2', '翻译助手调试')],
      archivedIds: [],
    });
    expect((document.getElementById('historySearch') as HTMLInputElement).value).toBe('排序');
    expect(visibleTitles()).toEqual(['排序算法实现']);
  });
});

describe('任务项状态图标（真机反馈 2026-10-01：运行中无 active 图标 / 重放丢完成图标）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  const T0 = '2026-10-01T08:00:00.000Z';
  const planEvents = (): ProcessEvent[] => [
    {
      type: 'meta',
      seq: 3,
      ts: T0,
      payload: {
        role: '共鸣小说家',
        llm: 'mimo-v2.6-pro',
        contextWindow: 600000,
        maxTokens: 64000,
      },
    },
    {
      type: 'plan_item_boundary',
      seq: 55,
      ts: '2026-10-01T08:00:09.206Z',
      payload: { planItemId: 'p1', title: '任务一：读取素材' },
    },
    { type: 'narrate', seq: 60, ts: '2026-10-01T08:00:10.000Z', payload: { content: '开工' } },
    {
      type: 'plan_item_boundary',
      seq: 70,
      ts: '2026-10-01T08:01:00.000Z',
      payload: { planItemId: 'p2', title: '任务二：成文' },
    },
  ];

  it('问题2复现：重放含 plan_snapshot（全 done）的轮 → 任务项组显示完成绿勾', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'r-plan',
        user: { content: '建任务表干活', ts: T0 },
        assistantMessage: { content: '第 1 章正文成稿。', ts: '2026-10-01T08:09:00.500Z' },
        processEvents: [
          ...planEvents(),
          {
            type: 'plan_snapshot',
            seq: 90,
            ts: '2026-10-01T08:09:00.000Z',
            payload: {
              items: [
                { planItemId: 'p1', status: 'done' },
                { planItemId: 'p2', status: 'done' },
              ],
            },
          },
        ],
      }),
    );
    const grp = document.querySelector<HTMLElement>('.round-block__plan-item[data-plan-item="p1"]');
    expect(grp).toBeTruthy();
    expect(grp?.classList.contains('is-plan-done')).toBe(true);
    expect(grp?.querySelector('.round-block__plan-item-status')).toBeTruthy();
  });

  it('问题1复现：流式 plan_item_boundary 到达 → 该任务项组立即亮 active 靶心', () => {
    const {} = mountChatView();
    // 开轮（meta）→ 任务项边界（无任何 plan_snapshot / plan_update）
    dispatch({
      type: 'process_event',
      event: {
        type: 'meta',
        seq: 3,
        ts: T0,
        payload: {
          role: '共鸣小说家',
          llm: 'mimo-v2.6-pro',
          contextWindow: 600000,
          maxTokens: 64000,
        },
      } as ProcessEvent,
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'plan_item_boundary',
        seq: 55,
        ts: '2026-10-01T08:00:09.206Z',
        payload: { planItemId: 'p1', title: '任务一：读取素材' },
      } as ProcessEvent,
    });
    // 任务项组已渲染（运行时平铺形态），状态图标应同步亮起（active 靶心）
    const grp = document.querySelector<HTMLElement>('.round-block__plan-item[data-plan-item="p1"]');
    expect(grp).toBeTruthy();
    expect(grp?.classList.contains('is-plan-active')).toBe(true);
    expect(grp?.querySelector('.round-block__plan-item-status')).toBeTruthy();
  });

  it('调和回归：plan_update 宣告 done 后，后续内容事件到达不把绿勾抹回 active', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: {
        type: 'meta',
        seq: 3,
        ts: T0,
        payload: {
          role: '共鸣小说家',
          llm: 'mimo-v2.6-pro',
          contextWindow: 600000,
          maxTokens: 64000,
        },
      } as ProcessEvent,
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'plan_item_boundary',
        seq: 55,
        ts: '2026-10-01T08:00:09.206Z',
        payload: { planItemId: 'p1', title: '任务一：读取素材' },
      } as ProcessEvent,
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'plan_item_boundary',
        seq: 70,
        ts: '2026-10-01T08:01:00.000Z',
        payload: { planItemId: 'p2', title: '任务二：成文' },
      } as ProcessEvent,
    });
    // LLM 显式更新任务表：p1 done（权威表态，全量重建 livePlanStates）
    dispatch({
      type: 'plan_update',
      items: [
        { order: 0, id: 'p1', description: '任务一：读取素材', status: 'done', planItemLog: [] },
        { order: 1, id: 'p2', description: '任务二：成文', status: 'active', planItemLog: [] },
      ],
    });
    // 后续内容事件（narrate）到达 → renderProcessFlow 增量刷新：
    // 若尾部投影「从事件序推导 active」而非读 livePlanStates，p1 的绿勾会被抹掉
    dispatch({
      type: 'process_event',
      event: {
        type: 'narrate',
        seq: 80,
        ts: '2026-10-01T08:02:00.000Z',
        payload: { content: '继续' },
      } as ProcessEvent,
    });
    const p1 = document.querySelector<HTMLElement>('.round-block__plan-item[data-plan-item="p1"]');
    const p2 = document.querySelector<HTMLElement>('.round-block__plan-item[data-plan-item="p2"]');
    expect(p1?.classList.contains('is-plan-done')).toBe(true);
    expect(p2?.classList.contains('is-plan-active')).toBe(true);
  });

  it('中断轮（无 plan_snapshot）finalize → 最后 boundary 项保留 active 靶心，其余项诚实无图标', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: {
        type: 'meta',
        seq: 3,
        ts: T0,
        payload: { role: 'AI', llm: 'm' },
      } as ProcessEvent,
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'plan_item_boundary',
        seq: 55,
        ts: '2026-10-01T08:00:09.206Z',
        payload: { planItemId: 'p1', title: '任务一' },
      } as ProcessEvent,
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'narrate',
        seq: 60,
        ts: '2026-10-01T08:00:10.000Z',
        payload: { content: '开工' },
      } as ProcessEvent,
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'plan_item_boundary',
        seq: 70,
        ts: '2026-10-01T08:01:00.000Z',
        payload: { planItemId: 'p2', title: '任务二' },
      } as ProcessEvent,
    });
    dispatch({ type: 'chunk', content: '半截正文' });
    dispatch({
      type: 'process_event',
      event: {
        type: 'aborted',
        seq: 80,
        ts: '',
        payload: { reason: '用户停止', stopReason: 'user' },
      } as ProcessEvent,
    });
    dispatch({ type: 'interrupted', roundId: 'r-int' });
    // finalize 全量重渲（planItemStatesFromEvents 无快照分支）：最后 boundary = p2 active
    const p1 = document.querySelector<HTMLElement>('.round-block__plan-item[data-plan-item="p1"]');
    const p2 = document.querySelector<HTMLElement>('.round-block__plan-item[data-plan-item="p2"]');
    expect(p2?.classList.contains('is-plan-active')).toBe(true);
    // p1 未见完成宣告：无图标（不伪造 done、不误亮 active）
    expect(p1?.classList.contains('is-plan-done')).toBe(false);
    expect(p1?.classList.contains('is-plan-active')).toBe(false);
  });

  it('重放双保险：最后快照之后发生的 boundary → 该项覆盖为 active（快照终态不覆盖新开始项）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'r-plan-late',
        user: { content: '建任务表干活', ts: T0 },
        assistantMessage: { content: '正文成稿。', ts: '2026-10-01T08:10:00.500Z' },
        processEvents: [
          ...planEvents(),
          {
            type: 'plan_snapshot',
            seq: 90,
            ts: '2026-10-01T08:09:00.000Z',
            payload: {
              items: [
                { planItemId: 'p1', status: 'done' },
                { planItemId: 'p2', status: 'done' },
              ],
            },
          },
          {
            type: 'plan_item_boundary',
            seq: 95,
            ts: '2026-10-01T08:09:30.000Z',
            payload: { planItemId: 'p3', title: '任务三：收尾' },
          },
        ],
      }),
    );
    const p1 = document.querySelector<HTMLElement>('.round-block__plan-item[data-plan-item="p1"]');
    const p3 = document.querySelector<HTMLElement>('.round-block__plan-item[data-plan-item="p3"]');
    expect(p1?.classList.contains('is-plan-done')).toBe(true);
    expect(p3?.classList.contains('is-plan-active')).toBe(true);
  });
});

describe('chatView UI 自然生长三优化点（2026-08-15）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('interrupted（aborted 事件）→ round-block §已停止详情保留 + 停止行退役（底栏「用户中断」标签），半截正文掐断（2026-09-19 形态定案 · 收口修订 2026-10-13）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '半截回答' });
    dispatch({
      type: 'process_event',
      event: {
        type: 'aborted',
        seq: 2,
        ts: '',
        payload: { reason: 'User cancelled the conversation', stopReason: 'user' },
      },
    });
    dispatch({ type: 'interrupted', roundId: 'r1' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(rb).not.toBeNull();
    // 折叠块内 §已停止（详情完整，stopReasonLabel 映射友好文案）
    expect(rb.textContent).toContain('Stopped');
    expect(rb.textContent).toContain('User stopped the conversation');
    // 收尾即停止呼吸（is-running 收敛）
    expect(rb.classList.contains('is-running')).toBe(false);
    // 用户中断：停止行退役（2026-10-13 底栏标签收口），宿主载体如实定格；
    // 折叠块内 §已停止详情仍保留完整文案（详情记录层不受收口影响，上方已断言）
    expect(document.querySelector('.round-block__interrupted')).toBeNull();
    expect(document.querySelector<HTMLElement>('.msg.assistant')?.dataset.terminus).toBe(
      'user-interrupted',
    );
    // 半截正文掐断（丢弃运行中 step 的内容，与重放中断轮不显示正文同构）
    expect(document.querySelector('.msg.assistant .msg-body')).toBeNull();
  });

  it('P3：空状态标题/提示随激活角色包动态生成（切换角色不错位）', () => {
    mountChatView();
    const title = document.getElementById('emptyTitle') as HTMLElement;
    const hint = document.getElementById('emptyHint') as HTMLElement;
    // 未加载角色包：回退「AI」+ 默认引导
    expect(title.textContent).toBe('Chat with AI');
    // 角色包列表 + 激活角色 → 空状态随角色生长（标题用角色名、提示用定位描述）
    dispatch({
      type: 'chat_role_packs',
      packs: [
        { name: 'doc-review', displayName: '文档打磨', description: '打磨文档结构、表达与一致性' },
        { name: 'translator', displayName: '翻译助手', description: '中英互译与润色' },
      ],
      activeName: 'doc-review',
    });
    dispatch({ type: 'chat_role_pack', rolePack: '文档打磨' });
    expect(title.textContent).toBe('Chat with 文档打磨');
    expect(hint.textContent).toBe('打磨文档结构、表达与一致性');
    // 切换角色 → 文案同步更新
    dispatch({ type: 'chat_role_pack', rolePack: '翻译助手' });
    expect(title.textContent).toBe('Chat with 翻译助手');
    expect(hint.textContent).toBe('中英互译与润色');
  });

  it('MVP：空状态示例提问随 showcase 角色特化（白话方案设计师种子收敛引导，其余回退通用）', () => {
    mountChatView();
    const chipLabels = () =>
      Array.from(document.querySelectorAll('.suggestion-chip')).map((c) => c.textContent);
    // 未加载角色：回退通用打磨引导
    expect(chipLabels()).toEqual(['Review architecture', 'Trim wording', 'Align implementation']);
    // 非 showcase 角色（文档打磨）：仍回退通用引导
    dispatch({ type: 'chat_role_pack', rolePack: '文档打磨' });
    expect(chipLabels()).toEqual(['Review architecture', 'Trim wording', 'Align implementation']);
    // showcase 角色（白话方案设计师）：渲染专属"种子收敛"引导，一键体验 memora 设计魅力
    dispatch({ type: 'chat_role_pack', rolePack: '白话方案设计师' });
    expect(chipLabels()).toEqual([
      'Design a knowledge base',
      'Design a memory system',
      'Find the minimal unit',
    ]);
  });
});

describe('chatView 流式光标 + Markdown 渲染（吸收养分，2026-08-16）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('流式期间 body 带回答态光标 + 增量渲染 Markdown，done 后落终态', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '**加粗** 与 `code`' });
    const body = document.querySelector('.msg.assistant .msg-body') as HTMLElement;
    // 流式进行中：默认回答态 data-status（CSS ::after 呼吸光标）+ 首个 chunk 立即渲染 markdown
    // （对齐 TraeWork 实时格式化，不显示 ** ` 原始记号）
    expect(body.dataset.status).toBe('answering');
    expect(body.textContent?.trim()).toBe('加粗 与 code');
    expect(body.querySelector('strong')).not.toBeNull();

    // done → 终态定格「已完成」，Markdown 保持渲染（加粗/行内代码成元素）
    dispatch({ type: 'done' });
    expect(body.dataset.terminus).toBe('completed');
    expect(body.querySelector('strong')).not.toBeNull();
    expect(body.querySelector('code')).not.toBeNull();
  });

  it('代码块增强：语言标签 + 复制按钮（吸收养分：对齐 TraeWork 一键复制）', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '```ts\nconst x = 1;\n```' });
    dispatch({ type: 'done' });
    // 流式收敛后代码块被包装为 .code-block（语言标签 + 复制按钮）
    const block = document.querySelector('.msg.assistant .code-block') as HTMLElement;
    expect(block).not.toBeNull();
    const lang = block.querySelector('.code-block__lang') as HTMLElement;
    expect(lang.textContent).toBe('ts');
    const copyBtn = block.querySelector('.code-block__copy') as HTMLButtonElement;
    expect(copyBtn).not.toBeNull();
    expect(copyBtn.textContent).toBe('Copy');
    // 复制按钮承载的是代码文本（供点击复制）
    expect(block.querySelector('code')?.textContent).toContain('const x = 1');
  });

  it('一键到底按钮：上滚离开底部显示，点击回到底部后隐藏（吸底优化）', () => {
    mountChatView();
    const btn = document.getElementById('scrollToBottomBtn') as HTMLButtonElement;
    const messages = document.getElementById('messages') as HTMLElement;
    // 默认吸底：按钮隐藏
    expect(btn.hidden).toBe(true);
    // 模拟上滚（scrollHeight > clientHeight + scrollTop + 阈值）→ 离开底部 → 按钮浮现
    Object.defineProperty(messages, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(messages, 'clientHeight', { value: 100, configurable: true });
    messages.scrollTop = 100;
    messages.dispatchEvent(new Event('scroll'));
    expect(btn.hidden).toBe(false);
    // 点击一键到底 → 回到最新位置 + 按钮隐藏
    btn.click();
    expect(messages.scrollTop).toBe(1000);
    expect(btn.hidden).toBe(true);
  });

  it('一键到底按钮锚点守卫：按钮必须锚 #inputBar（滚动容器内 absolute 必随内容滚走，真机反馈 2026-10-01）', () => {
    mountChatView();
    const btn = document.getElementById('scrollToBottomBtn') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    const inputBar = document.getElementById('inputBar') as HTMLElement;
    const messages = document.getElementById('messages') as HTMLElement;
    // 必须挂在 #inputBar（position:relative，非滚动容器）内：bottom: calc(100% + sp-4)
    // 锚其顶边 = 恒钉消息区可视框右下角，不随消息滚动
    expect(inputBar.contains(btn)).toBe(true);
    // 🔴 严禁挪回 #messages：#messages 是 overflow-y:auto 滚动容器，absolute 子元素
    // 参与滚动（「和会话记录一起滚走」根因；同 #planBar 注释警告过的错）
    expect(messages.contains(btn)).toBe(false);
  });

  // ─── 运行时吸底（RAF-1：定稿收尾补吸底 + 视图复位即吸底复位）───
  /** 放行一帧 rAF：scrollToBottom / forceScrollToBottom 均经 requestAnimationFrame 落地 */
  function flushRaf(): Promise<void> {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }

  /** 把消息区撑成可滚动且已吸底的形态（jsdom 无布局，三项几何值须显式喂入） */
  function makeScrollableAtBottom(scrollHeight: number, clientHeight = 200): HTMLElement {
    const messages = document.getElementById('messages') as HTMLElement;
    Object.defineProperty(messages, 'scrollHeight', { value: scrollHeight, configurable: true });
    Object.defineProperty(messages, 'clientHeight', { value: clientHeight, configurable: true });
    return messages;
  }

  it('定稿收尾补吸底：代码块增强增高后视野对齐最新内容', async () => {
    mountChatView();
    const messages = makeScrollableAtBottom(800);
    messages.scrollTop = 600; // 800 - 200 = 600 ⇒ 吸底
    dispatch({ type: 'chunk', content: '```ts\nconst x = 1;\n```' });
    await flushRaf(); // 先让 chunk 自身那次吸底落地（否则它会掩盖定稿收尾的补滚动）
    expect(messages.scrollTop).toBe(800);
    // 终渲染 + 代码块增强（每个 <pre> 补一行 header）使内容增高——增高只发生在定稿时
    Object.defineProperty(messages, 'scrollHeight', { value: 900, configurable: true });
    dispatch({ type: 'done' });
    await flushRaf();
    expect(messages.scrollTop).toBe(900);
  });

  it('定稿收尾不拽走：用户上滚阅读历史时不强制吸底', async () => {
    mountChatView();
    const messages = makeScrollableAtBottom(1000);
    messages.scrollTop = 100; // 距底 700 > 阈值 ⇒ 非吸底
    messages.dispatchEvent(new Event('scroll'));
    dispatch({ type: 'chunk', content: '```ts\nconst x = 1;\n```' });
    Object.defineProperty(messages, 'scrollHeight', { value: 1100, configurable: true });
    dispatch({ type: 'done' });
    await flushRaf();
    expect(messages.scrollTop).toBe(100);
  });

  it('一键到底即恢复吸底：点击后新内容继续自动跟随', async () => {
    mountChatView();
    const messages = makeScrollableAtBottom(1000);
    messages.scrollTop = 100;
    messages.dispatchEvent(new Event('scroll')); // 上滚阅读 → 标记非吸底
    const btn = document.getElementById('scrollToBottomBtn') as HTMLButtonElement;
    expect(btn.hidden).toBe(false);
    btn.click();
    expect(messages.scrollTop).toBe(1000);
    expect(btn.hidden).toBe(true);
    // 恢复吸底：此后新内容继续自动跟随。标记由点击处理器显式重算，不依赖浏览器
    // 因 scrollTop 变化而派发 scroll 事件（jsdom 不派发，守卫须锁住显式调用点）
    Object.defineProperty(messages, 'scrollHeight', { value: 1100, configurable: true });
    dispatch({ type: 'chunk', content: 'hello' });
    await flushRaf();
    expect(messages.scrollTop).toBe(1100);
  });

  it('视图复位即吸底复位：上滚后清空，新会话首条消息仍自动吸底', async () => {
    mountChatView();
    const messages = makeScrollableAtBottom(1000);
    messages.scrollTop = 0; // 停在顶部：清空时高度塌缩不改变 scrollTop ⇒ 无 scroll 事件纠正
    messages.dispatchEvent(new Event('scroll'));
    dispatch({ type: 'clear_ok' });
    await flushRaf();
    // 复位后新会话重新开始：内容增高即跟随到底部
    Object.defineProperty(messages, 'scrollHeight', { value: 900, configurable: true });
    dispatch({ type: 'chunk', content: 'hello' });
    await flushRaf();
    expect(messages.scrollTop).toBe(900);
  });

  // ─── 长输入气泡折叠（USER-CLAMP-1）───
  it('短输入气泡不动：未溢出时不截断也不留按钮', () => {
    mountChatView();
    dispatch({ type: 'user', text: '短问题', ts: '2026-10-02T10:00:00.000Z' });
    const body = document.querySelector('.msg.user .msg-body') as HTMLElement;
    expect(body).toBeTruthy();
    expect(body.classList.contains('is-clamped')).toBe(false);
    expect(document.querySelector('.msg-user-more')).toBeNull();
  });

  it('长输入气泡折叠：溢出才截断并插「展开全文」，点击可展开与收起', () => {
    mountChatView();
    // jsdom 无布局：给 .msg-body 打桩几何值（内容 400 > 可视 160 = 溢出），用完立即还原
    const proto = HTMLElement.prototype;
    const geo = (v: number): PropertyDescriptor => ({
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains('msg-body') ? v : 0;
      },
    });
    const origSH = Object.getOwnPropertyDescriptor(proto, 'scrollHeight');
    const origCH = Object.getOwnPropertyDescriptor(proto, 'clientHeight');
    Object.defineProperty(proto, 'scrollHeight', geo(400));
    Object.defineProperty(proto, 'clientHeight', geo(160));
    try {
      dispatch({ type: 'user', text: 'x'.repeat(2000), ts: '2026-10-02T10:00:00.000Z' });
    } finally {
      if (origSH) Object.defineProperty(proto, 'scrollHeight', origSH);
      else Reflect.deleteProperty(proto, 'scrollHeight');
      if (origCH) Object.defineProperty(proto, 'clientHeight', origCH);
      else Reflect.deleteProperty(proto, 'clientHeight');
    }
    const body = document.querySelector('.msg.user .msg-body') as HTMLElement;
    expect(body.classList.contains('is-clamped')).toBe(true);
    const more = document.querySelector('.msg-user-more') as HTMLButtonElement;
    expect(more).toBeTruthy();
    expect(more.textContent).toBe('Show full text');
    // 点击 → 展开（撤掉截断），文案切「收起」
    more.click();
    expect(body.classList.contains('is-clamped')).toBe(false);
    expect(more.textContent).toBe('Collapse');
    // 再点 → 收回折叠态
    more.click();
    expect(body.classList.contains('is-clamped')).toBe(true);
    expect(more.textContent).toBe('Show full text');
  });

  // ─── StatusDock：底部状态条收纳器（优先级裁决 / error 豁免 / 收纳形态行为锁）───
  describe('StatusDock 底部状态条收纳（真机反馈 2026-10-01：形态太多）', () => {
    beforeEach(() => {
      document.body.innerHTML = '';
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    const fcBar = (): HTMLElement => document.querySelector('.file-changes-bar') as HTMLElement;
    const pqBar = (): HTMLElement => document.querySelector('.pending-queue-bar') as HTMLElement;
    const actBar = (): HTMLElement => document.getElementById('activityBar') as HTMLElement;
    const chip = (): HTMLButtonElement =>
      document.querySelector('.status-dock__chip') as HTMLButtonElement;
    const panel = (): HTMLElement => document.querySelector('.status-dock__panel') as HTMLElement;
    const controls = (): HTMLElement => document.getElementById('dockControls') as HTMLElement;

    it('优先级裁决：文件改动 + 待发送同活 → 文件改动主位，待发送收进控件段（变异：去掉 priority 排序必红）', () => {
      mountChatView();
      dispatch({ type: 'file_changes', files: ['a.md'] });
      dispatch({ type: 'turn_update', state: { phase: 'running' }, pendingQueue: ['补充一'] });
      // 主位 = fileChanges（priority 3 > 2）：可见、在抽屉体外
      expect(fcBar().hidden).toBe(false);
      expect(panel()?.contains(fcBar())).toBe(false);
      // 次位 = pendingQueue：单实例移入抽屉体控件段（直接父 = #dockControls）
      expect(controls().contains(pqBar())).toBe(true);
      expect(pqBar().parentElement).toBe(controls());
      expect(pqBar().hidden).toBe(true); // 抽屉收起态内容隐藏
      // chip = +1
      expect(chip()?.textContent).toBe('+1');
      expect(chip().getAttribute('aria-expanded')).toBe('false');
    });

    it('error 豁免：错误 + 文件改动同活 → activityBar 恒主位（抽屉体外），文件改动降入控件段（变异：去掉 fixed 豁免必红）', () => {
      mountChatView();
      dispatch({ type: 'file_changes', files: ['a.md'] });
      dispatch({ type: 'notice', level: 'error', message: '出错了' });
      // error 恒主位：不在抽屉体内、可见
      expect(panel()?.contains(actBar())).toBe(false);
      expect(actBar().hidden).toBe(false);
      expect(actBar().textContent).toContain('出错了');
      // fileChanges 降为被收纳（进控件段；panel.contains 经 #dockControls 成立）
      expect(controls().contains(fcBar())).toBe(true);
      expect(chip()?.textContent).toBe('+1');
    });

    it('抽屉交互：点击 +N 展开（被收纳条可见、动作按钮可达），再点收起', () => {
      mountChatView();
      dispatch({ type: 'file_changes', files: ['a.md'] });
      dispatch({ type: 'turn_update', state: { phase: 'running' }, pendingQueue: ['补充一'] });
      chip().click();
      expect(chip().getAttribute('aria-expanded')).toBe('true');
      expect(panel().hidden).toBe(false);
      expect(pqBar().hidden).toBe(false);
      // 控件段内动作按钮直达：待发送清空按钮存在且可点击
      const clearBtn = pqBar().querySelector('.pending-queue-bar__clear') as HTMLButtonElement;
      expect(clearBtn).toBeTruthy();
      expect(clearBtn.disabled).toBe(false);
      // 再点收起
      chip().click();
      expect(panel().hidden).toBe(true);
      expect(chip().getAttribute('aria-expanded')).toBe('false');
    });

    it('单条空态：单条活跃入口隐藏；条撤销后主位顺延、全部清空时入口/抽屉体隐藏（C1：节点静态常驻，只切 hidden）', () => {
      mountChatView();
      // 单条：无收纳、无历史 ⇒ 入口不可达（节点仍在骨架中，仅 hidden）
      dispatch({ type: 'file_changes', files: ['a.md'] });
      expect(chip().hidden).toBe(true);
      expect(panel().hidden).toBe(true);
      // fileChanges 撤销 → pendingQueue 顺延为主位
      dispatch({ type: 'turn_update', state: { phase: 'running' }, pendingQueue: ['补充一'] });
      dispatch({ type: 'file_changes', files: [] });
      expect(fcBar().hidden).toBe(true);
      expect(pqBar().hidden).toBe(false);
      expect(chip().hidden).toBe(true); // 只剩一条 → 入口不可达
      // 全部清空 → 入口/抽屉体隐藏（无活动历史，本用例不触发 notice）
      dispatch({ type: 'turn_update', state: { phase: 'running' }, pendingQueue: [] });
      expect(chip().hidden).toBe(true);
      expect(panel().hidden).toBe(true);
      expect(pqBar().hidden).toBe(true);
    });
  });

  // ─── 后台任务条（CMD-1 阶段 2 · 方案-后台任务可见性与kill入口-20261004.md §2.3/§4）───
  // 缺口原状：后台命令「运行态零可见 + 用户无 kill 入口」（只有模型能砍）。
  // 本组钉死三件事：① 无任务零占用；② 运行态可见且带终止按钮；③ 终止只回宿主、webview 不自杀进程。
  describe('后台任务条（运行态可见 + 用户侧 kill 入口）', () => {
    beforeEach(() => {
      document.body.innerHTML = '';
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    const bgBar = (): HTMLElement => document.querySelector('.background-tasks-bar') as HTMLElement;
    const rows = (): HTMLElement[] =>
      [...document.querySelectorAll('.background-tasks-bar__item')] as HTMLElement[];

    /** statusLabel 由宿主下发（词表宿主自持：SSOT-OWNERSHIP-1），webview 不自建副本 */
    function bgTask(over: Partial<BackgroundTaskView> = {}): BackgroundTaskView {
      return {
        taskId: 'bg-1',
        command: 'npm run build',
        status: 'running',
        statusLabel: '运行中',
        ...over,
      };
    }

    it('无任务时零占用（空快照 → 条不创建，不制造常驻噪音）', () => {
      mountChatView();
      dispatch({ type: 'background_tasks', items: [] });
      expect(bgBar()).toBeNull();
    });

    it('running 任务 → 条可见，行 = 命令原文 + 状态标签 + 终止按钮', () => {
      mountChatView();
      dispatch({ type: 'background_tasks', items: [bgTask()] });
      expect(bgBar()).toBeTruthy();
      expect(bgBar().hidden).toBe(false);
      expect(rows()).toHaveLength(1);
      expect(rows()[0]?.querySelector('.background-tasks-bar__text')?.textContent).toBe(
        'npm run build',
      );
      // 状态文案直接消费下发的 statusLabel（改内核词表即改 UI，无第二套）
      expect(rows()[0]?.querySelector('.background-tasks-bar__status')?.textContent).toBe('运行中');
      expect(rows()[0]?.querySelector('.background-tasks-bar__kill')).toBeTruthy();
    });

    it('终态行无「终止」按钮（已结束再点即无反应 —— 僵尸交互不留），改为 `×` 收起', () => {
      mountChatView();
      dispatch({
        type: 'background_tasks',
        items: [bgTask({ status: 'completed', statusLabel: '已完成' })],
      });
      expect(rows()).toHaveLength(1);
      expect(rows()[0]?.querySelector('.background-tasks-bar__kill')).toBeNull();
      // 终态行给 `×`：关掉的是「眼睛」不是「东西」（reason:'dismiss'，宿主只收起视图）
      expect(rows()[0]?.querySelector('.background-tasks-bar__dismiss')).toBeTruthy();
    });

    it('`×` 只收视图不终止进程（载荷带 reason=dismiss，与「终止」区分）', () => {
      const { postMessage } = mountChatView();
      dispatch({
        type: 'background_tasks',
        items: [bgTask({ taskId: 'bg-3', status: 'completed', statusLabel: '已完成' })],
      });
      const dismiss = rows()[0]?.querySelector(
        '.background-tasks-bar__dismiss',
      ) as HTMLButtonElement;
      postMessage.mockClear();
      dismiss.click();
      expect(postMessage).toHaveBeenCalledWith({
        type: 'background_kill',
        taskId: 'bg-3',
        reason: 'dismiss',
      });
      // 反向守卫：running 行的「终止」**不带** reason（缺省即 terminate，兼容旧 webview）
      dispatch({
        type: 'background_tasks',
        items: [bgTask({ taskId: 'bg-4', status: 'running', statusLabel: '运行中' })],
      });
      const kill = document.querySelector('.background-tasks-bar__kill') as HTMLButtonElement;
      postMessage.mockClear();
      kill.click();
      expect(postMessage).toHaveBeenCalledWith({ type: 'background_kill', taskId: 'bg-4' });
    });

    it('running 行刻意不给 `×`（进程在跑必须始终可见 —— 本缺口最初的样子）', () => {
      mountChatView();
      dispatch({ type: 'background_tasks', items: [bgTask()] });
      expect(rows()[0]?.querySelector('.background-tasks-bar__dismiss')).toBeNull();
      expect(rows()[0]?.querySelector('.background-tasks-bar__kill')).toBeTruthy();
    });

    it('点「终止」只回宿主（执行只能落 host），载荷带 taskId', () => {
      const { postMessage } = mountChatView();
      dispatch({ type: 'background_tasks', items: [bgTask({ taskId: 'bg-9' })] });
      const killBtn = rows()[0]?.querySelector('.background-tasks-bar__kill') as HTMLButtonElement;
      postMessage.mockClear();
      killBtn.click();
      expect(postMessage).toHaveBeenCalledWith({ type: 'background_kill', taskId: 'bg-9' });
    });

    it('命令原文过长截断，title 保留全文（不解析、不改写命令）', () => {
      mountChatView();
      const long = 'x'.repeat(200);
      dispatch({ type: 'background_tasks', items: [bgTask({ command: long })] });
      const text = rows()[0]?.querySelector('.background-tasks-bar__text') as HTMLElement;
      expect(text.textContent).toBe(`${'x'.repeat(100)}…`);
      expect(text.title).toBe(long);
    });

    it('状态色：running/completed/timedOut/killed 映射到 is-running/is-completed/is-ended（文案仍用下发 statusLabel）', () => {
      mountChatView();
      const statusClass = () =>
        (rows()[0]?.querySelector('.background-tasks-bar__status') as HTMLElement).className;
      const label = () =>
        (rows()[0]?.querySelector('.background-tasks-bar__status') as HTMLElement).textContent;
      dispatch({
        type: 'background_tasks',
        items: [bgTask({ status: 'running', statusLabel: '运行中' })],
      });
      expect(statusClass()).toContain('is-running');
      expect(label()).toBe('运行中');
      dispatch({
        type: 'background_tasks',
        items: [bgTask({ status: 'completed', statusLabel: '已完成' })],
      });
      expect(statusClass()).toContain('is-completed');
      dispatch({
        type: 'background_tasks',
        items: [bgTask({ status: 'timedOut', statusLabel: '超时' })],
      });
      expect(statusClass()).toContain('is-ended');
      dispatch({
        type: 'background_tasks',
        items: [bgTask({ status: 'killed', statusLabel: '已终止' })],
      });
      expect(statusClass()).toContain('is-ended');
    });

    it('优先级垫底：不顶掉 activity 主状态条，后台条收进抽屉控件段（chip = +1）', () => {
      mountChatView();
      dispatch({ type: 'notice', level: 'info', message: '正在思考' });
      dispatch({ type: 'background_tasks', items: [bgTask()] });
      const actBar = document.getElementById('activityBar') as HTMLElement;
      const chip = document.querySelector('.status-dock__chip') as HTMLButtonElement;
      const panel = document.querySelector('.status-dock__panel') as HTMLElement;
      const controls = document.getElementById('dockControls') as HTMLElement;
      expect(actBar.hidden).toBe(false);
      expect(panel.contains(actBar)).toBe(false); // activity 恒主位
      expect(controls.contains(bgBar())).toBe(true); // 后台条被收进控件段
      expect(bgBar().parentElement).toBe(controls);
      expect(chip.textContent).toBe('+1');
    });
  });

  it('流式结束后复制按钮使用完整原始文本（dataset.rawText 修复复制只复制首 chunk）', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '第一段 ' });
    dispatch({ type: 'chunk', content: '第二段' });
    // done 携带 roundId → 建容器 + 底栏（复制按钮的唯一落点）
    dispatch({ type: 'done', roundId: 'r-copy' });
    const assistant = document.querySelector('.msg.assistant') as HTMLElement;
    // 完整原始文本存在消息 dataset（容器「复制整链」据此读完整 Markdown 源）
    expect(assistant.dataset.rawText).toBe('第一段 第二段');
    // 复制按钮存在（容器底栏，主动可见）
    expect(document.querySelector('.round-group__footer .msg-copy-icon')).not.toBeNull();
  });

  it('interrupted 同样 finalize：渲染 Markdown + 清光标态 + 代码块增强', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '- 列表项一' });
    const body = document.querySelector('.msg.assistant .msg-body') as HTMLElement;
    expect(body.dataset.status).toBe('answering');
    // 打断 → 渲染已累积的半截内容为 Markdown（列表成 <li>），正文块移除（中断态由停止行承担）
    dispatch({ type: 'interrupted' });
    expect(body.isConnected).toBe(false);
  });

  it('Markdown 渲染不注入 LLM 恶意脚本（DOMPurify 消毒）', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '<img src=x onerror=alert(1)> 安全文本' });
    dispatch({ type: 'done' });
    // 消毒后 onerror 脚本被剥离（marked 透传原始 HTML，DOMPurify 负责剥离恶意属性），
    // 仅保留无害文本/元素
    const body = document.querySelector('.msg.assistant .msg-body') as HTMLElement;
    expect(body.querySelector('img[onerror]')).toBeNull();
    expect(body.textContent).toContain('安全文本');
  });

  it('历史回放的一次性 assistant 消息直接渲染 Markdown（无流式光标态，complete 轮落终态）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-md',
        assistantMessage: { content: '## 标题\n\n正文', ts: '2026-08-14T09:00:30.000Z' },
        status: 'complete',
      }),
    );
    const body = document.querySelector('.msg.assistant .msg-body') as HTMLElement;
    // 历史重放非流式：直接渲染 Markdown（标题成 <h2>），complete 轮终态定格「已完成」
    expect(body.querySelector('h2')).not.toBeNull();
    expect(body.dataset.terminus).toBe('completed');
  });
});

describe('chatView 对话闭环操作（复制/删除，2026-08-16）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('用户消息底部有复制按钮（复制用户原始输入）', () => {
    mountChatView();
    dispatch({ type: 'user', text: '你好，帮我打磨文档', ts: '2026-08-14T09:00:00.000Z' });
    const copyBtn = document.querySelector('.msg-user-actions .msg-copy-icon') as HTMLButtonElement;
    expect(copyBtn).not.toBeNull();
    expect(copyBtn.getAttribute('aria-label')).toBe('Copy message');
  });

  it('AI 消息底部有复制 + 删除按钮（删除问答闭环入口）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-del',
        assistantMessage: { content: '回答', ts: '2026-08-14T09:00:30.000Z' },
        status: 'complete',
      }),
    );
    // 操作行已收口容器底栏（ACTIONS-SSOT-1：段级 .msg-footer 退役）
    const footer = document.querySelector('.round-group__footer') as HTMLElement;
    expect(footer.querySelector('.msg-copy-icon')).not.toBeNull();
    const del = footer.querySelector('.msg-delete-icon') as HTMLButtonElement;
    expect(del).not.toBeNull();
    // 有 timestamp 锚点时删除按钮可用
    expect(del.disabled).toBe(false);
  });

  it('流式回答 done 携带 roundId → 容器底栏分叉按钮启用（任意 LLM 回答可分叉）', () => {
    const { postMessage } = mountChatView();
    // 流式期间：chunk 未带 roundId → 骨架未入容器，操作行不存在（唯一操作面 = 容器底栏）
    dispatch({ type: 'chunk', content: '第一段' });
    expect(document.querySelector('.round-group__footer')).toBeNull();
    // 本轮闭环结束：host done 携带 roundId → 建容器底栏并回填锚点
    dispatch({ type: 'done', roundId: 'round-42' });
    // done 消息后宿主紧跟 status:done 释放 sessionControlsLocked，
    // 分叉可用 = !locked && roundId 非空，锁未释放时恒为 true
    dispatch({ type: 'status', state: 'done' });
    const group = document.querySelector('.round-group') as HTMLElement;
    expect(group.dataset.roundId).toBe('round-42');
    const forkBtn = group.querySelector('.msg-fork-icon') as HTMLButtonElement;
    expect(forkBtn.disabled).toBe(false);
    // 点击 → 携带该 roundId 发 fork_session（从本轮位置分叉新会话）
    forkBtn.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'fork_session', roundId: 'round-42' });
  });

  it('interrupted 携带 roundId → 打断产生的部分回答也可分叉', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '半截回答' });
    dispatch({ type: 'interrupted', roundId: 'round-7' });
    // interrupted 后宿主同样发 status:done 释放锁
    dispatch({ type: 'status', state: 'done' });
    const group = document.querySelector('.round-group') as HTMLElement;
    expect(group.dataset.roundId).toBe('round-7');
    const forkBtn = group.querySelector('.msg-fork-icon') as HTMLButtonElement;
    expect(forkBtn.disabled).toBe(false);
  });

  it('AI 消息删除按钮：携带该轮 roundId 发送 delete_turn（host 确认后截断）', () => {
    const { postMessage } = mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-del-ts',
        assistantMessage: { content: '回答', ts: '2026-08-14T09:00:30.000Z' },
        status: 'complete',
      }),
    );
    const del = document.querySelector(
      '.round-group__footer .msg-delete-icon',
    ) as HTMLButtonElement;
    del.click();
    // 点删除 → 发 delete_turn（锚 = 容器 dataset.roundId，不是时间戳）
    expect(postMessage).toHaveBeenCalledWith({
      type: 'delete_turn',
      roundId: 'round-del-ts',
    });
  });

  it('有 roundId 无起点 ts 时删除仍可用（时间只喂显示，不是锚）', () => {
    const { postMessage } = mountChatView();
    // 流式 chunk 带 roundId 但全程无 ts：容器先建成 pending 态
    dispatch({ type: 'chunk', content: '半截', roundId: 'round-no-ts' });
    dispatch({ type: 'done', roundId: 'round-no-ts' });
    dispatch({ type: 'status', state: 'done' }); // 释放会话结构锁
    const del = document.querySelector(
      '.round-group__footer .msg-delete-icon',
    ) as HTMLButtonElement;
    expect(del.disabled).toBe(false);
    del.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'delete_turn', roundId: 'round-no-ts' });
  });

  it('容器底栏重新生成：点击发 input regenerate（锚 = 轮身份 roundId）', () => {
    const { postMessage } = mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-regen',
        user: { content: '原始提问', ts: '2026-08-14T09:00:00.000Z' },
        assistantMessage: { content: '回答', ts: '2026-08-14T09:00:30.000Z' },
        status: 'complete',
      }),
    );
    const btn = document.querySelector('.msg-regenerate-icon') as HTMLButtonElement;
    expect(btn).not.toBeNull();
    expect(btn.disabled).toBe(false);
    btn.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'regenerate',
      roundId: 'round-regen',
    });
  });

  it('流式回答期间容器底栏隐藏，done 后才展示（按钮 + 时间戳）', () => {
    mountChatView();
    // 首个 chunk 带 roundId → 建容器底栏，pending（隐藏）态
    dispatch({ type: 'chunk', content: '第一段', roundId: 'r1' });
    const footer = document.querySelector('.round-group__footer') as HTMLElement;
    expect(footer).not.toBeNull();
    expect(footer.classList.contains('is-pending')).toBe(true);
    // 流式持续：仍隐藏
    dispatch({ type: 'chunk', content: '第二段', roundId: 'r1' });
    expect(footer.classList.contains('is-pending')).toBe(true);
    // 回答完毕：展示底栏
    dispatch({ type: 'done', roundId: 'r1' });
    expect(footer.classList.contains('is-pending')).toBe(false);
  });

  it('meta 骨架期间无操作行（骨架未入容器），interrupted 建栏后展示', () => {
    mountChatView();
    // meta 到达 → 骨架建立；此时尚未归位容器 ⇒ 无容器底栏（段级操作行已退役）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    expect(document.querySelector('.round-group')).toBeNull();
    // 打断：settleRoundFooter 建容器 + 底栏并直接展示
    dispatch({ type: 'interrupted', roundId: 'r2' });
    const footer = document.querySelector('.round-group__footer') as HTMLElement;
    expect(footer).not.toBeNull();
    expect(footer.classList.contains('is-pending')).toBe(false);
  });

  it('历史回放的一次性 assistant 消息容器底栏直接展示（已完成消息）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-footer',
        assistantMessage: { content: '回答', ts: '2026-08-14T09:00:30.000Z' },
        status: 'complete',
      }),
    );
    const footer = document.querySelector('.round-group__footer') as HTMLElement;
    expect(footer).not.toBeNull();
    expect(footer.classList.contains('is-pending')).toBe(false);
  });
});

// 删后注记（2026-10-18 · 5.0.0）：原 `chatView Follow-up 建议（T2）` describe 内 5 条用例
// （suggestions 渲染 / chip 点击 / 多轮幂等 / clear_ok 清除 / 空 items）随内核治理链整链退役
// （GOVERNANCE-SRC-1）一并删除——协议侧已无 'suggestions' 分支，留着就是测一个不存在的通道。
// 本 describe 现只剩「预填输入框」两条用例，故改名。
describe('chatView 预填输入框（角色 handoff 上下文传递）', () => {
  it('prefill_input 写入输入框并聚焦（角色 handoff 上下文传递，不自动发送）', () => {
    mountChatView();
    dispatch({ type: 'prefill_input', text: '继续以「技术文档工程师」的视角处理以上任务' });
    const input = document.getElementById('input') as HTMLTextAreaElement;
    expect(input.value).toBe('继续以「技术文档工程师」的视角处理以上任务');
    expect(document.activeElement).toBe(input);
  });

  it('prefill_input 在生成中（thinking+有输入）同步按钮语义 → 标题=发送补充（方案 §3.2b-1）', () => {
    mountChatView();
    dispatchTurn({ phase: 'running' });
    const send = document.getElementById('send') as HTMLButtonElement;
    const input = document.getElementById('input') as HTMLTextAreaElement;
    // running+空输入：发送键默认「停止生成」
    expect(send.title).toBe('Stop generating');
    // 生成中预填文本 → 必须同步语义（标题随相位+输入重算），否则窗口期文案过期（血训同型）
    dispatch({ type: 'prefill_input', text: '补充：先核对术语表' });
    expect(input.value).toBe('补充：先核对术语表');
    expect(send.title).toBe('Send follow-up (queued until step boundary)');
  });
});

describe('chatView 安全审计指标（G6，2026-08-23）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('metrics 带 securityAudit → 可观测区渲染安全审计行（basename 路径）', () => {
    mountChatView();
    dispatch({
      type: 'metrics',
      fingerprints: {},
      metrics: { llmCallCount: 3, toolFailureCount: 1, truncationCount: 0 },
      securityAudit: {
        total: 4,
        denied: 1,
        recent: [
          { type: 'path-allow', path: 'foo.ts' },
          { type: 'path-deny', path: 'out.js', reason: '路径越界，不在白名单内' },
        ],
      },
    });
    const metricsEl = document.getElementById('activityMetrics') as HTMLElement;
    expect(metricsEl.textContent).toContain('Security audit: 4 events · 1 denied');
    expect(metricsEl.textContent).toContain('path-allow foo.ts');
    // 拒绝原因须透出（仅显示 type+path 会丢弃 reason）
    expect(metricsEl.textContent).toContain('path-deny out.js (路径越界，不在白名单内)');
  });

  it('metrics 无 securityAudit → 不显示安全审计行', () => {
    mountChatView();
    dispatch({
      type: 'metrics',
      fingerprints: {},
      metrics: { llmCallCount: 1, toolFailureCount: 0, truncationCount: 0 },
    });
    const metricsEl = document.getElementById('activityMetrics') as HTMLElement;
    expect(metricsEl.textContent).not.toContain('Security audit:');
  });
});

describe('chatView 任务看板（H4 任务驱动多步闭环，2026-08-23 → 2026-09-17 合并单轨 PLAN-UI-1）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('plan_update ≥3 个任务项 → 常驻条渲染（N/M + 当前任务项 + 浮层全量任务项列表）', () => {
    mountChatView();
    dispatch({
      type: 'plan_update',
      items: [
        { id: 's1', description: '收集需求', status: 'done', order: 0, planItemLog: [] },
        { id: 's2', description: '设计方案', status: 'active', order: 1, planItemLog: [] },
        { id: 's3', description: '编写文档', status: 'pending', order: 2, planItemLog: [] },
      ],
    });
    const bar = document.querySelector('#planBar') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(bar.hidden).toBe(false);
    // 头行：N/M（完成的 N/total）+ 当前 active step 摘要
    expect(bar.querySelector('#planBarCount')?.textContent).toBe('1/3');
    expect(bar.querySelector('#planBarCurrent')?.textContent).toBe('设计方案');
    // 浮层懒构建：收起态面板隐藏且不建 DOM（省运行期开销）
    const panel = bar.querySelector('#planBarPanel') as HTMLElement;
    expect(panel.hidden).toBe(true);
    expect(panel.childElementCount).toBe(0);
    // 点击展开 → 从当前快照补建全量任务项列表（按 order 序号 + 描述；状态 class 按 status 映射）
    (bar.querySelector('#planBarHead') as HTMLElement).click();
    expect(panel.hidden).toBe(false);
    const planItems = panel.querySelectorAll('.plan-item');
    expect(planItems).toHaveLength(3);
    expect(planItems[0].querySelector('.plan-item-title')?.textContent).toBe('1. 收集需求');
    expect(planItems[0].classList.contains('plan-item-done')).toBe(true);
    expect(planItems[0].querySelector('.plan-item-badge')?.textContent).toBe('Completed');
    expect(planItems[1].querySelector('.plan-item-title')?.textContent).toBe('2. 设计方案');
    expect(planItems[1].classList.contains('plan-item-active')).toBe(true);
    expect(planItems[1].querySelector('.plan-item-badge')?.textContent).toBe('In progress');
    expect(planItems[2].querySelector('.plan-item-title')?.textContent).toBe('3. 编写文档');
    expect(planItems[2].classList.contains('plan-item-pending')).toBe(true);
    expect(planItems[2].querySelector('.plan-item-badge')?.textContent).toBe('To do');
  });

  it('任务看板浮层展开态按 Esc 收起（对齐 dropdown 族键盘契约）；收起态 Esc 无副作用', () => {
    mountChatView();
    // 条数 ≥3 常驻条才显示（setPlanBarVisible 门槛）；planItemLog 为协议必填字段
    dispatch({
      type: 'plan_update',
      items: [
        { id: 's1', description: '收集需求', status: 'done', order: 0, planItemLog: [] },
        { id: 's2', description: '设计方案', status: 'active', order: 1, planItemLog: [] },
        { id: 's3', description: '编写文档', status: 'pending', order: 2, planItemLog: [] },
      ],
    });
    const head = document.querySelector('#planBarHead') as HTMLElement;
    const panel = document.querySelector('#planBarPanel') as HTMLElement;
    head.click();
    expect(panel.hidden).toBe(false);
    // 展开态 Esc → 收起（aria 复位 + 面板清空，与点击外部收起同路径）
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(panel.childElementCount).toBe(0);
    // 收起态再按 Esc：幂等无副作用（aria 保持 false）
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(head.getAttribute('aria-expanded')).toBe('false');
  });

  it('plan_update 携带 planItemLog → 浮层任务项节点展开显示该任务项的推进记录', () => {
    mountChatView();
    dispatch({
      type: 'plan_update',
      items: [
        {
          id: 's1',
          description: '收集需求',
          status: 'done',
          order: 0,
          planItemLog: [{ planItemId: 's1', summary: '梳理用户痛点并产出需求清单' }],
        },
        { id: 's2', description: '设计方案', status: 'active', order: 1, planItemLog: [] },
        { id: 's3', description: '编写文档', status: 'pending', order: 2, planItemLog: [] },
      ],
    });
    const panel = document.querySelector('#planBarPanel') as HTMLElement;
    // 展开浮层（懒构建）后检查任务项节点
    (document.querySelector('#planBarHead') as HTMLElement).click();
    const planItems = panel.querySelectorAll('.plan-item');
    // 有关联推进记录的任务项：details 携带摘要 body（折叠态，仅标题常显）
    const withRounds = planItems[0] as HTMLDetailsElement;
    expect(withRounds.open).toBe(false);
    expect(withRounds.querySelector('.plan-item-round')?.textContent).toBe(
      '梳理用户痛点并产出需求清单',
    );
    // 无关联推进记录的任务项：不渲染空摘要体
    const noRounds = planItems[1] as HTMLDetailsElement;
    expect(noRounds.querySelector('.plan-item-round')).toBeNull();
  });

  it('plan_update 覆盖旧看板（幂等更新，不堆叠）', () => {
    mountChatView();
    dispatch({
      type: 'plan_update',
      items: [
        { id: 's1', description: '第一步', status: 'active', order: 0, planItemLog: [] },
        { id: 's2', description: '第二步', status: 'pending', order: 1, planItemLog: [] },
        { id: 's3', description: '第三步', status: 'pending', order: 2, planItemLog: [] },
      ],
    });
    dispatch({
      type: 'plan_update',
      items: [
        { id: 's1', description: '第一步', status: 'done', order: 0, planItemLog: [] },
        { id: 's2', description: '第二步', status: 'active', order: 1, planItemLog: [] },
        { id: 's3', description: '第三步', status: 'pending', order: 2, planItemLog: [] },
      ],
    });
    const bar = document.querySelector('#planBar') as HTMLElement;
    expect(bar).not.toBeNull();
    // 仅一个常驻条容器
    expect(document.querySelectorAll('#planBar')).toHaveLength(1);
    // 展开浮层 → 任务项被新快照覆盖，N/M 同步
    (bar.querySelector('#planBarHead') as HTMLElement).click();
    expect(bar.querySelectorAll('.plan-item')).toHaveLength(3);
    expect(bar.querySelector('#planBarCount')?.textContent).toBe('1/3');
  });

  it('plan_update <3 个任务项 → 常驻条不出现（webview 展示层 ≥3 个任务项门槛；与内核 needsPlanning 无关）', () => {
    mountChatView();
    dispatch({
      type: 'plan_update',
      items: [
        { id: 's1', description: '第一步', status: 'active', order: 0, planItemLog: [] },
        { id: 's2', description: '第二步', status: 'pending', order: 1, planItemLog: [] },
      ],
    });
    expect(document.querySelector('#planBar')?.hasAttribute('hidden')).toBe(true);
    // 运行时无 inline 轨（合并单轨）
    expect(document.querySelector('.plan-inline')).toBeNull();
  });

  it('plan_update 空 items → 常驻条隐藏、内容区不留完成卡片', () => {
    mountChatView();
    // 建块（正文块存在）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '正文', roundId: 'r1' });
    dispatch({
      type: 'plan_update',
      items: [
        { id: 's1', description: '第一步', status: 'done', order: 0, planItemLog: [] },
        { id: 's2', description: '第二步', status: 'done', order: 1, planItemLog: [] },
        { id: 's3', description: '第三步', status: 'done', order: 2, planItemLog: [] },
      ],
    });
    expect(document.querySelector('#planBar')?.hasAttribute('hidden')).toBe(false);
    dispatch({ type: 'plan_update', items: [] });
    expect(document.querySelector('#planBar')?.hasAttribute('hidden')).toBe(true);
    // 内容区零卡片：不再留完成快照（过程全由 round-block 折叠块承载）
    expect(document.querySelector('.plan-inline.plan-inline-done')).toBeNull();
  });

  it('点击常驻条头部 → 展开/收起锚定浮层（aria-expanded 同步）', () => {
    mountChatView();
    dispatch({
      type: 'plan_update',
      items: [
        { id: 's1', description: '第一步', status: 'active', order: 0, planItemLog: [] },
        { id: 's2', description: '第二步', status: 'pending', order: 1, planItemLog: [] },
        { id: 's3', description: '第三步', status: 'pending', order: 2, planItemLog: [] },
      ],
    });
    const head = document.querySelector('#planBarHead') as HTMLElement;
    const panel = document.querySelector('#planBarPanel') as HTMLElement;
    const chevron = document.querySelector('#planBarChevron') as HTMLElement;
    // 折叠指示为 icons.ts 的 SVG（▸/▾ 字符形态禁用）。
    // 图标守卫的 FORBIDDEN 字符集不含 U+25BE/U+25B8，故此处显式锁住「不得回退为字符」。
    expect(chevron.textContent, '折叠指示不得回退为字符图标').toBe('');
    expect(chevron.querySelector('svg'), '折叠指示必须是 SVG').not.toBeNull();
    expect(panel.hidden).toBe(true);
    head.click();
    expect(panel.hidden).toBe(false);
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(chevron.dataset.icon).toBe('chevron-down');
    head.click();
    expect(panel.hidden).toBe(true);
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(chevron.dataset.icon).toBe('chevron-right');
  });

  it('clear_ok → 移除常驻条（切换会话不残留）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '正文', roundId: 'r1' });
    dispatch({
      type: 'plan_update',
      items: [
        { id: 's1', description: '第一步', status: 'done', order: 0, planItemLog: [] },
        { id: 's2', description: '第二步', status: 'done', order: 1, planItemLog: [] },
        { id: 's3', description: '第三步', status: 'done', order: 2, planItemLog: [] },
      ],
    });
    dispatch({ type: 'plan_update', items: [] });
    // 内容区零完成卡片（清空前已无；断言锁死后门残留）
    expect(document.querySelector('.plan-inline-done')).toBeNull();
    dispatch({ type: 'clear_ok' });
    expect(document.querySelector('#planBar')?.hasAttribute('hidden')).toBe(true);
    expect(document.querySelector('.plan-inline-done')).toBeNull();
  });
});

describe('chatView 回答等待指示器（③ 等待反馈，2026-08-29）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('meta 前 thinking 事件 → 显示相位 + 等待秒数；meta 到达骨架接管后移除', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    // prepare 阶段：assembling（meta 未到、无骨架）
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 1, ts: '', payload: { phase: 'assembling' } },
    });
    let wait = messages.querySelector('.pending-wait') as HTMLElement | null;
    expect(wait).not.toBeNull();
    expect(wait!.textContent).toContain('Assembling context');
    expect(wait!.textContent).toMatch(/Waited \d+s/);

    // 相位推进 → 文案随 thinking 更新
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 2, ts: '', payload: { phase: 'llm_calling' } },
    });
    expect(messages.querySelector('.pending-wait')!.textContent).toContain('Calling model');

    // meta 到达（建流式骨架 + 平铺容器）→ 等待条移除，过程平铺容器接管
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 3, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    expect(messages.querySelector('.pending-wait')).toBeNull();
    expect(messages.querySelector('.process-flow')).not.toBeNull(); // v1.8：平铺容器接管，无大折叠壳
    expect(messages.querySelector('.round-block')).toBeNull();
  });

  it('正文开启（chunk 首段）后等待指示器退场', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 1, ts: '', payload: { phase: 'processing' } },
    });
    expect(messages.querySelector('.pending-wait')).not.toBeNull();
    // chunk 首段（无骨架路径 beginStreaming）→ 等待条移除
    dispatch({ type: 'chunk', content: '回答' });
    expect(messages.querySelector('.pending-wait')).toBeNull();
  });

  it('done / error 收尾后等待指示器移除（不留残留定时器渲染）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 1, ts: '', payload: { phase: 'assembling' } },
    });
    expect(messages.querySelector('.pending-wait')).not.toBeNull();
    dispatch({ type: 'done' });
    expect(messages.querySelector('.pending-wait')).toBeNull();

    // error 分支同样清理
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 2, ts: '', payload: { phase: 'processing' } },
    });
    expect(messages.querySelector('.pending-wait')).not.toBeNull();
    dispatch({ type: 'error', message: 'boom' });
    expect(messages.querySelector('.pending-wait')).toBeNull();
  });

  it('error 消息带 category（结构化分类）时按 message 渲染、不崩溃', () => {
    // TS-10b：内核 error chunk 携带 category（connection/timeout/unknown），
    // webview 只消费 message（已是宿主映射后的友好文案），category 是透传诊断字段不影响渲染
    mountChatView();
    dispatch({
      type: 'error',
      message: '对话连接中断，已保留部分回答，请检查网络后重试',
      category: 'connection',
    });
    const body = document.querySelector('.msg.error .msg-body') as HTMLElement;
    expect(body).not.toBeNull();
    expect(body.textContent).toBe('对话连接中断，已保留部分回答，请检查网络后重试');
  });

  it('纯 user 消息（历史回放路径）不触发等待指示器，防止误报', () => {
    // 纯 user 消息（历史回放 path）不建等待条——等待条只由运行时 thinking 事件驱动
    mountChatView();
    dispatch({ type: 'user', text: '旧消息', ts: 't' });
    expect(document.querySelector('.pending-wait')).toBeNull();
  });

  it('interrupted 后等待指示器退场（③ 排雷补漏：done/error 均清，中断也不能漏）', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 1, ts: '', payload: { phase: 'llm_calling' } },
    });
    expect(messages.querySelector('.pending-wait')).not.toBeNull();
    // 用户点停止 → interrupted（无 meta/chunk/done/error 的收尾通道）→ 等待条必须移除
    dispatch({ type: 'interrupted' });
    expect(messages.querySelector('.pending-wait')).toBeNull();
  });
});

describe('chatView 上下文占用条：按选中 LLM 实时显示上限（④ 预算可视化，2026-08-31）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('chat_providers 到达（含选中模型）→ 圆环显示该模型容量且未隐藏（首轮对话前即有真实容量）', () => {
    mountChatView();
    const bar = document.getElementById('contextOccupancy') as HTMLElement;
    const tipEl = document.getElementById('occTip') as HTMLElement;
    // 无 Provider 前：默认隐藏，避免展示误导性的 0/0
    expect(bar.hidden).toBe(true);

    dispatch({
      type: 'chat_providers',
      providers: [
        { name: 'deepseek', displayName: 'DeepSeek', contextWindow: 128000, limitTokens: 128000 },
        { name: 'local', displayName: '本地', contextWindow: 8192, limitTokens: 8192 },
      ],
      activeName: 'deepseek',
    });

    // 展示所选模型上限（fmtTokens 缩写 128K），已用 0
    expect(bar.hidden).toBe(false);
    expect(tipEl.textContent).toContain('total capacity 128K');
    expect((document.getElementById('occPercent') as HTMLElement).textContent).toBe('0%');
    // 空环：dashoffset = 周长（无可见充能弧）
    const fill = document.getElementById('occFill') as unknown as SVGCircleElement;
    expect(Number(fill.style.strokeDashoffset)).toBeCloseTo(2 * Math.PI * 16, 1);
  });

  it('无选中 Provider 时圆环保持隐藏（无「当前模型」可依赖，不展示缺省值）', () => {
    mountChatView();
    dispatch({
      type: 'chat_providers',
      providers: [{ name: 'a', displayName: 'A', limitTokens: 64000 }],
      activeName: undefined,
    });
    const bar = document.getElementById('contextOccupancy') as HTMLElement;
    expect(bar.hidden).toBe(true);
  });

  it('同一上限的 chat_providers 重复推送不重置已用数字（保留 context_occupancy 真实占用）', () => {
    mountChatView();
    dispatch({
      type: 'chat_providers',
      providers: [
        { name: 'deepseek', displayName: 'DeepSeek', contextWindow: 128000, limitTokens: 128000 },
      ],
      activeName: 'deepseek',
    });
    // 首轮流式结束 → 真实占用到达（占用 24,000）
    dispatch({
      type: 'context_occupancy',
      occupancy: {
        totalTokens: 128000,
        rolePackBaseTokens: 20000,
        dynamicSystemTokens: 0,
        dialogueTokens: 2000,
        dialogueCount: 3,
        inputAnchorTokens: 0,
        outputReserveTokens: 19200,
        freeTokens: 86800,
      },
    });
    expect((document.getElementById('occTip') as HTMLElement).textContent).toContain(
      'Full conversation: 3 items',
    );
    // 同款 chat_providers 再推送（如面板刷新）→ 上限未变 → 不把已用清回 0
    dispatch({
      type: 'chat_providers',
      providers: [
        { name: 'deepseek', displayName: 'DeepSeek', contextWindow: 128000, limitTokens: 128000 },
      ],
      activeName: 'deepseek',
    });
    expect((document.getElementById('occTip') as HTMLElement).textContent).toContain(
      'Full conversation: 3 items',
    );
  });

  it('切换到其他模型（上限不同）→ 容量与已用同步更新为新模型（实时跟随选中 LLM）', () => {
    mountChatView();
    dispatch({
      type: 'chat_providers',
      providers: [
        { name: 'deepseek', displayName: 'DeepSeek', contextWindow: 128000, limitTokens: 128000 },
        { name: 'local', displayName: '本地', contextWindow: 8192, limitTokens: 8192 },
      ],
      activeName: 'deepseek',
    });
    expect((document.getElementById('occTip') as HTMLElement).textContent).toContain(
      'total capacity 128K',
    );

    // 用户切换模型（底部模型下拉）→ host 重推 chat_providers（activeName 变化）
    dispatch({
      type: 'chat_providers',
      providers: [
        { name: 'deepseek', displayName: 'DeepSeek', contextWindow: 128000, limitTokens: 128000 },
        { name: 'local', displayName: '本地', contextWindow: 8192, limitTokens: 8192 },
      ],
      activeName: 'local',
    });
    // 容量切换为本地模型 8K，占用清零（旧模型占用数据对新模型无意义）
    expect((document.getElementById('occTip') as HTMLElement).textContent).toContain(
      'total capacity 8,192',
    );
    expect((document.getElementById('occPercent') as HTMLElement).textContent).toBe('0%');
  });

  it('MODEL-PICKER-ADD-1：模型菜单尾项「添加模型」点击 → open_settings_tab(config, addProvider) 而非 chat_set_provider', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'chat_providers',
      providers: [{ name: 'deepseek', displayName: 'DeepSeek', contextWindow: 128000 }],
      activeName: 'deepseek',
    });
    const menu = document.querySelector('.model-picker .treedd__menu') as HTMLElement;
    const addBtn = menu.querySelector('[data-treedd-id="+add-provider"]') as HTMLButtonElement;
    expect(addBtn).not.toBeNull();
    expect(addBtn.textContent).toBe('Add model');
    addBtn.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'open_settings_tab',
      tab: 'config',
      addProvider: true,
    });
    expect(postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'chat_set_provider' }),
    );
  });

  it('MODEL-PICKER-ADD-1：点真实模型项仍走 chat_set_provider（尾项不劫持模型选择）', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'chat_providers',
      providers: [{ name: 'deepseek', displayName: 'DeepSeek', contextWindow: 128000 }],
      activeName: 'deepseek',
    });
    const menu = document.querySelector('.model-picker .treedd__menu') as HTMLElement;
    (menu.querySelector('[data-treedd-id="deepseek"]') as HTMLButtonElement).click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'chat_set_provider', name: 'deepseek' });
    expect(postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'open_settings_tab' }),
    );
  });

  it('MODEL-PICKER-NEW-1：首次 providers 快照不标新；后续新增模型才加 is-new，重推即清', () => {
    mountChatView();
    const menu = () => document.querySelector('.model-picker .treedd__menu') as HTMLElement;
    const item = (name: string) =>
      menu().querySelector(`[data-treedd-id="${name}"]`) as HTMLButtonElement;

    // 首次快照：存量模型不标新（冷启动零误报）
    dispatch({
      type: 'chat_providers',
      providers: [{ name: 'a', displayName: 'A' }],
      activeName: 'a',
    });
    expect(item('a').classList.contains('is-new')).toBe(false);

    // 新增 b：只有 b 标新，且 title 走本地化文案；a 仍是 is-active，不互相冒充
    dispatch({
      type: 'chat_providers',
      providers: [
        { name: 'a', displayName: 'A' },
        { name: 'b', displayName: 'B' },
      ],
      activeName: 'a',
    });
    expect(item('a').classList.contains('is-new')).toBe(false);
    expect(item('a').classList.contains('is-active')).toBe(true);
    expect(item('b').classList.contains('is-new')).toBe(true);
    expect(item('b').getAttribute('title')).toBe('Newly added model');
    expect(item('b').getAttribute('aria-current')).toBe('false');

    // 列表未变的重推（如切会话）：差集清空，角标消失
    dispatch({
      type: 'chat_providers',
      providers: [
        { name: 'a', displayName: 'A' },
        { name: 'b', displayName: 'B' },
      ],
      activeName: 'a',
    });
    expect(item('b').classList.contains('is-new')).toBe(false);
  });

  it('context_occupancy 真实占用覆盖首屏容量（内核为总容量唯一真理源）', () => {
    mountChatView();
    dispatch({
      type: 'chat_providers',
      providers: [
        { name: 'deepseek', displayName: 'DeepSeek', contextWindow: 64000, limitTokens: 64000 },
      ],
      activeName: 'deepseek',
    });
    expect((document.getElementById('occTip') as HTMLElement).textContent).toContain(
      'total capacity 64K',
    );

    // 内核 prepare 后回推真实占用
    dispatch({
      type: 'context_occupancy',
      occupancy: {
        totalTokens: 64000,
        rolePackBaseTokens: 15000,
        dynamicSystemTokens: 0,
        dialogueTokens: 1000,
        dialogueCount: 2,
        inputAnchorTokens: 50,
        outputReserveTokens: 9600,
        freeTokens: 38350,
      },
    });
    // 更新：百分比取整显示 40%（40.08% → toFixed(0)）
    expect((document.getElementById('occPercent') as HTMLElement).textContent).toBe('40%');
    // 圆环充能：dashoffset 用精确比例 (64000−38350)/64000 = 0.4008（弧线精确、显示取整）
    const fill = document.getElementById('occFill') as unknown as SVGCircleElement;
    const expectedOffset = 2 * Math.PI * 16 * (38350 / 64000);
    expect(Number(fill.style.strokeDashoffset)).toBeCloseTo(expectedOffset, 1);
    // 明细弹窗：含角色包比例 + 条数 + token（fmtTokens 整千缩写 15K/1K）
    const tip = (document.getElementById('occTip') as HTMLElement).textContent ?? '';
    expect(tip).toContain('total capacity 64K');
    expect(tip).toContain('Full conversation: 2 items · 1K');
    expect(tip).toContain('Role pack / system prompt: 15K (of window 23.4%)');
  });
});

describe('chatView 状态入口挂在占用环（ENTRY-ON-RING-1 · 2026-12-20）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const OCC = {
    totalTokens: 64000,
    rolePackBaseTokens: 15000,
    dynamicSystemTokens: 0,
    dialogueTokens: 1000,
    dialogueCount: 2,
    inputAnchorTokens: 50,
    outputReserveTokens: 9600,
    freeTokens: 38350,
  };

  it('环在场 ⇒ 它是唯一可见入口：chip 不现身，角标 +N，点环开合抽屉', () => {
    mountChatView();
    dispatch({ type: 'context_occupancy', occupancy: OCC });
    const ring = document.getElementById('contextOccupancy') as HTMLElement;
    const entry = document.getElementById('occDockEntry') as HTMLElement;
    const badge = document.getElementById('occDockBadge') as HTMLElement;
    const chip = document.getElementById('dockChip') as HTMLElement;
    const panel = document.getElementById('dockPanel') as HTMLElement;
    expect(ring.hidden).toBe(false);
    // 无事发生：角标不占位、抽屉不自动弹（宪法④）
    expect(badge.hidden).toBe(true);
    expect(panel.hidden).toBe(true);
    // 文件改动（活条）+ 一条错误：错误恒主位 ⇒ fileChanges 被收纳 ⇒ 角标 +1
    dispatch({ type: 'file_changes', count: 2, files: ['src/a.md', 'src/b.ts'] });
    dispatch({ type: 'notice', level: 'error', message: 'boom' });
    // 关键不变式：环在场时 chip 必须退场（两个入口并存 = 用户反馈的「孤零零的噪点」原形）
    expect(chip.hidden).toBe(true);
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe('+1');
    expect(badge.classList.contains('is-unread')).toBe(true);
    // 点环 = 拉开抽屉（唯一折叠轴），aria-expanded 同步；再点合上
    entry.click();
    expect(panel.hidden).toBe(false);
    expect(entry.getAttribute('aria-expanded')).toBe('true');
    // 拉开即已读：未读点撤掉，但收纳数还在（+1 仍显）
    expect(badge.classList.contains('is-unread')).toBe(false);
    expect(badge.textContent).toBe('+1');
    entry.click();
    expect(panel.hidden).toBe(true);
    expect(entry.getAttribute('aria-expanded')).toBe('false');
  });

  it('仅未读、无收纳 ⇒ 角标收为圆点（不写 +N 文案）', () => {
    mountChatView();
    dispatch({ type: 'context_occupancy', occupancy: OCC });
    const badge = document.getElementById('occDockBadge') as HTMLElement;
    dispatch({ type: 'notice', level: 'error', message: 'boom' });
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe('');
    expect(badge.classList.contains('is-dot')).toBe(true);
    expect(badge.classList.contains('is-unread')).toBe(true);
  });

  it('环从无到有的那一刻入口迁移到环上：chip 退场、角标接手（不并存）', () => {
    mountChatView();
    const chip = document.getElementById('dockChip') as HTMLElement;
    const badge = document.getElementById('occDockBadge') as HTMLElement;
    // 未选模型 / 无占用：环隐藏 ⇒ 入口回落 chip（行为与改造前一致）
    dispatch({ type: 'notice', level: 'error', message: 'boom' });
    expect(chip.hidden).toBe(false);
    expect(badge.hidden).toBe(true);
    // 占用到达 ⇒ 同一次裁决里入口换手
    dispatch({ type: 'context_occupancy', occupancy: OCC });
    expect(chip.hidden).toBe(true);
    expect(badge.hidden).toBe(false);
  });

  it('环不在场时 chip 兜底仍可开合抽屉（入口不可达的替代出口）', () => {
    mountChatView();
    const panel = document.getElementById('dockPanel') as HTMLElement;
    dispatch({ type: 'notice', level: 'error', message: 'boom' });
    const chip = document.getElementById('dockChip') as HTMLElement;
    expect(chip.hidden).toBe(false);
    chip.click();
    expect(panel.hidden).toBe(false);
    chip.click();
    expect(panel.hidden).toBe(true);
  });

  it('环 hover 卡片里的入口提示行只在真有事时出现（说清「点环看什么」）', () => {
    mountChatView();
    dispatch({ type: 'context_occupancy', occupancy: OCC });
    const hint = document.getElementById('occEntryHint') as HTMLElement;
    expect(hint.hidden).toBe(true);
    dispatch({ type: 'notice', level: 'error', message: 'boom' });
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toContain('click the ring to open');
  });
});

describe('chatView 占用构成条：圆环 hover 卡片内分段比例条（HOST-S3-2 · 2026-10-18 由状态行移入卡片底部）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('context_occupancy 到达 → 构成条渲染六段，flex-grow 按 token 数比例，段 title 含单段明细', () => {
    mountChatView();
    const segBar = document.getElementById('occSegments') as HTMLElement;
    expect(segBar.hidden).toBe(true);
    dispatch({
      type: 'context_occupancy',
      occupancy: {
        totalTokens: 128000,
        rolePackBaseTokens: 20000,
        dynamicSystemTokens: 3000,
        dialogueTokens: 2000,
        dialogueCount: 3,
        inputAnchorTokens: 0,
        outputReserveTokens: 19200,
        freeTokens: 83800,
      },
    });
    expect(segBar.hidden).toBe(false);
    // 结构契约（2026-10-18 移入）：构成条在圆环 hover 卡片内、不在状态行**直接子节点**位
    // （同源信号不双渲染——输入条只留圆环一个进度信号；圆环本身在状态行内，故判「直接 children」）
    expect((document.getElementById('occTip') as HTMLElement).contains(segBar)).toBe(true);
    const statusRow = segBar.closest('.composer-row--status') as HTMLElement | null;
    expect(statusRow).not.toBeNull();
    expect([...(statusRow as HTMLElement).children]).not.toContain(segBar);
    const segs = [...segBar.children] as HTMLElement[];
    expect(segs.length).toBe(6);
    // 段序与段类：rolepack → dynamic → dialogue → input → output → free（台账口径五段 + 剩余）
    expect(segs.map((s) => s.className)).toEqual([
      'context-segments__seg context-segments__seg--rolepack',
      'context-segments__seg context-segments__seg--dynamic',
      'context-segments__seg context-segments__seg--dialogue',
      'context-segments__seg context-segments__seg--input',
      'context-segments__seg context-segments__seg--output',
      'context-segments__seg context-segments__seg--free',
    ]);
    // 比例真源 = flex-grow 值（token 数），flex-basis 0 ⇒ 宽度精确按比例
    expect(segs.map((s) => s.style.flexGrow)).toEqual([
      '20000',
      '3000',
      '2000',
      '0',
      '19200',
      '83800',
    ]);
    // 段 title 出单段明细（与 hover 明细同格式）
    expect(segs[0]!.title).toContain('Role pack / system prompt: 20K');
    expect(segs[1]!.title).toContain('Dynamic injection: 3K');
    expect(segs[2]!.title).toContain('Full conversation: 3 items · 2K');
  });

  it('构成条段 title 与 hover 明细行逐字对拍（segmentLabels/segmentDetail 单点，两处零漂移）', () => {
    mountChatView();
    dispatch({
      type: 'context_occupancy',
      occupancy: {
        totalTokens: 64000,
        rolePackBaseTokens: 15000,
        dynamicSystemTokens: 700,
        dialogueTokens: 1000,
        dialogueCount: 2,
        inputAnchorTokens: 50,
        outputReserveTokens: 9600,
        freeTokens: 37650,
      },
    });
    // hover 明细 = 首行总容量 + 六段行；每段 title 与对应行逐字一致（共用格式化口径的守卫）
    // （2026-10-18 起明细文字在 #occTipText 子节点——occTip 本身还含构成条子节点与模板
    //   空白文本节点，行数判据必须读文本节点本身，读 occTip.textContent 会把缩进空白算成行）
    const tipLines = (
      (document.getElementById('occTipText') as HTMLElement).textContent ?? ''
    ).split('\n');
    const segs = [
      ...(document.getElementById('occSegments') as HTMLElement).children,
    ] as HTMLElement[];
    expect(tipLines.length).toBe(7);
    expect(segs[0]!.title).toBe(tipLines[1]);
    expect(segs[1]!.title).toBe(tipLines[2]);
    expect(segs[2]!.title).toBe(tipLines[3]);
    expect(segs[3]!.title).toBe(tipLines[4]);
    expect(segs[4]!.title).toBe(tipLines[5]);
    expect(segs[5]!.title).toBe(tipLines[6]);
  });

  it('chat_providers 空态 → 构成条全 free 段；切换模型 → 空态重置为新容量', () => {
    mountChatView();
    dispatch({
      type: 'chat_providers',
      providers: [
        { name: 'deepseek', displayName: 'DeepSeek', contextWindow: 64000, limitTokens: 64000 },
      ],
      activeName: 'deepseek',
    });
    const segBar = document.getElementById('occSegments') as HTMLElement;
    expect(segBar.hidden).toBe(false);
    const segs = [...segBar.children] as HTMLElement[];
    expect(segs.length).toBe(6);
    // 空态 = 全部剩余：free 段 grow=总容量，其余 0
    expect(segs.map((s) => s.style.flexGrow)).toEqual(['0', '0', '0', '0', '0', '64000']);
    // 切换模型（上限变化）→ 空态重置为新容量（与圆环「切换即清零」语义一致）
    dispatch({
      type: 'chat_providers',
      providers: [
        { name: 'deepseek', displayName: 'DeepSeek', contextWindow: 64000, limitTokens: 64000 },
        { name: 'local', displayName: '本地', contextWindow: 8192, limitTokens: 8192 },
      ],
      activeName: 'local',
    });
    const segs2 = [...segBar.children] as HTMLElement[];
    expect(segs2.map((s) => s.style.flexGrow)).toEqual(['0', '0', '0', '0', '0', '8192']);
  });
});

describe('chatView 提问区（ASK-DOCK-2 同体卡：与输入框同一张卡，2026-12-20）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 提问区（#askDock）——`#inputWrap` 内部的首段，不是独立浮条 */
  function dock(): HTMLElement {
    return document.getElementById('askDock') as HTMLElement;
  }
  /** 输入卡片（唯一视觉盒） */
  function wrap(): HTMLElement {
    return document.getElementById('inputWrap') as HTMLElement;
  }
  /** 底部输入框（作答期 = 当前题的作答代理，也是唯一书写面） */
  function composer(): HTMLTextAreaElement {
    return document.getElementById('input') as HTMLTextAreaElement;
  }
  /** 发送键（作答期 = 唯一的提交手势） */
  function send(): HTMLButtonElement {
    return document.getElementById('send') as HTMLButtonElement;
  }
  function meta(): void {
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
  }
  /** 在输入框键入并回车（零延迟同步链路：Enter → sendMessage → 提问区消费） */
  function typeAndEnter(text: string): void {
    const input = composer();
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }

  it('单问：提问区与输入框同一张卡，选项是编号行，点选 = 预填而非提交', () => {
    const { postMessage } = mountChatView();
    meta();
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [
        {
          slot: 'task',
          question: '请描述当前任务目标',
          options: ['延续当前会话目标', '开启新任务'],
        },
      ],
    });
    const box = dock();
    expect(box.hidden).toBe(false);
    // 同体：提问区就在输入卡片内部；位置红线不变——仍不在滚动容器里
    expect(wrap().contains(box)).toBe(true);
    expect(document.getElementById('messages')!.contains(box)).toBe(false);
    // 本段不再自带第二套提交手势与提示行（一个动作只有一个入口）
    expect(box.querySelector('.ask-dock__submit')).toBeNull();
    expect(box.querySelector('.ask-dock__hint')).toBeNull();
    expect(box.querySelector('.ask-dock__foot')).toBeNull();
    expect(box.querySelector('.ask-dock__q')?.textContent).toBe('请描述当前任务目标');
    const opts = box.querySelectorAll<HTMLButtonElement>('.ask-dock__opt');
    expect(opts).toHaveLength(2);
    expect(opts[0].querySelector('.ask-dock__opt-num')?.textContent).toBe('1');
    expect(opts[1].querySelector('.ask-dock__opt-num')?.textContent).toBe('2');
    // 单问不出页签（多问的 n=1 退化），也不出收尾键
    expect(box.querySelectorAll('.ask-dock__tab')).toHaveLength(0);
    expect(box.querySelector('.ask-dock__commit')).toBeNull();
    // 缺省 allowCustom=false：输入框只读（本题只能点选），点选只预填标签
    expect(composer().readOnly).toBe(true);
    opts[1].click();
    expect(composer().value).toBe('开启新任务');
    expect(opts[1].classList.contains('is-selected')).toBe(true);
    // 点选后焦点交回输入框：紧接着按回车就落到发送键，不必再点一次输入框（一个手势不被打断）
    expect(document.activeElement).toBe(composer());
    expect(
      postMessage.mock.calls.filter(
        ([m]) => (m as { type?: string; kind?: string }).kind === 'answer',
      ),
    ).toHaveLength(0);
    // 单一手势：发送键（作答期 title=提交回答）
    expect(send().disabled).toBe(false);
    expect(send().title).toBe('Submit answer');
    send().click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'answer',
      answers: ['开启新任务'],
    });
    // 提交后提问区收起（答案就位，不留可重复提交的面）
    expect(box.hidden).toBe(true);
  });

  it('再点同一条选项 = 撤销本题选择（不必手动删掉一长串字）', () => {
    mountChatView();
    meta();
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [
        { slot: 'task', question: '选哪个？', options: ['方案A', '方案B'], allowCustom: true },
      ],
    });
    const opts = dock().querySelectorAll<HTMLButtonElement>('.ask-dock__opt');
    opts[0].click();
    expect(composer().value).toBe('方案A');
    expect(opts[0].classList.contains('is-selected')).toBe(true);
    // 再点同一条：草稿清空、选中态脱落、发送键回到禁用（空答案不可提交）
    opts[0].click();
    expect(composer().value).toBe('');
    expect(opts[0].classList.contains('is-selected')).toBe(false);
    expect(opts[0].getAttribute('aria-pressed')).toBe('false');
    expect(send().disabled).toBe(true);
    // toggle 不是一次性的：换一条点回来仍然成立
    opts[1].click();
    expect(composer().value).toBe('方案B');
    expect(opts[1].classList.contains('is-selected')).toBe(true);
  });

  it('预填态可见：输入框标出「这段是选的」，手改一字即脱落', () => {
    mountChatView();
    meta();
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [{ slot: 'task', question: '选哪个？', options: ['方案A'], allowCustom: true }],
    });
    const opts = dock().querySelectorAll<HTMLButtonElement>('.ask-dock__opt');
    expect(composer().classList.contains('is-picked')).toBe(false);
    opts[0].click();
    expect(composer().classList.contains('is-picked')).toBe(true);
    // 手改：与标签不再逐字相同 ⇒ 标记与选项选中态一起脱落（同一个判据，不是两套状态）
    composer().value = '方案A（先只做前半）';
    composer().dispatchEvent(new Event('input', { bubbles: true }));
    expect(composer().classList.contains('is-picked')).toBe(false);
    expect(opts[0].classList.contains('is-selected')).toBe(false);
    // 作答期结束不留标记：否则这轮之后普通打字都会带着弱化字色
    composer().value = '方案A';
    composer().dispatchEvent(new Event('input', { bubbles: true }));
    expect(composer().classList.contains('is-picked')).toBe(true);
    send().click();
    expect(composer().classList.contains('is-picked')).toBe(false);
  });

  it('有选项的题：占位先说「点选也行」，不把输入框写成唯一作答口', () => {
    mountChatView();
    meta();
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [{ slot: 'task', question: '选哪个？', options: ['A', 'B'], allowCustom: true }],
    });
    expect(composer().placeholder).toBe('Pick an option above, or write your own answer');
  });

  it('ASK-PLACEHOLDER-TONE-1：只能点选的题，占位是引导口吻、且仍锁输入', () => {
    mountChatView();
    meta();
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [{ slot: 'task', question: '选哪个？', options: ['A', 'B'], allowCustom: false }],
    });
    // 引导（该做什么）而不是限制（你不能做什么）：同一句在两处说话对象不同，
    // 占位不得回流到拒收提示那条 key
    expect(composer().placeholder).toBe('Pick one of the options above to answer');
    expect(composer().placeholder).not.toContain('This question is answered by');
    // 语气改了，闸不能松：仍只读、仍锁 0 字上限
    expect(composer().readOnly).toBe(true);
    expect(composer().maxLength).toBe(0);
  });

  it('多问：页签切换时草稿随人走，逐题提交按提问顺序回传', () => {
    const { postMessage } = mountChatView();
    meta();
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [
        { slot: 'q1', question: '写作风格？', options: ['中文', '英文'], allowCustom: true },
        { slot: 'q2', question: '篇幅长度？', options: ['短篇', '长篇'], allowCustom: true },
      ],
    });
    const box = dock();
    const tabs = box.querySelectorAll<HTMLButtonElement>('.ask-dock__tab');
    expect(tabs).toHaveLength(2);
    const items = box.querySelectorAll<HTMLElement>('.ask-dock__item');
    // 一题一面：只有当前题可见（DOM 全渲染，切页签只切 hidden ⇒ 草稿不丢）
    expect([...items].map((it) => it.hidden)).toEqual([false, true]);
    // 答第 1 题：点选项只预填，回车才记入本题并跳下一未答
    items[0].querySelectorAll<HTMLButtonElement>('.ask-dock__opt')[1].click();
    expect(composer().value).toBe('英文');
    typeAndEnter('英文');
    expect(tabs[0].classList.contains('is-answered')).toBe(true);
    expect(tabs[1].classList.contains('is-active')).toBe(true);
    expect(composer().value).toBe('');
    // 切回第 1 题：草稿随人走（输入框就地还原「英文」），可改再发
    tabs[0].click();
    expect(composer().value).toBe('英文');
    tabs[1].click();
    expect(composer().value).toBe('');
    items[1].querySelectorAll<HTMLButtonElement>('.ask-dock__opt')[1].click();
    expect(composer().value).toBe('长篇');
    // 最后一题提交 = 整批提交（位次不变量：按提问顺序原样回传）
    send().click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'answer',
      answers: ['英文', '长篇'],
    });
  });

  it('无选项多问：回车提交本题并跳下一题，最后一题的回车才是整批提交', () => {
    const { postMessage } = mountChatView();
    meta();
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [
        { slot: 'q1', question: '语言？' },
        { slot: 'q2', question: '篇幅？' },
      ],
    });
    // 无选项 ⇒ 恒可自由输入：输入框可写，短档限长
    expect(composer().readOnly).toBe(false);
    expect(composer().maxLength).toBe(MAX_ASK_ANSWER_CHARS);
    const tabs = dock().querySelectorAll<HTMLButtonElement>('.ask-dock__tab');
    typeAndEnter('中文');
    // 只记本题：不发 answer（其余题未答），输入框清空，焦点跳到下一未答
    expect(
      postMessage.mock.calls.filter(
        ([m]) => (m as { type?: string; kind?: string }).kind === 'answer',
      ),
    ).toHaveLength(0);
    expect(composer().value).toBe('');
    expect(tabs[1].classList.contains('is-active')).toBe(true);
    expect(tabs[0].classList.contains('is-answered')).toBe(true);
    // 最后一题回车 → 全答，整批提交
    typeAndEnter('长篇');
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'answer',
      answers: ['中文', '长篇'],
    });
    expect(dock().hidden).toBe(true);
  });

  it('部分作答：只答第 2 题 → 跳回未答的第 1 题，页签行的「提交已答」按位回传空串', () => {
    const { postMessage } = mountChatView();
    meta();
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [
        { slot: 'q1', askCallId: 'call-lang', question: '语言？' },
        { slot: 'q2', askCallId: 'call-len', question: '篇幅？' },
      ],
    });
    const tabs = dock().querySelectorAll<HTMLButtonElement>('.ask-dock__tab');
    // 未作答时没有收尾键（无内容可提交）
    expect((dock().querySelector('.ask-dock__commit') as HTMLButtonElement).hidden).toBe(true);
    tabs[1].click();
    typeAndEnter('长篇');
    // 第 1 题仍空 ⇒ 不自动提交，跳回第 1 题等它
    expect(
      postMessage.mock.calls.filter(
        ([m]) => (m as { type?: string; kind?: string }).kind === 'answer',
      ),
    ).toHaveLength(0);
    expect(tabs[0].classList.contains('is-active')).toBe(true);
    const commit = dock().querySelector('.ask-dock__commit') as HTMLButtonElement;
    expect(commit.hidden).toBe(false);
    commit.click();
    // 判据①：按位回传（长度 2、第 1 位空串）——压掉空位会把「长篇」贴到第 1 题
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'answer',
      answers: ['', '长篇'],
    });
  });

  it('allowCustom=false：程序化写入的文本不被当成答案，发送被拒且文本保留（不背刺）', () => {
    const { postMessage } = mountChatView();
    meta();
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [
        {
          slot: 'task',
          question: '采用哪种方案？',
          options: ['方案A', '方案B'],
          allowCustom: false,
        },
      ],
    });
    const opts = dock().querySelectorAll<HTMLButtonElement>('.ask-dock__opt');
    expect(opts).toHaveLength(2);
    expect(composer().readOnly).toBe(true);
    // 即便绕过只读（程序化写入 + 点发送），也不得把这段文本当成答案提交
    composer().value = '我自己写的方案';
    send().click();
    expect(
      postMessage.mock.calls.filter(
        ([m]) => (m as { type?: string; kind?: string }).kind === 'answer',
      ),
    ).toHaveLength(0);
    expect(composer().value).toBe('我自己写的方案');
    // 合法路径：点选项预填 → 发送
    opts[0].click();
    send().click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'answer',
      answers: ['方案A'],
    });
  });

  it('无选项的题不出选项组，占位说的是「回车提交」（动词与真实手势一致）', () => {
    mountChatView();
    meta();
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [{ slot: 'task', question: '请描述当前任务目标' }],
    });
    const box = dock();
    expect(box.hidden).toBe(false);
    expect(box.querySelectorAll('.ask-dock__opt')).toHaveLength(0);
    expect(composer().readOnly).toBe(false);
    expect(composer().placeholder).toContain('Enter to send');
  });

  it('退场：题干右侧 × = 跳过并停止本轮（不占发送键）', () => {
    const { postMessage } = mountChatView();
    meta();
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [{ slot: 'task', question: '选哪个？', options: ['A', 'B'] }],
    });
    const close = dock().querySelector('.ask-dock__close') as HTMLButtonElement;
    expect(close.getAttribute('aria-label')).toBe('Skip and stop');
    close.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'stop' });
  });

  it('发送键作答期语义：空输入禁用，有输入即「提交回答」（不再是停止方块）', () => {
    const { postMessage } = mountChatView();
    meta();
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [{ slot: 'task', question: '请描述当前任务目标' }],
    });
    // 旧行为：ask 期 send 恒 loading（停止生成）⇒ 唯一可点的出口意味着「销毁本轮」
    expect(send().classList.contains('loading')).toBe(false);
    expect(send().disabled).toBe(true); // 空输入：无内容可提交
    expect(send().title).not.toContain('Stop'); // 关键：不再宣告「停止本轮」
    composer().value = '逐行日志';
    composer().dispatchEvent(new Event('input', { bubbles: true }));
    expect(send().disabled).toBe(false);
    expect(send().title).toBe('Submit answer');
    send().click();
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'stop' });
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'answer',
      answers: ['逐行日志'],
    });
  });

  it('clear_ok 收起提问区并把输入区复位（只读/占位/长档限长），旧轮问题不跨会话提交', () => {
    mountChatView();
    const input = composer();
    const selfPlaceholder = input.placeholder;
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [{ slot: 'task', question: '旧会话问题', options: ['A', 'B'] }],
    });
    expect(dock().hidden).toBe(false);
    expect(input.readOnly).toBe(true);
    expect(input.maxLength).toBe(0); // 仅点选的题：连打字入口都不给
    expect(document.body.classList.contains('is-asking')).toBe(true);

    dispatch({ type: 'clear_ok' });

    expect(dock().hidden).toBe(true);
    expect(document.body.classList.contains('is-asking')).toBe(false);
    expect(input.readOnly).toBe(false);
    expect(input.maxLength).toBe(MAX_INPUT_CHARS);
    expect(input.placeholder).toBe(selfPlaceholder);
  });

  it('相位离开 ask（turn_update 转 running）→ 提问区同帧收起，不留幽灵槽', () => {
    mountChatView();
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [{ slot: 'task', question: '选哪个？', options: ['A', 'B'] }],
    });
    expect(dock().hidden).toBe(false);
    dispatchTurn({ phase: 'running' });
    expect(dock().hidden).toBe(true);
    expect(composer().readOnly).toBe(false);
  });

  it('replay 与 waiting(ask) 同一条消息 → 提问区不得被重放重建抹掉（渲染须后于重放）', () => {
    mountChatView();
    meta();
    dispatch({
      type: 'turn_update',
      rounds: [],
      replay: true,
      state: {
        phase: 'waiting',
        reason: 'ask',
        questions: [{ slot: 'task', question: '确认执行？', options: ['是', '否'] }],
      },
    });
    // 顺序契约（重放先、提问区后）：重放首行 resetChatView 会 clear 提问区，
    // 故提问渲染必须排在它之后——否则用户面对「无反应的继续按钮」，超时后记录留下未回答。
    expect(dock().hidden).toBe(false);
    expect(dock().querySelector('.ask-dock__q')?.textContent).toBe('确认执行？');
  });

  it('ask 提交 → resume 原位续写单块（防建块 B 致双复制条/错位）', () => {
    const { postMessage } = mountChatView();
    // ① 建块 A：meta + 正文（同 roundId r1）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '提问前的正文', roundId: 'r1' });
    // ② ask 弹提问区
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [{ slot: 'task', question: '选哪个？', options: ['方案 A', '方案 B'] }],
    });
    // ③ 点选项（预填）+ 发送键提交（块 A 记为 pausedAssistantEl 续写锚）
    (dock().querySelectorAll<HTMLButtonElement>('.ask-dock__opt')[0] as HTMLButtonElement).click();
    send().click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'answer',
      answers: ['方案 A'],
    });
    // ④ resume 重发 meta
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 2, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '已按方案 A 继续', roundId: 'r1' });
    dispatch({ type: 'done', roundId: 'r1' });
    // 回归断言：不得出现第二个 assistant 块（建块 B → 双复制条/角色名分裂）
    const assistants = document.querySelectorAll('.msg.assistant');
    expect(assistants).toHaveLength(1);
    expect(collectAllBodyText(assistants[0])).toBe('提问前的正文已按方案 A 继续');
  });

  it('骨架期 ask：LLM 未输出正文即提问——提交后回发 user(kind) 不删骨架，resume 原位续写单块', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: 't1', payload: { role: 'AI', llm: 'm' } },
    });
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [{ slot: 'task', question: '选哪个？', options: ['方案 A', '方案 B'] }],
    });
    (dock().querySelectorAll<HTMLButtonElement>('.ask-dock__opt')[0] as HTMLButtonElement).click();
    send().click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'answer',
      answers: ['方案 A'],
    });
    // 宿主 handleResume 回发 user(kind='question-answer') —— 骨架在此不得被删
    dispatch({ type: 'user', text: '方案 A', ts: 't2', kind: 'question-answer' });
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 3, ts: 't2', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '已按方案 A 继续', roundId: 'r1' });
    dispatch({ type: 'done', roundId: 'r1' });
    const assistants = document.querySelectorAll<HTMLElement>('.msg.assistant');
    expect(assistants).toHaveLength(1);
    expect(collectAllBodyText(assistants[0])).toBe('已按方案 A 继续');
    expect(document.querySelector('.process-flow')).toBeNull();
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(rb).not.toBeNull();
    expect(assistants[0].contains(rb)).toBe(true);
    expect(rb.querySelector('.round-block__details .round-block__input')?.textContent).toContain(
      '方案 A',
    );
  });

  it('骨架期 ask 修复核心：普通（非 ask）交互回发 user(kind) 时骨架仍保留——过程流与骨架同源不孤儿', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: 't1', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'user', text: '方案 A', ts: 't2', kind: 'question-answer' });
    const assistants = document.querySelectorAll<HTMLElement>('.msg.assistant');
    expect(assistants).toHaveLength(1);
    const flow = document.querySelector('.process-flow') as HTMLElement;
    expect(flow).not.toBeNull();
    expect(assistants[0].contains(flow)).toBe(true);
    const qaRow = document.querySelector('.round-block__input') as HTMLElement;
    expect(qaRow).not.toBeNull();
    expect(flow.contains(qaRow)).toBe(true);
  });
});

describe('chatView 任务过程文字化（TS-8，2026-09-02 以 Trae 执行过程为参照）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 开一轮（meta + 首 chunk），等价于 beginRound（本 describe 外的局部 helper 不共享） */
  function beginRound(): void {
    dispatch({
      type: 'process_event',
      event: {
        type: 'meta',
        seq: 1,
        ts: '',
        payload: { role: '文档设计师', llm: 'deepseek-chat' },
      },
    });
    dispatch({ type: 'chunk', content: '正文' });
  }

  it('read_file 工具行显示行动叙述「读取文件：path (状态)」，原始 args 保留在折叠 body', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', args: '{"path":"docs/a.md"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', ok: true, summary: '内容概要' },
      },
    });
    dispatch({ type: 'done' });
    const tool = document.querySelector('.round-block__tool') as HTMLElement;
    expect(tool.querySelector('summary')?.textContent).toBe('Read file: docs/a.md (Succeeded)');
    // 原始 args JSON 仍在折叠 body（细节不丢）
    expect(tool.textContent).toContain('{"path":"docs/a.md"}');
  });

  it('未收录工具（自定义/未知）回退原生工具名，不编造叙述', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: { toolCallId: 't99', name: 'my_custom_tool', args: '{"foo":"bar"}' },
      },
    });
    dispatch({ type: 'done' });
    const tool = document.querySelector('.round-block__tool') as HTMLElement;
    // 无 result → 进行中；TOOL_META 亦未收录（角色包自定义工具）→ 原生英文名
    // （这是**唯一**落到原生英文名的路径——内置 24 工具均已注册展示名）
    expect(tool.querySelector('summary')?.textContent).toBe('my_custom_tool (Running)');
  });

  it('args 非合法 JSON 时走兜底中文显示名（解析兜底，不抛错）', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', args: 'not-json{{{[' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', ok: true },
      },
    });
    dispatch({ type: 'done' });
    const tool = document.querySelector('.round-block__tool') as HTMLElement;
    // 解析失败 → 参数为空 → 叙述生成器返回 undefined → 兜底 toolNameMap 展示名
    expect(tool.querySelector('summary')?.textContent).toBe('Read file (Succeeded)');
  });

  it('多工具 → 收尾叙述句「工具×N（读取文件 x · 项目搜索 y …）」：按工具名计数，与工具行同词表', () => {
    mountChatView();
    beginRound();
    // read_file + read_skill + search_project + write_file（四个**不同工具名**各一段）
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', args: '{"path":"a.md"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', ok: true },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 4,
        ts: '',
        payload: { toolCallId: 't2', name: 'read_skill', args: '{"name":"doc-writer"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 5,
        ts: '',
        payload: { toolCallId: 't2', name: 'read_skill', ok: true },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 6,
        ts: '',
        payload: { toolCallId: 't3', name: 'search_project', args: '{"query":"createSession"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 7,
        ts: '',
        payload: { toolCallId: 't3', name: 'search_project', ok: true },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 8,
        ts: '',
        payload: { toolCallId: 't4', name: 'write_file', args: '{"path":"out.md"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 9,
        ts: '',
        payload: { toolCallId: 't4', name: 'write_file', ok: true },
      },
    });
    dispatch({ type: 'done' });
    const summary = document.querySelector('.round-block__summary') as HTMLElement;
    expect(summary.textContent).toContain(
      'Tools ×4 (Read file 1 · Read skill 1 · Search project 1 · Write file 1)',
    );
  });

  it('插话打断旧流时清旧块光标态（运行态不残留撒谎）', () => {
    mountChatView();
    // 流式正文进行中（回答态光标亮）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '正在回答第一段' });
    const body = document.querySelector('.msg.assistant .msg-body') as HTMLElement;
    expect(body.dataset.status).toBe('answering');
    // 插话（supplement）到达 → 旧流被打断：新块由后续 chunk 开启，旧块必须无运行态（既非运行也非终态）
    dispatch({
      type: 'user',
      text: '补充：换个方向',
      ts: '2026-09-02T04:15:05Z',
      kind: 'supplement',
    });
    const oldBody = document.querySelector('.msg.assistant .msg-body') as HTMLElement;
    expect(oldBody.dataset.status).toBeUndefined();
  });

  it('中断补充渲染为内联子行「你补充」进过程容器；后续 chunk 原位续写同一正文块（方案 A 单块统一，2026-09-30）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    // 单轨：运行时 chunk 携带 turn roundId（宿主透传），续接判定与重放共用「roundId 相等」
    dispatch({ type: 'chunk', content: '正在回答第一段', roundId: 'round-1' });
    const blockBefore = document.querySelector('.msg.assistant') as HTMLElement;
    expect(blockBefore).not.toBeNull();
    // 被打断补充（streaming 中 supplement）→ 过程条目「你补充」：与 question-answer 共用 round-block__input 形态
    dispatch({
      type: 'user',
      text: '补充：不要联网搜索',
      ts: '2026-09-03T04:15:05Z',
      kind: 'supplement',
    });
    const supRow = document.querySelector('.round-block__input') as HTMLElement;
    expect(supRow).not.toBeNull();
    expect(supRow.querySelector('.round-block__input-tag')?.textContent).toBe('You added');
    expect(supRow.textContent).toContain('不要联网搜索');
    // 形态甲：补充条目进过程容器（process-flow），按 ts 归位——不再与 assistant 块消息流平级
    const flow = document.querySelector('.process-flow') as HTMLElement | null;
    expect(flow).not.toBeNull();
    expect(flow?.contains(supRow)).toBe(true);
    // 后续 chunk（同 roundId）→ 原位续写同一正文块（方案 A：打断分段退役，
    // 正文单块连续；补充行在过程区不丢信息）。roundId 护栏：不等则新建，防跨轮串位
    dispatch({ type: 'chunk', content: '好的，按你的要求继续', roundId: 'round-1' });
    const blocks = document.querySelectorAll('.msg.assistant');
    expect(blocks).toHaveLength(1); // 单块：不再拆续接块
    expect(blocks[0]).toBe(blockBefore); // 同一 DOM 节点（原位续写，非重建）
    expect(collectAllBodyText(document.body)).toContain('正在回答第一段');
    expect(collectAllBodyText(document.body)).toContain('按你的要求继续');
  });

  it('跨轮 chunk 护栏：补充后新轮 chunk（roundId 不等）新建正文块，不误挂旧轮活动块', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '第一轮回答', roundId: 'round-1' });
    dispatch({
      type: 'user',
      text: '补充：换个话题',
      ts: '2026-09-03T04:15:05Z',
      kind: 'supplement',
    });
    // 新一轮（roundId 不同，正常经 resetForNewClosedLoop 清活动块后 beginStreaming；
    // 此用例直接以异 roundId chunk 验证护栏本体：不得续写进 round-1 的块）
    dispatch({ type: 'chunk', content: '新轮回答', roundId: 'round-2' });
    const blocks = document.querySelectorAll('.msg.assistant');
    expect(blocks).toHaveLength(2); // 护栏生效：新建而非误挂
    expect(collectAllBodyText(blocks[0] as HTMLElement)).not.toContain('新轮回答');
    expect(collectAllBodyText(blocks[1] as HTMLElement)).toContain('新轮回答');
  });

  it('打断后无续写直接 done：streamingRaw 残留旧文进 finalize，正文完整不丢（2026-09-30 盲区补测）', () => {
    mountChatView();
    // 场景：正文流入 → 补充打断（streamingRaw 保留、流式态结清）→ 内核吸收后直接收尾
    // （补充即为最后输入，无续写 chunk）→ finalize 若清空 streamingRaw 则正文蒸发
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '正在回答第一段', roundId: 'round-1' });
    dispatch({
      type: 'user',
      text: '补充：就此收尾',
      ts: '2026-09-03T04:15:05Z',
      kind: 'supplement',
    });
    // done 前（打断态）：补充行必须在过程容器（flowEl 转正后仍连接）
    const flowBefore = document.querySelector('.process-flow') as HTMLElement | null;
    expect(flowBefore?.textContent).toContain('就此收尾');
    dispatch({ type: 'done', roundId: 'round-1' });
    // 打断前正文必须存活（streamingRaw 保留语义的直接消费场景）
    expect(collectAllBodyText(document.body)).toContain('正在回答第一段');
    // finalize 完成：流式态结清（终态「已完成」）、单块形态；补充行随过程折入折叠块（G31 收敛，rb 文本断言——
    // collectAllBodyText 是正文收集器，折叠块内容不在其范围）
    const body = document.querySelector('.msg.assistant .msg-body') as HTMLElement;
    expect(body.dataset.terminus).toBe('completed');
    expect(document.querySelectorAll('.msg.assistant')).toHaveLength(1);
    const rbText = document.querySelector('details.round-block')?.textContent ?? '';
    expect(rbText).toContain('You added');
    expect(rbText).toContain('就此收尾');
  });

  it('骨架期补充输入（插话/挂起态补充统一）不删骨架：过程容器存活、补充行归位进过程容器（2026-09-30 真机修复）', () => {
    mountChatView();
    // 骨架期（meta 后无 chunk 转正）：过程容器挂在骨架壳内，这是删除/保留语义
    // 真正作用于 DOM 的窗口——旧实现无条件删骨架（真机实证：过程蒸发 + 条目散落
    // 消息流尾 + 内核吸收后投影与本地兜底双份），修复后 user 消息一律不删骨架
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    // 骨架内过程容器 + 已升级工具折叠行（挂起前已完成的工具步骤）
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', args: '{"path":"a.md"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', ok: true, summary: '读取成功' },
      },
    });
    const flowBefore = document.querySelector('.process-flow') as HTMLElement;
    expect(flowBefore).not.toBeNull();

    // 补充输入到达（宿主 interject 入队 / resumeExecution 续跑，webview 渲染语义统一）
    dispatch({
      type: 'user',
      text: '补充：先看配置再改',
      ts: '2026-09-30T12:00:00.000Z',
      kind: 'supplement',
    });
    // 过程容器同一节点（未拆除重建）= 修复断言；旧代码此处骨架被删必挂
    expect(document.querySelector('.process-flow')).toBe(flowBefore);
    // 补充行归位进过程容器（flowEl 保持连接 → 正常路径，无兜底散落到消息流）
    expect(flowBefore.querySelector('.round-block__input')?.textContent).toContain('先看配置再改');
    expect(
      Array.from(document.querySelectorAll('.round-block__input')).filter(
        (el) => !flowBefore.contains(el),
      ),
    ).toHaveLength(0); // 无散落在过程容器外的兜底条目（双份修复断言）
  });

  it('骨架期补充后首个 chunk 复用骨架块续写正文（不新建块、过程容器保持）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', args: '{"path":"a.md"}' },
      },
    });
    const flowBefore = document.querySelector('.process-flow') as HTMLElement;
    dispatch({
      type: 'user',
      text: '补充：换个方向',
      ts: '2026-09-30T12:01:00.000Z',
      kind: 'supplement',
    });
    // 骨架未删（引用保持）→ chunk 走复用分支：正文续进骨架块，过程容器不动
    dispatch({ type: 'chunk', content: '好的，按新方向继续', roundId: 'round-1' });
    expect(document.querySelector('.process-flow')).toBe(flowBefore);
    expect(flowBefore.contains(flowBefore.querySelector('.round-block__input')!)).toBe(true);
    // 单块续写：骨架块即正文块，无第二个 assistant 块
    expect(document.querySelectorAll('.msg.assistant')).toHaveLength(1);
    expect(collectAllBodyText(document.body)).toContain('按新方向继续');
  });

  it('连续补充各自独立成块：每颗钉子独立折叠块、无「补充 N 条」合并（2026-09-09 剪枝定案）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '正在回答', roundId: 'round-1' });
    // 同轮连续两条补充（运行时：roundId 均未回填，历史上会误合并成「你补充 N 条」）
    dispatch({ type: 'user', text: '补充：先看配置', ts: 't1', kind: 'supplement', roundId: '' });
    dispatch({ type: 'user', text: '补充：再看日志', ts: 't2', kind: 'supplement', roundId: '' });
    const supRows = Array.from(
      document.querySelectorAll<HTMLElement>('.round-block__input'),
    ).filter((el) =>
      el.querySelector('.round-block__input-tag')?.textContent?.startsWith('You added'),
    );
    // 两颗钉子独立成块：不合并、无「你补充了 N 条」标签、各自含完整内容
    expect(supRows).toHaveLength(2);
    expect(supRows[0]!.textContent).toContain('先看配置');
    expect(supRows[1]!.textContent).toContain('再看日志');
    expect(supRows[0]!.querySelector('.round-block__input-tag')?.textContent).toBe('You added');
    expect(supRows[1]!.querySelector('.round-block__input-tag')?.textContent).toBe('You added');
  });

  it('骨架期补充（正文未开即 supplement）→ 后续同轮 chunk 必须开启正文块渲染（2026-09-22 实证回归）', () => {
    mountChatView();
    // 发送第一问：骨架期（meta 先到建骨架，正文流未开始，streamingActive=false）
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    // 马上补充输入（host handleSend interject 分支：post user(supplement) 先行上屏）
    dispatch({
      type: 'user',
      text: '补充：先做第一步',
      ts: '2026-09-03T04:16:00Z',
      kind: 'supplement',
    });
    // 内核同轮续接（_handleInterrupt 注入同 roundId），正文 chunk 续至
    dispatch({ type: 'chunk', content: '好的，已按补充继续：第一步完成', roundId: 'round-1' });
    dispatch({ type: 'done' });
    const bodyTexts = Array.from(
      document.querySelectorAll<HTMLElement>('.msg.assistant .msg-body'),
    ).map((b) => b.textContent ?? '');
    // 补充后的正文必须渲染（退化时无任何 assistant 正文块，UI 视觉卡在「吸收补充」）
    expect(bodyTexts.join('')).toContain('第一步完成');
  });

  it('真实 IO 时序：骨架期补充后过程事件交错再正文续接（round-1790065416420 实证，2026-09-22）', () => {
    mountChatView();
    // ① 发送第一问：meta（骨架建立）
    dispatch({
      type: 'process_event',
      event: {
        type: 'meta',
        seq: 3,
        ts: '',
        payload: { role: '共鸣小说家', llm: 'mimo-v2.6-pro' },
      },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 4, ts: '', payload: { phase: 'llm_calling' } },
    });
    // ② 马上补充（supplement 上屏，删除骨架）
    dispatch({
      type: 'user',
      text: '其实就是上一轮的结论',
      ts: '2026-09-22T08:23:48.977Z',
      kind: 'supplement',
    });
    // ③ 补充后过程事件交错（narrate/tool/thought 先到，同轮）
    dispatch({
      type: 'process_event',
      event: { type: 'narrate', seq: 65, ts: '', payload: { content: '我先查一下，请稍候' } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 66,
        ts: '',
        payload: { toolCallId: 'c1', name: 'search_project', args: '{}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 69,
        ts: '',
        payload: { toolCallId: 'c1', name: 'search_project', ok: true, summary: '未命中' },
      },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 70, ts: '', payload: { phase: 'llm_calling' } },
    });
    // ④ 正文 chunk 同轮续接（长回答，多段）
    dispatch({
      type: 'chunk',
      content: '好，那就直说——**有道理，但只对了一半**。',
      roundId: 'round-1790065416420',
    });
    dispatch({
      type: 'chunk',
      content: '先定内核，种子才找得对。',
      roundId: 'round-1790065416420',
    });
    dispatch({ type: 'done' });
    // 补充后的正文必须实时渲染（30 秒空洞期间用户看到的是"卡住"的根因即此处断链）
    const bodyTexts = Array.from(
      document.querySelectorAll<HTMLElement>('.msg.assistant .msg-body'),
    ).map((b) => b.textContent ?? '');
    expect(bodyTexts.join('')).toContain('只对了一半');
  });

  it('D3 单轨：运行时 qa 回答后 resume，骨架为普通第 2 段块（无续接视觉，2026-09-21 剪枝：补充卡片已分隔）', () => {
    mountChatView();
    // 第一段回答（提问，roundId=round-1）：骨架复用分支记 lastAssistantRoundId
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '需要先确认哪个方案？', roundId: 'round-1' });
    // 用户回答（question-answer，带提问原文——运行时同构：host 透出 question，渲染「问」回顾行）
    dispatch({
      type: 'user',
      text: '选A',
      ts: 't2',
      kind: 'question-answer',
      roundId: 'round-1',
      question: '需要先确认哪个方案？',
    });
    const qaRows = document.querySelectorAll('.round-block__input');
    expect(qaRows.length).toBeGreaterThanOrEqual(1);
    // 提问明文在条目内（.round-block__input-q 回顾行 + 内容行）：trae work 形态，问答对可回看
    const askRow = document.querySelector('.round-block__input-q') as HTMLElement;
    expect(askRow).not.toBeNull();
    expect(askRow.textContent).toContain('需要先确认哪个方案？');
    expect(askRow.textContent).toContain('Q');
    // resumeExecution → 新 runFlow 的 meta → resumePending 分支建续接骨架：
    // 续接视觉整体退役——骨架是普通第 2 段块（无 is-continued / 无 chip），
    // 补充/问答内容已由独立交互条目行（.round-block__input）上屏分隔
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 2, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    const blocks = document.querySelectorAll('.msg.assistant');
    expect(blocks).toHaveLength(2);
    const skeleton = blocks[1] as HTMLElement;
    expect(skeleton.classList.contains('is-continued')).toBe(false);
    expect(skeleton.querySelector('.msg-ai-label__cont')).toBeNull();
    // 骨架挂在消息流 assistant 链尾（[块A] → [块B]；交互条目在过程容器内，不参与消息流兄弟链）
    expect((blocks[0] as HTMLElement).nextElementSibling).toBe(skeleton);
    // 首个 chunk（同 roundId）→ flowShellEl 复用骨架，正文流入第 2 段块
    dispatch({ type: 'chunk', content: '好，开始执行方案A', roundId: 'round-1' });
    const continued = document.querySelectorAll('.msg.assistant')[1] as HTMLElement;
    expect(continued).toBe(skeleton);
    expect(collectAllBodyText(continued)).toContain('开始执行方案A');
  });

  it('运行时暂停（paused）光标切挂起态「已暂停」：提问后暂停块不再呼吸运行态', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '需要先确认哪个方案？', roundId: 'round-1' });
    const body = document.querySelector('.msg.assistant .msg-body') as HTMLElement;
    expect(body.dataset.status).toBe('answering'); // 暂停前运行态亮
    dispatch({ type: 'paused' });
    expect(body.dataset.status).toBe('paused'); // 暂停即静态挂起态（半截正文保留，不撒谎运行态）
  });

  it('运行时 resume meta：续跑保留平铺容器锚点，不复制第二个运行时容器', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '需要先确认哪个方案？', roundId: 'round-1' });
    const flow0 = document.querySelector('.process-flow') as HTMLElement;
    expect(flow0).not.toBeNull();
    expect(flow0.closest('.msg.assistant')).toBe(document.querySelectorAll('.msg.assistant')[0]);
    // 用户回答 → resumePending 置位
    dispatch({ type: 'user', text: '选A', ts: 't2', kind: 'question-answer', roundId: 'round-1' });
    // resume 新 runFlow 的 meta（同闭环续跑）→ 不重置锚点：平铺容器仍只有一个、留在首块
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 2, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    const flow1s = document.querySelectorAll('.process-flow');
    expect(flow1s).toHaveLength(1);
    expect(flow1s[0].closest('.msg.assistant')).toBe(
      document.querySelectorAll('.msg.assistant')[0],
    );
    // 续接骨架不挂第二个容器
    const blocks = document.querySelectorAll('.msg.assistant');
    expect(blocks).toHaveLength(2);
    expect(blocks[1].querySelector('.process-flow')).toBeNull();
  });

  it('UX-9 B：重放同 roundId 两段 AI（assistantLog + final）同容器连续，无续接视觉（2026-09-21 剪枝）', () => {
    mountChatView();
    // 普通新闭环用户输入（重置上轮同环判定）
    // 两轮整批由单条 turn_update(replay:true) 承载——前序段 + 交互行 + final 均收进各自的 RoundView
    dispatchReplayMany([
      makeRound({
        id: 'round-1',
        user: { content: '任务A', ts: 't1' },
        assistantLog: [{ content: '需要先确认哪个方案？', ts: 't2' }],
        interactiveInputs: [{ content: '选方案A', ts: 't3', kind: 'question-answer' }],
        // 最终回答（同 roundId）→ 第 2 段（同容器连续，无续接视觉标记）
        assistantMessage: { content: '好，开始执行方案A', ts: 't4' },
        status: 'complete',
      }),
      makeRound({
        // 下一轮（新 roundId）→ 同样无续接视觉
        id: 'round-2',
        user: { content: '任务B', ts: 't5' },
        assistantMessage: { content: '回答B', ts: 't6' },
        status: 'complete',
      }),
    ]);
    const blocks = document.querySelectorAll('.msg.assistant');
    // 两轮整批渲染——round-1 前序段 + final、round-2 final 共 3 块（分开 dispatch 中间态才是 2 块）
    expect(blocks).toHaveLength(3);
    expect((blocks[0] as HTMLElement).classList.contains('is-continued')).toBe(false);
    expect((blocks[1] as HTMLElement).classList.contains('is-continued')).toBe(false);
    expect((blocks[1] as HTMLElement).querySelector('.msg-ai-label__cont')).toBeNull();
    // 下一轮（新 roundId）→ 同样无续接视觉（已在同一条 turn_update 的 rounds[1] 渲染）
    const blocks2 = document.querySelectorAll('.msg.assistant');
    expect((blocks2[2] as HTMLElement).classList.contains('is-continued')).toBe(false);
  });

  it('BUBBLE-MERGE-1 DOM 因果链：助手形态同轮两段同容器、相邻、都是直接子 assistant 段（CSS 选择器能命中）', () => {
    // 11-21 真机订正：首版只验 CSS 文本（圆角/内距）⇒ 宽度变量未被覆盖，真机仍两块。
    // 本测试锁 DOM 侧因果链：只有「.round-group > .msg.assistant + .msg.assistant」结构成立，
    // assistantFormView 里的 stretch 规则才真实命中。jsdom 不算样式 ⇒ 几何等宽由规则链守卫
    // （圆角+内距+stretch+同一 85% 上限）与本结构断言共同保证，真机仍为最终判据。
    mountChatView('assistant');
    dispatchReplayMany([
      makeRound({
        id: 'round-merge',
        user: { content: '继续追加：用100字介绍你自己', ts: 't1' },
        assistantLog: [
          { content: '派给《5+9加法计算》：继续追加：用100字左右介绍你自己。', ts: 't2' },
        ],
        assistantMessage: {
          content: '追问已完成，它交付的自我介绍要点是：自称是基于 memora。',
          ts: 't3',
        },
        status: 'complete',
      }),
    ]);
    const groups = document.querySelectorAll('.round-group');
    expect(groups).toHaveLength(1);
    const direct = [...groups[0].children].filter(
      (el) =>
        (el as HTMLElement).classList.contains('msg') &&
        (el as HTMLElement).classList.contains('assistant'),
    ) as HTMLElement[];
    expect(direct).toHaveLength(2);
    // 相邻：第一段 nextElementSibling 就是第二段（中间无会话卡/交互行插入）
    expect(direct[0].nextElementSibling).toBe(direct[1]);
    // 两段文本 = 前序段 + final（复制链仍读这两段原文，本测试不改数据）
    expect(direct[0].dataset.rawText).toContain('派给');
    expect(direct[1].dataset.rawText).toContain('追问已完成');
  });

  it('UX-9 C：question-answer 渲染为过程条目行（运行时进 process-flow，即时可见，2026-09-17 形态甲）', () => {
    mountChatView();
    beginRound(); // meta + chunk：骨架建块并挂载过程平铺容器（process-flow）
    // 用户对提问的回答 → 过程条目「你答：xxx」按 ts 插入 process-flow（对应 step 分组）
    dispatch({
      type: 'user',
      text: '选方案A',
      ts: '2026-09-03T03:15:05Z',
      kind: 'question-answer',
      roundId: 'round-1',
    });
    const qa = document.querySelector('.round-block__input') as HTMLElement;
    expect(qa).not.toBeNull();
    expect(qa.querySelector('.round-block__input-row .round-block__input-tag')?.textContent).toBe(
      'You answered',
    );
    expect(
      qa.querySelector('.round-block__input-row .round-block__input-text')?.textContent,
    ).toContain('选方案A');
    // 形态甲：QA 条目进过程容器（process-flow），按 ts 归位——运行时即时可见（硬约束）
    const flow = document.querySelector('.process-flow') as HTMLElement | null;
    expect(flow).not.toBeNull();
    expect(flow?.contains(qa)).toBe(true);
    // 运行时无大折叠壳（QA 在平铺容器内，非 round-block 折叠内部）
    expect(document.querySelector('.round-block')).toBeNull();
  });

  it('G26：重放 question-answer 携带 question/options → 先渲染只读「问」回顾行再「你答」', () => {
    mountChatView();
    dispatch({ type: 'user', text: '任务A', ts: 't1', roundId: 'round-1' });
    dispatch({ type: 'assistant', text: '需要先确认哪个文件？', ts: 't2', roundId: 'round-1' });
    dispatch({
      type: 'user',
      text: '读 probe.txt',
      ts: 't3',
      roundId: 'round-1',
      kind: 'question-answer',
      question: '你想读哪个文件？',
      options: ['probe.txt', 'config.json'],
    });
    // 形态甲：问行+答行合并为单条目（.round-block__input），重放进 round-block details
    const qRows = Array.from(document.querySelectorAll<HTMLElement>('.round-block__input'));
    expect(qRows).toHaveLength(1); // 单条目 = 问回顾行 + 你答行
    const entry = qRows[0]!;
    const askRow = entry.querySelector('.round-block__input-q') as HTMLElement;
    expect(askRow).not.toBeNull();
    expect(askRow.querySelector('.round-block__input-tag')?.textContent).toBe('Q');
    expect(askRow.querySelector('.round-block__input-text')?.textContent).toContain(
      '你想读哪个文件？',
    );
    expect(askRow.querySelector('.round-block__input-opts')?.textContent).toContain('probe.txt');
    // 阅读序：条目内问回顾行在前、内容行紧随其后
    expect(
      entry.querySelector('.round-block__input-row .round-block__input-tag')?.textContent,
    ).toBe('You answered');
    expect(
      entry.querySelector('.round-block__input-row .round-block__input-text')?.textContent,
    ).toContain('读 probe.txt');
  });

  it('G26：无 question 的 question-answer（运行时/旧数据）不渲染回顾行，退化为现状', () => {
    mountChatView();
    dispatch({ type: 'user', text: '问题', ts: 't1' });
    dispatch({ type: 'assistant', text: '回答', ts: 't2' });
    dispatch({ type: 'user', text: '选A', ts: 't3', kind: 'question-answer', roundId: 'round-1' });
    const qRows = document.querySelectorAll('.round-block__input');
    expect(qRows).toHaveLength(1); // 仅「你答」行
    expect(document.querySelector('.round-block__input-q')).toBeNull();
    expect(document.querySelector('.round-block__input-opts')).toBeNull();
  });

  it('UX-9 C 兜底：无 assistant 锚点时 qa 内联子行落消息流，不丢失', () => {
    mountChatView();
    dispatch({ type: 'user', text: '问题', ts: 't1' });
    dispatch({ type: 'assistant', text: '回答', ts: 't2' }); // 无过程事件 → 无 round-block
    dispatch({ type: 'user', text: '补充说明', ts: 't3', kind: 'question-answer' });
    const qa = document.querySelector('.round-block__input') as HTMLElement;
    expect(qa).not.toBeNull();
    expect(qa.textContent).toContain('补充说明');
  });

  it('UX-9 重放路径：重放轮 + 前序段 + qa 内联子行、final 为同容器第 2 段（2026-09-21 剪枝，无续接视觉）', () => {
    mountChatView();
    // 主输入 → 整批过程事件（含 meta）→ 提问前序段
    // 整批 processEvents + 前序段 + 交互行 + final 由单条 turn_update 承载
    dispatchReplay(
      makeRound({
        id: 'round-1',
        user: { content: '帮我做方案', ts: 't1' },
        processEvents: [
          { type: 'meta', seq: 1, ts: 't1', payload: { role: '文档设计师', llm: 'deepseek-chat' } },
          {
            type: 'metrics',
            seq: 2,
            ts: 't2',
            payload: {
              durationMs: 3000,
              tokenIn: 10,
              tokenOut: 20,
              toolFailureCount: 0,
              success: true,
            },
          },
        ],
        assistantLog: [{ content: '你倾向哪个方案？', ts: 't2' }],
        // 用户回答 → 内联子行（插在前序段之后、final 之前）
        interactiveInputs: [{ content: '选方案A', ts: 't3', kind: 'question-answer' }],
        // 最终回答 → 同环续接
        assistantMessage: { content: '好的，按方案A继续', ts: 't4' },
        status: 'complete',
      }),
    );
    const qa = document.querySelector('.round-block__input') as HTMLElement;
    expect(qa).not.toBeNull();
    expect(qa.textContent).toContain('选方案A');
    // A/B：前序段与 final 同 roundId → 同容器第 2 段（无续接视觉）；无打断轮不出现「补充」子行
    const blocks = document.querySelectorAll('.msg.assistant');
    expect(blocks).toHaveLength(2);
    expect((blocks[1] as HTMLElement).classList.contains('is-continued')).toBe(false);
    expect((blocks[1] as HTMLElement).querySelector('.msg-ai-label__cont')).toBeNull();
    // 仅「补充」tag 不存在（本轮是 qa 回答，不渲染 supplement 子行）；「你答」子行仍应在
    const supplementRows = Array.from(
      document.querySelectorAll<HTMLElement>('.round-block__input'),
    ).filter((el) => el.querySelector('.round-block__input-tag')?.textContent === 'You added');
    expect(supplementRows).toHaveLength(0);
    // 有 round-block 时 QA 最终折入任务折叠块
    // （平铺会污染两段式）——qa 行收进 .round-block__details 内
    const roundBlock = document.querySelector('.round-block') as HTMLElement;
    expect(roundBlock).not.toBeNull();
    const qaInsideBlock = roundBlock.querySelector('.round-block__input');
    expect(qaInsideBlock).not.toBeNull();
    expect(qaInsideBlock!.textContent).toContain('选方案A');
    // 消息流层面干净：assistant 前序段与续接 final 直接相邻（两段式：折叠块 + 纯文字报告）
    expect((blocks[0] as HTMLElement).nextElementSibling).toBe(blocks[1]);
    // 折叠块收起态摘要含「你答×1」
    expect(document.querySelector('.round-block__stats')?.textContent).toContain('You answered×1');
  });

  it('形态甲回归：纯 QA 轮重放（有过程事件 + 无前序段）问答条目收进折叠块、不散落消息流（round-1789642310661 复现）', () => {
    mountChatView();
    // 主输入 → 整批过程事件 → 提问回答×3（无 assistantLog）→ 最终回答，全部收进单条 turn_update
    dispatchReplay(
      makeRound({
        id: 'round-1',
        user: { content: '把上述问题使用ask工具提问我', ts: 't1' },
        processEvents: [
          {
            type: 'meta',
            seq: 1,
            ts: 't1',
            payload: { role: '白话方案设计师', llm: 'mimo-v2.5-pro' },
          },
          { type: 'thinking', seq: 2, ts: 't1.1', payload: { phase: 'llm_calling' } },
          { type: 'narrate', seq: 3, ts: 't1.2', payload: { content: '提问中…' } },
          {
            type: 'metrics',
            seq: 4,
            ts: 't2',
            payload: {
              durationMs: 3000,
              tokenIn: 10,
              tokenOut: 20,
              toolFailureCount: 0,
              success: true,
            },
          },
        ],
        interactiveInputs: [
          {
            content: '互动性——用户能参与影响故事走向',
            ts: 't2.1',
            kind: 'question-answer',
            question: 'Q1：核心价值是什么？',
          },
          {
            content: '内容平台——让读者来读',
            ts: 't2.2',
            kind: 'question-answer',
            question: 'Q2：创作工具还是内容平台？',
          },
          { content: '专业作者/签约作者', ts: 't2.3', kind: 'question-answer' },
        ],
        assistantMessage: { content: '基于已回答的三个问题，最终回答…', ts: 't3' },
        status: 'complete',
      }),
    );
    // 问答条目全部收进折叠块 details 内（与运行时 finalize 合并流重建一致）
    const roundBlock = document.querySelector('.round-block') as HTMLElement;
    expect(roundBlock).not.toBeNull();
    const inputsInBlock = roundBlock.querySelectorAll('.round-block__details .round-block__input');
    expect(inputsInBlock).toHaveLength(3);
    expect(inputsInBlock[0]!.textContent).toContain('互动性');
    expect(inputsInBlock[1]!.textContent).toContain('内容平台');
    expect(inputsInBlock[2]!.textContent).toContain('专业作者');
    // 消息流层无残留：折叠块 details 在 #messages 子树内，故用直接子元素 `:scope >` 判定
    // （fallback 条目若作 #messages 直子，会散落在用户提问与最终回答之间（坑））
    const messages = document.getElementById('messages') as HTMLElement;
    expect(messages.querySelectorAll(':scope > .round-block__input')).toHaveLength(0);
    // 收起态摘要含「你答×3」
    expect(roundBlock.querySelector('.round-block__stats')?.textContent).toContain(
      'You answered×3',
    );
  });

  it('ASK-MULTI-Q-1 漏网面：重放同批 N 条共享 ms 级 ts 仍逐条渲染（去重键=身份非时间，2026-10-30 真机实锤）', () => {
    mountChatView();
    // 内核 runResume 整组原子落 N 条 ⇒ 同批共享同一 ts（真机 round 同刻 2026-10-30T10:22:03.705Z 形态）
    dispatchReplay(
      makeRound({
        id: 'round-batch',
        user: { content: '把上述问题使用ask工具提问我', ts: 't1' },
        processEvents: [
          { type: 'meta', seq: 1, ts: 't1', payload: { role: 'AI', llm: 'm' } },
          { type: 'narrate', seq: 2, ts: 't1.1', payload: { content: '提问中…' } },
        ],
        interactiveInputs: [
          {
            content: 'TypeScript',
            ts: 't2',
            kind: 'question-answer',
            question: 'Q1：编程语言？',
          },
          { content: 'Asia/Shanghai', ts: 't2', kind: 'question-answer', question: 'Q2：时区？' },
        ],
        assistantMessage: { content: '已记录', ts: 't3' },
        status: 'complete',
      }),
    );
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(rb).not.toBeNull();
    // 同 ts 双条不得被当「双轨重复」吃掉（按 ts 去重此处只得 1 条 = 真机丢条形态）
    const inputs = rb.querySelectorAll('.round-block__details .round-block__input');
    expect(inputs).toHaveLength(2);
    expect(inputs[0]!.textContent).toContain('TypeScript');
    expect(inputs[1]!.textContent).toContain('Asia/Shanghai');
    // 统计循环同源换键：你答×2（按 ts 去重会只数 1）
    expect(rb.querySelector('.round-block__stats')?.textContent).toContain('You answered×2');
  });

  it('重放跨轮 supplement 不合并：各 roundId 补充独立成行（2026-09-07 跨轮合并 bug 修复）', () => {
    mountChatView();
    // 两轮问答，各带一条 supplement（重放时序：user → 中间段supp → 最终回答）
    // 第一轮
    dispatch({ type: 'user', text: '第一轮问题', ts: 't1', roundId: 'r1' });
    dispatch({ type: 'user', text: '第一轮补充', ts: 't2', roundId: 'r1', kind: 'supplement' });
    dispatch({ type: 'assistant', text: '第一轮回答', ts: 't3', roundId: 'r1' });
    // 第二轮（无 setStatus 变化，模拟重放路径——_lastInterruptDivider 若残留会误并入第一轮行（坑））
    dispatch({ type: 'user', text: '第二轮问题', ts: 't4', roundId: 'r2' });
    dispatch({ type: 'user', text: '第二轮补充', ts: 't5', roundId: 'r2', kind: 'supplement' });
    dispatch({ type: 'assistant', text: '第二轮回答', ts: 't6', roundId: 'r2' });

    // 两轮补充各自独立成行（tag=你补充），不跨轮合并成「你补充了 2 条」
    const supplementRows = Array.from(
      document.querySelectorAll<HTMLElement>('.round-block__input'),
    ).filter((el) =>
      el.querySelector('.round-block__input-tag')?.textContent?.startsWith('You added'),
    );
    expect(supplementRows).toHaveLength(2);
    // 各含自己的补充内容（第二轮没并进第一轮）
    expect(supplementRows[0]!.textContent).toContain('第一轮补充');
    expect(supplementRows[1]!.textContent).toContain('第二轮补充');
    expect(supplementRows[1]!.querySelector('.round-block__input-tag')?.textContent).toBe(
      'You added',
    ); // 非「你补充了 2 条」
  });

  it('A 容器化：同 roundId 的 assistant 段收进同一 .round-group（平铺归组 + 容器级 footer）', () => {
    mountChatView();
    // 同 roundId 的前序段 + final 收进单条 turn_update.rounds[0]（同容器归组由同一 id 保证）
    dispatchReplay(
      makeRound({
        id: 'round-1',
        user: { content: '帮我做方案', ts: 't1' },
        assistantLog: [{ content: '你倾向哪个方案？', ts: 't2' }],
        assistantMessage: { content: '好的，按方案A继续', ts: 't4' },
        status: 'complete',
      }),
    );
    // 同 roundId → 单个 .round-group 容器，两段平铺归组 + 容器级 footer
    const groups = document.querySelectorAll('.round-group');
    expect(groups).toHaveLength(1);
    const g = groups[0] as HTMLElement;
    expect(g.querySelectorAll('.msg.assistant')).toHaveLength(2);
    expect(g.querySelector('.round-group__footer')).not.toBeNull();
    // 结构：段全部位于容器内，footer 恒居容器底部（段不会压到 footer 之后）
    const kids = Array.from(g.children);
    const footIdx = kids.findIndex((c) => c.classList.contains('round-group__footer'));
    expect(footIdx).toBe(kids.length - 1);
    const segIdx = kids.findIndex((c) => c.classList.contains('msg'));
    expect(segIdx).toBeGreaterThanOrEqual(0);
    expect(segIdx).toBeLessThan(footIdx);
    // 用户主提问在容器外（消息流气泡），与 AI 作答链上下衔接
    const userWrap = g.previousElementSibling as HTMLElement;
    expect(userWrap.classList.contains('msg-wrapper')).toBe(true);
  });

  it('A 容器化：容器级 footer 复制 = 用户提问 + 各段报告正文（rawText 原文直取）', () => {
    mountChatView();
    // jsdom 无 navigator.clipboard，注入 writeText mock 捕获复制内容
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    // 同 roundId 的前序段 + final 收进单条 turn_update.rounds[0]
    dispatchReplay(
      makeRound({
        id: 'round-1',
        user: { content: '帮我做方案', ts: 't1' },
        assistantLog: [{ content: '你倾向哪个方案？', ts: 't2' }],
        assistantMessage: { content: '好的，按方案A继续', ts: 't4' },
        status: 'complete',
      }),
    );
    const copyBtn = document.querySelector(
      '.round-group__footer .msg-copy-icon',
    ) as HTMLButtonElement;
    copyBtn.click();
    const copied = writeText.mock.calls[0]?.[0] ?? '';
    // 整链 = 用户提问 + 各段原文（提问在先、段按序拼接，rawText 直取不剥离）
    expect(copied).toContain('帮我做方案');
    expect(copied).toContain('你倾向哪个方案？');
    expect(copied).toContain('好的，按方案A继续');
    // 拼接顺序：提问在前、回答段在后
    expect(copied.indexOf('帮我做方案')).toBeLessThan(copied.indexOf('好的，按方案A继续'));
  });

  it('A 容器化：整链复制直取各段 rawText 原文（不剥离、不改写，溯源完整）', () => {
    mountChatView();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    // M5b-3：同 roundId 的前序段 + final 收进单条 turn_update.rounds[0]
    dispatchReplay(
      makeRound({
        id: 'round-1',
        user: { content: '帮我做方案', ts: 't1' },
        assistantLog: [{ content: '先确认倾向。\n采用方案A', ts: 't2' }],
        assistantMessage: { content: '好的，按方案A继续', ts: 't4' },
        status: 'complete',
      }),
    );
    const copyBtn = document.querySelector(
      '.round-group__footer .msg-copy-icon',
    ) as HTMLButtonElement;
    copyBtn.click();
    const copied = writeText.mock.calls[0]?.[0] ?? '';
    expect(copied).toContain('先确认倾向。');
    expect(copied).toContain('采用方案A');
    expect(copied).toContain('好的，按方案A继续');
  });

  it('narrate 过程事件渲染为独立父块（建议 A），每段叙述一个可折叠父块', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'narrate',
        seq: 2,
        ts: '',
        payload: { content: '让我先查看项目结构和所有文档' },
      },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'narrate', seq: 3, ts: '', payload: { content: '现在逐一读取它们的内容' } },
    });
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(rb).not.toBeNull();
    // 每段叙述 = 一个独立 .round-block__narrate 父块（建议 A：无「过程叙述」独立小节标题）
    const rows = rb.querySelectorAll('.round-block__narrate') as NodeListOf<HTMLDetailsElement>;
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('让我先查看项目结构和所有文档');
    expect(rows[1].textContent).toContain('现在逐一读取它们的内容');
  });

  it('扁平化：narrate 纯文本行与 tool 折叠行按 seq 平铺 details 顶层（2026-09-04；narrate 直显形态 2026-10-05）', () => {
    mountChatView();
    beginRound();
    // 第一段叙述 → 一个搜索工具
    dispatch({
      type: 'process_event',
      event: { type: 'narrate', seq: 2, ts: '', payload: { content: '我先搜索相关资料' } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't1', name: 'web_search', args: '{"query":"A"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 4,
        ts: '',
        payload: { toolCallId: 't1', name: 'web_search', ok: true, summary: '结果A' },
      },
    });
    // 第二段叙述 → 一个读取工具
    dispatch({
      type: 'process_event',
      event: { type: 'narrate', seq: 5, ts: '', payload: { content: '再读取文档' } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 6,
        ts: '',
        payload: { toolCallId: 't2', name: 'read_file', args: '{"path":"x.md"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 7,
        ts: '',
        payload: { toolCallId: 't2', name: 'read_file', ok: true, summary: '内容' },
      },
    });
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    const narrates = rb.querySelectorAll('.round-block__narrate') as NodeListOf<HTMLElement>;
    const tools = rb.querySelectorAll('.round-block__tool') as NodeListOf<HTMLDetailsElement>;
    expect(narrates).toHaveLength(2);
    expect(tools).toHaveLength(2);
    // 扁平化：工具行不再嵌套进 narrate（narrate 内部无 .round-block__tool）
    const nested = rb.querySelectorAll('.round-block__narrate .round-block__tool');
    expect(nested).toHaveLength(0);
    // 严格时序：details 顶层子元素按 seq 交错平铺 narrate(2) → tool t1(3) → narrate(5) → tool t2(6)
    const childSeq = Array.from(rb.querySelector('.round-block__details')!.children)
      .filter(
        (el) =>
          el.classList.contains('round-block__narrate') ||
          el.classList.contains('round-block__tool'),
      )
      .map((el) => (el as HTMLElement).dataset.seq);
    expect(childSeq).toEqual(['2', '3', '5', '6']);
    // narrate 与 tool 各自保留原展现（叙述文本 / 工具名与状态）
    expect(narrates[0].textContent).toContain('我先搜索相关资料');
    expect(narrates[1].textContent).toContain('再读取文档');
    expect(tools[0].dataset.toolCallId).toBe('t1');
    expect(tools[1].dataset.toolCallId).toBe('t2');
    expect(tools[0].textContent).toContain('Web search: A (Succeeded)');
    expect(tools[1].textContent).toContain('Read file: x.md (Succeeded)');
  });

  it('运行中与收尾 narrate 同构纯文本冒号行（2026-10-05 形态统一：details+双份消费已废）', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: { type: 'narrate', seq: 2, ts: '', payload: { content: '我先搜索相关资料' } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't1', name: 'web_search', args: '{"query":"A"}' },
      },
    });
    // 运行中（v1.8 平铺）：narrate = 平铺文本行（非折叠），以「：」结尾，后接工具折叠行
    const flow = document.querySelector('.process-flow') as HTMLElement;
    expect(flow).not.toBeNull();
    expect(document.querySelector('.round-block')).toBeNull(); // 运行时无大折叠壳
    const narrate = flow.querySelector('.process-flow__narrate') as HTMLElement;
    expect(narrate).not.toBeNull();
    // 叙述冒号形态：代码只持英文源键 `{0}:`（默认语言下为 ASCII 冒号；zh 全角冒号由译文给）
    expect(narrate.textContent).toBe('我先搜索相关资料:');
    const toolRow = flow.querySelector('.round-block__tool') as HTMLDetailsElement;
    expect(toolRow).not.toBeNull();
    expect(toolRow.dataset.toolCallId).toBe('t1');
    // 阅读序：narrate 平铺行在工具折叠行之前（叙述冒号 → 工具块的序；phase 若存在居首）
    const phaseFirst = flow.children[0]?.classList.contains('process-flow__phase') ?? false;
    if (phaseFirst) expect(flow.children[1]).toBe(narrate);
    else expect(flow.children[0]).toBe(narrate);
    expect(narrate.nextElementSibling).toBe(toolRow);
    dispatch({
      type: 'tool_result',
      seq: 4,
      ts: '',
      payload: { toolCallId: 't1', name: 'web_search', ok: true, summary: '结果A' },
    });
    dispatch({ type: 'done' });
    // 收尾（finalize 全量重建 + flow 移除）：narrate 保持纯文本直显（流式/收尾同构，
    // 不再折叠收起——轮结束瞬间形态突变 + summary/body 双份消费已废）
    const rb = document.querySelector('.round-block') as HTMLDetailsElement;
    expect(rb).not.toBeNull();
    expect(document.querySelector('.process-flow')).toBeNull(); // 平铺容器已移除
    const narrateRow = rb.querySelector('.round-block__narrate') as HTMLElement;
    expect(narrateRow).not.toBeNull();
    expect(narrateRow.tagName).toBe('DIV'); // 非折叠 details
    // 冒号形态与运行时一致（B9-B 起走 l10n 源键 '{0}:'；测试无 zh bundle ⇒ 断言英文源键形态）
    expect(narrateRow.textContent).toBe('我先搜索相关资料:');
  });

  it('策略拦截（blocked）工具行显示「已拦截」并默认展开，不冒充成功/失败（2026-09-02 第三态）', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: { toolCallId: 't1', name: 'web_search', args: '{"query":"A"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 3,
        ts: '',
        payload: {
          toolCallId: 't1',
          name: 'web_search',
          ok: false,
          blocked: true,
          summary: '[SEARCH_LIMIT_REACHED] 已达上限',
        },
      },
    });
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    const row = rb.querySelector<HTMLDetailsElement>('.round-block__tool[data-tool-call-id="t1"]');
    expect(row).not.toBeNull();
    // 状态标签为「已拦截」而非「成功/失败」；拦截即展开（拒绝文案应直接可见，与失败同纪律）
    expect(row!.textContent).toContain('Blocked');
    expect(row!.open).toBe(true);
  });

  it('TS-11 已拦截工具行不带 is-tool-running（拦截即终态，非进行中）', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: { toolCallId: 't1', name: 'web_search', args: '{"query":"A"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't1', name: 'web_search', ok: false, blocked: true, summary: 'x' },
      },
    });
    dispatch({ type: 'done' });
    const row = document.querySelector('.round-block__tool') as HTMLDetailsElement;
    expect(row.classList.contains('is-tool-running')).toBe(false);
  });
});

describe('TS-11 工具执行实时态（2026-09-02 用户实测消缺落地）', () => {
  function beginRound(): void {
    dispatch({
      type: 'process_event',
      event: {
        type: 'meta',
        seq: 1,
        ts: '',
        payload: { role: '文档设计师', llm: 'deepseek-chat' },
      },
    });
    dispatch({ type: 'chunk', content: '正文' });
  }

  it('TS-11a 相位行联动：tool_start → 「正在执行：写入文件」叙述，tool_result → 回落 thinking 相位', () => {
    mountChatView();
    beginRound();
    // 先有 thinking（LLM 调用相位）
    dispatch({
      type: 'process_event',
      event: { type: 'thinking', seq: 2, ts: '', payload: { phase: 'llm_calling' } },
    });
    // 工具开始执行：相位行切「正在执行」行动叙述（toolActionLabel 复用），is-tool 态
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't1', name: 'write_file', args: '{"path":"b.md"}' },
      },
    });
    let phaseRow = document.querySelector('.process-flow__phase') as HTMLElement;
    expect(phaseRow).not.toBeNull();
    expect(phaseRow.textContent).toBe('Running: Write file: b.md');
    expect(phaseRow.classList.contains('is-tool')).toBe(true);
    // 工具完成：相位行回落最新 thinking（调用模型中…），移除 is-tool 态
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 4,
        ts: '',
        payload: { toolCallId: 't1', name: 'write_file', ok: true, summary: 'ok' },
      },
    });
    phaseRow = document.querySelector('.process-flow__phase') as HTMLElement;
    expect(phaseRow.textContent).toContain('Calling model');
    expect(phaseRow.classList.contains('is-tool')).toBe(false);
  });

  it('TS-11a 多工具并行：最新未完成工具为相位主体，逐完成回落（无 thinking 时安全移除）', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', args: '{"path":"a.md"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't2', name: 'write_file', args: '{"path":"b.md"}' },
      },
    });
    // 最新未完成者（t2）为相位主体
    let phaseRow = document.querySelector('.process-flow__phase') as HTMLElement;
    expect(phaseRow.textContent).toBe('Running: Write file: b.md');
    // t2 完成 → t1 成为剩余未完成者 → 相位切回 t1
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 4,
        ts: '',
        payload: { toolCallId: 't2', name: 'write_file', ok: true, summary: 'ok' },
      },
    });
    phaseRow = document.querySelector('.process-flow__phase') as HTMLElement;
    expect(phaseRow.textContent).toBe('Running: Read file: a.md');
    // t1 完成 → 无进行中工具且无 thinking → 相位行移除（不残留过期「正在执行」）
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 5,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', ok: true, summary: 'ok' },
      },
    });
    expect(document.querySelector('.process-flow__phase')).toBeNull();
  });

  it('TS-11b 进行中工具行实时可见：默认展开 + is-tool-running，result 到达移除', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: { toolCallId: 't1', name: 'write_file', args: '{"path":"b.md"}' },
      },
    });
    const row = document.querySelector('.round-block__tool') as HTMLDetailsElement;
    expect(row).not.toBeNull();
    expect(row.open).toBe(true);
    expect(row.classList.contains('is-tool-running')).toBe(true);
    // result 到达 → 成功折叠 + 移除进行中态
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't1', name: 'write_file', ok: true, summary: '已写入' },
      },
    });
    expect(row.classList.contains('is-tool-running')).toBe(false);
    expect(row.open).toBe(false);
    expect(row.textContent).toContain('(Succeeded)');
  });

  it('TS-11d 工具意图预告：tool_pending「准备中」→ tool_start 升级执行态 → tool_result 收敛（不重建）', () => {
    // 写文件等大参数工具的参数生成段可能数十秒——name 成形即提前渲染
    // 「准备中」行（is-tool-pending、静态浅环、不转 spinner），消除生成段 UI 真空。
    mountChatView();
    beginRound();
    // ① 参数生成段：tool_pending（瞬态顶层消息，不走 process_event/不落盘）
    dispatch({ type: 'tool_pending', toolCallId: 'call_w', name: 'write_file' });
    let row = document.querySelector('.round-block__tool') as HTMLDetailsElement;
    expect(row).not.toBeNull();
    expect(row.classList.contains('is-tool-pending')).toBe(true);
    expect(row.classList.contains('is-tool-running')).toBe(false); // 准备 ≠ 执行
    expect(row.textContent).toContain('Preparing');
    expect(row.open).toBe(true);
    // ② 参数成形 tool_start 到达 → 同一行升级执行态（不重建：DOM 引用不换）
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: {
          toolCallId: 'call_w',
          name: 'write_file',
          args: '{"path":"b.md","content":"x"}',
        },
      },
    });
    row = document.querySelector('.round-block__tool') as HTMLDetailsElement;
    expect(row.classList.contains('is-tool-pending')).toBe(false);
    expect(row.classList.contains('is-tool-running')).toBe(true);
    expect(row.textContent).toContain('Running');
    // 叙述复原（参数完整，写环工具行动叙述生成器同路）
    expect(row.textContent).toContain('Write file: b.md');
    // ③ tool_result 收敛终态（成功收起，非运行态）
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 3,
        ts: '',
        payload: { toolCallId: 'call_w', name: 'write_file', ok: true, summary: '已写入' },
      },
    });
    expect(row.classList.contains('is-tool-running')).toBe(false);
    expect(row.open).toBe(false);
    expect(row.textContent).toContain('(Succeeded)');
  });

  it('run_command 工具行叙述命令原文（2026-10-03 宿主侧自然生长）', () => {
    // 背景：run_command 的命令原文是唯一可叙述面。不收录 → 只显「执行命令」，
    // 用户完全看不到 AI 到底跑了什么命令（命令执行是最高风险的可观测面）。
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: {
          toolCallId: 'call_cmd',
          name: 'run_command',
          args: JSON.stringify({ command: 'npm test' }),
        },
      },
    });
    const row = document.querySelector('.round-block__tool') as HTMLElement;
    expect(row.textContent).toContain('Run command: npm test');
  });

  it('run_command 后台模式在叙述里标出（否则用户以为界面卡住）', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: {
          toolCallId: 'call_bg',
          name: 'run_command',
          args: JSON.stringify({ command: 'npm run build', background: true }),
        },
      },
    });
    const row = document.querySelector('.round-block__tool') as HTMLElement;
    expect(row.textContent).toContain('Run command (background): npm run build');
  });

  it('kill_command 叙述任务 id（否则只见「终止后台命令」，不知停的是哪个）', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: {
          toolCallId: 'call_kill',
          name: 'kill_command',
          args: JSON.stringify({ taskId: 'bg-1' }),
        },
      },
    });
    const row = document.querySelector('.round-block__tool') as HTMLElement;
    expect(row.textContent).toContain('Stop background command: bg-1');
  });

  it('工具展示名接入（2026-09-19，B9-A 起为英文源键）：无参数可叙述的未收录工具与参数缺失场景均显展示名，不裸露协议名', () => {
    // 背景：toolActionLabel 兜底若为 `?? name`（协议英文原名）——两类场景在 UI 裸露工具协议名：
    // ①未收录工具（ask_user / remember_intel / run_project_script / run_team_meeting，
    //   均未建 TOOL_ACTION_LABELS 叙述器）；②已收录但本次 args 缺参（如 read_file 无 path）。
    // toolNameMap.getToolDisplayName 统一回退展示名（英文源键，消费侧过 l10n），本条锁死该回退契约。
    mountChatView();
    beginRound();
    // ① 准备中态（renderPendingToolRow）：直显展示名（未 config 时 l10n.t 返回英文源键）
    dispatch({ type: 'tool_pending', toolCallId: 'call_m', name: 'run_team_meeting' });
    const pendingRow = document.querySelector('.round-block__tool') as HTMLElement;
    expect(pendingRow.textContent).toContain('Team meeting');
    expect(pendingRow.textContent).not.toContain('run_team_meeting');
    // ② 升级为执行态（upgradePendingToolRow → toolActionLabel 兜底）：仍为中文名
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: { toolCallId: 'call_m', name: 'run_team_meeting', args: '{}' },
      },
    });
    expect(pendingRow.textContent).toContain('Team meeting');
    expect(pendingRow.textContent).not.toContain('run_team_meeting');
  });

  it('TS-11d 并行工具独立预告：多个 tool_pending 各自成行、各自升级互不干扰', () => {
    mountChatView();
    beginRound();
    dispatch({ type: 'tool_pending', toolCallId: 'call_a', name: 'read_file' });
    dispatch({ type: 'tool_pending', toolCallId: 'call_b', name: 'write_file' });
    const rows = document.querySelectorAll('.round-block__tool');
    expect(rows).toHaveLength(2);
    rows.forEach((r) => {
      expect((r as HTMLElement).classList.contains('is-tool-pending')).toBe(true);
    });
    // 只升级 a（按 toolCallId 精确配对），b 保持准备中
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: '',
        payload: { toolCallId: 'call_a', name: 'read_file', args: '{"path":"a.ts"}' },
      },
    });
    const rowA = document.querySelector<HTMLDetailsElement>(
      '.round-block__tool[data-tool-call-id="call_a"]',
    );
    const rowB = document.querySelector<HTMLDetailsElement>(
      '.round-block__tool[data-tool-call-id="call_b"]',
    );
    expect(rowA!.classList.contains('is-tool-running')).toBe(true);
    expect(rowA!.classList.contains('is-tool-pending')).toBe(false);
    expect(rowB!.classList.contains('is-tool-running')).toBe(false);
    expect(rowB!.classList.contains('is-tool-pending')).toBe(true);
  });

  describe('TS-11c 工具等待时长（瞬态，不落库）', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('tool_start → 秒数实时刷新；结果完成 + 流结束 → elapsed 移除', () => {
      mountChatView();
      beginRound();
      dispatch({
        type: 'process_event',
        event: {
          type: 'tool_start',
          seq: 2,
          ts: '',
          payload: { toolCallId: 't1', name: 'write_file', args: '{"path":"b.md"}' },
        },
      });
      // tick 前无 elapsed span；advance 2s 后出现「Ns」标签（Date 被 fake timers 一并 mock）
      expect(document.querySelector('.round-block__elapsed')).toBeNull();
      vi.advanceTimersByTime(2000);
      const row = document.querySelector('.round-block__tool') as HTMLElement;
      expect(row.textContent).toContain('2s');
      // 结果完成 + 流结束 → elapsed 清空（瞬态退场）
      dispatch({
        type: 'process_event',
        event: {
          type: 'tool_result',
          seq: 3,
          ts: '',
          payload: { toolCallId: 't1', name: 'write_file', ok: true, summary: 'ok' },
        },
      });
      dispatch({ type: 'done' });
      expect(document.querySelector('.round-block__elapsed')).toBeNull();
    });
  });
});

describe('TS-12b aborted 语义渲染（2026-09-02 结束语义收敛）', () => {
  function beginRound(): void {
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '正文' });
  }

  it('stopReason=user → § 已停止 显示「用户停止了对话」（不写死「用户取消了对话」）', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'aborted',
        seq: 2,
        ts: '',
        payload: { reason: 'User cancelled the conversation', stopReason: 'user' },
      },
    });
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    const detail = rb.querySelector('.round-block__details') as HTMLElement;
    expect(detail.textContent).toContain('Stopped');
    expect(detail.textContent).toContain('User stopped the conversation');
    expect(detail.textContent).not.toContain('用户取消了对话');
  });

  it('无 stopReason（旧数据）→ 回退 reason 原文（兼容不丢细节）', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: { type: 'aborted', seq: 2, ts: '', payload: { reason: 'legacy 原因' } },
    });
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(rb.textContent).toContain('legacy 原因');
  });

  it('stopReason=timeout（chat 锁超时/LLM 无响应）→ 显示「对话处理超时」，不显示「用户停止」', () => {
    mountChatView();
    beginRound();
    dispatch({
      type: 'process_event',
      event: {
        type: 'aborted',
        seq: 2,
        ts: '',
        payload: { reason: 'LLM request timed out (no response)', stopReason: 'timeout' },
      },
    });
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(rb.textContent).toContain('The conversation timed out, please try again later');
    expect(rb.textContent).not.toContain('用户停止');
  });

  it('运行时流式轮：底栏 pending 隐藏，done 后显形且删除/分叉可用（锚 = roundId）', () => {
    mountChatView();
    // 用户输入（带 ts）→ 流式正文（建 round-group 容器 + footer）→ done（回填 roundId）
    dispatch({ type: 'user', text: '请总结', ts: '2026-09-08T10:00:00.000Z' });
    dispatch({ type: 'chunk', content: '第一段', roundId: 'r1' });
    dispatch({ type: 'chunk', content: '第二段' });
    // 流式中：底栏整条 is-pending 隐藏（用户点不到），不是「按钮 disabled 兜住」
    const footer = document.querySelector('.round-group__footer') as HTMLElement;
    expect(footer.classList.contains('is-pending')).toBe(true);
    dispatch({ type: 'done', roundId: 'r1' });
    // done 后：底栏显形；删除锚 = roundId（流式期间已知）⇒ 不再等 ts 回填
    expect(footer.classList.contains('is-pending')).toBe(false);
    const delAfter = document.querySelector(
      '.round-group__footer .msg-delete-icon',
    ) as HTMLButtonElement;
    expect(delAfter.disabled).toBe(false);
    // 分叉按钮：roundId 回填 → 同样可用
    const forkAfter = document.querySelector(
      '.round-group__footer .msg-fork-icon',
    ) as HTMLButtonElement;
    expect(forkAfter.disabled).toBe(false);
  });

  it('G31 方案1：运行时 done 收敛 QA 进折叠块——消息流干净、摘要含你答×N（2026-09-08 落地）', () => {
    mountChatView();
    // 有过程事件（narrate/tool）→ round-block 存在；过程中用户问答平铺消息流
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'narrate', seq: 2, ts: '', payload: { content: '开始分析' } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 4,
        ts: '',
        payload: { toolCallId: 't1', name: 'read_file', ok: true },
      },
    });
    dispatch({ type: 'chunk', content: '正在执行，需要确认方案', roundId: 'r1' });
    // 用户回答（运行时 qa，roundId 未知）
    dispatch({ type: 'user', text: '选方案A', ts: 't', kind: 'question-answer' });
    const qaRow = document.querySelector('.round-block__input') as HTMLElement;
    expect(qaRow).not.toBeNull();
    // 运行中（v1.8）：无 round-block 壳，过程平铺 .process-flow；QA 平铺消息流（折入未触发）
    expect(document.querySelector('.round-block')).toBeNull(); // 运行时绝无大折叠壳
    expect(document.querySelector('.process-flow')).not.toBeNull(); // 过程平铺容器在
    expect(qaRow.parentElement?.classList.contains('round-block__details')).toBe(false);
    // 续跑 + done → 收敛：QA 折入折叠块、平铺内容收进折叠、摘要更新、消息流干净
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 5, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '好，按方案A继续', roundId: 'r1' });
    dispatch({ type: 'done', roundId: 'r1' });
    // QA 已折入 .round-block__details
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(rb).not.toBeNull();
    // 运行时平铺容器已移除（过程收进折叠块，无残留平铺）
    expect(document.querySelector('.process-flow')).toBeNull();
    const rbQa = rb?.querySelector('.round-block__details .round-block__input');
    expect(rbQa).not.toBeNull();
    expect(rbQa!.textContent).toContain('选方案A');
    // narrate/tool 已由 finalize 全量承载进折叠块（收尾后过程在折叠内）
    expect(rb.querySelector('.round-block__details')?.textContent).toContain('开始分析');
    // 消息流层面：assistant 正文（含折叠块）→ 续接块，无孤立 QA 行（两段式干净）
    const assistants = document.querySelectorAll('.msg.assistant');
    expect(assistants.length).toBeGreaterThanOrEqual(2);
    expect(rb.querySelector('.round-block__stats')?.textContent).toContain('You answered×1');
    // done 后 round-block 收起（finalize）
    expect(rb?.hasAttribute('open')).toBe(false);
  });

  it('ASK-MULTI-Q-1 漏网面：运行时同批逐条 post 共享 ts，收场仍逐条保留（inputId 承载身份，2026-10-30 真机实锤）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '需要确认两个问题', roundId: 'r1' });
    // chatPanel answerInput 逐条 post 真实形态：一次提交 ⇒ 批内同刻 ts + 批内唯一 inputId
    dispatch({
      type: 'user',
      text: 'TypeScript',
      ts: 't',
      kind: 'question-answer',
      inputId: 'live-input-t-0',
      question: 'Q1：编程语言？',
    });
    dispatch({
      type: 'user',
      text: 'Asia/Shanghai',
      ts: 't',
      kind: 'question-answer',
      inputId: 'live-input-t-1',
      question: 'Q2：时区？',
    });
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 2, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '已记录', roundId: 'r1' });
    dispatch({ type: 'done', roundId: 'r1' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(rb).not.toBeNull();
    // 收场折入后同 ts 双条不被当「双轨重复」吃掉（按 ts 去重 = 真机实时+重放同丢形态）
    const inputs = rb.querySelectorAll('.round-block__details .round-block__input');
    expect(inputs).toHaveLength(2);
    expect(inputs[0]!.textContent).toContain('TypeScript');
    expect(inputs[1]!.textContent).toContain('Asia/Shanghai');
    // 统计同源：你答×2（finalize 数组轨按 ts 去重只数 1）
    expect(rb.querySelector('.round-block__stats')?.textContent).toContain('You answered×2');
  });

  it('ADR-043 配对前提：两条轨身份同值 ⇒ finalize 合并流配对为一条（去重键吃得到内核身份）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '需要确认语言', roundId: 'r1' });
    // 同一条问答的两个副本（上屏副本 + 收场重建副本）携带**同一内核题身份** ⇒ 应配对为一条。
    // 判据意义：ADR-043 前两产地 id 永不相遇，配对只能靠时序巧合；此例钉住「同值即配对」成立。
    const row = {
      type: 'user' as const,
      text: 'TypeScript',
      ts: 't',
      kind: 'question-answer' as const,
      inputId: 'call-lang',
      question: 'Q1：编程语言？',
    };
    dispatch(row);
    dispatch(row);
    dispatch({ type: 'done', roundId: 'r1' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(rb).not.toBeNull();
    const inputs = rb.querySelectorAll('.round-block__details .round-block__input');
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.textContent).toContain('TypeScript');
    // 统计同源：配对后只数 1（未配对则「你答×2」）
    expect(rb.querySelector('.round-block__stats')?.textContent).toContain('You answered×1');
  });

  it('G31 方案1 修复（2026-09-08）：重放带 question 的 qa 成对完整折入——折叠内含「问回顾行 + 你答块」、assistant 相邻、摘要你答×1', () => {
    mountChatView();
    // 重放由单条 turn_update(replay:true) 承载——前序段 + 带 question 的 qa + 末段全量折入同一轮
    dispatchReplay(
      makeRound({
        id: 'round-1',
        user: { content: '帮我做方案', ts: 't1' },
        processEvents: [
          { type: 'meta', seq: 1, ts: 't1', payload: { role: '文档设计师', llm: 'deepseek-chat' } },
          {
            type: 'metrics',
            seq: 2,
            ts: 't2',
            payload: {
              durationMs: 3000,
              tokenIn: 10,
              tokenOut: 20,
              toolFailureCount: 0,
              success: true,
            },
          },
        ],
        assistantLog: [{ content: '你想读哪个文件？', ts: 't2' }],
        // 带 question 的 qa（提问回顾行 + 回答折叠块）——问行与答块须成对折入，否则答块残留消息流（坑）
        interactiveInputs: [
          {
            content: '读 probe.txt',
            ts: 't3',
            kind: 'question-answer',
            question: '你想读哪个文件？',
            options: ['probe.txt', 'config.json'],
          },
        ],
        assistantMessage: { content: '好的', ts: 't4' },
        status: 'complete',
      }),
    );
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(rb).not.toBeNull();
    // 形态甲：折叠块内单条目 = 问回顾行 + 你答行（合并形态，非两元素成对）
    const inBlock = rb.querySelectorAll<HTMLElement>('.round-block__details .round-block__input');
    expect(inBlock.length).toBe(1);
    expect(inBlock[0]!.querySelector('.round-block__input-q')?.textContent).toContain(
      '你想读哪个文件？',
    );
    expect(
      inBlock[0]!.querySelector('.round-block__input-row .round-block__input-tag')?.textContent,
    ).toBe('You answered');
    // 消息流层面干净：assistant 前序段与 final 直接相邻（无残留 QA 块污染两段式）
    const blocks = document.querySelectorAll<HTMLElement>('.msg.assistant');
    expect(blocks[0]!.nextElementSibling).toBe(blocks[1]);
    // 折叠摘要含你答×1
    expect(rb.querySelector('.round-block__stats')?.textContent).toContain('You answered×1');
  });

  it('ask 超时未答（2026-09-08 保底）：运行时提问框销毁、渲染「问 + 未回答」行、done 后折入折叠块 + 摘要未回答×1', () => {
    mountChatView();
    // 运行时轮：assistant 块（ask 暂停点）→ turn_update(waiting/ask) 渲染提问框
    dispatch({ type: 'user', text: '帮我做方案', ts: 't1', roundId: 'round-1' });
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: 't1', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '在读取前需要确认：', roundId: 'round-1' });
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [
        { slot: 'task', question: '你想读哪个文件？', options: ['probe.txt', 'config.json'] },
      ],
    });
    const askDockNow = document.getElementById('askDock') as HTMLElement;
    expect(askDockNow.hidden).toBe(false);
    // 宿主超时自动续跑：先投递「未回答」交互行（timeout 消息到达即销毁提问框）
    dispatch({
      type: 'user',
      text: '用户未在时限内回答，已自动继续——请从上面的选项里选一项你推荐的方案继续推进，并在答复中说明这是你代选的及理由；不可逆操作仍需向我确认',
      ts: 't2',
      roundId: 'round-1',
      kind: 'timeout',
      question: '你想读哪个文件？',
      options: ['probe.txt', 'config.json'],
    });
    expect(askDockNow.hidden).toBe(true); // 复答条已收起
    const rows = Array.from(document.querySelectorAll<HTMLElement>('.round-block__input'));
    // 形态甲：单条目 = 问回顾行 + 未回答行（合并形态，非两元素）
    expect(rows.length).toBe(1);
    expect(rows[0]!.querySelector('.round-block__input-q')?.textContent).toContain(
      '你想读哪个文件？',
    );
    expect(
      rows[0]!.querySelector('.round-block__input-row .round-block__input-tag')?.textContent,
    ).toBe('Unanswered');
    expect(rows[0]!.textContent).toContain('已自动继续');
    // done → 收敛折入折叠块 + 摘要未回答×1
    dispatch({ type: 'chunk', content: '好的，按默认继续。', roundId: 'round-1' });
    dispatch({ type: 'done', roundId: 'round-1' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    const rbQa = rb.querySelectorAll<HTMLElement>('.round-block__details .round-block__input');
    expect(rbQa.length).toBe(1); // 单条目（问回顾行 + 未回答行）
    expect(rb.querySelector('.round-block__stats')?.textContent).toContain('Unanswered×1');
  });

  it('ask 超时重放：timeout 交互记录经 middle 透传渲染「问 + 未回答」并折入收起态折叠块（运行时 = 重放同构）', () => {
    mountChatView();
    // 重放由单条 turn_update(replay:true) 承载——前序段 + timeout 交互行 + 末段折入同一轮
    dispatchReplay(
      makeRound({
        id: 'round-1',
        user: { content: '帮我做方案', ts: 't1' },
        processEvents: [
          { type: 'meta', seq: 1, ts: 't1', payload: { role: '文档设计师', llm: 'deepseek-chat' } },
          {
            type: 'metrics',
            seq: 2,
            ts: 't2',
            payload: {
              durationMs: 3000,
              tokenIn: 10,
              tokenOut: 20,
              toolFailureCount: 0,
              success: true,
            },
          },
        ],
        assistantLog: [{ content: '在读取前需要确认：', ts: 't2' }],
        // 重放 middle 段 timeout 行（宿主 replayHistory → postTurnUpdate 按 kind 透传；带 question/options）
        interactiveInputs: [
          {
            content:
              '用户未在时限内回答，已自动继续——请从上面的选项里选一项你推荐的方案继续推进，并在答复中说明这是你代选的及理由；不可逆操作仍需向我确认',
            ts: 't3',
            kind: 'timeout',
            question: '你想读哪个文件？',
            options: ['probe.txt', 'config.json'],
          },
        ],
        assistantMessage: { content: '好的，按默认继续。', ts: 't4' },
        status: 'complete',
      }),
    );
    const rb = document.querySelector('.round-block') as HTMLElement;
    const rbQa = rb.querySelectorAll<HTMLElement>('.round-block__details .round-block__input');
    // 形态甲：单条目 = 问回顾行 + 未回答行（合并形态）
    expect(rbQa.length).toBe(1);
    expect(rbQa[0]!.querySelector('.round-block__input-q')?.textContent).toContain(
      '你想读哪个文件？',
    );
    expect(
      rbQa[0]!.querySelector('.round-block__input-row .round-block__input-tag')?.textContent,
    ).toBe('Unanswered');
    expect(rbQa[0]!.textContent).toContain('已自动继续');
    // 消息流干净 + 摘要
    const blocks = document.querySelectorAll<HTMLElement>('.msg.assistant');
    expect(blocks[0]!.nextElementSibling).toBe(blocks[1]);
    expect(rb.querySelector('.round-block__stats')?.textContent).toContain('Unanswered×1');
  });

  it('unanswered 重放（E2E-ASK-LOSS-1）：崩溃收场转化的「问 + 未回答」行照常渲染，不置续跑期待', () => {
    mountChatView();
    // unanswered 只出现在中断轮（appendInterrupted 收场转化），经重放 middle 段透传
    dispatchReplay(
      makeRound({
        id: 'round-1',
        user: { content: '帮我做方案', ts: 't1' },
        processEvents: [
          { type: 'meta', seq: 1, ts: 't1', payload: { role: '文档设计师', llm: 'deepseek-chat' } },
        ],
        assistantLog: [{ content: '在读取前需要确认：', ts: 't2' }],
        interactiveInputs: [
          {
            content: '[ASK_ABORTED] 该提问未被回答（会话在此处中断）',
            ts: 't3',
            kind: 'unanswered',
            question: '你想读哪个文件？',
            options: ['probe.txt', 'config.json'],
          },
        ],
        status: 'interrupted',
      }),
    );
    const rb = document.querySelector('.round-block') as HTMLElement;
    const rbQa = rb.querySelectorAll<HTMLElement>('.round-block__details .round-block__input');
    // 问回顾行 + 未回答行同渲染（与 timeout 同型形态，tag 文案共用「未回答」）
    expect(rbQa.length).toBe(1);
    expect(rbQa[0]!.querySelector('.round-block__input-q')?.textContent).toContain(
      '你想读哪个文件？',
    );
    expect(rbQa[0]!.textContent).toContain('Options: probe.txt | config.json');
    expect(
      rbQa[0]!.querySelector('.round-block__input-row .round-block__input-tag')?.textContent,
    ).toBe('Unanswered');
  });

  it('形态甲：QA 条目按 ts 归位对应 step 分组（补充挂刚结束的 step 间隙，2026-09-17 位置确定性防回归）', () => {
    mountChatView();
    // 重放由单条 turn_update(replay:true) 承载——两条任务项边界过程事件 + 前序段 + supplement 折入同一轮
    dispatchReplay(
      makeRound({
        id: 'r1',
        user: { content: '任务', ts: 't0' },
        processEvents: [
          { type: 'meta', seq: 1, ts: 't1', payload: { role: 'AI', llm: 'm' } },
          {
            type: 'plan_item_boundary',
            seq: 2,
            ts: 't2',
            payload: { planItemId: 's1', title: '第一步' },
          },
          { type: 'narrate', seq: 3, ts: 't3', payload: { content: '步骤一执行' } },
          {
            type: 'plan_item_boundary',
            seq: 4,
            ts: 't4',
            payload: { planItemId: 's2', title: '第二步' },
          },
          { type: 'narrate', seq: 5, ts: 't5', payload: { content: '步骤二执行' } },
          {
            type: 'metrics',
            seq: 6,
            ts: 't6',
            payload: {
              durationMs: 100,
              tokenIn: 1,
              tokenOut: 1,
              toolFailureCount: 0,
              success: true,
            },
          },
        ],
        assistantLog: [{ content: '前序段', ts: 't2.5' }],
        // 用户补充：ts 在 step1 边界之后、step2 边界之前 → 归 step1 分组（刚结束的 step 间隙）
        interactiveInputs: [{ content: '补充：改一下', ts: 't3.5', kind: 'supplement' }],
        assistantMessage: { content: '已按补充调整', ts: 't7' },
        status: 'complete',
      }),
    );
    const planItems = document.querySelectorAll('.round-block__plan-item');
    expect(planItems.length).toBe(2);
    // 条目归 step1（ts 定位），不飘忽：不在 details 顶层、不在 step2
    expect(planItems[0]!.querySelector('.round-block__input')?.textContent).toContain(
      '补充：改一下',
    );
    const detailsInputs = Array.from(
      document.querySelectorAll<HTMLElement>('.round-block__details > .round-block__input'),
    );
    expect(detailsInputs).toHaveLength(0);
    expect(planItems[1]!.querySelector('.round-block__input')).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════
// 回抽 · 首轮工具叙述从正文撤回，改由过程叙述承载
// ═══════════════════════════════════════════════════════════════

describe('chatView narrate_withdraw 回抽', () => {
  /** 本轮 assistant 正文容器（正文 = 该轮唯一 .msg-body） */
  const assistantBody = (): HTMLElement =>
    document.querySelector('.msg.assistant .msg-body') as HTMLElement;

  it('撤回已流式进正文的叙述段：正文去该段、叙述进过程区，收尾后仅余结论', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    // 首轮无工具史：叙述已逐字流式进正文（消息级分类前无法预判工具轮）
    dispatch({ type: 'chunk', content: '我先全面探索项目结构' });
    expect(assistantBody().textContent).toContain('我先全面探索项目结构');

    // 内核确认工具轮 → 回抽该段（正文全量重渲染自 streamingRaw，去后缀即生效）
    dispatch({ type: 'narrate_withdraw', text: '我先全面探索项目结构' });
    expect(assistantBody().textContent).not.toContain('我先全面探索项目结构');

    // 该段改由 narrate 过程事件承载（运行时过程平铺容器）
    dispatch({
      type: 'process_event',
      event: { type: 'narrate', seq: 2, ts: '', payload: { content: '我先全面探索项目结构' } },
    });
    const flow = document.querySelector('.process-flow') as HTMLElement;
    expect(flow).not.toBeNull();
    expect(flow.querySelector('.process-flow__narrate')?.textContent).toContain(
      '我先全面探索项目结构',
    );
    expect(assistantBody().textContent).not.toContain('我先全面探索项目结构');

    // 后续最终结论照常进正文（流式节流 150ms，终态在 done 收敛渲染后断言）
    dispatch({ type: 'chunk', content: '这是最终结论。' });

    // 收尾：过程（叙述）折入 round-block 并收起，正文仅余结论——「外面只有结论」
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLDetailsElement;
    expect(rb.open).toBe(false);
    expect(rb.textContent).toContain('我先全面探索项目结构');
    expect(assistantBody().textContent).not.toContain('我先全面探索项目结构');
    expect(assistantBody().textContent).toContain('这是最终结论。');
  });

  it('防御分支：撤回段非正文后缀（正文另含其它文本）时按最后出现位置删除，不误伤其余正文', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '叙述段' });
    dispatch({ type: 'chunk', content: '结论段' });
    dispatch({ type: 'narrate_withdraw', text: '叙述段' });
    expect(assistantBody().textContent).toContain('结论段');
    expect(assistantBody().textContent).not.toContain('叙述段');
  });

  it('撤回文本不在正文中：无副作用（幂等守卫，不误删正文）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '正文' });
    dispatch({ type: 'narrate_withdraw', text: '不相干的文本' });
    expect(assistantBody().textContent).toContain('正文');
  });

  it('thought 思考折叠块：运行时平铺 + finalize 后 round-block 折叠组（2026-09-13）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    // 运行时：思考增量汇入 process-flow 平铺
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 2, ts: '', payload: { content: '用户问 A/B，先查资料' } },
    });
    const flow = document.querySelector('.process-flow') as HTMLElement;
    const runningRow = flow.querySelector('.process-flow__thought') as HTMLDetailsElement;
    expect(runningRow).not.toBeNull();
    expect(runningRow.textContent).toContain('Thinking');
    expect(runningRow.textContent).toContain('用户问 A/B，先查资料');
    // 思考不污染正文
    expect(assistantBody().textContent).not.toContain('用户问 A/B');
    // finalize：round-block 出现折叠组
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    const doneRow = rb.querySelector('.round-block__thought') as HTMLDetailsElement;
    expect(doneRow).not.toBeNull();
    expect(doneRow.textContent).toContain('Thinking');
    expect(doneRow.textContent).toContain('用户问 A/B，先查资料');
  });

  it('thought 与 narrate/tool 按 seq 平铺（时序忠实，思考是过程轨迹一部分）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 2, ts: '', payload: { content: '思考：先搜索' } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 3,
        ts: '',
        payload: { toolCallId: 't1', name: 'web_search', args: '{"query":"A"}' },
      },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 4,
        ts: '',
        payload: { toolCallId: 't1', name: 'web_search', ok: true, summary: '结果A' },
      },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'narrate', seq: 5, ts: '', payload: { content: '再看文档' } },
    });
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    const nodes = Array.from(
      rb.querySelectorAll('.round-block__thought, .round-block__tool, .round-block__narrate'),
    );
    // 按 seq 平铺：thought(2) → tool(3) → narrate(5)
    expect(nodes[0].className).toContain('round-block__thought');
    expect(nodes[1].className).toContain('round-block__tool');
    expect(nodes[2].className).toContain('round-block__narrate');
  });

  it('P3：同一轮多个 thought 碎片聚合成一个折叠块且连续（修复满屏小折叠与断断续续）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 2, ts: '', payload: { content: '用户想要理解' } },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 3, ts: '', payload: { content: '项目并生成' } },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 4, ts: '', payload: { content: '白' } },
    });
    // 运行时：仍是**单个** process-flow__thought，增量**原样连续**累积（data-merged-seq 防重复拼接）
    const flow = document.querySelector('.process-flow') as HTMLElement;
    const runningRows = flow.querySelectorAll('.process-flow__thought');
    expect(runningRows.length).toBe(1);
    // 连贯：碎片拼接无换行 → 一次性连续文本（不逐段一行）
    expect(runningRows[0]!.textContent).toBe('Thinking用户想要理解项目并生成白');
    // finalize：round-block 亦为**单个**折叠块，连续拼接
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    const doneRows = rb.querySelectorAll('.round-block__thought');
    expect(doneRows.length).toBe(1);
    expect(doneRows[0]!.textContent).toContain('用户想要理解项目并生成白');
  });

  it('P3：连续性——英文增量粒度的天然空格保留（逐 delta 不回退、不 trim 空格）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    // 模拟增量片段：真实流式里每个 delta 可能是词/短语，天然携带间隔
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 2, ts: '', payload: { content: 'Now let me also read ' } },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 3, ts: '', payload: { content: 'the project report' } },
    });
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    const done = rb.querySelector('.round-block__thought') as HTMLDetailsElement;
    // 连续拼接 → 一句完整文本（中间有空格，非分行的碎片）
    expect(done.textContent).toContain('Now let me also read the project report');
  });

  it('per-step 分桶——不同 step 的思考各自独立折叠（标注第几步），同 step 内碎片连续', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 2, ts: '', payload: { content: '第一', stepIndex: 1 } },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 3, ts: '', payload: { content: '步', stepIndex: 1 } },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 4, ts: '', payload: { content: '第二', stepIndex: 2 } },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 5, ts: '', payload: { content: '步', stepIndex: 2 } },
    });
    // 流式：step1、step2 各 1 个折叠块（同 step 内连续），标题标注第几步
    const flow = document.querySelector('.process-flow') as HTMLElement;
    const runningRows = flow.querySelectorAll('.process-flow__thought');
    expect(runningRows.length).toBe(2);
    expect(runningRows[0]!.textContent).toContain('step 1');
    expect(runningRows[0]!.textContent).toContain('第一步');
    expect(runningRows[1]!.textContent).toContain('step 2');
    expect(runningRows[1]!.textContent).toContain('第二步');
    // finalize：round-block 内同样每 step 一个折叠块
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    const doneRows = rb.querySelectorAll('.round-block__thought');
    expect(doneRows.length).toBe(2);
    expect(doneRows[0]!.textContent).toContain('第一步');
    expect(doneRows[1]!.textContent).toContain('第二步');
  });

  it('per-step 分桶 × 任务项收纳：step 折叠块仍归入所属任务项分组（边界切组语义不变）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'plan_item_boundary',
        seq: 2,
        ts: '',
        payload: { planItemId: 's1', title: '分析需求' },
      },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 3, ts: '', payload: { content: '第一', stepIndex: 1 } },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 4, ts: '', payload: { content: '步', stepIndex: 1 } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'plan_item_boundary',
        seq: 5,
        ts: '',
        payload: { planItemId: 's2', title: '编写代码' },
      },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 6, ts: '', payload: { content: '第二', stepIndex: 2 } },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 7, ts: '', payload: { content: '步', stepIndex: 2 } },
    });
    // 流式：s1、s2 各收纳 1 个 step 折叠块（同 step 内连续），各自独立
    const flow = document.querySelector('.process-flow') as HTMLElement;
    const flowPlanItems = flow.querySelectorAll('.round-block__plan-item');
    expect(flowPlanItems.length).toBe(2);
    const s1f = flowPlanItems[0]!.querySelectorAll('.process-flow__thought');
    const s2f = flowPlanItems[1]!.querySelectorAll('.process-flow__thought');
    expect(s1f.length).toBe(1);
    expect(s1f[0]!.textContent).toContain('第一步');
    expect(s2f.length).toBe(1);
    expect(s2f[0]!.textContent).toContain('第二步');
    // finalize：round-block 内任务项分组同样各收纳对应 step 折叠块
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    const rbPlanItems = rb.querySelectorAll('.round-block__plan-item');
    expect(rbPlanItems.length).toBe(2);
    expect(rbPlanItems[0]!.querySelectorAll('.round-block__thought').length).toBe(1);
    expect(rbPlanItems[0]!.querySelectorAll('.round-block__thought')[0]!.textContent).toContain(
      '第一步',
    );
    expect(rbPlanItems[1]!.querySelectorAll('.round-block__thought').length).toBe(1);
    expect(rbPlanItems[1]!.querySelectorAll('.round-block__thought')[0]!.textContent).toContain(
      '第二步',
    );
  });

  it('旧数据回落：无 stepIndex 的 thought 归整轮单桶（不猜测推断归属）', () => {
    mountChatView();
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'plan_item_boundary',
        seq: 2,
        ts: '',
        payload: { planItemId: 's1', title: '分析需求' },
      },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 3, ts: '', payload: { content: '旧数据甲' } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'plan_item_boundary',
        seq: 4,
        ts: '',
        payload: { planItemId: 's2', title: '编写代码' },
      },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'thought', seq: 5, ts: '', payload: { content: '旧数据乙' } },
    });
    // 流式：跨任务项边界仍为单桶（无 stepIndex 不拆分）
    const flow = document.querySelector('.process-flow') as HTMLElement;
    const runningRows = flow.querySelectorAll('.process-flow__thought');
    expect(runningRows.length).toBe(1);
    expect(runningRows[0]!.textContent).toContain('旧数据甲');
    expect(runningRows[0]!.textContent).toContain('旧数据乙');
    expect(runningRows[0]!.textContent).not.toContain('第');
    // finalize：同样单桶
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    const doneRows = rb.querySelectorAll('.round-block__thought');
    expect(doneRows.length).toBe(1);
    expect(doneRows[0]!.textContent).toContain('旧数据甲');
    expect(doneRows[0]!.textContent).toContain('旧数据乙');
  });
});

// ─── 写入审批卡（webview 侧）────────────────────
// 背景：write_confirm_request 若仅 host 发送、webview 无消费 → 开启「写入二次确认」后
// 审批卡永不弹出、超时 fail-closed 自动拒绝导致写入功能不可用。本组护栏验证：
// 1) 收到 request渲染审批卡（工具/路径/描述/diff 全部字段 textContent 填充，防注入）；
// 2) 确认按钮回传 write_confirm_answer(approved=true) 并隐藏卡片；
// 3) 拒绝按钮回传 write_confirm_answer(approved=false) 并隐藏卡片；
// 4) 覆盖渲染：webview 收到新 request 时替换当前卡（旧 requestId 清空，不泄漏陈旧按钮态）。
// ⚠️ 语义变更（2026-10-05 串行化，修 S2）：真实链路已由宿主 FIFO 串行送审，**同一时刻
// 只有一条在途**，故「旧 requestId 由 host 超时独立兜底」不再成立——旧请求根本没被推出去，
// 是宿主队列在等，不是 webview 覆盖后被 host 兜底。保留本用例是因webview 仍须对
// 「同时收到两条」保持健壮（协议层不假设host 行为，是webview 的自保义务）。
describe('chatView 写入审批卡（H0，2026-09-19 补全）', () => {
  it('write_confirm_request 渲染审批卡：工具/路径/描述/diff 填充且卡片可见', () => {
    mountChatView();
    const card = document.getElementById('writeConfirmCard') as HTMLElement;
    // 初始隐藏
    expect(card.hasAttribute('hidden')).toBe(true);
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_test1',
      targetPath: '/workspace/src/foo.ts',
      tool: 'write_file',
      description: '写文件：foo.ts',
      permission: '',
      beforeContent: 'old',
      afterContent: 'new',
      hasDiff: true, // 写入场景：判据归内核单点，宿主按此渲染 diff 域
    });
    expect(card.hasAttribute('hidden')).toBe(false);
    expect(document.getElementById('writeConfirmTool')!.textContent).toBe('Write file');
    expect(document.getElementById('writeConfirmPath')!.textContent).toBe('/workspace/src/foo.ts');
    expect(document.getElementById('writeConfirmDesc')!.textContent).toBe('写文件：foo.ts');
    // diff 预览：before → after（textContent 防注入，与消息区同纪律；纯内容对比，不含描述）
    expect(document.getElementById('writeConfirmDiff')!.textContent).toContain(
      '--- Before write ---',
    );
    expect(document.getElementById('writeConfirmDiff')!.textContent).toContain('old');
    expect(document.getElementById('writeConfirmDiff')!.textContent).toContain(
      '+++ After write +++',
    );
    expect(document.getElementById('writeConfirmDiff')!.textContent).toContain('new');
    // S3 断言升级：原只断言 hidden（真机 hidden=false 却不可见 ⇒ 假绿）。此处补结构断言——
    // 卡片必须不在滚动容器 #messages 内，否则「渲染成功」与「用户看得见」不等价。
    expect(
      (document.getElementById('messages') as HTMLElement).contains(
        document.getElementById('writeConfirmCard') as HTMLElement,
      ),
    ).toBe(false);
  });

  it('非写入场景（命令确认，内核下发 hasDiff=false）不得渲染假 diff 表', () => {
    // 回归锁：diff 域判据已归内核单点（`WriteConfirmationInfo.hasDiff`，2026-10-03 实锤
    // 宿主 truthy 自猜属措辞折叠型带伤）。命令/代码/脚本/删除确认内核恒下发 hasDiff=false，
    // 宿主无论载荷带不带内容字段都不渲染「--- 写入前 --- / +++ 写入后 +++」假对比。
    mountChatView();
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_cmd',
      targetPath: '在工作区执行命令：git push origin main',
      tool: 'run_command',
      description: '在工作区执行命令：git push origin main',
      permission: 'owner',
      beforeContent: null,
      hasDiff: false, // 命令场景：内核恒 false
    });
    const diff = document.getElementById('writeConfirmDiff')!.textContent ?? '';
    expect(diff).toContain('--- Target ---');
    expect(diff).toContain('git push origin main');
    expect(diff).not.toContain('--- Before write ---');
    expect(diff).not.toContain('+++ After write +++');
    // 按钮动词中性（不写死「确认写入」）
    expect(document.getElementById('writeConfirmOk')!.textContent).toBe('确认');
  });

  it('删除文件场景（同样无 diff 域）也不得渲染假 diff 表', () => {
    // delete_file 走 requestWriteConfirmation 时不传 diff（builtinToolHandlers 只给 3 个参数）
    mountChatView();
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_del',
      targetPath: '/workspace/src/gone.ts',
      tool: 'delete_file',
      description: '删除文件：gone.ts',
      permission: 'owner',
      beforeContent: null,
      hasDiff: false, // 删除场景：内核恒 false（同命令确认）
    });
    const diff = document.getElementById('writeConfirmDiff')!.textContent ?? '';
    expect(diff).toContain('--- Target ---');
    expect(diff).not.toContain('--- Before write ---');
  });

  it('confirmWrites 审批卡：确认按钮回传 answer(approved=true) 并进入等待态（**不收卡**）', () => {
    // 2026-10-05 P5 落地 A 语义变更：点击**不再**收卡。显隐真源在宿主（确认协调器推下一条
    // 覆盖渲染 / 队列空时推 closed 收卡）；webview 同步关卡会造成「同步关 / 异步开」两帧空档
    // = 用户真机实测的闪烁，且队列无下一条时卡片滞留 → 重复提交窗口。
    const { postMessage } = mountChatView();
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_ok',
      targetPath: '/workspace/a.ts',
      tool: 'write_file',
      description: '',
      permission: '',
      beforeContent: null,
      afterContent: 'hello',
    });
    (document.getElementById('writeConfirmOk') as HTMLButtonElement).click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'write_confirm_answer',
      requestId: 'wc_ok',
      approved: true,
    });
    const card = document.getElementById('writeConfirmCard') as HTMLElement;
    // 🔴 卡**不得**收：等宿主推下一条
    expect(card.hasAttribute('hidden')).toBe(false);
    // 等待态三件套：按钮 disabled（防重复提交）+ 卡片降透明度 + 明示文案
    expect((document.getElementById('writeConfirmOk') as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById('writeConfirmReject') as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(card.getAttribute('data-pending')).toBe('true');
    expect(document.getElementById('writeConfirmHint')!.textContent).toContain('Confirmed');
    // 倒计时停表（F3）：已裁决的卡不再倒数
    expect((document.getElementById('writeConfirmCountdown') as HTMLElement).hidden).toBe(true);
  });

  it('confirmWrites 审批卡：拒绝按钮回传 answer(approved=false) 并进入等待态', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_no',
      targetPath: '/workspace/b.ts',
      tool: 'edit_file',
      description: '',
      permission: '',
      beforeContent: 'a',
      afterContent: 'b',
    });
    (document.getElementById('writeConfirmReject') as HTMLButtonElement).click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'write_confirm_answer',
      requestId: 'wc_no',
      approved: false,
    });
    const card = document.getElementById('writeConfirmCard') as HTMLElement;
    expect(card.hasAttribute('hidden')).toBe(false);
    expect((document.getElementById('writeConfirmReject') as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(card.getAttribute('data-pending')).toBe('true');
    expect(document.getElementById('writeConfirmHint')!.textContent).toContain('Rejected');
  });

  it('等待态期间重复点击不再回传 answer（消解 F1：宿主 pending 已 delete，重复提交会被静默丢弃）', () => {
    // 无disabled 时：点第2 下 ⇒ postMessage 再发一条同 requestId 的 answer ⇒ 宿主 pending
    // 已 delete ⇒ 静默丢弃 ⇒ 用户视角「点了没反应」。disabled 是第一道防线，
    // writeConfirmCardView 内的 awaitingNext early-return 是第二道（双保险）。
    const { postMessage } = mountChatView();
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_dup',
      targetPath: '/workspace/c.ts',
      tool: 'write_file',
      description: '',
      permission: '',
      beforeContent: null,
      hasDiff: true,
      timeoutMs: 30 * 60 * 1000,
    });
    const ok = document.getElementById('writeConfirmOk') as HTMLButtonElement;
    ok.click();
    ok.click();
    ok.click();
    const answers = postMessage.mock.calls.filter(
      (args) => (args[0] as { type?: string }).type === 'write_confirm_answer',
    );
    expect(answers.length).toBe(1);
  });

  it('宿主推下一条 request ⇒ 等待态复位、按钮恢复可用（串行送审接力）', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_r1',
      targetPath: '/workspace/1.ts',
      tool: 'run_command',
      description: 'git push',
      permission: 'owner',
      beforeContent: null,
      hasDiff: false,
      timeoutMs: 30 * 60 * 1000,
    });
    (document.getElementById('writeConfirmOk') as HTMLButtonElement).click();
    const card = document.getElementById('writeConfirmCard') as HTMLElement;
    expect(card.getAttribute('data-pending')).toBe('true');
    // 宿主推下一条（队列还有）⇒ 覆盖渲染 + 等待态复位
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_r2',
      targetPath: '/workspace/2.ts',
      tool: 'run_command',
      description: 'git reset --hard',
      permission: 'owner',
      beforeContent: null,
      hasDiff: false,
      timeoutMs: 30 * 60 * 1000,
    });
    expect(card.getAttribute('data-pending')).toBe(null);
    expect((document.getElementById('writeConfirmOk') as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById('writeConfirmReject') as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(document.getElementById('writeConfirmHint')!.hidden).toBe(true);
    // 内容已切到第 2 条，且卡**始终可见**（同DOM 覆盖 ⇒ 天然无闪烁）
    expect(card.hasAttribute('hidden')).toBe(false);
    expect(document.getElementById('writeConfirmPath')!.textContent).toBe('/workspace/2.ts');
    // 第二条可独立裁决
    (document.getElementById('writeConfirmReject') as HTMLButtonElement).click();
    const answers = postMessage.mock.calls.filter(
      (args) => (args[0] as { type?: string }).type === 'write_confirm_answer',
    );
    expect(answers.length).toBe(2);
    expect(answers[1]![0]).toEqual({
      type: 'write_confirm_answer',
      requestId: 'wc_r2',
      approved: false,
    });
  });

  it('队列已空：宿主推 write_confirm_closed ⇒ 收卡且等待态一并清干净（无残留）', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_last',
      targetPath: '/workspace/z.ts',
      tool: 'write_file',
      description: '',
      permission: '',
      beforeContent: null,
      hasDiff: true,
      timeoutMs: 30 * 60 * 1000,
    });
    (document.getElementById('writeConfirmOk') as HTMLButtonElement).click();
    // 宿主推 closed（队列空）⇒ 收卡
    dispatch({ type: 'write_confirm_closed', requestId: 'wc_last' });
    const card = document.getElementById('writeConfirmCard') as HTMLElement;
    expect(card.hasAttribute('hidden')).toBe(true);
    // 等待态痕迹必须全清（否则下次请求进来按钮是灰的 = 僵尸交互）
    expect(card.getAttribute('data-pending')).toBe(null);
    expect((document.getElementById('writeConfirmOk') as HTMLButtonElement).disabled).toBe(false);
    expect(document.getElementById('writeConfirmHint')!.hidden).toBe(true);
    // composer 已回归（A 类不再阻断）
    expect((document.getElementById('inputWrap') as HTMLElement).hidden).toBe(false);
    // 收卡后重新来一条必须完全可用（回归锁：等待态跨请求泄漏）
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_fresh',
      targetPath: '/workspace/fresh.ts',
      tool: 'write_file',
      description: '',
      permission: '',
      beforeContent: null,
      hasDiff: true,
      timeoutMs: 30 * 60 * 1000,
    });
    const ok = document.getElementById('writeConfirmOk') as HTMLButtonElement;
    expect(ok.disabled).toBe(false);
    ok.click();
    const answers = postMessage.mock.calls.filter(
      (args) => (args[0] as { type?: string }).type === 'write_confirm_answer',
    );
    expect(answers.length).toBe(2);
    expect(answers[1]![0]).toMatchObject({ requestId: 'wc_fresh', approved: true });
  });

  it('🔴 主位条位置恒定：B 类条进出不得挤开审批卡（真机「先消失再出现」守卫）', () => {
    // 真机实锤（2026-10-05 第二轮，P7 落地后仍闪）：审批卡每切一张必闪一次。
    // 探针实测根因：dock.resolve() 把 +N chip /浮层 panel 插到 **anchor(inputBar) 前**，
    // 即插进「confirm 卡 ↔ inputBar」之间；而 rest 是否非空随 B 类条进出而变
    // （activity 条 2500ms 自动消失 = 高频触发点，恰好落在用户审下一条的等待窗口内）
    // ⇒ chip/panel 反复插拔 ⇒ 卡在「紧邻 inputBar」与「被挤开」之间来回跳。
    //
    // 🔴 判据用anchor.previousElementSibling（**不是** head.previousElementSibling：
    // 后者恒为假—— 非活跃条循环会把隐藏条夹在 head 与 anchor 之间，两者可同时成立）。
    const isAdjacent = (): boolean => {
      const card = document.getElementById('writeConfirmCard') as HTMLElement;
      const bar = document.getElementById('inputBar') as HTMLElement;
      return bar.previousElementSibling === card;
    };
    mountChatView();
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_pos1',
      targetPath: '/workspace/p1.ts',
      tool: 'run_command',
      description: 'git push',
      permission: 'owner',
      beforeContent: null,
      hasDiff: false,
      timeoutMs: 30 * 60 * 1000,
    });
    expect(isAdjacent()).toBe(true);
    // B 类条进入 ⇒ rest 非空 ⇒ 生成 chip + panel（这是「挤开」的发生条件）
    dispatch({ type: 'notice', level: 'info', message: '正在执行' });
    expect(isAdjacent()).toBe(true);
    // B 类条退出 ⇒ rest 变空 ⇒ chip/panel 撤除
    dispatch({ type: 'file_changes', files: [] });
    expect(isAdjacent()).toBe(true);
    // 多条 B 类同活（rest 更多）仍不得挤开
    dispatch({ type: 'file_changes', files: ['/workspace/a.ts'] });
    dispatch({ type: 'notice', level: 'info', message: '正在执行' });
    expect(isAdjacent()).toBe(true);
    // 裁决 → 下一条覆盖渲染，全程位置恒定
    (document.getElementById('writeConfirmOk') as HTMLButtonElement).click();
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_pos2',
      targetPath: '/workspace/p2.ts',
      tool: 'run_command',
      description: 'git reset --hard',
      permission: 'owner',
      beforeContent: null,
      hasDiff: false,
      timeoutMs: 30 * 60 * 1000,
    });
    expect(isAdjacent()).toBe(true);
    // 收卡后 A 类退位，inputBar 前一位交还给常规条
    dispatch({ type: 'write_confirm_closed', requestId: 'wc_pos2' });
    const card = document.getElementById('writeConfirmCard') as HTMLElement;
    expect(card.hasAttribute('hidden')).toBe(true);
  });

  it('审批卡覆盖渲染：收到新 request 即替换为最新（旧 requestId 清空，卡片无状态泄漏）', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_first',
      targetPath: '/workspace/1.ts',
      tool: 'write_file',
      description: '',
      permission: '',
      beforeContent: null,
      afterContent: '1',
    });
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_second',
      targetPath: '/workspace/2.ts',
      tool: 'write_file',
      description: '',
      permission: '',
      beforeContent: null,
      afterContent: '2',
    });
    // 点击确认（只回传最新 requestId；过滤初始化 ready 消息，仅统计 write_confirm_answer）
    (document.getElementById('writeConfirmOk') as HTMLButtonElement).click();
    const confirmAnswers = postMessage.mock.calls.filter(
      (args) => (args[0] as { type?: string }).type === 'write_confirm_answer',
    );
    expect(confirmAnswers.length).toBe(1);
    expect(confirmAnswers[0]![0]).toEqual({
      type: 'write_confirm_answer',
      requestId: 'wc_second',
      approved: true,
    });
  });

  it('审批卡锚点守卫：卡须与 #messages 同级并位其之后，严禁挪回滚动容器内', () => {
    // 真机背景（2026-10-05 实锤）：卡原是 #messages 的**第 2 个子节点**（紧跟 #emptyState），
    // 而 chatView 全部 12 处消息追加都是 messages.appendChild() ⇒ 卡恒停在消息流最顶端；
    // #messages 是 overflow-y:auto 滚动容器（chatStyles.ts 内 #messages 规则），流式全程吸底
    // （helpers/scrollToBottom.ts）把视口钉在底部 ⇒ 卡恒在视口之上不可见 ⇒ 表现为
    // 「确认 UI 根本没弹」，超时后 fail-closed 自动拒绝（命令确认首跑即翻车）。
    mountChatView();
    const card = document.getElementById('writeConfirmCard') as HTMLElement;
    const messages = document.getElementById('messages') as HTMLElement;
    const inputBar = document.getElementById('inputBar') as HTMLElement;
    // 🔴 严禁挪回 #messages 内部
    expect(messages.contains(card)).toBe(false);
    // 必须与 #messages 同级（同父）且排在其后 —— 不参与消息流滚动，恒定可见
    expect(card.parentElement).toBe(messages.parentElement);
    expect(messages.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 位于输入区紧上方（对齐 Cline / Roo「输入区上方动作区」形态）
    expect(card.compareDocumentPosition(inputBar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  /**
   * UI-CONFIRM-FIT-1（2026-10-22 用户真机实测三条）：
   * ① 尺寸比输入框小 ② 对话记录弹到下面 ③ 回到底部按钮和确认框交叠。
   *
   * ①② **同源**：卡片是**替换** `#inputWrap` 的（dock.resolve() 里 composer hidden、卡插
   * inputBar 前），但盒模型没对齐 ⇒ 替换瞬间「盒子换了形状」：缺 min-height 矮约 38px、
   * 圆角 8 vs 14、底色 surface-card vs surface-input；而 `#messages` 是 flex:1 ⇒ 高度突变
   * 直接表现为「对话记录整体弹一下」。
   * ③ **独立**：按钮 `bottom: calc(100% + sp-4)` 锚 `#inputBar` 顶边、而卡恰好占据该区域；
   * `#inputBar` 有 `z-index: var(--z-bar)=20` 建层叠上下文、卡无 z-index ⇒ 按钮不只视觉压住
   * 卡片的操作按钮，**还能抢走点击**（误触源）。
   *
   * 定案（**不换弹窗**）：全覆盖弹窗遮挡上下文（审批恰恰要看上下文），只盖输入区的浮层与
   * 现有「替换」占同一块视觉空间却要多开 z-index 层级 + 焦点陷阱 ⇒ 净收益≈0。故打磨为
   * 「同盒替身 + 导航让位」。jsdom 不算计算样式，与活动限高守卫同范式读样式源码断言。
   */
  describe('UI-CONFIRM-FIT-1：替换输入框必须同盒 + 导航让位', () => {
    const styleSrc = () =>
      readFileSync(join(__dirname, '..', 'styles', 'chatStyles.ts'), 'utf-8') as string;

    /** 抽 `.write-confirm-card { … }` 首个声明块（不含 __body 等 BEM 子元素规则） */
    function cardRuleBody(): string {
      const m = styleSrc().match(/\.write-confirm-card\s*\{([^}]*)\}/);
      expect(m).not.toBeNull();
      return m?.[1] ?? '';
    }

    it('审批卡激活 ⇒ body 带 confirm-active（导航让位的判据面）', () => {
      mountChatView();
      expect(document.body.classList.contains('confirm-active')).toBe(false);
      dispatch({
        type: 'write_confirm_request',
        requestId: 'fit_show',
        targetPath: '/workspace/scripts/build.sh',
        tool: 'run_script',
        description: '执行脚本：build.sh',
        permission: 'owner',
        beforeContent: null,
        afterContent: null,
        hasDiff: false,
      });
      expect(document.body.classList.contains('confirm-active')).toBe(true);
    });

    it('收卡（宿主推 closed）⇒ 必须移除 confirm-active（残留 = 按钮永久消失，回不到最新消息）', () => {
      mountChatView();
      dispatch({
        type: 'write_confirm_request',
        requestId: 'fit_close',
        targetPath: '/workspace/scripts/build.sh',
        tool: 'run_script',
        description: '执行脚本：build.sh',
        permission: 'owner',
        beforeContent: null,
        afterContent: null,
        hasDiff: false,
      });
      expect(document.body.classList.contains('confirm-active')).toBe(true);
      dispatch({ type: 'write_confirm_closed', requestId: 'fit_close' });
      expect(document.body.classList.contains('confirm-active')).toBe(false);
    });

    it('点确认后仍处等待态 ⇒ 不移除（卡还在，按钮就该继续让位）', () => {
      mountChatView();
      dispatch({
        type: 'write_confirm_request',
        requestId: 'fit_wait',
        targetPath: '/workspace/scripts/build.sh',
        tool: 'run_script',
        description: '执行脚本：build.sh',
        permission: 'owner',
        beforeContent: null,
        afterContent: null,
        hasDiff: false,
      });
      (document.getElementById('writeConfirmOk') as HTMLButtonElement).click();
      // 是否移除只由「卡还在不在」决定，与「用户点没点」无关——这是等待态设计的直接推论
      expect(document.body.classList.contains('confirm-active')).toBe(true);
    });

    it('样式守卫：四条盒模型与 #inputWrap 对齐（缺任一条 = 替换瞬间盒子换形状）', () => {
      const body = cardRuleBody();
      expect(body).toMatch(/min-height:\s*var\(--input-wrap-min-h/);
      expect(body).toMatch(/border-radius:\s*var\(--radius-xl/);
      expect(body).toMatch(/background:\s*var\(--surface-input/);
      expect(body).toMatch(/box-sizing:\s*border-box/);
      // 顶边距必须归零：原本 margin: 8px 0 让替换后的起始线与输入框错开
      expect(body).toMatch(/margin:\s*0\b/);
    });

    it('样式守卫：卡片限高 + 内部滚动（diff 展开不得把消息区压没）', () => {
      const body = cardRuleBody();
      // 语义对（限高→滚动→防滚轮泄漏），三者缺一即失效：只删 overflow 内容被裁不可达，
      // 只删 overscroll 会滚穿到消息区。
      // 上限必须是令牌而非裸值（tokensClosure 裸值债硬门会拦）：--dim-2xl 语义即「提示卡最大高」。
      expect(body).toMatch(/max-height:\s*min\(50vh,\s*var\(--dim-2xl\)\)/);
      expect(body).toMatch(/overflow-y:\s*auto/);
      expect(body).toMatch(/overscroll-behavior:\s*contain/);
    });

    it('样式守卫：confirm-active 时一键到底按钮让位（display:none，不是上移）', () => {
      expect(styleSrc()).toMatch(
        /body\.confirm-active\s+\.scroll-to-bottom\s*\{[^}]*display:\s*none/,
      );
    });

    it('审批卡激活 ⇒ 抽屉入口一并让位；收卡后连同未读恢复（入口隐藏不等于清未读）', () => {
      mountChatView();
      const chip = document.getElementById('dockChip') as HTMLElement;
      // 先推一条 metrics：时间线有内容 ⇒ 抽屉入口本来可见（chipVisible 的另一支判据）
      dispatch({
        type: 'metrics',
        fingerprints: { systemPromptHash: 'abc123' },
        metrics: { llmCallCount: 1, toolFailureCount: 0, truncationCount: 0 },
      });
      expect(chip.hidden).toBe(false);
      dispatch({
        type: 'write_confirm_request',
        requestId: 'fit_chip',
        targetPath: '/workspace/scripts/build.sh',
        tool: 'run_script',
        description: '执行脚本：build.sh',
        permission: 'owner',
        beforeContent: null,
        afterContent: null,
        hasDiff: false,
        // 超时真源在宿主，经协议透传（缺省会走兜底异常路径，测试不该依赖兜底）
        timeoutMs: 60000,
      });
      // 卡已占据 inputBar 原位（同盒替身），入口留在上方会破「同盒」视觉且阻断态无承接面
      expect(chip.hidden).toBe(true);
      // 收卡后 dock.resolve() 重跑：入口恢复（未读位由活动抽屉域持有，未被清除）
      dispatch({ type: 'write_confirm_closed', requestId: 'fit_chip' });
      expect(chip.hidden).toBe(false);
    });
  });

  it('大纲导航条锚点守卫（HOST-NAV-1）：#roundNav 须与 #messages 同级，严禁挪回滚动容器内', () => {
    // 同款血训（planBar / scrollToBottomBtn / 审批卡三次实证）：#messages 是
    // overflow-y:auto 滚动容器，absolute 子元素随内容滚走/顶到消息流顶端——
    // 大纲条必须钉在视口右缘（body absolute），挪进 #messages 即「和会话记录一起滚走」。
    mountChatView();
    const nav = document.getElementById('roundNav') as HTMLElement;
    const messages = document.getElementById('messages') as HTMLElement;
    expect(messages.contains(nav)).toBe(false);
    expect(nav.parentElement).toBe(messages.parentElement);
    // 外壳结构：条列 + 命中盒 + 视觉盒（roundNav.ts 控制器 querySelector 的契约面；
    // 命中盒/视觉盒两层由 HOST-NAV-1 四轮引入，合并即重建「穿缝浮层闪退」缺陷）
    expect(nav.querySelector('.round-nav__track')).toBeTruthy();
    expect(nav.querySelector('.round-nav__panel')).toBeTruthy();
    expect(nav.querySelector('.round-nav__panel > .round-nav__list')).toBeTruthy();

    // 🔴 上一段 DOM 断言只覆盖**夹具**（chatViewTestEnv.ts 的手工镜像）。生产 buildHtml
    // 漏掉 list 时，真机 createRoundNav 会 fail-fast 抛错 ⇒ 整个 chatView 脚本中断、
    // 界面白屏，而这里照样全绿 —— 夹具守卫对生产模板完全没有约束力。故双读同一契约串
    // （沿用「审批卡位置源码守卫」的 readFileSync 范式）。
    const shell = '<div class="round-nav__panel"><div class="round-nav__list"></div></div>';
    for (const [label, file] of [
      ['生产', join(__dirname, '..', 'panels', 'chatPanelHtml.ts')],
      ['夹具', join(__dirname, 'helpers', 'chatViewTestEnv.ts')],
    ] as const) {
      expect(readFileSync(file, 'utf8'), `${label}骨架缺「命中盒 > 视觉盒」两层外壳`).toContain(
        shell,
      );
    }
  });

  it('载荷缺 timeoutMs 必显式报错（禁静默失效：倒计时无声消失且无痕可查）', () => {
    // 反向守卫：writeConfirmCardView.startCountdown 曾对非法 timeoutMs 静默 return——宿主一旦漏填
    // （真源漂移），倒计时无声消失，用户只见一张永不提示的卡，直到 30 分钟后突然被拒，
    // 现场无任何痕迹（与E2 同款病）。此处锁死「必须抛」，不锁抛的文案。
    mountChatView();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // 走 onMessage：异常由其兜底 catch 转 console.error，不炸测试。
    // 载荷用as never 绕过 TS——本用例正是要模拟「宿主违约、字段根本不存在」。
    dispatch(
      {
        type: 'write_confirm_request',
        requestId: 'wc_no_timeout',
        targetPath: '/workspace/z.ts',
        tool: 'write_file',
        description: '',
        permission: '',
        beforeContent: null,
        hasDiff: true,
      } as never,
      { preserveInvalid: true },
    );
    // onMessage 的 catch 必须被触发（＝确实抛了，不是静默 return）
    expect(spy).toHaveBeenCalled();
    const logged = spy.mock.calls.map((c) => String(c[0]) + ' ' + String(c[1] ?? '')).join('\n');
    expect(logged).toContain('timeoutMs');
    spy.mockRestore();
  });

  it('末段倒计时：剩余不足 60 秒才显示，文本由宿主透传的 timeoutMs 投影', () => {
    // 时长真源在宿主（CONFIRM_TIMEOUT_MS → 协议 timeoutMs），webview 只投影不自算——
    // 自算即真源双写，末段提示会与宿主实际拒绝时刻漂移。
    mountChatView();
    const countdown = document.getElementById('writeConfirmCountdown') as HTMLElement;
    // 远超末段窗口 ⇒ 静默（不打扰）
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_cd_far',
      targetPath: '/workspace/x.ts',
      tool: 'write_file',
      description: '',
      permission: '',
      beforeContent: null,
      afterContent: 'x',
      hasDiff: true,
      timeoutMs: 30 * 60 * 1000,
    });
    expect(countdown.hidden).toBe(true);
    // 落在末段窗口内 ⇒ 显示倒计时
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_cd_near',
      targetPath: '/workspace/y.ts',
      tool: 'run_command',
      description: 'rm -rf /tmp/x',
      permission: 'owner',
      beforeContent: null,
      hasDiff: false,
      timeoutMs: 30_000,
    });
    expect(countdown.hidden).toBe(false);
    expect(countdown.textContent).toContain('seconds until auto-reject');
  });

  it('末段倒计时：收卡即停表（不在关闭后残留倒计时）', () => {
    mountChatView();
    const countdown = document.getElementById('writeConfirmCountdown') as HTMLElement;
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_cd_stop',
      targetPath: '/workspace/z.ts',
      tool: 'write_file',
      description: '',
      permission: '',
      beforeContent: null,
      afterContent: 'z',
      hasDiff: true,
      timeoutMs: 30_000,
    });
    expect(countdown.hidden).toBe(false);
    dispatch({ type: 'write_confirm_closed', requestId: 'wc_cd_stop' });
    expect(countdown.hidden).toBe(true);
    expect(countdown.textContent).toBe('');
  });

  it('A 类阻断即替换 composer：审批卡挂起时输入框让位，宿主终结后才恢复', () => {
    // 方案 P1b：输入框在阻断期间整体让位（**替换**而非遮罩 —— 零新 z-index 层、零焦点陷阱），
    // 用户此刻只能做「确认/拒绝」这一个决定。🔴 恢复路径必须覆盖：漏了就永久卡死输入。
    // ⚠️ 2026-10-05 P5 落地 A 后恢复判据变了：点击**不再**立即恢复，须待宿主推
    // write_confirm_closed（=宿主已确认「请求终结且队列已空」）。这正是把 composer 让位的
    // 生命周期锚定在宿主事实上的意义——用户拒绝的那一刻起，输入框仍被占用（阻断未结束）。
    mountChatView();
    const inputWrap = document.getElementById('inputWrap') as HTMLElement;
    expect(inputWrap.hidden).toBe(false);
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_lock',
      targetPath: '/workspace/d.ts',
      tool: 'run_command',
      description: 'echo test',
      permission: 'owner',
      beforeContent: null,
      hasDiff: false,
      timeoutMs: 30 * 60 * 1000,
    });
    // 挂起中：输入框让位
    expect(inputWrap.hidden).toBe(true);
    // 焦点落到「拒绝」（安全默认，与 fail-closed 同向；composer 已隐藏，焦点不能丢到 body）
    expect(document.activeElement).toBe(document.getElementById('writeConfirmReject'));
    // 用户拒绝 ⇒ 进入等待态，**输入框仍让位**（阻断未结束，卡还要接下一条）
    (document.getElementById('writeConfirmReject') as HTMLButtonElement).click();
    expect(inputWrap.hidden).toBe(true);
    // 宿主推 closed（队列已空，请求真终结）⇒ composer 恢复
    dispatch({ type: 'write_confirm_closed', requestId: 'wc_lock' });
    expect(inputWrap.hidden).toBe(false);
  });

  it('A 类串行送审：连续两条确认期间 composer 全程让位（中途不闪回）', () => {
    // 回归锁：若某条路径在「点确认 → 宿主推下一条」之间让 composer 提前恢复，用户会在
    // 阻断未结束时拿到输入入口（A4 定的阻断语义被破坏），且视觉上表现为输入框一闪。
    mountChatView();
    const inputWrap = document.getElementById('inputWrap') as HTMLElement;
    const first: ExtensionToWebviewMessage = {
      type: 'write_confirm_request',
      requestId: 'wc_s1',
      targetPath: '/workspace/s1.ts',
      tool: 'run_command',
      description: 'git push',
      permission: 'owner',
      beforeContent: null,
      hasDiff: false,
      timeoutMs: 30 * 60 * 1000,
    };
    dispatch(first);
    expect(inputWrap.hidden).toBe(true);
    (document.getElementById('writeConfirmOk') as HTMLButtonElement).click();
    // 关键断言：点完确认，composer 依然隐藏
    expect(inputWrap.hidden).toBe(true);
    // 宿主推下一条（队列还有）⇒ 覆盖渲染，composer 继续让位
    dispatch({ ...first, requestId: 'wc_s2', targetPath: '/workspace/s2.ts' });
    expect(inputWrap.hidden).toBe(true);
    (document.getElementById('writeConfirmReject') as HTMLButtonElement).click();
    expect(inputWrap.hidden).toBe(true);
    // 最后一条终结 ⇒ 恢复
    dispatch({ type: 'write_confirm_closed', requestId: 'wc_s2' });
    expect(inputWrap.hidden).toBe(false);
  });

  it('B 类信息条不抢输入框：多条状态条同活也不替换 composer', () => {
    // 反向守卫：只有 A 类（阻断）才让位。若 B 类也让位，用户发消息会被无故剥夺入口。
    mountChatView();
    const inputWrap = document.getElementById('inputWrap') as HTMLElement;
    dispatch({ type: 'notice', level: 'error', message: '出错了' });
    dispatch({ type: 'file_changes', files: ['/workspace/a.ts', '/workspace/b.ts'] });
    expect(inputWrap.hidden).toBe(false);
  });

  it('🔴 源码级守卫：凡声明 display 的可见元素，一律须有[hidden] 兜底或被全局规则覆盖', () => {
    // 真机实锤（2026-10-05）：A 类阻断面板激活时确认卡显示在 composer「上方」而非替换之。
    // 根因＝ #inputWrap { display: flex } 覆盖了 HTML hidden 属性的 UA display:none，
    // 而 setComposerReplaced 写的inputWrap.hidden=true **确实为 true** ⇒ 上方那两条
    // 「hidden === true/false」断言全绿，而真机视觉纹丝不动 = 结构性假绿。
    // 为什么测试抓不到：①jsdom 不加载 <style> ②夹具HTML 不含样式表 ③hidden 是属性非计算样式。
    //
    // 本守卫读**生产样式表源码**（chatStyles.ts），对每个声明 display 且
    //「初始 hidden / 会被 JS 切 hidden」的容器类名，要求存在 [hidden] 兜底。
    // 新增此类元素若忘补兜底 ⇒ 此用例变红。
    const tokenSrc = readFileSync(join(__dirname, '..', 'styles', 'tokens.ts'), 'utf-8') as string;
    // 治本防线：全局兜底规则必须在（它覆盖全部，逐条补 [hidden] 是打补丁不是治本）。
    // 已提至 tokens.ts（chat/settings 两面板共用注入基），故在此校验 tokens 源。
    expect(tokenSrc).toMatch(/\[hidden\]\s*\{\s*display:\s*none\s*!important/);
    // 逐元素兜底断言已退役（2026-10-11 死代码清理）：全局 !important 规则严格强于
    // 任何逐元素非 important 兜底（含 JS 内联 display 场景），要求 #inputWrap[hidden]
    // 存在等于强迫死代码回归。本不变量由上方全局断言单点守住。
  });

  it('🔴 源码级守卫：活动时间线（.status-dock__timeline）必须限高 + 溢出滚动', () => {
    // 用户实测（2026-10-13）：活动历史有界（MAX_ACTIVITY_HISTORY=20）但抽屉体无 max-height，
    // 20 行全量铺开 ~440px 叠加收纳控件段/指标段后抽屉过长 ⇒ 限高 --dim-lg(160px) + 滚动。
    // jsdom 不算计算样式，与上方 [hidden] 守卫同范式读生产样式表源码断言。
    // 语义对（限高→滚动）是一对：只删 max-height ⇒ 被裁内容永不可达（overflow 形同隐藏），
    // 故两声明同断，删任一即红。
    const styleSrc = readFileSync(
      join(__dirname, '..', 'styles', 'chatStyles.ts'),
      'utf-8',
    ) as string;
    // 抽取 .status-dock__timeline 规则体（首个声明块，其后 :not([hidden]) + 相邻选择器变体不含 max-height）
    const ruleMatch = styleSrc.match(/\.status-dock__timeline\s*\{([^}]*)\}/);
    expect(ruleMatch).not.toBeNull();
    const body = ruleMatch?.[1] ?? '';
    expect(body).toMatch(/max-height:\s*var\(--dim-lg\)/);
    expect(body).toMatch(/overflow-y:\s*auto/);
    // 值与 token 真源同源：--dim-lg 注释明载「活动详情面板高」——本守卫同时兑现该注释，
    // 若有人误删 var(--dim-lg) 改魔法数字（如 160px 裸值），下方 tokens 断言变红提示回源。
    const tokenSrc = readFileSync(join(__dirname, '..', 'styles', 'tokens.ts'), 'utf-8') as string;
    expect(tokenSrc).toMatch(/--dim-lg:\s*160px/);
  });

  it('🔴 源码级守卫：终态标签收口底栏（五档 :has 规则 + 正文尾压制 + 宿主尾兜底 + 键面/文案分离）', () => {
    // 形态定案（2026-10-13 终态标签收口底栏，布局返修同日）：completed/user-interrupted/
    // error-interrupted/recovered-interrupted/shutdown-interrupted 五态标签挂 round-group 底栏 ::after（time 之后），
    // 正文尾回归光标纯度。recovered 档 = 崩溃恢复（打捞补写的 aborted，见 interruptedSalvage）；
    // shutdown 档 = 宿主退出收场中止在途轮（DSK-253，既不冒充用户停也不冒充错误）。
    // B9-A 起属性值与文案分离：选择器用语言无关键（data-terminus）、可见文案走
    // data-terminus-label / --terminus-label（见 statusAttrs）——本守卫同时锁这两条通道。
    // jsdom 不算计算样式，读生产样式表源码断言（与活动限高守卫同范式）——删任一档规则即红。
    const styleSrc = readFileSync(
      join(__dirname, '..', 'styles', 'chatStyles.ts'),
      'utf-8',
    ) as string;
    // 四档标签位点齐全（载体泛匹配 [data-terminus]，有正文挂 body、中断轮挂宿主）
    for (const term of [
      'completed',
      'user-interrupted',
      'error-interrupted',
      'recovered-interrupted',
      'shutdown-interrupted',
    ]) {
      expect(styleSrc).toContain(`:has([data-terminus='${term}']) .round-group__footer::after`);
    }
    // 键面禁回退：属性值里不得再出现任何 CJK（否则「翻译文案 = 改选择器」，换语言即断样式）
    expect(styleSrc).not.toMatch(/data-terminus='[^']*[\u4e00-\u9fff][^']*'/);
    // 两端分布（实测返修 2026-10-13「底部单边倒」）：auto margin 挂 footer 内 .msg-time
    // ——time+标签成组靠右、操作按钮独占左端。首版挂在 ::before 上（首子伪元素吸收
    // 全部余量把整组挤右端）即此 bug，断言两者互斥防回退：标签规则含 auto margin 即红
    const footerTime = styleSrc.match(/\.round-group__footer \.msg-time\s*\{([^}]*)\}/);
    expect(footerTime?.[1] ?? '').toMatch(/margin-left:\s*auto/);
    const termRule = styleSrc.match(
      /:has\(\[data-terminus='completed'\]\) \.round-group__footer::after\s*\{([^}]*)\}/,
    );
    expect(termRule?.[1] ?? '').not.toMatch(/margin-left:\s*auto/);
    // 已完成正文尾压制必须**限定容器内**（.round-group 前缀）——容器外回退终态基础档
    // attr(data-terminus-label) 文字自足承接；若全局压制，无 roundId 兜底轮（ensureRoundGroup
    // 不建容器）终态无任何展示位而静默消失（2026-10-19 修复「底栏偶尔不显示」的核心不变量）
    const doneBody = styleSrc.match(
      /\.round-group\s+\.msg-body\[data-terminus='completed'\]::after\s*\{([^}]*)\}/,
    );
    expect(doneBody?.[1] ?? '').toMatch(/content:\s*none/);
    // 反断言：不得存在**无容器前缀**的全局压制（负向锁定，防回退到「容器外也压死」= 静默消失）
    expect(styleSrc).not.toMatch(
      /(?<!\.round-group )\.msg-body\[data-terminus='completed'\]::after\s*\{/,
    );
    // 基础档兜底改读载体自身 label 属性（容器外 = 唯一展示位；不得再写字面量文案）
    const baseBody = styleSrc.match(
      /\.msg-body\[data-terminus\]::after\s*\{\s*content:\s*attr\(data-terminus-label\)/,
    );
    expect(baseBody).not.toBeNull();
    // 异常态正文尾兜底：红字着色（文案统一由基础档 attr(data-terminus-label) 承接，
    // 勿在此另写一份 content —— 两份文案必漂移；detail 摘要通道随 error 分支退役）
    expect(styleSrc).toMatch(
      /\.msg-body\[data-terminus='error-interrupted'\]::after\s*\{[^}]*color:/,
    );
    // 异常中断正文尾压制限定容器内（与已完成档同构）：done 恒携 roundStatus 定格终态并
    // settle footer，容器内由底栏红字标签承接（正文尾双显退役）
    const errSuppress = styleSrc.match(
      /\.round-group \.msg-body\[data-terminus='error-interrupted'\]::after\s*\{([^}]*)\}/,
    );
    expect(errSuppress?.[1] ?? '').toMatch(/content:\s*none/);
    // 中断终态「容器外」兜底（宿主块尾）：用户中断/异常中断各一条内容规则 + 容器内压制规则
    // ——无 roundId 的中断轮容器缺席，宿主体尾是唯一展示位（与上文 body 兜底同一相位机制）
    for (const term of [
      'user-interrupted',
      'error-interrupted',
      'recovered-interrupted',
      'shutdown-interrupted',
    ]) {
      const hostTail = styleSrc.match(
        new RegExp(`\\.msg\\.assistant\\[data-terminus='${term}'\\]::after\\s*\\{([^}]*)\\}`),
      );
      expect(hostTail?.[1] ?? '').toContain('content: attr(data-terminus-label)');
    }
    // 容器内压制宿主块尾（避免与底栏标签双显；与「单一位点」纪律配套）——两条选择器同组
    const hostSuppress = styleSrc.match(
      /\.round-group \.msg\.assistant\[data-terminus='user-interrupted'\]::after,[^}]*content:\s*none/,
    );
    expect(hostSuppress).not.toBeNull();
    expect(styleSrc).toMatch(/\.round-group \.msg\.assistant\[data-terminus='error-interrupted'\]/);
  });

  it('审批卡终结通知：write_confirm_closed 收卡，收卡后按钮不再回传（僵尸交互不留）', () => {
    // 缺口背景：宿主超时自动拒绝时，webview 不知道请求已死 ⇒ 卡残留、按钮点了没反应
    // （对照后台任务行「终态无终止按钮」的既有纪律）。终结通知补上这一唯一真源。
    const { postMessage } = mountChatView();
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_close',
      targetPath: '/workspace/a.ts',
      tool: 'write_file',
      description: '',
      permission: '',
      beforeContent: null,
      afterContent: 'a',
      hasDiff: true,
      timeoutMs: 30 * 60 * 1000,
    });
    const card = document.getElementById('writeConfirmCard') as HTMLElement;
    expect(card.hasAttribute('hidden')).toBe(false);
    // 宿主侧终结（用户裁决 / 超时自动拒绝同源）
    dispatch({ type: 'write_confirm_closed', requestId: 'wc_close' });
    expect(card.hasAttribute('hidden')).toBe(true);
    // 收卡后点确认不得再回传（requestId 已清空）
    (document.getElementById('writeConfirmOk') as HTMLButtonElement).click();
    const answers = postMessage.mock.calls.filter(
      (args) => (args[0] as { type?: string }).type === 'write_confirm_answer',
    );
    expect(answers.length).toBe(0);
  });

  it('审批卡终结通知：requestId 不匹配不关当前卡（旧终结通知不得关掉新卡）', () => {
    mountChatView();
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_new',
      targetPath: '/workspace/b.ts',
      tool: 'run_command',
      description: 'ls',
      permission: 'owner',
      beforeContent: null,
      hasDiff: false,
      timeoutMs: 30 * 60 * 1000,
    });
    dispatch({ type: 'write_confirm_closed', requestId: 'wc_stale' });
    const card = document.getElementById('writeConfirmCard') as HTMLElement;
    expect(card.hasAttribute('hidden')).toBe(false);
  });

  it('A 类恒主位：确认卡与 error 通知同活时确认卡仍占主位（被收纳 = 不可见 = 超时拒绝）', () => {
    // 方案 §九 A2：确认卡一旦被 StatusDock 收进浮层就不可见，30 分钟后 fail-closed 自动拒绝
    // —— 正是「命令确认不弹 UI」的同款病灶。error 被收纳仍可从图标条点开，代价不对称。
    mountChatView();
    // error 走 fixed 豁免（activity 恒主位的既有语义）
    dispatch({ type: 'notice', level: 'error', message: '出错了' });
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_head',
      targetPath: '/workspace/c.ts',
      tool: 'write_file',
      description: '',
      permission: '',
      beforeContent: null,
      afterContent: 'c',
      hasDiff: true,
      timeoutMs: 30 * 60 * 1000,
    });
    const card = document.getElementById('writeConfirmCard') as HTMLElement;
    const activity = document.getElementById('activityBar') as HTMLElement;
    // 确认卡在主位（可见、不在收纳浮层内）
    expect(card.hasAttribute('hidden')).toBe(false);
    expect(card.closest('.status-dock__panel')).toBeNull();
    // error 条让位被收纳（A 类恒主位优先于 error 豁免）
    expect(activity.closest('.status-dock__panel')).not.toBeNull();
  });

  it('审批卡位置源码守卫：生产 buildHtml 模板中卡为骨架层（缩进 2 空格，非 #messages 内 4 空格）', () => {
    // S9 防线：测试夹具 chatViewTestEnv.ts 的 HTML 是生产 buildHtml 的**手工镜像**，
    // 仅靠 DOM 层守卫会在夹具漂移时失效。此处直接锁生产模板（沿用 iconLanguage /
    // tokensClosure 的 readFileSync 范式），夹具漂了生产也跑不掉。
    const src = readFileSync(join(__dirname, '..', 'panels', 'chatPanelHtml.ts'), 'utf8');
    // 缩进 2 空格 = 面板骨架层（与 #messages / #inputBar 同级）；4 空格 = 嵌在 #messages 内
    expect(/^ {2}<div id="writeConfirmCard"/m.test(src)).toBe(true);
    expect(/^ {4,}<div id="writeConfirmCard"/m.test(src)).toBe(false);
    // 且必须排在 #inputBar 之前（输入区紧上方）
    expect(src.indexOf('<div id="writeConfirmCard"')).toBeLessThan(
      src.indexOf('<div id="inputBar">'),
    );
  });

  it('审批卡按钮基类守卫：生产与夹具两键静态带 write-confirm-card__btn，等待态周期 JS 不增删类', () => {
    // 等待态样式真源 = CSS `.write-confirm-card__btn[disabled]`（chatStyles.ts）。基类必须
    // 静态在骨架上、由原生 disabled 触发——若改回「进等待态时 JS 补类」，漏补的键会
    // disabled=true 却无等待态样式（悬停仍手型、无降透明），且 jsdom 证不了计算样式。
    const prod = readFileSync(join(__dirname, '..', 'panels', 'chatPanelHtml.ts'), 'utf8');
    const fixture = readFileSync(join(__dirname, 'helpers', 'chatViewTestEnv.ts'), 'utf8');
    for (const [label, src] of [
      ['生产', prod],
      ['夹具', fixture],
    ] as const) {
      expect(src, `${label}骨架缺拒绝键基类`).toContain(
        'id="writeConfirmReject" class="write-confirm-card__btn write-confirm-card__btn--reject"',
      );
      expect(src, `${label}骨架缺确认键基类`).toContain(
        'id="writeConfirmOk" class="write-confirm-card__btn write-confirm-card__btn--ok"',
      );
    }
    // DOM 层：等待态进出全程两键基类在场（JS 只翻 disabled，不碰 classList）
    mountChatView();
    const ok = document.getElementById('writeConfirmOk') as HTMLButtonElement;
    const reject = document.getElementById('writeConfirmReject') as HTMLButtonElement;
    dispatch({
      type: 'write_confirm_request',
      requestId: 'wc_basecls',
      targetPath: '/workspace/src/base.ts',
      tool: 'write_file',
      description: '写文件：base.ts',
      permission: '',
      beforeContent: 'a',
      afterContent: 'b',
      hasDiff: true,
      timeoutMs: 30 * 60 * 1000,
    });
    ok.click(); // 进等待态
    expect(ok.disabled).toBe(true);
    expect(ok.classList.contains('write-confirm-card__btn')).toBe(true);
    expect(reject.classList.contains('write-confirm-card__btn')).toBe(true);
    dispatch({ type: 'write_confirm_closed', requestId: 'wc_basecls' }); // 收卡退等待态
    expect(ok.classList.contains('write-confirm-card__btn')).toBe(true);
    expect(reject.classList.contains('write-confirm-card__btn')).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════
// 技能启停 · 对话区（用户通道）显式标注
// ═══════════════════════════════════════════════════════════
// 缺陷：`skills_loaded` 的 `disabled` 字段被 `map` 丢弃 ⇒ 用户通道看不出技能已禁用，
// 选中即**静默落空**（技能不注入、界面零提示，对照主流 `off` 态按名调用明确报错）。
// 本区块锁住两处**显示**标记（下拉项 + chip）；**拦截**刻意不落在 webview ——
// 一次配置重载不同步（`pushSkillList` 不随配置变更重推）即会造成「配置已允许、UI 却拒绝」
// 的假拒绝，故拒绝只在 host 侧以 `isSkillDisabled` 真源判定后发 notice。
describe('技能启停：对话区（用户通道）显式标注（SKILL-S2）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  /** 分发 skills_loaded：一条启用 + 一条禁用（同一清单，差异只在 disabled 标记） */
  function dispatchSkills(): void {
    dispatch({
      type: 'skills_loaded',
      skills: [
        { name: '正常技能', description: 'd', layer: 'builtin' },
        { name: '已禁用技能', description: 'd', layer: 'builtin', disabled: true },
      ],
    });
  }

  it('skills_loaded 带 disabled → 下拉项标 is-disabled + 「已禁用」后缀，且条目保留不隐藏', () => {
    mountChatView();
    dispatchSkills();
    // 技能菜单已内联进加号面板：列表宿主就是 .skill-picker 容器（COMPOSER-PLUS-FLAT-1）。
    const menu = document.querySelector('.skill-picker') as HTMLElement;
    const off = menu.querySelector('[data-treedd-id="已禁用技能"]') as HTMLElement;
    const on = menu.querySelector('[data-treedd-id="正常技能"]') as HTMLElement;
    // 标记在：弱化 + 后缀（复用设置页同一词汇，不新增术语）
    expect(off.classList.contains('is-disabled')).toBe(true);
    expect(off.querySelector('.treedd__item-note')?.textContent).toBe('Disabled');
    // 标记不在：启用中的技能不得被误标（反向守卫，防「一刀切标禁用」）
    expect(on.classList.contains('is-disabled')).toBe(false);
    expect(on.querySelector('.treedd__item-note')).toBeNull();
    // 条目保留：静默隐藏会让用户误判「技能消失了」（禁用的是生效性，不是存在性）
    expect(menu.querySelector('[data-treedd-id="已禁用技能"]')).not.toBeNull();
  });

  it('选中已禁用技能 → chip 标 is-disabled + 「已禁用」（不拦截：选择本身仍是合法操作）', () => {
    mountChatView();
    dispatchSkills();
    (document.querySelector('.skill-picker [data-treedd-id="已禁用技能"]') as HTMLElement).click();
    const chip = document.querySelector('#skillChips .skill-chip') as HTMLElement;
    expect(chip.querySelector('.skill-chip__name')?.textContent).toBe('已禁用技能');
    expect(chip.classList.contains('is-disabled')).toBe(true);
    expect(chip.querySelector('.skill-chip__note')?.textContent).toBe('Disabled');
    // 「不拦截」的判据 = chip 仍被创建（技能仍挂在 composer 上，发送时才由 host 判定）。
    // 若改成「禁止选择」（currentSkill 置 null），chip 直接不存在 → 上一行断言即红。
  });

  it('选中启用技能 → chip 无禁用标记（反向守卫，防「一律标记」）', () => {
    mountChatView();
    dispatchSkills();
    (document.querySelector('.skill-picker [data-treedd-id="正常技能"]') as HTMLElement).click();
    const chip = document.querySelector('#skillChips .skill-chip') as HTMLElement;
    expect(chip.classList.contains('is-disabled')).toBe(false);
    expect(chip.querySelector('.skill-chip__note')).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════
// 右键「添加到对话」：输入盒上方引用气泡（file/folder 二态 · 去重 · 发送即清空）
// 与技能 chip 同构复用 .skill-chip* 样式；SSOT = currentRefs 数组（addRefs 合并去重、渲染唯一）。
// ═══════════════════════════════════════════════════════════
describe('添加到对话：引用气泡（file/folder · 去重 · 发送清空）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('addRef(file) → 输入盒上方出现引用气泡（文件名可辨 + × 移除）', () => {
    mountChatView();
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    const chips = document.querySelectorAll('#refChips .skill-chip');
    expect(chips.length).toBe(1);
    // HOST-CTX-17：可见文本只含文件名（全路径降级到 title / aria-label，见专用守卫例）
    expect(chips[0].querySelector('.skill-chip__name')?.textContent).toBe('foo.ts');
    expect(chips[0].querySelector('.skill-chip__remove')).not.toBeNull();
  });

  it('addRef(folder) → 同样渲染气泡（file/folder 二态共用样式）', () => {
    mountChatView();
    dispatch({ type: 'addRef', refs: [{ path: 'src/utils', kind: 'folder' }] });
    const chips = document.querySelectorAll('#refChips .skill-chip');
    expect(chips.length).toBe(1);
    expect(chips[0].querySelector('.skill-chip__name')?.textContent).toBe('utils');
  });

  it('引用 chip 可见文本只含文件名、完整路径不丢（HOST-CTX-17 降噪）', () => {
    mountChatView();
    dispatch({
      type: 'addRef',
      refs: [{ path: 'src/webview/scripts/chatView.ts', kind: 'file' }],
    });
    const chip = document.querySelector('#refChips .skill-chip') as HTMLElement;
    const name = chip.querySelector('.skill-chip__name') as HTMLElement;
    expect(name.textContent).toBe('chatView.ts');
    // 全路径仍在三处：title（hover 消歧）/ aria-label（屏幕阅读器）/ 上行载荷（功能面）
    expect(name.title).toContain('src/webview/scripts/chatView.ts');
    expect(chip.querySelector('.skill-chip__remove')?.getAttribute('aria-label')).toContain(
      'src/webview/scripts/chatView.ts',
    );
  });

  it('引用 chip title 首句即指针语义（CTX-6①：挂了 ≠ 注入了，目录尤其如此）', () => {
    mountChatView();
    // 目录是重灾区：用户以为整目录内容已注入，实际信封只给一张目录地图（按需 list_dir）
    dispatch({ type: 'addRef', refs: [{ path: 'src/utils', kind: 'folder' }] });
    const chip = document.querySelector('#refChips .skill-chip') as HTMLElement;
    const title = chip.querySelector('.skill-chip__name')?.getAttribute('title') ?? '';
    expect(title).toContain('Pointer only');
    expect(title).toContain('reads the content on demand');
    expect(title).toContain('Click to open in the editor');
  });

  it('同一 path 重复 addRef 只留一个气泡（去重，SSOT = currentRefs）', () => {
    mountChatView();
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    expect(document.querySelectorAll('#refChips .skill-chip').length).toBe(1);
  });

  it('× 移除 → 气泡消失且 refChips 收起 hidden', () => {
    mountChatView();
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    const chip = document.querySelector('#refChips .skill-chip') as HTMLElement;
    (chip.querySelector('.skill-chip__remove') as HTMLElement).click();
    expect(document.querySelectorAll('#refChips .skill-chip').length).toBe(0);
    expect(document.getElementById('refChips')?.hasAttribute('hidden')).toBe(true);
  });

  it('发送时引用随 input 带走，且发送后气泡清空（一次性挂载，不泄漏后续消息）', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    const send = document.getElementById('send') as HTMLButtonElement;
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    input.value = '讲讲这个文件';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    send.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'send',
      text: '讲讲这个文件',
      refs: [{ path: 'src/foo.ts', kind: 'file' }],
    });
    // 发送后清空：无残留气泡
    expect(document.querySelectorAll('#refChips .skill-chip').length).toBe(0);
  });

  it('无引用时发送载荷不含 refs 字段（向后兼容，不污染纯文本消息）', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    const send = document.getElementById('send') as HTMLButtonElement;
    input.value = '普通提问';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    send.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'input', kind: 'send', text: '普通提问' });
  });

  // ── CTX-7：批量出口「清空全部引用」──
  it('清空全部：按钮随引用出现，点击后全部 chip 消失且行收起（纯本地，无上行消息）', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'addRef',
      refs: [
        { path: 'src/foo.ts', kind: 'file' },
        { path: 'src/bar.ts', kind: 'file' },
      ],
    });
    const clear = document.querySelector('#refChips .ref-chips__clear') as HTMLElement;
    expect(clear).not.toBeNull();
    clear.click();
    expect(document.querySelectorAll('#refChips .skill-chip').length).toBe(0);
    expect(document.getElementById('refChips')?.hasAttribute('hidden')).toBe(true);
    // 纯本地过滤（SSOT = currentRefs），不照抄 pending-queue 的上行清空（其 SSOT 在宿主）
    const ups = (postMessage as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => (c[0] as { type?: string }).type,
    );
    expect(ups).not.toContain('clear_refs');
  });

  it('清空全部连 pinned 一并清（与 ✕ 语义一致：🔒 只管发送后是否保留）', () => {
    mountChatView();
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    (document.querySelector('#refChips .skill-chip__pin') as HTMLElement).click();
    // 前置确认：chip 已钉住
    expect(
      (document.querySelector('#refChips .skill-chip') as HTMLElement).classList.contains(
        'is-pinned',
      ),
    ).toBe(true);
    (document.querySelector('#refChips .ref-chips__clear') as HTMLElement).click();
    expect(document.querySelectorAll('#refChips .skill-chip').length).toBe(0);
  });

  it('清空范围只及引用：活动文件 chip 不受牵连，行不收起（两类 chip 显隐判据独立）', () => {
    mountChatView();
    dispatch({
      type: 'active_file',
      projection: { kind: 'attached', label: 'docs/a.md', injected: false },
    });
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    (document.querySelector('#refChips .ref-chips__clear') as HTMLElement).click();
    // 引用没了，活动文件 chip 还在（CTX-3 本会话开关是宿主投影，webview 不得代管）
    const active = document.querySelector('#refChips .active-file-chip') as HTMLElement;
    expect(active).not.toBeNull();
    expect(document.getElementById('refChips')?.hasAttribute('hidden')).toBe(false);
  });

  it('无引用（纯活动文件）→ 无清空按钮（批量出口只属引用行）', () => {
    mountChatView();
    dispatch({
      type: 'active_file',
      projection: { kind: 'attached', label: 'docs/a.md', injected: false },
    });
    expect(document.querySelector('#refChips .ref-chips__clear')).toBeNull();
  });

  // ── HOST-CTX-1：输入框 @ 提及（触发 → QuickPick 挂载 → 撤除触发字符）──
  it('键入 @ → 上行 mention_open，@ 照常落入文本（取消场景零扰动）', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '帮我看';
    // jsdom 的 keydown 不自动插字符：手动预置光标位（浏览器 keydown 期 selectionStart 即触发点）
    input.setSelectionRange(3, 3);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: '@', bubbles: true }));
    expect(postMessage).toHaveBeenCalledWith({ type: 'mention_open' });
    // 模拟浏览器随后把 '@' 插入文本：光标位 3 = 触发点
    input.value = '帮我看@';
  });

  it('mention 通道挂载成功 → 触发点的 @ 被撤除（文本回到键入前）', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '帮我看';
    input.setSelectionRange(3, 3);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: '@', bubbles: true }));
    // 模拟浏览器插入 '@'（触发点 offset=3 → @ 在 value[2]）
    input.value = '帮我看@';
    input.setSelectionRange(4, 4);
    dispatch({ type: 'addRef', refs: [{ path: 'src/a.ts', kind: 'file' }], source: 'mention' });
    // @ 被撤、chip 已挂、引用仍会随发送上行（挂引用语义不变，@ 只是快捷键）
    expect(input.value).toBe('帮我看');
    expect(document.querySelectorAll('#refChips .skill-chip').length).toBe(1);
    expect(postMessage).toHaveBeenCalledWith({ type: 'mention_open' });
  });

  it('focus_input 归还焦点到输入框（HOST-CTX-16：QuickPick 收场后继续打字不用点鼠标）', () => {
    mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    // 先把焦点弄丢（模拟 QuickPick 开着——焦点被宿主全局 UI 拿走的状态）。用 blur 而非
    // 「focus 别的元素」：#send 在空输入时是 disabled、吃不到焦点（实测踩过，假红），
    // blur 对焦点态无前提要求。不先弄丢的话焦点本就在输入框，断言会假绿。
    input.focus();
    input.blur();
    expect(document.activeElement).not.toBe(input);
    // Esc 取消后 @ 保留在正文：焦点归还只动焦点、不动文本（撤不撤归 addRef 的 source 分支）
    input.value = '帮我@';
    dispatch({ type: 'focus_input' });
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('帮我@');
  });

  it('普通 addRef（右键入口，无 source）→ 不撤正文里的 @（防误删邮箱等合法字样）', () => {
    mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '联系 foo@bar.com 看';
    dispatch({ type: 'addRef', refs: [{ path: 'src/a.ts', kind: 'file' }] });
    expect(input.value).toBe('联系 foo@bar.com 看');
  });

  // ── HOST-CTX-11：撤除判据的守卫（此前唯一语义判据零测试，实测删掉该行全绿）──
  it('offset 失效（触发后文本被编辑，落点已非 @）→ 不撤不猜', () => {
    mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '帮我看';
    input.setSelectionRange(3, 3);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: '@', bubbles: true }));
    // 用户在 QuickPick 打开期间继续编辑：触发点 offset=3 已被别的字符占据
    input.value = '帮我看xyz';
    input.setSelectionRange(6, 6);
    dispatch({ type: 'addRef', refs: [{ path: 'src/a.ts', kind: 'file' }], source: 'mention' });
    // 落点不是 @ ⇒ 原样不动：宁可残留一个 @，也不删错一个字（引用 chip 照常挂）
    expect(input.value).toBe('帮我看xyz');
    expect(document.querySelectorAll('#refChips .skill-chip').length).toBe(1);
  });

  it('offset 越界（触发后 @ 已被删除）→ 不撤不猜', () => {
    mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '帮我看';
    input.setSelectionRange(3, 3);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: '@', bubbles: true }));
    // 用户把刚键入的 @ 删掉：offset=3 现已越界（length=3）
    input.value = '帮我看';
    dispatch({ type: 'addRef', refs: [{ path: 'src/a.ts', kind: 'file' }], source: 'mention' });
    expect(input.value).toBe('帮我看');
    expect(document.querySelectorAll('#refChips .skill-chip').length).toBe(1);
  });

  // ── HOST-CTX-13：触发判据从「按键」改「文本事实」——IME / 粘贴路径 ──
  // keydown 路径的判据是 e.key === '@'（按键事实，依赖键盘布局与 IME 行为）；中文输入法
  // 插入的 @ 不保证走 keydown、粘贴 @ 根本不产生 keydown ⇒ 真机实测「需要英文 @ 才有反应」。
  // 兜底判据落在 input 事件：光标前一个字符恰为 '@' 且 inputType 属 insert 家族。
  it('中文输入法插入 @（inputType=insertText）→ 上行 mention_open（IME 不走 keydown）', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    // IME 插入后字符已落位、光标在 @ 之后（与 keydown 期的「尚未落入」相反）
    input.value = '帮我@';
    input.setSelectionRange(3, 3);
    input.dispatchEvent(
      new InputEvent('input', { inputType: 'insertText', data: '@', bubbles: true }),
    );
    expect(postMessage).toHaveBeenCalledWith({ type: 'mention_open' });
  });

  it('粘贴 @（inputType=insertFromPaste）→ 上行（该路径无 keydown 可言）', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '帮我@';
    input.setSelectionRange(3, 3);
    input.dispatchEvent(
      new InputEvent('input', { inputType: 'insertFromPaste', data: '@', bubbles: true }),
    );
    expect(postMessage).toHaveBeenCalledWith({ type: 'mention_open' });
  });

  it('删除到 @ 前（inputType=deleteContentBackward）→ 不上行（防把删除误判成插入）', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    // 用户在「帮我@x」里向前删掉「我」：结果态「帮@x」、光标仍在 @ 之后。
    // 若无 inputType 判据，光标前恰为 @ 会被误判成「刚插入了 @」而弹列表。
    input.value = '帮@x';
    input.setSelectionRange(3, 3);
    input.dispatchEvent(
      new InputEvent('input', { inputType: 'deleteContentBackward', bubbles: true }),
    );
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'mention_open' });
  });

  it('IME 路径触发 → 挂载成功后同样按触发点撤除（offset = selectionStart - 1）', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    // IME 插入后字符已落位：'@' 在索引 2、光标在 3 —— 触发点须算成 2（字符已插入，
    // 与 keydown 期「尚未落入、offset 即落点」相反）。
    input.value = '帮我@';
    input.setSelectionRange(3, 3);
    input.dispatchEvent(
      new InputEvent('input', { inputType: 'insertText', data: '@', bubbles: true }),
    );
    expect(postMessage).toHaveBeenCalledWith({ type: 'mention_open' });
    dispatch({ type: 'addRef', refs: [{ path: 'src/a.ts', kind: 'file' }], source: 'mention' });
    // 端到端断言：@ 被撤且**前一个字没被误删**——若 offset 忘了减 1，删的会落在索引 3
    // （越界 → 不撤，残留 @）或错位字符，而此前三条 IME 用例只断言上行、无一能抓到。
    expect(input.value).toBe('帮我');
    expect(document.querySelectorAll('#refChips .skill-chip').length).toBe(1);
  });
});

// ═══════════════════════════════════════════════════════════
// 常驻锁（pinned）：chip 发送后是否保留——引用与技能**同默认**：选中即挂、发完即清；
// 锁（pinned=true）= 会话级钉住，写进会话元数据、跨重启接得上（0.9.0）。
// SSOT = chip 的 pinned 属性（两类 chip 共用同一判据，不另建 pinned 数组）；
// pinned 随 `input.kind='pin'` 上行即时落盘，也随 send 载荷上行（草稿期补落）；
// ═══════════════════════════════════════════════════════════
describe('常驻锁 pinned：🔒 切换 · 发送保留 · 钉住上浮', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  /** 派发一条已启用技能清单（供 skill chip 用例选中） */
  function dispatchSkills(): void {
    dispatch({
      type: 'skills_loaded',
      skills: [{ name: '正常技能', description: 'd', layer: 'builtin' }],
    });
  }

  it('引用默认不钉住；🔒 后 chip 得 is-pinned，且发送后仍保留（核心：不再消失）', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    const send = document.getElementById('send') as HTMLButtonElement;
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    const chip = document.querySelector('#refChips .skill-chip') as HTMLElement;
    // 默认不钉住（反向守卫：默认钉会让「发送即清」现状静默反转）
    expect(chip.classList.contains('is-pinned')).toBe(false);
    (chip.querySelector('.skill-chip__pin') as HTMLElement).click();
    expect(
      (document.querySelector('#refChips .skill-chip') as HTMLElement).classList.contains(
        'is-pinned',
      ),
    ).toBe(true);
    input.value = '讲讲';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    send.click();
    // 钉住的仍随本轮消息发出（模型每轮要完整上下文），并带上钉住标记（宿主据此写会话元数据）
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'send',
      text: '讲讲',
      refs: [{ path: 'src/foo.ts', kind: 'file', pinned: true }],
    });
    // 发送后保留不消失
    const after = document.querySelectorAll('#refChips .skill-chip');
    expect(after.length).toBe(1);
    expect(after[0].querySelector('.skill-chip__name')?.textContent).toBe('foo.ts');
  });

  it('引用取消常驻（再点 🔒）→ 退回 transient：下一轮发送后清除', () => {
    mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    const send = document.getElementById('send') as HTMLButtonElement;
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    const pin = () =>
      document.querySelector('#refChips .skill-chip .skill-chip__pin') as HTMLElement;
    pin().click(); // 钉住
    pin().click(); // 取消
    expect(
      (document.querySelector('#refChips .skill-chip') as HTMLElement).classList.contains(
        'is-pinned',
      ),
    ).toBe(false);
    input.value = 'x';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    send.click();
    expect(document.querySelectorAll('#refChips .skill-chip').length).toBe(0);
  });

  it('钉住的引用上浮到附件行最前（锁定在顶部）', () => {
    mountChatView();
    dispatch({ type: 'addRef', refs: [{ path: 'a-first.ts', kind: 'file' }] });
    dispatch({ type: 'addRef', refs: [{ path: 'b-second.ts', kind: 'file' }] });
    const names = () =>
      [...document.querySelectorAll('#refChips .skill-chip .skill-chip__name')].map(
        (n) => n.textContent,
      );
    expect(names()).toEqual(['a-first.ts', 'b-second.ts']); // 均未钉 → 插入序
    (
      document
        .querySelectorAll('#refChips .skill-chip')[1]
        .querySelector('.skill-chip__pin') as HTMLElement
    ).click();
    expect(names()).toEqual(['b-second.ts', 'a-first.ts']); // 钉住者上浮，同组内序不变
  });

  it('技能默认不钉住（与引用对齐「发完即清」）→ chip 无 is-pinned，发送后清除', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    const send = document.getElementById('send') as HTMLButtonElement;
    dispatchSkills();
    (document.querySelector('.skill-picker [data-treedd-id="正常技能"]') as HTMLElement).click();
    expect(
      (document.querySelector('#skillChips .skill-chip') as HTMLElement).classList.contains(
        'is-pinned',
      ),
    ).toBe(false);
    input.value = 'x';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    send.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'send',
      text: 'x',
      skillName: '正常技能',
      skillPinned: false,
    });
    // 发完即清：未钉住的技能 chip 不再跟到下一轮
    expect(document.querySelectorAll('#skillChips .skill-chip').length).toBe(0);
  });

  it('技能钉住（显式🔒）→ 发送后保留，且发送载荷带 skillPinned=true', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    const send = document.getElementById('send') as HTMLButtonElement;
    dispatchSkills();
    (document.querySelector('.skill-picker [data-treedd-id="正常技能"]') as HTMLElement).click();
    (document.querySelector('#skillChips .skill-chip .skill-chip__pin') as HTMLElement).click();
    input.value = 'x';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    send.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'send',
      text: 'x',
      skillName: '正常技能',
      skillPinned: true,
    });
    expect(document.querySelectorAll('#skillChips .skill-chip').length).toBe(1);
  });

  // 修复的既有 bug：切会话完全不清技能 chip ⇒ A 会话挂的技能会跟到 B 继续发出去。
  // 判据 = clear_ok 后 composer 为空（回种由宿主随后按目标会话元数据推送）。
  it('切会话不泄漏：clear_ok 清空技能 chip（A 挂的技能不得跟到 B）', () => {
    mountChatView();
    dispatchSkills();
    (document.querySelector('.skill-picker [data-treedd-id="正常技能"]') as HTMLElement).click();
    expect(document.querySelectorAll('#skillChips .skill-chip').length).toBe(1);
    dispatch({ type: 'clear_ok' });
    expect(document.querySelectorAll('#skillChips .skill-chip').length).toBe(0);
    expect(document.getElementById('skillChips')?.hasAttribute('hidden')).toBe(true);
  });

  it('切会话不泄漏：clear_ok 同时清空引用 chip（回种由宿主按目标会话元数据推送）', () => {
    mountChatView();
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    expect(document.querySelectorAll('#refChips .skill-chip').length).toBe(1);
    dispatch({ type: 'clear_ok' });
    expect(document.querySelectorAll('#refChips .skill-chip').length).toBe(0);
  });

  it('切会话回种：skills_loaded.pinnedSkillName 恢复该会话自己的钉住技能（带锁）', () => {
    mountChatView();
    dispatch({ type: 'clear_ok' });
    dispatch({
      type: 'skills_loaded',
      skills: [{ name: '正常技能', description: 'd', layer: 'builtin' }],
      pinnedSkillName: '正常技能',
    });
    const chip = document.querySelector('#skillChips .skill-chip') as HTMLElement;
    expect(chip.querySelector('.skill-chip__name')?.textContent).toBe('正常技能');
    expect(chip.classList.contains('is-pinned')).toBe(true);
  });

  it('失效灰显：回种的技能名不在清单里 → 灰「已失效」，不静默丢', () => {
    mountChatView();
    dispatch({ type: 'clear_ok' });
    dispatch({
      type: 'skills_loaded',
      skills: [{ name: '正常技能', description: 'd', layer: 'builtin' }],
      pinnedSkillName: '已删除的技能',
    });
    const chip = document.querySelector('#skillChips .skill-chip') as HTMLElement;
    expect(chip.classList.contains('is-missing')).toBe(true);
    expect(chip.querySelector('.skill-chip__note')?.textContent).toBe('Unavailable');
  });

  it('失效灰显：回种的引用路径被宿主判失效（missing）→ 灰「已失效」，不静默丢', () => {
    mountChatView();
    dispatch({ type: 'clear_ok' });
    dispatch({
      type: 'addRef',
      refs: [{ path: 'src/gone.ts', kind: 'file', pinned: true, missing: true }],
    });
    const chip = document.querySelector('#refChips .skill-chip') as HTMLElement;
    expect(chip.classList.contains('is-missing')).toBe(true);
    // 该注记（引用 chip 的失效标记）走 l10n 源键，en 环境下 t() 原样返回键面
    expect(chip.querySelector('.skill-chip__note')?.textContent).toBe(
      'Invalid (file no longer exists)',
    );
  });

  it('锁即落盘：🔒 动作即时上行 kind=pin（不等发送）', () => {
    const { postMessage } = mountChatView();
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    (document.querySelector('#refChips .skill-chip .skill-chip__pin') as HTMLElement).click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'pin',
      refs: [{ path: 'src/foo.ts', kind: 'file', pinned: true }],
    });
  });

  it('锁即落盘：技能 🔒 / × 也即时上行 kind=pin（带 skillName 与 skillPinned）', () => {
    const { postMessage } = mountChatView();
    dispatchSkills();
    (document.querySelector('.skill-picker [data-treedd-id="正常技能"]') as HTMLElement).click();
    (document.querySelector('#skillChips .skill-chip .skill-chip__pin') as HTMLElement).click();
    expect(postMessage).toHaveBeenLastCalledWith({
      type: 'input',
      kind: 'pin',
      refs: [],
      skillName: '正常技能',
      skillPinned: true,
    });
    (document.querySelector('#skillChips .skill-chip .skill-chip__remove') as HTMLElement).click();
    expect(postMessage).toHaveBeenLastCalledWith({
      type: 'input',
      kind: 'pin',
      refs: [],
      skillName: undefined,
      skillPinned: undefined,
    });
  });

  // 回归锁：曾把 pin 图标写死为常量 'lock' ⇒ 钉住/未钉同一把锁，用户真机无法分辨状态。
  // 断言「两态渲染的图标必须互异 + 按钮 is-on 必须随状态翻转」，形状即状态的前提。
  it('🔒 形状即状态：未钉渲染 lock-open、钉住渲染 lock，两态必须互异（防回退镜像断言）', () => {
    mountChatView();
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    const pin = () =>
      document.querySelector('#refChips .skill-chip .skill-chip__pin') as HTMLElement;
    const iconOf = (): unknown => pin().querySelector('svg')?.getAttribute('data-icon-name');
    // 未钉住：开口锁 + 按钮无 is-on
    expect(iconOf()).toBe('lock-open');
    expect(pin().classList.contains('is-on')).toBe(false);
    pin().click();
    // 钉住：闭合锁 + 按钮 is-on
    expect(iconOf()).toBe('lock');
    expect(pin().classList.contains('is-on')).toBe(true);
    // 反向切回：两态互异且可逆，否则「状态可辨识」即回归
    pin().click();
    expect(iconOf()).toBe('lock-open');
    expect(pin().classList.contains('is-on')).toBe(false);
  });

  // 缺陷 B 回归锁：二态着色落在 pin 按钮自身，故禁用技能（chip 走 .is-disabled，
  // 其 background: transparent 会盖掉 chip 级底色）钉住后 🔒 仍可辨识。
  it('禁用技能钉住后 🔒 仍带 is-on（二态在按钮自身，不吃 .is-disabled 的样式覆盖）', () => {
    mountChatView();
    dispatch({
      type: 'skills_loaded',
      skills: [{ name: '禁用技能', description: 'd', layer: 'builtin', disabled: true }],
    });
    (document.querySelector('.skill-picker [data-treedd-id="禁用技能"]') as HTMLElement).click();
    const chip = document.querySelector('#skillChips .skill-chip') as HTMLElement;
    const pin = chip.querySelector('.skill-chip__pin') as HTMLElement;
    expect(chip.classList.contains('is-disabled')).toBe(true); // 前置：确实处在禁用态
    pin.click(); // 默认不钉 → 显式上锁
    // 上锁会整枚重绘 chip ⇒ 必须重取节点（旧引用已脱离文档）
    const pinAfter = document
      .querySelector('#skillChips .skill-chip')
      ?.querySelector('.skill-chip__pin') as HTMLElement;
    expect(pinAfter.classList.contains('is-on')).toBe(true); // 上锁后视觉不被禁用态吞掉
    expect(pinAfter.querySelector('svg')?.getAttribute('data-icon-name')).toBe('lock');
  });

  // ✕ 的显隐 100% 由 CSS 决定（颜色 / hover），JS 只负责它在不在 DOM 里。
  // 锁定「任何 JS 动作都不得给 ✕ 挂状态 class 或内联样式」——否则就会出现「平时藏着、
  // 某个动作后突然冒出来」这类用户无法归因的显隐漂移（真机实测疑问点即由此而来）。
  it('✕ 可见性不受 JS 驱动：发送前后 class / 内联样式恒一致（防显隐漂移）', () => {
    mountChatView();
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    // 先钉住，保证发送后 chip 仍存活可比
    (document.querySelector('#refChips .skill-chip .skill-chip__pin') as HTMLElement).click();
    const removeOf = () =>
      document.querySelector('#refChips .skill-chip .skill-chip__remove') as HTMLElement;
    const before = { cls: removeOf().className, style: removeOf().getAttribute('style') };
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = 'x';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    (document.getElementById('send') as HTMLButtonElement).click();
    expect(document.querySelectorAll('#refChips .skill-chip').length).toBe(1); // 发送后仍存活
    expect(removeOf().className).toBe(before.cls);
    expect(removeOf().getAttribute('style')).toBe(before.style);
    expect(removeOf().hidden).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════
// 活动文件 chip（HOST-CTX-3）：当前打开文件是否进本轮上下文 · 本会话开关
// 投影由宿主推送（与注入判据同源），webview **只渲染不推断**；
// 关闭态整枚可点回开——不留「关掉后找不到再启用入口」的死角。
// ═══════════════════════════════════════════════════════════
describe('活动文件 chip（是否进本轮上下文 · 本会话开关）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  const attached = (over: Record<string, unknown> = {}) => ({
    type: 'active_file',
    projection: { kind: 'attached', label: 'docs/方案.md', injected: false, ...over },
  });

  it('干净文件 → 只有文件名，无「全文已附」，✕ 可关', () => {
    mountChatView();
    dispatch(attached());
    const chip = document.querySelector('#refChips .active-file-chip') as HTMLElement;
    expect(chip.dataset.activeFile).toBe('attached');
    // HOST-CTX-18 降噪（对齐 CTX-17 引用气泡）：可见文本只含文件名
    expect(chip.querySelector('.skill-chip__name')?.textContent).toBe('方案.md');
    // 干净态不标徽记：指针不占预算，标了反而让人以为占了
    expect(chip.querySelector('.skill-chip__note')).toBeNull();
    expect(chip.querySelector('.skill-chip__remove')).not.toBeNull();
    expect(document.getElementById('refChips')?.hasAttribute('hidden')).toBe(false);
  });

  it('活动文件 chip 可见文本只含文件名、完整路径不丢（HOST-CTX-18 对齐 CTX-17）', () => {
    mountChatView();
    dispatch(attached());
    const chip = document.querySelector('#refChips .active-file-chip') as HTMLElement;
    const name = chip.querySelector('.skill-chip__name') as HTMLElement;
    expect(name.textContent).toBe('方案.md');
    // 全路径仍在两处：title 末尾括号（hover 可见目录位置）/ remove 的 aria-label（屏幕阅读器）
    expect(name.title).toContain('docs/方案.md');
    expect(chip.querySelector('.skill-chip__remove')?.getAttribute('aria-label')).toContain(
      'docs/方案.md',
    );
  });

  it('脏文件 → 徽记「未保存·全文已附」（用户看得懂这条消息为什么贵）', () => {
    mountChatView();
    dispatch(attached({ injected: true, reason: 'dirty' }));
    const chip = document.querySelector('#refChips .active-file-chip') as HTMLElement;
    expect(chip.querySelector('.skill-chip__note')?.textContent).toBe(
      'Unsaved · full text attached',
    );
    // title 兜住窄面板下徽记被省略号吃掉的情况
    expect(chip.querySelector('.skill-chip__name')?.getAttribute('title')).toContain(
      'Full text attached',
    );
  });

  it('注入量归因（CTX-6② / HOST-CTX-4 ②）：汇总在先 + 投影认领 → 徽记短显 ≈k、title 给全数', () => {
    mountChatView();
    // 数字不再长在投影字段上（HOST-CTX-4 ② 迁出）：由 injection_summary 预备、紧随的
    // active_file 投影认领。顺序反了就借不到数（把下面两行对调 ⇒ 本例即红）。
    dispatch({
      type: 'injection_summary',
      summary: { segments: [{ source: 'active-file', injected: true, tokens: 3258 }], total: 3258 },
    });
    dispatch(attached({ injected: true, reason: 'dirty' }));
    const chip = document.querySelector('#refChips .active-file-chip') as HTMLElement;
    // 短显（3258 → ≈3.3k）挤得进徽记；全数在 title（悬停可见精确值）
    expect(chip.querySelector('.skill-chip__note')?.textContent).toBe(
      'Unsaved · full text attached ≈3.3k',
    );
    expect(chip.querySelector('.skill-chip__name')?.getAttribute('title')).toContain(
      '~3258 tokens',
    );
  });

  it('中途投影推送（不带汇总）不借上一轮数字（数字错配比不显示更坏）', () => {
    mountChatView();
    dispatch({
      type: 'injection_summary',
      summary: { segments: [{ source: 'active-file', injected: true, tokens: 3258 }], total: 3258 },
    });
    dispatch(attached({ injected: true, reason: 'dirty' }));
    // 编辑器切换到另一个脏文件：宿主只推投影、不推汇总 ⇒ 本轮规模未知，必须清零，
    // 不能把上一个文件（3258）的数字按在新文件 chip 上。
    dispatch(attached({ injected: true, reason: 'dirty', label: 'docs/其他.md' }));
    const chip = document.querySelector('#refChips .active-file-chip') as HTMLElement;
    expect(chip.querySelector('.skill-chip__note')?.textContent).toBe(
      'Unsaved · full text attached',
    );
    expect(chip.querySelector('.skill-chip__name')?.getAttribute('title')).not.toContain('token');
  });

  it('✕ → 只上报关闭，不改本地状态（状态以宿主回推为准，单通道）', () => {
    const { postMessage } = mountChatView();
    dispatch(attached());
    (
      document.querySelector('#refChips .active-file-chip .skill-chip__remove') as HTMLElement
    ).click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'set_active_file_attach', enabled: false });
    // 本地不自行翻成关闭态：两侧各改一次必然漂移（宿主改态后会推 active_file 回来）
    expect(
      (document.querySelector('#refChips .active-file-chip') as HTMLElement).dataset.activeFile,
    ).toBe('attached');
  });

  it('关闭态 = 整枚可点回开的按钮（不留死角），视觉走 is-disabled 虚线', () => {
    const { postMessage } = mountChatView();
    dispatch({ type: 'active_file', projection: { kind: 'suppressed' } });
    const chip = document.querySelector('#refChips .active-file-chip') as HTMLElement;
    expect(chip.tagName).toBe('BUTTON');
    expect(chip.classList.contains('is-disabled')).toBe(true);
    expect(chip.querySelector('.skill-chip__name')?.textContent).toBe('Current file not attached');
    chip.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'set_active_file_attach', enabled: true });
  });

  it('无活动文件且无引用 → 整行收起；两者共存 → 同排两类 chip 均可见', () => {
    mountChatView();
    dispatch({ type: 'active_file', projection: { kind: 'none' } });
    expect(document.getElementById('refChips')?.hasAttribute('hidden')).toBe(true);
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    dispatch(attached());
    expect(document.querySelectorAll('#refChips .skill-chip').length).toBe(2);
    expect(document.querySelectorAll('#refChips .active-file-chip').length).toBe(1);
    // 活动文件 chip 不冒充引用：没有行号域与常驻锁（那两样是引用的语义）
    expect(document.querySelector('#refChips .active-file-chip .skill-chip__pin')).toBeNull();
    expect(document.querySelector('#refChips .active-file-chip .skill-chip__range')).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════
// HOST-CTX-10 附件行单轨（技能行 + 引用行同一套判据）：chip 不换行、溢出隐藏，
// 纵向滚轮转横向滚动，两侧按溢出位置渐隐。判据单点 = syncRowEdges / bindSingleTrackRow。
// ═══════════════════════════════════════════════════════════
describe('附件行单轨滚动（HOST-CTX-10：溢出横向滚 · 滚轮切换 · 边缘渐隐）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  /**
   * jsdom 无布局引擎：scrollWidth / clientWidth 恒 0、scrollLeft 赋值即丢，
   * 「是否溢出」在测试环境里无法自然发生。本辅助把三者打桩成可读写值
   * （scrollLeft 走闭包存储），用来驱动单轨判据；真实布局表现由真机验收兜。
   */
  function stubScroll(
    el: HTMLElement,
    box: { scrollWidth: number; clientWidth: number; scrollLeft?: number },
  ): { scrollLeft: number } {
    const state = { scrollLeft: box.scrollLeft ?? 0 };
    Object.defineProperty(el, 'scrollWidth', { configurable: true, get: () => box.scrollWidth });
    Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => box.clientWidth });
    Object.defineProperty(el, 'scrollLeft', {
      configurable: true,
      get: () => state.scrollLeft,
      set: (v: number) => {
        state.scrollLeft = v;
      },
    });
    return state;
  }

  const refRow = (): HTMLElement => document.getElementById('refChips') as HTMLElement;

  function wheel(el: HTMLElement, init: { deltaX?: number; deltaY?: number }): WheelEvent {
    const ev = new WheelEvent('wheel', { cancelable: true, ...init });
    el.dispatchEvent(ev);
    return ev;
  }

  it('溢出时纵向滚轮 → 转成横向滚动（滚动条已隐藏，鼠标用户没有别的横向手势）', () => {
    mountChatView();
    const row = refRow();
    const st = stubScroll(row, { scrollWidth: 900, clientWidth: 300 });
    const ev = wheel(row, { deltaY: 120 });
    expect(ev.defaultPrevented).toBe(true);
    expect(st.scrollLeft).toBe(120);
  });

  it('不溢出时绝不拦截滚轮（光标停在附件行上也照样滚对话，不劫持）', () => {
    mountChatView();
    const row = refRow();
    const st = stubScroll(row, { scrollWidth: 300, clientWidth: 300 });
    const ev = wheel(row, { deltaY: 120 });
    // 常态（一两个 chip 装得下）被拦 = 无理由抢走页面滚动，比不滚动更糟
    expect(ev.defaultPrevented).toBe(false);
    expect(st.scrollLeft).toBe(0);
  });

  it('横向手势（deltaX）不拦：触控板原生横滑交还浏览器（会与增量叠加，拦了就双重滚动）', () => {
    mountChatView();
    const row = refRow();
    const st = stubScroll(row, { scrollWidth: 900, clientWidth: 300 });
    const ev = wheel(row, { deltaX: 80, deltaY: 0 });
    expect(ev.defaultPrevented).toBe(false);
    expect(st.scrollLeft).toBe(0);
  });

  it('渲染后立即按新宽度切边缘类（不靠滚动事件补：滚不动时永远收不到 scroll）', () => {
    mountChatView();
    const row = refRow();
    stubScroll(row, { scrollWidth: 900, clientWidth: 300 });
    dispatch({ type: 'addRef', refs: [{ path: 'a.ts', kind: 'file' }] });
    // 起点在左端：右侧还有内容 → 只亮右侧渐隐；左侧无内容 → 不许亮
    expect(row.classList.contains('is-overflow-end')).toBe(true);
    expect(row.classList.contains('is-overflow-start')).toBe(false);
  });

  it('滚动位置驱动两侧渐隐：中段两侧都亮 · 贴右端只剩左侧（滚动条隐藏后这是唯一线索）', () => {
    mountChatView();
    const row = refRow();
    const st = stubScroll(row, { scrollWidth: 900, clientWidth: 300 }); // max = 600
    dispatch({ type: 'addRef', refs: [{ path: 'a.ts', kind: 'file' }] });

    st.scrollLeft = 300;
    row.dispatchEvent(new Event('scroll'));
    expect(row.classList.contains('is-overflow-start')).toBe(true);
    expect(row.classList.contains('is-overflow-end')).toBe(true);

    st.scrollLeft = 600;
    row.dispatchEvent(new Event('scroll'));
    expect(row.classList.contains('is-overflow-start')).toBe(true);
    expect(row.classList.contains('is-overflow-end')).toBe(false);
  });

  it('技能行与引用行同一套绑定（防只给引用行施工，技能行仍旧换行堆高）', () => {
    mountChatView();
    dispatch({
      type: 'skills_loaded',
      skills: [{ name: '正常技能', description: 'd', layer: 'builtin' }],
    });
    (document.querySelector('.skill-picker [data-treedd-id="正常技能"]') as HTMLElement).click();
    const row = document.getElementById('skillChips') as HTMLElement;
    const st = stubScroll(row, { scrollWidth: 900, clientWidth: 300 });
    const ev = wheel(row, { deltaY: 100 });
    expect(ev.defaultPrevented).toBe(true);
    expect(st.scrollLeft).toBe(100);
  });
});

// ═══════════════════════════════════════════════════════════
// 引伸自引用模式定案（台账 HOST-CTX-0）：只挂指针 + 读取参数，不注入内容；
// 行号 1-based 由宿主转换，本层不二次转换（转换唯一发生地 = extension/host/selectionRange.ts）。
// ═══════════════════════════════════════════════════════════
describe('引用行区间（选区引用）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  // 可见标签 = 文件名 span + 行号 span 拼接（HOST-CTX-17 降噪：路径段不进可见文本，
  // 完整路径在 title；行号拆独立 span 防 ellipsis 截断，见 chatView renderAttachmentRow；
  // 拼接口径即「用户眼里的一枚 chip 文本」）
  const chipNames = (): (string | null)[] =>
    [...document.querySelectorAll('#refChips .skill-chip')].map(
      (chip) =>
        (chip.querySelector('.skill-chip__name')?.textContent ?? '') +
        (chip.querySelector('.skill-chip__range')?.textContent ?? ''),
    );

  it('chip 显示 #L 区间（多行 #L5-L24 / 单行 #L7）', () => {
    mountChatView();
    dispatch({
      type: 'addRef',
      refs: [
        { path: 'src/foo.ts', kind: 'file', range: { start: 5, end: 24 } },
        { path: 'src/bar.ts', kind: 'file', range: { start: 7, end: 7 } },
      ],
    });
    expect(chipNames()).toEqual(['foo.ts#L5-L24', 'bar.ts#L7']);
  });

  it('同文件「整文件」与「某段选区」是两条引用（去重键含区间）——回归锁', () => {
    mountChatView();
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    dispatch({
      type: 'addRef',
      refs: [{ path: 'src/foo.ts', kind: 'file', range: { start: 5, end: 24 } }],
    });
    // 按 path 去重会让第二次操作静默失效（用户「加了等于没加」）。可见文本降噪后两条都叫
    // foo.ts（靠 #L 区间分辨）——去重键是身份键（path+range），与显示形态无关。
    expect(chipNames()).toEqual(['foo.ts', 'foo.ts#L5-L24']);
  });

  it('移除一条选区引用不误伤同 path 的另一条（按身份键过滤，非 path）', () => {
    mountChatView();
    dispatch({
      type: 'addRef',
      refs: [{ path: 'src/foo.ts', kind: 'file', range: { start: 5, end: 24 } }],
    });
    dispatch({
      type: 'addRef',
      refs: [{ path: 'src/foo.ts', kind: 'file', range: { start: 30, end: 40 } }],
    });
    expect(chipNames()).toEqual(['foo.ts#L5-L24', 'foo.ts#L30-L40']);
    (document.querySelector('#refChips .skill-chip .skill-chip__remove') as HTMLElement).click();
    expect(chipNames()).toEqual(['foo.ts#L30-L40']);
  });

  it('发送载荷带 range；无 range 时不带该字段（保持「缺省」语义）', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'addRef',
      refs: [
        { path: 'src/foo.ts', kind: 'file', range: { start: 5, end: 24 } },
        { path: 'src/bar.ts', kind: 'file' },
      ],
    });
    const input = document.getElementById('input') as HTMLTextAreaElement;
    const send = document.getElementById('send') as HTMLButtonElement;
    input.value = '讲讲这两处';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    send.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'input',
      kind: 'send',
      text: '讲讲这两处',
      refs: [
        { path: 'src/foo.ts', kind: 'file', range: { start: 5, end: 24 } },
        { path: 'src/bar.ts', kind: 'file' },
      ],
    });
  });
});

// ═══════════════════════════════════════════════════════
// 引用 chip 点击跳转（open_ref，W→E）：路径 / 行号两个 span 均可点
// 语义（协议 open_ref 注释）：引用是指针，点指针就该跳过去看——宿主打开 + 定位；
// 行号 1-based **原样上行**（逆转换归宿主单点，webview 不二次转换）；
// pinned 等 webview 私有态不随上行（协议契约只认 path/kind/range）。
// ═══════════════════════════════════════════════════════
describe('引用 chip 点击跳转（open_ref）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('点路径 span → 上报 open_ref（整文件引用不带 range 字段）', () => {
    const { postMessage } = mountChatView();
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    (document.querySelector('#refChips .skill-chip__name') as HTMLElement).click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'open_ref',
      ref: { path: 'src/foo.ts', kind: 'file' },
    });
  });

  it('点行号 span → 同样上报 open_ref（range 1-based 原样上行，宿主才转 0-based）', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'addRef',
      refs: [{ path: 'src/foo.ts', kind: 'file', range: { start: 5, end: 24 } }],
    });
    const name = document.querySelector('#refChips .skill-chip__name') as HTMLElement;
    // title 提示与行号对价（hover 可见的定位预告）；CTX-6① 后首句是指针语义，定位预告随后；
    // HOST-CTX-17 起末尾附完整相对路径（可见文本降噪，同名文件靠 hover 消歧）
    expect(name.title).toBe(
      'Pointer only; the model reads the content on demand (no budget cost). Click to open in the editor and locates line 5-24 (src/foo.ts)',
    );
    (document.querySelector('#refChips .skill-chip__range') as HTMLElement).click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'open_ref',
      ref: { path: 'src/foo.ts', kind: 'file', range: { start: 5, end: 24 } },
    });
  });

  it('单行区间 title 不带区间尾巴（#L7 → 「locates line 7」）', () => {
    mountChatView();
    dispatch({
      type: 'addRef',
      refs: [{ path: 'src/bar.ts', kind: 'file', range: { start: 7, end: 7 } }],
    });
    expect((document.querySelector('#refChips .skill-chip__name') as HTMLElement).title).toBe(
      'Pointer only; the model reads the content on demand (no budget cost). Click to open in the editor and locates line 7 (src/bar.ts)',
    );
  });

  it('键盘 Enter 同样触发（span 补 role/tabindex 后的鼠标/键盘同构）', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'addRef',
      refs: [{ path: 'src/foo.ts', kind: 'file', range: { start: 7, end: 7 } }],
    });
    const name = document.querySelector('#refChips .skill-chip__name') as HTMLElement;
    expect(name.getAttribute('role')).toBe('button');
    expect(name.tabIndex).toBe(0);
    name.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    expect(postMessage).toHaveBeenCalledWith({
      type: 'open_ref',
      ref: { path: 'src/foo.ts', kind: 'file', range: { start: 7, end: 7 } },
    });
  });

  it('🔒 / ✕ 点击不误触跳转（处理器只挂路径/行号 span，不在 chip 上冒泡）', () => {
    const { postMessage } = mountChatView();
    dispatch({ type: 'addRef', refs: [{ path: 'src/foo.ts', kind: 'file' }] });
    postMessage.mockClear();
    (document.querySelector('#refChips .skill-chip__pin') as HTMLElement).click();
    (document.querySelector('#refChips .skill-chip__remove') as HTMLElement).click();
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_ref' }));
  });
});

// ═══════════════════════════════════════════════════════════
// 技能菜单顶部搜索（名称 + 描述过滤 · 重建保词 · 硬约束）
// ═══════════════════════════════════════════════════════════
// 判据：搜索框常驻菜单顶部（元素单例，skills_loaded 全量重建时重插且保词——
// 同会话搜索「数据下发不清词」纪律）；清除项 + 分隔线恒显不参与过滤；
// 禁用标记随行不因过滤隐藏；空态仅在「有技能但零命中」时出现。
describe('技能菜单搜索（名称/描述过滤 · 重建保词）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  /** 模拟输入技能搜索词（input 事件驱动过滤） */
  const search = (q: string): void => {
    const box = document.querySelector('.skill-picker .treedd__search') as HTMLInputElement;
    box.value = q;
    box.dispatchEvent(new Event('input'));
  };

  /** 分发三条技能：名称/描述各带可区分关键词（覆盖双匹配域） */
  function dispatchSearchableSkills(): void {
    dispatch({
      type: 'skills_loaded',
      skills: [
        { name: '排序算法', description: '实现快速排序', layer: 'builtin' },
        { name: '翻译助手', description: '中英互译润色', layer: 'builtin' },
        { name: '禁用技能', description: '已停用', layer: 'builtin', disabled: true },
      ],
    });
  }

  /** 菜单内可见的技能项 id 列表（不含清除项，升序对拍） */
  const visibleSkillIds = (): string[] =>
    [...document.querySelectorAll('.skill-picker .treedd__item')]
      .map((el) => (el as HTMLElement).dataset.treeddId ?? '')
      .filter((id) => id !== '__clear_skill')
      .sort();

  it('硬约束：技能搜索框不得携带 .treedd__item（菜单点击委托命中即选中收起）', () => {
    mountChatView();
    const box = document.querySelector('.skill-picker .treedd__search') as HTMLElement;
    expect(box).not.toBeNull();
    expect(box.classList.contains('treedd__item')).toBe(false);
  });

  it('按名称过滤：命中项保留、未命中项隐藏，清除项恒显（不参与过滤 = 逃逸舱）', () => {
    mountChatView();
    dispatchSearchableSkills();
    search('排序');
    expect(visibleSkillIds()).toEqual(['排序算法']);
    // 清除项始终可达：过滤再狠也不能把「取消挂载」藏掉
    const clear = document.querySelector('.skill-picker [data-treedd-id="__clear_skill"]');
    expect(clear).not.toBeNull();
    expect(clear?.textContent).toBe('No skill selected');
  });

  it('按描述匹配：名称不中但描述命中 → 仍显示（双匹配域判据）', () => {
    mountChatView();
    dispatchSearchableSkills();
    search('润色'); // 「翻译助手」名称不含「润色」，描述含
    expect(visibleSkillIds()).toEqual(['翻译助手']);
  });

  it('大小写不敏感 + 空词恒真：清空搜索词恢复全量', () => {
    mountChatView();
    dispatchSearchableSkills();
    search('助手');
    expect(visibleSkillIds()).toEqual(['翻译助手']);
    search('');
    expect(visibleSkillIds()).toEqual(['排序算法', '禁用技能', '翻译助手']);
  });

  it('禁用标记随行：过滤命中项仍带 is-disabled + 「已禁用」后缀（不过滤掉状态）', () => {
    mountChatView();
    dispatchSearchableSkills();
    search('禁用');
    const item = document.querySelector('.skill-picker [data-treedd-id="禁用技能"]') as HTMLElement;
    expect(item.classList.contains('is-disabled')).toBe(true);
    expect(item.querySelector('.treedd__item-note')?.textContent).toBe('Disabled');
  });

  it('空态：有技能但零命中 → 「无匹配技能」；无技能时不显示（区分两类空）', () => {
    mountChatView();
    dispatchSearchableSkills();
    search('绝无此词');
    expect(document.querySelector('.skill-picker .treedd__empty')?.textContent).toBe(
      'No matching skills',
    );
    // 反向守卫：技能清单为空时是「尚未下发」而非「无匹配」，不误报空态
    mountChatView();
    expect(document.querySelector('.skill-picker .treedd__empty')).toBeNull();
  });

  it('skills_loaded 全量重建保留搜索词（数据下发不清词，同会话搜索纪律）', () => {
    mountChatView();
    dispatchSearchableSkills();
    search('排序');
    dispatchSearchableSkills(); // 二次下发（宿主重推同批清单）
    const box = document.querySelector('.skill-picker .treedd__search') as HTMLInputElement;
    expect(box.value).toBe('排序');
    expect(visibleSkillIds()).toEqual(['排序算法']);
  });

  it('打字不丢焦：过滤重建期间焦点与光标都留在搜索框（真机「打一个字就进不去」回归锁）', () => {
    // 真机实锤（2026-10-11）：每次 input 触发全量重建时 innerHTML='' 会把**正在聚焦的
    // 搜索框**整个从 DOM 摘掉再插回 —— detach 即失焦，第二个字符打不进（中文 IME
    // 拼音组合中被打断更明显）。jsdom 此前只断言 value/结构、未断言 activeElement = 盲区。
    mountChatView();
    dispatchSearchableSkills();
    const box = document.querySelector('.skill-picker .treedd__search') as HTMLInputElement;
    box.focus();
    box.value = '排';
    box.setSelectionRange(1, 1); // 光标在字后（非末尾跳动）
    box.dispatchEvent(new Event('input')); // 过滤重建发生在此刻
    expect(document.activeElement).toBe(box); // 修复前红：焦点掉落 body
    expect(box.selectionStart).toBe(1); // 光标不被弹到末尾（输入框全程未被摘动）
    box.value = '排序';
    box.dispatchEvent(new Event('input')); // 第二个字符仍能连续输入
    expect(box.value).toBe('排序');
    expect(visibleSkillIds()).toEqual(['排序算法']);
  });
});

// ═══════════════════════════════════════════════════════════
// 工具批折叠合并（toolBatch · groupToolBatches 三渲染上下文同源）
// ═══════════════════════════════════════════════════════════
// 判据（唯一声明 = helpers/processFlowModel.ts `BATCH_SPLITTER_TYPES` + thought 步切换；此处只指路、不重述集合）：
// 打断物 = narrate / text_self_review（自审查**输出**，非正文）/ plan_item_boundary；
// thought 同 step 不断段（换 step 才断）；段 id = 段内首个 tool_start 的 seq。
// 批结构对拍从 DOM 提取（[data-tool-batch] 容器 = 一批；单工具批行即批，容器即行自身）。
describe('工具批折叠合并（toolBatch · groupToolBatches 三渲染上下文同源）', () => {
  /** 开一轮（meta 建骨架 + 首 chunk 开正文）：与既有 describe 的 beginRound 同构（各 describe 自持） */
  function beginRound(): void {
    dispatch({
      type: 'process_event',
      event: {
        type: 'meta',
        seq: 1,
        ts: '',
        payload: { role: '文档设计师', llm: 'deepseek-chat' },
      },
    });
    dispatch({ type: 'chunk', content: '正文' });
  }

  /** 构造 tool_start 过程事件（段内容主体；stepIndex = 所属 step，供步切换断段判据） */
  function toolStart(
    seq: number,
    id: string,
    name: string,
    args = '{}',
    stepIndex?: number,
  ): ProcessEvent {
    return { type: 'tool_start', seq, ts: '', payload: { toolCallId: id, name, args, stepIndex } };
  }

  /**
   * 逐条分发过程事件（流式追加语义：与运行时 process_event 单条推送同序）
   *
   * 参数上下文类型化为 ProcessEvent[]：事件字面量在编译期即校验形状（不用 as 断言）。
   */
  function dispatchEvents(events: ProcessEvent[]): void {
    for (const ev of events) dispatch({ type: 'process_event', event: ev });
  }

  /** 构造 tool_result 过程事件（ok=false 可配 blocked=true 模拟被拒，口径②同样留段内） */
  function toolResult(
    seq: number,
    id: string,
    name: string,
    ok: boolean,
    blocked = false,
  ): ProcessEvent {
    return {
      type: 'tool_result',
      seq,
      ts: '',
      payload: { toolCallId: id, name, ok, blocked, summary: ok ? '成功' : '失败' },
    };
  }

  /**
   * 从 DOM 提取批结构（三上下文一致性对拍的单一提取器）
   *
   * `[data-tool-batch]` 容器 = 一批（多工具批 = 批块，单工具批 = 行即批、容器即行自身）；
   * 返回值按文档序 = 批序，segId 为段 id、toolCallIds 为段内工具行（按序）。
   */
  function batchStructure(root: HTMLElement): { segId: string; toolCallIds: string[] }[] {
    return Array.from(root.querySelectorAll<HTMLElement>('[data-tool-batch]')).map((el) => ({
      segId: el.dataset.toolBatch ?? '',
      toolCallIds: (el.classList.contains('round-block__tool')
        ? [el]
        : Array.from(el.querySelectorAll<HTMLElement>('.round-block__tool'))
      ).map((row) => row.dataset.toolCallId ?? ''),
    }));
  }

  it('切段矩阵 · narrate 打断：叙述两侧的相邻工具序列各成一批', () => {
    mountChatView();
    beginRound();
    dispatchEvents([
      toolStart(2, 't1', 'read_file'),
      toolResult(3, 't1', 'read_file', true),
      toolStart(4, 't2', 'read_file'),
      toolResult(5, 't2', 'read_file', true),
      { type: 'narrate', seq: 6, ts: '', payload: { content: '现在搜索一下' } },
      toolStart(7, 't3', 'web_search'),
      toolResult(8, 't3', 'web_search', true),
      toolStart(9, 't4', 'web_search'),
      toolResult(10, 't4', 'web_search', true),
    ]);
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    // 叙述（打断物）切段：两批各 2 个工具，段 id = 各段首个 tool_start 的 seq
    expect(batchStructure(rb)).toEqual([
      { segId: '2', toolCallIds: ['t1', 't2'] },
      { segId: '7', toolCallIds: ['t3', 't4'] },
    ]);
  });

  it('切段矩阵 · 自审查输出打断：text_self_review 条目两侧的工具序列切段', () => {
    mountChatView();
    beginRound();
    dispatchEvents([
      toolStart(2, 't1', 'read_file'),
      toolResult(3, 't1', 'read_file', true),
      toolStart(4, 't2', 'read_file'),
      toolResult(5, 't2', 'read_file', true),
      { type: 'text_self_review', seq: 6, ts: '', payload: { content: '审查分段正文' } },
      toolStart(7, 't3', 'write_file'),
      toolResult(8, 't3', 'write_file', true),
      toolStart(9, 't4', 'write_file'),
      toolResult(10, 't4', 'write_file', true),
    ]);
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(batchStructure(rb)).toEqual([
      { segId: '2', toolCallIds: ['t1', 't2'] },
      { segId: '7', toolCallIds: ['t3', 't4'] },
    ]);
  });

  it('切段矩阵 · plan_item_boundary 打断：任务项边界两侧的工具序列切段', () => {
    mountChatView();
    beginRound();
    dispatchEvents([
      toolStart(2, 't1', 'read_file'),
      toolResult(3, 't1', 'read_file', true),
      toolStart(4, 't2', 'read_file'),
      toolResult(5, 't2', 'read_file', true),
      { type: 'plan_item_boundary', seq: 6, ts: '', payload: { planItemId: 'p1', title: '分析' } },
      toolStart(7, 't3', 'write_file'),
      toolResult(8, 't3', 'write_file', true),
      toolStart(9, 't4', 'write_file'),
      toolResult(10, 't4', 'write_file', true),
    ]);
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(batchStructure(rb)).toEqual([
      { segId: '2', toolCallIds: ['t1', 't2'] },
      { segId: '7', toolCallIds: ['t3', 't4'] },
    ]);
  });

  it('切段矩阵 · 无 step 归属的 thought 不断段：旧数据（无 stepIndex）回落相邻性', () => {
    mountChatView();
    beginRound();
    dispatchEvents([
      toolStart(2, 't1', 'read_file'),
      toolResult(3, 't1', 'read_file', true),
      { type: 'thought', seq: 4, ts: '', payload: { content: '再看第二个文件' } },
      toolStart(5, 't2', 'read_file'),
      toolResult(6, 't2', 'read_file', true),
      { type: 'thought', seq: 7, ts: '', payload: { content: '再搜索一下' } },
      toolStart(8, 't3', 'web_search'),
      toolResult(9, 't3', 'web_search', true),
    ]);
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    // 两侧 stepIndex 缺省（旧数据）→ 步切换判据不成立、回落相邻性 → 三工具并为一批（段 id 仍是首个 seq）
    expect(batchStructure(rb)).toEqual([{ segId: '2', toolCallIds: ['t1', 't2', 't3'] }]);
  });

  it('切段矩阵 · 步切换断段：不同 step 的思考两侧工具序列各成一批（真机修复项）', () => {
    mountChatView();
    beginRound();
    dispatchEvents([
      { type: 'thought', seq: 2, ts: '', payload: { content: '第1步：先看目录', stepIndex: 1 } },
      toolStart(3, 't1', 'read_file', '{}', 1),
      toolResult(4, 't1', 'read_file', true),
      toolStart(5, 't2', 'read_file', '{}', 1),
      toolResult(6, 't2', 'read_file', true),
      { type: 'thought', seq: 7, ts: '', payload: { content: '第2步：换个方向', stepIndex: 2 } },
      toolStart(8, 't3', 'web_search', '{}', 2),
      toolResult(9, 't3', 'web_search', true),
    ]);
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    // 新 step 的思考 = 可见分隔物 → 两批各归其 step（修复「不同步工具糊成一块」）
    expect(batchStructure(rb)).toEqual([
      { segId: '3', toolCallIds: ['t1', 't2'] },
      { segId: '8', toolCallIds: ['t3'] },
    ]);
  });

  it('切段矩阵 · 同 step 思考不断段：stepIndex 相同的思考碎片夹在工具之间仍并为一批', () => {
    mountChatView();
    beginRound();
    dispatchEvents([
      toolStart(2, 't1', 'read_file', '{}', 1),
      toolResult(3, 't1', 'read_file', true),
      { type: 'thought', seq: 4, ts: '', payload: { content: '同一步内的思考碎片', stepIndex: 1 } },
      toolStart(5, 't2', 'read_file', '{}', 1),
      toolResult(6, 't2', 'read_file', true),
    ]);
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    // 同 step 思考（stepIndex 相同）= step 内伴随物 → 不断段，仍并为一批
    expect(batchStructure(rb)).toEqual([{ segId: '2', toolCallIds: ['t1', 't2'] }]);
  });

  it('切段矩阵 · 无思考分隔的跨 step 工具合并：模型不产 reasoning 时维持相邻合并', () => {
    mountChatView();
    beginRound();
    dispatchEvents([
      toolStart(2, 't1', 'read_file', '{}', 1),
      toolResult(3, 't1', 'read_file', true),
      toolStart(4, 't2', 'read_file', '{}', 2),
      toolResult(5, 't2', 'read_file', true),
    ]);
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    // 无可见分隔物（无思考/narrate）→ 不切段，跨 step 工具仍并为一批（用户裁定：无分隔可合并）
    expect(batchStructure(rb)).toEqual([{ segId: '2', toolCallIds: ['t1', 't2'] }]);
  });

  it('跨任务项边界切段：两批各归自己的任务项分组容器（不越界混批）', () => {
    mountChatView();
    beginRound();
    dispatchEvents([
      {
        type: 'plan_item_boundary',
        seq: 2,
        ts: '',
        payload: { planItemId: 'p1', title: '分析需求' },
      },
      toolStart(3, 't1', 'read_file'),
      toolResult(4, 't1', 'read_file', true),
      toolStart(5, 't2', 'read_file'),
      toolResult(6, 't2', 'read_file', true),
      {
        type: 'plan_item_boundary',
        seq: 7,
        ts: '',
        payload: { planItemId: 'p2', title: '编写代码' },
      },
      toolStart(8, 't3', 'write_file'),
      toolResult(9, 't3', 'write_file', true),
      toolStart(10, 't4', 'write_file'),
      toolResult(11, 't4', 'write_file', true),
    ]);
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    // 跨任务项边界 = 跨段（plan_item_boundary 是打断物）：两批段 id 各自为界
    expect(batchStructure(rb)).toEqual([
      { segId: '3', toolCallIds: ['t1', 't2'] },
      { segId: '8', toolCallIds: ['t3', 't4'] },
    ]);
    // 归组落位：批块分别位于自己的任务项分组容器内，不越界混入对方
    const groups = rb.querySelectorAll('.round-block__plan-item');
    expect(groups).toHaveLength(2);
    expect(
      groups[0]!.querySelector('.round-block__tool-batch')?.getAttribute('data-tool-batch'),
    ).toBe('3');
    expect(
      groups[1]!.querySelector('.round-block__tool-batch')?.getAttribute('data-tool-batch'),
    ).toBe('8');
  });

  it('三上下文一致：同一事件流在流式追加与 finalize 全量重建下产出相同批结构（防内联分组三份的守卫）', () => {
    mountChatView();
    beginRound();
    // 同一事件流（含 thought 穿插 + narrate 打断 + 单/多工具批混排）
    const events: ProcessEvent[] = [
      toolStart(2, 't1', 'read_file'),
      toolResult(3, 't1', 'read_file', true),
      { type: 'thought', seq: 4, ts: '', payload: { content: '继续' } },
      toolStart(5, 't2', 'read_file'),
      toolResult(6, 't2', 'read_file', true),
      { type: 'narrate', seq: 7, ts: '', payload: { content: '换个方向' } },
      toolStart(8, 't3', 'web_search'),
      toolResult(9, 't3', 'web_search', true),
      toolStart(10, 't4', 'write_file'),
      toolResult(11, 't4', 'write_file', true),
    ];
    dispatchEvents(events);
    // ① 运行时流式追加：process-flow 平铺容器内观测批结构
    const flow = document.querySelector('.process-flow') as HTMLElement;
    const streamed = batchStructure(flow);
    expect(streamed).toEqual([
      { segId: '2', toolCallIds: ['t1', 't2'] },
      { segId: '8', toolCallIds: ['t3', 't4'] },
    ]);
    // ② finalize 全量重建：round-block 内观测批结构——与流式一致（同一 groupToolBatches 投影）
    dispatch({ type: 'done' });
    const rb = document.querySelector('.round-block') as HTMLElement;
    expect(batchStructure(rb)).toEqual(streamed);
  });

  it('批标题 = 工具叙述句（toolActionType 单点口径）+ 不带序号（第二类编号，STEP-ID-1）', () => {
    mountChatView();
    beginRound();
    dispatchEvents([
      toolStart(2, 't1', 'read_file'),
      toolResult(3, 't1', 'read_file', true),
      toolStart(4, 't2', 'read_file'),
      toolResult(5, 't2', 'read_file', true),
      toolStart(6, 't3', 'web_search'),
      toolResult(7, 't3', 'web_search', true),
    ]);
    dispatch({ type: 'done' });
    const block = document.querySelector('.round-block__tool-batch') as HTMLElement;
    const summary = block.querySelector('.round-block__tool-batch-summary') as HTMLElement;
    // 分型计数走 toolActionType（与轮收尾摘要同源），不再按工具名另起一份计数口径
    expect(block.querySelector('.round-block__tool-batch-title')?.textContent).toBe(
      'Tools ×3 (Read file 2 · Web search 1)',
    );
    // 工具类折叠块不带序号：批号与 step 号互不对齐，属另一套编号（STEP-ID-1 防复发精神）
    expect(summary.textContent).not.toMatch(/第\s*\d+\s*[批步]/);
  });

  it('同源守卫：批标题与轮收尾摘要的工具叙述句逐字一致（防两套口径漂移）', () => {
    mountChatView();
    beginRound();
    dispatchEvents([
      toolStart(2, 't1', 'read_file'),
      toolResult(3, 't1', 'read_file', true),
      toolStart(4, 't2', 'read_file'),
      toolResult(5, 't2', 'read_file', true),
      toolStart(6, 't3', 'web_search'),
      toolResult(7, 't3', 'web_search', true),
      toolStart(8, 't4', 'write_file'),
      toolResult(9, 't4', 'write_file', true),
    ]);
    dispatch({ type: 'done' });
    const blockTitle = (document.querySelector('.round-block__tool-batch-title') as HTMLElement)
      .textContent;
    const roundSummary = (document.querySelector('.round-block__stats') as HTMLElement).textContent;
    // 唯一的形成点：两份工具叙述同一口径；一旦批改用工具名计数，此断言立即红
    expect(blockTitle).toBe('Tools ×4 (Read file 2 · Web search 1 · Write file 1)');
    expect(roundSummary).toBe(blockTitle);
  });

  it('失败/被拒工具留段内：块级标红提示（含失败/拦截），不单独成块（口径②）', () => {
    mountChatView();
    beginRound();
    dispatchEvents([
      toolStart(2, 't1', 'read_file'),
      toolResult(3, 't1', 'read_file', true),
      toolStart(4, 't2', 'write_file'),
      toolResult(5, 't2', 'write_file', false),
      toolStart(6, 't3', 'web_search'),
      toolResult(7, 't3', 'web_search', false, true),
    ]);
    dispatch({ type: 'done' });
    // 三工具仍为一批（失败/被拒不拆块），块级标红提示错误密度
    const blocks = document.querySelectorAll('.round-block__tool-batch');
    expect(blocks).toHaveLength(1);
    const block = blocks[0] as HTMLElement;
    expect(block.dataset.toolBatch).toBe('2');
    expect(block.classList.contains('is-tool-batch-failed')).toBe(true);
    const warn = block.querySelector('.round-block__tool-batch-warn') as HTMLElement;
    expect(warn.textContent).toContain('1 failed');
    expect(warn.textContent).toContain('1 blocked');
    // 失败/被拒行留段内（各自原位可见），无游离行逃出批块
    const rows = block.querySelectorAll('.round-block__tool');
    expect(rows).toHaveLength(3);
    expect(
      (document.querySelector('.round-block__details') as HTMLElement).querySelectorAll(
        ':scope > .round-block__tool',
      ),
    ).toHaveLength(0);
  });

  it('pending 行升级后并入所在批（批容器 key = 段 id），旧 toolCallId 批 key 零残留消费（口径③）', () => {
    mountChatView();
    beginRound();
    // 参数生成段：两条工具意图预告（瞬态行，暂居流尾、无批归属）
    dispatch({ type: 'tool_pending', toolCallId: 'call_a', name: 'read_file' });
    dispatch({ type: 'tool_pending', toolCallId: 'call_b', name: 'read_file' });
    // tool_start 到达 → 预告行升级执行态并并入所在批（两工具相邻 = 同批）
    dispatch({
      type: 'process_event',
      event: toolStart(2, 'call_a', 'read_file', '{"path":"a.md"}'),
    });
    dispatch({
      type: 'process_event',
      event: toolStart(3, 'call_b', 'read_file', '{"path":"b.md"}'),
    });
    const block = document.querySelector('.round-block__tool-batch') as HTMLElement;
    expect(block).not.toBeNull();
    // 批容器 DOM key = 段 id（段内首个 tool_start 的 seq），非 toolCallId
    expect(block.dataset.toolBatch).toBe('2');
    expect(document.querySelector('[data-tool-batch="call_a"]')).toBeNull();
    // 升级后的两行并入所在批（批块内、无游离），且均已脱离「准备中」态
    const rows = Array.from(block.querySelectorAll<HTMLElement>('.round-block__tool'));
    expect(rows.map((r) => r.dataset.toolCallId)).toEqual(['call_a', 'call_b']);
    rows.forEach((r) => expect(r.classList.contains('is-tool-pending')).toBe(false));
    expect(document.querySelectorAll('.round-block__tool')).toHaveLength(2);
    // 旧 key 无残留消费：全部批 key 均为段 id（数字），无 toolCallId 值、无一键双主
    const keys = Array.from(document.querySelectorAll<HTMLElement>('[data-tool-batch]')).map(
      (el) => el.dataset.toolBatch,
    );
    expect(keys).toEqual(['2']);
  });

  it('单工具批视觉等价现状（零回归）：无批块包裹、行即批（data-tool-batch = 段 id 挂行）', () => {
    mountChatView();
    beginRound();
    // 两条单工具批（叙述打断）——旧数据（无批概念）即此形态：回落逐条渲染
    dispatchEvents([
      toolStart(2, 't1', 'read_file'),
      toolResult(3, 't1', 'read_file', true),
      { type: 'narrate', seq: 4, ts: '', payload: { content: '再写一个文件' } },
      toolStart(5, 't2', 'write_file'),
      toolResult(6, 't2', 'write_file', true),
    ]);
    dispatch({ type: 'done' });
    // 无批块包裹（现状形态：平铺工具行直接子级，逐条渲染）
    expect(document.querySelectorAll('.round-block__tool-batch')).toHaveLength(0);
    const details = document.querySelector('.round-block__details') as HTMLElement;
    const rows = Array.from(details.querySelectorAll<HTMLElement>(':scope > .round-block__tool'));
    expect(rows.map((r) => r.dataset.toolCallId)).toEqual(['t1', 't2']);
    // 行即批：批 key（段 id）挂行自身——单批也可按段 id 寻址（口径③键位统一）
    expect(rows.map((r) => r.dataset.toolBatch)).toEqual(['2', '5']);
  });
});

// ═══════════════════════════════════════════════════════════
// 任务项完成态（plan_snapshot 快照 → 状态图标，UI-BLOCK-ICON 批次一）
// ═══════════════════════════════════════════════════════════
// 数据真源 = 内核 plan_snapshot（turn 收尾清空 plan 前产出，方案-过程块视觉辨识-20261001.md §四）。
// 写入点单一 = applyPlanItemStates；消费点恰三个（plan_update 实时 / renderProcessFlow 实时投影 / renderRoundBlock 重放）。
// 存量历史轮无快照 = 组无状态图标（诚实降级，不伪造绿勾）。变异锁：删 chatPanel
// plan_snapshot 桥接 / 删 renderRoundBlock 快照消费 → 重放用例转红。
describe('任务项完成态（plan_snapshot 快照 → 状态图标）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 构造含任务项边界 + 叙述行 + 可选快照的过程事件序列（ts 递增保证归组判定成立） */
  function planEvents(
    withSnapshot: boolean,
    finalStatus: 'pending' | 'active' | 'done' | 'blocked' = 'done',
  ): ProcessEvent[] {
    return [
      { type: 'meta', seq: 0, ts: 'T0', payload: { role: 'AI', llm: 'm' } },
      {
        type: 'plan_item_boundary',
        seq: 1,
        ts: 'T1',
        payload: { planItemId: 'p1', title: '第一步' },
      },
      { type: 'narrate', seq: 2, ts: 'T2', payload: { content: '干活中' } },
      ...(withSnapshot
        ? [
            {
              type: 'plan_snapshot' as const,
              seq: 3,
              ts: 'T3',
              payload: { items: [{ planItemId: 'p1', status: finalStatus }] },
            },
          ]
        : []),
      {
        type: 'metrics',
        seq: 4,
        ts: 'T4',
        payload: { durationMs: 100, tokenIn: 1, tokenOut: 1, toolFailureCount: 0, success: true },
      },
    ];
  }

  it('重放：有 plan_snapshot 快照轮 → 任务项组点亮完成图标（is-plan-done + circle-check）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'r-snap',
        processEvents: planEvents(true, 'done'),
        assistantMessage: { content: '完成回答' },
        status: 'complete',
      }),
    );
    const grp = document.querySelector(
      '.round-block__plan-item[data-plan-item="p1"]',
    ) as HTMLElement;
    expect(grp).not.toBeNull();
    expect(grp.classList.contains('is-plan-done')).toBe(true);
    const icon = grp.querySelector('.round-block__plan-item-status') as HTMLElement;
    expect(icon).not.toBeNull();
    expect(icon.dataset.statusIcon).toBe('circle-check');
  });

  it('重放：active 状态 → 靶心图标（is-plan-active），与完成勾形态互斥', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'r-active',
        processEvents: planEvents(true, 'active'),
        assistantMessage: { content: '完成回答' },
        status: 'complete',
      }),
    );
    const grp = document.querySelector(
      '.round-block__plan-item[data-plan-item="p1"]',
    ) as HTMLElement;
    expect(grp.classList.contains('is-plan-active')).toBe(true);
    expect(grp.classList.contains('is-plan-done')).toBe(false);
    const icon = grp.querySelector('.round-block__plan-item-status') as HTMLElement;
    expect(icon.dataset.statusIcon).toBe('target');
  });

  it('重放：存量轮无快照 → 最后 boundary 项亮 active 靶心（不再全程裸奔；中断轮定格现场）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'r-legacy',
        processEvents: planEvents(false),
        assistantMessage: { content: '完成回答' },
        status: 'complete',
      }),
    );
    const grp = document.querySelector(
      '.round-block__plan-item[data-plan-item="p1"]',
    ) as HTMLElement;
    // 组照常渲染（分组结构不受影响）。口径升级（真机反馈 2026-10-01）：
    // boundary = 内核结构化「开始执行」宣告，最后宣告且未见完成宣告的项亮「进行中」
    // 是数据支持的诚实表达（中断轮定格现场），非伪造状态；不伪造的是 done 绿勾。
    expect(grp).not.toBeNull();
    expect(grp.classList.contains('is-plan-done')).toBe(false);
    expect(grp.classList.contains('is-plan-active')).toBe(true);
    const icon = grp.querySelector('.round-block__plan-item-status') as HTMLElement;
    expect(icon.dataset.statusIcon).toBe('target');
  });

  it('重放：多条快照取最后一条（挂起→续跑推进后以收尾终态为准）', () => {
    mountChatView();
    const events = [
      ...planEvents(false),
      // 两条快照：挂起时中途态（active）+ 收尾终态（done）——重放必须以终态为准
      {
        type: 'plan_snapshot' as const,
        seq: 3,
        ts: 'T3',
        payload: { items: [{ planItemId: 'p1', status: 'active' }] },
      },
      {
        type: 'plan_snapshot' as const,
        seq: 5,
        ts: 'T5',
        payload: { items: [{ planItemId: 'p1', status: 'done' }] },
      },
    ];
    dispatchReplay(
      makeRound({
        id: 'r-multi',
        processEvents: events,
        assistantMessage: { content: '完成回答' },
        status: 'complete',
      }),
    );
    const grp = document.querySelector(
      '.round-block__plan-item[data-plan-item="p1"]',
    ) as HTMLElement;
    expect(grp.classList.contains('is-plan-done')).toBe(true);
    expect(
      grp.querySelector('.round-block__plan-item-status')?.getAttribute('data-status-icon'),
    ).toBe('circle-check');
  });

  it('实时：plan_update 到达 → 过程区任务项组同步状态图标（done/active 切换幂等）', () => {
    mountChatView();
    // 运行时链路：meta 建骨架 → boundary 声明分组 → narrate 触发懒建组 → plan_update 同步状态
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: 'T0', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({
      type: 'process_event',
      event: {
        type: 'plan_item_boundary',
        seq: 2,
        ts: 'T1',
        payload: { planItemId: 'p1', title: '第一步' },
      },
    });
    dispatch({
      type: 'process_event',
      event: { type: 'narrate', seq: 3, ts: 'T2', payload: { content: '干活中' } },
    });
    const grpOf = () =>
      document.querySelector('.round-block__plan-item[data-plan-item="p1"]') as HTMLElement;
    expect(grpOf()).not.toBeNull();

    // done → 绿勾
    dispatch({
      type: 'plan_update',
      items: [{ id: 'p1', description: '第一步', status: 'done', order: 0, planItemLog: [] }],
    });
    expect(grpOf().classList.contains('is-plan-done')).toBe(true);
    expect(
      grpOf().querySelector('.round-block__plan-item-status')?.getAttribute('data-status-icon'),
    ).toBe('circle-check');

    // 状态回变 active（LLM 复改）→ 图标切换为靶心（不残留双图标，写入点幂等替换）
    dispatch({
      type: 'plan_update',
      items: [{ id: 'p1', description: '第一步', status: 'active', order: 0, planItemLog: [] }],
    });
    expect(grpOf().classList.contains('is-plan-done')).toBe(false);
    expect(grpOf().classList.contains('is-plan-active')).toBe(true);
    expect(grpOf().querySelectorAll('.round-block__plan-item-status')).toHaveLength(1);
    expect(
      grpOf().querySelector('.round-block__plan-item-status')?.getAttribute('data-status-icon'),
    ).toBe('target');
  });
});

// ═══════════════════════════════════════════════════════════
// 光标状态机（运行态 data-status / 终态 data-terminus，UI-BLOCK-ICON 批次二）
// ═══════════════════════════════════════════════════════════
// 运行态真源 = setCursorStatus（data-status 存语言无关键，可见文案走 data-status-label 供 CSS content）；
// 终态真源 = setTerminus（data-terminus 键 + data-terminus-label 文案「双通道」）；运行态「推导」单一入口 = syncRunningCursor
//（优先级 = 工具在途 > 思考相位 > 默认回答）；显式转移（默认回答/续写/清态）由 setCursorStatus 直写，不经该入口。
// 变异锁：删 chunk 尾覆盖 / 删 done 落 'completed' / 删 error detail 透传 → 对应用例转红。
describe('光标状态机（运行态 data-status / 终态 data-terminus）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 正文块定位（运行时流式转正后即该形态，与既有断言同源） */
  function bodyOf(): HTMLElement {
    const body = document.querySelector<HTMLElement>('.msg.assistant .msg-body');
    expect(body).not.toBeNull();
    return body as HTMLElement;
  }

  /** 分发一条运行时过程事件 */
  function dispatchEv(event: Record<string, unknown>): void {
    dispatch({ type: 'process_event', event });
  }

  it('运行三态迁移：chunk（正在回答中）→ 工具在途（运行工具中）→ 结果回收（回正在回答中）', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '开始回答' });
    expect(bodyOf().dataset.status).toBe('answering');
    // 工具开始：相位行转 --tool 形态 → 合成点判「运行工具中」
    dispatchEv({
      type: 'tool_start',
      seq: 2,
      ts: 'T1',
      payload: { toolCallId: 't1', name: 'read_file', args: '{"p":"a"}', stepIndex: 1 },
    });
    expect(bodyOf().dataset.status).toBe('running-tool');
    // 工具结果：is-tool-running 摘除、相位行回落 → 回默认回答态
    dispatchEv({
      type: 'tool_result',
      seq: 3,
      ts: 'T2',
      payload: { toolCallId: 't1', name: 'read_file', ok: true, summary: 'done' },
    });
    expect(bodyOf().dataset.status).toBe('answering');
  });

  it('思考相位：thinking 建相位行 → 「思考中」；后续 chunk 覆盖回「正在回答中」', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '先说结论' });
    // thinking 相位行随事件常驻（events 累积，renderProcessFlow 重渲染不丢）
    dispatchEv({ type: 'thinking', seq: 2, ts: 'T1', payload: { phase: 'llm_calling' } });
    expect(bodyOf().dataset.status).toBe('thinking');
    // 正文流式 = 最强「正在回答」信号：chunk 尾覆盖思考相位态（相位行不消失也不误标）
    dispatch({ type: 'chunk', content: '，展开说' });
    expect(bodyOf().dataset.status).toBe('answering');
  });

  it('优先级：思考相位下工具在途 → 「运行工具中」压过「思考中」（工具在途 > 思考相位）', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '开工' });
    dispatchEv({ type: 'thinking', seq: 2, ts: 'T1', payload: { phase: 'processing' } });
    expect(bodyOf().dataset.status).toBe('thinking');
    // 工具开始（无结果）：同一相位行转 --tool 形态，合成点按优先级判「运行工具中」
    dispatchEv({
      type: 'tool_start',
      seq: 3,
      ts: 'T2',
      payload: { toolCallId: 't2', name: 'write_file', args: '{}', stepIndex: 1 },
    });
    expect(bodyOf().dataset.status).toBe('running-tool');
    // 结果回收：相位行回落普通形态 → 仍处思考相位（下一步推理前不误标回答态）
    dispatchEv({
      type: 'tool_result',
      seq: 4,
      ts: 'T3',
      payload: { toolCallId: 't2', name: 'write_file', ok: true, summary: 'ok' },
    });
    expect(bodyOf().dataset.status).toBe('thinking');
  });

  it('挂起态不撒谎：ask 提问挂起 → 「等待输入」（非运行三态）', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '回答一半' });
    dispatch({
      type: 'turn_update',
      rounds: [],
      state: {
        phase: 'waiting',
        reason: 'ask',
        questions: [{ slot: 'task', question: '确认执行？', options: ['是', '否'] }],
      },
    });
    expect(bodyOf().dataset.status).toBe('waiting-input');
  });

  it('error 流内事件不定格终态（TERMINUS-SSOT-1：终态归属收场消息）；done 缺省按已完成', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '流式中' });
    dispatch({ type: 'error', message: 'HTTP 500: internal error' });
    const body = bodyOf();
    // error 是流内事件：正文尾不再写终态（旧「异常中断定格 + detail 摘要」两相位双显已退役），
    // 运行态仍清（两通道不并存纪律不变）
    expect(body.dataset.terminus).toBeUndefined();
    expect(body.dataset.status).toBeUndefined();
    // done 兜底收尾：roundStatus 缺省（无 store/旧消息）按已完成——兼容回放不破
    dispatch({ type: 'done' });
    expect(body.dataset.terminus).toBe('completed');
  });

  it('done 无 roundStatus 但 failed=true ⇒ 异常中断（盘面缺失时不得按旧兼容口径显示完成）', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '部分回答', roundId: 'r-no-round' });
    dispatch({ type: 'done', roundId: 'r-no-round', failed: true });
    expect(bodyOf().dataset.terminus).toBe('error-interrupted');
    // 对照：failed=false 仍保持旧兼容的已完成语义。
    mountChatView();
    dispatch({ type: 'chunk', content: '正常回答', roundId: 'r-no-round-ok' });
    dispatch({ type: 'done', roundId: 'r-no-round-ok', failed: false });
    expect(bodyOf().dataset.terminus).toBe('completed');
  });

  it('done + roundStatus 投影盘面收场（TERMINUS-SSOT-1）：interrupted/pending → 异常中断；complete → 已完成', () => {
    // 内核 failed 收场案（orchestrator appendInterrupted → 盘面 interrupted）：宿主收尾仍发
    // done，旧「无脑已完成」抹掉异常事实——现按盘面投影落「异常中断」红字（底栏承接）
    mountChatView();
    dispatch({ type: 'chunk', content: '半截回答', roundId: 'r-fail' });
    dispatch({ type: 'done', roundId: 'r-fail', roundStatus: 'interrupted' });
    expect(bodyOf().dataset.terminus).toBe('error-interrupted');
    // 未收场案（空正文守卫跳过 → 盘面 pending）：同落异常中断
    mountChatView();
    dispatch({ type: 'chunk', content: '答', roundId: 'r-pending' });
    dispatch({ type: 'done', roundId: 'r-pending', roundStatus: 'pending' });
    expect(bodyOf().dataset.terminus).toBe('error-interrupted');
    // 显式 complete（对照）：已完成
    mountChatView();
    dispatch({ type: 'chunk', content: '完整回答', roundId: 'r-ok' });
    dispatch({ type: 'done', roundId: 'r-ok', roundStatus: 'complete' });
    expect(bodyOf().dataset.terminus).toBe('completed');
  });

  it('重放 live 轮接手运行态（无工具/相位 → 默认「正在回答中」）；重放 interrupted 轮无正文块、无状态撒谎', () => {
    // live 轮：切界面重建重放时的本流进行中轮——重放正文后由 syncRunningCursor 接手推导
    mountChatView();
    dispatchReplay({
      ...makeRound({
        id: 'r-live',
        user: { content: '问题' },
        assistantMessage: { content: '半截回答' },
        status: 'pending',
      }),
      live: true,
    });
    const liveBody = document.querySelector<HTMLElement>('.msg.assistant .msg-body');
    expect(liveBody?.dataset.status).toBe('answering');

    // interrupted 轮：正文块整体不派生（诚实降级）——不得伪造任何运行态 data-status
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'r-stop',
        user: { content: '问题' },
        processEvents: [
          {
            type: 'error',
            seq: 1,
            ts: '',
            payload: { message: 'socket hang up', category: 'connection' },
          },
        ],
        status: 'interrupted',
      }),
    );
    // 中断轮：容器（is-interrupted-host）保留，但正文块不派生——状态挂宿主载体
    //（载体契约 2026-10-13：有正文挂 .msg-body、中断轮挂宿主，appendInterruptedRow 单点写入）
    expect(document.querySelector('.msg.assistant .msg-body')).toBeNull();
    expect(document.querySelector('.msg-body[data-status]')).toBeNull();
    expect(document.querySelector('.msg-body[data-terminus]')).toBeNull();
    // 宿主载体按事件如实定格（本案 error 事件 → 异常中断；非伪造，是真实终态）
    expect(document.querySelector<HTMLElement>('.is-interrupted-host')?.dataset.terminus).toBe(
      'error-interrupted',
    );
  });

  // 变异验证锚点：第 4 步去掉 live 无正文分支（回退为「无 content 整块跳过」）→ 本用例转红。
  // 真机症状：运行中切会话，思考期空白、过程记录迟到且顶部缺角色包名。
  it('重放 live 轮无正文也建 assistant 壳：身份标签 + 可挂过程容器（切回空白回归锁）', () => {
    mountChatView();
    dispatchReplay({
      ...makeRound({
        id: 'r-live-empty',
        user: { content: '问题' },
        processEvents: [
          { type: 'meta', seq: 1, ts: '', payload: { role: '方案设计师', llm: 'mimo' } },
          {
            type: 'tool_start',
            seq: 2,
            ts: '',
            payload: { toolCallId: 't1', name: 'read_file' },
          },
        ],
        status: 'pending',
      }),
      live: true,
    });
    // 无正文也必须先落 assistant 壳：否则过程块无宿主（只能挂孤儿容器，且顶部无身份标签）
    const host = document.querySelector<HTMLElement>('.msg.assistant');
    expect(host).not.toBeNull();
    // 身份条取本轮 meta（角色包名）——症状 3 的断言面
    expect(host!.querySelector('.msg-ai-label__role')?.textContent).toBe('方案设计师');
    // 过程容器挂在本轮壳内：后续实时事件沿同一容器增量续写，不另起孤儿平铺
    expect(host!.querySelector('.process-flow')).not.toBeNull();
    // live 轮运行态挂在 body 上（与实时流同载体契约）
    expect(host!.querySelector<HTMLElement>('.msg-body')?.dataset.status).toBeTruthy();
  });

  // 变异验证锚点：live 分支若改成「append 正文」或漏置 streamingRaw / 漏 renderStreamBody
  // ⇒ 下方「不重复 / 不丢失 / 顺序」三条断言至少一条转红。
  it('重放 live 轮带半段正文：不重复不丢失，后续 chunk 沿同一块按序拼接', () => {
    vi.useFakeTimers();
    try {
      mountChatView();
      dispatchReplay({
        ...makeRound({
          id: 'r-live-part',
          user: { content: '问题' },
          // 切回时该轮已产出半段正文（toRoundView 把 streamingText 投影为 assistantMessage）
          assistantMessage: { content: '半段正文。', ts: '2026-09-16T10:00:00.000Z' },
          processEvents: [
            { type: 'meta', seq: 1, ts: '', payload: { role: '方案设计师', llm: 'mimo' } },
            {
              type: 'tool_start',
              seq: 2,
              ts: '',
              payload: { toolCallId: 't1', name: 'read_file' },
            },
          ],
          status: 'pending',
        }),
        live: true,
      });
      // 只建一个 assistant 块：重建走实时入口（beginStreaming），不得「收场块 + 正文块」两份
      expect(document.querySelectorAll('.msg.assistant').length).toBe(1);
      const body = document.querySelector<HTMLElement>('.msg.assistant .msg-body')!;
      // 不重复：streamingRaw 全量重渲染（非追加），半段正文只出现一次
      expect((body.textContent ?? '').split('半段正文').length - 1).toBe(1);

      // 后续实时 chunk：streamingActive 已置 → 走增量分支续写同一块（不重置 streamingRaw）
      dispatch({ type: 'chunk', content: '续写第二段。', roundId: 'r-live-part' });
      vi.advanceTimersByTime(200); // 流式节流重渲染间隔 150ms

      const finalText =
        document.querySelector<HTMLElement>('.msg.assistant .msg-body')!.textContent ?? '';
      // 不丢失 + 不重复：切回前的半段与切回后的续写各一次
      expect(finalText.split('半段正文').length - 1).toBe(1);
      expect(finalText.split('续写第二段').length - 1).toBe(1);
      // 顺序正确：半段在前、续写在后
      expect(finalText.indexOf('半段正文')).toBeLessThan(finalText.indexOf('续写第二段'));
    } finally {
      vi.useRealTimers();
    }
  });
});

// ═══════════════════════════════════════════════════════════
// 块类型标与折叠箭头（UI-BLOCK-ICON 批次三）
// ═══════════════════════════════════════════════════════════
// 类型标收敛 2 个：thought（思考块 summary 前置）/ tool（工具行 + 工具批共用）；
// 叙述块明确不加（防泛滥定案：裸文本即类别信号）。icon = 独立稳定 span（getIconSvg 注入），
// 文本节点刷新不触碰——变异锁：改 icon 随文本重写 / 漏注入某构建点 → 对应用例转红。
// 折叠箭头统一为 CSS 层（chevron ::after 行内随文），DOM 断言不覆盖，真机对照验收。
describe('块类型标与折叠箭头（批次三）', () => {
  /** 实时路径造一次成功派活：user 轮锚 + 带 roundId 的 process_event（DISPATCH-CARD-TURN-1） */
  function dispatchLiveDispatch(
    sid: string,
    roundId: string,
    via: 'delegate' | 'create',
    text = '继续',
  ): void {
    dispatch({ type: 'user', text: '去派活', ts: '2026-11-21T09:00:00.000Z', roundId });
    if (via === 'delegate') {
      dispatch({
        type: 'process_event',
        roundId,
        event: {
          type: 'tool_start',
          seq: 0,
          ts: '2026-11-21T09:00:00.000Z',
          payload: {
            toolCallId: `c-${sid}`,
            name: 'send_to_session',
            args: JSON.stringify({ sid, text }),
          },
        },
      });
    }
    dispatch({
      type: 'process_event',
      roundId,
      event: {
        type: 'tool_result',
        seq: 1,
        ts: '2026-11-21T09:00:01.000Z',
        payload: {
          toolCallId: `c-${sid}`,
          name: via === 'delegate' ? 'send_to_session' : 'create_session',
          ok: true,
          summary:
            via === 'create'
              ? JSON.stringify({ ok: true, sid, title: sid })
              : JSON.stringify({ ok: true, accepted: true }),
        },
      },
    });
  }

  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 分发一条运行时过程事件 */
  function dispatchEv(event: Record<string, unknown>): void {
    dispatch({ type: 'process_event', event });
  }

  it('思考块 summary 前置 thought 类型标（finalize 重建与运行时增量两路同构）', () => {
    // 路一：finalize/重放重建（createAggregatedThought）
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'r-thought',
        user: { content: '问题' },
        processEvents: [
          { type: 'meta', seq: 0, ts: 'T0', payload: { role: 'AI', llm: 'm' } },
          { type: 'thought', seq: 1, ts: 'T1', payload: { content: '先分析结构', stepIndex: 1 } },
          { type: 'thought', seq: 2, ts: 'T2', payload: { content: '再定方案', stepIndex: 1 } },
        ],
        assistantMessage: { content: '完成回答' },
        status: 'complete',
      }),
    );
    const iconOf = (root: Element) => root.querySelector('.round-block__type-icon svg');
    const thought = document.querySelector('.round-block__thought');
    expect(thought).not.toBeNull();
    expect(iconOf(thought!)).not.toBeNull();
    // 文本走独立 span：icon 存在且 summary 文本完整（拼接逻辑迁移不丢内容）
    expect(thought!.querySelector('summary')?.textContent).toContain('Thinking · step 1');

    // 路二：运行时增量（renderProcessFlow 懒建折叠块）
    mountChatView();
    dispatch({ type: 'chunk', content: '正文' });
    dispatchEv({
      type: 'thought',
      seq: 2,
      ts: 'T1',
      payload: { content: '增量思考', stepIndex: 1 },
    });
    const flowThought = document.querySelector('.process-flow__thought');
    expect(flowThought).not.toBeNull();
    expect(iconOf(flowThought!)).not.toBeNull();
    expect(flowThought!.querySelector('summary')?.textContent).toContain('Thinking · step 1');
  });

  it('工具行 summary 前置 tool 类型标；tool_result 状态重写后 icon 不丢', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '开工' });
    dispatchEv({
      type: 'tool_start',
      seq: 2,
      ts: 'T1',
      payload: { toolCallId: 't1', name: 'read_file', args: '{"p":"a"}', stepIndex: 1 },
    });
    const row = () => document.querySelector('.round-block__tool[data-tool-call-id="t1"]')!;
    expect(row().querySelector('.round-block__type-icon svg')).not.toBeNull();
    // 结果回收：updateToolRowState 重写状态 span 文本——icon（独立节点）必须仍在
    dispatchEv({
      type: 'tool_result',
      seq: 3,
      ts: 'T2',
      payload: { toolCallId: 't1', name: 'read_file', ok: true, summary: 'done' },
    });
    expect(row().querySelector('.round-block__type-icon svg')).not.toBeNull();
    expect(row().querySelector('.round-block__tool-status')?.textContent).toBe(' (Succeeded)');
  });

  it('delegate_task：四态徽标 + 派发/回执两段；摘录为空时不留空段', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '派个子任务' });
    dispatchEv({
      type: 'tool_start',
      seq: 2,
      ts: 'T1',
      payload: {
        toolCallId: 'd1',
        name: 'delegate_task',
        args: JSON.stringify({ task: '调查认证链路', capabilities: ['web_search'] }),
        stepIndex: 1,
      },
    });
    dispatchEv({
      type: 'tool_result',
      seq: 3,
      ts: 'T2',
      payload: {
        toolCallId: 'd1',
        name: 'delegate_task',
        ok: false,
        summary: '通用摘要',
        delegate: {
          terminal: 'interrupted',
          excerpt: '',
          durationMs: 47_000,
        },
      },
    });
    const row = () => document.querySelector('.round-block__tool[data-tool-call-id="d1"]')!;
    // 四态徽标（中断 = 灰色档）+ 方括号形态（zh 译文里是角括号），不再显示 Running/Failed
    expect(row().classList.contains('is-delegate-task')).toBe(true);
    expect(row().classList.contains('is-delegate-muted')).toBe(true);
    expect(row().querySelector('.round-block__tool-status')?.textContent).toBe(
      ' [Subagent interrupted: the turn was stopped before the subagent finished]',
    );
    // 派发段：task 全文 + capabilities（唯一可见的联网权说明）
    const dispatchPre = row().querySelector('.round-block__delegate-dispatch pre');
    expect(dispatchPre?.textContent).toContain('调查认证链路');
    expect(dispatchPre?.textContent).toContain('Capabilities: web_search');
    // 空摘录：只留状态说明，不留空标题/空占位，也不叠通用 summary
    expect(row().querySelector('.round-block__delegate-status-note')?.textContent).toBe(
      'Subagent interrupted: the turn was stopped before the subagent finished',
    );
    expect(row().querySelector('.round-block__delegate-receipt')).toBeNull();
    expect(row().querySelector('.round-block__tool-summary')).toBeNull();
  });

  it('盖章会话卡：turn 事件驱动消息流内插卡，真名/旋转同源 + 点击带轮锚切会话（DISPATCH-CARD-TURN-1）', () => {
    const { postMessage } = mountChatView('assistant');
    const messages = () => document.getElementById('messages') as HTMLElement;
    const card = () => messages().querySelector<HTMLElement>('.dispatch-session-card');
    expect(card()).toBeNull();

    // 快照给存在性/真名；不在跑 ⇒ 不凭存在性编卡。正在跑但轮锚未到 ⇒ 先出无锚卡
    // （DISPATCH-CARD-LIVE-1：create_session 的 tool_result 要等首轮收场，不能晚一个 turn）。
    const activity = (runningIds: string[]) =>
      dispatch({
        type: 'session_activity',
        runningIds,
        pendingIds: [],
        badgeCount: 0,
        titleById: {},
        dispatchedSessions: [
          { sid: '2026-11-18-target', title: '统计目录文件数', via: 'delegate' },
        ],
      });
    activity([]);
    expect(card()).toBeNull();
    activity(['2026-11-18-target']);
    expect(card()).not.toBeNull();
    expect(card()!.getAttribute('data-dispatch-round')).toBeNull();
    expect(card()!.classList.contains('is-running')).toBe(true);

    dispatchLiveDispatch('2026-11-18-target', 'live-r1', 'delegate');
    expect(card()).not.toBeNull();
    expect(card()!.getAttribute('data-dispatch-session')).toBe('2026-11-18-target');
    expect(card()!.getAttribute('data-dispatch-round')).toBe('live-r1');
    expect(card()!.getAttribute('data-dispatch-text')).toBe('继续');
    expect(card()!.querySelector('.dispatch-session-card__name')?.textContent).toBe(
      '统计目录文件数',
    );
    expect(card()!.classList.contains('is-running')).toBe(true);
    expect(card()!.closest('#messages')).not.toBeNull();
    expect(card()!.closest('.round-block')).toBeNull();

    // 目标跑完 ⇒ 卡仍在，只熄旋转（跑完卡还在）
    dispatch({
      type: 'session_activity',
      runningIds: [],
      pendingIds: [],
      badgeCount: 0,
      titleById: {},
      dispatchedSessions: [{ sid: '2026-11-18-target', title: '统计目录文件数', via: 'delegate' }],
    });
    expect(card()).not.toBeNull();
    expect(card()!.classList.contains('is-running')).toBe(false);

    postMessage.mockClear();
    card()!.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'switch_session',
      sessionId: '2026-11-18-target',
      roundId: 'live-r1',
      text: '继续',
    });
  });

  it('create 会话同样盖章出卡（via=create），成功事件带轮锚 · DISPATCH-CREATE-CARD-1', () => {
    const { postMessage } = mountChatView('assistant');
    const messages = () => document.getElementById('messages') as HTMLElement;
    dispatch({
      type: 'session_activity',
      runningIds: [],
      pendingIds: [],
      badgeCount: 0,
      titleById: {},
      dispatchedSessions: [{ sid: '2026-11-19-readme-node22', title: '补 README', via: 'create' }],
    });
    expect(messages().querySelector('.dispatch-session-card')).toBeNull();

    dispatchLiveDispatch('2026-11-19-readme-node22', 'create-r1', 'create');
    const card = messages().querySelector<HTMLElement>('.dispatch-session-card');
    expect(card).not.toBeNull();
    expect(card!.getAttribute('data-dispatch-session')).toBe('2026-11-19-readme-node22');
    expect(card!.getAttribute('data-dispatch-round')).toBe('create-r1');
    expect(card!.querySelector('.dispatch-session-card__name')?.textContent).toBe('补 README');
    expect(card!.dataset.via).toBe('create');
    postMessage.mockClear();
    card!.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'switch_session',
      sessionId: '2026-11-19-readme-node22',
      roundId: 'create-r1',
    });
  });

  it('失败的会话不进盖章列表 ⇒ 卡区不出卡（无盖章不编卡）', () => {
    mountChatView('assistant');
    dispatch({
      type: 'session_activity',
      runningIds: [],
      pendingIds: [],
      badgeCount: 0,
      titleById: {},
      dispatchedSessions: [], // 受理失败 → 宿主不登记账本、无 dispatchedBy ⇒ 列表为空
    });
    const messages = document.getElementById('messages') as HTMLElement;
    expect(messages.querySelector('.dispatch-session-card')).toBeNull();
  });

  it('盖章会话卡只在助手会话投影，self 工作会话收到同一份广播也不出卡（DISPATCH-CARD-ZONE-1）', () => {
    // session_activity 是全局广播：self 也收到 dispatchedSessions，但卡区归属助手会话。
    // 回归护栏——曾因无条件渲染把卡漏到侧栏工作会话（截图实锤：标题栏 + 改名笔形态出卡）。
    const snap = {
      type: 'session_activity' as const,
      runningIds: ['2026-11-18-target'],
      pendingIds: [],
      badgeCount: 0,
      titleById: {},
      dispatchedSessions: [
        { sid: '2026-11-18-target', title: '统计目录文件数', via: 'delegate' as const },
      ],
    };
    // 助手形态：出卡（对照基线，确认快照 + turn 事件有效）
    mountChatView('assistant');
    dispatch(snap);
    dispatchLiveDispatch('2026-11-18-target', 'zone-r1', 'delegate');
    expect(document.querySelector('.dispatch-session-card')).not.toBeNull();
    // 自助形态：同一份快照 + 事件不投影卡片（DOM 无卡）
    mountChatView('self');
    dispatch(snap);
    dispatchLiveDispatch('2026-11-18-target', 'zone-r1', 'delegate');
    const selfMessages = document.getElementById('messages') as HTMLElement;
    expect(selfMessages.querySelector('.dispatch-session-card')).toBeNull();
  });

  it('replay 后按触发轮事件归位：卡插在盖章轮之后，不在别轮、不在 .round-block（DISPATCH-CARD-INLINE-1）', () => {
    mountChatView('assistant');
    // 先到快照：两张盖章会话（存在性 + 真名）
    dispatch({
      type: 'session_activity',
      runningIds: [],
      pendingIds: [],
      badgeCount: 0,
      titleById: {},
      dispatchedSessions: [
        { sid: 'worker-x', title: '派活的会话', via: 'delegate' },
        { sid: 'worker-y', title: '新建的会话', via: 'create' },
      ],
    });
    // 再 replay：r1 含 send_to_session 成功盖章 worker-x、create_session 成功盖章 worker-y；
    // r2 无关。两轮都带 user + assistant 正文，便于定位锚点。
    dispatchReplayMany([
      makeRound({
        id: 'trigger-round',
        user: { content: '去派活', ts: '2026-11-19T09:00:00.000Z' },
        assistantMessage: { content: '已派活', ts: '2026-11-19T09:00:02.000Z' },
        processEvents: [
          {
            type: 'tool_start',
            seq: 0,
            ts: '2026-11-19T09:00:00.000Z',
            payload: {
              toolCallId: 'c1',
              name: 'send_to_session',
              args: JSON.stringify({ sid: 'worker-x', text: '继续' }),
            },
          },
          {
            type: 'tool_result',
            seq: 1,
            ts: '2026-11-19T09:00:01.000Z',
            payload: {
              toolCallId: 'c1',
              name: 'send_to_session',
              ok: true,
              summary: '{\n  "ok": true,\n  "accepted": true\n}',
            },
          },
          {
            type: 'tool_result',
            seq: 2,
            ts: '2026-11-19T09:00:01.500Z',
            payload: {
              toolCallId: 'c2',
              name: 'create_session',
              ok: true,
              summary: '{"ok":true,"sid":"worker-y","title":"新建的会话"}',
            },
          },
        ],
      }),
      makeRound({
        id: 'later-round',
        user: { content: '后续对话', ts: '2026-11-19T10:00:00.000Z' },
        assistantMessage: { content: '收到', ts: '2026-11-19T10:00:02.000Z' },
      }),
    ]);

    const messages = document.getElementById('messages') as HTMLElement;
    const cards = messages.querySelectorAll<HTMLElement>('.dispatch-session-card');
    expect(cards).toHaveLength(2);
    // 两张卡都锚到 trigger-round 轮容器之后（按快照顺序：x 然后 y，同轮接龙不打乱）
    const triggerGroup = messages.querySelector<HTMLElement>(
      '.round-group[data-round-id="trigger-round"]',
    );
    expect(triggerGroup).not.toBeNull();
    let node = triggerGroup!.nextElementSibling;
    expect(node?.getAttribute('data-dispatch-session')).toBe('worker-x');
    node = node!.nextElementSibling;
    expect(node?.getAttribute('data-dispatch-session')).toBe('worker-y');
    // 第三形态：卡在 #messages 内、不在 .round-block
    expect(cards[0]!.closest('.round-block')).toBeNull();
    expect(cards[0]!.closest('#messages')).not.toBeNull();
  });

  it('实时 turn_update（非 replay）带派活事件 → 助手窗当场出卡，不等关窗重渲（DISPATCH-CARD-REALTIME-1）', () => {
    const { postMessage } = mountChatView('assistant');
    const messages = () => document.getElementById('messages') as HTMLElement;
    const card = () => messages().querySelector<HTMLElement>('.dispatch-session-card');
    // 助手窗收得到快照（sid 存在性真源），但 bubbleOnly 过滤掉 process_event ⇒ entries 只能
    // 从本条 turn_update.rounds 的落盘事件重建。
    dispatch({
      type: 'session_activity',
      runningIds: [],
      pendingIds: [],
      badgeCount: 0,
      titleById: {},
      dispatchedSessions: [{ sid: '2026-11-21-live', title: '实时派活', via: 'delegate' }],
    });
    expect(card()).toBeNull(); // 快照单独不出卡（无 turn 锚）

    dispatch({
      type: 'turn_update',
      rounds: [
        makeRound({
          id: 'live-anchor-r1',
          user: { content: '帮我实时派活', ts: '2026-11-21T12:00:00.000Z' },
          processEvents: [
            {
              type: 'tool_start',
              seq: 0,
              ts: '2026-11-21T12:00:01.000Z',
              payload: {
                toolCallId: 'live-c1',
                name: 'send_to_session',
                args: JSON.stringify({ sid: '2026-11-21-live', text: '实时任务内容' }),
              },
            },
            {
              type: 'tool_result',
              seq: 1,
              ts: '2026-11-21T12:00:02.000Z',
              payload: {
                toolCallId: 'live-c1',
                name: 'send_to_session',
                ok: true,
                summary: '{\n  "ok": true,\n  "accepted": true\n}',
              },
            },
          ],
        }),
      ],
      state: { phase: 'settled', roundId: 'live-anchor-r1', status: 'complete' },
    });
    expect(card()).not.toBeNull();
    expect(card()!.getAttribute('data-dispatch-session')).toBe('2026-11-21-live');
    expect(card()!.getAttribute('data-dispatch-text')).toBe('实时任务内容');
    postMessage.mockClear();
    card()!.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'switch_session',
      sessionId: '2026-11-21-live',
      roundId: 'live-anchor-r1',
      text: '实时任务内容',
    });
  });

  it('assistant 页收到 workbench_snapshot → 内嵌抽屉渲染并就地展开；点会话复用 switch_session', () => {
    const { postMessage } = mountChatView('assistant');
    const drawer = () => document.getElementById('assistantWorkbenchDrawer') as HTMLElement;
    // 初始隐藏（首帧纪律：数据未到不展开空抽屉）
    expect(drawer().hidden).toBe(true);
    dispatch({
      type: 'workbench_snapshot',
      snapshot: {
        orchestrator: { name: 'Memora', sessionId: 'agent-1', title: '代理会话', managed: true },
        jobs: [
          {
            sessionId: '2026-11-18-wb',
            title: '统计目录文件数',
            status: { kind: 'running' },
            updatedAt: '2026-11-18T00:00:00.000Z',
          },
        ],
        seatSource: 'live',
        filteredCount: 0,
        foreignDispatches: 0,
        coverage: 'complete',
        missingCount: 0,
        coverageReasons: [],
        scan: { maxRounds: 60, totalRounds: 0, scannedRounds: 0 },
      },
    });
    // 收到快照 → 展开 + 渲染会话名/状态
    expect(drawer().hidden).toBe(false);
    expect(drawer().querySelector('.awb-job__title')?.textContent).toBe('统计目录文件数');
    expect(drawer().querySelector('.awb-badge')?.textContent).toBe('Running');
    // 点击「去这个会话」→ 复用 switch_session（零新增协议 type）
    postMessage.mockClear();
    (drawer().querySelector('.awb-job__open') as HTMLButtonElement).click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'switch_session',
      sessionId: '2026-11-18-wb',
    });
  });

  it('工作台抽屉「在 tab 打开」按钮上行 open_workbench_tab 并收抽屉；顶部按钮 toggle 折叠/展开，展开态真源=DOM', () => {
    const { postMessage } = mountChatView('assistant');
    const drawer = () => document.getElementById('assistantWorkbenchDrawer') as HTMLElement;
    const btn = () => document.getElementById('assistantWorkbenchBtn') as HTMLButtonElement;
    const snapshotMsg = {
      type: 'workbench_snapshot' as const,
      snapshot: {
        orchestrator: { name: 'Memora', sessionId: 'agent-1', title: '代理会话', managed: true },
        jobs: [],
        seatSource: 'live' as const,
        filteredCount: 0,
        foreignDispatches: 0,
        coverage: 'complete' as const,
        missingCount: 0,
        coverageReasons: [],
        scan: { maxRounds: 60, totalRounds: 0, scannedRounds: 0 },
      },
    };

    // 首次点顶部按钮 → 上行请求快照（此时抽屉隐藏）
    expect(drawer().hidden).toBe(true);
    btn().click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'assistant_open_workbench' });

    // 快照到达 → 展开；点「在 tab 打开」→ 上行 open_workbench_tab + 置 hidden（UI-SEAT-AUDIT）
    dispatch(snapshotMsg);
    expect(drawer().hidden).toBe(false);
    postMessage.mockClear();
    (drawer().querySelector('[data-awb-action="open-tab"]') as HTMLButtonElement).click();
    expect(drawer().hidden).toBe(true);
    expect(postMessage).toHaveBeenCalledWith({ type: 'open_workbench_tab' });

    // 再点顶部按钮：抽屉隐藏 → 重新请求快照（不折叠）
    btn().click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'assistant_open_workbench' });
    // 快照到达 → 展开；再点顶部按钮：抽屉可见 → 直接折叠，不再上行
    dispatch(snapshotMsg);
    expect(drawer().hidden).toBe(false);
    postMessage.mockClear();
    btn().click();
    expect(drawer().hidden).toBe(true);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('ASSISTANT-UI-DECLUTTER-1：抽屉重置按钮上行 reset_assistant（宿主确认链不变），抽屉不自行关闭', () => {
    const { postMessage } = mountChatView('assistant');
    const drawer = document.getElementById('assistantWorkbenchDrawer') as HTMLElement;
    dispatch({
      type: 'workbench_snapshot',
      snapshot: {
        orchestrator: { name: 'Memora', sessionId: 'agent-1', title: '代理会话', managed: true },
        jobs: [],
        seatSource: 'live' as const,
        filteredCount: 0,
        foreignDispatches: 0,
        coverage: 'complete' as const,
        missingCount: 0,
        coverageReasons: [],
        scan: { maxRounds: 60, totalRounds: 0, scannedRounds: 0 },
      },
    });
    expect(drawer.hidden).toBe(false);
    const reset = drawer.querySelector<HTMLButtonElement>('[data-awb-action="reset"]');
    expect(reset).not.toBeNull();
    reset!.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'reset_assistant' });
    // 「重置」由宿主确认弹窗裁决：webview 不自作主张收抽屉（与 open-tab 的 onClose 区分）
    expect(drawer.hidden).toBe(false);
  });

  it('delegate 截断标注三态：字段 true/false 为权威，字段缺失退回旧长度兜底', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '派子任务' });
    // 三条并排对照：字段 true（摘录很短）/ 字段 false（摘录恰好 800）/ 字段缺失（摘录恰好 800）
    const atLimitExcerpt = '字'.repeat(800);
    const cases: Array<{ id: string; excerpt: string; excerptTruncated?: boolean }> = [
      { id: 'tr-true', excerpt: '短摘录', excerptTruncated: true },
      { id: 'tr-false', excerpt: atLimitExcerpt, excerptTruncated: false },
      { id: 'tr-legacy', excerpt: atLimitExcerpt },
    ];
    cases.forEach((c, i) => {
      dispatchEv({
        type: 'tool_start',
        seq: 2 + i * 2,
        ts: 'T1',
        payload: {
          toolCallId: c.id,
          name: 'delegate_task',
          args: JSON.stringify({ task: '任务' }),
          stepIndex: i + 1,
        },
      });
      dispatchEv({
        type: 'tool_result',
        seq: 3 + i * 2,
        ts: 'T2',
        payload: {
          toolCallId: c.id,
          name: 'delegate_task',
          ok: true,
          summary: '通用摘要',
          delegate: {
            terminal: 'completed',
            excerpt: c.excerpt,
            // 字段缺失态必须真的不带键，才能覆盖旧内核兜底分支
            ...(c.excerptTruncated === undefined ? {} : { excerptTruncated: c.excerptTruncated }),
            durationMs: 1_000,
          },
        },
      });
    });
    const marker = (id: string) =>
      document.querySelector(
        `.round-block__tool[data-tool-call-id="${id}"] .round-block__delegate-truncated`,
      );
    // 字段权威：短摘录但字段说 true 也要标
    expect(marker('tr-true')?.textContent).toBe(' · Truncated');
    // 字段权威：摘录恰好 800 但字段明确 false ⇒ 不标（旧 `>=` 会误标，正是本次堵的洞）
    expect(marker('tr-false')).toBeNull();
    // 字段缺失（旧内核/旧轮次）⇒ 退回旧口径 >= 800，避免真截断静默丢失
    expect(marker('tr-legacy')?.textContent).toBe(' · Truncated');
  });

  it('delegate_task 老数据（无 delegate 字段）：诚实回退 Succeeded / Failed 两态', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'r-old-delegate',
        processEvents: [
          { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
          {
            type: 'tool_start',
            seq: 2,
            ts: '',
            payload: { toolCallId: 'o1', name: 'delegate_task', args: '{"task":"旧任务"}' },
          },
          {
            type: 'tool_result',
            seq: 3,
            ts: '',
            payload: { toolCallId: 'o1', name: 'delegate_task', ok: false, summary: '旧结论' },
          },
        ],
        assistantMessage: { content: '完成', ts: '' },
        status: 'complete',
      }),
    );
    const rb = document.querySelector('.round-block');
    expect(rb).not.toBeNull();
    const row = document.querySelector('.round-block__tool[data-tool-call-id="o1"]')!;
    // 不补假徽标：无 delegate 字段 → 原两态文案与无档位 class
    expect(row.querySelector('.round-block__tool-status')?.textContent).toBe(' (Failed)');
    expect(row.classList.contains('is-delegate-task')).toBe(false);
    expect(row.querySelector('.round-block__delegate-receipt')).toBeNull();
    expect(row.querySelector('.round-block__delegate-status-note')).toBeNull();
  });

  it('工具批 summary 前置 tool 类型标（行批共用）；finalize 重刷后 icon 不丢', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '连做两件事' });
    dispatchEv({
      type: 'tool_start',
      seq: 2,
      ts: 'T1',
      payload: { toolCallId: 't1', name: 'read_file', args: '{}', stepIndex: 1 },
    });
    dispatchEv({
      type: 'tool_start',
      seq: 3,
      ts: 'T2',
      payload: { toolCallId: 't2', name: 'write_file', args: '{}', stepIndex: 1 },
    });
    dispatchEv({
      type: 'tool_result',
      seq: 4,
      ts: 'T3',
      payload: { toolCallId: 't1', name: 'read_file', ok: true, summary: 'a' },
    });
    dispatchEv({
      type: 'tool_result',
      seq: 5,
      ts: 'T4',
      payload: { toolCallId: 't2', name: 'write_file', ok: false, summary: 'b' },
    });
    // 运行时批块（多工具 = 批容器）已带类型标
    const batch = () => document.querySelector('.round-block__tool-batch')!;
    expect(batch()).not.toBeNull();
    expect(
      batch().querySelector('.round-block__tool-batch-summary .round-block__type-icon svg'),
    ).not.toBeNull();
    // done 收尾全量重建（refreshToolBatchSummary 重刷路径）→ icon 仍在
    dispatch({ type: 'done' });
    expect(
      batch().querySelector('.round-block__tool-batch-summary .round-block__type-icon svg'),
    ).not.toBeNull();
  });

  it('叙述块不加类型标（防泛滥定案：裸文本即类别信号；运行时与重建两路同锁）', () => {
    // 路一：运行时增量（process-flow__narrate 平铺行）
    mountChatView();
    dispatch({ type: 'chunk', content: '正文' });
    dispatchEv({ type: 'narrate', seq: 2, ts: 'T1', payload: { content: '开始读取文件' } });
    const flowNarrate = document.querySelector('.process-flow__narrate');
    expect(flowNarrate).not.toBeNull();
    expect(flowNarrate!.querySelector('.round-block__type-icon')).toBeNull();

    // 路二：finalize/重放重建（round-block__narrate 折叠行）
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'r-narrate',
        user: { content: '问题' },
        processEvents: [
          { type: 'meta', seq: 0, ts: 'T0', payload: { role: 'AI', llm: 'm' } },
          { type: 'narrate', seq: 1, ts: 'T1', payload: { content: '开始读取文件' } },
        ],
        assistantMessage: { content: '完成回答' },
        status: 'complete',
      }),
    );
    const narrate = document.querySelector('.round-block__narrate');
    expect(narrate).not.toBeNull();
    expect(narrate!.querySelector('.round-block__type-icon')).toBeNull();
  });
});

describe('INPUT-LIMIT-1 输入长度上限（输入框阶段原生截断，2026-10-02）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('主输入框使用长档；提问输入框的短档由专门用例验证（值真源 shared/constants）', () => {
    mountChatView();
    expect((document.getElementById('input') as HTMLTextAreaElement).maxLength).toBe(
      MAX_INPUT_CHARS,
    );
  });

  it('ask 作答期输入框换短档上限（长档 → 短档，退出复位）', () => {
    mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    expect(input.maxLength).toBe(MAX_INPUT_CHARS);
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: '', payload: { role: 'AI', llm: 'm' } },
    });
    dispatchTurn({
      phase: 'waiting',
      reason: 'ask',
      questions: [{ slot: 'task', question: '请描述当前任务目标' }],
    });
    // 无选项 ⇒ 可自由输入 ⇒ 短档（INPUT-LIMIT-1：ask 回答 = 一句话的语义）
    expect(input.maxLength).toBe(MAX_ASK_ANSWER_CHARS);
    dispatchTurn({ phase: 'running' });
    expect(input.maxLength).toBe(MAX_INPUT_CHARS);
  });

  it('运行中插话满员：Enter 拒发——不 post、文本保留在输入框（审查补漏：宿主拒收不丢用户内容）', () => {
    const { postMessage } = mountChatView();
    // 队列投影满员（宿主即将拒收第 6 条的镜像场景）
    dispatch({
      type: 'turn_update',
      rounds: [],
      state: { phase: 'running' },
      pendingQueue: Array.from({ length: MAX_PENDING_INTERJECTIONS }, (_, i) => `插话${i}`),
    });
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '第 6 条插话';
    // 运行中插话走 Enter（发送按钮 loading 态 click = 停止，不经 sendMessage）
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    // 不发送 + 不清框：拒收发生在文本离开输入框之前，警告不再伴随内容丢失
    expect(postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'input', kind: 'send' }),
    );
    expect(input.value).toBe('第 6 条插话');
  });

  it('运行中插话未满员：Enter 正常发送并清框（防误伤边界）', () => {
    const { postMessage } = mountChatView();
    dispatch({
      type: 'turn_update',
      rounds: [],
      state: { phase: 'running' },
      pendingQueue: Array.from({ length: MAX_PENDING_INTERJECTIONS - 1 }, (_, i) => `插话${i}`),
    });
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '第 5 条插话';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'input', kind: 'send', text: '第 5 条插话' }),
    );
    expect(input.value).toBe('');
  });
});

// ═══════════════════════════════════════════════════════════
// 工具权限徽章三分支 + 无数据不亮（CAPB-1 补测）
// ═══════════════════════════════════════════════════════════
// 缺口（CAPB-1）：#currentCapabilityBadge 节点在生产骨架与夹具都在、三方一致性守卫
// 只锁「节点存在」，但全仓此前没有任何用例 dispatch capability_badge——分支
// （block「纯 LLM」/ allow+未声明「全部工具」/ allow+显式空「仅基础工具」/ allow+白名单）的文案与悬停解释全无守护，
// 属「节点在、链路可跑、断言缺失」的静默失测形态。文案是用户可读面，title 是悬停解释，
// 两者都断言；显隐判据 = 骨架初始 hidden、收到消息才亮（updateCapabilityBadge 本身
// 无隐藏分支，「无数据」态即初始态，实现与注释措辞已对齐）。
describe('工具权限徽章四分支（block / 未声明 / 显式空 / 白名单）+ 无数据不亮（CAPB-1）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('未收到 capability_badge 时徽章不亮（骨架初始 hidden）', () => {
    mountChatView();
    const badge = document.getElementById('currentCapabilityBadge') as HTMLElement;
    expect(badge.hidden).toBe(true);
    expect(badge.textContent).toBe('');
  });

  it('block → 「纯 LLM」+ 悬停解释，徽章点亮', () => {
    mountChatView();
    dispatch({ type: 'capability_badge', toolMode: 'block', capabilityState: { kind: 'all' } });
    const badge = document.getElementById('currentCapabilityBadge') as HTMLElement;
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe('Pure LLM');
    expect(badge.title).toBe('Pure LLM mode (no tools are exposed)');
  });

  it('allow + 未声明（kind=all）→ 「全部工具」+ 悬停解释，徽章点亮', () => {
    mountChatView();
    dispatch({ type: 'capability_badge', toolMode: 'allow', capabilityState: { kind: 'all' } });
    const badge = document.getElementById('currentCapabilityBadge') as HTMLElement;
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe('All tools');
    expect(badge.title).toBe(
      'All tools are allowed (the role pack declares no capability allowlist)',
    );
  });

  it('allow + 显式空（kind=residentOnly）→ 「仅基础工具」，不得冒充「全部工具」', () => {
    mountChatView();
    dispatch({
      type: 'capability_badge',
      toolMode: 'allow',
      capabilityState: { kind: 'residentOnly' },
    });
    const badge = document.getElementById('currentCapabilityBadge') as HTMLElement;
    expect(badge.hidden).toBe(false);
    // CAP-TRISTATE-1 的原始缺陷：显式空 `[]` 被显示层折叠成「全部工具」——此处钉住反向断言
    expect(badge.textContent).toBe('Basic tools only');
    expect(badge.textContent).not.toBe('All tools');
    expect(badge.title).toContain('web search and code execution');
  });

  it('allow + 白名单（kind=list）→ label 去重后「 · 」连接 + 「允许：」悬停解释', () => {
    mountChatView();
    dispatch({
      type: 'capability_badge',
      toolMode: 'allow',
      capabilityState: {
        kind: 'list',
        capabilities: [
          { capability: 'read_file', label: '文件' },
          { capability: 'write_file', label: '文件' }, // 重复 label：不同工具同标签须去重
          { capability: 'web_search', label: '联网' },
        ],
      },
    });
    const badge = document.getElementById('currentCapabilityBadge') as HTMLElement;
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe('文件 · 联网');
    expect(badge.title).toBe('Allowed: 文件 · 联网');
  });
});

// ═══════════════════════════════════════════════════════════
//骨架 id 三方一致性（UI-CONFIRM-P6 轻量版）
// ═══════════════════════════════════════════════════════════
// 缺陷：测试夹具 chatViewTestEnv.ts 的 HTML 是生产 buildHtml 的**手工镜像**（双源）。
// 夹具漏一个 id 时，若消费侧写的是 `getElementById(x) as T | null` + `if (x)` 守卫
// （polishBtn / currentCapabilityBadge 即此形态），则**测试全绿而该链路恒不执行** ——
// 与E4 同构的静默失测：断言没红，行为根本没被测。
// 本守卫以「消费面 = chatView.ts 全部字面量 getElementById」为轴，一次锁三方：
//①消费 ⊆ 生产骨架 ②消费 ⊆ 夹具骨架 ③夹具 ⊆ 生产（夹具不得凭空多出 id）。
// 代价O(1)、零新模块；不足是纯静态（不校验嵌套结构），嵌套/类名另由各用例守。
describe('骨架 id 三方一致性（UI-CONFIRM-P6 轻量版）', () => {
  /** 抽出一份源码里全部 `id="xxx"` 字面量（仅字母数字，与 getElementById 的 id 风格一致） */
  function idsOf(src: string): Set<string> {
    return new Set(
      Array.from(src.matchAll(/\bid="([A-Za-z][A-Za-z0-9]*)"/g), (m) => m[1] as string),
    );
  }

  /** 抽出 chatView.ts 全部 `getElementById('xxx')` 字面量 —— 消费面的唯一可静态判据 */
  function consumedIds(src: string): Set<string> {
    return new Set(
      Array.from(
        src.matchAll(/getElementById\('([A-Za-z][A-Za-z0-9]*)'\)/g),
        (m) => m[1] as string,
      ),
    );
  }

  /** 集合差：a 中有而 b 中无的项（排序后便于断言失败时直读） */
  function diff(a: Set<string>, b: Set<string>): string[] {
    return Array.from(a)
      .filter((x) => !b.has(x))
      .sort();
  }

  const consumed = consumedIds(
    readFileSync(join(__dirname, '..', 'scripts', 'chatView.ts'), 'utf8'),
  );
  const prod = idsOf(readFileSync(join(__dirname, '..', 'panels', 'chatPanelHtml.ts'), 'utf8'));
  const fixture = idsOf(
    readFileSync(join(__dirname, '..', '__tests__', 'helpers', 'chatViewTestEnv.ts'), 'utf8'),
  );

  it('消费面（chatView getElementById）非空，且逐项落在生产骨架上', () => {
    // 前置：轴心本身不能为空，否则守卫空跑＝假绿
    expect(consumed.size).toBeGreaterThan(20);
    expect(diff(consumed, prod)).toEqual([]);
  });

  it('消费面逐项落在测试夹具骨架上（夹具漏 id ⇒ 该链路静默失测）', () => {
    expect(diff(consumed, fixture)).toEqual([]);
  });

  it('夹具不得凭空多出生产没有的 id（防止两处各写各的、互不校准）', () => {
    expect(diff(fixture, prod)).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════
// 记忆命中明细（HOST-S3-1 / MEM-EVENT-2）
// ═══════════════════════════════════════════════════════════
// 数据通路 = 宿主透明转发内核 memoryRecalled（memory_hits 消息，实时专属）。
// 渲染契约（MEM-EVENT-2 落位收口）：命中明细**收进对应那次 search_memories 调用的工具
// 折叠块**（按 toolCallId 配对；块内按记忆 id 去重，跨调用不合并）；行摘要挂「记忆 N」徽章，
// 保证收起的工具行仍可见「这次调用看过记忆」。无配对键（老内核）/ 目标行未就绪 → 降级为
// 轮次级聚合行「本轮参考了 N 条记忆」（信息不丢，位置退回旧行为）；hits 缺失 = 4.0.x 内核
// → 单点降级条数提示。收场全量重建后明细必须仍在（不带伤）。
// 变异锁：删配对 → ① 红；删块内去重 / 跨调用合并 → ② 红；删收场回填 → ⑤ 红；
// 删「行未就绪转兜底」→ ④ 红；删降级条数提示 → ③ 红。
describe('记忆命中明细（HOST-S3-1 · MEM-EVENT-2 落位）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 分发一条 memory_hits 消息（hits 传 undefined = 模拟 4.0.x 内核不发明细） */
  function dispatchHits(
    hits: { id: string; name: string; source: string; contentPreview?: string }[] | undefined,
    count?: number,
    toolCallId?: string,
  ): void {
    dispatch({
      type: 'memory_hits',
      count: count ?? hits?.length ?? 0,
      query: '测试',
      hits,
      toolCallId,
    });
  }

  /** 建一轮（meta + 正文块）：工具行挂载的前提，也是「命中先于工具行到达」的构造基础 */
  function beginRoundWithBody(): void {
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: 'T1', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '回答中' });
  }

  /** 追加一次 search_memories 工具调用行（= 命中明细的配对目标） */
  function beginToolCall(toolCallId = 't1', seq = 2): void {
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq,
        ts: `T${seq}`,
        payload: { toolCallId, name: 'search_memories', args: '{"query":"x"}' },
      },
    });
  }

  /** 一轮 + 一次 search_memories 调用（主路径用例的通用起点） */
  function beginMemoryCall(toolCallId = 't1', seq = 2): void {
    beginRoundWithBody();
    beginToolCall(toolCallId, seq);
  }

  /** 取工具行（配对断言锚点） */
  function toolRow(toolCallId: string): HTMLElement | null {
    return document.querySelector<HTMLElement>(
      `.round-block__tool[data-tool-call-id="${toolCallId}"]`,
    );
  }

  it('命中到达 → 明细收进对应 search_memories 工具折叠块（配对 + 徽章 + 明细项）', () => {
    mountChatView();
    beginMemoryCall('t1');
    dispatchHits(
      [
        { id: 'm1', name: '设计约束', source: 'note' },
        { id: 'm2', name: '上轮方案', source: 'round-summary' },
      ],
      undefined,
      't1',
    );
    const row = toolRow('t1');
    expect(row).not.toBeNull();
    const box = row!.querySelector<HTMLElement>('.round-block__memory-hits');
    expect(box).not.toBeNull();
    // 归属：明细在工具行**内部**（随行收起，不再沉在底部遮挡运行时状态）
    expect(row!.contains(box)).toBe(true);
    // 收起态可见信号 = 摘要徽章（没有它，明细藏进折叠体 = 信息静默消失）
    expect(row!.querySelector('.round-block__memory-badge')?.textContent).toBe('Memory ×2');
    expect(box!.querySelector('.memory-hits__label')?.textContent).toBe('Memory hits: 2');
    const items = box!.querySelectorAll('.memory-hits__item');
    expect(items).toHaveLength(2);
    // 反馈寻址键与来源徽章（S3-3 通道靠它定位）
    expect(items[0]!.getAttribute('data-memory-id')).toBe('m1');
    expect(items[0]!.textContent).toContain('设计约束');
    expect(items[0]!.querySelector('.memory-hits__source')?.textContent).toBe('note');
    expect(items[1]!.getAttribute('data-memory-id')).toBe('m2');
    // 旧落位（正文上方轮次行）不再出现——同一批命中不得两处同现
    expect(document.querySelector('.memory-hits')).toBeNull();
  });

  it('实时命中带 contentPreview → 主行显示正文预览（MEM-UI-1：正文主位，name 退到 title）', () => {
    mountChatView();
    beginMemoryCall('t1');
    dispatchHits(
      [
        {
          id: 'm1',
          name: '轮次摘要 2026-10-19-x round-123',
          source: 'round-summary',
          contentPreview: '结局已拍板为分支C，分支A废弃。',
        },
        { id: 'm2', name: '无预览记忆', source: 'note' },
      ],
      undefined,
      't1',
    );
    const items = toolRow('t1')!.querySelectorAll('.memory-hits__item');
    // 主行 = 正文（黑话 name 不再上屏）；解析点必须透传 contentPreview（漏传 = 恒回退 name）
    expect(items[0]!.querySelector('.memory-hits__name')?.textContent).toBe(
      '结局已拍板为分支C，分支A废弃。',
    );
    expect(items[0]!.querySelector('.memory-hits__name')?.getAttribute('title')).toBe(
      '轮次摘要 2026-10-19-x round-123',
    );
    // 无 contentPreview 的条目（老内核/老证据）回退 name（跨 dist 容错链）
    expect(items[1]!.querySelector('.memory-hits__name')?.textContent).toBe('无预览记忆');
  });

  it('配对边界：同一次调用重复命中 → 块内去重；不同调用 → 各自成块不合并', () => {
    mountChatView();
    beginMemoryCall('t1');
    beginToolCall('t2', 4); // 本轮第二次 search_memories 调用 → 独立工具行
    dispatchHits([{ id: 'm1', name: 'A', source: 'note' }], undefined, 't1');
    // 同一调用再来一批：m1 重复 + m2 新增 → 块内去重后 2 条
    dispatchHits(
      [
        { id: 'm1', name: 'A', source: 'note' },
        { id: 'm2', name: 'B', source: 'round-summary' },
      ],
      undefined,
      't1',
    );
    dispatchHits([{ id: 'm1', name: 'A', source: 'note' }], undefined, 't2');
    const box1 = toolRow('t1')!.querySelector<HTMLElement>('.round-block__memory-hits')!;
    expect(box1.querySelector('.memory-hits__label')?.textContent).toBe('Memory hits: 2');
    expect(box1.querySelectorAll('.memory-hits__item')).toHaveLength(2);
    // 跨调用不去重：同一条 m1 在两次调用里各出现一次（各自的事实，不互相吞并）
    const box2 = toolRow('t2')!.querySelector<HTMLElement>('.round-block__memory-hits')!;
    expect(box2.querySelector('.memory-hits__label')?.textContent).toBe('Memory hits: 1');
    expect(box2.querySelectorAll('.memory-hits__item')).toHaveLength(1);
    // 幂等重建：反复更新不产生重复块 / 重复徽章
    expect(toolRow('t1')!.querySelectorAll('.round-block__memory-hits')).toHaveLength(1);
    expect(toolRow('t1')!.querySelectorAll('.round-block__memory-badge')).toHaveLength(1);
  });

  it('hits 缺失（4.0.x 内核）→ 单点降级条数提示，不渲染任何明细', () => {
    mountChatView();
    beginMemoryCall('t1');
    dispatchHits(undefined, 3, 't1');
    expect(document.querySelector('.round-block__memory-hits')).toBeNull();
    expect(document.querySelector('.memory-hits')).toBeNull();
    // 降级 = notice 同款形态（activity 条提示），对齐 0.1.0 行为
    const bar = document.querySelector('.activity-bar') as HTMLElement;
    expect(bar.textContent).toContain('LLM memory lookup matched 3 hits');
  });

  it('降级路径①：无 toolCallId（老内核 / 直调）→ 轮次级聚合行，不做猜测式配对', () => {
    mountChatView();
    beginMemoryCall('t1');
    dispatchHits([
      { id: 'm1', name: 'A', source: 'note' },
      { id: 'm2', name: 'B', source: 'round-summary' },
    ]);
    const row = document.querySelector('.memory-hits') as HTMLElement;
    expect(row).not.toBeNull();
    // 落位 = 正文上方（旧行为不变）
    const body = document.querySelector('.msg.assistant .msg-body')!;
    expect(body.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(row.querySelector('.memory-hits__label')?.textContent).toBe(
      'Referenced 2 memories this round',
    );
    expect(row.querySelectorAll('.memory-hits__item')).toHaveLength(2);
    // 即便此刻已经有工具行，也不往行里挂（无配对键 = 无归属依据）
    expect(document.querySelector('.round-block__memory-hits')).toBeNull();
  });

  it('降级路径②：有 toolCallId 但目标行未进 DOM → 转兜底行，收场后不重复挂回', () => {
    mountChatView();
    beginRoundWithBody(); // 只有正文块，工具行还没到（时序竞态）
    dispatchHits([{ id: 'm1', name: 'A', source: 'note' }], undefined, 't1');
    expect(document.querySelector('.memory-hits__label')?.textContent).toBe(
      'Referenced 1 memories this round',
    );
    // 行的缺失属时序，不改变归属决策：该 callId 在实时模型里**置空认领**（不删键）→
    // 收场重建的 `live ?? evidence` 取到空表而非证据副本，故不会再往工具行里挂一遍。
    beginToolCall('t1', 3);
    dispatch({
      type: 'done',
      // 证据副本照实带上（内核会为同一次命中落盘）——双写防线正是在「live 置空 vs evidence 有货」时生效
      evidence: [
        {
          type: 'memory_hits',
          ts: 't9',
          meetingRound: false,
          payload: {
            toolCallId: 't1',
            query: 'x',
            count: 1,
            hits: [{ id: 'm1', name: 'A', source: 'note' }],
          },
        },
      ],
    });
    expect(document.querySelector('.round-block__memory-hits')).toBeNull();
    expect(document.querySelectorAll('[data-memory-id="m1"]')).toHaveLength(1);
  });

  it('收场全量重建 → 明细按 toolCallId 回填进重建后的工具行（收场不丢明细）', () => {
    mountChatView();
    beginMemoryCall('t1');
    dispatchHits(
      [
        { id: 'm1', name: '设计约束', source: 'note' },
        { id: 'm2', name: '上轮方案', source: 'round-summary' },
      ],
      undefined,
      't1',
    );
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_result',
        seq: 3,
        ts: 'T3',
        payload: { toolCallId: 't1', name: 'search_memories', ok: true, summary: '找到 2 条' },
      },
    });
    dispatch({ type: 'done' }); // finalizeRound → 工具行全量重建（运行时 DOM 被整体丢弃）
    const box = document.querySelector('.round-block__memory-hits') as HTMLElement;
    expect(box).not.toBeNull();
    expect(box.querySelectorAll('.memory-hits__item')).toHaveLength(2);
    expect(box.querySelector('.memory-hits__label')?.textContent).toBe('Memory hits: 2');
    expect(document.querySelector('.round-block__memory-badge')?.textContent).toBe('Memory ×2');
  });

  it('新轮 meta → 模型重置：旧轮明细随旧轮 DOM 固定，新轮不继承旧计数', () => {
    mountChatView();
    beginMemoryCall('t1');
    dispatchHits([{ id: 'm1', name: 'A', source: 'note' }], undefined, 't1');
    const firstBox = document.querySelector('.round-block__memory-hits') as HTMLElement;
    // 真新轮（meta 无暂停锚/续跑期待）→ byCall 清空
    beginMemoryCall('t2', 5);
    dispatchHits([{ id: 'm2', name: 'B', source: 'note' }], undefined, 't2');
    // 旧块：仍是 1 条（不被新轮命中污染）
    expect(firstBox.querySelector('.memory-hits__label')?.textContent).toBe('Memory hits: 1');
    expect(firstBox.querySelectorAll('.memory-hits__item')).toHaveLength(1);
    // 新块：只含新轮命中
    const boxes = document.querySelectorAll('.round-block__memory-hits');
    expect(boxes).toHaveLength(2);
    expect(boxes[1]!.querySelectorAll('.memory-hits__item')).toHaveLength(1);
    expect(boxes[1]!.querySelector('[data-memory-id]')?.getAttribute('data-memory-id')).toBe('m2');
  });
});

// ═══════════════════════════════════════════════════════════
// 记忆反馈通道（HOST-S3-3）：命中行 ✕ → memory_delete（宿主模态确认后软删，回收站可恢复）
// → memory_deleted 应答驱动摘除。摘除契约 = 全局按 data-memory-id 摘（含已归档轮的行——
// 反馈常发生在回看时，只摘当前轮会漏）+ 当前轮聚合同步 + 聚合空则整行摘除。
describe('记忆反馈通道（HOST-S3-3）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('命中行 ✕ 点击 → 发 memory_delete（含 data-memory-id 寻址），title 写明回收站可恢复', () => {
    const { postMessage } = mountChatView();
    dispatch({ type: 'chunk', content: '回答中' });
    dispatch({
      type: 'memory_hits',
      count: 1,
      query: '测试',
      hits: [{ id: 'm1', name: '设计约束', source: 'note' }],
    });
    const btn = document.querySelector('.memory-hits__remove') as HTMLButtonElement;
    expect(btn).not.toBeNull();
    // 文案已迁 l10n：无语言包时 l10n.t 返回英文源键，断言锁「回收站可恢复」这一语义
    expect(btn.title).toContain('recycle bin');
    btn.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'memory_delete', id: 'm1' });
  });

  it('memory_deleted ok:true → 该 id 全局摘除（含旧轮行），当前轮聚合同步，info 提示', () => {
    mountChatView();
    // 旧轮命中行（随后轮归档固定于 DOM）
    dispatch({ type: 'chunk', content: '第一轮' });
    dispatch({
      type: 'memory_hits',
      count: 1,
      query: '测试',
      hits: [{ id: 'm1', name: 'A', source: 'note' }],
    });
    const oldRowItem = document.querySelector('.memory-hits__item') as HTMLElement;
    expect(oldRowItem.getAttribute('data-memory-id')).toBe('m1');
    // 新轮：m1 + m2 再命中
    dispatch({
      type: 'process_event',
      event: { type: 'meta', seq: 1, ts: 'T1', payload: { role: 'AI', llm: 'm' } },
    });
    dispatch({ type: 'chunk', content: '第二轮' });
    dispatch({
      type: 'memory_hits',
      count: 2,
      query: '测试',
      hits: [
        { id: 'm1', name: 'A', source: 'note' },
        { id: 'm2', name: 'B', source: 'round-summary' },
      ],
    });
    // 反馈 m1 无用 → 两轮 DOM 中的 m1 全摘 + 当前轮聚合同步（剩 1 条）
    dispatch({ type: 'memory_deleted', ok: true, id: 'm1' });
    expect(document.querySelectorAll('[data-memory-id="m1"]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-memory-id="m2"]')).toHaveLength(1);
    const bar = document.querySelector('.activity-bar') as HTMLElement;
    expect(bar.textContent).toContain('Marked as "not useful"');
  });

  it('memory_deleted ok:false → error 提示，命中行不动', () => {
    mountChatView();
    dispatch({ type: 'chunk', content: '回答中' });
    dispatch({
      type: 'memory_hits',
      count: 1,
      query: '测试',
      hits: [{ id: 'm1', name: 'A', source: 'note' }],
    });
    dispatch({ type: 'memory_deleted', ok: false, id: 'm1', message: '内核拒绝删除' });
    const bar = document.querySelector('.activity-bar') as HTMLElement;
    expect(bar.textContent).toContain('Feedback failed');
    expect(bar.textContent).toContain('内核拒绝删除');
    // 删除失败行不摘（记忆仍在库中，行如实保留）
    expect(document.querySelectorAll('.memory-hits__item')).toHaveLength(1);
  });

  it('memory_deleted ok:true（配对落位）→ 工具行内明细同步摘除 + 徽章计数更新，清空后块整体消失', () => {
    mountChatView();
    // 一次 search_memories 调用命中 2 条 → 明细收在工具行内（MEM-EVENT-2 主落位）
    dispatch({ type: 'chunk', content: '回答中' });
    dispatch({
      type: 'process_event',
      event: {
        type: 'tool_start',
        seq: 2,
        ts: 'T2',
        payload: { toolCallId: 't1', name: 'search_memories', args: '{"query":"x"}' },
      },
    });
    dispatch({
      type: 'memory_hits',
      count: 2,
      query: '测试',
      hits: [
        { id: 'm1', name: 'A', source: 'note' },
        { id: 'm2', name: 'B', source: 'round-summary' },
      ],
      toolCallId: 't1',
    });
    expect(document.querySelector('.round-block__memory-badge')?.textContent).toBe('Memory ×2');

    dispatch({ type: 'memory_deleted', ok: true, id: 'm1' });
    // 模型同步 → 块与徽章按剩余条数重建（不清模型会被收场重建「复活」）
    expect(document.querySelectorAll('[data-memory-id="m1"]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-memory-id="m2"]')).toHaveLength(1);
    expect(document.querySelector('.round-block__memory-badge')?.textContent).toBe('Memory ×1');
    expect(document.querySelector('.memory-hits__label')?.textContent).toBe('Memory hits: 1');

    // 删到空 → 块与徽章一并摘除（不留空壳标题行）
    dispatch({ type: 'memory_deleted', ok: true, id: 'm2' });
    expect(document.querySelector('.round-block__memory-hits')).toBeNull();
    expect(document.querySelector('.round-block__memory-badge')).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════
// 记忆命中明细重放（MEM-EVENT-3）：memoryRecalled 是实时专属事件，重放无数据源 →
// 明细整块消失，只剩 tool_result.summary 的 100 字截断副本（真机「重新渲染后无法完成查看」）。
// 修法 = 内核同一次发射同时落 Round.evidence 的 memory_hits 变体，重放据此重建。
// 变异锁：删 buildMemoryHitsEvidenceResolver → ①③ 红；删摘要抑制 → ② 红。
describe('记忆命中明细重放（MEM-EVENT-3 · evidence 轨重建）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** search_memories 工具行事件（args + 100 字截断 summary，与内核 loop 同形） */
  function memEvents(toolCallId: string, summary: string, seq = 2): unknown[] {
    return [
      {
        type: 'tool_start',
        seq,
        ts: `t${seq}`,
        payload: { toolCallId, name: 'search_memories', args: '{"query":"项目 小说 创作"}' },
      },
      {
        type: 'tool_result',
        seq: seq + 1,
        ts: `t${seq + 1}`,
        payload: { toolCallId, name: 'search_memories', ok: true, summary },
      },
    ];
  }

  const TRUNCATED =
    '搜索 "项目 小说 创作" 找到 8 条（match 模式）：\n1. [round-summary:轮次摘要 2026-09-30-smunbdxhj round-1790724953745] (a';

  it('重放带 memory_hits 证据 → 工具行重建明细块 + 徽章，截断摘要不再出现', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-mem',
        user: { content: '用记忆回答', ts: 't1' },
        assistantMessage: { content: '好的', ts: 't9' },
        processEvents: memEvents('c1', TRUNCATED),
        evidence: [
          {
            type: 'memory_hits',
            ts: 't3',
            meetingRound: false,
            payload: {
              toolCallId: 'c1',
              query: '项目 小说 创作',
              count: 2,
              hits: [
                { id: 'content:a', name: '写作偏好', source: 'preference' },
                { id: 'round-summary:b', name: '轮次摘要', source: 'round-summary' },
              ],
            },
          },
        ],
      }),
    );
    const row = document.querySelector<HTMLElement>('.round-block__tool[data-tool-call-id="c1"]');
    expect(row).not.toBeNull();
    const box = row!.querySelector<HTMLElement>('.round-block__memory-hits');
    expect(box).not.toBeNull();
    expect(box!.querySelector('.memory-hits__label')?.textContent).toBe('Memory hits: 2');
    expect(box!.querySelectorAll('.memory-hits__item')).toHaveLength(2);
    expect(row!.querySelector('.round-block__memory-badge')?.textContent).toBe('Memory ×2');
    // 100 字截断副本与结构化明细同源 → 有块即不出摘要（否则用户看到半句 `(a`）
    expect(row!.querySelector('.round-block__tool-summary')).toBeNull();
    // 重放行同样可反馈（data-memory-id 是寻址键，与实时行同构）
    expect(box!.querySelector('[data-memory-id]')?.getAttribute('data-memory-id')).toBe(
      'content:a',
    );
  });

  it('重放无 memory_hits 证据（旧轮次 / 老内核）→ 不出明细块，保留原摘要（诚实降级）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-old',
        user: { content: '旧轮', ts: 't1' },
        assistantMessage: { content: '好', ts: 't9' },
        processEvents: memEvents('c1', TRUNCATED),
      }),
    );
    const row = document.querySelector<HTMLElement>('.round-block__tool[data-tool-call-id="c1"]');
    expect(row).not.toBeNull();
    expect(row!.querySelector('.round-block__memory-hits')).toBeNull();
    expect(row!.querySelector('.round-block__memory-badge')).toBeNull();
    // 无结构化源时摘要仍是唯一结果面——不得一并抹掉
    expect(row!.querySelector('.round-block__tool-summary')?.textContent).toContain('找到 8 条');
  });

  it('证据缺 toolCallId（不可达形态：hits 与 toolCallId 同批引入）→ 跳过，不猜配对', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-nokey',
        user: { content: '无键', ts: 't1' },
        assistantMessage: { content: '好', ts: 't9' },
        processEvents: memEvents('c1', TRUNCATED),
        evidence: [
          {
            type: 'memory_hits',
            ts: 't3',
            meetingRound: false,
            payload: {
              query: '项目 小说 创作',
              count: 1,
              hits: [{ id: 'content:a', name: '写作偏好', source: 'preference' }],
            },
          },
        ],
      }),
    );
    const row = document.querySelector<HTMLElement>('.round-block__tool[data-tool-call-id="c1"]');
    // 不按「本轮只有一个 search_memories 行」之类启发式硬配（那是第二套判据）
    expect(row!.querySelector('.round-block__memory-hits')).toBeNull();
  });

  it('同一 toolCallId 的多条证据按到达序合并，同 id 以首次为准（与实时侧去重同口径）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-merge',
        user: { content: '两次', ts: 't1' },
        assistantMessage: { content: '好', ts: 't9' },
        processEvents: memEvents('c1', TRUNCATED),
        evidence: [
          {
            type: 'memory_hits',
            ts: 't3',
            meetingRound: false,
            payload: {
              toolCallId: 'c1',
              query: 'q',
              count: 1,
              hits: [{ id: 'm1', name: '首次名', source: 'note' }],
            },
          },
          {
            type: 'memory_hits',
            ts: 't4',
            meetingRound: false,
            payload: {
              toolCallId: 'c1',
              query: 'q',
              count: 2,
              hits: [
                { id: 'm1', name: '二次名', source: 'note' },
                { id: 'm2', name: 'B', source: 'round-summary' },
              ],
            },
          },
        ],
      }),
    );
    const box = document.querySelector<HTMLElement>('.round-block__memory-hits');
    expect(box).not.toBeNull();
    // 两批合并去重后 2 条；m1 保留首次的名字
    expect(box!.querySelector('.memory-hits__label')?.textContent).toBe('Memory hits: 2');
    const items = box!.querySelectorAll('.memory-hits__item');
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain('首次名');
  });

  it('中断轮重放同样带证据重建（与 done 轮同一缺口，一并补齐）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-int',
        status: 'interrupted',
        user: { content: '被打断', ts: 't1' },
        processEvents: memEvents('c1', TRUNCATED),
        evidence: [
          {
            type: 'memory_hits',
            ts: 't3',
            meetingRound: false,
            payload: {
              toolCallId: 'c1',
              query: 'q',
              count: 1,
              hits: [{ id: 'm1', name: 'A', source: 'note' }],
            },
          },
        ],
      }),
    );
    const box = document.querySelector<HTMLElement>('.round-block__memory-hits');
    expect(box).not.toBeNull();
    expect(box!.querySelectorAll('.memory-hits__item')).toHaveLength(1);
  });
});

describe('web_search 裁决证据（evidence 随 RoundView / 收场消息透传：重放与运行时均渲染）', () => {
  /** web_search 工具行（tool_start + 按 toolCallId 配对的 tool_result）工厂 */
  function wsEvents(toolCallId: string, query: string, summary: string, seq: number): unknown[] {
    return [
      {
        type: 'tool_start',
        seq,
        ts: `t${seq}`,
        payload: { toolCallId, name: 'web_search', args: JSON.stringify({ query }) },
      },
      {
        type: 'tool_result',
        seq: seq + 1,
        ts: `t${seq + 1}`,
        payload: { toolCallId, name: 'web_search', ok: true, summary },
      },
    ];
  }

  it('web_search 工具行展开体内渲染归因三件套（端点/条数/命中标题），纯文本无链接', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-ev',
        user: { content: '帮我查一下', ts: 't1' },
        assistantMessage: { content: '查到了', ts: 't9' },
        processEvents: wsEvents('w1', 'A', '（搜索来源：DuckDuckGo）\n\n1. 结果A', 2),
        evidence: [
          {
            type: 'web_search_result',
            ts: 't3',
            meetingRound: false,
            // 主配路径：证据带 toolCallId（= tool_start.payload.toolCallId），唯一配对
            payload: {
              toolCallId: 'w1',
              query: 'A',
              endpoint: 'DuckDuckGo',
              count: 2,
              titles: ['结果A', '结果B'],
            },
          },
        ],
      }),
    );
    const row = document.querySelector<HTMLElement>('.round-block__tool[data-tool-call-id="w1"]');
    expect(row).not.toBeNull();
    const ev = row!.querySelector<HTMLElement>('.round-block__search-evidence');
    expect(ev).not.toBeNull();
    expect(ev!.textContent).toContain('Search source: DuckDuckGo');
    expect(ev!.textContent).toContain('Results: 2');
    expect(ev!.textContent).toContain('· 结果A');
    expect(ev!.textContent).toContain('· 结果B');
    // 纯文本证据面：不得产生可点链接（内核证据无 URL 可锚）
    expect(ev!.querySelector('a')).toBeNull();
  });

  it('零结果搜索（count=0）照渲染条数行——「没搜到」同为归因现场', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-zero',
        user: { content: '查个冷门词', ts: 't1' },
        assistantMessage: { content: '没搜到', ts: 't9' },
        processEvents: wsEvents('w1', '冷门词', '（未找到与 "冷门词" 相关的搜索结果）', 2),
        evidence: [
          {
            type: 'web_search_result',
            ts: 't3',
            meetingRound: false,
            payload: { query: '冷门词', count: 0, titles: [] },
          },
        ],
      }),
    );
    const ev = document.querySelector<HTMLElement>('.round-block__search-evidence');
    expect(ev).not.toBeNull();
    expect(ev!.textContent).toContain('Results: 0');
    // 无 endpoint（提供方未打标）→ 不渲染来源行
    expect(ev!.textContent).not.toContain('Search source:');
  });

  it('无 evidence 或缺省（实时/无证据轮）不渲染证据块', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-noev',
        user: { content: '普通轮', ts: 't1' },
        assistantMessage: { content: '答复', ts: 't9' },
        processEvents: wsEvents('w1', 'A', '结果摘要', 2),
      }),
    );
    expect(document.querySelector('.round-block__search-evidence')).toBeNull();
  });

  it('非 web_search 行即使本轮有证据也不挂证据块（证据只对应搜索行）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-other',
        user: { content: '读文件', ts: 't1' },
        assistantMessage: { content: '读完了', ts: 't9' },
        processEvents: [
          {
            type: 'tool_start',
            seq: 2,
            ts: 't2',
            payload: {
              toolCallId: 'r1',
              name: 'read_file',
              args: JSON.stringify({ path: 'a.ts' }),
            },
          },
          {
            type: 'tool_result',
            seq: 3,
            ts: 't3',
            payload: { toolCallId: 'r1', name: 'read_file', ok: true, summary: 'ok' },
          },
        ],
        evidence: [
          {
            type: 'web_search_result',
            ts: 't2',
            meetingRound: false,
            payload: { query: 'A', count: 1, titles: ['T'] },
          },
        ],
      }),
    );
    expect(document.querySelector('.round-block__search-evidence')).toBeNull();
  });

  it('失败证据（degraded）不渲染条数行：失败不得被读成「搜到 0 条」（K4-OBS-1 ② 载体拍板）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-degraded',
        user: { content: '搜索失败', ts: 't1' },
        assistantMessage: { content: '搜索未完成', ts: 't9' },
        processEvents: wsEvents('w1', 'A', '（网络搜索暂不可用）', 2),
        evidence: [
          {
            type: 'web_search_result',
            ts: 't2',
            meetingRound: false,
            // 内核失败形态：降级记录不进 count/titles，另置 degraded（count=0 单看会被读成真零命中）
            payload: { toolCallId: 'w1', query: 'A', count: 0, titles: [], degraded: true },
          },
        ],
      }),
    );
    const block = document
      .querySelector<HTMLElement>('.round-block__tool[data-tool-call-id="w1"]')
      ?.querySelector<HTMLElement>('.round-block__search-evidence');
    expect(block).not.toBeNull();
    expect(block!.textContent).toContain('Search failed (no results produced)');
    // 关键断言：失败与「真零命中」在归因里结论相反，不得渲染成同一个条数行
    expect(block!.textContent).not.toContain('Results:');
  });

  it('真零命中证据照渲染条数行（无 degraded = 没搜到，与失败不同形）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-zero',
        user: { content: '冷门查询', ts: 't1' },
        assistantMessage: { content: '没搜到', ts: 't9' },
        processEvents: wsEvents('w1', 'A', '（未找到）', 2),
        evidence: [
          {
            type: 'web_search_result',
            ts: 't2',
            meetingRound: false,
            payload: { toolCallId: 'w1', query: 'A', count: 0, titles: [] },
          },
        ],
      }),
    );
    const block = document
      .querySelector<HTMLElement>('.round-block__tool[data-tool-call-id="w1"]')
      ?.querySelector<HTMLElement>('.round-block__search-evidence');
    expect(block).not.toBeNull();
    expect(block!.textContent).toContain('Results: 0');
    expect(block!.textContent).not.toContain('Search failed');
  });

  it('旧轮（证据无 toolCallId）回退 query 游标：同一 query 多次搜索按行序一一配对（不后者覆盖前者）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-dup',
        user: { content: '同词两次', ts: 't1' },
        assistantMessage: { content: '两次都查了', ts: 't9' },
        processEvents: [...wsEvents('w1', 'A', '第一次', 2), ...wsEvents('w2', 'A', '第二次', 4)],
        evidence: [
          {
            type: 'web_search_result',
            ts: 't3',
            meetingRound: false,
            payload: { query: 'A', endpoint: 'E1', count: 1, titles: ['一'] },
          },
          {
            type: 'web_search_result',
            ts: 't5',
            meetingRound: false,
            payload: { query: 'A', endpoint: 'E2', count: 2, titles: ['二'] },
          },
        ],
      }),
    );
    const first = document
      .querySelector<HTMLElement>('.round-block__tool[data-tool-call-id="w1"]')
      ?.querySelector<HTMLElement>('.round-block__search-evidence');
    const second = document
      .querySelector<HTMLElement>('.round-block__tool[data-tool-call-id="w2"]')
      ?.querySelector<HTMLElement>('.round-block__search-evidence');
    expect(first?.textContent).toContain('Search source: E1');
    expect(first?.textContent).toContain('Results: 1');
    expect(second?.textContent).toContain('Search source: E2');
    expect(second?.textContent).toContain('Results: 2');
  });

  it('主配（toolCallId）：同 query 下被护栏硬拦的搜索行不张冠李戴到另一次成功的证据', () => {
    // 缺陷形态（旧 query 启发式的已知边界）：同一 query 搜两次，前一行被硬拦（不产证据），
    // 旧逻辑按行序把后一行的证据顺延配对到被拦行 → 张冠李戴。带 toolCallId 后应各归其位。
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'round-blocked',
        user: { content: '同词两次，一次被拦', ts: 't1' },
        assistantMessage: { content: '第二次查了', ts: 't9' },
        processEvents: [
          ...wsEvents('w1', 'A', '被拦（未执行）', 2),
          ...wsEvents('w2', 'A', '第二次', 4),
        ],
        evidence: [
          {
            type: 'web_search_result',
            ts: 't5',
            meetingRound: false,
            // 仅 w2 有证据（w1 被拦未执行）；带 toolCallId 直配回 w2，不得落到 w1
            payload: { toolCallId: 'w2', query: 'A', endpoint: 'E2', count: 2, titles: ['二'] },
          },
        ],
      }),
    );
    const blockedRow = document
      .querySelector<HTMLElement>('.round-block__tool[data-tool-call-id="w1"]')
      ?.querySelector<HTMLElement>('.round-block__search-evidence');
    const okRow = document
      .querySelector<HTMLElement>('.round-block__tool[data-tool-call-id="w2"]')
      ?.querySelector<HTMLElement>('.round-block__search-evidence');
    // w1 被拦不产证据 → 不挂证据块（旧启发式会在此误挂 w2 的证据）
    expect(blockedRow).toBeNull();
    // w2 的证据唯一配对回 w2
    expect(okRow).not.toBeNull();
    expect(okRow!.textContent).toContain('Search source: E2');
    expect(okRow!.textContent).toContain('Results: 2');
  });

  /** 运行时开新轮：meta 建 round-block → chunk 建本轮 assistant 容器（finalize 重建的宿主） */
  function beginRuntimeRound(): void {
    dispatch({
      type: 'process_event',
      event: {
        type: 'meta',
        seq: 1,
        ts: '',
        payload: { role: '文档设计师', llm: 'deepseek-chat' },
      },
    });
    dispatch({ type: 'chunk', content: '正文' });
  }

  it('运行时路径：收场 done 带 evidence → finalizeRound 重建补渲证据块（轮末即时可见）', () => {
    mountChatView();
    beginRuntimeRound();
    for (const e of wsEvents('w1', 'A', '（搜索来源：DuckDuckGo）', 2)) {
      dispatch({ type: 'process_event', event: e });
    }
    // 收场前（pending 轮）：证据轨随收场消息才下发 → 此时不应有证据块
    expect(document.querySelector('.round-block__search-evidence')).toBeNull();
    dispatch({
      type: 'done',
      roundId: 'round-rt-done',
      evidence: [
        {
          type: 'web_search_result',
          ts: 't3',
          meetingRound: false,
          payload: { query: 'A', endpoint: 'DuckDuckGo', count: 1, titles: ['结果A'] },
        },
      ],
    });
    const ev = document.querySelector<HTMLElement>('.round-block__search-evidence');
    expect(ev).not.toBeNull();
    expect(ev!.textContent).toContain('Search source: DuckDuckGo');
    expect(ev!.textContent).toContain('Results: 1');
    expect(ev!.textContent).toContain('· 结果A');
  });

  it('运行时路径：收场 done 无 evidence → 不渲染证据块（无证据轮零冗余）', () => {
    mountChatView();
    beginRuntimeRound();
    for (const e of wsEvents('w1', 'A', '结果摘要', 2)) {
      dispatch({ type: 'process_event', event: e });
    }
    dispatch({ type: 'done', roundId: 'round-rt-noev' });
    expect(document.querySelector('.round-block__search-evidence')).toBeNull();
  });

  it('运行时路径：interrupted 带 evidence → 同样补渲证据块（打断轮证据照常可见）', () => {
    mountChatView();
    beginRuntimeRound();
    for (const e of wsEvents('w1', 'A', '（搜索来源：Bing）', 2)) {
      dispatch({ type: 'process_event', event: e });
    }
    dispatch({
      type: 'interrupted',
      roundId: 'round-rt-int',
      evidence: [
        {
          type: 'web_search_result',
          ts: 't3',
          meetingRound: false,
          payload: { query: 'A', endpoint: 'Bing', count: 2, titles: ['甲', '乙'] },
        },
      ],
    });
    const ev = document.querySelector<HTMLElement>('.round-block__search-evidence');
    expect(ev).not.toBeNull();
    expect(ev!.textContent).toContain('Search source: Bing');
    expect(ev!.textContent).toContain('Results: 2');
  });
});

/**
 * 图片缩略图（方案 §5.10 消费面② / D30）——两条通道必须同形
 *
 * 运行时回声（`user` 消息）与重放（`turn_update.replay`）各带同一份附件事实，但落在
 * `append('user', …)` 的**两个调用点**上：漏接任一处即单边掉图（刚发的没缩略图 /
 * 重启后的历史没缩略图），且两边都不会报错。本组用例逐个钉住。
 */
describe('图片缩略图：运行时回声 × 重放两路同形', () => {
  const SHA = 'a1b2c3d4e5f6';
  const IMAGE = {
    sha256: SHA,
    mime: 'image/png',
    width: 800,
    height: 600,
    bytes: 1024,
    name: '截图.png',
  };
  const URIS = { [SHA]: 'memora-resource://shot.png' };

  it('运行时回声：user 消息带 attachments ⇒ 气泡内出缩略图', () => {
    mountChatView();
    dispatch({
      type: 'user',
      text: '看图',
      ts: '2026-10-28T10:00:00.000Z',
      attachments: [IMAGE],
      attachmentUris: URIS,
    });

    const img = document.querySelector<HTMLImageElement>('.msg.user .msg-attachments img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe('memora-resource://shot.png');
    expect(img!.alt).toBe('截图.png');
    expect(img!.loading).toBe('lazy');
  });

  it('重放：RoundView.attachmentUris 走同一渲染（不是第二套 DOM）', () => {
    mountChatView();
    const round: RoundView = {
      id: 'round-img-1',
      status: 'complete',
      createdAt: 't',
      userMessage: {
        id: 'm1',
        role: 'user',
        content: '看图',
        timestamp: 't',
        attachments: [IMAGE],
      },
      attachmentUris: URIS,
    };
    dispatch({ type: 'turn_update', rounds: [round], state: { phase: 'idle' }, replay: true });

    expect(document.querySelectorAll('.msg.user .msg-attachments img')).toHaveLength(1);
  });

  it('重放缺 attachmentUris（视图销毁 / 取不到地址）⇒ 文字态，不造空 src', () => {
    mountChatView();
    const round: RoundView = {
      id: 'round-img-2',
      status: 'complete',
      createdAt: 't',
      userMessage: {
        id: 'm2',
        role: 'user',
        content: '看图',
        timestamp: 't',
        attachments: [IMAGE],
      },
    };
    dispatch({ type: 'turn_update', rounds: [round], state: { phase: 'idle' }, replay: true });

    expect(document.querySelector('img.msg-attachment')).toBeNull();
    expect(document.querySelector('.msg-attachment-failed')?.textContent).toBe(
      `Preview failed to load (${SHA.slice(0, 8)})`,
    );
  });

  it('无附件：不出 .msg-attachments（纯文字消息零变化）', () => {
    mountChatView();
    dispatch({ type: 'user', text: '纯文字' });
    expect(document.querySelector('.msg-attachments')).toBeNull();
  });
});

describe('IMG-10 · 纯图片消息的发送拦截与解释（2026-10-29 拍板：必须有文字）', () => {
  const REF = {
    sha256: 'ffffffffffff',
    mime: 'image/png' as const,
    width: 120,
    height: 80,
    bytes: 879,
    name: '粘贴图片-ffffff',
  };

  function pickImage(): void {
    dispatch({ type: 'image_picked', status: 'ok', name: REF.name, ref: REF, uri: 'mock://x.png' });
  }

  function pressEnter(): HTMLTextAreaElement {
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return input;
  }

  /** 解释文案的载体是活动条（不是消息气泡）：`collectAllBodyText` 只收 `.msg-body`，会永远拿不到 */
  function activityText(): string {
    return document.getElementById('activityBar')?.textContent ?? '';
  }

  it('有图无文字按 Enter ⇒ 不发消息，且给出可见解释（不是静默）', () => {
    const { postMessage } = mountChatView();
    pickImage();
    const input = pressEnter();
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'input' }));
    expect(activityText()).toContain('Image-only messages are not supported yet');
    // 输入行不清空：拦下不等于丢弃
    expect(input.value).toBe('');
  });

  it('反例：无图无文字按 Enter ⇒ 保持静默（空输入是没意图，不该冒提示）', () => {
    const { postMessage } = mountChatView();
    pressEnter();
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'input' }));
    expect(activityText()).not.toContain('Image-only messages are not supported yet');
  });

  it('有图 + 有文字 ⇒ 正常发送（拦截只针对纯图，不许误伤）', () => {
    const { postMessage } = mountChatView();
    pickImage();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '这是什么';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const sent = postMessage.mock.calls.map((c) => c[0]).filter((m) => m?.type === 'input');
    expect(sent).toHaveLength(1);
    expect(sent[0].attachments).toHaveLength(1);
  });
});

describe('IMG-8 · 发送前整轮预检（张数 / 总字节 / token 三维聚合限额）', () => {
  const REF = {
    sha256: 'eeeeeeeeeeee',
    mime: 'image/png' as const,
    width: 120,
    height: 80,
    bytes: 879,
    name: '粘贴图片-eeeeee',
  };

  /** 窗口经 chat_providers 投影下发（SSOT：与占用条同源，webview 不自解析） */
  function setWindow(limitTokens: number): void {
    dispatch({
      type: 'chat_providers',
      providers: [{ name: 'm', displayName: 'M', limitTokens }],
      activeName: 'm',
    });
  }

  function pickWithTokens(tokens: number | undefined, i = 0): void {
    dispatch({
      type: 'image_picked',
      status: 'ok',
      name: `img-${i}.png`,
      ref: { ...REF, sha256: `${REF.sha256}-${i}`, name: `img-${i}.png` },
      ...(tokens !== undefined ? { tokens } : {}),
    });
  }

  function typeAndEnter(): HTMLTextAreaElement {
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '看这些图';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return input;
  }

  function sentInputs(postMessage: { mock: { calls: unknown[][] } }): unknown[] {
    return postMessage.mock.calls
      .map((c) => c[0])
      .filter((m) => (m as { type?: string })?.type === 'input');
  }

  function activityText(): string {
    return document.getElementById('activityBar')?.textContent ?? '';
  }

  it('第 6 张 ⇒ 不发消息，活动条给出张数与上限；输入框与 chip 全保留', () => {
    const { postMessage } = mountChatView();
    setWindow(8000);
    for (let i = 0; i < 6; i++) pickWithTokens(1, i);
    const input = typeAndEnter();
    expect(sentInputs(postMessage)).toHaveLength(0);
    expect(activityText()).toContain('6');
    expect(activityText()).toContain('5');
    // 拒发不背刺：正文与 chip 原样保留（清框发生在预检之后）
    expect(input.value).toBe('看这些图');
    expect(document.querySelectorAll('.image-chip:not(.image-chip--rejected)')).toHaveLength(6);
  });

  it('token 合计超窗口 25% ⇒ 拦下并给数字（窗口来自 chat_providers 投影）', () => {
    const { postMessage } = mountChatView();
    setWindow(8000); // 上限 2000
    pickWithTokens(1500);
    pickWithTokens(1500, 1); // 合计 3000
    typeAndEnter();
    expect(sentInputs(postMessage)).toHaveLength(0);
    expect(activityText()).toContain('token');
  });

  it('三维均不越界 ⇒ 正常发送（限额不许误伤正常用量）', () => {
    const { postMessage } = mountChatView();
    setWindow(8000);
    for (let i = 0; i < 5; i++) pickWithTokens(100, i);
    typeAndEnter();
    const sent = sentInputs(postMessage);
    expect(sent).toHaveLength(1);
    expect((sent[0] as { attachments?: unknown[] }).attachments).toHaveLength(5);
  });

  it('跨版本兼容：候选缺 tokens（旧宿主回执）⇒ token 维整体跳过，小窗口也不误拦', () => {
    const { postMessage } = mountChatView();
    setWindow(100); // 若按「缺省当 0 求和」或假算，此窗口必拦
    pickWithTokens(undefined);
    typeAndEnter();
    expect(sentInputs(postMessage)).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════════════════════
// COPY-2 复审登记伤回归（锚点契约 + 引用快照事务）
// ═══════════════════════════════════════════════════════════
// 两条伤都是「真机验收测不出、原用例形态也测不出」的形态：
//   ① ANCHOR-1：`append` 的 user 分支不写 dataset.ts ⇒ 用户条右键无「删除」；
//   ② QUOTE-TXN-1：引用快照在 sendMessage 首行就被消费 ⇒ 三条早退路径静默丢引用。
// 原 contextMenu.test 用手搓 DOM（user 条手填 data-ts）掩盖了 ①——此处一律走真实渲染链。
describe('COPY-2 锚点契约与引用快照事务（复审回归）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 在真实渲染的 DOM 上派发右键（菜单由 document 级委托创建） */
  function rightClick(target: Element): void {
    target.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
    );
  }

  it('用户消息条带轮身份：右键出「删除」，分叉仍归 assistant（ANCHOR-1）', () => {
    mountChatView();
    dispatchReplay(
      makeRound({
        id: 'r-anchor',
        user: { content: '用户提问', ts: '2026-10-30T01:00:00.000Z' },
        assistantMessage: { content: 'AI 回答', ts: '2026-10-30T01:00:05.000Z' },
      }),
    );
    const userMsg = document.querySelector<HTMLElement>('.msg.user');
    expect(userMsg).not.toBeNull();
    // 锚点契约：user 条与 assistant 段同锚 roundId（删除 = 轮级动作，锚是身份不是 ts）；
    // ts 仍在（时间显示），但不再决定「能不能删」
    expect(userMsg?.dataset.roundId).toBe('r-anchor');
    expect(userMsg?.dataset.ts).toBe('2026-10-30T01:00:00.000Z');

    rightClick(userMsg as HTMLElement);
    expect(document.querySelector('[data-ctxmenu-id="delete-turn"]')).not.toBeNull();
    // 分叉仍只由 assistant 承担（不在 user 条开第二入口，与 hover 分叉按钮同源）
    expect(document.querySelector('[data-ctxmenu-id="fork"]')).toBeNull();
  });

  it('引用快照不被拒发路径消费：chip 仍在，恢复后发送携带引用块（QUOTE-TXN-1）', () => {
    const { postMessage } = mountChatView();
    dispatchReplay(
      makeRound({
        id: 'r-quote',
        user: { content: '问', ts: '2026-10-30T01:00:00.000Z' },
        assistantMessage: { content: '答', ts: '2026-10-30T01:00:05.000Z' },
      }),
    );
    // 有选区才出「引用回复」项（jsdom 默认空选区）
    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => '原文一句',
    } as unknown as Selection);
    rightClick(document.querySelector('.msg.assistant') as HTMLElement);
    (document.querySelector('[data-ctxmenu-id="quote-reply"]') as HTMLElement).click();
    const chipRow = document.getElementById('refChips') as HTMLElement;
    // 断言英文源键（单测无 zh bundle，`l10n.t(键)` 原样返回键本身）
    expect(chipRow.textContent).toContain('Quote: 原文一句');

    // 早退之一：插话满员拒发 —— 引用不得被吞（快照已清而 chip 还在 = 静默丢内容）
    dispatch({
      type: 'turn_update',
      rounds: [],
      state: { phase: 'running' },
      pendingQueue: Array.from({ length: MAX_PENDING_INTERJECTIONS }, (_, i) => `插话${i}`),
    });
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = '正文';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'input', kind: 'send' }),
    );
    expect(chipRow.textContent).toContain('Quote: 原文一句');

    // 恢复可发送相位：引用块置顶；快照消费后 chip 清空
    dispatch({ type: 'turn_update', rounds: [], state: { phase: 'idle' } });
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'input', kind: 'send', text: '> 原文一句\n\n正文' }),
    );
    expect(chipRow.textContent).not.toContain('Quote: ');
  });
});

/**
 * 历史入口角标（E4 批 4）
 *
 * 驱动消息 = `session_activity` 全量快照（宿主唯一数据源）；本层只做投影：
 * 0 ⇒ 隐藏（不得显示「0」），≥1 ⇒ 显示数字。变异靶标：把分支改成 `badgeCount < 0`
 * 或去掉 `hidden` 赋值 ⇒ 用例转红。
 */
describe('历史入口角标（E4 批 4：会话活跃度快照投影）', () => {
  it('无待处理时零显示；有 1 个时显示 1', () => {
    mountChatView();
    const badge = document.getElementById('historyPendingBadge') as HTMLElement;

    dispatch({ type: 'session_activity', runningIds: [], pendingIds: [], badgeCount: 0 });
    expect(badge.hidden).toBe(true);
    // 不得把「0」写进屏上（隐藏元素里留 0 会在某些 CSS 覆盖下重新露出）
    expect(badge.textContent).not.toBe('0');

    dispatch({ type: 'session_activity', runningIds: [], pendingIds: ['s1'], badgeCount: 1 });
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe('1');

    // 回答后回到 0 ⇒ 角标消失（标识不得残留成僵尸）
    dispatch({ type: 'session_activity', runningIds: [], pendingIds: [], badgeCount: 0 });
    expect(badge.hidden).toBe(true);
  });
});

/**
 * 草稿页会话级投影（2026-11-07：角色显示内核兜底包，其余四项归零）
 *
 * 判据：草稿 = 无会话 ⇒ 无 Agent ⇒ 所有**从会话派生**的投影必须清空（能力徽章 / 占用 /
 * 后台任务 / 看板）；**角色徽章例外**——草稿期显示「即将生效」的角色（未选 = 内核 §4.1
 * 兜底契约包），这是用户在草稿页选包后的真实预期，不是残留。
 *
 * 单独钉住「角色不得继承上一会话」：投影里的角色必须是兜底包，**不是**上一会话的
 * 「代码助手」——继承旧值才会让用户误以为草稿在用上一个会话的角色。
 *
 * 驱动序列 = 宿主 `DraftSessionController.project()` 的投递顺序（语义单点在宿主；本用例只按
 * 该序列派发，不另造一份判据）。归零信号复用既有 `session_title.draft === true`，不新增消息类型。
 *
 * 变异靶标（删掉保护必转红）：
 *  · 删掉 chatView 的 `msg.draft === true` 分支 ⇒ 能力徽章 / 占用残留，本用例转红；
 *  · 把 `hideCapabilityBadge` 挪成「无激活角色包就隐藏」的通用分支 ⇒ 「真实会话无激活包」
 *    会把「全部工具」这一真实能力面藏起来（方向同谎报，宿主级用例另钉）。
 */
describe('草稿页 = 角色显示内核兜底包，其余四项会话级投影归零（能力 / 占用 / 后台任务 / 看板）', () => {
  /**
   * 造「上一会话」的五个非空投影
   *
   * 必须先证明基线可见/非空，否则「归零」断言可能只是开局即空（假绿）。
   */
  function seedPreviousSessionProjections(): void {
    // ① 占用：先有 Provider 容量（renderLimit 空态）→ 再叠真实占用（25%）
    dispatch({
      type: 'chat_providers',
      providers: [{ name: 'deepseek', displayName: 'DeepSeek', limitTokens: 100000 }],
      activeName: 'deepseek',
    });
    dispatch({
      type: 'context_occupancy',
      occupancy: {
        totalTokens: 100000,
        rolePackBaseTokens: 10000,
        dynamicSystemTokens: 0,
        dialogueTokens: 15000,
        dialogueCount: 2,
        inputAnchorTokens: 0,
        outputReserveTokens: 0,
        freeTokens: 75000,
      },
    });
    // ② 角色徽章
    dispatch({ type: 'chat_role_pack', rolePack: '代码助手', traits: undefined });
    dispatch({
      type: 'chat_role_packs',
      packs: [{ name: '代码助手', displayName: '代码助手', description: '写代码' }],
      activeName: '代码助手',
    });
    // ③ 能力徽章（allow + 未声明 = 「全部工具」）
    dispatch({
      type: 'capability_badge',
      toolMode: 'allow',
      capabilityState: { kind: 'all' },
    });
    // ④ 后台任务条
    dispatch({
      type: 'background_tasks',
      items: [
        { taskId: 'bg-1', command: 'npm run build', status: 'running', statusLabel: '运行中' },
      ],
    });
    // ⑤ 任务看板（webview 展示门槛 = ≥3 个任务项）
    dispatch({
      type: 'plan_update',
      items: [
        { id: 'p1', description: '读仓库结构', status: 'done', order: 1, planItemLog: [] },
        { id: 'p2', description: '梳理模块边界', status: 'active', order: 2, planItemLog: [] },
        { id: 'p3', description: '给出结论', status: 'pending', order: 3, planItemLog: [] },
      ],
    });
  }

  /** 取上一会话投影的 DOM 观察点（五项，缺一不可） */
  function projections(): {
    roleBadge: HTMLElement;
    capabilityBadge: HTMLElement;
    percent: HTMLElement;
    backgroundBar: HTMLElement | null;
    planBar: HTMLElement;
  } {
    return {
      roleBadge: document.getElementById('currentRoleBadge') as HTMLElement,
      capabilityBadge: document.getElementById('currentCapabilityBadge') as HTMLElement,
      percent: document.getElementById('occPercent') as HTMLElement,
      backgroundBar: document.querySelector<HTMLElement>('.background-tasks-bar'),
      planBar: document.getElementById('planBar') as HTMLElement,
    };
  }

  it('角色 = 内核兜底包（不继承上一会话），能力 / 占用 / 后台任务 / 看板四项归零', () => {
    mountChatView();
    seedPreviousSessionProjections();

    // —— 基线：五项必须非空/可见（否则后面的「归零」是假绿）——
    let el = projections();
    expect(el.roleBadge.hidden).toBe(false);
    expect(el.roleBadge.textContent).toContain('代码助手');
    expect(el.capabilityBadge.hidden).toBe(false);
    expect(el.capabilityBadge.textContent).toBe('All tools');
    expect(el.percent.textContent).toBe('25%');
    expect(el.backgroundBar?.hidden).toBe(false);
    expect(el.planBar.hidden).toBe(false);

    // —— 草稿投影序列（顺序 = DraftSessionController.project）——
    dispatch({ type: 'clear_ok' });
    dispatch({ type: 'session_title', title: '新会话', draft: true });
    // 未选角色 ⇒ 内核 §4.1 兜底包名（宿主不猜默认值）；草稿角色可见，但必须是这一个
    dispatch({ type: 'chat_role_pack', rolePack: BUILTIN_FALLBACK_PACK, traits: undefined });
    dispatch({ type: 'chat_role_packs', packs: [], activeName: '' });
    dispatch({ type: 'background_tasks', items: [] });

    // —— 角色：可见且 = 兜底包（不得继承上一会话的「代码助手」）——
    el = projections();
    expect(el.roleBadge.hidden).toBe(false);
    expect(el.roleBadge.textContent).toContain(BUILTIN_FALLBACK_PACK);
    expect(el.roleBadge.textContent).not.toContain('代码助手');

    // —— 反证：其余四项全部回到空态 ——
    expect(el.capabilityBadge.hidden).toBe(true);
    // 隐藏之外还要清文案：隐藏元素里的旧文案在某些 CSS 覆盖下会露出来（与「不得留 0」同族）
    expect(el.capabilityBadge.textContent).toBe('');
    expect(el.percent.textContent).toBe('0%');
    expect(el.backgroundBar?.hidden).toBe(true);
    expect(el.planBar.hidden).toBe(true);
    // 占用环复位而非被隐藏：草稿页仍有「当前模型容量」可展示，空环才是空态（隐藏会丢容量事实）
    expect((document.getElementById('contextOccupancy') as HTMLElement).hidden).toBe(false);
  });
});

describe('未发送草稿（composer_draft_restore / composer_draft）', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('恢复：只填框、不搬文本回宿主，也不置「在打字」——用户敲第一下才翻转', () => {
    vi.useFakeTimers();
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;

    dispatch({ type: 'composer_draft_restore', sessionId: 'session-a', text: '上次写到一半' });
    expect(input.value).toBe('上次写到一半');
    // 恢复不是用户输入：防抖窗口内也不应把文本回发给宿主（否则会被记成「正在打字」）
    vi.advanceTimersByTime(600);
    const composed = (): { type?: string }[] =>
      postMessage.mock.calls.map((call) => call[0] as { type?: string });
    expect(composed().some((m) => m.type === 'composer_draft')).toBe(false);
    expect(composed().some((m) => m.type === 'composer_state')).toBe(false);

    // 真敲第一下 → 翻转上行（留存的旧草稿不会把落定主动汇报永久压住）
    input.value = '上次写到一半，再补一句';
    input.dispatchEvent(new Event('input'));
    expect(postMessage).toHaveBeenCalledWith({ type: 'composer_state', hasText: true });
  });

  it('输入改动防抖上报 composer_draft（文本搬运与翻转是两条通道）', () => {
    vi.useFakeTimers();
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    // 归属由宿主下发的 restore 决定，webview 只原样回传（不做第二真相源）
    dispatch({ type: 'composer_draft_restore', sessionId: 'session-a', text: '' });

    input.value = 'a';
    input.dispatchEvent(new Event('input'));
    input.value = 'abcd';
    input.dispatchEvent(new Event('input'));
    vi.advanceTimersByTime(300);

    const drafts = postMessage.mock.calls
      .map((call) => call[0] as { type?: string; text?: string; sessionId?: string })
      .filter((msg) => msg.type === 'composer_draft');
    // 防抖：两次按键只上行一次，且带最后的内容
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.text).toBe('abcd');
    // 归属随文本回传：宿主据此落盘，不按「当前显示会话」猜
    expect(drafts[0]?.sessionId).toBe('session-a');
  });

  it('同一会话的重复回放不覆盖正在敲的内容；切到别的会话才换框', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatch({ type: 'composer_draft_restore', sessionId: 'session-a', text: '旧草稿' });
    expect(input.value).toBe('旧草稿');

    // 截断 / 重新生成会在同一条会话上再回放一次：不得用旧值吃掉刚敲的字
    input.value = '旧草稿 + 刚敲的';
    input.dispatchEvent(new Event('input'));
    dispatch({ type: 'composer_draft_restore', sessionId: 'session-a', text: '旧草稿' });
    expect(input.value).toBe('旧草稿 + 刚敲的');

    // 切到另一条会话：换框（两条会话的草稿互不串台）
    dispatch({ type: 'composer_draft_restore', sessionId: 'session-b', text: 'B 的草稿' });
    expect(input.value).toBe('B 的草稿');
    expect(postMessage).toHaveBeenCalled();
  });

  it('空白页（归属为空）的草稿也能回填：首次恢复不能被「同会话」判据跳过', () => {
    mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    expect(input.value).toBe('');

    dispatch({ type: 'composer_draft_restore', sessionId: '', text: '空白页草稿' });
    expect(input.value).toBe('空白页草稿');

    // 首次之后回到「同会话跳过」：空白页的重复回放不覆盖正在敲的内容
    input.value = '空白页草稿 + 刚敲的';
    dispatch({ type: 'composer_draft_restore', sessionId: '', text: '空白页草稿' });
    expect(input.value).toBe('空白页草稿 + 刚敲的');
  });

  it('发送提交点立即上报空串删键（不等防抖；宿主不再做 await 之后的迟到删键）', () => {
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatch({ type: 'composer_draft_restore', sessionId: 'session-a', text: '' });
    input.value = '要发的话';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    const drafts = postMessage.mock.calls
      .map((call) => call[0] as { type?: string; sessionId?: string; text?: string })
      .filter((msg) => msg.type === 'composer_draft');
    // 提交点直接一条空串（防抖那条 250ms 后补的空串幂等）
    expect(drafts.at(-1)).toEqual({ type: 'composer_draft', sessionId: 'session-a', text: '' });
  });

  it('防抖到点前切了会话：仍按旧归属落盘，不写成新会话的草稿', () => {
    vi.useFakeTimers();
    const { postMessage } = mountChatView();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    dispatch({ type: 'composer_draft_restore', sessionId: 'session-a', text: '' });
    input.value = 'A 里敲的字';
    input.dispatchEvent(new Event('input'));

    // 250ms 内切会话：回放用 B 的草稿替换输入框；A 那次上报还没到点
    dispatch({ type: 'composer_draft_restore', sessionId: 'session-b', text: 'B 的草稿' });
    expect(input.value).toBe('B 的草稿');
    vi.advanceTimersByTime(300);

    const drafts = postMessage.mock.calls
      .map((call) => call[0] as { type?: string; sessionId?: string; text?: string })
      .filter((msg) => msg.type === 'composer_draft');
    // 快照语义：按「敲字那一刻」的归属与文本上行，不把 A 的字算到 B 头上
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ sessionId: 'session-a', text: 'A 里敲的字' });
  });
});

/**
 * HOSTED-INTERNAL-SEED-1（2026-11-18 真机缺陷）：落定→唤醒助手汇报的种子轮以 role:'user'
 * 落盘，重启重放曾被当用户输入画成气泡。主流 agent（Claude Code）的做法是内部注入指令
 * 只进模型上下文、不进用户 timeline。本组钉死：种子文本不上屏、助手汇报照常、真输入不误伤。
 */
describe('内部汇报种子轮不上屏（HOSTED-INTERNAL-SEED-1）', () => {
  it('重放内部种子轮：种子文本不出 user 气泡，助手汇报仍渲染', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;
    const seedText = '有一条托管会话刚落定。请读上下文里的落定通知，然后向我汇报';
    const reportText = '会话 A 已完成，建议下一步做 B';

    dispatchReplay(
      makeRound({
        id: 'round-seed',
        user: { content: seedText, ts: '2026-11-18T09:00:00.000Z' },
        origin: 'hosted',
        senderName: INTERNAL_SEED_SENDER,
        assistantMessage: { content: reportText, ts: '2026-11-18T09:00:05.000Z' },
        status: 'complete',
      }),
    );

    // 种子文本绝不出现在任何 user 气泡（真机 bug 的判据本体）
    const userBodies = [...messages.querySelectorAll('.msg.user .msg-body')].map(
      (el) => el.textContent,
    );
    expect(userBodies).not.toContain(seedText);
    // 但助手的汇报正文照常上屏——只藏内部指令，不藏结论
    expect(collectAllBodyText(messages)).toContain(reportText);
  });

  it('真正的用户托管输入（senderName=Memora）不受影响，仍渲染 user 气泡', () => {
    mountChatView();
    const messages = document.getElementById('messages') as HTMLElement;

    dispatchReplay(
      makeRound({
        id: 'round-real',
        user: { content: '帮我追加一个任务', ts: '2026-11-18T10:00:00.000Z' },
        origin: 'hosted',
        senderName: 'Memora',
        status: 'complete',
      }),
    );

    expect(messages.querySelector('.msg.user .msg-body')?.textContent).toBe('帮我追加一个任务');
    expect(messages.querySelector('.msg.user .msg-origin-tag')?.textContent).toBe('Sent by Memora');
  });

  it('源码守卫：重放路径按共享谓词判种子（不再裸比较），且跳渲染不跳复位', () => {
    const src = readFileSync(join(process.cwd(), 'src/webview/scripts/chatView.ts'), 'utf8');
    // 判据单点：与实时回声共用 isInternalSeedSender，禁止再出现裸比较（第二份判据）
    expect(src).toMatch(
      /const isProactiveReport = isInternalSeedSender\(r\.userMessage\?\.name\);/,
    );
    expect(src).not.toMatch(/r\.userMessage\.name === INTERNAL_SEED_SENDER/);
    // 复位必须在 if 之外（跳过气泡后轮锚点仍复位，否则跨轮挂载串位）
    const seedCheck = src.indexOf('const isProactiveReport = isInternalSeedSender');
    const skipBlock = src.indexOf('if (!isProactiveReport) {', seedCheck);
    const reset = src.indexOf('resetForNewClosedLoop();', skipBlock);
    const skipBlockEnd = src.indexOf('\n      }', skipBlock);
    expect(reset).toBeGreaterThan(skipBlockEnd);
  });
});

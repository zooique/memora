/**
 * rolesView 测试 — 角色管理面板渲染分支（独立视图）
 *
 * 覆盖新增的角色管理视图渲染路径：
 *   - 顶栏统计（statBar：「已加载 N 个角色」）
 *   - 分区标题（group-title：「当前角色」/「其他角色」）+ 激活角色置顶
 *   - 激活徽章（badge：「当前」）+ 能力标签 chips（cap-chip 中文 label + title 原始能力名）
 *   - 空态引导（empty-state）
 *   - 「设为当前」按钮 → postMessage roles_set_active（host 切换 + 持久化 + 重推）
 * 用 jsdom 环境 + 注入 mock acquireVsCodeApi，通过 createRolesView 工厂驱动 render。
 */
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { createRolesView } from '../scripts/rolesView.js';
import { buildRolesBodyHtml } from '../panels/settingsRolesHtml.js';

/** 默认语言翻译替身：原样返回英文源键并填 `{n}`（与宿主默认语言行为一致） */
const en = {
  t: (message: string, ...args: (string | number | boolean)[]) =>
    message.replace(/\{(\d+)\}/g, (m, i) => String(args[Number(i)] ?? m)),
};

/** 骨架直接取生产构造函数（禁测试内自抄一份：自抄的骨架会与真实 DOM 契约静默漂移） */
const HTML = `
  <div id="roles-root">
${buildRolesBodyHtml(en)}
  </div>
`;

/** 挂载 createRolesView 并返回 postMessage mock */
function mountRolesView(): { postMessage: ReturnType<typeof vi.fn> } {
  document.body.innerHTML = HTML;
  const postMessage = vi.fn();
  const root = document.getElementById('roles-root') as HTMLElement;
  createRolesView({
    vscode: { postMessage },
    window: window as unknown as Window,
    root,
  });
  return { postMessage };
}

/**
 * 向 webview 分发一条 roles_loaded 消息，驱动 render。
 * maxTeamMembers 模拟宿主下发的内核常量（MAX_TEAM_MEMBERS）；
 * keyface 模拟宿主透传的内核 describeStrategyKeys() 键面（RP-EDIT-1 编辑表单依赖）。
 */
function dispatchLoaded(
  packs: unknown[],
  activeName: string,
  teams: unknown[] = [],
  maxTeamMembers = 4,
  keyface?: unknown[],
  defaultName?: string,
  builtinToolFaces?: readonly { name: string; group: string }[],
): void {
  window.dispatchEvent(
    new MessageEvent('message', {
      data: {
        type: 'roles_loaded',
        packs,
        activeName,
        teams,
        maxTeamMembers,
        keyface,
        defaultName,
        builtinToolFaces,
      },
    }),
  );
}

describe('rolesView 渲染（2026-08-17 独立角色管理视图）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('roles_loaded 渲染角色卡片：激活角色置顶带徽章，其余归「其他角色」', () => {
    mountRolesView();
    dispatchLoaded(
      [
        {
          name: 'doc-review',
          displayName: '文档打磨',
          description: '打磨文档',
          capabilityState: { kind: 'all' },
        },
        { name: 'translator', displayName: '翻译助手', capabilityState: { kind: 'all' } },
      ],
      'doc-review',
    );
    const list = document.getElementById('list') as HTMLElement;
    // 顶栏统计
    expect(document.getElementById('statBar')?.textContent).toBe('2 roles loaded');
    // 分组：当前角色（doc-review 带徽章）→ 其他角色
    const groups = list.querySelectorAll('.group-title');
    expect(groups[0]?.textContent).toBe('Current role');
    expect(groups[1]?.textContent).toBe('Other roles');
    const cards = list.querySelectorAll('.card');
    expect(cards).toHaveLength(2);
    expect(cards[0]?.classList.contains('active')).toBe(true);
    // badge 内嵌于 .card-name（文本节点 + 徽章 span），名称部分包含「文档打磨」
    expect(cards[0]?.querySelector('.card-name')?.textContent).toContain('文档打磨');
    expect(cards[0]?.querySelector('.badge')?.textContent).toBe('Current');
    // 激活角色无「设为当前」（仅「带入对话」+ 卡片级组队入口），其他角色两者都有
    expect(
      Array.from(cards[0]!.querySelectorAll('.btn-secondary')).some(
        (b) => b.textContent === '设为当前',
      ),
    ).toBe(false);
    expect(cards[1]?.querySelector('.card-name')?.textContent).toBe('翻译助手');
    expect(cards[1]?.querySelector('.btn-secondary')?.textContent).toBe('Set as current');
    // 每张卡片都有「带入对话」按钮
    expect(cards[0]?.querySelector('.btn-primary')?.textContent).toBe('Take into chat');
    expect(cards[1]?.querySelector('.btn-primary')?.textContent).toBe('Take into chat');
    // 按钮 title 提示：解释各自行为（对齐 chip.title 可发现性范式）
    expect(cards[0]?.querySelector('.btn-primary')?.getAttribute('title')).toContain(
      'jump to the chat',
    );
    expect(cards[1]?.querySelector('.btn-secondary')?.getAttribute('title')).toContain(
      'Switch the role of the current session',
    );
  });

  it('默认徽章与「设为默认 / 取消默认」：动作只发 scope=default，不碰会话级切换', () => {
    const { postMessage } = mountRolesView();
    dispatchLoaded(
      [
        { name: 'doc-review', displayName: '文档打磨', capabilityState: { kind: 'all' } },
        { name: 'translator', displayName: '翻译助手', capabilityState: { kind: 'all' } },
      ],
      'doc-review',
      [],
      4,
      undefined,
      'translator',
    );
    const list = document.getElementById('list') as HTMLElement;
    const cards = list.querySelectorAll('.card');
    /** 卡片上的状态徽章文本（顺序 = 渲染顺序：当前 → 默认） */
    const badgesOf = (card: Element) =>
      Array.from(card.querySelectorAll('.badge')).map((b) => b.textContent);
    expect(badgesOf(cards[0]!)).toEqual(['Current']);
    expect(badgesOf(cards[1]!)).toEqual(['Default']);
    expect(cards[1]!.querySelector('.badge')?.getAttribute('title')).toContain(
      'New sessions use this role automatically',
    );
    /** 卡片上的次要按钮文本集合（设为当前 / 设为默认 / 取消默认） */
    const secondaryTexts = (card: Element) =>
      Array.from(card.querySelectorAll('.btn-secondary')).map((b) => b.textContent);
    expect(secondaryTexts(cards[0]!)).toContain('Set as default');
    expect(secondaryTexts(cards[1]!)).toContain('Clear default');
    // 「设为默认」→ 用户级默认（scope=default），不是会话级 roles_set_active 默认语义
    const defBtn = Array.from(cards[0]!.querySelectorAll('.btn-secondary')).find(
      (b) => b.textContent === 'Set as default',
    ) as HTMLElement;
    defBtn.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'roles_set_active',
      name: 'doc-review',
      scope: 'default',
    });
    // 「取消默认」→ 空串 + scope=default（恢复内核兜底包）
    const clearBtn = Array.from(cards[1]!.querySelectorAll('.btn-secondary')).find(
      (b) => b.textContent === 'Clear default',
    ) as HTMLElement;
    clearBtn.click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'roles_set_active',
      name: '',
      scope: 'default',
    });
  });

  it('「当前」与「默认」是两个层面：同一角色可同时渲染两枚徽章', () => {
    mountRolesView();
    dispatchLoaded(
      [{ name: 'doc-review', displayName: '文档打磨', capabilityState: { kind: 'all' } }],
      'doc-review',
      [],
      4,
      undefined,
      'doc-review',
    );
    const badges = Array.from(document.querySelectorAll('.card .badge')).map((b) => b.textContent);
    expect(badges).toEqual(['Current', 'Default']);
  });

  it('能力标签 chips：展示 host 下发的英文源键（渲染侧过 l10n），title 承载原始能力名', () => {
    mountRolesView();
    dispatchLoaded(
      [
        {
          name: 'doc-review',
          displayName: '文档打磨',
          capabilityState: {
            kind: 'list',
            capabilities: [
              { capability: 'file:read', label: 'Read files' },
              { capability: 'llm:summarize', label: 'Generate summaries' },
            ],
          },
        },
      ],
      'doc-review',
    );
    const chips = document.querySelectorAll('.cap-chip');
    expect(chips).toHaveLength(2);
    expect(chips[0]?.textContent).toBe('Read files');
    expect(chips[0]?.getAttribute('title')).toBe('file:read');
    expect(chips[1]?.textContent).toBe('Generate summaries');
  });

  it('三态可分辨：residentOnly 与 all 在角色卡上渲染出不同的状态标记', () => {
    mountRolesView();
    dispatchLoaded(
      [
        { name: 'open', displayName: '全开角色', capabilityState: { kind: 'all' } },
        { name: 'resident', displayName: '常驻角色', capabilityState: { kind: 'residentOnly' } },
      ],
      'open',
    );
    const cards = document.querySelectorAll('.card');
    const allMarker = cards[0]?.querySelector('.cap-chip--state');
    const residentMarker = cards[1]?.querySelector('.cap-chip--state');
    // 两态各自有标记（此前两者都留空 ⇒ 用户读成同一件事）
    expect(allMarker?.textContent).toBe('All tools');
    expect(residentMarker?.textContent).toBe('Basic tools only');
    // 核心可红断言：拿掉 residentOnly 分支（两态共用同一文案）时，本行必红
    expect(allMarker?.textContent).not.toBe(residentMarker?.textContent);
    // `list` 支不受影响：能力名 chip 不带状态修饰类
    expect(cards[0]?.querySelectorAll('.cap-chip:not(.cap-chip--state)')).toHaveLength(0);
  });

  it('SETTINGS-CHIP-DUP-1：能力面 all + 策略 full 时「全部工具」只说一次；readonly 与能力面不同维度仍保留', () => {
    mountRolesView();
    dispatchLoaded(
      [
        {
          name: 'plain',
          displayName: '全开角色',
          capabilityState: { kind: 'all' },
          strategyHint: { toolReadonly: 'full', tempGroup: 'mid' },
        },
        {
          name: 'locked',
          displayName: '只读角色',
          capabilityState: { kind: 'all' },
          strategyHint: { toolReadonly: 'readonly' },
        },
        {
          name: 'allowlist',
          displayName: '白名单角色',
          capabilityState: { kind: 'residentOnly' },
          strategyHint: { toolReadonly: 'full' },
        },
      ],
      'plain',
    );
    const cards = document.querySelectorAll('.card');
    const allToolsText = (card: Element | undefined): string[] =>
      Array.from(card?.querySelectorAll('.cap-chip, .strategy-chip') ?? [])
        .map((c) => c.textContent ?? '')
        .filter((t) => t === 'All tools');

    // 默认态：能力面 chip 已陈述，策略 chip 不再重复（真机读成「叠字」的那一枚）
    expect(allToolsText(cards[0])).toEqual(['All tools']);
    // 策略行其余维度不受影响
    expect(cards[0]?.querySelector('.strategy-chip.temp-mid')).not.toBeNull();
    // readonly 是另一维度的陈述：「全部工具」仍只有能力面那一枚
    expect(allToolsText(cards[1])).toEqual(['All tools']);
    expect(cards[1]?.querySelector('.strategy-chip.readonly')?.textContent).toBe('Read-only mode');
    // 能力面不是 all（residentOnly）时，策略 full 仍是唯一的「全部工具」陈述 ⇒ 保留
    expect(allToolsText(cards[2])).toEqual(['All tools']);
    expect(cards[2]?.querySelector('.cap-chip--state')?.textContent).toBe('Basic tools only');
  });

  it('G29 健康区：roles_loaded issues 渲染徽章 + 问题列表（error/warning 分色）', () => {
    mountRolesView();
    dispatchLoaded(
      [
        {
          name: 'doc-review',
          displayName: '文档打磨',
          capabilityState: { kind: 'all' },
          issues: [
            { level: 'error' as const, message: '缺 name 字段' },
            { level: 'warning' as const, message: '未知键 keywords（宽容忽略）' },
          ],
        },
        { name: 'translator', displayName: '翻译助手', capabilityState: { kind: 'all' } },
      ],
      'doc-review',
    );
    const cards = document.querySelectorAll('.card');
    // 有问题卡片：显示健康区 + 徽章（含 error → 配置异常）+ 两条问题（分色）
    const health = cards[0]?.querySelector('.role-health');
    expect(health).not.toBeNull();
    expect(health?.querySelector('.role-health-badge')?.textContent).toBe('Invalid configuration');
    const problems = health?.querySelectorAll('.role-problems li');
    expect(problems).toHaveLength(2);
    expect(problems?.[0]?.textContent).toContain('缺 name 字段');
    expect(problems?.[0]?.classList.contains('prob-error')).toBe(true);
    expect(problems?.[1]?.classList.contains('prob-warning')).toBe(true);
    // 无问题卡片：不渲染健康区
    expect(cards[1]?.querySelector('.role-health')).toBeNull();
  });

  it('G29 健康区：仅有 warning 时徽章为「可优化」（error 优先分级）', () => {
    mountRolesView();
    dispatchLoaded(
      [
        {
          name: 'translator',
          displayName: '翻译助手',
          capabilityState: { kind: 'all' },
          issues: [{ level: 'warning' as const, message: '未知键 trigger（宽容忽略）' }],
        },
      ],
      'translator',
    );
    const badge = document.querySelector('.role-health-badge');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe('Can be improved');
    expect(badge?.classList.contains('health-warn')).toBe(true);
  });

  it('「设为当前」→ postMessage roles_set_active（host 切换 + 持久化 + 重推）', () => {
    const { postMessage } = mountRolesView();
    dispatchLoaded(
      [
        { name: 'doc-review', displayName: '文档打磨', capabilityState: { kind: 'all' } },
        { name: 'translator', displayName: '翻译助手', capabilityState: { kind: 'all' } },
      ],
      'doc-review',
    );
    const btn = document.querySelector('.card:not(.active) .btn-secondary') as HTMLButtonElement;
    btn.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'roles_set_active', name: 'translator' });
  });

  it('刷新按钮 → postMessage roles_refresh（host 重扫用户角色包目录对账内存池）', () => {
    const { postMessage } = mountRolesView();
    const btn = document.getElementById('btnRefreshRolePacks') as HTMLButtonElement;
    btn.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'roles_refresh' });
  });

  it('「带入对话」→ postMessage roles_handoff（host 切换激活角色 + 聚焦对话视图）', () => {
    const { postMessage } = mountRolesView();
    dispatchLoaded(
      [
        { name: 'doc-review', displayName: '文档打磨', capabilityState: { kind: 'all' } },
        { name: 'translator', displayName: '翻译助手', capabilityState: { kind: 'all' } },
      ],
      'doc-review',
    );
    const btn = document.querySelector('.card:not(.active) .btn-primary') as HTMLButtonElement;
    btn.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'roles_handoff', name: 'translator' });
  });

  it('roles_loaded 空列表 → 渲染空态引导', () => {
    mountRolesView();
    dispatchLoaded([], '');
    expect(document.querySelector('.empty-title')?.textContent).toBe('No role packs');
    expect(document.querySelector('.empty-hint')?.textContent).toContain('Open a workspace');
  });

  it('② 卡片级组队：无队伍 → ribbon「暂无队伍」+ 创建按钮 → 弹窗排除自身、勾选保存', () => {
    const { postMessage } = mountRolesView();
    const packs = [
      { name: '共鸣小说家', displayName: '共鸣小说家', capabilityState: { kind: 'all' } },
      { name: '编辑', displayName: '编辑', capabilityState: { kind: 'all' } },
      { name: '评论家', displayName: '评论家', capabilityState: { kind: 'all' } },
      {
        name: 'memora助手',
        displayName: 'memora 助手',
        capabilityState: { kind: 'all' },
        isFallback: true,
      },
    ];
    dispatchLoaded(packs, '共鸣小说家', []); // 无队伍

    // 无队伍 → 「暂无队伍」+ 「创建队伍」入口
    const card = Array.from(document.querySelectorAll('.card')).find(
      (c) => c.querySelector('.card-name')?.textContent === '共鸣小说家',
    );
    expect(card?.querySelector('.team-ribbon-label')?.textContent).toBe('No team yet');
    (card?.querySelector('.team-ribbon-btn') as HTMLButtonElement).click();

    // 兜底契约包定位 chip（能力标签区）：顶部无 badge，仅保留策略区 chip
    const fallbackCard = Array.from(document.querySelectorAll('.card')).find(
      (c) => c.querySelector('.card-name')?.textContent === 'memora 助手',
    );
    expect(fallbackCard?.querySelector('.strategy-chip.fallback')?.textContent).toContain(
      'System fallback',
    );

    // 弹窗：显示队长（当前卡片角色）+ 排除自身后的其余角色
    const modal = document.querySelector('.team-modal');
    expect(modal).not.toBeNull();
    expect(modal?.querySelector('.team-modal-title')?.textContent).toContain('共鸣小说家');
    const items = Array.from(
      modal?.querySelectorAll('.team-modal-item input') ?? [],
    ) as HTMLInputElement[];
    expect(items).toHaveLength(3); // 编辑 / 评论家 / memora 助手（排除队长自身）
    items.find((cb) => cb.value === '编辑')!.checked = true;
    items.find((cb) => cb.value === '评论家')!.checked = true;
    (modal?.querySelector('.btn-primary') as HTMLButtonElement).click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'roles_team_save',
      leader: '共鸣小说家',
      members: ['编辑', '评论家'],
    });
  });

  it('② 卡片级组队：既有队伍 → ribbon 显示阵容 + 编辑态回显 + 删除队伍入口', () => {
    const { postMessage } = mountRolesView();
    const packs = [
      { name: '共鸣小说家', displayName: '共鸣小说家', capabilityState: { kind: 'all' } },
      { name: '编辑', displayName: '编辑', capabilityState: { kind: 'all' } },
      { name: '评论家', displayName: '评论家', capabilityState: { kind: 'all' } },
      {
        name: 'memora助手',
        displayName: 'memora 助手',
        capabilityState: { kind: 'all' },
        isFallback: true,
      },
    ];
    dispatchLoaded(packs, '共鸣小说家', [{ leader: '共鸣小说家', members: ['编辑', '评论家'] }]);

    const card = Array.from(document.querySelectorAll('.card')).find(
      (c) => c.querySelector('.card-name')?.textContent === '共鸣小说家',
    );
    // ribbon 显示阵容（成员 displayName 拼接）
    expect(card?.querySelector('.team-ribbon-label')?.textContent).toBe('Team: 编辑 / 评论家');
    const btn = card?.querySelector('.team-ribbon-btn') as HTMLButtonElement;
    expect(btn.textContent).toBe('Edit team');
    btn.click();

    // 编辑态回显：已有组员勾选
    const modal = document.querySelector('.team-modal');
    const cbs = Array.from(
      modal?.querySelectorAll('.team-modal-item input') ?? [],
    ) as HTMLInputElement[];
    expect(cbs.find((cb) => cb.value === '编辑')?.checked).toBe(true);
    // 删除队伍（仅编辑态提供）→ postMessage roles_team_delete
    (modal?.querySelector('.team-modal-del') as HTMLButtonElement).click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'roles_team_delete', leader: '共鸣小说家' });
  });

  it('② 卡片组队弹窗：5 人组上限（队长 1 + 组员 ≤ 4），第 5 名勾选被拒绝', () => {
    mountRolesView();
    const packs = [
      { name: '共鸣小说家', displayName: '共鸣小说家', capabilityState: { kind: 'all' } },
      { name: '编辑', displayName: '编辑', capabilityState: { kind: 'all' } },
      { name: '评论家', displayName: '评论家', capabilityState: { kind: 'all' } },
      { name: '校对', displayName: '校对', capabilityState: { kind: 'all' } },
      { name: '排版', displayName: '排版', capabilityState: { kind: 'all' } },
      { name: '发行', displayName: '发行', capabilityState: { kind: 'all' } },
    ];
    dispatchLoaded(packs, '共鸣小说家', []);
    const card = Array.from(document.querySelectorAll('.card')).find(
      (c) => c.querySelector('.card-name')?.textContent === '共鸣小说家',
    );
    (card?.querySelector('.team-ribbon-btn') as HTMLButtonElement).click();

    const modal = document.querySelector('.team-modal');
    const cbs = Array.from(
      modal?.querySelectorAll('.team-modal-item input') ?? [],
    ) as HTMLInputElement[];
    // 依次勾选全部（5 名可选）→ 第 5 名被上限拒绝（勾满 4 即封顶）
    let checked = 0;
    for (const cb of cbs) {
      cb.click();
      if (cb.checked) checked++;
    }
    expect(checked).toBe(4);
    expect(modal?.querySelectorAll('.team-modal-item input:checked')).toHaveLength(4);
    expect(modal?.querySelector('.team-modal-hint')?.textContent).toContain('Team limit 5');
  });

  it('② 存量超限队伍：卡片标注实际参会人数，不虚报（名单原样展示）', () => {
    mountRolesView();
    const packs = [
      { name: '共鸣小说家', displayName: '共鸣小说家', capabilityState: { kind: 'all' } },
      { name: '编辑', displayName: '编辑', capabilityState: { kind: 'all' } },
      { name: '评论家', displayName: '评论家', capabilityState: { kind: 'all' } },
      { name: '校对', displayName: '校对', capabilityState: { kind: 'all' } },
      { name: '排版', displayName: '排版', capabilityState: { kind: 'all' } },
      { name: '发行', displayName: '发行', capabilityState: { kind: 'all' } },
    ];
    // 存量数据：5 名组员（超上限 4）
    dispatchLoaded(packs, '共鸣小说家', [
      { leader: '共鸣小说家', members: ['编辑', '评论家', '校对', '排版', '发行'] },
    ]);
    const card = Array.from(document.querySelectorAll('.card')).find(
      (c) => c.querySelector('.card-name')?.textContent === '共鸣小说家',
    );
    const label = card?.querySelector('.team-ribbon-label') as HTMLElement;
    // 名单原样展示（用户可自行删减）
    expect(label.textContent).toBe('Team: 编辑 / 评论家 / 校对 / 排版 / 发行');
    // 实际只有 4 名参会，且明确告知超出 1 名不参与
    expect(label.title).toContain('4 members join the team meeting');
    expect(label.title).toContain('roster has 5');
    expect(label.title).toContain('1 above the limit do not participate');
  });

  it('② 组队弹窗挂载到注入 root（不依赖全局 #roles-root——多 Webview/测试环境 id 可不同）', () => {
    // 注入 root 使用与默认 #roles-root 不同的 id，验证 overlay 挂到注入 root 而非全局查找
    document.body.innerHTML = HTML.replace('id="roles-root"', 'id="custom-pane"');
    const postMessage = vi.fn();
    const root = document.getElementById('custom-pane') as HTMLElement;
    createRolesView({ vscode: { postMessage }, window: window as unknown as Window, root });
    dispatchLoaded(
      [
        { name: '共鸣小说家', displayName: '共鸣小说家', capabilityState: { kind: 'all' } },
        { name: '编辑', displayName: '编辑', capabilityState: { kind: 'all' } },
      ],
      '共鸣小说家',
      [],
    );
    const card = Array.from(document.querySelectorAll('.card')).find(
      (c) => c.querySelector('.card-name')?.textContent === '共鸣小说家',
    );
    (card?.querySelector('.team-ribbon-btn') as HTMLButtonElement).click();
    // overlay 应挂载在注入 root 内（全文档可查询，但父节点必须是注入 root）
    const overlay = document.querySelector('.team-modal-overlay') as HTMLElement;
    expect(overlay).not.toBeNull();
    expect(overlay.parentElement).toBe(root);
  });

  describe('「其他角色」分页（2026-09-08 通用分页组件，激活角色恒显）', () => {
    it('激活 1 + 其他 11 → 激活角色 + 其他第 1 页（8 张）+ 分页条「第 1 / 2 页」', () => {
      mountRolesView();
      const others = Array.from({ length: 11 }, (_, i) => ({
        name: `role-${i}`,
        displayName: `角色${i}`,
        capabilityState: { kind: 'all' },
      }));
      dispatchLoaded(
        [
          { name: 'doc-review', displayName: '文档打磨', capabilityState: { kind: 'all' } },
          ...others,
        ],
        'doc-review',
      );
      // 激活角色恒显 + 其他角色第 1 页 8 张（ROLE_PAGE_SIZE=8）
      const cards = document.querySelectorAll('.card');
      expect(cards).toHaveLength(9);
      const bar = document.querySelector('.pager-bar') as HTMLElement;
      expect(bar.hidden).toBe(false);
      expect(bar.querySelector('.pager-info')?.textContent).toBe('Page 1 of 2 (11 items)');
    });

    it('点击「下一页」→ 其他角色第 2 页渲染剩余 3 张；激活角色仍置顶', () => {
      mountRolesView();
      const others = Array.from({ length: 11 }, (_, i) => ({
        name: `role-${i}`,
        displayName: `角色${i}`,
        capabilityState: { kind: 'all' },
      }));
      dispatchLoaded(
        [
          { name: 'doc-review', displayName: '文档打磨', capabilityState: { kind: 'all' } },
          ...others,
        ],
        'doc-review',
      );
      document.querySelectorAll<HTMLButtonElement>('.pager-btn')[1]!.click();
      // 第 2 页：激活 1 + 其他 3
      const cards = document.querySelectorAll('.card');
      expect(cards).toHaveLength(4);
      expect(document.querySelector('.pager-info')?.textContent).toBe('Page 2 of 2 (11 items)');
      // 激活角色卡片仍在
      expect(cards[0]?.querySelector('.card-name')?.textContent).toContain('文档打磨');
      expect(cards[0]?.classList.contains('active')).toBe(true);
    });

    it('其他角色 ≤ 8 → 分页条自动隐藏', () => {
      mountRolesView();
      dispatchLoaded(
        [
          { name: 'doc-review', displayName: '文档打磨', capabilityState: { kind: 'all' } },
          { name: 'translator', displayName: '翻译助手', capabilityState: { kind: 'all' } },
        ],
        'doc-review',
      );
      expect((document.querySelector('.pager-bar') as HTMLElement).hidden).toBe(true);
    });
  });

  describe('遗留队伍区块（2026-10-08 检测不删除语义：组长已卸载的组置顶标注）', () => {
    /** 基础包池：一个现役组长 + 一个组员（供缺员标注对照） */
    const PACKS = [
      { name: 'memora助手', displayName: 'memora助手', capabilityState: { kind: 'all' } },
      { name: '白话方案设计师', displayName: '白话方案设计师', capabilityState: { kind: 'all' } },
    ];

    it('组长已卸载的组 → 独立遗留区块渲染 + 清理按钮发 roles_team_delete', () => {
      const { postMessage } = mountRolesView();
      dispatchLoaded(PACKS, 'memora助手', [
        // 遗留组：组长「方案设计师」已卸载（不在 packs 中）
        { leader: '方案设计师', members: ['memora助手'], leaderMissing: true, missingMembers: [] },
      ]);
      const block = document.querySelector('.legacy-teams') as HTMLElement;
      expect(block).not.toBeNull();
      expect(block.querySelector('.legacy-teams-title')?.textContent).toBe('Orphan teams (1)');
      expect(block.querySelector('.legacy-teams-label')?.textContent).toContain(
        'Leader "方案设计师" is uninstalled',
      );
      // 清理按钮：用户主动触发，复用已有删除消息契约
      const clean = block.querySelector<HTMLButtonElement>('.legacy-teams-btn');
      clean!.click();
      expect(postMessage).toHaveBeenCalledWith({
        type: 'roles_team_delete',
        leader: '方案设计师',
      });
    });

    it('缺员组（组长健康）→ 组员名标注「已卸载」，不进遗留区块', () => {
      mountRolesView();
      dispatchLoaded(PACKS, '白话方案设计师', [
        // 组长在池中（有卡片），组员「幽灵包」已卸载
        {
          leader: '白话方案设计师',
          members: ['memora助手', '幽灵包'],
          missingMembers: ['幽灵包'],
        },
      ]);
      // 组长健康 → 无遗留区块
      expect(document.querySelector('.legacy-teams')).toBeNull();
      // 队伍条缺员标注
      const ribbonLabel = document.querySelector('.team-ribbon-label') as HTMLElement;
      expect(ribbonLabel.textContent).toContain('memora助手 / 幽灵包 (uninstalled)');
      // 参会计数与内核口径一致（先截断后过滤）：1 名健康组员参会
      expect(ribbonLabel.title).toContain('1 members join the team meeting');
    });

    it('无受损队伍 → 不渲染遗留区块（健康组不带标记字段）', () => {
      mountRolesView();
      dispatchLoaded(PACKS, 'memora助手', [{ leader: 'memora助手', members: ['白话方案设计师'] }]);
      expect(document.querySelector('.legacy-teams')).toBeNull();
    });
  });
});

describe('角色配置详情弹窗（RP-EDIT-1：键面查看与编辑）', () => {
  /** 键面最小样本（number 键带 range）：编辑表单控件与 NUM-HINT-1 红框依赖它 */
  const KEYFACE = [
    { stage: 'global', key: 'stepBudget', kind: 'number', range: { min: 0, max: 500 } },
  ];

  /** 向 webview 分发一条 roles_detail_data（宿主 handleRolesDetail 的应答形态） */
  function dispatchDetail(
    name: string,
    source: 'builtin' | 'user',
    strategy: Record<string, Record<string, unknown>>,
  ): void {
    window.dispatchEvent(
      new MessageEvent('message', { data: { type: 'roles_detail_data', name, source, strategy } }),
    );
  }

  it('内置包：点卡片发 roles_detail → 收到应答弹出只读查看弹窗（弹窗未开也必须首挂）', () => {
    const { postMessage } = mountRolesView();
    dispatchLoaded(
      [{ name: 'builtin-a', displayName: '内置甲', capabilityState: { kind: 'all' } }],
      'builtin-a',
    );
    // 点卡片空白区：交互元素被 closest 过滤，卡片本体点击 → 上行 roles_detail
    const card = Array.from(document.querySelectorAll('.card')).find(
      (c) => c.querySelector('.card-name')?.textContent === '内置甲',
    ) as HTMLElement;
    card.click();
    expect(postMessage).toHaveBeenCalledWith({ type: 'roles_detail', name: 'builtin-a' });

    // 键盘可达（ROLES-KEYBOARD-A11Y-1）：卡片在 Tab 序列内，Enter 等价点空白区
    expect(card.tabIndex).toBe(0);
    postMessage.mockClear();
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(postMessage).toHaveBeenCalledWith({ type: 'roles_detail', name: 'builtin-a' });
    // 内部折叠区不受影响：焦点在 <summary> 上的 Enter 归原生折叠行为，不冒发 roles_detail
    const cardSummary = card.querySelector('summary');
    if (cardSummary) {
      postMessage.mockClear();
      cardSummary.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(postMessage).not.toHaveBeenCalled();
    }

    // 行为契约：弹窗未开时收到应答必须首挂查看态——这是详情/编辑功能的入口，
    // 缺失即整体不可达（点卡片 → roles_detail → roles_detail_data 是唯一挂载触发链）
    dispatchDetail('builtin-a', 'builtin', { global: { stepBudget: 100 } });
    const modal = document.querySelector('.team-modal.role-detail');
    expect(modal).not.toBeNull();
    expect(modal?.querySelector('.team-modal-title')?.textContent).toContain('内置甲');
    // 查看态：声明键中文渲染（有啥渲染啥：manifest 声明了才出现）
    expect(modal?.querySelector('.role-detail-label')?.textContent).toBe('Step budget');
    expect(modal?.querySelector('.role-detail-value')?.textContent).toBe('100');
    // 内置包：只读提示在、编辑按钮不在（真拒绝在宿主 extension 侧，这里只是呈现）
    expect(modal?.querySelector('.role-detail-readonly-hint')?.textContent).toContain(
      'Built-in role packs are read-only here',
    );
    const primaries = Array.from(modal?.querySelectorAll('.btn-primary') ?? []).map(
      (b) => b.textContent,
    );
    expect(primaries).not.toContain('编辑配置');
  });

  it('用户包：查看弹窗有「编辑配置」→ 键面驱动编辑表单 → 保存上行 roles_save', () => {
    const { postMessage } = mountRolesView();
    dispatchLoaded(
      [{ name: 'user-a', displayName: '用户甲', capabilityState: { kind: 'all' } }],
      'user-a',
      [],
      4,
      KEYFACE,
    );
    dispatchDetail('user-a', 'user', {});
    const viewModal = document.querySelector('.team-modal.role-detail');
    const edit = Array.from(viewModal?.querySelectorAll('.btn-primary') ?? []).find(
      (b) => b.textContent === 'Edit configuration',
    ) as HTMLButtonElement;
    expect(edit).toBeTruthy();
    edit.click();

    // 编辑表单：数字框区间来自键面 range（UI 不写死；留空 = 走默认值语义）
    const formModal = document.querySelector('.team-modal.role-detail');
    const num = formModal?.querySelector('input[type="number"]') as HTMLInputElement;
    expect(num.min).toBe('0');
    expect(num.max).toBe('500');
    num.value = '200';
    // actions 首个 btn-primary = 保存（collectStrategyFromForm：数值转 number 后上行）
    (formModal?.querySelector('.btn-primary') as HTMLButtonElement).click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'roles_save',
      name: 'user-a',
      strategy: { global: { stepBudget: 200 } },
    });
  });

  it('disableTools 键 = 文本框 + 内置工具点选面板（展示名复用真源）+ 手输开放集仍可保存', () => {
    const { postMessage } = mountRolesView();
    const keyfaceWithTools = [
      {
        stage: 'act',
        key: 'disableTools',
        kind: 'text',
        range: { min: 1, max: 4096 },
      },
    ];
    const faces = [
      { name: 'run_command', group: 'act' },
      { name: 'read_file', group: 'readonly' },
    ];
    dispatchLoaded(
      [{ name: 'user-a', displayName: '用户甲', capabilityState: { kind: 'all' } }],
      'user-a',
      [],
      4,
      keyfaceWithTools,
      undefined,
      faces,
    );
    dispatchDetail('user-a', 'user', {});
    const viewModal = document.querySelector('.team-modal.role-detail');
    const edit = Array.from(viewModal?.querySelectorAll('.btn-primary') ?? []).find(
      (b) => b.textContent === 'Edit configuration',
    ) as HTMLButtonElement;
    edit.click();

    const formModal = document.querySelector('.team-modal.role-detail');
    const textInput = formModal?.querySelector('input[type="text"]') as HTMLInputElement;
    // 回归判据：text 键必须渲染成文本框，不得 fall through 成 switch checkbox（既存 bug）
    expect(textInput).toBeTruthy();
    // 点选面板渲染：分组标题 + 每项 checkbox；展示名来自 toolNameMap 真源（Read file）附内部名
    const picker = formModal?.querySelector('.role-detail-tool-picker');
    expect(picker).toBeTruthy();
    expect(picker?.querySelectorAll('.role-detail-tool-group-title').length).toBe(2);
    const labels = Array.from(picker?.querySelectorAll('label.role-detail-check') ?? []).map(
      (l) => l.textContent,
    );
    expect(labels).toContain('Read file (read_file)');
    expect(labels).toContain('Run command (run_command)');

    // 点选：勾 read_file → 文本框（唯一真源）回填工具名；再点一次去掉
    const cb = Array.from(picker?.querySelectorAll('input[type="checkbox"]') ?? []).find(
      (c) => (c as HTMLInputElement).value === 'read_file',
    ) as HTMLInputElement;
    cb.checked = true;
    cb.dispatchEvent(new Event('change'));
    expect(textInput.value).toBe('read_file');
    cb.checked = false;
    cb.dispatchEvent(new Event('change'));
    expect(textInput.value).toBe('');

    // 初值回显：原文已有工具名 → checkbox 从 input.value 反推为选中态（唯一真源）
    textInput.value = 'run_command';
    textInput.dispatchEvent(new Event('input'));
    const runCb = Array.from(picker?.querySelectorAll('input[type="checkbox"]') ?? []).find(
      (c) => (c as HTMLInputElement).value === 'run_command',
    ) as HTMLInputElement;
    expect(runCb.checked).toBe(true);

    // 手输清单外工具名仍可保存 = 开放集语义未被点选面板破坏
    textInput.value = 'custom_tool, read_file';
    textInput.dispatchEvent(new Event('input'));
    (formModal?.querySelector('.btn-primary') as HTMLButtonElement).click();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'roles_save',
      name: 'user-a',
      strategy: { act: { disableTools: 'custom_tool, read_file' } },
    });
  });

  it('重挂幂等：连续两次 roles_detail_data → 弹窗不叠加（先摘后挂，保存成功回显场景）', () => {
    mountRolesView();
    dispatchLoaded(
      [{ name: 'user-a', displayName: '用户甲', capabilityState: { kind: 'all' } }],
      'user-a',
    );
    dispatchDetail('user-a', 'user', {});
    dispatchDetail('user-a', 'user', { global: { stepBudget: 300 } });
    expect(document.querySelectorAll('.team-modal.role-detail')).toHaveLength(1);
    // 第二次应答的原文已回显（保存成功 → 弹窗切回查看态显示新配置）
    expect(document.querySelector('.role-detail-value')?.textContent).toBe('300');
  });

  /** 造 N 个角色包（p0 = 激活角色，其余进「其他角色」分页；ROLE_PAGE_SIZE = 8） */
  function makePacks(count: number): Array<Record<string, unknown>> {
    return Array.from({ length: count }, (_, i) => ({
      name: `p${i}`,
      displayName: `角色${i}`,
      capabilityState: { kind: 'all' },
    }));
  }

  /** 分页条按钮（PagerController 自建 DOM：00=上一页 / 01=下一页） */
  function pagerBtn(label: '‹ Previous' | 'Next ›'): HTMLButtonElement {
    const btn = Array.from(document.querySelectorAll<HTMLButtonElement>('.pager-btn')).find((b) =>
      b.textContent?.includes(label === 'Next ›' ? 'Next' : 'Previous'),
    );
    if (!btn) throw new Error(`pager 按钮不存在: ${label}`);
    return btn;
  }

  it('roles_loaded 被动重推保持当前页（refreshAll 转可见不再把用户打回第 1 页）', () => {
    mountRolesView();
    const packs = makePacks(18); // 其他角色 17 条 / 每页 8 → 3 页
    dispatchLoaded(packs, 'p0');
    expect(document.querySelector('.pager-info')?.textContent).toBe('Page 1 of 3 (17 items)');

    pagerBtn('Next ›').click();
    expect(document.querySelector('.pager-info')?.textContent).toBe('Page 2 of 3 (17 items)');
    expect(document.getElementById('list')?.textContent).toContain('角色9');

    // 模拟面板由隐藏转可见：宿主 refreshAll 重推同一份数据
    dispatchLoaded(packs, 'p0');
    expect(document.querySelector('.pager-info')?.textContent).toBe('Page 2 of 3 (17 items)');
    expect(document.getElementById('list')?.textContent).toContain('角色9');
  });

  it('roles_loaded 重推后页数变少 → 向前夹取到末页（不落空页）', () => {
    mountRolesView();
    dispatchLoaded(makePacks(18), 'p0');
    pagerBtn('Next ›').click();
    pagerBtn('Next ›').click();
    expect(document.querySelector('.pager-info')?.textContent).toBe('Page 3 of 3 (17 items)');

    dispatchLoaded(makePacks(10), 'p0'); // 其他角色 9 条 → 2 页，第 3 页已不存在
    expect(document.querySelector('.pager-info')?.textContent).toBe('Page 2 of 2 (9 items)');
    // 末页有内容：激活角色 p0 + 末页唯一一条 p9
    expect(document.querySelectorAll('#list .card')).toHaveLength(2);
  });

  it('roles_loaded 空列表 → 分页态同批收敛（不留「有 N 条却永远空」的幽灵分页条）', () => {
    mountRolesView();
    dispatchLoaded(makePacks(18), 'p0');
    pagerBtn('Next ›').click();
    expect(document.querySelector('.pager-info')?.textContent).toBe('Page 2 of 3 (17 items)');

    // 角色包被清空（用户删包 / 换工作区）：空态分支必须同时收掉分页条。
    // 反例形态（本用例要防的）：分页条仍显示「第 2 / 2 页（共 16 条）」且双向可点，
    // 而 list 里只有空态引导——用户看到的是一个永远翻不出内容的条。
    dispatchLoaded([], '');
    expect(document.querySelector('.empty-title')?.textContent).toBe('No role packs');
    expect((document.querySelector('.pager-bar') as HTMLElement).hidden).toBe(true);
    expect(pagerBtn('‹ Previous').disabled).toBe(true);
    expect(pagerBtn('Next ›').disabled).toBe(true);
    expect(document.querySelectorAll('#list .card')).toHaveLength(0);
  });
});

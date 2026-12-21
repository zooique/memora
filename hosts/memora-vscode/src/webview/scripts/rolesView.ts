/**
 * rolesView — 角色子视图 webview 运行时脚本
 *
 * 由 settingsView.ts 挂载（设置面板选项卡合并后角色子视图）：以工厂函数 createRolesView
 * 接收依赖（vscode / window / root）并初始化全部交互，替代「字符串注入脚本」。
 *
 * 职责：
 *   - 渲染角色包卡片列表（激活徽章 + 定位描述 + 能力标签 chips）；
 *   - 「设为当前」→ postMessage roles_set_active（host 切换 + 持久化 + 重推）；
 *   - 监听 roles_loaded 渲染（host resolve 时推送 + 切换后重推）。
 *
 * 由 esbuild 以 browser/iife 打包进 dist/webview/scripts/settingsView.js（经 settingsViewMain
 * 入口），在 webview HTML 中 <script src> 引用（CSP script-src cspSource）。
 */
import * as l10n from '@vscode/l10n';
import type {
  CapabilityStateDto,
  ExtensionToWebviewMessage,
  WebviewToExtensionMessage,
} from '../../shared/protocol.js';
import { createEmptyState, createGroupTitle } from '../helpers/cardList.js';
import { appendCapabilityChips } from '../helpers/capabilityChips.js';
// 卡片顶部控件（当前/默认徽章 + 操作按钮）外置：语义边界与文案集中一处，且本文件逼近行数红线
import {
  appendRoleCardActions,
  appendRoleStateBadges,
  type RoleCardControlDeps,
} from '../helpers/roleCardActions.js';
import { createPager, PagerController } from './pager.js';
// 组队弹窗外置（本文件逼近 max-lines 基线；弹窗自足、零共享状态）
import { launchTeamModal as launchTeamModalImpl } from './rolesTeamModal.js';
import { getIconSvg } from './icons.js';
import {
  STRATEGY_KEY_META,
  SWITCH_CONTROL_KEYS,
  formatDetailValue,
} from '../helpers/strategyKeyMeta.js';
import type { StrategyKeyMetaEntry } from '../helpers/strategyKeyMeta.js';
import { collectStrategyFromForm } from '../helpers/strategyForm.js';
import type { StrategyFormCell } from '../helpers/strategyForm.js';
// 性格特征名唯一定义处（与对话侧角色徽章共用，禁本文件另持副本）
import { traitLabel } from '../helpers/traitLabels.js';
// 内置工具候选点选面板（外置：本文件贴 max-lines 红线；展示名复用 toolNameMap 唯一真源）
import { appendToolPicker } from '../helpers/toolPicker.js';

/** 「其他角色」每页条数（分页组件；激活角色恒显不参与分页） */
const ROLE_PAGE_SIZE = 8;

/** 角色包卡片条目类型（roles_loaded packs 元素，分页组件泛型用） */
type RolePackItem = RolesPayload['packs'][number];

/** rolesView 依赖（依赖注入：隔离 webview 环境，单测可注入 mock） */
export interface RolesViewDeps {
  /** webview 通信 API（SSOT：由 settingsView 统一 acquireVsCodeApi() 一次后注入，
   *  子视图不各自调用——acquireVsCodeApi 每个 webview 只能调用一次） */
  vscode: { postMessage(msg: WebviewToExtensionMessage): void };
  /** webview window 对象 */
  window: Window;
  /** 子视图挂载根容器（设置面板选项卡合并后：查询限定在根内，多子视图 id 空间隔离） */
  root: HTMLElement;
}

/** 角色列表加载完成载荷（roles_loaded）的最小结构 */
interface RolesPayload {
  packs: {
    name: string;
    displayName: string;
    description?: string;
    /** 来源层：builtin=内置（configDir/role-packs），user=用户（globalStorageUri/role-packs），project=项目（<工作区>/.memora/role-packs） */
    source?: 'builtin' | 'user' | 'project';
    capabilityState: CapabilityStateDto;
    traits?: Record<string, number>;
    handoffPrompt?: string;
    strategyHint?: {
      toolReadonly?: 'readonly' | 'full';
      tempGroup?: 'high' | 'mid' | 'low';
      reasoningMode?: 'auto' | 'manual';
      summaryFocus?: string;
      outputLimit?: number;
    };
    interactionType?: 'tool_assistant' | 'companion';
    version?: string;
    /** 兜底契约包标记（BUILTIN_FALLBACK_PACK，宿主 UI 禁删） */
    isFallback?: boolean;
    /** manifest 校验问题（健康徽章，level+message 结构对齐 skills_loaded） */
    issues?: readonly { level: 'error' | 'warning'; message: string }[];
  }[];
  /**
   * 组（会议名单）：组长 + 组员（v0.13 S7）。受损组附加检测字段（读期派生，不落盘）：
   * leaderMissing=组长已卸载（遗留队伍）；missingMembers=已卸载组员名单（缺员标注）。
   */
  teams: {
    leader: string;
    members: string[];
    leaderMissing?: boolean;
    missingMembers?: string[];
  }[];
  activeName: string;
  /**
   * 用户级「新建会话默认角色包」名（空串 = 未设置，新建会话落内核兜底包）。
   * 与 activeName 是两个层面：activeName = 当前会话/草稿的激活角色；
   * defaultName = 只影响此后新建会话，改它不追溯已有会话。
   */
  defaultName?: string;
  /** 组员数量上限（内核常量 MAX_TEAM_MEMBERS，由宿主随 roles_loaded 下发；UI 侧禁止写死） */
  maxTeamMembers: number;
  /** 策略键面（内核 describeStrategyKeys 透传；缺省 = 旧载荷，编辑模式不可用） */
  keyface?: KeyFaceItem[];
  /**
   * 内置工具候选清单（内核 listBuiltinToolFaces 透传；缺省 = 旧载荷，disableTools 不画候选但手输仍可用）。
   * 只含内置工具非全集，UI 只作点选面板候选项，禁当封闭全集。
   */
  builtinToolFaces?: readonly BuiltinToolFaceItem[];
}

/** 内置工具面候选（宿主 BuiltinToolFaceDto 的结构镜像；webview 沙箱不直连内核） */
interface BuiltinToolFaceItem {
  readonly name: string;
  readonly group: string;
}

/** 策略键面条目（内核 StrategyKeyFace 的结构镜像：webview 沙箱不直连内核，仅类型层对齐） */
interface KeyFaceItem {
  /** 所属策略阶段（prepare / act / reflect / global） */
  stage: string;
  /** 键名（camelCase） */
  key: string;
  /** UI 控件形态：enum=下拉 / number=数字框 / text=文本框 / multi=多选 */
  kind: 'enum' | 'number' | 'text' | 'multi';
  /** 枚举可选值（kind=enum 时存在） */
  values?: readonly string[];
  /** 多选可选值（kind=multi 时存在） */
  options?: readonly string[];
  /** 数值区间（kind=number；text 时为字符长度区间） */
  range?: { min: number; max: number };
}

/** 策略阶段标题（键面分组的组头；顺序 = 键面出现序）。值是英文源键，渲染时过 l10n.t */
// @nls-keys
const STAGE_LABELS: Record<string, string> = {
  prepare: 'Before answering (Prepare)',
  act: 'While answering (Act)',
  reflect: 'After answering (Reflect)',
  global: 'Global',
};

/** 温度分组 chip 文案（值 = 英文源键，渲染时过 l10n.t） */
// @nls-keys
const TEMP_GROUP_LABELS: Record<string, string> = {
  high: 'High creativity',
  mid: 'Balanced',
  low: 'Low temperature',
};

/**
 * 初始化角色管理面板 webview 交互
 *
 * @param deps 运行时依赖（vscode 通信实例 + window + root）
 */
export function createRolesView({ vscode, window, root }: RolesViewDeps): void {
  const document = window.document;
  // id 空间隔离：查询限定在 root 容器内（设置面板合并后与 config/memory 子视图共存，
  // 各自根内都有 #list/#statBar，不做根内查询会冲突）
  const list = root.querySelector('#list') as HTMLElement;
  const statBar = root.querySelector('#statBar') as HTMLElement;

  // 「打开用户角色包目录」入口（对齐技能目录入口）
  const openDirBtn = root.querySelector<HTMLButtonElement>('#btnOpenRolePacksDir');
  if (openDirBtn) {
    openDirBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'roles_open_dir' });
    });
  }

  // 「导入 .zip 角色包」入口：交 host 统一命令（与命令面板 / 技能区共用同一处理器）
  const importBtn = root.querySelector<HTMLButtonElement>('#btnImportRolePackZip');
  if (importBtn) {
    importBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'import_asset_zip' });
    });
  }

  // 「刷新角色包列表」入口（对齐技能刷新按钮）：请求 host 重扫项目与用户角色包目录对账内存池，
  // host 完成后回发 notice（对账结果）+ roles_loaded（最新列表）
  const refreshBtn = root.querySelector<HTMLButtonElement>('#btnRefreshRolePacks');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'roles_refresh' });
    });
  }

  let activeName: string | undefined;
  /** 用户级默认角色包名（空串 = 未设置）：「默认」徽章与「设为默认 / 取消默认」动作的判据 */
  let defaultName = '';
  /** 最近一次 roles_loaded 载荷（分页渲染需 teams 等上下文；每次 render 刷新） */
  let lastData: RolesPayload | null = null;
  /** 策略键面（roles_loaded 下发；编辑表单的唯一数据源，缺省 = 编辑不可用） */
  let keyface: KeyFaceItem[] = [];
  /** 内置工具候选（roles_loaded 下发；只作 disableTools 的点选面板候选项，不设选项边界） */
  let builtinToolFaces: readonly BuiltinToolFaceItem[] = [];
  /** 当前详情弹窗数据（roles_detail_data 写入；弹窗重渲染共用） */
  let detail: {
    name: string;
    source: 'builtin' | 'user' | 'project';
    strategy?: Record<string, Record<string, unknown>>;
  } | null = null;
  /** 当前打开的详情弹窗 overlay（编辑/查看模式切换时整弹窗重建；null = 未打开） */
  let detailOverlay: HTMLElement | null = null;
  /** 「其他角色」全量数组（分页组件前端切片数据源） */
  let othersAll: RolesPayload['packs'] = [];
  /** 「其他角色」整页容器（render 时创建，renderOthersPage 每次重建防翻页叠加） */
  let othersHost = document.createElement('div');
  /** 分页条插入锚点：footer-hint 之前（在卡片列表之后、页脚提示之前；不被 render 清空 list 影响） */
  const footerHint = root.querySelector('.footer-hint') as HTMLElement | null;

  /** 分页组件 renderPage 回调：渲染「其他角色」当前页卡片（分组标题 + 卡片；空数组跳过不残留）。
   *  容器 othersHost 每次整页重建（textContent='' ）——翻页不叠加旧页卡片。 */
  function renderOthersPage(items: readonly RolePackItem[]): void {
    othersHost.textContent = '';
    if (!items || items.length === 0) return;
    othersHost.appendChild(createGroupTitle(document, l10n.t('Other roles')));
    items.forEach((p) => othersHost.appendChild(buildCard(p, lastData!)));
  }

  // 分页组件：「其他角色」全量前端分页；激活角色恒显不参与。单页自动隐藏。
  let pagerCtrl: PagerController<RolePackItem> | null = null;
  const pager = createPager<RolePackItem>({
    root,
    mountRoot: root,
    anchor: footerHint ?? undefined,
    pageSize: ROLE_PAGE_SIZE,
    renderPage: (items) => renderOthersPage(items),
    fetchPage: (page, pageSize) => {
      const start = (page - 1) * pageSize;
      pagerCtrl!.show(page, othersAll.slice(start, start + pageSize), othersAll.length);
    },
  });
  pagerCtrl = pager;

  /** 渲染角色包列表：激活角色置顶常显，其余角色分页展示（对齐 config 面板分组） */
  function render(data: RolesPayload): void {
    statBar.hidden = false;
    statBar.textContent = l10n.t('{0} roles loaded', data.packs?.length ?? 0);
    list.textContent = '';
    lastData = data;
    // 默认角色名先落（空态也要与载荷同步：清空列表不能留着上一轮的「默认」判据）
    defaultName = data.defaultName ?? '';
    // 键面随载荷刷新（内核加键自动跟随；缺省保留旧值防瞬时载荷抖动清空）
    if (data.keyface) keyface = data.keyface;
    // 工具候选同步刷新（缺省保留旧值，同键面抖动纪律）
    if (data.builtinToolFaces) builtinToolFaces = data.builtinToolFaces;
    if (!data.packs || data.packs.length === 0) {
      // 空态引导：无角色包时提示（SSOT：createEmptyState 纯函数，对齐 configView 列表级同构）
      list.appendChild(
        createEmptyState(document, {
          title: l10n.t('No role packs'),
          hint: l10n.t('Open a workspace, or install a role pack and reload'),
        }),
      );
      // 空态必须同批收敛分页态：早退不清 pager ⇒ 分页条留着上一轮页码与条数，表现为
      // 「声称有 N 条、双向可翻、永远对应空列表」的幽灵条（2026-10-26 实测：17 角色翻到
      // 第 2 页后清空 ⇒ 仍显示「第 2 / 2 页（共 16 条）」。成因不是 othersAll 被清空——
      // 早退反而不清——而是它**没被清**，fetchPage 切的是旧数组）。
      // 两行各管一件事：`othersAll` 是 lastData.packs 的派生，必随源同步（空态下它没有
      // 读取路径 ⇒ 无守门测试，MUT-6 删掉不红，保留依据是 SSOT 不是防御）；pager 收敛有
      // 守门例（rolesView.test.ts「空列表 → 分页态同批收敛」）。
      othersAll = [];
      pager.showKeepingPage([]);
      return;
    }
    activeName = data.activeName;
    // 遗留队伍置顶（异常可见性优先）：组长已卸载的组不会出现在任何角色卡片上
    // （组长卡片不存在），必须独立区块承载——标注 + 用户主动清理，宿主不静默删除
    const legacy = buildLegacyTeams(data);
    if (legacy) list.appendChild(legacy);
    // 激活角色置顶（主动可见：用户一眼看到当前定位）——恒显不参与分页
    const active = data.packs.filter((p) => p.name === activeName);
    if (active.length > 0) {
      list.appendChild(createGroupTitle(document, l10n.t('Current role')));
      active.forEach((p) => list.appendChild(buildCard(p, data)));
    }
    // 「其他角色」归口整页容器（renderOthersPage 重建，翻页不叠加）
    othersHost = document.createElement('div');
    othersHost.className = 'roles-others';
    list.appendChild(othersHost);
    // 全量交分页组件切片（防堆叠）；保页判据 = pager.showKeepingPage（roles_loaded 三触发面）
    othersAll = data.packs.filter((p) => p.name !== activeName);
    pager.showKeepingPage(othersAll);
  }

  /**
   * ② 遗留队伍区块（组长已卸载的组，检测视图置顶展示）。
   * 组长卡片不存在 → 该组无法经 buildTeamRibbon 呈现，独立区块标注「遗留」状态；
   * 「清理」按钮复用 roles_team_delete（用户主动触发，宿主不静默删用户数据）。
   * 无遗留组时不渲染（返回 null）。
   */
  function buildLegacyTeams(data: RolesPayload): HTMLElement | null {
    const legacyTeams = (data.teams ?? []).filter((t) => t.leaderMissing);
    if (legacyTeams.length === 0) return null;
    const block = document.createElement('div');
    block.className = 'legacy-teams';
    const title = document.createElement('div');
    title.className = 'legacy-teams-title';
    title.textContent = l10n.t('Orphan teams ({0})', legacyTeams.length);
    title.title = l10n.t(
      'The leader role pack of these teams no longer exists (for example, a built-in pack was tightened or a user pack was deleted). Team data is kept; clean it up once you are sure it is not needed.',
    );
    block.appendChild(title);
    for (const t of legacyTeams) {
      const row = document.createElement('div');
      row.className = 'legacy-teams-row';
      const missing = new Set(t.missingMembers ?? []);
      // 组长名按包名原样展示（组长包已卸载，无 displayName 可查）
      const memberNames = t.members
        .map((m) => {
          const label = data.packs.find((x) => x.name === m)?.displayName ?? m;
          return missing.has(m) ? l10n.t('{0} (uninstalled)', label) : label;
        })
        .join(' / ');
      const label = document.createElement('span');
      label.className = 'legacy-teams-label';
      label.textContent = l10n.t(
        'Leader "{0}" is uninstalled · members: {1}',
        t.leader,
        memberNames || l10n.t('(none)'),
      );
      const clean = document.createElement('button');
      clean.className = 'btn btn-danger legacy-teams-btn';
      clean.textContent = l10n.t('Clean up');
      clean.title = l10n.t('Delete this orphan team (removes the meeting roster record)');
      clean.addEventListener('click', () => {
        vscode.postMessage({ type: 'roles_team_delete', leader: t.leader });
      });
      row.appendChild(label);
      row.appendChild(clean);
      block.appendChild(row);
    }
    return block;
  }

  /**
   * ② 卡片级小组条（以角色包为单位组队）：卡片底部展示该角色包的队伍阵容 + 组队/编辑入口。
   * 缺省显示「暂无队伍」；组数据契约 { leader, members } 不变（复用 roles_team_save/delete）。
   */
  function buildTeamRibbon(p: RolesPayload['packs'][number], data: RolesPayload): HTMLElement {
    const ribbon = document.createElement('div');
    ribbon.className = 'team-ribbon';
    const label = document.createElement('span');
    label.className = 'team-ribbon-label';
    const leadTeam = data.teams?.find((t) => t.leader === p.name);
    if (leadTeam) {
      // 缺员标注（检测视图）：已卸载组员名后缀「（已卸载）」——保留原名单展示（不静默隐去），
      // 用户可「编辑队伍」保存即修复（弹窗仅列现存包，缺员项不勾选即剔除）
      const missing = new Set(leadTeam.missingMembers ?? []);
      const names = leadTeam.members
        .map((m) => {
          const label = data.packs.find((x) => x.name === m)?.displayName ?? m;
          return missing.has(m) ? l10n.t('{0} (uninstalled)', label) : label;
        })
        .join(' / ');
      label.textContent = l10n.t('Team: {0}', names);
      // 超限/缺员组（存量/外部数据）：内核会议消费端先截断后过滤缺员（不回补），
      // 参会计数须与该口径一致，不虚报（名单原样展示，用户可自行删减/修复）。
      const truncated = leadTeam.members.slice(0, data.maxTeamMembers);
      const active = truncated.filter((m) => !missing.has(m)).length;
      label.title =
        leadTeam.members.length > data.maxTeamMembers
          ? l10n.t(
              '{0} members join the team meeting (roster has {1}; {2} above the limit do not participate)',
              active,
              leadTeam.members.length,
              leadTeam.members.length - data.maxTeamMembers,
            )
          : l10n.t('{0} members join the team meeting (surface-level speaking)', active);
    } else {
      label.textContent = l10n.t('No team yet');
    }
    const action = document.createElement('button');
    action.className = 'btn btn-secondary team-ribbon-btn';
    action.textContent = leadTeam ? l10n.t('Edit team') : l10n.t('Create team');
    // 上限值统一取宿主下发的内核常量（两处文案口径对齐：队长 1 + 组员 ≤ maxTeamMembers）
    action.title = leadTeam
      ? l10n.t(
          'Edit team members ({0}-member limit: 1 leader + up to {1} members)',
          data.maxTeamMembers + 1,
          data.maxTeamMembers,
        )
      : l10n.t(
          'Create a team led by this role ({0}-member limit: 1 leader + up to {1} members)',
          data.maxTeamMembers + 1,
          data.maxTeamMembers,
        );
    action.addEventListener('click', () => launchTeamModal(p, data));
    ribbon.appendChild(label);
    ribbon.appendChild(action);
    return ribbon;
  }

  /**
   * ② 卡片组队弹窗（以卡片为单位）：电话本式勾选除当前队长外的所有角色
   * （最多 maxTeamMembers 名组员，上限值由宿主下发，本地不写死）。
   * 编辑既有队伍时回显已选组员；复用 roles_team_save 保存契约。
   * 默认保留「当前角色已是别队成员」的共享说明（内核当前无互斥限制，组员可复用）。
   *
   * 实现外置于 `rolesTeamModal.ts`：弹窗是自足的 DOM 构造块（输入角色包 + 名单 + 上限，
   * 输出一条消息），与视图其余部分零共享状态；本文件已逼近 max-lines 基线，故抽出。
   */
  function launchTeamModal(p: RolesPayload['packs'][number], data: RolesPayload): void {
    launchTeamModalImpl({ document, root, vscode, pack: p, data });
  }

  // ════════════════ 角色配置详情弹窗（RP-EDIT-1：键面查看与编辑）════════════════
  //
  // 数据流（方案 §2）：点卡片 → roles_detail → 宿主读 manifest 原文回发 roles_detail_data
  // → 查看模式（有啥渲染啥：声明键才出现 = 走默认，不是留空）→ 编辑模式（全键格子表单，
  // 键面驱动）→ roles_save 交宿主校验写回。内置包弹只读提示（真拒绝在宿主 extension 侧）。

  /**
   * 详情弹窗骨架（复用 team-modal 弹窗 token）：head（标题+关闭）+ body + actions。
   * 查看/编辑模式切换 = 整弹窗重建（detailOverlay 先摘后挂，防叠加）。
   */
  function mountDetailModal(body: HTMLElement, actions: HTMLElement[]): void {
    if (!detail) return;
    detailOverlay?.remove();
    const overlay = document.createElement('div');
    overlay.className = 'team-modal-overlay';
    const modal = document.createElement('div');
    modal.className = 'team-modal role-detail';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    const pack = lastData?.packs.find((p) => p.name === detail!.name);
    const title = document.createElement('span');
    title.className = 'team-modal-title';
    title.textContent = l10n.t('Role configuration · {0}', pack?.displayName ?? detail.name);
    const close = document.createElement('button');
    close.className = 'btn team-modal-close';
    close.innerHTML = getIconSvg('close', 12, 12);
    close.title = l10n.t('Close');
    close.addEventListener('click', () => {
      detailOverlay = null;
      overlay.remove();
    });
    const head = document.createElement('div');
    head.className = 'team-modal-head';
    head.appendChild(title);
    head.appendChild(close);
    modal.appendChild(head);
    modal.appendChild(body);
    const actionRow = document.createElement('div');
    actionRow.className = 'team-modal-actions';
    for (const b of actions) actionRow.appendChild(b);
    modal.appendChild(actionRow);
    // 点击遮罩空白处关闭
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) {
        detailOverlay = null;
        overlay.remove();
      }
    });
    overlay.appendChild(modal);
    root.appendChild(overlay);
    detailOverlay = overlay;
  }

  /** 以当前 detail 重挂弹窗（查看态）：声明键渲染 + 内置只读提示 / 用户包编辑入口 */
  function renderDetailView(): void {
    if (!detail) return;
    const body = document.createElement('div');
    body.className = 'role-detail-body';
    const declared = detail.strategy ?? {};
    const stageNames = Object.keys(declared).filter(
      (s) => Object.keys(declared[s] ?? {}).length > 0,
    );
    if (stageNames.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'team-modal-hint';
      empty.textContent = l10n.t(
        'This role customizes no strategy keys; everything uses the defaults.',
      );
      body.appendChild(empty);
    }
    for (const stage of stageNames) {
      const stageHead = document.createElement('div');
      stageHead.className = 'role-detail-stage';
      stageHead.textContent = l10n.t(STAGE_LABELS[stage] ?? stage);
      body.appendChild(stageHead);
      for (const [key, value] of Object.entries(declared[stage] ?? {})) {
        const meta = STRATEGY_KEY_META[key];
        const row = document.createElement('div');
        row.className = 'role-detail-row';
        // 悬停含义：meta.tip 优先；未知键兜底显示键名原文（降级安全，方案 §2）
        row.title = meta ? l10n.t(meta.tip) : l10n.t('Unrecognized strategy key: {0}', key);
        const label = document.createElement('span');
        label.className = 'role-detail-label';
        label.textContent = meta ? l10n.t(meta.label) : key;
        const val = document.createElement('span');
        val.className = 'role-detail-value';
        val.textContent = formatDetailValue(meta, value);
        row.appendChild(label);
        row.appendChild(val);
        body.appendChild(row);
      }
    }
    const actions: HTMLElement[] = [];
    // 用户级与项目级都可编辑（项目级是工作区自有文件）；仅内置包只读
    if (detail.source !== 'builtin') {
      const edit = document.createElement('button');
      edit.className = 'btn btn-primary';
      edit.textContent = l10n.t('Edit configuration');
      edit.title = l10n.t(
        'Open the full key form (blank = use the default; hover a key name for its meaning)',
      );
      edit.addEventListener('click', () => openDetailEditor());
      actions.push(edit);
    } else {
      // 内置包：只读呈现 + 指路（真拒绝在宿主 extension 侧，直接发 roles_save 也被拒）
      const hint = document.createElement('span');
      hint.className = 'team-modal-hint role-detail-readonly-hint';
      hint.textContent = l10n.t(
        'Built-in role packs are read-only here; copy it into the user role pack directory to edit',
      );
      actions.push(hint);
    }
    mountDetailModal(body, actions);
  }

  /**
   * 单键表单行：按键面 kind 构建控件（meta.control='switch' 覆盖为开关）+ 登记读取器。
   * 初值只读 manifest 原文（调用方传入），禁读装配值（防默认值固化，红线 1）。
   */
  function buildFormRow(
    face: KeyFaceItem,
    meta: StrategyKeyMetaEntry | undefined,
    initial: unknown,
    refs: { cell: StrategyFormCell; read: () => string | readonly string[] | boolean }[],
  ): HTMLElement {
    const row = document.createElement('div');
    row.className = 'role-detail-form-row';
    const kind = SWITCH_CONTROL_KEYS.has(face.key) ? 'switch' : face.kind;
    const label = document.createElement('label');
    label.className = 'role-detail-label';
    label.textContent = meta ? l10n.t(meta.label) : face.key;
    // 悬停含义：meta.tip 优先；数值键追加合法范围（来自键面 range，与内核同源）
    const rangeSuffix =
      face.range && kind === 'number'
        ? ' ' + l10n.t('(valid range {0}–{1})', face.range.min, face.range.max)
        : '';
    label.title =
      (meta ? l10n.t(meta.tip) : l10n.t('Unrecognized strategy key: {0}', face.key)) + rangeSuffix;
    row.appendChild(label);

    if (kind === 'enum') {
      const sel = document.createElement('select');
      const emptyOpt = document.createElement('option');
      emptyOpt.value = '';
      emptyOpt.textContent = l10n.t('Blank (use the default)');
      sel.appendChild(emptyOpt);
      for (const v of face.values ?? []) {
        const opt = document.createElement('option');
        opt.value = v;
        opt.textContent = meta?.valueLabels?.[v] ? l10n.t(meta.valueLabels[v]) : v;
        sel.appendChild(opt);
      }
      sel.value = initial === undefined || initial === null ? '' : String(initial);
      // 原文越界值不在枚举内 → 追加展示原文选项，防「回填即改值」（保真）
      if (sel.value === '' && initial !== undefined && initial !== null) {
        const rawOpt = document.createElement('option');
        rawOpt.value = String(initial);
        rawOpt.textContent = l10n.t('{0} (raw value)', String(initial));
        sel.appendChild(rawOpt);
        sel.value = String(initial);
      }
      refs.push({
        cell: { stage: face.stage, key: face.key, kind: 'enum', raw: '' },
        read: () => sel.value,
      });
      row.appendChild(sel);
      return row;
    }
    if (kind === 'number') {
      const input = document.createElement('input');
      input.type = 'number';
      // 区间属性来自键面（内核 describeStrategyKeys 折算过 0 哨兵），UI 不另写死
      if (face.range) {
        input.min = String(face.range.min);
        input.max = String(face.range.max);
        input.step = face.key === 'temperature' ? '0.1' : '1';
      }
      input.placeholder = l10n.t('Blank = use default');
      input.title = (meta ? l10n.t(meta.tip) : '') + rangeSuffix;
      if (typeof initial === 'number') input.value = String(initial);
      refs.push({
        cell: { stage: face.stage, key: face.key, kind: 'number', raw: '' },
        read: () => input.value,
      });
      row.appendChild(input);
      return row;
    }
    if (kind === 'multi') {
      const wrap = document.createElement('div');
      wrap.className = 'role-detail-multi';
      // askOn 初值兼容两种形态：单枚举字符串或组合数组（isAskOn 双形态）
      const selected = new Set(
        Array.isArray(initial)
          ? initial.map(String)
          : typeof initial === 'string' && initial !== ''
            ? [initial]
            : [],
      );
      for (const opt of face.options ?? []) {
        const item = document.createElement('label');
        item.className = 'role-detail-check';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.value = opt;
        cb.checked = selected.has(opt);
        const txt = document.createElement('span');
        txt.textContent = meta?.optionLabels?.[opt] ? l10n.t(meta.optionLabels[opt]) : opt;
        item.appendChild(cb);
        item.appendChild(txt);
        wrap.appendChild(item);
      }
      refs.push({
        cell: { stage: face.stage, key: face.key, kind: 'multi', raw: [] },
        read: () =>
          Array.from(wrap.querySelectorAll('input:checked')).map(
            (el) => (el as HTMLInputElement).value,
          ),
      });
      row.appendChild(wrap);
      return row;
    }
    if (kind === 'text') {
      const input = document.createElement('input');
      input.type = 'text';
      input.placeholder = l10n.t('Blank = use default');
      input.title = meta ? l10n.t(meta.tip) : face.key;
      if (typeof initial === 'string') input.value = initial;
      refs.push({
        cell: { stage: face.stage, key: face.key, kind: 'text', raw: '' },
        read: () => input.value,
      });
      // 内置工具候选点选面板：只给 disableTools 挂（工具名开放集，面板仅便捷填名、不设边界）。
      // 其余 text 键（如 summaryFocus）是自由文本，挂工具清单反而误导。
      // 输入框先入 DOM 再建面板——面板的初值/回写都以 input.value（唯一真源）为准。
      row.appendChild(input);
      if (face.key === 'disableTools' && builtinToolFaces.length > 0) {
        // 分组标题复用 disableGroups 的 optionLabels（同一组名 → 同一本地化文案，禁另写映射）
        const groupLabel = (group: string): string => {
          const opt = STRATEGY_KEY_META['disableGroups']?.optionLabels?.[group];
          return opt ? l10n.t(opt) : group;
        };
        appendToolPicker(document, row, input, builtinToolFaces, groupLabel);
      }
      return row;
    }
    // switch（selfReview 布尔数字语义）：勾选 = 写 1；未勾 = 不写入（默认 0=关，同语义不固化 0）。
    // 原文正整数（3、5…）内核归一为 1，回显按开处理，保存后归一落盘。
    const toggle = document.createElement('label');
    toggle.className = 'role-detail-check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = typeof initial === 'number' && initial > 0;
    const txt = document.createElement('span');
    txt.textContent = l10n.t('On');
    toggle.appendChild(cb);
    toggle.appendChild(txt);
    refs.push({
      cell: { stage: face.stage, key: face.key, kind: 'switch', raw: false },
      read: () => cb.checked,
    });
    row.appendChild(toggle);
    return row;
  }

  /** 编辑模式：全键格子表单（键面驱动，宿主零清单）；键面未覆盖的原文键保存时原样并入 */
  function openDetailEditor(): void {
    if (!detail) return;
    // 键面未下发（旧载荷/时序未到）→ 编辑不可用，不给假表单（静默失败防线）
    if (keyface.length === 0) return;
    const refs: { cell: StrategyFormCell; read: () => string | readonly string[] | boolean }[] = [];
    const body = document.createElement('div');
    body.className = 'role-detail-body';
    // 键面未覆盖的原文键（内核新键宿主未升级 / 未知键）→ preserved，保存时原样并入（透明保真）
    const preserved: Record<string, Record<string, unknown>> = {};
    for (const [stage, kv] of Object.entries(detail.strategy ?? {})) {
      for (const [key, v] of Object.entries(kv)) {
        if (!keyface.some((f) => f.stage === stage && f.key === key)) {
          (preserved[stage] ??= {})[key] = v;
        }
      }
    }
    // 按键面阶段顺序分组渲染（阶段序 = 内核 STRATEGY_KEY_RULES 序）
    const stages = [...new Set(keyface.map((f) => f.stage))];
    for (const stage of stages) {
      const stageHead = document.createElement('div');
      stageHead.className = 'role-detail-stage';
      stageHead.textContent = l10n.t(STAGE_LABELS[stage] ?? stage);
      body.appendChild(stageHead);
      for (const face of keyface.filter((f) => f.stage === stage)) {
        const initial = detail.strategy?.[stage]?.[face.key];
        body.appendChild(buildFormRow(face, STRATEGY_KEY_META[face.key], initial, refs));
      }
    }
    const hint = document.createElement('div');
    hint.className = 'team-modal-hint';
    hint.textContent = l10n.t(
      'Keys left blank are not written (= use the default); hover a key name for its meaning.',
    );
    body.appendChild(hint);
    const save = document.createElement('button');
    save.className = 'btn btn-primary';
    save.textContent = l10n.t('Save');
    save.title = l10n.t(
      'After validation, write back to the manifest source (only the strategy section is replaced; other fields are preserved)',
    );
    save.addEventListener('click', () => {
      // 收集：DOM 读取薄封装 → 纯函数收集（空格子不写入）；弹窗保持打开——
      // 成功 → 宿主回发 roles_detail_data 切回查看态；失败 → notice 留在编辑态
      const cells = refs.map(({ cell, read }) => ({ ...cell, raw: read() }));
      const strategy = collectStrategyFromForm(cells, preserved);
      vscode.postMessage({ type: 'roles_save', name: detail!.name, strategy });
    });
    const cancel = document.createElement('button');
    cancel.className = 'btn btn-secondary';
    cancel.textContent = l10n.t('Cancel');
    cancel.title = l10n.t('Discard changes and return to view mode (nothing is written)');
    cancel.addEventListener('click', () => renderDetailView());
    mountDetailModal(body, [save, cancel]);
  }

  /**
   * 构建单个角色包卡片（紧凑堆叠布局）
   *
   * 布局结构（三层分类法）：
   *   - 顶部标题行（一级直面）：图标 + 名称 + 当前/兜底标签 + 操作按钮
   *   - 中部信息区（次级信息）：描述 + 能力标签 + 策略指示器 + 组员标注
   *   - 卡片级小组条（二级信息）：队伍阵容 + 创建/编辑队伍入口
   *   - 底部折叠区（专家挖掘）：性格特征 + 版本号
   */
  function buildCard(p: RolesPayload['packs'][number], data: RolesPayload): HTMLElement {
    const card = document.createElement('div');
    card.className = 'card' + (p.name === activeName ? ' active' : '');

    // ===== 顶部标题行（一级直面）=====
    const header = document.createElement('div');
    header.className = 'card-header';

    // 卡片图标：角色显示名首字（紧凑尺寸 24x24）
    const icon = document.createElement('div');
    icon.className = 'role-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = p.displayName.charAt(0);
    header.appendChild(icon);

    // 角色名 + 当前标签
    const nameEl = document.createElement('span');
    nameEl.className = 'card-name';
    nameEl.textContent = p.displayName;
    header.appendChild(nameEl);

    // 来源徽章（对齐技能层徽章）：用户/项目级角色包标来源，内置不标（内置为默认）
    if (p.source === 'user' || p.source === 'project') {
      const isProject = p.source === 'project';
      const srcBadge = document.createElement('span');
      srcBadge.className = `badge ${isProject ? 'badge-source-project' : 'badge-source-user'}`;
      srcBadge.textContent = isProject ? l10n.t('Project') : l10n.t('User');
      srcBadge.title = isProject
        ? l10n.t(
            'Project-level role pack: lives in <workspace>/.memora/role-packs, ships with the repository, editable',
          )
        : l10n.t('User role pack: lives in the user role pack directory, editable');
      header.appendChild(srcBadge);
    }

    // 状态徽章（当前 / 默认）与操作按钮外置（语义边界集中在 helpers/roleCardActions）
    const controlDeps: RoleCardControlDeps = {
      document,
      post: (msg) => vscode.postMessage(msg),
      activeName,
      defaultName,
    };
    appendRoleStateBadges(controlDeps, header, p);
    // 操作按钮（右侧，margin-left: auto）
    const actions = document.createElement('div');
    actions.className = 'card-actions';
    appendRoleCardActions(controlDeps, actions, p);
    header.appendChild(actions);
    card.appendChild(header);

    // ===== 中部信息区（次级信息）=====
    const info = document.createElement('div');
    info.className = 'card-info';

    // 定位描述（manifest.description，可选，2 行截断）
    if (p.description) {
      const desc = document.createElement('div');
      desc.className = 'card-detail';
      desc.textContent = p.description;
      info.appendChild(desc);
    }

    // 能力面三态 chip（判定已在 host 唯一出口完成；`list` 与 `all` / `residentOnly` 各有文案）
    appendCapabilityChips(document, info, p.capabilityState);

    // 策略指示器 + 兜底定位（紧凑单行）：完整工具/自动执行/平衡等策略 chips + 「系统兜底」chip（isFallback）
    if (p.strategyHint || p.isFallback) {
      const strategy = document.createElement('div');
      strategy.className = 'role-strategy';
      const hint = p.strategyHint;

      // 「全部工具」只陈述一次（SETTINGS-CHIP-DUP-1）：能力面 chip（上方 .cap-chips，与输入区
      // 能力徽章同源）在 kind=all 时给出的正是同一句「全部工具」。角色包未声明白名单时
      // toolReadonly 必为 full，两枚同文案 chip 并排 = 同一件事说两遍（真机读成「叠字」）。
      // ⇒ 默认态（full 且能力面 all）不渲染；readonly 与能力面**不同**维度，照常保留。
      const redundantFull = hint?.toolReadonly === 'full' && p.capabilityState.kind === 'all';
      if (hint?.toolReadonly && !redundantFull) {
        const chip = document.createElement('span');
        chip.className =
          'strategy-chip ' + (hint.toolReadonly === 'readonly' ? 'readonly' : 'full');
        chip.textContent =
          hint.toolReadonly === 'readonly' ? l10n.t('Read-only mode') : l10n.t('All tools');
        strategy.appendChild(chip);
      }
      if (hint?.tempGroup) {
        const chip = document.createElement('span');
        chip.className = 'strategy-chip temp-' + hint.tempGroup;
        chip.textContent = l10n.t(TEMP_GROUP_LABELS[hint.tempGroup] ?? hint.tempGroup);
        strategy.appendChild(chip);
      }
      if (hint?.reasoningMode) {
        const chip = document.createElement('span');
        chip.className = 'strategy-chip reasoning-' + hint.reasoningMode;
        chip.textContent =
          hint.reasoningMode === 'auto'
            ? l10n.t('Automatic reasoning')
            : l10n.t('Manual reasoning');
        strategy.appendChild(chip);
      }
      if (hint?.summaryFocus) {
        const chip = document.createElement('span');
        chip.className = 'strategy-chip';
        chip.textContent = l10n.t('Focus: {0}', hint.summaryFocus);
        strategy.appendChild(chip);
      }
      if (hint?.outputLimit && hint.outputLimit > 0) {
        const chip = document.createElement('span');
        chip.className = 'strategy-chip output-limit';
        chip.textContent = l10n.t('Output limit: {0}k', hint.outputLimit);
        strategy.appendChild(chip);
      }
      // 兜底契约包定位（能力标签区）：以 chip 呈现系统兜底，
      // 替代描述区的长开发说明（manifest.description 已精简，机制说明移入 title）
      if (p.isFallback) {
        const chip = document.createElement('span');
        chip.className = 'strategy-chip fallback';
        chip.textContent = l10n.t('System fallback');
        chip.title = l10n.t(
          'Kernel fallback contract pack (BUILTIN_FALLBACK_PACK): a domain-neutral general assistant; the name is locked, it is built in and cannot be deleted, and it is validated at build time',
        );
        strategy.appendChild(chip);
      }

      if (strategy.children.length > 0) {
        info.appendChild(strategy);
      }
    }

    card.appendChild(info);

    // ② 卡片级小组条（队伍状态 + 组队入口；组长侧队伍展示，组员侧不感知被引用）
    card.appendChild(buildTeamRibbon(p, data));

    // ===== 健康区（manifest 校验问题，镜像技能徽章模式）=====
    // error=不可装载/特性缺失（红徽章）；warning=可装载但提示（黄徽章）；问题列表默认折叠展开
    if (p.issues && p.issues.length > 0) {
      const hasError = p.issues.some((i) => i.level === 'error');
      const hasWarn = p.issues.some((i) => i.level === 'warning');
      const health = document.createElement('div');
      health.className = 'role-health';
      const badge = document.createElement('span');
      badge.className = `role-health-badge ${hasError ? 'health-error' : hasWarn ? 'health-warn' : ''}`;
      badge.textContent = hasError ? l10n.t('Invalid configuration') : l10n.t('Can be improved');
      health.appendChild(badge);
      const list = document.createElement('ul');
      list.className = 'role-problems';
      p.issues.forEach((i) => {
        const li = document.createElement('li');
        li.className = `prob-${i.level}`;
        li.textContent = i.message;
        list.appendChild(li);
      });
      health.appendChild(list);
      card.appendChild(health);
    }

    // ===== 底部折叠区（专家挖掘）=====
    const hasTraits = p.traits && Object.keys(p.traits).length > 0;
    const hasVersion = !!p.version;

    if (hasTraits || hasVersion) {
      const details = document.createElement('details');
      details.className = 'card-details';

      const summary = document.createElement('summary');
      summary.textContent = l10n.t('Details');
      details.appendChild(summary);

      const content = document.createElement('div');
      content.className = 'details-content';

      // 性格特征 (Traits)
      if (hasTraits) {
        const traits = document.createElement('div');
        traits.className = 'role-traits';
        Object.entries(p.traits!).forEach(([key, value]) => {
          const trait = document.createElement('div');
          trait.className = 'trait';
          const label = document.createElement('span');
          label.className = 'trait-label';
          label.textContent = traitLabel(key);
          const bar = document.createElement('div');
          bar.className = 'trait-bar';
          const fill = document.createElement('div');
          fill.className = 'trait-fill';
          fill.style.width = `${Math.round(value * 100)}%`;
          fill.title = `${label.textContent}: ${value.toFixed(2)}`;
          bar.appendChild(fill);
          trait.appendChild(label);
          trait.appendChild(bar);
          traits.appendChild(trait);
        });
        content.appendChild(traits);
      }

      // 版本号
      if (hasVersion) {
        const ver = document.createElement('div');
        ver.className = 'card-version';
        ver.textContent = `v${p.version}`;
        content.appendChild(ver);
      }

      details.appendChild(content);
      card.appendChild(details);
    }

    // 点击卡片空白区打开配置详情（RP-EDIT-1）：按钮/输入/折叠区等交互元素除外（交给各自行为）
    card.classList.add('roles-card-clickable');
    card.addEventListener('click', (ev) => {
      const t = ev.target as HTMLElement;
      if (t.closest('button, input, select, textarea, label, a, summary')) return;
      vscode.postMessage({ type: 'roles_detail', name: p.name });
    });
    // 键盘可达（ROLES-KEYBOARD-A11Y-1）：卡片进 Tab 序列，Enter 等价于点空白区。
    // 不设 role="button"——卡内含 <details>/按钮，button 内嵌可交互元素属非法规 ARIA；
    // 只响应源自卡片自身的事件：焦点落在内部 summary/按钮上时，Enter 归它们（原生行为）。
    card.tabIndex = 0;
    card.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' || ev.target !== card) return;
      ev.preventDefault();
      vscode.postMessage({ type: 'roles_detail', name: p.name });
    });

    return card;
  }

  // 消息接收：roles_loaded 渲染列表 + roles_detail_data 驱动详情弹窗
  window.addEventListener('message', (event: MessageEvent<ExtensionToWebviewMessage>) => {
    const msg = event.data;
    if (msg.type === 'roles_loaded') render(msg);
    // 详情数据：更新 detail 后无条件重挂弹窗——roles_detail_data 只有两个发送点：
    // ① roles_detail 应答（用户点卡片，此时弹窗未开 → 首挂查看态）；
    // ② roles_save 成功回发（弹窗必然开着 → 先摘后挂回显新原文）。
    // mountDetailModal 幂等（detailOverlay?.remove()），两场景同函数通吃；
    // 若判「弹窗已开才重挂」，场景①永远不弹（详情/编辑功能整体不可达）。
    if (msg.type === 'roles_detail_data') {
      detail = { name: msg.name, source: msg.source, strategy: msg.strategy };
      renderDetailView();
    }
  });
}

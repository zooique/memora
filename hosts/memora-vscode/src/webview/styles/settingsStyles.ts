/**
 * 设置面板样式 — 聚合各子视图（记忆 / 角色 / 大模型 / 技能 / MCP / 安全 / 作品和规则 /
 * 常规 / 远程控制）+ 选项卡栏（页签清单唯一真源 = `shared/settingsTabs.ts`）
 *
 * 设计（对齐 ITCSS + tokens.ts 单一真理源）：
 *   - 设计令牌由 tokens.ts 单一真理源提供，本文件内嵌一次，五个子视图样式不再各自内嵌；
 *   - 共享的 body 基础规则在本文件定义（五个子视图共用，勿在各子视图重复定义）；
 *   - 子视图样式（rolesStyles / configStyles / memoryStyles / skillsStyles / mcpStyles / worksStyles）各自以
 *     #roles-root / #config-root / #memory-root / #skills-root / #mcp-root / #works-root 前缀限定，与选项卡栏
 *     共享类名（.header 等）靠根容器前缀隔离，避免串扰；安全页样式无独立文件、直接内嵌于本文件
 *     （历史形态，.security-* 为全局选择符，新增子视图勿再效仿之——按 root 分文件才是架构）；
 *   - 选项卡栏：等宽按钮 + 激活态 accent 高亮，低扰不抢内容层级。
 */
import { tokens } from './tokens.js';
import { rolesStyles } from './rolesStyles.js';
import { configStyles } from './configStyles.js';
import { memoryStyles } from './memoryStyles.js';
import { skillsStyles } from './skillsStyles.js';
import { mcpStyles } from './mcpStyles.js';
import { worksStyles } from './worksStyles.js';
import { generalStyles } from './generalStyles.js';
import { remoteStyles } from './remoteStyles.js';
import { permissionsStyles } from './permissionsStyles.js';

export const settingsStyles = `
  ${tokens}

  /* ============ Base：元素级基础（四个子视图共享 body 规则） ============ */
  body {
    font-family: var(--font-ui, system-ui, -apple-system, sans-serif);
    margin: 0; box-sizing: border-box;
    font-size: var(--font-base, 13px);
    color: var(--text-primary, #cccccc);
    background: var(--surface-page, #1e1e1e);
  }

  /* 设置页内容列（SETTINGS-WIDE-1 · 2026-12-20）：设置面板改驻编辑器标签页后宽度富裕，
   * 但「拉满」在宽区是反向的伤——卡片/输入横跨 1500px、标签与它的输入隔半个屏幕、长帮助
   * 文案一行 60+ 字。故整页收一条阅读列宽并居中；列宽与配置弹窗同引一个令牌（弹窗与内容列
   * 等宽）。max-width 只封顶不撑宽：面板被拖到极窄时自然回落 100%，不设 min-width ⇒
   * 永不产生横向滚动（narrowWidthGuard 的判据同源）。 */
  .tab-panel { max-width: var(--settings-col-w); margin-inline: auto; }

  /* ============ Components：全局通知 toast（settingsPanel→notice · UI-TOAST-1 三面收口） ============ */
  .settings-toast {
    position: fixed; left: 50%; bottom: 14px; transform: translateX(-50%);
    max-width: 88%; padding: var(--sp-2, 6px) var(--sp-4, 10px);
    font-size: var(--font-sm, 11px); line-height: var(--lh-tight);
    border-radius: var(--radius, 6px);
    background: var(--surface-card, #252526); color: var(--text-primary, #cccccc);
    border: var(--line-solid);
    box-shadow: var(--shadow-toast);
    opacity: 0; pointer-events: none; transition: opacity var(--dur-med) ease;
    /* z 层 = --z-bar（语义「输入区与 toast」档）：低于全屏遮罩 --z-overlay ⇒ 模态
     * （config 弹窗等）在场时 toast 不盖遮罩。此前误用 z-overlay（2026-10-24 订正，
     * UI-TOAST-1）：toast 是轻量浮层，不该站在模态层之上。 */
    z-index: var(--z-bar);
  }
  .settings-toast.show { opacity: 1; }
  .settings-toast.error { background: var(--feedback-error-toast-bg); color: var(--text-error, #f14c4c); border-color: var(--feedback-error-toast-border); }

  /* ============ Components：选项卡栏 ============ */
  /* 页签贴内容宽（SETTINGS-WIDE-1）：flex:1 是侧栏时代的「挤得下就均分」，在编辑器区会把
   * 9 个页签拉成 9 个 ~170px 大按钮、离内容列左右不一。改贴内容 + 允许换行（面板拖窄时折行
   * 而不是横向溢出），并以居中与下方内容列对齐。 */
  .tabs {
    display: flex;
    gap: var(--sp-1, 4px);
    padding: var(--sp-2, 6px) var(--sp-3, 8px);
    border-bottom: var(--line-solid);
    background: var(--surface-sidebar);
    flex-wrap: wrap;
    justify-content: center;
  }
  .tab-btn {
    flex: 0 0 auto;
    padding: var(--sp-2, 6px) var(--sp-3, 8px);
    font-size: var(--font-md, 12px);
    color: var(--text-secondary, #9aa0a6);
    background: transparent;
    border: none;
    border-radius: var(--radius, 6px);
    cursor: pointer;
    white-space: nowrap;
  }
  .tab-btn:hover { background: var(--surface-hover, rgba(128,128,128,.2)); }
  .tab-btn.active {
    color: var(--accent-foreground, #ffffff);
    background: var(--accent, #0e639c);
  }

  /* ============ Components：通用按钮变体 ============
   * 设置面板按钮形态单一真理源：primary / secondary / danger / ghost 四种变体，不一致即 SSOT 违规。
   * ITCSS 分层：变体=class 层；布局性差异（如 memory 政区按钮 flex:1）由具体子视图覆盖，不混入基类。 */
  .tab-panel .btn {
    padding: var(--sp-2, 6px) var(--sp-5, 12px);
    border-radius: var(--radius, 6px);
    border: none;
    cursor: pointer;
    background: var(--accent, #0e639c);
    color: var(--accent-foreground, #ffffff);
    font-size: var(--font-md, 12px);
  }
  .tab-panel .btn-secondary {
    background: var(--btn-secondary-bg);
    color: var(--btn-secondary-fg);
  }
  .tab-panel .btn-danger {
    background: var(--btn-danger-bg);
    color: var(--accent-foreground, #ffffff);
  }
  .tab-panel .btn:disabled {
    opacity: var(--op-3);
    cursor: not-allowed;
  }
  .tab-panel .btn-ghost {
    background: var(--btn-secondary-bg);
    color: var(--btn-secondary-fg);
    padding: var(--sp-2, 6px) var(--sp-5, 12px);
    font-size: var(--font-md, 12px);
  }
  .tab-panel .btn-ghost:hover {
    background: var(--accent-bg-hover);
    color: var(--text-primary, #cccccc);
  }

  /* ============ Components：通用卡片/徽章/空态/chip ============
   * roles/config/memory/skills 共用的单一真理源（与按钮同理）。
   * 布局/对齐差异由各子视图 context 覆盖，不混入基类。 */
  .tab-panel .card {
    display: flex;
    gap: var(--sp-3, 8px);
    padding: var(--sp-4, 10px);
    margin-bottom: var(--sp-3, 8px);
    border: var(--line-solid);
    border-radius: var(--radius-lg, 8px);
    background: var(--surface-sidebar);
  }
  .tab-panel .card.active {
    border-color: var(--accent, #0e639c);
  }
  #roles-root .badge, #config-root .badge {
    font-size: var(--font-sm, 11px);
    padding: var(--sp-hair, 1px) var(--sp-2, 6px);
    border-radius: var(--radius-pill, 999px);
    background: var(--accent, #0e639c);
    color: var(--accent-foreground, #ffffff);
    margin-left: var(--sp-1, 4px);
  }
  /* 用户角色包来源徽章：区别于激活「当前」徽章（accent 蓝），用户来源用中性格调 */
  #roles-root .badge.badge-source-user {
    background: var(--tag-bg, rgba(90, 93, 94, 0.31));
    color: var(--tag-fg, #cccccc);
  }
  /* 项目级角色包来源徽章：与技能页项目来源同色（--skill-project-accent） */
  #roles-root .badge.badge-source-project {
    background: var(--tag-bg, rgba(90, 93, 94, 0.31));
    color: var(--skill-project-accent);
  }
  /* 角色区头部操作组（「打开目录」按钮，对齐技能区 header-actions） */
  #roles-root .header-actions {
    display: flex;
    gap: var(--sp-2, 6px);
  }
  #roles-root .btn-icon-solo {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: var(--sp-2, 6px);
  }
  #roles-root .btn-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: currentColor;
  }
  #roles-root .empty-state, #memory-root .empty-state, #config-root .empty-state {
    text-align: center;
    padding: var(--sp-8, 24px) var(--sp-5, 12px);
    color: var(--text-secondary, #9aa0a6);
  }
  #roles-root .empty-title, #memory-root .empty-title, #config-root .empty-title {
    font-size: var(--font-lg, 14px);
    font-weight: 600;
    color: var(--text-primary, #cccccc);
    margin-bottom: var(--sp-2, 6px);
  }
  #roles-root .empty-hint, #memory-root .empty-hint, #config-root .empty-hint {
    font-size: var(--font-md, 12px);
  }
  /* Chip：小胶囊标签（cap-chip 形态） */
  #roles-root .cap-chip {
    display: inline-block;
    padding: var(--sp-hair, 1px) var(--sp-2, 6px);
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
    background: var(--surface-hover, rgba(128,128,128,.2));
    border-radius: var(--radius-pill, 999px);
    white-space: nowrap;
    user-select: none;
  }
  /* 状态 chip 变体：表示「能力面三态」而非某个能力项 —— 虚线边 + 透明底，与能力名 chip 区分 */
  #roles-root .cap-chip--state {
    background: transparent;
    border: var(--sp-hair, 1px) dashed var(--text-secondary, #9aa0a6);
  }
  /* Hint：居中占位提示（roles/memory/config 共用；skills 为带 code 的说明文字、语义不同不并入） */
  #roles-root .hint, #memory-root .hint, #config-root .hint {
    text-align: center;
    color: var(--text-secondary, #9aa0a6);
    padding: var(--sp-6, 16px);
    font-size: var(--font-md, 12px);
  }
  /* FooterHint：列表底部说明脚注（roles/memory 共用）
   * 字号取 --font-sm（11px）：这两条是最长的说明句（roles 那条尤其），10px 读不动。
   * 只动本规则，不改 --font-xs 令牌本身——令牌另有 129 处消费（时间戳/徽章/diff 行），
   * 抬令牌等于同时重排整个信息层级。 */
  #roles-root .footer-hint, #memory-root .footer-hint {
    padding: var(--sp-3, 8px) var(--sp-5, 12px);
    font-size: var(--font-sm, 11px);
    color: var(--text-secondary, #9aa0a6);
    border-top: var(--line-solid);
    text-align: center;
  }

  /* ============ Utilities：加载态指示器（状态四态） ============ */
  /* 与空态 .hint 区分：带旋转 spinner 图标 + 左侧细边框，让用户一眼识别「在加载」而非「无数据」 */
  .loading-hint {
    display: flex;
    align-items: center;
    gap: var(--sp-2, 6px);
    padding: var(--sp-3, 8px) var(--sp-4, 10px);
    font-size: var(--font-sm, 11px);
    color: var(--text-secondary, #9aa0a6);
    border-left: 2px solid var(--accent, #0e639c);
    background: var(--feedback-info-bg);
    border-radius: 0 var(--radius, 6px) var(--radius, 6px) 0;
    margin: 0;
  }
  .loading-hint::before {
    content: '';
    display: inline-block;
    width: var(--icon-2xs); height: var(--icon-2xs);
    border: var(--line-solid-mid);
    border-top-color: var(--accent, #0e639c);
    border-radius: 50%;
    animation: loadingSpin var(--dur-spin) linear infinite;
    flex-shrink: 0;
  }
  @keyframes loadingSpin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) {
    .loading-hint::before { animation: none; }
  }

  ${rolesStyles}
  ${configStyles}
  ${memoryStyles}
  ${skillsStyles}
  ${mcpStyles}
  ${worksStyles}
  ${generalStyles}
  ${remoteStyles}
  ${permissionsStyles}

  /* ============ Security：安全子视图（写入审批） ============ */
  #security-root { padding: var(--sp-3, 8px); }
  /* 页头：历史形态用全局 .security-* 选择符，.header 一直没被 root 接管 ⇒ 裸 h2
     按浏览器默认字号 / 外边距渲染。只补对齐与字号，不加分隔线——本页视觉语言与其余页
     的 border-bottom 页头不同，勿顺手对齐成同一形态。 */
  #security-root .header {
    display: flex;
    align-items: center;
    gap: var(--sp-2, 6px);
    margin-bottom: var(--sp-3, 8px);
  }
  #security-root .header h2 { margin: 0; font-size: var(--font-lg, 14px); }
  .security-section { margin-top: var(--sp-3, 8px); }
  .security-item {
    /* 卡片外壳语言对齐记忆/技能/角色卡（单一真理源）：surface-sidebar + border .4 + margin-bottom 间距；
       不用 surface-hover（会漏同步） */
    padding: var(--sp-3, 8px) var(--sp-4, 10px);
    margin-bottom: var(--sp-2, 6px);
    border: var(--line-solid);
    border-radius: var(--radius, 6px);
    background: var(--surface-sidebar);
  }
  .security-item-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: var(--sp-2, 6px);
  }
  .security-label { font-size: var(--font-md, 12px); font-weight: 600; color: var(--text-primary); }
  .security-desc { font-size: var(--font-sm, 11px); color: var(--text-secondary); margin: 0; line-height: var(--lh-snug); }
  .security-status { margin-top: var(--sp-2, 6px); font-size: var(--font-sm, 11px); color: var(--text-secondary); }
  /* 「恢复初始状态」失败提示：错误态走反馈错误令牌（与 config key-hint.err 同源） */
  .security-reset-hint.security-reset-error { color: var(--feedback-error-fg); }
  /* hint 是 span（行内），不块级化则 margin-top 失效、提示会挤在按钮旁边而非下方 */
  .security-reset-hint { display: block; }
  /* 危险动作按钮与说明文字拉开一档（贴着 desc 显得挤，真机观感反馈） */
  .security-reset-btn { margin-top: var(--sp-3, 8px); }
  /* 执行中禁用态：按钮降透明度 + 禁指针（防重复点击连发清理） */
  .security-reset-btn[disabled] { opacity: var(--op-6); pointer-events: none; }

  /* 白名单额外路径 */
  .allowed-paths-list { list-style: none; margin: var(--sp-2, 6px) 0 0; padding: 0; }
  .allowed-path-row {
    display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2, 6px);
    padding: var(--sp-1, 4px) var(--sp-2, 6px);
    border: var(--line-solid);
    border-radius: var(--radius-sm, 2px);
    margin-bottom: var(--sp-1, 4px);
    background: var(--surface-sidebar, #252526);
  }
  .allowed-path-base { color: var(--text-secondary); font-style: italic; }
  .allowed-path-text { font-size: var(--font-sm, 11px); color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .allowed-path-tag { font-size: var(--font-xs, 10px); color: var(--text-secondary); flex-shrink: 0; margin-left: var(--sp-2, 6px); }
  /* 移除按钮：行内图标操作复用 .btn-ghost 基类；hover 保留危险红（语义差异 context 覆盖） */
  .allowed-path-remove { flex-shrink: 0; }
  /* 安全面板内联图标容器（与 #roles-root / #skills-root 同模式：各 root 自带 .btn-icon；
   * 图标语言唯一 = icons.ts 柔和线条 SVG） */
  #security-root .btn-icon { display: inline-flex; align-items: center; justify-content: center; color: currentColor; }
  #security-root .btn-icon svg { display: block; }
  .allowed-path-remove:hover { color: var(--text-error, #f14c4c); border-color: var(--text-error, #f14c4c); }
  .allowed-paths-add { display: flex; gap: var(--sp-2, 6px); margin-top: var(--sp-2, 6px); }
  .allowed-paths-input {
    flex: 1; min-width: 0; padding: var(--sp-1, 4px) var(--sp-2, 6px);
    border: var(--line-solid); border-radius: var(--radius-sm, 2px);
    background: var(--surface-input, #3c3c3c); color: var(--text-primary); font-size: var(--font-sm, 11px);
  }
  /* 网页搜索引擎下拉：与路径输入同视觉语言 */
  .security-select {
    margin-top: var(--sp-2, 6px); padding: var(--sp-1, 4px) var(--sp-2, 6px);
    border: var(--line-solid); border-radius: var(--radius-sm, 2px);
    background: var(--surface-input, #3c3c3c); color: var(--text-primary); font-size: var(--font-sm, 11px);
    max-width: var(--dim-xl);
  }
  .security-select option { background: var(--surface-sidebar, #252526); }

  /* Toggle Switch（写入二次确认开关） */
  .toggle-switch { position: relative; display: inline-block; width: var(--dim-sm); height: var(--sq-md, 22px); }
  .toggle-switch input { opacity: 0; width: 0; height: 0; }
  .toggle-slider {
    position: absolute; cursor: pointer; inset: 0;
    background-color: var(--border-panel, rgba(128,128,128,.4));
    transition: var(--dur-open);
    /* 40×22 轨道的胶囊形态：--radius-pill（999px）经 CSS 半径 clamp 后与原 22px 渲染完全一致 */
    border-radius: var(--radius-pill, 999px);
  }
  .toggle-slider:before {
    position: absolute; content: ""; height: var(--sq-xs, 16px); width: var(--sq-xs, 16px); left: 3px; bottom: 3px;
    background-color: white; transition: var(--dur-open); border-radius: 50%;
  }
  .toggle-switch input:checked + .toggle-slider { background-color: var(--accent, #0e639c); }
  .toggle-switch input:checked + .toggle-slider:before { transform: translateX(18px); }
  .toggle-switch input:focus-visible + .toggle-slider { outline: 2px solid var(--border-focus, #0e639c); outline-offset: 2px; }

  /* ============ Pager：通用分页条（记忆/技能/角色包三子视图共用） ============
     组件自含 DOM + 单页自动隐藏（小数据量不暴露无意义分页 UI）；按钮禁用态灰化。 */
  .pager-bar {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--sp-3, 8px);
    margin: var(--sp-3, 8px) 0;
    padding: var(--sp-2, 6px) var(--sp-3, 8px);
  }
  .pager-btn {
    font-size: var(--font-sm, 11px);
    padding: var(--sp-1, 4px) var(--sp-3, 8px);
    border-radius: var(--radius-sm, 2px);
    border: var(--line-solid);
    background: var(--surface-hover, rgba(128, 128, 128, 0.2));
    color: var(--text-primary, #cccccc);
    cursor: pointer;
  }
  .pager-btn:hover:not(:disabled) { background: var(--surface-hover, rgba(128, 128, 128, 0.2)); }
  .pager-btn:disabled { opacity: var(--op-2); cursor: default; }
  .pager-btn:focus-visible { outline: 2px solid var(--border-focus, #0e639c); outline-offset: 1px; }
  .pager-info { font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6); }

  /* ============ Components：自定义搜索引擎（紧凑清单 + 手风琴单编辑区） ============ */
  /* margin-top 让「说明文案 → 引擎清单」拉开一档（容器 gap 只作用于卡片之间） */
  .custom-search-engines { display: flex; flex-direction: column; gap: var(--sp-2, 6px); margin-top: var(--sp-2, 6px); }
  .custom-engine {
    /* 0.5px 细边框：border-width 属 EXEMPT_PROPS（边框宽度不做间距刻度，业界一次性值），
       拆出 border-width/-style/-color 三条以走豁免语义——视觉与缩写等价 */
    border-width: 0.5px;
    border-style: solid;
    border-color: var(--border-panel, rgba(128, 128, 128, 0.4));
    border-radius: var(--radius-md, 6px);
    background: var(--surface-card, #252526);
    overflow: hidden;
  }
  .custom-engine.expanded { background: transparent; }
  /* 7px / 33px = C 类一次性维度（无对应刻度档，见 tokensClosure 基线注释逐条登记） */
  .ce-summary { display: flex; align-items: center; gap: var(--sp-3, 8px); padding: 7px var(--sp-4, 10px); min-height: 33px; }
  .ce-dot { width: var(--dot-md, 6px); height: var(--dot-md, 6px); border-radius: 50%; flex: none; background: var(--text-secondary, #9aa0a6); }
  .ce-dot.ok { background: var(--status-pass, #4ec9b0); }
  .ce-dot.fail { background: var(--text-error, #f14c4c); }
  .ce-label { font-size: var(--font-base, 13px); font-weight: 500; flex: none; }
  .ce-host {
    flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6);
  }

  .ce-editor {
    display: flex; flex-direction: column; gap: var(--sp-3, 8px);
    padding: var(--sp-3, 8px);
    /* 0.5px 细边框同 .custom-engine（border-top-width 不在 EXEMPT_PROPS，故此处保留裸值并登记） */
    border-top: 0.5px solid var(--border-panel, rgba(128, 128, 128, 0.4));
  }
  .ce-field { display: flex; align-items: center; gap: var(--sp-3, 8px); }
  .ce-field > span { flex: 0 0 var(--sq-2xl, 32px); font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6); }
  .ce-field > input, .ce-field > select { flex: 1 1 auto; min-width: 0; }
  .ce-actions { display: flex; align-items: center; gap: var(--sp-2, 6px); flex-wrap: wrap; }
  .ce-sample {
    display: flex; flex-direction: column; gap: var(--sp-0, 2px);
    margin: 0; padding: 0; list-style: none;
  }
  .ce-sample li {
    font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .ce-test-status { font-size: var(--font-xs, 10px); }
  .ce-test-status.ok { color: var(--status-pass, #4ec9b0); }
  .ce-test-status.fail { color: var(--text-error, #f14c4c); }
  /* 「+ 添加」按钮与引擎清单拉开一档（贴着卡片显得挤，真机观感反馈；同 .security-reset-btn 模式） */
  .ce-add-btn { margin-top: var(--sp-3, 8px); }
`;

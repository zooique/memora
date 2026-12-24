/**
 * 对话打磨面板样式 — 对齐 Trae AI 对话面板的视觉语言（简洁、克制、主动可见）
 *
 * 分层（ITCSS）：
 *   - 设计令牌（间距/圆角/字号/阴影/颜色）由 tokens.ts 单一真理源提供，
 *     本文件只引用令牌，禁止裸值；
 *   - 分区遵循 ITCSS：Base（body）→ Layout（状态区/消息区/输入区）
 *     → Components（消息 / 输入卡片 / 模型选择器 / 发送按钮 / 状态条）；
 *     顶部标题栏不在此设（视图标题栏 native 承载「对话」标题 + 清空/历史按钮）；
 *   - 操作按钮（复制等）「主动可见」，避免 hover-only；
 *   - 下拉菜单样式见 dropdown.ts（scoped 到 .treedd），过程事件块见本文件 round-block 段。
 */
import { tokens } from './tokens.js';
import { sessionGrantStyles } from './sessionGrantStyles.js';

export const chatStyles = `
  ${tokens}
  ${sessionGrantStyles}

  /* ============ Base：元素级基础 ============ */
  /* 全局 [hidden] 兜底（[hidden]{display:none!important}）在 tokens.ts：chat/settings
   * 两面板共用注入基，单一真理源。本文件历史上的逐元素 .xxx[hidden] 显式兜底
   * 已全部删除（2026-10-11 死代码清理）：author 层任何非 !important 的 display
   * 声明（含 JS 内联 style）都输给全局 !important 规则，逐元素兜底恒不生效。 */

  body {
    font-family: var(--font-ui, system-ui, -apple-system, sans-serif);
    margin: 0;
    display: flex; flex-direction: column;
    height: 100vh; box-sizing: border-box;
    font-size: var(--font-base, 13px);
    background: var(--surface-page, #1e1e1e);
    color: var(--text-primary, #cccccc);
  }

  /* ============ Layout：面板骨架 ============ */
  /* 面板内不设重复标题栏（视图标题栏 native 承载「对话」标题 + 清空/历史按钮）；
   * body 直接进入状态区 → 消息区 → 输入区。
   * 消息区：全量铺开；z-index 设为 1（底层），输入区 z-index:20（上层承载浮层）——
   * 消除模型下拉菜单展开时「挤压对话区」的错觉：菜单是覆盖而非挤入布局。 */
  #messages {
    flex: 1; overflow-y: auto; padding: var(--sp-5, 12px); box-sizing: border-box;
    /* 滚动链隔离（主流 agent chat 容器惯例）：消息区滚到边界时，
       不把滚轮事件继续泄漏给外层/相邻滚动容器（如输入框），避免"滚不上去"的串扰感 */
    overscroll-behavior: contain;
    display: flex; flex-direction: column; gap: var(--sp-4, 10px);
    position: relative; z-index: var(--z-base);
  }
  /* 宽视口下内容列形态（CHAT-COL-1）：位置归属与宽度行为正交，各只有一条真源。
     · 归属（下面第一条）：全部内容列成员——所有非空态消息区直接子元素、输入卡、
       「同盒替身」确认卡——共享同一居中与列宽封顶；空态卡片自带 320 上限不参与，
       否则会被放大反而变空。侧栏常态 <900px 不命中 ⇒ 该形态逐字不变。
     · 宽度（下面第二条）：只有撑满型成员要 width:100%；会话入口卡自带 fit-content
       按标题自然显示，但仍走第一条的居中与封顶，不与内容列错位。
     真机教训（2026-12-24）：此前把入口卡从 width:100% 组排除时连居中一起排掉，
     卡片贴左缘；修法不是在卡片上另写 margin:auto（第二真源），而是把归属从宽度中拆出。 */
  @media (min-width: 900px) {
    #messages > :not(.empty-state),
    #inputBar,
    #writeConfirmCard {
      max-width: min(100%, var(--chat-col-w));
      margin-left: auto;
      margin-right: auto;
    }
    #messages > :not(.empty-state):not(.dispatch-session-card),
    #inputBar,
    #writeConfirmCard {
      width: 100%;
    }
  }
  /* 一键到底按钮（对齐 TRAE App「上滚后回到底部」）：
   * 用户上滚离开底部时浮现于消息区右下角，点击回到底部后隐藏。
   * 圆形次级按钮：半透明表面 + 边框，不抢消息主体；z-index 高于消息、低于输入区。
   * 定位锚 = #inputBar 顶边（真机反馈 2026-10-01：原挂 #messages 内 absolute 随内容
   * 滚动、「和会话记录一起滚走」——滚动容器的 absolute 子元素必随内容滚，planBar
   * 注释早有警告）。挪进 #inputBar（已 position:relative）后 bottom: calc(100% + sp-4)
   * 恒钉消息区可视框右下角；输入区/活动条/技能 chips 增高时按钮自动跟随，零补偿逻辑。 */
  .scroll-to-bottom {
    position: absolute; right: var(--sp-4, 10px); bottom: calc(100% + var(--sp-4, 10px));
    z-index: var(--z-raise);
    display: inline-flex; align-items: center; justify-content: center;
    width: var(--sq-xl, 28px); height: var(--sq-xl, 28px); padding: 0;
    border: var(--line-input);
    border-radius: 50%;
    background: var(--surface-input, #3c3c3c);
    color: var(--text-secondary, #9aa0a6);
    box-shadow: var(--shadow-card, 0 2px 8px rgba(0,0,0,.15));
    cursor: pointer;
  }
  .scroll-to-bottom:hover { color: var(--text-primary, #cccccc); }
  /* 🔴 A 类阻断面板激活时让位（UI-CONFIRM-FIT-1，2026-10-22 真机反馈「按钮和确认框交叠」）：
   * 本按钮 bottom: calc(100% + sp-4) 锚 #inputBar 顶边，而审批卡恰好占据该区域；
   * 且 #inputBar 有 z-index: 20（层令牌 --z-bar）创建层叠上下文、卡片无 z-index
   * ⇒ 按钮不只视觉压住卡片的操作按钮，还**能抢走点击**（误触源）。
   * 让位而非上移：审批时「回到底部」本就无意义，藏起来比钉在别处更诚实。
   * class 写入点在 setComposerReplaced（与 composer 让位同一裁决、同一写入点，禁散写）。 */
  body.confirm-active .scroll-to-bottom { display: none; }

  /* ============ 会话大纲导航条（HOST-NAV-1） ============ */
  /* 右缘按轮锚点：每轮用户输入一根细横条，hover 弹浮层列预览，点击定位。
   * 定位锚 = body（absolute，视口等效）——🔴 不挂 #messages 内：滚动容器的 absolute
   * 子元素随内容滚走（planBar / scrollToBottomBtn 两次同款血训）。z-float 层：浮于
   * 消息区与一键到底按钮之上、低于输入区。浮层显形走 :hover/:focus-within（键盘焦点
   * 进入也显形）——🔴 panel 不可挂 hidden 属性：全局 [hidden]{display:none!important}
   * 恒赢，hover 的 display 切不回来（显形只能走 CSS 默认态）。
   *
   * 🔴 **浮层两层结构（2026-10-22 真机反馈后重做，勿合并）**：
   *   ① .round-nav__panel = **命中盒**——紧贴条列（零横向 margin）、不画视觉、不滚动，
   *      只负责一件事：指针从条走到浮层这一路上，始终有元素在 hover 链上；
   *   ② .round-nav__list = **视觉盒 + 滚动容器**——边框/背景/阴影/限宽/限高/滚动都在这里，
   *      它被命中盒的 padding-right 从右缘推开 --sp-2 ⇒ 视觉上仍有呼吸间隙，命中上零缝。
   *   两种错解**别回改**：**(a) 给 panel 加横向 margin 画间隙**——间隙里没有任何元素接住
   *   指针，hover 立即撤销、浮层闪退（本轮修的就是它）；**(b) 加透明过桥伪元素把缝填成
   *   可命中**——桥只能覆盖条列高度，指针斜向跨行去浮层顶部/底部时仍走出桥外；且桥恒存在
   *   ⇒ 消息区右缘多出一条 6px 点击死区。
   *   **也不给 hover 加「延迟消失」定时器**：延迟治标（手慢仍丢、鼠标走后浮层还挡 0.3s
   *   点击），并造出「JS 定时器 × :hover」第二套显隐状态。零缝命中才是根因解。
   *   守卫：helpers/__tests__/roundNav.test.ts「浮层两层结构」（panel 出现横向 margin /
   *   overflow 即红；list 的限高与滚动必须成对）。 */
  .round-nav {
    position: absolute; right: var(--sp-1, 4px); top: 50%; transform: translateY(-50%);
    z-index: var(--z-float);
    display: flex; align-items: center;
    padding: var(--sp-2, 6px) 0; /* 横向内距去零收紧右缘（纵向保留触达） */
    border-radius: var(--radius-sm, 2px);
  }
  .round-nav[hidden] { display: none; } /* 与 flex 声明同 specificity 下兜底（全局 !important 亦覆盖） */
  /* 条列：竖排细横条；触达区（12px 高）大于视觉条（2px），hover 容器时条加长提示可点。
   * 高度上限由 JS（roundNav.applyMetrics）按视口高内联下发 —— CSS 不设 max-height：
   * 上限是单一真理源（防第二套值静默漂移）。overflow 为**极端轮数兜底**：压密到极限仍
   * 超高时条列自身滚动，绝不外溢到输入区（全长条「压密不截断」形态的结构性保证）；
   * 滚动条隐藏（条列仅 12px 宽，滚动条反占宽，且 hover 加长不能被横向裁掉）。
   * 横向 padding（--sp-0）给 hover 的 130% 加长留出免裁余量。 */
  .round-nav__track {
    display: flex; flex-direction: column; gap: var(--sp-2, 6px);
    padding: 0 var(--sp-0, 2px);
    overflow-y: auto; overflow-x: hidden;
    scrollbar-width: none;
  }
  .round-nav__track::-webkit-scrollbar { display: none; }
  .round-nav__bar {
    display: flex; align-items: center; justify-content: center;
    width: var(--sp-5, 12px); height: var(--sp-5, 12px); padding: 0;
    border: none; background: transparent; cursor: pointer;
  }
  /* 视觉条 = ::before（2px 细线）；is-active 加粗提亮（当前轮）。
     2px/3px 厚度 = C 类一次性维度（--dot-* 语义为圆点直径、--sq-* 下界 16px，均不适用） */
  .round-nav__bar::before {
    content: ''; width: 100%; height: 2px; border-radius: 1px;
    background: var(--surface-hover, rgba(128, 128, 128, 0.2));
    transition: width 0.12s ease, background 0.12s ease; /* C 类一次性微交互时长（无时长档） */
  }
  .round-nav__bar.is-active::before {
    height: 3px; background: var(--text-primary, #cccccc);
  }
  .round-nav:hover .round-nav__bar::before { width: 130%; } /* C 类一次性维度（相对加长比例） */
  .round-nav__bar:hover::before { background: var(--text-primary, #cccccc); }
  /* 预览浮层命中盒：常态不显形，hover/键盘焦点进入容器时向左展开；行点击定位。
   * 🔴 禁加 margin / overflow / border / background：前三者任一会重建缝隙或裁掉阴影，
   * 后者会让「视觉间隙」消失（padding-right 就白留了）。视觉全在 .round-nav__list。
   * ⚠️ 块注释续行必须带 * 前缀——否则字符图标守卫把续行当代码扫（实测踩过）。 */
  .round-nav__panel {
    display: none;
    position: absolute; right: 100%; top: 50%; transform: translateY(-50%);
    padding-right: var(--sp-2, 6px); /* 视觉间隙 = 命中盒内留白，视觉盒右缘据此缩进 */
  }
  .round-nav:hover .round-nav__panel,
  .round-nav:focus-within .round-nav__panel { display: block; }
  /* 浮层视觉盒 + 滚动容器（原全在 .round-nav__panel 上，四轮随命中盒拆出）：
   * max-height 与 overflow-y 必须成对——只删限高 ⇒ 被裁内容永不可达（overflow 形同隐藏）。
   * 50vh 为视口比例（无 vh 令牌档），与 JS 侧 NAV_HEIGHT_RATIO 同判 C 类一次性维度，
   * 镜像由 roundNav.test.ts 守卫钉死。 */
  .round-nav__list {
    /* 窄宽度兜底：上下限都必须锚视口，否则窄侧栏下 320 上限必溢出。
       不能用百分比——包含块是绝对定位的 __panel（宽度由内容决定），百分比会构成
       循环依赖被浏览器按 auto 处理，等于没写。 */
    min-width: min(var(--dim-lg, 160px), calc(100vw - var(--sp-6)));
    max-width: min(var(--dim-2xl, 320px), calc(100vw - var(--sp-6)));
    max-height: 50vh;
    overflow-y: auto;
    padding: var(--sp-2, 6px);
    border: var(--line-input);
    border-radius: var(--radius-sm, 2px);
    background: var(--surface-input, #3c3c3c);
    box-shadow: var(--shadow-card, 0 2px 8px rgba(0,0,0,.15));
  }
  .round-nav__item {
    display: block; width: 100%; padding: var(--sp-1, 4px) var(--sp-2, 6px);
    border: none; border-radius: var(--radius-sm, 2px);
    background: transparent; color: var(--text-secondary, #9aa0a6);
    font-size: var(--font-xs, 10px); text-align: left; cursor: pointer;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .round-nav__item:hover { background: var(--surface-hover, rgba(128, 128, 128, 0.2)); color: var(--text-primary, #cccccc); }
  .round-nav__item.is-active { color: var(--text-primary, #cccccc); font-weight: 600; }

  /* ============ StatusDock：底部状态抽屉（ADR-037 形态宪法） ============ */
  /* 抽屉入口（C1 常驻化）：静态骨架节点，body flex 列中独立成行（stretch 整条可点）。
   * 可达 = 有被收纳条（文案「+N」）或时间段有内容（文案「活动」）；未读只亮 .is-unread
   * 徽章，抽屉从不自动弹（宪法④）。全既有令牌，无新 token。 */
  .status-dock__chip {
    align-self: stretch;
    display: flex; align-items: center; justify-content: center; gap: var(--sp-2, 6px);
    margin: var(--sp-2, 6px) var(--sp-4, 10px) 0;
    padding: var(--sp-1, 4px) var(--sp-3, 8px);
    min-height: 20px;
    border: var(--line-solid);
    border-radius: var(--radius-sm, 2px);
    background: var(--surface-inset, rgba(127, 127, 127, 0.15));
    color: var(--text-secondary, #9aa0a6);
    font-size: var(--font-xs, 10px);
    cursor: pointer;
  }
  /* hover 归 hover：原用 --surface-active（同引 toolbar-hoverBackground，与常态
   * --surface-inset 主路径同色 ⇒ hover 无反馈）；静态面改引 textCodeBlock 后此处
   * 与常态真正分层（UI-TOKEN-LAYER-2）。 */
  .status-dock__chip:hover { color: var(--text-primary, #cccccc); background: var(--surface-hover, rgba(128, 128, 128, 0.2)); }
  /* 未读徽章：警示色文字/描边 + 前导圆点（::before 纯装饰；读屏语义由 JS 的 aria-label 承担，
   * 伪元素内容测试与读屏都拿不到，不承载语义——同旧活动详情折叠 marker 血训）。 */
  .status-dock__chip.is-unread {
    color: var(--feedback-warn-accent, #d7ba7d);
    border-color: var(--feedback-warn-accent, #d7ba7d);
    font-weight: 600;
  }
  .status-dock__chip.is-unread::before {
    content: ''; width: var(--dot-md); height: var(--dot-md); border-radius: 50%;
    background: var(--feedback-warn-accent, #d7ba7d);
  }
  .status-dock__chip:focus-visible { outline: none; box-shadow: 0 0 0 1px var(--border-focus); }
  /* 收起态形态降级（用户诉求 2026-10-07）：常驻保留，但收起时收为输入框上方左侧短 pill，
   * 不再占输入框上方整排；展开态完全保持现状（.is-collapsed 仅由收起态施加）。
   * 与展开态的差异 = align-self: flex-start（全宽 pill 收为内容宽短 pill，靠左）
   * + 两处间距修正（margin-left 对齐对话内容柱 / margin-bottom 与输入卡留隙）；
   * 其余样式（边框/底色/字号/未读黄字+前导黄点）全部继承默认规则 ⇒ 单源、零坐标、
   * 零魔法数字对账。dockChip 静态链本就在 inputBar 之上，位置由布局结构天然保证，
   * 不破坏 dock.resolve()「主位条/anchor 恒净」纪律（搬运锚 parent.insertBefore(e.el, dockChip)
   * 不受影响）。文案「活动/+N」由 dock.resolve() 动态赋值，收起态正常显示 ⇒ 无语义孤点。 */
  body.dock-collapsed .status-dock__chip.is-collapsed {
    align-self: flex-start;  /* 全宽 pill 收为内容宽短 pill，靠左；其余与展开态同源 */
    margin-left: var(--sp-5, 12px);   /* 左缘对齐对话内容柱（默认 8px 偏贴边） */
    margin-bottom: var(--sp-2, 6px);  /* 与输入卡留一口气（默认 0 = 物理贴死） */
  }
  /* 抽屉体：纵向两段——#dockControls 控件段（被收纳活跃条）+ #activityDetail 时间段。
   * flex gap 只落在两个非 hidden 段之间（display:none 不生成盒、不占 gap）。 */
  .status-dock__panel {
    display: flex; flex-direction: column; gap: var(--sp-2, 6px);
    margin: var(--sp-2, 6px) var(--sp-4, 10px);
    padding: var(--sp-2, 6px);
    border: var(--line-solid);
    border-radius: var(--radius-sm, 2px);
    background: var(--surface-inset, rgba(127, 127, 127, 0.15));
  }
  /* 展开动画（用户诉求 2026-10-07 续）：点击左侧小气泡后，从左侧自然扩展出去。
   * 纯 CSS、零 JS：animation 只挂在展开态 body:not(.dock-collapsed)，利用
   * 「收起→展开时规则重新匹配才触发一次」的特性——重复 dock.resolve() 重排（展开态持续）
   * 不会重放闪烁；收起态（dock-collapsed）不带 animation ⇒ 气泡常驻不闪。
   * - pill 用 clip-path 从左向右揭示（文字不被压扁，比 scaleX 自然）；
   * - 抽屉用 translateX 从左滑入，错层 40ms 制造「先长 pill、后滑抽屉」的层次。 */
  @keyframes dockChipOpen {
    from { clip-path: inset(0 100% 0 0); opacity: var(--op-2); }
    to   { clip-path: inset(0 0 0 0);     opacity: 1; }
  }
  @keyframes dockPanelOpen {
    from { transform: translateX(-14px); opacity: 0; }
    to   { transform: translateX(0);      opacity: 1; }
  }
  body:not(.dock-collapsed) .status-dock__chip {
    transform-origin: left center;
    animation: dockChipOpen var(--dur-open) cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  body:not(.dock-collapsed) .status-dock__panel {
    animation: dockPanelOpen var(--dur-open-soft) cubic-bezier(0.2, 0.8, 0.2, 1) var(--dur-open-delay) both;
  }
  @media (prefers-reduced-motion: reduce) {
    body:not(.dock-collapsed) .status-dock__chip,
    body:not(.dock-collapsed) .status-dock__panel { animation: none; }
  }
  /* 控件段：被收纳活跃条的单实例容器（节点由 dock.resolve() 搬运，事件监听随节点保留）。
   * 条原样式自带外边距，段内统一收紧——子选择器兜底所有未来入段条，免枚举漂移。 */
  .status-dock__controls { display: flex; flex-direction: column; gap: var(--sp-2, 6px); }
  .status-dock__controls > * { margin: 0; }

  /* ============ Components：会话标题条（ADR-024 会话标题层） ============ */
  /* 顶部一条：主动可见展示当前会话标题，让用户始终识别「我在哪个会话」；
   * 灰字小字号 + 左侧细竖线（会话语义），不挤占消息区；
   * flex 非缩放：宽度铺满、高度自适应单行，置于消息区上方。 */
  .session-title-bar {
    display: flex; align-items: center;
    padding: var(--sp-2, 6px) var(--sp-5, 12px);
    border-bottom: var(--line-solid);
    background: var(--surface-page, #1e1e1e);
    flex: 0 0 auto;
  }
  .session-title-bar__text {
    font-size: var(--font-sm, 11px); font-weight: 500;
    color: var(--text-secondary, #9aa0a6);
    border-left: var(--line-solid-thick);
    padding-left: var(--sp-2, 6px);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    user-select: none;
  }
  /* 会话标题条按钮组：改名笔 + 新建「＋」+ 历史，会话导航入口集中在标题条；
   * spacer 把按钮组推向右端（对齐 Trae 右上角历史入口） */
  .session-title-bar__btn {
    display: inline-flex; align-items: center; justify-content: center;
    width: var(--sq-md, 22px); height: var(--sq-md, 22px); margin-left: var(--sp-1, 4px);
    padding: 0; border: none; border-radius: var(--radius-sm, 2px);
    background: transparent; color: var(--text-secondary, #9aa0a6);
    cursor: pointer;
  }
  .session-title-bar__btn:hover {
    background: var(--surface-hover, rgba(128,128,128,.2));
    color: var(--text-primary, #cccccc);
  }
  /* 标题栏按钮内的图标容器 */
  .session-title-bar__btn .btn-icon {
    display: inline-flex; align-items: center; justify-content: center;
  }
  .session-title-bar__btn .btn-icon svg { display: block; }
  .session-title-bar__spacer { flex: 1 1 auto; }

  /* ============ Components：历史记录下拉 ============ */
  /* 复用 treedd 下拉组件，不自造居中 overlay/modal（其 display:flex 覆盖 hidden 属性，
   * 会「关不掉 + 遮罩常驻」）。
   * 紧挨标题条历史按钮下方弹出（treedd 绝对定位浮层），无遮罩、轻量；
   * 条目富内容：标题 + 相对时间 + 悬浮垃圾桶（删除 hover 复用 --status-fail 令牌）。 */
  .session-history .treedd__trigger {
    display: inline-flex; align-items: center; justify-content: center;
    width: var(--sq-md, 22px); height: var(--sq-md, 22px); margin-left: var(--sp-1, 4px);
    padding: 0; border: none; border-radius: var(--radius-sm, 2px);
    background: transparent; color: var(--text-secondary, #9aa0a6);
    cursor: pointer;
  }
  .session-history .treedd__trigger:hover {
    background: var(--surface-hover, rgba(128,128,128,.2));
    color: var(--text-primary, #cccccc);
  }
  .session-history .treedd__trigger .btn-icon svg { display: block; }
  .session-history .treedd__menu {
    /* 窄宽度兜底：min 与 max 必须共用同一安全边距。边距不同会出现 min > max，
       而层叠规范里 min 胜出 ⇒ 溢出照旧（面板 264 以下即触发，2026-10-29 实测算得）。 */
    min-width: min(240px, calc(100vw - var(--sp-6)));
    /* 专属放大档（HIST-TAB-ORDER-1）：不引 --dim-xl（它另被设置面板等 5+ 处复用）。
       宽度仍带 min() 视口兜底；高度同时兜 100vh，防矮窗口下浮层溢出视口。 */
    max-width: min(var(--history-menu-max-w), calc(100vw - var(--sp-6)));
    max-height: min(var(--history-menu-max-h), calc(100vh - var(--sp-6)));
    /* 🔴 禁在此写 display：treedd 显隐 = 基础态 display:none（dropdown.ts）×
       .is-open 态 display:flex。此处 (0,2,0) 特异性会压过基础态 none ⇒ 浮层常驻
       （2026-10-19 初版实踩，已撤）。布局按需补 non-display 属性即可——基础态
       已自带 display:flex + flex-direction:column，子项 flex 规则仅展开态生效。 */
    /* 滚动职责单点 = 条目容器 #historyMenu（2026-10-19 真机反馈：长列表把 tab/搜索框
       滚出视野）。面板只限高不滚；tab 与搜索框 flex:0 恒置顶，仅条目独立滚动。 */
  }
  .session-history .treedd__item {
    display: flex; align-items: center; gap: var(--sp-2, 6px);
    padding: var(--sp-2, 6px) var(--sp-3, 8px);
  }
  .session-history__item-title {
    /* 名称优先（2026-11-20 用户真机反馈）：浮层放大后行内并列过多，名称被挤到很窄。
     * 副标题已减到只剩相对时间，这里再显式 min-width:0 保住收缩后的省略号能力。 */
    flex: 1 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  /* 副标题只剩相对时间：上限由 58% 收到 24%，名称拿回大部分行宽。
   * 状态标签 / 来源图标 / hover 按钮仍按原语义渲染，只让次要文本先让位。 */
  .session-history__item-time {
    flex: 0 1 auto; min-width: 0; max-width: 24%;
    font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  /* 会话活跃度标识（E4 批 4）：待处理 = accent（需用户动作），运行中 = 次要色（无需动作）。
     纯文本标签而非圆点：用户不需要记颜色语义，字面直接说明状态。 */
  .session-history__item-state {
    flex: 0 0 auto; font-size: var(--font-xs, 10px);
  }
  .session-history__item-state.is-pending { color: var(--accent, #0e639c); font-weight: 600; }
  .session-history__item-state.is-running { color: var(--text-secondary, #9aa0a6); }
  /* 上一轮终态（P1 会话终态投影）：completed / interrupted 是中性历史信息；
     unsettled = 上次未正常结束，用警示色提示「这轮没收场」，但不抢待处理的主色。 */
  .session-history__item-state.is-completed { color: var(--text-secondary, #9aa0a6); }
  .session-history__item-state.is-interrupted { color: var(--text-secondary, #9aa0a6); }
  .session-history__item-state.is-unsettled { color: var(--warn, #d7ba7d); }
  /* 托管会话标识：仅 origin === 'hosted' 插入的小图标（纯展示，不参与下拉选择委托） */
  .session-history__item-origin {
    display: inline-flex; align-items: center; justify-content: center;
    flex: 0 0 auto; color: var(--text-secondary, #9aa0a6);
  }
  /* 历史入口角标：绝对定位在 trigger 右上角（数字 = 待处理会话数；0 时 hidden）。
     尺寸用 em 相对父级字号（角标是字号的派生刻度，不引入一次性 px 裸值）。 */
  #historyBtn { position: relative; }
  .session-history__entry-badge {
    position: absolute; top: -0.22em; right: -0.22em; min-width: 1.55em; height: 1.55em; padding: 0 0.33em;
    border-radius: 1em; background: var(--accent, #0e639c); color: var(--accent-foreground, #ffffff);
    font-size: 0.9em; line-height: 1.55; text-align: center; pointer-events: none;
  }
  .session-history__item-del {
    display: inline-flex; align-items: center; justify-content: center;
    width: var(--icon-md); height: var(--icon-md); padding: 0; border: none; border-radius: var(--radius-sm, 2px);
    background: transparent; color: var(--text-secondary, #9aa0a6); cursor: pointer;
    opacity: 0; transition: opacity var(--dur-base) ease; /* 悬浮条目才显示（对齐 Trae 悬浮删除） */
  }
  .session-history .treedd__item:hover .session-history__item-del { opacity: 1; }
  .session-history__item-del:hover { color: var(--status-fail, #f14c4c); }
  .session-history__empty {
    padding: var(--sp-4, 10px); text-align: center;
    font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6);
  }
  /* 日期分组头（2026-11-18 按最后 turn 时间分组）：纯展示元素，**不可**长成 .treedd__item——
     dropdown 键盘导航取全部 .treedd__item，组头若进 item 集会让方向键跳到不可选中元素。
     日期真源 = updatedAt（宿主登记新轮时刷新），零新协议字段。 */
  .session-history__date-group {
    padding: var(--sp-2, 6px) var(--sp-3, 8px) var(--sp-1, 4px);
    font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6);
  }
  /* 分组切换器（助手 / 我的 / 留存，与 DOM 顺序一致）：贴在下拉面板顶部，不随条目重建被清空。
     注意：用普通按钮样式，**不可**长成 .treedd__item（那会让点击委托收起整个菜单）。 */
  .session-tabs {
    display: flex; gap: var(--sp-1, 4px);
    flex: 0 0 auto; /* 恒置顶：不随条目滚动（滚动面 = #historyMenu，见 .treedd__menu 注释） */
    padding: var(--sp-2, 6px) var(--sp-2, 6px) var(--sp-1, 4px);
    border-bottom: var(--line-solid);
  }
  .session-tab {
    display: inline-flex; align-items: center; gap: 3px;
    padding: var(--sp-1, 4px) var(--sp-3, 8px);
    font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6);
    background: transparent; border: none; border-radius: var(--radius-sm, 2px);
    cursor: pointer;
  }
  .session-tab:hover { color: var(--text-primary, #cccccc); }
  /* 选中态 = accent 底 + 反色文字（2026-10-12 真机反馈实锤，勿回改）：LAYER-2 曾迁
   * --surface-checked（list-activeSelectionBackground），但该变量在暗色主题是深蓝
   * #04395E，与深灰底拉不开 ⇒ 用户实测「基本一个色调、看不到紫调」（此前把 fallback
   * 的紫色误当主题实际色描述，失实）。改用 accent（button-background）底 +
   * accent-foreground 文字——VS Code 选中高亮的标准强表达，暗/亮主题都与底面对比充分。 */
  .session-tab.is-active {
    color: var(--accent-foreground, #ffffff); font-weight: 600;
    background: var(--accent, #0e639c);
  }
  .session-tab__count { font-weight: 400; color: var(--text-secondary, #9aa0a6); }
  /* FD-3-A 元数据搜索框：贴在分组 tab 下、条目容器上；独立元素不随条目重建清空 */
  .session-search {
    display: block; box-sizing: border-box;
    flex: 0 0 auto; /* 恒置顶：不随条目滚动（滚动面 = #historyMenu） */
    width: calc(100% - var(--sp-3, 8px) * 2);
    margin: var(--sp-2, 6px) var(--sp-3, 8px) 0;
    padding: var(--sp-1, 4px) var(--sp-2, 6px);
    font-size: var(--font-xs, 10px); color: var(--text-primary, #cccccc);
    background: var(--surface-inset, rgba(127, 127, 127, 0.15));
    border: var(--line-solid);
    border-radius: var(--radius-sm, 2px); outline: none;
  }
  .session-search::placeholder { color: var(--text-secondary, #9aa0a6); }
  .session-search:focus { border-color: var(--accent-hover, #1177bb); }
  /* 条目容器 = 浮层唯一滚动面：flex 子项须 min-height:0 防内容撑破面板限高；
     日期组头随条目滚动（数据在 #historyMenu 内，置顶的只有 tab 与搜索框）。 */
  #historyMenu { flex: 1 1 auto; min-height: 0; overflow-y: auto; }
  /* 分组动作（移入留存 / 移回）：与删除同尺寸同位置，视觉弱于删除（非破坏性动作） */
  .session-history__item-keep {
    display: inline-flex; align-items: center; justify-content: center;
    width: var(--icon-md); height: var(--icon-md); padding: 0; border: none; border-radius: var(--radius-sm, 2px);
    background: transparent; color: var(--text-secondary, #9aa0a6); cursor: pointer;
    opacity: 0; transition: opacity var(--dur-base) ease;
  }
  .session-history .treedd__item:hover .session-history__item-keep { opacity: 1; }
  .session-history__item-keep:hover { color: var(--accent, #0e639c); }

  /* ============ Components：消息 ============ */
  /* 空状态：克制的中性提示，垂直居中 */
  .empty-state {
    margin: auto; max-width: var(--dim-2xl); text-align: center;
    color: var(--text-secondary, #9aa0a6);
    font-size: var(--font-base, 13px); line-height: var(--lh-relaxed);
    padding: var(--sp-6, 16px);
  }
  .empty-title { font-size: var(--font-lg, 14px); color: var(--text-primary, #cccccc); font-weight: 600; margin-bottom: var(--sp-2, 6px); }
  .empty-hint { font-size: var(--font-md, 12px); margin-bottom: var(--sp-5, 12px); }
  /* 草稿默认模式提示：只说「怎么切回自助」，不再复述模式是什么（模式的唯一陈述点是
     上方那条带圆点的状态签）。不设 max-width / line-height：宽度继承空态容器
     （避免新增 --dim- / --lh- 令牌消费触发布局守卫）。 */
  .empty-mode-hint { margin: 0 0 var(--sp-4, 10px); font-size: var(--font-md, 12px); }
  /* 示例提问 chips：点击填入输入框，主动引导新用户 */
  .empty-suggestions { display: flex; flex-wrap: wrap; justify-content: center; gap: var(--sp-2, 6px); }
  .suggestion-chip {
    padding: var(--sp-1, 4px) var(--sp-4, 10px); font-size: var(--font-md, 12px);
    border: var(--line-input);
    border-radius: var(--radius-pill, 999px);
    background: transparent; color: var(--text-secondary, #9aa0a6); cursor: pointer;
  }
  .suggestion-chip:hover { background: var(--surface-hover, rgba(128,128,128,.2)); color: var(--text-primary, #cccccc); }
  /* onboarding 引导按钮：LLM 未配置时空态「去配置模型」，主按钮强调 */
  .empty-onboard-btn {
    padding: var(--sp-2, 6px) var(--sp-5, 12px); font-size: var(--font-md, 12px);
    border-radius: var(--radius-pill, 999px); cursor: pointer;
    border: 1px solid var(--accent, #0e639c); color: var(--accent, #0e639c);
    background: transparent; margin-top: var(--sp-3, 8px);
  }
  .empty-onboard-btn:hover { background: var(--accent-soft, rgba(128, 128, 128, 0.2)); }
  /* ============ Components：日期分隔线（跨天合并分组） ============ */
  /* 跨天合并视图在日期交界插入弱化分隔：居中灰字 + 两侧细线，aria-hidden 装饰性。 */
  .date-divider {
    display: flex; align-items: center; gap: var(--sp-3, 8px);
    margin: var(--sp-2, 6px) 0;
    color: var(--text-secondary, #9aa0a6); font-size: var(--font-xs, 10px);
    letter-spacing: 0.5px; user-select: none;
  }
  .date-divider::before, .date-divider::after { content: ''; flex: 1; height: 1px; background: var(--border-panel, rgba(128,128,128,.4)); }
  /* 消息基类：默认无气泡（AI 铺满），正文与底部操作行分离 */
  .msg { display: flex; flex-direction: column; white-space: pre-wrap; word-break: break-word; line-height: var(--lh-normal); }
  /* 用户消息外层包裹：气泡 + hover 操作按钮 */
  .msg-wrapper {
    display: flex; flex-direction: column; align-items: flex-end;
    position: relative;
  }
  /* 用户消息：右侧浅灰气泡（轻量身份标记） */
  .msg.user {
    align-self: flex-end; max-width: 85%;
    background: var(--surface-user-bubble);
    color: var(--text-primary, #cccccc);
    padding: var(--sp-3, 8px) var(--sp-5, 12px);
    border-radius: var(--radius-lg, 8px) var(--radius-lg, 8px) var(--radius-sm, 2px) var(--radius-lg, 8px);
    /* CHAT-TEXT-SCALE-1：用户气泡正文随三档缩放。气泡内时间 / 来源标签 / 附件失败提示
     * 各自有显式字号，不受本继承影响；气泡外操作栏亦独立。 */
    font-size: var(--font-chat-text, 13px);
  }
  /* 托管输入来源标签：气泡右上角（flex 行首 + align-self 右对齐），不参与正文排版；
     仅 origin === 'hosted' 由脚本插入，用户输入 / 旧数据无此元素。 */
  .msg-origin-tag {
    align-self: flex-end;
    margin-bottom: var(--sp-1, 4px);
    padding: 0 var(--sp-2, 6px);
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
    /* 边框用 currentColor：不新增 --line-* 令牌消费（tokensClosure 对 --line- 精确计数，见其守卫） */
    border: 1px solid currentColor;
    border-radius: var(--radius-pill);
    user-select: none;
  }
  /* 用户消息 hover 操作区：气泡外底部，默认隐藏，hover 显示 */
  .msg-user-actions {
    display: flex; align-items: center; justify-content: flex-end;
    gap: var(--sp-2, 6px); margin-top: var(--sp-1, 4px);
    opacity: 0; transform: translateY(-2px);
    transition: opacity var(--dur-base) ease, transform var(--dur-base) ease;
  }
  .msg-wrapper:hover .msg-user-actions,
  .msg-user-actions:focus-within {
    opacity: 1; transform: translateY(0);
  }
  .msg-user-actions .msg-time { font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6); }
  /* 聊天记录里的图片缩略图（D30）：正文之后、气泡之内的一条横带。
   * 与输入框附件 chip**刻意不同形态**——正文里图自证内容，文件名退到 alt/title；
   * 上限走刻度令牌（--dim-lg 160 宽 × 160 高）：D30 原拍板 280×160，2026-11-24 用户真机
   * 反馈「直接展示图片噪音大」⇒ 宽度由 --dim-xl(280) 收至 --dim-lg(160)，高度档不变，
   * 复用既有刻度、零裸值债务（家族引用数不增不减）。点开大图仍走 attachmentStrip 的
   * 独立浮层样式（96% / 82vh），与缩略图上限无耦合——降的只是正文占位噪音，不是看图能力。
   * 宽度再叠 min(..., 100%)：.msg.user 限宽 85%，侧栏窄于约 330px 时超宽图
   * （如 2000×100）会溢出气泡右缘——上限只该约束「最大」，不该突破「可用宽度」。
   * loading=lazy + decoding=async 由脚本设置，长会话（≤60 轮 × ≤5 张）不预解码。
   * 注：本文件是 TS 模板字符串，注释里禁写反引号（会终止字符串）。 */
  .msg-attachments { display: flex; flex-wrap: wrap; gap: var(--sp-2, 6px); margin-top: var(--sp-2, 6px); }
  .msg-attachment {
    display: block; max-width: min(var(--dim-lg), 100%); max-height: var(--dim-lg); width: auto; height: auto;
    border-radius: var(--radius-sm, 2px);
  }
  /* 缺陷态：留在原位的一句话——不断言文件是否存在，只说明这一张现在取不到 */
  .msg-attachment-failed {
    display: inline-flex; align-items: center;
    padding: var(--sp-1, 4px) var(--sp-3, 8px);
    font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6);
    border: 1px dashed var(--border-panel, rgba(128, 128, 128, 0.4));
    border-radius: var(--radius-sm, 2px);
  }
  /* 长输入截断：超出阈值折叠（阈值取既有 160px 档，与活动详情面板同值，不新增 token）。
   * 底部渐隐暗示「还有内容」；「展开全文」按钮由 chatView 仅在**真溢出**时插入——
   * 未溢出的短消息既不加 is-clamped 也不留按钮（判定在 JS，此处只负责折叠态外观）。 */
  .msg.user .msg-body.is-clamped {
    max-height: var(--dim-lg);
    overflow: hidden;
    -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 28px), transparent);
    mask-image: linear-gradient(to bottom, #000 calc(100% - 28px), transparent);
  }
  /* 展开/收起按钮：气泡内底部居中常显（不放 .msg-user-actions——那区 hover 才可见） */
  .msg-user-more {
    align-self: center;
    margin-top: var(--sp-2, 6px);
    padding: var(--sp-1, 4px) var(--sp-4, 10px);
    font-size: var(--font-xs, 10px);
    font-family: inherit;
    color: var(--text-secondary, #9aa0a6);
    background: transparent;
    border: var(--line-solid);
    border-radius: var(--radius-pill);
    cursor: pointer;
  }
  .msg-user-more:hover {
    color: var(--text-primary, #cccccc);
    border-color: var(--border-input, rgba(128, 128, 128, 0.5));
  }
  /* 提问区（ASK-DOCK-2 同体卡）：**输入卡片内部**的首段，自身无边框/圆角/底色，
   * 只用一条极淡分隔线把「问题」与「作答行」分开——视觉盒只有 #inputWrap 一个。
   * 为什么不再做成独立条（ASK-DOCK-1 形态已退役）：提问期要做的事只有一件（在输入框里写字），
   * 把它画成第二张卡就等于宣称「这里有两个东西要操作」，于是必然长出第二套提交手势。
   * 部件：head（题干 + ×）、tabs（多题才出）、panels（一题一面）。**没有**提交按钮与提示行。
   * 文本入口只有底部 composer（本段不建输入框）：点选项 = 把答案预填进输入框。 */
  .ask-dock {
    display: flex; flex-direction: column; gap: var(--sp-2, 6px);
    /* 上下内距与 #input 的水平内距对齐（16px），分隔线才会贴住卡片左右边缘的语感 */
    padding: var(--sp-4, 10px) var(--sp-6, 16px) var(--sp-2, 6px);
    border-bottom: var(--line-solid);
    min-width: 0;
  }
  .ask-dock[hidden] { display: none; }
  .ask-dock__head { display: flex; align-items: flex-start; gap: var(--sp-2, 6px); }
  /* 题干即标题：与正文同字号，靠位置（就在输入框上方）表达「这是要你回答的问题」 */
  .ask-dock__q {
    flex: 1 1 auto; min-width: 0;
    font-size: var(--font-base, 13px);
    line-height: var(--lh-normal);
    color: var(--text-primary, #cccccc);
    overflow-wrap: anywhere;
  }
  /* 退场：一个安静的 ×（低频动作不进主视线，但不能没有——ADR-037 出口纪律） */
  .ask-dock__close {
    flex: 0 0 auto;
    /* 方形图标按钮尺寸复用控件方块刻度（--sq-sm 18px），不另造并列值 */
    width: var(--sq-sm, 18px); height: var(--sq-sm, 18px);
    display: inline-flex; align-items: center; justify-content: center;
    padding: 0;
    font-size: var(--font-md, 12px);
    line-height: 1;
    color: var(--text-secondary, #9aa0a6);
    background: transparent; border: none; border-radius: var(--radius-sm, 2px);
    cursor: pointer;
  }
  .ask-dock__close:hover { color: var(--text-primary, #cccccc); background: var(--surface-hover, rgba(128, 128, 128, 0.2)); }
  .ask-dock__close:focus-visible { outline: 2px solid var(--border-focus, #0e639c); outline-offset: 1px; }
  .ask-dock__tabs { display: flex; gap: var(--sp-2, 6px); }
  /* 页签退成一排数字（多题才出）：当前题实心字重，已答打品牌色，不再画成胶囊按钮 */
  .ask-dock__tab {
    min-width: var(--sq-xs, 16px); padding: 0;
    font-size: var(--font-sm, 11px);
    font-variant-numeric: tabular-nums;
    color: var(--text-secondary, #9aa0a6);
    background: transparent; border: none;
    cursor: pointer;
  }
  .ask-dock__tab.is-answered { color: var(--accent, #0e639c); }
  .ask-dock__tab.is-active {
    color: var(--text-primary, #cccccc);
    font-weight: 600;
    text-decoration: underline;
    text-underline-offset: 3px; /* C 类一次性维度：下划线偏移无刻度档，且不进间距体系 */
  }
  .ask-dock__tab:focus-visible { outline: 2px solid var(--border-focus, #0e639c); outline-offset: 1px; }
  /* 收尾键（仅多题 + 已答部分时出现）：与题号同一行、同字号，靠位置与字重区分——
   * 不是第二个提交按钮（题全答完会自动提交，单题不出现），只是「就交这些」的出口 */
  .ask-dock__commit {
    margin-left: auto;
    padding: 0;
    font-size: var(--font-sm, 11px);
    color: var(--text-secondary, #9aa0a6);
    background: transparent; border: none;
    cursor: pointer;
  }
  .ask-dock__commit:hover { color: var(--accent, #0e639c); }
  .ask-dock__commit:focus-visible { outline: 2px solid var(--border-focus, #0e639c); outline-offset: 1px; }
  .ask-dock__commit[hidden] { display: none; }
  .ask-dock__item[hidden] { display: none; }
  /* 选项 = 编号行（1 现在就该），不是一个字一个胶囊：行首编号给键盘/口头指代一个名字，
   * 行是有面积的点击目标，文字能长、能换行——这才是「接着问题往下说」的形态 */
  .ask-dock__opts { display: flex; flex-direction: column; gap: var(--sp-hair, 1px); margin: 0 calc(var(--sp-2, 6px) * -1); }
  .ask-dock__opt {
    display: flex; align-items: baseline; gap: var(--sp-3, 8px);
    width: 100%;
    padding: var(--sp-1, 4px) var(--sp-2, 6px);
    text-align: left;
    background: transparent; border: none; border-radius: var(--radius-sm, 2px);
    cursor: pointer;
    user-select: none;
  }
  .ask-dock__opt:hover { background: var(--surface-hover, rgba(128, 128, 128, 0.2)); }
  .ask-dock__opt:focus-visible { outline: 2px solid var(--border-focus, #0e639c); outline-offset: -1px; }
  .ask-dock__opt-num {
    flex: 0 0 auto;
    min-width: 12px; /* C 类一次性维度：单字符数字槽，不属控件方块刻度（--sq-* 下界 16px 会把行首撑宽） */
    font-size: var(--font-sm, 11px);
    font-variant-numeric: tabular-nums;
    color: var(--text-secondary, #9aa0a6);
  }
  .ask-dock__opt-label {
    flex: 1 1 auto; min-width: 0;
    font-size: var(--font-base, 13px);
    line-height: var(--lh-normal);
    color: var(--text-primary, #cccccc);
    overflow-wrap: anywhere;
  }
  /* 已选 = 编号与文字转品牌色（预填进输入框后仍可改；改到与标签不同，选中态自动脱落） */
  .ask-dock__opt.is-selected .ask-dock__opt-num,
  .ask-dock__opt.is-selected .ask-dock__opt-label { color: var(--accent, #0e639c); }
  /* 作答期输入区收敛（body.is-asking 由 composerStateView 单点开关）：
   * 加号 / 润色 / 图片 / 附件行与「答题」无关，answer 通道也只收 answers（附件会被静默丢弃）
   * ⇒ 此刻收起，避免用户以为它们会随答案一起提交。 */
  body.is-asking .composer-plus,
  body.is-asking #polishBtn,
  body.is-asking #imageAttachBtn,
  body.is-asking #skillChips,
  body.is-asking #refChips { display: none; }
  body.is-asking #input { cursor: default; }
  /* 预填进来的答案（草稿逐字等于某条选项）：用弱化字色标明「这不是你打的字」，
   * 手改一个字就脱落（判据在 askDockView.isPicked，chatView 只贴 class）。
   * 不加背景/边框/引号——输入框里再套盒子，就等于「同一张卡」又长出第二个容器。 */
  #input.is-picked { color: var(--text-secondary, #9aa0a6); }
  /* 确认审批卡：命令/脚本执行确认或 guest 写入时浮现于消息区底部（写文件默认不再确认）。
   * 浅底卡片 + 头部（工具/路径）+ 描述 + 可折叠 diff + 确认/拒绝按钮；
   * 确认用语义令牌 --status-pass、拒绝用 --status-fail —— 与工具执行状态色同源，不造新色。 */
  /* 🔴 同盒替身（UI-CONFIRM-FIT-1，2026-10-22 真机反馈）：本卡在 dock.resolve() 里**替换**
   * #inputWrap（composer hidden、卡插 inputBar 前），所以它必须是「同一个盒子的另一副内容」，
   * 不是「旁边冒出的小卡片」。四组值与 #inputWrap 对齐，缺任何一组都会让替换瞬间盒子换形状：
   *   ① min-height   —— 高度差 ⇒ #messages(flex:1) 高度突变 ⇒ 内容整体跳动（用户描述
   *                     「对话记录弹到下面」，实测差约 38px，无过渡所以像「弹」）；
   *   ② radius-xl    —— 原 radius-lg(8) vs 输入框 radius-xl(14)，圆角突然变小；
   *   ③ surface-input—— 原 surface-card vs 输入框 surface-input，底色跳一下；
   *   ④ margin       —— 原 8px 0 使卡片比输入框窄一圈的错觉来源之一（左右 0 但上 8px
   *                     改变了卡的起始线）。现顶部 0（由 #messages 的 padding-bottom 12px
   *                     兜住），底部保 8px 与 #inputBar 的 padding-bottom 12px 合成原留白。
   * ⚠️ 已知边界（明写，勿当缺陷重提）：输入框多行撑高（>128px）时替换仍有高度差。不做运行时
   * 读 offsetHeight 动态补偿——那会引入 forced reflow + resize/字体变更重算的新故障面，
   * 收益不抵（复杂度守恒）；单行输入（绝大多数场景）零突变。 */
  .write-confirm-card {
    margin: 0 0 var(--sp-3, 8px);
    padding: var(--sp-5, 12px);
    min-height: var(--input-wrap-min-h, 128px);
    box-sizing: border-box;
    background: var(--surface-input, #3c3c3c);
    border: var(--line-input);
    border-radius: var(--radius-xl, 14px);
    box-shadow: var(--shadow-card, 0 2px 8px rgba(0,0,0,.15));
    /* 内容上限：diff 展开可高达数百 px，不设上限会把消息区压到近乎为零（用户还没看到
     * 刚发生了什么，就得决定批准与否）。上限取「半屏」与 --dim-2xl（提示卡最大高）的较小
     * 者：小窗按视口比例收缩，大屏不无限长。超限时卡片内滚；overscroll-contain 防滚到
     * 边界后把滚轮泄漏给相邻滚动容器（与 #messages 的 overscroll-behavior:contain 同口径）。 */
    max-height: min(50vh, var(--dim-2xl));
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .write-confirm-card__body { display: flex; flex-direction: column; gap: var(--sp-2, 6px); min-width: 0; }
  .write-confirm-card__head { display: flex; align-items: center; gap: var(--sp-2, 6px); min-width: 0; }
  .write-confirm-card__tool {
    flex-shrink: 0; font-size: var(--font-sm, 11px); font-weight: 600;
    color: var(--accent, #0e639c);
    border: 1px solid var(--accent, #0e639c);
    border-radius: var(--radius-sm, 2px);
    padding: var(--sp-hair, 1px) var(--sp-2, 6px);
  }
  .write-confirm-card__path {
    flex: 1 1 auto; min-width: 0;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-size: var(--font-md, 12px); color: var(--text-primary, #cccccc);
    unicode-bidi: plaintext;
  }
  .write-confirm-card__desc { font-size: var(--font-md, 12px); color: var(--text-secondary, #9aa0a6); }
  /* 末段倒计时（fail-closed 提示）：仅剩最后一分钟时出现，用失败语义色，不造新色。
     时长真源在宿主（CONFIRM_TIMEOUT_MS 经协议 timeoutMs 透传），此处只管呈现。 */
  .write-confirm-card__countdown {
    font-size: var(--font-sm, 11px);
    color: var(--status-fail, #f14c4c);
  }
  .write-confirm-card__diff { font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6); }
  .write-confirm-card__diff summary { cursor: pointer; font-size: var(--font-xs, 10px); }
  .write-confirm-card__diff pre {
    margin: var(--sp-2, 6px) 0 0;
    padding: var(--sp-3, 8px);
    white-space: pre-wrap; word-break: break-all;
    background: var(--surface-input, #3c3c3c);
    color: var(--text-primary, #cccccc);
    border-radius: var(--radius, 6px);
    max-height: var(--dim-lg); overflow-y: auto;
  }
  .write-confirm-card__actions { display: flex; gap: var(--sp-3, 8px); justify-content: flex-end; }
  .write-confirm-card__btn--ok, .write-confirm-card__btn--reject {
    font-size: var(--font-md, 12px);
    border: none; border-radius: var(--radius-sm, 2px);
    padding: var(--sp-1, 4px) var(--sp-5, 12px); cursor: pointer;
  }
  .write-confirm-card__btn--ok { background: var(--status-pass, #4ec9b0); color: var(--accent-foreground, #fff); }
  .write-confirm-card__btn--reject { background: var(--surface-input, #3c3c3c); color: var(--text-primary, #cccccc); }
  /* 🔴 等待态（2026-10-05 P5 落地A 时新增，消解 F1）
   * 病根：webview 点击后**同步**关卡、宿主**异步**推下一条 ⇒ 中间空档 = 闪烁，
   * 且用户点完若队列无下一条，卡片会带着「已裁决」的旧内容滞留 ⇒ 重复提交窗口。
   * 修法：点击后不关卡，改为等待态——按钮 disabled（防重复提交）+ 卡片整体降透明度
   * （明示「这张已处理完，等下一张」）。透明度用既有 token 拼，不新增色板。
   * [hidden] 兜底：本状态类设 display:flex，历史上须配逐元素 [hidden] 兜底
   * （规则 10 血训）；现由 tokens.ts 全局 [hidden]{display:none!important} 统一兜住。 */
  .write-confirm-card[data-pending='true'] { opacity: var(--op-5); }
  .write-confirm-card__btn[disabled] { cursor: default; opacity: var(--op-5); }
  .write-confirm-card__hint {
    font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6);
  }
  /* 运行时输入条目行：question-answer / supplement / timeout 统一形态，
   * 对齐 thought/tool 过程行视觉（左缘 + 圆角 + 弱化字色）；非折叠块——内容恒可见，来源以 tag
   * 区分（「你答 / 你补充 / 未回答」）。 */
  .round-block__input {
    display: block;
    border-left: var(--line-solid);
    border-radius: 0 var(--radius, 6px) var(--radius, 6px) 0;
    margin: var(--sp-1, 4px) 0;
    padding: var(--sp-1, 4px) var(--sp-3, 8px);
    font-size: var(--font-sm, 11px);
    color: var(--text-secondary, #9aa0a6);
    user-select: none;
    background: var(--surface-hover, rgba(128, 128, 128, 0.2));
  }
  .round-block__input-tag {
    display: inline-flex; align-items: center;
    flex-shrink: 0;
    font-weight: 600;
    color: var(--accent, #0e639c);
    background: var(--surface-inset, rgba(127, 127, 127, 0.15));
    border-radius: var(--radius-sm, 2px);
    padding: var(--sp-hair, 1px) var(--sp-2, 6px);
  }
  .round-block__input-row {
    display: flex; align-items: baseline; gap: var(--sp-1, 4px); min-width: 0;
    color: var(--text-primary, #cccccc);
  }
  .round-block__input-text {
    flex: 1 1 auto; min-width: 0;
    overflow-wrap: anywhere; /* 全文平铺：长文本自然折行，不截断 */
    color: var(--text-primary, #cccccc);
  }
  /* 提问回顾行：问题 + 候选选项静态文本，还原「问了什么/为何这么选」。
   * flex-wrap 让长问题与选项自然折行，opts 弱化小字不与正文抢视觉 */
  .round-block__input-q {
    display: flex; align-items: baseline; flex-wrap: wrap;
    gap: var(--sp-1, 4px);
    margin: var(--sp-1, 4px) 0;
    font-size: var(--font-sm, 11px);
    color: var(--text-secondary, #9aa0a6);
  }
  .round-block__input-q .round-block__input-text { max-width: none; white-space: normal; color: var(--text-secondary, #9aa0a6); }
  .round-block__input-q .round-block__input-tag {
    background: transparent; color: var(--text-secondary, #9aa0a6);
    padding-left: 0;
  }
  .round-block__input-opts {
    flex-basis: 100%;
    color: var(--text-secondary, #9aa0a6);
    white-space: normal;
    padding-left: var(--sp-2, 6px);
  }
  /* 图标按钮通用样式 */
  .msg-icon-btn {
    display: inline-flex; align-items: center; justify-content: center;
    width: var(--sq-md, 22px); height: var(--sq-md, 22px); padding: 0;
    border: none; border-radius: var(--radius, 6px);
    background: transparent; color: var(--text-secondary, #9aa0a6);
    cursor: pointer; transition: all var(--dur-base) ease;
  }
  .msg-icon-btn:hover {
    background: var(--surface-hover, rgba(128,128,128,.2));
    color: var(--text-primary, #cccccc);
  }
  .msg-icon-btn svg { display: block; }

  /* 全局图标容器：通过 data-icon 属性注入 SVG 的 span 容器 */
  .btn-icon {
    display: inline-flex; align-items: center; justify-content: center;
  }
  .btn-icon svg { display: block; }
  /* 删除图标危险态 */
  .msg-delete-icon:hover:not(:disabled) {
    background: var(--feedback-error-bg, #442726);
    color: var(--status-fail, #f14c4c);
  }
  .msg-icon-btn:disabled { color: var(--text-secondary, #9aa0a6); cursor: default; opacity: var(--op-3); }
  /* AI 回答：顶部身份标签 + 任务过程折叠区 + 报告正文（对齐主流大厂 AI 对话设计）。
   * 结构（任务过程在上 · 报告在下，SSOT 单一折叠区）：
   *   .msg.assistant → 纵向
   *     [.msg-ai-label            角色/模型名]
   *     [.round-block             任务过程折叠区（进行中展开·实时相位+工具追加；完成收起只留摘要）]
   *     [.msg-body                报告正文（单一连续 markdown，不被工具切碎）]
   *   操作行不在消息级：复制/重新生成/分叉/删除由容器级 .round-group__footer 承载。
   * 顶部弱标签标「谁在说」而非侧边头像（后者每条回复都挤占一行），
   * 正文直接铺满宽度，信息密度更高。 */
  .msg.assistant {
    align-self: stretch;
    flex-direction: column; align-items: stretch; gap: var(--sp-1, 4px);
    background: transparent; color: var(--text-primary, #cccccc);
    padding-top: var(--sp-2, 6px);
  }
  /* AI 身份标签：顶部一行，极简风格
   * 结构：[小圆点]角色名[·]模型名
   * 角色名用品牌色，模型名用灰色小字
   * 参考 Trae Work 设计：无头像、无装饰、纯文本标识 */
  .msg-ai-label {
    display: flex; align-items: center; gap: var(--sp-2, 6px);
    font-size: var(--font-sm, 11px);
    user-select: none;
  }
  /* 角色名：品牌色 + 小圆点标识 */
  .msg-ai-label__role {
    display: inline-flex; align-items: center; gap: var(--sp-1, 4px);
    font-weight: 500;
    color: var(--brand, #4a9eff);
  }
  .msg-ai-label__role::before {
    content: '';
    width: var(--dot-sm); height: var(--dot-sm);
    border-radius: 50%;
    background: var(--brand, #4a9eff);
  }
  /* 模型名：灰色小字，前面加分隔点 */
  .msg-ai-label__model {
    font-family: var(--font-mono, ui-monospace, Consolas, monospace);
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
  }
  .msg-ai-label__model::before {
    content: '·';
    margin-right: var(--sp-1, 4px);
    color: var(--border-panel, rgba(128,128,128,.4));
  }
  /* 续接视觉已整体退役，勿再加 is-continued / 「↻ 续接」chip 样式
  * （断流续跑不存在、无同轮多段历史数据，见 chatView append 注释） */

  /* ============ Components：AI 回复 Markdown 渲染 ============
   * 大厂对话流（ChatGPT / Claude / Trae）均以 Markdown 渲染 AI 回复，代码块/列表/表格可读。
   * 流式期间按 markdown 增量渲染 + 末尾光标（运行态 data-status / 终态 data-terminus）；流结束后终渲染。
   * 表格 display:block + 横向滚动防撑爆气泡（pure CSS 降维，不写复杂正表格补全）。 */
  .msg.assistant .msg-body { white-space: normal; }
  /* 正文排版唯一来源（2026-11-07）：AI 正文文字只在下面声明一次字号/颜色。
   * 三处消费者同属「AI 说的正文」——
   *   ① .msg.assistant .msg-body：最终结论正文（本类此前靠继承 body/msg.assistant，隐式不可见）；
   *   ② .process-flow__narrate：运行中流式叙述行（工具步期间正文平铺于此）；
   *   ③ .round-block__narrate：收场后同段正文收进过程折叠区。
   * 收进同一组 = 运行中与结论不再出现「11px / 13px」两套排版，改 tokens 也只跟着一处走。
   * 行高同理：正文档 --lh-relaxed 只在此声明一次（段落规则不再重复写同 token）。
   * 边界（刻意不并入）：工具卡 / 系统提示 / 排队提示 / 错误提示属过程性提示，各自保留降级。 */
  .msg.assistant .msg-body,
  .process-flow__narrate,
  .round-block__narrate {
    /* CHAT-TEXT-SCALE-1：三档只改这一处语义令牌，代码块 / 工具行 / 输入区保持各自字号。 */
    font-size: var(--font-chat-text, 13px);
    color: var(--text-primary, #cccccc);
    line-height: var(--lh-relaxed);
  }
  /* 光标双通道（UI-BLOCK-ICON 批次二，方案-过程块视觉辨识-20261001.md §三定案 B；2026-10-19 SSOT 收敛）：
   * 运行/挂起态写 .msg-body[data-status]，终态写 [data-terminus]
   * ——一属性背两语义 = 双真相源，且终态覆盖运行态令「运行结束」表现为被覆盖而非自然消失；
   * 分属性后各通道单一语义、互不覆盖。文案与样式全部由本 ::after 承载——挂在容器上不受增量
   * markdown 重渲染影响（禁真实 span）。
   * 档位：运行三态呼吸 / 挂起两态静态淡色（基础档即覆盖）/ 终态三档分级可见度。 */
  .msg-body[data-status]::after,
  .msg-body[data-terminus]::after {
    display: inline-block; vertical-align: baseline;
    margin-left: var(--sp-2, 6px);
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
  }
  .msg-body[data-status]::after { content: attr(data-status-label); }
  .msg-body[data-terminus]::after { content: attr(data-terminus-label); }
  /* 运行三态：呼吸动画（淡色「活着」信号；复用 selfReviewPulse，与相位行/圆点同源） */
  .msg-body[data-status='thinking']::after,
  .msg-body[data-status='running-tool']::after,
  .msg-body[data-status='answering']::after {
    animation: selfReviewPulse var(--dur-pulse) ease-in-out infinite;
  }
  @media (prefers-reduced-motion: reduce) {
    .msg-body[data-status='thinking']::after,
    .msg-body[data-status='running-tool']::after,
    .msg-body[data-status='answering']::after {
      animation: none;
    }
  }
  /* 终态「已完成」：**容器内**由底栏承接（2026-10-13 收口底栏——淡勾迁至 round-group
   * 底栏 time 之后的 ::after，见 .round-group__footer 标签规则），正文尾压制。content:none
   * 显式压住终态基础档的 attr(data-terminus-label) 文字。压制**限定在容器内**：无 roundId 的兜底轮
   * （早期错误/早停，ensureRoundGroup 不建容器）容器缺席，若全局压制则终态无任何展示位
   * 而静默消失（2026-10-19 修复「底栏偶尔不显示」；与「异常中断」正文尾兜底同一相位机制）；
   * 容器外回退终态基础档 attr(data-terminus-label)「已完成」文字自足承接。 */
  .round-group .msg-body[data-terminus='completed']::after {
    content: none;
  }
  /* 终态「异常中断」：红字状态词。**容器内**由底栏红字标签承接（TERMINUS-SSOT-1，2026-10-31：
   * done 恒携 roundStatus 投影盘面收场并 settle footer，正文尾双显退役——旧「流错误案 footer
   * 隐藏期正文尾自足」两相位设计随 error 分支退役 setTerminus 一并废除）；detail 摘要通道
   * 零写入随之退役，异常原因显示面 = 平铺错误行/停止行 reason。压制限定容器内：无 roundId
   * 兑底轮容器缺席，正文尾自足承接（与「已完成」档同机制）。
   * 文案取 label 属性（语言无关键在 data-terminus，可见文案在 data-terminus-label）。 */
  .msg-body[data-terminus='error-interrupted']::after {
    color: var(--danger, #f14c4c);
  }
  .round-group .msg-body[data-terminus='error-interrupted']::after {
    content: none;
  }
  /* AI 正文段落间距（增加阅读舒适度）；行高由「正文排版唯一来源」组规则统一声明 */
  .msg.assistant .msg-body p { margin: 0 0 var(--sp-4, 10px); }
  .msg.assistant .msg-body > :last-child { margin-bottom: 0; }
  .msg.assistant .msg-body h1,
  .msg.assistant .msg-body h2,
  .msg.assistant .msg-body h3 { font-weight: 600; line-height: var(--lh-tight); margin: var(--sp-4, 10px) 0 var(--sp-2, 6px); }
  .msg.assistant .msg-body h1 { font-size: var(--font-lg, 14px); }
  .msg.assistant .msg-body h2 { font-size: var(--font-base, 13px); }
  .msg.assistant .msg-body h3 { font-size: var(--font-base, 13px); }
  .msg.assistant .msg-body ul,
  .msg.assistant .msg-body ol { padding-left: var(--sp-6, 16px); margin: 0 0 var(--sp-3, 8px); }
  .msg.assistant .msg-body li { margin: var(--sp-1, 4px) 0; }
  /* 链接前景走 --text-link（主题 textLink 档）；--accent 是按钮底色，做文字色对比度不足 */
  .msg.assistant .msg-body a { color: var(--text-link); text-decoration: none; }
  .msg.assistant .msg-body a:hover { color: var(--text-link-hover); text-decoration: underline; }
  /* 行内代码 */
  .msg.assistant .msg-body code {
    font-family: var(--font-mono, ui-monospace, Consolas, monospace);
    font-size: 0.92em;
    background: var(--surface-code, rgba(127, 127, 127, 0.15));
    padding: var(--sp-hair, 1px) var(--sp-1, 4px); border-radius: var(--radius-sm, 2px);
  }
  /* 代码块：横向滚动防撑爆，独立底色。
   * 行高钉回 --lh-normal（1.6）：代码块是独立内容类型，不是正文段落——
   * 它此前从 .msg 继承 1.6，本次「正文行高统一到 --lh-relaxed」对它是连带副作用；
   * 这里钉回只是恢复原状、保持代码密度，不是新增口径。
   * pre 内的 code 随之继承 1.6；行内 code 仍随所在段落（段落本就是 1.7，无变化）。 */
  .msg.assistant .msg-body pre {
    background: var(--surface-code, rgba(127, 127, 127, 0.15));
    border: 1px solid var(--border-panel, rgba(128, 128, 128, .4));
    border-radius: var(--radius, 6px);
    padding: var(--sp-3, 8px) var(--sp-4, 10px);
    overflow-x: auto; margin: 0 0 var(--sp-3, 8px);
    white-space: pre;
    line-height: var(--lh-normal);
  }
  .msg.assistant .msg-body pre code { background: transparent; padding: 0; font-size: var(--font-md, 12px); }
  /* 代码块增强（对齐 TraeWork 代码块「语言标签 + 一键复制」）：
   * renderMarkdown 后由 enhanceCodeBlocks 把每个 <pre> 包装为 .code-block，
   * header（语言名 + 复制按钮）置顶，与下方 pre 连成一体圆角容器。 */
  .code-block { margin: 0 0 var(--sp-3, 8px); }
  .code-block__header {
    display: flex; align-items: center; justify-content: space-between;
    padding: var(--sp-1, 4px) var(--sp-3, 8px);
    font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6);
    background: var(--surface-code, rgba(127, 127, 127, 0.15));
    border: 1px solid var(--border-panel, rgba(128, 128, 128, .4));
    border-bottom: none; border-radius: var(--radius, 6px) var(--radius, 6px) 0 0;
    user-select: none;
  }
  .code-block__header + pre { margin: 0; border-radius: 0 0 var(--radius, 6px) var(--radius, 6px); }
  .code-block__lang { font-family: var(--font-mono, ui-monospace, Consolas, monospace); }
  .code-block__copy {
    padding: var(--sp-0, 2px) var(--sp-2, 6px); font-size: var(--font-sm, 11px);
    border: none; border-radius: var(--radius-sm, 2px);
    background: transparent; color: var(--text-secondary, #9aa0a6); cursor: pointer;
  }
  .code-block__copy:hover { background: var(--surface-hover, rgba(128,128,128,.2)); color: var(--text-primary, #cccccc); }
  /* 表格防爆：display:block + 内部横向滚动，死活不让撑爆气泡 */
  .msg.assistant .msg-body table {
    display: block; width: 100%; overflow-x: auto;
    border-collapse: collapse; margin: 0 0 var(--sp-3, 8px);
  }
  /* 表格单元格：行高钉回 --lh-normal（1.6）。
   * 判据：读的文字跟正文齐行高（p/li/blockquote 走 1.7），扫的密集数据保持紧——
   * 表格是密集数据，扫读需要更紧的行距，不跟正文段落放大。
   * 该值原本就从 .msg 继承，钉回是恢复原状，不是新增口径。 */
  .msg.assistant .msg-body th,
  .msg.assistant .msg-body td {
    border: 1px solid var(--border-panel, rgba(128, 128, 128, .4));
    padding: var(--sp-2, 6px) var(--sp-3, 8px); text-align: left;
    line-height: var(--lh-normal);
  }
  .msg.assistant .msg-body th { font-weight: 600; background: var(--surface-hover, rgba(128, 128, 128, .2)); }
  /* 引用块 */
  .msg.assistant .msg-body blockquote {
    margin: 0 0 var(--sp-3, 8px);
    padding-left: var(--sp-3, 8px);
    border-left: 2px solid var(--border-panel, rgba(128, 128, 128, .4));
    color: var(--text-secondary, #9aa0a6);
  }
  .msg.error {
    align-self: stretch;
    background: var(--feedback-error-bg);
    color: var(--feedback-error-fg);
    padding: var(--sp-3, 8px) var(--sp-5, 12px);
    border-radius: var(--radius-lg, 8px);
  }
  /* 段级 .msg-footer 已退役（ACTIONS-SSOT-1）：AI 段不再建独立操作行，
   * 复制 / 重新生成 / 分叉 / 删除统一由容器级 .round-group__footer 承载（唯一可见操作面）。 */
  /* 同 roundId 的 AI 段归组进同一 DOM 容器（问答闭环）。
   * 容器只做「同环归组 + 容器级操作」的结构职责，不做「卡片」视觉：
   * 无边框/无圆角/无背景/无 overflow:hidden，AI 正文全宽平铺铺满消息区
   * （对齐 Trae Work 对话流：回答直接铺满版面，不套框）。
   * 操作整体上移容器级 footer（复制整链/分叉/删除 + 时间戳），user 主提问在容器外
   * （消息流气泡），与 AI 作答链上下衔接——视觉即「同一个问答闭环」的连续体。 */
  .round-group {
    margin: var(--sp-2, 6px) 0;
    /* min-width:0 → flex 子项允许收缩到面板宽，防代码块/长文本把容器撑宽后被
     * 自身宽度裁掉右缘；max-width:100% 保证容器不超出消息区（防「锁在框里」） */
    min-width: 0; max-width: 100%;
    display: flex; flex-direction: column;
  }
  /* 容器直系子块（AI 段/交互子行）全宽平铺——
   * 正文直接贴着消息区左右边距，铺满整个版面 */
  .round-group > .msg.assistant { padding-right: 0; padding-left: 0; }
  /* 每轮文件改动清单（只读）：助手正文底部、过程折叠块之外，仅已收场轮渲染。
   * 语义 = 历史事实（Round.changedFiles 快照），与全局未确认改动条（可确认/回退）分开；
   * 点击行复用 open_ref（宿主主根守卫），本段不提供任何写动作、无额外色源。 */
  .round-changed-files {
    margin-top: var(--sp-2, 6px);
    padding-top: var(--sp-1, 4px);
    border-top: var(--line-dashed);
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary);
  }
  /* 摘要行 = 折叠开关（对齐 TRAE 工作集：chevron 指示、整行可点） */
  .round-changed-files__toggle {
    display: flex; align-items: center; gap: var(--sp-hair);
    width: 100%; padding: 0; border: 0; background: none; cursor: pointer;
    font: inherit; color: inherit; text-align: left;
  }
  .round-changed-files__chevron { flex: 0 0 auto; display: inline-flex; }
  .round-changed-files__list {
    list-style: none; margin: 0; padding: 0;
    display: flex; flex-direction: column; gap: var(--sp-hair);
  }
  /* 作者样式会覆盖 UA 的 [hidden]，必须显式兜住「默认折叠」 */
  .round-changed-files__list[hidden] { display: none; }
  .round-changed-files__item {
    display: block; width: 100%; text-align: left;
    padding: var(--sp-hair) 0; border: 0; background: none; cursor: pointer;
    font: inherit; color: var(--vscode-textLink-foreground);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .round-changed-files__item:hover { text-decoration: underline; }
  /* 容器级 footer：容器级操作的唯一入口——左侧复制整链/分叉/删除，右侧时间戳（闭环起点）。
   * 无背景色，顶部细虚线分隔（与 .interrupt-divider 语言一致），
   * 不突出操作行、不抢正文；承载「整链复制/分叉/删除」闭环能力 */
  .round-group__footer {
    display: flex; align-items: center; justify-content: space-between;
    gap: var(--sp-2, 6px);
    margin-top: var(--sp-1, 4px);
    padding: var(--sp-1, 4px) 0 0;
    border-top: var(--line-dashed);
    font-size: var(--font-sm, 11px);
  }
  /* 容器级 footer 的「内容未定稿」隐藏：is-pending 由 buildRoundGroupFooter（pending 选项）
   * 加类、settleRoundFooter 移除。提问（turn_update 的 waiting/ask）等待回答期间容器 footer
   * 不显示——提问交互已在输入区上方（#askDock），链尾不留待办面；回答 resume 完成（done）后
   * 与不提问场景底部栏统一。 */
  .round-group__footer.is-pending { display: none; }
  /* 派发凭证（DISPATCH-RECEIPT-1 · ASSISTANT-UI-DECLUTTER-1）：底栏内的次要文字 span，
   * 位于操作按钮与时间戳之间。与其他提示性文字同归底栏、保持 UI 简洁；随底栏显形
   * （助手形态 hover 才显，用户 2026-11-23 拍板接受）。只由 dispatchReceiptHint 投影
   * 插入，self 形态零 DOM；无回执的轮不产生该元素。min-width:0 + ellipsis 防长会话名
   * 挤破底栏（与窄窗口令纪律一致，零新增色源）。 */
  .round-group__footer .round-group__dispatch-receipt {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary);
  }
  /* 正文不完整标记（ROUND-INCOMPLETE-TERMINUS-1）：正文气泡尾部单行小字。与派发凭证**不同档**——
   * 「没说完」必须当场看见，故不进 hover 才显形的底栏。只由 incompleteReplyMark 投影插入，
   * 完整轮零 DOM；零新增色源（取既有次要文字色）。 */
  .round-group__incomplete {
    margin-top: var(--sp-1, 4px);
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary);
  }
  .round-group__actions { display: inline-flex; align-items: center; gap: var(--sp-1, 4px); }
  /* 终态标签收口底栏（2026-10-13，布局返修同日）：状态词/淡勾挂底栏 time 之后的
   * ::after，正文尾回归光标纯度。载体泛匹配（契约见 chatView TerminusKind）：有正文轮
   * 挂 .msg-body、中断轮挂宿主块，round-group 内任一带终态 [data-terminus] 即点亮——
   * 运行态（思考中等）不在三档内不触发，流式期 footer.is-pending 隐藏形成第二道屏蔽。
   * 各档文案统一取 --terminus-label（statusAttrs 写入容器级自定义属性）与载体
   * data-terminus-label，本文件不再出现任何语种字面量。
   *
   * 两端分布机制（首版 ::before+margin-left:auto 的返修教训：::before 是首子伪元素，
   * 其 auto margin 吸收全部余量会把 actions/time/标签整组挤到右端、左侧全空——实测
   * 「底部单边倒」）：标签用 ::after（DOM 序在 time 之后），auto margin 挂在 .msg-time
   * 上（见 .round-group__footer .msg-time 规则）——time 与标签成组靠右，操作按钮独占
   * 左端。无标签轮 time 独占右端，与 space-between 原效果一致。 */
  .round-group:has([data-terminus='completed']) .round-group__footer::after,
  .round-group:has([data-terminus='user-interrupted']) .round-group__footer::after,
  .round-group:has([data-terminus='error-interrupted']) .round-group__footer::after,
  .round-group:has([data-terminus='recovered-interrupted']) .round-group__footer::after {
    font-size: var(--font-xs, 10px);
    line-height: 1;
  }
  /* 「已完成」→ 静默 circle-check 淡勾（自正文尾 ::after 迁移；path 与 icons.ts
   * circle-check 同形——伪元素无法走 getIconSvg 注入，以 mask 复刻同款轮廓） */
  .round-group:has([data-terminus='completed']) .round-group__footer::after {
    content: '';
    width: var(--icon-2xs); height: var(--icon-2xs);
    background: var(--status-pass, #4ec9b0); opacity: var(--op-6);
    -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='%23000' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='8' cy='8' r='5.5'/%3E%3Cpath d='M5.6 8.3l1.7 1.7 3.3-3.5'/%3E%3C/svg%3E")
      no-repeat center / contain;
    mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='%23000' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='8' cy='8' r='5.5'/%3E%3Cpath d='M5.6 8.3l1.7 1.7 3.3-3.5'/%3E%3C/svg%3E")
      no-repeat center / contain;
  }
  /* 「用户中断」→ 中性文字标签（主动停止非错误，不抢注意力） */
  .round-group:has([data-terminus='user-interrupted']) .round-group__footer::after {
    content: var(--terminus-label, '');
    color: var(--text-secondary, #9aa0a6);
  }
  /* 「崩溃恢复」→ 中性文字标签（进程异常退出后由宿主收场：既非用户停、也非错误） */
  .round-group:has([data-terminus='recovered-interrupted']) .round-group__footer::after {
    content: var(--terminus-label, '');
    color: var(--text-secondary, #9aa0a6);
  }
  /* 「异常中断」→ 红字标签（中断轮案：锁超时等异常轮 footer 恒显形，标签在场；
   * 流错误案 footer 隐藏期该规则不可见，正文尾红字自足承接，两相位不重复） */
  .round-group:has([data-terminus='error-interrupted']) .round-group__footer::after {
    content: var(--terminus-label, '');
    color: var(--danger, #f14c4c);
  }
  /* 终态标签「容器外」兜底（2026-10-19 修复「底栏偶尔不显示」）：中断轮无正文块，终态写入
   * 宿主块 data-terminus（见 appendInterruptedRow / TerminusKind 载体契约）。无 roundId 的兜底轮
   * （早期错误/早停，ensureRoundGroup 不建容器）容器缺席 ⇒ 上方 :has 底栏规则无处匹配，
   * 终态既无底栏标签、正文尾又无兜底 ⇒ 静默消失。此处由宿主块尾自足承接，保证「轮已收场」
   * 这个事实恒有展示位（与「异常中断」正文尾兜底同一相位机制，统一到四档）。
   * 有容器轮由底栏承接，下方压制宿主块尾避免双显（「单一位点」纪律）。
   * 文案取载体自身的 data-terminus-label（与底栏标签同一次 l10n 解析，见 statusAttrs）。 */
  .msg.assistant[data-terminus='user-interrupted']::after {
    content: attr(data-terminus-label);
    margin-left: var(--sp-2, 6px);
    font-size: var(--font-xs, 10px); line-height: 1;
    color: var(--text-secondary, #9aa0a6);
  }
  .msg.assistant[data-terminus='recovered-interrupted']::after {
    content: attr(data-terminus-label);
    margin-left: var(--sp-2, 6px);
    font-size: var(--font-xs, 10px); line-height: 1;
    color: var(--text-secondary, #9aa0a6);
  }
  .msg.assistant[data-terminus='error-interrupted']::after {
    content: attr(data-terminus-label);
    margin-left: var(--sp-2, 6px);
    font-size: var(--font-xs, 10px); line-height: 1;
    color: var(--danger, #f14c4c);
  }
  .round-group .msg.assistant[data-terminus='user-interrupted']::after,
  .round-group .msg.assistant[data-terminus='recovered-interrupted']::after,
  .round-group .msg.assistant[data-terminus='error-interrupted']::after {
    content: none;
  }
  /* 底栏 time 吸收余量（两端分布的承载点）：auto margin 优先于 justify-content
   * space-between——time（连同其后的终态标签 ::after）成组靠右，操作按钮独占左端；
   * 无标签轮 time 独占右端，与 space-between 原效果一致。限定 footer 作用域：
   * .msg-time 还用于用户消息操作栏（.msg-user-actions），全局 auto margin 会破坏其布局 */
  .round-group__footer .msg-time { margin-left: auto; }
  .msg-time { font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6); }

  /* ============ Components：底部输入卡片 ============
   * 结构（SSOT 单层视觉源）：
   *   #inputBar → 纯布局容器（padding，无视觉）
   *   #inputWrap → 唯一视觉卡片（边框 + 圆角 + 阴影 + 背景）
   *   #input → textarea（占主空间）；#inputFooter → 工具条（模型选择 + 发送）
   * 尺寸契约见 tokens.ts L3 组件令牌（--input-* / --control-h）
   * ================================================= */
  #inputBar {
    /* 仅底部留白，与上方消息区自然衔接 */
    padding-bottom: var(--sp-5, 12px);
    border-top: none;
    flex-shrink: 0;
    background: transparent;
    position: relative; z-index: var(--z-bar); /* 输入区层级高于消息区：下拉浮层正确覆盖而非挤压 */
  }
  /* thinking 态 interject 队列可视化 —— 挂在 inputBar 前面的灰色条
   * 懒创建（chatView.updatePendingQueueBar），仅 items.length>0 时显示；
   * hidden 属性显隐由 tokens.ts 全局 [hidden]{display:none!important} 统一兜底。
   * 视觉定位：弱化灰色条（--surface-track），比输入卡片更轻，不抢注意力。
   * 布局：flex column（label+count+clear 在顶部一行 + list 在下方多行） */
  /* 文件改动常驻条（DIFF-1）：与 pending-queue-bar 同位置范式（插在输入栏之前）；
     用注意色左条区分「有未确认改动待处理」语义，区别于打断语义的蓝色条。
     数字用 warn 色 + 粗体（不设底色，避免浅/深主题下底字对比度失控）。 */
  .file-changes-bar {
    position: relative; /* 展开清单的绝对定位锚（浮层向上盖住消息区，不占流、不顶对话） */
    /* 🔴 层级真因（2026-11-21 第三次真机反馈）：本条带 dockPanelOpen 进场动画
     * （animation-fill-mode:both ⇒ to 帧 transform:translateX(0) 常驻）。非 none 的 transform
     * 会创建层叠上下文 ⇒ 浮层的 z-index:100 被困在本条内部，出不去；而本条自身在根上下文
     * 无 z-index（≈0），低于 #messages 的 z-base:1 ⇒ 对话文字反而盖在浮层之上（表现为
     * 「和对话记录糊成一片」，换 surface token 无效——那不是透明度问题）。
     * 修法：本条显式抬到 z-menu，让它从根上下文就压过消息区，浮层随之盖住对话。 */
    z-index: var(--z-menu);
    display: flex;
    align-items: center;
    gap: var(--sp-1, 4px);
    margin: 0 var(--sp-4, 10px) var(--sp-2, 6px);
    padding: var(--sp-2, 6px) var(--sp-3, 8px);
    border-left: 3px solid var(--warn, #d7ba7d);
    border-radius: var(--radius-sm, 2px);
    font-size: var(--font-md);
    line-height: var(--lh-tight);
    color: var(--text-secondary, #9aa0a6);
  }
  /* 主位态整圈描边（真机 2026-11-26 反馈）：文件改动条升主位后脱离 #dockPanel，
   * 原先借抽屉外框形成的「有边框」观感随归位消失。这里只补上/右/下三边，复用 --line-solid；
   * 左缘 warn 色条仍由基础规则单点持有，收纳态外框继续由 #dockPanel 负责，避免双框。 */
  #dockPanel + .file-changes-bar {
    border-top: var(--line-solid);
    border-right: var(--line-solid);
    border-bottom: var(--line-solid);
  }
  /* 标题行 = 展开开关：整块可点、带 hover/focus 反馈，复用 badge + label 两子元素（不造新文案） */
  .file-changes-bar__toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1, 4px);
    padding: 0;
    border: none;
    background: transparent;
    color: inherit;
    font: inherit;
    line-height: inherit;
    cursor: pointer;
  }
  .file-changes-bar__toggle:hover .file-changes-bar__label,
  .file-changes-bar__toggle:focus-visible .file-changes-bar__label {
    color: var(--accent, #0e639c);
  }
  .file-changes-bar__toggle::after {
    content: '▸';
    font-size: 0.85em;
    color: var(--text-secondary);
  }
  .file-changes-bar__toggle[aria-expanded='true']::after {
    content: '▾';
  }
  .file-changes-bar__badge {
    font-weight: 700;
    color: var(--warn, #d7ba7d);
  }
  .file-changes-bar__label {
    color: var(--text-secondary, #9aa0a6);
  }
  /* 占位撑开：把两个按钮推到行尾 */
  .file-changes-bar__spacer {
    flex: 1 1 auto;
  }
  /* 展开清单 = 悬浮独立浮层（FILE-CHANGES-FLOAT-1）：相对本条锚向上弹出，盖在对话记录
   * 之上而非把它顶动。原形态 flex:1 0 100% 让清单参与 body flex column 的流高，
   * 展开即增大 bar 高度 → #messages(flex:1) 被挤压 → 对话记录跳动（真机 2026-11-21 实锤）。
   * 改绝对定位后浮层脱离流：常驻条高度恒定，展开只叠加一层浮层，零布局位移。
   * 形态对齐历史弹窗 / activity toast 的既有浮层范式（absolute + translateZ 独立合成层
   * + z-menu 层级 + shadow-toast），不造第二套浮层机制；token 全部复用，零裸值。 */
  .file-changes-bar__list {
    position: absolute;
    left: 0;
    right: 0; /* 与确认栏严格等宽（= bar 内容盒），不再用 280 下限撑出一个错位小窗 */
    bottom: calc(100% + var(--sp-1, 4px));
    z-index: var(--z-menu);
    display: flex;
    flex-direction: column;
    gap: var(--sp-0, 2px);
    max-height: min(var(--history-menu-max-h), calc(100vh - var(--sp-6)));
    overflow-y: auto;
    margin: 0;
    padding: var(--sp-2, 6px);
    border: var(--line-solid);
    border-left: 3px solid var(--warn, #d7ba7d); /* 呼应确认栏左条，视觉同一组件 */
    border-radius: var(--radius-sm, 2px);
    /* 🔴 不透明底（2026-11-21 真机反馈）：surface-card 引自
     * --vscode-editorWidget-background，部分主题带 alpha ⇒ 浮层与下方对话文字糊成一片。
     * surface-page 引自 --vscode-editor-background（VS Code 主题契约要求不透明），
     * 是本 webview 唯一可保证不透的底；浮层必须盖断下方内容而非透出。 */
    background: var(--surface-page, #1e1e1e);
    box-shadow: var(--shadow-toast);
    transform: translateZ(0);
  }
  .file-changes-bar__row {
    display: flex;
    align-items: center;
    gap: var(--sp-1, 4px);
  }
  .file-changes-bar__file {
    flex: 1 1 auto;
    min-width: 0; /* 长路径省略号：flex 子项默认 min-width:auto 会撑破等宽浮层 */
    padding: var(--sp-0, 2px) var(--sp-1, 4px);
    border: none;
    border-radius: var(--radius-sm, 2px);
    background: transparent;
    color: var(--text-secondary, #9aa0a6);
    font-family: inherit;
    font-size: var(--font-sm, 11px);
    text-align: left;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    cursor: pointer;
  }
  /* 单文件独立确认按钮（2026-11-21）：与头部「全部确认」同款 token，只缩内距适配行内 */
  .file-changes-bar__file-confirm,
  .file-changes-bar__file-revert {
    flex: 0 0 auto;
    padding: var(--sp-0, 2px) var(--sp-2, 6px);
    border: var(--line-solid);
    border-radius: var(--radius-sm, 2px);
    background: transparent;
    color: inherit;
    font-family: inherit;
    font-size: var(--font-sm, 11px);
    cursor: pointer;
  }
  .file-changes-bar__file-confirm:hover {
    border-color: var(--accent, #0e639c);
    color: var(--accent, #0e639c);
  }
  .file-changes-bar__file-revert:hover {
    border-color: var(--text-error, #f14c4c);
    color: var(--text-error, #f14c4c);
  }
  .file-changes-bar__file:hover,
  .file-changes-bar__file:focus-visible {
    background: var(--surface-hover);
    color: var(--text-primary);
  }
  .file-changes-bar__confirm,
  .file-changes-bar__revert {
    flex-shrink: 0;
    padding: var(--sp-0, 2px) var(--sp-3, 8px);
    border: var(--line-solid);
    border-radius: var(--radius-sm, 2px);
    background: transparent;
    color: inherit;
    font-family: inherit;
    font-size: var(--font-sm, 11px);
    cursor: pointer;
  }
  .file-changes-bar__confirm:hover {
    border-color: var(--accent, #0e639c);
    color: var(--accent, #0e639c);
  }
  .file-changes-bar__revert:hover {
    border-color: var(--danger, #f14c4c);
    color: var(--danger, #f14c4c);
  }
  .pending-queue-bar {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1, 4px);
    margin: 0 var(--sp-4, 10px) var(--sp-2, 6px);
    padding: var(--sp-2, 6px) var(--sp-3, 8px) var(--sp-2, 6px);
    border-left: 3px solid var(--accent, #0e639c);
    background: transparent;
    border-radius: var(--radius-sm, 2px);
    font-size: var(--font-md);
    line-height: var(--lh-tight);
    color: var(--text-secondary, #9aa0a6);
    /* 左侧色条 + 透明底：轻盈贴近打断语义 */
  }
  /* 顶部行：徽章 + 标题 + 提示 + 清空按钮（flex 一行） */
  .pending-queue-bar__head {
    display: flex;
    align-items: center;
    gap: var(--sp-1, 4px);
  }
  /* 圆形计数徽章 */
  .pending-queue-bar__badge {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--sq-xs, 16px);
    height: var(--sq-xs, 16px);
    padding: 0 var(--sp-1, 4px);
    border-radius: var(--radius-pill);
    background: var(--accent, #0e639c);
    color: var(--accent-foreground, #fff);
    font-size: var(--font-xs, 10px);
    font-weight: 700;
    line-height: var(--lh-flat);
  }
  /* 顶部标题行 */
  .pending-queue-bar__label {
    font-weight: 500;
    color: var(--text-secondary, #9aa0a6);
  }
  .pending-queue-bar__hint {
    flex: 1;
    font-size: var(--font-sm, 11px);
    color: var(--text-secondary, #9aa0a6);
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  /* 列表容器 */
  .pending-queue-bar__list {
    display: flex;
    flex-direction: column;
    gap: var(--sp-0, 2px);
  }
  /* 每条补充的行（hover 轻浮起 + 删除按钮显现） */
  .pending-queue-bar__item {
    display: flex;
    align-items: center;
    gap: var(--sp-1, 4px);
    padding: var(--sp-0, 2px) var(--sp-0, 2px);
    border-radius: var(--radius-sm, 2px);
    transition: background var(--dur-fast);
  }
  .pending-queue-bar__item:hover {
    background: var(--surface-hover, rgba(128, 128, 128, 0.2));
  }
  .pending-queue-bar__num {
    flex-shrink: 0;
    width: var(--sq-xs, 16px);
    font-size: var(--font-sm, 11px);
    color: var(--text-secondary, #9aa0a6);
    text-align: right;
  }
  .pending-queue-bar__text {
    flex: 1;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    color: var(--text-input, #cccccc);
    opacity: var(--op-8);
  }
  /* 单条删除按钮：平时透明，hover 行时显现 */
  /* 单条删除按钮内的 close 图标（SVG） */
  .pending-queue-bar__item-del svg { display: block; }
  .pending-queue-bar__item-del {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--sq-xs, 16px);
    height: var(--sq-xs, 16px);
    padding: 0;
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-secondary, #9aa0a6);
    cursor: pointer;
    font-size: var(--font-xs, 10px);
    line-height: var(--lh-flat);
    opacity: 0;
    transition: opacity var(--dur-fast), background var(--dur-fast), color var(--dur-fast);
  }
  .pending-queue-bar__item:hover .pending-queue-bar__item-del {
    opacity: 1;
  }
  /* KEYBOARD-FOCUS-1：删除键 hover-only 会让键盘用户 Tab 到隐形按钮（WCAG 2.4.7）。
   * focus-visible 与 hover 同权显示——只补可见性，不改尺寸/颜色，令牌零新增。 */
  .pending-queue-bar__item-del:focus-visible {
    opacity: 1;
  }
  .pending-queue-bar__item-del:hover {
    background: var(--feedback-error-bg, #442726);
    color: var(--status-fail, #f14c4c);
  }
  /* 全局清空按钮（右上角）：hover 危险色暗示 */
  .pending-queue-bar__clear {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--sq-sm, 18px);
    height: var(--sq-sm, 18px);
    padding: 0;
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-secondary, #9aa0a6);
    cursor: pointer;
    font-size: var(--font-sm, 11px);
    line-height: var(--lh-flat);
    transition: background var(--dur-fast), color var(--dur-fast);
  }
  .pending-queue-bar__clear:hover {
    background: var(--feedback-error-bg, #442726);
    color: var(--status-fail, #f14c4c);
  }

  /* ============ 默认档排队区（INPUT-DUAL-TRACK-1）：与 pending-queue-bar 同构，
   * 但语义不同（那条写当前轮，这条等收场开新轮）⇒ 左侧色条换 warn，其余令牌全复用，
   * 不新造配色（方案 §9.2 第 5 点）。不随 assistant 形态隐藏：气泡窗也允许撤回自己的排队项。 ============ */
  .queued-input-bar {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1, 4px);
    margin: 0 var(--sp-4, 10px) var(--sp-2, 6px);
    padding: var(--sp-2, 6px) var(--sp-3, 8px) var(--sp-2, 6px);
    border-left: 3px solid var(--feedback-warn-accent, #d7ba7d);
    background: transparent;
    border-radius: var(--radius-sm, 2px);
    font-size: var(--font-md);
    line-height: var(--lh-tight);
    color: var(--text-secondary, #9aa0a6);
  }
  .queued-input-bar__head { display: flex; align-items: center; gap: var(--sp-1, 4px); }
  .queued-input-bar__badge {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--sq-xs, 16px);
    height: var(--sq-xs, 16px);
    padding: 0 var(--sp-1, 4px);
    border-radius: var(--radius-pill, 999px);
    background: var(--feedback-warn-accent, #d7ba7d);
    color: var(--accent-foreground, #fff);
    font-size: var(--font-xs, 10px);
    font-weight: 700;
    line-height: var(--lh-flat);
  }
  .queued-input-bar__label { font-weight: 500; color: var(--text-secondary, #9aa0a6); }
  .queued-input-bar__hint {
    flex: 1;
    font-size: var(--font-sm, 11px);
    color: var(--text-secondary, #9aa0a6);
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .queued-input-bar__list { display: flex; flex-direction: column; gap: var(--sp-0, 2px); }
  .queued-input-bar__item {
    display: flex;
    align-items: center;
    gap: var(--sp-1, 4px);
    padding: var(--sp-0, 2px);
    border-radius: var(--radius-sm, 2px);
    transition: background var(--dur-fast);
  }
  .queued-input-bar__item:hover { background: var(--surface-hover, rgba(128, 128, 128, 0.2)); }
  .queued-input-bar__num {
    flex-shrink: 0;
    width: var(--sq-xs, 16px);
    font-size: var(--font-sm, 11px);
    color: var(--text-secondary, #9aa0a6);
    text-align: right;
  }
  .queued-input-bar__text {
    flex: 1;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    color: var(--text-input, #cccccc);
    opacity: var(--op-8);
  }
  .queued-input-bar__item-del svg { display: block; }
  .queued-input-bar__item-del,
  .queued-input-bar__clear {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--sq-xs, 16px);
    height: var(--sq-xs, 16px);
    padding: 0;
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-secondary, #9aa0a6);
    cursor: pointer;
    font-size: var(--font-xs, 10px);
    line-height: var(--lh-flat);
    opacity: 0;
    transition: opacity var(--dur-fast), background var(--dur-fast), color var(--dur-fast);
  }
  .queued-input-bar__clear { width: var(--sq-sm, 18px); height: var(--sq-sm, 18px); opacity: 1; font-size: var(--font-sm, 11px); }
  /* 「补到本轮」文字键（A8）：归属改判唯一入口，常显（不像 × 那样 hover 才出）——
   * 它是这条记录存在的主要理由，藏起来等于把能力埋掉。配色沿用条目内次级控制一套。 */
  .queued-input-bar__item-supplement {
    flex-shrink: 0;
    padding: 0 var(--sp-1, 4px);
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-secondary, #9aa0a6);
    font-size: var(--font-xs, 10px);
    white-space: nowrap;
    cursor: pointer;
  }
  .queued-input-bar__item-supplement:hover {
    background: var(--surface-code, rgba(127, 127, 127, 0.15));
    color: var(--text-primary, #cccccc);
  }
  .queued-input-bar__item:hover .queued-input-bar__item-del,
  .queued-input-bar__item-del:focus-visible { opacity: 1; }
  .queued-input-bar__item-del:hover,
  .queued-input-bar__clear:hover {
    background: var(--feedback-error-bg, #442726);
    color: var(--status-fail, #f14c4c);
  }

  /* ============ 后台任务条（CMD-1 阶段 2）：与 pending-queue-bar 同构（左侧色条 + 透明底）；
   * 列表每行 = 命令原文 + 状态标签 + 终止按钮（终态行无按钮）。 ============ */
  .background-tasks-bar {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1, 4px);
    margin: 0 var(--sp-4, 10px) var(--sp-2, 6px);
    padding: var(--sp-2, 6px) var(--sp-3, 8px) var(--sp-2, 6px);
    /* 色条复用 --accent（与 pending-queue-bar 同族）：不新造 token ——
       status-running 在 tokens.ts 无定义，写了就恒走 fallback、不跟随主题。
       两条的区分靠标题文案（「后台任务」/「待发送」）与行内容，不靠颜色编码。 */
    border-left: 3px solid var(--accent, #0e639c);
    background: transparent;
    border-radius: var(--radius-sm, 2px);
    font-size: var(--font-md);
    line-height: var(--lh-tight);
    color: var(--text-secondary, #9aa0a6);
  }
  .background-tasks-bar__head {
    display: flex;
    align-items: center;
    gap: var(--sp-2, 6px);
  }
  .background-tasks-bar__badge {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--sq-xs, 16px);
    height: var(--sq-xs, 16px);
    padding: 0 var(--sp-1, 4px);
    border-radius: var(--radius-pill);
    background: var(--surface-inset, rgba(127, 127, 127, 0.15));
    color: var(--text-secondary, #9aa0a6);
    font-size: var(--font-xs, 10px);
  }
  .background-tasks-bar__label { color: var(--text-secondary, #9aa0a6); }
  .background-tasks-bar__item {
    display: flex;
    align-items: center;
    gap: var(--sp-2, 6px);
    padding: var(--sp-0, 2px);
    border-radius: var(--radius-sm, 2px);
    transition: background var(--dur-fast);
  }
  .background-tasks-bar__item:hover { background: var(--surface-hover, rgba(128, 128, 128, 0.2)); }
  /* 命令原文占满剩余宽度（过长由 JS 截断 + title 悬停看全文，此处只防溢出撑破布局） */
  .background-tasks-bar__text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    /* 等宽字体：经 --font-mono 跟随用户在 VS Code 设置的编辑器字体 */
    font-family: var(--font-mono, ui-monospace, Consolas, monospace);
    color: var(--text-secondary, #9aa0a6);
  }
  .background-tasks-bar__status {
    flex-shrink: 0;
    color: var(--text-secondary, #9aa0a6);
    font-size: var(--font-xs, 10px);
  }
  /* 状态色（BG-STATUS-COLOR-1）：与工作台抽屉 awb-badge 同族 token，扫视可辨。
   * 只着色不改文案（statusLabel 仍是 extension 自持词表的真源），复用既有 token 零裸值。 */
  .background-tasks-bar__status.is-running { color: var(--accent); }
  .background-tasks-bar__status.is-completed { color: var(--chart-green); }
  .background-tasks-bar__status.is-ended { color: var(--text-error); }
  .background-tasks-bar__kill {
    flex-shrink: 0;
    padding: 0 var(--sp-2, 6px);
    height: var(--sq-sm, 18px);
    border: var(--line-solid);
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-secondary, #9aa0a6);
    font-size: var(--font-xs, 10px);
    cursor: pointer;
    transition: background var(--dur-fast), color var(--dur-fast);
  }
  .background-tasks-bar__kill:hover {
    background: var(--feedback-error-bg, #442726);
    color: var(--status-fail, #f14c4c);
  }
  /* 终态行的「收起」：中性灰、不带危险色——它不杀进程（与「终止」视觉上必须可区分，
     否则用户会以为点了会杀东西）。hover 用普通高亮而非危险色。 */
  .background-tasks-bar__dismiss {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--sq-sm, 18px);
    height: var(--sq-sm, 18px);
    padding: 0;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-secondary, #9aa0a6);
    font-size: var(--font-base, 13px);
    line-height: var(--lh-flat);
    cursor: pointer;
    transition: background var(--dur-fast), color var(--dur-fast);
  }
  .background-tasks-bar__dismiss:hover {
    background: var(--surface-hover, rgba(128, 128, 128, 0.2));
    color: var(--text-secondary, #9aa0a6);
  }

  /* 进场动画（P2 2026-10-07 续）：条件条随内容出现，复用 dock 已验证的「从左滑入 + 淡入」
   * 范式（dockPanelOpen），与活动抽屉同源。条件条经 [hidden] 显隐，display:none→flex 时
   * animation 重跑一次 = 仅进场触发；内容增量变化（items 增删）不改 display ⇒ 不重放闪烁。 */
  .file-changes-bar,
  .queued-input-bar,
  .pending-queue-bar,
  .background-tasks-bar {
    animation: dockPanelOpen var(--dur-open) cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  /* 减弱动效本地守卫：与 dock（line 192 同范式）完全对齐，显式关断进场动画；
   * 文件末 Utilities 全局兜底仍保留（双重保险）。 */
  @media (prefers-reduced-motion: reduce) {
    .file-changes-bar,
    .queued-input-bar,
    .pending-queue-bar,
    .background-tasks-bar { animation: none; }
  }

  /* 预算可视化：发送按钮旁的上下文占用圆环充能图标（常驻不占行；hover/聚焦**向上**弹窗出分层明细文字，
   * 避免向下展开挤压面板底部出现外部滚动条） */
  .context-ring {
    position: relative; /* 弹窗以本元素为基准向上定位 */
    width: var(--sq-md, 22px);
    height: var(--sq-md, 22px);
    flex-shrink: 0;
    z-index: var(--z-anchor); /* 高于输入卡片层级：弹窗可覆盖输入区而非被裁 */
  }
  /* 状态入口命中面（ENTRY-ON-RING-1，2026-12-20）：透明按钮铺满整枚环，只承接点击与键盘焦点。
   * 视觉零增量——环的外观仍由 svg / 百分比决定；hover 明细仍走 .context-ring:hover。
   * 不设原生 title：hover 已有明细卡片，再加 tooltip 就是第二层浮层（两种提示互相打架）。 */
  .context-ring__entry {
    position: absolute; inset: 0; margin: 0; padding: 0;
    border: none; border-radius: 50%; background: transparent; cursor: pointer;
  }
  /* 🔴 不写 :focus-visible 覆盖：tokens.ts 的全局 :where(button,…):focus-visible 焦点环
   * 是 WCAG 2.4.7 的收敛点（2026-10-11 把 37 条散写焦点样式收成 1 条）。此处自造 1px
   * box-shadow 等于把该元素从收敛面里摘出去——首版这么写过，自查时摘掉。 */
  /* 角标：有被收纳条显「+N」，仅有未读显圆点；平时 hidden（有事才现）。
   * 🔴 不染环色：环的充能弧已经在用颜色表达占用高低，两套颜色语义叠在 22px 里会互读
   * （「变红是快满了还是有报错」）；未读用警示色只落在角标这一枚小点上，与旧 chip 徽章同源。 */
  .context-ring__badge {
    position: absolute; top: -3px; right: -3px;
    display: flex; align-items: center; justify-content: center;
    min-width: var(--sp-5, 12px); height: var(--sp-5, 12px); padding: 0 var(--sp-0, 2px);
    border-radius: var(--radius-pill);
    background: var(--surface-card, #252526);
    border: var(--line-solid);
    color: var(--text-secondary, #9aa0a6);
    font-size: var(--font-2xs, 8px); line-height: var(--lh-flat);
    font-variant-numeric: tabular-nums;
    pointer-events: none; /* 角标不抢环的点击 */
  }
  .context-ring__badge.is-dot {
    min-width: var(--dot-md); width: var(--dot-md); height: var(--dot-md); padding: 0;
  }
  /* 未读 = 警示色描边 + 文字（与 .status-dock__chip.is-unread 同款显示）；圆点态直接实心。
   * 不反白：警示色是浅黄，反白字对比不足，故沿用「深底 + 彩字」而非「彩底 + 深字」。 */
  .context-ring__badge.is-unread {
    border-color: var(--feedback-warn-accent, #d7ba7d);
    color: var(--feedback-warn-accent, #d7ba7d);
    font-weight: 600;
  }
  .context-ring__badge.is-dot.is-unread { background: var(--feedback-warn-accent, #d7ba7d); }
  .context-ring__svg {
    width: 100%;
    height: 100%;
    transform: rotate(-90deg); /* 充能弧从正上方起画，顺时针填充 */
  }
  .context-ring__track {
    fill: none;
    stroke: var(--surface-track, #2a2a2a);
    stroke-width: 3;
  }
  .context-ring__fill {
    fill: none;
    stroke: var(--occ-dialogue, #3794ff); /* 充能色：占用越高弧越满 */
    stroke-width: 3;
    stroke-linecap: round;
    transition: stroke-dashoffset var(--dur-open) ease;
  }
  .context-ring__percent {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: var(--font-2xs, 8px);
    line-height: var(--lh-flat);
    color: var(--text-secondary, #9aa0a6);
    font-variant-numeric: tabular-nums;
    pointer-events: none;
  }
  /* hover/聚焦弹卡片：白底浮层，上为分层明细文字（含条数 · token · 占比 · 角色包比例）、
   * 中为占用构成条（HOST-S3-2，2026-10-18 由状态行常驻移入卡片底部——圆环与构成条同吃
   * context_occupancy，输入条不双渲染同一信号）、最底为本轮注入回执行（HOST-CTX-4 ②，
   * 2026-10-21 由状态行徽记迁入）。
   * 向上弹出（bottom 贴圆环上沿）：底部是输入区/面板边界，向下展开会撑出外部滚动条。
   * 宽度弹性：max-content 由最长一行自然决定（贴合内容不留白），max-width 兜底防极端长数撑太宽 */
  .context-ring__tip {
    display: none;
    position: absolute;
    bottom: calc(100% + 6px);
    right: 0;
    width: max-content;
    /* 窄宽度兜底：max-content 会撑到内容宽，上限不随视口收缩 ⇒ 窄面板必溢出。 */
    max-width: min(var(--dim-2xl), calc(100vw - var(--sp-6)));
    padding: var(--sp-3, 8px) var(--sp-4, 10px);
    background: var(--surface-card, #252526);
    border: var(--line-input);
    border-radius: var(--radius-md, 8px);
    box-shadow: var(--shadow-card, 0 2px 8px rgba(0, 0, 0, 0.15));
    font-size: var(--font-sm, 11px);
    line-height: var(--lh-relaxed);
    color: var(--text-input, #cccccc);
    font-variant-numeric: tabular-nums;
    z-index: var(--z-tip);
  }
  /* 明细文字子节点：pre-line 保留 buildOccupancyTipText 的多行 \n
   * （原写在 tip 本件上；2026-10-18 构成条入迁后 tip 含两个子节点，换行职责移入文本节点） */
  .context-ring__tip-text {
    white-space: pre-line;
  }
  .context-ring:hover .context-ring__tip,
  .context-ring:focus-within .context-ring__tip { display: block; }
  @media (prefers-reduced-motion: reduce) {
    .context-ring__fill { transition: none; }
  }
  /* 占用构成条（HOST-S3-2）：圆环 hover 卡片**底部**的分段比例条（2026-10-18 由状态行常驻
   * 移入——与圆环同吃 context_occupancy，输入条只留圆环一个进度信号），五段真实占用 + 剩余
   * 按 token 数 flex-grow（JS 内联）拼满；每段原生 title 出单段明细（与 hover 明细共用
   * SEGMENT_LABELS 单点文案，零新浮层）。
   * 宽度 = 卡片内 100%（原状态行常驻宽 --dim-md 60px 随移入废除；dim- 消费 20→19 经
   * count-token-refs.mjs 机械实测同步 tokensClosure）；上距 --sp-3 与文字明细分层。
   * 高度 4px 为 C 类一次性维度（无对应刻度档，见 tokensClosure 值守卫基线注释登记）。 */
  .context-segments {
    display: flex;
    width: 100%;
    margin-top: var(--sp-3, 8px);
    height: 4px;
    border-radius: var(--radius-pill);
    overflow: hidden; /* 段拼满条形，圆角裁切段边缘 */
    background: var(--surface-track, #2a2a2a); /* free 段透明，剩余由底色承载 */
    flex-shrink: 0;
  }
  .context-segments__seg { min-width: 0; }
  .context-segments__seg--rolepack { background: var(--occ-rolepack); }
  .context-segments__seg--dynamic { background: var(--occ-dynamic); }
  .context-segments__seg--dialogue { background: var(--occ-dialogue); }
  .context-segments__seg--input { background: var(--occ-input); }
  .context-segments__seg--output { background: var(--occ-output); }
  .context-segments__seg--free { background: transparent; }
  /* 本轮注入回执行（HOST-CTX-4 ②，2026-10-21 由状态行徽记迁入卡片底部）：
   * 迁移理由（真机反馈「突然出现在这里有点奇怪」）：状态行是稳定身份徽章（角色 / 能力）
   * 的行，一枚随挂载忽隐忽现的数字 pill 混在其中突兀；而它是预算归因数，与圆环同属
   * 预算域——圆环「常驻一瞥 + hover 精确」，回执归「精确」层，分项明细同屏可见
   * （徽记时代只能进 title）。
   * 形态 = 卡片底部分节：细线分隔 + 次要色（它是瞬态回执，不是卡片常驻主体），无交互。
   * 隐藏时卡片与迁移前完全一致（零视觉增量）；分隔线走 --line-solid（面板边框族，
   * 比卡片自身描边 --line-input 更弱，不与卡片边界争读）。 */
  .context-ring__injection {
    margin-top: var(--sp-3, 8px);
    padding-top: var(--sp-2, 6px);
    border-top: var(--line-solid);
    color: var(--text-secondary, #9aa0a6);
  }
  /* 入口提示行（ENTRY-ON-RING-1）：只在「真有事」时出现（statusDock 单点裁决 hidden）。
   * 作用是把「环点开是状态抽屉、hover 是占用明细」这层分工说清楚——不说的话，
   * 看着 16% 点开会以为是占用明细，点了却是活动列表，属于「看着像 A 点了是 B」。 */
  .context-ring__hint {
    margin-top: var(--sp-2, 6px);
    color: var(--text-secondary, #9aa0a6);
    font-size: var(--font-xs, 10px);
  }
  /* 唯一视觉卡片：边框 + 圆角 + 阴影 + 背景（全部集中在此） */
  /* 🔴 [hidden] 覆盖（2026-10-05 真机实锤）：display:flex 会覆盖 HTML hidden 属性
   * （hidden 的 display:none 来自 UA 样式表，author 层任何 display 声明都赢它）——
   * 漏这条导致 A 类阻断面板激活时 setComposerReplaced(true) 写了hidden=true，
   * 但 composer 视觉仍在（真机表现：确认卡显示在输入框「上方」而非替换之）。
   * 脚本报错也查不到（hidden 属性确实为 true）⇒ 假绿。
   * 【根因防线】此前逐个补 .xxx[hidden] 是打补丁不是治本（18 处已全部删除，2026-10-11）。
   * 根治 = tokens.ts 全局兜底规则 [hidden]{display:none!important}：author 层任何
   * 非 !important 的 display 声明（含 JS 内联）都被它压住，新样式自动被覆盖。 */
  #inputWrap {
    display: flex;
    flex-direction: column;
    min-height: var(--input-wrap-min-h, 128px);
    border: var(--line-input);
    border-radius: var(--radius-xl, 14px);
    background: var(--surface-input, #3c3c3c);
    box-shadow: var(--shadow-card, 0 2px 8px rgba(0, 0, 0, 0.15));
    position: relative; /* 下拉菜单定位以此为基准 */
    transition: border-color var(--dur-base) ease, box-shadow var(--dur-base) ease;
    overflow: visible; /* 禁止裁剪向上弹出的菜单 */
  }
  /* 聚焦态：边框色变品牌色 + 阴影加深 */
  #inputWrap:focus-within {
    border-color: var(--border-focus, #0e639c);
    box-shadow: var(--shadow-card-focus, 0 4px 14px rgba(0, 0, 0, 0.25));
  }
  /* textarea：占主空间，无独立边框，与卡片融合
   * ⚠ 高度纪律：必须 flex: 0 0 auto —— flex:1（flex-basis:0%）会忽略主轴 style.height，
   * 使 autoResize() 的高度上限（--input-max-h）形同虚设，长文本时被压缩成底部一小截且无法滚动。
   * 高度唯一控制权归 JS autoResize()。 */
  #input {
    flex: 0 0 auto;
    padding: var(--sp-6, 16px) var(--sp-6, 16px) var(--sp-3, 8px);
    border: none;
    background: transparent;
    color: var(--text-input, #cccccc);
    font-family: inherit;
    font-size: var(--font-base, 13px);
    line-height: var(--lh-normal);
    resize: none;
    /* 高度由 JS autoResize() 控制；默认 hidden 避免空内容时显示滚动条轨道，
     * 内容超过 --input-max-h 时 JS 切换为 auto 才显示滚动条（大厂惯例） */
    overflow-y: hidden;
    /* 输入框内容滚动限于自身，滚到底/顶部不外泄给外层容器（主流 chat 输入惯例） */
    overscroll-behavior: contain;
    min-height: var(--input-min-h, 72px);
    max-height: var(--input-max-h, 180px);
    box-sizing: border-box;
    width: 100%;
  }
  #input:focus { outline: none; }
  #input:disabled { opacity: var(--op-5); }
  /* 附件行在场时收 textarea 顶距：16px 顶距是**无附件时**文字贴盒顶的呼吸位（与左右
   * 16px 同刻度）；附件行在场时它叠在气泡下方 = 间距堆到约 20px，而盒顶↔气泡仅 6px，
   * 上下不对称即真机复验实锤的违和感。收到 sp-2（6px）与盒顶/附件行同刻度，
   * 视觉 gap ≈ 行距半高 ≈ 10px。空态不命中 :has，观感零变化。 */
  #inputWrap:has(.skill-chip-row:not([hidden])) #input {
    padding-top: var(--sp-2, 6px);
  }
  /* ═══ 助手形态输入区（ASSISTANT-FORM）════════════════════════════════════
   * 形态的**唯一载体**是 body[data-form]（宿主下发，脚本只写这一个属性）。
   * 硬纪律一：本段每条规则都必须带 body[data-form='assistant'] 前缀——漏前缀即漏到自助形态。
   * 唯一例外是下面那条 #inputBox 基线（display:contents = 不生成盒子，等价于「没有这个
   * 包裹层」）；守卫用例 assistantFormView 逐条校验「除基线外全部带前缀」。
   * 硬纪律二（用户拍板 2026-11-16 口径，2026-11-19 局部订正，本注释为订正锚）：助手形态输入区只去暂停键
   * 与状态徽章群；技能 / 模型 / 润色 / 图片照常显示（见下方「输入区减法」
   * 规则），不为这个形态另造一套控件。所有差异只**不显示**相关节点、不删 DOM，
   * 切回自助形态逐字恢复。
   * 占用圆环例外（2026-11-19 用户拍板覆盖 11-16 的「照常显示」口径）：托管 agent 的上下文
   * 由系统自动管理（内核三级渐进 + 截断/压缩留痕），常驻容量表只制造焦虑，故助手形态隐藏
   * 圆环；自助形态照旧。只隐藏展示面，内核占用估算与 notice 留痕链路一律不动。 */
  /* 基线：包裹层不生成盒子 ⇒ 自助形态的输入区布局与加入本层之前逐像素一致 */
  #inputBox { display: contents; }
  /* 基线（第二条）：顶部身份条自助形态零占位——显隐全走 CSS（不走 hidden 属性）：
   * 首帧（脚本未跑）即正确形态不闪，hidden 属性要等 applyForm 才解开（0.11.0 首帧纪律）。
   * 守卫 assistantFormView 白名单同步此基线。 */
  .assistant-mode-bar { display: none; }
  /* 顶部身份条（2026-11-16 用户拍板，微信逻辑）：身份条从输入框上方移到面板顶部——
   * 「身份在顶、对话居中、输入区干净」。骨架位置 = body 顶部第一个元素（标题条之前），
   * 版式节奏与标题条同款（竖向 --sp-2 / 横向 --sp-5）。 */
  body[data-form='assistant'] .assistant-mode-bar {
    display: flex;
    align-items: center;
    gap: var(--sp-2, 6px);
    padding: var(--sp-2, 6px) var(--sp-5, 12px);
    font-size: var(--font-sm, 11px);
    line-height: var(--lh-normal);
    color: var(--text-secondary);
    flex: 0 0 auto;
  }
  /* 助手形态下会话标题条整条不显示：该形态不需要会话名称/改名笔/新建/历史入口
   * （2026-11-16 用户拍板；座位会话由助手安排，历史与工作台在自助形态与编辑器面板
   * 仍是活的入口）。DOM 保留，切回自助形态即恢复。与身份条互斥显隐，同一首帧纪律。 */
  body[data-form='assistant'] .session-title-bar { display: none; }
  /* 助手形态隐藏上下文占用圆环（2026-11-19 用户拍板，覆盖 11-16「照常显示」口径）：
   * 托管 agent 的上下文由系统自动管理，常驻容量表只制造焦虑；自助形态照旧显示。
   * 只隐藏展示面——内核占用估算、context_occupancy 透传、截断/压缩 notice 留痕一律不动。
   * 与会话标题条同款首帧纪律：DOM 保留，走 CSS 不走 JS hidden，切回自助形态逐字恢复。 */
  body[data-form='assistant'] #contextOccupancy { display: none; }
  /* 形态状态签：从「11px 小字承载最重要的事实」升级为可扫的一点一行——
   * 左侧 accent 圆点负责「一眼看到形态」，文字回到 primary（比周围的 secondary 更亮）。
   * accent 在此**只当装饰点**（不承载文字，不参与对比度）；文字仍走前景档。 */
  body[data-form='assistant'] .assistant-mode-bar__tag {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1, 4px);
    color: var(--text-primary);
  }
  body[data-form='assistant'] .assistant-mode-bar__dot {
    width: var(--dot-sm, 5px);
    height: var(--dot-sm, 5px);
    border-radius: var(--radius-pill, 999px);
    background: var(--accent);
  }
  body[data-form='assistant'] .assistant-mode-bar__link {
    flex: 0 0 auto;
    /* 标签改胶囊后不再有 __text 撑开剩余空间，右对齐由这里给（否则「工作台」会贴到标签后面） */
    margin-left: auto;
    /* 工作台入口与身份条胶囊同族：低调描边胶囊替掉原先的蓝色下划线链接（真机反馈
       「和 UI 风格格格不入」）。描边复用 --line-solid、面色复用 --surface-card、圆角复用
       --radius-sm，全部既有令牌零新色源；文字回 secondary，去掉下划线。 */
    display: inline-flex;
    align-items: center;
    min-height: var(--sp-8, 24px);
    padding: var(--sp-0, 2px) var(--sp-3, 8px);
    border: var(--line-solid);
    border-radius: var(--radius-pill, 999px);
    background: var(--surface-card);
    color: var(--text-secondary);
    font: inherit;
    cursor: pointer;
  }
  body[data-form='assistant'] .assistant-mode-bar__link:hover {
    background: var(--surface-hover);
    color: var(--text-primary);
  }
  /* 内嵌工作台抽屉（INLINE-WORKBENCH-1）：点身份条「工作台」就地展开，替掉独立 editor tab。
   * 仅 assistant 形态可见（self 形态恒隐藏，同身份条首帧纪律）；不在 #messages 滚动容器内。
   * 状态徽记色复用既有令牌（accent 在跑 / error 中止 / secondary 其余），零新增色源。 */
  .assistant-workbench-drawer { display: none; }
  body[data-form='assistant'] .assistant-workbench-drawer:not([hidden]) {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2, 6px);
    padding: var(--sp-2, 6px) var(--sp-5, 12px);
    border-bottom: var(--line-solid);
    background: var(--surface-card);
    font-size: var(--font-sm, 11px);
    flex: 0 0 auto;
    max-height: 40vh;
    overflow-y: auto;
  }
  /* 抽屉头部行（UI-SEAT-AUDIT）：说明文字 + 动作组 flex 行尾——
     原「关闭」按钮绝对定位右上角，改文字按钮后会盖住长文案，故改 flex 行。
     ASSISTANT-UI-DECLUTTER-1：动作组收「重置 / 在 tab 打开」两钮（重置在左），
     窄窗整组换行不与长 hint 互挤。令牌全复用既有族，零新增色源。 */
  body[data-form='assistant'] .awb-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--sp-2, 6px);
  }
  body[data-form='assistant'] .awb-actions {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1, 4px);
    flex-shrink: 0;
  }
  /* 两钮共用形态（ASSISTANT-UI-DECLUTTER-1）：语义中性类名，视觉单点定义；
     重置与在 tab 打开靠 textContent / aria-label / data-awb-action 区分，不靠第二套样式。
     危险确认在宿主侧，本面不强化红色（收纳的本意是降噪）。 */
  body[data-form='assistant'] .awb-action {
    border: none;
    border-radius: var(--radius-sm, 2px);
    background: transparent;
    color: var(--text-secondary);
    font: inherit;
    cursor: pointer;
    padding: var(--sp-1, 4px) var(--sp-2, 6px);
    white-space: nowrap;
  }
  body[data-form='assistant'] .awb-action:hover {
    background: var(--surface-hover);
    color: var(--text-primary);
  }
  /* 就地视图说明行：复用既有次要文字令牌，零新增色源；不占交互、不参与座位/状态判据 */
  body[data-form='assistant'] .awb-hint { color: var(--text-secondary); }
  body[data-form='assistant'] .awb-seat {
    display: flex;
    align-items: center;
    gap: var(--sp-2, 6px);
    color: var(--text-secondary);
  }
  body[data-form='assistant'] .awb-seat__name { color: var(--text-primary); font-weight: 600; }
  body[data-form='assistant'] .awb-jobs {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2, 6px);
  }
  /* 一行一卡片（AWB-JOB-CARD-1）+ 横排紧凑（2026-11-20 用户真机拍板）：
   * 描边/内距/面色三件套保留 —— 用卡片包着才能轻松查看；
   * 主轴由 column 改 row + wrap：标题/徽记/明细/按钮同一行起排，空间不足才换行；
   * 按钮 margin-left:auto 靠右，多行卡片不因按钮独占一行而增高。
   * 作用域锁在助手形态，self 形态与独立面板逐字不变。 */
  body[data-form='assistant'] .awb-job {
    display: flex;
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-1, 4px) var(--sp-2, 6px);
    padding: var(--sp-2, 6px) var(--sp-3, 8px);
    border: var(--line-solid);
    border-radius: var(--radius-sm, 2px);
    background: var(--surface-card);
  }
  body[data-form='assistant'] .awb-job__title {
    flex: 1 1 auto;
    min-width: 0;
    word-break: break-word;
  }
  /* 明细与主行同排（与独立面板 wb-job__detail 同字号/弱化色/长词折行）；
   * wrap 后自然换行，不再强制 flex-basis:100% 抢行。徽记只表语义，文字恒在。 */
  body[data-form='assistant'] .awb-job__detail {
    flex: 0 1 auto;
    font-size: 0.9em;
    color: var(--text-secondary);
    word-break: break-word;
  }
  body[data-form='assistant'] .awb-badge {
    flex: 0 0 auto;
    color: var(--text-secondary);
  }
  body[data-form='assistant'] .awb-badge--running { color: var(--accent); }
  /* waiting/completed 补齐语义色（令牌沿用独立面板 wb-badge 同款），
     不动 running/stopped 既有色——避免视觉回归需真机复验；四态文字标签恒在。 */
  body[data-form='assistant'] .awb-badge--waiting { color: var(--warn); }
  body[data-form='assistant'] .awb-badge--completed { color: var(--chart-green); }
  body[data-form='assistant'] .awb-badge--stopped { color: var(--text-error); }
  /* 「去这个会话」从下划线文字改为实体描边胶囊（AWB-JOB-CARD-1）：
   * DOM 一直是原生 button，但旧 CSS 把它画成一行蓝字，看起来不可点；
   * 形态与身份条「工作台」入口同族。文案 / aria-label / openSession 回调逐字不动。 */
  body[data-form='assistant'] .awb-job__open {
    flex: 0 0 auto;
    align-self: center;
    margin-left: auto;
    min-height: var(--sp-8, 24px);
    padding: var(--sp-0, 2px) var(--sp-3, 8px);
    border: var(--line-solid);
    border-radius: var(--radius-pill, 999px);
    background: var(--surface-card);
    color: var(--text-secondary);
    font: inherit;
    cursor: pointer;
  }
  body[data-form='assistant'] .awb-job__open:hover {
    background: var(--surface-hover);
    color: var(--text-primary);
  }
  body[data-form='assistant'] .awb-job__open:focus-visible {
    outline: var(--sp-hair, 1px) solid var(--border-focus);
    outline-offset: var(--sp-hair, 1px);
  }
  body[data-form='assistant'] .awb-empty { color: var(--text-secondary); }
  /* 已收场卡片直接显示（2026-11-20 用户真机拍板覆盖折叠形态）：按 AWB-JOB-TIER-1
   * 排序仍在末位，但不再进 details —— 折叠层被判为过度设计，卡片本身就是足够的分组。
   * 旧 .awb-settled / .awb-settled__summary / .awb-jobs--settled 规则随之删除，不留死样式。 */
  /* 卡片本体：形态差异由**左缘强调条**承担，整圈描边保留给聚焦态
   * 底色改回卡片自己的主题面（--surface-card = editorWidget-background，与消息面同族），
   * 不再用 accent 淡底——那会落到 editor-inactiveSelectionBackground，与用户消息气泡同色，
   * 看着就像「一条没发出去的消息」。这里不写本地色值兜底：兜底只在 tokens.ts 一处。
   * ⚠ 整圈描边**必须留着**：聚焦规则改的就是这条描边的颜色，只剩左缘条时聚焦没有任何
   * 可变的属性（真机逐像素实测：点进前后上边框 rgb 完全一致，只有 --shadow-card-focus
   * 那圈 2px 淡光晕）⇒ 未聚焦用 --line-solid（panel.border 一档）。 */
  body[data-form='assistant'] #inputWrap {
    background: var(--surface-card);
    border: var(--line-solid);
    border-left: var(--sp-0, 2px) solid var(--accent);
    /* 助手输入区紧凑（2026-11-20 用户真机反馈）：自助下限 128px（textarea 72 + footer 56）
     * 在助手形态变成 placeholder 贴顶、工具条贴底、中间一大片无内容空白。
     * 下限归零后由「textarea 一行 + 工具条」自然撑开，附件行 / 长文本仍继续增高。
     * 不改全局令牌、不改 autoResize（高度唯一控制权）、不改 self 形态。 */
    min-height: 0;
  }
  /* 聚焦态：三边换焦点色，左缘 accent 强调条保持不动。
   * 逐条写 border-*-color 而不是 border-color 简写：后者会把左缘条一起染成焦点蓝，
   * 同一张卡上出现两个抢眼的聚焦信号；且必须在此重复声明——上面那条规则用
   * border 简写设定了四边颜色，特异性(1,1,1) 高于基础聚焦规则(1,1,0)，
   * 不覆盖就会让基础规则的 border-color 整条失效。 */
  body[data-form='assistant'] #inputWrap:focus-within {
    border-top-color: var(--border-focus);
    border-right-color: var(--border-focus);
    border-bottom-color: var(--border-focus);
  }
  /* 包裹层改横排：图标落到文字左缘（左内距由包裹层给，textarea 自身左内距归零） */
  body[data-form='assistant'] #inputBox {
    display: flex;
    align-items: flex-start;
    padding-left: var(--sp-6, 16px);
  }
  /* ⚠ 主轴改横 ⇒ 这里的 flex 控的是**宽度**：高度仍由 autoResize 写 style.height
   * （见上方 #input 的高度纪律注释，两者不冲突） */
  body[data-form='assistant'] #inputBox #input {
    flex: 1 1 auto;
    min-width: 0;
    padding-left: 0;
    /* 空态从「双行舒适 72px」收为一行：上下内距 8/6 + 一行行高 ≈ 32px；
     * min-height 归零后高度仍由 autoResize 写 style.height，不新增第二控制权。 */
    min-height: 0;
    padding-top: var(--sp-3, 8px);
    padding-bottom: var(--sp-2, 6px);
  }
  body[data-form='assistant'] .assistant-mode-icon {
    display: flex;
    flex: 0 0 auto;
    /* 与 textarea 顶距同刻度下移到 sp-3（原 sp-6 配 72px 双行）；附件行在场时
     * 下方 :has 规则仍收到 sp-2，两种形态都不与文字错行。 */
    padding-top: var(--sp-3, 8px);
    /* 图标与「工作台」链接同一档前景色（--accent 是按钮底色，做图标/文字对比度不足） */
    color: var(--text-link);
  }
  /* 附件行在场时 textarea 顶距收到 sp-2（见上方 :has 规则）⇒ 图标同刻度跟随，避免错行。
   * 紧凑化后空态 textarea 顶距 sp-3、附件态 sp-2，图标两态严格同刻度。 */
  body[data-form='assistant'] #inputWrap:has(.skill-chip-row:not([hidden])) .assistant-mode-icon {
    padding-top: var(--sp-2, 6px);
  }
  /* 输入区减法（2026-11-16 用户拍板「自助输入框做减法」）：复用自助输入框全部能力——
   * skill / 模型 / 润色 / 图片（.composer-left）与附件气泡行照常显示（host 链路无形态
   * 判据，恢复显示即恢复功能）；只去两样：暂停键（运行控制）与状态行左侧徽章群
   * （角色/能力徽章是自助会话语义，助手座位无角色）。占用圆环原定「跟模型配套保留」，
   * 2026-11-19 改为隐藏（见下方圆环规则）。
   * 2026-11-20 用户真机：左右两块都已隐藏后状态行只剩空壳（分隔线 + 行高 + 顶距），
   * 输入区底部空一行 ⇒ 整行一并隐藏（两块全空即无信息可承载，隐藏是自然收敛）。
   * 自审前提：此刻左右两块确已各自隐藏——徽章群本规则、占用圆环见下方同作用域规则；
   * 将来任一恢复显形必须先撤本条，否则又把有内容的行藏掉。DOM 不删，形态切换逐字恢复。 */
  body[data-form='assistant'] #pauseBtn,
  body[data-form='assistant'] .composer-row--status { display: none !important; }
  /* 托管会话 = 微信气泡流（2026-11-16 用户拍板）：消息区只留两类气泡与顶部状态。
   * 运行过程不在链路上露面——工具折叠行、相位行、叙述行、正文尾状态字一并收起；
   * 交互卡（复答条 / 写确认 / 授权）是独立 DOM，不受本段影响。
   * 轮次导航（2026-11-20 用户拍板）并入本组：助手窗只有一个一直累加的对话，轮次
   * 导航随轮增长会越积越密，与「只留两类气泡」的微信流口径冲突 ⇒ 整条收起。
   * 逻辑照常跑（DOM 不删、sync 不撤），只是不显形——与圆环同款首帧纪律，
   * 切回 self 形态逐字恢复；self 工作会话的多会话切换场景不受本规则影响。 */
  body[data-form='assistant'] .msg-ai-label,
  body[data-form='assistant'] .round-block,
  body[data-form='assistant'] .process-flow,
  body[data-form='assistant'] .round-nav,
  body[data-form='assistant'] .msg-body[data-status]::after,
  body[data-form='assistant'] .msg-body[data-terminus]::after { display: none !important; }
  /* ASSISTANT-QUEUE-DEADKEY-1：待发送插话条随过程轨迹一并收起。助手形态是「发送即脱手」，
   * 连发的补充走 interjection 排队（数据链照常、补充被消费后仍上屏），但不给用户队列管理
   * 入口——hostedSeat 对 clear/remove 上行显式忽略（助手窗不渲染插话区的既有定案），若让
   * 这条 bar 显形，按钮就成了点了没反应的死键。仅隐藏、不删 DOM，self 形态逐字不变。 */
  body[data-form='assistant'] .pending-queue-bar { display: none !important; }
  /* ASSISTANT-WECHAT-UX-1：微信气泡不标来源——「由 X 发送」是工作会话的代理语义，
   * 助手窗里用户只跟助手对话，标签会让「谁说的」产生歧义。仅隐藏、不删 DOM。 */
  body[data-form='assistant'] .msg-origin-tag { display: none !important; }
  /* PROACTIVE-REPORT-1（2026-11-20 用户拍板）：助手「主动开口」（落定汇报，回的是内部种子）
   * 前面没有用户气泡自证归属，必须露出身份。只解除这一类消息的标签隐藏；普通回答的隐藏
   * 仍是 2026-11-16 定案，逐字不动。选择器比上面三条更具体，同 !important 下由特异性取胜。 */
  body[data-form='assistant'] .msg-ai--proactive .msg-ai-label { display: flex !important; }
  /* ASSISTANT-WECHAT-UX-1 · C 类升档（2026-11-18 排雷后唯一安全项）：代码块复制条
   * 是工作会话的工程工具条——微信式对话里代码块只留正文与语言标签，复制仍可手动
   * 选中。仅隐藏、不删 DOM；self 形态基础规则逐字不变。 */
  body[data-form='assistant'] .code-block__copy { display: none !important; }
  /* 交互输入行（你的补充 / 你答）在此形态上屏到消息流（见 appendInteractiveInput）——
   * 基础样式的 user-select:none 是过程行语义，这里恢复可选中：选中文字才能右键
   * 「引用回复」把内容追加进输入区（复用既有 quoteReply，零新协议）。 */
  body[data-form='assistant'] .round-block__input { user-select: text; }
  /* ASSISTANT-FOOTER-HOVER-1：回答底栏对齐用户消息操作栏的心智（微信式）——
   * 默认隐去、鼠标停在整轮问答上（或键盘聚焦按钮）才浮现；按钮 + 时间 + 终态标签
   * 成组靠右（单边对齐），基础形态的两端分布与恒显逐字不变。
   * 范式与用户操作栏同构（opacity + 位移 + focus-within），不造第二套交互：
   * 那边 hover 气泡容器，这边 hover 整轮容器，都是「碰到这条消息才露操作」。
   * 注：助手形态状态由顶部状态条承载，底栏终态标签随底栏一起 hover 才显，属微信心智
   * 取舍；自助形态的终态恒显（TERMINUS-SSOT-1）不在本作用域，逐字不动。 */
  /* BUBBLE-QUOTE-1（2026-11-18 用户拍板覆盖 11-17「单边靠右」）：助手气泡在左，底栏操作
   * 与用户右侧操作栏成镜像 ⇒ 改单边靠左；同时取消底栏顶部分隔虚线（只在此作用域写
   * border-top:none，self 基础规则逐字不动，虚线令牌的基础引用保留、计数不变）。 */
  body[data-form='assistant'] .round-group__footer:not(.is-pending) {
    justify-content: flex-start;
    border-top: none;
    opacity: 0;
    transform: translateY(-2px);
    transition: opacity var(--dur-base) ease, transform var(--dur-base) ease;
  }
  /* FOOTER-GAP-1（2026-11-25 真机反馈）：助手气泡与底栏按钮之间过松。
   * 基础 footer 的 margin-top + padding-top 合计 8px，此处只在助手形态收到 2px
   * （margin 归零、padding 取 --sp-0），保留一点呼吸但不脱节。独立规则不碰上面的
   * hover / 单边规则，self 形态基础声明逐字不动，令牌引用数也不变。 */
  body[data-form='assistant'] .round-group__footer:not(.is-pending) {
    margin-top: 0;
    padding-top: var(--sp-0, 2px);
  }
  body[data-form='assistant'] .round-group:hover .round-group__footer:not(.is-pending),
  body[data-form='assistant'] .round-group__footer:not(.is-pending):focus-within {
    opacity: 1;
    transform: translateY(0);
  }
  /* 取消 auto margin：否则 flex-end 仍被 auto 吸走余量、把时间重推成两端分布（单边不成立）。
   * 限定 footer 与助手作用域，自助消息操作栏的同类样式不受影响。 */
  body[data-form='assistant'] .round-group__footer .msg-time { margin-left: 0; }
  /* AI 回复改左侧气泡：与 .msg.user 的右侧气泡对称，正文排版唯一来源不变。
   * 身份标签已收起（顶部身份条承载「是谁」），气泡内只留正文。 */
  body[data-form='assistant'] .msg.assistant {
    align-self: flex-start;
    max-width: 85%;
    background: var(--surface-card);
    color: var(--text-primary);
    padding: var(--sp-3, 8px) var(--sp-5, 12px);
    border-radius: var(--radius-lg, 8px) var(--radius-lg, 8px) var(--radius-lg, 8px) var(--radius-sm, 2px);
  }
  /* BUBBLE-MERGE-1（2026-11-20 用户拍板 · 11-21 真机订正补宽度）：同轮多段在助手窗并成一个气泡。
   * 段级数据/锚点/底栏逐字不动——复制与引用本就按整轮合并，段级操作面已退役；
   * 这里只让相邻 assistant 段的背景与圆角连续，保留一处可读段距。
   * 【11-21 真机根因】首版只抹圆角+压内距，未对齐宽度：气泡 align-self:flex-start，
   *   宽度随内容走 ⇒ 前段 239px / 后段 821px，右边界错开 582px，圆角虽平仍是两块。
   *   补 align-self:stretch：两段在 flex 列容器内同撑到 max-width:85%（同一 .round-group
   *   为参照）⇒ 左右边界都对齐，轮廓真正成单矩形。单段轮不匹配这两条规则，宽度形态不变。
   * 段间若夹入会话卡/交互块，相邻兄弟选择器不命中，自然不跨卡片合并。 */
  body[data-form='assistant'] .round-group > .msg.assistant:has(+ .msg.assistant) {
    border-bottom-left-radius: 0;
    border-bottom-right-radius: 0;
    padding-bottom: 0;
    align-self: stretch;
  }
  body[data-form='assistant'] .round-group > .msg.assistant + .msg.assistant {
    border-top-left-radius: 0;
    border-top-right-radius: 0;
    padding-top: var(--sp-2, 6px);
    align-self: stretch;
  }
  /* 顶部状态签：微信「正在输入…」的对应物，文案由 hostedStatusView 域写入 */
  body[data-form='assistant'] .assistant-mode-bar__state {
    color: var(--text-secondary);
    font-style: italic;
  }
  /* 输入区布局：左侧功能群 + 右侧发送按钮 + 状态行
   * 对齐 visual-design-philosopher：发送按钮突出化（最大最亮），其他功能弱化。 */
  #inputFooter {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1, 4px);
    padding: var(--sp-2, 6px) var(--sp-5, 12px) var(--sp-3, 8px);
    flex-shrink: 0;
    box-sizing: border-box;
  }
  /* Composer Row 基类：共享布局契约 */
  .composer-row {
    display: flex;
    align-items: center;
    width: 100%;
  }
  /* Row 1 · 主操作行：左侧功能群 + 右侧发送按钮（两端对齐） */
  .composer-row--main {
    justify-content: space-between;
    align-items: center;
  }
  /* Row 2 · 状态行：弱化显示角色/能力信息；两端分布——左徽章 + 右上下文占用圆环
   * （占用属状态信息归本行，不干扰 Row 1 主操作；圆环在行最右，向上弹出不挤压面板）
   * 分隔（2026-11-04，0.7.0 发版前 UI 优化）：Row 1 控件在 UI-CTL-BORDER-1 后全部无边框，
   * 与 Row 2 实心底色徽章只隔 #inputFooter 的 4px gap ⇒ 真机读成「按钮和徽章混在一起」。
   * 只画线不够（拥挤本身是间距问题），故线 + 顶距一起给：border-top 走既有 --line-solid
   * （面板边框族，与 .context-ring__injection 同源同值，弱于卡片描边 --line-input，
   * 不与卡片边界争读；不新造颜色令牌），padding-top 取 sp-2（6px）补出上下呼吸。
   * 仅样式层改动：不动 Row 1 无边框契约、不加实体边框、不改任何交互与 DOM 层级。 */
  .composer-row--status {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: var(--sq-sm, 18px);
    padding-top: var(--sp-2, 6px);
    border-top: var(--line-solid);
  }
  /* 左侧功能群：Skill ⚡ + 模型 + 润色（次级弱化组）。
   * 允许本组收缩（flex-shrink:1 + min-width:0），窄窗下由内部触发器省略号兜底，
   * 仅右侧发送按钮保持不可收缩，保证「主操作」永远不被挤压消失。 */
  .composer-left {
    display: flex;
    align-items: center;
    gap: var(--sp-2, 6px);
    flex-shrink: 1;
    min-width: 0;
    /* 下拉浮层的层叠上下文基准：加号与模型胶囊自身已是 relative，此处保持既有定位层，
     * 避免菜单浮层在窄窗重排时落到别的 containing block（技能菜单内联后仍守此几何）。 */
    position: relative;
    /* 输入区胶囊触发器去边框的唯一落点（UI-CTL-BORDER-1）：
     * dropdown.ts 的公共规则按 var(--dd-trigger-border) 取值，这里只改取值，
     * 不再另写一条 border 覆盖规则（第二落点会随特异性/注入顺序漂移）。 */
    --dd-trigger-border: none;
  }
  /* 「+」挂载门（COMPOSER-PLUS-1）：Row1 最左唯一聚合入口。capsule 变体复用 dropdown.ts，
   * 仅方形化（28×28 与 .ctl 同高）与去箭头（+ 本身即「添加」语义，再挂 ▾ 是双重承诺）。 */
  .composer-plus.treedd--capsule .treedd__trigger {
    width: var(--sq-xl, 28px);
    min-width: 0;
    padding: 0;
  }
  .composer-plus.treedd--capsule .treedd__trigger::after { content: none; }
  /* 加号菜单左对齐且外层不滚（COMPOSER-PLUS-FLAT-1）：滚动职责下放到技能区，
   * 使「图片 / 引用文件」两个动作项固定在菜单底部，长列表不会把它们挤出可视区。 */
  .composer-plus.treedd--capsule .treedd__menu {
    left: 0;
    right: auto;
    overflow: hidden;
    /* COMPOSER-PLUS-VISUAL-1：只在本门覆写宽度取值——公共 capsule 令牌仍服务 model-picker。
     * 变量取值在 dropdown.ts 的 min()/max() 里消费，视口兜底 calc(100vw - sp-6) 原样保留。 */
    --dd-menu-min-w: var(--composer-plus-menu-w);
    --dd-menu-max-w: var(--composer-plus-menu-w);
  }
  /* 技能菜单已内联：原隐藏 treedd 节点与其命中穿透规则一并退役——两级点击与吞点击的覆盖盒同时消失。
   * .skill-picker 现在是菜单内的内容容器（搜索框 + 列表由 skillPickerView 挂载），独立滚动；
   * flex:1 + min-height:0 是让子容器在 max-height 的 flex 菜单里真正可滚的关键（缺 min-height 会撑破父级）。
   * 图片原常驻按钮 display:none 移出流；点击由加号委托 .click() 复用 imageCapture
   * 二分行为（有能力→选图，无→跳设置），不复制第二份判据。 */
  .composer-plus .treedd__menu > .skill-picker {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    /* 长技能列表的滚动条弱化：细轨 + 与菜单边框同源的滑块色，避免亮条抢读搜索框。 */
    scrollbar-width: thin;
    scrollbar-color: var(--menu-border, rgba(128, 128, 128, 0.4)) transparent;
  }
  /* 搜索框从「列表第一行」里浮出来：静态内嵌底色 + 圆角，与下方技能项分层。
   * 只在本门覆写，公共 .treedd__search 的 sticky / border-bottom / gap 契约不动。 */
  .composer-plus .treedd__search {
    background: var(--surface-inset, rgba(127, 127, 127, 0.15));
    border-radius: var(--radius-sm, 2px);
  }
  .composer-plus .treedd__menu > .treedd__divider,
  .composer-plus .treedd__menu > .treedd__item { flex: 0 0 auto; }
  #imageAttachBtn { display: none; }
  /* 右侧发送按钮容器：唯一主操作，绝不收缩（视觉焦点恒定）。
   * 生成中并列「暂停」按钮（.pause-btn），容器为 flex 横向排列两钮 */
  .composer-right {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: var(--sp-2, 6px);
  }
  /* 状态信息容器 */
  .composer-status {
    display: flex;
    align-items: center;
    gap: var(--sp-2, 6px);
    min-width: 0;
  }
  /* 输入区控件基类：无边框，状态用底色/颜色表达；控件自身禁止再带 border。
   * 可点性 = hover 底色 + 前景色提亮；键盘焦点环压到 1px（全局 2px 对紧凑按钮偏重）。
   * 禁用态只认 aria-disabled——「is-vision-off」等 class 是状态标记（测试/数据面），
   * 视觉统一由本基类承载，避免「class 一套、aria 一套」两份判据。
   * 高度（COMPOSER-GEOM-1）：min-height 取 sq-xl(28) 与 min-width 同档，令图标按钮成正方形，
   * 并与选择器胶囊的 --control-h(28) 齐高——Row1 除发送(32)外同一基线，消除 24/28 参差。 */
  .ctl {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--sq-xl, 28px);
    min-height: var(--sq-xl, 28px);
    border: none;
    border-radius: var(--radius-sm, 2px);
    background: transparent;
    color: var(--text-secondary);
    transition: color var(--dur-base), background var(--dur-base);
  }
  /* 悬停底色用 --surface-hover（toolbar hover），不用 --accent-bg-hover：
   * 后者映射 list.hoverBackground，在 Modern 主题下与输入卡底色（input.background）
   * 几乎同色（Dark #2a2d2e vs #313131 / Light #f0f0f0 vs #ffffff）⇒ 悬停不可感。
   * 不改全局映射（其他消费点依赖 accent 语义），只在本族换既有 token。 */
  .ctl:hover {
    background: var(--surface-hover);
    color: var(--text-primary);
  }
  /* 全局焦点环（tokens.ts）对紧凑控件偏重，这里收窄但保留可见性 */
  .ctl:focus-visible {
    outline: 1px solid var(--border-focus);
    outline-offset: 1px;
  }
  .ctl[aria-disabled='true'] {
    opacity: var(--op-3);
  }
  /* 置灰仍可点（如点击跳设置）：hover 只轻微提亮，不改变「弱」的语义 */
  .ctl[aria-disabled='true']:hover {
    opacity: 0.8;
    color: var(--text-secondary);
    background: transparent;
  }
  /* 选中/开启态：只染前景色，**不写常驻底色**——常驻标记必须由「常驻视觉」（图标染色）承载，
   * 不能借用 hover 底色：--accent-bg-hover 实际映射 --vscode-list-hoverBackground（中性灰），
   * 常驻灰底既「看起来一直处于 hover」，又与 hover 态同底 ⇒ 选中 / hover / 选中+hover 三态不可分。 */
  .ctl--on {
    color: var(--accent);
  }
  /* Composer 当前角色徽章：胶囊 + accent 圆点，展示当前角色名让用户感知定位。
   * 可点跳转（2026-10-13，UX 拍板 A 方案）：点击 → open_settings_tab(roles) → host 打开设置面板「角色」选项卡；
   * 切换执行仍走角色视图「设为当前」→ roles_set_active → agent.switchRolePack 单路径，
   * 本徽章只导航、不承载切换（零并行切换路径）。
   * 形态纪律：外观与旧只读徽章完全一致——不加箭头、不加边框增量，零常驻视觉负担；
   * 「可点」仅经 hover 反馈 + title 提示传达（不加 ▾：与模型选择器同形会误导预期原地展开）。
   * button 化须知：必须清零浏览器默认 border 与 font-family（否则破坏胶囊观感）；
   * 焦点样式走 tokens.ts 全局 focus-visible，此处不自写；textContent 赋值防注入（chatView 更新）。 */
  .role-badge {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1, 4px);
    max-width: 140px;
    padding: var(--sp-hair, 1px) var(--sp-2, 6px);
    font-size: var(--font-xs, 10px);
    font-family: inherit;
    color: var(--text-secondary, #9aa0a6);
    background: var(--surface-code, rgba(127, 127, 127, 0.15));
    border: 0;
    border-radius: var(--radius-pill, 999px);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    user-select: none;
    cursor: pointer;
  }
  /* hover 才出反馈（常驻态零增量）：文字提亮 + 底妆加深，暗示可交互 */
  .role-badge:hover {
    color: var(--text-primary, #cccccc);
    background: var(--surface-hover, rgba(128, 128, 128, 0.2));
  }
  .role-badge::before {
    content: '';
    width: var(--dot-md); height: var(--dot-md);
    border-radius: 50%;
    background: var(--accent, #0e639c);
    flex-shrink: 0;
  }
  /** 小组会议启动图标（角色徽章右侧，Trae 风格 team SVG）
   * 复用 msg-icon-btn 基础样式（size/cursor/focus），差异化：
   *   - 更高优先级视觉（accent 色 + hover 背景）
   *   - roleBadge 相邻时的间距
   *   - hidden 状态（无队伍时隐藏，不占 DOM） */
  .team-meeting-icon {
    margin-left: var(--sp-1, 4px);
    width: var(--sq-sm, 18px); height: var(--sq-sm, 18px);
    padding: var(--sp-0, 2px);
    color: var(--accent, #0e639c);
    border-radius: var(--radius-sm, 2px);
    background: transparent;
    transition: background var(--dur-fast) ease;
  }
  .team-meeting-icon:hover {
    background: var(--accent-hover, #1177bb);
  }
  /* 工具权限徽章（与角色徽章并列，展示工具模式与能力列表） */
  .capability-badge {
    display: inline-flex;
    align-items: center;
    max-width: var(--dim-lg);
    padding: var(--sp-hair, 1px) var(--sp-2, 6px);
    font-size: var(--font-xs, 10px);
    color: var(--accent, #0e639c);
    background: var(--accent-bg-subtle);
    border-radius: var(--radius-pill, 999px);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    user-select: none;
  }
  /* 润色按钮（图标化，弱化样式）：边框/圆角/尺寸基座由 .ctl 提供，此处只留差异。
   * hover 提亮到 accent（比通用 .ctl 的 --text-primary 更有指向性）。
   * 分组缝（COMPOSER-GEOM-1 · 2026-11-26 真机反馈收窄）：左缘 margin 与 .composer-left
   * 的 gap 叠加成 10px 组间缝，把「Skill + 模型」（选择器组）与「润色 + 图片」（动作组）
   * 在视觉上分开；组内仍 6px（组间:组内 ≈ 1.7:1）。原 16px（margin sp-4）经用户真机反馈
   * 「间距过大」后收窄为 sp-1 —— 判据由真机结论改写，非为让守卫转绿而放宽。
   * 只加 margin 不动 DOM：不新增 wrapper、不碰生产/测试双骨架，零结构伤；固定 28px 宽
   * 不触发 narrowWidthGuard（它只管 max-width），窄窗下 flex-shrink 由胶囊省略号兜底。 */
  .polish-btn-icon {
    width: var(--sq-xl, 28px);
    height: var(--sq-xl, 28px);
    margin-left: var(--sp-1, 4px);
    padding: 0;
    cursor: pointer;
  }
  /* 空态禁用（POLISH-EMPTY-1）：与 .send-btn-primary:disabled 同一弱化范式与令牌；
   * hover / active 只在可用态生效，避免「置灰却能提亮」的假 affordance。 */
  .polish-btn-icon:hover:not(:disabled) {
    color: var(--accent, #0e639c);
  }
  .polish-btn-icon:active:not(:disabled) { transform: scale(0.95); }
  .polish-btn-icon.loading {
    opacity: var(--op-5);
    pointer-events: none;
  }
  .polish-btn-icon:disabled { opacity: var(--op-3); cursor: not-allowed; }
  .polish-btn-icon.loading svg { animation: spin var(--dur-spin) linear infinite; }

  /* 上传图片按钮（IMG-2 Q3，常驻 D27）：与润色按钮同一图标化弱化范式。
   * 置灰态 = 「is-vision-off」（class + aria-disabled，不用 disabled——按钮保持可点跳设置）；
   * 视觉弱化由 .ctl[aria-disabled='true'] 承载（class 只作状态标记，不再自写 opacity/border）。 */
  .image-attach-btn {
    width: var(--sq-xl, 28px);
    height: var(--sq-xl, 28px);
    padding: 0;
    cursor: pointer;
  }
  .image-attach-btn:hover {
    color: var(--accent, #0e639c);
  }
  .image-attach-btn:active { transform: scale(0.95); }

  /* 技能内容容器（内联在加号面板内）：窄触发器令牌消费点保留——斜杠与加号共用同一菜单，
   * 若日后恢复显名入口可直接复用该变量，无需再动令牌层。当前加号是方形触发器，不消费它；
   * 菜单宽度仍走 dropdown.ts 的 --dd-menu-*。当前项高亮与禁用弱化见本块下方 .is-active / .is-disabled。 */
  .skill-picker { --dd-trigger-max-w: var(--dd-trigger-max-w-narrow); }
  /* 输入区下拉触发器残余差异（作用域仅限 .composer-left）：
   * 边框已改由 --dd-trigger-border: none（见上方 .composer-left）单点取值，此处**不再**
   * 写 border 覆盖；历史切换等其他胶囊仍保留 dropdown.ts 的默认描边。
   * 圆角 / 底色仍在此声明：它们不是本族开关，且 .ctl 基类（0,1,0）压不过胶囊规则（0,2,0），
   * 删掉会退回 6px 圆角 + 卡片底色（视觉回归）。 */
  .composer-left .treedd--capsule .treedd__trigger {
    border-radius: var(--radius-sm, 2px);
    background: transparent;
  }
  .composer-left .treedd--capsule .treedd__trigger:hover {
    background: var(--surface-hover);
    color: var(--text-primary);
  }
  /* 选中态（Skill 已挂载）：常驻标记 = accent 文字染色（0,3,0 用于压过 capsule 公共 color 0,2,0），
   * 不写常驻底色（理由同 .ctl--on）。hover 时补灰底并保住 accent 染色——
   * 0,4,0 且位于 base .treedd__trigger:hover 之后，故不会被压回主色文字。 */
  .composer-left .treedd--capsule .ctl--on {
    color: var(--accent);
  }
  .composer-left .treedd--capsule .ctl--on:hover {
    color: var(--accent);
    background: var(--surface-hover);
  }
  .skill-picker .treedd__item.is-active {
    color: var(--accent, #0e639c);
    font-weight: 600;
  }
  /* 已禁用技能：弱化主色 + 后缀「已禁用」徽记（.treedd__item-note 定义在 dropdown.ts）。
   * 刻意**不隐藏**条目——与设置页同款语义（禁用的是可见性，不是存在性）；也刻意**不拦截**选择：
   * 真源判定在 host（isSkillDisabled），webview 拒绝会在配置重载后假拒绝。
   * 定义顺序在 .is-active 之后 ⇒ 禁用项即使被选中也保持弱化（选中态靠 font-weight 600 体现）。 */
  .skill-picker .treedd__item.is-disabled { color: var(--text-secondary, #9aa0a6); }

  /* 附件行（选择态行）：在 #inputWrap 盒内、textarea 上方——你亲手选的（skill，将来图片/手动记忆等）
     排在文字上方；盒外留给系统运行时条，来源由物理位置分界。
     横向 padding 对齐 textarea 文字列（sp-6）；空态 hidden 零高度，盒子不预留空行。 */
  .skill-chip-row {
    display: flex;
    align-items: center;
    gap: var(--sp-2, 6px);
    /* 单轨（HOST-CTX-10，2026-10-20）：**不折行**——挂 4 个引用就吃掉输入框上方近一半
     * 高度（真机截图实锤），而这里展示的是「附加了什么」，不是正文，占多行不划算。
     * 溢出改横向滚动，滚动条刻意隐藏（侧栏里一根横条比折行更吵）；
     * 「还有内容」的线索交给边缘渐隐（见下方 is-overflow-*），不靠滚动条。
     * ⚠️ 溢出**只能滚动、不能让 chip 缩**（.skill-chip 带 flex:0 0 auto）：缩到 120px 时
     * 三个同目录文件的名字会截断在同一处，恰好把「第2章 / 第7章」这个区分点吃掉。 */
    flex-wrap: nowrap;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
    /* 底部留 6px：全局焦点环 outline 2px + offset 2px 会向外扩 4px，而滚动容器在
     * padding box 裁切——不留就会被切掉下半圈（键盘用户可见，鼠标用户永远发现不了）。 */
    padding: var(--sp-2, 6px) var(--sp-6, 16px);
    flex-shrink: 0;
  }
  .skill-chip-row::-webkit-scrollbar {
    display: none;
  }
  /* 边缘渐隐 = 单轨下「这一侧还有 chip」的唯一可见线索。
   * 只渐隐真正被截断的那一侧（JS 按 scrollLeft 切类），静止态不渐隐——
   * 否则单枚 chip 的圆形胶囊会被剜掉一块，看着像渲染 bug。
   * mask 用 alpha 通道，颜色无所谓；不引入新令牌。 */
  .skill-chip-row.is-overflow-start {
    mask-image: linear-gradient(to right, transparent, #000 16px);
  }
  .skill-chip-row.is-overflow-end {
    mask-image: linear-gradient(to right, #000 calc(100% - 16px), transparent);
  }
  .skill-chip-row.is-overflow-start.is-overflow-end {
    mask-image: linear-gradient(
      to right,
      transparent,
      #000 16px,
      #000 calc(100% - 16px),
      transparent
    );
  }
  .skill-chip {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1, 4px);
    /* 单轨前提：chip 不参与压缩（理由见 .skill-chip-row 注释）——名字保持可辨，
     * 装不下就让行滚动，而不是把三个名字都截成同一个前缀。 */
    flex: 0 0 auto;
    max-width: 220px;
    padding: var(--sp-0, 2px) var(--sp-2, 6px);
    font-size: var(--font-xs, 10px);
    line-height: var(--lh-snug);
    color: var(--accent, #0e639c);
    background: var(--accent-bg-subtle);
    border: 1px solid var(--accent, #0e639c);
    border-radius: var(--radius-pill, 999px);
    white-space: nowrap;
  }
  /* 常驻锁（pinned）**刻意不在 chip 级做视觉**——钉住与否的表达单点落在 chip 内的 🔒
   * 按钮（形状 lock/lock-open + .is-on 着色，均由 JS 从 pinned 投影）。
   * 不再用 chip 底色的理由（两条，各自独立成立）：
   *   ① 下方 .is-disabled 的 background: transparent 会覆盖它 ⇒ 禁用技能钉住后视觉归零；
   *   ② --accent-bg-subtle 与 --accent-bg-active 是同色系浅底，肉眼几乎不可辨（真机实测）。
   * 状态只留一个表达通道，杜绝两处漂移（SSOT）。钉住者的顺序差异由渲染侧稳定排序
   * 上浮表达，与底色无关。
   * ⚠️ 因此本文件**没有 .is-pinned 选择器**；JS 仍给 chip 挂该 class，其唯一职责是
   * **chip 级状态标记与测试锚点**（无视觉职责），勿据此以为漏写了样式。 */
  /* 已禁用技能 chip：虚线边框 + 次要色，与「已挂载且生效」的实线 accent 形态区分。
   * 语义 = 挂在输入框上但发送时不会注入；用户可据此自行移除或去设置里启用。 */
  .skill-chip.is-disabled {
    color: var(--text-secondary, #9aa0a6);
    background: transparent;
    border: 1px dashed var(--text-secondary, #9aa0a6);
  }
  /* 失效 chip（会话元数据里锁着、对象已不存在：文件被删 / 技能被删或改名）：
   * 与 .is-disabled 共用灰虚线观感（同属「挂着但不会生效」），语义差别由后缀文案
   * 「已失效」/「已禁用」承担——前者 = 对象不在了，后者 = 对象还在但被关。
   * ⚠️ 不做删除线：chip 内含按钮与 SVG 图标，整枚划线会波及控件本身。 */
  .skill-chip.is-missing {
    color: var(--text-secondary, #9aa0a6);
    background: transparent;
    border: 1px dashed var(--text-secondary, #9aa0a6);
  }
  /* 钉住的大技能（体积提示生效时放宽上限）：后缀「此文 X 万字，每轮都会发送」必须完整可读，
   * 220px 会把提示本身 ellipsis 成半句——比不提示更糟（用户误读为文件名的一部分）。 */
  .skill-chip.is-large {
    max-width: var(--dim-3xl);
  }
  /* 活动文件 chip（第三种 chip）：基类仍走 .skill-chip，此处只补两件按钮态必需物——
   * ① font-family 继承（关闭态整枚是 <button>，UA 默认字体会与相邻 span chip 不一致）；
   * ② pointer（关闭态可点回开）。不改颜色：attached 用 accent 实线、suppressed 复用
   * 上方 .is-disabled 的虚线次要色——「挂着但不会生效」正是它的语义。 */
  .active-file-chip {
    font-family: inherit;
  }
  .active-file-chip[data-active-file='suppressed'] {
    cursor: pointer;
  }
  /* 注入型上下文 chip（**第四种** chip，HOST-CTX-4）：与引用 chip 并排在同一行，二者差别
   * 是「带不带内容」——引用只挂指针、注入本轮就把内容塞进信封。这个差别必须**看得见**，
   * 故用**形状 + 颜色双通道**表达，任一通道单独失效（色觉差异 / 窄面板只剩图标）仍可辨：
   *   ① 形状：圆角矩形（技能 / 引用 / 活动文件一律胶囊 999px）；
   *   ② 颜色：warn 实线边框 + warn 文字（其余三种走 accent）；
   *   ③ 图标：⚠（其余三种是 file / folder / lock）。
   * ⚠️ 刻意**不用**半透明 / 低对比度：真机证过半透明 chip 看着像没渲染出来（CTX-17 教训）。
   * 底色走 surface-code（中性）而非 accent-bg-subtle：warn 边框已经承担了识别职责，
   * 再叠 accent 底色会与「引用 chip」撞色，反而削弱①以外的通道。 */
  .injection-chip {
    color: var(--warn, #d7ba7d);
    background: var(--surface-code, rgba(127, 127, 127, 0.15));
    border: 1px solid var(--warn, #d7ba7d);
    border-radius: var(--radius-sm, 2px);
  }
  .skill-chip__icon { font-size: var(--font-sm, 11px); line-height: var(--lh-flat); flex-shrink: 0; display: inline-flex; align-items: center; }
  .skill-chip__icon svg { display: block; }
  .skill-chip__name { overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  /* 引用 chip 行号 span（#L5-L24 / #L7）：与路径 span 对等可点（open_ref 的定位目标），
   * 但**不参与截断**——窄路径下 ellipsis 吃掉路径尾部时，行号必须完整可辨可点。
   * 颜色继承 chip 的 accent；可点性只靠 hover 下划线 + pointer 表达，不引入新令牌。 */
  .skill-chip__range {
    flex-shrink: 0;
    white-space: nowrap;
  }
  /* 引用 chip 的可点域 = 路径 / 行号两个 span，**刻意不是整枚 chip**：🔒 与 ✕ 两个按钮
   * 在 chip 内，整枚可点会把按钮点击也卷进跳转（冒泡冲突，需逐按钮 stopPropagation 兜）。
   * 作用域用 #refChips 限定——技能 chip 同名 class 但不可点，不继承该指针/下划线。 */
  #refChips .skill-chip__name,
  #refChips .skill-chip__range {
    cursor: pointer;
  }
  #refChips .skill-chip__name:hover,
  #refChips .skill-chip__range:hover {
    text-decoration: underline;
  }
  /* chip 后缀徽记：与下拉项 .treedd__item-note 同语义、同观感（各自 BEM 归属） */
  .skill-chip__note {
    flex-shrink: 0;
    font-size: var(--font-xs, 10px);
    opacity: var(--op-8);
  }
  /* 移除按钮内的 close 图标（SVG）；ref-chips__clear（CTX-7 清空全部引用）与单删 ✕
   * 同形同观感——批量出口不另造样式，并列进同一选择器组（一份规则、多锚点） */
  .skill-chip__remove svg,
  .skill-chip__pin svg,
  .ref-chips__clear svg { display: block; }
  .skill-chip__remove,
  .skill-chip__pin,
  .ref-chips__clear {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--icon-sm);
    height: 15px;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: inherit;
    font-size: var(--font-base, 13px);
    line-height: var(--lh-flat);
    cursor: pointer;
  }
  /* 常驻锁 🔒 = 状态载体，**常显不藏**：状态必须在不 hover、键盘操作、触屏下都可读。
   * （✕ 同样是常显不藏——见下方注释：隐藏的代价是空洞与抖动，两个按钮都不藏。）
   * 二态双通道：形状（lock 闭合 / lock-open 开口，JS 投影）+ 着色（次要色 / accent）。 */
  /* 弱化**只用降色、不用降透明度**：半透明图标在真机下观感像「没渲染好 / 被禁用」
   * （用户实测反馈），而灰色是完全不透明但依然不抢眼——信号清晰、视觉安静，两者兼得。
   * 二态靠 **形状（开口/闭合）+ 颜色（灰/accent）** 两个明确通道，不依赖透明度。 */
  .skill-chip__pin {
    color: var(--text-secondary);
  }
  /* 已钉住（常驻）：形状闭合 + accent 实色。着色在按钮自身，不被 .is-disabled 影响 */
  .skill-chip__pin.is-on {
    color: var(--accent);
  }
  /* 🔒 的 hover 只改背景、不改颜色——若 hover 把颜色提到 accent，未钉住的锁会在鼠标下
   * 伪装成钉住态（曾与 .is-pinned 撞同一 --accent-bg-active，属同一类混淆源）。 */
  .skill-chip__pin:hover {
    background: var(--accent-bg-subtle);
  }
  /* 移除 ✕ = 动作，**常显 + 降色**（次要色，完全不透明），hover 提亮并转失败色提示破坏性。
   * 与 🔒 未钉态共用同一套「常显 + 降色」语言：同一 chip 内的两个按钮必须是同一种可见性
   * 语言，否则视觉逻辑不自洽（SSOT：一类元素一种处理）。
   * 显隐方案三易其稿，终态理由（单元绿不算数，真机才是判据）：
   *   ① hover 才显形（opacity: 0 + 保留占位）⇒ 真机留常驻 15px 空洞，比一枚淡 ✕ 更突兀；
   *   ② 改 display: none 消空洞 ⇒ hover 时 chip 宽度突变、同行 chip 位移，且鼠标停边缘
   *      会「变宽→移出→变窄→移入」振荡；
   *   ③ 常显但压 opacity 到 0.75 ⇒ 真机观感「淡淡的像没渲染好 / 被禁用」；
   *   ④ 终态 = 常显 + 降色（**降噪走颜色，不走隐藏、也不走透明度**）：同时避开空洞、
   *      抖动与残影观感，可发现性与可点击性不丢，也无需 :focus-visible 兜底（本就可见）。 */
  .skill-chip__remove {
    color: var(--text-secondary);
    transition: color var(--dur-base) ease;
  }
  /* 破坏性动作 hover 用更深的 active 底 + 失败色，与 🔒（状态按钮，hover 只给 subtle 底）
   * 有意区分——不是不一致，是语义不同：确认删除需要更强的视觉重量。
   * ⚠️ 此处是 --accent-bg-active 在样式层**唯一**的消费点，改掉它会让该令牌变僵尸
   * （tokensClosure「无僵尸令牌」守卫当场红）；要改配色须先安排去处。 */
  .skill-chip__remove:hover,
  .ref-chips__clear:hover {
    background: var(--accent-bg-active);
    color: var(--status-fail);
  }

  /* ============ 附件行内的图片 chip（粘贴 / 拖入采集；2026-11-11 并入 #refChips） ============
   * 与引用 chip 同构、同行（复用 .skill-chip-row / .skill-chip），此处只加两条差异：
   *   ① **校验未通过的候选必须看得见**（方案 D7 二级语义：不静默丢弃）。用虚线轮廓 + 失败色
   *      而不是删除线或隐藏：它仍是一枚「可 × 掉的 chip」，结构预期与成功项一致，只是颜色说明
   *      状态——降噪一律走颜色，不走隐藏（与 .skill-chip__remove 的取舍同源）。
   *   ② 拖入经过时的落点提示：拖拽全程鼠标在动、静态界面没有任何线索，
   *      不标出落点用户到松手那一刻都在猜。 */
  #refChips .image-chip--rejected {
    outline: 1px dashed var(--status-fail);
    outline-offset: -1px;
    color: var(--status-fail);
  }
  #inputWrap.is-image-drag {
    outline: 1px dashed var(--accent);
    outline-offset: -1px;
  }
  /* 探针期标记 .image-chip--probe（「未接入」）已随发送链路接线**连同规则与加类一起删除**
   * （IMG-2 第 9 子块）：它存在的唯一理由就是「采集已通、发送未接」，留着即永久免责声明。 */

  /* ============ 图片悬停预览（IMG-2 · 磁盘预览） ============
   * 单例浮层挂在 body（绝对定位，坐标由 JS 按 chip 位置算）：进入才设图源、离开即清，
   * 一枚 chip 不长期持有位图。显隐走 hidden 属性，display 兜底由全局规则统一负责
   * （规则 10 的同款判据：author 层 display 会盖掉属性，故此处不写逐元素兜底）。
   * 加载失败态由 JS 切成文本态「预览加载失败」，chip 本身保持不动。
   * 注意文案只说加载失败、不说文件不存在：img.onerror 是**请求失败**信号而非存在性判据
   * （缓存命中时压根不发请求），详见 helpers/imageCapture.ts 的 showPreview JSDoc。
   * ⚠️ 本文件是 TS 模板字符串，注释里禁写反引号（会终止字符串，见 tsc 报的 ')' expected）。 */
  .image-chip-tip {
    position: absolute;
    display: flex;
    flex-direction: column;
    gap: var(--sp-1, 4px);
    padding: var(--sp-2, 6px);
    /* IMG-11：固定 320 上限在窄面板（实测 278px）下没有「可用宽度」兜底 ⇒ 浮层比视口还宽。
     * placeTip 的水平夹取此时无解（maxLeft < minLeft 会被 Math.max 兜底回左边距）⇒ 溢出并出横向滚动条。
     * 减 var(--sp-6) = 16px，等于 placeTip 的左右安全边距各 8，两处同源；改动时须同步该函数。 */
    max-width: min(var(--dim-2xl), calc(100vw - var(--sp-6)));
    background: var(--surface-card, #252526);
    border: var(--line-input);
    border-radius: var(--radius-md, 8px);
    box-shadow: var(--shadow-card, 0 2px 8px rgba(0, 0, 0, 0.15));
    font-size: var(--font-sm, 11px);
    color: var(--text-input, #cccccc);
    z-index: var(--z-tip);
  }
  /* 预览图上限 = 提示卡最大宽高档（与浮层同源刻度）：只影响绘制尺寸、不减少解码体量
   * （残余风险已在方案里如实登记，不靠转码解决）。 */
  .image-chip-tip__img {
    display: block;
    /* 相对浮层内容区收缩：固定 320 会让替换元素的内在宽度撑破已收窄的容器（IMG-11） */
    max-width: 100%;
    max-height: var(--dim-2xl);
    object-fit: contain;
  }
  .image-chip-tip__text {
    padding: var(--sp-1, 4px) var(--sp-2, 6px);
  }

  /* 动画：spin for loading state */
  @keyframes spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }

  /* ============ Components：模型选择器（capsule 变体差异定制） ============
   * 通用胶囊外观统一在 dropdown.ts 的 .treedd--capsule 变体（一次定义，面板复用），
   * 消除面板各自覆写组件默认样式带来的重复 + !important。
   * 本区块只做差异定制：宽度自适应模型名（对齐 Trae）+ 菜单尺寸 + 激活项高亮。
   * 面板通过 extraClass="model-picker treedd--capsule" 启用变体。 */
  .model-picker {
    flex: 1 1 auto; /* 窄窗下与左组其余项一起收缩，交给内部 max-width 省略 */
    min-width: 0;
    /* 差异定制变量（capsule 变体读取）：超长模型名兜底省略 + 菜单尺寸。
     * 触发器兜底沿用 L3 默认（--dd-trigger-max-w: 200）——本面板不需加宽，故不覆写；
     * 菜单尺寸经 tokens.ts 具名令牌供值（下限窄档 / --dim-xl 上限复用），
     * 覆写只留 var() 引用、禁裸值（A 类债收口，1:1 零视觉变化）。 */
    /* MODEL-PICKER-ELASTIC-1：菜单宽度随内容弹性收缩，不再被 200px 下限撑成固定宽。
     * min 取既有窄档 --dd-trigger-max-w-narrow(120)：短模型名菜单贴内容、长名由 max(--dim-xl 280) 兜底；
     * 两档都是 tokens.ts 既有令牌，零新增裸值 / 令牌，公共 capsule 160/240 与视口兜底不动。 */
    --dd-menu-min-w: var(--dd-trigger-max-w-narrow);
    --dd-menu-max-w: var(--dim-xl);
  }
  /* MODEL-PICKER-NOWRAP-1：模型名整名单行，菜单由内容自然撑宽（上限仍 --dim-xl）。
   * 只覆写本菜单项——公共 .treedd__item 仍服务会话历史/技能等可换行场景；
   * ellipsis 兜底超长名，防 nowrap 把文字挤出浮层（与触发器 dd-trigger-name 同构）。 */
  .model-picker .treedd__item {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .model-picker .treedd__item.is-active {
    /* 选中态双通道：accent 文字之外补既有 hover 同款浅底（复用菜单令牌、零新裸值），
     * 高对比 / 强制颜色模式下颜色通道被抹平时仍有底纹区分；与 hover 同令牌不造第二真源。 */
    background: var(--menu-selection-bg);
    color: var(--accent, #0e639c);
    font-weight: 600;
  }
  /* MODEL-PICKER-NEW-1：新出现的模型加左侧竖条，语义 = 刚出现（非已保存/已切换）。
   * inset 阴影 ⇒ 不占盒宽、不进 textContent，模型名单行省略与触发器文案都不被污染；
   * accent 与选中态同色但形态不同（竖条 vs 浅底），二者正交可并存。宽度走既有 sp-0 令牌。 */
  .model-picker .treedd__item.is-new {
    box-shadow: inset var(--sp-0, 2px) 0 var(--accent, #0e639c);
  }
  /* 模型触发器位于左组（非右缘），菜单左对齐往右展开，避免向右溢出面板裁切 */
  .model-picker.treedd--capsule .treedd__menu { left: 0; right: auto; }
  .treedd__empty {
    padding: var(--sp-3, 8px) var(--sp-4, 10px);
    font-size: var(--font-md, 12px);
    color: var(--text-secondary, #9aa0a6);
    text-align: center;
  }

  /* ============ Components：发送按钮（单图标突出化） ============
   * 右侧唯一主操作：固定 32px 方钮，仅图标（发/停两态），视觉焦点恒定、窄窗省空间。
   * 文字走 title/aria-label 可访问性兜底（panel 标记 + chatView 事件）。 */
  .send-btn-primary {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--sq-2xl, 32px);
    height: var(--sq-2xl, 32px);
    padding: 0;
    border-radius: var(--radius-md, 6px);
    border: none;
    background: var(--accent, #0e639c);
    color: var(--accent-foreground, #ffffff);
    cursor: pointer;
    transition: background var(--dur-base) ease, filter var(--dur-base) ease, transform var(--dur-fastest) ease;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.1);
  }
  .send-btn-primary:hover:not(.loading) {
    filter: brightness(1.08);
    background: var(--accent-hover, #1177bb);
  }
  .send-btn-primary:active:not(.loading) { transform: scale(0.97); }
  /* 实心主按钮无边框，只需与 .ctl 同款的紧凑焦点环（全局 2px 在此偏重） */
  .send-btn-primary:focus-visible {
    outline: 1px solid var(--border-focus);
    outline-offset: 1px;
  }
  /* 发送按钮三态图标：通过 data-icon 注入 SVG，用 display 切换显隐 */
  .send-btn-primary .send-icon,
  .send-btn-primary .stop-icon,
  .send-btn-primary .play-icon {
    display: block;
    width: var(--sq-xs, 16px);
    height: var(--sq-xs, 16px);
  }
  .send-btn-primary .send-icon { display: block; }
  .send-btn-primary .stop-icon { display: none; }
  .send-btn-primary .play-icon { display: none; }
  /* 生成中：切换为停止按钮（同尺寸方钮，视觉重心同步，不跳动） */
  .send-btn-primary.loading {
    background: var(--surface-hover, rgba(128,128,128,.2));
    color: var(--text-secondary, #9aa0a6);
    cursor: pointer;
  }
  .send-btn-primary.loading .send-icon { display: none; }
  .send-btn-primary.loading .stop-icon { display: block; }
  /* 暂停中：按钮切为「继续」语义（▶ 播放图标）——用户点击恢复执行 */
  .send-btn-primary.paused .send-icon { display: none; }
  .send-btn-primary.paused .stop-icon { display: none; }
  .send-btn-primary.paused .play-icon { display: block; }
  .send-btn-primary:disabled { opacity: var(--op-3); cursor: not-allowed; }

  /* 暂停按钮：生成中与「停止」并列的软暂停入口。
   * 次级控制，视觉弱化（浅底 + 次级前景），与主发送按钮共列于右缘；
   * display/居中/无边框/圆角由 .ctl 提供，此处只留尺寸与色值差异。
   * hidden 由 chatView.setStatus 控制——仅生成中暴露，暂停/空闲态收回。 */
  .pause-btn {
    flex-shrink: 0;
    width: var(--sq-2xl, 32px);
    height: var(--sq-2xl, 32px);
    padding: 0;
    background: var(--surface-hover, rgba(128,128,128,.2));
    color: var(--text-secondary, #9aa0a6);
    cursor: pointer;
    transition: background var(--dur-base) ease, color var(--dur-base) ease, transform var(--dur-fastest) ease;
  }
  .pause-btn:hover {
    background: var(--surface-code, rgba(127, 127, 127, 0.15));
    color: var(--text-primary, #cccccc);
  }
  .pause-btn:active { transform: scale(0.97); }

  /* ============ Components：活动状态区 · 主状态条 ============ */
  /* 会话异常等错误级反馈 + 低扰 info 统一走单一主状态条（#activityBar），不插入消息区，
   * 不污染对话历史。错误显示期间低扰不打断（优先级保护）；被覆盖的
   * 提示进抽屉「活动」时间段历史回溯（见下方 .status-dock__timeline）。
   * 分级：error 醒目（inputValidation error 色）、info 低扰（同记忆语义）。
   * [hidden] 显隐由 tokens.ts 全局 [hidden]{display:none!important} 统一兜底。 */
  .activity-bar {
    display: flex;
    align-items: center;
    gap: var(--sp-2, 6px);
    padding: var(--sp-3, 8px) var(--sp-5, 12px);
    font-size: var(--font-md, 12px);
    line-height: var(--lh-snug);
    flex-shrink: 0;
    border-bottom: var(--line-solid);
  }
  .activity-bar.info {
    color: var(--text-secondary, #9aa0a6);
    background: var(--feedback-info-bg);
  }
  .activity-bar.error {
    color: var(--feedback-error-fg);
    background: var(--feedback-error-bg);
  }
  /* activityBar 操作按钮（框架就绪，宿主暂未接入可重试错误） */
  .activity-bar__text { flex: 1 1 auto; }
  .activity-bar__action {
    flex-shrink: 0;
    padding: var(--sp-hair, 1px) var(--sp-2, 6px);
    font-size: var(--font-sm, 11px);
    color: var(--accent, #0e639c);
    background: transparent;
    border: var(--line-solid);
    border-radius: var(--radius, 6px);
    cursor: pointer;
  }
  .activity-bar__action:hover {
    background: var(--surface-hover, rgba(128,128,128,.2));
  }

  /* ============ Components：瞬态提示浮层（UI-TOAST-1 · 活动条浮层化） ============ */
  /* 真机反馈（2026-10-24）：活动条原是流内 flex 条，每次弹出把 #messages(flex:1) 压矮
   * 约一行高、2.5s 后弹回 ⇒ 会话记录反复微跳（全轮 11 个发射点，正常一轮响 2-4 次），
   * 用户原话「蓝条影响会话记录显示」。浮层化后：主位为 activity 时本条不再是流内条，
   * 由 dock.resolve() 搬进 #activityToastSlot（零高度定位锚，夹在消息区与抽屉区之间），
   * 以绝对定位向上浮出。
   * 形态 = 全局通知 toast 同款（对齐 settings-toast：surface-card + 描边 + toast 阴影
   * + 圆角；error 换反馈色）——层级 --z-bar（tokens.ts 该层注释：「输入区与 toast：
   * 承载浮层、盖住消息区」）：盖住消息区，不盖抽屉入口/时间段/输入区。info 不再用
   * inputValidation 蓝底——载体换「弹窗」后颜色语义随形式对齐（蓝底是流内条旧形态），
   * error 保持 fail-visible；被收进抽屉（#dockControls）时仍是流内条原形态（is-toast
   * 类只在浮层主位时存在，两形态不并存）。
   * confirm 在场时浮层抑制不靠 CSS：activity 非 dock 主位 ⇒ 根本不进槽（见 dock.resolve()
   * 的 activityToast 判据，由 confirm 恒主位涌现）。 */
  #activityToastSlot {
    position: relative; /* 浮层定位块（唯一职责；零高度不占流） */
    height: 0;
    flex: 0 0 auto;
  }
  /* 必须在 .activity-bar.info/.error 之后声明：同 specificity(0,2,0) 靠源序覆盖底色 */
  .activity-bar.is-toast {
    position: absolute;
    left: var(--sp-5, 12px);
    right: var(--sp-5, 12px);
    bottom: calc(100% + var(--sp-2, 6px));
    z-index: var(--z-bar);
    border: var(--line-solid);
    border-radius: var(--radius, 6px);
    box-shadow: var(--shadow-toast);
    background: var(--surface-card, #252526);
    color: var(--text-primary, #cccccc);
  }
  .activity-bar.is-toast.error {
    background: var(--feedback-error-toast-bg);
    color: var(--text-error, #f14c4c);
    border-color: var(--feedback-error-toast-border);
  }

  /* ============ Components：任务进度常驻条（任务驱动多步闭环，单轨） ============ */
  /* LLM 调用 task_table_write/update 建表时显示的顶部常驻进度条（#planBar）：默认一行
   * N/M + 进度条 + 当前 active 任务项摘要，点击展开锚定浮层看全量任务项 + planItemLog。
   * 单轨设计：与 #messages **同级**的固定插槽（非其子节点——滚动容器内一滚即消失），
   * 运行时不渲染 inline 轨。只读展示内核 checkpoint.plan，状态色约定
   * （done=--status-pass 完成 / active=--accent 进行中 / blocked=--status-fail / pending=次级灰）。
   * 属于 checkpoint 执行态展示，不参与 round-block 过程事件复原。 */
  .plan-bar {
    position: relative; /* 锚定浮层以本插槽为定位基准（top:100% 紧贴其下） */
    flex: 0 0 auto; /* 与 session-title-bar 同级非缩放，不随 #messages 滚动 */
    z-index: var(--z-float); /* 高于消息区（z-index:1），浮层展开时可覆盖对话内容 */
    background: var(--surface-card, #252526);
    border-bottom: var(--line-solid);
  }
  .plan-bar__head {
    display: flex; align-items: center; gap: var(--sp-3, 8px);
    width: 100%; padding: var(--sp-2, 6px) var(--sp-5, 12px);
    background: transparent; border: none; cursor: pointer;
    font: inherit; color: inherit;
  }
  .plan-bar__head:hover { background: var(--surface-hover, rgba(128, 128, 128, 0.2)); }
  .plan-bar__head:focus-visible { box-shadow: inset 0 0 0 1px var(--border-focus); outline: none; }
  .plan-bar__count {
    flex-shrink: 0; font-size: var(--font-xs, 10px); font-weight: 600;
    color: var(--text-primary, #cccccc);
  }
  .plan-bar__progress {
    flex: 1; height: 4px; min-width: var(--dim-md);
    background: var(--border-panel, rgba(128,128,128,.4));
    border-radius: var(--radius-sm, 2px); overflow: hidden;
  }
  .plan-bar__fill {
    display: block; height: 100%;
    background: var(--accent, #0e639c);
    border-radius: var(--radius-sm, 2px);
    transition: width var(--dur-slow) ease-out;
  }
  .plan-bar__current {
    flex-shrink: 0; max-width: 40%;
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .plan-bar__chevron {
    flex-shrink: 0; display: inline-flex; align-items: center;
    color: var(--text-secondary, #9aa0a6);
  }
  /* SVG 指示器尺寸适配 */
  .plan-bar__chevron svg { display: block; width: var(--icon-3xs); height: var(--icon-3xs); }
  /* 锚定浮层：紧贴常驻条下方（top:100%），全量任务项列表 + planItemLog；卡片 + 阴影浮于对话上方。
   * 非 modal（无遮罩）：看进度时需同时看正文。max-height 超限滚动 */
  .plan-bar__panel {
    position: absolute; left: 0; right: 0; top: 100%;
    padding: var(--sp-2, 6px) var(--sp-5, 12px) var(--sp-3, 8px);
    background: var(--surface-card, #252526);
    border-bottom: var(--line-solid);
    box-shadow: var(--shadow-card, 0 2px 8px rgba(0,0,0,.15));
    max-height: var(--dim-2xl); overflow-y: auto;
    font-size: var(--font-md, 12px); line-height: var(--lh-normal);
    color: var(--text-secondary, #9aa0a6);
  }
  .plan-board-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  /* 任务节点折叠：每个任务项一个 details，summary = 序号+描述+状态徽标，
     展开后展示该任务项关联的任务项推进记录（planItemLog） */
  .plan-item {
    margin: var(--sp-1, 4px) 0;
    padding-left: var(--sp-2, 6px);
  }
  .plan-item summary {
    display: flex; align-items: baseline; gap: var(--sp-2, 6px);
    cursor: pointer; user-select: none; outline: none;
  }
  .plan-item summary:focus-visible { box-shadow: 0 0 0 1px var(--border-focus); }
  .plan-item-title { flex: 1; word-break: break-all; }
  .plan-item-badge {
    flex-shrink: 0; font-size: var(--font-xs, 10px);
    opacity: var(--op-8);
  }
  .plan-item-rounds {
    margin: var(--sp-1, 4px) 0 var(--sp-1, 4px) var(--sp-4, 10px);
    padding-left: var(--sp-2, 6px);
    border-left: var(--line-solid);
  }
  .plan-item-round { font-size: var(--font-xs, 10px); padding: var(--sp-1, 4px) 0; }
  .plan-item-done { color: var(--status-pass, #4ec9b0); }
  .plan-item-done .plan-item-title { text-decoration: line-through; }
  .plan-item-active { color: var(--accent, #0e639c); font-weight: 500; }
  .plan-item-active .plan-item-title { font-weight: 600; }
  .plan-item-blocked { color: var(--status-fail, #f14c4c); }
  /* pending：默认次级灰（继承 .plan-bar__panel 的 text-secondary，无需额外规则） */

  /* plan-board planItemLog 行内相对时间标签 */
  .plan-item-round-time {
    display: inline-block;
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
    margin-right: var(--sp-2, 6px);
    padding: var(--sp-hair, 1px) var(--sp-1, 4px);
    background: var(--surface-inset, rgba(127, 127, 127, 0.15));
    border-radius: var(--radius-sm);
  }

  /* ============ Components：round-block 任务过程折叠区（SSOT 单一容器） ============ */
  /* 每轮回答的单一「任务过程」折叠区：summary 默认可见（进行中呼吸点 + 计数/耗时，完成收起），
   * details 展开后按小节呈现实时相位/工具调用/过程轨迹/召回/已沉淀/自审查/执行指标。
   * 运行时的全部过程事件统一折叠于此，报告正文（.msg-body）保持干净不被切碎——
   * 用户阅读时只看到报告，想翻找细节再展开折叠区（对齐 Trae Work「任务过程 + 报告」）。
   * 视觉延续过程性降级：灰字小字号 + 左细边框，不抢报告主体。 */
  .round-block {
    margin: var(--sp-1, 4px) var(--sp-5, 12px) 0;
    font-size: var(--font-sm, 11px); line-height: var(--lh-snug);
    color: var(--text-secondary, #9aa0a6);
    border-left: var(--line-solid-thick);
    border-radius: 0 var(--radius, 6px) var(--radius, 6px) 0;
    padding: var(--sp-1, 4px) var(--sp-3, 8px);
  }
  /* 仅外层折叠区标题 flex（dot + 统计 span 的横排布局）——不得用后代选择器：
   * 嵌套块 summary（tool/thought/narrate/任务项）被后代命中会集体 flex 化，
   * 其 ::after 箭头的 margin 与 flex gap 叠加双倍间距、vertical-align 失效（2026-10-05 实锤）。
   * 嵌套块回归 inline 流，箭头统一走 .round-block summary::after 一套逻辑。 */
  .round-block > summary {
    display: flex; align-items: center; gap: var(--sp-2, 6px);
    cursor: pointer; user-select: none; outline: none;
    font-size: var(--font-xs, 10px);
  }
  .round-block summary:focus-visible,
  .process-flow summary:focus-visible { box-shadow: 0 0 0 1px var(--border-focus); }
  /* round-block 任务项标签：active 任务项提示。prepend 到 details 最前（summary 上方） */
  .round-block__plan-tag {
    display: flex; align-items: center; gap: var(--sp-1, 4px);
    font-size: var(--font-xs, 10px);
    color: var(--accent, #0e639c);
    padding: 0 0 var(--sp-1, 4px);
    border-bottom: var(--line-dashed);
    margin-bottom: var(--sp-1, 4px);
  }
  /* target 图标（SVG）：跟随 accent 色，不收缩 */
  .round-block__plan-tag__icon { display: inline-flex; align-items: center; flex-shrink: 0; }
  .round-block__plan-tag__icon svg { display: block; }
  .round-block__dot {
    width: var(--dot-sm); height: var(--dot-sm); border-radius: 50%; flex-shrink: 0;
    background: var(--text-secondary, #9aa0a6);
  }
  /* 流式中：圆点品牌色呼吸（复用 selfReviewPulse，遵守 prefers-reduced-motion） */
  .round-block.is-running .round-block__dot { background: var(--accent, #0e639c); animation: selfReviewPulse var(--dur-pulse) ease-in-out infinite; }
  .round-block__stats { word-break: break-all; }
  /* 回答等待指示器：meta 前 prepare 阶段的可见反馈——
     呼吸圆点 + 相位文案 + 等待秒数；胶囊形态弱化打扰，role=status 尊重 reduced-motion */
  .pending-wait {
    display: flex; align-items: center; gap: var(--sp-2, 6px);
    padding: var(--sp-2, 6px) var(--sp-3, 8px);
    margin: var(--sp-2, 6px) 0;
    border-radius: var(--radius-pill);
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
    background: var(--surface-thought, #252526);
  }
  .pending-wait::before {
    content: ''; width: var(--dot-sm); height: var(--dot-sm); border-radius: 50%; flex-shrink: 0;
    background: var(--accent, #0e639c);
    animation: selfReviewPulse var(--dur-pulse) ease-in-out infinite;
  }
  @media (prefers-reduced-motion: reduce) {
    .pending-wait::before { animation: none; }
  }
  /* 记忆命中可展开行（HOST-S3-1）：本轮「参考了 N 条记忆」低扰胶囊 + 展开命中标题列表。
   * 与 pending-wait 同族视觉（胶囊弱显），挂正文上方带；默认收起，展开才见明细。 */
  .memory-hits {
    margin: var(--sp-2, 6px) 0;
    border-radius: var(--radius-pill);
    background: var(--surface-thought, #252526);
  }
  .memory-hits > summary {
    display: flex; align-items: center; gap: var(--sp-2, 6px);
    padding: var(--sp-2, 6px) var(--sp-3, 8px);
    cursor: pointer; user-select: none; outline: none;
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
  }
  .memory-hits > summary:focus-visible { box-shadow: 0 0 0 1px var(--border-focus); }
  .memory-hits__icon { display: inline-flex; align-items: center; flex-shrink: 0; }
  .memory-hits__icon svg { display: block; }
  /* 展开列表：胶囊内缩进平铺命中项（source 徽章 + 标题） */
  .memory-hits__list {
    display: flex; flex-direction: column; gap: var(--sp-1, 4px);
    padding: 0 var(--sp-3, 8px) var(--sp-2, 6px);
  }
  .memory-hits__item {
    display: flex; align-items: baseline; gap: var(--sp-2, 6px);
    font-size: var(--font-sm, 11px); line-height: var(--lh-normal);
    word-break: break-all;
  }
  .memory-hits__source {
    flex-shrink: 0;
    font-size: var(--font-xs, 10px);
    color: var(--accent, #0e639c);
    border: var(--line-solid);
    border-radius: var(--radius-pill);
    padding: 0 var(--sp-2, 6px);
  }
  .memory-hits__name { color: var(--text-primary, #cccccc); }
  /* 反馈入口（HOST-S3-3）：行尾 ✕，hover 行 / 键盘聚焦才显现（opacity 保 focus 可达）；
   * 点击 = 发 memory_delete（宿主模态确认后软删，回收站可恢复），与 memoryView 卡片 ✕ 同语义 */
  .memory-hits__remove {
    flex-shrink: 0;
    margin-left: auto;
    border: none;
    background: transparent;
    padding: 0 var(--sp-1, 4px);
    font-size: var(--font-xs, 10px);
    line-height: var(--lh-flat);
    color: var(--text-secondary, #9aa0a6);
    cursor: pointer;
    opacity: 0;
  }
  .memory-hits__item:hover .memory-hits__remove,
  .memory-hits__remove:focus-visible { opacity: 1; }
  .memory-hits__remove:hover { color: var(--text-primary, #cccccc); }
  /* 记忆命中明细·工具行内落位（MEM-EVENT-2）：挂在 search_memories 工具折叠体尾部。
   * 刻意不复用 .memory-hits 的胶囊外壳（那是轮次级兜底行的样式，自带 summary 箭头）——
   * 父级工具行已是折叠体，这里只做「标题 + 列表」的内嵌块，避免双层折叠要连点两次。
   * 子项类（__item/__source/__name/__remove）与兜底行**共用同一套样式**，此处只做容器级
   * 微调（列表左内缩进归零，与工具行体对齐）——改子项样式会同时影响两处，勿在此就地覆写。 */
  .round-block__memory-hits {
    margin-top: var(--sp-2, 6px);
    padding-top: var(--sp-2, 6px);
    border-top: var(--line-solid);
  }
  .round-block__memory-hits > .memory-hits__label {
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
    margin-bottom: var(--sp-1, 4px);
  }
  .round-block__memory-hits .memory-hits__list { padding: 0; }
  /* 摘要徽章：工具行收起（成功行 open=false）时**唯一可见**的「这次调用看过记忆」信号。
   * 落位迁移不得吃掉原本可见的信息——没有这枚徽章，命中明细会藏进折叠体变成事实性隐没。 */
  .round-block__memory-badge {
    flex-shrink: 0;
    margin-left: var(--sp-2, 6px);
    padding: 0 var(--sp-2, 6px);
    font-size: var(--font-xs, 10px);
    line-height: var(--lh-flat);
    color: var(--text-secondary, #9aa0a6);
    background: var(--surface-thought, #252526);
    border-radius: var(--radius-pill);
  }
  .round-block__details {
    margin-top: var(--sp-1, 4px);
    display: flex; flex-direction: column; gap: var(--sp-2, 6px);
  }
  /* 运行时过程平铺容器：运行时无 round-block 大折叠壳——
     过程（narrate 冒号行 / 工具折叠行 / 思考状态）按任务项时序平铺于此，透明无壳；
     done/interrupted finalize 时移除、内容收进 round-block 折叠块。任务表例外：
     plan_item_boundary 时平铺内容归入 .round-block__plan-item 折叠块（复用折叠视觉）。 */
  .process-flow {
    display: flex; flex-direction: column; gap: var(--sp-1, 4px);
    padding: var(--sp-1, 4px) 0;
  }
  .process-flow__phase {
    display: flex; align-items: center; gap: var(--sp-2, 6px);
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
  }
  .process-flow__phase.is-tool { color: var(--text-primary, #cccccc); font-weight: 600; }
  .process-flow__phase::before {
    content: ''; width: var(--dot-sm); height: var(--dot-sm); border-radius: 50%; flex-shrink: 0;
    background: var(--accent, #0e639c);
    animation: selfReviewPulse var(--dur-pulse) ease-in-out infinite;
  }
  @media (prefers-reduced-motion: reduce) {
    .process-flow__phase::before { animation: none; }
  }
  /* 叙述冒号行：平铺直示（非折叠）——「AI 说什么：」后接工具折叠块。
   * 字号/颜色/行高均不在此声明：与 .msg-body 共用「正文排版唯一来源」（见 Components 段头组规则）。 */
  .process-flow__narrate {
    white-space: pre-wrap; word-break: break-all;
  }
  /* 中断轮平铺收尾行（过程折叠、停止行折叠块外平铺常驻——RT/RP 同构） */
  .round-block__interrupted {
    margin: var(--sp-2, 6px) 0 var(--sp-0, 2px); padding: var(--sp-1, 4px) 0;
    border-top: var(--line-dashed);
    font-size: var(--font-sm, 11px); line-height: var(--lh-normal); font-weight: 600;
    color: var(--danger, #f14c4c);
    word-break: break-all;
  }
  .round-block__section-title {
    font-size: var(--font-xs, 10px); letter-spacing: 0.3px;
    color: var(--text-secondary, #9aa0a6);
    margin-bottom: var(--sp-1, 4px);
  }
  .round-block__row {
    display: flex; align-items: baseline; gap: var(--sp-2, 6px);
    padding: var(--sp-1, 4px) 0; line-height: var(--lh-normal);
    word-break: break-all;
  }
  /* 任务项级折叠容器：active 任务项推进时，后续 narrate/tool
   * 归入对应任务项折叠块（summary 显示「任务项 N · 标题」），实现「边界切组、任务项内平铺」。
   * 无 plan_item_boundary 时不出现（退回整轮扁平）。默认收起——任务项过程属过程明细，报告保持简洁。 */
  .round-block__plan-item {
    /* 层级形态：组标题（summary）顶格显示在最外侧、与叙述/工具行同列——组本身零 padding、无边线
     * （边线与「标题最外侧」结构性冲突：线恒在最左，标题永远差线宽无法顶格；
     *   分组语义由下方组内缩进独立表达，线成冗余，伴生 border-radius 一并清理）。
     * 运行时与重放共用本类（getOrCreatePlanItemGroup 唯一构造点），改样式即两路径同逻辑生效。 */
    margin: var(--sp-2, 6px) 0;
  }
  /* 组内二级缩进：summary 之外的过程行（narrate/tool/thought/输入条目）相对组标题右移一档
   * （--sp-6 = 16px，与正文 markdown 列表缩进同档）。
   * 用 :not(summary) 而非包 wrapper——组内行平铺 details 顶层（无共同容器），包容器会破坏
   * insertPlanItemGroupInOrder 的「root 直接子节点」排序前提，属带伤改法。 */
  .round-block__plan-item > :not(summary) { margin-left: var(--sp-6, 16px); }
  .round-block__plan-item-summary {
    cursor: pointer; user-select: none; outline: none; list-style: none;
    font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6);
    font-weight: 600;
  }
  .round-block__plan-item-summary::-webkit-details-marker { display: none; }
  .round-block__plan-item-summary:focus-visible { box-shadow: 0 0 0 1px var(--border-focus); }
  /* 任务项状态图标（applyPlanItemStates 单一写入点的视觉承载，summary 前置）：
   * done = circle-check 完成绿 / active = target 进行中——颜色语义各一处，
   * 复用既有令牌（--status-pass 写确认 ok 按钮在用、--accent 相位行在用），不造新色。 */
  .round-block__plan-item-status {
    display: inline-flex; align-items: center; vertical-align: -2px;
    margin-right: var(--sp-2, 6px);
    color: var(--text-secondary, #9aa0a6);
  }
  .is-plan-done .round-block__plan-item-status { color: var(--status-pass, #4ec9b0); }
  .is-plan-active .round-block__plan-item-status { color: var(--accent, #0e639c); }
  /* 过程叙述行：LLM 一段行动叙述 = 一行纯文本直显（与流式 process-flow__narrate 同构形态），
   * 与工具行平级平铺 details 顶层——无折叠（叙述语义即短句，details+双份消费已废）。
   * 字号/颜色/行高均不在此声明：与 .msg-body 共用「正文排版唯一来源」
   * （见 Components 段头组规则）——同一段正文在运行中/收场后/结论三处不得出现三档字号。 */
  .round-block__narrate {
    padding: var(--sp-1, 4px) 0;
    word-break: break-all; white-space: pre-wrap;
  }
  /* 思考折叠行/块：模型 thought 流，
   * <details> 折叠；process-flow 运行时与 round-block finalize/重放共用同构形态（按 seq 平铺）。
   * summary = 思考类型标 + 「思考」标签 + 首行预览，展开看全文；
   * 字形双层（批次三）：斜体 + 降饱和（非正文信号——icon 解决认出类型，字形解决「别当正文读」） */
  .process-flow__thought, .round-block__thought { padding: var(--sp-1, 4px) 0; line-height: var(--lh-normal); }
  .process-flow__thought summary, .round-block__thought summary {
    cursor: pointer; font-size: var(--font-xs, 10px);
    font-style: italic;
    color: var(--text-secondary, #9aa0a6);
    word-break: break-all; white-space: pre-wrap;
  }
  .process-flow__thought-body, .round-block__thought-body {
    margin-top: var(--sp-1, 4px); padding: var(--sp-2, 6px);
    border-left: var(--line-solid-thick);
    font-size: var(--font-xs, 10px); line-height: var(--lh-relaxed);
    color: var(--text-secondary, #9aa0a6);
    white-space: pre-wrap; word-break: break-all;
  }
  /* ─── 折叠箭头行内随文（2026-10-05 定案，替代批次三的右缘钉死形态）───
   * 过程块体系全部折叠 summary 隐藏原生 marker（::marker + ::-webkit-details-marker 双写），
   * CSS 自绘 chevron（L 形 border）随 details[open] 旋转——纯 CSS 零 JS。
   * chevron 挂 ::after 行内流式（inline-block），自然衔接标题文字末尾：旧形态绝对定位
   * 钉死容器右缘，短标题与箭头间留大片空白，视觉断裂；折行时箭头随文本流落在末段行尾。
   * ::before 槽位留给工具行运行/待命状态环——环须紧跟工具名让「正在执行」一眼可见，
   * 与行内 chevron 分槽互不干扰（分槽替代原「高特异性覆盖」方案）。
   * 覆盖面 = 两个容器的 summary 后代：.round-block（收尾/重放全量树）+ .process-flow（流式
   * 实时容器）——工具行/工具批/叙述/任务项组的类名不带容器前缀，流式期间挂在 process-flow
   * 下，只按 round-block 选会漏掉它们（原生 marker 裸奔 + 无箭头，与思考行形态分裂，
   * 2026-10-05 真机实锤）。 */
  .round-block summary,
  .process-flow summary {
    list-style: none; /* chevron 行内随文，无需定位基准与右缘留位 */
  }
  .round-block summary::marker,
  .process-flow summary::marker {
    content: none;
  }
  .round-block summary::-webkit-details-marker,
  .process-flow summary::-webkit-details-marker,
  .memory-hits summary::-webkit-details-marker {
    display: none;
  }
  .round-block summary::after,
  .process-flow summary::after,
  .memory-hits summary::after {
    content: '';
    display: inline-block;
    margin-left: var(--sp-2, 6px); /* 与标题文字的衔接间距 */
    vertical-align: middle; /* 箭头居文字行中线 */
    width: var(--dot-sm); height: var(--dot-sm);
    border-right: 1.5px solid currentColor;
    border-bottom: 1.5px solid currentColor;
    transform: rotate(-45deg); /* 收起态：右向「＞」 */
    transition: transform var(--dur-base) ease;
  }
  /* flex summary（外层折叠区标题 / 工具批标题）：gap 已提供衔接间距，margin 归零防双倍；
     align-self/align-items 替代 vertical-align（flex item 上后者无效） */
  .round-block > summary::after,
  .round-block .round-block__tool-batch-summary::after,
  .process-flow .round-block__tool-batch-summary::after,
  .memory-hits > summary::after {
    margin-left: 0;
    align-self: center;
  }
  /* 展开态：下向「⌄」；状态环在 ::before 槽，不受此规则污染 */
  details[open] > summary::after {
    transform: rotate(45deg);
  }
  @media (prefers-reduced-motion: reduce) {
    .round-block summary::after,
    .process-flow summary::after,
    .memory-hits summary::after {
      transition: none;
    }
  }
  /* 块类型标（批次三）：thought/tool icon 注入容器（getIconSvg 静态 SVG），
   * 基线对齐微调；运行/待命态隐藏（环已承担状态+类型双标识，防「环+icon」双标） */
  .round-block__type-icon {
    display: inline-block;
    vertical-align: -2px;
    margin-right: var(--sp-1, 4px);
  }
  .round-block__tool.is-tool-running .round-block__type-icon,
  .round-block__tool.is-tool-pending .round-block__type-icon {
    display: none;
  }
  .round-block__pre {
    margin: var(--sp-1, 4px) 0; padding: var(--sp-2, 6px);
    background: var(--surface-code, rgba(127, 127, 127, 0.15));
    border-radius: var(--radius, 6px);
    font-size: var(--font-xs, 10px); line-height: var(--lh-snug);
    white-space: pre-wrap; word-break: break-all; overflow-wrap: anywhere;
  }
  /* 工具行参数级卡片：命令原文 + 参数键值表 + 原始参数折叠（默认收起；纯显示，无处置动作） */
  .round-block__tool-body {
    display: flex; flex-direction: column; gap: var(--sp-1, 4px);
    margin: var(--sp-1, 4px) 0;
  }
  .round-block__tool-command {
    margin: 0; padding: var(--sp-2, 6px);
    background: var(--surface-code, rgba(127, 127, 127, 0.15));
    border-radius: var(--radius, 6px);
    font-family: var(--font-mono);
    font-size: var(--font-xs, 10px);
    white-space: pre-wrap; word-break: break-word;
  }
  .round-block__tool-params {
    display: grid; grid-template-columns: max-content 1fr;
    gap: var(--sp-hair) var(--sp-3); margin: 0;
    font-size: var(--font-xs, 10px);
  }
  .round-block__tool-params dt { color: var(--text-secondary); }
  .round-block__tool-params dd { margin: 0; word-break: break-word; }
  .round-block__tool-raw > summary {
    cursor: pointer; font-size: var(--font-xs, 10px); color: var(--text-secondary);
  }
  /* delegate_task 派发回执：主行四态徽标 + 两段展开体（派发 / 回执）。
     只给状态文字染色，不整行染色——避免与进行中/失败块的左缘色打架。
     视觉口径：incomplete 用警告色（不是错误色），interrupted 用灰色（不是红色）。 */
  .round-block__tool.is-delegate-task .round-block__tool-status { font-weight: 600; }
  .round-block__tool.is-delegate-warning .round-block__tool-status { color: var(--warn, #d7ba7d); }
  .round-block__tool.is-delegate-muted .round-block__tool-status {
    color: var(--text-secondary, #9aa0a6);
    opacity: 0.75; /* 灰色档：只比常规状态更暗，不引入新令牌、也不用错误色 */
  }
  .round-block__tool.is-delegate-error .round-block__tool-status { color: var(--danger, #f14c4c); }
  .round-block__delegate-section-title {
    margin-top: var(--sp-2, 6px);
    font-size: var(--font-xs, 10px);
    font-weight: 600;
    color: var(--text-secondary, #9aa0a6);
  }
  .round-block__delegate-excerpt {
    margin-top: var(--sp-1, 4px);
    font-size: var(--font-xs, 10px);
    white-space: pre-wrap; word-break: break-word; overflow-wrap: anywhere;
    color: var(--text-primary, #cccccc);
  }
  .round-block__delegate-meta {
    margin-top: var(--sp-1, 4px);
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
  }
  .round-block__delegate-truncated { color: var(--warn, #d7ba7d); }
  /* 摘录为空（interrupted 常如此）：只留状态说明，不留空标题/空占位 */
  .round-block__delegate-status-note {
    margin-top: var(--sp-2, 6px);
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
  }
  /* 实时相位行：进行中 details 顶部单条「当前正在做什么」（呼吸点动画，遵守 prefers-reduced-motion） */
  .round-block__phase {
    display: flex; align-items: center; gap: var(--sp-2, 6px);
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
    padding: var(--sp-1, 4px) var(--sp-3, 8px);
  }
  .round-block__phase::before {
    content: ''; width: var(--dot-sm); height: var(--dot-sm); border-radius: 50%; flex-shrink: 0;
    background: var(--accent, #0e639c);
    animation: selfReviewPulse var(--dur-pulse) ease-in-out infinite;
  }
  /* 相位行切「工具执行」态——进行中工具优先显示执行叙述，主色强调 + 呼吸点延续 */
  .round-block__phase.is-tool { color: var(--text-primary, #cccccc); font-weight: 600; }
  @media (prefers-reduced-motion: reduce) {
    .round-block__phase::before { animation: none; }
  }
  /* 工具调用折叠行：summary 常显名称(状态)，body（args + result）按需展开；
     与 narrate 平级平铺 details 顶层，各自独立折叠 */
  .round-block__tool {
    border-left: var(--line-solid);
    border-radius: 0 var(--radius, 6px) var(--radius, 6px) 0;
    padding: var(--sp-1, 4px) var(--sp-3, 8px);
    margin: var(--sp-1, 4px) 0;
  }
  .round-block__tool summary {
    cursor: pointer; user-select: none; outline: none;
    font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6);
  }
  .round-block__tool summary:focus-visible { box-shadow: 0 0 0 1px var(--border-focus); }
  /* 盖章会话卡（DISPATCH-CARD-INLINE-1）：第三种信息形态，按触发轮穿插在 #messages 对话气泡之间。
     作为流内独立块级条目自然平铺（不是顶部固定卡区）；左对齐、宽度随内容自适应（fit-content），
     纵向留白与气泡一致。旧 .dispatch-card-zone 固定插槽已删（脱离对话内容，真机否决）。
     DISPATCH-CARD-SIZE-1（2026-11-20 真机反馈）：按钮字号与内距过小，改走既有 font-md 与
     sp-2/sp-4 档撑大点击区，不新造刻度、不触碰消息气泡样式。 */
  .dispatch-session-card {
    display: flex; align-items: center; gap: var(--sp-2, 6px);
    /* 按文字自然显示，不进 CHAT-COL-1 的撑满组（其 ID 特异性会压过本规则）；
       列归属与宽视口封顶由 CHAT-COL-1 统一提供，此处 100% 仅作窄视口兜底。 */
    width: fit-content; max-width: 100%;
    margin: var(--sp-2, 6px) var(--sp-3, 8px);
    padding: var(--sp-2, 6px) var(--sp-4, 10px);
    border: var(--line-solid);
    border-radius: var(--radius, 6px);
    background: var(--surface-thought, #252526);
    color: var(--text-primary, #cccccc);
    font: inherit; font-size: var(--font-md, 12px); cursor: pointer;
    vertical-align: middle;
  }
  .dispatch-session-card:hover { border-color: var(--accent, #0e639c); }
  .dispatch-session-card:focus-visible { box-shadow: 0 0 0 1px var(--border-focus); }
  .dispatch-session-card__icon { display: inline-flex; align-items: center; }
  .dispatch-session-card__name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dispatch-session-card.is-running .dispatch-session-card__icon::before {
    content: ''; display: inline-block; width: var(--dot-lg); height: var(--dot-lg);
    margin-right: var(--sp-1, 4px); vertical-align: -1px;
    border: thin solid transparent; border-top-color: var(--accent, #0e639c);
    border-radius: 50%; box-sizing: border-box;
    animation: toolSpinner var(--dur-spin-soft) linear infinite;
  }
  @media (prefers-reduced-motion: reduce) {
    .dispatch-session-card.is-running .dispatch-session-card__icon::before { animation: none; }
  }
  .round-block__tool-summary { font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6); padding: 0 0 var(--sp-1, 4px); }
  /* 工具行文件路径（TOOL-FILE-LINK-1）：只在配对回执判成功时才挂链接，视觉语言与正文链接同档；
   * 色板复用 --text-link / --text-link-hover，不新增令牌（令牌闭包机械真值同步）。 */
  .round-block__tool-filelink { color: var(--text-link); text-decoration: underline; cursor: pointer; }
  .round-block__tool-filelink:hover { color: var(--text-link-hover); }
  /* web_search 裁决证据块：工具行展开体内的归因三件套（端点/条数/命中标题），与结果摘要同层。
     仅重放路径渲染（证据轮末才落盘，实时无此字段）；逐行紧凑、弱化色，展开行体时随行可见 */
  .round-block__search-evidence {
    margin-top: var(--sp-1, 4px);
    padding-top: var(--sp-1, 4px);
    border-top: var(--line-solid);
    font-size: var(--font-xs, 10px);
    color: var(--text-secondary, #9aa0a6);
    line-height: 1.5;
  }
  /* 工具批块（toolBatch）：前后相邻、中间无打断物的连续工具合并为一块（分组判据见 chatView
     groupToolBatches，方案-工具批折叠合并 §3.1）。块标题 = 工具叙述句（toolSummaryText，与
     轮收尾摘要同源）、不带序号；单工具批不包裹（行即批，视觉等价现状零回归）。 */
  .round-block__tool-batch {
    margin: var(--sp-1, 4px) 0;
    padding-left: var(--sp-3, 8px);
    border-left: var(--line-solid-thick);
    border-radius: 0 var(--radius, 6px) var(--radius, 6px) 0;
  }
  .round-block__tool-batch-summary {
    cursor: pointer; user-select: none; outline: none; list-style: none;
    display: flex; align-items: baseline; gap: var(--sp-2, 6px); flex-wrap: wrap;
    font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6);
  }
  .round-block__tool-batch-summary::-webkit-details-marker { display: none; }
  .round-block__tool-batch-summary:focus-visible { box-shadow: 0 0 0 1px var(--border-focus); }
  .round-block__tool-batch-title { font-weight: 600; color: var(--text-primary, #cccccc); }
  .round-block__tool-batch-body { display: flex; flex-direction: column; }
  /* 失败/被拒块级标红（口径②：留段内不拆块，块级提示错误密度） */
  .round-block__tool-batch.is-tool-batch-failed { border-left-color: var(--danger, #f14c4c); }
  .round-block__tool-batch-warn { color: var(--danger, #f14c4c); font-weight: 600; }
  /* 进行中工具行——高亮左缘 + 主色名称 + summary 前置旋转圆环，让「正在执行的工具」一眼可见；
     result 到达即移除（updateToolRowState 切 class），收尾全量渲染天然不带该态。
     运行期间正文光标由八态状态机切「运行工具中」态（无 CSS 隐性联动） */
  .round-block__tool.is-tool-running {
    border-left-color: var(--accent, #0e639c);
    background: var(--surface-thought, #252526);
  }
  .round-block__tool.is-tool-running > summary { color: var(--text-primary, #cccccc); font-weight: 600; }
  .round-block__tool.is-tool-running > summary::before {
    content: ''; display: inline-block; width: var(--dot-lg); height: var(--dot-lg);
    margin-right: var(--sp-2, 6px); vertical-align: -1px;
    border: 1.5px solid transparent; border-top-color: var(--accent, #0e639c);
    border-radius: 50%; box-sizing: border-box;
    animation: toolSpinner var(--dur-spin-soft) linear infinite;
  }
  /* 运行中行恒展开，环即状态即类型——chevron 无交互意义，压掉（防双状态标识） */
  .round-block__tool.is-tool-running > summary::after {
    display: none;
  }
  @keyframes toolSpinner { to { transform: rotate(360deg); } }
  /* 工具准备中态：LLM 流式生成 tool_call 参数期间的「准备中」行——静态浅环
     （与执行中 is-tool-running 的旋转环相区分，语义分层「准备中 / 执行中」）。 */
  .round-block__tool.is-tool-pending {
    border-left-color: var(--border-panel, rgba(128,128,128,.4));
  }
  .round-block__tool.is-tool-pending > summary::before {
    content: ''; display: inline-block; width: var(--dot-lg); height: var(--dot-lg);
    margin-right: var(--sp-2, 6px); vertical-align: -1px;
    border: var(--line-solid-mid);
    border-radius: 50%; box-sizing: border-box;
  }
  /* 工具运行期间的动态指示统一由工具旋转图标承担，正文光标由八态状态机切换为
     「运行工具中」态（chatView syncRunningCursor 推导），无隐性 CSS 联动。
     （批次二删除原 :has(.is-tool-running) 熄灭规则：双闪烁动画打架的前提已消失） */
  @media (prefers-reduced-motion: reduce) {
    .round-block__tool.is-tool-running > summary::before { animation: none; }
  }
  /* 工具等待时长标签（瞬态，仅进行中工具行显示「Ns」） */
  .round-block__elapsed {
    margin-left: var(--sp-2, 6px);
    color: var(--text-secondary, #9aa0a6);
    font-variant-numeric: tabular-nums;
  }
  @keyframes selfReviewPulse {
    0%, 100% { opacity: 1; }
    50% { opacity: var(--op-2); }
  }

  /* ============ Components：活动状态区 · 抽屉时间段（历史 + 指标） ============ */
  /* 时间段（C1）：#dockPanel 的静态第二段，不再是随瞬态条进出的 <details>。
   * 外边框/外边距由抽屉体承担，本段只留排版；与控件段并存时顶部分隔线（gap 已给间距）。
   * 被主状态条覆盖的提示不丢失，全部在历史列表回溯（有界 MAX_ACTIVITY_HISTORY 条）。
   * 限高（2026-10-13 用户实测「攒很多很高」收口）：历史有界=20 条但每行 ~22px 全量铺开
   * 仍可达 ~440px，叠加收纳控件段与指标段后抽屉过长 ⇒ 复用 --dim-lg（160px，兑现其
   * 「活动详情面板高」注释，零新 token）限高 + 纵向滚动，超出隐藏滚动查看。 */
  .status-dock__timeline {
    margin: 0; font-size: var(--font-sm, 11px);
    color: var(--text-secondary, #9aa0a6);
    flex-shrink: 0; min-width: 0;
    max-height: var(--dim-lg); overflow-y: auto;
  }
  .status-dock__controls:not([hidden]) + .status-dock__timeline {
    padding-top: var(--sp-2, 6px);
    border-top: var(--line-solid);
  }
  /* 段头「活动」已删（2026-10-08 SSOT 收口）：抽屉标签唯一真源 = dockChip 文案
   * （dock.resolve() 单点动态赋值「活动/+N」），展开态 chip 紧邻面板上方，段头为第二份硬编码副本。
   * 消费面三处已同步清：chatPanel 骨架 / chatViewTestEnv 镜像 / 本规则。 */
  .activity-list { padding: 0; }
  .activity-list__row {
    display: flex; align-items: center; justify-content: space-between; gap: var(--sp-3, 8px);
    padding: var(--sp-1, 4px) 0; line-height: var(--lh-normal);
  }
  .activity-list__row.error { color: var(--feedback-error-fg); }
  /* 决策记录行（C2 第三类事件）：左侧竖线与普通活动行区分，复用中性色不引入新 token */
  .activity-list__row.decision {
    border-left: 2px solid var(--text-secondary, #9aa0a6);
    padding-left: var(--sp-2, 6px);
  }
  .activity-list__time {
    font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6);
    flex-shrink: 0;
  }
  .activity-metrics {
    /* 与历史列表的分隔线；横向/底部留白由抽屉体 padding 承担，不双倍 */
    padding: var(--sp-2, 6px) 0 0; line-height: var(--lh-relaxed);
    white-space: pre-wrap; word-break: break-all;
    border-top: var(--line-solid);
  }
  /* 指标空态指引：showMetrics 默认关时解释「为什么空」，点按钮走原生设置（唯一写入面）。
     [hidden] 由 renderMetrics 置位；用 flex 布局让文字与按钮同行，窄宽度自动换行。 */
  .activity-metrics-empty {
    display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-2, 6px);
    padding: var(--sp-2, 6px) 0 0;
    font-size: var(--font-sm, 11px); color: var(--text-secondary, #9aa0a6);
    border-top: var(--line-solid);
  }
  .activity-metrics-empty[hidden] { display: none; }
  .activity-metrics-empty__open {
    padding: 0; border: none; background: none; cursor: pointer;
    color: var(--text-link); font-size: inherit;
    text-decoration: underline;
  }
  .activity-metrics-empty__open:hover { color: var(--text-link-hover); }

  /* 主动提问条（已退役）：题目容器 #clarifyBar 随「复答条固定贴输入区上方」整组删除
   * （ASK-DOCK-1）——问答复用条与消息流解耦后，不再存在「无锚点降级到输入区上方」的第二实例。
   * 本段保留为空注释，避免后续误在旧锚点上重新长出兜底条。 */

  /* ============ Utilities：减少动效（可访问性） ============ */
  /* 全局通配选择器级 reduce 兜底已提升至 tokens（令牌层）——对话面板与设置面板由此统一
   * 覆盖，不再各管一段。本文件保留下方各处针对 infinite spinner / 常驻条的精确降级：
   * 它们需要 animation: none 断根治疾，而非仅把时长压到 0.01ms。 */
`;

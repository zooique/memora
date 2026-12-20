/**
 * 大模型子视图样式（设置面板选项卡内）— 对齐 memora-sprite 的功能域分组思路 + 与对话面板统一的设计刻度
 *
 * 分层（ITCSS）：
 *   - 设计令牌由 tokens.ts 单一真理源提供，经 settingsStyles.ts 统一内嵌，本文件不再内嵌；
 *   - 选择器统一以 `#config-root` 前缀限定 —— 设置面板合并后三个子视图共存于同一文档，
 *     共享类名（.card / .btn / .empty-state 等）靠根容器前缀隔离，避免跨子视图样式串扰；
 *   - 分区：Layout（header / list）→ Components（card / modal / toast）；
 *   - 含 Provider 卡片列表、表单弹窗、脱敏回显、测试连接内联结果、Toast。
 */
export const configStyles = `
  /* ============ Layout：面板骨架 ============ */
  #config-root .header { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2, 6px); padding: var(--sp-4, 10px) var(--sp-5, 12px); border-bottom: var(--line-solid); }
  #config-root .header h2 { font-size: var(--font-lg, 14px); margin: 0; }
  /* 顶栏统计：已配置 N 个 API */
  #config-root .stat-bar { font-size: var(--font-sm, 11px); color: var(--text-secondary, #9aa0a6); margin-left: auto; }
  #config-root #list { padding: var(--sp-3, 8px); }
  /* 分区标题：「激活 Provider」/「其他 Provider」 */
  #config-root .group-title { font-size: var(--font-xs, 10px); letter-spacing: 0.5px; text-transform: uppercase; color: var(--text-secondary, #9aa0a6); margin: var(--sp-3, 8px) 0 var(--sp-1, 4px); }

  /* ============ Components：后台模型通道 ============ */
  #config-root .cfg-bg {
    padding: var(--sp-3, 8px) var(--sp-5, 12px);
    border-bottom: var(--line-solid);
  }
  #config-root .cfg-bg-label {
    display: block;
    font-size: var(--font-md, 12px);
    margin-bottom: var(--sp-1, 4px);
    color: var(--text-secondary, #9aa0a6);
  }
  #config-root .cfg-bg-select {
    width: 100%;
    box-sizing: border-box;
    padding: var(--sp-2, 6px) var(--sp-3, 8px);
    border-radius: var(--radius, 6px);
    border: var(--line-input);
    background: var(--surface-input, #3c3c3c);
    color: var(--text-input, #cccccc);
    font-size: var(--font-md, 12px);
  }
  #config-root .cfg-bg-hint { font-size: var(--font-xs, 10px); color: var(--text-secondary, #9aa0a6); margin: var(--sp-2, 6px) 0 0; }

  /* ============ Components：Provider 卡片 ============ */
  /* Card 基类见 settingsStyles 通用块；此处保留对齐差异（center + space-between） */
  #config-root .card { align-items: center; justify-content: space-between; }
  /* 卡片图标：Provider 首字块，装饰性元素 aria-hidden */
  #config-root .cfg-icon { width: var(--icon-lg); height: var(--icon-lg); border-radius: var(--radius, 6px); display: inline-flex; align-items: center; justify-content: center; background: var(--surface-ai-avatar); color: var(--accent-foreground, #ffffff); font-size: var(--font-md, 12px); font-weight: 600; flex-shrink: 0; user-select: none; }
  #config-root .card-info { display: flex; flex-direction: column; gap: var(--sp-0, 2px); min-width: 0; flex: 1; }
  #config-root .card-name { font-weight: 600; }
  #config-root .card-detail { font-size: var(--font-md, 12px); color: var(--text-secondary, #9aa0a6); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  /* apiKey 读取失败痕迹（钥匙串不可用）：warn 令牌 + 可折行（失败原因可能较长）。
     图标不写 CSS 尺寸——SVG 自带 width/height 属性（同 test-result__icon 模式），
     避免新增 icon 刻度引用漂移令牌守卫；顶部微齐走 --sp-0 刻度不用裸 2px */
  #config-root .card-key-error { display: flex; align-items: flex-start; gap: var(--sp-1, 4px); font-size: var(--font-md, 12px); color: var(--feedback-warn-accent); word-break: break-all; }
  #config-root .card-key-error__icon { display: inline-flex; align-items: center; flex-shrink: 0; padding-top: var(--sp-0); }
  #config-root .card-key-error__icon svg { display: block; }
  #config-root .card-actions { display: flex; gap: var(--sp-1, 4px); flex-shrink: 0; }

  /* ============ Components：表单弹窗 ============ */
  #config-root .modal-mask { display: none; position: fixed; inset: 0; background: var(--overlay-mask); z-index: var(--z-float); align-items: flex-start; justify-content: center; padding-top: var(--dim-sm); }
  #config-root .modal-mask.visible { display: flex; }
  /* CONFIG-MODAL-FIT-1：表单帮助文案较多，弹窗占满整屏会把「测试连接 / 保存」顶出视野。
   * 限高沿用遮罩自身的顶部留白令牌（--dim-sm）与常规安全边距（--sp-6），不造裸值；
   * 与 overflow-y:auto 成对出现——只限高不给滚动＝永久裁掉尾部字段。 */
  /* SETTINGS-WIDE-1（2026-12-20）：宽度上限的取值前提已失效，不是「值写小了」。
   * --dim-3xl(360) 是**侧栏时代**的封顶——当时设置面板驻留 WebviewView，可视宽
   * 由 sash 决定（280~380），360 已是「几乎占满整栏」的大值。L3 分家后设置改驻
   * WebviewPanel（settingsPanel.open() → 编辑器标签页），同一份表单在 900~2000 的
   * 编辑器区里被 360 挤成窄条：8 个字段逐条折行、右侧常驻滚动条、长帮助文案压成
   * 8~10 行（真机截图 2026-12-20 局部截取_20261220_141806）。
   * 形态：**两档都由既有刻度派生，不造新令牌 / 新裸值**
   *   - 上限 calc(--dim-3xl × 2) = 720：宽区里表单不再折行，仍属「对话框」而非整屏；
   *   - 兜底 calc(100vw − --sp-8)：面板被拖到极窄时随视口收缩（与浮层同族写法），
   *     配合既有 width:90% ⇒ 窄区行为与改前逐像素等价。 */
  #config-root .modal { width: 90%; max-width: min(calc(var(--dim-3xl) * 2), calc(100vw - var(--sp-8))); max-height: calc(100vh - var(--dim-sm) - var(--sp-6)); overflow-y: auto; background: var(--surface-page, #1e1e1e); border-radius: var(--radius-lg, 8px); padding: var(--sp-6, 16px); box-shadow: var(--shadow-modal, 0 4px 16px rgba(0,0,0,.3)); overscroll-behavior: contain; }
  #config-root .modal h3 { margin: 0 0 var(--sp-5, 12px); font-size: var(--font-lg, 14px); }
  #config-root .field { margin-bottom: var(--sp-4, 10px); }
  #config-root .field label { display: block; font-size: var(--font-md, 12px); margin-bottom: var(--sp-1, 4px); color: var(--text-secondary, #9aa0a6); }
  #config-root .field input { width: 100%; box-sizing: border-box; padding: var(--sp-2, 6px) var(--sp-3, 8px); border-radius: var(--radius, 6px); border: var(--line-input); background: var(--surface-input, #3c3c3c); color: var(--text-input, #cccccc); font-size: var(--font-base, 13px); }
  #config-root .field select { width: 100%; box-sizing: border-box; padding: var(--sp-2, 6px) var(--sp-3, 8px); border-radius: var(--radius, 6px); border: var(--line-input); background: var(--surface-input, #3c3c3c); color: var(--text-input, #cccccc); font-size: var(--font-base, 13px); }
  #config-root .field input:disabled { opacity: var(--op-5); }
  /* 本地工具能力位复选框：标签与复选框同行走排（本地 LLM 能力声明） */
  #config-root .field .checkbox-label { display: flex; align-items: center; gap: var(--sp-2, 6px); color: var(--text-input, #cccccc); font-size: var(--font-base, 13px); cursor: pointer; }
  #config-root .field .checkbox-label input[type="checkbox"] { width: auto; flex-shrink: 0; accent-color: var(--accent, #0e639c); }
  #config-root .key-hint { font-size: var(--font-md, 12px); color: var(--text-secondary, #9aa0a6); margin-top: var(--sp-1, 4px); }
  #config-root .key-hint.err { color: var(--feedback-error-fg); }
  /* key-hint 内联警告图标：12px 提示文字配 13px SVG，取 warn 令牌；
     vertical-align 微调与文字基线对齐（同 test-result__icon 模式） */
  #config-root .key-hint .hint-warn-icon { display: inline-flex; align-items: center; vertical-align: -2px; margin: 0 3px; color: var(--feedback-warn-accent); }
  #config-root .key-hint .hint-warn-icon svg { display: block; width: var(--icon-xs); height: var(--icon-xs); }
  #config-root .test-result { font-size: var(--font-md, 12px); padding: var(--sp-2, 6px) var(--sp-3, 8px); border-radius: var(--radius, 6px); margin-bottom: var(--sp-4, 10px); word-break: break-all; }
  #config-root .test-result.ok { background: var(--feedback-info-bg); color: var(--feedback-info-fg); }
  #config-root .test-result.err { background: var(--feedback-error-bg); color: var(--feedback-error-fg); }
  /* 测试连接结果图标（SVG）：
   * 结果块是纯文本容器，图标以 inline-flex 内联，vertical-align 微调与文字基线对齐 */
  #config-root .test-result__icon { display: inline-flex; align-items: center; vertical-align: -2px; margin-right: var(--sp-1, 4px); }
  #config-root .test-result__icon svg { display: block; }
  /* 动作栏吸底：滚长表单时按钮恒定可达；底色与弹窗同面，防滚动内容从按钮背后透出。
   * 下内边距复用 --sp-6，抵消 sticky bottom:0 贴到滚动视口底缘后丢失的弹窗留白。 */
  #config-root .modal-actions { position: sticky; bottom: 0; display: flex; gap: var(--sp-3, 8px); justify-content: flex-end; margin-top: var(--sp-5, 12px); padding: var(--sp-2) 0 var(--sp-6); background: var(--surface-page, #1e1e1e); }
`;

/**
 * 输入区会话授权视图（S2 · 轻入口 · 只列 MCP server，不列技能 / 单工具）
 *
 * 独立监听器（挂在 chatViewMain 入口，不进 chatView 状态机）：与存活探针 / 正文档位热更
 * 同构——只消费 `session_grant` 下行快照并上行 refresh / toggle，不触碰聊天渲染状态。
 *
 * 形态（方案 §8.2 / §13 #3）：
 *   - 入口按钮挂在输入区 Row 2 状态行，仅当有候选、未连接可拉起项或已授权时显示（无授权不占位）；
 *   - 已授权时显示常驻 pill + 一键撤销 ×（清空本会话全部授权）；
 *   - 面板列池内**已连接且当前角色未挂载**的 server（直接勾选）与**未连接但可拉起**的池内
 *     server（标「未连接」，勾选先由宿主弹确认、拉起成功才授权，§5.4）；已授权但掉线的
 *     server 仍在面板里显示「未连接」标签，允许取消勾选（后果可分辨）。
 */
import * as l10n from '@vscode/l10n';
import type {
  ExtensionToWebviewMessage,
  SessionGrantStateDto,
  WebviewToExtensionMessage,
} from '../../shared/protocol.js';

/** 视图依赖（由 chatViewMain 入口注入） */
export interface SessionGrantViewDeps {
  vscode: { postMessage: (msg: WebviewToExtensionMessage) => void };
  window: Window;
  root?: Document;
}

/** 视图句柄 */
export interface SessionGrantView {
  dispose(): void;
}

/** 建元素并设置文本（全部 textContent，防注入） */
function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * 装配输入区会话授权视图
 *
 * @param deps webview 通道 + 窗口 + 文档根
 */
export function createSessionGrantView(deps: SessionGrantViewDeps): SessionGrantView {
  const doc = deps.root ?? document;
  const win = deps.window;
  const inputWrap = doc.getElementById('inputWrap');
  if (!inputWrap) return { dispose: () => {} };
  const statusRow = inputWrap.querySelector<HTMLElement>('.composer-status') ?? inputWrap;

  let state: SessionGrantStateDto = { granted: [], candidates: [], disconnected: [] };
  let open = false;

  // ── 入口按钮（状态行内）──
  const btn = el(doc, 'button', 'session-grant-btn ctl', l10n.t('Session MCP'));
  btn.id = 'sessionGrantBtn';
  btn.type = 'button';
  btn.hidden = true;
  btn.title = l10n.t('Grant unmounted MCP servers to this session only');
  btn.setAttribute('aria-label', l10n.t('Session MCP servers'));
  btn.setAttribute('aria-expanded', 'false');
  statusRow.appendChild(btn);

  // ── 常驻 pill（已授权时显示；含一键撤销）──
  const pill = el(doc, 'span', 'session-grant-pill');
  pill.id = 'sessionGrantPill';
  pill.hidden = true;
  const pillText = el(doc, 'span', 'session-grant-pill__text');
  const revokeAllBtn = el(doc, 'button', 'session-grant-pill__revoke', '×');
  revokeAllBtn.id = 'sessionGrantRevokeAll';
  revokeAllBtn.type = 'button';
  revokeAllBtn.title = l10n.t('Revoke all session grants');
  revokeAllBtn.setAttribute('aria-label', l10n.t('Revoke all session grants'));
  pill.append(pillText, revokeAllBtn);
  statusRow.appendChild(pill);

  // ── 轻面板（挂 body，fixed 定位；不侵入输入区布局）──
  const panel = el(doc, 'div', 'session-grant-panel');
  panel.id = 'sessionGrantPanel';
  panel.hidden = true;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', l10n.t('Session MCP servers'));
  const header = el(doc, 'div', 'session-grant-panel__header');
  const title = el(doc, 'span', undefined, l10n.t('Session-only MCP servers'));
  const closeBtn = el(doc, 'button', 'session-grant-panel__close', '×');
  closeBtn.id = 'sessionGrantClose';
  closeBtn.type = 'button';
  closeBtn.title = l10n.t('Close');
  closeBtn.setAttribute('aria-label', l10n.t('Close'));
  header.append(title, closeBtn);
  const list = el(doc, 'div', 'session-grant-panel__list');
  list.id = 'sessionGrantList';
  const hint = el(
    doc,
    'p',
    'session-grant-panel__hint',
    l10n.t(
      'Session-only: cleared when you switch sessions. Role mounts are managed in Settings → Role permissions.',
    ),
  );
  panel.append(header, list, hint);
  doc.body.appendChild(panel);

  const positionPanel = (): void => {
    const rect = inputWrap.getBoundingClientRect();
    panel.style.left = `${Math.max(8, rect.left + 6)}px`;
    panel.style.width = `${Math.max(200, rect.width - 12)}px`;
    panel.style.bottom = `${Math.max(8, win.innerHeight - rect.top + 4)}px`;
  };

  const sendToggle = (server: string, granted: boolean): void => {
    deps.vscode.postMessage({ type: 'session_grant', action: 'toggle', server, granted });
  };

  const renderList = (): void => {
    list.replaceChildren();
    const names: string[] = [...state.candidates, ...state.disconnected];
    for (const name of state.granted) if (!names.includes(name)) names.push(name);
    if (names.length === 0) {
      list.appendChild(
        el(
          doc,
          'p',
          'session-grant-panel__hint',
          l10n.t('No unmounted MCP servers in the pool. Add one on the MCP settings page first.'),
        ),
      );
      return;
    }
    for (const name of names) {
      const row = el(doc, 'label', 'session-grant-row');
      const box = el(doc, 'input');
      box.type = 'checkbox';
      box.checked = state.granted.includes(name);
      box.dataset['server'] = name;
      box.addEventListener('change', () => sendToggle(name, box.checked));
      const nameSpan = el(doc, 'span', 'session-grant-row__name', name);
      row.append(box, nameSpan);
      if (!state.candidates.includes(name)) {
        const note = el(doc, 'span', 'session-grant-row__note', l10n.t('Not connected'));
        if (!state.granted.includes(name)) {
          // 未连接但可拉起（§5.4）：勾选后会先弹确认，确认并拉起成功才授权
          note.title = l10n.t('Checking this asks for confirmation before the server is started.');
        }
        row.appendChild(note);
      }
      list.appendChild(row);
    }
  };

  const repositionIfOpen = (): void => {
    if (open) positionPanel();
  };

  const render = (): void => {
    const hasGranted = state.granted.length > 0;
    btn.hidden = !hasGranted && state.candidates.length === 0 && state.disconnected.length === 0;
    btn.classList.toggle('session-grant-btn--active', hasGranted);
    btn.setAttribute('aria-expanded', String(open));
    pill.hidden = !hasGranted;
    pillText.textContent = l10n.t('Session: {0}', state.granted.join(', '));
    panel.hidden = !open;
    if (open) {
      positionPanel();
      renderList();
    }
  };

  const onClick = (event: Event): void => {
    const target = event.target as Node | null;
    if (target && panel.contains(target)) return;
    if (target && (btn === target || btn.contains(target))) {
      open = !open;
      if (open) deps.vscode.postMessage({ type: 'session_grant', action: 'refresh' });
      render();
      return;
    }
    if (open) {
      open = false;
      render();
    }
  };

  const onRevokeAll = (event: Event): void => {
    event.stopPropagation();
    for (const name of [...state.granted]) sendToggle(name, false);
  };

  const onPillClick = (event: Event): void => {
    if ((event.target as HTMLElement | null)?.closest('#sessionGrantRevokeAll')) return;
    open = !open;
    if (open) deps.vscode.postMessage({ type: 'session_grant', action: 'refresh' });
    render();
  };

  const onMessage = (event: MessageEvent<ExtensionToWebviewMessage>): void => {
    const msg = event.data;
    if (msg?.type === 'session_grant' && 'state' in msg && msg.state) {
      state = msg.state;
      render();
    }
  };

  const onResize = (): void => repositionIfOpen();

  btn.addEventListener('click', onClick);
  pill.addEventListener('click', onPillClick);
  revokeAllBtn.addEventListener('click', onRevokeAll);
  closeBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    open = false;
    render();
  });
  win.addEventListener('message', onMessage as EventListener);
  win.addEventListener('resize', onResize);
  // 初始拉取一次快照（宿主也会在装配完成 / 切换会话时主动推）
  deps.vscode.postMessage({ type: 'session_grant', action: 'refresh' });
  render();

  return {
    dispose: () => {
      btn.removeEventListener('click', onClick);
      pill.removeEventListener('click', onPillClick);
      revokeAllBtn.removeEventListener('click', onRevokeAll);
      win.removeEventListener('message', onMessage as EventListener);
      win.removeEventListener('resize', onResize);
      btn.remove();
      pill.remove();
      panel.remove();
    },
  };
}

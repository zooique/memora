/**
 * 每轮文件改动清单 —— PC 只读呈现（助手正文底部的历史事实）
 *
 * 语义边界（与全局未确认改动条严格分开）：
 *   - 本模块只画**轮收场快照**（`Round.changedFiles`），可看不可改；
 *   - 确认 / 回退仍归全局改动条（live 真源 = FileChangeTracker），本模块不提供任何写动作。
 *
 * 展示纪律（对齐 TRAE 工作集的做法）：
 *   - **默认折叠**：摘要行 = 开关，点一下展开文件列表（chevron 指示状态）；
 *   - 折叠是消息级瞬时状态，不落盘、不跨会话记忆——重放 / 刷新回到折叠（TRAE 切会话也重置折叠）；
 *   - 仅已收场轮调用（运行中轮由调用方不传）；宝（assistant）形态整段不渲染。
 * 路径来自写盘事实，仍走 `textContent` 构建（防注入）。
 */
import * as l10n from '@vscode/l10n';
// 图标单一真源：折叠指示只用 icons.ts 的 SVG（字符图标 ▸/▾ 会被图标语言守卫拦下）
import { getIconSvg } from '../scripts/icons.js';

/** 清单容器 class（幂等重建的定位键） */
export const ROUND_CHANGED_FILES_CLASS = 'round-changed-files';

/**
 * 在助手气泡底部渲染（或清除）本轮改动清单
 *
 * 幂等：先移除同一宿主内的旧段，再按入参决定是否重建——重复 finalize / 重放不会叠加。
 *
 * @param doc DOM 文档（调用方注入，模块内不读全局 document）
 * @param host 挂载宿主（助手消息元素；传入 null 等价于「不显示」）
 * @param files 主根相对 POSIX 路径（缺省 / 空 ⇒ 不显示）
 * @param onOpen 点击单行时的打开动作（PC 复用既有 open_ref 执行面）
 */
export function renderRoundChangedFiles(
  doc: Document,
  host: HTMLElement | null,
  files: readonly string[] | undefined,
  onOpen: (path: string) => void,
): void {
  // 先撤旧段（幂等）：宿主内只允许存在一份清单
  host?.querySelectorAll(`.${ROUND_CHANGED_FILES_CLASS}`).forEach((old) => old.remove());
  if (!host || !files?.length) return;
  // 宝形态（微信心智）过程信息整段隐藏——引用清单同样不显示
  if (doc.body.dataset.form === 'assistant') return;

  const box = doc.createElement('div');
  box.className = ROUND_CHANGED_FILES_CLASS;

  // 摘要行本身就是开关（整行可点）：单复数分键，英文不出现 "1 files"
  const toggle = doc.createElement('button');
  toggle.type = 'button';
  toggle.className = 'round-changed-files__toggle';
  toggle.setAttribute('aria-expanded', 'false');
  const chevron = doc.createElement('span');
  chevron.className = 'round-changed-files__chevron';
  chevron.innerHTML = getIconSvg('chevron-right', 10, 10); // 静态 SVG，无外部输入
  const title = doc.createElement('span');
  title.className = 'round-changed-files__title';
  title.textContent =
    files.length === 1
      ? l10n.t('Changed {0} file this turn', String(files.length))
      : l10n.t('Changed {0} files this turn', String(files.length));
  toggle.append(chevron, title);
  box.appendChild(toggle);

  // 文件列表：默认折叠（TRAE 同款），展开才渲染可见行
  const list = doc.createElement('ul');
  list.className = 'round-changed-files__list';
  list.hidden = true;
  for (const path of files) {
    const row = doc.createElement('li');
    const item = doc.createElement('button');
    item.type = 'button';
    item.className = 'round-changed-files__item';
    item.textContent = path;
    item.title = l10n.t('Open {0}', path);
    item.addEventListener('click', () => onOpen(path));
    row.appendChild(item);
    list.appendChild(row);
  }
  box.appendChild(list);

  // 折叠态只存在于本次 DOM（不落盘）：重放 / 刷新后恢复默认折叠
  toggle.addEventListener('click', () => {
    const expanded = toggle.getAttribute('aria-expanded') === 'true';
    toggle.setAttribute('aria-expanded', String(!expanded));
    chevron.innerHTML = getIconSvg(expanded ? 'chevron-right' : 'chevron-down', 10, 10); // 静态 SVG
    list.hidden = expanded;
  });

  host.appendChild(box);
}

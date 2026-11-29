/**
 * 每轮文件改动清单 —— PC 只读呈现（助手正文底部的历史事实）
 *
 * 语义边界（与全局未确认改动条严格分开）：
 *   - 本模块只画**轮收场快照**（`Round.changedFiles`），可看不可改；
 *   - 确认 / 回退仍归全局改动条（live 真源 = FileChangeTracker），本模块不提供任何写动作。
 *
 * 展示纪律：仅已收场轮调用（运行中轮由调用方不传）；宝（assistant）形态整段不渲染，
 * 与派发凭证同一形态判据。路径来自写盘事实，仍走 `textContent` 构建（防注入）。
 */
import * as l10n from '@vscode/l10n';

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

  const title = doc.createElement('div');
  title.className = 'round-changed-files__title';
  // 单复数分键：英文文案不出现 "1 files"；中文两键同译（复数不敏感）
  title.textContent =
    files.length === 1
      ? l10n.t('Changed {0} file this turn', String(files.length))
      : l10n.t('Changed {0} files this turn', String(files.length));
  box.appendChild(title);

  const list = doc.createElement('ul');
  list.className = 'round-changed-files__list';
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
  host.appendChild(box);
}

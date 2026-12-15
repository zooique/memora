/**
 * 项目级资产「添加到用户级」按钮。
 * 点击只发 asset_copy_to_user；来源校验、同名覆盖确认、备份回滚与列表刷新均由宿主执行面处理。
 * 复制后两侧是独立副本，不是同步。
 */

import * as l10n from '@vscode/l10n';
import type { WebviewToExtensionMessage } from '../../shared/protocol.js';

/** asset_copy_to_user 支持的资产类型。 */
export type PromoteAssetKind = 'skill' | 'rolePack';

/** 在卡片动作区追加按钮；name 为技能名或角色包 manifest name。 */
export function appendPromoteToUserButton(
  container: HTMLElement,
  assetKind: PromoteAssetKind,
  name: string,
  post: (msg: WebviewToExtensionMessage) => void,
): void {
  const button = document.createElement('button');
  button.className = 'btn btn-secondary';
  button.textContent = l10n.t('Add to user level');
  button.title = l10n.t(
    'Copy into the user-level directory (a copy, not a sync; an existing item is backed up before being overwritten, and failure rolls back)',
  );
  button.addEventListener('click', () => post({ type: 'asset_copy_to_user', assetKind, name }));
  container.appendChild(button);
}

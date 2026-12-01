/**
 * 设置面板「远程控制」选项卡 HTML 主体片段
 *
 * 职责边界：只提供静态 DOM 骨架，零逻辑。状态与设备表由宿主 `remoteSettingsOps`
 * 读取后经 `remote_settings` 推送，交互（刷新 / 重发口令 / 改档 / 撤销）由
 * `scripts/remoteView.ts` 承担。
 *
 * 文案纪律（判据⑰）：本文件所有用户可见文案一律走 `l10n.t` 英文源键，注释外零 CJK。
 * 环境变量只做「窗口启动预设」；页内开关管当前窗口的运行时，状态真源仍由宿主回推。
 *
 * root 容器不由本片段自带，由 `settingsPanelHtml.ts` 的 `buildHtml` 统一生成
 * （id 由 `settingsRootId('remote')` 派生）。
 */
export function buildRemoteBodyHtml(l10n: {
  t(message: string, ...args: (string | number)[]): string;
}): string {
  return `
  <!-- 远程控制子视图（remote 选项卡：桥状态 / 配对与设备表 / 审计尾） -->
    <div class="header">
      <h2>${l10n.t('Remote control')}</h2>
      <div class="header-actions">
        <button id="remoteToggleBtn" class="btn btn-secondary" type="button" data-remote-act="toggle">${l10n.t('Enable remote control')}</button>
        <button id="remoteRefreshBtn" class="btn btn-secondary" type="button" data-remote-act="refresh">${l10n.t('Refresh')}</button>
      </div>
    </div>
    <p id="remoteModeText" class="hint">${l10n.t('Checking bridge status…')}</p>
    <p id="remotePairedSummary" class="hint" hidden></p>
    <div class="remote-section">
      <div class="remote-item">
        <div class="remote-item-header">
          <span class="remote-label">${l10n.t('Phone app')}</span>
        </div>
        <p class="hint">${l10n.t('Install the Memora phone app to control this PC from your phone. The download address always points to the latest release.')}</p>
        <p class="remote-value"><a class="remote-download-link" href="https://github.com/zooique/memora-mobile/releases/latest">https://github.com/zooique/memora-mobile/releases/latest</a></p>
      </div>
    </div>
    <div class="remote-section">
      <div class="remote-item">
        <div class="remote-item-header">
          <span class="remote-label">${l10n.t('Bridge')}</span>
        </div>
        <p id="remoteAddressText" class="remote-value"></p>
        <div class="remote-address-row">
          <label class="remote-label" for="remoteListenPortInput">${l10n.t('LAN listening port')}</label>
          <input id="remoteListenPortInput" class="remote-address-input" type="text" inputmode="numeric" spellcheck="false" autocomplete="off" placeholder="47831" />
          <button id="remoteListenPortSaveBtn" class="btn btn-secondary" type="button" data-remote-act="set_listen_port">${l10n.t('Save port')}</button>
        </div>
        <p class="hint">${l10n.t('The port this PC listens on inside the LAN (1024–65535, recommended 47831). Keep it fixed so paired phones keep connecting after a restart. Changing it while the bridge is running restarts it immediately. If another window already uses that port, choose a different one.')}</p>
        <div class="remote-address-row">
          <label class="remote-label" for="remotePublicAddressInput">${l10n.t('Public address')}</label>
          <input id="remotePublicAddressInput" class="remote-address-input" type="text" spellcheck="false" autocomplete="off" placeholder="home.example.com:5890" />
          <button id="remotePublicAddressSaveBtn" class="btn btn-secondary" type="button" data-remote-act="set_public_address">${l10n.t('Save address')}</button>
        </div>
        <p class="hint">${l10n.t('Optional. Use a DDNS domain or tunnel hostname when the phone is outside the LAN. Include the router port if it differs from the bridge port above. Leave empty to use the detected LAN address. After saving, generate a new pairing code and pair the phone again.')}</p>
        <p id="remoteFingerprintText" class="remote-value"></p>
        <p class="hint">${l10n.t('The switch above turns remote control on or off; the choice is remembered and restored after a window reload. MEMORA_REMOTE_BRIDGE only overrides the state at window startup (lan, tunnel, or loopback for development).')}</p>
      </div>
    </div>
    <div class="remote-section">
      <div class="remote-item">
        <div class="remote-item-header">
          <span class="remote-label">${l10n.t('First-time pairing (one-time)')}</span>
          <button id="remoteRegenerateBtn" class="btn btn-secondary" type="button" data-remote-act="regenerate">${l10n.t('New pairing code')}</button>
        </div>
        <p class="hint">${l10n.t('A pairing code is valid for 5 minutes and can be used once. After you approve the phone on this PC, the phone stores a device profile and connects automatically from then on — no code is needed again.')}</p>
        <p id="remotePairingText" class="remote-value"></p>
        <p id="remotePairingBlockedText" class="hint remote-error" hidden></p>
        <div id="remotePairingLinkBox" hidden>
          <div class="remote-item-header">
            <span class="remote-label">${l10n.t('Pairing link')}</span>
            <button id="remoteCopyLinkBtn" class="btn btn-secondary" type="button" data-remote-act="copy_pairing">${l10n.t('Copy pairing link')}</button>
          </div>
          <code id="remotePairingLinkText" class="remote-link-text"></code>
          <p class="hint">${l10n.t('Send this link to one phone. It carries the PC certificate, a client identity for that phone and a one-time code, and expires together with the code. Generate a new pairing code for every phone — one link registers one device (up to 3).')}</p>
        </div>
      </div>
    </div>
    <div class="remote-section">
      <div class="remote-item-header">
        <span class="remote-label">${l10n.t('Device profiles (long-term)')}</span>
      </div>
      <p class="hint">${l10n.t('Each row is a phone that has already been approved. It reconnects automatically after a restart or network change, with no pairing code. Revoke a row to make that phone pair again. Up to 3 phones can be paired; generate a separate code for each phone.')}</p>
      <ul id="remoteDeviceList" class="remote-list"></ul>
      <p id="remoteDeviceEmpty" class="hint">${l10n.t('No phone is paired yet. Use "New pairing code" above and approve the phone on this PC; after that it connects without a code.')}</p>
    </div>
    <div class="remote-section">
      <div class="remote-item-header">
        <span class="remote-label">${l10n.t('Recent activity')}</span>
      </div>
      <ul id="remoteAuditList" class="remote-list"></ul>
      <p id="remoteAuditEmpty" class="hint">${l10n.t('No remote activity has been recorded yet.')}</p>
      <p id="remoteAuditError" class="hint remote-error" hidden></p>
    </div>
`;
}

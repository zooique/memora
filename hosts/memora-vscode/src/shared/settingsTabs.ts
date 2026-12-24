/**
 * settingsTabs — 设置面板选项卡的标识、顺序与可见名
 *
 * **为什么独立成文件**：宿主侧 `settingsPanel.ts` 与 webview 侧 `settingsView.ts` 都要
 * **值导入** tab 表，两侧各自打进不同 bundle；放进 `protocol.ts` 会把协议运行时常量一并
 * 拖进 webview（`shared/injectionSourceMeta.ts` 里的同一理由，protocol.ts 顶部「值导入
 * 不进协议」纪律）。文件本身零依赖，不引入第二层抽象。
 *
 * **为什么要有单点（改前事实，留档防回退）**：这一组标识此前在 **5 处各自抄写**，其中
 * 2 处已漂移：
 *   - `protocol.ts` 的 `settings_switch_tab.tab`
 *   - `settingsView.ts` 的 `SettingsTab` 联合类型
 *   - `settingsPanel.ts` 的 `_pendingTab` 字段类型（**漏 `security`**）
 *   - `settingsPanel.ts` 的 `switchTab()` 形参类型（**漏 `security`**）
 *   - `settingsPanel.ts` buildHtml 的 tab 按钮列表（测试夹具 HTML 又抄了第 6 遍）
 * 漂移的实际后果：`switchTab('security')` 编译不过 ⇒ 安全页无法从任何命令 / 提示跳过去，
 * 也就是说「加 tab」这件事的成本在此之前是「找齐 6 个地方手抄」。
 *
 * ⚠️ **加一页的真实改动面（2026-11-09 订正；旧版「六处」清单已过时，勿再照抄）**：
 * 本文件收口的只是「标识 / 顺序 / 可见名」这一层，漏补两张 `Record` 确实 tsc 红，但
 * **「加一页 = 只改这里」是错的**。完整清单：
 *   ① 本文件：`SETTINGS_TABS` 一行 + `SETTINGS_TAB_LABELS` / `SETTINGS_TAB_ARIA_LABELS`；
 *   ② `webview/panels/settingsPanelHtml.ts` 的 `TAB_BODY_HTML` 一行 —— **root 容器与 tab
 *      按钮已由 `SETTINGS_TABS` 派生**，不再手写 root；`Record` 穷尽 ⇒ 忘写 tsc 红。
 *      旧注释的「缺该页 root ⇒ 整页空白」是迁移前的历史形态，现已不成立；
 *   ③ `webview/scripts/<新页>View.ts`：新视图文件（`createXxxView`，签名须匹配 `MountFactory`）；
 *   ④ `webview/scripts/settingsView.ts` 的 `SETTINGS_VIEW_MOUNTS` 表一行（顺序 = 初始化时序）；
 *   ⑤ `webview/styles/` 该页样式（按 root 前缀分文件，共享类只许复用不许追加）；
 *   ⑥ `webview/panels/settingsPanel.ts`：`handleMessage` 分支 + `refreshAll` 的 loader 表。
 * ①-④ 缺即红（tsc 穷尽 / 集合断言）。⑤⑥ 曾长期是「缺了不红、只有真机发现」的
 * **静默半残**；2026-11-09 起由 `settingsTabWiring.test.ts` 对拍 + `LOADER_SNIPPETS`
 * （`satisfies Record<SettingsTab, string>`，断言 `refreshAll()` 方法体里出现对应调用片段）
 * 收口 ⇒ **不许再把「静默半残」当既定事实写进方案**，缺守卫本身就是一条伤。
 * 导航侧已无成本：`memora.openSettings(tab)` 收任意 `SettingsTab`，webview 发
 * `open_settings_tab` 即可直达，不必新增命令或映射表（2026-10-26 收口）。
 *
 * **顺序 = UI 顺序**：数组下标决定按钮排列顺序，**下标 0 即默认首页**（右下不应另有一处
 * 写死是谁是首页）。
 */
export const SETTINGS_TABS = [
  // 常规页置顶为默认首页（2026-11-25 用户拍板）：下标 0 = 默认首页，openSettings 不带 tab
  // 参数时落这里。生产 HTML 的 active / hidden 均由 DEFAULT_SETTINGS_TAB 派生，勿在别处写死。
  'general',
  'memory',
  'roles',
  // 角色权限（S1b · 方案-MCP与全局技能归属治理）：紧跟「角色」，只管挂载表归属（MCP server /
  // 用户级技能挂给哪个角色）；MCP 页只管连接与审批档位，两页互不代写。新增页插入此处 = 后续
  // 页签下标顺移，默认首页仍是下标 0（general）。
  'permissions',
  'config',
  'skills',
  'mcp',
  'security',
  'works',
  // 远程控制（2026-11-27）：手机配对状态 / 设备表 / 审计尾 + 复用命令层动作。
  // 追加在末位而非插入前列：默认首页（下标 0）与既有页签位置不变。
  'remote',
] as const;

/** 单个选项卡标识（其余各处一律 `import type`，不得再手写联合） */
export type SettingsTab = (typeof SETTINGS_TABS)[number];

/** 默认首页（= 下标 0） */
export const DEFAULT_SETTINGS_TAB: SettingsTab = SETTINGS_TABS[0];

/**
 * 选项卡可见名（`Record` 穷尽：加 tab 忘写按钮文案 ⇒ 编译红，不会出现空白按钮）
 *
 * **只存英文源键，不存译文**：本文件同时被宿主进程与 webview 运行时导入，任何一侧的
 * l10n API 都不能在这里直接调用 ⇒ 本地化一律在消费侧做（宿主 = `vscode.l10n.t`）。
 * 键 = 英文源文案本身（默认语言下 `bundle.l10n` 为 undefined，键即屏幕上看到的字）。
 *
 * 同时是 tab 按钮文案与子视图 `aria-label` 的唯一来源（此前按钮写「大模型」、
 * root 的 aria-label 写「大模型配置」两份文案并列）。
 *
 * ⚠️ 别指望「给键名加引号」来让采集器认出它们：本仓 prettier 默认 `quoteProps: as-needed`
 * 会在提交钩子里把合法标识符键名的引号剥掉，所以 `@nls-keys` 的采集端**两种形态都认**
 * （见 `scripts/verify-nls.mjs` 的 `collectDynamicKeySources`）。真正的约束是：值必须是
 * 字符串字面量，不能是变量 / 模板串。
 */
// @nls-keys
export const SETTINGS_TAB_LABELS: Record<SettingsTab, string> = {
  memory: 'Memory',
  roles: 'Roles',
  permissions: 'Role permissions',
  config: 'Models',
  skills: 'Skills',
  // 不写作「Tools」：用户找不到 MCP 配置 UI 的第一手反馈就是「搜不到 MCP 这个词」，
  // 按钮文案必须是用户会搜的那个词（技能页讲的是插件自带技能，两者混用会再次误导）。
  mcp: 'MCP',
  security: 'Security',
  // 并列复合名：既收作品（含未升级的），也收升级后的项目规则。2026-11-09 真机反馈
  // 「只叫『作品』，用户不知道作品还能升级成规则」⇒ 可见名显式带出升级去向。
  // 仍不单叫「规则」：该页同时列未设为项目规则的作品，单叫会把一半条目说成不该在这儿。
  works: 'Works and rules',
  general: 'General',
  remote: 'Remote control',
};

/**
 * 子视图 panel 的无障碍名（`Record` 穷尽，同 {@link SETTINGS_TAB_LABELS}）
 *
 * **为什么与可见名分成两张表（不是多余的一层）**：重构前两者确实不同源——按钮写
 * 「大模型」，而 config 面板的 `aria-label` 写「大模型配置」。可见名与无障碍名回答的是
 * 两个问题（按钮空间受限 vs 面板语义完整），且在既有代码里已有分歧 ⇒ 收敛为两张表 +
 * 都由编译器强制补齐，而不是把 `config` 的无障碍名悄悄改成短文（那是行为变更，不是重构）。
 */
// @nls-keys
export const SETTINGS_TAB_ARIA_LABELS: Record<SettingsTab, string> = {
  memory: 'Memory',
  roles: 'Roles',
  permissions: 'Role permissions: mount MCP servers and user-level skills to each role',
  config: 'Model providers',
  skills: 'Skills',
  mcp: 'MCP tool servers',
  security: 'Security',
  works: 'Works and rules: list and project-rule evaluation',
  general: 'General settings: answer language and interaction preferences',
  remote: 'Remote control: phone pairing, paired devices and recent activity',
};

/** 子视图根容器 id（此前每个 tab 的根容器 id 都在 HTML / webview 脚本 / CSS 三处各自硬写，单一来源即本文件 `SETTINGS_TABS`） */
export function settingsRootId(tab: SettingsTab): string {
  return `${tab}-root`;
}

/**
 * 收窄 `data-tab` 属性值（`Record<SettingsTab, …>` 查询前的唯一入口）
 *
 * 替代原先 `tab === 'roles' || tab === 'config' || …` 的五路手写判定——那种写法漏一个
 * tab 不报错、只是点了没反应（静默失效）。
 */
export function isSettingsTab(value: unknown): value is SettingsTab {
  return typeof value === 'string' && (SETTINGS_TABS as readonly string[]).includes(value);
}

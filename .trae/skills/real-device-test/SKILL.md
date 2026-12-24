---
name: real-device-test
description: 把 memora 的 VS Code 宿主真正跑起来并按固定流程取证：默认路径用 deploy-real.ps1 编译打包、替换本机真实安装的 VS Code 扩展，**不自动拉起 VS Code**，由用户自行打开；仅需要断点调试或隔离已装扩展时走 F5 开发宿主。含无头 agent 的合成输入通道可靠性表。当用户说「真机测试」「真机验收」「跑一下宿主看看」「F5 验一下」「装包验一下」时使用。只管环境与取证，用例由调用方给出，不内置用例
---

# memora 真机测试（VS Code 宿主）

> 适用：必须看「用户眼睛看到的运行态」才能判的验证——UI 呈现、命令可用性、扩展激活、跨窗口落盘。
> 不适用：纯逻辑验证（走 vitest）、发版（走 `memora-host-release`）。

## 入参

| 入参 | 来源 | 缺失时 |
| --- | --- | --- |
| 本轮测试清单（用例 / 观察点 / 预期 / 判定方式） | **调用方（人）给出** | 停下问，不许自己编用例 |
| 被测项目工作区绝对路径（**必填**） | 调用方给出 | 停下问，不许拿仓库根凑数；用户手工打开后加载到的不是它 ⇒ 停 |
| 取证口径（是否每步截图、是否留日志副本） | 调用方 | 默认：每步截图 + 拷 `exthost.log` 尾部 |

**本技能不内置用例**：用例随功能变化，写进技能必然过期。技能只负责「环境正确起来 + 证据能指到时间点」。

## 默认入口：安装态一键部署（2026-12-24 起为本技能主路径）

用户说「真机测试」默认走这里：**编译测试版本 → 替换本机真实安装的插件 → 提醒用户自己打开 VS Code**。脚本**不自动拉起 VS Code**，也不再拉起 F5 开发宿主。

```powershell
& ".trae\skills\real-device-test\scripts\deploy-real.ps1"
```

| 参数 | 作用 |
| --- | --- |
| `-SkipBuild` | 跳过编译打包，直接部署已有 `hosts\memora-vscode\memora-vscode.vsix` |
| `-CloseTimeoutSec` | 已开 VS Code 的温和关闭等待上限，默认 40 秒 |
| `-RepoRoot` / `-VsixPath` | 覆盖仓库根与 vsix 路径，默认按脚本位置解析 |

脚本固定执行链：P1 版本钉住 → 枚举可见窗口并温和 `WM_CLOSE` 已开 VS Code（超时报错停下，**不强杀**，避免 `.memora\.lock` 与 SQLite WAL 损坏）→ 内核 `npm run build:clean` → 宿主 `npm run package` → 根 `npm run verify:dist-contract` → `code --install-extension <vsix> --force` → 世界态校验 → 输出 `DEPLOY OK` 与「请自行打开 VS Code」提醒后退出。

🔴 **为什么不自动拉起**：2026-12-24 实测，脚本拉起的 VS Code 在启动 2 秒内 `agentHost` / `shared-process` / `extensionHost` / `ptyHost` 全线 `crashed with code 5`（`%APPDATA%\Code\logs\20261224T141159\main.log`），是 VS Code 自身 UtilityProcess 崩溃风暴，非 memora 扩展异常。去掉自动拉起后，部署链与这条崩溃链解耦；用户自己打开目标工作区后再按本文件取证。

**为什么整包安装而不是手拷 `dist`**：真机窗口读的是安装目录的 `package.json`（命令、配置、菜单、l10n 声明面），只替换 `dist` 会让声明面与代码面分叉。`code --install-extension` 是同时维护扩展目录与 `extensions.json` 的唯一官方入口。2026-12-24 实测：同版本 `0.17.0` 用 `--force` 覆盖成功，`extension.js` 4587201→4637047 字节、`package.json` 14345→15049 字节、`installedTimestamp` 推进、`pinned: true` 保留。

**脚本已兜住的四条实测坑**（勿在别处重造）：

1. 宿主 bundle 内联内核 `dist` ⇒ 必须先内核后宿主，`verify:dist-contract` 必须跑在宿主打包之后；只跑 `npm run package` 会打进旧内核。
2. `npm run package` 内 vsce 会再触发 `vscode:prepublish`，宿主实际编译两次 ⇒ 不要再额外调 `npm run compile`。
3. 构建前必须清 `NODE_OPTIONS`（等价 `env -u NODE_OPTIONS`）：WorkBuddy 的 shim 把 `fs.rmSync('dist')` 走回收站，实测连续两次 `genie-trash win32-x64.exe ETIMEDOUT`；脚本只在构建子树内清空并 finally 恢复。
4. Windows PowerShell 5.1 在 `$ErrorActionPreference = 'Stop'` 下把 `code` 的 stderr 警告当异常 ⇒ 原生命令统一走 `Invoke-Native`，只让非零退出码致命。

**判据与副作用**：脚本只输出证据头（commit / 内核与宿主版本 / 工作树脏清单 / vsix 大小与 sha256 / 安装前后时间戳 / 窗口枚举原文），**不判用例通过**；用例、观察点与截图收据仍按本文件下文与 `rules/generic/real-device-acceptance-rules.md` 走。真机窗口用的是真实用户数据与真实已装扩展，测试会写真实记忆库与配置；`pinned: true` 防止市场自动覆盖测试版本，测完要回到已发版需重装市场版。**测试期间禁止再跑本脚本或任何构建**——它会替换真机安装并关闭已开窗口，使取证面漂移。

## 前置（缺一步就不许开测）

### P1 钉住被测版本

```powershell
git -C f:\zooique\memora rev-parse --short HEAD
git -C f:\zooique\memora status --porcelain
```

```powershell
# 内核版本（在仓库根执行）
cd f:\zooique\memora; node -p "require('./package.json').version"
# 宿主版本（在宿主包执行）
cd f:\zooique\memora\hosts\memora-vscode; node -p "require('./package.json').version"
```

- 四项（commit / 内核版本 / 宿主版本 / 工作树是否干净）写进本轮报告头。
- 工作树脏**不禁止**开测，但必须把脏文件清单登记在报告里：`src\` 或 `hosts\*\src\` 下有未提交改动时，结论对应的是「工作树态」而不是 HEAD，不许在报告里写成「HEAD 已通过」。

### P2 清场

1. **整轮测试期间**（不只是开工前）要求其他会话不跑门禁、不写盘：`ci:local` / vitest / build 会重写宿主 `dist`，而开发宿主**打开与 `Reload Window` 都读 `dist`**。实测：另一会话在测试中途跑了一轮 full、重写了 `dist`（内核 hash 未变）⇒ 一旦发现 `dist` 被重写，必须在报告里登记，并**重新确认一次扩展激活状态**。
2. 关掉上一次的 Extension Development Host 窗口。
3. 找残留开发宿主（🔴 **不要按进程找**）：开发宿主**不是独立进程**，而是**同一个 `Code.exe` 进程内的新窗口**，`CommandLine` 里**没有** `extensionDevelopmentPath` ⇒ 按进程的判据永远命中不了。必须用**进程无关的顶层窗口枚举**（Win32 `EnumWindows` 逐窗口取 `PID|HWND|标题`）。

```powershell
# 仅辅助：MainWindowTitle 对基础窗口返回空（实测 16 个 Code.exe 全空），不能单独作判据
Get-Process Code -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowTitle -like '*扩展开发宿主*' } |
  Select-Object Id, MainWindowTitle
```

**判读规则（必须带正向对照，缺对照 = 没兜底）**：

| 结论 | 判据 |
| --- | --- |
| **有残留** | 存在任意**可见**窗口标题含 `[扩展开发宿主]` **或** `[Extension Development Host]`（随 UI 语言变，两种都要匹配；最小化窗口仍带 `WS_VISIBLE`，不会漏） |
| **干净** | **同一次 `EnumWindows` 调用**里既有**正向对照**（至少 1 条必然存在的窗口，如 `Program Manager` 或主窗口 `… - Visual Studio Code`）**且**无残留行 |
| **不可判** | 空结果且**没有**正向对照 ⇒ 一律判不可判，报人重跑 / 人目视；**只有带正向对照的空结果才算干净** |

- 报告里贴 `PID|HWND|标题` 原文，**不许**只写「没有残留」。
- 样本（本轮实测）：`PID 55444 | HWND 15732068 | memora-vscode - Visual Studio Code`；同刻该进程 `MainWindowTitle` 为空 ⇒ 这就是必须走 `EnumWindows` 的理由。

4. 锁的真相（别找错东西）：

| 锁 | 落点 | 残留判据 |
| --- | --- | --- |
| 记忆库锁 | `<被测项目>\.memora\.lock`（内含 `{pid, acquiredAt, hostname}`） | **pid 已死时下次启动自动清理**；只有 pid 还活着才是冲突源（宿主日志会报「项目已被其他进程打开」） |
| 会话写锁 | Windows 命名管道 `\\.\pipe\memora-lock-<32 位 hex>` | 进程退出即由 OS 回收，**没有锁文件可删**；只能靠杀进程，不要去找锁文件 |

```powershell
Get-Content <被测项目>\.memora\.lock -ErrorAction SilentlyContinue
Get-Process -Id <pid> -ErrorAction SilentlyContinue
```

### P3 确认被测项目

- `Test-Path <被测项目路径>` 为 `False` ⇒ 停。
- 🔴 **`launch.json` 里没有 `--folder-uri`，也没有固定工作区路径**（实测 2026-11-07）⇒ **不保证带工作区**：实测开发宿主**恢复上次工作区**（本次直接进了 `e:\ceshi`，Memora 输出 `projectPath: e:\ceshi`），不是空工作区。
- 所以启动后必须核对两点：资源管理器根节点 = 目标绝对路径；窗口标题里的文件夹名 = 目标文件夹名。**不是目标项目**才 `File → Open Folder`；是目标项目就直接开测，别多此一举。加载到别的项目又不纠正 ⇒ 停。
- 若用例依赖**项目级**技能 / 角色包（`<项目>\.memora\skills`、`<项目>\.memora\role-packs`）：先确认工作区已受信任——未受信任时 memora 不读项目级资产（宿主会给提示），用例会「看起来不生效」。

## 编译（仅 F5 路径；默认入口已由 deploy-real.ps1 自动完成）

> 为什么写死顺序：宿主 bundle 由 esbuild **内联内核 dist**。先编宿主 = bundle 里是上一代内核，且门禁默认看不出来（`verify-dist-contract` 就是为补这个盲区而存在）。

1. 内核（仓库根）：

```powershell
cd f:\zooique\memora; npm run build:clean
```

`build:clean` = 清 `dist` → `tsc -p tsconfig.build.json` → `tsc-alias`。**用 clean 而不是 `npm run build`**：裸 tsc 不清 dist 会留孤儿产物。

2. 宿主：

```powershell
cd f:\zooique\memora\hosts\memora-vscode; npm run compile
```

`compile` = 清宿主 `dist` → `tsc -p ./` → `node esbuild.config.mjs`（内联内核、打 webview、写构建戳）→ 末尾跑产物加载冒烟（`verify-bundle-loadable.mjs`，产物加载不了则构建直接失败）。

3. 同代校验（仓库根）：

```powershell
cd f:\zooique\memora; npm run verify:dist-contract
```

必须看到 `✅ [dist-contract] 宿主 bundle 与内核 dist 同代（hash=…）` 与「内核 dist ↔ src 一一对应」。红 ⇒ 回第 2 步重编，**不许带病启动**。

4. 核对「加载的是新产物而不是旧 dist」：

```powershell
Get-Content f:\zooique\memora\hosts\memora-vscode\dist\.build-stamp.json
Get-Item f:\zooique\memora\hosts\memora-vscode\dist\extension\extension.js |
  Select-Object LastWriteTime, Length
```

判据：`builtAt` 晚于本次开工时刻；`extension.js` 的 `LastWriteTime` 与 `builtAt` 同一批（秒级差异正常）。

⚠️ 宿主 `npm run watch` 只是 `tsc -watch -p ./`，**不跑 esbuild、不写构建戳** ⇒ 不能替代 `compile`，F5 也不会走它。

## 启动（仅 F5 路径）

1. **VS Code 打开的文件夹必须是 `f:\zooique\memora\hosts\memora-vscode`**。
   仓库根**没有** `.vscode\launch.json`（实测 2026-11-07）⇒ 在根按 F5 得不到「Run Extension」。
2. F5 前先确认 **VS Code 窗口有焦点**，且状态栏已显示 `Run Extension (memora-vscode)`；否则按 F5 可能弹出调试配置选择器（而不是直接启动）。
3. F5 → 选 **Run Extension**。
   - `preLaunchTask` = `${defaultBuildTask}` → 宿主 `npm run compile`：F5 会自动再编一次**宿主**（**不编内核**，内核已在上一节编好）。
   - 耗时随机器与冷热差数倍（两轮实测 29 秒 / 80 秒都出现过）⇒ **以当次构建戳为准**，别拿上一轮的数当超时判据。
   - `args` 含 `--disable-extensions` ⇒ 开发宿主**临时禁用已安装的扩展**（只加载被调试的 memora）。这也是下节「已知噪声」的来源。
4. **闪退判据**（本技能约定，非仓库事实）：
   - **首选口径：计时起点 = `preLaunchTask` 结束之后**（终端出现 `[BUNDLE:SMOKE] ✅`，即宿主 `compile` 收尾）。起点后 **90 秒**内没有出现标题含 `[扩展开发宿主]` 的窗口，或窗口出现后 **30 秒**内消失 / 调试会话自己结束 ⇒ 判闪退。
   - **读不到终端时（agent 常态）**：以 `hosts\memora-vscode\dist\.build-stamp.json` 的 **`builtAt`** 作为 `preLaunchTask` 结束时刻（实测误差 ≤1 秒）。agent 对任务终端没有稳定读法，**优先用构建戳**，不要靠盯终端。
   - 🔴 **不许用「按 F5 起算 90 秒」**：F5 还要跑一遍宿主 compile，窗口必然晚于预构建结束 ⇒ 该口径会把正常启动误判成闪退。
   - 若确要用「按 F5 起算」，阈值必须放到 **180 秒以上**，并在报告里写明用的是哪个口径。

   ⇒ 判闪退后按 P2 清场重试，**最多 3 次**；第 3 次仍闪退 ⇒ 停下如实报（附 `exthost.log` 尾部 + 调试控制台原文），**不许无限重试**。
5. **已知噪声处置**：见下节「已知噪声签名」。**先点「重新加载并启用扩展」**，不要关窗口、不要重启 VS Code——关窗口等于把 F5 调试会话断掉，得从头再来，还可能再撞一次闪退。
6. 启动后确认状态（三条都要有可判证据）：

   | 项 | 可判的观察点 |
   | --- | --- |
   | 目标项目已加载 | 窗口标题的文件夹名、资源管理器根节点路径 = 目标绝对路径 |
   | memora 已激活 | 命令面板（`Ctrl+Shift+P`）能搜到并执行**「Memora: 打开对话面板」**（`memora.open` 是命令 ID；界面文案真源 = `hosts\memora-vscode\package.nls.zh-cn.json`）；活动栏出现 Memora 图标、侧栏「对话」视图可打开 |
   | 有激活记录 | 输出面板 →「Memora」有启动期输出，或本次 `exthost.log` 出现 `zooique.memora-vscode` 激活段 |

   - 用例要触发工具调用时，先确认模型已配置（`Memora: 配置模型`）。模型不支持原生 function calling ⇒ 工具永不触发，记「前置能力缺失」，**不是本轮缺陷**。

## 安装态日志与判据差别（默认入口的取证补充）

> 打包与安装步骤已统一到上文「默认入口」，此处只记与 F5 路径不同的取证事实，不重复流程。

1. 默认入口的生效机制是**先温和关闭已开 VS Code → 安装 → 用户自行打开**，不是 `Developer: Reload Window` ⇒ 报告写「关闭时刻 / 安装时刻 / 用户打开时刻」与 vsix 的 sha256，不需要也不应再手动重载。
2. 日志落点的差别（别照抄 F5 路径）：安装态实测 `%APPDATA%\Code\logs\<启动时间戳>\` 下**可能只有 `cli.log`**，`exthost.log` 不落盘 ⇒ **必须自带落盘证据源**（被测项目内 `.memora\` 文件、审计日志、webview 自报数据），不能靠 exthost 日志。
3. 判据与 F5 路径相同；「判据落在世界态」见 [real-device-acceptance-rules.md](../../rules/generic/real-device-acceptance-rules.md) §八。

## 无头 agent 的合成输入通道（2026-12-22 实测可靠性）

只能靠键盘/鼠标合成驱动 GUI 时，按这张表选通道；**每一档失败都要截图确认后再换档**，不许盲发。

| 通道 | 可靠性 | 实测备注 |
| --- | --- | --- |
| `EnumWindows` 取 HWND → `SetForegroundWindow` | 可靠 | 定位窗口的唯一正解；`Get-Process … MainWindowTitle` 会被子窗口（如 DevTools）顶替，本轮实测主窗口标题一度变成 `Developer Tools - …` |
| `keybd_event` 组合键（`Ctrl+Shift+P`、`Enter`=0x0D、`Esc`=0x1B） | 可靠 | 命令面板、回车、取消都走它；`SendKeys`/`act.ps1 -Combo` 那类封装本轮多次空发 |
| `Set-Clipboard` + `Ctrl+V` 粘贴命令名 | **时灵时不灵** | 本轮两次粘贴进命令面板无任何反应、第三次成功 ⇒ 先截图看输入框是否真出现文字，再按回车 |
| 鼠标点击（`SetCursorPos` + `mouse_event`） | 可用但需坐标 | 坐标必须**当帧截图**后取，不要跨帧复用 |
| 面板 DevTools（`Developer: Open Webview Developer Tools`） | **可能根本打不开** | 本轮重装 vsix 后连点两次，`EnumWindows` 里没有任何 `Developer Tools` 窗口，命令面板回车也无反应 ⇒ 面板取数走 `Memora: 面板自检`（落 `remote-audit.log`），DevTools 只作补充 |

### 脚本入口（唯一，别再在 %TEMP% 里手搓）

`scripts/win-ui.ps1`——定位窗口、合成按键/点击、截图、跑命令面板指令，全在这一处。2026-12-23 实测通过（`list` / `find` / `shot` / `keys` / `palette`）。

```powershell
$s = ".trae\skills\real-device-test\scripts\win-ui.ps1"
& $s -Action list -TitleLike "Visual Studio Code"        # 枚举可见窗口（HWND / PID / 标题）
& $s -Action palette -TitleLike "memora_test - Visual Studio Code" -Text "Developer: Reload Window" -Shot "$env:TEMP\p.png"
& $s -Action keys   -Text enter -TitleLike "memora_test - Visual Studio Code"
& $s -Action run    -TitleLike "…" -Text "Memora: 打开助手对话" -WaitMs 1500 -Shot "$env:TEMP\after.png"
& $s -Action shot   -Out "$env:TEMP\crop.png" -X 1400 -Y 40 -W 520 -H 1000
```

- `palette` 只打开并粘贴（**先看 `-Shot` 确认输入框里真有字**），`run` 才按回车执行；两步分开就是为了不再出现「以为发了其实没发」。
- 组合键白名单：`enter` / `esc` / `tab` / `up` / `down` / `f12` / `ctrl+shift+p` / `ctrl+v` / `ctrl+l` / `ctrl+w` / `ctrl+shift+i` / `alt+f4`。
- 脚本只驱动输入与取像素，**不判通过**；判据仍按 `rules/generic/real-device-acceptance-rules.md` 走世界态。

已知失败模式（2026-12-22 / 12-24 两轮真机累计 6 条，记载以免重犯）：

- **DevTools 抢焦点**：焦点还在 DevTools 窗口时发命令面板指令，指令会打进 DevTools 自己的命令面板（表现为「找不到任何命令」），主窗口毫无变化。
- **DevTools 关闭连带**：`Developer: Reload Window` 会顺带关掉已开的 webview DevTools，重载后要重新打开再取数。
- **合成 `Alt` 抢菜单栏**（2026-12-24）：置前时无条件发合成 `Alt`，会顺带把焦点送进 VS Code 菜单栏，之后的命令面板指令全部落空。`win-ui.ps1` 的 `Fg()` 已改为条件化直连 `SetForegroundWindow`；不要把 `alt` 当置前手段。
- **webview 忽略合成 `Ctrl+V`**（2026-12-24）：剪贴板写入成功、输入框仍为空。面板内文本一律用 `-Action keys -Text` 逐键输入（真实按键事件），不要走 `ctrl+v`。
- **`shift` 连按两次 = 中英切换**（2026-12-24）：切完输入法，后续逐键 `type` 的整段文本会变成拼音。注入前不要连按 `shift`。
- **按钮坐标随面板宽度漂移**（2026-12-24）：同一逻辑按钮实测 1494/1571 → 1644/1705（面板宽度变化后）。`-X/-Y` 一律当帧截图现取再点。

面板取数通道（优先用第一条，DevTools 只作补充）：

| 通道 | 用法 | 判据 |
| --- | --- | --- |
| **`Memora: 面板自检`**（`memora.panelSelfCheck`） | 命令面板执行，输入阻塞秒数（空 = 0，只收事实；上限 120） | 报告落 `%APPDATA%\Code\User\globalStorage\zooique.memora-vscode\remote-audit.log`；**`timeOrigin` 早于下发时刻 ⇒ 文档没被换掉** |
| DevTools（`Developer: Open Webview Developer Tools`） | 切 `active-frame (index.html)` 上下文再跑 JS | 只在自检不够（要看 DOM / 网络 / 异常栈）时用；它本轮被实测过「打不开」 |

## 已知噪声签名

| 项 | 内容 |
| --- | --- |
| 现象 | Extension Development Host 启动时报错，右下角弹窗提示**所有已安装扩展被临时禁用** |
| 首因（推断） | `launch.json` 的 `args` 含 `--disable-extensions`（实测值，见文末「实测事实」） |
| 弹窗按钮（实测） | **「重新加载窗口」**与**「重新加载并启用扩展」**（不是「重新加载插件」） |
| 处置顺序 | ① 先点 **「重新加载并启用扩展」**；② 点不动时按「下一档」处理，并在报告登记 |
| 程序化点击（分层实测） | ① **UIA 元素点击（element click）优先**——实测**有效**；② 坐标点击 / `Tab+Enter` 实测**无效**；③ 两者都失败才交人手动点，并报出按钮原文 |
| 其他已知噪声（**非本扩展**） | `TypeError: Missing dataLength in event`，栈在 `node:inspector`，与 memora 无关（实测同一窗口内多条）⇒ 登记但不判失败 |
| 未恢复 → 下一档 | 命令面板执行 `Developer: Reload Window`（只重载窗口，不断调试会话）；**它清不掉该通知**（实测：重载后通知仍在） |
| 恢复判据 | ① 命令面板能搜到并执行**「Memora: 打开对话面板」**（`memora.open`）；② Memora 侧栏「对话」视图能打开；③ 输出「Memora」频道或本次 `exthost.log` 出现扩展重新激活记录。**三条都满足**才算恢复 |
| 已知残留 | `Developer: Reload Window` 后**通知仍在**：不算失败，但必须在报告里登记「通知未清除 + 实际用哪种方式恢复」 |
| 签名不一致 | **停下报人**，把弹窗原文与 `exthost.log` 对应行抄进本节 |
| 副作用登记 | 点完「重新加载并启用扩展」后，已安装扩展会被重新激活，环境不再「干净宿主」；若用例要求纯净环境，在报告里显式登记这一点 |
| 禁止 | ❌ 关闭开发宿主窗口　❌ 重启 VS Code（两者都会断掉 F5 调试会话） |

> ⚠️ 本轮（2026-11-07 冷读实测）已采集**按钮文案与点击结果**；**弹窗正文原文**仍建议首次遇到时截图归档。遇到与上表签名不一致的报错 ⇒ 停下报人并补原文——**不许把新报错当已知噪声放过去**。

## 取证

- 🔴 **agent 的 CU 截图导不出文件**（会话内可见，没有落盘路径）⇒ 可交付证据只认三条：
  1. **会话内可见的截图**——报告里写明「第 N 步截图，见本次会话」，**不许**写成「已截图存档到某路径」；
  2. **日志原文行**（`exthost.log` / 「Memora」频道的原句，带时间戳）；
  3. **窗口枚举结果**（标题列表原文，用于证明「目标项目已加载 / 无残留」）。

  落盘截图只在**人手动截图**时存在：人给了就归档（放 `%TEMP%\memora-real-device-<yyyyMMdd-HHmm>\`，**不写进仓库**），没给就不许虚构文件名。
- 必收三份：

  1. **Extension Host 日志**：输出面板 →「Extension Host」；磁盘位置
     `%APPDATA%\Code\logs\<启动时间戳>\window<N>\exthost\exthost.log`。
     🔴 **`<N>` 别默认取 1**：多窗口时取 `CreationTime` **最接近开发宿主窗口出现时刻**的那个 `window<N>`（以当次实际目录为准；`window1` 往往是主窗口）。

     ```powershell
     Get-ChildItem "$env:APPDATA\Code\logs\<启动时间戳>" -Directory -Filter 'window*' |
       Select-Object Name, CreationTime | Sort-Object CreationTime
     ```
  2. **memora 自身输出**：输出面板 →「Memora」（宿主 `vscode.window.createOutputChannel('Memora')`）。
  3. **落盘证据**（被测项目内 / 用户级）：

     | 路径 | 内容 |
     | --- | --- |
     | `.memora\sessions\<encodeURIComponent(sessionId)>.json` | 每会话一文件：`{sessionId, meta, roundIds, …}` |
     | `.memora\rounds\{roundId}.json` + `index.json` | 轮次正文（物理真源）与派生索引（可重建） |
     | `.memora\memories.db`（另有 `-wal` / `-shm`） | 记忆库（SQLite） |
     | `.memora\attachments\` | 图片等附件 |
     | `%APPDATA%\Code\User\globalStorage\zooique.memora-vscode\{skills,role-packs}` | 用户级技能 / 角色包 |

- **结论写法**：每条 = 「观察点 → 时刻 → 证据（会话语境里的截图 / 日志原文行 / 窗口枚举原文 / 文件路径 + mtime）→ 通过 / 不通过」。
  **「感觉正常」不算通过**；没有证据的观察点一律记「未取证」。

## 硬禁止

- 测试期间**不许改任何代码**让用例通过；发现问题只报告（附复现步骤与证据）。
- 测试期间**不许自己跑门禁 / 构建 / `deploy-real.ps1`**（会重写宿主 `dist`，或替换真机安装并关闭已开 VS Code，使取证面漂移）；也不许让别的会话跑（见 P2 第 1 条）。部署只在测试清单就位后、取证开始前执行一次。
- 不许 `--no-verify`，不许关闸，不许降阈值，不许抬基线。
- 测完**不自动提交、不推送、不发版**。
- **不许把「动作已调用 / 日志已出现 / 命令返回成功」记成通过**——判据只认世界态变化（页面时间戳与文本、落盘文件 mtime 与哈希、端口与进程状态），见 `rules/generic/real-device-acceptance-rules.md` §八。
- **一条判据被真机证否后，修完只能记「已改，复测未做」**——复测要重新取证，不许继承上一次的通过结论。

## 实测事实（2026-11-07 / 2026-12-24 复核；这些配置文件一改本节即过期，引用前先看文件本身）

| 事实 | 实测值 / 位置 |
| --- | --- |
| F5 配置位置 | `hosts\memora-vscode\.vscode\launch.json`（仓库根**无** `.vscode`） |
| 配置名 / 类型 | `Run Extension` / `extensionHost` |
| `args` | `--extensionDevelopmentPath=${workspaceFolder}`、`--disable-extensions` |
| `preLaunchTask` | `${defaultBuildTask}` → `.vscode\tasks.json` 的默认 build 任务 `npm: compile`（即宿主 `npm run compile`） |
| 测试项目指定方式 | **没有** `--folder-uri`，也没有固定工作区路径；实测开发宿主**恢复上次工作区**（本次 `e:\ceshi`，Memora 输出 `projectPath: e:\ceshi`）⇒ 必须核对，不是目标才 Open Folder |
| 宿主进程模型 | 开发宿主是**同一个 `Code.exe` 进程内的新窗口**，`CommandLine` 里**没有** `extensionDevelopmentPath` ⇒ 只能按窗口标题找，按进程找不到 |
| `preLaunchTask` 耗时 | **不写死秒数**：两轮实测 29 秒 / 80 秒都出现过，差数倍 ⇒ 计时一律以当次 `dist\.build-stamp.json` 的 `builtAt` 为准 |
| 弹窗按钮文案（实测） | 「重新加载窗口」/「重新加载并启用扩展」；点击分层：**UIA 元素点击有效**，坐标点击 / `Tab+Enter` 无效 |
| `Reload Window` 后通知 | **仍在**（已知残留，不算失败，须登记） |
| 日志 window 选择 | 取 `CreationTime` 最接近开发宿主窗口出现时刻的 `window<N>`（`window1` 往往是主窗口，别默认取 1） |
| 窗口枚举可靠性 | `Get-Process Code` 的 `MainWindowTitle` 对**基础窗口返回空**（实测 16 个进程全空，而同期确有 2 个带标题窗口）⇒ 空结果 ≠ 无残留 |
| 内核编译 | 根 `npm run build`（不清理）/ `npm run build:clean`（清后建，推荐） |
| 宿主编译 | `npm run compile`（清 dist → tsc → esbuild → 产物加载冒烟） |
| 宿主 watch | `npm run watch` = `tsc -watch -p ./`（**不产 bundle**） |
| 同代校验 | 根 `npm run verify:dist-contract` |
| 构建戳 | `hosts\memora-vscode\dist\.build-stamp.json`（`kernelDistHash` + `builtAt`） |
| 安装态日志（2026-12-22 实测） | `%APPDATA%\Code\logs\<启动时间戳>\` 下**只有 `cli.log`**，无 `exthost.log` ⇒ 安装态取证必须自带落盘源 |
| 安装态生效判据（2026-12-24 更新） | 默认入口走「关闭 VS Code → 装 vsix → 用户自行打开」，装完不需要手动 `Developer: Reload Window`；若手工在已开窗口装 vsix 则仍必须 Reload Window，否则跑的是旧代码 |
| DevTools 可用性（2026-12-22 实测） | 重装 vsix 后连点两次 `Developer: Open Webview Developer Tools`，`EnumWindows` 无任何 `Developer Tools` 窗口、命令面板回车无反应 ⇒ 判据不得只依赖它 |
| 主窗口标题（2026-12-22 实测） | 主窗口 `MainWindowTitle` 会被 DevTools 子窗口顶替成 `Developer Tools - …` ⇒ 必须 `EnumWindows` 取 HWND |
| 剪贴板粘贴（2026-12-22 实测） | `Set-Clipboard` + `Ctrl+V` 打进命令面板：两次无反应、第三次成功 ⇒ 先截图确认再回车 |
| 记忆锁 | `<项目>\.memora\.lock`（`{pid, acquiredAt, hostname}`；pid 已死则下次启动自动清理） |
| 会话写锁 | Windows 命名管道 `\\.\pipe\memora-lock-<32 位 hex>`（进程退出即释放，无文件可删） |
| 同版本覆盖（2026-12-24 实测） | `code --install-extension memora-vscode.vsix --force` 对已装 `0.17.0` 覆盖成功；`extension.js` 4587201→4637047、`package.json` 14345→15049、`installedTimestamp` 推进、`pinned: true` 保留 ⇒ 不必卸载或改版本号 |
| 一键部署（2026-12-24 实测） | `scripts\deploy-real.ps1` 全链实测通过（含已开窗口 `WM_CLOSE` → 关闭、未开窗口 → 拉起）；同日因拉起触发 VS Code UtilityProcess `crashed with code 5` 崩溃风暴，已改为**不自动拉起**，仅替换安装并提醒用户自行打开；`npm run package` 含 `vscode:prepublish` 二次宿主编译，492 文件 / 3.46 MB |
| 构建环境（2026-12-24 实测） | 不清 `NODE_OPTIONS` 时 `compile` 的 `rmSync('dist')` 连续两次 `genie-trash win32-x64.exe ETIMEDOUT`；PowerShell 5.1 `Stop` 下 `code` 的 stderr 警告会中断脚本 ⇒ 脚本已由清 `NODE_OPTIONS` + `Invoke-Native` 兜住 |

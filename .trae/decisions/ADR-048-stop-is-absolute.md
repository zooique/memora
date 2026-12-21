# ADR-048 · 停止是唯一硬出口：任何相位都必须一锤定音

> **状态**：✅ 已接受
> **日期**：2026-12-20 用户拍板（"停止按钮应该一锤定音，任何状态不论正常运行还是报错卡住，点下去都要让运行态终止、回到停止的姿态"）
> **相关**：ADR-037（dock 形态宪法，停止出口与输入区的关系）、ADR-047（ask 期停止出口 = 复答条「跳过本轮」）、ADR-018（CSS 作用域，本轮未碰样式）

## 背景

一次真机"卡死"暴露的不是新 bug，而是停止路径的**三个静默缺口**叠加：

1. **入口只认 class**。webview 的 send 点击是 `if (send.classList.contains('loading')) post('stop') else sendMessage()`。class 与骨架相位一旦失步（半收场、异常路径），用户点的是"停止"，程序走的是"发送"——空输入被 `explainEmptySend` 拦下，等于什么都没发生。
2. **宿主判据只认可信的标记**。`handleStop` 只在 `runtime.streaming && runtime.abortController` 时 abort。卡住时这两个标记本身最不可信：controller 还在而 streaming 已假 → 分支进不去；streaming 还在而 controller 已丢 → 也进不去。
3. **匹配不到相位就静默**。三分支都落空时 `return false`，只写一行 `logger.warn`，界面**零投递**——用户唯一的体感是"点了没反应"。
4. **abort 之后没有兜底**。abort 只是"请求内核在下一个 await 点退出"，退出靠内核自觉。内核卡在不可中断处（没把 signal 传下去的 fetch、子进程、同步长任务）时，界面永远停在运行态。

## 决策

**停止 = 幂等的硬终局**。对任一目标会话，`handleStop` 必定在有限时间内把该会话推进到"已停止"的可见终态；本来就没有活可停时，也要给出确定的可见回执，不允许静默。

1. **入口判据放宽到"界面认为在跑"**（webview）：`!is-asking && (loading ∨ (thinking|paused ∧ 空输入))` → 发 `stop`。保留两条既有能力：作答期按钮仍是「记录/提交」；有文字时点击仍是插话 / 带补充续跑（宿主按相位路由）。
2. **宿主按 controller 判定，不按标记**：controller 存在就 abort（同时武装看门狗）；标记在而 controller 丢 → 直接交看门狗。paused 分支不变（abandon 检查点）。
3. **无相位不静默**：先投幂等归位帧（`status:done` + `turn_update`），再投一条 info「当前没有正在运行的任务」，`handleStop` 仍返回 false（不谎报停到了活，远程桥语义不变）。
4. **看门狗**：abort 后 3s（`STOP_WATCHDOG_MS`）内核仍未收场 → 强制收场：清 `streaming / abortController / liveBuffer`、投 `interrupted`（有轮则带 roundId）+ `status:done` + `turn_update`，再投一条 error「强制停止：模型没有响应停止请求」。两条前置判据：①**只认武装时那一条 controller**（停止后 3s 内用户可能已起新的一轮，只判 `streaming` 会把新流当老流强杀）；②**先放弃待答提问再收场**（否则宿主 pending 镜像不清，下一条输入会被路由成「回答一个已死的提问」，ADR-044 决策 3 记过的坑）。
5. **不重复收场**：被强制收场的 controller 记在 `runtime.forceSettledController`（身份比对，只写不清——新一轮身份不同自然不命中）。真流之后才退出时，流尾认出身份，只补数据面（checkpoint / 托管收场），跳过 `finishFlowPresentation` —— 同一轮不会出现两条「已停止」，也不会二次 finalize。
6. **错误归因修正**（内核）：`isAbortError(e) && opts.signal?.aborted` 先于超时分支判掉，报「LLM 请求已停止」，不再把用户的操作报成「LLM 请求超时」。
7. **无相位但挂题也算停到**：既没有活流、也不是 paused，但宿主侧还有待答提问时，走「弃题 + interrupted + done」，返回 true——这种状态本身就是强制收场或半收场留下的残相，不能回一句「没有在运行」。真正什么都没有才返回 false，并给一条 info 回执。

## 理由

- **停止是安全阀，不是普通按钮**。它唯一的价值是"无论程序处于什么状态都能把人捞出来"，所以判据必须建立在**外部能确认的事实**（controller 是否存在、界面相位）上，而不是内部状态机自报的标记。
- **静默是这类 bug 的放大器**。三个缺口里最伤的是第 3、4 条：用户反复点击、界面毫无变化，只能得出"这个产品坏了"的结论。给一条明确的"没有在跑"或"已强制停止"，成本一行，收益是把不确定性关掉。
- **看门狗只兜底、不改常态**：正常网络流 abort 实测 806ms 收场，3s 留足余量；真超时就该强制收，因为此时内核已经没有"自己会退出"的信用。
- **去重是必须的**：同一轮两条「已停止」比卡住更让人困惑——会让人以为停了两轮。

## 替代方案

| 方案 | 放弃原因 |
| --- | --- |
| 只把无相位分支改成弹提示（最小改动） | 治不了内核卡在不可中断点：界面依然永远运行态，提示只是安慰 |
| 停止时直接重建 webview 界面 | 掩盖而非收场：宿主 runtime/内核仍在跑，下一次输入会撞上旧轮；且丢消息区状态 |
| 看门狗做在 webview 侧 | 两个权威（宿主 + UI）各判一次收场，必然打架；webview 也看不到 runtime 真相 |
| 停止改为"先 abort 再立即强制收场"（不等 3s） | 正常流被强制截断，checkpoint 与落盘时序被抢跑，数据面会缺最后一段 |

## 影响

- `chatRunControlOps.ts`：`handleStop` 分支①判定改 controller、新增看门狗武装、无相位分支改为归位 + 告知；导出 `STOP_WATCHDOG_MS`；deps 新增 `forceSettleStuckFlow`。
- `sessionRuntime.ts` 新增 `stopWatchdog`；`chatPanel.ts` 新增 `_forceSettled` / `forceSettleStuckFlow`，`consumeFlow` 的 finally 拆看门狗、流尾跳过重复展示。
- `chatView.ts` send 点击判据放宽（保留作答期与"有文字"两条既有语义）。
- 内核 `openaiCompatible.ts`：用户中断不再报成超时；发请求改经 `resolveHostFetch()`（`src/utils/hostFetch.ts`；发版前审查下沉到 utils 并扩到 web_fetch / web_search 的 `fetchWithDeadline`），宿主替换过全局 fetch 时直连原始实现。
- 测试：`chatRunControlOps.test.ts` 新增看门狗 3 例（到点收场 / 已自行收场不误收 / 新流不被误杀）+ 无相位两例（普通回执 / 挂题弃题）；`chatView.test.ts` 566/566 不改一条用例。

## 自查补漏（同一轮，SSOT 与不带伤复核）

落地后按「SSOT 自然生长 + 不带伤」复查，实找到三处自伤，已修并各补一例：

| 缺陷 | 伤在哪 | 修法 |
| --- | --- | --- |
| 看门狗只判 `streaming` | 停止后 3s 内起新的一轮（排队 auto-drain 就会），旧定时器会把新流强杀 | 记下武装时的 controller，触发时要求身份相同 |
| 强制收场不清宿主侧提问镜像 | 下一条输入被路由成「回答已死的提问」，且 dock 留在屏上 | 收场前 `abandonOnStop()`，再发收场帧 |
| 无相位分支不看待答提问 | 强制收场残留的挂题状态只回一句「没有在运行」，题还挂着 | 挂题时走「弃题 + interrupted + done」，返回 true |

## 追加：传输层不能信任宿主全局 fetch（同日真机取证）

停止能"一锤定音"的前提是 **abort 真的能落到一次请求上**。2026-12-20 的真机卡死证明这个前提会被传输层偷走：

- VS Code 在扩展宿主启动时把 `globalThis.fetch` 替换为代理感知的补丁版（`extensionHostProcess.js`：`__vscodePatchedFetch`，原实现留在 `globalThis.__vscodeOriginalFetch`），是否走 electron 网络由 `http.electronFetch` 决定。
- 在 EDH（扩展开发宿主）那条运行路径上，该补丁**永久挂住**：同一进程裸探针 `fetch("http://127.0.0.1:8792/v1/models")` 6s 不返回，`__vscodeOriginalFetch` 25ms 返回 401；`AbortController` 4–6s 也不生效。
- 后果链条：界面停在「调用模型中…」→ 120s 内核超时不触发（没有异常可抛）→ 用户点停止，宿主确实 abort 了，但内核停在不可中断的 await 里 → 只有 180s 的 `chat()` 锁超时能放锁，生成器仍挂着，紧接着输入撞「对话繁忙」。
- 伪解已排除：`http.electronFetch` 只在 `extensionHostProcess.js` 里被**读取**，`out/` 全树没有它的 schema 注册；`http.proxySupport: "off"` 亦无效。11:53 一次"改了就通"是巧合，12:05 换 exthost 后同配置又挂。

**决策**：内核取 fetch 实现时优先用宿主保留的原始实现，否则回落全局（`src/utils/hostFetch.ts` 的 `resolveHostFetch()`；LLM 请求与 web_fetch / web_search 共用这一份解析，不各自直连全局 fetch）。理由：补丁版是宿主的策略层，不是数据面的必需品；原始 undici 直连在本机实测可用。

**仍未解释**：同一 VS Code（1.151.1 / `5333c1dd67`）下，普通窗口的 exthost 能用补丁版 fetch 跑完整轮、EDH 窗口全挂。`resolveHostFetch()` 绕开的是现象，不是差异机制——需另行取证（候选：EDH 的宿主启动参数下 `mainThreadHttp` 代理解析 RPC 不应答）。

## 仍未覆盖（如实记）

- **宿主进程本身失联**（扩展崩溃 / webview 与宿主断链）：点停止连消息都发不出去，任何宿主侧兜底都无效。属连接层问题，不在本 ADR 内。
- **暂停按钮**（描边方块）语义未改：仍是"当前步骤完成后暂停"，等待首字节期间无边界，只在活动条提示。要不要也改成硬暂停，需另拍板。
- **同步/不可中断的阻塞**：内核若停在真正的同步长任务上，abort 与看门狗都只能收场界面，唤不回线程。本轮只解决了 fetch 这一条可复现的阻塞路径。

## 何时回顾

出现"停止后仍显示运行中"的真实反馈，或看门狗在正常网络下被触发（说明 3s 太紧），或用户要求把暂停也做成硬语义。

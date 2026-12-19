# 从 7.x 升级到 8.0.0

> 适用对象：直接 import `@zooique/memora` 的宿主 / 接入方，以及通过提示词或宿主脚本调用内核工具的调用方。
> 本文只讲**你怎么改**；成因与拍板过程见 `CHANGELOG.md` 的 `[8.0.0]` 区与仓库台账对应 ID 条目（npm 包不含台账）。
> 数据口径：`v7.7.0`（已发布）与 `8.0.0`（本仓库）之间动 `src` 的全部提交逐笔过筛，凡「消费者看得见的行为或形状变化」才记入本文。

---

## 一句话

8.0.0 是 major，**导出面没有删任何符号**（`src/index.ts` 区间 diff 为空，仅新增 `RegisterWorkResult` 一个类型）。破坏性落在三处**非符号级**的地方：

1. `registerWork` 的返回形状变了（编译期会红，好改）；
2. `run_project_script` 的超时参数**改名并换单位**（不红，旧键当场报错；早期分支曾静默回落 60s）；
3. 「轮已 `complete`」不再等价于「交付完整」（不红，指标语义反转）。

SemVer 定 major 的依据是第 2、3 条：**静默行为变化**优先于编译期红——A 类受众（编译期报错）看得见，B 类受众（照收旧值、行为变）看不见，按更严的那类定档。

---

## 30 秒自查

| 你做过这些吗 | 去哪看 |
|---|---|
| 读过 / 写过 `agent.works.registerWork()` 的返回值（判 `=== null`） | §2 |
| 提示词模板、宿主脚本或直接调用里给 `run_project_script` 传过 `timeoutMs` | §3 |
| 用 `metrics.success` 或 `status === 'complete'` 判「这轮成功 / 用户拿到了完整答案」 | §4 |
| 对 `ToolErrorCode` 做过 `switch` 穷举、或接 `AgentOptions.messages` 钩子、或读 `ProcessMetaPayload` | §5 |
| **都没有** → 直接升级，跑一次 `tsc --noEmit` 即可 | §6 |

---

## §1 版本事实

| 项 | 7.7.0 | 8.0.0 | 说明 |
|---|---|---|---|
| 公开导出符号 | 不变 | 不变（+1 类型） | 新增 `RegisterWorkResult`（§2） |
| `WorkProjectionManager.registerWork` 返回类型 | `Promise<WorkProjectionEntry \| null>` | `Promise<RegisterWorkResult>` | 破坏性 · 编译期红 |
| `run_project_script` 超时参数 | `timeoutMs`（毫秒） | `timeout_seconds`（秒） | 破坏性 · 旧键当场报错 |
| 轮收场语义 | `complete` ≈ 成功 | `complete` = 已收场（完整性看证据） | 破坏性 · 行为收紧 |
| `ToolErrorCode` | 无 `NOT_FOUND` | 新增 `NOT_FOUND` | 增量 · 穷举 `switch` 需补分支 |
| `AgentOptions.messages.deliveryFailureNotice` | 无 | 新增 | 增量 · 可选 |
| `ProcessMetaPayload.model` | 无 | 新增（可选） | 增量 · 旧数据缺省即可 |

---

## §2 `registerWork` 返回 `RegisterWorkResult`

**为什么改**：旧返回 `Entry | null` 把三种失败成因（路径越界 / 索引清单格式异常 / 落盘失败）塌缩成一个 `null`，宿主无法区分「该提示用户换路径」还是「该重试落盘」，只能靠读日志猜。8.0.0 改为判别联合，**判定走 `reason`，不设 `ok` 布尔**（防两套判定并存）。

```typescript
// 7.x
const entry = await agent.works?.registerWork(relPath, description);
if (!entry) return;                    // 越界？清单坏了？写盘失败？分不出来

// 8.0.0
const result = await agent.works?.registerWork(relPath, description);
switch (result?.reason) {
  case 'registered':   useEntry(result.entry); break;   // 只有这一支带 entry
  case 'path-denied':  promptOtherPath(result.message); break;
  case 'list-malformed':
  case 'write-failed': retryOrReport(result.message); break;
}
```

`reason` 词表与 `UnregisterWorkReason` 同源（只增不另造近义词）。`message` 是人读文案，**精确原因只在 `reason` 与 `message`，不要按文案字符串判分支**。

---

## §3 `run_project_script` 超时参数改名并换单位

**为什么改**：旧参数 `timeoutMs` 与 `run_command` 同名同义，但模型写参数时反复出现「600 秒写成 600」这类量纲错——单位只活在描述文字里，参数名不背。8.0.0 起 `run_project_script` 用 **`timeout_seconds`（秒）**，参数名自带单位。

| 项 | 7.x | 8.0.0 |
|---|---|---|
| 参数名 | `timeoutMs` | `timeout_seconds` |
| 单位 | 毫秒 | 秒 |
| 缺省 | 60000（60s） | 60 |
| 同步上限 | 600000（600s） | 600 |

⚠️ **这是静默破坏的**形态在先、诊断在后的项：旧键 `timeoutMs` **不在新 schema 里**，未加守卫时会直接回落缺省 60s——长任务（冷缓存构建、脚本内 API 等待）被提前强杀，日志上却像「脚本自己挂了」。现口径已改为**当场报参数错误**（`ARGUMENT_ERROR`，文案给出「除以 1000」的换算），脚本不会带着错误超时跑起来；但**旧键本身仍是破坏性变更**（调用方必须改参数名与单位），只是失败从静默变显式。

**改法**：

1. 搜全仓 `timeoutMs` 在 `run_project_script` 调用点的用法，全部换成 `timeout_seconds` 并**除以 1000**；
2. 提示词模板、宿主脚本、示例代码同步改（这三处是 `tsc` 抓不到的地方，必须手工搜）；
3. 旧值 `60000` 若无脑换成 `timeout_seconds: 60000`，等于 16.7 小时——**除法不是可选项**。

`run_command` **未变**（仍是 `timeoutMs` 毫秒，同步缺省 60000 / 上限 600000，后台显式传值上限 1800000）。两条工具目前**异名异义**，按各自 schema 传参，别互抄。

---

## §4 「已 `complete`」不再等于「交付完整」

**为什么改**：撞步数上限、输出被截断这两类轮，内核**刻意**仍以 `complete` 收场（「撞顶 = 交付没给完，不是失败」，incomplete 与 failed 互斥），但会带证据位。旧版把这层差异只留在证据里、对外只暴露 `status`，于是任何用 `status === 'complete'` 判「成功」的读取方都会把不完整的轮记成成功。

| 情形 | `status` | 证据 | 用户拿到了什么 |
|---|---|---|---|
| 正常闭环 | `complete` | 无 | 完整回答 |
| 撞步数上限 | `complete` | `step_limit_reached` + `done.incomplete === true` | 不完整（可能缺结论） |
| 输出被截断 | `complete` | `output_truncated` | 不完整（尾巴被切） |
| 交付失败（空响应 / 半截工具调用 / 请求失败 / 流中断） | `interrupted` | `delivery_failed`（`payload.reason` 四值）+ 对应 `deliveryFailureNotice` 原因 | 没有可用交付 |
| 用户停止 | `interrupted` | — | 用户主动终止 |

**改法**：

- 判「用户拿到的是不是完整答案」直接调 `judgeRoundDelivery(round)`（或布尔捷径 `isRoundDeliveryComplete`），**不要自己扫证据**：交付失败与用户中断的 `status` 完全相同，只有 `delivery_failed` 证据能分开，自写扫描必然漏这条；同轮既有撞顶又有截断时内核定案**撞顶优先**，自写扫描的优先级也会分叉；
- `isRoundSuccessful(status)` 只回答「`status === 'complete'`」（流程面），**不是**交付完整性判据，别用它拼「且无某证据」这种自写组合；
- 只判流程是否跑完（指标口径）可以继续单用 `status`，但**别把它写成「成功」**；
- `isRoundSuccessful` 的语义已收窄为「`status` 面判据」，其注释不再承诺「交付完整」——以注释为准，不要再按旧注释宣传。

---

## §5 增量项（不改也能跑）

- **`ToolErrorCode.NOT_FOUND`**：读工作目录清单时与 `FILE_NOT_FOUND` 分列（前者「路径在、内容里没有」，后者「路径不在」）。对 `ToolErrorCode` 做穷举 `switch` 的代码需要补一个分支（`tsc` 会提示不可达 `never` 检查）。
- **`AgentOptions.messages.deliveryFailureNotice`**（可选钩子）：收尾不可交付时按 `reason` 生成提示文案（四值：`empty-response` / `dropped-tool-calls` / `request-failed` / `stream-interrupted`），宿主可覆盖为本地语言；不接则用内核英文默认。
- **`ProcessMetaPayload.model`**（可选）：轮 meta 记录本次调用所用模型名（显示名，重放不依赖 ProviderStore）；旧数据缺该字段即「不知道」，不推测、不回填。
- **`RegisterWorkResult`** 已从包根导出：需要给变量显式标注类型时可直接 `import type { RegisterWorkResult } from '@zooique/memora'`。

---

## §6 核对清单

1. `tsc --noEmit`：`registerWork` 的 `=== null` 判定会红（§2），穷举 `ToolErrorCode` 的 `switch` 会红（§5）。
2. `grep -rn "timeoutMs"`：确认没有一处是给 `run_project_script` 的（§3）。
3. `grep -rn "metrics.success\|=== 'complete'"`：每个「成功」判定改调 `judgeRoundDelivery` / `isRoundDeliveryComplete` 判交付完整性，不自写证据扫描（§4）。
4. 提示词 / 宿主脚本里的工具调用示例：单位与参数名逐个对齐（§3 第 2 条，`tsc` 抓不到）。
5. 升级后跑一次真实长脚本（> 60s），确认没被缺省超时提前杀掉。

---

## 附：本文口径可复现

```bash
git diff v7.7.0..HEAD -- src/index.ts                        # 导出面零删
git diff v7.7.0..HEAD -- src/agent/managers/workProjection.ts # registerWork 返回面
git log v7.7.0..HEAD --oneline -S"timeout_seconds" -- src      # 超时参数改名那笔
git diff v7.7.0..HEAD -- src/agent/loop.ts | grep -n "step_limit_reached\|output_truncated"
```

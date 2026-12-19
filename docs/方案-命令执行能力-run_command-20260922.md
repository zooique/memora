# 方案 · 命令执行能力 run_command（指针）

> **状态**：指针档（2026-12-19 由全文压缩；已落地，CMD-1 / ADR-036 / ADR-040）。
> **真相源**：[ADR-036](../.trae/decisions/ADR-036-background-task-lifecycle-boundary.md)、[ADR-040](../.trae/decisions/ADR-040-script-run-security-three-forms.md)；内核 `run_command` 工具实现。
> **为何保留文件名**：历史归档按路径引用本文件。

## 结论摘要（原方案精华）

- 结论：`run_command` 是新增能力、不是破坏性变更；它为任意执行面，须走三种形态的安全口径（ADR-040）。
- 原草案曾因「未发 npm 零成本窗口」推迟；最终随 CMD-1 落地，并带出后台化与跨轮存活（ADR-036）。
- 原稿全文见 git 历史（2026-09-22）。

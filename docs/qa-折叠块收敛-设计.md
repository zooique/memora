# qa 折叠块收敛 · 设计（指针）

> **状态**：指针档（2026-12-19 由全文压缩；已实现，形态甲，2026-09-17）。
> **真相源**：[architecture/tool-batch-splitting.md](./architecture/tool-batch-splitting.md)；实现见宿主 `processFlowModel`。
> **为何保留文件名**：历史归档按路径引用本文件。

## 结论摘要（原设计精华）

- 按「相邻 + 无打断物」收敛连续工具调用为折叠块；后续细化为工具批切段（见 tool-batch-splitting.md）。
- 原稿全文见 git 历史（2026-09-17）。

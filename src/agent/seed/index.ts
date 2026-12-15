/**
 * 种子聚合目录出口
 *
 * 模块内聚合出口（当前消费方 = `agent.ts`）：导出 SeedOrchestrator（单 turn 动态 step 循环编排器）、
 * SeedPrepare，以及 StreamConsumeResult / SeedParts / SeedDeps / SeedPrepareResult 契约类型。
 * 复杂任务（task_table_write + 动态规划）在一个 turn 的 step 循环里自然生长，
 * 不再强制拆成多 turn 编排。
 */

export { SeedOrchestrator } from './orchestrator.js';
export type { StreamConsumeResult, SeedParts, SeedDeps, SeedPrepareResult } from './types.js';
export { SeedPrepare } from './prepare.js';

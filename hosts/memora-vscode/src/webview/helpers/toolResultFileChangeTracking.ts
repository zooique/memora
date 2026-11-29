/**
 * tool_result 的改盘追踪接线 —— 写工具合并 + 脚本类（opaque）前后快照 diff
 *
 * 为什么外置：`chatPanel.ts` 贴 `max-lines` 上限（只降不升），而这段是完整的
 * 「工具结果 → 文件改动」纯编排；留在面板里只挤占行预算。判据与数据面全部仍是既有真源：
 *   - 写工具：`FileChangeSink.noteToolResult`（blocked / 失败自动丢弃）；
 *   - 脚本类：写前快照由 tool_start 存进 `scriptSnapshots`，此处写后扫一次再 diff；
 *   - 每轮清单：只消费上述两个返回值，交给 `RoundChangedFilesCollector` 按轮归集。
 *
 * 本模块不新增任何判据，也不改 tracker 语义（全局未确认改动条与轮清单共用同一份记录）。
 */
import {
  diffWorkspaceSnapshots,
  type FileChangeSink,
  type ToolResultLike,
} from '../../extension/host/fileChangeTracker.js';
import { scanWorkspaceTextFiles } from '../../extension/host/workspaceTextScan.js';
import type { RoundChangedFilesCollector } from './roundChangedFiles.js';

/** 接线依赖（由面板注入；本模块不持有面板状态） */
export interface ToolResultFileChangeDeps {
  /** 改动追踪接入面（未注入 = 无追踪，清单也不会增长） */
  sink?: FileChangeSink;
  /** 脚本类写前快照登记表（tool_start 写入，tool_result 消费后删除） */
  scriptSnapshots: Map<string, Map<string, string> | null>;
  /** 每轮文件改动清单归集器 */
  changedFiles: RoundChangedFilesCollector;
  /** 当前轮键（无键 = 事件无法归属，与过程事件同一判据） */
  roundKey: string | undefined;
  /** 快照超阈值降级提示（文案真源仍在宿主 notice 模块，此处只触发） */
  notifyOversize: () => void;
}

/**
 * 处理一条 tool_result 的改盘追踪
 *
 * @param chunk 工具结果（内核 AgentChunk.tool_result 的最小投影）
 * @param deps 接线依赖
 */
export function trackToolResultFileChanges(
  chunk: ToolResultLike,
  deps: ToolResultFileChangeDeps,
): void {
  const { sink, scriptSnapshots, changedFiles, roundKey } = deps;
  // 写工具：写后合并（按文件路径；blocked/失败自动丢弃），返回值直接进轮清单
  changedFiles.note(roundKey, sink?.noteToolResult(chunk));
  // 脚本类（opaque 写）：判据 = 写前登记（tool_start 已按 diskWrite 声明落表），此处不重判工具名
  if (!scriptSnapshots.has(chunk.toolCallId)) return;
  const before = scriptSnapshots.get(chunk.toolCallId) ?? null;
  scriptSnapshots.delete(chunk.toolCallId);
  if (before !== null && chunk.ok && !chunk.blocked) {
    const after = scanWorkspaceTextFiles();
    if (after === null) {
      // 写后扫描超阈值：与写前降级同一条提示，不做内容 diff
      deps.notifyOversize();
      return;
    }
    changedFiles.note(roundKey, sink?.noteExternalMutations(diffWorkspaceSnapshots(before, after)));
  } else if (chunk.ok && !chunk.blocked) {
    // 写前快照为 null（已超阈值降级）：写后不再扫描，提示用户用 git 核对
    deps.notifyOversize();
  }
}

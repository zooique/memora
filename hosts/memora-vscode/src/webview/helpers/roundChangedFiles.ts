/**
 * 每轮文件改动清单 —— 宿主侧采集与路径归一（唯一实现）
 *
 * 数据链（只消费既有返回值，不改 tracker 判据）：
 *   写工具 tool_result / 脚本前后快照 diff
 *     → FileChangeTracker 的受影响记录（绝对路径 + relPath）
 *     → 本模块换算成「主根相对、POSIX 分隔」路径并按轮归集
 *     → chatPanel 交给 checkpointRoundEvents 并入 Round.changedFiles 落盘。
 *
 * 归一为什么在这里做、而不是改 tracker：tracker 的 `relPath` 还被全局未确认改动条消费，
 * 改它的语义会波及另一条展示面；本模块只做「清单专用」的清洗，两边互不绑架。
 */
import type { IRoundStore } from '@zooique/memora';
import type { FileChangeRecord } from '../../extension/host/fileChangeTracker.js';

/**
 * 把 tracker 的相对路径归一为清单契约形（主根相对、`/` 分隔、无 `./`）
 *
 * 拒绝：空值、`..` 及其前缀（工作区外写入）、绝对路径（UNC / POSIX / 盘符）——
 * PC 与手机都只能经主根守卫打开文件，收进来也点不开，属于噪声。
 *
 * @param relPath tracker 记录的相对项目根路径（Windows 下可能含反斜杠）
 * @returns 规范路径；不可用时为 null
 */
export function normalizeRoundChangedPath(relPath: string): string | null {
  // 统一分隔符：清单契约只认 POSIX（跨 PC / 手机同一份字符串）
  const posix = relPath.replace(/\\/g, '/');
  // 去掉前缀 `./`（模型偶尔按相对当前目录书写）
  const stripped = posix.replace(/^(\.\/)+/, '');
  if (!stripped || stripped === '.' || stripped === '..') return null;
  // 工作区外：`../x` 与 root 自身
  if (stripped.startsWith('../')) return null;
  // 绝对形：POSIX 根 / 盘符（UNC 已在 `//` 开头被下面命中）
  if (stripped.startsWith('/') || /^[A-Za-z]:\//.test(stripped)) return null;
  return stripped;
}

/**
 * 把一批受影响记录归入指定轮（去重保序）
 *
 * 归属判据沿用过程事件同一真源：`liveBuffer.currentRoundKey` 为空即无法归属，
 * 此时丢弃（与过程事件「无归轮键只即时投影、不进缓冲」同源）。
 *
 * @param byRound 本流按 roundId 归集的路径表（调用方持有）
 * @param roundKey 当前轮键（内核 chunk.roundId）
 * @param records tracker 返回的受影响记录（单条 / 数组 / 空）
 */
export function noteRoundChangedFiles(
  byRound: Map<string, string[]>,
  roundKey: string | undefined,
  records: FileChangeRecord | readonly FileChangeRecord[] | null | undefined,
): void {
  if (!roundKey || !records) return;
  const list = byRound.get(roundKey) ?? [];
  const incoming = Array.isArray(records) ? records : [records];
  for (const rec of incoming) {
    const path = normalizeRoundChangedPath(rec.relPath);
    // 同一轮同一文件多次写只留一条（保留首次出现顺序）
    if (path && !list.includes(path)) list.push(path);
  }
  if (list.length > 0) byRound.set(roundKey, list);
}

/** 本流改动归集器（chatPanel 只持有它，不自己维护 Map） */
export interface RoundChangedFilesCollector {
  /** 按轮归入一批 tracker 记录 */
  note(
    roundKey: string | undefined,
    records: FileChangeRecord | readonly FileChangeRecord[] | null | undefined,
  ): void;
  /** 取某轮已归集的路径（无则 undefined） */
  get(roundKey: string | undefined): string[] | undefined;
}

/**
 * 创建本流改动归集器
 *
 * 生命周期 = 一次 consumeFlow（调用方在流内创建、流尾丢弃），与过程事件分桶同层。
 */
export function createRoundChangedFilesCollector(): RoundChangedFilesCollector {
  const byRound = new Map<string, string[]>();
  return {
    note: (roundKey, records) => noteRoundChangedFiles(byRound, roundKey, records),
    get: (roundKey) => (roundKey ? byRound.get(roundKey) : undefined),
  };
}

/**
 * 构造收场消息的可选清单字段（done / interrupted 共用）
 *
 * 优先读盘面快照（唯一真相源）；无 store 的降级模式退回流内归集
 * （此时没有重放，也就不存在「实时有、重放无」的漂移面）。
 * 无改动时不产生键（收场消息形状断言按原样对拍）。
 */
export function buildRoundChangedFilesField(
  store: IRoundStore | undefined,
  roundId: string | undefined,
  collector: RoundChangedFilesCollector,
): { changedFiles?: string[] } {
  if (!roundId) return {};
  const files = store?.getById(roundId)?.changedFiles ?? collector.get(roundId);
  return files?.length ? { changedFiles: files } : {};
}

/**
 * 下行存活判据（WEBVIEW-RENDER-STALL-1 · 纯状态机）
 *
 * 要回答的问题只有一个：**面板脚本还在消费宿主发下去的消息吗**。
 * 「宿主已收场、面板一帧都不上屏」有三种成因（webview 已销毁 / 旧实例、脚本挂起、
 * 消息链断），三者在宿主侧的表现完全一样（`postMessage` 不抛错），只有「探针有没有
 * 回音」能把它们一起切开——没有回音就说明**下行没有消费端**，此时唯一的自愈动作是
 * 重载面板（脚本重启 → 发 `ready` → 回放补齐现场）。
 *
 * 三条纪律：
 * - **判据只管计数，副作用归调用方**：本模块不发消息、不重载、不读时钟；`tick(now)`
 *   返回该做什么，调用方去做。这样「多久算失联」「重载冷却」可以单测，不必假装真面板。
 * - **只在视图可见时探**：VS Code 的隐藏 webview 脚本会被挂起（`retainContextWhenHidden`
 *   未开，见 `chatPanel.resolveWebviewView` 注释），对挂起的脚本判失联会变成「收起面板
 *   → 每分钟重载一次」的自伤。可见性判据由调用方在 tick 前守。
 * - **慢到的回音也算活着**：`seq` 只进日志对号，判定只看「这一轮有没有任何 pong」——
 *   负载下 pong 晚到一个周期是正常的，不能因为序不对就判死。
 */

/**
 * 探针周期（毫秒）
 *
 * 15 s：远大于正常 pong 的往返（毫秒级），又把「用户感知到卡住」的窗口压在 30 s 内
 * （两次未答即重载）。取更短会在慢机器上产生噪声，取更长则自愈迟到。
 */
export const LIVENESS_PING_INTERVAL_MS = 15_000;

/** 连续未应答上限（到了就重载；2 次 = 至少 30 s 无消费端） */
export const LIVENESS_MAX_MISSES = 2;

/** 重载冷却（毫秒）：一次重载要跑完脚本启动 + 回放，60 s 内不重复重载，防抖动环 */
export const LIVENESS_REPAIR_COOLDOWN_MS = 60_000;

/** `tick()` 的裁决：发探针 / 重载 / 什么都不做 */
export type LivenessAction = 'ping' | 'repair' | 'none';

/**
 * 判失联的两种证据（日志与用户说明据此区分，判定口径同一条：下行没有消费端）
 *
 * - `no-pong`：连续两轮探针无回音（投递到了但脚本没在消费：挂起 / 消息链断）
 * - `delivery-failed`：`postMessage` 直接解 false / reject（视图已销毁或持旧实例）
 */
export type LivenessRepairReason = 'no-pong' | 'delivery-failed';

/** 下行存活状态机 */
export interface WebviewLiveness {
  /** 推进一个周期（调用方按 {@link LIVENESS_PING_INTERVAL_MS} 驱动） */
  tick(now: number): LivenessAction;
  /** 收到回音：清「未应答」与连击数 */
  onPong(): void;
  /**
   * 投递失败（`postMessage` 被拒 / 解 false）：这是硬证据，不必等两轮
   *
   * @returns 是否应立即重载（冷却期内返回 false）
   */
  onDeliveryFailure(now: number): boolean;
  /** 复位（视图重建 / 可见性变化 / 重新就绪）：清未应答态，不动冷却 */
  reset(): void;
  /** 当前未应答的探针序号（`0` = 没有在途探针；探针载荷直接用这个值） */
  pendingSeq(): number;
}

/**
 * 创建存活状态机
 *
 * @param cooldownMs 重载冷却（默认 {@link LIVENESS_REPAIR_COOLDOWN_MS}；测试可缩短）
 */
export function createWebviewLiveness(
  cooldownMs: number = LIVENESS_REPAIR_COOLDOWN_MS,
): WebviewLiveness {
  /** 在途探针序号（0 = 无在途） */
  let pending = 0;
  /** 连续未应答次数 */
  let misses = 0;
  /** 上次重载时刻（undefined = 从未重载） */
  let lastRepairAt: number | undefined;
  /** 探针序号单调递增（只用于日志对号） */
  let seq = 0;

  /** 冷却是否已过（从未重载 = 过） */
  const cooldownElapsed = (now: number): boolean =>
    lastRepairAt === undefined || now - lastRepairAt >= cooldownMs;

  /** 记一次重载（刷新冷却) */
  const noteRepair = (now: number): void => {
    lastRepairAt = now;
    pending = 0;
    misses = 0;
  };

  return {
    tick(now) {
      if (pending !== 0) {
        // 上一轮探针没回音：计一次缺席，够数就重载（冷却期内只清计数，不重载）
        misses += 1;
        if (misses >= LIVENESS_MAX_MISSES) {
          if (!cooldownElapsed(now)) {
            pending = 0;
            misses = 0;
            return 'none';
          }
          noteRepair(now);
          return 'repair';
        }
      } else if (misses !== 0) {
        // 上一轮没探、也没缺席记录：不该有残留，防御性清零（状态机自身卫生）
        misses = 0;
      }
      seq += 1;
      pending = seq;
      return 'ping';
    },
    onPong() {
      pending = 0;
      misses = 0;
    },
    onDeliveryFailure(now) {
      if (!cooldownElapsed(now)) return false;
      noteRepair(now);
      return true;
    },
    reset() {
      pending = 0;
      misses = 0;
    },
    pendingSeq() {
      return pending;
    },
  };
}

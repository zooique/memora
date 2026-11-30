/**
 * 会话列表「主动重推」状态机（派活清单 / 在跑集合变化 → 手机列表实时更新）
 *
 * 为什么独立成文件：`remoteBridge.ts` 已贴 eslint `max-lines` 上限（只降不升），
 * 而本状态机是自足的一小段（签名去重 + 尾随节流 + 广播），与本文件头判据同源：
 *   - **不新造帧类型**：成帧仍走唯一构造点 `buildSessionListOkFrame`（与按需 `session_list` 同构）；
 *   - **签名只取派活卡依赖字段**：`sessions[].updatedAt` 每次都变，拿整帧当签名会让
 *     「无实质变化」也被判成变化，桥就会成串重推；
 *   - **200~300ms 尾随节流**：多会话同时收场时只推一帧，且以窗口结束时的最新投影成帧。
 *
 * 边界：本模块只管「何时推、推不推」，不改按需请求语义（rid 匹配归桥）；
 * 手机端已能接住非请求触发的 `session_list_ok`（不新造帧类型即可复用）。
 */

import { buildSessionListOkFrame, type SessionListOkFrame } from './remoteBridgeProtocol.js';

/**
 * 尾随节流窗口（毫秒）
 *
 * 取自方案 §6.7「文本流 200–300ms 合并」同区间的中值：足够把「多会话同时收场」合并成一帧，
 * 又不会让手机上看到的运行态明显滞后。
 */
export const SESSION_LIST_REPUSH_MS = 250;

/** 列表重推的注入面（全部由桥以闭包提供，本模块不持端口 / 连接） */
export interface SessionListRepushDeps {
  /** 桥是否在监听（未启动 / 已停桥 = 不武装、不推送） */
  listening: () => boolean;
  /** 是否存在已握手连接（无连接时武装定时器只会空转，直接跳过） */
  hasPaired: () => boolean;
  /** 读取当前列表投影（与按需 `session_list` 同一端口，保证帧内容同构） */
  listSessions: () => Parameters<typeof buildSessionListOkFrame>[0];
  /** 把成帧发给所有已握手连接（过滤归桥，本模块不认连接结构） */
  broadcast: (frame: SessionListOkFrame) => void;
}

/** 列表重推的对外句柄（`notify` 由宿主变化触发，`cancel` 由停桥调用） */
export interface SessionListRepush {
  /** 宿主报告「派活清单 / 在跑集合可能变化」——窗口内多次调用合并为一次 */
  notify: () => void;
  /** 停桥：清掉在途定时器并复位签名基准 */
  cancel: () => void;
}

/**
 * 构造列表重推状态机
 *
 * @param deps 监听态 / 连接态 / 投影读取 / 广播口
 * @returns 句柄（`notify` / `cancel`）
 */
export function createSessionListRepush(deps: SessionListRepushDeps): SessionListRepush {
  /** 上一次已推送的派活集合签名（undefined = 尚未推送过） */
  let lastSignature: string | undefined;
  /** 在途节流定时器（undefined = 窗口空闲） */
  let timer: ReturnType<typeof setTimeout> | undefined;

  /**
   * 只取派活卡依赖字段的签名（与 `sessionActivity.dispatchSetSignature` 同口径）
   *
   * 不取 `sessions`：其 `updatedAt` 每次读取都变；不取 `archivedIds` / `pendingConfirmCount`：
   * 与派活卡无关。这三类变化不该触发列表重推。
   *
   * @param frame 已构造的列表帧
   * @returns 稳定序列化签名
   */
  function signatureOf(frame: SessionListOkFrame): string {
    return JSON.stringify({
      assistantSid: frame.assistantSid ?? '',
      dispatched: (frame.dispatchedSessions ?? []).map((item) => [item.sid, item.title]),
      runningIds: frame.runningIds ?? [],
    });
  }

  /** 窗口结束：按最新投影成帧；签名未变则不推（去重） */
  function flush(): void {
    const frame = buildSessionListOkFrame(deps.listSessions());
    const signature = signatureOf(frame);
    if (signature === lastSignature) return;
    lastSignature = signature;
    deps.broadcast(frame);
  }

  return {
    notify(): void {
      // 未监听 / 无连接 / 已有在途窗口：零开销跳过（窗口内的最新态由那一次 flush 读取）
      if (!deps.listening() || !deps.hasPaired() || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        flush();
      }, SESSION_LIST_REPUSH_MS);
      timer.unref?.();
    },
    cancel(): void {
      if (timer) clearTimeout(timer);
      timer = undefined;
      lastSignature = undefined;
    },
  };
}

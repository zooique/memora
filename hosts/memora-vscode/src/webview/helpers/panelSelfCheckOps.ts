/**
 * 面板自检的编排（`WEBVIEW-RENDER-STALL-1` 取证面 · 宿主侧）
 *
 * 三件事：① 给自检指令编号并发出去；② 把「发出」与「回报」两行写进审计；③ 把自愈动作
 * 也写进审计。全部是**投递 + 留痕**，不判任何 UI 状态——判据仍在 `viewBroadcaster`
 * 的存活状态机里，本模块不复制它。
 *
 * 为什么外置：`chatPanel.ts` 贴着 `max-lines` 基线（只降不升），而本模块是自足的
 * 「计数 → 投递 → 落盘」，与面板其余部分零共享状态。面板只留一个 bound 方法值。
 */
import type {
  ExtensionToWebviewMessage,
  WebviewToExtensionMessage,
} from '../../shared/protocol.js';
import { auditPanel } from '../../extension/host/panelAudit.js';

/** 自检编排依赖（面板注入的两个窄口，本模块不碰面板状态） */
export interface PanelSelfCheckDeps {
  /** 只投主视图（侧栏）：自检问的是「这一只文档还在不在消费下行」，附加视图不能替它作证 */
  postPrimary: (msg: ExtensionToWebviewMessage) => void;
  /** 主视图是否已解析（false ⇒ 什么都没发，调用方据此如实提示） */
  hasView: () => boolean;
}

/** 自检编排口 */
export interface PanelSelfCheckOps {
  /**
   * 下发一条自检指令
   *
   * @param blockMs 要求页面阻塞的毫秒数（0 = 只取数）
   * @returns 是否真的发出
   */
  run: (blockMs: number) => boolean;
  /** 页面自检回报（只落盘） */
  onReport: (
    msg: Extract<WebviewToExtensionMessage, { type: 'webview_selfcheck'; phase: 'report' }>,
  ) => void;
  /** 自愈动作留痕（判据在存活状态机，这里只记「发生了、是哪一档证据」） */
  noteRepair: (reason: string) => void;
}

/**
 * 创建自检编排
 *
 * @param deps 面板注入的投递口与可见性判据
 */
export function createPanelSelfCheckOps(deps: PanelSelfCheckDeps): PanelSelfCheckOps {
  /** 指令序号（只用于日志对号；指令与回报共用同一个值，不看时钟） */
  let seq = 0;
  return {
    run(blockMs) {
      if (!deps.hasView()) return false;
      seq += 1;
      auditPanel('panel_selfcheck_run', { seq, blockMs, sentAt: Date.now() });
      deps.postPrimary({ type: 'webview_selfcheck', phase: 'run', seq, blockMs });
      return true;
    },
    onReport(msg) {
      auditPanel('panel_selfcheck_report', msg);
    },
    noteRepair(reason) {
      auditPanel('panel_repair', { reason });
    },
  };
}

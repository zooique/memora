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
import type * as vscode from 'vscode';
import type {
  ExtensionToWebviewMessage,
  WebviewToExtensionMessage,
} from '../../shared/protocol.js';
import { auditPanel } from '../../extension/host/panelAudit.js';

/** 「主视图投递口」的最小形状（真实实现是 `viewBroadcaster`，这里只声明要用的那一格） */
export interface PanelPrimaryPoster {
  postPrimary: (msg: ExtensionToWebviewMessage, webview?: vscode.Webview) => void;
}

/** 自检编排依赖（面板只给两个读口：面板自己的视图 + 主视图投递口） */
export interface PanelSelfCheckDeps {
  /** 面板视图（undefined = 未解析：什么都没发，调用方据此如实提示；也是投递时的 webview 来源） */
  view: () => vscode.WebviewView | undefined;
  /** 只投主视图（侧栏）：自检问的是「这一只文档还在不在消费下行」，附加视图不能替它作证 */
  postPrimary: PanelPrimaryPoster['postPrimary'];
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
  /**
   * 席位角色包被纠正的留痕（`ASSISTANT-PACK-SILENT-RESET-1`）
   *
   * 与自愈同一条理由：纠正本身是**已发生的事实**，「用户没看见这句话」不该只留在内存里。
   * 只记会话与原值，不记文案（文案可能本地化，日志要能跨语言读）。
   */
  noteSeatPackReset: (detail: { sessionId: string; asked: string }) => void;
}

/**
 * 创建自检编排
 *
 * @param view 面板视图读口（undefined = 未解析，指令不发；投递也用它取 webview）
 * @param poster 只投主视图的投递口（自检问的是「这一只文档还在不在消费下行」，附加视图不能替它作证）
 */
export function createPanelSelfCheckOps(
  view: () => vscode.WebviewView | undefined,
  poster: PanelPrimaryPoster,
): PanelSelfCheckOps {
  /** 指令序号（只用于日志对号；指令与回报共用同一个值，不看时钟） */
  let seq = 0;
  return {
    run(blockMs) {
      const v = view();
      if (!v) return false;
      seq += 1;
      auditPanel('panel_selfcheck_run', { seq, blockMs, sentAt: Date.now() });
      poster.postPrimary({ type: 'webview_selfcheck', phase: 'run', seq, blockMs }, v.webview);
      return true;
    },
    onReport(msg) {
      auditPanel('panel_selfcheck_report', msg);
    },
    noteRepair(reason) {
      auditPanel('panel_repair', { reason });
    },
    noteSeatPackReset(detail) {
      auditPanel('seat_pack_reset', detail);
    },
  };
}

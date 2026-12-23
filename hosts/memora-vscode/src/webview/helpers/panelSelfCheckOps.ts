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
   * 给本次装配烙身份戳并留痕（`STALE-DOC-AFTER-HOST-RESTART-1` 的可观测面）
   *
   * @returns 本次装配的时间戳（调用方必须把它烙进 html，否则日志与文档对不上号）
   *
   * 只记「装配过一次、戳是多少」，不判文档换没换——那要看随后有没有 `webview_ready` 行。
   * 单看这一行**不能**证明页面活着；两行成对才有意义。
   */
  stamp: () => number;
  /**
   * 页面握手留痕（每次 `ready` 一行）
   *
   * 为什么必须落盘：旧文档活过宿主重启时，页面**再也不发** `ready`——这条正是缺陷的唯一指纹。
   * 不记它，就只能靠人肉盯面板有没有刷新（真机两次都是这么发现的，代价是半轮取证）。
   */
  noteReady: () => void;
  /**
   * 席位角色包被纠正的留痕（`ASSISTANT-PACK-SILENT-RESET-1`）
   *
   * 与自愈同一条理由：纠正本身是**已发生的事实**，「用户没看见这句话」不该只留在内存里。
   * 只记会话与原值，不记文案（文案可能本地化，日志要能跨语言读）。
   */
  noteSeatPackReset: (detail: { sessionId: string; asked: string }) => void;
}

/**
 * 回报宽限（毫秒）：超过「要求阻塞的时长 + 本宽限」仍未收到 report ⇒ 记 `panel_selfcheck_timeout`
 *
 * 取值理由：正常路径的 report 在与阻塞结束几乎同刻到达（真机 +27ms）；宽限只需覆盖
 * 「页面忙但还活着」的排队延迟，不能大到让观测者以为自检根本没跑。30s ≫ 任何实测排队时间，
 * 又远小于人愿意盯一行日志的耐心。
 */
export const SELFCHECK_REPORT_GRACE_MS = 30_000;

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
  /** 在途等待（seq → 超时定时器）：report 到了即撤（视图销毁的情形由回调内的视图判据兜住） */
  const pending = new Map<number, ReturnType<typeof setTimeout>>();

  /** 撤掉某条指令的等待（回报到达后调用） */
  const settle = (id: number): void => {
    const timer = pending.get(id);
    if (timer) clearTimeout(timer);
    pending.delete(id);
  };

  return {
    run(blockMs) {
      const v = view();
      if (!v) return false;
      seq += 1;
      const sentAt = Date.now();
      auditPanel('panel_selfcheck_run', { seq, blockMs, sentAt });
      poster.postPrimary({ type: 'webview_selfcheck', phase: 'run', seq, blockMs }, v.webview);
      // 兜底等待：**没收到 report** 这件事本身也要落盘，否则「真死循环」与「还没跑到」
      // 在日志里长得一模一样（本轮真机取证就一直受这条限制：只能靠两段对照事后推）。
      // 快照 seq / blockMs：`seq` 会被下一次 run 改写，回调里不能读那个活变量。
      const idForRun = seq;
      const blockMsForRun = blockMs;
      const sentAtForRun = sentAt;
      const timer = setTimeout(() => {
        pending.delete(idForRun);
        // 视图已销毁（折叠 / 关闭）⇒ 不写：那是页面被关掉，不是页面卡死。
        // 判据就地从 `view()` 现读，不另存「面板已销毁」的布尔（第三个状态源就是这么长出来的）。
        if (!view()) return;
        // 记**实际**等了多久，不回填阈值常量：常量恒等于 `blockMs + 宽限`，读日志的人无法分辨
        // 「准点触发」还是「定时器晚了三分钟」，那等于把取证面写成了复述判据。
        auditPanel('panel_selfcheck_timeout', {
          seq: idForRun,
          blockMs: blockMsForRun,
          waitedMs: Date.now() - sentAtForRun,
        });
      }, blockMs + SELFCHECK_REPORT_GRACE_MS);
      pending.set(idForRun, timer);
      timer.unref?.();
      return true;
    },
    onReport(msg) {
      settle(msg.seq);
      auditPanel('panel_selfcheck_report', msg);
    },
    noteRepair(reason) {
      auditPanel('panel_repair', { reason });
    },
    stamp() {
      const stamp = Date.now();
      auditPanel('webview_assembly', { stamp });
      return stamp;
    },
    noteReady() {
      auditPanel('webview_ready', { at: Date.now() });
    },
    noteSeatPackReset(detail) {
      auditPanel('seat_pack_reset', detail);
    },
  };
}

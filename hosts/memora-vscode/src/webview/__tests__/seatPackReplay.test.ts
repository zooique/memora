/**
 * 「回放 + 席位角色包纠正提示」次序（ASSISTANT-PACK-SILENT-RESET-1 三次修的机检）
 *
 * 判据 = 三条事实，缺一条就是真机上已经复现过的那种「盘上改了、界面不说话」：
 *   ① 纠正事实先取到（原值来自存储的 `ensureSeatRolePack`，取走即清）；
 *   ② 回放先发生（否则 info 条会被 `resetChatView` 整屏重建抹掉）；
 *   ③ 提示在回放之后按会话投递，且**面板没回放出去也不许吞掉**纠正事实。
 *
 * 文案与判据本身不在这里（纠正在会话存储的写点不变式、文案在 `sessionRolePack`），
 * 本文件守的只有次序与留痕。
 */
import { describe, expect, it } from 'vitest';
import { replaySessionThenNotice, type SeatPackResetFact } from '../helpers/seatPackReplay.js';
import type { ExtensionToWebviewMessage } from '../../shared/protocol.js';

const FACT: SeatPackResetFact = {
  asked: '共鸣小说家',
  notice: {
    type: 'notice',
    level: 'info',
    message: '已被改回 memora宝',
  } as ExtensionToWebviewMessage,
};

describe('replaySessionThenNotice', () => {
  it('先回放、后投递：提示落在整屏重建之后', () => {
    const order: string[] = [];
    const posted: ExtensionToWebviewMessage[] = [];
    const audited: Array<{ sessionId: string; asked: string }> = [];
    const replayed = replaySessionThenNotice({
      takeNotice: () => FACT,
      sessionId: 's1',
      replay: () => {
        order.push('replay');
        return true;
      },
      post: (_sid, msg) => {
        order.push('post');
        posted.push(msg);
      },
      audit: (detail) => audited.push(detail),
    });
    expect(replayed).toBe(true);
    expect(order).toEqual(['replay', 'post']);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.type).toBe('notice');
    // 纠正事实必须落盘（控制台易失，真机上 devtools 时好时坏）：记会话 + 被纠正掉的原值
    expect(audited).toEqual([{ sessionId: 's1', asked: '共鸣小说家' }]);
  });

  it('该宿主无席位能力（无 takeNotice）⇒ 零打扰，回放照常', () => {
    const posted: unknown[] = [];
    const replayed = replaySessionThenNotice({
      sessionId: 's1',
      replay: () => true,
      post: (_sid, msg) => posted.push(msg),
    });
    expect(replayed).toBe(true);
    expect(posted).toHaveLength(0);
  });

  it('未发生纠正 ⇒ 不投递、也不留痕（不把「没纠正」记成纠正）', () => {
    const posted: unknown[] = [];
    const audited: unknown[] = [];
    replaySessionThenNotice({
      takeNotice: () => undefined,
      sessionId: 's1',
      replay: () => true,
      post: (_sid, msg) => posted.push(msg),
      audit: (detail) => audited.push(detail),
    });
    expect(posted).toHaveLength(0);
    expect(audited).toHaveLength(0);
  });

  it('面板没回放出去（replay 返 false）⇒ 返回值照传，纠正事实仍要说出来', () => {
    const posted: unknown[] = [];
    const replayed = replaySessionThenNotice({
      takeNotice: () => FACT,
      sessionId: 's1',
      replay: () => false,
      post: (_sid, msg) => posted.push(msg),
    });
    expect(replayed).toBe(false);
    expect(posted).toHaveLength(1);
  });
});

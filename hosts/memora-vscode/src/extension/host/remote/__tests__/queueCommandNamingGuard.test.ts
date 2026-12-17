/**
 * 同名队列命令「接线分叉」守卫（`REMOTE-DUP-CHANNEL-CMD-1` · 方案 B：暂不改名，只钉事实）
 *
 * 背景：`remove_pending_item` / `clear_pending_queue` 这两个字面量同时出现在两套协议里，
 * 但**接的是不同下游**：
 *   - webview（`shared/protocol.ts` 的 webview 消息联合）→ 内核 interject 队列，
 *     落地符号是 `agent.clearPendingInterjections` / `agent.removePendingInterject`（写当前轮）；
 *   - 远程（`remoteCommandPolicy.REMOTE_COMMANDS` / `remoteCommandSurface`）→ 宿主会话级排队队列
 *     （等收场开新轮），落地符号是 `CommandSurfaceDeps.queueEdit` 端口。
 *
 * 通道不同，今天不会串线。危险在于**后来者按名字把某一侧改接到另一侧的下游**——那时同名
 * 就成了真事故。本守卫钉三件事：远程解析出的仍是宿主排队区动作、webview 同名分支仍落内核
 * 插话符号、远程命令段不得出现内核插话方法。任何一侧被合并，用例即红。
 *
 * 本守卫**不**断言注释文字、也不要求改名：改名要连手机 fixture 换代，成本另记台账。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REMOTE_COMMANDS } from '../remoteCommandPolicy.js';
import { parseCommand } from '../remoteCommandParse.js';

/** `src` 根（__dirname = src/extension/host/remote/__tests__，上跳四级） */
const SRC = join(__dirname, '..', '..', '..', '..');
const read = (rel: string): string => readFileSync(join(SRC, rel), 'utf8');

describe('同名队列命令的接线分叉（不测注释，只测事实字段）', () => {
  it('远程 REMOTE_COMMANDS 里确实有这两条（字面量与 webview 侧同名）', () => {
    expect(REMOTE_COMMANDS).toContain('remove_pending_item');
    expect(REMOTE_COMMANDS).toContain('clear_pending_queue');
  });

  it('远程解析把两条映射到宿主排队区的动作（索引原样 / 清空无载荷）', () => {
    expect(parseCommand('remove_pending_item', { index: 2 })).toEqual({
      kind: 'remove_pending_item',
      index: 2,
    });
    expect(parseCommand('clear_pending_queue', {})).toEqual({ kind: 'clear_pending_queue' });
  });

  it('webview 同名分支仍落内核插话符号（改接宿主排队区即红）', () => {
    const panel = read('webview/panels/chatPanel.ts');
    const start = panel.indexOf("msg.type === 'clear_pending_queue'");
    expect(start).toBeGreaterThan(0);
    // 窗口 = 该分支起点到下一个分支（queued_input）之间：只看这一条 if 的落地符号
    const end = panel.indexOf("msg.type === 'queued_input'", start);
    const branch = panel.slice(start, end > start ? end : start + 1200);
    expect(branch).toMatch(/clearPendingInterjections/);
    expect(branch).toMatch(/removePendingInterject/);
    // 反向：该分支不许出现宿主排队区符号（那是另一条通道）
    expect(branch).not.toMatch(/_queueFeature\.onQueuedMessage/);
  });

  it('远程队列编辑落到 queueEdit 端口，且远程命令段不出现内核插话方法', () => {
    const surface = read('extension/host/remote/remoteCommandSurface.ts');
    expect(surface).toMatch(/routeQueueEdit/);
    expect(surface).toMatch(/queueEdit/);
    expect(surface).not.toMatch(/removePendingInterject|clearPendingInterjections/);
  });

  it('webview host-queue 家族仍是独立通道（queued_input 三个 action 都在）', () => {
    const protocol = read('shared/protocol.ts');
    expect(protocol).toContain("type: 'queued_input'; action: 'remove'");
    expect(protocol).toContain("type: 'queued_input'; action: 'supplement'");
    expect(protocol).toContain("type: 'queued_input'; action: 'clear'");
  });
});

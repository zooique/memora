/**
 * 队列命令「通道分叉」守卫（`REMOTE-DUP-CHANNEL-CMD-1`，2026-12-18 已完成换代）
 *
 * 背景：远程与 webview 各有一套队列编辑命令，语义完全不同——
 *   - webview（`shared/protocol.ts`）编辑的是**内核 interject 队列**（插进当前正在跑的这轮），
 *     落地符号 `agent.clearPendingInterjections` / `agent.removePendingInterject`；
 *   - 远程（`remoteCommandPolicy.REMOTE_COMMANDS`）编辑的是**宿主会话级排队区**
 *     （等本轮收场后当新 turn 发出去），落地符号 `CommandSurfaceDeps.queueEdit` 端口。
 *
 * 2026-12-18 之前两侧共用一个名字（`remove_pending_item` / `clear_pending_queue`），靠本守卫钉住
 * 「同名但接不同下游」。该轮换代后远程侧改用 `queued_input` 词根，撞名已消失；守卫随之改为钉
 * **两组命令名不许再合并**：
 *   1. 远程集合里不得出现 webview 侧 interject 命令名（谁把远程接回内核插话队列即红）；
 *   2. 远程解析 / 路由只落宿主排队区端口，命令段不得出现内核插话符号；
 *   3. webview 的同名分支仍落内核插话符号。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RemoteCommand } from '../remoteCommandPolicy.js';
import { REMOTE_COMMANDS } from '../remoteCommandPolicy.js';
import { parseCommand } from '../remoteCommandParse.js';

/** `src` 根（__dirname = src/extension/host/remote/__tests__，上跳四级） */
const SRC = join(__dirname, '..', '..', '..', '..');
const read = (rel: string): string => readFileSync(join(SRC, rel), 'utf8');

/** webview 侧（内核 interject 队列）的命令名，远程集合里一个都不许出现 */
const WEBVIEW_INTERJECT_KINDS = ['remove_pending_item', 'clear_pending_queue'] as const;

describe('队列命令的两条通道各自独立（不测注释，只测事实）', () => {
  it('远程用 queued_input 词根，且不含 webview 的 interject 命令名', () => {
    expect(REMOTE_COMMANDS).toContain('remove_queued_input');
    expect(REMOTE_COMMANDS).toContain('clear_queued_inputs');
    for (const legacy of WEBVIEW_INTERJECT_KINDS) {
      expect(REMOTE_COMMANDS).not.toContain(legacy);
    }
  });

  it('远程解析把两条映射到宿主排队区动作（索引原样 / 清空无载荷）', () => {
    expect(parseCommand('remove_queued_input', { index: 2 })).toEqual({
      kind: 'remove_queued_input',
      index: 2,
    });
    expect(parseCommand('clear_queued_inputs', {})).toEqual({ kind: 'clear_queued_inputs' });
  });

  it('远程不再接受旧名（换代即断，不停留兼容期）', () => {
    for (const legacy of WEBVIEW_INTERJECT_KINDS) {
      // 旧名已不在联合类型里：故意绕过类型系统喂进来，验的正是「运行期也不认」
      const kind = legacy as RemoteCommand;
      expect(parseCommand(kind, { index: 0 })).toBeUndefined();
      expect(parseCommand(kind, {})).toBeUndefined();
    }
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

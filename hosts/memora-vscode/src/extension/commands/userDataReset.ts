/**
 * 「恢复初始状态」处理器（清理 → 自动重载窗口）—— ADR-052 三范围版
 *
 * 三个范围是三个**端点**而非同一动作的粒度调节（谁被删、谁被留各不相同）：
 * - `config`（原有按钮，逻辑与顺序逐字保留）：VS Code 侧用户级存储——SecretStorage 的
 *   API Key / 用户级 settings / 用户级 globalState / globalStorage 的 skills 与 role-packs；
 * - `projectData`（新增）：用户数据目录里**所有项目**的运行时数据——会话 / 轮次 / 记忆库 /
 *   附件 / 输出 / 投影 / 台账，并连带清旧布局目录的同一批条目（否则下次 activate 迁回来）；
 * - `home`（新增）：整个用户数据根（`~/.memora` 或 `$MEMORA_HOME` 目标）连同任何未分类
 *   残留一起删，**并同时跑 `config`**（globalState / SecretStorage / 用户设置 / globalStorage
 *   都不在根里 ⇒ 根删除 ≠ 全清）。
 *
 * 单一路径：命令面板入口与设置面板「安全」tab 按钮共用同一 handler——确认形态、清理顺序、
 * reload 时机只有一处定义，杜绝两条路径漂移（按钮能清、命令漏 reload 之类）。
 *
 * 顺序硬约束（不带伤）：`projectDataReset` 的 `releaseHandles` 必须排在一切 `rm` 之前
 * （`memories.db` 是打开中的 WAL 库，Windows 删打开中文件必 EPERM）；本模块只负责把
 * 宿主注入的释放函数原样传下去，句柄收集（`agentRegistry`）在 `extension.ts` 接线。
 *
 * 失败语义：任一步失败即抛出，错误信息如实带出已完成部分（数据层负责），且**同样重载窗口**
 * （提示先弹出、4 秒后重载）：句柄已被释放、登记表已清空，不重载就留下一个「发消息必报
 * Agent 未初始化」的死面板（真机实测 2026-12-22）。删除不可回滚 ⇒ 失败摘要同时落输出通道。
 * `config` 各步骤幂等、可安全重试。
 */
import * as vscode from 'vscode';
import { resetUserData, type UserDataResetScope } from '../host/userDataReset.js';
import {
  resetMemoraHome,
  resetProjectRuntimeData,
  type ProjectDataResetScope,
} from '../host/projectDataReset.js';
import type { UserDataResetKind } from '../../shared/protocol.js';
import { toNoticeText } from '../host/noticeText.js';
// 模态确认框唯一入口（禁自开 showWarningMessage + modal: true，见 scripts/verify-modal-cancel.mjs 严闸）
import { confirmModal } from '../host/ui/confirmModal.js';

/** 失败提示的可见时长（毫秒）：到点重载窗口，把「句柄已释放」的现场收敛回干净运行时 */
const FAILURE_RELOAD_DELAY_MS = 4000;

/** 处理器返回结构（与 settingsPanel.setResetHandler 的结构化契约同形） */
export interface UserDataResetResult {
  /** 是否成功清理（成功即会触发窗口重载） */
  ok: boolean;
  /** 用户在确认弹窗主动取消（非失败，调用方做中性提示） */
  cancelled?: boolean;
  /** 结果说明（失败原因 / 已取消 / 成功概要） */
  message?: string;
}

/** 单个范围的处理器（无参；范围在创建时绑定，调用点不会传错） */
export type UserDataResetHandler = () => Promise<UserDataResetResult>;

/**
 * 弹出确认框后执行一段清理，成功即重载窗口（三个范围共用的执行骨架）
 *
 * @param message 确认框正文（必须列明删什么、留什么——文案与真实范围不一致即谎报）
 * @param confirmLabel 确认按钮文案
 * @param run 实际清理动作（返回可留痕的概要）
 * @param output 输出通道
 * @param failureNote 失败时的补充说明（如「根已删、配置步骤失败」）
 */
async function confirmAndRun(
  message: string,
  confirmLabel: string,
  run: () => Promise<string>,
  output: vscode.OutputChannel,
  failureNote?: () => string,
): Promise<UserDataResetResult> {
  // 统一走 confirmModal（唯一入口）：取消交给 VS Code 系统级 Cancel，调用点不自拼取消项
  const confirmed = await confirmModal({ message, confirmLabel });
  if (!confirmed) {
    return { ok: false, cancelled: true, message: vscode.l10n.t('Cancelled') };
  }
  try {
    const summary = await run();
    // 明细落输出通道（可追溯），提示语只给概要（不刷屏）
    output.appendLine(`Memora reset complete: ${summary}`);
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
    return { ok: true, message: vscode.l10n.t('Data cleared; reloading the window') };
  } catch (err) {
    const detail = toNoticeText(err);
    const message = failureNote ? `${failureNote()}: ${detail}` : detail;
    output.appendLine(`Memora reset failed: ${message}`);
    const notice = vscode.l10n.t('Reset failed: {0}', message);
    // 失败也重载：`releaseHandles` 已经把内核句柄关掉、登记表清空，面板缓存里还留着指向
    // 已关闭实例的引用——真机实测（2026-12-22）失败后再发消息直接撞「Agent 未初始化 /
    // 请先调用 init()」，用户只能自己关窗。重载是唯一干净的恢复态。
    // 先弹提示、留 4 秒给用户看见，再重载；完整原因已落输出通道（不靠 toast 持久化）。
    void vscode.window.showErrorMessage(notice);
    setTimeout(() => {
      void vscode.commands.executeCommand('workbench.action.reloadWindow');
    }, FAILURE_RELOAD_DELAY_MS);
    return { ok: false, message: notice };
  }
}

/**
 * `config` 范围：清空全部用户级配置与凭据（原有按钮，四通道逻辑零改动）
 *
 * reload 是「回首装态」的组成部分而非可选项：activeRolePack / rolePackTeams /
 * confirmScripts 都是装配期读一次进内存，globalState 清了内存不跟着变 ⇒ 必须重载。
 *
 * @param scope 清理范围（globalState / secrets / 存储目录 / package.json）
 * @param output 输出通道
 * @returns 可直接注入 settingsPanel 与命令注册的 handler
 */
export function createUserDataResetHandler(
  scope: UserDataResetScope,
  output: vscode.OutputChannel,
): UserDataResetHandler {
  return () =>
    confirmAndRun(
      vscode.l10n.t(
        'This clears ALL user-level configuration and credentials of the plugin:\n· user skills and role packs\n· LLM configuration and API keys\n· active role pack, role-pack teams, security toggles and user settings\n\nKept: session records and memories of every project (user data directory projects/<project-key>/), project config (.memora/) and project settings.\nThe window reloads automatically after clearing; in-progress chats are interrupted. This action cannot be undone.',
      ),
      vscode.l10n.t('Clear configuration and credentials'),
      async () => {
        const report = await resetUserData(scope);
        return (
          `user-level config cleared (globalState ${report.globalStateCleared.length} keys / ` +
          `SecretStorage ${report.secretsCleared.length} entries / settings ${report.settingsCleared.length} keys / ` +
          `${report.dirsReset.length} directories)`
        );
      },
      output,
    );
}

/**
 * `projectData` 范围：清掉**所有项目**的会话记录与记忆（含旧布局残留）
 *
 * `releaseHandles` 由调用方通过 `scope.releaseHandles` 注入，必须在任何 rm 之前执行；
 * 未注入即等于赌「没有打开的库」，真机上会稳定失败在 memories.db 上。
 *
 * @param scope 清理上下文（homeDir / releaseHandles）
 * @param output 输出通道
 * @returns handler
 */
export function createProjectDataResetHandler(
  scope: ProjectDataResetScope,
  output: vscode.OutputChannel,
): UserDataResetHandler {
  return () =>
    confirmAndRun(
      vscode.l10n.t(
        "This clears session records and memories of ALL projects:\n· sessions, rounds, memory database, attachments, outputs, work projection and ledger\n· the same entries in the old-layout data directory (otherwise they are migrated back on next start)\n\nKept: configuration and credentials (API keys, user settings, user skills and role packs), each project's meta/lock records, project config (.memora/) and project settings.\nThe window reloads automatically after clearing; in-progress chats are interrupted. This action cannot be undone.",
      ),
      vscode.l10n.t('Clear project sessions and memories'),
      async () => {
        const report = await resetProjectRuntimeData(scope);
        const detail = report.projects
          .map((p) => `${p.key}:${p.removed.length}+legacy ${p.legacyRemoved.length}`)
          .join(', ');
        return (
          `project runtime data cleared (${report.projects.length} project(s), ` +
          `${report.totalRemoved} entries removed) [${detail || 'none'}]`
        );
      },
      output,
    );
}

/**
 * `home` 范围：真全清 —— 删整个用户数据根 + 同时跑 `config`
 *
 * 为什么不是「前两个按钮的编排」：枚举永远会漏（本机实测存在 `~/.memora/.memora`（旧版
 * 无工作区残留）与 `no-workspace/`，任何按类别清单都不含它们），根删除天然覆盖；而根删除
 * 又不覆盖 VS Code 侧存储 ⇒ 两者必须都跑，顺序为「先根（含释放句柄）后配置」。
 *
 * @param options config 与 projectData 两套上下文（后者带 releaseHandles / homeDir）
 * @param output 输出通道
 * @returns handler
 */
export function createHomeDataResetHandler(
  options: { config: UserDataResetScope; projectData: ProjectDataResetScope },
  output: vscode.OutputChannel,
): UserDataResetHandler {
  return () =>
    confirmAndRun(
      vscode.l10n.t(
        'This deletes the ENTIRE user data root (~/.memora): session records and memories of every project, plus any leftovers outside the known layout — and also clears ALL configuration and credentials (API keys, user settings, user skills and role packs).\n\nKept: the project config (.memora/) and project settings of each workspace, plus the device identity key and the extension audit log (neither is user data).\nThe window reloads automatically after clearing; in-progress chats are interrupted. This action cannot be undone.',
      ),
      vscode.l10n.t('Clear everything'),
      async () => {
        const home = await resetMemoraHome(options.projectData);
        const rootLine = home.removed
          ? `user data root deleted (${home.homeDir})`
          : `user data root absent (${home.homeDir})`;
        const cfg = await resetUserData(options.config).catch((err: unknown) => {
          // 根已删、配置步骤失败：如实标注已发生的部分，不假装整体失败或整体成功
          throw new Error(
            `${rootLine}; configuration/credentials step failed AFTER root deletion: ${toNoticeText(err)}`,
          );
        });
        return (
          `${rootLine}; user-level config cleared (globalState ${cfg.globalStateCleared.length} keys / ` +
          `SecretStorage ${cfg.secretsCleared.length} entries / settings ${cfg.settingsCleared.length} keys / ` +
          `${cfg.dirsReset.length} directories)`
        );
      },
      output,
      () => vscode.l10n.t('Reset stopped midway; see the Memora output channel'),
    );
}

/**
 * 三范围统一入口（供 webview 消息按 `scope` 路由，也供命令面板注册）
 *
 * @param options 三个范围所需的上下文
 * @returns 按范围分派的 handler（缺省 = `config`，与单按钮时代行为一致）
 */
export function createScopedUserDataResetHandler(options: {
  config: UserDataResetScope;
  projectData: ProjectDataResetScope;
  output: vscode.OutputChannel;
}): (kind?: UserDataResetKind) => Promise<UserDataResetResult> {
  const handlers: Record<UserDataResetKind, UserDataResetHandler> = {
    config: createUserDataResetHandler(options.config, options.output),
    projectData: createProjectDataResetHandler(options.projectData, options.output),
    home: createHomeDataResetHandler(
      { config: options.config, projectData: options.projectData },
      options.output,
    ),
  };
  return (kind: UserDataResetKind = 'config') => handlers[kind]();
}

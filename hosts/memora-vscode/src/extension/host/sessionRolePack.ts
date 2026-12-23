/**
 * 会话级角色包：读回 + 解析失败告知（**判据单点**）
 *
 * 两个消费面共用同一判据「会话文件里的名字 ↔ 内核实际激活名」：
 *   ① 装配注入：读 `SessionMeta.activeRolePackName` → `AgentOptions.activeRolePack`；
 *   ② 用户告知：装配后若名字解析不到（内核已回落兜底链）→ 产出一条 error 级 notice。
 *
 * 为什么不许各写一份：判据一旦分家，「算不算解析失败」「文案说什么」就会各自漂移，
 * 而这类漂移**没有任何测试会红**（用户看到的是一条看似正常的提示，或干脆没有提示）。
 *
 * 语义（与内核 `SessionMeta.activeRolePackName` 的 JSDoc 同源）：
 *   - 存的是**名字快照**，不是「该包仍可用」的保证；
 *   - 解析是**装配期一次性**的：同名包重装后，已装配的 Agent 不会自动热切回；
 *     需重新装配（重开面板 / 重启宿主）或手动切回——这一条同时写进台账与 CHANGELOG。
 */
import * as vscode from 'vscode';
import type { SessionMeta } from '@zooique/memora';
import type { ExtensionToWebviewMessage } from '../../shared/protocol.js';
// 名字归一化判据单点放在零依赖模块：主控清单工具也要用，不能把本模块的 l10n 拖进它的 node 单测
import { normalizeRolePackName } from './rolePackName.js';
// 助手固定包名真源（宿主席位策略）：只在本模块的「搬运提示」助手里用，判据仍由会话存储给
import { ASSISTANT_ROLE_PACK } from '../../shared/rolePackKind.js';

/** 会话元数据读取的最小面（避免把整个 WorkspaceSessionStore 类型拖进纯判据） */
export interface SessionMetaReader {
  getSessionMeta(sessionId: string): SessionMeta | undefined;
}

/**
 * 构造「助手会话角色包被纠正」的可见提示（纯函数；未发生纠正返回 null）
 *
 * 为什么必须有这一条：助手会话的身份由「它是不是助手会话」决定，用户在里面选的包会被
 * **会话存储的写入点**纠正回助手包（`WorkspaceSessionStore.setSeatRolePackPin` 注入的不变式，
 * 旧实现挂在装配函数上——装配缓存命中就整条跳过）。纠正本身是**有意设计**（助手席位
 * 是协调员身份，工具面固定），但旧实现纠正完**不说话**——用户看到自己刚选的「共鸣小说家」
 * 重开面板后不见了，只会以为选择丢了/被覆盖（真机 2026-12-22 复现，`ASSISTANT-PACK-SILENT-RESET-1`）。
 *
 * 与回落提示的分工：`rolePackFallbackNotice` 说「你选的包**不可用**」，本条说「你选的包
 * **可用，但这个席位不用它**」——两件事的用户可行动作相反（前者该重选包，后者不该再试），
 * 合并成一句会让用户反复切换一个永远不会生效的角色。
 *
 * @param requested 会话记录里用户选的包名（undefined / 与助手包相同 ⇒ 未发生纠正）
 * @param packName 助手席位固定包名（真源 `shared/rolePackKind.ASSISTANT_ROLE_PACK`）
 * @returns info 级 notice；无需告知时返回 null
 */
export function assistantRolePackResetNotice(
  requested: string | undefined,
  packName: string,
): ExtensionToWebviewMessage | null {
  const asked = normalizeRolePackName(requested);
  if (!asked || asked === packName) return null;
  return {
    type: 'notice',
    level: 'info',
    message: vscode.l10n.t(
      'The assistant session always runs role pack "{1}", so your choice "{0}" was changed back. The assistant seat is the coordinator identity and its role pack is fixed.',
      asked,
      packName,
    ),
  };
}

/**
 * 读回某会话记录的角色包名
 *
 * @param store 会话存储（宿主单例）
 * @param sessionId 会话标识（空串 / 会话不存在 → undefined）
 * @returns 名字快照；字段缺失或为空串一律 `undefined`（= 该会话从未主动选过角色）
 */
export function readSessionRolePackName(
  store: SessionMetaReader,
  sessionId: string,
): string | undefined {
  if (!sessionId) return undefined;
  return normalizeRolePackName(store.getSessionMeta(sessionId)?.activeRolePackName);
}

/** 一次「被写点纠正」的事实：原值 + 该说的那句话（同一个判据的两个产出，不许分家） */
export interface SeatRolePackReset {
  /** 用户原本选的包名（纠正后盘上已读不到，故必须当场取走） */
  asked: string;
  /** 要投给该会话视图的 info 级提示 */
  notice: ExtensionToWebviewMessage;
}

/**
 * 就地纠正某会话的角色包，并取出「被纠正掉的原值 + 提示」（取走即清）
 *
 * 为什么与投递分开：**投递时机是消费方的事**（面板要在回放之后投，否则整屏重建会把提示
 * 抹掉），而「纠正 + 取原值」必须紧贴显示动作发生一次。合成一个 `post` 入口会在「取到的
 * 提示该什么时候投」上偷偷替调用方做决定（真机 2026-12-23：先投的提示被回放重建抹掉）。
 *
 * @param store 会话存储（需要 `ensureSeatRolePack` 这一窄口；缺席 = 无席位能力，零打扰）
 * @param sessionId 正在显示的会话
 * @returns 纠正事实；未发生纠正（或该宿主无席位能力 / 原值本就是固定包）返回 undefined
 */
export function takeSeatRolePackResetNotice(
  store: { ensureSeatRolePack?: (sessionId: string) => string | undefined },
  sessionId: string,
): SeatRolePackReset | undefined {
  const asked = store.ensureSeatRolePack?.(sessionId);
  if (asked === undefined) return undefined;
  // 包名真源 = 共享常量（席位策略归宿主）；文案生成器仍按入参工作，不硬编码第二份
  const notice = assistantRolePackResetNotice(asked, ASSISTANT_ROLE_PACK);
  return notice ? { asked, notice } : undefined;
}

/**
 * 构造「原角色包不可用」的可见提示（纯函数；无失败返回 null）
 *
 * @param requested 会话记录里写的包名（undefined = 该会话没选过角色 ⇒ 不是失败，不提示）
 * @param activeName 装配后内核实际激活的包名（null = 连兜底包都缺失）
 * @returns error 级 notice；名字一致 / 无 requested 时返回 null
 */
export function rolePackFallbackNotice(
  requested: string | undefined,
  activeName: string | null | undefined,
): ExtensionToWebviewMessage | null {
  // 没选过角色 ⇒ 兜底包是「默认值」而非「回落」，不算失败（老会话零打扰）
  if (!requested) return null;
  // 按名解析成功 ⇒ 正常路径，零提示
  if (requested === activeName) return null;
  const message = activeName
    ? vscode.l10n.t(
        'The former role pack "{0}" is unavailable; using the default role "{1}" instead.',
        requested,
        activeName,
      )
    : vscode.l10n.t(
        'The former role pack "{0}" is unavailable and the fallback role pack is also missing; no role is available right now.',
        requested,
      );
  return { type: 'notice', level: 'error', message };
}

/**
 * 构造「默认角色包不可用」的可见提示（纯函数；无失败返回 null）
 *
 * 与 {@link rolePackFallbackNotice} 分开的原因：默认包不是用户在**该会话**里选过的角色，
 * 文案不能说「原角色包」；且该路径**不写 meta**，不能让既有回落提示承接。
 *
 * @param requested 用户级默认设置里的包名（空串 = 未设置 ⇒ 不提示）
 * @param activeName 装配后内核实际激活的包名（null = 连兜底包都缺失）
 * @returns error 级 notice；能解析成功时返回 null
 */
export function defaultRolePackFallbackNotice(
  requested: string,
  activeName: string | null | undefined,
): ExtensionToWebviewMessage | null {
  if (!requested || requested === activeName) return null;
  const message = activeName
    ? vscode.l10n.t(
        'Default role pack "{0}" is unavailable; using the fallback role "{1}" instead.',
        requested,
        activeName,
      )
    : vscode.l10n.t(
        'Default role pack "{0}" is unavailable and the fallback role pack is also missing; no role is available right now.',
        requested,
      );
  return { type: 'notice', level: 'error', message };
}

/**
 * 「无法校验」的中性措辞（**不指定原因**，建会话与设置页共用同一句）
 *
 * 编目侧把 `RolePackManager.load()` 的任何异常都降级为「读不到」（保守方向：宁可报无法校验，
 * 也不误判成包不存在去催用户改包名），而异常既可能来自目录 IO，也可能来自某个包 manifest
 * 损坏。**说错原因比不说原因更糟**——用户会照着错误归因去修一个不存在的目录问题。
 * 精确归因需区分内核内部错误类型（内核面改动），故本期只保留中性表述。
 */
export const UNVERIFIED_ROLE_PACK_TEXT = vscode.l10n.t('Unable to verify the role pack list');

/**
 * 构造「默认角色包无法校验」的可见提示（纯函数；仅在编目读不到时使用）
 *
 * 与「默认角色包不可用」必须分开：这两件事的**用户可行动作不同**——
 *   - 不可用 = 包确实不在目录里 ⇒ 用户应重选一个存在的默认包；
 *   - 无法校验 = 列表读不到、存在性无从判断 ⇒ 重选包也不会生效，先别改包名。
 * 合并成一句会让第二种情况被当成第一种，用户照着改包名永远修不好。
 *
 * @param requested 用户级默认设置里的包名
 * @param activeName 装配后内核实际激活的包名（null = 连兜底包都缺失）
 * @returns error 级 notice
 */
export function defaultRolePackUnverifiedNotice(
  requested: string,
  activeName: string | null | undefined,
): ExtensionToWebviewMessage | null {
  if (!requested) return null;
  const message = activeName
    ? vscode.l10n.t(
        'Default role pack "{0}": {1}. Using the fallback role "{2}" instead.',
        requested,
        UNVERIFIED_ROLE_PACK_TEXT,
        activeName,
      )
    : vscode.l10n.t(
        'Default role pack "{0}": {1}. The fallback role pack is also missing, so no role is available.',
        requested,
        UNVERIFIED_ROLE_PACK_TEXT,
      );
  return { type: 'notice', level: 'error', message };
}

/**
 * 一次性取「某会话是否发生了角色包回落」的提示（供面板 bindAgent 直接 post）
 *
 * @param store 会话存储
 * @param sessionId 当前显示会话
 * @param activeName 装配后内核实际激活名
 * @returns 需要下发的 notice；无失败返回 null
 */
export function sessionRolePackFallbackNotice(
  store: SessionMetaReader,
  sessionId: string,
  activeName: string | null | undefined,
): ExtensionToWebviewMessage | null {
  return rolePackFallbackNotice(readSessionRolePackName(store, sessionId), activeName);
}

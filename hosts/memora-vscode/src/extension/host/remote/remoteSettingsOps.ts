/**
 * 远程控制设置页的宿主执行面 —— 「读状态 / 执行动作」两个口
 *
 * 设计源：docs/方案-手机远程控制-20261110.md
 *   - §16.2 G5：审计落 `globalStorage`、只追加（本文件只读尾部，不写）
 *   - §19.3 profile 2（loopback 开发验证）/ profile 3（lan 配对后使用）
 *
 * 为什么单独一层：设置面板是「投递意图 + 渲染状态」的容器，不该 import 桥句柄、
 * 不认识设备表；而状态真源（设备表 / 口令 / 身份 / 审计）全在 `remoteBridgeHost.ts`。
 * 本文件只做**组装与转发**：
 *   - 读状态 = 桥运行时登记 + LAN 句柄（`getRemoteBridgeRuntime` / `getRemoteLanHandle`）
 *     + 审计文件尾部；
 *   - 动作 = 直接调用命令层同一函数（`regenerateLanPairingCode` / `applyDeviceAction`），
 *     **不重写任何档位判据 / 确认框 / 审计写入**——两条入口共用同一执行面。
 *
 * 边界：不缓存状态（每次读都取实时真值）、不碰手机端。用户级偏好（开关 / 内网端口 /
 * 对外地址）经各自窄模块读写同一份 `globalState`，判据不在此复制。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type {
  RemoteActionPayload,
  RemoteAuditTailDto,
  RemoteSettingsStatus,
} from '../../../shared/protocol.js';
import {
  applyDeviceAction,
  getRemoteBridgeLastError,
  getRemoteBridgeRuntime,
  getRemoteLanHandle,
  regenerateLanPairingCode,
  toggleRemoteBridge,
} from './remoteBridgeHost.js';
import { isRemoteDeviceTier } from './remoteDevices.js';
import { pairingLinkOfHandle, pairingMaterialOfHandle } from './remotePairingLink.js';
import {
  DEFAULT_REMOTE_LISTEN_PORT,
  readRemoteEnabled,
  readRemoteListenPort,
  writeRemoteEnabled,
  writeRemoteListenPort,
} from './remoteHostPrefs.js';
import {
  clearPublicAddress,
  formatPublicAddress,
  readPublicAddress,
  writePublicAddress,
  type PublicAddressMemento,
} from './remotePublicAddress.js';

/** 审计文件名（与 `remoteBridgeHost.ts` 的写入侧同名；此处只读） */
const AUDIT_FILE_NAME = 'remote-audit.log';
/** 审计尾部读取窗口（字节）：只读文件末尾一段，避免大文件整读 */
const AUDIT_TAIL_BYTES = 16 * 1024;
/** 审计展示行数（最新在后） */
const AUDIT_TAIL_LINES = 20;

/** 审计读取结果（`error` 存在时 UI 必须明说「读取失败」，不能显示成「没有记录」） */
interface AuditTailResult {
  /** 解析成功的事件行（最新在后） */
  audit: RemoteAuditTailDto[];
  /** 读取失败原因（文件不存在不算失败） */
  error?: string;
}

/**
 * 读取审计文件尾部
 *
 * @param dir `context.globalStorageUri.fsPath`
 */
async function readAuditTail(dir: string): Promise<AuditTailResult> {
  const file = path.join(dir, AUDIT_FILE_NAME);
  try {
    const handle = await fs.promises.open(file, 'r');
    try {
      const stat = await handle.stat();
      const start = Math.max(0, stat.size - AUDIT_TAIL_BYTES);
      const length = stat.size - start;
      if (length <= 0) return { audit: [] };
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      // 短读（文件被截断 / 读取不足）时只解析真实读到的字节，避免把尾部零字节算成坏行
      if (bytesRead <= 0) return { audit: [] };
      const lines = buffer
        .subarray(0, bytesRead)
        .toString('utf8')
        .split('\n')
        .filter((line) => line.trim() !== '');
      // 从文件中间起读时首行可能被截断：丢弃它，避免把半行 JSON 当事件
      const complete = start > 0 ? lines.slice(1) : lines;
      const audit: RemoteAuditTailDto[] = [];
      for (const line of complete.slice(-AUDIT_TAIL_LINES)) {
        try {
          const raw = JSON.parse(line) as Record<string, unknown>;
          if (typeof raw.at !== 'number' || typeof raw.event !== 'string') continue;
          audit.push({
            at: raw.at,
            event: raw.event,
            ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {}),
          });
        } catch {
          // 坏行 / 半行跳过：审计是旁路证据，不让一行坏数据打穿整页
        }
      }
      return { audit };
    } finally {
      await handle.close();
    }
  } catch (err) {
    // 尚无审计文件 = 从未发生过远程事件（正常空态），不是读取失败
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { audit: [] };
    return { audit: [], error: String(err) };
  }
}

/**
 * 组装远程控制页的状态快照
 *
 * @param context 扩展上下文（取 `globalStorageUri` 读审计）
 */
export async function readRemoteSettingsStatus(
  context: vscode.ExtensionContext,
): Promise<RemoteSettingsStatus> {
  const runtime = getRemoteBridgeRuntime();
  const handle = getRemoteLanHandle();
  const { audit, error } = await readAuditTail(context.globalStorageUri.fsPath);
  // 对外地址判据单点：读时再校验一次，旧版本写进来的坏值按「未配置」回落
  const publicAddress = readPublicAddress(context.globalState);
  // 「应处于开启」= 运行中 或 持久化的用户意图；只看运行时会把「开启但监听失败」显示成未开启
  const enabled = runtime !== undefined || readRemoteEnabled(context.globalState);
  // 保存值（未配置回落推荐端口）：输入框回显与运行中实际端口同源
  const configuredListenPort =
    readRemoteListenPort(context.globalState) ?? DEFAULT_REMOTE_LISTEN_PORT;
  // 失败原因只在「想开但没监听上」时有意义：运行中 / 用户已关闭都不显示旧原因
  const lastError = getRemoteBridgeLastError();
  const listenError = runtime === undefined && enabled ? lastError : undefined;
  // 设备表只在 LAN 句柄存在时可读：回环档没有配对概念，空数组 = 如实。
  // 「已配对」与「已连接」分属两个真源：表给配对事实，桥的已认证连接给在线事实。
  const online = new Set(handle?.listConnectedFingerprints() ?? []);
  const devices = handle
    ? handle.devices.list().map((device) => ({ ...device, online: online.has(device.fingerprint) }))
    : [];
  const base: RemoteSettingsStatus = {
    mode: runtime?.mode ?? 'off',
    enabled,
    configuredListenPort,
    ...(listenError ? { listenError } : {}),
    ...(runtime ? { port: runtime.port } : {}),
    // 对外地址是真值，且写入不要求桥启动 ⇒ 回显也不能以「桥在跑」为前提。
    // 放在 base（早退之前）而不是 handle 分支，避免「先配域名再开桥」时保存成功却回显为空。
    ...(publicAddress ? { publicAddress: formatPublicAddress(publicAddress) } : {}),
    devices,
    audit,
    ...(error ? { auditError: error } : {}),
  };
  if (!handle) return base;
  // 封禁态与设备表同源（同一 LAN 句柄内的限流器）；0 不填，页面按「无封禁」渲染
  const pairingBlocked = handle.pairingBlocked();
  // 口令与连接串必须同源：一次读取取得两者，避免「页面上是旧码、串里是新码」的错配。
  // 不可用（过期 / 地址未识别）时缺省，页面据此隐藏，而不是显示一条必然失败的串。
  // 配对串与状态行共用同一份覆盖地址：页面显示的地址就是串里写的地址
  const material = pairingMaterialOfHandle(handle, undefined, publicAddress);
  return {
    ...base,
    address: handle.address,
    pcShortFp: handle.identity.shortFp,
    ...(pairingBlocked.count > 0 ? { pairingBlocked } : {}),
    ...(material
      ? {
          pairingCode: material.challenge.code,
          pairingExpiresAt: material.challenge.expiresAt,
          pairingLink: material.link,
        }
      : {}),
  };
}

/**
 * 执行远程控制页的动作
 *
 * 动作执行面全部复用命令层同一函数（高风险动作的模态确认与审计在 `applyDeviceAction`
 * 内部完成），本函数只做「桥未启动 / 设备已消失」两类前置判定的如实回报。
 *
 * 对外地址写入不要求桥已启动：用户可先配好 DDNS 域名再开桥。
 * 写坏值不落盘、不回推假值——`message` 说明原因，finally 的回推复位输入框。
 *
 * @param payload webview 上报的动作载荷
 * @param memento 用户级存储（设置对外地址时必传；缺注入即如实失败）
 * @returns `ok=false` 时 `message` 是可直接上屏的本地化提示
 */
export async function applyRemoteSettingsAction(
  payload: RemoteActionPayload,
  memento?: PublicAddressMemento,
): Promise<{ ok: boolean; message?: string }> {
  if (payload.action === 'refresh') return { ok: true };
  // 启停：webview 只给意图。方向由宿主事实裁决（运行中 → 关；未运行 → 开），
  // 用户意图落用户级存储，重启窗口后按它恢复（REMOTE-RECONNECT-1 修法 b）。
  if (payload.action === 'toggle') {
    if (!memento) {
      return { ok: false, message: vscode.l10n.t('Remote control settings are unavailable.') };
    }
    if (getRemoteBridgeRuntime() !== undefined) {
      // 先落用户意图再停：意图必须与用户点击一致，即使停止本身极少失败
      await writeRemoteEnabled(memento, false);
      return toggleRemoteBridge();
    }
    // 未运行但已持久开启 = 上一次监听失败（如端口占用）：本次点击是「关掉意图」，
    // 不在这里自动重试——反复弹错比让用户先改端口更烦人。
    if (readRemoteEnabled(memento)) {
      await writeRemoteEnabled(memento, false);
      return { ok: true };
    }
    // 未运行且未开启 = 用户想开：先落意图再启动（启动失败时意图保留，状态页如实显示原因）
    await writeRemoteEnabled(memento, true);
    return toggleRemoteBridge();
  }
  if (payload.action === 'set_listen_port') {
    if (!memento) {
      return { ok: false, message: vscode.l10n.t('Remote control settings are unavailable.') };
    }
    const port = await writeRemoteListenPort(memento, payload.port);
    if (port === undefined) {
      return {
        ok: false,
        message: vscode.l10n.t(
          'Invalid port. Use an integer between 1024 and 65535 (for example 47831).',
        ),
      };
    }
    // 运行中改端口：立即「停 → 起」生效，禁止「下次启动才生效」造出双真源
    if (getRemoteBridgeRuntime()?.mode !== 'lan') {
      return {
        ok: true,
        message: vscode.l10n.t(
          'Port saved. It takes effect the next time remote control is enabled.',
        ),
      };
    }
    await toggleRemoteBridge(); // 运行中 → 停（清运行时登记）
    const started = await toggleRemoteBridge(); // 已停 → 按新端口起
    if (!started.ok) return started;
    return {
      ok: true,
      message: vscode.l10n.t(
        'Bridge restarted on port {0}. Generate a new pairing code if the phone does not reconnect.',
        String(port),
      ),
    };
  }
  if (payload.action === 'set_public_address') {
    if (!memento) {
      return { ok: false, message: vscode.l10n.t('Public address storage is unavailable.') };
    }
    // 留空 = 清除（兑现 UI 文案「留空则使用自动识别的局域网地址」），
    // 不是「无效值」：仅 null/非字符串/含非法字符才走下面的拒绝分支。
    if (typeof payload.address === 'string' && payload.address.trim() === '') {
      await clearPublicAddress(memento);
      return {
        ok: true,
        message: vscode.l10n.t(
          'Public address cleared. Pairing links will use the detected LAN address again.',
        ),
      };
    }
    const saved = await writePublicAddress(memento, payload.address);
    if (!saved) {
      return {
        ok: false,
        message: vscode.l10n.t(
          'Invalid public address. Use a domain name or IPv4 address, optionally with a port (for example home.example.com:5890).',
        ),
      };
    }
    return {
      ok: true,
      message: vscode.l10n.t(
        'Public address saved. Generate a new pairing code and pair the phone again for the change to take effect.',
      ),
    };
  }
  const handle = getRemoteLanHandle();
  if (!handle) {
    return {
      ok: false,
      message: vscode.l10n.t(
        'The remote bridge is not running. Use the Remote control switch to start it, or set MEMORA_REMOTE_BRIDGE=lan and reload the window.',
      ),
    };
  }
  if (payload.action === 'regenerate') {
    await regenerateLanPairingCode(handle);
    return { ok: true };
  }
  if (payload.action === 'copy_pairing') {
    // 复制口与状态推送口共用同一份覆盖地址，杜绝「页面显示域名、复制出去还是 LAN IP」
    const publicAddress = memento ? readPublicAddress(memento) : undefined;
    const link = pairingLinkOfHandle(handle, undefined, publicAddress);
    if (!link) return { ok: false, message: vscode.l10n.t('No active pairing link yet.') };
    // 只写剪贴板：不回显到通知 / 日志（连接串含一次性口令）
    await vscode.env.clipboard.writeText(link);
    return { ok: true, message: vscode.l10n.t('Pairing link copied.') };
  }
  // 边界校验：webview 消息属不可信输入，档位不合法就不许落到设备表
  //（`setTier` 是类型信任的写入面，没有第二道运行时校验）
  if (payload.action === 'set_tier' && !isRemoteDeviceTier(payload.tier)) {
    return { ok: false, message: vscode.l10n.t('Unknown permission level.') };
  }
  // 设备可能在页面停留期间被撤销：以设备表实时读取为准，不拿页面快照操作
  const device = handle.devices.get(payload.fingerprint);
  if (!device) {
    return { ok: false, message: vscode.l10n.t('That device is no longer paired.') };
  }
  const selection =
    payload.action === 'set_tier'
      ? ({ kind: 'set_tier', fingerprint: payload.fingerprint, tier: payload.tier } as const)
      : ({ kind: 'revoke', fingerprint: payload.fingerprint } as const);
  await applyDeviceAction(handle, device, selection);
  return { ok: true };
}

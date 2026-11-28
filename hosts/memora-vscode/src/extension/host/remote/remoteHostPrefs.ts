/**
 * 远程控制的用户级监听偏好（是否开启 + 内网监听端口）—— 唯一真源
 *
 * 设计源：docs/方案-手机远程控制-20261110.md（§19.3 profile 3）+ 台账 `REMOTE-RECONNECT-1`
 *
 * 为什么单独一层：`remotePublicAddress.ts` 管的是「配对串的对外地址」（手机拨哪个地址），
 * 本文件管的是「PC 这边怎么监听」（开不开、绑哪个内网端口）——作用域 / 读者 / 使用时机都不同，
 * 所以不塞进同一个文件；但两者共用**同一份 `globalState`**、**同一条 `remote_settings` 推送**，
 * 不存在第二套状态通道（写口虽有两个键，但各只有一个规范化函数，不复制判据）。
 *
 * 判据纪律：
 *   - 键名带 `.v1`：结构变更换键，旧结构不会被误读；
 *   - `enabled` 严格布尔：`"true"` / `1` 一律按未开启（fail-closed，与项目规则 `resident` 同口径）；
 *   - 端口只接受 1024–65535 的整数：0（系统随机）会让已配对手机的档案地址失效，
 *     越界 / 非数字 / 小数一律拒绝（写坏值不落盘）；
 *   - 本模块不 import vscode；Memento 以窄接口注入（与 `remotePublicAddress.ts` 同款）。
 */

/** `globalState` 窄接口（不 import vscode；`context.globalState` 结构兼容） */
export interface RemotePrefsMemento {
  /** 读原值（未写过 = undefined） */
  get<T>(key: string): T | undefined;
  /** 覆盖写（传 undefined 删除） */
  update(key: string, value: unknown): Thenable<void>;
}

/** 「用户是否开启过远程控制」的键（只由设置页开关动作写入） */
export const REMOTE_ENABLED_KEY = 'memora.remote.enabled.v1';

/** 内网监听端口的键（只由设置页端口保存动作写入） */
export const REMOTE_LISTEN_PORT_KEY = 'memora.remote.listenPort.v1';

/**
 * LAN 档推荐监听端口（用户没配置时用它兜底）
 *
 * 为什么必须固定：手机配对档案只存 `host:port`，端口每次启动随机 = 档案必然失效
 * （台账 `REMOTE-RECONNECT-1` 根因①）。47831 取自既有方案里的推荐端口，不占用常见服务端口。
 */
export const DEFAULT_REMOTE_LISTEN_PORT = 47831;

/** 合法端口下界：1024 以下需要管理员权限，不作为用户可配范围 */
const MIN_LISTEN_PORT = 1024;
/** 合法端口上界：TCP 端口上限 */
const MAX_LISTEN_PORT = 65535;

/**
 * 规范化用户填写的监听端口
 *
 * @param raw 用户输入或存储原值（不可信：可能是字符串 / 数字 / 其他类型）
 * @returns 合法端口；0 / 越界 / 小数 / 非数字一律 undefined（调用方据此拒绝写入）
 */
export function normalizeListenPort(raw: unknown): number | undefined {
  // 只接受数字与「非空纯数字文本」：布尔 / 对象 / 空串都按无效处理
  let value: number;
  if (typeof raw === 'number') {
    value = raw;
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    value = Number(raw.trim());
  } else {
    return undefined;
  }
  // 必须是整数且在可配区间内；`Number.isInteger` 同时挡住 NaN / Infinity / 小数
  if (!Number.isInteger(value) || value < MIN_LISTEN_PORT || value > MAX_LISTEN_PORT) {
    return undefined;
  }
  return value;
}

/**
 * 读「用户是否开启过远程控制」
 *
 * 严格布尔：只有存储里**确实写入 `true`** 才算开启，其余一律未开启（fail-closed）。
 *
 * @param memento 用户级存储
 */
export function readRemoteEnabled(memento: RemotePrefsMemento): boolean {
  return memento.get<unknown>(REMOTE_ENABLED_KEY) === true;
}

/**
 * 写「用户是否开启过远程控制」
 *
 * 只有设置页开关动作调用本函数；环境变量启动**不得回写**（否则环境预设会伪装成用户意图）。
 *
 * @param memento 用户级存储
 * @param enabled 目标状态
 */
export async function writeRemoteEnabled(
  memento: RemotePrefsMemento,
  enabled: boolean,
): Promise<void> {
  await memento.update(REMOTE_ENABLED_KEY, enabled);
}

/**
 * 读已保存的内网监听端口
 *
 * @param memento 用户级存储
 * @returns 合法端口；未配置 / 坏值 = undefined（调用方用默认端口兜底）
 */
export function readRemoteListenPort(memento: RemotePrefsMemento): number | undefined {
  return normalizeListenPort(memento.get<unknown>(REMOTE_LISTEN_PORT_KEY));
}

/**
 * 校验并写入内网监听端口
 *
 * @param memento 用户级存储
 * @param raw     用户输入（不可信）
 * @returns 写入后的端口；非法输入不写盘、返回 undefined
 */
export async function writeRemoteListenPort(
  memento: RemotePrefsMemento,
  raw: unknown,
): Promise<number | undefined> {
  const port = normalizeListenPort(raw);
  if (port === undefined) return undefined;
  await memento.update(REMOTE_LISTEN_PORT_KEY, port);
  return port;
}

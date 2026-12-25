/**
 * 默认抓取器的目标地址策略（WEB-FETCH-SSRF-1）
 *
 * 威胁：web_fetch 的 URL 来自模型/页面（不可信输入），默认抓取器此前只做协议白名单，
 * 可被诱导访问本机/内网/链路本地/保留地址（SSRF），重定向也可把请求带进内网。
 * 口径：只允许访问公网单播地址；IP 字面量直接判定，域名先解析全部地址、任一落入
 * 屏蔽段即拒（fail-closed）。重定向逐跳复核由调用的 FetchWebFetchProvider 负责。
 *
 * 已知边界：`fetch` 内部会再次解析域名，v8 与出站之间仍有极小 DNS rebinding 窗口；
 * 本策略把「直连内网 / 解析到内网 / 重定向进内网」三类主路径封死，不声称可抗恶意 DNS
 * 在两次解析之间换答案（要彻底封死需替换传输层，超出本刀范围，台账如实登记）。
 */
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/** 抓取目标被地址策略拒绝（safeFetch 据此给出不同于「网络故障」的文案） */
export class FetchTargetRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FetchTargetRejectedError';
  }
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

/** 可注入的域名解析器（单测用假实现；生产走 node:dns/promises） */
export type FetchAddressLookup = (hostname: string) => Promise<ReadonlyArray<ResolvedAddress>>;

const defaultLookup: FetchAddressLookup = async (hostname) =>
  lookup(hostname, { all: true, verbatim: true });

/**
 * 屏蔽地址段唯一真源（IANA Special-Purpose Address Registry 的不可路由/特殊用途段）。
 * 只列「不该被模型从公网抓取」的段；公网单播放行，不误伤正常站点。
 */
const BLOCKED_ADDRESSES = (() => {
  const list = new BlockList();
  const ipv4: ReadonlyArray<readonly [string, number]> = [
    ['0.0.0.0', 8], // This network
    ['10.0.0.0', 8], // Private-Use
    ['100.64.0.0', 10], // Shared Address Space (CGNAT)
    ['127.0.0.0', 8], // Loopback
    ['169.254.0.0', 16], // Link Local（含云元数据 169.254.169.254）
    ['172.16.0.0', 12], // Private-Use
    ['192.0.0.0', 24], // IETF Protocol Assignments
    ['192.0.2.0', 24], // Documentation TEST-NET-1
    ['192.88.99.0', 24], // 6to4 Relay Anycast（已废弃）
    ['192.168.0.0', 16], // Private-Use
    ['198.18.0.0', 15], // Benchmarking
    ['198.51.100.0', 24], // Documentation TEST-NET-2
    ['203.0.113.0', 24], // Documentation TEST-NET-3
    ['224.0.0.0', 4], // Multicast
    ['240.0.0.0', 4], // Reserved（含 255.255.255.255 广播）
  ];
  const ipv6: ReadonlyArray<readonly [string, number]> = [
    ['::', 128], // Unspecified
    ['::1', 128], // Loopback
    // 注意：不要整段屏蔽 ::ffff:0:0/96 —— Node BlockList 对 IPv4 地址会按 mapped 形式同时匹配
    // IPv6 规则，加这条会把所有公网 IPv4 一起拦掉；IPv4-mapped 内网地址由上面的 IPv4 规则命中
    // （实测 `::ffff:127.0.0.1` 命中 127.0.0.0/8，`::ffff:8.8.8.8` 放行）。
    ['64:ff9b::', 96], // NAT64 Well-Known Prefix（可映射到任意 IPv4）
    ['64:ff9b:1::', 48], // NAT64 Local-Use Prefix
    ['100::', 64], // Discard-Only
    ['2001:2::', 48], // Benchmarking
    ['2001:10::', 28], // ORCHID
    ['2001:20::', 28], // ORCHIDv2
    ['2001:db8::', 32], // Documentation
    ['2002::', 16], // 6to4（内嵌 IPv4，可绕到内网）
    ['fc00::', 7], // Unique Local
    ['fe80::', 10], // Link Local
    ['ff00::', 8], // Multicast
  ];
  for (const [network, prefix] of ipv4) list.addSubnet(network, prefix, 'ipv4');
  for (const [network, prefix] of ipv6) list.addSubnet(network, prefix, 'ipv6');
  return list;
})();

/** 地址是否落在屏蔽段（非法地址 fail-closed 视为屏蔽） */
export function isBlockedFetchAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 0) return true;
  return BLOCKED_ADDRESSES.check(address, version === 4 ? 'ipv4' : 'ipv6');
}

/**
 * 校验单个待抓取 URL 是否允许访问；返回规范化后的 URL。
 * 拒绝原因统一为 FetchTargetRejectedError，文案不带 URL 查询串/凭据（防回显敏感信息）。
 */
export async function assertFetchTargetAllowed(
  rawUrl: string,
  resolveAddresses: FetchAddressLookup = defaultLookup,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new FetchTargetRejectedError(`URL 格式不合法：${rawUrl.slice(0, 120)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new FetchTargetRejectedError('仅支持 http/https 协议');
  }
  if (parsed.username || parsed.password) {
    throw new FetchTargetRejectedError('URL 不允许携带用户名或口令');
  }
  // WHATWG URL 已把 IPv6 规范化为 hostname 带方括号的形态；去掉方括号再做地址判定
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw new FetchTargetRejectedError('URL 缺少主机名');
  if (host.includes('%')) {
    throw new FetchTargetRejectedError(`主机名不允许携带区域标识：${host}`);
  }
  const version = isIP(host);
  if (version !== 0) {
    if (isBlockedFetchAddress(host)) {
      throw new FetchTargetRejectedError(`目标地址不允许抓取（本机 / 内网 / 保留地址）：${host}`);
    }
    return parsed;
  }
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new FetchTargetRejectedError(`目标域名不允许抓取（指向本机）：${host}`);
  }
  let addresses: ReadonlyArray<ResolvedAddress>;
  try {
    addresses = await resolveAddresses(host);
  } catch {
    throw new FetchTargetRejectedError(`无法解析目标域名：${host}`);
  }
  if (!addresses || addresses.length === 0) {
    throw new FetchTargetRejectedError(`无法解析目标域名：${host}`);
  }
  for (const record of addresses) {
    if (isBlockedFetchAddress(record.address)) {
      throw new FetchTargetRejectedError(
        `目标域名不允许抓取（${host} 解析到本机 / 内网 / 保留地址）：${record.address}`,
      );
    }
  }
  return parsed;
}

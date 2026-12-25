/**
 * 默认抓取器地址策略单元测试（WEB-FETCH-SSRF-1）
 *
 * 覆盖：
 *   - 屏蔽地址段（IPv4 回环/私网/链路本地/CGNAT/保留；IPv6 回环/ULA/链路本地/mapped）
 *   - IP 字面量的各种写法（十进制整数、缩写）经 URL 归一后仍被拦
 *   - 域名解析：任一解析结果落入屏蔽段即拒；全公网才放行；解析失败拒绝
 *   - 非 http/https、带凭据 URL、localhost 一律拒绝
 *   - 公网 IP 字面量放行（不依赖真实 DNS/网络）
 */
import { describe, expect, it } from 'vitest';
import {
  assertFetchTargetAllowed,
  FetchTargetRejectedError,
  isBlockedFetchAddress,
  type ResolvedAddress,
} from '@/web-fetch/fetchAddressPolicy.js';

const publicLookup = async (): Promise<ResolvedAddress[]> => [
  { address: '93.184.216.34', family: 4 },
];

describe('isBlockedFetchAddress：屏蔽地址段', () => {
  it.each([
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '192.0.2.1',
    '198.18.0.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '100::1',
    '2001:db8::1',
    '64:ff9b::a00:1',
  ])('应屏蔽 %s', (address) => {
    expect(isBlockedFetchAddress(address)).toBe(true);
  });

  it.each(['93.184.216.34', '8.8.8.8', '1.1.1.1', '2001:4860:4860::8888', '2606:4700:4700::1111'])(
    '应放行公网单播 %s',
    (address) => {
      expect(isBlockedFetchAddress(address)).toBe(false);
    },
  );

  it('非法地址 fail-closed 视为屏蔽', () => {
    expect(isBlockedFetchAddress('not-an-ip')).toBe(true);
  });
});

describe('assertFetchTargetAllowed：URL 策略', () => {
  it('公网 IP 字面量直接放行（不走 DNS）', async () => {
    const calls: string[] = [];
    const parsed = await assertFetchTargetAllowed('https://93.184.216.34/page', async (host) => {
      calls.push(host);
      return publicLookup();
    });
    expect(parsed.href).toBe('https://93.184.216.34/page');
    expect(calls).toEqual([]);
  });

  it.each([
    'http://127.0.0.1/secret',
    'http://127.0.0.1:8080/',
    'http://localhost:3000/',
    'http://foo.localhost/',
    'http://10.1.2.3/',
    'http://172.16.0.5/',
    'http://192.168.0.1/',
    'http://169.254.169.254/latest/meta-data',
    'http://100.64.0.1/',
    'http://[::1]:8080/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://2130706433/',
    'http://127.1/',
  ])('应拒绝内网/本机/保留地址写法 %s', async (url) => {
    await expect(assertFetchTargetAllowed(url, publicLookup)).rejects.toBeInstanceOf(
      FetchTargetRejectedError,
    );
  });

  it.each(['file:///etc/passwd', 'ftp://93.184.216.34/file', 'gopher://127.0.0.1/'])(
    '应拒绝非 http/https 协议 %s',
    async (url) => {
      await expect(assertFetchTargetAllowed(url, publicLookup)).rejects.toThrow(/http\/https/);
    },
  );

  it('带用户名/口令的 URL 应拒绝（防凭据外带与主机混淆）', async () => {
    await expect(
      assertFetchTargetAllowed('http://user:pass@93.184.216.34/', publicLookup),
    ).rejects.toThrow(/用户名或口令/);
  });

  it('域名解析到公网地址应放行', async () => {
    const parsed = await assertFetchTargetAllowed('https://example.com/a?q=1', async (host) => {
      expect(host).toBe('example.com');
      return publicLookup();
    });
    expect(parsed.href).toBe('https://example.com/a?q=1');
  });

  it.each([
    ['解析到回环', [{ address: '127.0.0.1', family: 4 }]],
    ['解析到内网', [{ address: '192.168.1.20', family: 4 }]],
    [
      '公私募混合解析（任一命中即拒）',
      [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.8', family: 4 },
      ],
    ],
    ['解析到 IPv6 回环', [{ address: '::1', family: 6 }]],
  ])('域名%s 应拒绝', async (_label, records) => {
    await expect(
      assertFetchTargetAllowed('https://evil.example/', async () => records),
    ).rejects.toThrow(/目标域名不允许抓取/);
  });

  it('域名解析失败应拒绝（不静默放行）', async () => {
    await expect(
      assertFetchTargetAllowed('https://nx.example/', async () => {
        throw new Error('ENOTFOUND');
      }),
    ).rejects.toThrow(/无法解析目标域名/);
  });

  it('域名解析返回空列表应拒绝', async () => {
    await expect(
      assertFetchTargetAllowed('https://empty.example/', async () => []),
    ).rejects.toThrow(/无法解析目标域名/);
  });
});

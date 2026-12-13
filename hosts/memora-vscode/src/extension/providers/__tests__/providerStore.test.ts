/**
 * ProviderStore — contextWindow 校验 + 旧全局 maxContextTokens 迁移 + 密钥读写通道收口
 *
 * 不引入真实 VS Code 运行时：用 vi.mock 提供内存版 workspace.getConfiguration + SecretStorage。
 * 覆盖 per-LLM contextWindow 护栏、迁移逻辑、secrets 写面（SEC-WRITE-1）、读面
 * （SEC-READ-1）与「在册无 key」第三态（SEC-READ-2）收口，以及运行面触达面
 * 收口（getActive/getBackground 只读目标条一个 key，不再经 list() 读全部）。
 */
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

/** 内存版 configuration 存储（hoisted 以便在 vi.mock 工厂内引用） */
const h = vi.hoisted(() => {
  const store: Record<string, unknown> = {};
  /** 下一次写指定 key 时抛错（模拟只读 / 受管设置落盘失败；用后即删 = 一次性注入） */
  const failUpdateKeys = new Set<string>();
  const config = {
    store,
    failUpdateKeys,
    get: (key: string, def?: unknown) => (key in store ? store[key] : def),
    update: async (key: string, val: unknown) => {
      if (failUpdateKeys.has(key)) {
        failUpdateKeys.delete(key);
        throw new Error('设置文件只读');
      }
      store[key] = val;
    },
    inspect: (key: string) => ({ globalValue: key in store ? store[key] : undefined }),
  };
  return { config, store };
});

/** 内存版 SecretStorage（apiKey 存储，与 contextWindow 校验无关但构造需要） */
const secretsStore: Record<string, string> = {};
const secrets = {
  get: vi.fn(async (k: string) => secretsStore[k] ?? null),
  store: vi.fn(async (k: string, v: string) => {
    secretsStore[k] = v;
  }),
  delete: vi.fn(async (k: string) => {
    delete secretsStore[k];
  }),
};

vi.mock('vscode', () => ({
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  workspace: { getConfiguration: () => h.config },
  // 宿主文案已本地化：`{0}` 插值照做，断言用英文源键比对
  l10n: {
    t: (message: string, ...args: (string | number)[]) =>
      message.replace(/\{(\d+)\}/g, (m, i) => String(args[Number(i)] ?? m)),
  },
}));

import { ProviderStore } from '../providerStore.js';

describe('ProviderStore.contextWindow 护栏 + 迁移', () => {
  let store: ProviderStore;
  beforeEach(() => {
    h.store['providers'] = [];
    delete h.store['maxContextTokens'];
    for (const k of Object.keys(secretsStore)) delete secretsStore[k];
    store = new ProviderStore(secrets as unknown as import('vscode').SecretStorage);
  });

  it('save：含合法 contextWindow → ok 且持久化保留该字段', async () => {
    const res = await store.save(
      {
        name: 'deepseek',
        displayName: 'DeepSeek',
        model: 'deepseek-chat',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-x',
        contextWindow: 128000,
      },
      false,
    );
    expect(res.ok).toBe(true);
    const saved = (h.store['providers'] as Array<Record<string, unknown>>)[0];
    expect(saved.contextWindow).toBe(128000);
    // apiKey 不落 configuration（仅 SecretStorage）
    expect(saved.apiKey).toBeUndefined();
  });

  it('save：contextWindow 缺省（undefined）→ 仍允许保存（回落内核默认窗口）', async () => {
    const res = await store.save(
      {
        name: 'deepseek',
        displayName: 'DeepSeek',
        model: 'deepseek-chat',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-x',
      },
      false,
    );
    expect(res.ok).toBe(true);
    const saved = (h.store['providers'] as Array<Record<string, unknown>>)[0];
    expect(saved.contextWindow).toBeUndefined();
  });

  it.each([0, 999, 1.5, 10_000_001, -1])(
    'save：非法 contextWindow=%p → 拒绝并给 message',
    async (bad) => {
      const res = await store.save(
        {
          name: 'deepseek',
          displayName: 'DeepSeek',
          model: 'deepseek-chat',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-x',
          contextWindow: bad as number,
        },
        false,
      );
      expect(res.ok).toBe(false);
      expect(res.message).toBeTruthy();
    },
  );

  // ─── maxTokens 输出上限护栏（T1 / EMPTY-RESP-1，宿主独立 sanity 1–65536，非与内核对齐） ───

  it('save：合法 maxTokens（65536）→ ok 且持久化保留该字段', async () => {
    const res = await store.save(
      {
        name: 'mimo',
        displayName: 'MiMo',
        model: 'mimo-v2.6-pro',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-x',
        maxTokens: 65536,
      },
      false,
    );
    expect(res.ok).toBe(true);
    const saved = (h.store['providers'] as Array<Record<string, unknown>>)[0];
    expect(saved.maxTokens).toBe(65536);
  });

  it('save：maxTokens 缺省（undefined）→ 仍允许保存（不传 max_tokens，回服务端默认）', async () => {
    const res = await store.save(
      {
        name: 'deepseek',
        displayName: 'DeepSeek',
        model: 'deepseek-chat',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-x',
      },
      false,
    );
    expect(res.ok).toBe(true);
    const saved = (h.store['providers'] as Array<Record<string, unknown>>)[0];
    expect(saved.maxTokens).toBeUndefined();
  });

  it.each([0, -1, 1.5, 65_537, 100_000])(
    'save：非法 maxTokens=%p → 拒绝并给 message（宿主显式拒收，防 UI 值 ≠ 生效值）',
    async (bad) => {
      const res = await store.save(
        {
          name: 'mimo',
          displayName: 'MiMo',
          model: 'mimo-v2.6-pro',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-x',
          maxTokens: bad as number,
        },
        false,
      );
      expect(res.ok).toBe(false);
      expect(res.message).toBeTruthy();
    },
  );

  it('migrateMaxContextTokens：旧全局值并入首个 provider 的 contextWindow 并清除旧键', async () => {
    h.store['providers'] = [
      {
        name: 'deepseek',
        displayName: 'DeepSeek',
        model: 'deepseek-chat',
        baseUrl: 'https://api.example.com/v1',
      },
      { name: 'local', displayName: '本地', model: 'local', baseUrl: 'http://localhost:11434/v1' },
    ];
    h.store['maxContextTokens'] = 64000;

    await store.migrateMaxContextTokens();

    const saved = h.store['providers'] as Array<Record<string, unknown>>;
    expect(saved[0].contextWindow).toBe(64000);
    // 第二个 provider 不受影响（首个未配置者才被填充）
    expect(saved[1].contextWindow).toBeUndefined();
    // 旧全局键已清除（无双真理源残留）
    expect(h.store['maxContextTokens']).toBeUndefined();
  });

  it('migrateMaxContextTokens：无 Provider 时保留旧值，等待之后新增 Provider', async () => {
    h.store['providers'] = [];
    h.store['maxContextTokens'] = 64000;

    await store.migrateMaxContextTokens();

    expect(h.store['maxContextTokens']).toBe(64000);
  });

  it('migrateMaxContextTokens：无旧全局值 → 无动作', async () => {
    h.store['providers'] = [
      {
        name: 'deepseek',
        displayName: 'DeepSeek',
        model: 'deepseek-chat',
        baseUrl: 'https://api.example.com/v1',
      },
    ];
    await store.migrateMaxContextTokens();
    expect(
      (h.store['providers'] as Array<Record<string, unknown>>)[0].contextWindow,
    ).toBeUndefined();
  });
});

describe('ProviderStore · save/remove 语义', () => {
  let store: ProviderStore;
  beforeEach(() => {
    h.store['providers'] = [];
    delete h.store['maxContextTokens'];
    delete h.store['activeProvider'];
    delete h.store['backgroundProvider'];
    h.config.failUpdateKeys.clear();
    for (const k of Object.keys(secretsStore)) delete secretsStore[k];
    store = new ProviderStore(secrets as unknown as import('vscode').SecretStorage);
  });

  it('save isEditing 且 apiKey 留空 → 保留原 apiKey（不覆盖既有 secret）', async () => {
    // 编辑模式 apiKey 留空 = 保留原值契约（providerStore.save 注释）
    secretsStore['memora.provider.deepseek.apiKey'] = 'orig-key';
    const res = await store.save(
      {
        name: 'deepseek',
        displayName: 'DeepSeek',
        model: 'deepseek-chat',
        baseUrl: 'https://api.example.com/v1',
        apiKey: '',
      },
      true,
    );
    expect(res.ok).toBe(true);
    // secret 不被覆盖 —— 用户编辑时留空不应清掉原 key
    expect(secretsStore['memora.provider.deepseek.apiKey']).toBe('orig-key');
  });

  it('remove 删除的若是后台 Provider → 同步清空后台引用（防悬空指向不存在的 name）', async () => {
    h.store['providers'] = [{ name: 'bg', displayName: 'BG', model: 'm', baseUrl: 'http://x/v1' }];
    h.store['backgroundProvider'] = 'bg';
    const res = await store.remove('bg');
    expect(res.ok).toBe(true);
    expect(h.store['providers']).toHaveLength(0);
    // ProviderStore.remove 的防悬空清理：后台引用随删除一并清空
    expect(h.store['backgroundProvider']).toBeUndefined();
  });

  it('remove 删除的是当前激活项 → 删除成功并同步清空激活态（不再拒绝，解除「删不掉唯一配置」死锁）', async () => {
    h.store['providers'] = [
      { name: 'act', displayName: 'Act', model: 'm', baseUrl: 'http://x/v1' },
    ];
    h.store['activeProvider'] = 'act';
    secretsStore['memora.provider.act.apiKey'] = 'sk-act';
    const res = await store.remove('act');
    expect(res.ok).toBe(true);
    // 配置不悬空：唯一一条已删，active 不再指向不存在的 name
    expect(h.store['providers']).toHaveLength(0);
    expect(h.store['activeProvider']).toBeUndefined();
    expect(store.getActiveName()).toBeUndefined();
    // 密钥一并清理
    expect(secretsStore['memora.provider.act.apiKey']).toBeUndefined();
  });

  it('remove 删除非当前项 → 激活态保持不动（不误清别人的当前项）', async () => {
    h.store['providers'] = [
      { name: 'act', displayName: 'Act', model: 'm', baseUrl: 'http://x/v1' },
      { name: 'other', displayName: 'Other', model: 'm', baseUrl: 'http://x/v1' },
    ];
    h.store['activeProvider'] = 'act';
    const res = await store.remove('other');
    expect(res.ok).toBe(true);
    expect(h.store['providers']).toHaveLength(1);
    expect(h.store['activeProvider']).toBe('act');
  });

  it('remove 当前项但激活态清理写失败 → ok:false 且如实报告半完成态（配置与密钥已删、active 悬空）', async () => {
    h.store['providers'] = [
      { name: 'act', displayName: 'Act', model: 'm', baseUrl: 'http://x/v1' },
    ];
    h.store['activeProvider'] = 'act';
    secretsStore['memora.provider.act.apiKey'] = 'sk-act';
    // 只让 activeProvider 的写入失败：providers 删除与 secret 清理都正常走完
    h.config.failUpdateKeys.add('activeProvider');

    const res = await store.remove('act');

    // 不谎报 ok：删除已生效但激活态没清掉，回执必须点出悬空后果与出路
    expect(res.ok).toBe(false);
    expect(res.message).toContain('The provider was removed');
    expect(res.message).toContain('active provider now points to a missing entry');
    // 磁盘事实与回执一致：配置与密钥确已删，active 仍指向不存在的 name（半完成态）
    expect(h.store['providers']).toHaveLength(0);
    expect(secretsStore['memora.provider.act.apiKey']).toBeUndefined();
    expect(h.store['activeProvider']).toBe('act');
  });
});

/**
 * 密钥写入通道收口（2026-10-24 SEC-WRITE-1）
 *
 * 此前 save/remove 的 secrets 写入是裸调：钥匙串不可用时 reject 穿膜，半完成态
 * （配置落盘/密钥没落盘）无结构化回执。现经 secretsAccess 单通道后，回执必须：
 *   - 如实说明半完成事实（不谎报 ok:true，也不伪装全失败）；
 *   - 不自动回滚已落盘的配置（回滚自身也可能失败，用户字段是资产）；
 *   - 文案点出后果与出路（同名重添沿用旧密钥的安全面）。
 */
describe('ProviderStore 密钥写入通道（secretsAccess 收口）', () => {
  const VALID = {
    name: 'deepseek',
    displayName: 'DeepSeek',
    model: 'deepseek-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-real',
  };

  let store: ProviderStore;
  beforeEach(() => {
    h.store['providers'] = [];
    delete h.store['activeProvider'];
    delete h.store['backgroundProvider'];
    for (const k of Object.keys(secretsStore)) delete secretsStore[k];
    store = new ProviderStore(secrets as unknown as import('vscode').SecretStorage);
  });

  it('save：secrets.store 拒绝 → ok:false 且文案如实说明「配置已保存、密钥未保存」，配置不谎报', async () => {
    secrets.store.mockRejectedValueOnce(new Error('Credential Manager 不可用'));

    const res = await store.save({ ...VALID }, false);

    expect(res.ok).toBe(false);
    // 半完成态回执：先说配置已保存（事实），再说 API Key 失败（原因），最后给出路
    expect(res.message).toContain('The provider configuration was saved');
    expect(res.message).toContain('API Key failed: Credential Manager 不可用');
    expect(res.message).toContain('temporarily unusable');
    // 磁盘事实与回执一致：配置确已落盘（服务商会出现在列表）、密钥确未存上
    expect(h.store['providers']).toHaveLength(1);
    expect(secretsStore['memora.provider.deepseek.apiKey']).toBeUndefined();
  });

  it('save：secrets.store 永不 settle → 超时 ok:false（不永久挂起，文案指向钥匙串）', async () => {
    vi.useFakeTimers();
    try {
      secrets.store.mockImplementationOnce(() => new Promise<void>(() => {}));
      const pending = store.save({ ...VALID }, false);
      await vi.advanceTimersByTimeAsync(5000);
      const res = await pending;
      expect(res.ok).toBe(false);
      expect(res.message).toContain('The provider configuration was saved');
      expect(res.message).toContain('timed out');
      expect(res.message).toContain('system keychain');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('remove：secrets.delete 拒绝 → ok:false 且文案点出孤儿密钥后果，配置确已删、密钥仍在', async () => {
    // 先正常落一个 Provider（含密钥），再让 delete 失败
    await store.save({ ...VALID }, false);
    expect(secretsStore['memora.provider.deepseek.apiKey']).toBe('sk-real');
    secrets.delete.mockRejectedValueOnce(new Error('凭证被占用'));

    const res = await store.remove('deepseek');

    expect(res.ok).toBe(false);
    // 半完成态回执：配置已删是事实 + 孤儿密钥的安全后果（同名重添沿用旧 key）+ 出路
    expect(res.message).toContain('removed from the configuration');
    expect(res.message).toContain('API Key cleanup failed: 凭证被占用');
    expect(res.message).toContain('re-adding a provider with the same name may reuse it');
    // 磁盘事实与回执一致：配置确已删、密钥确成孤儿
    expect(h.store['providers']).toHaveLength(0);
    expect(secretsStore['memora.provider.deepseek.apiKey']).toBe('sk-real');
  });

  it('remove：secrets.delete 永不 settle → 超时 ok:false（不永久挂起）', async () => {
    await store.save({ ...VALID }, false);
    vi.useFakeTimers();
    try {
      secrets.delete.mockImplementationOnce(() => new Promise<void>(() => {}));
      const pending = store.remove('deepseek');
      await vi.advanceTimersByTimeAsync(5000);
      const res = await pending;
      expect(res.ok).toBe(false);
      expect(res.message).toContain('removed from the configuration');
      expect(res.message).toContain('timed out');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * 密钥读取通道收口（2026-10-24 SEC-READ-1）
 *
 * 此前 list/listMasked 的 get 是裸调（Promise.all 一 reject 全 throw）：
 *   - H1 展示面：loadConfig 零兜底 ⇒ cfg_loaded 永不抵达 ⇒ 配置面板静默空列表
 *     （用户以为没配过服务商 = 谎报）；
 *   - H2 回执面：cfg_save 成功后的 reload 抛错被同一 catch 转成「保存失败」
 *     （回执与磁盘事实相反 = 谎报）；
 *   - H3 运行面：getActive 被非激活 Provider 的坏 key 拖垮（跨 Provider 污染），
 *     且抛的是裸错（无可读语义）。
 * 现经 secretsAccess 单通道后：读失败逐条留痕（keyError），运行路径只认目标条。
 */
describe('ProviderStore 密钥读取通道（secretsAccess 收口）', () => {
  const P_A = { name: 'alpha', displayName: 'Alpha', model: 'm', baseUrl: 'http://a/v1' };
  const P_B = { name: 'beta', displayName: 'Beta', model: 'm', baseUrl: 'http://b/v1' };

  let store: ProviderStore;
  beforeEach(() => {
    h.store['providers'] = [];
    delete h.store['activeProvider'];
    delete h.store['backgroundProvider'];
    for (const k of Object.keys(secretsStore)) delete secretsStore[k];
    secrets.get.mockReset();
    secrets.get.mockImplementation(async (k: string) => secretsStore[k] ?? null);
    store = new ProviderStore(secrets as unknown as import('vscode').SecretStorage);
  });

  it('listMasked：某条 get 拒绝 → 该条 keyError 留痕、其余正常脱敏、绝不 throw（H1）', async () => {
    h.store['providers'] = [P_A, P_B];
    secretsStore['memora.provider.alpha.apiKey'] = 'sk-alpha-1234';
    secretsStore['memora.provider.beta.apiKey'] = 'sk-beta-1234';
    // 列表顺序即读取顺序：第一条失败、第二条正常
    secrets.get.mockImplementationOnce(() =>
      Promise.reject(new Error('Credential Manager 不可用')),
    );
    secrets.get.mockImplementationOnce(async (k: string) => secretsStore[k] ?? null);

    const list = await store.listMasked();

    // 列表完整（两条都在）——面板必须打得开，禁静默空列表
    expect(list).toHaveLength(2);
    // 失败条：留痕 + 不伪装脱敏值（ maskedKey 缺席 = 状态未知，不是「没有 key」）
    expect(list[0].keyError).toContain(
      'API Key for "alpha" read failed: Credential Manager 不可用',
    );
    expect(list[0].maskedKey).toBeUndefined();
    // 正常条：脱敏串照常生成，不受邻居失败影响
    expect(list[1].maskedKey).toBe('sk-••••1234');
    expect(list[1].keyError).toBeUndefined();
  });

  it('listMasked：全部 get 拒绝（钥匙串整体不可用）→ 每条留痕，列表仍完整', async () => {
    h.store['providers'] = [P_A, P_B];
    secrets.get.mockRejectedValue(new Error('凭证服务未运行'));

    const list = await store.listMasked();

    expect(list).toHaveLength(2);
    expect(list[0].keyError).toContain('凭证服务未运行');
    expect(list[1].keyError).toContain('凭证服务未运行');
    // 两条都没有脱敏值（状态未知），也没有真实 key 泄漏
    expect(list.every((p) => p.maskedKey === undefined && p.apiKey === '')).toBe(true);
  });

  it('listMasked：get 成功但从未存过 → maskedKey 空串、无 keyError（正常空态 ≠ 失败）', async () => {
    h.store['providers'] = [P_A];
    // 不往 secretsStore 放 key：get 返回 null（从未存过）

    const list = await store.listMasked();

    expect(list[0].maskedKey).toBe('');
    expect(list[0].keyError).toBeUndefined();
  });

  it('getActive：激活条 get 拒绝 → 抛语义标签错误，不返回空 key 的 config（H3）', async () => {
    h.store['providers'] = [P_A];
    h.store['activeProvider'] = 'alpha';
    secrets.get.mockRejectedValueOnce(new Error('Credential Manager 不可用'));

    // 抛而不是返回空 key：空 key 会让请求带无效密钥打服务端，报一个无关的 401
    await expect(store.getActive()).rejects.toThrow(
      'API Key for "alpha" read failed: Credential Manager 不可用',
    );
  });

  it('getActive：非激活条 get 拒绝 → 激活条完好可用（跨 Provider 污染修复，H3）', async () => {
    h.store['providers'] = [P_A, P_B];
    h.store['activeProvider'] = 'alpha';
    secretsStore['memora.provider.alpha.apiKey'] = 'sk-alpha-real';
    // 按 key 分流替身（非顺序队列）：beta 坏不影响 alpha——
    // 直读目标条后本路径只触达 alpha 一次，坏 beta 压根不会被读
    secrets.get.mockImplementation(async (k: string) => {
      if (k === 'memora.provider.beta.apiKey') {
        return Promise.reject(new Error('凭证被占用'));
      }
      return secretsStore[k] ?? null;
    });

    const active = await store.getActive();

    // 此前任一坏 key 都会让整个 list throw ⇒ 活跃 key 完好也用不了；现在只认激活条
    expect(active?.apiKey).toBe('sk-alpha-real');
    expect(active?.keyError).toBeUndefined();
    // 触达面钉子：只读激活条一个 key，非激活条的坏 key 不会被触碰
    expect(secrets.get).toHaveBeenCalledTimes(1);
    expect(secrets.get).toHaveBeenCalledWith('memora.provider.alpha.apiKey');
  });

  it('getBackground：后台条 get 拒绝 → 抛语义标签错误（不静默回落前台）', async () => {
    h.store['providers'] = [P_A, P_B];
    h.store['backgroundProvider'] = 'beta';
    secretsStore['memora.provider.alpha.apiKey'] = 'sk-alpha-real';
    // 按 key 分流替身：仅 beta 读失败（意图 = 后台条本身坏，与 alpha 无关）
    secrets.get.mockImplementation(async (k: string) => {
      if (k === 'memora.provider.beta.apiKey') {
        return Promise.reject(new Error('凭证被占用'));
      }
      return secretsStore[k] ?? null;
    });

    await expect(store.getBackground()).rejects.toThrow(
      'API Key for "beta" read failed: 凭证被占用',
    );
    // 触达面钉子：只读后台条，前台 alpha 的 key 不被触碰
    expect(secrets.get).toHaveBeenCalledTimes(1);
    expect(secrets.get).toHaveBeenCalledWith('memora.provider.beta.apiKey');
  });

  it('getBackground：后台 key 正常 → 返回含真实 key 的完整 config', async () => {
    h.store['providers'] = [P_A, P_B];
    h.store['backgroundProvider'] = 'beta';
    secretsStore['memora.provider.beta.apiKey'] = 'sk-beta-real';

    const bg = await store.getBackground();

    expect(bg?.name).toBe('beta');
    expect(bg?.apiKey).toBe('sk-beta-real');
  });

  it('getActive：无激活 Provider → undefined（不读任何 key）', async () => {
    h.store['providers'] = [P_A];
    secrets.get.mockRejectedValue(new Error('钥匙串整体坏'));

    // 没有激活条时压根不读 key——与「激活条读失败」是两条路径
    expect(await store.getActive()).toBeUndefined();
    expect(secrets.get).not.toHaveBeenCalled();
  });

  it('getActive：激活名悬空（配置里没有该条）→ undefined，零触达钥匙串', async () => {
    h.store['providers'] = [P_A];
    h.store['activeProvider'] = 'ghost'; // 配置在册里没有的 name（如 userDataReset 中间态残留）
    secrets.get.mockRejectedValue(new Error('钥匙串整体坏'));

    // 与「无激活」同为早退路径：find 不到目标条即返回，不在钥匙串里白读一遍
    // （此前走 list() 会把全部 key 读一遍才得出 undefined——触达面纯浪费）
    expect(await store.getActive()).toBeUndefined();
    expect(secrets.get).not.toHaveBeenCalled();
  });

  it('getActive：激活条 get 成功但从未存过 → 抛「未存储」语义错误，不返回空 key config（SEC-READ-2 第三态）', async () => {
    h.store['providers'] = [P_A];
    h.store['activeProvider'] = 'alpha';
    // 不往 secretsStore 放 key：get 返回 null（读成功 + 空值 ≠ 读失败，list 不留 keyError）

    // 空 key config 打到服务端 = 与真实原因无关的 401 ⇒ 运行面必须拒绝。
    // 触发来路：save 半完成态残留 / userDataReset 中间态 / 设置同步不含密钥 / 凭证被清理
    await expect(store.getActive()).rejects.toThrow(
      'API Key "alpha" is not stored: the save may not have succeeded, the system credential may have been cleared, or settings sync may not include secrets; edit this provider in the configuration panel to fill in the API Key',
    );
  });

  it('getBackground：后台条 get 成功但从未存过 → 抛「未存储」语义错误（与 getActive 同构）', async () => {
    h.store['providers'] = [P_A, P_B];
    h.store['backgroundProvider'] = 'beta';
    secretsStore['memora.provider.alpha.apiKey'] = 'sk-alpha-real';
    // beta 不存 key：前台完好、后台空 ⇒ 后台单独抛，不静默回落前台

    await expect(store.getBackground()).rejects.toThrow(
      'API Key "beta" is not stored: the save may not have succeeded, the system credential may have been cleared, or settings sync may not include secrets; edit this provider in the configuration panel to fill in the API Key',
    );
  });

  it('getActive：读失败优先于「未存储」（keyError 先报，状态未知比没有 key 更严重）', async () => {
    h.store['providers'] = [P_A];
    h.store['activeProvider'] = 'alpha';
    // 同一条 get 同时满足「失败」与「空」两个候选解释时，先报读失败——
    // 顺序钉子：防未来的重构把两个检查调换后静默改变用户看到的文案
    secrets.get.mockRejectedValueOnce(new Error('Credential Manager 不可用'));

    await expect(store.getActive()).rejects.toThrow(
      'API Key for "alpha" read failed: Credential Manager 不可用',
    );
  });
});

// ══════════════════════════════════════════════════════════════
// 读侧 contextWindow 归一（手改 settings.json 可写入 0 / 负数 / 非整数）
// ══════════════════════════════════════════════════════════════

describe('ProviderStore · 读侧 contextWindow 归一', () => {
  let store: ProviderStore;

  /** 构造一条内存 Provider（contextWindow 收 unknown：模拟 settings.json 里的外部数据） */
  const providerWith = (contextWindow: unknown) => ({
    name: 'alpha',
    displayName: 'Alpha',
    provider: 'deepseek',
    model: 'deepseek-chat',
    baseUrl: 'https://api.example.com/v1',
    contextWindow,
  });

  beforeEach(() => {
    h.store['providers'] = [];
    h.store['activeProvider'] = 'alpha';
    for (const k of Object.keys(secretsStore)) delete secretsStore[k];
    secretsStore['memora.provider.alpha.apiKey'] = 'sk-alpha';
    store = new ProviderStore(secrets as unknown as import('vscode').SecretStorage);
  });

  it.each([0, -1, 1023, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null])(
    'list：非法 contextWindow=%p → 读出 undefined（按未配置处理）',
    async (bad) => {
      h.store['providers'] = [providerWith(bad)];
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const list = await store.list();
      expect(list[0]!.contextWindow).toBeUndefined();
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    },
  );

  it('list：合法边界 1024 与正常值 128000 原样保留', async () => {
    h.store['providers'] = [providerWith(1024), { ...providerWith(128_000), name: 'beta' }];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const list = await store.list();
    expect(list[0]!.contextWindow).toBe(1024);
    expect(list[1]!.contextWindow).toBe(128_000);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('getActive：走同一归一（0 → undefined，不把零窗口送给内核）', async () => {
    h.store['providers'] = [providerWith(0)];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const active = await store.getActive();
    expect(active?.contextWindow).toBeUndefined();
    warn.mockRestore();
  });

  it('listMasked：展示面同样拿到归一后的值', async () => {
    h.store['providers'] = [providerWith(-5)];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const list = await store.listMasked();
    expect(list[0]!.contextWindow).toBeUndefined();
    warn.mockRestore();
  });

  it('非法值告警带 provider 名与原始值，同一坏值只记一次', async () => {
    h.store['providers'] = [providerWith(0)];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await store.list();
    await store.list();
    expect(warn).toHaveBeenCalledWith(
      'Memora Provider "alpha" 的 contextWindow 非法（收到 0），已按未配置处理，将使用内核默认窗口',
    );
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

// ══════════════════════════════════════════════════════════════
// 写入面只改目标条：别条的非法 contextWindow 必须原样留在磁盘
// ══════════════════════════════════════════════════════════════

describe('ProviderStore · 写入面不清洗别条', () => {
  let store: ProviderStore;

  /** 磁盘上的 Provider 原始表（保留非法 contextWindow，模拟手改 settings.json） */
  const rawProviders = () => h.store['providers'] as Array<Record<string, unknown>>;

  beforeEach(() => {
    h.store['providers'] = [];
    delete h.store['maxContextTokens'];
    for (const k of Object.keys(secretsStore)) delete secretsStore[k];
    secretsStore['memora.provider.a.apiKey'] = 'sk-a';
    store = new ProviderStore(secrets as unknown as import('vscode').SecretStorage);
  });

  it('保存 A 后，B 的非法 contextWindow 仍在磁盘上（读面仍归一到 undefined）', async () => {
    h.store['providers'] = [
      { name: 'b', displayName: 'B', model: 'm', baseUrl: 'http://b/v1', contextWindow: 0 },
    ];
    h.store['activeProvider'] = '';
    const res = await store.save(
      { name: 'a', displayName: 'A', model: 'm', baseUrl: 'http://a/v1', apiKey: 'sk-a' },
      false,
    );
    expect(res.ok).toBe(true);
    // 磁盘原值：B 的 0 没被写侧清洗掉
    expect(rawProviders().find((p) => p.name === 'b')!.contextWindow).toBe(0);
    // 读面：仍按未配置处理
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const list = await store.list();
    expect(list.find((p) => p.name === 'b')!.contextWindow).toBeUndefined();
    warn.mockRestore();
  });

  it('删除 A 后，B 的非法 contextWindow 仍在磁盘上', async () => {
    h.store['providers'] = [
      { name: 'a', displayName: 'A', model: 'm', baseUrl: 'http://a/v1' },
      { name: 'b', displayName: 'B', model: 'm', baseUrl: 'http://b/v1', contextWindow: -5 },
    ];
    h.store['activeProvider'] = 'b';
    const res = await store.remove('a');
    expect(res.ok).toBe(true);
    expect(rawProviders()).toHaveLength(1);
    expect(rawProviders()[0]!.contextWindow).toBe(-5);
  });

  it('迁移 maxContextTokens 时跳过原始 0（不当成「未配置」灌旧值）', async () => {
    h.store['providers'] = [
      { name: 'b', displayName: 'B', model: 'm', baseUrl: 'http://b/v1', contextWindow: 0 },
    ];
    h.store['maxContextTokens'] = 64000;
    await store.migrateMaxContextTokens();
    expect(rawProviders()[0]!.contextWindow).toBe(0);
  });
});

/**
 * 挂载对账的真装配接线测试（MCP-MOUNT-COVERAGE-1 补口）
 *
 * 判据（走真实 `assembleAgent`，不打桩对账函数）：
 *   ① 装配期 6.3：`readMounts` 给出的显式 skill 记录在 init 后立即收窄技能可见面；
 *   ② 7.1：运行期激活角色包变更 → `onRolePackActivated` 订阅重读 `readMounts` 并重算；
 *   ③ 切到无显式 skill 记录的角色 ⇒ 复位默认全挂（不残留上一角色的收窄清单）。
 */
// @vitest-environment node
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Agent, MountRecord } from '@zooique/memora';
import { assembleAgent } from '../assemble.js';
import { createHostMemoryStorage } from '../memoryStorage.js';
import { makeTempDir } from '../../../__tests__/helpers/tmpDir.js';

// 装配链间接 import vscode 模块，本测试不触真实 VS Code API
vi.mock('vscode', () => ({
  workspace: {
    workspaceFolders: undefined,
    getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }),
  },
  l10n: {
    t: (message: string, ...args: unknown[]) =>
      message.replace(/\{(\d+)\}/g, (m, index) => String(args[Number(index)] ?? m)),
  },
}));

/** 播种最小角色包目录（真实 init 扫描所必需） */
function seedConfigDir(projectPath: string): string {
  const configDir = join(projectPath, 'config');
  for (const name of ['甲', '乙']) {
    const packDir = join(configDir, 'role-packs', name);
    mkdirSync(packDir, { recursive: true });
    writeFileSync(
      join(packDir, 'manifest.json'),
      JSON.stringify({ name, displayName: name, strategy: {} }),
      'utf-8',
    );
    writeFileSync(join(packDir, 'persona.md'), '你是测试用角色包。', 'utf-8');
    writeFileSync(join(packDir, 'rules.md'), '规则。', 'utf-8');
  }
  mkdirSync(join(configDir, 'skills'), { recursive: true });
  return configDir;
}

/** 播种用户级技能（文件夹形态：`<dir>/<name>/SKILL.md`） */
function seedUserSkill(userSkillsDir: string, name: string): void {
  const dir = join(userSkillsDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: 测试技能 ${name}\n---\n# ${name}\n内容\n`,
    'utf-8',
  );
}

describe('assembleAgent 挂载接线（COVERAGE-1 · 6.3 / 7.1）', () => {
  it('装配期按 readMounts 收窄；角色激活变更后重读挂载表；无记录角色复位全挂', async () => {
    const projectPath = makeTempDir('memora-mount-wiring-');
    const configDir = seedConfigDir(projectPath);
    const userSkillsDir = join(projectPath, 'user-skills');
    seedUserSkill(userSkillsDir, 'skill-a');
    seedUserSkill(userSkillsDir, 'skill-b');

    const storage = createHostMemoryStorage(projectPath);
    let mounts: readonly MountRecord[] = [{ rolePack: '甲', kind: 'skill', ref: 'skill-a' }];
    let agent: Agent | undefined;
    try {
      agent = await assembleAgent({
        projectPath,
        configDir,
        userSkillsDir,
        activeRolePack: '甲',
        storage,
        archiveMode: 'manual',
        autoStartGc: false,
        readMounts: () => mounts,
        env: {
          MEMORA_BASE_URL: 'http://127.0.0.1:1/v1',
          MEMORA_MODEL: 'mount-wiring-probe',
          MEMORA_API_KEY: 'mount-wiring-probe',
        } as NodeJS.ProcessEnv,
      });

      const availableNames = (): string[] =>
        (agent!.skills?.listAvailable() ?? []).map((skill) => skill.name).sort();
      const rawSkillVisible = (name: string): boolean => Boolean(agent!.skills?.get(name));

      // ① 装配期 6.3：只看见显式挂载的 skill-a
      expect(agent.rolePacks?.activeName).toBe('甲');
      expect(availableNames()).toEqual(['skill-a']);
      expect(rawSkillVisible('skill-a')).toBe(true);
      expect(rawSkillVisible('skill-b')).toBe(false);

      // ② 7.1：切到乙，重读 readMounts 得到 skill-b 显式清单
      mounts = [
        { rolePack: '甲', kind: 'skill', ref: 'skill-a' },
        { rolePack: '乙', kind: 'skill', ref: 'skill-b' },
      ];
      expect(agent.rolePacks?.activate('乙')).toBe(true);
      expect(availableNames()).toEqual(['skill-b']);
      expect(rawSkillVisible('skill-a')).toBe(false);

      // ③ 切到无显式 skill 记录的角色 ⇒ 传 null 复位默认全挂
      mounts = [{ rolePack: '乙', kind: 'skill', ref: 'skill-b' }];
      expect(agent.rolePacks?.activate('甲')).toBe(true);
      expect(availableNames()).toEqual(['skill-a', 'skill-b']);
    } finally {
      await agent?.close().catch(() => {});
      storage.close?.();
    }
  }, 60_000);
});

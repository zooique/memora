import { describe, it, expect } from 'vitest';
import {
  NO_SKILL_MOUNT_REF,
  findDanglingMounts,
  resolveMounts,
  type MountRecord,
} from '@/role-pack/mounts.js';

describe('resolveMounts（S1a/S1b）', () => {
  it('按角色分桶：只取该角色的 server / 技能引用，保持顺序去重', () => {
    const mounts: MountRecord[] = [
      { rolePack: 'a', kind: 'server', ref: 'fs' },
      { rolePack: 'b', kind: 'server', ref: 'git' },
      { rolePack: 'a', kind: 'skill', ref: 's1' },
      { rolePack: 'a', kind: 'server', ref: 'fs' },
      { rolePack: 'a', kind: 'skill', ref: 's2' },
    ];
    expect(resolveMounts('a', mounts)).toEqual({
      servers: ['fs'],
      skills: ['s1', 's2'],
      skillMountExplicit: true,
    });
    // 无任何 skill 记录 ⇒ 挂载维度未启用（默认全挂）
    expect(resolveMounts('b', mounts)).toEqual({
      servers: ['git'],
      skills: [],
      skillMountExplicit: false,
    });
  });

  it('空集哨兵不进入 skills（其作用只在「有没有显式 skill 记录」判据上）', () => {
    const mounts: MountRecord[] = [{ rolePack: 'a', kind: 'skill', ref: NO_SKILL_MOUNT_REF }];
    expect(resolveMounts('a', mounts)).toEqual({
      servers: [],
      skills: [],
      skillMountExplicit: true,
    });
  });

  it('只有 server 记录不算显式 skill 挂载（skillMountExplicit=false）', () => {
    const mounts: MountRecord[] = [{ rolePack: 'a', kind: 'server', ref: 'fs' }];
    expect(resolveMounts('a', mounts).skillMountExplicit).toBe(false);
  });
});

describe('findDanglingMounts（悬空挂载唯一判据）', () => {
  const pool = { roles: ['a'], servers: ['fs'], skills: ['s1'] };

  it('角色已删优先判 missingRole；server / 技能不在池判 missingServer / missingSkill', () => {
    const mounts: MountRecord[] = [
      { rolePack: 'gone', kind: 'server', ref: 'fs' },
      { rolePack: 'a', kind: 'server', ref: 'gone-server' },
      { rolePack: 'a', kind: 'skill', ref: 'gone-skill' },
      { rolePack: 'a', kind: 'server', ref: 'fs' },
      { rolePack: 'a', kind: 'skill', ref: 's1' },
    ];
    expect(findDanglingMounts(mounts, pool)).toEqual([
      { rolePack: 'gone', kind: 'server', ref: 'fs', reason: 'missingRole' },
      { rolePack: 'a', kind: 'server', ref: 'gone-server', reason: 'missingServer' },
      { rolePack: 'a', kind: 'skill', ref: 'gone-skill', reason: 'missingSkill' },
    ]);
  });

  it('空集哨兵永不悬空', () => {
    const mounts: MountRecord[] = [{ rolePack: 'a', kind: 'skill', ref: NO_SKILL_MOUNT_REF }];
    expect(findDanglingMounts(mounts, pool)).toEqual([]);
  });

  it('skills 缺省（池成员不可知）⇒ 不判技能类悬空（宁可漏报，不误删合法记录）', () => {
    const mounts: MountRecord[] = [
      { rolePack: 'a', kind: 'skill', ref: 'whatever' },
      { rolePack: 'a', kind: 'server', ref: 'gone-server' },
    ];
    expect(findDanglingMounts(mounts, { roles: ['a'], servers: ['fs'] })).toEqual([
      { rolePack: 'a', kind: 'server', ref: 'gone-server', reason: 'missingServer' },
    ]);
  });
});

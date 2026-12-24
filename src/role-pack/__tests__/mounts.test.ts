import { describe, it, expect } from 'vitest';
import { NO_SKILL_MOUNT_REF, resolveMounts, type MountRecord } from '@/role-pack/mounts.js';

describe('resolveMounts（S1a/S1b）', () => {
  it('按角色分桶：只取该角色的 server / 技能引用，保持顺序去重', () => {
    const mounts: MountRecord[] = [
      { rolePack: 'a', kind: 'server', ref: 'fs' },
      { rolePack: 'b', kind: 'server', ref: 'git' },
      { rolePack: 'a', kind: 'skill', ref: 's1' },
      { rolePack: 'a', kind: 'server', ref: 'fs' },
      { rolePack: 'a', kind: 'skill', ref: 's2' },
    ];
    expect(resolveMounts('a', mounts)).toEqual({ servers: ['fs'], skills: ['s1', 's2'] });
    expect(resolveMounts('b', mounts)).toEqual({ servers: ['git'], skills: [] });
  });

  it('空集哨兵不进入 skills（其作用只在「有没有显式 skill 记录」判据上）', () => {
    const mounts: MountRecord[] = [{ rolePack: 'a', kind: 'skill', ref: NO_SKILL_MOUNT_REF }];
    expect(resolveMounts('a', mounts)).toEqual({ servers: [], skills: [] });
  });
});

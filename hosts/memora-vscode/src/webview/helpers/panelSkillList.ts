/**
 * 设置页技能数据源（有 Agent / 冷启动两态，单一判定入口）
 *
 * 为什么要外置：settingsPanel 贴 `max-lines` 上限，而「有 Agent 走会话同源聚合 + 磁盘健康校验」
 * 与「冷启动无 Agent 走草稿页同一份聚合」本就是同一件事的两种来源。留在面板里会让
 * 列表 / 正文 / 禁用开关三处各判一次「有没有 Agent」，三份判据迟早分叉。
 *
 * 判据全部复用既有实现，不另写扫描：
 *   - 有 Agent：`listVisibleSkills` + `validateFile` 健康校验（与会话页同口径）；
 *   - 冷启动：`buildDraftSkillList`（与对话草稿页同一份三源聚合）。
 */
import type { Agent } from '@zooique/memora';
import type { SkillDto } from '../../shared/protocol.js';
import type { RolePackLoader } from '../../extension/host/rolePackCatalog.js';
import {
  findUnmatchedDisabled,
  listVisibleSkills,
  resolveSkill,
} from '../../extension/host/skillAggregation.js';
import { buildColdSkillSources } from './draftConfigSurface.js';

/** 技能数据源注入项（面板按「此刻有没有 Agent」填 agent 字段，其余来源固定） */
export interface PanelSkillSource {
  /** 已装配 Agent；undefined = 冷启动（草稿页 / 装配失败），走无 Agent 聚合 */
  agent?: Agent;
  /** 系统内置配置目录（技能在 `<configDir>/skills/`） */
  configDir?: string;
  /** 用户级技能目录 */
  userSkillsDir: string;
  /** 项目级技能目录（未信任工作区时为空） */
  projectSkillsDir?: string;
  /** 冷启动「当前角色包」：草稿选择 ?? 用户默认 ?? 内核兜底包（调用方解析） */
  rolePackName: string;
  /** 冷启动角色包加载器（与角色页同一扫描器；缺省 ⇒ 只能给空清单，不伪装成功） */
  loadRolePackManager?: RolePackLoader;
}

/**
 * 取设置页技能清单（含健康校验 / 禁用标注 / 用户级池成员真源）
 *
 * @param src 数据源（见 {@link PanelSkillSource}）
 * @returns 技能 DTO、禁用集里找不到的名单，以及**用户级池成员清单**（`poolSkillNames` 缺省 =
 *   池成员此刻不可知，悬空判定据此跳过技能类，防误删）；来源不可用时返回空清单
 */
export async function loadPanelSkills(src: PanelSkillSource): Promise<{
  skills: SkillDto[];
  unmatchedDisabled?: string[];
  poolSkillNames?: string[];
}> {
  if (src.agent && src.configDir) {
    const skills = listVisibleSkills({
      agent: src.agent,
      configDir: src.configDir,
      userSkillsDir: src.userSkillsDir,
      projectSkillsDir: src.projectSkillsDir,
    });
    // 写→验→用：对带 filePath 的技能（builtin/user）逐项健康校验叠加 health/issues；
    // 角色包技能无绝对路径，本轮不校验（按可用处理）。error 技能 UI 标「未生效」且内核 buildSkillList 已过滤不注入 LLM。
    const sm = src.agent.skills;
    const validated: SkillDto[] = await Promise.all(
      skills.map(async (s) => {
        if (!s.filePath || !sm) return { ...s };
        try {
          const v = await sm.validateFile(s.filePath);
          return {
            ...s,
            health: v.ok ? (v.issues.length > 0 ? 'warn' : 'ok') : 'error',
            issues: v.issues.map((i) => ({ level: i.level, message: i.message })),
          };
        } catch {
          return { ...s };
        }
      }),
    );
    // 禁用集里「未找到需要禁用的技能」的名字（非阻断提示，只进 UI）。
    // 判定复用**同一份** `skills` 聚合结果（与 UI 展示同名集），不自造第二份名单。
    const unmatchedDisabled = findUnmatchedDisabled(
      sm?.disabledSkillNames ?? [],
      skills.map((s) => ({ name: s.name }) as SkillDto),
    );
    // 池成员真源 = 内核 SkillManager（用户级目录扫描所得，含被项目级同名覆盖者）；
    // 合并后的 skills 列表对同名只留胜者，不能拿来反推池成员
    return {
      skills: validated,
      unmatchedDisabled,
      ...(sm ? { poolSkillNames: sm.poolSkillNames } : {}),
    };
  }
  if (!src.configDir || !src.loadRolePackManager) return { skills: [] };
  // 冷启动没有 Agent 的 validateFile：不做磁盘健康校验（列表本身就是现读扫描的结果，
  // 与对话草稿页同一口径；health 徽章只在已装配态出现）
  const { skills: coldSkills, rolePackManager } = await buildColdSkillSources({
    configDir: src.configDir,
    userSkillsDir: src.userSkillsDir,
    projectSkillsDir: src.projectSkillsDir,
    rolePackName: src.rolePackName,
    loadRolePackManager: src.loadRolePackManager,
  });
  // 全局池装载失败（异常降级）⇒ 池成员不可知，不返回空数组（避免把技能挂载全判成悬空）
  if (!coldSkills) return { skills: [] };
  return {
    skills: listVisibleSkills({
      agent: { skills: coldSkills, rolePackManager },
      configDir: src.configDir,
      userSkillsDir: src.userSkillsDir,
      projectSkillsDir: src.projectSkillsDir,
    }),
    poolSkillNames: coldSkills.poolSkillNames,
  };
}

/**
 * 取单个技能正文（L2 渐进披露）
 *
 * 解析顺序收口于 `resolveSkill`（角色包 → 全局，与内核 `read_skill` 同序）；
 * 冷启动用独立的两个管理器拼出与会话页相同的源形状，不另写第二套两级回退。
 *
 * @param src 数据源（见 {@link PanelSkillSource}）
 * @param skillName 技能名
 * @returns 正文；解析不到返回空串（不报错、不阻塞列表）
 */
export async function resolvePanelSkillContent(
  src: PanelSkillSource,
  skillName: string,
): Promise<string> {
  if (src.agent) return (await resolveSkill(src.agent, skillName))?.content ?? '';
  if (!src.configDir || !src.loadRolePackManager) return '';
  const { skills, rolePackManager } = await buildColdSkillSources({
    configDir: src.configDir,
    userSkillsDir: src.userSkillsDir,
    projectSkillsDir: src.projectSkillsDir,
    rolePackName: src.rolePackName,
    loadRolePackManager: src.loadRolePackManager,
  });
  // 冷启动的两管理器与 Agent 的 `skills` / `rolePackManager` 同形：resolveSkill 只消费这两个面，
  // 且各自为 null 时已内置跳过（角色包读不到不影响全局池技能的正文解析）
  return (
    (await resolveSkill({ skills, rolePackManager } as unknown as Agent, skillName))?.content ?? ''
  );
}

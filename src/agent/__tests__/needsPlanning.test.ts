/**
 * needsPlanning 判定单元测试（任务表触发确定性化）。
 *
 * 验证 detectNeedsPlanning 的确定性命中/不命中边界：多步/工程命令 → true；
 * 简单问答/闲聊 → false（宁漏判不打扰，对齐 Codex「简单任务不灌 padding」）。
 */
import { describe, it, expect } from 'vitest';
import { detectNeedsPlanning, PLAN_NUDGE_PROMPT } from '@/agent/needsPlanning.js';

describe('needsPlanning · 确定性判定', () => {
  it('改动类动词命中 → true（更新/修改/修复，承接自规划轮的明确改动指令）', () => {
    expect(detectNeedsPlanning('基于上述结论，执行更新')).toBe(true);
    expect(detectNeedsPlanning('修改这个文档的缺口状态')).toBe(true);
    expect(detectNeedsPlanning('修复刚发现的 bug')).toBe(true);
  });

  it('强工程命令词命中 → true（重构/迁移/搭建/批量等）', () => {
    expect(detectNeedsPlanning('重构这个模块的登录逻辑')).toBe(true);
    expect(detectNeedsPlanning('把数据从 A 迁移到 B')).toBe(true);
    expect(detectNeedsPlanning('从零搭建一个认证系统')).toBe(true);
    expect(detectNeedsPlanning('批量修复所有测试失败')).toBe(true);
  });

  it('多步结构信号命中 → true（承接词 / 并列动作 / 步骤拆解）', () => {
    expect(detectNeedsPlanning('先看现有实现，再设计改造方案')).toBe(true);
    expect(detectNeedsPlanning('分步骤实现：先建表，再写接口，最后补前端')).toBe(true);
    expect(detectNeedsPlanning('刷新界面、修接口、补测试')).toBe(true);
  });

  it('简单问答 / 闲聊 → false（宁漏判不打扰）', () => {
    expect(detectNeedsPlanning('你好')).toBe(false);
    expect(detectNeedsPlanning('谢谢')).toBe(false);
    expect(detectNeedsPlanning('请解释一下什么是单一真理源')).toBe(false);
    expect(detectNeedsPlanning('帮我写一个 add 函数')).toBe(false);
    expect(detectNeedsPlanning('现在几点了')).toBe(false);
  });

  it('括号/引号内的禁止清单不算并列动作 → false（真机误触发回归）', () => {
    // 2026-12-22 第八批 A 的取数指令原文：单条命令 + 括号里的「不要…、不要…、」禁止清单
    const realPrompt =
      '用 run_command 原样执行这一整行（不要改写、不要拆成多条、不要换引号、不要加 -File）：' +
      'powershell -Command "Start-Sleep -Seconds 5; Write-Output DONE-QUOTE-OK" —— 只执行一次，' +
      '然后把工具返回的 stdout 与耗时原样贴出来，不要自己总结。';
    expect(detectNeedsPlanning(realPrompt)).toBe(false);
    // 引号内的并列命令原文同样不该被算成动作序列
    expect(detectNeedsPlanning('只执行这一条："构建、测试、发布" 是一个字符串常量，别当三步')).toBe(
      false,
    );
  });

  it('空输入 → false', () => {
    expect(detectNeedsPlanning('')).toBe(false);
    expect(detectNeedsPlanning('   ')).toBe(false);
  });
});

describe('PLAN_NUDGE_PROMPT', () => {
  it('应为命令式强引导（唤醒用 task 表 + 命令词，不回述工具用法细节）', () => {
    expect(PLAN_NUDGE_PROMPT).toContain('task_table_write');
    // 命令式而非建议式：出现明确指令词
    expect(PLAN_NUDGE_PROMPT).toMatch(/先用|必须|禁止/);
    // SSOT：how（如何标记状态）不在 nudge 复述——统一指向工具描述（builtinTools 是任务表操作唯一真源）
    expect(PLAN_NUDGE_PROMPT).not.toContain('task_table_update 标记');
  });
});

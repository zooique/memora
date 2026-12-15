/**
 * 内置工具名 → 英文展示源键。
 * webview 与 extension host 共用本表，由各消费侧分别调用自己的 l10n.t()。
 *
 * 键集合与内核 `ALL_BUILTIN_TOOL_DEFS` 双向对齐：新增内置工具须补键，删除时须删键；
 * 自定义工具不在此约束内，未知名称回退原值。toolNameMap.test.ts 通过读取内核源码守卫闭合。
 * 本模块不承载图标；图标统一来自 webview/scripts/icons.ts。
 */

/**
 * 值是英文源文案，也是消费侧 l10n 的键，不是已翻译的显示文本。
 * 下方标记让 verify-nls 收集动态 t(值) 使用的键。
 */
// @nls-keys
const TOOL_LABELS: Record<string, string> = {
  ask_user: 'Ask user',
  compress_context: 'Compress context',
  delete_file: 'Delete file',
  delegate_task: 'Delegate task',
  kill_command: 'Stop background command',
  list_dir: 'List directory',
  list_resources: 'List resources',
  list_sessions: 'List sessions',
  list_skills: 'List skills',
  read_file: 'Read file',
  read_image: 'Read image',
  read_resource: 'Read resource',
  read_skill: 'Read skill',
  register_work: 'Register work',
  remember_intel: 'Remember intel',
  run_code: 'Run code',
  run_command: 'Run command',
  run_project_script: 'Run project script',
  run_skill_script: 'Run skill script',
  run_team_meeting: 'Team meeting',
  search_memories: 'Search memories',
  search_project: 'Search project',
  task_table_update: 'Update task table',
  task_table_write: 'Write task table',
  trace_summary: 'Trace summary',
  web_fetch: 'Fetch web page',
  web_search: 'Web search',
  write_file: 'Write file',
};

/** 返回英文展示源键；未收录的工具名原样返回。调用方负责过自己的本地化器。 */
export function getToolDisplayName(name: string): string {
  return TOOL_LABELS[name] || name;
}

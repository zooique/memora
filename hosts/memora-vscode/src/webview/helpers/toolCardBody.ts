/**
 * 工具行展开体（参数级卡片）—— 纯函数，零状态、零监听、零 DOM 自建入口
 *
 * 动机：工具行展开后目前是一大坨原始 JSON（`write_file` 连整份文件内容都在里面），
 * 人读不出「这次到底动了什么」。本模块把**已有参数**整理成可扫读的卡片。
 *
 * 数据边界（不编数据）：
 *   - 只消费 `tool_start.payload.args`（参数），**不消费** `tool_result`——
 *     ProcessEvent 的结果面只有 `summary` 字符串，没有 stdout / 行级 diff，
 *     因此本卡片**不做**终端输出块、行数统计、diff 预览。
 *   - args 缺失 / 非 JSON ⇒ 原样回退 `<pre>`（与改造前完全一致）。
 *
 * 同源纪律（SSOT / live-replay parity）：
 *   两个 body 构建点——流式 `upgradePendingToolRow` 与收场/重放 `renderToolRow`——
 *   **共用本函数**，否则会出现「流式是 JSON、收场变卡片」的形态漂移。
 *
 * @module toolCardBody
 */
import type { ProcessEvent } from '@zooique/memora';
import * as l10n from '@vscode/l10n';
import { parseToolArgs } from './processEventText.js';

/** 长文本参数键：不整段上屏，只报长度（内容可能是整份文件 / 整段代码） */
const LONG_ARG_KEYS = new Set([
  'content',
  'code',
  'old_string',
  'new_string',
  'patch',
  'text',
  'body',
  'edits',
]);

/** 普通参数值的单行截断长度（超出省略，细节仍在「原始参数」里） */
const VALUE_LIMIT = 160;

/**
 * 命令原文预览上限（TOOL-CARD-BODY-2）
 *
 * `run_command` 的 command 不在 LONG_ARG_KEYS（它是这条调用的主内容，摘要成字符数就没用了），
 * 但 heredoc / base64 长命令同样能撑爆 DOM。这里截**可见预览**并明示；完整内容仍在
 * 「原始参数」折叠体（受 RAW_LIMIT 约束），两条不一样、互不冒充。
 */
const COMMAND_PREVIEW_LIMIT = 2000;

/** 「原始参数」折叠体的最大字符数：防整份文件内容进 DOM（超出截断并明示） */
const RAW_LIMIT = 4000;

/** 单个参数值的展示文本（长文本键只报长度；对象/数组转 JSON 后截断） */
function summarizeArg(key: string, value: unknown): string {
  if (typeof value === 'string') {
    if (LONG_ARG_KEYS.has(key)) return l10n.t('{0} characters', String(value.length));
    return value.length > VALUE_LIMIT ? `${value.slice(0, VALUE_LIMIT)}…` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return '';
  let text: string;
  try {
    text = JSON.stringify(value) ?? '';
  } catch {
    // 参数来自 JSON.parse，正常不会有环；兜底不抛，避免一条坏参数毁掉整行
    return '';
  }
  return text.length > VALUE_LIMIT ? `${text.slice(0, VALUE_LIMIT)}…` : text;
}

/** 「原始参数」折叠体（默认收起；超长截断并明示，不冒充完整原文） */
function rawDetails(doc: Document, raw: string): HTMLElement {
  const details = doc.createElement('details');
  details.className = 'round-block__tool-raw';
  const summary = doc.createElement('summary');
  summary.textContent = l10n.t('Raw arguments');
  const pre = doc.createElement('pre');
  pre.className = 'round-block__pre';
  if (raw.length > RAW_LIMIT) {
    pre.textContent = `${raw.slice(0, RAW_LIMIT)}\n${l10n.t('Arguments truncated')}`;
  } else {
    pre.textContent = raw;
  }
  details.append(summary, pre);
  return details;
}

/**
 * 构建工具行展开体（参数级卡片）
 *
 * 结构：`run_command` 的命令原文（等宽块）+ 参数键值表（长文本键显示为长度）
 * + 「原始参数」折叠体。任何一步没数据就不渲染那一段，不编占位。
 *
 * @param doc webview 文档对象（调用方注入，模块内不读全局 document）
 * @param start 工具开始事件（args 是唯一数据来源）
 * @returns 可直接挂进工具行的容器元素（调用方负责挂载与去重）
 */
export function buildToolBody(
  doc: Document,
  start: Extract<ProcessEvent, { type: 'tool_start' }>,
): HTMLElement {
  const raw = start.payload.args;
  const args = parseToolArgs(raw);
  const box = doc.createElement('div');
  box.className = 'round-block__tool-body';

  // 非 JSON / 空对象：保持改造前的原样呈现（不假装能结构化）
  const keys = Object.keys(args);
  if (keys.length === 0) {
    if (raw) {
      const pre = doc.createElement('pre');
      pre.className = 'round-block__pre';
      pre.textContent = raw;
      box.appendChild(pre);
    }
    return box;
  }

  // 命令原文用等宽块（命令是这条调用的主内容，表格里再重复一遍没意义）
  const isCommand = start.payload.name === 'run_command' && typeof args.command === 'string';
  if (isCommand) {
    const command = args.command as string;
    const code = doc.createElement('code');
    code.className = 'round-block__tool-command';
    code.textContent =
      command.length > COMMAND_PREVIEW_LIMIT
        ? `${command.slice(0, COMMAND_PREVIEW_LIMIT)}\n${l10n.t('Command truncated')}`
        : command;
    box.appendChild(code);
  }

  // 参数表：键名保持原始标识符（不造第二套中文别名表），值按长文本规则摘要
  const params = doc.createElement('dl');
  params.className = 'round-block__tool-params';
  for (const [key, value] of Object.entries(args)) {
    if (isCommand && key === 'command') continue;
    const dt = doc.createElement('dt');
    dt.textContent = key;
    const dd = doc.createElement('dd');
    dd.textContent = summarizeArg(key, value);
    params.append(dt, dd);
  }
  if (params.childElementCount > 0) box.appendChild(params);

  // 原始参数折叠（默认收起；只给需要较真的人）
  if (raw) box.appendChild(rawDetails(doc, raw));
  return box;
}

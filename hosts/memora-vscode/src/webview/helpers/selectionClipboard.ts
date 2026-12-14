// 复制能力单点：copyText 供按钮调用，installSelectionCopyGuard 接管文档选区的复制事件。

/**
 * 调用异步剪贴板；仅在 writeText 返回的 Promise rejected 时，
 * 降级到临时 textarea + execCommand('copy')。
 * clipboard 缺失或 writeText 同步抛错不在此降级范围内。
 */
export function copyText(text: string): void {
  window.navigator.clipboard.writeText(text).catch(() => {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  });
}

/**
 * 接管消息正文等文档选区的复制：在 copy 事件中同步写入 clipboardData。
 * getSelection() 为空时放行原生复制（例如 textarea 内选区），避免吞掉输入框快捷键。
 * installed 保证只绑定一次。
 */
let installed = false;
export function installSelectionCopyGuard(): void {
  if (installed) return;
  installed = true;
  document.addEventListener('copy', (e: ClipboardEvent) => {
    const sel = window.getSelection()?.toString() ?? '';
    if (!sel) return;
    // 没有 clipboardData 时无法接管，放行原生复制。
    if (!e.clipboardData) return;
    e.clipboardData.setData('text/plain', sel);
    e.preventDefault();
  });
}

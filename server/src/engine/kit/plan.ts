// 仅放行无 shell 展开、无重定向、无程序执行选项的只读命令。
function safeCommand(command: string) {
  return /^(?:pwd|ls|cat|head|tail|wc|grep|git (?:status|diff|log|show|ls-files))(?: +[a-zA-Z0-9_./:-]+)*$/.test(command.trim())
    && !/ (?:--(?:ext-diff|textconv|output|exec|open-files-in-pager)|-O)/.test(command);
}

export function planReason(mode: string | undefined, tool: { name: string; input: Record<string, unknown> }) {
  if (mode === 'plan' && (['Edit', 'MultiEdit', 'Write', 'PowerShell'].includes(tool.name) ||
      (tool.name === 'Bash' && !safeCommand(String(tool.input.command))))) return 'Plan mode is read-only.';
}

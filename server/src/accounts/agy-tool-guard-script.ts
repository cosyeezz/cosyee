// agy PreToolUse 工具白名单 hook 脚本正文（由 ensureAgyToolGuard 写到 <gemini-dir>/config/cosyee-tool-guard.mjs）。
// 内嵌为常量而不是放在 delegate/assets：那里是出厂文本目录，只放可被用户覆盖的提示词与配置。
export const guardFunctions = `
const DEFAULT_ALLOW = ['read_file', 'write_file', 'edit_file', 'run_command', 'search_web'];

function decide(parsed) {
  const arg = process.argv.slice(2).find(a => a.startsWith('--allow='));
  const allow = arg === undefined ? DEFAULT_ALLOW : arg.slice(8).split(',').map(s => s.trim());
  const name = typeof parsed?.toolCall?.name === 'string' ? parsed.toolCall.name.trim() : '';
  if (!name) return { decision: 'deny', reason: 'Invalid hook input: missing tool name.' };
  if (allow.includes(name)) return { decision: 'allow' };
  return { decision: 'deny', reason: 'Tool "' + name + '" is not allowed in this delegated session.' };
}
`;

export const AGY_TOOL_GUARD_SCRIPT = guardFunctions + `
import { readFileSync } from 'node:fs';
try {
  console.log(JSON.stringify(decide(JSON.parse(readFileSync(0, 'utf8')))));
} catch {
  console.log(JSON.stringify({ decision: 'deny', reason: 'Invalid hook input: malformed JSON.' }));
}
`;

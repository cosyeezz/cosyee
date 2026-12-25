import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveNodeBin } from '../../runtime/nodeBin.js';
import { PIPE_CLIENT, PIPE_WAIT_MS } from './pipe.js';

/**
 * 外部工具经 DeferExecuteTool 调用时，内外两层各触发一次钩子，内层换过的结果会传到外层，
 * 因此只匹配内层的 mcp__ 名称。
 */
const MATCHER = '^(Bash|Read|Grep|Glob|WebFetch|WebSearch|mcp__.*)$';

const script = (pipe: string) => `import { readFileSync } from 'node:fs';
${PIPE_CLIENT}
async function run() {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const name = input.tool_name;
  if (typeof name !== 'string' || name.startsWith('mcp__cosyee__')) return;
  // 工具抛错时走失败钩子，只给一段错误原文。命令非零退出仍走普通钩子。
  const failed = input.hook_event_name === 'PostToolUseFailure';
  const response = failed ? input.error : input.tool_response;
  let text;
  let exitCode;
  let isError = failed;
  let signal = '';
  if (typeof response === 'string') {
    text = response;
    const exit = failed && /(?:^|\\n)Exit Code: (-?\\d+)/.exec(text);
    if (exit) exitCode = Number(exit[1]);
  } else if (Array.isArray(response) && response.every(part => typeof part === 'string')) text = response.join('\\n');
  else if (Array.isArray(response)) {
    if (response.some(part => part?.type !== 'text' || typeof part.text !== 'string')) return;
    text = response.map(part => part.text).join('\\n');
  } else if (response && typeof response.stdout === 'string') {
    if (Number.isInteger(response.exitCode)) exitCode = response.exitCode;
    isError = response.is_error === true;
    // error 只是前 500 字的预览，不能当原文。
    text = [response.stdout, response.stderr].filter(Boolean).join('\\n');
    if (response.signal) signal = '\\nSignal: ' + response.signal;
  }
  if (!text) return;
  const stored = /<persisted-output>[\\s\\S]*?saved to: ([^\\r\\n]+)/.exec(text)?.[1];
  const short = await ask(${JSON.stringify(pipe)}, { toolName: name, toolUseId: input.tool_use_id, text, exitCode, isError,
    ...(stored && { storedPath: stored.trim() }) }, ${PIPE_WAIT_MS});
  if (!short) return;
  // 替换后 CLI 不再附退出码和信号，要自己补上。
  const tail = exitCode === undefined || /(^|\\n)Exit Code: -?\\d+/.test(short) ? '' : '\\nExit Code: ' + exitCode;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: failed ? 'PostToolUseFailure' : 'PostToolUse', updatedToolOutput: short + tail + signal } });
}
const output = await run().catch(() => {});
if (output) process.stdout.write(output);
`;

/** 会话私有的结果截短钩子，返回要并入 settings.json 的 hooks。 */
export async function resultHook(dir: string, pipe: string) {
  const file = path.join(dir, 'cosyee.tool-result.mjs');
  await writeFile(file, script(pipe), { mode: 0o600 });
  // Windows 上由 Git Bash 执行，路径用正斜杠。
  const quote = (value: string) => '"' + value.replaceAll('\\', '/') + '"';
  const entries = [{ matcher: MATCHER, hooks: [{ type: 'command', command: quote(resolveNodeBin()) + ' ' + quote(file), timeout: 10 }] }];
  return { PostToolUse: entries, PostToolUseFailure: entries };
}

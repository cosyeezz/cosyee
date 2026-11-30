// RTK 改写：主会话 Bash 的 PreToolUse 回调把 hook 输入交给 `rtk hook claude`，只取回它的 updatedInput。
// rtk 不看 tool_name、还可能按 Claude 的 allow 规则附 permissionDecision —— 这里只认 Bash、只拿改写后的参数，
// 权限判断仍走正常流程。没装、超时、输出不对一律返回 null（不介入）。
import { spawn } from 'node:child_process';

export interface RtkRewriteOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

const OUT_MAX = 256 * 1024;

/** 解析 `rtk hook claude` 的 stdout：有改写返回新的 tool_input，否则 null */
export function parseRtkOutput(stdout: string, original: Record<string, unknown>): Record<string, unknown> | null {
  const text = stdout.trim();
  if (!text) return null;
  let out: unknown;
  try {
    out = JSON.parse(text);
  } catch {
    return null;
  }
  const hso = (out as { hookSpecificOutput?: unknown } | null)?.hookSpecificOutput as { updatedInput?: unknown } | undefined;
  const ui = hso?.updatedInput;
  if (!ui || typeof ui !== 'object' || Array.isArray(ui)) return null;
  const cmd = (ui as { command?: unknown }).command;
  if (typeof cmd !== 'string' || !cmd.trim() || cmd === original.command) return null;
  // 只换 command，其它参数（timeout、description、run_in_background…）以原始输入为准
  return { ...original, command: cmd };
}

/** 对一次 Bash PreToolUse 输入跑 rtk；返回改写后的 tool_input 或 null */
export function rtkRewrite(bin: string, input: Record<string, unknown>, o: RtkRewriteOptions = {}): Promise<Record<string, unknown> | null> {
  if (input.tool_name !== 'Bash') return Promise.resolve(null);
  const ti = input.tool_input;
  if (!ti || typeof ti !== 'object' || Array.isArray(ti)) return Promise.resolve(null);
  const original = ti as Record<string, unknown>;
  if (typeof original.command !== 'string' || !original.command.trim()) return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: Record<string, unknown> | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, ['hook', 'claude'], { cwd: o.cwd, env: o.env ?? process.env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(null);
    }, o.timeoutMs ?? 3000);
    timer.unref?.();
    let stdout = '';
    child.stdout?.setEncoding('utf8').on('data', (c: string) => {
      stdout += c;
      if (stdout.length > OUT_MAX) {
        try { child.kill(); } catch { /* ignore */ }
        finish(null);
      }
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code === 0 ? parseRtkOutput(stdout, original) : null));
    child.stdin?.on('error', () => { /* 进程提前退出 */ });
    child.stdin?.end(JSON.stringify({
      session_id: input.session_id,
      cwd: input.cwd ?? o.cwd,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: original,
    }));
  });
}

import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Json } from '../../transcript.js';
import { ccTool } from '../kit/toolNames.js';
import { SearchStreak } from '../../claude/searchStreak.js';
import { searchStreakReminder } from '../../delegate/texts.js';
import { AGY_TOOL_GUARD_HOOK_NAME, agyToolGuardHookEntry } from '../../accounts/agy-env.js';

// 内嵌独立入口，源码运行和 server 单文件 bundle 用同一份，无需 tsx。
const cli = `
const url = process.env.COSYEE_AGY_MAIN_HOOK;
if (process.argv.includes('--delegate-guard')) {
  if (url && process.env.COSYEE_SESSION_ID) console.log('{}');
  else await import('./cosyee-tool-guard.mjs');
} else if (!url || !process.env.COSYEE_SESSION_ID) {
  console.log('{}');
} else {
  let body = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) body += chunk;
  const res = await fetch(url, {method:'POST', body, redirect:'error', signal:AbortSignal.timeout(4000)});
  console.log(res.ok ? await res.text() : '{}');
}
`;

const search = 'view_file|read_file|list_dir|grep_search|find_by_name|search_web|run_command';
const writes = 'replace_file_content|multi_replace_file_content|edit_file|write_file|write_to_file';
const native = 'invoke_subagent|define_subagent|exit_plan_mode|enter_plan_mode|submit_plan';
const tools = native + '|' + search + '|' + writes + '|ask_question|mcp_cosyee_.*|mcp__cosyee__.*';

function install(file: string, content: string) {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) return;
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, content, { flag: 'wx' });
  fs.renameSync(tmp, file);
}

export function installHooks(root: string) {
  const dir = path.join(root, 'config');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'hooks.json');
  const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('hooks.json 格式错误');
  const script = path.join(dir, 'cosyee-main.mjs');
  install(script, cli);
  // 沿用委派层的 node 定位和 Windows cmd 引号约定。只包装仓库生成的守卫。
  const entry: Json = agyToolGuardHookEntry();
  const command = entry.PreToolUse[0].hooks[0].command.split(' ./')[0] + ' ./cosyee-main.mjs';
  const hooks = [{ type: 'command', command, timeout: 5 }];
  const guard = config[AGY_TOOL_GUARD_HOOK_NAME]?.PreToolUse?.[0]?.hooks?.[0];
  if (typeof guard?.command === 'string') {
    guard.command = guard.command.replace(' ./cosyee-tool-guard.mjs --allow=', ' ./cosyee-main.mjs --delegate-guard --allow=');
  }
  config.cosyeeMain = {
    enabled: true, PreInvocation: hooks,
    PreToolUse: [{ matcher: '^(' + tools + ')$', hooks }],
    PostToolUse: [{ matcher: '^(' + search + '|' + writes + '|.*delegate.*)$', hooks }],
  };
  install(file, JSON.stringify(config, null, 2) + '\n');
  return script;
}

export function denyNative(name: string) {
  if (/^(invoke|define)_subagent$/.test(name)) return 'Use mcp__cosyee__delegate instead.';
  if (/^(exit_plan_mode|enter_plan_mode|submit_plan)$/.test(name)) return 'Submit your plan via the Cosyee ExitPlanMode tool.';
}

export class MainHooks {
  readonly streak = new SearchStreak();
  private seen = new Set<string>();
  private server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/' + this.token) return void res.writeHead(403).end();
    try {
      let raw = '';
      req.setEncoding('utf8');
      for await (const chunk of req) raw += chunk;
      res.end(JSON.stringify(this.handle(JSON.parse(raw))));
    } catch { res.writeHead(400).end(); }
  });

  constructor(private token: string, private reminders: () => { id: string; text: string }[],
    private gate: (name: string, input: Json) => string | undefined,
    private injected: (text: string) => void) {}

  async listen() {
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') throw Error('hook 服务启动失败');
    return 'http://127.0.0.1:' + addr.port + '/' + this.token;
  }

  close() {
    this.server.close();
    this.server.closeAllConnections();
  }

  private handle(p: Json) {
    const name = p.toolCall?.name ?? p.toolName ?? p.tool_name ?? '';
    const input = p.toolCall?.args ?? p.toolInput ?? p.tool_input ?? {};
    switch (p.hookEventName) {
      case 'PreToolUse': {
        const reason = denyNative(name) ?? this.gate(name, input);
        return reason ? { decision: 'deny', reason } : {};
      }
      case 'PreInvocation': {
        const injectSteps = [];
        for (const { id, text } of this.reminders()) {
          if (this.seen.has(id)) continue;
          this.seen.add(id);
          this.injected(text);
          injectSteps.push({ systemMessage: { systemMessage: text } });
        }
        return injectSteps.length ? { injectSteps } : {};
      }
      case 'PostToolUse': {
        const tool = ccTool('agy', name, input);
        if (name === 'grep_search') tool.name = 'Grep';
        if (name === 'find_by_name') tool.name = 'Glob';
        const hit = this.streak.record([tool]);
        const result = p.toolResult ?? p.toolResponse ?? p.result;
        if (hit && result != null) {
          const text = typeof result === 'string' ? result : JSON.stringify(result);
          return { overwriteResult: text + '\n' + searchStreakReminder(hit.rounds, hit.calls) };
        }
      }
    }
    return {};
  }
}

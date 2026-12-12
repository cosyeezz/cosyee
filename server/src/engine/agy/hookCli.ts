import { createServer } from 'node:http';
import { once } from 'node:events';
import type { Json } from '../../transcript.js';
import { ccTool } from '../kit/toolNames.js';
import { SearchStreak } from '../../claude/searchStreak.js';
import { searchStreakReminder } from '../../delegate/texts.js';

export function denyNative(name: string) {
  if (/^(invoke|define)_subagent$/.test(name)) return 'Use mcp_cosyee_delegate instead.';
  if (/^(exit_plan_mode|enter_plan_mode|submit_plan)$/.test(name)) return 'Submit your plan via the mcp_cosyee_ExitPlanMode tool.';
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
        return reason ? { decision: 'deny', reason } : { decision: 'allow' };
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

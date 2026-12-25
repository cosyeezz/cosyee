import type { RunnerStopInfo } from '../../claude/runnerTypes.js';
import { describeTurnError, fileToolShape, mcpOutput, parseChanges, unwrapShellCommand } from '../../delegate/codexEvents.js';
import { N, parseTokenUsage } from '../../delegate/codexProtocol.js';
import type { Json } from '../../transcript.js';
import type { EngineEvent } from '../kit/events.js';

export class CodexEvents {
  private open = new Set<string>();
  private streamed = new Set<string>();
  private output = new Map<string, string>();
  private stopped?: RunnerStopInfo;

  constructor(private info: { model: string; tools: string[]; skills: string[] }, private emit: (e: EngineEvent) => void) {}

  private tool(id: string, name: string, input: Json, done: boolean, output: string, isError: boolean) {
    if (!this.open.has(id) || (done && name === 'webSearch')) {
      this.open.add(id);
      this.emit({ type: 'toolStart', id, name, input });
    }
    if (done) {
      this.open.delete(id);
      this.output.delete(id);
      this.emit({ type: 'toolEnd', id, output, isError });
    }
  }

  private item(item: Json, done: boolean) {
    const { id, type, action } = item;
    if (!id) return;
    const failed = ['failed', 'declined'].includes(item.status) || !!item.error;
    switch (type) {
      case 'agentMessage':
        if (done && !this.streamed.has(id) && item.text) this.emit({ type: 'textDelta', text: item.text });
        break;
      case 'commandExecution': {
        const { name, command } = unwrapShellCommand(item.command);
        this.tool(id, type, { command, shell: name }, done,
          item.aggregatedOutput ?? this.output.get(id) ?? '', failed || !!item.exitCode);
        break;
      }
      case 'fileChange': {
        const changes = parseChanges(item.changes);
        changes.forEach((change, i) => {
          const { input } = fileToolShape([change]);
          this.tool(changes.length > 1 ? id + ':' + i : id, type, input, done, item.status, failed);
        });
        break;
      }
      case 'mcpToolCall':
        this.tool(id, 'mcp__' + item.server + '__' + item.tool, item.arguments && typeof item.arguments === 'object' ? item.arguments : {}, done, mcpOutput(item), failed);
        break;
      case 'webSearch': {
        const input = action?.type === 'openPage' || action?.type === 'findInPage'
          ? { url: action.url, prompt: action.pattern } : { query: item.query || action?.query };
        this.tool(id, type, input, done, '', failed);
        break;
      }
      case 'imageView':
        this.tool(id, type, { path: item.path }, done, '[图片]', failed);
        break;
    }
  }

  private fail(error: Json) {
    const info = error.codexErrorInfo;
    const reason = describeTurnError(error.message, info);
    const limited = info === 'usageLimitExceeded' || info?.usageLimitExceeded !== undefined;
    if (this.stopped?.kind === 'rate_limit') return;
    this.stopped = { kind: limited ? 'rate_limit' : 'fatal', reason };
    if (limited) this.emit({ type: 'rateLimit', text: reason });
  }

  push(method: string, p: Json) {
    switch (method) {
      case N.turnStarted: this.emit({ type: 'turnStart', ...this.info }); break;
      case N.agentMessageDelta:
        this.streamed.add(p.itemId);
        this.emit({ type: 'textDelta', text: p.delta });
        break;
      case N.reasoningSummaryDelta:
      case N.reasoningTextDelta: this.emit({ type: 'thinkingDelta', text: p.delta }); break;
      case N.itemStarted:
      case N.itemCompleted: this.item(p.item, method === N.itemCompleted); break;
      case N.commandOutputDelta:
        this.output.set(p.itemId, (this.output.get(p.itemId) ?? '') + p.delta);
        break;
      case N.threadTokenUsage: {
        const usage = parseTokenUsage(p.tokenUsage);
        if (!usage || !p.tokenUsage.last) break;
        const { last, modelContextWindow } = usage;
        this.emit({ type: 'usage', input: last.inputTokens - last.cachedInputTokens,
          cacheRead: last.cachedInputTokens, cacheWrite: 0, output: last.outputTokens,
          contextUsed: last.totalTokens, contextWindow: modelContextWindow ?? 0 });
        break;
      }
      case N.error:
        if (!p.willRetry && p.error) this.fail(p.error);
        break;
      case N.turnCompleted:
        if (p.turn.error || (p.turn.status === 'failed' && !this.stopped)) this.fail(p.turn.error ?? {});
        return this.finish(p.turn.status === 'interrupted');
    }
  }

  finish(aborted = false) {
    for (const id of this.open) this.emit({ type: 'toolEnd', id, output: 'Incomplete', isError: true });
    this.open.clear();
    this.emit({ type: 'turnEnd', stopReason: aborted ? 'aborted' : this.stopped ? 'error' : 'stop',
      error: this.stopped?.reason });
    return this.stopped;
  }
}

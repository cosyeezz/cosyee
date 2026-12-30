// Agy 宿主侧压缩：自定义 Agent 会话不支持 agy 原生 /compact，由宿主生成摘要并接续到新的受控会话。
import { fault, type DriverAccount, type DriverContext, type DriverStart } from '../../contract.js';
import { buildSessionSpec } from '../../spec.js';
import type { Cli, Json, Rpc } from '../codex/common/rpc.js';
import { agySummaryAgent, ensureAgentFile } from './agents.js';
import {
  cleanupAgyLog, fallbackRace, load, pendingAgyLogFault, responseError, spawnAgy, watchAgyFallback,
} from './protocol.js';

export const AGY_COMPACT_MARKER = '[COSYEE_COMPACT]';

export function summaryPrompt(focus?: string, transcript?: string, previous?: string) {
  const parts = [
    AGY_COMPACT_MARKER,
    '请把当前对话压缩成一份供后续回合继续工作的中文摘要。保留用户目标与约束、已完成工作与关键结论、涉及的文件路径、未决问题和下一步。不要调用工具，只输出摘要正文。',
  ];
  if (focus?.trim()) parts.push('压缩重点：' + focus.trim());
  if (previous?.trim()) parts.push('<previous_summary>\n' + previous.trim() + '\n</previous_summary>');
  if (transcript?.trim()) parts.push('<history>\n' + transcript.trim() + '\n</history>');
  return parts.join('\n\n');
}

function minimalSpec(spec: DriverStart, overrides: Partial<DriverStart> = {}): DriverStart {
  const next: DriverStart = {
    ...spec,
    systemPrompt: '',
    native: undefined,
    resources: {
      ...spec.resources,
      tools: {},
      skills: [],
      mcp: [],
      cosyeeTools: [],
    },
    ...overrides,
  };
  next.spec = buildSessionSpec({
    engine: 'agy',
    mode: 'oneshot',
    sessionId: next.sessionId,
    cwd: next.cwd,
    account: spec.spec.account,
    unattended: true,
    ephemeral: true,
  });
  return next;
}

function fallbackGuard(rpc: Rpc) {
  let reject!: (e: unknown) => void;
  const promise = new Promise<never>((_, rej) => { reject = rej; });
  promise.catch(() => {});
  let fallback: ReturnType<typeof fault> | undefined;
  let scanError: ReturnType<typeof fault> | undefined;
  const stop = watchAgyFallback(rpc, (_line, kind) => {
    // 迁移错误会传给调用方和 compaction 事件，只保留故障类别。
    fallback ??= fault('UNSUPPORTED', kind === 'unknown' ? 'Agy 自定义 Agent 工具名无效（unknown component）' :
      'Agy 自定义 Agent 未加载（falling back to default），已拒绝以默认全量工具运行');
    reject(fallback);
  });
  // 回包可能快于轮询，继续发送前必须读完当时已可见的日志。
  async function check(stopFailure?: { reason: unknown }) {
    if (!fallback && !scanError) scanError = await pendingAgyLogFault(rpc, () => !!fallback);
    if (fallback) throw fallback;
    if (stopFailure) throw stopFailure.reason;
    if (scanError) throw scanError;
  }
  return {
    promise,
    check,
    async initialize() {
      await check();
      return fallbackRace(rpc.call('initialize', { protocolVersion: 1, clientCapabilities: {} }, 10000), promise);
    },
    async close(sessionId: string) {
      await fallbackRace(rpc.call('session/close', { sessionId }, 2000).catch(() => {}), promise);
      await check();
    },
    async run<T>(work: () => Promise<T>): Promise<T> {
      let completed = false;
      try {
        const result = await work();
        completed = true;
        return result;
      } finally {
        try { await this.dispose(); }
        catch (cleanupError) {
          // 只有本进程实际观测到的回退能覆盖主错。其余情况让原异常原样穿过 finally。
          if (fallback) throw fallback;
          if (completed) throw cleanupError;
        }
      }
    },
    async dispose() {
      // 管道关闭、stop 完成或拒绝都不能代替进程退出确认。
      const exited = rpc.proc.exited;
      let confirmed = false;
      void exited.then(() => { confirmed = true; }, () => {});
      try {
        let failure: { reason: unknown } | undefined;
        try { await rpc.stop(); } catch (reason) { failure = { reason }; }
        await check(failure);
        if (!confirmed) throw fault('ENGINE_UNAVAILABLE', 'Agy 临时进程退出未确认');
      } finally {
        stop();
        // 独占的临时 RPC 同步抛错时可能尚未释放回放或摘要收集器。
        rpc.listeners.clear();
        // 只在退出确认后清一次。退出未决时由回调清理，退出拒绝则保留日志。
        const cleanup = exited.then(() => cleanupAgyLog(rpc)).catch(() => {});
        if (confirmed) await cleanup;
      }
    },
  };
}

function capTranscript(lines: string[], max = 60000) {
  const text = lines.join('\n\n');
  if (text.length <= max) return text;
  const head = 20000;
  const tail = max - head - 60;
  return text.slice(0, head) + '\n\n…（中间历史已截断）…\n\n' + text.slice(-tail);
}

/**
 * ACP session/load 要求 Agent 回放历史。这里只加载旧会话收集回放，绝不向旧会话发送 prompt，
 * 因而不论旧会话保存的是默认 15 工具还是旧策略 agent，都不会产生模型请求。
 */
export async function replayOldSession(
  ctx: DriverContext, cli: Cli | undefined, account: DriverAccount, spec: DriverStart,
  nativeId: string, agentName: string | undefined, autoCompactThreshold?: number | string,
): Promise<string> {
  const rpc = await spawnAgy(ctx, cli, account, { ...minimalSpec(spec), native: { kind: 'session', id: nativeId } },
    undefined, agentName, autoCompactThreshold);
  const guard = fallbackGuard(rpc);
  return guard.run(async () => {
    const lines: string[] = [];
    let role = '';
    let buffer = '';
    const flush = () => {
      const text = buffer.trim();
      buffer = '';
      if (!text) return;
      lines.push((role === 'user' ? '用户：' : role === 'agent' ? '助手：' : '') + text);
    };
    const toolIds = new Map<string, string>();
    const collector = {
      update(method: string, p: Json) {
        if (method !== 'session/update' || p.sessionId !== nativeId) return;
        const u = p.update ?? {};
        const text = u.content?.text;
        switch (u.sessionUpdate) {
          case 'user_message_chunk':
            if (typeof text !== 'string') return;
            if (role !== 'user') { flush(); role = 'user'; }
            buffer += text;
            break;
          case 'agent_message_chunk':
            if (typeof text !== 'string') return;
            if (role !== 'agent') { flush(); role = 'agent'; }
            buffer += text;
            break;
          case 'tool_call':
          case 'tool_call_update': {
            const id = String(u.toolCallId ?? '');
            const name = String(u.name ?? u.title ?? toolIds.get(id) ?? 'tool');
            if (id) toolIds.set(id, name);
            if (u.sessionUpdate === 'tool_call') {
              flush();
              role = '';
              let input = u.rawInput ?? u.args ?? {};
              if (typeof input === 'string') input = { value: input };
              let raw = '';
              try { raw = JSON.stringify(input); } catch { raw = String(input); }
              lines.push('[工具调用 ' + name + '] ' + raw.slice(0, 500));
            }
            break;
          }
        }
      },
      request() { return Promise.resolve({ outcome: { outcome: 'cancelled' } }); },
      gone() {},
    };
    rpc.listeners.set(nativeId, collector);
    await guard.initialize();
    await guard.check();
    const info = await fallbackRace(rpc.call('session/load', {
      sessionId: nativeId, cwd: spec.cwd, mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: '' } } },
    }, 180000), guard.promise);
    await guard.check();
    if (info.sessionId && info.sessionId !== nativeId) throw fault('SESSION_NOT_FOUND', '原生会话标识不匹配');
    flush();
    await guard.close(nativeId);
    return capTranscript(lines);
  });
}

/** 启动一个 tools: [] 的临时摘要 Agent，把 transcript 压缩成摘要。 */
export async function summarizeText(
  ctx: DriverContext, cli: Cli | undefined, account: DriverAccount, spec: DriverStart,
  transcript: string, focus?: string, previous?: string, autoCompactThreshold?: number | string,
  progress?: (bytes: number) => void,
): Promise<string> {
  const agent = agySummaryAgent();
  await ensureAgentFile(account.home, agent);
  const temp = minimalSpec(spec);
  const rpc = await spawnAgy(ctx, cli, account, temp, undefined, agent.name, autoCompactThreshold);
  const guard = fallbackGuard(rpc);
  return guard.run(async () => {
    await guard.initialize();
    await guard.check();
    const { sessionId } = await fallbackRace(load(rpc, spec.cwd, temp), guard.promise);
    await guard.check();
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('summary session missing sessionId');
    let answer = '';
    let bytes = 0;
    let timer: NodeJS.Timeout | undefined;
    const collector = {
      update(method: string, p: Json) {
        if (method !== 'session/update' || p.sessionId !== sessionId) return;
        if (p.update?.sessionUpdate === 'agent_message_chunk' && typeof p.update?.content?.text === 'string') {
          const text = p.update.content.text;
          answer += text;
          bytes += Buffer.byteLength(text);
          if (timer && text.trim()) {
            timer.refresh();
            progress?.(bytes);
          }
        }
      },
      request() { return Promise.resolve({ outcome: { outcome: 'cancelled' } }); },
      gone() {},
    };
    rpc.listeners.set(sessionId, collector);
    const idle = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(fault('TIMEOUT', '压缩超时')), 600_000);
    });
    let result: Json;
    try {
      result = await Promise.race([idle, guard.promise, rpc.call('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: summaryPrompt(focus, transcript, previous) }],
        _meta: { messageIds: ['cosyee-compact'] },
      }, 0)]);
    } finally {
      clearTimeout(timer);
      timer = undefined;
    }
    await guard.check();
    if (result.stopReason !== 'end_turn') {
      throw new Error(result.stopReason === 'cancelled' ? '压缩已取消' : '摘要生成未正常结束');
    }
    const error = responseError(answer);
    if (error) throw error;
    const summary = answer.trim();
    if (!summary || summary.startsWith('⚠')) throw new Error('摘要为空或模型不可用');
    await guard.close(sessionId);
    return summary;
  });
}

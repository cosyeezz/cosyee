import { afterEach, describe, expect, it } from 'vitest';
import type { Observation } from '../../../shared/src/observability/v1/index.ts';
import { EngineTools, type ToolDefinition } from '../engine/tools/session.ts';
import { beginSpan, cancelRequest, openObservability, turnObserver, type ObservabilityHost } from './host.ts';
import { seriesKey } from './aggregate.ts';

let host: ObservabilityHost | undefined;

afterEach(async () => {
  await host?.close();
  host = undefined;
});

function captureSink(h: ObservabilityHost) {
  const accepted: Observation[] = [];
  const rejected: Observation[] = [];
  const orig = h.sink.tryRecord.bind(h.sink);
  h.sink.tryRecord = (record: Observation) => {
    const ok = orig(record);
    if (ok) accepted.push(record);
    else rejected.push(record);
    return ok;
  };
  return { accepted, rejected };
}

describe('observability host 编号挂载与隐私边界', () => {
  it('同一 turnId 可在 sink 层串起受理、首个输出、工具与结束事件，且不膨胀 seriesKey', async () => {
    host = await openObservability();
    const { accepted } = captureSink(host);
    const turnId = 'turn_abc123-def456';
    const opId = 'toolu_01ABCxyz';

    const runner = turnObserver({ turnId });
    expect(runner).toBeDefined();
    runner!.start();
    runner!.event({ type: 'assistant' });
    const endTool = beginSpan('tool.execute', { turnId, operationId: opId });
    endTool?.('ok');
    runner!.end({ ok: true, interrupted: false });

    const byTurn = accepted.filter(r => r.ids?.turnId === turnId);
    expect(byTurn.map(r => r.name)).toEqual([
      'runtime.accept',
      'experience.firstOutput',
      'tool.execute',
      'runtime.terminated',
    ]);
    expect(byTurn.find(r => r.name === 'tool.execute')?.ids).toEqual({ turnId, operationId: opId });

    // 验证 turnId / operationId 不进入 seriesKey，不会导致指标按编号膨胀
    const r1 = byTurn.find(r => r.name === 'experience.firstOutput')!;
    const r2: Observation = { ...r1, ids: { turnId: 'turn_other999' } };
    expect(seriesKey(r1)).toBe(seriesKey(r2));
    expect(seriesKey(r1)).not.toContain(turnId);
  });

  it('回合结束后下一回合不会残留上一回合的 turnId', async () => {
    host = await openObservability();
    const { accepted } = captureSink(host);

    const runner = turnObserver();
    runner!.start({ turnId: 'turn_first_1' });
    runner!.event({ type: 'assistant' });
    runner!.end({ ok: true, interrupted: false });

    // 下一回合不传 turnId：绝不能残留上一回合的编号
    runner!.start();
    runner!.event({ type: 'assistant' });
    runner!.end({ ok: true, interrupted: false });

    const acceptEvents = accepted.filter(r => r.name === 'runtime.accept');
    const outputEvents = accepted.filter(r => r.name === 'experience.firstOutput');
    const termEvents = accepted.filter(r => r.name === 'runtime.terminated');
    expect(acceptEvents).toHaveLength(2);
    expect(acceptEvents[0]!.ids?.turnId).toBe('turn_first_1');
    expect(acceptEvents[1]!.ids?.turnId).toBeUndefined();
    expect(outputEvents[1]!.ids?.turnId).toBeUndefined();
    expect(termEvents[1]!.ids?.turnId).toBeUndefined();
  });

  it('cancelRequest 支持挂载 turnId 并保持同一执行器同轮去重', async () => {
    host = await openObservability();
    const { accepted } = captureSink(host);
    const owner = {};
    const accept = cancelRequest?.({ turnId: 'turn_cancel_1' });
    accept?.(owner, 'turn_cancel_1');
    accept?.(owner, 'turn_cancel_1');

    const cancels = accepted.filter(r => r.name === 'runtime.cancelAccepted');
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.ids?.turnId).toBe('turn_cancel_1');
  });

  it('项5：编号字符不合规时仅去掉该非法字段，事件与合法编号仍正常记录', async () => {
    host = await openObservability();
    const { accepted, rejected } = captureSink(host);

    // operationId 非法、turnId 合法：只去掉 operationId，保留 turnId 并照常记录 span
    const mixed = beginSpan('tool.execute', { operationId: '/etc/passwd', turnId: 'turn_valid_1' });
    mixed?.('ok');
    // 仅传非法 operationId：去掉该字段，span 照常记录且 ids 为空
    const badEmail = beginSpan('delegate.execute', { operationId: 'user@example.com' });
    badEmail?.('ok');
    // 非法 turnId：去掉该字段，accept/terminated 照常记录
    const runner = turnObserver({ turnId: 'bad id with spaces' });
    runner!.start();
    runner!.end({ ok: true, interrupted: false });

    expect(rejected).toHaveLength(0);
    const toolEv = accepted.find(r => r.name === 'tool.execute');
    expect(toolEv?.ids).toEqual({ turnId: 'turn_valid_1' });
    const dlgEv = accepted.find(r => r.name === 'delegate.execute');
    expect(dlgEv).toBeDefined();
    expect(dlgEv?.ids).toBeUndefined();
    const acceptEv = accepted.find(r => r.name === 'runtime.accept');
    const termEv = accepted.find(r => r.name === 'runtime.terminated');
    expect(acceptEv).toBeDefined();
    expect(acceptEv?.ids).toBeUndefined();
    expect(termEv).toBeDefined();
    expect(termEv?.ids).toBeUndefined();
  });

  it('项7：EngineTools.invoke 在传入 turnId 时，tool.execute span 同时携带 operationId 与 turnId', async () => {
    host = await openObservability();
    const { accepted } = captureSink(host);
    const scope = { engine: 'claude' as const, sessionId: 'sess-tool-1', accountId: 'acc-1', cwd: '/tmp' };
    const defs: ToolDefinition[] = [{
      name: 'AgentList',
      category: 'agent',
      description: 'list',
      inputSchema: { type: 'object', properties: {} },
      source: 'cosyee',
      mode: 'resident',
      permission: 'read',
    }];
    const tools = new EngineTools({ scope, current: () => ({ ...scope, policy: {} }) }, defs);
    try {
      await tools.invoke(
        { id: 'mcp__cosyee__AgentList', toolUseId: 'toolu_turn_1', turnId: 'turn_tool_obs_1' } as never,
        async () => ({ content: [{ type: 'text', text: 'ok' }], isError: false }),
      );
    } finally {
      tools.close();
    }
    const toolEv = accepted.find(r => r.name === 'tool.execute');
    expect(toolEv?.ids).toEqual({ operationId: 'toolu_turn_1', turnId: 'turn_tool_obs_1' });
  });
});

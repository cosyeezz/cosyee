import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { CachePoint, SubagentRoute } from '@cosyee/shared';
import { setLedgerSink, type LedgerRequest } from '../ledger/sink.js';
import { createAuxiliaryUsageRecorder, runAuxiliaryText } from './auxiliaryText.js';
import type { TranslateRunner, TranslateRunnerFactory, TranslateUsageMeta } from './engine.js';

const route: SubagentRoute = {
  backend: 'claude',
  group: 'claude',
  model: 'claude-haiku-4-5',
  effort: 'low',
};

function makePoint(id: string): CachePoint {
  return {
    id,
    turn: 1,
    rate: 0,
    at: 1_700_000_000_000,
    model: 'claude-haiku-4-5',
    input: 120,
    create: 0,
    read: 0,
    output: 45,
  };
}

function makeFactory(behavior: 'ok' | 'fail-no-usage' | 'fail-after-usage', pointId: string): TranslateRunnerFactory {
  return {
    create(_step): TranslateRunner {
      return {
        oneShot: true,
        accountId: 'acc-1',
        ready: Promise.resolve(),
        exited: new Promise(() => {}),
        async run(req) {
          const meta: TranslateUsageMeta = { backend: 'claude', account: 'acc-1', accountKind: 'subscription' };
          if (behavior === 'fail-no-usage') throw new Error('network failed');
          req.onUsage?.(makePoint(pointId), meta);
          if (behavior === 'fail-after-usage') throw new Error('stream aborted');
          return { text: '{"summary":"ok","rule":{"hosts":["example.com"]}}', model: 'claude-haiku-4-5' };
        },
        dispose() {},
      };
    },
  };
}

function recordAs(agent: string, idPrefix: string, session: string | null) {
  return createAuxiliaryUsageRecorder({
    idPrefix,
    agent,
    session,
    resolveAccountKind: () => 'subscription',
  });
}

describe('runAuxiliaryText 必填记账', () => {
  const recorded: LedgerRequest[] = [];

  afterEach(() => {
    recorded.length = 0;
    setLedgerSink(null);
  });

  it('规则建议调用一次，账本恰好多一条；标题与关键词各调用一次也各只记一条', async () => {
    setLedgerSink({
      record(r) { recorded.push(r); },
      snapshot() {},
    });

    await runAuxiliaryText(
      { factory: makeFactory('ok', 'msg-rule-1') },
      {
        route,
        systemPrompt: 'rule',
        userMessage: '{}',
        onUsage: recordAs('keep-login-rule', 'keep-login-rule:site-1', null),
      },
    );
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      backend: 'claude',
      id: 'keep-login-rule:site-1:msg-rule-1',
      account: 'acc-1',
      accountKind: 'subscription',
      session: null,
      layer: 'internal',
      agent: 'keep-login-rule',
      toolUseId: null,
      effort: 'low',
      input: 120,
      output: 45,
    });

    await runAuxiliaryText(
      { factory: makeFactory('ok', 'msg-title-1') },
      {
        route,
        systemPrompt: 'title',
        userMessage: 'hello',
        onUsage: recordAs('title', 'title:sess-1', 'sess-1'),
      },
    );
    expect(recorded).toHaveLength(2);
    expect(recorded[1]).toMatchObject({
      id: 'title:sess-1:msg-title-1',
      session: 'sess-1',
      layer: 'internal',
      agent: 'title',
    });
  });

  it('失败的调用按现有规则处理：未上报用量时不记账，已上报用量后再失败仍保留该次已产生的记账', async () => {
    setLedgerSink({
      record(r) { recorded.push(r); },
      snapshot() {},
    });

    await expect(runAuxiliaryText(
      { factory: makeFactory('fail-no-usage', 'msg-fail-1') },
      {
        route,
        systemPrompt: 'rule',
        userMessage: '{}',
        onUsage: recordAs('keep-login-rule', 'keep-login-rule:site-1', null),
      },
    )).rejects.toThrow('network failed');
    expect(recorded).toHaveLength(0);

    await expect(runAuxiliaryText(
      { factory: makeFactory('fail-after-usage', 'msg-fail-2') },
      {
        route,
        systemPrompt: 'rule',
        userMessage: '{}',
        onUsage: recordAs('keep-login-rule', 'keep-login-rule:site-1', null),
      },
    )).rejects.toThrow('stream aborted');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.id).toBe('keep-login-rule:site-1:msg-fail-2');
  });

  it('类型上强制要求提供 onUsage 回调', () => {
    const check = () => runAuxiliaryText(
      { factory: makeFactory('ok', 'msg-type') },
      // @ts-expect-error onUsage is required to prevent unbilled auxiliary calls
      { route, systemPrompt: 'rule', userMessage: '{}' },
    );
    expect(typeof check).toBe('function');
  });

  it('项7b：createAuxiliaryUsageRecorder 产出完整账本行，且 server.ts 所有 runAuxiliaryText 调用均接入该记账函数', () => {
    const emitted: LedgerRequest[] = [];
    const ruleRec = createAuxiliaryUsageRecorder({
      idPrefix: 'keep-login-rule:site-x',
      agent: 'keep-login-rule',
      session: null,
      resolveAccountKind: () => 'subscription',
      emit: r => emitted.push(r),
    });
    ruleRec({
      step: { backend: 'claude', group: 'claude', model: 'claude-haiku-4-5', effort: 'low' },
      point: makePoint('pt-42'),
      meta: { backend: 'claude', account: 'acc-9' },
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      id: 'keep-login-rule:site-x:pt-42',
      layer: 'internal',
      agent: 'keep-login-rule',
      session: null,
      account: 'acc-9',
      accountKind: 'subscription',
      backend: 'claude',
      effort: 'low',
    });

    // 防止 server.ts 里的 runAuxiliaryText 调用被改成空回调或漏接 createAuxiliaryUsageRecorder
    const serverPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../server.ts');
    const serverSrc = fs.readFileSync(serverPath, 'utf8');
    const calls = [...serverSrc.matchAll(/runAuxiliaryText\s*\([\s\S]{0,1200}?\n\s*\);/g)];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const m of calls) {
      expect(m[0]).toContain('onUsage: createAuxiliaryUsageRecorder(');
    }
    expect(serverSrc).toContain("agent: 'title'");
    expect(serverSrc).toContain("agent: 'keep-login-rule'");
  });
});

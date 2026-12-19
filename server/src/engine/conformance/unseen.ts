import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { REQUIRED_CAPS, type EngineError } from '@cosyee/shared';
import {
  fault, type DriverEvent, type DriverInventory, type DriverSession, type DriverStart,
  type EngineAdapter, type NativeSessionRef,
} from '../contract.js';

/** 上层从未见过的引擎类型：只用第一层接口实现，不修改任何消费者代码。 */
export function createUnseenAdapter() {
  const machine = 'local';
  const type = 'unseen';
  const starts: DriverStart[] = [];
  const inventory: DriverInventory = {
    tools: [{ id: 'Read', name: 'Read', category: 'read', source: 'builtin', visible: true }],
    mcp: [],
  };
  const adapter: EngineAdapter = {
    type, label: '陌生引擎', icon: 'u', history: 'runtime',
    capabilities: REQUIRED_CAPS.map((id) => ({ id, version: 1 })),
    async accounts() {
      const ref = (accountId: string) => ({ type, machine, accountId });
      return [
        { ref: ref('one'), label: 'one', state: 'ready', isDefault: true },
        { ref: ref('two'), label: 'two', state: 'ready', isDefault: false },
        { ref: ref('off'), label: 'off', state: 'disabled', isDefault: false },
      ];
    },
    async defaultAccount() { return 'one'; },
    async site() { return { home: tmpdir(), env: {}, mounts: [] }; },
    async guestInstall() { throw fault('UNSUPPORTED', '不安装'); },
    async migrate({ native }) { return { ...native, id: randomUUID() }; },
    async createDriver() {
      return {
        async probe() { return { available: true }; },
        async models() {
          return [{ id: 'u-model', label: 'U', efforts: [], isDefault: true }];
        },
        async quota() { return null; },
        async inventory() { return inventory; },
        async start(spec, emit: (event: DriverEvent) => void): Promise<DriverSession> {
          starts.push(spec);
          const native: NativeSessionRef = spec.native ?? { kind: 'unseen', id: randomUUID() };
          let active: string | undefined;
          const finish = (outcome: 'ok' | 'error' | 'interrupted', text?: string, error?: EngineError) => {
            const turnId = active;
            active = undefined;
            if (!turnId) return;
            emit({ kind: 'turn.end', data: { outcome, text, ...(error ? { error } : {}) } });
          };
          return {
            native,
            async prompt(turn) {
              active = turn.turnId;
              const text = turn.messages.map((m) =>
                m.content.map((c) => c.type === 'text' ? c.text : '').join('')).join('\n');
              emit({
                kind: 'turn.start', data: {
                  turnId: turn.turnId, messageIds: turn.messages.map((m) => m.messageId),
                  startedBy: 'message', startedAt: Date.now(), anchor: turn.turnId,
                },
              });
              if (text.includes('[QUOTA]') && spec.account.accountId === 'one') {
                finish('error', undefined, fault('QUOTA_EXCEEDED', '额度用尽', { retryAt: Date.now() + 1000 }).error);
                return;
              }
              if (text.includes('[STREAM]')) {
                emit({ kind: 'message', data: { type: 'stream_event', event: {
                  type: 'content_block_delta', delta: { type: 'text_delta', text: '你' },
                } } });
                emit({ kind: 'message', data: { type: 'stream_event', event: {
                  type: 'content_block_delta', delta: { type: 'text_delta', text: '好' },
                } } });
                emit({ kind: 'message', data: { type: 'assistant', message: {
                  role: 'assistant', content: [{ type: 'text', text: '你好' }],
                } } });
                emit({ kind: 'usage', data: {
                  requestId: randomUUID(), turnId: turn.turnId, at: Date.now(), scope: 'main',
                  input: 1, output: 1, cacheRead: null, cacheWrite: null,
                } });
                finish('ok', '你好');
                return;
              }
              const reply = '回声:' + (text.split('\n')[0] ?? '');
              emit({ kind: 'message', data: { type: 'assistant', message: {
                role: 'assistant', content: [{ type: 'text', text: reply }],
              } } });
              finish('ok', reply);
            },
            async interrupt() { finish('interrupted'); },
            async configure(patch) {
              const fields: Record<string, { effective: 'now'; actual?: string }> = {};
              if (patch.model !== undefined) fields.model = { effective: 'now', actual: patch.model };
              if (patch.effort !== undefined) fields.effort = { effective: 'now', actual: patch.effort ?? undefined };
              return fields;
            },
            async reply() { return { ok: false, reason: 'stale' }; },
            async inventory() { return inventory; },
            async close() { active = undefined; },
          };
        },
        async release() {},
        async dispose() {},
      };
    },
  };
  return { adapter, type, starts };
}

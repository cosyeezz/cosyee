// 验证四家委派后端（codex、pi、agy、claude）经 GenericDelegateBackend 落盘后，
// 销毁并重建 RuntimeRegistry（模拟服务重启），仍能按 sessionId + nativeSessionRef 续接同一会话。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REQUIRED_CAPS } from '@cosyee/shared';
import {
  fault,
  type DriverEvent,
  type DriverSession,
  type DriverStart,
  type EngineAdapter,
  type NativeSessionRef,
} from '../contract.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { createDelegateBackend } from './delegateBackend.js';

let tmp: string;
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-del-restart-'));
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  expect(path.dirname(tmp)).toBe(os.tmpdir());
  expect(path.basename(tmp)).toMatch(/^cosyee-del-restart-/);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function createResumeTrackingAdapter(type: 'codex' | 'pi' | 'agy' | 'claude') {
  const starts: Array<{ sessionId: string; native?: NativeSessionRef }> = [];
  let seq = 0;

  const makeAdapter = (): EngineAdapter => ({
    type,
    label: `模拟-${type}`,
    icon: 'test',
    history: 'runtime',
    capabilities: REQUIRED_CAPS.map(id => ({ id, version: 1 })),
    async accounts() {
      return [
        { ref: { machine: 'local', type, accountId: 'acc1' }, label: '主账号', state: 'ready', isDefault: true },
      ];
    },
    async defaultAccount() {
      return 'acc1';
    },
    async site() {
      return { home: path.join(tmp, `home-${type}`), env: {}, mounts: [] };
    },
    async guestInstall() {
      throw fault('UNSUPPORTED', '测试不安装');
    },
    async createDriver() {
      return {
        async probe() { return { available: true }; },
        async models() { return [{ id: `${type}-default`, label: '默认', images: false, efforts: [], isDefault: true }]; },
        async inventory() { return { tools: [], mcp: [] }; },
        async start(spec: DriverStart, emit: (e: DriverEvent) => void): Promise<DriverSession> {
          starts.push({ sessionId: spec.sessionId, native: spec.native });
          const native: NativeSessionRef = spec.native ?? { kind: 'fake', id: `${type}-native-${++seq}` };
          return {
            native,
            async inventory() { return { tools: [], mcp: [] }; },
            async prompt(turn) {
              const text = turn.messages
                .flatMap(m => m.content)
                .map(c => (c.type === 'text' ? c.text : ''))
                .join('');
              emit({
                kind: 'turn.start',
                data: {
                  turnId: turn.turnId,
                  messageIds: turn.messages.map(m => m.messageId),
                  startedBy: 'message',
                  startedAt: Date.now(),
                  anchor: turn.turnId,
                },
              });
              const reply = `${type}:${native.id}:${text}`;
              emit({
                kind: 'message',
                data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } },
              });
              emit({ kind: 'turn.end', data: { outcome: 'ok', text: reply } });
            },
            async interrupt() {},
            async reply() { return { ok: true }; },
            async configure() { return {}; },
            async close() { emit({ kind: 'exit', data: { reason: 'closed' } }); },
          };
        },
        async release() {},
        async dispose() {},
      };
    },
  });

  return { makeAdapter, starts };
}

describe('四家委派重启后续接', () => {
  it.each(['codex', 'pi', 'agy', 'claude'] as const)(
    '%s 委派经服务重启（重建 RuntimeRegistry）后按原 sessionId 与 nativeRef 续接',
    async (type) => {
      const dbPath = path.join(tmp, `${type}.sqlite`);
      const cwd = path.join(tmp, `work-${type}`);
      fs.mkdirSync(cwd, { recursive: true });
      const tracker = createResumeTrackingAdapter(type);

      // 重启前：首次委派，产生 sessionId 与原生会话引用
      const reg1 = createHostTestRegistry([tracker.makeAdapter()], { database: dbPath });
      cleanups.push(() => reg1.dispose());
      const backend1 = await createDelegateBackend(reg1, type);
      const r1 = await backend1.run({
        cwd,
        prompt: '第一轮',
        signal: new AbortController().signal,
      });
      expect(r1.stopReason).toBe('end_turn');
      expect(r1.accountId).toBe('acc1');
      expect(r1.response).toBe(`${type}:${type}-native-1:第一轮`);
      expect(tracker.starts).toHaveLength(1);
      expect(tracker.starts[0]!.native).toBeUndefined();

      // 模拟服务重启：销毁旧 RuntimeRegistry，用同一 SQLite 文件重建新 RuntimeRegistry
      await reg1.dispose();

      const reg2 = createHostTestRegistry([tracker.makeAdapter()], { database: dbPath });
      cleanups.push(() => reg2.dispose());
      const backend2 = await createDelegateBackend(reg2, type);
      const r2 = await backend2.run({
        cwd,
        prompt: '第二轮',
        sessionId: r1.sessionId,
        signal: new AbortController().signal,
      });

      expect(r2.stopReason).toBe('end_turn');
      expect(r2.sessionId).toBe(r1.sessionId);
      expect(r2.accountId).toBe(r1.accountId);
      expect(r2.response).toBe(`${type}:${type}-native-1:第二轮`);
      expect(tracker.starts).toHaveLength(2);
      expect(tracker.starts[1]!.sessionId).toBe(r1.sessionId);
      expect(tracker.starts[1]!.native).toEqual({ kind: 'fake', id: `${type}-native-1` });
    },
  );
});

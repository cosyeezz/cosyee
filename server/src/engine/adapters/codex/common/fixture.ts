import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, onTestFinished } from 'vitest';
import type { DriverContext, DriverEvent, DriverMessage, DriverStart, EngineDriver } from '../../../contract.js';
import { testDriverStart, type LegacyDriverStartInput } from '../../../testing/specFixture.js';
import { createCodexDriver } from '../driver.js';
import { createAgyDriver, type AgyOptions } from '../../agy/driver.js';
import type { Family } from './resources.js';
import type { Json } from './rpc.js';
import type { Limits } from './session.js';

export const tools = ['Read', 'Write', 'ExitPlanMode', 'AskUserQuestion'].map((name, i) => ({
  name, category: ['read', 'edit', 'plan', 'ask'][i], inputSchema: { type: 'object' }, description: name,
}));

export function message(text: string): DriverMessage {
  return { messageId: text, source: 'user', content: [{ type: 'text', text }] };
}

export async function fixture(type: Family, limits: Limits = {}, agyOptions: Pick<AgyOptions, 'autoCompactThreshold' | 'autoCompact' | 'retryMs'> = {}) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'engine-c-'));
  const home = path.join(cwd, 'a');
  await mkdir(home);
  const events: DriverEvent[] = [];
  const processes = new Set<number>();
  const cli = type === 'codex'
    ? new URL('../../../testing/fake-app-server.mjs', import.meta.url)
    : new URL('../../agy/fake.mjs', import.meta.url);
  const ctx: DriverContext = {
    workDir: cwd, machine: 'local', platform: process.platform, log() {},
    cli: { command: process.execPath, args: [fileURLToPath(cli)], version: type === 'codex' ? '0.177.1' : undefined },
    host: { async call() { return []; }, async api() { throw Error(); },
      async callTool({ name }) { return { content: [{ type: 'text', text: name }] }; } },
    async fetch() { throw Error('unexpected fetch'); },
    spawn(command, args, o) {
      const child = spawn(command, args, { cwd: o?.cwd, windowsHide: true, stdio: 'pipe',
        env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, HOME: cwd, USERPROFILE: cwd, ...o?.env } });
      const pid = child.pid!;
      processes.add(pid);
      const exited = once(child, 'close').then(([code, signal]) => { processes.delete(pid); return { code, signal }; });
      return { child, pid, exited, async stop() { child.stdin.end(); await exited; } };
    },
  };
  const base: LegacyDriverStartInput = {
    cwd, sessionId: 'session', systemPrompt: 'appended', account: { accountId: 'a', env: {}, home },
    kind: 'chat', model: type === 'codex' ? 'gpt-5.5' : 'gemini-4-hydrogen', effort: 'low',
    unattended: false, ephemeral: false, resources: { revision: '1', skills: [], mcp: [], tools: {}, cosyeeTools: tools },
  };
  const spec: DriverStart = testDriverStart(type, base);
  const driver: EngineDriver = type === 'codex'
    ? createCodexDriver(ctx, { limits })
    : createAgyDriver(ctx, { limits, retryMs: [5, 5], ...agyOptions });
  onTestFinished(async () => {
    await driver.dispose();
    expect(processes.size).toBe(0);
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  });
  const start = (overrides?: Partial<LegacyDriverStartInput>) =>
    driver.start(testDriverStart(type, { ...base, ...overrides }), e => events.push(e));
  const wire = async (): Promise<Json[]> => (await readFile(path.join(cwd, type === 'codex' ? 'rpc.jsonl' : 'wire'), 'utf8'))
    .trim().split('\n').map(line => JSON.parse(line));
  type EventData = { [K in DriverEvent['kind']]: Extract<DriverEvent, { kind: K }>['data'] };
  async function wait<K extends DriverEvent['kind']>(kind: K, n = 1): Promise<EventData[K]> {
    const values = () => events.filter((e): e is Extract<DriverEvent, { kind: K }> => e.kind === kind);
    await expect.poll(() => values().length, { timeout: 6000, interval: 10 }).toBeGreaterThanOrEqual(n);
    return values()[n - 1].data as EventData[K];
  }
  return { ctx, spec, driver, start, wire, wait, events, processes };
}

export const prompt = (text: string) => ({ turnId: text, messages: [message(text)] });

export async function mcp(url: string, method: string, params = {}) {
  const response = await fetch(url, { method: 'POST', body: JSON.stringify({ id: 1, method, params, jsonrpc: '2.0' }) });
  return (await response.json() as Json).result;
}

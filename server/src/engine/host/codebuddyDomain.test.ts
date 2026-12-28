// CodeBuddy 域名规则验收测试（任务书第 11 组）：
// 核对新引擎委派、文本 oneshot、定时任务路径上 withGatewayDomainEnv 规则（默认域名 NO_PROXY + 删除 WORKBUDDY_PROXY_SOURCE）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DIRECT_CIDRS, DEFAULT_DIRECT_DOMAINS } from '@cosyee/shared';
import { createLocalDualRuntime, type LocalDualOptions, type LocalDualRuntime } from './assemble.js';
import { bindLocalDelegates } from './bindLocalDelegates.js';
import { createAppTools } from './appTools.js';
import { applyProxyEnv, PROXY_VARS, resetProxyEnvForTest } from '../../proxy/env.js';
import { resetProxyRuntimeForTest, setProxyRuntime, type ProxyRuntime } from '../../proxy/runtime.js';
import { createEngineRunnerFactory } from './oneshotRunner.js';
import { createScheduledAgent } from './automation.js';
import type { GenericDelegateBackend } from './delegateBackend.js';

const PROXY_PORT = 18991;
const USER_DOMAIN = 'custom-corp.example.com';

const acpSource = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { process.stdout.write('1.0.0\n'); process.exit(0); }
const out = process.env.DCB_OUT;
if (out) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.appendFileSync(out, JSON.stringify({ kind: 'spawn', pid: process.pid, argv, env: process.env }) + '\n');
}
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const notify = (method, params) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
let seq = 0, sid = 'cb-' + process.pid, model = 'cb-model';
const modelList = value => [{ modelId: value, name: 'CB model', description: 'CB model' }];
const configOptions = value => [{ id: 'model', currentValue: value, options: modelList(value).map(m => ({ value: m.modelId, name: m.name, description: m.description })) }];
const sessionResult = (id, value = model) => ({
  sessionId: id,
  models: { currentModelId: value, availableModels: modelList(value) },
  configOptions: configOptions(value),
  modes: { availableModes: [{ id: 'default' }, { id: 'auto' }] },
});
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (!m || m.id == null || !m.method) return;
  const method = m.method, p = m.params || {};
  if (method === 'initialize') return send(m.id, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: false, sse: false } }, authMethods: [] });
  if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
    sid = p.sessionId || ('cb-' + process.pid + '-' + (++seq));
    return send(m.id, sessionResult(sid));
  }
  if (method === 'session/set_config_option' || method === 'session/set_model') return send(m.id, { models: { currentModelId: model, availableModels: modelList(model) }, configOptions: configOptions(model) });
  if (method === 'session/set_mode') return send(m.id, { modes: { currentModeId: p.modeId || 'auto', availableModes: [{ id: 'default' }, { id: 'auto' }] } });
  if (method === 'session/close') return send(m.id, {});
  if (method === 'session/prompt') {
    if (process.env.DCB_REPLY === '1') {
      notify('session/update', { sessionId: p.sessionId || sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cb-ok' } } });
      return send(m.id, { stopReason: 'end_turn' });
    }
    return;
  }
  return send(m.id, {});
});
rl.on('close', () => process.exit(0));
process.stdin.on('end', () => process.exit(0));
`;

const ENV_RESTORE_KEYS = [
  'JAVA_TOOL_OPTIONS', 'GIT_SSH_COMMAND', 'TZ', 'DCB_OUT', 'DCB_REPLY', 'WORKBUDDY_PROXY_SOURCE',
  ...PROXY_VARS.flatMap(k => [k, k.toLowerCase()]),
];

let savedEnv: Record<string, string | undefined> = {};
const cleanups: (() => void | Promise<void>)[] = [];

function sleep(ms: number) { return new Promise<void>(resolve => setTimeout(resolve, ms)); }
function envGetCI(env: Record<string, string | undefined>, name: string) {
  const key = Object.keys(env).find(k => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function readSpawns(file: string) {
  if (!fs.existsSync(file)) return [] as any[];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)).filter(r => r.kind === 'spawn');
}

async function waitSpawns(file: string, count: number, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    const rows = readSpawns(file);
    if (rows.length >= count) return rows;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting spawns: ${rows.length}/${count}`);
    await sleep(25);
  }
}

function setProxy(mode: 'custom' | 'off', directBackends: ('codebuddy' | 'agy')[] = []) {
  for (const name of PROXY_VARS) {
    for (const k of Object.keys(process.env)) if (k.toUpperCase() === name) delete process.env[k];
  }
  const rt: ProxyRuntime = mode === 'off'
    ? { mode: 'off', gatewayPort: null, directCidrs: [], directDomains: [], directBackends: [], browserLang: 'auto', exit: null }
    : {
      mode: 'custom', gatewayPort: PROXY_PORT,
      directCidrs: [...DEFAULT_DIRECT_CIDRS],
      directDomains: [...DEFAULT_DIRECT_DOMAINS, USER_DOMAIN],
      directBackends,
      browserLang: 'auto',
      exit: { ip: '1.2.3.4', country: 'US', timezone: 'America/Los_Angeles', acceptLanguage: 'en-US,en', source: 'test', at: 1 },
    };
  setProxyRuntime(rt);
  applyProxyEnv(rt);
}

async function makeHarness() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-cbdomain-')));
  cleanups.push(() => {
    if (!root.startsWith(os.tmpdir() + path.sep) || !path.basename(root).startsWith('cosyee-cbdomain-')) {
      throw new Error('unexpected temp path: ' + root);
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const work = path.join(root, 'work');
  const runs = path.join(root, 'runs');
  const cbDir = path.join(root, 'accounts', 'codebuddy');
  const agyDir = path.join(root, 'accounts', 'agy');
  for (const d of [work, runs, cbDir, agyDir]) fs.mkdirSync(d, { recursive: true });
  const cbScript = path.join(root, 'codebuddy.cjs');
  fs.writeFileSync(cbScript, acpSource);
  const acpTemplate = path.join(work, 'acp');
  fs.writeFileSync(acpTemplate, acpSource);
  const preload = path.join(root, 'acp-preload.cjs');
  fs.writeFileSync(preload, String.raw`
const fs = require('node:fs');
const path = require('node:path');
try {
  const target = process.argv[1] ? path.resolve(process.argv[1]) : '';
  if (target && path.basename(target) === 'acp' && !fs.existsSync(target) && process.env.DCB_ACP_TEMPLATE) {
    fs.writeFileSync(target, fs.readFileSync(process.env.DCB_ACP_TEMPLATE));
  }
} catch {}
`);

  vi.stubEnv('COSYEE_CODEBUDDY', cbScript);
  vi.stubEnv('COSYEE_HOME', path.join(root, 'cosyee-home'));
  vi.stubEnv('DCB_ACP_TEMPLATE', acpTemplate);
  vi.stubEnv('NODE_OPTIONS', [process.env.NODE_OPTIONS, '--require', preload].filter(Boolean).join(' '));

  const runtime: LocalDualRuntime = createLocalDualRuntime({
    accounts: {
      listAsync: async () => ({ list: [] }), dirFor: () => undefined, activeId: () => '',
      subagentClaudeId: () => '', sessionAccountState: () => ({ id: '', missing: true }), resolveApi: () => null,
    },
    codexAccounts: { list: () => ({ list: [] }), accountFor: () => null },
    agy: {
      accounts: {
        list: () => ({ list: [{ id: 'agy1', label: 'Agy', loggedIn: true, active: true, disabled: false }] }),
        accountFor: (id: string) => id === 'agy1' ? { dir: agyDir } : null,
      },
      watch: () => () => {},
      env: { ...process.env, COSYEE_AGY: process.execPath },
    },
    codebuddy: {
      accounts: {
        list: () => ({ list: [{ id: 'cb1', label: 'CB', loggedIn: true, active: true, disabled: false }] }),
        accountFor: (id: string) => id === 'cb1' ? { dir: cbDir } : null,
        noteQuota: () => {},
      },
      env: { ...process.env, COSYEE_CODEBUDDY: cbScript },
    },
    createAppTools,
    database: path.join(root, 'engine.sqlite'),
  } as unknown as LocalDualOptions);

  const table = {
    claude: {} as any, codex: {} as any, pi: {} as any, agy: {} as any, codebuddy: {} as any,
  } as Record<string, GenericDelegateBackend>;
  const unbind = await bindLocalDelegates(runtime.registry, table as any, { owns: () => true, readId: async () => null });
  cleanups.push(async () => {
    try { unbind(); } catch { /* ignore */ }
    await runtime.dispose().catch(() => {});
  });
  return { root, work, runs, runtime, table, unbind };
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_RESTORE_KEYS.map(k => [k, process.env[k]]));
  for (const k of ENV_RESTORE_KEYS) delete process.env[k];
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch { /* ignore */ }
  }
  vi.unstubAllEnvs();
  for (const k of ENV_RESTORE_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetProxyEnvForTest();
  resetProxyRuntimeForTest();
});

describe('11. CodeBuddy 域名规则各路径', () => {
  it('委派路径：代理开启删除 WORKBUDDY_PROXY_SOURCE 且 NO_PROXY 仅保留默认域名；代理关闭保留；直连开先删来源再清代理', async () => {
    // 非直连 + 代理开启
    {
      const h = await makeHarness();
      try {
        process.env.WORKBUDDY_PROXY_SOURCE = 'system';
        setProxy('custom', []);
        const file = path.join(h.runs, 'cb-delegate-proxied.jsonl');
        process.env.DCB_OUT = file;
        const ac = new AbortController();
        const task = h.table.codebuddy.run({
          cwd: h.work, prompt: 'cb proxied', routeAccountId: 'cb1', parentSessionId: 'p1', taskId: 't1', signal: ac.signal,
        }).catch((e: unknown) => e);
        const rows = await waitSpawns(file, 2);
        const rec = rows[1];
        expect(envGetCI(rec.env, 'WORKBUDDY_PROXY_SOURCE')).toBeUndefined();
        expect(envGetCI(rec.env, 'HTTPS_PROXY')).toBe(`http://127.0.0.1:${PROXY_PORT}`);
        expect(envGetCI(rec.env, 'NO_PROXY')).not.toContain(USER_DOMAIN);
        expect(envGetCI(rec.env, 'NO_PROXY')).toContain('localhost');
        ac.abort();
        await Promise.race([task, sleep(1200)]);
      } finally {
        h.unbind();
        await h.runtime.dispose().catch(() => {});
      }
    }

    // 直连开 + 代理开启：WORKBUDDY_PROXY_SOURCE 仍被删除，代理变量被清理
    {
      const h = await makeHarness();
      try {
        process.env.WORKBUDDY_PROXY_SOURCE = 'system';
        setProxy('custom', ['codebuddy']);
        const file = path.join(h.runs, 'cb-delegate-direct.jsonl');
        process.env.DCB_OUT = file;
        const ac = new AbortController();
        const task = h.table.codebuddy.run({
          cwd: h.work, prompt: 'cb direct', routeAccountId: 'cb1', parentSessionId: 'p1', taskId: 't2', signal: ac.signal,
        }).catch((e: unknown) => e);
        const rows = await waitSpawns(file, 2);
        const rec = rows[1];
        expect(envGetCI(rec.env, 'WORKBUDDY_PROXY_SOURCE')).toBeUndefined();
        expect(envGetCI(rec.env, 'HTTPS_PROXY')).toBeUndefined();
        ac.abort();
        await Promise.race([task, sleep(1200)]);
      } finally {
        h.unbind();
        await h.runtime.dispose().catch(() => {});
      }
    }

    // 代理关闭：保留 WORKBUDDY_PROXY_SOURCE
    {
      const h = await makeHarness();
      try {
        process.env.WORKBUDDY_PROXY_SOURCE = 'system';
        setProxy('off');
        const file = path.join(h.runs, 'cb-delegate-off.jsonl');
        process.env.DCB_OUT = file;
        const ac = new AbortController();
        const task = h.table.codebuddy.run({
          cwd: h.work, prompt: 'cb off', routeAccountId: 'cb1', parentSessionId: 'p1', taskId: 't3', signal: ac.signal,
        }).catch((e: unknown) => e);
        const rows = await waitSpawns(file, 2);
        const rec = rows[1];
        expect(envGetCI(rec.env, 'WORKBUDDY_PROXY_SOURCE')).toBe('system');
        expect(envGetCI(rec.env, 'HTTPS_PROXY')).toBeUndefined();
        ac.abort();
        await Promise.race([task, sleep(1200)]);
      } finally {
        h.unbind();
        await h.runtime.dispose().catch(() => {});
      }
    }
  }, 120000);

  it('文本 oneshot 与定时任务路径同样应用 CodeBuddy 域名规则，且不影响其他 ACP', async () => {
    // 文本 oneshot
    {
      const h = await makeHarness();
      try {
        process.env.WORKBUDDY_PROXY_SOURCE = 'system';
        setProxy('custom', []);
        const file = path.join(h.runs, 'cb-text.jsonl');
        process.env.DCB_OUT = file;
        const factory = createEngineRunnerFactory({
          registry: h.runtime.registry, cwd: h.work,
          candidates: route => route.backend === 'codebuddy' ? ['cb1'] : [],
          accountKind: () => 'subscription',
        });
        const runner = factory.create({ backend: 'codebuddy', group: 'codebuddy', model: null, effort: null });
        const ac = new AbortController();
        const task = runner.run({ lang: 'zh', text: 'cb text', signal: ac.signal, onDelta() {} }).catch((e: unknown) => e);
        const rows = await waitSpawns(file, 2);
        expect(envGetCI(rows[1].env, 'WORKBUDDY_PROXY_SOURCE')).toBeUndefined();
        expect(envGetCI(rows[1].env, 'NO_PROXY')).not.toContain(USER_DOMAIN);
        ac.abort();
        await Promise.race([task, sleep(1200)]);
        runner.dispose();
      } finally {
        h.unbind();
        await h.runtime.dispose().catch(() => {});
      }
    }

    // 定时任务 automation
    {
      const h = await makeHarness();
      try {
        process.env.WORKBUDDY_PROXY_SOURCE = 'system';
        process.env.DCB_REPLY = '1';
        setProxy('custom', []);
        const file = path.join(h.runs, 'cb-auto.jsonl');
        process.env.DCB_OUT = file;
        const runScheduled = createScheduledAgent({
          engine: { registry: h.runtime.registry, toolkitCommand: 'cosyee-toolkit' },
          supports: () => true,
          owns: () => false,
        });
        const res = await runScheduled({
          kind: 'agent', backend: 'codebuddy', account: 'cb1', cwd: h.work, prompt: 'cb auto', session: 'new',
        }, {
          id: 'run-cb', taskName: 'cb-domain', number: 1, signal: AbortSignal.timeout(20000), onSession() {},
        });
        expect(res.status).toBe('ok');
        const rows = readSpawns(file);
        expect(rows.length).toBeGreaterThanOrEqual(1);
        expect(envGetCI(rows[rows.length - 1].env, 'WORKBUDDY_PROXY_SOURCE')).toBeUndefined();
        expect(envGetCI(rows[rows.length - 1].env, 'NO_PROXY')).not.toContain(USER_DOMAIN);
      } finally {
        h.unbind();
        await h.runtime.dispose().catch(() => {});
      }
    }

    // 非 CodeBuddy 的 ACP（Agy）不受 CodeBuddy 规则影响（保留 WORKBUDDY_PROXY_SOURCE）
    {
      const h = await makeHarness();
      try {
        process.env.WORKBUDDY_PROXY_SOURCE = 'system';
        setProxy('custom', []);
        const file = path.join(h.runs, 'agy-other.jsonl');
        process.env.DCB_OUT = file;
        const ac = new AbortController();
        const task = h.table.agy.run({
          cwd: h.work, prompt: 'agy other', routeAccountId: 'agy1', parentSessionId: 'p1', taskId: 't4', signal: ac.signal,
        }).catch((e: unknown) => e);
        const rows = await waitSpawns(file, 2);
        expect(envGetCI(rows[1].env, 'WORKBUDDY_PROXY_SOURCE')).toBe('system');
        ac.abort();
        await Promise.race([task, sleep(1200)]);
      } finally {
        h.unbind();
        await h.runtime.dispose().catch(() => {});
      }
    }
  }, 120000);
});

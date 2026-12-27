// 每个会话的配置（模型 / 强度）：持久化到 state.json、随会话列表下发、旧会话从记录里推断模型。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubFixtureHome } from '../test-setup/fixture-home.js';
import { TestStores } from '../test-setup/state-stores.js';
import { WebSocket } from 'ws';
import { encodeCwd } from './engine/shared/pathIds.js';
import { type RunningServer, startServer } from './server.js';
import { SessionStore } from './session/store.js';
import { scanLines } from './engine/shared/history.js';
import { StateStore } from './workspaces.js';

const A = '356bef19-b6ff-4428-a37c-12134e4e2bfd';
const B = '11111111-2222-4333-8444-555555555555';

const retired = '22222222-2222-4222-8222-222222222222';
const pi = '33333333-3333-4333-8333-333333333333';
const original = { model: 'sonnet', effort: 'medium' } as const;

let tmp: string;
let wsDir: string;
const stores = new TestStores();
let srv: RunningServer;
let stateFile: string;

const line = (o: unknown) => JSON.stringify(o) + '\n';
const user = (text: string) => line({ type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: text } });
const asst = (model: string, extra: Record<string, unknown> = {}) =>
  line({ type: 'assistant', timestamp: '2026-01-01T00:00:01Z', ...extra, message: { id: 'm', model, role: 'assistant', content: [{ type: 'text', text: 'hi' }] } });

function putSession(id: string, body: string): void {
  const dir = path.join(tmp, 'claude', 'projects', encodeCwd(wsDir));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), body);
}

function setupHome() {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-cfg-'));
  stubFixtureHome(tmp);
}

function cleanupHome() {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
}

async function setupServer() {
  setupHome();
  wsDir = path.join(tmp, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  // A：旧会话，没有配置记录；主线程最后一条 assistant 是 sonnet，子代理（sidechain）与 synthetic 不算
  putSession(A, user('hello') + asst('claude-opus-5-5') + user('again') + asst('claude-sonnet-5-5-20260101') + asst('claude-haiku-5-5', { isSidechain: true }) + asst('<synthetic>'));
  putSession(B, user('hello b') + asst('claude-opus-5-5'));
  stateFile = path.join(tmp, 'state.json');
  putSession(retired, user('old conversation'));
  fs.writeFileSync(path.join(tmp, 'session-engines.json'), JSON.stringify({
    [retired]: { engine: 'retired', accountId: 'old', nativeId: 'native' },
    [pi]: { engine: 'pi', accountId: 'pi-account' },
  }));
  fs.writeFileSync(stateFile, JSON.stringify({ sessionConfigs: { [retired]: original, [pi]: original } }));
  srv = await startServer({ port: 0, webDist: null, stateFile });
  srv.workspaces.add(wsDir);
}

const list = async (): Promise<Array<{ id: string; config?: unknown; lastModel?: string }>> =>
  (await fetch(`http://127.0.0.1:${srv.port}/api/sessions?cwd=${encodeURIComponent(wsDir)}`)).json() as never;

describe('transcript 扫描：最后一条主线程 assistant 的模型', () => {
  it('跳过 sidechain 与 synthetic', () => {
    const s = scanLines([
      JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } }),
      JSON.stringify({ type: 'assistant', isSidechain: true, message: { model: 'claude-haiku-5-5' } }),
      JSON.stringify({ type: 'assistant', message: { model: '<synthetic>' } }),
    ]);
    expect(s.model).toBe('claude-opus-5-5');
  });
});

describe('会话配置持久化与下发', () => {
  beforeAll(setupServer);
  afterEach(() => stores.close());
  afterAll(async () => {
    try { await srv?.stop(); } finally { cleanupHome(); }
  });

  it('未知引擎会话可列出，配置写入保留历史值，去重区分引擎', async () => {
    const row = (await list()).find(r => r.id === retired);
    expect(row).toMatchObject({ account: 'old', config: original });
    expect(row).not.toHaveProperty('engine');
    srv.manager['sessionStore']!.setConfig(retired, { model: 'opus', effort: 'high' });
    srv.manager['sessionStore']!.setConfig(pi, original);
    await srv.store.idle();
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')).sessionConfigs;
    expect(saved[retired]).toEqual(original);
    expect(saved[pi]).toEqual({ ...original, engine: 'pi' });
  });

  it('没有记录的旧会话带 lastModel（最后一条主线程 assistant 的模型），不带 config', async () => {
    const rows = await list();
    const a = rows.find((r) => r.id === A)!;
    expect(a.config).toBeUndefined();
    expect(a.lastModel).toBe('claude-sonnet-5-5-20260101');
  });

  it('WS config 消息：没有进程也记下；列表带 config，且优先于推断；落盘；其它会话不受影响', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
    await new Promise((r) => ws.on('open', r));
    const errs: unknown[] = [];
    ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.t === 'error') errs.push(m); });
    ws.send(JSON.stringify({ t: 'config', sessionId: A, config: { model: 'opus', effort: 'xhigh', ultracode: true } }));
    ws.send(JSON.stringify({ t: 'config', sessionId: B, config: { model: 'haiku', effort: 'low' } }));
    const start = Date.now();
    while (!srv.store.state.sessionConfigs[B] && Date.now() - start < 3000) await new Promise((r) => setTimeout(r, 20));
    ws.close();
    expect(errs).toEqual([]);
    const rows = await list();
    expect(rows.find((r) => r.id === A)).toMatchObject({ config: { model: 'opus', effort: 'xhigh', ultracode: true } });
    expect(rows.find((r) => r.id === A)!.lastModel).toBeUndefined();
    expect(rows.find((r) => r.id === B)).toMatchObject({ config: { model: 'haiku', effort: 'low' } });
    await srv.store.idle();
    const reloaded = stores.track(new StateStore(stateFile));
    expect(reloaded.accountDb.migrationId).toBe(srv.store.accountDb.migrationId);
    expect(reloaded.state.sessionConfigs[A]).toEqual({ model: 'opus', effort: 'xhigh', ultracode: true });
    expect(reloaded.state.sessionConfigs[B]).toEqual({ model: 'haiku', effort: 'low' });
  });

  it('非法配置被拒绝，不写入', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
    await new Promise((r) => ws.on('open', r));
    const msgs: Array<{ t: string }> = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.send(JSON.stringify({ t: 'config', sessionId: A, config: { model: 'bad model!', effort: 'low' } }));
    const start = Date.now();
    while (!msgs.some((m) => m.t === 'error') && Date.now() - start < 3000) await new Promise((r) => setTimeout(r, 20));
    ws.close();
    expect(msgs.some((m) => m.t === 'error')).toBe(true);
    expect(srv.store.state.sessionConfigs[A]!.model).toBe('opus');
  });
});

describe('state.json 清洗', () => {
  beforeEach(setupHome);
  afterEach(async () => {
    try { await stores.close(); } finally { cleanupHome(); }
  });

  it.each(['sonnet', 'provider/model'])('未知引擎配置旁路持久化，保存其它会话后仍保留并可显式删除（%s）', async (model) => {
    const f = path.join(tmp, `unknown-engine-${model.replace('/', '-')}.json`);
    const config = { engine: 'future', model, effort: 'medium', ultracode: true, permissionMode: 'plan' };
    fs.writeFileSync(f, JSON.stringify({ sessionConfigs: {
      [A]: { ...config, nativeId: 'must-not-enter-config' },
      [B]: { model: 'sonnet', effort: 'medium' },
    } }));
    const store = stores.track(new StateStore(f));
    expect(store.state.sessionConfigs[B]).toEqual({ model: 'sonnet', effort: 'medium' });
    expect(store.state.sessionConfigs[A]).toBeUndefined();
    store.state.sessionConfigs[B] = { model: 'sonnet', effort: 'low' };
    store.save();
    await stores.close();
    const reloaded = stores.track(new StateStore(f));
    expect(reloaded.state.sessionConfigs[A]).toBeUndefined();
    expect(reloaded.state.sessionConfigs[B]).toEqual({ model: 'sonnet', effort: 'low' });
    expect(JSON.parse(fs.readFileSync(f, 'utf8')).sessionConfigs[A]).toEqual(config);
    const sessions = new SessionStore({ state: reloaded, enginesFile: path.join(tmp, `engines-${model.replace('/', '-')}.json`) });
    expect(sessions.remove(A)).toBe(true);
    await reloaded.idle();
    expect(JSON.parse(fs.readFileSync(f, 'utf8')).sessionConfigs[A]).toBeUndefined();
  });

  it('丢弃不合法的 sessionConfigs / disabledTools 条目', async () => {
    const f = path.join(tmp, 'dirty.json');
    fs.writeFileSync(f, JSON.stringify({
      sessionConfigs: {
        [A]: { model: 'opus', effort: 'high' },
        '../x': { model: 'opus', effort: 'high' },
        [B]: { model: 'opus', effort: 'bogus' },
      },
      disabledTools: ['NotebookEdit', 'WebFetch', 'mcp__a__b', 'mcp__bad', 'bad name', 'NotebookEdit', 3, 'mcp__cosyee__delegate', 'mcp__cosyee__custom'],
      knownTools: ['Bash', 'mcp__a__b', 'mcp__bad', 'Read', 'Bash', null, 'mcp__cosyee__delegate'],
    }));
    const s = stores.track(new StateStore(f)).state;
    expect(Object.keys(s.sessionConfigs)).toEqual([A]);
    // 合法的外部 mcp__<server>__<tool> 与 mcp__cosyee__* 均保留，非法 mcp__bad 丢弃，锁定工具从 disabledTools 中剔除
    expect(s.disabledTools).toEqual(['NotebookEdit', 'mcp__a__b', 'mcp__cosyee__custom']);
    expect(s.knownTools).toEqual(['Bash', 'mcp__a__b', 'Read', 'mcp__cosyee__delegate']);
  });

  it('Codex 配置允许真实档位与 default 占位；其他引擎仍拒绝 Codex 扩展档位', () => {
    const f = path.join(tmp, 'codex-efforts.json');
    const agySid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const futureSid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    fs.writeFileSync(f, JSON.stringify({
      defaults: { engine: 'codex', model: 'gpt-5', effort: 'default' },
      engineConfigs: {
        'codex:default': { engine: 'codex', model: 'gpt-5', effort: 'persistent' },
        'agy:default': { engine: 'agy', model: 'gemini', effort: 'persistent' },
      },
      sessionConfigs: {
        [A]: { engine: 'codex', model: 'gpt-5', effort: 'default' },
        [B]: { engine: 'codex', model: 'gpt-5', effort: 'persistent' },
        [agySid]: { engine: 'agy', model: 'gemini', effort: 'persistent' },
        [futureSid]: { engine: 'future', model: 'x', effort: 'default' },
      },
    }));
    const s = stores.track(new StateStore(f)).state;
    expect(s.defaults).toEqual({ model: 'gpt-5', effort: 'default' });
    expect(s.engineConfigs).toEqual({ 'codex:default': { engine: 'codex', model: 'gpt-5', effort: 'persistent' } });
    expect(s.sessionConfigs[A]).toEqual({ engine: 'codex', model: 'gpt-5', effort: 'default' });
    expect(s.sessionConfigs[B]).toEqual({ engine: 'codex', model: 'gpt-5', effort: 'persistent' });
    expect(s.sessionConfigs[agySid]).toBeUndefined();
    expect(s.sessionConfigs[futureSid]).toBeUndefined();
    expect(s.unknownSessionConfigs?.[futureSid]).toEqual({ engine: 'future', model: 'x', effort: 'default' });
  });

  it.each([['codebuddy', 'high'], ['dsh', 'high'], ['kirocli', 'default']] as const)('%s 的会话配置和默认配置重启后还在', (engine, effort) => {
    const f = path.join(tmp, `acp-config-${engine}.json`);
    const kept = { engine, model: 'm', effort, permissionMode: 'plan' };
    fs.writeFileSync(f, JSON.stringify({
      engineConfigs: { [engine + ':a']: { engine, model: 'm', effort: 'default' }, [engine + ':b']: { engine, model: 'm', effort: 'bad value' } },
      sessionConfigs: { [A]: kept, [B]: { engine, model: 'm', effort: engine === 'kirocli' ? 'high' : 'bad value' } },
    }));
    const s = stores.track(new StateStore(f)).state;
    expect(s.engineConfigs).toEqual({ [engine + ':a']: { engine, model: 'm', effort: 'default' } });
    expect(s.sessionConfigs[A]).toEqual(kept);
    expect(s.sessionConfigs[B]).toBeUndefined();
  });
});

// COSYEE_ENGINE_V2 的三种取值：不设走原执行器，direct 走新引擎，非法值拒绝启动且不留锁。
// Claude 用假 CLI 真实启动一次；Codex、Pi 只看交给了哪个工厂。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { NATIVE_SUBAGENT_TOOLS } from './delegate/mcp.js';
import { DualApplication, isV2 } from './engine/host/application.js';
import { type RunningServer, startServer } from './server.js';

const legacy = vi.hoisted(() => ({ made: [] as string[] }));
vi.mock('./engine/codex/index.js', async original => ({ ...await original<object>(),
  createCodexEngine: () => { legacy.made.push('codex'); throw new Error('原执行器'); } }));
vi.mock('./engine/pi/index.js', async original => ({ ...await original<object>(),
  createPiEngine: () => { legacy.made.push('pi'); throw new Error('原执行器'); } }));
vi.mock('./delegate/codex.js', async original => ({ ...await original<object>(), resolveCodexInfo: () => ({ execPath: 'fake-codex' }) }));
vi.mock('./delegate/pi.js', async original => ({ ...await original<object>(), resolvePiInfo: () => ({ rawPath: 'fake-pi' }) }));

const FAKE = String.raw`
const fs = require('fs');
const log = (kind, value) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify([kind, value]) + '\n');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('2.1.351'); process.exit(0); }
log('args', argv);
// 设置可能写在私有文件里，进程退出后会删，启动时就要读出来。
const settings = argv[argv.indexOf('--settings') + 1];
log('settings', JSON.parse(settings.startsWith('{') ? settings : fs.readFileSync(settings, 'utf8')));
const models = ['default', 'haiku', 'sonnet', 'opus'].map(value => ({ value, displayName: value,
  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 200000 }));
let buf = '';
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.type === 'user') {
      if (process.env.FAKE_NOTE) fs.writeFileSync(process.env.FAKE_NOTE, '- 手动修改 #3');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }) + '\n');
    }
    if (m.type !== 'control_request') continue;
    const sub = m.request.subtype;
    if (sub === 'apply_flag_settings') log('apply', m.request.settings);
    const body = sub === 'initialize' ? { models } : sub === 'mcp_status' ? { mcpServers: [] }
      : sub === 'get_context_usage' ? { categories: [], systemTools: [], totalTokens: 10, maxTokens: 200000, percentage: 1 } : {};
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: body } }) + '\n');
  }
});
`;

let root: string, cwd: string, stateFile: string, logFile: string;
let srv: RunningServer | undefined;
const SID = '0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9b01';

beforeEach(() => {
  legacy.made.length = 0;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-engine-switch-'));
  cwd = path.join(root, 'ws');
  stateFile = path.join(root, 'state.json');
  logFile = path.join(root, 'log.txt');
  const claude = path.join(root, 'claude');
  fs.mkdirSync(cwd);
  fs.mkdirSync(claude);
  fs.writeFileSync(path.join(claude, '.credentials.json'), JSON.stringify({ claudeAiOauth: { refreshToken: 'test-refresh-token' } }));
  const js = path.join(root, 'fake.cjs');
  fs.writeFileSync(js, FAKE);
  const win = process.platform === 'win32';
  const cli = path.join(root, win ? 'claude.cmd' : 'claude-cli');
  fs.writeFileSync(cli, win ? `@"${process.execPath}" "${js}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
  vi.stubEnv('COSYEE_HOME', path.join(root, 'home'));
  vi.stubEnv('COSYEE_CLAUDE', cli);
  vi.stubEnv('FAKE_LOG', logFile);
  vi.stubEnv('COSYEE_ENGINE_V2', undefined);
});

afterEach(async () => {
  await srv?.stop();
  srv = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const start = async (setting?: string) => {
  vi.stubEnv('COSYEE_ENGINE_V2', setting);
  srv = await startServer({ port: 0, webDist: null, stateFile });
  srv.workspaces.add(cwd);
  return srv;
};
const post = (url: string, body: unknown) => fetch(`http://127.0.0.1:${srv!.port}${url}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const seen = (kind: string) => fs.existsSync(logFile)
  ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(l => l[0] === kind).map(l => l[1]) : [];
const denied = () => seen('settings').at(-1).permissions.deny as string[];

/** 账号准入另有测试，这里只替换账号查询，观察 Manager 选了哪个执行器。 */
function pick(engine: 'codex' | 'pi') {
  const manager = srv!.manager as any;
  const id = engine === 'codex' ? '0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9b02' : '0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9b03';
  vi.spyOn(manager, 'knownBinding').mockReturnValue({ engine, accountId: 'one' });
  vi.spyOn(manager, 'engineAccount').mockReturnValue({ id: 'one', dir: root });
  vi.spyOn(manager, 'acquireRunnerUse').mockReturnValue(undefined);
  vi.spyOn(manager, 'buildRunner').mockImplementation((...a: any[]) => a[5]({ sessionId: id, cwd, hooks: {} }));
  return () => manager.createEngine(id, cwd, true, { model: 'm', effort: 'low' }, false);
}

describe('不设 COSYEE_ENGINE_V2', () => {
  it('三个引擎都走原执行器，不建新引擎库', async () => {
    const create = vi.spyOn(DualApplication.prototype, 'create');
    await start();
    expect((await post(`/api/context/${SID}/refresh`, { cwd, draft: true })).status).toBe(200);
    const runner = (srv!.manager as any).runners.get(SID);
    expect(runner).toBeDefined();
    expect(isV2(runner)).toBe(false);
    expect(denied()).toEqual([...NATIVE_SUBAGENT_TOOLS]);
    for (const engine of ['codex', 'pi'] as const) expect(pick(engine)).toThrow('原执行器');
    expect(legacy.made).toEqual(['codex', 'pi']);
    expect(create).not.toHaveBeenCalled();
    expect(fs.readdirSync(root).filter(name => /^engine-v2|topology/.test(name))).toEqual([]);
  }, 30_000);
});

describe('COSYEE_ENGINE_V2=direct', () => {
  it('Claude 走新引擎，停用名单在启动参数和运行中都完整下发', async () => {
    await start('direct');
    expect((await post('/api/tools', { name: 'NotebookEdit', enabled: false })).status).toBe(200);
    // 新引擎不为草稿预启动进程，要真发一条消息。
    const ws = new WebSocket(`ws://127.0.0.1:${srv!.port}/ws`);
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    const file = path.join(cwd, '.cosyee', 'notes', SID, 'notes.md');
    vi.stubEnv('FAKE_NOTE', file);
    const updates: unknown[] = [];
    ws.on('message', data => {
      const msg = JSON.parse(String(data));
      if (msg.t === 'decisions' && msg.sessionId === SID) updates.push(msg.items);
    });
    ws.send(JSON.stringify({ t: 'subscribe', sessionId: SID }));
    ws.send(JSON.stringify({ t: 'send', sessionId: SID, cwd, text: '你好', config: { model: 'haiku', effort: 'low' }, isNew: true }));
    const argv = await vi.waitFor(() => { expect(seen('settings')).not.toEqual([]); return seen('args').at(-1) as string[]; }, 10_000);
    try {
      await vi.waitFor(() => expect(updates).toContainEqual([expect.objectContaining({ text: '手动修改 #3' })]), 5000);
    } finally { ws.close(); }
    expect(isV2((srv!.manager as any).runners.get(SID))).toBe(true);
    expect(denied()).toEqual(expect.arrayContaining(['NotebookEdit', ...NATIVE_SUBAGENT_TOOLS]));
    // 系统提示词是多行的，经 claude.cmd 转发时只压平换行，后面的参数不能丢。
    const prompt = argv[argv.indexOf('--append-system-prompt') + 1]!;
    expect(prompt.length).toBeGreaterThan(200);
    expect(prompt).toContain(file.replace(/\\/g, '/'));
    expect(prompt.includes('\n')).toBe(process.platform !== 'win32');
    expect(argv).toContain('--session-id');

    await post('/api/tools', { name: 'LSP', enabled: false });
    await vi.waitFor(() => expect(seen('apply').at(-1)?.permissions.deny)
      .toEqual(expect.arrayContaining(['NotebookEdit', 'LSP', ...NATIVE_SUBAGENT_TOOLS])), 5000);
    await post('/api/tools', { name: 'NotebookEdit', enabled: true });
    await vi.waitFor(() => {
      const deny = seen('apply').at(-1)?.permissions.deny;
      expect(deny).toEqual(expect.arrayContaining(['LSP', ...NATIVE_SUBAGENT_TOOLS]));
      expect(deny).not.toContain('NotebookEdit');
    }, 5000);
  }, 30_000);

  it('Codex 与 Pi 交给新引擎', async () => {
    const create = vi.spyOn(DualApplication.prototype, 'create').mockImplementation(() => { throw new Error('新引擎'); });
    await start('direct');
    for (const engine of ['codex', 'pi'] as const) expect(pick(engine)).toThrow('新引擎');
    expect(create.mock.calls.map(([c]) => c.engine)).toEqual(['codex', 'pi']);
    expect(legacy.made).toEqual([]);
  }, 30_000);
});

describe('配置有误', () => {
  it.each(['', 'on', 'direct ', 'wsl2', 'wsl2:1.2.3:latest'])('%j 拒绝启动，改正后同一目录可以启动', async setting => {
    await expect(start(setting)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await start('direct');
  }, 30_000);

  it('拓扑文件损坏时拒绝启动并释放锁', async () => {
    const file = path.join(root, 'network-topology.json');
    fs.writeFileSync(file, '{');
    await expect(start('direct')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    fs.unlinkSync(file);
    await start('direct');
  }, 30_000);

  it('与启动参数同时给出时拒绝，不占锁', async () => {
    vi.stubEnv('COSYEE_ENGINE_V2', 'direct');
    await expect(startServer({ port: 0, webDist: null, stateFile, enginePlacement: {} as never })).rejects.toThrow('不能同时配置');
    await start('direct');
  }, 30_000);
});

// 内置工具的启用 / 停用：POST /api/tool-profile 校验、落盘、启动时经 --settings 的 permissions.deny 下发、
// 运行中经 apply_flag_settings 整体替换，并随上下文用量带给前端。用假 claude 记录收到的参数与控制请求。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SUBAGENTS, type SubagentConfig, type SubagentState } from '@cosyee/shared';
import type { Client } from './claude/manager.js';
import * as cliProcess from './cli/process.js';
import { DELEGATE_TOOL_NAMES, NATIVE_SUBAGENT_TOOLS } from './delegate/mcp.js';
import { type RunningServer, startServer } from './server.js';

const fixedDeny = [...NATIVE_SUBAGENT_TOOLS, 'EnterPlanMode', 'ExitPlanMode'];
let tmp: string;
let srv: RunningServer;
let stateFile: string;
let logFile: string;
let cwd: string;
const saved: Record<string, string | undefined> = {};

const FAKE = String.raw`
const fs = require('fs');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('2.1.351'); process.exit(0); }
// --settings 可能指向临时文件，在 CLI 退出前记录实际内容。
const idx = argv.indexOf('--settings');
if (idx >= 0 && !argv[idx + 1].startsWith('{')) argv[idx + 1] = fs.readFileSync(argv[idx + 1], 'utf8');
const models = ['default', 'haiku', 'sonnet', 'opus'].map(value => ({ value, displayName: value,
  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 200000 }));
const sidIdx = argv.indexOf('--session-id') >= 0 ? argv.indexOf('--session-id') : argv.indexOf('--resume');
const sid = sidIdx >= 0 ? argv[sidIdx + 1] : '';
fs.appendFileSync(process.env.FAKE_LOG, 'ARGS ' + JSON.stringify(argv) + '\n');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.type === 'user') {
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }) + '\n');
      continue;
    }
    if (m.type !== 'control_request') continue;
    const sub = m.request.subtype;
    fs.appendFileSync(process.env.FAKE_LOG, 'CTRL ' + sub + ' ' + JSON.stringify(m.request.settings || null) + '\n');
    fs.appendFileSync(process.env.FAKE_LOG, 'SCTRL ' + sid + ' ' + sub + ' ' + JSON.stringify(m.request.settings || null) + '\n');
    let body = sub === 'initialize' ? { models } : sub === 'mcp_status' ? { mcpServers: [] } : {};
    if (sub === 'get_context_usage') body = { categories: [], systemTools: [], totalTokens: 10, maxTokens: 200000, percentage: 10 };
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: body } }) + '\n');
  }
});
`;

function seedClaude(server: RunningServer) {
  const db = server.store.accountDb;
  const key = { family: 'claude', id: 'default' } as const;
  db.seedPlaces([{ key, place: 'host' }]);
  db.write([{ op: 'observe', key, generation: db.get(key)!.generation,
    value: { at: Date.now(), login: { status: 'loggedIn' } } }]);
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-tools-'));
  for (const k of ['CLAUDE_CONFIG_DIR', 'COSYEE_HOME', 'COSYEE_CLAUDE', 'COSYEE_AGY', 'FAKE_LOG']) saved[k] = process.env[k];
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
  process.env.COSYEE_HOME = path.join(tmp, 'home');
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  // 写入假登录凭据，使测试中的默认 Claude 账号视为已登录
  fs.writeFileSync(
    path.join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { refreshToken: 'test-refresh-token' } }),
  );
  // 只为让委派算作可用（结果与本机装没装无关）；这里不派任务，不会真的启动
  process.env.COSYEE_AGY = path.join(tmp, 'no-such-agy');
  logFile = path.join(tmp, 'log.txt');
  process.env.FAKE_LOG = logFile;
  cwd = path.join(tmp, 'ws');
  fs.mkdirSync(cwd, { recursive: true });
  const js = path.join(tmp, 'fake.cjs');
  fs.writeFileSync(js, FAKE);
  if (process.platform === 'win32') {
    const cmd = path.join(tmp, 'fake.cmd');
    // 委派提示词可能超过 cmd.exe 的命令行上限。只为假 CLI 改用 Node 直启，完整保留实参。
    const spawnSpec = cliProcess.spawnSpec;
    vi.spyOn(cliProcess, 'spawnSpec').mockImplementation((exe, args) =>
      exe === cmd ? spawnSpec(process.execPath, [js, ...args]) : spawnSpec(exe, args));
    fs.writeFileSync(cmd, `@"${process.execPath}" "${js}" %*\r\n`);
    process.env.COSYEE_CLAUDE = cmd;
  } else {
    const sh = path.join(tmp, 'fake.sh');
    fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
    process.env.COSYEE_CLAUDE = sh;
  }
  stateFile = path.join(tmp, 'state.json');
  // agy 委派要有一个在 Cosyee 里登录过的账号才算可用：放一个带令牌文件的假账号
  const agyDir = path.join(tmp, 'agy-accounts', 'abcd1234');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.writeFileSync(path.join(agyDir, 'antigravity-oauth-token'), '{}');
  fs.writeFileSync(stateFile, JSON.stringify({ agyAccounts: { list: [{ id: 'abcd1234', label: '', dir: agyDir, createdAt: 1 }], active: 'abcd1234' } }));
  srv = await startServer({ port: 0, webDist: null, stateFile });
  seedClaude(srv);
  srv.workspaces.add(cwd);
});

afterAll(async () => {
  await srv.stop();
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const post = (p: string, body: unknown) =>
  fetch(`http://127.0.0.1:${srv.port}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []);
/** 状态文件是异步落盘的：等到内容满足条件 */
const savedTools = (want: string[]) =>
  vi.waitFor(() => {
    const o = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { disabledTools?: string[] };
    expect(o.disabledTools ?? []).toEqual(want);
  });
const SID = '0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a11';

const live = (patch: unknown) => post('/api/tool-profile', { apply: 'live', patch });

// 新宿主只在实际发送后启动 CLI；订阅该会话以等待本轮结束。
async function sendAndWaitIdle(sid: string, isNew: boolean, server = srv, dir = cwd) {
  let running = false;
  let idle = false;
  let failure: string | undefined;
  const client: Client = {
    send: (msg) => {
      if (msg.t === 'error') failure = msg.message;
      if (msg.t === 'send.rejected' && msg.sessionId === sid) failure = msg.t;
      if (msg.t !== 'status' || msg.sessionId !== sid) return;
      if (msg.status === 'running') running = true;
      if (running && msg.status === 'idle') idle = true;
    },
  };
  try {
    server.manager.addClient(client);
    server.manager.handle(client, { t: 'subscribe', sessionId: sid });
    server.manager.handle(client, {
      t: 'send', id: randomUUID(), sessionId: sid, cwd: dir, text: 'hello', isNew,
      ...(isNew ? { config: { model: 'sonnet', effort: 'medium' } as const } : {}),
    });
    await vi.waitFor(() => expect(idle || !!failure).toBe(true), { timeout: 10_000 });
    expect(failure).toBeUndefined();
  } finally {
    server.manager.removeClient(client);
  }
}

describe('工具开关', () => {
  it('校验：非法工具名与非布尔 enabled 返回 400，不落盘', async () => {
    expect((await live({ tools: { mcp__bad: false } })).status).toBe(400);
    expect((await live({ tools: { 'a b': false } })).status).toBe(400);
    expect((await live({ tools: { WebFetch: 'no' } })).status).toBe(400);
    expect((await live({ tools: null })).status).toBe(400);
    expect(fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')).disabledTools ?? [] : []).toEqual([]);
  });

  it('锁定工具不允许停用：POST /api/tool-profile 返回 400 且不落盘', async () => {
    for (const name of ['Bash', 'Read', 'WebFetch']) {
      const r = await live({ tools: { [name]: false } });
      expect(r.status).toBe(400);
      const body = (await r.json()) as { error?: string };
      expect(body.error).toContain('锁定');
    }
    expect(fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')).disabledTools ?? [] : []).toEqual([]);
  });

  it('停用后落盘；重复停用不重复；启动的进程经 --settings 带上 permissions.deny，并随上下文下发', async () => {
    const r = await live({ tools: { NotebookEdit: false } });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { disabledTools: string[] }).disabledTools).toEqual(['NotebookEdit']);
    await live({ tools: { NotebookEdit: false } });
    await savedTools(['NotebookEdit']);

    const ctx = (await (await post(`/api/context/${SID}/refresh`, { cwd, draft: true })).json()) as { disabledTools?: string[] };
    expect(ctx.disabledTools).toEqual(['NotebookEdit']);
    await sendAndWaitIdle(SID, true);
    const args = log().filter((l) => l.startsWith('ARGS ')).pop()!;
    const argv = JSON.parse(args.slice(5)) as string[];
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]!) as { permissions?: { deny?: string[] } };
    expect(settings.permissions?.deny).toEqual(['NotebookEdit', ...fixedDeny]);
  }, 30_000);

  it('运行中的进程立即收到完整名单（整体替换）；重新启用后名单收缩，清空时只剩固定委派停用的原生子代理工具', async () => {
    const applies = () =>
      log().filter((l) => l.startsWith('CTRL apply_flag_settings ')).map((l) => JSON.parse(l.slice('CTRL apply_flag_settings '.length)) as { permissions: { deny: string[] } });
    const before = applies().length;
    await live({ tools: { LSP: false } });
    expect(applies().slice(before).pop()?.permissions.deny).toEqual(['NotebookEdit', 'LSP', ...fixedDeny]);
    await live({ tools: { NotebookEdit: true } });
    expect(applies().pop()?.permissions.deny).toEqual(['LSP', ...fixedDeny]);
    await live({ tools: { LSP: true } });
    expect(applies().pop()?.permissions.deny).toEqual(fixedDeny);
    await savedTools([]);
    // 本来就是启用状态：不再下发
    const n = applies().length;
    await live({ tools: { LSP: true } });
    expect(applies().length).toBe(n);
  }, 30_000);

  it('代理工具独立启停，启用 AgentStart 不解除其他工具的限制', async () => {
    const before = [...srv.store.state.disabledTools];
    for (const name of DELEGATE_TOOL_NAMES) {
      const disabled = await live({ tools: { [name]: false } });
      expect(disabled.status).toBe(200);
      expect(await disabled.json()).toMatchObject({ disabledTools: [...before, name] });
      if (name !== 'mcp__cosyee__AgentStart') {
        expect(await (await live({ tools: { AgentStart: true } })).json()).toMatchObject({ disabledTools: [...before, name] });
      }
      expect(await (await live({ tools: { [name]: true } })).json()).toMatchObject({ disabledTools: before });
    }
  });

  it('运行中进程只收到被停用的 AgentResult，不影响 AgentStart', async () => {
    try {
      // 写一份委派配置并起一个新会话
      await live({ subagents: {
        ...structuredClone(DEFAULT_SUBAGENTS),
        delegate: { default: { backend: 'claude', group: 'claude', model: null, effort: null } },
      } });
      const dlgSid = '0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a91';
      await sendAndWaitIdle(dlgSid, true);

      const change = await live({ tools: { AgentResult: false, NotebookEdit: false } });
      expect(change.status, await change.text()).toBe(200);
      const r = await live({ tools: { NotebookEdit: true } });
      expect(r.status).toBe(200);
      const lastForDlg = JSON.parse(
        log()
          .filter((l) => l.startsWith(`SCTRL ${dlgSid} apply_flag_settings `))
          .pop()!
          .slice(`SCTRL ${dlgSid} apply_flag_settings `.length),
      ) as { permissions: { deny: string[] } };
      expect(lastForDlg.permissions.deny).toEqual(expect.arrayContaining([...fixedDeny, 'mcp__cosyee__AgentResult']));
      expect(lastForDlg.permissions.deny).not.toContain('mcp__cosyee__AgentStart');
    } finally {
      await live({ subagents: structuredClone(DEFAULT_SUBAGENTS), tools: { AgentResult: true, NotebookEdit: true } });
    }
  }, 30_000);

  it('探测进程收不到 init：上下文带上落盘的 knownTools', async () => {
    srv.store.state.knownTools = ['Bash', 'Read'];
    const sid = '0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a12';
    const ctx = (await (await post(`/api/context/${sid}/refresh`, { cwd, draft: true })).json()) as { tools?: string[] };
    expect(ctx.tools).toEqual(['Bash', 'Read']);
  }, 30_000);
});

describe('智能体开关', () => {
  const appliesForSid = () =>
    log()
      .filter((l) => l.startsWith(`SCTRL ${SID} apply_flag_settings `))
      .map((l) => JSON.parse(l.slice(`SCTRL ${SID} apply_flag_settings `.length)) as { permissions: { deny: string[] } });

  it('校验：非法分组、含括号 / 空白的名字与非布尔 enabled 返回 400', async () => {
    expect((await live({ agents: { bad: { Explore: false } } })).status).toBe(400);
    expect((await live({ agents: { 'a(b)': false } })).status).toBe(400);
    expect((await live({ agents: { 'a b': false } })).status).toBe(400);
    expect((await live({ agents: { Explore: 1 } })).status).toBe(400);
  });

  it('关闭后落盘单份名单；旧 native 写请求不改状态；整体下发保留原生子代理停用；重新开启后移除', async () => {
    await live({ tools: { LSP: false } });
    const rDel = await live({ agents: { Plan: false } });
    expect(rDel.status).toBe(200);
    expect(((await rDel.json()) as { disabledAgents: string[] }).disabledAgents).toEqual(['Plan']);
    // 委派角色名单不进入 permissions.deny 的 Agent(x)
    expect(appliesForSid().pop()?.permissions.deny).toEqual(['LSP', ...fixedDeny]);

    const appliesBeforeOld = appliesForSid().length;
    const r = await live({ agents: { native: { Explore: false } } });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toMatch(/agents/);
    expect(appliesForSid().length).toBe(appliesBeforeOld);
    await vi.waitFor(() => {
      const o = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { disabledAgents?: string[] };
      expect(o.disabledAgents).toEqual(['Plan']);
    });

    const sid = '0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a13';
    await sendAndWaitIdle(sid, true);
    const ctx = (await (await post(`/api/context/${sid}/refresh`, { cwd })).json()) as { disabledAgents?: string[] };
    expect(ctx.disabledAgents).toEqual(['Plan']);
    const args = log().filter((l) => l.startsWith('ARGS ')).pop()!;
    const argv = JSON.parse(args.slice(5)) as string[];
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]!) as { permissions?: { deny?: string[] } };
    expect(settings.permissions?.deny).toEqual(['LSP', ...fixedDeny]);

    await live({ agents: { Plan: true } });
    expect(((await (await live({ agents: { Plan: false } })).json()) as { disabledAgents: string[] }).disabledAgents).toEqual(['Plan']);
    await live({ agents: { Plan: true } });
    expect(appliesForSid().pop()?.permissions.deny).toEqual(['LSP', ...fixedDeny]);
    await live({ tools: { LSP: true } });
    expect(appliesForSid().pop()?.permissions.deny).toEqual(fixedDeny);
  }, 30_000);
});

describe('子代理配置', () => {
  const lastDeny = () =>
    (JSON.parse(log().filter((l) => l.startsWith('CTRL apply_flag_settings ')).pop()!.slice('CTRL apply_flag_settings '.length)) as { permissions: { deny: string[] } }).permissions.deny;
  const savedSub = (wantBackend?: 'claude' | 'agy') =>
    vi.waitFor(() => {
      const sub = (JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { subagents?: SubagentConfig }).subagents;
      if (wantBackend) expect(sub?.delegate.default?.backend).toBe(wantBackend);
    });
  type Ctx = { disabledTools?: string[]; disabledAgents?: string[] };
  const refresh = async (sid: string) => (await (await post(`/api/context/${sid}/refresh`, { cwd, draft: true })).json()) as Ctx;
  const defaultCfg = (): SubagentConfig => structuredClone(DEFAULT_SUBAGENTS);
  const delegateCfg = (backend: 'claude' | 'agy', _accountId?: string): SubagentConfig => ({
    ...structuredClone(DEFAULT_SUBAGENTS),
    delegate: { default: { backend, group: backend, model: null, effort: null } },
  });

  it('非法配置返回 400；默认固定委派，无 nativeAgents 字段', async () => {
    expect((await live({ subagents: { mode: 'bad' } })).status).toBe(400);
    expect((await live({ subagents: {} })).status).toBe(400);
    const ctx = await refresh('0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a14');
    expect('nativeAgents' in ctx).toBe(false);
    expect(ctx.disabledAgents).toEqual([]);
  }, 30_000);

  it('切到 claude / agy 后落盘，新进程启动始终带上 NATIVE_SUBAGENT_TOOLS，不退回原生', async () => {
    const r = await live({ subagents: delegateCfg('claude') });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { ok: boolean; state: SubagentState };
    expect(body.ok).toBe(true);
    expect('effective' in body.state).toBe(false);
    expect('fallbackReason' in body.state).toBe(false);
    await savedSub('claude');

    const sid = '0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a15';
    const ctx = await refresh(sid);
    await sendAndWaitIdle(sid, true);
    expect('nativeAgents' in ctx).toBe(false);
    expect(ctx.disabledTools).toEqual([]);
    expect(ctx.disabledAgents).toEqual([]);
    const argv = JSON.parse(log().filter((l) => l.startsWith('ARGS ')).pop()!.slice(5)) as string[];
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]!) as { permissions?: { deny?: string[] } };
    expect(settings.permissions?.deny).toEqual(fixedDeny);

    await live({ subagents: delegateCfg('agy') });
    await savedSub('agy');

    await live({ subagents: defaultCfg() });
    await savedSub();
    const ctxBack = await refresh('0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a16');
    expect('nativeAgents' in ctxBack).toBe(false);
    expect(ctxBack.disabledAgents).toEqual([]);
  }, 30_000);

  it('不能经接口停用锁定的 Read：返回 400 且运行中进程 deny 不变', async () => {
    await live({ subagents: delegateCfg('claude') });
    const dlgSid = '0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a92';
    await sendAndWaitIdle(dlgSid, true);
    const beforeCtrl = log().filter((l) => l.startsWith(`SCTRL ${dlgSid} apply_flag_settings `)).length;
    const r = await live({ tools: { Read: false } });
    expect(r.status).toBe(400);
    expect('effective' in srv.manager.subagentState()).toBe(false);
    expect(log().filter((l) => l.startsWith(`SCTRL ${dlgSid} apply_flag_settings `)).length).toBe(beforeCtrl);

    const r2 = await live({ tools: { LSP: false } });
    expect(r2.status).toBe(200);
    const lastForDlg = () =>
      (
        JSON.parse(
          log()
            .filter((l) => l.startsWith(`SCTRL ${dlgSid} apply_flag_settings `))
            .pop()!
            .slice(`SCTRL ${dlgSid} apply_flag_settings `.length),
        ) as { permissions: { deny: string[] } }
      ).permissions.deny;
    expect(lastForDlg()).toContain('LSP');
    expect(lastForDlg()).not.toContain('Read');
    await live({ tools: { LSP: true } });
    expect(lastForDlg()).toEqual(fixedDeny);
    await live({ subagents: defaultCfg() });
  }, 30_000);

  it('不修改用户级 / 项目级 settings.json（含用户自定义 deny、注释、损坏 JSON），且多工作区运行中会话同时收到 liveApply、无重复项', async () => {
    const userSettingsPath = path.join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json');
    const userContent = JSON.stringify({ permissions: { deny: ['Bash(rm -rf *)', 'CustomRule'] } }, null, 2);
    fs.writeFileSync(userSettingsPath, userContent);

    const cwd2 = path.join(tmp, 'ws2');
    fs.mkdirSync(path.join(cwd2, '.claude'), { recursive: true });
    // 项目级 settings.json 带 JSONC 注释与损坏内容：不应影响切换，也不应被改写
    const projSettingsPath = path.join(cwd2, '.claude', 'settings.json');
    const projContent = '// user comment\n{ "permissions": { "deny": ["Read(.env)"] }, broken';
    fs.writeFileSync(projSettingsPath, projContent);
    srv.workspaces.add(cwd2);

    // 在第二个工作区也拉起一个运行中进程
    const sid2 = '0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a20';
    await sendAndWaitIdle(sid2, true, srv, cwd2);

    const beforeApplies = log().filter((l) => l.startsWith('CTRL apply_flag_settings ')).length;
    await live({ subagents: delegateCfg('claude'), tools: { LSP: false } });
    const afterClaude = log()
      .filter((l) => l.startsWith('CTRL apply_flag_settings '))
      .slice(beforeApplies)
      .map((l) => (JSON.parse(l.slice('CTRL apply_flag_settings '.length)) as { permissions: { deny: string[] } }).permissions.deny);
    // 多个运行中进程都立即收到 apply_flag_settings，且无重复项（各进程按启动时模式保持互斥）
    expect(afterClaude.length).toBeGreaterThanOrEqual(2);
    for (const d of afterClaude) {
      expect(d).toEqual(['LSP', ...fixedDeny]);
      expect(new Set(d).size).toBe(d.length);
    }

    // 换到 agy：同样推送且无重复
    const beforeAgy = log().filter((l) => l.startsWith('CTRL apply_flag_settings ')).length;
    await live({ subagents: delegateCfg('agy'), tools: { LSP: true } });
    const afterAgy = log()
      .filter((l) => l.startsWith('CTRL apply_flag_settings '))
      .slice(beforeAgy)
      .map((l) => (JSON.parse(l.slice('CTRL apply_flag_settings '.length)) as { permissions: { deny: string[] } }).permissions.deny);
    expect(afterAgy.length).toBeGreaterThanOrEqual(2);
    for (const d of afterAgy) {
      expect(d).toEqual(fixedDeny);
      expect(new Set(d).size).toBe(d.length);
    }

    // 用户级与项目级 settings.json 纹丝未动
    expect(fs.readFileSync(userSettingsPath, 'utf8')).toBe(userContent);
    expect(fs.readFileSync(projSettingsPath, 'utf8')).toBe(projContent);
  }, 30_000);

  it('委派后端不可用时也不退回原生：接口报告路线原因，运行中进程 deny 仍固定停用原生子代理工具', async () => {
    // 另起一个服务实例，清空 COSYEE_AGY 和 PATH/LOCALAPPDATA 让 agy 不可用，claude 仍可用
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-fallback-'));
    const log2 = path.join(tmp2, 'log.txt');
    const prevAgy = process.env.COSYEE_AGY;
    const prevPath = process.env.PATH;
    const prevPathWin = process.env.Path;
    const prevLocal = process.env.LOCALAPPDATA;
    const prevFakeLog = process.env.FAKE_LOG;
    delete process.env.COSYEE_AGY;
    process.env.PATH = '';
    if ('Path' in process.env) process.env.Path = '';
    process.env.LOCALAPPDATA = path.join(tmp2, 'empty-local');
    process.env.FAKE_LOG = log2;
    const srv2 = await startServer({
      port: 0,
      webDist: null,
      stateFile: path.join(tmp2, 'state.json'),
      claudePath: process.env.COSYEE_CLAUDE,
    });
    try {
      const ws = path.join(tmp2, 'ws');
      fs.mkdirSync(ws, { recursive: true });
      seedClaude(srv2);
      srv2.workspaces.add(ws);
      const post2 = (p: string, body: unknown) =>
        fetch(`http://127.0.0.1:${srv2.port}${p}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      // 拉起运行中进程
      await sendAndWaitIdle('0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a21', true, srv2, ws);
      expect((await post2('/api/tool-profile', { apply: 'live', patch: { tools: { LSP: false } } })).status).toBe(200);
      // 尝试切到不可用的 agy -> 仍保存配置，routeStatus 报告不可用原因
      const r = await post2('/api/tool-profile', { apply: 'live', patch: { subagents: delegateCfg('agy', 'abcd1234'), tools: { LSP: true } } });
      expect(r.status).toBe(200);
      const body = (await r.json()) as { ok: boolean; state: SubagentState };
      expect(body.state.config.delegate.default?.backend).toBe('agy');
      expect('effective' in body.state).toBe(false);
      expect('fallbackReason' in body.state).toBe(false);
      expect(body.state.routeStatus?.default?.ok).toBe(false);
      expect(body.state.routeStatus?.default?.reason).toBeTruthy();
      // 运行中进程收到的 deny 仍固定停用原生子代理工具
      const lines = fs.readFileSync(log2, 'utf8').split('\n').filter((l) => l.startsWith('CTRL apply_flag_settings '));
      const denies = lines.map(line => JSON.parse(line.slice('CTRL apply_flag_settings '.length)).permissions.deny);
      expect(denies.slice(-2)).toEqual([['LSP', ...fixedDeny], fixedDeny]);
    } finally {
      await srv2.stop();
      if (prevAgy === undefined) delete process.env.COSYEE_AGY;
      else process.env.COSYEE_AGY = prevAgy;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevPathWin !== undefined) process.env.Path = prevPathWin;
      if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocal;
      if (prevFakeLog === undefined) delete process.env.FAKE_LOG;
      else process.env.FAKE_LOG = prevFakeLog;
      fs.rmSync(tmp2, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('POST /api/tool-profile 与按会话快照解析', () => {
  const get = (p: string) => fetch(`http://127.0.0.1:${srv.port}${p}`);
  const sctrls = (sid: string) =>
    log()
      .filter((l) => l.startsWith(`SCTRL ${sid} apply_flag_settings `))
      .map((l) => JSON.parse(l.slice(`SCTRL ${sid} apply_flag_settings `.length)) as { permissions: { deny: string[] } });
  const argsFor = (sid: string) =>
    log()
      .filter((l) => l.startsWith('ARGS '))
      .map((l) => JSON.parse(l.slice(5)) as string[])
      .filter((argv) => argv.includes(sid));
  const denyFromArgv = (argv: string[]): string[] => {
    const idx = argv.indexOf('--settings');
    if (idx < 0) return [];
    const s = JSON.parse(argv[idx + 1]!) as { permissions?: { deny?: string[] } };
    return s.permissions?.deny ?? [];
  };


  it('补丁里停用锁定工具返回 400 且不改变现有配置', async () => {
    const before = [...srv.store.state.disabledTools];
    const r1 = await post('/api/tool-profile', { patch: { tools: { Bash: false } }, apply: 'live' });
    expect(r1.status).toBe(400);
    const r2 = await post('/api/tool-profile', { patch: { tools: { NotebookEdit: false, Read: false } }, apply: 'new' });
    expect(r2.status).toBe(400);
    expect(srv.store.state.disabledTools).toEqual(before);
  });

  // 各用例独立准备首发快照，不向前面用例留下的运行中进程广播配置。
  const prepareProfile = async (notebookEdit: boolean) => {
    const response = await post('/api/tool-profile', { apply: 'new', patch: {
      subagents: structuredClone(DEFAULT_SUBAGENTS), agents: { Explore: true },
      tools: { NotebookEdit: notebookEdit, LSP: true, TodoWrite: true, CronCreate: true },
    } });
    expect(response.status).toBe(200);
    expect((await response.json()).disabledTools).toEqual(notebookEdit ? [] : ['NotebookEdit']);
  };

  it('new 生效：已有会话保持旧 deny 并标 sessionStale / profileStale，新草稿使用新 deny 且不标 stale', async () => {
    await prepareProfile(true);

    const oldSid = '1b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a01';
    const newDraft = '1b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a02';
    // oldSid 发出首条消息 → 绑定到当前快照
    await sendAndWaitIdle(oldSid, true);
    const beforeCtrl = sctrls(oldSid).length;

    // 新会话生效：停用 NotebookEdit
    const r = await post('/api/tool-profile', { patch: { tools: { NotebookEdit: false } }, apply: 'new', sessionId: oldSid, cwd });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { ok: boolean; state: SubagentState; disabledTools: string[]; disabledAgents: string[] };
    expect(body.ok).toBe(true);
    expect(body.disabledTools).toEqual(['NotebookEdit']);
    expect(body.state.sessionStale).toBe(true);

    // 已有会话没有收到 apply_flag_settings
    expect(sctrls(oldSid).length).toBe(beforeCtrl);
    // GET /api/subagents?sessionId=oldSid 返回 sessionStale: true
    const subOld = (await (await get(`/api/subagents?sessionId=${oldSid}`)).json()) as SubagentState;
    expect(subOld.sessionStale).toBe(true);
    // oldSid 刷新上下文：disabledTools 显示全局当前值，同时带 profileStale: true
    const ctxOld = (await (await post(`/api/context/${oldSid}/refresh`, { cwd })).json()) as { disabledTools?: string[]; profileStale?: boolean };
    expect(ctxOld.disabledTools).toEqual(['NotebookEdit']);
    expect(ctxOld.profileStale).toBe(true);

    // 新草稿探测：启动参数带上新快照的 NotebookEdit，且不标 stale
    const ctxNew = (await (await post(`/api/context/${newDraft}/refresh`, { cwd, draft: true })).json()) as { disabledTools?: string[]; profileStale?: boolean };
    expect(ctxNew.disabledTools).toEqual(['NotebookEdit']);
    expect(ctxNew.profileStale).toBeUndefined();
    await sendAndWaitIdle(newDraft, true);
    expect(denyFromArgv(argsFor(newDraft).pop()!)).toContain('NotebookEdit');
    const subNew = (await (await get(`/api/subagents?sessionId=${newDraft}`)).json()) as SubagentState;
    expect(subNew.sessionStale).toBeUndefined();
  }, 30_000);

  it('草稿不预启动，首发使用 new 变更后的快照；live 生效后发送不重建', async () => {
    const draftSid = '1b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a03';
    await prepareProfile(false);
    // 先探测草稿（当前快照有 NotebookEdit）
    const draft = await (await post(`/api/context/${draftSid}/refresh`, { cwd, draft: true })).json();
    expect(draft.disabledTools).toEqual(['NotebookEdit']);
    expect(argsFor(draftSid)).toHaveLength(0);

    // new 生效再停用 LSP → 草稿未发过消息，解析到的快照已变化
    await post('/api/tool-profile', { patch: { tools: { LSP: false } }, apply: 'new' });
    // 首条发送才创建进程，新进程带上 LSP
    await sendAndWaitIdle(draftSid, true);
    expect(argsFor(draftSid)).toHaveLength(1);
    expect(denyFromArgv(argsFor(draftSid)[0]!)).toEqual(['NotebookEdit', 'LSP', ...fixedDeny]);

    // live 生效停用 TodoWrite → 推送给所有存活进程并同步更新 r.profileId
    const beforeLive = sctrls(draftSid).length;
    await post('/api/tool-profile', { patch: { tools: { TodoWrite: false } }, apply: 'live' });
    expect(sctrls(draftSid).length).toBe(beforeLive + 1);
    expect(sctrls(draftSid).pop()!.permissions.deny).toEqual(['NotebookEdit', 'LSP', 'TodoWrite', ...fixedDeny]);

    // 再次发送：r.profileId 已与最新快照一致，不触发重建（ARGS 仍为 1 次）
    await sendAndWaitIdle(draftSid, false);
    expect(argsFor(draftSid)).toHaveLength(1);
  }, 30_000);

  it('session 生效仅推送给目标会话并消除其 stale 标记，其它会话保持原状', async () => {
    const s1 = '1b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a04';
    const s2 = '1b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a05';
    await sendAndWaitIdle(s1, true);
    await sendAndWaitIdle(s2, true);
    const s1Before = sctrls(s1).length;
    const s2Before = sctrls(s2).length;

    // 仅对 s1 生效：停用 CronCreate
    const r = await post('/api/tool-profile', { patch: { tools: { CronCreate: false } }, apply: 'session', sessionId: s1 });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { state: SubagentState; disabledTools: string[] };
    expect(body.disabledTools).toContain('CronCreate');
    expect(body.state.sessionStale).toBeUndefined();

    // 只有 s1 收到 apply_flag_settings，s2 未收到且变为 stale
    expect(sctrls(s1).length).toBe(s1Before + 1);
    expect(sctrls(s1).pop()!.permissions.deny).toContain('CronCreate');
    expect(sctrls(s2).length).toBe(s2Before);
    const sub2 = (await (await get(`/api/subagents?sessionId=${s2}`)).json()) as SubagentState;
    expect(sub2.sessionStale).toBe(true);
  }, 30_000);

  it('fork 继承来源会话的快照（不受后续 new 变更影响）', async () => {
    const srcSid = '1b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a06';
    await post('/api/tool-profile', { patch: { tools: { NotebookEdit: false, LSP: true, TodoWrite: true, CronCreate: true } }, apply: 'live' });
    await sendAndWaitIdle(srcSid, true);

    // 写入一份最小 transcript 供 sessions.fork 复制
    const projDir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, `${srcSid}.jsonl`),
      `${JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } })}\n`,
    );

    // 之后 new 生效停用 CronCreate，srcSid 仍在旧快照（只有 NotebookEdit）
    await post('/api/tool-profile', { patch: { tools: { CronCreate: false } }, apply: 'new' });
    const { sessionId: forkedId } = await srv.manager.fork(srcSid, cwd);

    // fork 出的会话继承 srcSid 的旧快照 → sessionStale 为 true，且探测启动参数不含 CronCreate
    const subFork = (await (await get(`/api/subagents?sessionId=${forkedId}`)).json()) as SubagentState;
    expect(subFork.sessionStale).toBe(true);
    await sendAndWaitIdle(forkedId, false);
    const forkDeny = denyFromArgv(argsFor(forkedId).pop()!);
    expect(forkDeny).toContain('NotebookEdit');
    expect(forkDeny).not.toContain('CronCreate');
  }, 30_000);
});

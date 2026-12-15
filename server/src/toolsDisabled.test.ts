// 内置工具的启用 / 停用：POST /api/tools 校验、落盘、启动时经 --settings 的 permissions.deny 下发、
// 运行中经 apply_flag_settings 整体替换，并随上下文用量带给前端。用假 claude 记录收到的参数与控制请求。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SUBAGENTS, type SubagentConfig, type SubagentState } from '@cosyee/shared';
import { DELEGATE_TOOL_NAMES, NATIVE_SUBAGENT_TOOLS } from './delegate/mcp.js';
import { type RunningServer, startServer } from './server.js';

let tmp: string;
let srv: RunningServer;
let stateFile: string;
let logFile: string;
let cwd: string;
const saved: Record<string, string | undefined> = {};

const FAKE = String.raw`
const fs = require('fs');
const argv = process.argv.slice(2);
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
    let body = {};
    if (sub === 'get_context_usage') body = { categories: [], totalTokens: 10, maxTokens: 100, percentage: 10 };
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: body } }) + '\n');
  }
});
`;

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
  srv.workspaces.add(cwd);
});

afterAll(async () => {
  await srv.stop();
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

describe('POST /api/tools', () => {
  it('校验：非法工具名与非布尔 enabled 返回 400，不落盘', async () => {
    expect((await post('/api/tools', { name: 'mcp__bad', enabled: false })).status).toBe(400);
    expect((await post('/api/tools', { name: 'a b', enabled: false })).status).toBe(400);
    expect((await post('/api/tools', { name: 'WebFetch', enabled: 'no' })).status).toBe(400);
    expect((await post('/api/tools', {})).status).toBe(400);
    expect(fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')).disabledTools ?? [] : []).toEqual([]);
  });

  it('锁定工具不允许停用：POST /api/tools 返回 400 且不落盘', async () => {
    for (const name of ['Bash', 'Read', 'WebFetch', 'mcp__cosyee__delegate']) {
      const r = await post('/api/tools', { name, enabled: false });
      expect(r.status).toBe(400);
      const body = (await r.json()) as { error?: string };
      expect(body.error).toContain('锁定');
    }
    expect(fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')).disabledTools ?? [] : []).toEqual([]);
  });

  it('停用后落盘；重复停用不重复；启动的进程经 --settings 带上 permissions.deny，并随上下文下发', async () => {
    const r = await post('/api/tools', { name: 'NotebookEdit', enabled: false });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { disabledTools: string[] }).disabledTools).toEqual(['NotebookEdit']);
    await post('/api/tools', { name: 'NotebookEdit', enabled: false });
    await savedTools(['NotebookEdit']);

    const ctx = (await (await post(`/api/context/${SID}/refresh`, { cwd, draft: true })).json()) as { disabledTools?: string[] };
    expect(ctx.disabledTools).toEqual(['NotebookEdit']);
    const args = log().find((l) => l.startsWith('ARGS '))!;
    const argv = JSON.parse(args.slice(5)) as string[];
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]!) as { permissions?: { deny?: string[] } };
    expect(settings.permissions?.deny).toEqual(['NotebookEdit', ...DELEGATE_TOOL_NAMES]);
  }, 30_000);

  it('运行中的进程立即收到完整名单（整体替换）；重新启用后名单收缩，清空时只剩 native 停用的 delegate 系列', async () => {
    const applies = () =>
      log().filter((l) => l.startsWith('CTRL apply_flag_settings ')).map((l) => JSON.parse(l.slice('CTRL apply_flag_settings '.length)) as { permissions: { deny: string[] } });
    const before = applies().length;
    await post('/api/tools', { name: 'LSP', enabled: false });
    expect(applies().slice(before).pop()?.permissions.deny).toEqual(['NotebookEdit', 'LSP', ...DELEGATE_TOOL_NAMES]);
    await post('/api/tools', { name: 'NotebookEdit', enabled: true });
    expect(applies().pop()?.permissions.deny).toEqual(['LSP', ...DELEGATE_TOOL_NAMES]);
    await post('/api/tools', { name: 'LSP', enabled: true });
    expect(applies().pop()?.permissions.deny).toEqual([...DELEGATE_TOOL_NAMES]);
    await savedTools([]);
    // 本来就是启用状态：不再下发
    const n = applies().length;
    await post('/api/tools', { name: 'LSP', enabled: true });
    expect(applies().length).toBe(n);
  }, 30_000);

  it('委派辅助工具不允许单独停用；委派模式下忽略对辅助工具的历史残留 deny，且重新启用 delegate 时清理残留', async () => {
    for (const aux of DELEGATE_TOOL_NAMES.slice(1)) {
      expect((await post('/api/tools', { name: aux, enabled: false })).status).toBe(400);
    }

    try {
      // 切到委派模式并起一个新会话（E6：已启动的 native 进程保持 native，新会话以 delegate 启动）
      await post('/api/subagents', {
        ...structuredClone(DEFAULT_SUBAGENTS),
        mode: 'delegate',
        delegate: { default: { backend: 'claude', group: 'claude', model: null, effort: null } },
      });
      const dlgSid = '0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a91';
      await post(`/api/context/${dlgSid}/refresh`, { cwd, draft: true });

      // 模拟历史 state.json 中残留了单独停用的 delegate_result
      srv.store.state.toolProfiles[srv.store.state.currentProfile]!.disabledTools = ['mcp__cosyee__delegate_result', 'NotebookEdit'];
      srv.store.state.disabledTools = ['mcp__cosyee__delegate_result', 'NotebookEdit'];
      const r = await post('/api/tools', { name: 'NotebookEdit', enabled: true });
      expect(r.status).toBe(200);
      const lastForDlg = JSON.parse(
        log()
          .filter((l) => l.startsWith(`SCTRL ${dlgSid} apply_flag_settings `))
          .pop()!
          .slice(`SCTRL ${dlgSid} apply_flag_settings `.length),
      ) as { permissions: { deny: string[] } };
      // 委派模式下辅助工具跟随 delegate 一起放行，不被 deny
      expect(lastForDlg.permissions.deny).toEqual([...NATIVE_SUBAGENT_TOOLS]);
      expect(lastForDlg.permissions.deny).not.toContain('mcp__cosyee__delegate_result');

      // 重新启用 delegate 时顺手清理残留的辅助工具停用项
      const cleaned = (await (await post('/api/tools', { name: 'mcp__cosyee__delegate', enabled: true })).json()) as { disabledTools: string[] };
      expect(cleaned.disabledTools).toEqual([]);
    } finally {
      await post('/api/subagents', structuredClone(DEFAULT_SUBAGENTS));
    }
  }, 30_000);

  it('探测进程收不到 init：上下文带上落盘的 knownTools', async () => {
    srv.store.state.knownTools = ['Bash', 'Read'];
    const sid = '0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a12';
    const ctx = (await (await post(`/api/context/${sid}/refresh`, { cwd, draft: true })).json()) as { tools?: string[] };
    expect(ctx.tools).toEqual(['Bash', 'Read']);
  }, 30_000);
});

describe('POST /api/agents', () => {
  const appliesForSid = () =>
    log()
      .filter((l) => l.startsWith(`SCTRL ${SID} apply_flag_settings `))
      .map((l) => JSON.parse(l.slice(`SCTRL ${SID} apply_flag_settings `.length)) as { permissions: { deny: string[] } });

  it('校验：缺失/非法 mode、含括号 / 空白的名字与非布尔 enabled 返回 400', async () => {
    expect((await post('/api/agents', { name: 'Explore', enabled: false })).status).toBe(400);
    expect((await post('/api/agents', { mode: 'bad', name: 'Explore', enabled: false })).status).toBe(400);
    expect((await post('/api/agents', { mode: 'native', name: 'a(b)', enabled: false })).status).toBe(400);
    expect((await post('/api/agents', { mode: 'native', name: 'a b', enabled: false })).status).toBe(400);
    expect((await post('/api/agents', { mode: 'native', name: 'Explore', enabled: 1 })).status).toBe(400);
  });

  it('关闭后落盘，仅 native 名单以 Agent(名字) 与停用工具一起整体下发；随上下文按模式带上；重新开启后移除', async () => {
    await post('/api/tools', { name: 'LSP', enabled: false });
    const rDel = await post('/api/agents', { mode: 'delegate', name: 'Plan', enabled: false });
    expect(rDel.status).toBe(200);
    expect(((await rDel.json()) as { disabledAgents: { native: string[]; delegate: string[] } }).disabledAgents).toEqual({
      native: [],
      delegate: ['Plan'],
    });
    // delegate 名单不进入 permissions.deny 的 Agent(x)
    expect(appliesForSid().pop()?.permissions.deny).toEqual(['LSP', ...DELEGATE_TOOL_NAMES]);

    const r = await post('/api/agents', { mode: 'native', name: 'Explore', enabled: false });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { disabledAgents: { native: string[]; delegate: string[] } }).disabledAgents).toEqual({
      native: ['Explore'],
      delegate: ['Plan'],
    });
    expect(appliesForSid().pop()?.permissions.deny).toEqual(['LSP', 'Agent(Explore)', ...DELEGATE_TOOL_NAMES]);
    await vi.waitFor(() => {
      const o = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { disabledAgents?: string[] };
      expect(o.disabledAgents).toEqual(['Explore']);
    });

    const sid = '0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a13';
    const ctx = (await (await post(`/api/context/${sid}/refresh`, { cwd, draft: true })).json()) as { disabledAgents?: { native: string[]; delegate: string[] } };
    expect(ctx.disabledAgents).toEqual({ native: ['Explore'], delegate: ['Plan'] });
    const args = log().filter((l) => l.startsWith('ARGS ')).pop()!;
    const argv = JSON.parse(args.slice(5)) as string[];
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]!) as { permissions?: { deny?: string[] } };
    expect(settings.permissions?.deny).toEqual(['LSP', 'Agent(Explore)', ...DELEGATE_TOOL_NAMES]);

    await post('/api/agents', { mode: 'native', name: 'Explore', enabled: true });
    await post('/api/agents', { mode: 'delegate', name: 'Plan', enabled: true });
    expect(appliesForSid().pop()?.permissions.deny).toEqual(['LSP', ...DELEGATE_TOOL_NAMES]);
    await post('/api/tools', { name: 'LSP', enabled: true });
    expect(appliesForSid().pop()?.permissions.deny).toEqual([...DELEGATE_TOOL_NAMES]);
  }, 30_000);
});

describe('POST /api/subagents', () => {
  const lastDeny = () =>
    (JSON.parse(log().filter((l) => l.startsWith('CTRL apply_flag_settings ')).pop()!.slice('CTRL apply_flag_settings '.length)) as { permissions: { deny: string[] } }).permissions.deny;
  const savedSub = (wantMode: SubagentConfig['mode'], wantBackend?: 'claude' | 'agy') =>
    vi.waitFor(() => {
      const sub = (JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { subagents?: SubagentConfig }).subagents;
      expect(sub?.mode).toBe(wantMode);
      if (wantBackend) expect(sub?.delegate.default?.backend).toBe(wantBackend);
    });
  type Ctx = { nativeAgents?: boolean; disabledTools?: string[]; disabledAgents?: { native: string[]; delegate: string[] } };
  const refresh = async (sid: string) => (await (await post(`/api/context/${sid}/refresh`, { cwd, draft: true })).json()) as Ctx;
  const nativeCfg = (): SubagentConfig => structuredClone(DEFAULT_SUBAGENTS);
  const delegateCfg = (backend: 'claude' | 'agy', _accountId?: string): SubagentConfig => ({
    ...structuredClone(DEFAULT_SUBAGENTS),
    mode: 'delegate',
    delegate: { default: { backend, group: backend, model: null, effort: null } },
  });

  it('非法配置返回 400；默认 native，deny 含 delegate 系列', async () => {
    expect((await post('/api/subagents', { mode: 'bad' })).status).toBe(400);
    expect((await post('/api/subagents', {})).status).toBe(400);
    expect((await refresh('0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a14')).nativeAgents).toBe(true);
  }, 30_000);

  it('切到 claude / agy 后落盘，新进程启动带上 NATIVE_SUBAGENT_TOOLS，已有 native 进程按 E6 保持 native 直到重建；切回 native 后恢复', async () => {
    const r = await post('/api/subagents', delegateCfg('claude'));
    expect(r.status).toBe(200);
    const body = (await r.json()) as { ok: boolean; state: SubagentState };
    expect(body.ok).toBe(true);
    expect(body.state.effective).toBe('delegate');
    await savedSub('delegate', 'claude');

    const ctx = await refresh('0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a15');
    expect(ctx.nativeAgents).toBe(false);
    expect(ctx.disabledTools).toEqual([]);
    expect(ctx.disabledAgents).toEqual({ native: [], delegate: [] });
    const argv = JSON.parse(log().filter((l) => l.startsWith('ARGS ')).pop()!.slice(5)) as string[];
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]!) as { permissions?: { deny?: string[] } };
    expect(settings.permissions?.deny).toEqual([...NATIVE_SUBAGENT_TOOLS]);

    await post('/api/subagents', delegateCfg('agy'));
    await savedSub('delegate', 'agy');

    await post('/api/subagents', nativeCfg());
    await savedSub('native');
    const ctxBack = await refresh('0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a16');
    expect(ctxBack.nativeAgents).toBe(true);
  }, 30_000);

  it('委派模式下不能经接口停用锁定的 delegate：返回 400 且全局 effective 保持 delegate，委派进程 deny 不变', async () => {
    await post('/api/subagents', delegateCfg('claude'));
    const dlgSid = '0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a92';
    await refresh(dlgSid);
    const beforeCtrl = log().filter((l) => l.startsWith(`SCTRL ${dlgSid} apply_flag_settings `)).length;
    const r = await post('/api/tools', { name: 'mcp__cosyee__delegate', enabled: false });
    expect(r.status).toBe(400);
    expect(srv.manager.subagentState().effective).toBe('delegate');
    expect(log().filter((l) => l.startsWith(`SCTRL ${dlgSid} apply_flag_settings `)).length).toBe(beforeCtrl);

    const r2 = await post('/api/tools', { name: 'LSP', enabled: false });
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
    expect(lastForDlg()).not.toContain('mcp__cosyee__delegate');
    await post('/api/tools', { name: 'LSP', enabled: true });
    expect(lastForDlg()).toEqual([...NATIVE_SUBAGENT_TOOLS]);
    expect(srv.manager.subagentState().effective).toBe('delegate');
    await post('/api/subagents', nativeCfg());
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
    await post(`/api/context/${sid2}/refresh`, { cwd: cwd2, draft: true });

    const beforeApplies = log().filter((l) => l.startsWith('CTRL apply_flag_settings ')).length;
    await post('/api/subagents', delegateCfg('claude'));
    const afterClaude = log()
      .filter((l) => l.startsWith('CTRL apply_flag_settings '))
      .slice(beforeApplies)
      .map((l) => (JSON.parse(l.slice('CTRL apply_flag_settings '.length)) as { permissions: { deny: string[] } }).permissions.deny);
    // 多个运行中进程都立即收到 apply_flag_settings，且无重复项（各进程按启动时模式保持互斥）
    expect(afterClaude.length).toBeGreaterThanOrEqual(2);
    for (const d of afterClaude) {
      expect(new Set(d).size).toBe(d.length);
    }

    // 切回 native：同样推送且无重复
    const beforeNative = log().filter((l) => l.startsWith('CTRL apply_flag_settings ')).length;
    await post('/api/subagents', nativeCfg());
    const afterNative = log()
      .filter((l) => l.startsWith('CTRL apply_flag_settings '))
      .slice(beforeNative)
      .map((l) => (JSON.parse(l.slice('CTRL apply_flag_settings '.length)) as { permissions: { deny: string[] } }).permissions.deny);
    expect(afterNative.length).toBeGreaterThanOrEqual(2);
    for (const d of afterNative) {
      expect(new Set(d).size).toBe(d.length);
    }

    // 用户级与项目级 settings.json 纹丝未动
    expect(fs.readFileSync(userSettingsPath, 'utf8')).toBe(userContent);
    expect(fs.readFileSync(projSettingsPath, 'utf8')).toBe(projContent);
  }, 30_000);

  it('委派后端不可用时退回原生：接口 effective 与运行中进程 permissions.deny 保持一致', async () => {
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
      srv2.workspaces.add(ws);
      const post2 = (p: string, body: unknown) =>
        fetch(`http://127.0.0.1:${srv2.port}${p}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      // 拉起运行中进程
      await post2('/api/context/0b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a21/refresh', { cwd: ws, draft: true });
      // 尝试切到不可用的 agy -> 服务端保存 mode='delegate'，但 effective 退回 'native'
      const r = await post2('/api/subagents', delegateCfg('agy', 'abcd1234'));
      expect(r.status).toBe(200);
      const body = (await r.json()) as { ok: boolean; state: SubagentState };
      expect(body.state.config.mode).toBe('delegate');
      expect(body.state.effective).toBe('native');
      expect(body.state.fallbackReason).toBeTruthy();
      // 运行中进程收到的 deny 仍保持原生模式（放行 Agent、停用 delegate）
      const lines = fs.readFileSync(log2, 'utf8').split('\n').filter((l) => l.startsWith('CTRL apply_flag_settings '));
      const last = (JSON.parse(lines.pop()!.slice('CTRL apply_flag_settings '.length)) as { permissions: { deny: string[] } }).permissions.deny;
      expect(last).not.toContain('Agent');
      expect(last).toEqual([...DELEGATE_TOOL_NAMES]);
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
  const sendAndWaitIdle = async (sid: string, isNew: boolean) => {
    let idle = false;
    const client = {
      send: (msg: { t: string; sessionId?: string; status?: string }) => {
        if (msg.t === 'status' && msg.sessionId === sid && msg.status === 'idle') idle = true;
      },
    };
    srv.manager.handle(client, {
      t: 'send',
      id: randomUUID(),
      sessionId: sid,
      cwd,
      text: 'hello',
      isNew,
      config: { model: 'sonnet', effort: 'medium' },
    });
    await vi.waitFor(() => expect(idle).toBe(true), { timeout: 10_000 });
    srv.manager.removeClient(client);
  };

  it('补丁里停用锁定工具返回 400 且不改变现有配置', async () => {
    const before = [...srv.store.state.disabledTools];
    const r1 = await post('/api/tool-profile', { patch: { tools: { Bash: false } }, apply: 'live' });
    expect(r1.status).toBe(400);
    const r2 = await post('/api/tool-profile', { patch: { tools: { NotebookEdit: false, Read: false } }, apply: 'new' });
    expect(r2.status).toBe(400);
    expect(srv.store.state.disabledTools).toEqual(before);
  });

  it('new 生效：已有会话保持旧 deny 并标 sessionStale / profileStale，新草稿使用新 deny 且不标 stale', async () => {
    // 先把全局清干净
    await post('/api/tool-profile', { patch: { subagents: structuredClone(DEFAULT_SUBAGENTS), tools: { NotebookEdit: true, LSP: true, TodoWrite: true, CronCreate: true }, agents: { native: { Explore: true }, delegate: { Explore: true } } }, apply: 'live' });

    const oldSid = '1b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a01';
    const newDraft = '1b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a02';
    // oldSid 发出首条消息 → 绑定到当前快照
    await sendAndWaitIdle(oldSid, true);
    const beforeCtrl = sctrls(oldSid).length;

    // 新会话生效：停用 NotebookEdit
    const r = await post('/api/tool-profile', { patch: { tools: { NotebookEdit: false } }, apply: 'new', sessionId: oldSid, cwd });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { ok: boolean; state: SubagentState; disabledTools: string[]; disabledAgents: { native: string[]; delegate: string[] } };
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
    expect(denyFromArgv(argsFor(newDraft).pop()!)).toContain('NotebookEdit');
    const subNew = (await (await get(`/api/subagents?sessionId=${newDraft}`)).json()) as SubagentState;
    expect(subNew.sessionStale).toBeUndefined();
  }, 30_000);

  it('草稿探测进程在 new 变更后发送首条消息会因 profileId 不一致重建；live 生效更新 profileId 后发送不重建', async () => {
    const draftSid = '1b7f5d0e-1c1e-4e0a-9d49-6b1f3a0c9a03';
    // 先探测草稿（当前快照有 NotebookEdit）
    await post(`/api/context/${draftSid}/refresh`, { cwd, draft: true });
    expect(argsFor(draftSid)).toHaveLength(1);
    expect(denyFromArgv(argsFor(draftSid)[0]!)).toContain('NotebookEdit');
    expect(denyFromArgv(argsFor(draftSid)[0]!)).not.toContain('LSP');

    // new 生效再停用 LSP → 草稿未发过消息，解析到的快照已变化
    await post('/api/tool-profile', { patch: { tools: { LSP: false } }, apply: 'new' });
    // 首条发送触发空闲进程重建，新进程带上 LSP
    await sendAndWaitIdle(draftSid, true);
    expect(argsFor(draftSid)).toHaveLength(2);
    expect(denyFromArgv(argsFor(draftSid)[1]!)).toEqual(['NotebookEdit', 'LSP', ...DELEGATE_TOOL_NAMES]);

    // live 生效停用 TodoWrite → 推送给所有存活进程并同步更新 r.profileId
    const beforeLive = sctrls(draftSid).length;
    await post('/api/tool-profile', { patch: { tools: { TodoWrite: false } }, apply: 'live' });
    expect(sctrls(draftSid).length).toBe(beforeLive + 1);
    expect(sctrls(draftSid).pop()!.permissions.deny).toEqual(['NotebookEdit', 'LSP', 'TodoWrite', ...DELEGATE_TOOL_NAMES]);

    // 再次发送：r.profileId 已与最新快照一致，不触发重建（ARGS 仍为 2 次）
    await sendAndWaitIdle(draftSid, false);
    expect(argsFor(draftSid)).toHaveLength(2);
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
    await post(`/api/context/${forkedId}/refresh`, { cwd });
    const forkDeny = denyFromArgv(argsFor(forkedId).pop()!);
    expect(forkDeny).toContain('NotebookEdit');
    expect(forkDeny).not.toContain('CronCreate');
  }, 30_000);
});

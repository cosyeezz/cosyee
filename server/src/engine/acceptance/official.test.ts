import { execFileSync, ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { RunningServer } from '../../server.js';
import type { Json } from '../../transcript.js';
import type { Engine } from './cli.js';
import { denyProxy, listen, modelService } from './officialModel.js';

const enabled = process.env.COSYEE_ENGINE_OFFICIAL === '1' && process.env.COSYEE_CODEX && process.env.COSYEE_PI;
const engines = ['codex', 'pi'] as const;

function isolate() {
  const root = fs.realpathSync(process.env.HOME!);
  expect(path.basename(root)).toMatch(/^cosyee-official-[a-zA-Z0-9]{6}$/);
  expect(path.basename(path.dirname(root))).toBe('integration');
  for (const key of ['USERPROFILE', 'COSYEE_HOME', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME', 'PI_CODING_AGENT_DIR']) {
    const rel = path.relative(root, fs.realpathSync(process.env[key]!));
    expect(!path.isAbsolute(rel) && !rel.startsWith('..'), key).toBe(true);
  }
  for (const key of Object.keys(process.env)) {
    if (/(_API_KEY|_TOKEN)$/i.test(key)) vi.stubEnv(key, undefined);
    if (/^COSYEE_.*ACCOUNTS_DIR$/i.test(key)) throw Error(key);
  }
  const dir = fs.mkdtempSync(path.join(root, 'cosyee-case-'));
  vi.stubEnv('COSYEE_HOME', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'claude'));
  vi.stubEnv('COSYEE_CLAUDE', path.join(dir, 'absent'));
  vi.stubEnv('COSYEE_ENGINE_V2', 'direct');
  return dir;
}

// cmd 包装进程可能先退出，保留启动时的 PID，检查其下的 Node 和原生进程。
function track() {
  const roots = new Set<number>();
  // 本机 Pi 按白名单重建环境，会丢掉测试的回环代理与临时用户目录。仅补隔离变量，不改命令、账号或协议。
  type Launch = { args: string[]; envPairs: string[] };
  const proto = ChildProcess.prototype as ChildProcess & { spawn(options: Launch): number };
  const spawn = proto.spawn;
  const guard = vi.spyOn(proto, 'spawn').mockImplementation(function (this: ChildProcess, opts: Launch) {
    if (opts.envPairs?.some(v => v.startsWith('COSYEE_PI_PIPE='))) {
      for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY', 'PI_OFFLINE']) {
        if (!opts.envPairs.some(v => v.startsWith(key + '='))) opts.envPairs.push(key + '=' + process.env[key]);
      }
      console.log('Pi extensions', opts.args.filter(v => v.endsWith('.mjs')).map(v => path.basename(v)));
    }
    return spawn.call(this, opts);
  });
  const events = channel('child_process');
  const observe = (message: unknown) => {
    const { process: child } = message as { process: ChildProcess };
    child.once('spawn', () => { if (child.pid) roots.add(child.pid);
      if (child.spawnargs.join(' ').includes('cosyee-pi.mjs')) {
        child.stderr?.on('data', b => console.log('pi stderr', String(b).slice(0, 500)));
        child.stdout?.on('data', b => console.log('pi response', String(b).match(/"command":"\w+","success":\w+/g)));
        child.on('exit', code => console.log('pi exit', code));
      }
    });
  };
  events.subscribe(observe);
  return async () => {
    events.unsubscribe(observe);
    guard.mockRestore();
    expect(roots.size).toBeGreaterThan(0);
    await vi.waitFor(() => {
      const live = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `$cosyIds=@(${[...roots].join(',')}); do { $cosyRows=@(Get-CimInstance Win32_Process -Filter (($cosyIds | ForEach-Object { "ProcessId=$_ OR ParentProcessId=$_" }) -join ' OR ') -ErrorAction Stop); $cosyNext=@($cosyRows.ProcessId | Where-Object { $_ -and $_ -notin $cosyIds }); $cosyIds+=$cosyNext } while ($cosyNext.Count); $cosyRows.ProcessId`],
      { encoding: 'utf8', timeout: 8000 });
      expect(live.trim()).toBe('');
    }, { timeout: 10000, interval: 500 });
  };
}

for (const parent of engines) for (const child of engines) {
  it.skipIf(!enabled)(`official ${parent} to ${child}`, async () => {
    const root = isolate();
    const proxy = denyProxy(), model = modelService();
    let server: RunningServer | undefined, socket: WebSocket | undefined;
    const frames: Json[] = [], sessionId = randomUUID();
    const cwd = path.join(root, 'workspace'); fs.mkdirSync(cwd);
    const check = track();
    async function stop() {
      socket?.close(); socket = undefined;
      await server?.stop(); server = undefined;
    }
    try {
      const deny = await listen(proxy.server);
      for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) vi.stubEnv(key, deny);
      vi.stubEnv('NO_PROXY', '127.0.0.1,localhost');
      vi.stubEnv('NODE_USE_ENV_PROXY', '1');
      vi.stubEnv('PI_OFFLINE', '1');
      vi.stubEnv('PI_TELEMETRY', '0');
      const base = await listen(model.server);
      const { spawnSpec } = await import('../../claude/bin.js');
      for (const engine of new Set([parent, child])) {
        const spec = spawnSpec(process.env['COSYEE_' + engine.toUpperCase()]!, ['--version']);
        const options = { cwd, windowsVerbatimArguments: spec.verbatim, encoding: 'utf8' as const, timeout: 15000 };
        console.log(engine, execFileSync(spec.command, spec.args, options).trim());
      }
      const { startServer } = await import('../../server.js');
      async function start() {
        server = await startServer({ port: 0, webDist: null, stateFile: path.join(root, 'state.json') });
        socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
        socket.on('message', data => frames.push(JSON.parse(String(data))));
        await once(socket, 'open');
      }
      async function api(url: string, body?: unknown) {
        const response = await fetch(`http://127.0.0.1:${server!.port}/api/${url}`, body === undefined ? {} : {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        const data = await response.json() as Json;
        expect(response.ok, url + ': ' + data.error).toBe(true);
        return data;
      }
      async function login(engine: Engine) {
        const url = engine + '-accounts/login';
        let state = await api(url, { apiKey: 'synthetic-' + randomUUID(), ...engine === 'pi' ?
          { method: 'custom', baseUrl: base + '/pi', models: ['gpt-5'] } : { method: 'apiKey' } });
        await vi.waitUntil(async () => {
          if (!['done','failed'].includes(state.status)) state = await api(url + '/' + state.loginId);
          return ['done','failed'].includes(state.status);
        }, 15000);
        expect(state.status, state.error).toBe('done');
        if (engine === 'codex') fs.appendFileSync(path.join(root, 'codex-accounts', state.accountId, 'config.toml'),
          `\nopenai_base_url = "${base}/codex"\ncheck_for_update_on_startup = false\n[analytics]\nenabled = false\n[otel]\nexporter = "none"\n`);
        return state.accountId;
      }
      await start();
      await api('workspaces/open', { path: cwd });
      const account = await login(parent);
      if (parent !== child) await login(child);
      await api('subagents', { delegate: { default: { backend: child, group: child, model: null, effort: null } } });
      const ws = (data: Json) => socket!.send(JSON.stringify({ sessionId, ...data }));
      const expected: string[] = [];
      async function turn(tag: string) {
        const from = frames.length, isNew = tag === 'first';
        const events = () => frames.slice(from).filter(f => f.sessionId === sessionId || f.t === 'error');
        const jobs = () => events().flatMap(f => f.jobs ?? []);
        const wait = (fn: () => boolean) => vi.waitUntil(() => {
          if (events().some(f => f.t === 'error' || f.t === 'status' && f.error)) throw Error('引擎报错：' + tag);
          return fn();
        }, 20000);
        ws({ t: 'send', cwd, id: randomUUID(), text: 'ACCEPT:' + tag, isNew, account: isNew ? account : undefined,
          config: { engine: parent, model: parent === 'pi' ? 'cosyee-custom/gpt-5' : 'gpt-5', effort: parent === 'pi' ? 'none' : 'low', permissionMode: 'auto' } });
        expected.push(`${parent}:${tag}`);
        if (tag === 'dispatch') expected.push(`${child}:child`, `${parent}:dispatch:result`);
        if (tag === 'hold-main') {
          await wait(() => model.requests.includes(`${parent}:hold-main`) && events().some(f => f.status === 'running'));
          ws({ t: 'interrupt' });
          await wait(() => model.cancelled.includes(`${parent}:hold-main`));
        }
        if (tag === 'busy') {
          expected.push(`${child}:hold-child`, `${parent}:busy:result`);
          await wait(() => model.requests.includes(`${child}:hold-child`) && jobs().some(j => j.state === 'running'));
          const { toolUseId } = jobs().find(j => j.state === 'running');
          ws({ t: 'delegate.stop', toolUseId });
          await wait(() => jobs().some(j => j.toolUseId === toolUseId && j.state === 'stopped' && j.stopEvidence === 'interrupted') &&
            model.cancelled.includes(`${child}:hold-child`));
        }
        await wait(() => {
          const list = events(), running = list.findIndex(f => f.t === 'status' && f.status === 'running');
          return running >= 0 && list.slice(running).some(f => f.t === 'status' && f.status === 'idle');
        });
        expect(events().filter(f => f.t === 'error' || f.t === 'status' && f.error)).toEqual([]);
        if (tag !== 'hold-main') expect(events().some(f => f.t === 'event' && JSON.stringify(f.e).includes('reply-' + tag))).toBe(true);
        if (tag === 'dispatch') expect(jobs().some(j => j.state === 'done' && j.description === tag && j.tail.includes('reply-child'))).toBe(true);
        expect(model.requests).toEqual(expected);
        console.log('PASS', tag);
      }
      await turn('first'); await turn('dispatch'); await turn('follow');
      await stop(); await start(); await turn('restart');
      await turn('hold-main'); await turn('resend'); await turn('busy');
      await stop(); expect(model.requests).toEqual(expected);
    } catch (e) {
      console.error(frames.filter(f => ['status','error','stop'].includes(f.t)).slice(-5), model.requests, model.cancelled);
      throw e;
    } finally {
      try { await stop(); await check(); }
      finally {
        for (const s of [model.server, proxy.server]) { s.close(); s.closeAllConnections(); }
        console.log('blocked', [...proxy.blocked]); vi.unstubAllEnvs();
      }
    }
  }, 150000);
}

import { execFileSync, ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { RunningServer } from '../../server.js';
import type { Json } from '../shared/jsonLines.js';
import type { Engine } from './cli.js';
import { denyProxy, listen, modelService } from './officialModel.js';

// 在独立的 Windows fork 中运行；每个组合可用 -t 单独选取。必须预先清空宿主环境并设置临时目录。
const enabled = process.platform === 'win32' && process.env.COSYEE_ENGINE_OFFICIAL === '1' && process.env.COSYEE_CODEX && process.env.COSYEE_PI;
const engines = ['codex', 'pi'] as const;

function isolate() {
  const root = fs.realpathSync(process.env.HOME!);
  expect(path.basename(root)).toMatch(/^cosyee-official-[a-zA-Z0-9]{6}$/);
  expect(path.basename(path.dirname(root))).toBe('integration');
  expect(path.dirname(root)).toBe(fs.realpathSync(path.resolve(process.cwd(), '../../..')));
  for (const key of ['USERPROFILE', 'COSYEE_HOME', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME', 'PI_CODING_AGENT_DIR']) {
    const rel = path.relative(root, fs.realpathSync(process.env[key]!));
    expect(!path.isAbsolute(rel) && !rel.startsWith('..'), key).toBe(true);
  }
  const isolated = new Map([['COSYEE_ACCOUNTS_DIR', '.claude-accounts'], ['COSYEE_SUBAGENT_ACCOUNTS_DIR', '.claude-subagents']]);
  for (const key of Object.keys(process.env)) {
    if (/(_API_KEY|_TOKEN)$/i.test(key)) vi.stubEnv(key, undefined);
    if (/^COSYEE_.*ACCOUNTS_DIR$/i.test(key)) {
      const leaf = isolated.get(key);
      if (!leaf || process.env[key] !== path.join(process.env.COSYEE_HOME!, leaf)) throw Error(key);
    }
  }
  const dir = fs.mkdtempSync(path.join(root, 'cosyee-case-'));
  vi.stubEnv('COSYEE_HOME', dir);
  for (const [key, leaf] of isolated) vi.stubEnv(key, path.join(dir, leaf));
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'claude'));
  vi.stubEnv('COSYEE_CLAUDE', path.join(dir, 'absent'));
  return dir;
}

// cmd 包装进程可能先退出，保留启动时的 PID，检查其下的 Node 和原生进程。
function track() {
  const roots = new Set<number>();
  const extensions: string[][] = [];
  // 产品会去掉 PI_*，这里只补回离线开关；代理与用户目录必须由产品自己传给 Pi。
  type Launch = { args: string[]; envPairs: string[] };
  const proto = ChildProcess.prototype as ChildProcess & { spawn(options: Launch): number };
  const spawn = proto.spawn;
  const guard = vi.spyOn(proto, 'spawn').mockImplementation(function (this: ChildProcess, opts: Launch) {
    if (opts.envPairs?.some(v => v.startsWith('COSYEE_PI_PIPE='))) {
      for (const key of ['USERPROFILE', 'APPDATA', 'HTTPS_PROXY', 'NODE_USE_ENV_PROXY']) expect(opts.envPairs).toContain(key + '=' + process.env[key]);
      opts.envPairs.push('PI_OFFLINE=1');
      extensions.push(opts.args.filter(v => v.endsWith('.mjs')).map(v => path.basename(v)));
    }
    const result = spawn.call(this, opts);
    if (this.pid) roots.add(this.pid);
    return result;
  });
  return async (pi: boolean) => {
    guard.mockRestore();
    expect(roots.size).toBeGreaterThan(0);
    await vi.waitFor(() => {
      const live = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `$cosyIds=@(${[...roots].join(',')})
         do {
           $cosyFilter=($cosyIds | ForEach-Object { "ProcessId=$_ OR ParentProcessId=$_" }) -join ' OR '
           $cosyRows=@(Get-CimInstance Win32_Process -Filter $cosyFilter -Property ProcessId -ErrorAction Stop)
           $cosyNext=@($cosyRows.ProcessId | Where-Object { $_ -and $_ -notin $cosyIds })
           $cosyIds+=$cosyNext
         } while ($cosyNext.Count)
         $cosyRows.ProcessId`],
      { encoding: 'utf8', timeout: 8000 });
      expect(live.trim()).toBe('');
    }, { timeout: 10000, interval: 500 });
    console.log('PASS process cleanup');
    if (pi) {
      expect(extensions.length).toBeGreaterThan(0);
      for (const names of extensions) expect(names).toEqual(expect.arrayContaining(['cosyee-pi.mjs', 'cosyee-reload-models.mjs']));
      console.log('Pi extensions', extensions[0]);
    }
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
      const { spawnSpec } = await import('../../cli/process.js');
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
        const headers = { 'content-type': 'application/json', 'x-cosyee-ui-client': 'official-test-controlled' };
        const response = await fetch(`http://127.0.0.1:${server!.port}/api/${url}`, body === undefined ? { headers } : {
          method: 'POST', headers, body: JSON.stringify(body) });
        const data = await response.json() as Json;
        expect(response.ok, url + ': ' + data.error).toBe(true);
        return data;
      }
      async function login(engine: Engine) {
        const url = 'manage/logins';
        const { flowId } = await api(url, { kind: engine, route: { place: 'host' }, apiKey: 'synthetic-' + randomUUID(), ...engine === 'pi' ?
          { method: 'custom', baseUrl: base + '/pi', extra: { models: ['gpt-5'] } } : { method: 'apiKey' } });
        let state: Json = {};
        await vi.waitUntil(async () => {
          state = await api(url + '/' + flowId);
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
      await api('tool-profile', {
        apply: 'live', patch: { subagents: { delegate: { default: { backend: child, group: child, model: null, effort: null } } } },
      });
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
        ws({ t: 'send', cwd, id: randomUUID(), text: 'ACCEPT:' + tag, isNew, ...(isNew && { account,
          config: { engine: parent, model: parent === 'pi' ? 'cosyee-custom/gpt-5' : 'gpt-5', effort: parent === 'pi' ? 'none' : 'low', permissionMode: 'auto' } }) });
        const key = `${parent}:${tag}`;
        expected.push(key);
        if (tag === 'hold-main') {
          await wait(() => model.requests.includes(`${parent}:hold-main`) && events().some(f => f.status === 'running'));
          ws({ t: 'interrupt' });
          await wait(() => model.cancelled.includes(`${parent}:hold-main`));
        }
        const reply = (f: Json, text: string) => f.t === 'event' && JSON.stringify(f.e).includes(text);
        const delegated = tag === 'dispatch' || tag === 'busy';
        if (delegated) {
          const busy = tag === 'busy', childKey = `${child}:${busy ? 'hold-child' : 'child'}`;
          expected.push(childKey, key + ':result', key + ':notice');
          await wait(() => model.receipts.has(key + ':result') && events().some(f => reply(f, 'reply-' + tag)));
          const { session_id, task_id } = model.receipts.get(key + ':result')!;
          const task = (state: string) => jobs().find(j => j.conversationId === session_id && j.taskId === task_id &&
            j.description === tag && j.state === state);
          if (busy) {
            // 子任务仍挂起时主会话已收到受理回执，不靠停止操作解除工具调用。
            await wait(() => model.requests.includes(childKey) && !!task('running'));
            ws({ t: 'delegate.stop', toolUseId: task('running').toolUseId, taskId: task_id });
            await wait(() => task('stopped')?.stopEvidence === 'interrupted' && model.cancelled.includes(childKey));
          } else {
            await wait(() => !!task('done'));
            expect(task('done').tail).toContain('reply-child');
          }
          await wait(() => model.notices.has(key + ':notice'));
          expect(model.notices.get(key + ':notice')).toMatchObject({ conversationId: session_id, taskId: task_id,
            status: busy ? 'stopped' : 'done', resultId: expect.any(String) });
        }
        await wait(() => {
          const list = events(), running = list.findIndex(f => f.t === 'status' && f.status === 'running');
          const last = delegated ? list.findIndex(f => reply(f, 'notice-' + tag)) : running;
          return running >= 0 && last >= running && list.slice(last + 1).some(f => f.t === 'status' && f.status === 'idle');
        });
        expect(events().filter(f => f.t === 'error' || f.t === 'status' && f.error)).toEqual([]);
        if (tag !== 'hold-main') expect(events().some(f => f.t === 'event' && JSON.stringify(f.e).includes('reply-' + tag))).toBe(true);
        // 子请求与受理回执可并发到达，仍逐轮核对次数，拒绝重复派单。
        expect([...model.requests].sort()).toEqual([...expected].sort());
        console.log('PASS', tag);
      }
      await turn('first'); await turn('dispatch'); await turn('follow');
      await stop(); await start(); await turn('restart');
      await turn('hold-main'); await turn('resend'); await turn('busy');
      await stop(); expect([...model.requests].sort()).toEqual([...expected].sort());
    } catch (e) {
      console.error(frames.filter(f => ['status','error','stop'].includes(f.t)).slice(-5), model.requests, model.cancelled);
      throw e;
    } finally {
      try { try { await stop(); } finally { await check(parent === 'pi' || child === 'pi'); } }
      finally {
        for (const s of [model.server, proxy.server]) { s.close(); s.closeAllConnections(); }
        console.log('blocked', [...proxy.blocked]); vi.unstubAllEnvs();
      }
    }
  }, 150000);
}

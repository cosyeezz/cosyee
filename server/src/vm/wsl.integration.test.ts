import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { Duplex } from 'node:stream';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountRef } from '@cosyee/shared';
import {
  type DriverProcess, type GuestInstall, type HostServices, type SandboxHandle, type VmHost,
} from '../engine/contract.ts';
import { connectSandbox } from '../engine/runtime/sandbox.ts';
import { testSessionSpec } from '../engine/testing/specFixture.ts';
import { createLink, webSocketOverDuplex } from '../engine/transport/index.ts';
import { withSandboxIO } from './client.ts';
import { createSandboxHost } from './sandbox.ts';
import { drvfs } from './paths.ts';
import type { IsolatedProject, ReadCommand } from './readonly.ts';
import { bundleHost } from '../../../engine-host/bundle.ts';
import { createVmHost, nodeDigest, ubuntuDigest, wslConf } from './vm.ts';

const perfEnabled = process.env.COSYEE_ENGINE_WSL_PERF === '1';
const DISTRO = process.env.COSYEE_ENGINE_WSL_DISTRO ?? '';
// 存放发行版镜像和虚拟磁盘的目录。
const VM_ROOT = process.env.COSYEE_ENGINE_VM_DIR ?? '';
const enabled = process.env.COSYEE_ENGINE_WSL === '1' && DISTRO !== '' && VM_ROOT !== '';
const DISK = `${VM_ROOT}/${DISTRO}`;
const ROOTFS = `${VM_ROOT}/${ubuntuDigest}/asset`;
const NODE = `${VM_ROOT}/${nodeDigest}/asset`;
const FALLBACK_MESSAGE = '宿主机无法保证只读、禁联网和路径隔离，搜索和 Git 查询将由虚拟机执行';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(condition: () => boolean, timeoutMs = 15_000, label = '条件') {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时：' + label);
    await wait(20);
  }
}

async function readAll(stream: NodeJS.ReadableStream) {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

async function collect(stream: NodeJS.ReadableStream) {
  return (await readAll(stream)).toString();
}

type SpawnFn = (command: string, args: readonly string[], options?: {
  cwd?: string; env?: Record<string, string | undefined>; signal?: AbortSignal;
}) => Promise<DriverProcess>;

async function runGuest(
  spawn: SpawnFn, command: string, args: readonly string[], options: Parameters<SpawnFn>[2] = {},
) {
  const child = await spawn(command, args, options);
  child.child.stdin!.on('error', () => {});
  child.child.stdin!.end();
  const [stdout, stderr, exit] = await Promise.all([
    collect(child.child.stdout!), collect(child.child.stderr!), child.exited,
  ]);
  return { stdout, stderr, code: exit.code, signal: exit.signal };
}

function closeServer(server: Server) {
  return new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

describe.runIf(enabled)('真实 WSL2 专用发行版集成（H 组）', () => {
  let vm: VmHost;
  let root = '';
  let accountA = '';
  let accountB = '';
  let project = '';
  let perfDir = '';
  let bundle = '';
  let deployedHost = '';
  let cliRoot = '';
  let nsName = '';
  let httpServer: Server;
  let base = '';
  let httpPort = 0;
  let host: ReturnType<typeof createSandboxHost>;
  const handles: SandboxHandle[] = [];
  const reports: string[] = [];
  const carriers: Duplex[] = [];
  let dials = 0;
  let installSpec: GuestInstall;
  let projectGuest = '';
  let setupError: unknown;

  const ref: AccountRef = { machine: 'local', type: 'fake', accountId: 'account-a' };

  beforeAll(async () => {
    try {
      root = `${VM_ROOT}/h-it-${Date.now()}`;
      accountA = join(root, 'account-a');
      accountB = join(root, 'account-b');
      project = join(root, 'project');
      perfDir = join(root, 'perf');
      bundle = join(root, 'bundle');
      for (const dir of [root, accountA, accountB, project, perfDir]) await mkdir(dir, { recursive: true });
      await writeFile(join(accountA, 'marker.txt'), 'account-a-marker\n');
      await writeFile(join(accountB, 'marker.txt'), 'account-b-marker\n');
      await writeFile(join(project, 'hello.txt'), 'needle-target\n');
      await writeFile(join(project, 'other.txt'), 'other\n');
      writeHostGitRepo(project);
      await writeFile(join(project, 'untracked.txt'), 'untracked\n');

      vm = createVmHost({
        name: DISTRO, disk: DISK, rootfs: ROOTFS, node: NODE,
      }, process.platform);
      const states: unknown[] = [];
      await vm.ensure({ onProgress: state => states.push(state) });
      expect(states.at(-1)).toMatchObject({ state: 'running' });
      const config = await vm.exec(['cat', '/etc/wsl.conf']);
      expect(config.code).toBe(0);
      expect(config.stdout).toBe(wslConf);

      nsName = 'h-it-' + Math.random().toString(36).slice(2, 8);
      const added = await vm.exec(['ip', 'netns', 'add', nsName]);
      expect(added, added.stderr).toMatchObject({ code: 0 });
      const lo = await vm.exec(['ip', 'netns', 'exec', nsName, 'ip', 'link', 'set', 'lo', 'up']);
      expect(lo, lo.stderr).toMatchObject({ code: 0 });

      httpServer = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname === '/echo') {
          const chunks: Buffer[] = [];
          req.on('data', chunk => chunks.push(Buffer.from(chunk)));
          req.on('end', () => {
            res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': ['a=1; Path=/', 'b=2; Path=/'] });
            res.end((req.method ?? 'GET') + ':' + req.headers['x-test'] + ':' + Buffer.concat(chunks).toString());
          });
          return;
        }
        if (url.pathname === '/stream') {
          res.writeHead(200, { 'content-type': 'text/plain', 'x-stream': 'yes' });
          res.write('one');
          setTimeout(() => { if (!res.destroyed) res.end('two'); }, 30);
          return;
        }
        res.writeHead(404); res.end('missing');
      });
      await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
      httpPort = (httpServer.address() as AddressInfo).port;
      base = 'http://127.0.0.1:' + httpPort;

      installSpec = { kind: 'npm', package: 'fake-cli', version: '1.0.0', bin: 'fake' };
      const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
      cliRoot = '/opt/engine/cli-' + digest(JSON.stringify(installSpec));
      const pre = await vm.exec(['bash', '-ec',
        'install -d -m 755 "$1/bin"; printf "#!/bin/sh\\nexit 0\\n" > "$1/bin/fake"; chmod 755 "$1/bin/fake"',
        'x', cliRoot]);
      expect(pre, pre.stderr).toMatchObject({ code: 0 });

      const driverSource = `
        async function collect(stream) {
          const chunks = [];
          for await (const chunk of stream) chunks.push(Buffer.from(chunk));
          return Buffer.concat(chunks).toString();
        }
        function run(ctx, cmd, args, options = {}) {
          return new Promise((resolve, reject) => {
            try {
              const p = ctx.spawn(cmd, args, options);
              const out = collect(p.child.stdout);
              const err = collect(p.child.stderr);
              p.child.stdin.on('error', () => {});
              p.child.stdin.end(options.input ?? '');
              Promise.all([p.exited, out, err])
                .then(([exit, stdout, stderr]) => resolve({ exit, stdout, stderr, pid: p.pid }))
                .catch(reject);
            } catch (e) { reject(e); }
          });
        }
        export async function createDriver(ctx) {
          const port = ${httpPort};
          return {
            async probe() {
              const uid = await run(ctx, '/usr/bin/id', ['-u']);
              const shell = await run(ctx, '/bin/sh', ['-c',
                'printf "%s|%s|%s|%s|%s" "$(id -u)" "$HOME" "$FAKE_ENV" "\${OLD_ENV-unset}" "$EXTRA_IN_DRIVER"'],
                { cwd: '/home/self', env: { EXTRA_IN_DRIVER: 'driver-env' } });
              const res = await ctx.fetch('http://127.0.0.1:' + port + '/echo',
                { method: 'POST', headers: { 'x-test': 'driver' }, body: 'from-driver' });
              const fetchText = await res.text();
              return {
                available: true, cliVersion: 'fake-1.0.0',
                reason: JSON.stringify({
                  uid: uid.stdout.trim(), uidExit: uid.exit.code,
                  shell: shell.stdout, shellExit: shell.exit.code,
                  platform: ctx.platform, machine: ctx.machine, cli: ctx.cli,
                  fetchStatus: res.status, fetchText,
                }),
              };
            },
            async models() { return [{ id: 'fake-model', label: 'Fake' }]; },
            async inventory() { return { tools: [], mcp: [] }; },
            async release() {},
            async dispose() {},
            async start(spec, emit) {
              let count = 0;
              const sessionId = spec.sessionId;
              return {
                native: { kind: 'uuid', id: 'fake-native-' + sessionId },
                async prompt(turn) {
                  count++;
                  emit({ kind: 'assistant', data: { text: 'answer:' + count, turnId: turn.turnId, marker: 'driver-event' } });
                  const echo = await ctx.host.call('echo', { count, turnId: turn.turnId }, { sessionId });
                  const api = await ctx.host.api(sessionId);
                  const tool = await ctx.host.callTool({ sessionId, name: 'demo-tool', args: { count } });
                  const res = await ctx.fetch('http://127.0.0.1:' + port + '/stream');
                  const fetchText = await res.text();
                  return {
                    marker: 'prompt-result', count, echo, apiUrl: api.url,
                    toolText: tool.content[0].text, fetchText,
                  };
                },
                async interrupt() {},
                async configure() { return {}; },
                async reply() { return { accepted: true }; },
                async inventory() { return { tools: [], mcp: [] }; },
                async close() {},
              };
            },
          };
        }
      `;
      const driverFile = join(root, 'driver.ts');
      await writeFile(driverFile, driverSource);
      const transport = fileURLToPath(new URL('../engine/transport/index.ts', import.meta.url));
      const manifest = await bundleHost(bundle, transport, { fake: driverFile });
      expect(manifest.some(name => /claude\/manager|delegate\/jobs|node:sqlite|sqlite/.test(name))).toBe(false);
      const files = ['host.mjs', 'sandbox.py', 'guard.py', 'wrapper.py', 'account_store.py', 'account-auth.json'];
      const contents = await Promise.all(files.map(file => readFile(join(bundle, file))));
      deployedHost = '/opt/engine/host-' + digest(contents.map(digest).join(':'));

      projectGuest = drvfs.toGuest(project);
      host = createSandboxHost({
        vm,
        vmUse: { async acquire(_u, o) { if (o.start) await vm.ensure({ signal: o.signal }); return { release() {} }; } },
        network: {
          async ensure() { return { netns: '/run/netns/' + nsName }; },
          state() { return 'ok'; },
          onState() { return () => {}; },
        },
        machine: 'local',
        bundle,
        connect: nextBridge => createLink({
          reconnectDelayMs: 50, handshakeTimeoutMs: 15_000,
          connect: async signal => {
            dials++;
            const io = await nextBridge(signal);
            carriers.push(io);
            return webSocketOverDuplex(io, signal);
          },
        }),
        guestInstall: async () => installSpec,
        report: message => { reports.push(message); },
      });
    } catch (err) {
      setupError = err;
      throw err;
    }
  });

  afterAll(async () => {
    for (const handle of handles.splice(0)) await handle.close().catch(() => {});
    try {
      if (vm) {
        await vm.exec(['ip', 'netns', 'del', nsName]).catch(() => {});
        if (cliRoot) await vm.exec(['rm', '-rf', '--', cliRoot]).catch(() => {});
        if (deployedHost) await vm.exec(['rm', '-rf', '--', deployedHost]).catch(() => {});
        await vm.stop().catch(() => {});
      }
    } finally {
      if (httpServer) await closeServer(httpServer).catch(() => {});
      if (root && root.startsWith(VM_ROOT + '/h-it-')) {
        await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => {});
      }
    }
    if (setupError) console.error('setupError', setupError);
  });

  function services() {
    const calls: { kind: string; [key: string]: unknown }[] = [];
    const value: HostServices = {
      async callTool(call) {
        calls.push({ kind: 'tool', call });
        return { content: [{ type: 'text', text: 'tool-ok:' + call.name }] };
      },
      async api(sessionId) {
        calls.push({ kind: 'api', sessionId });
        return { url: 'http://127.0.0.1:1/api/' + sessionId, token: 'redacted' };
      },
      async call(op, payload, o) {
        calls.push({ kind: 'call', op, payload, sessionId: o?.sessionId });
        return { echo: payload, sessionId: o?.sessionId };
      },
    };
    return { value, calls };
  }

  it('真实沙箱：uid/seccomp/bwrap、驱动与反向调用、回环 HTTP、进程转发、补挂、重连与清理', async () => {
    expect(setupError).toBeUndefined();
    const svc = services();
    const site = {
      home: '/home/self',
      env: { FAKE_ENV: 'from-site', OLD_ENV: 'must-be-unset' },
      unset: ['OLD_ENV'],
      mounts: [{ host: accountA, guest: '/storage', mode: 'rw' as const }],
      loopback: [httpPort],
    };
    const handle = await host.open({ key: 'account-a', namespaceId: 'ns-it', type: 'fake', site });
    handles.push(handle);
    expect(reports).toContain(FALLBACK_MESSAGE);
    expect(handle.link.state).toBe('open');
    await waitFor(() => carriers.length >= 1, 5000, '首次桥接');
    const client = await withSandboxIO(connectSandbox, { acquire: async () => ({ release() {} }) })(handle.link, svc.value, ref, installSpec);
    try {
      const probe = await client.driver.probe();
      expect(probe.available).toBe(true);
      const info = JSON.parse(probe.reason ?? '{}') as Record<string, unknown>;
      const uid = String(info.uid);
      expect(uid).not.toBe('1000');
      expect(Number(uid)).toBeGreaterThanOrEqual(1001);
      expect(Number(uid)).toBeLessThanOrEqual(1253);
      expect(info.uidExit).toBe(0);
      expect(info.shell).toBe(`${uid}|/home/self|from-site|unset|driver-env`);
      expect(info.shellExit).toBe(0);
      expect(info.platform).toBe('linux');
      expect(info.machine).toBe('local');
      expect(info.cli).toEqual({ command: '/cli/bin/fake', version: '1.0.0' });
      expect(info.fetchStatus).toBe(200);
      expect(info.fetchText).toBe('POST:driver:from-driver');

      expect(await client.driver.models({ accountId: 'account-a', home: '/home/self', env: {} }))
        .toEqual([{ id: 'fake-model', label: 'Fake' }]);
      expect(await client.driver.inventory({ accountId: 'account-a', home: '/home/self', env: {} },
        { cwd: '/home/self', resources: {} as never })).toEqual({ tools: [], mcp: [] });

      const events: unknown[] = [];
      const session = await client.driver.start({
        sessionId: 'fake-session', account: { accountId: 'account-a', home: '/home/self', env: {} },
        cwd: '/home/self', systemPrompt: '', resources: {} as never,
        spec: testSessionSpec('claude', 'chat', { sessionId: 'fake-session' }),
      }, event => events.push(event));
      expect(session.native).toEqual({ kind: 'uuid', id: 'fake-native-fake-session' });
      const prompt = await session.prompt({ turnId: 'turn-1', messages: [] }) as unknown as Record<string, unknown>;
      expect(prompt).toMatchObject({
        marker: 'prompt-result', count: 1,
        echo: { echo: { count: 1, turnId: 'turn-1' }, sessionId: 'fake-session' },
        apiUrl: 'http://127.0.0.1:1/api/fake-session',
        toolText: 'tool-ok:demo-tool',
        fetchText: 'onetwo',
      });
      await waitFor(() => events.length >= 1, 5000, '驱动事件');
      expect(events[0]).toMatchObject({ kind: 'assistant', data: { marker: 'driver-event', turnId: 'turn-1' } });
      expect(svc.calls).toEqual(expect.arrayContaining([
        { kind: 'call', op: 'echo', payload: { count: 1, turnId: 'turn-1' }, sessionId: 'fake-session' },
        { kind: 'api', sessionId: 'fake-session' },
        { kind: 'tool', call: { sessionId: 'fake-session', name: 'demo-tool', args: { count: 1 } } },
      ]));

      // 宿主侧反向 fetch 走 sandboxFetch -> host.ts vm.fetch -> 回环转发到 Windows 本地服务。
      const post = await client.fetch!(base + '/echo', {
        method: 'POST', headers: { 'x-test': 'client' }, body: 'from-client',
      });
      expect(post.status).toBe(200);
      expect(post.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
      expect(await post.text()).toBe('POST:client:from-client');
      const streamed = await client.fetch!(base + '/stream');
      expect(streamed.headers.get('x-stream')).toBe('yes');
      expect(await streamed.text()).toBe('onetwo');
      await expect(client.fetch!('http://127.0.0.1:1/')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });

      const shell = await runGuest(client.spawn!, '/bin/sh', ['-c',
        'printf "%s|%s|%s|%s|%s|%s" "$(id -u)" "$HOME" "$FAKE_ENV" "${OLD_ENV-unset}" "$PWD" "$EXTRA"'],
        { cwd: '/home/self', env: { EXTRA: 'spawn-env' } });
      expect(shell.code).toBe(0);
      expect(shell.stdout).toBe(`${uid}|/home/self|from-site|unset|/home/self|spawn-env`);
      const ownership = await runGuest(client.spawn!, '/bin/stat', ['-c', '%u:%g', '/storage/marker.txt']);
      expect(ownership.code).toBe(0);
      expect(ownership.stdout.trim()).toBe(`${uid}:${uid}`);
      expect((await runGuest(client.spawn!, '/bin/cat', ['/storage/marker.txt'])).stdout).toBe('account-a-marker\n');
      await runGuest(client.spawn!, '/bin/sh', ['-c', 'printf written-from-vm > /storage/out.txt']);
      expect(await readFile(join(accountA, 'out.txt'), 'utf8')).toBe('written-from-vm');

      // 项目目录在 mount 前不可见，运行中补挂后才可见且写共享到宿主。
      expect((await runGuest(client.spawn!, '/bin/sh', ['-c', `test -e '${projectGuest}/hello.txt'`])).code).toBe(1);
      await handle.mount([{ host: project, guest: projectGuest, mode: 'rw' }]);
      expect((await runGuest(client.spawn!, '/bin/cat', [projectGuest + '/hello.txt'])).stdout).toBe('needle-target\n');
      await runGuest(client.spawn!, '/bin/sh', ['-c', `printf vm-added > '${projectGuest}/vm-added.txt'`]);
      expect(await readFile(join(project, 'vm-added.txt'), 'utf8')).toBe('vm-added');
      await handle.mount([{ host: project, guest: projectGuest, mode: 'rw' }]);
      await expect(handle.mount([{ host: accountA, guest: projectGuest, mode: 'rw' }]))
        .rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(handle.mount([{ host: project, guest: projectGuest + '/nested', mode: 'ro' }]))
        .rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(handle.mount([{ host: project, guest: '/etc/evil', mode: 'ro' }]))
        .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

      // 停止转发进程会结束整个进程组。
      const sleeper = await client.spawn!('/bin/sleep', ['424242']);
      const beforeKill = await vm.exec(['sh', '-c', `ps -eo args | grep -c '[s]leep 424242'`]);
      expect(beforeKill.stdout.trim()).toBe('1');
      await sleeper.stop({ graceMs: 500 });
      await sleeper.exited;
      await wait(100);
      const afterKill = await vm.exec(['sh', '-c', `ps -eo args | grep -c '[s]leep 424242'`]);
      expect(afterKill.stdout.trim()).toBe('0');

      // 删除当前底层承载触发 A2 重连；同一沙箱进程与会话继续可用。
      const ownerBefore = await vm.exec(['sh', '-c', 'cat /run/engine/*/owner']);
      expect(ownerBefore.code).toBe(0);
      expect(ownerBefore.stdout.trim()).not.toBe('');
      const owner = JSON.parse(ownerBefore.stdout.trim()) as number[];
      expect(owner).toHaveLength(4);
      expect(owner[2]).toBe(Number(uid));
      expect(owner[3]).toBe(Number(uid));
      const beforeDials = dials;
      carriers[carriers.length - 1].destroy();
      await waitFor(() => dials > beforeDials && handle.link.state === 'open', 15_000, '重拨后链路恢复');
      const ownerAfter = await vm.exec(['sh', '-c', 'cat /run/engine/*/owner']);
      expect(ownerAfter.stdout).toBe(ownerBefore.stdout);
      const again = await session.prompt({ turnId: 'turn-2', messages: [] }) as unknown as Record<string, unknown>;
      expect(again).toMatchObject({ marker: 'prompt-result', count: 2 });
      expect(await (await client.fetch!(base + '/echo')).text()).toBe('GET:undefined:');

      // driver.dispose + handle.close 清理宿主进程、桥和 /run/engine 目录。
      await client.driver.release('account-a');
      await client.driver.dispose();
      await handle.close();
      const index = handles.indexOf(handle);
      if (index >= 0) handles.splice(index, 1);
      let left = '';
      for (let i = 0; i < 50; i++) {
        left = (await vm.exec(['sh', '-c', 'ls -A /run/engine'])).stdout.trim();
        if (!left) break;
        await wait(100);
      }
      if (left) {
        const detail = await vm.exec(['sh', '-c', 'ls -la /run/engine; ps -eo pid,args | grep -E "[s]andbox.py|[h]ost.mjs" || true']);
        throw new Error('沙箱清理残留: ' + JSON.stringify({ left, detail }));
      }
      const leftover = await vm.exec(['sh', '-c', 'ps -eo args | grep -E "[s]andbox.py|[h]ost.mjs" || true']);
      expect(leftover.stdout.trim()).toBe('');
    } finally {
      await handle.close().catch(() => {});
      await wait(100);
    }
  }, 180_000);

  it('不同账号沙箱挂载互相隔离，只暴露各自的 /storage', async () => {
    const guestA = drvfs.toGuest(accountA);
    const guestB = drvfs.toGuest(accountB);
    const siteA = { home: '/home/self', env: {}, mounts: [{ host: accountA, guest: '/storage', mode: 'rw' as const }] };
    const siteB = { home: '/home/self', env: {}, mounts: [{ host: accountB, guest: '/storage', mode: 'rw' as const }] };
    const a = await host.open({ key: 'iso-a', namespaceId: 'ns-it', type: 'fake', site: siteA });
    handles.push(a);
    const b = await host.open({ key: 'iso-b', namespaceId: 'ns-it', type: 'fake', site: siteB });
    handles.push(b);
    try {
      const ca = await withSandboxIO(connectSandbox, { acquire: async () => ({ release() {} }) })(a.link, services().value,
        { machine: 'local', type: 'fake', accountId: 'iso-a' }, installSpec);
      const cb = await withSandboxIO(connectSandbox, { acquire: async () => ({ release() {} }) })(b.link, services().value,
        { machine: 'local', type: 'fake', accountId: 'iso-b' }, installSpec);
      const catA = await runGuest(ca.spawn!, '/bin/cat', ['/storage/marker.txt']);
      const catB = await runGuest(cb.spawn!, '/bin/cat', ['/storage/marker.txt']);
      if (catA.code !== 0 || catA.stdout !== 'account-a-marker\n' || catB.code !== 0 || catB.stdout !== 'account-b-marker\n') {
        const retries: unknown[] = [];
        for (let i = 0; i < 3; i++) retries.push(await runGuest(cb.spawn!, '/bin/cat', ['/storage/marker.txt']));
        const hostB = await readFile(join(accountB, 'marker.txt'), 'utf8');
        const diagB = await runGuest(cb.spawn!, '/bin/sh', ['-c', 'ls -la /storage; wc -c /storage/marker.txt; cat /storage/marker.txt']);
        const diagA = await runGuest(ca.spawn!, '/bin/sh', ['-c', 'ls -la /storage; wc -c /storage/marker.txt; cat /storage/marker.txt']);
        throw new Error('隔离读取失败: ' + JSON.stringify({ catA, catB, retries, hostB, diagA, diagB }));
      }
      expect((await runGuest(ca.spawn!, '/bin/sh', ['-c', `cat '${guestB}/marker.txt' 2>/dev/null; echo code=$?`])).stdout.trim())
        .toBe('code=1');
      expect((await runGuest(cb.spawn!, '/bin/sh', ['-c', `cat '${guestA}/marker.txt' 2>/dev/null; echo code=$?`])).stdout.trim())
        .toBe('code=1');
      for (let i = 0; i < 5; i++) {
        const a = await runGuest(ca.spawn!, '/bin/cat', ['/storage/marker.txt']);
        const b = await runGuest(cb.spawn!, '/bin/cat', ['/storage/marker.txt']);
        if (a.stdout !== 'account-a-marker\n' || b.stdout !== 'account-b-marker\n')
          throw new Error('重复 cat 输出丢失: ' + JSON.stringify({ i, a, b }));
      }
      await ca.driver.dispose();
      await cb.driver.dispose();
    } finally {
      await a.close();
      await b.close();
      for (const handle of [a, b]) {
        const index = handles.indexOf(handle);
        if (index >= 0) handles.splice(index, 1);
      }
    }
  }, 120_000);

  it('S3 回退：无 isolate 时隐藏 /engine/bin、wrapper 未启用，VM 原生 git/rg 可用并报告回退', async () => {
    const before = reports.length;
    const handle = await host.open({
      key: 'fallback', namespaceId: 'ns-it', type: 'fake',
      site: {
        home: '/home/self', env: { FAKE_ENV: 'fallback' },
        mounts: [{ host: project, guest: projectGuest, mode: 'rw' }],
      },
    });
    handles.push(handle);
    try {
      expect(reports.slice(before)).toContain(FALLBACK_MESSAGE);
      const client = await withSandboxIO(connectSandbox, { acquire: async () => ({ release() {} }) })(handle.link, services().value,
        { machine: 'local', type: 'fake', accountId: 'fallback' }, installSpec);
      const output = await runGuest(client.spawn!, '/bin/sh', ['-c',
        'echo PATH=$PATH; echo RGREP=$USE_BUILTIN_RIPGREP; '
        + 'echo GIT=$(command -v git); echo RG=$(command -v rg); '
        + 'test -S /ipc/read; echo IPC_SOCKET=$?; '
        + `cd '${projectGuest}' && git status --porcelain=v1 && rg -n needle-target hello.txt`]);
      expect(output.code).toBe(0);
      expect(output.stdout).toContain('PATH=/cli/bin:/usr/local/bin:/usr/bin:/bin');
      expect(output.stdout).not.toContain('/engine/bin');
      expect(output.stdout).toContain('RGREP=0');
      expect(output.stdout).toContain('GIT=/usr/bin/git');
      expect(output.stdout).toContain('RG=/usr/bin/rg');
      expect(output.stdout).toContain('IPC_SOCKET=1');
      expect(output.stdout).toContain('?? untracked.txt');
      expect(output.stdout).toContain('1:needle-target');
      await client.driver.dispose();
      await handle.close();
      const index = handles.indexOf(handle);
      if (index >= 0) handles.splice(index, 1);
    } finally {
      await handle.close().catch(() => {});
    }
  }, 120_000);

  it('加速模式与假 isolate：/engine/bin wrapper 经 /ipc/read、vm.read 分块和回退帧工作', async () => {
    const viewRoot = join(root, 'view');
    await mkdir(join(viewRoot, '.git', 'objects'), { recursive: true });
    await writeFile(join(viewRoot, '.git', 'config'),
      '[core]\nrepositoryformatversion = 0\nbare = false\n');
    await writeFile(join(accountA, 'native.txt'), 'needle-native\n');
    let releases = 0;
    let grants = 0;
    let closed = 0;
    let granted = '';
    const commands: ReadCommand[] = [];
    const isolate = async (hostPath: string): Promise<IsolatedProject> => {
      grants++;
      granted = hostPath;
      return {
        async acquire() {
          return {
            root: viewRoot,
            async run(command, _signal, write) {
              commands.push(command);
              if (command.tool === 'rg') {
                await write(1, Buffer.alloc(30_000, 'x'));
                return 0;
              }
              await write(1, Buffer.from(' M host-git\n'));
              return 0;
            },
            async release() { releases++; },
          };
        },
        async close() { closed++; },
      };
    };
    const localReports: string[] = [];
    const localHost = createSandboxHost({
      vm,
      vmUse: { async acquire(_u, o) { if (o.start) await vm.ensure({ signal: o.signal }); return { release() {} }; } },
      network: {
        async ensure() { return { netns: '/run/netns/' + nsName }; },
        state() { return 'ok'; },
        onState() { return () => {}; },
      },
      machine: 'local', bundle,
      connect: nextBridge => createLink({
        reconnectDelayMs: 50, handshakeTimeoutMs: 15_000,
        connect: async signal => webSocketOverDuplex(await nextBridge(signal), signal),
      }),
      guestInstall: async () => installSpec,
      report: message => { localReports.push(message); },
      isolate,
    });
    const handle = await localHost.open({
      key: 'accelerated', namespaceId: 'ns-it', type: 'fake',
      site: { home: '/home/self', env: {}, mounts: [{ host: accountA, guest: '/storage', mode: 'rw' }] },
    });
    try {
      expect(localReports).toHaveLength(0);
      const client = await withSandboxIO(connectSandbox, { acquire: async () => ({ release() {} }) })(handle.link, services().value,
        { machine: 'local', type: 'fake', accountId: 'accelerated' }, installSpec);
      expect(grants).toBe(0);
      await handle.mount([{ host: project, guest: projectGuest, mode: 'ro' }]);
      expect(grants).toBe(1);
      expect(resolve(granted).toLowerCase()).toBe(resolve(project).toLowerCase());
      const env = await runGuest(client.spawn!, '/bin/sh', ['-c',
        'echo PATH=$PATH; echo RG=$(command -v rg); echo GIT=$(command -v git); '
        + 'test -S /ipc/read; echo SOCKET=$?; test -x /engine/bin/rg; echo WRAPPER=$?']);
      expect(env.code).toBe(0);
      expect(env.stdout).toContain('PATH=/engine/bin:/cli/bin:/usr/local/bin:/usr/bin:/bin');
      expect(env.stdout).toContain('RG=/engine/bin/rg');
      expect(env.stdout).toContain('GIT=/engine/bin/git');
      expect(env.stdout).toContain('SOCKET=0');
      expect(env.stdout).toContain('WRAPPER=0');

      const big = await runGuest(client.spawn!, '/bin/sh', ['-c', `cd '${projectGuest}' && rg -n needle .`]);
      expect(big.code).toBe(0);
      expect(big.stdout).toBe('x'.repeat(30_000));
      expect(commands.some(command => command.tool === 'rg' && command.args.includes('needle'))).toBe(true);
      const git = await runGuest(client.spawn!, '/bin/sh', ['-c', `cd '${projectGuest}' && git status --short`]);
      expect(git.code).toBe(0);
      expect(git.stdout).toBe(' M host-git\n');
      expect(commands.some(command => command.tool === 'git' && command.args.includes('status'))).toBe(true);

      // 未映射的 cwd：serveRead 返回 frame 0，wrapper 回退到 VM 原生工具。
      const native = await runGuest(client.spawn!, '/bin/sh', ['-c', 'cd /storage && rg -n needle native.txt']);
      expect(native.code).toBe(0);
      expect(native.stdout).toBe('1:needle-native\n');
      expect(releases).toBe(2);
      await client.driver.dispose();
      await handle.close();
      expect(closed).toBe(1);
    } finally { await handle.close().catch(() => {}); }
  }, 120_000);

  it('补挂目标拒绝符号链接：预检与 sandbox.py 的 dir_fd 逐段检查都不创建宿主目标', async () => {
    const handle = await host.open({
      key: 'mount-link', namespaceId: 'ns-it', type: 'fake',
      site: {
        home: '/home/self', env: {},
        mounts: [{ host: accountA, guest: '/storage', mode: 'rw' }],
      },
    });
    handles.push(handle);
    const client = await withSandboxIO(connectSandbox, { acquire: async () => ({ release() {} }) })(handle.link, services().value,
      { machine: 'local', type: 'fake', accountId: 'mount-link' }, installSpec);
    try {
      for (const guest of ['/lib', '/lib/x', '/lib64', '/lib64/x']) {
        await expect(handle.link.call('vm.mountpoints', {
          items: [{ guest, file: false }],
        }), guest).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: '无效的挂载目标' });
      }
      const make = await runGuest(client.spawn!, '/bin/ln', ['-s', '/storage', '/home/self/escape-link']);
      expect(make.code, make.stderr).toBe(0);
      await expect(handle.link.call('vm.mountpoints', {
        items: [{ guest: '/home/self/escape-link/should-not-exist', file: false }],
      })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      // Invoke sandbox.py mount directly (bypassing host.ts precheck) so the
      // dir_fd walk itself must reject the symlink.
      const sandboxUid = Number((await runGuest(client.spawn!, '/usr/bin/id', ['-u'])).stdout.trim());
      const ownerRows = await vm.exec(['sh', '-c',
        'for f in /run/engine/*/owner; do printf "%s\\t" "${f%/owner}"; cat "$f"; echo; done']);
      expect(ownerRows.code).toBe(0);
      const runDir = ownerRows.stdout.trim().split(/\r?\n/).map(line => {
        const [dir, owner] = line.split('\t');
        return { dir, owner: JSON.parse(owner) as number[] };
      }).find(item => item.owner[2] === sandboxUid)?.dir;
      expect(runDir).toBeTruthy();
      const direct = await vm.exec([
        'unshare', '--mount', '--propagation', 'private', '--',
        'python3', '-I', deployedHost + '/sandbox.py', 'mount', runDir!,
      ], {
        input: JSON.stringify([{
          host: project, guest: '/home/self/escape-link/should-not-exist', mode: 'ro', file: false,
        }]),
      });
      expect(direct.code).not.toBe(0);
      const directReserved = await vm.exec([
        'unshare', '--mount', '--propagation', 'private', '--',
        'python3', '-I', deployedHost + '/sandbox.py', 'mount', runDir!,
      ], {
        input: JSON.stringify([{ host: project, guest: '/lib/x', mode: 'ro', file: false }]),
      });
      expect(directReserved.code).not.toBe(0);
      await expect(lstat(join(accountA, 'should-not-exist'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(handle.mount([{
        host: project, guest: '/home/self/escape-link/should-not-exist', mode: 'ro',
      }])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
      await expect(lstat(join(accountA, 'should-not-exist'))).rejects.toMatchObject({ code: 'ENOENT' });
      await handle.close();
      const index = handles.indexOf(handle);
      if (index >= 0) handles.splice(index, 1);
    } finally {
      await handle.close().catch(() => {});
    }
  }, 120_000);

  it('seccomp 拒绝全部 CLONE_NEW* 的 unshare/clone（含 CLONE_NEWTIME 与 CLONE_NEWCGROUP）', async () => {
    const handle = await host.open({
      key: 'clone-flags', namespaceId: 'ns-it', type: 'fake',
      site: {
        home: '/home/self', env: {},
        mounts: [{ host: accountA, guest: '/storage', mode: 'ro' }],
      },
    });
    handles.push(handle);
    const client = await withSandboxIO(connectSandbox, { acquire: async () => ({ release() {} }) })(handle.link, services().value,
      { machine: 'local', type: 'fake', accountId: 'clone-flags' }, installSpec);
    try {
      const script = `
import ctypes, json, os, signal
libc = ctypes.CDLL(None, use_errno=True)
libc.unshare.argtypes = [ctypes.c_int]
libc.unshare.restype = ctypes.c_int
libc.syscall.restype = ctypes.c_long
out = {}
def attempt(key, fn):
    ctypes.set_errno(0)
    r = fn()
    out[key] = [int(r), int(ctypes.get_errno())]
def clone(fl):
    r = libc.syscall(ctypes.c_long(56), ctypes.c_ulong(fl),
                     ctypes.c_void_p(0), ctypes.c_void_p(0),
                     ctypes.c_void_p(0), ctypes.c_void_p(0))
    if r == 0:
        os._exit(0)
    if r > 0:
        os.kill(r, signal.SIGKILL)
        os.waitpid(r, 0)
    return r
for f in (0x80, 0x20000, 0x2000000, 0x4000000, 0x8000000, 0x10000000, 0x20000000, 0x40000000):
    k = format(f, 'x')
    attempt('unshare_' + k, lambda f=f: libc.unshare(f))
    attempt('clone_' + k, lambda f=f: clone(f | 17))
    # CLONE_THREAD without CLONE_SIGHAND is EINVAL in the kernel, so this
    # probe returns EPERM only when seccomp matches the namespace flag.
    attempt('probe_' + k, lambda f=f: clone(f | 0x10000 | 17))
print('FLAGS_JSON ' + json.dumps(out), flush=True)
`;
      const result = await runGuest(client.spawn!, '/usr/bin/python3', ['-I', '-c', script]);
      expect(result.code, result.stderr).toBe(0);
      const line = result.stdout.split(/\r?\n/).find(item => item.startsWith('FLAGS_JSON '));
      expect(line, result.stdout + result.stderr).toBeTruthy();
      const values = JSON.parse(line!.slice('FLAGS_JSON '.length)) as Record<string, [number, number]>;
      for (const flag of [0x80, 0x20000, 0x2000000, 0x4000000, 0x8000000, 0x10000000, 0x20000000, 0x40000000]) {
        const key = flag.toString(16);
        expect(values['unshare_' + key], `unshare ${key}`).toEqual([-1, 1]);
        expect(values['clone_' + key], `clone ${key}`).toEqual([-1, 1]);
        expect(values['probe_' + key], `probe ${key}`).toEqual([-1, 1]);
      }
      await client.driver.dispose();
      await handle.close();
      const index = handles.indexOf(handle);
      if (index >= 0) handles.splice(index, 1);
    } finally {
      await handle.close().catch(() => {});
    }
  }, 120_000);

  it('同 namespace 同端口双沙箱：独立 uid/回环地址、nft 规则与跨沙箱拒绝', async () => {
    const openDual = (key: string, account: string) => host.open({
      key, namespaceId: 'ns-it', type: 'fake',
      site: {
        home: '/home/self', env: {},
        mounts: [{ host: account, guest: '/storage', mode: 'rw' }],
        loopback: [httpPort],
      },
    });
    const a = await openDual('dual-a', accountA);
    handles.push(a);
    let b: SandboxHandle | undefined;
    let ca: Awaited<ReturnType<ReturnType<typeof withSandboxIO>>> | undefined;
    let cb: Awaited<ReturnType<ReturnType<typeof withSandboxIO>>> | undefined;
    try {
      b = await openDual('dual-b', accountB);
      handles.push(b);
      ca = await withSandboxIO(connectSandbox, { acquire: async () => ({ release() {} }) })(a.link, services().value,
        { machine: 'local', type: 'fake', accountId: 'dual-a' }, installSpec);
      cb = await withSandboxIO(connectSandbox, { acquire: async () => ({ release() {} }) })(b.link, services().value,
        { machine: 'local', type: 'fake', accountId: 'dual-b' }, installSpec);
      const [ua, ub] = await Promise.all([
        runGuest(ca.spawn!, '/usr/bin/id', ['-u']),
        runGuest(cb.spawn!, '/usr/bin/id', ['-u']),
      ]);
      expect(ua.code, ua.stderr).toBe(0);
      expect(ub.code, ub.stderr).toBe(0);
      const uidA = ua.stdout.trim(), uidB = ub.stdout.trim();
      expect(uidA).not.toBe(uidB);
      expect(Number(uidA)).toBeGreaterThanOrEqual(1001);
      expect(Number(uidB)).toBeGreaterThanOrEqual(1001);
      const addrA = `127.0.0.${Number(uidA) - 999}`;
      const addrB = `127.0.0.${Number(uidB) - 999}`;
      expect(addrA).not.toBe(addrB);

      for (const [name, client, uid, label] of [
        ['A', ca, uidA, 'from-a'], ['B', cb, uidB, 'from-b'],
      ] as const) {
        const self = await runGuest(client.spawn!, '/usr/bin/python3', ['-I', '-c', `
import urllib.request
req = urllib.request.Request('http://127.0.0.1:${httpPort}/echo', data=b'${label}',
    headers={'x-test': 'dual'})
print(urllib.request.urlopen(req, timeout=5).read().decode(), flush=True)
`]);
        expect(self.code, `${name}: ${self.stderr}`).toBe(0);
        expect(self.stdout.trim(), name).toBe('POST:dual:' + label);
        const owner = await runGuest(client.spawn!, '/bin/stat', ['-c', '%u:%g', '/storage/marker.txt']);
        expect(owner.code, `${name}: ${owner.stderr}`).toBe(0);
        expect(owner.stdout.trim(), name).toBe(`${uid}:${uid}`);
      }

      const owners = await vm.exec(['sh', '-c', 'for f in /run/engine/*/owner; do cat "$f"; echo; done']);
      expect(owners.code).toBe(0);
      const parsed = owners.stdout.trim().split(/\r?\n/).filter(Boolean)
        .map(line => JSON.parse(line) as number[]);
      expect(parsed).toHaveLength(2);
      expect(parsed.map(item => item[2]).sort()).toEqual([Number(uidA), Number(uidB)].sort());
      expect(parsed.map(item => item[3]).sort()).toEqual([Number(uidA), Number(uidB)].sort());

      const rules = await vm.exec(['ip', 'netns', 'exec', nsName, 'nft', 'list', 'ruleset']);
      expect(rules.code, rules.stderr).toBe(0);
      expect(rules.stdout).toContain(`table inet h_sb_${uidA}`);
      expect(rules.stdout).toContain(`table inet h_sb_${uidB}`);
      expect(rules.stdout).toContain(`dnat ip to ${addrA}:${httpPort}`);
      expect(rules.stdout).toContain(`dnat ip to ${addrB}:${httpPort}`);
      expect(rules.stdout).toContain('reject with tcp reset');

      const crossScript = (target: string) => `
import socket
try:
    s = socket.create_connection(('${target}', ${httpPort}), timeout=3)
except Exception as e:
    print('CROSS_REJECTED', type(e).__name__, flush=True)
else:
    print('CROSS_OK', flush=True)
    try:
        s.settimeout(1)
        s.sendall(b'GET /echo HTTP/1.0\\r\\nHost: x\\r\\n\\r\\n')
        s.recv(64)
    except Exception:
        pass
    s.close()
`;
      for (const [name, client, target] of [
        ['A->B', ca, addrB], ['B->A', cb, addrA],
      ] as const) {
        const cross = await runGuest(client.spawn!, '/usr/bin/python3', ['-I', '-c', crossScript(target)]);
        expect(cross.code, `${name}: ${cross.stderr}`).toBe(0);
        expect(cross.stdout, name).toContain('CROSS_REJECTED');
        expect(cross.stdout, name).not.toContain('CROSS_OK');
      }
      await ca.driver.dispose();
      await cb.driver.dispose();
      await a.close();
      await b.close();
      for (const handle of [a, b]) {
        const index = handles.indexOf(handle);
        if (index >= 0) handles.splice(index, 1);
      }
      for (let i = 0; i < 30; i++) {
        const left = await vm.exec(['ip', 'netns', 'exec', nsName, 'nft', 'list', 'ruleset']);
        if (!left.stdout.includes('h_sb_')) break;
        await wait(100);
      }
      const left = await vm.exec(['ip', 'netns', 'exec', nsName, 'nft', 'list', 'ruleset']);
      expect(left.stdout).not.toContain('h_sb_');
    } finally {
      await ca?.driver.dispose().catch(() => {});
      await cb?.driver.dispose().catch(() => {});
      await b?.close().catch(() => {});
      await a.close().catch(() => {});
    }
  }, 180_000);

  it.skipIf(!perfEnabled)('性能：宿主直接执行 vs 沙箱内 VM 原生 git status / rg（P50/P95）', async () => {
    const hostGit = process.env.COSYEE_HOST_GIT ?? 'git';
    const hostRg = process.env.COSYEE_HOST_RG;
    if (!hostRg) throw new Error('性能测试需要环境变量 COSYEE_HOST_RG 指向宿主 rg 可执行文件');
    const execFileAsync = promisify(execFile);
    const perfs = join(root, 'perf-repo');
    await mkdir(perfs, { recursive: true });
    const writes: Promise<void>[] = [];
    const dirs = 40, filesPerDir = 40;
    for (let d = 0; d < dirs; d++) {
      const dir = join(perfs, 'd' + d);
      await mkdir(dir);
      for (let f = 0; f < filesPerDir; f++) {
        const body = (f === 0 && d % 2 === 0 ? 'needle line\n' : 'line\n') + 'x'.repeat(280);
        writes.push(writeFile(join(dir, `f${f}.txt`), body));
        if (writes.length >= 200) await Promise.all(writes.splice(0));
      }
    }
    await Promise.all(writes);
    execFileSync(hostGit, ['init', '-q'], { cwd: perfs, stdio: 'pipe' });
    execFileSync(hostGit, ['config', 'core.autocrlf', 'false'], { cwd: perfs, stdio: 'pipe' });
    execFileSync(hostGit, ['config', 'core.filemode', 'false'], { cwd: perfs, stdio: 'pipe' });
    execFileSync(hostGit, ['add', '.'], { cwd: perfs, stdio: 'pipe' });
    execFileSync(hostGit, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-q', '-m', 'init'],
      { cwd: perfs, stdio: 'pipe' });

    const guestPerf = drvfs.toGuest(perfs);
    const perfHandle = await host.open({
      key: 'perf', namespaceId: 'ns-it', type: 'fake',
      site: { home: '/home/self', env: {}, mounts: [{ host: perfs, guest: guestPerf, mode: 'rw' }] },
    });
    handles.push(perfHandle);
    const client = await withSandboxIO(connectSandbox, { acquire: async () => ({ release() {} }) })(perfHandle.link, services().value,
      { machine: 'local', type: 'fake', accountId: 'perf' }, installSpec);
    try {
      const gitArgs = ['status', '--porcelain=v1'];
      const rgArgs = ['-l', '--no-config', '--hidden', '-g', '!.git', '-g', '!node_modules',
        '--path-separator', '/', 'needle', '.'];
      const hostGitStatus = async () => (await execFileAsync(hostGit, gitArgs, {
        cwd: perfs, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, maxBuffer: 64 * 1024 * 1024,
      })).stdout;
      const hostRgSearch = async () => (await execFileAsync(hostRg, rgArgs, {
        cwd: perfs, maxBuffer: 64 * 1024 * 1024,
      })).stdout;
      const vmGitStatus = async () => {
        const result = await runGuest(client.spawn!, '/usr/bin/git', gitArgs, {
          cwd: guestPerf, env: { GIT_OPTIONAL_LOCKS: '0' },
        });
        if (result.code !== 0) throw new Error('VM git 失败: ' + result.stderr);
        return result.stdout;
      };
      const vmRgSearch = async () => {
        const result = await runGuest(client.spawn!, '/usr/bin/rg', rgArgs, { cwd: guestPerf });
        if (result.code !== 0) throw new Error('VM rg 失败: ' + result.stderr);
        return result.stdout;
      };
      const lines = (text: string) => text.split(/\r?\n/).filter(Boolean).map(line => line.replace(/^\.\//, '')).sort();
      const hostGit0 = await hostGitStatus();
      const vmGit0 = await vmGitStatus();
      const hostRg0 = await hostRgSearch();
      const vmRg0 = await vmRgSearch();
      if (hostGit0.trim() || vmGit0.trim())
        throw new Error('性能仓库不是干净状态: ' + JSON.stringify({ hostGit0, vmGit0 }));
      if (lines(hostRg0).length !== lines(vmRg0).length || lines(hostRg0).join('\n') !== lines(vmRg0).join('\n'))
        throw new Error('宿主与 VM rg 命中不一致: ' + JSON.stringify({ hostRg0, vmRg0 }));

      const samples = 7;
      async function bench(fn: () => Promise<unknown>) {
        await fn();
        const times: number[] = [];
        for (let i = 0; i < samples; i++) {
          const start = performance.now();
          await fn();
          times.push(performance.now() - start);
        }
        times.sort((a, b) => a - b);
        const p50 = times[Math.floor(samples / 2)];
        const p95 = times[Math.ceil(0.95 * samples) - 1];
        return { p50: +p50.toFixed(2), p95: +p95.toFixed(2), samples: times.map(t => +t.toFixed(2)) };
      }
      const hostGitTimes = await bench(hostGitStatus);
      const vmGitTimes = await bench(vmGitStatus);
      const hostRgTimes = await bench(hostRgSearch);
      const vmRgTimes = await bench(vmRgSearch);
      const hostGitVersion = execFileSync(hostGit, ['--version'], { encoding: 'utf8' }).trim();
      const hostRgVersion = execFileSync(hostRg, ['--version'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
      const vmGitVersion = (await runGuest(client.spawn!, '/usr/bin/git', ['--version'])).stdout.trim();
      const vmRgVersion = (await runGuest(client.spawn!, '/usr/bin/rg', ['--version'])).stdout.split(/\r?\n/)[0].trim();
      const report = {
        files: dirs * filesPerDir,
        matches: lines(vmRg0).length,
        samples,
        mount: 'drvfs 默认参数，src 由 sandbox.py source() 挂载动态 uid/gid（1001..1253）',
        hostGitVersion, vmGitVersion, hostRgVersion, vmRgVersion,
        gitStatus: {
          host: hostGitTimes, vm: vmGitTimes,
          p50Ratio: +(vmGitTimes.p50 / hostGitTimes.p50).toFixed(2),
          p95Ratio: +(vmGitTimes.p95 / hostGitTimes.p95).toFixed(2),
        },
        rg: {
          host: hostRgTimes, vm: vmRgTimes,
          p50Ratio: +(vmRgTimes.p50 / hostRgTimes.p50).toFixed(2),
          p95Ratio: +(vmRgTimes.p95 / hostRgTimes.p95).toFixed(2),
        },
      };
      console.log('PERF_RESULT ' + JSON.stringify(report));
      await client.driver.dispose();
      await perfHandle.close();
      const index = handles.indexOf(perfHandle);
      if (index >= 0) handles.splice(index, 1);
    } finally {
      await perfHandle.close().catch(() => {});
    }
  }, 300_000);
});

function writeHostGitRepo(dir: string) {
  const git = process.env.COSYEE_HOST_GIT ?? 'git';
  execFileSync(git, ['init', '-q'], { cwd: dir, stdio: 'pipe' });
  execFileSync(git, ['add', 'hello.txt', 'other.txt'], { cwd: dir, stdio: 'pipe' });
  execFileSync(git, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-q', '-m', 'init'],
    { cwd: dir, stdio: 'pipe' });
}

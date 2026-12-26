// 实机验证产品 installCli 的真实 npm 安装与安装后在沙箱中的版本/初始化握手。默认跳过。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { AccountRef } from '@cosyee/shared';
import type { GuestInstall, HostServices, VmHost } from '../engine/contract.ts';
import { connectSandbox } from '../engine/runtime/sandbox.ts';
import { createLink, webSocketOverDuplex } from '../engine/transport/index.ts';
import { bundleHost } from '../../../engine-host/bundle.ts';
import { withSandboxIO } from './client.ts';
import { installCli } from './install.ts';
import { createSandboxHost } from './sandbox.ts';
import { createVmHost } from './vm.ts';
import { cleanupTestVm, copyCachedAssets, wslTestTarget } from './wslTestSupport.ts';

const target = wslTestTarget();

const CODEX: GuestInstall = { kind: 'npm', package: '@openai/codex', bin: 'codex', version: '0.179.0' };
const PI: GuestInstall = { kind: 'npm', package: '@earendil-works/pi-coding-agent', bin: 'pi', version: '1.11.0' };

const DRIVER_SOURCE = String.raw`
async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
}
async function run(ctx, command, args, options = {}) {
  const proc = ctx.spawn(command, args, options);
  proc.child.stdin.on('error', () => {});
  proc.child.stdin.end(options.input ?? '');
  const [stdout, stderr, exit] = await Promise.all([
    collect(proc.child.stdout), collect(proc.child.stderr), proc.exited,
  ]);
  return { code: exit.code, signal: exit.signal, stdout, stderr };
}
function lineQueue(stream) {
  let buf = '';
  const lines = [];
  const waiting = new Set();
  stream.on('data', chunk => {
    buf += chunk.toString();
    for (;;) {
      const i = buf.indexOf('\n');
      if (i < 0) break;
      lines.push(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
    for (const fn of [...waiting]) fn();
  });
  return function next(match, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      let timer;
      const cleanup = () => { clearTimeout(timer); waiting.delete(check); };
      const check = () => {
        const i = lines.findIndex(match);
        if (i < 0) return false;
        cleanup();
        resolve(lines.splice(i, 1)[0]);
        return true;
      };
      timer = setTimeout(() => { cleanup(); reject(new Error('等待握手响应超时')); }, timeoutMs);
      if (check()) return;
      waiting.add(check);
    });
  };
}
async function stopProc(proc) {
  try {
    if (typeof proc.stop === 'function') await proc.stop({ graceMs: 500 });
    else proc.child.kill();
  } catch { /* ignore */ }
  await proc.exited.catch(() => {});
}
async function handshake(ctx, command, args, env, request) {
  const proc = ctx.spawn(command, args, { cwd: '/home/self', env });
  proc.child.stdin.on('error', () => {});
  const next = lineQueue(proc.child.stdout);
  let stderr = '';
  proc.child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  try {
    proc.child.stdin.write(JSON.stringify(request) + '\n');
    const reply = next(line => { try { return JSON.parse(line).id === request.id; } catch { return false; } });
    reply.catch(() => {});
    const line = await Promise.race([
      reply, proc.exited.then(exit => { throw new Error('进程提前退出 code=' + exit.code); }),
    ]);
    const response = JSON.parse(line);
    return { ok: !response.error && (!!response.result || response.success === true), response };
  } catch (error) {
    return { ok: false, error: String(error), stderr };
  } finally {
    await stopProc(proc);
  }
}
export async function createDriver(ctx) {
  return {
    async probe() {
      const version = await run(ctx, ctx.cli.command, ['--version'], { cwd: '/home/self' });
      await run(ctx, '/bin/sh', ['-c', 'mkdir -p /home/self/.codex /home/self/.pi'], { cwd: '/home/self' });
      let handshakeResult;
      if (ctx.cli.command === '/cli/bin/codex') {
        handshakeResult = await handshake(ctx, ctx.cli.command,
          ['-c', 'cli_auth_credentials_store="file"', 'app-server', '--listen', 'stdio://'],
          { CODEX_HOME: '/home/self/.codex' },
          { id: 1, method: 'initialize', params: { clientInfo: { name: 'verify', version: '1' },
            capabilities: { experimentalApi: false, requestAttestation: false } } });
      } else {
        handshakeResult = await handshake(ctx, ctx.cli.command,
          ['--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates',
            '--no-themes', '--no-mcp', '--no-approve', '--no-context-files'],
          { PI_CODING_AGENT_DIR: '/home/self/.pi', PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0' },
          { type: 'get_state', id: '1' });
      }
      return {
        available: version.code === 0,
        cliVersion: version.stdout.trim(),
        reason: JSON.stringify({ version, handshake: handshakeResult }),
      };
    },
    async models() { return []; },
    async inventory() { return { tools: [], mcp: [] }; },
    async release() {},
    async dispose() {},
    async start() { throw new Error('unused'); },
    async prompt() { throw new Error('unused'); },
    async steer() { throw new Error('unused'); },
    async interrupt() {},
    async configure() { return {}; },
    async reply() { return { accepted: false }; },
    async close() {},
  };
}
`;

it.runIf(target !== null)('真实 npm 安装 Codex/Pi 并在沙箱内验证版本与初始化握手', async () => {
  const { name, disk } = target!;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-npm-install-'));
  const vm = createVmHost({ name, disk });
  let externalFailure = '';
  const recordingVm: VmHost = {
    ...vm,
    async exec(cmd, o) {
      const result = await vm.exec(cmd, o);
      if (result.code !== 0) {
        externalFailure = `cmd=${cmd.slice(0, 5).join(' ')}\nstdout=${result.stdout}\nstderr=${result.stderr}`;
      }
      return result;
    },
  };
  const ns = 'verify-' + Date.now().toString(36);
  try {
    copyCachedAssets(disk);
    await vm.ensure();
    for (const spec of [CODEX, PI]) {
      const start = Date.now();
      try {
        const result = await installCli(recordingVm, spec, '/proc/1/ns/net');
        const ms = Date.now() - start;
        console.info('npm-install', JSON.stringify({ package: spec.package + '@' + spec.version, ms, result }));
        expect(ms).toBeLessThan(300_000);
        const probe = await vm.exec(['test', '-x', result.root + '/bin/' + spec.bin]);
        expect(probe.code).toBe(0);
      } catch (error) {
        throw new Error(`真实 npm 安装失败 ${spec.package}@${spec.version}: ${error instanceof Error ? error.message : String(error)}\n${externalFailure}`);
      }
    }

    const nsAdd = await vm.exec(['ip', 'netns', 'add', ns]);
    expect(nsAdd.code, nsAdd.stderr).toBe(0);
    const lo = await vm.exec(['ip', 'netns', 'exec', ns, 'ip', 'link', 'set', 'lo', 'up']);
    expect(lo.code, lo.stderr).toBe(0);

    const driverFile = path.join(work, 'driver.ts');
    fs.writeFileSync(driverFile, DRIVER_SOURCE);
    const bundle = path.join(work, 'bundle');
    const transport = fileURLToPath(new URL('../engine/transport/index.ts', import.meta.url));
    await bundleHost(bundle, transport, { codex: driverFile, pi: driverFile });
    const sandboxHost = createSandboxHost({
      vm,
      vmUse: { async acquire(_u, o) { if (o.start) await vm.ensure({ signal: o.signal }); return { release() {} }; } },
      network: {
        async ensure() { return { netns: '/run/netns/' + ns }; },
        state() { return 'ok'; },
        onState() { return () => {}; },
      },
      machine: 'local',
      bundle,
      connect: nextBridge => createLink({
        reconnectDelayMs: 100, handshakeTimeoutMs: 15_000,
        connect: async signal => webSocketOverDuplex(await nextBridge(signal), signal),
      }),
      guestInstall: async type => {
        if (type === 'codex') return CODEX;
        if (type === 'pi') return PI;
        throw new Error('unexpected type');
      },
      report: () => {},
    });
    const services: HostServices = {
      async callTool() { return { content: [{ type: 'text', text: '' }] }; },
      async api() { return { url: 'http://127.0.0.1:1', token: '' }; },
      async call() { return null; },
    };
    for (const spec of [CODEX, PI]) {
      const type = spec.bin as 'codex' | 'pi';
      const ref: AccountRef = { machine: 'local', type, accountId: 'verify' };
      const handle = await sandboxHost.open({
        key: 'verify-' + type, namespaceId: 'ns', type,
        site: { home: '/home/self', env: {}, unset: [], mounts: [] },
      });
      try {
        const client = await withSandboxIO(connectSandbox, { acquire: async () => ({ release() {} }) })(handle.link, services, ref, spec);
        try {
          const probe = await client.driver.probe();
          const data = JSON.parse(probe.reason ?? '{}');
          console.info('cli-verify', JSON.stringify({ type, available: probe.available, version: data.version, handshake: data.handshake }));
          expect(probe.available).toBe(true);
          expect(data.version.code).toBe(0);
          expect(String(data.version.stdout).trim().length).toBeGreaterThan(0);
          expect(data.handshake, JSON.stringify(data.handshake)).toMatchObject({ ok: true });
        } finally {
          await client.driver.dispose();
        }
      } finally {
        await handle.close().catch(() => {});
      }
    }
  } finally {
    try { await vm.exec(['ip', 'netns', 'del', ns]); } catch { /* ignore */ }
    try { await vm.stop(); } catch { /* ignore */ }
    cleanupTestVm(target!);
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 1800_000);

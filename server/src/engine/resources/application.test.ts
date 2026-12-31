import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAIN_ENGINES, isMainEngineId, supportsVm } from '@cosyee/shared';
import { fault, type DriverContext, type DriverEvent, type DriverSession, type DriverStart, type EngineAdapter, type ResourceRequest } from '../contract.js';
import { installFixtureProfile, testDriverStart, testSessionSpec, testResourceRequest, type LegacyResourceRequestInput } from '../testing/specFixture.js';
import { agyAgentForSpec } from '../adapters/agy/agents.js';
import { codeBuddyArgs } from '../adapters/codebuddy/protocol.js';
import { CodexPool } from '../adapters/codex/pool.js';
import { DSH_DISABLED_PLUGINS, patchArgs as dshPatchArgs } from '../adapters/dsh/profile.js';
import { kiroMeta } from '../adapters/kirocli/protocol.js';
import {
  EDIT_BRIDGE_PROBE_SPEC,
  createFakeAgyDriver,
  createFakeCodexDriver,
} from '../adapters/policyMatrix.fixture.js';
import { appResources } from '../host/appResources.js';
import { createAppTools } from '../host/appTools.js';
import { GenericDelegateBackend } from '../host/delegateBackend.js';
import { syntheticVm } from '../../vm/testkit.js';
import { accountKey } from '../runtime/common.js';
import { configure } from '../runtime/operations.js';
import type { Session as RuntimeSession } from '../runtime/session.js';
import { createHostTestRegistry, createTestResources } from '../runtime/testing.js';
import { setDelegateTuning } from '../../delegate/tuning.js';
import { createResourceResolver } from './application.js';
import { configuredMode } from './applicationSkills.js';

installFixtureProfile('unknown');
const engines = Object.keys(MAIN_ENGINES).filter(isMainEngineId);
const vmEngines = engines.filter(supportsVm);

let root: string, accountDir: string, pluginDir: string, cwd: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'cosyee-app-resources-'));
  [accountDir, pluginDir, cwd] = ['account', 'plugin', 'project'].map(n => path.join(root, n));
  for (const dir of [accountDir, pluginDir, cwd]) await mkdir(dir);
  const skill = path.join(pluginDir, 'skills', 'mine');
  await mkdir(skill, { recursive: true });
  await writeFile(path.join(skill, 'SKILL.md'), 'content');
  const local = { local: { command: 'C:\\tools\\mcp.exe', args: [] } };
  await writeFile(path.join(accountDir, '.claude.json'), JSON.stringify({ mcpServers: local,
    projects: { [cwd.replaceAll('\\', '/')]: { enabledMcpjsonServers: ['shared'] } } }));
  await writeFile(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { shared: { command: 'node' } } }));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

const paths = { toGuest: (host: string) => '/shared/' + path.relative(root, host).replaceAll('\\', '/'), toHost: () => null };
const resolver = () => createResourceResolver(() => ({ configDir: accountDir, pluginDir, definitions: [], prompt: () => '',
  policy: { skills: { 'cosyee:mine': 'on' } } }));
const request = (o: Partial<LegacyResourceRequestInput> = {}): ResourceRequest =>
  (testResourceRequest({ type: 'claude', accountId: 'a', cwd, kind: 'chat', unattended: false, ephemeral: false, paths, ...o }));

it('启动提示词和驱动共用登记表，重复解析不把绑定版本混入内容摘要', async () => {
  let observed: unknown;
  const service = createResourceResolver(() => ({ configDir: accountDir, pluginDir, policy: {},
    definitions: [{ name: 'AgentStart', category: 'agent', description: '启动', inputSchema: {} }],
    prompt(binding) { observed = binding; return binding?.entries.find(e => e.logical === 'AgentStart' && e.available)?.actual ?? ''; },
  }));
  const resolve = (agentVersion: string) => service.resolve({ ...request({ paths: undefined }), agentVersion });
  const first = await resolve('first');
  expect(first.systemPrompt).toBe('mcp__cosyee__AgentStart');
  expect(first.resources.agentBinding).toBe(observed);
  expect(first.resources.agentBinding?.version).toBe('first');
  const next = await resolve('next');
  expect(next.resources.agentBinding?.version).toBe('next');
  expect(next.resources.revision).toBe(first.resources.revision);
});

describe('虚拟机里的主会话资源', () => {
  it('只读会话按客体路径只读挂载工作目录', async () => {
    const readOnly = createResourceResolver(() => ({ configDir: accountDir, pluginDir, definitions: [], prompt: () => '', policy: { readOnly: true } }));
    const { mounts } = await readOnly.resolve(request());
    expect(mounts.filter(m => m.host === cwd)).toEqual([{ host: cwd, guest: paths.toGuest(cwd), mode: 'ro' }]);
  });

  it('Claude 能用内置 Skill，不带入本机账号和项目授权的 MCP', async () => {
    const { resources, mounts } = await resolver().resolve(request());
    const dir = path.join(pluginDir, 'skills', 'mine');
    expect(resources.skills).toEqual([expect.objectContaining({ id: 'cosyee:mine', dir: paths.toGuest(dir) })]);
    expect(mounts).toEqual([{ host: dir, guest: paths.toGuest(dir), mode: 'ro' }]);
    expect(resources.mcp).toEqual([]);
  });

  it.each(vmEngines)('%s 仅交付客体可用的 MCP，拒绝项在清单说明原因', async type => {
    const dir = path.join(pluginDir, 'skills', 'mine');
    const script = path.join(dir, 'tool.js');
    const local = ['localhost.', '127.25.3.4', '0.0.0.0', '[::]', '[::1]', '[::ffff:127.0.0.1]'];
    const stdio = (name: string, command = 'node') => ({ name, command, transport: 'stdio' as const });
    const other = path.join(root, 'project-other', 'bad');
    const remote = { name: 'remote', transport: 'sse' as const, url: 'https://example.invalid/mcp' };
    const restricted = [
      { ...remote, name: 'header', headers: { Authorization: 'Bearer synthetic-only' } },
      { ...remote, name: 'user', url: 'https://synthetic-only@example.invalid/' },
      { ...remote, name: 'query', url: remote.url + '?api%5Fkey=synthetic-only' },
      { ...stdio('env'), env: { CLIENT_SECRET: 'synthetic-only' } },
      { ...remote, name: 'custom', headers: { 'X-Workspace': 'synthetic-only' } },
      { ...stdio('tokenArg'), args: ['--token=synthetic-only'] },
      { ...stdio('passwordArg'), args: ['--password', 'synthetic-only'] },
      { ...stdio('urlArg'), args: ['--endpoint=https://user:synthetic-only@example.invalid/mcp'] },
    ];
    const add = [remote, ...restricted, ...local.map(host => ({ name: host, transport: 'http' as const, url: `http://${host}/mcp` })),
      ...['exe', 'CMD', 'bat', 'ps1'].map(ext => stdio(ext, 'run.' + ext)), stdio('unc', '\\\\server\\share\\run'),
      stdio('outside', other), { ...stdio('badArg'), args: [other] }, { ...stdio('badEnv'), env: { FILE: other } },
      stdio('python', 'python'), stdio('npx', 'npx'),
      { ...stdio('tool', path.join(cwd, 'run')), args: [script, '--file=' + other], env: { FILE: script } }];
    const service = createResourceResolver(() => ({ configDir: accountDir, pluginDir, definitions: [], prompt: () => '',
      policy: { skills: { 'cosyee:mine': 'on' }, mcp: { add } } }));
    const r = request({ type });
    const { resources } = await service.resolve(r);
    expect(resources.mcp).toEqual([remote, stdio('python', 'python'), stdio('npx', 'npx'), {
      ...stdio('tool', paths.toGuest(path.join(cwd, 'run'))),
      args: [paths.toGuest(script), '--file=' + other], env: { FILE: paths.toGuest(script) },
    }]);
    const list = await service.mcp!(r);
    expect(list.filter(s => s.state === 'failed')).toHaveLength(add.length - 4);
    for (const { name } of restricted) expect(list.find(s => s.name === name)?.error).toMatch(/认证凭据/);
    expect(JSON.stringify(list)).not.toContain('synthetic-only');
    for (const host of local) expect(list.find(s => s.name === host)?.error).toBe('该 MCP 只在本机可用，虚拟机会话连不上');
    for (const s of list.filter(s => s.state === 'failed')) expect(s.error).toMatch(/虚拟机/);

    const f = await syntheticVm(type, { paths, resources: service });
    try {
      const session = await (await f.registry.get(type)).open({ cwd });
      await session.send({ messageId: 'mixed', content: [{ type: 'file', path: script }, { type: 'image', path: path.join(cwd, 'x.png') }] });
      expect(f.starts[0]?.resources.mcp).toEqual(resources.mcp);
      expect(f.starts[0]?.resources.skills[0]?.dir).toBe(paths.toGuest(dir));
      expect(f.mounts).toContainEqual({ host: dir, guest: paths.toGuest(dir), mode: 'ro' });
      expect(f.cli.lastRequest()?.messages[0]?.content).toEqual([{ type: 'file', path: paths.toGuest(script) },
        { type: 'image', path: paths.toGuest(path.join(cwd, 'x.png')) }]);
      expect(f.hostIO).toEqual([]);
    } finally { await f.dispose(); }
  });

  it('本机会话仍读账号自己的目录', async () => {
    const { resources } = await resolver().resolve(request({ paths: undefined }));
    expect(resources.mcp.map(m => m.name)).toContain('local');
  });

  it('临时会话不扫描技能，也不带入账号和项目的外部 MCP', async () => {
    const { resources } = await resolver().resolve(request({ paths: undefined, ephemeral: true }));
    expect(resources.skills).toEqual([]);
    expect(resources.mcp).toEqual([]);
    const mode = (ephemeral: boolean) => configuredMode('mine', { overrides: { mine: 'on' }, seen: [] }, undefined, request({ ephemeral }));
    expect(mode(false)).toBe('on');
    expect(mode(true)).toBe('off');
  });

  it.each(vmEngines)('%s 主会话同样能用内置 Skill，不带入本机 MCP', async type => {
    const { resources, mounts } = await resolver().resolve(request({ type }));
    expect(resources.skills).toEqual([expect.objectContaining({ id: 'cosyee:mine' })]);
    expect(mounts).toHaveLength(1);
    expect(resources.mcp).toEqual([]);
  });

  it.each([...engines.filter(type => !supportsVm(type)), 'unknown'])('不能在虚拟机里运行的 %s 主会话仍拒绝', async type => {
    await expect(resolver().resolve(request({ type }))).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it.each(vmEngines)(
    '虚拟机会话 %s 的资源里不出现宿主路径的外部 MCP，且应用资源入口拒绝 mcp.add',
    async type => {
      const hostMcp = { name: 'host-tool', transport: 'stdio' as const, command: 'C:\\tools\\mcp.exe', args: [] };
      const ctx = {
        engine: type,
        accountId: 'a',
        init: {
          sessionId: 's',
          cwd,
          config: { permissionMode: 'default' },
          account: { dir: accountDir },
          pluginDir: () => pluginDir,
        },
      } as unknown as Parameters<typeof appResources>[0];
      const appResolver = createResourceResolver(r => appResources(ctx, r));

      const { resources } = await appResolver.resolve(request({ type }));
      expect(resources.mcp).toEqual([]);
      expect(JSON.stringify(resources.mcp)).not.toContain('C:\\tools\\mcp.exe');

      await expect(
        appResolver.resolve(request({ type, policy: { mcp: { add: [hostMcp] } } })),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    },
  );
});

describe('生产解析器传递 delegateTuning 与五家真实驱动生效', () => {
  const appTools = () => createAppTools({});

  it('仅非纯文本 delegate 携带非空 tuning（拷贝且计入 revision），chat/oneshot/automation/ephemeral 不携带', async () => {
    const tools = appTools();
    const deny = ['extra_deny'];
    const allow = ['goals'];

    const base = await tools.resources.resolve(request({
      type: 'codex', kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
    }));
    const tuned = await tools.resources.resolve(request({
      type: 'codex', kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
      policy: { tuning: { deny, allow } },
    }));
    expect(base.resources.tuning).toBeUndefined();
    expect(tuned.resources.tuning).toEqual({ deny: ['extra_deny'], allow: ['goals'] });
    expect(tuned.resources.revision).not.toBe(base.resources.revision);
    // 拷贝，不与入参共享引用
    deny.push('mutated');
    allow.push('mutated');
    expect(tuned.resources.tuning).toEqual({ deny: ['extra_deny'], allow: ['goals'] });

    // 空数组不带入
    const emptyArr = await tools.resources.resolve(request({
      type: 'codex', kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
      policy: { tuning: { deny: [], allow: [] } },
    }));
    expect(emptyArr.resources.tuning).toBeUndefined();
    expect(emptyArr.resources.revision).toBe(base.resources.revision);

    // 仅一侧非空时省略空侧
    const onlyAllow = await tools.resources.resolve(request({
      type: 'codex', kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
      policy: { tuning: { deny: [], allow: ['goals'] } },
    }));
    expect(onlyAllow.resources.tuning).toEqual({ allow: ['goals'] });

    // delegate ephemeral 不带 tuning
    const eph = await tools.resources.resolve(request({
      type: 'codex', kind: 'delegate', unattended: true, ephemeral: true, paths: undefined,
      policy: { tuning: { deny: ['web_search'], allow: ['goals'] } },
    }));
    expect(eph.resources.tuning).toBeUndefined();

    // oneshot / automation 不带 tuning
    const oneshot = await tools.resources.resolve(request({
      type: 'codex', kind: 'oneshot', unattended: true, ephemeral: true, paths: undefined,
      policy: { tuning: { deny: ['web_search'], allow: ['goals'] } },
    }));
    expect(oneshot.resources.tuning).toBeUndefined();
    const auto = await tools.resources.resolve(request({
      type: 'codex', kind: 'automation', unattended: true, ephemeral: false, paths: undefined,
      policy: { tuning: { deny: ['web_search'], allow: ['goals'] } },
    }));
    expect(auto.resources.tuning).toBeUndefined();

    // chat 不带 tuning
    const chatRes = await createResourceResolver(() => ({
      configDir: accountDir, pluginDir, definitions: [], prompt: () => '',
      policy: { tuning: { deny: ['web_search'], allow: ['goals'] } },
    })).resolve(request({ type: 'codex', kind: 'chat', unattended: false, ephemeral: false, paths: undefined }));
    expect(chatRes.resources.tuning).toBeUndefined();
  });

  it('五家委派后端经生产解析器后真实启动参数/配置/清单发生变化，锁定项不可改动', async () => {
    const tools = appTools();

    // 1. Codex：解析结果喂给 CodexPool.open，检查真实 spawn 参数
    const captureCodexArgs = async (tuning?: { deny?: string[]; allow?: string[] }) => {
      const { resources } = await tools.resources.resolve(request({
        type: 'codex', kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
        policy: tuning ? { tuning } : undefined,
      }));
      let capturedArgs: string[] = [];
      let resolveExit!: () => void;
      const exited = new Promise<{ code: number | null; signal: string | null }>(r => {
        resolveExit = () => r({ code: 0, signal: null });
      });
      const fakeCtx = {
        spawn(_cmd: string, args: string[]) {
          capturedArgs = [...args];
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          let buf = '';
          stdin.on('data', chunk => {
            buf += chunk.toString('utf8');
            for (const line of buf.split('\n')) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as { id?: number; method?: string };
              if (msg.method === 'initialize') {
                stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'codex/0.179.0' } }) + '\n');
              }
            }
            buf = '';
          });
          const child = Object.assign(new EventEmitter(), {
            pid: 1, stdin, stdout, stderr,
            kill() { resolveExit(); return true; },
          });
          return {
            child,
            exited,
            stop: async () => { resolveExit(); },
          };
        },
        host: { call: async () => null },
      } as unknown as DriverContext;
      const pool = new CodexPool(fakeCtx, { command: 'codex', args: [], version: '0.179.0' });
      const rpc = await pool.open(
        { accountId: 'a', home: accountDir, env: {} }, cwd, false, [], undefined, undefined, false, undefined,
        undefined, 'delegate', undefined, resources.tuning,
      );
      await rpc.stop();
      return capturedArgs;
    };
    const codexBase = await captureCodexArgs();
    const codexTuned = await captureCodexArgs({ allow: ['goals', 'multi_agent'], deny: ['custom_flag'] });
    expect(codexBase).toContain('features.goals=false');
    expect(codexTuned).not.toContain('features.goals=false');
    expect(codexTuned).toContain('features.custom_flag=false');
    expect(codexTuned).toContain('features.multi_agent=false');

    // 2. Agy：解析结果喂给 agyAgentForSpec，schedule 放行、锁定工具 run_command/search_web 不能被 deny 移除
    const agyBaseRes = await tools.resources.resolve(request({
      type: 'agy', kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
    }));
    const agyTunedRes = await tools.resources.resolve(request({
      type: 'agy', kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
      policy: { tuning: { allow: ['schedule'], deny: ['run_command', 'search_web'] } },
    }));
    const agyBase = agyAgentForSpec({ spec: testSessionSpec('agy', 'delegate', { unattended: true, ephemeral: false }), resources: agyBaseRes.resources });
    const agyTuned = agyAgentForSpec({ spec: testSessionSpec('agy', 'delegate', { unattended: true, ephemeral: false, tuning: agyTunedRes.resources.tuning }), resources: agyTunedRes.resources });
    expect(agyBase.tools).not.toContain('schedule');
    expect(agyTuned.tools).toContain('schedule');
    expect(agyTuned.tools).toContain('run_command');
    expect(agyTuned.tools).toContain('search_web');

    // 3. CodeBuddy：解析结果喂给 codeBuddyArgs，检查真实 settings.json
    const cbBaseDir = path.join(root, 'cb-base');
    const cbTunedDir = path.join(root, 'cb-tuned');
    await mkdir(cbBaseDir);
    await mkdir(cbTunedDir);
    const cbBaseRes = await tools.resources.resolve(request({
      type: 'codebuddy', kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
    }));
    const cbTunedRes = await tools.resources.resolve(request({
      type: 'codebuddy', kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
      policy: { tuning: { allow: ['CronCreate', 'Skill'], deny: ['CustomDeny'] } },
    }));
    await codeBuddyArgs(cbBaseDir, cbBaseRes.resources.tools, '', undefined, cbBaseRes.resources.tuning);
    await codeBuddyArgs(cbTunedDir, cbTunedRes.resources.tools, '', undefined, cbTunedRes.resources.tuning);
    const cbBaseDeny = (JSON.parse(await readFile(path.join(cbBaseDir, 'settings.json'), 'utf8')) as { permissions: { deny: string[] } }).permissions.deny;
    const cbTunedDeny = (JSON.parse(await readFile(path.join(cbTunedDir, 'settings.json'), 'utf8')) as { permissions: { deny: string[] } }).permissions.deny;
    expect(cbBaseDeny).toContain('CronCreate');
    expect(cbTunedDeny).not.toContain('CronCreate');
    expect(cbTunedDeny).toContain('CustomDeny');
    expect(cbTunedDeny).toContain('Skill');

    // 4. DSH：解析结果喂给 dshPatchArgs，检查真实 cosyee.patch.yml
    const dshBaseDir = path.join(root, 'dsh-base');
    const dshTunedDir = path.join(root, 'dsh-tuned');
    await mkdir(dshBaseDir);
    await mkdir(dshTunedDir);
    const dshBaseRes = await tools.resources.resolve(request({
      type: 'dsh', kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
    }));
    const dshTunedRes = await tools.resources.resolve(request({
      type: 'dsh', kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
      policy: { tuning: { allow: ['tool-todo', DSH_DISABLED_PLUGINS[0]!], deny: ['tool-extra'] } },
    }));
    await dshPatchArgs(accountDir, dshBaseDir, dshBaseRes.resources.tools, '', undefined, undefined, dshBaseRes.resources.tuning);
    await dshPatchArgs(accountDir, dshTunedDir, dshTunedRes.resources.tools, '', undefined, undefined, dshTunedRes.resources.tuning);
    const dshBasePatch = (JSON.parse(await readFile(path.join(dshBaseDir, 'cosyee.patch.yml'), 'utf8')) as Array<{ id?: string; disabled?: boolean }>)
      .filter(p => p.disabled).map(p => p.id);
    const dshTunedPatch = (JSON.parse(await readFile(path.join(dshTunedDir, 'cosyee.patch.yml'), 'utf8')) as Array<{ id?: string; disabled?: boolean }>)
      .filter(p => p.disabled).map(p => p.id);
    expect(dshBasePatch).toContain('tool-todo');
    expect(dshTunedPatch).not.toContain('tool-todo');
    expect(dshTunedPatch).toContain('tool-extra');
    expect(dshTunedPatch).toContain(DSH_DISABLED_PLUGINS[0]!);

    // 5. Kiro CLI：解析结果喂给 kiroMeta，检查真实 customAgents[0].excludedTools
    const kiroBaseRes = await tools.resources.resolve(request({
      type: 'kirocli', kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
    }));
    const kiroTunedRes = await tools.resources.resolve(request({
      type: 'kirocli', kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
      policy: { tuning: { allow: ['update_session_information', 'invoke_sub_agent'], deny: ['web_fetch'] } },
    }));
    const kiroBaseMeta = await kiroMeta(testDriverStart('kirocli', {
      sessionId: 's1', kind: 'delegate', cwd, systemPrompt: '', unattended: true, ephemeral: false,
      account: { accountId: 'a', home: accountDir, env: {} }, resources: kiroBaseRes.resources,
    }));
    const kiroTunedMeta = await kiroMeta(testDriverStart('kirocli', {
      sessionId: 's2', kind: 'delegate', cwd, systemPrompt: '', unattended: true, ephemeral: false,
      account: { accountId: 'a', home: accountDir, env: {} }, resources: kiroTunedRes.resources,
    }));
    expect(kiroBaseMeta.kiro.customAgents[0]!.excludedTools).toContain('update_session_information');
    expect(kiroTunedMeta.kiro.customAgents[0]!.excludedTools).not.toContain('update_session_information');
    expect(kiroTunedMeta.kiro.customAgents[0]!.excludedTools).toContain('web_fetch');
    expect(kiroTunedMeta.kiro.customAgents[0]!.excludedTools).toContain('invoke_sub_agent');
  });

  it('续接委派更新或清空 tuning 时经真实后端、configure 与解析器生效，五家可调引擎全覆盖；内容未变不重启，写入失败不留半截', async () => {
    const tools = appTools();
    const cases: readonly {
      type: 'codex' | 'agy' | 'codebuddy' | 'dsh' | 'kirocli';
      allow1: string;
      allow2: string;
      deny1: string;
    }[] = [
      { type: 'agy', allow1: 'schedule', allow2: 'update_steps', deny1: 'custom_deny' },
      { type: 'codex', allow1: 'goals', allow2: 'apps', deny1: 'custom_feat' },
      { type: 'codebuddy', allow1: 'TaskCreate', allow2: 'CronCreate', deny1: 'WebFetch' },
      { type: 'dsh', allow1: 'tool-todo', allow2: 'otel', deny1: 'tool-web' },
      { type: 'kirocli', allow1: 'update_session_information', allow2: 'update_session_information', deny1: 'fs_write' },
    ];
    type ResourcesForBackend = { resourcesFor(o: Record<string, unknown>, reuse?: boolean): unknown };
    const makeStub = (type: (typeof cases)[number]['type'], liveRunning: boolean) => {
      const record: Record<string, unknown> = {
        account: { type, machine: 'local', accountId: 'a' },
        kind: 'delegate',
        unattended: true,
        ephemeral: false,
        cwd,
        revision: 1,
      };
      const saved = structuredClone(record);
      let stops = 0;
      let starts = 0;
      let liveConfigures = 0;
      let failSave = false;
      let failStart = false;
      const stub = {
        registry: {
          resources: tools.resources,
          placement: { mount: async () => {} },
        },
        record,
        paths: undefined,
        busy: false,
        restart: false,
        tools: new Set<string>(),
        live: liveRunning ? {
          configure: async () => { liveConfigures++; return { tools: { effective: 'next-start' as const, enforced: true } }; },
        } : undefined,
        engine: {
          request: (rec: Record<string, unknown>) => testResourceRequest({
            type,
            accountId: 'a',
            cwd,
            kind: 'delegate' as const,
            unattended: true,
            ephemeral: false,
            policy: rec.resources as ResourceRequest['policy'],
          }),
        },
        saveConfiguration(_r: unknown, apply: (s: Record<string, unknown>) => void) {
          if (failSave) throw new Error('disk-write-failed');
          apply(saved);
        },
        async stop() { stops++; },
        async start() {
          if (failStart) throw new Error('restart-failed');
          starts++;
          stub.restart = false;
        },
        async reload() { await stub.stop(); await stub.start(); },
        changed() {},
        stream: { publish() {} },
      };
      return {
        stub,
        record,
        saved,
        stats: () => ({ stops, starts, liveConfigures }),
        setFailSave: (v: boolean) => { failSave = v; },
        setFailStart: (v: boolean) => { failStart = v; },
      };
    };

    try {
      for (const c of cases) {
        const backend = new GenericDelegateBackend({} as never, { type: c.type } as never) as unknown as ResourcesForBackend;
        const { stub, record, saved, stats } = makeStub(c.type, true);

        // 1. 首次设为 allow1
        setDelegateTuning({ allowed: { [c.type]: [c.allow1] }, extraDenied: {} });
        const initPolicy = backend.resourcesFor({}, false) as Record<string, unknown>;
        record.resources = structuredClone(initPolicy);
        saved.resources = structuredClone(initPolicy);
        let resolved = await tools.resources.resolve(request({
          type: c.type, kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
          policy: saved.resources as ResourceRequest['policy'],
        }));
        expect(resolved.resources.tuning).toEqual({ allow: [c.allow1] });

        // 2. 续接内容未变：不触发 live.configure、不触发重启
        const samePolicy = backend.resourcesFor({}, true) as Record<string, unknown>;
        await configure(stub as never, { resources: samePolicy as never });
        expect(stats()).toEqual({ stops: 0, starts: 0, liveConfigures: 0 });
        expect((saved.resources as { tuning?: unknown }).tuning).toEqual({ allow: [c.allow1] });

        // 3. 改为 allow2（kirocli 用 allow2 + deny1 区分变化）
        if (c.type === 'kirocli') {
          setDelegateTuning({ allowed: { [c.type]: [c.allow2] }, extraDenied: { [c.type]: ['web_fetch'] } });
        } else {
          setDelegateTuning({ allowed: { [c.type]: [c.allow2] }, extraDenied: {} });
        }
        const changedPolicy = backend.resourcesFor({}, true) as Record<string, unknown>;
        const changedRes = await configure(stub as never, { resources: changedPolicy as never });
        expect(changedRes.fields.tools?.effective).toBe('next-start');
        expect(stats().stops).toBe(1);
        expect(stats().starts).toBe(1);
        resolved = await tools.resources.resolve(request({
          type: c.type, kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
          policy: saved.resources as ResourceRequest['policy'],
        }));
        expect(resolved.resources.tuning?.allow).toEqual([c.allow2]);
        if (c.type !== 'kirocli') expect(resolved.resources.tuning?.allow).not.toContain(c.allow1);

        // 4. 清空设置：续接必须带空 tuning，configure 清除 record 与 saved，解析结果不再含 tuning
        setDelegateTuning({ allowed: {}, extraDenied: {} });
        const clearedPolicy = backend.resourcesFor({}, true) as Record<string, unknown>;
        expect('tuning' in clearedPolicy).toBe(true);
        await configure(stub as never, { resources: clearedPolicy as never });
        expect((record.resources as { tuning?: unknown }).tuning).toBeUndefined();
        expect((saved.resources as { tuning?: unknown }).tuning).toBeUndefined();
        expect(stats().stops).toBe(2);
        resolved = await tools.resources.resolve(request({
          type: c.type, kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
          policy: saved.resources as ResourceRequest['policy'],
        }));
        expect(resolved.resources.tuning).toBeUndefined();

        // 5. 清空后再以空设置续接：内容未变，不重启
        const stillEmptyPolicy = backend.resourcesFor({}, true) as Record<string, unknown>;
        await configure(stub as never, { resources: stillEmptyPolicy as never });
        expect(stats().stops).toBe(2);

        // 6. 停用一项
        setDelegateTuning({ allowed: {}, extraDenied: { [c.type]: [c.deny1] } });
        const denyPolicy = backend.resourcesFor({}, true) as Record<string, unknown>;
        await configure(stub as never, { resources: denyPolicy as never });
        expect((saved.resources as { tuning?: unknown }).tuning).toEqual({ deny: [c.deny1] });
        expect(stats().stops).toBe(3);
        resolved = await tools.resources.resolve(request({
          type: c.type, kind: 'delegate', unattended: true, ephemeral: false, paths: undefined,
          policy: saved.resources as ResourceRequest['policy'],
        }));
        expect(resolved.resources.tuning).toEqual({ deny: [c.deny1] });
      }

      // 落盘失败与重启失败回滚：内存与持久化两边都不留半截
      const agyBackend = new GenericDelegateBackend({} as never, { type: 'agy' } as never) as unknown as ResourcesForBackend;
      const failEnv = makeStub('agy', true);
      setDelegateTuning({ allowed: { agy: ['schedule'] }, extraDenied: {} });
      const basePol = agyBackend.resourcesFor({}, false) as Record<string, unknown>;
      failEnv.record.resources = structuredClone(basePol);
      failEnv.saved.resources = structuredClone(basePol);

      // 落盘失败
      failEnv.setFailSave(true);
      setDelegateTuning({ allowed: { agy: ['update_steps'] }, extraDenied: {} });
      await expect(configure(failEnv.stub as never, { resources: agyBackend.resourcesFor({}, true) as never }))
        .rejects.toThrow('disk-write-failed');
      expect((failEnv.record.resources as { tuning?: unknown }).tuning).toEqual({ allow: ['schedule'] });
      expect((failEnv.saved.resources as { tuning?: unknown }).tuning).toEqual({ allow: ['schedule'] });

      // 重启失败
      failEnv.setFailSave(false);
      failEnv.setFailStart(true);
      await expect(configure(failEnv.stub as never, { resources: agyBackend.resourcesFor({}, true) as never }))
        .rejects.toThrow('restart-failed');
      expect((failEnv.record.resources as { tuning?: unknown }).tuning).toEqual({ allow: ['schedule'] });
      expect((failEnv.saved.resources as { tuning?: unknown }).tuning).toEqual({ allow: ['schedule'] });
    } finally {
      setDelegateTuning(undefined);
    }
  });

  const makeTestAdapter = (
    type: 'agy' | 'codex',
    startFn: (spec: DriverStart, emit: (e: DriverEvent) => void) => Promise<DriverSession>,
  ): EngineAdapter => ({
    type,
    label: type,
    icon: '',
    capabilities: [],
    history: 'runtime',
    accounts: async () => [{ ref: { type, machine: 'local', accountId: 'a' }, label: 'a', state: 'ready', isDefault: true }],
    defaultAccount: async () => 'a',
    site: async () => ({ home: accountDir, env: {}, mounts: [] }),
    guestInstall: async () => { throw fault('UNSUPPORTED', '不安装'); },
    createDriver: async () => ({
      probe: async () => ({ available: true }),
      models: async () => [{ id: type === 'codex' ? 'gpt-5.5' : 'default', label: 'm', efforts: [] }],
      quota: async () => null,
      inventory: async () => ({ tools: [], mcp: [] }),
      start: startFn,
      release: async () => {},
      dispose: async () => {},
    }),
  });

  it('真实 Session + 真实 Agy/Codex 驱动：运行中改放行/清空/停用触发重启并更新启动参数，内容未变不重启', async () => {
    const tools = appTools();
    const scenarios = [
      { type: 'agy' as const, allow1: 'schedule', allow2: 'update_steps', deny1: 'custom_deny' },
      { type: 'codex' as const, allow1: 'goals', allow2: 'apps', deny1: 'custom_feat' },
    ];
    for (const sc of scenarios) {
      const fake = sc.type === 'agy' ? createFakeAgyDriver(root) : createFakeCodexDriver(root);
      let startCount = 0;
      const adapter = makeTestAdapter(sc.type, async (spec, emit) => {
        startCount++;
        return fake.driver.start({
          ...spec,
          account: { accountId: 'a', home: accountDir, env: {} },
          ...(sc.type === 'codex' ? { model: 'gpt-5.5' } : {}),
        }, emit);
      });
      const registry = createHostTestRegistry([adapter], { resources: tools.resources });
      try {
        const eng = await registry.get(sc.type);
        const s = (await eng.open({
          cwd, kind: 'delegate', unattended: true,
          resources: { tuning: { allow: [sc.allow1] } },
        })) as unknown as RuntimeSession;
        await s.warm();
        expect(startCount).toBe(1);

        // 内容未变：不重启
        await s.configure({ resources: { tuning: { allow: [sc.allow1] } } });
        expect(startCount).toBe(1);

        // 改为 allow2：Agy/Codex 的 live.configure 返回 enforced:true，仍必须触发重启并更新启动参数
        await s.configure({ resources: { tuning: { allow: [sc.allow2] } } });
        expect(startCount).toBe(2);
        if (sc.type === 'agy') {
          const agentTools = (s.live as unknown as { agent?: { tools: string[] } })?.agent?.tools ?? [];
          expect(agentTools).toContain(sc.allow2);
          expect(agentTools).not.toContain(sc.allow1);
        } else {
          const args = (fake as ReturnType<typeof createFakeCodexDriver>).spawnArgs.at(-1) ?? [];
          expect(args).toContain(`features.${sc.allow1}=false`);
          expect(args).not.toContain(`features.${sc.allow2}=false`);
        }

        // 清空 tuning：触发重启且恢复默认启动参数
        await s.configure({ resources: { tuning: {} } });
        expect(startCount).toBe(3);
        if (sc.type === 'agy') {
          const agentTools = (s.live as unknown as { agent?: { tools: string[] } })?.agent?.tools ?? [];
          expect(agentTools).not.toContain(sc.allow1);
          expect(agentTools).not.toContain(sc.allow2);
        } else {
          const args = (fake as ReturnType<typeof createFakeCodexDriver>).spawnArgs.at(-1) ?? [];
          expect(args).toContain(`features.${sc.allow1}=false`);
          expect(args).toContain(`features.${sc.allow2}=false`);
        }

        // 停用一项（Codex）：触发重启且写入启动参数
        if (sc.type === 'codex') {
          await s.configure({ resources: { tuning: { deny: [sc.deny1] } } });
          expect(startCount).toBe(4);
          const args = (fake as ReturnType<typeof createFakeCodexDriver>).spawnArgs.at(-1) ?? [];
          expect(args).toContain(`features.${sc.deny1}=false`);
        }
        await s.close();
      } finally {
        await registry.dispose();
        await fake.driver.dispose();
      }
    }
  });

  it('保存失败后：内存/库/revision 一致，收紧只读、直发下一条消息、忙时落盘失败均按已保存设置重建驱动（主会话与委派各一）', async () => {
    for (const kind of ['chat', 'delegate'] as const) {
      const fake = createFakeCodexDriver(root);
      let startCount = 0;
      const adapter = makeTestAdapter('codex', async (spec, emit) => {
        startCount++;
        return fake.driver.start({
          ...spec,
          account: { accountId: 'a', home: accountDir, env: {} },
          model: 'gpt-5.5',
        }, emit);
      });
      const resources = createTestResources({ mcp: [], skills: [], cosyeeTools: [EDIT_BRIDGE_PROBE_SPEC] });
      const registry = createHostTestRegistry([adapter], { resources });
      try {
        const eng = await registry.get('codex');
        const s = (await eng.open({
          cwd, kind, unattended: kind === 'delegate',
          resources: { readOnly: true },
        })) as unknown as RuntimeSession;
        await s.warm();
        expect(startCount).toBe(1);
        const bridgeOf = () => (s.live as unknown as { bridge: { permits(name: string): boolean } }).bridge;
        expect(bridgeOf().permits('matrix_edit_probe')).toBe(false);

        const origSave = registry.store.save.bind(registry.store);
        const failSaveOnce = () => {
          registry.store.save = () => {
            registry.store.save = origSave;
            throw fault('INTERNAL', 'store-save-failed');
          };
        };

        // 1. 尝试放开只读但保存失败：内存/库/revision 保持一致，s.restart 置真
        const rev0 = s.record.revision;
        failSaveOnce();
        await expect(s.configure({ resources: { readOnly: false } })).rejects.toThrow('store-save-failed');
        expect(s.record.resources?.readOnly).toBe(true);
        expect(registry.store.get(s.sessionId)?.resources?.readOnly).toBe(true);
        expect(s.record.revision).toBe(rev0);
        expect(registry.store.get(s.sessionId)?.revision).toBe(rev0);
        expect(s.restart).toBe(true);

        // 2. 再次收紧只读：因 s.restart 为真，驱动重建，桥拒绝编辑
        await s.configure({ resources: { readOnly: true } });
        expect(startCount).toBe(2);
        expect(s.restart).toBe(false);
        expect(bridgeOf().permits('matrix_edit_probe')).toBe(false);

        // 3. 再次保存失败后直接 send 下一条消息：prompt 前必须先按已保存设置重启驱动
        failSaveOnce();
        await expect(s.configure({ resources: { readOnly: false } })).rejects.toThrow('store-save-failed');
        expect(s.restart).toBe(true);
        const sendRes = await s.send({ messageId: `msg-${kind}-1`, content: [{ type: 'text', text: 'hello' }] });
        expect(sendRes.state).toBe('started');
        expect(startCount).toBe(3);
        expect(s.restart).toBe(false);
        expect(bridgeOf().permits('matrix_edit_probe')).toBe(false);
        // 释放假驱动回合，等该轮结束
        fake.releaseTurns();
        for (let i = 0; i < 50 && s.busy; i++) await new Promise(r => setTimeout(r, 10));
        expect(s.busy).toBe(false);

        // 4. 忙的时候保存失败：不打断本回合，回合结束后自动重启
        await s.send({ messageId: `msg-${kind}-2`, content: [{ type: 'text', text: 'busy' }] });
        for (let i = 0; i < 50 && !s.busy; i++) await new Promise(r => setTimeout(r, 10));
        expect(s.busy).toBe(true);
        const startsBeforeBusy = startCount;
        failSaveOnce();
        await expect(s.configure({ resources: { readOnly: false } })).rejects.toThrow('store-save-failed');
        expect(s.busy).toBe(true);
        expect(s.restart).toBe(true);
        expect(startCount).toBe(startsBeforeBusy);
        fake.releaseTurns();
        for (let i = 0; i < 100 && (s.busy || s.restart || startCount === startsBeforeBusy); i++) {
          await new Promise(r => setTimeout(r, 10));
        }
        expect(s.busy).toBe(false);
        expect(startCount).toBe(startsBeforeBusy + 1);
        expect(s.restart).toBe(false);
        expect(bridgeOf().permits('matrix_edit_probe')).toBe(false);

        await s.close();
      } finally {
        await registry.dispose();
        await fake.driver.dispose();
      }
    }
  });

  it('重启失败与重启+还原写库双失败：先写库再改内存、内存与库始终一致、抛原重启错误、后续 warm 使用库内设置', async () => {
    for (const doubleFail of [false, true]) {
      const starts: DriverStart[] = [];
      let failNextStart = false;
      const adapter = makeTestAdapter('codex', async (spec) => {
        if (failNextStart) {
          failNextStart = false;
          throw fault('INTERNAL', 'driver-restart-failed');
        }
        starts.push(spec);
        const live: DriverSession = {
          native: spec.native ?? null,
          configure: async () => ({ tools: { effective: 'next-start', enforced: true } }),
          prompt: async () => {},
          interrupt: async () => {},
          reply: async () => ({ ok: true }),
          inventory: async () => ({ tools: [], mcp: [] }),
          close: async () => {},
        };
        return live;
      });
      const resources = createTestResources({ mcp: [], skills: [], cosyeeTools: [EDIT_BRIDGE_PROBE_SPEC] });
      const registry = createHostTestRegistry([adapter], { resources });
      try {
        const eng = await registry.get('codex');
        const s = (await eng.open({
          cwd, kind: 'delegate', unattended: true,
          resources: { readOnly: true, tuning: { allow: ['goals'] } },
        })) as unknown as RuntimeSession;
        await s.warm();
        expect(starts.length).toBe(1);

        const origSave = registry.store.save.bind(registry.store);
        const revBefore = s.record.revision;
        if (doubleFail) {
          registry.store.save = (rec) => {
            // 第一次 save（新值，revision === revBefore + 1）成功，第二次回滚 save 失败
            if (rec.revision > revBefore + 1) throw fault('INTERNAL', 'revert-save-failed');
            return origSave(rec);
          };
        }
        failNextStart = true;

        // 两种情况都必须抛出原来的重启错误，不被回滚保存错误顶替
        await expect(s.configure({ resources: { readOnly: false, tuning: {} } }))
          .rejects.toThrow('driver-restart-failed');
        registry.store.save = origSave;

        const dbRec = registry.store.get(s.sessionId)!;
        expect(s.record.resources).toEqual(dbRec.resources);
        expect(s.record.revision).toBe(dbRec.revision);
        if (!doubleFail) {
          expect(dbRec.resources?.readOnly).toBe(true);
          expect(dbRec.resources?.tuning).toEqual({ allow: ['goals'] });
        } else {
          // 回滚写库失败时，内存与库保持等于用户这次要求的新值
          expect(dbRec.resources?.readOnly).toBe(false);
          expect(dbRec.resources?.tuning).toBeUndefined();
        }

        // 后续 warm() 使用的设置必须等于库里的设置
        await s.warm();
        const lastSpec = starts.at(-1)!;
        if (!doubleFail) {
          expect(lastSpec.resources.tuning).toEqual({ allow: ['goals'] });
          expect(lastSpec.resources.cosyeeTools.map(t => t.name)).not.toContain('matrix_edit_probe');
        } else {
          expect(lastSpec.resources.tuning).toBeUndefined();
          expect(lastSpec.resources.cosyeeTools.map(t => t.name)).toContain('matrix_edit_probe');
        }
        await s.close();
      } finally {
        await registry.dispose();
      }
    }
  });

  it('第1项：保存失败留 restart 后，send(ready)/sendNow/resumeInterrupted/resendUnsent 均经 startFor 重建驱动并只投递一次（主会话与委派各一）', async () => {
    const waitIdle = async (s: RuntimeSession) => {
      for (let i = 0; i < 80 && s.busy; i++) await new Promise(r => setTimeout(r, 10));
    };
    const paths = ['sendReady', 'sendNow', 'resumeInterrupted', 'resendUnsent'] as const;
    for (const kind of ['chat', 'delegate'] as const) {
      for (const pathName of paths) {
        const fake = createFakeCodexDriver(root);
        let startCount = 0;
        const adapter = makeTestAdapter('codex', async (spec, emit) => {
          startCount++;
          return fake.driver.start({
            ...spec,
            account: { accountId: 'a', home: accountDir, env: {} },
            model: 'gpt-5.5',
          }, emit);
        });
        const database = path.join(root, `db-${kind}-${pathName}-${randomUUID()}.sqlite`);
        const resources = createTestResources({ mcp: [], skills: [], cosyeeTools: [EDIT_BRIDGE_PROBE_SPEC] });
        const registry = createHostTestRegistry([adapter], { resources, database });
        try {
          const sid = `sess-${kind}-${pathName}`;
          const account = { type: 'codex' as const, machine: registry.machine, accountId: 'a' };
          const queuedItem = {
            messageId: `q-${kind}-${pathName}`,
            mode: 'queue' as const,
            at: 1,
            content: [{ type: 'text' as const, text: `hello-${pathName}` }],
          };
          registry.store.save({
            sessionId: sid,
            kind,
            account,
            cwd,
            model: 'gpt-5.5',
            unattended: kind === 'delegate',
            resources: { readOnly: true },
            revision: 0,
            createdAt: 1,
            lastActiveAt: 1,
          });
          if (pathName === 'sendNow') {
            registry.store.enqueue(sid, queuedItem);
          } else if (pathName === 'resumeInterrupted') {
            registry.store.start(sid, { turnId: 'old-turn', startedBy: 'message', startedAt: 1, messageIds: ['old-m'] });
          } else if (pathName === 'resendUnsent') {
            registry.store.enqueue(sid, queuedItem);
            registry.store.receipts.retainUnsent(
              sid,
              [queuedItem],
              JSON.stringify([accountKey(account), cwd]),
            );
          }
          const s = (await registry.session(sid)) as unknown as RuntimeSession;
          await s.start();
          expect(startCount).toBe(1);
          const origSave = registry.store.save.bind(registry.store);
          registry.store.save = () => {
            registry.store.save = origSave;
            throw fault('INTERNAL', 'store-save-failed');
          };
          await expect(s.configure({ resources: { readOnly: false } })).rejects.toThrow('store-save-failed');
          expect(s.restart).toBe(true);
          expect(startCount).toBe(1);
          const turnsBefore = fake.rpcCalls.filter(c => c.method === 'turn/start').length;

          if (pathName === 'sendReady') {
            const res = await s.send(
              { messageId: `retry-${kind}`, content: [{ type: 'text', text: 'retry-once' }] },
              () => true,
            );
            expect(res?.state).toBe('started');
          } else if (pathName === 'sendNow') {
            expect((await s.sendNow(queuedItem.messageId)).state).toBe('started');
          } else if (pathName === 'resumeInterrupted') {
            await s.resumeInterrupted('old-turn', 'continue-interrupted', () => true);
          } else {
            const res = await s.sendNow(queuedItem.messageId);
            expect(res.state).toBe('started');
          }

          // 必须在开轮前重建驱动、清除 restart、按库内只读设置生效且只投递一次
          expect(startCount).toBe(2);
          expect(s.restart).toBe(false);
          const bridge = (s.live as unknown as { bridge: { permits(name: string): boolean } }).bridge;
          expect(bridge.permits('matrix_edit_probe')).toBe(false);
          expect(fake.rpcCalls.filter(c => c.method === 'turn/start').length).toBe(turnsBefore + 1);
          fake.releaseTurns();
          await waitIdle(s);
          expect(s.busy).toBe(false);
          await s.close();
        } finally {
          await registry.dispose();
          await fake.driver.dispose();
        }
      }
    }
  });

  it('第1+3项：忙时配置保存成功不打断当前回合、start() 也不在忙时重启、结束后生效；驱动自退后冷启动清 restart 且只启一次，冷启动失败保留 restart', async () => {
    const fake = createFakeCodexDriver(root);
    let startCount = 0;
    let failNextStart = false;
    const adapter = makeTestAdapter('codex', async (spec, emit) => {
      if (failNextStart) {
        failNextStart = false;
        throw fault('ENGINE_UNAVAILABLE', 'cold-start-boom');
      }
      startCount++;
      return fake.driver.start({
        ...spec,
        account: { accountId: 'a', home: accountDir, env: {} },
        model: 'gpt-5.5',
      }, emit);
    });
    const resources = createTestResources({ mcp: [], skills: [], cosyeeTools: [EDIT_BRIDGE_PROBE_SPEC] });
    const registry = createHostTestRegistry([adapter], { resources });
    try {
      const eng = await registry.get('codex');
      const s = (await eng.open({
        cwd, kind: 'delegate', unattended: true,
        resources: { readOnly: false },
      })) as unknown as RuntimeSession;
      await s.warm();
      expect(startCount).toBe(1);

      // 1. 忙时配置保存成功：不能打断本回合（抓 configure 去掉 !s.busy 的变异）
      await s.send({ messageId: 'busy-cfg-1', content: [{ type: 'text', text: 'working' }] });
      for (let i = 0; i < 60 && !s.busy; i++) await new Promise(r => setTimeout(r, 10));
      expect(s.busy).toBe(true);
      const liveBeforeCfg = s.live;
      await s.configure({ resources: { readOnly: true, tuning: { allow: ['goals'] } } });
      expect(s.busy).toBe(true);
      expect(s.live).toBe(liveBeforeCfg);
      expect(s.restart).toBe(true);
      expect(startCount).toBe(1);

      // 忙时直接调 start() 也不得停掉当前驱动（抓 startFor 去掉 !this.busy 的变异）
      const liveDuringBusy = await s.start();
      expect(liveDuringBusy).toBe(liveBeforeCfg);
      expect(s.busy).toBe(true);
      expect(startCount).toBe(1);

      // 回合结束后自动重建并生效新配置
      fake.releaseTurns();
      for (let i = 0; i < 100 && (s.busy || s.restart || startCount === 1); i++) {
        await new Promise(r => setTimeout(r, 10));
      }
      expect(s.busy).toBe(false);
      expect(startCount).toBe(2);
      expect(s.restart).toBe(false);
      expect((s.live as unknown as { bridge: { permits(name: string): boolean } }).bridge.permits('matrix_edit_probe')).toBe(false);

      // 2. 驱动自己退出时若 restart 为真：冷启动失败不丢 restart；随后冷启动成功清 restart 且不再二次重启
      const origSave = registry.store.save.bind(registry.store);
      registry.store.save = () => {
        registry.store.save = origSave;
        throw fault('INTERNAL', 'save-fail-before-exit');
      };
      await expect(s.configure({ resources: { readOnly: false } })).rejects.toThrow('save-fail-before-exit');
      expect(s.restart).toBe(true);
      fake.crashLatest();
      for (let i = 0; i < 60 && s.live; i++) await new Promise(r => setTimeout(r, 10));
      expect(s.live).toBeUndefined();
      expect(s.restart).toBe(true);

      failNextStart = true;
      await expect(s.start()).rejects.toThrow('cold-start-boom');
      expect(s.restart).toBe(true);

      await s.start();
      expect(startCount).toBe(3);
      expect(s.restart).toBe(false);
      // 再次开轮只用本次冷启动出的驱动，不得多启一次
      await s.send({ messageId: 'after-self-exit', content: [{ type: 'text', text: 'ok' }] });
      expect(startCount).toBe(3);
      fake.releaseTurns();
      for (let i = 0; i < 60 && s.busy; i++) await new Promise(r => setTimeout(r, 10));
      await s.close();
    } finally {
      await registry.dispose();
      await fake.driver.dispose();
    }
  });

  it('第2项：写库失败后立即用已保存已解析资源收回运行中驱动权限（Codex 与 Agy），收回失败仅记警告且仍抛原写库错误', async () => {
    const docsChangeSpec = {
      name: 'docs_change',
      description: '修改文档',
      inputSchema: { type: 'object', properties: {} },
      category: 'other' as const,
    };
    const permOpts = [
      { optionId: 'allow', kind: 'allow_once' },
      { optionId: 'reject', kind: 'reject_once' },
    ];
    for (const type of ['codex', 'agy'] as const) {
      const fakeCodex = type === 'codex' ? createFakeCodexDriver(root) : undefined;
      const fakeAgy = type === 'agy' ? createFakeAgyDriver(root) : undefined;
      const adapter = makeTestAdapter(type, async (spec, emit) => {
        if (fakeCodex) {
          return fakeCodex.driver.start({
            ...spec,
            account: { accountId: 'a', home: accountDir, env: {} },
            model: 'gpt-5.5',
          }, emit);
        }
        return fakeAgy!.driver.start({
          ...spec,
          account: { accountId: 'a', home: accountDir, env: {} },
        }, emit);
      });
      const resources = createTestResources({ mcp: [], skills: [], cosyeeTools: [EDIT_BRIDGE_PROBE_SPEC, docsChangeSpec] });
      const registry = createHostTestRegistry([adapter], { resources });
      try {
        const eng = await registry.get(type);
        // 1. 可写起
        const s = (await eng.open({
          cwd, kind: 'chat', unattended: false,
          resources: { readOnly: false },
        })) as unknown as RuntimeSession;
        await s.warm();
        const bridgeOf = () => (s.live as unknown as {
          bridge: { permits(name: string): boolean; permitsExternal(tool: string, server: string): boolean };
        }).bridge;
        expect(bridgeOf().permits('matrix_edit_probe')).toBe(true);
        expect(bridgeOf().permits('docs_change')).toBe(true);
        expect(bridgeOf().permitsExternal('mcp__docs__change', 'docs')).toBe(true);

        // 2. 收紧（readOnly: true，禁 mcp__docs__change）成功
        await s.configure({ resources: { readOnly: true, tools: { disable: ['mcp__docs__change'] } } });
        expect(bridgeOf().permits('matrix_edit_probe')).toBe(false);
        expect(bridgeOf().permitsExternal('mcp__docs__change', 'docs')).toBe(false);

        // 3. 开轮进入忙态
        await s.send({ messageId: `revoke-${type}-1`, content: [{ type: 'text', text: 'busy-revoke' }] });
        for (let i = 0; i < 60 && !s.busy; i++) await new Promise(r => setTimeout(r, 10));
        expect(s.busy).toBe(true);

        // 4. 忙时尝试放宽但写库失败：当场收回驱动权限，不待下轮重启
        const origSave = registry.store.save.bind(registry.store);
        registry.store.save = () => {
          registry.store.save = origSave;
          throw fault('INTERNAL', 'store-save-failed');
        };
        await expect(s.configure({ resources: { readOnly: false, tools: { disable: [] } } }))
          .rejects.toThrow('store-save-failed');
        expect(s.busy).toBe(true);
        expect(s.restart).toBe(true);

        // 立刻核验：审批请求必须仍被拒，桥 permits 也必须仍拒
        expect(bridgeOf().permits('matrix_edit_probe')).toBe(false);
        expect(bridgeOf().permitsExternal('mcp__docs__change', 'docs')).toBe(false);
        if (type === 'codex') {
          const req = s.live as unknown as {
            request(m: string, p: Record<string, unknown>): Promise<Record<string, unknown>>;
          };
          const extApproval = await req.request('mcpServer/elicitation/request', {
            serverName: 'docs',
            _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'change' },
          });
          expect(extApproval).toMatchObject({ action: 'decline' });
          const editApproval = await req.request('mcpServer/elicitation/request', {
            serverName: 'cosyee',
            _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'matrix_edit_probe' },
          });
          expect(editApproval).toMatchObject({ action: 'decline' });
          fakeCodex!.releaseTurns();
        } else {
          const req = s.live as unknown as {
            request(m: string, p: Record<string, unknown>): Promise<Record<string, unknown>>;
          };
          const editReply = await req.request('session/request_permission', {
            toolCall: { name: 'mcp_cosyee_matrix_edit_probe', rawInput: {} },
            options: permOpts,
          });
          expect(editReply).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } });
          const callMcpReply = await req.request('session/request_permission', {
            toolCall: { name: 'call_mcp_tool', rawInput: { ServerName: 'cosyee', ToolName: 'matrix_edit_probe' } },
            options: permOpts,
          });
          expect(callMcpReply).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } });
          fakeAgy!.releasePrompts();
        }
        for (let i = 0; i < 100 && (s.busy || s.restart); i++) await new Promise(r => setTimeout(r, 10));
        expect(s.busy).toBe(false);
        await s.close();
      } finally {
        await registry.dispose();
        await fakeCodex?.driver.dispose();
        await fakeAgy?.driver.dispose();
      }
    }

    // 收回权限本身失败：仅记警告、保留 restart=true、仍抛原写库错误
    const warnings: string[] = [];
    const fake = createFakeCodexDriver(root);
    const adapter = makeTestAdapter('codex', async (spec, emit) => fake.driver.start({
      ...spec, account: { accountId: 'a', home: accountDir, env: {} }, model: 'gpt-5.5',
    }, emit));
    const resources = createTestResources({ mcp: [], skills: [], cosyeeTools: [EDIT_BRIDGE_PROBE_SPEC] });
    const registry = createHostTestRegistry([adapter], {
      resources,
      log: (level, message) => { if (level === 'warn') warnings.push(message); },
    });
    try {
      const eng = await registry.get('codex');
      const s = (await eng.open({ cwd, kind: 'chat', unattended: false, resources: { readOnly: true } })) as unknown as RuntimeSession;
      await s.warm();
      const origLiveCfg = s.live!.configure.bind(s.live!);
      let calls = 0;
      s.live!.configure = async (p) => {
        calls++;
        if (calls === 2) throw new Error('revoke-boom');
        return origLiveCfg(p);
      };
      const origSave = registry.store.save.bind(registry.store);
      registry.store.save = () => {
        registry.store.save = origSave;
        throw fault('INTERNAL', 'store-save-failed');
      };
      await expect(s.configure({ resources: { readOnly: false } })).rejects.toThrow('store-save-failed');
      expect(calls).toBe(2);
      expect(s.restart).toBe(true);
      expect(warnings.some(w => w.includes('收回'))).toBe(true);
      await s.close();
    } finally {
      await registry.dispose();
      await fake.driver.dispose();
    }
  });

  it('返工7：启动期间保存的收紧设置下一轮前重建生效；写库失败时收回权限返回字段错误也记日志、模型退回旧值', async () => {
    const warnings: string[] = [];
    const fake = createFakeCodexDriver(root);
    let startCount = 0;
    let gate: Promise<void> | undefined;
    const adapter = makeTestAdapter('codex', async (spec, emit) => {
      startCount++;
      await gate;
      return fake.driver.start({ ...spec, account: { accountId: 'a', home: accountDir, env: {} }, model: 'gpt-5.5' }, emit);
    });
    const resources = createTestResources({ mcp: [], skills: [], cosyeeTools: [EDIT_BRIDGE_PROBE_SPEC] });
    const registry = createHostTestRegistry([adapter], {
      resources, log: (level, message) => { if (level === 'warn') warnings.push(message); },
    });
    const permits = (s: RuntimeSession) =>
      (s.live as unknown as { bridge: { permits(name: string): boolean } }).bridge.permits('matrix_edit_probe');
    try {
      const eng = await registry.get('codex');
      const s = (await eng.open({ cwd, kind: 'chat', unattended: false, model: 'gpt-5.5', resources: { readOnly: false } })) as unknown as RuntimeSession;
      let open!: () => void;
      gate = new Promise<void>(resolve => { open = resolve; });
      const starting = s.start();
      await vi.waitFor(() => expect(startCount).toBe(1), { interval: 5 });
      await s.configure({ resources: { readOnly: true } });
      gate = undefined;
      open();
      await starting;
      expect(s.restart).toBe(true);
      await s.send({ messageId: 'after-race', content: [{ type: 'text', text: 'next' }] });
      expect(startCount).toBe(2);
      expect(s.restart).toBe(false);
      expect(permits(s)).toBe(false);
      fake.releaseTurns();
      await vi.waitFor(() => expect(s.busy).toBe(false), { interval: 5 });

      const patches: Parameters<NonNullable<RuntimeSession['live']>['configure']>[0][] = [];
      s.live!.configure = async p => {
        patches.push(p);
        const error = { code: 'INTERNAL' as const, message: 'revoke-refused', retryable: false };
        if (patches.length === 1) return { model: { effective: 'now' }, tools: { effective: 'now' } };
        return p.resources ? { tools: { effective: 'now', error } } : {};
      };
      s.engine.models = async () => [{ id: 'other', label: 'other', efforts: [] }];
      const driverOf = s.registry.placement.driver.bind(s.registry.placement);
      s.registry.placement.driver = async ref => {
        const site = await driverOf(ref);
        return { ...site, driver: Object.assign(Object.create(site.driver), { models: async () => [{ id: 'other', label: 'other', efforts: [] }] }) };
      };
      const before = s.record.model;
      const origSave = registry.store.save.bind(registry.store);
      registry.store.save = () => { registry.store.save = origSave; throw fault('INTERNAL', 'store-save-failed'); };
      await expect(s.configure({ model: 'other', resources: { readOnly: false } })).rejects.toThrow('store-save-failed');
      expect(warnings.filter(w => w.includes('收回驱动权限') && w.includes('revoke-refused'))).toHaveLength(1);
      expect(patches.slice(1).map(p => Object.keys(p))).toEqual([['resources'], ['model']]);
      expect(patches[2].model).toBe(before);
      expect(s.record.model).toBe(before);
      expect(s.restart).toBe(true);
      await s.close();
    } finally {
      await registry.dispose();
      await fake.driver.dispose();
    }
  });

  async function releaseRestart(s: RuntimeSession) {
    const { mailbox } = s.registry;
    const permit = mailbox.recoveryPermit(s.sessionId, () => s.registry.isCurrent(s) ? s : undefined);
    expect(permit?.()).toBe(true);
    await s.warm();
  }

  it('返工7：回合中改设置后换进程，受信暂扣的下一条仍自动续发且只发一次', async () => {
    const fake = createFakeCodexDriver(root);
    let startCount = 0;
    const adapter = makeTestAdapter('codex', async (spec, emit) => {
      startCount++;
      return fake.driver.start({ ...spec, account: { accountId: 'a', home: accountDir, env: {} }, model: 'gpt-5.5' }, emit);
    });
    const registry = createHostTestRegistry([adapter], { resources: createTestResources({ mcp: [], skills: [], cosyeeTools: [] }) });
    const sid = crypto.randomUUID();
    const texts = () => fake.rpcCalls.filter(c => c.method === 'turn/start').map(c => /first|second/.exec(JSON.stringify(c.params))?.[0]);
    try {
      registry.store.save({
        sessionId: sid, kind: 'chat', account: { machine: 'local', type: 'codex', accountId: 'a' }, cwd, model: 'gpt-5.5',
        resources: {}, revision: 0, createdAt: 1, lastActiveAt: 1,
      });
      const item = (text: string) => ({ messageId: text, mode: 'queue' as const, at: 1, content: [{ type: 'text' as const, text }] });
      registry.store.enqueue(sid, item('first'));
      registry.store.enqueue(sid, { ...item('second'), state: 'held', heldReason: 'restart' });
      const s = (await registry.session(sid)) as unknown as RuntimeSession;
      await releaseRestart(s);
      await vi.waitFor(() => expect(texts()).toEqual(['first']), { interval: 5 });
      await s.configure({ resources: { tuning: { allow: ['goals'] } } });
      expect(s.restart).toBe(true);
      fake.releaseTurns();
      await vi.waitFor(() => expect(texts()).toEqual(['first', 'second']), { interval: 5 });
      expect(startCount).toBe(2);
      fake.releaseTurns();
      await vi.waitFor(() => expect(s.busy).toBe(false), { interval: 5 });
      expect(texts()).toEqual(['first', 'second']);
      await s.close();
    } finally {
      await registry.dispose();
      await fake.driver.dispose();
    }
  });

  it.each(['新发', '撤回', '暂停', '换号'] as const)('返工8：换进程期间提交的%s先执行，再决定是否续发暂扣的下一条', async action => {
    const fake = createFakeCodexDriver(root);
    let startCount = 0;
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const adapter = makeTestAdapter('codex', async (spec, emit) => {
      if (++startCount === 2) await gate;
      return fake.driver.start({ ...spec, account: { accountId: 'a', home: accountDir, env: {} }, model: 'gpt-5.5' }, emit);
    });
    const accounts = adapter.accounts;
    adapter.accounts = async () => [...await accounts(),
      { ref: { type: 'codex' as const, machine: 'local', accountId: 'b' }, label: 'b', state: 'ready' as const, isDefault: false }];
    adapter.migrate = async ({ native }) => native;
    const registry = createHostTestRegistry([adapter], { resources: createTestResources({ mcp: [], skills: [], cosyeeTools: [] }) });
    const sid = randomUUID();
    const account = { machine: 'local', type: 'codex' as const, accountId: 'a' };
    const texts = () => fake.rpcCalls.filter(c => c.method === 'turn/start').map(c => /first|second|third/.exec(JSON.stringify(c.params))?.[0]);
    const settle = () => new Promise(resolve => setTimeout(resolve, 60));
    try {
      registry.store.save({ sessionId: sid, kind: 'chat', account, cwd, model: 'gpt-5.5', resources: {}, revision: 0, createdAt: 1, lastActiveAt: 1 });
      const item = (text: string) => ({ messageId: text, mode: 'queue' as const, at: 1, content: [{ type: 'text' as const, text }] });
      registry.store.enqueue(sid, item('first'));
      registry.store.enqueue(sid, { ...item('second'), state: 'held', heldReason: 'restart' });
      const s = (await registry.session(sid)) as unknown as RuntimeSession;
      await releaseRestart(s);
      await s.configure({ resources: { tuning: { allow: ['goals'] } } });
      fake.releaseTurns();
      await vi.waitFor(() => expect(startCount).toBe(2), { interval: 5 });
      const before = texts();
      // 和主会话排空一样，先登记流程扣，再暂停或换号；已兑现的 restart 不再保护这批消息。
      if (action === '暂停' || action === '换号') registry.mailbox.applyHoldSync(sid, action === '暂停' ? 'restart' : 'switch');
      const done: Promise<unknown> = action === '新发' ? s.send(item('third')) : action === '撤回' ? s.unqueue('second')
        : action === '暂停' ? s.suspend() : s.configure({ account: { ...account, accountId: 'b' } });
      open();
      const result = await done;
      await settle();
      expect(before).toEqual(['first']);
      if (action === '新发') {
        // 用户新发消息会放行因重启暂扣的消息，按原顺序各发一次。
        await vi.waitFor(() => expect(texts()).toEqual(['first', 'second']), { interval: 5 });
        fake.releaseTurns();
        await vi.waitFor(() => expect(texts()).toEqual(['first', 'second', 'third']), { interval: 5 });
        return;
      }
      expect(texts()).toEqual(['first']);
      expect(s.state().queue.map(q => q.messageId)).toEqual(action === '撤回' ? [] : ['second']);
      if (action === '撤回') expect(result).toBe(true);
      if (action === '换号') expect(registry.store.get(sid)?.account.accountId).toBe('b');
    } finally {
      open();
      fake.releaseTurns();
      await registry.dispose();
      await fake.driver.dispose();
    }
  });

  it.each(['预热', '再改设置', '启动期间改设置后预热', '系统消息', '撤回后一条'] as const)('返工9：换进程期间遇到%s，已授权的暂扣消息仍自动续发且只发一次', async action => {
    const fake = createFakeCodexDriver(root);
    let startCount = 0;
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const adapter = makeTestAdapter('codex', async (spec, emit) => {
      if (++startCount === 2) await gate;
      return fake.driver.start({ ...spec, account: { accountId: 'a', home: accountDir, env: {} }, model: 'gpt-5.5' }, emit);
    });
    const registry = createHostTestRegistry([adapter], { resources: createTestResources({ mcp: [], skills: [], cosyeeTools: [] }) });
    const sid = randomUUID();
    const texts = () => fake.rpcCalls.filter(c => c.method === 'turn/start').map(c => /first|second|third/.exec(JSON.stringify(c.params))?.[0]);
    try {
      registry.store.save({
        sessionId: sid, kind: 'chat', account: { machine: 'local', type: 'codex', accountId: 'a' }, cwd, model: 'gpt-5.5',
        resources: {}, revision: 0, createdAt: 1, lastActiveAt: 1,
      });
      const item = (text: string) => ({ messageId: text, mode: 'queue' as const, at: 1, content: [{ type: 'text' as const, text }] });
      registry.store.enqueue(sid, item('first'));
      registry.store.enqueue(sid, { ...item('second'), state: 'held', heldReason: 'restart' });
      if (action === '撤回后一条') registry.store.enqueue(sid, item('third'));
      const s = (await registry.session(sid)) as unknown as RuntimeSession;
      await releaseRestart(s);
      await s.configure({ resources: { tuning: { allow: ['goals'] } } });
      fake.releaseTurns();
      await vi.waitFor(() => expect(startCount).toBe(2), { interval: 5 });
      expect(texts()).toEqual(['first']);
      const done: Promise<unknown>[] = [];
      if (action === '启动期间改设置后预热') await configure(s, { resources: { readOnly: true } });
      if (action.endsWith('预热')) done.push(s.warm());
      else if (action === '再改设置') done.push(s.configure({ resources: { tuning: { allow: [] } } }));
      else if (action === '系统消息') done.push(s.send({ ...item('third'), source: 'system' }));
      else done.push(s.unqueue('third'));
      open();
      await Promise.all(done);
      await vi.waitFor(() => expect(texts()).toEqual(['first', 'second']), { interval: 5 });
      expect(startCount).toBe(action === '再改设置' || action === '启动期间改设置后预热' ? 3 : 2);
      fake.releaseTurns();
      const all = action === '系统消息' ? ['first', 'second', 'third'] : ['first', 'second'];
      await vi.waitFor(() => expect(texts()).toEqual(all), { interval: 5 });
      fake.releaseTurns();
      await vi.waitFor(() => expect(s.busy).toBe(false), { interval: 5 });
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(texts()).toEqual(all);
      expect(s.state().queue).toEqual([]);
    } finally {
      open();
      fake.releaseTurns();
      await registry.dispose();
      await fake.driver.dispose();
    }
  });

  it('返工8：部分资源失败保留旧版本号；模型没变不退回；换模型没存成不清窗口', async () => {
    const fake = createFakeCodexDriver(root);
    const adapter = makeTestAdapter('codex', async (spec, emit) =>
      fake.driver.start({ ...spec, account: { accountId: 'a', home: accountDir, env: {} }, model: 'gpt-5.5' }, emit));
    const models = async () => ['gpt-5.5', 'other'].map(id => ({ id, label: id, efforts: [] }));
    const create = adapter.createDriver;
    adapter.createDriver = async (...a) => ({ ...await create(...a), models });
    const registry = createHostTestRegistry([adapter], { resources: createTestResources({ mcp: [], skills: [], cosyeeTools: [] }) });
    try {
      const eng = await registry.get('codex');
      const s = (await eng.open({ cwd, kind: 'chat', unattended: false, model: 'gpt-5.5', resources: {} })) as unknown as RuntimeSession;
      await s.start();
      const patches: string[][] = [];
      let reply: Awaited<ReturnType<DriverSession['configure']>> = {};
      s.live!.configure = async p => { patches.push(Object.keys(p)); return reply; };
      const failSave = () => {
        const save = registry.store.save.bind(registry.store);
        registry.store.save = () => { registry.store.save = save; throw fault('INTERNAL', 'store-save-failed'); };
      };

      const { revision } = s.activeResources!;
      reply = { tools: { effective: 'now', error: { code: 'INTERNAL', message: 'refused', retryable: false } }, mcp: { effective: 'now' } };
      await s.configure({ resources: { tools: { disable: ['x'] }, mcp: { add: [{ name: 'ok', transport: 'stdio', command: 'fake-mcp' }] } } });
      expect(s.activeResources!.mcp.map(m => m.name)).toEqual(['ok']);
      expect(s.activeResources!.revision).toBe(revision);

      patches.length = 0;
      reply = { model: { effective: 'now' }, tools: { effective: 'now' } };
      failSave();
      await expect(s.configure({ model: 'gpt-5.5', resources: { readOnly: true } })).rejects.toThrow('store-save-failed');
      expect(patches.slice(1)).toEqual([['resources']]);

      s.stream.publish('context', { usedTokens: 1000, windowTokens: 400_000, percent: 0.25, estimated: false, asOf: Date.now() });
      reply = { model: { effective: 'next-start' } };
      failSave();
      await expect(s.configure({ model: 'other' })).rejects.toThrow('store-save-failed');
      expect(s.state().context?.windowTokens).toBe(400_000);
    } finally {
      await registry.dispose();
      await fake.driver.dispose();
    }
  });
});

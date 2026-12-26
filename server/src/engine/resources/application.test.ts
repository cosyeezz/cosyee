import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DriverContext, ResourceRequest } from '../contract.js';
import { agyAgentForSpec } from '../adapters/agy/agents.js';
import { codeBuddyArgs } from '../adapters/codebuddy/protocol.js';
import { CodexPool } from '../adapters/codex/pool.js';
import { DSH_DISABLED_PLUGINS, patchArgs as dshPatchArgs } from '../adapters/dsh/profile.js';
import { kiroMeta } from '../adapters/kirocli/protocol.js';
import { appResources } from '../host/appResources.js';
import { createAppTools } from '../host/appTools.js';
import { createResourceResolver } from './application.js';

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
const request = (o: Partial<ResourceRequest> = {}): ResourceRequest =>
  ({ type: 'claude', accountId: 'a', cwd, kind: 'chat', unattended: false, ephemeral: false, paths, ...o });

describe('虚拟机里的主会话资源', () => {
  it('Claude 能用内置 Skill，不带入本机账号和项目授权的 MCP', async () => {
    const { resources, mounts } = await resolver().resolve(request());
    const dir = path.join(pluginDir, 'skills', 'mine');
    expect(resources.skills).toEqual([expect.objectContaining({ id: 'cosyee:mine', dir: paths.toGuest(dir) })]);
    expect(mounts).toEqual([{ host: dir, guest: paths.toGuest(dir), mode: 'ro' }]);
    expect(resources.mcp).toEqual([]);
  });

  it('本机会话仍读账号自己的目录', async () => {
    const { resources } = await resolver().resolve(request({ paths: undefined }));
    expect(resources.mcp.map(m => m.name)).toContain('local');
  });

  it.each(['agy', 'kirocli'])('%s 主会话同样能用内置 Skill，不带入本机 MCP', async type => {
    const { resources, mounts } = await resolver().resolve(request({ type }));
    expect(resources.skills).toEqual([expect.objectContaining({ id: 'cosyee:mine' })]);
    expect(mounts).toHaveLength(1);
    expect(resources.mcp).toEqual([]);
  });

  it.each(['codebuddy', 'dsh', 'unknown'])('不能在虚拟机里运行的 %s 主会话仍拒绝', async type => {
    await expect(resolver().resolve(request({ type }))).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it.each(['claude', 'codex', 'pi', 'agy', 'kirocli'] as const)(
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
    const agyBase = agyAgentForSpec({ kind: 'delegate', unattended: true, ephemeral: false, resources: agyBaseRes.resources });
    const agyTuned = agyAgentForSpec({ kind: 'delegate', unattended: true, ephemeral: false, resources: agyTunedRes.resources });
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
    const kiroBaseMeta = await kiroMeta({
      sessionId: 's1', kind: 'delegate', cwd, systemPrompt: '', unattended: true, ephemeral: false,
      account: { accountId: 'a', home: accountDir, env: {} }, resources: kiroBaseRes.resources,
    });
    const kiroTunedMeta = await kiroMeta({
      sessionId: 's2', kind: 'delegate', cwd, systemPrompt: '', unattended: true, ephemeral: false,
      account: { accountId: 'a', home: accountDir, env: {} }, resources: kiroTunedRes.resources,
    });
    expect(kiroBaseMeta.kiro.customAgents[0]!.excludedTools).toContain('update_session_information');
    expect(kiroTunedMeta.kiro.customAgents[0]!.excludedTools).not.toContain('update_session_information');
    expect(kiroTunedMeta.kiro.customAgents[0]!.excludedTools).toContain('web_fetch');
    expect(kiroTunedMeta.kiro.customAgents[0]!.excludedTools).toContain('invoke_sub_agent');
  });
});

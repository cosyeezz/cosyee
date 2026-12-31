import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST_BLOCKED_TOOLS_BY_ENGINE, sanitizeDelegateTuning, tunedAllowList, tunedDenyList } from '@cosyee/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureCodeBuddySettings } from './accounts/codebuddy-env.js';
import { AGY_DELEGATE_TOOLS, agyAgentTools } from './engine/adapters/agy/agents.js';
import { CODEBUDDY_DENIED_TOOLS, codeBuddyArgs } from './engine/adapters/codebuddy/protocol.js';
import { codexDisabledFeatures } from './engine/adapters/codex/pool.js';
import { DSH_DISABLED_PLUGINS, disabledPlugins } from './engine/adapters/dsh/profile.js';
import { KIROCLI_EXCLUDED_TOOLS, kiroMeta } from './engine/adapters/kirocli/protocol.js';
import type { ResolvedResources } from './engine/contract.js';
import { testDriverStart, testSessionSpec } from './engine/testing/specFixture.js';
import { createDelegateBackend } from './engine/host/delegateBackend.js';
import { CLAUDE_DELEGATE_DISALLOWED_TOOLS } from './engine/host/claudeDelegateProtocol.js';
import { NATIVE_SUBAGENT_TOOLS } from './delegate/mcp.js';
import { getDelegateTuning, setDelegateTuning } from './delegate/tuning.js';
import { delegateTuningView } from './delegate/tuningView.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';

function emptyResources(extra?: Partial<ResolvedResources>): ResolvedResources {
  return {
    revision: 'test',
    tools: {},
    skills: [],
    mcp: [],
    cosyeeTools: [],
    ...extra,
  };
}

const stores = new TestStores();
function createStore(file: string) {
  fs.writeFileSync(file, '{}', { flag: 'wx' });
  return stores.track(new StateStore(file, { groupsFile: null }));
}
afterEach(() => setDelegateTuning(undefined));

describe('sanitizeDelegateTuning', () => {
  it('丢弃未知后端与非法名字、去重，两边同名以 allowed 为准', () => {
    const t = sanitizeDelegateTuning({
      extraDenied: { claude: ['A', 'A', 'B', 'bad name', 3], pi: ['X'], codex: ['goals'] },
      allowed: { claude: ['B'], nope: ['Y'] },
    });
    expect(t).toEqual({ extraDenied: { claude: ['A'], codex: ['goals'] }, allowed: { claude: ['B'] } });
    expect(sanitizeDelegateTuning(null)).toEqual({ extraDenied: {}, allowed: {} });
  });

  it('禁用名单 = 默认 ∪ extraDenied − allowed；白名单 = 默认 ∪ allowed − extraDenied', () => {
    const t = sanitizeDelegateTuning({ extraDenied: { claude: ['New'], agy: ['search_web'] }, allowed: { claude: ['Skill'], agy: ['list_dir'] } });
    expect(tunedDenyList(['Skill', 'Workflow'], 'claude', t)).toEqual(['Workflow', 'New']);
    expect(tunedAllowList(['read_file', 'search_web'], 'agy', t)).toEqual(['read_file', 'list_dir']);
    expect(tunedDenyList(['x'], 'dsh', t)).toEqual(['x']);
  });
});

describe('各后端默认不变、覆盖生效', () => {
  it('Claude：子代理工具恒禁用，覆盖可增减其余', async () => {
    const disallowedOf = async () => {
      let disable: readonly string[] = [];
      const registry = {
        machine: 'local',
        list: async () => [{ type: 'claude', machine: 'local', label: 'Claude', icon: '', contractVersion: 1, available: true, capabilities: [] }],
        get: async () => ({
          machine: 'local',
          accounts: async () => [{ ref: { type: 'claude', accountId: 'default' }, label: 'default', loggedIn: true }],
          open: async (spec: { resources?: { tools?: { disable?: readonly string[] } } }) => {
            disable = spec.resources?.tools?.disable ?? [];
            throw new Error('stop');
          },
        }),
      } as unknown as Parameters<typeof createDelegateBackend>[0];
      const backend = await createDelegateBackend(registry, 'claude');
      await backend.run({ cwd: process.cwd(), prompt: 'p', signal: new AbortController().signal }).catch((e) => {
        if (!(e instanceof Error) || !e.message.includes('stop')) throw e;
      });
      return [...disable];
    };
    expect(await disallowedOf()).toEqual([...NATIVE_SUBAGENT_TOOLS, ...CLAUDE_DELEGATE_DISALLOWED_TOOLS]);
    setDelegateTuning({ extraDenied: { claude: ['Monitor'] }, allowed: { claude: ['Skill', NATIVE_SUBAGENT_TOOLS[0]] } });
    const got = await disallowedOf();
    expect(got).toContain('Monitor');
    expect(got).not.toContain('Skill');
    expect(got).toContain(NATIVE_SUBAGENT_TOOLS[0]);
  });

  it('agy：子代理工具表按覆盖放行，锁定工具不能被 deny 移除', () => {
    expect(agyAgentTools({
      spec: testSessionSpec('agy', 'delegate', { unattended: true, ephemeral: false }),
      resources: emptyResources({ tools: { unattended: true } }),
    })).toEqual([...AGY_DELEGATE_TOOLS]);
    expect(agyAgentTools({
      spec: testSessionSpec('agy', 'delegate', { unattended: true, ephemeral: false }),
      resources: emptyResources({
        tools: { unattended: true },
        tuning: { deny: ['search_web', 'run_command'], allow: ['schedule'] },
      }),
    })).toEqual(['read_file', 'write_file', 'edit_file', 'run_command', 'search_web', 'schedule']);
  });

  it('dsh：插件按覆盖增减（底线项不可放开）', () => {
    const out = disabledPlugins({}, { deny: ['tool-extra'], allow: ['tool-todo', DSH_DISABLED_PLUGINS[0]!] });
    expect(out).toContain('tool-extra');
    expect(out).not.toContain('tool-todo');
    expect(out).toContain(DSH_DISABLED_PLUGINS[0]!);
  });

  it('codex：deny 忽略锁定工具对应的功能开关（shell_tool / view_image），设置页视图一致', () => {
    const features = codexDisabledFeatures({ deny: ['shell_tool', 'view_image', 'custom_feat'], allow: ['goals', 'multi_agent'] });
    expect(features).not.toContain('shell_tool');
    expect(features).not.toContain('view_image');
    expect(features).not.toContain('goals');
    expect(features).toContain('multi_agent');
    expect(features).toContain('custom_feat');
    const view = delegateTuningView({ extraDenied: { codex: ['shell_tool', 'view_image', 'custom_feat'] }, allowed: { codex: ['goals'] } });
    expect(view.backends.codex.effective).not.toContain('shell_tool');
    expect(view.backends.codex.effective).not.toContain('view_image');
    expect(view.backends.codex.effective).not.toContain('goals');
    expect(view.backends.codex.effective).toContain('custom_feat');
  });

  it('codex：deny 传入原型继承属性名（constructor / toString / __proto__）不抛错，视图与驱动启动均正常', async () => {
    const names = ['constructor', 'toString', '__proto__'] as const;
    const t = sanitizeDelegateTuning({ extraDenied: { codex: [...names, 'shell_tool'] }, allowed: {} });
    expect(() => codexDisabledFeatures({ deny: [...names, 'shell_tool'] })).not.toThrow();
    const view = delegateTuningView(t);
    expect(view.backends.codex.effective).not.toContain('shell_tool');
    for (const n of names) {
      expect(view.backends.codex.effective).toContain(n);
    }
    const { createFakeCodexDriver, makeSpec, resolveWithHost } = await import('./engine/adapters/policyMatrix.fixture.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codex-proto-'));
    const fake = createFakeCodexDriver(dir);
    try {
      const { resources } = await resolveWithHost(dir, 'codex', 'delegate', { delegateTuning: t });
      const sess = await fake.driver.start(makeSpec(dir, 'delegate', { model: 'gpt-5.5', resources, unattended: true }), () => {});
      await sess.close();
      const args = fake.spawnArgs.at(-1) ?? [];
      expect(args).not.toContain('features.shell_tool=false');
      for (const n of names) {
        expect(args).toContain(`features.${n}=false`);
      }
    } finally {
      await fake.driver.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('codebuddy：settings.json 补上追加的、去掉可放开的、守住底线项，保留用户自己的', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'test-cb-tuning-'));
    try {
      const file = path.join(home, '.codebuddy', 'settings.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ permissions: { deny: ['Mine', 'CronCreate', 'Skill'] } }));
      setDelegateTuning({ extraDenied: { codebuddy: ['NewTool'] }, allowed: { codebuddy: ['CronCreate', 'Skill'] } });
      ensureCodeBuddySettings(home);
      const deny = (JSON.parse(fs.readFileSync(file, 'utf8')) as { permissions: { deny: string[] } }).permissions.deny;
      expect(deny).toContain('Mine');
      expect(deny).toContain('NewTool');
      expect(deny).not.toContain('CronCreate');
      expect(deny).toContain('Skill');
      expect(deny.length).toBe(CODEBUDDY_DENIED_TOOLS.length - 1 + 2);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('持久化与视图', () => {
  it('StateStore 读写 delegateTuning，视图给出默认与生效名单', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-tuning-state-'));
    try {
      const file = path.join(dir, 'state.json');
      const store = createStore(file);
      expect(store.getDelegateTuning()).toEqual({ extraDenied: {}, allowed: {} });
      store.setDelegateTuning({ extraDenied: { kirocli: ['web_fetch'] }, allowed: {} });
      await store.idle();
      expect(stores.track(new StateStore(file)).getDelegateTuning().extraDenied.kirocli).toEqual(["web_fetch"]);
      setDelegateTuning(store.getDelegateTuning());
      expect(getDelegateTuning().extraDenied.kirocli).toEqual(['web_fetch']);
      const view = delegateTuningView(store.getDelegateTuning());
      expect(view.backends.kirocli!.effective).toEqual([...KIROCLI_EXCLUDED_TOOLS, 'web_fetch']);
      expect(view.backends.agy!.kind).toBe('allow');
    } finally {
      await stores.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('守护：把各后端 defaults 全部放进 allowed 时，视图 effective 与新引擎适配器实际产物集合完全一致', async () => {
    const baseView = delegateTuningView({ extraDenied: {}, allowed: {} });
    const allAllowed = sanitizeDelegateTuning({
      extraDenied: {},
      allowed: {
        claude: [...baseView.backends.claude.defaults, ...NATIVE_SUBAGENT_TOOLS],
        codex: [...baseView.backends.codex.defaults],
        kirocli: [...baseView.backends.kirocli.defaults],
        codebuddy: [...baseView.backends.codebuddy.defaults],
        dsh: [...baseView.backends.dsh.defaults],
        agy: [...baseView.backends.agy.defaults, ...(HOST_BLOCKED_TOOLS_BY_ENGINE.agy ?? []), 'ask_question'],
      },
    });
    const view = delegateTuningView(allAllowed);
    const sorted = (xs: readonly string[]) => [...new Set(xs)].sort();

    // 每个后端都应返回 locked 数组
    for (const b of ['claude', 'codex', 'kirocli', 'codebuddy', 'dsh', 'agy'] as const) {
      expect(Array.isArray((view.backends[b] as { locked?: unknown }).locked), `${b} 应有 locked`).toBe(true);
    }

    // 1. Codex
    const codexActual = codexDisabledFeatures({ allow: allAllowed.allowed.codex });
    expect(sorted(view.backends.codex.effective)).toEqual(sorted(codexActual));

    // 2. Kiro CLI
    const kiroActual = (await kiroMeta(testDriverStart('kirocli', {
      sessionId: 's1',
      kind: 'delegate',
      cwd: process.cwd(),
      systemPrompt: '',
      unattended: true,
      ephemeral: false,
      account: { accountId: 'a1', home: os.tmpdir(), env: {} },
      resources: emptyResources({ tuning: { allow: allAllowed.allowed.kirocli } }),
    }))).kiro.customAgents[0]!.excludedTools;
    expect(sorted(view.backends.kirocli.effective)).toEqual(sorted(kiroActual));

    // 3. CodeBuddy
    const cbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-cb-guard-'));
    try {
      await codeBuddyArgs(cbDir, {}, '', undefined, { allow: allAllowed.allowed.codebuddy });
      const cbActual = (JSON.parse(fs.readFileSync(path.join(cbDir, 'settings.json'), 'utf8')) as { permissions: { deny: string[] } }).permissions.deny;
      expect(sorted(view.backends.codebuddy.effective)).toEqual(sorted(cbActual));
    } finally {
      fs.rmSync(cbDir, { recursive: true, force: true });
    }

    // 4. DSH
    const dshActual = disabledPlugins({}, { allow: allAllowed.allowed.dsh });
    expect(sorted(view.backends.dsh.effective)).toEqual(sorted(dshActual));

    // 5. Agy（allow 白名单：放进 HOST_BLOCKED_TOOLS / ask_question 也不得误报为生效）
    const agyActual = agyAgentTools({
      spec: testSessionSpec('agy', 'delegate', { unattended: true, ephemeral: false }),
      resources: emptyResources({ tools: { unattended: true }, tuning: { allow: allAllowed.allowed.agy } }),
    });
    expect(sorted(view.backends.agy.effective)).toEqual(sorted(agyActual));
    for (const blocked of [...(HOST_BLOCKED_TOOLS_BY_ENGINE.agy ?? []), 'ask_question']) {
      expect(view.backends.agy.effective).not.toContain(blocked);
    }

    // 6. Claude：delegateBackend.resourcesFor 在 CLAUDE_DELEGATE_DISALLOWED_TOOLS 之外固定追加 NATIVE_SUBAGENT_TOOLS
    setDelegateTuning(allAllowed);
    let claudeActual: readonly string[] = [];
    const registry = {
      machine: 'local',
      list: async () => [{ type: 'claude', machine: 'local', label: 'Claude', icon: '', contractVersion: 1, available: true, capabilities: [] }],
      get: async () => ({
        machine: 'local',
        accounts: async () => [{ ref: { type: 'claude', accountId: 'default' }, label: 'default', loggedIn: true }],
        open: async (spec: { resources?: { tools?: { disable?: readonly string[] } } }) => {
          claudeActual = spec.resources?.tools?.disable ?? [];
          throw new Error('stop');
        },
      }),
    } as unknown as Parameters<typeof createDelegateBackend>[0];
    const backend = await createDelegateBackend(registry, 'claude');
    await backend.run({ cwd: process.cwd(), prompt: 'p', signal: new AbortController().signal }).catch((e) => {
      if (!(e instanceof Error) || !e.message.includes('stop')) throw e;
    });
    expect(sorted(claudeActual)).toEqual(sorted([...NATIVE_SUBAGENT_TOOLS, ...view.backends.claude.effective]));
    expect(view.backends.claude.locked).toEqual([...NATIVE_SUBAGENT_TOOLS]);
  });
});

describe('探测版本记录（P2）', () => {
  it('首次见到记基线不提醒，版本变了才提醒，记录后消失', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-probe-state-'));
    try {
      const file = path.join(dir, 'state.json');
      const store = createStore(file);
      expect(store.delegateProbeStale({ codex: '0.172.0', agy: null }, 1)).toEqual([]);
      expect(store.delegateProbeStale({ codex: '0.173.0' }, 2)).toEqual([{ backend: 'codex', from: '0.172.0', to: '0.173.0' }]);
      store.recordDelegateProbe('codex', '0.173.0', 3);
      expect(store.delegateProbeStale({ codex: '0.173.0' }, 4)).toEqual([]);
      await store.idle();
      expect(stores.track(new StateStore(file)).state.delegateProbe).toEqual({ codex: { version: '0.173.0', at: 3 } });
    } finally {
      await stores.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('agent 接口 /api/delegate/agent/*', () => {
  it('agent 令牌可读写覆盖、记录探测版本；子代理状态带上版本变化', async ({ onTestFinished }) => {
    const { createHandler } = await import('./http.js');
    const http = await import('node:http');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-tuning-http-'));
    onTestFinished(async () => {
      await stores.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const store = createStore(path.join(dir, 'state.json'));
    let codexVersion = '0.172.0';
    let notified = 0;
    const AGENT = 'agent-token';
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0',
      webDist: null,
      authToken: 'main-token',
      agentToken: AGENT,
      store,
      manager: { notifySubagents: () => { notified++; }, subagentState: () => ({ config: { delegate: { default: null } }, accounts: [], routeFallbacks: {} }) },
      delegateVersions: async () => ({ codex: codexVersion, agy: null }),
    } as unknown as Parameters<typeof createHandler>[0]);
    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
    const u = `http://127.0.0.1:${port}`;
    const h = { 'x-cosyee-agent-token': AGENT, 'content-type': 'application/json' };
    try {
      expect((await fetch(`${u}/api/delegate/agent/tuning`, { headers: { 'x-cosyee-agent-token': 'bad' } })).status).toBe(403);
      const got = (await (await fetch(`${u}/api/delegate/agent/tuning`, { headers: h })).json()) as { data: ReturnType<typeof delegateTuningView> };
      expect(got.data.backends.claude!.effective).toEqual([...CLAUDE_DELEGATE_DISALLOWED_TOOLS]);
      const set = await fetch(`${u}/api/delegate/agent/tuning`, { method: 'POST', headers: h, body: JSON.stringify({ extraDenied: { codex: ['web_search'] }, allowed: {} }) });
      expect(set.status).toBe(200);
      expect(getDelegateTuning().extraDenied.codex).toEqual(['web_search']);
      expect(store.getDelegateTuning().extraDenied.codex).toEqual(['web_search']);

      // 子代理状态：第一次记基线，升级后提醒，探测记录后消失
      const sub = async () => (await (await fetch(`${u}/api/subagents`, { headers: { authorization: 'Bearer main-token', 'x-cosyee-token': 'main-token' } })).json()) as { probeStale?: unknown };
      expect((await sub()).probeStale).toBeUndefined();
      codexVersion = '0.173.0';
      expect((await sub()).probeStale).toEqual([{ backend: 'codex', from: '0.172.0', to: '0.173.0' }]);
      expect((await fetch(`${u}/api/delegate/agent/probe`, { method: 'POST', headers: h, body: JSON.stringify({ backend: 'agy' }) })).status).toBe(409);
      const pr = await fetch(`${u}/api/delegate/agent/probe`, { method: 'POST', headers: h, body: JSON.stringify({ backend: 'codex' }) });
      expect(pr.status).toBe(200);
      expect(notified).toBe(1);
      expect((await sub()).probeStale).toBeUndefined();
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });
});

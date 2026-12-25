import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeDelegateTuning, tunedAllowList, tunedDenyList } from '@cosyee/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { agyDelegateAgentContent, AGY_DELEGATE_AGENT_TOOLS } from './accounts/agy-env.js';
import { CODEBUDDY_DENIED_TOOLS, ensureCodeBuddySettings } from './accounts/codebuddy-env.js';
import { createDelegateBackend } from './engine/host/delegateBackend.js';
import { CLAUDE_DELEGATE_DISALLOWED_TOOLS } from './delegate/parse/claude.js';
import { codexDelegateFeatureArgs, DELEGATE_FEATURE_ARGS } from './delegate/codexAppServer.js';
import { DSH_DISABLED_PLUGINS, renderDshPatch } from './delegate/dshPatch.js';
import { kirocliAgent } from './delegate/kirocliAcp.js';
import { KIROCLI_EXCLUDED_TOOLS } from './delegate/parse/kirocli.js';
import { NATIVE_SUBAGENT_TOOLS } from './delegate/mcp.js';
import { getDelegateTuning, setDelegateTuning } from './delegate/tuning.js';
import { delegateTuningView } from './delegate/tuningView.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';

const stores = new TestStores();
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

  it('codex：只调功能开关，固定参数保留', () => {
    expect(codexDelegateFeatureArgs()).toEqual([...DELEGATE_FEATURE_ARGS]);
    const args = codexDelegateFeatureArgs(sanitizeDelegateTuning({ extraDenied: { codex: ['web_search'] }, allowed: { codex: ['goals'] } }));
    expect(args).toContain('features.web_search=false');
    expect(args).not.toContain('features.goals=false');
    // 原生子代理禁用项由 CodexProc 按版本加在最后，不归覆盖名单管
    expect(args.some(a => /^(features\.multi_agent_v2|agents)\b/.test(a))).toBe(false);
    expect(args).toContain('skills.bundled.enabled=false');
  });

  it('agy：子代理工具表按覆盖增减', () => {
    expect(agyDelegateAgentContent()).toContain(`tools: [${AGY_DELEGATE_AGENT_TOOLS.join(', ')}]`);
    setDelegateTuning({ extraDenied: { agy: ['search_web'] }, allowed: { agy: ['list_dir'] } });
    expect(agyDelegateAgentContent()).toContain('tools: [read_file, write_file, edit_file, run_command, list_dir]');
  });

  it('dsh / kirocli：插件与排除工具按覆盖增减', () => {
    setDelegateTuning({ extraDenied: { dsh: ['tool-extra'], kirocli: ['web_fetch'] }, allowed: { dsh: [DSH_DISABLED_PLUGINS[0]!], kirocli: ['delegate'] } });
    const patch = renderDshPatch();
    expect(patch).toContain('- id: tool-extra\n  disabled: true');
    expect(patch).not.toContain(`- id: ${DSH_DISABLED_PLUGINS[0]}\n`);
    const ex = kirocliAgent('P', 'auto').excludedTools as string[];
    expect(ex).toContain('web_fetch');
    expect(ex).not.toContain('delegate');
    expect(ex).toHaveLength(KIROCLI_EXCLUDED_TOOLS.length);
  });

  it('codebuddy：settings.json 补上追加的、去掉放开的，保留用户自己的', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'test-cb-tuning-'));
    try {
      const file = path.join(home, '.codebuddy', 'settings.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ permissions: { deny: ['Mine', 'Skill'] } }));
      setDelegateTuning({ extraDenied: { codebuddy: ['NewTool'] }, allowed: { codebuddy: ['Skill'] } });
      ensureCodeBuddySettings(home);
      const deny = (JSON.parse(fs.readFileSync(file, 'utf8')) as { permissions: { deny: string[] } }).permissions.deny;
      expect(deny).toContain('Mine');
      expect(deny).toContain('NewTool');
      expect(deny).not.toContain('Skill');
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
      const store = stores.track(new StateStore(file));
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
});

describe('探测版本记录（P2）', () => {
  it('首次见到记基线不提醒，版本变了才提醒，记录后消失', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-probe-state-'));
    try {
      const file = path.join(dir, 'state.json');
      const store = stores.track(new StateStore(file));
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
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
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

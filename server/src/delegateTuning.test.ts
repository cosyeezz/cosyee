import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeDelegateTuning, tunedAllowList, tunedDenyList } from '@cosyee/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { agyDelegateAgentContent, AGY_DELEGATE_AGENT_TOOLS } from './accounts/agy-env.js';
import { CODEBUDDY_DENIED_TOOLS, ensureCodeBuddySettings } from './accounts/codebuddy-env.js';
import { buildClaudeDelegateArgs, CLAUDE_DELEGATE_DISALLOWED_TOOLS } from './delegate/claudeBackend.js';
import { codexDelegateFeatureArgs, DELEGATE_FEATURE_ARGS } from './delegate/codexAppServer.js';
import { DSH_DISABLED_PLUGINS, renderDshPatch } from './delegate/dshPatch.js';
import { kirocliAgent, KIROCLI_EXCLUDED_TOOLS } from './delegate/kirocliAcp.js';
import { NATIVE_SUBAGENT_TOOLS } from './delegate/mcp.js';
import { getDelegateTuning, setDelegateTuning } from './delegate/tuning.js';
import { delegateTuningView } from './delegate/tuningView.js';
import { StateStore } from './workspaces.js';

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
  it('Claude：子代理工具恒禁用，覆盖可增减其余', () => {
    const disallowedOf = () => {
      const a = buildClaudeDelegateArgs({ sessionId: 's', systemPrompt: 'p' }, 'claude');
      return a[a.indexOf('--disallowedTools') + 1]!.split(',');
    };
    expect(disallowedOf()).toEqual([...NATIVE_SUBAGENT_TOOLS, ...CLAUDE_DELEGATE_DISALLOWED_TOOLS]);
    setDelegateTuning({ extraDenied: { claude: ['Monitor'] }, allowed: { claude: ['Skill', NATIVE_SUBAGENT_TOOLS[0]] } });
    const got = disallowedOf();
    expect(got).toContain('Monitor');
    expect(got).not.toContain('Skill');
    expect(got).toContain(NATIVE_SUBAGENT_TOOLS[0]);
  });

  it('codex：只调功能开关，固定参数保留', () => {
    expect(codexDelegateFeatureArgs()).toEqual([...DELEGATE_FEATURE_ARGS]);
    const args = codexDelegateFeatureArgs(sanitizeDelegateTuning({ extraDenied: { codex: ['web_search'] }, allowed: { codex: ['goals'] } }));
    expect(args).toContain('features.web_search=false');
    expect(args).not.toContain('features.goals=false');
    expect(args).toContain('features.multi_agent_v2.max_concurrent_threads_per_session=1');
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
      const store = new StateStore(file);
      expect(store.getDelegateTuning()).toEqual({ extraDenied: {}, allowed: {} });
      store.setDelegateTuning({ extraDenied: { kirocli: ['web_fetch'] }, allowed: {} });
      await store.idle();
      expect(new StateStore(file).getDelegateTuning().extraDenied.kirocli).toEqual(["web_fetch"]);
      setDelegateTuning(store.getDelegateTuning());
      expect(getDelegateTuning().extraDenied.kirocli).toEqual(['web_fetch']);
      const view = delegateTuningView(store.getDelegateTuning());
      expect(view.backends.kirocli!.effective).toEqual([...KIROCLI_EXCLUDED_TOOLS, 'web_fetch']);
      expect(view.backends.agy!.kind).toBe('allow');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

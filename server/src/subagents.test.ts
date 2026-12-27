// 子代理配置、迁移、权限 deny、固定委派（不退回原生）、settings.json 隔离与并发串行化测试。
// 全程使用临时目录与 mock，绝不触碰真实 ~/.claude 或 ~/.cosyee。
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { ToolProfiles } from './toolProfiles.js';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { stubFixtureHome } from '../test-setup/fixture-home.js';
import { TestStores } from '../test-setup/state-stores.js';
import { DEFAULT_SUBAGENTS, type DelegateEffort, type SubagentConfig } from '@cosyee/shared';
import type { DelegateBackend } from './delegate/backend.js';
import { DELEGATE_TOOL_NAMES } from './delegate/mcp.js';
import { createHandler, type HttpDeps } from './http.js';
import { Manager } from './claude/manager.js';
import { DotState } from './state.js';
import { testSessions } from './session/sessionFixture.js';
import { StateStore, Workspaces, migrateSubagents, parseSubagents, sanitizeSubagents } from './workspaces.js';
import { testDual, testSessionStore } from './engine/testing/testDual.js';

const stores = new TestStores();
const temps: string[] = [];
function mkTmp(prefix = 'cosyee-subagents-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  stubFixtureHome(dir);
  return dir;
}

afterEach(async () => {
  try { await stores.close(); } finally {
    vi.unstubAllEnvs();
    while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

const routeOf = (
  backend: 'claude' | 'agy',
  model: string | null = null,
  effort: DelegateEffort | null = null,
) => ({ backend, group: backend, model, effort });

const delegateCfg = (backend: 'claude' | 'agy'): SubagentConfig =>
  ({ ...structuredClone(DEFAULT_SUBAGENTS), delegate: { ...structuredClone(DEFAULT_SUBAGENTS.delegate), default: routeOf(backend) } });

describe('StateStore 老配置迁移与健壮性', () => {
  it('只有 agentModels：旧原生模型设置被丢弃，不丢其它状态', async () => {
    const dir = mkTmp();
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        workspaces: [{ path: dir, name: 'ws' }],
        current: dir,
        disabledTools: ['NotebookEdit'],
        disabledAgents: ['Explore'],
        agentModels: {
          claude: { model: 'opus', effort: 'high' },
          agy: { model: 'gemini-4-neon', effort: 'low' },
        },
      }),
    );

    const store = stores.track(new StateStore(file));
    expect(store.state.subagents).toEqual(structuredClone(DEFAULT_SUBAGENTS));
    // 其它用户数据完整保留
    expect(store.state.workspaces).toEqual([{ path: dir, name: 'ws' }]);
    expect(store.state.current).toBe(dir);
    expect(store.state.disabledTools).toEqual(['NotebookEdit']);
    expect(store.state.disabledAgents).toEqual(['Explore']);

    // 落盘后再次启动：幂等且不再含旧字段
    store.save();
    await store.idle();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(saved.subagents).toEqual(store.state.subagents);
    expect(saved.agentModels).toBeUndefined();
    expect(saved.nativeAgents).toBeUndefined();

    await stores.close();
    const reloaded = stores.track(new StateStore(file));
    await reloaded.load();
    expect(reloaded.state.subagents).toEqual(store.state.subagents);
  });

  it('出厂预设迁移：只补缺少的键、保留已有路线、只跑一次（删掉后不再补回）', async () => {
    const dir = mkTmp();
    const file = path.join(dir, 'presets.json');
    const customResearch = { backend: 'agy', group: 'agy', model: 'gemini-4-neon', effort: 'low' } as const;
    fs.writeFileSync(
      file,
      JSON.stringify({
        toolProfiles: {
          p0: {
            subagents: {
              mode: 'delegate',
              native: { model: 'sonnet', effort: 'medium', agents: { Explore: { model: 'opus', effort: 'low' } } },
              delegate: {
                default: routeOf('claude'),
                agents: { research: customResearch, custom: routeOf('agy', 'gemini-4-pro', 'high') },
              },
            },
            disabledTools: [],
            disabledAgents: { native: [], delegate: [] },
          },
        },
        currentProfile: 'p0',
      }),
    );

    const store = stores.track(new StateStore(file));
    expect(store.state.subagentPresets).toBe(2);
    const p0 = store.state.toolProfiles.p0!.subagents;
    // 已有的键保持原样，缺少的键补齐；旧 native 字段被丢弃
    expect('native' in p0).toBe(false);
    expect('mode' in p0).toBe(false);
    expect(p0.delegate.agents).toEqual({
      research: customResearch,
      custom: routeOf('agy', 'gemini-4-pro', 'high'),
      verify: { backend: 'claude', group: 'claude', model: 'haiku', effort: 'high' },
      implement: { backend: 'claude', group: 'claude', model: 'sonnet', effort: 'high' },
      'ui-review': { backend: 'claude', group: 'claude', model: 'opus', effort: 'high' },
    });
    // 删除一条预设并落盘后，再次加载不会补回
    delete p0.delegate.agents!.verify;
    store.state.subagents = structuredClone(p0);
    store.save();
    await stores.close();

    const reloaded = stores.track(new StateStore(file));
    expect(reloaded.state.subagentPresets).toBe(2);
    expect(reloaded.state.toolProfiles.p0!.subagents.delegate.agents?.verify).toBeUndefined();
    expect(reloaded.state.toolProfiles.p0!.subagents.delegate.agents?.implement).toEqual({
      backend: 'claude',
      group: 'claude',
      model: 'sonnet',
      effort: 'high',
    });
  });

  it('预设迁移 v1 -> v2：仅补齐缺失的 ui-review，保留自定义路线与已删旧预设，版本号升为 2', async () => {
    const dir = mkTmp();
    // 新建空状态默认版本 2 且包含 ui-review
    const fresh = stores.track(new StateStore(path.join(dir, 'fresh.json')));
    await fresh.load();
    expect(fresh.state.subagentPresets).toBe(2);
    expect(fresh.state.subagents.delegate.agents?.['ui-review']).toEqual({
      backend: 'claude',
      group: 'claude',
      model: 'opus',
      effort: 'high',
    });

    // 老状态 presets=1：p0 有自定义 research 且删掉了 verify/Plan；p1 已手配 ui-review 与旧的自定义键
    const file = path.join(mkTmp(), 'v1.json');
    const customResearch = { backend: 'agy', group: 'agy', model: 'gemini-4-neon', effort: 'low' } as const;
    const customUiReview = { backend: 'agy', group: 'agy', model: 'gemini-4-pro', effort: 'medium' } as const;
    fs.writeFileSync(
      file,
      JSON.stringify({
        subagentPresets: 1,
        toolProfiles: {
          p0: {
            subagents: {
              mode: 'delegate',
              native: { model: 'sonnet', effort: 'medium', agents: { Explore: { model: 'haiku', effort: 'xhigh' } } },
              delegate: {
                default: routeOf('claude'),
                agents: { research: customResearch },
              },
            },
            disabledTools: [],
            disabledAgents: { native: [], delegate: [] },
          },
          p1: {
            subagents: {
              mode: 'delegate',
              native: { model: 'sonnet', effort: 'medium' },
              delegate: {
                default: routeOf('claude'),
                agents: { 'ui-review': customUiReview },
              },
            },
            disabledTools: [],
            disabledAgents: { native: [], delegate: [] },
          },
        },
        currentProfile: 'p0',
      }),
    );

    const store = stores.track(new StateStore(file));
    expect(store.state.subagentPresets).toBe(2);
    const p0 = store.state.toolProfiles.p0!.subagents;
    // p0：补上 ui-review，research 不变，已删的 verify / implement / Plan 不补回
    expect('native' in p0).toBe(false);
    expect(p0.delegate.agents).toEqual({
      research: customResearch,
      'ui-review': { backend: 'claude', group: 'claude', model: 'opus', effort: 'high' },
    });
    expect(store.state.subagents.delegate.agents).toEqual(p0.delegate.agents);

    // p1：已手配的 ui-review 不被覆盖
    expect(store.state.toolProfiles.p1!.subagents.delegate.agents).toEqual({
      'ui-review': customUiReview,
    });

    // 落盘后删掉 ui-review 再重载：版本已是 2，不再补回
    delete p0.delegate.agents!['ui-review'];
    store.state.subagents = structuredClone(p0);
    store.save();
    await stores.close();

    const reloaded = stores.track(new StateStore(file));
    expect(reloaded.state.subagentPresets).toBe(2);
    expect(reloaded.state.toolProfiles.p0!.subagents.delegate.agents?.['ui-review']).toBeUndefined();
    expect(reloaded.state.toolProfiles.p1!.subagents.delegate.agents?.['ui-review']).toEqual(customUiReview);
  });

  it('旧 state.json 自动迁移出 toolProfiles，已有 toolProfiles 时保留并镜像到旧字段', async () => {
    const dir = mkTmp();
    const legacyFile = path.join(dir, 'legacy.json');
    fs.writeFileSync(
      legacyFile,
      JSON.stringify({
        disabledTools: ['NotebookEdit'],
        disabledAgents: ['Explore'],
        subagents: delegateCfg('claude'),
      }),
    );
    const s1 = stores.track(new StateStore(legacyFile));
    expect(s1.state.currentProfile).toBe('p0');
    expect(s1.state.legacyProfile).toBeNull();
    expect(s1.state.sessionProfiles).toEqual({});
    expect(s1.state.toolProfiles.p0).toEqual({
      subagents: delegateCfg('claude'),
      disabledTools: ['NotebookEdit'],
      disabledAgents: ['Explore'],
    });

    // 已有 toolProfiles：清理非法项与悬空引用，并把 currentProfile 镜像回旧平铺字段
    const v2File = path.join(mkTmp(), 'v2.json');
    const sid = '11111111-1111-4111-8111-111111111111';
    fs.writeFileSync(
      v2File,
      JSON.stringify({
        disabledTools: ['StaleMirror'],
        toolProfiles: {
          p0: { subagents: delegateCfg('agy'), disabledTools: ['NotebookEdit', 'bad tool'], disabledAgents: ['Explore', 'bad(agent)'] },
          p1: { subagents: delegateCfg('claude'), disabledTools: ['LSP'], disabledAgents: { native: ['Explore'], delegate: ['Plan'] } },
        },
        currentProfile: 'p1',
        legacyProfile: 'p0',
        sessionProfiles: { [sid]: 'p0', ghost: 'missing' },
      }),
    );
    const s2 = stores.track(new StateStore(v2File));
    expect(s2.state.currentProfile).toBe('p1');
    expect(s2.state.legacyProfile).toBe('p0');
    expect(s2.state.sessionProfiles).toEqual({ [sid]: 'p0' });
    expect(s2.state.toolProfiles.p0?.disabledTools).toEqual(['NotebookEdit']);
    expect(s2.state.toolProfiles.p0?.disabledAgents).toEqual(['Explore']);
    expect(s2.state.toolProfiles.p1?.disabledAgents).toEqual(['Plan']);
    expect(s2.state.disabledTools).toEqual(['LSP']);
    expect(s2.state.disabledAgents).toEqual(['Plan']);
    expect(s2.state.subagents).toEqual(delegateCfg('claude'));
  });

  it('加载 state.json 时从 disabledTools 与 toolProfiles 中剔除锁定工具', () => {
    const dir = mkTmp();
    const legacyFile = path.join(dir, 'locked-legacy.json');
    fs.writeFileSync(
      legacyFile,
      JSON.stringify({
        disabledTools: ['Bash', 'WebFetch', 'NotebookEdit', 'mcp__cosyee__delegate'],
      }),
    );
    const s1 = stores.track(new StateStore(legacyFile));
    expect(s1.state.disabledTools).toEqual(['NotebookEdit']);
    expect(s1.state.toolProfiles.p0?.disabledTools).toEqual(['NotebookEdit']);

    const v2File = path.join(mkTmp(), 'locked-profiles.json');
    fs.writeFileSync(
      v2File,
      JSON.stringify({
        disabledTools: ['Read', 'LSP'],
        toolProfiles: {
          p0: { subagents: delegateCfg('claude'), disabledTools: ['Bash', 'Read', 'NotebookEdit', 'mcp__cosyee__delegate'], disabledAgents: [] },
          p1: { subagents: delegateCfg('claude'), disabledTools: ['WebSearch', 'Glob', 'LSP', 'TodoWrite'], disabledAgents: [] },
        },
        currentProfile: 'p1',
      }),
    );
    const s2 = stores.track(new StateStore(v2File));
    expect(s2.state.toolProfiles.p0?.disabledTools).toEqual(['NotebookEdit']);
    expect(s2.state.toolProfiles.p1?.disabledTools).toEqual(['LSP', 'TodoWrite']);
    expect(s2.state.disabledTools).toEqual(['LSP', 'TodoWrite']);
  });

  it('只有旧 nativeAgents：有 agy 账号时迁移出 agy 默认路线，无账号时为空委派配置（不再有 native 模式）', async () => {
    const dir = mkTmp();
    const f1 = path.join(dir, 's1.json');
    fs.writeFileSync(
      f1,
      JSON.stringify({
        nativeAgents: false,
        agyAccounts: { list: [{ id: 'agy1', label: 'A', dir: path.join(dir, 'agy1'), createdAt: 1 }], active: 'agy1' },
      }),
    );
    const s1 = stores.track(new StateStore(f1));
    expect(s1.state.subagents).toEqual(delegateCfg('agy'));
    await stores.close();
    expect(stores.track(new StateStore(f1)).state.delegateDefaultAccounts.agy).toBe('agy1');

    for (const nativeAgents of [true, false]) {
      const file = path.join(mkTmp(), 'state.json');
      fs.writeFileSync(file, JSON.stringify({ nativeAgents }));
      const store = stores.track(new StateStore(file));
      await store.load();
      expect(store.state.subagents).toEqual(structuredClone(DEFAULT_SUBAGENTS));
    }
  });

  it('agentModels 与 nativeAgents 同时存在时，只迁移旧 agy 路线，旧原生模型设置丢弃', () => {
    // nativeAgents=false（启用 agy）且有 agy 账号，建 agy 默认路线；旧 agentModels.claude 不再进入配置
    expect(
      migrateSubagents({
        nativeAgents: false,
        agyAccounts: { list: [{ id: 'agy1', label: 'A', dir: '/tmp/agy1', createdAt: 1 }], active: 'agy1' },
        agentModels: { claude: { model: 'haiku', effort: 'xhigh' } },
      }),
    ).toEqual({
      delegate: { default: { backend: 'agy', group: 'agy', model: null, effort: null } },
    });

    // nativeAgents=true：不生成 delegate 路线
    expect(
      migrateSubagents({
        nativeAgents: true,
        agentModels: { agy: { model: 'provider/model:tag', effort: 'max' } },
      }),
    ).toEqual({
      delegate: { default: null },
    });
  });

  it('字段缺失、类型错误、损坏 JSON、顶层数组均安全降级为默认值且不抛错', () => {
    // 部分字段缺失：合法字段保留，缺失/非法字段落回默认
    expect(
      migrateSubagents({
        nativeAgents: 'false', // 非布尔，按非 false 处理 -> native
        agentModels: {
          claude: { model: 'opus' }, // 缺 effort
          agy: { model: 'bad model with space', effort: 'high' },
        },
      }),
    ).toEqual({
      delegate: { default: null },
    });

    // 损坏 JSON / 顶层数组 / 顶层原始值
    for (const [name, content] of [
      ['corrupt.json', '{bad json!!!'],
      ['array.json', '[{"subagents": {"mode": "delegate"}}]'],
      ['null.json', 'null'],
      ['string.json', '"hello"'],
    ]) {
      const dir = mkTmp();
      const f = path.join(dir, name);
      fs.writeFileSync(f, content);
      const before = new Map(fs.readdirSync(dir).map(n => [n, fs.readFileSync(path.join(dir, n))] as const));
      const store = stores.track(new StateStore(f));
      expect(store.state.subagents).toEqual(DEFAULT_SUBAGENTS);
      expect(() => store.accountDb).toThrow('账号库未成功加载或已关闭');
      // 默认视图仅是拒绝加载后的回退：原件不变，除损坏 JSON 的恢复副本外不得留下迁移文件。
      for (const [n, bytes] of before) expect(fs.readFileSync(path.join(dir, n))).toEqual(bytes);
      for (const n of fs.readdirSync(dir)) {
        if (before.has(n)) continue;
        expect(name).toBe('corrupt.json');
        expect(n).toMatch(/^corrupt\.json\.corrupt-\d+$/);
        expect(fs.readFileSync(path.join(dir, n))).toEqual(before.get(name));
      }
    }
  });

  it('已有 subagents 时不覆盖新配置，即使旧字段仍残留在文件中', async () => {
    const dir = mkTmp();
    const file = path.join(dir, 'state.json');
    const current: SubagentConfig = {
      delegate: {
        default: routeOf('claude', 'opus', 'max'),
        agents: { ...structuredClone(DEFAULT_SUBAGENTS.delegate.agents), Explore: routeOf('agy', 'gemini-4-neon', 'medium') },
      },
    };
    fs.writeFileSync(
      file,
      JSON.stringify({
        nativeAgents: false,
        agentModels: { claude: { model: 'sonnet', effort: 'high' }, agy: { model: 'old-model', effort: 'low' } },
        // 旧客户端字段仍残留在 subagents 里：不得覆盖有效的 delegate 配置
        subagents: {
          ...current,
          mode: 'native',
          native: { model: 'haiku', effort: 'low', agents: { Explore: { model: 'haiku', effort: null } } },
        },
      }),
    );

    const s1 = stores.track(new StateStore(file));
    expect(s1.state.subagents).toEqual(current);
    // 未修改重启也幂等
    await stores.close();
    const s2 = stores.track(new StateStore(file));
    expect(s2.state.subagents).toEqual(current);
  });

  it('parseSubagents 与 sanitizeSubagents 拒绝非法类型/超长模型名并剥离多余字段', () => {
    const base = delegateCfg('claude');
    expect(parseSubagents({ ...base, extra: 'ignored' })).toEqual(base);
    expect((parseSubagents({ ...base, extra: 'ignored' }) as Record<string, unknown> | null)?.extra).toBeUndefined();
    expect(parseSubagents([])).toBeNull();
    expect(parseSubagents('claude')).toBeNull();
    expect(parseSubagents({ ...base, mode: 123 })).toBeNull();
    // 旧 mode='native' 写请求拒绝（避免旧全量表单重置现有 delegate 配置 / hiddenAgents）；旧 delegate 请求兼容
    expect(parseSubagents({ ...base, mode: 'native', native: [] })).toBeNull();
    expect(parseSubagents({ ...base, mode: 'native' })).toBeNull();
    expect(parseSubagents({ ...base, mode: 'delegate', native: { model: 'opus', effort: 'high' } })).toEqual(base);
    expect(parseSubagents({ ...base, delegate: null })).toBeNull();
    expect(parseSubagents({ ...base, delegate: 'x' })).toBeNull();
    expect(parseSubagents({ ...base, delegate: { default: { backend: 'unknown', accountId: 'default', model: null, effort: null } } })).toBeNull();
    expect(parseSubagents({ ...base, delegate: { default: { backend: 'claude', accountId: 'bad id!', model: null, effort: null } } })).toBeNull();
    expect(parseSubagents({ ...base, delegate: { default: null, agents: [] } })).toBeNull();
    expect(
      parseSubagents({ ...base, delegate: { default: { backend: 'agy', group: 'agy', model: 'a'.repeat(120), effort: null } } }),
    ).not.toBeNull();
    expect(
      sanitizeSubagents({
        mode: 'delegate',
        native: { model: 'opus', effort: 'high' },
        delegate: { default: { backend: 'agy', group: 'agy', model: 'a'.repeat(121), effort: 'high' } },
      }).delegate.default,
    ).toEqual({
      backend: 'agy',
      group: 'agy',
      model: null,
      effort: 'high',
    });
  });

  it('StateStore 并发快速多次 save 不会损坏 state.json 且最终落盘为最新状态', async () => {
    const dir = mkTmp();
    const file = path.join(dir, 'state.json');
    const store = stores.track(new StateStore(file));
    const cfgs: SubagentConfig[] = [
      delegateCfg('claude'),
      delegateCfg('agy'),
      delegateCfg('agy'),
      delegateCfg('claude'),
      delegateCfg('agy'),
      delegateCfg('agy'),
      delegateCfg('claude'),
    ];
    for (const c of cfgs) {
      store.state.subagents = c;
      store.save();
    }
    await store.idle();
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { subagents: SubagentConfig };
    expect(raw.subagents.delegate.default?.backend).toBe('claude');
    // 临时文件应全部清理干净
    const leftTmp = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
    expect(leftTmp).toEqual([]);
  });
});

describe('固定委派：委派后端不可用时也不退回原生', () => {
  function makeBackend(id: 'claude' | 'agy', isAvailable: () => boolean): DelegateBackend {
    return {
      id,
      label: id,
      available: isAvailable,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async () => ({ sessionId: 's1', response: '', toolCalls: 0, stopReason: 'end_turn' }),
    };
  }

  it('默认路线后端不可用时状态报告路线原因，后端恢复可用后路线变可用；没有 effective/fallbackReason', async () => {
    const dir = mkTmp();
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    const sessions = testSessions(dots);
    onTestFinished(() => sessions.transcripts.titles.close());
    let claudeAvail = false;
    let agyAvail = false;

    const manager = new Manager({ sessionStore: testSessionStore(),
      dual: testDual(),
      dots,
      sessions,
      delegateBackends: {
        claude: makeBackend('claude', () => claudeAvail),
        agy: makeBackend('agy', () => agyAvail),
      },
      tools: {
        get: () => store.state.disabledTools,
        set: (names) => {
          store.state.disabledTools = [...names];
          store.save();
        },
        agents: () => store.state.disabledAgents,
        setAgents: (names) => {
          store.state.disabledAgents = [...names];
          store.save();
        },
      },
      subagents: {
        get: () => store.state.subagents,
        set: (c) => {
          store.state.subagents = structuredClone(c);
          store.save();
        },
      },
    });

    // 1. 切到 claude 默认路线，但 claude 后端不可用 -> 仍保持固定委派，routeStatus 报告原因
    const { state: s1 } = await manager.applyToolProfile({ subagents: delegateCfg('claude') }, 'live');
    expect(s1.config.delegate.default?.backend).toBe('claude');
    expect('effective' in s1).toBe(false);
    expect('fallbackReason' in s1).toBe(false);
    expect(s1.routeStatus?.default?.ok).toBe(false);
    expect(s1.routeStatus?.default?.reason).toBeTruthy();

    // 2. claude 后端恢复可用 -> routeStatus 变为可用
    claudeAvail = true;
    const s2 = manager.subagentState();
    expect(s2.routeStatus?.default?.ok).toBe(true);
    expect(s2.routeStatus?.default?.reason).toBeUndefined();

    // 3. 切到 agy 默认路线，但 agy 不可用 -> 不改变默认路线，也不误用 claude
    const { state: s3 } = await manager.applyToolProfile({ subagents: delegateCfg('agy') }, 'live');
    expect(s3.config.delegate.default?.backend).toBe('agy');
    expect(s3.routeStatus?.default?.ok).toBe(false);
    expect(s3.routeStatus?.default?.reason).toBeTruthy();

    // 4. agy 恢复可用
    agyAvail = true;
    const s4 = manager.subagentState();
    expect(s4.routeStatus?.default?.ok).toBe(true);

    // 5. mcp__cosyee__delegate 已锁定，不能经接口停用
    await expect(manager.applyToolProfile({ tools: { mcp__cosyee__delegate: false } }, 'live')).rejects.toMatchObject({ status: 400 });
    expect(store.state.disabledTools).toEqual([]);

    await store.idle();
  });
});

describe('POST /api/tool-profile', () => {
  function setup() {
    const dir = mkTmp();
    const file = path.join(dir, 'state.json');
    const store = stores.track(new StateStore(file));
    const dots = new DotState(store);
    const sessions = testSessions(dots);
    onTestFinished(() => sessions.transcripts.titles.close());
    const profiles = new ToolProfiles(store.state, () => store.save());
    const manager = new Manager({
      sessionStore: testSessionStore(), dual: testDual(), dots, sessions, toolProfiles: profiles,
      tools: {
        get: () => store.state.disabledTools, set: names => { store.state.disabledTools = [...names]; },
        agents: () => store.state.disabledAgents, setAgents: names => { store.state.disabledAgents = [...names]; },
      },
      subagents: { get: () => store.state.subagents, set: c => { store.state.subagents = structuredClone(c); } },
    });
    const send = vi.fn();
    manager.addClient({ send });
    function runner(id: string) {
      const r = manager['createRunner'](id, dir, false, { model: 'sonnet', effort: 'medium' }, false);
      Object.defineProperty(r, 'alive', { get: () => true });
      manager['runners'].set(id, r);
      return vi.spyOn(r, 'liveApply').mockImplementation(async (_, pid) => { r.profileId = pid; });
    }
    const handler = createHandler({
      port: () => 12345,
      version: '0.0.0-test',
      webDist: null,
      workspaces: new Workspaces(store),
      sessions,
      manager,
      usage: { get: async () => null },
      store,
      previews: {} as HttpDeps['previews'],
      pins: {} as HttpDeps['pins'],
      trash: {} as HttpDeps['trash'],
      pricing: { table: () => ({ source: 'builtin', updatedAt: '', fetchedAt: 0, models: [] }) },
    });

    async function request(url: string, body?: string) {
      const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {
        url, method: body === undefined ? 'GET' : 'POST', headers: { host: '127.0.0.1:12345', 'content-type': 'application/json' },
      }) as unknown as IncomingMessage;
      let status = 0, data = '';
      const res = { writeHead: (s: number) => { status = s; }, end: (s: string) => { data = s; } } as unknown as ServerResponse;
      await handler(req, res);
      return { status, body: JSON.parse(data) };
    }
    const post = (body: unknown, url = '/api/tool-profile') => request(url, JSON.stringify(body));
    const live = (patch: unknown) => post({ patch, apply: 'live' });
    const disk = async () => { await store.idle(); return JSON.parse(fs.readFileSync(file, 'utf8')); };
    return { request, post, live, disk, profiles, runner, send, dir, manager };
  }

  it('旧写入口均返回 404，不提交配置', async () => {
    const { post, profiles } = setup();
    const commit = vi.spyOn(profiles, 'commit');
    expect((await post({ name: 'LSP', enabled: false }, '/api/tools')).status).toBe(404);
    expect((await post({ name: 'Plan', enabled: false }, '/api/agents')).status).toBe(404);
    expect((await post(delegateCfg('agy'), '/api/subagents?cwd=test')).status).toBe(404);
    expect(commit).not.toHaveBeenCalled();
  });

  it('范围、补丁、工具锁、智能体和路线校验失败不提交、不广播', async () => {
    const { request, post, live, profiles, send } = setup();
    const commit = vi.spyOn(profiles, 'commit');
    expect((await request('/api/tool-profile', '{bad json')).status).toBe(400);
    expect((await request('/api/tool-profile', '')).status).toBe(400);
    expect((await live({ subagents: { hiddenAgents: ['x'.repeat(1024 * 1024)] } })).status).toBe(413);
    for (const body of [
      { apply: 'bad', patch: {} }, { apply: 'session', patch: {} },
      { apply: 'session', sessionId: '../evil', patch: {} }, { apply: 'new', sessionId: 1, patch: {} },
      { apply: 'live', cwd: {}, patch: {} }, { apply: 'live', cwd: 4, patch: {} },
    ]) expect((await post(body)).status).toBe(400);
    for (const patch of [
      null, [], { tools: null }, { tools: { 'a b': false } }, { tools: { mcp__bad: true } }, { tools: { LSP: 1 } },
      { tools: { invoke_subagent: false } }, { agents: { 'bad(name)': false } }, { agents: { 'a b': true } },
      { agents: { Plan: 'no' } }, { agents: { bad: { Plan: true } } }, { subagents: {} },
      { agents: { native: { Explore: false } } }, { agents: { delegate: { Plan: false } } },
      { tools: { NotebookEdit: false }, agents: { native: {}, delegate: { Plan: false } } },
      { subagents: { ...delegateCfg('agy'), mode: 'native' } }, { subagents: { delegate: { default: { backend: 'bad' } } } },
    ]) expect((await live(patch)).status, JSON.stringify(patch)).toBe(400);
    for (const name of ['Bash', 'Read', 'WebFetch', ...DELEGATE_TOOL_NAMES]) {
      const r = await live({ tools: { NotebookEdit: false, [name]: false } });
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/锁定|辅助工具/);
    }
    expect(commit).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ t: 'subagents.changed' }));
  });

  it('cwd 只参与项目智能体解析，委派覆写与开关写入全局快照，不修改项目设置', async () => {
    const { post, live, disk, dir } = setup();
    const cwd = path.join(dir, 'project');
    const agents = path.join(cwd, '.claude', 'agents');
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(path.join(agents, 'reviewer.md'), '---\nname: reviewer\ndescription: Project reviewer\n---\nReview.');
    const settings = path.join(cwd, '.claude', 'settings.json');
    const original = '{"permissions":{"deny":["Read(.env)"]}}';
    fs.writeFileSync(settings, original);
    const subagents = {
      delegate: { default: routeOf('agy'), agents: { reviewer: routeOf('claude', 'haiku', 'low') } },
      hiddenAgents: ['verify'],
    };
    const reply = await post({ apply: 'live', cwd, patch: { subagents, agents: { reviewer: false } } });
    expect(reply.status).toBe(200);
    expect(reply.body.state.agents).toContainEqual(expect.objectContaining({ name: 'reviewer', source: 'projectSettings' }));
    expect(reply.body.state.config).toEqual(subagents);
    expect(reply.body.state.disabledAgents).toEqual(['reviewer']);
    expect((await disk()).subagents).toEqual(subagents);
    const enabled = await live({ agents: { reviewer: true } });
    expect(enabled.body.disabledAgents).toEqual([]);
    expect(enabled.body.state.agents).not.toContainEqual(expect.objectContaining({ name: 'reviewer' }));
    expect(fs.readFileSync(settings, 'utf8')).toBe(original);
  });

  it('混合并发写等待前一次权限下发，回执和磁盘与提交顺序一致', async () => {
    const { live, disk, runner, send, profiles, manager } = setup();
    const push = runner('one');
    let inFlight = 0, maxInFlight = 0;
    const order: string[] = [];
    push.mockImplementation(async (_, pid) => {
      const backend = profiles.current().profile.subagents.delegate.default?.backend;
      order.push(`start:${backend}`);
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise(resolve => setTimeout(resolve, order.length === 1 ? 30 : 1));
      manager['runners'].get('one')!.profileId = pid;
      order.push(`end:${backend}`);
      inFlight--;
    });
    const subagents = { ...delegateCfg('agy'), hiddenAgents: ['verify'] };
    const replies = await Promise.all([
      live({ subagents: delegateCfg('claude') }), live({ tools: { NotebookEdit: false } }),
      live({ agents: { reviewer: false } }), live({ subagents }),
    ]);
    expect(replies.map(r => r.status)).toEqual([200, 200, 200, 200]);
    expect(maxInFlight).toBe(1);
    expect(order).toEqual(['claude', 'claude', 'claude', 'agy'].flatMap(b => [`start:${b}`, `end:${b}`]));
    expect(push.mock.calls.map(([deny]) => deny)).toEqual([[], ['NotebookEdit'], ['NotebookEdit'], ['NotebookEdit']]);
    expect(replies[1].body).toMatchObject({ disabledTools: ['NotebookEdit'], disabledAgents: [] });
    expect(replies[3].body).toMatchObject({ ok: true, state: { config: subagents }, disabledAgents: ['reviewer'] });
    expect(send.mock.calls.filter(([m]) => m.t === 'subagents.changed')).toHaveLength(3);
    const saved = await disk();
    const expected = { disabledTools: ['NotebookEdit'], disabledAgents: ['reviewer'], subagents };
    expect(saved.toolProfiles[saved.currentProfile]).toEqual(expected);
    expect(saved).toMatchObject(expected);
  });

  it('new 保留旧快照，session 也改默认，live 对齐全部并清掉旧绑定', async () => {
    const { request, post, live, runner, disk, profiles } = setup();
    const one = runner('one'), two = runner('two');
    const old = profiles.current().id;
    expect((await post({ apply: 'new', patch: { tools: { NotebookEdit: false } } })).status).toBe(200);
    expect(profiles.resolve('one', false)).toBe(old);
    expect((await request('/api/subagents?sessionId=one')).body.sessionStale).toBe(true);
    expect(profiles.current().profile.disabledTools).toEqual(['NotebookEdit']);
    expect(one).not.toHaveBeenCalled();
    expect(two).not.toHaveBeenCalled();
    expect((await post({ apply: 'session', sessionId: 'one', patch: { tools: { LSP: false } } })).status).toBe(200);
    const saved = await disk();
    expect(saved.sessionProfiles).toEqual({ one: saved.currentProfile, two: old });
    expect((await request('/api/subagents?sessionId=one')).body.sessionStale).toBeFalsy();
    expect((await request('/api/subagents?sessionId=two')).body.sessionStale).toBe(true);
    expect(saved.toolProfiles[saved.currentProfile].disabledTools).toEqual(['NotebookEdit', 'LSP']);
    expect(one).toHaveBeenCalledWith(['NotebookEdit', 'LSP'], saved.currentProfile);
    expect(two).not.toHaveBeenCalled();
    expect((await live({ tools: { NotebookEdit: true } })).status).toBe(200);
    const aligned = await disk();
    expect(aligned).toMatchObject({ legacyProfile: null, disabledTools: ['LSP'] });
    expect(aligned.sessionProfiles).toEqual({});
    for (const push of [one, two]) expect(push).toHaveBeenLastCalledWith(['LSP'], profiles.current().id);
    expect((await live({ tools: { LSP: false } })).body.disabledTools).toEqual(['LSP']);
    expect(two).toHaveBeenCalledTimes(1);
    expect((await live({ tools: { LSP: true } })).body.disabledTools).toEqual([]);
    expect(two).toHaveBeenLastCalledWith([], profiles.current().id);
  });

  it('DELEGATE_TOOL_NAMES 与 Agent 互斥集合非空且无重叠', () => {
    expect(DELEGATE_TOOL_NAMES.length).toBeGreaterThan(0);
    expect(DELEGATE_TOOL_NAMES).not.toContain('Agent');
  });
});

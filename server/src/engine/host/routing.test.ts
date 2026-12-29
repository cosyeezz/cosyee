import { DELEGATE_BACKEND_IDS } from '@cosyee/shared';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createPiAdapter } from '../adapters/pi/index.js';
import { RuntimeGate } from '../runtime/index.js';
import { HubChannelRegistry } from '../../hub/channelRegistry.js';
import { DualApplication } from './application.js';
import { createAppTools } from './appTools.js';
import { createLocalDualRuntime, type LocalDualOptions } from './assemble.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { openSession } from '../consumers/session.js';
import { runTurn } from '../consumers/turn.js';
import { fault, type EngineAdapter } from '../contract.js';
import { bindLocalDelegates, holdLocalDelegates } from './bindLocalDelegates.js';
import { GenericDelegateBackend } from './delegateBackend.js';
import type { DelegateBackend } from '../../delegate/backend.js';
import { testResourceRequest } from '../testing/specFixture.js';
function fixture() {
  const dir = mkdtempSync(join(tmpdir(),'cosyee-placement-'));
  const gate = new RuntimeGate();
  const onChange = vi.fn(() => vi.fn());
  const routing = { machine:'local', gate, bindings: {
    namespaceOf: () => 'private',
    info: () => ({mode:'proxy',state:'fault'} as const),
    onChange,
  }, route: {
    routeOf: () => ({ place: 'vm' as const, via: 'node' as const, nodeId: 'private' }),
    onChange,
  } };
  const options = { accounts:{}, codexAccounts:{}, gate, createAppTools,
    database:join(dir,'test.db'), routing } as unknown as LocalDualOptions;
  return { routing, options };
}
it('uses the application account routing and refuses missing VM transport', async () => {
  const { options, routing } = fixture();
  const runtime = createLocalDualRuntime(options);
  try {
    expect(routing.bindings.onChange).toHaveBeenCalled();
    for (const type of ['codex','pi']) {
      const ref = { type, machine:'local', accountId:'selected' };
      expect(runtime.registry.placement.resolve(ref)).toEqual({ mode:'vm',namespaceId:'private' });
      await expect(runtime.registry.placement.prepare(ref)).rejects.toMatchObject({ code:'EGRESS_BLOCKED' });
    }
  } finally { await runtime.dispose(); }
});
it('registers all seven local engines and reopens Agy chat without probing or using Codex', async () => {
  const {options} = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-agy-account-'));
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-agy-work-'));
  const list = vi.fn(() => ({list:[{id:'worker', label:'local', loggedIn:true}]}));
  const accountFor = vi.fn(() => ({dir}));
  const codex = vi.fn();
  const watch = vi.fn(() => vi.fn());
  const accounts = {list, accountFor};
  const runtime = createLocalDualRuntime({...options, routing:undefined,
    codexAccounts:{accountFor:codex}, piAdapter:{type:'pi',label:'Pi',icon:'',history:'native',capabilities:[]},
    agy:{accounts, watch}, codebuddy:{accounts, watch}, dsh:{accounts, watch},
    kirocli:{listKiroAccounts:() => [], watch},
  } as unknown as LocalDualOptions);
  const context = {engine:'agy',accountId:'worker',onNativeId:vi.fn(),
    init:{sessionId:'agy-test',account:{id:'worker',dir},cwd,isNew:true,config:{model:'offline'}}} as unknown as Parameters<typeof runtime.open>[0];
  try {
    for (const type of ['claude','codex','pi','agy','codebuddy','dsh','kirocli']) {
      expect((await runtime.registry.get(type)).adapter.type).toBe(type);
    }
    await expect(runtime.open({...context,init:{...context.init,account:undefined}})).rejects.toMatchObject({code:'ACCOUNT_UNAVAILABLE'});
    const first = await runtime.open(context);
    expect((await first.info()).account).toEqual({machine:'local',type:'agy',accountId:'worker'});
    await runtime.release(first.sessionId,first);
    const legacy = {...context, nativeId:'old-session', init:{...context.init,sessionId:'agy-old',isNew:false}};
    const adopted = await runtime.open(legacy);
    expect(runtime.nativeId(adopted.sessionId)).toBe('old-session');
    await runtime.release(adopted.sessionId,adopted);
    await expect(runtime.open({...legacy,nativeId:'wrong'})).rejects.toMatchObject({code:'CONFLICT'});
    const reopened = await runtime.open(legacy);
    expect((await reopened.info()).kind).toBe('chat');
    await runtime.release(reopened.sessionId,reopened);
    expect(codex).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledWith({probe:false});
    expect(list).not.toHaveBeenCalledWith({probe:true});
  } finally { await runtime.dispose(); }
  expect(watch).toHaveBeenCalledTimes(4);
  for (const result of watch.mock.results) expect(result.value).toHaveBeenCalledOnce();
});

it('rejects a split account gate before opening the database', () => {
  const { options } = fixture();
  expect(() => createLocalDualRuntime({...options,gate:new RuntimeGate()})).toThrow(/账号/);
});

it.each(['codex','pi'])('isolates %s delegate resources on host and VM',async type => {
  const { resources } = createAppTools();
  for (const paths of [undefined,{ toGuest: () => '/mnt/test', toHost: () => null }]) {
    const r = { type, paths, accountId:'worker', sessionId:'child', kind:'delegate' as const,
      cwd:tmpdir(), systemPrompt:'worker only', unattended:true, ephemeral:false,
      policy:{tools:{only:['Read'],disable:['Write']}} };
    const result = await resources.resolve(testResourceRequest(r));
    expect(result.systemPrompt).toBe('worker only');
    expect(result.resources.tools).toMatchObject(r.policy.tools);
    expect(result.resources.cosyeeTools).toEqual([]);
    expect(result.resources.skills).toEqual([]);
    expect(result.resources.mcp).toEqual([]);
    expect(result.mounts).toEqual([]);
    await expect(resources.resolve(testResourceRequest({...r,unattended:false}))).rejects.toMatchObject({code:'UNSUPPORTED'});
    await expect(resources.resolve(testResourceRequest({...r,policy:{mcp:{add:[{name:'extra',transport:'stdio',command:'untrusted'}]}}})))
      .rejects.toMatchObject({code:'UNSUPPORTED'});
    await expect(resources.resolve(testResourceRequest({...r,kind:'chat'}))).rejects.toMatchObject({code:'SESSION_CLOSED'});
  }
});


it.each(['codex','pi'])('opens %s through public V2 before the registry allocates a child id', async type => {
  const ref = {type,machine:'local',accountId:'selected'};
  const adapter = {
    type, label:type, icon:'', capabilities:[], history:'runtime',
    accounts:async()=>[{ref,label:'selected',state:'ready'}],
    site:async()=>({home:tmpdir(),env:{},mounts:[],loopback:[]}),
    createDriver:async()=>({
      probe:async()=>({available:true}),models:async()=>[{id:'m',efforts:[]}],
      release:async()=>{}, dispose:async()=>{},
    }),
  } as unknown as EngineAdapter;
  const { resources } = createAppTools();
  const registry = createHostTestRegistry([adapter],{resources});
  try {
    const {info} = await openSession(registry,{type,cwd:tmpdir(),accountId:'selected',
      parent:{sessionId:'parent',taskId:'one'},model:'m'},'delegate');
    expect(info).toMatchObject({kind:'delegate',account:ref,parent:{sessionId:'parent',taskId:'one'}});
  } finally { await registry.dispose(); }
});


it('replaces all three backends before recovery without probing CLIs or unrelated accounts',async () => {
  const probe = vi.fn(async () => { throw Error('unexpected probe'); });
  const adapters = ['codex','pi','claude'].map(type => ({
    type, label:type, icon:'', capabilities:[], history:'runtime',
    accounts:async()=>[{ref:{type,machine:'local',accountId:'worker'},label:'worker',state:'ready'}],
    createDriver:probe, defaultAccount:probe,
  } as unknown as EngineAdapter));
  const registry = createHostTestRegistry(adapters);
  const legacy = { run:vi.fn() } as unknown as DelegateBackend;
  const table = {codex:legacy,pi:legacy,claude:legacy};
  try {
    const stop = await bindLocalDelegates(registry,table);
    try {
      for (const backend of [table.codex,table.pi,table.claude]) {
        expect(backend).toBeInstanceOf(GenericDelegateBackend);
        expect(backend.accountAvailability?.('worker')).toMatchObject({ok:true});
        expect(backend.accountAvailability?.('lost')).toMatchObject({ok:false});
      }
      const unregister = registry.register({...adapters[2],type:'unrelated'});
      expect(table.codex.available()).toBe(true);
      expect(table.pi.available()).toBe(true);
      await unregister();
      expect(table.pi.available()).toBe(true);
      expect(table.claude.available()).toBe(true);
      expect(probe).not.toHaveBeenCalled();
    } finally { stop(); }
    expect(table.pi.available()).toBe(false);
    expect(table.codex.available()).toBe(false);
    const lookup = vi.spyOn(registry, 'get');
    await expect(table.pi.models({cwd:tmpdir(),accountId:'worker'})).rejects.toThrow(/已注销/);
    await expect(table.codex.run({cwd:tmpdir(),prompt:'closed',routeAccountId:'worker',
      signal:new AbortController().signal} as Parameters<DelegateBackend['run']>[0])).rejects.toThrow(/已注销/);
    expect(lookup).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  } finally { await registry.dispose(); }
});
it('keeps Codex online with no Pi adapter',async () => {
  const registry = createHostTestRegistry([{type:'codex',accounts:async()=>[],capabilities:[]} as unknown as EngineAdapter]);
  const legacy = {} as DelegateBackend;
  const table = {codex:legacy,pi:legacy};
  try {
    const stop = await bindLocalDelegates(registry,table);
    expect(table.codex.available()).toBe(true);
    expect(table.pi.available()).toBe(false);
    stop();
  } finally { await registry.dispose(); }
});

it('binds a Pi chat to its selected account and rechecks the directory without consulting Codex',async () => {
  const {options} = fixture();
  const cwd = mkdtempSync(join(tmpdir(),'cosyee-pi-work-'));
  const dir = mkdtempSync(join(tmpdir(),'cosyee-pi-account-'));
  let home = dir;
  const adopt = vi.fn(async (sessionId:string) => sessionId.startsWith('pi-old')
    ? {native:{kind:'file',id:'old.jsonl'},cwd,accountId:'worker',kind:sessionId === 'pi-old-task' ? 'delegate' : 'chat'} : null);
  const ref = {type:'pi',machine:'local',accountId:'worker'};
  const accountFor = vi.fn();
  const piAdapter = { type:'pi',label:'Pi',icon:'',history:'native',capabilities:[],
    accounts:async()=>[{ref,label:'worker',state:'ready'}],
    site:async()=>({home,env:{},mounts:[]}),
    adopt,
  } as unknown as EngineAdapter;
  const runtime = createLocalDualRuntime({...options,routing:undefined,piAdapter,codexAccounts:{...options.codexAccounts,accountFor}});
  const context = {engine:'pi',accountId:'worker',onNativeId:vi.fn(),
    init:{sessionId:'pi-test',account:{id:'worker',dir},cwd,isNew:true,config:{model:'offline'}}} as unknown as Parameters<typeof runtime.open>[0];
  try {
    await expect(runtime.open({...context,init:{...context.init,account:undefined}})).rejects.toMatchObject({code:'ACCOUNT_UNAVAILABLE'});
    await expect(runtime.open({...context,nativeId:'../old.jsonl'})).rejects.toMatchObject({code:'INVALID_ARGUMENT'});
    const first = await runtime.open(context);
    expect((await first.info()).account).toEqual(ref);
    home = cwd;
    await expect(runtime.open(context)).rejects.toMatchObject({code:'CONFLICT'});
    home = dir;
    await runtime.release('pi-test',first);
    const legacy = {...context,nativeId:'old.jsonl',init:{...context.init,sessionId:'pi-old',isNew:false}};
    for (const nativeId of ['NUL.jsonl','COM1.jsonl','aux.jsonl','old.','a..b.jsonl']) {
      await expect(runtime.open({...legacy,nativeId})).rejects.toMatchObject({code:'INVALID_ARGUMENT'});
    }
    expect(adopt).not.toHaveBeenCalled();
    await expect(runtime.open(legacy)).rejects.toMatchObject({code:'SESSION_NOT_FOUND'});
    expect(adopt).toHaveBeenCalledWith('pi-old');
    expect(runtime.store.get('pi-old')).toBeUndefined();
    mkdirSync(join(dir,'sessions'));
    const file = join(dir,'sessions','old.jsonl');
    writeFileSync(file,'{"type":"session"}\n');
    const restored = await runtime.open(legacy);
    expect(runtime.nativeId(restored.sessionId)).toBe('old.jsonl');
    // 认领的委派无人值守，聊天仍可提问。
    expect(runtime.store.get('pi-old')?.unattended).toBeFalsy();
    await runtime.registry.session('pi-old-task');
    expect(runtime.store.get('pi-old-task')).toMatchObject({kind:'delegate',unattended:true});
    await runtime.release('pi-old',restored);
    writeFileSync(file,'');
    expect(runtime.nativeId('pi-old')).toBeUndefined();
    await expect(runtime.open(legacy)).rejects.toMatchObject({code:'SESSION_NOT_FOUND'});
    expect(accountFor).not.toHaveBeenCalled();
  } finally { await runtime.dispose(); }
});

it.each(['absolute','number','filename','implicit'])('认领旧 Pi 会话并保留回退文件：%s', async mode => {
  const { options } = fixture();
  const cwd = mkdtempSync(join(tmpdir(),'cosyee-pi-legacy-'));
  const dir = join(cwd,'account');
  mkdirSync(dir);
  mkdirSync(join(cwd,'pi-sessions'));
  vi.stubEnv('COSYEE_HOME',cwd);
  const file = join(cwd,'pi-sessions','chat.jsonl');
  const target = join(dir,'sessions','chat.jsonl');
  const cli = { command:process.execPath, args:[fileURLToPath(new URL('../testing/fake-pi.mjs',import.meta.url))] };
  const piAdapter = createPiAdapter({ machine:'local', locate:async () => cli, install:async () => { throw Error('no VM'); },
    accounts:async () => [{id:'worker',home:dir,label:'worker',state:'ready'}] });
  const runtime = createLocalDualRuntime({...options,routing:undefined,piAdapter,piLaunch:() => ({...cli,dir})});
  const nativeId = mode === 'absolute' ? file : mode === 'number' ? 'original' : mode === 'filename' ? 'chat.jsonl' : undefined;
  const context = {engine:'pi',accountId:'worker',nativeId,onNativeId:vi.fn(),
    init:{sessionId:'chat',account:{id:'worker',dir},cwd,isNew:false,config:{model:'test/one'}}} as unknown as Parameters<typeof runtime.open>[0];
  const header = {type:'session',id:'original',cwd};
  const original = JSON.stringify(header) + '\n{"type":"message","message":{"entryId":"0","text":"old"}}\n';
  try {
    await expect(runtime.open(context)).rejects.toMatchObject({code:'SESSION_NOT_FOUND'});
    for (const mismatch of [{cwd:dir},{accountId:'other'}]) {
      writeFileSync(file,JSON.stringify({...header,...mismatch}));
      await expect(runtime.open(context)).rejects.toMatchObject({code:'CONFLICT'});
      expect(runtime.store.get('chat')).toBeUndefined();
      expect(readdirSync(join(dir,'sessions'))).toEqual([]);
    }
    writeFileSync(file,original);
    await expect(runtime.open({...context,accountId:'other'})).rejects.toThrow();
    const add = vi.spyOn(runtime.registry,'add').mockImplementationOnce(() => { throw fault('CONFLICT','registration failed'); });
    await expect(runtime.open(context)).rejects.toThrow('registration failed');
    expect(readFileSync(target,'utf8')).toBe(original);
    const session = await runtime.open(context);
    expect(await runtime.open(context)).toBe(session);
    expect(add).toHaveBeenCalledTimes(2);
    expect(runtime.nativeId('chat')).toBe('chat.jsonl');
    const turn = await runTurn({session,info:await session.info()}, {
      messageId:'resume', mode:'queue', content:[{type:'text',text:'next'}],
    });
    expect(turn).toMatchObject({outcome:'ok'});
    await runtime.release('chat',session);
    await runtime.open(context);
    expect(JSON.parse(readFileSync(target,'utf8'))).toMatchObject([{text:'old'},{text:expect.stringContaining('next')}]);
    expect(readFileSync(file,'utf8')).toBe(original);
    expect(context.onNativeId).not.toHaveBeenCalled();
    expect(readdirSync(join(dir,'sessions'))).toEqual(['chat.jsonl']);
  } finally { await runtime.dispose(); vi.unstubAllEnvs(); }
});

it('drops model results that finish after the delegate directory closes', async () => {
  let signalStarted!: () => void, finish!: (value:never[]) => void;
  const started = new Promise<void>(resolve => { signalStarted = resolve; });
  const pending = new Promise<never[]>(resolve => { finish = resolve; });
  const adapter = {
    type:'pi', label:'Pi', icon:'', capabilities:[], history:'runtime',
    accounts:async()=>[{ref:{machine:'local',type:'pi',accountId:'a'},label:'a',state:'ready'}],
    site:async()=>({home:tmpdir(),env:{},mounts:[]}),
    createDriver:async()=>({
      models:async()=>{signalStarted(); return pending;},
      release:async()=>{}, dispose:async()=>{},
    }),
  } as unknown as EngineAdapter;
  const registry = createHostTestRegistry([adapter]);
  try {
    const engine = await registry.get('pi');
    const backend = new GenericDelegateBackend(registry,{type:'pi',machine:'local',label:'Pi',icon:'',
      contractVersion:1,available:true,capabilities:[]},await engine.accounts());
    const models = backend.models({cwd:tmpdir(),accountId:'a'});
    await started;
    backend.markGone();
    finish([]);
    await expect(models).rejects.toThrow();
    expect(backend.cachedModels('a')).toBeNull();
  } finally { finish([]); await registry.dispose(); }
});

it('引擎打不开时占住全部委派后端并说明原因，不落到旧后端', async () => {
  const old = () => ({ label: '旧后端', list: vi.fn(), start: vi.fn() }) as unknown as DelegateBackend;
  const table = { codex: old(), pi: old(), agy: old() } as Parameters<typeof holdLocalDelegates>[0];
  const before = { ...table };
  holdLocalDelegates(table, '引擎库打不开');
  expect(Object.keys(table).sort()).toEqual([...DELEGATE_BACKEND_IDS].sort());
  for (const type of DELEGATE_BACKEND_IDS) {
    expect(table[type]).toBeInstanceOf(GenericDelegateBackend);
    expect(table[type]).not.toBe(before[type]);
    expect(table[type]!.available()).toBe(false);
    expect(table[type]!.availability?.()).toEqual({ ok: false, reason: '引擎库打不开' });
  }
});

it.each(['absent', 'ordinary', 'unknown', 'denied', 'protected', 'missing-current', 'foreign-registry'] as const)('DualApplication 普通主会话身份边界：%s', async mode => {
  const { options } = fixture();
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-identity-'));
  const accounts = { list: () => ({ list: [{ id: 'worker', label: 'local', loggedIn: true }] }), accountFor: () => ({ dir: cwd }) };
  let current = true;
  const trusted = new HubChannelRegistry(), foreign = new HubChannelRegistry();
  const ownsHubRegistry = vi.fn((registry: HubChannelRegistry) => registry === trusted);
  const resolve = vi.fn(() => mode === 'ordinary' ? { kind: 'ordinary' as const, current: () => current }
    : mode === 'foreign-registry' ? { kind: 'owner', registry: foreign, retired: new AbortController().signal, begin: vi.fn() }
    : mode === 'missing-current' ? { kind: 'ordinary' as const }
    : mode === 'denied' ? { kind: 'denied' as const } : undefined);
  const dual = new DualApplication(() => ({ ...options, routing: undefined, ownsHubRegistry,
    ...(mode === 'protected' ? { isHubProtected: (id: string) => id === 'identity-test' }
      : mode !== 'absent' && { executionHost: { resolve } }),
    agy: { accounts, watch: () => () => {} },
  } as unknown as LocalDualOptions));
  const runtime = dual.open();
  const open = vi.spyOn(runtime, 'open');
  try {
    const runner = dual.create({ engine: 'agy', accountId: 'worker', onNativeId: vi.fn(),
      onDelivery: vi.fn(), onSendFailed: vi.fn(), deny: () => [],
      init: { sessionId: 'identity-test', account: { id: 'worker', dir: cwd }, cwd, isNew: true,
        config: { model: 'offline', effort: 'medium', permissionMode: 'auto' },
        hooks: { onEvent: vi.fn(), onStatus: vi.fn(), onSettings: vi.fn(), onTurnEnd: vi.fn(), onExit: vi.fn() } },
    });
    if (mode === 'absent' || mode === 'ordinary') {
      await runner.initInfo!();
      const context = open.mock.calls[0][0];
      expect(context).toMatchObject({ hub: undefined, hubRoleTools: undefined });
      expect((await open.mock.results[0].value).sessionId).toBe('identity-test');
      const request = testResourceRequest({ type: 'agy', sessionId: 'identity-test', accountId: 'worker',
        cwd, kind: 'chat', ephemeral: false, unattended: false });
      request.spec.policy.discovery = { skills: false, externalMcp: false, accountConfig: false };
      const { resources } = await runtime.registry.resources.resolve(request);
      expect(resources.cosyeeTools.some(tool => tool.name.startsWith('hub_'))).toBe(false);
      if (mode === 'ordinary') {
        current = false;
        await expect(runtime.registry.resources.resolve(request)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
        current = true;
        await expect(runtime.registry.resources.resolve(request)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
      }
    } else {
      await expect(runner.initInfo!()).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
      expect(runtime.registry.localSession('identity-test')).toBeUndefined();
    }
    if (mode === 'foreign-registry') expect(ownsHubRegistry).toHaveBeenCalledWith(foreign);
    expect(resolve).toHaveBeenCalledTimes(mode === 'absent' || mode === 'protected' ? 0 : 1);
  } finally { open.mockRestore(); await dual.dispose(); }
});

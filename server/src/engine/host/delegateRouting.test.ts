import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { createAppTools } from './appTools.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { openSession } from '../consumers/session.js';
import type { EngineAdapter } from '../contract.js';
import { bindLocalDelegates } from './bindLocalDelegates.js';
import { GenericDelegateBackend } from './delegateBackend.js';
import type { DelegateBackend } from '../../delegate/backend.js';

it.each(['codex','pi'])('isolates %s delegate resources on host and VM',async type => {
  const { resources } = createAppTools();
  for (const paths of [undefined,{ toGuest: () => '/mnt/test', toHost: () => null }]) {
    const r = { type, paths, accountId:'worker', sessionId:'child', kind:'delegate' as const,
      cwd:tmpdir(), systemPrompt:'worker only', unattended:true, ephemeral:false,
      policy:{tools:{only:['Read'],disable:['Write']}} };
    const result = await resources.resolve(r);
    expect(result.systemPrompt).toBe('worker only');
    expect(result.resources.tools).toMatchObject(r.policy.tools);
    expect(result.resources.cosyeeTools).toEqual([]);
    expect(result.resources.skills).toEqual([]);
    expect(result.resources.mcp).toEqual([]);
    expect(result.mounts).toEqual([]);
    await expect(resources.resolve({...r,unattended:false})).rejects.toMatchObject({code:'UNSUPPORTED'});
    await expect(resources.resolve({...r,policy:{mcp:{add:[{name:'extra',transport:'stdio',command:'untrusted'}]}}}))
      .rejects.toMatchObject({code:'UNSUPPORTED'});
    await expect(resources.resolve({...r,kind:'chat'})).rejects.toMatchObject({code:'SESSION_CLOSED'});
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


it('replaces both backends before recovery without probing CLIs or unrelated accounts',async () => {
  const probe = vi.fn(async () => { throw Error('unexpected probe'); });
  const adapters = ['codex','pi','claude'].map(type => ({
    type, label:type, icon:'', capabilities:[], history:'runtime',
    accounts:type === 'claude' ? probe : async()=>[{ref:{type,machine:'local',accountId:'worker'},label:'worker',state:'ready'}],
    createDriver:probe, defaultAccount:probe,
  } as unknown as EngineAdapter));
  const registry = createHostTestRegistry(adapters);
  const legacy = { run:vi.fn() } as unknown as DelegateBackend;
  const table = {codex:legacy,pi:legacy,claude:legacy};
  try {
    const stop = await bindLocalDelegates(registry,table);
    try {
      for (const backend of [table.codex,table.pi]) {
        expect(backend).toBeInstanceOf(GenericDelegateBackend);
        expect(backend.accountAvailability?.('worker')).toMatchObject({ok:true});
        expect(backend.accountAvailability?.('lost')).toMatchObject({ok:false});
      }
      const unregister = registry.register({...adapters[2],type:'unrelated'});
      expect(table.codex.available()).toBe(true);
      expect(table.pi.available()).toBe(true);
      await unregister();
      expect(table.pi.available()).toBe(true);
      expect(table.claude).toBe(legacy);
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
it('fails setup as a unit with no Pi adapter',async () => {
  const registry = createHostTestRegistry([{type:'codex',accounts:async()=>[],capabilities:[]} as unknown as EngineAdapter]);
  const legacy = {} as DelegateBackend;
  const table = {codex:legacy,pi:legacy};
  try {
    await expect(bindLocalDelegates(registry,table)).rejects.toMatchObject({code:'ENGINE_UNAVAILABLE'});
    expect(table.codex).toBe(legacy);
    expect(table.pi).toBe(legacy);
  } finally { await registry.dispose(); }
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

import { afterEach, expect, it, vi } from 'vitest';
import { PromptService } from './phase3.js';
import type { PromptRequest, TemplateKey, ToolText } from './phase3-contract.js';
import { bridgePromptParts } from './runtime.js';

vi.mock('../skillsDisk.js', () => ({ builtinSkills: () => [], listDiskSkills: () => [] }));
vi.mock('../hello/global.js', () => ({ readGlobalInjection: () => '' }));
const req = { session: 'S1', project: 'P', engine: 'pi', model: 'M', role: 'main' } as const;
const key: TemplateKey = { category: 'base', scope: 'global', id: '*' };
let service: PromptService;
function fixture(tools: ToolText[] = []) {
  return service = new PromptService({ authorize: () => ({ tools, skills: ['mock skill'] }), bridge: bridgePromptParts });
}
afterEach(() => service?.close());

it('deduplicates versions, compares and restores without replacing active prefix', () => {
  const s = fixture();
  const a = s.save(key, { mode: 'replace', text: 'alpha' });
  expect(s.save(key, { mode: 'replace', text: 'alpha' })).toBe(a);
  const first = s.assemble(req);
  const b = s.save(key, { mode: 'replace', text: 'beta' });
  expect(s.compare(a,b).after.text).toBe('beta');
  expect(s.preview(req).prefix).toContain('beta');
  expect(s.assemble(req).prefix).toBe(first.prefix);
  expect(s.assemble(req,'compact').prefix).toContain('beta');
  s.restore(key,a);
  for (const boundary of ['handoff','rebuild'] as const) expect(s.assemble(req,boundary).prefix).toBe(first.prefix);
  expect(s.history(req.session)[0].versions).toContain(a);
});

it('resolves scopes and rejects unsafe variables or local replacement', () => {
  const s = fixture();
  for (const [scope,id,mode] of [['global','*','replace'],['engine','pi','disable'],['model','M','append'],['project','P','append'],['session','S1','append']] as const) {
    s.save({ ...key,scope,id }, mode === 'disable' ? { mode } : { mode,text: `@${scope}` });
  }
  expect(s.preview(req).text).toMatch(/@model.*@project.*@session/s);
  expect(s.preview(req).text).not.toContain('@global');
  s.save({ ...key, scope:'engine', id:'pi' }, { mode:'inherit' });
  expect(s.preview(req).text).toContain('@global');
  for (const scope of ['session','project'] as const) expect(() => s.save({ ...key,scope }, { mode:'disable' })).toThrow();
  for (const text of ['{{constructor}}','{{env.KEY}}','{{session}}','{{open']) expect(() => s.save(key,{mode:'append',text})).toThrow();
});

it('keeps schema and prefix stable, never logs rendered content, rechecks access', () => {
  const schema = { type:'object', properties:{ z:{description:'last'}, a:{description:'first'} } };
  const tools = [{ name:'B',description:'SECRET',inputSchema:schema }, { name:'A',description:'other',inputSchema:{} }];
  const s = fixture(tools);
  const one = s.assemble({ ...req,time:'now',state:'SECRET' });
  tools.reverse();
  const two = s.assemble({ ...req,session:'S2',time:'later',state:'idle' });
  expect(one.prefix).toBe(two.prefix);
  expect(one.prefix).toMatch(/A.*B.*first.*last/s);
  expect(one.text).not.toBe(two.text);
  expect(one.text.split('mock skill')).toHaveLength(2);
  const [row] = s.history('S1');
  expect(JSON.stringify(row)).not.toContain('SECRET');
  expect(row).toMatchObject({ assembled:true, delivered:null, confirmed:null, visible:null });
  tools.length = 0;
  expect(s.assemble(req).text).not.toContain('SECRET');
});

it('renders on demand at next use, keeps preview separate, supports sub and bridge', () => {
  const s = fixture();
  s.preview(req);
  expect(s.history('S1')).toEqual([]);
  s.assemble(req);
  for (const use of ['compact','handoff','message','notification'] as const) {
    s.save({ ...key,category:use },{mode:'replace',text:`${use}:{{session}}`});
    expect(s.assemble({ ...req,use }).text).toContain(`${use}:S1`);
  }
  const child: PromptRequest = { ...req,role:'sub',session:'D',options:{ agentName:'fixture',agentPrompt:'child',agentSource:{kind:'factory',ref:'mock'},notes:'notes',global:'',report:'' } };
  expect(s.preview(child).text).toMatch(/child.*notes/s);
  expect(s.preview({ ...req,bridge:{ engine:'pi',disabledTools:['mcp__cosyee__delegate'],disabledAgents:[],peer:'',caveman:null } }).text).toContain('EnterPlanMode');
});

it('associates factory versions, separates session overlays and rejects stale bindings', () => {
  const s = fixture();
  s.save({ ...key, scope:'session', id:'S1' },{ mode:'append', text:'private tail' });
  const one = s.assemble(req);
  const two = s.assemble({ ...req,session:'S2' });
  expect(one.prefix).toBe(two.prefix);
  expect(one.tail).toContain('private tail');
  expect(two.text).not.toContain('private tail');
  expect(s.history('S2')[0].versions.length).toBeGreaterThan(0);
  expect(s.history('S2')[0].configured).toBe(false);
  const switched = { ...req,project:'Q' };
  expect(() => s.assemble(switched)).toThrow(/boundary/);
  expect(s.assemble(switched,'handoff').prefix).toBe(two.prefix);
});

it('applies tool and parameter templates without expanding untrusted values again', () => {
  const s = fixture([{name:'Mock',description:'{{session}}',inputSchema:{type:'string'}}]);
  s.save({ ...key,category:'tool' }, {mode:'replace',text:'Use {{name}}: {{content}}'});
  s.save({ ...key,category:'parameter' }, {mode:'replace',text:'Schema: {{content}}'});
  expect(s.preview(req).prefix).toContain('Use Mock: {{session}}\n\nSchema: {"type":"string"}');
});

it('isolates structured decisions and auxiliary tasks from chat and tools', () => {
  const s = fixture([{ name:'Private',description:'secret',inputSchema:{} }]);
  const d = s.assemble({ ...req,use:'decision',decision:{ state:'test',questions:[{ id:'q',type:'binary',instructions:'match?' }] } });
  expect(d.text).toContain('结构化判断');
  expect(d.text).toContain('"q"');
  expect(d.text).not.toMatch(/secret|S1|回复|mock skill/);
  expect(() => s.preview({ ...req,use:'decision' })).toThrow();
  const a = s.preview({ ...req,use:'auxiliary',auxiliary:{ task:'title',content:'fixture' } });
  expect(a.text).toMatch(/title.*fixture/s);
  expect(a.text).not.toMatch(/secret|S1|回复/);
});

it('shares literal fragments with custom templates and keeps snapshots synthetic only', () => {
  const s = fixture();
  s.save({ ...key,category:'common:policy' },{mode:'replace',text:'COMMON'});
  s.save({ ...key,category:'custom:note' },{mode:'replace',text:'{{common:policy}} {{session}}'});
  s.save(key,{mode:'append',text:'{{common:policy}}'});
  const result = s.assemble({ ...req,use:'custom:note' });
  expect(result.prefix).toContain('COMMON');
  expect(result.tail).toContain('COMMON S1');
  expect(() => s.save({ ...key,category:'common:loop' },{mode:'replace',text:'{{common:loop}}'})).toThrow();
  expect(s.snapshot('S1',result.seq!)).toBeNull();
});

it('checks binding independently of grant rotation and still revokes old policy', () => {
  let revision = 'v1';
  service = new PromptService({ authorize: () => ({ tools:[],revision }) });
  service.save(key,{mode:'append',text:'OLD'});
  service.assemble(req);
  service.save(key,{mode:'inherit'});
  revision = 'v2';
  const other = { ...req,project:'Q' };
  expect(() => service.assemble(other)).toThrow(/boundary/);
  expect(service.history('S1')).toHaveLength(1);
  expect(service.assemble(req).text).not.toContain('OLD');
  expect(service.assemble(other,'handoff').text).not.toContain('OLD');
});

it('requires a boundary for static option drift but allows a fresh peer tail', () => {
  const s = fixture(), options = { global:'first',peer:'peer one' };
  const first = s.assemble({ ...req,options });
  options.peer = 'peer two';
  const next = s.assemble({ ...req,options });
  expect(next.prefix).toBe(first.prefix);
  expect(next.tail).toContain('peer two');
  options.global = 'replacement';
  expect(() => s.assemble({ ...req,options })).toThrow(/boundary/);
  expect(s.assemble({ ...req,options },'rebuild').prefix).toContain('replacement');
});

it('revokes pinned policy and tracks external scope separately from synthetic text', () => {
  let revision = 'v1';
  service = new PromptService({ syntheticSnapshots:true, authorize: () => ({ tools:[],revision,sources:['mcp','memory'] }) });
  service.save(key,{mode:'append',text:'OLD'});
  const a = service.assemble(req);
  service.save(key,{mode:'inherit'});
  revision = 'v2';
  expect(service.assemble(req).text).not.toContain('OLD');
  expect(service.snapshot('S1',a.seq!)?.text).toBe(a.text);
  expect(service.snapshot('S2',a.seq!)).toBeNull();
  expect(service.history('S1')[0].sources).toEqual(['mcp','memory']);
  expect(JSON.stringify(service.history('S1'))).not.toContain('OLD');
});

it('keeps older synthetic snapshots and reuses content across assemblies', () => {
  service = new PromptService({ syntheticSnapshots:true,authorize:() => ({ tools:[] }) });
  const first = service.assemble(req);
  for (let i = 0; i < 25; i++) service.assemble(req);
  expect(service.snapshot('S1',first.seq!)).toEqual({ session:'S1',text:first.text,prefix:first.prefix,
    tail:first.tail,segments:first.segments,versions:first.versions });
  const db = service['db'];
  expect(db.prepare('SELECT count(*) n FROM snapshot_parts').get()?.n).toBe(3);
  expect(db.prepare('SELECT count(*) n FROM assemblies').get()?.n).toBe(26);
  db.exec(`CREATE TRIGGER fail BEFORE INSERT ON assemblies BEGIN SELECT RAISE(ABORT,'fixture failure'); END`);
  expect(() => service.assemble({ ...req,state:'unique' })).toThrow('fixture failure');
  expect(db.prepare('SELECT count(*) n FROM snapshot_parts').get()?.n).toBe(3);
  expect(db.prepare('SELECT count(*) n FROM assemblies').get()?.n).toBe(26);
});

it('persists only metadata by default', () => {
  const s = fixture();
  const result = s.assemble({ ...req,state:'synthetic-private' });
  expect(s.snapshot('S1',result.seq!)).toBeNull();
  expect(s['db'].prepare('SELECT count(*) n FROM snapshot_parts').get()?.n).toBe(0);
  expect(JSON.stringify(s['db'].prepare('SELECT * FROM assemblies').all())).not.toContain('synthetic-private');
});

it.each(['preview', 'auxiliary', 'chat'])('requires a safe boundary after denied %s', kind => {
  let allowed = true;
  service = new PromptService({ authorize: () => allowed ? { tools:[],revision:'v1' } : null });
  service.save(key,{mode:'append',text:'OLD-GRANT'});
  service.assemble(req);
  allowed = false;
  const denied = () => kind === 'preview' ? service.preview(req) : kind === 'chat'
    ? service.assemble(req)
    : service.assemble({ ...req,use:'auxiliary',auxiliary:{ task:'title',content:'fixture' } });
  expect(denied).toThrow(/Access denied/);
  allowed = true;
  service.save(key,{mode:'inherit'});
  const other = { ...req,project:'Q' };
  service.preview(other);
  expect(() => service.assemble(other)).toThrow(/boundary/);
  expect(() => service.assemble({ ...req,options:{ global:'changed' } })).toThrow(/boundary/);
  expect(service.history(req.session)).toHaveLength(1);
  expect(service.assemble(other,'handoff').text).not.toContain('OLD-GRANT');
  expect(service.assemble(other).text).not.toContain('OLD-GRANT');
});

it('fails closed even with an active prefix', () => {
  let allowed = true;
  service = new PromptService({ authorize: () => allowed ? {tools:[]} : null });
  service.assemble(req);
  allowed = false;
  expect(() => service.assemble(req)).toThrow();
  expect(() => service.preview(req)).toThrow();
});

it('requires a trusted boundary after restart or release and suppresses host snapshots', () => {
  let allowed = false;
  const open = () => new PromptService({
    syntheticSnapshots:true, authorize:()=>({tools:[]}),
    host:{ permit:(_,b)=>b !== 'handoff', release:()=>allowed },
  });
  service = open();
  expect(() => service.assemble(req,'fake' as never)).toThrow(/Invalid boundary/);
  const first = service.assemble(req,'rebuild');
  expect(service.snapshot(req.session,first.seq!)).toBeNull();
  expect(() => service.release(req.session)).toThrow(/denied/);
  expect(service.assemble(req).prefix).toBe(first.prefix);
  service.close();
  service = open();
  service.preview(req);
  expect(() => service.assemble(req)).toThrow(/Missing binding/);
  expect(() => service.assemble(req,'handoff')).toThrow(/denied/);
  service.assemble(req,'rebuild');
  allowed = true;
  service.release(req.session);
  expect(() => service.assemble(req)).toThrow(/Missing binding/);
});

it('invalidates a bound prefix when either trusted authorization callback throws', () => {
  let fault = '';
  service = new PromptService({
    host:{permit:()=>{ if (fault === 'host') throw Error('offline'); return true; },release:()=>true},
    authorize:()=>{ if (fault === 'grant') throw Error('offline'); return {tools:[]}; },
  });
  for (const key of ['host','grant']) {
    service.assemble(req,'rebuild');
    fault = key;
    expect(() => service.preview(req)).toThrow(/offline/);
    fault = '';
    expect(() => service.assemble(req)).toThrow(/Revoked/);
  }
});

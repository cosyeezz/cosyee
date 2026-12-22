import { expect, it } from 'vitest';
import {
  accessTo, CapabilityGrant, capabilityId, compatibilityMode, Timeline,
  type Binding, type AccessRule, type DefinitionIdentity,
} from './access.js';

const scope: Binding = { environment: 'local', account: 'a', project: 'first', session: 'thread', engine: 'pi' };
const skill: DefinitionIdentity = { kind:'skill', name:'contracts', origin:'shared', range:'project', provider:'agents' };
const fixed: AccessRule = { id: capabilityId(scope, skill), version:'v1', mode:'manual', name:'contracts', kind:'skill',
  permission:'read', allowed:true, route:'document' };
const fresh = () => new CapabilityGrant(scope, [fixed], 'user', '请用 /contracts 和 /contracts');

it('keeps the same capability over sessions, never over owners or origins', () => {
  expect(capabilityId({...scope,session:'other'},skill)).toBe(fixed.id);
  for(const changed of [{environment:'other'}, {project:'other'}, {account:'other'}, {engine:'other'}])
    expect(capabilityId({...scope,...changed},skill)).not.toBe(fixed.id);
  expect(capabilityId(scope,{...skill,provider:'native'})).not.toBe(fixed.id);
  expect(fixed.id).not.toContain('contracts');
});

it('maps existing policies without turning an unknown value into a grant', () => {
  expect(['on','user-invocable-only','off','deferred','unknown'].map(v=>compatibilityMode(v))).toEqual(
    ['resident','manual','disabled','deferred','disabled']);
  expect(compatibilityMode(undefined,'manual')).toBe('manual');
});

it('manual can only be loaded once from a genuine user turn and never appears in discovery', () => {
  const g=fresh();
  expect(accessTo(fixed,'search',scope,g)).toBe('manual');
  expect(accessTo(fixed,'summary',scope,g)).toBe('manual');
  expect(accessTo(fixed,'load',scope,g)).toBeUndefined();
  expect(g.claim(fixed,scope)).toBe(true);
  expect(g.claim(fixed,scope)).toBe(false);
  expect(accessTo(fixed,'load',scope,g)).toBe('manual');
});

it('denies tool result, quoted content, webpage, forwarded prompt, and model forgeries', () => {
  for(const via of ['tool','system','web','peer','model','unknown'] as const)
    expect(new CapabilityGrant(scope,[fixed],via,'/contracts').claim(fixed,scope)).toBe(false);
  for(const text of ['https://example.org/contracts','`/contracts`','> /contracts','```\n/contracts\n```','<tool_result> /contracts </tool_result>'])
    expect(new CapabilityGrant(scope,[fixed],'user',text).claim(fixed,scope)).toBe(false);
  expect(new CapabilityGrant(scope,[fixed,{...fixed,id:'different'}],'user','/contracts').claim(fixed,scope)).toBe(false);
});

it('denies after account, session, scope, mode, version, permission change or close', () => {
  for(const mod of [{account:'b'},{session:'b'},{project:'b'},{environment:'b'}])expect(fresh().claim(fixed,{...scope,...mod})).toBe(false);
  for(const mod of [{version:'v2'}, {mode:'disabled' as const}, {allowed:false}, {conflict:true}])expect(fresh().claim({...fixed,...mod},scope)).toBe(false);
  const grant=fresh();grant.close();
  expect(grant.claim(fixed,scope)).toBe(false);
});

it('separates discovery, receipts, activation and execution across all four modes', () => {
  for(const kind of ['skill','tool'] as const) for(const mode of ['resident','deferred','manual','disabled'] as const){
    const rule:AccessRule={...fixed,kind,mode,route:kind==='skill'?'document':'native'};
    expect(!accessTo(rule,'summary',scope)).toBe(mode==='resident'||mode==='deferred');
    expect(!accessTo(rule,'search',scope)).toBe(mode==='resident'||mode==='deferred');
    expect(!accessTo(rule,'execute',scope)).toBe(mode==='resident'||mode==='deferred');
  }
  expect(accessTo({...fixed,mode:'resident',plan:true,permission:'write'},'execute',scope)).toBe('plan');
  expect(accessTo({...fixed,mode:'deferred',route:'unmanaged'},'execute',scope)).toBe('uncontrolled');
  expect(accessTo({...fixed,mode:'disabled'},'execute',scope,fresh())).toBe('disabled');
  const tool:AccessRule={...fixed,kind:'tool',route:'native'};
  const g=new CapabilityGrant(scope,[tool],'user','请用 @contracts');
  expect(accessTo(tool,'search',scope,g)).toBe('manual');
  expect(g.claim(tool,scope)).toBe(true);
  expect(g.claim(tool,scope)).toBe(false);
});

it('records cancellation requests without inventing a terminal, filters payloads and blocks duplicate endings', () => {
  const log=new Timeline();
  const call=log.start('running',fixed);
  log.note(call,'cancel-requested',{sideEffectsPossible:true});
  expect(log.rows().map(r=>r.stage)).toEqual(['running','cancel-requested']);
  log.note(call,'success',{sideEffectsPossible:true,raw:'sensitive'} as any);
  log.note(call,'error');
  log.note('unknown','success');
  const events=log.rows();
  expect(events.map(e=>e.stage)).toEqual(['running','cancel-requested','success']);
  expect(events[2].sideEffectsPossible).toBe(true);
  expect(JSON.stringify(events)).not.toContain('sensitive');
  events[0].name='bad';
  expect(log.rows()[0].name).toBe('contracts');
});


it('keeps the actual terminal when unrelated calls filled the display buffer',()=>{
  const events=new Timeline();
  const id=events.start('running');
  for(let i=0;i<410;i++)events.start('denied');
  events.note(id,'cancel-requested');
  events.note(id,'error',{reason:'failed',sideEffectsPossible:true});
  events.note(id,'success');
  const rows=events.rows();
  expect(rows).toHaveLength(400);
  expect(rows.filter(r=>r.correlation===id).map(r=>r.stage)).toEqual(['cancel-requested','error']);
});


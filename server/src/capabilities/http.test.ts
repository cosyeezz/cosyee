import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createHandler, type HttpDeps } from '../http.js';
import { CapabilityService } from './service.js';

const disposal: (()=>Promise<void>)[] = [];
afterEach(async()=>{while (disposal.length) await disposal.pop()!();});
async function local(handle:http.RequestListener) {
  const server = http.createServer(handle);
  await new Promise<void>((ok,reject)=>server.once('error',reject).listen(0,'127.0.0.1',ok));
  disposal.push(()=>new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();}));
  const addr=server.address();
  if(!addr||typeof addr==='string')throw Error('missing port');
  return addr.port;
}
async function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cosyee-cap-http-'));
  const project=path.join(root,'workspace'), home=path.join(root,'home'), state=path.join(root,'state');
  fs.mkdirSync(home);fs.mkdirSync(project);
  const id=randomUUID(), capabilities=new CapabilityService({state});
  disposal.push(async()=>capabilities.close());
  const session=capabilities.open({
    current:()=>({project,account:'A',environment:'fixture',engine:'pi',session:id}),home,
    active:()=>true,plan:()=>false,allowed:()=>true,modes:()=>({}),native:()=>[],
  });
  session.offer([{name:'vault_search',description:'查找凭据',inputSchema:{type:'object'}}]);
  const manager={capabilities,capabilitySession:()=>session,knownCwd:(q:string)=>q===id?project:null};
  const handler=createHandler({
    manager,version:'test',sessions:{findCwd:async()=>null},workspaces:{list:()=>({list:[{path:project}]})},
    agentToken:'fixture-agent',port:()=>port,webDist:null,
  } as unknown as HttpDeps);
  const port=await local(handler);
  const origin='http://127.0.0.1:'+port;
  async function query(url:string,body?:unknown,extra:Record<string,string>={}){
    return new Promise<{status:number;data:any}>((ok,reject)=>{
      const req=http.request(origin+url,{method:body===undefined?'GET':'POST',
        headers:{origin,'sec-fetch-site':'same-origin','content-type':'application/json',...extra}},
        res=>{let raw='';res.setEncoding('utf8');res.on('data',s=>raw+=s);res.on('end',()=>{
          try{ok({status:res.statusCode??0,data:JSON.parse(raw)})}catch(e){reject(e)}
        })});
      req.on('error',reject);req.end(body===undefined?undefined:JSON.stringify(body));
    });
  }
  const call=(name:string,value:object={},headers?:Record<string,string>)=>
    query('/api/capabilities/'+name,{session:id,...value},headers);
  return {home,project,state,id,session,capabilities,call,query};
}
describe('authenticated capability management over normal HTTP',()=>{
  it('restricts edits, credentials, scans and diagnostics to same-origin local sessions',async()=>{
    const {call,home,query}=await fixture();
    expect((await call('view')).status).toBe(200);
    for(const headers of [{'x-cosyee-agent-token':'fixture-agent'},{'x-cosyee-agent-token':'wrong'},
      {'sec-fetch-site':'cross-site'},{origin:'https://example.invalid'},{'x-forwarded-for':'192.0.2.51'}] as Record<string,string>[]){
      expect((await call('scan',{},headers)).status).toBe(403);
      expect((await query('/api/decision-engine',undefined,headers)).status).toBe(403);
    }
    expect((await call('scan',{workspace:home})).status).toBe(400);
    expect((await call('scan',{root:home})).status).toBe(400);
    expect((await call('sync',{selections:[{id:'../other',choice:'replace'}]})).status).toBe(400);
  });
  it('scans without loading, syncs only previewed sources and rejects staleness, paths and arbitrary execution',async()=>{
    const {project,call}=await fixture();
    const original=path.join(project,'.claude','skills','contracts');
    fs.mkdirSync(original,{recursive:true});
    const main=path.join(original,'SKILL.md');
    fs.writeFileSync(main,'---\ndescription: 办公文档\n---\nbody must remain private');
    const scan=await call('scan');
    const [row]=scan.data;
    expect(scan.status).toBe(200);
    expect(row).toMatchObject({source:'<项目>/.claude/skills',target:'<项目>/.agents/skills',state:'new'});
    expect(JSON.stringify(scan.data)).not.toContain(project);
    expect((await call('view')).data.items).toHaveLength(1);
    const selected={id:row.id, revision:row.revision};
    expect((await call('sync',{selections:[{...selected,range:'global'}]})).status).toBe(400);
    fs.writeFileSync(path.join(original,'extra.txt'),'asset');
    expect((await call('sync',{selections:[selected]})).data[0].outcome).toBe('stale');
    const [next]=(await call('scan')).data;
    const install=await call('sync',{selections:[{id:next.id,revision:next.revision}]});
    expect(install.data[0].outcome).toBe('installed');
    const view=(await call('view')).data;
    const item=view.items.find((x:any)=>x.name==='contracts');
    expect(item.mode).toBe('manual');
    const patch={id:item.id,mode:'deferred',revision:view.revision};
    const saved=await call('update',patch);
    expect(saved.status).toBe(200);
    expect((await call('update',patch)).status).toBe(409);
    const hits=await call('search',{query:'办公文档'});
    expect(hits.data.hits.map((x:any)=>x.name)).toEqual(['contracts']);
    expect(JSON.stringify([view,hits.data,(await call('events')).data])).not.toMatch(/body must|SKILL\.md/);
    expect((await call('invoke',{command:'never'})).status).toBe(404);
    expect(fs.readFileSync(main,'utf8')).toContain('body must');
  });
  it('supports round-trip private config, test, usage and fallback on a controlled loopback endpoint',async()=>{
    const {call,query,state}=await fixture();
    const requests:any[]=[];
    const port=await local((req,res)=>{
      let text='';
      req.on('data',x=>text+=x);req.on('end',()=>{
        const body=JSON.parse(text);
        requests.push({body,header:req.headers.authorization});
        const answers=Object.fromEntries(Object.keys(body.questions).map(id=>[id,{type:'noul',noul:.89}]));
        res.setHeader('content-type','application/json');
        res.end(JSON.stringify({answers,usage:{input_tokens:14,output_tokens:1}}));
      });
    });
    const api='/api/decision-engine';
    const first=await query(api);
    expect(first.status).toBe(200);
    const spec={id:'local',url:'http://127.0.0.1:'+port+'/v1/systemone',label:'测试',
      model:'test',protocol:'jev',auth:'bearer',secret:'example-value',threshold:.6,timeoutMs:1200};
    const config=await query(api+'/configure',{revision:first.data.revision,endpoints:[spec],defaults:{default:'local'}});
    expect(config.status).toBe(200);
    expect(JSON.stringify(config)).not.toContain('example-value');
    expect((await query(api+'/test',{id:'local',revision:config.data.revision})).data.connected).toBe(true);
    expect(requests[0].header).toBe('Bearer example-value');
    expect(requests[0].body.state).toBe('blue');
    const view=(await call('view')).data;
    expect((await call('search',{query:'凭据'})).data.method).toBe('bm25');
    const selected=await call('preferences',{...view.settings,allowDecision:true,revision:view.revision,
      consentVersion:view.consentVersion});
    expect(selected.status).toBe(200);
    expect((await call('search',{query:'凭据'})).data.method).toBe('decision');
    expect((await call('search',{query:'token=not-for-provider'})).data.method).toBe('bm25');
    expect(requests).toHaveLength(2);
    const fresh=new CapabilityService({state});
    try{
      const registry=fresh.decisions.view();
      expect(registry.status.local).toMatchObject({health:'ok',requests:2,succeeded:2,input:28,output:2});
      expect(JSON.stringify(registry)).not.toMatch(/example-value|not-for-provider|凭据/);
    }finally{fresh.close()}
  });
});

it.each(['{broken','{}','{"endpoints":[],"defaults":{},"status":null}'])(
  'isolates an unreadable decision registry and preserves its bytes (%s)',async raw=>{
    const {state,home,project,id}=await fixture();
    fs.mkdirSync(state,{recursive:true});
    const file=path.join(state,'decision-services.json');
    fs.writeFileSync(file,raw,{flag:'wx'});
    let sent=0;
    const isolated=new CapabilityService({state,transport:async()=>{sent++;throw Error('unexpected')}});
    try {
      const view=isolated.decisions.view();
      expect(view).toMatchObject({storageError:true,endpoints:[]});
      expect(()=>isolated.decisions.configure([],{},view.revision)).toThrow();
      const session=isolated.open({
        current:()=>({project,account:'B',environment:'fixture',engine:'pi',session:id}),home,
        active:()=>true,plan:()=>false,allowed:()=>true,modes:()=>({}),native:()=>[],
      });
      session.offer([{name:'record_decision',description:'记录纪要',inputSchema:{}}]);
      expect((await session.search({query:'记录纪要'}))).toMatchObject({method:'bm25',hits:[{name:'record_decision'}]});
      expect(session.view().destinations.decision).toBeUndefined();
      expect(sent).toBe(0);
      expect(fs.readFileSync(file,'utf8')).toBe(raw);
    } finally {isolated.close()}
  });

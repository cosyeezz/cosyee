// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityItem, CapabilityOverview } from '@cosyee/shared';
import { api, capabilityClient } from '../../core/api';
import { sharedSkillSelection } from './sharedSkillSelection';
import { setVaultUnlockToken } from '../../core/vault/unlockToken';
import { pickSelect } from '../kit/selectTestUtils';
import { CapabilityCenter } from './CapabilityCenter';
import { ActivityList, ActivityView } from './ActivityView';

(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
const one:CapabilityItem={
  id:'s',name:'contracts',kind:'skill',range:'project',origin:'shared',description:'整理合同',category:'办公',
  mode:'manual',supportedModes:['manual','resident','disabled','deferred'],version:'v',permission:'read',
  keywords:['合同'],keywordSource:'local',facts:{route:'document',reason:'manual',registered:null,
    callable:false,visible:null,searchable:false,allowed:true,
    driver:{register:false,enumerate:true,visibility:false,activate:false,withdraw:false,nativeLoading:false}},
};
const another:CapabilityItem={...one,id:'m',name:'contacts',kind:'tool',origin:'mcp',provider:'address-book',range:'session',
  locked:true,supportedModes:[],mode:'resident',keywords:[],description:'通讯录',category:'协作',
  facts:{...one.facts,route:'unmanaged',registered:true,callable:null,visible:false,reason:'uncontrolled'}};
const view:CapabilityOverview={revision:'rev',items:[one,another],limitations:['回执限制'],events:[],
  summary:{text:'办公（表格）',estimatedTokens:6,measuredTokens:null},
  settings:{summaryBudget:512,allowDecision:false,allowAuxiliary:false,allowRecent:false},
  destinations:{decision:'fixture'},consentVersion:'bound'};
let host:HTMLDivElement|undefined,root:Root|undefined;
async function mount(component:React.ReactElement) {
  host=document.createElement('div');
  document.body.appendChild(host);
  root=createRoot(host);
  await act(async()=>root!.render(component));
}
afterEach(()=>{
  act(()=>root?.unmount());
  root=undefined;
  host?.remove();
  host=undefined;
  setVaultUnlockToken('');
  document.body.style.pointerEvents='';
  vi.unstubAllGlobals();
});
const button=(label:string)=>[...document.querySelectorAll('button')].find(e=>e.textContent===label)!;
async function click(label:string) {await act(async()=>button(label).click())}
function fill(field:HTMLInputElement,value:string) {
  act(()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(field,value);
    field.dispatchEvent(new Event('input',{bubbles:true}));
  });
}
const find=(name:string)=>document.querySelector<HTMLElement>('[aria-label="'+name+'"]')!;
const details=()=>document.querySelectorAll('.cap-record');
const response=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status});
async function open(handle?:(path:string,data:Record<string,unknown>)=>Response|undefined) {
  const requests=vi.fn(async(url:string,opts:RequestInit)=>{
    const body=opts.body ? JSON.parse(opts.body as string) : {};
    const answer=handle?.(url,body);
    if(answer)return answer;
    if(url==='/api/capabilities/view')return response(view);
    if(url==='/api/decision-engine')return response({revision:'d',endpoints:[],defaults:{},status:{}});
    return response({error:'private fixture secret'},409);
  });
  vi.stubGlobal('fetch',requests);
  const changed=vi.fn();
  await mount(<CapabilityCenter session="s1" workspace="/empty" engine="pi" onClose={vi.fn()} onChange={changed}/>);
  return {requests,changed};
}
describe('旧页共享技能选择',()=>{
  const skill = { name:'alpha',source:'userSettings',mode:'off',tokens:8,
    skillPolicy:{ global:'off',mode:'disabled',block:'global',selection:'a'.repeat(64) } } as const;
  it('只接受当前本机会话的明确开启，跳过错误版本、冲突和未勾选项',()=>{
    const skills = [skill, {...skill,name:'beta'}, {...skill,name:'unselected'}, {...skill,name:'closed'},
      {...skill,name:'manual'}, {...skill,name:'short',skillPolicy:{...skill.skillPolicy,selection:'b'.repeat(63)}},
      {...skill,name:'invalid',skillPolicy:{...skill.skillPolicy,selection:'z'.repeat(64)}},
      {...skill,name:'collision',skillPolicy:{...skill.skillPolicy,block:'collision' as const}},
      {...skill,name:'legacy',skillPolicy:undefined}];
    const modes = {alpha:'on',beta:'on',closed:'off',manual:'user-invocable-only',short:'on',invalid:'on',collision:'on',legacy:'on'} as const;
    expect(sharedSkillSelection('s','other',skills,modes,false)).toBeUndefined();
    expect(sharedSkillSelection('s','s',[skill,skill],modes,false)).toBeUndefined();
    expect(sharedSkillSelection('s','s',skills,modes,true)).toBeUndefined();
    expect(sharedSkillSelection('s','s',skills,{alpha:'off'},false)).toBeUndefined();
    expect(sharedSkillSelection('s','s',skills,{missing:'on'},false)).toBeUndefined();
    const result = sharedSkillSelection('s','s',skills,modes,false);
    expect(result?.session).toBe('s');
    expect(Object.keys(result!.targets)).toEqual(['alpha','beta']);
    expect(result?.targets.alpha===skill.skillPolicy.selection).toBe(true);
  });
  it('单项与批量按需带选择，旧调用保持原请求体',async()=>{
    const bodies:Record<string,unknown>[]=[];
    vi.stubGlobal('fetch',async(url:string,opts:RequestInit)=>{
      expect(url).toBe('/api/skills');
      expect(opts.method).toBe('POST');
      bodies.push(JSON.parse(String(opts.body)));
      return response({ok:true});
    });
    const modes={alpha:'on'} as const;
    const selection={session:'s',targets:{alpha:skill.skillPolicy.selection}};
    await api.setSkillMode('alpha','on',selection);
    await api.setSkillModes(modes,selection);
    await api.setSkillMode('alpha','on');
    await api.setSkillModes(modes);
    for (const body of bodies.slice(0,2)) expect(JSON.stringify(body.selection)===JSON.stringify(selection)).toBe(true);
    expect(bodies.slice(2)).toStrictEqual([{name:'alpha',mode:'on'},{modes}]);
  });
});
describe('管理界面与原传输层',()=>{
  it('共享技能不继承同名全局开关的常驻设置',async()=>{
    await open(url=>url.endsWith('/view') ? response({...view,items:[{...one,
      skillPolicy:{global:'on',mode:'manual',manualDefault:true}}]}) : undefined);
    await click('contracts');
    expect(document.body.textContent).toContain('全局开关为开，共享技能默认仅手动');
    expect(document.body.textContent).not.toContain('当前跟随全局设置');
  });
  it('共享技能清除本范围覆盖回到仅手动，不写全局或显式手动',async()=>{
    const {requests}=await open(url=>{
      if (url.endsWith('/view'))return response({...view,items:[{...one,mode:'deferred',
        skillPolicy:{global:'on',mode:'deferred',override:'deferred',manualDefault:true}}]});
      if (url.endsWith('/update'))return response({...view,revision:'new',items:[one]});
    });
    await click('contracts');
    expect(document.body.textContent).toContain('本范围已保存按需');
    await click('清除覆盖，恢复仅手动');
    expect(JSON.parse(String(requests.mock.calls[1][1].body))).toStrictEqual({
      session:'s1',workspace:'/empty',revision:'rev',mode:null,id:'s',
    });
  });
  it('共享技能同名冲突时不承诺清除覆盖即可恢复手动',async()=>{
    await open(url=>url.endsWith('/view') ? response({...view,items:[{...one,mode:'disabled',
      facts:{...one.facts,allowed:false,reason:'collision'},
      skillPolicy:{global:'on',mode:'disabled',override:'resident',manualDefault:true,block:'collision'}}]}) : undefined);
    await click('contracts');
    expect(document.body.textContent).toContain('名称冲突');
    expect(document.body.textContent).toContain('清除本范围覆盖');
    expect(document.body.textContent).not.toContain('恢复仅手动');
  });
  it('显示全局禁用与当前覆盖，恢复只清空当前范围的策略',async()=>{
    const {requests}=await open((url)=>{
      if (url.endsWith('/view'))return response({...view,items:[{...one,mode:'disabled',
        facts:{...one.facts,allowed:false,reason:'policy'},
        skillPolicy:{global:'off',mode:'disabled',override:'deferred',block:'global'}}]});
      if (url.endsWith('/update'))return response({...view,revision:'new',items:[one]});
    });
    await click('contracts');
    expect(document.body.textContent).toContain('全局已禁用');
    expect(document.body.textContent).toContain('本范围已保存按需');
    expect(find('加载策略 contracts')).toBeNull();
    await click('恢复全局设置');
    expect(requests.mock.calls[1][0]).toBe('/api/capabilities/update');
    expect(JSON.parse(String(requests.mock.calls[1][1].body))).toStrictEqual({
      session:'s1',workspace:'/empty',revision:'rev',mode:null,id:'s',
    });
  });
  it.each([['private','检索词或候选资料'],['unavailable','决策服务未返回可用判断']])('说明本地试搜原因 %s',async(fallback,explanation)=>{
    await open(url=>url.endsWith('/search') ? response({method:'bm25',hits:[],fallback}) : undefined);
    await click('发现');
    fill(find('自然语言检索') as HTMLInputElement,'合同');
    await click('试搜');
    expect(document.body.textContent).toContain(explanation);
  });
  it('打开不扫描、不连接、按名称及真实状态筛选，原生自管项无写开关',async()=>{
    const {requests}=await open();
    expect(requests).toHaveBeenCalledOnce();
    expect(requests.mock.calls[0][0]).toBe('/api/capabilities/view');
    expect(details()).toHaveLength(2);
    expect(details()[0].textContent).toContain('未知');
    await click('筛选');
    await pickSelect(find('筛选状态'),'unmanaged');
    expect(details()).toHaveLength(1);
    await click('contacts');
    expect(document.body.textContent).toContain('驱动自管，仅供查看');
    expect(document.querySelector('.cap-editor input')).toBeNull();
    await click('重置');
    fill(find('筛选目录') as HTMLInputElement,'整理合同');
    expect(details()).toHaveLength(1);
    await click('技能同步');
    expect(button('扫描原生技能')).toBeTruthy();
    expect(requests).toHaveBeenCalledOnce();
    await click('决策服务');
    expect(requests.mock.calls.map(x=>x[1].method)).toEqual(['POST','GET']);
  });
  it('携带目录版本，409 不重试，不显示服务器敏感报错',async()=>{
    const {requests,changed}=await open();
    await click('contracts');
    await pickSelect(find('加载策略 contracts'),'deferred');
    const [url,opts]=requests.mock.calls[1];
    expect(url).toBe('/api/capabilities/update');
    expect(JSON.parse(String(opts.body))).toStrictEqual({session:'s1',workspace:'/empty',revision:'rev',mode:'deferred',id:'s'});
    expect(document.body.textContent).toContain('请刷新再操作');
    expect(document.body.textContent).not.toContain('private fixture');
    expect(requests).toHaveBeenCalledTimes(2);
    expect(changed).not.toHaveBeenCalled();
  });
  it('保留关键词草稿，明确选择后才切换，恢复自动发送 null',async()=>{
    const {requests}=await open((url,data)=>{
      if(!url.endsWith('update'))return;
      return response({...view,revision:'next',items:[{...one,keywords:data.keywords??[],keywordSource:'manual'}]});
    });
    await click('contracts');
    fill(document.querySelector<HTMLInputElement>('.cap-editor input')!,'合同、协议');
    await click('记录');
    expect(button('继续编辑')).toBeTruthy();
    await click('继续编辑');
    await click('保存关键词');
    expect(JSON.parse(String(requests.mock.calls[1][1].body)).keywords).toEqual(['合同','协议']);
    await click('恢复自动');
    expect(JSON.parse(String(requests.mock.calls[2][1].body))).toMatchObject({revision:'next',keywords:null});
  });
  it('设置绑定实际授权版本，无目标不可勾选，摘要估算与本地试搜分开',async()=>{
    const {requests}=await open((url,data)=>{
      if(url.endsWith('preferences'))return response({...view,revision:'new',settings:{...view.settings,summaryBudget:data.summaryBudget}});
      if(url.endsWith('search'))return response({method:'bm25',hits:[]});
    });
    await click('发现');
    expect(document.body.textContent).toContain('估算 6 Token');
    const boxes=document.querySelectorAll<HTMLInputElement>('.cap-permission input');
    expect([...boxes].map(i=>i.disabled)).toEqual([false,true,true]);
    fill(find('摘要预算') as HTMLInputElement,'-1');
    expect(button('保存发现设置').disabled).toBe(true);
    fill(find('摘要预算') as HTMLInputElement,'128');
    await click('保存发现设置');
    expect(JSON.parse(String(requests.mock.calls.at(-1)?.[1].body))).toMatchObject({
      consentVersion:'bound',revision:'rev',allowDecision:false,summaryBudget:128,
    });
    fill(find('自然语言检索') as HTMLInputElement,'合同');
    await click('试搜');
    expect(document.body.textContent).toContain('本地 BM25 · 0 项命中');
    expect(requests.mock.calls.at(-1)?.[0]).toBe('/api/capabilities/search');
  });
  it('仅向需要隐私解锁的本机路由发解锁头，决策服务测试不附会话',async()=>{
    const fetch=vi.fn(async(_path:string,_init:RequestInit)=>response({}));
    vi.stubGlobal('fetch',fetch);
    setVaultUnlockToken('test-only');
    const c=capabilityClient('s','/private');
    const signal=new AbortController().signal;
    await c.view(signal);
    await c.settings({...view.settings,revision:'r',consentVersion:'c'},signal);
    await c.services.test({id:'f',revision:'rr'},signal);
    await c.services.read(signal);
    expect(fetch.mock.calls.map(x=>(x[1].headers as Record<string,string>)['x-cosyee-vault-unlock']))
      .toEqual([undefined,'test-only','test-only',undefined]);
    expect(fetch.mock.calls.map(x=>x[1].redirect)).toEqual(['error','error','error','error']);
    expect(JSON.parse(String(fetch.mock.calls[2][1].body))).toStrictEqual({id:'f',revision:'rr'});
  });
  it('记录失败三秒后重试并清错，隐藏后停止',async()=>{
    vi.useFakeTimers();
    const hidden=vi.spyOn(document,'hidden','get').mockReturnValue(false);
    try {
      const load=vi.fn().mockRejectedValueOnce(Error()).mockResolvedValue([]);
      await mount(<ActivityView initial={[]} load={load}/>);
      expect(host?.textContent).toContain('记录刷新失败');
      await act(async()=>{await vi.advanceTimersByTimeAsync(3000)});
      expect(load).toHaveBeenCalledTimes(2);
      expect(host?.textContent).not.toContain('记录刷新失败');
      hidden.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(6000);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {hidden.mockRestore();vi.useRealTimers()}
  });
  it.each([[502,'目标机器无响应'],[503,'服务暂不可用'],[405,'当前服务版本不支持']] as const)('目录错误 %i 给出对应提示',async(status,text)=>{
    await open(()=>response({},status));
    expect(document.body.textContent).toContain(text);
  });
  it('读取期间可以关闭，写入期间锁定关闭',async()=>{
    const fetch=vi.fn().mockReturnValue(new Promise(()=>{}));
    vi.stubGlobal('fetch',fetch);
    let resolve!:(r:Response)=>void;
    fetch.mockReturnValueOnce(new Promise<Response>(done=>{resolve=done}));
    await mount(<CapabilityCenter session="s" workspace="/empty" engine="pi" onClose={vi.fn()} onChange={vi.fn()}/>);
    expect(find('关闭').hasAttribute('disabled')).toBe(false);
    await act(async()=>resolve(response(view)));
    await click('contracts');
    await pickSelect(find('加载策略 contracts'),'deferred');
    expect(find('关闭').hasAttribute('disabled')).toBe(true);
  });
  it('回执具名，窄屏显示策略，类别翻译保留筛选值和未知值',async()=>{
    await open(()=>response({...view,items:[{...one,category:'shell'},{...another,category:'future'}]}));
    expect(document.querySelector('.cap-receipt[role="img"]')?.getAttribute('aria-label')).toMatch(/^已注册 /);
    expect(details()[0].querySelector('.cap-compact')?.textContent?.trim()).toBe('策略');
    await click('筛选');
    await pickSelect(find('筛选类别'),'shell');
    expect(find('筛选类别').textContent).toContain('终端');
    await click('contracts');
    expect(document.querySelector('.cap-editor')?.textContent).toContain('终端');
    await pickSelect(find('筛选类别'),'future');
    expect(find('筛选类别').textContent).toContain('future');
  });
  it('后台页面主动打开记录仍会取一次最新数据，隐藏期间不续订',async()=>{
    const hidden=vi.spyOn(document,'hidden','get').mockReturnValue(true);
    try {
      const {requests}=await open(url=>url.endsWith('/events')?response([
        {correlation:'new-event',name:'newly-finished',stage:'success',elapsedMs:34,at:11},
      ]):undefined);
      await click('记录');
      expect(document.body.textContent).toContain('newly-finished');
      await act(async()=>{document.dispatchEvent(new Event('visibilitychange'))});
      expect(requests.mock.calls.filter(([path])=>path.endsWith('/events'))).toHaveLength(1);
    } finally {hidden.mockRestore()}
  });
  it('按关联编号归并时间线，区分取消请求和已执行的写入',async()=>{
    const base={name:'send',at:100,elapsedMs:0,correlation:'same'};
    await mount(<ActivityList events={[
      {...base,stage:'running'}, {...base,stage:'cancel-requested',elapsedMs:12},
      {...base,stage:'success',elapsedMs:13,resultWithheld:true,sideEffectsPossible:true},
      {...base,correlation:'other',stage:'denied'},
    ]}/>);
    expect(host?.querySelectorAll('details')).toHaveLength(2);
    expect(host?.textContent).toContain('已请求取消');
    expect(host?.textContent).toContain('成功');
    expect(host?.textContent).toContain('写入可能已经生效');
    expect(host?.textContent).toContain('已拦截返回内容');
  });
});

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isMainEngineId, type CapabilityOverview } from '@cosyee/shared';
import { capabilityClient, isVaultLockedError, type CapabilityClient } from '../../core/api';
import { ENGINE_NAME } from '../../core/engineNames';
import { defaultVaultMemoClient } from '../../core/vault/memoClient';
import { UnlockDialog } from '../vault/memo/UnlockDialog';
import { Button } from '../kit/Button';
import { Dialog } from '../kit/Dialog';
import { SegmentedControl } from '../kit/SegmentedControl';
import { CapabilityDirectory } from './CapabilityDirectory';
import { DiscoverySettings } from './DiscoverySettings';
import { SkillImportPanel } from './SkillImportPanel';
import { DecisionServices } from './DecisionServices';
import { ActivityView } from './ActivityView';
import './CapabilityCenter.css';

const tabs=[
  {value:'list',label:'目录'}, {value:'import',label:'技能同步'}, {value:'discover',label:'发现'},
  {value:'services',label:'决策服务'}, {value:'activity',label:'记录'},
] as const;
type Tab = typeof tabs[number]['value'];
interface Props {
  session:string;
  workspace:string;
  engine:string;
  onClose:()=>void;
  onChange:()=>void;
}
function failure(error:unknown) {
  const status=(error as {status?:number} | null)?.status;
  switch(status){
    case 401: case 403: return '请在本机已登录的界面操作。';
    case 404: return '当前目录或会话已不可用。';
    case 405: return '当前服务版本不支持该操作。';
    case 502: return '上游服务或目标机器无响应。';
    case 503: return '服务暂不可用，请稍后重试。';
    case 409: return '目录、账号或会话已更改，请刷新再操作。';
    case 400: return '未能应用更改，请检查当前权限和设置。';
    default: return '操作结果未确认，请刷新核对。';
  }
}
export function CapabilityCenter({session,workspace,engine,onClose,onChange}:Props) {
  const client=useMemo(()=>capabilityClient(session,workspace),[session,workspace]);
  const [tab,setTab]=useState<Tab>('list');
  const [pending,setPending]=useState<Tab>();
  const [dirty,setDirty]=useState(false);
  const [reading,setReading]=useState(false);
  const [writing,setWriting]=useState(false);
  const busy=reading||writing;
  async function write<T,>(request:()=>Promise<T>) {
    setWriting(true);
    try { return await request() }
    finally { setWriting(false) }
  }
  const [view,setView]=useState<CapabilityOverview>();
  const [notice,setNotice]=useState('');
  const [error,setError]=useState('');
  const [challenge,setChallenge]=useState(false);
  const live=useRef<AbortController|null>(null);
  const handleLock=useCallback((e:unknown)=>{
    if (!isVaultLockedError(e)) return false;
    setChallenge(true);
    return true;
  },[]);
  const run=useCallback(async (request:CapabilityClient['view'],done?:string)=>{
    if (live.current) return false;
    const c=live.current=new AbortController();
    const setBusy=done ? setWriting : setReading;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      const result=await request(c.signal);
      if (c.signal.aborted) return false;
      setView(result);
      if (done) {
        setDirty(false);
        setPending(undefined);
        setNotice(done);
      }
      return true;
    } catch(e) {
      if (!c.signal.aborted && !handleLock(e)) setError(failure(e));
      return false;
    } finally {
      if (live.current===c) {live.current=null;setBusy(false)}
    }
  },[handleLock]);
  useEffect(()=>{
    void run(client.view);
    return ()=>{live.current?.abort();live.current=null};
  },[client,run]);
  function go(next:Tab) {
    setPending(undefined);
    setDirty(false);
    setTab(next);
    setNotice('');
    setError('');
    if (next==='list'||next==='discover') void run(client.view);
  }
  const saveDecision:CapabilityClient['services']['save']=async(value,signal)=>{
    try {
      const result=await write(()=>client.services.save(value,signal));
      if (!signal.aborted) void run(client.view);
      return result;
    } catch(e) { if (!signal.aborted) handleLock(e); throw e }
  };
  const testDecision:CapabilityClient['services']['test']=async(value,signal)=>{
    try { return await client.services.test(value,signal) }
    catch(e) { if (!signal.aborted) handleLock(e); throw e }
  };
  // Every action is scoped to this mounted session. Reads and tests never submit a configuration.
  return <>
    <Dialog title={'能力管理 · '+(isMainEngineId(engine)?ENGINE_NAME[engine]:engine)} label="能力管理" size="xl" dismiss="form" className="cap-center"
      busy={writing} onClose={onClose} guard={dirty ? {text:'放弃未保存的更改？',keep:'继续编辑',discard:'放弃更改'}:null}>
      <div className="cap-stack cap-body">
        <div className="cap-row cap-nav">
          <SegmentedControl size="sm" aria-label="能力管理视图" items={tabs} value={tab}
            onChange={next=>{if(next!==tab)dirty?setPending(next):go(next)}} disabled={busy} />
          {(tab==='list'||tab==='discover') &&
            <Button variant="ghost" size="sm" loading={busy} disabled={dirty} onClick={()=>void run(client.view)}>刷新目录</Button>}
        </div>
        {pending && dirty && <div className="cap-row" role="alert">
          <span className="cap-grow">切换前放弃未保存的更改？</span>
          <Button onClick={()=>setPending(undefined)}>继续编辑</Button>
          <Button variant="danger" onClick={()=>go(pending)}>放弃并切换</Button>
        </div>}
        {error && <div role="alert" className="cap-warn">{error}</div>}
        {notice && <div role="status">{notice}</div>}
        {tab==='services' && <DecisionServices {...client.services} save={saveDecision} test={testDecision} onDirty={setDirty}/>}
        {tab==='import' && <SkillImportPanel scan={client.scan} sync={async(rows,signal)=>{
          const results=await write(()=>client.sync(rows,signal));
          if (!signal.aborted && results.some(r=>r.outcome==='installed'||r.outcome==='updated')) {
            onChange();
            void run(client.view);
          }
          return results;
        }}/>}
        {tab==='activity' && <ActivityView initial={view?.events??[]} load={client.events}/>}
        {view && tab==='discover' && <DiscoverySettings key={view.revision+view.consentVersion}
          view={view} find={client.find} onDirty={setDirty} busy={busy}
          save={value=>run(signal=>client.settings(value,signal),'已保存发现设置')}/>}
        {view && tab==='list' && <CapabilityDirectory view={view} dirty={dirty} onDirty={setDirty} busy={busy}
          save={async value=>{
            const ok=await run(signal=>client.edit(value,signal),'已更新当前项目和账号的策略');
            if (ok) onChange();
            return ok;
          }}/>}
        {!view && busy && <span role="status">正在读取目录…</span>}
      </div>
    </Dialog>
    {challenge && <UnlockDialog client={defaultVaultMemoClient} onCancel={()=>setChallenge(false)}
      onUnlocked={()=>{setChallenge(false);setNotice('已解锁，请重新确认当前操作。')}} />}
  </>;
}

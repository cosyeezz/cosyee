import React,{useState} from 'react'
import {createRoot} from 'react-dom/client'
import './src/styles/tokens.css'
import './src/ui/kit/kit.css'
import './src/styles/motion.css'
import {Button,Switch,SegmentedControl,Badge,Dialog,TextField} from './src/ui/kit'
import './stone-demo.css'
function Demo(){
 const [look,setLook]=useState('new'),[light,setLight]=useState(false),[open,setOpen]=useState(false),[busy,setBusy]=useState(false),[running,setRunning]=useState(false),[name,setName]=useState('每周工作摘要'),[done,setDone]=useState(false)
 return <main>
 <header><strong>暖石墨</strong><SegmentedControl aria-label="版本" items={[{value:'old',label:'现有'},{value:'new',label:'优化稿'}]} value={look} onChange={v=>{setLook(v);document.documentElement.dataset.look=v}}/><Button variant="ghost" onClick={()=>{setLight(!light);document.documentElement.dataset.theme=light?'dark':'light'}}>{light?'切到深色':'切到浅色'}</Button></header>
 <article>
 <div className="line"><h1>定时任务</h1><Badge variant={done?'ok':'warn'}>{done?'已保存':'待保存'}</Badge></div>
 <label htmlFor="task">任务名称</label><TextField disabled={busy} id="task" value={name} onChange={e=>{setName(e.target.value);setDone(false)}} invalid={!name.trim()}/>
 {!name.trim()&&<small role="alert">请填写任务名称</small>}
 <div className="line"><div><b>自动运行</b><p>每周一上午 9 点生成摘要</p></div><Switch disabled={busy} defaultChecked aria-label="自动运行" onCheckedChange={()=>setDone(false)}/></div>
 <footer><Badge variant="ok">服务正常</Badge><Button loading={running} onClick={()=>setOpen(true)} disabled={!name.trim()}>试运行</Button><Button variant="primary" disabled={!name.trim()||done} loading={busy} onClick={()=>{setBusy(true);setTimeout(()=>{setBusy(false);setDone(true)},900)}}>保存任务</Button></footer>
 </article>
 {open&&<Dialog dismiss="outside" title="试运行" onClose={()=>setOpen(false)} footer={d=><><Button onClick={()=>d.close()}>取消</Button><Button variant="primary" onClick={()=>d.leave(()=>{setOpen(false);setRunning(true);setTimeout(()=>setRunning(false),900)})}>模拟运行</Button></>}><div style={{overflowWrap:'anywhere'}}>「{name}」仅在本页模拟，不会发送消息。</div></Dialog>}
 </main>
}
createRoot(document.getElementById('root')!).render(<Demo/>)


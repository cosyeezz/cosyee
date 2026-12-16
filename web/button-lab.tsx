import React,{useState,useEffect,useRef, type ReactNode} from 'react'
import {createRoot} from 'react-dom/client'
import './src/styles/tokens.css'
import './src/ui/kit/kit.css'
import './src/styles/motion.css'
import {Button,TextField,SegmentedControl,type ButtonProps} from './src/ui/kit'
import './button-lab.css'
const Mode=React.createContext(false)
function Action({children,loading,...props}:ButtonProps){
 const [busy,set]=useState(false)
 const timer=useRef<number>()
 useEffect(()=>()=>clearTimeout(timer.current),[])
 const revised=React.useContext(Mode)
 return <Button {...props} loading={loading||busy} onClick={()=>{set(true);timer.current=window.setTimeout(()=>set(false),1200)}}>{revised&&typeof children==='string'?<span className="caption">{children}</span>:children}</Button>
}
function Scene({title,note,children}:{title:string,note:string,children:(next:boolean)=>ReactNode}){
 return <section><h2>{title}</h2><p>{note}</p><div className="pair">{[false,true].map(next=><Mode.Provider value={next} key={String(next)}><div className={next?'sample new':'sample old'}><small>{next?'优化稿':'现有'}</small>{children(next)}</div></Mode.Provider>)}</div></section>
}
function App(){
 const [width,setWidth]=useState('wide')
 const [long,toggle]=useState(false)
 const [theme,setTheme]=useState(document.documentElement.dataset.theme||'dark')
 return <main className={width}><header><h1>Button · 场景调试</h1><div className="bar"><SegmentedControl aria-label="容器宽度" value={width} items={[{value:'wide',label:'常规'},{value:'narrow',label:'窄栏'}]} onChange={setWidth}/><Button aria-pressed={long} onClick={()=>toggle(!long)}>{long?'恢复文案':'长文案'}</Button><Button onClick={()=>{const next=theme==='light'?'dark':'light';document.documentElement.dataset.theme=next;setTheme(next)}}>{theme==='light'?'切到深色':'切到浅色'}</Button></div></header>
 <p>两列使用同一套 Button。点击模拟加载，Tab 查看焦点。所有操作仅在本页演示。</p>
 <Scene title="代理提示 · 单个操作" note="提示可以换行，操作保持完整。">{()=> <div className="notice"><span>{long?'代理未就绪：连接超时，请检查本机网络设置':'代理未就绪'}</span><Action size="sm" variant="ghost">打开代理设置</Action></div>}</Scene>
 <Scene title="安卓设备 · 行内编辑" note="输入框和按钮居中对齐，空间不足时整组操作另起一行。">{()=> <div className="rename"><TextField aria-label="新设备名" defaultValue="Pixel_9"/><Action variant="primary">{long?'保存新的设备名称':'保存名称'}</Action><Action>取消</Action></div>}</Scene>
 <Scene title="浏览器扩展 · 图标和文字" note="小尺寸工具区，加载时图标与文字一起让位。">{()=> <div className="bar"><Action size="sm" variant="primary">{long?'安装浏览器扩展到本机':'安装到本机'}</Action><Action size="sm"><Icon name="folder-open" size={14}/>打开文件夹</Action></div>}</Scene>
 <Scene title="文件上传 · 三个操作" note="点击上传体验进度和取消。窄栏优先保留主要操作。">{next=><Upload next={next} long={long}/>}</Scene>
 <Scene title="隐私库 · 危险确认" note="保留完整后果说明，放不下时改为纵向排列。">{()=> <><strong>确认替换整个隐私库</strong><p>恢复点之后的修改可能丢失。</p><div className="ui-dialog__footer risk"><Action>取消</Action><Action variant="danger">{long?'确认替换整个隐私库并离线复核':'确认替换并离线复核'}</Action></div></>}</Scene>
 <Scene title="状态对照" note="每行依次为常规、小尺寸、禁用、加载。">{()=> <>{(['neutral','ghost','primary','danger'] as const).map((variant,i)=><div className="bar states" key={variant}>{[0,1,2,3].map(j=><Action key={j} variant={variant} size={j===1?'sm':'md'} disabled={j===2} loading={j===3}>{['编辑','取消','保存','删除'][i]}</Action>)}</div>)}</>}</Scene>
 </main>
}
import {Icon} from './src/ui/icons/Icon'
function Upload({next,long}:{next:boolean,long:boolean}){
 const [pct,set]=useState(0)
 const busy=pct>0
 useEffect(()=>{if(!busy)return;const id=setInterval(()=>set(v=>v>=95?0:v+5),200);return()=>clearInterval(id)},[busy])
 return <><p aria-live="polite">{busy?'上传中 '+pct+'%':'报告.pdf · 2.4 MB'}</p><div className={'ui-dialog__footer upload'+(long?' long':'')}>
 <Button variant="ghost" onClick={()=>set(0)}>{busy?'取消上传':'取消'}</Button>
 {(!busy||next)&&<Action disabled={busy}>{long?'重新选择文件':'重新选择'}</Action>}
 <Button variant="primary" loading={busy} onClick={()=>set(5)}>{busy&&!next?'上传中 '+pct+'%':long?'上传所选文件':'上传'}</Button></div></>
}
createRoot(document.getElementById('root')!).render(<App/>)

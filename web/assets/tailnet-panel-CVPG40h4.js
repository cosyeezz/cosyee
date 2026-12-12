import{r as c,j as t}from"./index-DITpDdsM.js";import x from"./TailnetPanel-DXNQdJ0P.js";import"./browser-DTVcFm4b.js";/* empty css                     */const m=864e5;function y(){const o=Date.now(),l=i=>new Date(o+i).toISOString();return[{id:"d-self",nodeId:"n-self",name:"dane-pc",dnsName:"dane-pc.tail1a2b3.ts.net",hostName:"dane-pc",addresses:["100.127.11.101"],os:"Windows",self:!0,online:!0,lastSeen:null,clientVersion:"1.80.2",updateAvailable:!1,keyExpiry:null,keyExpiryDisabled:!0,expired:!1,tags:[],cosyee:null},{id:"d-home",nodeId:"n-home",name:"home-server",dnsName:"home-server.tail1a2b3.ts.net",hostName:"home-server",addresses:["100.106.9.14"],os:"Linux",self:!1,online:!0,lastSeen:null,clientVersion:"1.76.1",updateAvailable:!0,keyExpiry:null,keyExpiryDisabled:!0,expired:!1,tags:["tag:cosyee"],cosyee:null},{id:"d-mac",nodeId:"n-mac",name:"danedemacbook-pro",dnsName:"danedemacbook-pro.tail1a2b3.ts.net",hostName:"danedemacbook-pro",addresses:["100.108.140.0"],os:"macOS",self:!1,online:!0,lastSeen:null,clientVersion:"1.80.2",updateAvailable:!1,keyExpiry:l(6*m),keyExpiryDisabled:!1,expired:!1,tags:[],cosyee:null},{id:"d-nas",nodeId:"n-nas",name:"nas",dnsName:"nas.tail1a2b3.ts.net",hostName:"nas",addresses:["100.90.2.7"],os:"Linux",self:!1,online:!0,lastSeen:null,clientVersion:"1.74.0",updateAvailable:!0,keyExpiry:null,keyExpiryDisabled:!0,expired:!1,tags:["tag:cosyee"],cosyee:null},{id:"d-pixel",nodeId:"n-pixel",name:"pixel-8",dnsName:"pixel-8.tail1a2b3.ts.net",hostName:"pixel-8",addresses:["100.70.3.21"],os:"Android",self:!1,online:!0,lastSeen:null,clientVersion:"1.80.0",updateAvailable:!1,keyExpiry:null,keyExpiryDisabled:!1,expired:!1,tags:[],cosyee:null},{id:"d-old",nodeId:"n-old",name:"old-laptop",dnsName:"old-laptop.tail1a2b3.ts.net",hostName:"old-laptop",addresses:["100.64.8.2"],os:"Windows",self:!1,online:!1,lastSeen:l(-32*m),clientVersion:"1.62.0",updateAvailable:!1,keyExpiry:null,keyExpiryDisabled:!1,expired:!1,tags:[],cosyee:null},{id:"d-rpi",nodeId:"n-rpi",name:"rpi",dnsName:"rpi.tail1a2b3.ts.net",hostName:"rpi",addresses:["100.99.1.1"],os:"Linux",self:!1,online:!1,lastSeen:l(-3*m),clientVersion:"1.70.0",updateAvailable:!1,keyExpiry:null,keyExpiryDisabled:!1,expired:!1,tags:[],cosyee:null}]}function h(o){const l=(i,d,n,e)=>({key:i,label:d,value:n,want:e,ok:n===e});return{nodeId:"n-self",name:"dane-pc",host:"100.127.11.101",dnsName:"dane-pc.tail1a2b3.ts.net",targetOs:"Windows",online:!0,local:!0,method:"rdp",port:3389,portOpen:!0,client:{name:"远程桌面连接",installed:!0,version:null,latest:null,source:"system"},credential:{needed:!0,username:!0,password:!0,saved:!0,savedUser:null},ready:!1,issues:o?[{code:"host-tuning",text:"远程桌面没有开启流畅度优化：帧率上限 30、CPU 软件编码，连上后还会自动切到省带宽模式。开启后需重启电脑生效。",action:"tune-host"}]:[],notes:[],rdpDownload:!0,hostStatus:{native:{name:"远程桌面",enabled:!0,port:3389},rustdesk:{installed:!0,version:"1.3.2",directPort:!0},tuning:{items:[l("DWMFRAMEINTERVAL","帧率上限 60",o?null:15,15),l("AVC444ModePreferred","H.264 4:4:4",o?null:1,1),l("AVCHardwareEncodePreferred","硬件编码",o?null:1,1),l("GraphicsProfile","可伸缩图形",1,1),l("ImageQuality","高画质",2,2)],ok:!o,pendingReboot:!1}},job:null}}function f(o,l){let i=o,d=o?{configured:!0,clientIdHint:"k123ABC…",tags:["tag:cosyee"]}:{configured:!1,clientIdHint:"",tags:["tag:cosyee"]},n=y();return{tailnetCred:async()=>structuredClone(d),tailnetSaveCred:async e=>{var s;return i=!0,d={configured:!0,clientIdHint:`${e.clientId.slice(0,6)}…`,tags:(s=e.tags)!=null&&s.length?e.tags:["tag:cosyee"]},structuredClone(d)},tailnetClearCred:async()=>(i=!1,d={configured:!1,clientIdHint:"",tags:["tag:cosyee"]},{ok:!0}),tailnetDevices:async()=>({managed:i,tailnet:"tail1a2b3.ts.net",devices:structuredClone(i?n:n.map(e=>({...e,updateAvailable:null,keyExpiryDisabled:null})))}),tailnetDeleteDevice:async e=>(n=n.filter(s=>s.id!==e),{ok:!0}),tailnetRenameDevice:async(e,s)=>(n=n.map(a=>a.id===e||e==="self"&&a.self?{...a,name:s,hostName:s,dnsName:`${s}.tail1a2b3.ts.net`}:a),{ok:!0}),tailnetSetKeyExpiry:async(e,s)=>(n=n.map(a=>a.id===e?{...a,keyExpiryDisabled:s}:a),{ok:!0}),tailnetPruneDevices:async e=>{const s=Date.now()-e*m,a=n.filter(r=>!r.self&&!r.online&&r.lastSeen&&Date.parse(r.lastSeen)<s);return n=n.filter(r=>!a.some(u=>u.id===r.id)),{days:e,deleted:a.map(r=>({id:r.id,name:r.name})),failed:[]}},tailnetCreateAuthKey:async e=>{var a;const s="tskey-auth-kDemo998877665544332211";return{id:"k-demo",key:s,created:new Date().toISOString(),expires:new Date(Date.now()+m).toISOString(),tags:(a=e==null?void 0:e.tags)!=null&&a.length?e.tags:d.tags,reusable:!!(e!=null&&e.reusable),ephemeral:!!(e!=null&&e.ephemeral),preauthorized:(e==null?void 0:e.preauthorized)??!0,command:`tailscale up --auth-key=${s}`}},...l?{remoteCheck:async()=>structuredClone(l),remoteConnect:async()=>({ok:!0,message:"已打开远程桌面连接"}),remoteAction:async()=>({ok:!0,message:"正在写入注册表（需要管理员授权）"}),remoteRdpUrl:e=>`/api/remote/${encodeURIComponent(e)}/rdp`}:{}}}function j(){const[o,l]=c.useState(()=>{const r=new URLSearchParams(location.search).get("theme");return r==="light"||r==="dark"?r:document.documentElement.dataset.theme==="light"?"light":"dark"});c.useLayoutEffect(()=>{document.documentElement.dataset.theme=o},[o]),c.useEffect(()=>{const r=document.documentElement,u=new MutationObserver(()=>{const p=r.dataset.theme;(p==="dark"||p==="light")&&l(g=>g===p?g:p)});return u.observe(r,{attributes:!0,attributeFilter:["data-theme"]}),()=>u.disconnect()},[]);const i=c.useMemo(()=>f(!0),[]),d=c.useMemo(()=>f(!1),[]),n=new URLSearchParams(location.search).get("remote"),e=c.useMemo(()=>f(!0,h(!0)),[]),s=c.useMemo(()=>f(!0,h(!1)),[]),a=c.useMemo(()=>({nodeId:"n-self",name:"dane-pc"}),[]);return t.jsxs("div",{className:"tn-dev",children:[t.jsx("style",{children:v}),t.jsxs("header",{className:"tn-dev__head",children:[t.jsxs("div",{children:[t.jsx("h1",{className:"tn-dev__title",children:"Tailscale 面板 · 真实组件预览"}),t.jsx("p",{className:"tn-dev__sub",children:"已配置 OAuth 凭据（左）与未配置凭据展开态（右）对比"})]}),t.jsxs("div",{className:"tn-dev__seg",children:[t.jsx("button",{type:"button",className:o==="dark"?"is-on":"",onClick:()=>l("dark"),children:"深色"}),t.jsx("button",{type:"button",className:o==="light"?"is-on":"",onClick:()=>l("light"),children:"浅色"})]})]}),t.jsx("main",{className:"tn-dev__grid",children:n?t.jsxs(t.Fragment,{children:[t.jsxs("section",{className:"tn-dev__col",children:[t.jsxs("div",{className:"tn-dev__cap",children:["本机 Windows 被控端 · ",n==="ok"?"5 项优化都已开启":"3 项未设置，可一键开启"]}),t.jsx(x,{open:!0,inline:!0,onClose:()=>{},client:n==="ok"?s:e,remoteRequest:a})]}),t.jsxs("section",{className:"tn-dev__col",children:[t.jsx("div",{className:"tn-dev__cap",children:n==="ok"?"3 项未设置，可一键开启":"5 项优化都已开启"}),t.jsx(x,{open:!0,inline:!0,onClose:()=>{},client:n==="ok"?e:s,remoteRequest:a})]})]}):t.jsxs(t.Fragment,{children:[t.jsxs("section",{className:"tn-dev__col",children:[t.jsx("div",{className:"tn-dev__cap",children:"已配置凭据"}),t.jsx(x,{open:!0,inline:!0,onClose:()=>{},client:i})]}),t.jsxs("section",{className:"tn-dev__col",children:[t.jsx("div",{className:"tn-dev__cap",children:"未配置凭据"}),t.jsx(x,{open:!0,inline:!0,onClose:()=>{},client:d,defaultCredFormOpen:!0})]})]})})]})}const v=`
.tn-dev {
  min-height: 100vh;
  padding: 24px 28px 64px;
  background: var(--ambient), var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
}
.tn-dev__head {
  max-width: 860px;
  margin: 0 auto 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.tn-dev__title { margin: 0; font-size: 16px; font-weight: 650; }
.tn-dev__sub { margin: 4px 0 0; font-size: 12px; color: var(--text-3); }
.tn-dev__seg {
  display: inline-flex;
  padding: 2px;
  gap: 2px;
  border-radius: 9px;
  background: var(--bg-sidebar);
  border: 1px solid var(--border);
}
.tn-dev__seg button {
  border: 0;
  border-radius: 7px;
  padding: 4px 12px;
  font-size: 12px;
  color: var(--text-3);
  background: transparent;
  cursor: pointer;
}
.tn-dev__seg button.is-on {
  background: var(--bg-elev);
  color: var(--text);
  font-weight: 600;
}
.tn-dev__grid {
  max-width: 860px;
  margin: 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: center;
  gap: 32px;
}
.tn-dev__col {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: 100%;
}
.tn-dev__cap {
  font-size: 12px;
  color: var(--text-3);
}
`;export{j as default};

import{r as d,j as s}from"./index-DO7PQTqk.js";import u from"./TailnetPanel-B5e_Iwh_.js";import"./browser-DfzyKp2N.js";/* empty css                     */const c=864e5;function x(){const i=Date.now(),l=o=>new Date(i+o).toISOString();return[{id:"d-self",nodeId:"n-self",name:"dane-pc",dnsName:"dane-pc.tail1a2b3.ts.net",hostName:"dane-pc",addresses:["100.127.11.101"],os:"Windows",self:!0,online:!0,lastSeen:null,clientVersion:"1.80.2",updateAvailable:!1,keyExpiry:null,keyExpiryDisabled:!0,expired:!1,tags:[],cosyee:null},{id:"d-home",nodeId:"n-home",name:"home-server",dnsName:"home-server.tail1a2b3.ts.net",hostName:"home-server",addresses:["100.106.9.14"],os:"Linux",self:!1,online:!0,lastSeen:null,clientVersion:"1.76.1",updateAvailable:!0,keyExpiry:null,keyExpiryDisabled:!0,expired:!1,tags:["tag:cosyee"],cosyee:null},{id:"d-mac",nodeId:"n-mac",name:"danedemacbook-pro",dnsName:"danedemacbook-pro.tail1a2b3.ts.net",hostName:"danedemacbook-pro",addresses:["100.108.140.0"],os:"macOS",self:!1,online:!0,lastSeen:null,clientVersion:"1.80.2",updateAvailable:!1,keyExpiry:l(6*c),keyExpiryDisabled:!1,expired:!1,tags:[],cosyee:null},{id:"d-nas",nodeId:"n-nas",name:"nas",dnsName:"nas.tail1a2b3.ts.net",hostName:"nas",addresses:["100.90.2.7"],os:"Linux",self:!1,online:!0,lastSeen:null,clientVersion:"1.74.0",updateAvailable:!0,keyExpiry:null,keyExpiryDisabled:!0,expired:!1,tags:["tag:cosyee"],cosyee:null},{id:"d-pixel",nodeId:"n-pixel",name:"pixel-8",dnsName:"pixel-8.tail1a2b3.ts.net",hostName:"pixel-8",addresses:["100.70.3.21"],os:"Android",self:!1,online:!0,lastSeen:null,clientVersion:"1.80.0",updateAvailable:!1,keyExpiry:null,keyExpiryDisabled:!1,expired:!1,tags:[],cosyee:null},{id:"d-old",nodeId:"n-old",name:"old-laptop",dnsName:"old-laptop.tail1a2b3.ts.net",hostName:"old-laptop",addresses:["100.64.8.2"],os:"Windows",self:!1,online:!1,lastSeen:l(-32*c),clientVersion:"1.62.0",updateAvailable:!1,keyExpiry:null,keyExpiryDisabled:!1,expired:!1,tags:[],cosyee:null},{id:"d-rpi",nodeId:"n-rpi",name:"rpi",dnsName:"rpi.tail1a2b3.ts.net",hostName:"rpi",addresses:["100.99.1.1"],os:"Linux",self:!1,online:!1,lastSeen:l(-3*c),clientVersion:"1.70.0",updateAvailable:!1,keyExpiry:null,keyExpiryDisabled:!1,expired:!1,tags:[],cosyee:null}]}function m(i){let l=i,o=i?{configured:!0,clientIdHint:"k123ABC…",tags:["tag:cosyee"]}:{configured:!1,clientIdHint:"",tags:["tag:cosyee"]},n=x();return{tailnetCred:async()=>structuredClone(o),tailnetSaveCred:async e=>{var t;return l=!0,o={configured:!0,clientIdHint:`${e.clientId.slice(0,6)}…`,tags:(t=e.tags)!=null&&t.length?e.tags:["tag:cosyee"]},structuredClone(o)},tailnetClearCred:async()=>(l=!1,o={configured:!1,clientIdHint:"",tags:["tag:cosyee"]},{ok:!0}),tailnetDevices:async()=>({managed:l,tailnet:"tail1a2b3.ts.net",devices:structuredClone(l?n:n.map(e=>({...e,updateAvailable:null,keyExpiryDisabled:null})))}),tailnetDeleteDevice:async e=>(n=n.filter(t=>t.id!==e),{ok:!0}),tailnetRenameDevice:async(e,t)=>(n=n.map(a=>a.id===e||e==="self"&&a.self?{...a,name:t,hostName:t,dnsName:`${t}.tail1a2b3.ts.net`}:a),{ok:!0}),tailnetSetKeyExpiry:async(e,t)=>(n=n.map(a=>a.id===e?{...a,keyExpiryDisabled:t}:a),{ok:!0}),tailnetPruneDevices:async e=>{const t=Date.now()-e*c,a=n.filter(r=>!r.self&&!r.online&&r.lastSeen&&Date.parse(r.lastSeen)<t);return n=n.filter(r=>!a.some(p=>p.id===r.id)),{days:e,deleted:a.map(r=>({id:r.id,name:r.name})),failed:[]}},tailnetCreateAuthKey:async e=>{var a;const t="tskey-auth-kDemo998877665544332211";return{id:"k-demo",key:t,created:new Date().toISOString(),expires:new Date(Date.now()+c).toISOString(),tags:(a=e==null?void 0:e.tags)!=null&&a.length?e.tags:o.tags,reusable:!!(e!=null&&e.reusable),ephemeral:!!(e!=null&&e.ephemeral),preauthorized:(e==null?void 0:e.preauthorized)??!0,command:`tailscale up --auth-key=${t}`}}}}function v(){const[i,l]=d.useState(()=>{const e=new URLSearchParams(location.search).get("theme");return e==="light"||e==="dark"?e:document.documentElement.dataset.theme==="light"?"light":"dark"});d.useLayoutEffect(()=>{document.documentElement.dataset.theme=i},[i]),d.useEffect(()=>{const e=document.documentElement,t=new MutationObserver(()=>{const a=e.dataset.theme;(a==="dark"||a==="light")&&l(r=>r===a?r:a)});return t.observe(e,{attributes:!0,attributeFilter:["data-theme"]}),()=>t.disconnect()},[]);const o=d.useMemo(()=>m(!0),[]),n=d.useMemo(()=>m(!1),[]);return s.jsxs("div",{className:"tn-dev",children:[s.jsx("style",{children:f}),s.jsxs("header",{className:"tn-dev__head",children:[s.jsxs("div",{children:[s.jsx("h1",{className:"tn-dev__title",children:"Tailscale 面板 · 真实组件预览"}),s.jsx("p",{className:"tn-dev__sub",children:"已配置 OAuth 凭据（左）与未配置凭据展开态（右）对比"})]}),s.jsxs("div",{className:"tn-dev__seg",children:[s.jsx("button",{type:"button",className:i==="dark"?"is-on":"",onClick:()=>l("dark"),children:"深色"}),s.jsx("button",{type:"button",className:i==="light"?"is-on":"",onClick:()=>l("light"),children:"浅色"})]})]}),s.jsxs("main",{className:"tn-dev__grid",children:[s.jsxs("section",{className:"tn-dev__col",children:[s.jsx("div",{className:"tn-dev__cap",children:"已配置凭据"}),s.jsx(u,{open:!0,inline:!0,onClose:()=>{},client:o})]}),s.jsxs("section",{className:"tn-dev__col",children:[s.jsx("div",{className:"tn-dev__cap",children:"未配置凭据"}),s.jsx(u,{open:!0,inline:!0,onClose:()=>{},client:n,defaultCredFormOpen:!0})]})]})]})}const f=`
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
`;export{v as default};

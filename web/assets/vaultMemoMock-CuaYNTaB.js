import{a4 as I}from"./index-Dxi4FG7o.js";const D=i=>new Promise(r=>setTimeout(r,i)),p=i=>`${String(i).padStart(13,"0")}-0000-dev`,z=[{key:"login",label:"账号密码",builtin:!0,rev:1,updated:p(Date.UTC(2026,10,1)),params:[{key:"url",label:"网址",kind:"url",multi:!0},{key:"username",label:"用户名",kind:"text"},{key:"password",label:"密码",kind:"secret",sensitive:!0}]},{key:"note",label:"备忘",builtin:!0,rev:1,updated:p(Date.UTC(2026,10,1)),params:[]},{key:"otp",label:"动态验证码",builtin:!0,aliases:["2FA","TOTP","两步验证"],rev:1,updated:p(Date.UTC(2026,10,1)),params:[{key:"seed",label:"密钥种子",kind:"otp-seed",sensitive:!0},{key:"algorithm",label:"算法",kind:"text"},{key:"digits",label:"位数",kind:"number"},{key:"period",label:"周期",kind:"number"}]}];function A(){const i=Date.now(),r=6e4,u=60*r,a=24*u,s=(h,y,S,x,e,t,o={})=>{const n=i-t;return{id:h,rev:1,title:y,note:e,types:S,tags:x,params:{},custom:{},ui:{},uses:0,local:{},del:null,mergedInto:null,createdHlc:p(n-2*u),updatedHlc:p(n),...o}},m="vless://00000000-0000-4000-8000-000000000000@203.0.113.10:443?encryption=none&security=reality&sni=example.org&fp=chrome&flow=xtls-rprx-vision&type=tcp#kr-direct",c=[s("note-kr","韩国节点 kr-direct（首尔 116 直出）",["note"],["xray","代理","韩国"],`首尔直出节点，复制下方链接导入客户端。示例地址仅用于演示。

${m}

登录命令为 \`ssh seoul\`。

\`\`\`json
{ "tag": "kr-direct", "port": 443 }
\`\`\`

[节点说明](https://example.org/kr-direct)`,r,{ui:{"pins.demo1":{label:"导入链接",text:m,at:1}}}),s("note-1","Q4 发布检查清单",["note"],["工作"],`## 发布前确认

- 核对数据库迁移脚本可回滚
- 检查监控告警阈值与通知群
- 灰度发布 10% 观察 30 分钟

\`\`\`bash
npm --prefix server run build
npm --prefix web run test
\`\`\``,8*r,{ui:{source:"session",pinnedAt:Date.now()},uses:6}),s("note-2","客厅弱电箱接线记录",["note"],["家里","装修"],`## 光猫与路由拓扑

- 主光猫桥接模式，拨号交给主路由
- 卧室与书房各走一根六类网线
- 电视柜预留双口面板

\`\`\`text
光猫(LAN1) -> 主路由(WAN) -> 8口交换机 -> 各房间
\`\`\``,5*u,{ui:{source:"photo",photo:{id:"att-1",mime:"image/png",size:2048}},uses:2}),s("note-3","孩子体检与疫苗时间",["note"],["家里","孩子"],`## 近期安排

- 下周三上午 9:00 社区卫生服务中心
- 带上预防接种本和医保卡
- 提前一天晚上 10 点后禁食

\`\`\`text
地址：阳光街道卫生服务中心 2 楼儿保科
电话：010-5555-0192
\`\`\``,2*a,{ui:{source:"manual"},uses:4}),s("note-4","厨房橱柜尺寸备忘",["note"],["装修"],`## 复尺数据

- 烟机中心距左墙 1150mm
- 洗碗机预留净宽 605mm，深度 580mm
- 水槽下留 2 个五孔插座（小厨宝 + 净水器）

\`\`\`yaml
台面高度: 860mm
吊柜下沿: 1580mm
挡水条: 45mm
\`\`\``,7*a,{ui:{source:"photo"},uses:1}),s("note-5","每周代码评审要点",["note"],["工作"],`## 关注清单

- 错误路径是否保留原始上下文
- 异步竞态是否用序号或 AbortController 保护
- 公共组件改动是否补了回归截图

\`\`\`ts
if (current !== seq.current) return;
\`\`\``,14*a,{ui:{source:"session"},uses:9}),s("note-6","家庭宽带排障命令",["note"],["家里"],`## 常用排查

- 先 ping 网关确认内网延迟
- 再查 DNS 是否劫持或超时
- 最后测外网丢包率

\`\`\`bash
ping -n 4 192.168.1.1
nslookup example.com 223.5.5.5
\`\`\``,28*a,{ui:{source:"manual"},uses:3})],k=[s("e-gh","GitHub",["login","otp"],[],"",3*r,{params:{"login.username":"zhangsan@example.com","login.password":{has:!0},"otp.secret":{has:!0}},ui:{source:"session"}}),s("e-cf","Cloudflare",["login","otp"],[],"",2*u,{params:{"login.username":"ops@example.com","otp.secret":{has:!0}},ui:{source:"manual"}}),s("login-1","GitHub 公司组织",["login"],["工作"],"绑定企业邮箱，已开启两步验证。",25*r,{params:{"login.url":"https://github.com/login","login.username":"zhangsan-dev","login.password":{has:!0}},ui:{source:"manual",pinnedAt:Date.now()},uses:18}),s("login-2","阿里云控制台",["login"],["工作"],"生产环境主账号，日常尽量用 RAM 子账号。",1*a,{params:{"login.url":"https://account.aliyun.com/","login.username":"ops@example.com","login.password":{has:!0}},custom:{f1:{name:"密保问题",sensitive:!0,has:!0}},ui:{source:"manual"},uses:11}),s("login-3","家庭 NAS 管理后台",["login"],["家里"],"内网地址访问，外网通过 Tailscale 回家。",4*a,{params:{"login.url":"http://192.168.1.20:5000","login.username":"homeadmin"},ui:{source:"session",pendingSecrets:["login.password"]},uses:5}),s("login-4","物业缴费平台",["login"],["家里","装修"],"水电燃气和装修押金都在这个小程序网页端查询。",12*a,{params:{"login.url":"https://property.example.cn/login","login.username":"13800138000","login.password":{has:!0}},ui:{source:"photo"},uses:2}),s("login-5","幼儿园家长端",["login"],["孩子","家里"],"查看每日通知、食谱和接送记录。",35*a,{params:{"login.url":"https://school.example.edu/parent","login.username":"lin_parent","login.password":{has:!0}},ui:{source:"manual"},uses:7})];return[...c,...k]}function L(i){const r=new Set;for(const a of i)if(!a.del)for(const s of a.tags)r.add(s);const u=p(Date.now());return Array.from(r).map((a,s)=>({name:a,id:`tag-${s+1}`,kind:"tag",label:a,parent:null,color:null,sort:s,rev:1,updated:u,del:null}))}function b(i){return{...i,types:[...i.types],tags:[...i.tags],params:{...i.params},custom:Object.fromEntries(Object.entries(i.custom).map(([r,u])=>[r,{...u}])),ui:{...i.ui},local:{...i.local}}}function T(i,r){var a;if(!r)return i;const u={...i};for(const[s,m]of Object.entries(r)){if(m===null){delete u[s];continue}const c=m.sensitive===!0;u[s]=c?{name:m.name,sensitive:!0,has:!!m.value||((a=i[s])==null?void 0:a.has)===!0}:{name:m.name,sensitive:!1,value:m.value??""}}return u}function H(i){let r=i==="empty"?[]:A(),u=!0,a=i!=="locked",s=a?Date.now()+30*6e4:void 0,m=100,c={autoLock:{value:15,unit:"minute"},ai:{organize:{enabled:!0,route:null},search:{enabled:!0,route:null}}};const k=new Map,h=()=>{if(!a)throw new I},y=e=>{const t=r.find(o=>o.id===e&&!o.del);if(!t)throw new Error(`条目不存在：${e}`);return t},S=(e={})=>{var o;const t=(o=e.q)==null?void 0:o.trim().toLowerCase();return r.filter(n=>!n.del).filter(n=>!e.type||n.types.includes(e.type)).filter(n=>!e.tag||n.tags.includes(e.tag)).filter(n=>!e.source||n.ui.source===e.source).filter(n=>e.pending===void 0?!0:(Array.isArray(n.ui.pendingSecrets)&&n.ui.pendingSecrets.length>0)===e.pending).filter(n=>t?n.title.toLowerCase().includes(t)||n.note.toLowerCase().includes(t)||n.tags.some(l=>l.toLowerCase().includes(t)):!0).sort((n,l)=>l.updatedHlc.localeCompare(n.updatedHlc)).map(b)},x=(e,t)=>{var d,w;const o=Date.now(),n={...e.params,...t.params??t.p??{}};if(t.secrets)for(const[v,g]of Object.entries(t.secrets))g===null?delete n[v]:n[v]={has:!0};const l={...e.ui,...t.ui??t.u??{}};if(t.secrets&&Array.isArray(l.pendingSecrets)){const v=new Set(Object.entries(t.secrets).filter(([,f])=>f!==null).map(([f])=>f)),g=l.pendingSecrets.filter(f=>typeof f=="string"&&!v.has(f));g.length>0?l.pendingSecrets=g:delete l.pendingSecrets}return{...e,rev:e.rev+1,title:t.title??((d=t.f)==null?void 0:d.title)??e.title,note:t.note??((w=t.f)==null?void 0:w.note)??e.note,types:t.types?[...t.types]:[...e.types],tags:t.tags?[...t.tags]:[...e.tags],params:n,custom:T(e.custom,t.custom??t.x),ui:l,local:{...e.local,...t.local??{}},updatedHlc:p(o)}};return{async listItems(e){return S(e)},async getItem(e){return b(y(e))},async createItem(e){!!(e.secrets&&Object.keys(e.secrets).length>0)&&h();const o=Date.now(),l={id:e.id??`item-${++m}`,rev:0,title:"",note:"",types:["note"],tags:[],params:{},custom:{},ui:{source:"manual"},uses:0,local:{},del:null,mergedInto:null,createdHlc:p(o),updatedHlc:p(o)},d=x(l,e);return r=[d,...r],b(d)},async updateItem(e,t){!!(t.secrets&&Object.keys(t.secrets).length>0)&&h();const n=y(e),l=x(n,t);return r=r.map(d=>d.id===e?l:d),b(l)},async recordUse(e,t){const o=y(e);o.uses+=t,o.ui={...o.ui,lastUsedAt:Date.now()}},async deleteItem(e){y(e),r=r.filter(t=>t.id!==e)},async reveal(e,t){return h(),y(e),"Tr0ub4dor&3"},async history(e){y(e);const t=Date.now();return[{seq:3,at:new Date(t-10*6e4).toISOString(),fields:["note","tags"]},{seq:2,at:new Date(t-2*36e5).toISOString(),fields:["note","tags"]},{seq:1,at:new Date(t-24*36e5).toISOString(),fields:["note","tags"]}]},async listTags(){return L(r)},async listTypes(){return z.map(e=>({...e,params:e.params.map(t=>({...t}))}))},async getSettings(){return{autoLock:{...c.autoLock},ai:{organize:{...c.ai.organize},search:{...c.ai.search}}}},async saveSettings(e){var t,o;return c={autoLock:{...c.autoLock},ai:{organize:{...c.ai.organize,...((t=e.ai)==null?void 0:t.organize)??{}},search:{...c.ai.search,...((o=e.ai)==null?void 0:o.search)??{}}}},{autoLock:{...c.autoLock},ai:{organize:{...c.ai.organize},search:{...c.ai.search}}}},async unlockStatus(){return{masterSet:u,unlocked:a,...a&&s?{expiresAt:s}:{}}},async unlock(e){if(e!=="1234")throw new Error("主密码不对");return a=!0,s=Date.now()+30*6e4,{token:"mock-unlock-token",expiresAt:s}},async lock(){a=!1,s=void 0},async setMaster(){u=!0,a=!1,s=void 0},async resetMaster(){u=!0,a=!1,s=void 0},async organize(e){await D(600);const t={draftId:`draft-${++m}`,title:"公司 VPN 账号",tags:["工作"],types:["login"],note:`## 连接说明

- 地址：\`https://vpn.example.com\`
- 账号：\`zhangsan\`
- 密码：⟦秘密1⟧
`,params:{"login.url":"https://vpn.example.com","login.username":"zhangsan"},secretSlots:[{key:"login.password",placeholder:"⟦秘密1⟧"}]};return k.set(t.draftId,t),t},async commitDraft(e,t){h();const o=k.get(e),n=Date.now(),l=`item-${++m}`,d={...t.params};o!=null&&o.secretSlots.some(g=>g.key==="login.password")&&!("login.password"in d)&&(d["login.password"]={has:!0});const w={};return t.extraSecrets&&t.extraSecrets.forEach((g,f)=>{w[`extra_${f+1}`]={name:g.name,sensitive:!0,has:!!g.value}}),r=[{id:l,rev:1,title:t.title,note:t.note,types:[...t.types],tags:[...t.tags],params:d,custom:w,ui:{source:"session"},uses:0,local:{},del:null,mergedInto:null,createdHlc:p(n),updatedHlc:p(n)},...r],k.delete(e),{id:l}},async aiSearch(e){return{ids:S({q:e.q,type:e.type}).map(o=>o.id).reverse(),fallback:!1}},async uploadPhoto(e,t){return{id:"att-mock",mime:t.type||"image/jpeg",size:t.size}},async photoBlob(){const e='<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 480 300"><rect width="480" height="300" fill="#e9e4da"/><g stroke="#6b6357" stroke-width="6" stroke-linecap="round"><path d="M40 60h260"/><path d="M40 110h380"/><path d="M40 160h320"/><path d="M40 210h200"/></g></svg>';return new Blob([e],{type:"image/svg+xml"})},async replySecret(e,t,o){o&&h()}}}export{H as m};

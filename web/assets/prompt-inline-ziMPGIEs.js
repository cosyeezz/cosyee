import{r as s,j as t,bC as $,bD as y,a2 as N,P as W,C as G}from"./index-Dxi4FG7o.js";import{M as J,a as Q,m as Y,b as Z,c as ee,d as te}from"./composer-DrO20YGh.js";const T=`**目标**：把意图确认和计划审批从输入框上方的弹窗，改成会话流里的一块正文。

**展示**
- 内容在会话流里用正常正文字号显示，不再限高
- 用围绕内容的流动边框标出范围，处理完停止流动

**倒计时**
- 倒计时条移到输入框上方，带暂停 / 继续
- 在输入框打字不再暂停倒计时`,M=`## 目标
待确认的理解 / 计划作为会话流里的一块正文出现，输入框上方只留一条「倒计时 + 暂停 + 确认」的操作条。

## 改动清单

| 改什么 | 为什么 | 代价 |
|---|---|---|
| 流内块 PromptBlock | 内容进流、正文可读 | TurnView 小改 |
| 操作条 PromptBar | 倒计时上移、手动暂停 | 账号 / 新会话逻辑搬家 |
| 去掉打字暂停 | 用户要求 | 一处逻辑 |

## 细节
1. 块挂在对应工具步骤处，待处理时边框流光。
2. 操作条顶沿一条细进度线，暂停时停住。
3. 输入框发送仍作为纠正 / 修改意见。

\`\`\`ts
holdPrompt(id: string, hold: boolean, manual?: boolean): boolean
\`\`\`

## 验证
- 打字不暂停；手动暂停刷新后仍暂停
- 超时自动确认后块显示「超时自动确认」`,L={intent:60,plan:180,stale:0},se={from:{id:"default",label:"个人 Pro"},targets:[{id:"team",label:"团队 Pro",quota:null,disabled:!1},{id:"api",label:"备用 API",quota:null,disabled:!1}],onOpen:()=>{}};function ae(){const m=new URLSearchParams(location.search),[n,R]=s.useState(m.get("kind")||"intent"),[_,I]=s.useState(Number(m.get("w"))||1280),[f,A]=s.useState(m.get("theme")==="light"?"light":"dark"),[u,O]=s.useState(m.get("motion")==="reduce"),[x,H]=s.useState(!0),[c,d]=s.useState(n==="stale"?"stale":"pending"),[D,b]=s.useState(""),[p,g]=s.useState(L[n]),[r,j]=s.useState(!1),[h,C]=s.useState(!1),[S,B]=s.useState(L),[k,K]=s.useState(!0),[U,z]=s.useState({model:"sonnet",effort:"medium"}),P=s.useRef(null),w=s.useRef(null);s.useLayoutEffect(()=>{document.documentElement.dataset.theme=f},[f]),s.useLayoutEffect(()=>{u?document.documentElement.dataset.motion="reduce":delete document.documentElement.dataset.motion},[u]);const E=s.useCallback(e=>{R(e),d(e==="stale"?"stale":"pending"),b(""),g(S[e]),j(!1),C(!1)},[S]),i=c==="pending"||c==="stale",o=S[n];s.useEffect(()=>{if(!i||r||h||o<=0)return;const e=setInterval(()=>g(a=>Math.max(0,a-1)),1e3);return()=>clearInterval(e)},[i,r,h,o]),s.useEffect(()=>{i&&o>0&&p===0&&d(n==="intent"?"timeout":"auto")},[p,i,o,n]),s.useEffect(()=>{const e=w.current;e&&(e.scrollTop=e.scrollHeight)},[n,c]);const F=e=>{if(!i)return;const a=e.trim();a&&(b(a),d(n==="intent"?"corrected":"revised"))},q=()=>{var e;return(e=P.current)==null?void 0:e.scrollIntoView({block:"start",behavior:u?"auto":"smooth"})},l=n==="intent",V=l?["confirmed","timeout","corrected"]:["approved","auto","revised","handoff"],X=s.useMemo(()=>{const e=r||h,a=o>0&&!e?Date.now()+p*1e3:null,v=e&&o>0?p*1e3:void 0;return l?{kind:"intent",id:"dev-intent",understanding:T,at:Date.now(),seconds:o,deadline:a,held:e,paused:r,remainingMs:v}:{kind:"plan",id:`dev-${n}`,plan:M,planFilePath:"~/.claude/plans/valiant-twirling-hoare.md",at:Date.now(),stale:n==="stale"?!0:void 0,seconds:o>0?o:void 0,deadline:o>0?a:void 0,held:o>0?e:void 0,paused:o>0?r:void 0,remainingMs:v}},[l,n,o,p,r,h]);return t.jsxs("div",{className:"pi-page",children:[t.jsxs("div",{className:"pi-ctl",children:[t.jsx("span",{className:"pi-ctl__group",children:["intent","plan","stale"].map(e=>t.jsx("button",{type:"button",className:n===e?"is-on":"",onClick:()=>E(e),children:e==="intent"?"意图确认":e==="plan"?"计划审批":"重启前计划"},e))}),t.jsxs("span",{className:"pi-ctl__group",children:[t.jsx("button",{type:"button",className:i?"is-on":"",onClick:()=>E(n),children:"待处理（重来）"}),V.map(e=>t.jsx("button",{type:"button",className:c===e?"is-on":"",onClick:()=>{d(e),b(e==="corrected"?"第二点不对：倒计时条不要进度线，只要数字":e==="revised"?"先只做任务 A，弹窗统一另起计划":"")},children:$[e].text},e))]}),t.jsxs("span",{className:"pi-ctl__group",children:[[1280,768,390].map(e=>t.jsx("button",{type:"button",className:_===e?"is-on":"",onClick:()=>I(e),children:e},e)),t.jsx("button",{type:"button",onClick:()=>A(f==="dark"?"light":"dark"),children:f==="dark"?"深色":"浅色"}),t.jsx("button",{type:"button",className:u?"is-on":"",onClick:()=>O(!u),children:"减少动效"}),t.jsx("button",{type:"button",className:x?"is-on":"",onClick:()=>H(!x),children:"历史块"})]})]}),t.jsxs("div",{className:"pi-stage",style:{"--pi-w":`${_}px`},children:[t.jsx("div",{className:"pi-scroll",ref:w,children:t.jsxs("div",{className:"cz-flow__column pi-column",children:[x&&t.jsxs(t.Fragment,{children:[t.jsx("div",{className:"cz-flow__user",children:t.jsx("div",{className:"cz-flow__bubble",children:"上次那个邮件设置页的问题顺手修一下"})}),t.jsx(y,{kind:"intent",status:"confirmed",folded:k,onToggle:()=>K(!k),text:`**目标**：修复邮件设置页保存后不刷新的问题。

- 保存成功后重新拉取设置
- 失败时在按钮旁提示原因`}),t.jsx(N,{text:"已修好，保存后会重新拉取设置；失败时按钮旁显示原因。"})]}),t.jsx("div",{className:"cz-flow__user",children:t.jsx("div",{className:"cz-flow__bubble",children:"意图确认和计划审批别再弹窗了，放进会话流里，倒计时挪到输入框上面，要能手动暂停"})}),t.jsx(N,{text:l?"请确认以下意图识别结果：":"调研完了，计划如下："}),t.jsx(y,{kind:l?"intent":"plan",status:c,text:l?T:M,note:D||void 0,planFilePath:l?void 0:"~/.claude/plans/valiant-twirling-hoare.md",blockRef:P},n),!i&&t.jsx(N,{text:c==="corrected"||c==="revised"?"收到，按你的意见调整。":c==="handoff"?"已在新会话里按计划执行，当前会话保留。":"好的，开始执行。"})]})}),t.jsxs("div",{className:"pi-input",children:[i&&t.jsx(W,{prompt:X,more:n==="plan"?1:0,onPauseToggle:(e,a)=>j(a),onReply:()=>d(l?"confirmed":"approved"),onHandoff:async()=>d("handoff"),onSwitchApprove:async()=>d("approved"),accountMenu:l?void 0:se,onCardHold:C,onRetime:(e,a)=>{B(v=>({...v,[n]:a})),g(a),j(!1)},onLocate:q}),t.jsx(G,{onSend:F,onInterrupt:()=>{},running:!1,supportsMixed:!1,config:U,onConfigChange:z,pick:te,upload:ee,previewInfo:Z,previewRawUrl:Y,slashCommands:Q,skills:J,placeholder:i?l?"纠正理解：直接说哪里不对（Enter 发送）":"继续完善：说说计划哪里要改（Enter 发送）":void 0})]})]})]})}export{ae as default};

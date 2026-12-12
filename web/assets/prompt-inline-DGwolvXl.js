import{r as n,j as t,bk as V,bl as y,M as b,P as X,C as $}from"./index-DITpDdsM.js";import{M as W,a as G,m as J,b as Q,c as Y,d as Z}from"./composer-DrO20YGh.js";const T=`**目标**：把意图确认和计划审批从输入框上方的弹窗，改成会话流里的一块正文。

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
- 超时自动确认后块显示「超时自动确认」`,g={intent:60,plan:180,stale:0},ee={from:{id:"default",label:"个人 Pro"},targets:[{id:"team",label:"团队 Pro",quota:null,disabled:!1},{id:"api",label:"备用 API",quota:null,disabled:!1}],onOpen:()=>{}};function se(){const p=new URLSearchParams(location.search),[s,L]=n.useState(p.get("kind")||"intent"),[j,I]=n.useState(Number(p.get("w"))||1280),[f,R]=n.useState(p.get("theme")==="light"?"light":"dark"),[u,A]=n.useState(p.get("motion")==="reduce"),[v,O]=n.useState(!0),[c,d]=n.useState(s==="stale"?"stale":"pending"),[H,x]=n.useState(""),[m,N]=n.useState(g[s]),[r,S]=n.useState(!1),[h,_]=n.useState(!1),[k,B]=n.useState(!0),[D,K]=n.useState({model:"sonnet",effort:"medium"}),C=n.useRef(null),P=n.useRef(null);n.useLayoutEffect(()=>{document.documentElement.dataset.theme=f},[f]),n.useLayoutEffect(()=>{u?document.documentElement.dataset.motion="reduce":delete document.documentElement.dataset.motion},[u]);const w=n.useCallback(e=>{L(e),d(e==="stale"?"stale":"pending"),x(""),N(g[e]),S(!1),_(!1)},[]),l=c==="pending"||c==="stale",o=g[s];n.useEffect(()=>{if(!l||r||h||o<=0)return;const e=setInterval(()=>N(i=>Math.max(0,i-1)),1e3);return()=>clearInterval(e)},[l,r,h,o]),n.useEffect(()=>{l&&o>0&&m===0&&d(s==="intent"?"timeout":"auto")},[m,l,o,s]),n.useEffect(()=>{const e=P.current;e&&(e.scrollTop=e.scrollHeight)},[s,c]);const U=e=>{if(!l)return;const i=e.trim();i&&(x(i),d(s==="intent"?"corrected":"revised"))},z=()=>{var e;return(e=C.current)==null?void 0:e.scrollIntoView({block:"start",behavior:u?"auto":"smooth"})},a=s==="intent",F=a?["confirmed","timeout","corrected"]:["approved","auto","revised","handoff"],q=n.useMemo(()=>{const e=r||h,i=o>0&&!e?Date.now()+m*1e3:null,E=e&&o>0?m*1e3:void 0;return a?{kind:"intent",id:"dev-intent",understanding:T,at:Date.now(),seconds:o,deadline:i,held:e,paused:r,remainingMs:E}:{kind:"plan",id:`dev-${s}`,plan:M,planFilePath:"~/.claude/plans/valiant-twirling-hoare.md",at:Date.now(),stale:s==="stale"?!0:void 0,seconds:o>0?o:void 0,deadline:o>0?i:void 0,held:o>0?e:void 0,paused:o>0?r:void 0,remainingMs:E}},[a,s,o,m,r,h]);return t.jsxs("div",{className:"pi-page",children:[t.jsxs("div",{className:"pi-ctl",children:[t.jsx("span",{className:"pi-ctl__group",children:["intent","plan","stale"].map(e=>t.jsx("button",{type:"button",className:s===e?"is-on":"",onClick:()=>w(e),children:e==="intent"?"意图确认":e==="plan"?"计划审批":"重启前计划"},e))}),t.jsxs("span",{className:"pi-ctl__group",children:[t.jsx("button",{type:"button",className:l?"is-on":"",onClick:()=>w(s),children:"待处理（重来）"}),F.map(e=>t.jsx("button",{type:"button",className:c===e?"is-on":"",onClick:()=>{d(e),x(e==="corrected"?"第二点不对：倒计时条不要进度线，只要数字":e==="revised"?"先只做任务 A，弹窗统一另起计划":"")},children:V[e].text},e))]}),t.jsxs("span",{className:"pi-ctl__group",children:[[1280,768,390].map(e=>t.jsx("button",{type:"button",className:j===e?"is-on":"",onClick:()=>I(e),children:e},e)),t.jsx("button",{type:"button",onClick:()=>R(f==="dark"?"light":"dark"),children:f==="dark"?"深色":"浅色"}),t.jsx("button",{type:"button",className:u?"is-on":"",onClick:()=>A(!u),children:"减少动效"}),t.jsx("button",{type:"button",className:v?"is-on":"",onClick:()=>O(!v),children:"历史块"})]})]}),t.jsxs("div",{className:"pi-stage",style:{"--pi-w":`${j}px`},children:[t.jsx("div",{className:"pi-scroll",ref:P,children:t.jsxs("div",{className:"cz-flow__column pi-column",children:[v&&t.jsxs(t.Fragment,{children:[t.jsx("div",{className:"cz-flow__user",children:t.jsx("div",{className:"cz-flow__bubble",children:"上次那个邮件设置页的问题顺手修一下"})}),t.jsx(y,{kind:"intent",status:"confirmed",folded:k,onToggle:()=>B(!k),text:`**目标**：修复邮件设置页保存后不刷新的问题。

- 保存成功后重新拉取设置
- 失败时在按钮旁提示原因`}),t.jsx(b,{text:"已修好，保存后会重新拉取设置；失败时按钮旁显示原因。"})]}),t.jsx("div",{className:"cz-flow__user",children:t.jsx("div",{className:"cz-flow__bubble",children:"意图确认和计划审批别再弹窗了，放进会话流里，倒计时挪到输入框上面，要能手动暂停"})}),t.jsx(b,{text:a?"先确认一下我的理解：":"调研完了，计划如下："}),t.jsx(y,{kind:a?"intent":"plan",status:c,text:a?T:M,note:H||void 0,planFilePath:a?void 0:"~/.claude/plans/valiant-twirling-hoare.md",blockRef:C},s),!l&&t.jsx(b,{text:c==="corrected"||c==="revised"?"收到，按你的意见调整。":c==="handoff"?"已在新会话里按计划执行，当前会话保留。":"好的，开始执行。"})]})}),t.jsxs("div",{className:"pi-input",children:[l&&t.jsx(X,{prompt:q,more:s==="plan"?1:0,onPauseToggle:(e,i)=>S(i),onReply:()=>d(a?"confirmed":"approved"),onHandoff:async()=>d("handoff"),onSwitchApprove:async()=>d("approved"),accountMenu:a?void 0:ee,onCardHold:_,onLocate:z}),t.jsx($,{onSend:U,onInterrupt:()=>{},running:!1,supportsMixed:!1,config:D,onConfigChange:K,pick:Z,upload:Y,previewInfo:Q,previewRawUrl:J,slashCommands:G,skills:W,placeholder:l?a?"纠正理解：直接说哪里不对（Enter 发送）":"继续完善：说说计划哪里要改（Enter 发送）":void 0})]})]})]})}export{se as default};

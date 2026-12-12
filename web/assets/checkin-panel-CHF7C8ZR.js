import{r as i,n as S,q as T,t as O,j as e,I as h,T as A}from"./index-DITpDdsM.js";import _ from"./CheckinPanel-DRvlqOb9.js";import"./MiniSwitch-D6WK525T.js";const x=1,E=new Date(2026,11,1,14,32,0).getTime();function C(){return{activity:{active:!0,themeName:"Buddy 加油站",season:10,endTime:"2026-12-31T23:59:59+08:00",dailyCredit:100},accounts:[{id:"shinian",nickname:"拾年",auto:!0,state:"checked",streakDays:9,todayCredit:100,totalCredits:900,weekProgress:[!0,!0,!1,!1,!1,!1,!1],checkedAt:Date.now()-36e5},{id:"huanle",nickname:"欢乐",auto:!0,state:"unchecked",streakDays:0,todayCredit:0,totalCredits:0,weekProgress:[!1,!1,!1,!1,!1,!1,!1]},{id:"cangsong",nickname:"苍松翠柏",auto:!0,state:"signing",streakDays:4,todayCredit:0,totalCredits:400,weekProgress:[!0,!1,!1,!1,!1,!1,!1]},{id:"sky",nickname:"Sky",auto:!0,state:"failed",streakDays:12,todayCredit:0,totalCredits:1200,weekProgress:[!0,!1,!1,!1,!1,!1,!1],error:"上游服务繁忙，请稍后重试"},{id:"beichen",nickname:"北辰",auto:!1,state:"expired",streakDays:3,todayCredit:0,totalCredits:300,weekProgress:[!0,!1,!1,!1,!1,!1,!1]},{id:"guest",nickname:"备用账号",auto:!1,state:"unavailable",streakDays:0,todayCredit:0,totalCredits:0,weekProgress:[!1,!1,!1,!1,!1,!1,!1]}],nextRun:{accountId:"huanle",at:E},todayCredit:100,totalCredits:2800,refreshedAt:Date.now()}}function j(){return{activity:{active:!0,themeName:"Buddy 加油站",season:10,endTime:"2026-12-31T23:59:59+08:00",dailyCredit:100},accounts:[{id:"shinian",nickname:"拾年",auto:!0,state:"checked",streakDays:9,todayCredit:100,totalCredits:900,weekProgress:[!0,!0,!1,!1,!1,!1,!1]},{id:"sky",nickname:"Sky",auto:!0,state:"checked",streakDays:18,todayCredit:100,totalCredits:1800,weekProgress:[!0,!0,!1,!1,!1,!1,!1]},{id:"huanle",nickname:"欢乐",auto:!1,state:"checked",streakDays:1,todayCredit:100,totalCredits:100,weekProgress:[!1,!0,!1,!1,!1,!1,!1]}],nextRun:null,todayCredit:300,totalCredits:2800,refreshedAt:Date.now()}}function N(f,c=420){let t=structuredClone(f);return{getStatus:async()=>structuredClone(t),claim:async l=>{var s;await new Promise(a=>setTimeout(a,c));let o=null;return t={...t,accounts:t.accounts.map(a=>{if(a.id!==l)return a;const r=[...a.weekProgress];return r[x]=!0,o={...a,state:"checked",error:void 0,streakDays:a.streakDays+1,todayCredit:100,totalCredits:a.totalCredits+100,weekProgress:r,checkedAt:Date.now()},o})},t.todayCredit=t.accounts.reduce((a,r)=>a+r.todayCredit,0),t.totalCredits=t.accounts.reduce((a,r)=>a+r.totalCredits,0),((s=t.nextRun)==null?void 0:s.accountId)===l&&(t.nextRun=null),structuredClone(o)},setAuto:async(l,o)=>(t={...t,accounts:t.accounts.map(s=>s.id===l?{...s,auto:o}:s)},{ok:!0})}}function I(){const f=new URLSearchParams(location.search).get("mode"),[c,t]=i.useState(()=>{var n;const d=new URLSearchParams(location.search).get("theme");if(d==="light"||d==="dark")return d;const u=document.documentElement.dataset.theme;return u==="light"||u==="dark"?u:typeof window<"u"&&((n=window.matchMedia)!=null&&n.call(window,"(prefers-color-scheme: light)").matches)?"light":"dark"});i.useLayoutEffect(()=>{document.documentElement.dataset.theme=c},[c]),i.useEffect(()=>{var y;const d=document.documentElement,u=new MutationObserver(()=>{const p=d.dataset.theme;(p==="dark"||p==="light")&&t(m=>m===p?m:p)});u.observe(d,{attributes:!0,attributeFilter:["data-theme"]});const n=(y=window.matchMedia)==null?void 0:y.call(window,"(prefers-color-scheme: light)"),w=p=>{const m=new URLSearchParams(location.search).get("theme");m==="light"||m==="dark"||t(p.matches?"light":"dark")};return n==null||n.addEventListener("change",w),()=>{u.disconnect(),n==null||n.removeEventListener("change",w)}},[]);const[l,o]=i.useState(()=>S(!1)),s=T(l),[a,r]=i.useState("checkin"),[v,g]=i.useState(()=>C()),k=i.useMemo(()=>N(C(),420),[]),D=i.useMemo(()=>N(j(),420),[]),P=i.useRef(j()).current,b=O(v);return f==="portal"?e.jsxs("div",{className:"cp-dev-portal-bg",children:[e.jsx("style",{children:z}),e.jsx(_,{open:!0,onClose:()=>{},client:k,initialOverview:v,onOverviewChange:g,todayIndex:x,disableOutsideClose:!0})]}):e.jsxs("div",{className:"cp-dev",children:[e.jsx("style",{children:z}),e.jsxs("header",{className:"cp-dev__head",children:[e.jsxs("div",{children:[e.jsx("h1",{className:"cp-dev__title",children:"工具箱与每日签到 · 真实组件验收"}),e.jsx("p",{className:"cp-dev__sub",children:"真实 CheckinPanel / ToolboxMenu / Icon（S-A 单色反白 · L2 环头 + L1 卡片 · S2 书签）"})]}),e.jsxs("div",{className:"cp-dev__seg",children:[e.jsx("button",{type:"button",className:`cp-dev__seg-btn${c==="dark"?" is-on":""}`,onClick:()=>t("dark"),children:"深色"}),e.jsx("button",{type:"button",className:`cp-dev__seg-btn${c==="light"?" is-on":""}`,onClick:()=>t("light"),children:"浅色"})]})]}),e.jsxs("main",{className:"cp-dev__grid",children:[e.jsxs("section",{className:"cp-dev__col",children:[e.jsx("div",{className:"cp-dev__label",children:"1. 顶栏按钮 & 工具箱下拉菜单（P1）"}),e.jsxs("div",{className:"cp-dev__topbar",children:[e.jsx("span",{className:"cp-dev__topbar-title",children:"顶栏右侧"}),e.jsxs("div",{className:"cz-shell__trail",style:{marginRight:0},children:[s.twofa&&e.jsx("button",{type:"button",className:"cz-shell__expand","aria-label":"两步验证","aria-pressed":a==="twofa",onClick:()=>r("twofa"),children:e.jsx(h,{name:"twofa",size:18})}),s.browser&&e.jsx("button",{type:"button",className:"cz-shell__expand","aria-label":"内置浏览器","aria-pressed":a==="browser",onClick:()=>r("browser"),children:e.jsx(h,{name:"globe",size:18})}),s.checkin&&e.jsxs("button",{type:"button",className:"cz-shell__expand","aria-label":"每日签到","aria-pressed":a==="checkin",onClick:()=>r("checkin"),children:[e.jsx(h,{name:"checkin",size:18}),b&&e.jsx("span",{className:"cz-shell__dot","aria-hidden":"true"})]}),e.jsxs("button",{type:"button",className:"cz-shell__expand","aria-label":"工具箱","aria-pressed":"true",children:[e.jsx(h,{name:"toolbox",size:18}),!s.checkin&&b&&e.jsx("span",{className:"cz-shell__dot","aria-hidden":"true"})]})]})]}),e.jsx("div",{className:"cp-dev__menu-wrap",id:"dev-toolbox-wrap",children:e.jsx(A,{open:!0,inline:!0,onClose:()=>{},layout:l,onLayoutChange:o,onSelectTool:d=>r(d),checkinDot:b,activeTool:a})}),e.jsx("div",{className:"cp-dev__label",style:{marginTop:12},children:"书签置顶图标（S2，无蓝底）"}),e.jsxs("div",{className:"cp-dev__bookmarks",children:[e.jsxs("div",{className:"cp-dev__bm-row",children:[e.jsx("span",{children:"未置顶会话"}),e.jsx("button",{type:"button",className:"cz-sidebar__act","aria-label":"置顶",children:e.jsx(h,{name:"bookmark",size:15})})]}),e.jsxs("div",{className:"cp-dev__bm-row is-pinned",children:[e.jsx("span",{children:"已置顶会话"}),e.jsx("button",{type:"button",className:"cz-sidebar__act is-on","aria-label":"取消置顶",children:e.jsx(h,{name:"bookmark-on",size:15})})]})]})]}),e.jsxs("section",{className:"cp-dev__col",id:"dev-checkin-mixed",children:[e.jsx("div",{className:"cp-dev__label",children:"2. 每日签到浮层（全状态）"}),e.jsx(_,{open:!0,inline:!0,onClose:()=>{},client:k,initialOverview:v,onOverviewChange:g,todayIndex:x})]}),e.jsxs("section",{className:"cp-dev__col",id:"dev-checkin-all",children:[e.jsx("div",{className:"cp-dev__label",children:"3. 每日签到浮层（全部已签 3/3）"}),e.jsx(_,{open:!0,inline:!0,onClose:()=>{},client:D,initialOverview:P,todayIndex:x})]})]})]})}const z=`
.cp-dev-portal-bg {
  min-height: 100vh;
  background: var(--ambient), var(--bg);
}
.cp-dev {
  min-height: 100vh;
  background: var(--ambient), var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  padding: 20px 24px 48px;
}
.cp-dev__head {
  max-width: 1320px;
  margin: 0 auto 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.cp-dev__title {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
}
.cp-dev__sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--text-3);
}
.cp-dev__seg {
  display: inline-flex;
  padding: 2px;
  gap: 2px;
  border-radius: var(--r-md);
  background: var(--bg-sidebar);
  border: 1px solid var(--border);
}
.cp-dev__seg-btn {
  border: 0;
  border-radius: 7px;
  padding: 4px 12px;
  font-size: 12px;
  color: var(--text-3);
  background: transparent;
  cursor: pointer;
}
.cp-dev__seg-btn.is-on {
  background: var(--bg-elev);
  color: var(--text);
  font-weight: 600;
}
.cp-dev__grid {
  max-width: 1320px;
  margin: 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 28px;
}
.cp-dev__col {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 100%;
}
.cp-dev__label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-2);
}
.cp-dev__topbar {
  width: 300px;
  max-width: 100%;
  height: 44px;
  padding: 0 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-radius: var(--r-md);
  background: var(--bg-sidebar);
  border: 1px solid var(--border);
}
.cp-dev__topbar-title {
  font-size: 12px;
  color: var(--text-3);
}
.cp-dev__menu-wrap {
  display: flex;
  justify-content: flex-end;
  width: 300px;
  max-width: 100%;
}
.cp-dev__bookmarks {
  width: 300px;
  max-width: 100%;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cp-dev__bm-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 38px;
  padding: 0 10px 0 12px;
  border-radius: var(--r-md);
  background: var(--bg-sidebar);
  border: 1px solid var(--border);
  font-size: 13px;
}
.cp-dev__bm-row.is-pinned {
  border-color: var(--border-strong);
}
@media (max-width: 600px) {
  .cp-dev {
    padding: 14px 12px 36px;
  }
  .cp-dev__col {
    width: 100%;
  }
  .cp-dev__topbar,
  .cp-dev__menu-wrap,
  .cp-dev__bookmarks {
    width: 100%;
  }
}
`;export{I as default};

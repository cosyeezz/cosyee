import{r as o,d as a,A as b,j as d}from"./index-DO7PQTqk.js";import{EntityPreview as L}from"./EntityPreview-CBFrghWx.js";import"./MdEditor-nl-l6NBg.js";import"./GooeyIndicator-CuxGL3Hm.js";import"./skillCatalog-LiM3d95a.js";import"./toolCatalog-ChFRJ5tc.js";/* empty css                    */const A={"my-workflow":{name:"my-workflow",raw:`---
name: my-workflow
description: 自动化代码审查与发布前核对清单：检查类型、单测、样式变量与变更范围。
version: "2.1"
triggers: review, release, checklist
---

# 发布前核对流程

在提交关键界面或核心逻辑改动前，按以下顺序逐项验证：

## 1. 静态检查与测试

- 运行全仓类型检查，确认零报错
- 运行受影响模块与邻近模块的单元测试
- 检查新增样式是否全部引用设计令牌变量

\`\`\`bash
npm run typecheck
cd web && npx vitest run src/ui/preview
\`\`\`

## 2. 视觉与交互核查

| 维度 | 核对要点 |
| --- | --- |
| 主题适配 | 深浅两套主题对比度清晰，卡片边界自然 |
| 响应布局 | 窄宽单栏不溢出，宽屏双栏比例协调 |
| 动效克制 | 仅在显式关闭开关下停用动效，不跟随系统偏好 |

> 提示：按 \`Ctrl + S\` 保存后会立即更新哈希并清除未保存标记。
`,frontmatter:{name:"my-workflow",description:"自动化代码审查与发布前核对清单：检查类型、单测、样式变量与变更范围。",version:"2.1",triggers:"review, release, checklist"},body:"# 发布前核对流程",source:"userSettings",dir:"C:/Users/dev/.claude/skills/my-workflow",path:"C:/Users/dev/.claude/skills/my-workflow/SKILL.md",writable:!0,mode:"on",tokens:460,hash:"a94f21c8e3017b2d"},"cosyee:ui-design":{name:"cosyee:ui-design",raw:`---
name: ui-design
description: 设计、实现、打磨网页或桌面应用界面与交互动效时使用，带截图、录帧与逐帧采样闭环。
---

# 界面设计与交互动效（已自定义）

本副本已在用户目录自定义补充团队间距与排版约定：

- 卡片内边距统一采用 \`var(--sp-3)\` 与 \`var(--sp-4)\`
- 数值列统一开启 \`tabular-nums\` 对齐
- 避免「框套框」，子区块用发丝分割线或极浅底色区分
`,frontmatter:{name:"ui-design",description:"设计、实现、打磨网页或桌面应用界面与交互动效时使用，带截图、录帧与逐帧采样闭环。"},body:"# 界面设计与交互动效（已自定义）",source:"builtin",dir:"C:/Users/dev/.app/assets/ui-design",path:"C:/Users/dev/.app/assets/ui-design/SKILL.md",writable:!0,mode:"on",tokens:580,hash:"c71d80b4f21a9931",customized:!0},"anthropic-skills:pdf":{name:"anthropic-skills:pdf",raw:`---
name: pdf
description: 读取、合并、拆分、填写、创建 PDF 文档，支持扫描件 OCR 提取。
author: official-plugin
---

# PDF 文档处理技能

提供 PDF 文本抽取、表格解析、页面合并拆分以及表单填充的标准工作流。

1. 优先使用结构化文本抽取
2. 遇到扫描件自动切换 OCR 管线
3. 输出前核对页数与版面完整度
`,frontmatter:{name:"pdf",description:"读取、合并、拆分、填写、创建 PDF 文档，支持扫描件 OCR 提取。",author:"official-plugin"},body:"# PDF 文档处理技能",source:"plugin",dir:"C:/Users/dev/.claude/plugins/anthropic-skills/pdf",path:"C:/Users/dev/.claude/plugins/anthropic-skills/pdf/SKILL.md",writable:!1,readonlyReason:"插件提供的 skill，更新插件时会被覆盖",mode:"user-invocable-only",tokens:null,hash:"8f02cc19a11e4022"},simplify:{name:"simplify",raw:"",frontmatter:{},body:"",source:"bundled",dir:null,path:null,writable:!1,readonlyReason:"CLI 自带 skill，内容在程序内，无法查看或编辑",mode:"user-invocable-only",tokens:null,hash:""}},P=`---
name: ui-design
description: 设计、实现、打磨网页或桌面应用界面与交互动效时使用，带截图、录帧与逐帧采样闭环。
---

# 界面设计与交互动效（内置原版）

遵循基线截图 → 量化规格 → 实现 → 对比验收闭环。
`,j={type:"object",required:["agent","prompt"],properties:{agent:{type:"string",description:"目标智能体名称，如 explore / coder / reviewer"},prompt:{type:"string",description:"需要子智能体完成的完整任务说明与上下文要求"},background:{type:"boolean",description:"是否在后台异步执行，完成后通过结果 ID 回传",default:!0},options:{type:"object",description:"可选执行参数配置",required:["mode"],properties:{mode:{type:"string",enum:["auto","readonly","plan"],description:"子智能体执行权限模式",default:"auto"},maxSteps:{type:"number",description:"单次任务最大工具调用轮次上限",default:40}}}}},O={type:"object",properties:{focus:{type:"string",description:"压缩摘要时优先保留的上下文重点说明"}}},U={usedTokens:48200,totalTokens:2e5,percent:24.1,categories:[{name:"System tools",tokens:12400,percent:6.2},{name:"System tools (deferred)",tokens:5800,percent:null},{name:"Messages",tokens:29e3,percent:14.5}],deferred:[],mcpTools:[],agents:[],skills:[{name:"my-workflow",mode:"on",tokens:460,source:"userSettings"},{name:"cosyee:ui-design",mode:"on",tokens:580,source:"builtin"},{name:"anthropic-skills:pdf",mode:"user-invocable-only",tokens:null,source:"plugin"},{name:"simplify",mode:"user-invocable-only",tokens:null,source:"bundled"}],mcpServers:[{name:"cosyee",status:"connected",tokens:1480,tools:[{name:"delegate",tokens:720,description:`把独立子任务派发给委派智能体在同一工作目录里并行完成，默认后台运行，结束后回传结果 ID。

input_schema: `+JSON.stringify(j)},{name:"delegate_send",tokens:210,description:"给已有的委派任务追加指令或插话。"},{name:"delegate_stop",tokens:160,description:"停止正在运行的委派任务。"},{name:"delegate_result",tokens:190,description:"凭完成通知中的 result_id 读取任务完整输出。"},{name:"delegate_agents",tokens:200,description:"列出当前可委派的智能体清单与用途。"},{name:"request_compaction",tokens:240,description:`在阶段性工作完成后主动请求压缩当前会话上下文，压缩后自动继续执行。

input_schema: `+JSON.stringify(O)}]}],tools:["Read","Edit","Bash","mcp__cosyee__delegate","mcp__cosyee__delegate_send","mcp__cosyee__delegate_stop","mcp__cosyee__delegate_result","mcp__cosyee__delegate_agents","mcp__cosyee__request_compaction"],disabledTools:[],toolTokens:[{name:"Read",tokens:860,estimated:!0},{name:"Edit",tokens:1120,estimated:!0},{name:"mcp__cosyee__delegate",tokens:720},{name:"mcp__cosyee__delegate_send",tokens:210},{name:"mcp__cosyee__delegate_stop",tokens:160},{name:"mcp__cosyee__delegate_result",tokens:190},{name:"mcp__cosyee__delegate_agents",tokens:200,deferred:!0,loaded:!0},{name:"mcp__cosyee__request_compaction",tokens:240,deferred:!0}],toolLoad:{Read:{load:"resident"},Edit:{load:"resident"},mcp__cosyee__delegate:{load:"resident"},mcp__cosyee__delegate_send:{load:"resident"},mcp__cosyee__delegate_stop:{load:"resident"},mcp__cosyee__delegate_result:{load:"resident"},mcp__cosyee__delegate_agents:{load:"deferred",loaded:!0},mcp__cosyee__request_compaction:{load:"deferred"}},untilAutocompact:118e3,at:Date.now()},u=Date.now(),$=[{id:"turn-1",userText:"帮我核对预览浮窗的实现细节",attachments:[],status:"done",statusText:"",steps:[{kind:"tool",id:"st-1",name:"Read",input:{file_path:"web/src/ui/files/FilePreview.tsx"},summary:"web/src/ui/files/FilePreview.tsx",result:{isError:!1,content:"ok"}},{kind:"tool",id:"st-2",name:"Read",input:{file_path:"web/src/styles/tokens.css"},summary:"web/src/styles/tokens.css",result:{isError:!1,content:"ok"}}],answer:"已完成核对",skills:[{id:"sk-1",name:"my-workflow",source:"user",status:"loaded",args:"--strict"},{id:"sk-2",name:"cosyee:ui-design",source:"model",status:"loaded",args:"预览浮窗验收"}],subagents:[{toolUseId:"sub-1",title:"排查样式令牌与容器查询断点",subagentType:"explore",status:"done",delegate:!0,turn:{id:"sub-t1",userText:"排查样式令牌",attachments:[],status:"done",statusText:"",steps:[],answer:"完成",subagents:[],startedAt:u-18e4}}],startedAt:u-3e5}],k={counts:{Read:1284,mcp__cosyee__delegate:64,mcp__cosyee__request_compaction:19},skills:{"my-workflow":18,"cosyee:ui-design":42,"anthropic-skills:pdf":7,simplify:12},sessions:36,at:u},w={"sess-a":"预览浮窗与编辑器联调","sess-b":"上下文面板样式打磨","sess-c":"工作区工具统计优化"},z=[{label:"Skill（可写）",target:{kind:"skill",name:"my-workflow"}},{label:"Skill（内置已自定义）",target:{kind:"skill",name:"cosyee:ui-design"}},{label:"Skill（插件只读）",target:{kind:"skill",name:"anthropic-skills:pdf"}},{label:"Skill（CLI 自带）",target:{kind:"skill",name:"simplify"}},{label:"工具（应用自带 + Schema）",target:{kind:"tool",name:"mcp__cosyee__delegate"}},{label:"工具（CLI 内置）",target:{kind:"tool",name:"Read"}}];function M(i){const n=i.get("kind")==="tool"?"tool":"skill",m=i.get("name");return m?{kind:n,name:m}:n==="tool"?{kind:"tool",name:"mcp__cosyee__delegate"}:{kind:"skill",name:"my-workflow"}}function J(){const i=o.useMemo(()=>new URLSearchParams(location.search),[]),n=i.get("theme"),m=i.get("max")==="1",v=i.get("closed")==="1",[S,x]=o.useState(()=>n==="light"||n!=="dark"&&document.documentElement.dataset.theme==="light"?"light":"dark"),[_,C]=o.useState(()=>M(i)),[g,y]=o.useState(!v),[f,E]=o.useState(1),[R,h]=o.useState(U),[T,p]=o.useState("就绪"),l=o.useRef(structuredClone(A)),c=o.useRef(null);c.current||(c.current={getSkillDetail:a.getSkillDetail,saveSkill:a.saveSkill,getRecentCalls:a.getRecentCalls},a.getSkillDetail=async e=>{const t=l.current[e];if(!t)throw new Error(`未找到示例技能：${e}`);return structuredClone(t)},a.saveSkill=async e=>{const t=l.current[e.name];if(!t)throw new b("技能不存在",404,{});if(e.reset){const s="factory0012a9b4";return l.current[e.name]={...t,raw:P,hash:s,customized:!1},{hash:s,customized:!1}}if(e.baseHash&&e.baseHash!==t.hash){const s=new b("文件已被外部修改",409,{hash:t.hash});throw s.hash=t.hash,s}const r=Math.random().toString(16).slice(2,18).padEnd(16,"0");return l.current[e.name]={...t,raw:e.raw??t.raw,hash:r,customized:e.name.startsWith("cosyee:")?!0:t.customized},{hash:r,customized:l.current[e.name].customized}},a.getRecentCalls=async(e,t)=>{var r;return{name:t,kind:e,total:e==="skill"?((r=k.skills)==null?void 0:r[t])??5:k.counts[t]??12,items:[{at:u-15*6e4,summary:e==="skill"?"验收预览浮窗深浅主题与宽窄布局":"web/src/ui/preview/EntityPreview.tsx",sessionId:"sess-a",project:"workspace-main"},{at:u-2*36e5,summary:e==="skill"?"排查工具栏液态胶囊切换动画":"web/src/ui/context/ContextPanel.tsx",sessionId:"sess-b",project:"workspace-main",subagent:!0},{at:u-26*36e5,summary:e==="skill"?"整理调用记录跨会话跳转体验":"server/src/toolStats.ts",sessionId:"sess-c",project:"workspace-main"}]}}),o.useEffect(()=>()=>{c.current&&(a.getSkillDetail=c.current.getSkillDetail,a.saveSkill=c.current.saveSkill,a.getRecentCalls=c.current.getRecentCalls,c.current=null)},[]),o.useEffect(()=>{(n==="dark"||n==="light")&&(document.documentElement.dataset.theme=n)},[n]);const I=()=>{const t=(document.documentElement.dataset.theme==="light"?"light":"dark")==="dark"?"light":"dark";document.documentElement.dataset.theme=t,x(t)};o.useEffect(()=>{if(!m||!g)return;const e=setTimeout(()=>{const t=document.querySelector('.cz-ep [aria-label="最大化"]');t==null||t.click()},40);return()=>clearTimeout(e)},[m,g,f]);const D=e=>{C(e),y(!0),E(t=>t+1)};return d.jsxs("div",{style:{minHeight:"100dvh",padding:16,background:"var(--bg)",backgroundImage:"var(--ambient)",color:"var(--text)",display:"flex",flexDirection:"column",gap:12},children:[d.jsxs("div",{style:{display:"flex",flexWrap:"wrap",alignItems:"center",gap:8,padding:"10px 12px",border:"1px solid var(--border)",borderRadius:"var(--r-md)",background:"var(--bg-elev)",fontSize:"var(--fs-xs)"},children:[d.jsx("strong",{style:{fontSize:"var(--fs-sm)",marginRight:4},children:"EntityPreview 调试页"}),z.map(e=>{const t=g&&_.kind===e.target.kind&&_.name===e.target.name;return d.jsx("button",{type:"button","data-dev-preset":`${e.target.kind}:${e.target.name}`,onClick:()=>D(e.target),style:{height:26,padding:"0 10px",borderRadius:"var(--r-sm)",border:"1px solid var(--border-strong)",background:t?"var(--accent)":"var(--bg)",color:t?"var(--on-accent)":"var(--text)",cursor:"pointer"},children:e.label},`${e.target.kind}:${e.target.name}`)}),d.jsx("button",{type:"button",onClick:I,style:{height:26,padding:"0 10px",borderRadius:"var(--r-sm)",border:"1px solid var(--border-strong)",background:"var(--bg)",color:"var(--text-2)",cursor:"pointer",marginLeft:"auto"},children:S==="dark"?"切换浅色":"切换深色"}),d.jsx("span",{style:{color:"var(--text-3)"},children:T})]}),g&&d.jsx(L,{target:_,nonce:f,session:"sess-a",cwd:"F:/Cosyee",usage:R,turns:$,toolStats:k,onSkillMode:(e,t)=>{l.current[e]&&(l.current[e].mode=t),h(r=>({...r,skills:r.skills.map(s=>s.name===e?{...s,mode:t}:s)})),p(`切换状态：${e} → ${t}`)},onToolToggle:(e,t)=>{h(r=>{const s=new Set(r.disabledTools??[]);return t?s.delete(e):s.add(e),{...r,disabledTools:[...s]}}),p(`工具开关：${e} → ${t?"启用":"停用"}`)},onSkillReveal:e=>p(`打开目录：${e}`),sessionTitle:e=>w[e],onJumpSession:e=>p(`跳转会话：${w[e]??e}`),onClose:()=>{y(!1),p("已关闭浮窗")}})]})}export{J as default};

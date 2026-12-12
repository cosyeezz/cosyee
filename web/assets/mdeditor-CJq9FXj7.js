import{r as a,j as t}from"./index-DITpDdsM.js";import{M as k}from"./MdEditor-BN3sySPR.js";import"./GooeyIndicator-D8sIpsCu.js";const h="dev.mdeditor",s=`---
name: cosyee-md-editor
version: "1.0"
tags: [markdown, codemirror, preview, flippable]
author: Cosyee Team
summary: >
  通用 Markdown 编辑器组件示例，包含 frontmatter 键值卡、分栏拖动、
  左右互换 FLIP 动效与实时滚动同步。
---

# Markdown 编辑器组件设计

本组件提供 **编辑 / 分栏 / 预览** 三种视图，支持实时渲染、键盘无障碍操作与深浅主题自适应。

## 核心特性

- **液态分段切换**：复用 \`GooeyIndicator\`，切换视图时面板平滑交叉淡化
- **分栏分隔条**：支持鼠标拖拽与键盘 \`← / →\`（每次 2%，按住 \`Shift\` 为 10%），比例夹在 20%–80%
- **左右互换**：点击工具栏互换按钮，通过 FLIP 位移动画平滑交换编辑与预览区
- **Frontmatter 识别**：文档开头的 YAML 属性自动渲染为顶部键值小卡

### 任务清单

- [x] CodeMirror 6 懒加载与主题变量对接
- [x] 预览区按编辑区滚动比例同步
- [x] \`Ctrl / Cmd + S\` 快捷键保存回调
- [ ] 更多扩展工具栏插槽示例

> 提示：按 \`Ctrl + F\` 可在编辑区打开内嵌搜索栏；按 \`Ctrl + S\` 触发保存。

## 代码块示例

\`\`\`ts
export function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.round(Math.min(80, Math.max(20, value)));
}
\`\`\`

## 快捷键与参数表

| 操作 | 触发方式 | 说明 |
| --- | --- | --- |
| 保存文档 | \`Ctrl / Cmd + S\` | 触发 \`onSave\` 回调并清除未保存状态 |
| 细调分栏 | 分隔条聚焦 + \`← / →\` | 每次增减 2%，范围 20%–80% |
| 粗调分栏 | 分隔条聚焦 + \`Shift + ← / →\` | 每次增减 10%，范围 20%–80% |
| 查找替换 | 编辑区 \`Ctrl / Cmd + F\` | 打开 CodeMirror 顶部搜索面板 |

## 长文档滚动同步测试

1. 第一段：在分栏模式下滚动左侧编辑区，右侧预览区会按当前滚动比例同步跟随。
2. 第二段：使用 \`requestAnimationFrame\` 节流，避免高频滚动事件引发抖动。
3. 第三段：切换为「只读」模式时，工具栏自动隐藏模式切换分段，仅展示预览内容。
4. 第四段：所有动效仅受根元素 \`data-motion="reduce"\` 控制，不随系统偏好静默关闭。
`;function C(e){return e==="edit"||e==="split"||e==="preview"?e:void 0}function R(){const e=new URLSearchParams(location.search),i=C(e.get("mode"));if(i)try{localStorage.setItem(`${h}.mode`,i)}catch{}const r=e.get("theme"),[x,p]=a.useState(()=>r==="light"||r!=="dark"&&document.documentElement.dataset.theme==="light"?"light":"dark"),[n,b]=a.useState(()=>e.get("readonly")==="1"),[f,c]=a.useState(s),[l,m]=a.useState(s),[u,y]=a.useState(0),o=l!==f;a.useEffect(()=>{(r==="dark"||r==="light")&&(document.documentElement.dataset.theme=r)},[r]);const S=()=>{const v=(document.documentElement.dataset.theme==="light"?"light":"dark")==="dark"?"light":"dark";document.documentElement.dataset.theme=v,p(v)},g=()=>{c(l),y(d=>d+1)};return t.jsxs("div",{style:{height:"100dvh",display:"flex",flexDirection:"column",gap:12,padding:16,background:"var(--bg)",backgroundImage:"var(--ambient)",color:"var(--text)"},children:[t.jsxs("div",{style:{flex:"none",display:"flex",alignItems:"center",gap:8,padding:"8px 12px",border:"1px solid var(--border)",borderRadius:"var(--r-md)",background:"var(--bg-elev)",fontSize:"var(--fs-xs)"},children:[t.jsx("strong",{style:{fontSize:"var(--fs-sm)",marginRight:8},children:"MdEditor 调试页"}),t.jsx("button",{type:"button",onClick:S,style:{height:26,padding:"0 10px",borderRadius:"var(--r-sm)",border:"1px solid var(--border-strong)",background:"var(--bg)",color:"var(--text)",cursor:"pointer"},children:x==="dark"?"切换浅色":"切换深色"}),t.jsx("button",{type:"button",onClick:()=>b(d=>!d),style:{height:26,padding:"0 10px",borderRadius:"var(--r-sm)",border:"1px solid var(--border-strong)",background:n?"var(--accent)":"var(--bg)",color:n?"var(--on-accent)":"var(--text)",cursor:"pointer"},children:n?"退出只读":"只读模式"}),t.jsx("button",{type:"button",onClick:()=>{m(s),c(s)},style:{height:26,padding:"0 10px",borderRadius:"var(--r-sm)",border:"1px solid var(--border-strong)",background:"var(--bg)",color:"var(--text-2)",cursor:"pointer"},children:"重置示例"}),t.jsx("span",{style:{marginLeft:"auto",color:"var(--text-3)"},children:u>0?`已保存 ${u} 次`:"按 Ctrl+S 测试保存"})]}),t.jsx("div",{style:{flex:"1 1 0",minHeight:0},children:t.jsx(k,{value:l,onChange:m,onSave:g,readOnly:n,dirty:o,storageKey:h,initialMode:i??"split",toolbarExtra:n?null:t.jsx("button",{type:"button",onClick:g,disabled:!o,style:{height:26,padding:"0 10px",borderRadius:"var(--r-sm)",border:"1px solid var(--border-strong)",background:o?"var(--accent)":"transparent",color:o?"var(--on-accent)":"var(--text-3)",fontSize:"var(--fs-xs)",cursor:o?"pointer":"default",opacity:o?1:.6},children:"保存"})})})]})}export{R as default};

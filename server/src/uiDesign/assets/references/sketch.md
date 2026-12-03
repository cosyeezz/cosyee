# 灰阶线框图与示意图

把精简 HTML 片段渲染成自动裁边的灰阶线框 PNG 与可预览 HTML。线稿源只写 body 片段（不写 `<style>`），样式由脚本自动注入。

## 用途

线稿主要用于**确认与解释示意图**：和用户确认需求、解释方案或梳理结构时画个图（「你说的是这样吗」「方案大概长这样」），表达页面骨架、模块关系或流程。很小的示意（三四个节点以内）直接在对话里用字符画即可，不必出图。

项目已有设计规范时，新界面的布局直接用「画板」（`design/boards/<id>.json`）拼真实组件并经 `spec codegen` 生成结构代码，不再用灰阶线稿挑布局；仅在无设计规范的项目里做界面布局初稿时，才并排画 2–3 个线稿变体给用户挑。

## 命令

```bash
{{UI}} sketch <src.html> [--out <png>] [--width <px>] [--scale <n>]
{{UI}} sketch new <file> [--force]
```

- `sketch <src.html>`：包装内置线框样式并无头渲染，按内容自动裁边；同时在输出目录生成 `<名>.preview.html`，stdout 输出 `{png, html, width, height}` JSON。默认输出到源文件同目录同名 `.png`。
- `sketch new <file>`：生成最小起步片段模板。

## 写法与成本约束

- **界面线稿**：先看一眼现状（已有截图或代码）。并排画 2–3 个布局变体，第一栏可放「现状」作对照；每个变体控制在 **15–25 行**，配 `<h2>` 标题、`<p>` 一句说明和编号批注（`.sk-n` + `.sk-notes`）。
- **解释示意图**：用流程节点/箭头、分层框或窗口骨架表达结构与关系。
- **成本约束**：每轮只出 **1 张图**；自己最多看 **1 次** 渲染图确认没画崩。源文件保留原地，多轮迭代时只改有变化的变体。
- **交付方式**：回复里用 Markdown 链接给出 PNG 路径；需要放大查看或对比时，也可按需用内置浏览器打开生成的 `.preview.html`。

## 线框词汇表

### 容器与排版

| 类名 | 用途 |
|---|---|
| `.sk` | 横向并排多个变体或区块 |
| `.sk-v` / `.sk-v.wide` | 单个变体列（340px / 460px），内放 `<h2>` 标题与 `<p>` 一句说明 |
| `.sk-panel` | 实线圆角卡片面板（纵向堆叠子项） |
| `.sk-box` | 虚线内嵌分组框（展开区、子区域） |
| `.sk-row` / `.sk-col` | 横向对齐行 / 纵向堆叠列 |
| `.sk-grow` | 占满剩余空间 |
| `.sk-h` / `.sk-num` / `.sk-muted` | 加粗标题 / 大数字指标 / 次要灰字 |
| `.sk-line` / `.sk-bar` | 占位横条 / 多段占比条（子项 `<i>`、`.b`、`.c`） |
| `.sk-gap` | 小段垂直留白 |

### 控件与批注

| 类名 | 用途 |
|---|---|
| `.sk-chips` + `.sk-chip` | 胶囊芯片矩阵；`.off` 虚线停用，`.warn` 加粗强调 |
| `.sk-dot` | 状态点；`.off` 空心，`.warn` 双环强调 |
| `.sk-sw` / `.sk-sw.off` | 开关（开 / 关） |
| `.sk-btn` | 线框按钮 |
| `.sk-seg` | 分段控制器（子 `<span>` 加 `.on` 为选中） |
| `.sk-ico` | 小图标占位方框 |
| `.sk-n` + `.sk-notes` | 黄色编号圆点与下方批注便签列表 |

### 解释示意图词汇

| 类名 | 用途 |
|---|---|
| `.sk-flow` / `.sk-flow.v` | 横向 / 纵向流程图容器 |
| `.sk-node` | 流程节点；`.hi` 灰底加粗强调，`.dash` 虚线可选节点 |
| `.sk-arrow` | 带标签箭头（内容为箭头上的文字，可留空） |
| `.sk-layers` + `.sk-layer` | 层叠分层框；`.soft` 浅灰底，`.dash` 虚线层，`.sk-layer-hd` 层标题 |
| `.sk-win` + `.sk-win-bar` | 带标题栏和三点的窗口外框 |
| `.sk-shell` + `.sk-side` + `.sk-main` | 侧栏 + 主区的整页骨架（放进 `.sk-win` 内） |

## 片段示例

横向流程：

```html
<div class="sk-flow">
  <div class="sk-node"><span class="sk-h">主会话</span><span class="sk-muted">明确需求</span></div>
  <span class="sk-arrow">勾轮廓</span>
  <div class="sk-node hi"><span class="sk-h">线稿</span><span class="sk-muted">挑布局</span></div>
  <span class="sk-arrow">定稿</span>
  <div class="sk-node"><span class="sk-h">实现</span></div>
</div>
```

分层 + 窗口骨架：

```html
<div class="sk">
  <div class="sk-v"><h2>分层示意</h2><p>自上而下的三层结构</p>
    <div class="sk-layers">
      <div class="sk-layer soft"><span class="sk-layer-hd">表现层</span><div class="sk-row"><span class="sk-chip">视图</span><span class="sk-chip">交互</span></div></div>
      <div class="sk-layer"><span class="sk-layer-hd">服务层</span><div class="sk-row"><span class="sk-chip">路由</span><span class="sk-chip">状态</span></div></div>
    </div>
  </div>
  <div class="sk-v"><h2>整页骨架</h2><p>侧栏导航 + 主工作区</p>
    <div class="sk-win">
      <div class="sk-win-bar">工作台</div>
      <div class="sk-shell">
        <div class="sk-side"><span class="sk-h">导航</span><span class="sk-line"></span><span class="sk-line"></span></div>
        <div class="sk-main"><span class="sk-h">主区</span><div class="sk-box"><span class="sk-muted">内容卡片</span></div></div>
      </div>
    </div>
  </div>
</div>
```

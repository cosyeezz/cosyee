# 布局、对齐与玻璃层叠

## 容器查询与窄栏适配

- 侧栏/卡片断点用 `@container` 而非 `@media`（宽屏下侧栏仍可能只有 `240px`）。
- `container-type` 只加在不含 `position: fixed` 子元素的容器上，避免建立包含块导致 `fixed` 错位。
- **窄栏重构**：
  - `~240px` 三等分横向分段（单格约 `67px`）改为「图标在上、名称在下」，配合 `@container (max-width: 259.9px)` 下拉区切单列。
  - 列表项「名称 + 标签 + 计数 | 金额 + 用量」放不下时，右侧数值上下叠放、标签换到名称下方，保住名称完整。
  - 双列额度卡片（单数末项 `:last-child:nth-child(odd)` 占满行）在窄容器（如 `max-width: 299px`）切单列，保持「名称 | 条 | 百分比」一行式不退回两行。
- 表格式表单窄容器切块状，小标题用 `data-label` + `::before`；空 `grid-area` 仍占 `row-gap`，配合 `:has()` 分场景写 `grid-template-areas`。
- 「标签 + 控件」同行：`flex-wrap: wrap` + 控件 `flex: 1 1 160px`；左侧缩进加在标签而非容器，防换行后溢出。
- 按钮全隐藏时外层用 `:not(:has(> .btn:not([hidden])))` 收起，防留空行。

## Subgrid 同组对齐

```css
.group { display: grid; grid-template-columns: minmax(0, max-content) auto minmax(0, 1fr) auto; }
.group-row {
  display: grid; grid-column: 1 / -1;
  grid-template-columns: minmax(0, max-content) auto minmax(0, 1fr) auto;
  grid-template-columns: subgrid;
}
```

- 可选部件显式写 `grid-area` 防缺项串列；列间距用 `margin` 不用 `column-gap`（空列也占 gap）。
- 共用列短标签加 `justify-self: start` 防被拉宽。
- 数值列按实测 `em` 定宽（如 `100%` 约 `3.01em` 给 `3.2em`；`已用 / 总量` 用 `max-content` + `min-width: 6.8em`）；`text-align: right` 超宽仍向右溢出压字。
- 固定上限列（如 `minmax(0, 8.6em)`）先分配、最后分配 `fr` 列，变窄先缩进度条保住文字。
- 右上角徽标容器 `align-self: start; height: 1.5em`（等于标题行高），有副标题时仍与首行居中对齐。

## 视觉重心补偿

- 几何居中 ≠ 视觉居中：圆形按钮里的播放三角按外接框居中会显得偏左，向右微调，约 `1/10` 图标宽量级，以目测居中为准；星形、下载等不对称图标同样按视觉重心微调（`translate` 或 SVG `viewBox` 偏移）。
- 整体别扭时不逐个挪像素：先统一对齐基准线（标题、正文、卡片边缘落在同一条线）与左右间距，再按图标形状做重心补偿。

## 溢出、截断与 Flex 陷阱

- 滚动 flex 列子项加 `flex: none`，防超高时 `overflow: hidden` 子项被压成 `0` 高。
- 纵向 flex 表单输入框勿写 `flex: 1 1 0`，防高度被压扁。
- `overflow: hidden` + `ellipsis` 短标签补 `padding-block: 1px 2px` 与明确 `line-height`，防裁掉 `g`/`y` 下伸部。
- `·` 分隔统计行不 `join` 成单串：每项包 `white-space: nowrap` 的 `span`，分隔符放外部，仅在分隔符处换行。

## Sticky 吸顶与滚到底分隔线

- `sticky` 从滚动容器内边距起算，`top` 须减容器顶部 padding，防内容从标题上方漏出。
- 吸顶实底用 `IntersectionObserver`（+1px 哨兵）只在吸住时铺，常驻实底显黑块。
- 长表单拆「标题 / 滚动内容 / 按钮栏」，用 `scroll` + `ResizeObserver`（rAF 合并）仅在下方有内容时画按钮栏顶线。

## 玻璃嵌套与 Portal

- `backdrop-filter` 会创建包含块，内部 `position: fixed` 气泡须 portal 到 `body`；原父级 `:has(气泡)` 改为触发器外壳 `is-open`（用 `:where()` 控优先级）。
- 玻璃弹层内再弹的下拉/气泡用实底色：嵌套 `backdrop-filter` 采不到底层页面，半透明会透出下方内容。

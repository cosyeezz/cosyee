# 展开、弹层与折叠过渡

## FLIP 点击展开放大

> 效果：点中卡片或按钮时，它从原位顺滑撑开成完整详情视图，关闭时原路缩回原来的位置，像展开又折回。

点击触发器原位放大为详情视图，关闭时原路收回；用于有明确来源的详情页与模态弹窗。

- 记录首尾 `getBoundingClientRect()`，用 `transform` 反推位移与缩放；内容在展开后期淡入避免被拉伸；关闭时焦点归还触发器，`Esc` 可关。
- **来源缺失兜底**：来源元素已卸载或滚出视口时，用 CSS 兜底入场（`scale(0.96) translateY(6px)` + 淡入，约 `220ms`），关闭原地淡出。
- **遮罩同步**：每条关闭分支（含兜底）都让遮罩底色与 `backdrop-filter` 同步归 `0`。
- **同弹窗换内容**：子视图切换重建时支持关闭入场（如 `enter: false`）；所有关闭出口统一走「先播收回、再回调」。

## 锚定气泡与贴边面板

> 效果：气泡贴着触发按钮轻快地弹出来，微微放大并淡入，关闭时原角收回去，干净利落。

贴近按钮/输入框的下拉、确认气泡与工具面板不适合 FLIP，改用 CSS transition。

- `transition` + `@starting-style` 入场 + `is-leaving` 延迟卸载（等 `transitionend` 或超时），退场途中重开可直接接回；`transform-origin` 对准触发角。
- 退场期间立即加 `inert` 并清空回调，屏蔽全局快捷键防重复提交。
- 滚动容器内的下拉打开前量到底边距离，放不下向上弹（origin 改 `bottom`）；轮询刷新不重算方向。气泡按实测宽度夹在容器或视口内。

```css
.popover { transition: opacity 180ms ease-out, transform 180ms ease-out; transform-origin: top right; }
@starting-style { .popover { opacity: 0; transform: scale(0.96) translateY(-4px); } }
.popover.is-leaving { opacity: 0; transform: scale(0.96) translateY(-4px); }
```

## 折叠小节与高度过渡

> 效果：点开小节时内容区顺滑拉开，子行依次轻快浮现，中途再点也能无缝折返，不生硬跳动。

- **短内容折叠**：`grid-template-rows: 0fr ↔ 1fr` + `opacity`（`220ms`）+ `@starting-style` + 延迟卸载，中途反向高度连续；展开后 `scrollIntoView({ block: 'nearest' })`。
- **多层树**：每层独立折叠容器，行入场错开 `--row-i` 每层从 `0` 计、上限 `7`。
- **内容区高度过渡**：外层 `height` transition + `overflow: hidden`，effect 清理时记 `getBoundingClientRect().height` 作下次起点无缝接续；异步高度变化用 `ResizeObserver` 跟随，过渡结束恢复 `height: auto`，非过渡期（`style.height === ''`）才更新基准高度。
- **行内展开详情**：subgrid 放 `grid-column: 1 / -1; grid-row: 2`；flex 设 `flex-wrap: wrap` + 详情 `flex: 1 1 100%`；标题按钮保底单行 `min-height` 防首行跳动。

## 悬停详情卡片

> 效果：鼠标停在列表项片刻，详情卡轻巧浮出；光标上下换行时，卡片顺着行位流畅滑过去，不闪烁也不重排整列。

整列共用一张 portal 到 `body` 的卡片，独立订阅式控制器管理状态，指针事件不重渲染整列。

- **延时**：首次 `400ms`；已开或刚关 `300ms` 内换行仅 `70ms`；离开宽限 `220ms` 便于移入卡片；划过行内按钮不关（按下才关）。
- **双层分离**：外层管 `translate3d` 行间滑动，内层管 `@starting-style` 入退场；首次打开隔两帧再开位移过渡，防从旧位置滑来。
- **边界**：任意行 `leave` 都重置关闭计时；滚动关闭只监听包含触发器的容器（不用全局捕获）；打开中刷新保留旧内容不退回骨架；其他弹层开着时禁止弹出；切分段时主动关闭。

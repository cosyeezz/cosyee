# 动效与交互工程约束

## 实现前先读上下文

- 复用已有技术栈与设计令牌（时长/缓动/圆角/色值变量）；纯 CSS + 少量 JS 能做的不新增动画库，未经同意不引新依赖。
- 动手前将模糊描述量化为具体时长、缓动、位移/缩放/角度、触发与打断策略。

## 性能与合成层

- 只动 `transform` / `opacity` / `filter`，避免触发布局（短内容折叠例外，见 `expand-overlay.md`）。
- 背景色切换（开关槽、选中行）用 `::before` 叠加层做 `opacity` 交叉淡化，不过渡 `background`。
- 高频 `pointermove` / `scroll` / `resize` 用 rAF 节流合并；控制 `backdrop-filter` 面积与层数；动画中文字保持清晰不抖动。

## 动效开关策略

- **默认照常播放**：系统开启「减少动态效果」时动画也照常播放，不要自动按 `prefers-reduced-motion` 关闭动效。
- **尊重项目显式开关**：仅当项目自身提供关闭开关（如根元素 `data-motion="reduce"`）时降级为瞬时切换：

```css
:root[data-motion="reduce"] *,
:root[data-motion="reduce"] *::before,
:root[data-motion="reduce"] *::after {
  animation-duration: 0.01ms !important;
  transition-duration: 0.01ms !important;
}
```

## 键盘、焦点与层叠

- 分段/列表支持方向键与 Tab；roving tabindex 落到生效项或首可用项，方向键跳过禁用项。
- 多级弹层按栈管理关闭，`Esc` 一次只关顶层。
- `Enter` 选中候选项并归还焦点给触发按钮时调用 `preventDefault()`，防同次回车再点开弹层。
- 请求临时禁用控件前记住焦点，禁用解除后若用户未移走则归还（检查放在禁用解除后）。

## 触屏与悬停

- **热区不随视觉缩小**：小图标外扩可点范围（触屏热区至少 `44px`，如 `16px` 图标外扩到 `44px`，可用 `padding` 或 `::after` 外扩），不要求用户对准图标本身；列表整行可点；相邻热区首尾相接，不留点上去毫无反应的缝，也不互相重叠——碰到邻居时扩到两者中线为止。
- 非鼠标设备关闭悬停装饰效果（聚光、停靠栏、波浪放大）或提供点击替代。
- 触屏下悬停按钮常驻并放大至至少 `32px`；放大后检查旧规则有无固定 `min-height` / `padding` 盖回去。
- 多行列表项悬停操作只盖住标题行并只让标题行让位，防压到下方条或引发悬停重排。

## 优先级、轮询与清理

- 变体类与基础类同优先级且写在前面会被静默覆盖且不触发溢出检测；用复合选择器或放在基础规则之后。
- 定时轮询按 key 增量更新，不卸载已展开节点、不关闭已开下拉、不冲掉用户输入。
- 卸载/离开时清理监听、rAF、`ResizeObserver`/`IntersectionObserver` 与计时器；明确 `z-index` 分层，留意 `transform`/`filter`/`backdrop-filter`/`container-type` 新建的层叠上下文或包含块。

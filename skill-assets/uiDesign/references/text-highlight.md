# 正文高亮与引文标记

## CSS Custom Highlight API

> 效果：正文排版纹丝不动，命中词句与批注直接浮现分层底色，跳转定位时轻闪一下再柔和褪去。

在不改动正文/Markdown DOM 的前提下高亮任意文本范围（搜索命中、引文批注、草稿、跳转闪烁）。

- **显式优先级**：多层高亮必须设 `Highlight.priority`（如 常驻 `1` < 草稿 `2` < 悬停 `3` < 闪烁 `4`），否则重算后底层会盖住高层。
- **不支持 CSS 过渡**：`::highlight()` 不吃 `transition`，改 `:root` 变量配合 `color-mix()` 也不重绘。需要闪烁/渐变时，在 rAF 中直接更新专用 `<style>` 里的 `::highlight()` 规则：

```ts
function setFlashAlpha(el: HTMLStyleElement, alpha: number) {
  el.textContent = alpha <= 0 ? '' :
    `::highlight(quote-flash) { background-color: rgb(var(--accent-rgb) / ${alpha.toFixed(3)}); }`;
}
```

## 引文标记：只用下划线 + 淡底，点文字本身

> 效果：被标记的文字只带一道克制的下划线和极淡底色，光标移上去颜色轻轻加深，点文字本身即可跳转，拖动选字照常顺手。

页边图标、句尾气泡角标都试过，用户都嫌丑：图标会抢视线，还会和正文抢位置。状态直接画在文字上，不加任何附属图标。

- **分层样式**（`::highlight()` 支持 `text-decoration`）：
  - 草稿：强调色约 60% 的虚线下划线，加约 8% 的底色；
  - 已确认：约 50% 的实线下划线，加约 10% 的底色；
  - 悬停：100% 实线下划线，加约 18% 的底色，约 160ms 渐变（用上面 rAF 改规则的做法）；
  - 跳转闪烁才用明显的底色。
  - 下划线粗 `1.5px`，`text-underline-offset: 3px`。
- **点击命中**（Highlight 本身不能点）：在滚动容器上委托监听 `pointermove`（rAF 合并）和 `click`。
  - 用 `document.caretPositionFromPoint`（回退到 `caretRangeFromPoint`）取点，`Range.isPointInRange` 判断落在哪段，再用 `range.getClientRects()` 校验，排除行尾空白。
  - 多段重叠时取最短的。
  - 命中时容器加 `cursor: pointer`，临时设 `title` 说明点击后去哪，离开时还原。
- **别误伤选字**：只在 `getSelection().isCollapsed` 为真时才算点击，在标记上拖动选字照常；`a, button, code, pre` 里的点击不处理；触屏点一下直接触发，不做悬停效果。
- **键盘可达**：每段标记放一个 sr-only 按钮，`aria-label` 和 `title` 用同一句文案；focus 时等同悬停，下划线加粗到 `2px` 作焦点指示，不画可见的框。
- 验证方法见 `verify.md`。

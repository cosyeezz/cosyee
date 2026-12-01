# 正文高亮与引文标记

## CSS Custom Highlight API

在不改动正文/Markdown DOM 的前提下高亮任意文本范围（搜索命中、引文批注、草稿、跳转闪烁）。

- **显式优先级**：多层高亮必须设 `Highlight.priority`（如 常驻 `1` < 草稿 `2` < 悬停 `3` < 闪烁 `4`），否则重算后底层会盖住高层。
- **不支持 CSS 过渡**：`::highlight()` 不吃 `transition`，改 `:root` 变量配合 `color-mix()` 也不重绘。需要闪烁/渐变时，在 rAF 中直接更新专用 `<style>` 里的 `::highlight()` 规则：

```ts
function setFlashAlpha(el: HTMLStyleElement, alpha: number) {
  el.textContent = alpha <= 0 ? '' :
    `::highlight(quote-flash) { background-color: rgb(var(--accent-rgb) / ${alpha.toFixed(3)}); }`;
}
```

## 引文下划线与末尾气泡

相比铺底色 + 远端页边图标，轻量下划线加句尾气泡更克制不打断阅读。

- **分层样式**：常驻态用 `::highlight()` 的 `text-decoration`（草稿虚线、已确认实线，粗 `1.5px`、`text-underline-offset: 3px`）；悬停加深并铺约 `10%` 淡底；跳转闪烁才用明显底色。
- **热区分离**：末尾气泡视觉尺寸约 `11px`，按钮保持至少 `16px` 透明点击热区。
- **零压字定位**：
  - 中文收尾标点（`。，；！？` 等，字形偏左下）结尾：气泡落进该标点字框右上留白，不加外环，压字面积为 `0`。
  - 非标点结尾：放末行 `rect.right + 2px` 并略上抬至文字顶部以上，加 `1px` 底色外环隔离。
  - 同位置多标记：向**左**（往引文内部）错开，不压向后方正文。
- 几何重叠校验与 2× 局部截图见 `verify.md`。

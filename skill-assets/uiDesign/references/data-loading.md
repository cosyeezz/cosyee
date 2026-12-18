# 数据唤醒、骨架屏与进度条

## 数据唤醒

> 效果：刚进仪表盘时，核心数字从 0 轻快滚动到目标值，趋势线从左到右一笔画出，到位后稳稳停住。

仪表盘首次进入时核心指标从 `0` 递增至目标值，趋势线自左向右绘制，完成后保持稳定。

- **数字递增**：rAF + `easeOutCubic`，按千分位/小数/货币格式化，加 `font-variant-numeric: tabular-nums` 防数字抖动。
- **趋势线**：SVG 用 `stroke-dasharray` 设路径总长，`stroke-dashoffset` 从总长过渡到 `0`。
- **播放时机**：仅首次进入播放，后续刷新不归零重播。

## 骨架屏与信息流加载

> 效果：整页骨架像被同一道斜向微光轻轻扫过，数据一到就原地柔和淡入成真实卡片，画面纹丝不跳。

先展示与真实卡片同形同位的骨架（圆头像、标题条、图片块），数据到达后零跳动切到真实内容。

- **共用一道光带**：所有骨架共享同一斜向光带（约 `1.5s` 左到右扫过），用统一视口坐标或 `background-attachment: fixed`，避免各块独立扫光。
- **零位移交叉淡化**：骨架与真实内容叠放同容器交叉淡化，图片预留 `aspect-ratio`。
- **错开浮现**：真实区块自上而下每块错开 `60ms` 淡入 + 上移 `8px`。

```css
.skeleton {
  background: linear-gradient(110deg, var(--sk-base) 30%, var(--sk-shine) 45%, var(--sk-base) 60%);
  background-size: 200vw 100%;
  background-attachment: fixed;
  animation: sk-sweep 1.5s linear infinite;
}
@keyframes sk-sweep { from { background-position: 100vw 0; } to { background-position: -100vw 0; } }
```

## 进度条

> 效果：进度条首次出现时从左端顺滑长到目标长度，数据刷新时直接从当前刻度平滑挪过去，不归零重播。

- 用 `transform: scaleX(var(--p))` + `transform-origin: left`，配 `@starting-style { transform: scaleX(0); }`：首次出现约 `600ms ease-out` 长出，刷新时从当前值平滑过渡不重播；动效开关关闭时去掉 `transition`（见 `engineering.md`）。

```css
.bar-fill { transform-origin: left; transform: scaleX(var(--p, 0)); transition: transform 600ms ease-out; }
@starting-style { .bar-fill { transform: scaleX(0); } }
```

- 窄栏与同行额度条网格布局见 `layout-align.md`。

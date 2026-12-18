# 视觉与交互验收指南

## 验收工作流

1. **总览图 + `check`**：先用 `shot` 拍多状态 × 深浅主题 × 关键宽度的总览图并加 `--check`（仅做文字体检时直接用 `check`，不出图）。项目若有统一预览页（如按区块/状态/主题渲染的 dev 页），优先用它配合 `--sel` 裁剪取图。
2. **看图额度**：每轮最多看 **3 张图**（总览图、对比图、动效图），整个任务约 **6 张**；其余截断/溢出、对比度、1–3px 错位一律看 `check` 的文字 JSON，不要逐张打开单图。
3. **动效核对**：用 `rec` 录默认 9 帧关键帧（3×3，标注毫秒），需要看轨迹时加 `--ghost` 出残影叠加图，打断场景用多个 `--scenario n=act` 分行排列；把输出 `summary{durationMs,maxScale,overshootPct,settleMs,droppedFrames,pass,fails}` 对照 `--spec` 验收，必要时补 `probe` 逐帧采样。
4. **防误伤回归**：成片修改前后分别截基线目录与当前目录，用 `diff <baseDir> <curDir> <outPrefix> [--threshold 0.005]` 在浏览器 canvas 里逐像素比对，只看差异超阈值拼出的图。
5. **检测通过 ≠ 好看**：`check` 抓不到吸顶重叠、层级混乱或观感粗糙，关键节点必须看总览图/对比图并写出实际看到的内容；交互场景要有真实触发证据（状态或采样属性确实变化）。

## 标准命令

```bash
# 多状态 × 深浅主题 × 多宽度总览图 + 质量检查
{{UI}} shot <url> <outPrefix> --widths 1280,760 --themes dark,light --states "normal=wait:0;;hover=hover:.card" --sel '[data-block=main]' --check

# 仅输出文字检查结果（截断/溢出、对比度 <4.5、兄弟元素 1-3px 错位）
{{UI}} check <url> --widths 1280,760 --themes dark,light

# 关键帧 3×3 拼图 + 残影图 + 曲线小结校验
{{UI}} rec <url> <outPrefix> --act 'click:.tab' --sel '.capsule' --frames 9 --ghost --spec "duration=160-260,overshoot<=6"

# 前后对比图（h 并排 / v 上下）
{{UI}} compare <before.png> <after.png> <out.png> --labels before,after --stack h

# 目录逐像素回归比对
{{UI}} diff <baseDir> <curDir> <outPrefix> --threshold 0.005

# 逐帧采样属性值
{{UI}} probe <url> --act 'click:.btn' --sel <css> --props transform,opacity,rect
```

## 动作输入与裁剪规则

- **Node 端真实输入**（`--pre` / `--act` / `--states` / `--scenario` 均支持，可用 `;` 串联）：
  - `hover:<sel>`：滚入视口居中并经 CDP 发送真实鼠标移动，**可触发 CSS `:hover` 与悬停回调**；
  - `click:<sel>`：滚入视口居中并发送真实鼠标左键点击；
  - `press:<key>`：发送真实按键（如 `Enter`、`Escape`、`Tab`、`ArrowDown`）；
  - `wait:<ms>`：等待指定毫秒。
- **合成事件限制**：JS 动作里的 `__ui.hover(sel)` 与 `__ui.click(sel)` 只派发合成指针/鼠标事件，**无法触发 CSS `:hover`**。凡验证 `:hover` 样式或真实悬停交互，一律使用 `hover:<sel>`；需要特殊 CDP 事件（如 `mouseWheel`）时以 `!` 开头传原始 CDP JSON 数组。
- **`--sel` 与 `--clip` 坐标规则**：
  - `--sel <css>` 按选择器自动裁到组件，默认四周留白 `--pad 16`；
  - `--clip <expr>` 可直接传**裸选择器**（不以 `(`、`{`、`[`、`document`、`window`、`__ui` 或引号开头即按选择器解析），也可传返回 `{x,y,width,height}` / 元素 / 选择器的 JS，默认 `--pad 0`；
  - 两者均使用**文档坐标**（`rect.x/y` 加上 `scrollX/Y`），负坐标时同步缩小裁剪宽高，避免滚屏后裁剪偏移；
  - 截图使用 `captureBeyondViewport: false`（先滚进视口再裁），组件高度超过视口时调大 `--height`。

## 动效与几何检查

- **关键帧与打断**：用 `--scenario` 把正常过渡与中途打断排在上下两行，结合 `summary` 和 `--ghost` 看轨迹与过冲，必要时用 `probe` 读 `transform`、`opacity`、高度或 `--m` 波峰。
- **循环流光**：间隔约 `900ms` 连拍 2–3 张确认矮控件上仅有一段光带。
- **悬停与不重排**：用 `hover:<sel>` 触发真实悬停；滚动后再取坐标，检查不重排时比**相对行内坐标**而非绝对坐标。
- **对齐与标记**：subgrid 逐行量部件相对行左端位置及徽标与标题竖直中点；正文标记用真实鼠标移动、点击、拖选再 `press:Tab`，读 `cursor`、`title`、`CSS.highlights.has()` 与跳转结果，确认拖选不误触发；表单截图前量输入框高度防压扁。

## 无头浏览器避坑

- **CDP 退出**：用 `Browser.close` 退出，别直接杀子进程（Windows 只杀启动器会残留占端口）；清理残留仅按自己的 `--user-data-dir` 匹配，勿动用户浏览器。
- **减少动效默认值**：无头模式默认 `prefers-reduced-motion` 为 `reduce`。脚本默认强制 `no-preference`；测减少动效分支时加 `--reduce`。
- **无头焦点**：无头下 `document.hasFocus()` 默认为 `false`，脚本已开焦点模拟；聚焦路径仍需单测与代码审查配合。
- **切主题**：`--theme-js` 只改根节点属性时，组件内部的主题状态（如切换按钮高亮）不会跟着变；要连带控件状态就用 `click:<sel>` 点主题按钮，或写存储后刷新。
- **检查误报**：`--check` 的截断项可能包含刻意 `overflow: hidden` 的装饰层、轮播容器和隐藏标签，按组件语义区分真截断与有意裁切。
- **查残留进程**：Windows 上按命令行关键字过滤进程会匹配到查询命令自身，要排除当前进程号。
- **精确选择器**：动作目标用类名或 `data-*` 属性选择器，不按泛用文字匹配以免误点。
- **安全 mock API**：注入假 `fetch` / `WebSocket` / 桥接前先判断协议与 URL，避免 `about:blank` 读 `localStorage` 报错或拦掉页面自身静态资源。

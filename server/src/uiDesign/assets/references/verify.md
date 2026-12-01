# 视觉与交互验收指南

## 核心原则

- **先拍基线**：改动前拍基线，改后用**同一命令、同参数**重拍，再生成前后对比图。
- **检测通过 ≠ 好看**：溢出检测抓不到吸顶重叠或样式覆盖错行，必须**逐张看图**并写出实际看到了什么。
- **交互要有证据**：用属性采样、返回值或前后状态变化证明动作确实触发，避免只测静态图漏掉「点了没反应」。

## 标准命令

```bash
# 多宽度 × 深浅主题 + 溢出检测
{{UI}} shot <url> <outPrefix> --widths 1280,760 --themes dark,light --overflow

# 录帧拼图（带时间戳）
{{UI}} rec <url> <outPrefix> --act '<js>' --ms 1000

# 前后对比图
{{UI}} compare <before.png> <after.png> <out.png>

# 逐帧采样属性值
{{UI}} probe <url> --act '<js>' --sel <css> --props transform,opacity,rect
```

- `--act` / `--pre` 可用内置辅助：`__ui.hover(sel)`、`__ui.click(sel)`、`__ui.sleep(ms)`、`__ui.$(sel)`。
- `--act` 以 `!` 开头为原始 CDP 输入命令 JSON 数组（如 `mouseMoved` / `mouseWheel`）。

## 动效与几何检查

- **关键帧与打断**：动效看起点、中间、终点及**中途打断**各帧，并用 `{{UI}} probe` 拿实际 `transform`、`opacity`、高度或 `--m` 波峰。
- **循环流光**：间隔约 `900ms` 连拍 2–3 张确认矮控件上仅有一段光带。
- **悬停与不重排**：悬停详情卡用真实鼠标快/慢两种速度移入；悬停前元素会先滚进视野，**坐标须在滚动后再取**，检查不重排时比**相对行内坐标**而非绝对坐标。
- **对齐与标记**：subgrid 逐行量部件相对行左端位置及徽标与标题竖直中点；正文标记用 CDP `Input.dispatchMouseEvent` 真实移动、点击、拖选，再按 Tab：读 `cursor`、`title`、`CSS.highlights.has()` 和跳转结果，确认拖选不会误触发，再出一张 `2×` 局部图；表单截图前量输入框高度防压扁。

## 无头浏览器避坑

- **CDP 退出**：用 `Browser.close` 退出，别直接杀子进程（Windows 只杀启动器会残留占端口）；清理残留仅按自己的 `--user-data-dir` 匹配，勿动用户浏览器。
- **减少动效默认值**：无头模式默认 `prefers-reduced-motion` 为 `reduce`。截静态图时由项目自己的开关稳定画面，脚本默认强制 `no-preference`；要测减少动效分支时加 `--reduce`。
- **无头焦点**：无头下 `document.hasFocus()` 默认为 `false`，脚本已开焦点模拟；聚焦路径仍要辅以单测与代码审查。
- **触发 React 悬停**：派发 `mouseover` 并带 `relatedTarget` 才能触发 `onMouseEnter`，只派发 `mouseenter` 无效（`__ui.hover` 已处理）。
- **切主题**：`--theme-js` 只改根节点属性时，组件内部的主题状态（如切换按钮高亮）不会跟着变；要连带控件状态就点主题按钮，或写存储后刷新。
- **溢出检测误报**：`--overflow` 的裁切项会包含刻意 `overflow: hidden` 的装饰层、轮播容器和隐藏标签，按组件语义区分真截断与有意裁切。
- **查残留进程**：Windows 上按命令行关键字过滤进程会匹配到查询命令自身，要排除当前进程号。
- **精确选择器**：点按钮用类名/属性选择器，不按泛用文字匹配以免误点其他区域。
- **安全 mock API**：注入假 `fetch` / `WebSocket` / 桥接前先判断协议与 URL，避免 `about:blank` 读 `localStorage` 报错或拦掉页面自身静态资源。

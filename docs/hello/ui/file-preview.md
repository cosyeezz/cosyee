---
paths:
  - web/src/ui/files/FilePreview.tsx
  - web/src/ui/files/FilePreview.css
  - web/src/ui/files/FilePreview.test.tsx
  - web/src/ui/files/FileContext.tsx
---

## 概要

- 入口：会话里的路径链接经 `FilesApi.open`（`FileContext.tsx`）→ `MainApp.tsx` 的 `preview` 状态 → 懒加载 `FilePreview`。非模态浮窗，内容来自 `/api/files/preview`；图片 / 视频 / PDF 走 `api.fileRawUrl`。
- 与灯箱 `ImageViewer.tsx` 是两套：缩略图、Markdown 图片走 `openImage` 进灯箱（z-index 130）；路径链接、目录列表里的图片走 `FilePreview` 的 `kind === 'image'` 分支。
- Mermaid 通过 `virtual` 和 SVG data URL 打开灯箱。适应窗口和拖动边界都要给文件名、缩放栏留出上下空间，否则窄屏长图的首尾节点会被遮住。
- 来路栈：`target` 是当前项，`history` 记录窗口内逐层进入（`go`：目录项、`..`）前的项。标题栏 X 与 Esc 调 `back()`：栈非空时退回上一层（按钮 aria-label 变为「返回上一层」），栈空才 `closeAnimated`。外部再次打开（`nonce` 变化）清空栈；点击窗口外直接关闭，不走栈。
- 同目录图片切换：当前是图片时按 `parentDir(data.path)` 再请求一次目录列表，过滤 `isImagePath`（`ImageThumbs.tsx`）得到序列，同一目录只取一次（`siblings.dir`）。工具条左侧 `.cz-fp__nav` 显示「‹ i / n ›」，面板聚焦时 ←/→ 切换；切换是平级移动，只替换 `target`、不进栈，所以 X 仍回到进入图片前的目录。目录列表被截断（`truncated`）时序列只含已列出的项。

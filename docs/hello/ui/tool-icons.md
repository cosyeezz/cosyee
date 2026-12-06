---
paths:
  - web/src/ui/flow/toolIcon.ts
  - web/src/ui/icons/Icon.tsx
  - web/src/ui/flow/toolIcon.test.ts
  - web/src/dev/tool-icons.tsx
  - web/src/ui/preview/ToolPage.tsx
---

## 概要

- 选图标：`toolIconName(name, isError)` 纯函数，会话流 `Steps.tsx:188` 调用、`ToolPage.tsx:183` 复用。优先级：`isError` → `tool-fail`；`isCosyeeTool`（`mcp__cosyee__` 前缀）→ `tool-agent`；其余 `mcp__` → `tool-mcp`；再查 `BY_NAME`，命中返回对应 `IconName`，否则兜底 `tool-generic`。查表用 `hasOwnProperty`，避免 `toString` 等原型名误命中。
- `Icon` 先查设计稿 `icons/icons.js`，再查 `Icon.tsx` 的 `SIMPLE`，都没有才画名字缩写占位。
- 新增图标：改 `Icon.tsx` 的 `IconName` 联合类型并加图形（`SIMPLE` 或 `icons/icons.js`）；在 `toolIcon.ts` 的 `BY_NAME` 加工具名映射；补 `toolIcon.test.ts` 用例与 `dev/tool-icons.tsx` 预览分组。只复用已有图标则仅动 `toolIcon.ts`。

## 关键变更

- `7b11bca` 把工具图标从各处各自兜底收拢为单一映射：19 个内置工具新增线条图标，`ToolPage.tsx` 删掉自带的 `toolIconName`，改为复用会话流这套，两端图标从此一致。

---
paths:
  - shared/src/tabs.ts
  - shared/src/protocol.ts
  - chrome-extension/
---

## 概要

`shared/src/tabs.ts` 经 `@cosyee/shared` 导出扩展和网页的 HTTP 契约、错误码及默认参数。扩展接口使用 `/api/tabs/ext/` 前缀，pair 以外需带 `TABS_EXT_TOKEN_HEADER`。配对码、profile 管理与吊销配对使用网页会话。AI 搜索对应的 `session.focus` 事件在 `protocol.ts` 的 `ServerMsg` 联合中。

`TabsSiteThresholds` 按天计，null 禁用自动归档。仅 check 明确允许的网址可以临时提交正文，离线队列和存储条目不含正文。弹窗本地统计打开中的标签数。

从根运行 `npm run build -w chrome-extension`。esbuild 打包后台、React 弹窗与配对页，复制 public 和 manifest 到 dist。后台已实现标签归档、离线补交和书签整理，界面通过 `src/lib/messages.ts` 的类型化消息调用后台；网页侧配对与共享设置在保险箱设置的「Chrome 扩展」区块（`web/src/ui/vault/memo/TabsExtensionSection.tsx`），AI 搜索的 `session.focus` 由 MainApp 切换会话。

## 踩坑

manifest 的公钥决定扩展 ID，构建不依赖本地 key.pem。私钥不能放进 public。

## 关键变更

暂无。

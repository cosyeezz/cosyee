# 工具箱入口与本机安装

- 入口：工具箱「Chrome 扩展」（id `chromeext`，图标 `puzzle`），面板 `web/src/ui/chromeext/ChromeExtPanel.tsx`，三步：① 安装到本机 ② 在 Chrome 中加载（复制 `chrome://extensions`、开发者模式、加载已解压）③ 配对（内嵌 `TabsExtensionSection`，`title={null}`，由外层步骤标题代替；分组样式在面板 CSS 里补，不引 VaultPanel.css）。保险箱设置里的同一区块照旧保留。
- 安装源：服务端包内 `cosyee-server/chrome-extension/`（`pack:server` 先 `npm run build -w chrome-extension`，`server/scripts/bundle.mjs` 只复制 `chrome-extension/dist`，私钥 `key.pem` 永远不进包）；源码运行用 `chrome-extension/dist`。查找在 `server/src/server.ts` 的 `findExtDist()`。server-dist 流水线的触发路径含 `chrome-extension/**`，改扩展会自动发服务端版本。
- 安装目录：`<COSYEE_HOME>/chrome-extension`（默认 `~/.cosyee/chrome-extension`）。`server/src/tabs/extInstall.ts`：
  - 版本按内容 hash（文件相对路径 + 内容的 sha256 前 12 位）判断，安装时写 `.cosyee-ext.json` `{hash, installedAt}`；manifest 版本号只用于显示。
  - 安装先完整复制到 `<dir>.tmp-*` 再换入；目录被资源管理器 / Chrome 占用、rename 失败时退回原地覆盖并删掉多余文件。
  - 打开文件夹：win32 `explorer.exe`（成功时退出码也可能是 1，不看退出码）、darwin `open`、其他 `xdg-open`，fire-and-forget。
- 接口（网页会话鉴权，不要求保险箱启用，分发在 `server/src/http.ts` 的 `/api/tabs/` 分支之前）：`GET /api/tabs/extension` 返回 `TabsExtStatus`（含 `local`）；`POST /api/tabs/extension/install`、`POST /api/tabs/extension/open` 只限 `fromLocal`，远程 403；open 在未安装时先安装。
- 更新：随包 hash 与已装 hash 不同即「有更新」；点更新后要在 `chrome://extensions` 点扩展卡片上的刷新按钮（Chrome 不会自动重载已解压扩展）。
- 不做 zip 下载：扩展只接受本机请求，只有 Cosyee 所在电脑能用，装到 ~/.cosyee 即可。
- 预览：`?dev=chromeext-panel&scene=fresh|stale|ok|remote|missing|novault&theme=dark|light`。测试：`server/src/tabs/extInstall.test.ts`。

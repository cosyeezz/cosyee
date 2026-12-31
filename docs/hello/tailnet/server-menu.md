---
paths:
  - web/src/ui/servers/
  - web/src/core/direct.ts
  - web/src/ui/evolve/DirectExperiences.tsx
  - web/src/ui/evolve/NetworkTab.tsx
  - web/src/dev/server-menu.tsx
  - web/src/ui/icons/ServerActionIcon.tsx
  - client/src-tauri/src/titlebar.js
  - client/src-tauri/src/localremote.rs
  - docs/local-remote-ownership.md
  - client/ui/index.html
---

## 概要

- **归属规则**（docs/local-remote-ownership.md「已定方案」）：选中的机器（当前页面所在服务器）用工具箱操作；其他机器在服务器下拉里用行尾图标操作。
- **入口**：
  - 桌面端由标题栏 `#c` 派发可取消事件 `cosyee:servers-menu`（detail 为按钮矩形）。页面 `preventDefault` 后由 React 渲染下拉，并用 `cosyee:servers-menu-state` 回报开关状态。
  - 旧版远程页面不认这个事件，标题栏退回自己原来的菜单。远程页面的 React 是远端服务器下发的构建，可能比本机客户端旧。
  - 网页端没有标题栏时，工作台顶栏左侧显示当前机器名按钮作为入口。
  - 挂载在 `MainApp.tsx`：`toggleServers` / `serverAnchor`，懒加载 `ui/servers/ServerMenu.tsx`。和工具箱等弹层互斥，不关停靠的内置浏览器。
- **数据**（`serverMenuUtil.ts` 的 `buildRows` + `visibleRows`）：
  - 设备：同源 `tailnetDevices` + `tailnetCred`；已保存服务器：`window.__cosyeeServers`（Rust 注入，来自客户端服务器列表）；协同节点：`collabPeers`。
  - 链路：经 `reqRemote` 调 `GET /api/evolve/network`，`direct` 显示「直连」，`derp` / `peer-relay` 显示「中继」，`idle` 显示「空闲」。
  - 本机判定：`__cosyeePeers` 里 `me` 的 IP；网页无桥时用 `device.self`。
  - 只列加进服务器列表的机器（`Machine.saved`）和当前选中的机器；网页端没有 `__cosyeeServers`，列装了 Cosyee 的机器。服务器列表删掉本机后，下拉也不显示本机行。
  - 缓存：算好的行按页面 origin 存 `localStorage`（`cz-server-menu:v1:<origin>`，去掉 `device` 字段），打开时同步读出先画，后台刷新后覆盖并回写；`/api/tailnet/devices` 单次约 1 秒，靠它做到秒开。首次没缓存时画占位行（`smd-skel`），不留空白。只有带 `anchor` 的真实弹层读写缓存，预览页不读。
  - 分组：在线在前；离线收在「离线 N 台」下；匹配不到设备的已保存服务器放「手动添加」。
- **行尾「远程连接」图标 + 「⋯」**：
  - 远程连接图标（`ServerActionIcon` 的 `remote`）在「⋯」前面，只在非本机、在线、有 `nodeId` 的行显示（含当前选中行），需要 `onRemoteSetup` 回调（`MainApp` 传 `openTailnetRemote`）。
  - 点击先 `remoteCheck`：`ready` 就 `remoteConnect`，结果用下拉内 toast 提示；不 ready 或 connect 返回 `guide: 'accessibility'` 时关下拉，经 `onRemoteSetup` 打开 Tailscale 面板，`TailnetPanel` 的 `remoteRequest` 展开那台机器的远程连接卡片（带 guide 时直接显示授权引导，不再 check）。
  - 「优化直连」在地址下方，仅真实加载后的在线中继对端显示。`DirectAction` 按单个 peer 查 `/api/tailnet/direct`，可开始、按任务 id 取消、查看步骤与重试。展开且任务活跃时每 1.5 秒查一次，后台标签暂停，收起不取消。成功更新行首链路和延迟，仅 `saved` 提示保存。`core/direct.ts` 只允许本机回环或桌面本机桥 `reqRemote`，远程浏览器不回退页面服务器，桥不支持时提示切回本机。
  - 自我优化 → 网络 → Tailscale → 我的直连经验：`DirectExperiences` 使用本机 `/api/tailnet/direct/experience`，区分自动复验与仅供参考，支持启停、确认删除和清空。`?dev=server-menu&scene=local` 展开 office-pc 及 `scene=experience` 用独立内存数据，不请求真实直连接口。
  - 「⋯」展开 IP / 域名 / 地址三行复制。安卓、发文件、改名、密钥过期、删除设备不在下拉里：安卓和文件传输从工具箱进（工具箱管选中机器，文件传输可选发送方），设备管理在 Tailscale 面板。
- **行内会话指标徽标**（`web/src/ui/remote/SessionStatsBadge.tsx`）：
  - 下拉打开期间每 2 秒调 `remoteOutgoing()`（`GET /api/remote/outgoing`，只有本机能用），按 `nodeId` 或 IP 匹配到行；有当前会话的行在行尾「远程连接」图标前显示质量点 +「60 fps · 2.4 ms」。
  - 对方没装 Cosyee / 403 / 非 Windows 时显示「远程中」灰点，悬停给出 `reason` 文案。
  - 格式化在 `web/src/ui/remote/sessionStats.ts`（与标题栏 `titlebar.js` 的 `rsRows` 各一份，规则一致）：帧率与「延迟 · UDP」放前两格放大，跳帧带「网络跟不上」这类原因占整行，分辨率排在编码之后。样式在 `SessionStats.css`（`.rss-meter` / `.rss-pop`，z-index 1300）。
  - 预览：`?dev=server-menu&scene=stats|stats-poor|stats-none`。
- **切换与管理**：
  - 可切换 = 在线且有 `url`（当前行点了不动）。`kind: 'device'`（已保存但 7879 探不到 Cosyee）的行也能点，保留 `.is-dev` 置灰，悬停提示「Cosyee 服务未响应，可能无法打开」。
  - 点行先探活（`go`）：`fetch(url, { mode: 'no-cors', signal: AbortSignal.timeout(3000) })`，拿到 opaque 响应算通，网络错误/超时算不通；探活函数可经 `reach` prop 替换（测试、预览用）。
  - 探活中该行 `.is-busy`（名字呼吸 + 行尾「检查中…」），这期间所有行的点击都忽略。通了关下拉再跳；不通下拉不关，toast 显示「连不上 <名字>」+「仍然打开」（停留 8 秒，点了照常跳）。探活期间下拉被关掉就不跳。
  - 跳转调 `window.__cosyeeGoServer(url)`（带 cz-carry），没有时用 `location.href`。「管理服务器…」调 `__cosyeeOpenServerList`。
  - 标题栏旧版回退菜单（`client/src-tauri/src/titlebar.js`）没有探活，改它要发客户端。
- **图标**：「⋯」用 `ServerActionIcon.tsx` 的 dots-three（Phosphor Regular，MIT）。
- **标题栏**：已去掉「文件传输」「跨机协同」按钮。有标题栏时，工具箱隐藏这两项的「显示在顶栏」开关。
- **标题栏语音用量 `#s`**：显隐跟随 `placement.speech`，红点跟随 `toolbox-state` 的 `speechDot`。点按派发可取消的 `cosyee:speech`，页面收到就切换面板；旧页面不认时退回 `cosyee:speech-usage`，只打开面板。
- **样式**：悬停整行变色（含行尾「⋯」）；当前服务器用极淡强调底 + 沿边框绕行的光带（`.smd-beam`）和加粗名字区分；7879 不通的行名字置灰（`.is-dev`）。窄屏（视口 ≤ 520px）弹层改为 `is-sheet`，左右贴顶栏边距铺开；窄屏顶栏的服务器名按钮去掉行首图标让位给名字。
- **预览**：`?dev=server-menu`（正式组件 + mock，12 个场景含首次加载占位、`scene=unreachable` 不可达行与「仍然打开」，`?scene=`），排版用 `dev/server-menu.css`，不再引旧稿 `server-menu-draft.css`（旧稿的行样式会盖掉正式样式）。

## 踩坑

- **7879 不通的已保存机器点了没反应**（2026-12-12 修）：`serverMenuUtil.ts` 把探不到 Cosyee 的机器判为 `kind: 'device'`，旧代码把它算成不可切换，按钮只有 `aria-disabled`、看着能点却静默无效。现在改为可点 + 先探活。

- **本机条目会被自动补回**：`client/ui/index.html` 的 `probeLocalOnce` 每次启动调 `ensureLocalEntry`。删除本机时写 `cosyee.local.hidden=1`，自动探测（`ensureLocalEntry(true)`）跳过；手动添加 127.0.0.1 或本机管理里启动服务时清掉标记。

## 关键变更

- 下拉改成纯切换器（2026-12-08 用户决定）：机器功能统一回到工具箱，避免同一功能在下拉和工具箱两处入口、作用机器不一致。
- 2026-12-09 用户要求在行尾「⋯」前加快捷远程连接图标（本机不显示）；补凭据等仍在 Tailscale 面板完成。
- 2026-12-12 已保存在线机器一律可点；切换前 3 秒探活，不通时提示并给「仍然打开」，不再静默无效。
- 2026-12-09 行内加 RDP 会话指标徽标（只在本机作为主控端、连的是 Windows 被控端时出现），详情放悬停弹层，不占常驻空间。

---
paths:
  - web/src/ui/twofa/
  - web/src/core/twofa/store.ts
  - web/src/dev/vault-hub-live-otp.ts
  - web/src/dev/vault-hub.tsx
  - web/src/ui/vault/hub/
  - web/src/ui/vault/memo/
  - web/src/dev/vault-hub-live.tsx
  - web/src/dev/vault-hub-live-memo.ts
  - web/src/ui/vault/memo/MemoPins.tsx
  - web/src/core/vault/
  - web/src/ui/flow/VaultCard.tsx
  - web/src/core/vaultCards.ts
  - web/src/dev/vault-memo.tsx
  - web/src/dev/vault-cards.tsx
  - web/src/dev/vaultMemoMock.ts
  - server/src/vault/ai.ts
  - server/src/vault/aiRoutes.ts
  - server/src/vault/mcp.ts
  - server/src/vault/cards.ts
  - web/src/ui/context/ModelRoutePicker.tsx
---

# 隐私备忘录（面板、整理、会话卡片）

## 概要
- VaultHub 的账号、备忘、动态码、内置浏览器和邮件共享暖石墨深浅外观。面板按整像素判断宽度，760 像素起显示双栏，600 到 759 像素用列表抽屉，更窄时在列表和详情之间切换。抽屉打开时背景详情不可操作。登录记录的来源返回优先于回到列表。
- 账号列表和详情按站点显示本地图标，备忘用文件图标，动态码按签发方显示图标。复制、展开和定位各有独立操作，账号与动态码仍走原数据源。
- 账号分组列表可在未筛选时按同一置顶状态拖动，手动顺序保存在本机，常用和最近修改可切回。自动进入编辑时提示缺失项，网址优先条目再继承分组。
- 账号卡片第二行显示登录态和账号，账号按钮复制，点击非操作区展开访问页面、浏览器身份及自定义字段复制按钮，不展示秘密值。
- 账号条目中密码和动态码密钥独立切换当前输入值的可见性，结束编辑恢复隐藏。已保存但未回填的内容仍显示占位提示。

- **动态码** 由 `TwoFactorTab` 接入 VaultHub 的 otp 标签。点行复制，行尾箭头打开详情。按 seq 等数据加载后定位 itemId，切到所在分组并同步面包屑。保留嵌套拖放、多标签交集与串行乐观更新。标签实例向 `useTwoFaStore` 注入 gate.withUnlock，锁屏或 generation 变化时卸载，旧请求结果失效，已确认的删除可在解锁后按 id 和版本重试。后台读码不走标签解锁。

备忘录就是保险箱条目（`login` / `note` 类型，备忘正文在 `f.note`），不另建表。两种录入：会话里 AI 调延迟加载 MCP 工具；手动录入可交给一次性「整理模型」，不进会话记录。🔒 字段模型不读不写，只由程序展示和写入。

- **账号与备忘** 由 `MemoTab` 接入 VaultHub。旧预览页 vault-memo、twofa、login-panel、mail 直接挂载 VaultHub，通过 useVaultPreview 复用 vault-hub-live 的解锁拦截和其他标签的模拟数据。`useMemoTab` 按 seq 等列表加载后定位 itemId，账号取 login 排除 otp，备忘取 note。左栏 MemoList 本地搜索防抖 220ms，AI 搜索回车提交。右栏 MemoDetail 按条目 id 重建，编辑用打开时的 expectedRev，新建与设置由外壳按钮切换。锁定时停止订阅并清空内容，主密码变更后刷新 gate。
- **同站多账号浏览器身份隔离**：内置 `login` 类型包含非敏感参数 `login.profile`。`MemoEditForm` 对 `login.profile` 渲染 `BrowserProfilePicker`（复用 kit `Select` + `Button` + `TextField`，支持选择已有身份或就地新建），并在检测到同一规范化域名已有其他账号占用所选身份时给出冲突提示与「一键新建专属身份」按钮。登录态只在账号条目下显示，按有效身份、网址主机和账号匹配，排除其他分组已绑定记录。无账号的记录要求同站同身份无歧义。无法确认时显示未确认；不自动新增后台检查。
- **新建与整理**（`MemoComposer.tsx` → `MemoEditForm.tsx` draft）：原文先在服务端按关键词把密码换成 `⟦秘密N⟧`（对照表按 draftId 存内存 10 分钟），模型只见占位符；预览里槽位显示「已在本地识别」，确认后 `commitDraft` 由服务端还原明文写入 `secrets` / 敏感自定义字段。拍照整理的前后端准入共用 `supportsVaultImageRoute`，只允许 Pi（不按通用图片能力放行），原图另存加密附件（`u.photo`，≤8 MiB）。
- **模型配置**（`VaultSettingsView.tsx`）：整理、搜索各一组 enabled + route，照邮件；文字整理和搜索的 route 为 null 时自动选 Haiku。拍照独立使用 `organize.imageRoute`，为 null 时优先选默认 Pi 账号及其默认模型，再按可用账号顺序选择。Pi 模型列表没有图片能力字段，只能保证走 Pi 路线。共享选择器 `ModelRoutePicker` / `useRouteModelSources`（MailSettings 也用它）。
- **主密码解锁**：令牌只存页面内存（`web/src/core/vault/unlockToken.ts`）。`api.ts` 对 /api 下的 2fa、vault、mail、browser/keep-login 路径（含根路径与查询串）自动带 `x-cosyee-vault-unlock`。锁定时保险箱、邮件和登录态查看接口返回 403 vault_locked。邮件附件通过 `api.mailAttachment` 携带同一请求头读取 Blob。收到锁定错误后清除对应令牌并通知锁屏，卡片仍用 UnlockDialog。
- **隐私五标签外壳** 工具箱 `folder-lock` 图标打开「隐私」（内部 ID 仍为 `vault`）。`hub/tabs.tsx` 的 `renderVaultTab` 将账号（account）和备忘（note）交给 MemoTab，动态码（otp）、登录态（sessions）、邮件（mail）分别交给 TwoFactorTab、LoginTab、MailTab。`VaultHub` 按 HubTarget.seq 跳转，login 对应 account。仅挂载当前标签，用 ctx.panes 组合列表和详情：面板宽度 600–759px 时列表改用左侧抽屉；手机紧凑档（`<600px`）满屏去圆角并按 `--cosyee-inset-top` / `--cosyee-inset-bottom`（及 `env(safe-area-inset-*)`）避让系统状态栏与手势条，采用「一级列表页（两行顶栏，第二行整宽均分 5 个分类胶囊）→ 二级详情/新建/编辑/设置页（单行带返回顶栏）」两级导航，携带具体条目 ID 深链时直达详情页，邮件紧凑档隐藏 168px 侧栏并将邮箱与分类收进列表顶部的横向滚动芯片条。`useVaultGate.unlock` 提交主密码和自动锁定时长，`lockNow` 主动上锁。遇 unavailable、到期或 WS 锁定即卸载内容，generation 作废旧结果，withUnlock 共用一次等待。MainApp 通过 openHub 递增 seq 定位，桌面端默认打开或聚焦独立窗口，无桥环境 toggleHub 切换标签或收起当前标签。会话卡片先判断 otp，再判断无 login 的 note，其余进入账号。
- **独立窗口**：桌面端（`hasBridge`）默认一律以独立窗口打开 `panel=vault`（不再提供停靠回主窗口；点击入口直接打开或聚焦，桌面桥异常时降级为内嵌），无桥环境保持主窗口内嵌 toggle；旧 `panel=mail` 转到 `tab=mail` 并保留 message/digest。主窗口先申请 handoff，等子窗口 hello 后仅传一次性码和定位参数。子窗口 `useVaultGate` 兑换后刷新状态，失败走锁屏；解锁令牌不进 URL、广播或持久存储。`VaultHubWindowApp` 一并挂载 `VaultHost`，以便在独立窗口「隐私 › 设置」中直接弹出 `VaultDialog`。
- **会话卡片**（`server/src/vault/cards.ts` 落盘 `vault-cards/<sessionId>.json`，WS `{t:'vault_cards'}` 推完整快照）：`item` 卡（saved/found/updated）点开面板定位；`secret` 卡由 `vault_request_secret` 生成，用户在卡里填值 → `POST /api/vault/secret-requests/:cardId/reply?sessionId=`（需界面会话 + 解锁），工具只收到 ok/cancelled。agy 引擎即时返回 pending，结果下一轮注入。前端 `web/src/core/vaultCards.ts` 存快照，按回合归组复用 `groupBrowserCards`。

- **置顶与排序**（`memoSort.ts`）：账号、备忘共用 `vault-memo.sort`，默认常用（次数、上次使用、修改时间依次降序），可切最近修改。书签置顶写 `u.pinnedAt`，取消写 null，按置顶时间倒序排在前面。AI 搜索保留其余结果的相关度。打开面板、切标签或排序、查询结果条件变化、置顶变化时重排，普通刷新保留行位置，新条目插到置顶区后。
- **复制计数**：列表与详情的字段、密码、正文、片段、Markdown 复制成功才计数，验证码页除外。按条目防抖 1.5 秒，满 50、关闭或卸载立即发送。POST `/api/vault/items/:id/use` 接受整数 delta 1–50，默认 1，拒绝 agent，无需解锁。服务端按设备累加 `c.uses`，同步 `u.lastUsedAt`，纯使用变化不改 rev、修改时间或历史。置顶会写修改记录。
- **正文与复制**：详情和编辑预览共用会话 Markdown 解析。代理地址完整换行，复制按钮保留原文，不调用外部协议。行内代码、HTTP(S) 链接仍可复制。 备忘录通过 remarkSoftBreaks 保留单回车换行。
- **修改记录**：更多菜单切换标题下方的字段历史，读取错误可重试。固定片段逐行排列，正文下方放不下时移到正文上方，过长时列表独立滚动。
- **固定项动态验证码**：编辑时选「动态验证码」，默认仅在固定项使用。配置经 `PATCH /api/vault/items/:id/pin-otp` 写入，旧服务拒绝该路径，不向通用接口重试。详情和列表快捷复制均取当前码。开启同步后，`TwoFactorList` 展示同一配置，按名称或来源备忘搜索。关闭同步保留固定项，不影响备忘本身的跨设备同步。转换不会修改正文。
- **固定片段**（`MemoPins.tsx`、`server/src/vault/pinOtp.ts`）：每条存入 `u['pins.<id>']`，普通文本值为 `{ label, text, at }`，可同时编辑名称和内容，新固定项名称默认为空；空名称显示内容，仅列表按宽度省略，复制保留全文，按 at 升序展示，删除写 null 墓碑。可选动态码固定项：PATCH `u['pins.<id>']` 传 `{ label, text: '', at, otp: { sync, input? } }`，返回 `ui` 同键 `{ label, text: '', at, otp: { sync, period } }`，密钥经字段级密封存于保留自定义字段 `x['__pin_otp.<id>']`（不暴露在通用视图/编辑/历史/reveal），取消固定或切回文本时原子清理；通过受解锁保护的 `GET /api/vault/items/:id/pins/:pinId/code` 算码、`GET /api/vault/pin-otps` 列出 `sync: true` 同步项。MCP 不暴露片段。
- **账号分组多条目 Hook**（`web/src/ui/vault/memo/useAccountGroup.ts`、`memoClient.ts`）：提供 `AccountRow`（含可选 `hasPassword`/`hasOtp`）与 `useAccountGroup(item, options?)`，旧单账号条目自动映射为默认主行（`primary`）且绝不回显密码/OTP 明文；`save(rows, url)` 经独立路径 `PATCH /api/vault/items/:id/account-group` 持久化（防旧服务明文落盘），留空密文保留原值、首次迁移由服务端原地继承 `login.password`、不动旧 `pins.*` 原文并同步 `login.url`/`login.username`/`login.profile`；`copyOtp(row)` 调 `GET /api/vault/items/:id/accounts/:rowId/code` 复制当前动态码，`copyPassword(row)` 经 `POST /api/vault/items/:id/accounts/:rowId/reveal` 解封真实密码并 30 秒自动清空剪贴板（绝不复制占位符）。

## 踩坑

- 编辑页正文编辑器空白 → `.cz-vault-form__md` 只有 min-height，导致 `.cz-mde` 的 height:100% 退化，stage 高度为 0 → 给容器确定高度（修复提交：7add0306）。

## 调试

- 静态预览 `?dev=vault-hub`，真实组件预览 `?dev=vault-hub-live&tab=account&itemId=login-2` 或 `&tab=note`，加 `&scene=locked` 测锁屏，解锁密码 1234。条目 mock 见 `web/src/dev/vault-hub-live-memo.ts` 和 `vaultMemoMock.ts`。卡片预览用 `?dev=vault-cards&locked=1`。

## 已知局限

- 删除条目会立即清理照片，从回收站恢复的条目没有原图。
- 本地脱敏会漏掉不带关键词的密码，靠预览里手动「添加秘密字段」补救。
- 复制后清剪贴板只做浏览器端尽力而为。

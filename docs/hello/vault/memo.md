---
paths:
  - web/src/ui/vault/memo/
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

# 保险箱备忘录（面板、整理、会话卡片）

## 概要

备忘录就是保险箱条目（`login` / `note` 类型，备忘正文在 `f.note`），不另建表。两种录入：会话里 AI 调延迟加载 MCP 工具；手动录入可交给一次性「整理模型」，不进会话记录。🔒 字段模型不读不写，只由程序展示和写入。

- **面板**（`web/src/ui/vault/memo/VaultPanel.tsx`，工具箱 id `vault`，MainApp 懒加载）：三个标签「验证码 / 账号 / 备忘」，验证码标签嵌入 `TwoFactorPanel embedded`；账号与备忘均为单列，点行展开详情。本地搜索防抖 220ms（服务端拼音全拼/首字母匹配），AI 搜索回车提交。`focusItemId` 变化时切到对应标签并选中（会话卡片点开用）。
- **新建与整理**（`MemoComposer.tsx` → `MemoEditForm.tsx` draft）：原文先在服务端按关键词把密码换成 `⟦秘密N⟧`（对照表按 draftId 存内存 10 分钟），模型只见占位符；预览里槽位显示「已在本地识别」，确认后 `commitDraft` 由服务端还原明文写入 `secrets` / 敏感自定义字段。拍照整理固定走 Pi，原图另存加密附件（`u.photo`，≤8 MiB）。
- **模型配置**（`VaultSettingsView.tsx`）：整理、搜索各一组 enabled + route，照邮件；文字整理和搜索的 route 为 null 时自动选 Haiku。拍照独立使用 `organize.imageRoute`，为 null 时优先选默认 Pi 账号及其默认模型，再按可用账号顺序选择。Pi 模型列表没有图片能力字段，只能保证走 Pi 路线。共享选择器 `ModelRoutePicker` / `useRouteModelSources`（MailSettings 也用它）。
- **主密码解锁**：令牌只存页面内存（`web/src/core/vault/unlockToken.ts`），`api.ts` 对 `/api/2fa/`、`/api/vault/`、`/api/mail/accounts/` 自动带 `x-cosyee-vault-unlock`；遇 403 `code:'vault_locked'`（`isVaultLockedError`）弹 `UnlockDialog` 后重试。2FA 面板同样生效；AI 走的 `/api/2fa/agent` 不受影响。
- **会话卡片**（`server/src/vault/cards.ts` 落盘 `vault-cards/<sessionId>.json`，WS `{t:'vault_cards'}` 推完整快照）：`item` 卡（saved/found/updated）点开面板定位；`secret` 卡由 `vault_request_secret` 生成，用户在卡里填值 → `POST /api/vault/secret-requests/:cardId/reply?sessionId=`（需界面会话 + 解锁），工具只收到 ok/cancelled。agy 引擎即时返回 pending，结果下一轮注入。前端 `web/src/core/vaultCards.ts` 存快照，按回合归组复用 `groupBrowserCards`。

- **置顶与排序**（`memoSort.ts`）：账号、备忘共用 `vault-memo.sort`，默认常用（次数、上次使用、修改时间依次降序），可切最近修改。书签置顶写 `u.pinnedAt`，取消写 null，按置顶时间倒序排在前面。AI 搜索保留其余结果的相关度。打开面板、切标签或排序、查询结果条件变化、置顶变化时重排，普通刷新保留行位置，新条目插到置顶区后。
- **复制计数**：列表与详情的字段、密码、正文、片段、Markdown 复制成功才计数，验证码页除外。按条目防抖 1.5 秒，满 50、关闭或卸载立即发送。POST `/api/vault/items/:id/use` 接受整数 delta 1–50，默认 1，拒绝 agent，无需解锁。服务端按设备累加 `c.uses`，同步 `u.lastUsedAt`，纯使用变化不改 rev、修改时间或历史。置顶会写修改记录。
- **正文复制**：Markdown `variant="vault"` 将裸代理链接（vless、vmess、ss、ssr、trojan、hysteria2、hy2、tuic）显示为缩略代码片，点击复制完整值。悬停行内代码、HTTP(S) 链接可复制代码或地址。
- **固定片段**（`MemoPins.tsx`）：每条存入 `u['pins.<id>']`，值为 `{ label, text, at }`，按 at 升序展示，删除写 null 墓碑。片段属于界面数据，复用 u 的逐键合并即可，无需扩展顶层协议，也不混入业务参数 params 或自定义字段 x。MCP 不暴露片段。

## 踩坑

- 编辑页正文编辑器空白 → `.cz-vault-form__md` 只有 min-height，导致 `.cz-mde` 的 height:100% 退化，stage 高度为 0 → 给容器确定高度（修复提交：7add0306）。

## 调试

- `?dev=vault-memo&scene=ready|empty|organize|settings|locked&tab=otp|login|note&theme=&narrow=1`，`?dev=vault-cards&locked=1`；mock 见 `web/src/dev/vaultMemoMock.ts`，解锁密码 1234。

## 已知局限

- 删除条目会立即清理照片，从回收站恢复的条目没有原图。
- 本地脱敏会漏掉不带关键词的密码，靠预览里手动「添加秘密字段」补救。
- 复制后清剪贴板只做浏览器端尽力而为。

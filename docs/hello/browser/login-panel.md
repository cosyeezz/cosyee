---
paths:
  - web/src/ui/login/
  - web/src/dev/login-panel.tsx
  - design/boards/login-panel.json
  - web/src/ui/vault/hub/VaultHub.tsx
  - web/src/dev/vault-hub-live.tsx
  - web/src/ui/browser/KeepLoginNotice.tsx
---

## 概要

内置浏览器的 sessions 由 LoginTab 与 VaultHub 组合。useLoginData 先按账号、网站和身份搜索，再按状态计数与筛选。暂停和冷却为独立条件。筛掉当前账号时详情只取结果内账号。列表与筛选只读服务端结果，不访问网站。

按网站和按浏览器身份共用一份记录。LoginList 按站点分组列账号，LoginDetail 只显示当前账号。ProfileDetail 按身份列出网站、账号、状态、保持时间、自动刷新和操作。空身份可以添加网站。身份分组只在本机保存身份 ID 和分类，网站分组沿用登录分组接口。调整分组不改绑定。

AccountGroup 用 vaultItemId、rowId 定位记录，提醒和账号入口沿用 cosyee:login。useLoginNavigation 用记录 ID 双向定位并显露目标。逐级返回会恢复筛选、折叠、选中项和双栏滚动位置，记录始终从最新列表读取。手动另选记录或直接切换视角会结束这条返回路径。

ManualLogin 先复核网站、身份和版本，再打开内置浏览器。用户自行登录后可复检。自动刷新开关只改此记录的 paused，复用已有调度和冷却。面板新建的账号默认关，已有开关不变。loginTimeline 合并连续已登录的核验，保持时长只从首次确认算到最近确认，单次核验不推算时长。操作流水展示现有核验记录，默认折叠。登录规则在 RuleDialog 中核验和回滚。

## 踩坑

锁定时邮箱状态与提醒立即清空，旧请求和迟到提醒不能重新显示。账号卡和登录态详情在打开网站前复核当前行，避免锁定或换绑后继续打开。规则分叉只展示可选分支头，检查失败不作为规则预期。隔离预览 vault-hub-live 用内存数据模拟迁移报告、恢复预检和离线回退。

未绑定用空值表示，不回填默认身份。更改共享绑定只影响该账号。本机映射可能影响同一逻辑身份的多条记录，选择时提示条数。同站同身份冲突不覆盖原记录。切换账号时按 ID 和 revision 重置操作状态。

调试页面 `?dev=vault-hub-live&mode=window&tab=sessions&scene=focus` 含五条 ChatGPT 记录、工作 A 的三个网站和空身份备用 E。使用内存数据，不打开真实站点。还可用 `?dev=login-panel&detail=g0` 查看独立场景。

---
paths:
  - web/src/ui/login/
  - web/src/dev/login-panel.tsx
  - design/boards/login-panel.json
  - web/src/ui/vault/hub/ProfileList.tsx
  - web/src/ui/browser/KeepLoginNotice.tsx
---

## 概要

内置浏览器的 sessions 由 LoginTab 与 VaultHub 组合。useLoginData 先按账号、网站和身份搜索，再按状态计数与筛选。暂停和冷却为独立条件。筛掉当前账号时详情只取结果内账号。列表与筛选只读服务端结果，不访问网站。

AccountGroup 用 vaultItemId、rowId 定位记录。ProfileList 通过 openLogin 传递行 ID，提醒和账号入口沿用 cosyee:login。LoginDetail 将登录、身份映射、核验和时间记录分区。去登录只打开服务端核准的网站和本机身份。RuleButton 在状态旁常驻，显示版本、验证结果和回滚入口。

## 踩坑

锁定时邮箱状态与提醒立即清空，旧请求和迟到提醒不能重新显示。账号卡和登录态详情在打开网站前复核当前行，避免锁定或换绑后继续打开。规则分叉只展示可选分支头，检查失败不作为规则预期。隔离预览 vault-hub-live 用内存数据模拟迁移报告、恢复预检和离线回退。

未绑定用空值表示，不回填默认身份。新增账号只需网站与账号。更换共享绑定与选择本机映射是两个操作。切换账号时按 ID 和 revision 重置操作状态。调试页面 ?dev=login-panel&detail=g0 使用内存样例，另有 chat、b1、linux、new。

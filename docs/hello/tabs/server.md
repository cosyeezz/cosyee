---
paths:
  - server/src/tabs/
  - server/src/http.ts
  - server/src/server.ts
  - server/src/vault/types.ts
---

## 概要

网页会话通过 /api/tabs/ 生成配对码、管理资料和吊销令牌。http.ts 在 agent 鉴权前单独处理 /api/tabs/ext/（含 OPTIONS），校验本机、Host、扩展 Origin。pair 必须带扩展 Origin；其余路径必须用 x-cosyee-ext-token，带 Origin 时须是扩展来源且扩展 ID 与令牌绑定值一致。Chrome 扩展后台发 GET 不带 Origin（实测），此时只凭令牌放行；网页跨域带自定义头必经预检，预检带非扩展 Origin 会被拒。archive 的时间字段接受小数（Chrome 的 lastAccessed 带小数毫秒），入库前取整。其他路径带此头直接拒绝。Pairings 仅在内存保留最近一次配对码，10 分钟内有效，错误 5 次失效。令牌哈希、扩展 ID、资料 ID 和最近访问时间原子写入 dataHome 下的 tabs/pairings.json。

TabsService 使用 VaultService 的 tabprofile 和 tab 条目。配对时有邮箱就按邮箱匹配，忽略大小写，原名为空才补名。未提供邮箱时，仅复用名称完全相同且本机没有有效配对的资料。未命中则新建。复用时追加配对，保留已有令牌、归档和共享设置。资料 A 的 shareTo 包含 B 时，B 可见 A 的归档，不能撤销 A 的整批归档。恢复会软删除原归档并更新所属资料的学习记录。默认只查自己，普通搜索只匹配标题、网址、标签、摘要。AI 搜索最多取 300 条可见归档，server.ts 在新会话创建成功后广播 session.focus，cwd 与建会话时的 createCwd 共用同一个默认协作工作空间路径。

checkSites 用 tldts 比较注册域，排除内网、IP、排除名单和 login.url，读库或解析名单出错时整批拒绝。归档重新检查正文权限，仅把获准的前 4000 字临时交给 TabsAi。摘要与书签分类复用保险箱 AI 整理路由，按批请求，分类结果按请求 ID 和 12 个分类上限过滤。

## 踩坑

保险箱未启用会返回 409 VAULT_DISABLED。主密码锁定期间内部读写仍可用，tabs.test.ts 覆盖真实 HTTP 和临时保险箱。参数键要带类型前缀，如 tab.url。归档 ID 按资料和规范化网址计算，重归档前先恢复同 ID 的软删除条目。读取 settings 时检查 30 天未恢复的归档，记录学习时间，避免重复收紧。

## 关键变更

暂无。

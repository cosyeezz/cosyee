---
paths:
  - server/src/egress/
  - shared/src/engine/topology.ts
  - web/src/ui/evolve/topology/
---

# 网络出口与拓扑

把账号或浏览器身份绑定到一个 Namespace，它的流量就只走这个 Namespace 选定的节点。只在虚拟机执行环境里生效；没启用时页面处于只读模式（`view.readOnly`），接口仅放开纯解除绑定（`changes` 全为 `{ op: 'bind', member, namespaceId: null }` 的预览与应用），其余写操作、绑定到 Namespace、`test` 与 `vm` 均返回 403。已删除账号或浏览器的残留绑定会在视图中标记 `missing` 与 `unbindOnly`，仅允许解除绑定、禁止绑入 Namespace；任何解除绑定预览都会在 `impact.warnings` 给出提示并强制触发用户确认：只读模式写“走本机网络”，虚拟机模式写“将无法联网，切回本机模式后走本机网络”。

## 出口规则

- 没绑定的成员直连。绑定后没有节点、网关故障或配置读不出来时一律断网，不回落直连。
- 每个 Namespace 是独立的 Linux netns，只有 lo 和 TUN，由专属的 mihomo v1.19.35 接管（gVisor 栈，MTU 1500，不让它自动改路由）。网关退出即断网。
- 共用一份登录态的成员必须绑同一出口，改一个会连带其余的。

## 变更流程

配置存在数据目录的 `network-topology.json`，带版本号和写锁，每次写入版本加一。

1. **预览**：返回受影响的会话和浏览器，标明要停止（`stop`）还是重连（`reconnect`），并给一次性令牌。令牌 120 秒有效，最多同时保留 8 个。订阅只在预览时下载，应用时用预览的结果。
2. **应用**：先准备好新配置文件，再逐个独占要停止的账号（`AccountGate.exclusive`），然后停浏览器、切网络、迁移 Kiro 凭据，最后原子替换配置。
3. **冲突**：返回 409 和最新视图。只有影响范围变了才附新的影响和令牌，可直接重新确认；版本过期或令牌失效要重新预览。

换绑或解绑要等占用该账号的会话真正退出后才生效，等待期间新会话排队。排空、切网或迁移中任何一步失败，配置文件不替换，原绑定不变。

## 节点与订阅

- 支持 Clash YAML、socks5 链接和 base64 订阅。下载不跟随跳转，15 秒超时，正文最多 4 MiB，最多 4096 个节点。
- 刷新订阅时，消失的节点会从使用它的 Namespace 上摘掉，这些 Namespace 随即断网，预览会给提示。
- 测速用独立的临时 netns，不影响正在用的网关。
- 旧代理配置只读导入，不改也不删原文件。这里不能构造旧的 `SubscriptionSecrets`，它会迁移并删除原文件。
- 发给页面的数据不含节点密钥和订阅地址。名称里出现凭据片段时只把片段换成 `***`；太短的片段不处理，免得误伤普通名称。

## Kiro

- 每个 Namespace 一个 kiro.rs 实例，直连的账号共用一个；每个账号一组，每组恰好一条凭据。
- `kiro-instances/owner.lock` 保证同一时间只有一个宿主写凭据。锁只在单机内有效，多台机器不能共用数据目录。能确认原进程已死的残留锁才会自动回收，判断不了就保留。
- 迁移时先停源和目标两个实例，等最后一次凭据刷新落盘，再移动凭据。失败会写回原内容；写回也失败就标记损坏并保留锁，需要人工处理。
- 取地址走 `KiroEndpoints.resolve(account)`，每次现取，不要缓存。迁移期间会返回 `CONFLICT`，重试即可。

## 改哪里

| 要改的 | 文件（`server/src/egress/`） |
|---|---|
| 预览、应用、接口 | `topology.ts` |
| 各种变更怎么合成新配置 | `changes.ts` |
| 配置读写与锁 | `store.ts`、`lock.ts` |
| 节点、订阅解析和脱敏 | `nodes.ts`、`subscription.ts` |
| netns、网关、浏览器出口 | `network.ts`、`gateway.ts` |
| Kiro 实例与凭据 | `kiro.ts` |

排空语义的测试在 `topology.test.ts`（用真实 `RuntimeGate`）。真实虚拟机网络只有 `*.wsl.*.test.ts` 覆盖，默认不跑。

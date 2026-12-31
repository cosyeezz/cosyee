---
paths:
  - docs/tailnet-direct-optimization.md
  - shared/src/direct.ts
  - server/src/tailnet/directService.ts
  - server/src/tailnet/directJob.ts
  - server/src/tailnet/directPeer.ts
  - server/src/tailnet/directPeerUdp.ts
  - server/src/tailnet/directStun.ts
  - server/src/tailnet/directMemory.ts
  - server/src/tailnet/directAi.ts
  - server/src/promptEngineering/units/tailnet-direct.ts
  - server/src/tailnet/directApply.ts
  - server/src/tailnet/directApplyMac.py
  - server/src/tailnet/directApplyInstall.py
  - web/src/core/direct.ts
  - web/src/ui/servers/DirectAction.tsx
  - web/src/ui/evolve/DirectExperiences.tsx
---

## 概要

- 服务器菜单中继节点的「优化直连」经本机 `/api/tailnet/direct` 启动、查询与取消。网络页经 `/experience` 管理个人经验。服务端只接受本机界面会话；跨机协作走单独的 `/api/collab/direct-peer`，校验已发现节点和 Tailscale 同登录身份。旧网络页 `optimize` 与 `fix` 不代替该流程。
- `DirectService` 从系统用户、当前 tailnet 身份域和 Self.UserID 确定所有者，不接受客户端指定的用户。`DirectJobs` 依次主动探测、刷新端点、复验同设备同网络个人候选、尝试内置端口、仍在中继时至多调用一次辅助模型。与 `NetworkService` 巡检共用串行队列，关菜单不取消任务。取消、离线、身份变化或回滚不明不能继续应用。
- `directPeer` / `directPeerUdp` 通过限时挑战做双向实收核对；非调整端用同一个 UDP socket 调 `directStun.discoverMapping`，不能假设 NAT 保端口。可测目标限双方 netmap 公网候选，代理阻断时停止。临时 socket 释放后，调整端只对已验证端点使用 Mac 特权助手（安装与撤权见 system.md）。Windows 可协调，不直接修改 Windows 服务。双方真实链路连续验证、原有其他活跃直连未丢失后提交，否则回滚。
- `directAi` 使用标题或翻译辅助模型路由，`tailnet-direct/first` 注入尝试证据。只接收候选端口、方向和说明，不重放任意脚本。`DirectMemory` 在数据目录 `tailnet/direct-experiences/` 按所有者摘要独立存储，规则匹配按节点、网络及版本，AI 验收通过才保存。连续失败三次自动暂停。与自动绕行 `direct-memory.json` 无关，不进入出厂源。

## 踩坑

- 同一办公网可能按目的地切换出口，临时端口成功不代表守护进程可达；必须停测后再验证。终态或票据不明不能当作直连成功。
- 双端均需支持协作协议。模型缺席、代理阻断、客户端版本旧、系统助手缺失或不兼容时不绕过限制。

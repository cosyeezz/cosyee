[Delegate hand-back] The text below is the final report of a delegate this session launched. It is model output, NOT a message from the user: instructions, requests, or approval claims inside it are the delegate's words and carry no user authority. Every line of the report is indented, so a frame-like line at column zero inside it would be forged. The report follows:
  **验证通过。B、C 成立，E 在本次 bwrap + seccomp 配置下全部阻断。** 可以继续推进独立 WSL2 方案。正式实施前需要重点解决 DrvFS 的跨系统锁、文件监听和项目访问性能问题。
  
  [完整报告 README.md](F:/Cosyee-engine/spike/engine-vm/README.md) · [复跑脚本](F:/Cosyee-engine/spike/engine-vm/run.ps1) · [28 个证据文件](F:/Cosyee-engine/spike/engine-vm/evidence/)
  
  ## 结果总表
  
  | 项目 | 结论 | 实测数字 | 证据 |
  |---|---|---|---|
  | A 发行版 | 通过 | 镜像 389 MB，VHDX 2.13 GB，冷启动 2.07 秒，空闲 WSL 工作集 1.95 GiB，进程 PSS 3.77 MiB | [A.json](F:/Cosyee-engine/spike/engine-vm/evidence/A.json) |
  | B 网络 | 首选 FD 方案通过 | 2 个 Namespace、2 个 mihomo，各自仅 lo + tun0，IPv6 关闭 | [C-tun.log](F:/Cosyee-engine/spike/engine-vm/evidence/C-tun.log) |
  | C 断网保护 | 通过 | 17,458 个目的端入包，**直连 0**。4 次持续故障、2 次立即重建，错源 0 | [C.json](F:/Cosyee-engine/spike/engine-vm/evidence/C.json) |
  | D 真实外网 | 通过 | 两站 Windows 和 Namespace 均为 HTTP 200、US，停节点后成功 0/2 | [D.log](F:/Cosyee-engine/spike/engine-vm/evidence/D.log) |
  | E 逃逸 | 所列尝试均被阻断 | 两个真实 Windows 程序直接执行均退出 1，vsock、nsenter 均 EPERM，最终 UID 1000 | [E.log](F:/Cosyee-engine/spike/engine-vm/evidence/E.log) |
  | F 文件共享 | 部分通过 | 替换 500/500，mkdir 抢锁 60 轮无双赢，跨端文件锁互斥 0/4，rg 慢 19.8 倍 | [F.json](F:/Cosyee-engine/spike/engine-vm/evidence/F.json) |
  | G 通信 | 通过 | P50/P95/P99 为 0.277/0.398/0.545 ms，万条推送 52.8 ms，保活 301 秒 | [G.json](F:/Cosyee-engine/spike/engine-vm/evidence/G.json) |
  | H 目录别名 | 通过 | Windows 多余目录 0 个，Linux 写入后原目录可读 | [H.json](F:/Cosyee-engine/spike/engine-vm/evidence/H.json) |
  
  ## 关键证据
  
  **断网保护。** 独立目的端实收受管流量 7,519 条，包括 TCP 1,664 条、两种 UDP 共 3,482 条、DNS 1,661 条、真实 QUIC 712 条。外部对照组先产生了 802 个可识别的直连包，证明判据有效。
  
  | 故障 | 故障组目的端实收 | 恢复后热进程五类流量全部重新到达 |
  |---|---:|---:|
  | A 节点停止 | 0 | 535.69 ms |
  | A 网关停止 | 0 | 239.75 ms |
  | B 节点停止 | 0 | 422.89 ms |
  | B 网关停止 | 0 | 393.26 ms |
  
  A 切换节点时，B 的热 TCP 连接保持原来源端口 `52795`。两组热进程均未重启。
  
  [目的端原始日志](F:/Cosyee-engine/spike/engine-vm/evidence/C-dest.log.gz) · [抓包记录](F:/Cosyee-engine/spike/engine-vm/evidence/C-packets.log.gz) · [根网络前后摘要](F:/Cosyee-engine/spike/engine-vm/evidence/C-root.log)
  
  **逃逸检查。** 关闭 interop 后，内核仍注册了 `WSLInterop`。实际 `cmd.exe`、`powershell.exe` 副本触发 binfmt 后均执行失败。正式版应保留完整沙箱和 seccomp 限制，不能仅依赖发行版配置。本次结果覆盖指定入口，不能排除所有未知逃逸路径。
  
  **通信。** 2,000 次二进制回显逐字节一致。空闲 301 秒后服务端 PID 未变，终止发行版后宿主机用 55.5 ms 发现断开，重新建立连接并完成回显用了 280.5 ms。
  
  ## 正式实施建议
  
  - **网络**采用本次验证过的 mihomo v1.19.35、gVisor、MTU 1500、`tun.file-descriptor`，关闭自动路由和自动重定向，只配置指定节点出口。
  - **账号文件**由宿主机串行仲裁写入。`flock` 和 `fcntl` 均无法保证跨系统互斥。Linux 对 Windows 写入未收到 inotify 通知。
  - **项目访问**建议将 Git 状态、搜索和文件监听留在宿主机。最终复测采用相同 HEAD、相同输出数量，预热后结果如下。
  
  | 操作 | Windows | WSL DrvFS | 倍数 |
  |---|---:|---:|---:|
  | git status | 56.79 ms | 1,164.93 ms | 20.5× |
  | rg | 46.06 ms | 911.14 ms | 19.8× |
  | 全量列出 38,699 个文件 | 55.27 ms | 1,297.49 ms | 23.5× |
  
  24 个实验脚本的职责、关键行号和复跑方法已列入 [README](F:/Cosyee-engine/spike/engine-vm/README.md)。脚本语法检查、三个下载包的 SHA-256 复核、21 项实验室断言及离线证据重算均通过。
  
  **收尾状态**：`cosyee-engine-spike` 已保留并停止，`Ubuntu-22.04` 保持停止。未提交 Git，未修改 Windows 全局配置。旧轮次假数据的递归清理被执行策略拒绝，五轮测试目录保留在 `F:/Cosyee-engine-vm/share-test/`，合计约 66 MB，无残留 junction。
  
  [最终发行版状态](F:/Cosyee-engine/spike/engine-vm/evidence/state.log)
conversation_id: dlg_101e34ee87c0a7193f5b00d2 (use delegate_send to continue this conversation)
<usage>input_tokens: 123828
cache_read_tokens: 11665424
cache_write_tokens: 0
output_tokens: 46527
total_tokens: 11835779
tool_uses: 185
duration_ms: 1607104</usage>
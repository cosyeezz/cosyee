# 双机隔离验收记录（Windows 实验机）

本记录区分真实客体、合成协议、模拟与未验证。仅在临时服务根和 `cosyee-engine-test-*` 下运行，不用正式账号、生产发行版或公网节点。未测试 macOS 实机。

| 项目 | Windows WSL2 | Apple Silicon |
|---|---|---|
| 两台独立机器 | WSL 3.0.5.0，两个临时发行版、独立磁盘，共用内核 | Darwin 入口、磁盘归属、互斥和代次为 Windows 上模拟 |
| 账号与网络 | 五个 SQLite 合成账号，RuntimePlacement、客体 Node 24.24.0、真实 TUN 和实验 netns | 未实测 |
| 重命名、停止与休眠 | A 改名仍指原机；停 A 后 B 保持运行；B 主动休眠，重开 fleet 后后台申请拒绝且都未启动 | 仅共用逻辑测试 |
| 删除 | 注销后复查登记为空，同名重建 ID 不同；真实临时 SQLite 最后账号独立删除测试通过，未做整机与账号联合强删实测 | 未实测 |
| 登录、浏览器、七引擎 | 登录门禁、驱动和命令行替身；非真实账号、真实供应商或真实浏览器 | 未实测 |

## 实验网络

`server/src/egress/fleet.wsl.test.ts`、`fleetLab.ts`，第三轮 `lab7.log`，单测 97.936s，标记 `d44fbc1a-366f-4c94-869b-c2346fd1c6cc`。A/B 客体路由均为 `10.89.0.8 via 10.88.0.1 dev external src 10.88.0.2`。A 直连/线路1/线路2 的观测源尾号为 2/3/4；B 直连/同名线路1 为 2/5。地址均为隔离实验地址，不是公网出口。每轮比对 HTTP 请求标记、代理行、观测行和 TLS 隧道源端口。覆盖并发、复用、重连、重定向、流式、WebSocket、HTTPS、IPv6 拒绝。代理网络向 TUN 查询专用域名，检查 fake IP 和 SOCKS 实收域名；不存在的域名被测试代理拒绝，无对应目标请求。关掉 A 线路1 后其请求失败且没有观测行，其余四路正常。两机已注销。

第四轮 `lab8.log`（93.248s，标记 `61348acf-6702-4775-88a3-8e68e52d8631`）先通过合成 SOCKS5 用户名密码认证，再让 A 线路1 保持监听但拒绝认证，最后关闭监听。拒绝阶段记录 40 次 `A auth 1081 denied`，没有 `avm1` 目标请求；其余四路分别仍为 A `.2/.4`、B `.2/.5`。多次连接尝试证明不是零重试，不能据此推断任务调度是否重试。两机注销已复核。100 次热往返 p95 宿主/客体 0.141/0.312 ms，差 0.171 ms；冷启动 41.22/82.72 ms。

不据此推断：真实系统 DNS 或 DoH、热切线路时旧连接、宿主抓包、CLI 和浏览器完整链路、真实重启服务或默认十分钟自然计时已验证。重开 fleet 不等于重启操作系统。

## 性能与兼容性

`fleetLatency.ts` 通过长驻 Node 标准输入输出逐次传一字节，每侧 100 次。第三轮热 p95 宿主 0.130 ms、客体 0.334 ms、差 0.204 ms。进程冷启动至首字节 38.48/86.87 ms，差 48.39 ms。第二轮热差 0.461 ms。这里不包括 VM 冷开机或模型，不能判定真实热会话首字额外 ≤50 ms。

`node server/scripts/vm-compat.mjs`：当前版写七引擎×三个位置共 21 组数据，main `c40b03726acc07f26a5d955c42cd7fb0bef58d8e` 读取账号、绑定、列表、标题、历史、宿主 cwd，文件摘要不变。未证明每个 CLI 跨位置续接，不能用 cwd 推断客体记录映射。

`account-purge.test.ts`、`vmFleet.test.ts`、`lifecycle.test.ts`、`directories.test.ts` 联跑 93 项通过，1 项因 Windows 创建文件软链接返回 EPERM 跳过。最后一个 VM 合成账号同时设为当前账号和委派默认，错机删除被拒，持有租约时先标记移除，释放后清理目录，重开数据库无账号、无默认、原 ID 仍保留。整机删除测试中的账号移除回调是替身，不能合并宣称整链路已验收。

## 七引擎与委派

`placement.evidence.test.ts` 在同一套装配下为 Claude、Codex、Agy、Pi、CodeBuddy、DSH、Kiro CLI 各放一个本机和一个 VM 合成账号。三项测试通过；这里替换了驱动，不代表已执行供应商 CLI。真实登录的复核顺序如下：

| 引擎 | 应核对的 VM 登录路径 |
|---|---|
| Claude | 客体 `/cli/bin/claude`，授权地址仅交客体浏览器 |
| Codex | 仅设备码或 API Key，拒绝 ChatGPT 本机回调 |
| Agy | 客体 CLI、客体浏览器，禁止宿主回传 |
| Pi | OAuth 仅客体浏览器，非浏览器方法不启动浏览器 |
| CodeBuddy | 客体登录，宿主专属绑定操作不可在 VM 使用 |
| DSH | VM 仅密钥验证，拒绝网页回调 |
| Kiro CLI | 客体 `/cli/bin/kiro-cli`，宿主专属导入不用于 VM |

对每一行都应在认证前后确认宿主没有打开网页或监听回调；账号登录成功后重命名机器，检查模型、额度、任务，再断开账号线路确认不回落。最后执行取消、强删前拒绝与名单变化、受控删除后重开，复查持久化与会话映射。只用独立测试账号。

Windows Node 24.24.0 合成 CLI：`delegateDirect` 14 项、`delegateBackend.orphan` 5 项通过。`delegateBackend.cancel` 改用 AgentStart / AgentAppend 的 JSON 回执后，最新整组 25 项通过；Codex 延迟 2 秒返回编号时新进程续接 570 ms，200 ms 内返回时 58 ms。Pi 定时任务取消后新任务的宿主开销曾为 1843 和 2082 ms，超出 1000 ms；最新整组为 147 ms，EOF 到进程退出 7 ms、到后端返回 9 ms。未定位此前长尾原因，不能判定稳定达标。

## 复测条件

先在独立缓存准备 `assets.ts` 的固定摘要资产，使用已有 WSL2，勿配置正式发行版。仅在专用 Windows 测试环境从仓库根运行：

```powershell
$env:COSYEE_ENGINE_VM_ASSET_CACHE = '<独立缓存绝对路径>'
$env:COSYEE_TEST_FLEET = '1'
Push-Location server
try { node ../node_modules/vitest/vitest.mjs run src/egress/fleet.wsl.test.ts } finally {
  Pop-Location
  Remove-Item Env:COSYEE_TEST_FLEET, Env:COSYEE_ENGINE_VM_ASSET_CACHE
}
```

真实验收需另行提供获授权的 Apple Silicon 测试机与受控出口。账号由用户在对应隔离环境内自行登录，不发送密钥。逐引擎核对登录页所在机器、模型和额度、任务、断线不旁路、续接历史及工具授权；同时保存客体、代理、观测端及宿主脱敏记录。

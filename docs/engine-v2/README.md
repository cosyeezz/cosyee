# 通用 Engine 架构：实施总控

[v2 目标架构图、协作时序与逐项对照清单](target/target-v2-checklist.md) · [管家双主代理协作方案](../architecture/fleet.md) · [任务架构图](../architecture/cosyee-fleet-tasks.svg)

入口、任务分流、角色授权和契约审核以管家专题为目标依据。能力盘点、历史接线及测试记录只说明既有行为，不是继续保留旧交互的要求。

所有子代理开工前先读本文件，再读 [plan.md](plan.md) 中与自己任务有关的章节。调研结论在 `research/`。

新增或修改能力涉及模型行为时使用内置技能 `cosyee:prompt-engineering`。第一阶段只做设计、编写、审查和迁移分析，自动写入须先满足[能力开发契约](../architecture/prompt-engineering.md#能力开发契约)。先按[能力提示词编写标准](../architecture/prompt-authoring-standard.md)确定内容归属，使用其中的填写模板和评审清单；注册与注入遵循[提示词工程契约](../architecture/prompt-engineering.md#注册与注入契约)。

## 工作环境（硬性约束）

- 只在 `<仓库根>`（分支 `engine-v2`，基线 main `07cd05e8`）里工作。`<主仓库>` 是用户正在用的主仓库，**禁止**修改、构建、测试或重启其中任何东西。
- 用户正在使用本机上的 Cosyee 服务、Chrome、代理内核和各 CLI 会话。**禁止**停止、重启、结束这些进程，禁止占用它们的端口。
- 禁止写入用户真实数据目录：`~/.cosyee`、`~/.claude`、`~/.claude-accounts`、`~/.codex`、`~/.gemini` 等。测试一律用临时目录，并显式设置 Cosyee 数据目录环境变量和独立端口。任务里明确授权的例外才可以碰。
- 任何输出、日志、提交里都不得出现令牌、密钥、邮箱。
- 用 npm，不用 pnpm。禁止用 junction 或 symlink 共享 `node_modules`。
- 不改用户的全局配置：`.wslconfig`、系统代理、防火墙、环境变量、开机项。确需修改就停下来汇报。
- 已有的 WSL 发行版 `Ubuntu-22.04` 不得启动、修改或用作测试。禁止执行 `wsl --shutdown`（会停掉全部发行版），只允许 `wsl --terminate <自己的发行版>`。
- 不打开会弹到用户屏幕上的窗口（浏览器、钥匙串授权、UAC）。需要时停下来汇报。
- 提交：只在 `engine-v2` 或自己的分支本地提交，禁止推送。用 `git -c gc.auto=0 commit`，避免自动触发对象库整理（对象库与主仓库共用，整理一次要几分钟）。提交信息末尾加
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。

## 检查命令

`npm run typecheck`、`npm run test -w server`、`npm run test -w web`，单文件测试在对应 workspace 里用 `npx vitest run <文件>`。

## 设计要点（主代理已定，子代理不得自行更改，有问题就汇报）

### 虚拟机与网络
- Windows：独立 WSL2 发行版，关闭自动挂载盘符和 Windows 互操作（`interop`、`appendWindowsPath`），防止从虚拟机里启动 Windows 程序绕过出口。
- 每个拓扑 Namespace 一个网络命名空间，里面只有 `lo` 和一块 TUN。TUN 的文件描述符交给该 Namespace 专属的网关进程（先用 mihomo，`tun.file-descriptor`），网关自己的外连套接字留在发行版默认网络里。不在共享的根网络命名空间里创建网卡、路由或防火墙规则。网关退出，TUN 随之不可用，流量自然阻断。
- DNS 由网关在 TUN 内接管，IPv6 关闭。
- 账号进程用 `nsenter` 进入网络命名空间，再用 `bwrap` 建挂载命名空间，只能看到自己的登录目录和所用项目目录，以普通用户身份运行。
- 宿主机与虚拟机之间不开 TCP 端口：引擎宿主程序只监听虚拟机内的 Unix 套接字，宿主机通过 `wsl.exe --exec` 的标准输入输出桥接过去，在这条字节流上跑 WebSocket。这条长连接同时负责保活。macOS 用 vsock 对应同一套。
- 历史目录：Claude 按工作目录编码目录名。在账号的挂载命名空间里把宿主编码的目录绑定到虚拟机编码的目录名上，不在宿主目录留下多余文件夹。

### 停止条件
- 虚拟机最小链路不通，或登录态不能安全共用：停止并汇报，由主代理和用户商量。

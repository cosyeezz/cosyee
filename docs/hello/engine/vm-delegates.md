# Codex 与 Pi 的 V2 委派和 VM 放置

此页描述隔离开发副本。未合入或切换在用服务。

- server/src/server.ts 的 startServer 可从受信进程参数 enginePlacement 接收同一套 routing、codexGuest、piAdapter。未提供时沿用原启动流程。不得从请求体或会话参数构造适配器。
- server/src/vm/runtimeBridge.ts 返回 machine、gate、bindings、sandbox。server/src/engine/host/assemble.ts 只接受本机及同一账号闸门，经 RuntimeRegistry 的 placement 校验每个账号。direct 模式下无命名空间为宿主执行，不代表宿主绕开系统代理；虚拟机模式下账号未绑定节点则拒绝执行，不回落宿主。绑定代理时缺失沙箱或网关故障必须拒绝。
- server/src/engine/host/bindLocalDelegates.ts 在监听与恢复前一起替换两项后端。登记时读取账号，不启动驱动探测。可用性缓存仅供路由参考，实际运行仍由 Runtime 复查。delegateBackend.ts 通过 consumers/session.ts 和 turn.ts 使用公开会话，恢复须核对用途、账号及目录。
- engine/host/appTools.ts 处理无人值守委派的独立资源。首次 open 在分配会话编号前先解析策略。此时无主会话工具、技能目录或默认 MCP。未经授权的附加服务和技能拒绝。engine/resources/application.ts 将客体常驻技能目录映射到客体路径，项目内使用现有挂载，项目外申请只读挂载。按需正文完整目录交付仍须联验。
- 回归见 engine/host/routing.test.ts、appTools.test.ts。只使用隔离守卫。Pi 原 RPC 测试需专用 Pi 守卫。adapters/pi/piDirect.test.ts 使用专属守卫，验证 Pi 驱动与合成 CLI 的主会话发送、同编号去重及独立子会话归属。未覆盖模型自主委派、官方账号或公网出口。

Pi 主会话的底层 open 必须显式给出账号和可信目录。复用或认领前核对该账号 sessions 下的 JSONL 文件，缺失、空文件、链接或设备名均拒绝。文件检查不证明内容可由官方驱动继续。显式配置 enginePlacement 时，Manager 将 Pi 送入 DualApplication。未配置时保留原 Pi RPC 路径。缺少绑定或目录时拒绝，旧路径格式不能直接当作新文件编号。

委派后端注销或账号快照更新会使旧模型查询失效。注销后仍可停止在途任务，禁止用旧句柄发起下一轮。权限测试用可撤销的 record_decision，delegate 属于锁定工具，计划模式另外限制可选角色。

直连 Pi 需要进程内 piLaunch 按账号即时返回授权的启动命令、前置参数、目录和可选提供方。localProcess 从本机注册表复核会话和工作目录，piLaunch.ts 复用 accounts/pi-env.ts 的账号环境：保留代理与用户目录，去掉各家密钥和内部变量。仅空工具、空提示的临时模型探测使用驱动的进程内标记，标记不进入子进程。不得从 HTTP、WS 或字符串环境参数构造该标记。VM 由沙箱放置处理。分支续接时，`runtime/sandbox.ts` 只在发给客体的启动副本上替换来源，不改持久父会话。客体不走直连 `piLaunch`，`engine-host/drivers.ts` 在 Pi 启动前消费驱动的 `COSYEE_PI_PARENT_SESSION`，将来源交给子进程；空来源省略会话号。

受信执行配置可提供 piGuest 安装描述回调，宿主使用 piPlacement.ts 查询现有 Pi 账号服务，校验启用、登录与账号归属。与直接传入 piAdapter 的方式互斥。Pi 主会话在快照和回合结束时复用现有历史投影，将已提交帧同步到原会话记录，供既有 HTTP 历史读取。主会话没有原生工具编号时，委派列表使用独立的宿主停止编号。

V2 委派停止时，stopped 表示宿主停止等待。当前任务列表的 stopEvidence 单列请求中、队列撤回、实际中断、已完成、失败或未确认。消费者在 send 之前订阅取消，先按消息编号撤回，只有活动轮次包含该编号才带 turnId 请求中断。中断请求被接受不等于中断成功。若 Runtime 串行等待接收期间任务已经完成，保留实际完成结果，不复投。当前反馈仅在本次任务代次有效，不替代持久回执。

## 隔离候选的正常启动

独立服务和桌面均经过 server/src/server.ts 的 startServer。未设置 COSYEE_ENGINE_V2 时按界面保存的开关与运行位置启动，默认沿用原入口。COSYEE_ENGINE_V2=off 只关闭本次启动的新引擎且不锁定开关：保存的虚拟机模式导致服务无法启动时，用它进入界面改回来，此时会话走本机网络，不经过账号绑定的出口。不要在在用服务或用户目录试开。进程配置和显式 enginePlacement 互斥，错误时启动失败，不从 HTTP 或会话接收放置参数。

- direct 复用账号服务及主机环境，不改变系统代理。存在账号拓扑绑定时拒绝，未提供客体安装或沙箱。
- wsl2:<Codex精确版本>:<Pi精确版本> 使用当前服务根下的 cosyee-engine-v2 专用发行版，需要已构建的 engine-host。没有安装也能启动服务，在用户点安装或首次使用时才安装。只支持固定包名和三段版本。依赖现有 VM 模块的客体安装、节点和出口校验，缺账号绑定不得退回直连。此模式只用于已有授权和已准备好的隔离环境。
- server/src/engine/host/processPlacement.ts 使用 TopologyStore 的读校验与写锁，服务持有配置期间禁止热改，变更先停此隔离实例。virtualPlacement.ts 复用现有网关和运行桥。停止先释放会话、网络及自有 VM 再释放锁。开关与运行位置由 server/src/features.ts 保存，见 /api/features。
- 离线应用守卫传入的合成客体安装和封闭接收端仅用于验证原应用、账号隔离及回执，不能证明正式客体安装、官方模型或公网最终出口。

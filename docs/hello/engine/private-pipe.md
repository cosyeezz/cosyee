---
paths:
  - server/src/engine/adapters/acp/privateListener.ts
  - server/src/engine/adapters/acp/secure-pipe.cc
  - server/src/engine/adapters/acp/resources.ts
  - server/src/engine/adapters/acp/stdio.ts
  - server/src/engine/runtime/windowsJob.ts
  - server/scripts/build-acp-pipe.cmd
---

# Windows 私有命名管道

StdioRelay（外部 MCP 转接）和 ToolBridge（Cosyee 自带工具，CodeBuddy、DSH、Kiro、Pi 共用）在 Windows 都使用 PrivateListener。Node 默认监听会采用更宽的 DACL，禁止用它兜底；缺少组件时会话启动失败。其他平台保留 Unix 域套接字。Pi 扩展及 stdio 转发脚本是客户端。Windows Job 接入时使用同一模块的同步子进程端，原有句柄白名单和客户端 PID 检查不变。

创建前从宿主进程令牌提取用户 SID，仅授予这个 SID，禁止远程客户端。首实例防抢占。每个实例创建后必须核对实际 DACL，失败即关闭，不能进入收发流程。此策略没有区分同一用户下的不同进程，也不能代替工具授权。

## Windows 构建与验证

使用 x64 MSVC 开发者命令提示符和可信的对应 Node 24 SDK。参数目录下必须有 include/node 和 x64/node.lib。以下命令从仓库根执行。

~~~bat
server\scripts\build-acp-pipe.cmd "%LOCALAPPDATA%\node-gyp\Cache\24.19.0"
~~~

构建产物 secure-pipe.node 仅放在受信应用目录，开发态与 privateListener.ts 同目录，Windows 单文件服务端发布时与 server.mjs 同目录。不要从用户目录动态搜索原生模块。缺组件、版本或体系结构不兼容应拒绝启动依赖该管道的功能。服务端打包时缺组件只给警告，不影响不用新引擎的旧行为。跨平台打 Windows 包须显式准备和校验该组件。

在隔离守卫中运行 privateListener.test.ts，验证 StdioRelay、ToolBridge、首实例冲突和非法名称。生产回退应先禁用依赖管道的入口并排空连接，不恢复旧宽权限监听。

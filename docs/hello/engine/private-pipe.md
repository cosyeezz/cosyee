---
paths:
  - server/src/engine/adapters/acp/privateListener.ts
  - server/src/engine/adapters/acp/localPipe.ts
  - server/scripts/bundle.mjs
  - server/src/engine/adapters/acp/secure-pipe.cc
  - server/src/engine/adapters/acp/resources.ts
  - server/src/engine/adapters/acp/stdio.ts
  - server/src/engine/runtime/windowsJob.ts
  - server/scripts/build-acp-pipe.cmd
  - server/scripts/build-acp-pipe.mjs
---

# Windows 私有命名管道

StdioRelay（外部 MCP 转接）和 ToolBridge（Cosyee 自带工具，CodeBuddy、DSH、Kiro、Pi 共用）在 Windows 都使用 PrivateListener。Node 默认监听会采用更宽的 DACL，禁止用它兜底。Windows x64 源码及本机暂存包缺组件时使用已校验的 Koffi 实现私有管道；监听时每 15ms 检查连接事件，子进程端仍用同步句柄。其他平台保留 Unix 域套接字。Pi 扩展及 stdio 转发脚本是客户端。Windows Job 接入时使用同一模块的同步子进程端，原有句柄白名单和客户端 PID 检查不变。

创建前从宿主进程令牌提取用户 SID，仅授予这个 SID，禁止远程客户端。首实例防抢占。每个实例创建后必须核对实际 DACL，失败即关闭，不能进入收发流程。此策略没有区分同一用户下的不同进程，也不能代替工具授权。

## Windows 构建与验证

装好带 C++ x64 工具的 Visual Studio 或 Build Tools 后，从仓库根执行：

~~~bat
node server\scripts\build-acp-pipe.mjs
~~~

脚本自己找 MSVC，用 npm 自带的 node-gyp 下载并校验当前 Node 版本的 SDK，编译后试加载一次。已有 SDK 或要编 arm64 时，在对应的开发者命令提示符里直接运行 `build-acp-pipe.cmd <SDK 目录>`（目录下须有 include/node 和 x64 或 arm64 的 node.lib）。

构建产物 secure-pipe.node 仅放在受信应用目录，开发态与 privateListener.ts 同目录，Windows 单文件服务端发布时与 server.mjs 同目录。不要从用户目录动态搜索原生模块。组件存在但加载或校验失败时不降级。仅非 CI 的 Windows x64 本机打包（COSYEE_BUNDLE_OUT 或 COSYEE_BUNDLE_LOCAL=1，未指定通用包）缺组件时启用兼容模式；通用包仍要求原生组件。恢复组件后重新打包即恢复原生实现。发版流水线 server-dist 先在 Windows 任务里构建组件，再传给 Ubuntu 上的打包任务。

在隔离守卫中运行 privateListener.test.ts，验证 StdioRelay、ToolBridge、首实例冲突和非法名称。生产回退应先禁用依赖管道的入口并排空连接，不恢复旧宽权限监听。

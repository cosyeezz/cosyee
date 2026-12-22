# 第 2 步 Windows 宿主进程托管（W2）

## 接线边界

本包只提供 `server/src/engine/runtime/windowsProcess.ts` 的同步工厂，当前未改 `process.ts`。宿主后续在 Windows 直连分支首次使用时调用 `createWindowsSpawn(loadWindowsNative())`，缓存成功返回的 `DriverContext['spawn']`。原生加载由 W1 负责，W2 不搜索模块目录。不要把加载器引入驱动或 engine-host。

外层在加载前先检查预取消。工厂内部也检查预取消。加载、命令定位、管道身份、属性设置或创建失败均结束本次启动，禁止再启动未托管进程。POSIX 分支和沙箱放置保持原有职责。

## 命令与协议

- `windowsCommand.ts` 按大小写无关的变量名合并环境，覆盖值为 `undefined` 时删除，空串保留。UTF-16 环境块按名称排序。显式相对路径以子进程 cwd 为基准，裸命令只搜索合并后 PATH 中的绝对目录，遵循 PATHEXT 的 COM、EXE、BAT、CMD 顺序。明确的 EXE/COM 路径直接交给系统。
- EXE/COM 使用 CRT 参数引用。批处理使用系统目录里的 `cmd.exe /d /s /v:off /c`，拒绝控制字符、双引号、展开符、重定向及命令分隔符、括号、末尾反斜线和 UNC 工作目录。路径或参数无法无歧义传递时返回 `INVALID_ARGUMENT`，需改用实际可执行文件。脚本内容自身必须可信。
- pid 是 CreateProcessW 返回的真实根进程 PID。批处理根进程是 cmd，依赖业务 PID 匹配日志的驱动应配置 EXE 或直接指定解释器及脚本参数。标准流是 Node Socket，支持背压、编码、管道和错误事件。生命周期使用 `exited` 和 `stop`。单独调用 child.kill、IPC 和 ref/unref 会报 `UNSUPPORTED`。

## 生命周期与故障

- 采用 64 位 Win32 布局，需要支持 [JOB_LIST 和 HANDLE_LIST](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute) 的系统。专用匿名 Job 不可继承，设置 KILL_ON_JOB_CLOSE。三个本地具名管道使用随机名、首实例、单连接、拒绝远端并检查连接 PID。创建时原子加入 Job，只列出三个标准句柄，随后复核归属。EXE 使用 SW_HIDE 和 DETACHED_PROCESS 脱离控制台，cmd 使用 SW_HIDE 和 CREATE_NO_WINDOW，两者均受 Job 约束。
- 正常退出由流 EOF 唤醒，每个根进程最多一次 12 ms 异步短等，全局最多 16 个，句柄在等待回调返回后才释放。共享 500 ms 检查覆盖孙进程持有管道的情况。空闲时不占用等待线程，最后一个观察者离开后清除定时器。
- stop 默认立即终止。正的 graceMs 先结束 stdin，期满强制终止。并发 stop 复用同一 Promise，运行取消直接中断宽限期。自然退出也回收后代。强制终止前限制新成员并动态扩容读取专用 Job 的 PID 列表，重验成员身份，只在 Job 上执行终止。根进程及已观察的成员均退出且活跃数归零后返回根退出码，signal 为 null。终止阶段超时 3 秒或调用失败会关闭 Job，触发 error 并以 INTERNAL 拒绝。宿主异常退出由系统关闭最后一个 Job 句柄。

### 输出与退出通知顺序

根进程及后代退出后立即关闭 Job 和 stdin，设置 `child.exitCode`。自然退出时等 stdout、stderr 都读完或由消费者关闭，再在微任务中发送 `exit` 并完成 `exited`，让 readline 有机会处理无换行的末行。暂停中的消费者可继续读取，等待期间仍响应 stop 和 abort，两者会结束尚未读完的流。驱动无需改用 `child.close`。

对于从未被接管的流，退出时自动排空。若进程仍在运行且这类流已达到读取高水位，共享检查会提前排空，避免写端阻塞。没有新增常驻计时器。验证覆盖双向暂停、并行诊断、持管道的孙进程、无人读取的大输出、读取端关闭和反复停止。下方启动基准沿用此前测量，末帧修复未重跑性能对照。

## 定向验证

默认运行 `windowsCommand.test.ts`、`windowsJob.test.ts`、`windowsProcess.factory.test.ts` 和 `windowsProcess.test.ts`，各平台均验证命令、工厂和模拟 Win32 边界。Windows 原生专项在独立测试进程设置 `COSYEE_TEST_WINDOWS_JOB=1` 再运行相同四个文件，测试进程和 `node -e` 替身宿主各自调用 W1 的 `loadWindowsNative()`。内存打包保留 `windowsNative.ts` 的源码 URL，两端均先查 `server/node_modules`，再查仓库根 `node_modules` 下的 `@koromix/koffi-win32-x64/win32_x64/koffi.node`。缺件、大小或 SHA-256 不符、版本或接口不符均报错。沿用 Vitest 隔离的临时 COSYEE_HOME，测试仅使用自建 Node 和批处理探针，无服务端口。

Windows 10.0.26300 x64、Node 24.22.3、koffi 3.5.1，单 libuv worker，80 个合成环境变量、4 项覆盖，交替预热后每轮 60 组，共两轮。以原宿主的内置 spawn 为基准，目标是启动与首字均无回退。耗时单位为毫秒。

| 指标 | 内置 p50 / p95 | W2 p50 / p95 |
| --- | --- | --- |
| 同步启动 | 7.17 / 9.64 | 7.01 / 14.75 |
| 首个 stdout 数据 | 60.91 / 76.54 | 45.92 / 63.86 |

同步启动 p95 两轮分别为 9.67→15.18 和 8.88→9.26，存在波动和回退，接线前应在安静负载复测。首次加载和绑定另计 12.1–14.9 ms。12 并发时 32 次文件查询均低于 1 ms，W2 等待整树自然退出约 14–31 ms，内置组只等根进程约 16–21 ms。每轮连续 60 次创建失败后和基准结束时句柄均为 229。未验证真实引擎、其他系统版本、ARM64、发布包、跨账号环境和受限制的宿主外层 Job。

# 第 2 步 · POSIX 进程监护

`engine-host/supervisor/` 为每次启动创建一个独占的 Go 监护进程。Windows 纯逻辑已定向实测，Linux 和 macOS 已完成程序与测试交叉编译。尚未在 POSIX 运行，未接入 Node、guest 或发布链。建议先在隔离 Linux 主机验收，再决定启用范围。

## Node 接线

1. 预先检查取消信号。用可信绝对路径和 `spawn` 启动监护程序，`shell: false`、`detached: true`、`stdio: ['pipe','pipe','pipe','pipe','pipe']`。监护程序默认无参数。只在可信的 Linux 直连部署传唯一开关 `--delegated`。guest 永远不传。沿用这次业务启动的 cwd 和合并、删除变量后的 env，避免把不可信的加载器、调试开关交给监护程序。控制句柄由本次启动独占，禁止复制给其它任务。
2. 立即接管业务流和 fd4，注册 error、exit、取消监听。fd0/1/2 由 [Go 进程启动接口](https://go.dev/src/os/exec_posix.go) 直接交给 CLI，父端启动后关闭自己的副本。业务流没有封帧、解析、转发或等待复制完成的步骤。fd3/4 在 exec 前设置 close-on-exec。使用 [Node 额外 stdio 管道](https://nodejs.org/api/child_process.html#optionsstdio) 时不要用 IPC 模式。
3. 向 `child.stdio[3]` 发送启动帧。写入前检查参数和总字节数，处理背压与 EPIPE。保持写端打开直到任务结束。`child.stdio[4]` 的 START 才能确认真实 PID。启动帧读取限 5 秒，建议 Node 从 spawn 开始给 START 10 秒。外层超时、主动放弃或读端故障时立刻销毁 fd3 写端，继续观察 fd4 和监护进程退出。文件系统查找、内核 exec 卡住无法由帧计时器中断。
4. Node 用同一个 Promise 合并重复 stop。建议默认宽限 1000 ms，非有限值回默认，有限值向下取整后限制在 0 至 30000。在完整启动帧之后发送一次停止帧，保持 fd3 打开。服务端不得在此时调用 `end()`。0 直接强停，正数先 TERM，CLI 先退就立即清场。启动后 fd3 EOF 立即强停，包括宽限期间服务被强杀。监护程序收到 TERM、INT、HUP 或 QUIT 时申请 1 秒宽限，重复信号不延长现有期限。
5. 强停清场预算 3000 ms，建议 Node 以宽限加 4000 ms 为外层停止预算。只有顺序收到 START、EXIT 和 fd4 EOF，且监护程序以 0 退出，才能确认该平台承诺的清理范围。独立处理 fd4 分片、粘包、流结束与子进程 exit 的先后顺序。不要用子进程的 close 事件来判定退出。业务输出单独限时排空，沿用现有 guest 转发时序。超时、缺帧、重复帧、ERROR 或监护进程异常退出都报告失败，保留已知 CLI 状态，关闭控制写端，不向历史 PID 发信号。
6. 重启时新建实例和整套管道，用启动代次隔离迟到事件。旧实例没有成功收尾证明时先隔离该任务，必要时由运维核查专属服务单元。不得根据 PID 文件接管，或自动重放可能已执行的命令。

### 线协议 v1

fd3 单向从服务到监护程序。所有整数为无符号 32 位大端。只接受下列两帧，无 PID 和 cgroup 路径字段。 分隔符与操作码以下用十六进制表示。启动 `cli` 并传一个空参数的完整帧为 `00 00 00 04 63 6c 69 00`。协议上限不替代内核对单项参数和环境总长的限制。

|顺序|字节|限制|
|---|---|---|
|启动一次|4 字节正文长度，随后为 `[command,...args]` 按字节 `00` 分隔的原始数据。Node 将各项编码为 UTF-8|1 至 1048576 字节，最多 4096 项，首项非空。参数内部禁止 NUL。无额外终止符，末尾空参数保留|
|停止至多一次|字节 `53`（十六进制，ASCII S）及 4 字节宽限毫秒值|如 1000 ms 为 `53 00 00 03 e8`。截断、越界和额外数据触发控制错误及强停|

fd4 单向返回 ASCII，每行一个 LF 结束，字段间一个空格。建议接收端每行上限 128 字节。只记录固定诊断字段，禁止记录原始帧、命令、环境、stderr 或底层异常。

|帧|含义|
|---|---|
|`START <pid> <mode>`|仅一次。PID 为 CLI 的十进制正整数且大于 1。模式为 `subreaper`、`cgroup`、`fallback` 或 macOS 的 `group`|
|`EXIT <code> <signal>`|成功收尾的终帧。正常退出为 0 至 255 及 0，信号退出为 -1 及正信号编号。按目标平台信号表转换成 Node 的 code 或 signal，另一项置 null。监护程序自身返回 0|
|`ERROR <reason> <code> <signal>`|失败终帧，启动失败时无 START。已知状态原样保留，未知为 `-1 0`。监护程序返回 1，控制输出不可写时可能没有终帧|

启动诊断含 `flags`、`launch`、`cancel`、`launch_timeout`、`not_found`、`permission`、`relative_path`、`exec`、`proc`、`subreaper`、`cgroup_release`。运行期含 `channel`、`control`、`term`、`kill`、`watch`、`wait`、`adoption`、`cgroup_kill`、`cgroup_events`、`cgroup_release`、`timeout`。首个错误后仍未证实清场会加 `_timeout`。不向业务 stderr 输出诊断。 fd3 和 fd4 均须为管道或流式 socket。初始描述符无效、状态通道不可写或短写时，Node 可能只观察到异常退出。

## 平台边界

- 两端都通过 `Setsid` 建立 CLI 独立会话和进程组。[Go 的 Linux 启动实现](https://go.dev/src/syscall/exec_linux.go) 在 exec 前应用该设置。`main_unix.go:48-150` 启动仅用 [exec.LookPath](https://pkg.go.dev/os/exec#LookPath) 和 argv，禁止 shell 降级。监护程序是唯一 waiter，回收组长后永久撤销组信号权限。
- Linux 启动前必须成功设置 [PR_SET_CHILD_SUBREAPER](https://man7.org/linux/man-pages/man2/PR_SET_CHILD_SUBREAPER.2const.html)。要求非 PID 1、全新单任务进程、正常 procfs 和可读的每线程 children。存活期间按 SIGCHLD 回收僵尸。组长自然退出时直接扫收养后代。强停时从本进程各线程的 [children](https://man7.org/linux/man-pages/man5/proc_tid_children.5.html) 取候选，每次最多 128 个线程，每线程 256 个候选。列表可能遗漏，反复检查到 [wait4](https://man7.org/linux/man-pages/man2/waitpid.2.html) 确认 ECHILD。只对排除保留号、自身和组长且单独 wait4 返回 0 的直接子进程发 KILL。信号与回收串行，检查后死亡的子进程在下次 wait 前占用 PID。脱组及多次转养也走此路径。权限变化、不可中断睡眠或持续派生可能导致清场失败。
- 仅显式委托且真实与有效 UID 相同的非 root 进程尝试 [cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html)。仅从自身统一层级记录定位非根父组，逐层拒绝链接，核实文件系统、属主、写权限和自身成员身份。`cgroup_linux.go:46-165` 在固定挂载点下通过目录描述符独占新建随机子目录，验证 domain、空组、可写 kill 和可读 events，再用 `UseCgroupFD` 与 `CLONE_INTO_CGROUP` 原子创建业务进程。禁止先启动再迁移。清场写 `cgroup.kill` 的值 1，同时要求 `populated 0` 和 ECHILD，按原目录身份移除空组。准备条件不满足时在启动前退回 `fallback`。已有专属目录时必须先安全撤销。若 StartProcess 失败，仅 `ENOSYS`、`EPERM`、`EACCES`、`EINVAL`、`EBUSY`、`EOPNOTSUPP` 可在释放成功后按普通独立会话重试一次。无法确认撤销则报错。
- 委托须由部署方保证独占。若同 UID 或其它主体可任意迁入任务、改名或替换目录，不传开关。此程序不构成恶意同权限代码的隔离边界。guest 仍按账号共享 PID namespace，保留 `sandbox.py:219-244`、`guard.py:9-43` 全部限制，无需 clone3、新 namespace、提权或挂载。
- macOS 用 [kqueue NOTE_EXIT](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man2/kqueue.2.html) 在回收前观察组长，若 [注册时已找不到组长](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/kern_event.c#L1031-L1046) 则直接进入清场。最后一次组 KILL 之后回收组长。成功只确认组信号已处理及组长已回收。无法 wait 非直接子进程，另建进程组或会话的后代可能继续运行。严格要求脱组归零的部署暂不启用此路径。
- 服务被强杀与监护程序本身被 SIGKILL 是两种故障。后者无法靠 EOF 自救。Linux 建议使用专属 systemd 服务单元并由运维核验 [KillMode=control-group](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html)、最终强停和足够的停止预算，避免混放无关进程。该设置在单元停止时兜底，不代替每次任务清理。单元的停止时限需覆盖选定宽限、清理与服务自身排空预算，并保留最终强停。默认无需委托，只有满足独占条件的服务才考虑启用委托。本包不修改 unit。

## 后续接入与验收

`server/src/engine/contract.ts:296-313` 的 spawn 同步返回。`server/src/engine/runtime/process.ts:18-62` 与 `engine-host/process.ts:45-143,193-214` 目前直接取 child.pid。接线需为真实 PID 引入异步就绪边界，调用方拿到 START 后再发布 DriverProcess 和 vm.start 结果。禁止占用事件循环同步等待，禁止使用监护 PID 代填。`adapters/agy/protocol.ts:134,235-253` 依赖原始 stderr 和真实 PID 的日志后缀。旧直连的宽限无本协议上限，旧 guest 的 stop 和排空各自限时。Go 还可能拒绝 PATH 隐式命中当前目录的命令，建议使用已解析的绝对路径。这些差异留给接线包确认。

按 `tailnet/scripts/build.mjs:95-112,177-182` 的目标平台方式构建。`.github/workflows/server-dist.yml:33-65` 现有步骤未显式准备 Go。后续打包需选定工具链和每目标的可信产物，在 `server/src/vm/engineHost.ts:10-19` 对应宿主目录放入 guest 架构文件，并在 `server/src/vm/install.ts:75-100` 的清单、摘要、完整性检查、可执行权限和缓存命中条件中一同覆盖。禁止只检查 rg 后复用缺少监护程序的旧目录。

## 本包复验

工具链来自 [Go 官方下载页](https://go.dev/dl/) 和 [官方元数据](https://go.dev/dl/?mode=json) 核对的 `go1.27.5.windows-amd64.zip`，79174232 字节，SHA256 为 `d32fac0b088b92c35df5c230fd5e8a71f3b68c5196c5c53dd349cbcb989e1847`。本次只用临时目录内的免安装工具链。`go.mod` 声明 Go 1.23，未验证 1.23 工具链，也没有引入外部 Go 依赖。

所有命令在独立的 `cosyee-` 临时根执行，使用工具和模块的绝对路径。源码逐文件复制并比对 SHA256。隔离 HOME、USERPROFILE、APPDATA、LOCALAPPDATA、COSYEE_HOME、TEMP、TMP、TMPDIR、GOPATH、GOCACHE、GOTMPDIR、GOMODCACHE，遥测关闭。设 COSYEE_PORT=0、GOENV=off、GOWORK=off、GOTOOLCHAIN=local、GOPROXY=off、GOSUMDB=off、CGO_ENABLED=0。下表省略每条 Go 命令的 `go -C <模块>` 前缀。

|范围|命令和结果|
|---|---|
|Windows amd64|另执行 `gofmt -l <模块>` 无差异。`test -buildvcs=false -count=1 -v .` 通过 19 个顶层测试，`test -buildvcs=false -count=10 -shuffle=203 .` 打乱顺序复跑 10 轮通过，`vet -buildvcs=false .` 通过|
|Windows 语句覆盖率|`test -count=1 -coverprofile=<文件> .` 和 `tool cover -func=<文件>` 为 100.0%，只覆盖 `monitor.go` 和 `protocol.go`|
|四个交叉目标|各设 GOOS 和 GOARCH，执行 `build -trimpath -buildvcs=false -ldflags="-s -w" -o <程序> .`、`test -trimpath -buildvcs=false -c -o <测试包> .` 和 `vet -trimpath -buildvcs=false .`，均通过|

|目标|程序字节|测试包字节|程序 SHA256|
|---|---:|---:|---|
|linux/amd64|2056352|5135829|`bf36b7d52493a0fca53ee065b5d803a2a664b9c04d366adf62a55a92a54d902f`|
|linux/arm64|1966240|4919107|`da559fc39ac151eab22ffebb606a5ece16ce8277d8687fa02d972810e17e1f4c`|
|darwin/amd64|1823744|5044304|`dfd0c890694a1715a8f84747f71dd33953431991c88f2d97818ea91e43ab8eb9`|
|darwin/arm64|1759634|4790530|`43181116d61276414a2cebb454c9f25ee0bcff5473a4a89637d112d326be52e1`|

用 Windows 检查器通过标准库 `debug/buildinfo`、`debug/elf`、`debug/macho` 验证格式、架构、Go 版本、CGO 和依赖。Linux 为 ELF64，无动态解释器和共享库依赖。macOS 为 Mach-O 64，导入 libSystem.B.dylib 和 libresolv.9.dylib。未执行任何 POSIX 产物。以上哈希只对应本次构建参数和源码。 换空的 GOCACHE 复建，8 个文件各自的 SHA256 均一致。首次运行检查器时遗留的 Darwin 目标导致检查器无法启动，已在运行检查器前显式恢复 windows/amd64 并通过复验。

### 隔离变异

最终源码共 109 项独立单点变异，全部触发指定业务断言。每项仅对临时副本的一处唯一文本生成替换文件，`go test -overlay=<映射> -count=1 -vet=off -timeout=15s -json -run <定向测试> .` 启用该变体，检查退出码 1、指定测试失败及预期断言文本。编译、环境、panic、超时失败不计。撤去 overlay 后逐项用 `go test -count=1 -vet=off -timeout=30s .` 正常复跑，并逐文件比对临时副本、工作树与基线 SHA256，10 个文件均未改变。

|判断|项数|主要断言|
|---|---:|---|
|组长、停止与收尾|29|组长退出后禁发组信号、重复停止不延期、EOF 打断、清场双条件、已知退出状态及超时原因保留|
|收养与委托资格|31|拒绝保留 PID、自身、组长、非子进程及已回收 PID，检查属主、写权限、成员完整行、统一层级和 populated|
|启动帧、停止帧与终帧|32|长度、参数个数、空参数、短读和跨帧、操作码、宽限边界、脱敏及写失败|
|启动开关与失败回退|17|拒绝外部路径、PID、额外参数和非 Linux 委托，逐项核对可重试错误，释放失败禁重试|

### 启动帧解析开销

Windows amd64，AMD Ryzen 7 5800X，Go 1.27.5。基线为原版分配完整字节切片再转字符串，使用临时 overlay 复现。目标是减少 1 MiB 帧的分配字节，同时不增加短帧分配次数。当前版仅在正文大于 32 KiB 时使用预分配的 `strings.Builder` 与有界 `io.CopyN`。两版使用同一内存输入和校验。交替先后顺序跑 5 轮 `go test -run '^$' -bench '^BenchmarkLaunch$' -cpu=1 -benchtime=300ms -count=1 -benchmem .`，下表均为中位数。

|正文与参数数目|基线 → 当前 ns/op|基线 → 当前 B/op|基线 → 当前 allocs/op|
|---|---:|---:|---:|
|1032 字节，3 项|487.9 → 524.7|2404 → 2404|5 → 5|
|1048576 字节，1 项|426149 → 163829|2097226 → 1081469|5 → 7|
|8191 字节，4096 项|49949 → 53641|81972 → 81972|5 → 5|

大帧每次分配字节减少 48.43%，耗时中位数降低 61.56%，多两次分配。另两组耗时中位数分别上升 7.54% 和 7.39%。共享主机存在波动，例如 4096 项当前版单轮为 44403 至 110240 ns/op。数据只反映内存中一次性启动帧解析，不能外推实际进程启动延迟或业务流吞吐。

## 待原生验收

- 在隔离 Linux 与 macOS 机器运行 `go -C <模块> test -count=1 -run '^TestNative(Launch|Tree)$' -v .`。仅以测试程序自身创建受控子进程，专门创建的测试服务用未回收的进程句柄模拟 SIGKILL。验证快速退出、启动脱敏、控制管道和 socketpair、字节直通、父早退、持管道子孙、同级存活、TERM 到期、EOF 和服务强退。Linux 另测两轮脱组收养。macOS 脱组样例预期越过组边界，再由测试口令正常退出。两端分别有 4 个启动场景，进程树场景 Linux 8 个、macOS 7 个。
- 同机执行 `go -C <模块> test -run '^$' -bench '^BenchmarkNativeRoundTrip$' -benchtime=100x -count=5 -benchmem .`。基线直启 echo，目标经监护启动同一测试程序，均含 4 KiB 回显、启动和收尾。比较每轮 ns/op 和中位数差，benchmem 只反映测试驱动。功能目标为业务数据零转发，空闲无定时扫描，强停后 3 秒内确认或明确失败。内核阻塞与调度延迟仍需外层超时。
- 原生启动延迟、峰值 RSS、持续流吞吐、多实例负载、真实 guest seccomp、cgroup v2 委托和 systemd 行为均未实测。测试代码不申请委托、不写真实 cgroup。上线前在专用环境另验原子入组、权限拒绝、空组回收和服务单元停止。macOS 要求脱组归零的环境需另选具备该约束的托管方案。

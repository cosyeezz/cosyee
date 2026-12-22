# H 虚拟机与引擎宿主接线

## 当前进度 / 剩余事项

- **代码与测试已完成（本轮）**：`server/src/vm/` 与 `engine-host/` 已有完整单元测试（不碰真实 WSL），并有默认跳过的真实 WSL2 集成测试与性能测试；`tsc -p server/tsconfig.json --noEmit` 全仓通过，`engine-host` 独立 `tsc` 与 Python 语法检查通过。
- **真实 WSL 已验证**：专用发行版 `cosyee-engine-test-h-<编号>` 上跑通 bwrap+userns+setpriv+seccomp 动态 uid/gid 沙箱（每 netns 槽位 uid/gid 1001..1253、回环地址 127.0.0.2..254 与 nft 规则）、账号挂载隔离、运行中补挂（含符号链接负向）、同 Namespace 同端口双沙箱与跨沙箱拒绝、全部 CLONE_NEW* 拒绝、可重拨桥接（断线重拨后同一沙箱进程/会话继续）、流式 HTTP/进程转发、wrapper 协议与回退。
- **S3 当前策略**：没有系统级只读/禁联网宿主代理 broker，生产接线**不传 `isolate`**，`openSandbox` 上报固定回退消息，`PATH` 不注入 `/engine/bin`，wrapper 不启用，使用 VM 原生 `rg`/`git`。`serveRead`/wrapper/24 KiB 分块链路已实现并由假 `isolate` 在真实 WSL 中验证，等 broker 交付后注入即可。
- **剩余事项（不在本组第 1 步范围）**：系统级 `IsolatedProject` OS broker（只读、禁联网、固定无链接视图）；真实 Claude/Codex CLI、真实 mihomo/TUN/HTTPS 出口、macOS vfkit、跨机 WSS 与鉴权（含 host.ts WebSocket `authorize` 的接受风险前提，见契约问题 #14）；真实 apt/npm 安装路径。详见下方「契约问题」「未测项」。
- 本文件需与实现同步维护；如后续修改接线/契约请更新本页。

## 目录与接线

### 本组文件

| 文件 | 作用 |
|---|---|
| `server/src/vm/vm.ts` | WSL2 `VmHost`：专用发行版名校验、注册表归属/磁盘 marker 校验、rootfs 摘要与 `wsl.conf` 校验、provision/Node 安装（provision 含 `nftables`/`bubblewrap`/`iproute2`/`python3-seccomp` 等）、`exec`/`spawn`/`stop`；`/run/engine` 711，spawn 包装脚本退出自动清 pid 文件 |
| `server/src/vm/paths.ts` | `drvfs` PathMap，只接受本地盘绝对路径并拒绝设备名/尾点空格等 |
| `server/src/vm/install.ts` | `checkInstall`、CLI 内容哈希目录安装（降权 uid 65534、忽略 npm scripts、archive sha256 单 bin）、宿主 bundle 逐文件校验部署 |
| `server/src/vm/readonly.ts` | `readCommand` 白名单、`checkView` 冻结视图纵深校验、`serveRead` 的 `vm.read` 流协议（24 KiB 分块、frame 0 回退、frame 3 125 失败、最多 4 并发/30s） |
| `server/src/vm/sandbox.ts` | `prepare`/`prepareTracked`（预留路径校验、失败回滚本次新建宿主目录）、netns 路径白名单、按 netns 的 uid/gid/回环地址槽位分配与释放、`bridgeFactory`（每次拨号新桥进程/Duplex，重拨同一 sandbox 进程）、`loopback`、`openSandbox`/`createSandboxHost`、运行中 `handle.mount`、`isolate` 注入与回退上报 |
| `server/src/vm/client.ts` | `sandboxFetch`（流式 HTTP）、`sandboxSpawn`（进程/流/退出/stop/链路关闭）、`withSandboxIO(connectDriver)` 给 A1 `SandboxClient` 注入 `fetch`/`spawn` |
| `engine-host/host.ts` | VM 内引擎宿主：`serve` 监听 `/ipc/host` WebSocket、校验 `/start.json` 的 uid/gid/回环地址、`driver.init`、`bindDriver`、反向 host 调用、`vm.mountpoints` **仅做无副作用校验**（不创建目录/文件）、`driver.dispose` 清理 |
| `engine-host/process.ts` | VM 内 `vm.spawn`/`vm.stop`/`vm.fetch`；先打开传输流再启动子进程（避免快速退出丢 stdout）；保留重复 set-cookie；错误映射 `EGRESS_BLOCKED`/`CANCELLED` |
| `engine-host/ports.ts` | `listen`、`listenLoopback(link, port, host='127.0.0.1')`（VM 内按沙箱回环地址 `127.0.0.X` 监听→`vm.loopback`，默认值保留给单测）、`serveWrappers`（`/ipc/read` 行 JSON→`vm.read`） |
| `engine-host/bundle.ts` | esbuild 打包 `host.mjs`、`dependencies.json`、复制 3 个 Python 文件；依赖缺失/越界清单拒绝；banner 别名 `__cosyeeCreateRequire` |
| `engine-host/sandbox.py` | 受信任 WSL 入口：私有挂载命名空间、drvfs 单目录挂载（动态 `uid=,gid=`）、open_tree/mount_setattr 克隆、setns 后在 pinned root fd 下用 `dir_fd` + `O_NOFOLLOW` 创建占位目录/普通文件、bwrap+userns+setpriv 动态 uid/gid、NS/owner 校验、按沙箱 nft 表 `h_sb_<uid>`（DNAT 127.0.0.1→127.0.0.X 与跨 uid reject）安装/清理、`bridge`/`mount`/`start` |
| `engine-host/guard.py` | 最后一步从 `/start.json` 读取并校验动态 uid/gid + no_new_privs + seccomp（禁高域 socket、命名空间/挂载/内核接口；clone 禁 namespaces 含 NEWTIME 0x80 与 NEWCGROUP 0x2000000；clone3→ENOSYS）；无条件设置 `USE_BUILTIN_RIPGREP=0`，按 `accelerate` 设置 PATH、Claude 配置目录、exec node |
| `engine-host/wrapper.py` | `/engine/bin/{git,rg}` 包装器：git 只代跑 status/diff，其他子命令原生；读取 `!BI` 帧；未开始→frame 0 原生回退；已开始失败→125 |
| `server/src/vm/{paths,vm,install,readonly,sandbox,client}.test.ts` | 单元测试（假 VmHost/Link/Duplex/临时目录/junction） |
| `server/src/vm/engine-host.test.ts` | 驱动协议、打包依赖清单、真实 esbuild 打包、`listenLoopback`、`serveWrappers`（Windows 跳过 Unix socket 单测，由 WSL 集成覆盖）、`sandbox.py` 的 `guest_parts` 与 `target` setfsuid/setfsgid 校验（宿主 Python 单测） |
| `server/src/vm/testkit.ts` | 测试专用：memory Link、A2 transportPair、临时目录/联接点、waitFor |
| `server/src/vm/wsl.integration.test.ts` | 默认跳过；`COSYEE_ENGINE_WSL=1` 跑真实专用发行版集成（含符号链接补挂负向、CLONE_NEW* 探针、双沙箱同端口/跨 uid 拒绝）；`COSYEE_ENGINE_WSL_PERF=1` 追加性能测试 |

### 接线示例

1. 准备 WSL2 虚拟机与磁盘（必须专用发行版名，磁盘目录有 `engine-owner` 与发行版名一致）：

```ts
import { createVmHost } from './vm/vm.ts';
const vm = createVmHost({
  name: 'cosyee-engine-v2', // 或 cosyee-engine-test-<...>
  disk: '<虚拟机目录>/<专用目录>',
  rootfs: '<虚拟机目录>/<ubuntuDigest>/asset',
  node: '<虚拟机目录>/<nodeDigest>/asset',
});
await vm.ensure({ onProgress: s => log(s) });
```

2. 打包宿主 bundle：入口必须是 A2 `transport/index.ts`；每个驱动入口导出 `createDriver(ctx)`：

```ts
import { bundleHost } from '../engine-host/bundle.ts';
const bundle = await bundleHost(outDir, 'server/src/engine/transport/index.ts', {
  claude: claudeDriverEntry, codex: codexDriverEntry,
});
```

3. 创建 `SandboxHost`：`connect` 由接线方用 A2 组合，`guestInstall` 按引擎类型返回描述，未实现 OS broker 时**不要传 `isolate`**：

```ts
import { createSandboxHost } from './vm/sandbox.ts';
import { createLink, webSocketOverDuplex } from './engine/transport/index.ts';

const sandboxHost = createSandboxHost({
  vm,
  network,                 // I 组 NamespaceNetwork
  machine: machineName,
  bundle,
  connect: nextBridge => createLink({
    reconnectDelayMs: 100,
    handshakeTimeoutMs: 10_000,
    connect: async signal => webSocketOverDuplex(await nextBridge(signal), signal),
  }),
  guestInstall: async type => adapterFor(type).guestInstall(),
  report: message => log.warn(message),
  // isolate: root => broker.isolate(root), // 只有能兑现 IsolatedProject 全部约束时才注入
});
```

4. 与 A1 `RuntimePlacement` 对接：`SandboxOptions.host = sandboxHost`、`paths = vm.paths`、`network`，并且把 A1 默认 `connectSandbox` 换成 H 的 `withSandboxIO(connectSandbox)`，这样 host 侧代发的 `placement.fetch`/`placement.spawn` 可用：

```ts
import { connectSandbox } from './engine/runtime/sandbox.ts';
import { withSandboxIO } from './vm/client.ts';

const sandboxOptions = {
  host: sandboxHost,
  paths: vm.paths,
  network,
  connect: withSandboxIO(connectSandbox),
};
```

- 不接 `withSandboxIO` 时，A1 的 `connectSandbox` 仍能工作，但 `SandboxClient` 缺 `fetch`/`spawn`，`placement.fetch`/`spawn` 会按 A1 约定抛 `EGRESS_BLOCKED`。
- `withSandboxIO` 保留 `connectDriver` 返回的 `driver`，只补充 `fetch`/`spawn`；原先默认的 host 授权/驱动协议无需改动。
- `createLink`/`webSocketOverDuplex`/`acceptWebSocket` 属 A2；H 的 `SandboxOptions.connect(nextBridge)` 只负责每次重拨桥接载体，重拨不会重启沙箱进程或 `sandbox.py`，A2 会话/在途方法继续可用。
- `sandboxSpawn` 的 `child.pid` 是**沙箱内 PID**；`child.kill()` 映射为 `vm.stop` 结束整个进程组（`DriverProcess.stop` 才是等它退出的正式接口），驱动不得用原生 `process.kill` 操作该 PID。
- `sandboxFetch` 在某能力缺失（对端 `UNSUPPORTED`）时映射为 `EGRESS_BLOCKED`；远端 HTTP 失败同样报 `EGRESS_BLOCKED`，取消/链路关闭保留 `CANCELLED`/`TRANSPORT_LOST`。
- `handle.mount(batch)` 在运行中串行补挂；H 先通过 `host.ts` 的 `vm.mountpoints` 做纯校验（guest 语法/系统路径、现有路径逐段 `lstat` 拒绝符号链接，**不创建任何文件**），再由 `sandbox.py mount` 在 pinned root fd 下逐段 `O_NOFOLLOW` 打开、以 `dir_fd` 的 `mkdir`/`open(O_CREAT|O_EXCL|O_NOFOLLOW)` 创建缺失占位目录/普通文件（临时 `setfsuid`/`setfsgid` 为目标 uid/gid，避免在 bwrap userns 的 root tmpfs 上 EOVERFLOW），最后挂 drvfs、open_tree 克隆 + mount_setattr 固定 nosuid/nodev/ro、setns 后 move_mount。补挂与已有挂载路径完全相同且 host/mode 相同幂等，否则冲突；前缀/子路径重叠拒绝；禁止挂载系统路径（`/usr,/bin,/sbin,/lib,/lib64,/etc,/proc,/dev,/sys,/engine,/cli,/ipc,/start.json,/run` 及它们子路径，正则 `lib(?:64)?`）。
- `openSandbox` 的初始挂载是账号 `AccountSite.mounts`；项目目录由 A1 `placement.mount` 走 `handle.mount` 追加（`isolate` 只对追加且 `drvfs.toGuest(host) === guest` 的目录调用，初始账号挂载不创建宿主只读视图）。
- 未传 `isolate` 时，`openSandbox` 上报：
  `宿主机无法保证只读、禁联网和路径隔离，搜索和 Git 查询将由虚拟机执行`
  同时 `start.accelerate=false`，guard 不把 `/engine/bin` 放进 `PATH`，`serveWrappers` 不监听 `/ipc/read`，VM 内直接执行原生工具；单个项目隔离失败时上报 `项目无法隔离，已回退虚拟机内执行` 并保留此前挂载。**注意**：`guard.py:34` 无条件设置 `USE_BUILTIN_RIPGREP=0`（回退与 isolate 两种模式都设置），使 CLI 使用 PATH 中的 ripgrep（回退时为 `/usr/bin/rg`，加速时为 `/engine/bin/rg`）；本页按现有实现订正，不改变该运行时行为。
- 传入 `isolate` 时 `start.accelerate=true`，guard 设置 `PATH=/engine/bin:...`（`USE_BUILTIN_RIPGREP=0` 同上无条件设置），`serveWrappers` 启动，`serveRead` 仅为已授权且 `projects` 中存在该 guest cwd 的代跑返回帧；未映射 cwd/非法参数/开始前失败返回 `frame(0,0)` 让 wrapper 原生回退，开始输出后失败返回 `frame(3,125)`。

### 目录外 import 清单（第 2 步保留/测试专用）

生产代码：
- `server/src/vm/*.ts` → `../engine/contract.ts`（必须保留：契约类型/EngineFault/fault/Link/VmHost/SandboxHost 等）；`client.ts` 另 `import type { AccountRef } from '@cosyee/shared'`（类型保留）；`install.ts` → `semver`（server 已有依赖，保留）。
- `engine-host/host.ts` → `../server/src/engine/contract.ts`、`ws`（保留；`ws` 由 esbuild 打进 bundle，运行时不依赖 VM 外部 node_modules）；`process.ts`/`ports.ts` → `../server/src/engine/contract.ts`；`bundle.ts` → `esbuild`（构建期依赖，保留在构建环境）；Python：`guard.py` → `seccomp`（VM provision 安装 `python3-seccomp`，保留）；`sandbox.py`/`wrapper.py` 仅 stdlib，但 `sandbox.py` 运行期调用 VM 中 `nft`（provision 安装 `nftables`）与 `nsenter`（`iproute2`）。
- 未引入除 `@cosyee/shared`/`semver`/`ws`/`esbuild` 外的生产依赖；未把驱动适配器代码静态 import 进宿主。

测试专用：
- `server/src/vm/testkit.ts`、`wsl.integration.test.ts`、`client.test.ts` → `../engine/transport/index.ts`（A2，仅测试组合链路）。
- `wsl.integration.test.ts` → `../engine/runtime/sandbox.ts`（A1 `connectSandbox`，验证真实对接）。
- `engine-host.test.ts` → `../../../engine-host/{bundle,host,ports}`；`wsl.integration.test.ts` → `../../../engine-host/bundle.ts`；`client.test.ts:7` → `../../../engine-host/process.ts`（server 测试直接引用 engine-host；`engine-host/` 目前不在 `server/tsconfig.json` include 中，但被测试 import 后 tsc 会一并检查；`engine-host` 独立 tsc 命令见下）。
- 第 2 步若把 `engine-host` 移入独立包，以上测试 import 路径与 `bundleHost` 的 transport/driver 路径需要随构建配置调整；生产代码不依赖测试专用 import。H 的 `server/src/vm` 目前也尚未被现有生产入口引用，需接线组把 `createVmHost/createSandboxHost/withSandboxIO` 注入 A/B/I 层。

## 验证结果

### 单元测试

```powershell
cd server
npx vitest run src/vm
```

结果：**7 passed / 1 skipped 文件；56 passed / 9 skipped 测试**（连续 3 轮通过；`wsl.integration.test.ts` 默认 8 个跳过；`engine-host.test.ts` 的 `serveWrappers` 在 Windows 跳 1 个，由 WSL 集成覆盖）。覆盖：
- `paths`：盘符/UNC/相对/设备名/尾点/非法字符/往返；
- `vm`：专用名称白名单、非 win32 `UNSUPPORTED`、未启动拒绝 exec/spawn、未拥有发行版不 terminate；
- `install`：`checkInstall` 畸形/不安全描述、Node 版本、`installCli` 哈希目录与降权脚本、`deployHost` 逐文件哈希/幂等/失败清理；
- `readonly`：git/rg 参数白名单（含合法路径位置参数）、外部配置/越界/危险选项/junction/硬链接/联接点拒绝、`serveRead` 24 KiB 分块/回退 frame0/已开始失败 125/取消释放/并发 4 限制；
- `sandbox`：`prepare`（独立文件命中 `/lib,/lib/x,/lib64,/lib64/x` 预留路径规则、`create:true` 失败与批量初始挂载失败回滚新建宿主目录）、`bridgeFactory` 多次拨号/取消/退出/缺少流、`loopback` 白名单（第二个真实监听端口验证绕过会被测出）/64 连接限制、无 loopback 不崩、netns 路径正反例（`/proc/<pid>/ns/net`、`/run/netns/<name>` 与 `/var/run`、`/proc/self`、`..` 等拒绝）、同 netns 并发槽位分配/关闭复用、同一 netns 的 `/run/netns/x` 与 `/proc/<pid>/ns/net` 写法按 VM 侧 inode 共享槽位、`openSandbox` 启动参数（动态 uid/gid/loopbackAddress）/补挂幂等与冲突/网络隔离错误/失败关闭、`isolate` 加速与回退、`createSandboxHost` 复用/CONFLICT/失败遗忘/关闭重开；
- `client`：A2 内存链路下流式 GET/POST、重复 set-cookie、重定向/URL、分块/背压/取消、错误/缺能力映射、进程 stdin/stdout/stderr/cwd/env/退出码/极快退出事件/延迟开流不丢 stdout/stop/链路关闭、`withSandboxIO`；
- `engine-host`：`bindDriver` 方法代理/事件/重复启动/关闭/清理、依赖清单越界/缺失/排序、真实 esbuild bundleHost、`listenLoopback` 默认/指定回环地址、`sandbox.py` 的 `guest_parts` 与 `target` setfsuid/setfsgid 校验。

### 类型检查

```powershell
cd <仓库根>
npx tsc -p server/tsconfig.json --noEmit
npx tsc --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --strict --esModuleInterop --skipLibCheck --resolveJsonModule --isolatedModules --allowImportingTsExtensions --types node engine-host/host.ts engine-host/bundle.ts engine-host/process.ts engine-host/ports.ts
```

结果：两条命令均退出 0（本轮开始前全仓曾有一个组外 fixture 错误，现已不存在；未修改本组之外文件）。

Python 语法检查（生成的 `engine-host/__pycache__` 已在检查后清理）：

```powershell
cd <仓库根>
python -m py_compile engine-host/sandbox.py engine-host/guard.py engine-host/wrapper.py
```

结果：退出 0。

### 真实 WSL2 集成（专用测试发行版）

测试只使用 `cosyee-engine-test-h-<编号>`，测试内创建的自用 netns `h-it-*`、临时目录 `<虚拟机目录>/h-it-*`、假 CLI 与部署宿主目录在 beforeAll 创建、afterAll 清理；集成测试 afterAll 调用 `vm.stop()`（只 `wsl --terminate` 自己的发行版），结束后另行 `wsl --terminate cosyee-engine-test-h-<编号>`。

```powershell
cd server
$env:COSYEE_ENGINE_WSL = '1'
$env:COSYEE_ENGINE_VM_DIR = '<虚拟机目录>'
$env:COSYEE_ENGINE_WSL_DISTRO = 'cosyee-engine-test-h-<编号>'
npx vitest run src/vm/wsl.integration.test.ts --testTimeout=180000
```

无性能环境变量时（最终代码）：**7 passed / 1 skipped；41.04s**。验证内容：
1. 真实沙箱启动：bwrap+userns+setpriv 动态 uid/gid+seccomp；`probe` 检查 uid（1001..1253 且非固定 1000）、HOME、env/unset、`cli`、平台；drvfs `stat` 属主为动态 uid:gid；`owner` 为 `[pid, mnt_ino, uid, gid]`；驱动 `models`/`inventory`/`start`/`prompt`/事件、反调 `host.call/api/callTool`、`driver.fetch` 与 A1 `withSandboxIO(connectSandbox)`；Windows 宿主回环 HTTP 同号端口经 VM nft DNAT→`listenLoopback(127.0.0.X)`→`vm.loopback`→宿主 `loopback` 双向转发（GET/POST/流式响应/缺回环端口 `EGRESS_BLOCKED`）；`client.spawn` stdin/stdout/stderr/cwd/env/uid；`/storage` 读写回宿主；休眠进程 `stop` 杀进程组；`handle.mount` 运行中补挂项目（之前不可见、之后共享读写、重复幂等、冲突/系统路径拒绝）；销毁当前底层承载触发 A2 重拨，`/run/engine/*/owner` 不变、会话 prompt 与 fetch 继续；`driver.dispose + handle.close` 后 `/run/engine` 无残留、无 `sandbox.py`/`host.mjs` 进程。
2. 两账号沙箱挂载隔离：各自 `/storage` 只读到自己账号标记，无法读取对方宿主目录（以及重复 5 轮 fast cat 输出完整性）。
3. S3 回退：无 `isolate` 时有固定回退上报；PATH 不含 `/engine/bin`（`/cli/bin:/usr/local/bin:/usr/bin:/bin`），`USE_BUILTIN_RIPGREP=0`，`/ipc/read` 不存在；VM 原生 `/usr/bin/git status --porcelain=v1` 与 `/usr/bin/rg -n` 正常输出。
4. 加速 + 测试专用假 `isolate`：`PATH=/engine/bin:...`、`/ipc/read` socket 存在、`/engine/bin/{git,rg}` 可执行；wrapper 经 `/ipc/read`→`serveWrappers`→`vm.read`→假 `IsolatedProject` 输出 30,000 字节（验证 24 KiB 分块）、git status 代跑输出、未映射 cwd 返回 frame 0 并由 wrapper 原生回退执行 VM 内 `rg`；release/close 计数正确。此假 `isolate` 仅验证协议链路，**不是**系统级只读/禁联网隔离，不能作为生产 broker 使用。
5. mountpoints 预检与补挂符号链接负向：沙箱内 `/home/self/escape-link -> /storage`；`vm.mountpoints` 对 `/lib,/lib/x,/lib64,/lib64/x` 与符号链接路径返回 `INVALID_ARGUMENT`；直接调用 `sandbox.py mount` 绕过预检仍因 `O_NOFOLLOW|O_DIRECTORY` 失败；`handle.mount` 拒绝并关闭沙箱，宿主 `accountA/should-not-exist` 未创建。
6. seccomp 标志：沙箱内 Python 对 8 个 `CLONE_NEW*`（含 `CLONE_NEWTIME 0x80`、`CLONE_NEWCGROUP 0x2000000`）逐一 `unshare(flag)`、`clone(flag|SIGCHLD)`、`clone(flag|CLONE_THREAD|SIGCHLD)`，全部返回 `-1/EPERM`；非法组合探针在无对应规则时会变为 `EINVAL`，可测出漏掉任一 clone 规则。
7. 同 Namespace 同端口双沙箱：两沙箱均在 `127.0.0.1:<同一端口>` 访问宿主 HTTP（nft DNAT 到各自 `127.0.0.X`），无 `EADDRINUSE`；各自 uid/drvfs 属主不同；`owner` 记录两 uid；nft 规则含各自 `h_sb_<uid>` 表、DNAT 与 `reject with tcp reset`；A 直连 B 地址、B 直连 A 地址均被拒绝；`handle.close` 后表被清理。

### 性能（S3 回退实测）

本轮复验实测：沙箱启动 P50 1355ms / P95 1457ms（不含首次发行版准备）；事件额外延迟 P50 0ms / P95 1ms（100 条，真实 WSL + bridge + WebSocket）。

以下为历史 S3 回退数据（宿主 rg 路径需 `COSYEE_HOST_RG`，本轮未重采样）：

命令（在集成测试基础上加性能开关与宿主 rg 路径；宿主 rg 取自本机 VS Code 自带 ripgrep，仅执行不修改）：

```powershell
$env:COSYEE_ENGINE_WSL = '1'
$env:COSYEE_ENGINE_VM_DIR = '<虚拟机目录>'
$env:COSYEE_ENGINE_WSL_DISTRO = 'cosyee-engine-test-h-<编号>'
$env:COSYEE_ENGINE_WSL_PERF = '1'
$env:COSYEE_HOST_RG = '<本机 rg.exe 路径>'
npx vitest run src/vm/wsl.integration.test.ts --testTimeout=300000
```

此前代码全量执行（含性能测试，本轮新增 3 个集成用例之前）：**5 passed；50.85s**。下表宿主/VM 性能数据本轮未重采样（本机未配置 `COSYEE_HOST_RG`）；性能基准代码未改，但 `source()` 的 uid/gid 已从固定 1000 改为动态槽位（1001..1253），下表为历史测量结果，复测时应重跑本节命令。

口径：自建临时仓库 1,600 个文件（40 目录×40 文件，20 个命中 `needle`），宿主 git 2.53.0.windows.2 / ripgrep 15.0.0，VM 内 git 2.43.0 / ripgrep 14.1.0；`git status --porcelain=v1`（两端 `GIT_OPTIONAL_LOCKS=0`）与 `rg -l --no-config --hidden -g !.git -g !node_modules --path-separator / needle .`；每项预热 1 次后采样 7 次，P50 取中位数、P95 取最近秩（7 个样本即最大值）；VM 侧经由沙箱 `client.spawn` 计数，**含桥接/进程协议耗时**，宿主侧直接 `execFile`；drvfs 默认参数、历史测量时 `source()` 挂载 uid=1000（现为动态 uid/gid 1001..1253）；同一 Windows 宿主与 WSL2 内核 6.18.33.2，仅比较热运行，未计沙箱创建和冷启动；不能证明真实宿主隔离代理的加速效果。

| 操作 | 宿主 P50 / P95 (ms) | VM 原生 P50 / P95 (ms) | P50 / P95 倍数 |
|---|---:|---:|---:|
| `git status --porcelain=v1` | 46.09 / 105.54 | 3134.93 / 3153.61 | 68.02× / 29.88× |
| `rg -l ... needle .` | 36.77 / 38.02 | 530.29 / 545.42 | 14.42× / 14.35× |

另一次单独性能运行（同口径）：git 宿主 41.30 / 49.42 ms vs VM 3130.99 / 3156.50 ms（75.81× / 63.87×）；rg 宿主 51.50 / 87.10 ms vs VM 522.89 / 541.46 ms（10.15× / 6.22×）。两次均远超 3× 报告线；宿主 `P95` 有后台负载尖峰。结论与 research/13-vm-spike-s3 一致：没有系统级只读/禁联网宿主限制进程时只能回退 VM 原生并报告超线；S3 研究中受控宿主代理曾做到搜索 1.45×/枚举 1.65×/status 1.38×，但那需要 OS 级 broker 与额外安全评审，不能由 H 在应用层自证隔离。

## 本轮关键修复/变动（文件级）

- `server/src/vm/sandbox.ts`：预留路径正则改为 `lib(?:64)?` 覆盖 `/lib`、`/lib64` 及子路径（:77）；`prepareTracked` 跟踪本次 `create:true` 新建目录并在失败时逆序 `rmdir` 回滚（:74-117），初始挂载用 `Promise.allSettled` 在任一失败/冲突时回滚全部本次新建目录（:193-205）；netns 路径收紧为 `/proc/<pid>/ns/net` 或 `/run/netns/<name>` 并拒绝 `.`/`..`（:177-179）；槽位按 VM 侧 `stat -Lc %i` 取得的 netns inode 做 key（:36-42,:180,:191,:208），同一 netns 的 `/run/netns/x` 与 `/proc/<pid>/ns/net` 不会分到两个槽位；槽位分配器（1..253→uid/gid 1001..1253、`127.0.0.(slot+1)`，:33-66），启动参数写 `uid/gid/loopbackAddress`（:208-215），`close()` 与启动失败路径释放槽位（:185-238,327-331）；`handle.mount` 预检后由 sandbox.py 安全创建、失败/冲突回滚本次新建宿主目录（:269-319）；loopback 白名单/64 连接检查（:153-166）；`createSandboxHost` 失败统一 `ENGINE_UNAVAILABLE`（既有逻辑保留）。
- `server/src/vm/vm.ts`：provision 增加 `nftables`（:45）；stale `engine-owner` 内容一致重试与 marker 写入（:137-142）；`/run/engine` 711（:165）；spawn 包装脚本保存 pid 路径并在退出时清 pid 文件（:206）；stop 脚本对已退出/已清文件安全早退并清理 pid 文件（:220-225）。
- `server/src/vm/client.ts`：对端 `UNSUPPORTED` 映射为 `EGRESS_BLOCKED`（:15-17,84,156）；`sandboxSpawn` 退出事件在返回后通过 `setImmediate` 派发，避免极快退出丢 `exit`/`close`（:126,150）。
- `server/src/vm/install.ts`：`checkInstall` 对象/字段类型与未知 kind 校验（:9-24）。
- `server/src/vm/readonly.ts`：`readCommand` 原始对象校验与 cwd 严格化（:44-50）；git 位置路径参数支持并保持白名单/覆盖顺序（:60-79）；`serveRead` 流已销毁时不写帧（:191）。
- `engine-host/process.ts`：`vm.spawn` 先打开三条传输流再启动子进程（修复快速退出直接丢 stdout 的真实竞态，:56-96）；`vm.fetch` 取消/失败映射（:97 起）。
- `engine-host/host.ts`：`start` 失败清理；`vm.mountpoints` 改为纯校验（预留路径正则 `lib(?:64)?`、逐段 `lstat` 拒绝符号链接，不创建任何目录/文件，:94-128）；`listenLoopback` 使用 `spec.loopbackAddress`（:80）；`/start.json` 校验 uid/gid/loopbackAddress（:144-148）。
- `engine-host/sandbox.py`：`source()` 动态 `uid/gid`（:40-48）；`guest_parts()` 校验并复用 `lib`/`lib64` 预留路径（:58-67）；`target()` 在 pinned root fd 下用 `dir_fd` 逐段 `O_NOFOLLOW|O_DIRECTORY`/`O_PATH` 打开，缺失目录用 `os.mkdir(...,dir_fd=)`、普通文件用 `open(O_CREAT|O_EXCL|O_NOFOLLOW,dir_fd=)` 创建，临时 `setfsuid/setfsgid` 为目标 uid/gid（避免 bwrap userns root tmpfs EOVERFLOW）并拒绝符号链接（:70-125）；设置后按返回值再调用一次确认生效，`os.dup(root)` 在 try 内，finally 以同样方式确认恢复并失败抛错使入口非 0 退出；模块主体收进 `if __name__ == "__main__"` 且 libc 初始化按平台保护以便宿主 Python 单测导入（:20-29,312 起）；`attach()` 读取 owner 四元组 `[pid,mnt_ino,uid,gid]` 并传 uid/gid（:128-150）；nft helper/规则安装/清理 `h_sb_<uid>`（:153-192）；`launch()` 校验 `/start.json` 的 uid/gid/address/ports、动态 chown/passwd/setpriv、launch 前装规则、SO_PEERCRED 校验 peer uid、owner 写四元组、finally 清理规则（:195-280）；`bridge()` 按 owner uid/pid 校验（:282-306）。
- `engine-host/guard.py`：先从 `/start.json` 读取并校验动态 uid/gid 与 no_new_privs（:9-16）；clone 拒绝 flags 加 `CLONE_NEWTIME 0x80` 与 `CLONE_NEWCGROUP 0x2000000`（:25）；`USE_BUILTIN_RIPGREP=0` 无条件设置（:34），PATH 按 accelerate 设置（:33）。
- `engine-host/bundle.ts`：banner 别名改为 `__cosyeeCreateRequire`，避免 esbuild 生成的 `__create` 标识符冲突（:40）。
- 测试：`sandbox.test.ts` 增加独立文件留存路径用例与具体错误断言、prepare/初始挂载回滚、真实第二监听端口的白名单失败检测、netns 正反例、并发槽位分配/释放、同一 netns 两种写法按 inode 共享槽位；`engine-host.test.ts` 增加指定回环地址监听与 `sandbox.py` 的 `guest_parts`/setfsuid/setfsgid 校验 Python 单测；`wsl.integration.test.ts` 更新动态 uid/owner/统计并增加符号链接补挂负向、8 个 CLONE_NEW* 探针、同 netns 同端口双沙箱与跨 uid 拒绝/规则清理用例。

## 契约问题清单（需主代理/接线方确认）

1. **内部协议未入契约**：`driver.init`/`driver.start`/`session.*`/`driver.event`、`host.callTool/api/call`（A1 已拥有 handler）、`vm.spawn`/`vm.stop`/`vm.exit.*`/`vm.fetch`/`vm.read`/`vm.loopback`/`vm.mountpoints`、流命名约定（`vm.<id>.{stdin,stdout,stderr,request,response}`）、`!BI` 帧格式与 24 KiB 分块均为 H/A1/A2 之间的内部协议，不在 `contract.ts`。请确认第 2 步是否保持内部或提升为正式契约；提升前修改须两侧同步。
2. **A2 类型未入契约**：`LinkOptions.connect`、`AcceptingLink.accept`、`createLink` 重载、`webSocketOverDuplex` 不在 `contract.ts`；H 接线必须 import A2 `transport/index.ts`。`Link` 仅暴露调用/事件/流，不表达“可重拨桥工厂”的语义。
3. **`SandboxOptions.connect` 同名不同层**：A1 的 `runtime/sandbox.ts` `SandboxOptions.connect(link,host,ref,install)` 与 H 的 `sandbox.ts` `SandboxOptions.connect(nextBridge): Link` 同名；接线必须用 `withSandboxIO(connectSandbox)` 显式组合，不能直接把 A1 connect 传给 H 或反之。
4. **`SandboxHandle` 仅暴露 `link`**：A1 只能经连接协议创建驱动和会话；没有健康检查、驱动状态、sandbox 内部 id、实例指标或重连计数。断线时 A1 通过 `link.onState('closed')` 才知道永久关闭；重拨中点对点会话继续依赖 A2。
5. **`VmHost` 资产与平台**：契约不含 rootfs/node 资产路径、`python` 工具、磁盘归属/路径约定；H 用 `WslOptions` 局部扩展，并要求磁盘目录存在内容等于发行版名的 `engine-owner`。生产接线需把固定摘要资产部署到约定的本地路径；macOS vfkit 仅返回 UNSUPPORTED。
6. **`NamespaceNetwork` 生命周期**：契约只有 `ensure/state/onState`，不含创建/删除 netns 或列出命名空间；H 只接受 `/proc/<正整数 pid>/ns/net`（如 `/proc/4242/ns/net`）或 `/run/netns/<name>`（`[a-zA-Z0-9_.-]+`，拒绝 `.`/`..` 段），裸名字回退为 `/run/netns/<name>`；拒绝 `/var/run/...`、`/proc/self/...`、`/run/其他路径` 与超出范围的路径。I 组/接线必须提供已存在的 netns；测试由自建 netns mock 提供。
7. **同 Namespace 多沙箱 loopback 端口冲突（已定案并实现）**：`server/src/vm/sandbox.ts` 按 netns 维护 1..253 槽位：`uid=gid=1000+slot`（1001..1253）、`loopbackAddress=127.0.0.(slot+1)`（127.0.0.2..254）；`host.ts` 的 `listenLoopback` 在该沙箱地址监听 `site.loopback` 端口，因此同 Namespace 同端口可并存、不会 `EADDRINUSE`。`sandbox.py launch` 在目标 netns 安装独立 nft 表 `h_sb_<uid>`：`out_nat`（priority dstnat）为每个端口加 `meta skuid <uid> ip daddr 127.0.0.1 tcp dport <p> dnat to <address>:<p>`；`out_filter`（priority filter）为每个端口加 `ip daddr <address> meta skuid != <uid> tcp dport <p> reject with tcp reset`，使工作负载经 `127.0.0.1:<p>` 命中自己 host.ts 监听器，同时禁止其他 uid 直连该监听地址。规则随 `close()`/启动失败在 finally 删除；启动时会先删除同槽位遗留表以覆盖异常退出残留；槽位不足（253 个活跃沙箱）报 `ENGINE_UNAVAILABLE`。内核/工具能力已在测试发行版实测（内核 6.18.33.2-microsoft-standard-WSL2、nftables v1.0.9：uid 1001 经 127.0.0.1:18080 DNAT 到 127.0.0.2 成功、uid 1002/1003 直连 127.0.0.2 及 uid 1002 经 127.0.0.1 均被拒），`vm.ts provision` 已加入 `nftables`。与 I 组关系：H 只在本 Namespace 自己的 netns 内建独立 nft 表，匹配条件限定 `skuid`/`daddr`/`dport`，不改 I 组的 lo/TUN/路由、也不使用 I 组表名；I 组 `network.reset()/close()` 删除/重建 netns 时旧 nft 表随 netns 消失，新 netns 由下一次 `sandbox.py launch` 重建规则；`switch`/网关进程重启若保留同一 netns，H 的规则继续有效；接线方删除 netns 前应关闭该 Namespace 的沙箱，重建新 netns 后重新 `open` 沙箱即可自动重装规则，无需迁移旧表。
8. **S3 `IsolatedProject`/broker 缺口**：`IsolatedProject` 与 `ReadCommand` 是 H 局部接口，不在契约；真实 OS 级只读、禁联网、固定无链接视图的 Windows 宿主 broker 尚未实现，且 `serveRead` 对每次 acquire 的视图要求（固定根、禁止链接/硬链接、配置限制）需要 broker 兑现。请主代理/用户确认是否将 `IsolatedProject` 提升为契约、由谁在第 2 步实现 broker；在此之前 `isolate` 必须省略并回退上报。
9. **`AccountSite.loopback` 动态性**：可选字段已按 `?? []` 处理；端口列表在 open 时冻结，不支持运行中增删或端口重映射；最多 64 个唯一端口；宿主侧 `loopback()`（`sandbox.ts:156`）按**单沙箱合计**最多 64 条并发 `vm.loopback` 转发连接，VM 内 `ports.ts:13` 的 `listen()` 对**每端口**最多 64 个连接；`handle.mount` 最多 256 个挂载。若网关端口动态分配需重启沙箱或扩展契约。
10. **`GuestInstall` 安装细节**：npm/archive 仅支持单 bin（archive 从 tar 中按 basename 找唯一普通文件，不保留目录前缀）；npm 用 `--ignore-scripts`；`version` 需为精确 semver（`semver.valid`），`node` 可传范围；`installCli` 的 curl/npm 需要 VM 安装期网络，实际安装路径未在离线测试发行版验证（测试预置了假 CLI 并让安装脚本幂等早退）。
11. **`DriverProcess`/`DriverContext` 语义**：VM 代理返回的 `DriverProcess.child` 是 EventEmitter 模拟的 ChildProcess，`pid` 为沙箱内 PID，`kill()` 映射到 `vm.stop`，没有宿主原生信号；`DriverContext.spawn` 必须在拿到 child 后同步挂接 stdout/stderr（process.ts 已保证 VM 侧 `vm.spawn` 先开流再启动）。`DriverContext.fetch` 是 VM 内 `globalThis.fetch` 直接使用（`host.ts:84`），不是宿主 fetch，也**不是**由 host.ts 拦截回环/出口：回环 `127.0.0.1:<loopback 端口>` 由该沙箱的 nft DNAT 到 `127.0.0.X`、VM 内 `listenLoopback` 接收后经 `vm.loopback` 转到宿主 `loopback()`，出口流量由 I 组 netns/网关处理；宿主侧 `Placement.fetch` 走 `sandboxFetch`。请确认驱动作者对 `child.kill`/`pid` 的预期。
12. **`SandboxMount` 能力**：无卸载/更新/重挂 API（只增），无只读视图切换，无 guest 路径重映射（`prepare` 要求 `drvfs.toGuest(host)` 对项目 isolate 才生效）；文件挂载由 `sandbox.py target()` 在 pinned root fd 下用 `dir_fd` 创建空白占位普通文件（`O_CREAT|O_EXCL|O_NOFOLLOW`）后 move_mount，`host.ts` 只做无副作用预检；若驱动依赖多级别名/Claude history 目录（当前 `projectMounts` 路径），需保证不与已有挂载前缀重叠。初始账号挂载不做宿主 `isolate` 授权。
13. **`engine-host` 构建与类型位置**：`engine-host/` 不在 server tsconfig/package scripts；H 只能在测试中引用；接线需要把 `bundleHost` 加入构建步骤并提供 esbuild（构建期）；`ws` 需随 bundle 打包或保证部署环境有依赖。当前 `dependencies()` 禁止的路径正则包含 `workspaces|sessions|sqlite|node:sqlite|claude/manager|delegate/jobs|server/src/proxy/`，新增宿主依赖时需复核清单策略。
14. **`host.ts serve` 的启动/重试边界与 WebSocket authorize 接受风险**：`/start.json` 路径硬编码在 VM 根；`driver.init` 只允许一次（已初始化或类型/机器/安装版本/命令不匹配均 `CONFLICT`）；若 `start()` 失败 `initialized` 不重置；`serveWrappers` 只在 `accelerate=true` 启动。**接受风险**：`host.ts:171` 仍以 `acceptWebSocket(link, socket, () => true)` 接受 WebSocket，不做令牌级鉴权，前提必须同时满足：(a) 该 WSL 发行版专用于本引擎沙箱，不运行其他不可信进程，且没有以 VM root/宿主挂载命名空间权限运行的非沙箱用户负载；(b) 所有工作负载都在 bwrap+userns+seccomp 沙箱内，无法列出或访问不被绑定进沙箱的 `/run`/`/ipc` 路径；sandbox.py 在发出 `OK`/初始化驱动前把 `/ipc/host` 移到 root 控制的 `/run/engine/<id>/host`，桥进程只在 VM root 侧连接该 Unix socket，并校验 `SO_PEERCRED` 的 `uid == owner[2]` 与 `pid == owner[0]`；(c) 跨机/远程连接只走 A2 已鉴权链路，不把该 VM 内 Unix socket 直接暴露给其他主机或用户；(d) `network`/发行版管理边界不被其他组或用户共享。若任一前提失效（共享发行版、不可信 root 进程、socket 被 bind mount/网络暴露、跨机直连、A2 `authorize` 关闭、任意非认证桥可连 `/run/engine/<id>/host`），**必须**启用按沙箱的随机令牌/密钥并在 `serve` 的 `acceptWebSocket` `authorize` 回调中校验（同时由 sandbox.py 生成/传递并限制可读性）后才能继续使用；当前 `() => true` 不是跨机/共享宿主的安全鉴权。
15. **只读代跑命令覆盖限制**：`readCommand` 只允许 `rg` 固定 flags 与 `git status/diff` 限定 flags；路径段不允许以 `.` 开头（如 `.env` 会被拒绝并回退原生），`git` 仅接受 `status/diff`，`GIT_*` 环境由 `ReadCommand.env` 决定但要求宿主 executor 用该环境构造子进程（不能继承宿主 env）；`checkView` 依赖 broker 冻结视图，未逐项校验 `.git/index`/refs/HEAD 等（由冻结/只读 broker 保证）；若未来放开更多只读命令需扩展白名单与测试。
16. **`sandbox.py` trusted root 的进程/路径边界**：`/run/engine` 为 711、每个 sandbox `run/<id>` 为 711、`owner` 文件为 `[pid, mnt_ino, uid, gid]`，可被能猜测 UUID 的同 uid 进程读取（UUID 随机、沙箱内无法列出）；bwrap root tmpfs 由动态 uid 拥有，工作负载可在 `/`、`/home/self`、`/tmp` 内创建条目；动态补挂的 `vm.mountpoints` 只做无副作用预检（逐段 `lstat` 拒绝符号链接），真正创建在 `sandbox.py target()` 中：从 pinned root fd 逐段用 `dir_fd` 打开现有组件（`O_PATH|O_NOFOLLOW`、目录 `O_DIRECTORY`），缺失目录用 `os.mkdir(...,dir_fd=)`、缺失普通文件用 `open(O_CREAT|O_EXCL|O_NOFOLLOW,dir_fd=)` 创建，期间临时 `setfsuid/setfsgid` 为沙箱 uid/gid，符号链接替换会 fail closed，因此不存在“host.ts 路径创建后再被工作负载替换”的 TOCTOU 窗口；当前仍属于同 uid 沙箱内防误用与单发行版边界，不是跨恶意 root/跨发行版的隔离（宿主外部访问需依赖 WSL 发行版与根权限边界）。

## 未测项

- 真实 Claude / Codex / CodeBuddy 等适配器 CLI 与真实登录态、真实 token 流转（本组只用假驱动和假 CLI；集成测试无凭据、无外网）。
- 真实 mihomo 网关/TUN 与 I 组网络命名空间策略、真实 HTTPS 出口、代理规则/防泄漏；测试仅覆盖自建 netns 的 loopback 转发与地址校验。
- macOS vfkit / 非 WSL2 虚拟机；`createVmHost(..., 'darwin')` 只验证返回 UNSUPPORTED。
- 从零 WSL 安装/导入路径：`prepareImage` 的 Windows Python 预处理、`wsl --import`、`provision` apt 安装、真实 Node tar 安装（本轮复用已导入测试发行版，`vm.ensure()` 只走校验/运行路径；旧 `engine-owner` 重试逻辑未在真实中断导入上复现）。
- 真实 `installCli` 的 npm 下载/`curl` 归档下载与 `setpriv` 下的安装结果（测试发行版预创建了假 CLI，让脚本幂等早退；`deployHost` 真实执行）；真实 apt/npm 网络条件与失败恢复。
- 系统级只读/禁联网宿主 broker 与真实 `IsolatedProject`（仅用单元假实现和真实 WSL 假隔离验证 wrapper/分块协议；假实现不是安全隔离）。
- 文件挂载（`file: true`）的真实 WSL 端到端：集成覆盖目录占位与符号链接负向，但未在集成测试验证真实文件占位的 drvfs 单文件绑定/只读与替换。
- 同 Namespace 超过 2 个并发沙箱/槽位耗尽（253）压力、同一账号并发开启（不同 key）、多 Namespace 同时沙箱的并发压力；多驱动并发会话/大量流控窗口/长时间稳定性；真实 I 组 gateway/mihomo 同 netns 与 H nft/路由组合联调（当前仅在自建 netns 验证 nft 规则与跨 uid 拒绝）。
- 跨机 WSS/A2 远程链路鉴权、断线超过缓冲上限/重连耗尽、链路上限满载；真实远端 `acceptWebSocket` 鉴权（当前 host.ts `() => true` 的接受风险前提与失效条件见契约问题 #14）。
- 驱动 `DriverSession` 全部 14 个可选方法、`DriverContext.spawn` 的额外 mounts 拒绝分支的真实路径（部分有单元覆盖）；真实 `host.ts serve` 在 `/start.json` 恶意输入/驱动 factory 缺失/签名不符等负向路径；`vm.exec` 超时/取消/8MiB 输出截断的真实行为。
- Windows 上 `engine-host.test.ts` 的 `serveWrappers` 单测被跳过（Unix socket 路径），其协议由真实 WSL 集成 wrapper 用例覆盖；宿主 rg/VS Code 二进制仅用于性能测量，未作为产品依赖验证。

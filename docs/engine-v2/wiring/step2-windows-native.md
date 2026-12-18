# 第 2 步 W1　Windows 宿主原生组件

## 接线边界

Windows x64 直连宿主在首次需要进程托管时调用 `loadWindowsNative(): unknown`，把结果交给 `createWindowsSpawn`。预取消检查在调用前完成。W1 只提供加载器和发布资源，生产入口、托管工厂和 VM 驱动不在本包改动范围。启动失败时由宿主报告不可用，禁止退回未托管启动。

- `server/src/engine/runtime/windowsNative.ts` 以 `import.meta.url` 定位。只有源码路径 `server/src/engine/runtime/windowsNative.ts` 允许先查 server、再查仓库根的 `node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node`。普通根目录 `npm ci` 需保留平台可选依赖。
- 独立包与桌面后端只读 `server.mjs` 同级的 `windows-native/koffi.node`。桌面现有 extraResources 将整个 `dist/server` 复制到 asar 外。无需 npm、自安装、网络、CLI 搜索或环境变量。独立的 `engine-host/` 不带宿主组件。
- 导入模块不读原生件。首次调用检查平台、文件大小和 SHA-256，再用绝对路径加载，核对版本及 `load`、`address`。失败包含原因，不缓存。成功后复用同一个对象。当前仅支持 win32-x64。

## 构建和升级

`server/scripts/bundle.mjs` 和 `desktop/scripts/build.mjs` 共用 `server/scripts/windowsNative.ts`，桌面 `--main-only` 不重打后端。[Koffi 3.x](https://koffi.dev/migration) 将预编译件拆为平台可选包。锁定主包 `koffi@3.5.1`，直接使用平台包原生入口，避免 JS 包装层的动态查找。

1. 本地存在 Windows 文件就校验它，篡改时立即失败。缺件时构建机从根锁文件核对版本、官方 npm URL 与 SHA-512，拒绝重定向，限时 30 秒、上限 2 MiB。仅在归档摘要匹配后使用开发依赖 `tar` 从内存取指定的普通文件。非 Windows 构建机需能访问官方 npm registry。
2. 两条路径都核对原生文件 SHA-256，校验并复制主包原版 MIT `LICENSE.txt`。输出目录 `windows-native/` 只有这两个文件，共 1,521,757 字节。构建不执行归档脚本。
3. 升级时同步核对根锁、平台包路径、原生文件大小与摘要、许可摘要和窄接口。重跑下列测试并复核 `engine-host/dependencies.json`，不得出现 koffi、宿主加载器或 `.node`。

## 定向复验

- `server/src/engine/runtime/windowsNative.test.ts` 模拟文件和模块边界，覆盖懒加载、平台、开发与发布定位、缺件、截断、同尺寸篡改、ABI 和缓存。非 Windows 不加载原生件。
- `server/scripts/windowsNative.test.ts` 覆盖锁、下载失败、归档限额、摘要、条目和许可。Windows x64 已装平台包时额外验证源码及独立 ESM 包的 `GetCurrentProcessId`。VM 检查只运行 `server/src/vm/engine-host.test.ts` 的「打包依赖清单与宿主打包」。
- 下载边界用例强制模拟本地缺件，拦截 `fetch`，核对 `AbortSignal.timeout(30_000)` 返回的信号按原对象传入，且请求失败时保留原错误。HTTP 403 带正文和 HTTP 200 无响应体都要报告包名及状态码。有响应体的空流和 1 字节流进入 SHA-512 校验。
- 用受控流分别按单块和多块送入 2 MiB 减 1 字节、恰好 2 MiB、2 MiB 加 1 字节。前两种测试数据应报「归档 SHA-512 不匹配」，后一种应报「归档过大」。首块恰达上限后再来 1 字节也要拒绝。这组测试离线运行，原生件与许可仍需单独实核。
- 在隔离前缀用 `npm ci --os=linux --cpu=x64 --ignore-scripts` 模拟无 Windows 可选包。独立和桌面构建均放到新临时目录，替换 web 占位文件并禁用清空目录。实际入口只打包，另用加载器作为安全入口验证调用。两边 VM 清单均为 145 项，与改前逐字节一致。未运行真实 Linux CI、Electron、安装程序和引擎服务。

## 首载和复用

Windows x64、Node 24.22.3，每组 25 个新进程交错运行，计时从已导入加载器到首次返回，随后核对当前 PID。每个进程预热 1 万次，再测 100 万次缓存命中。以同版本官方 npm 入口加缓存作对照，目标为首载中位数增量不超过 5 ms，复用低于 100 ns 且无重复读盘。

| 路径 | 首载中位数 ms | 首载 p95 ms | 复用中位数 ns |
| --- | ---: | ---: | ---: |
| 官方入口改前基线 | 8.28 | 10.30 | 5.05 |
| 官方入口同轮对照 | 12.91 | 29.81 | 5.89 |
| 直接加载原生件，未加应用层校验 | 4.17 | 5.47 | 5.97 |
| 开发源码 | 8.64 | 12.49 | 5.95 |
| 独立包安全入口 | 9.35 | 19.40 | 5.95 |
| 桌面包安全入口 | 9.46 | 12.41 | 5.97 |

首载包含一次同步文件读取和哈希。并行负载下，官方入口自身中位数从 8.28 ms 波动到 12.91 ms，独立包有 51.13 ms 单次峰值。对照不包含建 Job、拉起引擎和首字时间，不能据此推断端到端无回退。

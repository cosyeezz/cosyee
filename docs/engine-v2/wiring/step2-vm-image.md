# step2-vm-image：VM 浏览器运行环境按需安装

## 改动范围

- 修改 `server/src/vm/vm.ts`：只在第 9 行重导出 `ensureBrowserRuntime`；`provision`（44-50 行）与 Node 版本标记 `/opt/engine/version`（22、156-166 行）的现有语义不变。
- 新增 `server/src/vm/browserRuntime.ts`：按需安装与完整性探测、Google 官方 apt 源公钥指纹校验、版本标记、并发去重。
- 新增 `server/src/vm/browserRuntime.test.ts`：10 个单测，覆盖验收要求的全部场景与失败语义。
- 新增 `docs/engine-v2/wiring/step2-vm-image.md`：本文件。
- 未修改 `server/src/vm/sandbox.ts`、`server/src/vm/install.ts`、`server/src/browser/**`、`docs/engine-v2/wiring/K.md`。

## 接口

```ts
export interface BrowserRuntimeOptions {
  signal?: AbortSignal;
  /** 仅单测注入；生产使用内置常量。 */
  signingKey?: string;
  signingFingerprint?: string;
}
export function ensureBrowserRuntime(vm: VmHost, options?: BrowserRuntimeOptions): Promise<void>;
```

- 入口从 `server/src/vm/vm.ts` 重导出（`vm.ts:9`），也可直接从 `server/src/vm/browserRuntime.ts` 导入。
- 生产调用 `await ensureBrowserRuntime(vm)`；`options.signal` 会传给每次 `vm.exec`。`signingKey`/`signingFingerprint` 仅为单测注入，生产不要传。
- 同时导出常量与纯辅助函数供测试/文档引用：`browserVersionPath`（`/opt/engine/browser-version`）、`browserSchemeVersion`（`'1'`）、`chromeSigningFingerprint`（`EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796`）、`chromeSigningKey`、`dearmorPublicKey`、`publicKeyFingerprint`。
- 返回值只表示浏览器运行环境已就绪；失败一律抛 `EngineFault`（`ENGINE_UNAVAILABLE`），消息固定且不含底层命令输出或密钥：
  - 指纹不符：`Chrome 安装源公钥指纹不匹配`（在改动机器前拒绝）；
  - 源配置失败：`Chrome 安装源配置失败`；
  - apt 安装失败：`浏览器运行环境安装失败`；
  - 安装后探测失败：`浏览器运行环境安装后校验失败`；
  - 标记写入失败：`浏览器运行环境版本标记写入失败`；
  - 底层普通异常：`浏览器运行环境准备失败`（不透传内部错误文本）。
- 幂等：每次先读 `/opt/engine/browser-version`；标记方案版本等于当前 `browserSchemeVersion` 且探测通过就直接返回（若 Chrome 实际版本与标记不同，只更新标记）；探测失败时只重装浏览器相关部分，不触碰基础包与 Node 版本标记。
- 并发：模块内 `WeakMap<VmHost, Promise<void>>` 让同一 `VmHost` 的并发调用共享同一个在途 Promise，`finally` 中清理；安装脚本内再用 `/run/engine-browser-install.lock` 的 `flock -w 600 9` 串行化 apt，避免跨进程/其他调用方同时安装。删除旧标记也在取得 `flock` 之后执行，避免后到者在等待锁前删掉前一个调用刚写好的标记。
- 半安装安全：安装脚本在取得锁后、apt 之前先删除 `/opt/engine/browser-version`；只有安装后探测成功才原子写回（`mktemp /opt/engine/.browser-version.XXXXXX` + `mv`），失败不会留下「可用」标记。

## 安装方案与探测

- 固定 rootfs 实测为 **Ubuntu 24.04.5 LTS (noble)**（rootfs 资产内 `etc/os-release`）；`/etc/apt/sources.list.d/ubuntu.sources` 含 main/universe/restricted/multiverse。
- 不随 VM 预装，不在 `provision` 中调用。Chrome 通过 Google 官方 apt 源（`https://dl.google.com/linux/chrome/deb/ stable main`）安装 `google-chrome-stable`；项目不分发 Chrome 安装包。
- 公钥：内置 Google 官方公钥块（解析为 1 个 primary public key + 8 个 subkey），导入前在宿主机侧按固定指纹 `EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796` 校验，通过后经 `vm.exec` 的 stdin 写入二进制 keyring `/usr/share/keyrings/google-chrome.gpg`；apt 源文件 `/etc/apt/sources.list.d/google-chrome.list` 使用 `signed-by=/usr/share/keyrings/google-chrome.gpg` 并按 `dpkg --print-architecture` 填 `arch`。公钥不得由源站或调用方在线替换。
- 显式安装包清单（Ubuntu 24.04 包名）：
  - `xvfb`
  - `python3-xlib`
  - `python3-pil`
  - `xdotool`
  - `fonts-liberation`
  - `google-chrome-stable`
  - Chrome 的运行库依赖（含 24.04 的 t64 包名）交给 apt 自动解析；apt 参数为 `--no-install-recommends --reinstall`（重装用于修复探测失败时的缺文件/坏包），`DEBIAN_FRONTEND=noninteractive`，超时 900 秒，安装后 `apt-get clean`，并确保 `/opt/google`、`/opt/google/chrome`、`/opt/google/chrome/chrome` 为 0755（不改变 `chrome-sandbox` 的 setuid 权限）。
- 完整性探测（`probeScript` 内联执行）：
  - `/usr/bin/Xvfb` 存在可执行；
  - `/usr/bin/xdotool` 存在可执行；
  - `/usr/bin/python3 -I -c 'import Xlib, PIL'` 成功；
  - 以非 root 用户 `nobody` 执行 `/opt/google/chrome/chrome --version`，输出含 `Chrome`/`Chromium` 且版本号形如 `x.y.z.w`。使用 `id -u nobody`/`id -g nobody` 并断言 uid 非 0，经 `setpriv --reuid --regid --clear-groups --no-new-privs env -i HOME=/tmp PATH=/usr/bin:/bin` 执行。
  - 使用 `nobody` 而不是 `browser`：`server/src/vm/sandbox.ts` 的 `prepareBrowser`（45-71 行）才负责创建 `browser` 用户与数据目录，本包不改 `sandbox.ts` 也不重复实现；`ensureBrowserRuntime` 在 openBrowser 路径中早于 `prepareBrowser` 调用时也必须能完成探测。`--version` 不需要 `browser` 用户目录；真正启动 Chrome 时仍由 sandbox/bwrap 以 `browser` 用户进入隔离环境。
- 版本标记 `/opt/engine/browser-version`：内容为 `<browserSchemeVersion> <实际 Chrome 版本>`（例如 `1 143.0.7499.146`），与 `/opt/engine/version` 完全独立。修改包清单、安装方式或探测规则时递增 `browserSchemeVersion`，旧标记会触发重装。

## 接线位置

本包不修改 `sandbox.ts`，后续接线在 `openBrowser` 路径上调用：

- 推荐位置：`server/src/vm/sandbox.ts` 的 `openBrowserSandbox`（当前 374 行）内，在 `await vm.ensure()`（384 行）之后、`prepareBrowser`（385 行）和启动 browser 沙箱进程（398 行）之前：
  ```ts
  await ensureBrowserRuntime(options.vm);
  ```
  此时 VM 已在运行、根 netns 可访问 apt/Google 源，浏览器沙箱尚未创建；不需要 `browser` 用户已存在。安装完成后 `prepareBrowser` 再创建用户/数据目录，bwrap 启动的 guest 即可直接使用 `/usr/bin/Xvfb`、`/opt/google/chrome/chrome`、`python3`（Xlib/PIL）与 `xdotool`。
- 等价位置：在 `server/src/browser/vm/manager.ts` 启动流程（284-317 行）的 `prepareNetwork`（291 行）之后、`sandbox.openBrowser`（293 行）之前调用 `await ensureBrowserRuntime(vm)`。不要把调用放进 `vm.ts` 的 `provision`/VM 启动流程，否则会变成每个 VM 预装。
- 启动顺序：`vm.ensure` → `network.ensure` → `prepareNetwork` → `openBrowser`（内部先 `ensureBrowserRuntime`）→ `attachBrowser` → `verify`（`verifyNetwork`）→ `session.start`。**K.md 中旧启动顺序需要同步改成 `prepareNetwork→openBrowser→attachBrowser→verify`**（K.md 当前 22 行与 `manager.ts:284-317` 已体现该顺序；本包只在新文档记录，未改 K.md）。
- 每次打开浏览器都会执行一次轻量的标记读取 + 探测（两次 `vm.exec`，其中一次启动非 root Chrome `--version`），已安装时不会运行 apt；若后续希望进一步降低每开的固定开销，可在调用方按 `VmHost` 缓存成功结果，但需自行承担破坏后不重探的风险。`ensureBrowserRuntime` 本身保持每次幂等探测。

## 测试与实机验证

### 单测

`server/src/vm/browserRuntime.test.ts`（fake `VmHost` 记录命令）覆盖：

| 验收项 | 用例 |
| --- | --- |
| 首次安装 | 首次调用安装浏览器运行环境并写入含方案版本与 Chrome 版本的标记 |
| 已装且探测通过跳过 | 已安装且探测通过时不再安装或重写标记 |
| 幂等再次调用 | 同一虚拟机安装成功后再次调用只探测不重装 |
| 探测失败只重装浏览器 | 探测失败时只重装浏览器部分，不触碰 Node 版本标记 |
| 指纹不符拒绝安装 | 公钥指纹不符时拒绝安装且不改动虚拟机 |
| 两个调用并发只安装一次 | 同一虚拟机并发调用只安装一次 |
| 安装中途失败不写标记 | 安装中途失败时不写版本标记且不泄露命令输出 |
| 额外 | 内置公钥与固定指纹一致；安装后探测失败不写标记；普通异常包装为不含内部信息的 EngineFault |

运行结果：

- `npx vitest run src/vm/browserRuntime.test.ts` → 10 passed。
- `npx vitest run src/vm/browserRuntime.test.ts src/vm/engine-host.test.ts` → 2 files，24 passed | 1 skipped（engine-host 15 passed/1 skipped）。
- `npx tsc -p server/tsconfig.json --noEmit` → 0 错误。

### WSL 实机

WSL 实测记录（临时脚本位于系统临时目录，不在仓库内；测试发行版用后即注销删除）：

- 测试发行版：`cosyee-engine-test-img-0417d995`（符合 `cosyee-engine-test-img-[a-z0-9]{8}`），使用固定 rootfs 资产（SHA-256 `bb415d824822c4b878125729af451a5d18fb13d1cf5cbed9a7393ad64ac6039e`）经 `createVmHost(...).ensure()` 导入并完成基础 provision（含 Node 24，`/opt/engine/version` = `1-node24.24.0`）；导入 + provision 启动耗时 92.4 秒。
- `ensureBrowserRuntime` 首次安装耗时 **88,103 ms（约 88.1 秒）**；目录权限：`/opt/google/chrome/chrome` 755、`chrome-sandbox` 4755、`/usr/bin/Xvfb` 755、`/usr/bin/xdotool` 755。
- 磁盘增量：
  - `df -B1 /` Used：1,699,995,648 → 2,204,291,072 字节，增量 **504,295,424 字节（约 480.9 MiB）**；
  - `du -sk /opt /usr`：`/opt` 12 → 470,344 KiB，`/usr` 5,488,776 → 5,510,036 KiB，两者合计增量 **491,592 KiB（约 480.1 MiB）**。
- 版本标记：`/opt/engine/browser-version` = `1 159.0.8154.112`（Chrome 版本 **159.0.8154.112**，`Google Chrome 159.0.8154.112`）；`/opt/engine/version` 保持 `1-node24.24.0` 不变。安装成功后第二次 `ensureBrowserRuntime` 耗时 419 ms，仅探测、标记 mtime/size 不变。
- 最终新增/升级包（32 个，`--no-install-recommends` 自动解析 Chrome 依赖）：`fonts-liberation 1:2.1.5-3`、`gcc-14-base 14.2.0-4ubuntu2~24.04.2`、`google-chrome-stable 159.0.8154.112-1`、`libasound2-data 1.2.11-1ubuntu0.6`、`libasound2t64 1.2.11-1ubuntu0.6`、`libfontenc1 1:1.1.8-1build1`、`libgcc-s1 14.2.0-4ubuntu2~24.04.2`、`libgomp1 14.2.0-4ubuntu2~24.04.2`、`libice6 2:1.0.10-1build3`、`libimagequant0 2.18.0-1build1`、`libnspr4 2:4.35-1.1build1`、`libnss3 2:3.98-1ubuntu0.3`、`libopenjp2-7 2.5.0-2ubuntu0.6`、`libraqm0 0.10.1-1build1`、`libsm6 2:1.2.3-1build3`、`libstdc++6 14.2.0-4ubuntu2~24.04.2`、`libwebpdemux2 1.3.2-0.4build3`、`libwebpmux3 1.3.2-0.4build3`、`libxaw7 2:1.0.14-1build2`、`libxdo3 1:3.20160805.1-5build1`、`libxfont2 1:2.0.6-1+deb13u1build0.24.04.2`、`libxkbfile1 1:1.1.0-1build4`、`libxmu6 2:1.1.3-3build2`、`libxpm4 1:3.5.17-1ubuntu0.24.04.2`、`libxt6t64 1:1.2.1-1.2build1`、`python3-pil 10.2.0-1ubuntu1.5`、`python3-xlib 0.33-2`、`x11-xkb-utils 7.7+8build2`、`xdg-utils 1.1.3-4.1ubuntu3`、`xdotool 1:3.20160805.1-5build1`、`xserver-common 2:21.1.12-1ubuntu1.9`、`xvfb 2:21.1.12-1ubuntu1.9`。
- 非 root 最小运行脚本（`nobody`）：启动 `/usr/bin/Xvfb :97`，以 `DISPLAY=:97` 启动 `/opt/google/chrome/chrome --headless ... --dump-dom about:blank` 并校验输出包含 `<html`，执行 `/usr/bin/xdotool --version` 与 `/usr/bin/python3 -I -c 'import Xlib, PIL'`，输出 `RUNTIME_OK`。
  - 说明：WSLg 将 `/tmp/.X11-unix` 以只读 tmpfs（root 777）挂载，非 root 的 Xvfb 会尝试把该目录改为 1777 而失败（前一次实跑即因此卡在运行检查）；因此最小脚本在 `unshare --mount` 的私有挂载命名空间内用 `tmpfs -o mode=1777` 覆盖 `/tmp` 后再以 `nobody` 启动 Xvfb/Chrome，与生产浏览器沙箱使用私有 `/tmp` 的形态一致。
- 清理：`wsl --terminate cosyee-engine-test-img-0417d995` 状态 0，`wsl --unregister` 状态 0，磁盘目录已删除；测试前后 `wsl -l -v` 列表一致（仅原有 9 个发行版，均 `Stopped`，`Ubuntu-22.04`、其他 `cosyee-engine-test-*`、`cosyee-engine-spike` 状态未变，本测试发行版已消失）。测试过程中前两次失败尝试创建的 `cosyee-engine-test-img-69e90171`、`cosyee-engine-test-img-da341c2a` 也都已 `--terminate` + `--unregister` 并删除磁盘目录。

### 变异自证

对 `server/src/vm/browserRuntime.ts` 逐处临时改坏 → 定向测试失败 → 从备份恢复 → 比较 sha256（原文件 `FCC79EAC710F2EA3F8D804186A930BE9131D51E4233E0D5216717FE9F5CBD401`，三次恢复后均一致）：

1. 指纹校验：将 `if (!bytes || actual !== expected.replace(...))` 改为 `if (!bytes)`（跳过指纹比对）→ `公钥指纹不符时拒绝安装且不改动虚拟机` 失败（1 failed | 9 passed）。
2. 探测失败重装：将 `if (version)` 改为 `if (true)`（把失败探测当可用）→ `探测失败时只重装浏览器部分，不触碰 Node 版本标记`、`安装中途失败时不写版本标记且不泄露命令输出` 失败（2 failed | 8 passed）。
3. 并发串行化：删除 `if (existing) return existing;`（不共享在途 Promise）→ `同一虚拟机并发调用只安装一次` 失败（1 failed | 9 passed）。

## 未测项与风险

- 尚未接入生产 `openBrowser` 路径（按规则本包不改 `sandbox.ts`/`manager.ts`）；WSL 实测直接调用 `ensureBrowserRuntime(vm)`，未覆盖真实 manager 并发/取消链路与 UI 首开浏览器的端到端时延。
- 并发去重只按同一 `VmHost` 对象生效；若同一发行版被两个不同 `VmHost` 包装并发调用，会各自执行一次 `prepare`（apt 安装由 `flock` 串行保护、最终标记一致，但会多一次完整重装）。当前生产路径只有单个 `VmHost` 实例。
- 安装依赖 apt 与 `dl.google.com` 网络可达；Google 若轮换签名主密钥，需要同步更新内置公钥块、指纹常量与 `browserSchemeVersion`。包版本不固定，随 Ubuntu/Google 仓库更新；每次探测发现 Chrome 版本变化会更新 marker。
- 首次打开需下载并安装 Chrome 与依赖，耗时与磁盘增量明显；后续每次打开仍有两次 `vm.exec` 探测开销。安装失败没有自动重试/退避，由调用方下次打开或显式重试触发。
- 探测使用 rootfs 自带的 `nobody` 用户；若未来更换 rootfs 或删除该用户/`setpriv`，需同步调整 probe。仅安装 `fonts-liberation`，未额外安装 CJK 等字体。
- WSLg 的只读 `/tmp/.X11-unix` 挂载不在本包处理范围（`installScript` 不修改它）；直接访问根文件系统 `/tmp` 的非 root Xvfb 需要可写且可由当前用户 chmod 的 `/tmp/.X11-unix`（如私有 tmpfs /tmp）。生产接线时需确认 `openBrowser` 的沙箱确实为浏览器用户提供可写的私有 `/tmp`，否则 Xvfb 启动会因该目录只读/属主不符而失败。
- `AbortSignal` 已透传给每条 `vm.exec`，但未专门写取消中途安装的单测；已测项目为上述 10 例与 WSL 实机。

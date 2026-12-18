# step2-vm-image：VM 浏览器运行环境按需安装

## 改动范围

- 修改 `server/src/vm/vm.ts`：只在第 9 行重导出 `ensureBrowserRuntime`；`provision`（44-50 行）与 Node 版本标记 `/opt/engine/version`（22、156-166 行）的现有语义不变。
- 新增 `server/src/vm/browserRuntime.ts`：按需安装与完整性探测、Google 官方 apt 源公钥指纹校验、版本标记、并发去重。
- `server/src/vm/browserRuntime.test.ts` 现有 28 个单测，覆盖聚合取消、锁内并发/重查、原子写与失败语义。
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
- 生产调用 `await ensureBrowserRuntime(vm)`，可传入 `{ signal }` 取消本次等待。`printenv` 使用调用方的 `signal`，共享安装脚本使用独立的 `AbortController`。`signingKey`/`signingFingerprint` 仅为单测注入，生产不要传。
- 同时导出常量与纯辅助函数供测试/文档引用：`browserVersionPath`（`/opt/engine/browser-version`）、`browserSchemeVersion`（`'1'`）、`chromeSigningFingerprint`（`EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796`）、`chromeSigningKey`、`dearmorPublicKey`、`publicKeyFingerprint`。
- 返回值只表示浏览器运行环境已就绪。失败语义：
  - 指纹不符：`Chrome 安装源公钥指纹不匹配`（`ENGINE_UNAVAILABLE`，在改动虚拟机之前拒绝，连 `vm.exec` 都不会发出）；
  - 无法识别发行版：`ENGINE_UNAVAILABLE`「无法识别虚拟机发行版」；
  - 源配置失败：`Chrome 安装源配置失败`（`ENGINE_UNAVAILABLE`，脚本退出码 20，含 keyring/源文件原子写入失败）；
  - apt 安装失败：`浏览器运行环境安装失败`（`ENGINE_UNAVAILABLE`，含等待锁超过 600 秒等默认非零退出）；
  - 安装后探测失败：`浏览器运行环境安装后校验失败`（`ENGINE_UNAVAILABLE`，退出码 21）；
  - 标记写入失败：`浏览器运行环境版本标记写入失败`（`ENGINE_UNAVAILABLE`，退出码 22）；
  - 安装脚本内探测超时：`TIMEOUT`「虚拟机命令超时」（退出码 124）；
  - 底层 `vm.exec` 抛出的 `EngineFault` 原样透传：例如生产 `vm.ts:58-60` 的 `TIMEOUT`「虚拟机命令超时」/`CANCELLED`「虚拟机操作已取消」保持原错误码与固定文案，不二次包装，也不附加命令输出；
  - 底层普通异常：`浏览器运行环境准备失败`（`ENGINE_UNAVAILABLE`，不透传内部错误文本）。
  - 风险：第三方或测试 `VmHost` 若抛出带命令输出文本的 `EngineFault`，本模块按透传语义原样抛出、不会过滤其消息；生产 `vm.ts` 抛出的 `EngineFault` 均为固定文案。
- 幂等：每次调用先通过 `printenv WSL_DISTRO_NAME` 识别发行版，再在同一个 `flock` 锁内脚本里读取 `/opt/engine/browser-version` 并探测。标记方案版本等于当前 `browserSchemeVersion` 且探测通过就直接返回（不写源配置、不删除标记、不运行 apt；若 Chrome 实际版本与标记不同，只在锁内原子更新标记）；否则只重装浏览器相关部分，不触碰基础包与 Node 版本标记（`/opt/engine/version` 内容与 mtime 不变）。
- 并发：
  - 进程内按发行版名去重。当前 `VmHost` 只操作本机 WSL，`vm.ts` 用 `wsl -d <name>` 定位发行版，指向同一发行版的不同 `VmHost` 可以共享一次准备。将来若支持远程 `VmHost`，去重键必须加入机器身份，以区分不同机器上的同名发行版。
  - `VmHost` 不公开发行版名或 id，调用方通过 `vm.exec(['printenv', 'WSL_DISTRO_NAME'])` 读取名称。命令退出码非零或输出为空时抛出 `ENGINE_UNAVAILABLE`「无法识别虚拟机发行版」，避免共用空键。模块内的 `Map<string, SharedPrepare>` 只保存进行中的任务。任务成功、失败或最后一名等待者取消后移除条目，下一次调用可重试。
  - 跨进程/跨调用：整个流程集中在 `browserRuntime.ts:335-385` 的一个 `bash` 脚本内，开头 `exec 9>/run/engine-browser-install.lock; flock -w 600 9`；取得锁后才读取标记并探测，命中且通过即直接退出 0（不写源配置、不删除标记、不运行 apt）。同一把锁覆盖「检查标记 + 探测 → 必要时（原子写公钥/源配置 → `rm` 标记 → apt 安装）→ 安装后探测 → 原子写标记」全部步骤。
- 半安装安全：安装分支先以同目录临时文件 + `mv -f` 原子写入 `/usr/share/keyrings/google-chrome.gpg` 与 `/etc/apt/sources.list.d/google-chrome.list`，随后先 `rm -f /opt/engine/browser-version` 再执行 apt；只有安装后探测成功（退出码 21 失败）才在锁内用 `/opt/engine/.browser-version.XXXXXX` 临时文件 + `mv -f` 原子写回标记。任何一步失败都不会留下「可用」标记；源配置、标记和 keyring 的临时文件都与目标同目录。

## 安装方案与探测

- 固定 rootfs 实测为 **Ubuntu 24.04.5 LTS (noble)**（rootfs 资产内 `etc/os-release`）；`/etc/apt/sources.list.d/ubuntu.sources` 含 main/universe/restricted/multiverse。
- 不随 VM 预装，不在 `provision` 中调用。Chrome 通过 Google 官方 apt 源（`https://dl.google.com/linux/chrome/deb/ stable main`）安装 `google-chrome-stable`；项目不分发 Chrome 安装包。
- 公钥：内置 Google 官方公钥块（解析为 1 个 primary public key + 8 个 subkey），导入前在宿主机侧按固定指纹 `EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796` 校验（在任何 `vm.exec` 之前完成）；通过后经 `vm.exec` 的 stdin 传入锁内脚本，仅在需要安装的分支里以 `/usr/share/keyrings/.google-chrome.XXXXXXXX` 临时文件 + `mv -f` 原子写入 `/usr/share/keyrings/google-chrome.gpg`。apt 源文件 `/etc/apt/sources.list.d/google-chrome.list` 在同一锁内以 `/etc/apt/sources.list.d/.google-chrome.XXXXXXXX` 临时文件 + `mv -f` 原子写入，使用 `signed-by=/usr/share/keyrings/google-chrome.gpg` 并按 `dpkg --print-architecture` 填 `arch`。公钥不得由源站或调用方在线替换。
- Chrome 包的 `postinst` 会把 `/etc/apt/sources.list.d/google-chrome.list` 替换成同目录的 `google-chrome.sources`，两者使用同一个 keyring。重装时脚本会再写回 `.list`，验收方实测 apt 工作正常。
- 显式安装包清单（Ubuntu 24.04 包名）：
  - `xvfb`
  - `python3-xlib`
  - `python3-pil`
  - `xdotool`
  - `fonts-liberation`
  - `google-chrome-stable`
  - Chrome 的运行库依赖（含 24.04 的 t64 包名）交给 apt 自动解析；apt 参数为 `--no-install-recommends --reinstall`（重装用于修复探测失败时的缺文件/坏包），`DEBIAN_FRONTEND=noninteractive`，超时 900 秒，安装后 `apt-get clean`，并确保 `/opt/google`、`/opt/google/chrome`、`/opt/google/chrome/chrome` 为 0755（不改变 `chrome-sandbox` 的 setuid 权限）。
- 完整性探测（`probeScript` 内联执行，锁内脚本里用 `timeout 60 sh -eu -c` 运行且 `</dev/null`，不消耗 stdin 中的公钥；超时退出码 124 经 `prepare` 映射为 `TIMEOUT`「虚拟机命令超时」，不会被当作探测失败重装）：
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
- 启动顺序：`vm.ensure` → `network.ensure` → `prepareNetwork` → `openBrowser`（内部先 `ensureBrowserRuntime`）→ `attachBrowser` → `verify`（`verifyNetwork`）→ `session.start`。`docs/engine-v2/wiring/K.md:22` 与 `manager.ts:284-317` 已经体现该顺序，无需同步修改 K.md（本包也未改 K.md）。
- 每次调用 `ensureBrowserRuntime` 都通过 `printenv WSL_DISTRO_NAME` 读取去重键。同一发行版的并发调用只执行一次锁内 `bash` 脚本（内部读标记并用 `timeout 60 sh` 探测，已安装且探测通过时不写源配置、不重写标记、不运行 apt）。任务结束后不缓存结果，后续打开时会重新探测。
- 接线前置（必须满足）：生产 `openBrowser` 沙箱必须为浏览器用户提供私有可写 `/tmp`（例如挂载私有 tmpfs 到 `/tmp`，使浏览器用户可创建/设置 `/tmp/.X11-unix`）。WSLg 会把 `/tmp/.X11-unix` 以只读 tmpfs（root 777）挂载，非 root 的 Xvfb 直接使用根文件系统 `/tmp` 会失败（见下文 WSL 实测记录与未测项）；`docs/engine-v2/wiring/K.md:51` 的私有 `/tmp` 要求必须在接线时落实，否则浏览器启动环境不可用。

## 测试与实机验证

### 单测

`server/src/vm/browserRuntime.test.ts`（fake `VmHost` 记录命令）覆盖：

| 验收项 | 用例 |
| --- | --- |
| 首次安装 | 首次调用安装浏览器运行环境并写入含方案版本与 Chrome 版本的标记 |
| 已装且探测通过跳过 | 已安装且探测通过时不再安装或重写标记 |
| 幂等再次调用 | 同一虚拟机安装成功后再次调用只探测不重装 |
| 锁内重查 | 取锁后重查命中其他进程刚写的标记，只探测不执行 apt |
| Chrome 版本变化 | Chrome 版本变化只原子更新标记，不重装 |
| 探测失败只重装浏览器 | 探测失败时只重装浏览器部分，不触碰 Node 版本标记 |
| 指纹不符拒绝安装 | 公钥指纹不符时拒绝安装且不改动虚拟机 |
| 两个不同 VmHost 并发只安装一次 | 同一发行版并发调用只执行一次锁内脚本（不同 VmHost=false/true）；不同发行版并发时各自安装；取不到发行版名时拒绝共用空键 |
| 锁内 rm 先于 apt 与失败重试 | 锁内探测时旧标记仍在，第一条 apt 之前已删除，失败不泄露输出且可重试 |
| 原子写 | 源配置原子替换失败时旧源保持完整，不执行 apt；标记原子替换失败时保留原内容 |
| 安装后探测失败不写标记 | 安装后探测失败时不写版本标记（探测失败/非法版本号两例） |
| 超时与取消 | 已有标记时探测超时报 TIMEOUT，不触发重装或泄露命令输出；透传宿主的 TIMEOUT/CANCELLED 和固定文案，不泄露命令输出 |
| 聚合取消 | 单方取消不影响其他等待者（含未传 `signal` 的调用方），全部取消后可重试，桩内取消不留成功标记。旧安装迟到的失败不移除新准备，读发行版名时取消不启动安装。结束后清理去重表和 `abort` 监听。 |
| 额外 | 内置公钥与固定指纹一致；底层普通异常包装为不含内部信息的 EngineFault |

聚合取消修复（`3bf7cf68`）当轮的验证结果

- `npx vitest run src/vm/browserRuntime.test.ts` → 26 passed。
- `npx vitest run src/vm` → 10 passed | 1 skipped（11 个文件），105 passed | 9 skipped（`wsl.integration.test.ts` 8 例默认跳过；`engine-host.test.ts` 1 例跳过）。
- `npx tsc -p server/tsconfig.json --noEmit` → 0 错误，exit 0。

此前 `84e9b0c3` 的 `npm run typecheck` 记录为 shared/server/web/desktop 全部通过。本轮类型检查范围为 server。

### WSL 实机

以下 WSL 实测数据来自提交 `8e4ab05f` 时对固定 rootfs 的实机安装与验证（临时脚本位于系统临时目录，不在仓库内；测试发行版用后即注销删除）；本次验收修复只调整锁内并发/重查、原子写、去重键、聚合取消与文档，不改变安装包清单与探测规则，按任务要求未重跑 WSL 实机（真实并发复测由独立验收进行）：

- 测试发行版：`cosyee-engine-test-img-0417d995`（符合 `cosyee-engine-test-img-[a-z0-9]{8}`），使用固定 rootfs 资产（SHA-256 `bb415d824822c4b878125729af451a5d18fb13d1cf5cbed9a7393ad64ac6039e`）经 `createVmHost(...).ensure()` 导入并完成基础 provision（含 Node 24，`/opt/engine/version` = `1-node24.24.0`）；导入 + provision 启动耗时 92.4 秒。
- `ensureBrowserRuntime` 首次安装耗时 **88,103 ms（约 88.1 秒）**；目录权限：`/opt/google/chrome/chrome` 755、`chrome-sandbox` 4755、`/usr/bin/Xvfb` 755、`/usr/bin/xdotool` 755。
- 磁盘增量：
  - `df -B1 /` Used：1,699,995,648 → 2,204,291,072 字节，增量 **504,295,424 字节（约 480.9 MiB）**；
  - `du -sk /opt /usr`：`/opt` 12 → 470,344 KiB，`/usr` 5,488,776 → 5,510,036 KiB，两者合计增量 **491,592 KiB（约 480.1 MiB）**。
- 版本标记：`/opt/engine/browser-version` = `1 159.0.8154.112`（Chrome 版本 **159.0.8154.112**，`Google Chrome 159.0.8154.112`）；`/opt/engine/version` 保持 `1-node24.24.0` 不变。安装成功后第二次 `ensureBrowserRuntime` 耗时 419 ms，仅探测、标记 mtime/size 不变。
- 最终新增/升级包（32 个，`--no-install-recommends` 自动解析 Chrome 依赖）：`fonts-liberation 1:2.1.5-3`、`gcc-14-base 14.2.0-4ubuntu2~24.04.2`、`google-chrome-stable 159.0.8154.112-1`、`libasound2-data 1.2.11-1ubuntu0.6`、`libasound2t64 1.2.11-1ubuntu0.6`、`libfontenc1 1:1.1.8-1build1`、`libgcc-s1 14.2.0-4ubuntu2~24.04.2`、`libgomp1 14.2.0-4ubuntu2~24.04.2`、`libice6 2:1.0.10-1build3`、`libimagequant0 2.18.0-1build1`、`libnspr4 2:4.35-1.1build1`、`libnss3 2:3.98-1ubuntu0.3`、`libopenjp2-7 2.5.0-2ubuntu0.6`、`libraqm0 0.10.1-1build1`、`libsm6 2:1.2.3-1build3`、`libstdc++6 14.2.0-4ubuntu2~24.04.2`、`libwebpdemux2 1.3.2-0.4build3`、`libwebpmux3 1.3.2-0.4build3`、`libxaw7 2:1.0.14-1build2`、`libxdo3 1:3.20160805.1-5build1`、`libxfont2 1:2.0.6-1+deb13u1build0.24.04.2`、`libxkbfile1 1:1.1.0-1build4`、`libxmu6 2:1.1.3-3build2`、`libxpm4 1:3.5.17-1ubuntu0.24.04.2`、`libxt6t64 1:1.2.1-1.2build1`、`python3-pil 10.2.0-1ubuntu1.5`、`python3-xlib 0.33-2`、`x11-xkb-utils 7.7+8build2`、`xdg-utils 1.1.3-4.1ubuntu3`、`xdotool 1:3.20160805.1-5build1`、`xserver-common 2:21.1.12-1ubuntu1.9`、`xvfb 2:21.1.12-1ubuntu1.9`。
- 非 root 最小运行脚本（`nobody`）：启动 `/usr/bin/Xvfb :97`，以 `DISPLAY=:97` 启动 `/opt/google/chrome/chrome --headless ... --dump-dom about:blank` 并校验输出包含 `<html`，执行 `/usr/bin/xdotool --version` 与 `/usr/bin/python3 -I -c 'import Xlib, PIL'`，输出 `RUNTIME_OK`。
  - 说明：WSLg 将 `/tmp/.X11-unix` 以只读 tmpfs（root 777）挂载，非 root 的 Xvfb 会尝试把该目录改为 1777 而失败（前一次实跑即因此卡在运行检查）；因此最小脚本在 `unshare --mount` 的私有挂载命名空间内用 `tmpfs -o mode=1777` 覆盖 `/tmp` 后再以 `nobody` 启动 Xvfb/Chrome，与生产浏览器沙箱使用私有 `/tmp` 的形态一致。该记录作为接线前置保留：生产沙箱必须提供私有可写 `/tmp`（见「接线位置」）。
- 清理：`wsl --terminate cosyee-engine-test-img-0417d995` 状态 0，`wsl --unregister` 状态 0，磁盘目录已删除；测试前后 `wsl -l -v` 列表一致（实测为 10 个发行版，其中包括 `Ubuntu-22.04`，均 `Stopped`；其他 `cosyee-engine-test-*`、`cosyee-engine-spike` 状态未变，本测试发行版已消失）。测试过程中前两次失败尝试创建的 `cosyee-engine-test-img-69e90171`、`cosyee-engine-test-img-da341c2a` 也都已 `--terminate` + `--unregister` 并删除磁盘目录。

### 变异自证

`84e9b0c3` 版本 `server/src/vm/browserRuntime.ts` 基线 sha256 为 `77A28CFB2FBEA21A5C98FC7CAD1F09D278AC926F05028CBA5A24A30C4969A3D3`；以下四次变异均在旧基线上执行，每次变异前备份、变异后运行定向测试，再从备份恢复并核对 sha256，四次恢复后均与基线一致：

1. 取锁后不重查：把 `marker=$(cat ... browser-version)` 移到 `exec 9>`/`flock` 之前且不在锁内重读 → `取锁后重查命中其他进程刚写的标记，只探测不执行 apt` 失败（1 failed | 20 passed）；变异文件 sha256 `165F7F5D6CFC14D6326DEDD2930903322C5FE0E1FBAC03C87DAA86EE1780F5A5`，恢复后一致。
2. 进程内去重改回按 `VmHost` 对象：`Map<string>` 改为 `WeakMap<VmHost>`，键由发行版名改回 `vm` → `同一发行版并发调用只执行一次锁内脚本（不同 VmHost=true）` 失败（1 failed | 20 passed）；变异文件 sha256 `1334FAE60A2EAFB6916E2234B95740ED7F273B9C4085AFA64DFB41E2D6D7B07C`，恢复后一致。
3. 写标记放到安装后探测之前：把标记写入块移入安装分支并放在 `probe || exit 21` 之前、将其中的版本临时置为 `0.0.0.0` 以便未探测也能写出（同时移除 `fi` 后的原标记块）→ 10 failed | 11 passed（含两条「安装后探测失败时不写版本标记」、「Chrome 版本变化只原子更新标记，不重装」等）；变异文件 sha256 `43607E199D69D6E432237EA6381CD758D13290F925DD5349AA5EEBE2658C4FCE`，恢复后一致。
4. 源配置改回非原子直接写：把同目录临时文件 + `mv -f` 改为 `> /etc/apt/sources.list.d/google-chrome.list` → 4 failed | 17 passed（含「源配置原子替换失败时旧源保持完整，不执行 apt」及首次安装、锁内 rm、探测失败重装等事件序列断言）；变异文件 sha256 `ECF29C0A5FAAAB0899E72897E215FC8C50DA4368F7D4CFFD20FD56791446EBE8`，恢复后一致。

新增用例对修复前实现（`8e4ab05f` 文件 sha256 `FCC79EAC710F2EA3F8D804186A930BE9131D51E4233E0D5216717FE9F5CBD401`）运行：21 例中 12 failed | 9 passed，失败包含「同一发行版并发调用只执行一次锁内脚本（不同 VmHost=true）」「取锁后重查命中其他进程刚写的标记，只探测不执行 apt」「锁内探测时旧标记仍在，第一条 apt 之前已删除，失败不泄露输出且可重试」等。

聚合取消修复后 `server/src/vm/browserRuntime.ts` 的 SHA256 为 `18D945B16557AF42D1CF1A834665A454C7BEF41EAF79B3EBA0CCE87D97F7B66F`。以下三轮均用 Vitest 加载钩子在内存中替换该模块，运行同一组 26 条用例。每轮结束后卸载钩子并核对工作树文件的 SHA256，均与修复后基线一致。

1. 加载 `git show 84e9b0c3:server/src/vm/browserRuntime.ts` 的原始实现 → 6 failed | 20 passed。「先到者取消时只拒绝先到者，后到者继续并成功且共享脚本只执行一次」在 `expect(shared.aborted).toBe(false)` 处失败，实际为 `true`。
2. 去掉 `entry.waiters.size === 0` 条件，任一调用方取消就中止共享任务 → 3 failed | 23 passed（先到者取消、两方先后取消、后到者取消）。变异内容 SHA256 为 `065EE031DF014673079C5863DFAD0818A99C16F5D7A68D8AF0743E1AE87B7CDA`。
3. 删除 `waitForSharedPrepare` 中对单个调用方的 `reject(fault('CANCELLED', ...))` → 4 failed | 22 passed（上述三例及单个调用方取消）。变异内容 SHA256 为 `A0260ECBDCF29F6492F23209FCF6380727D0E323F73509BFC95A6E39A6151BF1`。

## 未测项与风险

- 尚未接入生产 `openBrowser` 路径（按规则本包不改 `sandbox.ts`/`manager.ts`）；WSL 实测直接调用 `ensureBrowserRuntime(vm)`，未覆盖真实 manager 并发/取消链路与 UI 首开浏览器的端到端时延。本次验收修复按要求未重跑 WSL 实机与真实并发复测。
- 聚合取消由共享 `prepare` 自己的 `AbortController` 控制。已加入准备的调用方触发 `signal` 时，只有该调用立即收到 `CANCELLED`「虚拟机操作已取消」。只要还有调用方在等待，共享任务就继续运行。未传 `signal` 的调用方视为永不取消。唯一或最后一名等待者取消才中止共享安装。
- 每个调用在取消或任务结束时移除自己的 `abort` 监听。最后一名等待者取消时立即移除去重条目，旧任务退出时不会误删同一发行版的新任务。等待 `/run/engine-browser-install.lock` 超过 600 秒会按「浏览器运行环境安装失败」返回，由调用方下次重试。
- 透传风险：第三方 `VmHost` 抛出的 `EngineFault` 会原样透传，若其消息含命令输出/敏感文本，本模块不会过滤；生产 `vm.ts` 的 `EngineFault` 均为固定文案。
- 安装依赖 apt 与 `dl.google.com` 网络可达；Google 若轮换签名主密钥，需要同步更新内置公钥块、指纹常量与 `browserSchemeVersion`。包版本不固定，随 Ubuntu/Google 仓库更新；每次探测发现 Chrome 版本变化会更新 marker。
- 首次打开需下载并安装 Chrome 与依赖，耗时与磁盘增量明显；后续每次打开仍有两次 `vm.exec` 探测开销（`printenv` + 锁内探测脚本）。安装失败没有自动重试/退避，由调用方下次打开或显式重试触发。
- 探测使用 rootfs 自带的 `nobody` 用户；若未来更换 rootfs 或删除该用户/`setpriv`，需同步调整 probe。仅安装 `fonts-liberation`，未额外安装 CJK 等字体。
- **接线前置（必须满足）**：WSLg 会把 `/tmp/.X11-unix` 以只读 tmpfs（root 777）挂载，`installScript` 不修改它；非 root Xvfb 直接访问根文件系统 `/tmp` 需要可写且可由当前用户 chmod/创建 socket 的 `/tmp/.X11-unix`（例如私有 tmpfs `/tmp`）。生产 `openBrowser` 沙箱必须为浏览器用户提供私有可写 `/tmp`（`K.md:51`），否则 Xvfb 会因该目录只读/属主不符而启动失败；该记录已在「接线位置」列为前置条件。
- 单测覆盖探测超时（退出码 124 → `TIMEOUT`）、宿主 `TIMEOUT`/`CANCELLED` 原样透传、聚合取消与监听清理。取消用例使用模拟的 `VmHost.exec`。本轮未运行 WSL，未验证实机中途取消、`flock` 释放或 `dpkg` 中断恢复。

## 聚合取消补测（基于 `44655262`）

`browserRuntime.test.ts` 原有 26 例通过，补测后全文件 28 例通过。两次变异均只在 Vitest 加载 `browserRuntime.ts` 时替换指定行，每次独立运行全文件，移除插件后各复跑 28 例全过。磁盘源码 SHA256 始终为 `18D945B16557AF42D1CF1A834665A454C7BEF41EAF79B3EBA0CCE87D97F7B66F`。

1. 两方已加入同一准备，先后取消均收到 `CANCELLED`，共享信号在第二方退出时中止。第三方已启动同一发行版的第二次 `bash` 后才让旧命令失败。用 `setImmediate` 等旧任务的清理微任务执行完，再让第四方加入。后两方均成功，总计两次 `bash`。去掉第 497 行的条目身份判断后，测试第 369 行预期 2 次，实际 3 次。全文件 1 失败、27 通过。
2. `printenv` 在途时取消，随后返回有效发行版名，调用仍以 `CANCELLED` 拒绝。`printenv` 1 次，`bash` 0 次。删除第 534 行的取消复核后，测试第 432 行收到成功结果 `undefined`，1 失败、27 通过。

本轮 `server/src/engine/` 在共享树复跑通过（77 个文件，1483 通过、7 跳过）。单独检出 `44655262` 并仅加入本包测试后，76 个文件、1461 通过、7 跳过。两次 server 类型检查均通过。共享树多出的 22 例来自其他包的未提交测试，以上计数均不含 VM 定向用例。

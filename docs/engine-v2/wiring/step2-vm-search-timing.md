# 第 2 步 VM 项目搜索计时

基准实现 `server/scripts/searchTiming.ts`，配套测试 `server/scripts/searchTiming.test.ts`。两者不在 `server/tsconfig.json` 的 include 范围内。下文未注明的行号均指实现文件。文件开头注明：只计已建库的 S3 回退场景，调用方负责实测挂载和工作量，不能用计划挂载值代替回执（1 行）。当前全仓没有生产调用方，未接入 H 组代码、WSL 集成测试、驱动或生产入口。

## 做什么

在同一个固定夹具仓库上，由调用方注入的 `SearchRunner` 串行对比宿主与 VM 的 `git status --porcelain=v1` 和 `rg` 搜索耗时，输出挂载回执、首轮耗时、热样本、分位数和超线警告。

- 夹具：1600 个文件（40×40，46 行），20 个命中（48 行），每项 7 个热样本（47 行）。
- 顺序：四条命令先各跑一次首轮并记录 `firstMs`（145–146 行）；每条命令再额外预热一次、测 7 个热样本（148–155 行）；最后按宿主 git、宿主 rg、VM git、VM rg 的顺序做版本探测（162–165 行）。
- 结果：`files`、`matches`、`samples`、`mount`、`openMs`，以及 `gitStatus`、`rg` 两组对照（178–182 行）。每组包含宿主和 VM 的 `command`、`firstMs`、`samples`、`p50`、`p95`、`version` 以及 `p50Ratio`、`p95Ratio`、`warnings`（167–176 行）。

## 对外接口与接线点

| 接口 | 位置 | 约定 |
| --- | --- | --- |
| `SearchFixture` | `searchTiming.ts:5–10` | `host`、`git`、`rg` 是宿主路径，`guest` 是 `drvfs.toGuest(host)`。 |
| `SearchCommand` | `searchTiming.ts:24–31` | 含 `tool`（`git`/`rg`）、`via`（宿主 `execFile`，VM `client.spawn`）、`file`、`cwd`、冻结的 `args` 与 `env`。 |
| `SearchRunner` | `searchTiming.ts:39–44` | 由调用方实现 `now()`、`open()`、`run(command)`、`close()`。`open()` 返回挂载回执（内部形状见 12–22 行）；`close()` 注释要求覆盖 `open` 部分失败的情况。模块不创建仓库、挂载或工具。 |
| `searchPercentiles(values)` | `searchTiming.ts:106–113` | 只接受 7 个非负有限数，返回按最近秩计算的 `p50`/`p95`。 |
| `measureSearchTiming(repo, runner)` | `searchTiming.ts:123–186` | 执行完整测量并返回结果；失败时向上抛出，`finally` 仍调用 `runner.close()`（183–185 行）。 |

接线点：仓库内只有 `searchTiming.test.ts:3` 导入这两个导出函数，尚无生产接线。调用方传入的挂载回执必须来自真实 `runner.open()`，命令耗时必须来自真实 `runner.run()`；不能用计划挂载值代替回执（1 行注释），也不能把该函数接到假进程或合成时钟上当作生产性能。当前未接入 `server/src/vm/wsl.integration.test.ts` 或 H 组隔离代理。

## 行为约定

### 命令与夹具

- 宿主 git 用 `repo.git`、`cwd=repo.host`，通过 `execFile`；VM git 用 `/usr/bin/git`、`cwd=repo.guest`，通过 `client.spawn`。rg 同理，宿主用 `repo.rg`，VM 用 `/usr/bin/rg`（54–63 行）。
- git 固定参数 `status --porcelain=v1`；rg 固定参数 `-l --no-config --hidden -g !.git -g !node_modules --path-separator / needle .`（50–52 行）。只有 git 带 `GIT_OPTIONAL_LOCKS=0`，rg 的 `env` 为空对象（56 行）；命令对象和参数都冻结。
- 路径检查要求宿主三个路径匹配 `^[a-z]:[\\/].+`（大小写不敏感），guest 匹配 `^\/[^/]`（以 `/` 开头且第二字符不为 `/`，125–126 行），否则报「需要两端的绝对路径」。
- 挂载回执必须同时满足：`fs === 'drvfs'`、`mode === 'rw'`、`accelerate === false`、`host`/`guest` 与夹具精确相等、`uid`/`gid` 为 1001..1253 的整数、`hostFiles === 1600` 且 `vmFiles === 1600`（66–73 行）。任一不符直接抛「S3 原生挂载与夹具不符」或「两端都需要 1600 个夹具文件」。

### 输出、版本与计时

- 每次 `run` 必须返回 `code === 0`、`stderr === ''`、字符串 `stdout`（75–79 行），否则报「<via> <tool> 执行失败」。
- git 输出必须为空字符串，否则报「性能仓库不是干净状态」（82–85 行）。rg 输出不得超过 `maxListing`（20 个命中路径长度加 4，49 行），去掉末尾一个换行、按 CR/LF 拆行、去掉每行前导 `./` 并排序后，必须与夹具的 20 个命中完全一致（86–89 行）。
- 版本输出不超过 4096 字符，首行去空白后必须匹配 `git version X.Y.Z` 或 `ripgrep X.Y.Z`（92–98 行）。版本探测使用 `--version` 替换参数，不预热首轮、不进入热样本（157–165 行）。
- `time()` 只计 `runner.run(cmd)` 从 `now()` 到返回后的耗时；读取和校验输出发生在计时终点之后（132–137 行），测试通过 `stdout` getter 证明取结果的开销不计入（`searchTiming.test.ts:57–60`）。
- `openMs` 计 `runner.open()` 往返（127–129 行）；首轮 `firstMs` 单独返回；热样本为每命令额外预热一次后的 7 次计时（148–155 行）。
- 时钟必须有限、起点非负且终点不小于起点，否则报「时钟无效」（100–104 行）。`searchPercentiles` 对 7 个样本排序后取 `p50 = sorted[Math.floor(7/2)]`（第 4 个）、`p95 = sorted[Math.ceil(0.95×7)-1]`（第 7 个，即本样本数下为最大值）（106–113 行）。
- 比值按宿主/VM 各自原始分位数独立相除；任一侧 `<= 0`、结果非有限或非正时返回 `null`（115–120 行）。
- 对照按 `results[0]/[1]` 和 `results[2]/[3]` 配对（180–181 行）。两侧版本字符串不同时加警告「跨版本，仅作同命令对照」；`p50Ratio > 3` 加「P50 超过宿主 3 倍」，`p95Ratio > 3` 加「P95 超过宿主 3 倍」；等于 3 不告警（173–175 行）。警告只记录，不抛错。

### 释放与边界

- 无论路径检查、打开、校验、执行还是版本探测失败，`finally` 都会等待 `runner.close()`（183–185 行）；释放本身失败会向上传递（`searchTiming.test.ts:199–201`）。
- 模块不负责超时、取消、并发控制或重试；命令按数组顺序逐个 `await`。测试的假 runner 断言不并发（`searchTiming.test.ts:48`），实现本身要求 runner 自己遵守该约定。
- 注释明确 VM 时间包含 `client.spawn` 桥接和进程协议，不能由差值推算 drvfs 或代理的净开销（122 行）。

## 测试覆盖

`server/scripts/searchTiming.test.ts` 共 6 个用例（204–209 行），使用内存假 runner 和假时钟，不访问文件、工具或 VM（5–6 行注释）：

- 204：核对完整请求顺序、执行路径、参数、显式环境、挂载只开关一次，以及夹具分段和结果字段。
- 205：核对挂载回执、工具路径、两端工作量和版本信息。
- 206：核对首轮、预热、每个热样本和版本查询都要求干净状态与精确命中集合。
- 207：核对工具失败、错误版本、空值和超限输出会被拒绝。
- 208：核对无效时钟、不完整样本及零耗时不报倍数。
- 209：核对打开或运行失败仍释放夹具，以及释放失败向上传递。

已知开发结果：Node 直接运行 6/6 通过，20 处单点变异变红（未提供逐项编号和映射，本文不补写）。未做输出、回执、统计、释放相关的剩余变异，未做正式 Vitest 运行，也未做真实 VM 测量。

## 未测项与风险

- 无生产调用方和真实 `SearchRunner`，未运行真实 WSL/宿主工具，未验证真实挂载、文件系统和工具版本；当前测试只有内存假 runner，不能当作真实性能结论。
- 正式 Vitest 运行和剩余变异（输出、回执、统计、释放）尚未运行；20 处已变红的变异没有逐项记录，不能据此声称全部变异覆盖。
- 历史改造前数据：旧 VM 路径的 `rg` 为宿主 10.15–14.42 倍、`git status` 为 68.02–75.81 倍，超过 3 倍报告线；见 `docs/engine-v2/wiring/H.md:193–200`（rg 摘要另见 `step2-engine-matrix.md:75`）。这是旧 VM 路径的改造前测量，并非本模块或 S3 加速路径的结果。
- 本模块只测 `accelerate === false` 的原生回退回执（68 行），未覆盖 S3 宿主隔离加速方案；历史超线仍要求按计划先报告。
- 脚本固定 1600 文件、20 命中、7 样本、每命令 1 次额外预热和 4 次版本探测（46–52、148–165 行）；更换夹具必须同步修改常量，且没有外部可配的预热/样本数。路径校验只接受盘符绝对宿主路径和单个 `/` 开头的 guest 路径，不覆盖 UNC 或 POSIX 宿主路径。
- 没有超时、取消和重试；`finally` 中 `close()` 抛错会覆盖原始错误，调用方可能拿不到先前失败原因。输出校验把 git 仓库干净和 rg 精确命中集写死，非该夹具的仓库不能直接使用。

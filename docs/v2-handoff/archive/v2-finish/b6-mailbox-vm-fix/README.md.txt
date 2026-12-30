# 假 VM CLI 补丁使用说明

在 0e4b3b90 的可写副本，或 80bfb4c0 合入块 6 后的可写集成副本中，按 ORDER.txt 应用。合并时应保留块 6 的 server/src/engine/host/crashFixture.ts（应用前 blob eff9cad8528ef4e9e6d88d7bc1c78d7ea99ab4e0；管家侧相对共同祖先 3e0487d2 未改此文件）。不要在封存树操作。

```powershell
$p = 'F:/cosyee-arch-work/tools/v2-finish/b6-mailbox-vm-fix/01-fake-vm-cli.patch'
if ((Get-FileHash $p).Hash -ne '21DC996A7FA9E31B9249E0A8BDE56273E56B489EAAC391F30FCA96975FA24629') { throw 'hash mismatch' }
git apply --check --verbose --whitespace=error $p
```

基线预检退出 0、零偏移。集成时同样要求退出 0 且无 offset，再执行 `git apply --whitespace=error $p`。不要放宽离线守卫。针对性复测在 server 下对 src/engine/host/mainMailbox.test.ts 使用 `-t '(重启首条：有行=(true|false)，已记环境扣=(true|false)，(重启时|兑现前|兑现后|换绑)就绪|虚拟机启动中登记使用，排空不重复占用，(关闭|异常退出)后归零|虚拟机启动失败不遗留占用，不吞掉原件|等待虚拟机期间撤回，释放启动门后不投递)$'`。逐例耗时（毫秒）见 passed.log，原异常见 B1-stack.log。全量交重型槽。

生产 Windows x64 仍需按 lock 安装 koffi 3.5.1 及 @koromix/koffi-win32-x64 3.5.1，勿省略平台可选包。源码验证挂载需包含 node_modules/@koromix。另在可写构建副本从仓库根执行 `node server/scripts/build-acp-pipe.mjs`，生成 server/src/engine/adapters/acp/secure-pipe.node。两份原生二进制均不随 Git 合入。打包时保留服务端入口旁 secure-pipe.node 和 windows-native/koffi.node。不要将单进程模拟 CLI 的启动方式用于生产。

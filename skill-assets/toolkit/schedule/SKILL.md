# 持久化定时任务

在需要跨会话保留定时任务、周期运行脚本、到点提醒、安排例行智能体工作，或失败后重试直到成功（例如抢云主机）时使用。不要用 CLI 自带的 `CronCreate` 或 `ScheduleWakeup`，这两种排程在会话结束时失效。

先按下表写任务 spec JSON，再用 `{{W}} schedule create --json <文件路径|->` 创建。传 `-` 从 stdin 读 JSON。字段说明如下。

| 字段 | 取值 |
|---|---|
| `name`、`enabled` | 名称，及是否立即启用（默认启用） |
| `trigger` | `{"type":"cron","expr":"0 9 * * 1-5"}`、`{"type":"interval","everyMs":60000,"jitterMs":5000}` 或 `{"type":"once","at":毫秒时间戳}` |
| `window` | 可选本地时间窗口，例如 `{"start":"09:00","end":"18:00","days":[1,2,3,4,5]}`，周日为 0，可跨午夜 |
| `stop` | 可组合 `onSuccess`、`maxRuns`、`until`（毫秒时间戳）、`maxConsecutiveFailures`（默认连续 5 次失败后暂停） |
| `missed` | `skip` 跳过停服期间错过的触发，`once` 启动后补跑一次。interval 默认 skip，cron 和 once 默认 once |
| `timeoutMs`、`backoff` | 默认超时 30 分钟。启用退避后，失败重试从 30 秒开始，每次翻倍，最长 30 分钟 |
| `judge` | `exit` 按脚本退出码，`match` 还要 `pattern` 和可选 `flags`，`report` 读智能体汇报，`change` 只在归一化输出变化时通知 |
| `notify` | `on` 可含 `success`、`failure`、`attention`、`stopped`，`channels` 可含 `app`、`system`、`session`。可用 `sessionId` 指定通知会话 |
| `machine`、`originSessionId` | 可选执行机器名和来源会话 ID。CLI 默认从当前环境读取来源会话，也可指定 `--origin-session` |
| `payload` | `script` 需要 `shell`（pwsh 或 bash）和 `command`，可加 `cwd`、`env`、`vaultRefs`。 `remind` 需要 `sessionId`、`text`。 `agent` 需要 `prompt`、`cwd`、`backend`、`session`（new 或 reuse），可加 `account`、`model`、`effort`、`sessionId`、`readOnly`（claude 后端不支持）、`maxRunsPerDay`。账号和模型留空时走服务端默认值 |

## 每 60 秒运行脚本，成功即停

```json
{
  "name": "等待云主机就绪",
  "enabled": true,
  "trigger": {"type":"interval","everyMs":60000},
  "stop": {"onSuccess":true,"maxConsecutiveFailures":20},
  "missed": "skip",
  "timeoutMs": 55000,
  "backoff": true,
  "judge": {"type":"exit"},
  "notify": {"on":["success","stopped"],"channels":["app"]},
  "payload": {"kind":"script","shell":"bash","command":"./check-instance.sh","cwd":"/path/to/project"}
}
```

## 每个工作日 9:00 用指定账号和模型运行智能体

将账号、模型和工作目录换成已配置的值。cron 使用执行调度的服务端本地时区。

```json
{
  "name": "工作日项目摘要",
  "enabled": true,
  "trigger": {"type":"cron","expr":"0 9 * * 1-5"},
  "stop": {},
  "missed": "once",
  "judge": {"type":"report"},
  "notify": {"on":["failure","attention"],"channels":["app","session"]},
  "payload": {
    "kind":"agent",
    "prompt":"查看当前工作区的变更，汇报需要人工确认的事项。",
    "cwd":"/path/to/project",
    "backend":"claude",
    "account":"team01",
    "model":"sonnet",
    "effort":"low",
    "session":"new",
    "maxRunsPerDay":1
  }
}
```

## 30 分钟后提醒当前会话

```bash
node -e 'const sessionId = process.env.COSYEE_SESSION_ID; if (!sessionId) throw Error("缺少当前会话 ID"); console.log(JSON.stringify({name:"休息提醒",enabled:true,trigger:{type:"once",at:Date.now()+30*60*1000},stop:{},missed:"once",judge:{type:"exit"},notify:{on:["failure"],channels:["app"]},payload:{kind:"remind",sessionId,text:"30 分钟到了，记得休息。"}}))' | {{W}} schedule create --json -
```

## 命令

- `{{W}} schedule list` 或 `{{W}} schedule get <id>`
- `{{W}} schedule create --json <文件路径|-> [--origin-session <id>]`
- `{{W}} schedule update <id> --json <文件路径|->` 提交完整 spec
- `{{W}} schedule delete <id>`、`pause <id>`、`resume <id>`、`run <id>`
- `{{W}} schedule runs <id> [--limit n]`
- `{{W}} schedule internal`
- `{{W}} schedule preview "0 9 * * 1-5"`
- `{{W}} schedule report --run <runId> --status ok|fail|attention --summary "一句话结果"` 在智能体回合结束前执行，填提示词给出的 runId

脚本需要凭据时，通过 `"vaultRefs":[{"itemId":"条目ID","key":"apiKey","env":"SERVICE_KEY"}]` 注入环境变量。执行机使用自己的 Vault，运行记录会掩码引用到的明文。跨机脚本的 cwd 必须在执行机登记的工作区内。

interval 最短 10 秒。OCI 等云 API 建议至少间隔 60 秒并开启 backoff。用 `{{W}} schedule preview` 检查 cron 接下来几次触发。工具包入口位于 `{{TOOLKIT_DIR}}/SKILL.md`。

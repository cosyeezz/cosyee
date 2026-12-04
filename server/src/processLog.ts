// 进程生命周期日志：启动记录、未捕获异常堆栈、退出码、收到的退出信号，统一带 ISO 时间写到 stderr。
// stderr 已被桌面客户端重定向进 ~/.cosyee/server.log，服务中途退出 / 被重启后可据此查原因。
// 只做观察，不改变 Node 默认崩溃行为：用 uncaughtExceptionMonitor（不吞异常），不注册 uncaughtException / unhandledRejection。

type Write = (line: string) => void;

const defaultWrite: Write = (line) => {
  try {
    process.stderr.write(`${line}\n`);
  } catch {
    // stderr 已关闭时忽略
  }
};

let write: Write = defaultWrite;
let installed = false;

function stamp(): string {
  return new Date().toISOString();
}

function line(msg: string): string {
  return `[${stamp()}] [process] ${msg}`;
}

/** 启动记录里的版本 / commit：打包版传入 version；commit 取 COSYEE_COMMIT（有就带） */
export function startupLine(version?: string): string {
  const parts = [`启动 pid=${process.pid}`, `node=${process.version}`];
  if (version) parts.push(`version=${version}`);
  const commit = process.env.COSYEE_COMMIT?.trim();
  if (commit) parts.push(`commit=${commit}`);
  return line(parts.join(' '));
}

/** 尽早调用一次。重复调用无效。write 仅供测试注入 */
export function installProcessLog(opts: { version?: string; write?: Write } = {}): void {
  if (installed) return;
  installed = true;
  if (opts.write) write = opts.write;
  write(startupLine(opts.version));
  process.on('uncaughtExceptionMonitor', (err, origin) => {
    write(line(`未捕获异常（${origin}）：${err instanceof Error ? (err.stack ?? err.message) : String(err)}`));
  });
  process.on('exit', (code) => {
    write(line(`退出 code=${code} pid=${process.pid}`));
  });
}

/** 收到退出信号（或 /api/shutdown）时由原有的 shutdown 处理调用，只追加一行日志 */
export function logShutdownRequest(source: string): void {
  write(line(`收到退出请求：${source}`));
}

/** 仅测试：恢复初始状态（不移除已注册的 process 监听） */
export function resetProcessLogForTest(): void {
  installed = false;
  write = defaultWrite;
}

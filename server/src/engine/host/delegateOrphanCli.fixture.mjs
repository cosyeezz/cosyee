// 合成 CLI 测试夹具：启动后在收到 "spawn" 指令时拉起一个不自动退出的子进程并回报子进程 PID，
// 供 delegateBackend.orphan.test.ts 实测委派结束后的残留子进程检测。
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const marker = process.argv[2] || 'cosyee-orphan-fixture';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const cmd = line.trim();
  if (cmd === 'spawn') {
    const child = spawn(
      process.execPath,
      ['-e', `const mark = ${JSON.stringify(marker)}; setInterval(() => {}, 60_000);`],
      { windowsHide: true, stdio: 'ignore', detached: true },
    );
    child.unref();
    process.stdout.write(`CHILD_PID=${child.pid ?? 0}\n`);
  } else if (cmd === 'exit') {
    process.exit(0);
  }
});

process.stdout.write(`READY=${process.pid}\n`);

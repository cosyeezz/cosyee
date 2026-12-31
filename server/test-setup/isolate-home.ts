// 每个测试文件都先把 COSYEE_HOME 指到临时目录：只传 stateFile 启动服务的测试，账号根目录
// （agy-accounts / codex-accounts / codebuddy-accounts）仍跟 COSYEE_HOME 走，漏设就会扫到真实的
// ~/.cosyee，把真实账号目录当孤儿清掉（用户的 Antigravity 登录就这样被测试删过）。
// 测试自己设的值照常覆盖它；自己保存 / 还原的，还原回来的也是这个临时目录。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-test-home-'));
process.env.COSYEE_HOME = home;
// Claude 的两个目录默认跟随系统主目录，不随 COSYEE_HOME 改变。
process.env.COSYEE_ACCOUNTS_DIR = path.join(home, '.claude-accounts');
process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = path.join(home, '.claude-subagents');

afterAll(() => {
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch { /* 留在临时目录也无害 */ }
});

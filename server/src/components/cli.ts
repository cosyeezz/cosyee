// 组件命令行入口：服务端没运行时，桌面客户端用 `node server.mjs components <命令>` 检查、安装、更新组件。
// 只管程序本身，不启动 kiro.rs 服务，也不碰服务端（服务端组件由客户端自己更新）。
//   components list [--group g]                           → {"result": {list: [...]}}
//   components summary                                    → {"result": ComponentSummary}
//   components check <id>                                 → {"result": ComponentStatus}
//   components update <id>                                → 若干行 {"log": "..."}，最后 {"result": ComponentStatus}
//   components part <id> <part> install                   → 若干行 {"log": "..."}，最后 {"result": ComponentStatus}
//   components part <id> <part> enable <0|1>              → {"result": ComponentStatus}
//   components part <id> <part> level <level>             → {"result": ComponentStatus}
// 每行一个 JSON，写到 stdout；出错时最后一行是 {"error": "..."}，退出码 1。其它输出一律写 stderr。
import path from 'node:path';
import { BrowserInstall } from '../browser/install.js';
import { AgyCli } from '../delegate/agyCli.js';
import { CodeBuddyCli } from '../delegate/codebuddyCli.js';
import { CodexCli } from '../delegate/codexCli.js';
import { DshCli } from '../delegate/dshCli.js';
import { KiroCli } from '../delegate/kirocliCli.js';
import { PiCli } from '../delegate/piCli.js';
import { GhEngine } from '../gh/engine.js';
import { KiroEngine } from '../kiro/engine.js';
import { officesPack } from '../offices/pack.js';
import { createPackAdapter } from '../pack/adapter.js';
import { PackManager } from '../pack/manager.js';
import { builtinResourceRoot, cosyeeHome } from '../paths.js';
import { toolkitPack } from '../toolkit/pack.js';
import { FfmpegEngine } from '../video/ffmpegEngine.js';
import { YtdlpEngine } from '../video/ytdlpEngine.js';
import { HttpError } from '../workspaces.js';
import { createAgyAdapter } from './agy.js';
import { createBrowserAdapter } from './browser.js';
import { createClaudeAdapter } from './claude.js';
import { createCodeBuddyAdapter } from './codebuddy.js';
import { createCodexAdapter } from './codex.js';
import { type ComponentAdapter, errText } from './common.js';
import { createDshAdapter } from './dsh.js';
import { createFfmpegAdapter } from './ffmpeg.js';
import { createGhAdapter } from './gh.js';
import { createKiroEngineAdapter } from './kiro.js';
import { createKiroCliAdapter } from './kirocli.js';
import { createPiAdapter } from './pi.js';
import { createYtdlpAdapter } from './ytdlp.js';
import { createAndroidAdapter } from './android.js';
import { AndroidService } from '../android/service.js';
import { KernelInstall } from '../proxy/kernel/install.js';
import { createProxyKernelAdapter } from './proxyKernel.js';
import { ComponentUpdater, isComponentGroup } from './updater.js';

const LOG_POLL_MS = 300;

/** 不依赖服务端进程的组件（server 组件除外） */
export function standaloneAdapters(home: () => string = cosyeeHome): ComponentAdapter[] {
  return [
    createClaudeAdapter({ running: () => 0 }),
    createKiroEngineAdapter(new KiroEngine({ rootDir: () => path.join(home(), 'kiro-rs') })),
    createKiroCliAdapter(new KiroCli({})),
    createAgyAdapter(new AgyCli({})),
    createCodexAdapter(new CodexCli({})),
    createCodeBuddyAdapter(new CodeBuddyCli({})),
    createDshAdapter(new DshCli({})),
    createPiAdapter(new PiCli({})),
    createGhAdapter(new GhEngine({ rootDir: () => path.join(home(), 'gh') })),
    createFfmpegAdapter(new FfmpegEngine({ rootDir: () => path.join(home(), 'ffmpeg') })),
    createYtdlpAdapter(new YtdlpEngine({ rootDir: () => path.join(home(), 'yt-dlp') })),
    createPackAdapter(
      new PackManager({
        def: officesPack,
        root: () => path.join(home(), 'offices'),
        packsDir: () => path.join(builtinResourceRoot(home()), 'packs', 'offices'),
      }),
    ),
    createPackAdapter(
      new PackManager({
        def: toolkitPack,
        root: () => path.join(home(), 'toolkit'),
        packsDir: () => path.join(builtinResourceRoot(home()), 'packs', 'toolkit'),
      }),
    ),
    createBrowserAdapter(new BrowserInstall({ rootDir: () => path.join(home(), 'agent-browser') }), {
      busy: () => 0,
      close: async () => {},
    }),
    createAndroidAdapter(new AndroidService({ home: home(), bindHost: '127.0.0.1' })),
    ...(['mihomo', 'xray'] as const).map((k) =>
      createProxyKernelAdapter(new KernelInstall(k, { root: () => path.join(home(), 'proxy', 'bin') }), { busy: () => 0, beforeReplace: async () => {} }),
    ),
  ];
}

export interface ComponentsCliOptions {
  updater?: ComponentUpdater;
  write?: (line: string) => void;
  pollMs?: number;
}

async function streamLogs(
  updater: ComponentUpdater,
  id: string,
  pollMs: number,
  out: (obj: unknown) => void,
  wait: () => Promise<void>,
): Promise<void> {
  let from = 0;
  const flush = () => {
    const r = updater.log(id, from);
    for (const line of r.lines) out({ log: line });
    from = r.next;
  };
  const timer = setInterval(flush, pollMs);
  try {
    await wait();
  } finally {
    clearInterval(timer);
    flush();
  }
}

/** 返回退出码 */
export async function runComponentsCli(args: string[], opts: ComponentsCliOptions = {}): Promise<number> {
  const write = opts.write ?? ((line: string) => process.stdout.write(line + '\n'));
  const out = (obj: unknown) => write(JSON.stringify(obj));
  const updater = opts.updater ?? new ComponentUpdater({ adapters: standaloneAdapters() });
  const [cmd, id] = args;
  try {
    if (cmd === 'list') {
      if (args.length === 1) {
        out({ result: await updater.list() });
        return 0;
      }
      if (args.length === 3 && args[1] === '--group' && args[2]) {
        if (!isComponentGroup(args[2])) {
          out({ error: '未知分组' });
          return 1;
        }
        out({ result: await updater.list(args[2]) });
        return 0;
      }
      out({ error: '用法：components list [--group <group>]' });
      return 1;
    }
    if (cmd === 'summary' && args.length === 1) {
      out({ result: updater.summary() });
      return 0;
    }
    if ((cmd === 'check' || cmd === 'update') && id) {
      if (cmd === 'check') {
        out({ result: await updater.check(id) });
        return 0;
      }
      await updater.update(id);
      await streamLogs(updater, id, opts.pollMs ?? LOG_POLL_MS, out, () => updater.waitForJobs());
      const st = await updater.status(id);
      if (st.job?.state === 'failed') {
        out({ error: st.job.error ?? '更新失败' });
        return 1;
      }
      out({ result: st });
      return 0;
    }
    if (cmd === 'part' && args.length >= 4) {
      const partId = args[2]!;
      const op = args[3]!;
      const val = args[4];
      if (op === 'install' && args.length === 4) {
        await updater.installPart(id!, partId);
        await streamLogs(updater, id!, opts.pollMs ?? LOG_POLL_MS, out, () => updater.waitForPart(id!, partId));
        const st = await updater.status(id!);
        const p = st.parts?.find((x) => x.id === partId);
        if (p?.job?.state === 'failed') {
          out({ error: p.job.error ?? '安装失败' });
          return 1;
        }
        out({ result: st });
        return 0;
      }
      if (op === 'enable' && args.length === 5 && (val === '0' || val === '1')) {
        out({ result: await updater.setPartEnabled(id!, partId, val === '1') });
        return 0;
      }
      if (op === 'level' && args.length === 5 && val) {
        out({ result: await updater.setPartLevel(id!, partId, val) });
        return 0;
      }
    }
    out({
      error:
        '用法：components list [--group <group>] | summary | check <id> | update <id> | part <id> <part> install|enable <0|1>|level <level>',
    });
    return 1;
  } catch (e) {
    out({ error: e instanceof HttpError ? e.message : errText(e) });
    return 1;
  }
}

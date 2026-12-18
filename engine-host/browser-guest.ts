import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { BrowserGuest } from '../server/src/browser/vm/guest.ts';
import type { Link } from '../server/src/engine/contract.ts';
import { acceptWebSocket, createLink, MAX_FRAME_BYTES } from '../server/src/engine/transport/index.ts';

interface BrowserStart {
  type: 'browser';
  key: string;
  uid: number;
  gid: number;
}

const processUid = () => (typeof process.getuid === 'function' ? process.getuid() : undefined);

export function validStart(
  raw: unknown,
  getuid: () => number | undefined = processUid,
): raw is BrowserStart {
  if (!raw || typeof raw !== 'object') return false;
  const value = raw as Record<string, unknown>;
  const uid = value.uid;
  const gid = value.gid;
  const expected = getuid();
  return value.type === 'browser'
    && typeof value.key === 'string'
    && /^[a-zA-Z0-9_-]{1,128}$/.test(value.key)
    && typeof uid === 'number' && Number.isInteger(uid) && uid > 0
    && !(uid >= 1001 && uid <= 1253)
    && typeof gid === 'number' && Number.isInteger(gid) && gid > 0
    && (expected === undefined || expected === uid);
}

export function startBrowserGuest(options: {
  start: BrowserStart;
  link: Link;
  createGuest: (key: string) => Pick<BrowserGuest, 'bind' | 'close'>;
  exit: (code: number) => void;
}) {
  const { start, link, createGuest, exit } = options;
  const guest = createGuest(start.key);
  const unbind = guest.bind(link);
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    unbind();
    void guest.close().finally(() => exit(0));
  };
  link.onState(state => {
    if (state === 'closed') close();
  });
  return guest;
}

/** 沙箱内唯一的 BrowserGuest 宿主入口；由 sandbox.py browser 模式启动。 */
export async function serveBrowserGuest() {
  const start: unknown = JSON.parse(await readFile('/start.json', 'utf8'));
  if (!validStart(start)) throw new Error('浏览器启动配置无效');
  const link = createLink();
  startBrowserGuest({
    start, link,
    createGuest: key => new BrowserGuest(key, spawn),
    exit: code => process.exit(code),
  });

  const server = createServer();
  const ws = new WebSocketServer({ server, perMessageDeflate: false, maxPayload: MAX_FRAME_BYTES + 4 });
  // sandbox.py 先把 /ipc/host 收进 root 控制的 /run/engine/<id>/host，
  // 只有它校验过的桥接进程能到达这个监听器。
  ws.on('connection', socket => void acceptWebSocket(link, socket, () => true));
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen('/ipc/host', () => {
      server.off('error', reject);
      resolveListen();
    });
  });
}

async function main() {
  try {
    await serveBrowserGuest();
  } catch {
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();

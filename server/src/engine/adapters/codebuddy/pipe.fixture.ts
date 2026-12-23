import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Json } from '../acp/rpc.js';

export type Answer = (params: Json) => unknown;

/** 测试用的会话管道：记下收到的参数，按 answer 回复；answer 返回 undefined 就不回。 */
export async function pipeServer(answer: Answer = () => null) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cosyee-pipe-'));
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\cosyee-test-' + randomUUID() : path.join(dir, 'pipe');
  const received: Json[] = [];
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {}).on('close', () => sockets.delete(socket));
    createInterface({ input: socket }).on('error', () => {}).on('line', line => {
      const { id, params } = JSON.parse(line);
      received.push(params);
      const result = answer(params);
      if (result === 'BAD') socket.write('not json\n');
      else if (result === 'CLOSE') socket.destroy();
      else if (result !== undefined) socket.write(JSON.stringify({ id, result }) + '\n');
    });
  });
  await new Promise<void>(resolve => server.listen(address, resolve));
  return { dir, address, received, async close() {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  } };
}

export function run(command: string, args: string[], input = '', shell = false) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, shell });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', reject).on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

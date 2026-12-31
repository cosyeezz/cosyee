// 仅供实验测试：单字节 stdio 往返的传输基线，不含网络、模型推理或虚拟机开机时间。
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import type { VmHost } from '../engine/contract.js';

const echo = 'process.stdin.pipe(process.stdout)';
const samples = 100;

async function probe(start: () => { child: ChildProcess; stop(): Promise<void> }) {
  const coldStart = performance.now();
  const proc = start();
  const { child } = proc;
  const input = child.stdin!;
  const output = child.stdout!;
  const controller = new AbortController();
  const fail = (error: Error) => controller.abort(error);
  const timer = setTimeout(() => fail(new Error('Node echo timeout')), 30_000);
  child.on('error', fail);
  input.on('error', fail);
  child.stderr?.resume();
  let ending = false;
  const closed = new Promise<void>(resolve => child.once('close', code => {
    resolve();
    if (!ending) fail(new Error(`Node echo closed (code=${code})`));
  }));
  try {
    // 每次只发一个字节，收到并核对后才发下一个，避免把批量吞吐当作首字延迟。
    async function ping(begin?: number) {
      const reply = once(output, 'data', { signal: controller.signal });
      const t = begin ?? performance.now();
      input.write('x');
      const [chunk] = await reply;
      const elapsed = performance.now() - t;
      if (chunk.toString() !== 'x') throw new Error('Unexpected Node echo');
      return elapsed;
    }
    const coldMs = await ping(coldStart);
    const hot: number[] = [];
    for (let i = 0; i < samples; i++) hot.push(await ping());
    ending = true;
    const done = once(child, 'close', { signal: controller.signal });
    input.end();
    const [code] = await done;
    if (code !== 0) throw new Error(`Node echo failed (code=${code})`);
    hot.sort((a, b) => a - b);
    return { coldMs, hotP95Ms: hot[Math.ceil(samples * 0.95) - 1] };
  } catch (error) {
    const reason = controller.signal.reason ?? error;
    input.end();
    await proc.stop();
    await closed;
    throw reason;
  } finally {
    clearTimeout(timer);
  }
}

export async function measureLatency(vm: VmHost, netns: string): Promise<void> {
  if (!/^\/run\/netns\/[\w-][\w.-]*$/.test(netns)) throw new Error('Invalid netns path');
  const host = await probe(() => {
    const child = spawn(process.execPath, ['-e', echo], { windowsHide: true, env: {} });
    return { child, async stop() { child.kill(); } };
  });
  const guest = await probe(() => vm.spawn(['nsenter', '--net=' + netns, '--', '/usr/bin/env', '-i',
    'PATH=/usr/local/bin:/usr/bin:/bin', 'node', '-e', echo]));
  console.info('合成首字 echo：仅传输基线，非模型延迟；冷启动从 spawn 起计', {
    hotSamplesPerSide: samples, host, guest,
    guestMinusHost: { coldMs: guest.coldMs - host.coldMs, hotP95Ms: guest.hotP95Ms - host.hotP95Ms },
  });
}

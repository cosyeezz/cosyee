import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ServerMsg } from '@cosyee/shared';
import { Manager } from '../claude/manager.js';
import { createHandler } from '../http.js';
import { Pins } from '../pins.js';
import { Previews } from '../preview.js';
import { Sessions } from '../sessions.js';
import { DotState } from '../state.js';
import { Trash } from '../trash.js';
import { StateStore, Workspaces } from '../workspaces.js';
import { TestStores } from '../../test-setup/state-stores.js';
import { setTailscaleCliForTest } from './cli.js';
import { TransferService, cpTarget, lastError, parseReceiveLine, parseTargets, validTransferName } from './transfer.js';
import { testDual, testSessionStore } from '../engine/testing/testDual.js';

describe('文件传输解析', () => {
  it('解析 file cp --targets', () => {
    const out = '100.64.0.2\twin\n100.64.0.3\tphone\toffline; last seen 7m0s ago\n\n';
    expect(parseTargets(out)).toEqual([
      { ip: '100.64.0.2', name: 'win', online: true, detail: '' },
      { ip: '100.64.0.3', name: 'phone', online: false, detail: 'last seen 7m0s ago' },
    ]);
  });

  it('解析接收输出：粘连的 waiting 前缀、名字里带 as、改名后的路径', () => {
    const dir = '/Users/x/Downloads/Cosyee';
    expect(parseReceiveLine(`waiting for file...waiting for file...wrote a as b.txt as ${dir}/a as b (1).txt (12 bytes)`, dir)).toEqual({
      kind: 'wrote', name: 'a as b.txt', path: `${dir}/a as b (1).txt`, size: 12,
    });
    expect(parseReceiveLine('moved 1/1 files', dir)).toEqual({ kind: 'moved' });
    expect(parseReceiveLine('waiting for file...', dir)).toBeNull();
    expect(parseReceiveLine('getting WaitingFiles: Failed to connect to local Tailscale daemon', dir)).toEqual({
      kind: 'error', message: 'getting WaitingFiles: Failed to connect to local Tailscale daemon',
    });
  });

  it('文件名、目标与错误提取', () => {
    expect(validTransferName('报告 v2.pdf')).toBe(true);
    for (const n of ['', '.', '..', 'a/b', 'a\\b', 'a\nb', 'x'.repeat(256)]) expect(validTransferName(n)).toBe(false);
    expect(cpTarget('100.64.0.2')).toBe('100.64.0.2:');
    expect(cpTarget('fd7a:115c:a1e0::2')).toBe('[fd7a:115c:a1e0::2]:');
    expect(lastError('\x1b[2K\r a.txt 10%\r# warning: x is reportedly offline; trying anyway\ncan\'t send to x: no route\n')).toBe("can't send to x: no route");
  });
});

// 假 tailscale：file cp 把 stdin 存到 $FAKE_TS_OUT，file get 往目录里写一个文件后一直挂着
const FAKE = `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2);
if (a[0] === 'file' && a[1] === 'cp' && a[2] === '--targets') { process.stdout.write('100.64.0.2\\twin\\n'); process.exit(0); }
if (a[0] === 'file' && a[1] === 'cp') {
  const name = a.find((x) => x.startsWith('--name=')).slice(7), target = a[a.length - 1];
  if (target.startsWith('100.64.0.9')) { process.stderr.write("can't send to " + target + ' target is offline\\n'); process.exit(1); }
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => { fs.writeFileSync(path.join(process.env.FAKE_TS_OUT, target + name), Buffer.concat(chunks)); process.exit(0); });
} else if (a[0] === 'file' && a[1] === 'get') {
  const dir = a[a.length - 1];
  if (process.env.FAKE_TS_GET_ERR) {
    process.stdout.write('moved 0/0 files\\ngetting WaitingFiles: pipe not found\\n');
    setTimeout(() => process.stdout.write('waiting for file...'), 300);
    setInterval(() => {}, 1000);
    return;
  }
  fs.writeFileSync(path.join(dir, 'hello.txt'), 'hello');
  process.stdout.write('waiting for file...wrote hello.txt as ' + path.join(dir, 'hello.txt') + ' (5 bytes)\\nmoved 1/1 files\\nwaiting for file...');
  setInterval(() => {}, 1000);
} else { process.exit(2); }
`;

describe('TransferService', () => {
  const stores = new TestStores();
  let tmp: string;
  let svc: TransferService | null = null;
  const msgs: ServerMsg[] = [];
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-transfer-'));
    const cli = path.join(tmp, 'tailscale');
    fs.writeFileSync(cli, FAKE, { mode: 0o755 });
    fs.mkdirSync(path.join(tmp, 'out'));
    process.env.FAKE_TS_OUT = path.join(tmp, 'out');
    setTailscaleCliForTest(cli);
  });
  afterEach(async () => {
    svc?.stop();
    svc = null;
    msgs.length = 0;
    await stores.close();
  });
  afterAll(() => {
    setTailscaleCliForTest(null);
    delete process.env.FAKE_TS_OUT;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const make = () => new TransferService({ dir: path.join(tmp, 'data'), broadcast: (m) => msgs.push(m), defaultReceiveDir: path.join(tmp, 'inbox') });

  it.skipIf(process.platform === 'win32')('列出目标、流式发送并记录，失败也记入历史', async () => {
    svc = make();
    expect(await svc.targets()).toEqual([{ ip: '100.64.0.2', name: 'win', online: true, detail: '' }]);

    const rec = await svc.send(Readable.from([Buffer.from('ab'), Buffer.from('cd')]), '报告.pdf', '100.64.0.2', 'win');
    expect(rec).toMatchObject({ dir: 'out', name: '报告.pdf', size: 4, peer: 'win', ok: true });
    expect(fs.readFileSync(path.join(tmp, 'out', '100.64.0.2:报告.pdf'), 'utf8')).toBe('abcd');

    await expect(svc.send(Readable.from([Buffer.from('x')]), 'a.txt', '100.64.0.9', 'gone')).rejects.toThrow('target is offline');
    await expect(svc.send(Readable.from([]), '../a', '100.64.0.2', null)).rejects.toThrow('文件名不合法');

    const h = svc.state(true).history;
    expect(h.map((r) => [r.name, r.ok])).toEqual([['a.txt', false], ['报告.pdf', true]]);
    // 记录落盘，重新加载还在
    expect(make().state(false).history).toHaveLength(2);
    svc.clearHistory();
    expect(make().state(false).history).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('后台接收：收到文件记入历史并广播，关掉自动接收即停止', async () => {
    svc = make();
    svc.start();
    const deadline = Date.now() + 5000;
    while (!msgs.some((m) => m.t === 'transfer.changed' && m.received) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    const got = msgs.find((m) => m.t === 'transfer.changed' && m.received);
    expect(got && got.t === 'transfer.changed' && got.received).toMatchObject({
      dir: 'in', name: 'hello.txt', size: 5, peer: null, path: path.join(tmp, 'inbox', 'hello.txt'), ok: true,
    });
    expect(svc.state(true).receiver).toBe('running');

    await svc.update({ autoReceive: false });
    expect(svc.state(true)).toMatchObject({ receiver: 'off', autoReceive: false });
    await expect(svc.update({ receiveDir: 'relative/dir' })).rejects.toThrow('绝对路径');
  });

  it.skipIf(process.platform === 'win32')('后台接收：--loop 出错后重试成功，状态回到接收中', async () => {
    process.env.FAKE_TS_GET_ERR = '1';
    // 上一个用例把 autoReceive 关掉并落盘了，这里从默认设置开始
    fs.rmSync(path.join(tmp, 'data', 'settings.json'), { force: true });
    try {
      svc = make();
      svc.start();
      const wait = async (ok: () => boolean) => {
        const deadline = Date.now() + 5000;
        while (!ok() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      };
      await wait(() => svc!.state(true).receiver === 'error');
      expect(svc.state(true)).toMatchObject({ receiver: 'error', receiverError: 'getting WaitingFiles: pipe not found' });
      await wait(() => svc!.state(true).receiver === 'running');
      expect(svc.state(true)).toMatchObject({ receiver: 'running', receiverError: null });
    } finally {
      delete process.env.FAKE_TS_GET_ERR;
    }
  });

  it('HTTP：按路径发送校验文件；上传复用 Taildrop', async () => {
    svc = make();
    svc.clearHistory();
    const store = stores.track(new StateStore(path.join(tmp, 'state.json')));
    const dots = new DotState(store);
    const pins = new Pins(store);
    const sessions = new Sessions(dots);
    let port = 0;
    const handler = createHandler({
      port: () => port, version: 'test', webDist: null, workspaces: new Workspaces(store), sessions,
      manager: new Manager({ sessionStore: testSessionStore(), dual: testDual(), dots, sessions, pins }), account: { get: async () => null }, usage: { get: async () => null },
      pricing: { table: () => ({ fetchedAt: 0, source: 'builtin', models: [] }) }, store, previews: new Previews(), pins,
      trash: new Trash(store, dots, pins), transfer: svc,
    });
    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      vi.spyOn(svc, 'targets').mockResolvedValue([{ ip: '100.64.0.2', name: 'win', online: true, detail: '' }]);
      const postPath = (file: string) => fetch(base + '/api/transfer/send-path', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ target: '100.64.0.2', path: file }),
      });
      expect((await postPath('relative')).status).toBe(400);
      expect((await postPath(tmp)).status).toBe(400);
      expect((await postPath(path.join(tmp, 'missing'))).status).toBe(400);
      const sample = path.join(fs.realpathSync(tmp), 'sample.txt');
      fs.writeFileSync(sample, 'file bytes');
      const send = vi.spyOn(svc, 'send').mockImplementationOnce(async (stream, name, ip, peer, progress) => {
        let bytes = '';
        for await (const chunk of stream) bytes += chunk.toString();
        expect(bytes).toBe('file bytes');
        expect(ip).toBe('100.64.0.2');
        progress?.(bytes.length);
        return { id: 'test', dir: 'out', name, size: bytes.length, peer, path: null, at: '', ok: true };
      });
      const response = await postPath(sample);
      expect(response.status).toBe(200);
      expect((await response.text()).trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
        { size: 10, sent: 0 }, { size: 10, sent: 10 }, { record: { name: 'sample.txt', ok: true } },
      ]);
      send.mockRestore();
      if (process.platform === 'win32') return; // 下方的假 CLI 使用 Unix shebang
      const ok = await fetch(`${base}/api/transfer/send?target=100.64.0.2&name=${encodeURIComponent('照片.jpg')}&peer=win`, { method: 'POST', body: 'jpeg-bytes' });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ name: '照片.jpg', size: 10, peer: 'win', ok: true });
      expect(fs.readFileSync(path.join(tmp, 'out', '100.64.0.2:照片.jpg'), 'utf8')).toBe('jpeg-bytes');

      expect((await fetch(`${base}/api/transfer/send?target=win&name=a.txt`, { method: 'POST', body: 'x' })).status).toBe(400);
      const bad = await fetch(`${base}/api/transfer/send?target=100.64.0.9&name=a.txt`, { method: 'POST', body: 'x' });
      expect(bad.status).toBe(502);
      expect(((await bad.json()) as { error: string }).error).toContain('target is offline');

      const st = (await (await fetch(`${base}/api/transfer/state`)).json()) as { local: boolean; history: unknown[] };
      expect(st.local).toBe(true);
      expect(st.history).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { createHandler, type HttpDeps } from '../http.js';
import { EXT_MARKER, extStatus, installExt } from './extInstall.js';

const dirs: string[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-ext-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 模拟随包扩展：dist 里只有产物；同级放一个不该被复制的 key.pem */
function fixture() {
  const root = temp();
  const src = path.join(root, 'dist');
  fs.mkdirSync(path.join(src, 'icons'), { recursive: true });
  fs.writeFileSync(path.join(src, 'manifest.json'), JSON.stringify({ name: 'Cosyee', version: '0.1.0', key: 'PUB' }));
  fs.writeFileSync(path.join(src, 'background.js'), 'console.log(1)');
  fs.writeFileSync(path.join(src, 'icons', 'a.png'), 'png');
  fs.writeFileSync(path.join(root, 'key.pem'), 'PRIVATE');
  return { src, dir: path.join(root, 'home', 'chrome-extension') };
}

it('安装、hash 判断最新与有更新、重装清掉旧文件、只复制 dist', () => {
  const loc = fixture();
  const before = extStatus(loc, true);
  expect(before.installed).toBeNull();
  expect(before.bundled).toMatchObject({ version: '0.1.0' });
  expect(before.upToDate).toBe(false);

  installExt(loc);
  const after = extStatus(loc, true);
  expect(after.installed?.hash).toBe(after.bundled?.hash);
  expect(after.upToDate).toBe(true);
  expect(fs.readFileSync(path.join(loc.dir, 'manifest.json'), 'utf8')).toContain('"key":"PUB"');
  expect(fs.existsSync(path.join(loc.dir, 'icons', 'a.png'))).toBe(true);
  expect(fs.existsSync(path.join(loc.dir, 'key.pem'))).toBe(false);
  expect(fs.existsSync(path.join(loc.dir, EXT_MARKER))).toBe(true);

  fs.writeFileSync(path.join(loc.src, 'background.js'), 'console.log(2)');
  fs.rmSync(path.join(loc.src, 'icons'), { recursive: true });
  const stale = extStatus(loc, true);
  expect(stale.upToDate).toBe(false);
  expect(stale.installed).not.toBeNull();

  fs.writeFileSync(path.join(loc.dir, 'leftover.js'), 'old');
  installExt(loc);
  expect(extStatus(loc, true).upToDate).toBe(true);
  expect(fs.readFileSync(path.join(loc.dir, 'background.js'), 'utf8')).toBe('console.log(2)');
  expect(fs.existsSync(path.join(loc.dir, 'leftover.js'))).toBe(false);
  expect(fs.existsSync(path.join(loc.dir, 'icons'))).toBe(false);
  // 临时目录与旧目录都清干净
  expect(fs.readdirSync(path.dirname(loc.dir))).toEqual(['chrome-extension']);
});

it('安装包缺失时状态为 null、安装报错', () => {
  const root = temp();
  const loc = { src: path.join(root, 'nope'), dir: path.join(root, 'chrome-extension') };
  expect(extStatus(loc, true)).toMatchObject({ bundled: null, installed: null, upToDate: false });
  expect(() => installExt({ ...loc, src: null })).toThrow('安装包缺失');
});

it('HTTP：不要求保险箱、远程不能安装和打开、本机打开前自动安装', async () => {
  const loc = fixture();
  const opened: string[] = [];
  let port = 0;
  const handler = createHandler({
    authToken: 'session', port: () => port, tabsExt: { ...loc, open: (d: string) => { opened.push(d); } },
  } as unknown as HttpDeps);
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  const call = (route: string, headers: Record<string, string> = {}, method = 'GET') =>
    fetch('http://127.0.0.1:' + port + '/api/tabs/' + route, {
      method, headers: { 'x-cosyee-token': 'session', 'content-type': 'application/json', ...headers },
      body: method === 'POST' ? '{}' : undefined,
    });
  try {
    expect((await call('extension', { 'x-cosyee-token': 'wrong' })).status).toBe(403);
    const st = await call('extension');
    expect(st.status).toBe(200);
    expect(await st.json()).toMatchObject({ local: true, installed: null, dir: loc.dir });

    const remote = { 'x-forwarded-for': '100.64.0.2' };
    expect(await (await call('extension', remote)).json()).toMatchObject({ local: false });
    expect((await call('extension/install', remote, 'POST')).status).toBe(403);
    expect((await call('extension/open', remote, 'POST')).status).toBe(403);
    expect(fs.existsSync(loc.dir)).toBe(false);
    expect((await call('extension/nope', {}, 'POST')).status).toBe(404);

    const res = await call('extension/open', {}, 'POST');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ upToDate: true, local: true });
    expect(opened).toEqual([loc.dir]);
    expect((await call('extension/install', {}, 'POST')).status).toBe(200);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

// /api/android/* 路由（http.ts 按前缀分派到这里）。接口清单见 shared/src/android.ts 顶部注释。
// 管理接口允许本机与已鉴权的远程页面；/api/android/remote* 只允许 fromLocal（会在本机拉起 scrcpy）；
// GET /api/android/share 放行 tailnet 对端（共享开关打开或临时授权有效、Tailscale 模式）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { HttpError } from '../workspaces.js';
import { TAILSCALE_MODE } from '../security.js';
import type { AndroidService } from './service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

export interface AndroidRouteCtx {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  p: string;
  q: URLSearchParams;
  android: AndroidService | undefined;
  bindHost: string;
  local: boolean;
  readJson: (req: IncomingMessage) => Promise<Json>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

const APK_LIMIT = 4 * 1024 * 1024 * 1024;

const bad = (e: unknown) => (e instanceof HttpError ? e : new HttpError(400, e instanceof Error ? e.message : String(e)));

/** 请求体（APK）流式存到 dir，超过上限或中断就删掉 */
async function saveUpload(req: IncomingMessage, dir: string, name: string): Promise<string> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > APK_LIMIT) throw new HttpError(413, 'APK 超过 4GB');
  const base = path.basename(name || 'app.apk').replace(/[^\w.\-]/g, '_') || 'app.apk';
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${crypto.randomUUID()}-${base.endsWith('.apk') ? base : `${base}.apk`}`);
  let size = 0;
  try {
    await pipeline(
      req,
      async function* (src: AsyncIterable<Buffer>) {
        for await (const c of src) {
          size += c.length;
          if (size > APK_LIMIT) throw new HttpError(413, 'APK 超过 4GB');
          yield c;
        }
      },
      fs.createWriteStream(file),
    );
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
  if (size === 0) {
    fs.rmSync(file, { force: true });
    throw new HttpError(400, '没有收到 APK 内容');
  }
  return file;
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string') throw new HttpError(400, `${name} 必须是字符串`);
  return v;
};

function machineName(value: unknown): string {
  if (typeof value !== 'string' || !value || /[^A-Za-z0-9._-]/.test(value)) throw new HttpError(400, '机器名只能包含字母、数字、点、下划线和短横线');
  return value;
}

export async function androidRoutes(c: AndroidRouteCtx): Promise<void> {
  const { req, res, method, p, q, sendJson } = c;
  const svc = c.android;
  if (!svc) throw new HttpError(404, '未找到');

  // 对端可访问
  if (method === 'GET' && p === '/api/android/share') {
    if (!c.local && c.bindHost !== TAILSCALE_MODE) throw new HttpError(404, '未找到');
    try {
      return sendJson(res, 200, await svc.shareInfo(q.get('list') !== '1'));
    } catch (e) {
      throw bad(e);
    }
  }

  try {
    if (method === 'GET' && p === '/api/android/state') return sendJson(res, 200, await svc.state());

    if (method === 'POST' && p === '/api/android/avd') {
      const body = await c.readJson(req);
      svc.create(str(body.name, 'name'), str(body.preset, 'preset'));
      return sendJson(res, 200, { ok: true });
    }

    const avd = /^\/api\/android\/avd\/([^/]+)(?:\/([a-z]+))?$/.exec(p);
    if (avd) {
      const name = decodeURIComponent(avd[1]!);
      const action = avd[2];
      if (method === 'DELETE' && !action) {
        await svc.remove(name);
        return sendJson(res, 200, { ok: true });
      }
      if (method !== 'POST' || !action) throw new HttpError(404, '未找到');
      const body = await c.readJson(req);
      switch (action) {
        case 'start':
          await svc.start(name, { cold: body.cold === true, wipe: body.wipe === true, headless: !c.local });
          break;
        case 'stop':
          await svc.stop(name);
          break;
        case 'rename':
          await svc.rename(name, str(body.target, 'target'));
          break;
        case 'clone':
          await svc.clone(name, str(body.target, 'target'));
          break;
        case 'backup':
          await svc.backup(name);
          break;
        case 'restore':
          await svc.restore(name, str(body.file, 'file'));
          break;
        case 'phone':
          svc.setPhone(name, body.number === null ? null : str(body.number, 'number'));
          break;
        case 'carrier':
          svc.setCarrier(name, body.mccmnc === null ? null : str(body.mccmnc, 'mccmnc'));
          break;
        case 'proxy':
          if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值');
          await svc.setProxy(name, { enabled: body.enabled, url: typeof body.url === 'string' ? body.url : '' });
          break;
        default:
          throw new HttpError(404, '未找到');
      }
      return sendJson(res, 200, { ok: true });
    }

    const dev = /^\/api\/android\/device\/(emulator-\d{4,5})\/([a-z]+)$/.exec(p);
    if (dev) {
      const serial = dev[1]!;
      const action = dev[2];
      if (method === 'GET' && action === 'screenshot') {
        const png = await svc.screenshot(serial);
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length, 'cache-control': 'no-store' });
        res.end(png);
        return;
      }
      if (method === 'POST' && action === 'install') {
        const file = await saveUpload(req, svc.uploadDir(), q.get('name') ?? '');
        try {
          await svc.installApk(serial, file);
        } finally {
          fs.rmSync(file, { force: true });
        }
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'POST' && action === 'sms') {
        const body = await c.readJson(req);
        await svc.sms(serial, str(body.from, 'from'), str(body.text, 'text'));
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'POST' && action === 'open') {
        const body = await c.readJson(req);
        if (body.kind !== 'settings' && body.kind !== 'play') throw new HttpError(400, 'kind 只能是 settings 或 play');
        await svc.open(serial, body.kind);
        return sendJson(res, 200, { ok: true });
      }
      throw new HttpError(404, '未找到');
    }

    if (method === 'POST' && p === '/api/android/share') {
      const body = await c.readJson(req);
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值');
      svc.setShare(body.enabled);
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && p === '/api/android/share/grant') {
      svc.grantShare();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/android/remote' || p.startsWith('/api/android/remote/')) {
      if (!c.local) throw new HttpError(403, '安卓模拟器投屏只能在这台机器上操作');
    }
    if (method === 'GET' && p === '/api/android/remote') return sendJson(res, 200, await svc.remotes());
    if (method === 'GET' && p === '/api/android/remote/avds') {
      return sendJson(res, 200, await svc.remoteAvds(machineName(q.get('machine'))));
    }
    if (method === 'POST' && p === '/api/android/remote/start') {
      const body = await c.readJson(req);
      await svc.remoteStart(machineName(body.machine), str(body.avd, 'avd'));
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'GET' && p === '/api/android/remote/mirror') return sendJson(res, 200, svc.mirrors());
    if (method === 'POST' && p === '/api/android/remote/mirror') {
      const body = await c.readJson(req);
      return sendJson(res, 200, await svc.mirror(str(body.machine, 'machine'), str(body.serial, 'serial')));
    }
    const mir = /^\/api\/android\/remote\/mirror\/([\w-]+)$/.exec(p);
    if (method === 'DELETE' && mir) {
      svc.stopMirror(mir[1]!);
      return sendJson(res, 200, { ok: true });
    }
  } catch (e) {
    throw bad(e);
  }
  throw new HttpError(404, '未找到');
}

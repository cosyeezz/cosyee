import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fault } from '../engine/contract.ts';

/**
 * 定位 bundleHost 产物目录：打包态在 server.mjs 同目录的 engine-host/，
 * 开发态在 server/dist/engine-host/。
 */
export function locateEngineHost(moduleUrl: string = import.meta.url): string {
  const here = path.dirname(fileURLToPath(moduleUrl));
  const candidates = [
    path.join(here, 'engine-host'),
    path.resolve(here, '..', '..', 'dist', 'engine-host'),
  ];
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'host.mjs'))) return dir;
  }
  throw fault('ENGINE_UNAVAILABLE', `找不到引擎宿主产物，源码运行请先执行 npm run build:engine-host：${candidates.join(' 或 ')}`);
}

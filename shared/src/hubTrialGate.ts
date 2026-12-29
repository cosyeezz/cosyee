// 仅 Electron 主进程与 utilityProcess 共用，不从浏览器入口导出。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface HubTrial {
  enabled: true;
  dataRoot: string;
  workspace: string;
  engine: 'claude';
}

interface DesktopContext {
  packaged: boolean;
  dev: boolean;
  userData: string;
  host: unknown;
  authToken: unknown;
}

function reject(): never { throw new Error('管家隔离试用配置不合规，已停止启动'); }

// 不接受网络路径、设备路径、相对路径或 Windows 名称别名。
function absolute(value: unknown): string {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')
    || /^[\\/]{2}/.test(value) || value.split(/[\\/]/).some(s => s === '..' || s === '.')
    || (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(value)
      || /:|[. ](?:[\\/]|$)/.test(value.slice(2))))) reject();
  return path.resolve(value);
}

// 生产目录可能尚未创建。只允许普通 ENOENT；坏链接、无权限等不能当作不存在。
function physical(dir: string): string {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
    const parent = path.dirname(dir);
    if (parent === dir) reject();
    return path.join(physical(parent), path.basename(dir));
  }
  return fs.realpathSync.native(dir);
}

function separate(a: string, b: string) {
  const inside = (x: string, y: string) => {
    const rel = path.relative(x.normalize().toLowerCase(), y.normalize().toLowerCase());
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
  };
  if (inside(a, b) || inside(b, a)) reject();
}

export function validateTrial(input: unknown, ctx: DesktopContext): HubTrial {
  if (ctx.packaged !== true || ctx.dev !== false || ctx.host !== '127.0.0.1'
    || typeof ctx.authToken !== 'string' || !/^[a-f0-9]{32,}$/i.test(ctx.authToken)) reject();
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype
    || Object.keys(input).sort().join(',') !== 'dataRoot,enabled,engine,workspace') reject();
  const raw = input as Partial<HubTrial>;
  if (raw.enabled !== true || raw.engine !== 'claude') reject();
  const root = absolute(raw.dataRoot);
  const workspace = absolute(raw.workspace);
  const dirs = [root, workspace, absolute(path.join(os.homedir(), '.cosyee')), absolute(ctx.userData)];
  const real = dirs.map(physical);
  for (let i = 0; i < 2; i++) {
    if (!fs.statSync(dirs[i]).isDirectory() || path.relative(dirs[i], real[i]) !== '') reject();
    for (let j = i + 1; j < dirs.length; j++) {
      separate(dirs[i], dirs[j]);
      separate(real[i], real[j]);
    }
  }
  // 当前阶段只允许预建空目录，避免读取旧库或沿目录内链接写出去。
  const dir = fs.opendirSync(root);
  try { if (dir.readSync()) reject(); } finally { dir.closeSync(); }
  return { enabled: true, dataRoot: root, workspace, engine: raw.engine };
}

export function stripTrialEnv(env: NodeJS.ProcessEnv) {
  for (const key of Object.keys(env)) if (/^COSYEE_.*TRIAL/i.test(key)) delete env[key];
  return env;
}

// 显式请求不走会容错补号的 config.json；错误也不能回落到常规启动。
export function parseTrial(text: string, desktop: Omit<DesktopContext, 'host' | 'authToken'>) {
  let value: unknown;
  try { value = JSON.parse(text); } catch { reject(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject();
  const { host, authToken, ...input } = value as Record<string, unknown>;
  const trial = validateTrial(input, { ...desktop, host, authToken });
  return { trial, token: authToken as string };
}

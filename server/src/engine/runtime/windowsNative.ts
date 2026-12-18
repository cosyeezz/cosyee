import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const KOFFI_VERSION = '3.5.1';
// 官方 @koromix/koffi-win32-x64 的原生入口。构建和首次加载都校验解包后的文件。
const sha256 = '196305a93e64abcdbf4eec855df93546903c2dc31c511e076e609c9ceb7856e1';

export function verifyWindowsNative(bytes: Uint8Array): void {
  if (createHash('sha256').update(bytes).digest('hex') !== sha256)
    throw new Error(`koffi ${KOFFI_VERSION} win32-x64 原生文件 SHA-256 不匹配`);
}

export function windowsNativePath(): string {
  const file = fileURLToPath(import.meta.url);
  // 只有源码树允许查找本地依赖。发布包缺件时禁止向上搜索 node_modules 或回退到开发路径。
  if (!file.endsWith(join(sep, 'server/src/engine/runtime/windowsNative.ts')))
    return join(dirname(file), 'windows-native', 'koffi.node');
  const server = join(dirname(file), '../../..');
  const addon = 'node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node';
  const local = join(server, addon);
  return existsSync(local) ? local : join(server, '..', addon);
}

let cached: unknown;

export function loadWindowsNative(): unknown {
  return cached ??= loadVerifiedNative();
}

function loadVerifiedNative(): unknown {
  if (process.platform !== 'win32' || process.arch !== 'x64')
    throw new Error(`koffi ${KOFFI_VERSION} 仅支持 win32-x64 宿主，当前为 ${process.platform}-${process.arch}`);

  const file = windowsNativePath();
  try {
    if (statSync(file).size !== 1_520_640) throw new Error('原生文件大小不匹配');
    verifyWindowsNative(readFileSync(file));
    const native = createRequire(import.meta.url)(file);
    if (native?.version !== KOFFI_VERSION || typeof native.load !== 'function' || typeof native.address !== 'function')
      throw new Error(`原生模块版本或接口不匹配，实际版本 ${native?.version}`);
    return native;
  } catch (cause) {
    throw new Error(`加载 koffi ${KOFFI_VERSION} win32-x64 失败（${file}）：${cause instanceof Error ? cause.message : cause}`, { cause });
  }
}

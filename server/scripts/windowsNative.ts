import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KOFFI_VERSION, verifyWindowsNative, windowsNativePath } from '../src/engine/runtime/windowsNative.ts';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const pkg = '@koromix/koffi-win32-x64';

// npm ci 在非 Windows 构建机上跳过平台可选包。只取锁定的官方归档，验完再在内存中读取单个条目。
async function downloadWindowsNative(): Promise<Buffer> {
  const lock = JSON.parse(await readFile(join(repo, 'package-lock.json'), 'utf8'));
  const pinned = lock.packages[`node_modules/${pkg}`];
  const url = `https://registry.npmjs.org/${pkg}/-/koffi-win32-x64-${KOFFI_VERSION}.tgz`;
  if (pinned?.version !== KOFFI_VERSION || pinned.resolved !== url || !pinned.integrity?.startsWith('sha512-'))
    throw new Error(`package-lock.json 缺少 ${pkg}@${KOFFI_VERSION} 的官方地址或 SHA-512`);

  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!response.ok || !response.body) throw new Error(`下载 ${pkg} 失败：HTTP ${response.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new Error(`${pkg} 归档过大`);
    chunks.push(chunk);
  }
  const archive = Buffer.concat(chunks);
  if ('sha512-' + createHash('sha512').update(archive).digest('base64') !== pinned.integrity)
    throw new Error(`${pkg} 归档 SHA-512 不匹配`);

  const { list } = await import('tar');
  const binary: Buffer[] = [];
  const parser = list({
    strict: true,
    onReadEntry(entry) {
      if (entry.type === 'File' && entry.path === 'package/win32_x64/koffi.node')
        entry.on('data', chunk => binary.push(chunk));
    },
  });
  const done = once(parser, 'end');
  parser.end(archive);
  await done;
  return Buffer.concat(binary);
}

export async function packageWindowsNative(out: string): Promise<void> {
  const file = windowsNativePath();
  const binary = existsSync(file) ? await readFile(file) : await downloadWindowsNative();
  verifyWindowsNative(binary);
  const license = await readFile(join(repo, 'node_modules/koffi/LICENSE.txt'));
  if (createHash('sha256').update(license).digest('hex') !== '22bcbbbacd739b026a8dc484f62a31484ce4c4e31f3408b60b29b4e41d62b290')
    throw new Error(`koffi ${KOFFI_VERSION} 许可 SHA-256 不匹配`);
  const dir = join(out, 'windows-native');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'koffi.node'), binary);
  await writeFile(join(dir, 'LICENSE.txt'), license);
}

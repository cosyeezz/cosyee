import { watch } from 'node:fs';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = fileURLToPath(new URL('.', import.meta.url));
const watching = process.argv.includes('--watch');
const options = {
  absWorkingDir: root,
  entryPoints: { background: 'src/background/index.ts', popup: 'src/popup/index.tsx', pair: 'src/pair/index.tsx' },
  bundle: true,
  format: 'esm',
  outdir: 'dist',
  minify: !watching,
  alias: { '@icons': fileURLToPath(new URL('../icons', import.meta.url)) },
  loader: { '.svg': 'dataurl', '.woff2': 'file', '.woff': 'file', '.png': 'file' },
  logLevel: 'info',
};

// 只复制公开资源，避免把签名私钥打进 dist。
async function copyAssets() {
  await cp(root + 'public', root + 'dist', { recursive: true });
  await cp(root + 'manifest.json', root + 'dist/manifest.json');
}

// 唯一删除入口必须紧跟撤销日志中的空文件夹检查。
async function checkBookmarks(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = dir + '/' + entry.name;
    if (entry.isDirectory()) await checkBookmarks(path);
    else if (/\.[jt]sx?$/.test(path)) {
      let source = await readFile(path, 'utf8');
      if (path === root + 'src/bookmarks/index.ts') {
        source = source.replace(/if \(node && !node\.url && !\(await chrome\.bookmarks\.getChildren\(id\)\)\.length\)\s+await chrome\.bookmarks\.remove\(id\);/, '');
      }
      if (/bookmarks\s*\.\s*remove(?:Tree)?\s*\(/.test(source)) throw new Error('禁止删除书签 ' + path);
    }
  }
}
await checkBookmarks(root + 'src');
await mkdir(root + 'dist', { recursive: true });
await copyAssets();
if (watching) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  watch(root + 'public', { recursive: true }, copyAssets);
  watch(root + 'manifest.json', copyAssets);
} else if (process.argv.includes('--preview')) {
  // 开发预览：模拟后台，产物在 dist-preview，不进扩展包。
  await mkdir(root + 'dist-preview', { recursive: true });
  await esbuild.build({ ...options, entryPoints: { preview: 'src/dev/preview.ts' }, outdir: 'dist-preview', minify: false });
  const html = (await readFile(root + 'public/popup.html', 'utf8')).replace('popup.css', 'preview.css').replace('popup.js', 'preview.js');
  await writeFile(root + 'dist-preview/index.html', html);
} else {
  await esbuild.build(options);
}

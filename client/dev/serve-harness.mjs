#!/usr/bin/env node
// 客户端标题栏 + 工具箱外壳的本地验证服务器。
// 用法：node client/dev/serve-harness.mjs [--port 4179]
// 把 client/src-tauri/src/toolbox.js + titlebar.js 替换 __HOME__ / __OS__=windows 后挂在 /shell.js。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const tauriSrc = path.join(repoRoot, 'client', 'src-tauri', 'src');
const harnessHtml = path.join(__dirname, 'toolbox-harness.html');
const tokensCss = path.join(repoRoot, 'web', 'src', 'styles', 'tokens.css');

const portArgIdx = process.argv.indexOf('--port');
const port = portArgIdx >= 0 && process.argv[portArgIdx + 1] ? Number(process.argv[portArgIdx + 1]) : 4179;

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
  if (url.pathname === '/' || url.pathname === '/toolbox-harness.html') {
    const html = fs.readFileSync(harnessHtml, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }
  if (url.pathname === '/shell.js') {
    const os = url.searchParams.get('os') || 'windows';
    const toolbox = fs.readFileSync(path.join(tauriSrc, 'toolbox.js'), 'utf8');
    const titlebar = fs.readFileSync(path.join(tauriSrc, 'titlebar.js'), 'utf8');
    const combined = `${toolbox}\n${titlebar}`
      .replaceAll('__HOME__', 'http://tauri.localhost/')
      .replaceAll('__OS__', os);
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(combined);
    return;
  }
  if (url.pathname === '/tokens.css') {
    const css = fs.existsSync(tokensCss) ? fs.readFileSync(tokensCss, 'utf8') : '';
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(css);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Toolbox harness listening on http://127.0.0.1:${port}/`);
});

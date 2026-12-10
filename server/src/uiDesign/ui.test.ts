import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const here = path.dirname(fileURLToPath(import.meta.url));
const scriptsDir = path.join(here, 'assets', 'scripts');
const uiScript = path.join(scriptsDir, 'ui.mjs');

function detectBrowser(): string | null {
  const probe = spawnSync(
    process.execPath,
    ['-e', "import('./lib.mjs').then(m => process.stdout.write(m.findBrowser())).catch(() => process.exit(1))"],
    { cwd: scriptsDir, encoding: 'utf8' },
  );
  if (probe.status !== 0) return null;
  const p = (probe.stdout || '').trim();
  return p || null;
}

const hasBrowser = Boolean(detectBrowser());

async function runUi(args: string[]): Promise<Record<string, any>> {
  const { stdout } = await execFileAsync(process.execPath, [uiScript, ...args], {
    timeout: 60_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim());
}

function readPngSize(filePath: string): { width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) {
    throw new Error(`不是有效的 PNG 文件: ${filePath}`);
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

const PAGES: Record<string, string> = {
  '/states': `<!doctype html>
<html><head><meta charset="utf-8"><style>
  body { margin: 0; padding: 32px; background: #141414; color: #f5f5f5; font: 14px/1.4 system-ui, sans-serif; }
  #card { width: 240px; padding: 16px; background: #222; border-radius: 8px; }
  #card.active { background: #1d4ed8; }
  #toggle { margin-top: 8px; padding: 6px 12px; background: #333; color: #fff; border: 0; }
</style></head>
<body>
  <div id="card">
    <div class="title">State Card</div>
    <button id="toggle" onclick="document.getElementById('card').classList.toggle('active')">Toggle</button>
  </div>
</body></html>`,

  '/scroll': `<!doctype html>
<html><head><meta charset="utf-8"><style>
  html, body { margin: 0; padding: 0; height: 2600px; background: #0000ff; }
  #edge { position: absolute; left: 4px; top: 4px; width: 100px; height: 60px; background: #22c55e; }
  #ref { position: absolute; left: 200px; top: 40px; width: 120px; height: 80px; background: #ff0000; }
  #target { position: absolute; left: 60px; top: 1200px; width: 120px; height: 80px; background: #ff0000; }
</style></head>
<body>
  <div id="edge"></div>
  <div id="ref"></div>
  <div id="target"></div>
</body></html>`,

  '/check': `<!doctype html>
<html><head><meta charset="utf-8"><style>
  body { margin: 0; padding: 20px; background: #ffffff; color: #111111; font: 14px/1.4 system-ui, sans-serif; }
  #clipped { width: 60px; white-space: nowrap; overflow: hidden; }
  #low-contrast { margin-top: 16px; color: #cccccc; background: #ffffff; }
  #misalign-list { margin-top: 16px; }
  #misalign-list .row { height: 24px; }
  #misalign-list .r1 { margin-left: 10px; }
  #misalign-list .r2 { margin-left: 11px; }
</style></head>
<body>
  <div id="clipped">这是一段非常长会被容器水平截断的文本内容</div>
  <div id="low-contrast">低对比度灰字</div>
  <div id="misalign-list">
    <div class="row r1">第一行内容</div>
    <div class="row r2">第二行错位1px</div>
  </div>
</body></html>`,

  '/clipped-cases': `<!doctype html>
<html><head><meta charset="utf-8"><style>
  body { margin: 0; padding: 20px; background: #ffffff; color: #111111; font: 14px/1.4 system-ui, sans-serif; }
  #fold-wrap { width: 200px; overflow: hidden; }
  #fold-wrap .inner { width: 220px; }
  #fold-wrap .ok-text { width: 180px; margin: 0; }
  #empty-switch { margin-top: 12px; width: 28px; height: 16px; overflow: hidden; padding: 0; border: 0; background: #222; }
  #empty-switch .knob { display: block; width: 40px; height: 16px; }
  #ellipsis-clipped { margin-top: 12px; width: 72px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style></head>
<body>
  <section id="fold-wrap">
    <div class="inner"><p class="ok-text">容器内完整显示的文字</p></div>
  </section>
  <button id="empty-switch"><span class="knob"></span></button>
  <div id="ellipsis-clipped">这是一段会被省略号真正截断的长文本内容</div>
</body></html>`,

  '/align-cases': `<!doctype html>
<html><head><meta charset="utf-8"><style>
  body { margin: 0; padding: 20px; background: #ffffff; color: #111111; font: 14px/1.4 system-ui, sans-serif; }
  .right-col { width: 240px; display: flex; flex-direction: column; align-items: flex-end; gap: 4px; }
  .right-col .r-a { width: 120px; text-align: right; }
  .right-col .r-b { width: 160px; text-align: right; margin-right: 2px; }
  .inline-row { margin-top: 16px; display: flex; align-items: center; gap: 6px; }
  .inline-row .ico { width: 16px; height: 16px; margin-top: 2px; background: #111; }
  .inline-row .lbl { font-size: 14px; line-height: 20px; height: 20px; }
  .cards { margin-top: 16px; display: flex; gap: 12px; }
  .card { box-sizing: border-box; width: 140px; height: 60px; padding: 10px; border: 1px solid #ccc; }
  .card .title { font-weight: 600; }
  .btns { margin-top: 16px; display: flex; gap: 12px; }
  .btn { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; padding: 0; border: 1px solid #ccc; background: #fff; }
</style></head>
<body>
  <div class="right-col">
    <div class="r-a">右对齐项一</div>
    <div class="r-b">右对齐项二偏2px</div>
  </div>
  <div class="inline-row">
    <span class="ico"></span>
    <span class="lbl">行内文字标签</span>
  </div>
  <div class="cards">
    <div class="card"><div class="title">卡片标题一</div></div>
    <div class="card" style="height: 63px; padding-left: 12px;"><div class="title">卡片标题二</div></div>
  </div>
  <div class="btns">
    <button class="btn"><svg width="24" height="24" viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" fill="#111"/></svg></button>
    <button class="btn"><svg width="24" height="24" viewBox="0 0 24 24"><rect x="8" y="4" width="12" height="12" fill="#111"/></svg></button>
  </div>
</body></html>`,

  '/align-clean': `<!doctype html>
<html><head><meta charset="utf-8"><style>
  body { margin: 0; padding: 20px; background: #ffffff; color: #111111; font: 14px/1.4 system-ui, sans-serif; }
  .cards { display: flex; gap: 12px; }
  .card { box-sizing: border-box; width: 140px; height: 60px; padding: 10px; border: 1px solid #ccc; display: flex; align-items: center; gap: 8px; }
  .wrap-cards { margin-top: 16px; display: flex; align-items: flex-start; gap: 12px; }
  .wrap-card { box-sizing: border-box; width: 120px; padding: 10px; border: 1px solid #ccc; line-height: 20px; }
  .tree { margin-top: 16px; }
  .tree-row { width: 160px; height: 24px; line-height: 24px; }
  .tree-row.lvl1 { margin-left: 16px; }
  .tree-row.lvl2 { margin-left: 32px; }
</style></head>
<body>
  <div class="cards">
    <div class="card"><svg width="20" height="20" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" fill="#111"/></svg><span>对齐卡片一</span></div>
    <div class="card"><svg width="20" height="20" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" fill="#111"/></svg><span>对齐卡片二</span></div>
  </div>
  <div class="wrap-cards">
    <div class="wrap-card">单行内容</div>
    <div class="wrap-card">这是一段会自动换行导致高度明显不同的多行内容</div>
  </div>
  <div class="tree">
    <div class="tree-row">根节点</div>
    <div class="tree-row lvl1">一级子节点</div>
    <div class="tree-row lvl2">二级子节点</div>
  </div>
</body></html>`,

  '/attr-sel': `<!doctype html>
<html><head><meta charset="utf-8"><style>
  body { margin: 0; padding: 32px; background: #141414; color: #f5f5f5; font: 14px/1.4 system-ui, sans-serif; }
  [data-block="x"] { width: 180px; height: 90px; background: #2563eb; }
</style></head>
<body>
  <div data-block="x">Attr Block</div>
</body></html>`,

  '/hover': `<!doctype html>
<html><head><meta charset="utf-8"><style>
  body { margin: 0; padding: 40px; background: #111; }
  #hover-btn {
    width: 140px; height: 48px; border: 0;
    background: rgb(34, 34, 34); color: #fff;
    font: 600 14px/48px system-ui, sans-serif;
  }
  #hover-btn:hover { background: rgb(225, 29, 72); }
</style></head>
<body>
  <button id="hover-btn">Hover Me</button>
</body></html>`,

  '/motion': `<!doctype html>
<html><head><meta charset="utf-8"><style>
  body { margin: 0; padding: 40px; background: #111; color: #fff; }
  #go, #alt { padding: 6px 12px; margin-right: 8px; }
  #stage { margin-top: 24px; width: 420px; height: 120px; position: relative; background: #1e1e1e; }
  #box {
    position: absolute; left: 20px; top: 30px; width: 60px; height: 60px;
    background: #38bdf8; border-radius: 8px; transform-origin: center;
  }
</style></head>
<body>
  <button id="go">Run</button>
  <button id="alt">Alt</button>
  <div id="stage"><div id="box"></div></div>
  <script>
    const box = document.getElementById('box');
    let rafId = 0;
    function runAnim(distance, durMs) {
      cancelAnimationFrame(rafId);
      const t0 = performance.now();
      function tick(now) {
        const p = Math.min(1, (now - t0) / durMs);
        const eased = 1 - Math.pow(1 - p, 3);
        const x = distance * eased;
        const s = 1 + 0.12 * Math.sin(p * Math.PI);
        box.style.transform = 'translateX(' + x.toFixed(2) + 'px) scale(' + s.toFixed(3) + ')';
        if (p < 1) rafId = requestAnimationFrame(tick);
      }
      rafId = requestAnimationFrame(tick);
    }
    document.getElementById('go').addEventListener('click', () => runAnim(220, 320));
    document.getElementById('alt').addEventListener('click', () => runAnim(120, 260));
  </script>
</body></html>`,
};

describe.skipIf(!hasBrowser)('ui.mjs 实机集成测试', () => {
  let server: http.Server;
  let baseUrl = '';
  let tmpDir = '';

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-script-test-'));
    server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const html = PAGES[urlPath];
      if (!html) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('shot 支持 --states、--sel、--sheet（长边 <= 1568）', async () => {
    const prefix = path.join(tmpDir, 'states', 'card');
    const res = await runUi([
      'shot', `${baseUrl}/states`, prefix,
      '--states', 'idle=;;active=click:#toggle',
      '--sel', '#card',
      '--widths', '900,600',
      '--height', '600',
      '--wait', '100',
    ]);

    expect(res.cmd).toBe('shot');
    expect(res.items).toHaveLength(4);
    expect(res.items.map((x: any) => `${x.state}/${x.width}`)).toEqual([
      'idle/900', 'idle/600', 'active/900', 'active/600',
    ]);
    for (const item of res.items) {
      expect(fs.existsSync(item.file)).toBe(true);
      expect(item.clip).toBeTruthy();
      expect(item.clip.width).toBeGreaterThanOrEqual(240 + 32);
    }
    expect(typeof res.sheet).toBe('string');
    expect(fs.existsSync(res.sheet)).toBe(true);
    const sheetSize = readPngSize(res.sheet);
    expect(Math.max(sheetSize.width, sheetSize.height)).toBeLessThanOrEqual(1568);
  }, 60_000);

  it('先滚动页面再裁剪位置准确（文档坐标与负坐标收缩均无错位）', async () => {
    const scrolledPrefix = path.join(tmpDir, 'scroll-base', 'box');
    const refPrefix = path.join(tmpDir, 'scroll-cur', 'box');
    const edgePrefix = path.join(tmpDir, 'scroll-edge', 'edge');

    const scrolledRes = await runUi([
      'shot', `${baseUrl}/scroll`, scrolledPrefix,
      '--pre', 'window.scrollTo(0, 1000)',
      '--clip', '#target',
      '--pad', '0',
      '--widths', '800',
      '--height', '600',
      '--wait', '100',
      '--sheet=false',
    ]);
    expect(scrolledRes.items[0].clip).toEqual({ x: 60, y: 1200, width: 120, height: 80 });
    expect(readPngSize(scrolledRes.items[0].file)).toEqual({ width: 120, height: 80 });

    // 与页面顶部同尺寸同颜色参考块逐像素比对，确认裁到的是目标红块而非蓝底或偏移区域
    const refRes = await runUi([
      'shot', `${baseUrl}/scroll`, refPrefix,
      '--clip', '#ref',
      '--pad', '0',
      '--widths', '800',
      '--height', '600',
      '--wait', '100',
      '--sheet=false',
    ]);
    const diffRes = await runUi([
      'diff', path.dirname(scrolledPrefix), path.dirname(refPrefix),
      path.join(tmpDir, 'scroll-diff', 'out'),
      '--threshold', '0.001',
    ]);
    expect(diffRes.total).toBe(1);
    expect(diffRes.changed).toEqual([]);

    // 负坐标（left=4, top=4, pad=16 -> raw x=-12, y=-12）裁剪宽高同步收缩，不向右/下偏移
    const edgeRes = await runUi([
      'shot', `${baseUrl}/scroll`, edgePrefix,
      '--sel', '#edge',
      '--pad', '16',
      '--widths', '800',
      '--height', '600',
      '--wait', '100',
      '--sheet=false',
    ]);
    expect(edgeRes.items[0].clip).toEqual({ x: 0, y: 0, width: 120, height: 80 });
    expect(readPngSize(edgeRes.items[0].file)).toEqual({ width: 120, height: 80 });
  }, 60_000);

  it('check 能报出截断、低对比度、1px 错位三类问题', async () => {
    const res = await runUi([
      'check', `${baseUrl}/check`,
      '--widths', '800',
      '--height', '600',
      '--wait', '100',
    ]);

    expect(res.cmd).toBe('check');
    expect(res.checks.counts.clipped).toBeGreaterThanOrEqual(1);
    expect(res.checks.counts.contrast).toBeGreaterThanOrEqual(1);
    expect(res.checks.counts.misalign).toBeGreaterThanOrEqual(1);

    const contrastIssue = res.checks.issues.find((i: any) => i.kind === 'contrast');
    expect(contrastIssue).toBeTruthy();
    expect(contrastIssue.ratio).toBeLessThan(4.5);

    const misalignIssue = res.checks.issues.find((i: any) => i.kind === 'misalign');
    expect(misalignIssue).toBeTruthy();
    expect(misalignIssue.delta).toBe(1);
  }, 60_000);

  it('clipped 对 overflow:hidden 容器内完整文字不误报，真截断的 ellipsis 文本仍上报', async () => {
    const res = await runUi([
      'check', `${baseUrl}/clipped-cases`,
      '--widths', '600',
      '--height', '400',
      '--wait', '100',
    ]);

    expect(res.cmd).toBe('check');
    const clippedIssues = res.checks.issues.filter((i: any) => i.kind === 'clipped');
    expect(res.checks.counts.clipped).toBe(1);
    expect(clippedIssues).toHaveLength(1);
    expect(clippedIssues[0].selector).toBe('div#ellipsis-clipped');
  }, 60_000);

  it('check 能检出右边缘/行内居中/同类模块位置与高度/图标偏心五类对齐偏差', async () => {
    const res = await runUi([
      'check', `${baseUrl}/align-cases`,
      '--widths', '800',
      '--height', '600',
      '--wait', '100',
    ]);

    expect(res.cmd).toBe('check');
    expect(res.checks.counts['misalign-right']).toBeGreaterThanOrEqual(1);
    expect(res.checks.counts['misalign-center']).toBeGreaterThanOrEqual(1);
    expect(res.checks.counts['module-offset']).toBeGreaterThanOrEqual(1);
    expect(res.checks.counts['height-mismatch']).toBeGreaterThanOrEqual(1);
    expect(res.checks.counts['icon-offset']).toBeGreaterThanOrEqual(1);

    const modIssue = res.checks.issues.find((i: any) => i.kind === 'module-offset');
    expect(modIssue).toBeTruthy();
    expect(modIssue.axis).toBe('x');
    expect(modIssue.delta).toBe(2);

    const iconIssue = res.checks.issues.find((i: any) => i.kind === 'icon-offset');
    expect(iconIssue).toBeTruthy();
    expect(Math.max(iconIssue.dx, iconIssue.dy)).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it('check 对完全对齐卡片、换行高度差>=14px 与 16px 树形缩进不误报对齐偏差', async () => {
    const res = await runUi([
      'check', `${baseUrl}/align-clean`,
      '--widths', '800',
      '--height', '600',
      '--wait', '100',
    ]);

    expect(res.cmd).toBe('check');
    const alignKinds = [
      'misalign',
      'misalign-right',
      'misalign-center',
      'module-offset',
      'height-mismatch',
      'icon-offset',
    ];
    for (const kind of alignKinds) {
      expect(res.checks.counts[kind] ?? 0, `expected 0 for ${kind}`).toBe(0);
    }
  }, 60_000);

  it('shot 的 --sel 支持属性选择器 [data-block=x] 裁剪', async () => {
    const prefix = path.join(tmpDir, 'attr-sel', 'block');
    const res = await runUi([
      'shot', `${baseUrl}/attr-sel`, prefix,
      '--sel', '[data-block=x]',
      '--pad', '0',
      '--widths', '600',
      '--height', '400',
      '--wait', '100',
      '--sheet=false',
    ]);

    expect(res.cmd).toBe('shot');
    expect(res.items).toHaveLength(1);
    expect(res.items[0].clip).toEqual({ x: 32, y: 32, width: 180, height: 90 });
    expect(readPngSize(res.items[0].file)).toEqual({ width: 180, height: 90 });
  }, 60_000);

  it('hover: 动作能让 CSS :hover 真正生效', async () => {
    const res = await runUi([
      'probe', `${baseUrl}/hover`,
      '--act', 'hover:#hover-btn',
      '--sel', '#hover-btn',
      '--props', 'backgroundColor',
      '--ms', '150',
      '--width', '600',
      '--height', '400',
      '--wait', '100',
    ]);

    const colors = res.samples.map((s: any) => s.backgroundColor);
    expect(colors).toContain('rgb(225, 29, 72)');
  }, 60_000);

  it('rec 默认输出 9 帧关键帧，支持 --spec summary、--ghost、--scenario 及 compare --stack v', async () => {
    const recPrefix = path.join(tmpDir, 'rec', 'move');
    const recRes = await runUi([
      'rec', `${baseUrl}/motion`, recPrefix,
      '--act', 'click:#go',
      '--sel', '#box',
      '--ms', '600',
      '--width', '640',
      '--height', '480',
      '--wait', '100',
      '--ghost',
      '--spec', 'duration=100-700,overshoot<=15,scale<=1.5,settle<=700',
    ]);

    expect(recRes.cmd).toBe('rec');
    expect(recRes.frameCount).toBe(9);
    expect(recRes.timesMs).toHaveLength(9);
    expect(fs.existsSync(recRes.file)).toBe(true);
    expect(typeof recRes.ghost).toBe('string');
    expect(fs.existsSync(recRes.ghost)).toBe(true);
    expect(recRes.summary).toBeTruthy();
    expect(recRes.summary.durationMs).toBeGreaterThan(0);
    expect(recRes.summary.maxScale).toBeGreaterThan(1);
    expect(recRes.summary.pass).toBe(true);
    expect(recRes.summary.fails).toEqual([]);

    // 多场景 --scenario 每个场景占一行
    const scPrefix = path.join(tmpDir, 'rec-sc', 'multi');
    const scRes = await runUi([
      'rec', `${baseUrl}/motion`, scPrefix,
      '--scenario', 'fast=click:#go',
      '--scenario', 'short=click:#alt',
      '--sel', '#box',
      '--frames', '4',
      '--ms', '500',
      '--width', '640',
      '--height', '480',
      '--wait', '100',
    ]);
    expect(scRes.scenarios).toHaveLength(2);
    expect(scRes.scenarios.map((s: any) => s.name)).toEqual(['fast', 'short']);
    expect(fs.existsSync(scRes.file)).toBe(true);

    // compare --stack v 上下堆叠
    const cmpOut = path.join(tmpDir, 'cmp', 'vertical.png');
    const cmpRes = await runUi([
      'compare', recRes.ghost, recRes.ghost, cmpOut,
      '--labels', 'before,after',
      '--stack', 'v',
    ]);
    expect(cmpRes.stack).toBe('v');
    expect(fs.existsSync(cmpOut)).toBe(true);
    const ghostSize = readPngSize(recRes.ghost);
    const cmpSize = readPngSize(cmpOut);
    expect(cmpSize.height).toBeGreaterThan(ghostSize.height * 2);
  }, 90_000);

  it('diff 能在浏览器 canvas 中检出差异并输出差异总览图', async () => {
    const baseDir = path.join(tmpDir, 'diff-base');
    const curDir = path.join(tmpDir, 'diff-cur');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(curDir, { recursive: true });

    const normalRes = await runUi([
      'shot', `${baseUrl}/hover`, path.join(tmpDir, 'diff-src', 'a'),
      '--sel', '#hover-btn',
      '--pad', '0',
      '--widths', '600',
      '--height', '400',
      '--wait', '100',
      '--sheet=false',
    ]);
    const hoveredRes = await runUi([
      'shot', `${baseUrl}/hover`, path.join(tmpDir, 'diff-src', 'b'),
      '--pre', 'hover:#hover-btn',
      '--sel', '#hover-btn',
      '--pad', '0',
      '--widths', '600',
      '--height', '400',
      '--wait', '100',
      '--sheet=false',
    ]);

    fs.copyFileSync(normalRes.items[0].file, path.join(baseDir, 'same.png'));
    fs.copyFileSync(normalRes.items[0].file, path.join(curDir, 'same.png'));
    fs.copyFileSync(normalRes.items[0].file, path.join(baseDir, 'btn.png'));
    fs.copyFileSync(hoveredRes.items[0].file, path.join(curDir, 'btn.png'));

    const diffPrefix = path.join(tmpDir, 'diff-out', 'report');
    const diffRes = await runUi([
      'diff', baseDir, curDir, diffPrefix,
      '--threshold', '0.005',
    ]);

    expect(diffRes.cmd).toBe('diff');
    expect(diffRes.total).toBe(2);
    expect(diffRes.changed).toHaveLength(1);
    expect(diffRes.changed[0].file).toBe('btn.png');
    expect(diffRes.changed[0].ratio).toBeGreaterThan(0.5);
    expect(typeof diffRes.sheet).toBe('string');
    expect(fs.existsSync(diffRes.sheet)).toBe(true);
  }, 60_000);
});

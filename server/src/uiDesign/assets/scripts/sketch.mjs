// 灰阶线框图与示意图渲染（由 ui.mjs 的 sketch 子命令调用，零依赖，Node >= 22）
// 用法:
//   ui.mjs sketch <src.html> [--out <png>] [--width <px>] [--scale <n>]
//   ui.mjs sketch new <file> [--force]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchBrowser, navigateAndWait, sleep, toPosixPath } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CSS_PATH = path.resolve(HERE, '..', 'sketch.css');

const STARTER_TEMPLATE = `<div class="sk">
  <section class="sk-v"><h2>现状</h2><p>当前布局简述</p>
    <div class="sk-panel">
      <div class="sk-row"><span class="sk-h sk-grow">标题</span><span class="sk-muted">状态</span></div>
      <div class="sk-row"><span class="sk-grow">条目一</span><i class="sk-sw"></i></div>
      <div class="sk-row"><span class="sk-grow sk-muted">条目二</span><i class="sk-sw off"></i></div>
    </div>
  </section>

  <section class="sk-v"><h2>方案 A · 紧凑</h2><p>一句话说明核心改动</p>
    <div class="sk-panel">
      <div class="sk-row"><span class="sk-num">2</span><span class="sk-muted sk-grow">项启用</span><span class="sk-n">1</span></div>
      <div class="sk-chips"><span class="sk-chip"><i class="sk-dot"></i>条目一</span><span class="sk-chip off"><i class="sk-dot off"></i>条目二</span></div>
    </div>
    <div class="sk-notes"><div><span class="sk-n">1</span>关键变化说明</div></div>
  </section>
</div>
`;

function parseRenderArgs(args) {
  let src = '';
  let out = '';
  let width = 1600;
  let scale = 1;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') return { help: true };
    if (a === '--out') {
      if (!args[i + 1]) throw new Error('--out 缺少路径参数');
      out = args[++i];
    } else if (a.startsWith('--out=')) {
      out = a.slice(6);
    } else if (a === '--width') {
      if (!args[i + 1]) throw new Error('--width 缺少像素值');
      width = Number(args[++i]);
    } else if (a.startsWith('--width=')) {
      width = Number(a.slice(8));
    } else if (a === '--scale') {
      if (!args[i + 1]) throw new Error('--scale 缺少缩放倍数');
      scale = Number(args[++i]);
    } else if (a.startsWith('--scale=')) {
      scale = Number(a.slice(8));
    } else if (a.startsWith('-')) {
      throw new Error(`未知参数: ${a}`);
    } else if (!src) {
      src = a;
    } else {
      throw new Error(`多余的位置参数: ${a}`);
    }
  }

  if (!src) throw new Error('请指定线稿源文件 <src.html>');
  if (!Number.isFinite(width) || width < 100 || width > 8000) {
    throw new Error(`--width 需在 100–8000 之间，收到: ${width}`);
  }
  if (!Number.isFinite(scale) || scale <= 0 || scale > 4) {
    throw new Error(`--scale 需在 (0, 4] 之间，收到: ${scale}`);
  }

  const srcAbs = path.resolve(src);
  const parsed = path.parse(srcAbs);
  const outPng = out ? path.resolve(out) : path.join(parsed.dir, `${parsed.name}.png`);
  const outParsed = path.parse(outPng);
  const outHtml = path.join(outParsed.dir, `${outParsed.name}.preview.html`);

  return { help: false, srcAbs, outPng, outHtml, width: Math.round(width), scale };
}

function buildHtml(fragment, css, title) {
  const safeTitle = String(title).replace(/[<>&"]/g, '');
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${safeTitle}</title>
<style>
${css}
</style>
</head>
<body>
<div id="sk-root">
${fragment}
</div>
</body>
</html>
`;
}

async function renderSketch(args) {
  const opts = parseRenderArgs(args);
  if (opts.help) return null;
  if (!fs.existsSync(opts.srcAbs)) {
    throw new Error(`源文件不存在: ${opts.srcAbs}`);
  }

  const fragment = fs.readFileSync(opts.srcAbs, 'utf8');
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  const html = buildHtml(fragment, css, path.parse(opts.srcAbs).name);

  fs.mkdirSync(path.dirname(opts.outPng), { recursive: true });
  fs.writeFileSync(opts.outHtml, html, 'utf8');

  const session = await launchBrowser({
    width: opts.width,
    height: 900,
    deviceScaleFactor: opts.scale,
  });

  try {
    const { cdp } = session;
    await navigateAndWait(cdp, pathToFileURL(opts.outHtml).href, 80);

    const size = await cdp.evaluate(`(async () => {
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
      const root = document.getElementById('sk-root');
      const r = root ? root.getBoundingClientRect() : { width: document.body.scrollWidth, height: document.body.scrollHeight };
      return { width: Math.max(1, Math.ceil(r.width)), height: Math.max(1, Math.ceil(r.height)) };
    })()`);

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: size.width,
      height: size.height,
      deviceScaleFactor: opts.scale,
      mobile: false,
    });
    await sleep(50);

    const shot = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 },
    });

    fs.writeFileSync(opts.outPng, Buffer.from(shot.data, 'base64'));

    return {
      png: toPosixPath(opts.outPng),
      html: toPosixPath(opts.outHtml),
      width: Math.round(size.width * opts.scale),
      height: Math.round(size.height * opts.scale),
    };
  } finally {
    await session.close();
  }
}

function newSketch(args) {
  let file = '';
  let force = false;
  for (const a of args) {
    if (a === '-h' || a === '--help') return null;
    if (a === '--force') force = true;
    else if (a.startsWith('-')) throw new Error(`未知参数: ${a}`);
    else if (!file) file = a;
    else throw new Error(`多余的位置参数: ${a}`);
  }
  if (!file) throw new Error('请指定目标文件路径 <file>');
  const abs = path.resolve(file);
  if (fs.existsSync(abs) && !force) {
    throw new Error(`文件已存在（加 --force 可覆盖）: ${abs}`);
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, STARTER_TEMPLATE, 'utf8');
  return { file: toPosixPath(abs) };
}

export async function cmdSketch(argv) {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    return null;
  }
  if (argv[0] === 'new') {
    return newSketch(argv.slice(1));
  }
  if (argv[0] === 'render') {
    return renderSketch(argv.slice(1));
  }
  return renderSketch(argv);
}

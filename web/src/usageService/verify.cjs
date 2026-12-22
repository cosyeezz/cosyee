const assert = require('node:assert/strict');
assert.equal(globalThis.observationGuard, process.cwd());
assert(!process.permission.has('child') && !process.permission.has('worker'));
const staticOnly = process.argv.length === 3 && process.argv[2] === 'static';
assert(process.argv.length === 2 || staticOnly);
const { createHash } = require('node:crypto');
const ts = require('typescript'), path = require('node:path'), fs = require('node:fs');
const base = path.resolve(__dirname, '../..');
const config = ts.readConfigFile(path.join(base, 'tsconfig.json'), ts.sys.readFile);
const { options, errors } = ts.parseJsonConfigFileContent({ ...config.config, include: ['src/usageService/**/*.tsx'] }, ts.sys, base);
const host = ts.createCompilerHost(options);
host.getCurrentDirectory = () => base;
const program = ts.createProgram(['preview.tsx', 'synthetic.ts'].map(file => path.join(__dirname, file)), options, host);
const issues = [...errors, ...ts.getPreEmitDiagnostics(program)];
if (issues.length) throw Error(ts.formatDiagnostics(issues, { getCanonicalFileName: x => x, getCurrentDirectory: () => base, getNewLine: () => '\n' }));
console.log('UI typecheck passed');
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<div id="usage-root"></div>', { url: 'https://invalid.test/' });
for (const name of ['window', 'document', 'HTMLElement', 'Node', 'MutationObserver']) globalThis[name] = dom.window[name];
if (staticOnly) document.getElementById('usage-root').dataset.sample = 'static';
const load = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText, file);
require.extensions['.tsx'] = require.extensions['.ts'] = load;
require.extensions['.css'] = () => {};
const { synthetic, demoAccount, demoSession } = require('./synthetic.ts');
const { Denied } = require('./port.ts');
const text = () => document.body.textContent;
const buttons = () => [...document.querySelectorAll('button')];
const click = label => {
  const button = buttons().find(el => el.textContent === label && !el.disabled);
  assert(button, `Not found: ${label} in ${text().slice(0, 300)}`);
  button.click();
};
async function wait(label) {
  for (let i = 0; i < 300; i++) {
    if (text().includes(label)) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`Missing ${label}: ${text().slice(0, 300)}`);
}
// Only capture the synthetic preview. Never serialize the loader, React state or a live form.
const snapshots = new Map();
const policy = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
const resources = /@import|url\s*\(|image-set\s*\(|@font-face|<\/style/i;
const styles = ['../styles/tokens.css', '../ui/kit/kit.css', 'usage.css']
  .map(file => fs.readFileSync(path.resolve(__dirname, file), 'utf8')).join('\n')
  // The shared grain token embeds an SVG data URL. Static evidence permits no images.
  .replace(/^\s*--mat-grain:\s*url\("data:image\/svg\+xml,[^"\r\n]*"\);/m, '\n  --mat-grain: none;');
assert(!resources.test(styles), 'Static evidence requires resource-free CSS');
function capture(name) {
  const root = document.querySelector('.us-preview').cloneNode(true);
  assert(root.querySelector('.us-view') && !root.textContent.includes('正在查询…'));
  for (const form of root.querySelectorAll('form')) form.replaceWith(...form.childNodes);
  for (const button of root.querySelectorAll('button')) button.type = 'button';
  root.setAttribute('inert', '');
  for (const element of [root, ...root.querySelectorAll('*')]) {
    assert(/^(main|aside|section|article|header|div|span|b|strong|h2|h3|p|br|details|summary|label|input|button)$/.test(element.localName), element.localName);
    for (const attr of element.attributes) {
      assert(/^(class|inert|type|disabled|value|required|placeholder|role|open|title|style|aria-[\w-]+|data-[\w-]+)$/.test(attr.name), attr.name);
      if (attr.name === 'style') assert(!resources.test(attr.value));
    }
  }
  const choices = [...root.querySelectorAll('.us-choices')];
  const pressed = group => [...group.querySelectorAll('.ui-chip.is-selected[aria-pressed="true"]')].map(el => el.textContent);
  assert.equal(pressed(choices[0]).length, 2);
  const tab = { '账号总览': '总览', '分页明细': '请求明细', '主子任务': '主子任务' }[name];
  if (tab) assert.deepEqual(pressed(choices[1]), [tab]);
  if (name === '账号总览') assert.deepEqual(pressed(choices[0]), ['账号', '常规']);
  assert(!snapshots.has(name));
  snapshots.set(name, root.outerHTML);
}
function writeEvidence() {
  const root = globalThis.observationGuard;
  assert.equal(fs.realpathSync.native(root), root);
  assert.match(path.basename(root), /^cosyee-obs-[a-zA-Z0-9]{6}$/);
  assert.equal(snapshots.size, 12);
  const head = theme => `<!doctype html><html lang="zh-CN"${theme === 'light' ? ' data-theme="light"' : ''}><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width,initial-scale=1"><title>合成用量 · 静态证据</title>`;
  const gallery = [...snapshots.values()].join('\n');
  const sums = [];
  const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (staticOnly) {
    assert(!gallery.includes('十万笔'));
    assert(snapshots.has('小样本'));
  }
  for (const width of [340, 390, 768, 1280]) for (const theme of ['dark', 'light']) {
    const html = `${head(theme)}<style>${styles}\nbody{margin:0;width:${width}px;background:var(--bg)}.us-preview+.us-preview{margin-top:var(--sp-6)}</style></head><body>${gallery}</body></html>`;
    const parsed = new JSDOM(html);
    try {
      const doc = parsed.window.document;
      assert.equal(doc.querySelector('meta[http-equiv]').content, policy);
      assert.equal(doc.documentElement.dataset.theme ?? 'dark', theme);
      assert.equal(parsed.window.getComputedStyle(doc.documentElement).colorScheme, theme);
      assert.match(doc.body.textContent, /非模型生成速度.*分母：发送 → 结束/);
      assert.equal(doc.querySelectorAll('style').length, 1);
      assert.equal(doc.querySelectorAll('.us-preview[inert]').length, snapshots.size);
      assert(!doc.querySelector('script,link,form,iframe,object,embed,[src],[href],[srcset]'));
    } finally { parsed.window.close(); }
    const file = path.join(root, `usage-${theme === 'light' ? 'light-' : ''}${width}.html`);
    fs.writeFileSync(file, html, { flag: 'wx' });
    assert.equal(fs.readFileSync(file, 'utf8'), html);
    if (staticOnly) sums.push(`${hash(file)}  ${path.basename(file)}\n`);
    console.log('Static HTML only', file, fs.statSync(file).size);
  }
  if (staticOnly) {
    assert.equal(sums.length, 8);
    const manifest = path.join(root, 'SHA256SUMS');
    fs.writeFileSync(manifest, sums.join(''), { flag: 'wx' });
    assert.equal(fs.readFileSync(manifest, 'utf8'), sums.join(''));
    const digest = `${hash(manifest)}  SHA256SUMS\n`;
    fs.writeFileSync(`${manifest}.sha256`, digest, { flag: 'wx' });
    assert.equal(fs.readFileSync(`${manifest}.sha256`, 'utf8'), digest);
    console.log(sums.join('') + digest);
  }
  console.log('Captured states:', [...snapshots.keys()].join(', '));
}
async function verify() {
  const signal = new AbortController().signal;
  const q = { filter: { ...demoSession, days: 180, descendants: true }, page: 1 };
  let access = true;
  const port = synthetic('normal', () => access);
  const page = await port.query(q, signal);
  assert.equal(page.children, 2);
  assert(page.detailCount < page.totals.requests);
  assert.equal(page.totals.requests, page.tasks.reduce((sum, t) => sum + t.totals.requests, 0));
  assert.equal(page.own.requests, (await port.query({ ...q, filter: { ...q.filter, descendants: false } }, signal)).totals.requests);
  const id = page.rows[0].id;
  const sample = await port.detail(q, id, signal);
  assert.equal(sample.estimate, null);
  assert.equal(JSON.parse(await port.exportPage(q, signal)).rows.length, 10);
  await assert.rejects(port.detail({ ...q, page: 2 }, id, signal), Denied);
  access = false;
  for (const op of [port.query(q, signal), port.detail(q, id, signal), port.exportPage(q, signal)]) await assert.rejects(op, Denied);
  const large = await synthetic('large').query({ filter: { ...demoAccount, days: 180 }, page: 1 }, signal);
  assert(large.totals.requests > 40000 && large.rows.length === 10);
  const cancellation = new AbortController();
  const pending = synthetic('large').query(q, cancellation.signal);
  cancellation.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  const narrowed = await synthetic().query({ filter: { ...demoSession, days: 30, model: 'Atlas', task: 'T1', risk: true }, page: 1 }, signal);
  assert(narrowed.rows.length && narrowed.rows.every(r => r.warnings.length && r.session === 'S1' && r.model === 'Atlas' && r.task === 'T1'));
  const all = { filter: { ...demoAccount, days: 7, allAccounts: true }, page: 1 };
  const demo = synthetic();
  const ranked = await demo.query(all, signal);
  assert.deepEqual(ranked.accounts.map(g => g.name), ['demo-a', 'demo-b']);
  assert.deepEqual(ranked.sessions.map(g => g.name), ['S1', 'D1', 'D2']);
  assert.equal(ranked.sessionlessRequests, 11);
  assert.equal(page.sessionlessRequests, 0);
  assert.equal(ranked.totals.input, null);
  const limited = await synthetic('normal', s => s.account === 'demo-a').query(all, signal);
  assert.deepEqual(limited.accounts.map(g => g.name), ['demo-a']);
  assert.equal(limited.sessionlessRequests, 10);
  assert.notEqual(limited.totals.input, null);
  const unknown = { filter: { ...demoAccount, account: 'demo-b', engine: 'Orbit', purpose: '检索', days: 7 }, page: 1 };
  const single = await demo.query(unknown, signal);
  assert.equal(single.rows.length, 1);
  assert.equal(single.rows[0].id, 'local-6');
  const receipt = await demo.detail(unknown, 'local-6', signal);
  assert.equal(receipt.speed, null);
  const marks = Object.fromEntries(sample.timing);
  assert.equal(sample.speedWindow.ms, marks['结束'] - marks['发送']);
  const output = sample.measures.find(m => m.name === '输出').value;
  assert.notEqual(output, null);
  assert.equal(sample.speed, Math.round(output * 1000 / sample.speedWindow.ms));
  assert(receipt.measures.every(m => m.value === null && m.basis === '未知'));
  assert.equal(JSON.parse(await demo.exportPage(unknown, signal)).rows[0].output, null);
  console.log('Rankings, scope, engine/purpose and unknowns passed');
  console.log('Port checks passed', large.totals.requests, large.detailCount);
  await capturePreview();
  await checkBridge(limited, sample);
  writeEvidence();
}
async function capturePreview() {
  require('./preview.tsx');
  if (staticOnly) { await wait('小样本'); assert(!text().includes('十万笔')); }
  await wait('模型排名'); assert.match(text(), /无独立会话：10 笔/); capture('账号总览');
  click('请求明细'); await wait('下一页'); click('下一页'); await wait('上一页2 / '); capture('分页明细');
  click('详情'); await wait('原报 → 标准值'); capture('单笔对照'); click('返回列表'); await wait('上一页');
  let filename;
  dom.window.HTMLAnchorElement.prototype.click = function () { filename = this.download; };
  click('导出本页脱敏 JSON'); await wait('已请求下载'); assert.equal(filename, 'usage-2.json');
  click('会话右栏'); await wait('会话自身费用'); await wait('按表估算 · '); capture('会话自身'); click('查看详情'); await wait('模型排名');
  click('主子任务'); await wait('范围内去重');
  buttons().find(el => !el.closest('form') && el.textContent === '包含子任务').click(); await wait('子代理 2 个'); capture('主子任务');
  click('账号'); await wait('模型排名');
  await wait('执行会话排名'); await wait('账号排名');
  document.querySelector('summary').click();
  click('全部授权账号'); await new Promise(resolve => setImmediate(resolve)); click('应用筛选');
  await wait('累计输入未知'); assert.match(text(), /缓存命中未知/); assert.match(text(), /累计输出未知/);
  capture('筛选与未知');
  click('恢复入口'); await wait('风险 8');
  if (!staticOnly) {
    for (const label of ['30 天', '仅风险', '应用筛选']) { click(label); await new Promise(resolve => setImmediate(resolve)); }
    await wait('取消风险筛选'); assert.match(text(), /近 30 天/);
    click('恢复入口'); await wait('风险 8');
  }
  buttons().find(el => el.textContent.startsWith('风险 ')).click(); await wait('取消风险筛选');
  click('详情'); await wait('缺价，未计入估算'); capture('缺价');
  document.querySelector('summary').click();
  click('恢复入口'); await wait('下一页'); click('总览'); await wait('模型排名');
  for (const [scene, expected] of [['积压', '统计滞后'], ['空', '没有请求'], [staticOnly ? '小样本' : '十万笔', '模型排名'], ['错误', '暂不可用'], ['拒绝', '无权查看']]) {
    click(scene); await wait(expected); capture(scene); console.log(scene, expected);
  }
}
async function checkBridge(limited, sample) {
  // Exercise the optional SQLite adapter shape without connecting the browser to storage.
  const { createElement } = require('react');
  const { createRoot } = require('react-dom/client');
  const { UsageView } = require('./UsageView.tsx');
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const bridge = { ...limited, sessions: limited.sessions.slice(0, 1), sessionlessRequests: undefined, coverage: 'partial', utcDays: true, updated: null, delayMs: null,
    backlog: null, archiveBacklog: null, detailCount: null, hasNext: false,
    totals: { ...limited.totals, reported: null, amounts: [{ kind: 'actual', currency: 'EUR', nano: '1123456789', count: 1 }] } };
  let observed;
  root.render(createElement(UsageView, { entry: demoAccount, port: { query: async () => bridge, detail: async () => observed } }));
  await wait('EUR 1.123456789');
  assert.match(container.textContent, /延迟 未知 ms · 待处理 未知/);
  assert.match(container.textContent, /覆盖不完整/);
  assert.doesNotMatch(container.textContent, /无独立会话：/);
  click('请求明细'); await wait('第 1 页');
  assert(buttons().find(el => el.textContent === '下一页').disabled);
  for (const [at, values, speed, expected] of [
    ['provider', { token: 100, thinking: 150, text: 310, last: 1100 }, 120, '120 token/s · 分母：首 Token → 末次输出'],
    ['host', { thinking: 200, text: 310, last: 700 }, 240, '240 token/s · 分母：首思考 → 末次输出'],
    ['host', { text: 100, thinking: 200, last: 600 }, 240, '240 token/s · 分母：首正文 → 末次输出'],
    ['host', { text: 100 }, 240, '未知 · 分母：未知'],
    ['host', { text: 100, last: 600 }, 12, '未知 · 分母：未知'],
  ]) {
    observed = { ...sample, speedWindow: undefined, speed, observation: `${at} · request · ms`,
      timing: Object.entries(values).map(([key, value]) => [`1 ${at}/request/${key}`, value]),
      measures: [{ ...sample.measures[0], name: 'output', value: 120 }] };
    click('详情'); await wait(expected); click('返回列表'); await wait('第 1 页');
  }
  console.log('Observed throughput windows and unknowns passed');
  root.unmount(); container.remove();
  console.log('DOM interactions and nullable bridge rendering passed');
}
async function staticEvidence() {
  console.log('Static only: synthetic 7-day preview, at most 112 fixtures per scan');
  await capturePreview();
  writeEvidence();
}
(staticOnly ? staticEvidence() : verify()).catch(e => { console.error(e); process.exitCode = 1; }).finally(() => dom.window.close());

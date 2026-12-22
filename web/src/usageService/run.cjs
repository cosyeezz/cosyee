// Fixed launcher: reuse both isolation layers and run their negative probes before any UI code.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const repo = path.resolve(__dirname, '../../..'), parent = path.dirname(repo), base = path.dirname(parent);
const proof = path.join(parent, 'verified.json'), guard = path.join(base, 'guard.cjs');
const obs = path.join(repo, 'server/src/observability');
assert.equal(require(proof).target, repo);
assert.match(path.basename(parent), /^cosyee-snapshot-[A-Za-z0-9]+$/);
assert.equal(fs.realpathSync.native(repo), repo);
const staticOnly = process.argv.length === 3 && process.argv[2] === 'static';
assert(process.argv.length === 2 || staticOnly, 'Usage: node run.cjs [static]');
const root = fs.mkdtempSync(path.join(base, 'cosyee-obs-'));
console.log(root);
const env = { SystemRoot: process.env.SystemRoot, PATH: path.dirname(process.execPath), TEST_CANDIDATE_SNAPSHOT: path.basename(parent),
  COSYEE_NO_UPSTREAM_FETCH: '1', COSYEE_NO_PRICING_FETCH: '1',
  NODE_OPTIONS: `--require="${guard}" --require="${path.join(obs, 'protect.cjs')}"`.split(path.sep).join('/') };
for (const key of ['TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'COSYEE_HOME']) env[key] = root;
const flags = ['--permission', '--allow-fs-write=' + root, ...[repo, root, guard, proof].map(x => '--allow-fs-read=' + x)];
for (const file of [path.join(obs, 'guard.check.mjs'), path.join(__dirname, 'verify.cjs')]) {
  const mode = staticOnly && file === path.join(__dirname, 'verify.cjs') ? ['static'] : [];
  const result = spawnSync(process.execPath, [...flags, file, ...mode], { cwd: root, env, windowsHide: true, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) { process.exitCode = result.status ?? 1; break; }
}

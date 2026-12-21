// Only the three existing offline fixtures. New observability tests use run.cjs.
const fs = require('node:fs'), p = require('node:path'), cp = require('node:child_process')
const repo = p.resolve(__dirname, '../../..'), snapshot = p.dirname(repo), base = p.dirname(snapshot)
require('node:assert/strict').equal(require(p.join(snapshot, 'verified.json')).target, repo)
for (const [project, files] of Object.entries({
  server: ['src/evolve/trace.test.ts', 'src/ledger/store.test.ts'],
  web: ['src/app/useSessionStream.reconnect.test.tsx']
})) {
  const temp = fs.mkdtempSync(p.join(base, 'cosyee-obs-regression-'))
  console.log(project, temp)
  const env = {
    SystemRoot: process.env.SystemRoot, PATH: p.dirname(process.execPath),
    NODE_OPTIONS: '--require=' + p.join(base,'guard.cjs'),
    TEST_CANDIDATE_SNAPSHOT: p.basename(snapshot),
    COSYEE_HOME: p.join(temp,'cosyee-state'), COSYEE_DB: p.join(temp,'test.sqlite'),
    CI: '1', COSYEE_NO_PRICING_FETCH: '1', COSYEE_NO_UPSTREAM_FETCH: '1', COSYEE_PORT: '0'
  }
  for (const k of ['TEMP','TMP','TMPDIR','HOME','USERPROFILE','APPDATA','LOCALAPPDATA']) env[k] = temp
  for (const [,k] of fs.readFileSync(p.join(repo,'server/test-setup/fixture-home.ts'),'utf8').matchAll(/'([A-Z_0-9]+)'/g)) env[k] ??= p.join(temp,k)
  const result = cp.spawnSync(process.execPath, [p.join(repo,'node_modules/vitest/vitest.mjs'),'run', ...files,
    '--no-cache','--maxWorkers=1','--minWorkers=1','--no-file-parallelism'], {
      env, cwd: p.join(repo,project), windowsHide: true, timeout: 240000, encoding: 'utf8'
    })
  const log = result.stdout + result.stderr
  fs.writeFileSync(p.join(temp,'result.log'),log)
  console.log(log.slice(-1500))
  if (result.status !== 0) process.exitCode = 1
}
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import type { ChildProcess } from 'node:child_process';
import { HubChannelRegistry } from './channelRegistry.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { it } from 'vitest';
import { LocalArtifactRegistry } from './artifactRegistry.js';
import { artifactSemantics } from './artifactSemantics.js';
import { assembleRuntimeHub } from './assembly.js';
import type { TaskStore } from './contract.js';
import type { EvidenceAuthority } from './hostProducers.js';
import type { HubResource } from './policy.js';
import { ProposalCollector } from './proposalCollector.js';
import { RunCollector } from './runCollector.js';
import { createHubRuntimeHost } from './runtimeHost.js';

const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');
type Plan = NonNullable<ReturnType<EvidenceAuthority['probe']>>['plan'];
const command = (code: string, timeoutMs = 3000): Plan => ({ kind: 'run', code, timeoutMs,
  expectedStdout: 'ok', criterion: 'sort', wiring: 'list', covers: ['list'] });
const file = (name: string): Plan => ({ kind: 'proposal', file: name, wiring: ['list'] });

async function exercise(test: 'proposal' | 'run' | 'stop' | 'swap' | 'change' | 'head' | 'registry' | 'drain') {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'cosyee-producers-'));
  let hub: ReturnType<typeof assembleRuntimeHub> | undefined, reader: LocalArtifactRegistry | undefined;
  try {
    const root = join(dir, 'tree'), workspace = { id: 'ws', identity: Symbol(), path: join(dir, 'ws') };
    mkdirSync(root); mkdirSync(workspace.path);
    const bytes = Buffer.from('原文\r\n\0x');
    writeFileSync(join(root, 'design'), bytes);
    const git = realpathSync(execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['git'],
      { encoding: 'utf8' }).split(/\r?\n/)[0]!);
    const run = (...args: string[]) => execFileSync(git, args, { cwd: root, encoding: 'utf8',
      env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } }).trim();
    run('init', '-q'); run('add', 'design');
    run('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    const commit = run('rev-parse', 'HEAD');
    const tree = { path: root, identity: Symbol(), taskId: 1, workspaceId: 'ws', workspace: workspace.identity };
    const db = join(dir, 'hub.sqlite');
    let store!: TaskStore;
    const current = () => store.get(1)!;
    const retired = new AbortController();
    const entries = new Map<symbol, { plan: Plan; resource: HubResource; revision: number }>();
    const issue = (plan: Plan) => {
      const handle = Symbol();
      entries.set(handle, { plan, resource: { handle, effect: plan.kind === 'run' ? 'test' : 'read' }, revision: current().revision });
      return handle;
    };
    const binding = () => ({ taskId: 1, tree: tree.identity, ownerId: current().owners.architect,
      sessionId: current().owners.architect, runner: 'owner' as const, revision: current().revision });
    let allowed = true, channels!: HubChannelRegistry;
    const host = createHubRuntimeHost({ databasePath: db, report() {}, gate: { authorize: () => undefined },
      authority: { grants: () => [workspace], inspect: p => p === root ? tree : p === workspace.path ? workspace : undefined,
        registered: () => tree, isolatedFrom: () => true },
      front: { answer: async () => 'unknown', inspect: async () => 'unknown' },
      runners(registry) { channels = registry; return { resolve: () => ({ kind: 'denied' }) }; },
      evidence: {
        git, claim: () => issue({ kind: 'proposal', file: 'design', wiring: ['list'] }), original(k) {
          const row = entries.get(k);
          if (row) return { ...binding(), revision: row.revision, request: { kind: 'tool', resource: row.resource } };
        },
        current: () => ({ ...binding(), allowed, readOnly: false }), child: () => undefined,
        resource: (_, k) => entries.get(k)?.resource,
        grant: k => ({ ...binding(), kind: 'isolated', workspaceId: 'ws', resources: new Set([entries.get(k)!.resource]) }),
        probe: r => ({ retired: retired.signal, plan: entries.get(r.handle)!.plan }),
        grantFor: () => ({ taskId: 1, workspaceId: 'ws', architectSessionId: current().owners.architect, sourceId: 'host',
          grantId: 'epoch', instanceId: 'instance', requirement: 1, version: 1, contract: 1, base: commit, commit,
          environment: 'node', semantics: artifactSemantics(current()) }),
      },
    });
    assert.equal(host.mergeGit, undefined);
    assert.equal(await host.runs.consume(Symbol()), undefined);
    hub = assembleRuntimeHub(host, {
      local: { list: () => ({ current: workspace.path, list: [{ path: workspace.path, name: 'ws' }] }) },
      owners(s) {
        store = s;
        return { async ensureOwner() {}, async inspectLetter() { return 'unknown'; }, async deliverLetter() { return 'accepted'; } };
      },
    });
    if (test === 'drain') {
      let draining = false, reported = false;
      host.report = problem => { if (problem === 'close') reported = true; };
      host.drainEvidence = () => { draining = true; return new Promise<void>(() => {}); };
      const start = performance.now();
      await hub.close();
      assert(draining && reported && performance.now() - start >= 4900 && performance.now() - start < 8000);
      return;
    }
    if (test === 'registry') {
      assert.equal(hub.ownsRegistry(channels), true);
      assert.equal(hub.ownsRegistry(new HubChannelRegistry()), false);
      await hub.close();
      assert.equal(hub.ownsRegistry(channels), false);
      return;
    }
    const op = (id: string) => ({ id, fingerprint: id, actor: { role: 'user' as const }, at: 1 });
    const first = store.create(op('create'), 'ws', 'sort');
    const task = store.commit(op('design'), 1, {}, { task: { ...first, requirement: 1, revision: 2, phase: 'design',
      baseline: { goal: 'sort', criteria: ['sort'], scope: ['list'], simpleFix: false, singleModule: true,
        unchangedContract: false, rationale: 'list' } }, notices: [] });
    const registry = reader = new LocalArtifactRegistry(db, new ProposalCollector(new RunCollector(host.runs), host.proposals), current);
    const lookup = (ref: string) => registry.reader.snapshot(1, 'ws')?.lookup(ref);
    const key = issue(file('design'));
    if (test === 'swap') {
      // 读后第二次 fd.stat 取值后再替换同名文件，只有当前路径的 lstat 能辨别。
      const folder = join(root, 'folder'), name = join(folder, 'item');
      mkdirSync(folder); writeFileSync(name, bytes);
      const fd = await open(name, 'r');
      const proto = Object.getPrototypeOf(fd) as FileHandle;
      await fd.close();
      const stat = proto.stat;
      let calls = 0;
      try {
        proto.stat = new Proxy(stat, {
          async apply(target, handle, args) {
            const result = await Reflect.apply(target, handle, args);
            if (++calls === 2) {
              renameSync(name, join(folder, 'old'));
              writeFileSync(name, bytes);
            }
            return result;
          },
        });
        await assert.rejects(host.capture(issue(file('folder/item'))), { status: 403 });
        assert.equal(calls, 2);
      } finally { proto.stat = stat; }
      return;
    }
    const proposal = await host.capture(key);
    assert(proposal.kind === 'proposal');
    assert.equal(proposal.git.head, commit);
    assert.equal(proposal.length, bytes.length);
    assert.equal(proposal.artifact.digest, hash(bytes));
    assert.deepEqual(Buffer.from(lookup(proposal.artifact.ref)!.bytes), bytes);
    if (test === 'proposal') {
      const request = { kind: 'proposal' as const, sessionId: task.owners.architect, taskId: 1, revision: 2, operationId: 'capture' };
      const signal = new AbortController().signal;
      await assert.rejects(host.captureFor!({ ...request, sessionId: task.owners.analyst }, signal, () => true));
      await assert.rejects(host.captureFor!({ ...request, kind: 'run' }, signal, () => true));
      await assert.rejects(host.captureFor!(request, signal, () => false));
      const captured = await host.captureFor!(request, signal, () => true);
      assert.deepEqual(Object.keys(captured).sort(), ['artifact', 'kind']);
      assert.equal((captured.artifact as { digest: string }).digest, hash(bytes));
      await assert.rejects(host.capture(issue(file('../hub.sqlite'))));
      await assert.rejects(host.capture(issue(file(join(root, 'design')))));
      writeFileSync(join(workspace.path, 'design'), 'outside');
      symlinkSync(workspace.path, join(root, 'escape'), 'junction');
      await assert.rejects(host.capture(issue(file('escape/design'))));
      allowed = false;
      await assert.rejects(host.capture(key));
      return;
    }
    const design = { version: 1, requirement: 1, artifact: proposal.artifact, wiring: ['list'] };
    const build = store.commit(op('build'), 2, {}, { notices: [], task: { ...task, revision: 3, phase: 'build',
      contract: 1, proposal: design, reviewed: design } });
    await assert.rejects(host.capture(key));
    assert(lookup(proposal.artifact.ref));
    if (test === 'change' || test === 'head') {
      const name = join(root, test === 'change' ? 'design' : '.git/HEAD');
      const original = readFileSync(name);
      const code = 'process.stdout.write("ready");setInterval(()=>{},1000)';
      // Node 24.14 仅发布构造事件，此时还没有 spawnargs。等实际启动再筛选探针。
      const spawned = channel('child_process');
      let changed = false;
      const observe = (event: unknown) => {
        const child = (event as { process: ChildProcess }).process;
        child.once('spawn', () => {
          if (child.spawnargs.at(-1) !== code) return;
          child.stdout!.once('data', () => {
            writeFileSync(name, test === 'head' ? 'ref: refs/heads/other\n' : 'changed');
            writeFileSync(name, original);
            changed = true;
          });
        });
      };
      spawned.subscribe(observe);
      try {
        const start = performance.now();
        await assert.rejects(host.capture(issue(command(code, 12000))), { status: 403 });
        assert(changed && performance.now() - start < 5000);
        assert.deepEqual(readFileSync(name), original);
        assert.equal(run('status', '--porcelain'), '');
      } finally { spawned.unsubscribe(observe); }
      return;
    }
    if (test === 'stop') {
      const job = assert.rejects(host.capture(issue(command('setInterval(()=>{},1000)', 10000))));
      await wait(500);
      retired.abort();
      await job;
      return;
    }
    let ref = '';
    for (const [code, exit, result] of [
      ['process.stdout.write("ok");process.stderr.write(Buffer.from([255,0]))', 0, 'pass'],
      ['process.exit(7)', 7, 'fail'], ['process.stdout.write("wrong")', 0, 'fail'],
      ['setInterval(()=>{},1000)', null, 'fail'],
    ] as const) {
      const record = await host.capture(issue(command(code, exit === null ? 150 : 3000)));
      assert(record.kind === 'run');
      const { log, artifact } = record;
      assert.equal(log.cwd, root); assert.equal(log.argv.at(-1), code);
      assert.equal(log.timeout, exit === null);
      if (exit !== null) assert.equal(log.exitCode, exit);
      assert.equal(hash(log.bytes), artifact.digest);
      const row = lookup(artifact.ref);
      assert(row?.kind === 'run'); assert.equal(row.result, result);
      if (result === 'pass') {
        ref = artifact.ref;
        assert.deepEqual(log.bytes.subarray(-4), Buffer.from([111, 107, 255, 0]));
      }
    }
    store.commit(op('decide'), 3, {}, { notices: [], task: { ...build, revision: 4,
      decisions: [{ key: 'order', question: 'order?', kind: 'behavior', options: [], answer: 'desc' }] } });
    assert.equal(lookup(ref), undefined); assert.equal(lookup(proposal.artifact.ref), undefined);
  } finally {
    reader?.close();
    await hub?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

it('只采集真实设计字节，拒绝越界、链接和撤权', () => exercise('proposal'), 15000);
it('同库登记真实退出、断言与超时；改变决定后失效', () => exercise('run'), 20000);
it('撤权立即停止在途验证且不登记', () => exercise('stop'), 8000);
it('读取后同路径同字节置换仍拒绝', () => exercise('swap'), 10000);
it('探针运行中改写并还原文件也立即中止', () => exercise('change'), 15000);
it('探针运行中改写并还原 HEAD 也立即中止', () => exercise('head'), 15000);
it('宿主交还原始挂接回执，关闭撤销注册表归属', () => exercise('registry'), 10000);
it('宿主采集不退出时关闭仍受五秒截止期约束', () => exercise('drain'), 12000);

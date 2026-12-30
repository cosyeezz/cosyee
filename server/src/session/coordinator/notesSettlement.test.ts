import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createNotesFork, type NotesForkIO } from './notesFork.js';
import { createNotesForkRegistry } from './notesForkRegistry.js';
import { settleNotesBeforeTransition } from './notesSettlement.js';

const raw = 'core\n- 已整理至此\n- 新';
const options = { capable: true, raw };
const source = { sessionId: 'S', turnId: 'T', segmentId: 'B', generation: 1,
  contextRef: 'P', requestId: 'R', attemptId: 'A' };

function fixture() {
  const sample = { segmentId: 'B', generation: 1, tokens: 20_000, watermark: 100_000, raw };
  const request = { ...source, bindingId: 'B' };
  const saved: number[] = [];
  const calls: (string | undefined)[] = [];
  const io: NotesForkIO = {
    observe: () => sample,
    saveWatermark: (_, value) => { saved.push(value); return true; },
    async prepare(_, __, reason) {
      calls.push(reason);
      return { source, snapshot: { request, text: '', version: 'v', boundary: null, endBytes: 0, details: [] },
        tail: 'tail', timeoutMs: 1000 };
    },
    guard: () => true, register: async () => 'registered',
    parse: () => ({ lines: [], gaps: [], details: [] }),
    commitCandidate: async () => ({ status: 'committed', version: 'v2', assigned: [] }),
    reconcile: async (_, r) => r?.publication === 'committed' ? 'committed' : 'unknown',
    runtime: { authorize: () => true, onUsage() {}, acquire: s => ({ source: s,
      mode: 'same-point-isolated-text', release() {}, send: async () => 'ok' }) },
  };
  const fork = createNotesFork(io);
  return { io, sample, request, saved, calls, fork };
}

test('rebased stays in memory until a matching committed attempt', async () => {
  const f = fixture();
  assert.equal(await f.fork.signal('S'), 'skipped');
  assert.deepEqual(f.saved, []);
  f.sample.tokens += 60_000;
  assert.equal(await f.fork.signal('S'), 'committed');
  assert.deepEqual(f.saved, [80_000]);
  assert.equal(await f.fork.signal('S'), 'skipped');
  f.sample.generation++;
  f.sample.tokens = 140_000;
  assert.equal(await f.fork.signal('S'), 'skipped');
});

test('unknown, stale receipt and binding changes cannot save', async () => {
  for (const kind of ['unknown', 'request', 'generation']) {
    const f = fixture();
    f.io.reconcile = async () => {
      if (kind === 'unknown') return 'unknown';
      if (kind === 'request') f.request.attemptId = 'other';
      else f.sample.generation++;
      return 'committed';
    };
    await settleNotesBeforeTransition(f.fork, 'S', options);
    assert.deepEqual(f.saved, []);
  }
});

test('disabled, empty, unavailable and failure backoff skip synchronously', async () => {
  const f = fixture();
  const opt = { ...options, onWaitStart() { throw Error('unexpected'); } };
  assert.deepEqual(settleNotesBeforeTransition(f.fork, 'S', { ...opt, organizeBeforeHandoff: false }), { skipped: 'disabled' });
  assert.deepEqual(settleNotesBeforeTransition(f.fork, 'S', { ...opt, raw: 'core' }), { skipped: 'empty' });
  assert.deepEqual(settleNotesBeforeTransition(f.fork, 'S', { ...opt, capable: false }), { skipped: 'unsupported' });
  assert.deepEqual(f.calls, []);
  f.io.reconcile = async () => 'unknown';
  await settleNotesBeforeTransition(f.fork, 'S', options);
  assert.deepEqual(f.calls, ['transition']);
  assert.deepEqual(settleNotesBeforeTransition(f.fork, 'S', opt), { skipped: 'backoff' });
});

test('zero-token fallback joins background without marking dirty; cancelled waiter detaches', async () => {
  const f = fixture();
  f.sample.raw = raw + '新'.repeat(5000);
  f.sample.tokens = 0;
  const done = f.fork.signal('S');
  const controller = new AbortController();
  const events: string[] = [];
  const wait = settleNotesBeforeTransition(f.fork, 'S', { ...options, signal: controller.signal,
    onWaitStart: reason => events.push(reason), onWaitEnd: () => events.push('end') });
  const joined = settleNotesBeforeTransition(f.fork, 'S', options);
  controller.abort();
  assert.deepEqual(await wait, { status: 'aborted' });
  assert.deepEqual(await joined, { status: 'committed' });
  assert.equal(await done, 'committed');
  assert.deepEqual(events, ['notes-settle', 'end']);
  assert.deepEqual(f.calls, ['scheduled']);
  assert.deepEqual(f.saved, []);
});

test('same-tick below-threshold signal does not swallow a transition', async () => {
  const f = fixture();
  const done = f.fork.signal('S');
  assert.deepEqual(await settleNotesBeforeTransition(f.fork, 'S', options), { status: 'committed' });
  assert.equal(await done, 'committed');
  assert.deepEqual(f.calls, ['transition']);
});

test('ordinary first append reaches both background and transition; static cores skip', async () => {
  const text = '字'.repeat(5000);
  const f = fixture();
  f.sample.raw = `- ${text}\n`;
  f.sample.tokens = 0;
  assert.equal(await f.fork.signal('S'), 'committed');
  assert.deepEqual(await settleNotesBeforeTransition(f.fork, 'S', { ...options, raw: f.sample.raw }), { status: 'committed' });
  assert.deepEqual(f.calls, ['scheduled', 'transition']);
  for (const core of [text + text, `- ${text}${text}\n- 已整理至此\n`]) {
    assert.deepEqual(settleNotesBeforeTransition(f.fork, 'S', { ...options, raw: core }), { skipped: 'empty' });
  }
});

test('only real pending facts schedule and hold the transition barrier', async () => {
  const text = '字'.repeat(5000);
  const prefix = '<!--cosyee:append:v2-->\n+ <!--cosyee:fact:v1:';
  const f = fixture();
  f.sample.tokens = 0;
  for (const body of [prefix + 'x--> ' + text, prefix + '5000-->', prefix + '5000--> 短',
    '```\n- ' + text + '\n```', '~~~\n已整理至此\n- ' + text + '\n~~~']) {
    f.sample.raw = body;
    assert.equal(await f.fork.signal('S'), 'skipped');
    assert.deepEqual(settleNotesBeforeTransition(f.fork, 'S', { ...options, raw: body }), { skipped: 'empty' });
  }
  assert.deepEqual(f.calls, []);
  for (const suffix of ['\u2028已整理至此', '\u2029- 已整理至此']) {
    f.sample.raw = `- ${text}${suffix}\n`;
    const done = f.fork.signal('S');
    assert.deepEqual(await settleNotesBeforeTransition(f.fork, 'S', { ...options, raw: f.sample.raw }), { status: 'committed' });
    assert.equal(await done, 'committed');
  }
  assert.deepEqual(f.calls, ['scheduled', 'scheduled']);
});

test('default barrier sees recovered 5000-character tails across mixed line endings', async () => {
  const prefix = '<!--cosyee:append:v2-->\n+ <!--cosyee:fact:v1:';
  const text = '字'.repeat(5000);
  for (const tail of [`\n${prefix}5000--> ${text}`, `已整理至此\n- ${text}`]) {
    const body = `甲\n${tail}`;
    const lf = `${prefix}${body.length + 1}--> ${body}`;
    for (const raw of [lf, lf.replaceAll('\n', '\r\n'), lf.replace('甲\n', '甲\r\n')]) {
      const f = fixture();
      f.sample.tokens = 0;
      f.sample.raw = raw;
      assert.equal(await f.fork.signal('S'), 'committed');
      assert.deepEqual(await settleNotesBeforeTransition(f.fork, 'S', { ...options, raw }), { status: 'committed' });
      assert.deepEqual(f.calls, ['scheduled', 'transition']);
    }
  }
});

test('forget synchronously frees all barriers and isolates a replacement from late prepare', async t => {
  const clear = t.mock.method(globalThis, 'clearTimeout');
  const f = fixture();
  const prepare = f.io.prepare;
  let release!: () => void, resume!: () => void;
  let oldSignal!: AbortSignal;
  const oldGate = new Promise<void>(resolve => { release = resolve; });
  const newGate = new Promise<void>(resolve => { resume = resolve; });
  f.io.prepare = async (...args) => { oldSignal = args[1]; await oldGate; return prepare(...args); };
  const events: string[] = [];
  const waits = ['a', 'b'].map(id => settleNotesBeforeTransition(f.fork, 'S', { ...options,
    onWaitStart: () => events.push(id), onWaitEnd: () => events.push(id + '-end') }));
  const old = f.fork.joinOrStart('S');
  await Promise.resolve();
  f.fork.forget('S');
  assert(oldSignal.aborted);
  assert.equal(clear.mock.callCount(), 2);
  assert.deepEqual(events, ['a', 'b', 'a-end', 'b-end']);
  assert(!f.fork.backoff('S'));
  f.sample.tokens = 170_000;
  f.io.prepare = async (...args) => { await newGate; return prepare(...args); };
  const fresh = f.fork.signal('S');
  assert.notEqual(old, fresh);
  assert.equal(await old, 'aborted');
  assert.deepEqual(await Promise.all(waits), [{ status: 'aborted' }, { status: 'aborted' }]);
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.fork.joinOrStart('S'), fresh);
  assert(!f.fork.backoff('S'));
  assert.deepEqual(f.saved, []);
  resume();
  assert.equal(await fresh, 'committed');
  assert.deepEqual(f.saved, [170_000]);
  assert.equal(await f.fork.signal('S'), 'skipped');
  assert.equal(events.length, 4);
});

test('pre-cancelled or empty marker starts no work', () => {
  const f = fixture();
  assert.deepEqual(settleNotesBeforeTransition(f.fork, 'S', { ...options, signal: AbortSignal.abort() }), { status: 'aborted' });
  assert.deepEqual(settleNotesBeforeTransition(f.fork, 'S', { ...options, raw: '<!--cosyee:append:v2-->' }), { skipped: 'empty' });
  assert.deepEqual(f.calls, []);
});

test('timeout releases transition even if prepare hangs; late work cannot advance level', async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const prepare = f.io.prepare;
  f.io.prepare = async (...args) => { await gate; return prepare(...args); };
  let ends = 0;
  const wait = settleNotesBeforeTransition(f.fork, 'S', { ...options, timeoutMs: 5, onWaitEnd: () => ends++ });
  const done = f.fork.joinOrStart('S');
  assert.deepEqual(await wait, { status: 'timeout' });
  assert.equal(ends, 1);
  assert(f.fork.backoff('S'));
  release();
  assert.equal(await done, 'aborted');
  assert.deepEqual(f.saved, []);
});

for (const mode of ['short', 'both-timeout', 'cancel-one', 'cancel-both', 'mixed']) {
  test(`shared 40ms prepare isolates transition waiters: ${mode}`, async () => {
    const f = fixture();
    const prepare = f.io.prepare;
    let shared!: AbortSignal;
    f.io.prepare = async (...args) => {
      shared = args[1];
      const job = await prepare(...args);
      await new Promise(resolve => setTimeout(resolve, 40));
      return job;
    };
    const first = new AbortController(), second = new AbortController();
    const ends: string[] = [];
    const wait = (signal: AbortSignal, timeoutMs: number, name: string) => settleNotesBeforeTransition(f.fork,
      'S', { ...options, signal, timeoutMs, onWaitEnd: () => ends.push(name) });
    const cancelFirst = mode.startsWith('cancel') || mode === 'mixed';
    const timeoutSecond = mode === 'both-timeout' || mode === 'mixed';
    const a = wait(first.signal, 5, 'a');
    const b = wait(second.signal, timeoutSecond ? 15 : 500, 'b');
    const done = f.fork.joinOrStart('S');
    await Promise.resolve();
    if (cancelFirst) first.abort();
    assert.deepEqual(await a, { status: cancelFirst ? 'aborted' : 'timeout' });
    assert(!shared.aborted && !f.fork.backoff('S'));
    if (mode === 'cancel-both') second.abort();
    const expected = timeoutSecond ? 'timeout' : mode === 'cancel-both' ? 'aborted' : 'committed';
    assert.deepEqual(await b, { status: expected });
    assert.equal(shared.aborted, expected !== 'committed');
    assert.equal(f.fork.backoff('S'), mode === 'both-timeout');
    assert.equal(await done, expected === 'committed' ? 'committed' : 'aborted');
    assert.deepEqual(ends, ['a', 'b']);
    assert.deepEqual(f.calls, ['transition']);
    if (mode === 'cancel-both' || mode === 'mixed') {
      f.io.prepare = prepare;
      assert.deepEqual(await settleNotesBeforeTransition(f.fork, 'S', options), { status: 'committed' });
    }
  });
}

const exitOrders = ['C', 'T', 'CC', 'TT', 'CT', 'TC'];
for (const mode of ['alone', 'before', 'same', 'during', 'cancel', 'cancel-background']) {
  for (const exits of exitOrders) test(`hung prepare detaches before abort and late settlement cannot remove retry: ${mode}/${exits}`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1 });
    const f = fixture(), prepare = f.io.prepare;
    let release!: () => void, reject!: (error: Error) => void, resume!: () => void;
    const stale = new Promise<void>((ok, fail) => { release = ok; reject = fail; });
    const fresh = new Promise<void>(ok => { resume = ok; });
    const signals: AbortSignal[] = [];
    let retry: ReturnType<typeof settleNotesBeforeTransition> | undefined;
    const explicit = mode.startsWith('cancel');
    const timeout = !explicit && !exits.includes('C');
    if (mode === 'cancel-background') f.sample.tokens = 160_000;
    const initial = mode === 'before' || mode === 'cancel-background' ? f.fork.signal('S') : undefined;
    f.io.prepare = async (...args) => {
      signals.push(args[1]);
      if (signals.length === 1) {
        args[1].addEventListener('abort', () => {
          retry = settleNotesBeforeTransition(f.fork, 'S', options);
        });
        await stale;
      } else await fresh;
      return prepare(...args);
    };
    const callers = Array.from(exits, () => new AbortController());
    const waits = callers.map(({ signal }, i) => settleNotesBeforeTransition(f.fork, 'S',
      { ...options, signal, timeoutMs: 10 * (i + 1) }));
    const old = f.fork.joinOrStart('S');
    if (initial) assert.equal(initial, old);
    if (mode === 'same') assert.equal(f.fork.signal('S'), old);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(signals.length, 1);
    if (mode === 'during') assert.equal(f.fork.signal('S'), old);
    if (explicit) f.fork.cancel('S');
    f.sample.tokens = 170_000;
    for (const [i, caller] of callers.entries()) {
      assert.equal(signals[0].aborted, explicit);
      assert(!f.fork.backoff('S'));
      if (exits[i] === 'C') caller.abort();
      t.mock.timers.tick(10);
    }
    assert(signals[0].aborted && retry);
    assert.equal(f.fork.backoff('S'), timeout);
    assert.deepEqual(await Promise.all(waits), Array.from(exits, e => ({ status: explicit || e === 'C' ? 'aborted' : 'timeout' })));
    if (timeout) {
      assert.deepEqual(retry, { skipped: 'backoff' });
      t.mock.timers.tick(999);
      assert(f.fork.backoff('S'));
      t.mock.timers.tick(1);
      retry = settleNotesBeforeTransition(f.fork, 'S', options);
    }
    await Promise.resolve();
    assert.equal(signals.length, 2);
    const replacement = f.fork.joinOrStart('S');
    assert.notEqual(old, replacement);
    assert.equal(await old, 'aborted');
    if (exits.endsWith('C')) reject(new Error('late prepare')); else release();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(f.fork.joinOrStart('S'), replacement);
    assert(!f.fork.backoff('S'));
    assert.deepEqual(f.saved, []);
    resume();
    assert.deepEqual(await retry, { status: 'committed' });
    assert.deepEqual(f.saved, [170_000]);
    assert.equal(await f.fork.signal('S'), 'skipped');
  });
}

for (const trigger of ['tokens', 'chars']) for (const exit of ['cancel', 'timeout']) {
  for (const demand of ['low', 'still-due', 'takeover']) test(`scheduled skip to transition: ${trigger}/${exit}/${demand}`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1 });
    const f = fixture(), prepare = f.io.prepare;
    const due = () => {
      if (trigger === 'tokens') f.sample.tokens = 160_000;
      else f.sample.raw = '- ' + '字'.repeat(5000);
    };
    const low = () => { f.sample.tokens = 20_000; f.sample.raw = raw; };
    let release!: () => void, reject!: (e: Error) => void, shared!: AbortSignal;
    const gate = new Promise<void>((ok, fail) => { release = ok; reject = fail; });
    const reasons: (string | undefined)[] = [];
    f.io.prepare = async (...args) => {
      reasons.push(args[2]);
      if (reasons.length === 1) {
        if (demand !== 'still-due') low();
        return 'skipped';
      }
      if (reasons.length === 2) { shared = args[1]; await gate; }
      return prepare(...args);
    };
    due();
    const old = f.fork.signal('S');
    const last = new AbortController();
    const first = settleNotesBeforeTransition(f.fork, 'S', { ...options, timeoutMs: 5 });
    const second = settleNotesBeforeTransition(f.fork, 'S', { ...options, signal: last.signal, timeoutMs: 10 });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(reasons, ['scheduled', 'transition']);
    t.mock.timers.tick(5);
    assert.deepEqual(await first, { status: 'timeout' });
    assert(!shared.aborted && !f.fork.backoff('S'));
    if (demand === 'takeover') { due(); assert.equal(f.fork.signal('S'), old); }
    if (exit === 'cancel') last.abort(); else t.mock.timers.tick(5);
    assert.deepEqual(await second, { status: exit === 'cancel' ? 'aborted' : 'timeout' });
    assert.equal(shared.aborted, demand === 'low');
    assert.equal(f.fork.backoff('S'), demand === 'low' && exit === 'timeout');
    if (demand !== 'low') {
      low();
      release();
      assert.equal(await old, 'committed');
      assert.equal(f.saved.length, 1);
      return;
    }
    assert.equal(await old, 'aborted');
    if (exit === 'timeout') t.mock.timers.tick(1000);
    due();
    const fresh = f.fork.signal('S');
    assert.notEqual(fresh, old);
    if (exit === 'cancel') release(); else reject(new Error('late transition'));
    assert.equal(await fresh, 'committed');
    assert.deepEqual(reasons, ['scheduled', 'transition', 'scheduled']);
    assert.equal(f.saved.length, 1);
    assert(!f.fork.backoff('S'));
  });
}

test('below-threshold signal still rechecks after a successful transition', async () => {
  const f = fixture();
  const wait = settleNotesBeforeTransition(f.fork, 'S', options);
  await Promise.resolve();
  const done = f.fork.signal('S');
  f.sample.tokens = 80_000;
  assert.deepEqual(await wait, { status: 'committed' });
  assert.equal(await done, 'committed');
  assert.deepEqual(f.calls, ['transition', 'scheduled']);
  assert.deepEqual(f.saved, [20_000, 80_000]);
});

test('cancel without subscribers releases a hung join and permits immediate reuse', async () => {
  const f = fixture(), prepare = f.io.prepare;
  f.io.prepare = () => new Promise(() => {});
  const old = f.fork.joinOrStart('S');
  await Promise.resolve();
  f.fork.cancel('S');
  f.io.prepare = prepare;
  const fresh = f.fork.joinOrStart('S');
  assert.notEqual(old, fresh);
  assert.equal(await old, 'aborted');
  assert.equal(await fresh, 'committed');
});

for (const mode of ['before', 'same', 'during']) for (const trigger of ['tokens', 'chars']) {
  for (const exits of exitOrders) test(`due work survives waiter exits: ${mode}/${trigger}/${exits}`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1 });
    const f = fixture(), prepare = f.io.prepare;
    let release!: () => void, shared!: AbortSignal;
    const gate = new Promise<void>(ok => { release = ok; });
    f.io.prepare = async (...args) => {
      shared = args[1];
      await gate;
      return prepare(...args);
    };
    function due() {
      if (trigger === 'tokens') f.sample.tokens = 160_000;
      else f.sample.raw = '- ' + '字'.repeat(5000);
      return f.fork.signal('S');
    }
    const first = mode === 'before' ? due() : undefined;
    const callers = Array.from(exits, () => new AbortController());
    const waits = callers.map(({ signal }, i) => settleNotesBeforeTransition(f.fork, 'S',
      { ...options, signal, timeoutMs: 10 * (i + 1) }));
    if (mode === 'during') await Promise.resolve();
    const done = first ?? due();
    await Promise.resolve();
    for (const [i, caller] of callers.entries()) {
      if (exits[i] === 'C') caller.abort();
      t.mock.timers.tick(10);
    }
    assert.deepEqual(await Promise.all(waits), Array.from(exits, e => ({ status: e === 'C' ? 'aborted' : 'timeout' })));
    assert(!shared.aborted && !f.fork.backoff('S'));
    assert.equal(f.fork.joinOrStart('S'), done);
    f.sample.raw = raw;
    f.sample.tokens = 20_000;
    release();
    assert.equal(await done, 'committed');
    assert.deepEqual(f.calls, [mode === 'before' ? 'scheduled' : 'transition']);
    assert.equal(f.saved.length, 1);
  });
}

test('consecutive failures back off exponentially up to 32 seconds', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1 });
  const f = fixture();
  f.io.prepare = async () => 'restricted';
  for (const seconds of [1, 2, 4, 8, 16, 32, 32]) {
    assert.equal(await f.fork.joinOrStart('S'), 'restricted');
    t.mock.timers.tick(seconds * 1000 - 1);
    assert(f.fork.backoff('S'));
    t.mock.timers.tick(1);
    assert(!f.fork.backoff('S'));
  }
});

test('registry requires matching committed row and live guard in durable writer', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE context_fork_requests(session_id,turn_id,segment_id,generation,context_ref,request_id,attempt_id,state)`);
    let live = true;
    let writes = 0;
    const registry = createNotesForkRegistry(db, fn => fn(), { guard: () => live,
      execution: () => ({ source, status: 'ok', modelRequestId: 'M' }),
      meter: () => ({ source, status: 'settled', modelRequestId: 'M' }),
      publication: () => ({ source, status: 'committed' }), saveWatermark: () => !!++writes });
    assert(registry !== 'restricted' && registry.saveWatermark);
    await registry.register(source);
    assert(!registry.saveWatermark(source, 1));
    assert.equal(await registry.reconcile('S', { source }), 'committed');
    for (const field of Object.keys(source)) {
      assert(!registry.saveWatermark({ ...source, [field]: field === 'generation' ? 2 : 'stale' }, 1), field);
    }
    assert(registry.saveWatermark(source, 1));
    live = false;
    assert(!registry.saveWatermark(source, 1));
    assert.equal(writes, 1);
  } finally { db.close(); }
});

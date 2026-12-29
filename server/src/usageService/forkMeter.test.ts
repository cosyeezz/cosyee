import assert from 'node:assert/strict';
import { test } from 'vitest';
import { isDeepStrictEqual } from 'node:util';
import { createForkMeter, type ForkMeterIO } from './forkMeter.ts';

type Claim = Parameters<ForkMeterIO['claimShared']>[0];
type Request = Parameters<ForkMeterIO['add']>[1];
const source = { sessionId: 's', turnId: 'old', segmentId: 'segment', generation: 1, contextRef: 'ref', requestId: 'fork', attemptId: 'try' };
const usage = { requestId: 'actual model id', at: 100, input: 20, output: 4, cacheRead: 2, cacheWrite: 5, cacheWrite1h: 2 };
const binding: Claim['binding'] = { source, modelRequestId: usage.requestId, revision: 1, backend: 'pi', account: 'a',
  accountKind: 'api', layer: 'main', effort: null, fast: false, usGeo: false };

// 仅模拟端口契约。没有 SQLite、投递、账本合并或终证。
function fixture() {
  const owners = new Map<string, Claim | 'ordinary'>();
  const queue: Request[] = [];
  const proof = { ...binding };
  let active = false;
  const io: ForkMeterIO = {
    durable(run) {
      const before = new Map(owners), n = queue.length;
      active = true;
      try { return run(); }
      catch (e) {
        owners.clear();
        for (const [k, v] of before) owners.set(k, v);
        queue.length = n;
        throw e;
      } finally { active = false; }
    },
    verify() { assert.ok(active); return proof; },
    safeId() { return 'hashed:synthetic'; }, // 故意制造规范键碰撞
    claimShared(c) {
      assert.ok(active);
      const key = `${c.binding.backend}:${c.key}`;
      const prev = owners.get(key);
      if (prev === 'ordinary') return 'conflict';
      if (prev) {
        if (isDeepStrictEqual(prev, c)) return 'duplicate';
        if (!isDeepStrictEqual({ ...prev.binding, revision: c.binding.revision }, c.binding)
          || prev.binding.revision >= c.binding.revision || (prev.request.final && !c.request.final)) return 'conflict';
      }
      owners.set(key, c);
      return 'write';
    },
    add(kind, r) { assert.ok(active); assert.equal(kind, 'request'); queue.push(r); },
  };
  function open() {
    const meter = createForkMeter(io);
    assert.notEqual(meter, 'restricted');
    if (meter === 'restricted') throw new Error();
    return meter.onUsage;
  }
  return { io, open, proof, owners, queue };
}

test('缺口在装配阶段停用', () => {
  assert.equal(createForkMeter(), 'restricted');
  for (const key of Object.keys(fixture().io)) assert.equal(createForkMeter({ ...fixture().io, [key]: undefined }), 'restricted');
});

test('普通请求已占规范键，不能夺取', () => {
  const f = fixture();
  f.owners.set('pi:hashed:synthetic', 'ordinary');
  assert.throws(() => f.open()(source, usage));
  assert.deepEqual([...f.owners.values()], ['ordinary']);
  assert.equal(f.queue.length, 0);
});

test('核对原登记的每一维；合法的另一来源、跨代次和原号碰撞也不能改归属', () => {
  const f = fixture(), report = f.open();
  report(source, usage);
  f.proof.revision++;
  for (const key of Object.keys(source)) {
    const other = { ...source, [key]: key === 'generation' ? 2 : 'other' };
    f.proof.source = source;
    assert.throws(() => report(other, usage));
    f.proof.source = other;
    assert.throws(() => report(other, usage));
  }
  f.proof.source = source;
  f.proof.modelRequestId = 'other actual';
  assert.throws(() => report(source, { ...usage, requestId: f.proof.modelRequestId }));
  assert.equal(f.queue.length, 1);
});

test('重开后重复不入队；迟到真实终值同键传完整替换值，不累计也不自行结算', () => {
  const f = fixture();
  assert.equal(f.open()(source, usage), undefined);
  f.open()(source, usage);
  assert.equal(f.queue.length, 1);
  const first = f.queue[0];
  assert.equal(first.final, false);
  assert.deepEqual(first.unknown, ['reasoning']);
  assert.deepEqual([first.create5m, first.create1h], [3, 2]);
  const correction = { ...usage, input: 3, output: 0, final: true };
  f.proof.revision = 2;
  f.open()(source, correction);
  f.open()(source, correction);
  f.proof.revision = 1;
  assert.throws(() => f.open()(source, usage));
  assert.equal(f.queue.length, 2);
  assert.deepEqual(f.queue[1], { ...first, input: 3, output: 0, final: true });
  assert.equal(first.id, usage.requestId);
  assert.equal(first.session, source.sessionId);
  assert.equal(f.owners.size, 1);
});

test('缺号、借外层号、无凭据、空快照、估算冒充终值均未决', () => {
  const f = fixture();
  for (const requestId of ['', ' ', 'x\0', source.requestId, source.attemptId, 'wrong']) {
    assert.throws(() => f.open()(source, { ...usage, requestId }));
  }
  assert.throws(() => f.open()(source, { ...usage, input: null, output: null, cacheRead: null, cacheWrite: null, cacheWrite1h: null }));
  assert.throws(() => f.open()(source, { ...usage, final: true, estimated: true }));
  f.io.verify = () => undefined;
  assert.throws(() => f.open()(source, usage));
  assert.equal(f.owners.size + f.queue.length, 0);
});

test('写入后报错整笔回滚，修正失败保留先前快照且能重试', () => {
  const f = fixture(), add = f.io.add;
  const fail: ForkMeterIO['add'] = (k, r) => { add(k, r); throw new Error('fault'); };
  f.io.add = fail;
  assert.throws(() => f.open()(source, usage));
  assert.equal(f.owners.size + f.queue.length, 0);
  f.io.add = add;
  f.open()(source, usage);
  f.proof.revision++;
  f.io.add = fail;
  const correction = { ...usage, final: true, input: 1 };
  assert.throws(() => f.open()(source, correction));
  assert.equal(f.queue.length, 1);
  f.io.add = add;
  f.open()(source, correction);
  assert.equal(f.queue.length, 2);
});

test('CAS 未知与提交回执丢失不报成功；原号对账不重复投递', () => {
  const f = fixture(), claim = f.io.claimShared, durable = f.io.durable;
  f.io.claimShared = () => 'unknown';
  assert.throws(() => f.open()(source, usage));
  assert.equal(f.queue.length, 0);
  f.io.claimShared = claim;
  f.io.durable = run => { durable(run); throw new Error('unknown'); };
  assert.throws(() => f.open()(source, usage));
  f.io.durable = durable;
  f.open()(source, usage);
  assert.equal(f.queue.length, 1);
});

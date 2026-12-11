import { describe, expect, it } from 'vitest';
import { generateDataKey } from './crypto.js';
import { sealFieldValue, unsealFieldValue } from './fieldcrypt.js';
import { HlcClock, compareHlc, parseHlc } from './hlc.js';
import {
  canonicalJson,
  isItemDeleted,
  mergeItem,
  mergeItems,
  mergeTag,
  mergeTags,
  mergeType,
  mergeTypes,
  sumCounter,
  wireItemsEqual,
  type VaultWireItem,
  type VaultWireTag,
  type VaultWireType,
} from './merge.js';
import { computeItemNaturalKeys } from './types.js';

function h(ms: number, seq: number, dev: string): string {
  return `${String(ms).padStart(13, '0')}-${String(seq).padStart(4, '0')}-${dev}`;
}

function makeItem(id: string, partial: Partial<VaultWireItem> = {}): VaultWireItem {
  return {
    id,
    f: partial.f ?? {},
    t: partial.t ?? {},
    g: partial.g ?? {},
    p: partial.p ?? {},
    ...(partial.x ? { x: partial.x } : {}),
    ...(partial.u ? { u: partial.u } : {}),
    ...(partial.c ? { c: partial.c } : {}),
    ...(partial.del ? { del: partial.del } : {}),
    ...(partial.mergedInto ? { mergedInto: partial.mergedInto } : {}),
  };
}

describe('vault/hlc', () => {
  it('单调递增、时钟回拨不倒退、observe 推进逻辑计数并拒绝非法串', () => {
    let now = 1_700_000_000_000;
    const clock = new HlcClock('devA', { now: () => now });
    const t1 = clock.tick();
    const t2 = clock.tick();
    expect(compareHlc(t2, t1)).toBeGreaterThan(0);

    // 物理时钟回拨 10 秒，仍严格递增
    now -= 10_000;
    const t3 = clock.tick();
    expect(compareHlc(t3, t2)).toBeGreaterThan(0);

    // 收到领先 1 分钟的远端 HLC，本机下一次 tick 严格大于它
    const remoteFuture = h(now + 60_000, 5, 'devB');
    clock.observe(remoteFuture);
    const t4 = clock.tick();
    expect(compareHlc(t4, remoteFuture)).toBeGreaterThan(0);

    expect(parseHlc(t4)?.deviceId).toBe('devA');
    expect(parseHlc('bad-hlc')).toBeNull();
  });
});

describe('vault/merge (第二版类型模型 CRDT)', () => {
  it('条目每键 HLC 合并、t/g 按元素独立合并、自定义字段与计数器按设备取大', () => {
    const a = makeItem('item-1', {
      f: { title: ['GitHub', h(1000, 0, 'devA')], note: ['old', h(1000, 0, 'devA')] },
      t: { login: [1, h(1000, 0, 'devA')], otp: [1, h(1000, 0, 'devA')] },
      g: { work: [1, h(1000, 0, 'devA')], dev: [1, h(1000, 0, 'devA')] },
      p: { 'login.username': ['alice', h(1000, 0, 'devA')], 'login.url': ['https://github.com', h(1000, 0, 'devA')] },
      x: { cf1: [{ name: '恢复邮箱', value: 'a@b.com' }, h(1000, 0, 'devA')] },
      c: { uses: { devA: 5, devB: 2 } },
    });
    const b = makeItem('item-1', {
      f: { title: ['GitHub Corp', h(900, 0, 'devB')], note: ['new', h(1100, 0, 'devB')] },
      t: { otp: [0, h(1200, 0, 'devB')], note: [1, h(1150, 0, 'devB')] },
      g: { work: [0, h(1200, 0, 'devB')], personal: [1, h(1100, 0, 'devB')] },
      p: { 'login.username': ['alice2', h(1050, 0, 'devB')] },
      x: { cf2: [{ name: '备注', value: 'ok' }, h(1050, 0, 'devB')] },
      c: { uses: { devA: 3, devB: 7, devC: 1 } },
    });

    const ab = mergeItem(a, b);
    const ba = mergeItem(b, a);
    expect(wireItemsEqual(ab, ba)).toBe(true);

    expect(ab.f.title?.[0]).toBe('GitHub'); // devA 1000 > devB 900
    expect(ab.f.note?.[0]).toBe('new'); // devB 1100 > devA 1000
    expect(ab.t.login?.[0]).toBe(1);
    expect(ab.t.otp?.[0]).toBe(0); // 被 devB 1200 移除
    expect(ab.t.note?.[0]).toBe(1); // 被 devB 1150 添加
    expect(ab.g.work?.[0]).toBe(0);
    expect(ab.g.dev?.[0]).toBe(1);
    expect(ab.g.personal?.[0]).toBe(1);
    expect(ab.p['login.username']?.[0]).toBe('alice2');
    expect(ab.p['login.url']?.[0]).toBe('https://github.com');
    expect(ab.x?.cf1?.[0]?.value).toBe('a@b.com');
    expect(ab.x?.cf2?.[0]?.value).toBe('ok');
    expect(ab.c?.uses).toEqual({ devA: 5, devB: 7, devC: 1 });
    expect(sumCounter(ab.c, 'uses')).toBe(13);
  });

  it('墓碑与复活：del 大于任意内容 HLC 为已删除，之后更新内容复活', () => {
    const alive = makeItem('item-1', {
      f: { title: ['v1', h(1000, 0, 'devA')] },
    });
    const deleted = makeItem('item-1', {
      f: { title: ['v1', h(1000, 0, 'devA')] },
      del: h(2000, 0, 'devB'),
    });
    const m1 = mergeItem(alive, deleted);
    expect(isItemDeleted(m1)).toBe(true);

    // 复活：写入更新的 title（HLC 3000 > del 2000）
    const revived = makeItem('item-1', {
      f: { title: ['v2', h(3000, 0, 'devA')] },
      del: h(2000, 0, 'devB'),
    });
    const m2 = mergeItem(m1, revived);
    expect(isItemDeleted(m2)).toBe(false);
    expect(m2.f.title?.[0]).toBe('v2');
  });

  it('自然键去重（otp -> mail -> login），同自然键保留字典序较小 id 并重密封敏感字段', () => {
    const key = generateDataKey();
    const seed = 'JBSWY3DPEHPK3PXP';
    const pass = 'my-secret-pass';
    const seedA = sealFieldValue(key, 'item-a', 'otp.secret', seed);
    const seedB = sealFieldValue(key, 'item-b', 'otp.secret', seed);
    const passB = sealFieldValue(key, 'item-b', 'login.password', pass);

    const a = makeItem('item-a', {
      f: { title: ['GitHub', h(1000, 0, 'devA')], note: ['from A', h(1000, 0, 'devA')] },
      t: { otp: [1, h(1000, 0, 'devA')] },
      p: {
        'otp.secret': [seedA, h(1000, 0, 'devA')],
        'login.username': ['alice', h(1000, 0, 'devA')],
      },
    });
    const b = makeItem('item-b', {
      f: { title: ['GitHub', h(1000, 0, 'devB')], note: ['from B', h(1200, 0, 'devB')] },
      t: { otp: [1, h(1000, 0, 'devB')], login: [1, h(1200, 0, 'devB')] },
      p: {
        'otp.secret': [seedB, h(1000, 0, 'devB')],
        'login.username': ['alice', h(1000, 0, 'devB')],
        'login.password': [passB, h(1200, 0, 'devB')],
      },
    });

    const merged = mergeItems([a], [b], {
      getNaturalKeys: (item) => {
        const types = Object.entries(item.t).filter(([, v]) => v[0] === 1).map(([k]) => k);
        const plain: Record<string, unknown> = {};
        for (const [k, entry] of Object.entries(item.p)) {
          plain[k] = entry[0];
        }
        return computeItemNaturalKeys({
          types,
          title: typeof item.f.title?.[0] === 'string' ? item.f.title[0] : '',
          params: plain,
          revealOtpSeed: () => {
            const v = item.p['otp.secret']?.[0];
            if (typeof v !== 'string') return null;
            return v.startsWith('vf1:') ? unsealFieldValue(key, item.id, 'otp.secret', v) : v;
          },
        });
      },
      resealSecret: (fromId, toId, fieldKey, sealed) => {
        const pt = unsealFieldValue(key, fromId, fieldKey, sealed);
        return sealFieldValue(key, toId, fieldKey, pt);
      },
    });

    const canonical = merged.find((x) => x.id === 'item-a')!;
    const dup = merged.find((x) => x.id === 'item-b')!;
    expect(isItemDeleted(canonical)).toBe(false);
    expect(isItemDeleted(dup)).toBe(true);
    expect(dup.mergedInto).toBe('item-a');
    expect(canonical.f.note?.[0]).toBe('from B');
    // 从 item-b 吸收过来的 login.password 已重密封到 item-a，能用 item-a 解开
    const sealedPassOnA = canonical.p['login.password']?.[0] as string;
    expect(unsealFieldValue(key, 'item-a', 'login.password', sealedPassOnA)).toBe(pass);
  });

  it('otp 自然键不同而 login 自然键相同的两条条目绝不合并', () => {
    const a = makeItem('item-a', {
      t: { login: [1, h(1000, 0, 'devA')], otp: [1, h(1000, 0, 'devA')] },
      p: {
        'login.url': ['https://github.com/login', h(1000, 0, 'devA')],
        'login.username': ['alice', h(1000, 0, 'devA')],
        'otp.secret': ['SEED_ONE', h(1000, 0, 'devA')],
      },
    });
    const b = makeItem('item-b', {
      t: { login: [1, h(1000, 0, 'devB')], otp: [1, h(1000, 0, 'devB')] },
      p: {
        'login.url': ['https://github.com/settings', h(1000, 0, 'devB')],
        'login.username': ['alice', h(1000, 0, 'devB')],
        'otp.secret': ['SEED_TWO', h(1000, 0, 'devB')],
      },
    });

    const merged = mergeItems([a], [b], {
      getNaturalKeys: (item) => {
        const types = Object.entries(item.t).filter(([, v]) => v[0] === 1).map(([k]) => k);
        const plain: Record<string, unknown> = {};
        for (const [k, entry] of Object.entries(item.p)) plain[k] = entry[0];
        return computeItemNaturalKeys({
          types,
          title: typeof item.f.title?.[0] === 'string' ? item.f.title[0] : '',
          params: plain,
          revealOtpSeed: () => (typeof item.p['otp.secret']?.[0] === 'string' ? item.p['otp.secret'][0] : null),
        });
      },
    });
    expect(merged.filter((x) => !isItemDeleted(x)).map((x) => x.id)).toEqual(['item-a', 'item-b']);
  });

  it('mail 与 login 自然键各自去重', () => {
    const m1 = makeItem('m-1', {
      t: { mail: [1, h(1000, 0, 'devA')] },
      p: { 'mail.address': ['Alice@Example.com', h(1000, 0, 'devA')] },
    });
    const m2 = makeItem('m-2', {
      t: { mail: [1, h(1100, 0, 'devB')] },
      p: { 'mail.address': ['alice@example.com', h(1100, 0, 'devB')] },
    });
    const res = mergeItems([m1], [m2], {
      getNaturalKeys: (item) => {
        const types = Object.entries(item.t).filter(([, v]) => v[0] === 1).map(([k]) => k);
        const plain: Record<string, unknown> = {};
        for (const [k, entry] of Object.entries(item.p)) plain[k] = entry[0];
        return computeItemNaturalKeys({
          types,
          title: typeof item.f.title?.[0] === 'string' ? item.f.title[0] : '',
          params: plain,
        });
      },
    });
    expect(res.filter((x) => !isItemDeleted(x)).map((x) => x.id)).toEqual(['m-1']);
    expect(res.find((x) => x.id === 'm-2')?.mergedInto).toBe('m-1');
  });

  it('并发修改同一自定义类型按参数并集收敛且不丢参数', () => {
    const tA: VaultWireType = {
      key: 'bank',
      label: ['银行卡', h(1000, 0, 'devA')],
      params: {
        cardNo: [{ key: 'cardNo', label: '卡号', kind: 'text' }, h(1000, 0, 'devA')],
        pin: [{ key: 'pin', label: '密码', kind: 'secret' }, h(1100, 0, 'devA')],
      },
      order: [['cardNo', 'pin'], h(1100, 0, 'devA')],
    };
    const tB: VaultWireType = {
      key: 'bank',
      label: ['银行账户', h(1200, 0, 'devB')],
      params: {
        cardNo: [{ key: 'cardNo', label: '银行卡号', kind: 'text' }, h(1050, 0, 'devB')],
        cvv: [{ key: 'cvv', label: '安全码', kind: 'secret' }, h(1150, 0, 'devB')],
      },
      order: [['cardNo', 'cvv'], h(1150, 0, 'devB')],
    };

    const ab = mergeType(tA, tB);
    const ba = mergeType(tB, tA);
    expect(canonicalJson(ab)).toBe(canonicalJson(ba));
    expect(ab.label[0]).toBe('银行账户');
    expect(Object.keys(ab.params).sort()).toEqual(['cardNo', 'cvv', 'pin']);
    expect(ab.params.cardNo?.[0].label).toBe('银行卡号');
    // order 按 HLC 取新，而 params 保留完整并集（pin 不丢）
    expect(ab.order[0]).toEqual(['cardNo', 'cvv']);
    expect(ab.params.pin?.[0].label).toBe('密码');

    // mergeTypes 幂等
    expect(canonicalJson(mergeTypes([ab], [ab]))).toBe(canonicalJson([ab]));
  });

  it('标签/分组定义按字段 HLC 合并与墓碑', () => {
    const a: VaultWireTag = {
      name: '工作/后端',
      id: ['g-1', h(1000, 0, 'devA')],
      kind: ['group', h(1000, 0, 'devA')],
      label: ['后端', h(1000, 0, 'devA')],
      parent: ['工作', h(1000, 0, 'devA')],
      color: ['#3b82f6', h(1000, 0, 'devA')],
      sort: [1, h(1000, 0, 'devA')],
    };
    const b: VaultWireTag = {
      name: '工作/后端',
      id: ['g-1', h(1000, 0, 'devA')],
      kind: ['group', h(1000, 0, 'devA')],
      label: ['后端组', h(1200, 0, 'devB')],
      parent: ['工作', h(1000, 0, 'devA')],
      color: ['#10b981', h(900, 0, 'devB')],
      sort: [2, h(1100, 0, 'devB')],
    };
    const ab = mergeTag(a, b);
    const ba = mergeTag(b, a);
    expect(canonicalJson(ab)).toBe(canonicalJson(ba));
    expect(ab.label[0]).toBe('后端组');
    expect(ab.color[0]).toBe('#3b82f6');
    expect(ab.sort[0]).toBe(2);
    expect(canonicalJson(mergeTags([a], [b]))).toBe(canonicalJson(mergeTags([b], [a])));
  });

  it('随机化属性测试：mergeItems 满足交换律、结合律与幂等（纯 CRDT + 含自然键去重）', () => {
    let seed = 42;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;
    const devs = ['devA', 'devB', 'devC'];
    const ids = ['id-1', 'id-2', 'id-3', 'id-4'];

    // 1. 纯字段/类型/标签/计数器/墓碑合并：对任意随机输入严格满足交换律、结合律、幂等
    const genRawSet = (): VaultWireItem[] => {
      const out: VaultWireItem[] = [];
      for (const id of ids) {
        if (rand() < 0.35) continue;
        const ts1 = 1_700_000_000_000 + Math.floor(rand() * 20);
        const ts2 = 1_700_000_000_000 + Math.floor(rand() * 20);
        const dev = pick(devs);
        out.push(
          makeItem(id, {
            f: { title: [`T-${Math.floor(rand() * 5)}`, h(ts1, 2, dev)], note: [`N-${Math.floor(rand() * 5)}`, h(ts2, 0, dev)] },
            t: { login: [rand() < 0.5 ? 1 : 0, h(ts1, 3, dev)], note: [rand() < 0.5 ? 1 : 0, h(ts2, 1, dev)] },
            g: { work: [rand() < 0.5 ? 1 : 0, h(ts2, 2, dev)] },
            p: { 'login.username': [pick(['alice', 'bob']), h(ts1, 1, dev)] },
            c: { uses: { [dev]: Math.floor(rand() * 5) } },
            ...(rand() < 0.2 ? { del: h(ts2 + 5, 0, dev) } : {}),
          }),
        );
      }
      return out;
    };

    for (let i = 0; i < 60; i++) {
      const A = genRawSet();
      const B = genRawSet();
      const C = genRawSet();
      expect(canonicalJson(mergeItems(A, A))).toBe(canonicalJson(mergeItems(A, [])));
      expect(canonicalJson(mergeItems(A, B))).toBe(canonicalJson(mergeItems(B, A)));
      expect(canonicalJson(mergeItems(mergeItems(A, B), C))).toBe(canonicalJson(mergeItems(A, mergeItems(B, C))));
    }

    // 2. 含自然键去重（固定每个 id 的身份自然键，模拟多端独立创建重复条目并并发修改其他字段）
    const idIdentity: Record<string, { title: string; url: string; user: string; otpSeed: string }> = {
      'id-1': { title: 'GitHub', url: 'https://github.com', user: 'alice', otpSeed: 'JBSWY3DPEHPK3PXP' },
      'id-2': { title: 'GitHub', url: 'https://github.com', user: 'alice', otpSeed: 'JBSWY3DPEHPK3PXP' },
      'id-3': { title: 'GitHub', url: 'https://github.com', user: 'alice', otpSeed: 'GEZDGNBVGY3TQOJQ' },
      'id-4': { title: 'GitLab', url: 'https://gitlab.com', user: 'bob', otpSeed: '' },
    };

    const genDedupeSet = (): VaultWireItem[] => {
      const out: VaultWireItem[] = [];
      for (const id of ids) {
        if (rand() < 0.35) continue;
        const ident = idIdentity[id]!;
        const ts1 = 1_700_000_000_000 + Math.floor(rand() * 20);
        const dev = pick(devs);
        const p: VaultWireItem['p'] = {
          'login.url': [ident.url, h(1_700_000_000_000, 0, 'init')],
          'login.username': [ident.user, h(1_700_000_000_000, 0, 'init')],
        };
        if (ident.otpSeed) p['otp.secret'] = [ident.otpSeed, h(1_700_000_000_000, 0, 'init')];
        out.push(
          makeItem(id, {
            f: { title: [ident.title, h(1_700_000_000_000, 0, 'init')], note: [`N-${Math.floor(rand() * 5)}`, h(ts1, 1, dev)] },
            t: { login: [1, h(1_700_000_000_000, 0, 'init')], ...(ident.otpSeed ? { otp: [1, h(1_700_000_000_000, 0, 'init')] } : {}) },
            g: { work: [rand() < 0.5 ? 1 : 0, h(ts1, 2, dev)] },
            p,
            c: { uses: { [dev]: Math.floor(rand() * 5) } },
          }),
        );
      }
      return out;
    };

    const opts = {
      getNaturalKeys: (item: VaultWireItem) => {
        const types = Object.entries(item.t).filter(([, v]) => v[0] === 1).map(([k]) => k);
        const plain: Record<string, unknown> = {};
        for (const [k, entry] of Object.entries(item.p)) plain[k] = entry[0];
        return computeItemNaturalKeys({
          types,
          title: typeof item.f.title?.[0] === 'string' ? item.f.title[0] : '',
          params: plain,
          revealOtpSeed: () => (typeof item.p['otp.secret']?.[0] === 'string' ? item.p['otp.secret'][0] : null),
        });
      },
    };

    for (let i = 0; i < 60; i++) {
      const A = genDedupeSet();
      const B = genDedupeSet();
      const C = genDedupeSet();
      expect(canonicalJson(mergeItems(A, A, opts))).toBe(canonicalJson(mergeItems(A, [], opts)));
      expect(canonicalJson(mergeItems(A, B, opts))).toBe(canonicalJson(mergeItems(B, A, opts)));
      expect(canonicalJson(mergeItems(mergeItems(A, B, opts), C, opts))).toBe(
        canonicalJson(mergeItems(A, mergeItems(B, C, opts), opts)),
      );
    }
  });
});

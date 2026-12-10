import { describe, expect, it } from 'vitest';
import { defaultCategories } from './categories.js';
import { HlcClock, compareHlc, formatHlc, parseHlc } from './hlc.js';
import {
  canonicalJson,
  extractFields,
  isRecordDeleted,
  mergeCategoryRecords,
  mergeRecord,
  sumCounter,
  type VaultWireRecord,
} from './merge.js';

describe('vault/hlc', () => {
  it('格式可按字典序比较，tick 严格单调递增，observe 推进高水位', () => {
    let now = 1700000000000;
    const clock = new HlcClock('devA', { now: () => now });
    const h1 = clock.tick();
    const h2 = clock.tick();
    const h3 = clock.tick();
    expect(compareHlc(h1, h2)).toBeLessThan(0);
    expect(compareHlc(h2, h3)).toBeLessThan(0);
    expect(parseHlc(h1)).toEqual({ ms: 1700000000000, count: 0, deviceId: 'devA' });
    expect(parseHlc(h2)).toEqual({ ms: 1700000000000, count: 1, deviceId: 'devA' });

    // 观测到更未来的远端 HLC
    const remoteFuture = formatHlc(1700000050000, 5, 'devZ');
    clock.observe(remoteFuture);
    const h4 = clock.tick();
    expect(compareHlc(remoteFuture, h4)).toBeLessThan(0);
    expect(parseHlc(h4)).toEqual({ ms: 1700000050000, count: 6, deviceId: 'devA' });

    // 物理时间超过高水位后计数归零
    now = 1700000099999;
    const h5 = clock.tick();
    expect(parseHlc(h5)).toEqual({ ms: 1700000099999, count: 0, deviceId: 'devA' });
  });
});

describe('vault/merge', () => {
  const twoFaCat = defaultCategories.require('2fa.entry');

  it('字段 LWW、删除与复活、计数器每设备取大', () => {
    const a: VaultWireRecord = {
      id: 'e1',
      f: {
        issuer: ['GitHub', '1700000000010-0000-devA'],
        account: ['alice', '1700000000010-0000-devA'],
        note: ['old', '1700000000010-0000-devA'],
      },
      c: { uses: { devA: 5, devB: 1 } },
    };
    const b: VaultWireRecord = {
      id: 'e1',
      f: {
        issuer: ['GitHub Inc', '1700000000020-0000-devB'],
        note: ['older', '1700000000005-0000-devB'],
      },
      c: { uses: { devA: 3, devB: 4 } },
    };
    const merged = mergeRecord(a, b);
    expect(extractFields(merged)).toEqual({
      issuer: 'GitHub Inc',
      account: 'alice',
      note: 'old',
    });
    expect(merged.c).toEqual({ uses: { devA: 5, devB: 4 } });
    expect(sumCounter(merged.c, 'uses')).toBe(9);

    // 删除（del > 所有字段 HLC）
    const deleted: VaultWireRecord = {
      ...merged,
      del: '1700000000030-0000-devA',
    };
    expect(isRecordDeleted(deleted)).toBe(true);

    // 删除后有更新的修改 -> 复活
    const revived = mergeRecord(deleted, {
      id: 'e1',
      f: { note: ['back', '1700000000040-0000-devB'] },
    });
    expect(isRecordDeleted(revived)).toBe(false);
    expect(extractFields(revived).note).toBe('back');
  });

  it('自然键去重：保留 id 较小者，合并字段与计数，另一条打墓碑并记 mergedInto', () => {
    const recA: VaultWireRecord = {
      id: 'id-001',
      f: {
        issuer: ['GitHub', '1700000000010-0000-devA'],
        account: ['Alice', '1700000000010-0000-devA'],
        secret: ['JBSWY3DPEHPK3PXP', '1700000000010-0000-devA'],
        note: ['from-A', '1700000000010-0000-devA'],
      },
      c: { uses: { devA: 2 } },
    };
    const recB: VaultWireRecord = {
      id: 'id-002',
      f: {
        issuer: ['  github ', '1700000000005-0000-devB'],
        account: ['alice', '1700000000005-0000-devB'],
        secret: ['jbsw-y3dp-ehpk-3pxp', '1700000000005-0000-devB'],
        note: ['from-B-newer', '1700000000020-0000-devB'],
      },
      c: { uses: { devB: 3 } },
    };

    const resAB = mergeCategoryRecords([recA], [recB], twoFaCat);
    const resBA = mergeCategoryRecords([recB], [recA], twoFaCat);
    expect(canonicalJson(resAB)).toBe(canonicalJson(resBA));

    const canonical = resAB.find((r) => r.id === 'id-001')!;
    const dup = resAB.find((r) => r.id === 'id-002')!;
    expect(isRecordDeleted(canonical)).toBe(false);
    expect(extractFields(canonical).note).toBe('from-B-newer');
    expect(sumCounter(canonical.c, 'uses')).toBe(5);
    expect(isRecordDeleted(dup)).toBe(true);
    expect(dup.mergedInto).toBe('id-001');
  });

  it('随机化性质测试：交换律、结合律、幂等（含自然键去重、删除、复活、计数）', () => {
    // 确定性伪随机数（Mulberry32）
    let seed = 0x12345678;
    const rand = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;

    const ids = ['r1', 'r2', 'r3', 'r4'];
    const secrets = ['JBSWY3DPEHPK3PXP', 'NB2HI4DTHIXS633P', 'MFRGGZDFMZTWQ2LK'];
    const devs = ['dA', 'dB', 'dC'];

    for (let trial = 0; trial < 120; trial++) {
      // 1. 同 id 合并（任意字段随机变更、删除、复活、计数）：严格满足交换律、结合律、幂等
      const genRawSet = (): VaultWireRecord[] => {
        const out: VaultWireRecord[] = [];
        for (const id of ids) {
          if (rand() < 0.35) continue;
          const f: Record<string, [unknown, string]> = {};
          const mkHlc = () => formatHlc(1700000000000 + Math.floor(rand() * 20), Math.floor(rand() * 4), pick(devs));
          if (rand() < 0.8) f.issuer = [pick(['GitHub', 'Google']), mkHlc()];
          if (rand() < 0.8) f.account = [pick(['alice', 'bob']), mkHlc()];
          if (rand() < 0.8) f.secret = [pick(secrets), mkHlc()];
          if (rand() < 0.6) f.note = [pick(['n1', 'n2', 'n3']), mkHlc()];
          const rec: VaultWireRecord = { id, f };
          if (rand() < 0.5) rec.c = { uses: { [pick(devs)]: Math.floor(rand() * 10) + 1 } };
          if (rand() < 0.35) rec.del = mkHlc();
          out.push(rec);
        }
        return out;
      };

      const R1 = genRawSet();
      const R2 = genRawSet();
      const R3 = genRawSet();
      const r1Norm = mergeCategoryRecords(R1, []);
      expect(canonicalJson(mergeCategoryRecords(r1Norm, r1Norm))).toBe(canonicalJson(r1Norm));
      const r12 = mergeCategoryRecords(R1, R2);
      const r21 = mergeCategoryRecords(R2, R1);
      expect(canonicalJson(r12)).toBe(canonicalJson(r21));
      expect(canonicalJson(mergeCategoryRecords(r12, R3))).toBe(
        canonicalJson(mergeCategoryRecords(R1, mergeCategoryRecords(R2, R3))),
      );

      // 2. 带自然键去重（活跃记录并发创建/编辑/计数）：严格满足交换律、结合律、幂等
      const nkById = new Map<string, { issuer: string; account: string; secret: string }>();
      for (const id of ids) {
        nkById.set(id, {
          issuer: pick(['GitHub', 'Google']),
          account: pick(['alice', 'bob']),
          secret: pick(secrets),
        });
      }

      const genDedupSet = (withDeletes: boolean): VaultWireRecord[] => {
        const out: VaultWireRecord[] = [];
        for (const id of ids) {
          if (rand() < 0.35) continue;
          const nk = nkById.get(id)!;
          const mkHlc = () => formatHlc(1700000000000 + Math.floor(rand() * 20), Math.floor(rand() * 4), pick(devs));
          const f: Record<string, [unknown, string]> = {
            issuer: [nk.issuer, '1700000000000-0000-init'],
            account: [nk.account, '1700000000000-0000-init'],
            secret: [nk.secret, '1700000000000-0000-init'],
          };
          if (rand() < 0.7) f.note = [pick(['n1', 'n2', 'n3']), mkHlc()];
          if (rand() < 0.5) f.pinned = [rand() < 0.5, mkHlc()];
          const rec: VaultWireRecord = { id, f };
          if (rand() < 0.5) rec.c = { uses: { [pick(devs)]: Math.floor(rand() * 10) + 1 } };
          if (withDeletes && rand() < 0.25) rec.del = mkHlc();
          out.push(rec);
        }
        return out;
      };

      const A = genDedupSet(false);
      const B = genDedupSet(false);
      const C = genDedupSet(false);

      // 幂等
      const normA = mergeCategoryRecords(A, [], twoFaCat);
      expect(canonicalJson(mergeCategoryRecords(normA, normA, twoFaCat))).toBe(canonicalJson(normA));

      // 交换律
      const ab = mergeCategoryRecords(A, B, twoFaCat);
      const ba = mergeCategoryRecords(B, A, twoFaCat);
      expect(canonicalJson(ab)).toBe(canonicalJson(ba));

      // 结合律
      const ab_c = mergeCategoryRecords(ab, C, twoFaCat);
      const bc = mergeCategoryRecords(B, C, twoFaCat);
      const a_bc = mergeCategoryRecords(A, bc, twoFaCat);
      expect(canonicalJson(ab_c)).toBe(canonicalJson(a_bc));

      // 3. 带自然键去重 + 随机删除/复活：严格满足交换律与幂等
      const D1 = genDedupSet(true);
      const D2 = genDedupSet(true);
      const d12 = mergeCategoryRecords(D1, D2, twoFaCat);
      const d21 = mergeCategoryRecords(D2, D1, twoFaCat);
      expect(canonicalJson(d12)).toBe(canonicalJson(d21));
      expect(canonicalJson(mergeCategoryRecords(d12, d12, twoFaCat))).toBe(canonicalJson(d12));
    }
  });
});

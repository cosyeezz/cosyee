import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateSession } from '../../engine/host/migrateCodex.js';

describe('migrate/codex', () => {
  let root: string;
  let prevEnv: string | undefined;

  beforeEach(() => {
    prevEnv = process.env.COSYEE_CODEX_ACCOUNTS_DIR;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mig-codex-test-'));
    process.env.COSYEE_CODEX_ACCOUNTS_DIR = root;
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.COSYEE_CODEX_ACCOUNTS_DIR;
    else process.env.COSYEE_CODEX_ACCOUNTS_DIR = prevEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('copies rollout file to matching relative path and keeps source untouched', async () => {
    const tid = '01a22eae-d212-7520-87c4-3ad4d94acf11';
    const rel = path.join('sessions', '2026', '11', '30', `rollout-2026-11-30T14-59-00-${tid}.jsonl`);
    const src = path.join(root, 'default', rel);
    const dst = path.join(root, 'acc-b', rel);

    fs.mkdirSync(path.dirname(src), { recursive: true });
    fs.writeFileSync(src, '{"type":"session_meta"}\n{"type":"turn"}\n');

    const res = await migrateSession({ sessionId: tid, cwd: '/tmp/ws', fromAccountId: 'default', toAccountId: 'acc-b' });
    expect(res).toEqual({ ok: true, sessionId: tid });
    expect(fs.readFileSync(dst, 'utf8')).toBe('{"type":"session_meta"}\n{"type":"turn"}\n');
    expect(fs.existsSync(src)).toBe(true);
  });

  it('overwrites target rollout and removes stale duplicate at different path', async () => {
    const tid = '01a22eae-d212-7520-87c4-3ad4d94acf22';
    const relNew = path.join('sessions', '2026', '11', '30', `rollout-2026-11-30T15-00-00-${tid}.jsonl`);
    const relOld = path.join('sessions', '2026', '11', '29', `rollout-2026-11-29T10-00-00-${tid}.jsonl.zst`);

    const src = path.join(root, 'acc-a', relNew);
    const dstOld = path.join(root, 'acc-b', relOld);
    const dstNew = path.join(root, 'acc-b', relNew);

    fs.mkdirSync(path.dirname(src), { recursive: true });
    fs.mkdirSync(path.dirname(dstOld), { recursive: true });
    fs.writeFileSync(src, 'v2-latest\n');
    fs.writeFileSync(dstOld, 'v1-stale');

    const res = await migrateSession({ sessionId: tid, cwd: '/tmp/ws', fromAccountId: 'acc-a', toAccountId: 'acc-b' });
    expect(res).toEqual({ ok: true, sessionId: tid });
    expect(fs.readFileSync(dstNew, 'utf8')).toBe('v2-latest\n');
    expect(fs.existsSync(dstOld)).toBe(false);

    // Switch back B -> A with updated content
    fs.writeFileSync(dstNew, 'v3-from-b\n');
    const resBack = await migrateSession({ sessionId: tid, cwd: '/tmp/ws', fromAccountId: 'acc-b', toAccountId: 'acc-a' });
    expect(resBack).toEqual({ ok: true, sessionId: tid });
    expect(fs.readFileSync(src, 'utf8')).toBe('v3-from-b\n');
  });

  it('finds rollout in archived_sessions and copies it into target sessions/', async () => {
    const tid = '01a22eae-d212-7520-87c4-3ad4d94acf33';
    const src = path.join(root, 'acc-a', 'archived_sessions', '2026', '11', '30', `rollout-2026-11-30T10-00-00-${tid}.jsonl.zst`);
    fs.mkdirSync(path.dirname(src), { recursive: true });
    fs.writeFileSync(src, 'compressed-bytes');

    const res = await migrateSession({ sessionId: tid, cwd: '/tmp/ws', fromAccountId: 'acc-a', toAccountId: 'acc-b' });
    expect(res).toEqual({ ok: true, sessionId: tid });
    const dst = path.join(root, 'acc-b', 'sessions', '2026', '11', '30', `rollout-2026-11-30T10-00-00-${tid}.jsonl.zst`);
    expect(fs.readFileSync(dst, 'utf8')).toBe('compressed-bytes');
  });

  it('returns ok:false when rollout is missing or ids are invalid', async () => {
    expect((await migrateSession({ sessionId: '01a22eae-0000-7000-8000-000000000000', cwd: '/tmp', fromAccountId: 'a', toAccountId: 'b' })).ok).toBe(false);
    expect((await migrateSession({ sessionId: '../bad', cwd: '/tmp', fromAccountId: 'a', toAccountId: 'b' })).ok).toBe(false);
    expect((await migrateSession({ sessionId: 'valid-id', cwd: '/tmp', fromAccountId: '../bad', toAccountId: 'b' })).ok).toBe(false);
  });

  it('returns ok:true as no-op when fromAccountId equals toAccountId', async () => {
    const tid = '01a22eae-d212-7520-87c4-3ad4d94acf44';
    expect(await migrateSession({ sessionId: tid, cwd: '/tmp', fromAccountId: 'default', toAccountId: 'default' })).toEqual({ ok: true, sessionId: tid });
  });
});

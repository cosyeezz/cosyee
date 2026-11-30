import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateSession } from './dsh.js';

describe('migrate/dsh', () => {
  let root: string;
  let prevEnv: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mig-dsh-'));
    prevEnv = process.env.COSYEE_DSH_ACCOUNTS_DIR;
    process.env.COSYEE_DSH_ACCOUNTS_DIR = root;
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.COSYEE_DSH_ACCOUNTS_DIR;
    else process.env.COSYEE_DSH_ACCOUNTS_DIR = prevEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('copies session directory, per-session projcache, and merges legacy projcache', async () => {
    const sid = '0c44f3c9-ad65-4a18-a78c-21ff22e44c24';
    const dirA = path.join(root, 'accA');
    const dirB = path.join(root, 'accB');

    fs.mkdirSync(path.join(dirA, 'sessions', '--F-Cosyee--', sid), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'sessions', '--F-Cosyee--', sid, 'session.v4.jsonl.zstd'), 'zstd-bytes');
    fs.mkdirSync(path.join(dirA, 'storages', 'session_projcache', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'storages', 'session_projcache', 'sessions', `${sid}.json`), '{"version":7}');
    fs.writeFileSync(
      path.join(dirA, 'storages', 'session_projcache.json'),
      JSON.stringify({ unit: { name: 'session_projcache', version: 3 }, global: null, tables: { sessions: { [sid]: { title: 'A' } } } }),
    );

    // 目标账号已有旧版 projcache，包含另一条会话
    fs.mkdirSync(path.join(dirB, 'storages'), { recursive: true });
    fs.writeFileSync(
      path.join(dirB, 'storages', 'session_projcache.json'),
      JSON.stringify({ unit: { name: 'session_projcache', version: 3 }, global: null, tables: { sessions: { other: { title: 'B' } } } }),
    );

    const res = await migrateSession({ sessionId: sid, cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(res).toEqual({ ok: true, sessionId: sid });

    expect(fs.readFileSync(path.join(dirB, 'sessions', '--F-Cosyee--', sid, 'session.v4.jsonl.zstd'), 'utf8')).toBe('zstd-bytes');
    expect(fs.readFileSync(path.join(dirB, 'storages', 'session_projcache', 'sessions', `${sid}.json`), 'utf8')).toBe('{"version":7}');
    const merged = JSON.parse(fs.readFileSync(path.join(dirB, 'storages', 'session_projcache.json'), 'utf8'));
    expect(merged.tables.sessions).toEqual({ other: { title: 'B' }, [sid]: { title: 'A' } });
    // 源目录未删
    expect(fs.existsSync(path.join(dirA, 'sessions', '--F-Cosyee--', sid, 'session.v4.jsonl.zstd'))).toBe(true);
  });

  it('overwrites existing target session directory with latest source content', async () => {
    const sid = 'session-1111';
    const dirA = path.join(root, 'accA');
    const dirB = path.join(root, 'accB');

    fs.mkdirSync(path.join(dirA, 'sessions', '--F-Cosyee--', sid), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'sessions', '--F-Cosyee--', sid, 'session.v4.jsonl.zstd'), 'v2');
    fs.mkdirSync(path.join(dirB, 'sessions', '--F-Cosyee--', sid), { recursive: true });
    fs.writeFileSync(path.join(dirB, 'sessions', '--F-Cosyee--', sid, 'session.v4.jsonl.zstd'), 'v1');
    fs.writeFileSync(path.join(dirB, 'sessions', '--F-Cosyee--', sid, 'stale.tmp'), 'old');

    const res = await migrateSession({ sessionId: sid, cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(res).toEqual({ ok: true, sessionId: sid });
    expect(fs.readFileSync(path.join(dirB, 'sessions', '--F-Cosyee--', sid, 'session.v4.jsonl.zstd'), 'utf8')).toBe('v2');
    expect(fs.existsSync(path.join(dirB, 'sessions', '--F-Cosyee--', sid, 'stale.tmp'))).toBe(false);
  });

  it('returns ok:false when source session is missing or IDs are invalid', async () => {
    const r1 = await migrateSession({ sessionId: 'missing', cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(r1.ok).toBe(false);

    const r2 = await migrateSession({ sessionId: '../bad', cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(r2.ok).toBe(false);
  });
});

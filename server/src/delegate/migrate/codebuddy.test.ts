import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateSession } from './codebuddy.js';

describe('migrate/codebuddy', () => {
  let root: string;
  let prevEnv: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mig-cb-'));
    prevEnv = process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR;
    process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR = root;
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR;
    else process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR = prevEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('copies session jsonl and companion tool-results directory, preserving source', async () => {
    const sid = '01a2264c-4e15-79a8-b462-4bb51add5fcd';
    const srcProj = path.join(root, 'accA', '.codebuddy', 'projects', 'f-Cosyee');
    fs.mkdirSync(path.join(srcProj, sid, 'tool-results'), { recursive: true });
    fs.writeFileSync(path.join(srcProj, `${sid}.jsonl`), '{"type":"session-meta"}\n');
    fs.writeFileSync(path.join(srcProj, sid, 'tool-results', 'call_1.txt'), 'big output');

    const res = await migrateSession({ sessionId: sid, cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(res).toEqual({ ok: true, sessionId: sid });

    const dstProj = path.join(root, 'accB', '.codebuddy', 'projects', 'f-Cosyee');
    expect(fs.readFileSync(path.join(dstProj, `${sid}.jsonl`), 'utf8')).toBe('{"type":"session-meta"}\n');
    expect(fs.readFileSync(path.join(dstProj, sid, 'tool-results', 'call_1.txt'), 'utf8')).toBe('big output');
    // 源文件仍在
    expect(fs.existsSync(path.join(srcProj, `${sid}.jsonl`))).toBe(true);
  });

  it('overwrites existing target session with latest source content', async () => {
    const sid = '01a2264c-0000-7000-8000-000000000001';
    const srcProj = path.join(root, 'accA', '.codebuddy', 'projects', 'f-Cosyee');
    const dstProj = path.join(root, 'accB', '.codebuddy', 'projects', 'f-Cosyee');
    fs.mkdirSync(srcProj, { recursive: true });
    fs.mkdirSync(path.join(dstProj, sid), { recursive: true });
    fs.writeFileSync(path.join(srcProj, `${sid}.jsonl`), 'v2-jsonl\n');
    fs.writeFileSync(path.join(dstProj, `${sid}.jsonl`), 'v1-jsonl\n');
    fs.writeFileSync(path.join(dstProj, sid, 'old.txt'), 'stale');

    const res = await migrateSession({ sessionId: sid, cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(res).toEqual({ ok: true, sessionId: sid });
    expect(fs.readFileSync(path.join(dstProj, `${sid}.jsonl`), 'utf8')).toBe('v2-jsonl\n');
  });

  it('returns ok:false when session does not exist or IDs are invalid', async () => {
    const r1 = await migrateSession({ sessionId: 'no-such-session', cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(r1.ok).toBe(false);

    const r2 = await migrateSession({ sessionId: '../bad', cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(r2.ok).toBe(false);
  });
});

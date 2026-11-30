import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateSession } from './pi.js';

describe('migrate/pi', () => {
  let root: string;
  let prevEnv: string | undefined;

  beforeEach(() => {
    prevEnv = process.env.COSYEE_PI_ACCOUNTS_DIR;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mig-pi-test-'));
    process.env.COSYEE_PI_ACCOUNTS_DIR = root;
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.COSYEE_PI_ACCOUNTS_DIR;
    else process.env.COSYEE_PI_ACCOUNTS_DIR = prevEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('copies flat session jsonl and prompts/<id>.md without deleting source', async () => {
    const sid = '74ee9fff-a157-4b0f-80b1-48f50a1dc617';
    const fileName = `2026-11-30T23-01-02-880Z_${sid}.jsonl`;
    const accA = path.join(root, 'pi-a');
    const accB = path.join(root, 'pi-b');

    fs.mkdirSync(path.join(accA, 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(accA, 'prompts'), { recursive: true });
    fs.writeFileSync(path.join(accA, 'sessions', fileName), '{"type":"session","id":"' + sid + '"}\n');
    fs.writeFileSync(path.join(accA, 'prompts', `${sid}.md`), 'system instructions');

    const res = await migrateSession({ sessionId: sid, cwd: '/tmp/ws', fromAccountId: 'pi-a', toAccountId: 'pi-b' });
    expect(res).toEqual({ ok: true, sessionId: sid });

    expect(fs.readFileSync(path.join(accB, 'sessions', fileName), 'utf8')).toBe('{"type":"session","id":"' + sid + '"}\n');
    expect(fs.readFileSync(path.join(accB, 'prompts', `${sid}.md`), 'utf8')).toBe('system instructions');
    expect(fs.existsSync(path.join(accA, 'sessions', fileName))).toBe(true);
    expect(fs.existsSync(path.join(accA, 'prompts', `${sid}.md`))).toBe(true);
  });

  it('handles cwd-subdir layout, overwrites on round-trip, and removes stale duplicates', async () => {
    const sid = '84ee9fff-a157-4b0f-80b1-48f50a1dc618';
    const accA = path.join(root, 'pi-a');
    const accB = path.join(root, 'pi-b');
    const relNew = path.join('--tmp-ws--', `2026-11-30T23-05-00-000Z_${sid}.jsonl`);
    const relStale = `2026-11-30T22-00-00-000Z_${sid}.jsonl`;

    fs.mkdirSync(path.join(accA, 'sessions', '--tmp-ws--'), { recursive: true });
    fs.mkdirSync(path.join(accB, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(accA, 'sessions', relNew), 'turn1\n');
    fs.writeFileSync(path.join(accB, 'sessions', relStale), 'stale\n');

    expect(await migrateSession({ sessionId: sid, cwd: '/tmp/ws', fromAccountId: 'pi-a', toAccountId: 'pi-b' })).toEqual({ ok: true, sessionId: sid });
    expect(fs.readFileSync(path.join(accB, 'sessions', relNew), 'utf8')).toBe('turn1\n');
    expect(fs.existsSync(path.join(accB, 'sessions', relStale))).toBe(false);

    // Update on B and migrate back to A
    fs.writeFileSync(path.join(accB, 'sessions', relNew), 'turn1\nturn2\n');
    expect(await migrateSession({ sessionId: sid, cwd: '/tmp/ws', fromAccountId: 'pi-b', toAccountId: 'pi-a' })).toEqual({ ok: true, sessionId: sid });
    expect(fs.readFileSync(path.join(accA, 'sessions', relNew), 'utf8')).toBe('turn1\nturn2\n');
  });

  it('returns ok:false when session file is missing or ids are invalid', async () => {
    expect((await migrateSession({ sessionId: '94ee9fff-a157-4b0f-80b1-48f50a1dc619', cwd: '/tmp', fromAccountId: 'a', toAccountId: 'b' })).ok).toBe(false);
    expect((await migrateSession({ sessionId: '../bad', cwd: '/tmp', fromAccountId: 'a', toAccountId: 'b' })).ok).toBe(false);
    expect((await migrateSession({ sessionId: '94ee9fff-a157-4b0f-80b1-48f50a1dc619', cwd: '/tmp', fromAccountId: 'a', toAccountId: '../bad' })).ok).toBe(false);
  });

  it('returns ok:true as no-op when fromAccountId equals toAccountId', async () => {
    const sid = 'a4ee9fff-a157-4b0f-80b1-48f50a1dc620';
    expect(await migrateSession({ sessionId: sid, cwd: '/tmp', fromAccountId: 'pi-a', toAccountId: 'pi-a' })).toEqual({ ok: true, sessionId: sid });
  });
});

import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { HubStore } from './store.js';
import { OwnerLedger, type OwnerAttestation, type OwnerCredential } from './ownerLedger.js';

let directory: string;
let file: string;
let store: HubStore;
let ledger: OwnerLedger;
let peer: OwnerLedger;
let credential: OwnerCredential;
let actual: OwnerAttestation | undefined;
const attest = () => actual;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cosyee-hub-owner-ledger-'));
  file = join(directory, 'hub.sqlite');
  store = new HubStore(file);
  const task = store.create({ id: 'new', fingerprint: 'new', actor: { role: 'user' }, at: 1 }, 'w', '修复');
  credential = { taskId: task.id, role: 'analyst', revision: task.revision, sessionId: task.owners.analyst,
    workspaceId: 'w', accountId: 'fixed', placement: 'local', engine: 'claude', generationId: 'g1', treeId: 'tree1' };
  actual = { ...credential, state: 'unused' };
  ledger = new OwnerLedger(file, attest);
  peer = new OwnerLedger(file, attest);
});

afterEach(() => {
  peer.close();
  ledger.close();
  store.close();
  unlinkSync(file);
  rmdirSync(directory);
});

function advance() {
  const task = store.get(credential.taskId)!;
  store.commit({ id: 'advance', fingerprint: 'advance', actor: { role: 'user' }, at: 2 }, task.revision,
    { type: 'fixture' }, { task: { ...task, revision: task.revision + 1 }, notices: [] });
}

it('两个连接都观察到未用，只有一个占号；原令牌和实际归属均匹配才确认', () => {
  expect(ledger.inspect(credential)).toBe('unused');
  expect(peer.inspect(credential)).toBe('unused');
  const token = ledger.reserve(credential)!;
  expect(peer.reserve(credential)).toBeUndefined();
  actual = { ...credential, state: 'created', reservationId: token.reservationId };
  expect(peer.inspect(credential)).toBe('reserved');
  expect(peer.confirm(token)).toBe(false);
  expect(ledger.confirm({ ...token })).toBe(false);
  expect(ledger.confirm(token)).toBe(true);
  expect(ledger.confirm(token)).toBe(false);
  ledger.close();
  ledger = new OwnerLedger(file, attest);
  expect(ledger.inspect(credential)).toBe('created');
  actual = undefined;
  expect(ledger.inspect(credential)).toBe('denied');
  advance();
  const next = { ...credential, revision: 2 };
  actual = { ...next, state: 'created', reservationId: token.reservationId };
  expect(ledger.inspect(credential)).toBe('denied');
  expect(ledger.inspect(next)).toBe('created');
  for (const change of [{ accountId: 'other' }, { treeId: 'tree2' }, { generationId: 'g2' }]) {
    const changed = { ...next, ...change };
    actual = { ...changed, state: 'created', reservationId: token.reservationId };
    expect(ledger.inspect(changed)).toBe('denied');
  }
  expect(peer.revoke(next)).toBe(true);
  actual = { ...next, state: 'created', reservationId: token.reservationId };
  expect(ledger.inspect(next)).toBe('revoked');
});

it('崩溃未确认不凭外部记录补认，不因未用或新代次再次占号', () => {
  const token = ledger.reserve(credential)!;
  ledger.close();
  ledger = new OwnerLedger(file, attest);
  actual = { ...credential, state: 'created', reservationId: token.reservationId };
  expect(ledger.confirm(token)).toBe(false);
  expect(ledger.inspect(credential)).toBe('reserved');
  for (const generationId of ['g1', 'g2']) {
    const other = { ...credential, generationId };
    actual = { ...other, state: 'unused' };
    expect(ledger.reserve(other)).toBeUndefined();
  }
});

it('G2 撤销 G1 预留后，即使 G1 迟到证明与原令牌匹配也不能确认', () => {
  const token = ledger.reserve(credential)!;
  const next = { ...credential, generationId: 'g2' };
  actual = { ...next, state: 'unused' };
  expect(peer.revoke(next)).toBe(true);
  actual = { ...credential, state: 'created', reservationId: token.reservationId };
  expect(ledger.confirm(token)).toBe(false);
  expect(ledger.inspect(credential)).toBe('revoked');
  actual = { ...next, state: 'unused' };
  expect(peer.inspect(next)).toBe('revoked');
  expect(peer.reserve(next)).toBeUndefined();
});

it('已确认后换账号、换树仍能撤销，重开不恢复原会话', () => {
  const token = ledger.reserve(credential)!;
  actual = { ...credential, state: 'created', reservationId: token.reservationId };
  expect(ledger.confirm(token)).toBe(true);
  actual = undefined;
  expect(peer.revoke({ ...credential, accountId: 'other', treeId: 'tree2' })).toBe(true);
  ledger.close();
  ledger = new OwnerLedger(file, attest);
  actual = { ...credential, state: 'created', reservationId: token.reservationId };
  expect(ledger.inspect(credential)).toBe('revoked');
});

it.each(['unknown', 'wrong-id', 'changed', 'advanced', 'revoked'])('拒绝迟到或不匹配的确认：%s', reason => {
  const token = ledger.reserve(credential)!;
  const correct = { ...credential, state: 'created' as const, reservationId: token.reservationId };
  actual = correct;
  if (reason === 'unknown') actual = undefined;
  if (reason === 'wrong-id') actual = { ...correct, reservationId: 'other' };
  if (reason === 'changed') actual = { ...correct, generationId: 'g2' };
  if (reason === 'advanced') advance();
  if (reason === 'revoked') expect(peer.revoke(credential)).toBe(true);
  expect(ledger.confirm(token)).toBe(false);
  actual = correct;
  expect(ledger.confirm(token)).toBe(false);
  expect(peer.inspect(credential)).not.toBe('created');
});

it('无授权、错任务或非持久凭据不能占号；创建前也能撤销', () => {
  actual = undefined;
  expect(ledger.reserve(credential)).toBeUndefined();
  for (const change of [{ taskId: 2 }, { role: 'architect' as const }, { workspaceId: 'other' }, { revision: 2 }]) {
    const other = { ...credential, ...change };
    actual = { ...other, state: 'unused' };
    expect(ledger.reserve(other)).toBeUndefined();
    expect(peer.revoke(other)).toBe(false);
  }
  actual = { ...credential, state: 'unused' };
  expect(ledger.inspect(credential)).toBe('unused');
  for (const change of [{ accountId: '' }, { generationId: Symbol() }, { treeId: ' ' }, { placement: 'vm' }, { engine: 'other' }]) {
    expect(() => ledger.reserve({ ...credential, ...change } as OwnerCredential)).toThrow();
  }
  expect(peer.revoke(credential)).toBe(true);
  actual = { ...credential, state: 'unused' };
  expect(ledger.reserve(credential)).toBeUndefined();
  expect(ledger.inspect(credential)).toBe('revoked');
});

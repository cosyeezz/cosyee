// 由 intake.test.ts 起子进程运行：在指定位置强制结束自己，用来验证重启后不漏不重。
import { UsageLedgerIndex } from '../engine/host/usageLedgerIndex.js';
import { createIntake } from './intake.ts';
import { openBooks, row } from './official.fixture.ts';

const [, , dir, point] = process.argv;
const die = () => process.kill(process.pid, 'SIGKILL');
const books = await openBooks(dir);

if (point === 'queued') {
  for (let i = 0; i < 20; i++) books.intake.sink.record(row({ id: `m${i}` }));
  books.intake.sink.snapshot({ backend: 'claude', account: 'default', accountKind: 'subscription', kind: 'session', group: null,
    at: 1, percent: 3, resetsAt: 2, windowMs: 1, source: 'probe' });
  die();
}
if (point === 'committed') {
  // 账本已确认提交，待投递表还没删。
  const intake = createIntake({ ledger: books.ledger, outbox: { ...books.outbox, done: die } });
  for (let i = 0; i < 20; i++) intake.sink.record(row({ id: `m${i}` }));
}
if (point === 'between') {
  const index = new UsageLedgerIndex(books.shared);
  books.shared.atomic(() => {
    index.save('claude', 'saved', '{}', undefined);
    books.outbox.add('request', row({ id: 'saved' }));
  });
  books.shared.atomic(() => {
    index.save('claude', 'half', '{}', undefined);
    die();
  });
}

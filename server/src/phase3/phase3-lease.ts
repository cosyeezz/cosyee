import { realpathSync,existsSync,lstatSync } from 'node:fs';
import { dirname,basename,join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

// Fixture-only. No timeout stealing. Every participating host holds this separate
// transaction throughout its lifetime, including the gap before the external ack.
export function acquireDeliveryLease(file:string) {
  const dir=dirname(file);
  if (basename(file)!=='fixture.sqlite'||!/^cosyee-storage-[a-zA-Z0-9]{6}$/.test(basename(dir))||
      dirname(dir)!==tmpdir()||realpathSync.native(file)!==file) throw Error('invalid fixture');
  const path=join(dir,'delivery.lock.sqlite');
  if (existsSync(path) && (!lstatSync(path).isFile() || realpathSync.native(path)!==path))
    throw Error('invalid fixture lock');
  const lock=new DatabaseSync(path);
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); }
  catch(error) {
    lock.close();
    if ((error as {errcode?:number}).errcode===5) throw Error('writer occupied');
    throw error;
  }
  return ()=>lock.close();
}

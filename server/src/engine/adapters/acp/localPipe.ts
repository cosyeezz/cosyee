// Local Windows x64 builds only. Mirror secure-pipe.cc using the host's pinned Koffi.
import { loadWindowsNative } from '../../runtime/windowsNative.js';

interface Ffi {
  address(b: Buffer): bigint;
  load(name: string | null): { func(sig: string): (...args: (string | number | Buffer | null)[]) => number };
}
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Secure pipe creation or DACL verification failed');
}
function init() {
  const ffi = loadWindowsNative() as Ffi;
  const k = ffi.load('kernel32.dll'), a = ffi.load('advapi32.dll');
  const close = k.func('int CloseHandle(intptr_t)');
  const create = k.func('intptr_t CreateNamedPipeW(str16,uint32,uint32,uint32,uint32,uint32,uint32,void *)');
  const get = a.func('int GetKernelObjectSecurity(intptr_t,uint32,void *,uint32,void *)');
  const event = k.func('intptr_t CreateEventW(void *,int,int,void *)');
  const connect = k.func('int ConnectNamedPipe(intptr_t,void *)');
  const error = k.func('uint32 GetLastError()');
  const result = k.func('int GetOverlappedResult(intptr_t,void *,void *,int)');
  const cancel = k.func('int CancelIoEx(intptr_t,void *)');
  const wait = k.func('uint32 WaitForSingleObject(intptr_t,uint32)');
  const fd = ffi.load(null).func('int uv_open_osfhandle(intptr_t)');
  // Build a self-relative descriptor: protected DACL with exactly one FILE_ALL_ACCESS ACE.
  const token = Buffer.alloc(8), info = Buffer.alloc(128), size = Buffer.alloc(4);
  check(a.func('int OpenProcessToken(intptr_t,uint32,void *)')(-1, 8, token));
  const handle = Number(token.readBigUInt64LE());
  try {
    check(a.func('int GetTokenInformation(intptr_t,int,void *,uint32,void *)')(handle, 1, info, info.length, size));
  } finally { close(handle); }
  const offset = Number(info.readBigUInt64LE() - ffi.address(info));
  check(offset >= 0 && offset + 8 <= info.length);
  const len = 8 + 4 * info.readUInt8(offset + 1);
  check(offset + len <= info.length);
  const sd = Buffer.alloc(36 + len);
  sd[0] = 1;
  sd.writeUInt16LE(0x9004, 2); // SELF_RELATIVE | DACL_PROTECTED | DACL_PRESENT
  sd.writeUInt32LE(20, 16);
  const acl = sd.subarray(20);
  acl[0] = 2;
  acl.writeUInt16LE(acl.length, 2);
  acl.writeUInt16LE(1, 4);
  acl.writeUInt16LE(8 + len, 10);
  acl.writeUInt32LE(0x1f01ff, 12);
  info.copy(acl, 16, offset, offset + len);
  function open(name: string, first: boolean, child: boolean) {
    const attrs = Buffer.alloc(24);
    attrs.writeUInt32LE(24);
    attrs.writeBigUInt64LE(ffi.address(sd), 8);
    attrs.writeUInt32LE(Number(child), 16);
    const flags = 3 | (first ? 0x80000 : 0) | (child ? 0 : 0x40000000);
    const h = create(name, flags, 8, child ? 1 : 255, 65536, 65536, 0, attrs);
    check(h > 0);
    try {
      const actual = Buffer.alloc(512);
      check(get(h, 4, actual, actual.length, size));
      const start = actual.readUInt32LE(16);
      check((actual.readUInt16LE(2) & 0x1004) === 0x1004 && start >= 20 &&
        actual.subarray(start, start + acl.length).equals(acl));
      return h;
    } catch (e) { close(h); throw e; }
  }
  return { open, event, close, connect, error, result, cancel, wait, fd };
}
let api: ReturnType<typeof init> | undefined;
type Accept = (fd: number) => void;
export function localPipe(name: string, first: true, accept: null): number;
export function localPipe(name: string, first: boolean, accept: Accept): () => void;
export function localPipe(name: string, first: boolean, accept: Accept | null) {
  if (!/^\\\\\.\\pipe\\cosyee-[0-9a-f-]{36}$/.test(name)) throw Error('Invalid ACP pipe');
  const win = api ??= init();
  const h = win.open(name, first, !accept);
  if (!accept) return h;
  const op = Buffer.alloc(32), bytes = Buffer.alloc(4);
  const ev = win.event(null, 1, 0, null);
  if (!ev) { win.close(h); check(false); }
  op.writeBigUInt64LE(BigInt(ev), 24);
  const code = win.connect(h, op) ? 0 : win.error();
  if (code !== 0 && code !== 535 && code !== 997) {
    win.close(ev); win.close(h); check(false);
  }
  // One outstanding accept per listener. Poll the event without occupying a libuv worker.
  let done = false;
  const timer = setInterval(() => {
    if (code === 997 && win.wait(ev, 0) === 258) return;
    clearInterval(timer);
    done = true;
    const fd = code !== 997 || win.result(h, op, bytes, 1) ? win.fd(h) : -1;
    win.close(ev);
    if (fd < 0) win.close(h);
    accept(fd);
  }, 15);
  return () => {
    if (done) return;
    done = true;
    clearInterval(timer);
    if (code === 997) {
      win.cancel(h, op);
      win.result(h, op, bytes, 1); // keep OVERLAPPED alive through cancellation
    }
    win.close(ev);
    win.close(h);
  };
}

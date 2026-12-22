import { randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import { fault } from '../contract.js';
import type { WindowsCommand } from './windowsCommand.js';

// 只绑定本机 64 位 Win32 ABI；koffi 由宿主显式传入，不随驱动打包。
interface Native {
  load(name: string): { func(signature: string): (...args: (number | Buffer | string | null)[]) => number };
  address(buffer: Buffer): bigint;
}

interface Wait {
  (handle: number, ms: number): number;
  async?(handle: number, ms: number, callback: (error: unknown, result: number) => void): void;
}

let shortWaits = 0;

const KILL_ON_JOB_CLOSE = 0x2000;
const ACTIVE_PROCESS = 0x8;
const EXTENDED_LIMIT_INFORMATION = 9;
const JOB_LIST = 0x2000d;
const HANDLE_LIST = 0x20002;
const CREATE_NO_WINDOW = 0x08000000;
const DETACHED_PROCESS = 0x8;
const EXTENDED_STARTUPINFO_PRESENT = 0x80000;
const CREATE_UNICODE_ENVIRONMENT = 0x400;
const WAIT_TIMEOUT = 258;
const ERROR_MORE_DATA = 234;
const ERROR_INVALID_PARAMETER = 87;

export function windowsApi(native: unknown) {
  const ffi = native as Native;
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch) ||
      typeof ffi?.load !== 'function' || typeof ffi.address !== 'function') {
    throw fault('ENGINE_UNAVAILABLE', '缺少 Windows 64 位进程托管支持');
  }
  const lib = ffi.load('kernel32.dll');
  const wait: Wait = lib.func('uint32 WaitForSingleObject(intptr_t, uint32)');
  const api = {
    address: (buffer: Buffer) => ffi.address(buffer),
    error: lib.func('uint32 GetLastError()'),
    systemDirectory: lib.func('uint32 GetSystemDirectoryW(void *, uint32)'),
    close: lib.func('int CloseHandle(intptr_t)'),
    createJob: lib.func('intptr_t CreateJobObjectW(void *, void *)'),
    setJob: lib.func('int SetInformationJobObject(intptr_t, int, void *, int)'),
    queryJob: lib.func('int QueryInformationJobObject(intptr_t, int, void *, int, void *)'),
    terminate: lib.func('int TerminateJobObject(intptr_t, int)'),
    init: lib.func('int InitializeProcThreadAttributeList(void *, int, int, void *)'),
    update: lib.func('int UpdateProcThreadAttribute(void *, int, size_t, void *, size_t, void *, void *)'),
    dispose: lib.func('void DeleteProcThreadAttributeList(void *)'),
    create: lib.func('int CreateProcessW(str16, void *, void *, void *, int, uint32, void *, str16, void *, void *)'),
    pipe: lib.func('intptr_t CreateNamedPipeW(str16, uint32, int, int, int, int, int, void *)'),
    client: lib.func('int GetNamedPipeClientProcessId(intptr_t, void *)'),
    flags: lib.func('int GetHandleInformation(intptr_t, void *)'),
    member: lib.func('int IsProcessInJob(intptr_t, intptr_t, void *)'),
    wait,
    exitCode: lib.func('int GetExitCodeProcess(intptr_t, void *)'),
    open: lib.func('intptr_t OpenProcess(int, int, int)'),
  };
  const dir = Buffer.alloc(65536);
  const length = api.systemDirectory(dir, dir.length / 2);
  if (!length || length >= dir.length / 2) throw fault('ENGINE_UNAVAILABLE', '无法定位 Windows 系统目录');
  return { ...api, systemDir: dir.toString('utf16le', 0, length * 2) };
}

type Api = ReturnType<typeof windowsApi>;

// 运行阶段只持有等待和结束专用 Job 所需的调用面。
interface JobApi {
  setJob(job: number, kind: number, info: Buffer, size: number): number;
  queryJob(job: number, kind: number, info: Buffer, size: number, returned: null): number;
  error(): number;
  open(access: number, inherit: number, pid: number): number;
  member(handle: number, job: number, result: Buffer): number;
  wait: Wait;
  terminate(job: number, code: number): number;
  close(handle: number): number;
  exitCode(handle: number, code: Buffer): number;
}

function check(ok: unknown, operation: string): asserts ok {
  if (!ok) throw new Error('Win32 ' + operation);
}

function pipe(api: Api, ends: number[], streams: Socket[]) {
  const name = '\\\\.\\pipe\\cosyee-' + randomUUID();
  const security = Buffer.alloc(24);
  security.writeUInt32LE(security.length);
  security.writeInt32LE(1, 16); // SECURITY_ATTRIBUTES.bInheritHandle
  // 双工、首实例、拒绝远程、最多一个连接。子进程拿同步端，宿主端走 libuv 的重叠 I/O。
  const handle = api.pipe(name, 0x80003, 8, 1, 65536, 65536, 0, security);
  check(handle !== -1, 'CreateNamedPipeW');
  ends.push(handle);
  const socket = new Socket();
  streams.push(socket);
  // 失败清理时 connect 的异步错误也要有人接收。成功后驱动可另行监听。
  socket.on('error', () => {});
  socket.connect(name);
  const client = Buffer.alloc(4);
  check(api.client(handle, client) && client.readUInt32LE() === process.pid, 'GetNamedPipeClientProcessId');
}

function limits(api: JobApi, job: number, closing: boolean) {
  const info = Buffer.alloc(144); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION
  // 停止时禁止再加入进程，封住取成员快照到 TerminateJobObject 之间的派生窗口。
  info.writeUInt32LE(KILL_ON_JOB_CLOSE | (closing ? ACTIVE_PROCESS : 0), 16);
  check(api.setJob(job, EXTENDED_LIMIT_INFORMATION, info, info.length), 'SetInformationJobObject');
}

export function createJob(api: Api, command: WindowsCommand) {
  const job = api.createJob(null, null);
  check(job, 'CreateJobObjectW');
  const ends: number[] = [];
  const streams: Socket[] = [];
  const jobs = Buffer.alloc(8);
  const stdio = Buffer.alloc(24);
  const info = Buffer.alloc(24); // PROCESS_INFORMATION
  let attributes: Buffer | undefined;
  let processHandle = 0;
  let committed = false;
  try {
    limits(api, job, false);
    const flags = Buffer.alloc(4);
    check(api.flags(job, flags) && !(flags.readUInt32LE() & 1), 'GetHandleInformation');
    for (let i = 0; i < 3; i++) pipe(api, ends, streams);
    const size = Buffer.alloc(8);
    api.init(null, 2, 0, size);
    const table = Buffer.alloc(Number(size.readBigUInt64LE()));
    check(api.init(table, 2, 0, size), 'InitializeProcThreadAttributeList');
    attributes = table;
    jobs.writeBigUInt64LE(BigInt(job));
    ends.forEach((handle, i) => stdio.writeBigUInt64LE(BigInt(handle), 8 * i));
    check(api.update(table, 0, JOB_LIST, jobs, jobs.length, null, null), 'JOB_LIST');
    check(api.update(table, 0, HANDLE_LIST, stdio, stdio.length, null, null), 'HANDLE_LIST');

    const startup = Buffer.alloc(112); // STARTUPINFOEXW
    startup.writeUInt32LE(startup.length);
    startup.writeUInt32LE(0x101, 60); // STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW，SW_HIDE
    stdio.copy(startup, 80);
    startup.writeBigUInt64LE(api.address(table), 104);
    const line = Buffer.from(command.line + '\0', 'utf16le');
    // 脚本保留隐藏控制台供 cmd 转发。直启 CLI 只用管道，避免额外的控制台进程拖慢整树退出。
    // DETACHED_PROCESS 仅脱离控制台，不允许脱离 Job。
    const consoleMode = /\\cmd\.exe$/i.test(command.file) ? CREATE_NO_WINDOW : DETACHED_PROCESS;
    const creation = consoleMode | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT;
    check(api.create(command.file, line, null, null, 1, creation, command.environment, command.cwd, startup, info), 'CreateProcessW');
    processHandle = Number(info.readBigUInt64LE());
    api.close(Number(info.readBigUInt64LE(8)));
    const pid = info.readUInt32LE(16);
    const member = Buffer.alloc(4);
    check(pid && api.member(processHandle, job, member) && member.readInt32LE(), 'IsProcessInJob');
    const owner = new WindowsJob(api, job, processHandle, pid, streams);
    committed = true;
    return owner;
  } finally {
    if (attributes) api.dispose(attributes);
    // 属性值的内存必须一直有效到 DeleteProcThreadAttributeList 返回。
    jobs.fill(0);
    stdio.fill(0);
    for (const end of ends) api.close(end);
    if (!committed) {
      api.close(job);
      if (processHandle) api.close(processHandle);
      for (const stream of streams) stream.destroy();
    }
  }
}

export class WindowsJob {
  private readonly members: number[] = [];
  private closed = false;
  private terminated = false;
  private waiting = false;
  private attempted = false;

  constructor(private readonly api: JobApi, private readonly job: number, private readonly root: number,
    readonly pid: number, readonly streams: Socket[]) {}

  private done(handle: number) {
    const state = this.api.wait(handle, 0);
    check(state === 0 || state === WAIT_TIMEOUT, 'WaitForSingleObject');
    return state === 0;
  }

  // EOF 常比进程信号早几毫秒。每棵树只在 EOF 时短等一次；忙时仍走普通轮询。
  notifyExit(wake: () => void) {
    if (this.attempted || this.closed || !this.api.wait.async || shortWaits >= 16) return;
    this.attempted = true;
    this.waiting = true;
    shortWaits++;
    const complete = (error: unknown, state: number) => {
      shortWaits--;
      this.waiting = false;
      if (this.closed) this.api.close(this.root);
      else if (!error && state === 0) wake();
    };
    try { this.api.wait.async(this.root, 12, complete); }
    catch (error) { complete(error, WAIT_TIMEOUT); }
  }

  private active() {
    const accounting = Buffer.alloc(48);
    check(this.api.queryJob(this.job, 1, accounting, accounting.length, null), 'JobObjectBasicAccountingInformation');
    return accounting.readUInt32LE(40);
  }

  // 只从自己的 Job 取成员；PID 仅用于拿等待句柄，绝不按 PID 结束进程。
  private observe() {
    const api = this.api;
    let capacity = Math.max(8, this.active());
    // 停止新增成员后集合只会缩小。若系统连续返回截断结果，关闭 Job 并报错，禁止无限重分配。
    for (let attempt = 0; attempt < 4; attempt++) {
      const list = Buffer.alloc(8 + capacity * 8);
      const ok = api.queryJob(this.job, 3, list, list.length, null);
      if (!ok) check(api.error() === ERROR_MORE_DATA, 'JobObjectBasicProcessIdList');
      const count = list.readUInt32LE(4);
      if (!ok || count < list.readUInt32LE()) {
        capacity = Math.max(capacity * 2, list.readUInt32LE());
        continue;
      }
      for (let i = 0; i < count; i++) {
        const pid = Number(list.readBigUInt64LE(8 + i * 8));
        if (pid === this.pid) continue;
        const handle = api.open(0x101000, 0, pid); // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
        if (!handle && api.error() === ERROR_INVALID_PARAMETER) continue; // 已退出
        check(handle, 'OpenProcess');
        const member = Buffer.alloc(4);
        const queried = api.member(handle, this.job, member);
        if (queried && member.readInt32LE()) this.members.push(handle);
        else {
          api.close(handle);
          check(queried, 'IsProcessInJob');
        }
      }
      return;
    }
    throw new Error('JobObjectBasicProcessIdList');
  }

  terminate() {
    if (this.terminated) return;
    limits(this.api, this.job, true);
    this.observe();
    check(this.api.terminate(this.job, 1), 'TerminateJobObject');
    this.terminated = true;
  }

  // Job 记账归零可能早于成员句柄变为有信号，stop 必须同时等两者。
  poll(): number | undefined {
    if (!this.done(this.root)) return;
    if (!this.terminated && this.active()) this.terminate();
    if (this.terminated && (this.active() || !this.members.every(h => this.done(h)))) return;
    const code = Buffer.alloc(4);
    check(this.api.exitCode(this.root, code), 'GetExitCodeProcess');
    return code.readUInt32LE();
  }

  get terminating() { return this.terminated; }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.api.close(this.job);
    // Windows 禁止关闭仍在等待中的句柄，留给异步回调释放。
    if (!this.waiting) this.api.close(this.root);
    for (const handle of this.members) this.api.close(handle);
  }
}

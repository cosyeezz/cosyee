import { isIP } from 'node:net';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Snapshot } from './snapshot.js';

const script = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -ReferencedAssemblies System.Web.dll,System.dll -TypeDefinition @"
using System;
using System.Net;
using System.Text;
using System.Runtime.InteropServices;
using System.Web;
public static class TcpScan {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct Entry {
    public uint size, usage, pid;
    public IntPtr heap;
    public uint module, threads, parent;
    public int priority;
    public uint flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string exe;
  }
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags,uint pid);
  [DllImport("kernel32.dll", ExactSpelling=true)] static extern bool Process32FirstW(IntPtr h, ref Entry e);
  [DllImport("kernel32.dll", ExactSpelling=true)] static extern bool Process32NextW(IntPtr h, ref Entry e);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h,out long start,out long end,out long kernel,out long user);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("iphlpapi.dll")] static extern int GetExtendedTcpTable([Out] byte[] buf,ref int size,bool order,int family,int kind,int reserved);

  static long Start(uint pid) {
    IntPtr h=OpenProcess(0x1000,false,pid);
    if(h==IntPtr.Zero) return 0;
    try {
      long s,e,k,u;
      return GetProcessTimes(h,out s,out e,out k,out u) ? (s-116444736000000000L)/10000 : 0;
    } finally { CloseHandle(h); }
  }
  static string Address(byte[] b,int offset,bool v6) {
    byte[] a=new byte[v6?16:4];
    Array.Copy(b,offset,a,0,a.Length);
    return new IPAddress(a).ToString();
  }
  static int Port(byte[] b,int i) { return b[i]*256+b[i+1]; }
  static void Table(bool v6,StringBuilder conns,StringBuilder listens) {
    int size=65536;
    byte[] b;
    while(true) {
      b=new byte[size];
      int rc=GetExtendedTcpTable(b,ref size,false,v6?23:2,5,0);
      if(rc==0) break;
      if(rc!=122) throw new Exception("TCP table: "+rc);
      size+=4096;
    }
    // MIB_TCPROW_OWNER_PID / MIB_TCP6ROW_OWNER_PID
    int count=BitConverter.ToInt32(b,0);
    for(int i=4;count-->0;i+=v6?56:24) {
      int pid=BitConverter.ToInt32(b,i+(v6?52:20));
      int state=BitConverter.ToInt32(b,i+(v6?48:0));
      int localPort=Port(b,i+(v6?20:8));
      if(state==2) {
        if(listens.Length>0) listens.Append(',');
        listens.Append("{\"pid\":").Append(pid).Append(",\"localPort\":").Append(localPort).Append('}');
      }
      if(state==3 || state==5) {
        if(conns.Length>0) conns.Append(',');
        conns.Append("{\"pid\":").Append(pid).Append(",\"localPort\":").Append(localPort)
          .Append(",\"localAddress\":\"").Append(Address(b,i+(v6?0:4),v6))
          .Append("\",\"remoteAddress\":\"").Append(Address(b,i+(v6?24:12),v6))
          .Append("\",\"remotePort\":").Append(Port(b,i+(v6?44:16)))
          .Append(",\"state\":\"").Append(state==3?"SYN_SENT":"ESTABLISHED").Append("\"}");
      }
    }
  }
  public static string Read() {
    // 避免 JavaScriptSerializer 对每行做反射。只有进程名来自外部字符串。
    var procs=new StringBuilder(65536);
    var conns=new StringBuilder();
    var listens=new StringBuilder();
    IntPtr h=CreateToolhelp32Snapshot(2,0);
    if(h==new IntPtr(-1)) throw new Exception("process snapshot");
    try {
      Entry e=new Entry();
      e.size=(uint)Marshal.SizeOf(e);
      if(!Process32FirstW(h,ref e)) throw new Exception("process list");
      do {
        if(procs.Length>0) procs.Append(',');
        procs.Append("{\"pid\":").Append(e.pid).Append(",\"ppid\":").Append(e.parent)
          .Append(",\"name\":").Append(HttpUtility.JavaScriptStringEncode(e.exe,true))
          .Append(",\"startTime\":").Append(Start(e.pid)).Append('}');
      } while(Process32NextW(h,ref e));
    } finally { CloseHandle(h); }
    Table(false,conns,listens);
    Table(true,conns,listens);
    return "{\"procs\":["+procs+"],\"conns\":["+conns+"],\"listens\":["+listens+"]}";
  }
}
"@
while ($null -ne ($cmd = [Console]::ReadLine())) {
  if ($cmd -eq 'dns') {
    try {
      $rows = @(Get-DnsClientCache | Where-Object { ($_.Type -in 1,28) -and $_.Data } |
        ForEach-Object { @{name=$_.Entry; data=$_.Data} })
      [Console]::WriteLine((ConvertTo-Json -InputObject $rows -Compress))
    } catch { [Console]::WriteLine('error') }
  } else { [Console]::WriteLine([TcpScan]::Read()) }
}
`;

export function parseWindows(line: string): Snapshot {
  const data = JSON.parse(line);
  if (![data.procs, data.conns, data.listens].every(Array.isArray)) throw new Error('快照格式错误');
  return data;
}

export function parseDnsCache(line: string): Array<{ name: string; ip: string }> {
  if (!line.trim()) return [];
  const rows = JSON.parse(line);
  return (Array.isArray(rows) ? rows : [rows])
    .filter(r => typeof r?.name === 'string' && r.name.trim() && typeof r.data === 'string' && isIP(r.data))
    .map(r => ({ name: r.name.trim().replace(/\.$/, '').toLowerCase(), ip: r.data }));
}

export async function dnsCache(worker?: WindowsSampler) {
  if (process.platform !== 'win32') return [];
  const source = worker ?? new WindowsSampler();
  try { return parseDnsCache(await source.request('dns')); }
  finally { if (!worker) source.killSync(); }
}

export class WindowsSampler {
  private child?: ChildProcessWithoutNullStreams;
  private pending?: (error?: Error, line?: string) => void;
  private retryAt = 0;
  private delay = 1000;

  private start() {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
    this.child = child;
    let diagnostic = '';
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-800); });
    const fail = (error: Error) => {
      if (this.child !== child) return;
      this.retryAt = Date.now() + this.delay;
      this.delay = Math.min(30000, this.delay * 2);
      this.killSync(error);
    };
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.on('close', () => fail(new Error(diagnostic || '快照进程退出')));
    createInterface({ input: child.stdout }).on('line', line => {
      if (this.child === child) this.pending?.(undefined, line);
    });
    return child;
  }

  async snapshot(): Promise<Snapshot> {
    return parseWindows(await this.request('scan'));
  }

  async request(command: 'dns' | 'scan'): Promise<string> {
    if (this.pending) throw new Error('快照进行中');
    if (Date.now() < this.retryAt) throw new Error('等待重启快照进程');
    const child = this.child ?? this.start();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.killSync(new Error('快照超时')), 12000);
      this.pending = (error, line) => {
        clearTimeout(timer);
        this.pending = undefined;
        if (error) return reject(error);
        this.delay = 1000;
        resolve(line!);
      };
      child.stdin.write(command + '\n');
    });
  }

  killSync(error = new Error('快照已停止')) {
    const child = this.child;
    this.child = undefined;
    child?.kill();
    this.pending?.(error);
  }
}

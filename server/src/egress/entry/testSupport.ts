import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { readExact } from './io.js';

export interface TcpServerHandle {
  port: number;
  connections(): number;
  closed(): number;
  bytesIn(): number;
  bytesOut(): number;
  sockets(): Socket[];
  close(): Promise<void>;
}

export async function startTcpServer(onSocket: (socket: Socket) => void): Promise<TcpServerHandle> {
  const sockets = new Set<Socket>();
  let connections = 0;
  let closedCount = 0;
  let bytesIn = 0;
  let bytesOut = 0;
  const server: Server = createServer({ allowHalfOpen: true }, socket => {
    connections++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => {
      bytesIn += socket.bytesRead;
      bytesOut += socket.bytesWritten;
      sockets.delete(socket);
      closedCount++;
    });
    try { onSocket(socket); } catch { socket.destroy(); }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    closed: () => closedCount,
    bytesIn: () => bytesIn,
    bytesOut: () => bytesOut,
    sockets: () => [...sockets],
    close: async () => {
      for (const socket of [...sockets]) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

export interface MihomoRequest {
  kind: 'http' | 'socks';
  line: string;
  target?: string;
  raw?: string;
}

export interface FakeMihomo extends TcpServerHandle {
  requests: MihomoRequest[];
  /** 发往客户端方向的字节计数（与 TcpServerHandle.bytesOut 分开统计更精确）。 */
  writtenBytes: number;
}

function readUntilHead(socket: Socket, first: Buffer): Promise<{ head: Buffer; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buf = first;
    let settled = false;
    const cleanup = () => {
      socket.off('readable', onReadable);
      socket.off('error', onError);
      socket.off('close', onClosed);
      socket.off('end', onClosed);
    };
    const finish = (err?: Error, value?: { head: Buffer; rest: Buffer }) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value!);
    };
    const check = () => {
      const index = buf.indexOf('\r\n\r\n');
      if (index >= 0) {
        finish(undefined, { head: buf.subarray(0, index + 4), rest: buf.subarray(index + 4) });
        return true;
      }
      if (buf.length > 64 * 1024) finish(new Error('请求头过长'));
      return buf.length > 64 * 1024;
    };
    const drain = () => {
      while (!settled) {
        const chunk = socket.read() as Buffer | string | null;
        if (chunk === null) return;
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        buf = buf.length ? Buffer.concat([buf, data]) : data;
        if (check()) return;
      }
    };
    const onReadable = () => drain();
    const onError = (err: Error) => finish(err);
    const onClosed = () => finish(new Error('连接已关闭'));
    socket.on('readable', onReadable);
    socket.on('error', onError);
    socket.once('close', onClosed);
    socket.once('end', onClosed);
    if (check()) return;
    drain();
  });
}

/** 最小的 mihomo mixed 入站替身：HTTP CONNECT 后回显，普通 HTTP 回固定响应，SOCKS5 无认证后回显。 */
export async function fakeMihomo(): Promise<FakeMihomo> {
  const requests: MihomoRequest[] = [];
  let writtenBytes = 0;
  const handle = await startTcpServer(socket => {
    const write = (data: Buffer) => {
      writtenBytes += data.length;
      return socket.write(data);
    };
    void (async () => {
      try {
        const first = await readExact(socket, 1);
        if (first[0] === 0x05) {
          const count = (await readExact(socket, 1))[0]!;
          const methods = count ? await readExact(socket, count) : Buffer.alloc(0);
          if (!methods.includes(0x00)) {
            socket.end(Buffer.from([0x05, 0xff]));
            return;
          }
          write(Buffer.from([0x05, 0x00]));
          const head = await readExact(socket, 4);
          const atyp = head[3]!;
          let host = '';
          if (atyp === 0x01) {
            const raw = await readExact(socket, 4);
            host = [...raw].join('.');
          } else if (atyp === 0x04) {
            const raw = await readExact(socket, 16);
            const parts: string[] = [];
            for (let i = 0; i < 16; i += 2) parts.push(raw.readUInt16BE(i).toString(16));
            host = parts.join(':');
          } else if (atyp === 0x03) {
            const len = (await readExact(socket, 1))[0]!;
            host = len ? (await readExact(socket, len)).toString('utf8') : '';
          } else {
            socket.end(Buffer.from([0x05, 0x08, 0, 1, 0, 0, 0, 0, 0, 0]));
            return;
          }
          const portBuf = await readExact(socket, 2);
          const port = portBuf.readUInt16BE(0);
          requests.push({ kind: 'socks', line: `CONNECT ${host}:${port}`, target: `${host}:${port}` });
          if (head[1] !== 0x01) {
            socket.end(Buffer.from([0x05, 0x07, 0, 1, 0, 0, 0, 0, 0, 0]));
            return;
          }
          write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]));
          socket.pipe(socket);
          return;
        }
        const { head, rest } = await readUntilHead(socket, first);
        const lines = head.toString('latin1').split('\r\n');
        const line = lines[0] ?? '';
        const method = line.split(' ')[0] ?? '';
        requests.push({ kind: 'http', line, target: line.split(' ')[1], raw: head.toString('latin1') });
        if (method === 'CONNECT') {
          write(Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n'));
          if (rest.length) write(rest);
          socket.pipe(socket);
        } else {
          const body = 'hello\n';
          const response = `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\nX-Fake-Gateway: math\r\n\r\n${body}`;
          write(Buffer.from(response));
          socket.end();
        }
      } catch {
        socket.destroy();
      }
    })();
  });
  return {
    ...handle,
    requests,
    get writtenBytes() { return writtenBytes; },
  };
}

export class BufferedSocket {
  private buf = Buffer.alloc(0);
  private error: Error | undefined;
  private closed = false;
  constructor(readonly socket: Socket) {
    socket.on('data', chunk => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : data;
    });
    socket.on('error', err => { this.error = err; });
    socket.on('close', () => { this.closed = true; });
  }

  async waitForData(min: number, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.buf.length < min) {
      if (this.error) throw this.error;
      if (this.closed) throw new Error('连接已关闭');
      if (Date.now() > deadline) throw new Error('等待数据超时');
      await new Promise(resolve => setTimeout(resolve, 2));
    }
  }

  async read(n: number): Promise<Buffer> {
    await this.waitForData(n);
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  async readUntil(delimiter: string, timeoutMs = 5000): Promise<Buffer> {
    const marker = Buffer.from(delimiter, 'latin1');
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const index = this.buf.indexOf(marker);
      if (index >= 0) {
        const end = index + marker.length;
        const out = this.buf.subarray(0, end);
        this.buf = this.buf.subarray(end);
        return out;
      }
      if (this.error) throw this.error;
      if (this.closed) throw new Error('连接已关闭');
      if (Date.now() > deadline) throw new Error('等待分隔符超时');
      await new Promise(resolve => setTimeout(resolve, 2));
    }
  }

  async waitClosed(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.closed) {
      if (this.error) throw this.error;
      if (Date.now() > deadline) throw new Error('等待关闭超时');
      await new Promise(resolve => setTimeout(resolve, 2));
    }
  }

  write(data: Buffer | string) {
    this.socket.write(data);
  }

  destroy() {
    this.socket.destroy();
  }
}

export async function connectBuffered(port: number): Promise<BufferedSocket> {
  const socket = connect({ host: '127.0.0.1', port, allowHalfOpen: true });
  socket.on('error', () => {});
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  return new BufferedSocket(socket);
}

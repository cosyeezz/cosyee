import { closeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, Socket, type Server } from 'node:net';

interface WindowsPipe {
  (name: string, first: boolean, accept: (fd: number) => void): () => void;
  (name: string, first: true, child: null): number;
}

function binding(): WindowsPipe {
  // No default-DACL fallback, PATH search, or user-configurable binary location.
  return createRequire(import.meta.url)('./secure-pipe.node');
}

export function createChildPipe(name: string): number {
  return binding()(name, true, null);
}

/** The process OS determines which API can create a listener, even for a remote driver. */
export class PrivateListener {
  private unix?: Server;
  private cancel?: () => void;
  private failed?: Error;
  private readonly sockets = new Set<Socket>();

  constructor(private readonly accept: (client: Socket) => void) {}

  get listening() { return !!this.cancel || !!this.unix?.listening; }

  async listen(name: string): Promise<void> {
    if (this.failed) throw this.failed;
    if (this.listening) throw new Error('ACP listener already bound');
    if (process.platform === 'win32') {
      this.arm(binding(), name, true);
      return;
    }
    if (name.startsWith('\\\\.\\pipe\\')) throw new Error('Unexpected Windows pipe name on Unix');
    const unix = this.unix = createServer(this.accept);
    await new Promise<void>((resolve, reject) => {
      unix.once('error', reject);
      unix.listen(name, resolve);
    });
  }

  private arm(open: WindowsPipe, name: string, first: boolean) {
    this.cancel = open(name, first, fd => {
      this.cancel = undefined;
      let socket: Socket | undefined;
      try {
        // Keep an instance alive until its successor has also passed DACL verification.
        this.arm(open, name, false);
        if (fd < 0) return; // Client disconnected during accept.
        const client = socket = new Socket({ fd, readable: true, writable: true });
        this.sockets.add(client);
        client.once('close', () => this.sockets.delete(client));
        this.accept(client);
      } catch (error) {
        if (!socket && fd >= 0) closeSync(fd);
        this.failed = error instanceof Error ? error : new Error('ACP pipe failed');
        this.close();
      }
    });
  }

  close(done?: (error?: Error) => void) {
    if (this.unix) {
      this.unix.close(done);
      return;
    }
    this.cancel?.();
    this.cancel = undefined;
    for (const socket of this.sockets) socket.destroy();
    done?.(this.failed);
  }
}

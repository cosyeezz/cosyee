"""Linux guest only: python3 -I macGuest.py PORT (vfkit host-to-guest vsock)."""
import json
import os
import select
import signal
import socket
import struct
import subprocess
import sys
import threading

CHUNK = 65536
HEADER = struct.Struct('!cI')


def packet(kind, data):
    return HEADER.pack(kind, len(data)) + data


def exact(conn, size):
    data = bytearray()
    while len(data) < size:
        part = conn.recv(size - len(data))
        if not part:
            raise EOFError
        data.extend(part)
    return data


def terminate(proc, sig):
    # 保留组长直到清理完进程组，避免信号发给复用该 PID 的进程。
    try:
        os.killpg(proc.pid, sig)
    except ProcessLookupError:
        pass


def pump(conn, proc, pidfd):
    conn.setblocking(False)
    for pipe in (proc.stdin, proc.stdout, proc.stderr):
        os.set_blocking(pipe.fileno(), False)
    outputs = {proc.stdout.fileno(): b'O', proc.stderr.fileno(): b'E'}
    rx, tx = bytearray(), bytearray()
    writing = b''
    exited = eof = stopping = False
    credit = packet(b'W', b'\x01')
    while True:
        if exited and not outputs and not tx:
            conn.settimeout(5)
            conn.sendall(packet(b'X', struct.pack('!i', proc.wait())))
            return
        # 双向背压；即便 stdin 阻塞也始终监测宿主断开。
        poll = select.poll()
        # 每次 W 只允许再发送一块 I。始终可读控制帧和 EOF，包括只报 POLLIN 的断开。
        events = select.POLLRDHUP | select.POLLIN
        if tx:
            events |= select.POLLOUT
        poll.register(conn, events)
        if writing:
            poll.register(proc.stdin, select.POLLOUT)
        if len(tx) < CHUNK:
            for fd in outputs:
                poll.register(fd, select.POLLIN)
        if not exited:
            poll.register(pidfd, select.POLLIN)
        for fd, mask in poll.poll():
            if fd == pidfd:
                exited = True
                terminate(proc, signal.SIGKILL)
            elif fd == conn.fileno():
                if mask & (select.POLLHUP | select.POLLERR | select.POLLRDHUP):
                    return
                if mask & select.POLLOUT:
                    del tx[:conn.send(tx)]
                if mask & select.POLLIN:
                    data = conn.recv(CHUNK)
                    if not data:
                        return
                    rx.extend(data)
            elif fd in outputs:
                data = os.read(fd, CHUNK)
                if data:
                    tx.extend(packet(outputs[fd], data))
                else:
                    del outputs[fd]
            else:
                try:
                    writing = writing[os.write(fd, writing):]
                except BrokenPipeError:
                    proc.stdin.close()
                    writing = b''
                if not writing:
                    tx.extend(credit)
        while len(rx) >= HEADER.size:
            kind, size = HEADER.unpack_from(rx)
            if size > CHUNK:
                return
            end = HEADER.size + size
            if len(rx) < end:
                break
            if kind == b'I' and size and not eof and not writing and not stopping:
                if len(tx) > 3 * CHUNK:
                    return
                if proc.stdin.closed:
                    tx.extend(credit)
                else:
                    writing = rx[HEADER.size:end]
            elif kind == b'F' and not size and not eof and not writing:
                eof = True
                proc.stdin.close()
            elif kind in (b'T', b'K') and not size:
                stopping = True
                writing = b''
                # 只管理当前进程组；调用方另行 setsid 的任务仍由其专用清理路径回收。
                terminate(proc, signal.SIGTERM if kind == b'T' else signal.SIGKILL)
                proc.stdin.close()
            else:
                return
            del rx[:end]


def serve(conn, port):
    conn.settimeout(10)
    kind, size = HEADER.unpack(exact(conn, HEADER.size))
    if kind != b'Q' or not 0 < size <= 1024 * 1024:
        return
    request = json.loads(exact(conn, size))
    if not isinstance(request, dict) or request.get('port') != port or 'argv' not in request:
        return
    argv = request['argv']
    ack = packet(b'A', struct.pack('!I', port))
    if argv is None:
        conn.sendall(ack)
        return
    if not isinstance(argv, list) or not argv or not argv[0] or not all(
            isinstance(arg, str) and '\x00' not in arg for arg in argv):
        return
    try:
        child = subprocess.Popen(argv, cwd='/', start_new_session=True, bufsize=0,
                                 env={'HOME': '/root', 'LANG': 'C.UTF-8',
                                      'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'},
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except (FileNotFoundError, PermissionError) as exc:
        code = 127 if isinstance(exc, FileNotFoundError) else 126
        conn.sendall(ack + packet(b'E', b'Cannot start guest command\n') + packet(b'X', struct.pack('!i', code)))
        return
    with child as proc:
        try:
            pidfd = os.pidfd_open(proc.pid)
            try:
                conn.sendall(ack)
                pump(conn, proc, pidfd)
            finally:
                os.close(pidfd)
        finally:
            if proc.returncode is None:
                terminate(proc, signal.SIGKILL)
                proc.wait()


def listen(port):
    # 缺少进程退出监测能力时不能让探活成功。
    os.close(os.pidfd_open(os.getpid()))
    slots = threading.BoundedSemaphore(64)

    def worker(conn):
        try:
            with conn:
                serve(conn, port)
        except (OSError, ValueError, EOFError, RecursionError):
            pass  # 仅关闭本次通道，不记录命令或输入。
        finally:
            slots.release()

    with socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM) as listener:
        listener.bind((socket.VMADDR_CID_ANY, port))
        listener.listen(64)
        while True:
            conn, (cid, _) = listener.accept()
            if cid != 2 or not slots.acquire(blocking=False):  # Linux VMADDR_CID_HOST
                conn.close()
                continue
            threading.Thread(target=worker, args=(conn,), daemon=True).start()


if __name__ == '__main__':
    value = int(sys.argv[1])
    if not 0 < value < 0xffffffff:
        raise ValueError('invalid vsock port')
    listen(value)

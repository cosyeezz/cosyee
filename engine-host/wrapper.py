#!/usr/bin/python3 -I
"""Unrecognized or unavailable requests stay in this sandbox, with original argv."""
import json
import os
import socket
import struct
import sys

tool = os.path.basename(sys.argv[0])
args = sys.argv[1:]


def native():
    os.execv("/usr/bin/" + tool, [tool, *args])


def exact(reader, length):
    value = reader.read(length)
    if len(value) != length:
        raise EOFError()
    return value


if tool not in ("git", "rg"):
    sys.exit(126)
if tool == "git" and args[:1] not in (["status"], ["diff"]):
    native()
started = False
try:
    with socket.socket(socket.AF_UNIX) as sock:
        sock.connect("/ipc/read")
        sock.sendall(json.dumps(dict(cwd=os.getcwd(), tool=tool, args=args)).encode() + b"\n")
        with sock.makefile("rb") as reader:
            while True:
                kind, length = struct.unpack("!BI", exact(reader, 5))
                if kind == 0 and not started:
                    native()
                if kind == 3 and length <= 255:
                    sys.exit(length)
                if kind not in (1, 2) or length > 24576:
                    raise ValueError()
                data = exact(reader, length)
                started = True
                output = sys.stdout.buffer if kind == 1 else sys.stderr.buffer
                output.write(data)
                output.flush()
except (EOFError, ValueError, OSError):
    if not started:
        native()
    sys.exit(125)

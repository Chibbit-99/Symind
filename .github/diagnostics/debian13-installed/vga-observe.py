#!/usr/bin/env python3
"""Restricted local observer for the disposable QEMU diagnostic, not an acceptance gate."""
import json
import os
from pathlib import Path
import re
import resource
import socket
import stat
import subprocess
import sys
import tempfile
import time

MAX_FRAME = 8 * 1024 * 1024
MAX_WIRE = 16 * 1024
MAX_OCR = 64 * 1024
HEADER = re.compile(rb"P6\n([1-9][0-9]{0,3}) ([1-9][0-9]{0,3})\n255\n")
CATEGORIES = (
    ("guest-userspace-text", r"\bsymind-disposable login:|\bdata ?source ?nocloud\b|\bcloud-init v\."),
    ("guest-emergency-text", r"\byou are in emergency mode\b|\bkernel panic.{0,16}not syncing\b"),
    ("guest-kernel-text", r"\blinux version 6\.12\.[0-9]+\b"),
    ("bootloader-rescue-text", r"\bgrub rescue\s*>"),
    ("bootloader-text", r"\bgnu grub\b|\bloading linux 6\.12\b"),
    ("firmware-text", r"\bseabios\b|\bno bootable device\b|\bbooting from hard disk\b"),
)


def parse_ppm(raw):
    header = HEADER.match(raw)
    if not header:
        raise ValueError
    width, height = map(int, header.groups())
    if width > 1920 or height > 1080 or len(raw) > MAX_FRAME:
        raise ValueError
    # QEMU 8.2.2 uses a PIXMAN_BE_r8g8b8 linebuf and writes its full stride.
    row = width * 3
    stride = (row + 3) & ~3
    data = memoryview(raw)[header.end():]
    if len(data) != stride * height:
        raise ValueError
    pixels = bytes(data) if row == stride else b"".join(
        data[i * stride:i * stride + row] for i in range(height)
    )
    uniform = pixels == pixels[:3] * (width * height)
    return width, height, uniform, raw[:header.end()] + pixels


def classify(text):
    text = re.sub(r"\s+", " ", text.lower())
    return next((kind for kind, pattern in CATEGORIES if re.search(pattern, text)),
                "unrecognized-text")


class Qmp:
    def __init__(self, sock):
        self.sock = sock
        self.pending = b""
        self.total = 0

    def receive(self, deadline):
        while b"\n" not in self.pending:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError
            self.sock.settimeout(remaining)
            chunk = self.sock.recv(4096)
            self.total += len(chunk)
            if not chunk or self.total > MAX_WIRE:
                raise ValueError
            self.pending += chunk
        line, self.pending = self.pending.split(b"\n", 1)
        value = json.loads(line)
        if not isinstance(value, dict):
            raise ValueError
        return value

    def call(self, cmd, args=None):
        deadline = time.monotonic() + 2
        command = {"execute": cmd, "id": cmd}
        if args:
            command["arguments"] = args
        self.sock.settimeout(2)
        self.sock.sendall(json.dumps(command).encode("ascii") + b"\n")
        for _ in range(16):
            reply = self.receive(deadline)
            if reply.get("id") == cmd and "return" in reply and "error" not in reply:
                return reply["return"]
            if reply.get("id") is not None or "event" not in reply:
                break
        raise ValueError


def capture(root, index):
    path = root / f"frame-{index}.ppm"
    control = root / "qmp"
    mode = control.lstat()
    if path.exists() or path.is_symlink() or not stat.S_ISSOCK(mode.st_mode) or mode.st_uid != os.getuid():
        raise ValueError
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(2)
        sock.connect(str(control))
        q = Qmp(sock)
        if not isinstance(q.receive(time.monotonic() + 2).get("QMP"), dict):
            raise ValueError
        if q.call("qmp_capabilities") != {}:
            raise ValueError
        status = q.call("query-status")
        if not isinstance(status, dict) or status.get("running") is not True or status.get("status") != "running":
            raise ValueError
        if q.call("screendump", {"filename": str(path), "device": "diag-vga", "head": 0, "format": "ppm"}) != {}:
            raise ValueError
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or
                stat.S_IMODE(info.st_mode) != 0o600 or not 0 < info.st_size <= MAX_FRAME):
            raise ValueError
        return parse_ppm(file.read(MAX_FRAME + 1))


def ocr_limit():
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_OCR, MAX_OCR))


def observe(root, index, executable, langdir):
    try:
        width, height, uniform, ppm = capture(root, index)
    except (OSError, ValueError, RecursionError):
        return ("frame-unavailable", 0, 0)
    if uniform:
        return ("uniform-frame", width, height)
    if not executable:
        return ("nonuniform-unclassified", width, height)
    try:
        with tempfile.TemporaryFile(dir=root) as out:
            result = subprocess.run([executable, "stdin", "stdout", "--tessdata-dir", langdir,
                                     "-l", "eng", "--psm", "11"], input=ppm, stdout=out,
                                    stderr=subprocess.DEVNULL, cwd=root, timeout=4,
                                    preexec_fn=ocr_limit, check=False)
            out.seek(0)
            content = out.read(MAX_OCR + 1)
        if result.returncode != 0 or len(content) >= MAX_OCR:
            raise ValueError
        kind = classify(content.decode("utf-8", "strict"))
    except (OSError, ValueError, subprocess.SubprocessError):
        kind = "classifier-unavailable"
    return kind, width, height


def main():
    purpose, directory, ocr, lang = sys.argv[1:]
    root = Path(directory)
    info = root.lstat()
    if (purpose not in ("preflight", "guest") or root.resolve(strict=True) != root or
            not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o700 or
            info.st_uid != os.getuid() or len(os.fsencode(root / "qmp")) > 100):
        return 1
    start = time.monotonic()
    for index, when in enumerate((4,) if purpose == "preflight" else (5, 30, 90)):
        time.sleep(max(0, start + when - time.monotonic()))
        category, width, height = observe(root, index, ocr, lang)
        (root / f"frame-{index}.ppm").unlink(missing_ok=True)
        print(f"SYMIND_DEBIAN vga phase={purpose} nominalSec={when} category={category} "
              f"width={width} height={height}", flush=True)
        if purpose == "preflight":
            return int(category != ("firmware-text" if ocr else "nonuniform-unclassified"))
    return 0


if __name__ == "__main__":
    os.umask(0o077)
    try:
        sys.exit(main())
    except (OSError, ValueError):
        print("SYMIND_DEBIAN vga probe-unavailable", flush=True)
        sys.exit(1)

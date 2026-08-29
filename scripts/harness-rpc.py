#!/usr/bin/env python3
"""JSON-line client for the Linux Phoobarium harness control socket."""

from __future__ import annotations

import argparse
import json
import os
import socket
import sys
import time
from pathlib import Path


def default_socket() -> Path:
    if explicit := os.environ.get("PHOOBARIUM_HARNESS_SOCK"):
        return Path(explicit)
    if root := os.environ.get("PHOOBARIUM_DATA_ROOT"):
        return Path(root) / "run" / "harness.sock"
    home = Path(os.environ.get("HOME", "/tmp"))
    return home / ".local/share/Foobaka/run/harness.sock"


def call(method: str, params: dict | None = None, timeout: float = 60.0) -> dict:
    path = default_socket()
    deadline = time.time() + timeout
    last_error: Exception | None = None
    while time.time() < deadline:
        try:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.settimeout(timeout)
            sock.connect(str(path))
            request = {"id": "rpc-1", "method": method, "params": params or {}}
            sock.sendall((json.dumps(request) + "\n").encode("utf-8"))
            line = b""
            while not line.endswith(b"\n"):
                chunk = sock.recv(65_536)
                if not chunk:
                    break
                line += chunk
            sock.close()
            if not line.strip():
                raise RuntimeError("empty harness response")
            payload = json.loads(line.decode("utf-8"))
            if not payload.get("ok"):
                error = payload.get("error") or {}
                raise SystemExit(
                    f"{error.get('code', 'ERROR')}: {error.get('message', payload)}"
                )
            return payload.get("result")
        except (FileNotFoundError, ConnectionRefusedError, OSError) as error:
            last_error = error
            time.sleep(0.25)
    raise SystemExit(f"could not reach harness socket {path}: {last_error}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("method")
    parser.add_argument("params_json", nargs="?", default="{}")
    parser.add_argument("--timeout", type=float, default=90.0)
    args = parser.parse_args()
    params = json.loads(args.params_json)
    result = call(args.method, params, timeout=args.timeout)
    json.dump(result, sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()

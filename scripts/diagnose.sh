#!/bin/sh
set -eu

exec python3 - "$@" <<'PY'
import json
import os
import re
import socket
import stat
import subprocess
import sys
from pathlib import Path


SOCKET_NAME = "widget-usage.sock"
VALID_STATUSES = {
    "cached",
    "expired",
    "no-credentials",
    "ok",
    "unavailable",
}
ISO_TIMESTAMP = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$"
)


def service_is_active():
    try:
        result = subprocess.run(
            ["systemctl", "--user", "is-active", "--quiet",
             "widget-usage.service"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
            timeout=3,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return result.returncode == 0


def read_state(socket_path):
    request = b'{"command":"get_state"}\n'
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(3)
        connection.connect(str(socket_path))
        connection.sendall(request)
        response = b""
        while not response.endswith(b"\n") and len(response) <= 4096:
            chunk = connection.recv(4096)
            if not chunk:
                break
            response += chunk
    if len(response) == 0 or len(response) > 4096:
        raise ValueError
    reply = json.loads(response.decode("utf-8"))
    if not isinstance(reply, dict) or reply.get("ok") is not True:
        raise ValueError
    state = reply.get("state")
    if not isinstance(state, dict):
        raise ValueError
    status = state.get("status")
    if status not in VALID_STATUSES:
        raise ValueError
    return state


def main():
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR")
    if not runtime_dir:
        runtime_dir = f"/run/user/{os.getuid()}"
    socket_path = Path(runtime_dir) / "widget-usage" / SOCKET_NAME
    problems = False

    if service_is_active():
        print("service: active")
    else:
        print("service: inactive")
        problems = True

    try:
        info = socket_path.stat()
        is_socket = stat.S_ISSOCK(info.st_mode)
        mode = stat.S_IMODE(info.st_mode)
        owner = info.st_uid == os.getuid()
        print(
            "socket: "
            f"{'present' if is_socket else 'wrong-type'} "
            f"(mode={mode:04o}, owner={'current-user' if owner else 'different-user'})"
        )
        if not is_socket or mode != 0o600 or not owner:
            problems = True
    except OSError:
        print("socket: unavailable")
        problems = True
        state = None
    else:
        try:
            state = read_state(socket_path)
        except (OSError, UnicodeError, ValueError, json.JSONDecodeError):
            print("ipc: unavailable")
            problems = True
            state = None
        else:
            print("ipc: ok")

    if state is None:
        print("state: unavailable")
    else:
        print(f"state: {state['status']}")
        stale = state.get("stale")
        print(f"stale: {'yes' if stale is True else 'no' if stale is False else 'unknown'}")
        last_updated = state.get("lastUpdated")
        if isinstance(last_updated, str) and ISO_TIMESTAMP.fullmatch(last_updated):
            print(f"last_update: {last_updated}")
        else:
            print("last_update: unavailable")
        print(f"data: {'available' if state.get('data') is not None else 'empty'}")

    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
PY

#!/usr/bin/env python3
"""Native Messaging host; accepts only strict token messages.

The token is passed directly to Secret Service through secret-tool stdin on a
native Brave installation, or through the Flatpak runtime's libsecret API. It
is never logged or written to a file. After a successful store, it sends a
fixed credentials-updated command to the local service, without including the
token. This host intentionally does not discover or automate browser sessions.
"""
import json
import ctypes
import os
import re
import socket
import stat
import struct
import subprocess
import sys


MAX_MESSAGE_BYTES = 65536
MAX_TOKEN_BYTES = 16384
FLATPAK_APP_ID = "com.brave.Browser"
SECRET_TOOL_ATTRIBUTES = [
    "application", "widget-usage", "purpose", "access-token"
]
TOKEN_PATTERN = re.compile(r"^[\x21-\x7e]+$")
SAFE_RESULT_ERRORS = {"service-unavailable"}


def reject_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def reject_json_constant(_value):
    raise ValueError("non-finite number")


def read_message(stream=None):
    if stream is None:
        stream = sys.stdin.buffer
    raw_length = stream.read(4)
    if len(raw_length) != 4:
        return None
    length = struct.unpack("<I", raw_length)[0]
    if length == 0 or length > MAX_MESSAGE_BYTES:
        return None
    raw = stream.read(length)
    if len(raw) != length:
        return None
    try:
        return json.loads(
            raw.decode("utf-8"),
            object_pairs_hook=reject_duplicate_keys,
            parse_constant=reject_json_constant,
        )
    except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
        return None


def write_result(ok, stream=None):
    return write_result_with_error(ok, None, stream)


def write_result_with_error(ok, error=None, stream=None):
    if stream is None:
        stream = sys.stdout.buffer
    result = {"ok": bool(ok)}
    if not ok and error in SAFE_RESULT_ERRORS:
        result["error"] = error
    payload = json.dumps(result, separators=(",", ":")).encode("ascii")
    stream.write(struct.pack("<I", len(payload)))
    stream.write(payload)
    stream.flush()


def report_result(ok, error=None):
    try:
        write_result_with_error(ok, error)
    except OSError:
        # The browser may already have closed the pipe; never emit details.
        pass


def valid_message(message):
    if (
        not isinstance(message, dict)
        or set(message) != {"type", "token"}
        or message["type"] != "access-token"
        or not isinstance(message["token"], str)
    ):
        return False
    try:
        token = message["token"].encode("ascii")
    except UnicodeEncodeError:
        return False
    return (
        0 < len(token) <= MAX_TOKEN_BYTES
        and TOKEN_PATTERN.fullmatch(message["token"]) is not None
    )


def notify_service():
    """Tell the local service to reread Secret Service, without a token.

    Only a bounded, fixed acknowledgement is inspected. Service state,
    usage data, and error text never cross the browser Native Messaging reply.
    """
    flatpak = os.environ.get("FLATPAK_ID") == FLATPAK_APP_ID
    if flatpak:
        home = os.environ.get("HOME")
        if not home or not os.path.isabs(home):
            return
        socket_directory = os.path.join(
            home, ".var", "app", FLATPAK_APP_ID, "data", "widget-usage"
        )
        socket_path = os.path.join(socket_directory, "widget-usage.sock")
        expected_parent = socket_directory
    else:
        runtime_dir = os.environ.get("XDG_RUNTIME_DIR")
        if not runtime_dir or not os.path.isabs(runtime_dir):
            return
        socket_directory = os.path.join(runtime_dir, "widget-usage")
        socket_path = os.path.join(socket_directory, "widget-usage.sock")
        expected_parent = runtime_dir
    try:
        parent_info = os.stat(expected_parent, follow_symlinks=False)
        directory_info = os.stat(socket_directory, follow_symlinks=False)
        socket_info = os.stat(socket_path, follow_symlinks=False)
        if (
            not stat.S_ISDIR(parent_info.st_mode)
            or parent_info.st_uid != os.getuid()
            or stat.S_IMODE(parent_info.st_mode) & 0o077
            or not stat.S_ISDIR(directory_info.st_mode)
            or directory_info.st_uid != os.getuid()
            or stat.S_IMODE(directory_info.st_mode) & 0o077
            or not stat.S_ISSOCK(socket_info.st_mode)
            or socket_info.st_uid != os.getuid()
            or stat.S_IMODE(socket_info.st_mode) != 0o600
        ):
            return
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.settimeout(2)
            connection.connect(socket_path)
            connection.sendall(b'{"command":"credentials-updated"}\n')
            connection.shutdown(socket.SHUT_WR)
            response = connection.recv(4096)
            if not response or len(response) > 4096:
                return False
            try:
                reply = json.loads(
                    response.decode("utf-8"),
                    object_pairs_hook=reject_duplicate_keys,
                    parse_constant=reject_json_constant,
                )
            except (UnicodeDecodeError, json.JSONDecodeError, ValueError):
                return False
            return (
                isinstance(reply, dict)
                and reply.get("ok") is True
                and isinstance(reply.get("state"), dict)
                and reply["state"].get("status") == "refresh-scheduled"
            )
    except OSError:
        return False


def store_token_with_libsecret(token):
    """Use libsecret in the Brave sandbox when secret-tool is unavailable.

    The Flatpak runtime contains libsecret but deliberately does not contain
    the secret-tool executable.  The password is passed to libsecret in
    process memory and through its existing Secret Service D-Bus permission;
    it is never an argument, file, or diagnostic.
    """
    try:
        glib = ctypes.CDLL("libglib-2.0.so.0")
        secret = ctypes.CDLL("libsecret-1.so.0")
        glib.g_hash_table_new_full.argtypes = [
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
        ]
        glib.g_hash_table_new_full.restype = ctypes.c_void_p
        glib.g_hash_table_insert.argtypes = [
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
        ]
        glib.g_hash_table_unref.argtypes = [ctypes.c_void_p]
        glib.g_strdup.argtypes = [ctypes.c_char_p]
        glib.g_strdup.restype = ctypes.c_void_p
        glib.g_error_free.argtypes = [ctypes.c_void_p]

        attributes = glib.g_hash_table_new_full(
            glib.g_str_hash,
            glib.g_str_equal,
            glib.g_free,
            glib.g_free,
        )
        if not attributes:
            return False
        try:
            for name, value in (
                (b"application", b"widget-usage"),
                (b"purpose", b"access-token"),
            ):
                key = glib.g_strdup(name)
                item = glib.g_strdup(value)
                if not key or not item:
                    return False
                glib.g_hash_table_insert(attributes, key, item)

            store = secret.secret_password_storev_sync
            store.argtypes = [
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_char_p,
                ctypes.c_char_p,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_void_p),
            ]
            store.restype = ctypes.c_bool
            error = ctypes.c_void_p()
            token_bytes = token.encode("ascii")
            result = bool(
                store(
                    None,
                    attributes,
                    None,
                    b"Widget Usage access token",
                    token_bytes,
                    None,
                    ctypes.byref(error),
                )
            )
            if error:
                glib.g_error_free(error)
            return result
        finally:
            glib.g_hash_table_unref(attributes)
    except Exception:
        return False


def store_token(token):
    try:
        subprocess.run(
            ["secret-tool", "store", "--label=Widget Usage access token",
             *SECRET_TOOL_ATTRIBUTES],
            input=token.encode("ascii"), check=True,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
        return True
    except FileNotFoundError:
        if os.environ.get("FLATPAK_ID") != FLATPAK_APP_ID:
            return False
        return store_token_with_libsecret(token)
    except (OSError, subprocess.SubprocessError, UnicodeEncodeError):
        return False


def main():
    message = read_message()
    if not valid_message(message):
        report_result(False)
        return 1
    token = message["token"]
    if not store_token(token):
        report_result(False)
        return 0
    if not notify_service():
        # The credential is already stored; report only that the local refresh
        # acknowledgement was unavailable. Never roll back or expose it.
        report_result(False, "service-unavailable")
        return 0
    report_result(True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

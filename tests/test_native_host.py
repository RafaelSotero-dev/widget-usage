#!/usr/bin/env python3
import io
import json
import os
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
HOST_PATH = ROOT / "native-host" / "widget-usage-host.py"

sys.path.insert(0, str(HOST_PATH.parent))
import importlib.util


SPEC = importlib.util.spec_from_file_location("widget_usage_host", HOST_PATH)
HOST = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HOST)


def frame(value):
    payload = json.dumps(value, separators=(",", ":")).encode("utf-8")
    return struct.pack("<I", len(payload)) + payload


class NativeHostTests(unittest.TestCase):
    def test_native_framing_and_strict_message(self):
        message = {"type": "access-token", "token": "mock-not-a-secret"}
        self.assertEqual(HOST.read_message(io.BytesIO(frame(message))), message)
        self.assertTrue(HOST.valid_message(message))
        self.assertFalse(HOST.valid_message({
            "type": "access-token",
            "token": "contains whitespace",
        }))
        self.assertFalse(HOST.valid_message({
            "type": "access-token",
            "token": "\u2603",
        }))

    def test_oversized_frame_is_rejected(self):
        oversized = struct.pack("<I", HOST.MAX_MESSAGE_BYTES + 1)
        self.assertIsNone(HOST.read_message(io.BytesIO(oversized)))

    def test_truncated_and_duplicate_json_frames_are_rejected(self):
        self.assertIsNone(HOST.read_message(io.BytesIO(
            struct.pack("<I", 4) + b"{}")))
        duplicate = b'{"type":"access-token","type":"access-token","token":"x"}'
        self.assertIsNone(HOST.read_message(io.BytesIO(
            struct.pack("<I", len(duplicate)) + duplicate)))

    def test_token_is_sent_only_on_secret_tool_stdin(self):
        with tempfile.TemporaryDirectory() as directory:
            arguments = Path(directory) / "arguments"
            mock_bin = Path(directory) / "secret-tool"
            mock_bin.write_text(
                "#!/bin/sh\n"
                "printf '%s\\n' \"$*\" > \"$WIDGET_TEST_SECRET_ARGS\"\n"
                "cat >/dev/null\n",
                encoding="utf-8",
            )
            mock_bin.chmod(stat.S_IRWXU)
            environment = os.environ.copy()
            environment["PATH"] = f"{directory}:/usr/bin:/bin"
            environment["XDG_RUNTIME_DIR"] = directory
            environment["WIDGET_TEST_SECRET_ARGS"] = str(arguments)
            completed = subprocess.run(
                [sys.executable, str(HOST_PATH)],
                input=frame({
                    "type": "access-token",
                    "token": "mock-not-a-secret",
                }),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=environment,
                check=False,
            )
            self.assertEqual(completed.returncode, 0)
            self.assertIn("store --label=Widget Usage access token", arguments.read_text())
            self.assertNotIn("mock-not-a-secret", arguments.read_text())
            self.assertNotIn(b"mock-not-a-secret", completed.stdout)
            self.assertNotIn(b"mock-not-a-secret", completed.stderr)
            self.assertEqual(
                json.loads(completed.stdout[4:]),
                {"ok": False, "error": "service-unavailable"},
            )

    def test_mock_secret_service_receives_no_host_output(self):
        with tempfile.TemporaryDirectory() as directory:
            mock_bin = Path(directory) / "secret-tool"
            mock_bin.write_text(
                "#!/bin/sh\n"
                "cat >/dev/null\n",
                encoding="utf-8",
            )
            mock_bin.chmod(stat.S_IRWXU)
            environment = os.environ.copy()
            environment["PATH"] = f"{directory}:/usr/bin:/bin"
            environment["XDG_RUNTIME_DIR"] = directory
            completed = subprocess.run(
                [sys.executable, str(HOST_PATH)],
                input=frame({
                    "type": "access-token",
                    "token": "mock-not-a-secret",
                }),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=environment,
                check=False,
            )
            self.assertEqual(completed.returncode, 0)
            length = struct.unpack("<I", completed.stdout[:4])[0]
            self.assertEqual(
                completed.stdout[4:],
                b'{"ok":false,"error":"service-unavailable"}',
            )
            self.assertEqual(
                length, len(b'{"ok":false,"error":"service-unavailable"}'))
            self.assertNotIn(b"mock-not-a-secret", completed.stdout)
            self.assertNotIn(b"mock-not-a-secret", completed.stderr)

    def test_storage_failure_returns_safe_failure_without_retrying_automatically(self):
        with tempfile.TemporaryDirectory() as directory:
            mock_bin = Path(directory) / "secret-tool"
            mock_bin.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
            mock_bin.chmod(stat.S_IRWXU)
            environment = os.environ.copy()
            environment["PATH"] = f"{directory}:/usr/bin:/bin"
            environment["XDG_RUNTIME_DIR"] = directory
            completed = subprocess.run(
                [sys.executable, str(HOST_PATH)],
                input=frame({
                    "type": "access-token",
                    "token": "mock-not-a-secret",
                }),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=environment,
                check=False,
            )
            self.assertEqual(completed.returncode, 0)
            self.assertEqual(completed.stdout[4:], b'{"ok":false}')
            self.assertNotIn(b"mock-not-a-secret", completed.stdout)
            self.assertNotIn(b"mock-not-a-secret", completed.stderr)

    def test_flatpak_libsecret_path_keeps_token_out_of_process_output(self):
        class FakeCall:
            def __init__(self, result=1):
                self.result = result
                self.calls = []

            def __call__(self, *arguments):
                self.calls.append(arguments)
                return self.result

        class FakeGlib:
            def __init__(self):
                self.g_hash_table_new_full = FakeCall()
                self.g_hash_table_insert = FakeCall()
                self.g_hash_table_unref = FakeCall()
                self.g_strdup = FakeCall(1)
                self.g_error_free = FakeCall()
                self.g_main_loop_new = FakeCall(1)
                self.g_main_loop_run = FakeCall()
                self.g_main_loop_quit = FakeCall()
                self.g_main_loop_unref = FakeCall()
                self.g_cancellable_new = FakeCall(1)
                self.g_cancellable_cancel = FakeCall()
                self.g_object_unref = FakeCall()
                self.g_timeout_add = FakeCall(1)
                self.g_source_remove = FakeCall()
                self.g_str_hash = object()
                self.g_str_equal = object()
                self.g_free = FakeCall()

        class FakeAsyncStore(FakeCall):
            def __call__(self, *arguments):
                self.calls.append(arguments)
                arguments[6](None, 1234, None)

        class FakeSecret:
            def __init__(self):
                self.secret_password_storev = FakeAsyncStore()
                self.secret_password_store_finish = FakeCall(True)

        glib = FakeGlib()
        secret = FakeSecret()
        with mock.patch.object(
            HOST.ctypes,
            "CDLL",
            side_effect=[glib, secret],
        ):
            self.assertTrue(HOST.store_token_with_libsecret("mock-not-a-secret"))
        store_arguments = secret.secret_password_storev.calls[0]
        self.assertEqual(len(store_arguments), 8)
        self.assertIsNone(store_arguments[0])
        self.assertEqual(store_arguments[1], 1)
        self.assertIsNone(store_arguments[2])
        self.assertEqual(store_arguments[3], b"Widget Usage access token")
        self.assertEqual(store_arguments[4], b"mock-not-a-secret")
        self.assertEqual(store_arguments[5], 1)
        self.assertTrue(callable(store_arguments[6]))
        self.assertIsNone(store_arguments[7])

    def test_flatpak_libsecret_uses_the_complete_store_signature(self):
        class StrictStore:
            def __init__(self):
                self.argtypes = None
                self.calls = []
                self.restype = None

            def __call__(self, *arguments):
                if self.argtypes is None or len(self.argtypes) != len(arguments):
                    raise TypeError("incomplete libsecret signature")
                self.calls.append(arguments)
                arguments[6](None, 1234, None)

        class StrictSecret:
            def __init__(self):
                self.secret_password_storev = StrictStore()
                self.secret_password_store_finish = StrictFinish()

        class StrictFinish:
            def __init__(self):
                self.argtypes = None
                self.restype = None
                self.calls = []

            def __call__(self, *arguments):
                if self.argtypes is None or len(self.argtypes) != 2:
                    raise TypeError("incomplete finish signature")
                if not isinstance(arguments[0], HOST.ctypes.c_void_p):
                    raise TypeError("result pointer was not converted")
                if arguments[0].value != 1234:
                    raise ValueError("unexpected async result")
                self.calls.append(arguments)
                return 1

        glib = mock.Mock()
        glib.g_hash_table_new_full.return_value = 1
        glib.g_strdup.return_value = 1
        glib.g_main_loop_new.return_value = 1
        glib.g_cancellable_new.return_value = 1
        glib.g_timeout_add.return_value = 1
        secret = StrictSecret()
        with mock.patch.object(
            HOST.ctypes,
            "CDLL",
            side_effect=[glib, secret],
        ):
            self.assertTrue(HOST.store_token_with_libsecret("mock-not-a-secret"))
        store = secret.secret_password_storev
        self.assertEqual(len(store.argtypes), 8)
        self.assertEqual(len(store.calls), 1)
        store_arguments = store.calls[0]
        self.assertIsNone(store_arguments[0])
        self.assertEqual(store_arguments[1], 1)
        self.assertIsNone(store_arguments[2])
        self.assertEqual(store_arguments[3], b"Widget Usage access token")
        self.assertEqual(store_arguments[4], b"mock-not-a-secret")
        self.assertEqual(store_arguments[5], 1)
        self.assertTrue(callable(store_arguments[6]))
        self.assertIsNone(store_arguments[7])
        self.assertEqual(len(secret.secret_password_store_finish.argtypes), 2)
        self.assertIs(
            secret.secret_password_store_finish.restype,
            HOST.ctypes.c_int,
        )

    def test_flatpak_libsecret_timeout_cancels_async_store(self):
        class FakeCall:
            def __init__(self, result=None):
                self.result = result
                self.calls = []

            def __call__(self, *arguments):
                self.calls.append(arguments)
                return self.result

        class CallbackCall(FakeCall):
            def __init__(self, callback):
                super().__init__()
                self.callback = callback

            def __call__(self, *arguments):
                self.calls.append(arguments)
                return self.callback(*arguments)

        class TimeoutGlib:
            def __init__(self):
                self.g_hash_table_new_full = FakeCall(1)
                self.g_hash_table_insert = FakeCall()
                self.g_hash_table_unref = FakeCall()
                self.g_strdup = FakeCall(1)
                self.g_error_free = FakeCall()
                self.g_main_loop_new = FakeCall(1)
                self.g_main_loop_run = CallbackCall(self.run_loop)
                self.g_main_loop_quit = FakeCall()
                self.g_main_loop_unref = FakeCall()
                self.g_cancellable_new = FakeCall(1)
                self.g_cancellable_cancel = CallbackCall(self.cancel)
                self.g_object_unref = FakeCall()
                self.g_timeout_add = CallbackCall(self.add_timeout)
                self.g_source_remove = FakeCall()
                self.g_str_hash = object()
                self.g_str_equal = object()
                self.g_free = FakeCall()
                self.cancelled = False
                self.timeout_callback = None

            def add_timeout(self, _interval, callback, _user_data):
                self.timeout_callback = callback
                return 1

            def run_loop(self, _loop):
                self.timeout_callback(None)

            def cancel(self, _cancellable):
                self.cancelled = True

        class NeverCompletesStore(FakeCall):
            pass

        class FakeSecret:
            def __init__(self):
                self.secret_password_storev = NeverCompletesStore()
                self.secret_password_store_finish = FakeCall(True)

        glib = TimeoutGlib()
        secret = FakeSecret()
        with mock.patch.object(
            HOST.ctypes,
            "CDLL",
            side_effect=[glib, secret],
        ):
            self.assertFalse(HOST.store_token_with_libsecret("mock-not-a-secret"))
        self.assertTrue(glib.cancelled)

    def test_stored_credential_reports_service_ack_failure_safely(self):
        with mock.patch.object(
            HOST, "read_message",
            return_value={"type": "access-token", "token": "mock-not-a-secret"},
        ), mock.patch.object(
            HOST, "store_token", return_value=True,
        ), mock.patch.object(
            HOST, "notify_service", return_value=False,
        ), mock.patch.object(HOST, "report_result") as report:
            self.assertEqual(HOST.main(), 0)
        report.assert_called_once_with(False, "service-unavailable")

    def test_ipc_notification_contains_only_fixed_command(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime = Path(directory)
            socket_directory = runtime / "widget-usage"
            socket_directory.mkdir(mode=0o700)
            socket_path = socket_directory / "widget-usage.sock"
            server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            server.bind(str(socket_path))
            socket_path.chmod(0o600)
            server.listen(1)
            received = []

            def accept_one():
                connection, _ = server.accept()
                with connection:
                    received.append(connection.recv(4096))
                    connection.sendall(
                        b'{"ok":true,"state":{"status":"refresh-scheduled"}}\n')

            thread = threading.Thread(target=accept_one)
            thread.start()
            mock_bin = runtime / "secret-tool"
            mock_bin.write_text("#!/bin/sh\ncat >/dev/null\n", encoding="utf-8")
            mock_bin.chmod(stat.S_IRWXU)
            environment = os.environ.copy()
            environment["PATH"] = f"{directory}:/usr/bin:/bin"
            environment["XDG_RUNTIME_DIR"] = directory
            completed = subprocess.run(
                [sys.executable, str(HOST_PATH)],
                input=frame({
                    "type": "access-token",
                    "token": "mock-not-a-secret",
                }),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=environment,
                check=False,
            )
            thread.join(timeout=2)
            server.close()
            self.assertEqual(completed.returncode, 0)
            self.assertEqual(
                received,
                [b'{"command":"credentials-updated"}\n'],
            )
            self.assertNotIn(b"mock-not-a-secret", b"".join(received))

    def test_ipc_response_reader_accepts_limit_and_rejects_above_limit(self):
        readable, writable = socket.socketpair()
        try:
            writable.sendall(b"x" * (HOST.MAX_IPC_PAYLOAD_BYTES) + b"\n")
            self.assertEqual(
                HOST.read_bounded_line(readable),
                b"x" * HOST.MAX_IPC_PAYLOAD_BYTES,
            )
        finally:
            readable.close()
            writable.close()

        readable, writable = socket.socketpair()
        try:
            writable.sendall(b"x" * HOST.MAX_IPC_FRAME_BYTES + b"\n")
            self.assertIsNone(HOST.read_bounded_line(readable))
        finally:
            readable.close()
            writable.close()

    def test_flatpak_host_notifies_socket_in_app_data(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            socket_directory = (
                home
                / ".var/app/com.brave.Browser/data/widget-usage"
            )
            socket_directory.mkdir(mode=0o700, parents=True)
            socket_path = socket_directory / "widget-usage.sock"
            server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            server.bind(str(socket_path))
            socket_path.chmod(0o600)
            server.listen(1)
            received = []

            def accept_one():
                connection, _ = server.accept()
                with connection:
                    received.append(connection.recv(4096))
                    connection.sendall(
                        b'{"ok":true,"state":{"status":"refresh-scheduled"}}\n')

            thread = threading.Thread(target=accept_one)
            thread.start()
            mock_bin = home / "secret-tool"
            mock_bin.write_text("#!/bin/sh\ncat >/dev/null\n", encoding="utf-8")
            mock_bin.chmod(stat.S_IRWXU)
            environment = os.environ.copy()
            environment.update({
                "HOME": str(home),
                "PATH": f"{home}:/usr/bin:/bin",
                "FLATPAK_ID": "com.brave.Browser",
            })
            completed = subprocess.run(
                [sys.executable, str(HOST_PATH)],
                input=frame({
                    "type": "access-token",
                    "token": "mock-not-a-secret",
                }),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=environment,
                check=False,
            )
            thread.join(timeout=2)
            server.close()
            self.assertEqual(completed.returncode, 0)
            self.assertEqual(
                received,
                [b'{"command":"credentials-updated"}\n'],
            )
            self.assertNotIn(b"mock-not-a-secret", b"".join(received))

    def test_manifest_uses_brave_default_discovery_dir(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            install_root = home / ".local" / "share" / "widget-usage"
            extension_source = install_root / "browser-extension"
            host_source = install_root / "native-host"
            profile = home / ".config" / "widget-usage" / "profiles" / "brave"
            extension_source.mkdir(mode=0o700, parents=True)
            host_source.mkdir(mode=0o700)
            profile.mkdir(mode=0o700, parents=True)
            for name in ("manifest.json", "background.js", "content.js", "README.md"):
                (extension_source / name).write_bytes(
                    (ROOT / "browser-extension" / name).read_bytes()
                )
            host = host_source / "widget-usage-host.py"
            host.write_bytes((ROOT / "native-host" / host.name).read_bytes())
            host.chmod(0o755)
            config = home / ".config" / "widget-usage" / "config.json"
            config.write_text(
                json.dumps({
                    "browserExecutable": "/usr/bin/brave-browser",
                    "profileDirectory": str(profile),
                }),
                encoding="utf-8",
            )
            config.chmod(0o600)
            environment = os.environ.copy()
            environment["HOME"] = str(home)
            environment.pop("XDG_CONFIG_HOME", None)
            completed = subprocess.run(
                [str(ROOT / "scripts" / "install-browser-bridge.sh")],
                env=environment,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                check=False,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            manifest = (
                home
                / ".config"
                / "BraveSoftware"
                / "Brave-Browser"
                / "NativeMessagingHosts"
                / "com.widget_usage.json"
            )
            self.assertTrue(manifest.is_file())
            self.assertFalse((profile / "NativeMessagingHosts").exists())
            manifest_data = json.loads(manifest.read_text(encoding="utf-8"))
            self.assertEqual(manifest_data["path"], str(host))
            self.assertEqual(
                manifest_data["allowed_origins"],
                ["chrome-extension://ipjlpgdkmejeppkbnaijbhkljpdolodj/"],
            )

    def test_flatpak_manifest_and_host_stay_in_app_storage(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            install_root = home / ".local" / "share" / "widget-usage"
            extension_source = install_root / "browser-extension"
            host_source = install_root / "native-host"
            profile = (
                home
                / ".var/app/com.brave.Browser/config/widget-usage/profiles/brave"
            )
            extension_source.mkdir(mode=0o700, parents=True)
            host_source.mkdir(mode=0o700)
            profile.mkdir(mode=0o700, parents=True)
            for name in ("manifest.json", "background.js", "content.js", "README.md"):
                (extension_source / name).write_bytes(
                    (ROOT / "browser-extension" / name).read_bytes()
                )
            host = host_source / "widget-usage-host.py"
            host.write_bytes((ROOT / "native-host" / host.name).read_bytes())
            host.chmod(0o755)
            flatpak = home / "flatpak"
            flatpak.write_text(
                "#!/bin/sh\n"
                "if [ \"${1-}\" = info ]; then exit 0; fi\n"
                "exit 0\n",
                encoding="utf-8",
            )
            flatpak.chmod(0o755)
            config = home / ".config" / "widget-usage" / "config.json"
            config.parent.mkdir(mode=0o700, parents=True)
            config.write_text(
                json.dumps({
                    "browserExecutable": str(flatpak),
                    "profileDirectory": str(profile),
                }),
                encoding="utf-8",
            )
            config.chmod(0o600)
            environment = os.environ.copy()
            environment["HOME"] = str(home)
            environment["PATH"] = f"{home}:/usr/bin:/bin"
            completed = subprocess.run(
                [str(ROOT / "scripts" / "install-browser-bridge.sh")],
                env=environment,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                check=False,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            manifest = (
                home
                / ".var/app/com.brave.Browser/config/BraveSoftware"
                / "Brave-Browser/NativeMessagingHosts/com.widget_usage.json"
            )
            native_host = (
                home
                / ".var/app/com.brave.Browser/data/widget-usage/native-host"
                / "widget-usage-host.py"
            )
            self.assertTrue(manifest.is_file())
            self.assertTrue(native_host.is_file())
            manifest_data = json.loads(manifest.read_text(encoding="utf-8"))
            self.assertEqual(manifest_data["path"], str(native_host))
            self.assertEqual(
                manifest_data["allowed_origins"],
                ["chrome-extension://ipjlpgdkmejeppkbnaijbhkljpdolodj/"],
            )

    def test_invalid_message_returns_generic_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            environment = os.environ.copy()
            environment["XDG_RUNTIME_DIR"] = directory
            completed = subprocess.run(
                [sys.executable, str(HOST_PATH)],
                input=frame({"type": "access-token", "token": "bad token"}),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=environment,
                check=False,
            )
            self.assertEqual(completed.returncode, 1)
            self.assertEqual(completed.stdout[4:], b'{"ok":false}')
            self.assertNotIn(b"bad token", completed.stdout)
            self.assertNotIn(b"bad token", completed.stderr)


if __name__ == "__main__":
    unittest.main()

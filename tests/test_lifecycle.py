#!/usr/bin/env python3
import json
import os
import select
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

try:
    from .gjs_diagnostics import (
        BoundedStderr,
        close_process_stderr,
        gjs_process_failure,
        run_gjs,
    )
except ImportError:
    from gjs_diagnostics import (
        BoundedStderr,
        close_process_stderr,
        gjs_process_failure,
        run_gjs,
    )


ROOT = Path(__file__).resolve().parents[1]


class LifecycleAndGuardrailTests(unittest.TestCase):
    def _service_environment(self, root, helper):
        home = root / "home"
        runtime = root / "runtime"
        state = root / "state"
        binary = root / "bin"
        for directory in (home, runtime, state, binary):
            directory.mkdir(mode=0o700)
        secret_tool = binary / "secret-tool"
        secret_tool.write_text(helper, encoding="utf-8")
        secret_tool.chmod(0o700)
        environment = os.environ.copy()
        environment.update({
            "HOME": str(home),
            "PATH": f"{binary}:/usr/bin:/bin",
            "XDG_CONFIG_HOME": str(root / "config"),
            "XDG_RUNTIME_DIR": str(runtime),
            "XDG_STATE_HOME": str(state),
        })
        return environment, runtime

    def _start_secret_service_bus(self):
        dbus_daemon = shutil.which("dbus-daemon")
        gjs = shutil.which("gjs")
        if not dbus_daemon or not gjs:
            self.skipTest("dbus-daemon and gjs are required")

        daemon = subprocess.run(
            [
                dbus_daemon,
                "--session",
                "--fork",
                "--print-address=1",
                "--print-pid=1",
            ],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
        )
        address, pid = daemon.stdout.splitlines()
        environment = os.environ.copy()
        environment["DBUS_SESSION_BUS_ADDRESS"] = address
        owner = subprocess.Popen(
            [
                gjs,
                "-c",
                (
                    "const {Gio, GLib} = imports.gi;"
                    "const loop = new GLib.MainLoop(null, false);"
                    "Gio.bus_own_name(Gio.BusType.SESSION,"
                    "'org.freedesktop.secrets',Gio.BusNameOwnerFlags.NONE,"
                    "() => print('ready'),null,null);"
                    "loop.run();"
                ),
            ],
            env=environment,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
        )
        try:
            readable, _, _ = select.select([owner.stdout], [], [], 5)
            self.assertTrue(readable, "Secret Service test bus did not start")
            self.assertEqual(owner.stdout.readline().strip(), "ready")
            return address, owner, int(pid)
        except Exception:
            if owner.poll() is None:
                owner.kill()
                owner.wait(timeout=5)
            if owner.stdout is not None:
                owner.stdout.close()
            os.kill(int(pid), signal.SIGTERM)
            raise

    def _stop_secret_service_bus(self, owner, daemon_pid):
        if owner.poll() is None:
            owner.terminate()
            owner.wait(timeout=5)
        if owner.stdout is not None:
            owner.stdout.close()
        try:
            os.kill(daemon_pid, signal.SIGTERM)
        except ProcessLookupError:
            pass

    def test_gjs_service_closes_socket_and_pending_client_on_sigterm(self):
        gjs = shutil.which("gjs")
        if not gjs:
            self.skipTest("gjs is required")

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            # Keep the initial synchronous helper loop active while the
            # socket and pending client are exercised.
            environment, runtime = self._service_environment(
                root, "#!/bin/sh\nexec sleep 30\n")
            process = subprocess.Popen(
                [gjs, str(ROOT / "service/main.js")],
                cwd=ROOT,
                env=environment,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            stderr_capture = BoundedStderr(process.stderr)
            socket_path = runtime / "widget-usage" / "widget-usage.sock"
            client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                for _ in range(100):
                    if socket_path.exists():
                        break
                    if process.poll() is not None:
                        self.fail(gjs_process_failure(
                            process, stderr_capture,
                            "service exited before creating its socket"))
                    time.sleep(0.05)
                self.assertTrue(
                    socket_path.exists(),
                    gjs_process_failure(
                        process, stderr_capture,
                        "service did not create its socket"),
                )
                client.settimeout(2)
                client.connect(str(socket_path))
                process.send_signal(signal.SIGTERM)
                process.wait(timeout=5)
                self.assertEqual(process.returncode, 0)
                self.assertFalse(socket_path.exists())
            finally:
                client.close()
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=5)
                close_process_stderr(process, stderr_capture)

    def _assert_flatpak_probe_shutdown(self, termination_signal):
        gjs = shutil.which("gjs")
        if not gjs:
            self.skipTest("gjs is required")

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            environment, runtime = self._service_environment(
                root, "#!/bin/sh\nexit 1\n")
            probe_pid_path = root / "flatpak-probe.pid"
            child_pid_path = root / "flatpak-probe-child.pid"
            flatpak = root / "bin" / "flatpak"
            flatpak.write_text(
                "#!/bin/sh\n"
                f"echo $$ > {probe_pid_path}\n"
                f"sleep 30 & echo $! > {child_pid_path}\n"
                "wait\n",
                encoding="utf-8")
            flatpak.chmod(0o700)
            process = subprocess.Popen(
                [gjs, str(ROOT / "service/main.js")],
                cwd=ROOT,
                env=environment,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            stderr_capture = BoundedStderr(process.stderr)
            probe_pids = []
            try:
                for _ in range(100):
                    if probe_pid_path.exists() and child_pid_path.exists():
                        break
                    if process.poll() is not None:
                        self.fail(gjs_process_failure(
                            process, stderr_capture,
                            "service exited before Flatpak probe started"))
                    time.sleep(0.05)
                self.assertTrue(probe_pid_path.exists())
                self.assertTrue(child_pid_path.exists())
                probe_pids = [
                    int(probe_pid_path.read_text(encoding="ascii")),
                    int(child_pid_path.read_text(encoding="ascii")),
                ]
                self.assertEqual(os.getpgid(probe_pids[1]), probe_pids[0])

                process.send_signal(termination_signal)
                process.wait(timeout=5)
                self.assertEqual(process.returncode, 0)
                socket_path = runtime / "widget-usage" / "widget-usage.sock"
                self.assertFalse(socket_path.exists())
                for pid in probe_pids:
                    running = True
                    for _ in range(20):
                        try:
                            status = Path(f"/proc/{pid}/stat").read_text(
                                encoding="ascii").split()
                            if status[2] == "Z":
                                running = False
                                break
                        except FileNotFoundError:
                            running = False
                            break
                        time.sleep(0.05)
                    self.assertFalse(running)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=5)
                for pid in probe_pids:
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except (ProcessLookupError, PermissionError):
                        pass
                close_process_stderr(process, stderr_capture)

    def test_sigterm_during_flatpak_probe_closes_probe_group(self):
        self._assert_flatpak_probe_shutdown(signal.SIGTERM)

    def test_sigint_during_flatpak_probe_closes_probe_group(self):
        self._assert_flatpak_probe_shutdown(signal.SIGINT)

    def test_service_rejects_oversized_ipc_frame_before_json_parsing(self):
        gjs = shutil.which("gjs")
        if not gjs:
            self.skipTest("gjs is required")

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            environment, runtime = self._service_environment(
                root, "#!/bin/sh\nexit 1\n")
            process = subprocess.Popen(
                [gjs, str(ROOT / "service/main.js")],
                cwd=ROOT,
                env=environment,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            stderr_capture = BoundedStderr(process.stderr)
            socket_path = runtime / "widget-usage" / "widget-usage.sock"
            try:
                for _ in range(100):
                    if socket_path.exists():
                        break
                    if process.poll() is not None:
                        self.fail(gjs_process_failure(
                            process, stderr_capture,
                            "service exited before creating its socket"))
                    time.sleep(0.05)
                self.assertTrue(
                    socket_path.exists(),
                    gjs_process_failure(
                        process, stderr_capture,
                        "service did not create its socket"),
                )
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                    client.settimeout(3)
                    client.connect(str(socket_path))
                    client.sendall(b"{" + b"a" * 5000 + b"}\n")
                    self.assertEqual(
                        client.recv(4096),
                        b'{"ok":false,"error":"invalid-message"}\n',
                    )
            finally:
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=5)
                close_process_stderr(process, stderr_capture)

    def test_secret_tool_timeout_does_not_block_service_ipc_forever(self):
        gjs = shutil.which("gjs")
        if not gjs:
            self.skipTest("gjs is required")

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            environment, runtime = self._service_environment(
                root, "#!/bin/sh\nexec sleep 30\n")
            address, owner, daemon_pid = self._start_secret_service_bus()
            environment["DBUS_SESSION_BUS_ADDRESS"] = address
            process = subprocess.Popen(
                [gjs, str(ROOT / "service/main.js")],
                cwd=ROOT,
                env=environment,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            stderr_capture = BoundedStderr(process.stderr)
            socket_path = runtime / "widget-usage" / "widget-usage.sock"
            try:
                for _ in range(100):
                    if socket_path.exists():
                        break
                    if process.poll() is not None:
                        self.fail(gjs_process_failure(
                            process, stderr_capture,
                            "service exited before creating its socket"))
                    time.sleep(0.05)
                self.assertTrue(
                    socket_path.exists(),
                    gjs_process_failure(
                        process, stderr_capture,
                        "service did not create its socket"),
                )
                # The socket is created before the first refresh.  Wait for
                # the bounded helper timeout, then inspect the resulting
                # state rather than the initial state served by the nested
                # helper loop.
                time.sleep(6)
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                    client.settimeout(8)
                    client.connect(str(socket_path))
                    client.sendall(b'{"command":"get_state"}\n')
                    self.assertEqual(
                        client.recv(4096),
                        b'{"ok":true,"state":{"status":"no-credentials",'
                        b'"lastUpdated":null,"stale":true,'
                        b'"error":"credentials-unavailable","data":null}}\n',
                    )
            finally:
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=5)
                close_process_stderr(process, stderr_capture)
                self._stop_secret_service_bus(owner, daemon_pid)

    def test_service_retries_saved_credential_after_startup_keyring_delay(self):
        gjs = shutil.which("gjs")
        if not gjs:
            self.skipTest("gjs is required")

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            attempts_path = root / "secret-tool-attempts"
            helper = (
                "#!/bin/sh\n"
                f"attempts={attempts_path}\n"
                "count=0\n"
                "[ -f \"$attempts\" ] && count=$(cat \"$attempts\")\n"
                "count=$((count + 1))\n"
                "printf '%s' \"$count\" > \"$attempts\"\n"
                "[ \"$count\" -eq 1 ] && exit 1\n"
                "printf 'synthetic-access-token'\n"
            )
            environment, _runtime = self._service_environment(root, helper)
            address, owner, daemon_pid = self._start_secret_service_bus()
            environment["DBUS_SESSION_BUS_ADDRESS"] = address
            process = subprocess.Popen(
                [gjs, str(ROOT / "service/main.js")],
                cwd=ROOT,
                env=environment,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            stderr_capture = BoundedStderr(process.stderr)
            try:
                for _ in range(140):
                    if attempts_path.exists() and int(
                            attempts_path.read_text(encoding="ascii")) >= 2:
                        break
                    if process.poll() is not None:
                        self.fail(gjs_process_failure(
                            process, stderr_capture,
                            "service exited while retrying saved credentials"))
                    time.sleep(0.05)
                self.assertTrue(attempts_path.exists())
                self.assertGreaterEqual(
                    int(attempts_path.read_text(encoding="ascii")), 2,
                    "service did not retry the saved credential after startup",
                )
            finally:
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=5)
                close_process_stderr(process, stderr_capture)
                self._stop_secret_service_bus(owner, daemon_pid)

    def test_subprocess_output_limit_stops_streaming_helper(self):
        gjs = shutil.which("gjs")
        if not gjs:
            self.skipTest("gjs is required")

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            helper = root / "large-output"
            helper.write_text(
                "#!/bin/sh\nhead -c 1000000 /dev/zero\n",
                encoding="utf-8",
            )
            helper.chmod(0o700)
            source = (
                "imports.searchPath.unshift(ARGV[0]);"
                "const launcher = imports.browser_launcher;"
                "print(JSON.stringify(launcher.runProcess("
                "[ARGV[1]], 1000, true, 100)));"
            )
            result = run_gjs(
                [gjs, "-c", source, str(ROOT / "service"), str(helper)],
                cwd=ROOT,
                timeout=5,
            )
            self.assertEqual(result.returncode, 0, "GJS invocation failed")
            self.assertEqual(
                json.loads(result.stdout),
                {
                    "ok": False,
                    "output": None,
                    "timedOut": False,
                    "outputTooLarge": True,
                },
            )

    def test_process_group_cleanup_kills_reparented_background_child(self):
        gjs = shutil.which("gjs")
        if not gjs:
            self.skipTest("gjs is required")

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            pid_path = root / "child.pid"
            helper = root / "background-child"
            helper.write_text(
                f"#!/bin/sh\nsleep 30 &\necho $! > {pid_path}\nexit 0\n",
                encoding="utf-8",
            )
            helper.chmod(0o700)
            source = (
                "imports.searchPath.unshift(ARGV[0]);"
                "const launcher = imports.browser_launcher;"
                "print(JSON.stringify(launcher.runProcess("
                "[ARGV[1]], 1000, false)));"
            )
            result = run_gjs(
                [gjs, "-c", source, str(ROOT / "service"), str(helper)],
                cwd=ROOT,
                timeout=5,
            )
            child_pid = None
            try:
                self.assertEqual(result.returncode, 0, "GJS invocation failed")
                self.assertEqual(json.loads(result.stdout)["ok"], True)
                for _ in range(20):
                    if pid_path.exists():
                        break
                    time.sleep(0.05)
                self.assertTrue(pid_path.exists())
                child_pid = int(pid_path.read_text(encoding="ascii"))
                for _ in range(20):
                    if not Path(f"/proc/{child_pid}").exists():
                        break
                    time.sleep(0.05)
                self.assertFalse(Path(f"/proc/{child_pid}").exists())
            finally:
                if child_pid is not None and Path(f"/proc/{child_pid}").exists():
                    os.kill(child_pid, signal.SIGKILL)

    def test_reauthentication_ack_precedes_slow_launcher_checks(self):
        gjs = shutil.which("gjs")
        if not gjs:
            self.skipTest("gjs is required")

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            home = root / "home"
            home.mkdir(mode=0o700)
            runtime = root / "runtime"
            runtime.mkdir(mode=0o700)
            state = root / "state"
            state.mkdir(mode=0o700)
            binary = root / "bin"
            binary.mkdir(mode=0o700)
            (binary / "secret-tool").write_text(
                "#!/bin/sh\nexit 1\n", encoding="utf-8")
            (binary / "secret-tool").chmod(0o700)
            brave = binary / "brave"
            brave.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            brave.chmod(0o700)
            launcher_started = root / "launcher-started"
            systemd_run = binary / "systemd-run"
            systemd_run.write_text(
                f"#!/bin/sh\ntouch {launcher_started}\nexec sleep 30\n",
                encoding="utf-8")
            systemd_run.chmod(0o700)
            profile = home / ".config/widget-usage/profiles/brave"
            profile.mkdir(mode=0o700, parents=True)
            config_dir = home / ".config/widget-usage"
            config_dir.mkdir(mode=0o700, exist_ok=True)
            config = config_dir / "config.json"
            config.write_text(
                json.dumps({
                    "browserExecutable": str(brave),
                    "profileDirectory": str(profile),
                }),
                encoding="utf-8",
            )
            config.chmod(0o600)
            environment = os.environ.copy()
            environment.update({
                "HOME": str(home),
                "PATH": f"{binary}:/usr/bin:/bin",
                "XDG_CONFIG_HOME": str(root / "config"),
                "XDG_RUNTIME_DIR": str(runtime),
                "XDG_STATE_HOME": str(state),
            })
            process = subprocess.Popen(
                [gjs, str(ROOT / "service/main.js")],
                cwd=ROOT,
                env=environment,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            stderr_capture = BoundedStderr(process.stderr)
            socket_path = runtime / "widget-usage" / "widget-usage.sock"
            try:
                for _ in range(100):
                    if socket_path.exists():
                        break
                    if process.poll() is not None:
                        self.fail(gjs_process_failure(
                            process, stderr_capture,
                            "service exited before creating its socket"))
                    time.sleep(0.05)
                self.assertTrue(
                    socket_path.exists(),
                    gjs_process_failure(
                        process, stderr_capture,
                        "service did not create its socket"),
                )
                started = time.monotonic()
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                    client.settimeout(3)
                    client.connect(str(socket_path))
                    client.sendall(b'{"command":"reauthenticate"}\n')
                    response = client.recv(4096)
                elapsed = time.monotonic() - started
                self.assertLess(elapsed, 2)
                self.assertEqual(
                    response,
                    b'{"ok":true,"state":'
                    b'{"status":"manual-reauthentication-started"}}\n',
                )
                for _ in range(100):
                    if launcher_started.exists():
                        break
                    if process.poll() is not None:
                        self.fail(gjs_process_failure(
                            process, stderr_capture,
                            "service exited before starting launcher"))
                    time.sleep(0.01)
                self.assertTrue(launcher_started.exists())
            finally:
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=5)
                close_process_stderr(process, stderr_capture)

    def test_sensitive_data_and_resource_boundaries_are_explicit(self):
        policy = (ROOT / "service/policy.js").read_text(encoding="utf-8")
        service = (ROOT / "service/main.js").read_text(encoding="utf-8")
        launcher = (
            ROOT / "service/browser_launcher.js"
        ).read_text(encoding="utf-8")
        extension = (ROOT / "extension/extension.js").read_text(encoding="utf-8")
        background = (
            ROOT / "browser-extension/background.js"
        ).read_text(encoding="utf-8")
        content = (
            ROOT / "browser-extension/content.js"
        ).read_text(encoding="utf-8")
        host = (
            ROOT / "native-host/widget-usage-host.py"
        ).read_text(encoding="utf-8")

        self.assertIn("FORBIDDEN_FIELDS", policy)
        self.assertIn("publicState", policy)
        self.assertIn("MAX_RESPONSE_BYTES", policy)
        self.assertIn("MAX_IPC_FRAME_BYTES", policy)
        self.assertIn("fitsIpcFrame", policy)
        self.assertIn("RefreshGate", policy)
        self.assertIn("request.request_headers.remove('Authorization')", service)
        self.assertIn("SECRET_TOOL_TIMEOUT_MILLISECONDS", service)
        self.assertIn("BrowserLauncher.runProcess", service)
        self.assertIn("read_bytes_async", service)
        self.assertIn("send_async", service)
        self.assertIn("HTTP_REQUEST_TIMEOUT_MILLISECONDS", service)
        self.assertIn("Policy.MAX_RESPONSE_BYTES - total + 1", service)
        self.assertIn("MAX_IPC_FRAME_BYTES", service)
        self.assertNotIn("read_line_async", service)
        self.assertIn("session.abort()", service)
        self.assertIn("activeConnections", service)
        self.assertIn("GLibUnix.signal_add", service)
        self.assertIn("GLibUnix.signal_add_full", service)
        self.assertIn("GLib.unix_signal_add", service)
        self.assertIn("GLib.unix_signal_add_full", service)
        self.assertIn("listener.close()", service)
        self.assertIn("cancelSchedule()", service)
        self.assertIn("GLib.source_remove(timeoutId)", launcher)
        self.assertIn("process.force_exit()", launcher)
        self.assertIn("process.wait(null)", launcher)
        self.assertIn("outputTooLarge", launcher)
        self.assertIn("read_bytes_async", launcher)
        self.assertIn("hasConfiguredBrowser", launcher)
        self.assertIn("setsid", launcher)
        self.assertIn("killProcessGroup", launcher)
        self.assertNotIn("processChildren", launcher)
        self.assertNotIn("processTree", launcher)
        self.assertIn("this._pendingRequests", extension)
        self.assertIn("this._signalConnections", extension)
        self.assertIn("object.disconnect(signalId)", extension)
        self.assertIn("GLib.source_remove(this._timerId)", extension)
        self.assertIn("_cancelReauthenticationWindowCheck()", extension)
        self.assertIn("this._closeRequest(operation)", extension)
        self.assertIn("operation.cancellable.cancel()", extension)
        self.assertIn("operation.connection.close(null)", extension)
        self.assertIn("clearTimeout(timeoutId)", background)
        self.assertIn("MAX_SESSION_RESPONSE_BYTES", content)
        self.assertIn("AbortController", content)
        self.assertIn("SESSION_FETCH_TIMEOUT_MILLISECONDS", content)
        self.assertIn("reader.cancel()", content)
        self.assertIn("read_bytes_async", extension)
        self.assertNotIn("read_line_async", extension)
        self.assertIn("glib.g_free.argtypes", host)
        self.assertIn("glib.g_free.restype", host)
        self.assertIn("token = None", host)

        # Implementation code must not have an ad-hoc logging channel that
        # could accidentally receive a token, cookie, or raw API response.
        for source in (service, extension, background, content):
            self.assertNotIn("console.", source)
        self.assertNotIn("print(", service)
        self.assertNotIn("print(", host)


if __name__ == "__main__":
    unittest.main()

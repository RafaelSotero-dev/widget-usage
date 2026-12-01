#!/usr/bin/env python3
import json
import os
import re
import shutil
import socket
import stat
import subprocess
import tempfile
import time
import unittest
import zipfile
import xml.etree.ElementTree as ET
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


def run(command, *, environment=None):
    return subprocess.run(
        command,
        cwd=ROOT,
        env=environment,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )


@unittest.skipIf(os.getuid() == 0, "installer deliberately rejects root")
class InstallRemovalTests(unittest.TestCase):
    def _make_command(self, directory, name, contents):
        path = directory / name
        path.write_text(contents, encoding="utf-8")
        path.chmod(0o755)
        return path

    def test_install_configure_bridge_and_remove_in_private_home(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            home = root / "home"
            home.mkdir(mode=0o700)
            bin_dir = root / "bin"
            bin_dir.mkdir(mode=0o700)
            log = root / "systemctl.log"
            self._make_command(
                bin_dir,
                "systemctl",
                '#!/bin/sh\nprintf "%s\\n" "$*" >> "$WIDGET_TEST_SYSTEMCTL_LOG"\n',
            )
            self._make_command(
                bin_dir,
                "secret-tool",
                "#!/bin/sh\ncat >/dev/null\n",
            )
            brave = root / "brave-browser"
            brave.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            brave.chmod(0o755)
            environment = os.environ.copy()
            environment.update({
                "HOME": str(home),
                "PATH": f"{bin_dir}:/usr/bin:/bin",
                "WIDGET_TEST_SYSTEMCTL_LOG": str(log),
                "XDG_CONFIG_HOME": str(root / "brave-config"),
                "XDG_RUNTIME_DIR": str(root / "runtime"),
                "XDG_STATE_HOME": str(root / "state"),
            })

            installed = run(["./scripts/install.sh"], environment=environment)
            self.assertEqual(installed.returncode, 0, installed.stderr)
            installed_files = [
                home / ".local/share/widget-usage/service/main.js",
                home / ".local/share/widget-usage/service/policy.js",
                home / ".local/share/widget-usage/native-host/widget-usage-host.py",
                home / ".local/share/gnome-shell/extensions/widget-usage@local/metadata.json",
                home / ".local/share/gnome-shell/extensions/widget-usage@local/presentation.js",
                home / ".local/share/gnome-shell/extensions/widget-usage@local/assets/widget-usage-symbolic.svg",
                home / ".config/systemd/user/widget-usage.service",
                home / ".local/bin/widget-usage-diagnose",
            ]
            for path in installed_files:
                self.assertTrue(path.is_file(), path)
            self.assertEqual(
                stat.S_IMODE(
                    (home / ".config/widget-usage").stat().st_mode),
                0o700,
            )

            # A second installation must replace files without accumulating
            # state or requiring any browser or credential access.
            installed_again = run(["./scripts/install.sh"], environment=environment)
            self.assertEqual(installed_again.returncode, 0, installed_again.stderr)

            configured = run(
                [
                    str(home / ".local/bin/widget-usage-configure-brave"),
                    str(brave),
                ],
                environment=environment,
            )
            self.assertEqual(configured.returncode, 0, configured.stderr)
            config = home / ".config/widget-usage/config.json"
            self.assertTrue(config.is_file())
            self.assertEqual(set(json.loads(config.read_text())), {
                "browserExecutable", "profileDirectory",
            })
            self.assertEqual(stat.S_IMODE(config.stat().st_mode), 0o600)
            profile = home / ".config/widget-usage/profiles/brave"
            extension = profile / "widget-usage-extension"
            self.assertTrue((extension / "manifest.json").is_file())
            manifest = (
                Path(environment["XDG_CONFIG_HOME"])
                / "BraveSoftware/Brave-Browser/NativeMessagingHosts"
                / "com.widget_usage.json"
            )
            self.assertTrue(manifest.is_file())
            self.assertEqual(stat.S_IMODE(manifest.stat().st_mode), 0o600)

            removed = run(["./scripts/uninstall.sh"], environment=environment)
            self.assertEqual(removed.returncode, 0, removed.stderr)
            self.assertFalse(
                (home / ".local/share/widget-usage").exists())
            self.assertFalse(
                (home / ".local/share/gnome-shell/extensions/widget-usage@local").exists())
            self.assertFalse(
                (home / ".config/systemd/user/widget-usage.service").exists())
            self.assertFalse(manifest.exists())
            self.assertTrue(config.is_file())
            self.assertTrue(profile.is_dir())
            self.assertNotIn("secret-tool", installed.stdout + installed.stderr)
            self.assertIn("daemon-reload", log.read_text(encoding="utf-8"))

    def test_flatpak_brave_uses_only_app_private_bridge_paths(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            home = root / "home"
            home.mkdir(mode=0o700)
            bin_dir = root / "bin"
            bin_dir.mkdir(mode=0o700)
            self._make_command(
                bin_dir,
                "systemctl",
                "#!/bin/sh\nexit 0\n",
            )
            self._make_command(
                bin_dir,
                "secret-tool",
                "#!/bin/sh\ncat >/dev/null\n",
            )
            self._make_command(
                bin_dir,
                "flatpak",
                "#!/bin/sh\n"
                "if [ \"${1-}\" = info ]; then exit 0; fi\n"
                "exit 0\n",
            )
            environment = os.environ.copy()
            environment.update({
                "HOME": str(home),
                "PATH": f"{bin_dir}:/usr/bin:/bin",
                "XDG_CONFIG_HOME": str(root / "brave-config"),
                "XDG_RUNTIME_DIR": str(root / "runtime"),
                "XDG_STATE_HOME": str(root / "state"),
            })

            installed = run(["./scripts/install.sh"], environment=environment)
            self.assertEqual(installed.returncode, 0, installed.stderr)
            configured = run(
                [str(home / ".local/bin/widget-usage-configure-brave")],
                environment=environment,
            )
            self.assertEqual(configured.returncode, 0, configured.stderr)

            config = json.loads(
                (home / ".config/widget-usage/config.json").read_text())
            self.assertEqual(config["browserExecutable"], str(bin_dir / "flatpak"))
            profile = (
                home
                / ".var/app/com.brave.Browser/config/widget-usage/profiles/brave"
            )
            extension = profile / "widget-usage-extension"
            self.assertTrue((extension / "manifest.json").is_file())
            manifest = (
                home
                / ".var/app/com.brave.Browser/config/BraveSoftware"
                / "Brave-Browser/NativeMessagingHosts/com.widget_usage.json"
            )
            self.assertTrue(manifest.is_file())
            self.assertEqual(stat.S_IMODE(manifest.stat().st_mode), 0o600)
            native_host = (
                home
                / ".var/app/com.brave.Browser/data/widget-usage/native-host"
                / "widget-usage-host.py"
            )
            self.assertTrue(native_host.is_file())
            self.assertEqual(stat.S_IMODE(native_host.stat().st_mode), 0o755)
            self.assertEqual(stat.S_IMODE(profile.stat().st_mode), 0o700)
            manifest_data = json.loads(manifest.read_text())
            self.assertEqual(manifest_data["path"], str(native_host))
            self.assertFalse(
                (home / ".config/BraveSoftware").exists())

            removed = run(["./scripts/uninstall.sh"], environment=environment)
            self.assertEqual(removed.returncode, 0, removed.stderr)
            self.assertFalse(manifest.exists())
            self.assertFalse(native_host.exists())
            self.assertTrue(profile.is_dir())


class StaticValidationTests(unittest.TestCase):
    def test_service_ipc_returns_safe_reauthentication_error(self):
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
            bin_dir = root / "bin"
            bin_dir.mkdir(mode=0o700)
            secret_tool = bin_dir / "secret-tool"
            secret_tool.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
            secret_tool.chmod(0o755)

            environment = os.environ.copy()
            environment.update({
                "HOME": str(home),
                "PATH": f"{bin_dir}:/usr/bin:/bin",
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
            socket_path = runtime / "widget-usage/widget-usage.sock"
            try:
                for _ in range(60):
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
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
                    connection.settimeout(3)
                    connection.connect(str(socket_path))
                    connection.sendall(b'{"command":"reauthenticate"}\n')
                    response = b""
                    while not response.endswith(b"\n"):
                        response += connection.recv(4096)
                self.assertEqual(
                    json.loads(response.decode("utf-8")),
                    {"ok": False, "error": "browser-not-configured"},
                )
            finally:
                process.terminate()
                process.wait(timeout=5)
                close_process_stderr(process, stderr_capture)

    def test_flatpak_launcher_uses_fixed_app_and_url(self):
        gjs = shutil.which("gjs")
        if not gjs:
            self.skipTest("gjs is required")
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            home = root / "home"
            home.mkdir(mode=0o700)
            bin_dir = root / "bin"
            bin_dir.mkdir(mode=0o700)
            arguments = root / "flatpak-arguments"
            flatpak = bin_dir / "flatpak"
            flatpak.write_text(
                "#!/bin/sh\n"
                "if [ \"${1-}\" = info ]; then exit 0; fi\n"
                "exit 99\n",
                encoding="utf-8",
            )
            flatpak.chmod(0o755)
            systemd_run = bin_dir / "systemd-run"
            systemd_run.write_text(
                "#!/bin/sh\n"
                "if [ \"${WIDGET_TEST_SYSTEMD_FAIL-}\" = 1 ]; then exit 7; fi\n"
                "printf '%s\\n' \"$@\" > \"$WIDGET_TEST_FLATPAK_ARGS\"\n",
                encoding="utf-8",
            )
            systemd_run.chmod(0o755)
            profile = (
                home
                / ".var/app/com.brave.Browser/config/widget-usage/profiles/brave"
            )
            profile.mkdir(mode=0o700, parents=True)
            config_dir = home / ".config/widget-usage"
            config_dir.mkdir(mode=0o700, parents=True)
            config = config_dir / "config.json"
            config.write_text(json.dumps({
                "browserExecutable": str(flatpak),
                "profileDirectory": str(profile),
            }), encoding="utf-8")
            config.chmod(0o600)
            environment = os.environ.copy()
            environment.update({
                "HOME": str(home),
                "PATH": f"{bin_dir}:/usr/bin:/bin",
                "WIDGET_TEST_FLATPAK_ARGS": str(arguments),
            })
            source = (
                "imports.searchPath.unshift(ARGV[0]);"
                "const launcher = imports.browser_launcher;"
                "print(JSON.stringify(launcher.launch()));"
            )
            result = run_gjs(
                [gjs, "-c", source, str(ROOT / "service")],
                env=environment,
            )
            self.assertEqual(result.returncode, 0, "GJS invocation failed")
            self.assertEqual(json.loads(result.stdout), {"ok": True})
            launch_arguments = arguments.read_text(
                encoding="utf-8").splitlines()
            self.assertIn("--user", launch_arguments)
            self.assertIn("--collect", launch_arguments)
            self.assertIn("--service-type=exec", launch_arguments)
            self.assertIn("--", launch_arguments)
            command_start = launch_arguments.index("--") + 1
            self.assertEqual(
                launch_arguments[command_start:],
                [
                    str(flatpak),
                    "run",
                    "com.brave.Browser",
                    f"--user-data-dir={profile}",
                    "https://chatgpt.com/",
                ],
            )
            self.assertFalse("--new-window" in launch_arguments)
            unit_arguments = [
                argument for argument in launch_arguments
                if argument.startswith("--unit=")
            ]
            self.assertEqual(len(unit_arguments), 1)
            self.assertTrue(
                unit_arguments[0].startswith(
                    "--unit=widget-usage-brave-reauth-"))
            environment["WIDGET_TEST_SYSTEMD_FAIL"] = "1"
            failed = run_gjs(
                [gjs, "-c", source, str(ROOT / "service")],
                env=environment,
            )
            self.assertEqual(failed.returncode, 0, "GJS invocation failed")
            self.assertEqual(
                json.loads(failed.stdout),
                {"ok": False, "error": "browser-launch-failed"},
            )
            # A Flatpak selection must not require or create the native Brave
            # profile tree; all profile state stays in the app's private area.
            self.assertFalse(
                (home / ".config/widget-usage/profiles").exists())

    def test_launcher_coalesces_concurrent_same_profile_requests(self):
        gjs = shutil.which("gjs")
        if not gjs:
            self.skipTest("gjs is required")
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            home = root / "home"
            home.mkdir(mode=0o700)
            bin_dir = root / "bin"
            bin_dir.mkdir(mode=0o700)
            launches = root / "launches"
            flatpak = bin_dir / "flatpak"
            flatpak.write_text(
                "#!/bin/sh\n"
                "if [ \"${1-}\" = info ]; then exit 0; fi\n"
                "exit 99\n",
                encoding="utf-8",
            )
            flatpak.chmod(0o755)
            systemd_run = bin_dir / "systemd-run"
            systemd_run.write_text(
                "#!/bin/sh\n"
                "printf '%s\\n' \"$@\" >> \"$WIDGET_TEST_LAUNCHES\"\n"
                "sleep 0.4\n",
                encoding="utf-8",
            )
            systemd_run.chmod(0o755)
            profile = (
                home
                / ".var/app/com.brave.Browser/config/widget-usage/profiles/brave"
            )
            profile.mkdir(mode=0o700, parents=True)
            config_dir = home / ".config/widget-usage"
            config_dir.mkdir(mode=0o700, parents=True)
            config = config_dir / "config.json"
            config.write_text(json.dumps({
                "browserExecutable": str(flatpak),
                "profileDirectory": str(profile),
            }), encoding="utf-8")
            config.chmod(0o600)
            environment = os.environ.copy()
            environment.update({
                "HOME": str(home),
                "PATH": f"{bin_dir}:/usr/bin:/bin",
                "WIDGET_TEST_LAUNCHES": str(launches),
            })
            source = (
                "imports.searchPath.unshift(ARGV[0]);"
                "const launcher = imports.browser_launcher;"
                "print(JSON.stringify(launcher.launch()));"
            )
            first = subprocess.Popen(
                [gjs, "-c", source, str(ROOT / "service")],
                env=environment,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            first_stderr_capture = BoundedStderr(first.stderr)
            second = subprocess.Popen(
                [gjs, "-c", source, str(ROOT / "service")],
                env=environment,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            second_stderr_capture = BoundedStderr(second.stderr)
            try:
                first.wait(timeout=5)
                second.wait(timeout=5)
                first_stdout = first.stdout.read().decode("utf-8")
                second_stdout = second.stdout.read().decode("utf-8")
                first_stderr_capture.finish()
                second_stderr_capture.finish()
            finally:
                if first.poll() is None:
                    first.kill()
                    first.wait(timeout=5)
                if second.poll() is None:
                    second.kill()
                    second.wait(timeout=5)
                close_process_stderr(first, first_stderr_capture)
                close_process_stderr(second, second_stderr_capture)
                if first.stdout is not None:
                    first.stdout.close()
                if second.stdout is not None:
                    second.stdout.close()
            self.assertEqual(first.returncode, 0, "GJS invocation failed")
            self.assertEqual(second.returncode, 0, "GJS invocation failed")
            self.assertEqual(json.loads(first_stdout)["ok"], True)
            self.assertEqual(json.loads(second_stdout)["ok"], True)
            launch_lines = launches.read_text(encoding="utf-8").splitlines()
            self.assertEqual(launch_lines.count("--user"), 1)

    def test_gnome_indicator_uses_centered_popup_anchor_and_reports_action_errors(self):
        source = (ROOT / "extension/extension.js").read_text(encoding="utf-8")
        self.assertIn(
            "new PanelMenu.Button(0.5, 'Widget Usage', false)",
            source,
        )
        self.assertIn("new St.Icon", source)
        self.assertIn("Gio.icon_new_for_string(PANEL_INDICATOR_ICON_PATH)", source)
        self.assertIn("icon_size: PANEL_ICON_SIZE", source)
        self.assertIn("style_class: 'system-status-icon'", source)
        self.assertIn("widget-usage-symbolic.svg", source)
        self.assertIn("this._indicator.accessible_name = 'Widget Usage'", source)
        self.assertIn(
            "this._indicator.add_style_class_name('widget-usage-panel-button')",
            source,
        )
        self.assertNotIn("background-color", source)
        self.assertNotIn("Usage ⚠", source)
        self.assertIn("reply.ok", source)
        self.assertIn("browser-not-configured", source)
        self.assertIn("Main.notify", source)
        self.assertIn("Shell.AppSystem", source)
        self.assertIn("Main.activateWindow", source)
        self.assertIn("browser-window-not-found", source)
        self.assertIn("Reauthentication window active", source)
        self.assertIn("_mostRecentBraveWindow", source)
        self.assertIn("_reauthenticationInFlight", source)
        self.assertNotIn("The dedicated Brave profile was opened", source)

    def test_panel_icon_is_a_theme_adaptive_symbolic_svg(self):
        icon_path = ROOT / "extension/assets/widget-usage-symbolic.svg"
        contents = icon_path.read_text(encoding="utf-8")
        root = ET.fromstring(contents)
        self.assertEqual(root.tag, "{http://www.w3.org/2000/svg}svg")
        self.assertEqual(root.attrib["viewBox"], "0 0 16 16")
        paths = root.findall("{http://www.w3.org/2000/svg}path")
        self.assertEqual(len(paths), 2)
        self.assertTrue(all(path.attrib.get("fill") == "currentColor" for path in paths))
        self.assertNotIn("<style", contents)
        self.assertNotIn("background", contents.lower())

    def test_panel_geometry_override_does_not_impose_a_theme(self):
        stylesheet = (ROOT / "extension/stylesheet.css").read_text(encoding="utf-8")
        self.assertIn(".panel-button.widget-usage-panel-button", stylesheet)
        self.assertIn("-natural-hpadding: 3px", stylesheet)
        self.assertIn("-minimum-hpadding: 3px", stylesheet)
        declarations = re.sub(r"/\*.*?\*/", "", stylesheet, flags=re.DOTALL)
        for forbidden in ("color:", "background", "border", "box-shadow"):
            self.assertNotIn(forbidden, declarations)

    def test_browser_bridge_reports_bounded_manual_transfer_feedback(self):
        background = (ROOT / "browser-extension/background.js").read_text(
            encoding="utf-8")
        content = (ROOT / "browser-extension/content.js").read_text(
            encoding="utf-8")
        self.assertIn("bridge-not-loaded", background)
        self.assertIn("native-host-not-found", background)
        self.assertIn("transfer-failed", background)
        self.assertIn("refresh-failed", background)
        self.assertIn("token transferred", background)
        self.assertIn("Widget Usage token bridge", background)
        self.assertIn("session-unavailable", content)
        self.assertIn("chrome.runtime.sendMessage", content)
        self.assertNotIn("console.", background + content)

    def test_shell_scripts_have_valid_syntax(self):
        result = run([
            "sh", "-n",
            "scripts/install.sh",
            "scripts/uninstall.sh",
            "scripts/diagnose.sh",
            "scripts/configure-brave.sh",
            "scripts/install-browser-bridge.sh",
            "scripts/package-extension.sh",
        ])
        self.assertEqual(result.returncode, 0, "shell script validation failed")

    def test_declared_gnome_shell_versions_are_supported(self):
        metadata = json.loads(
            (ROOT / "extension/metadata.json").read_text(encoding="utf-8"))
        versions = metadata.get("shell-version")
        self.assertEqual(metadata.get("uuid"), "widget-usage@local")
        self.assertIsInstance(versions, list)
        self.assertEqual(len(versions), len(set(versions)))
        self.assertTrue(set(versions).issubset({"45", "46", "47", "51"}))
        self.assertTrue({"45", "46", "47", "51"}.issubset(set(versions)))

    def test_service_waits_for_secret_service_before_reading_credentials(self):
        source = (ROOT / "service/main.js").read_text(encoding="utf-8")
        self.assertIn("const SECRET_SERVICE_NAME = 'org.freedesktop.secrets'", source)
        self.assertIn("Gio.bus_watch_name(", source)
        self.assertIn("Gio.BusNameWatcherFlags.AUTO_START", source)
        self.assertIn("if (stopping || !session || !secretServiceAvailable)", source)
        self.assertIn("watchSecretService();", source)

    def test_gnome_extension_can_be_packed(self):
        packer = shutil.which("gnome-extensions")
        if not packer:
            self.skipTest("gnome-extensions is required")
        with tempfile.TemporaryDirectory() as temporary:
            result = subprocess.run(
                [
                    packer, "pack", "--force", "-o", temporary,
                    "--extra-source", str(ROOT / "extension/presentation.js"),
                    str(ROOT / "extension"),
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
            package = Path(temporary) / "widget-usage@local.shell-extension.zip"
            self.assertTrue(package.is_file())
            with zipfile.ZipFile(package) as archive:
                self.assertEqual(
                    set(archive.namelist()),
                    {
                        "metadata.json",
                        "extension.js",
                        "presentation.js",
                        "stylesheet.css",
                    },
                )
                packaged_metadata = json.loads(
                    archive.read("metadata.json").decode("utf-8"))
                self.assertIn("51", packaged_metadata.get("shell-version", []))

    def test_extension_package_includes_panel_icon_asset(self):
        with tempfile.TemporaryDirectory() as temporary:
            result = run(["./scripts/package-extension.sh", temporary])
            self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
            package = Path(temporary) / "widget-usage@local.shell-extension.zip"
            self.assertTrue(package.is_file())
            with zipfile.ZipFile(package) as archive:
                self.assertEqual(
                    set(archive.namelist()),
                    {
                        "metadata.json",
                        "extension.js",
                        "presentation.js",
                        "stylesheet.css",
                        "assets/widget-usage-symbolic.svg",
                        "LICENSE",
                    },
                )
                self.assertEqual(
                    archive.read("assets/widget-usage-symbolic.svg"),
                    (ROOT / "extension/assets/widget-usage-symbolic.svg").read_bytes(),
                )
                self.assertEqual(
                    archive.read("LICENSE"),
                    (ROOT / "LICENSE").read_bytes(),
                )

    def test_repository_license_is_mit_with_current_copyright(self):
        license_text = (ROOT / "LICENSE").read_text(encoding="utf-8")
        self.assertIn("MIT License", license_text)
        self.assertIn("Copyright (c) 2026 Rafael Sotero", license_text)
        self.assertIn("THE SOFTWARE IS PROVIDED", license_text)

    def test_systemd_unit_is_accepted_when_gjs_is_available(self):
        analyzer = shutil.which("systemd-analyze")
        gjs = shutil.which("gjs")
        if not analyzer or not gjs:
            self.skipTest("systemd-analyze and gjs are required")
        result = subprocess.run(
            [analyzer, "verify", str(ROOT / "systemd/widget-usage.service")],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr or result.stdout)

    def test_systemd_unit_follows_the_graphical_session(self):
        source = (ROOT / "systemd/widget-usage.service").read_text(
            encoding="utf-8")
        self.assertIn("PartOf=graphical-session.target", source)
        self.assertIn("WantedBy=graphical-session.target", source)
        self.assertIn("enable --now", (ROOT / "scripts/install.sh").read_text(
            encoding="utf-8"))

    def test_gjs_sources_parse_without_starting_the_service(self):
        gjs = shutil.which("gjs")
        if not gjs:
            self.skipTest("gjs is required")
        checker = r"""
const GLib = imports.gi.GLib;
const ByteArray = imports.byteArray;
for (const path of ARGV) {
    const [, bytes] = GLib.file_get_contents(path);
    let source = ByteArray.toString(bytes);
    if (source.startsWith('#!'))
        source = source.slice(source.indexOf('\n') + 1);
    new Function(source);
}
print('syntax-ok');
"""
        result = run_gjs(
            [gjs, "-c", checker, str(ROOT / "service/main.js"),
             str(ROOT / "service/policy.js"),
             str(ROOT / "service/browser_launcher.js")],
        )
        self.assertEqual(result.returncode, 0, "GJS invocation failed")


if __name__ == "__main__":
    unittest.main()

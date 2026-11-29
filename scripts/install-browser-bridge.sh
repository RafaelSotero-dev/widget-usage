#!/bin/sh
set -eu

if [ "$(id -u)" -eq 0 ]; then
    printf '%s\n' 'Run this command as the desktop user, not as root.' >&2
    exit 1
fi

if [ -z "${HOME:-}" ]; then
    printf '%s\n' 'HOME is required.' >&2
    exit 1
fi

case "$HOME" in
    /*) ;;
    *)
        printf '%s\n' 'HOME must be an absolute path.' >&2
        exit 1
        ;;
esac

root_dir="$HOME/.local/share/widget-usage"
config_path="$HOME/.config/widget-usage/config.json"
extension_source="$root_dir/browser-extension"
host_path="$root_dir/native-host/widget-usage-host.py"

exec python3 - "$config_path" "$extension_source" "$host_path" <<'PY'
import base64
import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
from pathlib import Path


HOST_NAME = "com.widget_usage"
FLATPAK_APP_ID = "com.brave.Browser"
FLATPAK_EXECUTABLE_NAME = "flatpak"
EXPECTED_KEYS = {"browserExecutable", "profileDirectory"}
EXTENSION_FILES = ("manifest.json", "background.js", "content.js", "README.md")
MAX_CONFIG_BYTES = 8192
MAX_FILE_BYTES = 128 * 1024
BRAVE_USER_DATA_DIRS = {
    "brave": "Brave-Browser",
    "brave-browser": "Brave-Browser",
    "brave-browser-stable": "Brave-Browser",
    "brave-browser-beta": "Brave-Browser-Beta",
    "brave-browser-nightly": "Brave-Browser-Nightly",
}


def reject_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError
        result[key] = value
    return result


def read_json(path, max_bytes):
    info = path.lstat()
    if (
        not stat.S_ISREG(info.st_mode)
        or stat.S_ISLNK(info.st_mode)
        or info.st_uid != os.getuid()
        or stat.S_IMODE(info.st_mode) & 0o077
        or info.st_size > max_bytes
    ):
        raise ValueError
    with path.open("rb") as source:
        return json.loads(
            source.read().decode("utf-8"),
            object_pairs_hook=reject_duplicate_keys,
        )


def ensure_private_directory(path):
    if path.exists():
        info = path.lstat()
        if (
            stat.S_ISLNK(info.st_mode)
            or not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.getuid()
        ):
            raise ValueError
    else:
        path.mkdir(mode=0o700, parents=True)
    path.chmod(0o700)


def validate_profile(config):
    if (
        not isinstance(config, dict)
        or set(config) != EXPECTED_KEYS
        or not isinstance(config["browserExecutable"], str)
        or not config["browserExecutable"].startswith("/")
        or len(config["browserExecutable"]) > 4096
        or any(ord(char) < 32 or ord(char) == 127 for char in config["browserExecutable"])
        or not isinstance(config["profileDirectory"], str)
        or not config["profileDirectory"].startswith("/")
        or len(config["profileDirectory"]) > 4096
        or any(ord(char) < 32 or ord(char) == 127 for char in config["profileDirectory"])
    ):
        raise ValueError

    if Path(config["browserExecutable"]).name == FLATPAK_EXECUTABLE_NAME:
        config_root = (
            Path.home()
            / ".var"
            / "app"
            / FLATPAK_APP_ID
            / "config"
            / "widget-usage"
            / "profiles"
        ).resolve()
    else:
        config_root = (Path.home() / ".config" / "widget-usage" / "profiles").resolve()
    profile = Path(config["profileDirectory"])
    if profile.resolve(strict=False).parent != config_root:
        raise ValueError
    info = profile.lstat()
    if (
        stat.S_ISLNK(info.st_mode)
        or not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.getuid()
        or stat.S_IMODE(info.st_mode) & 0o077
    ):
        raise ValueError
    return profile


def native_messaging_directory(browser_executable):
    browser_name = Path(browser_executable).name
    if browser_name == FLATPAK_EXECUTABLE_NAME:
        return (
            Path.home()
            / ".var"
            / "app"
            / FLATPAK_APP_ID
            / "config"
            / "BraveSoftware"
            / "Brave-Browser"
            / "NativeMessagingHosts"
        )
    data_directory = BRAVE_USER_DATA_DIRS.get(browser_name)
    if data_directory is None:
        raise ValueError

    xdg_config_home = os.environ.get("XDG_CONFIG_HOME")
    if not xdg_config_home or not os.path.isabs(xdg_config_home):
        xdg_config_home = str(Path.home() / ".config")
    return Path(xdg_config_home) / "BraveSoftware" / data_directory / "NativeMessagingHosts"


def native_host_target(browser_executable, source):
    if Path(browser_executable).name == FLATPAK_EXECUTABLE_NAME:
        return (
            Path.home()
            / ".var"
            / "app"
            / FLATPAK_APP_ID
            / "data"
            / "widget-usage"
            / "native-host"
            / source.name
        )
    return source


def flatpak_app_installed(executable):
    for scope in ("--user", "--system"):
        try:
            completed = subprocess.run(
                [str(executable), "info", scope, FLATPAK_APP_ID],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=10,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            continue
        if completed.returncode == 0:
            return True
    return False


def flatpak_executable_is_current(executable):
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        if not directory:
            directory = os.curdir
        candidate = Path(directory) / FLATPAK_EXECUTABLE_NAME
        try:
            info = candidate.lstat()
        except OSError:
            continue
        if (
            stat.S_ISREG(info.st_mode)
            and not stat.S_ISLNK(info.st_mode)
            and os.access(candidate, os.X_OK)
            and candidate.resolve() == executable.resolve()
        ):
            return True
    return False


def extension_id(manifest):
    if not isinstance(manifest, dict) or not isinstance(manifest.get("key"), str):
        raise ValueError
    try:
        public_key = base64.b64decode(manifest["key"], validate=True)
    except (ValueError, TypeError):
        raise ValueError from None
    digest = hashlib.sha256(public_key).digest()[:16]
    return "".join(
        chr(ord("a") + (byte >> 4)) + chr(ord("a") + (byte & 0x0F))
        for byte in digest
    )


def read_extension(source):
    if not source.is_dir() or source.is_symlink():
        raise ValueError
    files = {}
    for name in EXTENSION_FILES:
        path = source / name
        info = path.lstat()
        if (
            stat.S_ISLNK(info.st_mode)
            or not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_size > MAX_FILE_BYTES
        ):
            raise ValueError
        files[name] = path.read_bytes()
    manifest = json.loads(
        files["manifest.json"].decode("utf-8"),
        object_pairs_hook=reject_duplicate_keys,
    )
    if (
        manifest.get("manifest_version") != 3
        or manifest.get("name") != "Widget Usage token bridge"
        or manifest.get("permissions") != ["nativeMessaging"]
        or manifest.get("host_permissions") != ["https://chatgpt.com/*"]
        or extension_id(manifest) == ""
    ):
        raise ValueError
    return files, extension_id(manifest)


def atomic_write(path, data, mode):
    descriptor, temporary = tempfile.mkstemp(
        dir=str(path.parent), prefix=".widget-usage-", text=False
    )
    try:
        with os.fdopen(descriptor, "wb") as output:
            output.write(data)
            output.flush()
            os.fchmod(output.fileno(), mode)
        os.replace(temporary, path)
        os.chmod(path, mode)
    except Exception:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def main():
    config_path, source_path, host_path = map(Path, sys.argv[1:])
    config = read_json(config_path, MAX_CONFIG_BYTES)
    if (
        Path(config["browserExecutable"]).name == FLATPAK_EXECUTABLE_NAME
        and (
            not flatpak_executable_is_current(Path(config["browserExecutable"]))
            or not flatpak_app_installed(Path(config["browserExecutable"]))
        )
    ):
        raise ValueError
    profile = validate_profile(config)
    manifest_directory = native_messaging_directory(config["browserExecutable"])
    host_target = native_host_target(config["browserExecutable"], host_path)

    host_info = host_path.lstat()
    if (
        stat.S_ISLNK(host_info.st_mode)
        or not stat.S_ISREG(host_info.st_mode)
        or host_info.st_uid != os.getuid()
        or not stat.S_IMODE(host_info.st_mode) & 0o111
    ):
        raise ValueError

    extension_files, extension = read_extension(source_path)
    extension_target = profile / "widget-usage-extension"
    ensure_private_directory(extension_target)
    ensure_private_directory(manifest_directory)
    ensure_private_directory(host_target.parent)

    for name, contents in extension_files.items():
        atomic_write(extension_target / name, contents, 0o600)

    if host_target != host_path:
        atomic_write(host_target, host_path.read_bytes(), 0o755)

    native_manifest = {
        "name": HOST_NAME,
        "description": "Stores a manually transferred Widget Usage access token.",
        "path": str(host_target),
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{extension}/"],
    }
    atomic_write(
        manifest_directory / f"{HOST_NAME}.json",
        (json.dumps(native_manifest, separators=(",", ":")) + "\n").encode("utf-8"),
        0o600,
    )


try:
    main()
except Exception:
    print("Could not install the browser bridge.", file=sys.stderr)
    raise SystemExit(1)
else:
    print("Browser bridge installed in the dedicated profile.")
PY

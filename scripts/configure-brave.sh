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

if [ "$#" -gt 2 ]; then
    printf '%s\n' 'Usage: widget-usage-configure-brave [absolute-brave-path] [profile-directory]' >&2
    exit 1
fi

config_dir="$HOME/.config/widget-usage"
config_path="$config_dir/config.json"
profile_dir="$config_dir/profiles/brave"
flatpak_app_id="com.brave.Browser"

flatpak_executable=
if command -v flatpak >/dev/null 2>&1; then
    for flatpak_scope in --user --system; do
        if flatpak info "$flatpak_scope" "$flatpak_app_id" \
            >/dev/null 2>&1; then
            flatpak_executable=$(command -v flatpak)
            break
        fi
    done
fi

if [ "$#" -ge 1 ]; then
    browser_executable=$1
    case "$browser_executable" in
        */flatpak)
            if [ -z "$flatpak_executable" ]; then
                printf '%s\n' \
                    'Brave Flatpak com.brave.Browser was not found.' >&2
                exit 1
            fi
            profile_dir="$HOME/.var/app/$flatpak_app_id/config/widget-usage/profiles/brave"
            ;;
    esac
else
    browser_executable=
    for candidate in brave-browser brave brave-browser-stable; do
        candidate_path=$(command -v "$candidate" 2>/dev/null || true)
        if [ -n "$candidate_path" ]; then
            browser_executable=$candidate_path
            break
        fi
    done
    if [ -z "$browser_executable" ]; then
        if [ -n "$flatpak_executable" ]; then
            browser_executable=$flatpak_executable
            profile_dir="$HOME/.var/app/$flatpak_app_id/config/widget-usage/profiles/brave"
        else
            printf '%s\n' \
                'Brave was not found; install native Brave or pass its absolute executable path.' >&2
            exit 1
        fi
    fi
fi

if [ "$#" -eq 2 ]; then
    profile_dir=$2
fi

python3 - "$config_dir" "$config_path" "$browser_executable" "$profile_dir" <<'PY'
import json
import os
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

FLATPAK_APP_ID = "com.brave.Browser"
FLATPAK_EXECUTABLE_NAME = "flatpak"


def safe_absolute_path(value):
    return (
        isinstance(value, str)
        and 0 < len(value) <= 4096
        and os.path.isabs(value)
        and not any(ord(char) < 32 or ord(char) == 127 for char in value)
    )


def main():
    config_dir, config_path, executable, profile = sys.argv[1:]
    if not safe_absolute_path(executable) or not safe_absolute_path(profile):
        return 1

    executable_path = Path(executable)
    try:
        executable_stat = executable_path.lstat()
    except OSError:
        return 1
    if (
        not stat.S_ISREG(executable_stat.st_mode)
        or executable_path.is_symlink()
        or executable_path.name
        not in {
            "brave",
            "brave-browser",
            "brave-browser-beta",
            "brave-browser-nightly",
            "brave-browser-stable",
            FLATPAK_EXECUTABLE_NAME,
        }
        or not os.access(executable_path, os.X_OK)
        or executable_stat.st_mode & 0o022
    ):
        return 1
    if executable_path.name == FLATPAK_EXECUTABLE_NAME:
        installed_flatpak = shutil_which(FLATPAK_EXECUTABLE_NAME)
        if (
            installed_flatpak is None
            or Path(installed_flatpak).resolve() != executable_path.resolve()
            or not flatpak_app_installed(executable_path)
        ):
            return 1

    if executable_path.name == FLATPAK_EXECUTABLE_NAME:
        root = (
            Path.home()
            / ".var"
            / "app"
            / FLATPAK_APP_ID
            / "config"
            / "widget-usage"
            / "profiles"
        ).resolve()
    else:
        root = (Path(config_dir) / "profiles").resolve()
    profile_path = Path(profile)
    try:
        profile_resolved = profile_path.resolve(strict=False)
    except OSError:
        return 1
    if profile_resolved.parent != root:
        return 1

    try:
        Path(config_dir).mkdir(mode=0o700, parents=True, exist_ok=True)
        profiles_dir = root
        profiles_dir.mkdir(mode=0o700, exist_ok=True)
        if profile_path.exists() and profile_path.is_symlink():
            return 1
        profile_path.mkdir(mode=0o700, parents=True, exist_ok=True)
        profile_path.chmod(0o700)
        profiles_dir.chmod(0o700)

        payload = {
            "browserExecutable": str(executable_path),
            "profileDirectory": str(profile_resolved),
        }
        descriptor, temporary_path = tempfile.mkstemp(
            dir=config_dir, prefix=".config-", text=True
        )
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as output:
                json.dump(payload, output, separators=(",", ":"))
                output.write("\n")
                output.flush()
                os.fchmod(output.fileno(), 0o600)
            os.replace(temporary_path, config_path)
            os.chmod(config_path, 0o600)
        except Exception:
            try:
                os.unlink(temporary_path)
            except OSError:
                pass
            return 1
    except (OSError, ValueError):
        return 1

    return 0


def shutil_which(name):
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        if not directory:
            directory = os.curdir
        candidate = Path(directory) / name
        try:
            info = candidate.lstat()
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode) and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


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


if __name__ == "__main__":
    try:
        result = main()
    except Exception:
        result = 1
    if result:
        print("Could not write the Brave configuration.", file=sys.stderr)
    else:
        print("Dedicated Brave profile configured.")
    raise SystemExit(result)
PY

bridge_installer="$HOME/.local/bin/widget-usage-install-browser-bridge"
if [ ! -x "$bridge_installer" ]; then
    printf '%s\n' 'Install the Widget Usage files before configuring Brave.' >&2
    exit 1
fi
"$bridge_installer"

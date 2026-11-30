#!/bin/sh
set -eu

if [ "$(id -u)" -eq 0 ]; then
    printf '%s\n' 'Run this installer as the desktop user, not as root.' >&2
    exit 1
fi

if [ -z "${HOME:-}" ]; then
    printf '%s\n' 'HOME is required.' >&2
    exit 1
fi

for required_command in install systemctl gjs python3 secret-tool; do
    if ! command -v "$required_command" >/dev/null 2>&1; then
        printf 'Required command is missing: %s\n' "$required_command" >&2
        exit 1
    fi
done

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
project_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
service_dir="$HOME/.local/share/widget-usage/service"
host_dir="$HOME/.local/share/widget-usage/native-host"
browser_extension_dir="$HOME/.local/share/widget-usage/browser-extension"
extension_dir="$HOME/.local/share/gnome-shell/extensions/widget-usage@local"
unit_dir="$HOME/.config/systemd/user"
config_dir="$HOME/.config/widget-usage"
bin_dir="$HOME/.local/bin"
flatpak_app_id="com.brave.Browser"
flatpak_brave=0
if command -v flatpak >/dev/null 2>&1; then
    for flatpak_scope in --user --system; do
        if flatpak info "$flatpak_scope" "$flatpak_app_id" \
            >/dev/null 2>&1; then
            flatpak_brave=1
            break
        fi
    done
fi

install -d -m 700 "$service_dir" "$host_dir" "$browser_extension_dir" \
    "$unit_dir" "$config_dir"
install -d -m 755 "$extension_dir" "$extension_dir/assets" "$bin_dir"
if [ "$flatpak_brave" -eq 1 ]; then
    install -d -m 700 \
        "$HOME/.var/app/$flatpak_app_id/config/widget-usage" \
        "$HOME/.var/app/$flatpak_app_id/data/widget-usage"
fi
install -m 755 "$project_dir/service/main.js" \
    "$service_dir/main.js"
install -m 644 "$project_dir/service/policy.js" \
    "$service_dir/policy.js"
install -m 644 "$project_dir/service/browser_launcher.js" \
    "$service_dir/browser_launcher.js"
install -m 755 "$project_dir/native-host/widget-usage-host.py" \
    "$host_dir/widget-usage-host.py"
install -m 644 "$project_dir/browser-extension/manifest.json" \
    "$browser_extension_dir/manifest.json"
install -m 644 "$project_dir/browser-extension/background.js" \
    "$browser_extension_dir/background.js"
install -m 644 "$project_dir/browser-extension/content.js" \
    "$browser_extension_dir/content.js"
install -m 644 "$project_dir/browser-extension/README.md" \
    "$browser_extension_dir/README.md"
install -m 644 "$project_dir/systemd/widget-usage.service" \
    "$unit_dir/widget-usage.service"
install -m 644 "$project_dir/extension/extension.js" \
    "$extension_dir/extension.js"
install -m 644 "$project_dir/extension/presentation.js" \
    "$extension_dir/presentation.js"
install -m 644 "$project_dir/extension/stylesheet.css" \
    "$extension_dir/stylesheet.css"
install -m 644 "$project_dir/extension/assets/widget-usage-symbolic.svg" \
    "$extension_dir/assets/widget-usage-symbolic.svg"
install -m 644 "$project_dir/extension/metadata.json" \
    "$extension_dir/metadata.json"
install -m 755 "$project_dir/scripts/diagnose.sh" \
    "$bin_dir/widget-usage-diagnose"
install -m 755 "$project_dir/scripts/configure-brave.sh" \
    "$bin_dir/widget-usage-configure-brave"
install -m 755 "$project_dir/scripts/install-browser-bridge.sh" \
    "$bin_dir/widget-usage-install-browser-bridge"

systemctl --user daemon-reload
systemctl --user enable --now widget-usage.service
if ! systemctl --user is-active --quiet widget-usage.service; then
    printf '%s\n' \
        'The Widget Usage service could not be started in this user session.' >&2
    printf '%s\n' \
        'Run ~/.local/bin/widget-usage-diagnose; do not create the socket manually.' >&2
    exit 1
fi

printf '%s\n' 'Widget Usage service installed and enabled.'
printf '%s\n' 'GNOME extension files installed; enable widget-usage@local in GNOME Extensions.'
printf '%s\n' 'Diagnostic command: ~/.local/bin/widget-usage-diagnose'
printf '%s\n' 'Configure the dedicated Brave profile with: ~/.local/bin/widget-usage-configure-brave'
if [ "$flatpak_brave" -eq 1 ]; then
    printf '%s\n' \
        'Flatpak Brave detected; its bridge will stay inside the com.brave.Browser sandbox.'
fi
printf '%s\n' 'The browser bridge is installed after the dedicated profile is configured.'

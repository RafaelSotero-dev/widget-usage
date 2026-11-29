#!/bin/sh
set -eu

if [ "$(id -u)" -eq 0 ]; then
    printf '%s\n' 'Run this uninstaller as the desktop user, not as root.' >&2
    exit 1
fi

if [ -z "${HOME:-}" ]; then
    printf '%s\n' 'HOME is required.' >&2
    exit 1
fi

service_dir="$HOME/.local/share/widget-usage"
extension_dir="$HOME/.local/share/gnome-shell/extensions/widget-usage@local"
unit_path="$HOME/.config/systemd/user/widget-usage.service"
diagnostic_path="$HOME/.local/bin/widget-usage-diagnose"
configure_path="$HOME/.local/bin/widget-usage-configure-brave"
bridge_installer_path="$HOME/.local/bin/widget-usage-install-browser-bridge"
host_dir="$HOME/.local/share/widget-usage/native-host"
browser_extension_dir="$HOME/.local/share/widget-usage/browser-extension"
flatpak_app_id="com.brave.Browser"
flatpak_data_dir="$HOME/.var/app/$flatpak_app_id/data/widget-usage"
flatpak_host_dir="$flatpak_data_dir/native-host"
flatpak_config_dir="$HOME/.var/app/$flatpak_app_id/config"
state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/widget-usage"
runtime_dir="${XDG_RUNTIME_DIR:-}/widget-usage"
xdg_config_home="${XDG_CONFIG_HOME:-$HOME/.config}"
case "$xdg_config_home" in
    /*) ;;
    *) xdg_config_home="$HOME/.config" ;;
esac

if command -v systemctl >/dev/null 2>&1; then
    systemctl --user disable --now widget-usage.service >/dev/null 2>&1 || true
    systemctl --user daemon-reload >/dev/null 2>&1 || true
fi

if command -v gnome-extensions >/dev/null 2>&1; then
    gnome-extensions disable widget-usage@local >/dev/null 2>&1 || true
fi

rm -f "$unit_path"
rm -f "$diagnostic_path"
rm -f "$configure_path"
rm -f "$bridge_installer_path"
rm -f "$service_dir/service/main.js"
rm -f "$service_dir/service/policy.js"
rm -f "$service_dir/service/browser_launcher.js"
rm -f "$host_dir/widget-usage-host.py"
rm -f "$browser_extension_dir/manifest.json"
rm -f "$browser_extension_dir/background.js"
rm -f "$browser_extension_dir/content.js"
rm -f "$browser_extension_dir/README.md"
rm -f "$extension_dir/assets/widget-usage-symbolic.svg"
rm -f "$state_dir/state.json"
for brave_data_dir in Brave-Browser Brave-Browser-Beta Brave-Browser-Nightly; do
    rm -f "$xdg_config_home/BraveSoftware/$brave_data_dir/NativeMessagingHosts/com.widget_usage.json"
    rm -f "$flatpak_config_dir/BraveSoftware/$brave_data_dir/NativeMessagingHosts/com.widget_usage.json"
done
rm -f "$flatpak_host_dir/widget-usage-host.py"
rm -f "$flatpak_data_dir/widget-usage.sock"

if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
    rm -f "$runtime_dir/widget-usage.sock"
    rmdir "$runtime_dir" 2>/dev/null || true
fi

rm -rf "$extension_dir"
rmdir "$service_dir/service" 2>/dev/null || true
rmdir "$host_dir" 2>/dev/null || true
rmdir "$browser_extension_dir" 2>/dev/null || true
rmdir "$service_dir" 2>/dev/null || true
rmdir "$state_dir" 2>/dev/null || true
rmdir "$flatpak_host_dir" 2>/dev/null || true
rmdir "$flatpak_data_dir" 2>/dev/null || true

printf '%s\n' 'Widget Usage service, extension, cache, and local diagnostic removed.'
printf '%s\n' 'The GNOME Keyring credential and Brave configuration/profile were preserved; remove them separately if desired.'

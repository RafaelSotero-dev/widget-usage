import St from 'gi://St';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {formatUsageState} from './presentation.js';

const SOCKET_PATH = `${GLib.get_user_runtime_dir()}/widget-usage/widget-usage.sock`;
const PANEL_INDICATOR_ICON_PATH = Gio.File.new_for_uri(import.meta.url)
    .get_parent()
    .get_child('assets')
    .get_child('widget-usage-symbolic.svg')
    .get_path();
const PANEL_ICON_SIZE = 16;
const BRAVE_DESKTOP_IDS = [
    'com.brave.Browser.desktop',
    'brave-browser.desktop',
    'brave-browser-stable.desktop',
    'brave-browser-beta.desktop',
    'brave-browser-nightly.desktop',
    'brave.desktop',
];
const REAUTHENTICATION_WINDOW_CHECK_INTERVAL = 200;
const REAUTHENTICATION_WINDOW_CHECKS = 50;
const ACTION_ERRORS = {
    'browser-not-configured': 'Configure the dedicated Brave profile first',
    'profile-not-available': 'The dedicated Brave profile is not available',
    'browser-launch-failed': 'Could not open the dedicated Brave profile',
    'browser-launcher-unavailable':
        'The user-session launcher is unavailable; check systemd --user',
    'browser-launch-timeout':
        'The user-session launcher did not respond; check systemd --user',
    'browser-window-not-found':
        'No Brave window became available; check the dedicated profile and session',
    'service-unavailable': 'The Widget Usage service is unavailable',
    'invalid-response': 'The Widget Usage service returned an invalid response',
};

export default class WidgetUsageExtension {
    enable() {
        this._enabled = true;
        this._reauthenticationInFlight = false;
        // PanelMenu.Button's first argument is the PopupMenu arrow/source
        // alignment. GNOME Shell 51 uses 0.5 for the center of the source
        // actor; the menu remains anchored by PanelMenu.Button itself.
        this._indicator = new PanelMenu.Button(0.5, 'Widget Usage', false);
        // PanelMenu.Button supplies GNOME Shell's native panel-button styling.
        // Do not replace it with St.Button or add inline/CSS background styling:
        // the panel should have no persistent or application-owned background.
        this._indicator.accessible_name = 'Widget Usage';
        // Keep a compact hit area for this single, 16px status icon. The
        // extension stylesheet changes geometry only; Shell continues to
        // supply every visual state and color.
        this._indicator.add_style_class_name('widget-usage-panel-button');
        this._icon = new St.Icon({
            gicon: Gio.icon_new_for_string(PANEL_INDICATOR_ICON_PATH),
            icon_size: PANEL_ICON_SIZE,
            style_class: 'system-status-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._indicator.add_child(this._icon);
        this._status = new PopupMenu.PopupMenuItem('Connecting…', {reactive: false});
        this._indicator.menu.addMenuItem(this._status);
        this._summary = new PopupMenu.PopupMenuItem('No usage details available', {
            reactive: false,
        });
        this._indicator.menu.addMenuItem(this._summary);
        this._refresh = new PopupMenu.PopupMenuItem('Update now');
        this._refresh.connect('activate', () => this._request('refresh'));
        this._indicator.menu.addMenuItem(this._refresh);
        this._reauth = new PopupMenu.PopupMenuItem('Reauthenticate manually');
        this._reauth.connect('activate', () => {
            if (this._reauthenticationInFlight)
                return;
            this._reauthenticationInFlight = true;
            this._status.label.text = 'Opening reauthentication…';
            this._reauth.setSensitive(false);
            this._reauthWindowBaseline = new Set(
                [...this._braveWindows()].map(window =>
                    window.get_stable_sequence()));
            this._request('reauthenticate');
        });
        this._indicator.menu.addMenuItem(this._reauth);
        Main.panel.addToStatusArea('widget-usage', this._indicator);
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 120, () => {
            if (!this._indicator)
                return GLib.SOURCE_REMOVE;
            this._request('get_state');
            return GLib.SOURCE_CONTINUE;
        });
        this._request('get_state');
    }

    disable() {
        this._enabled = false;
        this._reauthenticationInFlight = false;
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        this._cancelReauthenticationWindowCheck();
        this._indicator?.destroy();
        this._indicator = null;
    }

    _notify(title, message) {
        if (typeof Main.notify === 'function')
            Main.notify(title, message);
    }

    _actionError(error) {
        return Object.prototype.hasOwnProperty.call(ACTION_ERRORS, error)
            ? ACTION_ERRORS[error]
            : ACTION_ERRORS['browser-launch-failed'];
    }

    _braveWindows() {
        const windows = new Set();
        try {
            const appSystem = Shell.AppSystem.get_default();
            for (const desktopId of BRAVE_DESKTOP_IDS) {
                const app = appSystem.lookup_app(desktopId);
                if (!app)
                    continue;
                for (const window of app.get_windows()) {
                    if (!window.skip_taskbar)
                        windows.add(window);
                }
            }
        } catch (_) {
            // A Shell API failure is reported by the confirmation timeout.
        }
        return windows;
    }

    _newBraveWindow(baseline) {
        let newest = null;
        for (const window of this._braveWindows()) {
            if (baseline.has(window.get_stable_sequence()))
                continue;
            if (!newest ||
                window.get_stable_sequence() > newest.get_stable_sequence()) {
                newest = window;
            }
        }
        return newest;
    }

    _mostRecentBraveWindow() {
        let newest = null;
        for (const window of this._braveWindows()) {
            if (!newest ||
                window.get_stable_sequence() > newest.get_stable_sequence()) {
                newest = window;
            }
        }
        return newest;
    }

    _cancelReauthenticationWindowCheck() {
        if (!this._reauthWindowTimer)
            return;
        GLib.source_remove(this._reauthWindowTimer);
        this._reauthWindowTimer = 0;
    }

    _confirmReauthenticationWindow() {
        this._cancelReauthenticationWindowCheck();
        const baseline = this._reauthWindowBaseline || new Set();
        this._reauthWindowBaseline = null;
        let checks = 0;
        this._reauthWindowTimer = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            REAUTHENTICATION_WINDOW_CHECK_INTERVAL,
            () => {
                if (!this._enabled) {
                    this._reauthWindowTimer = 0;
                    return GLib.SOURCE_REMOVE;
                }

                let window = this._newBraveWindow(baseline);
                // Brave reuses the existing instance for a matching
                // --user-data-dir when the new-window flag is absent. In that case
                // there is no new Shell window to discover, so after a short
                // grace period activate the most recent pre-existing Brave
                // window instead. A new window is always preferred.
                if (!window && baseline.size > 0 && checks >= 5)
                    window = this._mostRecentBraveWindow();
                if (window) {
                    this._reauthWindowTimer = 0;
                    try {
                        // GNOME Shell is the trusted compositor client here;
                        // this also activates the workspace on Wayland.
                        Main.activateWindow(window, global.get_current_time());
                        this._finishReauthentication();
                    } catch (_) {
                        this._finishReauthentication('browser-window-not-found');
                    }
                    return GLib.SOURCE_REMOVE;
                }

                checks++;
                if (checks >= REAUTHENTICATION_WINDOW_CHECKS) {
                    this._reauthWindowTimer = 0;
                    this._finishReauthentication('browser-window-not-found');
                    return GLib.SOURCE_REMOVE;
                }
                return GLib.SOURCE_CONTINUE;
            });
    }

    _finishReauthentication(error = null) {
        if (!this._reauth)
            return;
        this._cancelReauthenticationWindowCheck();
        this._reauthenticationInFlight = false;
        this._reauth.setSensitive(true);
        if (error) {
            const message = this._actionError(error);
            this._status.label.text = 'Reauthentication unavailable';
            this._notify('Widget Usage', message);
        } else {
            this._status.label.text = 'Reauthentication window active';
            this._notify('Widget Usage', 'The dedicated Brave profile is active');
        }
    }

    _handleRequestFailure(command, error) {
        const code = error || 'service-unavailable';
        if (command === 'reauthenticate') {
            this._finishReauthentication(code);
            return;
        }
        this._status.label.text = code === 'invalid-response'
            ? 'Invalid service response'
            : 'Service unavailable';
    }

    _request(command) {
        if (!this._enabled)
            return;
        const client = new Gio.SocketClient();
        client.connect_async(Gio.UnixSocketAddress.new(SOCKET_PATH), null,
            (_client, result) => {
                if (!this._enabled)
                    return;
                try {
                    const connection = client.connect_finish(result);
                    const output = connection.get_output_stream();
                    output.write_all(`${JSON.stringify({command})}\n`, null);
                    const input = new Gio.DataInputStream({base_stream: connection.get_input_stream()});
                    input.read_line_async(GLib.PRIORITY_DEFAULT, null, (_stream, readResult) => {
                        if (!this._enabled) {
                            connection.close(null);
                            return;
                        }
                        try {
                            const [line] = input.read_line_finish_utf8(readResult);
                            const reply = JSON.parse(line);
                            if (!reply || typeof reply !== 'object' ||
                                (reply.ok !== true && reply.ok !== false))
                                throw new Error('invalid-response');
                            if (reply.ok === false) {
                                this._handleRequestFailure(command, reply.error);
                            } else if (command === 'reauthenticate' &&
                                       reply.state?.status ===
                                       'manual-reauthentication-started') {
                                this._confirmReauthenticationWindow();
                            } else if (reply.state) {
                                this._showState(reply.state);
                            } else {
                                this._handleRequestFailure(command, 'invalid-response');
                            }
                        } catch (_) {
                            this._handleRequestFailure(command, 'invalid-response');
                        }
                        connection.close(null);
                    });
                } catch (_) {
                    this._handleRequestFailure(command, 'service-unavailable');
                }
            });
    }

    _showState(state) {
        if (!this._enabled || !state || typeof state.status !== 'string')
            return;
        const presentation = formatUsageState(state);
        this._status.label.text = presentation.statusText;
        this._summary.label.text = presentation.lines.join('\n');
    }
}

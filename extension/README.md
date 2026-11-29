# GNOME Shell extension

This is a minimal consumer of the local service. It never reads a token,
cookies, the Brave profile, or the cache. The **Reauthenticate manually** menu
item sends only the fixed `reauthenticate` IPC command to the service. Install
it under
`~/.local/share/gnome-shell/extensions/widget-usage@local/` and enable it with
GNOME Extensions after installing the service. The Chromium/Brave extension
and Native Messaging host are installed separately in the dedicated Brave
profile by `widget-usage-configure-brave`.

The declared GNOME Shell compatibility includes 45, 46, 47 and 51. The
extension was checked against GNOME Shell 51.1 using its current ES module,
panel menu, popup menu, GLib timer and Gio socket APIs.

The panel indicator uses the native `PanelMenu.Button` anchor with a centered
source alignment and a 16 px `St.Icon` loaded from
`assets/widget-usage-symbolic.svg`. The icon is a small pair of thick curved
arrows forming a cycle; its paths use `currentColor`, with no background,
application colors or CSS, so GNOME Shell can adapt it to the active theme.
The icon uses only GNOME Shell's built-in `system-status-icon` style and the
button's native `panel-button` styling; this extension supplies no CSS of its
own. `Widget Usage` remains the accessible name supplied to the button; the
popup retains the textual status, usage details and recovery actions, including
errors, rather than putting those messages in the panel.

Reauthentication reports launcher or service failures through the menu status
and a native Shell notification; it never displays paths, credentials, or raw
process errors. After the service accepts the launch, the extension activates
a new Brave window, or the existing dedicated window when Brave reuses the
matching profile instance, with `Main.activateWindow()`. It reports success
only after that Shell operation and reports an actionable timeout if no Brave
window appears.

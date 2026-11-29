# Chromium/Brave Native Messaging bridge

This Manifest V3 extension is intended only for the dedicated Brave
`--user-data-dir` created by Widget Usage. Its fixed ID is
`ipjlpgdkmejeppkbnaijbhkljpdolodj`.

It has `nativeMessaging` permission and access to
`https://chatgpt.com/*` only. The user must click the extension action while
the authenticated ChatGPT page is open. It then reads only the same-origin
`accessToken` field from `/api/auth/session` in memory and sends it to
`com.widget_usage`. It does not read or store cookies, use other origins,
write extension storage, or log the token.

Login completion alone intentionally does **not** transfer anything. The
action title gives bounded, non-secret feedback:

- `Widget Usage token bridge is not loaded on this page`: reload the dedicated
  ChatGPT tab and confirm the unpacked extension is loaded in `brave://extensions`;
- `... Native Messaging host was not found`: rerun the bridge installer,
  confirm the fixed extension ID, and restart Brave;
- `... transfer failed`: retry the action after checking the extension and
  host installation;
- `... could not refresh`: the host stored the credential but could not
  confirm the local service acknowledgement; check the Widget Usage service
  and retry;
- `... token transferred`: the local service should refresh shortly.

The extension never displays the token or raw browser/host errors. A user
must explicitly click the action again after a later manual login or session
renewal.

For native Brave, the installer copies these files to
`~/.config/widget-usage/profiles/brave/widget-usage-extension/` and generates
the Native Messaging manifest in Brave's default per-user discovery directory,
`~/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/` (with the
channel suffix for Beta/Nightly). For Flatpak `com.brave.Browser`, both the
unpacked extension and the discovery manifest are kept under the app's private
data (`~/.var/app/com.brave.Browser/config/`), and the host is copied to
`~/.var/app/com.brave.Browser/data/widget-usage/native-host/` so it executes
inside the sandbox. The Flatpak runtime's `libsecret` library stores the
secret through its existing Secret Service permission; no host-spawn or
additional filesystem permission is used. See `docs/installation.md` for the
manual **Load unpacked** step.

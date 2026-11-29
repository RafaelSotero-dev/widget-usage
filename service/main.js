#!/usr/bin/gjs

/*
 * Local usage service. Secrets are read from Secret Service only when a
 * request is made and are never written to logs, cache, or IPC responses.
 */
imports.gi.versions.Soup = '3.0';
const { Gio, GLib, Soup } = imports.gi;
imports.searchPath.unshift(
    GLib.path_get_dirname(imports.system.programInvocationName));
const Policy = imports.policy;
const BrowserLauncher = imports.browser_launcher;

const ENDPOINT = 'https://chatgpt.com/backend-api/wham/usage';
const INTERVAL_SECONDS = Policy.INTERVAL_SECONDS;
const SOCKET_NAME = 'widget-usage.sock';
const SECRET_ARGS = ['application', 'widget-usage', 'purpose', 'access-token'];
const LAUNCHER_ERRORS = new Set([
    'browser-not-configured',
    'profile-not-available',
    'browser-launch-failed',
    'browser-launcher-unavailable',
    'browser-launch-timeout',
]);

const runtimeDir = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'widget-usage']);
const stateDir = GLib.build_filenamev([GLib.get_user_state_dir(), 'widget-usage']);
const socketPaths = [
    GLib.build_filenamev([runtimeDir, SOCKET_NAME]),
];
try {
    if (BrowserLauncher.flatpakInstalled()) {
        socketPaths.push(GLib.build_filenamev([
            BrowserLauncher.flatpakSocketDirectory(),
            SOCKET_NAME,
        ]));
    }
} catch (_) {
    // A missing Flatpak installation must not prevent the normal socket.
}
const cachePath = GLib.build_filenamev([stateDir, 'state.json']);

let state = {
    status: 'no-credentials',
    lastUpdated: null,
    stale: true,
    error: null,
    data: null,
};
let backoffSeconds = INTERVAL_SECONDS;
let timerId = 0;
let requestInFlight = false;
let refreshQueued = false;
let session;

function ensureDirectory(path) {
    GLib.mkdir_with_parents(path, 0o700);
    const directory = Gio.File.new_for_path(path);
    directory.set_attribute_uint32('unix::mode', 0o700,
        Gio.FileQueryInfoFlags.NONE, null);
}

function readCache() {
    try {
        const [ok, bytes] = GLib.file_get_contents(cachePath);
        if (!ok)
            return;
        const cached = JSON.parse(imports.byteArray.toString(bytes));
        const data = cached && Policy.sanitize(cached.data);
        if (data && typeof cached.lastUpdated === 'string' &&
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(cached.lastUpdated)) {
            state = {
                status: 'cached',
                lastUpdated: cached.lastUpdated,
                stale: true,
                error: 'cache',
                data,
            };
        }
    } catch (_) {
        // A corrupt or missing cache is equivalent to an empty cache.
    }
}

function writeCache() {
    if (!state.data || !state.lastUpdated)
        return;
    const contents = JSON.stringify({
        lastUpdated: state.lastUpdated,
        data: state.data,
    });
    try {
        GLib.file_set_contents(cachePath, contents);
        const file = Gio.File.new_for_path(cachePath);
        file.set_attribute_uint32('unix::mode', 0o600,
            Gio.FileQueryInfoFlags.NONE, null);
    } catch (_) {
        // Cache failure must not expose response data or stop polling.
    }
}

function readToken() {
    try {
        const [ok, stdout] = GLib.spawn_sync(null, ['secret-tool', 'lookup',
            ...SECRET_ARGS], null, GLib.SpawnFlags.SEARCH_PATH, null);
        if (!ok)
            return null;
        const token = imports.byteArray.toString(stdout).trim();
        return token.length > 0 && token.length < 16384 ? token : null;
    } catch (_) {
        return null;
    }
}

function schedule(seconds) {
    if (timerId)
        GLib.source_remove(timerId);
    timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
        timerId = 0;
        refresh();
        return GLib.SOURCE_REMOVE;
    });
}

function cancelSchedule() {
    if (!timerId)
        return;
    GLib.source_remove(timerId);
    timerId = 0;
}

function finishFailure(status, errorCode, retry = true) {
    state.status = status;
    state.stale = true;
    state.error = errorCode;
    if (retry) {
        backoffSeconds = Policy.nextBackoff(backoffSeconds);
        schedule(backoffSeconds);
    }
}

function refresh() {
    if (requestInFlight) {
        refreshQueued = true;
        return;
    }

    requestInFlight = true;
    const token = readToken();
    if (!token) {
        requestInFlight = false;
        finishFailure('no-credentials', 'credentials-unavailable', false);
        return;
    }

    const request = Soup.Message.new('GET', ENDPOINT);
    request.request_headers.append('Authorization', `Bearer ${token}`);
    session.send_and_read_async(request, GLib.PRIORITY_DEFAULT, null,
        (_session, result) => {
            try {
                const bytes = session.send_and_read_finish(result);
                const statusCode = request.get_status();
                if (statusCode === 401 || statusCode === 403) {
                    finishFailure('expired', 'session-expired', false);
                    return;
                }
                if (statusCode < 200 || statusCode >= 300)
                    throw new Error('http-failure');
                const parsed = JSON.parse(imports.byteArray.toString(bytes.get_data()));
                const data = Policy.sanitize(parsed);
                if (!data)
                    throw new Error('unsupported-response');
                state = {
                    status: 'ok',
                    lastUpdated: new Date().toISOString(),
                    stale: false,
                    error: null,
                    data,
                };
                writeCache();
                backoffSeconds = INTERVAL_SECONDS;
                schedule(INTERVAL_SECONDS);
            } catch (_) {
                finishFailure('unavailable', 'request-failed');
            } finally {
                requestInFlight = false;
                if (refreshQueued) {
                    refreshQueued = false;
                    refresh();
                }
            }
        });
}

function responseFor(command) {
    if (command === 'get_state')
        return {ok: true, state};
    if (command === 'refresh') {
        refresh();
        return {ok: true, state};
    }
    if (command === 'credentials-updated') {
        cancelSchedule();
        backoffSeconds = INTERVAL_SECONDS;
        refresh();
        return {ok: true, state: {status: 'refresh-scheduled'}};
    }
    if (command === 'reauthenticate') {
        const result = BrowserLauncher.launch();
        if (result.ok) {
            return {
                ok: true,
                state: {status: 'manual-reauthentication-started'},
            };
        }
        return {
            ok: false,
            error: LAUNCHER_ERRORS.has(result.error)
                ? result.error
                : 'browser-launch-failed',
        };
    }
    return null;
}

function handleConnection(_listener, connection) {
    const input = new Gio.DataInputStream({base_stream: connection.get_input_stream()});
    const output = connection.get_output_stream();
    input.read_line_async(GLib.PRIORITY_DEFAULT, null, (_stream, result) => {
        try {
            const [line] = input.read_line_finish_utf8(result);
            if (!line || line.length > 4096)
                throw new Error('invalid-message');
            const message = JSON.parse(line);
            if (!Policy.isValidIpcMessage(message))
                throw new Error('invalid-message');
            const response = responseFor(message.command);
            if (!response)
                throw new Error('invalid-message');
            output.write_all(`${JSON.stringify(response)}\n`, null);
        } catch (_) {
            output.write_all('{"ok":false,"error":"invalid-message"}\n', null);
        }
        connection.close(null);
    });
    return true;
}

function start() {
    ensureDirectory(runtimeDir);
    ensureDirectory(stateDir);
    for (let index = socketPaths.length - 1; index > 0; index--) {
        try {
            ensureDirectory(GLib.path_get_dirname(socketPaths[index]));
        } catch (_) {
            // The normal GNOME socket remains usable if app storage is absent.
            socketPaths.splice(index, 1);
        }
    }
    readCache();
    for (const path of socketPaths) {
        try {
            GLib.unlink(path);
        } catch (_) {
            // Socket did not exist.
        }
    }
    const listener = new Gio.SocketService();
    for (const path of socketPaths) {
        listener.add_address(
            Gio.UnixSocketAddress.new(path),
            Gio.SocketType.STREAM, Gio.SocketProtocol.DEFAULT, null);
        const socketFile = Gio.File.new_for_path(path);
        socketFile.set_attribute_uint32('unix::mode', 0o600,
            Gio.FileQueryInfoFlags.NONE, null);
    }
    listener.connect('incoming', handleConnection);
    listener.start();
    session = new Soup.Session();
    session.set_proxy_resolver(Gio.SimpleProxyResolver.new('direct://', null));
    refresh();
}

start();
new GLib.MainLoop(null, false).run();

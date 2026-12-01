#!/usr/bin/gjs

/*
 * Local usage service. Secrets are read from Secret Service only when a
 * request is made and are never written to logs, cache, or IPC responses.
 */
imports.gi.versions.Soup = '3.0';
const { Gio, GLib, Soup } = imports.gi;
let GLibUnix = null;
try {
    GLibUnix = imports.gi.GLibUnix;
} catch (_) {
    // GNOME 45 runtimes may expose Unix signal helpers through GLib only.
}
imports.searchPath.unshift(
    GLib.path_get_dirname(imports.system.programInvocationName));
const Policy = imports.policy;
const BrowserLauncher = imports.browser_launcher;

const ENDPOINT = 'https://chatgpt.com/backend-api/wham/usage';
const SECRET_SERVICE_NAME = 'org.freedesktop.secrets';
const INTERVAL_SECONDS = Policy.INTERVAL_SECONDS;
const SOCKET_NAME = 'widget-usage.sock';
const SECRET_ARGS = ['application', 'widget-usage', 'purpose', 'access-token'];
const IPC_TIMEOUT_MILLISECONDS = 5000;
const MAX_IPC_FRAME_BYTES = Policy.MAX_IPC_FRAME_BYTES;
const MAX_IPC_PAYLOAD_BYTES = MAX_IPC_FRAME_BYTES - 1;
const IPC_READ_CHUNK_BYTES = 1024;
const HTTP_READ_CHUNK_BYTES = 16 * 1024;
const HTTP_REQUEST_TIMEOUT_MILLISECONDS = 10000;
const SECRET_TOOL_TIMEOUT_MILLISECONDS = 5000;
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
const cachePath = GLib.build_filenamev([stateDir, 'state.json']);

let state = {
    status: 'no-credentials',
    lastUpdated: null,
    stale: true,
    error: null,
    data: null,
};
let backoffSeconds = INTERVAL_SECONDS;
let credentialRetrySeconds = Policy.INITIAL_CREDENTIAL_RETRY_SECONDS;
let timerId = 0;
const refreshGate = new Policy.RefreshGate();
let session;
let requestCancellable;
let listener;
let mainLoop;
let stopping = false;
let reauthenticationPending = false;
const activeConnections = new Set();
let secretServiceAvailable = false;
let secretServiceWatchId = 0;

function ensureDirectory(path) {
    GLib.mkdir_with_parents(path, 0o700);
    const directory = Gio.File.new_for_path(path);
    directory.set_attribute_uint32('unix::mode', 0o700,
        Gio.FileQueryInfoFlags.NONE, null);
}

function readCache() {
    try {
        const cacheFile = Gio.File.new_for_path(cachePath);
        const cacheInfo = cacheFile.query_info(
            'standard::type,standard::size,unix::mode',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        if (cacheInfo.get_file_type() !== Gio.FileType.REGULAR ||
            (cacheInfo.get_attribute_uint32('unix::mode') & 0o077) !== 0)
            return;
        if (cacheInfo.get_size() > Policy.MAX_RESPONSE_BYTES)
            return;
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
    if (contents.length > Policy.MAX_RESPONSE_BYTES)
        return;
    const file = Gio.File.new_for_path(cachePath);
    try {
        const info = file.query_info(
            'standard::type,unix::mode',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        if (info.get_file_type() !== Gio.FileType.REGULAR ||
            (info.get_attribute_uint32('unix::mode') & 0o077) !== 0)
            return;
    } catch (_) {
        // A missing cache is safe to create below.
    }
    try {
        GLib.file_set_contents(cachePath, contents);
        file.set_attribute_uint32('unix::mode', 0o600,
            Gio.FileQueryInfoFlags.NONE, null);
    } catch (_) {
        // Cache failure must not expose response data or stop polling.
    }
}

function readToken() {
    const result = BrowserLauncher.runProcess(
        ['secret-tool', 'lookup', ...SECRET_ARGS],
        SECRET_TOOL_TIMEOUT_MILLISECONDS, true,
        Policy.MAX_TOKEN_BYTES + 1);
    if (!result.ok || typeof result.output !== 'string')
        return null;
    if (result.output.length > Policy.MAX_TOKEN_BYTES + 1)
        return null;
    const token = result.output.trim();
    return Policy.isValidAccessToken(token) ? token : null;
}

/*
 * The GNOME user session can launch this service before the keyring owns its
 * D-Bus name. Watching the Secret Service makes the first credential lookup
 * event-driven, instead of racing the keyring during session startup. AUTO_START
 * permits the session's configured Secret Service to activate normally; this
 * does not access a credential or perform a network request.
 */
function watchSecretService() {
    if (stopping || secretServiceWatchId)
        return;
    try {
        secretServiceWatchId = Gio.bus_watch_name(
            Gio.BusType.SESSION,
            SECRET_SERVICE_NAME,
            Gio.BusNameWatcherFlags.AUTO_START,
            () => {
                if (stopping)
                    return;
                secretServiceAvailable = true;
                credentialRetrySeconds = Policy.INITIAL_CREDENTIAL_RETRY_SECONDS;
                refresh();
            },
            () => {
                secretServiceAvailable = false;
            });
    } catch (_) {
        // Without the session bus, no credential lookup is attempted.
        secretServiceAvailable = false;
    }
}

function schedule(seconds) {
    if (stopping)
        return;
    if (timerId)
        GLib.source_remove(timerId);
    timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
        timerId = 0;
        if (stopping)
            return GLib.SOURCE_REMOVE;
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
    if (retry && !stopping) {
        backoffSeconds = Policy.nextBackoff(backoffSeconds);
        schedule(backoffSeconds);
    }
}

function readBoundedHttpBody(stream, cancellable, callback) {
    const chunks = [];
    let total = 0;
    let finished = false;
    const finish = (body, error) => {
        if (finished)
            return;
        finished = true;
        closeHttpStream(stream);
        callback(body, error);
    };
    const readNext = () => {
        if (finished)
            return;
        const count = Math.min(
            HTTP_READ_CHUNK_BYTES,
            Policy.MAX_RESPONSE_BYTES - total + 1);
        stream.read_bytes_async(
            count, GLib.PRIORITY_DEFAULT, cancellable, (_stream, result) => {
                if (finished)
                    return;
                try {
                    const bytes = stream.read_bytes_finish(result);
                    const data = bytes.get_data();
                    if (!data || data.length === 0) {
                        const body = new Uint8Array(total);
                        let offset = 0;
                        for (const chunk of chunks) {
                            body.set(chunk, offset);
                            offset += chunk.length;
                        }
                        finish(body, null);
                        return;
                    }
                    if (total + data.length > Policy.MAX_RESPONSE_BYTES) {
                        try {
                            cancellable.cancel();
                        } catch (_) {
                            // The request may already have completed.
                        }
                        finish(null, 'response-too-large');
                        return;
                    }
                    const chunk = new Uint8Array(data);
                    chunks.push(chunk);
                    total += chunk.length;
                    readNext();
                } catch (_) {
                    finish(null, 'response-read-failed');
                }
            });
    };
    readNext();
}

function closeHttpStream(stream) {
    try {
        stream.close(null);
    } catch (_) {
        // The request may already have been cancelled or closed.
    }
}

function queueReauthentication() {
    if (reauthenticationPending)
        return;
    reauthenticationPending = true;
    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
        reauthenticationPending = false;
        if (stopping)
            return GLib.SOURCE_REMOVE;
        const result = BrowserLauncher.launch();
        if (!result.ok) {
            state.status = 'unavailable';
            state.stale = true;
            state.error = 'request-failed';
        }
        return GLib.SOURCE_REMOVE;
    });
}

function refresh() {
    if (stopping || !session || !secretServiceAvailable)
        return;
    const requestEpoch = refreshGate.begin();
    if (requestEpoch === null)
        return;

    let token = readToken();
    if (!token) {
        if (refreshGate.complete(requestEpoch)) {
            refresh();
            return;
        }
        finishFailure('no-credentials', 'credentials-unavailable', false);
        const retryAfter = credentialRetrySeconds;
        credentialRetrySeconds = Policy.nextCredentialRetry(
            credentialRetrySeconds);
        schedule(retryAfter);
        return;
    }
    credentialRetrySeconds = Policy.INITIAL_CREDENTIAL_RETRY_SECONDS;

    const request = Soup.Message.new('GET', ENDPOINT);
    request.request_headers.append('Authorization', `Bearer ${token}`);
    requestCancellable = new Gio.Cancellable();
    const cancellable = requestCancellable;
    let requestTimeoutId = GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        HTTP_REQUEST_TIMEOUT_MILLISECONDS,
        () => {
            requestTimeoutId = 0;
            try {
                cancellable.cancel();
            } catch (_) {
                // The request may already have completed.
            }
            return GLib.SOURCE_REMOVE;
        });
    const completeRequest = () => {
        token = null;
        request.request_headers.remove('Authorization');
        if (requestTimeoutId) {
            GLib.source_remove(requestTimeoutId);
            requestTimeoutId = 0;
        }
        if (requestCancellable === cancellable)
            requestCancellable = null;
        if (refreshGate.complete(requestEpoch))
            refresh();
    };
    try {
        session.send_async(request, GLib.PRIORITY_DEFAULT, cancellable,
            (_session, result) => {
                try {
                    if (stopping || !refreshGate.isCurrent(requestEpoch)) {
                        completeRequest();
                        return;
                    }
                    const stream = session.send_finish(result);
                    const statusCode = request.get_status();
                    if (statusCode === 401 || statusCode === 403) {
                        refreshGate.markExpired(requestEpoch, statusCode);
                        cancelSchedule();
                        finishFailure('expired', 'session-expired', false);
                        closeHttpStream(stream);
                        completeRequest();
                        return;
                    }
                    if (statusCode < 200 || statusCode >= 300) {
                        closeHttpStream(stream);
                        throw new Error('http-failure');
                    }
                    readBoundedHttpBody(stream, cancellable, (body, error) => {
                        try {
                            if (!refreshGate.isCurrent(requestEpoch))
                                return;
                            if (error)
                                throw new Error(error);
                            const parsed = JSON.parse(
                                imports.byteArray.toString(body));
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
                            if (!stopping && refreshGate.isCurrent(requestEpoch))
                                finishFailure('unavailable', 'request-failed');
                        } finally {
                            completeRequest();
                        }
                    });
                } catch (_) {
                    if (!stopping && refreshGate.isCurrent(requestEpoch))
                        finishFailure('unavailable', 'request-failed');
                    completeRequest();
                }
            });
    } catch (_) {
        if (!stopping && refreshGate.isCurrent(requestEpoch))
            finishFailure('unavailable', 'request-failed');
        completeRequest();
    }
}

function responseFor(command) {
    if (command === 'get_state')
        return {ok: true, state: Policy.publicState(state)};
    if (command === 'refresh') {
        refresh();
        return {ok: true, state: Policy.publicState(state)};
    }
    if (command === 'credentials-updated') {
        cancelSchedule();
        backoffSeconds = INTERVAL_SECONDS;
        credentialRetrySeconds = Policy.INITIAL_CREDENTIAL_RETRY_SECONDS;
        refreshGate.credentialsUpdated();
        if (requestCancellable) {
            try {
                requestCancellable.cancel();
            } catch (_) {
                // The previous request may already have completed.
            }
        }
        refresh();
        return {ok: true, state: {status: 'refresh-scheduled'}};
    }
    if (command === 'reauthenticate') {
        if (!BrowserLauncher.hasConfiguredBrowser())
            return {ok: false, error: 'browser-not-configured'};
        queueReauthentication();
        return {
            ok: true,
            state: {status: 'manual-reauthentication-started'},
        };
    }
    return null;
}

/*
 * Read a newline-delimited IPC frame without asking GIO to allocate an
 * unbounded line. At most MAX_IPC_PAYLOAD_BYTES plus one delimiter byte is
 * retained, and an oversized frame is rejected before JSON.parse().
 */
function readBoundedLine(stream, cancellable, callback) {
    const bytes = [];
    let finished = false;
    const finish = (line, error) => {
        if (finished)
            return;
        finished = true;
        callback(line, error);
    };
    const readNext = () => {
        if (finished)
            return;
        const count = Math.min(
            IPC_READ_CHUNK_BYTES,
            MAX_IPC_PAYLOAD_BYTES - bytes.length + 1);
        stream.read_bytes_async(
            count, GLib.PRIORITY_DEFAULT, cancellable, (_stream, result) => {
                if (finished)
                    return;
                try {
                    const chunk = stream.read_bytes_finish(result);
                    const data = chunk.get_data();
                    if (!data || data.length === 0) {
                        finish(null, 'incomplete-frame');
                        return;
                    }
                    for (const byte of data) {
                        if (byte === 10) {
                            if (bytes[bytes.length - 1] === 13)
                                bytes.pop();
                            finish(imports.byteArray.toString(
                                new Uint8Array(bytes)), null);
                            return;
                        }
                        bytes.push(byte);
                        if (bytes.length > MAX_IPC_PAYLOAD_BYTES) {
                            finish(null, 'frame-too-large');
                            return;
                        }
                    }
                    readNext();
                } catch (_) {
                    finish(null, 'read-failed');
                }
            });
    };
    readNext();
}

function handleConnection(_listener, connection) {
    if (stopping) {
        try {
            connection.close(null);
        } catch (_) {
            // The peer may have closed the socket already.
        }
        return true;
    }
    const input = connection.get_input_stream();
    const output = connection.get_output_stream();
    const context = {
        connection,
        closed: false,
        timeoutId: 0,
        readCancellable: new Gio.Cancellable(),
    };
    activeConnections.add(context);
    const closeConnection = () => {
        if (context.closed)
            return;
        context.closed = true;
        activeConnections.delete(context);
        if (context.timeoutId) {
            GLib.source_remove(context.timeoutId);
            context.timeoutId = 0;
        }
        try {
            context.readCancellable.cancel();
        } catch (_) {
            // The read may already have completed.
        }
        try {
            connection.close(null);
        } catch (_) {
            // The peer may have closed the socket already.
        }
    };
    context.timeoutId = GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        IPC_TIMEOUT_MILLISECONDS,
        () => {
            context.timeoutId = 0;
            closeConnection();
            return GLib.SOURCE_REMOVE;
        });
    try {
        readBoundedLine(input, context.readCancellable, (line, error) => {
            if (context.closed)
                return;
            try {
                if (error || !line)
                    throw new Error('invalid-message');
                const message = JSON.parse(line);
                if (!Policy.isValidIpcMessage(message))
                    throw new Error('invalid-message');
                const response = responseFor(message.command);
                if (!response)
                    throw new Error('invalid-message');
                const serialized = JSON.stringify(response);
                if (!Policy.fitsIpcFrame(serialized))
                    throw new Error('response-too-large');
                output.write_all(`${serialized}\n`, context.readCancellable);
            } catch (_) {
                try {
                    output.write_all(
                        '{"ok":false,"error":"invalid-message"}\n',
                        context.readCancellable);
                } catch (_) {
                    // The peer may have gone away; still release the connection.
                }
            }
            closeConnection();
        });
    } catch (_) {
        closeConnection();
    }
    return true;
}

function configureFlatpakSocket() {
    if (stopping)
        return false;
    try {
        if (BrowserLauncher.flatpakInstalled()) {
            if (stopping)
                return false;
            socketPaths.push(GLib.build_filenamev([
                BrowserLauncher.flatpakSocketDirectory(),
                SOCKET_NAME,
            ]));
        }
    } catch (_) {
        // A missing Flatpak installation must not prevent the normal socket.
    }
    return !stopping;
}

function stop() {
    if (stopping)
        return GLib.SOURCE_REMOVE;
    stopping = true;
    if (secretServiceWatchId) {
        Gio.bus_unwatch_name(secretServiceWatchId);
        secretServiceWatchId = 0;
    }
    secretServiceAvailable = false;
    BrowserLauncher.cancelActiveProcesses();
    cancelSchedule();
    refreshGate.stop();
    if (requestCancellable) {
        try {
            requestCancellable.cancel();
        } catch (_) {
            // The request may already have completed.
        }
        requestCancellable = null;
    }
    if (session) {
        try {
            session.abort();
        } catch (_) {
            // Soup may already have disposed the session.
        }
        session = null;
    }
    for (const context of [...activeConnections]) {
        try {
            context.connection.close(null);
        } catch (_) {
            // The peer may have closed the socket already.
        }
        context.closed = true;
        if (context.timeoutId) {
            GLib.source_remove(context.timeoutId);
            context.timeoutId = 0;
        }
        activeConnections.delete(context);
    }
    if (listener) {
        try {
            listener.stop();
        } catch (_) {
            // Stopping an already stopped listener is harmless.
        }
        try {
            listener.close();
        } catch (_) {
            // The listener may already have been closed by the runtime.
        }
        listener = null;
    }
    for (const path of socketPaths) {
        try {
            GLib.unlink(path);
        } catch (_) {
            // The runtime directory may already have removed the socket.
        }
    }
    if (mainLoop)
        mainLoop.quit();
    return GLib.SOURCE_REMOVE;
}

/*
 * GLibUnix.signal_add was introduced after the GJS/GLib combination shipped
 * by Ubuntu 24.04.  signal_add_full has the same callback contract there;
 * prefer the newer name without requiring a newer runtime.
 */
function addUnixSignal(priority, signalNumber, callback) {
    if (GLibUnix && typeof GLibUnix.signal_add === 'function')
        return GLibUnix.signal_add(priority, signalNumber, callback);
    if (GLibUnix && typeof GLibUnix.signal_add_full === 'function')
        return GLibUnix.signal_add_full(priority, signalNumber, callback);
    if (typeof GLib.unix_signal_add === 'function')
        return GLib.unix_signal_add(priority, signalNumber, callback);
    if (typeof GLib.unix_signal_add_full === 'function')
        return GLib.unix_signal_add_full(priority, signalNumber, callback);
    throw new Error('unix signal API unavailable');
}

function start() {
    if (stopping)
        return;
    ensureDirectory(runtimeDir);
    ensureDirectory(stateDir);
    if (!configureFlatpakSocket() || stopping)
        return;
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
    listener = new Gio.SocketService();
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
    watchSecretService();
}

mainLoop = new GLib.MainLoop(null, false);
addUnixSignal(GLib.PRIORITY_DEFAULT, 2, stop);
addUnixSignal(GLib.PRIORITY_DEFAULT, 15, stop);
start();
// start() performs the initial credential lookup synchronously.  A signal
// received during that nested loop may already have stopped the service.
if (!stopping)
    mainLoop.run();
stop();

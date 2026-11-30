/*
 * Manual Brave launcher for reauthentication.
 *
 * The configuration contains only executable and directory paths. This module
 * never reads the browser profile contents and never accepts a URL or command
 * line from IPC. GUI launches are delegated to a transient systemd user
 * service so the monitor's filesystem restrictions do not hide the window.
 */
const { Gio, GLib } = imports.gi;

const REAUTHENTICATION_URL = 'https://chatgpt.com/';
const CONFIG_DIRECTORY_NAME = 'widget-usage';
const PROFILE_DIRECTORY_NAME = 'profiles';
const CONFIG_FILE_NAME = 'config.json';
const FLATPAK_APP_ID = 'com.brave.Browser';
const FLATPAK_EXECUTABLE_NAME = 'flatpak';
const USER_MANAGER_EXECUTABLE_NAME = 'systemd-run';
const USER_CONTROL_EXECUTABLE_NAME = 'systemctl';
const LOCK_EXECUTABLE_NAME = 'flock';
const LAUNCH_TIMEOUT_MILLISECONDS = 5000;
const LOCK_CONFLICT_EXIT_STATUS = 75;
const MAX_CONFIG_BYTES = 8192;
const MAX_PATH_LENGTH = 4096;
const GRAPHICAL_ENVIRONMENT_NAMES = [
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'XAUTHORITY',
    'XDG_CURRENT_DESKTOP',
    'XDG_SESSION_DESKTOP',
    'XDG_SESSION_TYPE',
    'XDG_DATA_DIRS',
];
const BRAVE_EXECUTABLE_NAMES = new Set([
    'brave',
    'brave-browser',
    'brave-browser-beta',
    'brave-browser-nightly',
    'brave-browser-stable',
]);
const PROCESS_GROUP_LAUNCHER_PATHS = ['/usr/bin/setsid', '/bin/setsid'];
const PROCESS_GROUP_KILL_PATHS = ['/usr/bin/kill', '/bin/kill'];
/*
 * runProcess() and waitForProcess() use nested main loops.  A service signal
 * can stop the outer loop while one of these operations is still waiting, so
 * keep a cancellation handle for every active child operation.
 */
const activeOperations = new Set();
let cancellationRequested = false;

/*
 * GJS's Gio.SubprocessLauncher does not expose a child-setup hook on the
 * supported runtime.  Start fixed argv vectors through setsid instead: the
 * spawned command becomes the process-group/session leader, and timeout
 * cleanup can target the negative process-group id without scanning /proc or
 * invoking a shell.
 */
function fixedExecutable(paths) {
    for (const path of paths) {
        try {
            const info = Gio.File.new_for_path(path).query_info(
                'standard::type,unix::mode',
                Gio.FileQueryInfoFlags.NONE,
                null);
            if (info.get_file_type() === Gio.FileType.REGULAR &&
                (info.get_attribute_uint32('unix::mode') & 0o111) !== 0)
                return path;
        } catch (_) {
            // Try the other fixed system path.
        }
    }
    return null;
}

function processGroupArguments(argv) {
    const launcher = fixedExecutable(PROCESS_GROUP_LAUNCHER_PATHS);
    return launcher ? [launcher, ...argv] : null;
}

function cancelActiveProcesses() {
    cancellationRequested = true;
    for (const operation of [...activeOperations]) {
        try {
            operation.cancel();
        } catch (_) {
            // The operation may have completed while the set was copied.
        }
    }
}

/*
 * Run fixed helper commands without allowing a broken helper to block the
 * service forever.  Output is captured only for the Secret Service lookup
 * and is never returned to callers unless the caller explicitly asks for it.
 */
function runProcess(
    argv, timeoutMilliseconds, captureOutput = false, maxOutputBytes = 16 * 1024 + 1) {
    if (cancellationRequested)
        return {ok: false, output: null, timedOut: false, outputTooLarge: false};
    let process = null;
    let processGroupId = null;
    let cancellable = null;
    let loop = null;
    let timeoutId = 0;
    let processDone = false;
    let outputDone = !captureOutput;
    let timedOut = false;
    let outputTooLarge = false;
    let operationStarted = false;
    const outputBytes = [];
    let outputSize = 0;
    const processArgv = processGroupArguments(argv);
    let operation = null;
    if (!processArgv)
        return {ok: false, output: null, timedOut: false, outputTooLarge: false};

    try {
        const flags = captureOutput
            ? Gio.SubprocessFlags.STDOUT_PIPE |
              Gio.SubprocessFlags.STDERR_SILENCE
            : Gio.SubprocessFlags.STDOUT_SILENCE |
              Gio.SubprocessFlags.STDERR_SILENCE;
        process = new Gio.Subprocess({argv: processArgv, flags});
        process.init(null);
        processGroupId = Number(process.get_identifier());
        cancellable = new Gio.Cancellable();
        loop = new GLib.MainLoop(null, false);
        const stopProcess = () => {
            terminateProcessGroup(process, cancellable, processGroupId);
        };
        operation = {
            cancel: () => {
                stopProcess();
            },
        };
        activeOperations.add(operation);
        const maybeQuit = () => {
            if (processDone && outputDone)
                loop.quit();
        };

        timeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            timeoutMilliseconds,
            () => {
                if (processDone && outputDone)
                    return GLib.SOURCE_REMOVE;
                timeoutId = 0;
                timedOut = true;
                stopProcess();
                loop.quit();
                return GLib.SOURCE_REMOVE;
            });

        try {
            process.wait_async(null, (_process, result) => {
                if (processDone)
                    return;
                try {
                    process.wait_finish(result);
                } catch (_) {
                    // The fixed error is reported below.
                }
                processDone = true;
                maybeQuit();
            });
            operationStarted = true;
        } catch (_) {
            stopProcess();
        }

        if (captureOutput && operationStarted) {
            const stream = process.get_stdout_pipe();
            const readNext = () => {
                if (outputDone || timedOut)
                    return;
                const count = Math.min(
                    4096, maxOutputBytes - outputSize + 1);
                stream.read_bytes_async(
                    count, GLib.PRIORITY_DEFAULT, cancellable,
                    (_stream, result) => {
                        if (outputDone || timedOut)
                            return;
                        try {
                            const chunk = stream.read_bytes_finish(result);
                            const data = chunk.get_data();
                            if (!data || data.length === 0) {
                                outputDone = true;
                                maybeQuit();
                                return;
                            }
                            if (outputSize + data.length > maxOutputBytes) {
                                outputTooLarge = true;
                                outputDone = true;
                                stopProcess();
                                maybeQuit();
                                return;
                            }
                            for (const byte of data)
                                outputBytes.push(byte);
                            outputSize += data.length;
                            readNext();
                        } catch (_) {
                            outputDone = true;
                            stopProcess();
                            maybeQuit();
                        }
                    });
            };
            readNext();
        }
        loop.run();
    } catch (_) {
        // The caller receives only a fixed failure result.
    } finally {
        if (operation)
            activeOperations.delete(operation);
        if (timeoutId)
            GLib.source_remove(timeoutId);
        if (process) {
            terminateProcessGroup(process, cancellable, processGroupId);
            try {
                if (!processDone)
                    process.wait(null);
            } catch (_) {
                // There may be no child left to reap.
            }
        }
    }

    let output = null;
    if (!timedOut && !outputTooLarge && outputDone) {
        try {
            output = imports.byteArray.toString(new Uint8Array(outputBytes));
        } catch (_) {
            output = null;
        }
    }
    return {
        ok: Boolean(process && processDone && outputDone &&
            !timedOut && !outputTooLarge &&
            process.get_if_exited() && process.get_exit_status() === 0),
        output,
        timedOut,
        outputTooLarge,
    };
}

function runQuiet(argv, timeoutMilliseconds) {
    return runProcess(argv, timeoutMilliseconds, false);
}

function killProcessGroup(pid) {
    const executable = fixedExecutable(PROCESS_GROUP_KILL_PATHS);
    if (!executable)
        return;
    try {
        const killer = new Gio.Subprocess({
            argv: [executable, '-KILL', '--', `-${pid}`],
            flags: Gio.SubprocessFlags.STDOUT_SILENCE |
                Gio.SubprocessFlags.STDERR_SILENCE,
        });
        killer.init(null);
        killer.wait(null);
    } catch (_) {
        // The group may already have exited.
    }
}

function terminateProcessGroup(
    process, cancellable = null, processGroupId = null) {
    if (cancellable) {
        try {
            cancellable.cancel();
        } catch (_) {
            // The helper may already have exited.
        }
    }
    try {
        let pid = processGroupId;
        if (!Number.isSafeInteger(pid) || pid <= 0)
            pid = Number(process.get_identifier());
        if (Number.isSafeInteger(pid) && pid > 0)
            killProcessGroup(pid);
    } catch (_) {
        // Some mocked subprocesses do not expose an identifier.
    }
    try {
        process.force_exit();
    } catch (_) {
        // The helper may already have exited.
    }
}

function configDirectory() {
    return GLib.build_filenamev([
        GLib.get_home_dir(), '.config', CONFIG_DIRECTORY_NAME,
    ]);
}

function profileRoot() {
    return GLib.build_filenamev([
        configDirectory(), PROFILE_DIRECTORY_NAME,
    ]);
}

function flatpakDataRoot() {
    return GLib.build_filenamev([
        GLib.get_home_dir(), '.var', 'app', FLATPAK_APP_ID,
    ]);
}

function flatpakConfigRoot() {
    return GLib.build_filenamev([flatpakDataRoot(), 'config']);
}

function flatpakProfileRoot() {
    return GLib.build_filenamev([
        flatpakConfigRoot(), CONFIG_DIRECTORY_NAME, PROFILE_DIRECTORY_NAME,
    ]);
}

function flatpakSocketDirectory() {
    return GLib.build_filenamev([
        flatpakDataRoot(), 'data', CONFIG_DIRECTORY_NAME,
    ]);
}

function profileKey(profileDirectory) {
    return GLib.compute_checksum_for_string(
        GLib.ChecksumType.SHA256,
        canonicalPath(profileDirectory),
        -1);
}

function reauthenticationUnitName(profileDirectory) {
    return `widget-usage-brave-reauth-${profileKey(profileDirectory)}`;
}

function reauthenticationLockPath(profileDirectory) {
    return GLib.build_filenamev([
        configDirectory(),
        `reauthentication-${profileKey(profileDirectory)}.lock`,
    ]);
}

function isSafePathString(value) {
    return typeof value === 'string' &&
        value.length > 0 &&
        value.length <= MAX_PATH_LENGTH &&
        !/[\u0000-\u001f\u007f]/.test(value) &&
        GLib.path_is_absolute(value);
}

function canonicalPath(path) {
    return GLib.canonicalize_filename(path, null);
}

function isDedicatedProfilePath(path, rootPath = profileRoot()) {
    if (!isSafePathString(path))
        return false;

    const root = canonicalPath(rootPath);
    const candidate = canonicalPath(path);
    return GLib.path_get_dirname(candidate) === root;
}

function queryNoFollow(file) {
    return file.query_info(
        'standard::type,standard::size,unix::mode,access::can-execute',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
        null);
}

function ensurePrivateDirectory(path) {
    const directory = Gio.File.new_for_path(path);
    let info;
    try {
        info = queryNoFollow(directory);
        if (info.get_file_type() !== Gio.FileType.DIRECTORY)
            return false;
    } catch (_) {
        try {
            directory.make_directory_with_parents(null);
        } catch (_) {
            try {
                info = queryNoFollow(directory);
            } catch (_) {
                return false;
            }
            if (info.get_file_type() !== Gio.FileType.DIRECTORY)
                return false;
        }
    }

    try {
        directory.set_attribute_uint32(
            'unix::mode', 0o700, Gio.FileQueryInfoFlags.NONE, null);
        return true;
    } catch (_) {
        return false;
    }
}

function validateExecutable(path) {
    if (!isSafePathString(path))
        return false;
    const name = GLib.path_get_basename(path);
    if (!BRAVE_EXECUTABLE_NAMES.has(name) && name !== FLATPAK_EXECUTABLE_NAME)
        return false;

    const executable = Gio.File.new_for_path(path);
    try {
        const info = queryNoFollow(executable);
        if (info.get_file_type() !== Gio.FileType.REGULAR)
            return false;

        const mode = info.get_attribute_uint32('unix::mode');
        if ((mode & 0o111) === 0 || (mode & 0o022) !== 0)
            return false;

        if (name === FLATPAK_EXECUTABLE_NAME) {
            const installedFlatpak = GLib.find_program_in_path(
                FLATPAK_EXECUTABLE_NAME);
            if (!installedFlatpak ||
                canonicalPath(installedFlatpak) !== canonicalPath(path) ||
                !flatpakAppInstalled(path))
                return false;
        }
        return true;
    } catch (_) {
        return false;
    }
}

function flatpakAppInstalled(flatpakExecutable) {
    for (const scope of ['--user', '--system']) {
        if (cancellationRequested)
            return false;
        const result = runQuiet(
            [flatpakExecutable, 'info', scope, FLATPAK_APP_ID], 5000);
        if (result.ok)
            return true;
    }
    return false;
}

function isFlatpakConfig(config) {
    return Boolean(config &&
        GLib.path_get_basename(config.browserExecutable) ===
            FLATPAK_EXECUTABLE_NAME);
}

function validateConfigFile(file) {
    try {
        const info = queryNoFollow(file);
        if (info.get_file_type() !== Gio.FileType.REGULAR)
            return null;

        const mode = info.get_attribute_uint32('unix::mode');
        if ((mode & 0o077) !== 0)
            return null;

        const [ok, contents] = GLib.file_get_contents(file.get_path());
        if (!ok || contents.length > MAX_CONFIG_BYTES)
            return null;
        return imports.byteArray.toString(contents);
    } catch (_) {
        return null;
    }
}

function readConfig() {
    // The config file is always kept in the host config directory, but a
    // Flatpak profile lives entirely below the application's private root.
    // Do not require the native Brave profile tree when Flatpak is selected.
    if (!ensurePrivateDirectory(configDirectory()))
        return null;

    const configFile = Gio.File.new_for_path(
        GLib.build_filenamev([configDirectory(), CONFIG_FILE_NAME]));
    const contents = validateConfigFile(configFile);
    if (contents === null)
        return null;

    let config;
    try {
        config = JSON.parse(contents);
    } catch (_) {
        return null;
    }

    if (!config || typeof config !== 'object' || Array.isArray(config))
        return null;

    const keys = Object.keys(config);
    if (keys.length !== 2 ||
        !keys.includes('browserExecutable') ||
        !keys.includes('profileDirectory'))
        return null;

    const flatpak = typeof config.browserExecutable === 'string' &&
        GLib.path_get_basename(config.browserExecutable) ===
            FLATPAK_EXECUTABLE_NAME;
    const profileBase = flatpak ? flatpakProfileRoot() : profileRoot();
    if (!ensurePrivateDirectory(profileBase))
        return null;
    if (!validateExecutable(config.browserExecutable) ||
        !isDedicatedProfilePath(config.profileDirectory, profileBase))
        return null;

    return {
        browserExecutable: config.browserExecutable,
        profileDirectory: canonicalPath(config.profileDirectory),
        flatpak,
    };
}

/*
 * This preflight deliberately performs only bounded local filesystem checks.
 * The executable/profile validation and systemd/Flatpak probes remain in the
 * deferred launch path so an IPC request can be acknowledged first.
 */
function hasConfiguredBrowser() {
    try {
        if (!ensurePrivateDirectory(configDirectory()))
            return false;
        const file = Gio.File.new_for_path(
            GLib.build_filenamev([configDirectory(), CONFIG_FILE_NAME]));
        const contents = validateConfigFile(file);
        if (contents === null)
            return false;
        const config = JSON.parse(contents);
        if (!config || typeof config !== 'object' || Array.isArray(config))
            return false;
        const keys = Object.keys(config);
        if (keys.length !== 2 ||
            !keys.includes('browserExecutable') ||
            !keys.includes('profileDirectory'))
            return false;
        if (!isSafePathString(config.browserExecutable))
            return false;
        const flatpak = GLib.path_get_basename(config.browserExecutable) ===
            FLATPAK_EXECUTABLE_NAME;
        const profileBase = flatpak ? flatpakProfileRoot() : profileRoot();
        return isDedicatedProfilePath(config.profileDirectory, profileBase);
    } catch (_) {
        return false;
    }
}

function prepareProfileDirectory(path, flatpak) {
    const root = flatpak ? flatpakProfileRoot() : profileRoot();
    if (!ensurePrivateDirectory(root))
        return false;

    const profile = Gio.File.new_for_path(path);
    let info;
    try {
        info = queryNoFollow(profile);
    } catch (_) {
        try {
            profile.make_directory_with_parents(null);
            info = queryNoFollow(profile);
        } catch (_) {
            return false;
        }
    }

    if (info.get_file_type() !== Gio.FileType.DIRECTORY)
        return false;

    try {
        profile.set_attribute_uint32(
            'unix::mode', 0o700, Gio.FileQueryInfoFlags.NONE, null);
        return true;
    } catch (_) {
        return false;
    }
}

function safeEnvironmentValue(value) {
    return typeof value === 'string' &&
        value.length > 0 &&
        value.length <= MAX_PATH_LENGTH &&
        !/[\u0000-\u001f\u007f$]/.test(value);
}

function graphicalEnvironmentArguments() {
    const arguments = [];
    for (const name of GRAPHICAL_ENVIRONMENT_NAMES) {
        const value = GLib.getenv(name);
        if (safeEnvironmentValue(value))
            arguments.push(`--setenv=${name}=${value}`);
    }
    return arguments;
}

function waitForProcess(process, processGroupId) {
    if (cancellationRequested) {
        terminateProcessGroup(process, null, processGroupId);
        return {ok: false, error: 'browser-launch-cancelled'};
    }
    const loop = new GLib.MainLoop(null, false);
    let completed = false;
    let timedOut = false;
    let cancelled = false;
    const operation = {
        cancel: () => {
            cancelled = true;
            terminateProcessGroup(process, null, processGroupId);
        },
    };
    activeOperations.add(operation);
    let timeoutId = GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        LAUNCH_TIMEOUT_MILLISECONDS,
        () => {
            if (completed)
                return GLib.SOURCE_REMOVE;
            timeoutId = 0;
            timedOut = true;
            terminateProcessGroup(process, null, processGroupId);
            loop.quit();
            return GLib.SOURCE_REMOVE;
        });

    process.wait_async(null, (_process, result) => {
        if (completed)
            return;
        try {
            process.wait_finish(result);
        } catch (_) {
            // A failed wait is handled as an unsuccessful launch below.
        }
        completed = true;
        loop.quit();
    });
    loop.run();

    activeOperations.delete(operation);
    if (timeoutId)
        GLib.source_remove(timeoutId);
    if (cancelled) {
        return {ok: false, error: 'browser-launch-cancelled'};
    }
    if (timedOut) {
        terminateProcessGroup(process, null, processGroupId);
        try {
            process.wait(null);
        } catch (_) {
            // The asynchronous wait may already have reaped the child.
        }
        return {ok: false, error: 'browser-launch-timeout'};
    }
    const exited = process.get_if_exited();
    const exitStatus = exited ? process.get_exit_status() : null;
    terminateProcessGroup(process, null, processGroupId);
    if (!exited || exitStatus !== 0)
        return {
            ok: false,
            error: 'browser-launch-failed',
            exitStatus,
        };
    return {ok: true};
}

function ensureLockFile(path) {
    const lockFile = Gio.File.new_for_path(path);
    let info;
    try {
        info = queryNoFollow(lockFile);
        if (info.get_file_type() !== Gio.FileType.REGULAR)
            return false;
    } catch (_) {
        try {
            const stream = lockFile.create(Gio.FileCreateFlags.PRIVATE, null);
            stream.close(null);
        } catch (_) {
            try {
                info = queryNoFollow(lockFile);
            } catch (_) {
                return false;
            }
            if (info.get_file_type() !== Gio.FileType.REGULAR)
                return false;
        }
    }

    try {
        lockFile.set_attribute_uint32(
            'unix::mode', 0o600, Gio.FileQueryInfoFlags.NONE, null);
        return true;
    } catch (_) {
        return false;
    }
}

function userUnitIsActive(unitName) {
    const systemctl = GLib.find_program_in_path(USER_CONTROL_EXECUTABLE_NAME);
    if (!systemctl)
        return false;

    return runQuiet(
        [systemctl, '--user', 'is-active', '--quiet', unitName], 5000).ok;
}

function coalescedLaunch() {
    // The caller receives the same accepted state as the first request. It
    // must not learn whether another process already owns the launch lock.
    return {ok: true};
}

function launchProcess(argv) {
    if (cancellationRequested)
        return {ok: false, error: 'browser-launch-cancelled'};
    let process = null;
    let processGroupId = null;
    try {
        const processArgv = processGroupArguments(argv);
        if (!processArgv)
            return {ok: false, error: 'browser-launcher-unavailable'};
        process = new Gio.Subprocess({
            argv: processArgv,
            flags: Gio.SubprocessFlags.STDIN_PIPE |
                Gio.SubprocessFlags.STDOUT_SILENCE |
                Gio.SubprocessFlags.STDERR_SILENCE,
        });
        process.init(null);
        processGroupId = Number(process.get_identifier());
        process.get_stdin_pipe().close(null);
        return waitForProcess(process, processGroupId);
    } catch (_) {
        if (process) {
            terminateProcessGroup(process, null, processGroupId);
            try {
                process.wait(null);
            } catch (_) {
                // There may be no child left to reap.
            }
        }
        return {ok: false, error: 'browser-launcher-unavailable'};
    }
}

function launchThroughUserManager(argv, profileDirectory = null) {
    if (cancellationRequested)
        return {ok: false, error: 'browser-launch-cancelled'};
    const systemdRun = GLib.find_program_in_path(USER_MANAGER_EXECUTABLE_NAME);
    if (!systemdRun)
        return {ok: false, error: 'browser-launcher-unavailable'};

    const unitName = reauthenticationUnitName(
        profileDirectory || GLib.build_filenamev([configDirectory(), 'default']));
    // Avoid even asking systemd-run to create a second transient unit when
    // the first one is still active. This check is advisory; the fixed unit
    // name and flock below close the race between independent processes.
    if (userUnitIsActive(unitName))
        return coalescedLaunch();
    if (cancellationRequested)
        return {ok: false, error: 'browser-launch-cancelled'};

    // A transient user service leaves this restricted monitor service's mount
    // namespace and cgroup before starting the GUI.  The browser still runs
    // with its normal Flatpak sandbox; no --filesystem or flatpak-spawn option
    // is added here.
    const managerArguments = [
        systemdRun,
        '--user',
        '--quiet',
        '--collect',
        '--service-type=exec',
        `--unit=${unitName}`,
        '--property=StandardOutput=null',
        '--property=StandardError=null',
        ...graphicalEnvironmentArguments(),
        '--',
        ...argv,
    ];

    let launchArguments = managerArguments;
    const flock = GLib.find_program_in_path(LOCK_EXECUTABLE_NAME);
    const lockPath = reauthenticationLockPath(
        profileDirectory || GLib.build_filenamev([configDirectory(), 'default']));
    if (flock && ensureLockFile(lockPath)) {
        // flock is a kernel-managed lock: it is released if this service or
        // the launcher helper dies, so no stale PID or profile inspection is
        // needed. The lock lives beside the non-sensitive config, never in
        // the Brave profile.
        launchArguments = [
            flock,
            '--nonblock',
            '--conflict-exit-code', String(LOCK_CONFLICT_EXIT_STATUS),
            lockPath,
            ...managerArguments,
        ];
    }

    const result = launchProcess(launchArguments);
    if (result.ok)
        return result;
    if (result.exitStatus === LOCK_CONFLICT_EXIT_STATUS ||
        userUnitIsActive(unitName))
        return coalescedLaunch();
    return {ok: false, error: result.error};
}

function launchArguments(config) {
    if (config.flatpak) {
        return [
            config.browserExecutable,
            'run',
            FLATPAK_APP_ID,
            `--user-data-dir=${config.profileDirectory}`,
            REAUTHENTICATION_URL,
        ];
    }

    return [
        config.browserExecutable,
        `--user-data-dir=${config.profileDirectory}`,
        REAUTHENTICATION_URL,
    ];
}

function launch() {
    if (cancellationRequested)
        return {ok: false, error: 'browser-launch-cancelled'};
    const config = readConfig();
    if (!config)
        return {ok: false, error: 'browser-not-configured'};

    if (!prepareProfileDirectory(config.profileDirectory, config.flatpak))
        return {ok: false, error: 'profile-not-available'};

    return launchThroughUserManager(
        launchArguments(config),
        config.profileDirectory);
}

var launch = launch;
var readConfig = readConfig;
var isFlatpakConfig = isFlatpakConfig;
var launchThroughUserManager = launchThroughUserManager;
var launchArguments = launchArguments;
var hasConfiguredBrowser = hasConfiguredBrowser;
var reauthenticationUnitName = reauthenticationUnitName;
var runProcess = runProcess;
var runQuiet = runQuiet;
var cancelActiveProcesses = cancelActiveProcesses;
var flatpakInstalled = () => {
    if (cancellationRequested)
        return false;
    const executable = GLib.find_program_in_path(FLATPAK_EXECUTABLE_NAME);
    return executable !== null && flatpakAppInstalled(executable);
};
var flatpakSocketDirectory = flatpakSocketDirectory;

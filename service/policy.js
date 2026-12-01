/*
 * Pure service policy helpers.
 *
 * This file intentionally has no GJS or network dependencies.  Keeping the
 * allowlist, IPC validation and retry calculation here makes the security
 * boundaries testable without starting the long-running service.
 */

var INTERVAL_SECONDS = 120;
var MAX_BACKOFF_SECONDS = 30 * 60;
var INITIAL_CREDENTIAL_RETRY_SECONDS = 5;
var MAX_CREDENTIAL_RETRY_SECONDS = INTERVAL_SECONDS;
var MAX_TOKEN_BYTES = 16 * 1024;
var MAX_RESPONSE_BYTES = 256 * 1024;
var MAX_IPC_FRAME_BYTES = 4096;
var IPC_COMMANDS = [
    'get_state',
    'refresh',
    'credentials-updated',
    'reauthenticate',
];
var SAFE_FIELDS = new Set([
    'allowed', 'balance', 'codex', 'credits', 'has_credits', 'limit',
    'limit_reached', 'limit_window_seconds', 'limits', 'max',
    'percent', 'percentage', 'primary_window', 'rate_limit', 'remaining',
    'reset', 'reset_at', 'reset_after', 'reset_after_seconds',
    'secondary_window', 'unlimited', 'used', 'used_percent', 'usage',
    'window', 'window_minutes', 'window_seconds',
]);
var FORBIDDEN_FIELDS = new Set([
    'access_token', 'account', 'account_id', 'authorization', 'cookie',
    'cookies', 'email', 'headers', 'raw', 'response', 'secret', 'session',
    'token',
]);
var STATE_STATUSES = new Set([
    'cached', 'expired', 'manual-reauthentication-started', 'no-credentials',
    'ok', 'refresh-scheduled', 'unavailable',
]);
var STATE_ERRORS = new Set([
    'cache', 'credentials-unavailable', 'request-failed', 'session-expired',
    'unsupported-response',
]);
var ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function sanitize(value, depth = 0, budget = {nodes: 0}) {
    if (depth > 6 || value === null || typeof value !== 'object' ||
        ++budget.nodes > 256)
        return undefined;
    if (Array.isArray(value))
        return value.slice(0, 32).map(item => sanitize(item, depth + 1, budget))
            .filter(item => item !== undefined);

    const result = {};
    const allowedKeys = Object.keys(value)
        .filter(key => !FORBIDDEN_FIELDS.has(key) && SAFE_FIELDS.has(key))
        .slice(0, 64);
    for (const key of allowedKeys) {
        const item = value[key];
        if (typeof item === 'number' || typeof item === 'boolean') {
            if (Number.isFinite(item) && Math.abs(item) <= Number.MAX_SAFE_INTEGER)
                result[key] = item;
        } else if (typeof item === 'string') {
            // Only timestamp-like strings are meaningful and safe here.
            if ((key === 'reset' || key === 'reset_at' || key === 'reset_after') &&
                /^[0-9T:Z+.\- ]{1,64}$/.test(item))
                result[key] = item;
        } else {
            const clean = sanitize(item, depth + 1, budget);
            if (clean !== undefined)
                result[key] = clean;
        }
    }
    return Object.keys(result).length ? result : undefined;
}

/*
 * Polling gate used by the service and directly exercised by tests.  An
 * expired session must clear queued work and remain blocked until the native
 * host reports credentials-updated.
 */
var RefreshGate = class {
    constructor() {
        this.inFlight = false;
        this.queued = false;
        this.expired = false;
        this.stopping = false;
        this.epoch = 0;
        this.activeEpoch = null;
    }

    begin() {
        if (this.stopping || this.expired)
            return null;
        if (this.inFlight) {
            this.queued = true;
            return null;
        }
        this.inFlight = true;
        this.activeEpoch = this.epoch;
        return this.epoch;
    }

    complete(requestEpoch = this.epoch) {
        if (!this.inFlight || requestEpoch !== this.activeEpoch)
            return false;
        this.inFlight = false;
        this.activeEpoch = null;
        if (this.stopping || this.expired) {
            this.queued = false;
            return false;
        }
        const shouldRefresh = this.queued;
        this.queued = false;
        return shouldRefresh;
    }

    isCurrent(requestEpoch) {
        return !this.stopping &&
            this.inFlight &&
            requestEpoch === this.epoch &&
            requestEpoch === this.activeEpoch;
    }

    markExpired(requestEpoch, statusCode) {
        if (statusCode !== 401 && statusCode !== 403)
            return false;
        if (requestEpoch !== this.epoch || requestEpoch !== this.activeEpoch)
            return false;
        this.expired = true;
        this.queued = false;
        return true;
    }

    credentialsUpdated() {
        this.epoch++;
        this.expired = false;
        this.queued = false;
        return this.epoch;
    }

    stop() {
        this.stopping = true;
        this.inFlight = false;
        this.activeEpoch = null;
        this.queued = false;
    }
};

function isValidAccessToken(value) {
    return typeof value === 'string' &&
        value.length > 0 &&
        value.length <= MAX_TOKEN_BYTES &&
        /^[\x21-\x7e]+$/.test(value);
}

function fitsIpcFrame(value) {
    return typeof value === 'string' &&
        value.length + 1 <= MAX_IPC_FRAME_BYTES;
}

/*
 * Make the service's public boundary explicit.  Keeping this copy separate
 * from the mutable internal state prevents a future field added for polling
 * or diagnostics from crossing the local socket accidentally.
 */
function publicState(value) {
    const source = value && typeof value === 'object' ? value : {};
    const data = sanitize(source.data);
    return {
        status: STATE_STATUSES.has(source.status) ? source.status : 'unavailable',
        lastUpdated: typeof source.lastUpdated === 'string' &&
            ISO_TIMESTAMP.test(source.lastUpdated) ? source.lastUpdated : null,
        stale: source.stale === true,
        error: STATE_ERRORS.has(source.error) ? source.error : null,
        data: data === undefined ? null : data,
    };
}

function isValidIpcMessage(message) {
    return Boolean(message && typeof message === 'object' &&
        !Array.isArray(message) &&
        typeof message.command === 'string' &&
        Object.keys(message).length === 1 &&
        IPC_COMMANDS.includes(message.command));
}

function nextBackoff(current) {
    return Math.min(Math.max(current * 2, INTERVAL_SECONDS), MAX_BACKOFF_SECONDS);
}

/*
 * The user service can start before the desktop keyring has finished
 * unlocking. Recheck the saved credential without sending a network request,
 * using a small, bounded backoff rather than treating that startup race as a
 * permanent need for manual reauthentication.
 */
function nextCredentialRetry(current) {
    return Math.min(
        Math.max(current * 2, INITIAL_CREDENTIAL_RETRY_SECONDS),
        MAX_CREDENTIAL_RETRY_SECONDS);
}

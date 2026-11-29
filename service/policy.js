/*
 * Pure service policy helpers.
 *
 * This file intentionally has no GJS or network dependencies.  Keeping the
 * allowlist, IPC validation and retry calculation here makes the security
 * boundaries testable without starting the long-running service.
 */

var INTERVAL_SECONDS = 120;
var MAX_BACKOFF_SECONDS = 30 * 60;
var IPC_COMMANDS = [
    'get_state',
    'refresh',
    'credentials-updated',
    'reauthenticate',
];
var SAFE_FIELDS = new Set([
    'allowed', 'balance', 'codex', 'credits', 'has_credits', 'limit',
    'limit_reached', 'limit_window_seconds', 'limits', 'max', 'message',
    'percent', 'percentage', 'primary_window', 'rate_limit', 'remaining',
    'reset', 'reset_at', 'reset_after', 'reset_after_seconds',
    'secondary_window', 'unlimited', 'used', 'used_percent', 'usage',
    'window', 'window_minutes', 'window_seconds',
]);

function sanitize(value, depth = 0, budget = {nodes: 0}) {
    if (depth > 6 || value === null || typeof value !== 'object' ||
        ++budget.nodes > 256)
        return undefined;
    if (Array.isArray(value))
        return value.slice(0, 32).map(item => sanitize(item, depth + 1, budget))
            .filter(item => item !== undefined);

    const result = {};
    for (const key of Object.keys(value).slice(0, 64)) {
        if (!SAFE_FIELDS.has(key))
            continue;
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

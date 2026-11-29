/*
 * Safe presentation of the normalized usage state.
 *
 * This module deliberately does not walk arbitrary response objects.  The
 * service already sanitizes the response, but the extension applies a second
 * allowlist and reads only the known usage/window paths below.  In
 * particular, labels and values are never taken from unknown response keys.
 */

const SAFE_PRESENTATION_FIELDS = new Set([
    'allowed', 'balance', 'codex', 'credits', 'has_credits', 'limit',
    'limit_reached', 'limit_window_seconds', 'limits', 'max', 'percent',
    'percentage', 'primary_window', 'rate_limit', 'remaining', 'reset',
    'reset_at', 'reset_after', 'reset_after_seconds', 'secondary_window',
    'unlimited', 'used', 'used_percent', 'usage', 'window',
    'window_minutes', 'window_seconds',
]);

const NUMBER_FIELDS = [
    'used', 'usage', 'remaining', 'balance', 'limit', 'max',
];

const PERCENT_FIELDS = [
    'used_percent', 'percentage', 'percent',
];

const STATUS_LABELS = {
    ok: 'Usage limits',
    cached: 'Cached usage limits',
    unavailable: 'Usage unavailable',
    expired: 'Session expired',
    'no-credentials': 'Authentication required',
};

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeObject(value) {
    if (!isRecord(value))
        return false;
    return Object.keys(value).some(key => SAFE_PRESENTATION_FIELDS.has(key));
}

function finiteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function firstNumber(value, fields) {
    if (!isRecord(value))
        return null;
    for (const field of fields) {
        if (!SAFE_PRESENTATION_FIELDS.has(field))
            continue;
        const number = finiteNumber(value[field]);
        if (number !== null)
            return number;
    }
    return null;
}

function firstValue(value, fields) {
    if (!isRecord(value))
        return null;
    for (const field of fields) {
        if (!SAFE_PRESENTATION_FIELDS.has(field))
            continue;
        const item = value[field];
        if (finiteNumber(item) !== null)
            return item;
        if (typeof item === 'string' && item.length <= 64)
            return item;
    }
    return null;
}

function formatNumber(value, locale) {
    const number = finiteNumber(value);
    if (number === null)
        return null;
    try {
        return new Intl.NumberFormat(locale, {
            maximumFractionDigits: 2,
        }).format(number);
    } catch (_) {
        return String(number);
    }
}

/**
 * Format an API percentage whose numeric representation is 0..100.
 */
export function formatPercent(value, locale) {
    const number = finiteNumber(value);
    if (number === null)
        return null;
    try {
        return new Intl.NumberFormat(locale, {
            style: 'percent',
            maximumFractionDigits: 1,
        }).format(number / 100);
    } catch (_) {
        return `${number}%`;
    }
}

function dateFromTimestamp(value) {
    if (value instanceof Date)
        return Number.isNaN(value.getTime()) ? null : value;

    if (finiteNumber(value) !== null) {
        const timestamp = Math.abs(value) < 100000000000 ? value * 1000 : value;
        const date = new Date(timestamp);
        return Number.isNaN(date.getTime()) ? null : date;
    }

    if (typeof value !== 'string' || value.length === 0 || value.length > 64)
        return null;

    if (/^\d+(?:\.\d+)?$/.test(value))
        return dateFromTimestamp(Number(value));

    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Format a timestamp in the user's local timezone and locale.
 */
export function formatDateTime(value, locale) {
    const date = dateFromTimestamp(value);
    if (!date)
        return null;
    try {
        return new Intl.DateTimeFormat(locale, {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
        }).format(date);
    } catch (_) {
        return date.toLocaleString();
    }
}

function resolveReset(window, now) {
    if (!isRecord(window))
        return null;

    for (const field of ['reset_at', 'reset']) {
        const resetAt = firstValue(window, [field]);
        if (resetAt !== null) {
            const date = dateFromTimestamp(resetAt);
            if (date)
                return date;
        }
    }

    const afterSeconds = firstNumber(window, ['reset_after_seconds']);
    if (afterSeconds !== null && afterSeconds >= 0) {
        const date = new Date(now.getTime() + afterSeconds * 1000);
        if (!Number.isNaN(date.getTime()))
            return date;
    }

    const resetAfter = firstValue(window, ['reset_after']);
    if (resetAfter !== null) {
        const seconds = finiteNumber(resetAfter) !== null
            ? resetAfter
            : (/^\d+(?:\.\d+)?$/.test(resetAfter) ? Number(resetAfter) : null);
        if (seconds !== null && seconds >= 0) {
            const date = new Date(now.getTime() + seconds * 1000);
            if (!Number.isNaN(date.getTime()))
                return date;
            return null;
        }
        const date = dateFromTimestamp(resetAfter);
        if (date)
            return date;
    }

    return null;
}

function hasWindowValues(value) {
    if (!isRecord(value))
        return false;
    return NUMBER_FIELDS.some(field => finiteNumber(value[field]) !== null) ||
        PERCENT_FIELDS.some(field => finiteNumber(value[field]) !== null) ||
        value.unlimited === true ||
        value.limit_reached === true ||
        value.has_credits === false ||
        value.allowed === false ||
        resolveReset(value, new Date(0)) !== null;
}

function windowModel(value, label, now) {
    if (!isSafeObject(value) || !hasWindowValues(value))
        return null;

    const used = firstNumber(value, ['used', 'usage']);
    const remaining = firstNumber(value, ['remaining']) ??
        (label === 'Credits' ? firstNumber(value, ['balance']) : null);
    const limit = firstNumber(value, ['limit', 'max']);
    const percentage = firstNumber(value, PERCENT_FIELDS);
    const derivedPercentage = percentage === null && used !== null &&
        limit !== null && limit > 0 ? used * 100 / limit : null;
    const effectivePercentage = percentage === null ? derivedPercentage : percentage;
    const derivedRemaining = remaining === null && used !== null &&
        limit !== null ? limit - used : null;
    const effectiveRemaining = remaining === null ? derivedRemaining : remaining;
    const reset = resolveReset(value, now);

    return {
        label,
        used,
        remaining: effectiveRemaining,
        limit,
        percentage: effectivePercentage,
        unlimited: value.unlimited === true,
        limitReached: value.limit_reached === true,
        allowed: value.allowed === false ? false : null,
        creditsAvailable: value.has_credits === false ? false : null,
        reset,
    };
}

function addWindow(windows, seen, value, label, now) {
    if (!isRecord(value) || seen.has(value))
        return;
    const model = windowModel(value, label, now);
    if (model) {
        seen.add(value);
        windows.push(model);
    }
}

function collectWindowContainer(windows, seen, container, prefix, now, depth = 0) {
    if (!isRecord(container) || depth > 3 || !isSafeObject(container))
        return;

    const primaryLabel = prefix ? `${prefix} — primary window` : 'Primary window';
    const secondaryLabel = prefix ? `${prefix} — secondary window` : 'Secondary window';
    const before = windows.length;
    addWindow(windows, seen, container.primary_window, primaryLabel, now);
    addWindow(windows, seen, container.secondary_window, secondaryLabel, now);

    if (isRecord(container.rate_limit))
        collectWindowContainer(windows, seen, container.rate_limit, prefix, now, depth + 1);

    if (isRecord(container.usage))
        collectWindowContainer(windows, seen, container.usage, prefix, now, depth + 1);

    if (isRecord(container.window))
        collectWindowContainer(windows, seen, container.window, prefix, now, depth + 1);

    const limits = container.limits;
    if (Array.isArray(limits)) {
        limits.slice(0, 8).forEach((item, index) => {
            collectWindowContainer(
                windows, seen, item,
                prefix ? `${prefix} — limit ${index + 1}` : `Limit ${index + 1}`,
                now, depth + 1);
        });
    } else if (isRecord(limits)) {
        collectWindowContainer(windows, seen, limits, prefix || 'Usage limit', now, depth + 1);
    }

    if (windows.length === before && hasWindowValues(container))
        addWindow(windows, seen, container, prefix || 'Usage limit', now);
}

/**
 * Convert the safe, normalized response into display-oriented limit models.
 */
export function mapUsageData(data, options = {}) {
    const now = options.now instanceof Date && !Number.isNaN(options.now.getTime())
        ? options.now
        : new Date();
    const windows = [];
    const seen = new Set();

    if (!isRecord(data))
        return windows;

    collectWindowContainer(windows, seen, data, '', now);
    if (isRecord(data.rate_limit))
        collectWindowContainer(windows, seen, data.rate_limit, '', now);
    if (isRecord(data.codex))
        collectWindowContainer(windows, seen, data.codex, 'Codex', now);
    if (isRecord(data.credits))
        addWindow(windows, seen, data.credits, 'Credits', now);
    if (isRecord(data.limits))
        collectWindowContainer(windows, seen, data.limits, 'Usage limit', now);

    return windows;
}

function usageText(limit, locale) {
    const used = formatNumber(limit.used, locale);
    const percentage = formatPercent(limit.percentage, locale);
    const remaining = formatNumber(limit.remaining, locale);
    const maximum = formatNumber(limit.limit, locale);
    const parts = [];
    let usedPart = null;

    if (limit.unlimited) {
        parts.push('Unlimited');
    } else {
        if (limit.creditsAvailable === false)
            parts.push('No credits available');
        if (limit.allowed === false)
            parts.push('Unavailable');

        if (used !== null && maximum !== null)
            usedPart = `Used ${used} / ${maximum}`;
        else if (used !== null)
            usedPart = `Used ${used}`;
        else if (percentage !== null)
            usedPart = `Used ${percentage}`;

        if (usedPart !== null && used !== null && percentage !== null && maximum !== null)
            usedPart += ` (${percentage})`;
        if (usedPart !== null)
            parts.push(usedPart);

        if (remaining !== null)
            parts.push(`Remaining ${remaining}`);
        else if (percentage !== null)
            parts.push(`Remaining ${formatPercent(100 - limit.percentage, locale)}`);

        if (limit.limitReached)
            parts.push('Limit reached');
    }

    if (limit.reset) {
        const reset = formatDateTime(limit.reset, locale);
        if (reset !== null)
            parts.push(`Resets ${reset}`);
    }

    return parts.length ? parts.join(' · ') : 'Details unavailable';
}

function statusText(state, locale) {
    const status = typeof state.status === 'string' ? state.status : 'unavailable';
    const label = STATUS_LABELS[status] || STATUS_LABELS.unavailable;
    const updated = formatDateTime(state.lastUpdated, locale);

    if (status === 'ok')
        return updated ? `${label} · Updated ${updated}` : `${label} · Update time unavailable`;
    if (status === 'cached')
        return updated ? `${label} · Last updated ${updated}` : `${label} · Update time unavailable`;
    if (status === 'expired')
        return 'Session expired · Reauthenticate to update limits';
    if (status === 'no-credentials')
        return 'Authentication required · Reauthenticate to view limits';
    return updated
        ? `${label} · Showing last update from ${updated}`
        : `${label} · Try updating again`;
}

/**
 * Build all strings consumed by the GNOME menu.  The returned action flags
 * let the UI keep the correct recovery actions visible for each state.
 */
export function formatUsageState(state, options = {}) {
    const locale = options.locale;
    const now = options.now instanceof Date && !Number.isNaN(options.now.getTime())
        ? options.now
        : new Date();
    const safeState = isRecord(state) ? state : {};
    const limits = mapUsageData(safeState.data, {now});
    const stale = safeState.stale === true ||
        safeState.status === 'cached' ||
        safeState.status === 'unavailable' ||
        safeState.status === 'expired';
    const lines = [];

    if (stale && limits.length > 0)
        lines.push('Data is outdated');
    else if (safeState.status === 'unavailable')
        lines.push('Usage data unavailable');

    if (limits.length === 0) {
        lines.push(safeState.status === 'expired'
            ? 'Reauthenticate to load usage limits'
            : 'No usage limits available');
    } else {
        limits.forEach(limit => lines.push(`${limit.label}: ${usageText(limit, locale)}`));
    }

    return {
        statusText: statusText(safeState, locale),
        lines,
        stale,
        hasData: limits.length > 0,
        actions: {
            refresh: true,
            reauthenticate: true,
        },
    };
}

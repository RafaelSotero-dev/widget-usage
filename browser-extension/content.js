'use strict';

const SESSION_ENDPOINT = '/api/auth/session';
const MAX_SESSION_RESPONSE_BYTES = 256 * 1024;
const SESSION_FETCH_TIMEOUT_MILLISECONDS = 5000;
const BACKGROUND_RESPONSE_TIMEOUT_MILLISECONDS = 10000;
let requestInFlight = false;

function isValidToken(value) {
    return typeof value === 'string' && value.length > 0 &&
        value.length <= 16384 && /^[\x21-\x7e]+$/.test(value);
}

function isRequestMessage(message) {
    return message && typeof message === 'object' &&
        !Array.isArray(message) && message.type === 'request-token' &&
        Object.keys(message).length === 1;
}

async function readBoundedResponse(response) {
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) &&
        declaredLength > MAX_SESSION_RESPONSE_BYTES)
        return null;

    if (!response.body || typeof response.body.getReader !== 'function')
        return null;

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const result = await reader.read();
            if (result.done) {
                chunks.push(decoder.decode());
                return chunks.join('');
            }
            total += result.value.byteLength;
            if (total > MAX_SESSION_RESPONSE_BYTES) {
                await reader.cancel();
                return null;
            }
            chunks.push(decoder.decode(result.value, {stream: true}));
        }
    } finally {
        reader.releaseLock();
    }
}

async function getAccessToken() {
    if (location.origin !== 'https://chatgpt.com')
        return {token: null, error: 'session-unavailable'};

    let response;
    let timeoutId = 0;
    const controller = new AbortController();
    try {
        timeoutId = setTimeout(
            () => controller.abort(), SESSION_FETCH_TIMEOUT_MILLISECONDS);
        response = await fetch(SESSION_ENDPOINT, {
            credentials: 'include',
            cache: 'no-store',
            redirect: 'error',
            signal: controller.signal,
        });
        if (!response.ok)
            return {token: null, error: 'session-unavailable'};
        const rawSession = await readBoundedResponse(response);
        if (rawSession === null)
            return {token: null, error: 'session-unavailable'};
        const session = JSON.parse(rawSession);
        const token = session && session.accessToken;
        if (!isValidToken(token))
            return {token: null, error: 'session-unavailable'};
        return {token};
    } catch (_) {
        return {token: null, error: 'session-unavailable'};
    } finally {
        if (timeoutId)
            clearTimeout(timeoutId);
    }
}

function sendTokenToBackground(token) {
    return new Promise(resolve => {
        let settled = false;
        const timeoutId = setTimeout(() => {
            settled = true;
            resolve({ok: false, error: 'transfer-failed'});
        }, BACKGROUND_RESPONSE_TIMEOUT_MILLISECONDS);
        const finish = result => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timeoutId);
            resolve(result);
        };
        try {
            chrome.runtime.sendMessage({type: 'access-token', token}, response => {
                const nativeError = chrome.runtime.lastError;
                if (nativeError || !response ||
                    (response.ok !== true && response.ok !== false)) {
                    finish({ok: false, error: 'transfer-failed'});
                    return;
                }
                finish({
                    ok: response.ok === true,
                    ...(response.ok === true
                        ? {}
                        : {error: response.error || 'transfer-failed'}),
                });
            });
        } catch (_) {
            finish({ok: false, error: 'transfer-failed'});
        }
    });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!isRequestMessage(message) || requestInFlight) {
        sendResponse({ok: false});
        return false;
    }

    requestInFlight = true;
    let token = null;
    getAccessToken().then(value => {
        token = value.token;
        if (!token) {
            sendResponse({
                ok: false,
                error: value.error || 'session-unavailable',
            });
            return;
        }
        return sendTokenToBackground(token).then(result => sendResponse(result));
    }).catch(() => {
        sendResponse({ok: false, error: 'transfer-failed'});
    }).finally(() => {
        token = null;
        requestInFlight = false;
    });
    return true;
});

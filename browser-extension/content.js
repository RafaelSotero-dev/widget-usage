'use strict';

const SESSION_ENDPOINT = '/api/auth/session';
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

async function getAccessToken() {
    if (location.origin !== 'https://chatgpt.com')
        return {token: null, error: 'session-unavailable'};

    let response;
    try {
        response = await fetch(SESSION_ENDPOINT, {
            credentials: 'include',
            cache: 'no-store',
            redirect: 'error',
        });
        if (!response.ok)
            return {token: null, error: 'session-unavailable'};
        const session = await response.json();
        const token = session && session.accessToken;
        if (!isValidToken(token))
            return {token: null, error: 'session-unavailable'};
        return {token};
    } catch (_) {
        return {token: null, error: 'session-unavailable'};
    }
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
        return new Promise(resolve => {
            chrome.runtime.sendMessage({type: 'access-token', token}, response => {
                const nativeError = chrome.runtime.lastError;
                if (nativeError || !response ||
                    (response.ok !== true && response.ok !== false)) {
                    resolve({ok: false, error: 'transfer-failed'});
                    return;
                }
                resolve({
                    ok: response.ok === true,
                    ...(response.ok === true
                        ? {}
                        : {error: response.error || 'transfer-failed'}),
                });
            });
        }).then(result => sendResponse(result));
    }).catch(() => {
        sendResponse({ok: false, error: 'transfer-failed'});
    }).finally(() => {
        token = null;
        requestInFlight = false;
    });
    return true;
});

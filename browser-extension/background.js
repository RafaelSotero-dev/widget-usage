'use strict';

const NATIVE_HOST = 'com.widget_usage';
const CHATGPT_ORIGIN = 'https://chatgpt.com';
const MAX_TOKEN_BYTES = 16384;
const NATIVE_RESPONSE_TIMEOUT_MILLISECONDS = 10000;
let transferInFlight = false;

const FEEDBACK = {
    'not-chatgpt': 'Open chatgpt.com in the dedicated profile first',
    'bridge-not-loaded':
        'Widget Usage token bridge is not loaded on this page',
    'session-unavailable':
        'No authenticated ChatGPT session was available; sign in manually first',
    'native-host-not-found':
        'Widget Usage Native Messaging host was not found; reinstall the bridge and restart Brave',
    'native-host-unavailable':
        'Widget Usage Native Messaging host could not start; restart Brave and check the bridge installation',
    'transfer-failed':
        'Widget Usage token transfer failed; retry the extension action',
    'refresh-failed':
        'The token was stored, but Widget Usage could not refresh; check the service and retry',
    'transfer-in-progress':
        'Widget Usage token transfer is already in progress',
    transferred:
        'Widget Usage token transferred; the widget should refresh shortly',
};
Object.freeze(FEEDBACK);

function hasOnlyKeys(value, keys) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const actual = Object.keys(value).sort();
    return actual.length === keys.length &&
        actual.every((key, index) => key === keys.slice().sort()[index]);
}

function feedback(tabId, code) {
    if (typeof tabId !== 'number')
        return;
    const title = Object.prototype.hasOwnProperty.call(FEEDBACK, code)
        ? FEEDBACK[code]
        : FEEDBACK['transfer-failed'];
    // The title is deliberately the only feedback channel: it contains
    // fixed diagnostic text and never includes browser or host errors.
    try {
        chrome.action.setTitle({tabId, title});
    } catch (_) {
        // A tab can disappear while the action is being processed.
    }
}

function nativeErrorCode(message) {
    // Chromium's native-messaging error text is intentionally not exposed.
    // Only the stable "host not found" class is classified for user feedback.
    if (typeof message === 'string' &&
        /native messaging host (?:was )?not found|could not find/i.test(message))
        return 'native-host-not-found';
    return 'native-host-unavailable';
}

function nativeResponseError(response) {
    if (!response || typeof response !== 'object' ||
        Array.isArray(response) || typeof response.ok !== 'boolean')
        return 'transfer-failed';
    if (response.ok === true)
        return hasOnlyKeys(response, ['ok']) ? null : 'transfer-failed';
    if (hasOnlyKeys(response, ['ok']))
        return 'transfer-failed';
    return hasOnlyKeys(response, ['ok', 'error']) &&
        response.error === 'service-unavailable'
        ? 'refresh-failed'
        : 'transfer-failed';
}

function isChatGPTUrl(value) {
    if (typeof value !== 'string')
        return false;
    try {
        return new URL(value).origin === CHATGPT_ORIGIN;
    } catch (_) {
        return false;
    }
}

function isValidToken(value) {
    if (typeof value !== 'string' || value.length === 0 ||
        value.length > MAX_TOKEN_BYTES || !/^[\x21-\x7e]+$/.test(value))
        return false;
    return new TextEncoder().encode(value).length <= MAX_TOKEN_BYTES;
}

function senderIsChatGPT(sender) {
    return Boolean(sender && sender.id === chrome.runtime.id &&
        sender.tab && isChatGPTUrl(sender.tab.url));
}

function sendTokenToHost(token) {
    return new Promise(resolve => {
        let settled = false;
        const timeoutId = setTimeout(() => {
            settled = true;
            resolve({ok: false, error: 'native-host-unavailable'});
        }, NATIVE_RESPONSE_TIMEOUT_MILLISECONDS);
        const finish = result => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timeoutId);
            resolve(result);
        };
        try {
            chrome.runtime.sendNativeMessage(
                NATIVE_HOST,
                {type: 'access-token', token},
                response => {
                    const nativeError = chrome.runtime.lastError;
                    if (nativeError) {
                        finish({
                            ok: false,
                            error: nativeErrorCode(nativeError.message),
                        });
                        return;
                    }
                    const error = nativeResponseError(response);
                    if (error) {
                        finish({ok: false, error});
                        return;
                    }
                    finish({ok: true});
                });
        } catch (_) {
            finish({ok: false, error: 'native-host-unavailable'});
        }
    });
}

chrome.action.onClicked.addListener(tab => {
    if (!tab || typeof tab.id !== 'number')
        return;
    if (!isChatGPTUrl(tab.url)) {
        feedback(tab.id, 'not-chatgpt');
        return;
    }
    chrome.tabs.sendMessage(tab.id, {type: 'request-token'}, response => {
        const nativeError = chrome.runtime.lastError;
        if (nativeError) {
            feedback(tab.id, 'bridge-not-loaded');
            return;
        }
        // The content script returns only a bounded status code. Do not
        // display or forward the browser's raw error text.
        const result = response;
        if (!result || result.ok !== true) {
            feedback(tab.id, result?.error || 'transfer-failed');
            return;
        }
        feedback(tab.id, 'transferred');
    });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!senderIsChatGPT(sender) || !message ||
        typeof message !== 'object' || Array.isArray(message) ||
        message.type !== 'access-token' ||
        !hasOnlyKeys(message, ['type', 'token']) ||
        !isValidToken(message.token)) {
        sendResponse({ok: false});
        return false;
    }

    if (transferInFlight) {
        sendResponse({ok: false, error: 'transfer-in-progress'});
        return false;
    }

    transferInFlight = true;
    let token = message.token;
    sendTokenToHost(token).then(ok => {
        token = null;
        transferInFlight = false;
        sendResponse(ok);
    }).catch(() => {
        token = null;
        transferInFlight = false;
        sendResponse({ok: false, error: 'transfer-failed'});
    });
    return true;
});

#!/usr/bin/env node
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const contentSource = await readFile(
    new URL('../browser-extension/content.js', import.meta.url), 'utf8');

test('aborts the session fetch on its deadline and returns a fixed error', async () => {
    let aborted = false;
    let cleared = false;
    const context = {
        AbortController,
        TextDecoder,
        TextEncoder,
        clearTimeout: () => {
            cleared = true;
        },
        setTimeout: callback => {
            callback();
            return 1;
        },
        location: {origin: 'https://chatgpt.com'},
        fetch: (_url, options) => {
            aborted = options.signal.aborted;
            return Promise.reject(new Error('request aborted'));
        },
        chrome: {
            runtime: {
                lastError: null,
                onMessage: {addListener() {}},
            },
        },
    };
    vm.runInNewContext(contentSource, context, {
        filename: 'browser-extension/content.js',
    });

    const result = await context.getAccessToken();
    assert.equal(result.token, null);
    assert.equal(result.error, 'session-unavailable');
    assert.equal(aborted, true);
    assert.equal(cleared, true);
});

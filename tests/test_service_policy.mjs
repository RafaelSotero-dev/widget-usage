#!/usr/bin/env node
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(
    new URL('../service/policy.js', import.meta.url), 'utf8');
const policy = {};
vm.runInNewContext(source, policy, {filename: 'service/policy.js'});

test('sanitizes usage data with an allowlist and bounded traversal', () => {
    const clean = policy.sanitize({
        primary_window: {
            used: 15,
            limit: 40,
            reset_at: '2030-01-02T03:04:05Z',
            account: 'private@example.invalid',
            token: 'not-a-credential',
            message: 'not displayed',
        },
        email: 'private@example.invalid',
        nested: {used: 999},
        values: [1, 'ignored', {remaining: 25}],
        unsafeNumber: Number.POSITIVE_INFINITY,
    });

    assert.deepEqual(JSON.parse(JSON.stringify(clean)), {
        primary_window: {
            used: 15,
            limit: 40,
            reset_at: '2030-01-02T03:04:05Z',
        },
    });
    assert.equal(policy.sanitize({email: 'private@example.invalid'}), undefined);
    assert.equal(
        policy.sanitize({used: {deep: {deeper: {value: 1}}}}),
        undefined);
});

test('rejects malformed or expanded IPC commands', () => {
    for (const command of [
        'get_state', 'refresh', 'credentials-updated', 'reauthenticate',
    ])
        assert.equal(policy.isValidIpcMessage({command}), true);

    for (const message of [
        null,
        {},
        {command: 'unknown'},
        {command: 'refresh', token: 'unexpected'},
        {command: 1},
        ['refresh'],
    ])
        assert.equal(policy.isValidIpcMessage(message), false);
});

test('doubles transient retry delay without exceeding the cap', () => {
    assert.equal(policy.INTERVAL_SECONDS, 120);
    assert.equal(policy.nextBackoff(120), 240);
    assert.equal(policy.nextBackoff(240), 480);
    assert.equal(policy.nextBackoff(1799), 1800);
    assert.equal(policy.nextBackoff(1800), 1800);
    assert.equal(policy.nextBackoff(30 * 60), 30 * 60);
});

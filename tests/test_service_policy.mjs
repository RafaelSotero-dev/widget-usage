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
    const noisyWindow = Object.fromEntries(
        Array.from({length: 80}, (_, index) => [`unknown_${index}`, index]));
    noisyWindow.remaining = 7;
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
        usage: noisyWindow,
    });

    assert.deepEqual(JSON.parse(JSON.stringify(clean)), {
        primary_window: {
            used: 15,
            limit: 40,
            reset_at: '2030-01-02T03:04:05Z',
        },
        usage: {remaining: 7},
    });
    assert.equal(policy.sanitize({email: 'private@example.invalid'}), undefined);
    assert.equal(
        policy.sanitize({used: {deep: {deeper: {value: 1}}}}),
        undefined);
});

test('keeps the public state boundary free of sensitive and diagnostic fields', () => {
    const publicState = policy.publicState({
        status: 'ok',
        lastUpdated: '2030-01-01T00:00:00Z',
        stale: false,
        error: 'raw-response-error',
        rawResponse: 'must-not-cross-ipc',
        data: {
            account_id: 'synthetic-account',
            authorization: 'Bearer synthetic-token',
            primary_window: {remaining: 5},
        },
    });

    assert.deepEqual(JSON.parse(JSON.stringify(publicState)), {
        status: 'ok',
        lastUpdated: '2030-01-01T00:00:00Z',
        stale: false,
        error: null,
        data: {primary_window: {remaining: 5}},
    });
    assert.equal(policy.isValidAccessToken('token-without-whitespace'), true);
    assert.equal(policy.isValidAccessToken('token with whitespace'), false);
});

test('blocks queued refreshes after 401/403 until credentials are updated', () => {
    for (const status of [401, 403]) {
        const gate = new policy.RefreshGate();
        const epoch = gate.begin();
        assert.equal(typeof epoch, 'number');
        assert.equal(gate.begin(), null);
        assert.equal(gate.queued, true);
        const updatedEpoch = gate.credentialsUpdated();
        assert.equal(updatedEpoch, epoch + 1);
        assert.equal(gate.begin(), null);
        assert.equal(gate.queued, true);
        assert.equal(gate.markExpired(epoch, status), false);
        assert.equal(gate.complete(epoch), true);
        assert.equal(gate.queued, false);
        const newEpoch = gate.begin();
        assert.equal(newEpoch, updatedEpoch);
        assert.equal(gate.markExpired(newEpoch, status), true);
        assert.equal(gate.complete(newEpoch), false);
        gate.credentialsUpdated();
        assert.equal(gate.begin(), updatedEpoch + 1);
    }
    const transient = new policy.RefreshGate();
    const transientEpoch = transient.begin();
    assert.equal(transient.begin(), null);
    assert.equal(transient.markExpired(transientEpoch, 500), false);
    assert.equal(transient.complete(transientEpoch), true);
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

test('uses one 4096-byte IPC frame limit including the newline delimiter', () => {
    assert.equal(policy.MAX_IPC_FRAME_BYTES, 4096);
    assert.equal(policy.fitsIpcFrame('x'.repeat(4095)), true);
    assert.equal(policy.fitsIpcFrame('x'.repeat(4096)), false);
});

test('doubles transient retry delay without exceeding the cap', () => {
    assert.equal(policy.INTERVAL_SECONDS, 120);
    assert.equal(policy.nextBackoff(120), 240);
    assert.equal(policy.nextBackoff(240), 480);
    assert.equal(policy.nextBackoff(1799), 1800);
    assert.equal(policy.nextBackoff(1800), 1800);
    assert.equal(policy.nextBackoff(30 * 60), 30 * 60);
});

test('retries a temporarily unavailable saved credential with bounded backoff', () => {
    assert.equal(policy.INITIAL_CREDENTIAL_RETRY_SECONDS, 5);
    assert.equal(policy.nextCredentialRetry(5), 10);
    assert.equal(policy.nextCredentialRetry(10), 20);
    assert.equal(policy.nextCredentialRetry(60), 120);
    assert.equal(policy.nextCredentialRetry(120), 120);
});

#!/usr/bin/env node
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {
    formatDateTime,
    formatPercent,
    formatUsageState,
    mapUsageData,
} from '../extension/presentation.js';

const FIXTURE_ROOT = new URL('./fixtures/', import.meta.url);

async function fixture(name) {
    const contents = await readFile(new URL(name, FIXTURE_ROOT), 'utf8');
    return JSON.parse(contents);
}

test('maps known primary, secondary and Codex windows only', async () => {
    const data = await fixture('presentation-complete.json');
    const limits = mapUsageData(data, {
        now: new Date('2030-01-01T00:00:00Z'),
    });

    assert.deepEqual(limits.map(limit => limit.label), [
        'Primary window',
        'Secondary window',
        'Codex — primary window',
    ]);
    assert.equal(limits[0].used, 15);
    assert.equal(limits[0].remaining, 25);
    assert.equal(limits[0].percentage, 37.5);
    assert.equal(limits[0].reset.toISOString(), '2030-01-02T03:04:05.000Z');
    assert.equal(limits[1].remaining, 20);
    assert.equal(limits[1].reset.toISOString(), '2030-01-01T01:00:00.000Z');
    assert.equal(limits[2].limit, 10);
    const text = formatUsageState({
        status: 'ok',
        stale: false,
        lastUpdated: '2030-01-01T00:00:00Z',
        data,
    }, {locale: 'en-US', now: new Date('2030-01-01T00:00:00Z')});
    assert.match(text.lines.join('\n'), /Resets .*2030/);
    assert.ok(!text.lines.join('\n').includes('account'));
});

test('maps credits balance as remaining without exposing its container', () => {
    const limits = mapUsageData({
        credits: {
            has_credits: true,
            balance: 7.5,
            unknown: 'ignored',
        },
    });

    assert.equal(limits.length, 1);
    assert.equal(limits[0].label, 'Credits');
    assert.equal(limits[0].remaining, 7.5);
});

test('formats percentages and dates with the requested locale', () => {
    assert.equal(formatPercent(37.5, 'en-US'), '37.5%');
    assert.equal(formatPercent(37.5, 'pt-BR'), '37,5%');
    assert.match(
        formatDateTime('2030-01-02T03:04:05Z', 'en-US'),
        /2030/);
});

test('renders incomplete data without walking unknown fields', async () => {
    const data = await fixture('presentation-incomplete.json');
    const presentation = formatUsageState({
        status: 'ok',
        stale: false,
        lastUpdated: '2030-01-01T00:00:00Z',
        data,
    }, {
        locale: 'en-US',
        now: new Date('2030-01-01T00:00:00Z'),
    });

    assert.equal(presentation.hasData, true);
    assert.match(presentation.lines[0], /Primary window/);
    assert.match(presentation.lines[0], /Used 12.5%/);
    assert.match(presentation.lines[0], /Remaining 87.5%/);
    assert.ok(!presentation.lines.join('\n').includes('account'));
    assert.ok(!presentation.lines.join('\n').includes('secret'));
});

test('marks cached, unavailable and expired states and keeps recovery actions', () => {
    for (const status of ['cached', 'unavailable', 'expired']) {
        const presentation = formatUsageState({
            status,
            stale: true,
            lastUpdated: '2030-01-01T00:00:00Z',
            data: null,
        }, {
            locale: 'en-US',
            now: new Date('2030-01-01T00:00:00Z'),
        });
        assert.equal(presentation.stale, true);
        assert.equal(presentation.actions.refresh, true);
        assert.equal(presentation.actions.reauthenticate, true);
        assert.match(presentation.lines[0], /unavailable|No usage|Reauthenticate/);
    }

    const expired = formatUsageState({
        status: 'expired',
        stale: true,
        data: null,
    });
    assert.match(expired.statusText, /Session expired/);
    assert.match(expired.statusText, /Reauthenticate/);
});

test('names cached data and unavailable data distinctly', async () => {
    const data = await fixture('presentation-incomplete.json');
    const cached = formatUsageState({
        status: 'cached',
        stale: true,
        lastUpdated: '2030-01-01T00:00:00Z',
        data,
    }, {locale: 'en-US'});
    const unavailable = formatUsageState({
        status: 'unavailable',
        stale: true,
        data: null,
    }, {locale: 'en-US'});

    assert.match(cached.statusText, /Cached usage limits/);
    assert.equal(cached.lines[0], 'Data is outdated');
    assert.match(unavailable.statusText, /Usage unavailable/);
    assert.equal(unavailable.lines[0], 'Usage data unavailable');
});

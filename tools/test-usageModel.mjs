#!/usr/bin/env node
// Unit tests for the pure usage model. Runs under plain node (no GI):
//   node tools/test-usageModel.mjs
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {
    normalizeWindows, normalizeSpend, apiSeverityLevel, limitLabel, limitKey,
    selectPanelWindows, windowTag, migratePanelWindows, groupPanelWindows, tierIconName,
    shownPercent, pacePercent, shownPace, PANEL_SELECTORS, TIER_ICONS,
    usageFileProblem, USAGE_FILE_MAX_AGE_MS, expireWindow,
} from '../src/lib/usageModel.js';

let passed = 0;
const test = (name, fn) => {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
};

// --- severity mapping ---
test('apiSeverityLevel maps the three known values + falls back to ok', () => {
    assert.equal(apiSeverityLevel('critical'), 'crit');
    assert.equal(apiSeverityLevel('warning'), 'warn');
    assert.equal(apiSeverityLevel('normal'), 'ok');
    assert.equal(apiSeverityLevel('something-new'), 'ok');
    assert.equal(apiSeverityLevel(undefined), 'ok');
});

// --- new limits[] shape (real payload, model scoped to Fable at 100%) ---
const live = {
    five_hour: {utilization: 8.0, resets_at: '2026-07-13T07:40:00+00:00'},
    seven_day: {utilization: 64.0, resets_at: '2026-07-15T14:00:00+00:00'},
    seven_day_opus: null,
    tangelo: null,
    limits: [
        {kind: 'session', group: 'session', percent: 8, severity: 'normal', resets_at: '2026-07-13T07:40:00+00:00', scope: null, is_active: false},
        {kind: 'weekly_all', group: 'weekly', percent: 64, severity: 'normal', resets_at: '2026-07-15T14:00:00+00:00', scope: null, is_active: false},
        {kind: 'weekly_scoped', group: 'weekly', percent: 100, severity: 'critical', resets_at: '2026-07-15T14:00:00+00:00', scope: {model: {id: null, display_name: 'Fable'}, surface: null}, is_active: true},
    ],
    spend: {
        used: {amount_minor: 41654, currency: 'USD', exponent: 2},
        limit: {amount_minor: 50000, currency: 'USD', exponent: 2},
        percent: 83, severity: 'warning', enabled: true,
    },
    extra_usage: {is_enabled: true, monthly_limit: 50000, used_credits: 41654.0, utilization: 83.308, currency: 'USD', decimal_places: 2},
};

test('normalizeWindows prefers limits[] and surfaces the scoped Fable window', () => {
    const ws = normalizeWindows(live);
    assert.equal(ws.length, 3, 'three windows');
    // ordered: session, weekly_all, weekly_scoped
    assert.deepEqual(ws.map(w => w.role), ['session', 'weekly', 'scoped']);
    assert.deepEqual(ws.map(w => w.label), ['5-hour', '7-day (all models)', '7-day Fable']);
    const fable = ws[2];
    assert.equal(fable.utilization, 100);
    assert.equal(fable.apiLevel, 'crit');
    assert.equal(fable.isActive, true);
    assert.equal(fable.totalSeconds, 7 * 24 * 3600);
    assert.equal(fable.resetsAt, '2026-07-15T14:00:00+00:00');
    // stable, model-qualified key
    assert.equal(fable.key, 'limit:weekly_scoped:weekly:Fable');
});

test('limits[] entries without a numeric percent are dropped', () => {
    const ws = normalizeWindows({limits: [
        {kind: 'session', group: 'session', percent: 5, severity: 'normal'},
        {kind: 'weekly_scoped', group: 'weekly', percent: null, severity: 'normal', scope: {model: {display_name: 'Ghost'}}},
    ]});
    assert.equal(ws.length, 1);
    assert.equal(ws[0].role, 'session');
});

// --- legacy fallback ---
test('normalizeWindows falls back to legacy keys when limits[] is absent', () => {
    const ws = normalizeWindows({
        five_hour: {utilization: 12, resets_at: 'a'},
        seven_day: {utilization: 40, resets_at: 'b'},
        seven_day_sonnet: {utilization: 22, resets_at: 'c'},
        seven_day_opus: null,
    });
    assert.deepEqual(ws.map(w => w.label), ['5-hour', '7-day', '7-day Sonnet']);
    assert.deepEqual(ws.map(w => w.role), ['session', 'weekly', 'scoped']);
    assert.equal(ws.every(w => w.apiLevel === 'ok'), true);
    assert.equal(ws[0].key, 'legacy:five_hour');
});

test('empty limits[] falls back rather than rendering nothing', () => {
    const ws = normalizeWindows({limits: [], five_hour: {utilization: 3, resets_at: 'x'}});
    assert.equal(ws.length, 1);
    assert.equal(ws[0].role, 'session');
});

test('empty/garbage usage yields no windows without throwing', () => {
    assert.deepEqual(normalizeWindows(null), []);
    assert.deepEqual(normalizeWindows({}), []);
});

// --- labels & keys for unknown future models ---
test('unknown scoped models are humanised, not dropped', () => {
    const e = {kind: 'weekly_scoped', group: 'weekly', percent: 1, scope: {model: {display_name: 'Cinder Cove'}, surface: 'api'}};
    assert.equal(limitLabel(e), '7-day Cinder Cove · Api');
    assert.equal(limitKey(e), 'limit:weekly_scoped:weekly:Cinder Cove:api');
});

// --- spend / extra_usage ---
test('normalizeSpend prefers the structured spend object', () => {
    const s = normalizeSpend(live);
    assert.equal(s.used, 'USD 416.54');
    assert.equal(s.limit, 'USD 500.00');
    assert.equal(s.percent, 83);
    assert.equal(s.level, 'warn');
});

test('normalizeSpend falls back to extra_usage scaled by decimal_places', () => {
    const s = normalizeSpend({extra_usage: {is_enabled: true, monthly_limit: 50000, used_credits: 41654, utilization: 83.3, currency: 'USD', decimal_places: 2}});
    assert.equal(s.used, 'USD 416.54');
    assert.equal(s.limit, 'USD 500.00');
    assert.equal(s.percent, 83);
    assert.equal(s.level, 'ok');
});

test('normalizeSpend returns null when spend is disabled and no extra_usage', () => {
    assert.equal(normalizeSpend({spend: {enabled: false}}), null);
    assert.equal(normalizeSpend({}), null);
});

// --- panel window selection ---
const liveWindows = normalizeWindows(live);
const keys = ws => ws.map(w => w.key);
const SESSION = 'limit:session:session';
const WEEKLY = 'limit:weekly_all:weekly';
const FABLE = 'limit:weekly_scoped:weekly:Fable';

test('selectPanelWindows: each selector alone picks the expected window', () => {
    assert.deepEqual(keys(selectPanelWindows(liveWindows, ['five-hour'])), [SESSION]);
    assert.deepEqual(keys(selectPanelWindows(liveWindows, ['seven-day'])), [WEEKLY]);
    assert.deepEqual(keys(selectPanelWindows(liveWindows, ['scoped'])), [FABLE]);
    // max: Fable is at 100%
    assert.deepEqual(keys(selectPanelWindows(liveWindows, ['max'])), [FABLE]);
    // worst: only Fable is active, so it wins regardless of score
    assert.deepEqual(keys(selectPanelWindows(liveWindows, ['worst'], () => 0)), [FABLE]);
});

test('selectPanelWindows: union keeps role order and drops duplicates', () => {
    // Switch order in the selection must not change the panel order.
    assert.deepEqual(keys(selectPanelWindows(liveWindows, ['scoped', 'five-hour', 'seven-day'])),
        [SESSION, WEEKLY, FABLE]);
    // worst and scoped both resolve to Fable: shown once.
    assert.deepEqual(keys(selectPanelWindows(liveWindows, ['scoped', 'worst'])), [FABLE]);
    assert.deepEqual(keys(selectPanelWindows(liveWindows, PANEL_SELECTORS)), [SESSION, WEEKLY, FABLE]);
});

test('selectPanelWindows: worst uses the caller score over the active pool, else all', () => {
    // No active windows: the score decides across every window.
    const calm = liveWindows.map(w => ({...w, isActive: false}));
    const scoreSession = w => (w.role === 'session' ? 99 : 0);
    assert.deepEqual(keys(selectPanelWindows(calm, ['worst'], scoreSession)), [SESSION]);
});

test('selectPanelWindows: unknown selectors ignored, nothing matched falls back to the first window', () => {
    assert.deepEqual(keys(selectPanelWindows(liveWindows, ['bogus', 'five-hour'])), [SESSION]);
    const noScoped = liveWindows.filter(w => w.role !== 'scoped');
    assert.deepEqual(keys(selectPanelWindows(noScoped, ['scoped'])), [SESSION]);
    assert.deepEqual(keys(selectPanelWindows(liveWindows, [])), [SESSION]);
    assert.deepEqual(selectPanelWindows([], ['five-hour']), []);
    assert.deepEqual(selectPanelWindows(null, ['five-hour']), []);
});

test('windowTag: short tags for the panel', () => {
    assert.deepEqual(liveWindows.map(windowTag), ['5h', '7d', 'Fable']);
    assert.equal(windowTag({role: 'scoped', label: '7-day Cinder Cove · Api'}), 'Cinder Cove');
    assert.equal(windowTag({role: 'scoped', label: '7-day (scoped)'}), 'scoped');
    assert.equal(windowTag({role: 'other', label: 'Usage'}), 'Usage');
});

test('groupPanelWindows: weekly + scoped windows that reset together form one group', () => {
    const w = (key, role, resetsAt) => ({key, role, resetsAt});
    const shape = groups => groups.map(g => g.windows.map(x => x.key));
    const at = (min, sec = '00') => `2026-07-15T14:${String(min).padStart(2, '0')}:${sec}+00:00`;
    // Session stays alone; weekly and scoped share a reset → one group.
    const live = groupPanelWindows([w('s', 'session', at(30)), w('w', 'weekly', at(0)), w('f', 'scoped', at(0))]);
    assert.deepEqual(shape(live), [['s'], ['w', 'f']]);
    assert.deepEqual(live.map(g => g.resetsAt), [at(30), at(0)]);
    // Several scoped windows with the same reset all join the weekly group.
    assert.deepEqual(shape(groupPanelWindows([
        w('w', 'weekly', at(0)), w('f', 'scoped', at(0)), w('o', 'scoped', at(0)),
    ])), [['w', 'f', 'o']]);
    // A session window sharing a reset time is still its own group.
    assert.deepEqual(shape(groupPanelWindows([
        w('s', 'session', at(0)), w('w', 'weekly', at(0)),
    ])), [['s'], ['w']]);
    assert.deepEqual(groupPanelWindows([]), []);
    assert.deepEqual(groupPanelWindows(null), []);
});

test('groupPanelWindows: resets within 5 minutes merge, however they are written', () => {
    const w = (key, role, resetsAt) => ({key, role, resetsAt});
    const shape = groups => groups.map(g => g.windows.map(x => x.key));
    // 4 minutes apart merges, 6 minutes does not.
    assert.deepEqual(shape(groupPanelWindows([
        w('w', 'weekly', '2026-07-15T14:00:00+00:00'), w('f', 'scoped', '2026-07-15T14:04:00+00:00'),
    ])), [['w', 'f']]);
    assert.deepEqual(shape(groupPanelWindows([
        w('w', 'weekly', '2026-07-15T14:00:00+00:00'), w('f', 'scoped', '2026-07-15T14:06:00+00:00'),
    ])), [['w'], ['f']]);
    // Per-window microseconds and a different offset notation are the same reset.
    const mixed = groupPanelWindows([
        w('w', 'weekly', '2026-07-15T14:00:00.076954+00:00'),
        w('f', 'scoped', '2026-07-15T14:00:00.076967Z'),
        w('o', 'scoped', '2026-07-15T16:00:00+02:00'),
    ]);
    assert.deepEqual(shape(mixed), [['w', 'f', 'o']]);
    // The group's reset is its first known one.
    assert.equal(mixed[0].resetsAt, '2026-07-15T14:00:00.076954+00:00');
    // Each window is compared with the group's first reset, so a chain of
    // near-misses (0, +4m, +8m) cannot drift: the third starts a new group.
    assert.deepEqual(shape(groupPanelWindows([
        w('w', 'weekly', '2026-07-15T14:00:00Z'), w('a', 'scoped', '2026-07-15T14:04:00Z'),
        w('b', 'scoped', '2026-07-15T14:08:00Z'),
    ])), [['w', 'a'], ['b']]);
    // A window matching an earlier group joins it, past a group that differs.
    assert.deepEqual(shape(groupPanelWindows([
        w('w', 'weekly', '2026-07-15T14:00:00Z'), w('a', 'scoped', '2026-07-16T09:00:00Z'),
        w('b', 'scoped', '2026-07-15T14:00:00Z'),
    ])), [['w', 'b'], ['a']]);
});

test('groupPanelWindows: a window with no reset time joins the weekly group', () => {
    const w = (key, role, resetsAt) => ({key, role, resetsAt});
    const shape = groups => groups.map(g => g.windows.map(x => x.key));
    const reset = '2026-07-15T14:00:00+00:00';
    // An unused per-model window (no reset yet) sits between two that have one.
    const g = groupPanelWindows([w('w', 'weekly', reset), w('o', 'scoped', null), w('f', 'scoped', reset)]);
    assert.deepEqual(shape(g), [['w', 'o', 'f']]);
    assert.equal(g[0].resetsAt, reset);
    // The group takes the first reset it has, even if its first window has none.
    const late = groupPanelWindows([w('w', 'weekly', null), w('f', 'scoped', 'garbage'), w('o', 'scoped', reset)]);
    assert.deepEqual(shape(late), [['w', 'f', 'o']]);
    assert.equal(late[0].resetsAt, reset);
    // Nothing known at all: still one group, with no countdown.
    const none = groupPanelWindows([w('w', 'weekly', null), w('f', 'scoped', null)]);
    assert.deepEqual(shape(none), [['w', 'f']]);
    assert.equal(none[0].resetsAt, null);
    // A session window with no reset is simply its own group.
    assert.deepEqual(shape(groupPanelWindows([w('s', 'session', null), w('w', 'weekly', reset)])), [['s'], ['w']]);
});

// --- the popup's pace marker ---
test('pacePercent: the share of the window that has passed', () => {
    const HOUR = 3600;
    const reset = '2026-07-15T14:00:00+00:00';
    const before = hours => Date.parse(reset) - hours * HOUR * 1000;
    // One day into a 7-day window: 1/7 of the way.
    assert.ok(Math.abs(pacePercent(reset, 7 * 24 * HOUR, before(6 * 24)) - 100 / 7) < 1e-9);
    // Halfway through the 5-hour session, and just before its end.
    assert.equal(pacePercent(reset, 5 * HOUR, before(2.5)), 50);
    assert.ok(pacePercent(reset, 5 * HOUR, before(0.01)) > 99);
    // The window has only just started.
    assert.equal(pacePercent(reset, 5 * HOUR, before(5)), 0);
    // A reset more than one window away (a clock that runs behind) is the start.
    assert.equal(pacePercent(reset, 5 * HOUR, before(6)), 0);
    // Any timestamp notation the API uses.
    assert.equal(pacePercent('2026-07-15T14:00:00.076954Z', 5 * HOUR, Date.parse('2026-07-15T11:30:00.076954Z')), 50);
});

test('pacePercent: no marker without a reset time, a window length, or once the reset has passed', () => {
    const reset = '2026-07-15T14:00:00+00:00';
    const now = Date.parse('2026-07-15T12:00:00+00:00');
    // A per-model window nobody has used yet has no reset time.
    assert.equal(pacePercent(null, 5 * 3600, now), null);
    assert.equal(pacePercent(undefined, 5 * 3600, now), null);
    assert.equal(pacePercent('garbage', 5 * 3600, now), null);
    // A window of a kind whose length is unknown.
    assert.equal(pacePercent(reset, null, now), null);
    assert.equal(pacePercent(reset, 0, now), null);
    // At or past the reset the usage is stale until the next poll.
    assert.equal(pacePercent(reset, 5 * 3600, Date.parse(reset)), null);
    assert.equal(pacePercent(reset, 5 * 3600, Date.parse(reset) + 1000), null);
});

test('pacePercent: works on normalised windows, and defaults to now', () => {
    const [session, weekly] = normalizeWindows(live);
    const now = Date.parse('2026-07-13T05:10:00+00:00');   // 2.5h before the session reset
    assert.equal(pacePercent(session.resetsAt, session.totalSeconds, now), 50);
    // 2 days and 8h50m before the weekly reset: 4 days 15h10m of 7 days have passed.
    const weeklyPace = pacePercent(weekly.resetsAt, weekly.totalSeconds, now);
    assert.ok(Math.abs(weeklyPace - ((4 * 24 + 15 + 10 / 60) / (7 * 24)) * 100) < 1e-9);
    // Without `now`: the clock, so a reset an hour away in a 5-hour window is at 80%.
    const inAnHour = new Date(Date.now() + 3600 * 1000).toISOString();
    assert.ok(Math.abs(pacePercent(inAnHour, 5 * 3600) - 80) < 0.1);
});

test('tierIconName: most specific artwork, then the base tier, else none', () => {
    assert.equal(tierIconName('MAX'), 'max');
    // No max-20x / max-5x artwork yet: the base tier's icon.
    assert.equal(tierIconName('MAX 20x'), 'max');
    assert.equal(tierIconName('MAX 5x'), 'max');
    assert.equal(tierIconName('PRO'), 'pro');
    assert.equal(tierIconName('TEAM'), 'team');
    assert.equal(tierIconName('ENTERPRISE'), 'enterprise');
    assert.equal(tierIconName('FREE'), 'free');
    // No artwork → no icon (never the Claude spark a second time).
    assert.equal(tierIconName('CLAUDE'), null);
    assert.equal(tierIconName('SOMETHING NEW 3x'), null);
    assert.equal(tierIconName(''), null);
    assert.equal(tierIconName(null), null);
    // Every listed tier resolves to itself.
    for (const name of TIER_ICONS)
        assert.equal(tierIconName(name.toUpperCase().replace(/-/g, ' ')), name);
});

test('TIER_ICONS: every listed tier has its artwork in src/icons', () => {
    for (const name of TIER_ICONS) {
        const file = new URL(`../src/icons/tier-${name}-symbolic.svg`, import.meta.url);
        assert.ok(existsSync(file), `missing ${file.pathname}`);
    }
});

test('migratePanelWindows: seeds the list from the old single choice exactly once', () => {
    const fake = (user, seed) => {
        const writes = [];
        return {
            writes,
            get_user_value: k => (k in user ? user[k] : null),
            get_string: k => user[k],
            set_strv: (k, v) => writes.push([k, v]),
        };
    };
    // Old choice present, new key untouched → migrate.
    let s = fake({'panel-window': 'seven-day'});
    migratePanelWindows(s);
    assert.deepEqual(s.writes, [['panel-windows', ['seven-day']]]);
    // New key already set by the user → leave it alone.
    s = fake({'panel-window': 'seven-day', 'panel-windows': ['five-hour']});
    migratePanelWindows(s);
    assert.deepEqual(s.writes, []);
    // Old key at its default → nothing to migrate.
    s = fake({});
    migratePanelWindows(s);
    assert.deepEqual(s.writes, []);
    // Garbage in the old key is not carried over.
    s = fake({'panel-window': 'nope'});
    migratePanelWindows(s);
    assert.deepEqual(s.writes, []);
});

test('shownPercent: the share used as is, or the share left, rounded and never below 0', () => {
    assert.equal(shownPercent(72.5, false), 72.5);
    assert.equal(shownPercent(104, false), 104);
    assert.equal(shownPercent(0, true), 100);
    assert.equal(shownPercent(100, true), 0);
    // Rounded before the subtraction, so it agrees with the used view's 73%.
    assert.equal(shownPercent(72.5, true), 27);
    assert.equal(shownPercent(27.4, true), 73);
    // A window over its limit reads 0% left, not -4%.
    assert.equal(shownPercent(104, true), 0);
});

test('shownPace: the line is where the fill would be, with usage left shown too', () => {
    assert.equal(shownPace(25, false), 25);
    // One day into the 7-day window, an even rate leaves 6/7.
    assert.ok(Math.abs(shownPace(100 / 7, true) - 600 / 7) < 1e-9);
    assert.equal(shownPace(0, true), 100);
    assert.equal(shownPace(100, true), 0);
    // No marker stays no marker.
    assert.equal(shownPace(null, false), null);
    assert.equal(shownPace(null, true), null);
    // Ahead of pace: past the line when the bar shows the share used, short
    // of it when the bar shows the share left.
    assert.ok(shownPercent(60, false) > shownPace(40, false));
    assert.ok(shownPercent(60, true) < shownPace(40, true));
});

// --- usage file (a profile's local JSON instead of the API) ---
test('usageFileProblem accepts a fresh file with windows', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    const doc = {
        fetched_at: '2026-12-01T11:55:00Z',
        limits: [
            {kind: 'weekly_all', group: 'weekly', percent: 12, severity: 'normal', resets_at: '2026-12-04T09:00:00Z'},
            {kind: 'weekly_scoped', group: 'weekly', percent: 40, severity: 'normal', resets_at: '2026-12-04T09:00:00Z',
                scope: {model: {display_name: 'Fable'}}},
        ],
    };
    assert.equal(usageFileProblem(doc, {now}), null);
    // Without fetched_at or a modification time there is nothing to judge
    // the age by: accepted.
    assert.equal(usageFileProblem({limits: doc.limits}, {now}), null);
});

test('usageFileProblem rejects a stale file, an empty one, and non-objects', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    const limits = [{kind: 'session', group: 'session', percent: 5, resets_at: '2026-12-01T15:00:00Z'}];
    const stale = usageFileProblem({fetched_at: '2026-12-01T11:00:00Z', limits}, {now});
    assert.match(stale, /stale \(last updated 60 min ago\)/);
    // Exactly at the limit is still fine; one minute later is not.
    const edge = new Date(now - USAGE_FILE_MAX_AGE_MS).toISOString();
    assert.equal(usageFileProblem({fetched_at: edge, limits}, {now}), null);
    const late = new Date(now - USAGE_FILE_MAX_AGE_MS - 60 * 1000).toISOString();
    assert.match(usageFileProblem({fetched_at: late, limits}, {now}), /stale \(last updated 31 min ago\)/);
    assert.match(usageFileProblem({fetched_at: '2026-12-01T12:00:00Z', limits: [], stale: true}, {now}), /no usage windows/);
    assert.match(usageFileProblem([], {now}), /usage object/);
    assert.match(usageFileProblem(null, {now}), /usage object/);
});

test('usageFileProblem falls back to the modification time without fetched_at', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    const limits = [{kind: 'session', group: 'session', percent: 5, resets_at: '2026-12-01T15:00:00Z'}];
    const minutesAgo = m => now - m * 60 * 1000;
    // No fetched_at: the modification time decides, with the same limit.
    assert.equal(usageFileProblem({limits}, {now, modifiedAt: minutesAgo(5)}), null);
    assert.equal(usageFileProblem({limits}, {now, modifiedAt: minutesAgo(30)}), null);
    assert.match(usageFileProblem({limits}, {now, modifiedAt: minutesAgo(31)}), /stale \(last updated 31 min ago\)/);
    // A fetched_at that does not parse counts as missing.
    assert.match(usageFileProblem({fetched_at: 'yesterday', limits}, {now, modifiedAt: minutesAgo(45)}), /stale \(last updated 45 min ago\)/);
    // A valid fetched_at wins over the modification time.
    const oldFetch = new Date(minutesAgo(45)).toISOString();
    assert.match(usageFileProblem({fetched_at: oldFetch, limits}, {now, modifiedAt: minutesAgo(1)}), /stale \(last updated 45 min ago\)/);
    const newFetch = new Date(minutesAgo(5)).toISOString();
    assert.equal(usageFileProblem({fetched_at: newFetch, limits}, {now, modifiedAt: minutesAgo(45)}), null);
});

// --- windows past their reset ---
test('expireWindow: a window past its reset reads 0 %, with no reset time and no API severity', () => {
    const now = Date.parse('2026-12-05T12:00:00Z');
    const [w] = normalizeWindows({limits: [
        {kind: 'session', group: 'session', percent: 97, severity: 'critical', is_active: true,
            resets_at: '2026-12-05T02:20:00Z'},
    ]});
    const e = expireWindow(w, now);
    assert.equal(e.utilization, 0);
    assert.equal(e.resetsAt, null);
    assert.equal(e.apiLevel, 'ok');
    assert.equal(e.isActive, false);
    // Everything that says which window it is stays.
    for (const k of ['key', 'label', 'role', 'totalSeconds', 'order'])
        assert.deepEqual(e[k], w[k], k);
    // The original is left alone, so the data can be expired again later.
    assert.equal(w.utilization, 97);
    // Exactly at the reset it is over too.
    assert.equal(expireWindow(w, Date.parse(w.resetsAt)).utilization, 0);
});

test('expireWindow: a window before its reset, or without one, is returned as is', () => {
    const now = Date.parse('2026-12-05T12:00:00Z');
    const [ahead, none] = normalizeWindows({limits: [
        {kind: 'session', group: 'session', percent: 40, resets_at: '2026-12-05T14:00:00Z'},
        {kind: 'weekly_all', group: 'weekly', percent: 0, resets_at: null},
    ]});
    assert.equal(expireWindow(ahead, now), ahead);
    assert.equal(expireWindow(none, now), none);
    const junk = {...ahead, resetsAt: 'not a date'};
    assert.equal(expireWindow(junk, now), junk);
    assert.equal(expireWindow(null, now), null);
});

console.log(`\n${passed} tests passed`);

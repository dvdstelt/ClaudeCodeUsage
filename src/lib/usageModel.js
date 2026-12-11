// Pure data-shaping for the usage endpoint: turns the API payload into the
// ordered list of windows the popup renders, and normalises the spend / extra-
// usage money block. No GI or shell imports, so it runs under plain `node` and
// `gjs` and is unit-testable in isolation (see tools/poll.js and the tests).
//
// The endpoint recently moved its per-window data out of the flat top-level
// keys (`five_hour`, `seven_day`, `seven_day_<model>`) and into a single self-
// describing `limits[]` array, where each entry carries its own `kind`,
// `group`, `percent`, `severity`, `resets_at`, and an optional `scope` naming a
// specific model (e.g. Fable) or surface. We prefer that array when present and
// fall back to the legacy keys for older responses / accounts.

// Window length (seconds) by limit `group`, for the burn-rate projection and
// the popup's pace marker.
const FIVE_HOUR_SECONDS = 5 * 3600;
const SEVEN_DAY_SECONDS = 7 * 24 * 3600;
export const GROUP_SECONDS = {session: FIVE_HOUR_SECONDS, weekly: SEVEN_DAY_SECONDS};

// Map the API's severity string to the extension's internal level. Unknown or
// missing severities are treated as calm ('ok') so a new value never trips the
// gauge red on its own — the computed burn model still colors it.
export function apiSeverityLevel(sev) {
    switch (sev) {
    case 'critical':
        return 'crit';
    case 'warning':
        return 'warn';
    default: // 'normal', unknown, or missing
        return 'ok';
    }
}

// Title-case an API token like "oauth_apps" or "weekly_scoped" → "Oauth Apps".
function humanizeToken(s) {
    return String(s ?? '')
        .split(/[_\s]+/)
        .filter(Boolean)
        .map(w => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
}

// Friendly names for known scoped-model / suffix tokens; anything else is
// title-cased so a model the API adds later still reads sensibly.
const KNOWN_MODEL = {opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', oauth_apps: 'OAuth Apps'};
export function modelLabel(name) {
    return KNOWN_MODEL[name] ?? humanizeToken(name);
}

// Display label for a `limits[]` entry.
export function limitLabel(entry) {
    const model = entry?.scope?.model?.display_name;
    const surface = entry?.scope?.surface;
    let base;
    switch (entry?.kind) {
    case 'session':
        base = '5-hour';
        break;
    case 'weekly_all':
        base = '7-day (all models)';
        break;
    case 'weekly_scoped':
        base = model ? `7-day ${model}` : '7-day (scoped)';
        break;
    default:
        base = humanizeToken(entry?.kind || entry?.group || 'usage');
        if (model)
            base += ` ${model}`;
    }
    if (surface)
        base += ` · ${humanizeToken(surface)}`;
    return base;
}

// Stable identity for a `limits[]` entry so a meter can be reused across polls
// and torn down only when the API stops reporting that window.
export function limitKey(entry) {
    const parts = ['limit', entry?.kind ?? '?', entry?.group ?? '?'];
    const model = entry?.scope?.model?.display_name ?? entry?.scope?.model?.id;
    if (model)
        parts.push(model);
    if (entry?.scope?.surface)
        parts.push(entry.scope.surface);
    return parts.join(':');
}

// Coarse role, so the panel-window selector can find "the session window" or
// "the weekly window" without caring which API shape produced it.
function limitRole(entry) {
    if (entry?.kind === 'session' || entry?.group === 'session')
        return 'session';
    if (entry?.kind === 'weekly_all')
        return 'weekly';
    if (entry?.kind === 'weekly_scoped')
        return 'scoped';
    if (entry?.group === 'weekly')
        return 'weekly';
    return 'other';
}

const ROLE_ORDER = {session: 0, weekly: 1, scoped: 2, other: 3};

// A normalised usage window, independent of which API shape it came from:
//   {key, label, role, utilization, resetsAt, totalSeconds, apiLevel, isActive, order}
function fromLimit(entry) {
    const role = limitRole(entry);
    const totalSeconds = GROUP_SECONDS[entry.group] ??
        (role === 'scoped' || role === 'weekly' ? SEVEN_DAY_SECONDS
            : role === 'session' ? FIVE_HOUR_SECONDS : null);
    return {
        key: limitKey(entry),
        label: limitLabel(entry),
        role,
        utilization: Number(entry.percent),
        resetsAt: entry.resets_at ?? null,
        totalSeconds,
        apiLevel: apiSeverityLevel(entry.severity),
        isActive: !!entry.is_active,
        order: ROLE_ORDER[role],
    };
}

function legacyWindow(key, label, role, win, totalSeconds) {
    return {
        key: `legacy:${key}`,
        label,
        role,
        utilization: Number(win.utilization),
        resetsAt: win.resets_at ?? null,
        totalSeconds,
        apiLevel: 'ok',
        isActive: false,
        order: ROLE_ORDER[role],
    };
}

// The ordered list of windows to display. Prefers the self-describing
// `limits[]` array; falls back to the legacy flat keys (`five_hour`,
// `seven_day`, `seven_day_<model>`) for older API responses or accounts that
// still return them. Entries without a numeric utilization are dropped.
export function normalizeWindows(usage) {
    const limits = usage?.limits;
    if (Array.isArray(limits) && limits.length) {
        const out = limits
            .filter(l => l && l.percent != null && Number.isFinite(Number(l.percent)))
            .map(fromLimit);
        if (out.length) {
            out.sort((a, b) => a.order - b.order);
            return out;
        }
    }

    const out = [];
    if (usage?.five_hour)
        out.push(legacyWindow('five_hour', '5-hour', 'session', usage.five_hour, FIVE_HOUR_SECONDS));
    if (usage?.seven_day)
        out.push(legacyWindow('seven_day', '7-day', 'weekly', usage.seven_day, SEVEN_DAY_SECONDS));
    for (const key of Object.keys(usage ?? {})) {
        const m = /^seven_day_(.+)$/.exec(key);
        const win = usage[key];
        if (m && win)
            out.push(legacyWindow(key, `7-day ${modelLabel(m[1])}`, 'scoped', win, SEVEN_DAY_SECONDS));
    }
    return out;
}

// Format a structured minor-unit money amount ({amount_minor, currency,
// exponent}) as e.g. "USD 416.54". Returns null when the amount is missing.
function formatMinor(m) {
    if (!m || !Number.isFinite(Number(m.amount_minor)))
        return null;
    const exp = Number.isFinite(Number(m.exponent)) ? Number(m.exponent) : 2;
    const value = Number(m.amount_minor) / Math.pow(10, exp);
    const cur = m.currency ? `${m.currency} ` : '';
    return `${cur}${value.toFixed(exp)}`;
}

// Normalise the "extra usage" money block. Prefers the structured `spend`
// object (authoritative minor-unit amounts + severity); falls back to the older
// `extra_usage` shape, now scaling by its own `decimal_places` instead of a
// hard-coded /100. Returns {used, limit, percent, level} or null when there is
// nothing to show.
export function normalizeSpend(usage) {
    const spend = usage?.spend;
    if (spend && spend.enabled) {
        const used = formatMinor(spend.used);
        const limit = formatMinor(spend.limit) ?? formatMinor(spend.cap?.money) ?? formatMinor(spend.cap?.credits);
        if (used || limit) {
            return {
                used: used ?? null,
                limit: limit ?? null,
                percent: Number.isFinite(Number(spend.percent)) ? Number(spend.percent) : null,
                level: apiSeverityLevel(spend.severity),
            };
        }
    }

    const xu = usage?.extra_usage;
    if (xu && xu.is_enabled) {
        const places = Number.isFinite(Number(xu.decimal_places)) ? Number(xu.decimal_places) : 2;
        const div = Math.pow(10, places);
        const cur = xu.currency ? `${xu.currency} ` : '';
        const money = v => Number.isFinite(v) ? `${cur}${(v / div).toFixed(places)}` : null;
        const used = money(Number(xu.used_credits));
        const limit = Number(xu.monthly_limit) > 0 ? money(Number(xu.monthly_limit)) : null;
        if (used || limit) {
            return {
                used: used ?? `${cur}${(0).toFixed(places)}`,
                limit,
                percent: Number.isFinite(Number(xu.utilization)) ? Math.round(Number(xu.utilization)) : null,
                level: 'ok',
            };
        }
    }
    return null;
}

// ---- panel window selection ----

// Selectors the `panel-windows` setting accepts, in the order prefs writes
// them. Each picks zero or more of the normalised windows for the panel.
export const PANEL_SELECTORS = ['five-hour', 'seven-day', 'scoped', 'max', 'worst'];

// One-time upgrade from the single-valued `panel-window` key: if the user had
// chosen a window there and has never touched `panel-windows`, seed the new
// list with that choice so the panel keeps showing what it did. Duck-typed
// settings (only get_user_value/get_string/set_strv), so it stays GI-free.
export function migratePanelWindows(settings) {
    if (settings.get_user_value('panel-windows') !== null)
        return;
    if (settings.get_user_value('panel-window') === null)
        return;
    const old = settings.get_string('panel-window');
    if (PANEL_SELECTORS.includes(old))
        settings.set_strv('panel-windows', [old]);
}

// ---- shortcut key ----

// The GSettings key that holds the shortcut, which is also its keybinding name.
// The shell keeps one table of keybinding names for every extension, so the
// name carries the extension's prefix: under the old generic `toggle-menu`,
// whichever extension registered it first took it, and the other's shortcut
// did nothing.
export const TOGGLE_MENU_KEY = 'claude-usage-toggle-menu';

// One-time upgrade from the `toggle-menu` key: if the user had set a shortcut
// there and has never touched the new key, carry it over so the shortcut keeps
// working. Duck-typed settings (only get_user_value/get_strv/set_strv), so it
// stays GI-free.
export function migrateToggleMenu(settings) {
    if (settings.get_user_value(TOGGLE_MENU_KEY) !== null)
        return;
    if (settings.get_user_value('toggle-menu') === null)
        return;
    const old = settings.get_strv('toggle-menu');
    if (old.length)
        settings.set_strv(TOGGLE_MENU_KEY, old);
}

// The windows the panel should show for a list of selectors: the union of
// what each selector picks, de-duplicated by key and kept in the windows'
// own (role) order so the panel always reads session → weekly → per-model.
// `worstScore(w)` ranks windows for the 'worst' selector (the caller supplies
// it because the burn-rate severity model lives in the shell code). Falls
// back to the first window when nothing matched, so a selection that the
// current API response cannot satisfy still shows something.
export function selectPanelWindows(windows, selectors, worstScore = w => Number(w.utilization) || 0) {
    if (!Array.isArray(windows) || !windows.length)
        return [];
    const picked = new Set();
    const highest = pool => pool.reduce((best, w) =>
        (Number(w.utilization) || 0) > (Number(best.utilization) || 0) ? w : best);
    for (const sel of selectors ?? []) {
        switch (sel) {
        case 'five-hour': {
            const w = windows.find(x => x.role === 'session');
            if (w)
                picked.add(w.key);
            break;
        }
        case 'seven-day': {
            const w = windows.find(x => x.role === 'weekly');
            if (w)
                picked.add(w.key);
            break;
        }
        case 'scoped':
            for (const w of windows) {
                if (w.role === 'scoped')
                    picked.add(w.key);
            }
            break;
        case 'max':
            picked.add(highest(windows).key);
            break;
        case 'worst': {
            const active = windows.filter(w => w.isActive);
            const pool = active.length ? active : windows;
            const w = pool.reduce((best, x) => (worstScore(x) > worstScore(best) ? x : best));
            picked.add(w.key);
            break;
        }
        default:
            // Unknown selector (a future value, or a typo in dconf): ignore.
        }
    }
    const out = windows.filter(w => picked.has(w.key));
    return out.length ? out : [windows[0]];
}

// Reset times this close together count as the same reset. The API stamps
// each window separately, so the "same" weekly reset can differ by fractions
// of a second (or be written with another offset notation).
const RESET_MERGE_MS = 5 * 60 * 1000;

const isWeekly = w => w?.role === 'weekly' || w?.role === 'scoped';

// Epoch ms of a reset timestamp, or null when it is missing or unparseable.
function resetMs(iso) {
    const t = iso ? Date.parse(iso) : NaN;
    return Number.isNaN(t) ? null : t;
}

// Splits the panel's windows into display groups: [{windows, resetsAt}]. The
// panel draws its window divider between groups (never inside one) and shows
// one reset countdown per group, after its last gauge, from `resetsAt`.
//
// The 7-day all-models window and the per-model 7-day windows are one weekly
// window in practice, so they share a group when they reset together: a
// weekly/scoped window joins the first weekly group whose reference reset is
// within RESET_MERGE_MS of its own. The reference is the first known reset in
// the group (so a chain of near-misses cannot drift), and it is the group's
// `resetsAt`. A window with no reset time (a per-model window nobody has used
// yet) has no countdown of its own, so it just joins the latest weekly group.
// Every other window (the 5-hour session, unknown roles) is its own group.
export function groupPanelWindows(windows) {
    const groups = [];
    const weekly = []; // {group, ms} for each weekly group, in order
    for (const w of windows ?? []) {
        const ms = resetMs(w.resetsAt);
        if (isWeekly(w)) {
            const home = ms === null
                ? weekly.at(-1)
                : weekly.find(g => g.ms === null || Math.abs(g.ms - ms) <= RESET_MERGE_MS);
            if (home) {
                home.group.windows.push(w);
                if (home.ms === null && ms !== null) {
                    home.ms = ms;
                    home.group.resetsAt = w.resetsAt;
                }
                continue;
            }
        }
        const group = {windows: [w], resetsAt: ms === null ? null : w.resetsAt};
        groups.push(group);
        if (isWeekly(w))
            weekly.push({group, ms});
    }
    return groups;
}

// ---- pace ----

// The utilization (0-100) that an even rate of use would have reached by now,
// which is the share of the window that has passed: one day into a 7-day
// window, 1/7. The popup draws its pace marker there (at shownPace), so a fill
// past the marker is ahead of pace. null when the window has no reset time (a per-model
// window nobody has used yet) or no known length, and once the reset has
// passed, since the usage is stale until the next poll. A reset more than one
// window away (a clock that runs behind) counts as the start of the window.
export function pacePercent(resetsAt, totalSeconds, now = Date.now()) {
    const reset = resetMs(resetsAt);
    if (reset === null || !(totalSeconds > 0))
        return null;
    const remaining = (reset - now) / 1000;
    if (remaining <= 0)
        return null;
    return Math.max(0, (1 - remaining / totalSeconds) * 100);
}

// ---- subscription tier icon ----

// Tiers that have artwork in icons/ (tier-<name>-symbolic.svg). Add a name
// here when adding its file, e.g. 'max-20x' for tier-max-20x-symbolic.svg.
export const TIER_ICONS = ['free', 'pro', 'max', 'team', 'enterprise'];

// Icon name for a tier label ("MAX 20x"), most specific first: "max-20x",
// then the base tier "max" (so a multiplier tier without artwork of its own
// uses its base tier's). null when neither has artwork: the panel then shows
// no tier icon at all.
export function tierIconName(label) {
    const slug = String(label ?? '').trim().toLowerCase().replace(/\s+/g, '-');
    return [slug, slug.split('-')[0]].find(name => TIER_ICONS.includes(name)) ?? null;
}

// Short tag shown before a panel gauge when several windows share the panel:
// "5h", "7d", or the model name of a per-model window ("7-day Fable" → "Fable").
export function windowTag(w) {
    switch (w?.role) {
    case 'session':
        return '5h';
    case 'weekly':
        return '7d';
    case 'scoped':
        return String(w.label ?? '')
            .replace(/^7-day\s+/, '')
            .replace(/\s+·.*$/, '')
            .replace(/^\((.*)\)$/, '$1') || '7d';
    default:
        return String(w?.label ?? '');
    }
}

// The percentage to show for a share used (a window's utilization or the
// extra-usage percent): unchanged, or with "Show usage left" on, the share
// left. That one is rounded first, so the two modes always add up to 100, and
// never goes below 0 for a window over its limit.
export function shownPercent(util, remaining) {
    return remaining ? Math.max(0, 100 - Math.round(util)) : util;
}

// Where the pace marker goes on a bar that fills to shownPercent: the pace
// (pacePercent) as is, or with "Show usage left" on, the share an even rate of
// use leaves by now. So the line is always where the fill would be, and a fill
// ahead of pace is past the line in one mode and short of it in the other.
// Not rounded, so the line moves smoothly. null (no marker) stays null.
export function shownPace(pace, remaining) {
    return pace === null || !remaining ? pace : 100 - pace;
}

// How old a usage file may get before the panel stops trusting it. Something
// outside the extension writes the file (a script on a timer, a proxy), and if
// that writer dies the numbers would otherwise freeze on screen unnoticed.
export const USAGE_FILE_MAX_AGE_MS = 30 * 60 * 1000;

// Checks a usage document read from a local file instead of the API (a
// profile's `usageFile`). The file has the shape of the usage endpoint's
// response, plus an optional top-level `fetched_at` (ISO 8601) saying when its
// writer last refreshed it. Without a valid `fetched_at` the file's
// modification time (`modifiedAt`, ms since the epoch) is used instead, so a
// writer that stopped is noticed either way. Returns null when the document
// can be shown, or a short reason for the panel when it cannot.
export function usageFileProblem(usage, {now = Date.now(), modifiedAt = null, maxAgeMs = USAGE_FILE_MAX_AGE_MS} = {}) {
    if (!usage || typeof usage !== 'object' || Array.isArray(usage))
        return 'Usage file does not hold a usage object';
    const fetchedAt = Date.parse(usage.fetched_at ?? '');
    const updatedAt = Number.isFinite(fetchedAt) ? fetchedAt : modifiedAt;
    if (Number.isFinite(updatedAt) && now - updatedAt > maxAgeMs)
        return `Usage file is stale (last updated ${Math.round((now - updatedAt) / 60000)} min ago)`;
    if (normalizeWindows(usage).length === 0)
        return 'Usage file holds no usage windows yet';
    return null;
}

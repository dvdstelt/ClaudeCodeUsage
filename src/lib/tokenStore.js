// Per-profile OAuth tokens from the in-app (PKCE) sign-in, kept as a JSON
// object in the "profile-tokens" GSettings key, keyed by profile id:
//
//   {"p1abc": {"accessToken": "...", "refreshToken": "...", "expiresAt": 173…,
//              "refreshExpiresAt": 173…}}
//
// Each profile signs in to its own Claude account, so a second profile no
// longer has to borrow the first one's token. Tokens live here rather than in
// the "profiles" key so that reading or rewriting the profile list (labels,
// directories) never has to touch credentials.
//
// Kept free of `resource:///org/gnome/shell` imports, like the other lib
// modules, so prefs and plain gjs can use it too.

// The single-token keys this replaces. Still read once per profile so an
// existing in-app sign-in survives the upgrade (see migrateLegacyToken).
const LEGACY_ACCESS = 'access-token';
const LEGACY_REFRESH = 'refresh-token';
const LEGACY_EXPIRES = 'expires-at';

function loadAll(settings) {
    try {
        const parsed = JSON.parse(settings.get_string('profile-tokens'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

function saveAll(settings, map) {
    settings.set_string('profile-tokens', JSON.stringify(map));
}

// The stored token set for one profile, or null when it has never signed in.
export function getToken(settings, profileId) {
    if (!settings || !profileId)
        return null;
    const entry = loadAll(settings)[profileId];
    return entry?.accessToken ? entry : null;
}

// Stores (or replaces) one profile's tokens. expiresAt (when the access token
// runs out) and refreshExpiresAt (when the refresh token does, and with it the
// whole sign-in) are millisecond timestamps; pass 0 when the endpoint didn't say.
export function setToken(settings, profileId, {accessToken, refreshToken = '', expiresAt = 0, refreshExpiresAt = 0}) {
    if (!settings || !profileId)
        return;
    const map = loadAll(settings);
    map[profileId] = {accessToken, refreshToken, expiresAt, refreshExpiresAt};
    saveAll(settings, map);
}

// A sign-in has a hard end: the refresh token stops working a fixed time after
// Connect (seen: about 27 to 30 days), and renewing it does not move that
// moment. The token endpoint reports what is left as refresh_token_expires_in
// (seconds) in every response. This turns that into a millisecond timestamp,
// or returns `fallback` (the value already stored) when the response doesn't
// carry a usable one.
export function refreshDeadline(response, now, fallback = 0) {
    const seconds = response?.refresh_token_expires_in;
    return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
        ? now + seconds * 1000
        : fallback;
}

// How long before the end the popup starts saying so. Three days still shows
// it on a working day when the end falls on a weekend.
export const SIGN_IN_REMINDER_MS = 3 * 24 * 3600 * 1000;

// The reminder for a sign-in that ends at refreshExpiresAt: null while the end
// is unknown or more than SIGN_IN_REMINDER_MS away, otherwise {msLeft, ended,
// left}, where `left` reads "in 3 days", "in 5 hours" or "within the hour"
// (null once ended). Whole units are rounded down, so it never promises more
// time than there is.
export function signInReminder(refreshExpiresAt, now) {
    if (!refreshExpiresAt)
        return null;
    const msLeft = refreshExpiresAt - now;
    if (msLeft > SIGN_IN_REMINDER_MS)
        return null;
    if (msLeft <= 0)
        return {msLeft, ended: true, left: null};
    const plural = (n, unit) => `in ${n} ${unit}${n === 1 ? '' : 's'}`;
    const days = Math.floor(msLeft / (24 * 3600 * 1000));
    const hours = Math.floor(msLeft / (3600 * 1000));
    const left = days >= 1 ? plural(days, 'day')
        : hours >= 1 ? plural(hours, 'hour')
            : 'within the hour';
    return {msLeft, ended: false, left};
}

// Forgets one profile's tokens (used by Disconnect, and when a profile is
// removed so its credentials don't linger in settings).
export function clearToken(settings, profileId) {
    if (!settings || !profileId)
        return;
    const map = loadAll(settings);
    if (profileId in map) {
        delete map[profileId];
        saveAll(settings, map);
    }
}

// Moves a pre-existing single in-app sign-in onto one profile, once. Before
// per-profile tokens there was one global token set; without this, upgrading
// would silently sign that user out. Only runs when the profile has no token of
// its own, and clears the legacy keys so it can't be claimed twice.
export function migrateLegacyToken(settings, profileId) {
    if (!settings || !profileId)
        return null;
    if (getToken(settings, profileId))
        return null;
    const accessToken = settings.get_string(LEGACY_ACCESS);
    if (!accessToken)
        return null;

    const entry = {
        accessToken,
        refreshToken: settings.get_string(LEGACY_REFRESH),
        expiresAt: Number(settings.get_int64(LEGACY_EXPIRES)) || 0,
    };
    setToken(settings, profileId, entry);
    settings.set_string(LEGACY_ACCESS, '');
    settings.set_string(LEGACY_REFRESH, '');
    settings.set_int64(LEGACY_EXPIRES, 0);
    return entry;
}

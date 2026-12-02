// Pure-node tests for the per-profile token store (no GI, no network):
//   node tools/test-tokenStore.mjs
import {
    getToken, setToken, clearToken, migrateLegacyToken,
    refreshDeadline, signInReminder, SIGN_IN_REMINDER_MS,
} from '../src/lib/tokenStore.js';

let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? (pass++, console.log('  ok  ' + name)) : (fail++, console.log('  FAIL ' + name)); };

// Minimal stand-in for Gio.Settings covering the keys the store touches.
function fakeSettings(init = {}) {
    const s = {'profile-tokens': '{}', 'access-token': '', 'refresh-token': '', 'expires-at': 0, ...init};
    return {
        get_string: k => s[k], set_string: (k, v) => { s[k] = v; },
        get_int64: k => s[k], set_int64: (k, v) => { s[k] = v; },
        _raw: s,
    };
}

let st = fakeSettings();
ok('unknown profile has no token', getToken(st, 'p1') === null);

setToken(st, 'p1', {accessToken: 'A1', refreshToken: 'R1', expiresAt: 123});
ok('token round-trips', getToken(st, 'p1')?.accessToken === 'A1');
ok('other profile still empty', getToken(st, 'p2') === null);

setToken(st, 'p2', {accessToken: 'A2'});
ok('profiles are independent', getToken(st, 'p1').accessToken === 'A1' && getToken(st, 'p2').accessToken === 'A2');
ok('defaults applied', getToken(st, 'p2').refreshToken === '' && getToken(st, 'p2').expiresAt === 0);

clearToken(st, 'p1');
ok('clear removes only that profile', getToken(st, 'p1') === null && getToken(st, 'p2').accessToken === 'A2');

// Malformed settings must not throw.
st = fakeSettings({'profile-tokens': 'not json'});
ok('malformed JSON degrades to empty', getToken(st, 'p1') === null);
st = fakeSettings({'profile-tokens': '[1,2,3]'});
ok('array JSON rejected', getToken(st, 'p1') === null);

// Legacy migration.
st = fakeSettings({'access-token': 'OLD', 'refresh-token': 'OLDR', 'expires-at': 999});
const migrated = migrateLegacyToken(st, 'p1');
ok('legacy token migrates', migrated?.accessToken === 'OLD' && getToken(st, 'p1').refreshToken === 'OLDR');
ok('legacy keys cleared after migration', st._raw['access-token'] === '' && st._raw['expires-at'] === 0);
ok('second profile cannot claim it twice', migrateLegacyToken(st, 'p2') === null);

st = fakeSettings({'access-token': 'OLD'});
setToken(st, 'p1', {accessToken: 'MINE'});
ok('existing token is not overwritten by migration', migrateLegacyToken(st, 'p1') === null && getToken(st, 'p1').accessToken === 'MINE');

st = fakeSettings();
ok('no legacy token to migrate', migrateLegacyToken(st, 'p1') === null);

// The sign-in's hard end (refresh_token_expires_in), which renewing never moves.
st = fakeSettings();
setToken(st, 'p1', {accessToken: 'A', refreshToken: 'R', expiresAt: 5, refreshExpiresAt: 777});
ok('refreshExpiresAt round-trips', getToken(st, 'p1').refreshExpiresAt === 777);
setToken(st, 'p2', {accessToken: 'B'});
ok('refreshExpiresAt defaults to 0 (unknown)', getToken(st, 'p2').refreshExpiresAt === 0);

const DAY = 24 * 3600 * 1000;
const now = Date.parse('2026-12-02T07:37:51.303Z');
ok('deadline from refresh_token_expires_in',
    refreshDeadline({refresh_token_expires_in: 954913}, now) === Date.parse('2026-12-13T08:53:04.303Z'));
ok('missing field keeps the fallback', refreshDeadline({expires_in: 28800}, now, 42) === 42);
ok('missing field without fallback is 0', refreshDeadline({}, now) === 0);
ok('zero, negative and junk keep the fallback',
    [0, -5, 'soon', null].every(v => refreshDeadline({refresh_token_expires_in: v}, now, 9) === 9));
ok('no response keeps the fallback', refreshDeadline(null, now, 9) === 9);

ok('reminder window is three days', SIGN_IN_REMINDER_MS === 3 * DAY);
ok('no reminder for an unknown deadline', signInReminder(0, now) === null && signInReminder(undefined, now) === null);
ok('no reminder with more than three days left', signInReminder(now + 3 * DAY + 1, now) === null);
const atEdge = signInReminder(now + 3 * DAY, now);
ok('reminder at exactly three days', atEdge?.ended === false && atEdge.msLeft === 3 * DAY);
ok('reminder text counts whole days', atEdge?.left === 'in 3 days');
ok('one day left', signInReminder(now + DAY + 5000, now)?.left === 'in 1 day');
ok('hours left under a day', signInReminder(now + 5 * 3600 * 1000 + 59000, now)?.left === 'in 5 hours');
ok('one hour left', signInReminder(now + 3600 * 1000, now)?.left === 'in 1 hour');
ok('under an hour left', signInReminder(now + 59 * 60000, now)?.left === 'within the hour');
const ended = signInReminder(now - 1, now);
ok('passed deadline is ended', ended?.ended === true && ended.left === null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

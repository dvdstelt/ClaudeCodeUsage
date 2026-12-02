// Tests for UsageClient's token handling under plain gjs, with the token
// endpoint stubbed out (no network): gjs -m tools/test-usageClient.js
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import System from 'system';

import {UsageClient} from '../src/lib/usageClient.js';
import {getToken, setToken} from '../src/lib/tokenStore.js';

let pass = 0, fail = 0;
const ok = (name, cond) => {
    if (cond) {
        pass++;
        print(`  ok  ${name}`);
    } else {
        fail++;
        print(`  FAIL ${name}`);
    }
};

// Minimal stand-in for Gio.Settings covering the keys the client touches.
function fakeSettings() {
    const s = {'profile-tokens': '{}', 'access-token': '', 'refresh-token': '', 'expires-at': 0};
    return {
        get_string: k => s[k], set_string: (k, v) => {
            s[k] = v;
        },
        get_int64: k => s[k], set_int64: (k, v) => {
            s[k] = v;
        },
    };
}

// A config dir with no Claude Code credentials, and one with valid ones.
const emptyDir = GLib.dir_make_tmp('cu-test-XXXXXX');
const cliDir = GLib.dir_make_tmp('cu-test-XXXXXX');
GLib.file_set_contents(GLib.build_filenamev([cliDir, '.credentials.json']), JSON.stringify({
    claudeAiOauth: {accessToken: 'CLI', refreshToken: 'CLIR', expiresAt: Date.now() + 3600 * 1000},
}));

// A client whose token endpoint returns `response` and counts the calls.
function client(settings, configDir, response) {
    const c = new UsageClient({configDir, settings, profileId: 'p1', allowSharedToken: false});
    c.exchanges = [];
    c._exchangeRefreshToken = async refreshToken => {
        c.exchanges.push(refreshToken);
        return response;
    };
    return c;
}

const HOUR = 3600 * 1000;

// Renewal stores the sign-in's end from refresh_token_expires_in.
let st = fakeSettings();
setToken(st, 'p1', {accessToken: 'A1', refreshToken: 'R1', expiresAt: Date.now() + 60 * 1000});
let c = client(st, emptyDir, {access_token: 'A2', refresh_token: 'R2', expires_in: 28800, refresh_token_expires_in: 954913});
const before = Date.now();
ok('renewed token returned', await c._validToken() === 'A2');
let t = getToken(st, 'p1');
ok('renewal used the stored refresh token', c.exchanges.length === 1 && c.exchanges[0] === 'R1');
ok('rotated refresh token saved', t.refreshToken === 'R2');
ok('sign-in end saved from the response',
    t.refreshExpiresAt >= before + 954913000 && t.refreshExpiresAt <= Date.now() + 954913000);
ok('client reports the in-app sign-in', c.usingInAppSignIn === true);
ok('client reports the stored end', c.inAppSignInEnd() === t.refreshExpiresAt);

// A response without the field keeps the stored end: renewing never moves it.
st = fakeSettings();
setToken(st, 'p1', {accessToken: 'A1', refreshToken: 'R1', expiresAt: 0, refreshExpiresAt: 123456789});
c = client(st, emptyDir, {access_token: 'A2', expires_in: 28800});
await c._validToken();
t = getToken(st, 'p1');
ok('missing field keeps the stored end', t.refreshExpiresAt === 123456789);
ok('missing refresh_token keeps the old one', t.refreshToken === 'R1');

// A token that is still valid is used as is, and still counts as in-app.
st = fakeSettings();
setToken(st, 'p1', {accessToken: 'A1', refreshToken: 'R1', expiresAt: Date.now() + 2 * HOUR, refreshExpiresAt: 42});
c = client(st, emptyDir, null);
ok('valid token used without renewing', await c._validToken() === 'A1' && c.exchanges.length === 0);
ok('valid in-app token counts as in-app', c.usingInAppSignIn === true && c.inAppSignInEnd() === 42);

// Claude Code's credentials win and are not the in-app sign-in.
st = fakeSettings();
setToken(st, 'p1', {accessToken: 'A1', refreshToken: 'R1', expiresAt: Date.now() + 2 * HOUR, refreshExpiresAt: 42});
c = client(st, cliDir, null);
ok('Claude Code token preferred', await c._validToken() === 'CLI');
ok('Claude Code token is not the in-app sign-in', c.usingInAppSignIn === false);

// Before any token, and without a sign-in, nothing is reported.
c = client(fakeSettings(), emptyDir, null);
ok('no source before the first token', c.usingInAppSignIn === false && c.inAppSignInEnd() === 0);

for (const dir of [emptyDir, cliDir]) {
    const creds = Gio.File.new_for_path(GLib.build_filenamev([dir, '.credentials.json']));
    if (creds.query_exists(null))
        creds.delete(null);
    Gio.File.new_for_path(dir).delete(null);
}

print(`\n${pass} passed, ${fail} failed`);
if (fail)
    System.exit(1);

// Tests for the loopback OAuth callback server under plain gjs, with real
// HTTP requests to 127.0.0.1 and ::1 (no other network):
//   gjs -m tools/test-oauthCallback.js
import GLib from 'gi://GLib';
import Soup from 'gi://Soup';
import System from 'system';

import {listenForCallback, CallbackCancelled} from '../src/lib/oauthCallback.js';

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

const session = new Soup.Session({timeout: 5});
const decoder = new TextDecoder();

// GET url; resolves {status, body}, or {status: 0, error} when it cannot connect.
function get(url) {
    return new Promise(resolve => {
        const msg = Soup.Message.new('GET', url);
        session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (s, res) => {
            try {
                const bytes = s.send_and_read_finish(res);
                resolve({status: msg.status_code, body: decoder.decode(bytes.get_data() ?? new Uint8Array())});
            } catch (e) {
                resolve({status: 0, error: e.message});
            }
        });
    });
}

function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

// Settles to {value} or {error} without throwing, so a test can look at it
// while it is still pending.
function track(promise) {
    const t = {settled: false};
    promise.then(value => Object.assign(t, {settled: true, value}),
        error => Object.assign(t, {settled: true, error}));
    return t;
}

// The happy path: the browser comes back with the right state and a code.
let cb = listenForCallback({state: 'S1'});
let result = track(cb.result);
const port = Number(cb.redirectUri.match(/^http:\/\/localhost:(\d+)\/callback$/)?.[1]);
ok('redirect URI is http://localhost:<port>/callback', port > 0);

let r = await get(`http://127.0.0.1:${port}/callback?code=abc&state=WRONG`);
ok('wrong state is refused', r.status === 400);
await sleep(50);
ok('wrong state does not end the wait', !result.settled);

r = await get(`http://127.0.0.1:${port}/callback?state=S1`);
ok('missing code is refused', r.status === 400);

r = await get(`http://[::1]:${port}/callback?code=abc%2Fdef&state=S1`);
ok('the callback page answers 200 over IPv6', r.status === 200);
ok('the page says the tab can be closed', /close this tab/i.test(r.body));
await sleep(50);
ok('the code is delivered decoded', result.settled && result.value === 'abc/def');

await sleep(200);
r = await get(`http://127.0.0.1:${port}/callback?code=again&state=S1`);
ok('the server stops listening after the code', r.status === 0);

// IPv4 works on the same port as IPv6.
cb = listenForCallback({state: 'S2'});
result = track(cb.result);
const port2 = Number(cb.redirectUri.match(/:(\d+)\//)[1]);
r = await get(`http://127.0.0.1:${port2}/callback?code=v4&state=S2`);
ok('the callback page answers 200 over IPv4', r.status === 200);
await sleep(50);
ok('the IPv4 code is delivered', result.value === 'v4');

// The authorization server sends the user back with an error.
cb = listenForCallback({state: 'S3'});
result = track(cb.result);
const port3 = Number(cb.redirectUri.match(/:(\d+)\//)[1]);
r = await get(`http://127.0.0.1:${port3}/callback?state=S3&error=access_denied&error_description=${
    encodeURIComponent('<b>no</b> thanks')}`);
ok('an error answers 400', r.status === 400);
ok('the error text is escaped on the page', r.body.includes('&lt;b&gt;no&lt;/b&gt; thanks') && !r.body.includes('<b>no'));
await sleep(50);
ok('an error rejects the wait', result.settled && /no<\/b> thanks|access_denied/.test(result.error?.message ?? ''));

// Nobody comes back.
cb = listenForCallback({state: 'S4', timeoutSeconds: 1});
result = track(cb.result);
// timeout_add_seconds() may fire up to a second late, by design.
await sleep(2500);
ok('the wait times out', result.settled && /timed out/i.test(result.error?.message ?? ''));

// The user gives up or closes the window.
cb = listenForCallback({state: 'S5'});
result = track(cb.result);
const port5 = Number(cb.redirectUri.match(/:(\d+)\//)[1]);
cb.stop();
await sleep(200);
ok('stop rejects with CallbackCancelled', result.error instanceof CallbackCancelled);
r = await get(`http://127.0.0.1:${port5}/callback?code=late&state=S5`);
ok('stop closes the port', r.status === 0);
cb.stop();
ok('a second stop is harmless', true);

print(`\n${pass} passed, ${fail} failed`);
if (fail)
    System.exit(1);

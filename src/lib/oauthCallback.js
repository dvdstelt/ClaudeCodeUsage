// The loopback end of the in-app sign-in: a small HTTP server on localhost
// that the browser is sent back to after the user authorizes, so the code
// arrives by itself instead of being pasted. Claude Code signs in the same
// way, with the same client id and a redirect to
// http://localhost:<port>/callback (RFC 8252 loopback redirect).
//
// For prefs only: it needs a running main loop and has nothing to do in the
// shell. No Gtk and no shell imports, so tools/test-oauthCallback.js can run
// it under plain gjs.
import GLib from 'gi://GLib';
import Soup from 'gi://Soup';

// How long to wait for the browser before giving up.
const DEFAULT_TIMEOUT_SECONDS = 10 * 60;

// The rejection when the wait is stopped on purpose (a new Connect, Disconnect,
// a pasted code, a rebuilt profile list, the window closing). Callers ignore it.
export class CallbackCancelled extends Error {
    constructor() {
        super('Sign-in cancelled');
        this.name = 'CallbackCancelled';
    }
}

const encoder = new TextEncoder();

const HTML_ESCAPES = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'};

function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, c => HTML_ESCAPES[c]);
}

function respond(msg, status, title, text) {
    const page = '<!doctype html><html><head><meta charset="utf-8">' +
        `<title>${escapeHtml(title)}</title></head>` +
        '<body style="font-family: sans-serif; max-width: 32em; margin: 4em auto; line-height: 1.5">' +
        `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></body></html>`;
    msg.set_status(status, null);
    msg.get_response_headers().append('Cache-Control', 'no-store');
    msg.set_response('text/html; charset=utf-8', Soup.MemoryUse.COPY, encoder.encode(page));
}

// The decoded query parameters of a request, as a plain object.
function queryParams(msg) {
    const raw = msg.get_uri().get_query();
    if (!raw)
        return {};
    const params = {};
    for (const pair of raw.split('&')) {
        const eq = pair.indexOf('=');
        const key = eq === -1 ? pair : pair.slice(0, eq);
        const value = eq === -1 ? '' : pair.slice(eq + 1);
        const decode = s => GLib.Uri.unescape_string(s.replace(/\+/g, ' '), null) ?? '';
        params[decode(key)] = decode(value);
    }
    return params;
}

// Starts listening on a free loopback port (IPv4 and IPv6) and returns
// {redirectUri, result, stop}. `result` resolves with the authorization code
// once the browser comes back with the expected `state`, and rejects when the
// authorization server reports an error, after timeoutSeconds, or with
// CallbackCancelled on stop(). Requests with another state are refused and the
// wait goes on, so a stray request cannot end the sign-in. The server stops
// listening as soon as the wait ends.
export function listenForCallback({state, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS}) {
    const server = new Soup.Server();
    let resolveResult, rejectResult;
    const result = new Promise((resolve, reject) => {
        resolveResult = resolve;
        rejectResult = reject;
    });

    let done = false;
    let timer = 0;
    const finish = (error, code) => {
        if (done)
            return;
        done = true;
        if (timer) {
            GLib.source_remove(timer);
            timer = 0;
        }
        // On an idle, so a response being written goes out first; requests
        // already in progress are finished by Soup after disconnect().
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            server.remove_handler('/callback');
            server.disconnect();
            return GLib.SOURCE_REMOVE;
        });
        if (error)
            rejectResult(error);
        else
            resolveResult(code);
    };

    server.add_handler('/callback', (srv, msg) => {
        const params = queryParams(msg);
        if (done || params.state !== state) {
            respond(msg, 400, 'Not this sign-in',
                'This link does not belong to the sign-in that is in progress. Start again from Connect in the extension settings.');
            return;
        }
        if (params.error) {
            const reason = params.error_description || params.error;
            respond(msg, 400, 'Sign-in not completed', `${reason}. You can close this tab and try Connect again.`);
            finish(new Error(`Sign-in not completed: ${reason}`));
            return;
        }
        if (!params.code) {
            respond(msg, 400, 'Sign-in not completed', 'The browser came back without a code. Try Connect again.');
            return;
        }
        // The token exchange comes after this page, so it cannot promise a
        // sign-in yet; the settings window shows how it ends.
        respond(msg, 200, 'Authorization received',
            'Claude Code Usage Monitor finishes the sign-in in its settings window. You can close this tab.');
        finish(null, params.code);
    });

    // listen_local() with port 0 picks a free port, and uses the same one for
    // 127.0.0.1 and ::1, so "localhost" works whichever one the browser tries.
    server.listen_local(0, 0);
    const port = server.get_uris()[0].get_port();

    timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeoutSeconds, () => {
        timer = 0;
        finish(new Error('Timed out waiting for the browser'));
        return GLib.SOURCE_REMOVE;
    });

    return {
        redirectUri: `http://localhost:${port}/callback`,
        result,
        stop: () => finish(new CallbackCancelled()),
    };
}

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';

import {getToken, setToken, migrateLegacyToken, refreshDeadline} from './tokenStore.js';
import {
    USAGE_URL, PROFILE_URL, TOKEN_URL, CLIENT_ID,
    BETA_HEADER, API_VERSION, DEFAULT_EXPIRES_IN,
    encoder, decoder,
} from './oauth.js';
import {usageFileProblem} from './usageModel.js';

// Refresh when the token expires within this many milliseconds.
const REFRESH_SKEW_MS = 5 * 60 * 1000;

// Default Claude Code config directory, used when a profile does not specify
// its own (keeps single-profile setups working unchanged).
export function defaultConfigDir() {
    return GLib.build_filenamev([GLib.get_home_dir(), '.claude']);
}

function credentialsPath(configDir) {
    return GLib.build_filenamev([configDir, '.credentials.json']);
}

// "~/x" -> "$HOME/x", so a usage file can be entered the way people type
// paths. Anything else is returned unchanged; empty input, or anything that
// is not a string, gives null.
export function expandHome(path) {
    if (typeof path !== 'string' || !path)
        return null;
    if (path === '~')
        return GLib.get_home_dir();
    if (path.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), path.slice(2)]);
    return path;
}

// Looks for ~/.claude and any sibling ~/.claude-* directory that holds a
// .credentials.json, for seeding the profile list on first run. Each Claude
// Code profile is just a config directory selected via CLAUDE_CONFIG_DIR; this
// mirrors that convention instead of inventing a new one. Never rejects.
export async function discoverConfigDirs() {
    const home = GLib.get_home_dir();
    const found = [];
    try {
        const dir = Gio.File.new_for_path(home);
        const enumerator = await new Promise((resolve, reject) => {
            dir.enumerate_children_async(
                'standard::name,standard::type', Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT, null, (f, res) => {
                    try {
                        resolve(f.enumerate_children_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
        // next_files_async/finish (a batch of GFileInfo per round-trip) rather
        // than the synchronous next_file(), which would block the main loop
        // once per directory entry.
        for (;;) {
            const infos = await new Promise((resolve, reject) => {
                enumerator.next_files_async(64, GLib.PRIORITY_DEFAULT, null, (e, res) => {
                    try {
                        resolve(e.next_files_finish(res));
                    } catch (err) {
                        reject(err);
                    }
                });
            });
            if (infos.length === 0)
                break;
            for (const info of infos) {
                const name = info.get_name();
                if (name !== '.claude' && !/^\.claude-/.test(name))
                    continue;
                if (info.get_file_type() !== Gio.FileType.DIRECTORY)
                    continue;
                const configDir = GLib.build_filenamev([home, name]);
                if (await readCredentialsRoot(configDir))
                    found.push({name, configDir});
            }
        }
        enumerator.close_async(GLib.PRIORITY_DEFAULT, null, () => {});
    } catch {
        // Home directory unreadable for some reason; caller falls back to a
        // single default profile.
    }
    // Stable order: the plain ~/.claude profile first, then alphabetically.
    found.sort((a, b) => (a.name === '.claude' ? -1 : b.name === '.claude' ? 1 : a.name.localeCompare(b.name)));
    return found;
}

// Reads and parses Claude Code's credentials file asynchronously (shell code
// must avoid synchronous file IO). Resolves to the parsed root object when it
// holds an access token, or null otherwise. Never rejects: a missing file or
// bad JSON resolves to null.
async function readCredentialsRoot(configDir) {
    try {
        const file = Gio.File.new_for_path(credentialsPath(configDir));
        const bytes = await new Promise((resolve, reject) => {
            file.load_contents_async(null, (f, res) => {
                try {
                    const [ok, data] = f.load_contents_finish(res);
                    resolve(ok ? data : null);
                } catch (e) {
                    reject(e);
                }
            });
        });
        if (!bytes)
            return null;
        const root = JSON.parse(decoder.decode(bytes));
        return root?.claudeAiOauth?.accessToken ? root : null;
    } catch {
        return null;
    }
}

// True when Claude Code has a *usable* OAuth token on disk. Used by prefs to
// hide the in-extension sign-in UI: if Claude Code can supply a token, the
// extension rides on it and the user never needs to log in separately.
//
// An expired access token counts as unavailable: we can't tell without a
// network call whether the refresh token still works (it may have expired too,
// e.g. for someone who only uses Claude Desktop), so we surface the in-app
// sign-in as a fallback. An active CLI user keeps a non-expired access token,
// so the sign-in stays hidden for them.
export async function claudeCodeCredentialsAvailable(configDir = defaultConfigDir()) {
    const root = await readCredentialsRoot(configDir);
    if (!root)
        return false;
    const expiresAt = Number(root.claudeAiOauth.expiresAt) || 0;
    return !expiresAt || expiresAt > Date.now();
}

export class UsageError extends Error {
    constructor(message, {status = 0, body = ''} = {}) {
        super(message);
        this.name = 'UsageError';
        this.status = status;
        this.body = body;
    }

    // The API's own explanation, when the body is the usual
    // {"error": {"message": "..."}} shape. Null when the body isn't JSON or
    // doesn't look like that, so callers can fall back to a generic message.
    apiMessage() {
        try {
            return JSON.parse(this.body)?.error?.message || null;
        } catch {
            return null;
        }
    }
}

// A profile has no usable credentials: no Claude Code login in its directory
// and no in-app sign-in of its own. The caller renders a muted "signed out"
// state rather than an error, since nothing actually went wrong.
export class SignedOutError extends UsageError {
    constructor(message = 'Not signed in for this profile.') {
        super(message);
        this.name = 'SignedOutError';
        this.signedOut = true;
    }
}

export class UsageClient {
    // configDir is the Claude Code config directory to read/write credentials
    // in (defaults to ~/.claude). profileId selects this profile's own in-app
    // sign-in from tokenStore.js, used when the on-disk credentials are missing
    // or dead; a profile that has never signed in resolves to a SignedOutError.
    //
    // allowSharedToken no longer gates everyday use — tokens are per profile —
    // and only decides which single profile may claim a pre-per-profile sign-in
    // when migrating it (see _storedToken).
    //
    // usageFile, when set, replaces the API as the source of usage: a local
    // JSON file in the usage endpoint's shape, written by something else (for
    // example a proxy that already sees every account's rate-limit headers).
    // Such a profile never signs in, refreshes, or fetches its profile, so it
    // also works for accounts that only have a long-lived inference token.
    constructor({configDir = defaultConfigDir(), usageFile = null, settings = null, allowSharedToken = true, profileId = null} = {}) {
        this._configDir = configDir;
        this._usageFile = expandHome(usageFile);
        this._settings = settings;
        this._allowSharedToken = allowSharedToken;
        // Which profile's in-app sign-in to use. Each profile signs in to its
        // own account, so tokens are looked up by id rather than shared.
        this._profileId = profileId;
        this._session = new Soup.Session();
        this._session.timeout = 15;
        // Shared in-flight token resolution; see _validToken().
        this._tokenPromise = null;
        // Which sign-in served the last token: 'claude-code' (the on-disk
        // credentials) or 'in-app' (this profile's Connect), null before any.
        this._tokenSource = null;
    }

    // True when the last token came from this profile's own Connect sign-in,
    // the only one whose end the extension tracks and can renew.
    get usingInAppSignIn() {
        return this._tokenSource === 'in-app';
    }

    // When this profile's Connect sign-in stops working for good (ms), or 0
    // when it is unknown or there is none. Read fresh from settings, since
    // prefs writes a new sign-in there.
    inAppSignInEnd() {
        return Number(this._storedToken()?.refreshExpiresAt) || 0;
    }

    // Writes Claude Code's credentials back asynchronously (no synchronous file
    // IO on the shell main loop).
    _writeCredentials(root) {
        const file = Gio.File.new_for_path(credentialsPath(this._configDir));
        const data = encoder.encode(JSON.stringify(root, null, 2));
        return new Promise((resolve, reject) => {
            // PRIVATE keeps the file at 0600 so the token stays owner-only.
            file.replace_contents_bytes_async(
                new GLib.Bytes(data), null, false,
                Gio.FileCreateFlags.PRIVATE, null, (f, res) => {
                    try {
                        f.replace_contents_finish(res);
                        resolve();
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    _request(method, url, {token, jsonBody, cancellable = null} = {}) {
        return new Promise((resolve, reject) => {
            const msg = Soup.Message.new(method, url);
            const headers = msg.get_request_headers();
            headers.append('anthropic-beta', BETA_HEADER);
            headers.append('anthropic-version', API_VERSION);
            headers.append('Accept', 'application/json');
            if (token)
                headers.append('Authorization', `Bearer ${token}`);
            if (jsonBody !== undefined) {
                const raw = encoder.encode(JSON.stringify(jsonBody));
                msg.set_request_body_from_bytes('application/json', new GLib.Bytes(raw));
            }

            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (session, res) => {
                try {
                    const bytes = session.send_and_read_finish(res);
                    // Read the raw integer; msg.get_status() marshals to the
                    // Soup.Status enum, which lacks some codes (e.g. 429) and
                    // would throw "N is not a valid value for enumeration Status".
                    const status = msg.status_code;
                    const text = bytes ? decoder.decode(bytes.get_data()) : '';
                    if (status < 200 || status >= 300) {
                        reject(new UsageError(`HTTP ${status} from ${url}`, {status, body: text}));
                        return;
                    }
                    resolve(text ? JSON.parse(text) : {});
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    // Trades a refresh token for a fresh token set at the OAuth token endpoint.
    async _exchangeRefreshToken(refreshToken) {
        let data;
        try {
            data = await this._request('POST', TOKEN_URL, {
                jsonBody: {
                    grant_type: 'refresh_token',
                    refresh_token: refreshToken,
                    client_id: CLIENT_ID,
                },
            });
        } catch (e) {
            // A 400/401 from the token endpoint means the refresh token itself
            // is expired or revoked (e.g. invalid_grant), not a transient
            // network error. Surface it as a session-expired (401) condition so
            // the UI tells the user to sign in again instead of showing a bare
            // "HTTP 400".
            if (e instanceof UsageError && (e.status === 400 || e.status === 401))
                throw new UsageError('Session expired; sign in to Claude Code again',
                    {status: 401, body: e.body});
            throw e;
        }
        if (!data.access_token)
            throw new UsageError('Refresh response missing access_token', {body: JSON.stringify(data)});
        return data;
    }

    // Refreshes Claude Code's on-disk credentials in place.
    async _refreshFileToken(root) {
        const oauth = root.claudeAiOauth;
        const data = await this._exchangeRefreshToken(oauth.refreshToken);
        oauth.accessToken = data.access_token;
        if (data.refresh_token)
            oauth.refreshToken = data.refresh_token;
        if (data.expires_in)
            oauth.expiresAt = Date.now() + data.expires_in * 1000;
        await this._writeCredentials(root);
        return oauth.accessToken;
    }

    // This profile's stored in-app tokens, migrating a pre-existing global
    // sign-in onto it the first time (so upgrading doesn't sign anyone out).
    _storedToken() {
        if (!this._settings || !this._profileId)
            return null;
        const own = getToken(this._settings, this._profileId);
        if (own)
            return own;
        // Upgrade path only: the pre-per-profile single sign-in belongs to
        // whichever profile could legitimately have been using it, so just that
        // one may claim it. Otherwise two profiles would race for the same
        // token on first refresh.
        return this._allowSharedToken
            ? migrateLegacyToken(this._settings, this._profileId)
            : null;
    }

    // Refreshes the extension's own tokens, persisting them back to GSettings.
    // The sign-in's end comes along in every response; when one leaves it out,
    // the stored end still holds, since renewing never moves it.
    async _refreshSettingsToken() {
        const stored = this._storedToken();
        if (!stored?.refreshToken)
            throw new UsageError('Not connected; sign in from extension settings');
        const data = await this._exchangeRefreshToken(stored.refreshToken);
        const now = Date.now();
        setToken(this._settings, this._profileId, {
            accessToken: data.access_token,
            refreshToken: data.refresh_token || stored.refreshToken,
            expiresAt: now + (data.expires_in ?? DEFAULT_EXPIRES_IN) * 1000,
            refreshExpiresAt: refreshDeadline(data, now, Number(stored.refreshExpiresAt) || 0),
        });
        return data.access_token;
    }

    // The extension's own access token, refreshing when close to expiry.
    async _settingsToken() {
        const stored = this._storedToken();
        if (!stored)
            throw new SignedOutError('Not signed in. Use Connect in this profile\u2019s settings, or sign in with Claude Code.');
        const token = stored.expiresAt && stored.expiresAt - Date.now() > REFRESH_SKEW_MS
            ? stored.accessToken
            : await this._refreshSettingsToken();
        this._tokenSource = 'in-app';
        return token;
    }

    // Returns a valid access token, refreshing (and persisting) if close to
    // expiry. Prefers Claude Code's credentials; falls back to the extension's
    // own OAuth tokens when Claude Code is not signed in.
    //
    // Concurrent callers share one in-flight resolution: fetchUsage and
    // fetchProfile run in parallel, and without this a near-expiry token would
    // be refreshed twice at once. Two simultaneous refresh-token exchanges can
    // each rotate the refresh token and clobber the other's persisted
    // credentials, so we deduplicate to a single refresh.
    _validToken() {
        if (!this._tokenPromise) {
            this._tokenPromise = this._resolveToken()
                .finally(() => {
                    this._tokenPromise = null;
                });
        }
        return this._tokenPromise;
    }

    async _resolveToken() {
        const root = await readCredentialsRoot(this._configDir);
        if (root) {
            const oauth = root.claudeAiOauth;
            const expiresAt = Number(oauth.expiresAt) || 0;
            if (expiresAt && expiresAt - Date.now() > REFRESH_SKEW_MS) {
                this._tokenSource = 'claude-code';
                return oauth.accessToken;
            }
            // An expired token with no refresh token can never be renewed:
            // a long-lived `claude setup-token` token, or a CLI login whose
            // credentials file Claude Desktop no longer keeps current. Asking
            // the token endpoint with an empty refresh token only earns a 400
            // and a "session expired" error on every poll, and signing in to
            // Claude Code again may not help. Treat it like no on-disk
            // credentials: use this profile's in-app sign-in, or show it as
            // signed out so the Connect flow in prefs is the obvious next step.
            if (!oauth.refreshToken)
                return this._settingsToken();
            try {
                const token = await this._refreshFileToken(root);
                this._tokenSource = 'claude-code';
                return token;
            } catch (e) {
                // Claude Code's credentials are dead (e.g. its refresh token
                // expired, which happens when the CLI is unused and only Claude
                // Desktop is signed in). Fall back to this profile's own in-app
                // sign-in when it has one; otherwise surface the error.
                if (this._storedToken())
                    return this._settingsToken();
                throw e;
            }
        }
        // No on-disk credentials: fall back to this profile's own in-app
        // sign-in, which throws SignedOutError when it has never signed in.
        return this._settingsToken();
    }

    // Reads usage from the profile's usage file (async, like all shell file
    // IO), and the file's modification time, which the age check uses when
    // the file carries no fetched_at. Rejects with a UsageError whose message
    // the panel can show as is; a cancellation is passed through untouched so
    // teardown stays silent.
    async _readUsageFile(cancellable) {
        const file = Gio.File.new_for_path(this._usageFile);
        let bytes, modifiedAt;
        try {
            bytes = await new Promise((resolve, reject) => {
                file.load_contents_async(cancellable, (f, res) => {
                    try {
                        const [ok, data] = f.load_contents_finish(res);
                        resolve(ok ? data : null);
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            modifiedAt = await new Promise((resolve, reject) => {
                file.query_info_async('time::modified', Gio.FileQueryInfoFlags.NONE,
                    GLib.PRIORITY_DEFAULT, cancellable, (f, res) => {
                        try {
                            const time = f.query_info_finish(res).get_modification_date_time();
                            resolve(time ? time.to_unix() * 1000 : null);
                        } catch (e) {
                            reject(e);
                        }
                    });
            });
        } catch (e) {
            if (e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
            throw new UsageError(`Cannot read usage file ${this._usageFile}`, {body: e.message ?? ''});
        }
        let usage;
        try {
            usage = JSON.parse(decoder.decode(bytes ?? new Uint8Array()));
        } catch {
            throw new UsageError(`Usage file ${this._usageFile} is not valid JSON`);
        }
        const problem = usageFileProblem(usage, {modifiedAt});
        if (problem)
            throw new UsageError(problem);
        return usage;
    }

    async fetchUsage(cancellable = null) {
        if (this._usageFile)
            return this._readUsageFile(cancellable);
        const token = await this._validToken();
        return this._request('GET', USAGE_URL, {token, cancellable});
    }

    // Resolves to null for a usage-file profile: there is no token to ask the
    // profile endpoint with, and the panel treats a missing profile as normal.
    async fetchProfile(cancellable = null) {
        if (this._usageFile)
            return null;
        const token = await this._validToken();
        return this._request('GET', PROFILE_URL, {token, cancellable});
    }

    // Tier shown (almost) instantly from disk, without a network round-trip.
    // Returns nulls when Claude Code is not signed in (the in-app token path
    // has no tier on disk; it arrives with the profile fetch instead).
    async tierFromDisk() {
        const oauth = (await readCredentialsRoot(this._configDir))?.claudeAiOauth;
        return {
            subscriptionType: oauth?.subscriptionType ?? null,
            rateLimitTier: oauth?.rateLimitTier ?? null,
        };
    }
}

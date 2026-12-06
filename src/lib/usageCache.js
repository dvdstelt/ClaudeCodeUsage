// The last good usage of each profile, kept on disk, so that a profile whose
// source fails (an empty or stale usage file, an API that refuses or cannot be
// reached) can still show its last known values, with their age, also right
// after the shell started. One small JSON file per profile in the extension's
// cache directory:
//
//   {"saved_at": <ms since the epoch>, "usage": <the usage document as read>}
//
// Best effort throughout: a cache that cannot be read or written only costs
// that fallback. All file IO is async, like everything in shell code. No shell
// imports, so plain gjs can test it (tools/test-usageCache.js).
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// The cache file of one profile. Profile ids are generated ("p" + base 36),
// but the list is JSON in GSettings and can be edited by hand, so anything
// outside a safe file-name alphabet is replaced.
function cacheFile(dir, profileId) {
    const name = String(profileId ?? '').replace(/[^A-Za-z0-9_-]/g, '_') || '_';
    return Gio.File.new_for_path(GLib.build_filenamev([dir, `${name}.json`]));
}

// {savedAt, usage} from a cache file's text, or null when it does not hold
// what saveCachedUsage writes.
export function parseCachedUsage(text) {
    let entry;
    try {
        entry = JSON.parse(text);
    } catch {
        return null;
    }
    const savedAt = entry?.saved_at;
    const usage = entry?.usage;
    if (!Number.isFinite(savedAt) || !usage || typeof usage !== 'object' || Array.isArray(usage))
        return null;
    return {savedAt, usage};
}

// Resolves to the profile's {savedAt, usage}, or null when there is none, it
// cannot be read (a cancellation included), or it is not what this module
// writes. Never rejects.
export async function loadCachedUsage(dir, profileId, cancellable = null) {
    if (!dir)
        return null;
    try {
        const bytes = await new Promise((resolve, reject) => {
            cacheFile(dir, profileId).load_contents_async(cancellable, (f, res) => {
                try {
                    resolve(f.load_contents_finish(res)[1]);
                } catch (e) {
                    reject(e);
                }
            });
        });
        return parseCachedUsage(decoder.decode(bytes));
    } catch {
        return null;
    }
}

// Creates the cache directory; one that exists already is fine. Only the
// directory itself: its parent, the user's cache directory, is there on any
// normal session, and a missing one is a failed save like any other.
function ensureDir(dir, cancellable) {
    return new Promise((resolve, reject) => {
        dir.make_directory_async(GLib.PRIORITY_DEFAULT, cancellable, (d, res) => {
            try {
                d.make_directory_finish(res);
                resolve();
            } catch (e) {
                if (e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                    resolve();
                else
                    reject(e);
            }
        });
    });
}

// Writes a profile's last good usage, readable by the user only. Rejects on
// failure, a cancellation included; the caller decides what is worth a log
// line.
export async function saveCachedUsage(dir, profileId, {savedAt, usage}, cancellable = null) {
    const file = cacheFile(dir, profileId);
    await ensureDir(file.get_parent(), cancellable);
    const data = encoder.encode(JSON.stringify({saved_at: savedAt, usage}));
    await new Promise((resolve, reject) => {
        file.replace_contents_bytes_async(new GLib.Bytes(data), null, false,
            Gio.FileCreateFlags.PRIVATE, cancellable, (f, res) => {
                try {
                    f.replace_contents_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
    });
}

// Removes a profile's cache file, for a profile that signed out: its numbers
// must not come back later as its last good usage. A file that is not there,
// or a cache directory that is not, is fine. Rejects on any other failure, a
// cancellation included, like saveCachedUsage.
export function clearCachedUsage(dir, profileId, cancellable = null) {
    return new Promise((resolve, reject) => {
        cacheFile(dir, profileId).delete_async(GLib.PRIORITY_DEFAULT, cancellable, (f, res) => {
            try {
                f.delete_finish(res);
                resolve();
            } catch (e) {
                if (e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                    resolve();
                else
                    reject(e);
            }
        });
    });
}

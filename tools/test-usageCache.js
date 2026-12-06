// Tests for the last-good-usage cache under plain gjs, in a temporary
// directory (no network, nothing outside it touched):
//   gjs -m tools/test-usageCache.js
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import System from 'system';

import {clearCachedUsage, loadCachedUsage, saveCachedUsage, parseCachedUsage} from '../src/lib/usageCache.js';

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

const root = GLib.dir_make_tmp('cu-cache-XXXXXX');
// The cache directory does not exist yet: the first save creates it.
const dir = GLib.build_filenamev([root, 'cache']);
const usage = {limits: [{kind: 'session', group: 'session', percent: 42, resets_at: '2026-12-05T17:00:00Z'}]};

ok('nothing cached yet', await loadCachedUsage(dir, 'p1') === null);
ok('no directory, no cache', await loadCachedUsage(null, 'p1') === null);

await saveCachedUsage(dir, 'p1', {savedAt: 1000, usage});
let entry = await loadCachedUsage(dir, 'p1');
ok('round trip keeps the time', entry?.savedAt === 1000);
ok('round trip keeps the usage', JSON.stringify(entry?.usage) === JSON.stringify(usage));

const file = Gio.File.new_for_path(GLib.build_filenamev([dir, 'p1.json']));
const mode = file.query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint32('unix::mode');
ok('readable by the user only', (mode & 0o777) === 0o600);

// A second save replaces the first; another profile has a file of its own.
await saveCachedUsage(dir, 'p1', {savedAt: 2000, usage: {limits: []}});
await saveCachedUsage(dir, 'p2', {savedAt: 3000, usage});
entry = await loadCachedUsage(dir, 'p1');
ok('a save replaces the last one', entry?.savedAt === 2000 && entry.usage.limits.length === 0);
ok('profiles are kept apart', (await loadCachedUsage(dir, 'p2'))?.savedAt === 3000);

// A hand-edited profile id cannot reach outside the directory.
await saveCachedUsage(dir, '../escape', {savedAt: 4000, usage});
ok('an odd id stays in the directory', (await loadCachedUsage(dir, '../escape'))?.savedAt === 4000 &&
    !Gio.File.new_for_path(GLib.build_filenamev([root, 'escape.json'])).query_exists(null));

// A broken file reads as no cache.
file.replace_contents('{"saved_at": "soon"', null, false, Gio.FileCreateFlags.NONE, null);
ok('a broken file reads as none', await loadCachedUsage(dir, 'p1') === null);

ok('parse: a usage object and a time', parseCachedUsage('{"saved_at": 5, "usage": {}}')?.savedAt === 5);
for (const bad of ['', 'null', '[]', '{"saved_at": 5}', '{"saved_at": 5, "usage": []}', '{"usage": {}}'])
    ok(`parse rejects ${bad || '(empty)'}`, parseCachedUsage(bad) === null);

// A cancelled load is no cache, not an error.
const cancelled = new Gio.Cancellable();
cancelled.cancel();
ok('a cancelled load resolves to null', await loadCachedUsage(dir, 'p2', cancelled) === null);

// A save that cannot create its directory rejects.
let rejected = false;
try {
    await saveCachedUsage(GLib.build_filenamev([root, 'missing', 'deeper']), 'p1', {savedAt: 1, usage});
} catch {
    rejected = true;
}
ok('a save without a parent directory rejects', rejected);

// Signing out removes the file; nothing there to remove is fine.
await saveCachedUsage(dir, 'p3', {savedAt: 6000, usage});
await clearCachedUsage(dir, 'p3');
ok('a cleared profile has no cache', await loadCachedUsage(dir, 'p3') === null);
let cleared = true;
try {
    await clearCachedUsage(dir, 'p3');
    await clearCachedUsage(GLib.build_filenamev([root, 'missing']), 'p3');
} catch {
    cleared = false;
}
ok('clearing a missing file or directory resolves', cleared);

// Any other failure rejects: here the file's name is taken by a directory
// that is not empty.
const blocker = Gio.File.new_for_path(GLib.build_filenamev([dir, 'p4.json']));
blocker.make_directory(null);
blocker.get_child('inside').replace_contents('x', null, false, Gio.FileCreateFlags.NONE, null);
rejected = false;
try {
    await clearCachedUsage(dir, 'p4');
} catch {
    rejected = true;
}
ok('a clear that fails rejects', rejected);
blocker.get_child('inside').delete(null);
blocker.delete(null);

const cacheDir = Gio.File.new_for_path(dir);
const children = cacheDir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
for (let info; (info = children.next_file(null));)
    cacheDir.get_child(info.get_name()).delete(null);
cacheDir.delete(null);
Gio.File.new_for_path(root).delete(null);

print(`\n${pass} passed, ${fail} failed`);
if (fail)
    System.exit(1);

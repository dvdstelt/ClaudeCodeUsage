// Tests for the Connect sign-in in prefs.js under plain gjs: every way a wait
// for the browser can end (a new Connect, a rebuilt profile list, closing the
// window) removes its timeout and stops its localhost server. Builds the real
// profile rows against in-memory settings, with a stand-in for the shell's
// ExtensionPreferences, opens no browser and shows no window. Needs a display
// and a compiled schema; run from the repo root:
//   gjs -m tools/test-prefsSignIn.js
import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import Soup from 'gi://Soup';
import System from 'system';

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

// prefs.js imports ExtensionPreferences from the shell's own resource, which
// needs the shell's private libraries. Register a stand-in at the same path.
const tmp = GLib.Dir.make_tmp('claude-usage-test-XXXXXX');
const tmpFile = name => Gio.File.new_for_path(GLib.build_filenamev([tmp, name]));
const writeFile = (name, text) =>
    tmpFile(name).replace_contents(new TextEncoder().encode(text), null, false, Gio.FileCreateFlags.NONE, null);
writeFile('prefs.js', 'export class ExtensionPreferences {\n' +
    '    constructor(metadata) {\n' +
    '        this.metadata = metadata;\n' +
    '    }\n' +
    '}\n');
writeFile('stub.gresource.xml', '<?xml version="1.0" encoding="UTF-8"?>\n<gresources>\n' +
    '  <gresource prefix="/org/gnome/Shell/Extensions/js/extensions"><file>prefs.js</file></gresource>\n' +
    '</gresources>\n');
const compile = Gio.Subprocess.new(['glib-compile-resources', `--sourcedir=${tmp}`,
    `--target=${tmpFile('stub.gresource').get_path()}`, tmpFile('stub.gresource.xml').get_path()],
Gio.SubprocessFlags.NONE);
compile.wait(null);
if (!compile.get_successful())
    throw new Error('glib-compile-resources failed');
Gio.Resource.load(tmpFile('stub.gresource').get_path())._register();
for (const name of ['prefs.js', 'stub.gresource.xml', 'stub.gresource'])
    tmpFile(name).delete(null);
GLib.rmdir(tmp);

// Connect opens the browser; record the authorize URL instead. Stop here if
// that does not take, rather than open a real browser.
const launched = [];
const launch = uri => {
    launched.push(uri);
    return true;
};
Gio.AppInfo.launch_default_for_uri = launch;
if (Gio.AppInfo.launch_default_for_uri !== launch)
    throw new Error('cannot replace Gio.AppInfo.launch_default_for_uri');

// Keep the id of each timeout, to check that the wait's own one is removed.
const timeouts = [];
const timeoutAddSeconds = GLib.timeout_add_seconds;
GLib.timeout_add_seconds = (...args) => {
    const id = timeoutAddSeconds(...args);
    timeouts.push(id);
    return id;
};
const sourceAlive = id => GLib.MainContext.default().find_source_by_id(id) !== null;

const {default: ClaudeUsagePreferences} = await import('../src/prefs.js');

Adw.init();

const schemaDir = GLib.build_filenamev([GLib.get_current_dir(), 'src', 'schemas']);
const source = Gio.SettingsSchemaSource.new_from_directory(schemaDir, Gio.SettingsSchemaSource.get_default(), false);
const settings = new Gio.Settings({
    settings_schema: source.lookup('org.gnome.shell.extensions.claude-usage', false),
    backend: Gio.memory_settings_backend_new(),
});
// One profile in a folder without credentials, so nothing is discovered or read.
settings.set_string('profiles', JSON.stringify([
    {id: 'p1', label: 'Test', configDir: GLib.build_filenamev([GLib.get_tmp_dir(), 'claude-usage-test-no-profile'])},
]));
settings.set_boolean('profiles-initialized', true);

const window = new Adw.PreferencesWindow();
const page = new Adw.PreferencesPage();
const prefs = new ClaudeUsagePreferences({uuid: 'claude-usage@dvdstelt.github.io'});
await prefs._addProfilesGroup(page, settings, window);

function* descendants(widget) {
    for (let child = widget.get_first_child(); child; child = child.get_next_sibling()) {
        yield child;
        yield* descendants(child);
    }
}
const findWidget = test => [...descendants(page)].find(test);

const session = new Soup.Session({timeout: 5});

// The HTTP status of a request to the wait's port, or 0 when nothing listens.
function statusAt(port) {
    return new Promise(resolve => {
        const msg = Soup.Message.new('GET', `http://127.0.0.1:${port}/callback?state=not-this-sign-in`);
        session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (s, res) => {
            try {
                s.send_and_read_finish(res);
                resolve(msg.status_code);
            } catch {
                resolve(0);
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

// Clicks Connect and returns the port it listens on and its timeout.
function clickConnect() {
    const before = timeouts.length;
    findWidget(w => w instanceof Gtk.Button && w.label === 'Connect').emit('clicked');
    const query = launched.at(-1)?.match(/[?&]redirect_uri=([^&]*)/)?.[1] ?? '';
    const port = Number(decodeURIComponent(query).match(/^http:\/\/localhost:(\d+)\/callback$/)?.[1]);
    return {port, timeout: timeouts.length > before ? timeouts.at(-1) : 0};
}

// Renaming a profile saves the list and builds every profile row again.
function renameProfile(label) {
    const nameRow = findWidget(w => w instanceof Adw.EntryRow && w.title === 'Name');
    nameRow.set_text(label);
    nameRow.emit('apply');
}

// A rebuilt profile list drops the row whose wait is in progress.
const first = clickConnect();
ok('Connect listens on localhost', first.port > 0 && await statusAt(first.port) === 400);
ok('Connect starts a timeout', first.timeout > 0 && sourceAlive(first.timeout));
renameProfile('Renamed');
await sleep(200);
ok('a rebuilt profile list removes the timeout of the wait it drops', !sourceAlive(first.timeout));
ok('a rebuilt profile list stops listening on localhost', await statusAt(first.port) === 0);

// A second Connect replaces the first wait.
const earlier = clickConnect();
const later = clickConnect();
await sleep(200);
ok('a new Connect removes the timeout of the one before', !sourceAlive(earlier.timeout));
ok('a new Connect stops the one before listening', await statusAt(earlier.port) === 0);
ok('the new Connect keeps its own wait', sourceAlive(later.timeout) && await statusAt(later.port) === 400);

// Closing the window ends the wait.
window.emit('close-request');
await sleep(200);
ok('closing the window removes the timeout', !sourceAlive(later.timeout));
ok('closing the window stops listening on localhost', await statusAt(later.port) === 0);

print(`\n${pass} passed, ${fail} failed`);
if (fail)
    System.exit(1);

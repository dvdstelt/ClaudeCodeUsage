import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {claudeCodeCredentialsAvailable} from './lib/usageClient.js';
import {
    AUTHORIZE_URL, TOKEN_URL, CLIENT_ID, REDIRECT_URI, OAUTH_SCOPES,
    DEFAULT_EXPIRES_IN, encoder, decoder,
} from './lib/oauth.js';
import {loadProfiles, saveProfiles, makeProfileId, labelForDirName, ensureProfiles} from './lib/profiles.js';
import {getToken, setToken, clearToken, refreshDeadline, SIGN_IN_REMINDER_MS} from './lib/tokenStore.js';
import {listenForCallback, CallbackCancelled} from './lib/oauthCallback.js';
import {PANEL_SELECTORS, migratePanelWindows} from './lib/usageModel.js';
import {UI_PAGES} from './lib/uiStyle.js';
import {buildUiStylePage} from './lib/uiStylePage.js';

const KOFI_URL = 'https://ko-fi.com/dvdstelt';

// Keys that type nothing, so binding them without a modifier steals no input:
// the function keys (F1-F35, contiguous) and the XF86 media/extra keys, which
// all sit above 0x1008FF00.
const XF86_KEY_BASE = 0x1008ff00;
function isDedicatedKey(keyval) {
    return (keyval >= Gdk.KEY_F1 && keyval <= Gdk.KEY_F35) || keyval >= XF86_KEY_BASE;
}

// Gtk.FileDialog predates GJS's automatic async/finish pairing for this
// class on some GNOME versions, so promisify it explicitly.
Gio._promisify(Gtk.FileDialog.prototype, 'select_folder', 'select_folder_finish');

// URL-safe base64 without padding, as required by PKCE.
function base64url(bytes) {
    return GLib.base64_encode(bytes)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=/g, '');
}

function randomToken() {
    const bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++)
        bytes[i] = GLib.random_int_range(0, 256);
    return base64url(bytes);
}

function codeChallenge(verifier) {
    const hex = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, verifier, -1);
    const raw = new Uint8Array(32);
    for (let i = 0; i < 32; i++)
        raw[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return base64url(raw);
}

// Opens a native folder picker rooted at initialPath; returns the chosen path,
// or null if the user cancelled (or the dialog failed for any reason - not
// worth surfacing, the user can just try again).
async function pickFolder(window, initialPath) {
    const dialog = new Gtk.FileDialog({title: 'Select a Claude Code config folder'});
    if (initialPath) {
        try {
            dialog.set_initial_folder(Gio.File.new_for_path(initialPath));
        } catch {
            // Best-effort; the dialog falls back to its own default location.
        }
    }
    try {
        const folder = await dialog.select_folder(window, null);
        return folder.get_path();
    } catch {
        return null;
    }
}

export default class ClaudeUsagePreferences extends ExtensionPreferences {
    async fillPreferencesWindow(window) {
        const settings = this.getSettings();
        // Carry a pre-1.5 single "panel reflects" choice into panel-windows
        // before the switches below read it (the extension does the same, but
        // prefs can open first).
        migratePanelWindows(settings);

        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'preferences-system-symbolic',
        });
        window.add(page);
        // The other tabs: the sizes, spacing and colors of the top bar and
        // of the popup, and before those what the two have in common.
        for (const {id} of UI_PAGES)
            window.add(buildUiStylePage(settings, window, id).page);

        // ---- which elements appear in the panel ----
        const elements = new Adw.PreferencesGroup({
            title: 'Panel elements',
            description: 'Choose what to show in the top bar.',
        });
        page.add(elements);

        const toggles = [
            ['show-icon', 'Claude icon'],
            ['show-percentage', 'Usage percentage'],
            ['show-tier', 'Subscription tier label'],
            ['show-tier-icon', 'Subscription tier icon'],
        ];
        for (const [key, title] of toggles) {
            const row = new Adw.SwitchRow({title});
            elements.add(row);
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        }

        const remainingRow = new Adw.SwitchRow({
            title: 'Show usage left',
            subtitle: 'Show how much of each usage window and of the extra usage is left instead of how much is used, in the panel and the popup.',
        });
        elements.add(remainingRow);
        settings.bind('show-remaining', remainingRow, 'active', Gio.SettingsBindFlags.DEFAULT);

        // Only has any effect with more than one profile configured.
        const chipRow = new Adw.SwitchRow({
            title: 'Profile tag',
            subtitle: 'Show a short tag (e.g. "DW") before each profile\'s gauge, when you have more than one profile.',
        });
        elements.add(chipRow);
        settings.bind('show-profile-chip', chipRow, 'active', Gio.SettingsBindFlags.DEFAULT);

        // Time-until-reset for each window chosen under "Panel reflects" below.
        const resetRow = new Adw.SwitchRow({
            title: 'Time until reset',
            subtitle: 'Show the time left before each window shown in the panel resets (once for the 7-day windows, which reset together).',
        });
        elements.add(resetRow);
        settings.bind('show-reset', resetRow, 'active', Gio.SettingsBindFlags.DEFAULT);

        const gauges = new Gtk.StringList();
        gauges.append('Circle');
        gauges.append('Bar');
        gauges.append('None');
        const gaugeKeys = ['ring', 'bar', 'none'];

        const gaugeRow = new Adw.ComboRow({
            title: 'Usage gauge',
            subtitle: 'Show a circular ring, a horizontal bar, or no gauge.',
            model: gauges,
        });
        gaugeRow.selected = Math.max(0, gaugeKeys.indexOf(settings.get_string('panel-gauge')));
        gaugeRow.connect('notify::selected', () => {
            settings.set_string('panel-gauge', gaugeKeys[gaugeRow.selected]);
        });
        settings.connect('changed::panel-gauge', () => {
            gaugeRow.selected = Math.max(0, gaugeKeys.indexOf(settings.get_string('panel-gauge')));
        });
        elements.add(gaugeRow);

        // ---- which usage windows the panel shows ----
        // (What divides them, the two divider texts, is under "Top-Bar UI".)
        this._addPanelWindowsGroup(page, settings);

        // ---- when the usage colors change (the colors are under "Shared UI") ----
        const thresholds = new Adw.PreferencesGroup({
            title: 'Color thresholds',
            description: 'How much of a limit must be used before its color changes, in the panel ' +
                'and the popup. Always the share used, also with "Show usage left" on.',
        });
        page.add(thresholds);
        for (const [key, title, subtitle] of [
            ['warning-percent', 'Warning', 'Percentage used from which the warning color shows.'],
            ['critical-percent', 'Critical', 'Percentage used from which the critical color shows. Keep it above the warning.'],
        ]) {
            const row = new Adw.SpinRow({
                title,
                subtitle,
                adjustment: new Gtk.Adjustment({lower: 1, upper: 100, step_increment: 1, page_increment: 5}),
            });
            thresholds.add(row);
            settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        }

        // ---- behaviour ----
        const behaviour = new Adw.PreferencesGroup({title: 'Behaviour'});
        page.add(behaviour);

        const positions = new Gtk.StringList();
        positions.append('Left');
        positions.append('Center');
        positions.append('Right');
        const positionKeys = ['left', 'center', 'right'];

        const positionRow = new Adw.ComboRow({
            title: 'Panel position',
            subtitle: 'Which section of the top bar the indicator sits in.',
            model: positions,
        });
        positionRow.selected = Math.max(0, positionKeys.indexOf(settings.get_string('panel-position')));
        positionRow.connect('notify::selected', () => {
            settings.set_string('panel-position', positionKeys[positionRow.selected]);
        });
        settings.connect('changed::panel-position', () => {
            positionRow.selected = Math.max(0, positionKeys.indexOf(settings.get_string('panel-position')));
        });
        behaviour.add(positionRow);

        const indexRow = new Adw.SpinRow({
            title: 'Position in that section',
            subtitle: 'Raise this to move the indicator further along; 0 puts it first.',
            adjustment: new Gtk.Adjustment({lower: 0, upper: 20, step_increment: 1, page_increment: 5}),
        });
        behaviour.add(indexRow);
        settings.bind('panel-index', indexRow, 'value', Gio.SettingsBindFlags.DEFAULT);

        behaviour.add(this._buildShortcutRow(settings, window));

        const interval = new Adw.SpinRow({
            title: 'Refresh interval',
            subtitle: 'Seconds between usage updates.',
            adjustment: new Gtk.Adjustment({
                lower: 30,
                upper: 600,
                step_increment: 10,
                page_increment: 60,
            }),
        });
        behaviour.add(interval);
        settings.bind('poll-seconds', interval, 'value', Gio.SettingsBindFlags.DEFAULT);

        // ---- profiles (one per Claude Code account / config directory) ----
        await this._addProfilesGroup(page, settings, window);

        // Sign-in is no longer a single global group: each profile row carries
        // its own Connect/Disconnect, since every profile signs in to its own
        // Claude account.
        this._addAboutGroup(page);
    }

    // Adds the "Panel reflects" group: one switch per selector in the
    // panel-windows list (any combination; the panel shows one gauge per
    // matched window, tagged when there is more than one). The switches and
    // the setting are kept in sync both ways, like the combo rows above; GTK
    // does not re-notify an unchanged `active`, so the round trip settles.
    _addPanelWindowsGroup(page, settings) {
        const group = new Adw.PreferencesGroup({
            title: 'Panel reflects',
            description: 'Which usage windows the top bar shows. Turn on more than one ' +
                'to show them side by side, each with a short tag (5h, 7d, model name). ' +
                'With none of them on, the panel falls back to the 5-hour window; to show ' +
                'no gauge at all, set the gauge to "None" and turn off the usage percentage.',
        });
        page.add(group);

        const rows = [
            ['five-hour', '5-hour window', ''],
            ['seven-day', '7-day window', 'All models.'],
            ['scoped', 'Per-model 7-day windows', 'Every model-specific limit, e.g. Fable.'],
            ['max', 'Most constrained', 'Whichever window has the highest usage.'],
            ['worst', 'Worst active limit', 'Highest usage among the active limits; surfaces a maxed-out per-model window.'],
        ];
        const switches = new Map();
        const selected = () => new Set(settings.get_strv('panel-windows'));
        let syncing = false;
        for (const [key, title, subtitle] of rows) {
            const row = new Adw.SwitchRow({title, subtitle});
            row.active = selected().has(key);
            row.connect('notify::active', () => {
                if (syncing)
                    return;
                const on = PANEL_SELECTORS.filter(k => switches.get(k)?.active);
                settings.set_strv('panel-windows', on);
            });
            switches.set(key, row);
            group.add(row);
        }
        settings.connect('changed::panel-windows', () => {
            const on = selected();
            syncing = true;
            for (const [key, row] of switches)
                row.active = on.has(key);
            syncing = false;
        });
    }

    // Adds a "Claude profiles" group: one expandable row per configured
    // profile (name, config folder, its own sign-in, and — only when another
    // profile would remain — remove), plus an "Add profile" row. Each
    // profile is just a Claude Code config directory (the CLAUDE_CONFIG_DIR
    // convention for running multiple accounts on one machine); the extension
    // shows every configured profile side by side and refreshes them together.
    async _addProfilesGroup(page, settings, window) {
        const group = new Adw.PreferencesGroup({
            title: 'Claude profiles',
            description: 'One row per Claude Code account. A profile is a config ' +
                'directory such as ~/.claude or ~/.claude-work (the one you get by ' +
                'running CLAUDE_CONFIG_DIR=~/.claude-work claude). Add one for each ' +
                'account you want visible - and refreshed - at the same time.',
        });
        page.add(group);

        let rows = [];
        const rerender = () => {
            for (const row of rows)
                group.remove(row);
            // Profile rows first, "Add profile" always last. Removal is only
            // offered when another profile would remain: with a single profile
            // there is nothing to fall back to, and deleting it by accident
            // leaves an empty panel that is fiddly to recover from.
            const profiles = loadProfiles(settings);
            rows = profiles.map(p => buildProfileRow(p, profiles.length > 1));
            rows.push(buildAddRow());
        };

        const persist = profiles => {
            saveProfiles(settings, profiles);
            rerender();
        };

        const buildProfileRow = (profile, canRemove) => {
            const row = new Adw.ExpanderRow({title: profile.label, subtitle: profile.configDir});
            group.add(row);

            const nameRow = new Adw.EntryRow({title: 'Name', text: profile.label, show_apply_button: true});
            nameRow.connect('apply', () => {
                const profiles = loadProfiles(settings);
                const p = profiles.find(x => x.id === profile.id);
                if (p) {
                    p.label = nameRow.get_text().trim() || p.label;
                    persist(profiles);
                }
            });
            row.add_row(nameRow);

            const folderRow = new Adw.ActionRow({title: 'Config folder', subtitle: profile.configDir});
            const changeBtn = new Gtk.Button({label: 'Change…', valign: Gtk.Align.CENTER});
            changeBtn.connect('clicked', async () => {
                const dir = await pickFolder(window, profile.configDir);
                if (!dir)
                    return;
                const profiles = loadProfiles(settings);
                const p = profiles.find(x => x.id === profile.id);
                if (p) {
                    p.configDir = dir;
                    persist(profiles);
                }
            });
            folderRow.add_suffix(changeBtn);
            row.add_row(folderRow);

            this._addSignInRows(row, settings, profile, window);

            if (!canRemove)
                return row;

            const removeRow = new Adw.ActionRow({title: 'Remove this profile'});
            const removeBtn = new Gtk.Button({
                label: 'Remove', valign: Gtk.Align.CENTER, css_classes: ['destructive-action'],
            });
            removeBtn.connect('clicked', () => {
                // Drop the profile's stored sign-in too, so a removed account's
                // tokens don't linger in settings.
                clearToken(settings, profile.id);
                Gio.Settings.sync();
                persist(loadProfiles(settings).filter(x => x.id !== profile.id));
            });
            removeRow.add_suffix(removeBtn);
            row.add_row(removeRow);

            return row;
        };

        const buildAddRow = () => {
            const row = new Adw.ActionRow({
                title: 'Add profile',
                subtitle: 'Point at another Claude Code config directory',
            });
            const addBtn = new Gtk.Button({
                label: 'Add…', valign: Gtk.Align.CENTER, css_classes: ['suggested-action'],
            });
            addBtn.connect('clicked', async () => {
                const dir = await pickFolder(window, GLib.get_home_dir());
                if (!dir)
                    return;
                const profiles = loadProfiles(settings);
                if (profiles.some(p => p.configDir === dir))
                    return;
                profiles.push({
                    id: makeProfileId(),
                    label: labelForDirName(GLib.path_get_basename(dir)),
                    configDir: dir,
                });
                persist(profiles);
            });
            row.add_suffix(addBtn);
            group.add(row);
            return row;
        };

        await ensureProfiles(settings);
        rerender();
    }

    // Adds a centered footer crediting the author, linking to the project for
    // bug reports and feature requests, and showing the version.
    // A row showing the current shortcut for opening the popup, which opens a
    // small capture dialog when activated. The key is an "as" array, matching
    // how the shell stores its own keybindings.
    _buildShortcutRow(settings, window) {
        const row = new Adw.ActionRow({
            title: 'Shortcut to open the popup',
            subtitle: 'Opens and closes the usage dropdown without the mouse. Needs a modifier, unless it is a function or media key. Not set by default.',
            activatable: true,
        });

        const label = new Gtk.ShortcutLabel({
            disabled_text: 'Not set',
            valign: Gtk.Align.CENTER,
        });
        const syncLabel = () => {
            label.set_accelerator(settings.get_strv('toggle-menu')[0] ?? '');
        };
        syncLabel();
        settings.connect('changed::toggle-menu', syncLabel);
        row.add_suffix(label);

        const clear = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            tooltip_text: 'Clear the shortcut',
        });
        clear.connect('clicked', () => settings.set_strv('toggle-menu', []));
        row.add_suffix(clear);

        row.connect('activated', () => this._captureShortcut(settings, window));
        return row;
    }

    // Modal that grabs the next key combination. Escape cancels, Backspace
    // clears, and a bare key without modifiers is ignored — otherwise typing a
    // letter would steal it system-wide.
    _captureShortcut(settings, window) {
        const dialog = new Adw.Window({
            modal: true,
            transient_for: window,
            default_width: 380,
            default_height: 180,
            title: 'Set shortcut',
        });

        const view = new Adw.ToolbarView();
        view.add_top_bar(new Adw.HeaderBar({show_end_title_buttons: false, show_start_title_buttons: false}));
        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            valign: Gtk.Align.CENTER,
            spacing: 8,
            margin_start: 24, margin_end: 24, margin_top: 12, margin_bottom: 24,
        });
        box.append(new Gtk.Label({
            label: 'Press the key combination you want to use.',
            wrap: true,
        }));
        box.append(new Gtk.Label({
            label: 'Esc to cancel, Backspace to clear.',
            wrap: true,
            css_classes: ['dim-label'],
        }));
        view.set_content(box);
        dialog.set_content(view);

        const controller = new Gtk.EventControllerKey({propagation_phase: Gtk.PropagationPhase.CAPTURE});
        controller.connect('key-pressed', (_c, keyval, keycode, state) => {
            const mask = state & Gtk.accelerator_get_default_mod_mask();

            if (keyval === Gdk.KEY_Escape && !mask) {
                dialog.close();
                return Gdk.EVENT_STOP;
            }
            if (keyval === Gdk.KEY_BackSpace && !mask) {
                settings.set_strv('toggle-menu', []);
                dialog.close();
                return Gdk.EVENT_STOP;
            }
            // Gtk.accelerator_valid() accepts a bare letter, so it cannot be
            // relied on alone: binding one would swallow ordinary typing
            // system-wide. Require a modifier, except for keys that produce no
            // text at all — the function keys and the XF86 media/extra keys are
            // safe on their own, and are exactly what a keyboard with more than
            // twelve F-keys is for.
            if ((!mask && !isDedicatedKey(keyval)) || !Gtk.accelerator_valid(keyval, mask))
                return Gdk.EVENT_STOP;

            const accel = Gtk.accelerator_name_with_keycode(null, keyval, keycode, mask);
            settings.set_strv('toggle-menu', [accel]);
            dialog.close();
            return Gdk.EVENT_STOP;
        });
        dialog.add_controller(controller);
        dialog.present();
    }

    _addAboutGroup(page) {
        const footer = new Adw.PreferencesGroup();
        page.add(footer);

        const url = this.metadata.url ?? 'https://github.com/dvdstelt/ClaudeCodeUsage';
        const issuesUrl = `${url}/issues/new`;

        const buttons = new Gtk.Box({
            spacing: 8,
            margin_bottom: 16,
            halign: Gtk.Align.CENTER,
        });
        buttons.append(this._buildLinkButton('♥ Buy me a coffee', KOFI_URL));
        buttons.append(this._buildLinkButton('Report a bug', issuesUrl));
        buttons.append(this._buildLinkButton('Request a feature', issuesUrl));
        footer.add(buttons);

        footer.add(new Gtk.Label({
            label: 'Have an issue, want to suggest a feature, or contribute?',
            margin_bottom: 4,
        }));
        footer.add(new Gtk.Label({
            label: `Open a new issue on <a href="${url}">GitHub</a>!`,
            use_markup: true,
            margin_bottom: 24,
        }));

        footer.add(new Gtk.Label({
            label: 'Created by <b>Dennis van der Stelt</b>',
            use_markup: true,
            margin_bottom: 4,
        }));

        const version = this.metadata['version-name'] ?? String(this.metadata.version ?? '');
        if (version) {
            footer.add(new Gtk.Label({
                label: `· Claude Code Usage Monitor v${version} ·`,
                css_classes: ['dim-label'],
            }));
        }
    }

    // A plain button that opens a URL in the default browser.
    _buildLinkButton(label, uri) {
        const btn = new Gtk.Button({label, hexpand: false});
        btn.connect('clicked', () => {
            Gio.AppInfo.launch_default_for_uri(uri, null);
        });
        return btn;
    }

    // Adds this profile's own sign-in rows: a status line, Connect (which opens
    // the browser for a PKCE flow that comes back to a loopback server here by
    // itself), a fallback that pastes the code instead, and Disconnect. Each
    // profile signs in to its own Claude account, so the tokens are stored per
    // profile id rather than as one shared credential. A profile with a usage
    // file needs no sign-in: its status line names the file instead.
    _addSignInRows(expander, settings, profile, window) {
        const hasInApp = () => getToken(settings, profile.id) !== null;

        const statusRow = new Adw.ActionRow({title: 'Sign-in'});
        const statusLabel = new Gtk.Label({valign: Gtk.Align.CENTER});
        statusRow.add_suffix(statusLabel);
        expander.add_row(statusRow);

        const setStatus = (msg, good) => {
            statusLabel.set_label(msg);
            statusLabel.set_css_classes(good ? ['success'] : ['dim-label']);
        };

        // The in-app sign-in's state with the day it stops working, which
        // only a new Connect moves. A sign-in made before the extension kept
        // that day learns it at its next renewal; until then it is plain
        // "Connected".
        const showConnected = () => {
            const end = Number(getToken(settings, profile.id)?.refreshExpiresAt) || 0;
            const now = Date.now();
            if (end && end <= now) {
                statusLabel.set_label('Ended, connect again');
                statusLabel.set_css_classes(['error']);
            } else if (end) {
                const day = GLib.DateTime.new_from_unix_local(Math.floor(end / 1000)).format('%a %-d %b');
                statusLabel.set_label(`Connected until ${day}`);
                statusLabel.set_css_classes([end - now <= SIGN_IN_REMINDER_MS ? 'warning' : 'success']);
            } else {
                setStatus('Connected', true);
            }
        };

        const connectRow = new Adw.ActionRow({
            title: 'Connect this profile',
            subtitle: 'Opens your browser to authorize this account. It comes back here by itself.',
        });
        const connectButton = new Gtk.Button({
            label: 'Connect', valign: Gtk.Align.CENTER, css_classes: ['suggested-action'],
        });
        connectRow.add_suffix(connectButton);
        connectRow.set_activatable_widget(connectButton);
        expander.add_row(connectRow);

        // Shown while the browser is out, for a browser that cannot come back
        // to localhost (one in a sandbox, or on another machine).
        const pasteRow = new Adw.ActionRow({
            title: 'Browser did not come back?',
            subtitle: 'Authorize again and paste the code it shows.',
        });
        const pasteButton = new Gtk.Button({label: 'Use a code', valign: Gtk.Align.CENTER});
        pasteRow.add_suffix(pasteButton);
        pasteRow.set_activatable_widget(pasteButton);
        pasteRow.set_visible(false);
        expander.add_row(pasteRow);

        const codeRow = new Adw.EntryRow({title: 'Paste code from browser', show_apply_button: true});
        codeRow.set_visible(false);
        expander.add_row(codeRow);

        const disconnectRow = new Adw.ActionRow({
            title: 'Disconnect', subtitle: 'Forget this profile\u2019s in-app sign-in.',
        });
        const disconnectButton = new Gtk.Button({
            label: 'Disconnect', valign: Gtk.Align.CENTER, css_classes: ['destructive-action'],
        });
        disconnectRow.add_suffix(disconnectButton);
        disconnectRow.set_activatable_widget(disconnectButton);
        disconnectRow.set_visible(hasInApp());
        expander.add_row(disconnectRow);

        // A profile that reads a usage file (set by hand with dconf) uses no
        // token at all, so it names the file instead of offering Connect. That
        // is also where a dconf edit shows that it took effect.
        if (profile.usageFile) {
            // A path is plain text, not Pango markup.
            statusRow.set_use_markup(false);
            statusRow.set_subtitle(`Reads ${profile.usageFile}`);
            connectRow.set_visible(false);
        }

        // Claude Code's own credentials win when they are usable, so say so
        // rather than implying the user still has to sign in here. A usage-file
        // profile keeps Disconnect only while an old in-app sign-in is still
        // stored, so that one can be removed.
        const refreshStatus = async () => {
            if (profile.usageFile) {
                setStatus('Not needed', false);
                disconnectRow.set_visible(hasInApp());
            } else if (hasInApp()) {
                showConnected();
                disconnectRow.set_visible(true);
            } else if (await claudeCodeCredentialsAvailable(profile.configDir)) {
                setStatus('Using Claude Code', true);
                disconnectRow.set_visible(false);
            } else {
                setStatus('Not connected', false);
                disconnectRow.set_visible(false);
            }
        };
        refreshStatus();

        // The sign-in in progress: its PKCE verifier and state, the redirect
        // URI its authorize request named (the token exchange must repeat it),
        // and the loopback wait when there is one.
        let flow = null;
        const cancelFlow = () => {
            flow?.callback?.stop();
            flow = null;
        };
        // Stop listening on localhost when the window goes away.
        window?.connect('close-request', () => {
            cancelFlow();
            return false;
        });

        const newFlow = redirectUri => ({verifier: randomToken(), state: randomToken(), redirectUri, callback: null});

        const openAuthorizePage = f => {
            const params = [
                'response_type=code',
                `client_id=${encodeURIComponent(CLIENT_ID)}`,
                `redirect_uri=${encodeURIComponent(f.redirectUri)}`,
                `scope=${encodeURIComponent(OAUTH_SCOPES)}`,
                `code_challenge=${encodeURIComponent(codeChallenge(f.verifier))}`,
                'code_challenge_method=S256',
                `state=${encodeURIComponent(f.state)}`,
            ].join('&');
            Gio.AppInfo.launch_default_for_uri(`${AUTHORIZE_URL}?${params}`, null);
        };

        // Trades the code for tokens and stores them, with the day the sign-in
        // stops working.
        const exchangeCode = (f, code, state) => {
            setStatus('Exchanging code\u2026', false);
            connectButton.set_sensitive(false);

            const body = JSON.stringify({
                grant_type: 'authorization_code',
                code,
                state,
                client_id: CLIENT_ID,
                redirect_uri: f.redirectUri,
                code_verifier: f.verifier,
            });
            const session = new Soup.Session();
            const message = Soup.Message.new('POST', TOKEN_URL);
            message.request_headers.append('Content-Type', 'application/json');
            message.set_request_body_from_bytes(
                'application/json', new GLib.Bytes(encoder.encode(body)));

            session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, null, (sess, result) => {
                // A code from the browser is used once; a pasted one can be
                // corrected and applied again.
                if (f.callback && flow === f)
                    flow = null;
                try {
                    const bytes = sess.send_and_read_finish(result);
                    const text = bytes ? decoder.decode(bytes.get_data()) : '';
                    if (message.status_code !== 200) {
                        console.error(`Claude Code Usage Monitor prefs: token exchange HTTP ${message.status_code}: ${text}`);
                        setStatus(`Error ${message.status_code}`, false);
                        return;
                    }
                    const resp = JSON.parse(text);
                    const now = Date.now();
                    setToken(settings, profile.id, {
                        accessToken: resp.access_token,
                        refreshToken: resp.refresh_token ?? '',
                        expiresAt: now + (resp.expires_in ?? DEFAULT_EXPIRES_IN) * 1000,
                        refreshExpiresAt: refreshDeadline(resp, now),
                    });
                    // prefs is short-lived and may exit as soon as the window
                    // closes; force the token to disk rather than trusting the
                    // backend's async flush, or a sign-in done just before
                    // closing is silently lost.
                    Gio.Settings.sync();
                    showConnected();
                    codeRow.set_visible(false);
                    disconnectRow.set_visible(true);
                    if (flow === f)
                        flow = null;
                } catch (e) {
                    console.error(`Claude Code Usage Monitor prefs: token exchange failed: ${e.message}`);
                    setStatus('Exchange failed', false);
                } finally {
                    connectButton.set_sensitive(true);
                    pasteRow.set_visible(false);
                }
            });
        };

        // The fallback: the authorize page shows a code to paste here.
        const startPasteFlow = () => {
            cancelFlow();
            flow = newFlow(REDIRECT_URI);
            openAuthorizePage(flow);
            pasteRow.set_visible(false);
            codeRow.set_text('');
            codeRow.set_visible(true);
            setStatus('Waiting for code\u2026', false);
        };

        connectButton.connect('clicked', () => {
            cancelFlow();
            const f = newFlow(null);
            try {
                f.callback = listenForCallback({state: f.state});
            } catch (e) {
                console.error(`Claude Code Usage Monitor prefs: cannot listen on localhost, pasting a code instead: ${e.message}`);
                startPasteFlow();
                return;
            }
            f.redirectUri = f.callback.redirectUri;
            flow = f;
            openAuthorizePage(f);
            codeRow.set_visible(false);
            pasteRow.set_visible(true);
            setStatus('Waiting for the browser\u2026', false);
            f.callback.result.then(code => {
                if (flow === f)
                    exchangeCode(f, code, f.state);
            }, e => {
                if (e instanceof CallbackCancelled || flow !== f)
                    return;
                flow = null;
                pasteRow.set_visible(false);
                console.error(`Claude Code Usage Monitor prefs: sign-in callback: ${e.message}`);
                setStatus(/timed out/i.test(e.message) ? 'Timed out, try again' : 'Not completed', false);
            });
        });

        pasteButton.connect('clicked', startPasteFlow);

        codeRow.connect('apply', () => {
            if (!flow || flow.callback) {
                setStatus('Click Connect first', false);
                return;
            }

            // Accept the raw "code#state" the callback page shows, or a full
            // pasted callback URL.
            const input = codeRow.get_text().trim();
            let code = input;
            let state = flow.state;
            try {
                const url = new URL(input);
                if (url.searchParams.has('code'))
                    code = url.searchParams.get('code');
                if (url.searchParams.has('state'))
                    state = url.searchParams.get('state');
            } catch {
                const hash = code.indexOf('#');
                if (hash !== -1) {
                    state = code.slice(hash + 1);
                    code = code.slice(0, hash);
                }
            }

            if (!code) {
                setStatus('Code cannot be empty', false);
                return;
            }

            exchangeCode(flow, code, state);
        });

        disconnectButton.connect('clicked', () => {
            cancelFlow();
            clearToken(settings, profile.id);
            Gio.Settings.sync();
            codeRow.set_visible(false);
            pasteRow.set_visible(false);
            refreshStatus();
        });
    }
}

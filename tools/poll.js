#!/usr/bin/env -S gjs -m
// Standalone check: validates the usage client against the live API.
//   gjs -m tools/poll.js                    (uses ~/.claude)
//   gjs -m tools/poll.js ~/.claude-work      (a second Claude Code profile)
import GLib from 'gi://GLib';
import System from 'system';
import {UsageClient, defaultConfigDir} from '../src/lib/usageClient.js';
import {normalizeWindows, normalizeSpend} from '../src/lib/usageModel.js';

const loop = GLib.MainLoop.new(null, false);

// GJS exposes extra script arguments as the global ARGV regardless of module
// mode. Accept an absolute path, a ~/-relative path, or a path relative to cwd.
function resolveConfigDir(arg) {
    if (!arg)
        return defaultConfigDir();
    if (arg.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), arg.slice(2)]);
    if (GLib.path_is_absolute(arg))
        return arg;
    return GLib.build_filenamev([GLib.get_current_dir(), arg]);
}

// `--usage-file PATH` reads usage from a local file instead of the API, the
// same way a profile with a usage file does; an optional config dir follows.
const args = typeof ARGV !== 'undefined' ? [...ARGV] : [];
let usageFile = null;
const fileFlag = args.indexOf('--usage-file');
if (fileFlag !== -1) {
    usageFile = resolveConfigDir(args[fileFlag + 1]);
    args.splice(fileFlag, 2);
}
const configDir = resolveConfigDir(args[0]);

async function run() {
    const client = new UsageClient({configDir, usageFile});

    print('config dir:', configDir);
    if (usageFile)
        print('usage file:', usageFile);
    print('tier (from disk):', JSON.stringify(await client.tierFromDisk()));

    const profile = await client.fetchProfile();
    print('\nprofile:');
    if (profile) {
        print('  max:', profile.account?.has_claude_max, '| pro:', profile.account?.has_claude_pro);
        print('  org type:', profile.organization?.organization_type);
        print('  rate tier:', profile.organization?.rate_limit_tier);
    } else {
        print('  (none: usage comes from a file)');
    }

    const usage = await client.fetchUsage();

    // Raw top-level keys, so it is obvious which shape the API is returning.
    print('\nraw usage keys:', Object.keys(usage).join(', '));
    print(`  limits[]: ${Array.isArray(usage.limits) ? usage.limits.length : '(none)'} entr${usage.limits?.length === 1 ? 'y' : 'ies'}`);

    // Normalised windows — exactly what the extension renders.
    print('\nusage windows (normalised):');
    for (const w of normalizeWindows(usage)) {
        const active = w.isActive ? '  [active]' : '';
        const sev = w.apiLevel !== 'ok' ? `  api:${w.apiLevel}` : '';
        print(`  ${w.label}: ${Math.round(w.utilization)}%  resets ${w.resetsAt ?? '(n/a)'}${sev}${active}`);
    }

    const spend = normalizeSpend(usage);
    if (spend) {
        const pct = spend.percent !== null ? ` (${spend.percent}%)` : '';
        print(`\nextra usage: ${[spend.used, spend.limit].filter(Boolean).join(' / ')}${pct}  [${spend.level}]`);
    }
}

// Exit only after the main loop has stopped: calling System.exit() from a
// promise callback while the loop is still running hangs instead of exiting.
let exitCode = 0;
run()
    .catch(e => {
        printerr('ERROR:', e.message);
        if (e.body)
            printerr('BODY:', e.body);
        exitCode = 1;
    })
    .finally(() => loop.quit());

loop.run();
if (exitCode)
    System.exit(exitCode);

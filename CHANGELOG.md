# Changelog

All notable changes to Claude Code Usage Monitor are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added
- Last known values. When a refresh fails, whatever the reason (the API refuses or cannot be reached, a usage file is empty or out of date), the profile keeps its last good values in their usual colors, faded, and the line under them says since when they stand and why there is nothing newer, for example `As of 12:27 · Rate limited by Claude; will retry shortly.` Before, a failed refresh replaced the numbers with an error and every gauge read `!` (only a rate limit while numbers were on screen stayed silent). The values are kept on disk per profile, so they are there right after logging in too, and signing out removes them. **Old values** under **Shared UI** sets how far they fade.

### Changed
- A window whose reset has passed reads 0 % with no reset time, the way the API reports a window nobody has used yet. Before, it kept its old number until the next successful refresh, which for a usage file could be a window observed hours ago.

## 1.7.0 - 2026-12-03

Thanks to @ToS0 for reading usage from a local file per profile (#36).

### Added
- A warning before a Connect sign-in stops working. Anthropic ends a Connect sign-in on a fixed date, about four weeks after you connect, and the automatic refresh does not change that date. Before, the profile showed "Session expired" on that day with no warning. Now the popup shows the date in the last three days, and the preferences window shows it next to "Connected". After that date, the popup says "Sign-in ended on" the date instead of "Session expired".
- A usage file per profile: a local JSON file in the shape of the usage API response that the profile shows instead of asking the API. Such a profile needs no sign-in, so it works for accounts that only have a long-lived token from `claude setup-token` (which the usage API refuses for lack of the `user:profile` scope), for example when a proxy or a script writes one file per account. It is set by hand with dconf (see the README), and the profile's sign-in row in the preferences then names the file instead of offering Connect. A file without usage windows, or one whose top-level `fetched_at` (or, without one, its modification time) is more than 30 minutes old, shows as an error instead of old numbers. `tools/poll.js --usage-file PATH` checks such a file from the command line.

### Changed
- Connect no longer needs a pasted code. After you authorize, the browser comes back to a small server on `localhost`, as Claude Code does. For a browser that cannot reach `localhost`, **Use a code** keeps the old flow.

## 1.6.2 - 2026-12-02

### Fixed
- The review check of extensions.gnome.org flagged 1.6.1 (EGO-L-002): each bar in the dropdown kept its layout manager in a field with no matching `destroy()`. A layout manager has no `destroy()`, so the bar now reaches it through its track. The bars look and work as before.

## 1.6.1 - 2026-12-01

Thanks to @npkhang99 for the fixes to the dropdown's bars and plan pill (#32), and to @nazimaraz for the fix for expired tokens with no refresh token (#35).

### Fixed
- The bars in the dropdown could stop short of the end again: a refresh while the dropdown was closed sized them from the track's default 300px instead of its real width, and opening the dropdown did not correct them. Most visible with "Show usage left", where a 100% bar stopped about 20px short (#32).
- The plan pill in the dropdown ("TEAM", "MAX 5x") was nearly invisible with the light shell style: its text was a fixed light peach. It now takes the dropdown's text color, so it reads in light and dark mode. Its color can still be set under "Popup UI" (#32).
- A profile whose Claude Code token on disk had expired and had no refresh token showed "Session expired" on every poll and no usage. This happens with a long-lived `claude setup-token` token, or once Claude Desktop is the only thing signed in. Such a token can never be refreshed, so the extension no longer asks for a new one. It uses the profile's own sign-in instead, or shows the profile as signed out and points to Connect in its settings (#35).

## 1.6.0 - 2026-10-22

Thanks to @npkhang99 for the "Show usage left" option (#25), and to @Power-tile for the idea of the pace marker (#26).

### Added
- A "Show usage left" option: the panel and the popup show how much of each usage window and of the extra usage is left instead of how much is used, and the gauges fill with what is left. Their colors still follow the usage, and near the limit the gauge's empty part turns amber or red too, so the warning stays visible when little is left. Off by default (#25).
- A pace marker on the meters in the dropdown: a thin line at the usage that an even rate of use gives by now. For example, one day into the 7-day window the line is at 1/7 (about 14%). A fill past the line is ahead of pace. With "Show usage left" on, the line is at the share an even rate leaves (6/7 in that example), so a fill short of the line is ahead of pace. The marker is on by default. The new "Pace marker" group on the "Popup UI" tab has a switch for it, its color (by default the popup's text color), its line width, and how far it reaches above and below the bar. A meter with no reset time and the extra-usage meter have no line.

## 1.5.1 - 2026-10-14

Thanks to @zeroSteiner for the extra-usage bar that pooled and enterprise accounts now get (#18), and to @francisco-polaco for the GNOME Shell 51 fix (#28).

### Fixed
- The extension failed to load on GNOME Shell 51 ("No property vertical on
  StBoxLayout"), which removed the old `vertical` property. It now uses
  `orientation` on shell 51 and later, `vertical` on the older ones, and
  `metadata.json` lists shell 51.
- Pooled/usage-based accounts (e.g. enterprise seats) that don't get a 5-hour/7-day rate-limit breakdown from the API now show their extra-usage percentage as a bar, in both the panel gauge and the dropdown, instead of an empty ring and a bare "-".

## 1.5.0 - 2026-09-29

Thanks to @shiznatix, who contributed most of this release: several usage windows side by side in the panel, the dividers, the subscription tier icon, and the "Shared UI", "Top-Bar UI" and "Popup UI" tabs (#19).

### Added
- The panel can show several usage windows at once: "Panel reflects" is now a
  set of switches (5-hour, 7-day, per-model, most constrained, worst active
  limit), with one gauge per matched window, tagged when more than one is shown.
- Two dividers, under "Dividers" in the preferences' "Top-Bar UI" tab. The
  window divider sits between the panel's usage windows (blank, the default,
  keeps a plain gap).
  The lead divider sits between the leading elements (Claude icon, profile
  tag, subscription tier) and the gauges, and between profiles; it defaults
  to a thin vertical line. For either, a single `|` draws that line, other
  text (e.g. `·`) is shown as typed, and blank shows nothing.
- A "Subscription tier icon" panel option. The icons are the same orange as
  the Claude icon. Tiers without their own icon (e.g. Max 5x / 20x) use the
  base tier's; a tier with no artwork shows no icon.
- Three new tabs in preferences, "Shared UI", "Top-Bar UI" and "Popup UI",
  with the sizes, spacing, padding, fonts and colors of the indicator and of
  the popup, applied as you change them. A changed value gets its own reset
  button, and each tab's "Reset all" (with a confirmation) puts that tab back
  to the defaults. "Shared UI" holds what the top bar and the popup have in
  common: the usage colors, and four common values (muted text color, divider
  and separator color, bar corner radius, percentage font weight) that each
  element's own value on the other two tabs follows until it is changed
  there. Among the rest: the model name before a per-model gauge (e.g.
  "Fable") can be styled apart from the "5h" / "7d" tags, the time until
  reset can show its numbers in bold and its units regular ("Bold numbers"),
  and one line style covers every separator in the popup.
- The usage percentage in the panel can sit on top of its gauge (inside the
  circle, or over the bar) instead of next to it, and has a font size and a
  "Show the % sign" switch of its own: "Usage percentage" under "Top-Bar UI".

### Changed
- The 7-day and per-model 7-day windows reset together (within 5 minutes of
  each other), so the panel now shows them as one group: no divider between
  them, and the time until reset once, after the last of them.
- "Subscription tier" is now "Subscription tier label", and it sits at the
  left, after the Claude icon, instead of at the far right.
- The separator between profiles in the panel is now the lead divider, so it
  can be changed or removed.
- The first preferences tab is now "General" (it was "Panel").
- A few popup defaults were evened out so that values meant to be the same
  are: every separator line has 10px above and below it, and the extra-usage
  and error lines are 9pt like the other secondary text. The circle gauge's
  track is the same grey as the bar gauge's. The popup's separator lines take
  the panel dividers' color (grey at 50% instead of 25%), now that the two
  are one shared value.
- Less work between polls: the panel is only laid out again when what it
  shows changes, unchanged gauges are not repainted, and the popup's
  captions are only updated while it is open.
- The popup shortcut can be a function key (F1-F35) or a media key on its own, without a modifier. A bare letter, digit, space or Escape still needs one, so the shortcut cannot swallow ordinary typing (#13).

### Fixed
- After a failed refresh the panel's `!` no longer reverts to the old values
  on the next countdown tick; it stays until a refresh succeeds.
- The popup shortcut now closes the popup as well as opening it; before, a second press did nothing while the popup was open (#13).
- An account without an active subscription now gets a message saying so, in the API's own words when it gives any, instead of a generic or misleading error such as "rate limited".

## 1.4.2 - 2026-08-28

### Changed
- Internal change for extensions.gnome.org review compliance: the Soup imports
  no longer pin a version. No user-facing changes.

## 1.4.1 - 2026-08-26

### Added
- A "Buy me a coffee" button in the preferences footer, next to Report a bug
  and Request a feature, and a ko-fi link on the extension's page alongside the
  existing PayPal one.

## 1.4.0 - 2026-08-26

Thanks to @rafi0x for the multiple-profile support.

### Added
- Support for multiple Claude Code profiles (separate `CLAUDE_CONFIG_DIR`
  accounts, e.g. `~/.claude` and `~/.claude-work`). All configured profiles are
  shown side by side in the panel and the dropdown, and refresh together with
  a single "Refresh all" action. Profiles are auto-detected on first run and
  can be renamed, repointed, added, or removed from a new "Claude profiles"
  group in preferences.
- A profile whose config directory has no Claude Code login is now shown as
  signed out, instead of silently displaying another account's usage.
- Each profile can sign in to its own Claude account, from its own row in
  preferences, so a second account no longer needs the Claude Code CLI. Tokens
  are kept per profile, and an existing single sign-in is carried over on
  upgrade rather than being lost.
- The indicator can be placed in any section of the top bar - left, center, or
  right - and positioned among the other items there, without needing a
  separate panel-organiser extension (#1).
- An optional keyboard shortcut opens the usage popup, the way `Super+S` opens
  GNOME's quick settings. Not set by default (#13).
- A "Profile tag" toggle hides the short two-letter tag shown before each
  profile's gauge, for anyone who would rather keep the panel narrow.

### Changed
- GNOME Shell 46 and 47 are now supported (previously 48-50 only), covering
  Ubuntu 24.04 LTS.
- The account name now appears in each profile's subtitle (for example
  "Dennis · Claude Code · active"), so it stays visible now that the popup
  header shows the profile's own label.
- The subscription pill follows the plan the API reports rather than a fixed
  list, so team and enterprise seats are labelled correctly.
- Each profile has its own header in the popup - its own logo and the name you
  gave it - instead of one static heading above the list. With a single profile
  the popup reads the way it did before profiles existed.
- The "Updated" time sits once at the bottom of the popup instead of being
  repeated in every profile section, since all profiles refresh together.
- "Remove this profile" is only offered when another profile would remain, so
  the last one cannot be deleted by accident.

## 1.3.0 - 2026-08-21

Thanks to @amalakhovsky, who contributed everything in this release: the
dynamic `limits[]` rework and the 100% bar fill.

### Added
- Per-model usage windows. Anthropic's usage endpoint now reports its windows in
  a self-describing `limits[]` array that includes model-scoped limits (e.g. a
  weekly Fable window). The popup renders one meter per reported window
  dynamically, so any current or future model the API breaks out shows up
  automatically instead of being silently dropped.
- A "Worst active limit" option for *Panel reflects*, so the top-bar gauge can
  surface whichever limit is most severe right now — a maxed-out per-model
  window reaches the panel even when the 5-hour and 7-day totals are calm.

### Changed
- Gauge colors are now floored at the severity the API reports for each window:
  the existing burn-consequence coloring still applies, but a window the API
  flags as warning/critical never reads calmer than that.
- The extra-usage line now uses the structured `spend` object (authoritative
  amount, limit, percentage, and severity) when present, falling back to the
  older `extra_usage` field — and scales it by the API's own decimal places
  instead of assuming cents. It tints amber/red with the spend severity.

### Fixed
- The popup usage bars now fill completely at 100%. The fill was sized from a
  fixed pixel constant while the track stretches to the popup's width, so a
  maxed-out window stopped a few pixels short of the end; the fill is now sized
  as a fraction of the track's actual width and always reaches the end.

## 1.1.2 - 2026-07-10

### Changed
- Gauge colors now reflect the *consequence* of a fast burn, not just the
  projected percentage. A window only turns red when you're out of headroom now
  or would be locked out for a meaningful stretch; a burn that only just runs
  out right before the reset stays amber. The caption matches (e.g. "on pace to
  run out just before reset" instead of "burning fast").
- Long dropdown captions (and the extra-usage / error lines) now wrap onto a
  second line instead of running off the edge of the popup.

## 1.1.1 - 2026-06-25

### Changed
- The preferences sign-in section now appears whenever the on-disk Claude Code
  token is expired, instead of staying hidden behind stale credentials.

## 1.1.0 - 2026-06-24

### Added

- Fallback to the in-app (browser) sign-in when Claude Code's stored
  credentials are unusable — so the extension works for people who only use
  Claude Desktop and never sign in to the Claude Code CLI.

### Fixed

- A failed token refresh (e.g. an expired refresh token) now shows a clear
  "session expired, sign in again" message instead of a cryptic "HTTP 400".

## 1.0.3 - 2026-06-22

### Added
- Optional time-until-reset countdown in the panel, next to the gauge and
  percentage (Panel elements ▸ Time until reset; off by default). It follows
  the same window as "Panel reflects" and ticks down live between polls.
  Thanks to @ClemDNL.

## 1.0.2 - 2026-06-08

### Added
- A PayPal donation link on the extension's page.

### Changed
- The rate-projection warning now explains itself: instead of a bare
  "proj N%", a window burning fast enough to run out early reads
  "burning fast — out in ~Xh Ym at this rate", and a slower-rising window
  reads "on track for ~N% by reset".

## 1.0.1 - 2026-06-08

### Changed
- Internal maintenance for extensions.gnome.org review compliance: switched to
  asynchronous credential file access, explicit teardown of panel widgets, and
  proper signal cleanup. No user-facing changes.

## 1.0.0 - 2026-06-04

### Added
- Initial release.
- Panel indicator with a Claude icon, a usage gauge (circular ring, horizontal
  bar, or none), a usage percentage, and a subscription tier label — each
  toggleable independently.
- Dropdown with per-window meters: the 5-hour window, the 7-day window, and any
  per-model 7-day windows the API reports (e.g. Opus, Sonnet), discovered
  automatically.
- Rate projection: meters, the ring, and the panel percentage are colored by
  projected end-of-window usage at the current burn rate.
- Live countdown: the "resets in" captions tick down between polls.
- Theme-aware ring that follows the panel text color on light and dark themes.
- Configurable refresh interval and choice of which window the panel reflects
  (5-hour, 7-day, or whichever is most constrained).
- Reuses Claude Code's existing OAuth token (refreshing it when near expiry), or
  an in-app PKCE browser sign-in from preferences when Claude Code is not
  present.
- Supports GNOME Shell 48, 49, and 50.

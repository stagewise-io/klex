# Changelog

All notable Klex Desktop changes are documented here. **Prepare Klex Desktop
Release** generates each stable section, and the release workflow publishes
the released version's section as its release notes.

## 0.2.0 (2026-12-04)

First stable release of Klex Desktop: pair this computer with Klex Cloud from
the tray, keep it connected in the background, and update automatically.

### Features

- add the Klex Desktop release flow with signed builds and auto-updates (1ac78f3)
- add Klex Desktop tray app (4feb7f9)

### Bug Fixes

- keep custom ## headings in release notes up to the next version heading (260e735)
- drop the captured --version check that PowerShell can't report an exit code for (2b2509e)
- pass the release install checks on Linux and Windows and run them in PR CI (682a4e7)
- keep a failed update for retry and install the full workspace in release jobs (777d524)
- never auto-release on the push that introduces apps/desktop/package.json (1201557)
- drain ignored pairing links and clear them on Forget (34e72bc)
- allow macOS Quit, ignore pair links during consent, clear stale org on stop (11c9323)
- keep pairing links that arrive while Forget runs (7f0559d)
- serialize daemon stop with start and ignore pairing links once paired (f079127)

### Other Changes

- document Prepare Klex Desktop Release and track shared release scripts in turbo (ada1863)
- add a Prepare Klex Desktop Release workflow (cc7f611)
- build unsigned Klex Desktop bundles on Linux, macOS, and Windows (d2b9b25)

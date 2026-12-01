# My Docket

A personal Smartsheet docket for macOS (Electron). Shows your tasks, media plan assets and proof comments, with an in-app proof viewer.
Each person connects with their own Smartsheet API token, which stays in their Mac's Keychain. Nobody sees anyone else's data.

## Layout

- `src/` the app code (this is what updates). `version.json` holds the version.
- `shell/` the small launcher baked into the installed app. It runs the newest code it can find.
- `scripts/build-payload.sh` builds `payload.zip` locally.
- `.github/workflows/release.yml` builds and publishes a release when a `v*` tag is pushed.

## How updates work

Installed apps check this repo's latest GitHub Release (on launch, every 6 hours, or from the "check for updates" link in the sidebar).
A release carries `payload.zip` and `payload.sha256`. The app verifies the checksum, unpacks the update into the user's own
`~/Library/Application Support/my-docket/payloads/<version>`, and shows "Restart now". The signed app itself is never modified.
If an update fails to start, the app falls back to the version bundled in the install.

## Shipping an update

1. Change code in `src/`.
2. Bump `src/version.json` (for example `7.2.0`).
3. Commit and push to `main`.
4. The workflow sees the new version, builds `payload.zip`, and publishes release `v7.2.0`. Teammates get it within hours, or immediately via "check for updates".

A push that does not change the version publishes nothing, so it is safe to commit work in progress.

## When a full reinstall is needed

Only when something outside `src/` changes: the Electron version, the bundled ffmpeg, or the `shell/` launcher.
Rebuild the app and hand teammates the new zip (the install instructions are in the handoff zip).

## Notes

The installed app is ad-hoc signed, not notarized. First install uses a Terminal line that clears the download block.
In-app updates are not affected, because files the app downloads itself are not quarantined.
Internal Milan use. The bundled ffmpeg is a GPL build, so the app bundle is not published here.

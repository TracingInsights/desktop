# TracingInsights Desktop (Electron)

A desktop app that loads the TracingInsights web app and acts as the
**inference harness** for AI provider calls. It owns custom-provider
credentials, the HTTP protocol layer, and streaming — all in the Electron
**main process** — so those calls run through the user's own machine instead
of the TracingInsights server.

## Why this exists

An Electron main process has no CORS restrictions, so it can reach the
user's own local or hosted endpoints that a browser page often cannot, and
the app runs the protocol layer itself. Desktop users bring **custom
providers**: a local model (Ollama / LM Studio / vLLM / llama.cpp on
`127.0.0.1`) or a hosted OpenAI-compatible endpoint (Fireworks, Together,
DeepInfra, …), speaking one of three wire protocols (`openai-completions`, `openai-responses`, `anthropic-messages`).

The tif1 fine-tuned model runs **in the window itself** over WebGPU
(provider "In-browser (WebGPU)", `docs/browser-model.md`): its requests stay
in the renderer (the engine lives in the page), never in the main-process
harness. This is the only way the app runs it; there is no llama-server
option for tif1 (the engine is faster). On Linux the shell turns on the
WebGPU and Vulkan switches itself (`src/main.mjs`).

## How it works

```
┌────────────────────────────── Electron ────────────────────────────────┐
│ BrowserWindow ── loads https://tracinginsights.com ──────┐            │
│                                                          │            │
│   window.tif1aiDesktop (preload, contextIsolation+sandbox)│            │
│     ipcRenderer.invoke('providers:*' | 'inference:*')     │            │
│                                                          ▼            │
│   Electron main process (src/main.mjs + modules)                      │
│     ├─ Custom provider registry (JSON file, keys via safeStorage)     │
│     ├─ Protocol adapters: completions / responses / anthropic         │
│     │    (native Node fetch — no CORS)                                │
│     └─ Streaming relay → webContents.send('inference:chunk', …)       │
└────────────────────────────────────────────────────────────────────────┘
```

- The **preload** (`src/preload.cjs`) exposes a narrow, typed
  `window.tif1aiDesktop` surface; there is no generic `invoke` passthrough.
  The web app detects the shell (`isDesktopShell()`) and drives custom
  providers over IPC; Google / OpenRouter keep the renderer → server-proxy
  path.
- **Credentials** live in the main process, stored with Electron
  `safeStorage` (Keychain / Credential Manager / kwallet). Keys are
  **write-only** over IPC — the page only ever sees `hasKey` / `masked`
  signals, never the key value.
- **Streaming** uses chunked `webContents.send('inference:chunk', …)` events
  keyed by a caller-supplied `requestId`; `inference.abort(requestId)`
  cancels either a stream or an in-flight `generate`. On page navigation /
  window destruction the harness aborts every in-flight request so a
  page-side promise can never hang.
- On macOS the app (and harness) stays alive in the dock after closing the
  window; on Windows/Linux closing the window quits and tears the harness
  down — unless close-to-tray is on (see "Desktop pets & tray" below).

## IPC surface (summary)

See `docs/custom-providers-desktop.md` §7.2 for the full contract.

- `providers.list / add / update / remove / test / listModels`
- `inference.generate / stream / abort`
- `onStreamChunk(cb)` / `onStreamEnd(cb)` → `{ requestId, delta }` /
  `{ requestId, text, usage?, finishReason?, error? }`
- `pets.*` (harness 1.1.0) and `liveTiming.*` (harness 1.3.0, see
  "Live timing" below)

Fallible methods resolve a discriminated `{ ok: true, … } | { ok: false,
error }` envelope rather than rejecting, because `ipcRenderer.invoke`
rejections drop custom error fields.

## Security model

| Threat                               | Mitigation                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Untrusted page calls IPC             | `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`; every `ipcMain.handle` rejects senders that aren't the app-origin document in the main window (`isTrustedAppSender` in `src/ipc.mjs`).                                                                                                                                                                                         |
| SSRF via a compromised page          | Inference sends only `providerId` / `model` / `messages` — never a raw URL. Targets come from the user's own registry; loopback hosts over `http`, remote hosts over `https` only (`src/protocols/shared.mjs` `isAllowedTarget`). The one raw-URL primitive, `providers.listModels`, is a page-supplied `GET` (discover-before-save) and uses only a page-supplied key — never a stored credential. |
| Redirect bypass of target validation | All adapters issue `redirect: 'manual'` and re-validate every `Location` against the loopback/`https` rule before following it (native `fetch` would otherwise follow a `https → http://169.254.169.254` hop).                                                                                                                                                                                      |
| XSS-to-persistence escalation        | Registry writes that reroute traffic (add, or update where `baseUrl`/`protocol` change) are confirmed with a native `dialog.showMessageBox` naming the target `baseUrl`; metadata-only edits apply silently. The Settings list always shows each entry's id, label, and `baseUrl`.                                                                                                                  |
| Credential exfiltration              | Keys are write-only over IPC; stored via `safeStorage`; the page never reads them back. On Linux without a keyring (`safeStorage` unavailable / `basic_text`), keys fall back to a mode-`0600` plaintext file and the Settings UI surfaces a "keys stored unencrypted" warning — the harness never silently refuses to save.                                                                        |
| Streaming abuse / leaks              | Requests are scoped by `requestId`, coalesced into ~30–60 ms batches, and aborted on page navigation / window destruction. Generous connect/first-token + idle-chunk timeouts cap a stalled-but-open stream.                                                                                                                                                                                        |

## Desktop pets & tray

Codex-style animated pets float on the desktop in their own transparent,
always-on-top window (`src/pets/`, bundled page `src/pet/`). As-built doc:
`docs/DESKTOP_PETS.md`; design and owner decisions:
`docs/DESKTOP_PETS_PLAN.md`.

- **No pet art ships with the app.** Users pick pets in the website gallery
  at `/settings/pets` (shown in the main window; menu "Pets…", tray "Choose
  pet…") or import a downloaded `.zip` / folder. Pets live in
  `userData/pets/`; Codex pets in `~/.codex/pets` (or `$CODEX_HOME/pets`)
  are listed read-only. Tests use generated atlases only.
- **Only the main process talks to Petdex** (`petdex.dev` /
  `assets.petdex.dev`, allowlisted), and only while the gallery asks. Every
  pet — Petdex, Codex folder or import — passes `src/pets/pet-validate.mjs`
  first. The pet window loads only bundled files and `pet-asset://` sprites.
- **Reactions**: chat activity from the page (`pets.signal`), the F1
  calendar from `https://tracinginsights.com/desktop/schedule.json`
  (fetched on launch and every 24 h, cached in `userData`) as speech bubbles
  only — never OS notifications. "During sessions" = Calm (default) /
  Lively / Off; Quiet for 1 h or until the session ends from the pet's
  right-click menu or the tray.
- **Tray**: closing the window destroys it and the app keeps running in the
  tray (setting "Closing the window quits the app" opts out); reopen from
  the tray, by double-clicking the pet or by launching the app again.
  Launch at login is opt-in.
- **Linux**: with pets on in a Wayland session, the app relaunches itself
  once with `--ozone-platform=x11` in argv (XWayland) so the pet can stay on
  top and position itself — `app.commandLine.appendSwitch` is too late in
  Electron 38+ (no windows are drawn). Without XWayland (`DISPLAY` unset)
  there is no floating pet. The tray needs a
  StatusNotifier host (GNOME: the AppIndicator extension).
- **Native pet** (`docs/DESKTOP_PETS_NATIVE_PLAN.md`): when the installer
  carries `resources/ti-pet/ti-pet-<platform>-<arch>` (built by the
  `TracingInsights/petdex` fork, pinned in `native-pet.json`), that small
  program draws the pet and owns the tray. Closing the window compiles the
  next 7 days into `userData/pet-timeline.json`, hands it over on
  `userData/pet.sock` (token in `userData/pet-token`, both 0600) and **quits
  Electron**; the pet starts the app again with `--pets-open=<path>`,
  `--pets-refresh` (windowless recompile, < 1 s measured) or
  `--pets-install-update`. Quit from either side quits both. No binary, or
  one that cannot start → the Electron pet window above (`pets.status()`
  `renderer` / `rendererReason`; a failed start is remembered in
  `userData/pet-native-failure.json` so the next start relaunches under
  XWayland and the fallback pet can show). Dev:
  `TIF1AI_NATIVE_PET=<path to a ti-pet build or a wrapper>`,
  `TIF1AI_PETS_RENDERER=electron` forces the fallback; the protocol stub
  `src/pets/test-fixtures/native-pet-stub.mjs` stands in for the binary in
  tests.
- Settings: `userData/pets-settings.json` (pets off until a pet is picked).
  Tests: `bun test src/pets/`.

## Live timing

Users sign in with their own F1 account; the app records F1's live-timing
feed on their computer and the `/` dashboard draws its charts from it during
a session (plan and owner decisions LT-1 … LT-16:
`docs/LIVE_TIMING_PLAN.md`). Free for every desktop user; unofficial, not
affiliated with Formula 1.

- **One switch**, "Use my F1 account for live data"
  (`userData/live-settings.json`, off by default). Off = the app never
  contacts F1. On = it records every session in the background while it
  runs (window or tray), driven by the same `/desktop/schedule.json` the pets
  fetch (no second request), and keeps the last 3 sessions.
- **Main process** (`src/live/`): `index.mjs` is the service (switch,
  account, session windows, engine lifecycle, `LiveStatus`); `ipc.mjs` the
  `liveTiming:*` handlers; `f1-auth.mjs` / `token-store.mjs` / `jwt.mjs` /
  `signin-notify.mjs` the F1 account; `scheduler.mjs` / `kill-switch.mjs`
  the session windows and the remote kill switch
  (`/desktop/live-timing.json`). Contract with the page and the engine:
  `src/live/contract.mjs` (mirror: `src/lib/live-timing/contract.ts`).
- **Engine** (`src/live/engine/`): an Electron `utilityProcess`
  (`serviceName: tif1ai-live`) that owns the socket to
  `livetiming.formula1.com`, writes the session log and replays it to the
  page. It talks to main over a `MessageChannelMain` port; it runs while the
  switch is on (with it off, only briefly to list, delete or replay
  recordings) and is restarted after a crash, at most 3 times in 10 min.
- **Signed out → no connection** (LT-11). An expired token is renewed
  silently 2 h before a session (hidden window on F1's page); if that fails
  the strip shows "Sign in again" and one OS notification goes out per
  session window.
- **Preload**: `window.tif1aiDesktop.liveTiming` (`protocol: 1`, harness
  1.3.0): `status`, `setEnabled`, `signIn`, `signOut`, `pasteToken`,
  `attach`, `detach`, `recordings`, `deleteRecording`, `fetchArchive`,
  `radioClip` (LT-20: team-radio clip bytes, fetched by main with the
  token), `onBatch`, `onStatus`. Older app versions have no `liveTiming`, so the site
  shows nothing there.
- **Menu / tray**: "Live timing…" opens the main window on `/`.
- **Dev / replay**: `TIF1AI_LIVETIMING_URL=http://127.0.0.1:5199/signalrcore`
  points the engine at the mock server (`bun run live:replay` in the site
  repo). With a loopback URL, switching on connects at once without an F1
  account or a schedule window (the engine never sends a token to loopback);
  any host other than `livetiming.formula1.com` or loopback is ignored.
- **Dev / silent renewal**: `TIF1AI_LIVE_RENEW_NOW=1` runs one silent renewal
  of the F1 token 10 s after start (signed in, switch on, kill switch off) and
  logs `[live/f1-auth] silent renewal: ok|failed|skipped (…)`, never the
  token. "failed" can just mean F1 had no newer token yet.
- Tests: `bun test src/live/`.

| Live timing    | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1 token       | Write-only over IPC (`pasteToken`; no method returns it, statuses and replies never carry it). Stored with `safeStorage` in `userData/f1-token.bin` (Linux without a keyring: a 0600 file + "stored unencrypted" warning). A second copy lives in the sign-in partition's cookie store (F1's `login-session` cookie, which is how sign-in and silent renewal read it): Chromium encrypts that store with the same OS keyring, with the same plaintext fallback on Linux without one. Sent only to the engine, which sends it only to `livetiming.formula1.com`. Never a password. |
| Sign-in window | F1's own sign-in page in a modal window with its own partition `persist:f1-account` (never the app's cookies), `contextIsolation` + `sandbox`, no preload, navigation limited to `*.formula1.com`, every permission request (camera, microphone, notifications, location, clipboard, external protocols, devices) denied. Sign out deletes the token file and clears that partition (`clearStorageData()`: its cookies, so the token copy too).                                                                                                                                   |
| Engine process | A `utilityProcess` with no window and no renderer; commands only from main over a private `MessageChannelMain` port. It interprets no topic beyond `SessionInfo` / `SessionStatus`; all conversion to chart data runs in the website's own code.                                                                                                                                                                                                                                                                                                                                  |
| Logs on disk   | `userData/live/<sessionKey>/feed.ndjson(.gz)` + `meta.json`, last 3 sessions, 500 MB cap. Never uploaded, shared, exported or sent to TracingInsights; no file path crosses IPC (`recordings()` returns names, sizes and times only).                                                                                                                                                                                                                                                                                                                                             |
| Page access    | Every `liveTiming:*` handler accepts only the app-origin document in the main window (`isTrustedAppSender`); session keys are checked against `^[A-Za-z0-9_-]{1,160}$`; a page's attachments end on navigation, a crashed renderer or a closed window.                                                                                                                                                                                                                                                                                                                            |
| Team radio     | Team radio (LT-20): `liveTiming.radioClip(sessionKey, clipPath)`. Main reads the session path from the recording's `meta.json`, never from the page; the clip path must match a `TeamRadio/<file>.mp3` / `.m4a` / `.aac` name (`desktop/AGENTS.md`); the token goes only to `https://livetiming.formula1.com/static/…` (no redirects, 5 MB cap, 15 s timeout); the reply is exactly `{ ok, mime, bytes }` with an allow-listed `audio/*` type. Switch off or kill switch: no request.                                                                                             |

## Development

```bash
cd desktop
bun install            # downloads the Electron binary
bun run start          # launches against https://tracinginsights.com

# point at a local dev server instead:
TIF1AI_APP_URL=http://127.0.0.1:5173 bun run start
```

Timeout tuning (Ollama cold model loads can take minutes):

- `TIF1AI_MODEL_LOAD_GRACE_MS` — connect/first-token timeout (default 600 s).
- `TIF1AI_STREAM_IDLE_TIMEOUT_MS` — idle watchdog: no bytes since the last
  chunk (default 300 s).

### Tests

```bash
bun test                # unit tests for adapters, registry, IPC, inference
bun run smoke           # add → discover → stream → abort against a mock server
bun run e2e             # CDP e2e (requires the dev server on 5173 + Electron
                        # with --remote-debugging-port=9222)
```

Headless e2e: `xvfb-run -a bun run start -- --no-sandbox --disable-gpu
--remote-debugging-port=9222`.

The golden-trace fixtures in `src/protocols/__fixtures__/` are shared **data**
consumed by both the desktop `bun test` suite and the website's Vitest suite,
so SSE parsing and device-auth refresh logic are exercised against the same
recordings (shared data, not shared code — the SSE parsers are necessarily
duplicated between the TS website and the `.mjs` main process).

## Packaging

```bash
cd desktop
bun run icons            # regenerate build/icon.{png,icns,ico} from assets/icon.png
bun run pack             # unpacked build in release/ (fast, for testing)
bun run dist:mac         # dmg + zip (requires macOS)
bun run dist:win         # nsis installer
bun run dist:linux       # AppImage + deb
bun run publish:release  # ship a release via the public mirror repo (see below)
```

**Native pet.** `bun run scripts/fetch-native-pet.mjs --write` downloads the
`ti-pet` binaries pinned in `native-pet.json` and verifies their SHA-256
into `resources/ti-pet/` (`--target darwin` = both macOS arches, `--from
<dir>` = local files, `--require` = fail while unpinned). The release
workflow runs it before electron-builder; with the pin unset the installer
ships without it (Electron pet). `resources/ti-pet/` also holds the committed
license texts (`THIRD-PARTY-NOTICES.md`, Petdex MIT, Native SDK Apache-2.0),
which `extraResources` always packs; the script refuses to write a binary
without them. A new renderer: tag `ti-pet-vX.Y.Z` on the fork
(`.github/workflows/ti-pet-release.yml` builds linux-x64, win32-x64,
darwin-arm64, darwin-x64 + `SHA256SUMS`, never marked latest) → copy tag and
hashes into `native-pet.json` → desktop release. The `.deb` depends on
`libgtk-4-1` + `webp-pixbuf-loader`.

**Icons.** `build/icon.png` (1024×1024), `build/icon.icns`, and
`build/icon.ico` are generated from `assets/icon.png` (the TracingInsights
logo — `#00ff00` green field, dark monogram) by
`scripts/generate-icons.mjs` (resvg-wasm → PNG, png2icons → ICNS/ICO — pure
JS, no native toolchain). The script self-checks the render (green
background, dark monogram pixels) and the output formats before writing the
files. Commit the generated `build/` files; electron-builder reads them via
the `mac.icon` / `win.icon` / `linux.icon` keys in `electron-builder.yml`.

## Releases & auto-update

The tif1ai repo is **private**, which blocks the usual GitHub flow twice
over: release assets on a private repo require a GitHub login to download,
and private-repo Actions minutes are limited (macOS runners burn them at
10×). Releases therefore ship through a small **public mirror repo** —
`TracingInsights/desktop` — which holds only this `desktop/`
directory (no web app code). GitHub Actions are free and unlimited on public
repos, the published installers download without a login, and shipped apps
auto-update from there (`publish` in `electron-builder.yml` points at the
public repo).

Ship a desktop update like this:

1. Bump `version` in `desktop/package.json` (electron-updater compares
   semver — it must be **higher** than the current release).
2. Commit + push, then from `desktop/`:

   ```bash
   bun run publish:release            # or: -- --dry-run to preview
   ```

   The script mirrors the desktop sources into a local checkout of the
   public repo (`desktop/.release-checkout/`, gitignored), installs
   `desktop/release-template/desktop-release.yml` as the public repo's
   `.github/workflows/desktop-release.yml`, commits, tags `vX.Y.Z`, and
   pushes. It refuses to re-use a tag that already exists remotely.

3. The tag push triggers the public repo's workflow, which builds in
   parallel and publishes them — with electron-updater metadata
   (`latest*.yml`) — to the GitHub Release for that tag:

   | Job            | Files                                                                                             | Updates in place            |
   | -------------- | ------------------------------------------------------------------------------------------------- | --------------------------- |
   | macOS          | `-mac-arm64.dmg`, `-mac-x64.dmg`, `-mac-universal.dmg` (+ arm64 / x64 `.zip` update payloads)     | needs Developer ID signing  |
   | Windows        | `-win-x64.exe`, `-win-arm64.exe` (installers), `-win-x64-portable.exe`, `-win-arm64-portable.exe` | installers yes, portable no |
   | Linux x64      | `-linux.AppImage`, `-linux.deb`, `-linux.rpm`, `-linux.tar.gz`                                    | AppImage, deb, rpm          |
   | Linux arm64    | the same as `-linux-arm64.*` (cross-built on x64)                                                 | AppImage, deb, rpm          |
   | Flatpak (beta) | `-linux.flatpak` (x64; allowed to fail)                                                           | no                          |

   Every name starts with `TracingInsights`. Linux goes through
   `scripts/linux-release.mjs` (one electron-builder run per package type,
   then one merged `latest-linux*.yml`): electron-builder packs all Linux
   targets of one run in parallel from one folder, and the deb / rpm
   `resources/package-type` marker (which selects electron-updater's
   DebUpdater / RpmUpdater) could race into the other packages.
   deb / rpm updates ask for the admin password (`pkexec`). Copies of the
   x64 installer and the universal dmg are also uploaded under the pre-0.2.4
   names `TracingInsights-win.exe` / `TracingInsights-mac.dmg`.

   The app turns its updater off where it cannot update in place
   (`src/update-support.mjs`: portable exe, tar.gz, Flatpak) and offers
   "Download the Latest Version…" instead.

   The same tag also runs the public repo's **Microsoft Store packages**
   workflow (`release-template/desktop-store.yml`, see "Microsoft Store"
   below). Its files are a workflow artifact, never a release asset.

4. Refresh the site's download page snapshot from the repo root:
   `bun run fetch:desktop-release --write` (sizes + which files exist; the
   page also refreshes from the GitHub API in the browser).

First time only, create the public repo (or let the script tell you):

```bash
gh repo create TracingInsights/desktop --public \
  --description "TracingInsights desktop app — installers and auto-update releases"
```

**Download links** (stable — artifact names carry no version, see
`artifactName` in `electron-builder.yml`):

- Releases page: `https://github.com/TracingInsights/desktop/releases/latest`
- `…/releases/latest/download/<file>` for every file in the table above

The site's `/download` page lists every file
(`src/lib/desktop-downloads/catalog.ts`, sizes from
`src/lib/desktop-downloads/release.json`); `/settings/pets` keeps one link
per OS (`DESKTOP_DOWNLOAD_LINKS` in `src/lib/ai/desktop-bridge.ts`, the
legacy names). Keep both in sync with the artifact names.

The app checks for updates ~10 s after launch, every 6 hours while it runs
(closing the window keeps it in the tray, so it can run for days) and via
_TracingInsights → Check for Updates…_. Updates download in the background
(0.2.0+); when one is ready a notification, the tray menu and the app menu
offer "Restart to update", and otherwise it installs on quit. Dev runs
(`bun run start`) never check — only packaged builds do.

### Microsoft Store

The Store copy is the same app packaged as MSIX (electron-builder's `appx`
target, `appx` in `electron-builder.yml`; owner decision 4 Dec 2026). Partner
Center: Apps and games → **TracingInsights** (individual account, "MSIX or
PWA app"). The identity values in `electron-builder.yml` come from Product
management → Product identity (the publisher is checked: it hashes to the
`_ed0m3cp32p62e` suffix of the package family name shown there).

- **Build**: every `vX.Y.Z` tag runs `desktop-store.yml` on a Windows runner
  (`bun run dist:store` → `TracingInsights-store-x64.appx` +
  `TracingInsights-store-arm64.appx`). Download the artifact from the run's
  summary page. To try the packaging without a release:
  `bun run publish:release -- --sync-only` (pushes the sources, no tag), then
  Actions → "Microsoft Store packages" → Run workflow.
- **Version**: the Store takes no version whose first part is 0 (`0.3.2`
  becomes `0.3.2.0`, which Partner Center rejects; the workflow warns), and
  every submission needs a higher version than the last one.
- **Submit**: Partner Center → TracingInsights → Start update (first time:
  Start submission) → Packages → upload both `.appx` files → Submit. The
  Store signs them. Certification can take up to three business days.
- **In the package** (`process.windowsStore`): no electron-updater (the
  Store updates the app; the menu item opens the Store's updates page), and
  no "Launch at login" (MSIX virtualizes the Run key, so the item would never
  run: `src/pets/lifecycle.mjs`, `src/pets/tray.mjs`).
- **Tiles**: `build/appx/` from `bun run icons` (committed; the release
  workflow's icon check covers them).

### Signing requirements

| Platform | Auto-update requires             | Without signing                                                                  |
| -------- | -------------------------------- | -------------------------------------------------------------------------------- |
| macOS    | Developer ID cert + notarization | Apps install with Gatekeeper warnings and **cannot** self-update on modern macOS |
| Windows  | Authenticode cert (optional)     | SmartScreen "unknown publisher" warning; auto-update still works                 |
| Linux    | none                             | AppImage, `.deb` and `.rpm` update in place; `.tar.gz` and Flatpak do not        |

Set `CSC_LINK` / `CSC_KEY_PASSWORD` (+ `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` for notarization) as
repository secrets **on the public `TracingInsights/desktop` repo** (that is where
the build workflow runs); absent secrets mean electron-builder skips
signing. The workflow always publishes, signed or not — unsigned builds
still get installers, but macOS users must download them manually. Windows
signing can be free for open-source projects via
[SignPath.io](https://signpath.io); macOS has no free path (Apple Developer
Program, $99/yr).

Publishing is protected from mid-flight cancellation
(`concurrency: cancel-in-progress: false`) and the workflow regenerates the
icons from `assets/icon.png` and fails if the committed `build/` icons have
drifted (same contract as the stats manifest checks).

## Repo integration points

- Release pipeline: `scripts/publish-release.mjs` mirrors `desktop/` to the
  public `TracingInsights/desktop` repo and tags `vX.Y.Z`; the
  workflow template `release-template/desktop-release.yml` becomes that
  repo's build-and-publish workflow, and `release-template/desktop-store.yml`
  its Microsoft Store package workflow. Download URLs for the site live in
  `src/lib/desktop-downloads/catalog.ts` (`/download`) and
  `src/lib/ai/desktop-bridge.ts` (`DESKTOP_DOWNLOAD_LINKS`, one per OS).
- Harness client: `src/lib/ai/desktop-harness.ts` (typed IPC helpers +
  `isDesktopShell`); `src/lib/ai/desktop-bridge.ts` keeps only the download
  links + shell detection.
- Desktop branches in the run layer: `src/lib/ai/run/browser-adapter.ts`
  (plan / repair / answer).
- Settings UI: `src/lib/components/provider-settings/CustomProvidersPanel.svelte`;
  the dropdown merge is in `ChatProviderBar.svelte`.
- App icons: `assets/icon.png` (the site's TracingInsights logo) → generated
  `build/icon.*`, the Linux icon set `build/icons/` and the packaged window
  icon `src/app-icon.png` (`bun run icons`; the release workflow fails on
  drift).

## Known limitations

- **macOS auto-update requires a signed + notarized app.** Until Developer ID
  signing is configured, macOS users get new releases from the GitHub
  Releases page, not in-app updates.
- Custom-provider keys are stored in `safeStorage`; on Linux without a
  keyring they fall back to a mode-`0600` plaintext file (surfaced in the UI).
- Custom providers are gated to the desktop shell; a regular browser never
  sees them. Remote custom endpoints must be `https`; plain-`http` LAN hosts
  (e.g. Ollama on `http://192.168.x.x:11434`) are excluded by design — run
  them locally or front them with `https`.
- Closing the app window on Windows/Linux quits the harness (macOS keeps it
  alive in the dock).

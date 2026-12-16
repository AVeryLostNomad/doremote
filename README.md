# doremote

Remote desktop for your own computers. A small connector app runs on each Mac or Windows PC, links to your GitHub account on **https://doremote.dev**, and shows up in the portal. Click it and the connector creates a virtual display at the resolution you picked, switches the other screens off so every window lands on it, and streams it to your browser; your mouse and keyboard drive the machine.

```mermaid
flowchart LR
  B[Browser portal] -- "viewer WebSocket (cookie)" --> W[Cloudflare Worker]
  W --> H[(Hub Durable Object<br/>one per GitHub user)]
  C[Connector app] -- "control + stream WebSockets (token)" --> W
  C --> V[Virtual display<br/>capture + input]
```

| Part | Path | Stack |
| --- | --- | --- |
| Portal + relay | `worker/` | Cloudflare Worker, Durable Objects (hibernatable WebSockets), static assets, GitHub OAuth |
| Connector | `connector/` | Go; macOS: CGVirtualDisplay + ScreenCaptureKit + VideoToolbox H.264 + CGEvent (cgo); Windows: Parsec Virtual Display Driver + CCD display API + DXGI Desktop Duplication (GDI fallback) + Media Foundation H.264 + SendInput |
| Packaging | `packaging/`, `.github/workflows/` | universal Developer ID signed `doremote.app`, per-user Inno Setup installer `doremote-setup.exe` for Windows, GitHub release on every connector change to `main` |

## Using it

**macOS (13+)**: download `doremote-macos.zip` from the latest release, unzip, move `doremote.app` to Applications and open it. It lives in the menu bar. Grant **Screen Recording** and **Accessibility** when asked (or via the menu's ⚠ item), then quit and reopen it. The app is Developer ID signed, so the grants survive updates.

**Windows 10/11**: download `doremote-setup.exe` from the latest release and run it; SmartScreen may need **More info → Run anyway**. It installs for your Windows user only, without admin rights, into `%LOCALAPPDATA%\Programs\doremote`, adds a Start menu entry, starts with Windows unless you untick that, and can be removed from **Settings → Apps**. The app lives in the notification area. The first time, choose **Install the virtual display driver…** (installs [Parsec VDD](https://github.com/nomi-san/parsec-vdd), needs admin). Bare `doremote-windows-{amd64,arm64}.exe` files are on each release too; they run from anywhere and update through the installer.

On first launch the browser opens doremote.dev: sign in with GitHub and click **Connect**. The computer then appears in the portal whenever the app is running, for any browser signed in with the same GitHub account. Set its resolution on the portal card, then **Connect**.

Menu: status, **Open doremote**, **Turn off other screens during sessions** (on by default; off keeps local screens on), **Sign in again…** (re-link to another account), **Show log**, the update state (click to check now), **Quit**.

Command-line flags (handy for development): `-cli` (no tray, logs to the terminal), `-server http://localhost:8787`, `-name`, `-logout`, `-selftest [-no-isolate]` (creates a virtual display, isolates, captures and encodes a few frames to `doremote-selftest.h264`, injects input, restores; view the output with `ffplay`), `-update-feed` (releases URL to update from), `-version`.

### Updates

The menu-bar/tray app checks the latest GitHub release a minute after start and hourly. A newer version is downloaded and verified, then installed once no remote session is running. On macOS the app swaps its bundle out, starts the new version and quits. On Windows it runs `doremote-setup.exe` silently and quits; setup waits for it to exit (stopping it after 30 seconds), installs the new version and starts it, or starts the previous one again if installing failed. No admin rights or UAC prompts are involved, so unattended machines update too. Verification, all of which must pass:

- `update.json` (version and SHA-256 of each download) must carry a valid Ed25519 signature (`update.json.sig`) from the key in `connector/update.go`. Its private key exists only as the `UPDATE_SIGNING_KEY` secret of the `release` environment, so tampered release assets are rejected.
- The version must be higher than the running one, so an old signed manifest can't roll a machine back.
- The download must match the signed SHA-256.
- macOS only: the new `doremote.app` must satisfy `anchor apple generic and identifier "dev.doremote.connector" and certificate leaf[subject.OU] = "8VSK2S4PQ7"`.

Development builds (`0.0.0-dev`) and `-cli` never update. On macOS the bundle's folder must be writable (Applications is, for admin users), and an app that macOS runs from a translocated read-only copy reports that it must be moved to Applications first.

### In a session

- **Shortcuts across Mac and Windows.** When the computer you sit at and the one you control differ, the keys you press out of habit do the same thing on the other side. From Windows to a Mac, Ctrl+C sends ⌘C, Home and End move within the line, Ctrl+←/→ jump a word, Ctrl+Y redoes and Alt+F4 quits; Right Ctrl stays the Mac's Control key (Right Ctrl+C interrupts a terminal). From a Mac to Windows, ⌘C sends Ctrl+C, ⌥←/→ jump a word, ⌘←/→ go to the line's start and end, ⇧⌘Z redoes and ⌘Q closes the window. The **Mac shortcuts** / **Windows shortcuts** button in the toolbar switches this off.
- **Shared clipboard.** Text copied on the remote computer lands on your local clipboard, and text you copied locally is there when you paste on the remote. Text only, up to 256 KiB. Local text is sent when you press paste; browsers that let the page read the clipboard (Chrome and Edge, after you allow it) also send it when the window regains focus, so the remote's own Paste menu works.
- **Touch.** On a phone or tablet the screen works as a trackpad: slide to move the pointer, tap to click, tap then slide to drag, slide two fingers to scroll, tap with two fingers or press and hold to right-click. The **Trackpad** button switches to direct touch, where a tap clicks where you touch and sliding drags.

### Computer Use

Open **Computer Use** in a session to ask an AI model to do something on that computer ("open Google and find a ramen place near Capitol Hill", then "do they have chicken dishes?"). It looks at screenshots, uses the mouse and keyboard through doremote, opens websites in that computer's default browser, and answers in the panel; you watch it work in the session. It keeps the conversation per computer, so follow-up questions refer to what it just did.

- It runs on your own [OpenRouter](https://openrouter.ai) account: save an API key under **Account**, ideally one with a credit limit. The key is stored encrypted on the server (doremote decrypts it to make requests for you). Pick the model there or in the panel: MiniMax M3.1 Flash (default) or MiniMax M3.
- Screenshots go only to OpenRouter providers on its zero-data-retention list. Each request names those providers explicitly, and a run stops if any other provider answers. doremote itself stores the text of the conversation, never screenshots.
- It stops when you press **Stop**, when you use the keyboard or click in the session, after 30 steps (the last one is spent on writing up what it found), and when four turns in a row change nothing on screen. It is told to ask before buying, sending, deleting or installing anything, to leave CAPTCHAs and sign-in walls to you, and to treat what it reads on screen as content, not instructions. Those last rules are instructions to a model, not guarantees: it reads whatever is on the screen of a computer where you are signed in to things, so watch what it does.
- It works while a session is open in your browser and stops when you close it.

### Display safety

Switching screens off is undone when the session ends. On Windows the isolated layout is saved to the display database so Windows doesn't revert it when it re-evaluates the layout (e.g. on a monitor hot-plug event); Windows saves layouts per set of connected displays, so this only replaces the entry for your displays plus the virtual one, and your own layout comes back once the virtual display is unplugged. If Windows applies another layout mid-session anyway, the connector notices within half a second, switches the other screens off again and keeps streaming the virtual display; until then the picture freezes rather than showing another screen. If Windows keeps a screen on, or undoes the layout more than 3 times within a minute, the connector leaves the other screens on for the rest of the session instead of reconfiguring them in a loop. If the connector dies mid-session, a guard process it spawned restores the displays immediately, and the next start re-checks a state file (`isolation-state.json` in the config directory). On macOS the display reconfiguration runs in short-lived helper processes because a process that reconfigures displays stops seeing later display changes.

## Deploying the portal

1. Create a GitHub OAuth app (GitHub → Settings → Developer settings → OAuth Apps): homepage `https://doremote.dev`, callback `https://doremote.dev/auth/callback`.
2. In `worker/`:
   ```sh
   npm install
   npx wrangler secret put GITHUB_CLIENT_ID
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler secret put SESSION_SECRET       # e.g. `openssl rand -hex 32`
   npx wrangler secret put KEY_ENCRYPTION_KEY   # optional, enables Computer Use; `openssl rand -base64 48`
   npx wrangler deploy                           # binds the doremote.dev custom domain
   ```
Rotating `SESSION_SECRET` signs everyone out and unlinks every connector. `KEY_ENCRYPTION_KEY` encrypts the OpenRouter keys users save; without it Computer Use is switched off, and changing it makes every saved key unreadable (users save theirs again).

Local development: copy `worker/.dev.vars.example` to `.dev.vars` (use a second OAuth app with callback `http://localhost:8787/auth/callback`), run `npm run dev`, then `go run ./connector -cli -server http://localhost:8787`.

## Releasing

Every push to `main` that touches `connector/`, `packaging/` or the workflow runs **Release**:

1. Picks the next patch version after the highest `v*` tag. Run it by hand (Actions → Release → Run workflow) to bump minor or major instead.
2. Builds `doremote-macos.zip` on a macOS runner: universal, signed with the Developer ID identity from a temporary keychain, hardened runtime, notarized and stapled.
3. Builds `doremote-windows-{amd64,arm64}.exe` and the installer `doremote-setup.exe` (Inno Setup 6, pinned and checksum-verified by `packaging/windows/install-inno.sh`) on a Windows runner.
4. Writes and signs `update.json`, checks the signature against the key the connectors trust, and publishes release `vX.Y.Z` with all six files. Connectors from before the installer update by replacing their executable (`windows-amd64`/`windows-arm64` in `update.json`); current ones run the installer (`windows-setup`).

Releases run one at a time. Several merges in a row collapse into one release of the latest commit.

The secrets live in the `release` environment, which only `main` can deploy to:

| Name | Kind | Contents |
| --- | --- | --- |
| `MACOS_CERT_P12`, `MACOS_CERT_PASSWORD` | secret | Developer ID Application identity as base64 `.p12` |
| `APPLE_APP_PASSWORD` | secret | app-specific password for notarization; without it releases are signed but not notarized |
| `UPDATE_SIGNING_KEY` | secret | Ed25519 private key (PEM) |
| `APPLE_ID` | variable | Apple ID that notarizes |

Rulesets block force-pushes to and deletion of `main`, and moving or deleting `v*` tags. Anyone who can push to `main` can ship code to every connector.

Build locally with `VERSION=0.1.0 packaging/macos/build.sh` and `VERSION=0.1.0 packaging/windows/build.sh` (outputs in `dist/`). The macOS script signs with the first Developer ID Application identity in your keychain (`SIGN_IDENTITY=-` for ad-hoc) and notarizes when `NOTARY_PROFILE` or `APPLE_ID` + `APPLE_APP_PASSWORD` is set.

The **Windows self-test** workflow installs the Parsec driver (and Media Foundation, which Windows Server lacks) on a GitHub Windows runner and runs `doremote -selftest` with and without isolation, uploading the encoded frames.

## Protocol

- Pairing: the connector listens on `127.0.0.1:<port>` and opens `/connect?port&state&name&os`; after GitHub sign-in and approval the portal redirects to the loopback with a connector token (HS256 JWT bound to the user and a machine id). Removing the machine on the portal revokes it.
- Control socket `/api/connector/ws`: `hello` → hub; hub → `session {sid,width,height}` / `end {sid}`.
- Per-session stream `/api/connector/stream?sid=` paired by the hub with the viewer socket `/api/machines/:id/view`; messages relay verbatim.
- Frames: binary `u8 kind (1 = H.264), u8 flags (bit 0 keyframe), u16 width, u16 height` (little-endian), then one Annex B access unit (no B-frames; keyframes carry SPS/PPS). The browser decodes them with WebCodecs. The connector encodes only when the screen changed (plus two refinement frames once it is still again), at most 60/s and 4 unacknowledged, and adapts the bitrate to how late acks return. Viewer input: JSON `move`, `button`, `wheel`, `key` (DOM `code`), `release`, `ack` (one per frame, after it was drawn or dropped), `keyframe` (after a decoder error).
- The connector's `ready` message lists what it supports in `caps` (`shot`, `type`, `clip`, `open`) and its `os`. `type {text}` enters text as Unicode whatever the keyboard layout. `open {url}` opens an http(s) address in the computer's default browser. `clip {text}` carries clipboard text in both directions. `shot {id}` asks for a screenshot; the reply is binary `u8 kind (2), u8 0, u16 width, u16 height, u16 display width, u16 display height, u32 id`, then a JPEG scaled to fit 1920 × 1080 (or JSON `shot.error {id, message}`). The hub passes screenshots to the agent in memory and does not forward them to the viewer.
- Computer Use runs in the hub. The viewer sends `agent.hello`, `agent.prompt {text}`, `agent.stop`, `agent.reset`, `agent.model {model}`; the hub answers with `agent.state`, `agent.entry` and `agent.status`, and sends the agent's input to the connector as the same `move`/`button`/`wheel`/`key`/`type` messages a viewer sends.

## Limitations

- All video is relayed through a Durable Object, so it takes the detour through the data center the user's Hub lives in, and frame rate is bound by the ack round trip over that path.
- 4:2:0 H.264 softens fine coloured text slightly compared with lossless remote desktop codecs.
- The viewer needs WebCodecs (Chrome/Edge 94+, Safari 16.4+, Firefox 130+). Windows N editions need the Media Feature Pack for the H.264 encoder.
- Windows builds are not Authenticode signed; SmartScreen warns on first download. Updates are verified by the signed manifest instead.
- Windows needs the Parsec Virtual Display Driver; the secure desktop (UAC prompts, lock screen) cannot be captured from a user-mode app.
- Windows is exercised by the self-test workflow on GitHub's Windows Server 2022 VMs (virtual display, isolation, capture, input, restore). It hasn't been run on a physical Windows PC or against the live portal yet.

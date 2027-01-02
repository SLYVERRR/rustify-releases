# Rustify custom releases

Standalone builds for Android, Linux, and Windows, plus the 2-way Wi-Fi downloads sync helper and Discord Phoenix Spotify Controls plugin.

Each app signs into your own Spotify account. No tokens, keys, or accounts are bundled.

## Downloads

Get the latest files from the [latest release](https://github.com/SLYVERRR/rustify-releases/releases/latest):

| Platform | File | Notes |
| --- | --- | --- |
| Android (arm64) | `Rustify-android-v*.apk` | R8 minified (~24 MB), in-app auto-updater, 2-way Wi-Fi sync |
| Linux (x86_64) | `Rustify-linux-x86_64.tar.gz` | Native binary with 1080x1920 Canvas, inline queue button, 8x downloads |
| Windows (x86_64) | `Rustify-windows-x86_64.zip` | Built-in Wi-Fi sync (`Initialize sync` button), auto firewall setup, dual auto-updaters |
| Discord Phoenix | `discord-phoenix-spotify-controls.zip` | Spotify Controls bar and anti-jitter synced lyrics bridge |
| Checksums | `SHA256SUMS.txt` | SHA-256 hashes for verifying downloaded files |

## Install

### Android

1. Download `Rustify-android-v*.apk` from the latest release.
2. Open the APK on your phone and tap Install (allow "Install unknown apps" if prompted).
3. Launch Rustify and sign in with your own Spotify account.
4. Future updates install directly from the in-app update prompt.

### Linux (one command)

Installs the binary to `~/.local/bin/Rustify`, adds the app menu icon and launcher, and enables the background Wi-Fi downloads sync service (`rustify-lan-sync.service`):

```bash
curl -fsSL https://github.com/SLYVERRR/rustify-releases/releases/latest/download/install-linux.sh | bash
```

Allow ports `8765/tcp` and `8766/udp` in your local firewall if you use Wi-Fi sync between PC and phone.

### Windows (official install & update)

**Option 1 (Recommended — no terminal or Python required):**

1. Download and extract `Rustify-windows-x86_64.zip` from the latest release.
2. Launch `Rustify.exe` (or click **Install setup version** inside Settings to install a Start Menu shortcut).
3. Open **Settings → Wi-Fi Sync** and click **Initialize sync**. Rustify starts its built-in 2-way Wi-Fi sync server and prompts once via Windows UAC to open LocalSubnet firewall ports `8765/tcp` and `8766/udp` (both Private and Public Wi-Fi).
4. Future updates install directly from inside Settings using the dual auto-updaters (**Main developer** + **Custom updates**).

**Option 2 (One-command PowerShell install & update):**

Installs or updates `Rustify.exe` in-place (`%LOCALAPPDATA%\Rustify\app\`) without touching login, settings, or downloads, sets up background Wi-Fi sync (`rustify-lan-sync.py`, requires Python 3), and automatically prompts UAC once to open LocalSubnet firewall ports `8765/tcp` and `8766/udp`:

```powershell
irm https://raw.githubusercontent.com/SLYVERRR/rustify-releases/main/install-windows.ps1 | iex
```

If you declined the UAC prompt during setup, open **Settings → Wi-Fi Sync** and click **Initialize sync** inside Rustify, or re-run the PowerShell command with `-SyncOnly`.

### 2-way Wi-Fi downloads sync (Linux, Windows, and Android)

1. Run `install-linux.sh` on Linux or `install-windows.ps1` on Windows so `rustify-lan-sync.py` is running in the background. It reads `%LOCALAPPDATA%\rustify` on Windows and `~/.local/share/rustify` on Linux.
2. Connect your phone and PC to the same Wi-Fi network.
3. Open Library, then Downloads on Android. It discovers your PC over UDP port `8766` and transfers offline tracks both ways over HTTP port `8765`.
4. Toggle Auto-sync on or off inside Downloads.

### Discord Phoenix plugin (Linux and Windows)

Linux:

1. Extract `discord-phoenix-spotify-controls.zip`.
2. Run `bash install-discord-plugin.sh`.
3. Restart Discord Phoenix (or reload plugins). Requires `python3-gobject` (`gi.repository.Gio`) for MPRIS access.

Windows (uses built-in WinRT SMTC, requires Python 3, zero pip packages):

```powershell
irm https://raw.githubusercontent.com/SLYVERRR/rustify-releases/main/discord-phoenix/install-discord-plugin.ps1 | iex
```

Restart Discord Phoenix (or reload plugins) to activate the Spotify Controls bar and synced lyrics.

## Android features

### Interface, lyrics, and widgets

- Liquid Glass Compose UI with cover-driven dynamic colors and blurred song artwork backdrop.
- Adaptive 120Hz/60Hz frame pacing with R8 minification.
- Native Spotify Canvas video backdrop behind Now Playing.
- Overlaid synced lyrics with `.ttml` parsing, local folder fallback, and manual file import.
- Shareable Lyric Cards styled from the track palette.
- 2x2 and 4x1 home screen widgets with play, skip, and like sync.
- MediaSession / Live Alerts controls (Like and Shuffle quick actions, 512px artwork, playback speed sync).
- Dark adaptive launcher icon plus Android 13+ monochrome themed icon.
- Driving / Pocket Mode overlay with oversized transport controls.

### Gestures and hardware controls

- 1-tap mini-player expand and 1-swipe Now Playing dismiss.
- 1-step bottom-sheet dismiss (Connect, Sleep Timer, EQ/Mix, and Queue close independently without closing Now Playing).
- 1-press toggle on Now Playing buttons (press once to open a panel, press again to close it).
- Bidirectional swipe gestures on queue and track rows (swipe right to add or re-queue, swipe left to remove), working for both local playback and Spotify Connect.
- Double-press Volume Up or Down to skip or go back, including when the screen is off (via the optional Accessibility Service).
- Hold Volume Up or Down for continuous volume ramp.
- Press Volume Up and Volume Down together to play or pause.

### Audio, EQ, and mixing

- 12-band graphic EQ with preamp.
- EQ preset file import and export: EasyEffects/PulseEffects `.json`, AutoEq / Equalizer APO parametric `.txt`, Wavelet `GraphicEQ` `.txt`, Poweramp `.json`, 2-column `.csv`/`.txt`, and Rustify `.json`.
- Per-device Auto-EQ profiles that apply automatically when headphones connect.
- Crossfade, Mono downmix, L/R stereo balance, Playback Speed, Pitch, Transpose, and A-B loop repeat.
- Toggleable Silence Skip.
- Mix All Songs mode with 11 beat-matched transition presets (combined inside the EQ/Mix tab).
- Sleep Timer matched to the current song colors.

### Library, downloads, queue, and Connect

- 8x parallel pipelined offline downloads using dedicated HTTP/1.1 CDN sockets, cache-first lookup, cached PlayPlay memory, byte-range resume on stalls, and cancel-aware HTTP 429 retry.
- Offline Mode and automatic download of Liked Songs.
- 2-way Wi-Fi LAN downloads sync with Linux and Windows PCs.
- Local music folder scanning and playback.
- Saved Queues (save and reload named queues), queue sorting, and True Shuffle.
- Artist Blocklist and Listening Stats.
- Last played track, playback position, and queue restored on relaunch (without overriding active Spotify Connect playback).
- Spotify Connect remote control: pause, resume, skip, adjust hardware volume, and forward queue changes on another device without hijacking playback to the phone.
- Custom Connect device name in Settings.
- Built-in ad and promo blocker.
- In-app update checker and installer pointing to this repository.

## PC changes compared to upstream Davidonchik/rustify

Applies to both Linux and Windows builds:

- **Full HD Canvas**: Decodes Spotify Canvas video at 1080x1920 with bilinear scaling (upstream decoded at 540x960 nearest-neighbor) and centers the fullscreen player deck at the bottom.
- **Auto-hide sidebar**: Hides the left library sidebar in the expanded Now Playing view; hover the left edge to reveal it.
- **Inline Add to Queue button**: Adds a Queue button next to Like on track rows across Liquid Glass, Spotify, and Apple Music skins. Click to add to queue, or Shift+click to play next, without playing or selecting the row.
- **8x parallel downloads and exports**: Uses dedicated HTTP/1.1 CDN sockets, HTTP/2 adaptive windows (2 MB stream / 8 MB connection) for API calls, cached PlayPlay memory template (auto-cleared after 3 s idle), duplicate deduplication, cache-first lookup, off-thread decryption, byte-range stall resume, and cancel-aware HTTP 429 retry.
- **TTML lyrics**: Adds a `.ttml` synced lyrics parser, local folder fallback, and manual file import.
- **Frame pacing and layout**: Enables `Mailbox` VSync with triple buffering, prevents the `Pace` auto-tuner from halving FPS on 24fps Canvas ticks, and fixes dynamic Tempo slider spacing.
- **Playback persistence and controls**: Saves last played track, position, and queue across restarts (Connect-aware), adds Artist Blocklist, Mono and L/R balance DSP, toggleable Silence Skip, and built-in ad/promo blocking.
- **MPRIS and Discord**: Extrapolates remote Connect playback positions in MPRIS, exposes Spotify track and album URLs, and sends richer Discord Rich Presence data (including album links and cover text).
- **Search and 2-way LAN sync**: Shows Artists first in search results and live-reloads `downloads.json` when Android syncs tracks over Wi-Fi (Linux and Windows).
- **Built-in Wi-Fi LAN sync & Initialize sync**: Pure-Rust 2-way LAN sync server (ports `8765/tcp` and `8766/udp`) with an in-app **Settings → Wi-Fi Sync → Initialize sync** button that starts sync and configures Windows Firewall automatically via one UAC prompt (no Python or PowerShell needed).
- **Dual Windows auto-updaters**: Windows checks both upstream `Davidonchik/rustify` (`0.2.4`) and custom `SLYVERRR/rustify-releases` builds independently in Settings (Linux keeps the upstream updater).

## Verify downloads

Check downloaded files against `SHA256SUMS.txt` from the release page:

```bash
sha256sum -c SHA256SUMS.txt --ignore-missing
```

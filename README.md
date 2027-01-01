# Rustify Custom Releases (`v1.1.2`)

Standalone builds for **Android**, **Linux**, and **Windows**, plus the **2-way Wi-Fi downloads sync** helper and **Discord Phoenix Spotify Controls** plugin.

Each app signs into **your own Spotify account** — no personal tokens, keys, or accounts are included.

## Downloads

Grab everything from the **[Latest Release](https://github.com/SLYVERRR/rustify-releases/releases/latest)**:

| Platform | File | Notes |
| --- | --- | --- |
| Android (arm64) | `Rustify-Android-v1.1.2-gestures.apk` | R8 minified (~25 MB), 120Hz smooth UI, Canvas, TTML lyrics, 2-way Wi-Fi sync |
| Linux (x86_64) | `Rustify-linux-x86_64.tar.gz` | Native Vulkan binary with HD Canvas, auto-hide hover sidebar, TTML lyrics |
| Windows (x86_64) | `Rustify-windows-x86_64.zip` | Portable `Rustify.exe` with the same desktop features |
| Discord Phoenix | `discord-phoenix-spotify-controls.zip` | Spotify Controls bar + anti-jitter synced lyrics bridge |

---

## Android Install

1. Download **`Rustify-Android-v1.1.2-gestures.apk`** from the latest release.
2. Open the APK on your phone and tap **Install** (allow "Install unknown apps" if prompted).
3. Launch **Rustify** and sign in with your own Spotify account.

## Linux Install (1 Command)

Installs the `Rustify` binary to `~/.local/bin/Rustify`, adds the app menu icon/launcher, and enables the background 2-way Wi-Fi downloads sync service (`rustify-lan-sync.service`):

```bash
curl -fsSL https://github.com/SLYVERRR/rustify-releases/releases/latest/download/install-linux.sh | bash
```

> Make sure ports `8765/tcp` and `8766/udp` are allowed on your local firewall if you use Wi-Fi downloads sync between PC and phone.

## Windows Install

1. Download and extract **`Rustify-windows-x86_64.zip`**.
2. Run **`Rustify.exe`** and sign in with your Spotify account.

## 2-Way Wi-Fi Downloads Sync (Linux ↔ Android)

- Once `install-linux.sh` has run on Linux, open **Library → Downloads** on Android while on the same Wi-Fi network.
- Android auto-discovers your PC over UDP port `8766` and syncs downloaded songs both ways (zero mobile data, resumable).
- Toggle **Auto-sync: On/Off** anytime inside **Downloads**.

## Discord Phoenix Spotify Controls + Synced Lyrics (Linux)

1. Download and extract **`discord-phoenix-spotify-controls.zip`**.
2. Run:

```bash
bash install-discord-plugin.sh
```

3. Restart Discord Phoenix (or reload plugins). Requires `python3-gobject` / PyGObject (`gi.repository.Gio`) for MPRIS access.

## Key Features in `v1.1.2`

- **Android:** 120Hz smooth Compose UI (`ModifierNodeElement`, isolated playback position leaves, Queue JNI only on Queue tab), R8 minification, PC-style blurred song artwork backdrop, native Canvas video backdrop, `.ttml` lyrics support, tappable artist name (+ multi-artist picker & "Go to artist"), saved last song/position/queue, 2-way Spotify Connect sync, and automatic 2-way Wi-Fi downloads sync.
- **Desktop (Linux & Windows):** `Mailbox` VSync + triple buffering, tuned `Pace` auto-tuner (no false FPS halving on 24fps Canvas ticks), native HD Canvas with bottom-center deck, auto-hide left sidebar on expanded player (hover left edge to reveal), `.ttml` lyrics, dynamic Tempo slider spacing, saved last song/position/queue, and live `downloads.json` reload.
- **Verify integrity:** Check `SHA256SUMS.txt` on the release page.

### What's New in `v1.1.2` (Android)
- Fixed mini-player taking 2 taps to maximize (real `touchSlop` net displacement + unified tap/swipe handler).
- Fixed Now Playing swipe-down taking 2 tries to minimize (outer untranslated gesture handler with clean velocity tracking).
- New dark obsidian adaptive launcher icon with subtle violet glow + Android 13+ monochrome themed icon support.

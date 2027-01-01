#!/usr/bin/env bash
set -euo pipefail

REPO_DL="https://github.com/SLYVERRR/rustify-releases/releases/latest/download"
BIN_DIR="$HOME/.local/bin"
ICON_DIR="$HOME/.local/share/icons/hicolor/256x256/apps"
APP_DIR="$HOME/.local/share/applications"
UNIT_DIR="$HOME/.config/systemd/user"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$BIN_DIR" "$ICON_DIR" "$APP_DIR" "$UNIT_DIR"

echo "[1/4] Fetching Rustify Linux build..."
if [ -f "./Rustify-linux-x86_64.tar.gz" ]; then
  TAR="./Rustify-linux-x86_64.tar.gz"
else
  TAR="$TMP/Rustify-linux-x86_64.tar.gz"
  curl -fL "$REPO_DL/Rustify-linux-x86_64.tar.gz" -o "$TAR"
fi
tar -xzf "$TAR" -C "$TMP"
BIN="$(find "$TMP" -maxdepth 2 -type f -name Rustify | head -n1)"
install -m 755 "$BIN" "$BIN_DIR/Rustify"

echo "[2/4] Installing desktop icon and launcher..."
if [ -f "./rustify.png" ]; then
  cp -f "./rustify.png" "$ICON_DIR/rustify.png"
else
  curl -fL "$REPO_DL/rustify.png" -o "$ICON_DIR/rustify.png"
fi
cat > "$APP_DIR/io.github.davidonchik.Rustify.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=Rustify
GenericName=Music Player
Comment=Native Rust Spotify client with Canvas & TTML lyrics
Icon=$ICON_DIR/rustify.png
Exec=$BIN_DIR/Rustify
Terminal=false
Categories=AudioVideo;Audio;Player;
Keywords=music;spotify;player;streaming;
StartupNotify=true
StartupWMClass=io.github.davidonchik.Rustify
DESK
update-desktop-database "$APP_DIR" >/dev/null 2>&1 || true

echo "[3/4] Installing 2-way Wi-Fi downloads sync service..."
if [ -f "./rustify-lan-sync.py" ]; then
  install -m 755 "./rustify-lan-sync.py" "$BIN_DIR/rustify-lan-sync.py"
else
  curl -fL "$REPO_DL/rustify-lan-sync.py" -o "$BIN_DIR/rustify-lan-sync.py"
  chmod +x "$BIN_DIR/rustify-lan-sync.py"
fi
cat > "$UNIT_DIR/rustify-lan-sync.service" <<UNIT
[Unit]
Description=Rustify 2-way LAN downloads sync server (PC <-> Android)
After=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/python3 $BIN_DIR/rustify-lan-sync.py
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
UNIT

echo "[4/4] Enabling background LAN sync service..."
if command -v systemctl >/dev/null 2>&1; then
  systemctl --user daemon-reload || true
  systemctl --user enable --now rustify-lan-sync.service || true
fi

echo "Done! Launch Rustify from your app menu or run: $BIN_DIR/Rustify"

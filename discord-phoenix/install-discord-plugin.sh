#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="$HOME/.local/bin"
PLUGIN_DIR="$HOME/.local/share/discord-phoenix/sunbird/plugins"
UNIT_DIR="$HOME/.config/systemd/user"

mkdir -p "$BIN_DIR" "$PLUGIN_DIR" "$UNIT_DIR"

echo "[1/3] Installing MPRIS lyrics bridge..."
install -m 755 "$SCRIPT_DIR/rustify-mpris-bridge.py" "$BIN_DIR/rustify-mpris-bridge.py"

cat > "$UNIT_DIR/rustify-mpris-bridge.service" <<UNIT
[Unit]
Description=Rustify MPRIS & synced lyrics bridge for Discord Phoenix
After=default.target

[Service]
Type=simple
ExecStart=/usr/bin/python3 $BIN_DIR/rustify-mpris-bridge.py
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
UNIT

echo "[2/3] Installing Discord Phoenix Spotify Controls plugin..."
install -m 644 "$SCRIPT_DIR/spotify-controls.js" "$PLUGIN_DIR/spotify-controls.js"

echo "[3/3] Starting MPRIS bridge service..."
if command -v systemctl >/dev/null 2>&1; then
  systemctl --user daemon-reload || true
  systemctl --user enable --now rustify-mpris-bridge.service || true
fi

echo "Done! Restart Discord Phoenix (or reload plugins) to activate the Spotify Controls card."

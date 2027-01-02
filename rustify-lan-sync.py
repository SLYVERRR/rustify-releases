#!/usr/bin/env python3
"""2-way LAN sync server for Rustify PC <-> Android offline downloads."""

import json
import os
import posixpath
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

HOST = "0.0.0.0"
PORT = int(os.environ.get("RUSTIFY_SHARE_PORT", "8765"))
DISCOVERY_PORT = int(os.environ.get("RUSTIFY_DISCOVERY_PORT", "8766"))
DISCOVERY_MAGIC = b"RUSTIFY_SYNC_DISCOVER"
MAX_UPLOAD_BYTES = 128 * 1024 * 1024
CHUNK_SIZE = 256 * 1024


def resolve_base_dir() -> Path:
    if sys.platform == "win32":
        local = os.environ.get("LOCALAPPDATA")
        root = Path(local) if local else Path.home() / "AppData" / "Local"
        return root / "rustify"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "rustify"
    xdg = os.environ.get("XDG_DATA_HOME")
    if xdg and Path(xdg).is_absolute():
        return Path(xdg) / "rustify"
    return Path.home() / ".local" / "share" / "rustify"


def replace_atomic(src: Path, dst: Path) -> None:
    last_err: PermissionError | None = None
    for _ in range(6):
        try:
            os.replace(src, dst)
            return
        except PermissionError as exc:
            last_err = exc
            time.sleep(0.05)
    if last_err is not None:
        raise last_err


BASE_DIR = resolve_base_dir()
MANIFEST_PATH = BASE_DIR / "downloads.json"
PINNED_DIR = (BASE_DIR / "cache" / "audio" / "pinned").resolve(strict=False)
LOG_PATH = BASE_DIR / "lan-sync.log"
MANIFEST_LOCK = threading.Lock()
LOG_LOCK = threading.Lock()


def log_line(msg: str) -> None:
    line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}"
    print(line, flush=True)
    with LOG_LOCK:
        try:
            LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
            if LOG_PATH.is_file() and LOG_PATH.stat().st_size > 256 * 1024:
                LOG_PATH.write_text("", "utf-8")
            with LOG_PATH.open("a", encoding="utf-8") as f:
                f.write(line + "\n")
        except OSError:
            pass


def detect_lan_ips() -> list[str]:
    ips: list[str] = []
    seen: set[str] = set()
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            primary = s.getsockname()[0]
            if primary and not primary.startswith("127.") and primary not in seen:
                seen.add(primary)
                ips.append(primary)
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip and not ip.startswith("127.") and not ip.startswith("169.254.") and ip not in seen:
                seen.add(ip)
                ips.append(ip)
    except OSError:
        pass
    return ips


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def valid_pinned_name(raw_name: str) -> str | None:
    if not raw_name or "/" in raw_name or "\\" in raw_name or ".." in raw_name:
        return None
    name = posixpath.basename(raw_name)
    if name != raw_name or name.endswith(".tmp"):
        return None
    if not (name.endswith(".ogg") or name.endswith(".fmt")):
        return None
    return name


def load_manifest_dict() -> dict:
    if not MANIFEST_PATH.is_file():
        return {"playlists": {}, "downloaded_tracks": [], "track_meta": {}}
    try:
        data = json.loads(MANIFEST_PATH.read_text("utf-8"))
        if not isinstance(data, dict):
            return {"playlists": {}, "downloaded_tracks": [], "track_meta": {}}
    except Exception:
        return {"playlists": {}, "downloaded_tracks": [], "track_meta": {}}
    data.setdefault("playlists", {})
    data.setdefault("downloaded_tracks", [])
    data.setdefault("track_meta", {})
    return data


def save_manifest_atomic(data: dict) -> None:
    MANIFEST_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = MANIFEST_PATH.with_suffix(".json.tmp")
    encoded = json.dumps(data, indent=2, ensure_ascii=False).encode("utf-8")
    with tmp.open("wb") as f:
        f.write(encoded)
        f.flush()
        os.fsync(f.fileno())
    replace_atomic(tmp, MANIFEST_PATH)


def discovery_responder() -> None:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    except OSError:
        pass
    try:
        sock.bind((HOST, DISCOVERY_PORT))
    except OSError as exc:
        log_line(f"Discovery socket bind failed on udp://{HOST}:{DISCOVERY_PORT}: {exc}")
        return
    log_line(f"Listening for LAN discovery on udp://{HOST}:{DISCOVERY_PORT}")
    seen_clients: set[str] = set()
    while True:
        try:
            data, addr = sock.recvfrom(512)
            if data.strip().startswith(DISCOVERY_MAGIC):
                reply = json.dumps({
                    "service": "rustify-lan-sync",
                    "port": PORT,
                    "ips": detect_lan_ips(),
                }).encode("utf-8")
                sock.sendto(reply, addr)
                if addr[0] not in seen_clients:
                    seen_clients.add(addr[0])
                    log_line(f"Replied to discovery ping from {addr[0]}:{addr[1]}")
        except OSError as exc:
            log_line(f"Discovery socket error: {exc}")
            continue


class SyncHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _send_json(self, code: int, payload) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _stream_file(self, path: Path, content_type: str) -> None:
        try:
            st = path.stat()
            if not path.is_file():
                self._send_json(404, {"error": "not found"})
                return
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(st.st_size))
            self.end_headers()
            with path.open("rb") as f:
                while True:
                    chunk = f.read(CHUNK_SIZE)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            return
        except OSError:
            self._send_json(404, {"error": "unreadable"})

    def do_GET(self):
        route = unquote(self.path.split("?", 1)[0])
        if route == "/health":
            self._send_json(200, {
                "ok": True,
                "service": "rustify-lan-sync",
                "port": PORT,
                "ips": detect_lan_ips(),
            })
            return
        if route == "/manifest":
            with MANIFEST_LOCK:
                self._stream_file(MANIFEST_PATH, "application/json")
            return
        if route == "/files":
            items = []
            if PINNED_DIR.is_dir():
                for entry in sorted(PINNED_DIR.iterdir(), key=lambda p: p.name):
                    if entry.is_file() and valid_pinned_name(entry.name):
                        try:
                            items.append({"name": entry.name, "size": entry.stat().st_size})
                        except OSError:
                            continue
            self._send_json(200, items)
            return
        if route.startswith("/pinned/"):
            name = valid_pinned_name(route[len("/pinned/"):])
            if not name:
                self._send_json(400, {"error": "invalid filename"})
                return
            target = (PINNED_DIR / name).resolve()
            if target.parent != PINNED_DIR or not target.is_file():
                self._send_json(404, {"error": "not found"})
                return
            self._stream_file(target, "application/octet-stream")
            return
        self._send_json(404, {"error": "not found"})

    def do_PUT(self):
        route = unquote(self.path.split("?", 1)[0])
        if not route.startswith("/pinned/"):
            self._send_json(404, {"error": "not found"})
            return
        name = valid_pinned_name(route[len("/pinned/"):])
        if not name:
            self._send_json(400, {"error": "invalid filename"})
            return
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            self._send_json(411, {"error": "Content-Length required"})
            return
        try:
            length = int(raw_len)
        except ValueError:
            self._send_json(400, {"error": "invalid Content-Length"})
            return
        if length < 0 or length > MAX_UPLOAD_BYTES:
            self._send_json(413, {"error": "file too large"})
            return

        PINNED_DIR.mkdir(parents=True, exist_ok=True)
        dest = (PINNED_DIR / name).resolve()
        if dest.parent != PINNED_DIR:
            self._send_json(400, {"error": "invalid path"})
            return
        if dest.is_file() and dest.stat().st_size == length:
            remaining = length
            while remaining > 0:
                buf = self.rfile.read(min(CHUNK_SIZE, remaining))
                if not buf:
                    break
                remaining -= len(buf)
            self._send_json(200, {"ok": True, "skipped": True, "size": length})
            return

        tmp = PINNED_DIR / f"{name}.tmp"
        received = 0
        try:
            with tmp.open("wb") as f:
                while received < length:
                    chunk = self.rfile.read(min(CHUNK_SIZE, length - received))
                    if not chunk:
                        break
                    f.write(chunk)
                    received += len(chunk)
                f.flush()
            if received != length:
                tmp.unlink(missing_ok=True)
                self._send_json(400, {"error": "incomplete upload"})
                return
            replace_atomic(tmp, dest)
            self._send_json(200, {"ok": True, "skipped": False, "size": received})
        except OSError as exc:
            tmp.unlink(missing_ok=True)
            self._send_json(500, {"error": str(exc)})

    def do_POST(self):
        route = unquote(self.path.split("?", 1)[0])
        if route != "/manifest/merge":
            self._send_json(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"error": "invalid Content-Length"})
            return
        if length < 0 or length > 32 * 1024 * 1024:
            self._send_json(413, {"error": "manifest too large"})
            return
        body = self.rfile.read(length) if length > 0 else b"{}"
        try:
            incoming = json.loads(body.decode("utf-8")) if body.strip() else {}
            if not isinstance(incoming, dict):
                raise ValueError("expected JSON object")
        except Exception as exc:
            self._send_json(400, {"error": f"invalid JSON: {exc}"})
            return

        with MANIFEST_LOCK:
            merged = load_manifest_dict()
            inc_pl = incoming.get("playlists")
            if isinstance(inc_pl, dict):
                merged["playlists"].update(inc_pl)
            inc_tracks = incoming.get("downloaded_tracks")
            if isinstance(inc_tracks, list):
                existing = set(merged["downloaded_tracks"])
                for uri in inc_tracks:
                    if isinstance(uri, str) and uri and uri not in existing:
                        existing.add(uri)
                        merged["downloaded_tracks"].append(uri)
            inc_meta = incoming.get("track_meta")
            if isinstance(inc_meta, dict):
                merged["track_meta"].update(inc_meta)
            save_manifest_atomic(merged)
            self._send_json(200, merged)


def main():
    t = threading.Thread(target=discovery_responder, daemon=True)
    t.start()
    try:
        server = ReusableThreadingHTTPServer((HOST, PORT), SyncHandler)
    except OSError as exc:
        log_line(f"HTTP server bind failed on http://{HOST}:{PORT}: {exc}")
        raise
    ips = detect_lan_ips()
    log_line(f"Serving 2-way Rustify LAN sync from {PINNED_DIR} on http://{HOST}:{PORT}")
    if ips:
        urls = ", ".join(f"http://{ip}:{PORT}" for ip in ips)
        log_line(f"Reachable LAN URL(s): {urls}")
    else:
        log_line("Warning: no active LAN IPv4 address detected.")
    server.serve_forever()


if __name__ == "__main__":
    main()

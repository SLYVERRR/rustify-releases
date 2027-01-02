#!/usr/bin/env python3
"""Local media-to-Spotify-Web-API HTTP bridge for Rustify (127.0.0.1:47829).

Uses MPRIS over D-Bus on Linux and WinRT System Media Transport Controls on
Windows (no third-party pip packages required on Windows).
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

IS_WINDOWS = sys.platform == "win32"

if not IS_WINDOWS:
    import gi

    gi.require_version("Gio", "2.0")
    from gi.repository import Gio, GLib

HOST = "127.0.0.1"
PORT = 47829
MPRIS_BUS = "org.mpris.MediaPlayer2.rustify"
MPRIS_PATH = "/org/mpris/MediaPlayer2"
PLAYER_IFACE = "org.mpris.MediaPlayer2.Player"
PROPS_IFACE = "org.freedesktop.DBus.Properties"


def resolve_rustify_dir() -> Path:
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


RUSTIFY_DIR = resolve_rustify_dir()
INTERFACE_JSON = RUSTIFY_DIR / "interface.json"
PREFS_JSON = RUSTIFY_DIR / "prefs.json"
PLAYBACK_STATE_JSON = RUSTIFY_DIR / "playback_state.json"
SESSION_JSON = RUSTIFY_DIR / "session.json"
LYRICS_DIR = RUSTIFY_DIR / "lyrics"

SPOTIFY_URI_RE = re.compile(r"spotify:track:([A-Za-z0-9]{22})")
TRACK_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
LRC_STAMP_RE = re.compile(r"\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]")
LOOP_TO_REPEAT = {"None": "off", "Playlist": "context", "Track": "track"}
REPEAT_TO_LOOP = {"off": "None", "context": "Playlist", "track": "Track"}

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36"
    if IS_WINDOWS
    else "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36"
)

_dbus_lock = threading.Lock()
_bus = None
_id_cache: tuple[tuple[int, int, int], str, str] | None = None
_art_cache: tuple[tuple[int, int], str, str] | None = None
_lyrics_lock = threading.Lock()
_lyrics_cache: dict[str, dict] = {}
_token_cache: tuple[int, str] = (0, "")

_WIN_SMTC_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
$null = [Windows.Media.MediaPlaybackAutoRepeatMode, Windows.Media, ContentType=WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function AwaitOp($op, [Type]$resultType) {
    $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
    $task.Wait() | Out-Null
    return $task.Result
}
$mgr = AwaitOp ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
function Get-TargetSession {
    $sessions = $mgr.GetSessions()
    foreach ($s in $sessions) {
        if ($s.SourceAppUserModelId -and $s.SourceAppUserModelId.ToLowerInvariant().Contains('rustify')) {
            return $s
        }
    }
    $cur = $mgr.GetCurrentSession()
    if ($cur -and $cur.SourceAppUserModelId -and $cur.SourceAppUserModelId.ToLowerInvariant().Contains('rustify')) {
        return $cur
    }
    return $null
}
while ($null -ne ($line = [Console]::In.ReadLine())) {
    $parts = $line.Trim().Split(' ', 2)
    $cmd = $parts[0]
    $arg = if ($parts.Length -gt 1) { $parts[1] } else { '' }
    try {
        $sess = Get-TargetSession
        if (-not $sess) {
            [Console]::Out.WriteLine('{"ok":false,"empty":true}')
            continue
        }
        switch ($cmd) {
            'state' {
                $info = $sess.GetPlaybackInfo()
                $tl = $sess.GetTimelineProperties()
                $props = AwaitOp ($sess.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
                $st = switch ($info.PlaybackStatus.ToString()) {
                    'Playing' { 'Playing' }
                    'Paused' { 'Paused' }
                    default { 'Stopped' }
                }
                $durMs = [Math]::Max(0, [int64]($tl.EndTime - $tl.StartTime).TotalMilliseconds)
                $posMs = [Math]::Max(0, [int64]($tl.Position - $tl.StartTime).TotalMilliseconds)
                if ($st -eq 'Playing' -and $tl.LastUpdatedTime.Year -gt 2000) {
                    $delta = ([DateTimeOffset]::UtcNow - $tl.LastUpdatedTime).TotalMilliseconds
                    if ($delta -gt 0 -and $delta -lt 600000) {
                        $posMs = [int64]($posMs + $delta)
                    }
                }
                if ($durMs -gt 0 -and $posMs -gt $durMs) { $posMs = $durMs }
                $loop = 'None'
                if ($info.AutoRepeatMode) {
                    $loop = switch ($info.AutoRepeatMode.ToString()) {
                        'Track' { 'Track' }
                        'List' { 'Playlist' }
                        default { 'None' }
                    }
                }
                $shuf = $false
                if ($null -ne $info.IsShuffleActive) { $shuf = [bool]$info.IsShuffleActive }
                $obj = @{
                    ok = $true
                    status = $st
                    title = [string]$props.Title
                    artist = [string]$props.Artist
                    album = [string]$props.AlbumTitle
                    pos_ms = $posMs
                    dur_ms = $durMs
                    shuffle = $shuf
                    loop = $loop
                }
                [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
            }
            'play' {
                $ok = AwaitOp ($sess.TryPlayAsync()) ([bool])
                [Console]::Out.WriteLine((@{ ok = [bool]$ok } | ConvertTo-Json -Compress))
            }
            'pause' {
                $ok = AwaitOp ($sess.TryPauseAsync()) ([bool])
                [Console]::Out.WriteLine((@{ ok = [bool]$ok } | ConvertTo-Json -Compress))
            }
            'next' {
                $ok = AwaitOp ($sess.TrySkipNextAsync()) ([bool])
                [Console]::Out.WriteLine((@{ ok = [bool]$ok } | ConvertTo-Json -Compress))
            }
            'previous' {
                $ok = AwaitOp ($sess.TrySkipPreviousAsync()) ([bool])
                [Console]::Out.WriteLine((@{ ok = [bool]$ok } | ConvertTo-Json -Compress))
            }
            'seek' {
                $ms = [int64][Math]::Max(0, [double]$arg)
                $ticks = $ms * 10000
                $ok = AwaitOp ($sess.TryChangePlaybackPositionAsync($ticks)) ([bool])
                [Console]::Out.WriteLine((@{ ok = [bool]$ok } | ConvertTo-Json -Compress))
            }
            'shuffle' {
                $val = ($arg -eq 'true' -or $arg -eq '1')
                $ok = AwaitOp ($sess.TryChangeShuffleActiveAsync($val)) ([bool])
                [Console]::Out.WriteLine((@{ ok = [bool]$ok } | ConvertTo-Json -Compress))
            }
            'repeat' {
                $mode = switch ($arg) {
                    'track' { [Windows.Media.MediaPlaybackAutoRepeatMode]::Track }
                    'context' { [Windows.Media.MediaPlaybackAutoRepeatMode]::List }
                    default { [Windows.Media.MediaPlaybackAutoRepeatMode]::None }
                }
                $ok = AwaitOp ($sess.TryChangeAutoRepeatModeAsync($mode)) ([bool])
                [Console]::Out.WriteLine((@{ ok = [bool]$ok } | ConvertTo-Json -Compress))
            }
            default {
                [Console]::Out.WriteLine('{"ok":false,"error":"unknown"}')
            }
        }
    } catch {
        [Console]::Out.WriteLine((@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
    }
}
"""


class _WinSmtcBackend:
    """Single long-lived PowerShell WinRT SMTC worker for Windows."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._proc: subprocess.Popen[str] | None = None

    def _ensure_proc(self) -> subprocess.Popen[str]:
        if self._proc is None or self._proc.poll() is not None:
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            self._proc = subprocess.Popen(
                ["powershell.exe", "-NoProfile", "-Sta", "-NonInteractive", "-Command", "-"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                creationflags=flags,
            )
            assert self._proc.stdin is not None
            self._proc.stdin.write(_WIN_SMTC_SCRIPT + "\n")
            self._proc.stdin.flush()
        return self._proc

    def call(self, cmd: str) -> dict | None:
        with self._lock:
            for attempt in range(2):
                try:
                    proc = self._ensure_proc()
                    assert proc.stdin is not None and proc.stdout is not None
                    proc.stdin.write(cmd + "\n")
                    proc.stdin.flush()
                    line = proc.stdout.readline()
                    if not line:
                        self._kill_locked()
                        if attempt == 0:
                            continue
                        return None
                    return json.loads(line)
                except (OSError, ValueError):
                    self._kill_locked()
                    if attempt == 0:
                        continue
                    return None
        return None

    def _kill_locked(self) -> None:
        if self._proc is not None:
            try:
                self._proc.terminate()
            except OSError:
                pass
            self._proc = None

    def close(self) -> None:
        with self._lock:
            self._kill_locked()


_win_backend = _WinSmtcBackend() if IS_WINDOWS else None


def _mtime_ns(path: Path) -> int:
    try:
        return path.stat().st_mtime_ns
    except OSError:
        return 0


def _load_spotify_token() -> str:
    global _token_cache
    mt = _mtime_ns(SESSION_JSON)
    if mt and _token_cache[0] == mt and _token_cache[1]:
        return _token_cache[1]
    try:
        tok = str(json.loads(SESSION_JSON.read_text(encoding="utf-8")).get("access_token") or "")
        _token_cache = (mt, tok)
        return tok
    except (OSError, ValueError):
        return ""


def _parse_ttml_time(s: str) -> int | None:
    s = s.strip()
    if not s:
        return None
    try:
        if s.endswith("ms"):
            return max(0, round(float(s[:-2])))
        if s.endswith("s"):
            return max(0, round(float(s[:-1]) * 1000))
        if s.endswith("m"):
            return max(0, round(float(s[:-1]) * 60_000))
        if s.endswith("h"):
            return max(0, round(float(s[:-1]) * 3_600_000))
        parts = s.split(":")
        if len(parts) == 4:
            return max(0, round((float(parts[0]) * 3600 + float(parts[1]) * 60 + float(parts[2]) + float(parts[3]) / 30.0) * 1000))
        if len(parts) == 3:
            return max(0, round((float(parts[0]) * 3600 + float(parts[1]) * 60 + float(parts[2])) * 1000))
        if len(parts) == 2:
            return max(0, round((float(parts[0]) * 60 + float(parts[1])) * 1000))
        return max(0, round(float(s) * 1000))
    except ValueError:
        return None


def _parse_local_lyrics(raw: bytes) -> dict | None:
    txt = raw.decode("utf-8", errors="ignore").lstrip("\ufeff")
    if not txt.strip():
        return None
    if txt.lstrip().startswith("<"):
        try:
            root = ET.fromstring(txt)
        except ET.ParseError:
            return None
        lines = []
        for elem in root.iter():
            if elem.tag.split("}")[-1] != "p":
                continue
            begin = elem.attrib.get("begin", "")
            ms = _parse_ttml_time(begin)
            words = "".join(t for t in _iter_ttml_text(elem))
            words = " ".join(words.split())
            if words:
                lines.append({"ms": ms if ms is not None else 0, "text": words})
        if not lines:
            return None
        synced = any(ln["ms"] > 0 for ln in lines)
        if synced:
            lines.sort(key=lambda x: x["ms"])
        return {"synced": synced, "lines": lines}

    lines = []
    for row in txt.splitlines():
        stamps = list(LRC_STAMP_RE.finditer(row))
        if not stamps:
            continue
        words = LRC_STAMP_RE.sub("", row).strip()
        for m in stamps:
            mins, secs, frac = m.groups()
            ms = (int(mins) * 60 + int(secs)) * 1000 + (int(frac.ljust(3, "0")[:3]) if frac else 0)
            lines.append({"ms": ms, "text": words})
    if not lines:
        return None
    lines.sort(key=lambda x: x["ms"])
    return {"synced": True, "lines": lines}


def _iter_ttml_text(elem: ET.Element):
    if elem.text:
        yield elem.text
    for child in elem:
        role = ""
        for k, v in child.attrib.items():
            if k.split("}")[-1] == "role":
                role = v.lower()
                break
        if role not in ("x-translation", "x-roman", "x-romanization"):
            yield from _iter_ttml_text(child)
        if child.tail:
            yield child.tail


def _get_lyrics(track_id: str) -> dict:
    if not TRACK_ID_RE.match(track_id):
        return {"synced": False, "lines": []}
    for ext in ("ttml", "xml", "lrc"):
        p = LYRICS_DIR / f"{track_id}.{ext}"
        if p.is_file():
            try:
                parsed = _parse_local_lyrics(p.read_bytes())
                if parsed:
                    return parsed
            except OSError:
                pass
    with _lyrics_lock:
        if track_id in _lyrics_cache:
            return _lyrics_cache[track_id]
    payload = {"synced": False, "lines": []}
    token = _load_spotify_token()
    if token and len(track_id) == 22:
        url = f"https://spclient.wg.spotify.com/color-lyrics/v2/track/{track_id}?format=json&vocalRemoval=false&market=from_token"
        req = urllib.request.Request(
            url,
            headers={
                "Authorization": f"Bearer {token}",
                "app-platform": "WebPlayer",
                "Accept": "application/json",
                "User-Agent": USER_AGENT,
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=5.0) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                lyr = data.get("lyrics") or {}
                raw_lines = lyr.get("lines") or []
                if raw_lines:
                    synced = lyr.get("syncType") == "LINE_SYNCED"
                    lines = [
                        {"ms": int(ln.get("startTimeMs") or 0), "text": str(ln.get("words") or "")}
                        for ln in raw_lines
                    ]
                    payload = {"synced": synced, "lines": lines}
        except (urllib.error.URLError, ValueError, TimeoutError):
            return payload
    if payload["lines"]:
        with _lyrics_lock:
            if len(_lyrics_cache) >= 64:
                _lyrics_cache.pop(next(iter(_lyrics_cache)), None)
            _lyrics_cache[track_id] = payload
    return payload


def _get_bus():
    global _bus
    if _bus is None or _bus.is_closed():
        _bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    return _bus


def _dbus_call(iface: str, method: str, params, reply_type: str | None):
    global _bus
    r_type = GLib.VariantType(reply_type) if reply_type else None
    with _dbus_lock:
        for attempt in range(2):
            try:
                return _get_bus().call_sync(
                    MPRIS_BUS,
                    MPRIS_PATH,
                    iface,
                    method,
                    params,
                    r_type,
                    Gio.DBusCallFlags.NONE,
                    1000,
                    None,
                )
            except GLib.Error:
                if attempt == 0 and (_bus is None or _bus.is_closed()):
                    _bus = None
                    continue
                raise


def _get_player_props() -> dict | None:
    if IS_WINDOWS:
        assert _win_backend is not None
        data = _win_backend.call("state")
        if not data or not data.get("ok"):
            return None
        title = str(data.get("title") or "").strip()
        if not title:
            return None
        raw_artist = str(data.get("artist") or "").strip()
        artists = [a.strip() for a in raw_artist.split(",") if a.strip()] if raw_artist else []
        return {
            "PlaybackStatus": str(data.get("status") or "Stopped"),
            "Position": max(0, int(data.get("pos_ms") or 0)) * 1000,
            "Shuffle": bool(data.get("shuffle") or False),
            "LoopStatus": str(data.get("loop") or "None"),
            "Volume": 1.0,
            "Metadata": {
                "xesam:title": title,
                "xesam:artist": artists,
                "xesam:album": str(data.get("album") or ""),
                "mpris:artUrl": "",
                "mpris:trackid": "",
                "mpris:length": max(0, int(data.get("dur_ms") or 0)) * 1000,
            },
        }
    try:
        res = _dbus_call(
            PROPS_IFACE,
            "GetAll",
            GLib.Variant("(s)", (PLAYER_IFACE,)),
            "(a{sv})",
        )
        return res.unpack()[0]
    except GLib.Error:
        return None


def _set_player_prop(name: str, variant) -> None:
    _dbus_call(
        PROPS_IFACE,
        "Set",
        GLib.Variant("(ssv)", (PLAYER_IFACE, name, variant)),
        None,
    )


def _extract_art_url(item: dict) -> str:
    art = item.get("art")
    if isinstance(art, dict):
        sources = art.get("sources")
        if isinstance(sources, list) and sources:
            first = sources[0]
            if isinstance(first, dict) and first.get("url"):
                return str(first["url"])
    if isinstance(item.get("image"), str) and item["image"]:
        return item["image"]
    return ""


def _resolve_spotify_track_id(title: str, mpris_trackid: str) -> str:
    global _id_cache
    stamp = (_mtime_ns(INTERFACE_JSON), _mtime_ns(PREFS_JSON), _mtime_ns(PLAYBACK_STATE_JSON))
    if _id_cache and _id_cache[0] == stamp and _id_cache[1] == title:
        return _id_cache[2]

    resolved = ""
    want = title.strip().lower()
    if want:
        try:
            pb = json.loads(PLAYBACK_STATE_JSON.read_text(encoding="utf-8"))
            np = pb.get("now_playing")
            if isinstance(np, dict) and str(np.get("title") or "").strip().lower() == want:
                m = SPOTIFY_URI_RE.search(str(np.get("uri") or ""))
                if m:
                    resolved = m.group(1)
        except (OSError, ValueError):
            pass

        if not resolved:
            try:
                iface_data = json.loads(INTERFACE_JSON.read_text(encoding="utf-8"))
                played = iface_data.get("played")
                if isinstance(played, list) and played:
                    first = played[0]
                    if isinstance(first, dict) and str(first.get("title") or "").strip().lower() == want:
                        m = SPOTIFY_URI_RE.search(str(first.get("uri") or ""))
                        if m:
                            resolved = m.group(1)
            except (OSError, ValueError):
                pass

        if not resolved:
            try:
                prefs_data = json.loads(PREFS_JSON.read_text(encoding="utf-8"))
                m = SPOTIFY_URI_RE.search(str(prefs_data.get("last_track_uri") or ""))
                if m:
                    resolved = m.group(1)
            except (OSError, ValueError):
                pass

    if not resolved:
        slug = mpris_trackid.rstrip("/").rsplit("/", 1)[-1] or "track"
        resolved = f"local:{slug}"

    _id_cache = (stamp, title, resolved)
    return resolved


def _resolve_art_url(title: str) -> str:
    global _art_cache
    stamp = (_mtime_ns(PLAYBACK_STATE_JSON), _mtime_ns(INTERFACE_JSON))
    if _art_cache and _art_cache[0] == stamp and _art_cache[1] == title:
        return _art_cache[2]
    want = title.strip().lower()
    url = ""
    if want:
        for path, getter in (
            (PLAYBACK_STATE_JSON, lambda d: d.get("now_playing")),
            (INTERFACE_JSON, lambda d: (d.get("played") or [None])[0]),
        ):
            try:
                item = getter(json.loads(path.read_text(encoding="utf-8")))
                if isinstance(item, dict) and str(item.get("title") or "").strip().lower() == want:
                    url = _extract_art_url(item)
                    if url:
                        break
            except (OSError, ValueError, TypeError, IndexError):
                pass
    _art_cache = (stamp, title, url)
    return url


def _device_payload(props: dict) -> dict:
    vol = max(0.0, min(1.0, float(props.get("Volume") or 0.0)))
    return {
        "id": "rustify-local",
        "name": "Rustify",
        "type": "Computer",
        "is_active": True,
        "is_restricted": False,
        "volume_percent": round(vol * 100),
    }


def _player_state_payload(props: dict) -> dict | None:
    status = str(props.get("PlaybackStatus") or "")
    meta = props.get("Metadata") or {}
    title = str(meta.get("xesam:title") or "").strip()
    if status == "Stopped" or not title:
        return None

    raw_artists = meta.get("xesam:artist") or []
    artists = [{"name": str(a)} for a in raw_artists if a] if isinstance(raw_artists, list) else []
    art_url = str(meta.get("mpris:artUrl") or "").strip() or _resolve_art_url(title)
    mpris_trackid = str(meta.get("mpris:trackid") or "")
    track_id = _resolve_spotify_track_id(title, mpris_trackid)
    uri = f"spotify:track:{track_id}" if not track_id.startswith("local:") else f"rustify:{track_id}"
    dur_us = int(meta.get("mpris:length") or 0)
    pos_us = int(props.get("Position") or 0)

    return {
        "is_playing": status == "Playing",
        "shuffle_state": bool(props.get("Shuffle") or False),
        "repeat_state": LOOP_TO_REPEAT.get(str(props.get("LoopStatus") or "None"), "off"),
        "progress_ms": max(0, pos_us // 1000),
        "device": _device_payload(props),
        "item": {
            "type": "track",
            "id": track_id,
            "uri": uri,
            "name": title,
            "duration_ms": max(0, dur_us // 1000),
            "artists": artists,
            "album": {
                "id": "",
                "name": str(meta.get("xesam:album") or ""),
                "images": [{"url": art_url}] if art_url else [],
            },
        },
    }


def _normalize_route(path: str) -> str:
    route = path.rstrip("/")
    if route == "/v1/me/player":
        return ""
    if route.startswith("/v1/me/player/"):
        return route[len("/v1/me/player"):]
    return route


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):  # noqa: A002
        return

    def _send(self, code: int, body: dict | None = None) -> None:
        try:
            self.send_response(code)
            if body is not None:
                data = json.dumps(body).encode("utf-8")
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            else:
                self.end_headers()
        except BrokenPipeError:
            pass

    def _drain_body(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length > 0:
            self.rfile.read(length)

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        route = _normalize_route(parsed.path)
        if route == "/lyrics":
            qs = parse_qs(parsed.query)
            track_id = (qs.get("id") or [""])[0].strip()
            self._send(200, _get_lyrics(track_id))
            return
        props = _get_player_props()
        if route == "/devices":
            if props and _player_state_payload(props) is not None:
                self._send(200, {"devices": [_device_payload(props)]})
            else:
                self._send(200, {"devices": []})
            return
        if route == "":
            payload = _player_state_payload(props) if props else None
            if payload is None:
                self._send(204)
            else:
                self._send(200, payload)
            return
        self._send(404)

    def _run_control(self, route: str, qs: dict[str, list[str]]) -> int:
        if IS_WINDOWS:
            assert _win_backend is not None
            try:
                if route in ("/play", "/pause", "/next", "/previous"):
                    res = _win_backend.call(route[1:])
                elif route == "/seek":
                    pos_ms = max(0, int(float((qs.get("position_ms") or ["0"])[0])))
                    res = _win_backend.call(f"seek {pos_ms}")
                elif route == "/shuffle":
                    val = "true" if (qs.get("state") or ["false"])[0].lower() in ("true", "1") else "false"
                    res = _win_backend.call(f"shuffle {val}")
                elif route == "/repeat":
                    st = (qs.get("state") or ["off"])[0].lower()
                    res = _win_backend.call(f"repeat {st}")
                elif route == "/volume":
                    # WinRT SMTC does not expose per-app volume; acknowledge cleanly.
                    return 204
                else:
                    return 404
                return 204 if (res and res.get("ok")) else 503
            except ValueError:
                return 400

        try:
            if route == "/play":
                _dbus_call(PLAYER_IFACE, "Play", None, None)
            elif route == "/pause":
                _dbus_call(PLAYER_IFACE, "Pause", None, None)
            elif route == "/next":
                _dbus_call(PLAYER_IFACE, "Next", None, None)
            elif route == "/previous":
                _dbus_call(PLAYER_IFACE, "Previous", None, None)
            elif route == "/seek":
                pos_ms = max(0, int(float((qs.get("position_ms") or ["0"])[0])))
                props = _get_player_props()
                track_id = str((props or {}).get("Metadata", {}).get("mpris:trackid") or "")
                if not track_id:
                    return 404
                _dbus_call(
                    PLAYER_IFACE,
                    "SetPosition",
                    GLib.Variant("(ox)", (track_id, pos_ms * 1000)),
                    None,
                )
            elif route == "/volume":
                pct = max(0.0, min(100.0, float((qs.get("volume_percent") or ["0"])[0])))
                _set_player_prop("Volume", GLib.Variant("d", pct / 100.0))
            elif route == "/shuffle":
                val = (qs.get("state") or ["false"])[0].lower() in ("true", "1")
                _set_player_prop("Shuffle", GLib.Variant("b", val))
            elif route == "/repeat":
                state = (qs.get("state") or ["off"])[0].lower()
                _set_player_prop("LoopStatus", GLib.Variant("s", REPEAT_TO_LOOP.get(state, "None")))
            else:
                return 404
            return 204
        except (ValueError, GLib.Error):
            return 503

    def do_PUT(self) -> None:  # noqa: N802
        self._drain_body()
        parsed = urlparse(self.path)
        self._send(self._run_control(_normalize_route(parsed.path), parse_qs(parsed.query)))

    def do_POST(self) -> None:  # noqa: N802
        self._drain_body()
        parsed = urlparse(self.path)
        self._send(self._run_control(_normalize_route(parsed.path), parse_qs(parsed.query)))


def main() -> None:
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        if _win_backend is not None:
            _win_backend.close()


if __name__ == "__main__":
    main()

// @description Spotify player panel, volume/device controls, Play on My Spotify, Listen Along sync, and track sharing (SpotifyControls + SpotifyShareCommands port)
// @version 1.0.0
// @author ported-from-vencord
// @platform desktop
// @permissions gateway discord-read http

const settings = phoenix.settings.define({
  previousButtonRestartsTrack: {
    type: "switch",
    title: "Previous button restarts track",
    description: "Restart the current song when more than 3 seconds have played",
    default: true,
  },
  hideAfterIdleMinutes: {
    type: "select",
    title: "Hide player when idle",
    default: "5",
    options: [
      { label: "1 minute", value: "1" },
      { label: "3 minutes", value: "3" },
      { label: "5 minutes", value: "5" },
      { label: "10 minutes", value: "10" },
      { label: "Never", value: "never" },
    ],
  },
  syncPositionOnPlay: {
    type: "switch",
    title: "Sync timestamp on Play / Listen Along",
    description: "Start at the friend's current position when playing their track",
    default: true,
  },
  showLyrics: {
    type: "switch",
    title: "Show synced lyrics",
    description: "Display the live lyric line on the Spotify card (1 cached fetch per song)",
    default: true,
  },
});

const API_BASE = "https://api.spotify.com/v1/me/player";
const RUSTIFY_BRIDGE_BASE = "http://127.0.0.1:47829";
const SPOTIFY_ID_RE = /^[A-Za-z0-9]{22}$/;
const LOCAL_CONTROL_ROUTES = new Set(["", "/play", "/pause", "/next", "/previous", "/seek", "/volume", "/shuffle", "/repeat"]);
const TOKEN_TTL_MS = 40 * 60 * 1000;
const TRACK_LINK_RE = /(?:https?:\/\/open\.spotify\.com\/track\/|spotify:track:)([A-Za-z0-9]{22})/;
const LRCLIB_BASE = "https://lrclib.net/api";
const MAX_LYRICS_CACHE = 25;
const LYRICS_TIME_RE = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;

let lyricsEnabled = Boolean(settings.showLyrics);
let lastPanelSig = "";
const lyricsCache = new Map(); // trackId -> { status: "loading" | "ready" | "none", lines: [{ ms, text }] }
const lastLyricState = { trackId: "", idx: -1, posMs: 0 };

function parseLrc(lrc) {
  const lines = [];
  if (typeof lrc !== "string" || !lrc.trim()) return lines;
  for (const raw of lrc.split(/\r?\n/)) {
    const stamps = [];
    LYRICS_TIME_RE.lastIndex = 0;
    let m;
    while ((m = LYRICS_TIME_RE.exec(raw)) !== null) {
      const mins = Number(m[1]);
      const secs = Number(m[2]);
      const frac = m[3] ? Number(m[3].padEnd(3, "0").slice(0, 3)) : 0;
      stamps.push(mins * 60000 + secs * 1000 + frac);
    }
    if (!stamps.length) continue;
    const text = raw.replace(LYRICS_TIME_RE, "").trim();
    for (const ms of stamps) lines.push({ ms, text });
  }
  lines.sort((a, b) => a.ms - b.ms);
  return lines;
}

function setLyricsCache(trackId, entry) {
  if (!lyricsCache.has(trackId) && lyricsCache.size >= MAX_LYRICS_CACHE) {
    const oldest = lyricsCache.keys().next().value;
    if (oldest !== undefined) lyricsCache.delete(oldest);
  }
  lyricsCache.set(trackId, entry);
}

function pickBestLrclibResult(list, targetSec) {
  if (!Array.isArray(list)) return null;
  const withSync = list.filter((r) => r && typeof r.syncedLyrics === "string" && r.syncedLyrics.trim());
  if (!withSync.length) return null;
  if (!targetSec) return withSync[0];
  let best = withSync[0];
  let bestDiff = Math.abs(Number(best.duration || 0) - targetSec);
  for (const r of withSync.slice(1)) {
    const diff = Math.abs(Number(r.duration || 0) - targetSec);
    if (diff < bestDiff) {
      best = r;
      bestDiff = diff;
    }
  }
  return bestDiff <= 20 ? best : withSync[0];
}

async function fetchLyricsForTrack(track) {
  if (!lyricsEnabled || !track || !track.id || lyricsCache.has(track.id)) return;
  const trackId = track.id;
  setLyricsCache(trackId, { status: "loading", lines: [] });

  const primaryArtist = String(track.artists || "").split(",")[0].trim();
  const title = String(track.name || "").trim();
  const durSec = track.durationMs > 0 ? Math.round(track.durationMs / 1000) : 0;

  let synced = "";
  let directLines = null;
  try {
    // Prefer Rustify's official Spotify / local .ttml lyrics first for exact sync match.
    const localLyr = await rustifyFetch("GET", "/lyrics", { id: trackId });
    if (localLyr.ok && typeof localLyr.json === "function") {
      const lData = localLyr.json();
      if (lData && lData.synced && Array.isArray(lData.lines) && lData.lines.length) {
        directLines = lData.lines
          .filter((l) => l && typeof l.text === "string")
          .map((l) => ({ ms: Number(l.ms || 0), text: l.text.trim() }))
          .sort((a, b) => a.ms - b.ms);
      }
    }

    if (!directLines) {
      const getUrl =
        `${LRCLIB_BASE}/get?artist_name=${encodeURIComponent(primaryArtist)}` +
        `&track_name=${encodeURIComponent(title)}` +
        (durSec ? `&duration=${durSec}` : "");
      const res = await phoenix.fetch(getUrl);
      if (res.ok) {
        const data = res.json();
        if (data && typeof data.syncedLyrics === "string" && data.syncedLyrics.trim()) {
          synced = data.syncedLyrics;
        }
      }
    }

    if (!directLines && !synced) {
      const queries = [
        `${LRCLIB_BASE}/search?track_name=${encodeURIComponent(title)}&artist_name=${encodeURIComponent(primaryArtist)}`,
      ];
      if (primaryArtist.includes("$") || title.includes("$")) {
        queries.push(
          `${LRCLIB_BASE}/search?track_name=${encodeURIComponent(title.replaceAll("$", "S"))}&artist_name=${encodeURIComponent(primaryArtist.replaceAll("$", "S"))}`
        );
      }
      queries.push(`${LRCLIB_BASE}/search?q=${encodeURIComponent(`${title} ${primaryArtist}`)}`);
      for (const qUrl of queries) {
        const sRes = await phoenix.fetch(qUrl);
        if (!sRes.ok) continue;
        const picked = pickBestLrclibResult(sRes.json(), durSec);
        if (picked) {
          synced = picked.syncedLyrics;
          break;
        }
      }
    }
  } catch (e) {
    phoenix.log.warn("spotify-controls lyrics:", String(e));
  }

  const lines = directLines || (synced ? parseLrc(synced) : []);
  setLyricsCache(trackId, { status: lines.length ? "ready" : "none", lines });
  if (!unloaded && state.track && state.track.id === trackId) renderUserPanel(true);
}

function currentLyricLine(trackId, posMs) {
  const entry = lyricsCache.get(trackId);
  if (!entry || entry.status !== "ready" || !entry.lines.length) return "";
  const target = posMs + 180;
  let lo = 0;
  let hi = entry.lines.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (entry.lines[mid].ms <= target) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const sameTrack = lastLyricState.trackId === trackId;
  const realSeekBack = sameTrack && posMs + 1500 < lastLyricState.posMs;
  if (sameTrack && !realSeekBack && idx < lastLyricState.idx) {
    idx = lastLyricState.idx;
  }
  lastLyricState.trackId = trackId;
  lastLyricState.idx = idx;
  lastLyricState.posMs = posMs;
  return idx >= 0 && entry.lines[idx] ? entry.lines[idx].text : "";
}

async function setLyricsEnabled(next) {
  lyricsEnabled = Boolean(next);
  try {
    if (phoenix.storage && phoenix.storage.set) {
      await phoenix.storage.set("showLyrics", lyricsEnabled ? "true" : "false");
    }
  } catch (_) {}
  if (lyricsEnabled && state.track) void fetchLyricsForTrack(state.track);
  renderUserPanel(true);
  if (floatingPanel) floatingPanel.update({ title: "Up Next & Devices", sections: buildControlsSections() });
  toast(lyricsEnabled ? "Synced lyrics ON" : "Synced lyrics OFF");
}

const ICONS = {
  shuffle: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M10.59 9.17L6.12 4.7c-.39-.39-1.02-.39-1.41 0-.39.39-.39 1.02 0 1.41l4.46 4.46 1.42-1.4zm4.76-4.32l1.19 1.19L4.7 17.88c-.39.39-.39 1.02 0 1.41.39.39 1.02.39 1.41 0L17.96 7.46l1.19 1.19c.31.31.85.09.85-.36V4.5c0-.28-.22-.5-.5-.5h-3.79c-.45 0-.67.54-.36.85zm-.52 8.56l-1.41 1.41 3.13 3.13-1.2 1.2c-.31.31-.09.85.36.85h3.79c.28 0 .5-.22.5-.5v-3.79c0-.45-.54-.67-.85-.35l-1.19 1.19-3.13-3.14z"/></svg>`,
  prev: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M7 6c.55 0 1 .45 1 1v10c0 .55-.45 1-1 1s-1-.45-1-1V7c0-.55.45-1 1-1zm3.66 6.82l5.77 4.07c.66.47 1.58-.01 1.58-.82V7.93c0-.81-.91-1.28-1.58-.82l-5.77 4.07c-.57.4-.57 1.24 0 1.64z"/></svg>`,
  play: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 6.82v10.36c0 .79.87 1.27 1.54.84l8.14-5.18c.62-.39.62-1.29 0-1.69L9.54 5.98C8.87 5.55 8 6.03 8 6.82z"/></svg>`,
  pause: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 19c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2s-2 .9-2 2v10c0 1.1.9 2 2 2zm6-12v10c0 1.1.9 2 2 2s2-.9 2-2V7c0-1.1-.9-2-2-2s-2 .9-2 2z"/></svg>`,
  next: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M7.58 16.89l5.77-4.07c.56-.4.56-1.24 0-1.63L7.58 7.11C6.91 6.65 6 7.12 6 7.93v8.14c0 .81.91 1.28 1.58.82zM16 7v10c0 .55.45 1 1 1s1-.45 1-1V7c0-.55-.45-1-1-1s-1 .45-1 1z"/></svg>`,
  repeat: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M7 7h10v1.79c0 .45.54.67.85.35l2.79-2.79c.2-.2.2-.51 0-.71l-2.79-2.79c-.31-.31-.85-.09-.85.36V5H6c-.55 0-1 .45-1 1v4c0 .55.45 1 1 1s1-.45 1-1V7zm10 10H7v-1.79c0-.45-.54-.67-.85-.35l-2.79 2.79c-.2.2-.2.51 0 .71l2.79 2.79c.31.31.85.09.85-.36V19h11c.55 0 1-.45 1-1v-4c0-.55-.45-1-1-1s-1 .45-1 1v3z"/></svg>`,
  repeatOne: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M7 7h10v1.79c0 .45.54.67.85.35l2.79-2.79c.2-.2.2-.51 0-.71l-2.79-2.79c-.31-.31-.85-.09-.85.36V5H6c-.55 0-1 .45-1 1v4c0 .55.45 1 1 1s1-.45 1-1V7zm10 10H7v-1.79c0-.45-.54-.67-.85-.35l-2.79 2.79c-.2.2-.2.51 0 .71l2.79 2.79c.31.31.85.09.85-.36V19h11c.55 0 1-.45 1-1v-4c0-.55-.45-1-1-1s-1 .45-1 1v3zm-4-2V9.5c0-.28-.22-.5-.5-.5-.09 0-.18.02-.25.07l-1.5.75c-.25.13-.35.43-.22.68.12.24.42.34.67.22l.8-.4V15c0 .55.45 1 1 1s1-.45 1-1z"/></svg>`,
  volumeHigh: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>`,
  volumeLow: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/></svg>`,
  volumeMute: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>`,
};

const auth = { accountId: null, accessToken: null, expiresAt: 0, noConnectionUntil: 0 };
const presences = new Map(); // userId -> { syncId, title, artist, start, end }
const state = {
  track: null,
  device: null,
  devices: [],
  queue: [],
  isPlaying: false,
  shuffle: false,
  repeat: "off",
  volume: 50,
  positionMs: 0,
  positionAt: 0,
  lastActiveAt: 0,
  syncingUserId: null,
  syncingKey: null,
};

let userPanel = null;
let floatingPanel = null;
let polling = false;
let unloaded = false;
let stateGen = 0;
let volumeGen = 0;
let seekGen = 0;
let lastSentVolume = null;
let lastVolumeChangeAt = 0;
let lastSeekAt = 0;
let usingRustify = false;
let lastSpotifyCheckAt = 0;

function formatQuery(query) {
  if (!query) return "";
  const entries = Object.entries(query).filter(([, v]) => v !== undefined && v !== null);
  return entries.length ? "?" + entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&") : "";
}

async function rustifyFetch(method, route, query) {
  try {
    return await phoenix.fetch(RUSTIFY_BRIDGE_BASE + route + formatQuery(query), { method });
  } catch (_) {
    return { ok: false, status: 0 };
  }
}

function volumeIcon(vol) {
  const n = Math.round(Number(vol) || 0);
  if (n <= 0) return ICONS.volumeMute;
  if (n <= 50) return ICONS.volumeLow;
  return ICONS.volumeHigh;
}

function volumeBucket(vol) {
  const n = Math.round(Number(vol) || 0);
  if (n <= 0) return 0;
  if (n <= 50) return 1;
  return 2;
}

function setSpotifyVolume(v) {
  const nextVol = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
  state.volume = nextVol;
  lastVolumeChangeAt = Date.now();
  renderUserPanel();
  if (floatingPanel) floatingPanel.update({ title: "Up Next & Devices", sections: buildControlsSections() });
  const myGen = ++volumeGen;
  void (async () => {
    await phoenix.sleep(150);
    if (unloaded || myGen !== volumeGen || nextVol === lastSentVolume) return;
    lastSentVolume = nextVol;
    await spotifyFetch("PUT", "/volume", { query: activeDeviceQuery({ volume_percent: nextVol }) });
  })();
}

function seekSpotify(frac) {
  if (!state.track || !state.track.durationMs) return;
  const clamped = Math.max(0, Math.min(1, Number(frac) || 0));
  const targetMs = Math.round(clamped * state.track.durationMs);
  state.positionMs = targetMs;
  state.positionAt = Date.now();
  lastSeekAt = Date.now();
  stateGen++;
  renderUserPanel();
  const myGen = ++seekGen;
  void (async () => {
    await phoenix.sleep(120);
    if (unloaded || myGen !== seekGen) return;
    await control("PUT", "/seek", { position_ms: targetMs });
  })();
}
let rateLimitedUntil = 0;
let last429ToastAt = 0;
let pollQueued = false;
let selfUserId = null;
const removers = [];

function schedulePollSoon(ms = 400) {
  if (pollQueued || unloaded) return;
  pollQueued = true;
  void (async () => {
    await phoenix.sleep(ms);
    pollQueued = false;
    if (!unloaded) void pollPlayer();
  })();
}

function toast(msg) {
  phoenix.ui.toast(msg);
}

function fmtMs(ms) {
  const total = Math.max(0, Math.floor((ms || 0) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function livePositionMs() {
  if (!state.track) return 0;
  const base = state.isPlaying ? state.positionMs + (Date.now() - state.positionAt) : state.positionMs;
  return Math.max(0, Math.min(state.track.durationMs || base, base));
}

function clearAuth() {
  auth.accountId = null;
  auth.accessToken = null;
  auth.expiresAt = 0;
  auth.noConnectionUntil = 0;
}

async function getAccessToken(forceRefresh = false) {
  if (!forceRefresh && auth.accessToken && Date.now() < auth.expiresAt) return auth.accessToken;
  if (!forceRefresh && Date.now() < auth.noConnectionUntil) return null;

  if (!auth.accountId || forceRefresh) {
    const connRes = await phoenix.discord.get("/users/@me/connections");
    if (!connRes.ok) {
      auth.noConnectionUntil = Date.now() + 5_000;
      return null;
    }
    const conns = connRes.json();
    const spotify = Array.isArray(conns) ? conns.find((c) => c && c.type === "spotify" && c.id) : null;
    if (!spotify) {
      clearAuth();
      auth.noConnectionUntil = Date.now() + 60_000;
      return null;
    }
    auth.accountId = String(spotify.id);
  }

  const tokRes = await phoenix.discord.get(
    `/users/@me/connections/spotify/${encodeURIComponent(auth.accountId)}/access-token`
  );
  if (!tokRes.ok) {
    phoenix.log.warn("spotify-controls: access-token HTTP " + tokRes.status);
    auth.accessToken = null;
    auth.expiresAt = 0;
    auth.noConnectionUntil = Date.now() + 10_000;
    return null;
  }
  const data = tokRes.json();
  if (!data || !data.access_token) {
    auth.noConnectionUntil = Date.now() + 30_000;
    return null;
  }
  auth.accessToken = String(data.access_token);
  auth.expiresAt = Date.now() + TOKEN_TTL_MS;
  return auth.accessToken;
}

async function spotifyFetch(method, route, { query, body, retryAuth = true, silent = false } = {}) {
  if (usingRustify && body === undefined && LOCAL_CONTROL_ROUTES.has(route)) {
    return rustifyFetch(method, route, query);
  }
  if (silent && Date.now() < rateLimitedUntil) {
    return { ok: false, status: 429, rateLimited: true };
  }
  const token = await getAccessToken(false);
  if (!token) {
    if (!silent) toast("Link Spotify in Discord Connections first.");
    return { ok: false, status: 0, noConnection: true };
  }

  const qs = formatQuery(query);
  const headers = { Authorization: `Bearer ${token}` };
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = body;
  }

  const res = await phoenix.fetch(API_BASE + route + qs, init);
  if (res.status === 401 && retryAuth) {
    const fresh = await getAccessToken(true);
    if (fresh) return spotifyFetch(method, route, { query, body, retryAuth: false, silent });
  }
  if (res.status === 429) {
    rateLimitedUntil = Date.now() + 8000;
    if (!silent && Date.now() - last429ToastAt > 15000) {
      last429ToastAt = Date.now();
      toast("Spotify rate-limited briefly — wait a moment.");
    }
    return res;
  }
  if (!silent && !res.ok) {
    showSpotifyError(res, "Spotify error");
  }
  return res;
}

function parseSpotifyError(res) {
  try {
    const data = res && typeof res.json === "function" ? res.json() : null;
    const err = data && data.error ? data.error : null;
    return {
      reason: err && err.reason ? String(err.reason) : "",
      message: err && err.message ? String(err.message) : "",
    };
  } catch (_) {
    return { reason: "", message: "" };
  }
}

function showSpotifyError(res, fallbackPrefix = "Spotify error") {
  if (res.noConnection) {
    toast("Link Spotify in Discord Connections first.");
    return;
  }
  if (res.status === 403) {
    const { reason, message } = parseSpotifyError(res);
    if (reason === "PREMIUM_REQUIRED" || /premium/i.test(message)) {
      toast("Spotify Premium is required for remote playback controls.");
    } else if (/restriction violated/i.test(message)) {
      schedulePollSoon(250);
    } else {
      toast(message ? `Spotify: ${message}` : `${fallbackPrefix} (HTTP 403).`);
    }
    return;
  }
  if (res.status === 404) {
    toast("No active Spotify device found. Open Spotify on a device first.");
    return;
  }
  toast(`${fallbackPrefix} (HTTP ${res.status}).`);
}

async function getDevices(silent = true) {
  const res = await spotifyFetch("GET", "/devices", { silent });
  if (!res.ok) return state.devices;
  const data = res.json();
  state.devices = Array.isArray(data && data.devices) ? data.devices.filter((d) => d && !d.is_restricted) : [];
  if (state.devices.length && (!state.device || !state.devices.some((d) => d.id === state.device.id))) {
    state.device = state.devices.find((d) => d.is_active) || state.devices[0];
  }
  return state.devices;
}

async function fetchQueue() {
  const res = await spotifyFetch("GET", "/queue", { silent: true });
  if (!res.ok) return state.queue;
  const data = res.json();
  const raw = Array.isArray(data && data.queue) ? data.queue : [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || item.type !== "track") continue;
    const key = String(item.uri || item.id || item.name || "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      name: String(item.name || "Unknown"),
      artists: Array.isArray(item.artists) ? item.artists.map((a) => a.name).filter(Boolean).join(", ") : "",
      uri: key,
    });
    if (out.length >= 5) break;
  }
  state.queue = out;
  return state.queue;
}

function activeDeviceQuery(extra = {}) {
  return state.device && state.device.id ? { ...extra, device_id: state.device.id } : extra;
}

async function playWithFallback(body, { positionMs, silent = false } = {}) {
  const payload = { ...body };
  if (typeof positionMs === "number" && positionMs > 0) payload.position_ms = Math.floor(positionMs);
  const reqBody = Object.keys(payload).length ? payload : undefined;

  let res = await spotifyFetch("PUT", "/play", { query: activeDeviceQuery(), body: reqBody, silent: true });
  if (res.status === 404 || (!reqBody && res.status === 403)) {
    const devices = await getDevices(true);
    const target = devices.find((d) => d.is_active) || devices[0];
    if (target && target.id) {
      state.device = target;
      if (!reqBody) {
        res = await spotifyFetch("PUT", "", { body: { device_ids: [target.id], play: true }, silent: true });
      } else {
        res = await spotifyFetch("PUT", "/play", { query: { device_id: target.id }, body: reqBody, silent: true });
      }
    }
  }
  if (!res.ok && !silent) {
    showSpotifyError(res, "Spotify play failed");
  }
  if (res.ok) schedulePollSoon(150);
  return res;
}

async function control(method, route, query) {
  const res = await spotifyFetch(method, route, { query: activeDeviceQuery(query) });
  if (res.ok) schedulePollSoon(150);
  return res;
}

function nextRepeatState(current) {
  if (current === "off") return "context";
  if (current === "context") return "track";
  return "off";
}

function truncate(text, max) {
  if (!text) return "";
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function wrapTwoLines(text, maxPerLine = 20) {
  const clean = String(text || "").trim().replace(/\s+/g, " ");
  if (clean.length <= maxPerLine) return clean;
  let split = clean.lastIndexOf(" ", maxPerLine);
  if (split <= 0) split = maxPerLine;
  const line1 = clean.slice(0, split).trim();
  const rest = clean.slice(split).trim();
  if (!rest) return line1;
  return `${line1}\n${truncate(rest, maxPerLine)}`;
}

function buildUserPanel() {
  if (!state.track) return null;
  const idleOpt = settings.hideAfterIdleMinutes || "5";
  if (!state.isPlaying && idleOpt !== "never") {
    const maxIdleMs = Number(idleOpt) * 60 * 1000;
    if (state.lastActiveAt && Date.now() - state.lastActiveAt > maxIdleMs) return null;
  }

  const pos = livePositionMs();
  const dur = state.track.durationMs || 1;
  const syncTag = state.syncingUserId ? " · Sync" : "";
  if (lyricsEnabled) void fetchLyricsForTrack(state.track);
  const lyric = lyricsEnabled ? currentLyricLine(state.track.id, pos) : "";
  const hasLyric = Boolean(lyric);
  const titleText = truncate(state.track.name, 42);
  const artistLine = truncate(`${state.track.artists}${syncTag}`, hasLyric ? 20 : 34);
  const lyricMax = Math.max(24, Math.min(46, 48 - artistLine.length));
  const cleanLyric = lyric.replace(/\s+/g, " ").trim();
  const subtitle = hasLyric ? `${artistLine}\n♪ ${truncate(cleanLyric, lyricMax)}` : artistLine;
  const volKey = Date.now() - lastVolumeChangeAt < 400 ? `b${volumeBucket(state.volume)}` : Math.round(state.volume);
  const sig = [
    state.track.id,
    Math.floor(pos / 1000),
    lyric,
    state.isPlaying ? 1 : 0,
    state.shuffle ? 1 : 0,
    state.repeat,
    state.syncingUserId || "",
    volKey,
    lyricsEnabled ? 1 : 0,
  ].join("|");
  return {
    sig,
    spec: {
      image: state.track.image || undefined,
      onImagePress: () => {
        void openControlsPanel();
      },
      onImageRightPress: () => {
        if (!state.track || !SPOTIFY_ID_RE.test(state.track.id)) return;
        const url = `https://open.spotify.com/track/${state.track.id}`;
        phoenix.ui.copy(url);
        toast("Copied Spotify track link");
      },
      title: titleText,
      subtitle,
      progress: {
        value: Math.max(0, Math.min(1, pos / dur)),
        start: fmtMs(pos),
        end: fmtMs(dur),
        durationMs: state.track.durationMs || 0,
        onSeek: (frac) => seekSpotify(frac),
      },
    buttons: [
      {
        label: "Shuffle",
        icon: ICONS.shuffle,
        active: state.shuffle,
        onPress: async () => {
          const prev = state.shuffle;
          const next = !prev;
          state.shuffle = next;
          stateGen++;
          renderUserPanel();
          const res = await control("PUT", "/shuffle", { state: next });
          if (!res.ok) {
            state.shuffle = prev;
            renderUserPanel();
          }
        },
      },
      {
        label: "Previous",
        icon: ICONS.prev,
        onPress: () => {
          const shouldRestart = settings.previousButtonRestartsTrack && livePositionMs() > 3000;
          state.positionMs = 0;
          state.positionAt = Date.now();
          stateGen++;
          renderUserPanel();
          if (shouldRestart) {
            void control("PUT", "/seek", { position_ms: 0 });
          } else {
            void control("POST", "/previous");
          }
          schedulePollSoon(150);
        },
      },
      {
        label: state.isPlaying ? "Pause" : "Play",
        icon: state.isPlaying ? ICONS.pause : ICONS.play,
        active: state.isPlaying,
        onPress: async () => {
          const prev = state.isPlaying;
          state.positionMs = livePositionMs();
          state.positionAt = Date.now();
          state.isPlaying = !prev;
          state.lastActiveAt = Date.now();
          stateGen++;
          renderUserPanel();
          const res = prev ? await control("PUT", "/pause") : await playWithFallback({});
          if (!res.ok) {
            state.isPlaying = prev;
            renderUserPanel();
          }
        },
      },
      {
        label: "Next",
        icon: ICONS.next,
        onPress: () => {
          state.positionMs = 0;
          state.positionAt = Date.now();
          stateGen++;
          renderUserPanel();
          void control("POST", "/next");
          schedulePollSoon(150);
        },
      },
      {
        label: state.repeat === "track" ? "Repeat Song (1)" : state.repeat === "context" ? "Repeat Album/Playlist" : "Repeat Off",
        icon: state.repeat === "track" ? ICONS.repeatOne : ICONS.repeat,
        active: state.repeat !== "off",
        onPress: async () => {
          const prev = state.repeat;
          const next = nextRepeatState(prev);
          state.repeat = next;
          stateGen++;
          renderUserPanel();
          const res = await control("PUT", "/repeat", { state: next });
          if (!res.ok) {
            state.repeat = prev;
            renderUserPanel();
          }
        },
      },
    ],
      volume: {
        value: Math.round(state.volume),
        icon: volumeIcon(state.volume),
        onChange: (v) => setSpotifyVolume(v),
      },
    },
  };
}

function renderUserPanel(force = false) {
  if (unloaded) return;
  const built = buildUserPanel();
  if (!built) {
    if (lastPanelSig !== "null" || force) {
      lastPanelSig = "null";
      if (userPanel) userPanel.update(null);
    }
    return;
  }
  if (!force && built.sig === lastPanelSig) return;
  lastPanelSig = built.sig;
  if (!userPanel) {
    userPanel = phoenix.ui.addUserPanel(built.spec);
    return;
  }
  userPanel.update(built.spec);
}

function buildControlsSections() {
  const sections = [];
  if (state.track) {
    sections.push({
      type: "text",
      title: state.track.name,
      text: `${state.track.artists}${state.track.album ? ` — ${state.track.album}` : ""}`,
    });
  } else {
    sections.push({
      type: "text",
      title: "Spotify",
      text: "Nothing currently playing. Open Spotify on any device to control playback.",
    });
  }

  if (state.queue.length) {
    sections.push({
      type: "text",
      title: "Up Next",
      text: state.queue
        .map((q, i) => `${i + 1}. ${truncate(q.name, 28)}${q.artists ? ` — ${truncate(q.artists, 20)}` : ""}`)
        .join("\n"),
    });
  } else {
    sections.push({
      type: "text",
      title: "Up Next",
      text: "Queue is empty or unavailable.",
    });
  }

  if (state.devices.length) {
    sections.push({
      type: "select",
      title: "Device",
      value: state.device && state.device.id ? state.device.id : state.devices[0].id,
      options: state.devices.map((d) => ({
        label: `${d.name} (${d.type})${d.is_active ? " •" : ""}`,
        value: d.id,
      })),
      onChange: async (deviceId) => {
        const res = await spotifyFetch("PUT", "", { body: { device_ids: [deviceId], play: state.isPlaying } });
        if (res.ok) {
          const picked = state.devices.find((d) => d.id === deviceId);
          if (picked) state.device = picked;
          toast(`Switched to ${picked ? picked.name : "device"}`);
          schedulePollSoon(150);
        }
      },
    });
  }

  sections.push({
    type: "switch",
    title: "Synced lyrics",
    description: "Show live lyric line on the Spotify card",
    value: lyricsEnabled,
    onToggle: (on) => {
      void setLyricsEnabled(on);
    },
  });

  sections.push({
    type: "select",
    title: "Repeat mode",
    value: state.repeat || "off",
    options: [
      { label: "Off", value: "off" },
      { label: "Album / Playlist", value: "context" },
      { label: "Same Song (1)", value: "track" },
    ],
    onChange: async (next) => {
      const prev = state.repeat;
      state.repeat = next;
      stateGen++;
      renderUserPanel(true);
      const res = await control("PUT", "/repeat", { state: next });
      if (!res.ok) {
        state.repeat = prev;
        renderUserPanel(true);
        if (floatingPanel) floatingPanel.update({ title: "Up Next & Devices", sections: buildControlsSections() });
      }
    },
  });

  sections.push({
    type: "slider",
    title: "Volume",
    readout: `${Math.round(state.volume)}%`,
    min: 0,
    max: 100,
    step: 1,
    value: Math.round(state.volume),
    onSlide: (v) => setSpotifyVolume(v),
  });

  const buttons = [];
  if (state.track && SPOTIFY_ID_RE.test(state.track.id)) {
    const trackUrl = `https://open.spotify.com/track/${state.track.id}`;
    buttons.push({
      label: "Open in Spotify",
      primary: true,
      onPress: () => phoenix.ui.openUrl && phoenix.ui.openUrl(trackUrl),
    });
    buttons.push({
      label: "Copy Link",
      onPress: () => {
        phoenix.ui.copy(trackUrl);
        toast("Copied Spotify track link");
      },
    });
  }
  if (state.track && !usingRustify) {
    buttons.push({
      label: "Refresh Queue",
      onPress: async () => {
        await Promise.all([getDevices(true), fetchQueue()]);
        if (floatingPanel) floatingPanel.update({ title: "Up Next & Devices", sections: buildControlsSections() });
      },
    });
  }
  if (state.syncingUserId) {
    buttons.push({
      label: "Stop Listen Along",
      danger: true,
      onPress: () => stopListenAlong(),
    });
  }
  if (buttons.length) sections.push({ type: "buttons", buttons });
  return sections;
}

async function openControlsPanel() {
  if (floatingPanel) {
    floatingPanel.close();
    floatingPanel = null;
    renderUserPanel();
    return;
  }
  await Promise.all([getDevices(true), fetchQueue()]);
  floatingPanel = phoenix.ui.showFloatingPanel({
    title: "Up Next & Devices",
    width: 320,
    sections: buildControlsSections(),
    onClose: () => {
      floatingPanel = null;
      renderUserPanel();
    },
  });
  renderUserPanel();
}

async function pollPlayer() {
  if (unloaded || polling) return;
  polling = true;
  try {
    const gen = stateGen;
    let res = null;
    let data = null;
    const localRes = await rustifyFetch("GET", "");
    if (gen !== stateGen) return;
    if (localRes.status === 200) {
      const localData = localRes.json();
      if (localData && localData.is_playing) {
        usingRustify = true;
        res = localRes;
        data = localData;
      } else {
        if (Date.now() - lastSpotifyCheckAt >= 10000) {
          lastSpotifyCheckAt = Date.now();
          const prevUsing = usingRustify;
          usingRustify = false;
          const remoteRes = await spotifyFetch("GET", "", { silent: true });
          usingRustify = prevUsing;
          if (gen !== stateGen) return;
          if (remoteRes.status === 200) {
            const remoteData = remoteRes.json();
            if (remoteData && remoteData.is_playing) {
              usingRustify = false;
              res = remoteRes;
              data = remoteData;
            }
          }
        }
        if (!data) {
          usingRustify = true;
          res = localRes;
          data = localData;
        }
      }
    } else {
      usingRustify = false;
      res = await spotifyFetch("GET", "", { silent: true });
      if (gen !== stateGen) return;
      if (res.status === 204) {
        state.isPlaying = false;
        renderUserPanel();
        return;
      }
      if (!res.ok) {
        renderUserPanel();
        return;
      }
      data = res.json();
    }
    const item = data && data.item;
    if (!item || item.type !== "track") {
      state.isPlaying = Boolean(data && data.is_playing);
      renderUserPanel();
      return;
    }

    const prevTrackId = state.track ? state.track.id : "";
    const wasPlaying = state.isPlaying;
    const prevLivePos = prevTrackId ? livePositionMs() : 0;
    const images = item.album && Array.isArray(item.album.images) ? item.album.images : [];
    const art = images[images.length - 1] || images[0] || null;
    state.track = {
      id: String(item.id || ""),
      uri: String(item.uri || ""),
      name: String(item.name || "Unknown"),
      artists: Array.isArray(item.artists) ? item.artists.map((a) => a.name).filter(Boolean).join(", ") : "",
      album: item.album ? String(item.album.name || "") : "",
      albumId: item.album && item.album.id ? String(item.album.id) : "",
      image: art && art.url ? String(art.url) : null,
      durationMs: Number(item.duration_ms || 0),
    };
    const nextIsPlaying = Boolean(data.is_playing);
    state.isPlaying = nextIsPlaying;
    state.shuffle = Boolean(data.shuffle_state);
    state.repeat = data.repeat_state || "off";
    const incomingPos = Number(data.progress_ms || 0);
    const sameTrack = prevTrackId && prevTrackId === state.track.id;
    if (Date.now() - lastSeekAt > 1200) {
      if (sameTrack && wasPlaying && nextIsPlaying) {
        const drift = incomingPos - prevLivePos;
        // Ignore small backward MPRIS jitter so lyrics never bounce back and forth.
        if (drift <= -1800 || drift >= 700) {
          state.positionMs = incomingPos;
          state.positionAt = Date.now();
        }
      } else {
        state.positionMs = incomingPos;
        state.positionAt = Date.now();
      }
    }
    if (data.device) {
      state.device = data.device;
      if (typeof data.device.volume_percent === "number" && Date.now() - lastVolumeChangeAt > 1500) {
        state.volume = data.device.volume_percent;
        lastSentVolume = data.device.volume_percent;
      }
    }
    if (lyricsEnabled && state.track.id && state.track.id !== prevTrackId) {
      void fetchLyricsForTrack(state.track);
    }
    if (state.isPlaying || !state.lastActiveAt) state.lastActiveAt = Date.now();
    renderUserPanel();
    if (floatingPanel) floatingPanel.update({ title: "Up Next & Devices", sections: buildControlsSections() });
  } finally {
    polling = false;
  }
}

function extractSpotifyActivity(activities) {
  if (!Array.isArray(activities)) return null;
  const act = activities.find((a) => a && a.type === 2 && (a.name === "Spotify" || a.id === "spotify:1") && a.sync_id);
  if (!act) return null;
  const ts = act.timestamps || {};
  return {
    syncId: String(act.sync_id),
    title: String(act.details || "Spotify track"),
    artist: String(act.state || ""),
    start: typeof ts.start === "number" ? ts.start : null,
    end: typeof ts.end === "number" ? ts.end : null,
  };
}

function computeActivityPosition(act) {
  if (!settings.syncPositionOnPlay || !act || !act.start) return 0;
  const elapsed = Date.now() - act.start;
  if (elapsed < 0) return 0;
  if (act.end && act.end > act.start) return Math.min(act.end - act.start, elapsed);
  return elapsed;
}

async function syncToActivity(act, { fallbackOpen = false } = {}) {
  const pos = computeActivityPosition(act);
  const res = await playWithFallback({ uris: [`spotify:track:${act.syncId}`] }, { positionMs: pos, silent: fallbackOpen });
  if (!res.ok && fallbackOpen) {
    if (phoenix.ui.openUrl) phoenix.ui.openUrl(`https://open.spotify.com/track/${act.syncId}`);
    toast("Opened track in browser/Spotify (API playback unavailable).");
    return false;
  }
  return res.ok;
}

function stopListenAlong() {
  state.syncingUserId = null;
  state.syncingKey = null;
  renderUserPanel();
  if (floatingPanel) floatingPanel.update({ title: "Up Next & Devices", sections: buildControlsSections() });
  toast("Stopped Listen Along sync");
}

function recordPresence(userId, activities) {
  if (!userId) return;
  const uid = String(userId);
  const act = extractSpotifyActivity(activities);
  if (!act) {
    presences.delete(uid);
    return;
  }
  if (!presences.has(uid) && presences.size >= 200) {
    const oldest = presences.keys().next().value;
    if (oldest !== undefined) presences.delete(oldest);
  }
  presences.set(uid, act);
  if (selfUserId && uid === selfUserId && (!state.track || state.track.id !== act.syncId || !state.isPlaying)) {
    schedulePollSoon(100);
  }
  if (state.syncingUserId === uid) {
    const key = `${act.syncId}:${act.start || 0}`;
    if (key !== state.syncingKey) {
      state.syncingKey = key;
      void syncToActivity(act);
    }
  }
}

function ingestBulkPresences(list) {
  if (!Array.isArray(list)) return;
  for (const p of list) {
    const uid = p && (p.user && p.user.id ? p.user.id : p.user_id);
    if (uid) recordPresence(uid, p.activities);
  }
}

function track(rem) {
  if (typeof rem === "function") removers.push(rem);
}

// Presence hooks
if (phoenix.gateway.ready) {
  track(
    phoenix.on(phoenix.gateway.ready, (ready) => {
      if (ready && ready.user && ready.user.id) selfUserId = String(ready.user.id);
      ingestBulkPresences(ready && ready.presences);
    })
  );
}
const readySup = phoenix.gateway.READY_SUPPLEMENTAL || phoenix.gateway.readySupplemental;
if (readySup) {
  track(
    phoenix.on(readySup, (sup) => {
      if (!sup) return;
      ingestBulkPresences(sup.merged_presences && sup.merged_presences.friends);
      if (Array.isArray(sup.merged_presences && sup.merged_presences.guilds)) {
        for (const g of sup.merged_presences.guilds) ingestBulkPresences(g);
      }
    })
  );
}
const presSig = phoenix.gateway.PRESENCE_UPDATE || phoenix.gateway.presenceUpdate;
if (presSig) {
  track(phoenix.on(presSig, (ev) => ev && recordPresence(ev.user && ev.user.id, ev.activities)));
}
const sessSig = phoenix.gateway.SESSIONS_REPLACE || phoenix.gateway.sessionsReplace;
if (sessSig) {
  track(
    phoenix.on(sessSig, (sessions) => {
      if (!Array.isArray(sessions)) return;
      for (const s of sessions) {
        const act = extractSpotifyActivity(s && s.activities);
        if (act && (!state.track || state.track.id !== act.syncId || !state.isPlaying)) {
          schedulePollSoon(100);
          return;
        }
      }
    })
  );
}

if (phoenix.onAccountSwitch) {
  track(
    phoenix.onAccountSwitch(() => {
      clearAuth();
      presences.clear();
      state.track = null;
      state.device = null;
      state.devices = [];
      state.syncingUserId = null;
      state.syncingKey = null;
      renderUserPanel();
    })
  );
}

// User context menus: Play on My Spotify & Listen Along (Sync)
if (phoenix.ui.addMenuAction) {
  track(
    phoenix.ui.addMenuAction({
      target: "user",
      label: "Play on My Spotify",
      visible: (ctx) => Boolean(ctx && (ctx.userId || ctx.id) && presences.has(String(ctx.userId || ctx.id))),
      onPress: async (ctx) => {
        const act = presences.get(String(ctx.userId || ctx.id));
        if (!act) return;
        const ok = await syncToActivity(act, { fallbackOpen: true });
        if (ok) toast(`Playing: ${act.title}`);
      },
    })
  );
  track(
    phoenix.ui.addMenuAction({
      target: "user",
      label: "Listen Along (Sync)",
      visible: (ctx) => Boolean(ctx && (ctx.userId || ctx.id) && presences.has(String(ctx.userId || ctx.id))),
      onPress: async (ctx) => {
        const uid = String(ctx.userId || ctx.id);
        if (state.syncingUserId === uid) {
          stopListenAlong();
          return;
        }
        const act = presences.get(uid);
        if (!act) return;
        state.syncingUserId = uid;
        state.syncingKey = `${act.syncId}:${act.start || 0}`;
        const ok = await syncToActivity(act, { fallbackOpen: true });
        if (ok) toast(`Syncing with ${act.title}`);
        else {
          state.syncingUserId = null;
          state.syncingKey = null;
        }
        renderUserPanel();
      },
    })
  );
}

// Message context menu: Play Spotify track links on your device
track(
  phoenix.ui.addMessageAction({
    label: "Play on My Spotify",
    visible: (ctx) => Boolean(ctx && ctx.message && ctx.message.content && TRACK_LINK_RE.test(ctx.message.content)),
    onPress: async (ctx) => {
      const m = ctx && ctx.message && ctx.message.content && ctx.message.content.match(TRACK_LINK_RE);
      if (!m) return;
      const trackId = m[1];
      const ok = await syncToActivity({ syncId: trackId, title: "Spotify track", start: null, end: null }, { fallbackOpen: true });
      if (ok) toast("Playing Spotify track");
    },
  })
);

// /spotify command (includes SpotifyShareCommands)
track(
  phoenix.commands.register({
    name: "spotify",
    description: "Control Spotify playback or share your current track/album",
    options: [
      {
        name: "action",
        description: "What to do",
        required: true,
        choices: [
          { name: "Controls (volume & devices)", value: "controls" },
          { name: "Toggle lyrics", value: "toggle-lyrics" },
          { name: "Play", value: "play" },
          { name: "Pause", value: "pause" },
          { name: "Next track", value: "next" },
          { name: "Previous track", value: "prev" },
          { name: "Stop Listen Along", value: "stop-listen" },
          { name: "Share current track", value: "share-track" },
          { name: "Share current album", value: "share-album" },
        ],
      },
    ],
    async execute(_args, ctx) {
      const action = ctx.options && ctx.options.action;
      if (action === "controls") {
        await openControlsPanel();
        return;
      }
      if (action === "toggle-lyrics") {
        await setLyricsEnabled(!lyricsEnabled);
        return;
      }
      if (action === "play") {
        await playWithFallback({});
        return;
      }
      if (action === "pause") {
        await control("PUT", "/pause");
        return;
      }
      if (action === "next") {
        await control("POST", "/next");
        return;
      }
      if (action === "prev") {
        await control("POST", "/previous");
        return;
      }
      if (action === "stop-listen") {
        stopListenAlong();
        return;
      }
      await pollPlayer();
      if (!state.track) {
        ctx.reply("No Spotify track is currently playing.");
        return;
      }
      if (action === "share-track") {
        if (!SPOTIFY_ID_RE.test(state.track.id)) {
          ctx.reply("Local tracks don't have a Spotify link.");
          return;
        }
        return `https://open.spotify.com/track/${state.track.id}`;
      }
      if (action === "share-album") {
        if (!state.track.albumId) {
          ctx.reply("Current track has no album link.");
          return;
        }
        return `https://open.spotify.com/album/${state.track.albumId}`;
      }
    },
  })
);

phoenix.onUnload(() => {
  unloaded = true;
  if (floatingPanel) {
    floatingPanel.close();
    floatingPanel = null;
  }
  if (userPanel) {
    userPanel();
    userPanel = null;
  }
  for (const r of removers) {
    try {
      r();
    } catch (_) {}
  }
});

void (async () => {
  try {
    if (phoenix.storage && phoenix.storage.get) {
      const saved = await phoenix.storage.get("showLyrics");
      if (saved === "true") lyricsEnabled = true;
      else if (saved === "false") lyricsEnabled = false;
    }
  } catch (_) {}
  await phoenix.sleep(2500);
  while (!unloaded) {
    try {
      await pollPlayer();
    } catch (e) {
      phoenix.log.warn("spotify-controls poll:", String(e));
    }
    const waitMs = usingRustify ? (state.isPlaying ? 500 : 2000) : state.isPlaying ? 2000 : state.track ? 4000 : 8000;
    await phoenix.sleep(waitMs);
  }
})();

void (async () => {
  while (!unloaded) {
    const entry = state.track ? lyricsCache.get(state.track.id) : null;
    const fast = Boolean(lyricsEnabled && state.isPlaying && entry && entry.status === "ready");
    await phoenix.sleep(fast ? 300 : 1000);
    if (!unloaded && state.isPlaying && state.track) {
      renderUserPanel(false);
      if (state.track.durationMs > 0 && livePositionMs() >= state.track.durationMs - 200) {
        schedulePollSoon(250);
      }
    }
  }
})();

phoenix.log.info("spotify-controls: loaded");

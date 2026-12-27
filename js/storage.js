const KEYS = {
  addons: "navplay_web_addons_v2",
  legacyAddons: "navvora_addons_v1",
  plugins: "navplay_web_plugins_v2",
  debrid: "navplay_web_debrid_v2",
  watchlist: "navplay_web_watchlist_v2",
  progress: "navplay_web_progress_v2",
  settings: "navplay_web_settings_v2",
  activeStream: "navplay_web_active_playback_v2",
};

const DEFAULT_ADDONS = [
  {
    url: "https://v3-cinemeta.strem.io/manifest.json",
    enabled: true,
    installedAt: Date.now(),
    manifest: {
      id: "com.linvo.cinemeta",
      name: "Cinemeta",
      version: "3.0.13",
      description: "The official Stremio addon for movie and series catalogs & metadata.",
      resources: ["catalog", "meta"],
      types: ["movie", "series"],
      catalogs: [
        { type: "movie", id: "top", name: "Popular Movies" },
        { type: "series", id: "top", name: "Popular Series" },
      ],
    },
  },
];

const DEFAULT_SETTINGS = {
  ottTheme: "navplay",
  colorMode: "amoled",
  accent: "",
  glassBlur: 22,
  tmdbKey: "032bb4acd80291322ea323660fde75bf",
  proxyMode: "auto",
  ffmpegMode: "auto",
  preferredLang: "auto",
  preferredQuality: "1080p",
  preferredAddon: "auto",
};

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

export function getSettings() {
  return { ...DEFAULT_SETTINGS, ...readJson(KEYS.settings, {}) };
}

export function saveSettings(next) {
  const merged = { ...getSettings(), ...next };
  writeJson(KEYS.settings, merged);
  applyThemeSettings(merged);
  return merged;
}

export function applyThemeSettings(settings = getSettings()) {
  const root = document.documentElement;
  root.setAttribute("data-ott", settings.ottTheme || "navplay");
  root.setAttribute("data-mode", settings.colorMode || "amoled");
  root.style.setProperty("--glass-blur", `${Number(settings.glassBlur || 22)}px`);
  if (settings.accent) {
    root.style.setProperty("--accent", settings.accent);
  } else {
    root.style.removeProperty("--accent");
  }
}

export function getAddons() {
  let list = readJson(KEYS.addons, null);
  if (!list) {
    const legacy = readJson(KEYS.legacyAddons, null);
    list = Array.isArray(legacy) && legacy.length ? legacy : DEFAULT_ADDONS;
    writeJson(KEYS.addons, list);
  }
  return Array.isArray(list) ? list : DEFAULT_ADDONS;
}

export function saveAddons(addons) {
  writeJson(KEYS.addons, addons);
  // Keep legacy key in sync for player.html compatibility
  writeJson(KEYS.legacyAddons, addons);
}

export function getPluginRepos() {
  return readJson(KEYS.plugins, []);
}

export function savePluginRepos(repos) {
  writeJson(KEYS.plugins, repos);
}

export function getDebridConfig() {
  return readJson(KEYS.debrid, { provider: "", apiKey: "" });
}

export function saveDebridConfig(cfg) {
  writeJson(KEYS.debrid, cfg);
}

export function getWatchlist() {
  return readJson(KEYS.watchlist, []);
}

export function toggleWatchlistItem(item) {
  const list = getWatchlist();
  const key = `${item.type || "movie"}:${item.id}`;
  const idx = list.findIndex((x) => `${x.type || "movie"}:${x.id}` === key);
  let added = false;
  if (idx >= 0) {
    list.splice(idx, 1);
  } else {
    list.unshift({ ...item, savedAt: Date.now() });
    added = true;
  }
  writeJson(KEYS.watchlist, list);
  return { added, list };
}

export function isInWatchlist(type, id) {
  const key = `${type || "movie"}:${id}`;
  return getWatchlist().some((x) => `${x.type || "movie"}:${x.id}` === key);
}

export function getWatchProgress() {
  return readJson(KEYS.progress, []);
}

export function saveWatchProgress(entry) {
  if (!entry?.id) return;
  const list = getWatchProgress();
  const key = `${entry.type || "movie"}:${entry.id}`;
  const filtered = list.filter((x) => `${x.type || "movie"}:${x.id}` !== key);
  filtered.unshift({ ...entry, updatedAt: Date.now() });
  writeJson(KEYS.progress, filtered.slice(0, 40));
}

export function setPendingPlayback(payload) {
  writeJson(KEYS.activeStream, payload);
}

export function getPendingPlayback() {
  return readJson(KEYS.activeStream, null);
}

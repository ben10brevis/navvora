import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  getAddons,
  saveAddons,
  getPluginRepos,
  savePluginRepos,
  getDebridConfig,
  saveDebridConfig,
  getWatchlist,
  getWatchProgress,
  getSettings,
  saveSettings,
} from "./storage.js";
import { fetchJson, normalizeManifestUrl, installPluginRepository } from "./api.js";

// Same Supabase project as NavPlay Mobile/TV so Google login syncs across devices
export const SUPABASE_URL = "https://pposrzjomkpodoqqlqis.supabase.co";
export const SUPABASE_ANON_KEY = "sb_publishable_00FFwc4-gI7k7jDkHud01g_CgzyeWEw";

const KEY_CLOUD_SYNC_V1 = "navplay_cloud_sync_v1";
const KEY_WEB_SYNC_V1 = "navplay_web_sync_v1";
const KEY_ADDONS_P1 = "navplay_addons_p1";
const KEY_PLUGINS_P1 = "navplay_plugins_p1";
const KEY_SYNC_PREFS = "navplay_web_sync_prefs_v1";

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
});

const DEFAULT_SYNC_PREFS = {
  addonsAndPlugins: true,
  watchlist: true,
  progress: true,
  settings: true,
  debrid: true,
};

export function getSyncPrefs() {
  try {
    return { ...DEFAULT_SYNC_PREFS, ...JSON.parse(localStorage.getItem(KEY_SYNC_PREFS) || "{}") };
  } catch {
    return { ...DEFAULT_SYNC_PREFS };
  }
}

export function saveSyncPrefs(next) {
  const merged = { ...getSyncPrefs(), ...next };
  localStorage.setItem(KEY_SYNC_PREFS, JSON.stringify(merged));
  return merged;
}

let currentUser = null;
let pushTimer = null;
let isApplyingRemote = false;
const listeners = new Set();

export function onAuthOrSyncChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify(statusText = null) {
  for (const fn of listeners) {
    try {
      fn({ user: currentUser, statusText });
    } catch {}
  }
}

export function getCurrentUser() {
  return currentUser;
}

export async function signInWithGoogle() {
  const redirectTo = `${window.location.origin}${window.location.pathname}`;
  const { error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo,
      queryParams: { prompt: "select_account" },
    },
  });
  if (error) throw error;
}

export async function signOutGoogle() {
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
  currentUser = null;
  notify("Signed out");
}

function safeParseJson(val, fallback = null) {
  if (!val) return fallback;
  if (typeof val !== "string") return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

export async function pushToCloud() {
  if (!currentUser || isApplyingRemote) return false;
  const prefs = getSyncPrefs();
  notify("Syncing to cloud…");

  const addons = getAddons();
  const pluginRepos = getPluginRepos();
  const settings = getSettings();
  const debrid = getDebridConfig();
  const watchlist = getWatchlist();
  const progress = getWatchProgress();

  // 1. Cross-platform NavPlay Mobile/TV compatible bundle
  const existingMobile = currentUser.user_metadata?.[KEY_CLOUD_SYNC_V1] || {};
  const mobileBundle = {
    ...existingMobile,
    ...(prefs.addonsAndPlugins
      ? {
          addonUrls: addons.map((a) => a.url),
          addonEnabledStates: Object.fromEntries(addons.map((a) => [a.url, a.enabled !== false])),
        }
      : {}),
    ...(prefs.settings
      ? {
          selectedTheme: settings.ottTheme,
          amoledEnabled: settings.colorMode === "amoled",
        }
      : {}),
  };

  // 2. NavPlay Mobile/TV per-profile metadata keys
  const addonRows = addons.map((a, idx) => ({
    url: a.url,
    name: a.manifest?.name || "",
    enabled: a.enabled !== false,
    sort_order: idx,
  }));
  const pluginRows = pluginRepos.map((r, idx) => ({
    url: r.url,
    name: r.name || "",
    enabled: true,
    sort_order: idx,
  }));

  // 3. Full NavPlay Web bundle (includes JS plugins, Debrid, Web Watchlist, Progress, Settings)
  const existingWeb = currentUser.user_metadata?.[KEY_WEB_SYNC_V1] || {};
  const webBundle = {
    ...existingWeb,
    updatedAt: Date.now(),
    ...(prefs.addonsAndPlugins
      ? {
          addons: addons.map((a) => ({ url: a.url, name: a.manifest?.name || "", enabled: a.enabled !== false })),
          pluginRepos: pluginRepos.map((r) => ({
            url: r.url,
            name: r.name,
            disabledScrapers: (r.scrapers || [])
              .filter((s) => s.enabled === false)
              .map((s) => s.id),
          })),
        }
      : {}),
    ...(prefs.watchlist ? { watchlist } : {}),
    ...(prefs.progress ? { progress } : {}),
    ...(prefs.settings ? { settings } : {}),
    ...(prefs.debrid ? { debrid } : {}),
  };

  const metadataUpdate = {
    [KEY_CLOUD_SYNC_V1]: mobileBundle,
    [KEY_WEB_SYNC_V1]: webBundle,
  };
  if (prefs.addonsAndPlugins) {
    metadataUpdate[KEY_ADDONS_P1] = JSON.stringify(addonRows);
    metadataUpdate[KEY_PLUGINS_P1] = JSON.stringify(pluginRows);
  }

  const { data, error } = await supabase.auth.updateUser({ data: metadataUpdate });

  // Also push to PostgREST RPCs if available (best-effort)
  if (prefs.addonsAndPlugins) {
    supabase.rpc("sync_push_addons", { p_profile_id: 1, p_addons: addonRows }).catch(() => {});
    supabase.rpc("sync_push_plugins", { p_profile_id: 1, p_plugins: pluginRows }).catch(() => {});
  }

  if (error) {
    notify(`Sync error: ${error.message}`);
    return false;
  }
  if (data?.user) currentUser = data.user;
  notify("Synced just now");
  return true;
}

export async function pullFromCloud({ merge = true } = {}) {
  if (!currentUser) return false;
  isApplyingRemote = true;
  notify("Restoring from cloud…");

  try {
    const { data, error } = await supabase.auth.getUser();
    if (!error && data?.user) currentUser = data.user;

    const meta = currentUser?.user_metadata || {};
    const webBundle = meta[KEY_WEB_SYNC_V1] || null;
    const mobileBundle = meta[KEY_CLOUD_SYNC_V1] || null;
    const prefs = getSyncPrefs();

    if (prefs.addonsAndPlugins) {
      // --- 1. Gather Addons from RPC + navplay_addons_p1 + webBundle + mobileBundle ---
      const collectedAddons = new Map();
      const addCandidateAddon = (urlRaw, name = "", enabled = true) => {
        try {
          const url = normalizeManifestUrl(urlRaw);
          if (!collectedAddons.has(url)) {
            collectedAddons.set(url, { url, name, enabled: enabled !== false });
          }
        } catch {}
      };

      try {
        const { data: rpcAddons } = await supabase.rpc("sync_pull_addons", { p_profile_id: 1 });
        if (Array.isArray(rpcAddons)) {
          rpcAddons.forEach((r) => addCandidateAddon(r.url, r.name, r.enabled));
        }
      } catch {}

      const metaAddonsP1 = safeParseJson(meta[KEY_ADDONS_P1], []);
      if (Array.isArray(metaAddonsP1)) {
        metaAddonsP1.forEach((r) => addCandidateAddon(r.url, r.name, r.enabled));
      }

      if (Array.isArray(webBundle?.addons)) {
        webBundle.addons.forEach((r) => addCandidateAddon(r.url, r.name, r.enabled));
      }

      if (Array.isArray(mobileBundle?.addonUrls)) {
        mobileBundle.addonUrls.forEach((u) =>
          addCandidateAddon(u, "", mobileBundle?.addonEnabledStates?.[u] !== false)
        );
      }

      if (collectedAddons.size > 0) {
        const localAddons = merge ? getAddons() : [];
        const byUrl = new Map(localAddons.map((a) => [a.url, a]));

        await Promise.all(
          [...collectedAddons.values()].map(async (entry) => {
            if (byUrl.has(entry.url)) {
              byUrl.get(entry.url).enabled = entry.enabled;
              return;
            }
            let manifest = null;
            try {
              manifest = await fetchJson(entry.url);
            } catch {
              const host = (() => {
                try {
                  return new URL(entry.url).hostname;
                } catch {
                  return "Addon";
                }
              })();
              manifest = {
                id: entry.url,
                name: entry.name || host,
                version: "?",
                description: "Synced addon (manifest fetch pending)",
                resources: ["stream", "catalog", "meta"],
                types: ["movie", "series"],
              };
            }
            byUrl.set(entry.url, {
              url: entry.url,
              manifest,
              enabled: entry.enabled,
              installedAt: Date.now(),
            });
          })
        );
        saveAddons([...byUrl.values()]);
      }

      // --- 2. Gather JS Plugin Repositories from RPC + navplay_plugins_p1 + webBundle ---
      const collectedRepos = new Map();
      const addCandidateRepo = (urlRaw, name = "", disabledScrapers = []) => {
        try {
          const url = new URL(String(urlRaw || "").trim()).href;
          if (!collectedRepos.has(url)) {
            collectedRepos.set(url, { url, name, disabledScrapers });
          }
        } catch {}
      };

      try {
        const { data: rpcPlugins } = await supabase.rpc("sync_pull_plugins", { p_profile_id: 1 });
        if (Array.isArray(rpcPlugins)) {
          rpcPlugins.forEach((r) => addCandidateRepo(r.url, r.name));
        }
      } catch {}

      const metaPluginsP1 = safeParseJson(meta[KEY_PLUGINS_P1], []);
      if (Array.isArray(metaPluginsP1)) {
        metaPluginsP1.forEach((r) => addCandidateRepo(r.url, r.name));
      }

      if (Array.isArray(webBundle?.pluginRepos)) {
        webBundle.pluginRepos.forEach((r) => addCandidateRepo(r.url, r.name, r.disabledScrapers || []));
      }

      if (collectedRepos.size > 0) {
        const localRepos = merge ? getPluginRepos() : [];
        const byRepoUrl = new Map(localRepos.map((r) => [r.url, r]));

        await Promise.all(
          [...collectedRepos.values()].map(async (remoteRepo) => {
            if (byRepoUrl.has(remoteRepo.url)) return;
            try {
              const installed = await installPluginRepository(remoteRepo.url);
              const disabledSet = new Set(remoteRepo.disabledScrapers || []);
              installed.scrapers = (installed.scrapers || []).map((s) => ({
                ...s,
                enabled: !disabledSet.has(s.id),
              }));
              byRepoUrl.set(remoteRepo.url, installed);
            } catch {
              byRepoUrl.set(remoteRepo.url, {
                url: remoteRepo.url,
                name: remoteRepo.name || "Synced Plugin Repo",
                version: "?",
                description: "Synced repository (manifest fetch pending)",
                scrapers: [],
              });
            }
          })
        );
        savePluginRepos([...byRepoUrl.values()]);
      }
    }

    // Restore Watchlist
    if (prefs.watchlist && Array.isArray(webBundle?.watchlist)) {
      if (merge) {
        const local = getWatchlist();
        const merged = new Map();
        for (const item of [...webBundle.watchlist, ...local]) {
          merged.set(`${item.type || "movie"}:${item.id}`, item);
        }
        localStorage.setItem("navplay_web_watchlist_v2", JSON.stringify([...merged.values()]));
      } else {
        localStorage.setItem("navplay_web_watchlist_v2", JSON.stringify(webBundle.watchlist));
      }
    }

    // Restore Continue Watching Progress
    if (prefs.progress && Array.isArray(webBundle?.progress)) {
      if (merge) {
        const local = getWatchProgress();
        const merged = new Map();
        for (const item of [...webBundle.progress, ...local]) {
          const key = `${item.type || "movie"}:${item.id}`;
          const prev = merged.get(key);
          if (!prev || (item.updatedAt || 0) > (prev.updatedAt || 0)) {
            merged.set(key, item);
          }
        }
        localStorage.setItem("navplay_web_progress_v2", JSON.stringify([...merged.values()].slice(0, 40)));
      } else {
        localStorage.setItem("navplay_web_progress_v2", JSON.stringify(webBundle.progress));
      }
    }

    // Restore Settings
    if (prefs.settings) {
      if (webBundle?.settings) {
        saveSettings(webBundle.settings);
      } else if (mobileBundle?.selectedTheme || typeof mobileBundle?.amoledEnabled === "boolean") {
        saveSettings({
          ...(mobileBundle.selectedTheme ? { ottTheme: mobileBundle.selectedTheme.toLowerCase() } : {}),
          ...(typeof mobileBundle.amoledEnabled === "boolean"
            ? { colorMode: mobileBundle.amoledEnabled ? "amoled" : "dark" }
            : {}),
        });
      }
    }

    // Restore Debrid
    if (prefs.debrid && webBundle?.debrid?.apiKey) {
      saveDebridConfig(webBundle.debrid);
    }

    notify("Synced just now");
    return true;
  } catch (err) {
    notify(`Restore error: ${err?.message || "failed"}`);
    return false;
  } finally {
    isApplyingRemote = false;
  }
}

export function scheduleCloudPush() {
  if (!currentUser || isApplyingRemote) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushToCloud();
  }, 1800);
}

export async function syncNow() {
  if (!currentUser) return false;
  await pullFromCloud({ merge: true });
  return pushToCloud();
}

export async function initAuthAndSync() {
  const { data } = await supabase.auth.getSession();
  currentUser = data?.session?.user || null;

  if (currentUser) {
    await pullFromCloud({ merge: true });
    notify("Synced just now");
  } else {
    notify("Not signed in");
  }

  supabase.auth.onAuthStateChange(async (_event, session) => {
    const prevId = currentUser?.id || null;
    currentUser = session?.user || null;
    if (currentUser && currentUser.id !== prevId) {
      await pullFromCloud({ merge: true });
      await pushToCloud();
    } else if (!currentUser) {
      notify("Not signed in");
    }
  });

  return currentUser;
}

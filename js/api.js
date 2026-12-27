import { getSettings } from "./storage.js";

let backendStatus = { checked: false, ok: false, ffmpeg: false, streamProxy: false };

export async function checkBackendHealth() {
  try {
    const res = await fetch("/api/health", { cache: "no-store" });
    if (!res.ok) throw new Error("Backend unavailable");
    const data = await res.json();
    backendStatus = {
      checked: true,
      ok: Boolean(data.ok),
      ffmpeg: Boolean(data.ffmpeg),
      streamProxy: Boolean(data.streamProxy),
    };
  } catch {
    backendStatus = { checked: true, ok: false, ffmpeg: false, streamProxy: false };
  }
  return backendStatus;
}

export function getBackendStatus() {
  return backendStatus;
}

export function normalizeManifestUrl(input) {
  const url = new URL(String(input || "").trim());
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("URL must start with http:// or https://");
  }
  if (!/manifest\.json(?:$|\?)/i.test(url.href)) {
    url.pathname = url.pathname.replace(/\/$/, "") + "/manifest.json";
  }
  return url.href;
}

export function addonEndpoint(baseUrl, kind, type, id, extra = {}) {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/manifest\.json$/i, "").replace(/\/$/, "");
  url.pathname = `${path}/${kind}/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`;
  for (const [k, v] of Object.entries(extra)) {
    if (v !== "" && v != null) url.searchParams.set(k, String(v));
  }
  return url.href;
}

export async function fetchJson(url, customHeaders = null, timeoutMs = 8000) {
  const settings = getSettings();
  const useProxy = backendStatus.ok && settings.proxyMode !== "off";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (useProxy && settings.proxyMode === "always") {
      const proxyUrl = buildProxyUrl(url, customHeaders);
      const res = await fetch(proxyUrl, { cache: "no-store", signal: controller.signal });
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      return await res.json();
    }

    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json", ...(customHeaders || {}) },
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (useProxy && !controller.signal.aborted) {
        const proxyUrl = buildProxyUrl(url, customHeaders);
        const res = await fetch(proxyUrl, { cache: "no-store", signal: controller.signal });
        if (!res.ok) throw new Error(`Proxy request failed (${res.status})`);
        return await res.json();
      }
      throw err;
    }
  } finally {
    clearTimeout(timer);
  }
}

export function buildProxyUrl(url, headers = null, extra = {}) {
  const params = new URLSearchParams({ url });
  if (headers && Object.keys(headers).length) {
    params.set("headers", JSON.stringify(headers));
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v != null) params.set(k, String(v));
  }
  return `/api/proxy?${params.toString()}`;
}

export function buildStreamProxyUrl(url, headers = null, mode = "auto") {
  const params = new URLSearchParams({ url, mode });
  if (headers && Object.keys(headers).length) {
    params.set("headers", JSON.stringify(headers));
  }
  return `/api/stream?${params.toString()}`;
}

export function buildSubtitleUrl(url) {
  if (!url) return "";
  if (backendStatus.ok) {
    return buildProxyUrl(url, null, { sub: "1" });
  }
  return url;
}

export function addonHasResource(addon, resourceName) {
  return (addon.manifest?.resources || []).some(
    (r) => (typeof r === "string" ? r : r.name) === resourceName
  );
}

export function normalizeStreamItem(stream, sourceName, sourceType = "addon") {
  const hints = stream.behaviorHints || {};
  const headers = hints.proxyHeaders?.request || hints.headers || stream.headers || {};
  const raw = [
    stream.name,
    stream.title,
    stream.description,
    stream.filename,
    hints.filename,
    hints.bingeGroup,
  ]
    .filter(Boolean)
    .join(" ");

  const quality =
    (raw.match(/\b(2160p|4k|uhd|1080p|720p|576p|480p|360p)\b/i) || [])[0]?.toUpperCase() ||
    stream.quality ||
    "";
  const size = (raw.match(/\b\d+(?:\.\d+)?\s?(?:gb|mb)\b/i) || [])[0] || stream.size || "";
  const codec =
    (raw.match(/\b(x265|h265|hevc|x264|h264|av1|10bit|hdr10\+?|dolby vision|dv|ac3|eac3|dts)\b/i) || [])[0] ||
    "";

  return {
    ...stream,
    sourceName,
    sourceType,
    name: stream.name || stream.title || sourceName || "Stream",
    description: stream.description || stream.title || hints.filename || "",
    url: stream.url || "",
    externalUrl: stream.externalUrl || "",
    infoHash: stream.infoHash || "",
    fileIdx: stream.fileIdx,
    ytId: stream.ytId || "",
    headers,
    subtitles: Array.isArray(stream.subtitles) ? stream.subtitles : [],
    quality,
    size,
    codec,
  };
}

export async function fetchAddonStreams(addons, type, id, onBatch = null, tmdbId = "", season = 1, episode = 1) {
  const enabled = addons.filter((a) => a.enabled !== false && addonHasResource(a, "stream"));
  const results = await Promise.all(
    enabled.map(async (addon) => {
      try {
        const streamRes = (addon.manifest?.resources || []).find(
          (r) => (typeof r === "string" ? r : r.name) === "stream"
        );
        const prefixes =
          (typeof streamRes === "object" && Array.isArray(streamRes.idPrefixes) && streamRes.idPrefixes.length
            ? streamRes.idPrefixes
            : addon.manifest?.idPrefixes) || [];

        let targetId = id;
        if (tmdbId && prefixes.some((p) => p === "tmdb:" || p === "tmdb")) {
          targetId = type === "series" ? `tmdb:${tmdbId}:${season}:${episode}` : `tmdb:${tmdbId}`;
        }
        if (!targetId) return [];

        const endpoint = addonEndpoint(addon.url, "stream", type, targetId);
        const data = await fetchJson(endpoint, null, 7000);
        const items = (data.streams || []).map((s) =>
          normalizeStreamItem(s, addon.manifest?.name || "Addon", "addon")
        );
        if (items.length && onBatch) onBatch(items);
        return items;
      } catch {
        return [];
      }
    })
  );
  return results.flat();
}

export async function installPluginRepository(rawUrl) {
  const url = new URL(String(rawUrl || "").trim());
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Plugin repository URL must be HTTP or HTTPS.");
  }

  // Support direct .js single plugin URL or manifest.json / repo.json
  if (/\.js(?:$|\?)/i.test(url.pathname)) {
    const filename = url.pathname.split("/").pop() || "plugin.js";
    const id = filename.replace(/\.js$/i, "");
    return {
      url: url.href,
      name: id,
      version: "1.0.0",
      description: "Direct JS Scraper Plugin",
      scrapers: [
        {
          id,
          name: id,
          version: "1.0.0",
          filename,
          sourceUrl: url.href,
          supportedTypes: ["movie", "tv"],
          enabled: true,
        },
      ],
    };
  }

  const manifest = await fetchJson(url.href);
  const scrapersRaw = Array.isArray(manifest.scrapers)
    ? manifest.scrapers
    : Array.isArray(manifest.plugins)
    ? manifest.plugins
    : [];

  if (!scrapersRaw.length) {
    throw new Error("Repository manifest contains no scrapers.");
  }

  const scrapers = scrapersRaw.map((s) => {
    const fileUrl = s.sourceUrl || (s.filename ? new URL(s.filename, url.href).href : "");
    return {
      id: s.id || s.name,
      name: s.name || s.id,
      description: s.description || "",
      version: s.version || "1.0.0",
      filename: s.filename || "",
      sourceUrl: fileUrl,
      supportedTypes: s.supportedTypes || ["movie", "tv"],
      enabled: s.enabled !== false,
      logo: s.logo || null,
    };
  });

  return {
    url: url.href,
    name: manifest.name || "Plugin Repository",
    version: manifest.version || "1.0.0",
    description: manifest.description || "",
    scrapers,
  };
}

export async function runPluginScrapers(repos, tmdbId, mediaType, season = null, episode = null, onBatch = null) {
  if (!backendStatus.ok || !tmdbId) return [];
  const normalizedType = mediaType === "series" ? "tv" : mediaType;
  const tasks = [];

  for (const repo of repos) {
    for (const scraper of repo.scrapers || []) {
      if (scraper.enabled === false || !scraper.sourceUrl) continue;
      const types = (scraper.supportedTypes || ["movie", "tv"]).map((t) =>
        t === "series" ? "tv" : t.toLowerCase()
      );
      if (!types.includes(normalizedType)) continue;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 9000);

      tasks.push(
        fetch("/api/plugins/run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            url: scraper.sourceUrl,
            tmdbId: String(tmdbId),
            mediaType: normalizedType,
            season,
            episode,
          }),
        })
          .then((r) => r.json())
          .then((data) => {
            const items =
              data.ok && Array.isArray(data.streams)
                ? data.streams.map((s) => normalizeStreamItem(s, scraper.name, "plugin"))
                : [];
            if (items.length && onBatch) onBatch(items);
            return items;
          })
          .catch(() => [])
          .finally(() => clearTimeout(timer))
      );
    }
  }

  const settled = await Promise.all(tasks);
  return settled.flat();
}

export async function resolveDebridStream(debridCfg, stream) {
  if (!debridCfg?.provider || !debridCfg?.apiKey) {
    throw new Error("Configure a Debrid provider in Addons & Plugins first.");
  }
  const res = await fetch("/api/debrid/resolve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: debridCfg.provider,
      apiKey: debridCfg.apiKey,
      infoHash: stream.infoHash,
      fileIdx: stream.fileIdx,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.ok || !data.url) {
    throw new Error(data.error || "Debrid could not resolve this stream.");
  }
  return data;
}

// TMDB API Helpers
export async function tmdbFetch(path, params = {}) {
  const { tmdbKey } = getSettings();
  const url = new URL(`https://api.themoviedb.org/3${path}`);
  url.searchParams.set("api_key", tmdbKey);
  for (const [k, v] of Object.entries(params)) {
    if (v != null && v !== "") url.searchParams.set(k, String(v));
  }
  return fetchJson(url.href);
}

export const TMDB_IMG = {
  poster: (p) => (p ? `https://image.tmdb.org/t/p/w500${p}` : ""),
  backdrop: (p) => (p ? `https://image.tmdb.org/t/p/w1280${p}` : ""),
};

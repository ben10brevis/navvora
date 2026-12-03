const STORAGE_KEY = "navvora_addons_v1";
export const readAddons = () => { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]"); } catch { return []; } };
export const writeAddons = items => localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
export const safeText = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
export function manifestUrl(input) {
  const url = new URL(String(input || "").trim());
  if (!["https:", "http:"].includes(url.protocol)) throw new Error("Addon URL must use HTTP or HTTPS.");
  if (!/manifest\.json(?:$|\?)/i.test(url.href)) url.pathname = url.pathname.replace(/\/$/, "") + "/manifest.json";
  return url.href;
}
export async function getJson(url) {
  const response = await fetch(url, { headers: { Accept: "application/json" }, cache: "no-store" });
  if (!response.ok) throw new Error("Request failed (" + response.status + ")");
  return response.json();
}
export function addonEndpoint(base, kind, type, id, extra = {}) {
  const url = new URL(base);
  const path = url.pathname.replace(/manifest\.json$/i, "").replace(/\/$/, "");
  url.pathname = path + "/" + kind + "/" + encodeURIComponent(type) + "/" + encodeURIComponent(id) + ".json";
  url.search = "";
  Object.entries(extra).forEach(([key, value]) => { if (value !== "" && value != null) url.searchParams.set(key, value); });
  return url.href;
}
export function normalizeStream(stream, addon) {
  const behavior = stream.behaviorHints || {};
  return {
    ...stream,
    addonName: addon.name || addon.id,
    addonUrl: addon.transportUrl,
    name: stream.name || stream.title || addon.name || "Stream",
    url: stream.url || stream.externalUrl || "",
    infoHash: stream.infoHash || "",
    filename: stream.filename || "",
    subtitles: Array.isArray(stream.subtitles) ? stream.subtitles : [],
    headers: behavior.headers || stream.headers || {},
    notWebPlayable: !stream.url && !stream.ytId && !stream.externalUrl
  };
}
export function playableUrl(stream) {
  return stream.url || stream.externalUrl || "";
}

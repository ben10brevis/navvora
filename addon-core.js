import { fetchJson, normalizeManifestUrl, addonEndpoint, normalizeStreamItem } from "./js/api.js";
import { getAddons, saveAddons } from "./js/storage.js";

export const readAddons = getAddons;
export const writeAddons = saveAddons;
export const safeText = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const manifestUrl = normalizeManifestUrl;
export const getJson = fetchJson;
export { addonEndpoint };
export function normalizeStream(stream, addon) {
  return normalizeStreamItem(stream, addon.name || addon.id, "addon");
}
export function playableUrl(stream) {
  return stream.url || stream.externalUrl || "";
}

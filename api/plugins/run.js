import vm from "node:vm";
import * as cheerio from "cheerio";
import CryptoJS from "crypto-js";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

  try {
    let { code, url, tmdbId, mediaType = "movie", season = null, episode = null, settings = {} } = req.body || {};

    if (!code && url) {
      const target = new URL(String(url).trim());
      const r = await fetch(target.href, { headers: { "User-Agent": DEFAULT_UA } });
      if (!r.ok) throw new Error(`Failed to fetch plugin (${r.status})`);
      code = await r.text();
    }
    if (!code || typeof code !== "string") {
      return res.status(400).json({ ok: false, error: "Plugin code or url is required." });
    }

    const moduleObj = { exports: {} };
    const sandbox = {
      module: moduleObj,
      exports: moduleObj.exports,
      console: { log: () => {}, warn: () => {}, error: () => {} },
      fetch: async (input, init = {}) =>
        fetch(input, { ...init, headers: { "User-Agent": DEFAULT_UA, ...(init.headers || {}) } }),
      cheerio,
      CryptoJS,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      atob: (s) => Buffer.from(String(s), "base64").toString("binary"),
      btoa: (s) => Buffer.from(String(s), "binary").toString("base64"),
      setTimeout,
      clearTimeout,
      Promise,
      JSON,
      Math,
      Date,
      RegExp,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Error,
      Map,
      Set,
      getPluginSettings: () => settings || {},
      require: (pkg) => {
        if (pkg === "cheerio") return cheerio;
        if (pkg === "crypto-js") return CryptoJS;
        throw new Error(`Module '${pkg}' not available`);
      },
    };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;

    const context = vm.createContext(sandbox);
    new vm.Script(code, { filename: "navplay-plugin.js" }).runInContext(context, { timeout: 5000 });

    const fn =
      moduleObj.exports?.getStreams ||
      moduleObj.exports?.default?.getStreams ||
      (typeof moduleObj.exports === "function" ? moduleObj.exports : null) ||
      sandbox.getStreams;

    if (typeof fn !== "function") {
      return res.status(400).json({ ok: false, error: "Plugin does not export getStreams()." });
    }

    const rawStreams = await Promise.race([
      Promise.resolve(fn(String(tmdbId || ""), String(mediaType || "movie"), season ?? undefined, episode ?? undefined)),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Plugin execution timed out")), 20000)),
    ]);

    const streams = (Array.isArray(rawStreams) ? rawStreams : [])
      .filter((s) => s && (s.url || s.link))
      .map((s) => ({
        name: s.name || s.title || s.server || "Plugin Stream",
        title: s.title || s.name || s.quality || "Stream",
        url: s.url || s.link,
        quality: s.quality || "",
        size: s.size || "",
        language: s.language || "",
        headers: s.headers || {},
        subtitles: Array.isArray(s.subtitles) ? s.subtitles : [],
        type: s.type || "",
      }));

    return res.status(200).json({ ok: true, streams });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || "Plugin execution failed" });
  }
}

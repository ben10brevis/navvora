import express from "express";
import cors from "cors";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import * as cheerio from "cheerio";
import CryptoJS from "crypto-js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function hasFfmpeg() {
  try {
    const res = spawnSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 3000 });
    return res.status === 0;
  } catch {
    return false;
  }
}

const FFMPEG_AVAILABLE = hasFfmpeg();

const app = express();
app.use(cors({ origin: "*", exposedHeaders: ["Accept-Ranges", "Content-Length", "Content-Range", "Content-Type"] }));
app.use(express.json({ limit: "4mb" }));

// Serve static files from repo root
app.use(express.static(__dirname, { extensions: ["html"] }));

function parseTargetUrl(raw) {
  const url = new URL(String(raw || "").trim());
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Only HTTP/HTTPS URLs are supported.");
  }
  return url;
}

function parseCustomHeaders(raw) {
  if (!raw) return {};
  try {
    const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string" && !/[\r\n]/.test(v)) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function srtToVtt(srtText) {
  const cleaned = String(srtText || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
  return "WEBVTT\n\n" + cleaned;
}

function rewriteM3u8(playlistText, baseUrl, encodedHeaders) {
  const headerParam = encodedHeaders ? `&headers=${encodeURIComponent(encodedHeaders)}` : "";
  return playlistText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        // Rewrite URI="..." attributes inside tags like #EXT-X-KEY or #EXT-X-MEDIA
        return line.replace(/URI="([^"]+)"/g, (_, uri) => {
          try {
            const abs = new URL(uri, baseUrl).href;
            const endpoint = /\.m3u8(?:$|\?)/i.test(abs) ? "/api/proxy" : "/api/stream";
            return `URI="${endpoint}?url=${encodeURIComponent(abs)}${headerParam}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
      }
      try {
        const abs = new URL(trimmed, baseUrl).href;
        const endpoint = /\.m3u8(?:$|\?)/i.test(abs) ? "/api/proxy" : "/api/stream";
        return `${endpoint}?url=${encodeURIComponent(abs)}${headerParam}`;
      } catch {
        return line;
      }
    })
    .join("\n");
}

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    name: "NavPlay Web",
    version: "2.0.0",
    ffmpeg: FFMPEG_AVAILABLE,
    streamProxy: true,
  });
});

// Universal CORS proxy for Stremio addons, plugin manifests, subtitles (.srt -> .vtt), and HLS playlists
app.get("/api/proxy", async (req, res) => {
  try {
    const target = parseTargetUrl(req.query.url);
    const customHeaders = {
      "User-Agent": DEFAULT_UA,
      ...parseCustomHeaders(req.query.headers || req.headers["x-navplay-headers"]),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    const upstream = await fetch(target.href, {
      headers: customHeaders,
      redirect: "follow",
      signal: controller.signal,
    });
    clearTimeout(timer);

    const contentType = upstream.headers.get("content-type") || "";
    const status = upstream.status;

    // Handle SRT -> WebVTT conversion automatically
    const isSrt =
      /\.srt(?:$|\?)/i.test(target.href) ||
      contentType.includes("x-subrip") ||
      contentType.includes("application/octet-stream") && req.query.sub === "1";

    if (isSrt) {
      const text = await upstream.text();
      res.status(status).set({
        "Content-Type": "text/vtt; charset=utf-8",
        "Cache-Control": "no-store",
      });
      return res.send(srtToVtt(text));
    }

    // Handle M3U8 playlist rewriting so segments also bypass CORS & keep headers
    const isM3u8 =
      /\.m3u8(?:$|\?)/i.test(target.href) ||
      contentType.includes("mpegurl") ||
      contentType.includes("m3u8");

    if (isM3u8) {
      const text = await upstream.text();
      const rawHeaders = req.query.headers ? String(req.query.headers) : "";
      res.status(status).set({
        "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
        "Cache-Control": "no-store",
      });
      return res.send(rewriteM3u8(text, upstream.url || target.href, rawHeaders));
    }

    const buf = Buffer.from(await upstream.arrayBuffer());
    // Auto-detect SRT even if URL lacked .srt extension
    if (req.query.sub === "1" && !buf.toString("utf8", 0, 16).startsWith("WEBVTT")) {
      res.status(status).set("Content-Type", "text/vtt; charset=utf-8");
      return res.send(srtToVtt(buf.toString("utf8")));
    }

    if (contentType) res.set("Content-Type", contentType);
    res.set("Cache-Control", "no-store");
    res.status(status).send(buf);
  } catch (err) {
    res.status(502).json({ error: err?.message || "Proxy request failed" });
  }
});

// Media stream proxy with Range support + optional FFmpeg remux/transcode for MKV/AC3/DTS/HEVC
app.get("/api/stream", async (req, res) => {
  try {
    const target = parseTargetUrl(req.query.url);
    const mode = String(req.query.mode || "auto").toLowerCase();
    const customHeaders = {
      "User-Agent": DEFAULT_UA,
      ...parseCustomHeaders(req.query.headers || req.headers["x-navplay-headers"]),
    };

    const ext = target.pathname.split(".").pop()?.toLowerCase() || "";
    const needsFfmpeg =
      FFMPEG_AVAILABLE &&
      (mode === "remux" ||
        mode === "transcode" ||
        (mode === "auto" && ["mkv", "avi", "flv", "wmv", "ts"].includes(ext)));

    if (needsFfmpeg) {
      const headerArgs = [];
      const headerLines = Object.entries(customHeaders)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\r\n");
      if (headerLines) {
        headerArgs.push("-headers", headerLines + "\r\n");
      }

      const vCodec = mode === "transcode" ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "22"] : ["-c:v", "copy"];
      const args = [
        "-hide_banner",
        "-loglevel",
        "error",
        ...headerArgs,
        "-reconnect",
        "1",
        "-reconnect_streamed",
        "1",
        "-reconnect_delay_max",
        "5",
        "-i",
        target.href,
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        ...vCodec,
        "-c:a",
        "aac",
        "-ac",
        "2",
        "-b:a",
        "192k",
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        "-f",
        "mp4",
        "pipe:1",
      ];

      res.setHeader("Content-Type", "video/mp4");
      res.setHeader("Cache-Control", "no-store");

      const ff = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      ff.stderr.on("data", (d) => {
        stderr += d.toString();
      });
      ff.stdout.pipe(res);

      req.on("close", () => {
        if (!ff.killed) ff.kill("SIGKILL");
      });
      ff.on("error", (e) => {
        if (!res.headersSent) res.status(502).json({ error: e.message });
      });
      ff.on("close", (code) => {
        if (code !== 0 && !res.headersSent) {
          res.status(502).json({ error: stderr || `ffmpeg exited with code ${code}` });
        }
      });
      return;
    }

    // Standard HTTP Range-capable stream proxy
    const forwardHeaders = { ...customHeaders };
    for (const h of ["range", "if-range", "if-none-match", "if-modified-since"]) {
      if (req.headers[h]) forwardHeaders[h] = req.headers[h];
    }

    const upstream = await fetch(target.href, {
      headers: forwardHeaders,
      redirect: "follow",
    });

    res.status(upstream.status);
    for (const h of [
      "accept-ranges",
      "content-length",
      "content-range",
      "content-type",
      "etag",
      "last-modified",
    ]) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }
    res.setHeader("Cache-Control", "no-store");

    if (!upstream.body) return res.end();
    const reader = upstream.body.getReader();
    req.on("close", () => {
      reader.cancel().catch(() => {});
    });
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) {
        await new Promise((resolve) => res.once("drain", resolve));
      }
    }
    res.end();
  } catch (err) {
    if (!res.headersSent) {
      res.status(502).json({ error: err?.message || "Stream proxy failed" });
    }
  }
});

// Nuvio / NavPlay JS Plugin sandbox runner
app.post("/api/plugins/run", async (req, res) => {
  try {
    let { code, url, tmdbId, mediaType = "movie", season = null, episode = null, settings = {} } = req.body || {};

    if (!code && url) {
      const target = parseTargetUrl(url);
      const r = await fetch(target.href, { headers: { "User-Agent": DEFAULT_UA } });
      if (!r.ok) throw new Error(`Failed to fetch plugin (${r.status})`);
      code = await r.text();
    }

    if (!code || typeof code !== "string") {
      return res.status(400).json({ ok: false, error: "Plugin code or url is required." });
    }

    const logs = [];
    const moduleObj = { exports: {} };
    const sandbox = {
      module: moduleObj,
      exports: moduleObj.exports,
      console: {
        log: (...a) => logs.push(a.map(String).join(" ")),
        warn: (...a) => logs.push(a.map(String).join(" ")),
        error: (...a) => logs.push(a.map(String).join(" ")),
      },
      fetch: async (input, init = {}) => {
        const headers = {
          "User-Agent": DEFAULT_UA,
          ...(init.headers || {}),
        };
        return fetch(input, { ...init, headers });
      },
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
        throw new Error(`Module '${pkg}' is not available in plugin sandbox`);
      },
    };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;

    const context = vm.createContext(sandbox);
    const script = new vm.Script(code, { filename: "navplay-plugin.js" });
    script.runInContext(context, { timeout: 5000 });

    const fn =
      moduleObj.exports?.getStreams ||
      moduleObj.exports?.default?.getStreams ||
      (typeof moduleObj.exports === "function" ? moduleObj.exports : null) ||
      sandbox.getStreams;

    if (typeof fn !== "function") {
      return res.status(400).json({ ok: false, error: "Plugin does not export getStreams()." });
    }

    const resultPromise = Promise.resolve(
      fn(String(tmdbId || ""), String(mediaType || "movie"), season ?? undefined, episode ?? undefined)
    );
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Plugin execution timed out (25s)")), 25000)
    );

    const rawStreams = await Promise.race([resultPromise, timeoutPromise]);
    const list = Array.isArray(rawStreams) ? rawStreams : [];

    const streams = list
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

    res.json({ ok: true, streams, logs });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || "Plugin execution failed" });
  }
});

// Debrid resolver (Real-Debrid, TorBox, AllDebrid, Premiumize)
app.post("/api/debrid/resolve", async (req, res) => {
  try {
    const { provider, apiKey, infoHash, magnet, fileIdx } = req.body || {};
    if (!provider || !apiKey) {
      return res.status(400).json({ ok: false, error: "Provider and API key are required." });
    }
    const hash = String(infoHash || "").trim().toLowerCase();
    const magnetUri = magnet || (hash ? `magnet:?xt=urn:btih:${hash}` : "");
    if (!magnetUri) {
      return res.status(400).json({ ok: false, error: "infoHash or magnet is required." });
    }

    if (provider === "realdebrid") {
      const auth = { Authorization: `Bearer ${apiKey}` };
      const addRes = await fetch("https://api.real-debrid.com/rest/1.0/torrents/addMagnet", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ magnet: magnetUri }),
      });
      const added = await addRes.json();
      if (!addRes.ok || !added.id) throw new Error(added.error || "Real-Debrid addMagnet failed");

      const infoRes = await fetch(`https://api.real-debrid.com/rest/1.0/torrents/info/${added.id}`, { headers: auth });
      const info = await infoRes.json();
      const files = (info.files || []).filter((f) => /\.(mp4|mkv|avi|webm|mov|m4v)$/i.test(f.path || ""));
      const targetFile =
        (Number.isInteger(fileIdx) && info.files?.find((f) => f.id === fileIdx + 1)) ||
        files.sort((a, b) => (b.bytes || 0) - (a.bytes || 0))[0] ||
        info.files?.[0];

      if (targetFile) {
        await fetch(`https://api.real-debrid.com/rest/1.0/torrents/selectFiles/${added.id}`, {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ files: String(targetFile.id) }),
        });
      }

      const updatedRes = await fetch(`https://api.real-debrid.com/rest/1.0/torrents/info/${added.id}`, { headers: auth });
      const updated = await updatedRes.json();
      const link = updated.links?.[0];
      if (!link) throw new Error("Torrent is not cached on Real-Debrid yet.");

      const unrestrictRes = await fetch("https://api.real-debrid.com/rest/1.0/unrestrict/link", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ link }),
      });
      const unrestricted = await unrestrictRes.json();
      if (!unrestrictRes.ok || !unrestricted.download) throw new Error(unrestricted.error || "Unrestrict failed");

      return res.json({ ok: true, url: unrestricted.download, filename: unrestricted.filename });
    }

    if (provider === "torbox") {
      const auth = { Authorization: `Bearer ${apiKey}` };
      const addRes = await fetch("https://api.torbox.app/v1/api/torrents/createtorrent", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ magnet: magnetUri, seed: "1" }),
      });
      const added = await addRes.json();
      const torrentId = added?.data?.torrent_id;
      if (!torrentId) throw new Error(added?.detail || "TorBox create torrent failed");

      const listRes = await fetch(`https://api.torbox.app/v1/api/torrents/mylist?id=${torrentId}`, { headers: auth });
      const listData = await listRes.json();
      const files = listData?.data?.files || [];
      const best =
        (Number.isInteger(fileIdx) && files[fileIdx]) ||
        files.slice().sort((a, b) => (b.size || 0) - (a.size || 0))[0];
      if (!best) throw new Error("No playable file found in TorBox torrent.");

      const dlRes = await fetch(
        `https://api.torbox.app/v1/api/torrents/requestdl?token=${encodeURIComponent(apiKey)}&torrent_id=${torrentId}&file_id=${best.id}`
      );
      const dlData = await dlRes.json();
      if (!dlData?.data) throw new Error(dlData?.detail || "TorBox download link failed");
      return res.json({ ok: true, url: dlData.data, filename: best.name });
    }

    if (provider === "alldebrid") {
      const addRes = await fetch(
        `https://api.alldebrid.com/v4/magnet/upload?agent=navplay&apikey=${encodeURIComponent(apiKey)}&magnets[]=${encodeURIComponent(magnetUri)}`
      );
      const added = await addRes.json();
      const mag = added?.data?.magnets?.[0];
      if (!mag?.id) throw new Error(added?.error?.message || "AllDebrid upload failed");
      const statusRes = await fetch(
        `https://api.alldebrid.com/v4/magnet/status?agent=navplay&apikey=${encodeURIComponent(apiKey)}&id=${mag.id}`
      );
      const st = await statusRes.json();
      const links = st?.data?.magnets?.links || [];
      if (!links.length) throw new Error("Torrent is not cached on AllDebrid.");
      const best = links.slice().sort((a, b) => (b.size || 0) - (a.size || 0))[0];
      const unRes = await fetch(
        `https://api.alldebrid.com/v4/link/unlock?agent=navplay&apikey=${encodeURIComponent(apiKey)}&link=${encodeURIComponent(best.link)}`
      );
      const unlocked = await unRes.json();
      if (!unlocked?.data?.link) throw new Error(unlocked?.error?.message || "AllDebrid unlock failed");
      return res.json({ ok: true, url: unlocked.data.link, filename: unlocked.data.filename });
    }

    if (provider === "premiumize") {
      const ddlRes = await fetch("https://www.premiumize.me/api/transfer/directdl", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ apikey: apiKey, src: magnetUri }),
      });
      const data = await ddlRes.json();
      if (data.status !== "success" || !data.content?.length) {
        throw new Error(data.message || "Premiumize directdl failed");
      }
      const best = data.content
        .filter((f) => /\.(mp4|mkv|avi|webm|mov|m4v)$/i.test(f.path || ""))
        .sort((a, b) => (b.size || 0) - (a.size || 0))[0] || data.content[0];
      return res.json({ ok: true, url: best.link, filename: best.path });
    }

    return res.status(400).json({ ok: false, error: `Unsupported debrid provider: ${provider}` });
  } catch (err) {
    res.status(502).json({ ok: false, error: err?.message || "Debrid resolution failed" });
  }
});

app.listen(PORT, () => {
  console.log(`NavPlay Web server running at http://localhost:${PORT} (FFmpeg: ${FFMPEG_AVAILABLE ? "ready" : "unavailable"})`);
});

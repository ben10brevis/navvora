const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function parseCustomHeaders(raw) {
  if (!raw) return {};
  try {
    const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string" && !/[\r\n]/.test(v)) out[k] = v;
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
        return line.replace(/URI="([^"]+)"/g, (_, uri) => {
          try {
            const abs = new URL(uri, baseUrl).href;
            return `URI="/api/proxy?url=${encodeURIComponent(abs)}${headerParam}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
      }
      try {
        const abs = new URL(trimmed, baseUrl).href;
        return `/api/proxy?url=${encodeURIComponent(abs)}${headerParam}`;
      } catch {
        return line;
      }
    })
    .join("\n");
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Range, If-Range, Accept, Content-Type, X-Navplay-Headers");
  res.setHeader("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range, Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();

  try {
    const target = new URL(String(req.query.url || "").trim());
    if (!["http:", "https:"].includes(target.protocol)) {
      return res.status(400).json({ error: "Only HTTP/HTTPS URLs are supported." });
    }

    const customHeaders = {
      "User-Agent": DEFAULT_UA,
      ...parseCustomHeaders(req.query.headers || req.headers["x-navplay-headers"]),
    };
    if (req.headers.range) customHeaders["Range"] = req.headers.range;
    if (req.headers["if-range"]) customHeaders["If-Range"] = req.headers["if-range"];

    const upstream = await fetch(target.href, {
      method: req.method === "HEAD" ? "HEAD" : "GET",
      headers: customHeaders,
      redirect: "follow",
    });
    const contentType = upstream.headers.get("content-type") || "";

    const isSrt =
      /\.srt(?:$|\?)/i.test(target.href) ||
      contentType.includes("x-subrip") ||
      (contentType.includes("application/octet-stream") && req.query.sub === "1");

    if (isSrt) {
      const text = await upstream.text();
      res.setHeader("Content-Type", "text/vtt; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      return res.status(upstream.status).send(srtToVtt(text));
    }

    const isM3u8 =
      /\.m3u8(?:$|\?)/i.test(target.href) ||
      contentType.includes("mpegurl") ||
      contentType.includes("m3u8");

    if (isM3u8) {
      const text = await upstream.text();
      const rawHeaders = req.query.headers ? String(req.query.headers) : "";
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      return res.status(upstream.status).send(rewriteM3u8(text, upstream.url || target.href, rawHeaders));
    }

    for (const h of ["accept-ranges", "content-length", "content-range", "content-type"]) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }
    res.setHeader("Cache-Control", "no-store");

    if (req.method === "HEAD") return res.status(upstream.status).end();

    const buf = Buffer.from(await upstream.arrayBuffer());
    if (req.query.sub === "1" && !buf.toString("utf8", 0, 16).startsWith("WEBVTT")) {
      res.setHeader("Content-Type", "text/vtt; charset=utf-8");
      return res.status(upstream.status).send(srtToVtt(buf.toString("utf8")));
    }

    return res.status(upstream.status).send(buf);
  } catch (err) {
    return res.status(502).json({ error: err?.message || "Proxy request failed" });
  }
}

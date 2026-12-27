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

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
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

    const upstream = await fetch(target.href, { headers: customHeaders, redirect: "follow" });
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

    const buf = Buffer.from(await upstream.arrayBuffer());
    if (req.query.sub === "1" && !buf.toString("utf8", 0, 16).startsWith("WEBVTT")) {
      res.setHeader("Content-Type", "text/vtt; charset=utf-8");
      return res.status(upstream.status).send(srtToVtt(buf.toString("utf8")));
    }

    if (contentType) res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "no-store");
    return res.status(upstream.status).send(buf);
  } catch (err) {
    return res.status(502).json({ error: err?.message || "Proxy request failed" });
  }
}

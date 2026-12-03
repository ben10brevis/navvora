/**
 * Navvora stream bridge — Cloudflare Worker
 * GPL-independent glue code. Configure STREAM_HOSTS as a comma-separated
 * list of exact hostnames in the Worker environment before exposing it.
 *
 * GET /?url=https%3A%2F%2Fmedia.example%2Fvideo.mp4
 * Forwards Range/If-Range and selected addon request headers.
 */
const ALLOWED_REQUEST_HEADERS = new Set([
  "accept", "accept-language", "authorization", "cookie", "if-modified-since",
  "if-none-match", "if-range", "range", "referer", "user-agent", "origin"
]);
const RESPONSE_HEADERS = [
  "accept-ranges", "content-length", "content-range", "content-type",
  "etag", "last-modified", "cache-control"
];

function cors(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, If-Range, Accept, Authorization, Content-Type, X-Navvora-Headers",
    "Access-Control-Expose-Headers": "Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag",
    "Vary": "Origin",
    ...extra
  };
}

function allowedHosts(env) {
  return new Set((env.STREAM_HOSTS || "")
    .split(",").map(s => s.trim().toLowerCase()).filter(Boolean));
}

function validateTarget(raw, hosts) {
  let target;
  try { target = new URL(raw); } catch { throw new Error("Invalid target URL"); }
  if (target.protocol !== "https:") throw new Error("Only HTTPS media URLs are allowed");
  if (target.username || target.password || target.port) throw new Error("Credentials and custom ports are not allowed");
  const host = target.hostname.toLowerCase();
  if (!hosts.has(host)) throw new Error("Media host is not in STREAM_HOSTS");
  if (host === "localhost" || host.endsWith(".localhost") ||
      host.endsWith(".local") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ||
      host === "[::1]" || host.startsWith("10.") || host.startsWith("127.") ||
      host.startsWith("192.168.") || host.startsWith("172.")) {
    throw new Error("Private network targets are blocked");
  }
  return target;
}

function forwardedHeaders(request) {
  const headers = new Headers();
  for (const name of ["range", "if-range", "accept", "if-none-match", "if-modified-since"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const raw = request.headers.get("x-navvora-headers");
  if (raw) {
    let custom;
    try { custom = JSON.parse(raw); } catch { throw new Error("Invalid addon headers"); }
    if (!custom || typeof custom !== "object" || Array.isArray(custom)) throw new Error("Invalid addon headers");
    for (const [name, value] of Object.entries(custom)) {
      const key = name.toLowerCase();
      if (!ALLOWED_REQUEST_HEADERS.has(key) || typeof value !== "string" || /[\r\n]/.test(value)) continue;
      headers.set(key, value);
    }
  }
  return headers;
}

async function fetchWithValidatedRedirects(target, init, hosts) {
  for (let i = 0; i <= 3; i++) {
    const response = await fetch(target, { ...init, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location || i === 3) return new Response("Redirect limit exceeded", { status: 502 });
    target = validateTarget(new URL(location, target).href, hosts);
  }
  return new Response("Redirect limit exceeded", { status: 502 });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: cors({ Allow: "GET, HEAD, OPTIONS" }) });
    }

    const rawTarget = url.searchParams.get("url");
    if (!rawTarget) return new Response("Missing url parameter", { status: 400, headers: cors() });

    try {
      const hosts = allowedHosts(env);
      if (!hosts.size) return new Response("Worker is not configured: set STREAM_HOSTS", { status: 503, headers: cors() });
      const target = validateTarget(rawTarget, hosts);
      const headers = forwardedHeaders(request);
      const upstream = await fetchWithValidatedRedirects(target, {
        method: request.method,
        headers
      }, hosts);

      const out = new Headers(cors());
      for (const name of RESPONSE_HEADERS) {
        const value = upstream.headers.get(name);
        if (value) out.set(name, value);
      }
      out.set("Cache-Control", "no-store");
      return new Response(request.method === "HEAD" ? null : upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: out
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Proxy request failed";
      const status = /not in STREAM_HOSTS|Only HTTPS|Private network|Credentials/.test(message) ? 403 : 400;
      return new Response(message, { status, headers: cors({ "Content-Type": "text/plain; charset=utf-8" }) });
    }
  }
};

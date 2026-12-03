# Navvora stream bridge

A Cloudflare Worker intended to bridge browser CORS and HTTP Range requests
for trusted Navvora addon media hosts. This is a transport layer, not a video
decoder: it does **not** make HEVC playable by itself and does not replace the
planned libmpv-WASM integration.

## Deploy

1. Install Wrangler and authenticate with your Cloudflare account.
2. From this directory run `npx wrangler deploy`.
3. In Worker settings, set `STREAM_HOSTS` to comma-separated exact hostnames
   used by trusted addons (no schemes, paths, wildcards, or arbitrary domains).
4. Test a known media URL with a byte-range request before configuring the site.

## Security

- Only HTTPS targets are accepted.
- Exact host allowlisting is mandatory; an empty allowlist disables the Worker.
- Redirect destinations are validated against the same allowlist.
- Private/local hosts and custom ports are rejected.
- Only GET, HEAD, and OPTIONS are supported.
- Only selected request headers are forwarded. Addon headers may be passed in
  `X-Navvora-Headers` as JSON; do not expose long-lived credentials in public
  client code.
- Responses are not cached by this Worker.

## Current limitation

The upstream libmpv-WASM project currently expects files in its virtual
filesystem and does not provide production-ready remote URL loading. This
Worker is a transport building block for a future FetchFS/remote-input adapter.
It is not wired into the live player yet. HLS/DASH manifest URL rewriting and
the libmpv remote-input adapter are still required for complete integration.

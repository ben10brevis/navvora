# Navvora Video Stream

A Telegram-video catalog + Netflix-style web frontend.

## Important
This package intentionally does NOT contain Telegram/MongoDB secrets.
Add them as environment variables in Render.

The current implementation handles:
- Telegram video metadata ingestion
- MongoDB video catalog
- Netflix-style responsive frontend
- Search
- Watch page
- Render API

The actual large-file (4–5 GB) streaming adapter must be configured separately because the standard Telegram Bot API `getFile` download path is limited for large files.

## Backend environment variables

BOT_TOKEN=...
MONGODB_URI=...
FRONTEND_URL=https://your-site.netlify.app
PORT=10000

## Local backend

cd backend
npm install
npm start

## Netlify

Publish directory: frontend

Before deployment, edit frontend/js/config.js and set API_BASE_URL to your Render backend URL.

## Browser Addons and Web Player

Navvora now includes an experimental Stremio-compatible addon layer:
- Install and refresh addons using their `manifest.json` URL.
- Read addon resources and browse declared catalogues.
- Search catalogues that expose a `search` extra.
- Discover streams using the Stremio `/stream/{type}/{id}.json` endpoint.
- Play direct browser-compatible media URLs, HLS (hls.js), and MPEG-DASH (dash.js).
- Choose between returned sources and load addon-provided subtitles.

### Use it
1. Open `addons.html`.
2. Paste a compatible addon manifest URL and install it.
3. Browse a catalogue or search for a title.
4. Select **Find streams** to open the integrated player.

Movie detail pages also provide **Watch with Addons**. Navvora resolves the TMDB movie to an IMDb ID before asking installed addons for streams.

### Compatibility notes
- Addons must expose the Stremio-compatible manifest/catalog/meta/stream protocol.
- Addon servers must permit browser CORS requests; Navvora does not proxy addon traffic.
- Playback supports direct HTTP(S) media, HLS and DASH where browser codecs and CORS allow.
- Torrent/P2P, DRM-protected streams, YouTube-only streams, and sources requiring custom HTTP headers are not directly playable by the browser player.
- Configurable addons should be installed using their configured manifest URL. A full native Stremio addon configuration UI and non-web playback engines are not part of this first web implementation.
- Only use addons and streams you are authorized to access. Navvora does not host media.

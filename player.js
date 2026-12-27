import {
  getAddons,
  getPluginRepos,
  getDebridConfig,
  getSettings,
  getPendingPlayback,
  saveWatchProgress,
} from "./js/storage.js";
import {
  checkBackendHealth,
  getBackendStatus,
  fetchJson,
  addonEndpoint,
  addonHasResource,
  fetchAddonStreams,
  runPluginScrapers,
  resolveDebridStream,
  buildProxyUrl,
  buildStreamProxyUrl,
  buildSubtitleUrl,
  tmdbFetch,
} from "./js/api.js";
import { initAuthAndSync, scheduleCloudPush } from "./js/sync.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const type = params.get("type") || "movie";
const tmdb = params.get("tmdb") || "";
const title = params.get("title") || "Untitled";
const urlSeason = Number(params.get("season") || 1);
const urlEpisode = Number(params.get("episode") || 1);

let id = params.get("id") || "";
let currentStreamId = id;
let streams = [];
let activeStream = -1;
let hls = null;
let dash = null;
let hideTimer = null;
let panelMode = "sources";
let formatFilter = "ALL";
let locked = false;
let toastTimer = null;

const nativeVideo = $("video");
let video = nativeVideo;
let moviPlayer = null;
let moviLoadPromise = null;
let mediaEngine = "native";

const ICONS = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
  volOn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>',
  volOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>',
};

const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));

$("title").textContent = title;
$("watchingTitle").textContent = title.toUpperCase();
document.title = `${title} · NavPlay`;

function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2000);
}

function showState(msg, loading = false) {
  $("stateText").textContent = msg;
  $("playerOverlay").style.display = "flex";
  $("playerOverlay").querySelector(".state-spinner").style.display = loading ? "block" : "none";
  $("loadingProgress").hidden = !loading;
}

function updateLoadProgress(percent, label = "Loading stream") {
  if (!Number.isFinite(percent)) return;
  const p = Math.max(0, Math.min(100, Math.round(percent)));
  $("loadingProgress").hidden = false;
  $("loadingProgressFill").style.width = `${p}%`;
  $("loadingPercent").textContent = `${p}%`;
  $("stateText").textContent = `${label} · ${p}%`;
  $("playerOverlay").style.display = "flex";
}

function hideState() {
  $("playerOverlay").style.display = "none";
  $("loadingProgress").hidden = true;
}

function fmt(t) {
  if (!Number.isFinite(t)) return "0:00";
  t = Math.max(0, Math.floor(t));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return h
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

function detectStreamMeta(s) {
  const raw = [s.name, s.title, s.description, s.filename, s.language].filter(Boolean).join(" ");
  const langs = [
    ["Telugu", /\b(telugu|tel|te)\b/i],
    ["Tamil", /\b(tamil|tam|ta)\b/i],
    ["Hindi", /\b(hindi|hin|hi)\b/i],
    ["English", /\b(english|eng|en)\b/i],
    ["Malayalam", /\b(malayalam|mal|ml)\b/i],
    ["Kannada", /\b(kannada|kan|kn)\b/i],
    ["Japanese", /\b(japanese|jpn|jap)\b/i],
    ["Korean", /\b(korean|kor)\b/i],
  ];
  const language = (langs.find((x) => x[1].test(raw)) || [])[0] || "Original";
  const quality = (raw.match(/\b(2160p|4k|uhd|1080p|720p|480p|360p)\b/i) || [])[0]?.toUpperCase() || s.quality || "HD";
  const unsupportedAudio = /\b(ac3|e-?ac-?3|ddp|dd\+|dd5\.1|dts|dts-hd|truehd|atmos|flac)\b/i.test(raw);
  const urlPath = (s.url || "").split("?")[0].toLowerCase();
  let format = "MP4";
  if (urlPath.endsWith(".m3u8") || s.type === "m3u8") format = "HLS";
  else if (urlPath.endsWith(".mpd") || s.type === "mpd") format = "DASH";
  else if (s.infoHash && !s.url) format = "DEBRID";
  return { language, quality, format, unsupportedAudio };
}

function scoreStream(s, settings) {
  const meta = detectStreamMeta(s);
  let score = 0;
  if (settings.preferredAddon && settings.preferredAddon !== "auto") {
    if ((s.sourceName || "").toLowerCase().includes(settings.preferredAddon.toLowerCase())) score += 120;
  }
  if (settings.preferredLang && settings.preferredLang !== "auto") {
    if (meta.language.toLowerCase() === settings.preferredLang.toLowerCase()) score += 80;
  }
  const prefQ = (settings.preferredQuality || "1080p").toLowerCase();
  if (prefQ === "auto") {
    if (/2160p|4k/i.test(meta.quality)) score += 45;
    else if (/1080p/i.test(meta.quality)) score += 40;
    else if (/720p/i.test(meta.quality)) score += 25;
  } else if (meta.quality.toLowerCase().includes(prefQ.replace("4k", "2160p")) || meta.quality.toLowerCase().includes(prefQ)) {
    score += 50;
  }
  if (s.url) score += 25;
  else if (s.infoHash && getDebridConfig()?.apiKey) score += 15;
  return score;
}

function restoreNativeVideo() {
  if (video !== nativeVideo) {
    try {
      video.pause();
      video.removeAttribute("src");
      video.load?.();
    } catch {}
    video.remove();
    nativeVideo.style.display = "";
    video = nativeVideo;
    mediaEngine = "native";
  }
}

function bindMediaEvents(media) {
  if (media.dataset?.navplayEvents === "1") return;
  if (media.dataset) media.dataset.navplayEvents = "1";

  media.addEventListener("play", () => {
    if (media !== video) return;
    $("playToggle").innerHTML = ICONS.pause;
    $("playBottomBtn").innerHTML = ICONS.pause;
    hideState();
    showControls();
  });
  media.addEventListener("pause", () => {
    if (media !== video) return;
    $("playToggle").innerHTML = ICONS.play;
    $("playBottomBtn").innerHTML = ICONS.play;
    showControls();
  });
  media.addEventListener("waiting", () => {
    if (media === video) showState("Buffering…", true);
  });
  media.addEventListener("canplay", () => {
    if (media !== video) return;
    updateLoadProgress(100, "Ready to play");
    setTimeout(() => {
      if (media === video && !video.paused) hideState();
    }, 180);
  });
  media.addEventListener("playing", () => {
    if (media === video) hideState();
  });
  media.addEventListener("timeupdate", async () => {
    if (media !== video || !Number.isFinite(video.duration)) return;
    $("currentTime").textContent = fmt(video.currentTime);
    $("duration").textContent = fmt(video.duration);
    $("seekBar").value = String((video.currentTime / video.duration) * 1000);

    // Runtime silent-audio detection (Chrome/Edge/Brave: AC3/EAC3/DTS decodes 0 audio bytes)
    const s = streams[activeStream];
    if (
      s &&
      mediaEngine === "native" &&
      !video.paused &&
      !video.muted &&
      video.currentTime > 1.8 &&
      !s._triedAudioFix &&
      typeof video.webkitAudioDecodedByteCount === "number" &&
      video.webkitAudioDecodedByteCount === 0
    ) {
      if (hls && hls.audioTracks?.length > 1 && !s._triedHlsTracks) {
        s._triedHlsTracks = true;
        const nextIdx = (hls.audioTrack + 1) % hls.audioTracks.length;
        hls.audioTrack = nextIdx;
        toast("Switched HLS audio track…");
        return;
      }
      s._triedAudioFix = true;
      const backend = getBackendStatus();
      if (backend.streamProxy && backend.ffmpeg) {
        toast("No audio decoded — remuxing audio to AAC…");
        stopEngines();
        playUrlWithEngine(buildStreamProxyUrl(s.url, s.headers, "remux"), s, true);
      } else {
        toast("No audio decoded — switching to WASM audio decoder…");
        await fallbackToMovi("Decoding audio in WASM…", true);
      }
    }
  });
  media.addEventListener("error", async () => {
    if (media !== video) return;
    const s = streams[activeStream];
    const backend = getBackendStatus();
    if (s && backend.ok && backend.ffmpeg && mediaEngine === "native" && !s._triedTranscode) {
      s._triedTranscode = true;
      toast("Switching to FFmpeg compatibility stream…");
      playUrlWithEngine(buildStreamProxyUrl(s.url, s.headers, "transcode"), s, true);
      return;
    }
    if (mediaEngine === "native" && activeStream >= 0 && !hls && !dash) {
      const ok = await fallbackToMovi("Switching to WebCodecs/WASM decoder…");
      if (ok) return;
    }
    // Auto-fallback to next available stream
    if (activeStream + 1 < streams.length) {
      toast("Source failed, trying next stream…");
      playStream(activeStream + 1);
    } else {
      showState("This source could not be played. Open Sources to pick another.");
    }
  });
}

async function loadMoviLibrary() {
  if (!moviLoadPromise) {
    moviLoadPromise = import("https://cdn.jsdelivr.net/npm/movi-player@0.4.1/dist/element.js").catch((err) => {
      moviLoadPromise = null;
      throw err;
    });
  }
  return moviLoadPromise;
}

async function fallbackToMovi(reason = "Trying advanced decoder…", forceWasm = false) {
  const s = streams[activeStream];
  if (!s?.url || mediaEngine === "movi") return false;
  const backend = getBackendStatus();
  const playTarget = backend.streamProxy
    ? buildStreamProxyUrl(s.url, s.headers, "direct")
    : backend.ok
    ? buildProxyUrl(s.url, s.headers)
    : s.url;
  showState(reason, true);
  try {
    stopEngines();
    await loadMoviLibrary();
    if (!moviPlayer) {
      moviPlayer = document.createElement("movi-player");
      moviPlayer.id = "moviVideo";
      moviPlayer.setAttribute("fallback", "native");
      moviPlayer.setAttribute("preload", "auto");
      moviPlayer.style.cssText = "position:absolute;inset:0;width:100%;height:100%;background:#000;z-index:0";
      bindMediaEvents(moviPlayer);
    }
    moviPlayer.setAttribute("engine", forceWasm ? "wasm" : "wasm shaka dashjs hlsjs native");
    if (moviPlayer.parentElement !== $("cinemaPlayer")) {
      $("cinemaPlayer").insertBefore(moviPlayer, $("cinemaPlayer").firstChild);
    }
    nativeVideo.pause();
    nativeVideo.style.display = "none";
    video = moviPlayer;
    mediaEngine = "movi";
    moviPlayer.muted = false;
    moviPlayer.volume = 1;
    if (s.headers && Object.keys(s.headers).length) {
      moviPlayer.setAttribute("headers", JSON.stringify(s.headers));
    }
    moviPlayer.src = playTarget;
    await Promise.resolve();
    moviPlayer.play?.().catch(() => showState("Press play to begin playback."));
    return true;
  } catch {
    restoreNativeVideo();
    return false;
  }
}

function stopEngines() {
  if (hls) {
    hls.destroy();
    hls = null;
  }
  if (dash) {
    dash.reset();
    dash = null;
  }
}

async function resolveMediaId() {
  if (id || !tmdb) return id;
  const data = await tmdbFetch(`/${type === "series" ? "tv" : "movie"}/${encodeURIComponent(tmdb)}/external_ids`);
  id = data.imdb_id || "";
  return id;
}

async function discoverAndAutoPlay(streamId = currentStreamId) {
  currentStreamId = streamId;
  streams = [];
  activeStream = -1;
  showState("Finding preferred stream…", true);

  const settings = getSettings();
  let playbackStarted = false;
  let fastStartTimer = null;

  const tryStartBest = () => {
    if (playbackStarted || !streams.length) return;
    playbackStarted = true;
    clearTimeout(fastStartTimer);
    playStream(0);
  };

  const onBatch = (batch) => {
    const scored = batch.map((s) => ({ ...s, _meta: detectStreamMeta(s), _score: scoreStream(s, settings) }));
    const activeObj = activeStream >= 0 ? streams[activeStream] : null;
    streams = [...streams, ...scored].sort((a, b) => b._score - a._score);
    if (activeObj) activeStream = streams.indexOf(activeObj);

    if ($("panel").classList.contains("open")) renderPanel();

    if (!playbackStarted && streams.length) {
      const top = streams[0];
      const matchesPreferredAddon =
        settings.preferredAddon &&
        settings.preferredAddon !== "auto" &&
        (top.sourceName || "").toLowerCase().includes(settings.preferredAddon.toLowerCase());

      if (matchesPreferredAddon) {
        tryStartBest();
      } else if (!fastStartTimer) {
        fastStartTimer = setTimeout(tryStartBest, 450);
      }
    }
  };

  // Run JS plugins immediately in parallel with IMDb ID resolution + Stremio addons
  const pluginTask = tmdb
    ? runPluginScrapers(
        getPluginRepos(),
        tmdb,
        type,
        type === "series" ? urlSeason : null,
        type === "series" ? urlEpisode : null,
        onBatch
      )
    : Promise.resolve([]);

  const addonTask = (async () => {
    try {
      await resolveMediaId();
    } catch {}
    if (!currentStreamId) currentStreamId = id;
    const queryId =
      type === "series" && !String(currentStreamId).includes(":")
        ? `${currentStreamId}:${urlSeason}:${urlEpisode}`
        : currentStreamId;
    return queryId || tmdb ? fetchAddonStreams(getAddons(), type, queryId, onBatch, tmdb, urlSeason, urlEpisode) : [];
  })();

  await Promise.all([pluginTask, addonTask]);

  if (!playbackStarted) {
    if (streams.length) {
      tryStartBest();
    } else {
      showState("No streams found. Install addons or JS plugins in Addons & Plugins.");
      renderPanel();
    }
  }
}

function updateActiveHeaderCard() {
  const s = streams[activeStream];
  if (!s) return;
  const meta = s._meta || detectStreamMeta(s);
  const initials = (s.sourceName || "NP").slice(0, 2).toUpperCase();
  $("panelAvatar").textContent = initials;
  $("panelActiveTitle").textContent = `${s.sourceName || "Source"} · ${meta.language}`;
  $("panelActiveQuality").textContent = meta.quality || "HD";
  $("panelActiveQuality").hidden = !meta.quality;
  $("panelActiveSub").textContent = `${meta.language} audio · ${video.playbackRate}× speed`;
  $("qualityBadgeText").textContent = /2160p|4k/i.test(meta.quality) ? "4K" : meta.quality || "HD";
}

function renderSourcesTab() {
  if (!streams.length) {
    $("panelContent").innerHTML = '<p class="panel-note">No streams returned by your installed addons or plugins.</p>';
    return;
  }

  const counts = { ALL: streams.length, DASH: 0, HLS: 0, MP4: 0 };
  streams.forEach((s) => {
    const f = (s._meta || detectStreamMeta(s)).format;
    if (counts[f] !== undefined) counts[f]++;
  });

  const filtered = streams
    .map((s, i) => ({ s, i, m: s._meta || detectStreamMeta(s) }))
    .filter((x) => formatFilter === "ALL" || x.m.format === formatFilter);

  // Group by provider (sourceName)
  const groups = new Map();
  for (const item of filtered) {
    const key = item.s.sourceName || "Provider";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }

  let html = `
    <div class="source-subhead">
      <span>${groups.size} provider${groups.size === 1 ? "" : "s"}</span>
      <span>Switch if playback stutters</span>
    </div>
    <div class="format-pills">
      <button class="format-pill ${formatFilter === "ALL" ? "active" : ""}" data-fmt="ALL">All ${counts.ALL}</button>
      ${counts.DASH ? `<button class="format-pill ${formatFilter === "DASH" ? "active" : ""}" data-fmt="DASH">DASH ${counts.DASH}</button>` : ""}
      ${counts.HLS ? `<button class="format-pill ${formatFilter === "HLS" ? "active" : ""}" data-fmt="HLS">HLS ${counts.HLS}</button>` : ""}
      ${counts.MP4 ? `<button class="format-pill ${formatFilter === "MP4" ? "active" : ""}" data-fmt="MP4">MP4 ${counts.MP4}</button>` : ""}
    </div>
  `;

  for (const [providerName, items] of groups) {
    const isProviderActive = items.some((x) => x.i === activeStream);
    const first = items[0];
    const uniqueLangs = [];
    const seenLangs = new Set();
    for (const item of items) {
      if (!seenLangs.has(item.m.language)) {
        seenLangs.add(item.m.language);
        uniqueLangs.push(item);
      }
    }

    html += `
      <div class="provider-card ${isProviderActive ? "active" : ""}">
        <div class="provider-top" data-stream="${first.i}">
          <div class="provider-icon">${esc(providerName.slice(0, 1).toUpperCase())}</div>
          <div class="provider-info">
            <strong>${esc(providerName)}</strong>
            <div class="provider-meta-row">
              <span>${esc(first.m.format)} · ${uniqueLangs.length} language${uniqueLangs.length === 1 ? "" : "s"}</span>
              <span class="pill-tag">${esc(first.m.quality)}</span>
              ${isProviderActive ? '<span class="status-active-pill">● Active</span>' : '<span class="status-avail">Available</span>'}
            </div>
          </div>
        </div>
        <div class="lang-pills">
          ${uniqueLangs
            .slice(0, 5)
            .map(
              (x) => `
            <button class="lang-pill ${x.i === activeStream ? "active" : ""}" data-stream="${x.i}">
              ${esc(x.m.language)}
            </button>`
            )
            .join("")}
          ${uniqueLangs.length > 5 ? `<span class="lang-pill">+${uniqueLangs.length - 5} languages</span>` : ""}
        </div>
      </div>
    `;
  }

  $("panelContent").innerHTML = html;
}

function renderQualityTab() {
  const seen = new Map();
  streams.forEach((s, i) => {
    const q = (s._meta || detectStreamMeta(s)).quality;
    if (!seen.has(q)) seen.set(q, i);
  });
  $("panelContent").innerHTML = [...seen.entries()]
    .map(
      ([q, idx]) => `
      <button class="panel-item ${streams[activeStream]?._meta?.quality === q ? "active" : ""}" data-stream="${idx}">
        <span><strong>${esc(q)}</strong><small>${esc(streams[idx].sourceName)}</small></span>
        <span>${streams[activeStream]?._meta?.quality === q ? "✓" : "›"}</span>
      </button>`
    )
    .join("");
}

function renderPanel() {
  document.querySelectorAll(".panel-tab").forEach((t) => {
    t.classList.toggle("active", t.dataset.tab === panelMode);
  });
  updateActiveHeaderCard();

  if (panelMode === "sources") return renderSourcesTab();
  if (panelMode === "quality") return renderQualityTab();
  if (panelMode === "audio") {
    const tracks = [];
    if (hls?.audioTracks?.length) {
      hls.audioTracks.forEach((t, i) => {
        tracks.push({
          index: i,
          engine: "hls",
          label: t.name || t.lang || t.language || `Audio ${i + 1}`,
          sub: [t.lang, t.audioCodec].filter(Boolean).join(" · ") || "HLS Audio",
          active: hls.audioTrack === i,
        });
      });
    } else if (dash) {
      const dTracks = dash.getTracksFor?.("audio") || [];
      const cur = dash.getCurrentTrackFor?.("audio");
      dTracks.forEach((t, i) => {
        tracks.push({
          index: i,
          engine: "dash",
          label: t.labels?.[0]?.text || t.lang || `Audio ${i + 1}`,
          sub: [t.lang, t.codec].filter(Boolean).join(" · ") || "DASH Audio",
          active: cur?.id === t.id,
        });
      });
    }

    $("panelContent").innerHTML =
      (tracks.length
        ? tracks
            .map(
              (t) => `
          <button class="panel-item ${t.active ? "active" : ""}" data-audio="${t.index}" data-engine="${t.engine}">
            <span><strong>${esc(t.label)}</strong><small>${esc(t.sub)}</small></span>
            <span>${t.active ? "✓" : "›"}</span>
          </button>`
            )
            .join("")
        : '<p class="panel-note">Using embedded stream audio.</p>') +
      `<button class="panel-item" id="fixAudioBtn"><span><strong>No Sound? Fix Audio</strong><small>Switch to AAC / WASM audio decoder</small></span><span>↻</span></button>`;
    return;
  }
  if (panelMode === "subtitles") {
    const subs = streams[activeStream]?.subtitles || [];
    $("panelContent").innerHTML = subs.length
      ? subs
          .map(
            (x, i) => `
          <button class="panel-item" data-sub="${i}">
            <span><strong>${esc(x.lang || x.label || `Subtitle ${i + 1}`)}</strong></span>
            <span>›</span>
          </button>`
          )
          .join("")
      : '<p class="panel-note">No external subtitles provided for this source.</p>';
    return;
  }
  if (panelMode === "settings") {
    $("panelContent").innerHTML = `
      <label style="font-size:11.5px;color:var(--muted)">PLAYBACK SPEED</label>
      <select id="speedSelect" class="panel-select">
        ${[0.5, 0.75, 1, 1.25, 1.5, 2]
          .map((v) => `<option value="${v}" ${video.playbackRate === v ? "selected" : ""}>${v}×</option>`)
          .join("")}
      </select>
      <label style="font-size:11.5px;color:var(--muted);margin-top:6px">SCREEN FIT</label>
      <select id="fitSelect" class="panel-select">
        <option value="contain">Fit</option>
        <option value="cover">Fill</option>
      </select>
      <button class="panel-item" id="forceTranscodeBtn"><span><strong>Force FFmpeg Transcode</strong><small>Fix silent audio or codec errors</small></span><span>↻</span></button>
      <button class="panel-item" id="reloadStreamsBtn"><span><strong>Reload All Sources</strong><small>Re-query addons & JS plugins</small></span><span>↻</span></button>
    `;
  }
}

function openPanel(mode = "sources") {
  panelMode = mode;
  $("panel").classList.add("open");
  $("panel").setAttribute("aria-hidden", "false");
  renderPanel();
  showControls();
}

function closePanel() {
  $("panel").classList.remove("open");
  $("panel").setAttribute("aria-hidden", "true");
}

function playUrlWithEngine(playableUrl, s, isTranscoded = false) {
  const ext = (s.url || "").split("?")[0].toLowerCase();
  const isHls =
    !isTranscoded &&
    (ext.endsWith(".m3u8") || s.type === "m3u8" || s.type === "hls" || (s.url || "").toLowerCase().includes(".m3u8"));
  const isDash =
    !isTranscoded && (ext.endsWith(".mpd") || s.type === "mpd" || (s.url || "").toLowerCase().includes(".mpd"));
  const backend = getBackendStatus();

  if (isHls && window.Hls && Hls.isSupported()) {
    const hlsUrl = backend.ok ? buildProxyUrl(s.url, s.headers) : playableUrl;
    hls = new Hls({
      enableWorker: true,
      enableAudio: true,
      startFragPrefetch: true,
      maxBufferLength: 15,
      xhrSetup: (xhr) => {
        if (!backend.ok && s.headers) {
          Object.entries(s.headers).forEach(([k, v]) => {
            try {
              xhr.setRequestHeader(k, v);
            } catch {}
          });
        }
      },
    });
    const selectBestHlsAudio = () => {
      if (!hls?.audioTracks?.length) return;
      const aacIdx = hls.audioTracks.findIndex((t) => /mp4a|aac|opus/i.test(t.audioCodec || ""));
      if (aacIdx >= 0 && hls.audioTrack !== aacIdx) {
        hls.audioTrack = aacIdx;
      } else if (hls.audioTrack < 0) {
        hls.audioTrack = 0;
      }
    };
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      updateLoadProgress(96, "Preparing playback");
      selectBestHlsAudio();
      video.muted = false;
      video.volume = 1;
      video.play().catch(() => showState("Press play to begin playback."));
    });
    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, selectBestHlsAudio);
    hls.on(Hls.Events.ERROR, (_, d) => {
      if (d.fatal) {
        if (backend.ok && backend.ffmpeg && !s._triedTranscode) {
          s._triedTranscode = true;
          stopEngines();
          playUrlWithEngine(buildStreamProxyUrl(s.url, s.headers, "transcode"), s, true);
        } else {
          fallbackToMovi("HLS playback failed");
        }
      }
    });
    hls.loadSource(hlsUrl);
    hls.attachMedia(video);
  } else if (isDash && window.dashjs) {
    dash = dashjs.MediaPlayer().create();
    dash.initialize(video, playableUrl, true);
  } else {
    video.src = playableUrl;
    video.play().catch(() => showState("Press play to begin playback."));
  }
}

async function playStream(index) {
  let s = streams[index];
  if (!s) return;

  if (!s.url && s.infoHash) {
    showState("Resolving torrent via Debrid…", true);
    try {
      const resolved = await resolveDebridStream(getDebridConfig(), s);
      s = { ...s, url: resolved.url };
      streams[index] = s;
    } catch (err) {
      if (index + 1 < streams.length) return playStream(index + 1);
      showState(err.message);
      return;
    }
  }

  if (!s.url && s.externalUrl) {
    if (index + 1 < streams.length) return playStream(index + 1);
    window.open(s.externalUrl, "_blank", "noopener");
    return;
  }

  if (s.url.startsWith("//")) s = { ...s, url: `https:${s.url}` };

  restoreNativeVideo();
  activeStream = index;
  stopEngines();
  video.pause();
  video.removeAttribute("src");
  video.load();

  const backend = getBackendStatus();
  const settings = getSettings();
  const headers = s.headers || {};
  const ext = s.url.split("?")[0].toLowerCase();
  const isMkvOrLegacy = /\.(mkv|avi|flv|wmv|ts)$/i.test(ext);
  const isAdaptive =
    ext.endsWith(".m3u8") ||
    ext.endsWith(".mpd") ||
    s.type === "m3u8" ||
    s.type === "hls" ||
    s.type === "mpd" ||
    s.url.toLowerCase().includes(".m3u8");

  let playableUrl = s.url;
  const unsupportedAudio = s._meta?.unsupportedAudio;
  if (backend.streamProxy && !isAdaptive) {
    if ((isMkvOrLegacy || unsupportedAudio) && backend.ffmpeg && settings.ffmpegMode !== "direct") {
      playableUrl = buildStreamProxyUrl(s.url, headers, isMkvOrLegacy ? settings.ffmpegMode || "auto" : "remux");
    } else if (Object.keys(headers).length > 0 || settings.proxyMode === "always") {
      playableUrl = buildStreamProxyUrl(s.url, headers, "direct");
    }
  } else if (!backend.ffmpeg && !isAdaptive && (unsupportedAudio || isMkvOrLegacy)) {
    showState(`Loading WASM decoder for ${s.sourceName || "stream"}…`, true);
    await fallbackToMovi("Decoding stream in browser…");
    if ($("panel").classList.contains("open")) renderPanel();
    else updateActiveHeaderCard();
    return;
  }

  video.muted = false;
  video.volume = 1;
  showState(`Starting ${s.sourceName || "stream"}…`, true);
  playUrlWithEngine(playableUrl, s, false);
  if ($("panel").classList.contains("open")) renderPanel();
  else updateActiveHeaderCard();
}

function togglePlay() {
  if (video.paused) {
    video.muted = false;
    if (video.volume === 0) video.volume = 1;
    video.play().catch(() => toast("Playback could not start"));
  } else video.pause();
  showControls();
}

function seek(delta) {
  if (Number.isFinite(video.duration)) {
    video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + delta));
  }
  toast(`${delta > 0 ? "+" : ""}${delta}s`);
}

function showControls() {
  if (locked) return;
  document.querySelectorAll(".cinema-top,.center-controls,.cinema-bottom,.watching-meta,.left-lock-btn").forEach((x) => {
    x.classList.remove("controls-hidden");
  });
  clearTimeout(hideTimer);
  if (!video.paused && !$("panel").classList.contains("open")) {
    hideTimer = setTimeout(() => {
      document.querySelectorAll(".cinema-top,.center-controls,.cinema-bottom,.watching-meta,.left-lock-btn").forEach((x) => {
        x.classList.add("controls-hidden");
      });
    }, 3400);
  }
}

function toggleFullscreen() {
  const el = $("cinemaPlayer");
  if (document.fullscreenElement) document.exitFullscreen?.();
  else if (el.requestFullscreen) el.requestFullscreen();
  else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
}

$("playToggle").onclick = togglePlay;
$("playBottomBtn").onclick = togglePlay;
$("tapToggle").onclick = togglePlay;
$("seekBack").onclick = () => seek(-10);
$("seekForward").onclick = () => seek(10);
$("tapBack").onclick = () => seek(-10);
$("tapForward").onclick = () => seek(10);
$("fullscreen").onclick = toggleFullscreen;
$("fullscreenTopBtn").onclick = toggleFullscreen;
$("pipTopBtn").onclick = () => video.requestPictureInPicture?.();
$("muteBtn").onclick = () => {
  video.muted = !video.muted;
  $("muteBtn").innerHTML = video.muted ? ICONS.volOff : ICONS.volOn;
};
$("sourcesBtn").onclick = () => openPanel("sources");
$("qualityBtn").onclick = () => openPanel("quality");
$("audioBtn").onclick = () => openPanel("audio");
$("subtitlesBtn").onclick = () => openPanel("subtitles");
$("settingsBtn").onclick = () => openPanel("settings");
$("closePanel").onclick = closePanel;

$("panelTabs").addEventListener("click", (e) => {
  const tab = e.target.closest("[data-tab]");
  if (tab) openPanel(tab.dataset.tab);
});

$("lockControl").onclick = () => {
  locked = true;
  document.querySelectorAll(".cinema-top,.center-controls,.cinema-bottom,.watching-meta,.left-lock-btn").forEach((x) => {
    x.classList.add("controls-hidden");
  });
  $("lockBadge").hidden = false;
};
$("unlockControl").onclick = () => {
  locked = false;
  $("lockBadge").hidden = true;
  showControls();
};

$("panelContent").addEventListener("click", async (e) => {
  const fmtBtn = e.target.closest("[data-fmt]");
  if (fmtBtn) {
    formatFilter = fmtBtn.dataset.fmt;
    renderSourcesTab();
    return;
  }
  const st = e.target.closest("[data-stream]");
  if (st) {
    playStream(Number(st.dataset.stream));
    return;
  }
  const sub = e.target.closest("[data-sub]");
  if (sub) {
    const track = streams[activeStream]?.subtitles?.[Number(sub.dataset.sub)];
    if (track?.url) {
      video.querySelectorAll("track").forEach((t) => t.remove());
      const el = document.createElement("track");
      el.kind = "subtitles";
      el.src = buildSubtitleUrl(track.url);
      el.srclang = (track.lang || "en").slice(0, 2);
      el.label = track.lang || "Subtitle";
      el.default = true;
      video.appendChild(el);
      if (video.textTracks.length) video.textTracks[video.textTracks.length - 1].mode = "showing";
      toast("Subtitle loaded");
    }
    return closePanel();
  }
  const aud = e.target.closest("[data-audio]");
  if (aud) {
    const idx = Number(aud.dataset.audio);
    const eng = aud.dataset.engine;
    if (eng === "hls" && hls) hls.audioTrack = idx;
    else if (eng === "dash" && dash) {
      const tracks = dash.getTracksFor?.("audio") || [];
      if (tracks[idx]) dash.setCurrentTrack(tracks[idx]);
    }
    renderPanel();
    toast("Audio track switched");
    return;
  }
  if (e.target.closest("#fixAudioBtn")) {
    const cur = streams[activeStream];
    if (!cur?.url) return;
    closePanel();
    const backend = getBackendStatus();
    if (backend.ok && backend.ffmpeg) {
      stopEngines();
      playUrlWithEngine(buildStreamProxyUrl(cur.url, cur.headers, "remux"), cur, true);
      toast("Remuxing audio to AAC…");
    } else {
      await fallbackToMovi("Switching to WASM audio decoder…", true);
    }
    return;
  }
  if (e.target.closest("#forceTranscodeBtn")) {
    const cur = streams[activeStream];
    if (cur?.url) {
      closePanel();
      stopEngines();
      playUrlWithEngine(buildStreamProxyUrl(cur.url, cur.headers, "transcode"), cur, true);
      toast("FFmpeg transcode started");
    }
  }
  if (e.target.closest("#reloadStreamsBtn")) {
    closePanel();
    discoverAndAutoPlay();
  }
});

$("panelContent").addEventListener("change", (e) => {
  if (e.target.id === "speedSelect") {
    video.playbackRate = Number(e.target.value);
    updateActiveHeaderCard();
  }
  if (e.target.id === "fitSelect") video.style.objectFit = e.target.value;
});

bindMediaEvents(nativeVideo);
$("seekBar").addEventListener("input", (e) => {
  if (Number.isFinite(video.duration)) {
    video.currentTime = (Number(e.target.value) / 1000) * video.duration;
  }
});

document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
  if (e.code === "Space") {
    e.preventDefault();
    togglePlay();
  } else if (e.code === "ArrowLeft") seek(-10);
  else if (e.code === "ArrowRight") seek(10);
  else if (e.key.toLowerCase() === "f") toggleFullscreen();
  else if (e.key.toLowerCase() === "m") $("muteBtn").click();
});

$("cinemaPlayer").addEventListener("mousemove", showControls);

async function init() {
  await checkBackendHealth();
  initAuthAndSync().catch(() => {});
  const pending = getPendingPlayback();

  if (pending?.item) {
    const item = pending.item;
    const runtimeText = item.runtime ? `${Math.floor(item.runtime / 60)}h ${item.runtime % 60}m` : "";
    const subParts = [item.year, item.rating, runtimeText].filter(Boolean);
    $("subtitle").textContent = [item.year, runtimeText].filter(Boolean).join(" · ") || "NAVPLAY";
    $("watchingSub").textContent = subParts.join(" · ");
    $("watchingDesc").textContent = item.overview || "";
  }

  setInterval(() => {
    if (!video.paused && Number.isFinite(video.currentTime) && video.currentTime > 5 && pending?.item) {
      saveWatchProgress({
        ...pending.item,
        currentTime: video.currentTime,
        duration: video.duration || 0,
      });
      scheduleCloudPush();
    }
  }, 5000);

  if (pending && Array.isArray(pending.streams) && pending.streams.length) {
    streams = pending.streams.map((s) => ({ ...s, _meta: detectStreamMeta(s) }));
    await playStream(pending.activeIndex || 0);
    return;
  }

  await discoverAndAutoPlay();
}

init();

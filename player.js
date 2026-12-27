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
let id = params.get("id") || "";
let currentStreamId = id;
let streams = [];
let activeStream = -1;
let hls = null;
let dash = null;
let hideTimer = null;
let panelMode = "";
let locked = false;
let toastTimer = null;
let progressSaveTimer = null;

const nativeVideo = $("video");
let video = nativeVideo;
let moviPlayer = null;
let moviLoadPromise = null;
let mediaEngine = "native";

const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));

$("title").textContent = title;
document.title = `${title} · NavPlay Player`;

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
  $("loadingProgress").classList.add("has-value");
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
  if (!Number.isFinite(t)) return "00:00";
  t = Math.max(0, Math.floor(t));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return h
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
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
    $("playToggle").textContent = "Ⅱ";
    hideState();
    showControls();
  });
  media.addEventListener("pause", () => {
    if (media !== video) return;
    $("playToggle").textContent = "▶";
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
    }, 200);
  });
  media.addEventListener("playing", () => {
    if (media === video) hideState();
  });
  media.addEventListener("timeupdate", () => {
    if (media !== video || !Number.isFinite(video.duration)) return;
    $("currentTime").textContent = fmt(video.currentTime);
    $("duration").textContent = fmt(video.duration);
    $("seekBar").value = String((video.currentTime / video.duration) * 1000);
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
      await fallbackToMovi("Switching to WebCodecs/WASM decoder…");
    } else {
      showState("This source could not be played. Try another source.");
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

async function fallbackToMovi(reason = "Trying advanced decoder…") {
  const s = streams[activeStream];
  if (!s?.url || mediaEngine === "movi") return false;
  const backend = getBackendStatus();
  const playTarget = backend.ok ? buildStreamProxyUrl(s.url, s.headers, "direct") : s.url;
  showState(reason, true);
  try {
    stopEngines();
    await loadMoviLibrary();
    if (!moviPlayer) {
      moviPlayer = document.createElement("movi-player");
      moviPlayer.id = "moviVideo";
      moviPlayer.setAttribute("engine", "wasm shaka dashjs hlsjs native");
      moviPlayer.setAttribute("fallback", "native");
      moviPlayer.setAttribute("preload", "metadata");
      moviPlayer.style.cssText =
        "position:absolute;inset:0;width:100%;height:100%;background:#000;z-index:0";
      bindMediaEvents(moviPlayer);
    }
    if (moviPlayer.parentElement !== $("cinemaPlayer")) {
      $("cinemaPlayer").insertBefore(moviPlayer, $("cinemaPlayer").firstChild);
    }
    nativeVideo.pause();
    nativeVideo.style.display = "none";
    video = moviPlayer;
    mediaEngine = "movi";
    moviPlayer.src = playTarget;
    await Promise.resolve();
    moviPlayer.play?.().catch(() => showState("Advanced decoder could not start. Try another source."));
    $("subtitle").textContent = `${s.sourceName || "ADDON"} · ADVANCED DECODER`;
    return true;
  } catch {
    restoreNativeVideo();
    showState("This format is not supported. Try another source.");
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

async function discover(streamId = currentStreamId) {
  currentStreamId = streamId;
  showState("Finding streams from addons & JS plugins…", true);
  try {
    await resolveMediaId();
  } catch (e) {
    showState(e.message);
    return;
  }
  if (!currentStreamId) currentStreamId = id;

  const [addonStreams, pluginStreams] = await Promise.all([
    currentStreamId ? fetchAddonStreams(getAddons(), type, currentStreamId) : Promise.resolve([]),
    tmdb ? runPluginScrapers(getPluginRepos(), tmdb, type) : Promise.resolve([]),
  ]);

  streams = [...pluginStreams, ...addonStreams];
  renderSources();
  if (streams.length) {
    hideState();
    openPanel("sources");
  } else {
    showState("No streams found. Try installing more addons or JS plugins.");
  }
}

function renderSources() {
  if (!streams.length) {
    $("panelContent").innerHTML = '<p class="panel-note">No streams were returned.</p>';
    return;
  }
  const groups = new Map();
  streams.forEach((s, i) => {
    const key = s.sourceName || s.addonName || "Source";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ s, i });
  });

  let html = "";
  for (const [name, items] of groups) {
    html += `<div class="panel-section source-provider">${esc(name)} <span>${items.length}</span></div>`;
    for (const { s, i } of items) {
      const chips = [s.quality, s.codec, s.size, s.infoHash && !s.url ? "Debrid" : ""]
        .filter(Boolean)
        .map((v) => `<i class="source-chip">${esc(v)}</i>`)
        .join("");
      html += `
        <button class="panel-item source-card ${i === activeStream ? "active" : ""}" data-stream="${i}">
          <span class="source-card-main">
            <strong>${esc(s.name || "Stream")}</strong>
            <span class="source-chips">${chips}</span>
            <small>${esc(s.description || "")}</small>
          </span>
          <span class="item-mark">${i === activeStream ? "✓" : "›"}</span>
        </button>`;
    }
  }
  $("panelContent").innerHTML = html;
}

function playUrlWithEngine(playableUrl, s, isTranscoded = false) {
  const ext = (s.url || "").split("?")[0].toLowerCase();
  const isHls = !isTranscoded && (ext.endsWith(".m3u8") || s.type === "m3u8");
  const isDash = !isTranscoded && (ext.endsWith(".mpd") || s.type === "mpd");
  const backend = getBackendStatus();

  if (isHls && window.Hls && Hls.isSupported()) {
    const hlsUrl = backend.ok ? buildProxyUrl(s.url, s.headers) : playableUrl;
    hls = new Hls({ enableWorker: true, enableAudio: true });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      updateLoadProgress(96, "Preparing playback");
      video.play().catch(() => showState("Press play to begin playback."));
    });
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
      showState(err.message);
      return;
    }
  }

  if (!s.url && s.externalUrl) {
    window.open(s.externalUrl, "_blank", "noopener");
    return;
  }
  if (!s.url) {
    toast("Unsupported stream type");
    return;
  }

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
  const hasHeaders = Object.keys(headers).length > 0;
  const isMkvOrLegacy = /\.(mkv|avi|flv|wmv|ts)$/i.test(ext);
  const isAdaptive = ext.endsWith(".m3u8") || ext.endsWith(".mpd") || s.type === "m3u8" || s.type === "mpd";

  let playableUrl = s.url;
  if (backend.ok && !isAdaptive) {
    if (isMkvOrLegacy && backend.ffmpeg && settings.ffmpegMode !== "direct") {
      playableUrl = buildStreamProxyUrl(s.url, headers, settings.ffmpegMode || "auto");
    } else if (hasHeaders || settings.proxyMode === "always") {
      playableUrl = buildStreamProxyUrl(s.url, headers, "direct");
    }
  }

  showState("Connecting to source…", true);
  $("subtitle").textContent = `${s.sourceName || "ADDON"} · ${s.quality || s.name || "STREAM"}`;
  playUrlWithEngine(playableUrl, s, false);
  renderSubtitles(s);
  closePanel();
}

function renderSubtitles(s) {
  const subs = Array.isArray(s?.subtitles) ? s.subtitles : [];
  $("panelContent").innerHTML = subs.length
    ? `<p class="panel-note">Select an external subtitle track (auto-converted to WebVTT).</p>` +
      subs
        .map(
          (x, i) => `
        <button class="panel-item" data-sub="${i}">
          <span><strong>${esc(x.lang || x.label || `Subtitle ${i + 1}`)}</strong></span>
          <span class="item-mark">›</span>
        </button>`
        )
        .join("")
    : '<p class="panel-note">No external subtitles were supplied for this source.</p>';
}

function openPanel(mode) {
  panelMode = mode;
  $("panelTitle").textContent =
    {
      sources: "Sources",
      subtitles: "Subtitles",
      audio: "Audio tracks",
      settings: "Playback settings",
      episodes: "Episodes",
      more: "More options",
    }[mode] || mode;
  $("panel").classList.add("open");
  $("panel").setAttribute("aria-hidden", "false");
  if (mode === "sources") renderSources();
  if (mode === "subtitles") renderSubtitles(streams[activeStream] || {});
  if (mode === "audio") {
    $("panelContent").innerHTML = '<p class="panel-note">Using default audio stream.</p>';
  }
  if (mode === "settings") {
    $("panelContent").innerHTML = `
      <div class="panel-section">PLAYBACK SPEED</div>
      <select id="speedSelect" class="panel-select">
        ${[0.5, 0.75, 1, 1.25, 1.5, 2]
          .map((v) => `<option value="${v}" ${video.playbackRate === v ? "selected" : ""}>${v}×</option>`)
          .join("")}
      </select>
      <div class="panel-section">SCREEN FIT</div>
      <select id="fitSelect" class="panel-select">
        <option value="contain">Fit</option>
        <option value="cover">Fill</option>
      </select>
      <div class="panel-section">COMPATIBILITY</div>
      <button class="panel-item" id="forceTranscodeBtn"><span><strong>Force FFmpeg Transcode</strong><small>Fix silent audio or black screen</small></span><span class="item-mark">↻</span></button>
    `;
  }
  if (mode === "episodes") {
    const eps = window.__episodes || [];
    $("panelContent").innerHTML = eps.length
      ? eps
          .map(
            (v, i) => `
          <button class="panel-item" data-episode="${esc(v.id)}">
            <span><strong>S${v.season || 1} · E${v.episode || i + 1} — ${esc(v.title || "Episode")}</strong></span>
            <span class="item-mark">›</span>
          </button>`
          )
          .join("")
      : '<p class="panel-note">No episode list available.</p>';
  }
  if (mode === "more") {
    $("panelContent").innerHTML = `
      <button class="panel-item" id="externalBtn"><span><strong>Open source URL</strong><small>Open raw stream in new tab</small></span><span class="item-mark">↗</span></button>
      <button class="panel-item" id="reloadStreams"><span><strong>Reload sources</strong><small>Query addons & plugins again</small></span><span class="item-mark">↻</span></button>
    `;
  }
  showControls();
}

function closePanel() {
  $("panel").classList.remove("open");
  $("panel").setAttribute("aria-hidden", "true");
  panelMode = "";
}

function togglePlay() {
  if (video.paused) video.play().catch(() => toast("Playback could not start"));
  else video.pause();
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
  document.querySelectorAll(".cinema-top,.center-controls,.cinema-bottom").forEach((x) => {
    x.classList.remove("controls-hidden");
  });
  clearTimeout(hideTimer);
  if (!video.paused && !$("panel").classList.contains("open")) {
    hideTimer = setTimeout(() => {
      document.querySelectorAll(".cinema-top,.center-controls,.cinema-bottom").forEach((x) => {
        x.classList.add("controls-hidden");
      });
    }, 3200);
  }
}

function toggleFullscreen() {
  const el = $("cinemaPlayer");
  if (document.fullscreenElement) document.exitFullscreen?.();
  else if (el.requestFullscreen) el.requestFullscreen();
  else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
}

$("playToggle").onclick = togglePlay;
$("tapToggle").onclick = togglePlay;
$("seekBack").onclick = () => seek(-10);
$("seekForward").onclick = () => seek(10);
$("tapBack").onclick = () => seek(-10);
$("tapForward").onclick = () => seek(10);
$("fullscreen").onclick = toggleFullscreen;
$("sourcesBtn").onclick = () => openPanel("sources");
$("subtitlesBtn").onclick = () => openPanel("subtitles");
$("audioBtn").onclick = () => openPanel("audio");
$("settingsBtn").onclick = () => openPanel("settings");
$("episodesBtn").onclick = () => openPanel("episodes");
$("moreControl").onclick = () => openPanel("more");
$("closePanel").onclick = closePanel;
$("speedBtn").onclick = () => {
  video.playbackRate = video.playbackRate >= 2 ? 0.5 : video.playbackRate + 0.25;
  $("speedBtn").querySelector("span").textContent = `${video.playbackRate}×`;
  toast(`Speed ${video.playbackRate}×`);
};
$("lockControl").onclick = () => {
  locked = true;
  document.querySelectorAll(".cinema-top,.center-controls,.cinema-bottom").forEach((x) => {
    x.classList.add("controls-hidden");
  });
  $("lockBadge").hidden = false;
};
$("unlockControl").onclick = () => {
  locked = false;
  $("lockBadge").hidden = true;
  showControls();
};

$("panelContent").addEventListener("click", (e) => {
  const s = e.target.closest("[data-stream]");
  if (s) return playStream(Number(s.dataset.stream));

  const sub = e.target.closest("[data-sub]");
  if (sub) {
    const stream = streams[activeStream];
    const track = stream?.subtitles?.[Number(sub.dataset.sub)];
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

  const ep = e.target.closest("[data-episode]");
  if (ep) {
    closePanel();
    return discover(ep.dataset.episode);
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
  if (e.target.closest("#externalBtn")) {
    const u = streams[activeStream]?.url;
    if (u) window.open(u, "_blank", "noopener");
  }
  if (e.target.closest("#reloadStreams")) discover();
});

$("panelContent").addEventListener("change", (e) => {
  if (e.target.id === "speedSelect") video.playbackRate = Number(e.target.value);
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
  else if (e.key.toLowerCase() === "m") video.muted = !video.muted;
});

$("cinemaPlayer").addEventListener("mousemove", showControls);

async function init() {
  await checkBackendHealth();
  initAuthAndSync().catch(() => {});
  const pending = getPendingPlayback();

  progressSaveTimer = setInterval(() => {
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
    streams = pending.streams;
    renderSources();
    await playStream(pending.activeIndex || 0);
    return;
  }

  if (type === "series") {
    try {
      await resolveMediaId();
      const metaAddons = getAddons().filter((a) => a.enabled !== false && addonHasResource(a, "meta"));
      const all = await Promise.all(
        metaAddons.map(async (a) => {
          try {
            const d = await fetchJson(addonEndpoint(a.url, "meta", type, id));
            return d.meta?.videos || [];
          } catch {
            return [];
          }
        })
      );
      window.__episodes = [...new Map(all.flat().map((v) => [v.id, v])).values()].sort(
        (a, b) => (a.season || 0) - (b.season || 0) || (a.episode || 0) - (b.episode || 0)
      );
    } catch {}
  }

  await discover();
}

init();

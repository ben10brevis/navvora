import {
  applyThemeSettings,
  getAddons,
  saveAddons,
  getPluginRepos,
  savePluginRepos,
  getDebridConfig,
  saveDebridConfig,
  getWatchlist,
  toggleWatchlistItem,
  isInWatchlist,
  getWatchProgress,
  getSettings,
  saveSettings,
  setPendingPlayback,
} from "./storage.js";
import {
  checkBackendHealth,
  normalizeManifestUrl,
  addonEndpoint,
  fetchJson,
  fetchAddonStreams,
  installPluginRepository,
  runPluginScrapers,
  resolveDebridStream,
  tmdbFetch,
  TMDB_IMG,
} from "./api.js";
import {
  initAuthAndSync,
  signInWithGoogle,
  signOutGoogle,
  syncNow,
  scheduleCloudPush,
  getSyncPrefs,
  saveSyncPrefs,
  onAuthOrSyncChange,
  getCurrentUser,
} from "./sync.js";

const $ = (id) => document.getElementById(id);
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));

let toastTimer = null;
function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
}

// Navigation
function switchView(viewName) {
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  document.querySelectorAll("[data-view]").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === viewName);
  });
  $(`view-${viewName}`)?.classList.add("active");
  if (viewName === "library") renderWatchlist();
  if (viewName === "addons") {
    renderAddonsList();
    renderPluginsList();
    renderDebridForm();
  }
  if (viewName === "settings") renderSettingsForm();
}

document.querySelectorAll("[data-view]").forEach((btn) => {
  btn.addEventListener("click", () => switchView(btn.dataset.view));
});
$("brandHome").addEventListener("click", () => switchView("home"));

// Quick Light / AMOLED toggle
$("quickThemeBtn").addEventListener("click", () => {
  const cur = getSettings();
  const next = cur.colorMode === "light" ? "amoled" : "light";
  saveSettings({ colorMode: next });
  toast(next === "light" ? "Pastel Glass Light enabled" : "AMOLED Black enabled");
});

// Poster Card Renderer
function posterCardHtml(item) {
  const title = item.title || item.name || "Untitled";
  const poster = item.poster || (item.poster_path ? TMDB_IMG.poster(item.poster_path) : "");
  const year = (item.release_date || item.first_air_date || item.releaseInfo || "").slice(0, 4);
  const rating = item.vote_average ? `★ ${Number(item.vote_average).toFixed(1)}` : "";
  const type = item.media_type === "tv" || item.type === "series" ? "series" : "movie";
  const progressBar =
    item.progressPct > 0
      ? `<div class="poster-progress"><i style="width:${Math.min(100, item.progressPct)}%"></i></div>`
      : "";

  return `
    <article class="poster-card" data-open-item='${esc(
      JSON.stringify({
        id: item.imdb_id || item.id,
        tmdbId: item.tmdbId || (String(item.id || "").startsWith("tt") ? "" : item.id),
        imdbId: item.imdb_id || (String(item.id || "").startsWith("tt") ? item.id : ""),
        type,
        title,
        overview: item.overview || item.description || "",
        poster,
        backdrop: item.backdrop || (item.backdrop_path ? TMDB_IMG.backdrop(item.backdrop_path) : poster),
        year,
        rating,
      })
    )}'>
      <div class="poster-thumb">
        ${poster ? `<img src="${esc(poster)}" loading="lazy" alt="${esc(title)}" />` : ""}
        ${rating ? `<span class="poster-badge">${esc(rating)}</span>` : ""}
        <span class="poster-type">${type === "series" ? "TV" : "MOVIE"}</span>
        ${progressBar}
      </div>
      <div class="poster-info">
        <h3>${esc(title)}</h3>
        <small>${esc(year || (type === "series" ? "Series" : "Movie"))}</small>
      </div>
    </article>
  `;
}

// Home Loading
let currentHeroItem = null;

async function loadHome() {
  renderContinueWatching();

  try {
    const trending = await tmdbFetch("/trending/all/week");
    const items = (trending.results || []).filter((x) => x.media_type === "movie" || x.media_type === "tv");
    $("trendingRow").innerHTML = items.map(posterCardHtml).join("") || '<div class="empty-box">No trending items.</div>';

    if (items.length) {
      const hero = items[0];
      const title = hero.title || hero.name;
      const type = hero.media_type === "tv" ? "series" : "movie";
      const backdrop = hero.backdrop_path ? TMDB_IMG.backdrop(hero.backdrop_path) : "";
      const poster = hero.poster_path ? TMDB_IMG.poster(hero.poster_path) : "";
      currentHeroItem = {
        id: hero.id,
        tmdbId: hero.id,
        imdbId: "",
        type,
        title,
        overview: hero.overview || "",
        poster,
        backdrop,
        year: (hero.release_date || hero.first_air_date || "").slice(0, 4),
        rating: hero.vote_average ? `★ ${Number(hero.vote_average).toFixed(1)}` : "",
      };
      $("heroBg").style.backgroundImage = backdrop ? `url("${backdrop}")` : "";
      $("heroTitle").textContent = title;
      $("heroOverview").textContent = hero.overview || "";
      $("heroMeta").innerHTML = [
        currentHeroItem.rating,
        currentHeroItem.year,
        type === "series" ? "TV Series" : "Movie",
      ]
        .filter(Boolean)
        .map((x) => `<span>${esc(x)}</span>`)
        .join(" · ");
    }
  } catch (err) {
    $("trendingRow").innerHTML = `<div class="empty-box">Could not load TMDB trending (${esc(err.message)}).</div>`;
  }

  loadLanguageMovies("te", "Telugu");
  loadAddonCatalogPreview();
}

$("heroPlayBtn").addEventListener("click", () => {
  if (currentHeroItem) openDetailsModal(currentHeroItem, true);
});
$("heroDetailsBtn").addEventListener("click", () => {
  if (currentHeroItem) openDetailsModal(currentHeroItem, false);
});

async function loadLanguageMovies(lang, label) {
  $("langTitle").textContent = `Latest ${label} Movies`;
  $("langGrid").innerHTML = '<div class="empty-box" style="grid-column:1/-1">Loading movies…</div>';
  try {
    const data = await tmdbFetch("/discover/movie", {
      with_original_language: lang,
      sort_by: "popularity.desc",
      page: 1,
    });
    const items = (data.results || []).map((m) => ({ ...m, media_type: "movie" }));
    $("langGrid").innerHTML = items.map(posterCardHtml).join("") || '<div class="empty-box">No movies found.</div>';
  } catch (err) {
    $("langGrid").innerHTML = `<div class="empty-box" style="grid-column:1/-1">Error loading movies: ${esc(err.message)}</div>`;
  }
}

$("langChips").addEventListener("click", (e) => {
  const chip = e.target.closest("[data-lang]");
  if (!chip) return;
  $("langChips").querySelectorAll(".chip").forEach((c) => c.classList.remove("active"));
  chip.classList.add("active");
  loadLanguageMovies(chip.dataset.lang, chip.dataset.label);
});

function renderContinueWatching() {
  const list = getWatchProgress();
  if (!list.length) {
    $("continueWatchingWrap").hidden = true;
    return;
  }
  $("continueWatchingWrap").hidden = false;
  $("continueWatchingRow").innerHTML = list
    .map((x) =>
      posterCardHtml({
        ...x,
        progressPct: x.duration > 0 ? Math.round((x.currentTime / x.duration) * 100) : 0,
      })
    )
    .join("");
}

async function loadAddonCatalogPreview() {
  const addons = getAddons().filter((a) => a.enabled !== false && a.manifest?.catalogs?.length);
  if (!addons.length) {
    $("addonCatalogsWrap").hidden = true;
    return;
  }
  const firstAddon = addons[0];
  const cat = firstAddon.manifest.catalogs[0];
  try {
    const data = await fetchJson(addonEndpoint(firstAddon.url, "catalog", cat.type, cat.id));
    const metas = (data.metas || []).slice(0, 18);
    if (!metas.length) return;
    $("addonCatalogsWrap").hidden = false;
    $("addonCatalogRow").innerHTML = metas
      .map((m) =>
        posterCardHtml({
          id: m.imdb_id || m.id,
          imdb_id: m.imdb_id || m.id,
          title: m.name,
          poster: m.poster,
          backdrop: m.background || m.poster,
          type: m.type || cat.type,
          releaseInfo: m.releaseInfo,
          description: m.description,
        })
      )
      .join("");
  } catch {
    $("addonCatalogsWrap").hidden = true;
  }
}

// Search
async function performSearch() {
  const q = $("searchInput").value.trim();
  if (!q) return;
  $("searchSubtitle").textContent = `Searching TMDB & installed addons for "${q}"…`;
  $("searchGrid").innerHTML = '<div class="empty-box" style="grid-column:1/-1">Searching…</div>';

  const results = [];
  try {
    const tmdb = await tmdbFetch("/search/multi", { query: q });
    for (const r of tmdb.results || []) {
      if (r.media_type === "movie" || r.media_type === "tv") results.push(r);
    }
  } catch {}

  const addons = getAddons().filter((a) => a.enabled !== false);
  await Promise.all(
    addons.flatMap((addon) =>
      (addon.manifest?.catalogs || []).slice(0, 2).map(async (cat) => {
        try {
          const d = await fetchJson(addonEndpoint(addon.url, "catalog", cat.type, cat.id, { search: q }));
          for (const m of d.metas || []) {
            results.push({
              id: m.imdb_id || m.id,
              imdb_id: m.imdb_id || m.id,
              title: m.name,
              poster: m.poster,
              backdrop: m.background || m.poster,
              type: m.type || cat.type,
              releaseInfo: m.releaseInfo,
              description: m.description,
            });
          }
        } catch {}
      })
    )
  );

  const unique = [...new Map(results.map((r) => [`${r.media_type || r.type}:${r.id}`, r])).values()];
  $("searchSubtitle").textContent = `${unique.length} results for "${q}"`;
  $("searchGrid").innerHTML = unique.length
    ? unique.map(posterCardHtml).join("")
    : '<div class="empty-box" style="grid-column:1/-1">No matching movies or series found.</div>';
}

$("searchBtn").addEventListener("click", performSearch);
$("searchInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") performSearch();
});

// Delegated Poster Card Click
document.body.addEventListener("click", (e) => {
  const card = e.target.closest("[data-open-item]");
  if (!card) return;
  try {
    const item = JSON.parse(card.dataset.openItem);
    openDetailsModal(item, false);
  } catch {}
});

// Details Modal & Stream Resolution
let activeModalItem = null;
let activeModalStreams = [];
let activeSeason = 1;
let activeEpisode = 1;

async function openDetailsModal(item, autoFindStreams = false) {
  activeModalItem = { ...item };
  activeModalStreams = [];
  activeSeason = 1;
  activeEpisode = 1;

  $("modalTitle").textContent = item.title || "Untitled";
  $("modalOverview").textContent = item.overview || "Loading details…";
  $("modalPoster").src = item.poster || "";
  $("modalHero").style.backgroundImage = item.backdrop ? `url("${item.backdrop}")` : "";
  $("modalMeta").innerHTML = [item.rating, item.year, item.type === "series" ? "Series" : "Movie"]
    .filter(Boolean)
    .map((x) => `<span>${esc(x)}</span>`)
    .join(" · ");
  $("modalStreamsList").innerHTML = "";
  $("streamStatus").textContent = "Click Find Streams to load";
  $("episodePickerWrap").hidden = item.type !== "series";
  updateModalWatchlistBtn();

  $("detailsModal").classList.add("open");
  $("detailsModal").setAttribute("aria-hidden", "false");

  // Enrich TMDB details + IMDb ID + Seasons
  if (item.tmdbId) {
    try {
      const tmdbPath = item.type === "series" ? `/tv/${item.tmdbId}` : `/movie/${item.tmdbId}`;
      const [details, ext] = await Promise.all([
        tmdbFetch(tmdbPath),
        tmdbFetch(`${tmdbPath}/external_ids`),
      ]);
      activeModalItem.imdbId = ext.imdb_id || activeModalItem.imdbId || "";
      if (details.overview) $("modalOverview").textContent = details.overview;
      if (item.type === "series" && Array.isArray(details.seasons)) {
        const seasons = details.seasons.filter((s) => s.season_number > 0);
        $("seasonSelect").innerHTML = seasons
          .map((s) => `<option value="${s.season_number}">Season ${s.season_number}</option>`)
          .join("");
        if (seasons.length) await loadSeasonEpisodes(item.tmdbId, seasons[0].season_number);
      }
    } catch {}
  }

  if (autoFindStreams) {
    findStreamsForModal();
  }
}

async function loadSeasonEpisodes(tmdbId, seasonNum) {
  activeSeason = Number(seasonNum);
  try {
    const data = await tmdbFetch(`/tv/${tmdbId}/season/${seasonNum}`);
    const eps = data.episodes || [];
    $("episodeSelect").innerHTML = eps
      .map(
        (ep) =>
          `<option value="${ep.episode_number}">E${String(ep.episode_number).padStart(2, "0")} · ${esc(
            ep.name || "Episode"
          )}</option>`
      )
      .join("");
    activeEpisode = Number(eps[0]?.episode_number || 1);
  } catch {
    $("episodeSelect").innerHTML = `<option value="1">Episode 1</option>`;
    activeEpisode = 1;
  }
}

$("seasonSelect").addEventListener("change", (e) => {
  if (activeModalItem?.tmdbId) loadSeasonEpisodes(activeModalItem.tmdbId, e.target.value);
});
$("episodeSelect").addEventListener("change", (e) => {
  activeEpisode = Number(e.target.value || 1);
});

$("closeModal").addEventListener("click", () => {
  $("detailsModal").classList.remove("open");
  $("detailsModal").setAttribute("aria-hidden", "true");
});
$("detailsModal").addEventListener("click", (e) => {
  if (e.target === $("detailsModal")) $("closeModal").click();
});

function updateModalWatchlistBtn() {
  if (!activeModalItem) return;
  const saved = isInWatchlist(activeModalItem.type, activeModalItem.tmdbId || activeModalItem.id);
  $("modalWatchlistBtn").textContent = saved ? "♥ In Watchlist" : "♡ Watchlist";
}

$("modalWatchlistBtn").addEventListener("click", () => {
  if (!activeModalItem) return;
  const { added } = toggleWatchlistItem({
    ...activeModalItem,
    id: activeModalItem.tmdbId || activeModalItem.id,
  });
  updateModalWatchlistBtn();
  scheduleCloudPush();
  toast(added ? "Added to Watchlist" : "Removed from Watchlist");
});

async function findStreamsForModal() {
  if (!activeModalItem) return;
  const btn = $("modalFindStreamsBtn");
  btn.disabled = true;
  $("streamStatus").textContent = "Querying Stremio addons & JS plugins…";
  $("modalStreamsList").innerHTML = '<div class="empty-box">Searching all enabled sources…</div>';

  const type = activeModalItem.type === "series" ? "series" : "movie";
  const stremioId =
    type === "series"
      ? `${activeModalItem.imdbId || activeModalItem.id}:${activeSeason}:${activeEpisode}`
      : activeModalItem.imdbId || String(activeModalItem.id);

  const [addonStreams, pluginStreams] = await Promise.all([
    stremioId ? fetchAddonStreams(getAddons(), type, stremioId) : Promise.resolve([]),
    activeModalItem.tmdbId
      ? runPluginScrapers(
          getPluginRepos(),
          activeModalItem.tmdbId,
          type,
          type === "series" ? activeSeason : null,
          type === "series" ? activeEpisode : null
        )
      : Promise.resolve([]),
  ]);

  activeModalStreams = [...pluginStreams, ...addonStreams];
  btn.disabled = false;
  $("streamStatus").textContent = `${activeModalStreams.length} stream(s) found`;

  if (!activeModalStreams.length) {
    $("modalStreamsList").innerHTML =
      '<div class="empty-box">No streams found. Install a Stremio stream addon or Nuvio JS plugin in the Addons & Plugins tab.</div>';
    return;
  }

  $("modalStreamsList").innerHTML = activeModalStreams
    .map((s, idx) => {
      const chips = [
        s.sourceName,
        s.quality,
        s.codec,
        s.size,
        s.infoHash && !s.url ? "Debrid / Torrent" : "",
      ]
        .filter(Boolean)
        .map((c) => `<span class="stream-chip">${esc(c)}</span>`)
        .join("");

      return `
        <button class="stream-card" data-play-stream="${idx}">
          <div style="min-width:0;flex:1">
            <strong style="display:block;font-size:13.5px">${esc(s.name)}</strong>
            <div class="stream-chips">${chips}</div>
            <small style="display:block;margin-top:4px;color:var(--text-muted)">${esc(s.description)}</small>
          </div>
          <span style="font-size:18px">▶</span>
        </button>
      `;
    })
    .join("");
}

$("modalFindStreamsBtn").addEventListener("click", findStreamsForModal);

$("modalStreamsList").addEventListener("click", async (e) => {
  const card = e.target.closest("[data-play-stream]");
  if (!card) return;
  const idx = Number(card.dataset.playStream);
  let stream = activeModalStreams[idx];
  if (!stream) return;

  // If torrent/infoHash without direct URL, resolve via Debrid
  if (!stream.url && stream.infoHash) {
    try {
      toast("Resolving stream via Debrid…");
      const resolved = await resolveDebridStream(getDebridConfig(), stream);
      stream = { ...stream, url: resolved.url };
      activeModalStreams[idx] = stream;
    } catch (err) {
      toast(err.message);
      return;
    }
  }

  if (!stream.url && stream.externalUrl) {
    window.open(stream.externalUrl, "_blank", "noopener");
    return;
  }

  if (!stream.url) {
    toast("This stream has no playable URL.");
    return;
  }

  setPendingPlayback({
    item: activeModalItem,
    season: activeSeason,
    episode: activeEpisode,
    streams: activeModalStreams,
    activeIndex: idx,
  });

  const params = new URLSearchParams({
    type: activeModalItem.type || "movie",
    id: activeModalItem.imdbId || String(activeModalItem.id || ""),
    tmdb: String(activeModalItem.tmdbId || ""),
    title: activeModalItem.title || "Untitled",
  });
  location.href = `player.html?${params.toString()}`;
});

// Addons & Plugins Management
function renderAddonsList() {
  const addons = getAddons();
  $("addonsList").innerHTML = addons.length
    ? addons
        .map(
          (a, i) => `
      <div class="list-item">
        <div class="list-item-main">
          <strong>${esc(a.manifest?.name || a.url)}</strong>
          <small>v${esc(a.manifest?.version || "?")} · ${(a.manifest?.resources || [])
            .map((r) => (typeof r === "string" ? r : r.name))
            .join(", ")}</small>
        </div>
        <div class="list-item-actions">
          <button class="btn sm" data-addon-toggle="${i}">${a.enabled === false ? "Enable" : "Disable"}</button>
          <button class="btn sm danger" data-addon-remove="${i}">Remove</button>
        </div>
      </div>`
        )
        .join("")
    : '<div class="empty-box">No addons installed.</div>';
}

async function installAddonUrl(rawUrl) {
  const url = normalizeManifestUrl(rawUrl);
  const addons = getAddons();
  if (addons.some((a) => a.url === url)) throw new Error("Addon is already installed.");
  const manifest = await fetchJson(url);
  if (!manifest?.id || !manifest?.name) throw new Error("Invalid Stremio manifest.json");
  addons.push({ url, manifest, enabled: true, installedAt: Date.now() });
  saveAddons(addons);
  renderAddonsList();
  scheduleCloudPush();
  toast(`Installed ${manifest.name}`);
}

$("addonInstallForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await installAddonUrl($("addonUrlInput").value);
    $("addonUrlInput").value = "";
  } catch (err) {
    toast(err.message);
  }
});

document.querySelectorAll("[data-preset-addon]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    try {
      await installAddonUrl(btn.dataset.presetAddon);
    } catch (err) {
      toast(err.message);
    }
  });
});

$("addonsList").addEventListener("click", (e) => {
  const toggle = e.target.closest("[data-addon-toggle]");
  const remove = e.target.closest("[data-addon-remove]");
  const addons = getAddons();
  if (toggle) {
    const i = Number(toggle.dataset.addonToggle);
    addons[i].enabled = addons[i].enabled === false;
    saveAddons(addons);
    renderAddonsList();
    scheduleCloudPush();
  } else if (remove) {
    addons.splice(Number(remove.dataset.addonRemove), 1);
    saveAddons(addons);
    renderAddonsList();
    scheduleCloudPush();
  }
});

function renderPluginsList() {
  const repos = getPluginRepos();
  $("pluginsList").innerHTML = repos.length
    ? repos
        .map(
          (r, ri) => `
      <div class="list-item" style="flex-direction:column;align-items:stretch">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px">
          <div class="list-item-main">
            <strong>${esc(r.name)}</strong>
            <small>${r.scrapers?.length || 0} scraper(s) · v${esc(r.version || "1.0")}</small>
          </div>
          <button class="btn sm danger" data-plugin-remove="${ri}">Remove</button>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px">
          ${(r.scrapers || [])
            .map(
              (s, si) => `
            <button class="chip ${s.enabled !== false ? "active" : ""}" data-scraper-toggle="${ri}:${si}">
              ${esc(s.name)}
            </button>`
            )
            .join("")}
        </div>
      </div>`
        )
        .join("")
    : '<div class="empty-box">No JS plugin repositories added yet.</div>';
}

$("pluginInstallForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const repo = await installPluginRepository($("pluginUrlInput").value);
    const repos = getPluginRepos();
    if (repos.some((r) => r.url === repo.url)) throw new Error("Repository already added.");
    repos.push(repo);
    savePluginRepos(repos);
    $("pluginUrlInput").value = "";
    renderPluginsList();
    scheduleCloudPush();
    toast(`Added ${repo.name} (${repo.scrapers.length} scrapers)`);
  } catch (err) {
    toast(err.message);
  }
});

$("pluginsList").addEventListener("click", (e) => {
  const rem = e.target.closest("[data-plugin-remove]");
  const tog = e.target.closest("[data-scraper-toggle]");
  const repos = getPluginRepos();
  if (rem) {
    repos.splice(Number(rem.dataset.pluginRemove), 1);
    savePluginRepos(repos);
    renderPluginsList();
    scheduleCloudPush();
  } else if (tog) {
    const [ri, si] = tog.dataset.scraperToggle.split(":").map(Number);
    repos[ri].scrapers[si].enabled = repos[ri].scrapers[si].enabled === false;
    savePluginRepos(repos);
    renderPluginsList();
    scheduleCloudPush();
  }
});

function renderDebridForm() {
  const cfg = getDebridConfig();
  $("debridProvider").value = cfg.provider || "";
  $("debridApiKey").value = cfg.apiKey || "";
}
$("saveDebridBtn").addEventListener("click", () => {
  saveDebridConfig({
    provider: $("debridProvider").value,
    apiKey: $("debridApiKey").value.trim(),
  });
  scheduleCloudPush();
  toast("Debrid configuration saved");
});

// Watchlist
function renderWatchlist() {
  const list = getWatchlist();
  $("watchlistGrid").innerHTML = list.length
    ? list.map(posterCardHtml).join("")
    : '<div class="empty-box" style="grid-column:1/-1">Your watchlist is empty. Open any movie or series and click Watchlist.</div>';
}

// Settings / Appearance Studio
function renderSettingsForm() {
  const s = getSettings();
  $("ottThemeChips").querySelectorAll(".chip").forEach((c) => {
    c.classList.toggle("active", c.dataset.ott === s.ottTheme);
  });
  $("colorModeChips").querySelectorAll(".chip").forEach((c) => {
    c.classList.toggle("active", c.dataset.mode === s.colorMode);
  });
  $("blurSlider").value = String(s.glassBlur || 22);
  $("blurVal").textContent = String(s.glassBlur || 22);
  $("proxyModeSelect").value = s.proxyMode || "auto";
  $("ffmpegModeSelect").value = s.ffmpegMode || "auto";
  $("tmdbKeyInput").value = s.tmdbKey || "";
}

$("ottThemeChips").addEventListener("click", (e) => {
  const c = e.target.closest("[data-ott]");
  if (!c) return;
  saveSettings({ ottTheme: c.dataset.ott });
  renderSettingsForm();
  scheduleCloudPush();
  toast(`Theme: ${c.textContent}`);
});
$("colorModeChips").addEventListener("click", (e) => {
  const c = e.target.closest("[data-mode]");
  if (!c) return;
  saveSettings({ colorMode: c.dataset.mode });
  renderSettingsForm();
  scheduleCloudPush();
});
$("blurSlider").addEventListener("input", (e) => {
  $("blurVal").textContent = e.target.value;
  saveSettings({ glassBlur: Number(e.target.value) });
  scheduleCloudPush();
});
$("saveSettingsBtn").addEventListener("click", () => {
  saveSettings({
    proxyMode: $("proxyModeSelect").value,
    ffmpegMode: $("ffmpegModeSelect").value,
    tmdbKey: $("tmdbKeyInput").value.trim() || getSettings().tmdbKey,
  });
  scheduleCloudPush();
  toast("Settings saved");
});

// Google Auth & Cloud Sync UI
function renderAuthAndSyncUI(statusText = null) {
  const user = getCurrentUser();
  const topBtn = $("authTopBtn");
  const signInBtn = $("googleSignInBtn");
  const syncBtn = $("syncNowBtn");
  const signOutBtn = $("googleSignOutBtn");
  const summary = $("syncAccountSummary");
  const statusEl = $("syncStatusText");

  if (user) {
    const label = user.email || user.user_metadata?.full_name || "Google Account";
    topBtn.textContent = label.split("@")[0];
    signInBtn.hidden = true;
    syncBtn.hidden = false;
    signOutBtn.hidden = false;
    summary.textContent = `Signed in as ${label}. All selected categories sync automatically across NavPlay Web & Mobile/TV.`;
  } else {
    topBtn.textContent = "Sign in with Google";
    signInBtn.hidden = false;
    syncBtn.hidden = true;
    signOutBtn.hidden = true;
    summary.textContent =
      "Sign in with Google via Supabase to sync all addons, JS plugins, Debrid, watchlist, progress, and settings across devices.";
  }
  if (statusText) statusEl.textContent = statusText;

  const prefs = getSyncPrefs();
  document.querySelectorAll("[data-sync-pref]").forEach((cb) => {
    cb.checked = prefs[cb.dataset.syncPref] !== false;
  });
}

$("authTopBtn").addEventListener("click", () => {
  if (getCurrentUser()) switchView("settings");
  else signInWithGoogle().catch((e) => toast(e.message));
});
$("googleSignInBtn").addEventListener("click", () => {
  signInWithGoogle().catch((e) => toast(e.message));
});
$("googleSignOutBtn").addEventListener("click", () => {
  signOutGoogle().catch((e) => toast(e.message));
});
$("syncNowBtn").addEventListener("click", async () => {
  const ok = await syncNow();
  toast(ok ? "Synced with Google account" : "Sync failed");
});
$("syncPrefsList").addEventListener("change", (e) => {
  const cb = e.target.closest("[data-sync-pref]");
  if (!cb) return;
  saveSyncPrefs({ [cb.dataset.syncPref]: cb.checked });
  scheduleCloudPush();
});

onAuthOrSyncChange(({ statusText }) => {
  renderAuthAndSyncUI(statusText);
  renderContinueWatching();
  renderAddonsList();
  renderPluginsList();
  renderDebridForm();
  renderWatchlist();
  renderSettingsForm();
});

// Init
async function init() {
  applyThemeSettings();
  renderAuthAndSyncUI();
  initAuthAndSync().catch(() => {});
  const health = await checkBackendHealth();
  const badge = $("backendBadge");
  if (health.ok) {
    badge.classList.remove("offline");
    badge.querySelector("span").textContent = health.ffmpeg ? "Proxy + FFmpeg Ready" : "Proxy Ready";
  } else {
    badge.classList.add("offline");
    badge.querySelector("span").textContent = "Static Mode";
  }
  await loadHome();
}

init();

/**
 * NAVVORA CINEMA — multilingual TMDB catalogue
 * Categories use each movie's original language:
 * Telugu (te), Tamil (ta), Hindi (hi), Hollywood/English (en), Malayalam (ml), Kannada (kn).
 */
const TMDB_API_KEY = "032bb4acd80291322ea323660fde75bf";
const BOT_USERNAME = "navvorabot";
  const FILE_API_BASE = "https://filebot-2wxx.onrender.com";

(() => {
  const $ = id => document.getElementById(id);
  const CATEGORIES = {
    telugu: { label: "Telugu", language: "te", title: "Latest Telugu Movies", country: "IN" },
    tamil: { label: "Tamil", language: "ta", title: "Latest Tamil Movies", country: "IN" },
    hindi: { label: "Hindi", language: "hi", title: "Latest Hindi Movies", country: "IN" },
    hollywood: { label: "Hollywood", language: "en", title: "Latest Hollywood Movies" },
    malayalam: { label: "Malayalam", language: "ml", title: "Latest Malayalam Movies", country: "IN" },
    kannada: { label: "Kannada", language: "kn", title: "Latest Kannada Movies", country: "IN" }
  };

  let heroItems = [];
  let heroIndex = 0;
  let heroTimer = null;
  const searchTimers = { top: null, bottom: null };
  const searchCache = new Map();
  const searchControllers = new Map();
  let lastQuery = "";
  let loadingMore = false;
  const state = { category: "telugu" };

  Object.keys(CATEGORIES).forEach(key => {
    state[key] = { items: [], page: 1, totalPages: 1, seen: new Set(), loaded: false, loading: false };
  });

  const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));

  // Normalize legacy Telegram captions before showing or grouping file editions.
  const cleanFileLabel = value => String(value ?? "")
    .replace(/@[A-Za-z0-9_]{3,}/g, " ")
    .replace(/\\*+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const fileEditionKey = item => cleanFileLabel(item.index_title || item.title)
    .toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const groupDuplicateFileEditions = items => {
    const groups = new Map();
    for (const item of items || []) {
      const key = fileEditionKey(item);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, { ...item, _navvoraLinks: [], _navvoraItems: [] });
      const group = groups.get(key);
      group._navvoraItems.push(item);
      const url = String(item.bot_url || "");
      if (/^https:\/\/t\.me\/[A-Za-z0-9_]+\?start=[A-Za-z0-9_-]+$/.test(url) && !group._navvoraLinks.includes(url)) {
        group._navvoraLinks.push(url);
      }
      if (!group.size && item.size) group.size = item.size;
      if (!group.quality && item.quality) group.quality = item.quality;
      group.languages = [...new Set([...(group.languages || []), ...(Array.isArray(item.languages) ? item.languages : [])])];
      group.file_count = Math.max(Number(group.file_count || 0), Number(item.file_count || 0));
    }
    return [...groups.values()];
  };

  function siteBotPayload(title) {
    const words = String(title || "").trim().toLowerCase().match(/[^\W_]+/g) || [];
    const clean = words.filter(w => /^[a-z0-9]+$/i.test(w)).slice(0, 8);
    return clean.length ? "q_" + clean.join("_") : "";
  }

  function botLink(movie) {
    return "https://t.me/" + BOT_USERNAME + "?start=" + encodeURIComponent(movie.bot_payload || "");
  }

  function filePageLink(movie) {
    const params = new URLSearchParams({ title: movie.title || "", bot: botLink(movie) });
    return "files.html?" + params.toString();
  }

  function siteMovieItem(row) {
    const title = row.title || row.original_title || "Untitled";
    const release = row.release_date || "";
    return {
      id: Number(row.id || 0),
      title,
      year: release.length >= 4 ? release.substring(0, 4) : "",
      release_date: release,
      language: (row.original_language || "").toLowerCase(),
      poster: row.poster_path ? "https://image.tmdb.org/t/p/w500" + row.poster_path : "",
      backdrop: row.backdrop_path ? "https://image.tmdb.org/t/p/w1280" + row.backdrop_path : "",
      overview: row.overview || "",
      rating: Number(row.vote_average || 0),
      popularity: Number(row.popularity || 0),
      bot_payload: siteBotPayload(title) || siteBotPayload(row.original_title || "")
    };
  }

  function card(movie) {
    movieCache.set(Number(movie.id), movie);
    const img = movie.poster
      ? `<img loading="lazy" src="${esc(movie.poster)}" alt="${esc(movie.title)} poster" onerror="this.outerHTML='<div class=&quot;fallback&quot;>${esc(movie.title)}</div>'">`
      : `<div class="fallback">${esc(movie.title)}</div>`;
    const saved = isSaved(movie.id);
    return `
      <article class="movie-shell" data-movie-id="${movie.id}">
        <a class="movie" href="${filePageLink(movie)}" title="Explore ${esc(movie.title)} on Navvora">
          <div class="poster">
            ${img}
            <span class="rating">★ ${Number(movie.rating || 0).toFixed(1)}</span>
            <span class="poster-hint">VIEW DETAILS</span>
          </div>
          <h3>${esc(movie.title)}</h3>
          <p class="meta">${esc(movie.year || "Year N/A")} · ${esc((movie.language || "").toUpperCase())}</p>
        </a>
        <button class="details-trigger" type="button" data-details-id="${movie.id}" aria-label="View details for ${esc(movie.title)}">ⓘ</button>
        <button class="save-movie ${saved ? "saved" : ""}" type="button" data-save-id="${movie.id}" aria-label="${saved ? "Remove from" : "Add to"} watchlist">${saved ? "♥ SAVED" : "＋ WATCHLIST"}</button>
      </article>`;
  }

  const WATCHLIST_KEY = "navvora_watchlist_v1";
  const movieCache = new Map();
  let activeModalMovie = null;
  let modalReturnFocus = null;

  function readWatchlist() {
    try { return JSON.parse(localStorage.getItem(WATCHLIST_KEY) || "[]"); }
    catch { return []; }
  }
  function isSaved(id) { return readWatchlist().some(item => Number(item.id) === Number(id)); }
  let toastTimer = null;
  function showToast(message) {
    let toast = $("navvoraToast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "navvoraToast";
      toast.className = "navvora-toast";
      toast.setAttribute("role", "status");
      toast.setAttribute("aria-live", "polite");
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("show"), 2200);
  }

  function saveMovie(movie) {
    const list = readWatchlist();
    const exists = list.some(item => Number(item.id) === Number(movie.id));
    const next = exists ? list.filter(item => Number(item.id) !== Number(movie.id)) : [movie, ...list].slice(0, 100);
    localStorage.setItem(WATCHLIST_KEY, JSON.stringify(next));
    showToast(exists ? "Removed from your watchlist" : "Added to your watchlist");
    updateWatchlistUI();
    document.querySelectorAll(`[data-save-id="${movie.id}"]`).forEach(button => {
      button.classList.toggle("saved", !exists);
      button.textContent = exists ? "＋ WATCHLIST" : "♥ SAVED";
      button.setAttribute("aria-label", exists ? "Add to watchlist" : "Remove from watchlist");
    });
    if (activeModalMovie && Number(activeModalMovie.id) === Number(movie.id)) {
      $("modalSave").textContent = exists ? "♡ Save to Watchlist" : "♥ Saved to Watchlist";
      $("modalSave").classList.toggle("saved", !exists);
    }
  }
  function updateWatchlistUI() {
    const list = readWatchlist();
    $("watchlistCount").textContent = list.length;
    $("watchlistGrid").innerHTML = list.length
      ? list.map(card).join("")
      : '<div class="empty">Your watchlist is empty. Save movies you want to remember.</div>';
  }
  function findMovie(id) {
    return movieCache.get(Number(id)) || [...Object.keys(CATEGORIES).flatMap(key => state[key].items), ...heroItems, ...readWatchlist()].find(item => Number(item.id) === Number(id));
  }
  function renderMovieFiles(items) {
    const root = $("modalFiles");
    if (!root) return;
    const grouped = groupDuplicateFileEditions(items);
    if (!grouped.length) {
      root.innerHTML = '<div class="files-empty">No matching Telegram files are indexed for this title yet.</div>';
      return;
    }
    root.innerHTML = grouped.map(file => {
      const tags = [
        file.quality || "",
        ...(Array.isArray(file.languages) ? file.languages.slice(0, 3).map(x => String(x).toUpperCase()) : []),
        file.season ? "S" + String(file.season).padStart(2, "0") + (file.episode ? "E" + String(file.episode).padStart(2, "0") : "") : "",
        Number(file.file_count || 0) > 1 ? Number(file.file_count) + " files" : "",
        file._navvoraItems.length > 1 ? file._navvoraItems.length + " matching entries" : ""
      ].filter(Boolean);
      const links = file._navvoraLinks;
      return `
        <article class="tg-file-card">
          <div class="tg-file-main">
            <h3>${esc(cleanFileLabel(file.title || file.index_title || "Telegram file"))}</h3>
            <p class="tg-file-index">${esc(cleanFileLabel(file.index_title || ""))}</p>
            <div class="tg-file-tags">${tags.map(tag => `<span>${esc(tag)}</span>`).join("")}</div>
          </div>
          <div class="tg-file-bottom">
            <span class="tg-file-size">${esc(file.size || "Size unavailable")}</span>
            <div class="tg-file-links">${links.length ? links.map((url, i) => `<a class="tg-file-button" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${links.length > 1 ? "➤ &nbsp; Open link " + (i + 1) : "➤ &nbsp; Get on Telegram"}</a>`).join("") : '<span class="tg-file-unavailable">Telegram link unavailable</span>'}</div>
          </div>
        </article>`;
    }).join("");
  }

  async function loadMovieFiles(movie) {
    const root = $("modalFiles");
    if (!root) return;
    root.innerHTML = '<div class="files-loading"><span class="spinner"></span> Finding files in Telegram…</div>';
    try {
      const url = FILE_API_BASE + "/api/files?q=" + encodeURIComponent(movie.title || "");
      const response = await fetch(url, { cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.detail || "Telegram file lookup failed.");
      if (!activeModalMovie || Number(activeModalMovie.id) !== Number(movie.id)) return;
      renderMovieFiles(Array.isArray(data.items) ? data.items : []);
      const count = Array.isArray(data.items) ? data.items.length : 0;
      $("modalFilesCount").textContent = count ? count + " AVAILABLE" : "0 AVAILABLE";
    } catch (error) {
      if (!activeModalMovie || Number(activeModalMovie.id) !== Number(movie.id)) return;
      root.innerHTML = '<div class="files-empty">Telegram file catalogue is temporarily unavailable. You can still search this title in the bot.</div>';
      $("modalFilesCount").textContent = "UNAVAILABLE";
      console.error("Navvora Telegram file lookup failed:", error);
    }
  }

  async function openMovieDetails(movie, trigger) {
    if (!movie) return;
    activeModalMovie = movie;
    modalReturnFocus = trigger || document.activeElement;
    $("movieModal").classList.add("open");
    $("movieModal").setAttribute("aria-hidden", "false");
    document.body.classList.add("modal-open");
    $("modalTitle").textContent = movie.title;
    $("modalOverview").textContent = movie.overview || "No synopsis is available yet.";
    $("modalMeta").textContent = [movie.year, movie.language?.toUpperCase(), "★ " + Number(movie.rating || 0).toFixed(1)].filter(Boolean).join("  ·  ");
    $("modalArt").style.backgroundImage = movie.backdrop ? `url("${movie.backdrop}")` : movie.poster ? `url("${movie.poster}")` : "none";
    $("modalFind").href = botLink(movie);
    $("modalGenres").textContent = "Loading movie details…";
    $("modalCast").textContent = "";
    $("modalSave").textContent = isSaved(movie.id) ? "♥ Saved to Watchlist" : "♡ Save to Watchlist";
    $("modalSave").classList.toggle("saved", isSaved(movie.id));
    let addonWatch = $("modalAddonWatch");
    if (!addonWatch) {
      addonWatch = document.createElement("a");
      addonWatch.id = "modalAddonWatch";
      addonWatch.className = "cta addon-watch-btn";
      addonWatch.textContent = "▶ Watch with Addons";
      addonWatch.target = "_self";
      $("modalSave").parentElement.insertBefore(addonWatch, $("modalSave"));
    }
    const watchParams = new URLSearchParams({ tmdb: String(movie.id), type: "movie", title: movie.title || "Movie" });
    addonWatch.href = "player.html?" + watchParams.toString();
    $("modalFilesCount").textContent = "LOADING";
    loadMovieFiles(movie);
    try {
      const details = await fetchTmdb("/movie/" + encodeURIComponent(movie.id), { append_to_response: "credits" });
      if (!activeModalMovie || Number(activeModalMovie.id) !== Number(movie.id)) return;
      const genres = (details.genres || []).map(item => item.name).slice(0, 4);
      $("modalGenres").innerHTML = genres.map(name => `<span>${esc(name)}</span>`).join("");
      const cast = (details.credits?.cast || []).slice(0, 4).map(person => person.name);
      $("modalCast").textContent = cast.length ? "CAST  ·  " + cast.join("  ·  ") : "";
      if (details.overview) $("modalOverview").textContent = details.overview;
    } catch (error) {
      $("modalGenres").textContent = "More details are temporarily unavailable.";
    }
  }
  function closeMovieDetails() {
    $("movieModal").classList.remove("open");
    $("movieModal").setAttribute("aria-hidden", "true");
    document.body.classList.remove("modal-open");
    activeModalMovie = null;
    if (modalReturnFocus && typeof modalReturnFocus.focus === "function") modalReturnFocus.focus();
  }
  function setupMovieActions(root) {
    root.addEventListener("click", event => {
      const detailsButton = event.target.closest("[data-details-id]");
      if (detailsButton) {
        event.preventDefault();
        event.stopPropagation();
        const movie = findMovie(detailsButton.dataset.detailsId);
        if (movie) openMovieDetails(movie, detailsButton);
        return;
      }
      const saveButton = event.target.closest("[data-save-id]");
      if (saveButton) {
        event.preventDefault();
        event.stopPropagation();
        const movie = findMovie(saveButton.dataset.saveId);
        if (movie) saveMovie(movie);
        return;
      }
      const shell = event.target.closest(".movie-shell");
      if (shell && !event.target.closest("a")) {
        const movie = findMovie(shell.dataset.movieId);
        if (movie) openMovieDetails(movie, event.target);
      }
    });
    root.addEventListener("contextmenu", event => {
      const shell = event.target.closest(".movie-shell");
      if (shell) {
        event.preventDefault();
        const movie = findMovie(shell.dataset.movieId);
        if (movie) openMovieDetails(movie, event.target);
      }
    });
  }

  async function fetchTmdb(endpoint, params = {}) {
    if (!TMDB_API_KEY || TMDB_API_KEY === "YOUR_TMDB_API_KEY_HERE") {
      throw new Error("Please add your TMDB API key in app.js.");
    }
    const url = new URL("https://api.themoviedb.org/3" + endpoint);
    url.searchParams.set("api_key", TMDB_API_KEY);
    url.searchParams.set("language", "en-US");
    Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));
    const response = await fetch(url.toString());
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.status_message || `TMDB API error (${response.status})`);
    }
    return response.json();
  }

  function discoverParams(category, page = 1) {
    const config = CATEGORIES[category];
    const today = new Date().toISOString().split("T")[0];
    const params = {
      include_adult: "false",
      include_video: "false",
      with_original_language: config.language,
      sort_by: "primary_release_date.desc",
      "release_date.lte": today,
      "vote_count.gte": category === "telugu" || category === "tamil" || category === "hindi" ? 1 : 10,
      page
    };
    if (config.country) params.with_origin_country = config.country;    return params;
  }

  function showHero(index) {
    if (!heroItems.length) return;
    heroIndex = (index + heroItems.length) % heroItems.length;
    const movie = heroItems[heroIndex];
    $("heroTitle").textContent = movie.title;
    $("heroOverview").textContent = movie.overview || `${movie.year || ""} · Discover this movie on Navvora.`;
    const backdrop = movie.backdrop || movie.poster;
    $("heroBg").style.backgroundImage = backdrop ? `url("${backdrop.replace(/"/g, "%22")}")` : "";
    $("heroOpen").href = filePageLink(movie);
    if (movie.poster) {
      $("heroPoster").src = movie.poster;
      $("heroPoster").alt = movie.title + " Poster";
    }
    $("heroRating").textContent = "★ " + Number(movie.rating || 0).toFixed(1);
    $("heroDub").style.display = "none";
    $("heroMeta").innerHTML = `
      <span>★ ${Number(movie.rating || 0).toFixed(1)}</span>
      <span>${esc(movie.year || "N/A")}</span>
      <span>${esc((movie.language || "").toUpperCase())}</span>`;
    $("heroThumbs").innerHTML = heroItems.map((item, i) => `
      <button class="hero-thumb ${i === heroIndex ? "active" : ""}" aria-label="Show ${esc(item.title)}" data-dot="${i}" title="${esc(item.title)}">
        <img src="${esc(item.poster)}" alt="${esc(item.title)}">
      </button>`).join("");
    $("heroThumbs").querySelectorAll("button").forEach(button => {
      button.addEventListener("click", () => {
        showHero(Number(button.dataset.dot));
        restartHero();
      });
    });
  }

  function restartHero() {
    clearInterval(heroTimer);
    if (heroItems.length > 1) heroTimer = setInterval(() => showHero(heroIndex + 1), 5200);
  }

  function renderGrid() {
    const current = state[state.category];
    $("latestGrid").innerHTML = current.items.length
      ? current.items.map(card).join("")
      : current.loading
        ? '<div class="empty">Loading movies…</div>'
        : '<div class="empty">No movies found in this section right now.</div>';
    $("movieCount").textContent = current.items.length + " MOVIES";
    const button = $("loadMore");
    const hasMore = current.page < current.totalPages;
    button.disabled = current.loading || loadingMore || !current.loaded || !hasMore;
    button.innerHTML = current.loading
      ? '<span class="spinner"></span> LOADING MOVIES'
      : hasMore ? '<span class="arrow">＋</span> LOAD 7 MORE MOVIES' : "YOU’RE ALL CAUGHT UP ✓";
  }

  function updateTabs() {
    Object.keys(CATEGORIES).forEach(category => {
      const button = $("tab" + category[0].toUpperCase() + category.slice(1));
      const active = category === state.category;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    $("sectionTitle").textContent = CATEGORIES[state.category].title;
  }

  async function loadCategory(category, reset = false) {
    const current = state[category];
    if (current.loading) return;
    if (!reset && current.loaded) return;
    current.loading = true;
    if (reset) {
      current.items = [];
      current.page = 1;
      current.totalPages = 1;
      current.seen.clear();
      current.loaded = false;
    }
    if (state.category === category) renderGrid();

    try {
      const data = await fetchTmdb("/discover/movie", discoverParams(category, 1));
      const rows = (data.results || [])
        .filter(row => row.id && row.poster_path)
        .map(siteMovieItem);
      current.items = rows;
      current.page = 1;
      current.totalPages = Number(data.total_pages || 1);
      rows.forEach(movie => current.seen.add(movie.id));
      current.loaded = true;
      if (state.category === category) renderGrid();
      return rows;
    } catch (error) {
      if (state.category === category) {
        $("latestGrid").innerHTML = `<div class="empty">${esc(error.message || "Could not load movies. Please try again.")}</div>`;
        $("loadMore").disabled = true;
      }
      console.error("Navvora category load failed:", category, error);
      return [];
    } finally {
      current.loading = false;
      if (state.category === category) renderGrid();
    }
  }

  async function switchCategory(category) {
    if (!CATEGORIES[category] || state.category === category) return;
    state.category = category;
    updateTabs();
    renderGrid();
    if (!state[category].loaded) await loadCategory(category);
  }

  async function loadFeatured() {
    // Start the default catalogue immediately; do not wait for the hero request.
    loadCategory(state.category);

    // One fresh TMDB request is enough to populate the Indian-cinema hero.
    try {
      const today = new Date().toISOString().split("T")[0];
      const recent = new Date();
      recent.setMonth(recent.getMonth() - 18);
      const fromDate = recent.toISOString().split("T")[0];
      const data = await fetchTmdb("/discover/movie", {
        include_adult: "false",
        include_video: "false",
        with_origin_country: "IN",
        "release_date.gte": fromDate,
        "release_date.lte": today,
        "vote_count.gte": "5",
        sort_by: "primary_release_date.desc",
        page: 1
      });

      const unique = new Map();
      (data.results || [])
        .filter(row => row.id && row.poster_path && row.original_language !== "en")
        .map(siteMovieItem)
        .forEach(movie => unique.set(movie.id, movie));

      heroItems = [...unique.values()]
        .sort((a, b) =>
          (b.release_date || "").localeCompare(a.release_date || "") ||
          b.popularity - a.popularity
        )
        .slice(0, 6);

      if (heroItems.length) {
        showHero(0);
        restartHero();
      }
    } catch (error) {
      console.error("Navvora Indian featured movies failed:", error);
      $("heroTitle").textContent = "Discover the latest Indian movies";
      $("heroOverview").textContent = "Featured movies are temporarily unavailable. Please refresh to try again.";
    }
  }

  async function loadMore() {
    if (loadingMore) return;
    const category = state.category;
    const current = state[category];
    if (!current.loaded || current.page >= current.totalPages) return;
    loadingMore = true;
    renderGrid();
    try {
      const nextPage = current.page + 1;
      const data = await fetchTmdb("/discover/movie", discoverParams(category, nextPage));
      const rows = (data.results || [])
        .filter(row => row.id && row.poster_path)
        .map(siteMovieItem);
      const fresh = rows.filter(movie => !current.seen.has(movie.id));
      fresh.forEach(movie => current.seen.add(movie.id));
      current.items.push(...fresh);
      current.page = nextPage;
      current.totalPages = Number(data.total_pages || current.totalPages);
    } catch (error) {
      console.error("Navvora load more failed:", error);
      $("loadMore").textContent = "RETRY · LOAD 7 MORE";
    } finally {
      loadingMore = false;
      if (state.category === category) renderGrid();
    }
  }

  function searchResultButton(movie) {
    movieCache.set(Number(movie.id), movie);
    const poster = movie.poster
      ? `<img loading="lazy" src="${esc(movie.poster)}" alt="" onerror="this.style.display='none'">`
      : '<span class="search-result-fallback">NV</span>';
    return `
      <button class="search-result" type="button" data-search-select="${Number(movie.id)}">
        <span class="search-result-poster">${poster}</span>
        <span class="search-result-copy">
          <strong>${esc(movie.title)}</strong>
          <span>${esc(movie.year || "Year unavailable")} · ${esc((movie.language || "—").toUpperCase())}</span>
          <small>★ ${Number(movie.rating || 0).toFixed(1)} · TMDB match</small>
        </span>
        <span class="search-result-open">VIEW →</span>
      </button>`;
  }

  function rankSearchResults(items, query) {
    const needle = query.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const score = movie => {
      const title = String(movie.title || "").toLocaleLowerCase();
      const original = String(movie.original_title || "").toLocaleLowerCase();
      const normalizedTitle = title.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
      const normalizedOriginal = original.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
      if (normalizedTitle === needle || normalizedOriginal === needle) return 100000;
      if (normalizedTitle.startsWith(needle) || normalizedOriginal.startsWith(needle)) return 50000;
      if (normalizedTitle.includes(needle) || normalizedOriginal.includes(needle)) return 25000;
      return Number(movie.popularity || 0);
    };
    return items.sort((a, b) => score(b) - score(a) || b.popularity - a.popularity);
  }

  async function search(query, source) {
    const isTop = source === "top";
    const stateEl = isTop ? $("topSearchState") : $("searchState");
    const sectionEl = isTop ? $("topSearchSection") : $("searchSection");
    const gridEl = isTop ? $("topSearchGrid") : $("searchGrid");
    const normalized = query.trim().replace(/\s+/g, " ");
    if (normalized.length < 2) {
      sectionEl.classList.remove("show");
      stateEl.textContent = "";
      gridEl.innerHTML = "";
      return;
    }

    const cacheKey = normalized.toLocaleLowerCase();
    const cached = searchCache.get(cacheKey);
    if (cached && Date.now() - cached.time < 5 * 60 * 1000) {
      gridEl.innerHTML = cached.items.length
        ? cached.items.map(searchResultButton).join("")
        : '<div class="empty">No close matches yet. Try the original title or a shorter spelling.</div>';
      sectionEl.classList.add("show");
      stateEl.textContent = cached.items.length ? cached.items.length + " MATCHES" : "NO MATCH";
      return;
    }

    const previous = searchControllers.get(source);
    if (previous) previous.abort();
    const controller = new AbortController();
    searchControllers.set(source, controller);
    stateEl.textContent = "SEARCHING TMDB…";
    sectionEl.classList.add("show");
    gridEl.innerHTML = '<div class="search-loading"><span class="spinner"></span> Finding the closest movie titles…</div>';

    try {
      const data = await fetchTmdb("/search/movie", {
        query: normalized,
        include_adult: "false",
        page: 1
      });
      if (controller.signal.aborted) return;
      const currentQuery = (isTop ? $("topSearch").value : $("search").value).trim().replace(/\s+/g, " ");
      if (normalized !== currentQuery) return;

      const results = rankSearchResults((data.results || [])
        .filter(row => row.id)
        .map(siteMovieItem), normalized).slice(0, 12);
      searchCache.set(cacheKey, { time: Date.now(), items: results });
      gridEl.innerHTML = results.length
        ? results.map(searchResultButton).join("")
        : '<div class="empty">No close matches yet. Try the original title, an alternate spelling or fewer words.</div>';
      stateEl.textContent = results.length ? results.length + " MATCHES · SELECT THE RIGHT TITLE" : "NO MATCH";
    } catch (error) {
      if (controller.signal.aborted) return;
      gridEl.innerHTML = '<div class="empty">Search is temporarily unavailable. Please try again.</div>';
      stateEl.textContent = "SEARCH ERROR";
      console.error("Navvora TMDB search failed:", error);
    }
  }

  function setupSearchInput(input, source) {
    input.addEventListener("input", () => {
      const query = input.value.trim();
      if (source === "top") $("search").value = query;
      else $("topSearch").value = query;
      clearTimeout(searchTimers[source]);
      if (query.length < 2) {
        search(query, source);
        return;
      }
      searchTimers[source] = setTimeout(() => search(query, source), 260);
    });
  }

  function setupSearchSelection(root) {
    root.addEventListener("click", event => {
      const button = event.target.closest("[data-search-select]");
      if (!button) return;
      const movie = findMovie(button.dataset.searchSelect);
      if (movie) openMovieDetails(movie, button);
    });
  }

  Object.keys(CATEGORIES).forEach(category => {
    const button = $("tab" + category[0].toUpperCase() + category.slice(1));
    button.addEventListener("click", () => switchCategory(category));
  });
  setupMovieActions($("latestGrid"));
  setupMovieActions($("topSearchGrid"));
  setupMovieActions($("searchGrid"));
  setupSearchSelection($("topSearchGrid"));
  setupSearchSelection($("searchGrid"));
  setupMovieActions($("watchlistGrid"));
  $("watchlistBtn").addEventListener("click", () => {
    const section = $("watchlistSection");
    section.hidden = !section.hidden;
    updateWatchlistUI();
    if (!section.hidden) section.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  $("closeWatchlist").addEventListener("click", () => { $("watchlistSection").hidden = true; });
  $("surpriseBtn").addEventListener("click", () => {
    const items = state[state.category].items;
    if (!items.length) { $("latest").scrollIntoView({ behavior: "smooth" }); return; }
    const choice = items[Math.floor(Math.random() * items.length)];
    openMovieDetails(choice, $("surpriseBtn"));
  });
  $("modalClose").addEventListener("click", closeMovieDetails);
  $("movieModal").addEventListener("click", event => { if (event.target === $("movieModal")) closeMovieDetails(); });
  document.addEventListener("keydown", event => { if (event.key === "Escape" && $("movieModal").classList.contains("open")) closeMovieDetails(); });
  $("modalSave").addEventListener("click", () => { if (activeModalMovie) saveMovie(activeModalMovie); });
  updateWatchlistUI();

  // Lightweight navigation helpers: reading progress, back-to-top and "/" search shortcut.
  const progress = document.createElement("div");
  progress.className = "navvora-progress";
  progress.setAttribute("aria-hidden", "true");
  document.body.appendChild(progress);
  const topButton = document.createElement("button");
  topButton.className = "navvora-top";
  topButton.type = "button";
  topButton.textContent = "↑";
  topButton.setAttribute("aria-label", "Back to top");
  document.body.appendChild(topButton);
  topButton.addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));

  let scrollTicking = false;
  window.addEventListener("scroll", () => {
    if (scrollTicking) return;
    scrollTicking = true;
    window.requestAnimationFrame(() => {
      const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
      const percent = maxScroll > 0 ? (window.scrollY / maxScroll) * 100 : 0;
      progress.style.width = percent + "%";
      topButton.classList.toggle("visible", window.scrollY > 520);
      const header = document.querySelector("header");
      if (header) header.classList.toggle("is-scrolled", window.scrollY > 12);
      scrollTicking = false;
    });
  }, { passive: true });

  document.addEventListener("keydown", event => {
    const target = event.target;
    const typing = target && (target.matches("input, textarea, select") || target.isContentEditable);
    if (event.key === "/" && !typing && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      $("topSearch").focus();
      $("topSearch").scrollIntoView({ behavior: "smooth", block: "center" });
    }
  });

  $("loadMore").addEventListener("click", loadMore);
  setupSearchInput($("topSearch"), "top");
  setupSearchInput($("search"), "bottom");

  updateTabs();
  renderGrid();
  loadFeatured();
})();
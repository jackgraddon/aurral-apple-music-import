import { readFile, writeFile, mkdir, statfs } from "node:fs/promises";
import { createHash } from "node:crypto";

const ID = "apple-music-import";
const APPLE = "https://api.music.apple.com/v1";
const LIKED_NOTE = "Aurral doesn't let plugins mark favorites, so open the \"Apple Music - Liked Songs\" playlist and like the songs there yourself.";
const SPECIAL = {
  "library-songs": { name: "Apple Music - Library Songs", url: "https://music.apple.com/library/songs" },
  "liked-songs": { name: "Apple Music - Liked Songs", url: "https://music.apple.com/library/favorites" },
  "saved-albums": { name: "Apple Music - Saved Albums", url: "https://music.apple.com/library/albums" },
};

function parseConnection(raw) {
  const text = String(raw || "").replace(/\\\r?\n/g, " ");
  const grab = (re) => { const m = text.match(re); return m ? m[1].trim().replace(/^["']|["']$/g, "") : null; };
  const user =
    grab(/media-user-token["']?\s*[:=]\s*["']?([^\s"';]+)/i) ||
    grab(/music-user-token["']?\s*[:=]\s*["']?([^\s"';]+)/i) ||
    (/^[A-Za-z0-9+/=_-]{60,}$/.test(text.trim()) ? text.trim() : null);
  const dev = grab(/authorization["']?\s*[:=]\s*["']?Bearer\s+(eyJ[\w.-]+)/i);
  return { user, dev };
}

let scraped;
async function webPlayerToken() {
  if (scraped) return scraped;
  const home = await (await fetch("https://music.apple.com/us/browse")).text();
  const scripts = [...home.matchAll(/src="(\/assets\/[^"]+\.js)"/g)].map((m) => m[1]);
  scripts.sort((x, y) => (/index/.test(y) ? 1 : 0) - (/index/.test(x) ? 1 : 0));
  for (const p of scripts.slice(0, 8)) {
    const js = await (await fetch("https://music.apple.com" + p)).text();
    for (const m of js.match(/eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{20,}/g) || []) {
      try {
        const claims = JSON.parse(Buffer.from(m.split(".")[1], "base64url").toString());
        if (claims.iss && claims.exp * 1000 > Date.now()) return (scraped = m);
      } catch {}
    }
  }
  throw new Error("Couldn't find the Apple Music web player's token. Paste a copied request that includes the Authorization header instead");
}

function client(s, dev) {
  const parsed = parseConnection(s.connection);
  if (!parsed.user && /-X\s+['"]?OPTIONS|access-control-request/i.test(String(s.connection))) throw new Error("That is a preflight (OPTIONS) request, which carries no token. In the Network tab pick a request whose Method is GET (for example one named storefront, library or playlists), then Copy as cURL");
  if (!parsed.user) throw new Error("No media-user-token found. Paste a copied request (cURL or headers) from music.apple.com, or the token itself");
  // A Bearer token pasted with the cURL expires after a few weeks; the media-user-token lasts months.
  const exp = (() => { try { return JSON.parse(Buffer.from(parsed.dev.split(".")[1], "base64url").toString()).exp * 1000; } catch { return 0; } })();
  let pasted = parsed.dev && (!exp || exp > Date.now() + 3600 * 1000) ? parsed.dev : null; // unreadable expiry: keep it, the 401 retry covers it
  const get = async (path, tolerate) => {
    const token = pasted || dev || (dev = await webPlayerToken());
    const headers = { Authorization: `Bearer ${token}`, "Media-User-Token": parsed.user, Origin: "https://music.apple.com", Referer: "https://music.apple.com/" };
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await fetch(path.startsWith("http") ? path : path.startsWith("/v1/") ? "https://api.music.apple.com" + path : APPLE + path, { headers });
      if (r.status === 429) { await new Promise((x) => setTimeout(x, 1500 * (attempt + 1))); continue; }
      if ((r.status === 401 || r.status === 403) && pasted) { pasted = null; return get(path, tolerate); }
      if (r.status === 401 || r.status === 403) { scraped = null; throw new Error(`Apple refused the login (${r.status}). Sign in at music.apple.com again and paste a fresh copied request`); }
      if (!r.ok) {
        if (tolerate) return null;
        throw new Error(`Apple Music answered ${r.status} for ${path.split("?")[0]}`);
      }
      return r.json();
    }
    if (tolerate) return null;
    throw new Error("Apple Music kept rate limiting the request");
  };
  const pool = async (jobs, n) => {
    const out = new Array(jobs.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, async () => {
      while (next < jobs.length) { const i = next++; out[i] = await jobs[i](); }
    }));
    return out;
  };
  const all = async (path) => {
    let first = await get(path, true);
    if (!first && path.includes("include=catalog")) first = await get(path.replace(/[?&]include=catalog/, ""), true);
    if (!first) { console.warn(`Apple Music has nothing at ${path.split("?")[0]} (404). Treating it as empty`); return []; }
    const out = [...(first.data || [])];
    const total = first.meta?.total;
    if (total && total > out.length && first.next && !/[?&]offset=/.test(path)) {
      // Fetch the remaining pages side by side: much faster on big libraries.
      const step = out.length;
      const offsets = [];
      for (let o = step; o < total && offsets.length < 600; o += step) offsets.push(o);
      const pages = await pool(offsets.map((o) => async () => {
        let page = null;
        for (let t = 0; t < 3 && !page; t++) {
          if (t) await new Promise((x) => setTimeout(x, 1000 * t));
          page = await get(`${path}${sep(path)}offset=${o}`, true);
        }
        if (!page) throw new Error(`Apple Music failed part-way through ${path.split("?")[0]}`);
        return page.data || [];
      }), 4);
      for (const d of pages) out.push(...d);
      return out;
    }
    let next = first.next || null;
    for (let i = 0; next && i < 400; i++) {
      const page = await get(next);
      out.push(...(page.data || []));
      next = page.next || null;
    }
    return out;
  };
  return { get, all, pool };
}

const sep = (p) => (p.includes("?") ? "&" : "?");

function toTrack(item) {
  const a = item.attributes || {};
  const cat = item.relationships?.catalog?.data?.[0]?.attributes;
  const title = a.name || cat?.name;
  const artist = a.artistName || cat?.artistName;
  if (!title || !artist) return null;
  return {
    artist,
    title,
    album: a.albumName || cat?.albumName || null,
    durationMs: a.durationInMillis || cat?.durationInMillis || null,
    _url: cat?.url || null,
    _isrc: cat?.isrc || null,
  };
}

function dedupe(tracks) {
  const seen = new Set();
  return tracks.filter((t) => {
    const k = `${t.artist}\u0000${t.title}`.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// Apple artwork is a URL template: https://.../{w}x{h}bb.jpg
const artUrl = (art, size = 1200) => (art?.url ? art.url.replace("{w}", size).replace("{h}", size).replace("{f}", "jpg") : null);

const strip = (t) => ({ artist: t.artist, title: t.title, album: t.album, durationMs: t.durationMs });

async function libraryAlbums(c) {
  return c.all(`/me/library/albums?limit=100&include=catalog`);
}

async function albumTracks(c, albums) {
  // One request per album, several at once: 900+ albums must fit in Aurral's 2-minute import limit.
  const lists = await c.pool(albums.map((al) => async () => {
    const page = await c.get(`/me/library/albums/${al.id}/tracks?limit=100`, true);
    return (page?.data || []).map(toTrack).filter(Boolean);
  }), 10);
  return lists.flat();
}

async function librarySongs(c) {
  return (await c.all(`/me/library/songs?limit=100&include=catalog`)).map((i) => ({ item: i, track: toTrack(i) })).filter((x) => x.track);
}

async function likedSongs(c) {
  // Newer Apple Music keeps liked songs in a "Favorite Songs" playlist: one cheap read.
  const lists = await c.all(`/me/library/playlists?limit=100`);
  const fav = lists.find((p) => /^favou?rite songs$/i.test(p.attributes?.name || ""));
  if (fav) {
    const items = await c.all(`/me/library/playlists/${fav.id}/tracks?limit=100&include=catalog`);
    const tracks = dedupe(items.map(toTrack).filter(Boolean));
    if (tracks.length) return tracks;
  }
  const songs = await librarySongs(c);
  const chunks = [];
  for (let i = 0; i < songs.length; i += 100) chunks.push(songs.slice(i, i + 100));
  const results = await c.pool(chunks.map((chunk) => async () => {
    const res = await c.get(`/me/ratings/library-songs?ids=${chunk.map((x) => x.item.id).join(",")}`, true);
    const loved = new Set((res?.data || []).filter((r) => r.attributes?.value === 1).map((r) => r.id));
    return chunk.filter((x) => loved.has(x.item.id)).map((x) => x.track);
  }), 6);
  return dedupe(results.flat());
}

async function playlistTracks(c, id) {
  if (id.startsWith("pl.u-") || id.startsWith("pl.")) {
    const sf = await storefrontOf(c);
    let items;
    try {
      items = await c.all(`/catalog/${sf}/playlists/${id}/tracks?limit=100`);
    } catch {
      items = [];
    }
    return dedupe(items.map(toTrack).filter(Boolean));
  }
  const items = await c.all(`/me/library/playlists/${id}/tracks?limit=100&include=catalog`);
  return dedupe(items.map(toTrack).filter(Boolean));
}

let sfCache;
async function storefrontOf(c, s) {
  if (s?.storefront) return String(s.storefront).trim().toLowerCase();
  if (sfCache) return sfCache;
  const r = await c.get("/me/storefront");
  return (sfCache = r?.data?.[0]?.id || "us");
}

async function resolve(c, s, url) {
  const u = new URL(url);
  const parts = u.pathname.split("/").filter(Boolean);
  const i = parts.indexOf("library");
  if (i >= 0) {
    const kind = parts[i + 1];
    const id = parts[i + 2];
    if (kind === "songs") return { name: SPECIAL["library-songs"].name, tracks: dedupe((await librarySongs(c)).map((x) => x.track)) };
    if (kind === "favorites") return { name: SPECIAL["liked-songs"].name, tracks: await likedSongs(c) };
    if (kind === "albums" && !id) return { name: SPECIAL["saved-albums"].name, tracks: dedupe(await albumTracks(c, await libraryAlbums(c))) };
    if (kind === "playlist" && id) {
      const meta = await c.get(`/me/library/playlists/${id}?include=catalog`);
      const a = meta.data?.[0];
      // A playlist saved from Apple Music carries its cover on the catalog copy.
      const art = a?.attributes?.artwork || a?.relationships?.catalog?.data?.[0]?.attributes?.artwork;
      return { name: a?.attributes?.name || "Apple Music playlist", tracks: await playlistTracks(c, id), art };
    }
    throw new Error("Paste a link to one playlist (open it at music.apple.com and copy the address bar), or music.apple.com/library/favorites, /library/songs or /library/albums");
  }
  const m = u.pathname.match(/(pl\.[A-Za-z0-9._-]+)/);
  if (m) {
    const sf = parts[0] && parts[0].length === 2 ? parts[0] : await storefrontOf(c, s);
    const meta = await c.get(`/catalog/${sf}/playlists/${m[1]}`);
    const items = await c.all(`/catalog/${sf}/playlists/${m[1]}/tracks?limit=100`);
    return { name: meta.data?.[0]?.attributes?.name || "Apple Music playlist", tracks: dedupe(items.map(toTrack).filter(Boolean)), art: meta.data?.[0]?.attributes?.artwork };
  }
  throw new Error("Paste a link from import-links.txt or an Apple Music playlist link");
}

async function inventory(c, s, withAlbums = true) {
  const playlists = (await c.all(`/me/library/playlists?limit=100`)).map((p) => ({
    id: p.id,
    name: p.attributes?.name || p.id,
    url: `https://music.apple.com/library/playlist/${p.id}`,
    // Playlists saved from Apple Music or other people can't be edited; ones you made can.
    kind: p.attributes?.canEdit === false ? "saved" : "created",
  }));
  const albums = withAlbums ? await libraryAlbums(c) : [];
  return { playlists, albums };
}

async function writeInventory(dataFolder, inv) {
  await mkdir(dataFolder, { recursive: true });
  await writeFile(`${dataFolder}/inventory.json`, JSON.stringify(inv, null, 2));
  const lines = ["# Apple Music collections. Paste any link into Aurral > Import playlist.", ""];
  for (const v of Object.values(SPECIAL)) lines.push(`${v.name}\n  ${v.url}`);
  lines.push("", "# Playlists you created");
  for (const p of inv.playlists.filter((x) => x.kind === "created")) lines.push(`${p.name}\n  ${p.url}`);
  lines.push("", "# Playlists you saved");
  for (const p of inv.playlists.filter((x) => x.kind === "saved")) lines.push(`${p.name}\n  ${p.url}`);
  lines.push("", "# Saved albums");
  for (const a of inv.albums) lines.push(`${a.attributes?.artistName} - ${a.attributes?.name}`);
  await writeFile(`${dataFolder}/import-links.txt`, lines.join("\n") + "\n");
}

async function readState(dataFolder) {
  try { return JSON.parse(await readFile(`${dataFolder}/state.json`, "utf8")); } catch { return { imported: {}, requested: {} }; }
}

async function aurral(api, method, path, body) {
  const r = await fetch(api.url + path, {
    method,
    headers: { "X-Api-Key": api.key, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { ok: r.ok, status: r.status, data };
}

const all = (s) => !!s.importEverything;
const on = (s, key) => all(s) || !!s[key];

function wantsPlaylist(s, p) {
  if (!on(s, p.kind === "saved" ? "importSavedPlaylists" : "importCreatedPlaylists")) return false;
  const words = String(s.playlistFilter || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  return !words.length || words.some((w) => p.name.toLowerCase().includes(w) || p.id.toLowerCase() === w);
}

// "unmatched" is retried: older versions gave up without trying a name search.
const settled = (v) => v && !String(v).startsWith("failed") && v !== "unmatched";
const norm = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\(.*?\)|\[.*?\]/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

let nomatchLogged = 0;
const tidy = (t) => norm(String(t || "").replace(/\s+-\s+(ep|single|remastered.*|deluxe.*|expanded.*)$/i, ""));

async function findAlbum(api, name, artist) {
  if (!name) return null;
  const want = tidy(name);
  const a = norm(artist);
  // The artist must really match: same name, or one contains the other (collaborations, "Various Artists").
  const sameArtist = (i) => !a || norm(i.artistName) === a || (a.length >= 4 && norm(i.artistName).includes(a)) || (norm(i.artistName).length >= 4 && a.includes(norm(i.artistName)));
  const close = (t) => { const x = tidy(t); return x === want || (x.length > 2 && want.length > 2 && (x.includes(want) || want.includes(x)) && Math.min(x.length, want.length) / Math.max(x.length, want.length) >= 0.7); };
  for (const q of [`${artist || ""} ${tidy(name)}`.trim(), tidy(name)]) {
    const res = await aurral(api, "GET", `/search?scope=album&limit=10&q=${encodeURIComponent(q)}`);
    const items = res.ok ? res.data?.items || [] : [];
    const hit = items.find((i) => tidy(i.title) === want && sameArtist(i)) || items.find((i) => close(i.title) && sameArtist(i));
    if (hit) return hit;
  }
  if (nomatchLogged++ < 15) console.log(`No match for "${name}" by ${artist}`);
  return null;
}

function note(state, key, artist, name, reason) {
  state.notes = state.notes || {};
  state.notes[key] = { artist, name, reason };
}

// When an album can't be placed safely, request its songs one by one instead.
async function songFallback(api, state, key, artistName, albumName, reason, songsOf, deadline) {
  if (!(state.notes || {})[key]) console.log(`Requesting songs one by one for "${albumName}" by ${artistName}: ${reason}`);
  note(state, key, artistName, albumName, reason);
  let songs = null;
  try { songs = songsOf ? await songsOf() : []; } catch { return false; } // Apple hiccup: try the album again next run
  let made = 0;
  for (const song of songs) {
    if (deadline && Date.now() > deadline) return made > 0; // unfinished: the album is picked up again next run
    if (await requestSong(api, state, song.songKey, song)) made++;
  }
  state.requested[key] = songs.length ? "songs" : "nomatch";
  return made > 0;
}

async function requestAlbum(api, url, state, key, albumName, artistName, songsOf, deadline) {
  if (settled(state.requested[key])) return false;
  const link = await aurral(api, "GET", `/search/link?url=${encodeURIComponent(url)}`);
  let mbid = link.ok ? link.data?.album?.mbid : null;
  let found = null;
  if (!mbid) {
    found = await findAlbum(api, albumName, artistName);
    mbid = found?.id || null;
  }
  if (!mbid) return songFallback(api, state, key, artistName, albumName, "no matching album in MusicBrainz", songsOf, deadline);
  const matched = { apple: `${artistName} - ${albumName}`, mb: `${link.data?.artist?.name || found?.artistName || "?"} - ${link.data?.album?.title || found?.title || "?"}`, via: found ? "name search" : "Apple link" };
  state.matches = state.matches || {};
  state.matches[key] = matched;
  // A single that resolves to a differently named release is usually the album the song is on: get just the song.
  const mbTitle = link.data?.album?.title || found?.title || "";
  if (/\s-\s+single$/i.test(albumName || "") && !sameTitle(albumName, mbTitle)) {
    delete state.matches[key];
    return songFallback(api, state, key, artistName, albumName, `single matched to a different release ("${mbTitle}")`, songsOf, deadline);
  }
  if (found?.inLibrary) { state.requested[key] = "owned"; return false; }
  const have = await aurral(api, "POST", "/library/albums/lookup/batch", { mbids: [mbid] });
  if (have.ok && have.data?.[mbid]?.inLibrary) { state.requested[key] = "owned"; return false; }
  const res = await aurral(api, "POST", "/library/albums/request", {
    albumMbid: mbid,
    albumName: albumName || link.data?.album?.title || found?.title,
    artistMbid: link.data?.artist?.mbid || found?.artistMbid,
    artistName: artistName || link.data?.artist?.name || found?.artistName,
  });
  if (res.status === 422) return songFallback(api, state, key, artistName, albumName, "Aurral says the artist is ambiguous", songsOf, deadline);
  state.requested[key] = res.ok ? "requested" : `failed:${res.status}`;
  if (!res.ok) console.log(`Album request failed (${res.status}): ${artistName} - ${albumName} ${JSON.stringify(res.data).slice(0, 120)}`);
  return res.ok;
}

function toSong(item) {
  const t = toTrack(item);
  if (!t) return null;
  const cat = item.relationships?.catalog?.data?.[0];
  return { ...t, url: cat?.attributes?.url || null, songKey: `song:${cat?.id || item.id}` };
}

const albumIdOf = (url) => (url || "").match(/\/album\/(?:[^/]+\/)?(\d+)/)?.[1] || null;

async function requestSong(api, state, key, song) {
  if (settled(state.requested[key])) return false;
  let ids = {};
  if (song.url) {
    const link = await aurral(api, "GET", `/search/link?url=${encodeURIComponent(song.url)}`);
    if (link.ok) {
      const rg = link.data?.album?.mbid || undefined;
      ids = { trackMbid: link.data?.track?.mbid || undefined, albumMbid: rg, releaseGroupMbid: rg };
    }
  }
  const res = await aurral(api, "POST", "/library/downloads/track", { artistName: song.artist, trackName: song.title, ...ids });
  state.requested[key] = res.ok ? (res.data?.alreadyOwned ? "owned" : "requested") : `failed:${res.status}`;
  return res.ok && !res.data?.alreadyOwned;
}

// Works out what the library needs: whole albums where you saved most of the tracks, single songs otherwise.
async function planLibrary(c, s, inv, state) {
  const albums = new Map();
  const singles = [];
  if (on(s, "importSavedAlbums")) {
    for (const al of inv.albums) {
      const url = al.relationships?.catalog?.data?.[0]?.attributes?.url;
      if (url) albums.set(`album:${al.id}`, { url, name: al.attributes?.name, artist: al.attributes?.artistName, libId: al.id });
    }
  }
  if (on(s, "importSavedSongs")) {
    const songs = (await librarySongs(c)).map((x) => {
      const cat = x.item.relationships?.catalog?.data?.[0];
      return { ...x.track, url: cat?.attributes?.url || null, albumId: albumIdOf(cat?.attributes?.url), songKey: `song:${cat?.id || x.item.id}` };
    });
    const savedAlbumIds = new Set(inv.albums.map((al) => al.relationships?.catalog?.data?.[0]?.id).filter(Boolean));
    const byAlbum = new Map();
    for (const song of songs) {
      const k = song.albumId || `${song.artist}|${song.album}`;
      if (!byAlbum.has(k)) byAlbum.set(k, []);
      byAlbum.get(k).push(song);
    }
    const sf = await storefrontOf(c, s);
    const candidates = [...byAlbum.entries()].filter(([k, v]) => /^\d+$/.test(k) && v.length > 1 && !savedAlbumIds.has(k)).map(([k]) => k);
    const totals = {};
    for (let i = 0; i < candidates.length; i += 100) {
      const chunk = candidates.slice(i, i + 100);
      const res = await c.get(`/catalog/${sf}/albums?ids=${chunk.join(",")}`, true);
      for (const a of res?.data || []) totals[a.id] = a.attributes?.trackCount || 0;
    }
    for (const [k, list] of byAlbum) {
      if (savedAlbumIds.has(k)) continue;
      const total = totals[k] || 0;
      if (total && list.length / total >= 0.5) {
        const first = list[0];
        albums.set(`album:c${k}`, { url: first.url.replace(/\?i=\d+$/, ""), name: first.album, artist: first.artist, songs: list });
      } else {
        for (const song of list) singles.push(song);
      }
    }
  }
  const todoAlbums = [...albums].filter(([k]) => !settled(state.requested[k]));
  const todoSingles = singles.filter((x) => !settled(state.requested[x.songKey]));
  return { todoAlbums, todoSingles };
}

async function gate({ settings, api, libraryFolder }) {
  const now = Date.now();
  if (gate.at && now - gate.at < 15000) return gate.reason;
  let reason = null;
  const maxQ = settings.maxQueued === undefined || settings.maxQueued === "" ? 1000 : Number(settings.maxQueued);
  if (maxQ > 0) {
    // The live download queue. The counts in /playlists/status are a snapshot that can lag far behind.
    let depth = null;
    const live = await aurral(api, "GET", "/requests/page?view=queue&pageSize=1");
    if (live.ok && Number.isFinite(Number(live.data?.total))) depth = Number(live.data.total);
    else {
      const st = await aurral(api, "GET", "/playlists/status");
      if (st.ok) {
        const q = (n) => (Number(n?.pending) || 0) + (Number(n?.downloading) || 0);
        depth = q(st.data.stats) + q(st.data.staticStats) + q(st.data.flowStats);
      }
    }
    if (depth !== null && depth >= maxQ) reason = `Aurral already has ${depth} downloads waiting (limit ${maxQ})`;
  }
  const minGb = settings.minFreeGb === undefined || settings.minFreeGb === "" ? 20 : Number(settings.minFreeGb);
  if (!reason && minGb > 0 && libraryFolder) {
    try {
      const f = await statfs(libraryFolder);
      const free = (f.bavail * f.bsize) / 1e9;
      if (free < minGb) reason = `Only ${Math.round(free)} GB of disk space is free (limit ${minGb} GB)`;
    } catch {}
  }
  gate.at = now;
  gate.reason = reason;
  return reason;
}

async function requestMissing({ c, inv, settings, api, state, dataFolder, libraryFolder, deadline }) {
  const max = Number(settings.maxRequestsPerRun) > 0 ? Number(settings.maxRequestsPerRun) : 500;
  const { todoAlbums, todoSingles } = await planLibrary(c, settings, inv, state);
  const jobs = [
    ...todoAlbums.map(([key, a]) => () => requestAlbum(api, a.url, state, key, a.name, a.artist, a.songs ? async () => a.songs : async () => (await c.all(`/me/library/albums/${a.libId}/tracks?limit=100&include=catalog`)).map(toSong).filter(Boolean), deadline)),
    ...todoSingles.map((song) => () => requestSong(api, state, song.songKey, song)),
  ];
  let tried = 0, made = 0, paused = null;
  const queue = jobs.slice(0, max);
  let next = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (next < queue.length && Date.now() < deadline && !paused) {
      const why = await gate({ settings, api, libraryFolder });
      if (why) { paused = why; break; }
      if (next >= queue.length) break; // another worker took the last job while we waited
      const job = queue[next++];
      tried++;
      if (await job()) made++;
      if (tried % 10 === 0) await writeFile(`${dataFolder}/state.json`, JSON.stringify(state));
    }
  }));
  await writeFile(`${dataFolder}/state.json`, JSON.stringify(state));
  const notes = Object.values(state.notes || {});
  if (notes.length) {
    await writeFile(`${dataFolder}/needs-attention.txt`, "Albums Aurral couldn't place as whole albums (their songs were requested one by one):\n\n" + notes.map((n) => `${n.artist} - ${n.name}  [${n.reason}]`).join("\n") + "\n");
    console.log(`${notes.length} albums could not be matched as whole albums; see needs-attention.txt in the plugin's data folder`);
  }
  if (paused) console.log(`Requests paused: ${paused}. They resume on a later run.`);
  const left = jobs.length - tried;
  const tally = {};
  for (const [k] of todoAlbums) { const v = String(state.requested[k] || "not tried").split(":")[0]; tally[v] = (tally[v] || 0) + 1; }
  for (const x of todoSingles) { const v = String(state.requested[x.songKey] || "not tried").split(":")[0]; tally[v] = (tally[v] || 0) + 1; }
  console.log(`Outcomes for this run's pending items: ${JSON.stringify(tally)}`);
  console.log(`Library requests this run: ${made} new (${todoAlbums.length} albums and ${todoSingles.length} songs were pending before it); about ${left} still waiting`);
  return { made, left };
}

const sha = (buf) => createHash("sha1").update(Buffer.from(buf)).digest("hex");

// Copies each imported playlist's Apple Music cover to Aurral. A cover is only replaced while it is still
// Aurral's own or the one this plugin set: a cover someone changed in Aurral is left alone.
async function syncCovers({ c, api, state, dataFolder, targets, deadline }) {
  const st = await aurral(api, "GET", "/playlists/status");
  const lists = st.ok ? st.data?.staticPlaylists || [] : [];
  state.covers = state.covers || {};
  let set = 0;
  for (const t of targets) {
    if (Date.now() > deadline) break;
    const id = t.key.startsWith("playlist:") ? t.key.slice(9) : null;
    if (!id) continue; // Liked Songs has no Apple cover of its own
    const pl = lists.find((p) => p.importSource?.provider === `plugin:${ID}` && p.importSource?.externalId === t.url);
    if (!pl) continue; // not built by Aurral yet: next run
    try {
      const meta = await c.get(`/me/library/playlists/${id}?include=catalog`, true);
      const a = meta?.data?.[0];
      const art = artUrl(a?.attributes?.artwork || a?.relationships?.catalog?.data?.[0]?.attributes?.artwork);
      if (!art) continue;
      const appleKey = art.split("?")[0];
      const prev = state.covers[pl.id];
      if (prev && prev.apple === appleKey) continue; // unchanged on Apple
      const cur = await fetch(`${api.url}/playlists/artwork/${pl.id}`, { headers: { "X-Api-Key": api.key } });
      const curHash = cur.ok ? sha(await cur.arrayBuffer()) : null;
      if (prev && curHash && curHash !== prev.aurral) continue; // changed in Aurral since we set it: leave it
      const img = await fetch(art);
      if (!img.ok) continue;
      const type = img.headers.get("content-type") || "image/jpeg";
      const put = await fetch(`${api.url}/playlists/artwork/${pl.id}`, { method: "PUT", headers: { "X-Api-Key": api.key, "Content-Type": type }, body: Buffer.from(await img.arrayBuffer()) });
      if (!put.ok) { console.log(`Couldn't set the cover of "${t.name}": Aurral answered ${put.status}`); continue; }
      const after = await fetch(`${api.url}/playlists/artwork/${pl.id}`, { headers: { "X-Api-Key": api.key } });
      state.covers[pl.id] = { apple: appleKey, aurral: after.ok ? sha(await after.arrayBuffer()) : null };
      set++;
    } catch (e) {
      console.log(`Couldn't copy the cover of "${t.name}": ${e.message}`);
    }
  }
  await writeFile(`${dataFolder}/state.json`, JSON.stringify(state));
  if (set) console.log(`Copied ${set} playlist covers from Apple Music`);
}

async function syncLibrary({ settings, dataFolder, libraryFolder, api, budgetMs }) {
    const deadline = Date.now() + (budgetMs || 9 * 60 * 1000);
    const c = client(settings);
    const inv = await inventory(c, settings);
    await writeInventory(dataFolder, inv);
    const state = await readState(dataFolder);
    const sync = !!settings.syncPlaylists;

    const targets = [
      on(settings, "importLikedSongs") && { key: "special:liked-songs", name: SPECIAL["liked-songs"].name, url: SPECIAL["liked-songs"].url },
      ...inv.playlists.filter((p) => wantsPlaylist(settings, p) && !(on(settings, "importLikedSongs") && /^favou?rite songs$/i.test(p.name))).map((p) => ({ key: `playlist:${p.id}`, name: p.name, url: p.url })),
    ].filter(Boolean);
    const existing = await aurral(api, "GET", "/playlists/status");
    const aurralLists = existing.ok ? existing.data?.staticPlaylists || [] : [];
    const ours = (p, url) => p.importSource?.provider === `plugin:${ID}` && p.importSource?.externalId === url;
    for (const t of targets) {
      if (state.imported[t.key]) continue;
      // Already there from an earlier import by this plugin (for example after "Forget progress"): just remember it.
      if (aurralLists.some((p) => ours(p, t.url))) { state.imported[t.key] = Date.now(); continue; }
      // Same name from somewhere else (ListenBrainz, Spotify, made by hand): leave it alone.
      if (aurralLists.some((p) => p.name.trim().toLowerCase() === t.name.trim().toLowerCase())) {
        console.log(`Skipped "${t.name}": Aurral already has a playlist with that name. Import it by link if you want both`);
        continue;
      }
      if (Date.now() > deadline) { console.log("Out of time for this run; the remaining playlists follow on the next one"); break; }
      const why = await gate({ settings, api, libraryFolder });
      if (why) { console.log(`Playlist imports paused: ${why}. They resume on a later run.`); break; }
      const res = await aurral(api, "POST", "/playlists/import", { provider: `plugin:${ID}`, externalId: t.url, name: t.name, sync });
      console.log(`Import of ${t.name}: Aurral answered ${res.status}`);
      if (res.ok) { state.imported[t.key] = Date.now(); await writeFile(`${dataFolder}/state.json`, JSON.stringify(state)); console.log(`Imported ${t.name}`); if (t.key === "special:liked-songs") console.log(LIKED_NOTE); }
      else if (/has no tracks/.test(JSON.stringify(res.data))) { state.imported[t.key] = "empty"; await writeFile(`${dataFolder}/state.json`, JSON.stringify(state)); console.log(`Skipped ${t.name}: it has no tracks`); }
      else console.error(`Import of ${t.name} failed: ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
    }

    if (!settings.keepAurralCovers) await syncCovers({ c, api, state, dataFolder, targets, deadline });

    let left = 0;
    if (settings.requestMissingAlbums) {
      const r = await requestMissing({ c, inv, settings, api, state, dataFolder, libraryFolder, deadline });
      left = r.left;
    }
    await writeFile(`${dataFolder}/state.json`, JSON.stringify(state));
    return { imported: Object.keys(state.imported).length, requested: Object.values(state.requested).filter((v) => v === "requested").length, left };
}

function sameTitle(a, b) {
  const x = tidy(a), y = tidy(b);
  return x === y || (x.length >= 4 && y.length >= 4 && (x.includes(y) || y.includes(x)));
}

function suspicious(m) {
  const [aArtist, ...aRest] = m.apple.split(" - ");
  const [bArtist, ...bRest] = m.mb.split(" - ");
  const at = tidy(aRest.join(" - ")), bt = tidy(bRest.join(" - "));
  const an = norm(aArtist), bn = norm(bArtist);
  const within = (x, y) => x.length >= 4 && y.length >= 4 && (x.includes(y) || y.includes(x));
  const titleOk = at === bt || within(at, bt);
  const artistOk = an === bn || within(an, bn);
  return !(titleOk && artistOk);
}

let running = false;

async function exclusive(input) {
  if (running) return null;
  running = true;
  try { return await syncLibrary(input); } finally { running = false; }
}

export default {
  async test({ settings, dataFolder, libraryFolder, api }) {
    const c = client(settings);
    const sf = await storefrontOf(c, settings);
    const inv = await inventory(c, settings);
    const created = inv.playlists.filter((p) => p.kind === "created").length;
    let message = `Connected to Apple Music (${sf}): ${created} playlists you created, ${inv.playlists.length - created} saved playlists, ${inv.albums.length} saved albums`;
    if (settings.runInitialImport) {
      const marker = `${dataFolder}/initial-import.json`;
      let started = null;
      try {
        const m = JSON.parse(await readFile(marker, "utf8")).startedAt;
        // Only counts if something was actually imported; a failed first run may start again.
        if (Object.keys((await readState(dataFolder)).imported).length) started = m;
      } catch {}
      if (running) message += ". An import is already running in the background";
      else if (started) message += `. The initial import already started on ${new Date(started).toLocaleString()} and continues every hour`;
      else if (!api) message += ". Can't start the import: Aurral's API access is turned off for this plugin";
      else {
        await mkdir(dataFolder, { recursive: true });
        await writeFile(marker, JSON.stringify({ startedAt: Date.now() }));
        // C. libraryFolder is passed so the disk-space guard works here too.
        exclusive({ settings, dataFolder, libraryFolder, api })
          .then((r) => r && console.log(`Initial import finished: ${r.imported} collections, ${r.requested} albums or songs requested, about ${r.left} still waiting`))
          .catch((e) => console.error(`Initial import failed: ${e.message}`));
        message += ". Initial import started in the background; Aurral's log shows progress. It continues every hour" + (settings.importEverything || settings.importLikedSongs ? `. ${LIKED_NOTE}` : "");
      }
    }
    return { message };
  },

  importList: {
    async fetch({ settings, url }) {
      const c = client(settings);
      const r = await resolve(c, settings, url);
      if (!r.tracks.length) throw new Error(`"${r.name}" has no tracks`);
      if (r.tracks.length > 5000) console.warn(`"${r.name}" has ${r.tracks.length} tracks; Aurral imports the first 5,000`);
      return { name: r.name, artworkUrl: artUrl(r.art), tracks: r.tracks.slice(0, 5000).map(strip) };
    },
  },

  async scheduled(input) { await exclusive(input); },

  actions: {
    async matchReport({ dataFolder }) {
      const state = await readState(dataFolder);
      const all = Object.values(state.matches || {});
      const odd = all.filter(suspicious);
      const lines = odd.map((m) => `${m.apple}  ->  ${m.mb}  (${m.via})`);
      await writeFile(`${dataFolder}/match-report.txt`, `${all.length} albums matched, ${odd.length} look different from the Apple album:\n\n${lines.join("\n")}\n`);
      for (const l of lines.slice(0, 150)) console.log(`Check match: ${l}`);
      return { message: `${all.length} albums matched; ${odd.length} look different from the Apple album and are listed in Aurral's log` };
    },
    async resetProgress({ dataFolder }) {
      const { rm } = await import("node:fs/promises");
      await rm(`${dataFolder}/state.json`, { force: true });
      await rm(`${dataFolder}/initial-import.json`, { force: true });
      return { message: "Forgot what was imported and requested. The next sync starts from scratch" };
    },
    async syncLibrary(input) {
      const r = await exclusive({ ...input, budgetMs: 25 * 60 * 1000 });
      if (!r) return { message: "An Apple Music sync is already running. Try again when it finishes" };
      return { message: `Apple Music sync finished: ${r.imported} collections imported so far, ${r.requested} albums or songs requested, about ${r.left} still waiting for the next run.${input.settings.importEverything || input.settings.importLikedSongs ? " " + LIKED_NOTE : ""}` };
    },
  },
};

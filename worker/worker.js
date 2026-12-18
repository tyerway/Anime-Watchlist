// Penghubung antara situs watchlist dan database Notion. Dipasang di Cloudflare Workers.
//
// Endpoint:
//   GET  /api/anime  -> daftar anime dari Notion (terbuka, sama dengan isi situs publik)
//   POST /api/anime  -> menambah anime ke Notion (wajib header X-Admin-Password)
//   PATCH /api/anime -> mengubah progres episode dan/atau status (wajib header X-Admin-Password)
//   DELETE /api/anime -> memindahkan anime ke tempat sampah Notion (wajib header X-Admin-Password)
//   GET  /api/koleksi -> koleksi game dari database Notion terpisah (wajib header X-Admin-Password)
//   GET  /api/cari?q=judul -> mencari anime lewat AniList, cadangan Jikan (wajib header X-Admin-Password)
//
// Pengaturan (Workers > Settings > Variables and Secrets):
//   NOTION_TOKEN        (Secret)   token integrasi Notion
//   ADMIN_PASSWORD      (Secret)   kata sandi untuk menambah anime
//   NOTION_DATABASE_ID  (Text)     ID database Anime Watchlist
//   KOLEKSI_DATABASE_ID (Text, opsional) ID database "Koleksi Game" (halaman koleksi.html)
//   TMDB_API_KEY        (Secret, opsional) kunci TMDB untuk mencari film dan serial
//   RAWG_API_KEY        (Secret, opsional) kunci RAWG untuk mencari game
//   ALLOWED_ORIGIN      (Text, opsional) alamat situsmu, mis. https://nama.github.io

const NOTION = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';
const MAX_BODY = 20000;

const STATUS_MAP = {
  'Rencana': 'rencana',
  'Sedang Ditonton': 'ditonton',
  'Ditunda': 'ditunda',
  'Selesai': 'selesai',
  'Dihentikan': 'dihentikan',
};
const STATUS_NAME = Object.fromEntries(Object.entries(STATUS_MAP).map(([nama, kode]) => [kode, nama]));
const JENIS_MAP = { 'Anime': 'anime', 'Film': 'film', 'Serial Drama': 'serial', 'Game': 'game' };
const JENIS_NAME = Object.fromEntries(Object.entries(JENIS_MAP).map(([nama, kode]) => [kode, nama]));
const ASAL_LIST = ['Barat', 'Jepang', 'Korea', 'Lainnya'];
// Platform game (kolom "Platform"); dipakai khusus jenis Game.
const PLATFORM_LIST = ['PS1', 'PS2', 'PS3', 'PS4', 'PS5', 'PSP', 'PS Vita', 'PC', 'Switch', 'Xbox', 'Mobile', 'Lainnya'];
// Tautan sumber yang diterima di kolom "Tautan MAL": MyAnimeList (anime), TMDB (film dan serial), atau RAWG (game).
const LINK_OK = /^https:\/\/(myanimelist\.net\/anime\/\d+|www\.themoviedb\.org\/(movie|tv)\/\d+|rawg\.io\/games\/[a-z0-9][a-z0-9-]*|www\.igdb\.com\/games\/[a-z0-9][a-z0-9-]*|store\.steampowered\.com\/app\/\d+|en\.wikipedia\.org\/wiki\/[^\s?#]+)/;

// ---------- Pemetaan halaman Notion ke entri anime (sama dengan scripts/sync-notion.mjs) ----------
const plain = (arr = []) => arr.map((t) => t.plain_text).join('').trim();
const slug = (s) =>
  s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'anime';
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function mapPage(page, usedIds) {
  if (page.archived || page.in_trash) return null;
  const p = page.properties || {};
  const judul = plain(p['Judul']?.title);
  if (!judul) return null;

  let id = slug(judul);
  for (let n = 2; usedIds.has(id); n++) id = `${slug(judul)}-${n}`;
  usedIds.add(id);

  return {
    id,
    notionId: page.id,
    judul,
    status: STATUS_MAP[p['Status']?.status?.name] ?? 'rencana',
    ep: num(p['Episode Ditonton']?.number) ?? 0,
    total: num(p['Total Episode']?.number),
    rating: num(p['Rating']?.number),
    genre: (p['Genre']?.multi_select ?? []).map((g) => g.name),
    studio: p['Studio']?.select?.name ?? null,
    tipe: p['Tipe']?.select?.name ?? null,
    jenis: JENIS_MAP[p['Jenis']?.select?.name] ?? 'anime',
    asal: p['Asal']?.select?.name ?? null,
    platform: p['Platform']?.select?.name ?? null,
    sinopsis: plain(p['Sinopsis']?.rich_text) || null,
    mal: p['Tautan MAL']?.url ?? null,
    rilis: p['Rilis Berikutnya']?.date?.start ?? null,
    infoRilis: plain(p['Info Rilis']?.rich_text) || null,
    terakhir: p['Terakhir Ditonton']?.date?.start ?? null,
    cover: page.cover?.type === 'external' ? page.cover.external.url : null,
  };
}

// ---------- Utilitas ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function corsHeaders(request, env) {
  const allowed = (env.ALLOWED_ORIGIN || '').trim().replace(/\/$/, '');
  return {
    'Access-Control-Allow-Origin': allowed || '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Password',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function reply(data, status, request, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(request, env) },
  });
}

async function notion(env, path, body, method = 'POST') {
  const res = await fetch(NOTION + path, {
    method,
    headers: {
      Authorization: `Bearer ${env.NOTION_TOKEN}`,
      'Notion-Version': NOTION_VERSION,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    console.error('Notion membalas', res.status, (await res.text()).slice(0, 300));
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw new HttpError(502, 'Notion menolak permintaan. Periksa token dan pastikan integrasi sudah terhubung ke database.');
    }
    if (res.status === 429) throw new HttpError(503, 'Notion sedang membatasi permintaan. Coba lagi sebentar.');
    throw new HttpError(502, 'Notion tidak bisa memproses permintaan ini.');
  }
  return res.json();
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

// Perbandingan kata sandi yang tidak bocor lewat waktu.
async function samePassword(given, expected) {
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---------- Validasi isian tambah anime ----------
function readInput(body) {
  const errors = [];
  const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const label = (v, max) => text(v, max).replace(/,/g, ' ').replace(/\s+/g, ' ').trim();

  const judul = text(body.judul, 300);
  if (!judul) errors.push('Judul wajib diisi.');

  let total = null;
  if (body.total !== undefined && body.total !== null && body.total !== '') {
    const n = Number(body.total);
    if (!Number.isInteger(n) || n < 0 || n > 9999) errors.push('Total episode harus bilangan bulat 0 sampai 9999.');
    else total = n;
  }

  const status = body.status === undefined ? 'rencana' : body.status;
  if (!STATUS_NAME[status]) errors.push('Status tidak valid.');

  const genre = Array.isArray(body.genre)
    ? [...new Set(body.genre.map((g) => label(g, 50)).filter(Boolean))].slice(0, 8)
    : [];

  const jenis = body.jenis === undefined || body.jenis === null || body.jenis === '' ? 'anime' : body.jenis;
  if (!JENIS_NAME[jenis]) errors.push('Jenis tidak valid.');
  const asal = body.asal ? text(body.asal, 30) : null;
  if (asal && !ASAL_LIST.includes(asal)) errors.push('Asal tidak valid.');
  const platform = body.platform ? text(body.platform, 30) : null;
  if (platform && !PLATFORM_LIST.includes(platform)) errors.push('Platform tidak valid.');

  const mal = body.mal ? text(body.mal, 200) : null;
  if (mal && !LINK_OK.test(mal)) errors.push('Tautan sumber tidak valid (MyAnimeList atau TMDB).');

  const cover = body.cover ? text(body.cover, 1000) : null;
  if (cover && !/^https:\/\/[^\s]+$/.test(cover)) errors.push('Alamat poster harus diawali https://.');

  return {
    errors,
    value: {
      judul, total, status, genre, mal, cover, jenis, asal, platform,
      studio: label(body.studio, 100) || null,
      tipe: label(body.tipe, 30) || null,
      sinopsis: text(body.sinopsis, 2000) || null,
    },
  };
}

function buildPage(v, databaseId) {
  const properties = {
    'Judul': { title: [{ text: { content: v.judul } }] },
    'Status': { status: { name: STATUS_NAME[v.status] } },
    // Judul yang langsung ditandai selesai ikut menghitung semua episode.
    'Episode Ditonton': { number: v.status === 'selesai' && v.total != null ? v.total : 0 },
    'Jenis': { select: { name: JENIS_NAME[v.jenis] } },
  };
  if (v.asal) properties['Asal'] = { select: { name: v.asal } };
  if (v.platform) properties['Platform'] = { select: { name: v.platform } };
  if (v.total != null) properties['Total Episode'] = { number: v.total };
  if (v.genre.length) properties['Genre'] = { multi_select: v.genre.map((name) => ({ name })) };
  if (v.studio) properties['Studio'] = { select: { name: v.studio } };
  if (v.tipe) properties['Tipe'] = { select: { name: v.tipe } };
  if (v.sinopsis) properties['Sinopsis'] = { rich_text: [{ text: { content: v.sinopsis } }] };
  if (v.mal) properties['Tautan MAL'] = { url: v.mal };

  return {
    parent: { database_id: databaseId },
    properties,
    ...(v.cover ? { cover: { type: 'external', external: { url: v.cover } } } : {}),
  };
}

// ---------- Penangan ----------
async function listAnime(request, env) {
  const pages = [];
  let cursor;
  for (let i = 0; i < 10; i++) {
    const json = await notion(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
      page_size: 100,
      sorts: [{ timestamp: 'created_time', direction: 'ascending' }],
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    pages.push(...json.results);
    if (!json.has_more) break;
    cursor = json.next_cursor;
  }
  const used = new Set();
  const items = pages.map((pg) => mapPage(pg, used)).filter(Boolean);
  return reply({ items, diperbarui: new Date().toISOString() }, 200, request, env);
}

async function requirePassword(request, env) {
  if (!env.ADMIN_PASSWORD) {
    throw new HttpError(500, 'Kata sandi admin belum diatur di penghubung (ADMIN_PASSWORD).');
  }
  const given = request.headers.get('X-Admin-Password') || '';
  if (!(await samePassword(given, env.ADMIN_PASSWORD))) {
    await new Promise((r) => setTimeout(r, 400)); // memperlambat tebak-tebakan
    throw new HttpError(401, 'Kata sandi salah.');
  }
}

async function addAnime(request, env) {
  await requirePassword(request, env);

  const raw = await request.text();
  if (raw.length > MAX_BODY) throw new HttpError(413, 'Data terlalu besar.');
  let body;
  try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'Data tidak berbentuk JSON.'); }
  if (!body || typeof body !== 'object') throw new HttpError(400, 'Data tidak valid.');

  const { errors, value } = readInput(body);
  if (errors.length) throw new HttpError(400, errors.join(' '));

  if (value.mal) {
    const dup = await notion(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
      page_size: 1,
      filter: { property: 'Tautan MAL', url: { equals: value.mal } },
    });
    if (dup.results.length) throw new HttpError(409, 'Anime ini sudah ada di daftar.');
  }

  const created = await notion(env, '/pages', buildPage(value, env.NOTION_DATABASE_ID));
  const item = mapPage(created, new Set());
  return reply({ item }, 201, request, env);
}

const NOTION_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

// Baca isian JSON + kata sandi + ID halaman Notion; pastikan halamannya memang bagian dari database watchlist.
async function readEdit(request, env) {
  await requirePassword(request, env);
  const raw = await request.text();
  if (raw.length > MAX_BODY) throw new HttpError(413, 'Data terlalu besar.');
  let body;
  try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'Data tidak berbentuk JSON.'); }
  if (!body || typeof body !== 'object') throw new HttpError(400, 'Data tidak valid.');

  const id = typeof body.notionId === 'string' ? body.notionId.trim() : '';
  if (!NOTION_ID.test(id)) throw new HttpError(400, 'ID anime tidak valid.');
  return { body, id };
}

async function ownPage(env, id) {
  const page = await notion(env, `/pages/${id}`, undefined, 'GET');
  const dbOfPage = String(page.parent?.database_id || '').replace(/-/g, '');
  if (page.archived || page.in_trash || dbOfPage !== String(env.NOTION_DATABASE_ID).replace(/-/g, '')) {
    throw new HttpError(404, 'Anime tidak ditemukan di database.');
  }
  return page;
}

// Ubah progres episode dan/atau status. Minimal salah satunya harus ada.
async function updateProgress(request, env) {
  const { body, id } = await readEdit(request, env);

  const hasEp = body.ep !== undefined;
  const hasStatus = body.status !== undefined;
  if (!hasEp && !hasStatus) throw new HttpError(400, 'Tidak ada yang diubah.');

  const ep = hasEp ? Number(body.ep) : null;
  if (hasEp && (!Number.isInteger(ep) || ep < 0 || ep > 9999)) throw new HttpError(400, 'Episode harus bilangan bulat 0 sampai 9999.');
  if (hasStatus && !STATUS_NAME[body.status]) throw new HttpError(400, 'Status tidak valid.');

  const page = await ownPage(env, id);
  const total = num(page.properties?.['Total Episode']?.number);
  if (hasEp && total != null && ep > total) throw new HttpError(400, `Episode tidak boleh lebih dari ${total}.`);

  const properties = {};
  if (hasEp) {
    properties['Episode Ditonton'] = { number: ep };
    properties['Terakhir Ditonton'] = { date: { start: new Date().toISOString() } }; // untuk urutan "Sedang ditonton" di beranda
  }
  if (hasStatus) properties['Status'] = { status: { name: STATUS_NAME[body.status] } };

  const updated = await notion(env, `/pages/${id}`, { properties }, 'PATCH');
  return reply({ item: mapPage(updated, new Set()) }, 200, request, env);
}

// Hapus = pindahkan ke tempat sampah Notion (bisa dipulihkan dari Notion).
async function deleteAnime(request, env) {
  const { id } = await readEdit(request, env);
  await ownPage(env, id);
  await notion(env, `/pages/${id}`, { archived: true }, 'PATCH');
  return reply({ ok: true }, 200, request, env);
}

// ---------- Pencarian anime ----------
// Server yang memanggil sumber data, jadi tidak bergantung pada jaringan atau ekstensi browser.
// Sumber utama AniList; jika gagal, memakai Jikan (MyAnimeList). Hasil tanpa ID MyAnimeList dibuang.
const ANILIST_QUERY = `query ($q: String) {
  Page(perPage: 10) {
    media(search: $q, type: ANIME, sort: SEARCH_MATCH) {
      idMal format episodes seasonYear description(asHtml: false) genres
      title { english romaji }
      coverImage { extraLarge large }
      studios(isMain: true) { nodes { name } }
    }
  }
}`;
const ANILIST_TYPE = { TV: 'TV', TV_SHORT: 'TV', MOVIE: 'Movie', SPECIAL: 'Special', OVA: 'OVA', ONA: 'ONA', MUSIC: 'Music' };

const cleanSynopsis = (t) =>
  (t || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/\s*\(Source:[^)]*\)\s*$/i, '').replace(/\s*\[Written by[^\]]*\]\s*$/, '').trim() || null;

// fetch dengan batas waktu (tanpa AbortSignal.timeout supaya pasti didukung).
async function fetchTimeout(url, init, ms = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    throw new Error(ctrl.signal.aborted ? `tidak ada balasan dalam ${ms / 1000} detik` : (err && err.message) || 'gagal terhubung');
  } finally {
    clearTimeout(timer);
  }
}

async function searchAniList(q) {
  const res = await fetchTimeout('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'watchlist-anime-penghubung/1.0' },
    body: JSON.stringify({ query: ANILIST_QUERY, variables: { q } }),
  });
  if (!res.ok) throw new Error('membalas kode ' + res.status);
  const json = await res.json();
  const media = json?.data?.Page?.media;
  if (!Array.isArray(media)) throw new Error('format balasan tidak dikenal');
  return media.filter((m) => m.idMal).map((m) => ({
    malId: m.idMal,
    tautan: `https://myanimelist.net/anime/${m.idMal}`,
    asal: 'Jepang',
    judul: m.title.english || m.title.romaji,
    tipe: ANILIST_TYPE[m.format] || null,
    tahun: m.seasonYear || null,
    total: m.episodes ?? null,
    studio: m.studios?.nodes?.[0]?.name || null,
    genre: (m.genres || []).slice(0, 6),
    sinopsis: cleanSynopsis(m.description),
    cover: m.coverImage?.extraLarge || m.coverImage?.large || null,
  }));
}

async function searchJikan(q) {
  const res = await fetchTimeout(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(q)}&limit=10&sfw=true`, {
    headers: { Accept: 'application/json', 'User-Agent': 'watchlist-anime-penghubung' },
  });
  if (!res.ok) throw new Error('membalas kode ' + res.status);
  const json = await res.json();
  return (json.data || []).map((a) => ({
    malId: a.mal_id,
    tautan: `https://myanimelist.net/anime/${a.mal_id}`,
    asal: 'Jepang',
    judul: a.title_english || a.title,
    tipe: a.type || null,
    tahun: a.year || null,
    total: a.episodes ?? null,
    studio: a.studios && a.studios[0] ? a.studios[0].name : null,
    genre: (a.genres || []).map((g) => g.name).slice(0, 6),
    sinopsis: cleanSynopsis(a.synopsis),
    cover: (a.images && a.images.jpg && (a.images.jpg.large_image_url || a.images.jpg.image_url)) || null,
  }));
}

// ---------- Film dan serial lewat TMDB ----------
// Butuh TMDB_API_KEY (kunci API v3, atau "API Read Access Token" yang diawali eyJ).
const TMDB_GENRES = {
  28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime', 99: 'Documentary', 18: 'Drama', 10751: 'Family',
  14: 'Fantasy', 36: 'History', 27: 'Horror', 10402: 'Music', 9648: 'Mystery', 10749: 'Romance', 878: 'Sci-Fi',
  10770: 'TV Movie', 53: 'Thriller', 10752: 'War', 37: 'Western', 10759: 'Action & Adventure', 10762: 'Kids',
  10763: 'News', 10764: 'Reality', 10765: 'Sci-Fi & Fantasy', 10766: 'Soap', 10767: 'Talk', 10768: 'War & Politics',
};

function asalFrom(lang, countries = []) {
  const c = countries.map((x) => String(x).toUpperCase());
  if (lang === 'ja' || c.includes('JP')) return 'Jepang';
  if (lang === 'ko' || c.includes('KR')) return 'Korea';
  if (lang === 'en' || c.some((x) => ['US', 'GB', 'CA', 'AU', 'IE', 'NZ'].includes(x))) return 'Barat';
  return 'Lainnya';
}

async function tmdb(env, path, params = {}) {
  const key = String(env.TMDB_API_KEY).trim();
  const url = new URL('https://api.themoviedb.org/3' + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const headers = { Accept: 'application/json', 'User-Agent': 'watchlist-anime-penghubung/1.0' };
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
  else url.searchParams.set('api_key', key);
  const res = await fetchTimeout(url.toString(), { headers });
  if (res.status === 401) throw new HttpError(502, 'TMDB menolak kunci API. Periksa TMDB_API_KEY di penghubung.');
  if (res.status === 429) throw new HttpError(503, 'TMDB sedang membatasi permintaan. Coba lagi sebentar.');
  if (!res.ok) throw new Error('membalas kode ' + res.status);
  return res.json();
}

async function searchTmdb(env, q, jenis) {
  const tv = jenis === 'serial';
  const json = await tmdb(env, tv ? '/search/tv' : '/search/movie', { query: q, language: 'en-US', include_adult: 'false', page: '1' });
  const found = (json.results || []).slice(0, 8);

  // Jumlah episode serial tidak ada di hasil pencarian, jadi diambil per judul.
  const totals = tv
    ? await Promise.all(found.map((r) => tmdb(env, `/tv/${r.id}`, { language: 'en-US' }).then((d) => d.number_of_episodes || null).catch(() => null)))
    : [];

  return found.map((r, i) => ({
    tmdbId: r.id,
    tautan: `https://www.themoviedb.org/${tv ? 'tv' : 'movie'}/${r.id}`,
    jenis,
    asal: asalFrom(r.original_language, r.origin_country || []),
    judul: (tv ? r.name : r.title) || (tv ? r.original_name : r.original_title),
    tipe: tv ? 'Serial' : 'Film',
    tahun: Number(String((tv ? r.first_air_date : r.release_date) || '').slice(0, 4)) || null,
    total: tv ? totals[i] : null,
    studio: null,
    genre: (r.genre_ids || []).map((g) => TMDB_GENRES[g]).filter(Boolean).slice(0, 6),
    sinopsis: (r.overview || '').trim() || null,
    cover: r.poster_path ? `https://image.tmdb.org/t/p/w500${r.poster_path}` : null,
  }));
}

// ---------- Game lewat RAWG ----------
// Butuh RAWG_API_KEY (gratis di rawg.io/apidocs).
const RAWG = 'https://api.rawg.io/api';
const RAWG_PLATFORM = {
  playstation1: 'PS1', playstation2: 'PS2', playstation3: 'PS3', playstation4: 'PS4', playstation5: 'PS5',
  psp: 'PSP', 'ps-vita': 'PS Vita', pc: 'PC', macintosh: 'PC', linux: 'PC', 'nintendo-switch': 'Switch',
  'xbox-one': 'Xbox', xbox360: 'Xbox', 'xbox-series-x': 'Xbox', 'xbox-old': 'Xbox', ios: 'Mobile', android: 'Mobile',
};

async function rawg(env, path, params = {}) {
  const url = new URL(RAWG + path);
  url.searchParams.set('key', String(env.RAWG_API_KEY).trim());
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetchTimeout(url.toString(), { headers: { Accept: 'application/json', 'User-Agent': 'watchlist-anime-penghubung/1.0' } });
  if (res.status === 401 || res.status === 403) throw new HttpError(502, 'RAWG menolak kunci API. Periksa RAWG_API_KEY di penghubung.');
  if (res.status === 429) throw new HttpError(503, 'RAWG sedang membatasi permintaan. Coba lagi sebentar.');
  if (!res.ok) throw new Error('membalas kode ' + res.status);
  return res.json();
}

async function searchRawg(env, q) {
  const json = await rawg(env, '/games', { search: q, page_size: '6' });
  const found = (json.results || []).slice(0, 6);

  // Deskripsi dan pengembang tidak ada di hasil pencarian, jadi diambil per judul.
  const details = await Promise.all(found.map((g) => rawg(env, `/games/${g.id}`).catch(() => null)));

  return found.map((g, i) => {
    const d = details[i] || {};
    const platforms = [...new Set((g.platforms || []).map((x) => RAWG_PLATFORM[x.platform?.slug] || 'Lainnya'))]
      .sort((a, b) => PLATFORM_LIST.indexOf(a) - PLATFORM_LIST.indexOf(b));
    return {
      rawgId: g.id,
      tautan: `https://rawg.io/games/${g.slug}`,
      jenis: 'game',
      platforms,
      judul: g.name,
      tipe: 'Game',
      tahun: Number(String(g.released || '').slice(0, 4)) || null,
      total: null,
      studio: d.developers?.[0]?.name || null,
      genre: (g.genres || []).map((x) => x.name).slice(0, 6),
      sinopsis: cleanSynopsis(d.description_raw),
      cover: g.background_image || null,
    };
  }).filter((r) => /^[a-z0-9][a-z0-9-]*$/.test(r.tautan.split('/games/')[1] || ''));
}

// ---------- Game lewat IGDB (Twitch) ----------
// Butuh IGDB_CLIENT_ID dan IGDB_CLIENT_SECRET (gratis di dev.twitch.tv/console).
const IGDB_PLATFORM = {
  ps: 'PS1', ps2: 'PS2', ps3: 'PS3', ps4: 'PS4', 'ps4--1': 'PS4', ps5: 'PS5', psp: 'PSP', psvita: 'PS Vita',
  win: 'PC', mac: 'PC', linux: 'PC', switch: 'Switch', xbox: 'Xbox', xbox360: 'Xbox', xboxone: 'Xbox',
  'series-x-s': 'Xbox', ios: 'Mobile', android: 'Mobile',
};
let igdbToken = null; // { token, exp } disimpan selama isolate hidup

async function igdbAuth(env) {
  if (igdbToken && igdbToken.exp > Date.now() + 60000) return igdbToken.token;
  const u = new URL('https://id.twitch.tv/oauth2/token');
  u.searchParams.set('client_id', String(env.IGDB_CLIENT_ID).trim());
  u.searchParams.set('client_secret', String(env.IGDB_CLIENT_SECRET).trim());
  u.searchParams.set('grant_type', 'client_credentials');
  const res = await fetchTimeout(u.toString(), { method: 'POST' });
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    throw new HttpError(502, 'Twitch menolak IGDB_CLIENT_ID / IGDB_CLIENT_SECRET.');
  }
  if (!res.ok) throw new Error('Twitch membalas kode ' + res.status);
  const j = await res.json();
  if (!j.access_token) throw new Error('token Twitch kosong');
  igdbToken = { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return igdbToken.token;
}

async function searchIgdb(env, q) {
  const token = await igdbAuth(env);
  const body = `search "${q.replace(/["\;]/g, ' ')}"; `
    + 'fields name,slug,first_release_date,summary,cover.image_id,genres.name,platforms.slug,involved_companies.developer,involved_companies.company.name; '
    + 'limit 6;';
  const res = await fetchTimeout('https://api.igdb.com/v4/games', {
    method: 'POST',
    headers: { 'Client-ID': String(env.IGDB_CLIENT_ID).trim(), Authorization: 'Bearer ' + token, Accept: 'application/json', 'Content-Type': 'text/plain' },
    body,
  });
  if (res.status === 401 || res.status === 403) {
    igdbToken = null;
    throw new HttpError(502, 'IGDB menolak akses. Periksa IGDB_CLIENT_ID dan IGDB_CLIENT_SECRET.');
  }
  if (res.status === 429) throw new HttpError(503, 'IGDB sedang membatasi permintaan. Coba lagi sebentar.');
  if (!res.ok) throw new Error('membalas kode ' + res.status);
  const list = await res.json();
  return (Array.isArray(list) ? list : []).map((g) => {
    const platforms = [...new Set((g.platforms || []).map((x) => IGDB_PLATFORM[x.slug] || 'Lainnya'))]
      .sort((a, b) => PLATFORM_LIST.indexOf(a) - PLATFORM_LIST.indexOf(b));
    const dev = (g.involved_companies || []).find((c) => c.developer) || (g.involved_companies || [])[0];
    return {
      igdbId: g.id,
      tautan: `https://www.igdb.com/games/${g.slug}`,
      jenis: 'game',
      platforms,
      judul: g.name,
      tipe: 'Game',
      tahun: g.first_release_date ? new Date(g.first_release_date * 1000).getUTCFullYear() : null,
      total: null,
      studio: dev?.company?.name || null,
      genre: (g.genres || []).map((x) => x.name).slice(0, 6),
      sinopsis: cleanSynopsis(g.summary),
      cover: g.cover?.image_id ? `https://images.igdb.com/igdb/image/upload/t_cover_big/${g.cover.image_id}.jpg` : null,
    };
  }).filter((r) => /^[a-z0-9][a-z0-9-]*$/.test(r.tautan.split('/games/')[1] || ''));
}

// ---------- Game lewat Wikipedia + Wikidata (tanpa kunci, semua platform) ----------
// Cocok untuk game konsol lama (PS1, PS2, dst.). Poster berasal dari kotak sampul di Wikipedia.
const WIKI_UA = 'watchlist-anime-penghubung/1.0 (https://github.com/tyerway/Anime-Watchlist)';

async function wikiJson(url) {
  const res = await fetchTimeout(url, { headers: { Accept: 'application/json', 'User-Agent': WIKI_UA } });
  if (res.status === 429) throw new HttpError(503, 'Wikipedia sedang membatasi permintaan. Coba lagi sebentar.');
  if (!res.ok) throw new Error('membalas kode ' + res.status);
  const j = await res.json();
  if (j.error) throw new Error(j.error.info || j.error.code || 'galat Wikipedia');
  return j;
}

function platformDariLabel(label) {
  const l = String(label || '').toLowerCase();
  if (/playstation 2|\bps2\b/.test(l)) return 'PS2';
  if (/playstation 3|\bps3\b/.test(l)) return 'PS3';
  if (/playstation 4|\bps4\b/.test(l)) return 'PS4';
  if (/playstation 5|\bps5\b/.test(l)) return 'PS5';
  if (/vita/.test(l)) return 'PS Vita';
  if (/portable|\bpsp\b/.test(l)) return 'PSP';
  if (/^playstation$|playstation \(console\)|ps one|psx/.test(l)) return 'PS1';
  if (/nintendo switch/.test(l)) return 'Switch';
  if (/xbox/.test(l)) return 'Xbox';
  if (/windows|macos|mac os|linux|ms-dos|dos|steam|os x/.test(l)) return 'PC';
  if (/android|ios|iphone|mobile/.test(l)) return 'Mobile';
  return 'Lainnya';
}
// Wikidata sering hanya mencatat rilis ulang (PS3, PSP), jadi platform asli ditebak juga dari kalimat pembuka Wikipedia.
function platformGabung(dariWikidata, extract) {
  const set = new Set(dariWikidata || []);
  const t = String(extract || '');
  if (/\b(for|on) the (original )?(Sony )?PlayStation(?! ?(2|3|4|5|Portable|Vita|Network))\b/i.test(t)) set.add('PS1');
  if (/\bPlayStation 2\b|\bPS2\b/.test(t)) set.add('PS2');
  return [...set].sort((a, b) => PLATFORM_LIST.indexOf(a) - PLATFORM_LIST.indexOf(b));
}
const bersihGenre = (l) => {
  const t = String(l || '').replace(/\s+(video\s+)?games?$/i, '').trim();
  return t ? t[0].toUpperCase() + t.slice(1) : '';
};

async function searchWikipedia(env, q) {
  const cari = new URL('https://en.wikipedia.org/w/api.php');
  for (const [k, v] of Object.entries({
    action: 'query', generator: 'search', gsrsearch: q + ' video game', gsrlimit: '10',
    prop: 'pageprops|pageimages|extracts', ppprop: 'wikibase_item', piprop: 'thumbnail', pilicense: 'any', pithumbsize: '400',
    exintro: '1', explaintext: '1', exsentences: '3', exlimit: '10', format: 'json', formatversion: '2',
  })) cari.searchParams.set(k, v);
  const j = await wikiJson(cari.toString());
  const halaman = (j.query?.pages || [])
    .filter((p) => p.title && !/^(List of|Category:|Template:)/i.test(p.title) && /video game|\bgame\b/i.test(p.extract || ''))
    .sort((a, b) => (a.index || 0) - (b.index || 0))
    .slice(0, 6);
  if (!halaman.length) return [];

  // Platform, genre, pengembang, dan tahun dari Wikidata. Jika gagal, hasil tetap tampil tanpa itu.
  const info = new Map();
  try {
    const ids = halaman.map((p) => p.pageprops?.wikibase_item).filter((x) => /^Q\d+$/.test(x || ''));
    if (ids.length) {
      const u = new URL('https://www.wikidata.org/w/api.php');
      for (const [k, v] of Object.entries({ action: 'wbgetentities', ids: ids.join('|'), props: 'claims', format: 'json' })) u.searchParams.set(k, v);
      const ent = (await wikiJson(u.toString())).entities || {};
      const idRef = (e, prop) => (e?.claims?.[prop] || []).map((c) => c.mainsnak?.datavalue?.value?.id).filter(Boolean);
      const rujukan = new Set();
      for (const id of ids) for (const prop of ['P400', 'P136', 'P178']) idRef(ent[id], prop).forEach((x) => rujukan.add(x));
      const label = new Map();
      if (rujukan.size) {
        const lu = new URL('https://www.wikidata.org/w/api.php');
        for (const [k, v] of Object.entries({ action: 'wbgetentities', ids: [...rujukan].slice(0, 50).join('|'), props: 'labels', languages: 'en', format: 'json' })) lu.searchParams.set(k, v);
        const le = (await wikiJson(lu.toString())).entities || {};
        for (const [id, e] of Object.entries(le)) if (e.labels?.en?.value) label.set(id, e.labels.en.value);
      }
      for (const id of ids) {
        const e = ent[id];
        const tahun = (e?.claims?.P577 || []).map((c) => Number(String(c.mainsnak?.datavalue?.value?.time || '').match(/^\+?(\d{4})/)?.[1])).filter(Boolean).sort()[0] || null;
        const platforms = [...new Set(idRef(e, 'P400').map((x) => platformDariLabel(label.get(x))))]
          .sort((a, b) => PLATFORM_LIST.indexOf(a) - PLATFORM_LIST.indexOf(b));
        info.set(id, {
          tahun, platforms,
          studio: label.get(idRef(e, 'P178')[0]) || null,
          genre: [...new Set(idRef(e, 'P136').map((x) => bersihGenre(label.get(x))).filter(Boolean))].slice(0, 4),
        });
      }
    }
  } catch (err) {
    console.error('Wikidata gagal:', err && err.message);
  }

  return halaman.map((p) => {
    const d = info.get(p.pageprops?.wikibase_item) || {};
    return {
      wikiTitle: p.title,
      tautan: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(p.title.replace(/ /g, '_')).replace(/%28/g, '(').replace(/%29/g, ')'),
      jenis: 'game',
      platforms: platformGabung(d.platforms, p.extract),
      judul: p.title.replace(/\s*\([^)]*\bgame\)$/i, ''),
      tipe: 'Game',
      tahun: d.tahun || null,
      total: null,
      studio: d.studio || null,
      genre: d.genre || [],
      sinopsis: cleanSynopsis(p.extract),
      cover: p.thumbnail?.source ? p.thumbnail.source.split('?')[0] : null,
    };
  });
}

// ---------- Game lewat Steam (tanpa kunci, hanya PC) ----------
async function steamJson(url) {
  const res = await fetchTimeout(url, { headers: { Accept: 'application/json', 'User-Agent': 'watchlist-anime-penghubung/1.0' } });
  if (res.status === 429) throw new HttpError(503, 'Steam sedang membatasi permintaan. Coba lagi sebentar.');
  if (!res.ok) throw new Error('membalas kode ' + res.status);
  return res.json();
}

async function searchSteam(env, q) {
  const s = await steamJson('https://store.steampowered.com/api/storesearch/?l=english&cc=US&term=' + encodeURIComponent(q));
  const found = (s.items || []).filter((x) => /^\d+$/.test(String(x.id))).slice(0, 6);
  const details = await Promise.all(found.map((x) =>
    steamJson(`https://store.steampowered.com/api/appdetails?appids=${x.id}&l=english`)
      .then((j) => (j && j[x.id] && j[x.id].success ? j[x.id].data : null))
      .catch(() => null)));
  const out = [];
  found.forEach((x, i) => {
    const d = details[i];
    if (!d || d.type !== 'game') return;
    out.push({
      steamId: Number(x.id),
      tautan: `https://store.steampowered.com/app/${x.id}`,
      jenis: 'game',
      platforms: ['PC'],
      judul: d.name || x.name,
      tipe: 'Game',
      tahun: Number(String(d.release_date?.date || '').match(/\d{4}/)?.[0]) || null,
      total: null,
      studio: d.developers?.[0] || null,
      genre: (d.genres || []).map((g) => g.description).slice(0, 6),
      sinopsis: cleanSynopsis(d.short_description),
      cover: d.header_image || null,
    });
  });
  return out;
}

// Rantai sumber game: RAWG (jika ada kunci) -> IGDB (jika ada kunci) -> Steam (selalu).
async function searchGame(env, q) {
  const sumber = [];
  if (env.RAWG_API_KEY) sumber.push(['RAWG', searchRawg]);
  if (env.IGDB_CLIENT_ID && env.IGDB_CLIENT_SECRET) sumber.push(['IGDB', searchIgdb]);
  sumber.push(['Wikipedia', searchWikipedia], ['Steam', searchSteam]);
  const gagal = [];
  for (const [nama, fn] of sumber) {
    try {
      const results = await fn(env, q);
      if (results.length) return { results, sumber: nama, gagal };
    } catch (err) {
      console.error(`Pencarian game lewat ${nama} gagal:`, err && err.message);
      gagal.push(`${nama}: ${err && err.message}`);
    }
  }
  if (gagal.length === sumber.length) {
    throw new HttpError(504, `Semua sumber pencarian game gagal (${gagal.join('; ')}). Coba lagi sebentar, atau pakai Tambah manual.`);
  }
  return { results: [], sumber: sumber[sumber.length - 1][0], gagal };
}

async function searchAnime(request, env, url) {
  await requirePassword(request, env);
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  if (q.length < 2) throw new HttpError(400, 'Ketik minimal 2 huruf.');
  const jenis = url.searchParams.get('jenis') || 'anime';
  if (!JENIS_NAME[jenis]) throw new HttpError(400, 'Jenis tidak valid.');

  if (jenis === 'game') {
    const r = await searchGame(env, q);
    return reply({ results: r.results, sumber: r.sumber }, 200, request, env);
  }

  if (jenis !== 'anime') {
    if (!env.TMDB_API_KEY) {
      throw new HttpError(503, 'Pencarian film dan drama belum aktif: TMDB_API_KEY belum diatur di penghubung. Kamu tetap bisa memakai Tambah manual.');
    }
    try {
      return reply({ results: await searchTmdb(env, q, jenis), sumber: 'TMDB' }, 200, request, env);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      console.error('Pencarian lewat TMDB gagal:', err && err.message);
      throw new HttpError(504, `TMDB tidak merespons (${err && err.message}). Coba lagi sebentar, atau pakai Tambah manual.`);
    }
  }

  const failures = [];
  for (const [nama, cari] of [['AniList', searchAniList], ['Jikan', searchJikan]]) {
    try {
      const results = await cari(q);
      return reply({ results, sumber: nama }, 200, request, env);
    } catch (err) {
      console.error('Pencarian lewat', nama, 'gagal:', err && err.message);
      failures.push(`${nama}: ${err && err.message}`);
    }
  }
  throw new HttpError(504, `Sumber data anime tidak merespons (${failures.join('; ')}). Coba lagi sebentar, atau pakai Tambah manual.`);
}

// Poster diteruskan lewat penghubung supaya tetap tampil walau browser/jaringanmu memblokir situs gambarnya.
const GAMBAR_OK = /^https:\/\/(image\.tmdb\.org\/t\/p\/\w+\/[\w.-]+|images\.igdb\.com\/igdb\/image\/upload\/\w+\/[\w.-]+|[a-z]+(\.[a-z]+)?\.steamstatic\.com\/[\w./-]+(\?t=\d+)?|media\.rawg\.io\/media\/[\w./-]+|upload\.wikimedia\.org\/wikipedia\/[^\s?#]+)$/;

async function proxyGambar(request, env, url) {
  const u = url.searchParams.get('u') || '';
  if (!GAMBAR_OK.test(u)) throw new HttpError(400, 'Alamat gambar tidak diizinkan.');
  const res = await fetchTimeout(u, { headers: { Accept: 'image/*', 'User-Agent': /wikimedia\.org/.test(u) ? WIKI_UA : 'watchlist-anime-penghubung/1.0' } }, 10000);
  if (!res.ok) throw new HttpError(502, 'Gambar tidak bisa diambil (kode ' + res.status + ').');
  const type = res.headers.get('Content-Type') || '';
  if (!/^image\//.test(type)) throw new HttpError(502, 'Balasan bukan gambar.');
  const h = new Headers(corsHeaders(request, env));
  h.set('Content-Type', type);
  h.set('Cache-Control', 'public, max-age=2592000, immutable');
  h.set('Cross-Origin-Resource-Policy', 'cross-origin');
  return new Response(res.body, { status: 200, headers: h });
}

// ---------- Jadwal rilis (cron harian) + kalender .ics ----------
// Mengisi kolom "Rilis Berikutnya" dan "Info Rilis" di Notion: episode anime berikutnya (AniList),
// episode serial dan jadwal bioskop film (TMDB), tanggal rilis game (Steam/RAWG).
// Waktu ditulis dalam WIB (UTC+7).
const WIB_MS = 7 * 3600 * 1000;
const hariIniWib = () => new Date(Date.now() + WIB_MS).toISOString().slice(0, 10);
const wibIso = (epochDetik) => new Date(epochDetik * 1000 + WIB_MS).toISOString().slice(0, 19) + '+07:00';
const tglOk = (t) => (/^\d{4}-\d{2}-\d{2}$/.test(t || '') ? t : null);

async function anilistRilis(ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const res = await fetchTimeout('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'watchlist-anime-penghubung/1.0' },
      body: JSON.stringify({
        query: `query ($ids: [Int]) { Page(perPage: 50) { media(idMal_in: $ids, type: ANIME) {
          idMal status nextAiringEpisode { airingAt episode } startDate { year month day } } } }`,
        variables: { ids: chunk },
      }),
    });
    if (!res.ok) {
      const isi = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
      throw new Error(`AniList membalas kode ${res.status}${isi ? ' (' + isi + ')' : ''}`);
    }
    const j = await res.json();
    for (const m of j?.data?.Page?.media || []) {
      let r = null;
      if (m.nextAiringEpisode?.airingAt) {
        r = { start: wibIso(m.nextAiringEpisode.airingAt), info: `Episode ${m.nextAiringEpisode.episode} tayang` };
      } else if (m.status === 'NOT_YET_RELEASED' && m.startDate?.year && m.startDate?.month && m.startDate?.day) {
        const d = `${m.startDate.year}-${String(m.startDate.month).padStart(2, '0')}-${String(m.startDate.day).padStart(2, '0')}`;
        r = { start: d, info: 'Rilis perdana' };
      }
      out.set(m.idMal, r);
    }
  }
  return out;
}

const HARI_JST = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
const tidur = (ms) => new Promise((r) => setTimeout(r, ms));

// Cadangan jika AniList memblokir penghubung: Jikan (data MyAnimeList) hanya tahu jadwal siaran mingguan Jepang,
// jadi hasilnya perkiraan dan tanpa nomor episode.
async function rilisJikan(malId) {
  const res = await fetchTimeout(`https://api.jikan.moe/v4/anime/${malId}`, { headers: { Accept: 'application/json', 'User-Agent': 'watchlist-anime-penghubung/1.0' } }, 5000);
  if (res.status === 404) return null;
  if (res.status === 429) throw new HttpError(503, 'Jikan sedang membatasi permintaan.');
  if (!res.ok) throw new Error('Jikan membalas kode ' + res.status);
  const d = (await res.json())?.data;
  if (!d) return null;
  const hari = hariIniWib();
  if (d.status === 'Not yet aired') {
    const tgl = tglOk(String(d.aired?.from || '').slice(0, 10));
    return tgl && tgl >= hari ? { start: tgl, info: 'Rilis perdana (perkiraan)' } : null;
  }
  if (d.airing && d.broadcast?.day && /^\d{1,2}:\d{2}$/.test(d.broadcast.time || '') && (d.broadcast.timezone || 'Asia/Tokyo') === 'Asia/Tokyo') {
    const dow = HARI_JST[String(d.broadcast.day).toLowerCase().replace(/s$/, '')];
    if (dow === undefined) return null;
    const [jam, mnt] = d.broadcast.time.split(':').map(Number);
    const sekarangJst = new Date(Date.now() + 9 * 3600e3);
    let t = Date.UTC(sekarangJst.getUTCFullYear(), sekarangJst.getUTCMonth(), sekarangJst.getUTCDate(), jam, mnt);
    for (let i = 0; i < 8 && (new Date(t).getUTCDay() !== dow || t < sekarangJst.getTime()); i++) t += 86400e3;
    return { start: wibIso(Math.floor((t - 9 * 3600e3) / 1000)), info: 'Episode berikutnya tayang (perkiraan dari jadwal siaran Jepang)' };
  }
  return null;
}

async function rilisFilm(env, id) {
  const j = await tmdb(env, `/movie/${id}`, { append_to_response: 'release_dates' });
  const hari = hariIniWib();
  const lokal = ((j.release_dates?.results || []).find((x) => x.iso_3166_1 === 'ID')?.release_dates || [])
    .filter((x) => x.type === 3 || x.type === 2)
    .map((x) => tglOk(String(x.release_date || '').slice(0, 10)))
    .filter((d) => d && d >= hari)
    .sort()[0];
  if (lokal) return { start: lokal, info: 'Tayang di bioskop Indonesia' };
  const global = tglOk(j.release_date);
  if (global && global >= hari) return { start: global, info: 'Rilis global (jadwal bioskop Indonesia belum ada)' };
  return null;
}

async function rilisSerial(env, id) {
  const j = await tmdb(env, `/tv/${id}`);
  const hari = hariIniWib();
  const e = j.next_episode_to_air;
  const d = tglOk(e?.air_date);
  if (d && d >= hari) return { start: d, info: `Episode ${e.episode_number} (musim ${e.season_number}) tayang` };
  const perdana = tglOk(j.first_air_date);
  if (perdana && perdana >= hari) return { start: perdana, info: 'Tayang perdana' };
  return null;
}

const BULAN_EN = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function tglSteam(teks) {
  const m = String(teks || '').match(/([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+(\d{4})|(\d{1,2})\s+([A-Za-z]{3})[a-z]*,?\s+(\d{4})/);
  if (!m) return null;
  const [mon, day, year] = m[1] ? [m[1], m[2], m[3]] : [m[5], m[4], m[6]];
  const bln = BULAN_EN[mon.toLowerCase()];
  return bln ? `${year}-${String(bln).padStart(2, '0')}-${String(day).padStart(2, '0')}` : null;
}

async function rilisGame(env, mal) {
  const hari = hariIniWib();
  const steam = mal.match(/store\.steampowered\.com\/app\/(\d+)/);
  if (steam) {
    const j = await steamJson(`https://store.steampowered.com/api/appdetails?appids=${steam[1]}&l=english`);
    const d = tglSteam(j?.[steam[1]]?.data?.release_date?.date);
    return d && d >= hari ? { start: d, info: 'Rilis game' } : null;
  }
  const rawgSlug = mal.match(/rawg\.io\/games\/([a-z0-9-]+)/);
  if (rawgSlug && env.RAWG_API_KEY) {
    const j = await rawg(env, `/games/${rawgSlug[1]}`);
    const d = tglOk(j.released);
    return d && d >= hari ? { start: d, info: 'Rilis game' } : null;
  }
  return undefined; // sumber tidak bisa dicek (IGDB atau RAWG tanpa kunci): jangan ubah apa pun
}

const sameRilis = (a, b) => {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const x = a.start, y = b.start;
  const tx = x.length > 10 ? new Date(x).getTime() : x;
  const ty = y.length > 10 ? new Date(y).getTime() : y;
  return tx === ty && (a.info || '') === (b.info || '');
};

async function semuaHalaman(env, filter) {
  const pages = [];
  let cursor;
  for (let i = 0; i < 10; i++) {
    const json = await notion(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
      page_size: 100,
      ...(filter ? { filter } : {}),
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    pages.push(...json.results);
    if (!json.has_more) break;
    cursor = json.next_cursor;
  }
  return pages;
}

// Dijalankan cron dan tombol "cek rilis". Maksimal ~45 permintaan keluar (batas paket gratis Cloudflare: 50).
async function cekRilis(env) {
  if (!env.NOTION_TOKEN || !env.NOTION_DATABASE_ID) return { diperiksa: 0, diubah: 0, dilewati: 0, galat: ['Notion belum diatur'] };
  const halaman = (await semuaHalaman(env)).filter((pg) => !pg.archived && !pg.in_trash);
  let sisa = 44 - Math.ceil(halaman.length / 100);
  const hasil = { diperiksa: 0, diubah: 0, dilewati: 0, galat: [] };

  const aktif = [];
  const dibersihkan = [];
  for (const pg of halaman) {
    const pr = pg.properties || {};
    const sekarang = pr['Rilis Berikutnya']?.date?.start ? { start: pr['Rilis Berikutnya'].date.start, info: plain(pr['Info Rilis']?.rich_text) } : null;
    const status = pr['Status']?.status?.name;
    const item = { id: pg.id, judul: plain(pr['Judul']?.title), jenis: JENIS_MAP[pr['Jenis']?.select?.name] ?? 'anime', mal: pr['Tautan MAL']?.url || '', sekarang };
    if (item.jenis === 'anime' && env.JADWAL_ANIME === 'github') continue; // anime dikerjakan GitHub Actions (scripts/rilis-anime.mjs)
    if (status === 'Sedang Ditonton' || status === 'Rencana') aktif.push(item);
    else if (sekarang) dibersihkan.push(item); // status sudah Selesai/Dihentikan/Ditunda: hapus jadwalnya
  }

  const baru = new Map(); // id halaman -> {start, info} | null (tidak ada jadwal) ; tidak ada = tidak diperiksa
  let anilistGagal = false;
  const malIds = [...new Set(aktif.filter((x) => x.jenis === 'anime').map((x) => Number((x.mal.match(/myanimelist\.net\/anime\/(\d+)/) || [])[1])).filter(Boolean))];
  if (malIds.length && sisa > 0) {
    try {
      const batas = Math.min(malIds.length, 50 * sisa);
      const peta = await anilistRilis(malIds.slice(0, batas));
      sisa -= Math.ceil(batas / 50);
      for (const x of aktif) {
        if (x.jenis !== 'anime') continue;
        const id = Number((x.mal.match(/myanimelist\.net\/anime\/(\d+)/) || [])[1]);
        if (id && peta.has(id)) baru.set(x.id, peta.get(id));
        else if (id && malIds.slice(0, batas).includes(id)) baru.set(x.id, null);
      }
    } catch (err) {
      anilistGagal = env.JIKAN_CADANGAN === 'ya';
      hasil.catatan = 'AniList tidak bisa dipakai' + (anilistGagal ? ', jadwal anime diperkirakan lewat Jikan' : ', jadwal anime tidak diperbarui') + ': ' + (err && err.message);
    }
  }

  // film, serial, game: satu permintaan per judul; putar titik mulai supaya semuanya kebagian giliran
  const lain = aktif.filter((x) => x.jenis !== 'anime' || (anilistGagal && !baru.has(x.id)));
  const geser = lain.length ? Math.floor(Date.now() / 3600000) % lain.length : 0;
  let jikanMati = false; // satu kegagalan Jikan cukup; jangan menunggu timeout untuk tiap anime
  for (const x of [...lain.slice(geser), ...lain.slice(0, geser)]) {
    if (sisa <= 0 || (x.jenis === 'anime' && jikanMati)) { hasil.dilewati++; continue; }
    try {
      let r;
      const tmdbId = (x.mal.match(/themoviedb\.org\/(movie|tv)\/(\d+)/) || []);
      if (x.jenis === 'anime') {
        const id = Number((x.mal.match(/myanimelist\.net\/anime\/(\d+)/) || [])[1]);
        if (!id) continue;
        sisa--; await tidur(400); r = await rilisJikan(id);
      }
      else if (x.jenis === 'film' && tmdbId[1] === 'movie' && env.TMDB_API_KEY) { sisa--; r = await rilisFilm(env, tmdbId[2]); }
      else if (x.jenis === 'serial' && tmdbId[1] === 'tv' && env.TMDB_API_KEY) { sisa--; r = await rilisSerial(env, tmdbId[2]); }
      else if (x.jenis === 'game' && x.mal) { r = await rilisGame(env, x.mal); if (r !== undefined) sisa--; }
      else continue;
      if (r !== undefined) baru.set(x.id, r);
    } catch (err) {
      if (x.jenis === 'anime') jikanMati = true;
      hasil.galat.push(`${x.judul}: ${err && err.message}`);
    }
  }
  for (const x of dibersihkan) baru.set(x.id, null);

  const semua = [...aktif, ...dibersihkan];
  for (const x of semua) {
    if (!baru.has(x.id)) continue;
    hasil.diperiksa++;
    const r = baru.get(x.id);
    if (sameRilis(x.sekarang, r)) continue;
    if (sisa <= 0) { hasil.dilewati++; continue; }
    try {
      sisa--;
      await notion(env, `/pages/${x.id}`, {
        properties: {
          'Rilis Berikutnya': { date: r ? { start: r.start } : null },
          'Info Rilis': { rich_text: r ? [{ type: 'text', text: { content: r.info.slice(0, 200) } }] : [] },
        },
      }, 'PATCH');
      hasil.diubah++;
    } catch (err) { hasil.galat.push(`${x.judul}: ${err && err.message}`); }
  }
  return hasil;
}

async function cekRilisManual(request, env) {
  await requirePassword(request, env);
  if (!env.NOTION_TOKEN || !env.NOTION_DATABASE_ID) throw new HttpError(500, 'Penghubung belum lengkap: NOTION_TOKEN atau NOTION_DATABASE_ID belum diatur.');
  return reply(await cekRilis(env), 200, request, env);
}

const icsTeks = (t) => String(t).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
function icsLipat(baris) {
  const out = [];
  let b = baris;
  while (b.length > 73) { out.push(b.slice(0, 73)); b = ' ' + b.slice(73); }
  out.push(b);
  return out.join('\r\n');
}
const icsUtc = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

async function kalenderIcs(request, env, url) {
  if (!env.KALENDER_TOKEN) throw new HttpError(503, 'Kalender belum aktif: KALENDER_TOKEN belum diatur di penghubung.');
  if (!(await samePassword(url.searchParams.get('t') || '', env.KALENDER_TOKEN))) {
    await new Promise((r) => setTimeout(r, 400));
    throw new HttpError(401, 'Token kalender salah.');
  }
  if (!env.NOTION_TOKEN || !env.NOTION_DATABASE_ID) throw new HttpError(500, 'Penghubung belum lengkap: NOTION_TOKEN atau NOTION_DATABASE_ID belum diatur.');
  const mulai = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const halaman = await semuaHalaman(env, { property: 'Rilis Berikutnya', date: { on_or_after: mulai } });
  const stempel = icsUtc(new Date());
  const baris = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Watchlist//Jadwal Rilis//ID', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'X-WR-CALNAME:Watchlist: Jadwal Rilis', 'X-WR-TIMEZONE:Asia/Jakarta', 'REFRESH-INTERVAL;VALUE=DURATION:PT6H', 'X-PUBLISHED-TTL:PT6H'];
  for (const pg of halaman) {
    if (pg.archived || pg.in_trash) continue;
    const pr = pg.properties || {};
    const judul = plain(pr['Judul']?.title);
    const start = pr['Rilis Berikutnya']?.date?.start;
    if (!judul || !start) continue;
    const info = plain(pr['Info Rilis']?.rich_text);
    const jenis = pr['Jenis']?.select?.name || 'Anime';
    baris.push('BEGIN:VEVENT', `UID:${pg.id}-${start.replace(/\W/g, '')}@watchlist`, `DTSTAMP:${stempel}`);
    if (start.length > 10) {
      const d = new Date(start);
      if (Number.isNaN(d.getTime())) { baris.length -= 3; continue; }
      baris.push(`DTSTART:${icsUtc(d)}`, `DTEND:${icsUtc(new Date(d.getTime() + 30 * 60000))}`);
      baris.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Segera tayang', 'TRIGGER:-PT15M', 'END:VALARM');
    } else {
      const d = new Date(start + 'T00:00:00Z');
      baris.push(`DTSTART;VALUE=DATE:${start.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${icsUtc(new Date(d.getTime() + 86400000)).slice(0, 8)}`);
      baris.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Tayang hari ini', 'TRIGGER:PT9H', 'END:VALARM');
    }
    baris.push(`SUMMARY:${icsTeks(info ? `${judul}: ${info}` : judul)}`, `DESCRIPTION:${icsTeks(`${jenis}. ${info || ''}`.trim())}`, 'TRANSP:TRANSPARENT', 'END:VEVENT');
  }
  baris.push('END:VCALENDAR');
  return new Response(baris.map(icsLipat).join('\r\n') + '\r\n', {
    status: 200,
    headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'private, max-age=900', 'Content-Disposition': 'inline; filename="watchlist.ics"' },
  });
}


// ---------- Koleksi game (database terpisah, khusus pemilik) ----------
// Wajib header X-Admin-Password. Nama folder asli (kolom "Berkas") sengaja tidak dikirim ke browser.
const urlOk = (u) => (/^https:\/\//.test(u || '') ? u : null);
function mapKoleksi(pg) {
  if (pg.archived || pg.in_trash) return null;
  const p = pg.properties || {};
  const judul = plain(p['Judul']?.title);
  if (!judul) return null;
  return {
    id: pg.id,
    judul,
    lokasi: (p['Lokasi']?.multi_select || []).map((o) => o.name),
    genre: (p['Genre']?.multi_select || []).map((o) => o.name),
    developer: plain(p['Developer']?.rich_text),
    tahun: num(p['Tahun']?.number),
    deskripsi: plain(p['Deskripsi']?.rich_text),
    cover: urlOk(p['Cover']?.url),
    banner: urlOk(p['Banner']?.url),
    tautan: urlOk(p['Tautan']?.url),
    publisher: plain(p['Publisher']?.rich_text),
    rilis: plain(p['Rilis']?.rich_text),
    tentang: plain(p['Tentang']?.rich_text),
    screenshots: plain(p['Screenshot']?.rich_text).split('\n').map((x) => x.trim()).filter((x) => /^https:\/\//.test(x)).slice(0, 5),
    spekMin: plain(p['Spek Minimum']?.rich_text),
    spekRek: plain(p['Spek Disarankan']?.rich_text),
    sumber: p['Sumber']?.select?.name || '',
    edisi: plain(p['Edisi']?.rich_text),
    tag: (p['Tag']?.multi_select || []).map((o) => o.name),
    catatan: plain(p['Catatan']?.rich_text),
    adaDiExcel: !!p['Ada di Excel']?.checkbox,
    ditambahkan: pg.created_time || null,
  };
}

async function listKoleksi(request, env) {
  if (!env.NOTION_TOKEN || !env.KOLEKSI_DATABASE_ID) {
    throw new HttpError(503, 'Koleksi belum aktif: KOLEKSI_DATABASE_ID belum diatur di penghubung.');
  }
  await requirePassword(request, env);
  const items = [];
  let cursor;
  for (let i = 0; i < 20; i++) { // 20 x 100 = 2000 judul, di bawah batas 50 permintaan keluar
    const json = await notion(env, `/databases/${env.KOLEKSI_DATABASE_ID}/query`, {
      page_size: 100,
      sorts: [{ property: 'Judul', direction: 'ascending' }],
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    for (const pg of json.results) { const it = mapKoleksi(pg); if (it) items.push(it); }
    if (!json.has_more) break;
    cursor = json.next_cursor;
  }
  return reply({ items, diperbarui: new Date().toISOString() }, 200, request, env);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders(request, env) });
      }
      if (url.pathname === '/' && request.method === 'GET') {
        return reply({ ok: true, layanan: 'penghubung watchlist anime' }, 200, request, env);
      }
      if (url.pathname === '/api/kalender.ics' && request.method === 'GET') {
        return await kalenderIcs(request, env, url);
      }
      if (url.pathname === '/api/cek-rilis' && request.method === 'POST') {
        return await cekRilisManual(request, env);
      }
      if (url.pathname === '/api/gambar' && request.method === 'GET') {
        return await proxyGambar(request, env, url);
      }
      if (url.pathname === '/api/cari' && request.method === 'GET') {
        return await searchAnime(request, env, url);
      }
      if (url.pathname === '/api/koleksi' && request.method === 'GET') {
        return await listKoleksi(request, env);
      }
      if (url.pathname === '/api/anime') {
        if (!env.NOTION_TOKEN || !env.NOTION_DATABASE_ID) {
          throw new HttpError(500, 'Penghubung belum lengkap: NOTION_TOKEN atau NOTION_DATABASE_ID belum diatur.');
        }
        if (request.method === 'GET') return await listAnime(request, env);
        if (request.method === 'POST') return await addAnime(request, env);
        if (request.method === 'PATCH') return await updateProgress(request, env);
        if (request.method === 'DELETE') return await deleteAnime(request, env);
        throw new HttpError(405, 'Metode tidak didukung.');
      }
      throw new HttpError(404, 'Tidak ditemukan.');
    } catch (err) {
      if (err instanceof HttpError) return reply({ error: err.message }, err.status, request, env);
      console.error('Kesalahan tak terduga:', err && err.message);
      return reply({ error: 'Terjadi kesalahan di penghubung.' }, 500, request, env);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(cekRilis(env).then(
      (h) => console.log('Cek rilis:', JSON.stringify(h)),
      (e) => console.error('Cek rilis gagal:', e && e.message)));
  },
};

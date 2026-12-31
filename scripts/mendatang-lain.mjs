// Menulis mendatang-lain.js: film (TMDB), drama (TMDB), dan game (RAWG) yang akan datang.
// Dijalankan oleh GitHub Actions: node scripts/mendatang-lain.mjs
// Butuh secret TMDB_API_KEY (film dan drama) dan RAWG_API_KEY (game). Sumber yang kuncinya kosong dilewati.
// Hanya menulis berkas jika isinya berubah. Sumber yang gagal mempertahankan data lamanya.

import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const UA = 'watchlist-mendatang/1.0 (situs pribadi)';
const BERKAS = 'mendatang-lain.js';
const JENDELA_HARI = 240;
const tidur = (ms) => new Promise((r) => setTimeout(r, ms));
const ymd = (d) => d.toISOString().slice(0, 10);

const GENRE_FILM = { 28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime', 99: 'Documentary', 18: 'Drama', 10751: 'Family', 14: 'Fantasy', 36: 'History', 27: 'Horror', 10402: 'Music', 9648: 'Mystery', 10749: 'Romance', 878: 'Sci-Fi', 53: 'Thriller', 10752: 'War', 37: 'Western' };
const BAHASA = { ko: 'Korea', ja: 'Jepang', en: 'Barat' };

async function tmdb(path, params, kunci, fetchFn) {
  const url = new URL('https://api.themoviedb.org/3' + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const headers = { Accept: 'application/json', 'User-Agent': UA };
  if (kunci.startsWith('eyJ')) headers.Authorization = `Bearer ${kunci}`; else url.searchParams.set('api_key', kunci);
  const res = await fetchFn(url.toString(), { headers });
  if (!res.ok) throw new Error(`TMDB membalas kode ${res.status}`);
  return res.json();
}

const poster = (p) => (p ? 'https://image.tmdb.org/t/p/w342' + p : null);
const urut = (a, b) => a.tanggal.localeCompare(b.tanggal) || a.judul.localeCompare(b.judul);

export const ubahFilm = (r) => (r.title && r.release_date ? {
  id: 'f' + r.id, judul: r.title, url: `https://www.themoviedb.org/movie/${r.id}`, cover: poster(r.poster_path), tanggal: r.release_date,
  info: (r.genre_ids || []).map((g) => GENRE_FILM[g]).filter(Boolean).slice(0, 2).join(' · ') || null,
} : null);

export const ubahDrama = (r) => (r.name && r.first_air_date ? {
  id: 'd' + r.id, judul: r.name, url: `https://www.themoviedb.org/tv/${r.id}`, cover: poster(r.poster_path), tanggal: r.first_air_date,
  info: BAHASA[r.original_language] || null,
} : null);

async function banyak(ambil, ubah, halamanMaks, jeda) {
  const hasil = new Map();
  for (let h = 1; h <= halamanMaks; h++) {
    if (h > 1) await tidur(jeda);
    let j;
    try { j = await ambil(h); } catch (e) { if (hasil.size) break; throw e; }
    for (const r of j.results || []) { const x = ubah(r); if (x) hasil.set(x.id, x); }
    if (h >= (j.total_pages || 1)) break;
  }
  return [...hasil.values()].sort(urut);
}

export function ambilFilm(kunci, fetchFn = fetch, sekarang = new Date(), jeda = 300) {
  return banyak((halaman) => tmdb('/discover/movie', {
    language: 'en-US', region: 'US', include_adult: 'false', sort_by: 'popularity.desc', with_release_type: '2|3', page: String(halaman),
    'release_date.gte': ymd(sekarang), 'release_date.lte': ymd(new Date(sekarang.getTime() + JENDELA_HARI * 86400000)),
  }, kunci, fetchFn), ubahFilm, 4, jeda);
}

export function ambilDrama(kunci, fetchFn = fetch, sekarang = new Date(), jeda = 300) {
  return banyak((halaman) => tmdb('/discover/tv', {
    language: 'en-US', include_adult: 'false', sort_by: 'popularity.desc', with_genres: '18', without_genres: '16', with_original_language: 'ko|ja|en', page: String(halaman),
    'first_air_date.gte': ymd(sekarang), 'first_air_date.lte': ymd(new Date(sekarang.getTime() + JENDELA_HARI * 86400000)),
  }, kunci, fetchFn), ubahDrama, 3, jeda);
}

const PLATFORM = [[/playstation 5/i, 'PS5'], [/playstation 4/i, 'PS4'], [/xbox/i, 'Xbox'], [/switch/i, 'Switch'], [/^pc$/i, 'PC']];
const singkat = (nama) => (PLATFORM.find(([re]) => re.test(nama)) || [])[1];

export function ubahGame(r) {
  if (!r.name || !r.released || !r.slug) return null;
  const plat = [...new Set((r.platforms || []).map((p) => singkat(p.platform?.name || '')).filter(Boolean))];
  return {
    id: 'g' + r.id, judul: r.name, url: `https://rawg.io/games/${r.slug}`,
    cover: r.background_image ? r.background_image.replace('/media/', '/media/resize/420/-/') : null,
    tanggal: r.released, info: plat.join(' · ') || null,
  };
}

export async function ambilGame(kunci, fetchFn = fetch, sekarang = new Date(), jeda = 300) {
  const hasil = new Map();
  for (let h = 1; h <= 3; h++) {
    if (h > 1) await tidur(jeda);
    const url = new URL('https://api.rawg.io/api/games');
    const p = { key: kunci, dates: `${ymd(sekarang)},${ymd(new Date(sekarang.getTime() + JENDELA_HARI * 86400000))}`, ordering: '-added', page_size: '40', platforms: '4,187,186,7,18,1', page: String(h) };
    for (const [k, v] of Object.entries(p)) url.searchParams.set(k, v);
    const res = await fetchFn(url.toString(), { headers: { Accept: 'application/json', 'User-Agent': UA } });
    if (!res.ok) { if (hasil.size) break; throw new Error(`RAWG membalas kode ${res.status}`); }
    const j = await res.json();
    for (const r of j.results || []) { const x = ubahGame(r); if (x) hasil.set(x.id, x); }
    if (!j.next) break;
  }
  return [...hasil.values()].sort(urut);
}

const render = (isi, diperbarui) => `// Dibuat otomatis oleh scripts/mendatang-lain.mjs. Jangan diubah manual.\nwindow.MENDATANG_LAIN = ${JSON.stringify({ diperbarui, ...isi })};\n`;
const isiLama = (teks) => {
  try { const j = JSON.parse(teks.match(/window\.MENDATANG_LAIN = (\{[\s\S]*\});/)[1]); delete j.diperbarui; return j; } catch { return null; }
};

export async function jalankan(deps = {}) {
  const env = deps.env || process.env, f = deps.fetch || fetch, log = deps.log || console.log, berkas = deps.berkas || BERKAS;
  const sekarang = deps.sekarang || new Date(), jeda = deps.jeda ?? 300;
  const lama = await (deps.baca || ((p) => readFile(p, 'utf8').catch(() => '')))(berkas);
  const prev = (lama && isiLama(lama)) || {};
  const isi = { film: prev.film || [], drama: prev.drama || [], game: prev.game || [] };
  const tmdbKey = String(env.TMDB_API_KEY || '').trim(), rawgKey = String(env.RAWG_API_KEY || '').trim();
  const tugas = [
    ['film', tmdbKey, () => ambilFilm(tmdbKey, f, sekarang, jeda), 'TMDB_API_KEY'],
    ['drama', tmdbKey, () => ambilDrama(tmdbKey, f, sekarang, jeda), 'TMDB_API_KEY'],
    ['game', rawgKey, () => ambilGame(rawgKey, f, sekarang, jeda), 'RAWG_API_KEY'],
  ];
  let berhasil = 0;
  for (const [nama, kunci, ambil, rahasia] of tugas) {
    if (!kunci) { log(`Peringatan: ${nama} dilewati karena secret ${rahasia} kosong.`); continue; }
    try { isi[nama] = await ambil(); berhasil++; } catch (e) { log(`Peringatan: ${nama} gagal (${e.message}); data lama dipertahankan.`); }
  }
  if (!berhasil) throw new Error('Tidak ada sumber yang berhasil diambil. Periksa secret TMDB_API_KEY dan RAWG_API_KEY, dan lihat peringatan di atas.');
  if (JSON.stringify(isi) === JSON.stringify(lama ? isiLama(lama) : null)) { log('Tidak ada perubahan.'); return { ditulis: false, isi }; }
  await (deps.tulis || ((p, t) => writeFile(p, t, 'utf8')))(berkas, render(isi, sekarang.toISOString()));
  log(`Selesai: ${isi.film.length} film, ${isi.drama.length} drama, ${isi.game.length} game.`);
  return { ditulis: true, isi };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  jalankan().catch((e) => { console.error(e.message); process.exit(1); });
}

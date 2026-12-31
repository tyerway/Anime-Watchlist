// Menulis mendatang.js: daftar anime yang akan tayang (AniList) dan berita anime (RSS Anime News Network).
// Dijalankan oleh GitHub Actions (AniList memblokir alamat server Cloudflare, tetapi tidak server GitHub):
//   node scripts/mendatang.mjs
// Tanpa kunci API. Hanya menulis berkas jika isinya berubah, supaya tidak ada commit kosong.

import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const UA = 'watchlist-mendatang/1.0 (situs pribadi)';
const BERKAS = 'mendatang.js';
const JUMLAH_BERITA = 10;

const pad = (n) => String(n).padStart(2, '0');
const fuzzy = (d) => Number(`${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`);

export function ubahAnime(m) {
  const d = m.startDate || {};
  if (!d.year || !d.month) return null; // tanggal belum jelas: tidak ditampilkan
  const judul = m.title?.english || m.title?.romaji || m.title?.native;
  if (!judul || !m.siteUrl) return null;
  return {
    id: m.id,
    judul,
    url: m.siteUrl,
    cover: m.coverImage?.large || null,
    tanggal: d.day ? `${d.year}-${pad(d.month)}-${pad(d.day)}` : `${d.year}-${pad(d.month)}`, // hari bisa kosong
    format: m.format || null,
    studio: m.studios?.nodes?.[0]?.name || null,
    genre: (m.genres || []).slice(0, 3),
  };
}

const HALAMAN_MAKS = 8;     // 8 x 50 = sampai 400 judul
const JENDELA_HARI = 240;   // sekitar 8 bulan ke depan
const tidur = (ms) => new Promise((r) => setTimeout(r, ms));

export async function ambilAnime(fetchFn = fetch, sekarang = new Date(), jeda = 800) {
  // "greater" bersifat ketat, jadi mulai dari kemarin supaya yang tayang hari ini ikut
  const dari = fuzzy(new Date(sekarang.getTime() - 86400000));
  const sampai = fuzzy(new Date(sekarang.getTime() + JENDELA_HARI * 86400000));
  const semua = new Map();
  for (let halaman = 1; halaman <= HALAMAN_MAKS; halaman++) {
    if (halaman > 1) await tidur(jeda);
    const res = await fetchFn('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
      body: JSON.stringify({
        query: `query ($dari: FuzzyDateInt, $sampai: FuzzyDateInt, $halaman: Int) { Page(page: $halaman, perPage: 50) {
          pageInfo { hasNextPage }
          media(type: ANIME, status: NOT_YET_RELEASED, countryOfOrigin: JP, isAdult: false, startDate_greater: $dari, startDate_lesser: $sampai, sort: START_DATE) {
            id siteUrl format genres title { romaji english native } coverImage { large } startDate { year month day } studios(isMain: true) { nodes { name } }
          } } }`,
        variables: { dari, sampai, halaman },
      }),
    });
    if (!res.ok) {
      if (semua.size) break; // sebagian sudah didapat: pakai itu
      throw new Error(`AniList membalas kode ${res.status}: ${(await res.text()).replace(/\s+/g, ' ').slice(0, 160)}`);
    }
    const page = (await res.json())?.data?.Page;
    for (const x of (page?.media || []).map(ubahAnime).filter(Boolean)) semua.set(x.id, x);
    if (!page?.pageInfo?.hasNextPage) break;
  }
  return [...semua.values()].sort((a, b) => a.tanggal.localeCompare(b.tanggal) || a.judul.localeCompare(b.judul));
}

const entitas = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#39;': "'", '&#x27;': "'", '&nbsp;': ' ' };
const dekode = (s) => String(s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, k) => {
    if (entitas[m]) return entitas[m];
    if (k[0] === '#') { const n = k[1].toLowerCase() === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
    return m;
  })
  .replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
const tag = (blok, nama) => (blok.match(new RegExp(`<${nama}[^>]*>([\\s\\S]*?)</${nama}>`, 'i')) || [])[1];

export function bacaRss(xml) {
  const hasil = [];
  for (const m of String(xml).matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const judul = dekode(tag(m[1], 'title'));
    const url = dekode(tag(m[1], 'link'));
    const waktu = new Date(dekode(tag(m[1], 'pubDate')));
    if (!judul || !/^https:\/\//.test(url) || Number.isNaN(waktu.getTime())) continue;
    hasil.push({ judul, url, tanggal: waktu.toISOString(), kategori: dekode(tag(m[1], 'category')) || null });
  }
  return hasil.sort((a, b) => b.tanggal.localeCompare(a.tanggal)).slice(0, JUMLAH_BERITA);
}

export async function ambilBerita(fetchFn = fetch) {
  const res = await fetchFn('https://www.animenewsnetwork.com/all/rss.xml?ann-edition=w', { headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/xml, text/xml' } });
  if (!res.ok) throw new Error(`Anime News Network membalas kode ${res.status}`);
  return bacaRss(await res.text());
}

const render = (isi, diperbarui) => `// Dibuat otomatis oleh scripts/mendatang.mjs. Jangan diubah manual.\nwindow.MENDATANG = ${JSON.stringify({ diperbarui, ...isi })};\n`;
const isiLama = (teks) => {
  try { const j = JSON.parse(teks.match(/window\.MENDATANG = (\{[\s\S]*\});/)[1]); delete j.diperbarui; return JSON.stringify(j); } catch { return null; }
};

export async function jalankan(deps = {}) {
  const f = deps.fetch || fetch, log = deps.log || console.log, berkas = deps.berkas || BERKAS;
  const lama = await (deps.baca || ((p) => readFile(p, 'utf8').catch(() => '')))(berkas);
  const prev = lama ? JSON.parse(isiLama(lama) || '{}') : {};
  const isi = { anime: prev.anime || [], berita: prev.berita || [] }; // gagal sebagian: pertahankan data lama
  const galat = [];
  try { isi.anime = await ambilAnime(f, deps.sekarang); } catch (e) { galat.push('Anime mendatang: ' + e.message); }
  try { isi.berita = await ambilBerita(f); } catch (e) { galat.push('Berita: ' + e.message); }
  galat.forEach((g) => log('Peringatan: ' + g));
  if (galat.length === 2) throw new Error('Kedua sumber gagal, berkas tidak diubah.');
  if (JSON.stringify(isi) === (lama ? isiLama(lama) : null)) { log('Tidak ada perubahan.'); return { ditulis: false, isi }; }
  await (deps.tulis || ((p, t) => writeFile(p, t, 'utf8')))(berkas, render(isi, (deps.sekarang || new Date()).toISOString()));
  log(`Selesai: ${isi.anime.length} anime mendatang, ${isi.berita.length} berita.`);
  return { ditulis: true, isi };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  jalankan().catch((e) => { console.error(e.message); process.exit(1); });
}

// Mode terang/gelap dan warna aksen. Dimuat di <head> supaya tema terpasang sebelum halaman tampil (tanpa kedip).
(function () {
  var KUNCI = 'anime-tampilan';
  // warna: isi tombol/chip; teks: tulisan di atas isi itu; gelap: warna aksen sebagai tulisan di latar terang
  var AKSEN = [
    { id: 'turquoise', nama: 'Turquoise', warna: '#48d1cc', teks: '#04302e', gelap: '#0d7773' },
    { id: 'biru', nama: 'Biru', warna: '#6c9bff', teks: '#0a1a3d', gelap: '#2f5fd0' },
    { id: 'hijau', nama: 'Hijau', warna: '#5ccf8a', teks: '#07301a', gelap: '#1a7a45' },
    { id: 'ungu', nama: 'Ungu', warna: '#a78bfa', teks: '#1d0f4a', gelap: '#6a45d6' },
    { id: 'koral', nama: 'Koral', warna: '#ff7a6b', teks: '#3a0b06', gelap: '#c0392b' },
    { id: 'pink', nama: 'Pink', warna: '#ff7ea8', teks: '#2a0f1b', gelap: '#c2386f' }
  ];
  var root = document.documentElement;
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function baca() {
    var p = {};
    try { p = JSON.parse(localStorage.getItem(KUNCI) || '{}') || {}; } catch (e) { p = {}; }
    return {
      mode: ['light', 'dark', 'system'].indexOf(p.mode) >= 0 ? p.mode : 'dark',
      aksen: AKSEN.some(function (a) { return a.id === p.aksen; }) ? p.aksen : 'turquoise'
    };
  }
  function simpan(p) { try { localStorage.setItem(KUNCI, JSON.stringify(p)); } catch (e) { /* penyimpanan diblokir: tema hanya berlaku sementara */ } }
  var pil = baca();

  function terapkan() {
    var gelap = pil.mode === 'dark' || (pil.mode === 'system' && (!mq || mq.matches));
    var a = AKSEN.filter(function (x) { return x.id === pil.aksen; })[0] || AKSEN[0];
    root.setAttribute('data-tema', gelap ? 'dark' : 'light');
    root.style.setProperty('--aksen', a.warna);
    root.style.setProperty('--aksen-teks', a.teks);
    root.style.setProperty('--aksen-link', gelap ? a.warna : a.gelap);
  }
  terapkan();
  if (mq) (mq.addEventListener ? mq.addEventListener('change', function () { if (pil.mode === 'system') terapkan(); }) : null);
  window.addEventListener('storage', function (e) { if (e.key === KUNCI) { pil = baca(); terapkan(); if (ui) ui.segarkan(); } });

  // ---------- Panel Tampilan ----------
  var ui = null;
  function el(tag, attrs, kids) {
    var e = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') e.textContent = attrs[k];
      else if (k === 'style') e.style.cssText = attrs[k];
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), attrs[k]);
      else e.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) { if (c) e.appendChild(c); });
    return e;
  }

  function pasang() {
    var bar = document.querySelector('.top-in');
    if (!bar || ui) return;
    var NS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '2'); svg.setAttribute('aria-hidden', 'true');
    var c = document.createElementNS(NS, 'circle'); c.setAttribute('cx', '12'); c.setAttribute('cy', '12'); c.setAttribute('r', '9');
    var d = document.createElementNS(NS, 'path'); d.setAttribute('d', 'M12 3a9 9 0 0 0 0 18z'); d.setAttribute('fill', 'currentColor');
    svg.appendChild(c); svg.appendChild(d);

    var btn = el('button', { type: 'button', class: 'tema-btn', 'aria-label': 'Tampilan: mode dan warna aksen', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', title: 'Tampilan' }, [svg]);
    var namaEl = el('p', { class: 'tema-nama' });
    var modeBox = el('div', { class: 'tema-mode', role: 'group', 'aria-label': 'Mode tampilan' });
    var warnaBox = el('div', { class: 'tema-warna', role: 'group', 'aria-label': 'Warna aksen' });
    var panel = el('div', { class: 'tema-panel', role: 'dialog', 'aria-label': 'Tampilan', hidden: '' }, [
      el('h2', { text: 'Tampilan' }),
      el('h3', { text: 'Mode' }), modeBox,
      el('h3', { text: 'Warna aksen' }), warnaBox, namaEl,
      el('p', { class: 'tema-cat', text: 'Disimpan di peramban ini.' })
    ]);

    var MODE = [['light', 'Terang', '<i class="l">Aa</i>'], ['dark', 'Gelap', '<i class="d">Aa</i>'], ['system', 'Sistem', '<i class="l">Aa</i><i class="d">Aa</i>']];
    MODE.forEach(function (m) {
      var pv = el('span', { class: 'pv' }); pv.innerHTML = m[2]; // isi tetap (tanpa data pengguna)
      modeBox.appendChild(el('button', { type: 'button', 'data-mode': m[0], onclick: function () { pil.mode = m[0]; simpan(pil); terapkan(); segarkan(); } }, [pv, el('span', { text: m[1] })]));
    });
    AKSEN.forEach(function (a) {
      warnaBox.appendChild(el('button', { type: 'button', 'data-aksen': a.id, title: a.nama, 'aria-label': 'Aksen ' + a.nama,
        style: '--c:' + a.warna + ';--ct:' + a.teks, onclick: function () { pil.aksen = a.id; simpan(pil); terapkan(); segarkan(); } }));
    });

    function segarkan() {
      Array.prototype.forEach.call(modeBox.children, function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-mode') === pil.mode)); });
      Array.prototype.forEach.call(warnaBox.children, function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-aksen') === pil.aksen)); });
      var a = AKSEN.filter(function (x) { return x.id === pil.aksen; })[0];
      namaEl.textContent = a ? a.nama : '';
    }
    function letak() {
      var r = btn.getBoundingClientRect();
      panel.style.top = Math.round(r.bottom + 8) + 'px';
      panel.style.right = Math.max(12, Math.round(window.innerWidth - r.right)) + 'px';
    }
    function buka() { panel.hidden = false; btn.setAttribute('aria-expanded', 'true'); letak(); var p = panel.querySelector('[aria-pressed="true"]'); if (p) p.focus(); }
    function tutup(fokus) { if (panel.hidden) return; panel.hidden = true; btn.setAttribute('aria-expanded', 'false'); if (fokus) btn.focus(); }
    btn.addEventListener('click', function () { if (panel.hidden) buka(); else tutup(false); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') tutup(true); });
    document.addEventListener('click', function (e) { if (!panel.hidden && !panel.contains(e.target) && !btn.contains(e.target)) tutup(false); });
    window.addEventListener('resize', function () { if (!panel.hidden) letak(); });
    window.addEventListener('scroll', function () { if (!panel.hidden) letak(); }, { passive: true });

    bar.appendChild(btn); document.body.appendChild(panel);
    ui = { segarkan: segarkan }; segarkan();
  }
  function mulai() {
    pasang();
    if (!ui && window.MutationObserver) { // header disusun belakangan oleh app.js
      var mo = new MutationObserver(function () { pasang(); if (ui) mo.disconnect(); });
      mo.observe(document.body, { childList: true, subtree: true });
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mulai); else mulai();
})();

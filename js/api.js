// ============================================================
// SESI & KOMUNIKASI KE BACKEND (Google Apps Script)
// Semua permintaan = POST text/plain (menghindari preflight CORS).
// v5.7:
//  - Stale-while-revalidate: data dari cache tampil seketika, lalu
//    diperbarui di latar. Halaman dirender ulang hanya jika datanya berubah.
//  - Cache data pengguna disimpan di sessionStorage (per tab), sehingga
//    F5 tidak mulai dari nol. Dihapus saat keluar.
//  - 'sesudah': bacaan lanjutan (mis. dashboard) ikut dalam panggilan login.
//  - Setiap aksi tulis menghapus cache dan menaikkan epoch, sehingga hasil
//    segarkan lama tidak menimpa data baru.
// ============================================================
const Session = {
  get() {
    try { return JSON.parse(sessionStorage.getItem(SESSION_KEY)); } catch (e) { return null; }
  },
  set(s) { sessionStorage.setItem(SESSION_KEY, JSON.stringify(s)); },
  clear() { sessionStorage.removeItem(SESSION_KEY); Api.clear(); },
};

// Masa segar (ms) per aksi baca. Lewat masa ini data tetap tampil, lalu diperbarui di latar.
const READ_TTL = {
  dashboard: 20000, list: 20000, get: 30000, memo: 30000, img: 600000, users: 30000,
  sektor: 300000, sektorAll: 60000, par: 120000, kop: 120000, tampilan: 60000,
  loginbg: 60000, logList: 20000,
};

// Aksi yang disimpan di sessionStorage (data pengguna). Gambar dan memo tidak disimpan.
const PERSIST = new Set(['dashboard', 'list', 'get', 'users', 'par', 'kop', 'sektorAll', 'logList', 'tampilan']);

// Aksi tulis: setelah dipanggil, seluruh cache dibuang
const WRITE = new Set(['login', 'logout', 'mypass', 'save', 'submit', 'revise', 'upload', 'deleteFile',
  'decide', 'usave', 'spar', 'skop', 'ssektor', 'stampilan', 'batalkan', 'hapusUser', 'adminHapus']);

// Data referensi publik yang juga disimpan di localStorage (tampil seketika saat dibuka ulang)
const SWR = new Set(['loginbg', 'sektor']);

// Bilah tipis di atas layar saat ada permintaan ke server
const Loader = {
  n: 0,
  el() {
    let b = document.getElementById('gbar');
    if (!b) { b = document.createElement('div'); b.id = 'gbar'; document.body.appendChild(b); }
    return b;
  },
  start() { this.n++; this.el().classList.add('on'); },
  done() { this.n = Math.max(0, this.n - 1); if (!this.n) this.el().classList.remove('on'); },
};

// Kunci cache: parameter 'list' yang kosong disamakan, sehingga dashboard, daftar,
// dan panggilan login berbagi hasil yang sama (v5.7)
const kunciCache = (action, data) => {
  const d = data || {};
  const norm = action === 'list' ? { q: String(d.q || ''), status: String(d.status || '') } : d;
  return action + '|' + JSON.stringify(norm);
};

const Api = {
  _cache: new Map(),
  _inflight: new Map(),
  _on: new Map(),
  _epoch: 0,
  _tSimpan: null,

  // Kunci sessionStorage khusus pengguna yang sedang login
  _kunciSimpan() {
    const s = Session.get();
    return s && s.user ? 'kk_c|' + s.user.username : null;
  },

  // Muat cache dari sessionStorage (dipanggil sekali saat aplikasi dibuka dengan sesi aktif)
  restore() {
    const k = this._kunciSimpan();
    if (!k) return;
    try {
      const o = JSON.parse(sessionStorage.getItem(k) || '{}');
      Object.keys(o).forEach(x => { if (!this._cache.has(x)) this._cache.set(x, o[x]); });
    } catch (e) { /* data rusak: abaikan */ }
  },

  // Simpan cache ke sessionStorage, digabung dan dibatasi (debounce)
  _simpan() {
    clearTimeout(this._tSimpan);
    this._tSimpan = setTimeout(() => {
      const k = this._kunciSimpan();
      if (!k) return;
      const items = [...this._cache.entries()]
        .filter(([key]) => PERSIST.has(key.split('|')[0]))
        .sort((a, b) => b[1].t - a[1].t)
        .slice(0, 40);
      try { sessionStorage.setItem(k, JSON.stringify(Object.fromEntries(items))); }
      catch (e) { /* kuota penuh: cache memori tetap berjalan */ }
    }, 400);
  },

  clear() {
    this._cache.clear();
    this._inflight.clear();
    this._epoch++;
    try {
      Object.keys(sessionStorage).filter(k => k.startsWith('kk_c|')).forEach(k => sessionStorage.removeItem(k));
    } catch (e) { /* abaikan */ }
  },

  // Berlangganan: fn dipanggil saat data aksi tertentu berubah di latar belakang
  on(aksi, fn) {
    const daftar = Array.isArray(aksi) ? aksi : [aksi];
    daftar.forEach(a => {
      if (!this._on.has(a)) this._on.set(a, new Set());
      this._on.get(a).add(fn);
    });
    return () => daftar.forEach(a => this._on.get(a) && this._on.get(a).delete(fn));
  },
  offAll() { this._on.clear(); },
  _emit(aksi) {
    (this._on.get(aksi) || new Set()).forEach(fn => {
      try { fn(); } catch (e) { console.error(e); }
    });
  },

  // Baca nilai tersimpan lokal (localStorage), null jika belum ada
  peek(action) {
    try { const s = localStorage.getItem('kk_swr_' + action); return s ? JSON.parse(s) : null; }
    catch (e) { return null; }
  },

  async call(action, data = {}, opts = {}) {
    const ttl = READ_TTL[action];
    const key = kunciCache(action, data);
    if (ttl) {
      const hit = this._cache.get(key);
      if (hit && !opts.paksa) {
        if (Date.now() - hit.t > ttl) this._segarkan(action, data, key);   // tampil dulu, segarkan di latar
        return hit.v;
      }
      if (this._inflight.has(key)) return this._inflight.get(key);
    }
    const epoch = this._epoch;
    const p = this._request(action, data, opts).then(r => {
      if (WRITE.has(action)) { this._cache.clear(); this._epoch++; this._simpan(); }
      if (ttl && r && r.ok && epoch === this._epoch) {
        this._cache.set(key, { v: r, t: Date.now() });
        this._simpan();
      }
      if (SWR.has(action) && r && r.ok) {
        try { localStorage.setItem('kk_swr_' + action, JSON.stringify(r)); } catch (e) { /* kuota penuh: abaikan */ }
      }
      // Bacaan lanjutan dari 'sesudah' (mis. login): isi cache agar halaman tampil seketika
      if (opts.sesudah && r && r.ok && Array.isArray(r.sesudah)) {
        r.sesudah.forEach((res, i) => {
          const [a, d] = opts.sesudah[i] || [];
          if (READ_TTL[a] && res && res.ok) this._cache.set(kunciCache(a, d), { v: res, t: Date.now() });
        });
        this._simpan();
      }
      return r;
    }).finally(() => this._inflight.delete(key));
    if (ttl) this._inflight.set(key, p);
    return p;
  },

  // Segarkan di latar. Jika isinya berubah, beri tahu halaman yang sedang tampil.
  _segarkan(action, data, key) {
    if (this._inflight.has(key)) return;
    const epoch = this._epoch;
    const p = this._request(action, data, { diam: true }).then(r => {
      if (!r || !r.ok || epoch !== this._epoch) return;
      const lama = this._cache.get(key);
      this._cache.set(key, { v: r, t: Date.now() });
      this._simpan();
      if (!lama || JSON.stringify(lama.v) !== JSON.stringify(r)) this._emit(action);
    }).catch(() => { /* gagal segarkan: data lama tetap tampil */ })
      .finally(() => this._inflight.delete(key));
    this._inflight.set(key, p);
  },

  async _request(action, data, opts = {}) {
    const s = Session.get();
    const body = { action, token: s ? s.token : '', data };
    if (opts.sesudah) body.sesudah = opts.sesudah;
    if (!opts.diam) Loader.start();
    try {
      let res;
      try {
        res = await fetch(GAS_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify(body),
        });
      } catch (e) {
        return { ok: false, msg: 'Tidak dapat terhubung ke server. Periksa koneksi internet.' };
      }
      let json;
      try { json = await res.json(); }
      catch (e) { return { ok: false, msg: 'Respons server tidak valid. Periksa GAS_URL di js/config.js.' }; }
      // Token diperbarui server (mis. setelah ganti password): simpan diam-diam
      if (json.tokenBaru && s) {
        s.token = json.tokenBaru;
        Session.set(s);
      }
      if (json.expired) {
        Session.clear();
        location.hash = '#/login';
        Toast.show(json.msg || 'Sesi berakhir.', 'error');
      }
      return json;
    } finally {
      if (!opts.diam) Loader.done();
    }
  },
};

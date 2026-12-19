/* ジャグラー版 音の聞き分けエンジン
   考え方（ハナハナ版 v26〜 の学習モードを小さくしたもの）
   1. 10ms前後ごとに 300Hz〜10kHz を24帯域に分け、帯域ごとに「いつもの騒音」からどれだけ大きいかを測る
   2. 騒音より大きい区間を1つの「出来事」にまとめる（ピピピ…のような払い出し音はリズムごと1つ）
   3. 出来事を、ユーザーが教えた見本（ぶどう・チェリー）と「数えない音」と比べる（帯付きDTW）
   4. 見本にはっきり近く、数えない音や他の役より明らかに近いときだけ「候補」にする（慎重側）
   ネット素材は使わず、見本はその場の実機の音だけ。 */
(function (root) {
  const N = 1024, HOP = 512, NB = 24;
  const P = {
    act: 9,        // 騒音から何dB大きければ「鳴っている」とみなすか
    gap: 7,        // 何フレーム静かになったら出来事の終わりとするか（約80ms）
    minF: 3,       // これより短い出来事は捨てる
    maxF: 260,     // これより長いのは曲（ボーナス中など）とみなして捨てる（約3秒）
    thr: 0.30,     // 見本との距離がこれ以下なら似ている
    marg: 0.80,    // 2番目の役・数えない音より、この比率以上近いこと
    lvGate: 5,     // 見本より何dB小さい音を無視するか（となりの台対策）
    autoMin: 3,    // 自動で数えるのに必要な見本の数
    roleCap: 12, negCap: 80
  };
  const HANN = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));

  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let j = 0; j < len / 2; j++) {
          const k = i + j, l = k + len / 2;
          const tr = re[l] * cr - im[l] * ci, ti = re[l] * ci + im[l] * cr;
          re[l] = re[k] - tr; im[l] = im[k] - ti; re[k] += tr; im[k] += ti;
          const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
        }
      }
    }
  }

  /* 出来事 → 照合しやすい形（各フレームを単位ベクトルに） */
  function prep(ev) {
    if (ev._p) return ev._p;
    const n = ev.f.length / NB, U = new Float32Array(ev.f.length), E = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0, m = 0;
      for (let b = 0; b < NB; b++) { const v = ev.f[i * NB + b]; s += v * v; if (v > m) m = v; }
      s = Math.sqrt(s) || 1; E[i] = m;
      for (let b = 0; b < NB; b++) U[i * NB + b] = ev.f[i * NB + b] / s;
    }
    return (ev._p = { n, U, E });
  }
  function fd(a, i, b, j) {
    const ea = a.E[i], eb = b.E[j];
    if (ea < 4 && eb < 4) return 0;   // どちらも静か（ピッとピッの間）
    if (ea < 4 || eb < 4) return 1;   // 片方だけ鳴っている
    let c = 0; for (let k = 0; k < NB; k++) c += a.U[i * NB + k] * b.U[j * NB + k];
    return 1 - c;
  }
  /* 帯付きDTW：長さが大きく違うものは別の音（短い音が長い音の一部に似るだけでは一致にしない） */
  function dist(x, y) {
    const a = prep(x), b = prep(y), n = a.n, m = b.n;
    const w = Math.max(3, Math.round(0.2 * Math.max(n, m)));
    if (Math.abs(n - m) > w) return 9;
    const INF = 1e9;
    let prev = new Float32Array(m + 1).fill(INF), cur = new Float32Array(m + 1);
    prev[0] = 0;
    for (let i = 1; i <= n; i++) {
      cur.fill(INF);
      const j0 = Math.max(1, i - w), j1 = Math.min(m, i + w);
      for (let j = j0; j <= j1; j++) {
        const best = Math.min(prev[j], prev[j - 1], cur[j - 1]);
        cur[j] = best + fd(a, i - 1, b, j - 1);
      }
      const t = prev; prev = cur; cur = t;
    }
    return prev[m] / (n + m) * 2 + 0.3 * Math.abs(Math.log(n / m));
  }

  /* 保存用：1フレーム24バイトに詰めて base64 */
  function pack(ev) {
    let s = ''; for (let i = 0; i < ev.f.length; i++) s += String.fromCharCode(Math.max(0, Math.min(255, Math.round(ev.f[i] * 4))));
    return { d: (typeof btoa === 'function' ? btoa(s) : Buffer.from(s, 'binary').toString('base64')), lv: Math.round(ev.lv * 10) / 10, t: ev.t0 || 0 };
  }
  function unpack(o) {
    if (o.f) return o;
    const s = typeof atob === 'function' ? atob(o.d) : Buffer.from(o.d, 'base64').toString('binary');
    const f = new Float32Array(s.length); for (let i = 0; i < s.length; i++) f[i] = s.charCodeAt(i) / 4;
    Object.defineProperty(o, 'f', { value: f, enumerable: false });
    return o;
  }

  /* 見本を覚える・判定する */
  function makeBook(data) {
    const B = data || { roles: {}, neg: [] };
    B.roles = B.roles || {}; B.neg = B.neg || [];
    return {
      data: B,
      add(role, ev) {
        const o = pack(ev); unpack(o);
        if (role === '__none') { B.neg.push(o); if (B.neg.length > P.negCap) B.neg.splice(0, B.neg.length - P.negCap); return; }
        const L = B.roles[role] || (B.roles[role] = []);
        L.push(o); if (L.length > P.roleCap) L.splice(0, L.length - P.roleCap);
      },
      count(role) { return role === '__none' ? B.neg.length : (B.roles[role] || []).length; },
      clear() { B.roles = {}; B.neg = []; },
      /* 戻り値 {role, d, sure, why}  role=null なら数えない */
      judge(ev) {
        let best = null, bd = 9, second = 9, bestLv = null;
        for (const r in B.roles) {
          const L = B.roles[r]; if (!L.length) continue;
          let d = 9; for (const o of L) d = Math.min(d, dist(ev, unpack(o)));
          const lvs = L.map(o => o.lv).sort((a, b) => a - b), lv = lvs[lvs.length >> 1];
          if (d < bd) { second = bd; bd = d; best = r; bestLv = lv; } else if (d < second) second = d;
        }
        if (!best) return { role: null, d: 9, why: '見本なし' };
        let nd = 9; for (const o of B.neg) { if (o.lv < ev.lv - 6) continue; nd = Math.min(nd, dist(ev, unpack(o))); }
        if (bd > P.thr) return { role: null, d: bd, near: best, why: '見本と似ていない' };
        if (bestLv != null && ev.lv < bestLv - P.lvGate) return { role: null, d: bd, near: best, why: '音が小さい（となりの台かも）' };
        if (bd > second * P.marg) return { role: null, d: bd, near: best, why: '2つの役で迷った' };
        if (bd > nd * P.marg) return { role: null, d: bd, near: best, why: '数えない音にも似ている' };
        return { role: best, d: bd, sure: this.count(best) >= P.autoMin, why: '一致' };
      }
    };
  }

  /* マイクの音 → 出来事 */
  function makeListener(sr, onEvent, onMusic) {
    const bw = sr / N, top = Math.min(10000, sr / 2 - bw), edges = [];
    for (let b = 0; b <= NB; b++) edges.push(300 * Math.pow(top / 300, b / NB));
    const k0 = [], k1 = [];
    for (let b = 0; b < NB; b++) { k0.push(Math.max(1, Math.floor(edges[b] / bw))); k1.push(Math.max(k0[b] + 1, Math.floor(edges[b + 1] / bw))); }
    const ring = new Float32Array(N), re = new Float32Array(N), im = new Float32Array(N), db = new Float32Array(NB), sp = new Float32Array(NB), floor = new Float32Array(NB).fill(NaN);
    let w = 0, cnt = 0, t = 0, cur = null, music = false, frames = 0, quiet = 0;
    const hopMs = HOP / sr * 1000;
    const L = { level: -100, active: 0, t: 0, hopMs };
    function endEv() {
      const c = cur; cur = null; if (!c) return;
      const keep = c.n - c.q; if (keep < P.minF) return;
      const f = new Float32Array(keep * NB); for (let i = 0; i < keep; i++) f.set(c.fr[i], i * NB);
      if (music) return;   // 曲が鳴っている間の音は数えない
      const lv = c.lv.slice(0, keep).sort((a, b) => a - b);
      onEvent({ f, lv: lv[lv.length >> 1], t0: c.t0, t1: c.t0 + keep * hopMs, ms: keep * hopMs });
    }
    function frame() {
      for (let i = 0; i < N; i++) { re[i] = ring[(w + i) % N] * HANN[i]; im[i] = 0; }
      fft(re, im);
      let tot = 0;
      for (let b = 0; b < NB; b++) {
        let s = 0; for (let k = k0[b]; k < k1[b]; k++) s += re[k] * re[k] + im[k] * im[k];
        s /= (k1[b] - k0[b]); tot += s; sp[b] = frames ? 0.5 * sp[b] + 0.5 * s : s; db[b] = 10 * Math.log10(sp[b] + 1e-14);
      }
      let abs = -140; for (let b = 0; b < NB; b++) if (db[b] > abs) abs = db[b];   // 大きさ＝一番強い帯域の絶対レベル（騒音に左右されにくい）
      frames++;
      const ex = new Float32Array(NB); let m1 = 0, m2 = 0, m3 = 0;
      for (let b = 0; b < NB; b++) {
        if (isNaN(floor[b])) floor[b] = db[b];
        const e = db[b] - floor[b];
        // 騒音の床：下がるのは速く、上がるのはゆっくり（鳴っている音に引っ張られない）
        floor[b] += frames < 40 ? e * 0.3 : e < 0 ? e * 0.05 : e * (cur ? 0.001 : 0.01);
        const v = ex[b] = Math.max(0, e);
        if (v > m1) { m3 = m2; m2 = m1; m1 = v; } else if (v > m2) { m3 = m2; m2 = v; } else if (v > m3) m3 = v;
      }
      const mx = (m1 + m2 + m3) / 3;   // 上位3帯域の平均（1帯域だけのゆらぎで反応しない）
      L.level = abs; L.active = mx; L.t = t;
      const warm = frames > 40;
      quiet = mx >= P.act ? 0 : quiet + 1;
      if (warm && mx >= P.act) {
        if (!cur) cur = { t0: t, fr: [], lv: [], n: 0, q: 0 };
        cur.fr.push(ex); cur.lv.push(abs); cur.n++; cur.q = 0;
        if (cur.n > P.maxF) { cur = null; if (!music) { music = true; onMusic && onMusic(true, t); } }
      } else if (cur) {
        cur.fr.push(ex); cur.lv.push(abs); cur.n++; cur.q++;
        if (cur.q >= P.gap) endEv();
      }
      if (music && !cur && quiet > 150) { music = false; onMusic && onMusic(false, t); }
      t += hopMs;
    }
    L.feed = function (x) {
      for (let i = 0; i < x.length; i++) { ring[w] = x[i]; w = (w + 1) % N; if (++cnt === HOP) { cnt = 0; frame(); } }
    };
    L.flush = endEv;
    return L;
  }

  const api = { P, makeListener, makeBook, dist, pack, unpack, NB };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.JugEngine = api;
})(typeof self !== 'undefined' ? self : this);

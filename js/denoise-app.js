/* Mosaphoto — page Débruitage. Tout est traité localement, rien n'est envoyé. */
(function () {
  'use strict';

  const RAW_EXT = /\.(dng|cr2|cr3|crw|nef|nrw|arw|srf|sr2|raf|orf|rw2|pef|srw|raw|3fr|iiq|erf|kdc|mrw|x3f|rwl|mos|mef|dcr|gpr|fff|cap)$/i;
  const DEFAULTS = {
    // Valeurs choisies sur un banc d'essai (photos propres + bruit réaliste) :
    // les RAW, plus bruités et au bruit plus "gros grain", supportent plus de force.
    jpeg: { luma: 40, chroma: 35, detail: 35 },
    raw: { luma: 70, chroma: 70, detail: 25 },
  };
  const STRIP = 768; // hauteur des bandes à l'export

  // Codes d'erreur affichés à l'utilisateur : [titre, explication].
  const ERRORS = {
    'RAW-00': ['Erreur du décodeur RAW', 'Le décodeur a rencontré un problème inattendu avec ce fichier.'],
    'RAW-01': ['Fichier non reconnu', 'Ce fichier n’est pas un RAW lisible, ou cet appareil n’est pas encore connu du décodeur.'],
    'RAW-02': ['Fichier abîmé ou incomplet', 'Le RAW semble endommagé ou tronqué (copie interrompue ?). Recopiez-le depuis la carte mémoire.'],
    'RAW-03': ['Mémoire insuffisante', 'Ce RAW est trop lourd pour la mémoire disponible sur cet appareil. Essayez sur un ordinateur.'],
    'RAW-04': ['Ouvert en fichier local', 'Les RAW ne s’ouvrent que depuis l’adresse web de l’appli, pas en ouvrant le fichier .html directement.'],
    'RAW-05': ['Décodeur RAW indisponible', 'Le décodeur n’a pas pu se charger (navigateur trop ancien ou connexion coupée). Rechargez la page.'],
    'RAW-06': ['Type de RAW non géré', 'Les capteurs monochromes, Foveon (Sigma) et les fichiers multi-images ne sont pas pris en charge.'],
    'IMG-01': ['Image illisible', 'Ce navigateur ne sait pas lire ce format (par ex. HEIC hors Safari). Convertissez-la en JPEG.'],
    'IMG-02': ['Image trop grande', 'L’image dépasse la taille que ce navigateur sait traiter.'],
    'GPU-01': ['Carte graphique indisponible', 'Le débruitage a besoin de WebGL 2 : navigateur récent et accélération matérielle activée.'],
    'GPU-02': ['Erreur de la carte graphique', 'Le calcul a échoué, souvent par manque de mémoire graphique. Fermez d’autres onglets et réessayez.'],
    'EXP-01': ['Export impossible', 'Pas assez de mémoire pour créer le fichier final sur cet appareil.'],
    'EXP-02': ['DNG non disponible', 'Ce navigateur est trop ancien pour compresser un DNG. Mettez-le à jour ou utilisez un ordinateur.'],
  };
  class AppError extends Error {
    constructor(code, detail) { super(ERRORS[code][1]); this.code = code; this.detail = detail || ''; }
  }
  const isMemoryError = (e) => e instanceof RangeError || /memory|alloc|OOM/i.test(String(e && e.message));

  function rawError(e) {
    if (e instanceof AppError) return e;
    const m = String((e && e.message) || e);
    if (isMemoryError(e)) return new AppError('RAW-03', m);
    if (/unsupported|not raw|reading 'data'|file_unsupported/i.test(m)) return new AppError('RAW-01', m);
    if (/input\/output|data error|corrupt|truncat|eof|io_error|nonexist/i.test(m)) return new AppError('RAW-02', m);
    return new AppError('RAW-00', m);
  }

  // Affiche une erreur avec son code dans `box` (bloc Photo ou bloc Export).
  function showError(box, err) {
    const e = err instanceof AppError ? err : new AppError('GPU-02', String((err && err.message) || err));
    box.innerHTML = '';
    box.classList.add('error');
    const t = document.createElement('b');
    const code = document.createElement('span');
    code.className = 'code'; code.textContent = e.code;
    t.append(code, ' ' + ERRORS[e.code][0]);
    const p = document.createElement('div'); p.textContent = e.message;
    box.append(t, p);
    if (e.detail) {
      const d = document.createElement('small'); d.textContent = 'Détail : ' + e.detail;
      box.appendChild(d);
    }
    box.hidden = false;
  }
  function clearError(box) { box.hidden = true; box.classList.remove('error'); }

  const $ = (id) => document.getElementById(id);
  const els = {
    status: $('status'), dropzone: $('dropzone'), fileInput: $('fileInput'), fileinfo: $('fileinfo'),
    luma: $('luma'), chroma: $('chroma'), detail: $('detail'), expo: $('expo'),
    lumaOut: $('lumaOut'), chromaOut: $('chromaOut'), detailOut: $('detailOut'), expoOut: $('expoOut'),
    rawOpts: $('rawOpts'), resetBtn: $('resetBtn'), quality: $('quality'), qualityOut: $('qualityOut'),
    exportBtn: $('exportBtn'), exportLabel: $('exportLabel'), exportFill: $('exportFill'),
    result: $('result'), shareBtn: $('shareBtn'), webpBtn: $('webpBtn'),
    viewer: $('viewer'), view: $('view'), split: $('split'), nav: $('nav'), empty: $('empty'),
    progress: $('progress'), progressFill: $('progressFill'), progressText: $('progressText'),
    viewbar: $('viewbar'), meta: $('meta'), errorBox: $('errorBox'), dngBtn: $('dngBtn'), dngHint: $('dngHint'),
  };

  const state = {
    img: null,          // { src, kind, name, size, W, H, noise, autoExpo, camera }
    s: { luma: 40, chroma: 35, detail: 35, ev: 0, format: 'image/jpeg', quality: 92 },
    view: { cx: 0, cy: 0, zoom: 1 },
    split: 0.5,
    region: null, before: null, after: null,
    busy: false, lastFile: null,
  };

  let engine = null;
  function getEngine() {
    if (!engine) engine = new Denoise.DenoiseEngine();
    return engine;
  }

  /* --------------------------------------------------------- utilitaires */

  function fmtBytes(b) {
    if (b < 1024 * 1024) return Math.max(1, Math.round(b / 1024)) + ' Ko';
    return (b / 1024 / 1024).toFixed(1).replace('.', ',') + ' Mo';
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  function setStatus(t) { els.status.textContent = t; }
  function progress(frac, text) {
    if (frac == null) { els.progress.hidden = true; return; }
    els.progress.hidden = false;
    els.progressFill.style.width = Math.round(frac * 100) + '%';
    els.progressText.textContent = text;
  }

  // Le GPU n'est utilisé que par une opération à la fois.
  let queue = Promise.resolve();
  function withEngine(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  }

  function params(bypass) {
    const s = state.s;
    return {
      luma: s.luma / 100, chroma: s.chroma / 100, detail: s.detail / 100,
      exposure: state.img && state.img.kind === 'raw' ? state.img.autoExpo * Math.pow(2, s.ev) : 1,
      bypass: !!bypass,
    };
  }

  /* ------------------------------------------------------------- import */

  async function openFile(file) {
    if (!file || state.busy) return;
    const eng = getEngine();
    if (!eng.supported) {
      showError(els.errorBox, new AppError('GPU-01'));
      return;
    }
    state.busy = true;
    updateButtons();
    els.result.hidden = true; els.shareBtn.hidden = true;
    clearError(els.errorBox);
    const isRaw = RAW_EXT.test(file.name) || (!file.type.startsWith('image/') && file.type !== '');
    try {
      let img;
      if (isRaw) {
        progress(0.1, 'Décodage du RAW…');
        img = await decodeRaw(file);
      } else {
        progress(0.1, 'Lecture de la photo…');
        try {
          img = await decodeImage(file);
        } catch (e) {
          // Extension inconnue ou type mal annoncé : on tente quand même le décodeur RAW.
          if (e.code === 'IMG-02' || /^image\/(jpeg|png|webp|gif|bmp|avif)$/.test(file.type)) throw e;
          progress(0.2, 'Essai en tant que RAW…');
          try { img = await decodeRaw(file); } catch (e2) { throw e; }
        }
      }
      progress(0.7, 'Mesure du bruit…');
      await tick();
      img.noise = Denoise.estimateNoise(img.src);
      img.autoExpo = img.kind === 'raw' ? Denoise.autoExposure(img.src) : 1;
      img.name = file.name; img.size = file.size;
      state.img = img;
      state.before = state.after = null;
      applyDefaults();
      state.view = { cx: img.W / 2, cy: img.H / 2, zoom: state.view.zoom };
      progress(0.9, 'Aperçu…');
      await buildNav();
      showFileInfo();
      els.empty.hidden = true;
      els.split.hidden = false;
      els.viewbar.hidden = false;
      setStatus(`${file.name} · tout est traité sur cet appareil`);
      progress(null);
      render(true);
    } catch (e) {
      console.error(e);
      progress(null);
      const err = e instanceof AppError ? e : isRaw ? rawError(e) : new AppError(isMemoryError(e) ? 'IMG-02' : 'IMG-01', String(e.message || e));
      showError(els.errorBox, err);
      setStatus(`${file.name} : erreur ${err.code}`);
    } finally {
      state.busy = false;
      updateButtons();
    }
  }

  async function decodeImage(file) {
    const url = URL.createObjectURL(file);
    try {
      const im = new Image();
      im.src = url;
      try { await im.decode(); } catch (e) { throw new AppError('IMG-01', file.type || 'type inconnu'); }
      const W = im.naturalWidth, H = im.naturalHeight;
      if (!W || !H) throw new AppError('IMG-01', 'dimensions nulles');
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const g = c.getContext('2d', { willReadFrequently: true });
      if (!g) throw new AppError('IMG-02', `${W} × ${H}`);
      g.drawImage(im, 0, 0);
      let data;
      try { data = g.getImageData(0, 0, W, H).data; } catch (e) { throw new AppError('IMG-02', `${W} × ${H}`); }
      c.width = c.height = 0;
      return { kind: 'jpeg', W, H, src: { kind: 'rgba8', data, width: W, height: H } };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  let LibRaw = null;
  const XYZ_TO_SRGB = [3.2404542, -1.5371385, -0.4985314, -0.9692660, 1.8760108, 0.0415560, 0.0556434, -0.2040259, 1.0572252];

  function inv3(m) {
    const [a, b, c, d, e, f, g, h, i] = m;
    const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
    const det = a * A + b * B + c * C;
    if (!det) return null;
    return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
      B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
      C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
  }
  const mul3 = (x, y) => [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => x[r * 3] * y[c] + x[r * 3 + 1] * y[3 + c] + x[r * 3 + 2] * y[6 + c]));
  const flat3 = (rows) => (rows || []).slice(0, 3).flatMap((r) => Array.from(r || []).slice(0, 3));
  const useful = (m) => m.length === 9 && m.every(Number.isFinite) && m.some((v) => Math.abs(v) > 1e-6);

  // Bordures à retirer (zone utile du capteur), dans l'orientation de l'image sortie.
  function insetCrop(meta, W, H) {
    const cr = (meta.raw_inset_crops || [])[0];
    if (!cr || !cr.cwidth || !cr.cheight || cr.cleft === 65535) return null;
    const flip = meta.flip || 0;
    const rot = flip === 5 || flip === 6;
    const SW = rot ? H : W, SH = rot ? W : H;
    const sx = cr.cleft - (meta.left_margin || 0), sy = cr.ctop - (meta.top_margin || 0);
    const L = sx, T = sy, R = SW - sx - cr.cwidth, B = SH - sy - cr.cheight;
    if ([L, T, R, B].some((v) => v < 0 || v > 64)) return null;
    const m = { 0: [L, T, R, B], 3: [R, B, L, T], 5: [T, R, B, L], 6: [B, L, T, R] }[flip];
    if (!m) return null;
    return { x: m[0], y: m[1], w: W - m[0] - m[2], h: H - m[1] - m[3] };
  }

  async function decodeRaw(file) {
    if (location.protocol === 'file:') throw new AppError('RAW-04');
    if (!LibRaw) {
      try { LibRaw = (await import(new URL('vendor/libraw-wasm/index.js', location.href).href)).default; }
      catch (e) { throw new AppError('RAW-05', String(e.message || e)); }
    }
    let buf;
    try { buf = new Uint8Array(await file.arrayBuffer()); } catch (e) { throw new AppError(isMemoryError(e) ? 'RAW-03' : 'RAW-02', String(e.message || e)); }
    if (buf.length < 4096) throw new AppError('RAW-02', `fichier de ${buf.length} octets`);
    let raw;
    try { raw = new LibRaw(); } catch (e) { throw new AppError('RAW-05', String(e.message || e)); }
    try {
      // Sortie linéaire 16 bits, couleurs natives du capteur, SANS balance des blancs :
      // le débruitage se fait avant tout développement, et le DNG garde toute la latitude.
      await raw.open(buf, {
        outputBps: 16, gamm: [1, 1, 0, 0, 0, 0], noAutoBright: true, useCameraWb: false, useAutoWb: false,
        userMul: [1, 1, 1, 1], outputColor: 0, userQual: 3, highlight: 0,
      });
      progress(0.4, 'Décodage du RAW…');
      const meta = (await raw.metadata(true).catch(() => null)) || {};
      if (meta.is_foveon) throw new AppError('RAW-06', 'capteur Foveon');
      if (meta.colors && meta.colors !== 3) throw new AppError('RAW-06', `${meta.colors} couleurs`);
      const im = await raw.imageData();
      if (!im || !im.data || !im.width) {
        // Appareil identifié mais pas d'image : fichier tronqué ou abîmé.
        if (meta.camera_make) throw new AppError('RAW-02', `${meta.camera_make} ${meta.camera_model || ''} reconnu, mais les données image sont illisibles`);
        throw new AppError('RAW-01', 'aucune image décodée');
      }
      if (im.colors !== 3 || im.bits !== 16) throw new AppError('RAW-06', `${im.colors} canaux, ${im.bits} bits`);

      const cd = meta.color_data || {};
      // Balance des blancs de prise de vue (sinon lumière du jour).
      let wb = Array.from(cd.cam_mul || []).slice(0, 3);
      if (!(wb.length === 3 && wb.every((v) => v > 0))) wb = Array.from(cd.pre_mul || []).slice(0, 3);
      if (!(wb.length === 3 && wb.every((v) => v > 0))) wb = [1, 1, 1];
      const mn = Math.min(...wb);
      const mul = wb.map((v) => v / mn);
      // Couleurs appareil (équilibrées) → sRGB linéaire.
      let cam = flat3(cd.rgb_cam);
      if (!useful(cam)) cam = [1, 0, 0, 0, 1, 0, 0, 0, 1];
      // Matrice DNG XYZ (D65) → appareil : celle d'Adobe si connue, sinon déduite.
      let cm = flat3(cd.cam_xyz);
      if (!useful(cm)) {
        const dc = (cd.dng_color || []).find((d) => d.illuminant === 21) || (cd.dng_color || [])[1];
        cm = dc ? flat3(dc.colormatrix) : [];
      }
      if (!useful(cm)) {
        const ic = inv3(cam);
        const pm = Array.from(cd.pre_mul || []).slice(0, 3);
        if (ic && pm.every((v) => v > 0)) cm = mul3(ic, XYZ_TO_SRGB).map((v, k) => v / pm[Math.floor(k / 3)]);
        else cm = XYZ_TO_SRGB.slice();
      }
      const inv = wb.map((v) => 1 / v);
      const mx = Math.max(...inv);

      let W = im.width, H = im.height, data = im.data;
      const crop = insetCrop(meta, W, H);
      if (crop && (crop.x || crop.y || crop.w !== W || crop.h !== H)) {
        for (let y = 0; y < crop.h; y++) {
          const from = ((y + crop.y) * W + crop.x) * 3;
          data.copyWithin(y * crop.w * 3, from, from + crop.w * 3);
        }
        W = crop.w; H = crop.h;
        data = data.subarray(0, W * H * 3);
      }
      const make = meta.camera_make || '', model = meta.camera_model || '';
      const lens = meta.lens ? (meta.lens.Lens || (meta.lens.makernotes && meta.lens.makernotes.Lens) || '') : '';
      return {
        kind: 'raw', W, H, camera: [make, model].filter(Boolean).join(' ').trim(),
        src: { kind: 'rgb16', data, width: W, height: H, mul, cam },
        dng: {
          make, model,
          uniqueModel: [meta.normalized_make || make, meta.normalized_model || model].filter(Boolean).join(' '),
          colorMatrix: cm, asShotNeutral: inv.map((v) => v / mx),
          exif: { exposureTime: meta.shutter, fNumber: meta.aperture, iso: meta.iso_speed, focalLength: meta.focal_len, date: meta.timestamp, lens: String(lens).trim() },
        },
      };
    } catch (e) {
      throw rawError(e);
    } finally {
      try { raw.dispose(); } catch (e) { /* déjà libéré */ }
    }
  }

  function noiseLevel(img) {
    const ys = img.noise.y.slice(2, 13).sort((a, b) => a - b);
    const m = ys[Math.floor(ys.length / 2)];
    // seuils différents : 8 bits gamma (JPEG) ou racine du linéaire (RAW)
    const [lo, hi] = img.kind === 'raw' ? [0.006, 0.014] : [2 / 255, 5 / 255];
    return m < lo ? ['low', 'faible'] : m < hi ? ['mid', 'moyen'] : ['high', 'fort'];
  }

  function showFileInfo() {
    const img = state.img;
    const [cls, label] = noiseLevel(img);
    els.fileinfo.innerHTML = '';
    const line = (html) => { const d = document.createElement('div'); d.innerHTML = html; els.fileinfo.appendChild(d); };
    const name = document.createElement('b');
    name.textContent = img.name;
    els.fileinfo.appendChild(name);
    line(`${img.W} × ${img.H} · ${(img.W * img.H / 1e6).toFixed(1).replace('.', ',')} Mpx · ${fmtBytes(img.size)}`);
    const d = document.createElement('div');
    d.textContent = img.kind === 'raw' ? `RAW${img.camera ? ' · ' + img.camera : ''}` : 'JPEG / image 8 bits';
    els.fileinfo.appendChild(d);
    line(`Bruit mesuré <span class="badge ${cls}">${label}</span>`);
    els.fileinfo.hidden = false;
    els.rawOpts.hidden = img.kind !== 'raw';
    els.dngBtn.hidden = img.kind !== 'raw';
    if (img.kind !== 'raw' && state.s.format === 'dng') setFormat('image/jpeg');
  }

  function setFormat(f) {
    state.s.format = f;
    document.querySelectorAll('[data-name="format"] button').forEach((x) => x.classList.toggle('on', x.dataset.value === f));
    els.quality.disabled = f === 'image/png' || f === 'dng';
    els.dngHint.hidden = f !== 'dng';
    els.exportLabel.textContent = exportText();
  }
  const exportText = () => (state.s.format === 'dng' ? 'Télécharger le DNG débruité' : 'Télécharger la photo débruitée');

  function applyDefaults() {
    const d = DEFAULTS[state.img ? state.img.kind : 'jpeg'];
    Object.assign(state.s, d, { ev: 0 });
    syncControls();
  }

  function syncControls() {
    const s = state.s;
    els.luma.value = s.luma; els.lumaOut.textContent = s.luma;
    els.chroma.value = s.chroma; els.chromaOut.textContent = s.chroma;
    els.detail.value = s.detail; els.detailOut.textContent = s.detail;
    els.expo.value = Math.round(s.ev * 100);
    els.expoOut.textContent = s.ev === 0 ? 'auto' : `${s.ev > 0 ? '+' : ''}${s.ev.toFixed(1).replace('.', ',')} IL`;
  }

  /* --------------------------------------------------------- navigateur */

  // Petite vue d'ensemble (développée mais non débruitée) pour se repérer.
  async function buildNav() {
    const img = state.img;
    const max = 220;
    const k = Math.max(1, Math.ceil(Math.max(img.W, img.H) / max));
    const w = Math.max(1, Math.floor(img.W / k)), h = Math.max(1, Math.floor(img.H / k));
    const s = img.src;
    let small;
    if (s.kind === 'rgb16') {
      const d = new Uint16Array(w * h * 3);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = ((y * k) * s.width + x * k) * 3, o = (y * w + x) * 3;
        d[o] = s.data[i]; d[o + 1] = s.data[i + 1]; d[o + 2] = s.data[i + 2];
      }
      small = { kind: 'rgb16', data: d, width: w, height: h, mul: s.mul, cam: s.cam };
    } else {
      const d = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = ((y * k) * s.width + x * k) * 4, o = (y * w + x) * 4;
        d[o] = s.data[i]; d[o + 1] = s.data[i + 1]; d[o + 2] = s.data[i + 2]; d[o + 3] = 255;
      }
      small = { kind: 'rgba8', data: d, width: w, height: h };
    }
    const out = await withEngine(() => getEngine().process(small, { x: 0, y: 0, w, h }, params(true), img.noise));
    state.navImg = new ImageData(out, w, h);
    state.navK = k;
    els.nav.width = w; els.nav.height = h;
    els.nav.hidden = false;
    drawNav();
  }

  function drawNav() {
    if (!state.navImg || !state.region) return;
    const g = els.nav.getContext('2d');
    g.putImageData(state.navImg, 0, 0);
    const r = state.region, k = state.navK;
    g.strokeStyle = '#fff'; g.lineWidth = 1.5;
    g.strokeRect(r.x / k + 0.5, r.y / k + 0.5, Math.max(3, r.w / k - 1), Math.max(3, r.h / k - 1));
    g.strokeStyle = 'rgba(0,0,0,.6)'; g.lineWidth = 1;
    g.strokeRect(r.x / k - 0.5, r.y / k - 0.5, r.w / k + 1, r.h / k + 1);
  }

  /* -------------------------------------------------------------- aperçu */

  function computeRegion() {
    const img = state.img;
    const dpr = window.devicePixelRatio || 1;
    const vr = els.viewer.getBoundingClientRect();
    const z = state.view.zoom;
    // 100 % = 1 pixel de la photo par pixel physique de l'écran.
    const w = Math.min(img.W, Math.ceil(vr.width * dpr / z));
    const h = Math.min(img.H, Math.ceil(vr.height * dpr / z));
    const cx = Math.min(img.W - w / 2, Math.max(w / 2, state.view.cx));
    const cy = Math.min(img.H - h / 2, Math.max(h / 2, state.view.cy));
    state.view.cx = cx; state.view.cy = cy;
    return { x: Math.round(cx - w / 2), y: Math.round(cy - h / 2), w, h };
  }

  let renderToken = 0;
  let afterTimer = 0;
  function render(full) {
    if (!state.img) return;
    const vr = els.viewer.getBoundingClientRect();
    if (vr.width < 2 || vr.height < 2) return;
    const token = ++renderToken;
    const R = computeRegion();
    const sameRegion = state.region && R.x === state.region.x && R.y === state.region.y && R.w === state.region.w && R.h === state.region.h;
    state.region = R;
    const dpr = window.devicePixelRatio || 1;
    const z = state.view.zoom;
    els.view.width = R.w; els.view.height = R.h;
    els.view.style.width = (R.w * z / dpr) + 'px';
    els.view.style.height = (R.h * z / dpr) + 'px';
    els.view.style.transform = 'translate(-50%, -50%)';
    els.viewer.classList.toggle('pixelated', z > 1);
    drawNav();
    updateMeta();
    const needBefore = full || !sameRegion || !state.before;
    clearTimeout(afterTimer);
    withEngine(async () => {
      if (token !== renderToken) return;
      if (needBefore) {
        state.before = await getEngine().process(state.img.src, R, params(true), state.img.noise);
        state.after = null;
        if (token === renderToken) compose();
      }
    }).then(() => {
      // le "après" est un peu plus long : on attend que l'utilisateur ait fini de bouger
      afterTimer = setTimeout(() => {
        if (token !== renderToken) return;
        progress(0.5, 'Débruitage de la zone…');
        withEngine(async () => {
          if (token !== renderToken) return;
          const out = await getEngine().process(state.img.src, R, params(false), state.img.noise);
          if (token !== renderToken) return;
          state.after = out;
          compose();
        }).finally(() => { if (token === renderToken) progress(null); });
      }, needBefore ? 0 : 120);
    }).catch((e) => {
      console.error(e); progress(null);
      if (/annulé/.test(e && e.message)) return;
      const err = new AppError('GPU-02', String((e && e.message) || e));
      showError(els.errorBox, err); setStatus('Erreur ' + err.code);
    });
  }

  function compose() {
    const R = state.region;
    if (!R || !state.before) return;
    const g = els.view.getContext('2d');
    g.putImageData(new ImageData(state.before, R.w, R.h), 0, 0);
    if (state.after) {
      const sx = Math.round(state.split * R.w);
      if (sx < R.w) g.putImageData(new ImageData(state.after, R.w, R.h), 0, 0, sx, 0, R.w - sx, R.h);
    }
    placeSplit();
  }

  function placeSplit() {
    const vr = els.viewer.getBoundingClientRect();
    const cr = els.view.getBoundingClientRect();
    els.split.style.left = (cr.left - vr.left + state.split * cr.width) + 'px';
    els.split.style.top = (cr.top - vr.top) + 'px';
    els.split.style.bottom = 'auto';
    els.split.style.height = cr.height + 'px';
  }

  function updateMeta() {
    const R = state.region;
    els.meta.textContent = `Zone ${R.w} × ${R.h} px · déplacez l'image, glissez le trait pour comparer`;
  }

  /* ------------------------------------------------------- interactions */

  let drag = null;
  els.viewer.addEventListener('pointerdown', (e) => {
    if (!state.img || e.target === els.nav) return;
    const cr = els.view.getBoundingClientRect();
    const lineX = cr.left + state.split * cr.width;
    drag = {
      mode: Math.abs(e.clientX - lineX) < 26 ? 'split' : 'pan',
      x: e.clientX, y: e.clientY, cx: state.view.cx, cy: state.view.cy, moved: false,
    };
    els.viewer.setPointerCapture(e.pointerId);
    els.viewer.classList.add('dragging');
  });
  els.viewer.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    if (drag.mode === 'split') {
      const cr = els.view.getBoundingClientRect();
      state.split = Math.min(1, Math.max(0, (e.clientX - cr.left) / cr.width));
      compose();
    } else {
      // déplacement fluide en CSS pendant le geste, calcul à la fin
      els.view.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
      els.split.style.transform = `translate(${dx}px, ${dy}px)`;
    }
  });
  const endDrag = (e) => {
    if (!drag) return;
    els.viewer.classList.remove('dragging');
    if (drag.mode === 'pan' && drag.moved) {
      const dpr = window.devicePixelRatio || 1;
      const k = dpr / state.view.zoom; // pixels photo par pixel CSS
      state.view.cx = drag.cx - (e.clientX - drag.x) * k;
      state.view.cy = drag.cy - (e.clientY - drag.y) * k;
      els.split.style.transform = '';
      render();
    } else if (drag.mode === 'pan') {
      els.view.style.transform = 'translate(-50%, -50%)';
      els.split.style.transform = '';
    }
    drag = null;
  };
  els.viewer.addEventListener('pointerup', endDrag);
  els.viewer.addEventListener('pointercancel', endDrag);

  els.nav.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    const r = els.nav.getBoundingClientRect();
    state.view.cx = (e.clientX - r.left) / r.width * state.img.W;
    state.view.cy = (e.clientY - r.top) / r.height * state.img.H;
    render();
  });

  document.querySelectorAll('.seg').forEach((seg) => {
    const name = seg.dataset.name;
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || b.disabled) return;
      seg.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      if (name === 'zoom') { state.view.zoom = +b.dataset.value; render(); }
      else if (name === 'format') setFormat(b.dataset.value);
    });
  });

  let sliderTimer = 0;
  function onSlider(key, el, out, map) {
    el.addEventListener('input', () => {
      state.s[key] = map ? map(+el.value) : +el.value;
      syncControls();
      clearTimeout(sliderTimer);
      // L'exposition change aussi le "avant" (développement du RAW).
      sliderTimer = setTimeout(() => render(key === 'ev'), 150);
    });
  }
  onSlider('luma', els.luma, els.lumaOut);
  onSlider('chroma', els.chroma, els.chromaOut);
  onSlider('detail', els.detail, els.detailOut);
  onSlider('ev', els.expo, els.expoOut, (v) => v / 100);
  els.quality.addEventListener('input', () => { state.s.quality = +els.quality.value; els.qualityOut.textContent = els.quality.value; });
  els.resetBtn.addEventListener('click', () => { applyDefaults(); render(true); });

  els.fileInput.addEventListener('change', () => { openFile(els.fileInput.files[0]); els.fileInput.value = ''; });
  ['dragenter', 'dragover'].forEach((t) => document.addEventListener(t, (e) => { e.preventDefault(); els.dropzone.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => document.addEventListener(t, (e) => {
    e.preventDefault();
    if (t === 'drop' || !e.relatedTarget) els.dropzone.classList.remove('over');
  }));
  document.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files.length) openFile(e.dataTransfer.files[0]); });

  let resizeTimer = 0;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => render(), 150); });

  /* -------------------------------------------------------------- export */

  function updateButtons() {
    els.exportBtn.disabled = !state.img || state.busy;
    els.exportBtn.classList.toggle('working', state.busy && !!state.exporting);
  }

  function exportProgress(f, text) {
    progress(f, `${text} ${Math.round(f * 100)} %`);
    els.exportFill.style.width = Math.round(f * 100) + '%';
    els.exportLabel.textContent = `${text} ${Math.round(f * 100)} %`;
  }

  // Image 8 bits (JPEG / WebP / PNG), calculée par bandes.
  async function exportImage(img) {
    const c = document.createElement('canvas');
    c.width = img.W; c.height = img.H;
    const g = c.getContext('2d');
    if (!g) throw new AppError('EXP-01', `toile de ${img.W} × ${img.H} refusée`);
    const p = params(false);
    for (let y = 0; y < img.H; y += STRIP) {
      const h = Math.min(STRIP, img.H - y);
      const base = y / img.H, span = h / img.H;
      const out = await withEngine(() => getEngine().process(img.src, { x: 0, y, w: img.W, h }, p, img.noise,
        (f) => exportProgress(0.92 * (base + span * f), 'Débruitage')));
      g.putImageData(new ImageData(out, img.W, h), 0, y);
      await tick();
    }
    exportProgress(0.95, 'Compression');
    await tick();
    const type = state.s.format;
    const blob = await new Promise((r) => c.toBlob(r, type, state.s.quality / 100));
    c.width = c.height = 0;
    if (!blob) throw new AppError('EXP-01', 'compression refusée par le navigateur');
    const ext = { 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/png': 'png' }[type];
    return { blob, ext, type };
  }

  // DNG linéaire pour Lightroom : débruité, couleurs natives, balance des blancs d'origine.
  async function exportDNG(img) {
    if (typeof CompressionStream === 'undefined') throw new AppError('EXP-02', 'CompressionStream absent');
    const p = Object.assign(params(false), { linear: true });
    const blob = await DNGWriter.writeLinearDNG({
      width: img.W, height: img.H, band: 2 * DNGWriter.TILE,
      getRows: (y, h, onP) => withEngine(() => getEngine().process(img.src, { x: 0, y, w: img.W, h }, p, img.noise, onP)),
      onProgress: (f) => exportProgress(0.99 * f, 'Débruitage'),
    }, Object.assign({}, img.dng, { noiseReduction: state.s.luma / 100 }));
    return { blob, ext: 'dng', type: 'image/x-adobe-dng' };
  }

  async function exportPhoto() {
    const img = state.img;
    if (!img || state.busy) return;
    state.busy = true; state.exporting = true;
    updateButtons();
    els.result.hidden = true; els.shareBtn.hidden = true;
    clearError(els.result);
    const t0 = performance.now();
    try {
      const { blob, ext, type } = state.s.format === 'dng' && img.kind === 'raw' ? await exportDNG(img) : await exportImage(img);
      const name = img.name.replace(/\.[^.]+$/, '') + '-debruite.' + ext;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      state.lastFile = new File([blob], name, { type });
      const secs = ((performance.now() - t0) / 1000).toFixed(1).replace('.', ',');
      els.result.innerHTML = '';
      const b = document.createElement('b'); b.textContent = name;
      els.result.append(b, document.createElement('br'), `${img.W} × ${img.H} · ${fmtBytes(blob.size)} · traité en ${secs} s`);
      els.result.hidden = false;
      const files = [state.lastFile];
      els.shareBtn.hidden = !(navigator.canShare && navigator.share && navigator.canShare({ files }));
    } catch (e) {
      console.error(e);
      const err = e instanceof AppError ? e : new AppError(isMemoryError(e) ? 'EXP-01' : 'GPU-02', String((e && e.message) || e));
      showError(els.result, err);
    } finally {
      state.busy = false; state.exporting = false;
      progress(null);
      els.exportFill.style.width = '0';
      els.exportLabel.textContent = exportText();
      updateButtons();
    }
  }
  els.exportBtn.addEventListener('click', exportPhoto);
  els.shareBtn.addEventListener('click', async () => {
    if (!state.lastFile) return;
    try { await navigator.share({ files: [state.lastFile] }); } catch (e) { /* annulé */ }
  });

  // WebP : désactivé si le navigateur ne sait pas l'encoder.
  const t = document.createElement('canvas'); t.width = t.height = 1;
  if (!t.toDataURL('image/webp').startsWith('data:image/webp')) { els.webpBtn.disabled = true; els.webpBtn.title = 'Non pris en charge par ce navigateur'; }

  if (!getEngine().supported) {
    els.empty.querySelector('p').textContent = 'Ce navigateur ne permet pas le calcul sur la carte graphique (WebGL2) : le débruitage n’est pas disponible.';
    showError(els.errorBox, new AppError('GPU-01'));
  }
})();

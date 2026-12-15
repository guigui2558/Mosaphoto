/* Mosaphoto — interface. Tout se passe dans le navigateur : aucune photo n'est envoyée. */
(function () {
  'use strict';

  // Version des fichiers (?v=… dans la page) : le worker est chargé avec la même.
  const ASSET_V = (() => {
    const src = document.currentScript && document.currentScript.getAttribute('src') || '';
    return src.includes('?') ? src.slice(src.indexOf('?')) : '';
  })();
  const MAX_PHOTOS = 100;
  const THUMB_MAX = 640;      // taille des vignettes en mémoire (aperçu)
  const SIDEBAR_THUMB = 120;  // vignettes de la liste
  const MASTER_MAX = 2560;    // copie de travail compressée, gardée dès l'import
  const BASE = { landscape: [3840, 2160], portrait: [2160, 3840], square: [2160, 2160], insta: [2160, 2700] };
  const RES_SCALE = { '4k': 1, '1080': 0.5 };

  /* Fond d'écran : taille réelle de l'écran en pixels physiques. Sur téléphone
     ou tablette on la met toujours en portrait (le fond d'écran est vertical). */
  function screenSize() {
    const dpr = window.devicePixelRatio || 1;
    // Avec un ratio de pixels fractionnaire (ex. 2,625), screen.width est arrondi
    // en px CSS : 412 × 2,625 = 1081,5 pour un vrai 1080. On recale sur la dizaine.
    const snap = (v) => {
      const x = v * dpr;
      if (Number.isInteger(dpr)) return Math.round(x);
      const t = Math.round(x / 10) * 10;
      return Math.abs(t - x) <= 3 ? t : Math.round(x);
    };
    let w = snap(screen.width), h = snap(screen.height);
    const touch = matchMedia('(pointer: coarse)').matches;
    if (touch && w > h) [w, h] = [h, w];
    // pas d'écran plus grand que 4K de large, côtés pairs
    const k = Math.min(1, 3840 / Math.max(w, h));
    return k < 1 ? [Math.round(w * k / 2) * 2, Math.round(h * k / 2) * 2] : [w, h];
  }
  BASE.screen = screenSize();

  const $ = (id) => document.getElementById(id);
  const els = {
    status: $('status'), count: $('count'), dropzone: $('dropzone'), fileInput: $('fileInput'),
    thumbs: $('thumbs'), clearBtn: $('clearBtn'), clearLabel: $('clearLabel'), gap: $('gap'), gapOut: $('gapOut'),
    radius: $('radius'), radiusOut: $('radiusOut'), bg: $('bg'), border: $('border'),
    keepOrder: $('keepOrder'), shuffleBtn: $('shuffleBtn'), quality: $('quality'),
    qualityOut: $('qualityOut'), maxSize: $('maxSize'), slides: $('slides'), slidesOpts: $('slidesOpts'), pano: $('pano'), slidesHint: $('slidesHint'),
    shareBtn: $('shareBtn'), shareLabel: $('shareLabel'), exportBtn: $('exportBtn'),
    result: $('result'), frame: $('frame'), preview: $('preview'), empty: $('empty'),
    progress: $('progress'), progressFill: $('progressFill'), progressText: $('progressText'),
    exportLabel: $('exportLabel'), exportFill: $('exportFill'), meta: $('meta'), webpBtn: $('webpBtn'),
    frameOpts: $('frameOpts'), ratio: $('ratio'), heroName: $('heroName'), heroClear: $('heroClear'),
    editBtn: $('editBtn'), editLabel: $('editLabel'), editBar: $('editBar'), editHint: $('editHint'),
    editHero: $('editHero'), editRecenter: $('editRecenter'), editRemove: $('editRemove'), editDone: $('editDone'),
  };

  const state = {
    photos: [],
    seed: 1,
    layout: null,
    exporting: false,
    s: {
      orientation: 'landscape', resolution: '4k', format: 'image/jpeg',
      gap: 8, radius: 0, bg: '#ffffff', border: true, keepOrder: false,
      quality: 85, maxSize: 5, slides: 1, pano: false,
      frame: 'free', ratio: '0', heroKey: '',
      topFree: false, topPct: 28, topFill: 'blur',
    },
    edit: { on: false, sel: -1, drag: null, edited: false, interrupted: false },
  };
  let nextId = 1;

  /* ------------------------------------------------------------------ utils */

  function fmtBytes(b) {
    if (b < 1024) return b + ' o';
    if (b < 1024 * 1024) return (b / 1024).toFixed(0) + ' Ko';
    return (b / 1024 / 1024).toFixed(b < 10 * 1024 * 1024 ? 2 : 1).replace('.', ',') + ' Mo';
  }

  function canvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }

  /* Décode un fichier image. L'élément <img> applique l'orientation EXIF. */
  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => resolve({ img, release: () => { URL.revokeObjectURL(url); img.src = ''; } });
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('format non supporté')); };
      img.src = url;
    });
  }

  /* Réduction de qualité : divisions successives par 2 pour éviter le crénelage. */
  function drawScaled(ctx, src, sx, sy, sw, sh, dx, dy, dw, dh) {
    let cur = src, cx = sx, cy = sy, cw = sw, ch = sh;
    const tmp = [];
    while (cw / 2 >= dw && ch / 2 >= dh) {
      const c = canvas(cw / 2, ch / 2);
      const g = c.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(cur, cx, cy, cw, ch, 0, 0, c.width, c.height);
      tmp.push(c);
      cur = c; cx = 0; cy = 0; cw = c.width; ch = c.height;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(cur, cx, cy, cw, ch, dx, dy, dw, dh);
    tmp.forEach((c) => { c.width = c.height = 0; });
  }

  /* Point d'intérêt : centre de gravité des détails (contours), légèrement
     ramené vers le centre et vers le haut (visages, ciel/sujet). Sert à
     choisir où couper quand un léger recadrage est nécessaire. */
  function computeFocus(src) {
    const s = 48;
    const r = src.width / src.height;
    const w = r >= 1 ? s : Math.max(8, Math.round(s * r));
    const h = r >= 1 ? Math.max(8, Math.round(s / r)) : s;
    const c = canvas(w, h);
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(src, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    const lum = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) lum[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114;
    let sx = 0, sy = 0, sw = 0;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const gx = lum[i + 1] - lum[i - 1];
        const gy = lum[i + w] - lum[i - w];
        const e = gx * gx + gy * gy;
        sx += e * x; sy += e * y; sw += e;
      }
    }
    if (!sw) return { x: 0.5, y: 0.45 };
    const fx = sx / sw / (w - 1), fy = sy / sw / (h - 1);
    return {
      x: Math.min(1, Math.max(0, 0.5 + (fx - 0.5) * 0.8)),
      y: Math.min(1, Math.max(0, 0.45 + (fy - 0.5) * 0.8)),
    };
  }

  /* Dessine une photo dans une cellule en "cover", centrée sur son point d'intérêt. */
  function drawCell(ctx, src, srcW, srcH, focus, x, y, w, h, radius, fast) {
    const target = w / h;
    let sw = srcW, sh = srcH;
    if (srcW / srcH > target) sw = srcH * target; else sh = srcW / target;
    const sx = Math.min(srcW - sw, Math.max(0, focus.x * srcW - sw / 2));
    const sy = Math.min(srcH - sh, Math.max(0, focus.y * srcH - sh / 2));
    ctx.save();
    if (radius > 0) {
      const r = Math.min(radius, w / 2, h / 2);
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
      else {
        ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
      }
      ctx.clip();
    }
    if (fast) {
      // Aperçu : dessin direct, beaucoup plus rapide (la réduction soignée est réservée à l'export).
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'medium';
      ctx.drawImage(src, sx, sy, sw, sh, x, y, w, h);
    } else {
      drawScaled(ctx, src, sx, sy, sw, sh, x, y, w, h);
    }
    ctx.restore();
  }

  /* --------------------------------------------------------------- imports */

  async function addFiles(fileList) {
    const files = Array.from(fileList).filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|avif|heic|heif)$/i.test(f.name));
    const known = new Set(state.photos.map((p) => p.key));
    let skipped = 0;
    const fresh = [];
    for (const f of files) {
      const key = f.name + '|' + f.size + '|' + f.lastModified;
      if (known.has(key)) continue;
      if (state.photos.length + fresh.length >= MAX_PHOTOS) { skipped++; continue; }
      known.add(key);
      fresh.push({ id: nextId++, key, pos: Date.now() + fresh.length, file: f, name: f.name, size: f.size, ready: false });
    }
    if (!fresh.length) {
      if (skipped) setStatus(`Limite de ${MAX_PHOTOS} photos atteinte.`);
      return;
    }
    state.photos.push(...fresh);
    renderThumbs();
    setStatus(`Chargement de ${fresh.length} photo${fresh.length > 1 ? 's' : ''}…`);

    const failed = [];
    let i = 0, loaded = 0;
    const label = `Import ${fresh.length} photo${fresh.length > 1 ? 's' : ''}`;
    setProgress('import', 0, label);
    const worker = async () => {
      while (i < fresh.length) {
        const p = fresh[i++];
        try { await preparePhoto(p); } catch (e) { failed.push(p); }
        updateThumb(p);
        setProgress('import', ++loaded / fresh.length, label);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    endProgress('import');

    if (failed.length) {
      const ids = new Set(failed.map((p) => p.id));
      state.photos = state.photos.filter((p) => !ids.has(p.id));
      renderThumbs();
    }
    let msg = '';
    if (failed.length) msg += `${failed.length} fichier(s) illisible(s) ignoré(s) (ex. HEIC hors Safari). `;
    if (skipped) msg += `${skipped} photo(s) au-delà de ${MAX_PHOTOS} ignorée(s).`;
    setStatus(msg || null);
    scheduleLayout();
  }

  /* Vignettes en mémoire (aperçu + liste) : on ne garde jamais l'original décodé. */
  function makeThumbs(p, img, w, h) {
    const k = Math.min(1, THUMB_MAX / Math.max(w, h));
    const t = canvas(w * k, h * k);
    drawScaled(t.getContext('2d'), img, 0, 0, w, h, 0, 0, t.width, t.height);
    p.thumb = t;
    const k2 = SIDEBAR_THUMB / Math.min(t.width, t.height);
    const st = canvas(t.width * k2, t.height * k2);
    drawScaled(st.getContext('2d'), t, 0, 0, t.width, t.height, 0, 0, st.width, st.height);
    p.thumbUrl = st.toDataURL('image/jpeg', 0.7);
  }

  /* ----------------------------------------------------------------- cache
     Les copies de travail sont gardées dans le navigateur (IndexedDB) :
     après un rechargement, les photos sont toujours là, sans réimport.
     Rien ne quitte l'appareil. Tout échec (navigation privée…) est ignoré. */
  const cache = (() => {
    let dbp = null;
    function db() {
      if (!dbp) {
        dbp = new Promise((res, rej) => {
          if (!window.indexedDB) return rej(new Error('IndexedDB indisponible'));
          const r = indexedDB.open('mosaphoto', 1);
          r.onupgradeneeded = () => r.result.createObjectStore('photos', { keyPath: 'key' });
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
      }
      return dbp;
    }
    async function run(mode, fn) {
      try {
        const d = await db();
        return await new Promise((res, rej) => {
          const tx = d.transaction('photos', mode);
          const out = fn(tx.objectStore('photos'));
          tx.oncomplete = () => res(out && out.result);
          tx.onerror = () => rej(tx.error);
          tx.onabort = () => rej(tx.error);
        });
      } catch (e) {
        console.warn('Cache photos :', e);
        return null;
      }
    }
    let persistAsked = false;
    return {
      put(p) {
        if (!persistAsked && navigator.storage && navigator.storage.persist) { persistAsked = true; navigator.storage.persist().catch(() => {}); }
        return run('readwrite', (st) => st.put({
          key: p.key, pos: p.pos, name: p.name, size: p.size, w: p.w, h: p.h, focus: p.focus,
          master: p.master, masterW: p.masterW, masterH: p.masterH,
        }));
      },
      remove(key) { return run('readwrite', (st) => st.delete(key)); },
      clear() { return run('readwrite', (st) => st.clear()); },
      async all() { return (await run('readonly', (st) => st.getAll())) || []; },
    };
  })();

  async function restoreFromCache() {
    const recs = (await cache.all()).sort((a, b) => a.pos - b.pos).slice(0, MAX_PHOTOS);
    if (!recs.length) return;
    setStatus(`Restauration de ${recs.length} photo${recs.length > 1 ? 's' : ''}…`);
    const photos = recs.map((r) => ({
      id: nextId++, key: r.key, pos: r.pos, file: null, name: r.name, size: r.size,
      w: r.w, h: r.h, ar: r.w / r.h, focus: r.focus,
      master: r.master, masterW: r.masterW, masterH: r.masterH, ready: false,
    }));
    state.photos.push(...photos);
    renderThumbs();
    let i = 0, loaded = 0;
    const bad = [];
    setProgress('import', 0, 'Restauration');
    const worker = async () => {
      while (i < photos.length) {
        const p = photos[i++];
        setProgress('import', loaded++ / photos.length, 'Restauration');
        try {
          const { img, release } = await loadImage(p.master);
          makeThumbs(p, img, img.naturalWidth, img.naturalHeight);
          release();
          p.ready = true;
        } catch (e) { bad.push(p); }
        updateThumb(p);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    endProgress('import');
    for (const p of bad) removePhoto(p.id);
    renderThumbs();
    updateHeroUI();
    setStatus(null);
    scheduleLayout();
  }

  async function preparePhoto(p) {
    const { img, release } = await loadImage(p.file);
    try {
      p.w = img.naturalWidth;
      p.h = img.naturalHeight;
      if (!p.w || !p.h) throw new Error('image vide');
      p.ar = p.w / p.h;
      makeThumbs(p, img, img.naturalWidth, img.naturalHeight);
      p.focus = computeFocus(p.thumb);
      // Copie de travail : sur mobile, le fichier d'origine peut devenir
      // illisible après l'import (accès temporaire du sélecteur de photos,
      // photos Google Photos dans le cloud…). On garde donc une version
      // réduite et compressée, suffisante pour l'export, sans dépendre du fichier.
      const km = Math.min(1, MASTER_MAX / Math.max(p.w, p.h));
      if (km < 1 || !/^image\/(jpeg|png|webp)$/.test(p.file.type)) {
        const m = canvas(p.w * km, p.h * km);
        drawScaled(m.getContext('2d'), img, 0, 0, p.w, p.h, 0, 0, m.width, m.height);
        p.master = await new Promise((r) => m.toBlob(r, 'image/jpeg', 0.92));
        p.masterW = m.width; p.masterH = m.height;
        m.width = m.height = 0;
      } else {
        p.master = new Blob([await p.file.arrayBuffer()], { type: p.file.type }); // déjà petit : vraie copie en mémoire
        p.masterW = p.w; p.masterH = p.h;
      }
      p.ready = true;
    } finally {
      release();
    }
    cache.put(p);
  }

  function renderThumbs() {
    els.thumbs.innerHTML = '';
    for (const p of state.photos) {
      const d = document.createElement('div');
      d.className = 'thumb';
      d.dataset.id = p.id;
      els.thumbs.appendChild(d);
      updateThumb(p);
    }
    const n = state.photos.length;
    els.count.textContent = `${n} / ${MAX_PHOTOS}`;
    els.clearBtn.hidden = n === 0;
    updateStorageLabel();
  }

  /* Affiche la place occupée par les photos mémorisées sur l'appareil. */
  let storageTimer = 0;
  function updateStorageLabel() {
    clearTimeout(storageTimer);
    storageTimer = setTimeout(() => {
      const bytes = state.photos.reduce((s, p) => s + (p.master ? p.master.size : 0), 0);
      els.clearLabel.textContent = 'Effacer les photos' + (bytes ? ` (${fmtBytes(bytes)})` : '');
    }, 300);
  }

  function updateThumb(p) {
    const d = els.thumbs.querySelector(`[data-id="${p.id}"]`);
    if (!d) return;
    d.classList.toggle('loading', !p.ready);
    updateStorageLabel();
    d.innerHTML = '';
    if (p.ready) {
      const img = document.createElement('img');
      img.src = p.thumbUrl;
      img.alt = p.name;
      img.title = `${p.name} — ${p.w}×${p.h} — ${fmtBytes(p.size)}`;
      d.appendChild(img);
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = p.ar < 0.95 ? 'P' : p.ar > 1.05 ? 'L' : '□';
      tag.title = p.ar < 0.95 ? 'Portrait' : p.ar > 1.05 ? 'Paysage' : 'Carré';
      d.appendChild(tag);
    }
    d.classList.toggle('hero', !!p.key && p.key === state.s.heroKey);
    if (p.ready) {
      const st = document.createElement('button');
      st.type = 'button';
      st.className = 'star';
      st.textContent = '★';
      const isHero = p.key === state.s.heroKey;
      st.title = isHero ? 'Photo principale (toucher pour retirer)' : 'Mettre en photo principale';
      st.setAttribute('aria-label', st.title);
      st.setAttribute('aria-pressed', String(isHero));
      st.onclick = () => setHero(isHero ? '' : p.key);
      d.appendChild(st);
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = '×';
    b.title = 'Retirer';
    b.setAttribute('aria-label', `Retirer ${p.name}`);
    b.onclick = () => removePhoto(p.id);
    d.appendChild(b);
  }

  /* Photo principale : mise en grand dans la composition. */
  function setHero(key) {
    state.s.heroKey = key || '';
    state.photos.forEach(updateThumb);
    updateHeroUI();
    scheduleLayout();
  }
  function updateHeroUI() {
    const p = state.photos.find((x) => x.key === state.s.heroKey);
    if (!p && state.s.heroKey && state.photos.length && state.photos.every((x) => x.ready)) state.s.heroKey = '';
    els.heroName.textContent = p ? p.name : 'Aucune';
    els.heroName.title = p ? p.name : '';
    els.heroName.classList.toggle('set', !!p);
    els.heroClear.hidden = !p;
  }

  function removePhoto(id) {
    const p = state.photos.find((x) => x.id === id);
    if (!p) return;
    if (p.key === state.s.heroKey) state.s.heroKey = '';
    if (p.thumb) { p.thumb.width = p.thumb.height = 0; }
    cache.remove(p.key);
    state.photos = state.photos.filter((x) => x.id !== id);
    renderThumbs();
    updateHeroUI();
    scheduleLayout();
  }

  /* ---------------------------------------------------------------- layout */

  // 1080p en carré = 1080 × 1080, en 4:5 = 1080 × 1350 (publications Instagram).
  function updateResLabels() {
    BASE.screen = screenSize();
    const [w, h] = BASE[state.s.orientation];
    const scr = state.s.orientation === 'screen';
    document.getElementById('res4kName').textContent = scr ? 'Écran' : '4K';
    document.getElementById('resScreen').textContent = `${BASE.screen[0]} × ${BASE.screen[1]} px`;
    document.getElementById('screenHint').hidden = !scr;
    document.getElementById('topOpts').hidden = !scr;
    document.getElementById('topMore').hidden = !state.s.topFree;
    document.getElementById('res4k').textContent = `${w} × ${h}`;
    document.getElementById('res1080').textContent = `${w / 2} × ${h / 2}`;
  }

  function baseSize() { return BASE[state.s.orientation]; }
  function outSize() {
    const [w, h] = baseSize();
    const k = RES_SCALE[state.s.resolution];
    return [w * k, h * k];
  }
  function readyPhotos() { return state.photos.filter((p) => p.ready); }

  function saveSettings() {
    try { localStorage.setItem('mosaphoto.settings', JSON.stringify({ s: state.s, seed: state.seed })); } catch (e) { /* ignoré */ }
  }

  function loadSettings() {
    try {
      const d = JSON.parse(localStorage.getItem('mosaphoto.settings') || 'null');
      if (!d) return;
      for (const k of Object.keys(state.s)) if (k in d.s && typeof d.s[k] === typeof state.s[k]) state.s[k] = d.s[k];
      if (d.seed) state.seed = d.seed;
      if (!BASE[state.s.orientation]) state.s.orientation = 'landscape';
    } catch (e) { /* ignoré */ }
    document.querySelectorAll('.seg').forEach((seg) => {
      seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.value === state.s[seg.dataset.name]));
    });
    els.gap.value = state.s.gap; els.gapOut.textContent = state.s.gap + ' px';
    els.radius.value = state.s.radius; els.radiusOut.textContent = state.s.radius + ' px';
    els.bg.value = state.s.bg;
    els.border.checked = state.s.border;
    els.keepOrder.checked = state.s.keepOrder;
    els.quality.value = state.s.quality; els.qualityOut.textContent = state.s.quality;
    els.maxSize.value = String(state.s.maxSize);
    if (![...els.slides.options].some((o) => +o.value === state.s.slides)) state.s.slides = 1;
    els.slides.value = String(state.s.slides);
    els.pano.checked = state.s.pano;
    if (![...els.ratio.options].some((o) => o.value === state.s.ratio)) state.s.ratio = '0';
    els.ratio.value = state.s.ratio;
    els.frameOpts.hidden = state.s.frame !== 'same';
    $('topFree').checked = state.s.topFree;
    $('topPct').value = state.s.topPct; $('topPctOut').textContent = state.s.topPct + ' %';
  }

  let layoutTimer = 0;
  function scheduleLayout() {
    saveSettings();
    clearTimeout(layoutTimer);
    layoutTimer = setTimeout(runLayout, 120);
  }

  /* Le calcul tourne dans un Web Worker (hors du fil de l'interface).
     Si le navigateur le refuse (ex. page ouverte en file://), on calcule ici. */
  let worker = null;
  let workerBusy = false;
  let workerOk = typeof Worker !== 'undefined' && location.protocol !== 'file:';
  let jobId = 0;

  /* Progression du calcul : estimée à partir du temps prévu par le worker
     (le calcul a un budget de temps connu). */
  const layoutProg = { timer: 0, start: 0, expected: 0 };
  function startLayoutProgress(n) {
    clearInterval(layoutProg.timer);
    layoutProg.start = performance.now();
    layoutProg.expected = 0; // inconnu tant que la 1re composition n'est pas arrivée
    const label = state.layout ? 'Optimisation' : 'Composition';
    const tick = () => {
      const t = performance.now() - layoutProg.start;
      const f = layoutProg.expected ? 0.15 + 0.83 * Math.min(1, t / layoutProg.expected) : Math.min(0.15, t / 2000);
      setProgress('layout', f, state.layout ? 'Optimisation' : label);
    };
    tick();
    layoutProg.timer = setInterval(tick, 120);
  }
  function stopLayoutProgress() {
    clearInterval(layoutProg.timer);
    endProgress('layout');
  }

  function applyLayout(res, photos, W, H, final) {
    // W = largeur d'une slide ; L.W = largeur totale (toutes les slides côte à côte).
    if (state.edit.edited) setStatus('Nouvelle composition calculée : les retouches à la main ont été remplacées.');
    state.edit.edited = false;
    state.edit.sel = -1;
    state.layout = { ...res, photos, slideW: W, W: W * (res.slides || 1), H };
    updateEditBar();
    if (final) stopLayoutProgress();
    updateExportLabel();
    drawPreview();
  }

  /* Zone libre en haut du fond d'écran (null si désactivée). */
  function topZone(H) {
    if (state.s.orientation !== 'screen' || !state.s.topFree || state.s.slides > 1) return null;
    return { h: Math.round(H * state.s.topPct / 100), mode: state.s.topFill };
  }

  /* Haut du fond d'écran : photo très floutée (réduite puis agrandie). */
  function drawTopFill(ctx, L, k) {
    const t = L.top;
    if (!t || !t.h || t.mode !== 'blur' || !t.photo || !t.photo.thumb) return;
    const w = L.W * k, h = t.h * k;
    const src = t.photo.thumb;
    const tiny = canvas(24, Math.max(4, Math.round(24 * h / w)));
    const g = tiny.getContext('2d');
    g.imageSmoothingQuality = 'high';
    // même cadrage "cover" que les cellules, centré sur le point d'intérêt
    drawCell(g, src, src.width, src.height, t.photo.focus, 0, 0, tiny.width, tiny.height, 0, true);
    const mid = canvas(tiny.width * 4, tiny.height * 4);
    const gm = mid.getContext('2d');
    gm.imageSmoothingEnabled = true; gm.imageSmoothingQuality = 'high';
    gm.drawImage(tiny, 0, 0, mid.width, mid.height);
    ctx.save();
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(mid, 0, 0, w, h);
    // léger voile sombre : l'heure (en blanc) reste lisible
    ctx.fillStyle = 'rgba(0,0,0,.18)';
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
    tiny.width = mid.width = 0;
  }

  function runLayout() {
    let photos = readyPhotos();
    updateButtons();
    const job = ++jobId;
    if (!photos.length) {
      if (workerBusy && worker) { worker.terminate(); worker = null; workerBusy = false; }
      state.layout = null;
      stopLayoutProgress();
      drawPreview();
      return;
    }
    const [W, H] = baseSize();
    const gap = state.s.gap;
    const pad = state.s.border ? gap : 0;
    // Fond d'écran : zone libre en haut (heure, widgets). La mosaïque est calculée
    // dans la partie basse ; en mode « photo », une photo seule remplit le haut.
    const top = topZone(H);
    let all = photos;
    let topPhoto = null;
    if (top) {
      if (top.mode === 'photo' && photos.length > 1) {
        topPhoto = photos.find((p) => p.key === state.s.heroKey) || photos[0];
        photos = photos.filter((p) => p !== topPhoto);
        all = [...photos, topPhoto];
      } else if (top.mode === 'blur') {
        top.photo = photos.find((p) => p.key === state.s.heroKey) || photos[0];
      }
    }
    const offY = top ? top.h + (topPhoto && !pad ? gap : 0) : 0;
    const post = (res) => {
      if (!top) return res;
      const cells = res.cells.map((c) => ({ ...c, y: c.y + offY }));
      if (topPhoto) cells.push({ index: photos.length, x: pad, y: pad, w: W - 2 * pad, h: top.h - pad });
      return { ...res, cells, top: { ...top, h: topPhoto ? 0 : top.h } };
    };
    const ars = photos.map((p) => p.ar);
    const opts = {
      width: W, height: H - offY, gap, padding: pad,
      keepOrder: state.s.keepOrder, seed: state.seed,
      slides: state.s.slides, pano: state.s.pano,
      uniform: state.s.frame === 'same', ratio: +state.s.ratio,
      hero: state.s.heroKey ? photos.findIndex((p) => p.key === state.s.heroKey) : -1,
    };
    // Première composition : gros indicateur. Ensuite : on garde l'aperçu
    // actuel avec un petit badge pendant le calcul.
    startLayoutProgress(photos.length);

    if (workerOk) {
      try {
        // Un calcul en cours ne peut pas être interrompu : on relance un worker neuf.
        if (worker && workerBusy) { worker.terminate(); worker = null; }
        if (!worker) {
          worker = new Worker('js/layout-worker.js' + ASSET_V);
          worker.onerror = (e) => {
            e.preventDefault();
            workerOk = false; worker = null; workerBusy = false;
            runLayout();
          };
        }
        worker.onmessage = (e) => {
          if (e.data.id !== jobId) return;
          if (e.data.final) workerBusy = false;
          else layoutProg.expected = e.data.expectedMs;
          applyLayout(post(e.data.res), all, W, H, e.data.final);
        };
        workerBusy = true;
        worker.postMessage({ id: job, ars, opts });
        return;
      } catch (e) {
        workerOk = false;
      }
    }
    // Repli : calcul direct, rapide puis affiné.
    setTimeout(() => {
      if (job !== jobId) return;
      const t0 = performance.now();
      const quick = MosaicLayout.computeSlides(ars, { ...opts, timeBudget: 60 });
      layoutProg.expected = (performance.now() - t0) * 3 + 750;
      applyLayout(post(quick), all, W, H, false);
      setTimeout(() => {
        if (job !== jobId) return;
        const full = MosaicLayout.computeSlides(ars, { ...opts, timeBudget: 250 });
        applyLayout(post(full.score < quick.score ? full : quick), all, W, H, true);
      }, 30);
    }, 30);
  }

  function drawPreview() {
    saveSettings();
    const L = state.layout;
    updateResLabels();
    updateSlidesUI();
    const [bw, bh] = baseSize();
    sizeFrame((bw * (L ? L.slides || 1 : nSlides())) / bh);
    els.empty.hidden = !!L;
    const cv = els.preview;
    const rect = cv.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.max(1, Math.round(rect.width * dpr));
    cv.height = Math.max(1, Math.round(rect.height * dpr));
    const ctx = cv.getContext('2d');
    if (!L) { ctx.clearRect(0, 0, cv.width, cv.height); updateMeta(); return; }
    const k = cv.width / L.W;
    ctx.fillStyle = state.s.bg;
    ctx.fillRect(0, 0, cv.width, cv.height);
    drawTopFill(ctx, L, k);
    for (const c of L.cells) {
      const p = L.photos[c.index];
      const x0 = Math.round(c.x * k), y0 = Math.round(c.y * k);
      const x1 = Math.round((c.x + c.w) * k), y1 = Math.round((c.y + c.h) * k);
      drawCell(ctx, p.thumb, p.thumb.width, p.thumb.height, p.focus, x0, y0, x1 - x0, y1 - y0, state.s.radius * k, true);
    }
    if (L.slides > 1) drawSlideMarks(ctx, L, k);
    if (state.edit.on) drawEditMarks(ctx, L, k);
    updateMeta();
  }

  /* Nombre de slides effectif (pas plus que de photos). */
  function nSlides() {
    return Math.max(1, Math.min(state.s.slides, readyPhotos().length || state.s.slides));
  }

  /* Taille exacte du cadre d'aperçu pour qu'il tienne dans la zone, quel que soit le ratio. */
  function sizeFrame(aspect) {
    const st = els.frame.parentElement;
    const cs = getComputedStyle(st);
    const aw = st.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const ah = st.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - els.meta.offsetHeight - 14;
    let w = aw, h = aw / aspect;
    if (h > ah && ah > 50) { h = ah; w = h * aspect; }
    els.frame.style.aspectRatio = 'auto';
    els.frame.style.width = Math.floor(w) + 'px';
    els.frame.style.height = Math.floor(h) + 'px';
  }

  /* Aperçu : pointillés aux limites des slides + numéros. */
  function drawSlideMarks(ctx, L, k) {
    const dpr = window.devicePixelRatio || 1;
    ctx.save();
    ctx.setLineDash([6 * dpr, 5 * dpr]);
    ctx.lineWidth = 1.5 * dpr;
    for (let s = 1; s < L.slides; s++) {
      const x = Math.round(s * L.slideW * k) + 0.5;
      ctx.strokeStyle = 'rgba(0,0,0,.55)';
      ctx.beginPath(); ctx.moveTo(x + dpr, 0); ctx.lineTo(x + dpr, ctx.canvas.height); ctx.stroke();
      ctx.strokeStyle = 'rgba(255,255,255,.95)';
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, ctx.canvas.height); ctx.stroke();
    }
    ctx.setLineDash([]);
    const fs = Math.max(10, Math.min(13, L.slideW * k / 8 / dpr)) * dpr;
    ctx.font = `600 ${fs}px system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    for (let s = 0; s < L.slides; s++) {
      const label = `${s + 1}/${L.slides}`;
      const tw = ctx.measureText(label).width;
      const x = s * L.slideW * k + 6 * dpr, y = ctx.canvas.height - 6 * dpr - fs;
      ctx.fillStyle = 'rgba(15,17,21,.75)';
      if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(x, y, tw + fs, fs * 1.6, fs * 0.8); ctx.fill(); }
      else ctx.fillRect(x, y, tw + fs, fs * 1.6);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, x + fs / 2, y + fs * 0.8);
    }
    ctx.restore();
  }

  function updateSlidesUI() {
    const on = state.s.slides > 1;
    els.slidesOpts.hidden = !on;
    if (!on) return;
    const [w, h] = outSize();
    els.slidesHint.textContent = state.s.pano
      ? `Une grande mosaïque découpée en ${state.s.slides} images de ${w} × ${h} : des photos continuent d'une slide à l'autre quand on fait défiler.`
      : `Une mosaïque par slide (${state.s.slides} images de ${w} × ${h}), aucune photo n'est coupée entre deux slides.`;
  }

  function updateMeta() {
    const L = state.layout;
    const [w, h] = outSize();
    if (!L) { els.meta.textContent = ''; return; }
    const p = L.photos;
    const nP = p.filter((x) => x.ar < 0.95).length;
    const nL = p.filter((x) => x.ar > 1.05).length;
    const nS = p.length - nP - nL;
    const total = p.reduce((s, x) => s + x.size, 0);
    const dir = { rows: 'en rangées', cols: 'en colonnes', tree: 'en blocs', slides: 'une mosaïque par slide', grid: 'en grille (cadre identique)', hero: 'avec photo principale' }[L.direction];
    const parts = [
      L.slides > 1 ? `${L.slides} slides de ${w} × ${h}${L.mode === 'pano' ? ' (panorama)' : ''}` : `${w} × ${h}`,
      `${p.length} photo${p.length > 1 ? 's' : ''} (${nL} paysage, ${nP} portrait${nS ? `, ${nS} carrée` : ''})`,
      `composition ${dir}${state.edit.edited ? ' · retouchée à la main' : ''}${topZone(1000) ? ` · haut libre ${state.s.topPct} %` : ''}`,
      `recadrage moyen ${L.cropPct < 0.1 ? '< 0,1' : L.cropPct.toFixed(1).replace('.', ',')} %`,
      `originaux ${fmtBytes(total)}`,
    ];
    els.meta.textContent = parts.join('  ·  ');
  }

  /* ---------------------------------------------------------------- export */

  function toBlob(cv, type, q) {
    return new Promise((res) => cv.toBlob(res, type, q));
  }

  /* Dessine une photo (source la plus légère suffisante) dans une cellule. */
  async function renderCell(ctx, p, x0, y0, cw, ch, radius) {
    // Vignette → copie de travail → original ; si une source est illisible,
    // on se rabat sur la suivante, puis sur la vignette en dernier recours.
    const need = Math.max(cw / p.thumb.width, ch / p.thumb.height);
    const needM = p.masterW ? Math.max(cw / p.masterW, ch / p.masterH) : 2;
    const sources = need <= 0.9 ? [] : needM <= 1 ? [p.master] : [p.file, p.master];
    for (const src of sources) {
      if (!src) continue;
      try {
        const { img, release } = await loadImage(src);
        drawCell(ctx, img, img.naturalWidth, img.naturalHeight, p.focus, x0, y0, cw, ch, radius);
        release();
        return true;
      } catch (e) { /* source suivante */ }
    }
    drawCell(ctx, p.thumb, p.thumb.width, p.thumb.height, p.focus, x0, y0, cw, ch, radius);
    return sources.length === 0;
  }

  /* Encode une image en respectant la limite de poids (dichotomie sur la qualité). */
  async function encode(cv, onStep) {
    const type = state.s.format;
    const limit = state.s.maxSize * 1024 * 1024;
    let q = state.s.quality / 100;
    let blob = await toBlob(cv, type, q);
    let status = 'ok';
    if (limit && blob.size > limit) {
      let lo = 0.4, hi = q, best = null;
      for (let i = 0; i < 7; i++) {
        onStep((i + 1) / 8);
        const mid = (lo + hi) / 2;
        const b = await toBlob(cv, type, mid);
        if (b.size <= limit) { best = { b, q: mid }; lo = mid; } else hi = mid;
      }
      if (best) { blob = best.b; q = best.q; status = 'adjusted'; }
      else { blob = await toBlob(cv, type, 0.4); q = 0.4; status = 'min'; }
    }
    return { blob, q, status };
  }

  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 20000);
  }

  async function exportMosaic() {
    const L = state.layout;
    if (!L || state.exporting) return;
    state.exporting = true;
    state.lastFiles = null;
    els.shareBtn.hidden = true;
    updateButtons();
    els.result.hidden = true;
    const [W, H] = outSize();          // taille d'UNE image exportée
    const N = L.slides || 1;
    const k = W / L.slideW;
    const radius = state.s.radius * k;
    const ext = state.s.format === 'image/webp' ? 'webp' : 'jpg';
    const fmt = { portrait: 'portrait', square: 'carre', insta: '4x5', landscape: 'paysage', screen: 'fond-ecran' }[state.s.orientation];
    const res = state.s.orientation === 'screen' ? `${W}x${H}` : state.s.resolution === '4k' ? '4k' : '1080p';
    try {
      // Cellules de chaque slide (une photo à cheval apparaît dans deux slides).
      const perSlide = [];
      for (let sI = 0; sI < N; sI++) {
        const left = sI * L.slideW, right = left + L.slideW;
        perSlide.push(L.cells.filter((c) => c.x < right - 0.5 && c.x + c.w > left + 0.5));
      }
      const totalDraws = perSlide.reduce((t, a) => t + a.length, 0);
      let done = 0, fallbacks = 0;
      const files = [];
      let adjusted = 0, atMin = 0;
      for (let sI = 0; sI < N; sI++) {
        const cv = canvas(W, H);
        const ctx = cv.getContext('2d');
        ctx.fillStyle = state.s.bg;
        ctx.fillRect(0, 0, W, H);
        if (sI === 0) drawTopFill(ctx, L, k);
        const off = sI * W;
        for (const c of perSlide[sI]) {
          done++;
          setExportProgress(0.88 * done / totalDraws, N > 1 ? `Slide ${sI + 1}/${N} ·` : `Rendu ${done} / ${totalDraws} ·`);
          const p = L.photos[c.index];
          const x0 = Math.round(c.x * k) - off, y0 = Math.round(c.y * k);
          const x1 = Math.round((c.x + c.w) * k) - off, y1 = Math.round((c.y + c.h) * k);
          if (!(await renderCell(ctx, p, x0, y0, x1 - x0, y1 - y0, radius))) fallbacks++;
          if (done % 4 === 0) await new Promise((r) => setTimeout(r, 0));
        }
        const base = 0.88 + 0.12 * sI / N;
        setExportProgress(base, 'Compression');
        await new Promise((r) => setTimeout(r, 0));
        const enc = await encode(cv, (f) => setExportProgress(base + 0.12 * f / N, 'Ajustement du poids'));
        if (enc.status === 'adjusted') adjusted++;
        if (enc.status === 'min') atMin++;
        cv.width = cv.height = 0;
        const name = N > 1
          ? `mosaique-carrousel-${fmt}-${String(sI + 1).padStart(2, '0')}-sur-${N}.${ext}`
          : `mosaique-${res}-${fmt}-${L.photos.length}photos.${ext}`;
        files.push({ name, blob: enc.blob });
      }

      state.lastFiles = files;
      state.lastDims = [W, H];

      let note = '';
      if (adjusted) note += ` · qualité réduite sur ${N > 1 ? `${adjusted} slide(s)` : 'l\u2019image'} pour tenir sous ${state.s.maxSize} Mo`;
      if (atMin) note += ` · ${atMin > 1 || N > 1 ? `${atMin} image(s)` : 'image'} au-dessus de ${state.s.maxSize} Mo même en qualité minimale`;
      if (fallbacks) note += ` · ${fallbacks} photo(s) illisible(s) au moment de l\u2019export, rendue(s) depuis l\u2019aperçu (moins net)`;
      const total = L.photos.reduce((t, x) => t + x.size, 0);
      const weight = files.reduce((t, f) => t + f.blob.size, 0);
      els.result.innerHTML = N > 1
        ? `<b>${N} images</b> de ${W} × ${H} · <b>${fmtBytes(weight)}</b> au total (originaux : ${fmtBytes(total)})${note}<br><span class="muted">Si une seule image s\u2019est téléchargée, autorise les téléchargements multiples dans ton navigateur, ou utilise « Partager ».</span>`
        : `<b>${files[0].name}</b><br>${W} × ${H} · <b>${fmtBytes(weight)}</b> (originaux : ${fmtBytes(total)})${note}`;
      els.result.hidden = false;
      updateShareButton();
      openPreview(note);
    } catch (e) {
      console.error(e);
      els.result.textContent = 'Erreur pendant l\u2019export : ' + e.message;
      els.result.hidden = false;
    } finally {
      state.exporting = false;
      endProgress('export');
      els.exportFill.style.width = '0';
      updateExportLabel();
      updateButtons();
    }
  }

  /* Partage natif (mobile) : envoie toutes les images d'un coup vers
     Instagram, WhatsApp, Drive… Doit partir d'un appui de l'utilisateur. */
  function shareFiles() {
    if (!state.lastFiles) return null;
    return state.lastFiles.map((f) => new File([f.blob], f.name, { type: f.blob.type }));
  }
  function updateShareButton() {
    const files = shareFiles();
    const ok = !!(files && navigator.canShare && navigator.share && navigator.canShare({ files }));
    els.shareBtn.hidden = !ok;
    if (ok) els.shareLabel.textContent = files.length > 1 ? `Partager les ${files.length} slides (Instagram…)` : 'Partager (Instagram…)';
  }
  els.shareBtn.addEventListener('click', async () => {
    const files = shareFiles();
    if (!files) return;
    try {
      await navigator.share({ files });
    } catch (e) {
      if (e.name !== 'AbortError') { els.result.hidden = false; els.result.append(` · Partage impossible : ${e.message}`); }
    }
  });

  function updateExportLabel() {
    if (state.exporting) return;
    const n = state.layout ? state.layout.slides || 1 : 1;
    els.exportLabel.textContent = n > 1 ? `Prévisualiser les ${n} slides` : 'Prévisualiser';
  }

  /* --------------------------------------------------- aperçu avant téléchargement
     Le bouton principal rend l'image finale (pleine résolution) et l'affiche
     en grand ; on télécharge ou on partage ensuite depuis cet aperçu. */
  const pv = {
    box: $('pv'), imgs: $('pvImgs'), info: $('pvInfo'), title: $('pvTitle'),
    dl: $('pvDl'), share: $('pvShare'), close: $('pvClose'), clock: $('pvClock'), clockWrap: $('pvClockWrap'),
    urls: [], open: false,
  };
  function downloadAll() {
    const files = state.lastFiles;
    if (!files) return;
    // un fichier par slide, espacés pour que le navigateur les accepte
    files.forEach((f, i) => setTimeout(() => downloadBlob(f.blob, f.name), i * 350));
  }
  function openPreview(note) {
    const files = state.lastFiles;
    if (!files) return;
    pv.urls.forEach((u) => URL.revokeObjectURL(u));
    pv.urls = files.map((f) => URL.createObjectURL(f.blob));
    pv.imgs.innerHTML = '';
    const isScreen = state.s.orientation === 'screen';
    files.forEach((f, i) => {
      const item = document.createElement('div');
      item.className = 'pv-item';
      const fr = document.createElement('div');
      fr.className = 'pv-frame';
      const img = document.createElement('img');
      img.src = pv.urls[i];
      img.alt = f.name;
      fr.appendChild(img);
      if (isScreen) {
        const ck = document.createElement('div');
        ck.className = 'pv-clock';
        const d = new Date();
        ck.innerHTML = `<b>${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</b><span>${d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })}</span>`;
        fr.appendChild(ck);
        const fit = () => { ck.style.fontSize = (img.clientHeight * 0.034) + 'px'; };
        img.addEventListener('load', fit);
        new ResizeObserver(fit).observe(img);
      }
      if (files.length > 1) {
        const n = document.createElement('span');
        n.className = 'pv-num';
        n.textContent = `${i + 1}/${files.length}`;
        fr.appendChild(n);
      }
      item.appendChild(fr);
      pv.imgs.appendChild(item);
    });
    const [W, H] = state.lastDims;
    const weight = files.reduce((t, f) => t + f.blob.size, 0);
    pv.title.textContent = files.length > 1 ? `${files.length} slides · ${W} × ${H}` : `${W} × ${H}`;
    pv.info.textContent = `${fmtBytes(weight)}${files.length > 1 ? ' au total' : ''}${note ? note : ''}` +
      (files.length > 1 ? ' · fais défiler pour voir les slides' : '');
    pv.clockWrap.hidden = !isScreen;
    pv.box.classList.toggle('noclock', !pv.clock.checked);
    pv.dl.textContent = files.length > 1 ? `Télécharger les ${files.length} images` : 'Télécharger';
    const sf = shareFiles();
    pv.share.hidden = !(sf && navigator.canShare && navigator.share && navigator.canShare({ files: sf }));
    pv.box.hidden = false;
    document.body.classList.add('pv-on');
    if (!pv.open) { pv.open = true; try { history.pushState({ pv: 1 }, ''); } catch (e) { /* ignoré */ } }
    pv.dl.focus();
  }
  function closePreview(fromHistory) {
    if (!pv.open) return;
    pv.open = false;
    pv.box.hidden = true;
    document.body.classList.remove('pv-on');
    if (!fromHistory) { try { history.back(); } catch (e) { /* ignoré */ } }
  }
  pv.close.addEventListener('click', () => closePreview(false));
  pv.dl.addEventListener('click', downloadAll);
  pv.share.addEventListener('click', () => els.shareBtn.click());
  pv.clock.addEventListener('change', () => pv.box.classList.toggle('noclock', !pv.clock.checked));
  // bouton retour d'Android : ferme l'aperçu au lieu de quitter la page
  window.addEventListener('popstate', () => closePreview(true));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pv.open) closePreview(false); });

  /* ------------------------------------------------- composition perso
     Mode retouche : glisser une photo sur une autre les échange ; toucher une
     photo la sélectionne, la faire glisser ensuite déplace le recadrage.
     Les retouches restent tant que la composition n'est pas recalculée. */
  function setEdit(on) {
    state.edit.on = on;
    state.edit.sel = -1;
    state.edit.drag = null;
    els.frame.classList.toggle('editing', on);
    els.editBtn.classList.toggle('on', on);
    els.editLabel.textContent = on ? 'Terminer la retouche' : 'Composition perso';
    els.editBar.hidden = !on;
    if (on) {
      // On fige la composition actuelle : un calcul en cours ne doit pas l'écraser.
      if (workerBusy && worker) { worker.terminate(); worker = null; workerBusy = false; state.edit.interrupted = true; }
      jobId++;
      stopLayoutProgress();
    } else if (state.edit.interrupted && !state.edit.edited) {
      // l'optimisation avait été coupée et rien n'a été retouché : on la relance
      state.edit.interrupted = false;
      scheduleLayout();
    }
    updateEditBar();
    drawPreview();
  }

  function updateEditBar() {
    const sel = state.edit.on && state.layout ? state.layout.cells[state.edit.sel] : null;
    const p = sel ? state.layout.photos[sel.index] : null;
    els.editHero.disabled = !p;
    els.editRecenter.disabled = !p;
    els.editRemove.disabled = !p;
    els.editHero.textContent = p && p.key === state.s.heroKey ? '★ Retirer de principale' : '★ Principale';
    els.editHint.textContent = p
      ? `« ${p.name} » sélectionnée : fais-la glisser pour la recadrer, ou glisse une autre photo dessus pour les échanger.`
      : 'Glisse une photo sur une autre pour les échanger. Touche une photo pour la sélectionner, puis fais-la glisser pour la recadrer.';
  }

  function drawEditMarks(ctx, L, k) {
    const dpr = window.devicePixelRatio || 1;
    const box = (c, color, w) => {
      ctx.strokeStyle = color; ctx.lineWidth = w * dpr;
      ctx.strokeRect(c.x * k + w * dpr / 2, c.y * k + w * dpr / 2, c.w * k - w * dpr, c.h * k - w * dpr);
    };
    ctx.save();
    const dr = state.edit.drag;
    if (dr && dr.mode === 'swap') {
      box(L.cells[dr.cell], 'rgba(255,255,255,.9)', 2);
      if (dr.over >= 0 && dr.over !== dr.cell) {
        const c = L.cells[dr.over];
        ctx.fillStyle = 'rgba(108,140,255,.28)';
        ctx.fillRect(c.x * k, c.y * k, c.w * k, c.h * k);
        box(c, '#6c8cff', 3);
      }
    }
    if (state.edit.sel >= 0 && L.cells[state.edit.sel]) box(L.cells[state.edit.sel], '#ffd36b', 3);
    ctx.restore();
  }

  function cellAt(e) {
    const L = state.layout;
    if (!L) return -1;
    const r = els.preview.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width * L.W, y = (e.clientY - r.top) / r.height * L.H;
    // dernière cellule d'abord : une photo à cheval entre deux slides reste trouvable
    for (let i = L.cells.length - 1; i >= 0; i--) {
      const c = L.cells[i];
      if (x >= c.x && x <= c.x + c.w && y >= c.y && y <= c.y + c.h) return i;
    }
    return -1;
  }

  /* Part visible de la photo dans sa cellule (1 = pas recadrée dans ce sens). */
  function visibleFrac(p, c) {
    const src = p.w / p.h, cell = c.w / c.h;
    return { fx: Math.min(1, cell / src), fy: Math.min(1, src / cell) };
  }

  function markEdited() {
    state.edit.edited = true;
    updateMeta();
  }

  function setupEditing() {
    const cv = els.preview;
    let redraw = 0;
    const later = () => { if (!redraw) redraw = requestAnimationFrame(() => { redraw = 0; drawPreview(); }); };
    cv.addEventListener('pointerdown', (e) => {
      if (!state.edit.on || !state.layout || state.exporting) return;
      const i = cellAt(e);
      if (i < 0) return;
      e.preventDefault();
      cv.setPointerCapture(e.pointerId);
      const c = state.layout.cells[i];
      const p = state.layout.photos[c.index];
      state.edit.drag = {
        id: e.pointerId, cell: i, x: e.clientX, y: e.clientY, moved: false, over: i,
        mode: i === state.edit.sel ? 'pan' : 'swap', focus: { ...p.focus },
      };
    });
    cv.addEventListener('pointermove', (e) => {
      const dr = state.edit.drag;
      if (!dr || dr.id !== e.pointerId) return;
      const dx = e.clientX - dr.x, dy = e.clientY - dr.y;
      if (!dr.moved && Math.hypot(dx, dy) < 6) return;
      dr.moved = true;
      const L = state.layout;
      const c = L.cells[dr.cell];
      if (dr.mode === 'pan') {
        const p = L.photos[c.index];
        const r = cv.getBoundingClientRect();
        const kx = r.width / L.W;
        const { fx, fy } = visibleFrac(p, c);
        const clamp = (v, f) => Math.min(1 - f / 2, Math.max(f / 2, v));
        p.focus = {
          x: clamp(clamp(dr.focus.x, fx) - dx / (c.w * kx) * fx, fx),
          y: clamp(clamp(dr.focus.y, fy) - dy / (c.h * kx) * fy, fy),
        };
      } else {
        dr.over = cellAt(e);
      }
      later();
    });
    const end = (e) => {
      const dr = state.edit.drag;
      if (!dr || dr.id !== e.pointerId) return;
      state.edit.drag = null;
      const L = state.layout;
      if (!dr.moved) {
        state.edit.sel = state.edit.sel === dr.cell ? -1 : dr.cell;
      } else if (dr.mode === 'pan') {
        cache.put(L.photos[L.cells[dr.cell].index]);
        markEdited();
      } else if (e.type === 'pointerup' && dr.over >= 0 && dr.over !== dr.cell) {
        const a = L.cells[dr.cell], b = L.cells[dr.over];
        const t = a.index; a.index = b.index; b.index = t;
        state.edit.sel = -1;
        markEdited();
      }
      updateEditBar();
      drawPreview();
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);

    els.editBtn.addEventListener('click', () => setEdit(!state.edit.on));
    els.editDone.addEventListener('click', () => setEdit(false));
    const selPhoto = () => {
      const L = state.layout;
      const c = L && L.cells[state.edit.sel];
      return c ? L.photos[c.index] : null;
    };
    els.editHero.addEventListener('click', () => {
      const p = selPhoto();
      if (!p) return;
      setEdit(false);
      setHero(p.key === state.s.heroKey ? '' : p.key);
    });
    els.editRecenter.addEventListener('click', () => {
      const p = selPhoto();
      if (!p) return;
      p.focus = computeFocus(p.thumb);
      cache.put(p);
      drawPreview();
    });
    els.editRemove.addEventListener('click', () => {
      const p = selPhoto();
      if (!p) return;
      setEdit(false);
      removePhoto(p.id);
    });
  }

  /* -------------------------------------------------------------------- ui */

  function setStatus(msg) {
    const n = state.photos.length;
    els.status.textContent = msg || (n ? `${n} photo${n > 1 ? 's' : ''} · gardées sur cet appareil` : 'Ajoutez des photos pour commencer');
  }
  /* Barre de progression unique en haut de l'aperçu. Plusieurs tâches peuvent
     tourner en même temps : on affiche la plus importante. */
  const PRIORITY = ['export', 'import', 'layout'];
  const tasks = {};
  function setProgress(kind, frac, text) {
    tasks[kind] = { frac: Math.max(0, Math.min(1, frac)), text };
    renderProgress();
  }
  function endProgress(kind) {
    delete tasks[kind];
    renderProgress();
  }
  function renderProgress() {
    const kind = PRIORITY.find((k) => tasks[k]);
    if (!kind) { els.progress.hidden = true; els.progressFill.style.width = '0'; return; }
    const t = tasks[kind];
    const pct = Math.round(t.frac * 100);
    els.progress.hidden = false;
    els.progressFill.style.width = pct + '%';
    els.progressText.textContent = `${t.text} ${pct} %`;
    els.progress.setAttribute('aria-valuenow', pct);
    els.progress.setAttribute('aria-valuetext', els.progressText.textContent);
  }
  function setExportProgress(frac, text) {
    setProgress('export', frac, text);
    els.exportFill.style.width = Math.round(frac * 100) + '%';
    els.exportLabel.textContent = `${text} ${Math.round(frac * 100)} %`;
  }
  function updateButtons() {
    const has = readyPhotos().length > 0;
    els.exportBtn.disabled = !has || state.exporting;
    els.exportBtn.classList.toggle('working', state.exporting);
    els.shuffleBtn.disabled = !has || state.exporting || state.s.keepOrder && readyPhotos().length > 16;
    els.editBtn.disabled = !has || state.exporting;
    if (!has && state.edit.on) setEdit(false);
  }

  document.querySelectorAll('.seg').forEach((seg) => {
    const name = seg.dataset.name;
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || b.disabled) return;
      // un même réglage peut avoir plusieurs groupes de boutons (ex. format + fond d'écran)
      document.querySelectorAll(`.seg[data-name="${name}"] button`).forEach((x) => x.classList.toggle('on', x === b));
      state.s[name] = b.dataset.value;
      saveSettings();
      if (name === 'frame') els.frameOpts.hidden = state.s.frame !== 'same';
      if (name === 'orientation' && b.dataset.value === 'screen') {
        state.s.resolution = '4k';
        document.querySelectorAll('[data-name="resolution"] button').forEach((x) => x.classList.toggle('on', x.dataset.value === '4k'));
      }
      if (name === 'orientation' || name === 'frame' || name === 'topFill') scheduleLayout();
      else { updateSlidesUI(); updateMeta(); }
    });
  });

  els.gap.addEventListener('input', () => { state.s.gap = +els.gap.value; els.gapOut.textContent = els.gap.value + ' px'; scheduleLayout(); });
  els.radius.addEventListener('input', () => { state.s.radius = +els.radius.value; els.radiusOut.textContent = els.radius.value + ' px'; drawPreview(); });
  els.bg.addEventListener('input', () => { state.s.bg = els.bg.value; drawPreview(); });
  els.slides.addEventListener('change', () => {
    state.s.slides = +els.slides.value;
    // Un carrousel Instagram se fait en 4:5 ou en carré : on bascule si besoin.
    if (state.s.slides > 1 && (state.s.orientation === 'landscape' || state.s.orientation === 'portrait' || state.s.orientation === 'screen')) {
      state.s.orientation = 'insta';
      document.querySelectorAll('[data-name="orientation"] button').forEach((b) => b.classList.toggle('on', b.dataset.value === 'insta'));
      setStatus('Format 4:5 sélectionné pour le carrousel (le carré marche aussi).');
    }
    if (state.s.slides > 1 && state.s.resolution === '4k') {
      state.s.resolution = '1080';
      document.querySelectorAll('[data-name="resolution"] button').forEach((b) => b.classList.toggle('on', b.dataset.value === '1080'));
    }
    scheduleLayout();
  });
  els.pano.addEventListener('change', () => { state.s.pano = els.pano.checked; scheduleLayout(); });
  els.border.addEventListener('change', () => { state.s.border = els.border.checked; scheduleLayout(); });
  els.keepOrder.addEventListener('change', () => { state.s.keepOrder = els.keepOrder.checked; scheduleLayout(); });
  els.quality.addEventListener('input', () => { state.s.quality = +els.quality.value; els.qualityOut.textContent = els.quality.value; saveSettings(); });
  els.maxSize.addEventListener('change', () => { state.s.maxSize = +els.maxSize.value; saveSettings(); });
  els.shuffleBtn.addEventListener('click', () => { state.seed = (state.seed * 48271 + 11) % 2147483647; scheduleLayout(); });
  els.exportBtn.addEventListener('click', exportMosaic);
  els.clearBtn.addEventListener('click', () => {
    const n = state.photos.length;
    if (!confirm(`Effacer les ${n} photo${n > 1 ? 's' : ''} de Mosaphoto ?\n\nElles seront aussi supprimées de la mémoire de l\u2019appareil. Tes photos d\u2019origine (galerie, Google Photos) ne sont pas touchées.`)) return;
    state.photos.forEach((p) => { if (p.thumb) p.thumb.width = p.thumb.height = 0; });
    state.photos = [];
    cache.clear();
    els.result.hidden = true;
    state.s.heroKey = '';
    renderThumbs(); updateHeroUI(); setStatus('Photos effacées.'); scheduleLayout();
  });
  els.ratio.addEventListener('change', () => { state.s.ratio = els.ratio.value; scheduleLayout(); });
  const topFree = $('topFree'), topPct = $('topPct'), topPctOut = $('topPctOut');
  topFree.addEventListener('change', () => { state.s.topFree = topFree.checked; scheduleLayout(); });
  topPct.addEventListener('input', () => { state.s.topPct = +topPct.value; topPctOut.textContent = topPct.value + ' %'; scheduleLayout(); });
  els.heroClear.addEventListener('click', () => setHero(''));
  setupEditing();


  els.fileInput.addEventListener('change', () => { addFiles(els.fileInput.files); els.fileInput.value = ''; });
  ['dragenter', 'dragover'].forEach((t) => document.addEventListener(t, (e) => { e.preventDefault(); els.dropzone.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => document.addEventListener(t, (e) => {
    e.preventDefault();
    if (t === 'drop' || !e.relatedTarget) els.dropzone.classList.remove('over');
  }));
  document.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files.length) addFiles(e.dataTransfer.files); });

  let resizeTimer = 0;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(drawPreview, 100); });

  loadSettings();
  // WebP : désactivé si le navigateur ne sait pas l'encoder (ex. anciens Safari).
  if (!canvas(1, 1).toDataURL('image/webp').startsWith('data:image/webp')) {
    els.webpBtn.disabled = true;
    els.webpBtn.title = 'Non pris en charge par ce navigateur';
    if (state.s.format === 'image/webp') {
      state.s.format = 'image/jpeg';
      els.webpBtn.classList.remove('on');
      document.querySelector('[data-value="image/jpeg"]').classList.add('on');
    }
  }
  drawPreview();
  restoreFromCache();
})();

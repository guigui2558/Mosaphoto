/* Mosaphoto — page Débruitage. Tout est traité localement, rien n'est envoyé. */
(function () {
  'use strict';

  const RAW_EXT = /\.(dng|cr2|cr3|crw|nef|nrw|arw|srf|sr2|raf|orf|rw2|pef|srw|raw|3fr|iiq|erf|kdc|mrw|x3f)$/i;
  const DEFAULTS = {
    // Valeurs choisies sur un banc d'essai (photos propres + bruit réaliste) :
    // les RAW, plus bruités et au bruit plus "gros grain", supportent plus de force.
    jpeg: { luma: 40, chroma: 35, detail: 35 },
    raw: { luma: 70, chroma: 70, detail: 25 },
  };
  const STRIP = 768; // hauteur des bandes à l'export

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
    viewbar: $('viewbar'), meta: $('meta'),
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
      setStatus('Ce navigateur ne permet pas le calcul sur la carte graphique (WebGL2).');
      return;
    }
    state.busy = true;
    updateButtons();
    els.result.hidden = true; els.shareBtn.hidden = true;
    const isRaw = RAW_EXT.test(file.name) || (!file.type.startsWith('image/') && file.type !== '');
    try {
      let img;
      if (isRaw) {
        progress(0.1, 'Décodage du RAW…');
        img = await decodeRaw(file);
      } else {
        progress(0.1, 'Lecture de la photo…');
        img = await decodeImage(file);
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
      setStatus(isRaw
        ? `Impossible de lire ce RAW (${e.message}). Les formats très récents ne sont pas tous pris en charge.`
        : `Impossible de lire cette image (${e.message}).`);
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
      await im.decode();
      const W = im.naturalWidth, H = im.naturalHeight;
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const g = c.getContext('2d', { willReadFrequently: true });
      if (!g) throw new Error('image trop grande pour ce navigateur');
      g.drawImage(im, 0, 0);
      const data = g.getImageData(0, 0, W, H).data;
      c.width = c.height = 0;
      return { kind: 'jpeg', W, H, src: { kind: 'rgba8', data, width: W, height: H } };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  let LibRaw = null;
  async function decodeRaw(file) {
    if (location.protocol === 'file:') throw new Error('ouvrez l’appli depuis son adresse web, pas en fichier local');
    if (!LibRaw) LibRaw = (await import(new URL('vendor/libraw-wasm/index.js', location.href).href)).default;
    const buf = new Uint8Array(await file.arrayBuffer());
    const raw = new LibRaw();
    try {
      // Sortie linéaire 16 bits : le débruitage se fait AVANT le développement.
      await raw.open(buf, {
        outputBps: 16, gamm: [1, 1], noAutoBright: true, useCameraWb: true,
        outputColor: 1, userQual: 3, highlight: 0,
      });
      progress(0.4, 'Décodage du RAW…');
      const meta = await raw.metadata().catch(() => ({}));
      const im = await raw.imageData();
      if (!im || !im.data || im.colors !== 3) throw new Error('format non pris en charge');
      const camera = [meta.make, meta.model].filter(Boolean).join(' ').trim();
      return {
        kind: 'raw', W: im.width, H: im.height, camera,
        src: { kind: 'rgb16', data: im.data, width: im.width, height: im.height },
      };
    } finally {
      raw.dispose();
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
  }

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
      small = { kind: 'rgb16', data: d, width: w, height: h };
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
    }).catch((e) => { console.error(e); setStatus('Erreur de calcul : ' + e.message); progress(null); });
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
      else if (name === 'format') { state.s.format = b.dataset.value; els.quality.disabled = state.s.format === 'image/png'; }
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

  async function exportPhoto() {
    const img = state.img;
    if (!img || state.busy) return;
    state.busy = true; state.exporting = true;
    updateButtons();
    els.result.hidden = true; els.shareBtn.hidden = true;
    const t0 = performance.now();
    try {
      const c = document.createElement('canvas');
      c.width = img.W; c.height = img.H;
      const g = c.getContext('2d');
      if (!g) throw new Error('photo trop grande pour ce navigateur');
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
      if (!blob) throw new Error('compression impossible (photo trop grande ?)');
      const ext = { 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/png': 'png' }[type];
      const name = img.name.replace(/\.[^.]+$/, '') + '-debruite.' + ext;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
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
      els.result.textContent = 'Erreur pendant l’export : ' + e.message;
      els.result.hidden = false;
    } finally {
      state.busy = false; state.exporting = false;
      progress(null);
      els.exportFill.style.width = '0';
      els.exportLabel.textContent = 'Télécharger la photo débruitée';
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
  }
})();

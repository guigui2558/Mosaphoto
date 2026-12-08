/*
 * Écriture d'un DNG "linéaire" (LinearRaw), comme le fichier "Amélioré"
 * que produit le débruitage IA de Lightroom : l'image est déjà dématricée
 * mais garde les couleurs natives de l'appareil, sa matrice de couleur et
 * la balance des blancs de prise de vue. Lightroom / Camera Raw peut donc
 * encore régler balance des blancs, exposition, hautes lumières, profils…
 *
 * Format : flottants 16 bits, tuiles 256 × 256 compressées en Deflate avec
 * le prédicteur flottant (comme les DNG HDR de Lightroom). DNG 1.4.
 */
(function (root) {
  'use strict';

  const TILE = 256;

  /* ---------------------------------------------------- float32 → float16 */
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  function toHalf(v) {
    if (!(v > 0)) return 0;                    // négatif, zéro ou NaN
    f32[0] = v;
    const x = u32[0];
    const e = ((x >>> 23) & 0xff) - 112;       // exposant float16
    let m = x & 0x7fffff;
    if (e >= 31) return 0x7bff;                // borne au plus grand fini
    if (e <= 0) {
      if (e < -10) return 0;
      m |= 0x800000;
      const shift = 14 - e;
      let h = m >>> shift;
      if ((m >>> (shift - 1)) & 1) h++;
      return h;
    }
    let h = (e << 10) | (m >>> 13);
    if (m & 0x1000) h++;
    return h;
  }

  /* ------------------------------------------------ compression (zlib) */
  async function deflate(bytes) {
    const cs = new CompressionStream('deflate');
    const out = new Response(new Blob([bytes]).stream().pipeThrough(cs)).arrayBuffer();
    return new Uint8Array(await out);
  }

  // Une tuile : flottants 16 bits RGB, puis prédicteur flottant (TIFF, valeur 3)
  // ligne par ligne : octets de poids fort d'abord, puis différence horizontale.
  function encodeTile(strip, stripW, x0, y0, rows) {
    const rowSamples = TILE * 3;
    const rowBytes = rowSamples * 2;
    const buf = new Uint8Array(rowBytes * TILE);
    const tmp = new Uint16Array(rowSamples);
    for (let r = 0; r < TILE; r++) {
      tmp.fill(0);
      if (r < rows) {
        const base = ((y0 + r) * stripW) * 4;
        const n = Math.min(TILE, stripW - x0);
        for (let i = 0; i < n; i++) {
          const s = base + (x0 + i) * 4;
          tmp[i * 3] = toHalf(strip[s]);
          tmp[i * 3 + 1] = toHalf(strip[s + 1]);
          tmp[i * 3 + 2] = toHalf(strip[s + 2]);
        }
      }
      const o = r * rowBytes;
      for (let i = 0; i < rowSamples; i++) {
        buf[o + i] = tmp[i] >>> 8;              // plan des octets de poids fort
        buf[o + rowSamples + i] = tmp[i] & 0xff; // puis poids faible
      }
      for (let i = rowBytes - 1; i >= 3; i--) buf[o + i] = (buf[o + i] - buf[o + i - 3]) & 0xff;
    }
    return buf;
  }

  /* ---------------------------------------------------------- IFD TIFF */
  const T = { BYTE: 1, ASCII: 2, SHORT: 3, LONG: 4, RATIONAL: 5, UNDEFINED: 7, SRATIONAL: 10 };
  const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 10: 8 };

  function ascii(s) { return Array.from(new TextEncoder().encode(String(s).replace(/[^\x20-\x7e]/g, '?') + '\0')); }
  function rat(v, den) { den = den || 10000; return [Math.round(v * den), den]; }
  function exifRat(v) {
    if (!(v > 0)) return null;
    if (v < 1) { const d = Math.round(1 / v); if (Math.abs(1 / d - v) / v < 0.02) return [1, d]; }
    return [Math.round(v * 1000), 1000];
  }

  // entries : [tag, type, valeurs] ; renvoie les octets de l'IFD placé à `offset`.
  function buildIFD(entries, offset) {
    entries = entries.filter((e) => e && e[2] && e[2].length).sort((a, b) => a[0] - b[0]);
    const n = entries.length;
    const head = 2 + n * 12 + 4;
    let extra = [];
    const dv = new DataView(new ArrayBuffer(head));
    dv.setUint16(0, n, true);
    let extraOff = offset + head;
    entries.forEach(([tag, type, vals], k) => {
      const count = (type === T.RATIONAL || type === T.SRATIONAL) ? vals.length / 2 : vals.length;
      const bytes = new DataView(new ArrayBuffer(vals.length * (type === T.RATIONAL || type === T.SRATIONAL ? 4 : SIZE[type])));
      vals.forEach((v, i) => {
        if (type === T.SHORT) bytes.setUint16(i * 2, v, true);
        else if (type === T.LONG || type === T.RATIONAL) bytes.setUint32(i * 4, v >>> 0, true);
        else if (type === T.SRATIONAL) bytes.setInt32(i * 4, v, true);
        else bytes.setUint8(i, v);
      });
      const p = 2 + k * 12;
      dv.setUint16(p, tag, true);
      dv.setUint16(p + 2, type, true);
      dv.setUint32(p + 4, count, true);
      if (bytes.byteLength <= 4) {
        for (let i = 0; i < bytes.byteLength; i++) dv.setUint8(p + 8 + i, bytes.getUint8(i));
      } else {
        dv.setUint32(p + 8, extraOff, true);
        const b = new Uint8Array(bytes.buffer);
        extra.push(b);
        extraOff += b.length;
        if (extraOff & 1) { extra.push(new Uint8Array(1)); extraOff++; }
      }
    });
    dv.setUint32(2 + n * 12, 0, true);           // pas d'IFD suivant
    return [new Uint8Array(dv.buffer), ...extra];
  }
  const totalLen = (parts) => parts.reduce((s, p) => s + p.length, 0);

  /*
   * opts : { width, height, getRows(y, h) → Float32Array RGBA (linéaire, 1 = saturation),
   *          band (lignes par appel, multiple de 256), onProgress(f), isCancelled() }
   * info : { make, model, uniqueModel, colorMatrix[9] (XYZ D65 → appareil),
   *          asShotNeutral[3], noiseReduction (0..1), exif: {...} }
   */
  async function writeLinearDNG(opts, info) {
    if (typeof CompressionStream === 'undefined') throw new Error('CompressionStream indisponible');
    const W = opts.width, H = opts.height;
    const band = opts.band || 2 * TILE;
    const across = Math.ceil(W / TILE), down = Math.ceil(H / TILE);
    const parts = [new Uint8Array(8)];             // en-tête, rempli à la fin
    let pos = 8;
    const offsets = new Array(across * down), counts = new Array(across * down);

    for (let y = 0; y < H; y += band) {
      if (opts.isCancelled && opts.isCancelled()) throw new Error('annulé');
      const h = Math.min(band, H - y);
      const strip = await opts.getRows(y, h, (f) => opts.onProgress && opts.onProgress((y + h * f * 0.85) / H));
      for (let ty = 0; ty < h; ty += TILE) {
        const rows = Math.min(TILE, h - ty);
        const tileRow = (y + ty) / TILE;
        for (let tx = 0; tx < across; tx++) {
          const z = await deflate(encodeTile(strip, W, tx * TILE, ty, rows));
          const k = tileRow * across + tx;
          offsets[k] = pos; counts[k] = z.length;
          parts.push(z); pos += z.length;
          if (pos & 1) { parts.push(new Uint8Array(1)); pos++; }
        }
      }
      if (opts.onProgress) opts.onProgress((y + h) / H);
    }

    return finish(parts, pos, info, [
      [256, T.LONG, [W]],
      [257, T.LONG, [H]],
      [258, T.SHORT, [16, 16, 16]],
      [259, T.SHORT, [8]],                         // Deflate
      [262, T.SHORT, [34892]],                     // LinearRaw
      [274, T.SHORT, [1]],
      [277, T.SHORT, [3]],
      [317, T.SHORT, [3]],                         // prédicteur flottant
      [322, T.LONG, [TILE]],
      [323, T.LONG, [TILE]],
      [324, T.LONG, offsets],
      [325, T.LONG, counts],
      [339, T.SHORT, [3, 3, 3]],                   // flottants
      [50717, T.LONG, [1]],                        // blanc = 1.0 (explicite pour les lecteurs non Adobe)
    ]);
  }

  /*
   * DNG "mosaïqué" (CFA), comme ceux d'Adobe DNG Converter : les valeurs brutes
   * du capteur (une couleur par pixel), débruitées. Lightroom fait alors tout le
   * reste lui-même (dématriçage, profils Adobe…) exactement comme avec l'original.
   * opts : { width, height, data: Uint16Array (zone utile du capteur),
   *          pattern[4] (0 R, 1 V, 2 B), black, white, crop {x,y,w,h}, orientation }
   */
  function writeCfaDNG(opts, info) {
    const W = opts.width, H = opts.height;
    const ROWS = 32;
    const parts = [new Uint8Array(8)];
    let pos = 8;
    const offsets = [], counts = [];
    const bytes = new Uint8Array(opts.data.buffer, opts.data.byteOffset, W * H * 2); // petit-boutiste, comme l'en-tête
    for (let y = 0; y < H; y += ROWS) {
      const n = Math.min(ROWS, H - y) * W * 2;
      offsets.push(pos); counts.push(n);
      parts.push(bytes.subarray(y * W * 2, y * W * 2 + n));
      pos += n;
    }
    const c = opts.crop || { x: 0, y: 0, w: W, h: H };
    return finish(parts, pos, info, [
      [256, T.LONG, [W]],
      [257, T.LONG, [H]],
      [258, T.SHORT, [16]],
      [259, T.SHORT, [1]],                         // non compressé
      [262, T.SHORT, [32803]],                     // CFA
      [273, T.LONG, offsets],
      [274, T.SHORT, [opts.orientation || 1]],
      [277, T.SHORT, [1]],
      [278, T.LONG, [ROWS]],
      [279, T.LONG, counts],
      [33421, T.SHORT, [2, 2]],                    // motif 2 × 2
      [33422, T.BYTE, opts.pattern],
      [50710, T.BYTE, [0, 1, 2]],                  // R, V, B
      [50711, T.SHORT, [1]],
      [50713, T.SHORT, [1, 1]],
      [50714, T.LONG, [Math.round(opts.black)]],
      [50717, T.LONG, [Math.round(opts.white)]],
      [50719, T.LONG, [c.x, c.y]],                 // recadrage par défaut (zone utile)
      [50720, T.LONG, [c.w, c.h]],
    ]);
  }

  // Ajoute les étiquettes communes (appareil, couleur, EXIF), écrit les IFD et l'en-tête.
  function finish(parts, pos, info, specific) {
    const ex = info.exif || {};
    const now = new Date();
    const pad = (v) => String(v).padStart(2, '0');
    const fmtDate = (d) => `${d.getUTCFullYear()}:${pad(d.getUTCMonth() + 1)}:${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
    const localNow = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
    const shot = ex.date instanceof Date && !isNaN(ex.date) && ex.date.getTime() > 0 ? fmtDate(ex.date) : null;

    const exifEntries = [
      [33434, T.RATIONAL, exifRat(ex.exposureTime)],
      [33437, T.RATIONAL, ex.fNumber > 0 ? rat(ex.fNumber, 100) : null],
      [34855, T.SHORT, ex.iso > 0 ? [Math.min(65535, Math.round(ex.iso))] : null],
      [36864, T.UNDEFINED, [48, 50, 51, 48]],     // "0230"
      [36867, T.ASCII, shot ? ascii(shot) : null],
      [37386, T.RATIONAL, ex.focalLength > 0 ? rat(ex.focalLength, 100) : null],
      [42036, T.ASCII, ex.lens ? ascii(ex.lens) : null],
    ];
    const cm = info.colorMatrix.map((v) => Math.round(v * 10000));
    const neutral = info.asShotNeutral.flatMap((v) => rat(v, 1000000));
    const mainEntries = (exifOffset) => specific.concat([
      [254, T.LONG, [0]],
      [271, T.ASCII, ascii(info.make || 'Unknown')],
      [272, T.ASCII, ascii(info.model || 'Unknown')],
      [284, T.SHORT, [1]],
      [305, T.ASCII, ascii('Mosaphoto (debruitage)')],
      [306, T.ASCII, ascii(fmtDate(localNow))],
      [34665, T.LONG, [exifOffset]],
      [50706, T.BYTE, [1, 4, 0, 0]],
      [50707, T.BYTE, [1, 3, 0, 0]],
      [50708, T.ASCII, ascii(info.uniqueModel || `${info.make} ${info.model}`)],
      [50721, T.SRATIONAL, cm.flatMap((v) => [v, 10000])],
      [50728, T.RATIONAL, neutral],
      [50778, T.SHORT, [21]],                      // D65
      [50935, T.RATIONAL, info.noiseReduction != null ? rat(Math.max(0, Math.min(1, info.noiseReduction)), 100) : null], // NoiseReductionApplied
    ]);
    const ifdOff = pos;
    const ifdLen = totalLen(buildIFD(mainEntries(0), ifdOff));
    const exifOff = ifdOff + ifdLen + (ifdLen & 1);
    parts.push(...buildIFD(mainEntries(exifOff), ifdOff));
    if (ifdLen & 1) parts.push(new Uint8Array(1));
    parts.push(...buildIFD(exifEntries, exifOff));

    const hd = new DataView(parts[0].buffer);
    hd.setUint8(0, 0x49); hd.setUint8(1, 0x49);    // "II" : petit-boutiste
    hd.setUint16(2, 42, true);
    hd.setUint32(4, ifdOff, true);
    return new Blob(parts, { type: 'image/x-adobe-dng' });
  }

  root.DNGWriter = { writeLinearDNG, writeCfaDNG, toHalf, TILE };
})(typeof self !== 'undefined' ? self : this);

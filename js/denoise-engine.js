/*
 * Mosaphoto — moteur de débruitage (WebGL2, tout se passe sur l'appareil).
 *
 * Pourquoi c'est mieux qu'un simple lissage :
 *  1. Le niveau de bruit est MESURÉ sur la photo, séparément pour chaque niveau
 *     de luminosité (le bruit est plus fort dans les ombres) et pour la
 *     luminance et la couleur.
 *  2. Luminance : moyennes non locales (Non-Local Means). Chaque pixel est
 *     moyenné avec des pixels dont le VOISINAGE se ressemble (pas avec ses
 *     voisins immédiats) : les contours et les textures sont préservés.
 *  3. Couleur : le bruit chromatique (taches colorées) est retiré par une
 *     décomposition en ondelettes "à trous" guidée par la luminance débruitée :
 *     on lisse fort la couleur sans la faire baver sur les contours.
 *  4. RAW : les données linéaires du capteur passent par une racine carrée
 *     (stabilisation de la variance du bruit photonique) avant le débruitage,
 *     puis sont développées (exposition + gamma) après.
 *
 * Les grandes images sont traitées par tuiles qui se chevauchent.
 */
(function (root) {
  'use strict';

  const BINS = 16;          // niveaux de luminosité pour le profil de bruit
  const TILE = 768;         // taille utile d'une tuile
  const OVERLAP = 64;        // marge (portée des filtres)
  const VST_A = 0.002;       // décalage de la stabilisation de variance (tolère le bruit sous le noir)
  const NLM_R = 6;          // rayon de recherche NLM (fenêtre 13 × 13)
  const LEVELS = 5;         // niveaux d'ondelettes pour la couleur
  const RL_OFF = 0.05;      // décalage pour garder la luminance positive pendant la déconvolution

  /* ------------------------------------------------------------ shaders */

  const VS = `#version 300 es
  void main() {
    vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
    gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
  }`;

  const COMMON = `#version 300 es
  precision highp float;
  precision highp int;
  uniform ivec2 uSize;
  out vec4 o;
  ivec2 cl(ivec2 p) { return clamp(p, ivec2(0), uSize - 1); }
  vec3 toOpp(vec3 c) { return vec3((c.r + c.g + c.b) / 3.0, (c.r - c.b) * 0.5, (c.r - 2.0 * c.g + c.b) * 0.25); }
  vec3 fromOpp(vec3 v) { float g = v.x - v.z * 4.0 / 3.0; float s = v.x + v.z * 2.0 / 3.0; return vec3(s + v.y, g, s - v.y); }
  // Stabilisation de variance (bruit photonique) tolérant les valeurs un peu
  // négatives que laisse le bruit autour du noir : f(x) = √(x + A) − √A.
  const float VA = ${VST_A.toFixed(6)};
  float vst(float x) { return sqrt(max(x + VA, 0.0)) - sqrt(VA); }
  vec3 vst3(vec3 c) { return vec3(vst(c.r), vst(c.g), vst(c.b)); }
  vec3 ivst3(vec3 y) { vec3 z = y + sqrt(VA); return z * z - VA; }
  uniform float uSigY[${BINS}];
  uniform float uSigC1[${BINS}];
  uniform float uSigC2[${BINS}];
  float lut(float y, float t[${BINS}]) {
    float f = clamp(y, 0.0, 1.0) * float(${BINS}) - 0.5;
    int i = int(floor(f));
    float a = fract(f);
    int i0 = clamp(i, 0, ${BINS - 1}), i1 = clamp(i + 1, 0, ${BINS - 1});
    return mix(t[i0], t[i1], i < 0 ? 0.0 : (i >= ${BINS - 1} ? 1.0 : a));
  }
  `;

  // Décodage vers l'espace de travail (Y, C1, C2).
  const FS_DECODE8 = COMMON + `
  uniform sampler2D uSrc;
  void main() {
    vec3 c = texelFetch(uSrc, ivec2(gl_FragCoord.xy), 0).rgb;
    o = vec4(toOpp(c), 1.0);
  }`;
  const FS_DECODE16 = COMMON + `
  uniform highp usampler2D uSrc;
  uniform vec3 uMul;         // balance des blancs (les données RAW arrivent sans)
  uniform vec2 uLin;         // (échelle, noir) : valeur 16 bits → signal (0 = noir, 1 = saturation)
  void main() {
    vec3 c = (vec3(texelFetch(uSrc, ivec2(gl_FragCoord.xy), 0).rgb) / 65535.0 * uLin.x - uLin.y) * uMul;
    o = vec4(toOpp(vst3(c)), 1.0);
  }`;

  // Guide : luminance légèrement lissée (3 × 3) pour comparer les voisinages.
  const FS_GUIDE = COMMON + `
  uniform sampler2D uWork;
  void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    float s = 0.0;
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
      float w = float((2 - abs(i)) * (2 - abs(j)));
      s += w * texelFetch(uWork, cl(p + ivec2(i, j)), 0).x;
    }
    o = vec4(s / 16.0, 0.0, 0.0, 1.0);
  }`;

  // Moyennes non locales sur la luminance.
  const FS_NLM = COMMON + `
  uniform sampler2D uWork;
  uniform sampler2D uGuide;
  uniform float uK;
  float G(ivec2 p) { return texelFetch(uGuide, cl(p), 0).x; }
  void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    float c[9];
    int k = 0;
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) c[k++] = G(p + ivec2(i, j));
    float y0 = texelFetch(uWork, p, 0).x;
    float sg = 0.375 * lut(c[4], uSigY);           // bruit résiduel du guide
    float sub = 2.0 * sg * sg;                     // distance attendue entre deux zones identiques
    float h2 = max(uK * uK * sg * sg, 1e-12);
    float sw = 0.0, sv = 0.0, wmax = 0.0;
    for (int oy = -${NLM_R}; oy <= ${NLM_R}; oy++) {
      for (int ox = -${NLM_R}; ox <= ${NLM_R}; ox++) {
        if (ox == 0 && oy == 0) continue;
        ivec2 q = p + ivec2(ox, oy);
        float d = 0.0;
        k = 0;
        for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
          float t = c[k++] - G(q + ivec2(i, j));
          d += t * t;
        }
        d *= (1.0 / 9.0);
        float w = exp(-max(d - sub, 0.0) / h2);
        sw += w;
        sv += w * texelFetch(uWork, cl(q), 0).x;
        wmax = max(wmax, w);
      }
    }
    wmax = max(wmax, 1e-6);
    sw += wmax; sv += wmax * y0;
    o = vec4(sv / sw, 0.0, 0.0, 1.0);
  }`;

  // Couleur : un niveau d'ondelettes "à trous" guidé par la luminance débruitée.
  const FS_ATROUS = COMMON + `
  uniform sampler2D uC;     // .xy = C1, C2
  uniform sampler2D uY;     // .x = luminance débruitée
  uniform int uStep;
  uniform float uKc;
  uniform float uDecay;
  uniform float uEdge;
  void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    vec2 c0 = texelFetch(uC, p, 0).xy;
    float y0 = texelFetch(uY, p, 0).x;
    vec2 sc = max(vec2(lut(y0, uSigC1), lut(y0, uSigC2)) * uKc * uDecay, vec2(1e-6));
    float sy = uEdge * (lut(y0, uSigY) + 0.004);
    const float h[5] = float[](0.0625, 0.25, 0.375, 0.25, 0.0625);
    vec2 acc = vec2(0.0);
    float sw = 0.0;
    for (int j = 0; j < 5; j++) for (int i = 0; i < 5; i++) {
      ivec2 q = cl(p + ivec2(i - 2, j - 2) * uStep);
      vec2 c = texelFetch(uC, q, 0).xy;
      float dy = (texelFetch(uY, q, 0).x - y0) / sy;
      vec2 dc = (c - c0) / sc;
      float w = h[i] * h[j] * exp(-0.5 * (dy * dy + dot(dc, dc)));
      acc += w * c; sw += w;
    }
    o = vec4(acc / sw, 0.0, 1.0);
  }`;

  // Luminance, grandes échelles : bruit "à gros grain" (corrélé par le
  // dématriçage ou la compression) lissé sans traverser les contours.
  const FS_ATROUS_Y = COMMON + `
  uniform sampler2D uY;
  uniform int uStep;
  uniform float uKl;
  uniform float uDecay;
  void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    float y0 = texelFetch(uY, p, 0).x;
    float s = max(uKl * uDecay * lut(y0, uSigY), 1e-6);
    const float h[5] = float[](0.0625, 0.25, 0.375, 0.25, 0.0625);
    float acc = 0.0, sw = 0.0;
    for (int j = 0; j < 5; j++) for (int i = 0; i < 5; i++) {
      float y = texelFetch(uY, cl(p + ivec2(i - 2, j - 2) * uStep), 0).x;
      float d = (y - y0) / s;
      float w = h[i] * h[j] * exp(-0.5 * d * d);
      acc += w * y; sw += w;
    }
    o = vec4(acc / sw, 0.0, 0.0, 1.0);
  }`;

  /* Défloutage (Richardson-Lucy) de la luminance débruitée.
     Flou modélisé par une convolution 1D le long d'une direction :
     - bougé : segment de longueur uLen (moyenne uniforme) le long de uDir ;
     - mise au point : gaussienne d'écart-type uLen, appliquée en x puis en y.
     uMode 0 : o = conv(X) ; 1 : o = (Y + off) / conv(X) ; 2 : o = M · conv(X) ;
     3 : o = Y + off (initialisation). */
  const FS_RL = COMMON + `
  uniform sampler2D uX;
  uniform sampler2D uYo;
  uniform sampler2D uM;
  uniform int uMode;
  uniform int uKind;          // 0 segment, 1 gaussienne
  uniform vec2 uDir;
  uniform float uLen;
  uniform float uOff;
  float fx(vec2 q) {          // lecture bilinéaire du canal x
    vec2 f = floor(q); vec2 a = q - f; ivec2 i = ivec2(f);
    float v00 = texelFetch(uX, cl(i), 0).x, v10 = texelFetch(uX, cl(i + ivec2(1, 0)), 0).x;
    float v01 = texelFetch(uX, cl(i + ivec2(0, 1)), 0).x, v11 = texelFetch(uX, cl(i + ivec2(1, 1)), 0).x;
    return mix(mix(v00, v10, a.x), mix(v01, v11, a.x), a.y);
  }
  void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    if (uMode == 3) { o = vec4(texelFetch(uYo, p, 0).x + uOff, 0.0, 0.0, 1.0); return; }
    vec2 c = vec2(p);
    float acc = 0.0, sw = 0.0;
    if (uKind == 0) {
      int n = int(ceil(uLen)) + 1;
      for (int i = 0; i < 64; i++) {
        if (i >= n) break;
        float t = (float(i) / float(n - 1) - 0.5) * uLen;
        acc += fx(c + uDir * t); sw += 1.0;
      }
    } else {
      int r = int(ceil(uLen * 3.0));
      for (int i = -24; i <= 24; i++) {
        if (i < -r || i > r) continue;
        float w = exp(-0.5 * float(i * i) / (uLen * uLen));
        acc += w * texelFetch(uX, cl(p + ivec2(uDir) * i), 0).x; sw += w;
      }
    }
    float v = acc / sw;
    if (uMode == 1) v = (texelFetch(uYo, p, 0).x + uOff) / max(v, 1e-4);
    else if (uMode == 2) v *= texelFetch(uM, p, 0).x;
    o = vec4(v, 0.0, 0.0, 1.0);
  }`;

  // Recomposition + développement (RAW) + sortie 8 bits.
  const FS_FINAL = COMMON + `
  uniform sampler2D uWork;
  uniform sampler2D uY;
  uniform sampler2D uC;
  uniform int uBypass;
  uniform int uRaw;
  uniform float uYOff;       // décalage de la luminance défloutée
  uniform float uDetail;
  uniform float uExpo;
  uniform vec3 uOffset;      // décalage tuile → pixel de sortie
  uniform vec3 uMul;         // balance des blancs appliquée au décodage
  uniform mat3 uCam;         // couleurs de l'appareil (équilibrées) → sRGB linéaire
  float oetf(float x) { return x <= 0.0031308 ? 12.92 * x : 1.055 * pow(x, 1.0 / 2.4) - 0.055; }
  void main() {
    ivec2 p = ivec2(gl_FragCoord.xy) + ivec2(uOffset.xy);
    vec3 w = texelFetch(uWork, p, 0).xyz;
    vec3 v = w;
    if (uBypass == 0) {
      float yn = texelFetch(uY, p, 0).x - uYOff;
      v.x = yn + uDetail * (w.x - yn);
      v.yz = texelFetch(uC, p, 0).xy;
    }
    vec3 rgb = fromOpp(v);
    if (uRaw == 2) {
      // Sortie linéaire pour DNG : couleurs natives de l'appareil, sans balance des blancs.
      o = vec4(ivst3(rgb) / uMul, 1.0);
      return;
    }
    if (uRaw == 1) {
      rgb = clamp(ivst3(rgb), 0.0, 1.0);       // retour au linéaire ; saturation capteur = blanc
      rgb = max(uCam * rgb, 0.0) * uExpo;      // couleurs appareil → sRGB, exposition
      rgb = vec3(oetf(min(rgb.r, 1.0)), oetf(min(rgb.g, 1.0)), oetf(min(rgb.b, 1.0)));
    }
    o = vec4(clamp(rgb, 0.0, 1.0), 1.0);
  }`;

  /* -------------------------------------------------------- utilitaires */

  function compile(gl, vs, fs) {
    const mk = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const loc = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const u = gl.getActiveUniform(p, i);
      const name = u.name.replace(/\[0\]$/, '');
      loc[name] = gl.getUniformLocation(p, u.name);
    }
    return { p, loc };
  }

  const tick = () => new Promise((r) => setTimeout(r, 0));

  /* ------------------------------------------- lecture des pixels (CPU) */

  // Renvoie une fonction (x, y) -> [Y, C1, C2] dans l'espace de travail.
  function workReader(src) {
    const { data, width } = src;
    if (src.kind === 'rgb16') {
      const m = src.mul || [1, 1, 1];
      const k = (src.scale || 1) / 65535, z = src.black || 0;
      const sa = Math.sqrt(VST_A);
      const f = (v, mc) => Math.sqrt(Math.max((v * k - z) * mc + VST_A, 0)) - sa;
      return (x, y, out) => {
        const i = (y * width + x) * 3;
        const r = f(data[i], m[0]), g = f(data[i + 1], m[1]), b = f(data[i + 2], m[2]);
        out[0] = (r + g + b) / 3; out[1] = (r - b) * 0.5; out[2] = (r - 2 * g + b) * 0.25;
      };
    }
    return (x, y, out) => {
      const i = (y * width + x) * 4;
      const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
      out[0] = (r + g + b) / 3; out[1] = (r - b) * 0.5; out[2] = (r - 2 * g + b) * 0.25;
    };
  }

  /*
   * Profil de bruit : pour des pixels tirés au hasard, on calcule le résidu
   * "pixel − moyenne de ses 4 voisins" (le bruit domine ce résidu dans les
   * zones unies). On garde les zones les plus calmes de chaque niveau de
   * luminosité et on prend un écart-type robuste (MAD).
   */
  function estimateNoise(src, samples) {
    const W = src.width, H = src.height;
    const rd = workReader(src);
    const n = Math.min(samples || 400000, Math.max(1000, (W - 6) * (H - 6)));
    const bins = Array.from({ length: BINS }, () => []);
    const c = [0, 0, 0], a = [0, 0, 0], b = [0, 0, 0], d = [0, 0, 0], e = [0, 0, 0];
    const f = [0, 0, 0], g = [0, 0, 0], h = [0, 0, 0], k = [0, 0, 0];
    let seed = 12345;
    const rand = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
    for (let t = 0; t < n; t++) {
      const x = 3 + Math.floor(rand() * (W - 6)), y = 3 + Math.floor(rand() * (H - 6));
      rd(x, y, c); rd(x - 1, y, a); rd(x + 1, y, b); rd(x, y - 1, d); rd(x, y + 1, e);
      rd(x - 3, y, f); rd(x + 3, y, g); rd(x, y - 3, h); rd(x, y + 3, k);
      // activité locale (structure) mesurée à plus grande échelle
      const act = Math.abs(g[0] - f[0]) + Math.abs(k[0] - h[0]) + Math.abs(b[0] - a[0]) + Math.abs(e[0] - d[0]);
      const bin = Math.min(BINS - 1, Math.max(0, Math.floor(c[0] * BINS)));
      bins[bin].push([
        act,
        c[0] - (a[0] + b[0] + d[0] + e[0]) / 4,
        c[1] - (a[1] + b[1] + d[1] + e[1]) / 4,
        c[2] - (a[2] + b[2] + d[2] + e[2]) / 4,
      ]);
    }
    const sig = { y: new Array(BINS).fill(NaN), c1: new Array(BINS).fill(NaN), c2: new Array(BINS).fill(NaN), counts: [] };
    const mad = (arr) => { arr.sort((p, q) => p - q); return arr[Math.floor(arr.length / 2)] * 1.4826 / Math.sqrt(1.25); };
    for (let i = 0; i < BINS; i++) {
      const s = bins[i];
      sig.counts.push(s.length);
      if (s.length < 150) continue;
      s.sort((p, q) => p[0] - q[0]);
      const calm = s.slice(0, Math.max(100, Math.floor(s.length * 0.2)));
      sig.y[i] = mad(calm.map((v) => Math.abs(v[1])));
      sig.c1[i] = mad(calm.map((v) => Math.abs(v[2])));
      sig.c2[i] = mad(calm.map((v) => Math.abs(v[3])));
    }
    // Complète les niveaux vides par interpolation, et évite les valeurs nulles.
    for (const key of ['y', 'c1', 'c2']) {
      const arr = sig[key];
      const known = arr.map((v, i) => (isFinite(v) ? i : -1)).filter((i) => i >= 0);
      if (!known.length) { arr.fill(0.01); continue; }
      for (let i = 0; i < BINS; i++) {
        if (isFinite(arr[i])) continue;
        let lo = -1, hi = -1;
        for (const j of known) { if (j < i) lo = j; if (j > i && hi < 0) hi = j; }
        arr[i] = lo < 0 ? arr[hi] : hi < 0 ? arr[lo] : arr[lo] + (arr[hi] - arr[lo]) * (i - lo) / (hi - lo);
      }
      // léger lissage entre niveaux voisins
      const sm = arr.map((v, i) => (arr[Math.max(0, i - 1)] + 2 * v + arr[Math.min(BINS - 1, i + 1)]) / 4);
      for (let i = 0; i < BINS; i++) arr[i] = Math.max(sm[i], 1e-4);
    }
    return sig;
  }

  /* ------------------------------------------------------------- moteur */

  class DenoiseEngine {
    constructor() {
      this.canvas = document.createElement('canvas');
      this.canvas.width = this.canvas.height = 1;
      const gl = this.canvas.getContext('webgl2', { antialias: false, depth: false, stencil: false, premultipliedAlpha: false });
      this.gl = gl;
      this.supported = !!(gl && gl.getExtension('EXT_color_buffer_float'));
      if (!this.supported) return;
      this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      this.prog = {
        dec8: compile(gl, VS, FS_DECODE8),
        dec16: compile(gl, VS, FS_DECODE16),
        guide: compile(gl, VS, FS_GUIDE),
        nlm: compile(gl, VS, FS_NLM),
        atrous: compile(gl, VS, FS_ATROUS),
        atrousY: compile(gl, VS, FS_ATROUS_Y),
        fin: compile(gl, VS, FS_FINAL),
        rl: compile(gl, VS, FS_RL),
      };
      this.vao = gl.createVertexArray();
      this.size = TILE + 2 * OVERLAP;
      const S = this.size;
      const f32 = () => this._tex(S, S, gl.RGBA32F, gl.RGBA, gl.FLOAT);
      this.t = { work: f32(), guide: f32(), nlm: f32(), yB: f32(), cA: f32(), cB: f32() };
      this.t.out = this._tex(S, S, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
      this.t.outF = f32();
      this.fb = {};
      for (const k of Object.keys(this.t)) this.fb[k] = this._fbo(this.t[k]);
      this.src8 = null; this.src16 = null;
    }

    _tex(w, h, internal, format, type) {
      const gl = this.gl;
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texStorage2D(gl.TEXTURE_2D, 1, internal, w, h);
      return t;
    }

    _fbo(tex) {
      const gl = this.gl;
      const f = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return f;
    }

    _run(prog, target, w, h, tex, uni, band) {
      const gl = this.gl;
      gl.useProgram(prog.p);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb[target]);
      gl.viewport(0, 0, w, h);
      let unit = 0;
      for (const [name, t] of Object.entries(tex)) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.uniform1i(prog.loc[name], unit++);
      }
      gl.uniform2i(prog.loc.uSize, w, h);
      for (const [name, v] of Object.entries(uni || {})) {
        const l = prog.loc[name];
        if (!l) continue;
        if (Array.isArray(v) || v instanceof Float32Array) {
          if (name === 'uCam') gl.uniformMatrix3fv(l, true, v);          // matrice ligne par ligne
          else if (v.length === 3 && /^u(Offset|Mul)$/.test(name)) gl.uniform3fv(l, v);
          else if (v.length === 2 && /^u(Lin|Dir)$/.test(name)) gl.uniform2fv(l, v);
          else gl.uniform1fv(l, v);
        } else if (Number.isInteger(v) && /^u(Step|Bypass|Raw|Mode|Kind)$/.test(name)) gl.uniform1i(l, v);
        else gl.uniform1f(l, v);
      }
      gl.bindVertexArray(this.vao);
      if (band) {
        // NLM : on dessine par bandes pour ne pas déclencher le chien de garde du GPU.
        gl.enable(gl.SCISSOR_TEST);
        for (let y = 0; y < h; y += band) {
          gl.scissor(0, y, w, Math.min(band, h - y));
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          gl.flush();
        }
        gl.disable(gl.SCISSOR_TEST);
      } else {
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    }

    _upload(src, x0, y0, w, h) {
      const gl = this.gl;
      const S = this.size;
      gl.activeTexture(gl.TEXTURE0);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, src.width);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y0);
      if (src.kind === 'rgb16') {
        if (!this.src16) this.src16 = this._tex(S, S, gl.RGB16UI, gl.RGB_INTEGER, gl.UNSIGNED_SHORT);
        gl.bindTexture(gl.TEXTURE_2D, this.src16);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGB_INTEGER, gl.UNSIGNED_SHORT, src.data);
      } else {
        if (!this.src8) this.src8 = this._tex(S, S, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
        gl.bindTexture(gl.TEXTURE_2D, this.src8);
        const view = src.data instanceof Uint8Array ? src.data : new Uint8Array(src.data.buffer, src.data.byteOffset, src.data.length);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, view);
      }
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
      return src.kind === 'rgb16' ? this.src16 : this.src8;
    }

    /**
     * Traite une zone de l'image.
     * @param src     { kind: 'rgba8' | 'rgb16', data, width, height }
     * @param region  { x, y, w, h } (zone de sortie)
     * @param params  { luma 0..1, chroma 0..1, detail 0..1, exposure (RAW, linéaire), bypass }
     * @param noise   profil renvoyé par estimateNoise
     * @returns Uint8ClampedArray RGBA (region.w × region.h)
     */
    async process(src, region, params, noise, onProgress, isCancelled) {
      const gl = this.gl;
      const R = region;
      // linear : sortie flottante linéaire (export DNG), sinon image 8 bits affichable.
      const linear = !!params.linear && src.kind === 'rgb16';
      const out = linear ? new Float32Array(R.w * R.h * 4) : new Uint8ClampedArray(R.w * R.h * 4);
      const mul = src.mul || [1, 1, 1];
      const cam = src.cam || [1, 0, 0, 0, 1, 0, 0, 0, 1];
      // Défloutage : longueur du flou en pixels de la source traitée.
      const db = !params.bypass && params.deblur && params.deblur.iters > 0 ? params.deblur : null;
      let dbLen = 0;
      if (db) dbLen = db.kind === 'focus' ? Math.min(8, db.sigma * (db.scale || 1)) : Math.min(63, db.len * (db.scale || 1));
      const useDb = db && (db.kind === 'focus' ? dbLen >= 0.3 : dbLen >= 1.5);
      // marge supplémentaire : la déconvolution « voit » plus loin que le débruitage
      const ov = OVERLAP + (useDb ? Math.min(160, Math.ceil((db.kind === 'focus' ? 3 * dbLen : dbLen) * 3) + 16) : 0);
      const T = this.size - 2 * ov;
      const tiles = [];
      for (let ty = R.y; ty < R.y + R.h; ty += T)
        for (let tx = R.x; tx < R.x + R.w; tx += T)
          tiles.push([tx, ty, Math.min(T, R.x + R.w - tx), Math.min(T, R.y + R.h - ty)]);

      const raw = src.kind === 'rgb16' ? 1 : 0;
      const sigY = new Float32Array(noise.y), sigC1 = new Float32Array(noise.c1), sigC2 = new Float32Array(noise.c2);
      const lutU = { uSigY: sigY, uSigC1: sigC1, uSigC2: sigC2 };
      // Réglages utilisateur (0..1) → paramètres des filtres.
      const kY = 0.25 + 1.5 * params.luma;       // force NLM
      const kC = 0.5 + 5.5 * params.chroma;      // force couleur
      const detail = 0.35 * params.detail;       // part de luminance d'origine réinjectée
      const kL = 0.6 + 2.4 * params.luma;        // force du lissage grandes échelles

      for (let n = 0; n < tiles.length; n++) {
        if (isCancelled && isCancelled()) throw new Error('annulé');
        const [tx, ty, tw, th] = tiles[n];
        const x0 = Math.max(0, tx - ov), y0 = Math.max(0, ty - ov);
        const x1 = Math.min(src.width, tx + tw + ov), y1 = Math.min(src.height, ty + th + ov);
        const w = x1 - x0, h = y1 - y0;
        const srcTex = this._upload(src, x0, y0, w, h);
        this._run(raw ? this.prog.dec16 : this.prog.dec8, 'work', w, h, { uSrc: srcTex }, { uMul: mul, uLin: [src.scale || 1, src.black || 0] });
        if (!params.bypass) {
          this._run(this.prog.guide, 'guide', w, h, { uWork: this.t.work });
          this._run(this.prog.nlm, 'nlm', w, h, { uWork: this.t.work, uGuide: this.t.guide }, { uK: kY, ...lutU }, 64);
          // Luminance grandes échelles (pas de 2 puis 4 pixels), sur le résultat NLM.
          let yTex = 'nlm';
          for (const [step, decay] of [[2, 0.5], [4, 0.3]]) {
            const dst = yTex === 'nlm' ? 'yB' : 'nlm';
            this._run(this.prog.atrousY, dst, w, h, { uY: this.t[yTex] }, { uStep: step, uKl: kL, uDecay: decay, ...lutU });
            yTex = dst;
          }
          this._yTex = yTex;
          // Couleur : on part de la couleur d'origine (copiée de "work" via le premier niveau).
          let from = 'work', to = 'cA';
          for (let l = 0; l < LEVELS; l++) {
            const fromTex = from === 'work' ? this.t.work : this.t[from];
            // "work" stocke Y,C1,C2 : on décale la lecture pour le premier niveau.
            this._run(from === 'work' ? this._atrousFromWork() : this.prog.atrous, to, w, h,
              { uC: fromTex, uY: this.t[yTex] },
              { uStep: 1 << l, uKc: kC, uDecay: Math.pow(0.6, l), uEdge: 3.0, ...lutU });
            from = to; to = to === 'cA' ? 'cB' : 'cA';
          }
          this._chroma = from;
          this._yOff = 0;
          if (useDb) {
            // textures libres : guide, l'autre tampon de luminance, l'autre tampon de couleur
            const freeY = yTex === 'nlm' ? 'yB' : 'nlm';
            const freeC = from === 'cA' ? 'cB' : 'cA';
            this._yTex = this._deblur(w, h, yTex, ['guide', freeY, freeC], db, dbLen);
            this._yOff = RL_OFF;
          }
        }
        this._run(this.prog.fin, linear ? 'outF' : 'out', tw, th, {
          uWork: this.t.work, uY: params.bypass ? this.t.work : this.t[this._yTex], uC: params.bypass ? this.t.work : this.t[this._chroma],
        }, {
          uBypass: params.bypass ? 1 : 0, uRaw: linear ? 2 : raw, uDetail: detail, uExpo: params.exposure || 1,
          uYOff: params.bypass ? 0 : (this._yOff || 0),
          uOffset: [tx - x0, ty - y0, 0], uMul: mul, uCam: cam,
        });
        gl.pixelStorei(gl.PACK_ALIGNMENT, linear ? 4 : 1);
        gl.pixelStorei(gl.PACK_ROW_LENGTH, R.w);
        gl.readPixels(0, 0, tw, th, gl.RGBA, linear ? gl.FLOAT : gl.UNSIGNED_BYTE, out, ((ty - R.y) * R.w + (tx - R.x)) * 4);
        gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
        if (onProgress) onProgress((n + 1) / tiles.length);
        if (tiles.length > 1) await tick();
      }
      return out;
    }

    /* Richardson-Lucy : x ← x · K*( y / K(x) ). Renvoie le nom de la texture
       contenant la luminance défloutée (+ RL_OFF, pour rester positive). */
    _deblur(w, h, yName, [X, Rr, Tmp], db, len) {
      const t = this.t;
      const Y = t[yName];
      const run = (dst, tex, uni) => this._run(this.prog.rl, dst, w, h, tex, Object.assign({ uOff: RL_OFF }, uni), 128);
      run(X, { uYo: Y }, { uMode: 3 });
      const iters = Math.max(1, Math.round(db.iters));
      if (db.kind === 'focus') {
        const g = { uKind: 1, uLen: len };
        for (let i = 0; i < iters; i++) {
          run(Tmp, { uX: t[X] }, { ...g, uMode: 0, uDir: [1, 0] });
          run(Rr, { uX: t[Tmp], uYo: Y }, { ...g, uMode: 1, uDir: [0, 1] });
          run(Tmp, { uX: t[Rr] }, { ...g, uMode: 0, uDir: [1, 0] });
          // x et le résultat ne peuvent pas partager une texture : on alterne X ↔ Rr
          run(Rr, { uX: t[Tmp], uM: t[X] }, { ...g, uMode: 2, uDir: [0, 1] });
          [X, Rr] = [Rr, X];
        }
      } else {
        const a = db.angle * Math.PI / 180;
        const m = { uKind: 0, uLen: len, uDir: [Math.cos(a), -Math.sin(a)] }; // angle compté vers le haut
        for (let i = 0; i < iters; i++) {
          run(Rr, { uX: t[X], uYo: Y }, { ...m, uMode: 1 });
          run(Tmp, { uX: t[Rr], uM: t[X] }, { ...m, uMode: 2 });
          [X, Tmp] = [Tmp, X];
        }
      }
      return X;
    }

    // Premier niveau d'ondelettes : lit C1, C2 dans .yz de la texture "work".
    _atrousFromWork() {
      if (!this.prog.atrous0) {
        this.prog.atrous0 = compile(this.gl, VS, FS_ATROUS.replace(/texelFetch\(uC, (p|q), 0\)\.xy/g, 'texelFetch(uC, $1, 0).yz'));
      }
      return this.prog.atrous0;
    }
  }

  /* RAW : exposition automatique (comme dcraw : ~1 % des pixels saturés). */
  function autoExposure(src) {
    const { data, width, height } = src;
    const m = src.mul || [1, 1, 1];
    const n = width * height;
    const step = Math.max(1, Math.floor(n / 200000));
    const vals = [];
    for (let i = 0; i < n; i += step) {
      const j = i * 3;
      vals.push(Math.min(1, Math.max(data[j] * m[0], data[j + 1] * m[1], data[j + 2] * m[2]) / 65535));
    }
    vals.sort((a, b) => a - b);
    const p = vals[Math.floor(vals.length * 0.99)] || 1;
    return Math.min(32, Math.max(1, 1 / Math.max(p, 1e-4)));
  }

  root.Denoise = { DenoiseEngine, estimateNoise, autoExposure, TILE, OVERLAP };
})(typeof self !== 'undefined' ? self : this);

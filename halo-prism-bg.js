/*!
 * halo prism background — drop-in module
 * -------------------------------------------------------------
 * A real-time 3D glass prism (three.js) that refracts a white
 * light beam into a soft rainbow, steered by the mouse. Mounts a
 * fixed, full-viewport layer behind your page content.
 *
 * Usage:  <script type="module" src="/halo-prism-bg.js"></script>
 * Optional config (before the script):
 *   <script>window.HALO_PRISM = { zIndex: -1, desktop: { x: .66, y: .53 } }</script>
 *
 * Glass shading ported from vercel-labs/vgpu
 *   apps/docs/app/[lang]/(home)/components/prism-background
 *   MIT License, Copyright (c) Vercel, Inc.
 */

const THREE_URL = 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js';

const USER = (typeof window !== 'undefined' && window.HALO_PRISM) || {};
const CFG = {
  zIndex: USER.zIndex ?? -1,
  background: USER.background ?? '#151517',
  setPageBackground: USER.setPageBackground ?? true,
  intensity: USER.intensity ?? 1, // 0–1, dims the rainbow if it fights your text
  desktop: Object.assign({ x: 0.66, y: 0.53, size: 0.36, sizeH: 0.62 }, USER.desktop || {}),
  mobile: Object.assign({ x: 0.5, y: 0.7, size: 0.72, sizeH: 0.4, max: 400 }, USER.mobile || {}),
};

const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------------------------------------------------------- DOM */
const stage = document.createElement('div');
stage.id = 'halo-prism-bg';
stage.setAttribute('aria-hidden', 'true');
stage.style.cssText =
  `position:fixed;inset:0;z-index:${CFG.zIndex};pointer-events:none;overflow:hidden;` +
  `background:${CFG.background};opacity:0;` +
  (reduced ? '' : 'transition:opacity 1.6s ease .2s;');
const glCanvas = document.createElement('canvas');
const fxCanvas = document.createElement('canvas');
for (const c of [glCanvas, fxCanvas]) {
  c.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;';
  stage.appendChild(c);
}
fxCanvas.style.mixBlendMode = 'screen';
document.body.prepend(stage);
if (CFG.setPageBackground) document.documentElement.style.backgroundColor = CFG.background;

/* ----------------------------------------------------- spectrum */
const NL = 72;
const IOR = new Float32Array(NL);
const VIVID = [];
const CORE = [];
const WEIGHT = new Float32Array(NL);
(function buildSpectrum() {
  const raw = [];
  let sR = 0, sG = 0, sB = 0;
  for (let i = 0; i < NL; i++) {
    const l = 410 + ((695 - 410) * i) / (NL - 1);
    const um = l / 1000;
    IOR[i] = 1.2 + 0.1 / (um * um);
    let r, g, b;
    if (l < 440) { r = (440 - l) / 60; g = 0; b = 1; }
    else if (l < 490) { r = 0; g = (l - 440) / 50; b = 1; }
    else if (l < 510) { r = 0; g = 1; b = (510 - l) / 20; }
    else if (l < 580) { r = (l - 510) / 70; g = 1; b = 0; }
    else if (l < 645) { r = 1; g = (645 - l) / 65; b = 0; }
    else { r = 1; g = 0; b = 0; }
    let f = 1;
    if (l < 420) f = 0.3 + (0.7 * (l - 380)) / 40;
    else if (l > 660) f = 0.3 + (0.7 * (700 - l)) / 40;
    r *= f; g *= f; b *= f;
    raw.push([r, g, b]);
    sR += r; sG += g; sB += b;
    VIVID.push(`${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)}`);
  }
  for (let i = 0; i < NL; i++) {
    const wr = raw[i][0] / sR, wg = raw[i][1] / sG, wb = raw[i][2] / sB;
    const m = Math.max(wr, wg, wb, 1e-9);
    WEIGHT[i] = m;
    CORE.push(`${Math.round((wr / m) * 255)},${Math.round((wg / m) * 255)},${Math.round((wb / m) * 255)}`);
  }
})();

/* ------------------------------------------------------- layout */
let W = 1, H = 1, dpr = 1, ld = 1, mobile = false;
let S = 300, R = 1, cx = 0, cy = 0, FAR = 3000;
let V = [], N = []; // light-plane triangle (local, y down, centroid at 0,0)
const EDGES = [[0, 1], [1, 2], [2, 0]]; // 0 right face, 1 base, 2 left face

function computeLayout() {
  W = Math.max(1, window.innerWidth);
  H = Math.max(1, window.innerHeight);
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  mobile = W < 820;
  ld = mobile ? Math.min(dpr, 1.5) : dpr;
  if (!mobile) {
    S = Math.min(W * CFG.desktop.size, H * CFG.desktop.sizeH);
    cx = W * CFG.desktop.x; cy = H * CFG.desktop.y;
  } else {
    S = Math.min(W * CFG.mobile.size, H * CFG.mobile.sizeH, CFG.mobile.max);
    cx = W * CFG.mobile.x; cy = H * CFG.mobile.y;
  }
  R = S / Math.sqrt(3);
  FAR = 1.5 * Math.hypot(W, H);
  V = [[0, -R], [S / 2, R / 2], [-S / 2, R / 2]];
  N = EDGES.map(([a, b]) => {
    const dx = V[b][0] - V[a][0], dy = V[b][1] - V[a][1], l = Math.hypot(dx, dy);
    let nx = dy / l, ny = -dx / l;
    const mx = (V[a][0] + V[b][0]) / 2, my = (V[a][1] + V[b][1]) / 2;
    if (nx * mx + ny * my < 0) { nx = -nx; ny = -ny; }
    return [nx, ny];
  });
}

/* ----------------------------------------------------- optics */
let groups = new Map();

function hitEdge(px, py, dx, dy, skip) {
  let best = Infinity, bi = -1;
  for (let f = 0; f < 3; f++) {
    if (f === skip) continue;
    const a = V[EDGES[f][0]], b = V[EDGES[f][1]];
    const ex = b[0] - a[0], ey = b[1] - a[1];
    const den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-9) continue;
    const wx = a[0] - px, wy = a[1] - py;
    const t = (wx * ey - wy * ex) / den;
    const u = (wx * dy - wy * dx) / den;
    if (t > 1e-6 && u >= -1e-6 && u <= 1 + 1e-6 && t < best) { best = t; bi = f; }
  }
  return [best, bi];
}

function addSeg(key, inside, i, ax, ay, bx, by, e) {
  let g = groups.get(key);
  if (!g) { g = { key, inside, segs: [] }; groups.set(key, g); }
  g.segs.push({ i, ax, ay, bx, by, e });
}

function interact(i, px, py, dx, dy, face, inside, e, depth, key) {
  if (depth > 7) return;
  const n = IOR[i];
  const n1 = inside ? n : 1, n2 = inside ? 1 : n;
  let nx = N[face][0], ny = N[face][1];
  if (dx * nx + dy * ny > 0) { nx = -nx; ny = -ny; }
  const cosi = -(dx * nx + dy * ny);
  const eta = n1 / n2;
  const k = 1 - eta * eta * (1 - cosi * cosi);
  const rx = dx + 2 * cosi * nx, ry = dy + 2 * cosi * ny;
  if (k < 0) { // total internal reflection
    propagate(i, px, py, rx, ry, face, inside, e, depth + 1, key + 'R' + face);
    return;
  }
  const cost = Math.sqrt(k);
  const rs = ((n1 * cosi - n2 * cost) / (n1 * cosi + n2 * cost)) ** 2;
  const rp = ((n1 * cost - n2 * cosi) / (n1 * cost + n2 * cosi)) ** 2;
  const Fr = (rs + rp) / 2;
  const tx = eta * dx + (eta * cosi - cost) * nx;
  const ty = eta * dy + (eta * cosi - cost) * ny;
  const et = e * (1 - Fr), er = e * Fr;
  if (et > 0.08) propagate(i, px, py, tx, ty, face, !inside, et, depth + 1, key + 'T' + face);
  if (er > 0.12) propagate(i, px, py, rx, ry, face, inside, er, depth + 1, key + 'R' + face);
}

function propagate(i, px, py, dx, dy, face, inside, e, depth, key) {
  if (!inside) { addSeg(key, false, i, px, py, px + dx * FAR, py + dy * FAR, e); return; }
  const [t, f] = hitEdge(px, py, dx, dy, face);
  if (f < 0) return;
  const hx = px + dx * t, hy = py + dy * t;
  addSeg(key, true, i, px, py, hx, hy, e);
  interact(i, hx, hy, dx, dy, f, true, e, depth, key);
}

const beam = { sx: 0, sy: 0, ex: 0, ey: 0, dx: -1, dy: 0 };

function lampForIncidence(aimY, aimX) {
  const inc = aimY < 0.5 ? -35 + (60 + 35) * (aimY / 0.5) : 60 + 15 * ((aimY - 0.5) / 0.5);
  const a = (inc * Math.PI) / 180;
  const ix = -N[0][0], iy = -N[0][1];
  const dx = ix * Math.cos(a) - iy * Math.sin(a);
  const dy = ix * Math.sin(a) + iy * Math.cos(a);
  const u = 0.08 + 0.84 * aimX;
  const ex = V[0][0] + u * (V[1][0] - V[0][0]);
  const ey = V[0][1] + u * (V[1][1] - V[0][1]);
  beam.dx = dx; beam.dy = dy; beam.ex = ex; beam.ey = ey;
  beam.sx = ex - dx * FAR; beam.sy = ey - dy * FAR;
}

function trace() {
  groups = new Map();
  for (let i = 0; i < NL; i++) interact(i, beam.ex, beam.ey, beam.dx, beam.dy, 0, false, 1, 0, '');
}

/* ------------------------------------------- projection (plane→screen) */
let PV = null; // Float array of camera projView, or null for identity
function proj(x, y) {
  if (!PV) return [cx + x, cy + y];
  const X = x, Y = -y;
  const px = PV[0] * X + PV[4] * Y + PV[12];
  const py = PV[1] * X + PV[5] * Y + PV[13];
  const pw = PV[3] * X + PV[7] * Y + PV[15];
  return [((px / pw + 1) / 2) * W, ((1 - py / pw) / 2) * H];
}

/* ----------------------------------------------- light drawing */
const off = document.createElement('canvas');
const oc = off.getContext('2d');
const fc = fxCanvas.getContext('2d');
const filterOK = (() => {
  try { const t = document.createElement('canvas').getContext('2d'); t.filter = 'blur(2px)'; return t.filter === 'blur(2px)'; }
  catch { return false; }
})();
const small = [16, 6, 2].map((div) => ({ div, c: document.createElement('canvas') }));

const motes = Array.from({ length: 70 }, () => ({
  s: Math.random(), o: Math.random() * 2 - 1, r: 0.5 + Math.random() * 1.1,
  sp: 0.012 + Math.random() * 0.03, w: 0.8 + Math.random() * 2.6, ph: Math.random() * 6.283,
}));

function sizeLightCanvases() {
  const w = Math.round(W * ld), h = Math.round(H * ld);
  off.width = w; off.height = h;
  fxCanvas.width = w; fxCanvas.height = h;
  for (const s of small) { s.c.width = Math.max(1, Math.round(w / s.div)); s.c.height = Math.max(1, Math.round(h / s.div)); }
}

function drawGlint(face, hx, hy, a) {
  const A = proj(...V[EDGES[face][0]]), B = proj(...V[EDGES[face][1]]), P = proj(hx, hy);
  const g = oc.createRadialGradient(P[0], P[1], 0, P[0], P[1], 0.2 * S);
  g.addColorStop(0, `rgba(255,255,255,${a})`);
  g.addColorStop(1, 'rgba(255,255,255,0)');
  oc.strokeStyle = g; oc.lineWidth = 2;
  oc.beginPath(); oc.moveTo(A[0], A[1]); oc.lineTo(B[0], B[1]); oc.stroke();
  oc.fillStyle = `rgba(255,255,255,${Math.min(1, a)})`;
  oc.beginPath(); oc.arc(P[0], P[1], 1.3, 0, Math.PI * 2); oc.fill();
}

function drawLight(t) {
  oc.setTransform(1, 0, 0, 1, 0, 0);
  oc.globalCompositeOperation = 'source-over';
  oc.clearRect(0, 0, off.width, off.height);
  oc.setTransform(ld, 0, 0, ld, 0, 0);
  oc.globalCompositeOperation = 'lighter';
  oc.lineCap = 'round';
  oc.lineJoin = 'round';

  // incoming beam
  const s0 = proj(beam.sx, beam.sy), e0 = proj(beam.ex, beam.ey);
  const bw = mobile ? 0.8 : 1;
  oc.strokeStyle = 'rgba(255,255,255,0.3)'; oc.lineWidth = 12 * bw;
  oc.beginPath(); oc.moveTo(s0[0], s0[1]); oc.lineTo(e0[0], e0[1]); oc.stroke();
  oc.strokeStyle = 'rgba(255,255,255,1)'; oc.lineWidth = 4.5 * bw;
  oc.beginPath(); oc.moveTo(s0[0], s0[1]); oc.lineTo(e0[0], e0[1]); oc.stroke();

  // dust motes
  const L = Math.min(FAR, 0.9 * Math.max(W, H));
  const pxN = -beam.dy, pyN = beam.dx;
  for (const m of motes) {
    const dist = m.s * L;
    const spread = 4 + m.s * 42;
    const x = beam.ex - beam.dx * dist + pxN * m.o * spread;
    const y = beam.ey - beam.dy * dist + pyN * m.o * spread;
    const p = proj(x, y);
    const tw = reduced ? 0.7 : 0.5 + 0.5 * Math.sin(t * m.w + m.ph);
    oc.fillStyle = `rgba(255,255,255,${(0.3 + 0.7 * tw) * 0.75})`;
    oc.beginPath(); oc.arc(p[0], p[1], m.r, 0, Math.PI * 2); oc.fill();
  }

  // dispersed paths
  const faceHits = [null, null, null];
  for (const g of groups.values()) {
    const segs = g.segs;
    const P = segs.map((s) => [proj(s.ax, s.ay), proj(s.bx, s.by)]);
    // filled bands between neighbouring wavelengths
    for (let j = 0; j < segs.length - 1; j++) {
      const s1 = segs[j], s2 = segs[j + 1];
      if (s2.i !== s1.i + 1) continue;
      const e = (s1.e + s2.e) / 2;
      const a1 = P[j][0], b1 = P[j][1], a2 = P[j + 1][0], b2 = P[j + 1][1];
      const col = VIVID[s1.i];
      if (g.inside) {
        oc.fillStyle = `rgba(${col},${e * 0.5})`;
      } else {
        const al = e * 0.78;
        const gr = oc.createLinearGradient((a1[0] + a2[0]) / 2, (a1[1] + a2[1]) / 2, (b1[0] + b2[0]) / 2, (b1[1] + b2[1]) / 2);
        gr.addColorStop(0, `rgba(${col},${al})`);
        gr.addColorStop(0.3, `rgba(${col},${al * 0.75})`);
        gr.addColorStop(0.7, `rgba(${col},${al * 0.25})`);
        gr.addColorStop(1, `rgba(${col},0)`);
        oc.fillStyle = gr;
      }
      oc.beginPath();
      oc.moveTo(a1[0], a1[1]); oc.lineTo(b1[0], b1[1]); oc.lineTo(b2[0], b2[1]); oc.lineTo(a2[0], a2[1]);
      oc.closePath(); oc.fill();
    }
    // white-balanced core lines
    oc.lineWidth = g.inside ? 4 : 3.4;
    for (let j = 0; j < segs.length; j++) {
      const s = segs[j];
      oc.strokeStyle = `rgba(${CORE[s.i]},${Math.min(1, WEIGHT[s.i] * s.e * 2.2)})`;
      oc.beginPath(); oc.moveTo(P[j][0][0], P[j][0][1]); oc.lineTo(P[j][1][0], P[j][1][1]); oc.stroke();
    }
    // exit glints: where a path leaves the glass
    if (!g.inside && g.key.length > 2) {
      const face = +g.key[g.key.length - 1];
      let sx = 0, sy = 0, se = 0;
      for (const s of segs) { sx += s.ax * s.e; sy += s.ay * s.e; se += s.e; }
      if (se > 0) {
        const fh = faceHits[face] || (faceHits[face] = { x: 0, y: 0, e: 0 });
        fh.x += sx; fh.y += sy; fh.e += se;
      }
    }
  }
  drawGlint(0, beam.ex, beam.ey, 0.9);
  for (let f = 0; f < 3; f++) {
    const fh = faceHits[f];
    if (fh && fh.e > 0) drawGlint(f, fh.x / fh.e, fh.y / fh.e, Math.min(0.9, (fh.e / NL) * 1.2));
  }

  // soft bloom composite into #fx
  fc.setTransform(1, 0, 0, 1, 0, 0);
  fc.globalCompositeOperation = 'source-over';
  fc.globalAlpha = 1;
  fc.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
  fc.globalCompositeOperation = 'lighter';
  const passes = [[34, 0.6], [12, 0.9], [3.2, 1]];
  if (filterOK) {
    for (const [b, a] of passes) {
      fc.filter = `blur(${b * ld}px)`;
      fc.globalAlpha = a * CFG.intensity;
      fc.drawImage(off, 0, 0);
    }
    fc.filter = 'none';
  } else {
    passes.forEach(([, a], k) => {
      const s = small[k];
      const sc = s.c.getContext('2d');
      sc.clearRect(0, 0, s.c.width, s.c.height);
      sc.imageSmoothingEnabled = true;
      sc.drawImage(off, 0, 0, s.c.width, s.c.height);
      fc.imageSmoothingEnabled = true;
      fc.globalAlpha = a * CFG.intensity;
      fc.drawImage(s.c, 0, 0, fxCanvas.width, fxCanvas.height);
    });
  }
  fc.globalAlpha = 1;
}

function drawFallbackOutline() {
  fc.setTransform(ld, 0, 0, ld, 0, 0);
  fc.globalCompositeOperation = 'source-over';
  fc.strokeStyle = 'rgba(255,255,255,0.22)';
  fc.lineWidth = 1;
  fc.beginPath();
  V.forEach((v, k) => { const p = proj(v[0], v[1]); k ? fc.lineTo(p[0], p[1]) : fc.moveTo(p[0], p[1]); });
  fc.closePath(); fc.stroke();
}

/* ---------------------------------------------------- 3D glass */
const GLSL_COMMON = /* glsl */ `
uniform vec3 uPN[5];
uniform float uPD[5];
uniform float uIor;
uniform float uF0;
uniform float uRefl;

vec3 toLin(vec3 c){ return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
vec3 toSRGB(vec3 c){ c = max(c, 0.0); return mix(c * 12.92, 1.055 * pow(c, vec3(1.0/2.4)) - 0.055, step(0.0031308, c)); }

float exitDist(vec3 p, vec3 v, int skip, out int hit){
  float best = 1e9; hit = -1;
  for (int i = 0; i < 5; i++){
    if (i == skip) continue;
    float dn = dot(uPN[i], v);
    if (dn > 1e-5){
      float t = (uPD[i] - dot(uPN[i], p)) / dn;
      if (t < best){ best = t; hit = i; }
    }
  }
  return max(best, 0.0);
}
int nearestPlane(vec3 p){
  int b = 0; float bd = 1e9;
  for (int i = 0; i < 5; i++){
    float d = abs(dot(uPN[i], p) - uPD[i]);
    if (d < bd){ bd = d; b = i; }
  }
  return b;
}
vec3 panelL(vec3 d, vec3 c, vec2 size, float feather, vec3 col, float k){
  c = normalize(c);
  float cd = dot(d, c);
  if (cd <= 0.0) return vec3(0.0);
  vec3 up0 = abs(c.y) > 0.99 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
  vec3 r = normalize(cross(up0, c));
  vec3 u = cross(c, r);
  vec2 q = vec2(dot(d, r), dot(d, u)) / cd;
  vec2 e = abs(q) - size * 0.5;
  float sd = length(max(e, 0.0)) + min(max(e.x, e.y), 0.0);
  return col * k * (1.0 - smoothstep(-feather, feather, sd));
}
vec3 studio(vec3 d){
  float fl = smoothstep(0.0, -0.45, d.y);
  float back = smoothstep(0.0, -0.6, d.z);
  vec3 c = vec3(0.010);
  c = mix(c, vec3(0.004), back);
  c = mix(c, vec3(0.020), fl);
  c += panelL(d, vec3(-0.82, 0.08, 0.57), vec2(1.35, 1.1), 0.22, vec3(0.82, 0.84, 0.88), 0.011);
  c += panelL(d, vec3(0.0, -0.707, 0.707), vec2(0.38, 0.62), 0.18, vec3(1.0, 0.97, 0.91), 0.22);
  c += panelL(d, vec3(0.612, 0.354, 0.707), vec2(0.5, 0.16), 0.035, vec3(0.76, 0.88, 1.0), 20.0);
  c = c / (1.0 + c);
  c = pow(c, vec3(1.0 / 2.2));
  return toLin(c) * 2.3;
}
float schlick(float c){ return uF0 + (1.0 - uF0) * pow(1.0 - clamp(c, 0.0, 1.0), 5.0); }
`;

const GLASS_VERT = /* glsl */ `
varying vec3 vWP;
varying vec3 vN;
void main(){
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWP = wp.xyz;
  vN = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const BACK_FRAG = /* glsl */ `
${GLSL_COMMON}
varying vec3 vWP;
varying vec3 vN;
void main(){
  vec3 d = normalize(vWP - cameraPosition);
  vec3 p = vWP;
  int cur = nearestPlane(p);
  vec3 N = normalize(vN);
  vec4 outc = vec4(studio(d) * uRefl, 1.0);
  for (int b = 0; b < 3; b++){
    vec3 nIn = -N;
    vec3 tr = refract(d, nIn, uIor);
    if (dot(tr, tr) < 1e-6){
      d = reflect(d, nIn);
      int h; float t = exitDist(p, d, cur, h);
      if (h < 0) break;
      p += d * t; cur = h; N = uPN[h];
      outc = vec4(studio(d) * uRefl, 1.0);
      continue;
    }
    float F = schlick(abs(dot(tr, N)));
    vec3 r = reflect(d, nIn);
    int h2; float t2 = exitDist(p, r, cur, h2);
    vec3 e = r; float trans2 = 1.0;
    if (h2 >= 0){
      vec3 N2 = uPN[h2];
      vec3 o = refract(r, -N2, uIor);
      if (dot(o, o) > 1e-6){ e = o; trans2 = 1.0 - schlick(abs(dot(o, N2))); }
      else { e = reflect(r, -N2); trans2 = 0.5; }
    }
    outc = vec4(studio(e) * uRefl * trans2 * F, F);
    break;
  }
  gl_FragColor = outc;
}`;

const FRONT_FRAG = /* glsl */ `
${GLSL_COMMON}
uniform sampler2D uScene;
uniform mat4 uViewProj;
uniform vec3 uAbs;
varying vec3 vWP;
varying vec3 vN;
vec3 shoulder(vec3 c){
  vec3 x = max(c - 0.8, 0.0);
  return min(c, vec3(0.8)) + x / (1.0 + x / 0.2);
}
void main(){
  vec3 V = normalize(vWP - cameraPosition);
  vec3 N = normalize(vN);
  float facing = clamp(dot(-V, N), 0.0, 1.0);
  float F = schlick(facing);
  vec3 R = reflect(V, N);
  vec3 env = studio(R);
  vec3 refl = env * uRefl;
  vec3 T = refract(V, N, 1.0 / uIor);
  int hit; float t = exitDist(vWP, T, -1, hit);
  vec3 xp = vWP + T * t;
  vec4 clip = uViewProj * vec4(xp, 1.0);
  vec2 uv = clamp(clip.xy / clip.w * 0.5 + 0.5, vec2(0.001), vec2(0.999));
  vec3 bg = texture2D(uScene, uv).rgb;
  vec3 trans = bg * exp(-uAbs * t);
  float lum = dot(env, vec3(0.2126, 0.7152, 0.0722));
  float hl = smoothstep(0.5, 0.82, lum) * clamp(uRefl * 0.4, 0.0, 0.7) * (0.65 + 0.35 * pow(1.0 - facing, 1.5));
  vec3 col = trans * (1.0 - F) + refl * F + vec3(hl);
  gl_FragColor = vec4(toSRGB(shoulder(col)), 1.0);
}`;

const QUAD_VERT = /* glsl */ `
varying vec2 vUv;
void main(){ vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const BG_FRAG = /* glsl */ `
uniform sampler2D uLight;
uniform vec3 uBg;
varying vec2 vUv;
vec3 toLin(vec3 c){ return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
void main(){
  vec4 L = texture2D(uLight, vUv);
  vec3 s = 1.0 - (1.0 - uBg) * (1.0 - clamp(L.rgb * L.a, 0.0, 1.0));
  gl_FragColor = vec4(toLin(s), 1.0);
}`;

const COPY_FRAG = /* glsl */ `
uniform sampler2D uTex;
varying vec2 vUv;
vec3 toSRGB(vec3 c){ c = max(c, 0.0); return mix(c * 12.92, 1.055 * pow(c, vec3(1.0/2.4)) - 0.055, step(0.0031308, c)); }
void main(){ gl_FragColor = vec4(toSRGB(texture2D(uTex, vUv).rgb), 1.0); }`;

// Rounded triangular prism (vgpu prismMeshData port): apex up, centred, z in [-depth/2, depth/2]
function prismMeshData(side) {
  const depth = (side * 0.3) / 0.57;
  const r = (side * 0.008) / 0.57;
  const h = depth / 2 - r;
  const CS = 4, BS = 4, ES = 16;
  const inr = side / (2 * Math.sqrt(3)) - r;
  const Rc = 2 * inr;
  const P = [[0, Rc], [(-Rc * Math.sqrt(3)) / 2, -Rc / 2], [(Rc * Math.sqrt(3)) / 2, -Rc / 2]]; // CCW
  const en = [0, 1, 2].map((k) => {
    const a = P[k], b = P[(k + 1) % 3];
    const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy);
    return [dy / l, -dx / l];
  });
  const contour = [];
  for (let k = 0; k < 3; k++) {
    const prev = en[(k + 2) % 3], next = en[k];
    const a0 = Math.atan2(prev[1], prev[0]);
    let a1 = Math.atan2(next[1], next[0]);
    while (a1 < a0) a1 += Math.PI * 2;
    for (let s = 0; s <= CS; s++) {
      const a = a0 + ((a1 - a0) * s) / CS;
      contour.push({ q: P[k], n: [Math.cos(a), Math.sin(a)] });
    }
    const A = P[k], B = P[(k + 1) % 3];
    for (let s = 1; s < ES; s++) {
      const u = s / ES;
      contour.push({ q: [A[0] + (B[0] - A[0]) * u, A[1] + (B[1] - A[1]) * u], n: next });
    }
  }
  const M = contour.length;
  const rings = [];
  for (let b = 0; b <= BS; b++) rings.push([-Math.PI / 2 + ((Math.PI / 2) * b) / BS, -h]);
  for (let b = 0; b <= BS; b++) rings.push([((Math.PI / 2) * b) / BS, h]);

  const verts = [];
  const idx = [];
  for (const [th, zc] of rings) {
    const c = Math.cos(th), s = Math.sin(th);
    for (const { q, n } of contour) {
      verts.push(q[0] + r * c * n[0], q[1] + r * c * n[1], zc + r * s, c * n[0], c * n[1], s);
    }
  }
  for (let k = 0; k < rings.length - 1; k++) {
    for (let j = 0; j < M; j++) {
      const j1 = (j + 1) % M;
      const a = k * M + j, b = k * M + j1, c = (k + 1) * M + j1, d = (k + 1) * M + j;
      idx.push(a, b, c, a, c, d);
    }
  }
  for (const sgn of [1, -1]) {
    const base = verts.length / 6;
    verts.push(0, 0, (sgn * depth) / 2, 0, 0, sgn);
    for (const { q } of contour) verts.push(q[0], q[1], (sgn * depth) / 2, 0, 0, sgn);
    for (let j = 0; j < M; j++) {
      const j1 = (j + 1) % M;
      if (sgn > 0) idx.push(base, base + 1 + j, base + 1 + j1);
      else idx.push(base, base + 1 + j1, base + 1 + j);
    }
  }
  const planes = en.map((n) => ({ n: [n[0], n[1], 0], d: side / (2 * Math.sqrt(3)) }));
  planes.push({ n: [0, 0, 1], d: depth / 2 }, { n: [0, 0, -1], d: depth / 2 });
  return { interleaved: new Float32Array(verts), indices: new Uint16Array(idx), planes, depth };
}

let G = null; // 3D state

async function init3D() {
  let THREE;
  try { THREE = await import(THREE_URL); } catch { return null; }
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
  } catch { return null; }
  if (!renderer.capabilities.isWebGL2) { renderer.dispose(); return null; }
  renderer.autoClear = false;
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.setClearColor(new THREE.Color(CFG.background), 1);

  const quadGeo = new THREE.BufferGeometry();
  quadGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  const flatCam = new THREE.Camera();

  const bgc = new THREE.Color(CFG.background);
  const bgSRGB = new THREE.Vector3();
  { // CSS hex → sRGB triple, independent of three's colour management
    const hex = bgc.getHex(THREE.SRGBColorSpace);
    bgSRGB.set(((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255);
  }

  const lightU = { value: null };
  const bgMat = new THREE.ShaderMaterial({ vertexShader: QUAD_VERT, fragmentShader: BG_FRAG, uniforms: { uLight: lightU, uBg: { value: bgSRGB } }, depthTest: false, depthWrite: false });
  const rt = new THREE.WebGLRenderTarget(2, 2, { type: THREE.HalfFloatType, depthBuffer: true, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
  const copyMat = new THREE.ShaderMaterial({ vertexShader: QUAD_VERT, fragmentShader: COPY_FRAG, uniforms: { uTex: { value: rt.texture } }, depthTest: false, depthWrite: false });

  const mk = (m) => { const o = new THREE.Mesh(quadGeo, m); o.frustumCulled = false; const s = new THREE.Scene(); s.add(o); return s; };
  const bgScene = mk(bgMat);
  const copyScene = mk(copyMat);

  const ior = 1.645;
  const shared = {
    uPN: { value: Array.from({ length: 5 }, () => new THREE.Vector3()) },
    uPD: { value: new Float32Array(5) },
    uIor: { value: ior },
    uF0: { value: ((ior - 1) / (ior + 1)) ** 2 },
    uRefl: { value: 2.14 },
  };
  const backMat = new THREE.ShaderMaterial({
    vertexShader: GLASS_VERT, fragmentShader: BACK_FRAG, uniforms: { ...shared },
    side: THREE.BackSide, transparent: true, depthWrite: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
  });
  const frontMat = new THREE.ShaderMaterial({
    vertexShader: GLASS_VERT, fragmentShader: FRONT_FRAG,
    uniforms: { ...shared, uScene: { value: rt.texture }, uViewProj: { value: new THREE.Matrix4() }, uAbs: { value: new THREE.Vector3() } },
    side: THREE.FrontSide,
  });
  const backMesh = new THREE.Mesh(new THREE.BufferGeometry(), backMat);
  const frontMesh = new THREE.Mesh(backMesh.geometry, frontMat);
  backMesh.frustumCulled = frontMesh.frustumCulled = false;
  const backScene = new THREE.Scene(); backScene.add(backMesh);
  const frontScene = new THREE.Scene(); frontScene.add(frontMesh);

  const camera = new THREE.PerspectiveCamera(48, 1, 1, 10000);
  const viewProj = new THREE.Matrix4();

  glCanvas.addEventListener('webglcontextlost', (e) => e.preventDefault());

  return { THREE, renderer, rt, bgScene, copyScene, backScene, frontScene, backMesh, frontMesh, camera, viewProj, lightU, shared, frontMat, lightTex: null, side: 0 };
}

function resize3D() {
  const { THREE, renderer, rt, camera } = G;
  renderer.setPixelRatio(dpr);
  renderer.setSize(W, H, false);
  rt.setSize(Math.round(W * dpr), Math.round(H * dpr));
  // a fresh CanvasTexture after every resize (texture storage is immutable)
  if (G.lightTex) G.lightTex.dispose();
  G.lightTex = new THREE.CanvasTexture(fxCanvas);
  G.lightTex.colorSpace = THREE.NoColorSpace;
  G.lightTex.minFilter = THREE.LinearFilter;
  G.lightTex.generateMipmaps = false;
  G.lightU.value = G.lightTex;

  if (Math.abs(G.side - S) > 0.5) {
    G.side = S;
    const data = prismMeshData(S);
    const geo = new THREE.BufferGeometry();
    const ib = new THREE.InterleavedBuffer(data.interleaved, 6);
    geo.setAttribute('position', new THREE.InterleavedBufferAttribute(ib, 3, 0));
    geo.setAttribute('normal', new THREE.InterleavedBufferAttribute(ib, 3, 3));
    geo.setIndex(new THREE.BufferAttribute(data.indices, 1));
    G.backMesh.geometry.dispose();
    G.backMesh.geometry = geo;
    G.frontMesh.geometry = geo;
    data.planes.forEach((p, k) => { G.shared.uPN.value[k].set(...p.n); G.shared.uPD.value[k] = p.d; });
    G.frontMat.uniforms.uAbs.value.set(1, 1, 0.54).multiplyScalar(0.57 / S);
  }
  camera.aspect = W / H;
  camera.near = 10;
  camera.far = 20000;
  camera.setViewOffset(W, H, W / 2 - cx, H / 2 - cy, W, H);
}

const DEG = Math.PI / 180;
function updateCamera() {
  const { camera, viewProj } = G;
  const D = H / 2 / Math.tan(24 * DEG);
  const yaw = orbit.x * 3.5 * DEG, pitch = orbit.y * 3.5 * DEG;
  camera.position.set(D * Math.sin(yaw) * Math.cos(pitch), D * Math.sin(pitch), D * Math.cos(yaw) * Math.cos(pitch));
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  G.frontMat.uniforms.uViewProj.value.copy(viewProj);
  PV = viewProj.elements;
}

function render3D() {
  const { renderer, rt, camera } = G;
  G.lightTex.needsUpdate = true;
  renderer.setRenderTarget(rt);
  renderer.clear();
  renderer.render(G.bgScene, camera);
  renderer.render(G.backScene, camera);
  renderer.setRenderTarget(null);
  renderer.clear();
  renderer.render(G.copyScene, camera);
  renderer.render(G.frontScene, camera);
}

/* ------------------------------------------------- interaction */
const ptr = { x: 0.5, y: 0.5 };
let lastMove = -Infinity;
let ptrInside = false;
const aim = [0.5, 0.5]; // [height→incidence, width→entry]
const orbit = { x: 0, y: 0 };
const orbitT = { x: 0, y: 0 };

function setPtr(clientX, clientY) {
  ptr.x = Math.min(1, Math.max(0, clientX / W));
  ptr.y = Math.min(1, Math.max(0, clientY / H));
  lastMove = performance.now();
  ptrInside = true;
}
window.addEventListener('pointermove', (e) => { if (e.isPrimary) setPtr(e.clientX, e.clientY); }, { passive: true });
window.addEventListener('pointerdown', (e) => setPtr(e.clientX, e.clientY), { passive: true });
window.addEventListener('touchmove', (e) => { const t = e.touches[0]; if (t) setPtr(t.clientX, t.clientY); }, { passive: true });
document.documentElement.addEventListener('pointerleave', () => { ptrInside = false; });
window.addEventListener('blur', () => { ptrInside = false; });

function updateMotion(dt, now) {
  let tx = ptr.x, ty = ptr.y, orbitOn = !mobile && ptrInside;
  const idle = mobile || now - lastMove > 6000;
  if (!reduced && idle) {
    const a = ((now / 1000) * Math.PI * 2) / 18;
    tx = 0.5 + 0.34 * Math.cos(a);
    ty = 0.5 + 0.34 * Math.sin(a);
    orbitOn = !mobile;
  }
  if (orbitOn) { orbitT.x = tx * 2 - 1; orbitT.y = ty * 2 - 1; }
  else { orbitT.x = 0; orbitT.y = 0; }
  const kL = 1 - Math.pow(1 - 0.12, dt * 60);
  const kC = 1 - Math.pow(1 - 0.08, dt * 60);
  aim[0] += (ty - aim[0]) * kL;
  aim[1] += (tx - aim[1]) * kL;
  orbit.x += (orbitT.x - orbit.x) * kC;
  orbit.y += (orbitT.y - orbit.y) * kC;
  if (!reduced) for (const m of motes) { m.s -= m.sp * dt; if (m.s < 0) { m.s += 1; m.o = Math.random() * 2 - 1; } }
}

/* ------------------------------------------------------- loop */
function onResize() {
  computeLayout();
  sizeLightCanvases();
  if (G) resize3D();
  else { glCanvas.style.display = 'none'; }
}
let rz = 0;
window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(onResize, 60); });

let last = performance.now();
let shown = false;
function frame(now) {
  const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
  last = now;
  updateMotion(dt, now);
  if (G) updateCamera(); else PV = null;
  lampForIncidence(aim[0], aim[1]);
  trace();
  drawLight(now / 1000);
  if (G) render3D(); else drawFallbackOutline();
  if (!shown) { shown = true; stage.style.opacity = '1'; }
  requestAnimationFrame(frame);
}

(async function start() {
  computeLayout();
  G = await init3D();
  if (G) fxCanvas.style.display = 'none';
  onResize();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(onResize).catch(() => {});
  requestAnimationFrame(frame);
})();

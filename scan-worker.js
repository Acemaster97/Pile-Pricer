// Runs in the background so the camera stays smooth. Finds the card in a frame, straightens it,
// turns it into a fingerprint and looks up the closest match. No text reading, no internet needed.
'use strict';

/* ---------- 1. find the card's edges ---------- */
// returns up to 4 card-shaped outlines, best first: corners [top-left, top-right, bottom-right, bottom-left] as fractions of the picture
const CARD_RATIO = 63 / 88;
function findCards(img){
  const W = img.width, H = img.height, d = img.data, N = W * H;

  // edge strength per pixel, from whichever colour channel changes most (a teal sleeve on red wood has little brightness difference)
  const gx = new Float32Array(N), gy = new Float32Array(N), mag = new Float32Array(N);
  for (let y = 1; y < H-1; y++) for (let i = y*W+1, e = y*W+W-1; i < e; i++){
    for (let ch = 0; ch < 3; ch++){
      const p = i*4 + ch, u = p - W*4, l = p + W*4;
      const dx = d[u+4] + 2*d[p+4] + d[l+4] - d[u-4] - 2*d[p-4] - d[l-4];
      const dy = d[l-4] + 2*d[l] + d[l+4] - d[u-4] - 2*d[u] - d[u+4];
      const m = Math.hypot(dx, dy);
      if (m > mag[i]){ mag[i] = m; gx[i] = dx; gy[i] = dy; }
    }
  }
  const sorted = Float32Array.from(mag).sort();
  const thr = Math.max(28, sorted[Math.floor(N * 0.80)] * 0.8);

  // straight lines (Hough), separately for the near-vertical sides [0] and near-horizontal sides [1]
  const STEP = 1.5 * Math.PI/180, SPAN = 20, NA = SPAN*2 + 1, R = Math.ceil(Math.hypot(W, H)), NR = 2*R + 1;
  const acc = [new Float32Array(NA*NR), new Float32Array(NA*NR)], maps = [new Uint8Array(N), new Uint8Array(N)];
  const cos = [[],[]], sin = [[],[]];
  for (let f = 0; f < 2; f++) for (let a = 0; a < NA; a++){ const t = (a - SPAN)*STEP + f*Math.PI/2; cos[f][a] = Math.cos(t); sin[f][a] = Math.sin(t); }
  for (let y = 1; y < H-1; y++) for (let xx = 1; xx < W-1; xx++){
    const i = y*W + xx; if (mag[i] < thr) continue;
    const f = Math.abs(gx[i]) >= Math.abs(gy[i]) ? 0 : 1;
    let t = Math.atan2(gy[i], gx[i]) - f*Math.PI/2;
    t = ((t + Math.PI/2) % Math.PI + Math.PI) % Math.PI - Math.PI/2;
    const mid = Math.round(t / STEP) + SPAN;
    if (mid < -3 || mid > NA + 2) continue;
    maps[f][i] = 1;
    const w = Math.min(2, mag[i] / thr);
    for (let a = Math.max(0, mid-4); a <= Math.min(NA-1, mid+4); a++) acc[f][a*NR + Math.round(xx*cos[f][a] + y*sin[f][a]) + R] += w;
  }
  const lines = [[],[]];
  for (let f = 0; f < 2; f++){
    const A = acc[f], floor = (f ? W : H) * 0.16;
    for (let k = 0; k < 16; k++){
      let best = floor, at = -1;
      for (let i = 0; i < A.length; i++) if (A[i] > best){ best = A[i]; at = i; }
      if (at < 0) break;
      const a = Math.floor(at / NR), r = at % NR;
      lines[f].push({ c: cos[f][a], s: sin[f][a], r: r - R, a });
      for (let aa = Math.max(0, a-4); aa <= Math.min(NA-1, a+4); aa++) for (let rr = Math.max(0, r-3); rr <= Math.min(NR-1, r+3); rr++) A[aa*NR + rr] = 0;
    }
  }

  // every pair of verticals with every pair of horizontals: keep the ones shaped like a card with real edges on all four sides
  const cross = (p, q) => { const D = p.c*q.s - p.s*q.c; return [(p.r*q.s - q.r*p.s)/D, (p.c*q.r - q.c*p.r)/D]; };
  const dist = (p, q) => Math.hypot(p[0]-q[0], p[1]-q[1]);
  const support = (p, q, f) => {
    const n = 44, nx = f ? 0 : 1, ny = f ? 1 : 0; let hit = 0;
    for (let k = 0; k < n; k++){
      const t = 0.06 + 0.88*k/(n-1), px = Math.round(p[0] + (q[0]-p[0])*t), py = Math.round(p[1] + (q[1]-p[1])*t);
      for (let o = -1; o <= 1; o++){
        const X = px + o*nx, Y = py + o*ny;
        if (X >= 0 && Y >= 0 && X < W && Y < H && maps[f][Y*W+X]){ hit++; break; }
      }
    }
    return hit / n;
  };
  const found = [];
  const [V, Z] = lines;
  for (let i = 0; i < V.length; i++) for (let j = 0; j < V.length; j++){
    if (i === j || Math.abs(V[i].a - V[j].a) > 7) continue;
    for (let m = 0; m < Z.length; m++) for (let n = 0; n < Z.length; n++){
      if (m === n || Math.abs(Z[m].a - Z[n].a) > 7) continue;
      const tl = cross(V[i], Z[m]), tr = cross(V[j], Z[m]);
      if (tr[0] - tl[0] < W*0.28) continue;
      const bl = cross(V[i], Z[n]);
      if (bl[1] - tl[1] < H*0.28) continue;
      const br = cross(V[j], Z[n]), q = [tl, tr, br, bl];
      if (q.some(p => p[0] < -4 || p[1] < -4 || p[0] > W+4 || p[1] > H+4)) continue;
      const top = dist(tl,tr), bot = dist(bl,br), left = dist(tl,bl), right = dist(tr,br);
      const ratio = (top+bot)/(left+right), off = Math.abs(ratio/CARD_RATIO - 1);
      if (off > 0.13 || Math.min(top,bot)/Math.max(top,bot) < 0.8 || Math.min(left,right)/Math.max(left,right) < 0.8) continue;
      const cosA = Math.abs(((tr[0]-tl[0])*(bl[0]-tl[0]) + (tr[1]-tl[1])*(bl[1]-tl[1])) / (top*left));
      if (cosA > 0.2) continue;
      const sides = [support(tl,tr,1), support(bl,br,1), support(tl,bl,0), support(tr,br,0)];
      const low = Math.min(...sides); if (low < 0.45) continue;
      const area = (top+bot)*(left+right)/4/N;
      found.push({ q: q.map(p => [p[0]/W, p[1]/H]), score: (sides[0]+sides[1]+sides[2]+sides[3])/4 + 0.4*low + 0.5*area - 1.2*off - 0.5*cosA });
    }
  }
  found.sort((p, q) => q.score - p.score);
  const out = [];
  for (const h of found){
    if (out.some(o => o.q.every((p, k) => Math.hypot(p[0]-h.q[k][0], p[1]-h.q[k][1]) < 0.022))) continue;
    out.push(h); if (out.length === 4) break;
  }
  return out;
}

/* ---------- 2. fingerprint (same maths as tools/fingerprint.py) ---------- */
const GW = 16, GH = 22, SUB = 4;
// average colour of each cell of a 16 x 22 grid laid over the outline
function sampleGrid(img, quad, grow){
  const W = img.width, H = img.height, s = img.data;
  const cx = (quad[0][0]+quad[1][0]+quad[2][0]+quad[3][0])/4, cy = (quad[0][1]+quad[1][1]+quad[2][1]+quad[3][1])/4;
  const [[x0,y0],[x1,y1],[x2,y2],[x3,y3]] = quad.map(p => [(cx + (p[0]-cx)*grow)*W, (cy + (p[1]-cy)*grow)*H]);
  const dx1 = x1-x2, dx2 = x3-x2, dx3 = x0-x1+x2-x3, dy1 = y1-y2, dy2 = y3-y2, dy3 = y0-y1+y2-y3;
  const D = dx1*dy2 - dx2*dy1, g = (dx3*dy2 - dx2*dy3)/D, h = (dx1*dy3 - dx3*dy1)/D;
  const a = x1-x0+g*x1, b = x3-x0+h*x3, d = y1-y0+g*y1, e = y3-y0+h*y3;
  const out = new Float32Array(GW*GH*3), nx = GW*SUB, ny = GH*SUB, k = 1/(SUB*SUB);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++){
    const u = (i+0.5)/nx, v = (j+0.5)/ny, z = g*u + h*v + 1;
    const X = Math.max(0, Math.min(W-1.01, (a*u + b*v + x0)/z - 0.5)), Y = Math.max(0, Math.min(H-1.01, (d*u + e*v + y0)/z - 0.5));
    const ix = X|0, iy = Y|0, tx = X-ix, ty = Y-iy, n = (iy*W+ix)*4, m = n + W*4;
    const w0 = (1-tx)*(1-ty)*k, w1 = tx*(1-ty)*k, w2 = (1-tx)*ty*k, w3 = tx*ty*k;
    const o = ((j/SUB|0)*GW + (i/SUB|0))*3;
    for (let c = 0; c < 3; c++) out[o+c] += s[n+c]*w0 + s[n+4+c]*w1 + s[m+c]*w2 + s[m+4+c]*w3;
  }
  return out;
}
const turnGrid = g => { const o = new Float32Array(g.length), n = GW*GH; for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) o[i*3+c] = g[(n-1-i)*3+c]; return o; };

// a bare table or a blurred hand has little detail; a card always has some, in most of its area
function plain(g){
  let busy = 0;
  for (let y = 1; y < GH; y++) for (let x = 1; x < GW; x++){
    const i = (y*GW + x)*3, l = i - 3, u = i - GW*3;
    if (Math.abs(g[i]+g[i+1]+g[i+2]-g[l]-g[l+1]-g[l+2]) + Math.abs(g[i]+g[i+1]+g[i+2]-g[u]-g[u+1]-g[u+2]) > 24) busy++;
  }
  return busy < 70;
}

function features(g){
  const n = GW*GH, cn = n/4, f = new Float32Array(n + 2*cn), Y = new Float32Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++){ Y[i] = 0.299*g[i*3] + 0.587*g[i*3+1] + 0.114*g[i*3+2]; mean += Y[i]; }
  mean /= n;
  let v = 0; for (let i = 0; i < n; i++) v += (Y[i]-mean)**2;
  const std = Math.max(12, Math.sqrt(v/n)), clip = x => x < -3 ? -3 : x > 3 ? 3 : x;
  for (let i = 0; i < n; i++) f[i] = clip((Y[i]-mean)/std);
  for (let ch = 0; ch < 2; ch++){
    const c = new Float32Array(cn), src = ch ? 0 : 2; let m = 0;       // blue first, then red
    for (let i = 0; i < n; i++) c[((i/GW|0)>>1)*(GW>>1) + ((i%GW)>>1)] += (g[i*3+src] - Y[i])/4;
    for (let i = 0; i < cn; i++) m += c[i];
    m /= cn;
    for (let i = 0; i < cn; i++) f[n + ch*cn + i] = clip((c[i]-m)/std);
  }
  return f;
}

/* ---------- 3. look it up ---------- */
let DB = null;
const COARSE = 24, KEEP = 160;
function loadDB(buf){
  const hl = new DataView(buf).getUint32(0, true), h = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hl)));
  let p = 4 + hl;
  const mean = new Float32Array(buf, p, h.nin); p += h.nin*4;
  const proj = new Float32Array(buf, p, h.nin*h.dim); p += h.nin*h.dim*4;
  const look = new Uint32Array(buf, p, h.n); p += h.n*4;
  const vec = new Int8Array(buf, p, h.n*h.dim);
  // the first few numbers do most of the work: keep them together for a quick first pass
  const co = new Int8Array(h.n*COARSE), cn = new Float32Array(h.n), fn = new Float32Array(h.n);
  for (let i = 0; i < h.n; i++){
    let a = 0, s = 0;
    for (let k = 0; k < h.dim; k++){ const v = vec[i*h.dim+k]; s += v*v; if (k < COARSE){ co[i*COARSE+k] = v; a += v*v; } }
    cn[i] = 1/Math.sqrt(a || 1); fn[i] = 1/Math.sqrt(s || 1);
  }
  DB = { n:h.n, dim:h.dim, nin:h.nin, mean, proj, look, vec, co, cn, fn, score:new Float32Array(h.n) };
}
function project(grid){
  const f = features(grid), { nin, dim, mean, proj } = DB, q = new Float32Array(dim);
  for (let i = 0; i < nin; i++) f[i] -= mean[i];
  let s = 0;
  for (let k = 0; k < dim; k++){ let t = 0; for (let i = 0, o = k*nin; i < nin; i++) t += f[i]*proj[o+i]; q[k] = t; s += t*t; }
  s = 1/Math.sqrt(s || 1); for (let k = 0; k < dim; k++) q[k] *= s;
  return q;
}
function fine(q, i){ const { dim, vec, fn } = DB; let t = 0; for (let k = 0, o = i*dim; k < dim; k++) t += q[k]*vec[o+k]; return t*fn[i]; }
// closest cards: [{row, look, s}], best first
function lookup(q, want = 12){
  const { n, co, cn, score } = DB;
  let qn = 0; for (let k = 0; k < COARSE; k++) qn += q[k]*q[k]; qn = 1/Math.sqrt(qn || 1);
  const c = new Float32Array(COARSE); for (let k = 0; k < COARSE; k++) c[k] = q[k]*qn;
  const hist = new Uint32Array(201);
  for (let i = 0, o = 0; i < n; i++, o += COARSE){
    let t = 0;
    for (let k = 0; k < COARSE; k += 4) t += c[k]*co[o+k] + c[k+1]*co[o+k+1] + c[k+2]*co[o+k+2] + c[k+3]*co[o+k+3];
    t *= cn[i]; score[i] = t; hist[((t+1)*100)|0]++;
  }
  let cut = 200, sum = 0; while (cut > 0 && (sum += hist[cut]) < KEEP) cut--;
  const thr = cut/100 - 1, top = [];
  for (let i = 0; i < n; i++) if (score[i] >= thr) top.push({ row:i, look:DB.look[i], s:fine(q, i) });
  top.sort((a, b) => b.s - a.s);
  return top.slice(0, want);
}

/* ---------- 4. one camera frame ---------- */
const SURE = 0.82, GROWS = [1, 1.05, 0.95];
let guide = null;
// expect = the row already on screen: when it is still there, a direct comparison is enough and takes no time
function scan(img, expect){
  const cards = findCards(img), quads = cards.map(c => c.q);
  let best = null;
  if (expect != null && expect >= 0) for (const q of quads.slice(0, 2)) for (const grow of GROWS){
    const g = sampleGrid(img, q, grow);
    for (const t of [g, turnGrid(g)]){ const s = fine(project(t), expect); if (s > 0.74) return { quad:q, same:true, s }; }
  }
  const tryQuad = (q, grows) => {
    for (const grow of grows){
      const g = sampleGrid(img, q, grow);
      if (plain(g)) continue;
      for (const t of [g, turnGrid(g)]){
        const hits = lookup(project(t));
        if (hits.length && (!best || hits[0].s > best.hits[0].s)) best = { quad:q, hits };
      }
      if (best && best.hits[0].s > SURE) return true;
    }
    return false;
  };
  for (const q of quads) if (tryQuad(q, GROWS)) break;
  if (guide && (!best || best.hits[0].s < 0.7)) { tryQuad(guide, [1, 0.94]); if (best && best.quad === guide) best.guess = true; }
  return { quad: quads[0] || null, best };
}

if (typeof self !== 'undefined' && typeof importScripts === 'function') self.onmessage = e => {
  const m = e.data;
  try{
    if (m.type === 'load'){ loadDB(m.buf); self.postMessage({ type:'ready', n:DB.n }); }
    if (m.type === 'guide') guide = m.quad;
    if (m.type === 'frame'){
      const t = performance.now(), r = scan({ width:m.w, height:m.h, data:new Uint8ClampedArray(m.buf) }, m.expect);
      self.postMessage({ type:'result', id:m.id, r, ms:performance.now() - t });
    }
  }catch(err){ self.postMessage({ type:'error', id:m.id, message:String(err && err.message || err) }); }
};
if (typeof module !== 'undefined') module.exports = { findCards, plain, sampleGrid, turnGrid, features, project, lookup, loadDB, scan, setGuide:q => { guide = q; }, db:() => DB };

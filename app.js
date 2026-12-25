'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const store = {
  get(k, d){ try{ const v = localStorage.getItem('pp-' + k); return v == null ? d : JSON.parse(v); }catch{ return d; } },
  set(k, v){ try{ localStorage.setItem('pp-' + k, JSON.stringify(v)); }catch{} }
};
const money = c => c >= 100000 ? '$' + Math.round(c/100).toLocaleString('en-US') : '$' + (c/100).toFixed(2);
const tier = c => c >= 1000 ? 'hot' : c >= 100 ? 'mid' : '';

/* ---------- card data: downloaded once, then only what changed ---------- */
let C = null, P = null, lookStart = null, rows = null, ver = null, worker = null, ready = false;

async function part(cache, name, tag, onBytes){
  const url = `data/${name}?v=${tag}`, had = cache && await cache.match(url);
  if (had){ const b = await had.arrayBuffer(); onBytes(b.byteLength); return b; }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Couldn't download the card data (${r.status}).`);
  const rd = r.body.getReader(), bits = []; let n = 0;
  for (;;){ const { done, value } = await rd.read(); if (done) break; bits.push(value); n += value.length; onBytes(value.length); }
  const out = new Uint8Array(n); let o = 0; for (const b of bits){ out.set(b, o); o += b.length; }
  if (cache){
    for (const k of await cache.keys()) if (k.url.includes(`data/${name}?`)) await cache.delete(k);
    await cache.put(url, new Response(out)).catch(() => {});
  }
  return out.buffer;
}

async function loadData(){
  $('go').hidden = true; $('load').hidden = false;
  try{
    try{ const r = await fetch('data/version.json', { cache:'no-store' }); if (!r.ok) throw 0; ver = await r.json(); store.set('ver', ver); }
    catch{ ver = store.get('ver', null); }
    if (!ver) throw new Error('The card data isn\'t there yet. GitHub is still building it, or this phone is offline.');
    const cache = 'caches' in window ? await caches.open('pp-data').catch(() => null) : null;
    let got = 0;
    $('smsg').textContent = 'Getting card data. The first time takes a little while.';
    const tick = n => { got += n; $('load').firstElementChild.style.width = Math.min(100, got/ver.bytes*100) + '%'; };
    const [cj, fb, pb] = await Promise.all([part(cache, 'cards.json', ver.cards, tick), part(cache, 'fingerprints.bin', ver.fingerprints, tick), part(cache, 'prices.bin', ver.prices, tick)]);
    C = JSON.parse(new TextDecoder().decode(cj)); P = new Uint32Array(pb);
    const n = C.name.length; lookStart = [];
    for (let i = 0; i < n; i++) if (!i || C.look[i] !== C.look[i-1]) lookStart[C.look[i]] = i;   // printings that look alike sit together, likeliest first
    lookStart.push(n);
    await new Promise((res, rej) => {
      worker = new Worker('scan-worker.js');
      worker.onmessage = e => { if (e.data.type === 'ready') res(); else if (e.data.type === 'error') rej(new Error(e.data.message)); };
      worker.onerror = () => rej(new Error('The scanner couldn\'t start. Close the app and open it again.'));
      worker.postMessage({ type:'load', buf:fb }, [fb]);
    });
    worker.onmessage = onWorker;
    refreshPrices();
    ready = true; $('type').disabled = false; $('load').hidden = true;
    $('go').hidden = false; $('go').textContent = 'Start scanning';
    $('smsg').textContent = 'Lay a card under the camera. That\'s it.';
    $('fresh').textContent = `Prices from ${new Date(ver.date + 'T12:00').toLocaleDateString(undefined, { month:'long', day:'numeric', year:'numeric' })}, ${ver.count.toLocaleString()} printings.`;
  }catch(e){
    $('load').hidden = true; $('smsg').textContent = e.message || String(e);
    $('go').hidden = false; $('go').textContent = 'Try again';
  }
}

/* ---------- prices ---------- */
const nameOf = i => C.names[C.name[i]];
const setOf = i => C.sets[C.set[i]][1];
const pic = (id, size) => `https://cards.scryfall.io/${size}/front/${id[0]}/${id[1]}/${id}.jpg`;
// price in cents of one printing; 0 = Scryfall has none
const priceOf = (i, foil) => foil ? P[i*2+1] : (P[i*2] || P[i*2+1]);
const lookRows = look => { const out = []; for (let i = lookStart[look]; i < C.look.length && C.look[i] === look; i++) out.push(i); return out; };
// low and high over every printing the camera can't tell apart
function spread(looks, foil){
  const all = [].concat(...looks.map(lookRows)), col = foil ? 1 : 0;
  let use = all.filter(i => P[i*2+col]);
  if (!use.length) use = all;
  const ps = use.map(i => priceOf(i, foil)).filter(Boolean);
  return { lo: ps.length ? Math.min(...ps) : 0, hi: ps.length ? Math.max(...ps) : 0, n: use.length };
}
// likeliest printing of these looks; when going through foils, the likeliest one that comes in foil
const bestRow = (looks, foil) => (foil && [].concat(...looks.map(lookRows)).find(i => P[i*2+1])) || lookStart[looks[0]];
function rowOf(id){ if (!rows){ rows = new Map(); C.id.forEach((v, i) => rows.set(v, i)); } return rows.get(id); }
function refreshPrices(){
  if (store.get('looksTag', '') !== ver.cards){ for (const e of list){ const i = rowOf(e.id); if (i != null) e.looks = [C.look[i]]; } store.set('looksTag', ver.cards); }
  for (const e of list){ const i = rowOf(e.id); if (i == null) continue; e.p = priceOf(i, e.foil); const s = spread(e.looks, e.foil); e.lo = s.lo; e.hi = s.hi; e.n = s.n; }
  save(); draw();
}

/* ---------- the running list ---------- */
let list = store.get('list', []), undo = [], sortTop = store.get('sortTop', false), shown = 60, last = null, foilMode = false, saveT = 0;
function save(){ clearTimeout(saveT); saveT = setTimeout(() => store.set('list', list), 250); }
addEventListener('pagehide', () => store.set('list', list));

function makeEntry(i, looks, foil){
  foil = !!P[i*2+1] && (foil || !C.nonfoil[i]);        // no foil price = it doesn't come in foil
  const s = spread(looks, foil);
  return { id:C.id[i], name:nameOf(i), set:setOf(i), code:C.sets[C.set[i]][0], cn:C.cn[i], year:C.year[i], foil, looks, p:priceOf(i, foil), lo:s.lo, hi:s.hi, n:s.n, qty:1, t:Date.now() };
}
function add(entry){
  const same = list.find(e => e.id === entry.id && e.foil === entry.foil);
  if (same){ same.qty += entry.qty; same.t = Date.now(); list.splice(list.indexOf(same), 1); list.unshift(same); entry = same; }
  else list.unshift(entry);
  undo.push(entry); if (undo.length > 200) undo.shift();
  last = entry; save(); draw(); showNow(true);
  return entry;
}
function drop(e, n = 1){ e.qty -= n; if (e.qty <= 0){ const k = list.indexOf(e); if (k >= 0) list.splice(k, 1); undo = undo.filter(u => u !== e); if (last === e) last = null; } }

const rangeText = e => !e.p && !e.hi ? 'Scryfall has no price for this one'
  : e.n < 2 || e.lo === e.hi ? (e.n < 2 ? 'The only printing with this look' : `${e.n} printings look like this, all ${money(e.lo)}`)
  : `Could be ${money(e.lo)} to ${money(e.hi)} across ${e.n} look-alikes`;
const where = e => `${e.set}${e.year ? ' ' + e.year : ''}, #${e.cn}${e.foil ? ', foil' : ''}`;

function showNow(stamp){
  $('hit').hidden = !last; $('hint').hidden = !!last; $('hint').classList.remove('err');
  if (!last) return;
  const b = $('price');
  b.className = 'sticker ' + tier(last.p); b.textContent = last.p ? money(last.p) : 'No price';
  if (stamp){ void b.offsetWidth; b.classList.add('stamp'); }
  $('nname').textContent = last.name + (last.qty > 1 ? ` ×${last.qty}` : '');
  $('nrange').textContent = rangeText(last); $('nset').textContent = 'Best guess: ' + where(last) + (foilMode && !last.foil ? ' (no foil price listed)' : '');
  $('foil').setAttribute('aria-pressed', String(foilMode));
}
function draw(){
  let sum = 0, n = 0; for (const e of list){ sum += e.p*e.qty; n += e.qty; }
  $('sum').textContent = money(sum); $('count').textContent = n === 1 ? '1 card' : n.toLocaleString() + ' cards';
  $('clear').disabled = !list.length; $('empty').hidden = !!list.length;
  $('s-new').setAttribute('aria-pressed', String(!sortTop)); $('s-top').setAttribute('aria-pressed', String(sortTop));
  const v = sortTop ? [...list].sort((a, b) => b.p - a.p) : list;
  $('list').innerHTML = v.slice(0, shown).map(e => `<li><button data-k="${list.indexOf(e)}"><img src="${pic(e.id, 'small')}" alt="" loading="lazy"><span class="t"><b>${esc(e.name)}${e.qty > 1 ? ' ×' + e.qty : ''}</b><span>${esc(where(e))}</span></span><span class="p ${tier(e.p)}">${e.p ? money(e.p) : 'No price'}</span></button></li>`).join('');
  $('more').hidden = v.length <= shown;
}
$('more').onclick = () => { shown += 200; draw(); };
$('s-new').onclick = () => { sortTop = false; store.set('sortTop', false); draw(); };
$('s-top').onclick = () => { sortTop = true; store.set('sortTop', true); draw(); };
$('list').onclick = e => { const b = e.target.closest('button[data-k]'); if (b) openCard(list[+b.dataset.k]); };
$('undo').onclick = () => { const e = undo.pop(); if (!e) return; drop(e); last = undo[undo.length-1] || null; save(); draw(); showNow(); };
$('plus').onclick = () => { if (last) add({ ...last, qty:1 }); };
$('foil').onclick = () => {            // stays on, for going through a stack of foils
  foilMode = !foilMode;
  if (last && ready && last.foil !== foilMode){
    const i = rowOf(last.id);        // stay on this printing if it comes that way, else the likeliest look-alike that does
    if (i != null) setPrinting(last, P[i*2 + (foilMode ? 1 : 0)] ? i : bestRow(last.looks, foilMode), foilMode, 1);
  }
  showNow();
};
$('price').onclick = () => openCard(last);
$('fix').onclick = () => openFix(last);
$('type').onclick = () => openFix(null);
$('clear').onclick = () => {
  const n = list.reduce((s, e) => s + e.qty, 0);
  $('sheet').innerHTML = `<h2>Clear ${n === 1 ? '1 card' : n + ' cards'}?</h2><p class="sub">This empties the list and sets the total back to zero. You can't get it back.</p><div class="acts"><button id="cno">Keep list</button><button id="cyes" style="background:var(--hot);border-color:var(--hot)">Clear list</button></div>`;
  $('cno').onclick = () => $('dlg').close();
  $('cyes').onclick = () => { list = []; undo = []; last = null; save(); draw(); showNow(); $('dlg').close(); };
  $('dlg').showModal();
};

/* ---------- card sheet: fix the printing, the foil, the count or the card ---------- */
$('dlg').addEventListener('click', e => { if (e.target === $('dlg')) $('dlg').close(); });
// change n copies of an entry to another printing (merges with a matching line)
function setPrinting(e, i, foil, n = e.qty, looks){
  if (i == null) return e;
  const made = makeEntry(i, looks || (e.looks && e.looks.includes(C.look[i]) ? e.looks : [C.look[i]]), foil), at = list.indexOf(e);
  made.qty = Math.min(n, e.qty); made.t = e.t;
  const same = list.find(x => x !== e && x.id === made.id && x.foil === made.foil), wasLast = last === e;
  let to = made;
  if (same){ same.qty += made.qty; to = same; } else list.splice(Math.max(0, at), 0, made);
  let left = made.qty; for (let k = undo.length - 1; k >= 0 && left; k--) if (undo[k] === e){ undo[k] = to; left--; }
  drop(e, n);
  if (wasLast) last = to;
  save(); draw(); showNow();
  return to;
}
function printRow(i, foil, cur){
  const p = priceOf(i, foil && !!P[i*2+1]);
  return `<li><button data-i="${i}" ${cur ? 'aria-current="true"' : ''}><span>${esc(setOf(i))}<small>${C.year[i] || ''} #${esc(C.cn[i])}</small></span><span class="p ${tier(p)}">${p ? money(p) : 'No price'}</span></button></li>`;
}
function openCard(e){
  if (!e) return;
  const i = ready ? rowOf(e.id) : null;
  let html = `<header><img src="${pic(e.id, 'normal')}" alt="${esc(e.name)}"><div style="flex:1"><h2>${esc(e.name)}</h2><div class="sub">${esc(where(e))}</div>
   <div class="qty"><button id="q-" aria-label="One fewer">−</button><output>${e.qty}</output><button id="q+" aria-label="One more">+</button><span class="p ${tier(e.p)}" style="margin-left:auto">${e.p ? money(e.p) : 'No price'}</span></div>
   <div class="acts" style="margin:0"><button id="qf" aria-pressed="${e.foil}" ${i != null && P[i*2+1] ? '' : 'disabled'}>Foil</button><button id="qx">Remove</button></div></div></header>`;
  if (i != null){
    const alike = [].concat(...(e.looks || [C.look[i]]).map(lookRows)), others = [];
    const seen = new Set(alike); if (!seen.has(i)){ alike.unshift(i); seen.add(i); }
    for (let k = 0; k < C.name.length; k++) if (C.name[k] === C.name[i] && !seen.has(k)) others.push(k);
    html += `<h3>Which printing is it?</h3><p class="sub" style="margin:0 0 6px">These look like your card. Check the set symbol, or the number at the bottom.</p><ul class="opts">${alike.map(k => printRow(k, e.foil, k === i)).join('')}</ul>`;
    if (others.length) html += `<h3>Printings with different art or frame</h3><ul class="opts">${others.slice(0, 80).map(k => printRow(k, e.foil)).join('')}</ul>`;
  }
  $('sheet').innerHTML = html;
  const again = x => { save(); draw(); showNow(); if (x && list.includes(x)) openCard(x); else $('dlg').close(); };
  $('q-').onclick = () => { drop(e); again(e); };
  $('q+').onclick = () => { e.qty++; undo.push(e); again(e); };
  $('qx').onclick = () => { drop(e, e.qty); again(null); };
  $('qf').onclick = () => { if (i != null) again(setPrinting(e, i, !e.foil)); };
  $('sheet').onclick = ev => { const b = ev.target.closest('[data-i]'); if (b){ setPrinting(e, +b.dataset.i, e.foil); $('dlg').close(); } };
  if (!$('dlg').open) $('dlg').showModal();
  $('dlg').scrollTop = 0;
}

// the ordinary, newest printing of a name
function usual(nameId){
  let best = -1;
  for (let i = 0; i < C.name.length; i++) if (C.name[i] === nameId && (best < 0 || C.odd[i] < C.odd[best] || (C.odd[i] === C.odd[best] && C.year[i] > C.year[best]))) best = i;
  return best;
}
let lower = null, guesses = [];
const plain = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, '');
function openFix(e){
  const alt = e ? guesses.filter(g => nameOf(lookStart[g]) !== e.name).slice(0, 4) : [];
  $('sheet').innerHTML = `<h2>${e ? 'Which card is it?' : 'Add a card by name'}</h2>${alt.length && last === e ? `<h3>Other close matches</h3><ul class="opts">${alt.map(g => printRow2(lookStart[g])).join('')}</ul><h3>Or type its name</h3>` : ''}
   <input type="search" id="q" placeholder="Card name" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Card name"><ul class="opts" id="ql"></ul>`;
  lower = lower || C.names.map(plain);
  $('q').oninput = () => {
    const t = plain($('q').value).trim(); let hit = [];
    if (t.length > 1){ for (let k = 0; k < lower.length; k++){ const at = lower[k].indexOf(t); if (at >= 0) hit.push([at ? 1 : 0, lower[k].length, k]); } hit.sort((a, b) => a[0]-b[0] || a[1]-b[1]); }
    $('ql').innerHTML = hit.slice(0, 8).map(h => printRow2(usual(h[2]))).join('') || (t.length > 1 ? '<li class="sub" style="padding:10px 4px">No card with that name.</li>' : '');
  };
  $('sheet').onclick = ev => {
    const b = ev.target.closest('[data-i]'); if (!b) return;
    const i = +b.dataset.i;
    if (e && list.includes(e)) setPrinting(e, i, foilMode, 1, [C.look[i]]); else add(makeEntry(i, [C.look[i]], foilMode));
    $('dlg').close();
  };
  $('dlg').showModal(); if (!alt.length) $('q').focus();
}
function printRow2(i){ const p = priceOf(i, foilMode && !!P[i*2+1]); return `<li><button data-i="${i}"><span>${esc(nameOf(i))}<small>${esc(setOf(i))}</small></span><span class="p ${tier(p)}">${p ? money(p) : 'No price'}</span></button></li>`; }

/* ---------- camera ---------- */
let stream = null, running = false, lock = null, torchOn = false, audio = null, soundOn = store.get('sound', true);
function beep(n){
  if (navigator.vibrate) navigator.vibrate(n > 1 ? [30, 60, 30] : 30);
  if (!soundOn || !audio) return;
  for (let k = 0; k < n; k++){
    const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + k*0.12;
    o.frequency.value = 1050; g.gain.setValueAtTime(0.16, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
    o.connect(g).connect(audio.destination); o.start(t); o.stop(t + 0.09);
  }
}
async function openCamera(deviceId){
  const video = { width:{ ideal:1280 }, height:{ ideal:720 }, frameRate:{ ideal:30 } };
  if (deviceId) video.deviceId = { exact:deviceId }; else video.facingMode = { ideal:'environment' };
  try{ stream = await navigator.mediaDevices.getUserMedia({ video, audio:false }); }
  catch(e){ if (!deviceId || e.name === 'NotAllowedError') throw e; store.set('cam', null); return openCamera(null); }
  $('video').srcObject = stream; await $('video').play();
}
async function backCameras(){
  const all = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter(d => d.kind === 'videoinput');
  const back = all.filter(d => !/front|user/i.test(d.label));
  return (back.length ? back : all).sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric:true }));
}
const closeCamera = () => { if (stream) stream.getTracks().forEach(t => t.stop()); stream = null; $('video').srcObject = null; torchOn = false; $('torch').textContent = 'Light'; };
async function start(){
  if (running) return;
  if (!navigator.mediaDevices){ $('smsg').textContent = 'This browser can\'t use the camera here. Open the https:// address in Chrome.'; return; }
  try{
    $('smsg').textContent = 'Starting the camera…';
    if (!audio && window.AudioContext) audio = new AudioContext();
    if (audio) audio.resume();
    await openCamera(store.get('cam', null));
    let cams = await backCameras();
    if (!store.get('cam', null)){           // phones often hand over the ultra-wide lens; the main one is sharper
      const main = cams.find(c => /camera2 0\b/.test(c.label)), cur = stream.getVideoTracks()[0].getSettings().deviceId;
      if (main && main.deviceId !== cur){ closeCamera(); await openCamera(main.deviceId); }
    }
    const track = stream.getVideoTracks()[0], caps = track.getCapabilities ? track.getCapabilities() : {};
    if (caps.focusMode && caps.focusMode.includes('continuous')) track.applyConstraints({ advanced:[{ focusMode:'continuous' }] }).catch(() => {});
    $('torch').hidden = !caps.torch; $('camsw').hidden = cams.length < 2;
    $('start').hidden = true; $('tools').hidden = false; $('guide').hidden = false;
    if (!last){ $('hint').textContent = 'Ready. Lay the first card inside the dashed frame, with all four edges showing.'; $('hint').classList.remove('err'); }
    running = true; present = null; pend = null; busy = false; keepAwake(); step();
  }catch(e){
    closeCamera();
    $('smsg').textContent = e.name === 'NotAllowedError' ? 'The camera is blocked. Allow it for this site in Chrome\'s settings, then try again.' : e.name === 'NotFoundError' ? 'No camera found on this device.' : e.message || String(e);
  }
}
function stop(){
  running = false; closeCamera(); outline(null); if (lock){ lock.release().catch(() => {}); lock = null; }
  $('start').hidden = false; $('tools').hidden = true; $('guide').hidden = true; $('go').textContent = 'Keep scanning'; $('smsg').textContent = 'Paused. Your list is saved.';
}
async function keepAwake(){ try{ lock = await navigator.wakeLock.request('screen'); }catch{} }
$('go').onclick = () => ready ? start() : loadData();
$('stop').onclick = stop;
let resume = false;
document.addEventListener('visibilitychange', () => { if (document.hidden){ resume = running; if (running) stop(); } else if (resume){ resume = false; start(); } });
$('torch').onclick = async () => { const t = stream && stream.getVideoTracks()[0]; if (!t) return; torchOn = !torchOn; try{ await t.applyConstraints({ advanced:[{ torch:torchOn }] }); }catch{ torchOn = false; } $('torch').textContent = torchOn ? 'Light off' : 'Light'; };
$('camsw').onclick = async () => {
  const cams = await backCameras(), cur = stream && stream.getVideoTracks()[0].getSettings().deviceId, next = cams[(cams.findIndex(c => c.deviceId === cur) + 1) % cams.length];
  if (!next) return; store.set('cam', next.deviceId); running = false; closeCamera(); await start();
};
const soundLabel = () => { $('sound').textContent = soundOn ? 'Sound on' : 'Sound off'; };
$('sound').onclick = () => { soundOn = !soundOn; store.set('sound', soundOn); soundLabel(); };

/* ---------- hands-free scanning ---------- */
const cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently:true });
let busy = false, frame = 0, present = null, pend = null, thumb = null, guideKey = '', sent = 0;
// present = the card lying there now: { row, name, seen, ref, quad, gone }

// the card was out of sight long enough, with real movement, that the next one is a different card even if it has the same name
const swapped = now => present.gone > 2 && now - present.seen >= 280;

function step(){
  if (!running) return;
  const v = $('video');
  if (busy && performance.now() - sent > 4000) busy = false;
  if (!busy && v.videoWidth){
    const box = $('cam').getBoundingClientRect(), ar = box.width/box.height;
    let sw = v.videoWidth, sh = v.videoHeight; if (sw/sh > ar) sw = sh*ar; else sh = sw/ar;
    const W = 240, H = Math.round(W/ar);
    if (cv.width !== W || cv.height !== H){ cv.width = W; cv.height = H; }
    cx.imageSmoothingQuality = 'medium';
    cx.drawImage(v, (v.videoWidth-sw)/2, (v.videoHeight-sh)/2, sw, sh, 0, 0, W, H);
    const im = cx.getImageData(0, 0, W, H);
    if (guideKey !== W + 'x' + H){
      guideKey = W + 'x' + H; const g = $('guide').getBoundingClientRect(), f = (a, b) => [(a-box.left)/box.width, (b-box.top)/box.height];
      worker.postMessage({ type:'guide', quad:[f(g.left, g.top), f(g.right, g.top), f(g.right, g.bottom), f(g.left, g.bottom)] });
    }
    // tiny version of the picture, to notice when something moved
    const t = new Float32Array(192); for (let y = 0; y < 16; y++) for (let x = 0; x < 12; x++){ const p = (((y+0.5)*H/16|0)*W + ((x+0.5)*W/12|0))*4; t[y*12+x] = (im.data[p] + im.data[p+1] + im.data[p+2])/3; }
    thumb = t; busy = true; sent = performance.now();
    worker.postMessage({ type:'frame', id:++frame, w:W, h:H, buf:im.data.buffer, expect: present && !swapped(sent) ? present.row : -1 }, [im.data.buffer]);
  }
  requestAnimationFrame(step);
}
function outline(q, hit){ $('outline').firstElementChild.setAttribute('points', q ? q.map(p => (p[0]*100).toFixed(1) + ',' + (p[1]*100).toFixed(1)).join(' ') : ''); $('outline').classList.toggle('hit', !!hit); $('guide').style.opacity = q ? 0 : 1; }
const change = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i]-b[i]); return s/a.length; };

function onWorker(e){
  const m = e.data;
  if (m.type === 'error'){ busy = false; return; }
  if (m.type !== 'result' || m.id !== frame) return;
  busy = false; if (!running) return;
  const now = performance.now(), r = m.r;
  if (r.same && present){ present.seen = now; present.gone = 0; present.ref = thumb; present.quad = r.quad; pend = null; outline(r.quad, true); return; }
  // glare can hide a card's picture but its outline stays put; a hand or a lifted card breaks the outline too
  if (present && change(thumb, present.ref) > 14 && !(r.quad && present.quad && r.quad.every((p, k) => Math.hypot(p[0]-present.quad[k][0], p[1]-present.quad[k][1]) < 0.05))) present.gone++;
  const b = r.best;
  if (!b){ pend = null; outline(r.quad); return; }
  const top = b.hits[0], id = C.name[lookStart[top.look]], rival = b.hits.find(h => C.name[lookStart[h.look]] !== id), gap = top.s - (rival ? rival.s : 0);
  const okay = top.s >= (b.guess ? 0.74 : 0.68) && gap >= 0.08, strong = top.s >= 0.82 && gap >= 0.14 && !b.guess;
  outline(b.guess && !okay ? r.quad : b.quad, okay);
  if (!okay){ pend = null; return; }
  if (present && present.name === id){                                         // same card: only a new copy if it really was swapped
    if (!swapped(now)){ present.seen = now; present.gone = 0; present.ref = thumb; present.row = top.row; present.quad = b.quad; return; }
  }
  if (!strong && !(pend && pend.name === id)){ pend = { name:id }; return; }   // shaky match: wait for a second frame to agree
  pend = null;
  const again = !!(present && present.name === id);
  present = { row:top.row, name:id, seen:now, ref:thumb, quad:b.quad, gone:0 };
  // same card in another frame that matched almost as well: count its prices in the range too
  const looks = [...new Set(b.hits.filter(h => C.name[lookStart[h.look]] === id && top.s - h.s < 0.05).map(h => h.look))];
  guesses = [...new Set(b.hits.map(h => h.look))];
  add(makeEntry(bestRow(looks, foilMode), looks, foilMode));
  beep(again ? 2 : 1);
}

soundLabel(); draw(); showNow(); loadData();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

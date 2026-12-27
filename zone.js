/* Oukcé: a play zone anywhere in France, built on the phone from the department files (france/out) and the IGN drive-time zones.
   KZ.build(opts) gives the same data as the game.json of Patelin (communes, packets, agglomerations, landmarks…), plus `live`
   (the origin of the map units, its extent, the department outlines for the tints) and the drive times from home.
   The rules are those of quiz3/prep.py, written for any zone. Runs in the page and in node (tests). */
(function (root) {
'use strict';
const W = 262144, Q = 4;
const DIRS = ["à l'est", 'au nord-est', 'au nord', 'au nord-ouest', "à l'ouest", 'au sud-ouest', 'au sud', 'au sud-est'];
const direction = (fx, fy, tx, ty) => DIRS[Math.floor((((Math.atan2(-(ty - fy), tx - fx) * 180 / Math.PI) % 360 + 360 + 22.5) % 360) / 45)];
const de = n => n.startsWith('Le ') ? 'du ' + n.slice(3) : n.startsWith('Les ') ? 'des ' + n.slice(4) : /^[AEÉÈÊIÎOÔUYH]/.test(n) ? "d'" + n : 'de ' + n;
const lvl = p => p >= 5000 ? 1 : p >= 2000 ? 2 : p >= 1000 ? 3 : p >= 500 ? 4 : 5;
const px = (lon, lat) => { const la = Math.max(-85, Math.min(85, lat)) * Math.PI / 180; return [(lon + 180) / 360 * W, (1 - Math.asinh(Math.tan(la)) / Math.PI) / 2 * W]; };
const kmPerUnit = y => 40075.017 * Math.cos(Math.atan(Math.sinh(Math.PI * (1 - 2 * y / W)))) / W;
const depOf = code => code.startsWith('97') ? code.slice(0, 3) : code.slice(0, 2);
function rng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

/* rings of a commune: [[x0,y0,dx,dy,...]] at 1/Q unit -> arrays of absolute points (world units) */
function ringsAbs(enc) { return enc.map(f => { const out = []; let x = f[0], y = f[1]; out.push([x, y]); for (let k = 2; k < f.length; k += 2) { x += f[k]; y += f[k + 1]; out.push([x, y]); } return out; }); }
function pathOf(rings, ox, oy) { // SVG path in game units, quarters kept as decimals
  let d = '';
  for (const r of rings) {
    let px0 = r[0][0], py0 = r[0][1];
    d += 'M' + +((px0 / Q - ox).toFixed(2)) + ' ' + +((py0 / Q - oy).toFixed(2));
    for (let k = 1; k < r.length; k++) { const [x, y] = r[k]; d += 'l' + +((x - px0) / Q).toFixed(2) + ' ' + +((y - py0) / Q).toFixed(2); px0 = x; py0 = y; }
    d += 'z';
  }
  return d;
}
/* outline of a set of communes: the borders they share are identical (simplified together), so an edge that
   appears in both directions is inside; what is left, chained, is the outline */
function outline(ringLists, ox, oy) {
  const edges = new Map(), key = (a, b) => a[0] + ',' + a[1] + '>' + b[0] + ',' + b[1];
  for (const rings of ringLists) for (const r of rings) for (let k = 0; k < r.length; k++) {
    const a = r[k], b = r[(k + 1) % r.length]; if (a[0] === b[0] && a[1] === b[1]) continue;
    const back = key(b, a); if (edges.has(back)) edges.delete(back); else edges.set(key(a, b), [a, b]);
  }
  const from = new Map(); for (const [k, e] of edges) { const s = e[0][0] + ',' + e[0][1]; if (!from.has(s)) from.set(s, []); from.get(s).push(k); }
  const used = new Set(), out = [];
  for (const [k0, e0] of edges) {
    if (used.has(k0)) continue;
    const ring = [e0[0]]; let k = k0, e = e0, n = 0;
    while (k && !used.has(k) && n++ < 1e6) {
      used.add(k); ring.push(e[1]);
      const nx = (from.get(e[1][0] + ',' + e[1][1]) || []).find(x => !used.has(x)); k = nx; e = nx && edges.get(nx);
    }
    if (ring.length > 3) out.push(ring.slice(0, -1));
  }
  return { rings: out, d: pathOf(out, ox, oy) };
}
/* the territory: the outline of every commune within the zone's longest drive time (small ones too: no spots), and the zone's own.
   Holes smaller than 60 km² (a commune just beyond the limit, a lake) go. ringLists in 1/Q world units; KM km per unit */
function terrOf(ringLists, ox, oy, KM) {
  const o = outline(ringLists, ox, oy).rings; if (!o.length) return '';
  return pathOf(landOf(o, KM), ox, oy);
}
function landOf(o, KM) {   // the outer rings, and the big holes
  const area = r => { let s = 0; for (let k = 0; k < r.length; k++) { const a = r[k], b = r[(k + 1) % r.length]; s += a[0] * b[1] - b[0] * a[1]; } return Math.abs(s / 2); }, u = (KM / Q) ** 2;
  return o.filter((r, k) => {
    let depth = 0; const [x, y] = r[0];
    for (let j = 0; j < o.length; j++) if (j !== k && inPoly(x, y, [o[j]])) depth++;
    return depth % 2 === 0 || area(r) * u > 60;   // an outer ring, or a big hole
  });
}
/* for a zone made before the territory existed: the drive times already known, the department files */
async function territory(o) {
  const T = await o.getTimes(o.home); if (!T || !T.m || !Array.isArray(T.deps)) return null;
  const L = o.G.live, tmax = Math.max(...o.rings.map(r => r[0])), own = new Set(o.G.communes.filter(c => !c.om).map(c => c.c)), lists = [];
  for (const d of T.deps) { const dd = await o.loadDep(d); for (const r of dd.c) if (own.has(r[0]) || (T.m[r[0]] != null && T.m[r[0]] <= tmax)) { lists.push(ringsAbs(dd.s[r[0]])); own.delete(r[0]); } }
  if (own.size && o.loadChefShapes) try { const SH = await o.loadChefShapes(); for (const c of own) if (SH[c]) lists.push(ringsAbs(SH[c].s)); } catch (e) {}
  return terrOf(lists, L.ox, L.oy, o.G.kmu);
}
function inPoly(x, y, poly) { // poly: [[x,y],...] world units, even-odd over rings
  let c = false;
  for (const r of poly) for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i], [xj, yj] = r[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
}
/* capacity k-means (prep.py `cluster`): groups of at most `cap` nearby communes */
function cluster(ids, P, cap = 8, seed = 7) {
  const n = ids.length, k = Math.ceil(n / cap);
  if (k <= 1) return [ids.slice()];
  const X = ids.map(i => [P[i].x, P[i].y]), r = rng(seed); let best = null;
  for (let trial = 0; trial < 8; trial++) {
    // the same groups as before 27/12, some twenty times quicker (a whole region froze the phone): distances kept from one turn to the next, no sort in a sort
    const cx = new Float64Array(k), cy = new Float64Array(k), near = new Float64Array(n).fill(Infinity); let m0 = 1;
    [cx[0], cy[0]] = X[Math.floor(r() * n)];
    while (m0 < k) {
      let s = 0; for (let p = 0; p < n; p++) { const d = (X[p][0] - cx[m0 - 1]) ** 2 + (X[p][1] - cy[m0 - 1]) ** 2; if (d < near[p]) near[p] = d; s += near[p]; }
      let t = r() * s, q = 0; while (q < n - 1 && (t -= near[q]) > 0) q++; [cx[m0], cy[m0]] = X[q]; m0++;
    }
    let lab = new Int32Array(n); const D = new Float64Array(n * k), gap = new Float64Array(n), moved = new Uint8Array(k).fill(1);
    for (let it = 0; it < 20; it++) {
      for (let j = 0; j < k; j++) if (moved[j]) for (let p = 0; p < n; p++) { const x = X[p][0] - cx[j], y = X[p][1] - cy[j]; D[p * k + j] = Math.sqrt(x * x + y * y); }
      // each commune by how much it would lose with its second choice, then the nearest group that has room
      for (let p = 0; p < n; p++) { let u = Infinity, v = Infinity; for (let j = p * k, e = j + k; j < e; j++) { const d = D[j]; if (d < u) { v = u; u = d; } else if (d < v) v = d; } gap[p] = v - u; }
      const order = [...Array(n).keys()].sort((a, b) => gap[b] - gap[a]), load = new Int32Array(k), sx = new Float64Array(k), sy = new Float64Array(k);
      for (const p of order) { let c = 0, m = Infinity; for (let j = 0, o = p * k; j < k; j++) if (load[j] < cap && D[o + j] < m) { m = D[o + j]; c = j; } lab[p] = c; load[c]++; }
      for (let p = 0; p < n; p++) { sx[lab[p]] += X[p][0]; sy[lab[p]] += X[p][1]; }
      let still = true; for (let j = 0; j < k; j++) { moved[j] = 0; if (load[j]) { const x = sx[j] / load[j], y = sy[j] / load[j]; if (x !== cx[j] || y !== cy[j]) { cx[j] = x; cy[j] = y; moved[j] = 1; still = false; } } }
      if (still) break;
    }
    const cen = [...cx].map((x, j) => [x, cy[j]]);
    const cost = X.reduce((a, p, q) => a + Math.hypot(p[0] - cen[lab[q]][0], p[1] - cen[lab[q]][1]), 0);
    if (!best || cost < best[0]) best = [cost, lab.slice()];
  }
  const groups = [];
  for (let c = 0; c < k; c++) { const g = ids.filter((_, q) => best[1][q] === c); if (g.length) groups.push(g); }
  return groups;
}

/* the drive times from home: IGN isochrones every 10 minutes up to `max`, a commune takes the middle of its band */
async function homeTimes(lon, lat, fetchIso, max = 180, onStep) {
  const steps = []; for (let m = 10; m <= max; m += 10) steps.push(m);
  const polys = new Array(steps.length), bb = new Array(steps.length), queue = steps.map((m, k) => k).reverse(); let done = 0;
  async function worker() {   // the biggest zones first: they take the server the longest
    while (queue.length) {
      const k = queue.shift(), g = await fetchIso(lon, lat, steps[k] * 60);
      const rings = g.type === 'Polygon' ? g.coordinates : g.coordinates.flat();
      polys[k] = rings.map(r => r.map(([a, b]) => px(a, b)));
      bb[k] = polys[k].flat().reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [1e9, 1e9, -1e9, -1e9]);
      if (onStep) onStep(++done, steps.length);
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  const L = steps.length - 1, box = bb[L], far = polys[L];
  const inK = (x, y, k) => x >= bb[k][0] && x <= bb[k][2] && y >= bb[k][1] && y <= bb[k][3] && inPoly(x, y, polys[k]);
  // the zones are nested: outside the biggest, no time; else the smallest that holds the point, by halves
  return { box, far, minutes(x, y) { if (!inK(x, y, L)) return null; let lo = 0, hi = L; while (lo < hi) { const m = (lo + hi) >> 1; if (inK(x, y, m)) hi = m; else lo = m + 1; } return Math.max(1, steps[lo] - 5); } };
}

/* opts: {home: insee, index, loadDep: d => Promise<dep json>, fetchIso: (lon,lat,seconds) => Promise<geometry>,
          rings: [[minutes, minimum population], ...], onStep,
          chefTiers: {p: prefectures, g: sub-prefectures bigger than their prefecture, s: all sub-prefectures} each '240'…'480' minutes or 'max'
            (all of France, the overseas départements too), with loadChefs, loadChefShapes, loadDepOutlines, chefTimes(home, points);
          deps: whole départements in place of the rings, with min, their smallest population; home may then be '' (no drive time), and needT refuses a home too far away;
          list: an exact list of communes in place of the rings, one string of codes end to end for each group,
          add, del: communes added or removed by hand} */
const OVER = { '971': 'en Guadeloupe', '972': 'en Martinique', '973': 'en Guyane', '974': 'à La Réunion', '976': 'à Mayotte' };
async function build(opts) {
  let rings = opts.rings || [[60, 0], [120, 2000], [180, 10000]];
  const maxMin = Math.max(...rings.map(r => r[0])), listed = opts.list ? new Map() : null;
  if (listed) opts.list.forEach((s, k) => codesOf(s).forEach(c => { if (!listed.has(c)) listed.set(c, k + 1); }));
  const say = opts.onStep || (() => {}), DS = opts.deps ? new Set(opts.deps) : null, min = opts.min || 0;
  if (DS) rings = [[180, 0]];
  const deps = {}; const getDep = async d => deps[d] || (deps[d] = await opts.loadDep(d));
  // no home: the biggest commune of the départements chosen stands for it, for the scale and the order of the groups; never shown
  let hd, hrow, big = null;
  if (DS) { let nb = 0; await Promise.all([...DS].map(d => getDep(d).then(() => say('communes', ++nb / DS.size * .6)))); for (const d of DS) for (const r of deps[d].c) if (!big || r[2] > big[2]) big = r; }
  if (DS && !opts.home) { hrow = big; hd = deps[depOf(big[0])]; } else { hd = await getDep(depOf(opts.home)); hrow = hd.c.find(r => r[0] === opts.home); }
  if (!hrow) throw new Error('commune inconnue : ' + opts.home);
  const [hx, hy] = [hrow[3], hrow[4]];
  const hlon = hx / W * 360 - 180, hlat = Math.atan(Math.sinh(Math.PI * (1 - 2 * hy / W))) * 180 / Math.PI;
  // drive times from home: kept per commune of departure (on the phone, and shared between players when signed in),
  // else computed from 18 IGN zones up to 3 h, once
  // a neighbouring country has its own ids (index.json, p2). ab: the zone goes over the border; else it keeps to the country of home
  const cty = new Map(opts.index.deps.map(d => [d.d, d.p2 || ''])), here = cty.get(hd.d) || '', side = d => opts.ab || (cty.get(d) || '') === here;
  const KM = kmPerUnit(hy), pad = 40 / KM, known = new Set(opts.index.deps.map(d => d.d)), noT = !!DS && !opts.home;
  if (DS && !noT && [...DS].some(d => (cty.get(d) || '') !== here)) opts = { ...opts, ab: 1 };
  let T = noT ? { v: 1, max: 180, deps: [], m: {} } : null;
  if (opts.quick) {
    // a first zone in a few seconds, to play while the drive times are computed: home and its biggest neighbours in a straight line
    // (minutes estimated at 1.3 per km, never kept nor shared)
    const R = opts.quick.km || 35, n = opts.quick.n || 24, r = R / KM, b = [hx - r, hy - r, hx + r, hy + r];
    const deps0 = opts.index.deps.filter(d => side(d.d) && d.box[0] < b[2] && d.box[2] > b[0] && d.box[1] < b[3] && d.box[3] > b[1]).map(d => d.d);
    if (!deps0.includes(hd.d)) deps0.push(hd.d);
    const m = {}, pops = [];
    for (const d of deps0) { const dd = await getDep(d); for (const q of dd.c) { const km = Math.hypot(q[3] - hx, q[4] - hy) * KM; if (km <= R && q[0] !== opts.home) { m[q[0]] = Math.max(1, Math.min(180, Math.round(km * 1.3))); pops.push(q[2]); } } }
    m[opts.home] = 1; pops.sort((x, y) => y - x);
    T = { v: 1, max: 180, deps: deps0, m }; rings = [[180, pops.length ? pops[Math.min(n, pops.length) - 1] : 0]];
    opts = { ...opts, chefTiers: null, add: [], del: [] };
  }
  else if (!here && !noT) try { T = opts.getTimes ? await opts.getTimes(opts.home) : null; } catch (e) { T = null; }
  // drive times to 2 h (what the usual zones need, so that the times shared between players serve them), 3 h only for a 3 h ring:
  // 12 IGN zones instead of 18, and the slowest ones left out
  const farDep = DS && !noT && [...DS].some(d => deps[d].c.some(r => Math.hypot(r[3] - hx, r[4] - hy) * KM > 80));   // 2 h are enough when all is near
  const need = DS ? farDep ? 180 : 120 : Math.min(180, Math.max(120, Math.ceil(maxMin / 10) * 10));
  const valid = t => t && t.v === 1 && (t.max || 180) >= need && Array.isArray(t.deps) && t.deps.length && t.deps.every(d => known.has(d)) && t.m && typeof t.m === 'object' &&
    Object.values(t.m).every(v => typeof v === 'number' && v >= 1 && v <= 180);
  // from a neighbouring country, every time is ready made (fr/tl, france/voisins/build_trajets.py): the IGN knows no road there
  if (here && !opts.quick && !noT) {
    say('trajets', 0); const X = opts.loadCross ? await opts.loadCross(opts.home, need) : null; if (!X) throw new Error('trajets');
    T = { v: 1, max: 180, deps: X.deps, m: { ...X.m, [opts.home]: 1 } }; say('trajets', 1);
  }
  if (!noT && !valid(T)) {
    say('trajets', 0);
    const HT = await homeTimes(hlon, hlat, opts.fetchIso, need, (a, b) => say('trajets', a / b));
    // a department is needed when the longest drive zone touches the box of its towns
    const touches = b => HT.far.some(r => r.some(([x, y]) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3])) ||
      [[b[0], b[1]], [b[2], b[1]], [b[0], b[3]], [b[2], b[3]], [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]].some(([x, y]) => inPoly(x, y, HT.far));
    const deps0 = opts.index.deps.filter(d => !d.p2 && d.box[0] < HT.box[2] && d.box[2] > HT.box[0] && d.box[1] < HT.box[3] && d.box[3] > HT.box[1] && touches(d.box)).map(d => d.d);
    if (!deps0.includes(hd.d)) deps0.push(hd.d);
    const m = {}; let nd0 = 0;
    for (const d of deps0) { const dd = await getDep(d); for (const r of dd.c) { const v = HT.minutes(r[3], r[4]); if (v != null) m[r[0]] = v; } say('communes', ++nd0 / deps0.length); }
    m[opts.home] = 1;
    T = { v: 1, max: need, deps: deps0, m };
    if (opts.putTimes) try { await opts.putTimes(opts.home, T); } catch (e) {}
  }
  // from France, the communes over the border: their times come ready made too, and never go into what is kept or shared. So do those of the
  // French communes that are nearer through the neighbours (the IGN never leaves France): the shorter way counts
  if (!here && !noT && opts.ab && !opts.quick && opts.loadCross) {
    const X = await opts.loadCross(opts.home, need);
    if (X) { const m = { ...T.m }; for (const c in X.m) m[c] = m[c] == null ? X.m[c] : Math.min(m[c], X.m[c]); T = { ...T, deps: [...T.deps, ...X.deps.filter(d => !T.deps.includes(d))], m }; }
  }
  const want = T.deps.filter(side);
  if (listed || DS) {   // the departments of the list, or those chosen, and those around it for the landmarks; never written with the drive times
    const L = DS || new Set([...listed.keys()].map(depOf)), B = opts.index.deps.filter(d => L.has(d.d)).map(d => d.box);
    if (!B.length) throw new Error('zone trop petite');
    const b = [Math.min(...B.map(q => q[0])), Math.min(...B.map(q => q[1])), Math.max(...B.map(q => q[2])), Math.max(...B.map(q => q[3]))];
    const tys = new Set([...L].map(d => cty.get(d) || '')), near = opts.index.deps.filter(d => DS && L.has(d.d) || d.d.length === 2 && (L.has(d.d) || (DS ? tys.has(cty.get(d.d) || '') : side(d.d))) && (L.has(d.d) || !DS && d.d === hd.d || (d.box[0] < b[2] && d.box[2] > b[0] && d.box[1] < b[3] && d.box[3] > b[1]))).map(d => d.d);
    want.length = 0; want.push(...near);
  }
  let nd = 0; for (const d of want) { await getDep(d); say('communes', ++nd / want.length); }
  const all = []; // every commune of the loaded departments
  for (const d of want) for (const r of deps[d].c) all.push({ c: r[0], n: r[1], p: r[2], X: r[3], Y: r[4], st: r[5], nbc: r[7], d: deps[d].n, dc: d, m: T.m[r[0]] == null ? null : T.m[r[0]] });
  const byCode = new Map(all.map(a => [a.c, a]));
  // the French files do not know the communes over the border: the neighbours are written on the other side only, so they are said again on this one
  for (const a of all) if (cty.get(a.dc)) for (const k of a.nbc) { const b = byCode.get(k); if (b && !b.nbc.includes(a.c)) b.nbc = [...b.nbc, a.c]; }
  // prefectures and sub-prefectures, by drive time from home or all of France (the overseas ones only then)
  const extra = new Set(), tiers = opts.chefTiers || {};
  if (Object.keys(tiers).length && opts.loadChefs) {
    const CH = await opts.loadChefs(), prefPop = {};
    for (const [c, , p, , , st] of CH) if (st >= 2) prefPop[depOf(c)] = p;
    const lv = v => v === 'max' ? Infinity : +v, lim = {};
    for (const [c, , p, , , st] of CH) {
      let m = -1;
      if (st >= 2 && tiers.p) m = Math.max(m, lv(tiers.p));
      if (st === 1 && tiers.g && p > (prefPop[depOf(c)] || Infinity)) m = Math.max(m, lv(tiers.g));
      if (st === 1 && tiers.s) m = Math.max(m, lv(tiers.s));
      if (m < 0 || (depOf(c).length === 3 && m !== Infinity)) continue;
      lim[c] = m;
    }
    const ask = CH.filter(r => r[0] in lim && lim[r[0]] !== Infinity && T.m[r[0]] == null);
    let CT = {};
    if (ask.length && opts.chefTimes) {
      const pts = ask.map(r => ({ c: r[0], lon: r[3] / W * 360 - 180, lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * r[4] / W))) * 180 / Math.PI }));
      pts.home = [hlon, hlat]; pts.onStep = f => say('chefs', f);
      CT = await opts.chefTimes(opts.home, pts) || {};
    }
    let SH = null;
    for (const [c, n, p, X, Y, st] of CH) {
      if (!(c in lim)) continue;
      const t = T.m[c] != null ? T.m[c] : CT[c] != null ? CT[c] : null;
      if (lim[c] !== Infinity && (t == null || t > lim[c])) continue;
      if (!byCode.has(c)) {
        if (!SH) SH = await opts.loadChefShapes();
        const sh = SH[c]; if (!sh) continue;
        const a = { c, n, p, X, Y, st, nbc: sh.b, d: sh.d, dc: sh.dc, m: null, s: sh.s };
        all.push(a); byCode.set(c, a);
      }
      const a = byCode.get(c); if (a.m == null && t != null && depOf(c).length === 2) a.tm = t;
      extra.add(c);
    }
  }
  // the communes added or removed by hand on the map
  const addS = new Set((opts.add || []).filter(c => byCode.has(c))), delS = new Set((opts.del || []).filter(c => c !== opts.home));
  const inZone = a => !delS.has(a.c) && (DS ? DS.has(a.dc) && a.p >= min || addS.has(a.c) : listed ? listed.has(a.c) || addS.has(a.c) : a.c === opts.home || addS.has(a.c) || extra.has(a.c) || (a.m != null && rings.some(([mm, pp]) => a.m <= mm && a.p >= pp)));
  const Z = all.filter(inZone).sort((a, b) => a.dc.localeCompare(b.dc) || a.c.localeCompare(b.c));
  if (Z.length < 10) throw new Error('zone trop petite');
  if (opts.needT && !Z.some(a => a.m != null)) throw new Error('loin');
  // the overseas départements: each in a box at sea, west of France (Bay of Biscay), at its own scale
  const insets = [], dom = Z.filter(a => a.dc.length === 3);
  if (dom.length && opts.loadDepOutlines) {
    const DO = await opts.loadDepOutlines(), [gx, gy] = px(-6.3, 47.0), BOX = 1000, GAP = 110;
    ['971', '972', '973', '974', '976'].filter(d => dom.some(a => a.dc === d)).forEach((d, k) => {
      const o = DO.d.find(x => x.d === d); if (!o) return;
      const [b0, b1, b2, b3] = o.b, TOP = BOX * .17, s = Math.min((BOX * .9) / (b2 - b0), (BOX - TOP - BOX * .06) / (b3 - b1));
      const x = gx + (k % 2) * (BOX + GAP), y = gy + Math.floor(k / 2) * (BOX + GAP);
      insets.push({ d, n: o.n, x, y, w: BOX, h: BOX, s, tx: x + (BOX - (b2 - b0) * s) / 2 - b0 * s, ty: y + TOP + (BOX - TOP - (b3 - b1) * s) / 2 - b1 * s });
    });
    const byD = new Map(insets.map(i => [i.d, i]));
    for (const a of dom) { const i = byD.get(a.dc); if (!i) continue; a.ins = i; a.X = a.X * i.s + i.tx; a.Y = a.Y * i.s + i.ty; }
  }
  const ringsOf = a => { const r = ringsAbs(a.s || deps[a.dc].s[a.c]); if (!a.ins) return r; const i = a.ins; return r.map(q => q.map(([x, y]) => [Math.round(x * i.s + i.tx * Q), Math.round(y * i.s + i.ty * Q)])); };
  // map units: world pixels at zoom 10 minus an origin on the grid of the zoom-8 tiles, so IGN tiles fall on round numbers
  const xs = Z.map(a => a.X), ys = Z.map(a => a.Y), mx0 = Math.min(...xs), my0 = Math.min(...ys), mx1 = Math.max(...xs), my1 = Math.max(...ys);
  const ox = Math.floor((mx0 - 2 * pad) / 1024) * 1024, oy = Math.floor((my0 - 2 * pad) / 1024) * 1024;
  const ext = Math.ceil((Math.max(mx1 - ox, my1 - oy) + 2 * pad) / 1024) * 1024;
  const idx = new Map(Z.map((a, i) => [a.c, i]));
  const C = Z.map(a => ({ c: a.c, n: a.n, d: a.d, p: a.p, t: DS ? 1 : listed ? listed.get(a.c) || 1 : a.m != null && a.m <= rings[0][0] ? 1 : 2, L: lvl(a.p), x: +(a.X - ox).toFixed(1), y: +(a.Y - oy).toFixed(1),
    nb: a.nbc.filter(k => idx.has(k)).map(k => idx.get(k)), ...(a.st ? { st: a.st } : {}), dn: a.dc, ...(a.ins ? { om: 1 } : {}) }));
  const N = C.length, kmi = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) * KM;
  const cnt = {}; for (const c of C) cnt[c.n] = (cnt[c.n] || 0) + 1;
  const sh = c => c.n + (cnt[c.n] > 1 ? ' (' + c.d + ')' : '');
  // landmarks outside the zone: towns near it (prep.py rules)
  let out = all.filter(a => !idx.has(a.c) && a.p >= 2000).map(a => ({ n: a.n, p: a.p, x: +(a.X - ox).toFixed(1), y: +(a.Y - oy).toFixed(1) }));
  for (const a of out) a.dm = Math.min(...C.map(c => kmi(a, c)));
  out = out.filter(a => (a.p >= 20000 && a.dm < 80) || (a.p >= 5000 && a.dm < 40) || (a.p >= 2000 && a.dm < 15)).sort((a, b) => b.p - a.p);
  const kept = []; for (const a of out) if (!kept.some(b => kmi(a, b) < 8)) kept.push(a); out = kept;
  // positions: « juste au nord de… », « entre A et B », « à 12 km à l'est de… »
  const allpts = C.map(c => [c.p, c.x, c.y]).concat(out.map(a => [a.p, a.x, a.y]));
  const sub = C.map(c => allpts.some(([p, x, y]) => p >= 10000 && p >= 2 * c.p && Math.hypot(x - c.x, y - c.y) * KM < 10));
  const pen = p => p >= 5000 ? 0 : p >= 2000 ? .25 : .6;
  const bigTowns = C.map((d, j) => [j, d]).filter(([j, d]) => d.p >= 1000 && !sub[j]);
  C.forEach((c, i) => {
    const L = c.L, mi = L === 1 ? Math.max(10000, .25 * c.p) : L === 2 ? 5000 : L === 3 ? 2000 : 1000, mo = L === 1 ? mi : L === 2 ? 5000 : 2000;
    const A = bigTowns.filter(([j, d]) => j !== i && d.p >= mi).map(([j, d]) => [sh(d), d.x, d.y, d.p, j]).concat(out.map((a, j) => [a.n, a.x, a.y, a.p, -(j + 1)]).filter(a => a[3] >= mo));
    const D = A.map(([n, x, y, p, r]) => [Math.hypot(x - c.x, y - c.y) * KM, n, x, y, p, r]).sort((a, b) => a[0] - b[0]);
    if (!D.length) { c.pos = 'dans ' + (/^Canton/.test(c.d) ? 'le c' + c.d.slice(1) : c.d); c.pr = []; return; }
    const nbset = new Set(c.nb), adj = D.filter(a => (a[5] >= 0 && nbset.has(a[5])) || a[0] <= 3.5), big = adj.filter(a => a[4] >= 2000);
    let best = null; const near = D.filter(a => a[0] <= 30).slice(0, 8);
    for (let u = 0; u < near.length; u++) for (let v = u + 1; v < near.length; v++) {
      const a = near[u], b = near[v], ab = Math.hypot(b[2] - a[2], b[3] - a[3]) * KM;
      if (ab > 40 || ab < 4) continue;
      const t = ((c.x - a[2]) * (b[2] - a[2]) + (c.y - a[3]) * (b[3] - a[3])) / ((ab / KM) ** 2);
      if (t < .2 || t > .8) continue;
      const qx = a[2] + t * (b[2] - a[2]), qy = a[3] + t * (b[3] - a[3]);
      if (Math.hypot(c.x - qx, c.y - qy) * KM > .25 * ab) continue;
      const cost = ab * (1 + pen(a[4]) + pen(b[4])); if (!best || cost < best[0]) best = [cost, a, b];
    }
    const just = a => { c.pos = 'juste ' + direction(a[2], a[3], c.x, c.y) + ' ' + de(a[1]); c.pr = [a[5]]; };
    if (best && D[0][0] <= .6 * Math.min(best[1][0], best[2][0]) && D[0][4] >= 2000) best = null;
    if (big.length) just(big[0]);
    else if (best) { let [, a, b] = best; if (b[4] > a[4]) [a, b] = [b, a]; c.pos = 'entre ' + a[1] + ' et ' + b[1]; c.pr = [a[5], b[5]]; }
    else if (adj.length) just(adj[0]);
    else { const a = D.reduce((m, a) => (a[0] * (a[4] >= 5000 ? 1 : a[4] >= 2000 ? 1.3 : 1.6) < m[0] * (m[4] >= 5000 ? 1 : m[4] >= 2000 ? 1.3 : 1.6) ? a : m));
      c.pos = 'à ' + Math.max(1, Math.round(a[0])) + ' km ' + direction(a[2], a[3], c.x, c.y) + ' ' + de(a[1]); c.pr = [a[5]]; }
  });
  C.forEach((c, i) => {
    if (!c.om) return;
    const mates = C.map((d, j) => [j, d]).filter(([j, d]) => j !== i && d.dn === c.dn).sort((a, b) => b[1].p - a[1].p);
    if (mates.length) { const [j, d] = mates[0]; c.pos = OVER[c.dn] + ', ' + direction(d.x, d.y, c.x, c.y) + ' ' + de(sh(d)); c.pr = [j]; } else { c.pos = OVER[c.dn]; c.pr = []; }
  });
  // drive times from home, for the « minutes de trajet » questions and the order of the packets
  const TT = Z.map(a => a.m != null ? a.m : a.tm != null ? a.tm : a.ins ? 9999 : Math.round(Math.hypot(a.X - hx, a.Y - hy) * KM * 1.1));
  // packets by level, nearest first
  const packets = [];
  for (let L = 1; L <= 5; L++) {
    const ids = C.map((c, i) => i).filter(i => C[i].L === L); if (!ids.length) continue;
    const ps = cluster(ids, C).sort((a, b) => a.reduce((s, i) => s + TT[i], 0) / a.length - b.reduce((s, i) => s + TT[i], 0) / b.length);
    for (const p of ps) { const q = p.slice().sort((a, b) => C[b].p - C[a].p); packets.push({ L, n: C[q[0]].n, ids: q }); }
  }
  packets.forEach((p, k) => p.ids.forEach(i => { C[i].k = k; }));
  // agglomerations: a town and the communes closest to it (straight line, road estimate 1.1 min per km)
  const order = C.map((c, i) => i).sort((a, b) => C[b].p - C[a].p); let hubs = [];
  for (const i of order) { if (sub[i]) continue; if (C[i].p >= 5000 || (C[i].p >= 2000 && hubs.every(h => kmi(C[i], C[h]) >= 15))) hubs.push(i); }
  for (const i of order) if (C[i].p >= 1000 && !sub[i] && !hubs.includes(i) && hubs.every(h => kmi(C[i], C[h]) >= 24)) hubs.push(i);
  if (!hubs.length) hubs = [order[0]];
  let own = [];
  for (let rnd = 0; rnd < 6; rnd++) {
    own = C.map((c, i) => hubs.includes(i) ? hubs.indexOf(i) : hubs.reduce((b, h, k) => kmi(c, C[h]) < kmi(c, C[hubs[b]]) ? k : b, 0));
    const size = hubs.map((_, k) => own.filter(o => o === k).length), small = new Set(hubs.map((_, k) => k).filter(k => size[k] < 6));
    if (!small.size || small.size === hubs.length) break;
    hubs = hubs.filter((_, k) => !small.has(k));
  }
  const omI = C.map((c, i) => i).filter(i => C[i].om);
  if (omI.length && omI.length < C.length) {
    if (omI.some(i => hubs.includes(i))) { hubs = hubs.filter(h => !C[h].om); own = C.map((c, i) => hubs.reduce((b, h, k) => kmi(c, C[h]) < kmi(c, C[hubs[b]]) ? k : b, 0)); }
    const big = omI.slice().sort((a, b) => C[b].p - C[a].p)[0]; hubs.push(big); omI.forEach(i => { own[i] = hubs.length - 1; });
  }
  C.forEach((c, i) => { c.h = own[i]; c.ht = c.om ? 1 : Math.max(1, Math.round(kmi(c, C[hubs[own[i]]]) * 1.1)); });
  const hubOut = hubs.map((h, k) => {
    const mem = C.map((c, i) => i).filter(i => own[i] === k);
    const cl = (mem.length > 8 ? cluster(mem, C) : [mem]).sort((a, b) => (a.includes(h) ? 0 : 1) - (b.includes(h) ? 0 : 1) || a.reduce((s, i) => s + C[i].ht, 0) / a.length - b.reduce((s, i) => s + C[i].ht, 0) / b.length);
    const pk = cl.map(q => {
      const ids = q.slice().sort((a, b) => (a !== h) - (b !== h) || C[a].ht - C[b].ht || C[b].p - C[a].p);
      const others = ids.filter(i => i !== h).map(i => C[i].ht), lo = others.length ? Math.min(...others) : 0, hi = Math.max(...ids.map(i => C[i].ht));
      let subt;
      if (ids.includes(h)) subt = 'la ville et ses abords';
      else { const mx = ids.reduce((s, i) => s + C[i].x, 0) / ids.length, my = ids.reduce((s, i) => s + C[i].y, 0) / ids.length; subt = direction(C[h].x, C[h].y, mx, my) + ' · ' + (hi > lo ? lo + ' à ' + hi + ' min' : hi + ' min'); }
      return { L: 0, h: k, n: sh(C[h]), sub: subt, ids };
    });
    return C[h].om ? { i: h, n: 'Outre-mer', tt: 9999, pk: pk.map(q => ({ ...q, n: 'Outre-mer', sub: q.ids.map(i => C[i].n).slice(0, 3).join(', ') })) } : { i: h, n: sh(C[h]), tt: TT[h], pk };
  });
  const ho = hubOut.map((_, k) => k).sort((a, b) => hubOut[a].tt - hubOut[b].tt), remap = new Map(ho.map((k, n) => [k, n]));
  C.forEach(c => { c.h = remap.get(c.h); });
  const HUBS = [];
  for (const k of ho) {
    const hb = hubOut[k], ks = [];
    for (const q of hb.pk) { q.h = remap.get(k); ks.push(packets.length); q.ids.forEach(i => { C[i].ka = packets.length; }); packets.push(q); }
    HUBS.push({ i: hb.i, n: hb.n, tt: hb.tt, pk: ks });
  }
  // outlines: each commune, the zone, the departments (with tints that never touch the same colour)
  const zr = Z.map(ringsOf);
  const shapes = zr.map(r => pathOf(r, ox, oy));
  const zo = outline(zr, ox, oy);
  const tmax = Math.max(...rings.map(r => r[0])), inT = new Set(Z);
  if (DS) { for (const a of all) if (DS.has(a.dc) && !a.ins) inT.add(a); }
  else if (!listed) for (const a of all) if (!a.ins && a.dc.length === 2 && a.m != null && a.m <= tmax) inT.add(a);
  const terr = terrOf([...inT].map(ringsOf), ox, oy, KM);
  const dadj = {}; for (const a of all) for (const k of a.nbc) { const b = byCode.get(k); if (b && b.dc !== a.dc) { (dadj[a.dc] = dadj[a.dc] || new Set()).add(b.dc); } }
  const dcol = {}, cnts = [0, 0, 0, 0, 0, 0];
  for (const d of want.slice().sort((a, b) => deps[b].c.length - deps[a].c.length)) {
    const used = new Set([...(dadj[d] || [])].map(e => dcol[e]).filter(v => v != null));
    const k = [0, 1, 2, 3, 4, 5].filter(k => !used.has(k)).sort((a, b) => cnts[a] - cnts[b] || a - b)[0] ?? 0; dcol[d] = k; cnts[k]++;
  }
  // tints only for the departments seen around the zone
  const zb = [ox, oy, ox + ext, oy + ext], seen = want.filter(d => { const b = opts.index.deps.find(x => x.d === d).box; return b[0] - pad < zb[2] && b[2] + pad > zb[0] && b[1] - pad < zb[3] && b[3] + pad > zb[1]; });
  const dt = seen.map(d => ({ d, n: deps[d].n, k: dcol[d], s: outline(deps[d].c.map(r => ringsAbs(deps[d].s[r[0]])), ox, oy).d }));
  const dl = [...new Set(C.map(c => c.d))].map(n => { const m = C.filter(c => c.d === n); return { n, x: Math.round(m.reduce((s, c) => s + c.x, 0) / m.length), y: Math.round(m.reduce((s, c) => s + c.y, 0) / m.length) }; });
  const bx = Math.floor(Math.min(...C.map(c => c.x))), by = Math.floor(Math.min(...C.map(c => c.y)));
  const G = { communes: C, packets, hubs: HUBS, anchors: out.map(a => ({ n: a.n, p: a.p, x: a.x, y: a.y })), dl, axes: [], tiles: {},
    box: [bx, by, Math.ceil(Math.max(...C.map(c => c.x))) - bx, Math.ceil(Math.max(...C.map(c => c.y))) - by], kmu: +KM.toFixed(5), out: zo.d, terr,
    live: { ox, oy, ext, dt, home: opts.home, rings, deps: want, ...(opts.ab ? { ab: 1 } : {}), insets: insets.map(i => ({ d: i.d, n: i.n, x: +(i.x - ox).toFixed(1), y: +(i.y - oy).toFixed(1), w: 1000, h: 1000, s: i.s, tx: +(i.tx - ox).toFixed(2), ty: +(i.ty - oy).toFixed(2) })) } };
  const home = { id: 'dom', n: 'Domicile', x: +(hx - ox).toFixed(1), y: +(hy - oy).toFixed(1), on: DS && !Z.some(a => a.m != null) ? 0 : 1, t: TT, est: Z.map((z, i) => opts.quick || (z.m == null && z.tm == null) ? i : -1).filter(i => i >= 0), tk: C[0].c + '-' + C[N - 1].c + '-' + N };
  return { G, shapes, home: noT ? null : home, ...(DS && !noT ? { hn: hrow[1] } : {}) };
}

const codesOf = s => s.match(/.{5}/g) || [];
const shapePath = (enc, ox, oy) => pathOf(ringsAbs(enc), ox, oy); // a commune's outline in map units (the map editor)
/* the island of a set of communes, as rings in world units */
const island = (ringLists, KM) => landOf(outline(ringLists, 0, 0).rings, KM).map(r => r.map(([x, y]) => [x / Q, y / Q]));
const KZ = { build, island, homeTimes, cluster, outline, px, kmPerUnit, depOf, shapePath, terrOf, territory, ringsAbs, codesOf };
if (typeof module !== 'undefined' && module.exports) module.exports = KZ; else root.KZ = KZ;
})(typeof window !== 'undefined' ? window : globalThis);

/* Oukcé's map maker: a worker, so that the page never waits for the map. It fetches what the IGN gives (roads, woods, water, relief),
   paints each picture with the same code as the page (live.js, between the W marks, copied here by build_kelcoin.py), keeps the finished
   pictures on the phone, and prepares the whole zone in the background when the page says so.
   in:  {t:'zone', G, key}  {t:'get', l:[[z,i,j],…]}  {t:'drop', l:[key,…]}  {t:'warm', home:[x,y], max, par}  {t:'par', n}  {t:'stop'}
   out: {t:'pic', k, bmp, vs, ss, roads}  {t:'warm', n, all, mb, end}  */
let G = null, KLtr = null, KLdt = null, cache = null, gen = 0, ready = null, have = new Set(), KEY = '';
/* the neighbouring countries (france/voisins/): their cantons and provinces are in the same files as the départements, with p2 the country and codes that begin
   with a letter (« LG » = canton of Luxembourg). A commune's country: '' for France */
const KLcty=c=>{const x=(c.dn||c.c||'')[0];return x>='A'?x:''};
let KLREL=null;   // the relief of the neighbours, where the IGN's stops (fr/rel): the pictures there are
let KLD=null;
async function KLdeps(g){if(!KLVEC)try{const r=await fetch('fr/vec/index.json');KLVEC=new Set(r.ok?await r.json():[])}catch(e){KLVEC=null}
 if(!KLREL)try{const r=await fetch('fr/rel/index.json');KLREL=new Set(r.ok?await r.json():[])}catch(e){KLREL=null}
 try{const r=await fetch('fr/deps1.json');if(!r.ok)return;const j=await r.json(),L=g.live,q=j.q||4,m=1e6,ins=new Map((L.insets||[]).map(i=>[i.d,i])),omN=new Set((L.insets||[]).map(i=>i.n)),own=new Set((g.communes||[]).map(KLcty)),dl=g.dl=(g.dl||[]).filter(x=>!omN.has(x.n)),have=new Set(dl.map(d=>d.n));
 KLD=[];for(const o of j.d){const om=o.d.length===3,i=ins.get(o.d);if(om&&!i)continue;
  const f=om?(x=>x*i.s+i.tx):(x=>x-L.ox),h=om?(y=>y*i.s+i.ty):(y=>y-L.oy);
  if(!om&&(o.b[2]-L.ox<-m||o.b[0]-L.ox>L.ext+m||o.b[3]-L.oy<-m||o.b[1]-L.oy>L.ext+m))continue;
  const p=new Path2D();let x0=1e9,y0=1e9,x1=-1e9,y1=-1e9;const at=(x,y)=>{const X=f(x/q),Y=h(y/q);if(X<x0)x0=X;if(X>x1)x1=X;if(Y<y0)y0=Y;if(Y>y1)y1=Y;return[X,Y]};
  for(const e of o.s){let x=e[0],y=e[1];p.moveTo(...at(x,y));for(let k=2;k<e.length;k+=2){x+=e[k];y+=e[k+1];p.lineTo(...at(x,y))}p.closePath()}
  KLD.push({d:o.d,n:o.n,k:o.k,p,om,bx:{x:x0,y:y0,w:x1-x0,h:y1-y0},cx:f(o.x),cy:h(o.y),p2:o.p2});if(!have.has(o.n)&&!om&&(!o.p2||own.has(o.d[0]))){dl.push({n:o.n,x:Math.round(f(o.x)),y:Math.round(h(o.y))});have.add(o.n)}}
 // the zone's own tints take the national colours, so a département keeps its colour across the edge of the zone
 const col=new Map(j.d.map(o=>[o.d,o.k]));for(const t of L.dt||[])if(col.has(t.d))t.k=col.get(t.d)}catch(e){KLD=null}}
/* what a picture needs beyond the IGN's own: up, the roads and woods of the level above where the IGN has none closer (level 13, over the border);
   rel, our relief */
function KLmore(z,i,j){const o={},L=G.live;if(z>12&&KLD){const T=256*Math.pow(2,10-z),x=i*T-L.ox,y=j*T-L.oy;if(KLD.some(d=>d.p2&&d.bx.x<x+T&&d.bx.x+d.bx.w>x&&d.bx.y<y+T&&d.bx.y+d.bx.h>y))o.up=[z-1,i>>1,j>>1,i&1,j&1]}
 if(KLREL){const u=z>12;const k=(u?[z-1,i>>1,j>>1]:[z,i,j]);if(KLREL.has(k.join('/')))o.rel={u:'fr/rel/'+k.join('_')+'.webp',a:u?[(i&1)*128,(j&1)*128,128]:[0,0,256]}}
 return o}

const KLTINT=['#8fce5a','#a3d86a','#86c553','#b4dd74','#99d262','#abd96f'],KLOUT='#2aa7c9',KLWATER='#2aa7c9',KLRIV='#4db9d6';
/* the land of the neighbours of France (fr/voisins.json, Natural Earth, made by tools/voisins.js): the sea is blue only where there is sea */
let KLNB=[];
async function KLvois(g){try{const r=await fetch('fr/voisins.json');if(!r.ok)return;const j=await r.json(),L=g.live;KLNB=j.s.map(e=>{let x=e[0]-L.ox,y=e[1]-L.oy,x0=x,x1=x,y0=y,y1=y;const p=new Path2D();p.moveTo(x,y);
  for(let k=2;k<e.length;k+=2){x+=e[k];y+=e[k+1];p.lineTo(x,y);if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y}p.closePath();return{p,bx:{x:x0,y:y0,w:x1-x0,h:y1-y0}}})}catch(e){}}

const KLshUrl=(z,x,y)=>'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ELEVATION.ELEVATIONGRIDCOVERAGE.SHADOW&STYLE=estompage_grayscale&TILEMATRIXSET=PM_0_15&TILEMATRIX='+z+'&TILEROW='+y+'&TILECOL='+x+'&FORMAT=image/png';
/* in the north and east of Belgium the IGN's tiles are empty from level 10 on: ours instead (fr/vec, france/voisins/build_tuiles.py) */
let KLVEC=null;
const KLvUrl=(z,x,y)=>KLVEC&&KLVEC.has(z+'/'+x+'/'+y)?'fr/vec/'+z+'_'+x+'_'+y+'.pbf':'https://data.geopf.fr/tms/1.0.0/PLAN.IGN/'+z+'/'+x+'/'+y+'.pbf';
/* widths in tile pixels (render.py: CSS px x 2), by zoom: roads [fill, casing], rivers by width class */
const KLRW={mw:{5:[.7,.45],6:[.95,.55],7:[1.4,.75],8:[1.9,.9],9:[2.3,1],10:[2.7,1.1],11:[3.3,1.2],12:[4,1.3],13:[4.8,1.4]},main1:{7:[.7,.4],8:[1.1,.6],9:[1.5,.7],10:[2,.8],11:[2.6,.9],12:[3.2,1],13:[3.9,1.1]},
 main2:{8:[.55,0],9:[1,.55],10:[1.7,.7],11:[2.3,.8],12:[2.9,.9],13:[3.5,1]},sec:{10:[1,.55],11:[1.7,.65],12:[2.3,.75],13:[2.9,.85]},min:{11:[.8,.45],12:[1.4,.55],13:[2,.65]},loc:{13:[1.05,.45]}};
const KLRCOL={loc:['#f6efc6','#f6efc6'],mw:['#ffb52e','#a86400'],main1:['#fff7d2','#b9b061'],main2:['#fff7d2','#b9b061'],sec:['#fff7d2','#c3c06d'],min:['#f6efc6','#c3c06d']};
const KLRIVW=[{7:1,8:1.5,9:1.9,10:2.3,11:2.9,12:3.6,13:4.4},{8:.9,9:1.2,10:1.6,11:2.1,12:2.7,13:3.4},{9:.6,10:.9,11:1.3,12:1.8,13:2.4}];
function KLroadClass(s){if(!s)return null;const ramp=s.startsWith('BRET_');
 const c=s.startsWith('AUTOROU')||s.startsWith('BRET_AUTO')?'mw':s==='PRINCIPALE_1'?'main1':s.startsWith('PRINCIPALE')||s==='BRET_PRINCIPALE'?'main2':s.startsWith('REGIONALE')||s==='BRET_REGIONALE'?'sec'
  :s.startsWith('LOCALE')||s==='BRET_LOCALE'?'min':s==='NON_CLASSEE'?'loc':null;return c&&(ramp?c+'*':c)}
/* a Mapbox vector tile, read just enough: for each layer we use, one Path2D per class, in tile pixels (0..256) */
const KLTD=new TextDecoder();
function KLmvt(buf,up){const b=new Uint8Array(buf),G_={};let p=0;
 const vi=()=>{let r=0,m=1,c;do{c=b[p++];r+=(c&127)*m;m*=128}while(c&128);return r};
 const skip=w=>{if(w===0)vi();else if(w===1)p+=8;else if(w===2)p+=vi();else if(w===5)p+=4};
 const str=()=>{const l=vi(),s=KLTD.decode(b.subarray(p,p+l));p+=l;return s};
 const path=k=>G_[k]||(G_[k]=new Path2D());
 const want={ocs_vegetation_surf:1,bati_zone_surf:1,hydro_surf:1,hydro_reseau:1,routier_route:1};
 while(p<b.length){const t=vi();if((t>>3)!==3||(t&7)!==2){skip(t&7);continue}
  const end=vi()+p;let name='',ext=4096;const keys=[],vals=[],feats=[];
  while(p<end){const t2=vi(),f=t2>>3,w=t2&7;
   if(f===1&&w===2)name=str();else if(f===2&&w===2){const l=vi();feats.push(p,p+l);p+=l}else if(f===3&&w===2)keys.push(str());
   else if(f===4&&w===2){const ve=vi()+p;let v=null;while(p<ve){const t3=vi();if((t3>>3)===1&&(t3&7)===2)v=str();else skip(t3&7)}vals.push(v);p=ve}
   else if(f===5&&w===0)ext=vi();else skip(w)}
  p=end;if(!want[name])continue;const ks=keys.indexOf('symbo'),sc=256/ext*(up?2:1),ux=up?up[0]*256:0,uy=up?up[1]*256:0;
  for(let n=0;n<feats.length;n+=2){p=feats[n];const fe=feats[n+1];let sym=null,g0=0,g1=0;
   while(p<fe){const t4=vi(),f=t4>>3,w=t4&7;
    if(f===2&&w===2){const te=vi()+p;while(p<te){const k=vi(),v=vi();if(k===ks)sym=vals[v]}}
    else if(f===4&&w===2){const l=vi();g0=p;g1=p+l;p+=l}else skip(w)}
   let key=null;
   if(name==='ocs_vegetation_surf')key='veg';else if(name==='bati_zone_surf')key='bati';else if(name==='hydro_surf')key='water';
   else if(name==='hydro_reseau')key=sym==='COURS_D_EAU_LAR'?'riv0':sym==='COURS_D_EAU_MOY'?'riv1':sym==='COURS_D_EAU_TEMP'?'rivt':'riv2';
   else{const c=KLroadClass(sym);if(c)key='r:'+c}
   if(!key)continue;const P=path(key);let x=0,y=0;p=g0;
   while(p<g1){const c=vi(),id=c&7,cnt=c>>3;if(id===7){P.closePath();continue}
    for(let m=0;m<cnt;m++){const dx=vi(),dy=vi();x+=(dx>>>1)^-(dx&1);y+=(dy>>>1)^-(dy&1);if(id===1)P.moveTo(x*sc-ux,y*sc-uy);else P.lineTo(x*sc-ux,y*sc-uy)}}
   p=fe}
  p=end}
 return G_}
/* one picture: made again each time one of its sources arrives */
function KLcompose(t){const L=G.live;if(!t.cv){if(typeof document==='undefined')t.cv=new OffscreenCanvas(256,256);else{t.cv=document.createElement('canvas');t.cv.width=t.cv.height=256}}
 const c=t.cv.getContext('2d'),T=256*Math.pow(2,10-t.z),s=256/T,gx=t.i*T-L.ox,gy=t.j*T-L.oy,z=Math.min(13,Math.max(5,t.z));
 const inT=b=>b&&b.x<gx+T&&b.x+b.w>gx&&b.y<gy+T&&b.y+b.h>gy,tile=()=>c.setTransform(1,0,0,1,0,0),map=()=>c.setTransform(s,0,0,s,-gx*s,-gy*s);
 tile();c.globalAlpha=1;c.setLineDash([]);c.fillStyle=KLOUT;c.fillRect(0,0,256,256);c.lineCap=c.lineJoin='round';
 // the lines of the IGN, then beyond the border those of the level above when it has none here (t.up)
 const each=f=>{if(t.vec)f(t.vec);if(t.up&&KLD){const a=new Path2D();for(const d of KLD)if(d.p2&&inT(d.bx))a.addPath(d.p);c.save();map();c.clip(a);tile();f(t.up);c.restore()}};
 // the départements, each in its colour (all of France, so they show beyond the zone too)
 const land=new Path2D(),nb=KLNB.filter(o=>inT(o.bx));map();c.fillStyle=c.strokeStyle='#dfe3c4';c.lineWidth=14;for(const o of nb){c.fill(o.p);c.stroke(o.p)}
 for(const o of nb)land.addPath(o.p);if(KLD)for(const d of KLD)if(!d.om&&inT(d.bx))land.addPath(d.p);
 c.save();if(KLD)c.clip(land);
 if(KLD)for(const d of KLD){if(!d.om&&inT(d.bx)){c.fillStyle=KLTINT[d.k%6];c.fill(d.p,'evenodd')}}
 else for(const d of KLdt){c.fillStyle=KLTINT[d.k%6];c.fill(d.p,'evenodd')}
 tile();each(V_=>{if(V_.veg){c.fillStyle='rgba(30,120,50,.3)';c.fill(V_.veg,'evenodd')}if(V_.bati&&z>=9){c.fillStyle='rgba(120,90,60,.22)';c.fill(V_.bati,'evenodd')}});
 // the relief: the IGN hillshade, softened a little and multiplied, so the colours keep their hue (render.py)
 if(t.sh&&t.sh.ok){try{c.globalCompositeOperation='multiply';c.filter='blur(0.7px)';c.globalAlpha=.55;c.drawImage(t.sh.im,0,0,256,256)}catch(e){}c.globalAlpha=1;c.filter='none';c.globalCompositeOperation='source-over'}
 if(t.rel&&t.rel.im){try{const[a,b,w]=t.rel.a;c.globalCompositeOperation='multiply';c.filter='blur(0.7px)';c.globalAlpha=.55;c.drawImage(t.rel.im,a,b,w,w,0,0,256,256)}catch(e){}c.globalAlpha=1;c.filter='none';c.globalCompositeOperation='source-over'}
 each(V_=>{if(V_.water){c.fillStyle=KLWATER;c.fill(V_.water,'evenodd')}c.strokeStyle=KLRIV;
  if(V_.rivt&&z>=13){c.lineWidth=1.6;c.setLineDash([6,4]);c.stroke(V_.rivt);c.setLineDash([])}
  for(const k of[2,1,0]){const w=KLRIVW[k][z],P=V_['riv'+k];if(w&&P){c.lineWidth=2*w;c.stroke(P)}}});
 // the borders of the départements, dashed, under the roads
 map();c.strokeStyle='rgba(255,255,255,.75)';c.lineWidth=2/s;c.setLineDash([7/s,5/s]);
 if(KLD){for(const d of KLD)if(!d.om&&inT(d.bx))c.stroke(d.p)}else for(const d of KLdt)c.stroke(d.p);
 c.setLineDash([]);tile();
 each(V_=>{for(const k of['loc','min','sec','main2','main1','mw']){const st=KLRW[k][z];if(!st)continue;const[w,cas]=st,[fill,edge]=KLRCOL[k];
  for(const ramp of[true,false]){const P=V_['r:'+k+(ramp?'*':'')];if(!P)continue;const ww=w*(ramp?.6:1);
   if(cas){c.strokeStyle=edge;c.lineWidth=2*(ww+cas);c.stroke(P)}c.strokeStyle=cas?fill:edge;c.lineWidth=2*ww;c.stroke(P)}}});
 // outside the zone, a veil: the towns around keep their place, the island stands out
 if(KLtr){map();const o=new Path2D();o.rect(gx-9,gy-9,T+18,T+18);o.addPath(KLtr);c.fillStyle='rgba(247,243,228,.72)';c.fill(o,'evenodd')}
 c.restore();
 t.ok=true;t.full=t.vs!==0&&t.ss!==0}

const FMT = { type: 'image/webp', quality: .92 };
const url = k => new Request('https://oukce.local/carte/' + k);
const T = z => 256 * Math.pow(2, 10 - z);
let queue = [], live = 0, last = 0; const want = new Map();   // key → AbortController or null while it waits
const LIVE = 10;

onmessage = e => {
  const m = e.data;
  if (m.t === 'zone') ready = zone(m);
  else if (m.t === 'get') { const n = m.l.map(p => p.join('/')).filter(k => !want.has(k)); for (const k of n) want.set(k, null); queue = n.concat(queue); last = performance.now(); pump(); }
  else if (m.t === 'drop') for (const k of m.l) { const a = want.get(k); if (a) a.abort(); want.delete(k); }
  else if (m.t === 'warm') warm(m);
  else if (m.t === 'par') par = m.n;
  else if (m.t === 'stop') { run++; par = 0; }
};
async function zone(m) {
  const g = ++gen; run++; G = m.G; G.dl = []; KEY = m.key; KLdt = (G.live.dt || []).map(t => ({ d: t.d, k: t.k, p: new Path2D(t.s) })); KLtr = G.terr ? new Path2D(G.terr) : null;
  await Promise.all([KLvois(G), KLdeps(G)]);
  if (!KEY) { cache = null; have = new Set(); }   // the window where a zone is chosen (kc.js): nothing is kept
  else try {
    for (const n of await caches.keys()) if (n.startsWith('kc-carte-') && n !== 'kc-carte-' + KEY) await caches.delete(n);   // the pictures of another zone
    const c = await caches.open('kc-carte-' + KEY), s = new Set((await c.keys()).map(r => r.url.split('/carte/')[1]));
    if (g === gen) { cache = c; have = s; }
  } catch (x) { cache = null; have = new Set(); }
  if (g === gen) for (const [k, a] of want) { if (a) a.abort(); want.set(k, null); if (!queue.includes(k)) queue.push(k); }   // asked before: painted again for this zone
}
async function pump() {
  await ready;
  while (live < LIVE && queue.length) { const k = queue.shift(); if (!want.has(k) || want.get(k)) continue; live++; one(k).finally(() => { live--; last = performance.now(); pump(); }); }
}
const wait = (ms, sig) => new Promise(r => { const h = setTimeout(r, ms); if (sig) sig.addEventListener('abort', () => { clearTimeout(h); r(); }); });
/* what the IGN has for one picture; ko: the network failed (to ask again), none: the IGN has nothing there */
async function src(u, sig) {
  try { const r = await fetch(u, { signal: sig, cache: 'force-cache' }); if (r.ok) return { b: await r.arrayBuffer() }; return r.status === 404 || r.status === 400 ? { none: 1 } : { ko: 1 }; } catch (x) { return { ko: 1 }; }
}
async function shade(o) { if (!o || !o.b) return null; try { return await createImageBitmap(new Blob([o.b])); } catch (x) { return null; } }
/* beyond the border: our relief, and at the closest level the roads of the level above (KLmore, live.js) */
async function more(k, sig) {
  const m = KLmore(...k.split('/').map(Number)), o = {};
  const [r, v] = await Promise.all([m.rel ? src(m.rel.u, sig) : null, m.up ? src(KLvUrl(...m.up.slice(0, 3)), sig) : null]);
  if (r && r.b) { const im = await shade(r); if (im) o.rel = { im, a: m.rel.a }; }
  if (v && v.b) o.up = KLmvt(v.b, m.up.slice(3));
  if ((r && r.ko) || (v && v.ko)) o.ko = 1; return o;
}
const free = o => { if (o && o.rel) o.rel.im.close(); };
function paint(k, v, sh, x) {
  const [z, i, j] = k.split('/').map(Number), t = { z, i, j, vec: v && v.b ? KLmvt(v.b) : null, vs: v && v.b ? 1 : -1, ss: sh ? 1 : -1, sh: { ok: !!sh, im: sh }, rel: x && x.rel, up: x && x.up, cv: null };
  KLcompose(t); t.roads = !!(t.vec && (t.vec['r:mw'] || t.vec['r:main1'] || t.vec['r:main2'] || t.vec['r:sec'])); return t;
}
async function keep(k, t, g) {
  if (!cache || g !== gen) return 0;
  try { const b = await t.cv.convertToBlob(FMT); if (g !== gen) return 0; await cache.put(url(k), new Response(b, { headers: { 'Content-Type': b.type, 'x-r': t.roads ? '1' : '0', 'x-s': String(t.ss) } })); have.add(k); return b.size; } catch (x) { return 0; }
}
function send(k, t) { const bmp = t.cv.transferToImageBitmap ? t.cv.transferToImageBitmap() : null; postMessage({ t: 'pic', k, bmp, vs: t.vs, ss: t.ss, roads: t.roads }, [bmp]); }
async function one(k) {
  const g = gen, a = new AbortController(), sig = a.signal; want.set(k, a);
  const mine = () => g === gen && want.get(k) === a;
  if (have.has(k)) try {
    const r = await cache.match(url(k));
    if (r) { const bmp = await createImageBitmap(await r.blob()); if (mine()) { want.delete(k); postMessage({ t: 'pic', k, bmp, vs: 1, ss: +r.headers.get('x-s'), roads: r.headers.get('x-r') === '1' }, [bmp]); } else bmp.close(); return; }
  } catch (x) {}
  const [z, i, j] = k.split('/').map(Number);
  for (let n = 0; n < 5; n++) {
    const pv = src(KLvUrl(z, i, j), sig), ps = src(KLshUrl(z, i, j), sig), px_ = more(k, sig);
    const v = await pv; if (!mine()) return;
    let s = await Promise.race([ps, wait(700, sig)]); if (!mine()) return;
    if (!s && v.b) { const t = paint(k, v, null); t.ss = 0; send(k, t); }   // the relief is late: the roads and the woods first
    if (!s) { s = await ps; if (!mine()) return; }
    const x = await px_; if (!mine()) { free(x); return; }
    const sh = await shade(s), t = paint(k, v, sh, x); if (sh) sh.close(); free(x);
    const ok = !v.ko && !s.ko && !x.ko;
    if (ok && v.b) await keep(k, t, g); if (!mine()) return;
    send(k, t); if (ok) { want.delete(k); return; }
    live--; pump(); await wait([3e3, 6e3, 15e3, 4e4, 0][n], sig); live++; if (!mine()) return;   // it does not hold a place while it waits
  }
  want.delete(k);
}
/* ---- the whole zone, level after level, from the player's home outwards, until all is there or max bytes have been fetched */
let run = 0, par = 0;
async function warm(m) {
  await ready; const me = ++run, g = gen, on = () => me === run && g === gen; par = m.par; if (!cache || !KLtr) return;
  const done = await cache.match(url('fini')); if (done) { const d = await done.json(); if (d.max >= m.max || d.all) { postMessage({ t: 'warm', n: d.n, all: d.n, mb: d.mb, end: 1 }); return; } }
  const x = new OffscreenCanvas(1, 1).getContext('2d'), L = G.live, list = []; let up = null, tick = performance.now();
  for (let z = 8; z <= 12; z++) {
    const s = T(z), out = [], try_ = up ? up.flatMap(([i, j]) => [[2 * i, 2 * j], [2 * i + 1, 2 * j], [2 * i, 2 * j + 1], [2 * i + 1, 2 * j + 1]]) : [];
    if (!up) for (let i = Math.floor(L.ox / s) - 1; i <= (L.ox + L.ext) / s + 1; i++) for (let j = Math.floor(L.oy / s) - 1; j <= (L.oy + L.ext) / s + 1; j++) try_.push([i, j]);
    for (const [i, j] of try_) {
      if (performance.now() - tick > 12) { await wait(4); if (!on()) return; tick = performance.now(); }
      let h = false; const N = z < 10 ? 7 : 4; for (let a = 0; a <= N && !h; a++) for (let b = 0; b <= N; b++) if (x.isPointInPath(KLtr, i * s - L.ox + a * s / N, j * s - L.oy + b * s / N, 'evenodd')) { h = true; break; }
      if (h) out.push([i, j]);
    }
    up = out; const near = new Map(out.map(p => [p.join(), p]));
    const R = [3, 2, 1, 0, 0][z - 8]; if (R) for (const [i, j] of out) for (let a = -R; a <= R; a++) for (let b = -R; b <= R; b++) near.set((i + a) + ',' + (j + b), [i + a, j + b]);   // and the pale country just around
    const d = ([i, j]) => Math.hypot((i + .5) * s - L.ox - m.home[0], (j + .5) * s - L.oy - m.home[1]);
    list.push(...[...near.values()].sort((a, b) => d(a) - d(b)).map(p => z + '/' + p.join('/')));
  }
  let got = 0, n = 0, k = 0, miss = 0, full = false, told = 0; const say = end => postMessage({ t: 'warm', n, all: list.length, mb: got / 1e6, end });
  const hand = async id => {
    while (on() && k < list.length && got < m.max && miss < 25 && !full) {
      if (id >= par || live || queue.length || performance.now() - last < 250) { await wait(120); continue; }   // the player's own pictures go first
      const key = list[k++]; if (have.has(key)) { n++; continue; }
      const [z, i, j] = key.split('/').map(Number), [v, s, x] = await Promise.all([src(KLvUrl(z, i, j)), src(KLshUrl(z, i, j)), more(key)]); if (!on()) { free(x); return; }
      got += (v.b ? v.b.byteLength : 0) + (s.b ? s.b.byteLength : 0);
      if (v.ko || s.ko || x.ko) { free(x); miss++; await wait(2000); continue; }
      if (v.b && !have.has(key)) { const sh = await shade(s), t = paint(key, v, sh, x); if (sh) sh.close(); if (!await keep(key, t, g)) full = true; }
      free(x); n++; miss = 0; if (performance.now() - told > 1000) { told = performance.now(); say(0); }
    }
  };
  await Promise.all([0, 1, 2, 3, 4, 5].map(hand)); if (!on()) return;
  const all = k >= list.length && !miss && !full; if (all || got >= m.max) try { await cache.put(url('fini'), new Response(JSON.stringify({ n, mb: got / 1e6, all, max: m.max }))); } catch (x) {}
  say(1);
}

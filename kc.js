/* Oukcé: what the game needs outside Claude. Loaded before the game.
   - a small Supabase client: sign-in with a code sent by e-mail, and the kc_* functions of supabase/setup.sql;
   - window.claude.use('db' | 'user'): the calls of Claude's store that the game makes, so the game itself is unchanged;
   - every write waits in a queue kept on the phone until the network answers: one plays offline and nothing is lost;
   - the « Compte et sauvegarde » window, the import of a progression, the install button, the service worker. */
/* shown inside another site, the game could be covered by a trap that makes one press its buttons: only a link to the real page is left */
if (window.top !== window.self) {
  document.documentElement.innerHTML = '<body style="font:700 18px sans-serif;padding:2em;text-align:center"><a target="_blank" rel="noopener" href="' + location.origin + location.pathname + '">Ouvrir Oukcé</a></body>';
  window.stop(); throw new Error('Oukcé : page affichée dans un autre site');
}
(() => {
'use strict';
const CF = window.KC_CONF || {}, BASE = String(CF.url || '').replace(/\/+$/, ''), KEY = String(CF.key || '');
const ON = !!(BASE && KEY);
const LSS = 'kcAuth1', LSQ = 'kcQueue1', LSW = 'kcWipe1', LSI = 'kcImport1';
const GAME_KEYS = ['tplParcours1', 'tplSess1', 'tplQuizCfg', 'tplPatelin1', 'tplPerso1', 'tplPT1', 'tplQuiz1'];
const ZONE_KEYS = ['kcZone', 'kcZoneOff', 'kcPath1'];   // they say where the player lives: gone with the account, or when signing out
const IMPORT_KEYS = ['tplParcours1', 'tplQuizCfg', 'tplPatelin1', 'tplPerso1'];
const ls = {
  get(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } },
  set(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
};
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- before the game reads its saved state: a sign-out or an import asked for on the last visit ---------- */
try {
  if (localStorage.getItem(LSW)) { for (const k of [...GAME_KEYS, ...ZONE_KEYS]) localStorage.removeItem(k); localStorage.removeItem(LSW); localStorage.removeItem(LSQ); }
  const imp = ls.get(LSI);
  if (imp && imp.d) {
    for (const k of GAME_KEYS) localStorage.removeItem(k);
    for (const k of IMPORT_KEYS) if (typeof imp.d[k] === 'string') localStorage.setItem(k, imp.d[k]);
    localStorage.removeItem(LSI);
    window.KC_IMPORTED = true;
  }
} catch (e) {}

/* ---------- the server ---------- */
class KErr extends Error { constructor(m, status, code) { super(m); this.status = status; this.code = code; } }
async function call(path, body, bearer, keepalive) {
  const h = { apikey: KEY, 'Content-Type': 'application/json' };
  if (bearer) h.Authorization = 'Bearer ' + bearer;
  let r;
  try { r = await fetch(BASE + path, { method: 'POST', headers: h, body: JSON.stringify(body || {}), cache: 'no-store', keepalive: !!keepalive }); }
  catch (e) { throw new KErr('network', 0, 'network'); }
  const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch (e) {}
  if (!r.ok) throw new KErr(String((j && (j.msg || j.message || j.error_description || j.error)) || 'HTTP ' + r.status), r.status, String((j && (j.error_code || j.code)) || ''));
  return j;
}

/* the session: {at: access token, rt: refresh token, exp: seconds, id, email} */
let S = ON ? ls.get(LSS) : null;
if (S && !(S.at && S.rt && S.id)) S = null;
let lost = false;
function setS(j) {
  S = { at: j.access_token, rt: j.refresh_token, exp: j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600),
        id: (j.user && j.user.id) || (S && S.id), email: (j.user && j.user.email) || (S && S.email) || '' };
  ls.set(LSS, S); lost = false;
}
let refP = null;
function fresh() {
  const s2 = ls.get(LSS); if (s2 && S && s2.id === S.id && s2.at !== S.at && s2.at !== S.bad && s2.exp > S.exp) S = s2;   // another tab renewed it
  if (!S || lost) return Promise.reject(new KErr('signed out', 401, 'signed_out'));
  if (S.exp * 1000 - 60000 > Date.now()) return Promise.resolve(S.at);
  return refP || (refP = call('/auth/v1/token?grant_type=refresh_token', { refresh_token: S.rt })
    .then(j => { setS(j); return S.at; }, e => { if (e.status >= 400 && e.status < 500) { lost = true; paint(); } throw e; })
    .finally(() => { refP = null; }));
}
async function rpc(fn, args, keepalive) {
  let at = await fresh();
  try { return await call('/rest/v1/rpc/' + fn, args, at, keepalive); }
  catch (e) { if (e.status !== 401 || !S) throw e; S.bad = S.at; S.exp = 0; at = await fresh(); return call('/rest/v1/rpc/' + fn, args, at, keepalive); }
}

/* ---------- the queue of writes ---------- */
let Q = ls.get(LSQ);
if (!Q || !S || Q.id !== S.id || typeof Q.it !== 'object') Q = { id: S && S.id, it: {} };
const saveQ = () => ls.set(LSQ, Q);
const plain = o => o && typeof o === 'object' && !Array.isArray(o);
const merge = (a, b) => { if (!plain(a) || !plain(b)) return b; const r = { ...a }; for (const k in b) r[k] = k in r ? merge(r[k], b[k]) : b[k]; return r; };
function put(p, op, data) {
  if (!S) return;
  data = JSON.parse(JSON.stringify(data));
  const cur = Q.it[p];
  Q.it[p] = op === 'patch' && cur ? { op: cur.op, d: merge(cur.d, data) } : { op, d: data };
  saveQ(); soon(300);
}
let busy = false, timer = 0, fails = 0, lastOk = 0, lastErr = '';
const waiting = () => Object.keys(Q.it).length;
function soon(ms) { clearTimeout(timer); timer = setTimeout(push, ms); }
async function push() {
  if (busy || !S || lost) return;
  busy = true; let stop = false;
  for (const p of Object.keys(Q.it)) {
    const it = Q.it[p]; if (!it) continue;
    const ka = document.visibilityState === 'hidden' && JSON.stringify(it.d).length < 60000;
    try {
      if (p === '@league') await rpc('kc_league_set', { p_data: it.d.n || await privateTimes() ? it.d : { v: 1 } }, ka);   // no pseudo: not in the league
      else await rpc(it.op === 'set' ? 'kc_set' : 'kc_patch', it.op === 'set' ? { p_path: p, p_data: it.d } : { p_path: p, p_patch: it.d }, ka);
      if (Q.it[p] === it) delete Q.it[p];
      saveQ(); fails = 0; lastOk = Date.now(); lastErr = '';
    } catch (e) {
      if (e.status >= 400 && e.status < 500 && ![401, 408, 429].includes(e.status)) {   // refused for good (too big, wrong): dropped, the rest goes on
        if (Q.it[p] === it) delete Q.it[p];
        saveQ(); lastErr = e.message;
      } else { stop = true; fails++; }
    }
    if (stop) break;
  }
  busy = false; paint();
  if (waiting() && !lost) soon(stop ? Math.min(120000, 2000 * 2 ** Math.min(fails, 6)) : 300);
}
function drain(ms) {
  const end = Date.now() + ms;
  return new Promise(res => { const f = () => { if (!waiting() || Date.now() > end || lost) return res(!waiting()); if (!busy) push(); setTimeout(f, 250); }; f(); });
}

/* ---------- reading: the game's own documents, and the league ---------- */
const DOCS = ['cards', 'meta', 'perso', 'patelin'], META = Object.freeze({ fromCache: false, hasPendingWrites: false });
const subs = {}, last = {}; let since = {}, pulled = false, pulling = null, lastPull = 0;
const snap = (p, d) => ({ id: p, exists: d != null, data: () => (d == null ? undefined : JSON.parse(JSON.stringify(d))), metadata: META });
function deliver(p, d) { last[p] = { d }; for (const f of (subs[p] || []).slice()) try { f(snap(p, d)); } catch (e) { console.error(e); } }
function pull() {
  if (!S || lost) return Promise.resolve();
  return pulling || (pulling = (async () => {
    try {
      const rows = await rpc('kc_pull', { p_since: since });
      const got = new Set();
      const first = !pulled;
      for (const r of rows || []) {
        if (r.path === 'zone') { got.add('zone'); since.zone = r.updated_at; if (first) zRemote(r.data); continue; }
        if (!DOCS.includes(r.path)) continue; got.add(r.path); since[r.path] = r.updated_at; deliver(r.path, r.data);
      }
      if (first) { pulled = true; for (const p of DOCS) if (!got.has(p)) deliver(p, null); if (!got.has('zone') && (zInfo() || ls.get('kcZoneOff'))) put('zone', 'set', zRec(zInfo())); }
      lastPull = Date.now();
    } catch (e) {}
    pulling = null; paint();
  })());
}
/* the league: each answer goes to the server, which judges it and counts the points. In order, one at a time; without network
   an answer waits two minutes at most, then it does not count (the player's own progress is not concerned) */
const JQ = []; let jBusy = false, jOff = false, jNoMul = false;
function answer(a) { if (S && !lost && !jOff) { JQ.push({ a, t: Date.now() }); if (JQ.length > 30) JQ.shift(); jSend(); } }
async function jSend() {
  if (jBusy) return; jBusy = true;
  while (JQ.length && S && !lost && !jOff) {
    if (Date.now() - JQ[0].t > 120000) { JQ.shift(); continue; }
    if (jNoMul) delete JQ[0].a.p_mul;
    try { const r = await rpc('kc_answer', JQ[0].a, true); JQ.shift(); if (r && window.KLpts) window.KLpts(r); }
    catch (e) { if (e.status === 404 && JQ[0].a.p_mul) jNoMul = true;   // a server that does not count the boosters yet: the same answer again, without
      else if (e.status === 404) jOff = true;   // a server that does not know the verified league yet
      else if (e.status >= 400 && e.status < 500 && ![401, 408, 429].includes(e.status)) JQ.shift();
      else await new Promise(r => setTimeout(r, 4000)); }
  }
  jBusy = false;
}
const lsubs = []; let lgKey = '', lastLg = 0, lgBusy = false;
async function pullLeague(force) {
  if (!S || lost || !lsubs.length || lgBusy) return;
  lgBusy = true;
  try {
    const rows = (await rpc('kc_league', {})) || [];
    lastLg = Date.now();
    const key = JSON.stringify(rows);
    if (force || key !== lgKey) {
      lgKey = key;
      const docs = rows.map(r => ({ id: String(r.uid), exists: true, data: () => JSON.parse(JSON.stringify(r.data)), metadata: META }));
      const qs = { docs, size: docs.length, empty: !docs.length, metadata: META, docChanges: () => [] };
      for (const f of lsubs.slice()) try { f(qs); } catch (e) { console.error(e); }
    }
  } catch (e) {}
  lgBusy = false;
}
function tick() {
  if (!S || lost || document.visibilityState !== 'visible') return;
  if (Date.now() - lastPull > 55000) pull();
  if (lsubs.length && Date.now() - lastLg > 115000) pullLeague();
  if (waiting() && !busy) push();
}
setInterval(tick, 15000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { lastPull = lastLg = 0; tick(); } });
window.addEventListener('online', () => { lastPull = lastLg = 0; tick(); });

/* ---------- what the game asks for: Claude's store, the same calls ---------- */
function ref(p, path) {
  return {
    id: path.split('/').pop(), path,
    get: async () => { await pull(); return snap(p, last[p] ? last[p].d : null); },
    set: async d => put(p, 'set', d),
    update: async d => put(p, 'patch', d),
    delete: async () => {},
    onSnapshot(next) {
      if (p === '@league') return () => {};
      (subs[p] || (subs[p] = [])).push(next);
      if (last[p]) setTimeout(() => next(snap(p, last[p].d)), 0); else setTimeout(pull, 0);
      return () => { const a = subs[p], i = a.indexOf(next); if (i >= 0) a.splice(i, 1); };
    },
    collection() { throw new TypeError('kelcoin: no subcollection'); },
  };
}
const DB = Object.freeze({
  doc(path) {
    const m = /^data\/users\/([^/]+)\/(cards|meta|perso|patelin)$/.exec(path);
    if (m && S && m[1] === S.id) return ref(m[2], path);
    const l = /^league\/([^/]+)$/.exec(path);
    if (l && S && l[1] === S.id) return ref('@league', path);
    throw new TypeError('kelcoin: path not handled ' + path);
  },
  collection(path) {
    if (path !== 'league') throw new TypeError('kelcoin: collection not handled ' + path);
    return {
      path,
      onSnapshot(next) { lsubs.push(next); setTimeout(() => pullLeague(true), 0); return () => { const i = lsubs.indexOf(next); if (i >= 0) lsubs.splice(i, 1); }; },
      doc: id => DB.doc('league/' + id),
    };
  },
});
const USER = Object.freeze({ id: async () => (S ? S.id : null), isOwner: async () => false, canEdit: async () => false, can: async () => !!S });
if (!window.claude) window.claude = { use: n => Promise.resolve(ON && S ? (n === 'db' ? DB : n === 'user' ? USER : null) : null) };

/* ---------- the « Compte et sauvegarde » window ---------- */
let step = 'email', mail = '', cool = 0, coolT = 0, sure = '';
const $ = s => document.querySelector(s);
const say = id => (t, bad) => { const e = $(id); if (e) { e.textContent = t || ''; e.classList.toggle('bad', !!bad); } };
const msg = say('#kcMsg'), imsg = say('#kcIM');
function syncLine() {
  if (!S) return '';
  if (lost) return 'Connexion expirée : reconnecte-toi pour envoyer tes dernières réponses.';
  const n = waiting();
  if (n) return navigator.onLine ? 'Envoi de tes dernières réponses…' : 'Pas de réseau : tes dernières réponses partiront dès qu’il revient.';
  if (lastErr) return 'Une partie n’a pas pu être enregistrée en ligne (' + lastErr + ').';
  return pulled ? 'Ta progression est enregistrée en ligne.' : 'Connexion au serveur…';
}
function accHtml() {
  if (!ON) return '<p class="sub">La sauvegarde en ligne arrive bientôt. En attendant, ta progression reste sur cet appareil : exporte-la de temps en temps.</p>';
  if (S && !lost) return '<p>Connecté avec <b>' + esc(S.email || 'ton adresse') + '</b>.</p><p class="sub" id="kcSy">' + esc(syncLine()) + '</p>'
    + '<div class="kcrow"><button type="button" id="kcData">Télécharger mes données</button><button type="button" id="kcOut">' + (sure === 'out' ? 'Me déconnecter quand même' : 'Se déconnecter') + '</button></div>'
    + '<details class="kcdel"' + (sure === 'del' ? ' open' : '') + '><summary>Supprimer mon compte</summary><p class="sub">Ta progression en ligne et ta place dans la ligue seront effacées pour de bon, ainsi que la progression et la zone gardées sur cet appareil.</p>'
    + '<button type="button" id="kcDel" class="kcdanger">' + (sure === 'del' ? 'Confirmer la suppression définitive' : 'Supprimer mon compte') + '</button></details>';
  const intro = lost ? '<p class="sub">Ta connexion a expiré. Reconnecte-toi avec la même adresse : tes dernières réponses partiront ensuite.</p>'
    : '<p class="sub">Pour garder ta progression et jouer en ligue.</p>';
  if (step === 'code') return '<p class="sub">Code envoyé à <b>' + esc(mail) + '</b>. Pense aux indésirables.</p>'
    + '<label class="kcf">Code reçu<input id="kcCd" inputmode="numeric" autocomplete="one-time-code" maxlength="10" enterkeyhint="done"></label>'
    + '<div class="kcrow"><button type="button" id="kcOk" class="go">Valider</button><button type="button" id="kcAgain"' + (cool > Date.now() ? ' disabled' : '') + '>Renvoyer</button><button type="button" id="kcBack">Autre adresse</button></div>';
  return intro + '<label class="kcf">Ton adresse e-mail<input type="email" id="kcEm" autocomplete="email" inputmode="email" maxlength="200" enterkeyhint="send" value="' + esc(mail || (S && S.email) || '') + '"></label>'
    + '<div class="kcrow"><button type="button" id="kcSend" class="go">Recevoir un code</button></div>'
    + '<p class="sub">Pas de mot de passe. Personne ne voit ton adresse.</p>'
    + '<p class="sub">En demandant un code, tu confirmes que tu as au moins 15 ans, ou qu’un de tes parents est d’accord. <a href="confidentialite.html" target="_blank" rel="noopener">Ce qu’Oukcé garde sur toi, et tes droits</a></p>';
}
function paint() {
  const a = $('#kcAccS'); if (a && $('#kcD').open) {
    const html = accHtml();
    if (a.dataset.h !== html) {   // what was typed, and where, survives the new drawing
      const f = document.activeElement && a.contains(document.activeElement) ? document.activeElement.id : '', vals = {};
      for (const i of a.querySelectorAll('input')) vals[i.id] = i.value;
      a.innerHTML = html; a.dataset.h = html;
      for (const i of a.querySelectorAll('input')) if (vals[i.id] != null) i.value = vals[i.id];
      if (f && document.getElementById(f)) document.getElementById(f).focus();
    }
  }
  const sy = document.getElementById('syncNote');
  if (sy && S && !lost && waiting() && !navigator.onLine) sy.textContent = syncLine();
}
async function sendCode() {
  const e = $('#kcEm'), v = (e ? e.value : mail).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) { msg('Cette adresse e-mail n’a pas l’air complète.', 1); return; }
  mail = v; msg('Envoi du code…');
  try {
    await call('/auth/v1/otp', { email: v, create_user: true });
    step = 'code'; cool = Date.now() + 60000; clearTimeout(coolT); coolT = setTimeout(paint, 61000);
    msg(''); paint(); const c = $('#kcCd'); if (c) c.focus();
  } catch (err) {
    msg(err.status === 0 ? 'Pas de réseau : réessaie quand tu es connecté.'
      : err.status === 429 || /rate.?limit/i.test(err.code + err.message) ? 'Trop de demandes d’un coup : réessaie dans une minute.'
      : /not.?authori[sz]ed/i.test(err.code + err.message) ? 'Oukcé est encore en test : cette adresse ne peut pas recevoir de code pour l’instant.'
      : 'Le code n’a pas pu être envoyé (' + err.message + ').', 1);
  }
}
async function checkCode() {
  const c = $('#kcCd'), v = (c ? c.value : '').replace(/\D/g, '');
  if (v.length < 6) { msg('Le code a au moins 6 chiffres.', 1); return; }
  msg('Vérification…');
  try {
    const j = await call('/auth/v1/verify', { type: 'email', email: mail, token: v });
    if (!j || !j.access_token || !j.user) throw new KErr('réponse incomplète', 500, '');
    const was = S && S.id; setS(j);
    if (Q.id !== S.id) { Q = { id: S.id, it: was === S.id ? Q.it : {} }; saveQ(); }
    msg('Connecté. Chargement de ta progression…'); reloadQuiet();
  } catch (err) {
    msg(err.status === 0 ? 'Pas de réseau : réessaie quand tu es connecté.'
      : err.status === 403 || /expired|invalid/i.test(err.code + err.message) ? 'Code faux ou expiré : vérifie-le, ou demande un nouveau code.'
      : 'La connexion n’a pas marché (' + err.message + ').', 1);
  }
}
async function leave(kind) {
  if (kind === 'out' && sure !== 'out') {
    msg('Envoi de tes dernières réponses…');
    try { if (window.KCG) await window.KCG.flush(); } catch (e) {}
    const ok = await drain(8000);
    if (!(ok && pulled && !(window.KCG && window.KCG.pending()))) {
      sure = 'out'; paint();
      msg('Une partie de ta progression n’est pas encore en ligne (pas de réseau ?). Te déconnecter maintenant l’effacerait de cet appareil.', 1);
      return;
    }
  }
  if (kind === 'del') {
    if (sure !== 'del') { sure = 'del'; paint(); msg('Appuie encore pour tout effacer. Ça ne pourra pas être annulé.', 1); return; }
    msg('Suppression…');
    try { await rpc('kc_delete_me', {}); } catch (e) { msg(e.status === 0 ? 'Pas de réseau : la suppression n’a pas pu se faire.' : 'La suppression n’a pas marché (' + e.message + ').', 1); return; }
  } else { try { if (S) await call('/auth/v1/logout', {}, S.at); } catch (e) {} }
  try { localStorage.setItem(LSW, '1'); } catch (e) {}
  ls.set(LSS, null); S = null; Q = { id: null, it: {} };
  try { for (const c of ['kc-zone', 'kc-iso', 'kc-ign-1']) await caches.delete(c); for (const c of await caches.keys()) if (c.startsWith('kc-carte-')) await caches.delete(c); } catch (e) {}   // the zone, the drive times, the map pictures around home
  reloadQuiet();
}

/* everything the server keeps about the player, in one file */
async function saveData() {
  msg('Préparation de tes données…');
  try {
    if (window.KCG) await window.KCG.flush(); await drain(5000);
    let d, part = 0;
    try { d = await rpc('kc_export', {}); }
    catch (e) {   // a database without kc_export: what the game can read
      if (e.status !== 404) throw e;
      part = 1; const docs = await rpc('kc_pull', { p_since: {} }), lg = ((await rpc('kc_league', {})) || []).find(r => r.uid === S.id);
      d = { compte: { email: S.email, id: S.id }, documents: docs || [], ligue: lg || null };
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(d, null, 1)], { type: 'application/json' })); a.download = 'oukce-mes-donnees.json';
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    msg(part ? 'Le fichier contient ton adresse, ta progression, ta zone et ta ligne de ligue.' : 'Le fichier contient tout ce que le serveur garde sur toi.');
  } catch (e) { msg(e.status === 0 ? 'Pas de réseau : réessaie quand tu es connecté.' : 'Tes données n’ont pas pu être préparées (' + e.message + ').', 1); }
}

/* importing a progression: the code of « Sauvegarde de ma progression » (here or in Patelin), or its file */
let pend = null;
/* a code may come from anybody: nothing in it may be read as a piece of page (names and texts keep a look-alike of the character) */
const SAFE = { '<': '‹', '>': '›', '"': '”', '&': '+' };
const safe = v => typeof v === 'string' ? v.replace(/[<>"&]/g, c => SAFE[c]) : Array.isArray(v) ? v.map(safe)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== '__proto__').map(([k, x]) => [safe(k), safe(x)])) : v;
async function decode(txt) {
  txt = String(txt || '').trim();
  if (txt.startsWith('{')) return JSON.parse(txt);
  const m = /^KC1\.([A-Za-z0-9_-]+)$/.exec(txt.replace(/\s+/g, ''));
  if (!m) throw new Error('format');
  const b = m[1].replace(/-/g, '+').replace(/_/g, '/'), bin = atob(b + '='.repeat((4 - b.length % 4) % 4));
  const u = Uint8Array.from(bin, ch => ch.charCodeAt(0));
  return JSON.parse(await new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text());
}
/* a list of communes to learn, made for one player: it goes to this device and to the account, nowhere else. The progression stays */
let pendZ = null;
const goodList = l => Array.isArray(l) && l.length > 0 && l.length < 10 && l.every(s => typeof s === 'string' && s.length < 20001 && /^(\d{5}|2[AB]\d{3})+$/.test(s));
function readList(o) {
  if (o.v !== 1 || !goodList(o.list) || !goodList([o.home]) || o.home.length !== 5 || typeof o.name !== 'string') { imsg('Ce code est abîmé.', 1); return; }
  const n = new Set(o.list.flatMap(window.KZ.codesOf)).size; if (n < 10 || n > 4000) { imsg('Ce code est abîmé.', 1); return; }
  pendZ = { home: o.home, name: safe(o.name).slice(0, 60), sel: { 60: '0', 120: '0', 180: '-' }, ch: null, add: [], del: [], list: o.list };
  imsg(n.toLocaleString('fr-FR') + ' communes. Elles remplaceront ta zone, ta progression reste.');
  $('#kcGo').textContent = 'Confirmer l’import'; $('#kcGo').scrollIntoView({ block: 'center' });
}
async function doList() {
  if (zBusy) return; zBusy = true; $('#kcGo').disabled = true;
  try { await zRun({ ...pendZ, at: Date.now() }, t => imsg(t)); }
  catch (e) { imsg('La zone n’a pas pu être construite : vérifie le réseau et réessaie.', 1); }
  zBusy = false; $('#kcGo').disabled = false;
}
async function readImport() {
  pend = pendZ = null;
  let o;
  try { o = await decode($('#kcCode').value); } catch (e) { imsg('Ce code n’est pas lisible : copie-le en entier, du début (KC1.) jusqu’à la fin.', 1); return; }
  if (o && o.k === 'oukce-liste' && window.KZ && window.caches) return readList(o);
  const d = o && o.k === 'kelcoin-progression' && o.v === 1 && plain(o.d) ? o.d : null;
  let p = null, g = null;
  try { p = JSON.parse(d.tplParcours1); g = d.tplPatelin1 ? JSON.parse(d.tplPatelin1) : null; } catch (e) {}
  if (!p || p.v !== 1 || !plain(p.cards)) { imsg('Ce code ne contient pas de progression Oukcé.', 1); return; }
  for (const k of IMPORT_KEYS) if (d[k] != null && typeof d[k] !== 'string') { imsg('Ce code est abîmé.', 1); return; }
  try { pend = {}; for (const k of IMPORT_KEYS) if (d[k] != null) pend[k] = JSON.stringify(safe(JSON.parse(d[k]))); } catch (e) { pend = null; imsg('Ce code est abîmé.', 1); return; }
  const n = Object.keys(p.cards).length, xp = g && typeof g.xp === 'number' ? Math.round(g.xp) : 0;
  const when = o.at ? new Date(o.at).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }) : '';
  const what = [n ? n + ' commune' + (n > 1 ? 's' : '') + ' apprise' + (n > 1 ? 's' : '') : '', xp ? xp.toLocaleString('fr-FR') + ' XP' : ''].filter(Boolean).join(', ');
  imsg('Progression' + (when ? ' du ' + when : '') + (what ? ' : ' + what : '') + '. Elle remplacera celle de cet appareil'
    + (S ? ', puis sera fusionnée avec celle de ton compte' : '') + '. Appuie sur « Confirmer l’import ».');
  $('#kcGo').textContent = 'Confirmer l’import';
}
async function doImport() {
  if (pendZ) return doList();
  if (!pend) return readImport();
  try { window.KCG && (await window.KCG.flush()); } catch (e) {}
  await drain(3000);
  ls.set(LSI, { d: pend, at: Date.now() });
  reloadQuiet();
}


/* ---------- the play zone: anywhere in France (zone.js), kept in the Cache Storage, the page reloads on it ---------- */
const ZRINGS = { 60: [['0', 'toutes les communes'], ['500', 'plus de 500 habitants'], ['1000', 'plus de 1 000 habitants'], ['2000', 'plus de 2 000 habitants']],
  120: [['-', 'rien de plus'], ['500', 'plus de 500 habitants'], ['1000', 'plus de 1 000 habitants'], ['2000', 'plus de 2 000 habitants'], ['5000', 'plus de 5 000 habitants'], ['10000', 'plus de 10 000 habitants']],
  180: [['-', 'rien de plus'], ['10000', 'plus de 10 000 habitants'], ['20000', 'plus de 20 000 habitants'], ['50000', 'plus de 50 000 habitants']] };
const ZDEF = { 60: '0', 120: '2000', 180: '-' };
/* prefectures and sub-prefectures beyond the rings: by drive time, or all of France with the overseas départements */
const ZCH = [['p', 'Les préfectures'], ['g', 'Les sous-préfectures plus peuplées que leur préfecture'], ['s', 'Toutes les sous-préfectures']];
const ZCHV = [['-', 'non'], ['240', 'jusqu’à 4 h de route'], ['300', 'jusqu’à 5 h'], ['360', 'jusqu’à 6 h'], ['420', 'jusqu’à 7 h'], ['480', 'jusqu’à 8 h'], ['max', 'toute la France, outre-mer compris']];
let names = null, zPick = null, zBusy = false, zEdit = null;   // zEdit: {add, del} changed on the map, not yet built
const zmsg = say('#kzMsg');
const zInfo = () => ls.get('kcZone'), zSess = () => window.KLsessK ? window.KLsessK() : localStorage.removeItem('tplSess1');
/* « autour d’Angers, du Havre, des Sables-d’Olonne » */
const zDe = n => /^Les? /.test(n) ? (n[2] === 's' ? 'des ' : 'du ') + n.replace(/^Les? /, '') : (/^[aeiouyàâéèêëîïôöûüœæ]/i.test(n) ? 'd’' : 'de ') + n;
const normN = t => String(t).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[-'’]/g, ' ').replace(/\bst\b/g, 'saint').replace(/\bste\b/g, 'sainte').replace(/\s+/g, ' ').trim();
async function loadNames() { if (!names) { const r = await fetch('fr/noms.json'); if (!r.ok) throw new Error('noms'); names = (await r.json()).map(a => [...a.slice(0, 5), normN(a[1]), a[5] ? normN(a[5]) : '', a[5] || '']);   // 5: the name to look for, 6 and 7: the other name (Kortrijk for Courtrai)
    names.sort((a, b) => b[3] - a[3]);   // the biggest first, whatever the country: the list keeps the first ones it meets
  } return names; }
/* options bought with the game's coins (kept in the game state, own[]): more than 2 h of road, the prefectures and sub-prefectures further.
   A zone already built with one keeps it. */
const ZLOCK = { h3: ['zone3h', 3000, 'Plus de 2 h de route'], ch: ['zoneCh', 5000, 'Les préfectures et sous-préfectures plus loin'] };
function zHas(k) {
  const q = window.__quiz, g = q && q.G1, z = zInfo();
  if (g && Array.isArray(g.own) && g.own.includes(ZLOCK[k][0])) return true;
  if (z && k === 'h3') return !!(z.sel && z.sel[180] && z.sel[180] !== '-');
  if (z && k === 'ch') return !!(z.ch && Object.keys(z.ch).length);
  return false;
}
const zCoins = () => { const q = window.__quiz; return q && q.G1 ? q.G1.coins | 0 : 0; };
/* a price is a coin and a number, as everywhere in the game */
const COINI = n => '<svg class="kzC" width="' + n + '" height="' + n + '" viewBox="0 0 24 24" role="img" aria-label="Pièces"><circle cx="12" cy="12" r="10" fill="#ffcc00" stroke="#b27f00" stroke-width="1.6"/><circle cx="12" cy="12" r="6.2" fill="none" stroke="#b27f00" stroke-width="1.8"/></svg>';
function lockHtml(k) {
  if (zHas(k)) return '';
  const [, price] = ZLOCK[k], have = zCoins(), nf = n => n.toLocaleString('fr-FR');
  return '<div class="kzlk" id="kzlk' + k + '">' + COINI(24) + '<span><b>' + nf(price) + '</b>'
    + (have >= price ? '</span><button type="button" class="go" data-kzbuy="' + k + '">Débloquer</button>'
      : ' · il t’en manque ' + nf(price - have) + '</span>') + '</div>';
}
function zBuy(k) {
  const q = window.__quiz, [id, price, what] = ZLOCK[k]; if (!q || !q.G1 || !q.PR || !q.PR.buyItem) return;
  const g = q.G1; if (!q.PR.buyItem(g, { ms: Date.now() }, id, price)) { zmsg('Il te manque des pièces pour débloquer cette option.', 1); return; }
  q.G1 = g; q.saveG(); try { q.PZ.hdr(); } catch (e) {}
  if (k === 'h3') zSel = { ...ZSIZE[2][3] }; zShow('set');
  toastKC('Débloqué : ' + what.toLowerCase() + '.');
}
/* choosing a zone, one screen for the first visit and for later: the map above, a sheet below. Two states: « Où habites-tu ? », then the
   commune chosen with (later) the size in three cards; everything finer waits under « Réglages fins ». zSel, zCh: what is being chosen. */
const ZSIZE = [['1', '1 h', 'Tout près', { 60: '0', 120: '-', 180: '-' }], ['2', '2 h', 'Et les villes', { 60: '0', 120: '2000', 180: '-' }], ['3', '3 h', 'Très loin', { 60: '0', 120: '2000', 180: '10000' }]];
let zSel = { ...ZDEF }, zCh = {}, zAll = false;   // zAll: the finer settings are open
const zSame = (a, b) => [60, 120, 180].every(m => a[m] === b[m]);
const PINI = '<svg viewBox="0 0 24 30" width="26" height="32" aria-hidden="true"><path d="M12 29C8 22 1 17 1 11a11 11 0 1 1 22 0c0 6-7 11-11 18z" fill="#ff4d5e" stroke="#fff" stroke-width="2"/><circle cx="12" cy="11" r="4" fill="#fff"/></svg>';
const isle = n => '<svg viewBox="0 0 60 44" aria-hidden="true">' + [[25, 17], [17, 11.5], [9, 6.5]].map(([x, y], k) => '<ellipse cx="30" cy="22" rx="' + x + '" ry="' + y + '" ' + (k >= 3 - n ? 'fill="' + ['#a8dc62', '#7cc243', '#4f9e2f'][k] + '" stroke="#fff" stroke-width="2"' : 'fill="none" stroke="#fff" stroke-opacity=".55" stroke-width="1.6" stroke-dasharray="3 3"') + '/>').join('') + '<circle cx="30" cy="22" r="2.6" fill="#ff4d5e"/></svg>';
/* which communes first? Two pictures, the same when the zone is first chosen, and later (openOrder). zOrd: 'lvl' the biggest, 'ring' the nearest */
let zOrd = 'lvl';
const ORDI = v => window.OUKpic ? window.OUKpic(v === 'lvl' ? 'grandes' : 'proches', 84) : '';
const ordCards = name => '<div class="zwO"><h3>Quelles communes d’abord ?</h3><div class="zwC" role="group" aria-label="Quelles communes d’abord ?">'
  + [['lvl', 'Les plus grandes', 'puis les petites'], ['ring', 'Les plus proches', zDe(name)]].map(([v, t, d]) => '<button type="button" data-ord="' + v + '" aria-pressed="' + (zOrd === v) + '">' + ORDI(v) + '<b>' + t + '</b><small>' + esc(d) + '</small></button>').join('') + '</div></div>';
function ordPick(v) { zOrd = v; for (const b of document.querySelectorAll('[data-ord]')) b.setAttribute('aria-pressed', String(b.dataset.ord === v)); if (ZP) { ZP.seq = null; ZP.seqAt = 0; } if ($('#kcO')) ordSee(); zpSoon(); }
/* the communes that would come first, lit one after the other on the map */
const zpLvl = p => p >= 5000 ? 1 : p >= 2000 ? 2 : p >= 1000 ? 3 : p >= 500 ? 4 : 5;   // the levels of zone.js
function zpSeq(me) {
  if (me.seq) return me.seq;
  let L = null;
  if (me.game) L = me.ids(zOrd, me.code);
  else if (me.pts && me.iso[60] && me.iso[120]) {
    const R = zRings(zSel), d = p => Math.hypot(p[0] - me.X, p[1] - me.Y);
    L = me.pts.filter(p => { const b = zpIn(p[0], p[1], me.iso[60]) ? 60 : zpIn(p[0], p[1], me.iso[120]) ? 120 : 0; return b && R.some(([m, n]) => b <= m && p[2] >= n); });
    L.sort((a, b) => (zOrd === 'lvl' ? zpLvl(a[2]) - zpLvl(b[2]) : 0) || d(a) - d(b));
  }
  if (!L || !L.length) return null;
  const big = L.reduce((n, p) => n + (p[2] >= 5000), 0); L.length = Math.min(L.length, Math.max(12, Math.min(Math.max(big, 60), Math.round(L.length * .4), 240)));
  return me.seq = L;
}
function zAsk(wel) {
  return '<h2>Où habites-tu ?</h2><label class="zwQ">' + PINI + '<input id="kzQ" autocomplete="off" autocapitalize="words" spellcheck="false" enterkeyhint="done" placeholder="Ta commune" aria-label="Ta commune"></label><div id="kzL" class="kzl"></div>'
    + '<p class="sub" id="kzMsg" role="status" aria-live="polite"></p>'
    + (wel ? S && !lost ? '' : '<button type="button" id="kwAcc" class="zwA">J’ai déjà un compte</button>' : (zInfo() || {}).list && !zPick ? '<button type="button" id="kzEd" class="zwA">Modifier ma liste sur la carte</button>' : zPick || zInfo() ? '<button type="button" id="kzBk" class="zwA">Annuler</button>' : '');
}
function zSet(wel) {
  const name = zPick ? zPick[1] : (zInfo() || {}).name || '';
  return '<button type="button" id="kzCh" class="zwT">' + PINI + '<b>Autour ' + esc(zDe(name)) + '</b><span>Changer</span></button>'
    + '<button type="button" id="kzAb" class="zwX" aria-pressed="true" hidden><i></i><span></span></button>'
    + (wel ? ordCards(name) : '<div class="zwC" role="group" aria-label="Taille de la zone">' + ZSIZE.map(([k, t, d]) => '<button type="button" data-kzs="' + k + '">' + isle(+k) + '<b>' + t + '</b><small>' + d + '</small><em id="kzS' + k + '"></em></button>').join('') + '</div><div id="kzLk"></div>'
      + '<button type="button" id="kzAll" class="zwA" aria-expanded="' + zAll + '">Réglages fins</button><div id="kzMore"' + (zAll ? '' : ' hidden') + '>' + zFine() + '</div>')
    + '<div class="zwB"><p class="sub" id="kzMsg" role="status" aria-live="polite"></p><button type="button" id="kzGo" class="zwG"><i></i><span>' + (wel ? 'C’est parti !' : 'Construire ma zone') + '</span></button></div>';
}
function zFine() {
  const h3 = zHas('h3'), chOk = zHas('ch'), q = window.__quiz, zc = q && q.PZ && q.PZ.zc ? q.PZ.zc() : null, nf = n => n.toLocaleString('fr-FR');
  const sel = m => '<label class="kcf kzR" data-m="' + m + '"><span class="kzH">À moins de ' + (m / 60) + ' h<b class="kzN" id="kzN' + m + '"></b></span><select id="kz' + m + '"' + (m === 180 && !h3 ? ' disabled' : '') + '>' + ZRINGS[m].map(([v, t]) => '<option value="' + v + '"' + (zSel[m] === v ? ' selected' : '') + '>' + t + '</option>').join('') + '</select></label>';
  return '<h3>Quelles communes ?</h3>' + sel(60) + sel(120) + sel(180) + '<button type="button" id="kzEd">Les choisir une par une sur la carte</button>'
    + '<h3>Des préfectures plus loin</h3>' + lockHtml('ch') + ZCH.map(([t, l]) => '<label class="kcf">' + l + '<select id="kzc' + t + '"' + (chOk ? '' : ' disabled') + '>' + ZCHV.map(([v, x]) => '<option value="' + v + '"' + ((zCh[t] || '-') === v ? ' selected' : '') + '>' + x + '</option>').join('') + '</select></label>').join('')
    + '<h3>Quelles communes d’abord ?</h3><button type="button" data-kcord="1">' + (window.KLorder && window.KLorder().path === 'ring' ? 'Les plus proches' : 'Les plus grandes') + '</button>'
    + (q && q.PZ && q.PZ.zone ? '<h3>Jouer une partie seulement</h3><button type="button" id="kzSub">' + (zc && zc.on ? nf(zc.n) + ' communes sur ' + nf(q.C.length) : 'Choisir une partie de ma zone') + '</button>' : '');
}
/* puts the sheet in one of its states: 'ask' or 'set' */
function zShow(st) {
  const u = $('#kzUi'); if (!u) return; const wel = !!$('#kcW'); u.dataset.st = st; u.innerHTML = st === 'ask' ? zAsk(wel) : zSet(wel); u.scrollTop = 0;
  if (st === 'set') { zpCount(); zpAbShow(); }
}
function zpShowSize() { for (const b of document.querySelectorAll('[data-kzs]')) { const z = ZSIZE.find(a => a[0] === b.dataset.kzs), lk = z[0] === '3' && !zHas('h3'); b.classList.toggle('lk', lk); b.setAttribute('aria-pressed', String(!lk && zSame(z[3], { ...zSel, 180: zpSel(180) }))); } }
const zScreen = head => '<div class="zwM"><canvas id="kzMap" aria-hidden="true"></canvas>' + head + '<p class="kzMs" id="kzMs" role="status" aria-live="polite"></p></div><div class="zwS" id="kzUi"></div>';
/* ---------- the map of that screen: France in the game's own colours, then the zone as an island around the commune. The outline is the IGN's
   drive-time zone of the size chosen (kept on the phone); the counts come from the department files, as when the zone is built. ---------- */
const ZPW = 262144, ZPF = [61 * 2048, 42 * 2048, 7 * 2048, 6 * 2048];   // ZPF: what fr/ile.webp and fr/france.webp cover
let ZP = null;
/* over the border: the IGN's drive times stop there, so ours are ready made (fr/tl, france/voisins/build_trajets.py), from the neighbouring
   countries to everywhere, and from the French départements near them to the neighbours. zAb: the zone goes over the border.
   A zone made before this existed has no `ab`: it stays French, whatever is built again from it, until the player asks. */
let zAb = true, zIxP = null;
const zIx = () => zIxP || (zIxP = fetch('fr/index.json').then(r => r.json()).catch(e => { zIxP = null; throw e; }));
const zDepOf = c => c.startsWith('97') ? c.slice(0, 3) : c.slice(0, 2);
/* {deps, m: {commune: minutes}} up to `max` minutes; null when the commune has no neighbour within 3 h */
async function zCross(home, max) {
  const ix = await zIx(), e = ix.deps.find(d => d.d === zDepOf(home)); if (!e || !e.tl) return null;
  const r = await fetch('fr/tl/' + e.d + '.json'); if (!r.ok) throw new Error('trajets');
  const j = await r.json(), s = j.o[home]; if (!s) return null;
  const deps = [], m = {}; let at = 0;
  for (const [d, n] of j.t) {
    const p = s.slice(at, at + n); at += n; const v = [...p].map(c => (c.charCodeAt(0) - 48) * j.s); if (!v.some(t => t && t <= max)) continue;
    const l = (await zDep(d)).c.map(r => r[0]).sort(); if (l.length !== n) continue;   // the communes changed since the times were made
    deps.push(d); l.forEach((c, k) => { if (v[k] && v[k] <= max) m[c] = Math.max(1, v[k] - 2); });
  }
  return deps.length ? { deps, m } : null;
}
/* the island and the communes of a zone that touches the border: the outline of its communes, as the game will draw it. raw: the IGN's zones (none from
   a neighbouring country) */
async function zpMix(me) {
  const ix = await zIx(), M = [60, 120, 180].filter(m => me.cc ? m < 180 || (zHas('h3') && zpSel(180) !== '-') : me.raw[m]), x = me.x, on = d => zAb || (d.p2 || '') === me.cc; if (!M.length) return;
  const big = me.cc ? null : me.raw[M[M.length - 1]], b = big && zpBB(big);
  const deps = ix.deps.filter(d => d.d.length === 2 && on(d) && ((x && x.deps.includes(d.d)) || (b && !d.p2 && d.box[0] < b[2] && d.box[2] > b[0] && d.box[1] < b[3] && d.box[3] > b[1])));
  const J = await Promise.all(deps.map(d => zDep(d.d).then(j => [d, j]))); if (ZP !== me) return;
  const L = { 60: [], 120: [], 180: [] }, all = []; me.band = new Map();
  for (const [d, j] of J) for (const r of j.c) {
    // t: our ready-made time (over the border, or between two French communes when the way through the neighbours is shorter); i: the IGN's zone
    const t = x && (d.p2 || me.cc || zAb) ? x.m[r[0]] : null, o = t == null ? 0 : M.find(m => t <= m) || 0, i = d.p2 || me.cc ? 0 : M.find(m => zpIn(r[3], r[4], me.raw[m])) || 0;
    const bd = r[0] === me.code ? 60 : o && i ? Math.min(o, i) : o || i; if (!bd) continue;
    all.push([r[3], r[4], r[2], r[0], r[1]]); me.band.set(r[0], bd); const s = window.KZ.ringsAbs(j.s[r[0]]); for (const m of M) if (bd <= m) L[m].push(s);
  }
  const km = window.KZ.kmPerUnit(me.Y); me.iso = {}; for (const m of M) me.iso[m] = window.KZ.island(L[m], km);
  me.pts = me.all = all; me.top = all.slice().sort((p, q) => q[2] - p[2]).slice(0, 400); me.seq = null; zpCount(); zpSoon();
}
/* « Avec le Luxembourg »: only where the border is within two hours */
function zpAbShow() {
  const e = $('#kzAb'); if (!e) return; const me = ZP, n = me && me.nb; e.hidden = !n; if (!n) return;
  e.setAttribute('aria-pressed', String(zAb)); e.querySelector('span').textContent = 'Avec ' + n;
}
function zAbFlip() { zAb = !zAb; const me = ZP; zpAbShow(); if (me && me.mix) zpMix(me).catch(() => {}); }
const zpLL = (X, Y) => [X / ZPW * 360 - 180, Math.atan(Math.sinh(Math.PI * (1 - 2 * Y / ZPW))) * 180 / Math.PI];
const zpXY = (lon, lat) => { const la = Math.max(-85, Math.min(85, lat)) * Math.PI / 180; return [(lon + 180) / 360 * ZPW, (1 - Math.asinh(Math.tan(la)) / Math.PI) / 2 * ZPW]; };
/* The IGN gives one address 5 requests a second (data.gouv.fr, « API Géoplateforme - Calcul d'isochrone/isodistance ») and refuses the rest for a
   while (429). A zone asks for its drive times three at a time: the small zones answer in a fifth of a second, so the last ones went over the limit,
   and the two quick retries fell in the refusal too: the full zone of a new player came a minute late, or « Construire ma zone » ended on an error.
   Two requests now leave a quarter of a second apart at least, and a refusal waits longer than a network hiccup before it asks again (25/12, evening). */
let zIsoAt = 0;
const zIsoTurn = () => { const n = Date.now(), t = Math.max(n, zIsoAt + 260); zIsoAt = t; return new Promise(r => setTimeout(r, t - n)); };
async function zIso(lon, lat, sec) {
  const u = 'https://data.geopf.fr/navigation/isochrone?point=' + lon.toFixed(5) + ',' + lat.toFixed(5) + '&resource=bdtopo-valhalla&costValue=' + sec + '&costType=time&profile=car&timeUnit=second&direction=departure&geometryFormat=geojson';
  for (let k = 0; k < 4; k++) {
    await zIsoTurn(); let full = false;
    try { const r = await fetch(u); if (r.ok) return (await r.json()).geometry; full = r.status === 429; } catch (e) {}
    if (k < 3) await new Promise(r => setTimeout(r, (full ? 3000 : 1500) * (k + 1)));
  }
  throw new Error('trajets');
}
// the IGN drive-time zones of 1, 2 and 3 h, kept on the phone: the preview and the zone builder share them
const isoKey = (code, m) => new Request('https://kelcoin.local/isog/' + code + '/' + m);
const isoWait = new Map();   // one request at a time for a zone: the preview and the builder wait for the same answer
function zIsoKept(code, lon, lat, m) {
  const k = code + '/' + m; let p = isoWait.get(k);
  if (!p) { p = zIsoGet(code, lon, lat, m).finally(() => isoWait.delete(k)); isoWait.set(k, p); }
  return p;
}
async function zIsoGet(code, lon, lat, m) {
  try { const c = await caches.open('kc-iso'), r = await c.match(isoKey(code, m)); if (r) return await r.json(); } catch (e) {}
  const g = await zIso(lon, lat, m * 60);
  try { await (await caches.open('kc-iso')).put(isoKey(code, m), new Response(JSON.stringify(g))); } catch (e) {}
  return g;
}
async function zpIso(code, X, Y, m) {
  const [lon, lat] = zpLL(X, Y), g = await zIsoKept(code, lon, lat, m), rings = [];
  for (const P of g.type === 'Polygon' ? [g.coordinates] : g.coordinates) for (const ring of P) {
    const out = []; let lx = 1e9, ly = 1e9;
    for (const [a, b] of ring) { const [x, y] = zpXY(a, b); if (Math.abs(x - lx) + Math.abs(y - ly) < 6) continue; out.push([Math.round(x), Math.round(y)]); lx = x; ly = y; }
    if (out.length > 3) rings.push(out);
  }
  return rings;
}
const zpIn = (x, y, rings) => { let c = false; for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [xi, yi] = r[i], [xj, yj] = r[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; } return c; };
const zpBB = rings => rings.flat().reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [1e9, 1e9, -1e9, -1e9]);
const zpMs = t => { const e = $('#kzMs'); if (e) e.textContent = t; };
const zpSel = m => m === 180 && !zHas('h3') ? '-' : zSel[m] || ZDEF[m];
async function zpStart(code) {
  if (!$('#kzMap')) return;
  if (!code) { ZP = null; zpDraw(); return; }
  if (ZP && ZP.code === code) { zpDraw(); zpCount(); return; }
  const me = ZP = { code, iso: {}, pts: null, tiles: new Map(), blink: 0, bm: 0 };
  zpMs(''); zpCount(); zpAbShow(); { const z = zInfo(); me.kept = z && z.home === code && !z.prov; zAb = me.kept ? !!z.ab : true; }
  const dep = zDepOf(code); let row = null;
  try { row = (await zDep(dep)).c.find(r => r[0] === code); } catch (e) {}
  if (ZP !== me) return;
  if (!row) { zpMs(''); return; }
  me.name = row[1]; me.X = row[3]; me.Y = row[4]; zpDraw();
  let bad = 0;
  // near a border, or beyond it
  try {
    const ix = await zIx(), p2 = d => (ix.deps.find(q => q.d === d) || {}).p2 || ''; me.cc = p2(dep); me.x = await zCross(code, 180); if (ZP !== me) return;
    const near = me.x && me.x.deps.filter(d => p2(d) !== me.cc && Object.keys(me.x.m).some(c => zDepOf(c) === d && me.x.m[c] <= 120)), PN = { L: 'le Luxembourg', B: 'la Belgique', '': 'la France' };
    if (near && near.length) { const w = [...new Set(near.map(d => PN[p2(d)[0] || '']))]; me.nb = w.length > 1 ? w.slice(0, -1).join(', ') + ' et ' + w[w.length - 1] : w[0]; }
    // under an hour, the other country is part of everyday life: it comes with the zone; under two, it is only offered; beyond, nothing is said of it
    if (!me.kept) zAb = !!near && near.some(d => Object.keys(me.x.m).some(c => zDepOf(c) === d && me.x.m[c] <= 60));
    me.mix = !!(me.cc || me.nb); zpAbShow();
  } catch (e) { if (ZP !== me) return; if (/^[A-Z]/.test(code)) { zpMs('Pas de réseau : les temps de trajet viendront plus tard.'); return; } }
  if (me.mix) {
    me.raw = {};
    if (!me.cc) await Promise.all([60, 120].map(m => zpIso(code, me.X, me.Y, m).then(r => { me.raw[m] = r; }, () => { bad = 1; })));
    if (ZP !== me) return; if (!bad) try { await zpMix(me); } catch (e) { bad = 1; }
    if (ZP !== me) return; if (bad) zpMs('Pas de réseau : les temps de trajet viendront plus tard.');
    me.ok3 = 1; zp3(me); return;
  }
  await Promise.all([60, 120].map(m => zpIso(code, me.X, me.Y, m).then(r => { if (ZP === me) { me.iso[m] = r; zpDraw(); } }, () => { bad = 1; })));
  if (ZP !== me) return;
  zpMs(bad ? 'Pas de réseau : les temps de trajet viendront plus tard.' : '');
  if (!bad) zpPts(me);
  me.ok3 = 1; zp3(me);
}
// the slowest zone, 3 h: only when it is chosen, and not at once (the setting may be about to change)
function zp3(me) {
  if (!me.ok3 || me.q3 || me.iso[180] || !zHas('h3') || zpSel(180) === '-') return;
  me.q3 = setTimeout(() => { me.q3 = 0; if (ZP !== me || !$('#kzMap') || zpSel(180) === '-') return;
    if (me.mix && me.cc) { zpMix(me).catch(() => {}); return; }
    me.q3 = 1; zpIso(me.code, me.X, me.Y, 180).then(r => { me.q3 = 0; if (ZP === me) { if (me.mix) { me.raw[180] = r; zpMix(me).catch(() => {}); return; } me.iso[180] = r; zpDraw(); zpPts(me); } }, () => { me.q3 = 0; }); }, 900);
}
// the communes in the bands: the department files that the biggest band touches
async function zpPts(me) {
  const big = me.iso[180] && zHas('h3') ? me.iso[180] : me.iso[120] || me.iso[60]; if (!big) return;
  const b = zpBB(big), ix = await (await fetch('fr/index.json')).json(), pts = [], seen = me.seenD || (me.seenD = new Set());
  const deps = ix.deps.filter(d => d.d.length === 2 && !d.p2 && d.box[0] < b[2] && d.box[2] > b[0] && d.box[1] < b[3] && d.box[3] > b[1] && !seen.has(d.d)).map(d => d.d);
  const all = me.all || (me.all = []);
  await Promise.all(deps.map(d => zDep(d).then(j => { seen.add(d); for (const r of j.c) if (r[3] >= b[0] && r[3] <= b[2] && r[4] >= b[1] && r[4] <= b[3]) all.push([r[3], r[4], r[2], r[0], r[1]]); }, () => {})));
  if (ZP !== me) return;
  me.pts = all; me.band = new Map(); me.top = all.slice().sort((p, q) => q[2] - p[2]).slice(0, 400); zpCount(); zpSoon();
}
// how many communes each setting brings: a commune belongs to the band of its smallest drive-time zone, and is in the zone when a
// band up to there takes its size (the zone builder's rule); the commune itself always is
function zpCount() {
  if (ZP) zp3(ZP); zpShowSize();
  const me = ZP, nf = n => n.toLocaleString('fr-FR'), put = (id, t) => { const e = $('#' + id); if (e) e.textContent = t; }, h3 = zHas('h3');
  { const e = $('#kzS3'); if (e) e.innerHTML = h3 ? '' : COINI(16) + nf(ZLOCK.h3[1]); } if (!h3) put('kzN180', 'à débloquer');
  if (!me || !me.pts || !me.iso[60] || !me.iso[120]) return zpSoon();
  const cnt = sel => {
    const rings = [60, 120, 180].filter(m => sel[m] !== '-').map(m => [m, +sel[m]]), n = { 60: 0, 120: 0, 180: 0 };
    for (const [x, y, p, c] of me.pts) {
      let bd = me.band.get(c);
      if (bd === undefined) { bd = zpIn(x, y, me.iso[60]) ? 60 : zpIn(x, y, me.iso[120]) ? 120 : h3 && me.iso[180] && zpIn(x, y, me.iso[180]) ? 180 : 0; me.band.set(c, bd); }
      if (bd && (c === me.code || rings.some(([mm, pp]) => bd <= mm && p >= pp))) n[bd]++;
    }
    return n;
  };
  const cur = { 60: zpSel(60), 120: zpSel(120), 180: zpSel(180) }, n = cnt(cur), tot = n[60] + n[120] + n[180], wait3 = cur[180] !== '-' && !me.iso[180];
  put('kzN60', nf(n[60])); put('kzN120', n[120] ? '+ ' + nf(n[120]) : ''); if (h3) put('kzN180', wait3 ? '…' : n[180] ? '+ ' + nf(n[180]) : '');
  for (const [k, , , sel] of ZSIZE) if (k !== '3' || (h3 && me.iso[180])) { const c = cnt(sel); put('kzS' + k, nf(c[60] + c[120] + c[180]) + ' communes'); }
  zpMs(wait3 ? '' : tot > 4000 ? 'Plus de 4 000 communes : c’est trop' : nf(tot) + ' communes');
  zpSoon();
}
/* the pictures of the map: the game's own map maker (tuiles.js), in a worker of its own, which keeps nothing */
let zpW = null; const zpT = new Map();
function zpTile(k) {
  let t = zpT.get(k); if (t) return t.b; zpT.set(k, t = { b: null });
  if (!zpW) { try { zpW = new Worker('tuiles.js'); zpW.onmessage = e => { const m = e.data, u = m.t === 'pic' && zpT.get(m.k); if (u && m.bmp) { if (u.b) u.b.close(); u.b = m.bmp; u.at = performance.now(); zpSoon(); } }; zpW.onerror = () => {}; zpW.postMessage({ t: 'zone', key: '', G: { live: { ox: 0, oy: 0, ext: ZPW, insets: [], dt: [] }, terr: null } }); } catch (e) { zpW = { postMessage() {}, terminate() {} }; } }
  zpW.postMessage({ t: 'get', l: [k.split('/').map(Number)] }); return null;
}
function zpEnd() { if (zpW) zpW.terminate(); zpW = null; for (const t of zpT.values()) if (t.b) t.b.close(); zpT.clear(); ZP = null; zpV = null; }
let zpFr = null, zpV = null;   // the pictures of France; the view [cx, cy, width] in map units, which follows its aim
function zpDraw() {
  const cv = $('#kzMap'), me = ZP && ZP.X != null ? ZP : null; if (!cv) return;
  const w = cv.clientWidth, h = cv.parentNode.clientHeight, H = cv.clientHeight, dpr = Math.min(2.5, window.devicePixelRatio || 1), still = matchMedia('(prefers-reduced-motion: reduce)').matches; if (!w || !h) return;   // the picture goes on behind the sheet: H; h is what one sees above it
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(H * dpr); }
  if (!zpFr) zpFr = ['ile', 'france'].map(n => { const i = new Image(); i.onload = zpSoon; i.src = 'fr/' + n + '.webp'; return i; });
  const g = cv.getContext('2d'), now = performance.now(), big = me && !me.game && ([180, 120, 60].find(m => zpSel(m) !== '-' && me.iso[m]) || 0), rg = big ? me.iso[big] : me && me.game ? me.own : null;
  // where to look: all of France, then around the commune, then the zone; the top of the map is under the title
  const top = Math.min(74, h * .2), b = !me ? [126900, 87450, 138200, 97200] : rg ? me.bb && me.bbO === rg ? me.bb : (me.bbO = rg, me.bb = zpBB(rg)) : me.game ? me.box : [me.X - 420, me.Y - 420, me.X + 420, me.Y + 420], m = me ? 1.12 : 1.02;
  const uw = Math.max((b[2] - b[0]) * m, (b[3] - b[1]) * m * w / Math.max(60, h - top - 26)), aim = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2 - (top - 26) / 2 * uw / w, uw];
  if (!zpV || still) zpV = { a: aim, b: aim, t: 0, v: aim };
  else if (aim.some((x, k) => Math.abs(x - zpV.b[k]) > uw * .002)) zpV = { a: zpV.v, b: aim, t: now, v: zpV.v };
  const u = Math.min(1, (now - zpV.t) / 900), e = u < .5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2, W = zpV.a[2] * Math.pow(zpV.b[2] / zpV.a[2], e), kk = Math.abs(zpV.a[2] - zpV.b[2]) < 1 ? e : (zpV.a[2] - W) / (zpV.a[2] - zpV.b[2]);
  const V = zpV.v = u >= 1 ? zpV.b : [zpV.a[0] + (zpV.b[0] - zpV.a[0]) * kk, zpV.a[1] + (zpV.b[1] - zpV.a[1]) * kk, W];
  const s = w / V[2], X = x => (x - V[0]) * s + w / 2, Y = y => (y - V[1]) * s + h / 2; let more = u < 1;
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.fillStyle = '#2aa7c9'; g.fillRect(0, 0, w, H); g.imageSmoothingQuality = 'high';
  const pic = (i, f) => { if (f > 0 && zpFr[i].complete && zpFr[i].naturalWidth) { g.globalAlpha = f; g.drawImage(zpFr[i], X(ZPF[0]), Y(ZPF[1]), ZPF[2] * s, ZPF[3] * s); g.globalAlpha = 1; } };
  pic(0, me ? 1 - u : 1); if (me) pic(1, Math.min(1, u * 1.6));   // the island of France, then the real map as one dives
  if (me && (u >= .55 || s > .05)) {
    const bs = w / zpV.b[2], z = Math.max(7, Math.min(10, Math.round(10 + Math.log2(bs * dpr)))), T = 256 * Math.pow(2, 10 - z), vb = zpV.b, need = [];
    for (let j = Math.floor((vb[1] - h / 2 / bs) / T); j <= Math.floor((vb[1] + ((w > 640 ? H : h) - h / 2) / bs) / T); j++) for (let i = Math.floor((vb[0] - w / 2 / bs) / T); i <= Math.floor((vb[0] + w / 2 / bs) / T); i++) need.push([i, j]);
    for (const [i, j] of need.sort((p, q) => Math.hypot(p[0] * T + T / 2 - me.X, p[1] * T + T / 2 - me.Y) - Math.hypot(q[0] * T + T / 2 - me.X, q[1] * T + T / 2 - me.Y))) {
      const k = z + '/' + i + '/' + j, im = zpTile(k); if (!im) continue; const f = Math.min(1, (now - zpT.get(k).at) / 250); if (f < 1) more = true;
      g.globalAlpha = f; g.drawImage(im, X(i * T), Y(j * T), T * s + .6, T * s + .6); g.globalAlpha = 1; }
  }
  if (rg) {
    // the island: what is outside fades into the sea, a white edge, its shadow below
    if (me.rg !== rg) { me.rg = rg; me.at = now; } const f = still ? 1 : Math.min(1, (now - me.at) / 600); if (f < 1) more = true;
    const path = dy => { const p = new Path2D(); for (const r of rg) { let lx = X(r[0][0]), ly = Y(r[0][1]); p.moveTo(lx, ly + dy); for (let k = 1; k < r.length; k++) { const x = X(r[k][0]), y = Y(r[k][1]); if (Math.abs(x - lx) + Math.abs(y - ly) < 2) continue; p.lineTo(x, y + dy); lx = x; ly = y; } p.closePath(); } return p; }, P = path(0);
    const out = new Path2D(); out.rect(-10, -10, w + 20, H + 20); out.addPath(P); g.globalAlpha = f; g.fillStyle = 'rgba(247,243,228,.72)'; g.fill(out, 'evenodd');
    g.save(); g.clip(out, 'evenodd'); g.lineJoin = 'round'; g.lineWidth = 4; for (const [y, c] of [[11, 'rgba(70,82,52,.30)'], [7, '#4d8a34'], [3.5, '#4d8a34']]) { const D = path(y); g.strokeStyle = g.fillStyle = c; g.stroke(D); g.fill(D, 'evenodd'); } g.restore();   // the edge of the home's island
    g.lineJoin = 'round'; g.strokeStyle = '#fffbe0'; g.lineWidth = 2.6; g.stroke(P); g.globalAlpha = 1;
  }
  // the communes learned (green), then those that would come first, lit one by one (yellow)
  const seq = me && (me.game || $('#kcW')) && u >= .8 ? zpSeq(me) : null;
  if (seq) {
    if (!me.seqAt) me.seqAt = now; const t = still ? 1e9 : now - me.seqAt, st = Math.min(40, 1500 / seq.length);
    const dot = (p, r, c) => { g.beginPath(); g.arc(X(p[0]), Y(p[1]), r, 0, 7); g.fillStyle = c; g.fill(); g.stroke(); };
    g.strokeStyle = '#fff'; g.lineWidth = 1.2; for (const p of me.done || []) dot(p, 3.4, '#2f7d24');
    g.strokeStyle = '#7a4a00'; g.lineWidth = 1.4; seq.forEach((p, k) => { const f = Math.min(1, (t - k * st) / 220); if (f > 0) dot(p, (zOrd !== 'lvl' ? 4 : p[2] >= 50000 ? 7.5 : p[2] >= 20000 ? 5.8 : p[2] >= 10000 ? 4.6 : 3.6) * (f < .7 ? f / .7 * 1.35 : 1.35 - (f - .7) / .3 * .35), '#ffc21a'); });
    if (t < seq.length * st + 260) more = true;
  }
  if (me) {
    // the names of the biggest towns of the zone, then the commune with its pin, which falls into place
    const tw = [], hit = a => tw.some(o => a[0] < o[2] && a[2] > o[0] && a[1] < o[3] && a[3] > o[1]), px = X(me.X), py = Y(me.Y), name = me.name || '';
    g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
    const put = (t, x, y, f) => { g.font = f; g.strokeStyle = 'rgba(255,255,255,.95)'; g.lineWidth = 4; g.strokeText(t, x, y); g.fillStyle = '#17323e'; g.fillText(t, x, y); };
    g.font = "400 17px 'Lilita One',Nunito,sans-serif"; const nw = g.measureText(name).width / 2; if (!me.nopin) tw.push([px - nw - 5, py + 4, px + nw + 5, py + 26], [px - 17, py - 42, px + 17, py + 4]); tw.push([0, 0, w, me.game ? 60 : top], [w / 2 - 80, h - 36, w / 2 + 80, h]);
    // the window of the order, « les plus proches »: the towns one can start from are buttons, the one chosen has the pin
    if (me.game && !me.nopin && u >= 1) {
      me.chips = []; g.font = "400 14.5px 'Lilita One',Nunito,sans-serif";
      for (const [x, y, , c, t] of me.top.slice().sort((a, b) => (b[3] === me.home) - (a[3] === me.home))) {   // home first, then the biggest
        if (me.chips.length >= 7) break; if (c === me.code) continue; const l = g.measureText(t).width / 2 + 10, px = X(x), py = Y(y);
        for (const [ox, oy] of [[0, 0], [0, 26], [0, -26], [-l - 8, 0], [l + 8, 0], [-l, 24], [l, 24]]) {   // a little aside when the place is taken
          const ax = Math.max(l + 6, Math.min(w - l - 6, px + ox)), ay = py + oy, bx = [ax - l, ay - 15, ax + l, ay + 17];
          if (Math.abs(ax - px) > l + 12 || bx[3] > h - 78 || hit([bx[0] - 4, bx[1] - 3, bx[2] + 4, bx[3] + 3])) continue; tw.push(bx); me.chips.push([...bx, c]);
          if (ox || oy) { g.beginPath(); g.arc(px, py, 4, 0, 7); g.fillStyle = '#14637a'; g.fill(); g.strokeStyle = '#fff'; g.lineWidth = 1.6; g.stroke(); }
          const p = (dy, col) => { g.beginPath(); g.roundRect(bx[0], bx[1] + dy, 2 * l, 28, 10); g.fillStyle = col; g.fill(); }; p(4, '#14637a'); p(0, '#fff'); g.fillStyle = '#14637a'; g.fillText(t, ax, ay); break;
        }
      }
    }
    else if (me.top && rg && u >= 1) { g.font = '800 12.5px Nunito,sans-serif'; let n = 0; for (const [x, y, , c, t] of me.top) { if (n >= 12) break; if (c === me.code && !me.nopin) continue; const ax = X(x), ay = Y(y), l = g.measureText(t).width / 2 + 5, bx = [ax - l, ay - 5, ax + l, ay + 21]; if (bx[0] < 4 || bx[2] > w - 4 || bx[3] > h - 4 || hit(bx) || !zpIn(x, y, rg)) continue; tw.push(bx); n++; g.beginPath(); g.arc(ax, ay, 3, 0, 7); g.fillStyle = '#17323e'; g.fill(); put(t, ax, ay + 13, g.font); } }
    if (me.nopin) { if (more) zpSoon(); return; }
    if (!me.pin) me.pin = now; const f = still ? 1 : Math.min(1, Math.max(0, (now - me.pin - 550) / 420)), dy = (1 - Math.pow(f, 2)) * -160; if (f < 1) more = true;
    if (f > 0) { g.save(); g.translate(px, py + dy); g.scale(1.35, 1.35); const q = new Path2D('M0 0C-4 -7 -11 -12 -11 -18a11 11 0 1 1 22 0c0 6-7 11-11 18z'); g.lineWidth = 3.4; g.strokeStyle = '#fff'; g.stroke(q); g.fillStyle = '#ff4d5e'; g.fill(q); g.beginPath(); g.arc(0, -18, 4, 0, 7); g.fillStyle = '#fff'; g.fill(); g.restore(); }
    if (f >= 1) put(name, px, py + 15, "400 17px 'Lilita One',Nunito,sans-serif");
  }
  if (more) zpSoon();
}
let zpRaf = 0; const zpSoon = () => { if (!zpRaf) zpRaf = requestAnimationFrame(() => { zpRaf = 0; zpDraw(); }); };
function zpWire(d) {
  d.addEventListener('change', e => { const t = e.target, m = +(t.id || '').replace(/^kz/, ''); if (m === 60 || m === 120 || m === 180) { zSel[m] = t.value; zpCount(); } else if (/^kzc[pgs]$/.test(t.id || '')) zCh[t.id[3]] = t.value; });
  d.addEventListener('input', zInput); d.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); zEnter(e); } });
  const o = new ResizeObserver(() => zpSoon()); o.observe(d.querySelector('.zwM'));
  loadNames().catch(() => {});
}
/* what the zone fields do, in the account window and in the welcome window */
function zClick(b) {
  if (b.dataset.kzbuy) zBuy(b.dataset.kzbuy);
  else if (b.dataset.ord) ordPick(b.dataset.ord);
  else if (b.id === 'kzGo') zBuild();
  else if (b.id === 'kzEd') zEditMap();
  else if (b.id === 'kzAb') zAbFlip();
  else if (b.id === 'kzCh') { zShow('ask'); $('#kzQ').focus(); }
  else if (b.id === 'kzBk') zShow('set');
  else if (b.id === 'kzAll') { zAll = !zAll; b.setAttribute('aria-expanded', String(zAll)); $('#kzMore').hidden = !zAll; if (zAll) $('#kzMore').scrollIntoView({ block: 'start', behavior: 'smooth' }); }
  else if (b.dataset.kzs) {
    const z = ZSIZE.find(a => a[0] === b.dataset.kzs); if (z[0] === '3' && !zHas('h3')) { $('#kzLk').innerHTML = lockHtml('h3'); return; }
    $('#kzLk').innerHTML = ''; zSel = { ...z[3] }; for (const m of [60, 120, 180]) { const e = $('#kz' + m); if (e) e.value = zSel[m]; } zpCount();
  }
  else if (b.dataset.kz) { zPick = (names || []).find(a => a[0] === b.dataset.kz) || null; if (zPick) { if (document.activeElement) document.activeElement.blur(); zShow('set'); zpStart(zPick[0]); } }
}
const zInput = e => { if (e.target.id !== 'kzQ') return; loadNames().then(zList, () => zmsg('La liste des communes n’a pas pu être chargée.', 1)); };
const zEnter = e => { if (e.key === 'Enter' && e.target.id === 'kzQ') { e.preventDefault(); const f = $('#kzL [data-kz]'); if (f) f.click(); } };
function zList() {
  const q = normN($('#kzQ').value), L = $('#kzL'); if (!L) return;
  if (q.length < 2 || !names) { L.innerHTML = ''; return; }
  // the name itself, then those that begin so, then those that hold it; a postcode works too
  const num = /^\d+$/.test(q), H = [[], [], []];
  for (const a of names) { const k = num ? (a[4] && a[4].startsWith(q) ? 1 : -1) : (a[5] === q || a[6] === q) && !H[0].length ? 0 : a[5].startsWith(q) || (a[6] && a[6].startsWith(q)) ? 1 : q.length > 3 && a[5].includes(q) ? 2 : -1; if (k >= 0 && H[k].length < 6) H[k].push(a); }
  const hits = H[0].concat(H[1]).sort((a, b) => b[3] - a[3]), x = H[0][0]; hits.length = Math.min(6, hits.length); if (x && !hits.includes(x)) hits[hits.length - 1] = x; hits.push(...H[2].slice(0, 6 - hits.length));
  L.innerHTML = hits.map(a => '<button type="button" data-kz="' + a[0] + '">' + '<b>' + esc(a[1]) + '</b> <small>' + (a[7] ? esc(a[7]) + ' · ' : '') + esc(a[2]) + '</small></button>').join('') || '<p class="sub">Aucune commune de ce nom.</p>';
}
/* the recipe of a zone (its commune, its settings, the communes added or removed by hand): what the account keeps */
const zRec = z => z ? { v: 1, home: z.home, name: z.name, sel: z.sel, ch: z.ch || null, add: z.add || [], del: z.del || [], ...(z.list ? { list: z.list } : {}), ...(z.ab ? { ab: 1 } : {}), at: z.at || 0 } : { v: 1, off: 1, at: ls.get('kcZoneOff') || 0 };
const zKey = r => r.off ? 'off' : JSON.stringify([r.home, r.sel, r.ch || null, (r.add || []).slice().sort(), (r.del || []).slice().sort(), ...(r.list ? r.list : []), ...(r.ab ? ['ab'] : [])]);
const zRings = sel => [60, 120, 180].filter(m => sel[m] != null && sel[m] !== '-').map(m => [m, +sel[m]]);
/* builds a zone from a recipe, keeps it on this device (and in the account), and reloads the game on it */
/* mode: none, the zone is kept and the page reloads; 'quick', the first zone of a new player (a few seconds, kept, reload);
   'bg', the full zone made while the player plays on the first one, kept aside (zone-full.json) until the next loading */
// these times are kept online only by a database with kc_export (NOTES.md, 24/12)
async function privateTimes() { if (ls.get('kcSrv2')) return true; try { await rpc('kc_export', {}); ls.set('kcSrv2', 1); return true; } catch (e) { return false; } }
const tkey = o => new Request('https://kelcoin.local/trajets/' + o);
// drive times already known: on this phone first, else kept by the account from another device
async function zTimes(o) {
  try { const c = await caches.open('kc-iso'), r = await c.match(tkey(o)); if (r) return await r.json(); } catch (e) {}
  if (S && !lost) { try { const t = await rpc('kc_trajet', { p_origine: o }); if (t) { try { await (await caches.open('kc-iso')).put(tkey(o), new Response(JSON.stringify(t))); } catch (e) {} return t; } } catch (e) {} }
  return null;
}
const zDep = async d => { const r = await fetch('fr/d' + d + '.json'); if (!r.ok) throw new Error('département ' + d); return r.json(); };
/* a zone made before the territory existed (the lit part of the map, with its white edge): made now, quietly, from what is known */
async function zTerrUp() {
  try {
    const z = zInfo(); if (!z || z.prov || !window.KZ || !window.KZ.territory || !window.caches) return;
    const c = await caches.open('kc-zone'), r = await c.match('zone.json'); if (!r) return;
    const j = await r.json(); if (!j || !j.G || !j.G.live || j.G.terr || j.prov) return;
    let t = await window.KZ.territory({ G: j.G, home: z.home, rings: zRings(z.sel), getTimes: zTimes, loadDep: zDep,
      loadChefShapes: async () => { const q = await fetch('fr/chefsS1.json'); if (!q.ok) throw new Error('préfectures'); return q.json(); } }).catch(() => null);
    if (!t) {   // the drive times are no longer on this phone: the IGN drive-time zone says how far it goes
      const h = j.G.communes.find(c => c.c === z.home), L = j.G.live; if (!h) return;
      t = (await zpIso(z.home, h.x + L.ox, h.y + L.oy, Math.max(60, ...zRings(z.sel).map(r => r[0])))).map(r => 'M' + r.map(([x, y]) => +(x - L.ox).toFixed(1) + ' ' + +(y - L.oy).toFixed(1)).join('L') + 'Z').join('');
    }
    if (!t) return;
    const z2 = zInfo(); if (!z2 || z2.at !== z.at || z2.home !== z.home) return;   // the zone changed meanwhile
    j.G.terr = t; await c.put('zone.json', new Response(JSON.stringify(j), { headers: { 'Content-Type': 'application/json' } }));
    if (window.KLterr) window.KLterr(t);
  } catch (e) {}
}
async function zRun(rec, msg, mode) {
  const index = await (await fetch('fr/index.json')).json();
  const res = await window.KZ.build({ home: rec.home, index, rings: zRings(rec.sel), chefTiers: rec.ch || null, add: rec.add || [], del: rec.del || [], list: rec.list || null, ab: !!rec.ab, loadCross: zCross, quick: mode === 'quick' ? { km: 35, n: 24 } : null,
    getTimes: zTimes,
    putTimes: async (o, t) => {
      try { await (await caches.open('kc-iso')).put(tkey(o), new Response(JSON.stringify(t))); } catch (e) {}
      if (S && !lost && await privateTimes()) rpc('kc_trajet_put', { p_origine: o, p_data: t }).catch(() => {});
    },
    loadDep: zDep,
    loadChefs: async () => { const r = await fetch('fr/chefs1.json'); if (!r.ok) throw new Error('préfectures'); return r.json(); },
    loadChefShapes: async () => { const r = await fetch('fr/chefsS1.json'); if (!r.ok) throw new Error('préfectures'); return r.json(); },
    loadDepOutlines: async () => { const r = await fetch('fr/deps1.json'); if (!r.ok) throw new Error('départements'); return r.json(); },
    chefTimes: async (o, pts) => zChefTimes(o, pts, tkey),
    fetchIso: async (lon, lat, sec) => sec % 3600 === 0 ? zIsoKept(rec.home, lon, lat, sec / 60) : zIso(lon, lat, sec),
    onStep: (what, f) => msg((what === 'trajets' ? 'Calcul des temps de trajet… ' : what === 'chefs' ? 'Trajets vers les préfectures… ' : 'Chargement des communes… ') + Math.round(f * 100) + ' %') });
  const n = res.G.communes.length;
  if (n > 4000) throw new Error('trop');
  const z = { home: rec.home, name: rec.name, n, sel: rec.sel, ch: rec.ch || null, add: rec.add || [], del: rec.del || [], ...(rec.list ? { list: rec.list } : {}), ...(rec.ab ? { ab: 1 } : {}), at: rec.at || Date.now() };
  const c = await caches.open('kc-zone'), body = () => new Response(JSON.stringify(res), { headers: { 'Content-Type': 'application/json' } });
  if (mode === 'bg') {
    const cur = zInfo(); if (!cur || cur.at !== z.at || cur.home !== z.home) return 0;   // the zone changed meanwhile
    await c.put('zone-full.json', body()); ls.set('kcZone', z);
    if (S) put('zone', 'set', zRec(z));
    return n;
  }
  if (mode === 'quick') { res.prov = 1; z.prov = 1; }
  await c.delete('zone-full.json'); await c.put('zone.json', body());
  try { window.KCG && (await window.KCG.flush()); } catch (e) {}
  try { const q = window.__quiz; if (q && q.G1 && q.G1.zone) { const g = q.G1; g.zone = null; q.G1 = g; q.saveG(); } } catch (e) {}
  ls.set('kcZone', z); zSess(); ls.set('kcZoneOff', null);
  if (S && mode !== 'quick') { put('zone', 'set', zRec(z)); await drain(3000); }
  msg(mode === 'quick' ? 'C’est parti ! Chargement…' : 'Zone prête : ' + n.toLocaleString('fr-FR') + ' communes. Chargement…'); reloadQuiet();
  return n;
}
/* drive times from home to the prefectures and sub-prefectures (OSRM, 1 departure to 90 arrivals a request), kept on the phone */
async function zChefTimes(o, pts, tkey) {
  const key = tkey('chefs-' + o); let have = {};
  try { const c = await caches.open('kc-iso'), r = await c.match(key); if (r) have = await r.json(); } catch (e) {}
  const need = pts.filter(p => !(p.c in have));
  for (let k = 0; k < need.length; k += 90) {
    const part = need.slice(k, k + 90), src = pts.home;
    const u = 'https://router.project-osrm.org/table/v1/driving/' + [src, ...part.map(p => [p.lon, p.lat])].map(([a, b]) => a.toFixed(5) + ',' + b.toFixed(5)).join(';') + '?sources=0&annotations=duration';
    let j = null;
    for (let t = 0; t < 3 && !j; t++) { try { const r = await fetch(u); if (r.ok) j = await r.json(); } catch (e) {} if (!j) await new Promise(r => setTimeout(r, 1500 * (t + 1))); }
    if (!j || j.code !== 'Ok') throw new Error('trajets');
    part.forEach((p, q) => { const d = j.durations[0][q + 1]; have[p.c] = d == null ? null : Math.max(1, Math.round(d / 60)); });
    if (pts.onStep) pts.onStep((k + part.length) / need.length);
    await new Promise(r => setTimeout(r, 1100));   // the public OSRM server asks for one request a second at most
  }
  try { await (await caches.open('kc-iso')).put(key, new Response(JSON.stringify(have))); } catch (e) {}
  return have;
}
async function zBuild(quick) {
  if (zBusy) return;
  if (!zPick) { const z = zInfo(); if (z) zPick = [z.home, z.name]; }
  if (!zPick) { zmsg('Choisis d’abord ta commune dans la liste.', 1); return; }
  if (!window.KZ || !window.caches) { zmsg('Ce téléphone ne permet pas de construire une zone.', 1); return; }
  const sel = {}; for (const m of [60, 120, 180]) sel[m] = zpSel(m);
  const ch = {}; if (zHas('ch')) for (const t of ['p', 'g', 's']) if (zCh[t] && zCh[t] !== '-') ch[t] = zCh[t];
  const cur = zInfo(), same = cur && !cur.list && cur.home === zPick[0];
  const rec = { home: zPick[0], name: zPick[1], sel, ch: Object.keys(ch).length ? ch : null, add: same ? (zEdit ? zEdit.add : cur.add || []) : [], del: same ? (zEdit ? zEdit.del : cur.del || []) : [], ...(zAb && ZP && ZP.code === zPick[0] && ZP.mix !== false ? { ab: 1 } : {}), at: Date.now() };
  zBusy = true; $('#kzGo').disabled = true; document.body.classList.add('zbusy');
  const B = $('#kzGo'), lab = B.textContent, say = (t, bad) => { zmsg(bad ? t : '', bad); if (bad) return; const f = /(\d+) %/.exec(t), c = /communes/.test(t) && f; B.querySelector('i').style.width = (c ? 60 + f[1] * .4 : f ? f[1] * .6 : /prête|parti/.test(t) ? 100 : 4) + '%'; B.querySelector('span').textContent = /prête|parti/.test(t) ? 'Prêt !' : 'Ton île se dessine…'; };
  say('');
  try {
    let done = false;
    if (quick === true) try { await zRun(rec, say, 'quick'); done = true; } catch (e) { say(''); }   // else: the usual way
    if (!done) await zRun(rec, say);
  }
  catch (e) {
    B.querySelector('i').style.width = 0; B.querySelector('span').textContent = lab; zBusy = false;
    zmsg(e.message === 'trop' ? 'Cette zone compte trop de communes : choisis une taille plus petite.'
      : e.message === 'trajets' || e.message === 'Failed to fetch' ? 'Le calcul des temps de trajet n’a pas répondu : vérifie le réseau et réessaie.'
      : e.message === 'zone trop petite' ? 'Moins de 10 communes avec ces réglages : ouvre un peu la zone.' : 'La zone n’a pas pu être construite (' + e.message + ').', 1);
  }
  zBusy = false; document.body.classList.remove('zbusy'); const b = $('#kzGo'); if (b) b.disabled = false;
}
/* the map editor (live.js): the communes touched go into the recipe (add, del), and the zone is rebuilt as usual */
function zEditMap() {
  if (!window.KLedit || !window.KZ || !window.caches) { zmsg('Ce téléphone ne permet pas de modifier la zone.', 1); return; }
  const z = zInfo(), b = z || { home: '19031', name: 'Brive-la-Gaillarde', sel: ZDEF, ch: null, add: [], del: [] };
  for (const id of ['#kcD', '#kcZ']) { const d = $(id); if (d && d.open) d.close(); }
  window.KLedit.start({ home: b.home, add: b.add || [], del: b.del || [], onOk: async (add, del, say) => {
    if (zBusy) return; zBusy = true; say('Construction de ta zone…');
    try { await zRun({ home: b.home, name: b.name, sel: b.sel, ch: b.ch || null, add, del, list: b.list, ab: b.ab, at: Date.now() }, say); }
    catch (e) {
      zBusy = false;
      throw new Error(e.message === 'trop' ? 'Cette zone compte trop de communes : retires-en quelques-unes.' : e.message === 'zone trop petite' ? 'Il faut garder au moins 10 communes.'
        : 'La zone n’a pas pu être construite : vérifie le réseau et réessaie.');
    }
  } });
}
/* the zone of the account, when this device opens: rebuilt here if it is newer than this device's one (the drive times are shared, it is quick) */
let zFromAcc = false;
function zBanner(t, bad) {
  let b = $('#kcZb'); if (!b) { b = document.createElement('div'); b.id = 'kcZb'; b.setAttribute('role', 'status'); document.body.appendChild(b); }
  b.textContent = t || ''; b.hidden = !t; b.classList.toggle('bad', !!bad);
}
async function zRemote(d) {
  if (!d || d.v !== 1 || zFromAcc || zBusy) return;
  const loc = zRec(zInfo());
  if (zKey(d) === zKey(loc)) return;
  if ((d.at || 0) <= (loc.at || 0)) { if (loc.at) put('zone', 'set', loc); return; }   // this device chose last: the account follows it
  zFromAcc = true;
  if (d.off) { ls.set('kcZoneOff', d.at); localStorage.removeItem('kcZone'); zSess(); try { await caches.delete('kc-zone'); } catch (e) {} reloadQuiet(); return; }
  if (!window.KZ || !window.caches) return;
  zBusy = true; zBanner((d.list ? 'Ta liste de communes' : 'Ta zone autour ' + zDe(d.name)) + ' arrive depuis ton compte…');
  try { await zRun(d, t => zBanner(t)); }
  catch (e) { zBanner((d.list ? 'Ta liste de communes' : 'Ta zone autour ' + zDe(d.name)) + ' n’a pas pu venir de ton compte : elle sera réessayée à la prochaine ouverture.', 1); setTimeout(() => zBanner(''), 8000); }
  zBusy = false;
}

function build() {
  if ($('#kcD')) return;
  const d = document.createElement('dialog'); d.id = 'kcD';
  d.innerHTML = '<form method="dialog" id="kcF" novalidate><div class="dh"><button value="x" aria-label="Retour"><svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg></button><h2>Mon compte</h2></div><div class="cd"><section id="kcAccS"></section>'
    + '<p class="sub" id="kcMsg" role="status" aria-live="polite"></p></div>'
    + '<div class="cd"><h3>Ma zone</h3><p class="sub" id="kcZsum"></p><div class="kcrow"><button type="button" id="kcZoneB">Changer</button></div></div>'
    + '<div class="cd"><h3>Sauvegarde</h3>'
    + '<div class="kcrow"><button type="button" id="kcExp">Exporter</button><button type="button" id="kcImpB" aria-expanded="false">Importer</button></div>'
    + '<div id="kcImp" hidden><textarea id="kcCode" rows="4" placeholder="Colle ici le code (il commence par KC1.)" aria-label="Code d’une progression"></textarea>'
    + '<p class="sub" id="kcIM" role="status" aria-live="polite"></p><div class="kcrow"><label class="kcfile"><span>Depuis un fichier</span><input type="file" id="kcFile" accept=".txt,.json,text/plain,application/json"></label><button type="button" id="kcGo" class="go">Importer</button></div></div></div>'
    + '<div class="cd" id="kcInst" hidden><h3>Sur ton téléphone</h3><div class="kcrow"><button type="button" id="kcInstB" class="go">Installer Oukcé</button></div></div>'
    + '<p class="sub kcsrc">Oukcé · version ' + esc(window.KC_V || 'locale') + '. Communes : © IGN, Insee ; Belgique et Luxembourg : © les contributeurs d’OpenStreetMap, Registre national belge, Statec. Fond de carte : © IGN. Bourgs et temps de trajet : © les contributeurs d’OpenStreetMap (calcul OSRM). <a href="confidentialite.html" target="_blank" rel="noopener">Confidentialité et mentions légales</a></p>'
    + '</form>';
  document.body.appendChild(d);
  d.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    const id = b.id;
    if (id !== 'kcOut' && id !== 'kcDel' && sure) { sure = ''; paint(); }
    if (id === 'kcSend') sendCode();
    else if (id === 'kcOk') checkCode();
    else if (id === 'kcAgain') { if (cool <= Date.now()) sendCode(); }
    else if (id === 'kcBack') { step = 'email'; msg(''); paint(); }
    else if (id === 'kcData') saveData();
    else if (id === 'kcOut') leave('out');
    else if (id === 'kcDel') leave('del');
    else if (id === 'kcExp') { const bk = document.getElementById('bkBtn'); if (bk) bk.click(); }
    else if (id === 'kcImpB') { const w = $('#kcImp'); w.hidden = !w.hidden; b.setAttribute('aria-expanded', String(!w.hidden)); if (!w.hidden) $('#kcCode').focus(); }
    else if (id === 'kcGo') doImport();
    else if (id === 'kcInstB') install();
    else if (id === 'kcZoneB') { d.close(); openZone(); }
  });
  d.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return;
    e.preventDefault();
    if (e.target.id === 'kcEm') sendCode(); else if (e.target.id === 'kcCd') checkCode();
  });
  d.addEventListener('input', e => { if (e.target.id === 'kcCode' && (pend || pendZ)) { pend = pendZ = null; $('#kcGo').textContent = 'Importer'; imsg(''); } });
  $('#kcFile').addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0]; if (!f) return;
    if (f.size > 3e6) { imsg('Ce fichier est trop gros pour être une progression.', 1); return; }
    $('#kcCode').value = (await f.text()).trim(); pend = null; readImport();
  });
  d.addEventListener('close', () => { sure = ''; pend = pendZ = null; setTimeout(welcome, 400); });
}
function openAcc() {
  if (zBusy) return; welClose(); build(); sure = ''; msg('');
  const d = $('#kcD'); if (!d.open) d.showModal();
  $('#kcInst').hidden = !bip; $('#kcAccS').dataset.h = ''; paint();
  const zs = $('#kcZsum'); if (zs) zs.textContent = zSummary();
  if (S && !lost) { pull(); if (!busy) push(); }
}
/* ---------- the zone window: Réglages › Ma zone de jeu, Profil › Ma zone, the account window ---------- */
const zSummary = () => { const z = zInfo(); return z ? (z.list ? 'Ma liste' : 'Autour ' + zDe(z.name)) + ' · ' + z.n.toLocaleString('fr-FR') + ' communes' : 'Autour de Brive-la-Gaillarde'; };
/* changing the order later: the same two pictures, over the player's own zone. Green: what is learned already; yellow: what would come first.
   With « les plus proches », a touch on another town starts from there. Nothing to load: the zone is the one in the game. */
let ordAt = null;
function ordSee() {
  const me = ZP; if (!me || !me.game) return; const q = window.__quiz, near = zOrd === 'ring', c = q.C.find(c => c.c === (near ? ordAt : me.home));
  if (me.code !== c.c || me.nopin === near) me.pin = 0;
  me.code = c.c; me.name = c.n; me.X = c.x + me.ox; me.Y = c.y + me.oy; me.nopin = !near; me.seq = null; me.seqAt = 0;
  const s = document.querySelector('#kcO [data-ord=ring] small'); if (s) s.textContent = near || me.hubs.length < 2 ? zDe(q.C.find(c => c.c === ordAt).n) : 'd’une ville au choix';
  zpMs(near && me.hubs.length > 1 ? 'Touche une ville pour partir de là' : ''); zpSoon();
}
function openOrder() {
  const q = window.__quiz; if (zBusy || $('#kcW') || $('#kcO') || !q || !q.C || !q.C.length || !window.KLorder) return;
  for (const id of ['#kcZ', '#kcD', '#setD']) { const x = $(id); if (x && x.open) x.close(); }
  const go = () => {
    const o = window.KLorder(), G = q.G, L = G.live, ox = L.ox, oy = L.oy, row = c => [c.x + ox, c.y + oy, c.p, c.c, c.n], C = q.C, rings = [];
    zOrd = o.path; ordAt = o.from;
    for (const t of String(G.terr || '').split(/z/i)) {   // the outline, in steps (l, zone.js) or in places (L, zTerrUp)
      const a = []; let x = 0, y = 0; for (const m of t.matchAll(/([MLl]) ?(-?[\d.]+)[ ,](-?[\d.]+)/g)) { if (m[1] === 'l') { x += +m[2]; y += +m[3]; } else { x = +m[2]; y = +m[3]; } a.push([x + ox, y + oy]); }
      if (a.length > 2) rings.push(a);
    }
    const land = C.filter(c => !c.om), xs = land.map(c => c.x + ox), ys = land.map(c => c.y + oy), hubs = (G.hubs || []).map(h => C[h.i]).filter(c => c && !c.om), home = C.find(c => c.c === L.home) || C.find(c => c.c === o.from);
    if (!hubs.includes(home)) hubs.push(home);
    const d = document.createElement('dialog'); d.id = 'kcO'; d.className = 'zw'; d.setAttribute('aria-label', 'Quelles communes d’abord ?');
    d.innerHTML = zScreen('<div class="zwH"><button type="button" id="kzX" aria-label="Fermer">' + ICX + '</button></div>'); document.body.appendChild(d);
    $('#kzUi').innerHTML = ordCards(C.find(c => c.c === ordAt).n) + (o.learned ? '<p class="zwK">' + (o.learned > 1 ? 'Tu gardes tes ' + o.learned.toLocaleString('fr-FR') + ' communes apprises.' : 'Tu gardes ta commune apprise.') + '</p>' : '') + '<div class="zwB"><button type="button" id="ordGo" class="zwG"><span>C’est parti !</span></button></div>';
    ZP = { game: 1, code: '', home: home.c, ox, oy, iso: {}, own: rings.length ? rings : null, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], blink: 0, top: hubs.map(row).sort((a, b) => b[2] - a[2]), hubs: hubs.map(row),
      ids: (v, code) => window.KLorderIds(v, code).map(i => C[i]).filter(c => !c.om && !q.P.cards[c.c]).map(row), done: land.filter(c => q.P.cards[c.c]).map(row) };
    new ResizeObserver(() => zpSoon()).observe(d.querySelector('.zwM'));
    d.querySelector('.zwM').addEventListener('click', e => {
      if (e.target.closest('button') || zOrd !== 'ring' || !zpV || !ZP) return;
      const w = $('#kzMap').clientWidth, h = d.querySelector('.zwM').clientHeight, s = w / zpV.v[2], r = $('#kzMap').getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top; let best = null, bd = 60; const chip = (ZP.chips || []).find(b => x > b[0] - 6 && x < b[2] + 6 && y > b[1] - 7 && y < b[3] + 7);
      if (chip) best = ZP.hubs.find(a => a[3] === chip[4]); else for (const a of ZP.hubs) { const m = Math.hypot((a[0] - zpV.v[0]) * s + w / 2 - x, (a[1] - zpV.v[1]) * s + h / 2 - y); if (m < bd) { bd = m; best = a; } }
      if (best && best[3] !== ordAt) { ordAt = best[3]; ordSee(); }
    });
    d.addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return;
      if (b.id === 'kzX') d.close(); else if (b.dataset.ord) ordPick(b.dataset.ord);
      else if (b.id === 'ordGo') { window.KLsetPath(zOrd, ordAt); d.close(); } });
    d.addEventListener('close', () => { zpEnd(); d.remove(); });
    d.showModal(); ordSee();
  };
  if ($('#kcZ')) setTimeout(go, 60); else go();   // the zone window clears its map as it closes
}
/* grow: the zone is all learned, the window opens on the next size up, ready to be built */
const zBigger = s => { const o = { ...s }, up = (m, L) => { const k = L.indexOf(o[m]); if (k < 0 || k === L.length - 1) return false; o[m] = L[k + 1]; return true; };
  return up(60, ['2000', '1000', '500', '0']) || up(120, ['-', '10000', '5000', '2000', '1000', '500']) || zHas('h3') && up(180, ['-', '50000', '20000', '10000']) ? o : s; };
function openZone(grow) {
  const s = document.getElementById('setD'); if (s && s.open) s.close(); const a = $('#kcD'); if (a && a.open) a.close();
  if ($('#kcW')) return; const z = zInfo(); if (!z && !played()) return welcome(true);
  const old = $('#kcZ'); if (old) { if (zBusy) return; old.remove(); }
  const d = document.createElement('dialog'); d.id = 'kcZ'; d.className = 'zw';
  d.innerHTML = zScreen('<div class="zwH"><button type="button" id="kzX" aria-label="Fermer">' + ICX + '</button><h1>Ma zone</h1></div>');
  document.body.appendChild(d); zpWire(d);
  d.addEventListener('click', e => { const b = e.target.closest('button'); if (!b || zBusy) return;
    if (b.id === 'kzX') d.close(); else if (b.id === 'kzSub') { const q = window.__quiz; d.close(); if (q && q.PZ && q.PZ.zone) q.PZ.zone(); } else zClick(b); });
  d.addEventListener('cancel', e => { if (zBusy) e.preventDefault(); });
  d.addEventListener('close', () => { if (!zBusy) { zpEnd(); d.remove(); } });
  if (!zPick && z && !z.list) zPick = [z.home, z.name];
  zSel = { ...ZDEF, ...(z ? z.sel : {}) }; zCh = { ...(z && z.ch || {}) }; zAll = false; if (grow === true && z && z.sel) zSel = zBigger(zSel);
  d.showModal(); zShow(zPick ? 'set' : 'ask'); zpStart(zPick ? zPick[0] : null);
}
const ICX = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
document.addEventListener('click', e => { if (e.target.closest('#kcAcc,[data-kcacc]')) { e.preventDefault(); const s = document.getElementById('setD'); if (s && s.open) s.close(); openAcc(); }
  else if (e.target.closest('#kcZoneS,[data-kczone]')) { e.preventDefault(); openZone(); }
  else if (e.target.closest('[data-kcord]')) { e.preventDefault(); openOrder(); } });
setInterval(() => { const d = $('#kcD'); if (d && d.open) paint(); }, 2000);

/* ---------- installing on the phone ---------- */
let bip = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); bip = e; const h = document.getElementById('kcInstH'); if (h) h.hidden = false; const k = $('#kcInst'); if (k) k.hidden = false; });
window.addEventListener('appinstalled', () => { bip = null; const h = document.getElementById('kcInstH'); if (h) h.hidden = true; const k = $('#kcInst'); if (k) k.hidden = true; });
async function install() { if (!bip) return; const e = bip; bip = null; try { await e.prompt(); await e.userChoice; } catch (x) {} const h = document.getElementById('kcInstH'); if (h) h.hidden = true; const k = $('#kcInst'); if (k) k.hidden = true; }
document.addEventListener('click', e => { if (e.target.closest('#kcInstH')) install(); });

/* ---------- the zone's map made ready ahead (tuiles.js), so that nothing is left to fetch while one moves: by itself on Wi-Fi only,
   otherwise at the player's request (Réglages). Slower during a manche, stopped while the game is not on screen. ---------- */
{
  const MAX = 120e6, W = () => window.KLwarm, app = () => document.getElementById('app'); let on = false, forced = false;
  const net = navigator.connection, wifi = () => net && net.type ? (net.type === 'wifi' || net.type === 'ethernet') && !net.saveData : !matchMedia('(pointer:coarse)').matches && !(net && net.saveData);
  const pace = () => { if (on) W().par(document.visibilityState === 'hidden' || !navigator.onLine || !(forced || wifi()) ? 0 : app().dataset.view === 'play' ? 2 : 5); };
  const go = () => { const z = zInfo(); if (on || !W() || (z && z.prov) || !(forced || wifi())) return; on = W().go(MAX, 0); pace(); say(); };
  const say = () => { const e = document.getElementById('mapKeep'); if (!e || !W()) return; const s = W().s;
    e.innerHTML = s && s.end && s.n ? 'Carte gardée sur le téléphone.' : on ? 'Ta carte se prépare' + (s && s.all ? ' : ' + Math.min(99, Math.round(100 * s.n / s.all)) + ' %' : '…')
      : '<button type="button" id="mapGo">Garder ma carte sur le téléphone</button> 120 Mo au plus.'; };
  addEventListener('load', () => setTimeout(() => { if (!W()) return; W().on = say; go(); say(); setInterval(() => { go(); pace(); }, 3000); }, CF.warmIn || 12000));
  document.addEventListener('visibilitychange', pace); if (net) net.addEventListener('change', () => { go(); pace(); });
  document.addEventListener('click', e => { if (e.target.closest('#mapGo')) { forced = true; go(); } if (e.target.closest('#setBtn,#pfSet')) say(); });
}

/* ---------- the service worker: the game opens without network, and updates itself between two visits ---------- */
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol) && !CF.noSW) {
  const had = !!navigator.serviceWorker.controller; let upd = false, reg = null;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').then(r => { reg = r; }, () => {});
    navigator.serviceWorker.ready.then(r => setTimeout(() => { if (r.active) r.active.postMessage('warm'); }, 4000)).catch(() => {});
  });
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (had) upd = true; });
  /* a new version waits for the end of the manche and of its result: a call taken in the middle of one used to throw the manche away */
  const playing = () => { const a = document.getElementById('app'); return !!(a && a.dataset.view === 'play') || !!document.querySelector('dialog[open]'); };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && upd) setTimeout(() => { if (document.visibilityState === 'hidden' && !playing()) location.reload(); }, 1500);
    if (document.visibilityState === 'visible' && reg) reg.update().catch(() => {});
  });
}

/* inviting a friend: the phone's share sheet, or the link copied */
const toastKC = t => (window.OUKsp || Promise.resolve()).then(() => toastNow(t));
const toastNow = t => { const e = document.getElementById('toast'); if (!e) return; e.textContent = t; e.hidden = false; clearTimeout(toastKC.t); toastKC.t = setTimeout(() => { e.hidden = true; }, 3500); };
document.addEventListener('click', async e => {
  if (!e.target.closest('[data-kcshare]')) return;
  const url = location.origin + location.pathname.replace(/index\.html$/, '');
  try { if (navigator.share) { await navigator.share({ title: 'Oukcé', text: 'Viens apprendre les communes du coin avec moi sur Oukcé :', url }); return; } }
  catch (x) { if (x && x.name === 'AbortError') return; }
  try { await navigator.clipboard.writeText(url); toastKC('Lien copié : ' + url); } catch (x) { toastKC(url); }
});

/* ---------- a new player says where they live, then plays: no way round it (the example is far too hard for who does not live there),
   except signing in. Someone who has already played on the example keeps it and is never stopped ---------- */
function played() {
  const q = window.__quiz; if (q && ((q.G1 && q.G1.xp > 0) || (q.P && Object.keys(q.P.cards || {}).length))) return true;
  try { if ((JSON.parse(localStorage.getItem('tplPatelin1')) || {}).xp > 0) return true; } catch (e) {}
  try { return Object.keys((JSON.parse(localStorage.getItem('tplParcours1')) || {}).cards || {}).length > 0; } catch (e) { return false; }
}
function welNeeded() {
  if (localStorage.getItem('kcWelTest') === '0' || (CF.welcome === false && localStorage.getItem('kcWelTest') !== '1')) return false;
  return !(zInfo() || zBusy || localStorage.getItem(LSI) || localStorage.getItem(LSW) || played());
}
function welClose() { const w = $('#kcW'); if (!w || zBusy) return; w.remove(); if (w.open) w.close(); zpEnd(); document.documentElement.classList.remove('kw'); }
/* the wordmark (logo chosen on 22/12), as in the game's header */
const LOGO = '<span class="lg" role="img" aria-label="Ouk’cé ?">Ouk<span class="lgA">’</span>cé<svg class="lgQ" viewBox="0 0 108 180" aria-hidden="true"><path d="M22 48 C22 24 38 16 54 16 C74 16 86 28 86 44 C86 60 74 67 64 74 C56 79 52 85 52 96" fill="none" stroke="#ffd43b" stroke-width="30" stroke-linecap="round" stroke-linejoin="round"/><ellipse cx="52" cy="174" rx="17" ry="5" fill="#ff4d97"/><path fill="#ffd43b" fill-rule="evenodd" d="M52 172 C43 160 31 151 31 135 A21 21 0 1 1 73 135 C73 151 61 160 52 172 Z M44 135 a8 8 0 1 0 16 0 a8 8 0 1 0 -16 0 Z"/><path fill="#000" fill-opacity="0.13" fill-rule="evenodd" d="M52 114 A21 21 0 0 1 73 135 C73 151 61 160 52 172 Z M52 127 a8 8 0 0 1 0 16 Z"/></svg></span>';
const PATH1 = 'kcPath1';
let welT = 0;
function welcome(now) {
  if ($('#kcW') || ($('#kcD') && $('#kcD').open) || !(now === true || welNeeded())) return;
  // signed in: the account may bring a zone and a progression, so nothing is asked before it has answered (and settled: two more seconds)
  if (now !== true && S && !lost) { if (!pulled) welT = 0; if (!pulled || welT++ < 4) { setTimeout(welcome, 500); return; } }
  const w = document.createElement('dialog'); w.id = 'kcW'; w.className = 'zw'; w.setAttribute('aria-label', 'Bienvenue sur Oukcé');
  w.innerHTML = zScreen('<div class="zwL">' + LOGO + '</div>');
  document.body.appendChild(w); zpWire(w); document.documentElement.classList.add('kw'); zSel = { ...ZDEF }; zCh = {}; zOrd = 'lvl';
  w.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b || zBusy) return;
    if (b.id === 'kwAcc') openAcc();
    else if (b.id === 'kzGo') { ls.set(PATH1, zOrd); zBuild(true); }
    else zClick(b);
  });
  w.addEventListener('cancel', e => e.preventDefault());
  w.addEventListener('close', () => { if (zBusy || !w.isConnected) return; w.showModal(); });   // the phone's back button closes a window in the end: it comes back
  w.showModal(); zShow('ask'); zpStart(null);
}
/* after the zone is built (the page has reloaded): the order chosen in the welcome window */
function applyPath(n) {
  const v = ls.get(PATH1); if (!v) return;
  const q = window.__quiz;
  if (!q || !q.P || !q.P.set || !window.KLsetPath) { if ((n | 0) < 40) setTimeout(() => applyPath((n | 0) + 1), 500); return; }
  ls.set(PATH1, null);
  window.KLsetPath(v);
}
const reloadQuiet = () => { try { sessionStorage.setItem('kcNoSp', '1'); } catch (e) {} location.reload(); };
/* the full zone takes the place of the first one: the map will start from where it was looking and draw back to the whole island (OUKgrow, jeu.js) */
const zGrow = () => { try { const q = window.__quiz, L = q.G.live; if (L && q.V.ok && document.getElementById('app').dataset.view === 'home') sessionStorage.setItem('kcGrow', JSON.stringify({ x: q.V.cx + L.ox, y: q.V.cy + L.oy, s: q.V.s })); } catch (e) {} };
/* ---------- the full zone, made while a new player plays on the first one; shown on the home panel (live.js: PZ.extNote) ---------- */
let zbg = null;
function zbgSet(v) {
  const st0 = zbg && zbg.st; zbg = v;
  const e = document.querySelector('#kcFull span');
  if (e && v && st0 === v.st) e.textContent = v.t; else if (window.KLrenderHome) window.KLrenderHome();
}
async function zFull(k) {
  const z = zInfo(); if (!z || !z.prov || !window.KZ || !window.caches || (zbg && zbg.st === 'run')) return;
  const run = t => zbgSet({ st: 'run', t: 'Ta zone se prépare' + (t && /\d+\s*%/.test(t) ? '\u00a0: ' + t.match(/\d+\s*%/)[0] : '…') });
  run('');
  try {
    const n = await zRun({ home: z.home, name: z.name, sel: z.sel, ch: z.ch || null, add: z.add || [], del: z.del || [], ab: z.ab, at: z.at }, run, 'bg');
    zbgSet(n ? { st: 'ready', n, t: 'Ta zone est prête. La charger' } : null);
  } catch (e) {
    if (e.message === 'trop' || e.message === 'zone trop petite')
      zbgSet({ st: 'set', t: (e.message === 'trop' ? 'Avec tes réglages, ta zone compterait plus de 4 000 communes' : 'Avec tes réglages, ta zone compterait moins de 10 communes') + ' : régler ma zone' });
    else { zbgSet({ st: 'wait', t: 'Le calcul du reste de ta zone a été interrompu : il reprendra tout seul.' }); if ((k | 0) < 3) setTimeout(() => zFull((k | 0) + 1), 60000); }
  }
}
addEventListener('load', () => setTimeout(zFull, 5000));
document.addEventListener('click', e => {
  if (e.target.closest('#kcFullGo')) { zSess(); zGrow(); reloadQuiet(); }
  else if (e.target.closest('#kcFullSet')) { const z = zInfo(); if (z) zPick = [z.home, z.name]; openZone(); }
});
/* back on the home after a manche, a full zone that is ready takes over by itself: the new player has nothing to tap, their island just got bigger.
   The line « Ta zone est prête. La charger » stays for the player who waits on the home (25/12, evening). */
document.addEventListener('DOMContentLoaded', () => { const e = document.getElementById('endD'); if (e) e.addEventListener('close', () => {
  const H = document.documentElement.classList;
  if (!(zbg && zbg.st === 'ready')) return;
  H.add('kzgo');   // the line « La charger » does not flash for the half second before the zone loads by itself
  setTimeout(() => {
    const app = document.getElementById('app'), scr = document.getElementById('scr'), q = window.__quiz;
    if (zbg && zbg.st === 'ready' && app && app.dataset.view === 'home' && !(scr && !scr.hidden) && !document.querySelector('dialog[open]') && !(q && q.sess)) { zSess(); zGrow(); reloadQuiet(); }
    else H.remove('kzgo');
  }, 450);
}); });
addEventListener('load', () => setTimeout(applyPath, 900));
if (welNeeded()) document.documentElement.classList.add('kw');   // nothing of the example shows behind the opening
addEventListener('load', () => setTimeout(welcome, 300));

/* ---------- an invitation to create an account, for a player without one. Never before the end of the 3rd manche, only back on the
   home after a manche, at most once a day; after « Plus tard », again 4 manches later, then 8, then every 12. No « Jamais ». ---------- */
const NUDGE = 'kcNudge', GAPS = [4, 8, 12];
const manches = () => { const q = window.__quiz, d = q && q.G1 && q.G1.d; let n = 0; if (d) for (const k in d) n += (d[k] && d[k][0]) | 0; return n; };
function nudgeWanted() {
  if (!ON || S) return false;
  const st = ls.get(NUDGE) || { n: 3, k: 0, at: 0 };
  if (manches() < st.n) return false;
  return !(st.at && Date.now() - st.at < 20 * 3600e3);
}
function openNudge() {
  let d = $('#kcNu');
  if (!d) {
    d = document.createElement('dialog'); d.id = 'kcNu'; d.setAttribute('aria-labelledby', 'kcNuT');
    d.innerHTML = '<form method="dialog"><div class="nuH" id="kcNuI"></div><h2 id="kcNuT" tabindex="-1" autofocus>Garde ta progression</h2>'
      + '<p class="sub" id="kcNuP"></p>'
      + '<div class="act"><button class="go" value="go">Créer mon compte</button><button value="later">Plus tard</button></div></form>';
    document.body.appendChild(d);
    d.addEventListener('close', () => {
      const st = ls.get(NUDGE) || { n: 3, k: 0, at: 0 }; st.k = (st.k | 0) + 1; st.at = Date.now(); st.n = manches() + GAPS[Math.min(st.k - 1, GAPS.length - 1)]; ls.set(NUDGE, st);
      if (d.returnValue === 'go') setTimeout(() => { openAcc(); const e = $('#kcEm'); if (e) e.focus(); }, 60);
    });
  }
  const n = manches();
  { const q = window.__quiz; $('#kcNuI').innerHTML = q && q.PZ && q.PZ.bagPic ? q.PZ.bagPic(112) : LOGO; }   // the trunk: what is kept safe
  $('#kcNuP').textContent = n + ' manches jouées, gardées sur ce téléphone seulement. Avec un compte, tu les retrouves partout, et tu joues en ligue.';
  d.returnValue = ''; d.showModal();
}
function nudgeCheck() {
  const app = document.getElementById('app'), scr = document.getElementById('scr');
  if (!nudgeWanted() || !app || app.dataset.view !== 'home' || (scr && !scr.hidden) || document.querySelector('dialog[open]')) return;
  openNudge();
}
document.addEventListener('DOMContentLoaded', () => { const e = document.getElementById('endD'); if (e) e.addEventListener('close', () => setTimeout(nudgeCheck, 900)); });

window.KC = { answer, judging: () => JQ.length, state: () => ({ on: ON, signed: !!S, lost, email: S ? S.email : '', waiting: waiting(), pulled, lastOk, lastErr, zone: zInfo() }), open: openAcc, openZone, de: zDe, full: () => zbg, pull, push, drain, decode, welcome, nudge: { check: nudgeCheck, open: openNudge, manches }, terrUp: zTerrUp };
window.addEventListener('load', () => setTimeout(() => (window.requestIdleCallback || setTimeout)(() => zTerrUp()), 1500));
if (window.KC_IMPORTED) addEventListener('load', () => setTimeout(() => toastKC('Progression importée.'), 1500));
})();

/* ---------- the opening (app only): the logo comes in, its pin drops into the « ? », then a zoom through the pin's hole
   opens onto the home screen. 2 to 2.6 s; a tap goes straight to the zoom. Dialogs asked meanwhile wait for the end.
   The blue cover (#oukSp) is in the page from the first paint (build_kelcoin.py). ---------- */
window.OUKsp = new Promise(res => {
  let ended = false;
  const sm0 = HTMLDialogElement.prototype.showModal, cl0 = HTMLDialogElement.prototype.close, q = [];
  const done = () => {
    if (ended) return; ended = true;
    const sv = document.getElementById('oukSp'); if (sv) sv.remove();
    HTMLDialogElement.prototype.showModal = sm0; HTMLDialogElement.prototype.close = cl0;
    for (const d of q) if (d.isConnected && !d.open) try { sm0.call(d); } catch (e) {}
    res();
  };
  const go = async () => {
    const sv = document.getElementById('oukSp'); if (!sv) return done();
    HTMLDialogElement.prototype.showModal = function () { if (!q.includes(this)) q.push(this); };
    HTMLDialogElement.prototype.close = function (v) { const i = q.indexOf(this); if (i >= 0) { q.splice(i, 1); return; } return cl0.call(this, v); };
    setTimeout(done, 5000);   // whatever happens
    try { await Promise.race([document.fonts.load('700 60px Fredoka'), new Promise(r => setTimeout(r, 600))]); } catch (e) {}
    try {
      const vw = innerWidth, vh = innerHeight, F = Math.min(vw * 0.2, 96), k = 0.836 * F / 180, NS = sv.namespaceURI;
      sv.setAttribute('viewBox', '0 0 ' + vw + ' ' + vh);
      sv.innerHTML = '<defs><mask id="oukSpM" maskUnits="userSpaceOnUse" x="0" y="0" width="' + vw + '" height="' + vh + '"><rect width="' + vw + '" height="' + vh + '" fill="#fff"/><circle id="oukSpH" r="0" fill="#000"/></mask></defs>'
        + '<rect width="' + vw + '" height="' + vh + '" fill="#2aa7c9" mask="url(#oukSpM)"/>'
        + '<g id="oukSpZ"><g id="oukSpL" opacity="0"><text id="oukSpT" font-family="Fredoka,\'Trebuchet MS\',system-ui,sans-serif" font-weight="700" font-size="' + F + '" letter-spacing="' + (-0.01 * F) + '" fill="#fff">Ouk<tspan fill="#ff4d97">’</tspan>cé</text>'
        + '<g id="oukSpQ"><path d="M22 48 C22 24 38 16 54 16 C74 16 86 28 86 44 C86 60 74 67 64 74 C56 79 52 85 52 96" fill="none" stroke="#ffd43b" stroke-width="30" stroke-linecap="round" stroke-linejoin="round"/>'
        + '<ellipse id="oukSpS" cx="52" cy="174" rx="17" ry="5" fill="#ff4d97"/><g id="oukSpP"><path fill="#ffd43b" fill-rule="evenodd" d="M52 172 C43 160 31 151 31 135 A21 21 0 1 1 73 135 C73 151 61 160 52 172 Z M44 135 a8 8 0 1 0 16 0 a8 8 0 1 0 -16 0 Z"/>'
        + '<path fill="#000" fill-opacity="0.13" fill-rule="evenodd" d="M52 114 A21 21 0 0 1 73 135 C73 151 61 160 52 172 Z M52 127 a8 8 0 0 1 0 16 Z"/></g></g></g></g>';
      const $s = id => document.getElementById(id), L = $s('oukSpL'), Z = $s('oukSpZ'), P = $s('oukSpP'), S = $s('oukSpS'), H = $s('oukSpH');
      const W = $s('oukSpT').getComputedTextLength(), tot = W + 0.642 * F, lx = (vw - tot) / 2, ly = vh * 0.46 + 0.31 * F;
      $s('oukSpQ').setAttribute('transform', 'translate(' + (W + 0.14 * F) + ',' + (-0.725 * F) + ') scale(' + k + ')');
      const hx = lx + W + 0.14 * F + 52 * k, hy = ly - 0.725 * F + 135 * k, r0 = 8 * k;
      const smax = Math.max(Math.hypot(hx, hy), Math.hypot(vw - hx, hy), Math.hypot(hx, vh - hy), Math.hypot(vw - hx, vh - hy)) / r0 * 1.06;
      H.setAttribute('cx', hx); H.setAttribute('cy', hy);
      const cl = x => Math.max(0, Math.min(1, x)), out3 = x => 1 - Math.pow(1 - x, 3);
      const bounce = x => { const n = 7.5625, d = 2.75; return x < 1 / d ? n * x * x : x < 2 / d ? n * (x -= 1.5 / d) * x + 0.75 : x < 2.5 / d ? n * (x -= 2.25 / d) * x + 0.9375 : n * (x -= 2.625 / d) * x + 0.984375; };
      const ready = () => { const z = window.__quiz, a = document.getElementById('app'); return !!(z && z.C && z.C.length && a && a.dataset.view); };
      const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
      let skip = false, tz = 0; const t0 = performance.now();
      sv.addEventListener('pointerdown', () => { skip = true; });
      const frame = now => {
        if (ended) return;
        try {
          const t = now - t0, a = calm ? 1 : cl(t / 450), sc = 0.9 + 0.1 * out3(a);
          L.setAttribute('opacity', out3(a));
          L.setAttribute('transform', 'translate(' + (lx + tot / 2) + ',' + (ly - 0.31 * F) + ') scale(' + sc + ') translate(' + (-tot / 2) + ',' + (0.31 * F) + ')');
          const p = calm ? 1 : cl((t - 300) / 650), b = bounce(p);
          P.setAttribute('transform', 'translate(0,' + (-260 * (1 - b)) + ')'); P.setAttribute('opacity', p > 0 ? 1 : 0);
          S.setAttribute('transform', 'translate(52,174) scale(' + (0.35 + 0.65 * b) + ') translate(-52,-174)');
          if (!tz && (skip && t > 150 || t >= 1250 && (ready() || t >= 1800))) { tz = now; try { if (window.OUKfly) window.OUKfly(); } catch (e) {} }
          if (tz) {
            const u = cl((now - tz) / (calm ? 300 : 800));
            if (calm) { sv.style.opacity = 1 - u; }
            else {
              const s = Math.exp(Math.log(smax) * u * u * (3 - 2 * u));
              Z.setAttribute('transform', 'translate(' + hx + ',' + hy + ') scale(' + s + ') translate(' + (-hx) + ',' + (-hy) + ')');
              H.setAttribute('r', Math.max(0, r0 * s - 0.4));
            }
            if (u >= 1) return done();
          }
        } catch (e) { return done(); }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    } catch (e) { done(); }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
});


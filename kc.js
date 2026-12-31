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
    + '<details class="kcdel"' + (sure === 'del' ? ' open' : '') + '><summary>Supprimer mon compte</summary><p class="sub">Ta progression en ligne et ta place dans la ligue seront effacées pour de bon, ainsi que la progression et les communes gardées sur cet appareil.</p>'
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
    msg(part ? 'Le fichier contient ton adresse, ta progression, tes communes et ta ligne de ligue.' : 'Le fichier contient tout ce que le serveur garde sur toi.');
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
  imsg(n.toLocaleString('fr-FR') + ' communes. Elles remplaceront les tiennes, ta progression reste.');
  $('#kcGo').textContent = 'Confirmer l’import'; $('#kcGo').scrollIntoView({ block: 'center' });
}
async function doList() {
  if (zBusy) return; zBusy = true; $('#kcGo').disabled = true;
  try { await zRun({ ...pendZ, at: Date.now() }, t => imsg(t)); }
  catch (e) { imsg('Tes communes n’ont pas pu être chargées : vérifie le réseau et réessaie.', 1); }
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
  if (k === 'h3') zSel = { ...ZSIZE[2][2] }; zShow('set');
  toastKC('Débloqué : ' + what.toLowerCase() + '.');
}
/* choosing a zone, one screen for the first visit and for later: the map above, a sheet below. Two states: « Où habites-tu ? », then the
   commune chosen with (later) the size in three cards; everything finer waits under « Réglages fins ». zSel, zCh: what is being chosen. */
const ZSIZE = [['1', '1 h', { 60: '0', 120: '-', 180: '-' }], ['2', '2 h', { 60: '0', 120: '2000', 180: '-' }], ['3', '3 h', { 60: '0', 120: '2000', 180: '10000' }]];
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
/* ---------- what to learn: some départements, no home asked, or around the player's own commune (27/12: a player who wanted Brittany gave up when
   asked where they live). A zone made of départements has `deps` in its recipe, `home` only once the player has given it, for the drive times.
   DZ: the outlines of the départements; zDs: those chosen; dzAll: the map shows all of France ---------- */
let DZ = null, dzP = null, zDs = new Set(), dzAll = false, dzN = 0;
const DZOK = d => /^(\d\d|2[AB]|97[12346]|L[A-L]|B[A-K])$/.test(d);
function dzLoad() {
  return dzP || (dzP = (async () => {
    const [O, I] = await Promise.all(['fr/deps1.json', 'fr/index.json'].map(u => fetch(u).then(r => { if (!r.ok) throw new Error('départements'); return r.json(); }))), s = new Map(O.d.map(d => [d.d, d.s]));
    DZ = new Map(); for (const d of I.deps) if (s.has(d.d)) { const abs = window.KZ.ringsAbs(s.get(d.d)), rings = abs.map(r => r.map(([x, y]) => [x / 4, y / 4])), main = rings.reduce((a, b) => { const A = zpBB([a]), B = zpBB([b]); return (B[2] - B[0]) * (B[3] - B[1]) > (A[2] - A[0]) * (A[3] - A[1]) ? b : a; });
      DZ.set(d.d, { d: d.d, n: DZN[d.d] || d.n.replace(/'/g, '’').replace(/^(Province|Canton) (de |du |d’)/, ''), k: d.k, abs, rings, box: zpBB(rings), at: dzMid(main), no: d.p2 ? '' : d.d, rn: d.rn.replace(/'/g, '’'), cty: d.p2 || '' }); }
    return DZ;
  })().catch(e => { dzP = null; throw e; }));
}
/* the middle of an outline, by its area */
const dzMid = q => { let a = 0, x = 0, y = 0; const [ox, oy] = q[0]; for (let i = 0; i < q.length; i++) { const A = q[i], B = q[(i + 1) % q.length], u = A[0] - ox, v = A[1] - oy, w = B[0] - ox, z = B[1] - oy, c = u * z - w * v; a += c; x += (u + w) * c; y += (v + z) * c; } return a ? [ox + x / (3 * a), oy + y / (3 * a)] : [ox, oy]; };
const DZN = { LG: 'Luxembourg-Ville', BJ: 'Luxembourg belge', BD: 'Bruxelles' };   // the canton, the province and the country have the same name
const dzOne = d => DZ && DZ.has(d) ? DZ.get(d).n : d;
/* the name of the zone: one or two names, that of the region when they are all of it, else their number */
const dzName = L => { const rn = L.length > 2 && DZ && DZ.has(L[0]) && DZ.get(L[0]).rn; if (rn && L.every(d => DZ.has(d) && DZ.get(d).rn === rn) && [...DZ.values()].filter(d => d.rn === rn).length === L.length) return rn; const n = L.map(dzOne).sort((a, b) => a.localeCompare(b, 'fr')); return n.length < 2 ? n[0] || '' : n.length === 2 ? n.join(' et ') : n.length + ' départements'; };
const LOUP = '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="#14637a" stroke-width="3.4" stroke-linecap="round" aria-hidden="true"><circle cx="10" cy="10" r="6.6"/><path d="M15 15l6 6"/></svg>';
const PICD = '<svg viewBox="0 0 100 74" aria-hidden="true"><g stroke-linejoin="round"><path d="M54.7 15.9L54.4 14.6L53.2 14.1L52.1 13.2L51.9 11.6L51.4 10.5L50.5 9.6L49.5 8.9L49.1 7.6L47.9 7.0L47.0 6.2L47.5 4.9L45.6 5.2L45.1 6.3L45.6 5.1L45.5 3.6L43.8 3.7L42.9 4.6L42.5 3.4L41.5 4.1L40.0 4.3L38.8 4.8L37.4 5.7L36.5 4.9L35.3 4.4L34.4 5.2L33.6 6.1L34.1 7.3L35.2 8.0L33.9 8.3L33.5 9.6L32.2 10.0L31.5 11.1L31.9 12.6L33.1 13.6L33.6 14.7L33.5 16.5L33.1 17.7L34.2 18.4L33.1 19.5L33.4 21.0L34.2 21.9L34.3 23.5L34.9 24.7L34.5 26.0L35.0 27.5L34.0 28.2L35.5 28.3L36.9 28.1L37.3 29.4L38.6 28.9L39.8 29.4L41.1 29.8L42.5 29.3L43.8 28.8L44.5 27.8L45.7 27.2L47.0 27.8L47.8 28.7L49.3 28.8L50.6 29.2L52.1 29.6L53.0 30.5L54.4 30.8L55.6 30.1L56.2 31.3L55.7 32.6L56.3 33.6L57.7 32.9L58.7 32.1L59.5 30.1L60.3 29.2L61.8 28.6L62.9 29.8L63.8 30.6L65.0 30.0L66.3 29.7L66.6 28.2L67.6 27.3L67.8 25.7L69.4 25.7L70.2 24.5L71.7 24.7L72.6 23.9L72.8 22.4L73.4 21.0L73.6 19.6L73.9 18.1L73.9 16.5L73.7 14.8L73.1 15.8L72.4 16.8L72.7 15.4L72.0 14.2L71.1 15.1L70.1 14.2L69.0 13.4L68.5 12.2L68.1 13.5L67.3 12.6L66.8 14.0L66.5 12.6L65.8 11.6L64.4 12.6L64.8 11.1L64.3 9.7L63.6 10.6L62.4 11.4L60.8 11.2L60.1 12.4L59.1 13.1L58.1 13.7L57.3 14.8L56.7 15.9L55.5 15.4L55.7 16.9L54.8 15.9zM9.9 21.7L11.4 21.5L12.4 20.9L13.8 20.4L15.2 19.8L16.2 19.1L15.1 20.2L13.4 21.0L12.7 22.0L13.8 22.5L15.1 21.8L16.5 22.0L15.6 22.7L16.8 23.3L18.0 24.1L16.6 24.7L17.5 25.7L16.5 24.9L15.3 24.3L13.7 24.9L12.5 24.3L11.1 24.7L9.9 24.2L10.4 22.5L9.3 23.1L9.6 24.4L8.0 24.7L8.8 25.6L10.1 26.1L10.0 27.8L11.1 27.0L12.1 26.2L13.3 26.7L14.4 27.3L15.8 27.7L16.2 28.9L16.8 30.2L16.1 31.5L14.5 30.9L13.1 31.3L11.5 31.8L10.1 32.1L8.6 32.3L7.1 32.4L6.0 33.0L7.2 33.9L8.4 34.3L9.6 34.9L10.3 34.0L11.2 34.9L12.4 35.6L13.4 37.0L14.5 38.9L14.9 40.7L14.0 41.7L15.4 42.3L16.9 42.5L18.2 42.1L19.3 41.5L18.7 40.5L20.0 40.0L19.6 38.7L20.1 37.6L20.6 36.3L21.5 37.2L20.2 37.6L20.5 39.1L21.5 39.7L22.4 40.6L23.9 40.2L23.6 38.7L25.0 39.3L25.6 40.4L27.0 42.2L28.2 42.6L29.7 42.2L29.3 40.9L29.9 42.1L30.8 41.2L30.1 42.2L31.1 42.9L32.5 43.3L34.0 43.3L34.9 42.3L34.6 40.9L35.8 41.3L36.8 40.5L37.7 39.7L37.9 38.3L38.1 36.7L36.7 36.4L35.6 35.8L34.3 35.3L32.6 35.6L31.9 34.7L31.4 33.6L30.7 32.6L30.3 31.3L30.3 29.7L31.8 29.2L33.4 28.4L34.5 27.9L34.1 26.6L34.8 25.6L34.4 24.3L35.1 23.3L34.2 22.3L33.8 21.0L33.1 20.1L33.7 19.0L33.2 17.7L34.1 15.6L33.5 14.6L32.7 13.3L31.7 12.2L31.8 10.5L30.9 9.6L29.8 9.0L28.3 9.1L27.0 9.4L26.9 11.2L27.0 12.8L26.0 11.4L25.5 10.3L24.6 11.0L24.1 9.8L24.0 8.3L22.8 8.9L22.0 9.8L20.6 9.5L19.2 9.8L18.1 10.5L16.7 11.1L15.8 10.4L14.2 10.6L13.0 11.0L12.0 12.0L10.7 11.7L9.6 12.3L10.8 13.2L8.9 13.2L9.7 14.4L11.1 14.7L9.1 14.4L8.1 13.7L6.8 14.2L5.6 14.6L4.9 15.5L4.4 16.7L5.2 17.7L4.4 18.6L4.0 19.8L4.6 20.9L4.5 22.7L5.9 22.8L6.7 22.0L8.0 22.4L9.4 22.2zM73.0 10.0L71.7 11.0L71.9 12.5L72.7 13.4L73.0 14.8L74.2 16.1L73.8 17.5L73.2 18.9L73.4 20.3L73.7 21.8L73.2 23.4L72.1 24.1L70.4 24.2L69.4 24.9L68.4 25.5L67.5 26.3L66.5 27.2L66.4 29.0L65.4 29.6L65.8 30.9L65.8 32.6L67.5 32.0L66.6 33.1L65.2 34.0L66.0 35.0L67.4 35.2L68.8 35.9L69.6 36.8L70.1 38.0L69.2 38.9L69.5 40.3L70.7 39.7L71.2 41.0L70.3 41.7L69.7 43.0L70.5 43.9L69.4 44.5L69.0 46.1L69.3 47.6L70.8 47.2L72.5 46.3L74.6 46.0L75.9 45.6L77.7 45.9L79.3 45.8L80.4 45.4L81.1 43.8L82.1 42.9L83.7 42.4L85.0 41.8L86.0 41.0L87.2 41.6L88.6 42.5L90.4 43.0L90.7 41.4L91.1 40.1L91.6 38.9L92.3 38.0L92.6 36.2L94.0 35.3L95.9 35.1L95.5 33.7L95.9 32.4L95.0 30.9L94.9 29.4L94.5 28.0L94.3 26.5L93.9 25.3L94.4 24.0L95.3 23.0L94.9 21.5L94.7 20.0L94.8 18.4L94.5 17.0L93.6 16.0L92.2 15.5L90.6 15.3L89.6 16.1L88.6 16.8L87.8 17.7L86.4 18.1L85.4 17.1L84.3 16.3L83.5 15.0L83.2 13.7L82.6 12.4L80.2 12.6L78.0 12.8L76.5 12.6L75.3 11.8L75.6 10.4L75.8 8.8L74.7 9.3L73.4 9.6zM38.7 44.9L39.1 43.7L40.4 43.1L39.9 44.5L39.1 45.5L40.6 45.7L39.3 46.0L40.7 46.3L42.5 47.8L42.9 46.4L42.6 47.8L43.8 49.2L44.4 51.4L44.0 52.6L44.5 54.0L44.8 52.7L44.7 50.6L46.2 50.4L47.1 49.7L48.0 50.6L49.4 51.1L48.7 50.1L48.7 48.3L49.2 49.9L50.4 49.3L51.6 48.8L53.0 48.5L54.0 49.2L54.5 50.4L53.7 51.7L52.4 51.0L51.3 51.5L50.4 50.8L51.4 52.6L52.2 53.5L54.0 53.0L55.4 53.3L56.5 52.4L58.2 52.4L59.4 52.0L60.7 52.6L61.9 53.1L60.3 53.2L59.9 54.5L61.4 54.2L63.1 54.3L64.4 53.5L65.0 52.5L66.1 53.2L67.5 52.6L68.8 52.1L69.6 50.9L69.9 49.3L69.5 48.0L69.1 46.4L68.9 45.0L70.6 44.4L68.9 43.6L70.0 42.7L70.8 41.6L70.8 40.0L69.8 40.6L69.2 39.3L69.9 38.4L69.6 37.1L68.8 35.9L67.5 35.6L66.3 34.9L65.2 34.3L66.2 33.0L67.6 32.8L66.7 32.0L65.9 31.1L65.1 30.1L63.8 30.6L62.9 29.8L62.2 28.8L60.6 29.0L59.0 29.2L59.0 31.1L58.4 32.2L57.2 33.2L56.1 33.7L55.9 31.9L55.9 30.3L54.4 30.8L53.2 31.8L52.8 30.4L51.5 29.8L50.3 28.9L48.4 28.8L47.2 27.9L46.0 27.4L44.5 27.6L43.9 29.1L42.5 29.3L41.1 29.8L40.0 29.3L38.7 28.9L37.5 29.6L36.9 28.1L35.5 28.3L34.0 28.2L32.4 28.8L31.3 29.4L30.2 30.2L30.8 31.5L31.3 32.8L31.6 34.4L32.2 35.4L33.7 35.3L34.9 35.7L36.0 36.7L37.1 36.2L38.0 37.3L37.8 38.7L37.1 39.8L36.6 40.9L35.0 40.7L34.9 42.4L35.2 43.9L35.8 45.0L36.6 46.0L38.3 45.7z" fill="#3f7a2c" stroke="#3f7a2c" stroke-width="4" transform="translate(0 6)"/><path d="M54.7 15.9L54.4 14.6L53.2 14.1L52.1 13.2L51.9 11.6L51.4 10.5L50.5 9.6L49.5 8.9L49.1 7.6L47.9 7.0L47.0 6.2L47.5 4.9L45.6 5.2L45.1 6.3L45.6 5.1L45.5 3.6L43.8 3.7L42.9 4.6L42.5 3.4L41.5 4.1L40.0 4.3L38.8 4.8L37.4 5.7L36.5 4.9L35.3 4.4L34.4 5.2L33.6 6.1L34.1 7.3L35.2 8.0L33.9 8.3L33.5 9.6L32.2 10.0L31.5 11.1L31.9 12.6L33.1 13.6L33.6 14.7L33.5 16.5L33.1 17.7L34.2 18.4L33.1 19.5L33.4 21.0L34.2 21.9L34.3 23.5L34.9 24.7L34.5 26.0L35.0 27.5L34.0 28.2L35.5 28.3L36.9 28.1L37.3 29.4L38.6 28.9L39.8 29.4L41.1 29.8L42.5 29.3L43.8 28.8L44.5 27.8L45.7 27.2L47.0 27.8L47.8 28.7L49.3 28.8L50.6 29.2L52.1 29.6L53.0 30.5L54.4 30.8L55.6 30.1L56.2 31.3L55.7 32.6L56.3 33.6L57.7 32.9L58.7 32.1L59.5 30.1L60.3 29.2L61.8 28.6L62.9 29.8L63.8 30.6L65.0 30.0L66.3 29.7L66.6 28.2L67.6 27.3L67.8 25.7L69.4 25.7L70.2 24.5L71.7 24.7L72.6 23.9L72.8 22.4L73.4 21.0L73.6 19.6L73.9 18.1L73.9 16.5L73.7 14.8L73.1 15.8L72.4 16.8L72.7 15.4L72.0 14.2L71.1 15.1L70.1 14.2L69.0 13.4L68.5 12.2L68.1 13.5L67.3 12.6L66.8 14.0L66.5 12.6L65.8 11.6L64.4 12.6L64.8 11.1L64.3 9.7L63.6 10.6L62.4 11.4L60.8 11.2L60.1 12.4L59.1 13.1L58.1 13.7L57.3 14.8L56.7 15.9L55.5 15.4L55.7 16.9L54.8 15.9zM9.9 21.7L11.4 21.5L12.4 20.9L13.8 20.4L15.2 19.8L16.2 19.1L15.1 20.2L13.4 21.0L12.7 22.0L13.8 22.5L15.1 21.8L16.5 22.0L15.6 22.7L16.8 23.3L18.0 24.1L16.6 24.7L17.5 25.7L16.5 24.9L15.3 24.3L13.7 24.9L12.5 24.3L11.1 24.7L9.9 24.2L10.4 22.5L9.3 23.1L9.6 24.4L8.0 24.7L8.8 25.6L10.1 26.1L10.0 27.8L11.1 27.0L12.1 26.2L13.3 26.7L14.4 27.3L15.8 27.7L16.2 28.9L16.8 30.2L16.1 31.5L14.5 30.9L13.1 31.3L11.5 31.8L10.1 32.1L8.6 32.3L7.1 32.4L6.0 33.0L7.2 33.9L8.4 34.3L9.6 34.9L10.3 34.0L11.2 34.9L12.4 35.6L13.4 37.0L14.5 38.9L14.9 40.7L14.0 41.7L15.4 42.3L16.9 42.5L18.2 42.1L19.3 41.5L18.7 40.5L20.0 40.0L19.6 38.7L20.1 37.6L20.6 36.3L21.5 37.2L20.2 37.6L20.5 39.1L21.5 39.7L22.4 40.6L23.9 40.2L23.6 38.7L25.0 39.3L25.6 40.4L27.0 42.2L28.2 42.6L29.7 42.2L29.3 40.9L29.9 42.1L30.8 41.2L30.1 42.2L31.1 42.9L32.5 43.3L34.0 43.3L34.9 42.3L34.6 40.9L35.8 41.3L36.8 40.5L37.7 39.7L37.9 38.3L38.1 36.7L36.7 36.4L35.6 35.8L34.3 35.3L32.6 35.6L31.9 34.7L31.4 33.6L30.7 32.6L30.3 31.3L30.3 29.7L31.8 29.2L33.4 28.4L34.5 27.9L34.1 26.6L34.8 25.6L34.4 24.3L35.1 23.3L34.2 22.3L33.8 21.0L33.1 20.1L33.7 19.0L33.2 17.7L34.1 15.6L33.5 14.6L32.7 13.3L31.7 12.2L31.8 10.5L30.9 9.6L29.8 9.0L28.3 9.1L27.0 9.4L26.9 11.2L27.0 12.8L26.0 11.4L25.5 10.3L24.6 11.0L24.1 9.8L24.0 8.3L22.8 8.9L22.0 9.8L20.6 9.5L19.2 9.8L18.1 10.5L16.7 11.1L15.8 10.4L14.2 10.6L13.0 11.0L12.0 12.0L10.7 11.7L9.6 12.3L10.8 13.2L8.9 13.2L9.7 14.4L11.1 14.7L9.1 14.4L8.1 13.7L6.8 14.2L5.6 14.6L4.9 15.5L4.4 16.7L5.2 17.7L4.4 18.6L4.0 19.8L4.6 20.9L4.5 22.7L5.9 22.8L6.7 22.0L8.0 22.4L9.4 22.2zM73.0 10.0L71.7 11.0L71.9 12.5L72.7 13.4L73.0 14.8L74.2 16.1L73.8 17.5L73.2 18.9L73.4 20.3L73.7 21.8L73.2 23.4L72.1 24.1L70.4 24.2L69.4 24.9L68.4 25.5L67.5 26.3L66.5 27.2L66.4 29.0L65.4 29.6L65.8 30.9L65.8 32.6L67.5 32.0L66.6 33.1L65.2 34.0L66.0 35.0L67.4 35.2L68.8 35.9L69.6 36.8L70.1 38.0L69.2 38.9L69.5 40.3L70.7 39.7L71.2 41.0L70.3 41.7L69.7 43.0L70.5 43.9L69.4 44.5L69.0 46.1L69.3 47.6L70.8 47.2L72.5 46.3L74.6 46.0L75.9 45.6L77.7 45.9L79.3 45.8L80.4 45.4L81.1 43.8L82.1 42.9L83.7 42.4L85.0 41.8L86.0 41.0L87.2 41.6L88.6 42.5L90.4 43.0L90.7 41.4L91.1 40.1L91.6 38.9L92.3 38.0L92.6 36.2L94.0 35.3L95.9 35.1L95.5 33.7L95.9 32.4L95.0 30.9L94.9 29.4L94.5 28.0L94.3 26.5L93.9 25.3L94.4 24.0L95.3 23.0L94.9 21.5L94.7 20.0L94.8 18.4L94.5 17.0L93.6 16.0L92.2 15.5L90.6 15.3L89.6 16.1L88.6 16.8L87.8 17.7L86.4 18.1L85.4 17.1L84.3 16.3L83.5 15.0L83.2 13.7L82.6 12.4L80.2 12.6L78.0 12.8L76.5 12.6L75.3 11.8L75.6 10.4L75.8 8.8L74.7 9.3L73.4 9.6zM38.7 44.9L39.1 43.7L40.4 43.1L39.9 44.5L39.1 45.5L40.6 45.7L39.3 46.0L40.7 46.3L42.5 47.8L42.9 46.4L42.6 47.8L43.8 49.2L44.4 51.4L44.0 52.6L44.5 54.0L44.8 52.7L44.7 50.6L46.2 50.4L47.1 49.7L48.0 50.6L49.4 51.1L48.7 50.1L48.7 48.3L49.2 49.9L50.4 49.3L51.6 48.8L53.0 48.5L54.0 49.2L54.5 50.4L53.7 51.7L52.4 51.0L51.3 51.5L50.4 50.8L51.4 52.6L52.2 53.5L54.0 53.0L55.4 53.3L56.5 52.4L58.2 52.4L59.4 52.0L60.7 52.6L61.9 53.1L60.3 53.2L59.9 54.5L61.4 54.2L63.1 54.3L64.4 53.5L65.0 52.5L66.1 53.2L67.5 52.6L68.8 52.1L69.6 50.9L69.9 49.3L69.5 48.0L69.1 46.4L68.9 45.0L70.6 44.4L68.9 43.6L70.0 42.7L70.8 41.6L70.8 40.0L69.8 40.6L69.2 39.3L69.9 38.4L69.6 37.1L68.8 35.9L67.5 35.6L66.3 34.9L65.2 34.3L66.2 33.0L67.6 32.8L66.7 32.0L65.9 31.1L65.1 30.1L63.8 30.6L62.9 29.8L62.2 28.8L60.6 29.0L59.0 29.2L59.0 31.1L58.4 32.2L57.2 33.2L56.1 33.7L55.9 31.9L55.9 30.3L54.4 30.8L53.2 31.8L52.8 30.4L51.5 29.8L50.3 28.9L48.4 28.8L47.2 27.9L46.0 27.4L44.5 27.6L43.9 29.1L42.5 29.3L41.1 29.8L40.0 29.3L38.7 28.9L37.5 29.6L36.9 28.1L35.5 28.3L34.0 28.2L32.4 28.8L31.3 29.4L30.2 30.2L30.8 31.5L31.3 32.8L31.6 34.4L32.2 35.4L33.7 35.3L34.9 35.7L36.0 36.7L37.1 36.2L38.0 37.3L37.8 38.7L37.1 39.8L36.6 40.9L35.0 40.7L34.9 42.4L35.2 43.9L35.8 45.0L36.6 46.0L38.3 45.7z" fill="#fffbe0" stroke="#fffbe0" stroke-width="4"/><path d="M54.7 15.9L54.4 14.6L53.2 14.1L52.1 13.2L51.9 11.6L51.4 10.5L50.5 9.6L49.5 8.9L49.1 7.6L47.9 7.0L47.0 6.2L47.5 4.9L45.6 5.2L45.1 6.3L45.6 5.1L45.5 3.6L43.8 3.7L42.9 4.6L42.5 3.4L41.5 4.1L40.0 4.3L38.8 4.8L37.4 5.7L36.5 4.9L35.3 4.4L34.4 5.2L33.6 6.1L34.1 7.3L35.2 8.0L33.9 8.3L33.5 9.6L32.2 10.0L31.5 11.1L31.9 12.6L33.1 13.6L33.6 14.7L33.5 16.5L33.1 17.7L34.2 18.4L33.1 19.5L33.4 21.0L34.2 21.9L34.3 23.5L34.9 24.7L34.5 26.0L35.0 27.5L34.0 28.2L35.5 28.3L36.9 28.1L37.3 29.4L38.6 28.9L39.8 29.4L41.1 29.8L42.5 29.3L43.8 28.8L44.5 27.8L45.7 27.2L47.0 27.8L47.8 28.7L49.3 28.8L50.6 29.2L52.1 29.6L53.0 30.5L54.4 30.8L55.6 30.1L56.2 31.3L55.7 32.6L56.3 33.6L57.7 32.9L58.7 32.1L59.5 30.1L60.3 29.2L61.8 28.6L62.9 29.8L63.8 30.6L65.0 30.0L66.3 29.7L66.6 28.2L67.6 27.3L67.8 25.7L69.4 25.7L70.2 24.5L71.7 24.7L72.6 23.9L72.8 22.4L73.4 21.0L73.6 19.6L73.9 18.1L73.9 16.5L73.7 14.8L73.1 15.8L72.4 16.8L72.7 15.4L72.0 14.2L71.1 15.1L70.1 14.2L69.0 13.4L68.5 12.2L68.1 13.5L67.3 12.6L66.8 14.0L66.5 12.6L65.8 11.6L64.4 12.6L64.8 11.1L64.3 9.7L63.6 10.6L62.4 11.4L60.8 11.2L60.1 12.4L59.1 13.1L58.1 13.7L57.3 14.8L56.7 15.9L55.5 15.4L55.7 16.9L54.8 15.9z" fill="#a8dc62" stroke="#fffbe0" stroke-width="1"/><path d="M9.9 21.7L11.4 21.5L12.4 20.9L13.8 20.4L15.2 19.8L16.2 19.1L15.1 20.2L13.4 21.0L12.7 22.0L13.8 22.5L15.1 21.8L16.5 22.0L15.6 22.7L16.8 23.3L18.0 24.1L16.6 24.7L17.5 25.7L16.5 24.9L15.3 24.3L13.7 24.9L12.5 24.3L11.1 24.7L9.9 24.2L10.4 22.5L9.3 23.1L9.6 24.4L8.0 24.7L8.8 25.6L10.1 26.1L10.0 27.8L11.1 27.0L12.1 26.2L13.3 26.7L14.4 27.3L15.8 27.7L16.2 28.9L16.8 30.2L16.1 31.5L14.5 30.9L13.1 31.3L11.5 31.8L10.1 32.1L8.6 32.3L7.1 32.4L6.0 33.0L7.2 33.9L8.4 34.3L9.6 34.9L10.3 34.0L11.2 34.9L12.4 35.6L13.4 37.0L14.5 38.9L14.9 40.7L14.0 41.7L15.4 42.3L16.9 42.5L18.2 42.1L19.3 41.5L18.7 40.5L20.0 40.0L19.6 38.7L20.1 37.6L20.6 36.3L21.5 37.2L20.2 37.6L20.5 39.1L21.5 39.7L22.4 40.6L23.9 40.2L23.6 38.7L25.0 39.3L25.6 40.4L27.0 42.2L28.2 42.6L29.7 42.2L29.3 40.9L29.9 42.1L30.8 41.2L30.1 42.2L31.1 42.9L32.5 43.3L34.0 43.3L34.9 42.3L34.6 40.9L35.8 41.3L36.8 40.5L37.7 39.7L37.9 38.3L38.1 36.7L36.7 36.4L35.6 35.8L34.3 35.3L32.6 35.6L31.9 34.7L31.4 33.6L30.7 32.6L30.3 31.3L30.3 29.7L31.8 29.2L33.4 28.4L34.5 27.9L34.1 26.6L34.8 25.6L34.4 24.3L35.1 23.3L34.2 22.3L33.8 21.0L33.1 20.1L33.7 19.0L33.2 17.7L34.1 15.6L33.5 14.6L32.7 13.3L31.7 12.2L31.8 10.5L30.9 9.6L29.8 9.0L28.3 9.1L27.0 9.4L26.9 11.2L27.0 12.8L26.0 11.4L25.5 10.3L24.6 11.0L24.1 9.8L24.0 8.3L22.8 8.9L22.0 9.8L20.6 9.5L19.2 9.8L18.1 10.5L16.7 11.1L15.8 10.4L14.2 10.6L13.0 11.0L12.0 12.0L10.7 11.7L9.6 12.3L10.8 13.2L8.9 13.2L9.7 14.4L11.1 14.7L9.1 14.4L8.1 13.7L6.8 14.2L5.6 14.6L4.9 15.5L4.4 16.7L5.2 17.7L4.4 18.6L4.0 19.8L4.6 20.9L4.5 22.7L5.9 22.8L6.7 22.0L8.0 22.4L9.4 22.2z" fill="#7cc243" stroke="#fffbe0" stroke-width="1"/><path d="M73.0 10.0L71.7 11.0L71.9 12.5L72.7 13.4L73.0 14.8L74.2 16.1L73.8 17.5L73.2 18.9L73.4 20.3L73.7 21.8L73.2 23.4L72.1 24.1L70.4 24.2L69.4 24.9L68.4 25.5L67.5 26.3L66.5 27.2L66.4 29.0L65.4 29.6L65.8 30.9L65.8 32.6L67.5 32.0L66.6 33.1L65.2 34.0L66.0 35.0L67.4 35.2L68.8 35.9L69.6 36.8L70.1 38.0L69.2 38.9L69.5 40.3L70.7 39.7L71.2 41.0L70.3 41.7L69.7 43.0L70.5 43.9L69.4 44.5L69.0 46.1L69.3 47.6L70.8 47.2L72.5 46.3L74.6 46.0L75.9 45.6L77.7 45.9L79.3 45.8L80.4 45.4L81.1 43.8L82.1 42.9L83.7 42.4L85.0 41.8L86.0 41.0L87.2 41.6L88.6 42.5L90.4 43.0L90.7 41.4L91.1 40.1L91.6 38.9L92.3 38.0L92.6 36.2L94.0 35.3L95.9 35.1L95.5 33.7L95.9 32.4L95.0 30.9L94.9 29.4L94.5 28.0L94.3 26.5L93.9 25.3L94.4 24.0L95.3 23.0L94.9 21.5L94.7 20.0L94.8 18.4L94.5 17.0L93.6 16.0L92.2 15.5L90.6 15.3L89.6 16.1L88.6 16.8L87.8 17.7L86.4 18.1L85.4 17.1L84.3 16.3L83.5 15.0L83.2 13.7L82.6 12.4L80.2 12.6L78.0 12.8L76.5 12.6L75.3 11.8L75.6 10.4L75.8 8.8L74.7 9.3L73.4 9.6z" fill="#8ed04f" stroke="#fffbe0" stroke-width="1"/><path d="M38.7 44.9L39.1 43.7L40.4 43.1L39.9 44.5L39.1 45.5L40.6 45.7L39.3 46.0L40.7 46.3L42.5 47.8L42.9 46.4L42.6 47.8L43.8 49.2L44.4 51.4L44.0 52.6L44.5 54.0L44.8 52.7L44.7 50.6L46.2 50.4L47.1 49.7L48.0 50.6L49.4 51.1L48.7 50.1L48.7 48.3L49.2 49.9L50.4 49.3L51.6 48.8L53.0 48.5L54.0 49.2L54.5 50.4L53.7 51.7L52.4 51.0L51.3 51.5L50.4 50.8L51.4 52.6L52.2 53.5L54.0 53.0L55.4 53.3L56.5 52.4L58.2 52.4L59.4 52.0L60.7 52.6L61.9 53.1L60.3 53.2L59.9 54.5L61.4 54.2L63.1 54.3L64.4 53.5L65.0 52.5L66.1 53.2L67.5 52.6L68.8 52.1L69.6 50.9L69.9 49.3L69.5 48.0L69.1 46.4L68.9 45.0L70.6 44.4L68.9 43.6L70.0 42.7L70.8 41.6L70.8 40.0L69.8 40.6L69.2 39.3L69.9 38.4L69.6 37.1L68.8 35.9L67.5 35.6L66.3 34.9L65.2 34.3L66.2 33.0L67.6 32.8L66.7 32.0L65.9 31.1L65.1 30.1L63.8 30.6L62.9 29.8L62.2 28.8L60.6 29.0L59.0 29.2L59.0 31.1L58.4 32.2L57.2 33.2L56.1 33.7L55.9 31.9L55.9 30.3L54.4 30.8L53.2 31.8L52.8 30.4L51.5 29.8L50.3 28.9L48.4 28.8L47.2 27.9L46.0 27.4L44.5 27.6L43.9 29.1L42.5 29.3L41.1 29.8L40.0 29.3L38.7 28.9L37.5 29.6L36.9 28.1L35.5 28.3L34.0 28.2L32.4 28.8L31.3 29.4L30.2 30.2L30.8 31.5L31.3 32.8L31.6 34.4L32.2 35.4L33.7 35.3L34.9 35.7L36.0 36.7L37.1 36.2L38.0 37.3L37.8 38.7L37.1 39.8L36.6 40.9L35.0 40.7L34.9 42.4L35.2 43.9L35.8 45.0L36.6 46.0L38.3 45.7z" fill="#b7e57f" stroke="#fffbe0" stroke-width="1"/></g></svg>';
function zWhat() {
  return '<h2>Tu veux apprendre…</h2><div class="zwO zw2"><div class="zwC"><button type="button" id="kzWd">' + PICD + '<b>Des départements</b><small>où tu veux</small></button>'
    + '<button type="button" id="kzWh">' + (window.OUKpic ? window.OUKpic('proches', 84) : '') + '<b>Autour de chez moi</b><small>ta commune d’abord</small></button></div></div>'
    + '<p class="sub" id="kzMsg" role="status" aria-live="polite"></p>' + (S && !lost ? '' : '<button type="button" id="kwAcc" class="zwA">J’ai déjà un compte</button>');
}
function zDepS(wel) {
  if (!zDs.size) return '<h2>Touche un département</h2><label class="zwQ">' + LOUP + '<input id="kzD" autocomplete="off" autocapitalize="words" spellcheck="false" enterkeyhint="done" placeholder="ou écris son nom" aria-label="Un département"></label><div id="kzL" class="kzl"></div>'
    + '<p class="sub" id="kzMsg" role="status" aria-live="polite"></p><div class="zwR"><button type="button" id="kzWb" class="zwA">' + (wel ? 'Retour' : 'Annuler') + '</button>' + (wel ? '' : '<button type="button" id="kzHm" class="zwA">Autour de chez moi</button>') + '<button type="button" id="kzOm" class="zwA">Outre-mer</button></div>';
  return '<div class="zwD" role="group" aria-label="Départements choisis">' + [...zDs].map(d => '<button type="button" data-dz="' + d + '" aria-label="Retirer ' + esc(dzOne(d)) + '">' + esc(dzOne(d)) + ICS + '</button>').join('') + '</div>'
    + (wel ? '' : zPopH() + '<button type="button" id="kzAll" class="zwA" aria-expanded="' + zAll + '">Plus de choix</button><div id="kzMore"' + (zAll ? '' : ' hidden') + '>' + dzFine() + '</div>')
    + '<div class="zwB"><p class="sub" id="kzMsg" role="status" aria-live="polite"></p><button type="button" id="kzGo" class="zwG"><i></i><span>' + (wel ? 'C’est parti !' : 'Enregistrer') + '</span></button></div>';
}
const ICS = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="4.5" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
const dzFine = () => (dzSame() ? '<h3>Quelles communes ?</h3><button type="button" id="kzEd">Les choisir une par une sur la carte</button>' : '') + zFineEnd() + (dzSame() ? '<h3>Mon domicile</h3><button type="button" id="kzHo">' + esc((zInfo() || {}).home ? zInfo().hn || 'Changer' : 'Ajouter') + '</button>' : '');
/* ---------- one page for everything one learns (31/12): the place, then the size of the communes, in sight, not in the finer settings. Modes, Profil and Réglages
   open this same page. zPop: the smallest population; zPart: the rest of the choice (some départements of the zone, one of the two lists), kept in the game (PZ.zSave).
   A choice of size alone builds nothing: it holds at once, and what is left out waits. ---------- */
const ZPOPS = [[0, 'Toutes'], [500, '500 +'], [1000, '1 000 +'], [2000, '2 000 +'], [5000, '5 000 +']];
let zPop = 0, zPart = { deps: null, tmax: 0, ter: 0 }, zWd = 0;   // zWd: a zone made of the big communes only is being completed (zWide)
const zPopH = () => '<div class="zwP" role="group" aria-label="Taille des communes"><h3>Combien d’habitants\u00a0?</h3><div>' + ZPOPS.map(([v, t]) => '<button type="button" data-kzp="' + v + '" aria-pressed="' + (zPop === v) + '">' + t + '</button>').join('') + '</div></div>';
const zGame = () => { const q = window.__quiz; return q && q.PZ && q.PZ.zSave && q.C.length ? q : null; };
const zChoice = () => ({ deps: zPart.deps, pop: zPop, tmax: zPart.tmax, ter: zPart.ter, add: zPart.add || [] });
/* what the page says, against the zone being played: null when it must be built, else how many communes the choice leaves */
function zNow() {
  const u = $('#kzUi'), z = zInfo(), q = zGame(); if (!u || !q || zPop < zWd) return null; const st = u.dataset.st; if (!z ? st !== 'list' : z.prov) return null;   // prov: only the nearest communes are there yet
  if (st === 'dep' ? !dzSame() || (zPop < (z.min || 0) && ZP && ZP.min < z.min) : st === 'set' ? !zPick || zEdit || zKey(zRec(z)) !== zKey(zRing()) : st !== 'list') return null;
  const s = q.PZ.zoneOf(zChoice()); return s ? s.size : q.C.length;
}
const zRing = () => { const z = zInfo(), sel = {}, ch = {}; for (const m of [60, 120, 180]) sel[m] = zpSel(m); if (zHas('ch')) for (const t of ['p', 'g', 's']) if (zCh[t] && zCh[t] !== '-') ch[t] = zCh[t];
  const same = z && !z.list && !z.deps && z.home === zPick[0], ab = same && !(ZP && ZP.code === zPick[0] && ZP.mix) ? z.ab : zAb && ZP && ZP.code === zPick[0] && ZP.mix !== false;
  return { home: zPick[0], sel, ch: Object.keys(ch).length ? ch : null, add: same ? z.add || [] : [], del: same ? z.del || [] : [], ...(ab ? { ab: 1 } : {}) }; };
/* the button at the foot, and the count on the map when nothing has to be built */
function zFoot() {
  const g = $('#kzGo'); if (!g || zBusy || $('#kcW')) return; const n = zNow(), s = g.querySelector('span'); if (s) s.textContent = 'Enregistrer';
  if (n == null) return; zpMs(n.toLocaleString('fr-FR') + (n > 1 ? ' communes' : ' commune')); g.disabled = n < 10; zmsg(n < 10 ? 'Il faut au moins 10 communes.' : '');
}
function zPopTap(v) {
  zPop = v; for (const b of document.querySelectorAll('[data-kzp]')) b.setAttribute('aria-pressed', String(+b.dataset.kzp === v)); zmsg(''); const g = $('#kzGo'); if (g) g.disabled = false;
  const st = $('#kzUi').dataset.st; if (st === 'dep') dzCount(); else if (st === 'set') zpCount(); zFoot();
}
/* some départements only, one of the two lists: inside the finer settings, while the zone is the one being played */
function zPartH() {
  const q = zGame(), z = zInfo(); if (!q || (z && z.deps && !zPart.deps)) return ''; const D = [...new Set(q.C.map(c => c.d))].sort((a, b) => a.localeCompare(b)), st = $('#kzUi').dataset.st; let h = '';
  if (st !== 'list' && zNow() == null) return '';
  if (D.length > 1) h += '<h3>Quels départements\u00a0?</h3><div class="zwN">' + D.map(d => '<button type="button" data-kzd="' + esc(d) + '" aria-pressed="' + (!zPart.deps || zPart.deps.includes(d)) + '">' + esc(d) + '</button>').join('') + '</div>';
  if (zPart.tmax || (zPart.ter && !(z && z.list))) h += '<button type="button" id="kzTm">' + (zPart.tmax ? 'À moins de ' + zPart.tmax + ' min de route' : zPart.ter === 1 ? 'Seulement les plus proches' : 'Seulement les plus loin') + '\u00a0: retirer</button>';
  return h;
}
function zPartTap(b) {
  const q = zGame(); if (!q) return;
  if (b.dataset.kzd) { const D = [...new Set(q.C.map(c => c.d))], on = new Set(zPart.deps || D), d = b.dataset.kzd; if (on.has(d)) on.delete(d); else on.add(d); zPart.deps = on.size === D.length ? null : [...on]; b.setAttribute('aria-pressed', String(on.has(d))); }
  else if (b.dataset.kzt) { zPart.ter = +b.dataset.kzt; for (const e of document.querySelectorAll('[data-kzt]')) e.setAttribute('aria-pressed', String(+e.dataset.kzt === zPart.ter)); }
  else { zPart.tmax = 0; zPart.ter = 0; b.remove(); }
  zFoot();
}
/* a list of communes, or the zone the game came with (players of before the first screen): its own page, no place to choose */
function zListS() {
  const li = !!(zInfo() || {}).list, B = '<button type="button" id="kzWd">Des départements</button><button type="button" id="kzHm">Autour de chez moi</button>';
  const two = new Set((zGame() || { C: [] }).C.map(c => c.t)).size > 1;
  return (li ? '<h2>Ma liste</h2>' : '') + (li && two ? '<div class="zwP t3" role="group" aria-label="Territoire"><div>' + [[0, 'Les deux'], [1, '1er'], [2, '2nd']].map(([v, t]) => '<button type="button" data-kzt="' + v + '" aria-pressed="' + (zPart.ter === v) + '">' + t + '</button>').join('') + '</div></div>' : '') + zPopH() + (li ? '' : '<div class="zwP t2"><h3>Ailleurs</h3><div>' + B + '</div></div>')
    + '<button type="button" id="kzAll" class="zwA" aria-expanded="' + zAll + '">Plus de choix</button><div id="kzMore"' + (zAll ? '' : ' hidden') + '>' + (li ? '<button type="button" id="kzEd">Modifier ma liste sur la carte</button>' : '') + zPartH() + zFineEnd() + (li ? '<h3>Ailleurs</h3>' + B : '') + '</div>'
    + '<div class="zwB"><p class="sub" id="kzMsg" role="status" aria-live="polite"></p><button type="button" id="kzGo" class="zwG"><i></i><span>Enregistrer</span></button></div>';
}
/* the zone being played, as the map of the page shows it: its outline in steps (l, zone.js) or in places (L, zTerrUp) */
function zOwn() {
  const q = window.__quiz, L = q.G.live, ox = L.ox, oy = L.oy, rings = [];
  for (const t of String(q.G.terr || '').split(/z/i)) { const a = []; let x = 0, y = 0; for (const m of t.matchAll(/([MLl]) ?(-?[\d.]+)[ ,](-?[\d.]+)/g)) { if (m[1] === 'l') { x += +m[2]; y += +m[3]; } else { x = +m[2]; y = +m[3]; } a.push([x + ox, y + oy]); } if (a.length > 2) rings.push(a); }
  const land = q.C.filter(c => !c.om), xs = land.map(c => c.x + ox), ys = land.map(c => c.y + oy), box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  return { game: 1, still: 1, nopin: 1, code: '', iso: {}, own: rings.length ? rings : null, box, blink: 0, X: (box[0] + box[2]) / 2, Y: (box[1] + box[3]) / 2, seq: [], top: land.slice().sort((a, b) => b.p - a.p).slice(0, 60).map(c => [c.x + ox, c.y + oy, c.p, c.c, c.n]) };
}
/* the départements on the screen are those of the zone being played */
const dzSame = () => { const z = zInfo(); return !!(z && z.deps && z.deps.length === zDs.size && z.deps.every(d => zDs.has(d))); };
function dzOpen() { ZP = null; dzAll = false; zpMs(''); zShow('dep'); zpSoon(); dzLoad().then(() => { if (($('#kzUi') || { dataset: {} }).dataset.st !== 'dep') return; if (zDs.size) dzSee(); zShow('dep'); zpSoon(); }, () => zmsg('Il faut une connexion.', 1)); }
function dzTap(d) { if (zBusy || !DZ || !DZ.has(d)) return; if (zDs.has(d)) zDs.delete(d); else { zDs.add(d); dzAll = false; } if (!zDs.size) { ZP = null; dzAll = false; zpMs(''); dzN++; } else dzSee(); zShow('dep'); zpSoon(); }
/* the view: the départements chosen and their neighbours, or all of France */
const DZF = [126900, 87450, 138200, 97200];
function dzView(L) {
  if (dzAll) return DZF; const p = dzNb(L).map(d => d.at), b = zpBB([...L.flatMap(o => o.rings), p]), m = Math.max(b[2] - b[0], b[3] - b[1], 300), cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2, w = Math.max(b[2] - b[0], m * .6) * .56, h = Math.max(b[3] - b[1], m * .6) * .56;
  return [cx - w, cy - h, cx + w, cy + h];
}
/* the neighbours: the limits that two départements share have the same points. An island on its own (Corse) has none */
const dzPt = new Map();
function dzPts(d) { let s = dzPt.get(d.d); if (!s) dzPt.set(d.d, s = new Set(d.abs.flatMap(r => r.map(([x, y]) => x * 1048576 + y)))); return s; }
function dzNb(L) {
  const own = new Set(L.map(o => o.d));
  return [...DZ.values()].filter(d => !own.has(d.d) && d.d.length < 3 && L.some(o => o.box[0] - 30 < d.box[2] && o.box[2] + 30 > d.box[0] && o.box[1] - 30 < d.box[3] && o.box[3] + 30 > d.box[1] && [...dzPts(o)].some(p => dzPts(d).has(p))));
}
/* the island of the départements chosen, and the communes that come first */
async function dzSee() {
  const my = ++dzN, L = [...zDs].map(d => DZ.get(d)), old = ZP && ZP.dz ? ZP : null, b = dzView(L), KM = window.KZ.kmPerUnit(L[0].box[1]), rings = window.KZ.island(L.map(o => o.abs), KM), nb = dzNb(L);
  const me = ZP = { dz: 1, nopin: 1, code: '', iso: {}, X: (b[0] + b[2]) / 2, Y: (b[1] + b[3]) / 2, own: rings, view: b, top: null, blink: 0, chips: [], L, nb, at: old ? old.at : undefined, rg: old ? rings : undefined };
  zpMs(''); dzMs(''); zpSoon();
  try {
    const J = await Promise.all(L.map(o => zDep(o.d))); if (my !== dzN || ZP !== me) return;
    me.all = J.flatMap(j => j.c.map(r => [r[3], r[4], r[2], r[0], r[1]])).sort((p, q) => q[2] - p[2]); dzCount();
  } catch (e) { if (my === dzN) { me.bad = 1; zmsg('Il faut une connexion.', 1); } }
}
const dzMs = t => zmsg(t, 0);
/* all the communes, unless that makes more than a zone can hold: then the biggest */
function dzCount() {
  const me = ZP; if (!me || !me.dz || !me.all) return; const at = m => me.all.reduce((n, p) => n + (p[2] >= m), 0);
  me.min = [0, 500, 1000, 2000, 5000, 10000].find(m => m >= 0 && at(m) <= 4000); if (me.min == null) me.min = 20000;
  const own = me.pts = me.all.filter(p => p[2] >= Math.max(me.min, zPop)), n = own.length; me.top = own.slice(0, 400); me.seq = own.slice(0, zPop ? 200 : Math.max(12, Math.min(60, Math.round(n * .4)))); me.seqAt = 0;
  zpMs(me.min > zPop ? 'Les ' + n.toLocaleString('fr-FR') + ' plus grandes communes' : n.toLocaleString('fr-FR') + (n > 1 ? ' communes' : ' commune')); if (n < 10) zmsg('Trop petit : touche aussi un voisin.', 1); const g = $('#kzGo'); if (g && !zBusy) g.disabled = n < 10; zpSoon(); zFoot();
}
/* a touch on the map: a button, else the département under the finger, else the nearest one when the finger is just beside (the coast, Paris) */
function dzHit(e) {
  const u = $('#kzUi'); if (zBusy || !DZ || !zpV || !u || u.dataset.st !== 'dep' || e.target.closest('button')) return; const now = performance.now(); if (zpV.t && now - zpV.t < 700) return;
  const r = $('#kzMap').getBoundingClientRect(), h = document.querySelector('.zwM').clientHeight, s = r.width / zpV.v[2], mx = e.clientX - r.left, my = e.clientY - r.top, x = (mx - r.width / 2) / s + zpV.v[0], y = (my - h / 2) / s + zpV.v[1];
  const c = ZP && (ZP.chips || []).find(c => mx > c[0] - 4 && mx < c[2] + 4 && my > c[1] - 4 && my < c[3] + 4); if (c) return dzTap(c[4]);
  const g = 14 / s, near = [...DZ.values()].filter(o => o.d.length < 3 && x >= o.box[0] - g && x <= o.box[2] + g && y >= o.box[1] - g && y <= o.box[3] + g); let d = near.find(o => zpIn(x, y, o.rings));
  if (!d) { let m = g; for (const o of near) for (const q of o.rings) for (const [a, b] of q) { const t = Math.hypot(a - x, b - y); if (t < m) { m = t; d = o; } } }
  if (d) dzTap(d.d);
}
function dzList() {
  const q = normN($('#kzD').value), L = $('#kzL'); if (!L) return; if (!q || !DZ) { L.innerHTML = ''; return; }
  const H = [...DZ.values()].map(d => [d, normN(d.n)]).filter(([d, n]) => d.d.toLowerCase() === q || q.length > 1 && n.includes(q)).sort((a, b) => (b[1].startsWith(q) - a[1].startsWith(q)) || a[1].localeCompare(b[1])).slice(0, 5);
  L.innerHTML = dzRows(H.map(h => h[0])) || (q.length > 1 ? '<p class="sub">Aucun département de ce nom.</p>' : '');
}
const dzRows = L => L.map(d => '<button type="button" data-dz="' + d.d + '"><b>' + esc(d.n) + '</b> <small>' + (d.cty ? d.cty[0] === 'B' ? 'Belgique' : 'Luxembourg' : d.d) + '</small></button>').join('');
const dzPath = (rings, X, Y) => { const p = new Path2D(); for (const r of rings) { let lx = 1e9, ly = 1e9; r.forEach(([x, y], k) => { const a = X(x), b = Y(y); if (!k) p.moveTo(a, b); else if (Math.abs(a - lx) + Math.abs(b - ly) < 1.5) return; else p.lineTo(a, b); lx = a; ly = b; }); p.closePath(); } return p; };
/* the limits of the départements, and their numbers on the map of France */
function dzLines(g, X, Y, w, h, me) {
  g.save(); g.lineJoin = 'round'; g.textAlign = 'center'; g.textBaseline = 'middle'; const far = !me || dzAll, on = d => zDs.has(d.d);
  const see = [...DZ.values()].filter(d => d.d.length < 3 && X(d.box[2]) > 0 && X(d.box[0]) < w && Y(d.box[3]) > 0 && Y(d.box[1]) < h + 40);
  for (const d of see) if (!on(d)) { g.strokeStyle = me ? 'rgba(84,122,64,.5)' : 'rgba(255,255,255,.95)'; g.lineWidth = me ? 1.4 : 1.5; g.stroke(dzPath(d.rings, X, Y)); }
  if (zDs.size > 1) for (const d of see) if (on(d)) { g.strokeStyle = 'rgba(255,253,235,.95)'; g.lineWidth = 1.6; g.stroke(dzPath(d.rings, X, Y)); }
  if (far) { const f = Math.max(10, Math.min(16, w / 38)), T = []; g.font = '400 ' + f + "px 'Lilita One',Nunito,sans-serif"; g.lineWidth = 3;
    for (const d of see.filter(d => d.no).sort((a, b) => (b.box[2] - b.box[0]) - (a.box[2] - a.box[0]))) { const x = X(d.at[0]), y = Y(d.at[1]), l = g.measureText(d.no).width / 2; if (T.some(t => Math.abs(t[0] - x) < t[2] + l + 1 && Math.abs(t[1] - y) < f)) continue; T.push([x, y, l]); g.strokeStyle = me && !on(d) ? '#fffdf0' : '#2c5f1d'; g.strokeText(d.no, x, y); g.fillStyle = me && !on(d) ? '#4b6a3a' : '#fff'; g.fillText(d.no, x, y); } }
  g.restore();
}
/* the neighbours, as white buttons on the map */
function dzChips(g, X, Y, w, h, me, hit, tw) {
  me.chips = []; if (dzAll) return; g.font = "400 14px 'Lilita One',Nunito,sans-serif"; const mx = X((me.view[0] + me.view[2]) / 2), my = Y((me.view[1] + me.view[3]) / 2);
  for (const [d, x, y] of me.nb.map(d => [d, X(d.at[0]), Y(d.at[1])]).filter(([, x, y]) => x > 8 && x < w - 8 && y > 84 && y < h - 66).sort((a, b) => Math.hypot(a[1] - mx, a[2] - my) - Math.hypot(b[1] - mx, b[2] - my))) {
    const t = '+ ' + d.n, l = g.measureText(t).width / 2 + 10, ax = Math.max(l + 6, Math.min(w - l - 6, x)); let bx = null; for (const o of [0, 30, -30]) { const b = [ax - l, y + o - 15, ax + l, y + o + 17]; if (b[1] > 80 && b[3] < h - 50 && !hit([b[0] - 3, b[1] - 3, b[2] + 3, b[3] + 3])) { bx = b; break; } } if (!bx) continue; tw.push(bx); me.chips.push([...bx, d.d]);
    const p = (dy, c) => { g.beginPath(); g.roundRect(bx[0], bx[1] + dy, 2 * l, 28, 10); g.fillStyle = c; g.fill(); }; p(4, '#14637a'); p(0, '#fff'); g.fillStyle = '#14637a'; g.fillText(t, ax, bx[1] + 15); if (me.chips.length > 12) break; }
}
/* the home of a zone made of départements, given later: only for the drive times */
let zHm = null;
function zHome() {
  const z = zInfo() || {}; if (!zHm) return '<h2>Où habites-tu ?</h2><label class="zwQ">' + PINI + '<input id="kzQ" autocomplete="off" autocapitalize="words" spellcheck="false" enterkeyhint="done" placeholder="Ta commune" aria-label="Ta commune"></label><div id="kzL" class="kzl"></div><p class="sub" id="kzMsg" role="status" aria-live="polite">' + (z.home ? '' : 'Pour voir les temps de trajet. Ta zone ne change pas.') + '</p>'
    + (z.home ? '<button type="button" id="kzHx" class="zwA">Retirer mon domicile</button>' : '');
  return '<button type="button" id="kzHc" class="zwT">' + PINI + '<b>' + esc(zHm[1]) + '</b><span>Changer</span></button><div class="zwB"><p class="sub" id="kzMsg" role="status" aria-live="polite"></p><button type="button" id="kzHg" class="zwG"><i></i><span>C’est chez moi</span></button></div>';
}
async function zHomeSee() {
  if (!zHm) { ZP = null; zpDraw(); return; } const me = ZP = { hm: 1, code: zHm[0], name: zHm[1], iso: {}, blink: 0 }; zpMs('');
  try { const r = (await zDep(zDepOf(zHm[0]))).c.find(r => r[0] === zHm[0]); if (ZP !== me || !r) return; me.X = r[3]; me.Y = r[4]; zpSoon(); } catch (e) { zmsg('Il faut une connexion.', 1); }
}
async function zHomeGo(code) {
  const z = zInfo(); if (zBusy || !z || !z.deps) return; const B = $('#kzHg'); zBusy = true; document.body.classList.add('zbusy'); if (B) B.disabled = true;
  const say = t => { if (!B) return; const f = /(\d+) %/.exec(t), c = /communes/.test(t) && f; B.querySelector('i').style.width = (c ? 60 + f[1] * .4 : f ? f[1] * .6 : 4) + '%'; B.querySelector('span').textContent = /prête/.test(t) ? 'Prêt !' : 'Je calcule les trajets…'; };
  try { await zRun({ ...zRec(z), home: code || '', needT: !!code, keep: 1, at: Date.now() }, say); return; }
  catch (e) { if (B) { B.querySelector('i').style.width = 0; B.querySelector('span').textContent = 'C’est chez moi'; B.disabled = false; } zmsg(e.message === 'loin' ? 'Trop loin de tes communes : au-delà de 3 h de route, il n’y a pas de temps de trajet.' : 'Les trajets n’ont pas répondu : vérifie le réseau et réessaie.', 1); }
  zBusy = false; document.body.classList.remove('zbusy');
}
function openHome() {
  const z = zInfo(); if (!z || !z.deps || zBusy || $('#kcW') || $('#kcZ')) return; zHm = null;
  const d = zWin('Mon domicile'); d.showModal(); zShow('home'); ZP = null; zpDraw();
}
function zAsk(wel) {
  return '<h2>Où habites-tu ?</h2><label class="zwQ">' + PINI + '<input id="kzQ" autocomplete="off" autocapitalize="words" spellcheck="false" enterkeyhint="done" placeholder="Ta commune" aria-label="Ta commune"></label><div id="kzL" class="kzl"></div>'
    + '<p class="sub" id="kzMsg" role="status" aria-live="polite"></p>'
    + (wel ? '' : '<button type="button" id="kzWd" class="zwA">Choisir plutôt des départements</button>')
    + (wel ? '<button type="button" id="kzWb" class="zwA">Retour</button>' : (zInfo() || {}).list ? '<button type="button" id="kzWb" class="zwA">Annuler</button>' : zPick || zInfo() ? '<button type="button" id="kzBk" class="zwA">Annuler</button>' : '');
}
function zSet(wel) {
  const name = zPick ? zPick[1] : (zInfo() || {}).name || '';
  return '<button type="button" id="kzCh" class="zwT">' + PINI + '<b>Autour ' + esc(zDe(name)) + '</b><span>Changer</span></button>'
    + '<button type="button" id="kzAb" class="zwX" aria-pressed="true" hidden><i></i><span></span></button>'
    + (wel ? ordCards(name) : '<h3 class="zwJ">Jusqu’où ?</h3><div class="zwC" role="group" aria-label="Jusqu’où">' + ZSIZE.map(([k, t]) => '<button type="button" data-kzs="' + k + '">' + isle(+k) + '<b>' + t + '</b><em id="kzS' + k + '"></em></button>').join('') + '</div><div id="kzLk"></div>' + zPopH()
      + '<button type="button" id="kzAll" class="zwA" aria-expanded="' + zAll + '">Plus de choix</button><div id="kzMore"' + (zAll ? '' : ' hidden') + '>' + zFine() + '</div>')
    + '<div class="zwB"><p class="sub" id="kzMsg" role="status" aria-live="polite"></p><button type="button" id="kzGo" class="zwG"><i></i><span>' + (wel ? 'C’est parti !' : 'Enregistrer') + '</span></button></div>';
}
function zFine() {
  const h3 = zHas('h3'), chOk = zHas('ch');
  const sel = m => '<label class="kcf kzR" data-m="' + m + '"><span class="kzH">À moins de ' + (m / 60) + ' h<b class="kzN" id="kzN' + m + '"></b></span><select id="kz' + m + '"' + (m === 180 && !h3 ? ' disabled' : '') + '>' + ZRINGS[m].map(([v, t]) => '<option value="' + v + '"' + (zSel[m] === v ? ' selected' : '') + '>' + t + '</option>').join('') + '</select></label>';
  return '<h3>Selon la distance</h3>' + sel(60) + sel(120) + sel(180) + '<button type="button" id="kzEd">Les choisir une par une sur la carte</button>'
    + '<h3>Des préfectures plus loin</h3>' + lockHtml('ch') + ZCH.map(([t, l]) => '<label class="kcf">' + l + '<select id="kzc' + t + '"' + (chOk ? '' : ' disabled') + '>' + ZCHV.map(([v, x]) => '<option value="' + v + '"' + ((zCh[t] || '-') === v ? ' selected' : '') + '>' + x + '</option>').join('') + '</select></label>').join('')
    + zFineEnd();
}
/* the end of the finer settings, the same for both kinds of zone */
function zFineEnd() {
  return ($('#kzUi') && $('#kzUi').dataset.st === 'list' ? '' : zPartH()) + '<h3>Quelles communes d’abord ?</h3><button type="button" data-kcord="1">' + (window.KLorder && window.KLorder().path === 'ring' ? 'Les plus proches' : 'Les plus grandes') + '</button>';
}
/* puts the sheet in one of its states: 'ask' or 'set' */
function zShow(st) {
  const u = $('#kzUi'); if (!u) return; const wel = !!$('#kcW'); u.dataset.st = st; u.innerHTML = st === 'what' ? zWhat() : st === 'dep' ? zDepS(wel) : st === 'home' ? zHome() : st === 'list' ? zListS() : st === 'ask' ? zAsk(wel) : zSet(wel); u.scrollTop = 0; const f = $('#kzFr'); if (f) { f.hidden = !(st === 'dep' && zDs.size); f.setAttribute('aria-pressed', String(dzAll)); }
  if (st === 'dep') dzCount();
  if (st === 'list') zFoot();
  if (st === 'set') { zpCount(); zpAbShow(); }
}
function zpShowSize() { for (const b of document.querySelectorAll('[data-kzs]')) { const z = ZSIZE.find(a => a[0] === b.dataset.kzs), lk = z[0] === '3' && !zHas('h3'); b.classList.toggle('lk', lk); b.setAttribute('aria-pressed', String(!lk && zSame(z[2], { ...zSel, 180: zpSel(180) }))); } }
const ICF = '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7"/></svg>';
const zScreen = head => '<div class="zwM"><canvas id="kzMap" aria-hidden="true"></canvas>' + head + '<button type="button" id="kzFr" hidden aria-label="Toute la carte">' + ICF + '</button><p class="kzMs" id="kzMs" role="status" aria-live="polite"></p></div><div class="zwS" id="kzUi"></div>';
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
function zAbFlip() { zAb = !zAb; const me = ZP; zpAbShow(); zFoot(); if (me && me.mix) zpMix(me).catch(() => {}); }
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
      if (bd && p >= zPop && (c === me.code || rings.some(([mm, pp]) => bd <= mm && p >= pp))) n[bd]++;
    }
    return n;
  };
  const cur = { 60: zpSel(60), 120: zpSel(120), 180: zpSel(180) }, n = cnt(cur), tot = n[60] + n[120] + n[180], wait3 = cur[180] !== '-' && !me.iso[180];
  put('kzN60', nf(n[60])); put('kzN120', n[120] ? '+ ' + nf(n[120]) : ''); if (h3) put('kzN180', wait3 ? '…' : n[180] ? '+ ' + nf(n[180]) : '');
  for (const [k, , sel] of ZSIZE) if (k !== '3' || (h3 && me.iso[180])) { const c = cnt(sel); put('kzS' + k, nf(c[60] + c[120] + c[180]) + ' communes'); }
  zpMs(wait3 ? '' : tot > 4000 ? 'Plus de 4 000 communes : c’est trop' : nf(tot) + ' communes');
  if (!$('#kcW')) { me.seq = zPop ? me.pts.filter(([, , p, c]) => { const b = me.band.get(c); return b && p >= zPop && [60, 120, 180].some(m => cur[m] !== '-' && b <= m && p >= +cur[m]); }).sort((a, b) => b[2] - a[2]).slice(0, 200) : []; me.seqAt = 0; }
  zpSoon(); zFoot();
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
  const g = cv.getContext('2d'), now = performance.now(), big = me && !me.game && !me.dz && !me.hm && ([180, 120, 60].find(m => zpSel(m) !== '-' && me.iso[m]) || 0), rg = big ? me.iso[big] : me && (me.game || me.dz) ? me.own : null;
  // where to look: all of France, then around the commune, then the zone; the top of the map is under the title
  const top = Math.min(74, h * .2), b = !me ? [126900, 87450, 138200, 97200] : me.dz ? me.view : rg ? me.bb && me.bbO === rg ? me.bb : (me.bbO = rg, me.bb = zpBB(rg)) : me.game ? me.box : [me.X - 420, me.Y - 420, me.X + 420, me.Y + 420], m = me ? 1.12 : 1.02;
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
    if (me.dz && me.L.some(o => o.d.length === 3)) { g.fillStyle = '#a5d963'; for (const o of me.L) if (o.d.length === 3) g.fill(dzPath(o.rings, X, Y)); }   // no picture of the map there
    // the island: what is outside fades into the sea, a white edge, its shadow below
    if (me.rg !== rg) { me.rg = rg; me.at = now; } const f = still ? 1 : Math.min(1, (now - me.at) / 600); if (f < 1) more = true;
    const path = dy => { const p = new Path2D(); for (const r of rg) { let lx = X(r[0][0]), ly = Y(r[0][1]); p.moveTo(lx, ly + dy); for (let k = 1; k < r.length; k++) { const x = X(r[k][0]), y = Y(r[k][1]); if (Math.abs(x - lx) + Math.abs(y - ly) < 2) continue; p.lineTo(x, y + dy); lx = x; ly = y; } p.closePath(); } return p; }, P = path(0);
    const out = new Path2D(); out.rect(-10, -10, w + 20, H + 20); out.addPath(P); g.globalAlpha = f; g.fillStyle = 'rgba(247,243,228,.72)'; g.fill(out, 'evenodd');
    g.save(); g.clip(out, 'evenodd'); g.lineJoin = 'round'; g.lineWidth = 4; for (const [y, c] of [[11, 'rgba(70,82,52,.30)'], [7, '#4d8a34'], [3.5, '#4d8a34']]) { const D = path(y); g.strokeStyle = g.fillStyle = c; g.stroke(D); g.fill(D, 'evenodd'); } g.restore();   // the edge of the home's island
    g.lineJoin = 'round'; g.strokeStyle = '#fffbe0'; g.lineWidth = 2.6; g.stroke(P); g.globalAlpha = 1;
  }
  if (DZ && $('#kzUi') && $('#kzUi').dataset.st === 'dep' && (me ? me.dz : true)) dzLines(g, X, Y, w, h, me);
  // the communes learned (green), then those that would come first, lit one by one (yellow)
  const seq = me && !me.hm && (me.game || me.dz && !dzAll || !me.dz && ($('#kcW') || me.seq && me.seq.length)) && u >= .8 ? zpSeq(me) : null;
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
    if (me.dz && u >= 1) dzChips(g, X, Y, w, h, me, hit, tw);   // before the names of the towns, which give way
    // the window of the order, « les plus proches »: the towns one can start from are buttons, the one chosen has the pin
    if (me.game && !me.nopin && !me.still && u >= 1) {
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
    else if (me.top && rg && u >= 1 && !(me.dz && dzAll)) { g.font = '800 12.5px Nunito,sans-serif'; let n = 0; for (const [x, y, , c, t] of me.top) { if (n >= 12) break; if (c === me.code && !me.nopin) continue; const ax = X(x), ay = Y(y), l = g.measureText(t).width / 2 + 5, bx = [ax - l, ay - 5, ax + l, ay + 21]; if (bx[0] < 4 || bx[2] > w - 4 || bx[3] > h - 4 || hit(bx) || !zpIn(x, y, rg)) continue; tw.push(bx); n++; g.beginPath(); g.arc(ax, ay, 3, 0, 7); g.fillStyle = '#17323e'; g.fill(); put(t, ax, ay + 13, g.font); } }
    if (me.nopin) { if (more) zpSoon(); return; }
    if (!me.pin) me.pin = now; const f = still ? 1 : Math.min(1, Math.max(0, (now - me.pin - 550) / 420)), dy = (1 - Math.pow(f, 2)) * -160; if (f < 1) more = true;
    if (f > 0) { g.save(); g.translate(px, py + dy); g.scale(1.35, 1.35); const q = new Path2D('M0 0C-4 -7 -11 -12 -11 -18a11 11 0 1 1 22 0c0 6-7 11-11 18z'); g.lineWidth = 3.4; g.strokeStyle = '#fff'; g.stroke(q); g.fillStyle = '#ff4d5e'; g.fill(q); g.beginPath(); g.arc(0, -18, 4, 0, 7); g.fillStyle = '#fff'; g.fill(); g.restore(); }
    if (f >= 1) put(name, px, py + 15, "400 17px 'Lilita One',Nunito,sans-serif");
  }
  if (more) zpSoon();
}
let zpRaf = 0; const zpSoon = () => { if (!zpRaf) zpRaf = requestAnimationFrame(() => { zpRaf = 0; zpDraw(); }); };
function zpWire(d) {
  d.querySelector('.zwM').addEventListener('click', dzHit);
  d.addEventListener('change', e => { const t = e.target, m = +(t.id || '').replace(/^kz/, ''); if (m === 60 || m === 120 || m === 180) { zSel[m] = t.value; zpCount(); } else if (/^kzc[pgs]$/.test(t.id || '')) { zCh[t.id[3]] = t.value; zFoot(); } });
  d.addEventListener('input', zInput); d.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); zEnter(e); } });
  const o = new ResizeObserver(() => zpSoon()); o.observe(d.querySelector('.zwM'));
  loadNames().catch(() => {});
}
/* what the zone fields do, in the account window and in the welcome window */
function zClick(b) {
  if (b.dataset.kzbuy) zBuy(b.dataset.kzbuy);
  else if (b.dataset.kzp) zPopTap(+b.dataset.kzp);
  else if (b.dataset.kzd || b.dataset.kzt || b.id === 'kzTm') zPartTap(b);
  else if (b.id === 'kzHo') { $('#kcZ').close(); setTimeout(openHome, 60); }
  else if (b.id === 'kzWd') dzOpen();
  else if (b.id === 'kzWh' || b.id === 'kzHm') { ZP = null; zpMs(''); zShow('ask'); zpStart(null); }
  else if (b.id === 'kzWb') { const z = zInfo(); if (!$('#kcW') && (z ? z.list : zGame())) { zPick = null; zShow('list'); ZP = zOwn(); zpSoon(); return; } if (!$('#kcW') && z) { if (z.deps && $('#kzUi').dataset.st === 'dep') { zDs = new Set(z.deps); dzOpen(); return; } zPick = z.deps || z.list ? null : [z.home, z.name]; if (z.deps) { zDs = new Set(z.deps); dzOpen(); return; } zShow(zPick ? 'set' : 'ask'); zpStart(zPick ? zPick[0] : null); return; } ZP = null; zpMs(''); zShow($('#kcW') ? 'what' : 'ask'); zpStart(null); }
  else if (b.id === 'kzOm') $('#kzL').innerHTML = dzRows([...DZ ? DZ.values() : []].filter(d => d.d.length === 3));
  else if (b.dataset.dz) dzTap(b.dataset.dz);
  else if (b.id === 'kzFr') { dzAll = !dzAll; b.setAttribute('aria-pressed', String(dzAll)); if (ZP && ZP.dz) { ZP.view = dzView(ZP.L); ZP.X = (ZP.view[0] + ZP.view[2]) / 2; ZP.Y = (ZP.view[1] + ZP.view[3]) / 2; } zpSoon(); }
  else if (b.id === 'kzHx') zHomeGo('');
  else if (b.id === 'kzHc') { zHm = null; zShow('home'); zHomeSee(); $('#kzQ').focus(); }
  else if (b.id === 'kzHg') zHomeGo(zHm && zHm[0]);
  else if (b.dataset.kz && $('#kzUi').dataset.st === 'home') { const a = (names || []).find(a => a[0] === b.dataset.kz); if (a) { zHm = [a[0], a[1]]; if (document.activeElement) document.activeElement.blur(); zShow('home'); zHomeSee(); } }
  else if (b.dataset.ord) ordPick(b.dataset.ord);
  else if (b.id === 'kzGo') zBuild();
  else if (b.id === 'kzEd') zEditMap();
  else if (b.id === 'kzAb') zAbFlip();
  else if (b.id === 'kzCh') { zShow('ask'); $('#kzQ').focus(); }
  else if (b.id === 'kzBk') { const z = zInfo(); if (z && z.deps && !zPick) { zDs = new Set(z.deps); dzOpen(); } else zShow('set'); }
  else if (b.id === 'kzAll') { zAll = !zAll; b.setAttribute('aria-expanded', String(zAll)); $('#kzMore').hidden = !zAll; if (zAll) $('#kzMore').scrollIntoView({ block: 'start', behavior: 'smooth' }); }
  else if (b.dataset.kzs) {
    const z = ZSIZE.find(a => a[0] === b.dataset.kzs); if (z[0] === '3' && !zHas('h3')) { $('#kzLk').innerHTML = lockHtml('h3'); return; }
    $('#kzLk').innerHTML = ''; zSel = { ...z[2] }; for (const m of [60, 120, 180]) { const e = $('#kz' + m); if (e) e.value = zSel[m]; } zpCount();
  }
  else if (b.dataset.kz) { zPick = (names || []).find(a => a[0] === b.dataset.kz) || null; if (zPick) { if (document.activeElement) document.activeElement.blur(); zShow('set'); zpStart(zPick[0]); } }
}
const zInput = e => { if (e.target.id === 'kzD') { dzLoad().then(dzList, () => zmsg('Il faut une connexion.', 1)); return; } if (e.target.id !== 'kzQ') return; loadNames().then(zList, () => zmsg('La liste des communes n’a pas pu être chargée.', 1)); };
const zEnter = e => { if (e.key === 'Enter' && e.target.id === 'kzD') { e.preventDefault(); const f = $('#kzL [data-dz]'); if (f) f.click(); return; } if (e.key === 'Enter' && e.target.id === 'kzQ') { e.preventDefault(); const f = $('#kzL [data-kz]'); if (f) f.click(); } };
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
/* the fields that only some zones have: an exact list, départements (with their smallest population, and the name of the home), the border */
const zMore = r => ({ ...(r.list ? { list: r.list } : {}), ...(r.deps ? { deps: r.deps, min: r.min || 0, ...(r.home && r.hn ? { hn: r.hn } : {}) } : {}), ...(r.ab ? { ab: 1 } : {}) });
const zTitle = z => z.list ? 'Ma liste' : z.deps ? z.name : 'Autour ' + zDe(z.name);
const zRec = z => z ? { v: 1, home: z.home, name: z.name, sel: z.sel, ch: z.ch || null, add: z.add || [], del: z.del || [], ...zMore(z), at: z.at || 0 } : { v: 1, off: 1, at: ls.get('kcZoneOff') || 0 };
const zKey = r => r.off ? 'off' : JSON.stringify([r.home, r.sel, r.ch || null, (r.add || []).slice().sort(), (r.del || []).slice().sort(), ...(r.list ? r.list : []), ...(r.deps ? ['deps', r.min || 0, ...r.deps.slice().sort()] : []), ...(r.ab ? ['ab'] : [])]);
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
  if (rec.deps && !(Array.isArray(rec.deps) && rec.deps.length && rec.deps.length < 125 && rec.deps.every(d => typeof d === 'string' && DZOK(d)))) throw new Error('recette');
  const index = await (await fetch('fr/index.json')).json();
  const res = await window.KZ.build({ home: rec.home, index, rings: zRings(rec.sel), chefTiers: rec.ch || null, add: rec.add || [], del: rec.del || [], list: rec.list || null, deps: rec.deps || null, min: rec.min || 0, needT: !!rec.needT, ab: !!rec.ab, loadCross: zCross, quick: mode === 'quick' ? { km: 35, n: 24 } : null,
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
  const z = { home: rec.home, name: rec.name, n, sel: rec.sel, ch: rec.ch || null, add: rec.add || [], del: rec.del || [], ...zMore({ ...rec, hn: res.hn }), at: rec.at || Date.now() };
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
  // a new zone comes with the size chosen beside it, and the rest of the choice goes; not when the same one comes from the account, gets its home or a commune more
  if (!rec.keep) try { const q = window.__quiz, p = rec.pop > 0 && res.G.communes.filter(c => c.p >= rec.pop).length >= 10 ? { deps: null, pop: rec.pop, tmax: 0, ter: 0, add: q.G1.zone && q.G1.zone.add || [] } : null; if (q && q.G1 && (q.G1.zone || p)) { const g = q.G1; g.zone = p; if (p) g.ts = Date.now(); q.G1 = g; q.saveG(); } } catch (e) {}
  ls.set('kcZone', z); zSess(); ls.set('kcZoneOff', null);
  if (S && mode !== 'quick') { put('zone', 'set', zRec(z)); await drain(3000); }
  msg(mode === 'quick' ? 'C’est parti ! Chargement…' : 'C’est prêt : ' + n.toLocaleString('fr-FR') + ' communes. Chargement…'); reloadQuiet();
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
  if (!$('#kcW')) { const n = zNow(); if (n != null) { if (n < 10) return; const q = zGame(); q.PZ.zSave(zChoice()); $('#kcZ').close(); if (window.KLrenderHome) window.KLrenderHome(); q.PZ.said(n.toLocaleString('fr-FR') + ' communes à apprendre.'); return; } }
  const dep = $('#kzUi').dataset.st === 'dep';
  if (dep && !(ZP && ZP.dz && ZP.pts && ZP.pts.length >= 10)) { if (ZP && ZP.bad) dzSee(); return; }
  if (!dep && !zPick) { const z = zInfo(); if (z && !z.deps) zPick = [z.home, z.name]; }
  if (!dep && !zPick) { zmsg('Choisis d’abord ta commune dans la liste.', 1); return; }
  if (!window.KZ || !window.caches) { zmsg('Ce téléphone ne permet pas de changer de communes.', 1); return; }
  const sel = {}; for (const m of [60, 120, 180]) sel[m] = zpSel(m);
  const ch = {}; if (zHas('ch')) for (const t of ['p', 'g', 's']) if (zCh[t] && zCh[t] !== '-') ch[t] = zCh[t];
  const pop = $('#kcW') ? 0 : zPop, cur = zInfo(), same = cur && !cur.list && (dep ? dzSame() : !cur.deps && cur.home === zPick[0]);
  // a zone made of départements keeps the home already given, for the drive times
  const rec = dep ? { home: cur && cur.home || '', name: dzName([...zDs]), sel: { 60: '0', 120: '-', 180: '-' }, ch: null, add: same ? cur.add || [] : [], del: same ? cur.del || [] : [], deps: [...zDs].sort(), min: ZP.min, pop, at: Date.now() }
    : { home: zPick[0], name: zPick[1], sel, ch: Object.keys(ch).length ? ch : null, add: same ? (zEdit ? zEdit.add : cur.add || []) : [], del: same ? (zEdit ? zEdit.del : cur.del || []) : [], ...(zAb && ZP && ZP.code === zPick[0] && ZP.mix !== false ? { ab: 1 } : {}), pop, at: Date.now() };
  zBusy = true; $('#kzGo').disabled = true; document.body.classList.add('zbusy');
  const B = $('#kzGo'), lab = B.textContent, say = (t, bad) => { zmsg(bad ? t : '', bad); if (bad) return; const f = /(\d+) %/.exec(t), c = /communes/.test(t) && f; B.querySelector('i').style.width = (c ? 60 + f[1] * .4 : f ? f[1] * .6 : /prête|parti/.test(t) ? 100 : 4) + '%'; B.querySelector('span').textContent = /prête|parti/.test(t) ? 'Prêt !' : 'Ton île se dessine…'; };
  say('');
  try {
    let done = false;
    if (quick === true && !dep) try { await zRun(rec, say, 'quick'); done = true; } catch (e) { say(''); }   // else: the usual way
    if (!done) await zRun(rec, say);
  }
  catch (e) {
    B.querySelector('i').style.width = 0; B.querySelector('span').textContent = lab; zBusy = false;
    zmsg(e.message === 'trop' ? 'Cela fait trop de communes : choisis-en moins.'
      : e.message === 'trajets' || e.message === 'Failed to fetch' ? 'Le calcul des temps de trajet n’a pas répondu : vérifie le réseau et réessaie.'
      : e.message === 'zone trop petite' ? 'Il faut au moins 10 communes : élargis un peu.' : 'Tes communes n’ont pas pu être chargées (' + e.message + ').', 1);
  }
  zBusy = false; document.body.classList.remove('zbusy'); const b = $('#kzGo'); if (b) b.disabled = false;
}
/* the map editor (live.js): the communes touched go into the recipe (add, del), and the zone is rebuilt as usual */
function zEditMap() {
  if (!window.KLedit || !window.KZ || !window.caches) { zmsg('Ce téléphone ne permet pas de changer de communes.', 1); return; }
  const z = zInfo(), b = z || { home: '19031', name: 'Brive-la-Gaillarde', sel: ZDEF, ch: null, add: [], del: [] };
  for (const id of ['#kcD', '#kcZ']) { const d = $(id); if (d && d.open) d.close(); }
  window.KLedit.start({ home: b.home, add: b.add || [], del: b.del || [], onOk: async (add, del, say) => {
    if (zBusy) return; zBusy = true; say('Ton île se dessine…');
    try { await zRun({ home: b.home, name: b.name, sel: b.sel, ch: b.ch || null, add, del, list: b.list, deps: b.deps, min: b.min, ab: b.ab, keep: 1, at: Date.now() }, say); }
    catch (e) {
      zBusy = false;
      throw new Error(e.message === 'trop' ? 'Cela fait trop de communes : retires-en quelques-unes.' : e.message === 'zone trop petite' ? 'Il faut garder au moins 10 communes.'
        : 'Tes communes n’ont pas pu être chargées : vérifie le réseau et réessaie.');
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
  zBusy = true; zBanner((d.list ? 'Ton choix de communes' : d.deps ? 'Ton choix de communes (' + d.name + ')' : 'Ton choix de communes autour ' + zDe(d.name)) + ' arrive depuis ton compte…');
  try { await zRun({ ...d, keep: 1 }, t => zBanner(t)); }
  catch (e) { zBanner((d.list ? 'Ton choix de communes' : d.deps ? 'Ton choix de communes (' + d.name + ')' : 'Ton choix de communes autour ' + zDe(d.name)) + ' n’a pas pu venir de ton compte : nouvel essai à la prochaine ouverture.', 1); setTimeout(() => zBanner(''), 8000); }
  zBusy = false;
}

function build() {
  if ($('#kcD')) return;
  const d = document.createElement('dialog'); d.id = 'kcD';
  d.innerHTML = '<form method="dialog" id="kcF" novalidate><div class="dh"><button value="x" aria-label="Retour"><svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg></button><h2>Mon compte</h2></div><div class="cd"><section id="kcAccS"></section>'
    + '<p class="sub" id="kcMsg" role="status" aria-live="polite"></p></div>'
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
  if (S && !lost) { pull(); if (!busy) push(); }
}
/* ---------- the zone window: Réglages › Ma zone de jeu, Profil › Ma zone, the account window ---------- */
const zSummary = () => { const z = zInfo(); return z ? zTitle(z) + ' · ' + z.n.toLocaleString('fr-FR') + ' communes' : 'Autour de Brive-la-Gaillarde'; };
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
/* the window of the zone, or of the home: the map above, the sheet below */
function zWin(title) {
  const d = document.createElement('dialog'); d.id = 'kcZ'; d.className = 'zw';
  d.innerHTML = zScreen('<div class="zwH"><button type="button" id="kzX" aria-label="Fermer">' + ICX + '</button><h1>' + title + '</h1></div>');
  document.body.appendChild(d); zpWire(d);
  d.addEventListener('click', e => { const b = e.target.closest('button'); if (!b || zBusy) return;
    if (b.id === 'kzX') d.close(); else zClick(b); });
  d.addEventListener('cancel', e => { if (zBusy) e.preventDefault(); });
  d.addEventListener('close', () => { if (!zBusy) { zpEnd(); d.remove(); } });
  return d;
}
/* grow: the zone is all learned, the window opens on the next size up, ready to be built */
const zBigger = s => { const o = { ...s }, up = (m, L) => { const k = L.indexOf(o[m]); if (k < 0 || k === L.length - 1) return false; o[m] = L[k + 1]; return true; };
  return up(60, ['2000', '1000', '500', '0']) || up(120, ['-', '10000', '5000', '2000', '1000', '500']) || zHas('h3') && up(180, ['-', '50000', '20000', '10000']) ? o : s; };
function openZone(grow) {
  const s = document.getElementById('setD'); if (s && s.open) s.close(); const a = $('#kcD'); if (a && a.open) a.close();
  if ($('#kcW')) return; const z = zInfo(); if (!z && !played()) return welcome(true);
  const old = $('#kcZ'); if (old) { if (zBusy) return; old.remove(); }
  const d = zWin('Mes communes'), g = (window.__quiz && window.__quiz.G1 || {}).zone || {}; zPart = { deps: g.deps || null, tmax: g.tmax || 0, ter: g.ter || 0, add: g.add || [] }; zPop = grow === true ? 0 : Math.max(g.pop || 0, z && z.deps && z.min || 0); if (grow === true && g.pop) grow = 0;
  if (z && z.deps) { zPick = null; zDs = new Set(z.deps); zAll = false; d.showModal(); dzOpen(); return; }
  if ((z ? z.list : zGame()) && !zPick) { zDs = new Set(); zAll = false; d.showModal(); zShow('list'); if (zGame()) try { ZP = zOwn(); zpSoon(); } catch (e) { ZP = null; } zFoot(); return; }
  zDs = new Set(); if (!zPick && z && !z.list) zPick = [z.home, z.name];
  zSel = { ...ZDEF, ...(z ? z.sel : {}) }; zCh = { ...(z && z.ch || {}) }; zAll = false; if (grow === true && z && z.sel) zSel = zBigger(zSel);
  d.showModal(); zShow(zPick ? 'set' : 'ask'); zpStart(zPick ? zPick[0] : null);
}
const ICX = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
document.addEventListener('click', e => { if (e.target.closest('#kcAcc,[data-kcacc]')) { e.preventDefault(); const s = document.getElementById('setD'); if (s && s.open) s.close(); openAcc(); }
  else if (e.target.closest('[data-kczone]')) { e.preventDefault(); openZone(); }
  else if (e.target.closest('[data-kchome]')) { e.preventDefault(); openHome(); }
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
  document.body.appendChild(w); zpWire(w); document.documentElement.classList.add('kw'); zSel = { ...ZDEF }; zCh = {}; zOrd = 'lvl'; zDs = new Set(); zPop = 0; zPart = { deps: null, tmax: 0, ter: 0 };
  w.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b || zBusy) return;
    if (b.id === 'kwAcc') openAcc();
    else if (b.id === 'kzGo') { ls.set(PATH1, $('#kzUi').dataset.st === 'dep' ? 'lvl' : zOrd); zBuild(true); }
    else zClick(b);
  });
  w.addEventListener('cancel', e => e.preventDefault());
  w.addEventListener('close', () => { if (zBusy || !w.isConnected) return; w.showModal(); });   // the phone's back button closes a window in the end: it comes back
  dzLoad().catch(() => {}); w.showModal(); zShow('what'); zpStart(null);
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
  const run = t => zbgSet({ st: 'run', t: 'Tes communes se préparent' + (t && /\d+\s*%/.test(t) ? '\u00a0: ' + t.match(/\d+\s*%/)[0] : '…') });
  run('');
  try {
    const n = await zRun({ home: z.home, name: z.name, sel: z.sel, ch: z.ch || null, add: z.add || [], del: z.del || [], ab: z.ab, at: z.at }, run, 'bg');
    zbgSet(n ? { st: 'ready', n, t: 'Toutes tes communes sont prêtes. Les charger' } : null);
  } catch (e) {
    if (e.message === 'trop' || e.message === 'zone trop petite')
      zbgSet({ st: 'set', t: (e.message === 'trop' ? 'Avec tes choix, cela ferait plus de 4 000 communes' : 'Avec tes choix, cela ferait moins de 10 communes') + ' : changer' });
    else { zbgSet({ st: 'wait', t: 'Le chargement du reste de tes communes a été interrompu : il reprendra tout seul.' }); if ((k | 0) < 3) setTimeout(() => zFull((k | 0) + 1), 60000); }
  }
}
addEventListener('load', () => setTimeout(zFull, 5000));
/* a zone built before 31/12 with only its big communes (« plus de 2 000 habitants ») does not know the small ones: L'itinéraire could not offer them. It is made
   again whole, quietly, on the home, for the next opening, and the size becomes the player's choice: the same communes are asked, not one more */
async function zWide(k) {
  const z = zInfo(), q = zGame(); if (!z || z.prov || z.list || zbg || !window.KZ || !window.caches) return; const key = zKey(zRec(z)); if (ls.get('kcWide') === key) return;
  const old = z.deps ? z.min || 0 : +z.sel[60] || 0; if (!old || (!z.deps && [120, 180].some(m => z.sel[m] && z.sel[m] !== '-' && +z.sel[m] < old))) return;
  if (!q || q.sess || zBusy || document.querySelector('dialog[open]') || !navigator.onLine || document.getElementById('app').dataset.view !== 'home' || (S && !lost && !pulled)) { if (k < 60) setTimeout(() => zWide(k + 1), 5000); return; }
  try {
    const rec = { ...zRec(z), keep: 1 };
    if (z.deps) { const P = (await Promise.all(z.deps.map(zDep))).flatMap(j => j.c.map(r => r[2])); rec.min = [0, 500, 1000, 2000, 5000, 10000].find(m => P.reduce((n, p) => n + (p >= m), 0) <= 4000); if (!(rec.min < old)) { ls.set('kcWide', key); return; } } else rec.sel = { ...z.sel, 60: '0' };
    const g = q.G1.zone || {}, own = q.C.filter(c => c.p < old).map(c => c.c);   // chosen by hand, or home
    q.PZ.zSave({ deps: g.deps || null, pop: Math.max(g.pop || 0, old), tmax: g.tmax || 0, ter: g.ter || 0, add: [...new Set([...(g.add || []), ...((g.pop || 0) > old ? [] : own)])] });
    zWd = old; localStorage.setItem('kcWideQ', '1'); if (!await zRun(rec, () => {}, 'bg')) { zWd = 0; localStorage.removeItem('kcWideQ'); }
  } catch (e) { zWd = 0; localStorage.removeItem('kcWideQ'); if (e.message === 'trop') ls.set('kcWide', key); }
}
addEventListener('load', () => setTimeout(zWide, 9000, 0));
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

window.KC = { answer, judging: () => JQ.length, state: () => ({ on: ON, signed: !!S, lost, email: S ? S.email : '', waiting: waiting(), pulled, lastOk, lastErr, zone: zInfo() }), open: openAcc, openZone, openHome, chips: () => ZP && ZP.chips || [], de: zDe, full: () => zbg, pull, push, drain, decode, welcome, nudge: { check: nudgeCheck, open: openNudge, manches }, terrUp: zTerrUp };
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


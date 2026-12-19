// ==UserScript==
// @name         Torn War Helper
// @namespace    https://github.com/everwood1220
// @version      0.2.80
// @description  Ranked war page: adds stats + group from your target sheet and live hospital and travel timers to the enemy list. Optional FF Scouter fair fight estimates.
// @author       Everwood [62912]
// @license      MIT
// @homepageURL  https://github.com/everwood1220/torn-war-helper
// @updateURL    https://raw.githubusercontent.com/everwood1220/torn-war-helper/main/torn-war-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/everwood1220/torn-war-helper/main/torn-war-helper.user.js
// @match        https://www.torn.com/factions.php*
// @match        https://torn.com/factions.php*
// @include      https://www.torn.com/factions.php*
// @include      https://torn.com/factions.php*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_setClipboard
// @connect      api.torn.com
// @connect      docs.google.com
// @connect      googleusercontent.com
// @connect      ffscouter.com
// @run-at       document-idle
// ==/UserScript==

(function(){
const TWH_VERSION = '0.2.80'; // fallback if GM_info is unavailable
const twhVer = () => { try { return (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || TWH_VERSION; } catch(e){ return TWH_VERSION; } };
'use strict';
const API = 'https://api.torn.com/v2';
const SPACING = 700, MEMBERS_EVERY = 30000, WARS_EVERY = 5 * 60000, SHEET_EVERY = 10 * 60000;

// ---------- storage ----------
const get = (k, d) => { try{ const v = GM_getValue(k); return v === undefined ? d : v; }catch(e){ return d; } };
const set = (k, v) => { try{ GM_setValue(k, v); }catch(e){} };
let apiKey = get('apiKey', ''), sheetUrl = get('sheetUrl', '');
let sheet = get('sheetCache', null);                  // {ts, url, players: {id: {stats, group, name}}}
const state = {me: 0, myFaction: 0, enemy: 0, enemyName: '', members: {}, membersAt: 0, warsAt: 0, note: '', sheetNote: ''};

// ---------- helpers ----------
const now = () => Date.now() / 1000;   // status.until is a Unix time; counted down with this computer's clock
function fmtStats(n){
  if(n == null || !isFinite(n)) return '';
  for(const [v, u] of [[1e15,'Q'],[1e12,'T'],[1e9,'B'],[1e6,'M'],[1e3,'K']]) if(Math.abs(n) >= v) return parseFloat((n / v).toPrecision(3)) + u;
  return String(Math.round(n));
}
function fmtLeft(s){ s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); }
function xhr(url){
  return new Promise((resolve, reject) => GM_xmlhttpRequest({method: 'GET', url, timeout: 20000,
    onload: r => resolve(r), onerror: () => reject(new Error('Network error')), ontimeout: () => reject(new Error('Timed out'))}));
}

// ---------- target sheet (same rules as the Target Tracker) ----------
function sheetUrlInfo(url){
  url = String(url || '').trim();
  let m = url.match(/\/spreadsheets\/d\/e\/([A-Za-z0-9_-]+)/);
  const gm = url.match(/[#&?]gid=(\d+)/), gid = gm ? gm[1] : '0';
  if(m) return ['https://docs.google.com/spreadsheets/d/e/' + m[1] + '/pub?output=csv&gid=' + gid];
  m = url.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/) || url.match(/^([A-Za-z0-9_-]{30,})$/);
  if(!m) return null;
  return ['https://docs.google.com/spreadsheets/d/' + m[1] + '/export?format=csv&gid=' + gid,
          'https://docs.google.com/spreadsheets/d/' + m[1] + '/gviz/tq?tqx=out:csv&gid=' + gid];
}
function parseCSV(text){
  const rows = []; let row = [], f = '', q = false;
  text = String(text || '').replace(/^\uFEFF/, '');
  for(let i = 0; i < text.length; i++){
    const c = text[i];
    if(q){ if(c === '"'){ if(text[i+1] === '"'){ f += '"'; i++; } else q = false; } else f += c; }
    else if(c === '"') q = true;
    else if(c === ','){ row.push(f); f = ''; }
    else if(c === '\n' || c === '\r'){ if(c === '\r' && text[i+1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += c;
  }
  if(f !== '' || row.length){ row.push(f); rows.push(row); }
  return rows.map(r => r.map(s => s.trim()));
}
function parseStatNumber(s){
  if(s == null) return null;
  const m = String(s).trim().replace(/[$\s]/g, '').match(/^(\d[\d,]*(?:\.\d+)?)([kmbtq])?$/i);
  if(!m) return null;
  const n = parseFloat(m[1].replace(/,/g, '')) * ({k:1e3, m:1e6, b:1e9, t:1e12, q:1e15}[(m[2] || '').toLowerCase()] || 1);
  return isFinite(n) ? n : null;
}
const NAME_ID_RE = /([^\[\]\t,]*?)\s*\[(\d{1,8})\]/g;
const isHeaderCell = c => /\bgroup\s*\d+\b/i.test(c) || /attack\s*focus/i.test(c) || /^(player\s*)?ids?$/i.test(c);
// "Name [123]" cells (stats in the next cell), grouped by "Group N" / "Attack focus" header rows; bare IDs under those headers too
function extractPlayers(grid){
  let colInfo = []; const out = {};
  const put = p => { const ex = out[p.id]; if(!ex){ out[p.id] = p; return; }
    if(ex.stats == null && p.stats != null) ex.stats = p.stats; if(!ex.group && p.group) ex.group = p.group; if(!ex.name && p.name) ex.name = p.name; };
  grid.forEach(row => {
    const hasPlayer = row.some(c => /\[\d{1,8}\]/.test(c));
    if(!hasPlayer && row.some(c => c && isHeaderCell(c))){
      colInfo = []; let cur = '';
      row.forEach((c, i) => { const g = c.match(/\bgroup\s*(\d+)\b/i);
        if(/attack\s*focus/i.test(c)) colInfo[i] = {group: cur};
        else if(g){ cur = 'G' + g[1]; colInfo[i] = {group: cur}; }
        else if(/^(player\s*)?ids?$/i.test(c)) colInfo[i] = {group: cur}; });
      return;
    }
    row.forEach((c, i) => {
      if(!c) return;
      const info = colInfo[i] || {group: ''}, next = row[i + 1];
      const stats = next && !/\[\d/.test(next) ? parseStatNumber(next) : null;
      const ms = []; let m; NAME_ID_RE.lastIndex = 0;
      while((m = NAME_ID_RE.exec(c))) ms.push(m);
      ms.forEach(m => put({id: +m[2], name: m[1].trim(), group: info.group, stats: ms.length === 1 ? stats : null}));
      if(!ms.length && colInfo[i] && /^\d{1,8}$/.test(c) && +c > 0) put({id: +c, name: '', group: info.group, stats: null});
    });
  });
  return out;
}
async function syncSheet(manual){
  if(!sheetUrl){ state.sheetNote = 'No sheet link set'; return; }
  const urls = sheetUrlInfo(sheetUrl);
  if(!urls){ state.sheetNote = 'Not a Google Sheets link'; return; }
  let err = '';
  for(const u of urls){
    try{
      const r = await xhr(u);
      if(r.status !== 200){ err = 'Google returned HTTP ' + r.status; continue; }
      if(/^\s*<(!doctype|html)/i.test(r.responseText)){ err = 'Sheet is not shared publicly (anyone with the link can view)'; continue; }
      const players = extractPlayers(parseCSV(r.responseText));
      sheet = {ts: Date.now(), url: sheetUrl, players}; set('sheetCache', sheet);
      state.sheetNote = Object.keys(players).length + ' players from sheet' + (manual ? ' (just synced)' : '');
      paint(); return;
    }catch(e){ err = e.message; }
  }
  state.sheetNote = 'Sheet sync failed: ' + err + (sheet ? ' (using cached copy)' : '');
  paintPanel();
}

// ---------- Torn API: one paced queue ----------
const queue = []; let busy = false, lastCall = 0;
function enqueue(name, fn){ if(keyBad || deniedJobs.has(name) || queue.some(q => q.name === name)) return; queue.push({name, fn}); pump(); }
// 0.2.7: put a job at the front (moves it up if it's already waiting; skipped if the same job is running)
let running = '';
function enqueueFirst(name, fn){ if(keyBad || deniedJobs.has(name) || running === name) return; const i = queue.findIndex(q => q.name === name); const job = i >= 0 ? queue.splice(i, 1)[0] : {name, fn}; queue.unshift(job); pump(); }
async function pump(){
  if(busy) return; busy = true;
  try{
    while(queue.length){
      const wait = Math.max(SPACING - (Date.now() - lastCall), apiHold - Date.now()); if(wait > 0) await new Promise(r => setTimeout(r, wait));   // 0.2.69: also waits out a code 5 back-off
      if(keyBad){ queue.length = 0; break; }   // 0.2.69: never call Torn with a dead key
      const ci = queue.findIndex(q => q.name === 'calls');   // 0.2.43: faction-call check always goes next
      const job = ci > 0 ? queue.splice(ci, 1)[0] : queue.shift(); lastCall = Date.now(); running = job.name;
      try{ await job.fn(); }catch(e){ state.note = e.message; paintPanel(); } finally { running = ''; }
    }
  } finally { busy = false; }
}
// 0.2.69: Torn's API rules - stop calling with an invalid / disabled / paused key, back off on "too many requests"
const KEY_DEAD = {2: 'Incorrect key', 10: 'Key owner is in federal jail', 13: 'Key disabled because the owner has been inactive', 18: 'Key is paused by its owner'};
let keyBad = get('keyBad', null);       // {code, msg, at}: kept until the key is saved again in settings
let apiHold = 0, apiHoldWhy = '';       // ms timestamp: no Torn calls before this (codes 5, 8, 9, 14)
const deniedJobs = new Set();           // jobs that got code 16 (key access level too low), skipped until the key is saved again
const keyOk = () => !!apiKey && !keyBad;
const keyBadText = () => keyBad ? 'Torn API stopped - error ' + keyBad.code + ': ' + (KEY_DEAD[keyBad.code] || keyBad.msg || 'key error') + '. Fix the key on Torn (or paste a new one) and press Save to resume.' : '';
async function api(path){
  if(!apiKey) throw new Error('Set your API key in ⚙');
  if(keyBad) throw new Error(keyBadText());
  const r = await xhr(API + path + (path.includes('?') ? '&' : '?') + 'comment=WarHelper&key=' + encodeURIComponent(apiKey));
  let j; try{ j = JSON.parse(r.responseText); }catch(e){ throw new Error('Bad response from Torn'); }
  if(j && j.error){
    const code = +j.error.code, msg = String(j.error.error || '');
    if(KEY_DEAD[code]){ keyBad = {code, msg, at: Date.now()}; set('keyBad', keyBad); queue.length = 0; }
    else if(code === 16){ if(running) deniedJobs.add(running); }
    else if(code === 5){ apiHold = Date.now() + 60000; apiHoldWhy = 'Too many requests (error 5) - pausing Torn calls for 60 s'; }
    else if(code === 8 || code === 9){ apiHold = Date.now() + 300000; apiHoldWhy = 'Torn API unavailable (error ' + code + ') - pausing Torn calls for 5 min'; }
    else if(code === 14){ apiHold = Date.now() + 600000; apiHoldWhy = 'Daily read limit reached (error 14) - pausing Torn calls for 10 min'; }
    const e = new Error('Torn API error ' + code + ': ' + msg); e.code = code; throw e;
  }
  return j;
}
async function loadMe(){
  const j = await api('/user/faction');
  state.myFaction = (j.faction && (j.faction.id || j.faction.faction_id)) || 0;
}
async function loadWar(){
  const j = await api('/faction/wars');
  state.warsAt = Date.now();
  const w = j.wars && j.wars.ranked, fs = (w && w.factions) || [];
  const enemy = fs.find(f => f.id !== state.myFaction);
  const mine = fs.find(f => f.id === state.myFaction);
  state.enemy = enemy ? enemy.id : 0; state.enemyName = enemy ? enemy.name : ''; state.myName = mine ? mine.name : '';
  state.note = state.enemy ? '' : 'No ranked war found';
}
async function loadMembers(){
  if(!state.enemy) return;
  const j = await api('/faction/' + state.enemy + '/members?striptags=true');
  const list = Array.isArray(j.members) ? j.members : Object.entries(j.members || {}).map(([id, m]) => Object.assign({id: +id}, m));
  const map = {};
  list.forEach(m => { map[m.id] = {name: m.name, level: m.level, state: m.status && m.status.state || '', desc: m.status && m.status.description || '', details: m.status && m.status.details || '', until: m.status && +m.status.until || 0, la: m.last_action ? {ts: +m.last_action.timestamp || 0, rel: m.last_action.relative || '', st: m.last_action.status || ''} : null}; });
  state.members = map; state.membersAt = Date.now(); state.note = '';
  paint();
  hospBeepCatchup = false;
}
function onWarPage(){ return /factions\.php/.test(location.href) && /war/i.test(location.hash + location.search); }
function schedule(){
  if(!keyOk() || document.hidden || !onWarPage()) return;
  if(!state.myFaction){ enqueue('me', loadMe); }
  if(Date.now() - state.warsAt > WARS_EVERY) enqueue('wars', loadWar);
  if(Date.now() - state.membersAt > MEMBERS_EVERY) enqueue('members', loadMembers);
  if(sheetUrl && !get('sheetCleared', false) && (!sheet || sheet.url !== sheetUrl || Date.now() - sheet.ts > SHEET_EVERY)){ if(!syncing){ syncing = true; syncSheet().finally(() => { syncing = false; }); } }
}
let syncing = false;

// ---------- 0.2.69: FF Scouter (optional, off by default) ----------
// ffscouter.com is a separate community service (built against its OpenAPI spec 1.22.0). Nothing is sent there unless you turn it on.
// When on, the FF Scouter key (your Torn key unless you enter another) and the enemy player IDs go to ffscouter.com/api/v1.
// Batched (up to 100 IDs per call), cached 1 hour per player (FF Scouter's guidance), fetched only while this tab is in front.
const FFS_API = 'https://ffscouter.com/api/v1', FFS_SITE = 'https://ffscouter.com/', FFS_PRIVACY = 'https://ffscouter.com/privacy', FFS_PREMIUM = 'https://ffscouter.com/premium';
const FFS_TTL = 3600e3, FFS_KEEP = 24 * 3600e3, FFS_BATCH = 100, FFS_GAP = 15000, FFS_OLD = 14 * 86400;
const FFS_KEYERR = {1: 'No key was sent', 2: 'Key format is wrong (16 letters/numbers)', 6: 'This key is not registered with FF Scouter', 4010: 'Your account is banned from FF Scouter', 4011: 'Your faction is banned from FF Scouter'};
const ffsOn = () => !!get('ffsOn', false);
const ffsKey = () => String(get('ffsKey', '') || apiKey || '').trim();
const ffsTag = k => k ? k.length + ':' + k.slice(-4) : '';      // which key a status belongs to (not the key itself)
let ffsCache = get('ffsCache', null) || {};    // {id: {at, ff, bs, bsh, bss, upd, src, dist, spy, alt}}
let ffsSt = get('ffsStatus', null) || {};      // {k, checked, registered, premium, premExp, policyUpdate, blocked: {code, msg, k}}
let ffsBusy = false, ffsNext = 0, ffsFails = 0, ffsNote = '';
const ffsBlocked = () => !!(ffsSt.blocked && ffsSt.blocked.k === ffsTag(ffsKey()));
const ffsSave = () => set('ffsStatus', ffsSt);
function ffsReset(){ delete ffsSt.blocked; ffsSt.checked = 0; ffsSave(); ffsNext = 0; ffsFails = 0; ffsNote = ''; }
function ffsXhr(method, url, body){
  return new Promise((resolve, reject) => GM_xmlhttpRequest({method, url, timeout: 20000, headers: body ? {'Content-Type': 'application/json', 'Accept': 'application/json'} : {'Accept': 'application/json'},
    data: body ? JSON.stringify(body) : undefined, onload: r => resolve(r), onerror: () => reject(new Error('Network error')), ontimeout: () => reject(new Error('Timed out'))}));
}
async function ffsReq(path, body){
  const r = await ffsXhr(body ? 'POST' : 'GET', FFS_API + path, body);
  let j = null; try{ j = JSON.parse(r.responseText); }catch(e){}
  if(r.status === 200 && j) return j;
  const e = new Error((j && j.error) || ('FF Scouter returned HTTP ' + r.status)); e.code = j && +j.code || 0; e.status = r.status; e.retry = j && +j.retry_after_seconds || 0; e.j = j; throw e;
}
function ffsFail(e, key){
  const keyErr = FFS_KEYERR[e.code] && ((e.status === 400 && e.code <= 2) || e.status === 401 || e.status === 403);
  if(keyErr){ ffsSt.blocked = {code: e.code, msg: FFS_KEYERR[e.code], k: ffsTag(key)}; ffsSave(); ffsNote = ''; return; }   // stop until settings change
  if(e.status === 429){ ffsNext = Date.now() + Math.max(30, e.retry || 60) * 1000; ffsNote = 'FF Scouter rate limit - waiting ' + Math.round((ffsNext - Date.now()) / 1000) + ' s'; return; }
  ffsFails++; const wait = Math.min(30 * 60e3, 60e3 * Math.pow(2, ffsFails - 1));   // network / server trouble: 1, 2, 4 ... 30 min
  ffsNext = Date.now() + wait; ffsNote = 'FF Scouter: ' + e.message + ' - retrying in ' + Math.round(wait / 60e3) + ' min';
}
async function ffsCheck(){
  const key = ffsKey();
  if(!/^[A-Za-z0-9]{16}$/.test(key)){ ffsSt.blocked = {code: 2, msg: key ? FFS_KEYERR[2] : 'No key - set your Torn API key first', k: ffsTag(key)}; ffsSave(); return; }
  try{
    const j = await ffsReq('/check-key?key=' + encodeURIComponent(key));
    Object.assign(ffsSt, {k: ffsTag(key), checked: Date.now(), registered: !!j.is_registered, premium: !!j.is_premium, premExp: +j.premium_expires_at || +j.faction_premium_expires_at || 0, policyUpdate: !!j.policy_update_required});
    if(j.is_registered) delete ffsSt.blocked; else ffsSt.blocked = {code: 6, msg: FFS_KEYERR[6], k: ffsTag(key)};
    ffsSave(); ffsFails = 0; ffsNote = '';
  }catch(e){ ffsFail(e, key); }
}
async function ffsRegister(){
  const key = ffsKey();
  if(!/^[A-Za-z0-9]{16}$/.test(key)){ ffsNote = 'Set a 16-character key first.'; return; }
  try{ await ffsReq('/register', {key, agree_to_data_policy: true, signup_source: 'TornWarHelper'}); ffsNote = 'Registered. FF Scouter can take up to 5 minutes before estimates show.'; }
  catch(e){ if(e.code === 8 && e.status === 409) ffsNote = 'Already registered.';
    else { ffsNote = 'Register failed: ' + e.message + (e.j && e.j.torn_code ? ' (Torn error ' + e.j.torn_code + ')' : ''); return; } }
  delete ffsSt.blocked; ffsSt.checked = 0; ffsSave(); await ffsCheck();
}
const ffsNum = v => v == null || v === '' || !isFinite(+v) ? null : +v;
function ffsSlim(x, t){
  const o = {at: t, ff: ffsNum(x.fair_fight), bs: ffsNum(x.bs_estimate), bsh: x.bs_estimate_human || '', bss: ffsNum(x.bss_public), upd: +x.last_updated || 0, src: x.source || ''};
  if(x.distribution && x.distribution.distribution_human) o.dist = String(x.distribution.distribution_human);
  const sp = Array.isArray(x.spies) && x.spies.length ? x.spies.slice().sort((a, b) => (+b.last_updated || 0) - (+a.last_updated || 0))[0] : null;
  if(sp && sp.total != null) o.spy = {total: +sp.total, upd: +sp.last_updated || 0, src: sp.source || ''};
  const av = x.available_estimates || {}, alt = [];
  ['bss', 'premium', 'spies'].forEach(n => { const a = av[n]; if(a && (a.bs_estimate != null || a.fair_fight != null)) alt.push([n, a.bs_estimate_human || fmtStats(+a.bs_estimate), ffsNum(a.fair_fight), +a.last_updated || 0]); });
  if(alt.length > 1) o.alt = alt;
  return o;
}
function ffsPrune(){ const t = Date.now(); Object.keys(ffsCache).forEach(id => { if(!ffsCache[id] || t - ffsCache[id].at > FFS_KEEP) delete ffsCache[id]; }); }
const ffsWanted = () => { const t = Date.now(); return Object.keys(state.members).filter(id => { const c = ffsCache[id]; return !c || t - c.at > FFS_TTL; }); };
async function ffsLoad(ids, key){
  try{
    const j = await ffsReq('/get-stats?key=' + encodeURIComponent(key) + '&targets=' + ids.join(','));
    const t = Date.now(), got = new Set();
    (Array.isArray(j) ? j : []).forEach(x => { if(!x || !x.player_id) return; got.add(String(x.player_id)); ffsCache[x.player_id] = ffsSlim(x, t); });
    ids.forEach(id => { if(!got.has(String(id))) ffsCache[id] = {at: t, ff: null, bs: null}; });   // no answer for this ID: don't ask again for an hour
    ffsPrune(); set('ffsCache', ffsCache);
    ffsFails = 0; ffsNote = ''; ffsNext = Date.now() + FFS_GAP;
    try{ paint(); }catch(e){}
  }catch(e){ ffsFail(e, key); }
}
function ffsSchedule(){
  if(!ffsOn() || ffsBusy || Date.now() < ffsNext || !tabActive() || !onWarPage() || ffsBlocked()) return;
  const key = ffsKey(); if(!key) return;
  const run = p => { ffsBusy = true; p.finally(() => { ffsBusy = false; try{ paintPanel(); }catch(e){} }); };
  if(!ffsSt.checked || ffsSt.k !== ffsTag(key) || Date.now() - ffsSt.checked > 24 * 3600e3){ ffsNext = Date.now() + 3000; return run(ffsCheck()); }   // check-key once a day
  const ids = ffsWanted(); if(!ids.length) return;
  run(ffsLoad(ids.slice(0, FFS_BATCH), key));
}
// display
const ffsCls = ff => ff == null ? 'n' : ff < 2 ? 'g' : ff < 4 ? 'y' : 'r';     // low FF green (easy), high red (much stronger than you)
const ffsFmt = ff => ff == null ? '?' : ff >= 10 ? ff.toFixed(1) : ff.toFixed(2);
const ffsAgo = ts => ts ? compactAgo(ts) + ' ago' : 'unknown';
const ffsSrc = s => ({bss: 'battle stat score', premium: 'FF Scouter premium', spies: 'spy', spy: 'spy'}[s] || s || '?');
function ffsTip(f){
  const L = [];
  if(f.ff == null && f.bs == null){ L.push('FF Scouter: no estimate for this player yet'); return L; }
  L.push('FF Scouter: fair fight ' + ffsFmt(f.ff) + (f.bs != null ? ', est. stats ' + (f.bsh || fmtStats(f.bs)) : ''));
  L.push('Source: ' + ffsSrc(f.src) + ', estimate updated ' + ffsAgo(f.upd) + (f.upd && now() - f.upd > FFS_OLD ? ' (old)' : ''));
  if(f.dist) L.push('Build: ' + f.dist);
  if(f.spy) L.push('Spy: ' + fmtStats(f.spy.total) + ' total (' + (f.spy.src || 'spy') + ', ' + ffsAgo(f.spy.upd) + ')');
  if(f.alt) L.push('All estimates: ' + f.alt.map(a => ffsSrc(a[0]) + ' ' + a[1] + (a[2] != null ? ' (FF ' + ffsFmt(a[2]) + ')' : '')).join(', '));
  if(f.bss != null) L.push('Battle stat score: ' + f.bss.toLocaleString());
  L.push('Fetched ' + compactAgo(Math.floor(f.at / 1000)) + ' ago from ffscouter.com');
  return L;
}
// stats cell: sheet stats stay first; FF Scouter's estimate (~) fills in when the sheet has none; FF badge after
function statsCellHtml(id, p){
  const f = ffsOn() ? ffsCache[id] : null, tip = [];
  if(p && p.stats != null) tip.push('Battle stats from your target sheet: ' + fmtStats(p.stats));
  if(f) tip.push(...ffsTip(f));
  const t = escH(tip.join('\n')).replace(/\n/g, '&#10;');
  let h = p && p.stats != null ? '<span class="twh-sv" title="' + t + '">' + fmtStats(p.stats) + '</span>'
    : f && f.bs != null ? '<span class="twh-sv twh-ffe" title="' + t + '">~' + fmtStats(f.bs) + '</span>' : '';
  if(f) h += '<span class="twh-ff twh-ff-' + ffsCls(f.ff) + (f.upd && now() - f.upd > FFS_OLD ? ' twh-ffold' : '') + '" title="' + t + '">' + ffsFmt(f.ff) + '</span>';
  return h;
}

// ---------- page: find enemy rows by profile links, inject once, update in place ----------
const CSS = `
.twh-col{flex-shrink:0 !important;display:flex !important;flex-direction:column !important;align-items:flex-start !important;justify-content:center !important;box-sizing:border-box !important;padding-left:2px !important;padding-right:1px !important;white-space:nowrap !important}
.twh-colh{justify-content:center !important}
.twh-tag{display:inline-flex;gap:2px;margin-left:0;vertical-align:middle;font:600 10px/1.2 Arial,sans-serif}
.twh-tag span{padding:1px 2px;font-size:9.5px;border-radius:3px;background:#2b3442;color:#e6edf5;white-space:nowrap}
.twh-tag span.twh-g{display:inline-block !important;min-width:14px !important;text-align:center !important;font:700 10.5px/13px Arial,sans-serif !important;padding:1px 3px !important;border-radius:3px !important;opacity:1 !important;filter:none !important;text-shadow:none !important;background:#24527a !important;color:#fff !important} .twh-tag span.twh-g.g1{background:#2e9e44 !important;color:#fff !important} .twh-tag span.twh-g.g2{background:#f0b429 !important;color:#000 !important} .twh-tag span.twh-g.g3{background:#8b5cf6 !important;color:#fff !important}
.twh-tag{opacity:1 !important;filter:none !important}
.twh-cd{display:inline-block;margin:1px 0 0;font:700 10px/12px Arial,sans-serif;font-variant-numeric:tabular-nums;padding:0 3px;border-radius:3px;white-space:nowrap}
.twh-cd.down{color:#8b1a1a;background:#f8d7da;border:1px solid #f1aeb5} .twh-cd.red{color:#fff;background:#b3261e} .twh-cd.amber{color:#1d1400;background:#f0b429} .twh-cd.green{color:#06210f;background:#3ecf73} .twh-cd.up{color:#0f5132;background:#d1e7dd;border:1px solid #a3cfbb} .twh-cd.zero{color:#8a929b;background:transparent;font-weight:400} .twh-cd.travel{color:#fff;background:#1e6bb8;border:1px solid #7eb8e0}
.twh-top{display:flex;align-items:center;min-height:13px;white-space:nowrap}
/* wide layout: stack the two faction blocks, enemy first, both full width */
[data-twh-wrap]{display:flex !important;flex-direction:column !important;flex-wrap:nowrap !important;align-items:stretch !important}
[data-twh-wrap] > [data-twh-enemy]{order:1 !important;width:100% !important;max-width:none !important;float:none !important;flex:0 0 auto !important;margin-left:0 !important;margin-right:0 !important}
[data-twh-wrap] > [data-twh-ours]{order:2 !important;width:100% !important;max-width:none !important;float:none !important;flex:0 0 auto !important;margin-left:0 !important;margin-right:0 !important}
[data-twh-wrap] > :not([data-twh-enemy]):not([data-twh-ours]){order:3}
[data-twh-wrap] > .faction-names{order:-1 !important;width:auto !important;float:none !important;flex:0 0 auto !important}
/* 0.2.1: header and rows share one CSS grid, cells placed by role (never by DOM position) */
/* 0.2.5: never un-hide a row another script hid (TornTools adds .tt-hidden; also [hidden] / inline display:none) */
[data-twh-row]:not(.tt-hidden):not(.twh-hidden):not([hidden]):not([style*="display: none"]):not([style*="display:none"]){display:grid !important;grid-auto-flow:column !important;width:100% !important;box-sizing:border-box !important;padding-left:0 !important;padding-right:0 !important;column-gap:0 !important}
[data-twh-row="enemy"]{grid-template-columns:minmax(0,3fr) 52px 64px 40px 70px 60px calc(var(--twh-stw,80px) + 24px) 74px !important}
[data-twh-row="ours"]{grid-template-columns:minmax(0,3fr) 52px 60px calc(var(--twh-stw,80px) + 24px) 74px !important}
[data-twh-row] > [data-twh-cell]{grid-row:1 !important;box-sizing:border-box !important;width:auto !important;min-width:0 !important;max-width:none !important;flex:none !important;margin:0 !important;padding:0 4px !important;overflow:hidden !important;float:none !important}
[data-twh-row] > [data-twh-cell="name"]{grid-column:1 !important}
[data-twh-row] > [data-twh-cell="level"]{grid-column:2 !important}
[data-twh-row="enemy"] > [data-twh-cell="stats"]{grid-column:3 !important}
[data-twh-row="enemy"] > [data-twh-cell="grp"]{grid-column:4 !important}
[data-twh-row="enemy"] > [data-twh-cell="hosp"]{grid-column:5 !important}
[data-twh-row="enemy"] > [data-twh-cell="score"]{grid-column:6 !important}
[data-twh-row="enemy"] > [data-twh-cell="status"]{grid-column:7 !important}
[data-twh-row="enemy"] > [data-twh-cell="attack"]{grid-column:8 !important}
[data-twh-row="ours"] > [data-twh-cell="score"]{grid-column:3 !important}
[data-twh-row="ours"] > [data-twh-cell="status"]{grid-column:4 !important}
[data-twh-row="ours"] > [data-twh-cell="attack"]{grid-column:5 !important}
/* 0.2.11 normal (side-by-side) mode: rows only; containers untouched unless the strict split check passes */
body.twh-side [data-twh-row="enemy"]{grid-template-columns:minmax(0,1fr) 40px 56px 32px 60px 44px var(--twh-stw,72px) 56px !important}
body.twh-side [data-twh-row="ours"]{grid-template-columns:minmax(0,1fr) 40px 44px var(--twh-stw,72px) 56px !important}
/* 0.2.15: side-mode headers slightly smaller so Level / Score fit their columns */
body.twh-side [data-twh-row]:not(:has(a[href*="profiles.php?XID="])) > [data-twh-cell]:is([data-twh-cell="level"],[data-twh-cell="score"],[data-twh-cell="stats"],[data-twh-cell="hosp"]){font-size:calc(var(--twh-fs,16px) * .78) !important;letter-spacing:-.2px}
body.twh-side [data-twh-row] > [data-twh-cell]{padding:0 2px !important}
/* 0.2.16: wide mode only - Reason column after Hosp */
body:not(.twh-side) [data-twh-row="enemy"]{grid-template-columns:minmax(0,3fr) 52px 64px 40px 70px 130px 60px calc(var(--twh-stw,80px) + 24px) 74px !important}
body:not(.twh-side) [data-twh-row="enemy"] > [data-twh-cell="reason"]{grid-column:6 !important}
body:not(.twh-side) [data-twh-row="enemy"] > [data-twh-cell="score"]{grid-column:7 !important}
body:not(.twh-side) [data-twh-row="enemy"] > [data-twh-cell="status"]{grid-column:8 !important}
body:not(.twh-side) [data-twh-row="enemy"]{grid-template-columns:minmax(0,3fr) 52px 64px 40px 70px 130px 60px calc(var(--twh-stw,80px) + 24px) var(--twh-lw,58px) 74px !important}
body:not(.twh-side) [data-twh-row="enemy"] > [data-twh-cell="last"]{grid-column:9 !important}
body:not(.twh-side) [data-twh-row="enemy"] > [data-twh-cell="attack"]{grid-column:10 !important}
body.twh-side [data-twh-row] > [data-twh-cell="last"]{display:none !important}
/* 0.2.27: wide mode - Last moved to column 2. 0.2.70: Last now sits between Status and Attack */
body:not(.twh-side) [data-twh-row="enemy"]{grid-template-columns:minmax(0,3fr) 52px 64px 40px 70px 130px 60px calc(var(--twh-stw,80px) + 24px) var(--twh-lw,58px) 74px !important}
body:not(.twh-side) [data-twh-row="enemy"] > [data-twh-cell="level"]{grid-column:2 !important}
body:not(.twh-side) [data-twh-row="enemy"] > [data-twh-cell="stats"]{grid-column:3 !important}
body:not(.twh-side) [data-twh-row="enemy"] > [data-twh-cell="grp"]{grid-column:4 !important}
body:not(.twh-side) [data-twh-row="enemy"] > [data-twh-cell="hosp"]{grid-column:5 !important}
body:not(.twh-side) [data-twh-row="enemy"] > [data-twh-cell="reason"]{grid-column:6 !important}
body:not(.twh-side) [data-twh-row="enemy"] > [data-twh-cell="score"]{grid-column:7 !important}
body:not(.twh-side) [data-twh-row="enemy"] > [data-twh-cell="status"]{grid-column:8 !important}
body:not(.twh-side) [data-twh-row="enemy"] > [data-twh-cell="last"]{grid-column:9 !important}
body:not(.twh-side) [data-twh-row="enemy"] > [data-twh-cell="attack"]{grid-column:10 !important}
/* 0.2.22 normal mode (neither checkbox): Torn's equal 50/50 widths; drop Stats/Grp so names still fit */
body.twh-side.twh-normal [data-twh-row="enemy"]{grid-template-columns:minmax(0,1fr) 40px 0 0 60px 44px var(--twh-stw,72px) 56px !important}
body.twh-side.twh-normal [data-twh-row="enemy"] > :is([data-twh-cell="stats"],[data-twh-cell="grp"]){visibility:hidden !important;padding:0 !important}
.twh-c-last{flex-direction:row !important;align-items:center !important}
/* 0.2.72: Last action as a filled pill. 0.2.73: normal weight. 0.2.75: colors follow Torn (green=online, yellow=idle/recent, grey=15+ min offline) */
.twh-la{display:inline-block;min-width:2.6em;padding:1px 5px;border-radius:3px;text-align:center;font-weight:normal !important;font-variant-numeric:tabular-nums;line-height:1.2 !important;white-space:nowrap;text-shadow:none !important}.twh-la.green{background:#2e9e44 !important;color:#fff !important}.twh-la.yellow{background:#f0b429 !important;color:#1d1400 !important}.twh-la.grey{background:#5c6570 !important;color:#fff !important}.twh-la.none{background:transparent !important;color:#8a929b !important;font-weight:normal !important}
/* 0.2.75: blue OK tag (termed wars only) for players inactive 15+ min */
.twh-ok{display:inline-block;margin-left:3px;padding:1px 4px;border-radius:3px;background:#1e6bb8 !important;color:#fff !important;font-weight:normal !important;font-variant-numeric:tabular-nums;line-height:1.2 !important;white-space:nowrap;letter-spacing:.2px;text-shadow:none !important}
body.twh-termok:not(.twh-side) [data-twh-row="enemy"]{--twh-lw:86px}
body.twh-side [data-twh-row] > [data-twh-cell="reason"]{display:none !important}
.twh-c-reason{flex-direction:row !important;align-items:center !important}
.twh-rs{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;max-width:100%;overflow:hidden;white-space:normal;line-height:1.15;font-size:.82em;word-break:break-word}
.twh-rs.none{color:#8a929b}
/* 0.2.51: Push timer alerts ordered First, Final, then War horn */
/* 0.2.52: Removed Re-sync sheet and Copy layout info buttons */
/* 0.2.53: (rolled back in 0.2.54) Delete stored data & reset button */
/* 0.2.54: Rolled back 0.2.53: removed Delete stored data & reset */
/* 0.2.59: Added Horn 2 (warhorn2); War horn renamed Horn 1 */
/* 0.2.62: PUSH call sound now plays when a timed push ("push at HH:MM") arrives from chat or messages; before it only played for push-now */
/* 0.2.61: Default PUSH call sound = Horn 1 (warhorn2); push-time horn stays Horn 2 (warhorn) */
/* 0.2.60: Swapped Horn 1 / Horn 2 names */
/* 0.2.58: Restored Delete stored data & reset */
/* 0.2.68: Alerts/sounds/chat-call reading only while the Torn tab is in front (Torn unfocused-page rule). Missed alerts are marked fired, not replayed. */
/* 0.2.50: settings section headings larger/bolder with dividers */
/* 0.2.49: Reason always centered (cell + header + wrapped text), beats Torn/TornTools left alignment */
body:not(.twh-side) [data-twh-row] > [data-twh-cell="reason"],body:not(.twh-side) [data-twh-row] > .twh-c-reason{display:flex !important;flex-direction:row !important;justify-content:center !important;align-items:center !important;text-align:center !important;padding-left:2px !important;padding-right:2px !important;min-width:0 !important;overflow:hidden !important}
body:not(.twh-side) [data-twh-row] > [data-twh-cell="reason"] .twh-rs{text-align:center !important;margin:0 auto !important;flex:0 1 auto !important;max-width:100% !important}
[data-twh-row] > [data-twh-cell="extra"],[data-twh-row] > .twh-c-est{display:none !important}
[data-twh-row].tt-hidden,[data-twh-row][hidden],li.tt-hidden,li[hidden]{display:none !important}
.twh-c-stats,.twh-c-grp,.twh-c-hosp{flex-direction:row !important;align-items:center !important}
[data-twh-sortlist]{display:flex !important;flex-direction:column !important}
[data-twh-row="enemy"]:not(:has(a[href*="profiles.php?XID="])) > [data-twh-cell]:is([data-twh-cell="name"],[data-twh-cell="level"],[data-twh-cell="stats"],[data-twh-cell="grp"],[data-twh-cell="hosp"],[data-twh-cell="reason"],[data-twh-cell="score"],[data-twh-cell="status"],[data-twh-cell="last"]){cursor:pointer !important;user-select:none}
/* 0.2.4: every column uses the Level cell's font size (read at runtime into --twh-fs) */
[data-twh-row] > [data-twh-cell]:not([data-twh-cell="level"]),[data-twh-row] > [data-twh-cell]:not([data-twh-cell="level"]) *,[data-twh-row]:not(:has(a[href*="profiles.php?XID="])) > [data-twh-cell="level"]{font-size:var(--twh-fs,16px) !important}
[data-twh-row] .twh-tag span.twh-g{line-height:1.2 !important;padding:1px 6px !important;min-width:1.4em !important}
[data-twh-row] .twh-tag span,[data-twh-row] .twh-cd{line-height:1.2 !important;padding:1px 5px !important}
[data-twh-row] .twh-top{min-height:0 !important}
[data-twh-sorted]::after{font-size:.7em !important}
[data-twh-row="enemy"][data-twh-id]{cursor:pointer} .twh-flash{outline:1px solid #3ecf73;outline-offset:-1px}
[data-twh-sorted]::after{content:" \\25B2";font-size:9px;color:#f0b429} [data-twh-sorted="desc"]::after{content:" \\25BC"}
#twh-btn{position:fixed !important;left:14px;bottom:14px;z-index:2147483647 !important;display:block !important;width:38px;height:38px;border-radius:50%;border:1px solid #555;background:#1f242c;color:#fff;font-size:18px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.4)}
#twh-panel{position:fixed;left:14px;bottom:60px;max-height:calc(100vh - 80px);overflow-y:auto;z-index:2147483647;width:320px;background:#1f242c;color:#e6edf5;border:1px solid #555;border-radius:10px;padding:12px;font:13px/1.4 Arial,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.5)}
#twh-panel input{width:100%;box-sizing:border-box;margin:3px 0 8px;padding:5px 6px;background:#0f1216;color:#fff;border:1px solid #555;border-radius:5px}
#twh-panel button{margin:2px 6px 2px 0;padding:4px 9px;background:#2b3442;color:#fff;border:1px solid #666;border-radius:5px;cursor:pointer}
#twh-panel .twh-note{color:#9aa6b2;font-size:11px;margin:6px 0 0} #twh-panel .twh-st{margin:8px 0 0;font-size:12px}
#twh-panel label.twh-row{display:flex;align-items:center;gap:6px;margin:4px 0} #twh-panel label.twh-row input{width:auto;margin:0}
/* 0.2.69: FF Scouter - wider Stats column holds "stats + FF"; normal (50/50) mode shows the FF badge only */
body.twh-ffs:not(.twh-side) [data-twh-row="enemy"]{grid-template-columns:minmax(0,3fr) 52px 100px 40px 70px 130px 60px calc(var(--twh-stw,80px) + 24px) var(--twh-lw,58px) 74px !important}
body.twh-ffs.twh-side [data-twh-row="enemy"]{grid-template-columns:minmax(0,1fr) 40px 86px 32px 60px 44px var(--twh-stw,72px) 56px !important}
body.twh-ffs.twh-side.twh-normal [data-twh-row="enemy"]{grid-template-columns:minmax(0,1fr) 40px 40px 0 60px 44px var(--twh-stw,72px) 56px !important}
body.twh-ffs.twh-side.twh-normal [data-twh-row="enemy"] > [data-twh-cell="stats"]{visibility:visible !important;padding:0 1px !important}
body.twh-ffs.twh-side.twh-normal [data-twh-row="enemy"] > [data-twh-cell="stats"] .twh-sv{display:none !important}
.twh-tag span.twh-ffe{font-style:italic;opacity:.85}
.twh-tag span.twh-ff{font-weight:700 !important;font-variant-numeric:tabular-nums} .twh-tag span.twh-ff-g{background:#2e9e44 !important;color:#fff !important} .twh-tag span.twh-ff-y{background:#f0b429 !important;color:#1d1400 !important} .twh-tag span.twh-ff-r{background:#b3261e !important;color:#fff !important} .twh-tag span.twh-ff-n{background:#555 !important;color:#ddd !important} .twh-tag span.twh-ffold{opacity:.6;text-decoration:underline dotted}
#twh-panel a{color:#9fd3ff} #twh-panel table.twh-tos{border-collapse:collapse;width:100%;font-size:11px;margin:4px 0} #twh-panel table.twh-tos td{border:1px solid #444;padding:2px 4px;vertical-align:top} #twh-panel table.twh-tos td:first-child{font-weight:bold;white-space:nowrap}
/* 0.2.71: termed war outcome badge */
.twh-term{display:inline-flex !important;align-items:center;align-self:center;flex:0 0 auto !important;width:auto !important;float:none !important;margin:0 6px;padding:2px 8px;border-radius:4px;font:bold 11px/1.3 Arial,sans-serif;letter-spacing:.5px;white-space:nowrap;color:#fff;box-shadow:0 1px 3px rgba(0,0,0,.4);vertical-align:middle}
.twh-term[data-term="win"]{background:#2e9e44;border:1px solid #9be7a9} .twh-term[data-term="loss"]{background:#b3261e;border:1px solid #ff8a80}
#twh-panel label.twh-cap{justify-content:space-between;white-space:nowrap;margin:5px 0} #twh-panel label.twh-cap input{flex:0 0 90px;width:90px !important;text-align:right;padding:4px 6px}
/* 0.2.78: Attack stays clickable when Torn greys it out (hospital etc.). twh-atk = our link in place of Torn's grey span; twh-atk-on = Torn's own link re-enabled */
a.twh-atk,a.twh-atk-on,a.twh-atk *,a.twh-atk-on *{pointer-events:auto !important;cursor:pointer !important;opacity:1 !important;filter:none !important}
a.twh-atk,a.twh-atk-on{color:var(--twh-atkc,inherit) !important;text-decoration:none !important}
.twh-atk-txt{color:transparent !important}
a.twh-atk:hover{text-decoration:underline !important}
.twh-atk-off{display:none !important}
`;
function rowOf(a){
  // the member row: nearest list item, else the nearest ancestor that also holds the status text and stays small
  const li = a.closest('li'); if(li) return li;
  let el = a; for(let i = 0; i < 6 && el.parentElement; i++){ el = el.parentElement; if(/\b(Okay|Hospital|Traveling|Abroad|Jail)\b/.test(el.textContent) && el.querySelectorAll('a[href*="profiles.php?XID="]').length === 1) return el; }
  return null;
}
function statusEl(row){
  // the smallest element whose own text is the status word (class names are hashed, so match the text)
  const all = row.querySelectorAll('div,span,li');
  for(const el of all){ if(el.closest('.twh-tag,.twh-cd')) continue; if(el.children.length === 0 && /^(Hospital|Okay|Traveling|Abroad|Jail|Federal)/i.test(el.textContent.trim())) return el; }
  return null;
}
// ---------- own "Stats" column: a sibling cell after Level, in rows and in the list header ----------
// The list must keep its exact width, so the room for the new cell is taken from Score (first) and the name cell.
const COLW = 64;             // px, border-box
const MIN_SCORE = 36, MIN_NAME = 70;
function cellsOf(row, a){
  // the name cell = the link's ancestor that sits in a container with 4+ cells (Members | Level | Score | Status | Attack)
  let el = a;
  while(el && el !== row.parentElement){
    const par = el.parentElement; if(!par) return null;
    const kids = [...par.children].filter(k => !k.classList.contains('twh-col'));
    if(kids.length >= 4 && (par === row || row.contains(par))) return {box: par, name: el, kids};
    el = par;
  }
  return null;
}
function findLevel(kids, name, level){
  const after = kids.slice(kids.indexOf(name) + 1);
  const t = k => k.textContent.trim();
  return after.find(k => level && t(k) === String(level)) || after.find(k => /^\d{1,3}$/.test(t(k))) || after[0] || null;
}
function headerFor(row){
  // nearest ancestor holding a header-like line (a cell reading exactly "Level", no profile links)
  let anc = row.parentElement;
  for(let i = 0; i < 6 && anc; i++, anc = anc.parentElement){
    for(const h of anc.querySelectorAll('div,li,ul,tr')){
      if(h.contains(row) || h.querySelector('a[href*="profiles.php?XID="]')) continue;
      const kids = [...h.children].filter(k => !k.classList.contains('twh-col'));
      if(kids.length >= 4 && kids.some(k => /^level$/i.test(k.textContent.trim()))) return {h, kids};
    }
  }
  return null;
}
const W = el => el.getBoundingClientRect().width;
function setW(el, w){
  if(el.dataset.twhStyle === undefined) el.dataset.twhStyle = el.getAttribute('style') || '';
  // explicit border-box width; may shrink but never grow past it
  el.style.setProperty('box-sizing', 'border-box', 'important');
  el.style.setProperty('flex-grow', '0', 'important');
  el.style.setProperty('flex-basis', w + 'px', 'important');
  el.style.setProperty('width', w + 'px', 'important');
  el.style.setProperty('max-width', w + 'px', 'important');
  el.style.setProperty('min-width', '0', 'important');
  el.style.setProperty('overflow', 'hidden', 'important');
}
// Insert our cell after `lvl` inside `box`, shrinking `name` and the Score cell so the line keeps its width.
function addCol(box, name, lvl, header){
  let col = box.querySelector(':scope > .twh-col');
  const score = (col ? col : lvl).nextElementSibling;
  // remember the untouched widths once (survives our own repaints; a React re-render brings fresh cells)
  if(!name.dataset.twhOrig) name.dataset.twhOrig = W(name);
  if(score && !score.dataset.twhOrig) score.dataset.twhOrig = W(score);
  if(!col){
    col = document.createElement(lvl.tagName === 'TD' || lvl.tagName === 'TH' ? lvl.tagName : 'div');
    col.className = lvl.className + ' twh-col' + (header ? ' twh-colh' : '');
    col.style.cssText = 'box-sizing:border-box !important;flex:0 0 ' + COLW + 'px !important;width:' + COLW + 'px !important;max-width:' + COLW + 'px !important;min-width:0 !important;overflow:hidden !important';
    lvl.insertAdjacentElement('afterend', col);
  } else if(col.previousElementSibling !== lvl) lvl.insertAdjacentElement('afterend', col);
  const nw0 = +name.dataset.twhOrig, sw0 = score ? +score.dataset.twhOrig : 0;
  const fromScore = Math.min(COLW, Math.max(0, sw0 - MIN_SCORE));
  const fromName = Math.min(COLW - fromScore, Math.max(0, nw0 - MIN_NAME));
  const nw = nw0 - fromName, sw = sw0 - fromScore;
  if(name.dataset.twhW != nw){ setW(name, nw); name.dataset.twhW = nw; }
  if(score && score.dataset.twhW != sw){ setW(score, sw); score.dataset.twhW = sw; }
  return col;
}
function placeColumn(row, a, _, html, level){
  row.querySelectorAll('.twh-tag').forEach(t => { if(!t.closest('.twh-col')) t.remove(); });   // pre-0.1.4 inline tag
  const cs = cellsOf(row, a); if(!cs) return;
  const lvl = findLevel(cs.kids, cs.name, level); if(!lvl) return;
  const nameIdx = cs.kids.indexOf(cs.name), lvlIdx = cs.kids.indexOf(lvl);
  const col = addCol(cs.box, cs.name, lvl, false);
  row.__twhCol = col;
  const inner = html ? '<span class="twh-tag">' + html + '</span>' : '';
  // two lines: badge + group on top, hospital timer below
  let top = col.querySelector(':scope > .twh-top'), cd = col.querySelector(':scope > .twh-cd');
  if(!top){ col.textContent = ''; top = document.createElement('div'); top.className = 'twh-top'; cd = document.createElement('span'); cd.className = 'twh-cd zero'; cd.textContent = '0:00'; col.append(top, cd); }
  if(top.dataset.h !== inner){ top.innerHTML = inner; top.dataset.h = inner; }
  const hd = headerFor(row);
  if(hd && hd.kids[lvlIdx] && hd.kids[nameIdx]){
    const hc = addCol(hd.h, hd.kids[nameIdx], hd.kids[lvlIdx], true);
    if(hc.textContent !== 'Stats'){ hc.textContent = 'Stats'; hc.title = 'Battle stats and group from your target sheet (Torn War Helper)'; }
  }
}
// ---------- wide layout (0.2.1): enemy block full width on top, ours below; separate Stats | Grp | Hosp columns ----------
const wide = () => get('wide', false);   // 0.2.22: default off (normal side-by-side)
function resetLayout(){
  // undo everything layout-related (used when the mode changes)
  document.querySelectorAll('.twh-col').forEach(c => c.remove());
  document.querySelectorAll('[data-twh-style]').forEach(el => { const st = el.dataset.twhStyle; if(st) el.setAttribute('style', st); else el.removeAttribute('style'); delete el.dataset.twhStyle; delete el.dataset.twhW; delete el.dataset.twhOrig; });
  document.querySelectorAll('[data-twh-orig]').forEach(el => { delete el.dataset.twhOrig; delete el.dataset.twhW; });
  splitFailed = false; split = null; document.body.classList.remove('twh-side', 'twh-normal');
  ['twhWrap', 'twhEnemy', 'twhOurs', 'twhRow', 'twhCell', 'twhSplit'].forEach(k => document.querySelectorAll('[data-' + k.replace(/[A-Z]/g, c => '-' + c.toLowerCase()) + ']').forEach(el => delete el.dataset[k]));
}
const isEnemyLink = a => { const m = a.href.match(/XID=(\d+)/); return !!(m && state.members[+m[1]]); };
// lowest ancestor of an enemy row that also holds 3+ non-enemy profile links = the box holding both lists
function markBlocks(enemyRow){
  let a = enemyRow.parentElement;
  for(let i = 0; i < 10 && a && a !== document.body; i++, a = a.parentElement){
    const others = [...a.querySelectorAll('a[href*="profiles.php?XID="]')].filter(x => !isEnemyLink(x));
    if(others.length >= 3){
      const kids = [...a.children];
      const E = kids.find(k => k.contains(enemyRow)), O = kids.find(k => k !== E && others.some(x => k.contains(x)));
      if(!E || !O) return null;
      if(wide() && a.dataset.twhWrap === undefined) a.dataset.twhWrap = '';   // 0.2.11: containers only restyled in wide mode
      if(E.dataset.twhEnemy === undefined) E.dataset.twhEnemy = '';
      if(O.dataset.twhOurs === undefined) O.dataset.twhOurs = '';
      // the faction name/score boxes are left side by side: stacking them would put our name above the enemy list
      const ourRow = others.map(rowOf).find(r => r && O.contains(r));
      return {wrap: a, E, O, others, EL: enemyRow.parentElement, OL: ourRow ? ourRow.parentElement : null};
    }
  }
  return null;
}
// ---------- 0.2.11: fail-safe 60/40 split for normal mode ----------
// Only touches widths when the layout is exactly what we expect; checks on the next frame and undoes it otherwise.
let splitFailed = false, measuredFs = '';
const SPLIT_GAP = 10;   // 0.2.15: px between the enemy and our side
const R_ = el => el.getBoundingClientRect();
function keepStyle(el){ if(el.dataset.twhStyle === undefined) el.dataset.twhStyle = el.getAttribute('style') || ''; }
function undoSplit(els){ els.forEach(el => { if(!el) return; const st = el.dataset.twhStyle; if(st) el.setAttribute('style', st); else el.removeAttribute('style'); delete el.dataset.twhStyle; delete el.dataset.twhSplit; }); }
const px = v => parseFloat(v) || 0;
const hExtra = el => { const c = getComputedStyle(el); return px(c.paddingLeft) + px(c.paddingRight) + px(c.borderLeftWidth) + px(c.borderRightWidth); };
const hMargin = el => { const c = getComputedStyle(el); return px(c.marginLeft) + px(c.marginRight); };
let split = null;   // {a, E, O, shrink, tries, timer}
const pairOk = (E, O) => { if(!E || !O) return true; const e = R_(E), o = R_(O); return E.isConnected && O.isConnected && e.width >= 200 && o.width >= 200 && e.height > 0 && o.height > 0 && Math.abs(o.top - e.top) <= 5 && o.left >= e.right - 2; };
// 0.2.13: the outer side containers AND the inner member lists must both sit side by side
const sameLine = (E, O) => pairOk(E, O) && (!split || pairOk(split.EL, split.OL));
// 0.2.68: Torn's rules disallow alerts from a page you are not viewing.
// tabActive uses !document.hidden and document.hasFocus(). hasFocus() is stricter
// than hidden alone: sounds also stay off when this tab is visible but unfocused
// (for example DevTools or another window), which avoids drawing attention to it.
const tabActive = () => !document.hidden && document.hasFocus();
let tabMute = false, tabWasActive = false, tabActiveSince = now(), hospBeepCatchup = false;
const alertsAllowed = () => !tabMute && tabActive();
function syncTabState(){
  const on = tabActive();
  if(on && !tabWasActive){
    tabMute = true;
    hospBeepCatchup = true;
    try{ checkTimerAlerts(); }catch(e){}
    try{ paintCall(); }catch(e){}
    try{ chatBaseline(); }catch(e){}   // 0.2.80: calls that arrived while this tab was in the background are history now
    tabActiveSince = now();
    tabMute = false;
    tabWasActive = true;
  } else if(!on){
    tabWasActive = false;
    tabMute = true;
    try{ checkTimerAlerts(); }catch(e){}
    try{ paintCall(); }catch(e){}
  } else {
    tabMute = false;
    tabWasActive = true;
  }
}
// 0.2.24: short quiet beep when a seen-in-hospital enemy comes out (once per leave)
const beepOn = () => get('beep', true);
let twhAudio = null, lastBeep = 0;
function playBeep(){
  if(!alertsAllowed()) return;
  try{ window.twhBeepCount = (window.twhBeepCount || 0) + 1; }catch(e){}
  const t0 = Date.now(); if(t0 - lastBeep < 400) return; lastBeep = t0;   // several leaving at once = one beep
  { const r = alertRegRead(), e = r['beep']; if(e && t0 - (e.at || 0) < 1500) return; r['beep'] = {n: 1, at: t0, by: alertTab}; alertRegWrite(r); }   // 0.2.80: one beep across all tabs
  try{
    twhAudio = twhAudio || new (window.AudioContext || window.webkitAudioContext)();
    if(twhAudio.state === 'suspended') twhAudio.resume();
    const t = twhAudio.currentTime, o = twhAudio.createOscillator(), g = twhAudio.createGain();
    o.type = 'sine'; o.frequency.value = 880;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.15);
    o.connect(g).connect(twhAudio.destination); o.start(t); o.stop(t + 0.17);
  }catch(e){}
}
document.addEventListener('pointerdown', () => { try{ if(twhAudio && twhAudio.state === 'suspended') twhAudio.resume(); else if(!twhAudio) twhAudio = new (window.AudioContext || window.webkitAudioContext)(); }catch(e){} }, {capture: true, once: true});
const narrowOn = () => get('narrow', false);   // 0.2.22: default off; off = equal 50/50 like Torn
function setSplitW(E, O, a, shrink){
  const avail = a.clientWidth - (px(getComputedStyle(a).paddingLeft) + px(getComputedStyle(a).paddingRight)) - hMargin(E) - hMargin(O);
  const ew = Math.floor((avail - SPLIT_GAP) * (narrowOn() ? 0.6 : 0.5)), ow = Math.floor(avail - SPLIT_GAP - ew - 1 - shrink);
  [[E, ew], [O, ow]].forEach(([el, w]) => { keepStyle(el); el.style.setProperty('box-sizing', 'border-box', 'important');
    ['width', 'min-width', 'max-width', 'flex-basis'].forEach(k => el.style.setProperty(k, w + 'px', 'important'));
    el.style.setProperty('flex-grow', '0', 'important'); el.style.setProperty('flex-shrink', '0', 'important'); el.dataset.twhSplit = ''; });
  return ow;
}
function verifySplit(){
  if(!split) return;
  const {a, E, O} = split;
  if(sameLine(E, O)) return;
  if(split.tries < 3 && E.isConnected && O.isConnected){ split.tries++; split.shrink += 6; if(setSplitW(E, O, a, split.shrink) >= 200){ requestAnimationFrame(verifySplit); return; } }
  undoSplit([E, O]); splitFailed = true; split = null; console.warn('[TWH] 60/40 split rolled back (lists not on one line)');
}
// 0.2.13: read-only layout dump for debugging the live page
function describe(el){
  const c = getComputedStyle(el), r = R_(el), d = {};
  for(const k in el.dataset) if(/^twh/.test(k)) d[k] = el.dataset[k];
  return {tag: el.tagName, id: el.id, cls: String(el.className && el.className.baseVal === undefined ? el.className : ''), display: c.display, float: c.float, position: c.position,
    width: c.width, boxSizing: c.boxSizing, margin: c.margin, padding: c.padding, border: c.borderLeftWidth + ' ' + c.borderRightWidth, overflow: c.overflow, flex: c.flex, inlineStyle: el.getAttribute('style'),
    rect: {x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height)}, children: el.children.length, twh: d};
}
function chain(el, n){ const out = []; for(let i = 0; el && i < n && el !== document.documentElement; i++, el = el.parentElement) out.push(describe(el)); return out; }
function layoutInfo(){
  const er = [...document.querySelectorAll('[data-twh-row="enemy"]')].find(r => r.querySelector('a[href*="profiles.php?XID="]'));
  const or = [...document.querySelectorAll('[data-twh-row="ours"]')].find(r => r.querySelector('a[href*="profiles.php?XID="]'));
  const eli = er && (er.closest('li') || er), oli = or && (or.closest('li') || or);
  let common = null; if(eli && oli){ common = eli.parentElement; while(common && !common.contains(oli)) common = common.parentElement; }
  return {version: twhVer(), url: location.href, innerWidth: innerWidth, dpr: devicePixelRatio, wide: wide(), narrow: narrowOn(), splitFailed, splitActive: !!split,
    enemyChain: eli ? chain(eli, 9) : null, ourChain: oli ? chain(oli, 9) : null,
    common: common ? describe(common) : null, commonKids: common ? [...common.children].map(describe) : null,
    enemyTeamMax: capNum('enemyTeamMax'), ourTeamMax: capNum('ourTeamMax'), scoreSpans: [...document.querySelectorAll('.twh-score')].map(e => e.textContent + (e.nextElementSibling && e.nextElementSibling.classList.contains('twh-max') ? e.nextElementSibling.textContent : '')), factionNames: factionNamesDump(), scoreBoxes: [...document.querySelectorAll('.faction-war [class*="score"], .f-war-list [class*="score"]')].filter(e => !e.closest('ul.members-list')).slice(0, 10).map(e => ({cls: String(e.className), text: e.textContent.trim().slice(0, 60)})),
    marked: {wrap: [...document.querySelectorAll('[data-twh-wrap]')].map(describe), enemy: [...document.querySelectorAll('[data-twh-enemy]')].map(describe), ours: [...document.querySelectorAll('[data-twh-ours]')].map(describe), split: [...document.querySelectorAll('[data-twh-split]')].map(describe)}};
}
function trySplit(b){
  if(splitFailed) return;
  if(split && split.E.isConnected && split.O.isConnected && split.E.dataset.twhSplit !== undefined){ verifySplit(); return; }   // re-render: check again
  if(!b) return;
  let {wrap: a, E, O} = b;
  // 0.2.14: Torn's real structure first: .faction-war > .tab-menu-cont.enemy-faction / .your-faction
  const fw = E.closest('.faction-war') || a;
  const rE = fw.querySelector(':scope > .tab-menu-cont.enemy-faction'), rO = fw.querySelector(':scope > .tab-menu-cont.your-faction');
  const known = !!(rE && rO && rE !== rO && fw.classList.contains('faction-war') && rE.contains(b.EL || E) && (!b.OL || rO.contains(b.OL)));
  if(known){
    a = fw; E = rE; O = rO;
    if(hidden(E) || hidden(O)) return;                               // Torn shows one tab at a time on narrow screens: leave it
    if(a.clientWidth < 600) return;
    // Torn widens the active tab so the two no longer fit; we always set both widths here, then verify
    split = {a, E, O, EL: b.EL, OL: b.OL, shrink: 0, tries: 0};
    setSplitW(E, O, a, 0); watchSplit(a, E, O);
    requestAnimationFrame(verifySplit); setTimeout(verifySplit, 500);
    return;
  }
  if(E.parentElement !== a || O.parentElement !== a) return;
  const extra = [...a.children].filter(k => k !== E && k !== O && !hidden(k) && R_(k).height > 2 && R_(k).width > 2);
  if(extra.length) return;
  const er = R_(E), or = R_(O);
  if(a.clientWidth < 600 || er.width < 200 || or.width < 200 || er.height < 1 || or.height < 1) return;
  if(Math.abs(er.top - or.top) > 4 || or.left < er.right - 1) return;
  if(!pairOk(b.EL, b.OL)) return;                                     // inner lists must also already be side by side
  split = {a, E, O, EL: b.EL, OL: b.OL, shrink: 0, tries: 0};
  setSplitW(E, O, a, 0); watchSplit(a, E, O);
  requestAnimationFrame(verifySplit); setTimeout(verifySplit, 500);
}
function watchSplit(a, E, O){
  // parent width can change later (scrollbar appears, sidebar, zoom): re-fit and re-check
  try{ const ro = new ResizeObserver(() => { if(!split || split.a !== a) return ro.disconnect(); const w = a.clientWidth; if(w === split.w) return; split.w = w; setSplitW(E, O, a, split.shrink); requestAnimationFrame(verifySplit); }); split.w = a.clientWidth; ro.observe(a); }catch(e){}
}
window.addEventListener('resize', () => { if(split){ setSplitW(split.E, split.O, split.a, split.shrink); requestAnimationFrame(verifySplit); } });
// the faction name / score blocks (e.g. "EnemyFaction 0 | OurFaction 0"), if they sit in their own side-by-side box
function markFactionHeads(wrap){
  if(!state.enemyName || !state.myName) return;
  const leaf = name => [...document.querySelectorAll('div,span,a,h1,h2,h3,h4,p')].find(el => !wrap.contains(el) && !el.closest('#twh-panel') && el.children.length === 0 && el.textContent.trim() === name);
  const en = leaf(state.enemyName), my = leaf(state.myName); if(!en || !my) return;
  let h = en.parentElement; while(h && !h.contains(my)) h = h.parentElement;
  if(!h || h === document.body || h.contains(wrap)) return;
  const E = [...h.children].find(k => k.contains(en)), O = [...h.children].find(k => k.contains(my));
  if(!E || !O || E === O) return;
  h.dataset.twhWrap = ''; E.dataset.twhEnemy = ''; O.dataset.twhOurs = '';
}
// tag each cell of a row/header with its role by content; anything unknown (other scripts) is hidden (0.2.2)
const T = el => el.textContent.trim();
const hidden = el => getComputedStyle(el).display === 'none';
function roleOf(k, header){
  const t = T(k), c = (k.className && k.className.baseVal === undefined ? k.className : '') + '';
  if(header){
    if(/^score$/i.test(t)) return 'score'; if(/^status$/i.test(t)) return 'status'; if(/^attack$/i.test(t)) return 'attack';
    return null;
  }
  if(k.querySelector('a[href*="sid=attack"]') || /^attack$/i.test(t) || /attack/i.test(c)) return 'attack';
  if(/^(Okay|Hospital|Traveling|Abroad|Jail|Federal|In hospital|Returning)/i.test(t) || /status/i.test(c)) return 'status';
  if(/^[\d,.]+$/.test(t) || /points|score/i.test(c)) return 'score';
  return null;
}
function markCells(box, kids, nameIdx, lvlIdx, kind){
  if(box.dataset.twhRow !== kind) box.dataset.twhRow = kind;
  const header = !box.querySelector('a[href*="profiles.php?XID="]');
  const used = new Set();
  kids.forEach((k, i) => {
    if(k.classList.contains('twh-col')) return;
    let r = i === nameIdx ? 'name' : i === lvlIdx ? 'level' : null;
    if(!r){ if(hidden(k)) return; r = roleOf(k, header); if(r && used.has(r)) r = null; if(!r) r = 'extra'; }
    used.add(r);
    if(k.dataset.twhCell !== r) k.dataset.twhCell = r;
  });
  // 0.2.2: foreign cells (e.g. stats estimate from other scripts) are hidden; drop old Est cells
  box.querySelectorAll(':scope > .twh-c-est').forEach(e => e.remove());
}
function ensureCells(box, lvl, header){
  // Stats | Grp | Hosp right after Level, in that order; returns them
  const out = {};
  let after = lvl;
  for(const kind of ['stats', 'grp', 'hosp', 'reason', 'last']){
    let c = box.querySelector(':scope > .twh-c-' + kind);
    if(!c){
      c = document.createElement(lvl.tagName === 'TD' || lvl.tagName === 'TH' ? lvl.tagName : 'div');
      c.className = lvl.className + ' twh-col twh-c-' + kind + (header ? ' twh-colh' : '');
      c.dataset.twhCell = kind;
      if(header){ c.textContent = {stats: 'Stats', grp: 'Grp', hosp: 'Timer', reason: 'Reason', last: 'Last'}[kind]; c.title = kind === 'hosp' ? 'Hospital and travel countdown (Torn War Helper)' : 'Torn War Helper'; }
      else if(kind === 'hosp'){ const cd = document.createElement('span'); cd.className = 'twh-cd zero'; cd.textContent = '0:00'; c.append(cd); }
    }
    if(after.nextElementSibling !== c) after.insertAdjacentElement('afterend', c);
    if(header && kind === 'hosp' && c.textContent !== 'Timer'){ c.textContent = 'Timer'; c.title = 'Hospital and travel countdown (Torn War Helper)'; }
    out[kind] = c; after = c;
  }
  return out;
}
function placeWide(row, a, statsHtml, grpHtml, level){
  row.querySelectorAll('.twh-tag').forEach(t => { if(!t.closest('.twh-col')) t.remove(); });
  const cs = cellsOf(row, a); if(!cs) return;
  const lvl = findLevel(cs.kids, cs.name, level); if(!lvl) return;
  const nameIdx = cs.kids.indexOf(cs.name), lvlIdx = cs.kids.indexOf(lvl);
  markCells(cs.box, cs.kids, nameIdx, lvlIdx, 'enemy');
  const c = ensureCells(cs.box, lvl, false);
  if(c.stats.dataset.h !== statsHtml){ c.stats.innerHTML = statsHtml ? '<span class="twh-tag">' + statsHtml + '</span>' : ''; c.stats.dataset.h = statsHtml; }
  if(c.grp.dataset.h !== grpHtml){ c.grp.innerHTML = grpHtml ? '<span class="twh-tag">' + grpHtml + '</span>' : ''; c.grp.dataset.h = grpHtml; }
  const hd = headerFor(row);
  if(hd && hd.kids[lvlIdx] && hd.kids[nameIdx]){ markCells(hd.h, hd.kids, nameIdx, lvlIdx, 'enemy'); const hc = ensureCells(hd.h, hd.kids[lvlIdx], true);
    // 0.2.69: header says what the Stats column holds
    const lab = !ffsOn() ? 'Stats' : !wide() && !narrowOn() ? 'FF' : 'Stats FF';
    if(hc.stats.textContent !== lab){ hc.stats.textContent = lab; hc.stats.title = ffsOn() ? 'Stats from your target sheet (~ = FF Scouter estimate when the sheet has none) and FF Scouter fair fight' : 'Torn War Helper'; } }
  return cs.box;
}
// our list: full width, original columns, proportional widths
function markOurs(blocks){
  if(!blocks || !blocks.O) return;
  let done = false;
  blocks.others.forEach(x => {
    if(!blocks.O.contains(x)) return;
    const row = rowOf(x); if(!row) return;
    const cs = cellsOf(row, x); if(!cs) return;
    const lvl = cs.kids.slice(cs.kids.indexOf(cs.name) + 1).find(k => /^\d{1,3}$/.test(k.textContent.trim())) || cs.name.nextElementSibling; if(!lvl) return;
    const ni = cs.kids.indexOf(cs.name), li = cs.kids.indexOf(lvl);
    markCells(cs.box, cs.kids, ni, li, 'ours');
    if(!done){ const hd = headerFor(row); if(hd && hd.kids[li]) markCells(hd.h, hd.kids, ni, li, 'ours'); done = true; }
  });
}
// ---------- 0.2.29: termed-war score caps ----------
const capNum = k => { const v = parseFloat(get(k, 0)); return isFinite(v) && v > 0 ? v : 0; };
const parseScore = t => { t = (t || '').replace(/[\s,]/g, ''); return /^\d+(\.\d+)?$/.test(t) ? parseFloat(t) : null; };
function capMark(el, v, max){
  const c = !max || v == null ? '' : v >= max ? 'max' : v >= max - 20 ? 'near' : '';
  if(c){ if(el.dataset.twhCap !== c) el.dataset.twhCap = c; } else if(el.dataset.twhCap) delete el.dataset.twhCap;
}
// 0.2.31: robust team-score finder (text-node walk; handles "Name 3433" in one node, nested spans, redraws)
const SCORE_RE = /(^|[^\d.,\/])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?![\d,]*\s*\/)(?=[^\d.,]|$)/;
function scoreRoots(){
  const out = new Set();
  // 0.2.34: ONLY the two faction totals beside the member lists; never the top war summary card
  document.querySelectorAll('.faction-war .faction-names').forEach(e => out.add(e));
  return [...out].filter(r => ![...out].some(o => o !== r && o.contains(r)));
}
function scoreTargets(root){
  const found = [];
  root.querySelectorAll('.twh-score').forEach(sp => found.push(sp));                      // already wrapped
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {acceptNode: n => {
    const pe = n.parentElement; if(!pe || pe.closest('.twh-max, .twh-score, script, style, button, input, [data-twh-row], ul.members-list, .finally-bs-api')) return NodeFilter.FILTER_REJECT;
    return SCORE_RE.test(n.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP; }});
  const nodes = []; let n; while((n = w.nextNode())) nodes.push(n);
  nodes.forEach(t => {
    const m = t.nodeValue.match(SCORE_RE); if(!m) return;
    const i = m.index + m[1].length, num = m[2];
    if(/^\s*$/.test(t.nodeValue.slice(0, i)) && /^\s*$/.test(t.nodeValue.slice(i + num.length)) && t.parentElement.childNodes.length === 1){
      const pe = t.parentElement; pe.classList.add('twh-score'); if(!pe.dataset.twhOrig) pe.dataset.twhOrig = num; pe.dataset.twhOwn = '1'; found.push(pe); return;
    }
    const after = t.splitText(i); after.splitText(num.length);                              // isolate only the number
    const sp = document.createElement('span'); sp.className = 'twh-score'; sp.dataset.twhOrig = num; sp.textContent = num;
    after.replaceWith(sp); found.push(sp);
  });
  return [...new Set(found)].filter(e => e.isConnected);
}
// 0.2.33: separate enemy / our team max. Side = left/.enemy-faction vs right/.your-faction, else order (1st enemy, 2nd ours)
function scoreSide(el, i){
  if(el.closest('.your-faction, [class*="your"], .right, [class*="right"]')) return 'ours';
  if(el.closest('.enemy-faction, [class*="enemy"], .left, [class*="left"]')) return 'enemy';
  return i % 2 ? 'ours' : 'enemy';
}
function migrateTeamMax(){
  const old = capNum('teamMax'); if(!old) return;
  if(!capNum('enemyTeamMax')) set('enemyTeamMax', old);
  if(!capNum('ourTeamMax')) set('ourTeamMax', old);
  set('teamMax', 0);
}
// 0.2.34: undo any cap markup that older versions injected outside .faction-war .faction-names
function stripStrayCaps(){
  const ok = el => !!el.closest('.faction-war .faction-names');
  document.querySelectorAll('.twh-max').forEach(sp => { if(!ok(sp)) sp.remove(); });
  document.querySelectorAll('.twh-capwrap').forEach(wr => { if(!ok(wr)) wr.replaceWith(...wr.childNodes); });
  document.querySelectorAll('.twh-score').forEach(el => { if(ok(el)) return;
    if(el.dataset.twhOwn){ el.classList.remove('twh-score'); delete el.dataset.twhOwn; delete el.dataset.twhOrig; delete el.dataset.twhCap; delete el.dataset.twhSide; }
    else { const p = el.parentNode; el.replaceWith(document.createTextNode(el.textContent)); p && p.normalize(); } });
  document.querySelectorAll('[data-twh-cap]').forEach(el => { if(!ok(el) && !el.closest('[data-twh-row="ours"]')) delete el.dataset.twhCap; });
}
function applyCaps(){
  migrateTeamMax();
  stripStrayCaps();
  const em = capNum('enemyTeamMax'), om = capNum('ourTeamMax'), pm = capNum('playerMax');
  let all = [];
  scoreRoots().forEach(r => { scoreTargets(r).forEach((el, i) => all.push([el, scoreSide(el, i)])); });
  all = all.slice(0, 2 * Math.max(1, document.querySelectorAll('.faction-war .faction-names').length));
  all.forEach(([el, side]) => {
    const tm = side === 'ours' ? om : em;
    el.dataset.twhSide = side;
    const v = parseScore(el.textContent);
    capMark(el, v, tm);
    let sp = el.nextElementSibling; if(!(sp && sp.classList.contains('twh-max'))) sp = null;
    if(tm){
      if(!sp){ sp = document.createElement('span'); sp.className = 'twh-max'; el.after(sp); }
      let wr = el.parentElement; if(!(wr && wr.classList.contains('twh-capwrap'))){ wr = document.createElement('span'); wr.className = 'twh-capwrap'; el.before(wr); wr.appendChild(el); wr.appendChild(sp); }
      else if(sp.parentElement !== wr) wr.appendChild(sp);
      const t = '/' + tm.toLocaleString('en-US');
      if(sp.textContent !== t) sp.textContent = t;
      sp.title = side === 'ours' ? 'Termed war: our team max' : 'Termed war: enemy team max';
      if(sp.dataset.twhCap !== el.dataset.twhCap){ if(el.dataset.twhCap) sp.dataset.twhCap = el.dataset.twhCap; else delete sp.dataset.twhCap; }
    } else if(sp) sp.remove();
  });
  document.querySelectorAll('[data-twh-row="ours"] > [data-twh-cell="score"]').forEach(c => {
    const row = c.parentElement, isHdr = !row.querySelector('a[href*="profiles.php?XID="]');
    capMark(c, isHdr ? null : parseScore(c.textContent), pm);
  });
  try{ applyTerm(); }catch(e){}
}
// 0.2.71: termed war outcome badge (TERMED WIN / TERMED LOSS) between the two faction score boxes
const termOutcome = () => { const v = get('termOutcome', ''); return v === 'win' || v === 'loss' ? v : ''; };
function applyTerm(){
  const v = termOutcome();
  document.querySelectorAll('.twh-term').forEach(b => { if(!v || !b.closest('.faction-war .faction-names')) b.remove(); });
  if(!v) return;
  document.querySelectorAll('.faction-war .faction-names').forEach(fn => {
    let b = fn.querySelector(':scope > .twh-term');
    if(!b){ b = document.createElement('span'); b.className = 'twh-term'; }
    const kids = [...fn.children].filter(k => k !== b);
    if(kids.length >= 2){ if(b.previousElementSibling !== kids[0] || b.parentElement !== fn) kids[0].after(b); } else if(b.parentElement !== fn) fn.append(b);
    const t = v === 'win' ? 'TERMED WIN' : 'TERMED LOSS';
    if(b.textContent !== t) b.textContent = t;
    if(b.dataset.term !== v){ b.dataset.term = v; b.title = 'Termed war: ' + (v === 'win' ? 'win' : 'loss') + ' (set in \u2699 > Termed War)'; }
  });
}
// re-apply when Torn redraws the name/score boxes
let capObs = null, capQ = false;
function watchCaps(){
  if(capObs) return;
  capObs = new MutationObserver(ms => {
    if(capQ) return;
    if(!ms.some(m => { const t = m.target.nodeType === 1 ? m.target : m.target.parentElement; return t && (t.closest('.faction-names') || [...m.addedNodes].some(a => a.nodeType === 1 && (a.matches('.faction-names') || a.querySelector('.faction-names')))); })) return;
    if(ms.every(m => [...m.addedNodes, ...m.removedNodes].every(a => a.nodeType === 1 && a.classList.contains('twh-max')) && m.type === 'childList' && (m.addedNodes.length + m.removedNodes.length))) return;
    if(ms.every(m => { const t = m.target.nodeType === 1 ? m.target : m.target.parentElement; return (t && t.closest('.twh-term')) || (m.type === 'childList' && [...m.addedNodes, ...m.removedNodes].every(a => a.nodeType === 1 && a.classList.contains('twh-term')) && (m.addedNodes.length + m.removedNodes.length)); })) return;   // 0.2.71: our own badge
    capQ = true; requestAnimationFrame(() => { capQ = false; try{ capObs.disconnect(); applyCaps(); }catch(e){} capObs.observe(document.body, {childList: true, subtree: true, characterData: true}); });
  });
  capObs.observe(document.body, {childList: true, subtree: true, characterData: true});
}
function factionNamesDump(){
  return [...document.querySelectorAll('.faction-names')].slice(0, 3).map(f => ({
    outerHTML: f.outerHTML.slice(0, 2048),
    nodes: [...f.querySelectorAll('*')].slice(0, 60).map(e => { const r = R_(e); return {tag: e.tagName, cls: String(typeof e.className === 'string' ? e.className : ''), text: (e.childNodes.length && [...e.childNodes].filter(c => c.nodeType === 3).map(c => c.nodeValue).join('|').trim().slice(0, 80)) || '', rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]}; })
  }));
}
function paint(){
  if(!onWarPage()) return;
  try{ applyCaps(); watchCaps(); }catch(e){}
  const players = (sheet && sheet.players) || {}, mem = state.members;
  const links = document.querySelectorAll('a[href*="profiles.php?XID="]');
  const seen = new Set(), isWide = wide(), lm = isWide ? 'wide' : (narrowOn() ? 'narrow' : 'normal');
  if(layoutMode !== lm){ resetLayout(); layoutMode = lm; }
  let blocks = null;
  links.forEach(a => {
    const m = a.href.match(/XID=(\d+)/); if(!m) return;
    const id = +m[1]; if(!mem[id]) return;                      // only the enemy faction's members
    const row = rowOf(a); if(!row || seen.has(row)) return; seen.add(row);
    row.dataset.twhId = id;
    // stats + group tag in their own column, right after the Level cell
    const p = players[id];
    const sh = statsCellHtml(id, p);   // 0.2.69: sheet stats + optional FF Scouter estimate / fair fight
    const gh = p && p.group ? '<span class="twh-g ' + p.group.toLowerCase() + '" title="Group ' + p.group.slice(1) + ' (from your target sheet)">' + p.group.slice(1) + '</span>' : '';
    // 0.2.11: both modes use the shared row grid (own Hosp column); containers are only restyled in wide mode
    placeWide(row, a, sh, gh, mem[id].level); if(!blocks) blocks = markBlocks(row);
    // 0.2.76: Timer column — hospital countdown (and post-exit count-up) or travel arrival from Torn's status.until
    const s = mem[id];
    row.querySelectorAll('.twh-cd').forEach(x => { if(!x.closest('.twh-col')) x.remove(); });   // pre-0.1.6 timer by Status
    const cd = row.querySelector('.twh-col .twh-cd');
    if(cd){
      const inH = s.state === 'Hospital' && s.until > now();
      const inT = isInFlight(s);   // Traveling with a future arrival time from the API
      if(inH){ hospSeen[id] = +s.until; delete outSince[id]; }
      else if(hospSeen[id] && !outSince[id]){ outSince[id] = Math.min(now(), hospSeen[id] || now()); if(beepOn() && !hospBeepCatchup) playBeep(); }   // hospital leave only; travel never sets hospSeen
      const u = (inH || inT) ? String(s.until) : '0';
      if(cd.dataset.until !== u) cd.dataset.until = u;
      const kind = inT ? 'travel' : 'hosp';
      if(cd.dataset.kind !== kind) cd.dataset.kind = kind;
      const os = !inH && !inT && outSince[id] ? String(outSince[id]) : '';
      if((cd.dataset.out || '') !== os){ if(os) cd.dataset.out = os; else delete cd.dataset.out; }
      const ti = inT ? (s.desc || s.details || 'Traveling') : inH ? (s.desc || 'Hospital') : os ? 'Out of hospital for ' + fmtLeft(now() - +os) : (s.desc || s.state || 'No timer');
      if(cd.title !== ti) cd.title = ti;
    }
    const rc = row.querySelector(':scope > .twh-c-reason, .twh-c-reason');
    if(rc){ const rs = reasonFor(id, s), k = rs.text + '|' + rs.full;
      if(rc.dataset.h !== k){ rc.dataset.h = k; rc.innerHTML = ''; const sp = document.createElement('span'); sp.className = 'twh-rs' + (rs.text ? '' : ' none'); sp.textContent = rs.text || '\u2014'; if(rs.full) sp.title = rs.full; rc.append(sp); } }
    const lc2 = row.querySelector('.twh-c-last');
    if(lc2){ const l = lastFor(id, s), okHit = laSafeHit(l), k = (l ? l.ts + '|' + l.st : '') + '|' + (okHit ? 'ok' : '');
      if(lc2.dataset.h !== k){ lc2.dataset.h = k; lc2.innerHTML = ''; const sp = document.createElement('span');
        sp.className = 'twh-la ' + laAgeCls(l); sp.textContent = l && l.ts ? compactAgo(l.ts) : '\u2014';
        if(l) sp.title = (l.st ? l.st + ' - ' : '') + (l.rel || (l.ts ? compactAgo(l.ts) + ' ago' : '')); lc2.append(sp);
        if(okHit){ const ok = document.createElement('span'); ok.className = 'twh-ok'; ok.textContent = 'OK'; ok.title = 'Inactive for 15+ min \u2014 safe to hit in a termed war'; lc2.append(ok); } } }
  });
  document.body.classList.toggle('twh-side', !isWide);
  document.body.classList.toggle('twh-ffs', ffsOn());
  document.body.classList.toggle('twh-termok', !!termOutcome());   // 0.2.75: room for the OK tag
  document.body.classList.toggle('twh-normal', !isWide && !narrowOn());
  markOurs(blocks);
  if(!isWide) try{ trySplit(blocks); }catch(e){ console.error('[TWH] split failed', e); }
  try{ const lr = [...document.querySelectorAll('[data-twh-row="enemy"]')].find(r => r.querySelector('a[href*="profiles.php?XID="]')); const lc = lr && lr.querySelector(':scope > [data-twh-cell="level"]');
    if(lc){ const fs = getComputedStyle(lc).fontSize; if(fs && document.documentElement.style.getPropertyValue('--twh-fs') !== fs) document.documentElement.style.setProperty('--twh-fs', fs);
      // 0.2.15: Status column = width of "Traveling"/"Hospital" at that font + cell padding
      if(fs && measuredFs !== fs){ measuredFs = fs; const m = document.createElement('span'); const sc = lr.querySelector(':scope > [data-twh-cell="status"]'); const sl = sc && [...sc.querySelectorAll('*')].find(x => x.children.length === 0 && x.textContent.trim()); const c = getComputedStyle(sl || sc || lc); m.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;font-size:' + fs + ';font-family:' + c.fontFamily + ';font-weight:' + c.fontWeight;
        document.body.append(m); let w = 0; for(const t of ['Traveling', 'Hospital', 'Abroad', 'Federal']){ m.textContent = t; w = Math.max(w, m.getBoundingClientRect().width); } m.remove();
        document.documentElement.style.setProperty('--twh-stw', Math.ceil(w + 6) + 'px'); } } }catch(e){}
  try{ applySort(); }catch(e){ console.error('[TWH] sort failed', e); }
  try{ fixGreyAttacks(); }catch(e){ console.error('[TWH] attack fix failed', e); }   // 0.2.78
  tick();
  paintPanel();
}

// ---------- 0.2.3: click-to-sort enemy columns (wide layout) ----------
// One plain click sorts, a second click reverses. Rows are reordered with CSS `order` (the DOM stays in Torn's order),
// re-applied on every paint, so Torn re-renders and our 30 s refresh keep the sort.
const SORTABLE = ['name', 'level', 'stats', 'grp', 'hosp', 'reason', 'score', 'status', 'last'];
// 0.2.19: last action, cached per XID
const lastCache = {};
function laMins(l){ return l && l.ts ? (Date.now() / 1000 - l.ts) / 60 : null; }
// 0.2.75: follow Torn — green Online, yellow Idle or offline < 15 min, grey offline 15+ min
function laAgeCls(l){
  if(!l) return 'none';
  const st = String(l.st || '').toLowerCase();
  if(st === 'online') return 'green';
  if(st === 'idle') return 'yellow';
  const m = laMins(l); if(m == null) return 'none';
  return m < 15 ? 'yellow' : 'grey';
}
function laSafeHit(l){   // termed wars only: last action 15+ min ago and not currently Online
  if(!l || !termOutcome()) return false;
  if(String(l.st || '').toLowerCase() === 'online') return false;
  const m = laMins(l); return m != null && m >= 15;
}
function lastFor(id, s){ if(s && s.la && (s.la.ts || s.la.st)) lastCache[id] = s.la; return lastCache[id] || null; }
function compactAgo(ts){ const d = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  return d < 60 ? 'now' : d < 3600 ? Math.floor(d / 60) + 'm' : d < 86400 ? Math.floor(d / 3600) + 'h' : Math.floor(d / 86400) + 'd'; }
// 0.2.16: hospital reason, cached per XID so it survives re-renders. 0.2.17: full text as Torn returns it.
const reasonCache = {};
function shortReason(t){
  t = String(t || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim(); if(!t) return '';
  let m = t.match(/\b(?:by|from)\s+(.+?)(?:\s*\[\d+\])?\s*$/i);
  if(m){ const verb = (t.match(/^(\w+)/) || [,''])[1]; return (/^(attacked|hospitali[sz]ed)$/i.test(verb) ? '' : t.slice(0, t.length - m[0].length).trim() + ' ' + m[0].split(/\s+/)[0] + ' ') + m[1]; }
  m = t.match(/\bwith (?:an? )?(.+?)$/i); if(m && /^in hospital/i.test(t)) return m[1];
  return t.replace(/^in hospital for [^,]*?(mins?|hrs?|secs?|days?)\s*/i, '').trim() || t;
}
const isInFlight = s => !!(s && /^Traveling$/i.test(s.state) && s.until > now());
const isTravelGroup = s => !!(s && /^(Traveling|Abroad)$/i.test(s.state));
function reasonFor(id, s){
  if(!s){ delete reasonCache[id]; return {text: '', full: ''}; }
  if(s.state === 'Hospital'){
    const raw = s.details || (s.desc && !/^in hospital for [\w\s]+$/i.test(s.desc) ? s.desc : '');
    if(raw){ const ft = String(raw).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim(); reasonCache[id] = {text: ft, full: ft}; }
    return reasonCache[id] || {text: '', full: ''};
  }
  if(isTravelGroup(s)){   // 0.2.76: "Traveling to Mexico" / "Returning to Torn from ..." / "In Mexico"
    const raw = s.desc || s.details || s.state || '';
    const ft = String(raw).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
    reasonCache[id] = {text: ft, full: ft};
    return reasonCache[id];
  }
  delete reasonCache[id]; return {text: '', full: ''};
}
let sortSt = get('sort', null);
// 0.2.23: order frozen between header clicks; hospital-exit tracking for green count-up
let sortRank = null;           // {xid: rank} captured when a header is clicked; null = recompute once
const hospSeen = {}, outSince = {};
// 0.2.20: War Helper sorting always on (works alongside the TornTools filter); old sortMode setting removed
// 0.2.21: "Only show Okay / Hospital" option removed; old hospOnly setting cleared
try { if(typeof GM_deleteValue === 'function') { GM_deleteValue('sortMode'); GM_deleteValue('hospOnly'); } } catch(e){}
// 0.2.77: Status uses the same groups as Reason (hospital, then no timer, then travel / abroad)
function statusGroupVal(m){
  if(m.state === 'Hospital') return (m.until > now() ? Math.max(0, m.until - now()) : 0);
  if(isTravelGroup(m)) return 2e7 + (isInFlight(m) ? Math.max(0, m.until - now()) : 1e7);
  return 1e7;   // Okay, Jail, Federal, Fallen, etc. — no travel/hospital timer, middle group
}
function sortVal(row, key){
  const id = +row.dataset.twhId, m = state.members[id] || {}, p = ((sheet && sheet.players) || {})[id] || {};
  if(key === 'name') return (m.name || T(row)).toLowerCase();
  if(key === 'level') return +m.level || 0;
  if(key === 'stats'){ const v = p.stats != null && p.stats !== '' ? parseStatNumber(String(p.stats)) || +p.stats || null : null;
    if(v != null || !ffsOn()) return v; const f = ffsCache[id]; return f ? (f.bs != null ? f.bs : f.ff != null ? f.ff : null) : null; }   // 0.2.69: FF Scouter estimate fills in
  if(key === 'grp') return p.group ? +String(p.group).replace(/\D/g, '') || null : null;
  if(key === 'hosp'){   // 0.2.74/0.2.76: shortest hospital first, then in-flight travel by remaining time, then no timer at the bottom
    if(m.state === 'Hospital' && m.until > now()) return Math.max(0, m.until - now());
    if(isInFlight(m)) return 1e7 + Math.max(0, m.until - now());
    return null; }
  if(key === 'last'){ const l = lastFor(id, m); return l ? l.ts : null; }
  if(key === 'reason' || key === 'status') return statusGroupVal(m);   // 0.2.76/0.2.77
  if(key === 'score'){ const c = row.querySelector('[data-twh-cell="score"]'); return c ? parseFloat(T(c).replace(/,/g, '')) || 0 : 0; }
  return 0;
}
// first click: name A-Z, numbers high first, group 1 first, Timer shortest hospital then travel (no timer last), Reason and Status: hospital then okay then travel
const NATURAL = {last: -1, reason: 1, name: 1, level: -1, stats: -1, grp: 1, hosp: 1, score: -1, status: 1};
function applySort(force){
  const rows = [...document.querySelectorAll('[data-twh-row="enemy"]')].filter(r => r.dataset.twhId);
  const hdrs = document.querySelectorAll('[data-twh-row="enemy"] > [data-twh-cell]');
  hdrs.forEach(c => { const want = sortSt && !c.closest('[data-twh-row]').dataset.twhId && c.dataset.twhCell === sortSt.key ? (sortSt.dir > 0 ? 'asc' : 'desc') : null;
    if(want){ if(c.dataset.twhSorted !== want) c.dataset.twhSorted = want; } else if(c.dataset.twhSorted) delete c.dataset.twhSorted; });
  const lists = new Map();
  rows.forEach(r => { const li = r.closest('li') || r, par = li.parentElement; if(!par) return; if(!lists.has(par)) lists.set(par, []); lists.get(par).push(li); });
  lists.forEach((items, par) => {
    if(!sortSt){ items.forEach(li => { if(li.style.order) li.style.removeProperty('order'); }); delete par.dataset.twhSortlist; return; }
    if(par.dataset.twhSortlist === undefined) par.dataset.twhSortlist = '';
    const {key, dir} = sortSt, d = dir * NATURAL[key];
    const dom = [...par.children];
    const idOf = li => (li.matches('[data-twh-row]') ? li : li.querySelector('[data-twh-row]') || li).dataset.twhId;
    if(!force && sortRank){   // keep each row where it was; only unseen rows go to the end
      let next = Object.keys(sortRank).length;
      items.forEach(li => { const id = idOf(li); if(sortRank[id] == null) sortRank[id] = ++next; const o = String(sortRank[id]); if(li.style.order !== o) li.style.setProperty('order', o); });
      return;
    }
    const v = items.map(li => ({li, v: sortVal(li.matches('[data-twh-row]') ? li : li.querySelector('[data-twh-row]') || li, key), i: dom.indexOf(li)}));
    v.sort((a, b) => {
      const an = a.v == null, bn = b.v == null;
      if(an || bn) return an && bn ? a.i - b.i : an ? 1 : -1;          // blanks always last
      const c = typeof a.v === 'string' ? a.v.localeCompare(b.v) : a.v - b.v;
      return c ? c * d : a.i - b.i;
    });
    if(!sortRank) sortRank = {};
    v.forEach((x, n) => { const o = String(n + 1); sortRank[idOf(x.li)] = n + 1; if(x.li.style.order !== o) x.li.style.setProperty('order', o); });
  });
}
document.addEventListener('click', e => {
  const c = e.target.closest && e.target.closest('[data-twh-row="enemy"] > [data-twh-cell]'); if(!c) return;
  const row = c.parentElement; if(row.dataset.twhId || row.querySelector('a[href*="profiles.php?XID="]')) return;   // headers only
  const key = c.dataset.twhCell; if(!SORTABLE.includes(key)) return;
  e.preventDefault(); e.stopPropagation();
  sortSt = sortSt && sortSt.key === key ? {key, dir: -sortSt.dir} : {key, dir: 1};
  set('sort', sortSt); sortRank = null; applySort(true);
}, true);
let layoutMode = null;
function tick(){
  try{ fixGreyAttacks(); }catch(e){}   // 0.2.78
  const t = now();
  document.querySelectorAll('.twh-cd[data-until]').forEach(el => {
    if(el.dataset.kind === 'travel'){   // 0.2.76: travel uses Torn's arrival time; never a hospital count-up or exit beep
      const left = +el.dataset.until - t;
      const txt = left > 0 ? '\u2708 ' + fmtLeft(left) : '0:00';
      if(el.textContent !== txt) el.textContent = txt;
      const c = left > 0 ? 'travel' : 'zero';
      if(!el.classList.contains(c) || (left > 0 && !el.classList.contains('travel'))) el.className = 'twh-cd ' + c;
      return;
    }
    if(+el.dataset.until > 0 && +el.dataset.until <= t && !el.dataset.out) el.dataset.out = el.dataset.until;   // hospital timer ran out between polls
    const left = +el.dataset.until - t, out = el.dataset.out ? Math.max(0, t - +el.dataset.out) : -1;
    const txt = left > 0 ? fmtLeft(left) : out >= 0 ? fmtLeft(out) : '0:00';
    if(el.textContent !== txt) el.textContent = txt;
    const c = left > 0 ? 'down' : out >= 0 ? 'up' : 'zero';
    if(out >= 0 && left <= 0){ const ti = 'Out of hospital for ' + fmtLeft(out); if(el.title !== ti) el.title = ti; }
    if(!el.classList.contains(c)) el.className = 'twh-cd ' + c;
  });
}

// ---------- 0.2.80: shared alert registry - every alert plays at most once, in one tab and across all open tabs ----------
// Kept in Tampermonkey storage (shared by all tabs) and mirrored to localStorage. Each entry: {n: count handled, at: ms, by: claim token}.
const ALERT_REG = 'alertReg', ALERT_TTL = 24 * 3600e3, ALERT_MAX = 500;
const alertTab = Math.random().toString(36).slice(2) + Date.now().toString(36);
function alertRegRead(){
  let a = get(ALERT_REG, null), b = null;
  try{ b = JSON.parse(localStorage.getItem('twh_' + ALERT_REG) || 'null'); }catch(e){}
  const out = {};
  for(const src of [a, b]) if(src && typeof src === 'object') for(const k of Object.keys(src)){
    const v = src[k]; if(!v || typeof v !== 'object') continue;
    const o = out[k];
    out[k] = !o ? Object.assign({}, v) : ((v.n || 0) > (o.n || 0) || ((v.n || 0) === (o.n || 0) && (v.at || 0) > (o.at || 0)) ? Object.assign({}, v) : o);
  }
  return out;
}
function alertRegWrite(r){
  const cut = Date.now() - ALERT_TTL;
  const keys = Object.keys(r).filter(k => r[k] && (r[k].at || 0) >= cut).sort((x, y) => (r[y].at || 0) - (r[x].at || 0)).slice(0, ALERT_MAX);
  const out = {}; keys.forEach(k => out[k] = r[k]);
  set(ALERT_REG, out);
  try{ localStorage.setItem('twh_' + ALERT_REG, JSON.stringify(out)); }catch(e){}
}
const alertNorm = t => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
// true if this tab may play alert `id` (occurrence number `n`, default 1). Marks it handled BEFORE playing.
function alertClaim(id, n){
  n = n || 1;
  const r = alertRegRead(), e = r[id];
  if(e && (e.n || 0) >= n) return false;
  const tok = alertTab + ':' + Math.random().toString(36).slice(2);
  r[id] = {n, at: Date.now(), by: tok}; alertRegWrite(r);
  const back = alertRegRead()[id];
  return !!(back && back.by === tok);   // another tab wrote after us: it plays, we don't
}
function alertMark(id, n){   // handled without playing (history, missed while in the background, played by another source)
  n = n || 1;
  const r = alertRegRead(), e = r[id];
  if(e && (e.n || 0) >= n) return;
  r[id] = {n, at: Date.now(), by: 'mark'}; alertRegWrite(r);
}
const alertDone = (id, n) => { const e = alertRegRead()[id]; return !!e && (e.n || 0) >= (n || 1); };
const withAlertLock = fn => { try{ if(navigator.locks && navigator.locks.request){ navigator.locks.request('twh-alerts', fn).catch(() => {}); return; } }catch(e){} fn(); };
// same call seen from chat and from a message subject within 3 minutes = one alert
const XSRC_WIN = 180e3;
function alertOtherSrc(sig, src){
  const e = alertRegRead()['x|' + sig];
  return !!e && e.src && e.src !== src && Date.now() - (e.at || 0) < XSRC_WIN;
}
function alertNoteSrc(sig, src){ const r = alertRegRead(); r['x|' + sig] = {n: 1, at: Date.now(), src, by: alertTab}; alertRegWrite(r); }

// ---------- 0.2.40: faction calls (STAY IN HOSP / PUSH) - sounds + banner ----------
// Source 1 (same as Target Tracker): subjects of your newest Torn messages via API v2 user/messages (Limited Access key). Nothing is opened or marked read.
// Source 2: new lines that appear in Torn's chat on this page (read only). Only lines added after the page loaded count.
const CALL_MSG_MIN = 3, CALL_MSG_MAX = 60;
function callMsgSecs(){ const v = Math.round(+get('callMsgSecs', 5)); return isFinite(v) && v > 0 ? Math.min(CALL_MSG_MAX, Math.max(CALL_MSG_MIN, v)) : 5; }
function callMsgEvery(){ return callMsgSecs() * 1000; }   // 0.2.44: adjustable in settings
const STAY_SHOW = 15 * 60, GO_SHOW = 5 * 60;
const STAY_RE = /\bturtle\b|\bstay\s+in\s+(?:the\s+)?hosp(?:ital)?\b|\bstay\s+hosp\b/i;
const callOn = k => get(k, true);
function parsePushTime(subject){
  const sub = String(subject || '');
  if(!/\bpush\b/i.test(sub)) return null;
  let m = sub.match(/\bpush\s*(?:at\b|@)\s*(\d{1,2})(?:\s*[:.h]?\s*(\d{2}))?(?!\d)\s*(a\.?m\.?|p\.?m\.?)?/i);
  if(!m){ const re = /(?<![\d:.])(\d{1,2})(?:\s*[:.]\s*(\d{2})|(\d{2}))?(?!\d)\s*(a\.?m\.?|p\.?m\.?)?/gi; let x;
    while((x = re.exec(sub))){ const mm = x[2] != null ? x[2] : x[3]; if(mm != null || x[4]){ m = [x[0], x[1], mm, x[4]]; break; } } }
  if(!m) return null;
  let h = +m[1]; const min = m[2] != null ? +m[2] : 0, ap = m[3] ? m[3][0].toLowerCase() : '';
  if(ap){ if(h < 1 || h > 12) return null; h = h % 12 + (ap === 'p' ? 12 : 0); }
  if(h > 23 || min > 59) return null;
  return {h, m: min};
}
function pushTimeFor(sentTs, t){ const d = new Date(sentTs * 1000); let at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), t.h, t.m) / 1000; if(at <= sentTs) at += 86400; return at; }
const hhmm = ts => new Date(ts * 1000).toISOString().slice(11, 16);
// classify one line of text -> {kind:'stay'|'push', at} or null
function classifyCall(text, strict){
  const s = String(text || '');
  if(STAY_RE.test(s)) return {kind: 'stay', at: 0};
  if(!/\bpush\b/i.test(s)) return null;
  const t = parsePushTime(s);
  if(strict && !t && !/^\W*push\b/i.test(s.replace(/^[^:]{1,40}:\s*/, '')) && !/\bPUSH\b/.test(s)) return null;   // chat: "push" must lead the line or be in capitals
  return {kind: 'push', t};
}
const call = {cur: null, keySeen: null, msgNext: 0, note: '', played: get('callPlayed', '')};
function hornSound(delay){   // 0.2.46: war horn when push time arrives
  if(!callOn('callHornOn')) return;
  setTimeout(() => { if(alertsAllowed()) playSound(get('al_hornsnd', 'warhorn'), get('al_hornvol', 100)); }, delay || 0);
}
function callSound(kind){
  const on = kind === 'stay' ? callOn('callStayOn') : callOn('callPushOn'); if(!on) return;
  const name = get(kind === 'stay' ? 'callStaySnd' : 'callPushSnd', kind === 'stay' ? 'bell' : 'warhorn2');
  playSound(name, get(kind === 'stay' ? 'callStayVol' : 'callPushVol', kind === 'stay' ? 70 : 90));
}
function tone(t0, freq, dur, vol, type){
  const o = twhAudio.createOscillator(), g = twhAudio.createGain(); o.type = type || 'sine'; o.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t0 + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(g).connect(twhAudio.destination); o.start(t0); o.stop(t0 + dur + 0.05);
}
const WARHORN_MP3 = 'data:audio/mpeg;base64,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';
const WARHORN2_MP3 = 'data:audio/mpeg;base64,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';
const SOUNDS = {bell: 'Bell', alarm: 'Alarm', double: 'Double beep', chime: 'Soft chime', warhorn: 'Horn 2', warhorn2: 'Horn 1'};
// 0.2.45: custom uploaded sounds (kept in Tampermonkey storage as data URLs, ~1 MB file max each)
const SND_MAX = 1024 * 1024;
let customSnd = get('customSounds', []); if(!Array.isArray(customSnd)) customSnd = [];
const sndOpts = () => Object.entries(SOUNDS).concat(customSnd.map(c => [c.id, '\u266a ' + c.name])).map(([k, v]) => '<option value="' + k + '">' + escH(v) + '</option>').join('');
// 0.2.48: play data-URL sounds through Web Audio. Torn's page CSP blocks data: URLs for new Audio(), which failed silently.
const twhBuf = {};
function twhCtx(){ twhAudio = twhAudio || new (window.AudioContext || window.webkitAudioContext)(); if(twhAudio.state === 'suspended') twhAudio.resume(); return twhAudio; }
function dataToAB(url){ const b = atob(url.slice(url.indexOf(',') + 1)), u = new Uint8Array(b.length); for(let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u.buffer; }
function playData(url, v){
  if(!alertsAllowed()) return;
  let ctx; try{ ctx = twhCtx(); }catch(e){ return; }
  const go = buf => { try{ const s = ctx.createBufferSource(), g = ctx.createGain(); g.gain.value = v; s.buffer = buf; s.connect(g).connect(ctx.destination); s.start(); window.__twhLastPlayed = url.length; }catch(e){} };
  const fallback = () => { try{ const a = new Audio(url); a.volume = v; a.play().catch(() => {}); }catch(e){} };
  const c = twhBuf[url]; if(c instanceof AudioBuffer) return go(c);
  let p = c; if(!p){ try{ p = twhBuf[url] = new Promise((res, rej) => ctx.decodeAudioData(dataToAB(url), res, rej)); }catch(e){ return fallback(); } }
  p.then(buf => { twhBuf[url] = buf; go(buf); }, () => { delete twhBuf[url]; fallback(); });
}
function playSound(name, vol){
  if(!alertsAllowed()) return;
  const v = Math.max(0, Math.min(100, +vol)) / 100; if(!v) return;
  window.__twhLastSound = name;   // for testing
  const cs = customSnd.find(x => x.id === name);
  if(cs){ playData(cs.url, v); return; }
  if(!SOUNDS[name]) name = 'chime';   // deleted custom sound -> fall back
  if(name === 'warhorn2'){ playData(WARHORN2_MP3, v); return; }
  if(name === 'warhorn'){ playData(WARHORN_MP3, v); return; }   // 0.2.48: Web Audio (Torn's CSP blocks data: in <audio>)
  try{
    twhAudio = twhAudio || new (window.AudioContext || window.webkitAudioContext)(); if(twhAudio.state === 'suspended') twhAudio.resume();
    const t = twhAudio.currentTime, g = 0.5 * v;
    if(name === 'double'){ tone(t, 1000, 0.15, g, 'square'); tone(t + 0.22, 1000, 0.15, g, 'square'); }
    else if(name === 'alarm'){ for(let i = 0; i < 6; i++) tone(t + i * 0.25, i % 2 ? 660 : 990, 0.22, g, 'sawtooth'); }
    else if(name === 'bell'){ tone(t, 523, 1.6, g); tone(t, 1046, 1.2, g * 0.5); tone(t, 1568, 0.8, g * 0.25); }
    else { tone(t, 784, 0.6, g * 0.7); tone(t + 0.18, 1175, 0.8, g * 0.7); }
  }catch(e){}
}
// ---------- 0.2.45: push timer + my hospital alerts (same as Target Tracker) ----------
const AT_MIN = 10, AT_MAX = 3600;
const ALERT_DEF = {push5: {on: true, at: 300, snd: 'double', vol: 50}, push2: {on: true, at: 120, snd: 'alarm', vol: 90},
                   hosp5: {on: true, at: 300, snd: 'chime', vol: 40}, hosp2: {on: true, at: 120, snd: 'alarm', vol: 90}};
const aGet = (n, k) => get('al_' + n + k, ALERT_DEF[n][k]);
function alertAt(n){ const v = Math.round(+aGet(n, 'at')); return v >= AT_MIN && v <= AT_MAX ? v : ALERT_DEF[n].at; }
const fmtAt = s => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
function parseAt(t){ const m = String(t).trim().match(/^(\d{1,2})(?::(\d{1,2}))?$/); if(!m) return NaN; return m[2] != null ? +m[1] * 60 + +m[2] : +m[1] * 60; }
function alertPlay(n){ if(aGet(n, 'on')) playSound(aGet(n, 'snd'), aGet(n, 'vol')); }
// fire first/final once per target time; if we skip past the first, only the final plays
function runAlerts(st, until, a, b){
  if(!until){ st.until = 0; return; }
  if(st.until !== until){ st.until = until; st.f1 = st.f2 = false; const left0 = until - now(); if(left0 <= alertAt(b)) st.f1 = st.f2 = left0 <= 0; else if(left0 <= alertAt(a)) st.f1 = false; }
  const left = until - now(); if(left <= 0) return;
  const a1 = alertAt(a), a2 = alertAt(b);
  if(left <= a2 && !st.f2){ st.f2 = true; if(a1 >= a2) st.f1 = true; if(alertsAllowed() && alertClaim('t|' + b + '|' + until)) alertPlay(b); }   // 0.2.80: once across tabs
  else if(left <= a1 && !st.f1){ st.f1 = true; if(alertsAllowed() && alertClaim('t|' + a + '|' + until)) alertPlay(a); }
}
const pushAl = {until: 0}, hospAl = {until: 0};
const me = {until: 0, state: '', next: 0, note: ''};
function checkTimerAlerts(){
  const c = call.cur;
  runAlerts(pushAl, c && c.kind === 'push' && c.at > now() - 1 ? c.at : 0, 'push5', 'push2');
  runAlerts(hospAl, me.state === 'Hospital' && me.until > now() ? me.until : 0, 'hosp5', 'hosp2');
}
// my own status: API v2 /user/basic (Limited key). Paced: every 30s, every 10s while in hospital close to an alert
async function loadMyStatus(){
  try{
    const j = await api('/user/basic?timestamp=' + Math.floor(Date.now() / 1000));
    const st = (j.profile && j.profile.status) || j.status || {};
    me.state = st.state || ''; me.until = +st.until || 0; me.note = '';
  }catch(e){ me.note = e.message; }
  const left = me.state === 'Hospital' ? me.until - now() : 0;
  me.next = Date.now() + (left > 0 && left < Math.max(alertAt('hosp5'), alertAt('hosp2')) + 90 ? 10000 : 30000);
}
function scheduleMe(){
  if(!keyOk() || document.hidden || !(aGet('hosp5', 'on') || aGet('hosp2', 'on'))) return;
  if(Date.now() >= me.next && running !== 'mestat' && !queue.some(q => q.name === 'mestat')){ me.next = Date.now() + 30000; enqueue('mestat', loadMyStatus); }
}
window.twhTestHosp = secs => { me.state = 'Hospital'; me.until = now() + secs; };   // test hook
// new call arrives. silent = remembered/shown but no sound (already there when the page opened)
function setCall(c, silent){
  if(!c) return;
  const key = c.kind + ':' + c.sent + ':' + c.text;
  if(call.cur && call.cur.key === key) return;
  if(call.cur && call.cur.sent > c.sent) return;   // older than what is showing
  c.key = key; c.goFired = false;
  if(c.kind === 'push' && c.t) c.at = pushTimeFor(c.sent, c.t);
  if(c.kind === 'push' && !c.at) c.at = c.sent;   // no time = push now
  call.cur = c;
  if(c.kind === 'push' && c.at <= now()) c.goFired = true;
  c.dismissed = get('callDismissed', '') === key + (c.goFired ? ':go' : '');   // 0.2.70: closed with \u00d7 stays closed (also after reload)
  const stale = !c.sent || c.sent < tabActiveSince;
  // 0.2.80: shared registry decides, so the same call never sounds twice (re-render, reload, other tab, chat + message)
  const aid = c.aid || ('call|' + key), sig = c.kind + (c.kind === 'push' ? (c.t ? '|' + c.t.h + ':' + c.t.m : '|now') : ''), src = c.src || '';   // chat lines carry sender/time text, so match calls by kind + push time
  const fresh = !alertDone(aid, c.an) && !alertOtherSrc(sig, src);
  if(!silent && fresh && alertsAllowed() && !stale){
    call.played = key; set('callPlayed', key);
    if(alertClaim(aid, c.an)){ alertNoteSrc(sig, src); callSound(c.kind); }   // 0.2.62: PUSH call sound (Horn 1) on arrival for timed pushes too
  } else {
    if(call.played !== key){ call.played = key; set('callPlayed', key); }
    if(!silent && fresh && stale) alertMark(aid, c.an);   // old call: never sound. Unfocused tab leaves it for the tab in front
  }
  paintCall();
}
// 0.2.63: sender from the list response (v2 sender:{id,name}; v1 name/ID) - never opens a message
function msgFrom(x){
  const s = x.sender && typeof x.sender === 'object' ? x.sender : {};
  const name = s.name || x.sender_name || x.name || (typeof x.sender === 'string' ? x.sender : '') || '';
  const id = s.id || x.sender_id || x.ID || '';
  return name ? name + (id ? ' [' + id + ']' : '') : (id ? '[' + id + ']' : 'message');
}
function callFromMessages(msgs, first){
  const list = (msgs || []).filter(x => x && x.topic).sort((a, b) => (+b.timestamp || 0) - (+a.timestamp || 0));
  for(const x of list){
    const c = classifyCall(x.topic, false); if(!c) continue;
    if(c.kind === 'push' && !c.t) continue;   // messages: like the tracker, a push needs a time
    const sent = +x.timestamp || 0;
    if(now() - sent > 24 * 3600) return;
    const mc = {kind: c.kind, t: c.t, text: x.topic, from: msgFrom(x), sent, src: 'message', aid: 'msg|' + (x.id || x.ID || sent) + '|' + c.kind + '|' + alertNorm(x.topic)};
    if(first) alertMark(mc.aid);   // 0.2.80: messages already there when the page opened never sound
    setCall(mc, first || call.played === c.kind + ':' + sent + ':' + x.topic);
    return;
  }
}
let callFirst = true;
async function loadCallMsgs(){
  // 0.2.43: fixed cadence from when the check was requested, not from when it ran/finished
  const t = Date.now(), ev = callMsgEvery(); call.msgNext = Math.max((call.msgNext || 0) + ev, t + ev - 1000);
  try{
    const j = await api('/user/messages?limit=50&sort=DESC&timestamp=' + Math.floor(Date.now() / 1000))   // 0.2.43: timestamp skips Torn's response cache;
    const msgs = Array.isArray(j.messages) ? j.messages : Object.values(j.messages || {});
    callFromMessages(msgs, callFirst); callFirst = false; call.note = '';
  }catch(e){ call.note = e.code === 16 ? 'Faction calls need a Limited Access key' : e.message; }
}
function scheduleCalls(){
  if(!keyOk() || document.hidden || !(callOn('callStayOn') || callOn('callPushOn') || callOn('callBanner'))) return;
  if(Date.now() >= call.msgNext && running !== 'calls' && !queue.some(q => q.name === 'calls')) enqueueFirst('calls', loadCallMsgs);
}
// chat: Torn's chat lives in #chatRoot (class names change); read text of message nodes added after load
const CHAT_ROOT = '#chatRoot,[id^="chatRoot"],[class*="chat-app"],[class*="chatApp"]';
const chatSeen = new WeakSet();
// 0.2.80: a chat call is identified by its content (kind + text), not by the DOM node or the time we noticed it.
// Occurrences are counted: a re-render / reconnect that redraws the same message keeps the count, a genuinely new
// identical message raises it. Counts already handled are kept in the shared registry, so reloads and other tabs agree.
const chatRootsKnown = new WeakSet();
let chatQuietUntil = Date.now() + 6000, chatQuietTimer = 0, chatScanTimer = 0;
const chatMsgText = el => (el.textContent || '').replace(/\s+/g, ' ').trim();
function chatCallLeaves(root){
  // smallest elements whose text is a call (a wrapper with the same text as its only child is not counted twice)
  const out = [];
  root.querySelectorAll('*').forEach(el => {
    if(el.closest('textarea,input,#twh-call')) return;
    const txt = chatMsgText(el); if(!txt || txt.length > 300) return;
    if([...el.children].some(ch => chatMsgText(ch) === txt)) return;
    const c = classifyCall(txt, true); if(!c) return;
    if([...el.querySelectorAll('*')].some(ch => { const t = chatMsgText(ch); return t && t !== txt && t.length <= 300 && classifyCall(t, true); })) return;   // "Leader: PUSH" wrapper around a "PUSH" text node element: count the message once
    out.push({el, txt, c});
  });
  return out;
}
function chatCounts(){
  const counts = {};
  document.querySelectorAll(CHAT_ROOT).forEach(root => chatCallLeaves(root).forEach(x => { const fp = 'chat|' + x.c.kind + '|' + alertNorm(x.txt); counts[fp] = (counts[fp] || 0) + 1; }));
  return counts;
}
function chatBaseline(){   // everything in the chat right now is history
  const counts = chatCounts(), r = alertRegRead(); let ch = false;
  Object.keys(counts).forEach(fp => { const e = r[fp]; if(!e || (e.n || 0) < counts[fp]){ r[fp] = {n: counts[fp], at: Date.now(), by: 'base'}; ch = true; } });
  if(ch) alertRegWrite(r);
}
function chatQuiet(ms){   // history being drawn (page open, chat re-mounted): mark as history, no sound
  chatQuietUntil = Math.max(chatQuietUntil, Date.now() + ms);
  chatBaseline();
  clearTimeout(chatQuietTimer); chatQuietTimer = setTimeout(() => { if(Date.now() >= chatQuietUntil) chatBaseline(); }, ms + 50);
}
function chatNoteRoots(){
  let fresh = false;
  document.querySelectorAll(CHAT_ROOT).forEach(r => { if(!chatRootsKnown.has(r)){ chatRootsKnown.add(r); fresh = true; } });
  if(fresh) chatQuiet(4000);
  return fresh;
}
function chatCheck(){
  chatScanTimer = 0;
  if(!callOn('callChat')) return;
  chatNoteRoots();
  if(Date.now() < chatQuietUntil){ chatBaseline(); return; }
  const counts = chatCounts();
  Object.keys(counts).forEach(fp => {
    const n = counts[fp];
    if(alertDone(fp, n)) return;
    const parts = fp.split('|'), kind = parts[1];
    // find the newest leaf for this fingerprint to build the call
    let leaf = null;
    document.querySelectorAll(CHAT_ROOT).forEach(root => chatCallLeaves(root).forEach(x => { if('chat|' + x.c.kind + '|' + alertNorm(x.txt) === fp) leaf = x; }));
    if(!leaf) return;
    if(!tabActive()) return;   // 0.2.68: no sound from a background tab; it is marked as history when this tab comes back (or handled by the tab in front)
    const box = leaf.el.closest('[class*="chat-box"],[class*="chatBox"],[class*="channel"]'), title = box ? (box.querySelector('[class*="title"],[class*="name"]') || {}).textContent || '' : '';
    setCall({kind, t: leaf.c.t, text: leaf.txt, from: 'chat' + (title ? ' (' + title.trim().slice(0, 30) + ')' : ''), sent: Math.floor(now()), src: 'chat', aid: fp, an: n}, false);
  });
}
const chatCheckSoon = () => { if(!chatScanTimer) chatScanTimer = setTimeout(chatCheck, 150); };
function scanChatNode(n){
  const el = n.nodeType === 1 ? n : n.parentElement; if(!el) return;
  if(el.matches && (el.matches(CHAT_ROOT) || el.querySelector(CHAT_ROOT))){ chatNoteRoots(); }
  if(!el.closest(CHAT_ROOT) && !(el.querySelector && el.querySelector(CHAT_ROOT))) return;
  chatCheckSoon();
}
const chatMo = new MutationObserver(list => { for(const m of list){ m.addedNodes.forEach(scanChatNode); if(m.removedNodes.length && m.target.nodeType === 1 && m.target.closest && m.target.closest(CHAT_ROOT)) chatCheckSoon(); } });
// banner
function paintCall(){
  let el = document.getElementById('twh-call');
  const c = call.cur, t = now();
  if(c && c.kind === 'push' && !c.goFired && c.at <= t){ c.goFired = true; c.dismissed = get('callDismissed', '') === c.key + ':go'; if(call.played !== c.key + ':go'){ call.played = c.key + ':go'; set('callPlayed', call.played); const gid = 'go|' + c.kind + '|' + alertNorm(c.text) + '|' + c.at; if(alertsAllowed() && alertClaim(gid)){ if(callOn('callHornOn')) hornSound(); else callSound('push'); } } }   // 0.2.80: push-time horn once across tabs }
  const age = c ? (c.kind === 'push' ? t - c.at : t - c.sent) : 0;
  const show = c && callOn('callBanner') && !c.dismissed && (c.kind === 'stay' ? age <= STAY_SHOW : age <= GO_SHOW);
  if(!show){ if(el) el.style.display = 'none'; return; }
  if(!el){ el = document.createElement('div'); el.id = 'twh-call'; el.title = 'Drag to move'; document.body.appendChild(el); callDrag(el);
    // 0.2.70: \u00d7 closes the banner for this call; a new call shows it again
    el.addEventListener('click', e => { if(!e.target.closest || !e.target.closest('.twh-cclose')) return; e.preventDefault(); e.stopPropagation(); closeCall(); }); }
  let cls, big, sub;
  const when = new Date(c.sent * 1000).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
  if(c.kind === 'stay'){ cls = 'stay'; big = 'STAY IN HOSP'; sub = 'since ' + when + ' (' + hhmm(c.sent) + ' TCT)'; }
  else if(c.at > t){ cls = 'soon'; big = 'PUSH @ ' + hhmm(c.at) + ' TCT'; sub = 'in ' + fmtLeft(c.at - t); }
  else { cls = 'go'; big = 'PUSH NOW'; sub = 'started ' + fmtLeft(t - c.at) + ' ago'; }
  const html = '<div class="twh-cbig">' + big + '</div>' + (c.from ? '<div class="twh-cfrom">from ' + escH(c.from) + '</div>' : '') + '<div class="twh-csub">' + sub + ' \u00b7 \u201c' + escH(c.text.slice(0, 80)) + '\u201d</div><div class="twh-cx" title="Drag to move">\u283f</div><button type="button" class="twh-cclose" title="Close this call banner" aria-label="Close">\u00d7</button>';
  if(el.dataset.html !== html){ el.innerHTML = html; el.dataset.html = html; }
  el.className = cls; el.style.display = 'block'; callPlace(el);
}
function closeCall(){
  const c = call.cur; if(!c) return;
  c.dismissed = true; set('callDismissed', c.key + (c.kind === 'push' && c.goFired ? ':go' : ''));
  const el = document.getElementById('twh-call'); if(el) el.style.display = 'none';
}
// 0.2.41: draggable banner, position saved
function callPlace(el){
  const pos = get('callPos', null); if(!pos) { el.classList.remove('twh-moved'); el.style.left = ''; el.style.top = ''; return; }
  el.classList.add('twh-moved');
  const w = el.offsetWidth, h = el.offsetHeight;
  const x = Math.max(0, Math.min(pos.x, window.innerWidth - w)), y = Math.max(0, Math.min(pos.y, window.innerHeight - h));
  el.style.left = x + 'px'; el.style.top = y + 'px';
}
function callDrag(el){
  let d = null;
  const pt = e => e.touches ? e.touches[0] : e;
  const start = e => {
    if(e.button > 0 || (e.target.closest && e.target.closest('a,.twh-cclose'))) return;   // 0.2.70: \u00d7 never starts a drag
    const r = el.getBoundingClientRect(), p = pt(e);
    d = {dx: p.clientX - r.left, dy: p.clientY - r.top};
    el.classList.add('twh-drag', 'twh-moved'); el.style.left = r.left + 'px'; el.style.top = r.top + 'px';
    e.preventDefault();
  };
  const move = e => {
    if(!d) return; const p = pt(e);
    const x = Math.max(0, Math.min(p.clientX - d.dx, window.innerWidth - el.offsetWidth));
    const y = Math.max(0, Math.min(p.clientY - d.dy, window.innerHeight - el.offsetHeight));
    el.style.left = x + 'px'; el.style.top = y + 'px'; e.preventDefault();
  };
  const end = () => { if(!d) return; d = null; el.classList.remove('twh-drag'); set('callPos', {x: parseFloat(el.style.left) || 0, y: parseFloat(el.style.top) || 0}); };
  el.addEventListener('mousedown', start); el.addEventListener('touchstart', start, {passive: false});
  window.addEventListener('mousemove', move); window.addEventListener('touchmove', move, {passive: false});
  window.addEventListener('mouseup', end); window.addEventListener('touchend', end); window.addEventListener('touchcancel', end);
  window.addEventListener('resize', () => { if(el.style.display !== 'none') callPlace(el); });
}
const escH = s => String(s).replace(/[&<>"]/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[ch]));
const CALL_CSS = '#twh-call{position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:2147483646;min-width:340px;max-width:620px;padding:8px 34px 8px 16px;border-radius:8px;box-shadow:0 3px 12px rgba(0,0,0,.45);cursor:grab;user-select:none;touch-action:none;text-align:center;font-family:Arial,sans-serif;color:#fff}' +
  '#twh-call.stay{background:#b3261e;border:2px solid #ff8a80}#twh-call.soon{background:#f0b429;color:#1d1400;border:2px solid #b37f00}#twh-call.go{background:#2e9e44;border:2px solid #9be7a9;animation:twhPulse 1s ease-in-out 6}' +
  '#twh-call .twh-cbig{font:bold 26px/1.15 Arial,sans-serif;letter-spacing:1px}#twh-call .twh-cfrom{font:bold 16px/1.2 Arial,sans-serif;margin-top:2px}#twh-call .twh-csub{font-size:13px;margin-top:3px;opacity:.95;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}#twh-call .twh-cx{position:absolute;top:6px;right:10px;font-size:16px;opacity:.8}' +
  '#twh-call.twh-moved{transform:none}#twh-call.twh-drag{cursor:grabbing;opacity:.9}#twh-call.twh-moved.go{animation:none}#twh-call .twh-cx{cursor:grab}' +
  '#twh-call{padding-right:56px}#twh-call .twh-cx{right:32px}#twh-call .twh-cclose{position:absolute;top:4px;right:6px;width:22px;height:22px;margin:0;padding:0;border:0;border-radius:50%;background:rgba(0,0,0,.25);color:inherit;font:bold 16px/22px Arial,sans-serif;text-align:center;cursor:pointer}#twh-call .twh-cclose:hover{background:rgba(0,0,0,.5)}' +
  '@keyframes twhPulse{50%{transform:translateX(-50%) scale(1.04)}}';
// test hook for mock pages: window.twhTestCall('STAY IN HOSP')
window.twhTestCall = (text, from) => { const c = classifyCall(text, true); if(c) setCall({kind: c.kind, t: c.t, text, from: from || 'test', sent: Math.floor(now()), src: 'test'}, false); return c; };

// ---------- settings panel ----------
function ui(){
  if(document.getElementById('twh-btn')) return;
  const style = document.createElement('style'); style.textContent = CSS + CALL_CSS + '#twh-panel .twh-sec{font:bold 15px/1.2 Arial,sans-serif;color:#9fd3ff;margin:14px 0 7px;padding-top:9px;border-top:1px solid #555;letter-spacing:.3px}#twh-panel .twh-secsub{font-weight:normal;font-size:11px;color:#999}.twh-arow{display:flex;align-items:center;margin:0 0 6px 22px}.twh-arow button{margin:0 !important;padding:2px 7px !important}#twh-sndlist .twh-arow span{flex:1}.twh-hidden{display:none !important}.twh-capwrap{display:inline-flex !important;flex-direction:row !important;flex-wrap:nowrap !important;align-items:baseline !important;white-space:nowrap !important;width:auto !important}.twh-capwrap>.twh-score,.twh-capwrap>.twh-max{display:inline-block !important;white-space:nowrap !important;width:auto !important;float:none !important}.twh-max{opacity:.75;font-weight:normal;margin-left:1px}[data-twh-cap="near"]{background:transparent !important;color:#ff6fa0 !important}[data-twh-cap="max"]{background:transparent !important;color:#ff3b3b !important;font-weight:bold}'; (document.head || document.documentElement).appendChild(style);
  const b = document.createElement('button'); b.id = 'twh-btn'; b.title = 'Torn War Helper settings'; b.textContent = '⚙';
  const p = document.createElement('div'); p.id = 'twh-panel'; p.style.display = 'none'; p.setAttribute('autocomplete','off'); p.setAttribute('data-lpignore','true'); p.setAttribute('data-form-type','other');
  p.innerHTML = '<b style="font-size:17px">Torn War Helper</b>' +
    '<div class="twh-sec">Setup</div><div>Limited Access API key</div><input id="twh-key" name="twh-api-key" type="text" style="-webkit-text-security:disc" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" spellcheck="false" placeholder="16-character key">' +
    '<div>Target sheet link (Google Sheets)</div><input id="twh-sheet" name="twh-sheet-url" type="text" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" spellcheck="false" placeholder="https://docs.google.com/spreadsheets/d/…"<div style="margin-top:6px;min-height:0"><button id="twh-save" style="display:none;background:#2e9d3a;color:#fff;font-weight:bold;font-size:13px;padding:6px 14px;border:1px solid #1f7a2a;border-radius:5px;cursor:pointer;margin:0">Save</button><span id="twh-saved" style="display:none;color:#5c5;font-weight:bold;font-size:12px">✓ Saved</span></div>' +
    '<div class="twh-sec">Display</div><label class="twh-row"><input type="checkbox" id="twh-wide"> Wide layout (enemy on top)</label>' +
    '<label class="twh-row"><input type="checkbox" id="twh-narrow"> Narrow my team (side-by-side mode)</label>' +
    '<label class="twh-row"><input type="checkbox" id="twh-beep"> Beep when out of hospital</label>' +
    // 0.2.69: FF Scouter (opt-in)
    '<div class="twh-sec">FF Scouter <span class="twh-secsub">(optional, off by default)</span></div>' +
    '<label class="twh-row"><input type="checkbox" id="twh-ffson"> Show FF Scouter fair fight + estimated stats</label>' +
    '<div class="twh-note" style="margin:0 0 6px">FF Scouter (<a href="https://ffscouter.com/" target="_blank" rel="noopener">ffscouter.com</a>) is a separate community site, not part of Torn or this script. Register your Torn API key there once (free, or use Register below). You do <b>not</b> need the FF Scouter userscript. When this is on, your key and the enemy player IDs are sent to ffscouter.com. Read FF Scouter\'s <a href="https://ffscouter.com/" target="_blank" rel="noopener">Data Policy / Terms</a> (on their sign-up page) and <a href="https://ffscouter.com/privacy" target="_blank" rel="noopener">Privacy Policy</a>.</div>' +
    '<div>FF Scouter key <span class="twh-secsub">(blank = use my Torn key)</span></div><input id="twh-ffskey" name="twh-ffs-key" type="text" style="-webkit-text-security:disc" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" spellcheck="false" placeholder="same as Torn key">' +
    '<label class="twh-row"><input type="checkbox" id="twh-ffsagree"> I have read FF Scouter\'s Data Policy</label>' +
    '<div><button id="twh-ffscheck">Check key</button><button id="twh-ffsreg" title="Registers the key with ffscouter.com (needs the Data Policy box ticked)">Register key</button><button id="twh-ffsclr">Clear FF cache</button></div>' +
    '<div id="twh-ffsst" style="font-size:12px;margin:4px 0 0"></div>' +
    '<div class="twh-sec">Faction calls <span class="twh-secsub">(message subjects + chat)</span></div>' +
    '<label class="twh-row"><input type="checkbox" id="twh-cstay"> STAY IN HOSP call</label>' + '<div class="twh-arow"><select id="twh-cstaysnd" style="width:auto;max-width:140px;margin:0 6px 0 0;padding:3px">' + sndOpts() + '</select><button data-twhtest="stay">▶ Test</button><input type="range" min="0" max="100" id="twh-cstayvol" style="width:90px;margin:0 0 0 6px;padding:0"></div>' +
    '<label class="twh-row"><input type="checkbox" id="twh-cpush"> PUSH call</label>' + '<div class="twh-arow"><select id="twh-cpushsnd" style="width:auto;max-width:140px;margin:0 6px 0 0;padding:3px">' + sndOpts() + '</select><button data-twhtest="push">▶ Test</button><input type="range" min="0" max="100" id="twh-cpushvol" style="width:90px;margin:0 0 0 6px;padding:0"></div>' +
    '<label class="twh-row"><input type="checkbox" id="twh-cbanner"> Show call banner at the top</label>' +
    '<label class="twh-row"><input type="checkbox" id="twh-cchat"> Also watch chat on this page</label>' +
    '<label class="twh-row twh-cap">Check messages every (sec, 3-60) <input id="twh-cmsgs" name="twh-cmsgs" type="number" min="3" max="60" step="1" inputmode="numeric" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" style="width:90px"></label>' +
    '<div class="twh-sec">Push timer alerts</div>' +
    '<label class="twh-row"><input type="checkbox" id="twh-push5on"> First alert at <input type="text" id="twh-push5at" maxlength="6" inputmode="numeric" title="Minutes:seconds left (0:10 to 60:00)" style="width:58px;margin:0 4px;padding:3px"> before the push</label>' + '<div class="twh-arow"><select id="twh-push5snd" style="width:auto;max-width:140px;margin:0 6px 0 0;padding:3px">' + sndOpts() + '</select><button data-twhtest="push5">▶ Test</button><input type="range" min="0" max="100" id="twh-push5vol" style="width:90px;margin:0 0 0 6px;padding:0"></div>' +
    '<label class="twh-row"><input type="checkbox" id="twh-push2on"> Final alert at <input type="text" id="twh-push2at" maxlength="6" inputmode="numeric" title="Minutes:seconds left (0:10 to 60:00)" style="width:58px;margin:0 4px;padding:3px"> before the push</label>' + '<div class="twh-arow"><select id="twh-push2snd" style="width:auto;max-width:140px;margin:0 6px 0 0;padding:3px">' + sndOpts() + '</select><button data-twhtest="push2">▶ Test</button><input type="range" min="0" max="100" id="twh-push2vol" style="width:90px;margin:0 0 0 6px;padding:0"></div>' +
    '<label class="twh-row"><input type="checkbox" id="twh-hornon"> War horn at push time</label>' + '<div class="twh-arow"><select id="twh-hornsnd" style="width:auto;max-width:140px;margin:0 6px 0 0;padding:3px">' + sndOpts() + '</select><button data-twhtest="horn">▶ Test</button><input type="range" min="0" max="100" id="twh-hornvol" style="width:90px;margin:0 0 0 6px;padding:0"></div>' +
    '<div class="twh-sec">My hospital alerts</div>' +
    '<label class="twh-row"><input type="checkbox" id="twh-hosp5on"> First alert at <input type="text" id="twh-hosp5at" maxlength="6" inputmode="numeric" title="Minutes:seconds left (0:10 to 60:00)" style="width:58px;margin:0 4px;padding:3px"> left</label>' + '<div class="twh-arow"><select id="twh-hosp5snd" style="width:auto;max-width:140px;margin:0 6px 0 0;padding:3px">' + sndOpts() + '</select><button data-twhtest="hosp5">▶ Test</button><input type="range" min="0" max="100" id="twh-hosp5vol" style="width:90px;margin:0 0 0 6px;padding:0"></div>' +
    '<label class="twh-row"><input type="checkbox" id="twh-hosp2on"> Final alert at <input type="text" id="twh-hosp2at" maxlength="6" inputmode="numeric" title="Minutes:seconds left (0:10 to 60:00)" style="width:58px;margin:0 4px;padding:3px"> left</label>' + '<div class="twh-arow"><select id="twh-hosp2snd" style="width:auto;max-width:140px;margin:0 6px 0 0;padding:3px">' + sndOpts() + '</select><button data-twhtest="hosp2">▶ Test</button><input type="range" min="0" max="100" id="twh-hosp2vol" style="width:90px;margin:0 0 0 6px;padding:0"></div>' +
    '<div class="twh-sec">Custom sounds</div><div class="twh-arow" style="margin-left:0"><span>Add your own sound</span><input type="file" id="twh-sndfile" accept="audio/*" style="max-width:170px;margin:0 0 0 6px;padding:2px"></div><div id="twh-sndlist"></div><div id="twh-sndmsg" style="font-size:12px;color:#9be7a9"></div>' +
    '<div class="twh-sec">Termed War <span class="twh-secsub">(blank max = off)</span></div><label class="twh-row twh-cap">Term outcome <select id="twh-term" style="flex:0 0 110px;width:110px;margin:0;padding:3px"><option value="">Not set</option><option value="win">Termed win</option><option value="loss">Termed loss</option></select></label><label class="twh-row twh-cap">Enemy team max <input id="twh-emax" name="twh-emax" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" spellcheck="false" style="width:90px"></label><label class="twh-row twh-cap">Our team max <input id="twh-omax" name="twh-omax" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" spellcheck="false" style="width:90px"></label><label class="twh-row twh-cap">Our player max <input id="twh-pmax" name="twh-pmax" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" spellcheck="false" style="width:90px"></label>' +
    '<div class="twh-sec">FAQ</div><details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">What API key do I need?</summary><div style="padding:2px 0 4px 12px;opacity:.9">A Limited Access key from Torn (Settings &gt; API Keys). Paste it at the top and hit Save.</div></details><details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">Why no sound?</summary><div style="padding:2px 0 4px 12px;opacity:.9">Click the page once after it loads (browsers block sound until you do). Check the alert toggles and volume here, and use ▶ Test.</div></details><details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">Why no sounds when I switch tabs?</summary><div style="padding:2px 0 4px 12px;opacity:.9">Torn\'s rules don\'t allow alerts from a page you\'re not viewing, so alerts only play while the Torn tab is in front. Missed alerts are not replayed when you come back.</div></details><details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">Horn 1 vs Horn 2?</summary><div style="padding:2px 0 4px 12px;opacity:.9">Horn 1 plays when a PUSH call comes in. Horn 2 plays when the push timer hits zero.</div></details><details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">How are faction calls detected?</summary><div style="padding:2px 0 4px 12px;opacity:.9">From your Torn message subjects (STAY IN HOSP / PUSH), checked every few seconds with your API key. Optionally also from new chat lines on the war page.</div></details><details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">Max points / pink / red numbers?</summary><div style="padding:2px 0 4px 12px;opacity:.9">For termed wars, set the max points. Scores turn pink when near max and bold red at max.</div></details><details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">Wide vs side-by-side?</summary><div style="padding:2px 0 4px 12px;opacity:.9">Those checkboxes switch the layout: Wide shows one big table with more columns; side-by-side keeps the two factions next to each other.</div></details><details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">Delete stored data &amp; reset?</summary><div style="padding:2px 0 4px 12px;opacity:.9">Wipes everything this script saved, including your API key. Re-enter your key afterwards.</div></details><details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">Where is my API key stored?</summary><div style="padding:2px 0 4px 12px;opacity:.9">In your browser only (Tampermonkey storage). It is sent only to api.torn.com, and to ffscouter.com only if you turn on FF Scouter. Your sheet link, if you set one, is fetched from Google. Nothing is uploaded with the script.</div></details>' +
    '<details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">What does the Timer column show?</summary><div style="padding:2px 0 4px 12px;opacity:.9">Timer is the old Hosp column. Enemies in hospital get a red countdown, then a green count-up after they leave (that is what the hospital-exit beep uses). Enemies traveling get a blue countdown with a plane icon, using the arrival time Torn\'s API returns (status.until) \u2014 not an estimate, so business class / airstrip / WLT are already included. Hover the timer for the status text (e.g. Traveling to Mexico). Abroad (already there) shows 0:00; the destination is in Reason (wide layout) or the timer tooltip. First click on Timer sorts shortest hospital time first, then travel times, then anyone with no timer. First click on Reason or Status puts hospital on top, then 0:00, then traveling / abroad; a second click reverses those groups. Jail, federal and other non-travel states sit with the 0:00 group.</div></details>' +
    '<details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">Attack greyed out while in hospital?</summary><div style="padding:2px 0 4px 12px;opacity:.9">Torn greys out the Attack button on the war page when an enemy is in hospital (or otherwise not attackable). War Helper turns it back into a normal Attack link to that player\'s attack page, in wide, side-by-side and 50/50 layouts. It is only a link: it opens in a new tab when you click it, and nothing is clicked or attacked for you.</div></details>' +
    '<details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">Why did the horn play more than once?</summary><div style="padding:2px 0 4px 12px;opacity:.9">Each call now plays only once, even with several Torn tabs open. War Helper remembers which chat and message calls already played (for 24 hours, shared by all tabs), so the same chat line redrawn by Torn, a reload, or a second tab does not play it again. Chat history already there when the page opens or the chat reconnects never plays. A genuinely new call still plays once. Settings Test buttons are not affected.</div></details>' +
    '<details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">What do the Last colors mean?</summary><div style="padding:2px 0 4px 12px;opacity:.9">The Last badge follows Torn\'s colors. Green = Online. Yellow = Idle, or Offline with a last action under 15 minutes. Grey = Offline for 15 minutes or more. If you set Termed win or Termed loss, a blue OK tag also appears next to anyone whose last action was 15+ minutes ago \u2014 they are safe to hit in a termed war. The OK tag is hidden when Term outcome is Not set.</div></details>' +
    '<details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">Termed win / termed loss badge?</summary><div style="padding:2px 0 4px 12px;opacity:.9">Under Termed War, pick Termed win or Termed loss and a green TERMED WIN or red TERMED LOSS badge shows on the war page, between the two faction scores. Pick Not set to hide it. It is only a reminder for your faction; it does not change any numbers.</div></details>' +
    '<details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">How do I turn on FF Scouter?</summary><div style="padding:2px 0 4px 12px;opacity:.9">1) Register your Torn API key on <a href="https://ffscouter.com/" target="_blank" rel="noopener">ffscouter.com</a> once (or tick the Data Policy box under FF Scouter and press Register key). 2) Tick \u201cShow FF Scouter fair fight\u201d. 3) Press Check key: it should say \u201cKey registered\u201d. No FF Scouter userscript is needed. New sign-ups can take about 5 minutes before estimates show.</div></details>' +
    '<details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">What do the FF numbers and colors mean?</summary><div style="padding:2px 0 4px 12px;opacity:.9">FF is FF Scouter\'s fair fight estimate for you against that player. Green (under 2) = much weaker than you, yellow (2 to 4) = a good fight, red (4+) = likely much stronger than you. Hover for estimated stats, source, build and how old the estimate is. Faded = older than 14 days. A ~ in front of stats means FF Scouter\'s estimate (your sheet has none for that player). Your sheet\'s stats always come first.</div></details>' +
    '<details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">Why did the script stop calling the API?</summary><div style="padding:2px 0 4px 12px;opacity:.9">Torn\'s rules say scripts must stop using a key that is wrong, disabled, paused or whose owner is in federal jail (errors 2, 10, 13, 18). The script stops all Torn calls and the \u2699 button gets a red ring. Fix the key on Torn or paste a new one, then press Save. Error 16 (access level too low) stops only that check (e.g. faction calls need Limited Access). Error 5 (too many requests) pauses for a minute. FF Scouter key problems stop FF Scouter only, until you change its settings or press Check key.</div></details>' +
    '<details style="margin:2px 0"><summary style="cursor:pointer;font-weight:bold">How is my API key used? (Torn API terms)</summary><div style="padding:2px 0 4px 12px;opacity:.9"><table class="twh-tos">' +
    '<tr><td>Data Storage</td><td>Only locally (your browser\'s Tampermonkey storage)</td></tr>' +
    '<tr><td>Data Sharing</td><td>Nobody. Only if you turn on FF Scouter: your FF Scouter key (your Torn key unless you set another) and the enemy player IDs are sent to ffscouter.com (<a href="https://ffscouter.com/" target="_blank" rel="noopener">their Data Policy</a>)</td></tr>' +
    '<tr><td>Purpose of Use</td><td>Faction war helper (enemy list, hospital timers, faction calls, alerts)</td></tr>' +
    '<tr><td>Key Storage &amp; Sharing</td><td>Stored locally in the userscript storage, not shared</td></tr>' +
    '<tr><td>Key Access Level</td><td>Limited Access (needed for faction calls from message subjects; everything else works with Public)</td></tr>' +
    '</table></div></details>' +
    '<div class="twh-sec">Tools</div><button id="twh-clrsheet">Clear sheet</button><button id="twh-rstmax">Reset max points</button><button id="twh-wipe" style="background:#a02020;color:#fff;border-color:#c03030">Delete stored data &amp; reset</button>' +
    '<div class="twh-st" id="twh-st"></div>' +
    '<p class="twh-note">Your key stays in your browser (Tampermonkey storage). It is only sent to api.torn.com (and to ffscouter.com if you turn on FF Scouter). The sheet must be shared as "Anyone with the link can view".</p>' +
    '<div style="margin-top:10px"><span id="twh-ver" style="font-size:11px;color:#888">Torn War Helper v' + twhVer() + ' · by Everwood [62912]</span></div>';
  document.body.append(b, p);
  b.onclick = () => { p.style.display = p.style.display === 'none' ? 'block' : 'none'; paintPanel(); };
  // 0.2.6: close on click outside the panel / gear, or Escape
  document.addEventListener('mousedown', e => { if(p.style.display === 'none') return; if(p.contains(e.target) || b.contains(e.target)) return; p.style.display = 'none'; }, true);
  document.addEventListener('keydown', e => { if(e.key === 'Escape' && p.style.display !== 'none') p.style.display = 'none'; }, true);
  p.querySelector('#twh-key').value = apiKey; p.querySelector('#twh-sheet').value = sheetUrl;
  p.querySelector('#twh-wide').checked = wide();
  p.querySelector('#twh-wide').onchange = e => { set('wide', e.target.checked); paint(); };
  p.querySelector('#twh-narrow').checked = narrowOn();
  p.querySelector('#twh-beep').checked = beepOn();
  [['cstay','callStayOn','stay'],['cpush','callPushOn','push'],['cbanner','callBanner',''],['cchat','callChat','']].forEach(([id, k, kind]) => { const i = p.querySelector('#twh-' + id); i.checked = callOn(k); i.onchange = () => { set(k, i.checked); if(i.checked && kind) callSound(kind); paintCall(); }; });
  // 0.2.45: sound / volume / test for calls + timer alerts, custom sounds
  const CALLSND = {stay: ['callStaySnd', 'bell', 'callStayVol', 70], push: ['callPushSnd', 'warhorn2', 'callPushVol', 90], horn: ['al_hornsnd', 'warhorn', 'al_hornvol', 100]};
  const sndKey = n => CALLSND[n] ? CALLSND[n][0] : 'al_' + n + 'snd', sndDef = n => CALLSND[n] ? CALLSND[n][1] : ALERT_DEF[n].snd;
  const volKey = n => CALLSND[n] ? CALLSND[n][2] : 'al_' + n + 'vol', volDef = n => CALLSND[n] ? CALLSND[n][3] : ALERT_DEF[n].vol;
  const SNDIDS = {stay: 'cstay', push: 'cpush', horn: 'horn', push5: 'push5', push2: 'push2', hosp5: 'hosp5', hosp2: 'hosp2'};
  const testN = n => playSound(get(sndKey(n), sndDef(n)), get(volKey(n), volDef(n)));
  const fillSnd = () => {
    Object.entries(SNDIDS).forEach(([n, id]) => { const i = p.querySelector('#twh-' + id + 'snd'); i.innerHTML = sndOpts(); let v = get(sndKey(n), sndDef(n)); if(!i.querySelector('option[value="' + v + '"]')){ v = sndDef(n); set(sndKey(n), v); } i.value = v; });
    p.querySelector('#twh-sndlist').innerHTML = customSnd.map(c => '<div class="twh-arow"><span>\u266a ' + escH(c.name) + '</span><button data-twhplay="' + c.id + '">\u25b6</button> <button data-twhdel="' + c.id + '" title="Delete this sound" style="background:#7a1f1f !important">\ud83d\uddd1</button></div>').join('');
  };
  Object.entries(SNDIDS).forEach(([n, id]) => {
    const sel = p.querySelector('#twh-' + id + 'snd'), vol = p.querySelector('#twh-' + id + 'vol');
    sel.onchange = () => { set(sndKey(n), sel.value); testN(n); };
    vol.value = get(volKey(n), volDef(n)); vol.onchange = () => { set(volKey(n), +vol.value); testN(n); };
  });
  { const h = p.querySelector('#twh-hornon'); h.checked = callOn('callHornOn'); h.onchange = () => { set('callHornOn', h.checked); if(h.checked) testN('horn'); }; }
  const sndMsg = (t, err) => { const m = p.querySelector('#twh-sndmsg'); m.textContent = t; m.style.color = err ? '#ff8a80' : '#9be7a9'; };
  Object.keys(ALERT_DEF).forEach(n => {
    const on = p.querySelector('#twh-' + n + 'on'), at = p.querySelector('#twh-' + n + 'at');
    on.checked = !!aGet(n, 'on'); on.onchange = () => { set('al_' + n + 'on', on.checked); if(on.checked) testN(n); };
    at.value = fmtAt(alertAt(n));
    at.onchange = () => { const v = parseAt(at.value);
      if(!(v >= AT_MIN && v <= AT_MAX)){ sndMsg('Use a time from 0:10 to 60:00 (minutes:seconds, e.g. 7:30).', true); at.value = fmtAt(alertAt(n)); return; }
      set('al_' + n + 'at', v); at.value = fmtAt(v); sndMsg('');
      (n[0] === 'p' ? pushAl : hospAl).until = -1;   // re-arm with the new time
    };
  });
  p.addEventListener('click', e => { const t = e.target.closest && e.target.closest('button'); if(!t) return;
    if(t.dataset.twhtest) testN(t.dataset.twhtest);
    else if(t.dataset.twhplay) playSound(t.dataset.twhplay, 80);
    else if(t.dataset.twhdel){ customSnd = customSnd.filter(c => c.id !== t.dataset.twhdel); set('customSounds', customSnd); fillSnd(); sndMsg('Sound deleted.'); }
  });
  p.querySelector('#twh-sndfile').onchange = e => {
    const f = e.target.files && e.target.files[0]; e.target.value = ''; if(!f) return;
    if(!/^audio\//.test(f.type)) return sndMsg('That file isn\u2019t a sound. Pick an MP3, WAV or OGG file.', true);
    if(f.size > SND_MAX) return sndMsg('\u201c' + f.name + '\u201d is ' + (f.size / 1048576).toFixed(1) + ' MB. Please use a sound under 1 MB (a short clip works best).', true);
    const r = new FileReader();
    r.onload = () => { const c = {id: 'c' + Date.now(), name: f.name.replace(/\.[^.]+$/, '').slice(0, 40), url: r.result};
      const next = customSnd.concat([c]);
      try{ GM_setValue('customSounds', next); }catch(err){ return sndMsg('Couldn\u2019t save this sound (storage full?). Delete one and try again.', true); }
      customSnd = next; fillSnd(); sndMsg('Added \u201c' + c.name + '\u201d. Pick it in any sound list above.'); };
    r.readAsDataURL(f);
  };
  fillSnd();
  { const ts = p.querySelector('#twh-term'); ts.value = termOutcome(); ts.onchange = () => { set('termOutcome', ts.value); try{ applyCaps(); }catch(e){} try{ paint(); }catch(e){} }; }   // 0.2.71 / 0.2.75: paint so OK tags update
  migrateTeamMax(); ['emax:enemyTeamMax', 'omax:ourTeamMax', 'pmax:playerMax'].forEach(x => { const [id, k] = x.split(':'), i = p.querySelector('#twh-' + id);
    i.value = capNum(k) || ''; i.oninput = () => { const n = parseFloat(i.value); set(k, n > 0 ? n : 0); applyCaps(); }; });
  p.querySelector('#twh-beep').onchange = e => { set('beep', e.target.checked); if(e.target.checked) playBeep(); };
  p.querySelector('#twh-narrow').onchange = e => { set('narrow', e.target.checked); splitFailed = false; paint(); };
  const cms = p.querySelector('#twh-cmsgs'); cms.value = callMsgSecs();
  const saveCms = () => { const v = Math.round(+cms.value); const c = isFinite(v) && cms.value !== '' ? Math.min(CALL_MSG_MAX, Math.max(CALL_MSG_MIN, v)) : 5; set('callMsgSecs', c); cms.value = c; call.msgNext = Math.min(call.msgNext || 0, Date.now() + c * 1000); };
  cms.onchange = saveCms;
  // 0.2.69: FF Scouter settings
  const ffsOnIn = p.querySelector('#twh-ffson'), ffsKeyIn = p.querySelector('#twh-ffskey'), ffsAgree = p.querySelector('#twh-ffsagree'), ffsRegBtn = p.querySelector('#twh-ffsreg');
  const ffsKick = fn => { if(ffsBusy) return; ffsBusy = true; paintFfs(); (fn || ffsCheck)().finally(() => { ffsBusy = false; ffsNext = 0; try{ paint(); }catch(e){} paintFfs(); }); };
  ffsOnIn.checked = ffsOn(); ffsKeyIn.value = get('ffsKey', ''); ffsAgree.checked = !!get('ffsAgree', false); ffsRegBtn.disabled = !ffsAgree.checked;
  ffsOnIn.onchange = () => { set('ffsOn', ffsOnIn.checked); ffsReset(); if(ffsOnIn.checked) ffsKick(); try{ paint(); }catch(e){} paintFfs(); };
  ffsKeyIn.onchange = () => { const k = ffsKeyIn.value.trim();
    if(k && !/^[A-Za-z0-9]{16}$/.test(k)){ ffsNote = 'An FF Scouter key is 16 letters/numbers.'; return paintFfs(); }
    set('ffsKey', k); ffsReset(); if(ffsOn()) ffsKick(); paintFfs(); };
  ffsAgree.onchange = () => { set('ffsAgree', ffsAgree.checked); ffsRegBtn.disabled = !ffsAgree.checked; };
  p.querySelector('#twh-ffscheck').onclick = () => { ffsReset(); ffsKick(); };
  ffsRegBtn.onclick = () => { if(!ffsAgree.checked){ ffsNote = 'Tick the Data Policy box first.'; return paintFfs(); } ffsReset(); ffsKick(ffsRegister); };
  p.querySelector('#twh-ffsclr').onclick = () => { ffsCache = {}; set('ffsCache', {}); ffsNext = 0; try{ paint(); }catch(e){} paintFfs(); };
  // 0.2.55: Save only for API key + sheet link; shown only when they differ from stored
  const keyIn = p.querySelector('#twh-key'), sheetIn = p.querySelector('#twh-sheet'), saveBtn = p.querySelector('#twh-save'), savedLbl = p.querySelector('#twh-saved');
  const syncSave = () => { const dirty = keyIn.value.trim() !== apiKey || sheetIn.value.trim() !== sheetUrl || (!apiKey && !sheetUrl) || (!!sheetUrl && get('sheetCleared', false)) || !!keyBad || deniedJobs.size > 0; saveBtn.style.display = dirty ? '' : 'none'; if(dirty) savedLbl.style.display = 'none'; };
  keyIn.oninput = syncSave; sheetIn.oninput = syncSave; syncSave();
  saveBtn.onclick = () => {
    const k = keyIn.value.trim(), u = sheetIn.value.trim();
    if(k && !/^[A-Za-z0-9]{16}$/.test(k)){ state.note = 'An API key is 16 letters/numbers.'; return paintPanel(); }
    apiKey = k; sheetUrl = u; set('apiKey', k); set('sheetUrl', u); set('sheetCleared', false);
    keyBad = null; try{ GM_deleteValue('keyBad'); }catch(e){ set('keyBad', null); } deniedJobs.clear(); apiHold = 0; call.note = '';   // 0.2.69: re-saving the key resumes Torn calls
    try{ paint(); }catch(e){}
    state.myFaction = 0; state.warsAt = 0; state.membersAt = 0; state.note = 'Saved.'; schedule(); paintPanel();
    syncSave(); if(saveBtn.style.display === 'none'){ savedLbl.style.display = ''; setTimeout(() => { savedLbl.style.display = 'none'; }, 2000); }
  };
  // 0.2.35: two-click confirm buttons
  const twoClick = (btn, label, fn) => { let t = 0; btn.onclick = () => {
    if(!t){ btn.textContent = 'Sure?'; t = setTimeout(() => { t = 0; btn.textContent = label; }, 3000); return; }
    clearTimeout(t); t = 0; btn.textContent = label; fn(); }; };
  twoClick(p.querySelector('#twh-clrsheet'), 'Clear sheet', () => {
    sheet = null; try{ GM_deleteValue('sheetCache'); }catch(e){ set('sheetCache', null); } set('sheetCleared', true); syncSave();
    state.sheetNote = 'Sheet cleared. Press Save under Setup to load it again.'; paint(); paintPanel(); });
  twoClick(p.querySelector('#twh-rstmax'), 'Reset max points', () => {
    ['enemyTeamMax', 'ourTeamMax', 'playerMax', 'teamMax'].forEach(k => set(k, 0));
    ['emax', 'omax', 'pmax'].forEach(id => { p.querySelector('#twh-' + id).value = ''; });
    try{ applyCaps(); }catch(e){} state.note = 'Max points reset.'; paintPanel(); });
  // 0.2.58: delete everything this script stores
  p.querySelector('#twh-wipe').onclick = () => {
    if(!confirm('Delete ALL War Helper stored data and reset to defaults?\n\nThis wipes your API key, sheet URL, max points, alert/sound settings and volumes, custom sounds, banner position, call state, and view/sort settings.\n\nTorn\'s data and other scripts are NOT affected. The page will reload.')) return;
    const known = ['ffsOn','ffsKey','ffsAgree','ffsCache','ffsStatus','keyBad','apiKey','key','sheetUrl','sheetCache','sheetCleared','enemyTeamMax','ourTeamMax','playerMax','teamMax','customSounds','bannerPos','callState','view','sort','settings'];
    let keys = []; try{ keys = GM_listValues() || []; }catch(e){}
    new Set(keys.concat(known)).forEach(k => { try{ GM_deleteValue(k); }catch(e){} });
    sheet = null; state.sheetNote = ''; state.note = 'All stored data deleted. Reloading...'; try{ paintPanel(); }catch(e){}
    setTimeout(() => location.reload(), 400);
  };
}
function paintPanel(){
  const el = document.getElementById('twh-st'); if(!el) return;
  const n = Object.keys(state.members).length;
  el.innerHTML = (state.enemyName ? 'Enemy: <b>' + state.enemyName.replace(/</g, '&lt;') + '</b> (' + n + ' members' + (state.membersAt ? ', updated ' + Math.round((Date.now() - state.membersAt) / 1000) + 's ago' : '') + ')<br>' : '') +
    (state.sheetNote || (sheet ? Object.keys(sheet.players).length + ' players from sheet, synced ' + Math.round((Date.now() - sheet.ts) / 60000) + ' min ago' : '')) +
    (state.note ? '<br><span style="color:#f0b429">' + state.note.replace(/</g, '&lt;') + '</span>' : '') +
    // 0.2.69: key problems
    (keyBad ? '<br><span style="color:#ff6b6b;font-weight:bold">' + escH(keyBadText()) + '</span>' : '') +
    (!keyBad && deniedJobs.has('calls') ? '<br><span style="color:#ff6b6b">Faction calls stopped: your key\'s access level is too low (error 16). Save a Limited Access key to resume.</span>' : '') +
    (!keyBad && [...deniedJobs].some(n => n !== 'calls') ? '<br><span style="color:#ff6b6b">Some checks stopped: key access level too low (error 16). Save a Limited Access key to resume.</span>' : '') +
    (!keyBad && apiHold > Date.now() ? '<br><span style="color:#f0b429">' + escH(apiHoldWhy) + '</span>' : '');
  const sb = document.getElementById('twh-save'); if(sb && (keyBad || deniedJobs.size) && sb.style.display === 'none'){ sb.style.display = ''; const sl = document.getElementById('twh-saved'); if(sl) sl.style.display = 'none'; }   // 0.2.69: Save resumes after a key error
  const b = document.getElementById('twh-btn');
  if(b){ const bad = !!keyBad; if(b.classList.contains('twh-bad') !== bad){ b.classList.toggle('twh-bad', bad); b.style.boxShadow = bad ? '0 0 0 3px #e53935' : ''; b.title = bad ? 'Torn War Helper: API key problem - open settings' : 'Torn War Helper settings'; } }
  paintFfs();
}
function paintFfs(){
  const el = document.getElementById('twh-ffsst'); if(!el) return;
  const st = ffsSt, n = Object.keys(ffsCache).length, k = ffsKey();
  let h;
  if(ffsBusy) h = '<span style="color:#9aa6b2">Talking to FF Scouter\u2026</span>';
  else if(ffsBlocked()) h = '<span style="color:#ff6b6b">Stopped: ' + escH(st.blocked.msg) + '.</span> ' + (st.blocked.code === 6 ? 'Register at <a href="https://ffscouter.com/" target="_blank" rel="noopener">ffscouter.com</a> (or tick the box and press Register key), then press Check key.' : 'Fix it, then press Check key.');
  else if(st.checked && st.k === ffsTag(k) && st.registered) h = '<span style="color:#5cd65c">\u2713 Key registered</span>' + (st.premium ? ' \u00b7 Premium' + (st.premExp ? ' until ' + new Date(st.premExp * 1000).toLocaleDateString() : '') : ' \u00b7 Free (<a href="https://ffscouter.com/premium" target="_blank" rel="noopener">premium</a> gives better estimates)') + (st.policyUpdate ? ' \u00b7 <span style="color:#f0b429">FF Scouter has a new data policy - review it on their site</span>' : '');
  else h = ffsOn() ? '<span style="color:#9aa6b2">Key not checked yet (opens the war page to check, or press Check key).</span>' : '';
  if(!ffsOn()) h = 'Off.' + (h && !/not checked/.test(h) ? ' ' + h : '');
  else h += ' \u00b7 ' + n + ' players cached';
  if(ffsNote) h += '<br><span style="color:#f0b429">' + escH(ffsNote) + '</span>';
  if(el.dataset.h !== h){ el.innerHTML = h; el.dataset.h = h; }
}

// ---------- 0.2.6: Attack opens in a new tab (only changes the link target; never clicks for you) ----------
const ATK = 'a[href*="sid=attack"]';
function fixAttackLinks(){
  document.querySelectorAll(ATK).forEach(a => { atkModernize(a); if(a.target !== '_blank') a.target = '_blank'; if(a.rel !== 'noopener') a.rel = 'noopener'; });
}
// Torn's page may handle the click itself and navigate in the same tab; on YOUR click, open the link in a new tab instead.
document.addEventListener('click', e => {
  if(e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const a = e.target.closest && e.target.closest(ATK); if(!a || !a.closest('[data-twh-row], .faction-war, [class*="factionWar"], [class*="members-list"]')) return;
  atkModernize(a);   // 0.2.79
  e.preventDefault(); e.stopPropagation(); window.open(a.href, '_blank', 'noopener');
}, true);

// ---------- 0.2.78: Attack stays clickable while an enemy is in hospital (or any state where Torn greys it out) ----------
// Torn's war page turns the Attack link into a grey, non-clickable element (e.g. <span class="t-gray-9">Attack</span>) or a
// disabled link. For enemy rows we put a normal link to the attack page there instead. It is only a link: nothing is clicked
// or requested for you, and no extra requests are made. Torn's own nodes are hidden / re-enabled, never removed, so React can
// still update them. Re-applied on every paint, tick and DOM change.
const ATK_HREF = id => 'https://www.torn.com/page.php?sid=attack&user2ID=' + id;   // 0.2.79: loader.php attack endpoint is retired
const ATK_OLD = /(^|\/)loader\.php\?(?=[^#]*\bsid=attack\b)/i;
// 0.2.79: an old loader.php attack link (Torn's or ours from 0.2.78) is pointed at page.php, keeping its user2ID
function atkModernize(a){
  const h = a.getAttribute('href') || ''; if(!ATK_OLD.test(h)) return;
  const m = h.match(/[?&]user2ID=(\d+)/); if(!m) return;
  a.setAttribute('href', ATK_HREF(m[1]));
}
const atkCls = el => (el.getAttribute('class') || '');
function atkGreyed(el){
  if(el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return true;
  if(el.tagName === 'A'){ const h = el.getAttribute('href'); if(h == null || h === '' || h === '#') return true; }
  if(/(^|[\s_-])(disabled|t-gray-\d+)([\s_-]|$)/i.test(atkCls(el))) return true;
  try{ const cs = getComputedStyle(el); if(cs.pointerEvents === 'none') return true; }catch(e){}
  return false;
}
function atkCellOf(row){
  let cell = row.querySelector('[data-twh-cell="attack"]'); if(cell) return cell;
  cell = [...row.querySelectorAll('div,span,td')].find(k => /(^|\s)attack(___|\s|$)/i.test(atkCls(k))); if(cell) return cell;
  const leaf = [...row.querySelectorAll('a,span,button,div')].find(k => k.children.length === 0 && /^attack$/i.test(k.textContent.trim()) && !k.closest('.twh-col'));
  return leaf ? (leaf.parentElement && leaf.parentElement !== row ? leaf.parentElement : leaf) : null;
}
function atkRestore(row){
  row.querySelectorAll('a.twh-atk').forEach(a => a.remove());
  row.querySelectorAll('.twh-atk-off,.twh-atk-txt').forEach(e => e.classList.remove('twh-atk-off', 'twh-atk-txt'));
  row.querySelectorAll('a.twh-atk-on').forEach(a => { a.classList.remove('twh-atk-on');
    if(a.dataset.twhAtkHref != null){ if(a.dataset.twhAtkHref) a.setAttribute('href', a.dataset.twhAtkHref); else a.removeAttribute('href'); delete a.dataset.twhAtkHref; } });
}
function fixGreyAttacks(){
  if(!onWarPage()){ document.querySelectorAll('a.twh-atk').forEach(a => a.remove()); return; }
  const rows = [...document.querySelectorAll('[data-twh-row="enemy"][data-twh-id]')];
  // copy the look of a normal (working) Torn Attack link
  let sample = null;
  for(const r of rows){ const a = r.querySelector('a[href*="sid=attack"]:not(.twh-atk):not(.twh-atk-on)'); if(a && !atkGreyed(a)){ sample = a; break; } }
  if(sample){ const col = getComputedStyle(sample).color; if(col && document.documentElement.style.getPropertyValue('--twh-atkc') !== col) document.documentElement.style.setProperty('--twh-atkc', col); }
  rows.forEach(row => {
    const id = +row.dataset.twhId; if(!id) return;
    const cell = atkCellOf(row); if(!cell) return;
    const links = [...cell.querySelectorAll('a')].filter(a => !a.classList.contains('twh-atk') && (/sid=attack/.test(a.getAttribute('href') || '') || /^attack$/i.test(a.textContent.trim()) || /attack/i.test(atkCls(a))));
    const live = links.find(a => !atkGreyed(a) && /sid=attack/.test(a.getAttribute('href') || ''));
    if(live){   // Torn shows a normal Attack link again: undo our changes
      atkModernize(live);   // 0.2.79
      if(cell.querySelector('a.twh-atk') || cell.querySelector('.twh-atk-off') || cell.querySelector('a.twh-atk-on') || row.querySelector('a.twh-atk')) atkRestore(row);
      return;
    }
    const greyLink = links.find(atkGreyed);
    if(greyLink){   // Torn kept an <a> but disabled it: re-enable it in place
      cell.querySelectorAll('a.twh-atk').forEach(a => a.remove());
      atkModernize(greyLink);
      if(!/page\.php\?sid=attack&user2ID=\d+/.test(greyLink.getAttribute('href') || '')){   // 0.2.79: only page.php counts as a valid attack link
        if(greyLink.dataset.twhAtkHref == null) greyLink.dataset.twhAtkHref = greyLink.getAttribute('href') || '';
        greyLink.setAttribute('href', ATK_HREF(id));
      }
      if(!greyLink.classList.contains('twh-atk-on')) greyLink.classList.add('twh-atk-on');
      if(greyLink.target !== '_blank') greyLink.target = '_blank'; if(greyLink.rel !== 'noopener') greyLink.rel = 'noopener';
      return;
    }
    // Torn replaced the link with a grey non-link (span / button / plain text)
    let ours = cell.querySelector('a.twh-atk');
    let grey = [...cell.querySelectorAll('span,button,div,a')].filter(e => !e.classList.contains('twh-atk') && !e.querySelector('a.twh-atk') && /^attack$/i.test(e.textContent.trim()) && !e.querySelector('span,button,div,a'));
    if(!grey.length && cell !== row && /^attack$/i.test(cell.textContent.trim()) && !cell.querySelector('a:not(.twh-atk)')) grey = [cell];   // the cell itself is the grey "Attack" text
    if(!grey.length){
      if(ours || cell.querySelector('.twh-atk-off')) atkRestore(row);
      return;
    }
    // hide Torn's grey element; if that element is the cell, hide only its text (our link goes inside it)
    grey.forEach(e => { const c = e === cell && !cell.parentElement.matches('[data-twh-cell="attack"]') ? 'twh-atk-txt' : 'twh-atk-off'; if(!e.classList.contains(c)) e.classList.add(c); });
    if(!ours){
      ours = document.createElement('a'); ours.className = (sample ? atkCls(sample) + ' ' : '') + 'twh-atk';
      ours.textContent = 'Attack'; ours.title = 'Open the attack page (Torn War Helper keeps Attack clickable while they are in hospital)';
      if(grey[0] === cell) cell.appendChild(ours);
      else if(grey[0].tagName === 'A' || grey[0].tagName === 'BUTTON') grey[0].insertAdjacentElement('afterend', ours);
      else grey[0].parentElement.appendChild(ours);
    } else if(sample && atkCls(ours) !== atkCls(sample) + ' twh-atk') ours.className = atkCls(sample) + ' twh-atk';
    const href = ATK_HREF(id); if(ours.getAttribute('href') !== href) ours.setAttribute('href', href);
    if(ours.target !== '_blank') ours.target = '_blank'; if(ours.rel !== 'noopener') ours.rel = 'noopener';
  });
}

// ---------- 0.2.7: player names open in a new tab, and clicking a player (or their Attack) refreshes them via the API ----------
const PROF = 'a[href*="profiles.php?XID="]';
const inWar = a => !!a.closest('[data-twh-row], .faction-war, [class*="factionWar"], [class*="members-list"]');
function fixProfileLinks(){
  document.querySelectorAll(PROF).forEach(a => { if(!inWar(a)) return; if(a.target !== '_blank') a.target = '_blank'; if(a.rel !== 'noopener') a.rel = 'noopener'; });
}
async function refreshPlayer(id){
  const j = await api('/user/' + id + '/basic?striptags=true');
  const u = j.profile || j.basic || j, st = u.status || {};
  const s = {state: st.state || '', desc: st.description || '', details: st.details || '', until: +st.until || 0};
  const la = u.last_action || j.last_action; if(la) s.la = {ts: +la.timestamp || 0, rel: la.relative || '', st: la.status || ''};
  if(state.members[id]) Object.assign(state.members[id], s, u.level ? {level: u.level} : {}, u.name ? {name: u.name} : {});
  document.querySelectorAll('[data-twh-id="' + id + '"]').forEach(row => {
    const el = statusEl(row); if(el && s.state){ const w = s.state === 'Hospital' ? 'Hospital' : s.state; if(el.textContent.trim() !== w) el.textContent = w; el.title = s.desc; }
  });
  paint(); if(sortSt) applySort();
}
function playerIdOf(a){ const m = a.href.match(/XID=(\d+)/) || a.href.match(/user2ID=(\d+)/); return m ? +m[1] : 0; }
document.addEventListener('click', e => {
  if(e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const a = e.target.closest && e.target.closest(PROF); if(!a || !inWar(a)) return;
  e.preventDefault(); e.stopPropagation(); window.open(a.href, '_blank', 'noopener');
}, true);
// refresh on any click that opens the player (plain, Ctrl or middle) - API only, never clicks anything
const lastRefresh = {};   // one refresh per player per 3s, so a name click + Attack click = one call
function onPlayerOpen(e){
  if(e.type === 'auxclick' && e.button !== 1) return;
  const a = e.target.closest && e.target.closest(PROF + ',' + ATK); if(!a || !inWar(a) || !keyOk()) return;
  const id = playerIdOf(a); if(!id || Date.now() - (lastRefresh[id] || 0) < 3000) return; lastRefresh[id] = Date.now();
  enqueueFirst('p' + id, () => refreshPlayer(id));
}
document.addEventListener('click', onPlayerOpen, true);
// 0.2.23: plain click anywhere on an enemy row (not a link) refreshes that player, no navigation
document.addEventListener('click', e => {
  if(e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || !keyOk()) return;
  if(e.target.closest && e.target.closest('a,button,input,select,#twh-panel')) return;
  const row = e.target.closest && e.target.closest('[data-twh-row="enemy"][data-twh-id]'); if(!row) return;
  const id = +row.dataset.twhId; if(!id || Date.now() - (lastRefresh[id] || 0) < 3000) return; lastRefresh[id] = Date.now();
  row.classList.add('twh-flash'); setTimeout(() => row.classList.remove('twh-flash'), 400);
  enqueueFirst('p' + id, () => refreshPlayer(id));
}, false);
document.addEventListener('auxclick', onPlayerOpen, true);

// ---------- start ----------
let pending = false;
const ours = n => n.nodeType === 1 ? n.closest && n.closest('.twh-tag,.twh-cd,.twh-col,#twh-panel,#twh-call,.twh-term,a.twh-atk') : n.parentElement && n.parentElement.closest('.twh-tag,.twh-cd,.twh-col,#twh-panel,#twh-call,.twh-term');
const mo = new MutationObserver(list => { if(pending || list.every(m => ours(m.target))) return; pending = true; requestAnimationFrame(() => { pending = false; paint(); fixAttackLinks(); fixProfileLinks(); fixGreyAttacks(); }); });
function start(){
  document.addEventListener('visibilitychange', syncTabState);
  window.addEventListener('focus', syncTabState);
  window.addEventListener('blur', syncTabState);
  syncTabState();
  try{ ui(); }catch(e){ console.error('[TWH] ui failed', e); }
  mo.observe(document.body, {childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'href', 'disabled', 'aria-disabled', 'style']});   // 0.2.78: also see Torn greying / restoring Attack
  setInterval(tick, 1000);
  setInterval(schedule, 2000);
  setInterval(scheduleCalls, 250); setInterval(paintCall, 1000); setInterval(checkTimerAlerts, 1000); setInterval(scheduleMe, 2000); setInterval(ffsSchedule, 2000);
  chatMo.observe(document.body, {childList: true, subtree: true, characterData: false});
  chatNoteRoots(); setInterval(() => { if(chatNoteRoots()) return; if(Date.now() < chatQuietUntil) chatBaseline(); }, 1000);   // 0.2.80
  window.addEventListener('hashchange', () => { schedule(); paint(); });
  schedule(); paint(); fixAttackLinks(); fixProfileLinks(); fixGreyAttacks();
}
// Show the gear as early as possible, even if the body isn't ready yet
function boot(){
  if(!document.body){ return setTimeout(boot, 50); }
  try{ start(); console.log('[TWH] Torn War Helper ' + twhVer() + ' running on', location.href); }
  catch(e){ console.error('[TWH] start failed', e); try{ ui(); }catch(_){} }
}
boot();
})();

import fs from 'node:fs';
import path from 'node:path';

// ---------- Configuration (variables d'environnement optionnelles) ----------
const BASE = (process.env.FORUM_URL || 'https://forum.esca-team.fr').replace(/\/$/, '');
const MAX_ID = Number(process.env.MAX_ID || 600);
const CONTACT = process.env.CONTACT_EMAIL || 'contact@example.org';
const COOKIE = process.env.FORUM_COOKIE || '';
const COUNTRY = process.env.GEO_COUNTRYCODES || ''; // ex: "fr" ou "fr,be,ch" (vide = monde entier)
const UA = `ESCA-GlobeBot/1.0 (+${BASE}; ${CONTACT})`;
const CONCURRENCY = 10;
const RETRIES = 3;
const TIMEOUT_MS = 15000;
const RETRY_NOTFOUND_MS = 7 * 24 * 3600 * 1000;
const F_STATE = 'data/state.json';
const F_CACHE = 'data/geocache.json';
const F_OUT = 'public/members.json';
const EMPTY = new Set(['', 'aucun', 'aucune', '-', '--', 'n/a', 'na', '?', '??',
  'non renseigné', 'non renseignée', 'non renseigne', 'non renseignee']);

// Polygone approximatif de la France métropolitaine [lng, lat]
const FRANCE = [[2.5,51.05],[4.2,49.95],[5.8,49.5],[8.2,49.0],[7.6,47.6],[6.1,46.4],[7.0,45.9],
  [7.0,44.3],[7.5,43.8],[6.5,43.1],[3.1,43.0],[3.1,42.45],[1.7,42.5],[-1.8,43.4],[-1.2,44.7],
  [-1.15,45.6],[-1.5,46.2],[-2.3,47.2],[-4.5,47.8],[-4.7,48.5],[-3.0,48.85],[-1.6,48.65],
  [-1.5,49.7],[0.2,49.7],[1.6,50.2]];

// ---------- Utilitaires ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
function fail(msg) { console.error(`::error::${msg}`); process.exit(1); }
function readJson(f, def) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return def; } }
function writeFile(f, content) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); }
const round4 = x => Math.round(x * 1e4) / 1e4;

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function inPolygon(lng, lat, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function randomInFrance(id) {
  const rnd = mulberry32((id * 2654435761) >>> 0);
  for (let i = 0; i < 2000; i++) {
    const lng = -4.8 + rnd() * 13.0, lat = 42.4 + rnd() * 8.7;
    if (inPolygon(lng, lat, FRANCE)) return [lat, lng];
  }
  return [46.6, 2.4];
}
const GOLDEN = Math.PI * (3 - Math.sqrt(5));
function spiral(lat, lng, rank) {
  if (rank === 0) return [lat, lng];
  const r = 0.056 * Math.sqrt(rank), a = rank * GOLDEN;
  const k = Math.max(0.2, Math.cos(lat * Math.PI / 180));
  return [lat + r * Math.sin(a), lng + (r * Math.cos(a)) / k];
}

// ---------- Extraction ----------
function decodeEntities(s) {
  return s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&amp;/g, '&');
}
const clean = s => decodeEntities(s.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

function parseProfile(html) {
  // Pseudo : titre "Profil de …", sinon .profile-username / h1 (si la page ressemble à un profil)
  let pseudo = '';
  const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (t) { const k = clean(t[1]).match(/Profil de\s+(.+)$/i); if (k) pseudo = k[1].trim(); }
  if (!pseudo && /Localisation/i.test(html)) {
    const m = html.match(/class="[^"]*profile-username[^"]*"[^>]*>([\s\S]*?)<\//i) || html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (m) pseudo = clean(m[1]);
  }
  // Localisation : regex rapide, puis repli par lecture du texte
  let loc = '';
  const m = html.match(/<dt[^>]*>\s*(?:<[^>]+>\s*)*Localisation[^<]*(?:<[^>]+>\s*)*<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/i);
  if (m) loc = clean(m[1]);
  else {
    const lines = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, '\n')
      .split('\n').map(l => decodeEntities(l).replace(/\s+/g, ' ').trim()).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      const mm = lines[i].match(/^Localisation\s*\*?\s*:?\s*(.*)$/i);
      if (mm) { loc = mm[1] || lines[i + 1] || ''; break; }
    }
  }
  loc = loc.replace(/\s+/g, ' ').trim();
  if (EMPTY.has(loc.toLowerCase())) loc = '';
  return { pseudo, loc };
}

async function fetchProfile(id) {
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const res = await fetch(`${BASE}/u${id}`, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'fr', ...(COOKIE ? { Cookie: COOKIE } : {}) },
        signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow',
      });
      if ([403, 404, 410].includes(res.status)) return { s: 'gone' };
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const buf = await res.arrayBuffer();
      let cs = ((res.headers.get('content-type') || '').match(/charset=([^;]+)/i) || [])[1];
      if (!cs) cs = (Buffer.from(buf).toString('latin1', 0, 3000).match(/charset=["']?([\w-]+)/i) || [])[1] || 'utf-8';
      let html;
      try { html = new TextDecoder(cs.trim()).decode(buf); } catch { html = new TextDecoder('utf-8').decode(buf); }
      const { pseudo, loc } = parseProfile(html);
      if (!pseudo) return { s: 'gone' };
      return { s: 'ok', p: pseudo, l: loc };
    } catch (e) {
      if (attempt === RETRIES) return { s: 'error', e: String(e.message || e) };
      await sleep(1000 * attempt);
    }
  }
}

// ---------- Géocodage Nominatim ----------
const normKey = s => s.toLowerCase().replace(/\s+/g, ' ').trim();
async function geocode(q) {
  const params = { q, format: 'jsonv2', limit: '1', 'accept-language': 'fr' };
  if (COUNTRY) params.countrycodes = COUNTRY;
  const res = await fetch('https://nominatim.openstreetmap.org/search?' + new URLSearchParams(params), {
    headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const j = await res.json();
  return j[0] ? { lat: Number(j[0].lat), lng: Number(j[0].lon) } : null;
}

// ---------- Programme principal ----------
async function main() {
  const state = readJson(F_STATE, {});
  const ids = Array.from({ length: MAX_ID }, (_, i) => i + 1);
  const results = new Map();
  let idx = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (idx < ids.length) { const id = ids[idx++]; results.set(id, await fetchProfile(id)); }
  }));

  let ok = 0, gone = 0, err = 0;
  const next = {};
  for (const id of ids) {
    const r = results.get(id);
    if (r.s === 'ok') { next[id] = { p: r.p, l: r.l }; ok++; }
    else if (r.s === 'gone') gone++;
    else { err++; if (state[id]) next[id] = state[id]; }
  }
  console.log(`Profils : ${ok} ok, ${gone} absents/supprimés, ${err} erreurs réseau`);
  if (err / MAX_ID > 0.5) fail(`Plus de 50 % d'erreurs réseau (${err}/${MAX_ID}) : fichier conservé tel quel.`);
  const nOld = Object.keys(state).length, nNew = Object.keys(next).length;
  if (nNew === 0) fail('Aucun profil lisible. Le forum bloque-t-il les requêtes, ou faut-il un cookie (secret FORUM_COOKIE) ?');
  if (nOld >= 10 && nNew < nOld * 0.5) fail(`Baisse suspecte (${nOld} → ${nNew} membres) : fichier conservé tel quel.`);

  // Géocodage avec cache persistant
  const cache = readJson(F_CACHE, {});
  const now = Date.now();
  const toGeocode = new Map();
  for (const m of Object.values(next)) {
    if (!m.l) continue;
    const k = normKey(m.l), c = cache[k];
    if (!c || (c.nf && now - c.t > RETRY_NOTFOUND_MS)) if (!toGeocode.has(k)) toGeocode.set(k, m.l);
  }
  console.log(`Lieux à géocoder : ${toGeocode.size}`);
  let first = true;
  for (const [k, q] of toGeocode) {
    if (!first) await sleep(1100);
    first = false;
    try {
      const g = await geocode(q);
      cache[k] = g ? { lat: g.lat, lng: g.lng, t: now } : { nf: 1, t: now };
      if (!g) console.log(`::warning::Lieu introuvable : ${q}`);
    } catch (e) { console.log(`::warning::Géocodage impossible pour "${q}" (${e.message}) : nouvel essai au prochain passage`); }
  }

  // Construction des membres (dispersion en spirale par lieu)
  const sortedIds = Object.keys(next).map(Number).sort((a, b) => a - b);
  const rankByKey = new Map();
  const members = sortedIds.map(id => {
    const { p, l } = next[id];
    const c = l ? cache[normKey(l)] : null;
    if (c && !c.nf) {
      const k = normKey(l), rank = rankByKey.get(k) || 0;
      rankByKey.set(k, rank + 1);
      const [lat, lng] = spiral(c.lat, c.lng, rank);
      return [id, p, round4(lat), round4(lng), l];
    }
    const [lat, lng] = randomInFrance(id);
    return [id, p, round4(lat), round4(lng), ''];
  });

  const prev = readJson(F_OUT, null);
  const same = prev && JSON.stringify(prev.members) === JSON.stringify(members);
  const out = { updated: same ? prev.updated : new Date().toISOString(), count: members.length, members };
  writeFile(F_OUT, JSON.stringify(out));
  writeFile(F_STATE, JSON.stringify(next));
  writeFile(F_CACHE, JSON.stringify(cache));
  console.log(same ? 'Aucun changement.' : `members.json mis à jour (${members.length} membres).`);
}
main().catch(e => fail(String(e && e.stack || e)));

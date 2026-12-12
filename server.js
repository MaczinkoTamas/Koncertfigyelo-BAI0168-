/*
 * Koncertfigyelő API
 *
 * Futtatás:  node server.js   (Node 18+)
 * Megnyitás: http://localhost:3000
 *
 * Fő forrás: jegy.hu (Interticket) – a programoldalakon minden előadás
 * pontos dátummal/időponttal és KÖZVETLEN jegyvásárlási linkkel szerepel.
 * Kiegészítő forrás: néhány klub saját oldala (schema.org JSON-LD adatokból).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const BASE = 'https://www.jegy.hu';
const CACHE_FILE = path.join(__dirname, 'concerts-cache.json');
const REFRESH_MS = 1000 * 60 * 30;   // 30 percenként frissít a háttérben
const MAX_PROGRAMS = 3000;           // biztonsági korlát a bejárásra
const CONCURRENCY = 5;               // egyszerre ennyi oldalt kérünk le (udvariasan)

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'hu-HU,hu;q=0.9,en-US;q=0.8,en;q=0.7'
};

const state = { concerts: [], updatedAt: 0, updating: false, progress: '' };

/* ---------- segédfüggvények ---------- */

const sleep = ms => new Promise(r => setTimeout(r, ms));

function cleanText(str) {
  return String(str || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&(?:apos|#0?39|rsquo);/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/\s+/g, ' ')
    .trim();
}

function norm(s) {
  return String(s || '').toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
}

// Stabil, számszerű azonosító (a kedvencek ettől maradnak meg frissítés után is)
function hid(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return 1e9 + (h % 1e9);
}

async function fetchText(url, tries = 2) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20000), redirect: 'follow' });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) {
      if (i === tries - 1) { console.error('Lekérési hiba:', url, e.message); return null; }
      await sleep(800 * (i + 1));
    }
  }
  return null;
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) { const it = items[i++]; await fn(it); }
  }));
}

function meta(html, name) {
  const a = html.match(new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*content=["']([^"']*)["']`, 'i'));
  if (a) return cleanText(a[1]);
  const b = html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["']${name}["']`, 'i'));
  return b ? cleanText(b[1]) : '';
}

/* ---------- időpontok (Europe/Budapest, nyári/téli időszámítással) ---------- */

const MONTH = { jan: 0, feb: 1, 'már': 2, mar: 2, 'ápr': 3, apr: 3, 'máj': 4, maj: 4, 'jún': 5, jun: 5, 'júl': 6, jul: 6, aug: 7, sze: 8, okt: 9, nov: 10, dec: 11 };

function lastSunday(y, m) { const d = new Date(Date.UTC(y, m + 1, 0)); return d.getUTCDate() - d.getUTCDay(); }

function budapestISO(y, mo, d, h, mi) {
  const dstStart = Date.UTC(y, 2, lastSunday(y, 2), 1);
  const dstEnd = Date.UTC(y, 9, lastSunday(y, 9), 1);
  const asSummer = Date.UTC(y, mo, d, h, mi) - 2 * 3600e3;
  const off = (asSummer >= dstStart && asSummer < dstEnd) ? 2 : 1;
  return new Date(Date.UTC(y, mo, d, h - off, mi)).toISOString();
}

// "2026. Nov 11. szerda, 20:00"  vagy  "2026.11.11. 20:00"
const RE_TXT = /(20\d\d)\.\s*([A-Za-zÁÉÍÓÖŐÚÜŰáéíóöőúüű]{3,10})\.?\s*(\d{1,2})\.?[^\d]{0,30}?(\d{1,2}):(\d{2})/g;
const RE_NUM = /(20\d\d)[.\-\/]\s*(\d{1,2})[.\-\/]\s*(\d{1,2})\.?[^\d]{0,30}?(\d{1,2}):(\d{2})/g;

function findDates(text) {
  const out = [];
  for (const m of text.matchAll(RE_TXT)) {
    const mo = MONTH[m[2].toLowerCase().slice(0, 3)];
    if (mo !== undefined) out.push({ idx: m.index, raw: m[0], iso: budapestISO(+m[1], mo, +m[3], +m[4], +m[5]) });
  }
  for (const m of text.matchAll(RE_NUM)) {
    if (+m[2] >= 1 && +m[2] <= 12) out.push({ idx: m.index, raw: m[0], iso: budapestISO(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) });
  }
  return out.sort((a, b) => a.idx - b.idx);
}

/* ---------- műfaj ---------- */

function detectGenre(text) {
  const t = (text || '').toLowerCase();
  if (/klasszik|szimfon|opera|zongora|vonós|filharmon|komolyzene|hangverseny|requiem|orgona|kamara|oratórium|balett/.test(t)) return 'Klasszikus';
  if (/népzene|táncház|világzene|csángó|balkán|\bfolk\b|\bworld\b/.test(t)) return 'Népzene';
  if (/\brock\b|metal|punk|indie|alter|gitár|grunge|hardcore/.test(t)) return 'Rock';
  if (/jazz|blues|swing|funk|soul/.test(t)) return 'Jazz';
  if (/techno|house|\bdj\b|electro|elektro|rave|trance|\bclub\b|party/.test(t)) return 'Elektronikus';
  if (/\brap\b|hip-?hop|trap|r&b|freestyle/.test(t)) return 'Hiphop';
  return 'Pop';
}

/* ---------- 1. FŐ FORRÁS: jegy.hu ---------- */

function toBase(href) {
  if (!href) return null;
  href = href.replace(/&amp;/g, '&').split('#')[0];
  if (href.startsWith('/')) return BASE + href;
  const m = href.match(/^https?:\/\/[a-z0-9.\-]*jegy\.hu(\/.*)?$/i);
  return m ? BASE + (m[1] || '/') : null;
}

function extractPrograms(html) {
  const out = new Set();
  const re = /href=["']((?:https?:\/\/[a-z0-9.\-]*jegy\.hu)?\/program\/[a-z0-9\-]+-\d+)(?:\/?\?[^"']*)?["']/gi;
  let m;
  while ((m = re.exec(html))) { const u = toBase(m[1]); if (u) out.add(u); }
  return [...out];
}

function extractListLinks(html) {
  const out = new Set();
  const re = /href=["']([^"']*\/event\/category\/[a-z0-9\-]*(?:koncert-zene|fesztival)[a-z0-9\-\/]*)["']/gi;
  let m;
  while ((m = re.exec(html))) { const u = toBase(m[1]); if (u && !u.includes('?')) out.add(u.replace(/\/$/, '')); }
  return [...out];
}

// "MVM Dome 1143 Budapest, Stefánia út 2." -> {venue, city}
function splitVenueText(txt) {
  txt = cleanText(txt);
  if (!txt) return null;
  const a = txt.match(/^(.*?)\s*,?\s*(\d{4})\s+([^,]+?)\s*,/);
  if (a && a[1]) return { venue: a[1].trim(), city: a[3].trim() };
  const b = txt.match(/^(.*?)\s*,?\s*(\d{4})\s+(\S[^,]*)$/);
  if (b && b[1]) return { venue: b[1].trim(), city: b[3].trim() };
  return { venue: txt, city: '' };
}

// Ismert nagy helyszínek városa, ha az oldalon nincs cím
const KNOWN_CITY = { 'mvm dome': 'Budapest', 'papp lászló budapest sportaréna': 'Budapest', 'müpa': 'Budapest', 'müpa budapest': 'Budapest', 'a38 hajó': 'Budapest', 'budapest park': 'Budapest', 'barba negra': 'Budapest', 'akvárium klub': 'Budapest', 'zeneakadémia': 'Budapest', 'erkel színház': 'Budapest', 'budapest kongresszusi központ': 'Budapest', 'pesti vigadó': 'Budapest', 'debreceni főnix csarnok': 'Debrecen', 'főnix csarnok': 'Debrecen', 'szegedi dóm': 'Szeged', 'miskolci játékszín': 'Miskolc' };

// Sablon-maradékok (%VenueName%, {{city}}, ${x}, undefined ...) nem lehetnek helyszínek
const bad = v => !v || /%[A-Za-z_]+%|\{\{|\}\}|\$\{|\bundefined\b|\bnull\b|<|>/i.test(v);

function programVenue(html, kw, desc) {
  let venue = '', city = '', venueUrl = '';
  const take = (v, c) => { if (!venue && !bad(v) && v.length >= 2 && v.length <= 90) { venue = v.trim(); city = bad(c) ? '' : (c || '').trim(); } };

  // 1) schema.org JSON-LD a programoldalon
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const j = JSON.parse(m[1].trim());
      const loc = [].concat((Array.isArray(j) ? j[0] : j)?.location || [])[0];
      if (loc?.name) take(cleanText(loc.name), cleanText(loc.address?.addressLocality || ''));
    } catch (e) {}
  }
  // 2) /venue/ linkek (csak a program saját része, az "Ajánló" előtt); az első ÉRVÉNYES nyer
  if (!venue) {
    for (const vm of html.matchAll(/<a[^>]+href=["'][^"']*\/venue\/[^"']+["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      const r = splitVenueText(vm[1]);
      if (r) { take(r.venue, r.city); if (venue) venueUrl = toBase((vm[0].match(/href=["']([^"']+)/) || [])[1]) || ''; }
      if (venue) break;
    }
  }
  // 3) kulcsszavak: "<Helyszín> Jegyek"
  if (!venue && kw) {
    const k = kw.split(',').map(x => x.trim()).find(x => /\sJegyek$/i.test(x));
    if (k) take(k.replace(/\s+Jegyek$/i, ''), '');
  }
  // 4) ismert helyszín neve a leírásban ("az MVM Dome-ban ...")
  if (!venue && desc) {
    const low = desc.toLowerCase();
    for (const key of Object.keys(KNOWN_CITY)) {
      const i = low.indexOf(key);
      if (i >= 0) { const v = desc.slice(i, i + key.length); take(v.charAt(0).toUpperCase() + v.slice(1), KNOWN_CITY[key]); break; }
    }
  }
  if (venue && !city) city = KNOWN_CITY[venue.toLowerCase()] || '';
  return { venue, city, venueUrl };
}

function sane(e) {
  const o = { ...e };
  const junk = v => bad(v) || /^magyarország$/i.test(String(v || '').trim());
  if (junk(o.city)) o.city = '';
  if (junk(o.venue)) o.venue = '';
  return o;
}

// Egy előadás sorában a dátum után álló helyszín (turnéknál), ha van
function rowVenue(tail) {
  let t = (tail || '').replace(/Jegyvásárlás|Jegyet veszek|Részletek|Elfogyott|Tovább|Jegy/gi, ' ').replace(/\s+/g, ' ').trim();
  t = t.replace(/^[\s,|–\-]+|[\s,|–\-]+$/g, '');
  if (t.length < 3 || t.length > 90 || !/[A-Za-zÁÉÍÓÖŐÚÜŰáéíóöőúüű]{3}/.test(t)) return null;
  if (/^(szerda|csütörtök|péntek|szombat|vasárnap|hétfő|kedd)$/i.test(t)) return null;
  if (bad(t)) return null;
  const r = splitVenueText(t);
  if (r && r.city && !bad(r.venue) && !bad(r.city)) return r;
  const parts = t.split(/\s*[,|–]\s*/);
  if (parts.length >= 2 && !parts.some(bad)) return { venue: parts.slice(0, -1).join(', '), city: parts[parts.length - 1] };
  return { venue: t, city: KNOWN_CITY[t.toLowerCase()] || '' };
}

const CITIES = ['Budapest', 'Debrecen', 'Szeged', 'Miskolc', 'Pécs', 'Győr', 'Nyíregyháza', 'Kecskemét', 'Székesfehérvár', 'Szombathely', 'Szolnok', 'Tatabánya', 'Kaposvár', 'Veszprém', 'Békéscsaba', 'Zalaegerszeg', 'Sopron', 'Eger', 'Nagykanizsa', 'Dunaújváros', 'Hódmezővásárhely', 'Siófok', 'Esztergom', 'Keszthely', 'Szentendre', 'Gödöllő', 'Mosonmagyaróvár', 'Szekszárd', 'Gyöngyös', 'Hajdúszoboszló', 'Balatonfüred', 'Mátészalka', 'Kiskunfélegyháza', 'Cegléd', 'Salgótarján', 'Orosháza', 'Szentes', 'Makó', 'Paks', 'Gyál'];
const CITY_RE = new RegExp('(?<![A-Za-zÀ-ž])(' + CITIES.slice().sort((a, b) => b.length - a.length).join('|') + ')', 'i');
function guessCity(t) {
  const m = String(t || '').match(CITY_RE);
  return m ? CITIES.find(c => c.toLowerCase() === m[1].toLowerCase()) : '';
}

// A helyszín saját oldala (jegy.hu/venue/...) tartalmazza a címet: "1143 Budapest, Stefánia út 2."
const venueCache = new Map();
function venueInfo(url) {
  if (!url) return Promise.resolve(null);
  if (!venueCache.has(url)) {
    venueCache.set(url, (async () => {
      const html = await fetchText(url);
      if (!html) return null;
      const body = cleanText(html.replace(/<(script|style|template|noscript)[\s\S]*?<\/\1>/gi, ' '));
      const name = meta(html, 'og:title').replace(/^\s*Jegy\.hu\s*-\s*/i, '');
      const m = body.match(/\b[1-9]\d{3}\s+([A-ZÁÉÍÓÖŐÚÜŰ][A-Za-zÁ-űá-ű.\- ]{1,35}?)\s*,/);
      let city = m ? m[1].trim().replace(/\s+[IVX]+\.?(\s*ker.*)?$/i, '') : '';
      if (bad(city)) city = '';
      return { venue: bad(name) ? '' : name, city };
    })());
  }
  return venueCache.get(url);
}

async function fillPlace(e, venueUrl, guess) {
  if (!e.city || !e.venue) {
    const info = await venueInfo(venueUrl);
    if (info) {
      if (!e.city && info.city) e.city = info.city;
      if (!e.venue && info.venue) e.venue = info.venue;
    }
  }
  if (!e.city) e.city = KNOWN_CITY[(e.venue || '').toLowerCase()] || guessCity(e.venue) || guessCity(guess) || '';
  return e;
}

function parseProgram(html, url) {
  const empty = { evs: [], related: [] };
  const kw = meta(html, 'keywords');
  if (kw && !/Koncert, zene|Fesztivál/i.test(kw)) return empty;   // színház, sport stb. kimarad

  const name = meta(html, 'og:title').replace(/^\s*Jegy\.hu\s*-\s*/i, '') ||
    cleanText((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1]);
  if (!name) return empty;
  const desc = meta(html, 'og:description') || meta(html, 'description');

  // Helyszín + város: alapértelmezés a programoldalról, több tartaléklépéssel
  const stripped = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(template|style|noscript)[\s\S]*?<\/\1>/gi, '')
    .replace(/<script(?![^>]*ld\+json)[\s\S]*?<\/script>/gi, '');
  const firstEv = Math.max(0, stripped.search(/\/program\/[a-z0-9\-]+-\d+\/\d+/));
  const cut = stripped.indexOf('Ajánló', firstEv);
  const head = cut > 0 ? stripped.slice(0, cut) : stripped;
  let { venue, city, venueUrl } = programVenue(head, kw, desc);

  const firstSentence = (desc.split(/(?<=[.!?])\s/)[0] || '').slice(0, 90);
  const genre = detectGenre(name + ' ' + desc + ' ' + kw);

  // Minden előadás-link: /program/<slug>-<programId>/<eloadasId>
  const evRe = /href=["'](?:https?:\/\/[a-z0-9.\-]*jegy\.hu)?(\/program\/[a-z0-9\-]+-\d+\/(\d+))[^"']*["']/gi;
  const links = [];
  let m;
  while ((m = evRe.exec(html))) links.push({ path: m[1], id: +m[2], idx: m.index, end: m.index + m[0].length });

  const evs = [], seenId = new Set();
  const now = Date.now();
  links.forEach((l, i) => {
    if (seenId.has(l.id)) return;
    // A dátum az adott link ELŐTT áll (az előző link végétől idáig keresünk), ha ott nincs, utána.
    const prevEnd = i > 0 ? links[i - 1].end : Math.max(0, l.idx - 800);
    const before = cleanText(html.slice(prevEnd, l.idx));
    let d = findDates(before).pop();
    if (!d) {
      const nextIdx = i + 1 < links.length ? links[i + 1].idx : l.end + 400;
      d = findDates(cleanText(html.slice(l.end, nextIdx)))[0];
    }
    if (!d || new Date(d.iso).getTime() < now) return;
    seenId.add(l.id);
    // Turnéknál az előadás sorában külön helyszín is állhat a dátum és a link között
    let ev = { venue, city };
    const around = cleanText(html.slice(prevEnd, Math.max(prevEnd, html.lastIndexOf('<', l.idx))));
    const tail = around.slice(around.lastIndexOf(d.raw || '') + (d.raw || '').length).trim();
    const own = rowVenue(tail);
    if (own) ev = own;
    evs.push({
      id: l.id, title: firstSentence || 'Élő koncert', artist: name, city: ev.city || city || '',
      venue: ev.venue || venue || ev.city || city, genre, date: d.iso, url: BASE + l.path
    });
  });

  const related = extractPrograms(html).filter(u => u !== url);
  return { evs, related, venueUrl, guess: [venue, kw, name, desc].join(' ') };
}

async function crawlJegy(onPartial) {
  const events = new Map();
  const seen = new Set(), queue = [];
  const add = u => { if (seen.size >= MAX_PROGRAMS || seen.has(u)) return false; seen.add(u); queue.push(u); return true; };

  // 1) Listaoldalak: koncert-kategória, alkategóriák, fesztiválok – oldalazással
  const lists = [BASE + '/event/category/koncert-zene-3'];
  const listSeen = new Set(lists);
  for (let li = 0; li < lists.length && li < 60; li++) {
    const base = lists[li];
    for (let page = 1; page <= 25; page++) {
      state.progress = `Listaoldalak: ${base.split('/').pop()} (${page}. oldal)`;
      const html = await fetchText(page === 1 ? base : `${base}?page=${page}`);
      if (!html) break;
      let fresh = 0;
      for (const u of extractPrograms(html)) if (add(u)) fresh++;
      if (page === 1) for (const l of extractListLinks(html)) if (!listSeen.has(l)) { listSeen.add(l); lists.push(l); }
      if (!fresh) break;           // ha az oldalazás nem hoz újat, vége
      await sleep(250);
    }
  }
  console.log(`📄 jegy.hu: ${queue.length} program a listaoldalakon`);

  // 2) Programoldalak: itt vannak a pontos időpontok és a jegylinkek
  let done = 0;
  while (queue.length) {
    const batch = queue.splice(0, 40);
    await pool(batch, CONCURRENCY, async u => {
      const html = await fetchText(u);
      done++;
      if (!html) return;
      const { evs, related, venueUrl, guess } = parseProgram(html, u);
      for (const e of evs) events.set(e.id, await fillPlace(e, venueUrl, guess));
      if (evs.length) for (const r of related) add(r);   // "Ajánló" – további programok felfedezése
      await sleep(120);
    });
    state.progress = `Programoldalak: ${done}/${done + queue.length}`;
    onPartial([...events.values()]);
  }
  return [...events.values()];
}

/* ---------- 2. KIEGÉSZÍTŐ FORRÁS: klubok saját oldala (JSON-LD) ---------- */

const VENUES = [
  { url: 'https://akvariumklub.hu/programok/', city: 'Budapest', venue: 'Akvárium Klub' },
  { url: 'https://www.budapestpark.hu/esemenyek', city: 'Budapest', venue: 'Budapest Park' },
  { url: 'https://www.barbanegra.hu/programok', city: 'Budapest', venue: 'Barba Negra' },
  { url: 'https://turbinabudapest.hu/events/', city: 'Budapest', venue: 'Turbina Kulturális Központ' },
  { url: 'https://kobuci.hu/programok', city: 'Budapest', venue: 'Kobuci Kert' },
  { url: 'https://www.a38.hu/hu/programok', city: 'Budapest', venue: 'A38 Hajó' }
];

async function scrapeJsonLd(src) {
  const events = [];
  const html = await fetchText(src.url);
  if (!html) return events;
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    let parsed;
    try { parsed = JSON.parse(m[1].trim()); } catch { continue; }
    const flat = [];
    const walk = x => {
      if (Array.isArray(x)) return x.forEach(walk);
      if (!x || typeof x !== 'object') return;
      if (x['@graph']) walk(x['@graph']);
      const t = [].concat(x['@type'] || []).join(' ').toLowerCase();
      if (t.includes('event') && x.startDate) flat.push(x);
    };
    walk(parsed);
    for (const it of flat) {
      const d = new Date(it.startDate);
      if (isNaN(d) || d.getTime() < Date.now() || !it.name) continue;
      const loc = [].concat(it.location || [])[0] || {};
      const offer = [].concat(it.offers || [])[0] || {};
      const url = offer.url || it.url || src.url;
      events.push({
        id: hid(url + it.startDate), title: cleanText(it.description || 'Élő koncert').slice(0, 90),
        artist: cleanText(it.name), city: cleanText(loc.address?.addressLocality || src.city),
        venue: cleanText(loc.name || src.venue), genre: detectGenre(it.name + ' ' + (it.description || '')),
        date: d.toISOString(), url
      });
    }
  }
  return events;
}

/* ---------- összefésülés, cache ---------- */

function merge(primary, others) {
  const key = e => norm(e.artist).slice(0, 20) + '|' + e.date.slice(0, 10);
  const out = [...primary];
  const keys = new Set(primary.map(key));
  for (const e of others) { const k = key(e); if (!keys.has(k)) { keys.add(k); out.push(e); } }
  return out.sort((a, b) => new Date(a.date) - new Date(b.date));
}

function saveCache() {
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify({ updatedAt: state.updatedAt, concerts: state.concerts })); } catch (e) {}
}

function loadCache() {
  try {
    const c = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    state.concerts = (c.concerts || []).filter(e => new Date(e.date) > new Date());
    state.updatedAt = c.updatedAt || 0;
    console.log(`💾 Cache betöltve: ${state.concerts.length} koncert`);
  } catch (e) {}
}

async function refresh() {
  if (state.updating) return;
  state.updating = true;
  console.log('🔍 Koncertek begyűjtése indul...');
  try {
    const others = (await Promise.all(VENUES.map(scrapeJsonLd))).flat();
    const publish = jegy => {
      if (!jegy.length && state.concerts.length) return;      // hiba esetén a régi lista marad
      state.concerts = merge(jegy, others);
    };
    const jegy = await crawlJegy(publish);
    publish(jegy);
    state.updatedAt = Date.now();
    saveCache();
    console.log(`✅ Kész: ${state.concerts.length} jövőbeli koncert (jegy.hu: ${jegy.length}, egyéb: ${others.length})`);
  } catch (e) {
    console.error('Frissítési hiba:', e);
  } finally {
    state.updating = false;
    state.progress = '';
  }
}

/* ---------- HTTP szerver ---------- */

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/api/concerts') {
    if (url.searchParams.get('refresh') === '1') refresh();
    const now = Date.now();
    const list = state.concerts.filter(e => new Date(e.date).getTime() > now).map(sane);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      updating: state.updating, progress: state.progress, updatedAt: state.updatedAt,
      count: list.length, concerts: list
    }));
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    for (const f of ['index.html', 'Koncertfigyelő.html']) {
      const p = path.join(__dirname, f);
      if (fs.existsSync(p)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(p));
      }
    }
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'Nem található' }));
});

server.listen(PORT, () => {
  console.log(`✅ Koncertfigyelő fut: http://localhost:${PORT}`);
  loadCache();
  refresh();
  setInterval(refresh, REFRESH_MS);
});

module.exports = { parseProgram, findDates, budapestISO };
/**
 * Dahua download portal â€” backend.
 *
 * Why a server at all?
 *   dahuasecurity.com sends no CORS headers, so a browser page can never read its
 *   search results or product pages directly. This server does the reading and
 *   hands the browser clean JSON.
 *
 * Data flow (same one a visitor used to do by clicking around the website):
 *   /search?type=products&keyword=X   -> product matches (model, name, url, image)
 *   /products/.../model               -> page contains the whole Download block
 *                                        (datasheet / user manual / firmware links)
 */

import express from 'express';
import compression from 'compression';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 3000;
const ORIGIN = 'https://www.dahuasecurity.com';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';

const app = express();
app.set('trust proxy', 1);
app.use(compression());
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

// CORS: allow the Dahua store (and any partner site) to call /api/search & /api/product
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'",
  rsquo: '\u2019', lsquo: '\u2018', ldquo: '\u201C', rdquo: '\u201D', hellip: '\u2026',
};

function decode(str = '') {
  return str
    .replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, e) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e] !== undefined ? ENTITIES[e] : m;
    });
}

const stripTags = (s = '') => decode(s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim());

/** Fetch a dahua page with a timeout; returns html string. */
async function fetchHtml(url, timeoutMs = 20000) {
  const allowedHosts = [
    'www.dahuasecurity.com',
    'dahuasecurity.com',
    'transmission.dahuasecurity.com',
    'display.dahuasecurity.com',
    'software.dahuasecurity.com',
    'materialfile.dahuasecurity.com',
    'ipwho.is'
  ];
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.username || target.password || target.port || !allowedHosts.includes(target.hostname)) {
    throw new Error('Unauthorized external URL');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'error',
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    if (!r.ok) throw new Error(`Dahua responded ${r.status}`);
    return await r.text();
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *
 * Tiny TTL cache so repeat searches are instant and we stay polite
 * ------------------------------------------------------------------ */

const CACHE_TTL = 15 * 60 * 1000; // 15 minutes
const cache = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.t > CACHE_TTL) {
    cache.delete(key);
    return null;
  }
  return hit.v;
}

function cacheSet(key, value) {
  if (cache.size > 500) cache.clear();
  cache.set(key, { v: value, t: Date.now() });
}

/* ------------------------------------------------------------------ *
 * Naive rate limit: 40 requests / minute / IP
 * ------------------------------------------------------------------ */

const hits = new Map();
function rateLimit(req, res, next) {
  const ip = clientIp(req) || 'x';
  const now = Date.now();
  const rec = hits.get(ip) || { n: 0, t: now };
  if (now - rec.t > 60000) {
    rec.n = 0;
    rec.t = now;
  }
  rec.n += 1;
  hits.set(ip, rec);
  if (rec.n > 40) return res.status(429).json({ error: 'Too many requests, please slow down.' });
  next();
}

/* ------------------------------------------------------------------ *
 * Scraping: search results
 * ------------------------------------------------------------------ */

function parseSearchResults(html) {
  const results = [];
  const listStart = html.indexOf('id="searchProducts"');
  if (listStart === -1) return results;

  // Each result is <li><a href="/products/..."> â€¦ </a></li>
  const chunk = html.slice(listStart);
  const re = /<li>\s*<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/li>/g;
  let m;
  while ((m = re.exec(chunk))) {
    const [, href, body] = m;
    const model = stripTags((body.match(/search-products-text[^>]*>([\s\S]*?)<\/p>/) || [, ''])[1])
      .replace(/\s*-\s*/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      // "NVR5216-EI 2" -> "NVR5216-EI2" (Dahua splits the suffix in the highlight span)
      .replace(/^(\S+) (\d+)$/, '$1$2');
    const title = stripTags((body.match(/search-products-title[^>]*>([\s\S]*?)<\/h3>/) || [, ''])[1]);
    let img = (body.match(/<img[^>]+src="([^"]+)"/) || [, ''])[1];

    if (!model && !title) continue;
    if (img.startsWith('//')) img = 'https:' + img;
    if (img.startsWith('/')) img = ORIGIN + img;

    const url = href.startsWith('http') ? href : ORIGIN + href;

    results.push({
      model,
      title,
      image: img,
      url,
      // e.g. /products/discontinued-products/network-cameras/... -> "Discontinued"
      discontinued: /discontinued/i.test(href),
    });
  }
  return results;
}

async function searchModels(query) {
  const key = 's:' + query.toLowerCase();
  const cached = cacheGet(key);
  if (cached) return cached;

  const url = `${ORIGIN}/search?type=products&keyword=${encodeURIComponent(query)}`;
  const html = await fetchHtml(url);
  const results = parseSearchResults(html);
  cacheSet(key, results);
  return results;
}

/* ------------------------------------------------------------------ *
 * Scraping: product page download block
 *
 * The product page contains every download already grouped in panes:
 *   data-pane="0-0"  Technical Documents / Technical Specifications
 *   data-pane="0-1"  Technical Documents / Firmware & Integration
 *   data-pane="1-0"  Marketing Documents / Launch Kits
 *   data-pane="1-1"  Marketing Documents / Marketing Materials
 *
 * Each file is <a class="download-item" href="https://materialfile...">
 *   with the date in .date and the tag in .file-tag (#Datasheet, #Firmware â€¦)
 * ------------------------------------------------------------------ */

function parseDownloads(html) {
  const files = [];
  const paneRe =
    /<div class="download-pane"\s*data-pane="([\d-]+)"[^>]*>([\s\S]*?)(?=<div class="download-pane"|<\/div>\s*<\/div>\s*<\/div>\s*<\/div>\s*<!--|<footer|$)/g;

  let pane;
  while ((pane = paneRe.exec(html))) {
    const paneId = pane[1];
    const body = pane[2];
    const itemRe =
      /<a class="download-item"\s+href="([^"]+)"\s+title="([^"]*)"([\s\S]*?)<\/a>/g;
    let item;
    while ((item = itemRe.exec(body))) {
      const [, href, title, inner] = item;
      const date = stripTags((inner.match(/class="date">([\s\S]*?)<\/span>/) || [, ''])[1]);
      const tagRaw = stripTags(
        (inner.match(/class="file-tag"[^>]*title="([^"]*)"/) || [, ''])[1] ||
          (inner.match(/class="file-tag"[^>]*>([\s\S]*?)<\/span>/) || [, ''])[1]
      );
      const tag = tagRaw.replace(/^#/, '').trim() || 'File';
      const desc =
        stripTags((inner.match(/class="desc[^"]*">([\s\S]*?)<\/span>/) || [, ''])[1]) ||
        decode(title) ||
        tag;

      files.push({
        pane: paneId,
        date,
        tag,
        name: decode(title) || desc,
        desc,
        href: href.startsWith('\/') ? decode(href).replace(/\\\//g, '/') : decode(href),
      });
    }
  }

  return files;
}

function cleanUrl(u) {
  return u.replace(/\\\//g, '/').replace(/^\/\//, 'https://');
}

const EXT_LABEL = {
  pdf: 'PDF',
  zip: 'ZIP',
  rar: 'RAR',
  docx: 'DOC',
  doc: 'DOC',
  png: 'IMG',
  jpg: 'IMG',
  jpeg: 'IMG',
  xls: 'XLS',
  xlsx: 'XLS',
  exe: 'EXE',
  bin: 'BIN',
};

function fileMeta(href, name) {
  const clean = cleanUrl(href);
  const extMatch = (clean.split('?')[0].match(/\.([a-z0-9]{2,5})$/i) || [, ''])[1].toLowerCase();
  const ext = extMatch || '';
  const title = name || clean.split('/').pop() || 'File';
  return {
    url: clean,
    ext,
    kind: EXT_LABEL[ext] || ext.toUpperCase() || 'FILE',
    filename: clean.split('/').pop().split('?')[0],
    title,
  };
}

function parseProductMeta(html, fallbackModel) {
  // <h2 class="product-detail-title">NVR5216-EI</h2> holds the exact model name.
  const model =
    stripTags((html.match(/class="product-detail-title">([\s\S]*?)<\/h2>/) || [, ''])[1]) ||
    fallbackModel ||
    '';
  // <h1 class="product-desc">Dahua 16CH 2HDD 1U NETWORK VIDEO RECORDER</h1>
  let title = '';
  const h1 = html.match(/<h1[^>]*class="product-desc[^"]*"[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1) title = stripTags(h1[1]);
  if (!title) {
    const og = html.match(/<meta property="og:title" content="([^"]+)"/i);
    if (og) title = decode(og[1]);
  }
  const desc = (html.match(/<meta name="description" content="([^"]*)"/i) || [, ''])[1];
  // The og:image is not always present; fall back to the first product photo
  // inside the Overview gallery so the header always has a thumbnail.
  let img = (html.match(/<meta property="og:image" content="([^"]+)"/i) || [, ''])[1];
  if (!img) {
    const gallery = html.match(
      /(?:materialfile|material)\.dahuasecurity\.com[^"'\s\\]*?\.(?:png|jpg|jpeg|PNG|JPG)/g
    );
    if (gallery) {
      const skip = /(logo|icon|banner|nav|footer|Legal|download)/i;
      const found = gallery.find((u) => !skip.test(u));
      if (found) img = found;
    }
  }
  return { model, title, description: decode(desc || ''), image: img ? cleanUrl(decode(img)) : '' };
}

async function getProductDownloads(productPath, fallbackModel) {
  const key = 'p:' + productPath;
  const cached = cacheGet(key);
  if (cached) return cached;

  const url = productPath.startsWith('http') ? productPath : ORIGIN + productPath;
  const html = await fetchHtml(url);

  const raw = parseDownloads(html);

  const seen = new Set();
  const files = [];
  for (const f of raw) {
    const href = cleanUrl(f.href);
    if (!href || seen.has(href)) continue;
    if (!/^https?:\/\//.test(href)) continue;
    seen.add(href);
    files.push({ ...f, href, ...fileMeta(href, f.name) });
  }

  const panes = {
    technical: files.filter((f) => f.pane === '0-0'),
    firmware: files.filter((f) => f.pane === '0-1'),
    marketing: files.filter((f) => f.pane === '1-0' || f.pane === '1-1' || f.pane === '1-2'),
  };

  const pick = (list, re) => list.filter((f) => re.test(f.tag) || re.test(f.name));
  const usedByCommon = (f) =>
    /datasheet|manual|quick start|installation guide|firmware|guide/i.test(f.tag + f.name);

  const otherDocs = panes.technical.filter((f) => !usedByCommon(f));

  const data = {
    ...parseProductMeta(html, fallbackModel),
    sourceUrl: url,
    groups: [
      {
        id: 'datasheet',
        label: 'Datasheet',
        files: pick(panes.technical, /datasheet|specification|technical spec/i).map(withSizeHint),
      },
      {
        id: 'manual',
        label: 'User Manual',
        files: pick(
          panes.technical,
          /user manual|quick start|installation guide/i
        ).map(withSizeHint),
      },
      {
        id: 'firmware',
        label: 'Firmware',
        files: panes.firmware.map(withSizeHint),
      },
      {
        id: 'other',
        label: 'Drawings & other documents',
        // Images/renders are noise for a customer hunting firmware; keep docs only.
        files: otherDocs
          .filter((f) => !['png', 'jpg', 'jpeg'].includes(f.ext))
          .map(withSizeHint),
        collapsed: true,
      },
    ].filter((g) => g.files.length),
    marketing: panes.marketing.map(withSizeHint),
    all: files.map(withSizeHint),
  };

  cacheSet(key, data);
  return data;
}

/** Best-effort size guess isn't possible without HEAD requests; keep placeholder. */
function withSizeHint(f) {
  const isFw = f.ext === 'zip' || f.ext === 'rar' || f.ext === 'bin';
  return {
    name: f.desc || f.name,
    file: f.filename,
    url: f.url,
    kind: f.kind,
    date: f.date,
    tag: f.tag,
    // Firmware packages from Dahua are typically 100â€“600 MB; warn the user.
    large: isFw,
  };
}

/* ------------------------------------------------------------------ *
 * Data files: site config, domain mappings, visit/download stats
 * ------------------------------------------------------------------ */

const DATA = process.env.NODE_ENV === 'production' ? '/data' : path.join(__dirname, 'data');

// Initialize persistent storage on first startup.
if (process.env.NODE_ENV === 'production') {
  fs.mkdirSync(DATA, { recursive: true });
  for (const file of ['domains.json', 'site.json']) {
    const dest = path.join(DATA, file);
    const seed = path.join(__dirname, 'seed-data', file);
    if (!fs.existsSync(dest) && fs.existsSync(seed)) {
      fs.copyFileSync(seed, dest);
      console.log('[data] Initialized', file);
    }
  }
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(DATA, file), 'utf8').replace(/^\uFEFF/, '')); }
  catch { return fallback; }
}
function writeJson(file, obj) {
  try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(path.join(DATA, file), JSON.stringify(obj, null, 2)); return true; }
  catch (e) { console.error('[data]', file, e.message); return false; }
}
const siteConfig = () => readJson('site.json', { title: 'Dahua Downloads', logo: '', subtitle: '' });
const mappings   = () => readJson('domains.json', { mappings: {}, siteSearch: {} });
const stats      = () => readJson('stats.json', { visits: { total: 0, countries: {} }, downloads: { total: 0, byModel: {} } });

/** Longest-key match of query against mapping keys. */
function findMapping(query) {
  const m = mappings().mappings || {};
  const q = String(query).toLowerCase().replace(/\s+/g, ' ').trim();
  const keys = Object.keys(m).filter(k => q.includes(k)).sort((a, b) => b.length - a.length);
  return keys.length ? { key: keys[0], ...m[keys[0]] } : null;
}

const GEO_CACHE = new Map();
const MENA = ['PK','SA','AE','QA','KW','BH','OM','JO','LB','IQ','IR','EG','TR','YE','SY','LY','DZ','MA','TN','SD','PS','IN','BD','LK','AF'];
async function countryOf(ip) {
  if (!ip || GEO_CACHE.has(ip)) return GEO_CACHE.get(ip) || 'XX';
  try {
    const r = await fetchHtml(`https://ipwho.is/${ip}`, 6000);
    const j = JSON.parse(r);
    const c = (j && j.country_code) ? j.country_code.toUpperCase() : 'XX';
    GEO_CACHE.set(ip, c);
    if (GEO_CACHE.size > 5000) GEO_CACHE.clear();
    return c;
  } catch { return 'XX'; }
}
function clientIp(req) {
  const xf = process.env.FLY_APP_NAME ? req.headers['fly-client-ip'] : req.ip;
  return (xf ? String(xf).split(',')[0].trim() : req.socket.remoteAddress) || '';
}

/** Files (or at least a link) for external-domain products. */
async function getExternalDownloads(mapping) {
  const key = 'x:' + mapping.url;
  const cached = cacheGet(key);
  if (cached) return cached;
  // Try to parse an SSR/download block if the page happens to contain one.
  let files = [];
  try {
    const html = await fetchHtml(mapping.url, 20000);
    files = parseDownloads(html).map(f => ({
      name: f.desc || f.name, url: cleanUrl(f.href), tag: f.tag, date: f.date,
      large: /zip|rar|bin/.test(f.href.split('.').pop() || ''),
    }));
  } catch { /* SPA shell â€” fine, we link out */ }
  const data = {
    model: mapping.model,
    title: `${mapping.model} (${mapping.domain} product)`,
    image: '',
    url: mapping.url,
    external: true,
    domain: mapping.domain,
    groups: files.length ? [{ id: 'docs', label: 'Documents & files', files, collapsed: false }] : [],
    all: files,
  };
  cacheSet(key, data);
  return data;
}

/* ------------------------------------------------------------------ *
 * API
 * ------------------------------------------------------------------ */

/* Bump on every deploy so we can confirm which build is actually live. */
const BUILD = 'v4-2026-12-10';

app.get('/api/health', (req, res) => {
  const idx = path.join(__dirname, 'public', 'index.html');
  let uiBytes = 0;
  try {
    uiBytes = fs.statSync(idx).size;
  } catch {
    uiBytes = -1; // -1 = index.html is missing from the image
  }
  res.json({ ok: true, build: BUILD, uiBytes, node: process.version, ts: Date.now() });
});

app.get('/api/search', rateLimit, async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'Missing search term' });
  if (q.length > 64) return res.status(400).json({ error: 'Search term too long' });

  try {
    let results = await searchModels(q);
    // Fallback: manual cross-domain mapping (transmission / display / software)
    let via = 'www';
    if (!results.length) {
      const mp = findMapping(q);
      if (mp) {
        results = [{
          model: mp.model,
          title: `${mp.model} â€” ${mp.domain} product (other Dahua domain)`,
          image: '',
          url: mp.url,
          external: true,
          domain: mp.domain,
          discontinued: false,
        }];
        via = mp.domain;
      }
    }
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json({ query: q, count: results.length, results, via });
  } catch (err) {
    console.error('[search]', q, err.message);
    res.status(502).json({ error: 'Could not reach Dahua right now. Please try again.' });
  }
});

app.get('/api/product', rateLimit, async (req, res) => {
  const p = String(req.query.path || '').trim();
  if (!p) return res.status(400).json({ error: 'Missing product path' });
  // Only allow digging inside dahuasecurity.com product pages.
  let target;
  try {
    target = new URL(p.startsWith('http') ? p : ORIGIN + p);
  } catch {
    return res.status(400).json({ error: 'Bad product path' });
  }
  // Cross-domain products (transmission / display / software) â€” mapping-driven
  const EXTERNAL = ['transmission.dahuasecurity.com','display.dahuasecurity.com','software.dahuasecurity.com'];
  if (target.hostname !== 'www.dahuasecurity.com') {
    if (!EXTERNAL.includes(target.hostname)) {
      return res.status(400).json({ error: 'Bad product path' });
    }
    // find mapping by URL, else build a generic external mapping from the query model
    const mp = Object.values(mappings().mappings || {}).find(m => m.url === p)
      || { domain: target.hostname.split('.')[0], model: String(req.query.model || target.pathname.split('/').pop() || 'Product'), url: p };
    const data = await getExternalDownloads(mp);
    res.setHeader('Cache-Control', 'public, max-age=600');
    return res.json(data);
  }
  if (!target.pathname.startsWith('/products')) {
    return res.status(400).json({ error: 'Bad product path' });
  }

  try {
    const data = await getProductDownloads(target.pathname, req.query.model || '');
    res.setHeader('Cache-Control', 'public, max-age=600');
    res.json(data);
  } catch (err) {
    console.error('[product]', p, err.message);
    res.status(502).json({ error: 'Could not load product downloads. Please try again.' });
  }
});

/* Visit tracking (with country flags) */
app.post('/api/visit', rateLimit, async (req, res) => {
  try {
    const ip = clientIp(req);
    const c = await countryOf(ip);
    const s = stats();
    s.visits.total++;
    s.visits.countries[c] = (s.visits.countries[c] || 0) + 1;
    writeJson('stats.json', s);
    res.json({ ok: true });
  } catch { res.json({ ok: false }); }
});

/* Download tracking: /api/dl?u=<file url>&m=<model> â†’ count + redirect */
const FILE_HOSTS = ['materialfile.dahuasecurity.com','www.dahuasecurity.com','transmission.dahuasecurity.com','display.dahuasecurity.com','software.dahuasecurity.com'];
app.get('/api/dl', rateLimit, (req, res) => {
  const u = String(req.query.u || '');
  const m = String(req.query.m || 'unknown').slice(0, 100);
  let target;
  try { target = new URL(u); } catch { return res.status(400).send('Bad url'); }
  if (target.protocol !== 'https:' || target.username || target.password || target.port || !FILE_HOSTS.includes(target.hostname)) return res.status(400).send('Bad url');
  const s = stats();
  s.downloads.total++;
  s.downloads.byModel[m] = (s.downloads.byModel[m] || 0) + 1;
  writeJson('stats.json', s);
  res.redirect(302, u);
});

/* Public stats: total visits, per-country (PK + MENA flags), downloads */
app.get('/api/stats', (req, res) => {
  const s = stats();
  const countries = s.visits.countries || {};
  res.json({
    visits: { total: s.visits.total, countries },
    downloads: { total: s.downloads.total, byModel: s.downloads.byModel },
    mena: MENA,
  });
});

/* Site config (title/logo/subtitle) â€” GET public, PUT with admin key */
app.get('/api/site-config', (req, res) => {
  const c = siteConfig();
  res.json({ title: c.title, logo: c.logo, subtitle: c.subtitle });
});
app.post('/api/site-config', rateLimit, express.json(), (req, res) => {
  const key = String(req.headers['x-admin-key'] || '');
  const c = siteConfig();
  if (!process.env.ADMIN_KEY || key !== process.env.ADMIN_KEY) return res.status(401).json({ error: 'Unauthorized' });
  const next = { ...c, title: String(req.body.title ?? c.title).slice(0,120), logo: String(req.body.logo ?? c.logo).slice(0,300), subtitle: String(req.body.subtitle ?? c.subtitle).slice(0,200) };
  delete next.adminKey;
  writeJson('site.json', next);
  res.json({ ok: true });
});

/* Domain mappings â€” GET public, PUT with admin key */
app.get('/api/mappings', (req, res) => res.json(mappings()));
app.post('/api/mappings', rateLimit, express.json(), (req, res) => {
  const key = String(req.headers['x-admin-key'] || '');
  const c = siteConfig();
  if (!process.env.ADMIN_KEY || key !== process.env.ADMIN_KEY) return res.status(401).json({ error: 'Unauthorized' });
  const next = { mappings: req.body.mappings || {}, siteSearch: req.body.siteSearch || mappings().siteSearch };
  writeJson('domains.json', next);
  cache.clear();
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ *
 * Pages â€” every non-API path renders the single-page UI.
 * ------------------------------------------------------------------ */

const INDEX = path.join(__dirname, 'public', 'index.html');

function sendApp(req, res) {
  if (!fs.existsSync(INDEX)) {
    // Loud, unmistakable: means the image was built without public/index.html.
    return res
      .status(500)
      .type('text/plain')
      .send(
        `UI missing from this build.\n` +
          `Expected: ${INDEX}\n` +
          `Build: ${BUILD}\n` +
          `Fix: make sure public/index.html is committed to the repo and redeploy.`
      );
  }
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(INDEX);
}

/** Shareable pretty links: /m/NVR5216-EI opens the product page directly. */
app.get('/m/:model', sendApp);
app.get('/', sendApp);

/* Anything else that is not an API call also loads the UI (the front-end
   router decides what to show). Real API misses keep a JSON 404. */
app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Unknown endpoint' });
  }
  sendApp(req, res);
});

app.listen(PORT, () => {
  console.log(`[${BUILD}] Dahua download portal running on http://localhost:${PORT}`);
  console.log(`[${BUILD}] UI file: ${INDEX} (${fs.existsSync(INDEX) ? 'found' : 'MISSING'})`);
});







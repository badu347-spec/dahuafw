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
const publicStatic = express.static(path.join(__dirname, 'public'), {
  maxAge: '1h',
  index: false
});

app.use((req, res, next) => {
  let pathname;
  try {
    pathname = decodeURIComponent(req.path).toLowerCase();
  } catch {
    return res.status(400).send('Invalid URL');
  }

  if (pathname === '/' || pathname === '/index.html') {
    return next();
  }

  return publicStatic(req, res, next);
});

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
    'www.dahuatech.com',
    'dahuatech.com',
    'transmission.dahuasecurity.com',
    'display.dahuasecurity.com',
    'software.dahuasecurity.com',
    'transmission.dahuatech.com',
    'display.dahuatech.com',
    'software.dahuatech.com',
    'materialfile.dahuasecurity.com',
    'ipwho.is'
  ];

  let target = new URL(url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  try {
    for (let hop = 0; hop <= 5; hop++) {
      if (
        target.protocol !== 'https:' ||
        target.username ||
        target.password ||
        target.port ||
        !allowedHosts.includes(target.hostname)
      ) {
        throw new Error('Unauthorized external host: ' + target.hostname);
      }

      const r = await fetch(target.href, {
        signal: ctrl.signal,
        redirect: 'manual',
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/json',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });

      if ([301, 302, 303, 307, 308].includes(r.status)) {
        const location = r.headers.get('location');
        await r.body?.cancel();
        if (!location) throw new Error('Missing redirect location');
        const next = new URL(location, target);
        console.log('[redirect]', target.hostname, '->', next.hostname);
        target = next;
        continue;
      }

      if (!r.ok) {
        await r.body?.cancel();
        throw new Error(`Upstream responded ${r.status}`);
      }

      return await r.text();
    }

    throw new Error('Too many redirects');
  } catch (err) {
    console.error(
      '[fetchHtml]',
      target.hostname,
      err.message,
      err.cause?.code || '',
      err.cause?.message || ''
    );
    throw err;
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


/* ============================================================
   V5.0 API RATE LIMIT PROTECTION
   ============================================================ */

const API_RATE_WINDOW = 60000;
const API_RATE_MAX = 40;
const API_RATE_MAX_IPS = 20000;

const hits = new Map();

let apiRateLastCleanup = Date.now();

function apiRateCleanup(now = Date.now()) {
  for (const [ip, record] of hits) {
    if (
      !record ||
      now - record.t >= API_RATE_WINDOW
    ) {
      hits.delete(ip);
    }
  }

  apiRateLastCleanup = now;
}

const apiRateCleanupTimer = setInterval(
  apiRateCleanup,
  API_RATE_WINDOW
);

apiRateCleanupTimer.unref();

function rateLimit(req, res, next) {
  const ip = clientIp(req) || 'x';
  const now = Date.now();

  if (
    now - apiRateLastCleanup >=
    API_RATE_WINDOW
  ) {
    apiRateCleanup(now);
  }

  let record = hits.get(ip);

  if (
    record &&
    now - record.t >= API_RATE_WINDOW
  ) {
    hits.delete(ip);
    record = null;
  }

  if (!record) {

    if (hits.size >= API_RATE_MAX_IPS) {

      res.setHeader('Retry-After', '60');
      res.setHeader('Cache-Control', 'no-store');

      return res.status(429).json({
        error:
          'Server request capacity reached. ' +
          'Please try again shortly.'
      });
    }

    record = {
      n: 0,
      t: now
    };

    hits.set(ip, record);
  }

  if (record.n >= API_RATE_MAX) {

    const retryAfter = Math.max(
      1,
      Math.ceil(
        (API_RATE_WINDOW -
          (now - record.t)) / 1000
      )
    );

    res.setHeader(
      'Retry-After',
      String(retryAfter)
    );

    res.setHeader(
      'Cache-Control',
      'no-store'
    );

    return res.status(429).json({
      error:
        'Too many requests, please slow down.'
    });
  }

  record.n++;

  next();
}

/* END V5.0 API RATE LIMIT PROTECTION */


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

/* V4.6: AIO and Desktop consumer catalog */

const CONSUMER_MENU_IDS = [374, 375];
const CONSUMER_CATALOG_TTL = 6 * 60 * 60 * 1000;
const CONSUMER_CATALOG_FILE = 'consumer-catalog.json';

let consumerCatalogMemory = null;
let consumerCatalogPending = null;
let consumerCatalogRetryAt = 0;

async function fetchConsumerCatalog(menuId) {
  const endpoint =
    'https://display.dahuatech.com/frontInterface/product/product_select/lan/en/site/consumer';

  const products = [];
  const seen = new Set();
  const limit = 10;

  for (let page = 1; page <= 100; page++) {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
        'User-Agent': UA
      },
      body: new URLSearchParams({
        menu_id: String(menuId),
        page: String(page),
        limit: String(limit),
        type: '',
        child: '',
        product_id: ''
      })
    });

    if (!response.ok) {
      throw new Error('Consumer catalog HTTP ' + response.status);
    }

    const json = await response.json();

    if (
      json.status !== '00' ||
      !Array.isArray(json.data?.productList)
    ) {
      throw new Error('Invalid consumer catalog response');
    }

    const list = json.data.productList;
    const total = Number(json.data.productCount);

    if (!Number.isSafeInteger(total) || total < 0) {
      throw new Error('Invalid consumer product count');
    }

    for (const p of list) {
      const id = String(p.product_id || '');
      const model = String(p.product_name || '').trim();

      if (!/^\d{1,15}$/.test(id) || !model || seen.has(id)) {
        continue;
      }

      seen.add(id);

      let image = '';

      try {
        const img = new URL(p.product_thumb || p.product_image || '');

        if (
          img.protocol === 'https:' &&
          !img.username && !img.password && !img.port &&
          ['material.dahuasecurity.com',
           'materialfile.dahuasecurity.com'].includes(img.hostname)
        ) {
          image = img.href;
        }
      } catch {}

      products.push({
        model,
        title: String(p.product_description || ''),
        image,
        url: 'https://display.dahuatech.com/consumer/en/products/productDetail?product_id=' + id,
        external: true,
        domain: 'display-consumer',
        discontinued: String(p.is_eol) === '1',
        menuId,
        productId: id
      });
    }

    if (products.length >= total) {
      return products;
    }

    if (!list.length) {
      throw new Error('Incomplete consumer catalog');
    }
  }

  throw new Error('Consumer catalog pagination limit reached');
}

async function getConsumerCatalog() {
  if (!consumerCatalogMemory) {
    consumerCatalogMemory = readJson(
      CONSUMER_CATALOG_FILE,
      { updatedAt: 0, products: [] }
    );
  }

  if (
    !Array.isArray(consumerCatalogMemory?.products) ||
    !Number.isFinite(consumerCatalogMemory?.updatedAt)
  ) {
    consumerCatalogMemory = { updatedAt: 0, products: [] };
  }

  if (
    Date.now() - consumerCatalogMemory.updatedAt <
      CONSUMER_CATALOG_TTL ||
    Date.now() < consumerCatalogRetryAt
  ) {
    return consumerCatalogMemory.products;
  }

  if (consumerCatalogPending) {
    return consumerCatalogPending;
  }

  consumerCatalogPending = (async () => {
    try {
      const lists = await Promise.all(
        CONSUMER_MENU_IDS.map(fetchConsumerCatalog)
      );

      const products = Array.from(
        new Map(
          lists.flat().map(p => [p.productId, p])
        ).values()
      );

      if (!products.length) {
        throw new Error('Empty consumer catalog');
      }

      consumerCatalogMemory = {
        updatedAt: Date.now(),
        products
      };

      writeJson(
        CONSUMER_CATALOG_FILE,
        consumerCatalogMemory
      );

      console.log(
        '[consumer-catalog]',
        products.length + ' products synchronized'
      );

      return products;

    } catch (err) {
      consumerCatalogRetryAt = Date.now() + 60000;

      console.error(
        '[consumer-catalog]',
        err.message
      );

      return consumerCatalogMemory.products;
    }
  })();

  try {
    return await consumerCatalogPending;
  } finally {
    consumerCatalogPending = null;
  }
}

function normalizeConsumerModel(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/^dhi[-\s]*/, '')
    .replace(/[^a-z0-9]/g, '');
}

function consumerProductId(value) {
  try {
    const u = new URL(value, ORIGIN);

    if (
      !['display.dahuasecurity.com', 'display.dahuatech.com'].includes(u.hostname) ||
      !/^\/consumer\/en\/products\/productdetail\/?$/i.test(u.pathname)
    ) return '';

    return u.searchParams.get('product_id') || '';
  } catch {
    return '';
  }
}

async function searchConsumerModels(query) {
  const q = normalizeConsumerModel(query);

  if (!/^(ac|mcc)/.test(q)) {
    return [];
  }

  const catalog = await getConsumerCatalog();

  const matches = catalog.map(p => {
    const model = normalizeConsumerModel(p.model);
    const family = model.replace(/series$/, '');

    let score = 0;

    if (model === q || family === q) {
      score = 100;
    } else if (model.startsWith(q)) {
      score = 80;
    } else if (
      /series$/i.test(p.model) &&
      q.startsWith(family) &&
      family.length >= 4
    ) {
      score = 50;
    }

    return { product: p, score };
  })
  .filter(p => p.score > 0)
  .sort((a, b) => b.score - a.score);

  return matches.map(({ product, score }) => ({
    ...product,
    title: score === 50
      ? product.title + ' - Related series; verify exact model'
      : product.title
  }));
}

async function searchModels(query) {
  const key = 's:' + query.toLowerCase();
  const cached = cacheGet(key);
  if (cached) return cached;

  const consumerTask = searchConsumerModels(query);

  let primary = [];
  let primaryError = null;

  try {
    const url = `${ORIGIN}/search?type=products&keyword=${encodeURIComponent(query)}`;
    const html = await fetchHtml(url);
    primary = parseSearchResults(html);
  } catch (err) {
    primaryError = err;
  }

  const consumer = await consumerTask;

  if (primaryError && !consumer.length) {
    throw primaryError;
  }

  const unavailableIds = new Set([
    '142491',
    '142381'
  ]);

  const seenIds = new Set(
    consumer.map(p => p.productId)
  );

  const seenUrls = new Set(
    consumer.map(p => p.url)
  );

  const results = [...consumer];

  for (const p of primary) {
    const id = consumerProductId(p.url);

    if (id && unavailableIds.has(id)) continue;
    if (id && seenIds.has(id)) continue;
    if (seenUrls.has(p.url)) continue;

    results.push(p);

    if (id) seenIds.add(id);
    seenUrls.add(p.url);
  }

  if (!primaryError && !/^(ac|mcc)/.test(normalizeConsumerModel(query))) {
    cacheSet(key, results);
  }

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
  '7z': '7Z',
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
  const isFw = ['zip', 'rar', 'bin', '7z'].includes(f.ext);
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
/* V4.9 ATOMIC JSON STORAGE */

function writeJson(file, obj) {
  let tempPath = null;
  let fd = null;

  try {
    fs.mkdirSync(DATA, { recursive: true });

    const target = path.join(DATA, file);

    tempPath = target + '.tmp-' +
      process.pid + '-' +
      Date.now() + '-' +
      Math.random().toString(36).slice(2);

    const content = JSON.stringify(obj, null, 2);

    fd = fs.openSync(tempPath, 'wx', 0o600);

    fs.writeFileSync(fd, content, 'utf8');

    fs.fsyncSync(fd);

    fs.closeSync(fd);
    fd = null;

    fs.renameSync(tempPath, target);

    tempPath = null;

    return true;

  } catch (err) {

    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }

    if (tempPath) {
      try {
        fs.unlinkSync(tempPath);
      } catch {}
    }

    console.error(
      '[data-atomic]',
      file,
      err.message
    );

    return false;
  }
}

/* END V4.9 ATOMIC JSON STORAGE */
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
async function getTransmissionDownloads(mapping) {
  const target = new URL(mapping.url);

  if (
    target.protocol !== 'https:' ||
    !['transmission.dahuasecurity.com', 'transmission.dahuatech.com'].includes(target.hostname) ||
    target.username || target.password || target.port
  ) {
    throw new Error('Invalid transmission URL');
  }

  const prefix = '/en/product-list/';

  if (!target.pathname.startsWith(prefix)) {
    throw new Error('Unsupported transmission product path');
  }

  const keyword = target.pathname
    .slice(prefix.length)
    .replace(/\/+$/, '');

  if (!keyword) {
    throw new Error('Missing transmission product keyword');
  }

  const api = new URL(
    'https://transmission.dahuatech.com/frontInterface/product/detail/lan/en'
  );

  api.searchParams.set('product_keywords', keyword);

  const key = 'transmission:' + keyword;
  const cached = cacheGet(key);
  if (cached) return cached;

  const raw = await fetchHtml(api.href, 20000);
  const json = JSON.parse(raw);
  const p = json.data?.product;

  if (json.status !== '00' || !p) {
    throw new Error('Transmission product not found');
  }

  const groups = [
    { id: 'datasheet', label: 'Datasheet', files: [] },
    { id: 'manual', label: 'User Manual', files: [] },
    { id: 'firmware', label: 'Firmware', files: [] },
    { id: 'other', label: 'Drawings & other documents',
      files: [], collapsed: true }
  ];

  const seen = new Set();

  for (const [category, items] of Object.entries(p.download || {})) {
    if (!Array.isArray(items) || category === '6') continue;

    for (const item of items) {
      if (!item.download_download) continue;

      let u;
      try {
        u = new URL(item.download_download);
      } catch {
        continue;
      }

      if (
        u.protocol !== 'https:' ||
        u.hostname !== 'materialfile.dahuasecurity.com' ||
        u.username || u.password || u.port ||
        seen.has(u.href)
      ) continue;

      seen.add(u.href);

      const name = item.download_name ||
        u.pathname.split('/').pop() || 'File';

      let groupId = 'other';
      let tag = 'Document';

      if (category === '1') {
        groupId = 'datasheet';
        tag = 'Datasheet';
      } else if (category === '2') {
        groupId = 'manual';
        tag = 'User Manual';
      } else if (category === '3') {
        tag = 'Drawing';
      } else if (category === '4') {
        tag = 'A&E Document';
      } else if (/\bfirmware\b/i.test(name)) {
        groupId = 'firmware';
        tag = 'Firmware';
      }

      const meta = fileMeta(u.href, name);

      const file = withSizeHint({
        ...meta,
        name,
        desc: name,
        date: item.post_date || '',
        tag
      });

      file.language = item.download_language || '';

      groups.find(g => g.id === groupId).files.push(file);
    }
  }

  const activeGroups = groups.filter(g => g.files.length);

  const data = {
    model: p.product_name || mapping.model,
    title: p.product_description || '',
    image: p.product_image || '',
    url: target.href,
    sourceUrl: target.href,
    external: true,
    domain: 'transmission',
    groups: activeGroups,
    marketing: [],
    all: activeGroups.flatMap(g => g.files)
  };

  cacheSet(key, data);

  console.log(
    '[transmission]', data.model,
    data.all.length + ' files'
  );

  return data;
}

async function getDisplayDownloads(mapping) {
  const target = new URL(mapping.url);

  if (
    target.protocol !== 'https:' ||
    !['display.dahuasecurity.com', 'display.dahuatech.com'].includes(target.hostname) ||
    target.username || target.password || target.port
  ) {
    throw new Error('Invalid display URL');
  }

  const match = target.pathname.match(
    /^\/(business|consumer)\/en\/products\/productdetail\/?$/i
  );

  if (!match) {
    throw new Error('Unsupported display product path');
  }

  const site = match[1].toLowerCase();

  const productId = target.searchParams.get('product_id');

  if (!productId || !/^\d{1,15}$/.test(productId)) {
    throw new Error('Invalid display product ID');
  }

  const key = 'display:' + site + ':' + productId;
  const cached = cacheGet(key);
  if (cached) return cached;

  const api = new URL(
    'https://display.dahuatech.com/frontInterface/product/detail/lan/en/site/' + site
  );

  api.searchParams.set('product_id', productId);

  const raw = await fetchHtml(api.href, 20000);
  const json = JSON.parse(raw);
  const p = json.data?.product;

  if (json.status !== '00' || !p) {
    throw new Error('Display product not found');
  }

  const groups = [
    { id: 'datasheet', label: 'Datasheet', files: [] },
    { id: 'manual', label: 'User Manual', files: [] },
    { id: 'firmware', label: 'Firmware', files: [] },
    { id: 'drivers', label: 'Drivers', files: [] },
    { id: 'bios', label: 'BIOS', files: [] },
    {
      id: 'other',
      label: 'Drawings & other documents',
      files: [],
      collapsed: true
    }
  ];

  const seen = new Set();

  for (const [category, items] of Object.entries(p.download || {})) {
    if (!Array.isArray(items)) continue;

    for (const item of items) {
      if (!item.download_download) continue;

      if (
        item.download_class === 'images' ||
        /^(png|jpg|jpeg|webp|gif|svg)$/i.test(item.download_type || '')
      ) continue;

      let u;

      try {
        u = new URL(item.download_download);
      } catch {
        continue;
      }

      if (
        u.protocol !== 'https:' ||
        u.hostname !== 'materialfile.dahuasecurity.com' ||
        u.username || u.password || u.port ||
        seen.has(u.href)
      ) continue;

      seen.add(u.href);

      const name =
        item.download_name ||
        u.pathname.split('/').pop() ||
        'File';

      let groupId = 'other';
      let tag = 'Document';

      if (category === '1') {
        groupId = 'datasheet';
        tag = 'Datasheet';
      } else if (category === '2') {
        groupId = 'manual';
        tag = 'User Manual';
      } else if (category === '3') {
        tag = 'Drawing';
      } else if (category === '4') {
        tag = 'A&E Document';
      } else if (
        site === 'consumer' &&
        /bios|uefi/i.test(name + ' ' + u.pathname)
      ) {
        groupId = 'bios';
        tag = 'BIOS';
      } else if (
        site === 'consumer' &&
        /driver/i.test(name + ' ' + u.pathname)
      ) {
        groupId = 'drivers';
        tag = 'Driver';
      } else if (
        /\bfirmware\b/i.test(name) ||
        /\/firmware\//i.test(u.pathname)
      ) {
        groupId = 'firmware';
        tag = 'Firmware';
      }

      const meta = fileMeta(u.href, name);

      const file = withSizeHint({
        ...meta,
        name,
        desc: name,
        date: item.post_date || '',
        tag
      });

      file.language = item.download_language || '';

      groups.find(g => g.id === groupId).files.push(file);
    }
  }

  const activeGroups = groups.filter(g => g.files.length);

  const data = {
    model: p.product_name || mapping.model,
    title: p.product_description || '',
    image: p.product_image || '',
    url: target.href,
    sourceUrl: target.href,
    external: true,
    domain: site === 'consumer' ? 'display-consumer' : 'display',
    discontinued: String(p.is_eol) === '1',
    groups: activeGroups,
    marketing: [],
    all: activeGroups.flatMap(g => g.files)
  };

  cacheSet(key, data);

  console.log(
    '[display]',
    data.model,
    data.all.length + ' files'
  );

  return data;
}

async function getExternalDownloads(mapping) {
  const externalTarget = new URL(mapping.url);

  if (
    ['display.dahuasecurity.com', 'display.dahuatech.com'].includes(externalTarget.hostname) &&
    /^\/(business|consumer)\/en\/products\/productdetail\/?$/i.test(externalTarget.pathname)
  ) {
    return await getDisplayDownloads(mapping);
  }

  if (['transmission.dahuasecurity.com', 'transmission.dahuatech.com'].includes(new URL(mapping.url).hostname)) {
    try {
      return await getTransmissionDownloads(mapping);
    } catch (err) {
      console.error('[transmission]', err.message);
      throw err;
    }
  }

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

/* ============================================================
   V4.9 - SMB SOLUTION DISCOVERY ENGINE
   ============================================================ */

const SMB_BASE =
  'https://www.dahuatech.com/solutions/smb-solutions';

const SMB_SCENARIOS = new Set([
  'factories',
  'school',
  'hotels'
]);

function smbText(value = '') {
  return decode(String(value))
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function smbAttr(tag, name) {
  const attributes = String(tag).matchAll(
    /(?:^|\s)([^\s=<>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  );

  for (const item of attributes) {
    if (item[1].toLowerCase() === name.toLowerCase()) {
      return decode(item[2] ?? item[3] ?? '');
    }
  }

  return '';
}

function smbName(slug) {
  return slug
    .split('-')
    .map(w => {
      if (['ai', 'eas', 'smb'].includes(w)) {
        return w.toUpperCase();
      }
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(' ');
}

function smbParseCatalog(html) {
  const found = new Map();

  for (const m of html.matchAll(/<a\b[^>]*>/gi)) {
    const href = smbAttr(m[0], 'href');
    if (!href) continue;

    try {
      const u = new URL(href, SMB_BASE);

      if (
        u.protocol !== 'https:' ||
        u.hostname !== 'www.dahuatech.com' ||
        u.username || u.password || u.port
      ) continue;

      const prefix = '/solutions/smb-solutions/';

      if (!u.pathname.startsWith(prefix)) continue;

      const slug = decodeURIComponent(
        u.pathname.slice(prefix.length)
      ).replace(/\/$/, '');

      if (!/^[a-z0-9&-]{1,100}$/.test(slug)) continue;

      const id = slug
        .replace(/&/g, 'and')
        .replace(/-+/g, '-');

      found.set(id, {
        id,
        slug,
        name: smbName(slug),
        category: SMB_SCENARIOS.has(slug)
          ? 'scenario'
          : 'application',
        url: SMB_BASE + '/' + slug
      });

    } catch {
      continue;
    }
  }

  return [...found.values()].sort(
    (a, b) => a.name.localeCompare(b.name)
  );
}

function smbDocumentCategory(name) {
  if (/deployment|implementation/i.test(name))
    return 'Deployment Manual';

  if (/installation|configuration/i.test(name))
    return 'Installation & Configuration';

  if (/selection.list|product.list|bom/i.test(name))
    return 'Product Selection List';

  if (/promotion|presentation|marketing/i.test(name))
    return 'Promotion PPT';

  if (/brochure|leaflet|flyer/i.test(name))
    return 'Brochure';

  if (/datasheet|data.sheet/i.test(name))
    return 'Datasheet';

  if (/manual|guide/i.test(name))
    return 'Manual & Guide';

  return 'Other Documents';
}

function smbParseDocuments(html, sourceUrl) {
  const found = new Map();

  const anchors = html.matchAll(
    /<a\b([^>]*\sclass\s*=\s*(?:"[^"]*\bdownload-item\b[^"]*"|'[^']*\bdownload-item\b[^']*')[^>]*)>([\s\S]*?)<\/a>/gi
  );

  for (const m of anchors) {
    const attrs = m[1];
    const body = m[2];

    const classes = smbAttr(attrs, 'class');

    if (!classes.split(/\s+/).includes('download-item'))
      continue;

    const href = smbAttr(attrs, 'href');

    if (!href) continue;

    try {
      const u = new URL(href, sourceUrl);

      if (
        u.protocol !== 'https:' ||
        u.hostname !== 'materialfile.dahuasecurity.com' ||
        u.username || u.password || u.port
      ) continue;

      const ext = u.pathname.match(
        /\.(pdf|pptx?|docx?|xlsx?|zip|rar|7z)$/i
      );

      if (!ext) continue;

      const desc = body.match(
        /<span\b[^>]*class="[^"]*\bdesc\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i
      );

      const filename = decodeURIComponent(
        u.pathname.split('/').pop()
      );

      const name = smbText(
        smbAttr(attrs, 'title') ||
        desc?.[1] ||
        filename
      );

      const date = body.match(
        /\b(\d{4}-\d{2}-\d{2})\b/
      );

      u.hash = '';

      found.set(u.href, {
        name,
        filename,
        url: u.href,
        format: ext[1].toUpperCase(),
        date: date ? date[1] : '',
        category: smbDocumentCategory(name)
      });

    } catch {
      continue;
    }
  }

  return [...found.values()];
}

/* END V4.9 SMB DISCOVERY ENGINE */

/* ============================================================
   V4.9 - SMB PERSISTENT CACHE
   ============================================================ */

const SMB_CACHE_TTL = 6 * 60 * 60 * 1000;
const SMB_RETRY_DELAY = 60 * 1000;
const SMB_CACHE_FILE = 'smb-cache.json';

const smbPending = new Map();
const smbFailures = new Map();

function smbReadCache() {
  const data = readJson(SMB_CACHE_FILE, {});

  return data && typeof data === 'object' &&
    !Array.isArray(data) ? data : {};
}

function smbSaveCache(key, value) {
  const cache = smbReadCache();

  cache[key] = {
    updatedAt: Date.now(),
    value
  };

  return writeJson(SMB_CACHE_FILE, cache);
}

async function smbCached(key, loader, force = false) {
  const cached = smbReadCache()[key];
  const now = Date.now();

  if (
    cached &&
    !force && now - cached.updatedAt < SMB_CACHE_TTL
  ) {
    return {
      ...cached.value,
      updatedAt: cached.updatedAt,
      stale: false,
      cached: true
    };
  }

  if (smbPending.has(key)) {
    return smbPending.get(key);
  }

  if (
    !force && now - (smbFailures.get(key) || 0) <
    SMB_RETRY_DELAY
  ) {
    if (cached) {
      return {
        ...cached.value,
        updatedAt: cached.updatedAt,
        stale: true,
        cached: true
      };
    }

    throw new Error('SMB service retry cooldown');
  }

  const task = (async () => {
    try {
      const value = await loader();

      const saved = smbSaveCache(key, value);

      smbFailures.delete(key);

      return {
        ...value,
        updatedAt: Date.now(),
        stale: false,
        cached: false,
        persisted: saved
      };

    } catch (err) {
      smbFailures.set(key, Date.now());

      console.error('[smb-cache]', key, err.message);

      if (cached) {
        return {
          ...cached.value,
          updatedAt: cached.updatedAt,
          stale: true,
          cached: true
        };
      }

      throw err;
    }
  })();

  smbPending.set(key, task);

  try {
    return await task;
  } finally {
    smbPending.delete(key);
  }
}

async function smbGetCatalog(force = false) {
  return smbCached('catalog', async () => {
    const html = await fetchHtml(SMB_BASE);
    const solutions = smbParseCatalog(html);

    /* V4.9 SMB PARSER SAFETY */

    if (!/<\/html\s*>/i.test(html)) {
      throw new Error('Incomplete SMB catalog page');
    }

    const previousCatalog =
      smbReadCache().catalog?.value;

    const previousSolutions = [
      ...(previousCatalog?.applications || []),
      ...(previousCatalog?.scenarios || [])
    ];

    const minimumExpected = 18;

    if (solutions.length < minimumExpected) {
      throw new Error(
        'Incomplete SMB catalog: ' +
        solutions.length + ' solutions detected'
      );
    }

    const currentIds = new Set(
      solutions.map(item => item.id)
    );

    const missingScenarios = [...SMB_SCENARIOS].filter(
      id => !currentIds.has(id)
    );

    if (missingScenarios.length) {
      throw new Error(
        'SMB catalog missing expected scenarios: ' +
        missingScenarios.join(', ')
      );
    }

    const missingPrevious = previousSolutions.filter(
      item => !currentIds.has(item.id)
    );

    if (missingPrevious.length) {
      throw new Error(
        'Previously cached SMB solutions missing: ' +
        missingPrevious.map(item => item.id).join(', ')
      );
    }

    /* END V4.9 SMB PARSER SAFETY */

    return {
      sourceUrl: SMB_BASE,
      total: solutions.length,
      applications: solutions.filter(
        s => s.category === 'application'
      ),
      scenarios: solutions.filter(
        s => s.category === 'scenario'
      )
    };
  }, force);
}

async function smbGetSolution(id, force = false) {
  const catalog = await smbGetCatalog();

  const solution = [
    ...catalog.applications,
    ...catalog.scenarios
  ].find(s => s.id === id);

  if (!solution) return null;

  return smbCached('solution:' + id, async () => {
    const html = await fetchHtml(solution.url);

    if (!/<\/html\s*>/i.test(html)) {
      throw new Error('Incomplete SMB page');
    }

    const documents = smbParseDocuments(
      html,
      solution.url
    );


    // Protect previously valid documents from extraction failures.
    const previous = smbReadCache()['solution:' + id]?.value;

    if (
      documents.length === 0 &&
      (
        previous?.total > 0 ||
        /class\s*=\s*["'][^"']*\bdownload-item\b/i.test(html)
      )
    ) {
      throw new Error('Unexpected empty SMB document extraction');
    }

    // Known pages currently without dedicated downloads.
    const knownEmpty = new Set([
      'factories',
      'hotels',
      'school',
      'precautionary-fire-prevention'
    ]);

    if (
      documents.length === 0 &&
      !knownEmpty.has(solution.slug)
    ) {
      throw new Error('SMB documents could not be verified');
    }

    const groups = new Map();

    for (const doc of documents) {
      if (!groups.has(doc.category)) {
        groups.set(doc.category, []);
      }

      groups.get(doc.category).push(doc);
    }

    return {
      solution,
      sourceUrl: solution.url,
      total: documents.length,
      groups: [...groups.entries()].map(
        ([label, files]) => ({ label, files })
      ),
      documents
    };
  }, force);
}

/* END V4.9 SMB PERSISTENT CACHE */

/* ============================================================
   V4.9 - SMB PUBLIC API
   ============================================================ */

app.get('/api/smb/catalog', rateLimit, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  try {
    const catalog = await smbGetCatalog();
    return res.json(catalog);

  } catch (err) {
    console.error('[smb-catalog]', err.message);

    return res.status(502).json({
      error: 'SMB solution catalog is temporarily unavailable.'
    });
  }
});

app.get('/api/smb/solution', rateLimit, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const id = typeof req.query.id === 'string'
    ? req.query.id.trim().toLowerCase()
    : '';

  if (!/^[a-z0-9-]{1,110}$/.test(id)) {
    return res.status(400).json({
      error: 'Invalid SMB solution ID.'
    });
  }

  try {
    const result = await smbGetSolution(id);

    if (!result) {
      return res.status(404).json({
        error: 'SMB solution not found.'
      });
    }

    return res.json({
      ...result,
      message: result.total === 0
        ? 'No dedicated downloadable documents are currently published for this solution.'
        : ''
    });

  } catch (err) {
    console.error('[smb-solution]', id, err.message);

    return res.status(502).json({
      error: 'Solution documents are temporarily unavailable. Please try again.'
    });
  }
});

/* END V4.9 SMB PUBLIC API */

/* ============================================================
   V4.9 - SMB ADMIN MANAGEMENT
   ============================================================ */

let smbAdminRefreshing = false;

function smbAdminAuthorized(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const key = String(req.headers['x-admin-key'] || '');

  if (!process.env.ADMIN_KEY || key !== process.env.ADMIN_KEY) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }

  return true;
}

function smbAdminStatus() {
  const cache = smbReadCache();
  const entry = cache.catalog;
  const catalog = entry?.value;

  const applications = catalog?.applications || [];
  const scenarios = catalog?.scenarios || [];

  const now = Date.now();

  const solutions = [
    ...applications,
    ...scenarios
  ].map(solution => {
    const item = cache['solution:' + solution.id];

    return {
      id: solution.id,
      name: solution.name,
      category: solution.category,
      total: item ? item.value.total : null,
      updatedAt: item?.updatedAt || null,
      status: !item
        ? 'Not cached'
        : now - item.updatedAt >= SMB_CACHE_TTL
          ? 'Expired'
          : 'Fresh'
    };
  });

  const checked = solutions.filter(s => s.total !== null);

  return {
    totalSolutions: solutions.length,
    applications: applications.length,
    scenarios: scenarios.length,

    totalDocuments: checked.reduce(
      (sum, s) => sum + (Number(s.total) || 0), 0
    ),

    checkedSolutions: checked.length,

    withDocuments: checked.filter(
      s => s.total > 0
    ).length,

    withoutDocuments: checked.filter(
      s => s.total === 0
    ).length,

    uncheckedSolutions: solutions.length - checked.length,

    catalogUpdatedAt: entry?.updatedAt || null,

    catalogStatus: !entry
      ? 'Not cached'
      : now - entry.updatedAt >= SMB_CACHE_TTL
        ? 'Expired'
        : 'Fresh',

    cacheTTLHours: SMB_CACHE_TTL / 3600000,

    refreshing: smbAdminRefreshing,

    solutions
  };
}

app.get('/api/admin/smb-status', rateLimit, (req, res) => {
  if (!smbAdminAuthorized(req, res)) return;

  return res.json(smbAdminStatus());
});

app.post(
  '/api/admin/smb-refresh',
  rateLimit,
  express.json({ limit: '2kb' }),
  async (req, res) => {
    if (!smbAdminAuthorized(req, res)) return;

    if (smbAdminRefreshing) {
      return res.status(409).json({
        error: 'An SMB refresh is already running.'
      });
    }

    const target = typeof req.body?.target === 'string'
      ? req.body.target.trim()
      : '';

    if (
      target !== 'catalog' &&
      !/^[a-z0-9-]{1,110}$/.test(target)
    ) {
      return res.status(400).json({
        error: 'Invalid refresh target.'
      });
    }

    smbAdminRefreshing = true;

    try {
      const cache = smbReadCache();

      if (target !== 'catalog') {
        const catalog = await smbGetCatalog();

        const exists = [
          ...catalog.applications,
          ...catalog.scenarios
        ].some(s => s.id === target);

        if (!exists) {
          return res.status(404).json({
            error: 'Solution not found.'
          });
        }
      }

      const cacheKey = target === 'catalog'
        ? 'catalog'
        : 'solution:' + target;

      if (smbPending.has(cacheKey)) {
        return res.status(409).json({
          error: 'This resource is already refreshing.'
        });
      }


      /* V4.9 SMB SAFE REFRESH */
      // Keep saved documents and timestamps intact.
      // Replace the cache only after successful retrieval.

      smbFailures.delete(cacheKey);

      const result = target === 'catalog'
        ? await smbGetCatalog(true)
        : await smbGetSolution(target, true);

      if (!result || result.stale || result.persisted === false) {
        return res.status(502).json({
          error: 'Refresh unsuccessful. Previously saved data retained.'
        });
      }

      return res.json({
        ok: true,
        target,
        status: { ...smbAdminStatus(), refreshing: false }
      });

    } catch (err) {
      console.error('[smb-admin-refresh]', err.message);

      return res.status(502).json({
        error: 'SMB refresh temporarily unavailable.'
      });

    } finally {
      smbAdminRefreshing = false;
    }
  }
);

/* END V4.9 SMB ADMIN MANAGEMENT */

/* ============================================================
   V4.9 - SMB USAGE ANALYTICS
   ============================================================ */

const SMB_STATS_FILE = 'smb-stats.json';

function smbUsageStats() {
  const saved = readJson(SMB_STATS_FILE, {});

  return {
    totalViews: Number(saved?.totalViews) || 0,
    totalDownloads: Number(saved?.totalDownloads) || 0,
    applicationViews: Number(saved?.applicationViews) || 0,
    scenarioViews: Number(saved?.scenarioViews) || 0,
    bySolution: saved?.bySolution || {},
    byDocument: saved?.byDocument || {},
    updatedAt: saved?.updatedAt || null
  };
}

function smbTrackUsage(solution, action, document = null) {
  try {
    const stats = smbUsageStats();

    const id = solution.id;

    if (!Object.hasOwn(stats.bySolution, id)) {
      stats.bySolution[id] = {
        name: solution.name,
        category: solution.category,
        views: 0,
        downloads: 0
      };
    }

    const record = stats.bySolution[id];

    if (action === 'view') {
      stats.totalViews++;
      record.views++;

      if (solution.category === 'scenario') {
        stats.scenarioViews++;
      } else {
        stats.applicationViews++;
      }
    }

    if (action === 'download' && document) {
      stats.totalDownloads++;
      record.downloads++;

      const key = document.url;

      if (!Object.hasOwn(stats.byDocument, key)) {
        stats.byDocument[key] = {
          name: document.name,
          solution: solution.name,
          format: document.format,
          clicks: 0
        };
      }

      stats.byDocument[key].clicks++;
    }

    stats.updatedAt = Date.now();

    return writeJson(SMB_STATS_FILE, stats);

  } catch (err) {
    console.error('[smb-analytics]', err.message);
    return false;
  }
}

function smbFindCachedSolution(id) {
  const cache = smbReadCache();

  const catalog = cache.catalog?.value;

  if (!catalog) return null;

  const solution = [
    ...(catalog.applications || []),
    ...(catalog.scenarios || [])
  ].find(item => item.id === id);

  if (!solution) return null;

  return {
    solution,
    documents:
      cache['solution:' + id]?.value?.documents || []
  };
}

app.post('/api/smb/event', rateLimit, express.json({ limit: '8kb' }), (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const id = typeof req.body?.id === 'string'
    ? req.body.id
    : '';

  const action = req.body?.action;

  if (
    !/^[a-z0-9-]{1,110}$/.test(id) ||
    !['view', 'download'].includes(action)
  ) {
    return res.status(400).json({
      error: 'Invalid SMB event.'
    });
  }

  const cached = smbFindCachedSolution(id);

  if (!cached) {
    return res.status(404).json({
      error: 'Solution not found.'
    });
  }

  let document = null;

  if (action === 'download') {
    const url = typeof req.body?.url === 'string'
      ? req.body.url
      : '';

    document = cached.documents.find(
      item => item.url === url
    );

    if (!document) {
      return res.status(404).json({
        error: 'Document not found.'
      });
    }
  }

  const saved = smbTrackUsage(
    cached.solution,
    action,
    document
  );

  return res.status(saved ? 200 : 503).json({
    ok: saved
  });
});

app.get('/api/admin/smb-analytics', rateLimit, (req, res) => {
  if (!smbAdminAuthorized(req, res)) return;

  const stats = smbUsageStats();

  const solutions = Object.entries(stats.bySolution)
    .map(([id, item]) => ({ id, ...item }));

  const documents = Object.values(stats.byDocument);

  return res.json({
    totalViews: stats.totalViews,
    totalDownloads: stats.totalDownloads,
    applicationViews: stats.applicationViews,
    scenarioViews: stats.scenarioViews,
    updatedAt: stats.updatedAt,

    topViewedSolutions: [...solutions]
      .sort((a, b) => b.views - a.views)
      .slice(0, 10),

    topDownloadedSolutions: [...solutions]
      .sort((a, b) => b.downloads - a.downloads)
      .slice(0, 10),

    topDocuments: documents
      .sort((a, b) => b.clicks - a.clicks)
      .slice(0, 10)
  });
});

/* END V4.9 SMB USAGE ANALYTICS */





/* ============================================================
   V5.0 YOUTUBE CATALOG ENGINE
   ============================================================ */

const YT_CHANNEL_ID = 'UCa4-zS_l91UcXh53Be3A7eA';
const YT_UPLOADS_ID = 'UUa4-zS_l91UcXh53Be3A7eA';
const YT_CATALOG_FILE = 'youtube-catalog.json';

const YT_CACHE_TTL = 6 * 60 * 60 * 1000;
const YT_MAX_CACHE_AGE = 30 * 24 * 60 * 60 * 1000;
const YT_RETRY_DELAY = 5 * 60 * 1000;

let ytSyncPending = null;
let ytLastFailure = 0;
let ytLastError = '';

function ytValidVideoId(id) {
  return typeof id === 'string' &&
    /^[A-Za-z0-9_-]{11}$/.test(id);
}

async function ytApi(resource, params) {
  const allowed = new Set([
    'channels',
    'playlistItems',
    'playlists',
    'videos'
  ]);

  if (!allowed.has(resource)) {
    throw new Error('Invalid YouTube API resource');
  }

  const key = process.env.YOUTUBE_API_KEY;

  if (!key) {
    throw new Error('YouTube API is not configured');
  }

  const url = new URL(
    'https://www.googleapis.com/youtube/v3/' + resource
  );

  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, String(value));
  }

  let response;

  try {
    response = await fetch(url, {
      headers: {
        'Accept': 'application/json',
        'X-Goog-Api-Key': key
      },
      redirect: 'error',
      signal: AbortSignal.timeout(20000)
    });
  } catch {
    throw new Error('YouTube API connection failed');
  }

  if (!response.ok) {
    throw new Error('YouTube API HTTP ' + response.status);
  }

  const data = await response.json();

  if (!data || !Array.isArray(data.items)) {
    throw new Error('Invalid YouTube API response');
  }

  return data;
}


/* ============================================================
   V5.0 CATALOG MEMORY OPTIMIZATION
   ============================================================ */

const ytDiskMemory = new Map();

function ytInvalidateMemory(file) {
  ytDiskMemory.delete(file);

  if (file === YT_CATALOG_FILE) {
    ytSearchIndex = null;
  }
}

function ytReadCachedJson(file) {
  try {
    const target = path.join(DATA, file);
    const stat = fs.statSync(target);

    const signature = [
      stat.ino,
      stat.size,
      stat.mtimeMs,
      stat.ctimeMs
    ].join(':');

    const previous = ytDiskMemory.get(file);

    if (
      previous &&
      previous.signature === signature
    ) {
      return previous.value;
    }

    const value = readJson(file, null);

    if (!value) {
      ytInvalidateMemory(file);
      return null;
    }

    ytInvalidateMemory(file);

    ytDiskMemory.set(file, {
      signature,
      value
    });

    return value;

  } catch {
    ytInvalidateMemory(file);
    return null;
  }
}

function ytPruneMemory() {
  for (const [file, entry] of ytDiskMemory) {
    const updatedAt = entry.value?.updatedAt;
    const age = Date.now() - updatedAt;

    if (
      !Number.isFinite(updatedAt) ||
      age < 0 ||
      age >= YT_MAX_CACHE_AGE
    ) {
      ytInvalidateMemory(file);
    }
  }
}

/* END V5.0 CATALOG MEMORY OPTIMIZATION */

function ytReadCatalog() {
  const catalog = ytReadCachedJson(YT_CATALOG_FILE);

  if (!catalog ||
      catalog.channelId !== YT_CHANNEL_ID ||
      !Array.isArray(catalog.videos) ||
      !Number.isFinite(catalog.updatedAt)) {
    return null;
  }

  const age = Date.now() - catalog.updatedAt;

  if (age < 0 || age >= YT_MAX_CACHE_AGE) {
    return null;
  }

  return catalog;
}

function ytThumbnail(thumbnails) {
  for (const size of [
    'maxres', 'standard', 'high', 'medium', 'default'
  ]) {
    const value = thumbnails?.[size]?.url;

    if (!value) continue;

    try {
      const url = new URL(value);

      if (url.protocol === 'https:' &&
          !url.username &&
          !url.password &&
          !url.port &&
          ['i.ytimg.com', 'img.youtube.com'].includes(
            url.hostname
          )) {
        return url.href;
      }
    } catch {}
  }

  return '';
}

async function ytBuildCatalog() {
  const channelData = await ytApi('channels', {
    part: 'snippet,contentDetails',
    id: YT_CHANNEL_ID
  });

  const channel = channelData.items.find(
    item => item.id === YT_CHANNEL_ID
  );

  if (!channel ||
      channel.contentDetails?.relatedPlaylists?.uploads
        !== YT_UPLOADS_ID) {
    throw new Error('YouTube channel verification failed');
  }

  const ids = new Set();
  const seenTokens = new Set();

  let pageToken = '';
  let pages = 0;

  do {
    if (++pages > 200) {
      throw new Error('YouTube pagination limit exceeded');
    }

    const params = {
      part: 'contentDetails',
      playlistId: YT_UPLOADS_ID,
      maxResults: 50
    };

    if (pageToken) {
      params.pageToken = pageToken;
    }

    const page = await ytApi('playlistItems', params);

    for (const item of page.items) {
      const id = item.contentDetails?.videoId;

      if (ytValidVideoId(id)) {
        ids.add(id);
      }
    }

    pageToken = page.nextPageToken || '';

    if (pageToken) {
      if (seenTokens.has(pageToken)) {
        throw new Error('Repeated YouTube pagination token');
      }

      seenTokens.add(pageToken);
    }

  } while (pageToken);

  if (!ids.size) {
    throw new Error('YouTube uploads playlist is empty');
  }

  const videoIds = [...ids];
  const videos = [];

  for (let i = 0; i < videoIds.length; i += 50) {
    const batch = videoIds.slice(i, i + 50);
    const requested = new Set(batch);

    const result = await ytApi('videos', {
      part: 'snippet,contentDetails,status',
      id: batch.join(','),
      maxResults: 50
    });

    for (const item of result.items) {
      const snippet = item.snippet || {};
      const status = item.status || {};

      if (!requested.has(item.id) ||
          !ytValidVideoId(item.id) ||
          snippet.channelId !== YT_CHANNEL_ID ||
          status.privacyStatus !== 'public') {
        continue;
      }

      videos.push({
        id: item.id,
        title: String(snippet.title || '').slice(0, 300),
        description: String(
          snippet.description || ''
        ).slice(0, 5000),
        tags: Array.isArray(snippet.tags)
          ? snippet.tags.slice(0, 100).map(
              tag => String(tag).slice(0, 150)
            )
          : [],
        publishedAt: snippet.publishedAt || '',
        thumbnail: ytThumbnail(snippet.thumbnails),
        duration: item.contentDetails?.duration || '',
        embeddable: status.embeddable === true,
        defaultLanguage: snippet.defaultLanguage || '',
        defaultAudioLanguage:
          snippet.defaultAudioLanguage || ''
      });
    }
  }

  const uniqueVideos = [
    ...new Map(
      videos.map(video => [video.id, video])
    ).values()
  ];

  if (!uniqueVideos.length) {
    throw new Error('No public channel videos returned');
  }

  uniqueVideos.sort((a, b) =>
    b.publishedAt.localeCompare(a.publishedAt)
  );

  return {
    schemaVersion: 1,
    channelId: YT_CHANNEL_ID,
    channelTitle: String(
      channel.snippet?.title || 'Dahua Technical Engineer'
    ),
    uploadsPlaylistId: YT_UPLOADS_ID,
    updatedAt: Date.now(),
    totalUploads: videoIds.length,
    totalVideos: uniqueVideos.length,
    videos: uniqueVideos
  };
}

async function ytSyncCatalog(force = false) {
  if (ytSyncPending) {
    return ytSyncPending;
  }

  const cached = ytReadCatalog();

  if (!force &&
      cached &&
      Date.now() - cached.updatedAt < YT_CACHE_TTL) {
    return cached;
  }

  if (!force &&
      Date.now() - ytLastFailure < YT_RETRY_DELAY) {
    if (cached) return cached;

    throw new Error('YouTube synchronization cooling down');
  }

  ytSyncPending = (async () => {
    try {
      const catalog = await ytBuildCatalog();

      if (!writeJson(YT_CATALOG_FILE, catalog)) {
        throw new Error('YouTube catalog storage failed');
      }

      ytLastFailure = 0;
      ytLastError = '';

      console.log(
        '[youtube] Catalog synchronized:',
        catalog.totalVideos,
        'public videos'
      );

      return catalog;

    } catch (err) {
      ytLastFailure = Date.now();
      ytLastError = String(
        err.message || 'Synchronization failed'
      ).slice(0, 200);

      console.error('[youtube]', ytLastError);

      if (!force) {
        const fallback = ytReadCatalog();

        if (fallback) return fallback;
      }

      throw new Error(ytLastError);
    }
  })();

  try {
    return await ytSyncPending;
  } finally {
    ytSyncPending = null;
  }
}

/* END V5.0 YOUTUBE CATALOG ENGINE */

/* ============================================================
   V5.0 YOUTUBE CACHE SCHEDULER
   ============================================================ */

const YT_CHECK_INTERVAL = 15 * 60 * 1000;
const YT_STARTUP_DELAY = 5000;

let ytSchedulerStarted = false;

function ytRemoveExpiredCatalog() {
  const target = path.join(DATA, YT_CATALOG_FILE);

  if (!fs.existsSync(target)) {
    return;
  }

  const catalog = readJson(YT_CATALOG_FILE, null);

  const valid =
    catalog &&
    catalog.channelId === YT_CHANNEL_ID &&
    Array.isArray(catalog.videos) &&
    Number.isFinite(catalog.updatedAt);

  const age = valid
    ? Date.now() - catalog.updatedAt
    : Infinity;

  if (!valid ||
      age < 0 ||
      age >= YT_MAX_CACHE_AGE) {

    try {
      fs.unlinkSync(target);

      console.log(
        '[youtube] Expired or invalid catalog removed'
      );

    } catch {
      console.error(
        '[youtube] Catalog cleanup failed'
      );
    }
  }
}

async function ytBackgroundRefresh() {
  ytPruneMemory();
  ytPruneTrending();
  ytRemoveExpiredCatalog();
  ytRemoveExpiredPlaylists();

  if (!process.env.YOUTUBE_API_KEY) {
    return;
  }

  try {
    await ytSyncCatalog(false);

    try {
      await ytSyncPlaylists(false);
    } catch {
      console.warn(
        '[youtube] Playlist refresh unavailable'
      );
    }

  } catch {
    console.warn(
      '[youtube] Background refresh unavailable'
    );
  }
}

function ytStartScheduler() {
  if (ytSchedulerStarted) {
    return;
  }

  ytSchedulerStarted = true;

  const startupTimer = setTimeout(() => {
    void ytBackgroundRefresh();
  }, YT_STARTUP_DELAY);

  startupTimer.unref();

  const refreshTimer = setInterval(() => {
    void ytBackgroundRefresh();
  }, YT_CHECK_INTERVAL);

  refreshTimer.unref();

  console.log(
    '[youtube] Cache scheduler initialized'
  );
}

/* END V5.0 YOUTUBE CACHE SCHEDULER */

/* ============================================================
   V5.0 TUTORIAL API ENDPOINTS
   ============================================================ */

function ytPublicVideo(video) {
  return {
    id: video.id,
    title: video.title,
    description: video.description,
    publishedAt: video.publishedAt,
    thumbnail: video.thumbnail,
    duration: video.duration,
    embeddable: video.embeddable,
    defaultLanguage: video.defaultLanguage,
    defaultAudioLanguage: video.defaultAudioLanguage,
    youtubeUrl:
      'https://www.youtube.com/watch?v=' + video.id,
    shareUrl:
      'https://dahuatech.pk/tutorials/' + video.id
  };
}

function ytCatalogStatus() {
  const catalog = ytReadCatalog();

  const age = catalog
    ? Date.now() - catalog.updatedAt
    : null;

  return {
    channelId: YT_CHANNEL_ID,
    channelTitle:
      catalog?.channelTitle || 'Dahua Technical Engineer',
    configured: Boolean(process.env.YOUTUBE_API_KEY),
    totalVideos: catalog?.videos.length || 0,
    totalUploads: catalog?.totalUploads || 0,
    embeddableVideos: catalog
      ? catalog.videos.filter(v => v.embeddable).length
      : 0,
    updatedAt: catalog?.updatedAt || null,
    cacheAgeMs: age,
    cacheTTL: YT_CACHE_TTL,
    cacheStatus: !catalog
      ? 'Not cached'
      : age < YT_CACHE_TTL
        ? 'Fresh'
        : 'Stale',
    refreshing: Boolean(ytSyncPending),
    lastError: ytLastError || null,
    lastFailure: ytLastFailure || null
  };
}

function ytCatalogForRequest() {
  const catalog = ytReadCatalog();

  if (!catalog ||
      Date.now() - catalog.updatedAt >= YT_CACHE_TTL) {

    if (process.env.YOUTUBE_API_KEY &&
        !ytSyncPending &&
        Date.now() - ytLastFailure >= YT_RETRY_DELAY) {

      void ytSyncCatalog(false).catch(() => {});
    }
  }

  return catalog;
}

app.get('/api/tutorials/catalog', rateLimit, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const catalog = ytCatalogForRequest();

  if (!catalog) {
    res.setHeader('Retry-After', '30');

    return res.status(503).json({
      error: 'Tutorial catalog is not ready.',
      refreshing: Boolean(ytSyncPending)
    });
  }

  const rawLimit = req.query.limit;
  const rawOffset = req.query.offset;

  if ((rawLimit !== undefined &&
       (typeof rawLimit !== 'string' ||
        !/^\d{1,3}$/.test(rawLimit))) ||
      (rawOffset !== undefined &&
       (typeof rawOffset !== 'string' ||
        !/^\d{1,6}$/.test(rawOffset)))) {

    return res.status(400).json({
      error: 'Invalid pagination parameters'
    });
  }

  const limit = Math.min(
    50,
    Math.max(1, Number(rawLimit || 24))
  );

  const offset = Number(rawOffset || 0);

  const videos = catalog.videos
    .slice(offset, offset + limit)
    .map(ytPublicVideo);

  res.json({
    channelId: YT_CHANNEL_ID,
    channelTitle: catalog.channelTitle,
    totalVideos: catalog.videos.length,
    updatedAt: catalog.updatedAt,
    stale: Date.now() - catalog.updatedAt >= YT_CACHE_TTL,
    refreshing: Boolean(ytSyncPending),
    offset,
    limit,
    hasMore: offset + videos.length < catalog.videos.length,
    videos
  });
});

app.get('/api/tutorials/video', rateLimit, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const id = req.query.id;

  if (!ytValidVideoId(id)) {
    return res.status(400).json({
      error: 'Invalid video ID'
    });
  }

  const catalog = ytCatalogForRequest();

  if (!catalog) {
    return res.status(503).json({
      error: 'Tutorial catalog is not ready.',
      refreshing: Boolean(ytSyncPending)
    });
  }

  const video = catalog.videos.find(
    item => item.id === id
  );

  if (!video) {
    return res.status(404).json({
      error: 'Video not found in tutorial catalog'
    });
  }

  res.json({
    video: ytPublicVideo(video)
  });
});

app.get(
  '/api/admin/tutorials-status',
  rateLimit,
  (req, res) => {

    if (!smbAdminAuthorized(req, res)) return;

    res.json(ytCatalogStatus());
  }
);

app.post(
  '/api/admin/tutorials-refresh',
  rateLimit,
  (req, res) => {

    if (!smbAdminAuthorized(req, res)) return;

    if (!process.env.YOUTUBE_API_KEY) {
      return res.status(503).json({
        error: 'YouTube API is not configured'
      });
    }

    if (ytSyncPending) {
      return res.status(409).json({
        error: 'Synchronization already in progress'
      });
    }

    if (Date.now() - ytLastFailure < YT_RETRY_DELAY) {
      return res.status(429).json({
        error: 'Synchronization is cooling down'
      });
    }

    const catalog = ytReadCatalog();

    if (catalog &&
        Date.now() - catalog.updatedAt < 60000) {
      return res.status(429).json({
        error: 'Catalog was recently synchronized'
      });
    }

    void ytSyncCatalog(true).catch(() => {});

    res.status(202).json({
      accepted: true,
      refreshing: Boolean(ytSyncPending),
      message: 'YouTube catalog synchronization started'
    });
  }
);

/* END V5.0 TUTORIAL API ENDPOINTS */

/* ============================================================
   V5.0 TUTORIAL FUZZY SEARCH ENGINE
   ============================================================ */

const YT_SYNONYMS = [
  ['anpr', 'lpr', 'number plate recognition',
    'license plate recognition'],
  ['acs', 'access control'],
  ['vdp', 'video door phone', 'video intercom'],
  ['dmss', 'mobile app', 'mobile surveillance'],
  ['dolynk', 'do lynk', 'dolink'],
  ['wizcolor', 'wiz colour', 'wiz color'],
  ['acupick', 'acu pick'],
  ['smartpss', 'smart pss'],
  ['firmware', 'firmwear', 'firmware upgrade'],
  ['password reset', 'reset password',
    'forgot password'],
  ['face recognition', 'facial recognition'],
  ['two way talk', 'two way audio',
    'bidirectional audio'],
  ['attendance', 'time attendance', 'fact'],
  ['ev charger', 'ev charging', 'evse',
    'electric vehicle charging'],
  ['smd', 'smart motion detection'],
  ['smd', 'led display', 'led smd'],
  ['ifp', 'interactive flat panel', 'deephub'],
  ['ptz', 'pan tilt zoom', 'speed dome'],
  ['ipc', 'ip camera', 'network camera'],
  ['nvr', 'network video recorder'],
  ['xvr', 'dvr', 'digital video recorder'],
  ['wifi', 'wi fi', 'wireless camera'],
  ['p2p', 'peer to peer'],
  ['pos', 'point of sale'],
  ['ivss', 'intelligent video surveillance server'],
  ['dss', 'digital surveillance system'],
  ['offline camera', 'camera offline'],
  ['video wall', 'videowall'],
  ['solar camera', 'solar powered camera']
];

function ytNormalize(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function ytCompact(value) {
  return ytNormalize(value).replace(/\s+/g, '');
}

function ytTokens(value) {
  return [
    ...new Set(
      ytNormalize(value)
        .split(' ')
        .filter(Boolean)
    )
  ];
}

function ytExpandQuery(query) {
  const normalized = ytNormalize(query);
  const padded = ' ' + normalized + ' ';
  const terms = new Set([normalized]);

  for (const group of YT_SYNONYMS) {
    const matches = group.filter(term =>
      padded.includes(' ' + ytNormalize(term) + ' ')
    );

    for (const match of matches) {
      const phrase = ' ' + ytNormalize(match) + ' ';

      for (const alternative of group) {
        terms.add(
          padded.replace(
            phrase,
            ' ' + ytNormalize(alternative) + ' '
          ).trim()
        );
      }
    }
  }

  return [...terms].filter(Boolean).slice(0, 20);
}


/* ============================================================
   V5.0 FUZZY SEARCH CPU OPTIMIZATION
   ============================================================ */

const YT_DISTANCE_MEMO_LIMIT = 50000;

function ytEditDistance(a, b, maxDistance = 2) {
  if (a === b) return 0;

  const n = a.length;
  const m = b.length;

  if (Math.abs(n - m) > maxDistance) {
    return maxDistance + 1;
  }

  const outside = maxDistance + 1;

  let previous = new Int16Array(m + 1);
  let current = new Int16Array(m + 1);

  previous.fill(outside);

  for (
    let j = 0;
    j <= Math.min(m, maxDistance);
    j++
  ) {
    previous[j] = j;
  }

  for (let i = 1; i <= n; i++) {
    current.fill(outside);

    current[0] = i;

    const start = Math.max(
      1, i - maxDistance
    );

    const end = Math.min(
      m, i + maxDistance
    );

    for (let j = start; j <= end; j++) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] +
          (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }

    const swap = previous;
    previous = current;
    current = swap;
  }

  return Math.min(
    previous[m],
    outside
  );
}

function ytMemoDistance(
  token,
  candidate,
  maxDistance,
  memo
) {
  const key =
    maxDistance + '\u0000' +
    token + '\u0000' +
    candidate;

  const cached = memo.get(key);

  if (cached !== undefined) {
    return cached;
  }

  const distance = ytEditDistance(
    token,
    candidate,
    maxDistance
  );

  if (memo.size < YT_DISTANCE_MEMO_LIMIT) {
    memo.set(key, distance);
  }

  return distance;
}

function ytPrepareSearchTerm(term) {
  const query = ytNormalize(term);

  return {
    query,
    compact: ytCompact(query),
    tokens: ytTokens(query)
  };
}

/* END V5.0 FUZZY SEARCH CPU OPTIMIZATION */

let ytSearchIndex = null;

function ytGetSearchIndex(catalog) {
  if (ytSearchIndex &&
      ytSearchIndex.updatedAt === catalog.updatedAt) {
    return ytSearchIndex.entries;
  }

  const entries = catalog.videos.map(video => {
    const title = ytNormalize(video.title);

    const tags = ytNormalize(
      Array.isArray(video.tags)
        ? video.tags.join(' ')
        : ''
    );

    const description = ytNormalize(video.description);

    return {
      video,
      title,
      tags,
      description,
      compactTitle: ytCompact(title),
      compactTags: ytCompact(tags),
      titleTokens: new Set(ytTokens(title)),
      tagTokens: new Set(ytTokens(tags)),
      descriptionTokens: new Set(
        ytTokens(description)
      ),
      fuzzyTokens: ytTokens(title + ' ' + tags)
        .filter(token =>
          token.length >= 4 &&
          token.length <= 40
        )
        .slice(0, 160)
    };
  });

  ytSearchIndex = {
    updatedAt: catalog.updatedAt,
    entries
  };

  return entries;
}

function ytScoreTerm(entry, prepared, distanceMemo) {
  const { query, compact, tokens } = prepared;

  if (!query || !tokens.length) return 0;

  let score = 0;
  let matched = 0;

  if (entry.title === query) {
    score += 180;
  } else if (entry.title.includes(query)) {
    score += 100;
  }

  if (compact.length >= 5 &&
      entry.compactTitle.includes(compact)) {
    score += /\d/.test(compact) ? 110 : 65;
  }

  if (entry.tags.includes(query)) {
    score += 45;
  }

  if (compact.length >= 5 &&
      /\d/.test(compact) &&
      entry.compactTags.includes(compact)) {
    score += 70;
  }

  if (entry.description.includes(query)) {
    score += 15;
  }

  for (const token of tokens) {
    let tokenScore = 0;

    if (entry.titleTokens.has(token)) {
      tokenScore = 28;

    } else if (entry.tagTokens.has(token)) {
      tokenScore = 20;

    } else if (entry.descriptionTokens.has(token)) {
      tokenScore = 7;

    } else if (token.length >= 4 &&
               token.length <= 40) {

      const maxDistance =
        token.length >= 8 ? 2 : 1;

      for (const candidate of entry.fuzzyTokens) {
        if (/\d/.test(token) || /\d/.test(candidate)) {
          continue;
        }

        if (Math.abs(
          token.length - candidate.length
        ) > maxDistance) {
          continue;
        }

        const distance = ytMemoDistance(
          token,
          candidate,
          maxDistance,
          distanceMemo
        );

        if (distance <= maxDistance) {
          tokenScore = Math.max(
            tokenScore,
            distance === 1 ? 12 : 6
          );

          if (tokenScore === 12) break;
        }
      }
    }

    if (tokenScore > 0) {
      matched++;
      score += tokenScore;
    }
  }

  const compactModelMatch =
    compact.length >= 5 &&
    /\d/.test(compact) &&
    (
      entry.compactTitle.includes(compact) ||
      entry.compactTags.includes(compact)
    );

  if (!compactModelMatch) {
    if (matched === 0 && score < 45) return 0;

    const coverage = matched / tokens.length;

    if (tokens.length > 1 && coverage < 0.5) {
      return 0;
    }

    if (matched === tokens.length) {
      score += 25;
    } else {
      score *= 0.5 + coverage * 0.5;
    }
  }

  return score;
}

function ytSearchCatalog(catalog, query) {
  const entries = ytGetSearchIndex(catalog);
  const terms = ytExpandQuery(query)
    .map(ytPrepareSearchTerm);

  const distanceMemo = new Map();
  const results = [];

  for (const entry of entries) {
    let score = 0;

    for (let i = 0; i < terms.length; i++) {
      const value = ytScoreTerm(
        entry,
        terms[i],
        distanceMemo
      );

      score = Math.max(
        score,
        i === 0 ? value : value * 0.8
      );
    }

    if (score < 12) continue;

    const published = Date.parse(
      entry.video.publishedAt
    );

    if (Number.isFinite(published)) {
      const ageDays = Math.max(
        0,
        (Date.now() - published) / 86400000
      );

      score += 5 * Math.exp(-ageDays / 180);
    }

    results.push({
      video: entry.video,
      score
    });
  }

  results.sort((a, b) =>
    b.score - a.score ||
    b.video.publishedAt.localeCompare(
      a.video.publishedAt
    )
  );

  return results;
}

app.get('/api/tutorials/search', rateLimit, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const rawQuery = req.query.q;

  if (typeof rawQuery !== 'string' ||
      rawQuery.length > 120) {

    return res.status(400).json({
      error: 'Invalid search query'
    });
  }

  const query = ytNormalize(rawQuery);

  if (query.length < 2 ||
      ytTokens(query).length > 10) {

    return res.status(400).json({
      error: 'Enter a valid search term'
    });
  }

  const rawLimit = req.query.limit;
  const rawOffset = req.query.offset;

  if ((rawLimit !== undefined &&
       (typeof rawLimit !== 'string' ||
        !/^\d{1,3}$/.test(rawLimit))) ||
      (rawOffset !== undefined &&
       (typeof rawOffset !== 'string' ||
        !/^\d{1,6}$/.test(rawOffset)))) {

    return res.status(400).json({
      error: 'Invalid pagination parameters'
    });
  }

  const catalog = ytCatalogForRequest();

  if (!catalog) {
    return res.status(503).json({
      error: 'Tutorial catalog is not ready.',
      refreshing: Boolean(ytSyncPending)
    });
  }

  const limit = Math.min(
    50,
    Math.max(1, Number(rawLimit || 24))
  );

  const offset = Number(rawOffset || 0);

  const results = ytSearchCatalog(catalog, query);

  if (offset === 0 && results.length > 0) {
    ytRecordTrending(query);
  }

  const videos = results
    .slice(offset, offset + limit)
    .map(item => ytPublicVideo(item.video));

  res.json({
    query,
    totalResults: results.length,
    totalVideos: catalog.videos.length,
    updatedAt: catalog.updatedAt,
    offset,
    limit,
    hasMore: offset + videos.length < results.length,
    videos
  });
});

/* END V5.0 TUTORIAL FUZZY SEARCH ENGINE */

/* ============================================================
   V5.0 TUTORIAL TRENDING ENGINE
   ============================================================ */

const YT_TRENDING_FILE = 'tutorial-trending.json';
const YT_TRENDING_TTL = 48 * 60 * 60 * 1000;
const YT_TRENDING_BUCKET = 15 * 60 * 1000;
const YT_TRENDING_MIN = 3;
const YT_TRENDING_MAX = 10;

const YT_TRENDING_TOPICS = [
  ['DMSS', ['dmss']],
  ['DoLynk', ['dolynk', 'do lynk', 'dolink']],
  ['ANPR', ['anpr', 'lpr', 'number plate recognition']],
  ['WizColor', ['wizcolor', 'wiz color', 'wiz colour']],
  ['AcuPick', ['acupick', 'acu pick']],
  ['WizSeek', ['wizseek', 'wiz seek']],
  ['SmartPSS', ['smartpss', 'smart pss']],
  ['DSS', ['dss', 'dss pro', 'dss onebox']],
  ['Firmware', ['firmware', 'firmwear']],
  ['Password Reset', ['password reset', 'reset password',
    'forgot password']],
  ['Access Control', ['access control', 'acs']],
  ['Video Intercom', ['video intercom', 'vdp',
    'video door phone']],
  ['Face Recognition', ['face recognition',
    'facial recognition']],
  ['Attendance', ['attendance', 'fact']],
  ['EV Charging', ['ev charging', 'ev charger', 'evse']],
  ['DeepHub', ['deephub', 'ifp', 'interactive flat panel']],
  ['LED Display', ['led display', 'led smd', 'video wall']],
  ['Smart Motion Detection', ['smart motion detection']],
  ['WiFi Cameras', ['wifi', 'wi fi', 'wireless camera']],
  ['Solar Cameras', ['solar camera', 'solar powered']],
  ['4G Cameras', ['4g camera', '4g']],
  ['PTZ Cameras', ['ptz', 'speed dome']],
  ['IP Cameras', ['ip camera', 'ipc', 'network camera']],
  ['NVR', ['nvr', 'network video recorder']],
  ['XVR', ['xvr', 'dvr']],
  ['Network Switches', ['switch', 'poe switch']],
  ['Fire Alarm', ['fire alarm', 'fire detection']],
  ['Wireless Alarm', ['wireless alarm', 'airshield']],
  ['Two Way Audio', ['two way audio', 'two way talk']],
  ['Camera Offline', ['camera offline', 'offline camera']],
  ['P2P', ['p2p', 'peer to peer']],
  ['POS', ['pos', 'point of sale']],
  ['AI Coding', ['ai coding', 'super ai coding']],
  ['SMB Solutions', ['smb', 'smb solutions']],
  ['EVS Storage', ['evs', 'enterprise storage']],
  ['IVSS', ['ivss']],
  ['QLIN', ['qlin']],
  ['Digital Signage', ['digital signage', 'mps']],
  ['Audio over IP', ['audio over ip', 'ip speaker']]
];

const YT_TRENDING_LABELS = new Set(
  YT_TRENDING_TOPICS.map(item => item[0])
);

function ytTrendingTopic(query) {
  const normalized = ytNormalize(query);
  const padded = ' ' + normalized + ' ';

  let best = null;
  let bestLength = 0;

  for (const [label, aliases] of YT_TRENDING_TOPICS) {
    for (const alias of aliases) {
      const term = ytNormalize(alias);

      if (
        padded.includes(' ' + term + ' ') &&
        term.length > bestLength
      ) {
        best = label;
        bestLength = term.length;
      }
    }
  }

  if (best) return best;

  // Recognize common product model prefixes
  // without retaining the original model or query.

  if (/^nvr\s*\d/.test(normalized)) return 'NVR';
  if (/^xvr\s*\d/.test(normalized)) return 'XVR';
  if (/^ipc\s*[a-z0-9]/.test(normalized)) return 'IP Cameras';
  if (/^asi\s*\d/.test(normalized)) return 'Access Control';
  if (/^vto\s*\d/.test(normalized)) return 'Video Intercom';
  if (/^vth\s*\d/.test(normalized)) return 'Video Intercom';
  if (/^pfs\s*\d/.test(normalized)) return 'Network Switches';

  return null;
}


/* ============================================================
   V5.0 BUFFERED ANALYTICS ENGINE
   ============================================================ */

const YT_ANALYTICS_FLUSH_INTERVAL = 5000;

const ytAnalyticsMemory = new Map();
const ytAnalyticsDirty = new Set();

function ytAnalyticsAllowedFile(file) {
  return (
    file === YT_STATS_FILE ||
    file === YT_TRENDING_FILE
  );
}

function ytAnalyticsRead(file, fallback = {}) {
  if (!ytAnalyticsAllowedFile(file)) {
    return fallback;
  }

  if (!ytAnalyticsMemory.has(file)) {
    ytAnalyticsMemory.set(
      file,
      readJson(file, fallback)
    );
  }

  return ytAnalyticsMemory.get(file);
}

function ytAnalyticsQueue(file, value) {
  if (!ytAnalyticsAllowedFile(file)) {
    return false;
  }

  ytAnalyticsMemory.set(file, value);
  ytAnalyticsDirty.add(file);

  return true;
}

function ytAnalyticsFlush() {
  for (const file of ytAnalyticsDirty) {

    try {
      const value =
        ytAnalyticsMemory.get(file);

      if (writeJson(file, value)) {
        ytAnalyticsDirty.delete(file);
      } else {
        console.warn(
          '[tutorial-analytics] Save pending:',
          file
        );
      }

    } catch {
      console.warn(
        '[tutorial-analytics] Save failed:',
        file
      );
    }
  }
}

const ytAnalyticsFlushTimer = setInterval(
  ytAnalyticsFlush,
  YT_ANALYTICS_FLUSH_INTERVAL
);

ytAnalyticsFlushTimer.unref();

// Best-effort persistence during normal process exit.
process.on('exit', ytAnalyticsFlush);

/* END V5.0 BUFFERED ANALYTICS ENGINE */

function ytReadTrending() {
  const stored = ytAnalyticsRead(YT_TRENDING_FILE, {});
  const now = Date.now();

  const clean = Object.create(null);

  if (!stored || typeof stored !== 'object') {
    return clean;
  }

  for (const [topic, buckets] of Object.entries(stored)) {
    if (
      !YT_TRENDING_LABELS.has(topic) ||
      !buckets ||
      typeof buckets !== 'object'
    ) {
      continue;
    }

    const valid = Object.create(null);

    for (const [time, count] of Object.entries(buckets)) {
      const timestamp = Number(time);

      if (
        Number.isSafeInteger(timestamp) &&
        timestamp % YT_TRENDING_BUCKET === 0 &&
        timestamp <= now &&
        now - timestamp < YT_TRENDING_TTL &&
        Number.isSafeInteger(count) &&
        count > 0 &&
        count <= 100000
      ) {
        valid[time] = count;
      }
    }

    if (Object.keys(valid).length) {
      clean[topic] = valid;
    }
  }

  return clean;
}

function ytPruneTrending() {
  if (
    !ytAnalyticsMemory.has(YT_TRENDING_FILE) &&
    !fs.existsSync(
      path.join(DATA, YT_TRENDING_FILE)
    )
  ) {
    return;
  }

  const clean = ytReadTrending();

  ytAnalyticsQueue(YT_TRENDING_FILE, clean);
}

function ytRecordTrending(query) {
  const topic = ytTrendingTopic(query);

  if (!topic) return;

  const stats = ytReadTrending();

  const bucket = String(
    Math.floor(Date.now() / YT_TRENDING_BUCKET) *
    YT_TRENDING_BUCKET
  );

  if (!stats[topic]) {
    stats[topic] = Object.create(null);
  }

  stats[topic][bucket] = Math.min(
    100000,
    (stats[topic][bucket] || 0) + 1
  );

  ytAnalyticsQueue(YT_TRENDING_FILE, stats);
}

function ytTrendingSummary() {
  const stats = ytReadTrending();

  return Object.entries(stats)
    .map(([topic, buckets]) => ({
      topic,
      count: Object.values(buckets)
        .reduce((sum, count) => sum + count, 0)
    }))
    .filter(item => item.count >= YT_TRENDING_MIN)
    .sort((a, b) =>
      b.count - a.count ||
      a.topic.localeCompare(b.topic)
    )
    .slice(0, YT_TRENDING_MAX);
}

app.get('/api/tutorials/trending', rateLimit, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  res.json({
    windowHours: 48,
    topics: ytTrendingSummary().map(item => ({
      topic: item.topic
    }))
  });
});

/* END V5.0 TUTORIAL TRENDING ENGINE */

/* ============================================================
   V5.0 TUTORIAL RELATED ENGINE
   ============================================================ */

const YT_RELATED_STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'and', 'or',
  'of', 'to', 'for', 'in', 'on', 'at', 'by',
  'with', 'from', 'this', 'that', 'how',
  'what', 'why', 'your', 'you', 'can',
  'dahua', 'technical', 'engineer',
  'video', 'tutorial', 'training',
  'official', 'channel', 'subscribe',
  'like', 'share', 'please', 'watch',
  'new', 'latest', 'part', 'episode'
]);

function ytRelatedTokens(value, max = 100) {
  return new Set(
    ytNormalize(String(value || ''))
      .split(' ')
      .filter(word =>
        word.length >= 2 &&
        !YT_RELATED_STOP_WORDS.has(word) &&
        !/^\d+$/.test(word)
      )
      .slice(0, max)
  );
}

function ytRelatedSimilarity(a, b) {
  if (!a.size || !b.size) return 0;

  let common = 0;

  for (const word of a) {
    if (b.has(word)) common++;
  }

  return common /
    Math.sqrt(a.size * b.size);
}

function ytRelatedFeatures(video) {
  const tags = Array.isArray(video.tags)
    ? video.tags.join(' ')
    : '';

  return {
    title: ytRelatedTokens(video.title, 60),
    tags: ytRelatedTokens(tags, 150),
    description: ytRelatedTokens(
      video.description, 150
    ),
    topic: ytTrendingTopic(
      (video.title || '') + ' ' + tags
    )
  };
}

function ytRelatedVideos(catalog, id, limit = 6) {
  const current = catalog.videos.find(
    video => video.id === id
  );

  if (!current) return null;

  const base = ytRelatedFeatures(current);
  const now = Date.now();
  const scored = [];

  for (const video of catalog.videos) {
    if (
      video.id === id ||
      !ytValidVideoId(video.id)
    ) {
      continue;
    }

    const candidate = ytRelatedFeatures(video);

    const titleScore = ytRelatedSimilarity(
      base.title, candidate.title
    );

    const tagScore = ytRelatedSimilarity(
      base.tags, candidate.tags
    );

    const descriptionScore = ytRelatedSimilarity(
      base.description, candidate.description
    );

    const topicScore =
      base.topic &&
      base.topic === candidate.topic
        ? 1
        : 0;

    const relevance =
      titleScore * 40 +
      tagScore * 30 +
      topicScore * 20 +
      descriptionScore * 5;

    // Do not recommend videos solely because
    // they were uploaded recently.

    if (relevance < 8) continue;

    const published = Date.parse(
      video.publishedAt
    );

    const ageDays = Number.isFinite(published)
      ? Math.max(
          0,
          (now - published) / 86400000
        )
      : 3650;

    const recencyScore =
      5 * Math.exp(-ageDays / 180);

    scored.push({
      video,
      score: relevance + recencyScore
    });
  }

  return scored
    .sort((a, b) =>
      b.score - a.score ||
      String(b.video.publishedAt || '')
        .localeCompare(
          String(a.video.publishedAt || '')
        )
    )
    .slice(0, limit)
    .map(item => ytPublicVideo(item.video));
}

app.get('/api/tutorials/related', rateLimit, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const id = req.query.id;

  if (!ytValidVideoId(id)) {
    return res.status(400).json({
      error: 'Invalid video ID'
    });
  }

  const catalog = ytCatalogForRequest();

  if (!catalog) {
    res.setHeader('Retry-After', '30');

    return res.status(503).json({
      error: 'Tutorial catalog is being prepared'
    });
  }

  const videos = ytRelatedVideos(
    catalog, id, 6
  );

  if (videos === null) {
    return res.status(404).json({
      error: 'Tutorial not found'
    });
  }

  res.json({
    videoId: id,
    totalResults: videos.length,
    videos
  });
});

/* END V5.0 TUTORIAL RELATED ENGINE */

/* ============================================================
   V5.0 YOUTUBE PLAYLIST ENGINE
   ============================================================ */

const YT_PLAYLIST_FILE = 'youtube-playlists.json';

const YT_PLAYLIST_MAX_PAGES = 200;

let ytPlaylistPending = null;
let ytPlaylistLastFailure = 0;
let ytPlaylistLastError = '';

function ytValidPlaylistId(id) {
  return typeof id === 'string' &&
    /^[A-Za-z0-9_-]{10,100}$/.test(id);
}

function ytReadPlaylists() {
  const cache = ytReadCachedJson(YT_PLAYLIST_FILE);

  if (
    !cache ||
    cache.channelId !== YT_CHANNEL_ID ||
    !Array.isArray(cache.playlists) ||
    !Number.isFinite(cache.updatedAt)
  ) {
    return null;
  }

  const age = Date.now() - cache.updatedAt;

  if (
    age < 0 ||
    age >= YT_MAX_CACHE_AGE
  ) {
    return null;
  }

  return cache;
}

function ytRemoveExpiredPlaylists() {
  const target = path.join(
    DATA, YT_PLAYLIST_FILE
  );

  if (
    fs.existsSync(target) &&
    !ytReadPlaylists()
  ) {
    try {
      fs.unlinkSync(target);
    } catch {
      console.warn(
        '[youtube] Playlist cleanup failed'
      );
    }
  }
}

async function ytPlaylistPages(
  resource, params, budget
) {
  const items = [];
  const seenTokens = new Set();

  let token = '';

  do {
    if (--budget.remaining < 0) {
      throw new Error(
        'Playlist synchronization page limit exceeded'
      );
    }

    const request = {
      ...params,
      maxResults: 50
    };

    if (token) {
      request.pageToken = token;
    }

    const page = await ytApi(
      resource, request
    );

    items.push(...page.items);

    token = page.nextPageToken || '';

    if (token) {
      if (seenTokens.has(token)) {
        throw new Error(
          'Repeated playlist pagination token'
        );
      }

      seenTokens.add(token);
    }

  } while (token);

  return items;
}

async function ytBuildPlaylists() {
  const catalog = ytReadCatalog();

  if (!catalog) {
    throw new Error(
      'Video catalog is not ready'
    );
  }

  const allowedVideos = new Set(
    catalog.videos.map(video => video.id)
  );

  const budget = {
    remaining: YT_PLAYLIST_MAX_PAGES
  };

  const discovered = await ytPlaylistPages(
    'playlists',
    {
      part: 'snippet,contentDetails,status',
      channelId: YT_CHANNEL_ID
    },
    budget
  );

  const playlists = [];
  const seenPlaylists = new Set();

  for (const item of discovered) {
    const snippet = item.snippet || {};

    if (
      !ytValidPlaylistId(item.id) ||
      item.id === YT_UPLOADS_ID ||
      seenPlaylists.has(item.id) ||
      snippet.channelId !== YT_CHANNEL_ID ||
      item.status?.privacyStatus !== 'public'
    ) {
      continue;
    }

    seenPlaylists.add(item.id);

    const entries = await ytPlaylistPages(
      'playlistItems',
      {
        part: 'snippet,contentDetails',
        playlistId: item.id
      },
      budget
    );

    const ordered = entries
      .map((entry, index) => ({
        id: entry.contentDetails?.videoId,
        position: Number.isInteger(
          entry.snippet?.position
        )
          ? entry.snippet.position
          : index
      }))
      .filter(entry =>
        ytValidVideoId(entry.id) &&
        allowedVideos.has(entry.id)
      )
      .sort((a, b) =>
        a.position - b.position
      );

    const seenVideos = new Set();

    const videoIds = ordered
      .filter(entry => {
        if (seenVideos.has(entry.id)) {
          return false;
        }

        seenVideos.add(entry.id);

        return true;
      })
      .map(entry => entry.id);

    playlists.push({
      id: item.id,

      title: String(
        snippet.title || 'Training playlist'
      ).slice(0, 300),

      description: String(
        snippet.description || ''
      ).slice(0, 5000),

      thumbnail: ytThumbnail(
        snippet.thumbnails
      ),

      publishedAt:
        snippet.publishedAt || '',

      videoIds,

      videoCount: videoIds.length
    });
  }

  playlists.sort((a, b) =>
    String(b.publishedAt)
      .localeCompare(
        String(a.publishedAt)
      )
  );

  return {
    schemaVersion: 1,
    channelId: YT_CHANNEL_ID,
    updatedAt: Date.now(),
    totalPlaylists: playlists.length,
    playlists
  };
}

async function ytSyncPlaylists(force = false) {
  if (ytPlaylistPending) {
    return ytPlaylistPending;
  }

  const cached = ytReadPlaylists();

  if (
    !force &&
    cached &&
    Date.now() - cached.updatedAt <
      YT_CACHE_TTL
  ) {
    return cached;
  }

  if (
    !force &&
    Date.now() - ytPlaylistLastFailure <
      YT_RETRY_DELAY
  ) {
    if (cached) return cached;

    throw new Error(
      'Playlist synchronization cooling down'
    );
  }

  ytPlaylistPending = (async () => {
    try {
      const cache = await ytBuildPlaylists();

      if (!writeJson(
        YT_PLAYLIST_FILE, cache
      )) {
        throw new Error(
          'Playlist cache storage failed'
        );
      }

      ytPlaylistLastFailure = 0;
      ytPlaylistLastError = '';

      console.log(
        '[youtube] Playlists synchronized:',
        cache.totalPlaylists
      );

      return cache;

    } catch (error) {
      ytPlaylistLastFailure = Date.now();

      ytPlaylistLastError = String(
        error.message ||
        'Playlist synchronization failed'
      ).slice(0, 200);

      console.warn(
        '[youtube] Playlist refresh failed:',
        ytPlaylistLastError
      );

      if (!force && cached) {
        return ytReadPlaylists();
      }

      throw new Error(
        ytPlaylistLastError
      );
    }
  })();

  try {
    return await ytPlaylistPending;
  } finally {
    ytPlaylistPending = null;
  }
}

function ytPlaylistsForRequest() {
  const cache = ytReadPlaylists();

  if (
    !cache ||
    Date.now() - cache.updatedAt >=
      YT_CACHE_TTL
  ) {
    if (
      process.env.YOUTUBE_API_KEY &&
      !ytPlaylistPending &&
      !ytSyncPending &&
      Date.now() - ytPlaylistLastFailure >=
        YT_RETRY_DELAY &&
      ytReadCatalog()
    ) {
      void ytSyncPlaylists(false)
        .catch(() => {});
    }
  }

  return cache;
}

function ytPublicPlaylist(
  playlist, videoCount
) {
  return {
    id: playlist.id,
    title: playlist.title,
    description: playlist.description,
    thumbnail: playlist.thumbnail,
    publishedAt: playlist.publishedAt,
    videoCount,

    youtubeUrl:
      'https://www.youtube.com/playlist?list=' +
      encodeURIComponent(playlist.id)
  };
}

function ytPlaylistStatus() {
  const cache = ytReadPlaylists();

  return {
    totalPlaylists:
      cache?.playlists.length || 0,

    updatedAt:
      cache?.updatedAt || null,

    refreshing:
      Boolean(ytPlaylistPending),

    lastError:
      ytPlaylistLastError || null,

    cacheStatus: !cache
      ? 'Not cached'
      : Date.now() - cache.updatedAt <
          YT_CACHE_TTL
        ? 'Fresh'
        : 'Stale'
  };
}

app.get(
  '/api/tutorials/playlists',
  rateLimit,
  (req, res) => {
    res.setHeader(
      'Cache-Control', 'no-store'
    );

    const catalog = ytCatalogForRequest();
    const cache = ytPlaylistsForRequest();

    if (!catalog || !cache) {
      res.setHeader('Retry-After', '30');

      return res.status(503).json({
        error: 'Playlist catalog is being prepared',
        refreshing: Boolean(
          ytPlaylistPending || ytSyncPending
        )
      });
    }

    const allowed = new Set(
      catalog.videos.map(video => video.id)
    );

    const playlists = cache.playlists
      .map(playlist =>
        ytPublicPlaylist(
          playlist,
          playlist.videoIds.filter(
            id => allowed.has(id)
          ).length
        )
      )
      .filter(
        playlist => playlist.videoCount > 0
      );

    res.json({
      totalPlaylists: playlists.length,
      updatedAt: cache.updatedAt,
      playlists
    });
  }
);

app.get(
  '/api/tutorials/playlist',
  rateLimit,
  (req, res) => {
    res.setHeader(
      'Cache-Control', 'no-store'
    );

    const id = req.query.id;

    if (!ytValidPlaylistId(id)) {
      return res.status(400).json({
        error: 'Invalid playlist ID'
      });
    }

    const rawLimit = req.query.limit;
    const rawOffset = req.query.offset;

    if (
      (rawLimit !== undefined &&
        (typeof rawLimit !== 'string' ||
          !/^\d{1,3}$/.test(rawLimit))) ||
      (rawOffset !== undefined &&
        (typeof rawOffset !== 'string' ||
          !/^\d{1,6}$/.test(rawOffset)))
    ) {
      return res.status(400).json({
        error: 'Invalid pagination parameters'
      });
    }

    const limit = Math.min(
      50,
      Math.max(1, Number(rawLimit || 24))
    );

    const offset = Number(rawOffset || 0);

    const catalog = ytCatalogForRequest();
    const cache = ytPlaylistsForRequest();

    if (!catalog || !cache) {
      res.setHeader('Retry-After', '30');

      return res.status(503).json({
        error: 'Playlist catalog is being prepared'
      });
    }

    const playlist = cache.playlists.find(
      item => item.id === id
    );

    if (!playlist) {
      return res.status(404).json({
        error: 'Playlist not found'
      });
    }

    const videoMap = new Map(
      catalog.videos.map(
        video => [video.id, video]
      )
    );

    const allVideos = playlist.videoIds
      .map(videoId => videoMap.get(videoId))
      .filter(Boolean);

    const videos = allVideos
      .slice(offset, offset + limit)
      .map(ytPublicVideo);

    res.json({
      playlist: ytPublicPlaylist(
        playlist, allVideos.length
      ),

      totalVideos: allVideos.length,

      updatedAt: Math.max(
        cache.updatedAt,
        catalog.updatedAt
      ),

      offset,
      limit,

      hasMore:
        offset + videos.length <
        allVideos.length,

      videos
    });
  }
);

/* END V5.0 YOUTUBE PLAYLIST ENGINE */

/* ============================================================
   V5.0 TUTORIAL ADMIN ANALYTICS ENGINE
   ============================================================ */

const YT_STATS_FILE = 'tutorial-stats.json';

const YT_STATS_ACTIONS = new Set([
  'visit',
  'search',
  'open',
  'share',
  'youtube',
  'dub'
]);

const YT_STATS_VIDEO_ACTIONS = new Set([
  'open',
  'share',
  'youtube',
  'dub'
]);

const YT_STATS_MAX_VIDEOS = 10000;

function ytSafeCount(value) {
  return Number.isSafeInteger(value) &&
    value >= 0
      ? value
      : 0;
}

function ytIncrementCount(value) {
  return Math.min(
    Number.MAX_SAFE_INTEGER,
    ytSafeCount(value) + 1
  );
}

function ytReadStats() {
  const raw = ytAnalyticsRead(
    YT_STATS_FILE, {}
  ) || {};

  const stats = {
    schemaVersion: 1,
    totalVisits: ytSafeCount(raw.totalVisits),
    totalSearches: ytSafeCount(raw.totalSearches),
    totalOpens: ytSafeCount(raw.totalOpens),
    totalShares: ytSafeCount(raw.totalShares),
    totalYouTubeClicks: ytSafeCount(raw.totalYouTubeClicks),
    totalDubClicks: ytSafeCount(raw.totalDubClicks),

    updatedAt: Number.isFinite(raw.updatedAt)
      ? raw.updatedAt
      : null,

    byVideo: Object.create(null)
  };

  if (
    raw.byVideo &&
    typeof raw.byVideo === 'object'
  ) {
    const entries = Object.entries(raw.byVideo)
      .slice(0, YT_STATS_MAX_VIDEOS);

    for (const [id, record] of entries) {
      if (
        !ytValidVideoId(id) ||
        !record ||
        typeof record !== 'object'
      ) {
        continue;
      }

      stats.byVideo[id] = {
        opens: ytSafeCount(record.opens),
        shares: ytSafeCount(record.shares),
        youtube: ytSafeCount(record.youtube),
        dub: ytSafeCount(record.dub)
      };
    }
  }

  return stats;
}

function ytTrackEvent(action, id = '') {
  if (!YT_STATS_ACTIONS.has(action)) {
    return false;
  }

  const stats = ytReadStats();

  const fields = {
    visit: 'totalVisits',
    search: 'totalSearches',
    open: 'totalOpens',
    share: 'totalShares',
    youtube: 'totalYouTubeClicks',
    dub: 'totalDubClicks'
  };

  const field = fields[action];

  stats[field] = ytIncrementCount(
    stats[field]
  );

  if (YT_STATS_VIDEO_ACTIONS.has(action)) {
    if (
      !Object.hasOwn(stats.byVideo, id) &&
      Object.keys(stats.byVideo).length <
        YT_STATS_MAX_VIDEOS
    ) {
      stats.byVideo[id] = {
        opens: 0,
        shares: 0,
        youtube: 0,
        dub: 0
      };
    }

    const record = stats.byVideo[id];

    if (record) {
      const videoField = {
        open: 'opens',
        share: 'shares',
        youtube: 'youtube',
        dub: 'dub'
      }[action];

      record[videoField] =
        ytIncrementCount(record[videoField]);
    }
  }

  stats.updatedAt = Date.now();

  return ytAnalyticsQueue(
    YT_STATS_FILE, stats
  );
}

/* Public engagement tracking */

app.post(
  '/api/tutorials/event',
  rateLimit,
  express.json({ limit: '1kb' }),
  (req, res) => {
    res.setHeader(
      'Cache-Control', 'no-store'
    );

    const action = req.body?.action;
    const id = req.body?.id || '';

    if (
      typeof action !== 'string' ||
      !YT_STATS_ACTIONS.has(action)
    ) {
      return res.status(400).json({
        error: 'Invalid tutorial event'
      });
    }

    if (YT_STATS_VIDEO_ACTIONS.has(action)) {
      if (!ytValidVideoId(id)) {
        return res.status(400).json({
          error: 'Invalid video ID'
        });
      }

      const catalog = ytReadCatalog();

      if (!catalog) {
        return res.status(503).json({
          error: 'Video catalog unavailable'
        });
      }

      if (!catalog.videos.some(
        video => video.id === id
      )) {
        return res.status(404).json({
          error: 'Video not found'
        });
      }

    } else if (id !== '') {
      return res.status(400).json({
        error: 'Unexpected video ID'
      });
    }

    try {
      if (!ytTrackEvent(action, id)) {
        return res.status(503).json({
          error: 'Analytics storage unavailable'
        });
      }

      return res.status(204).end();

    } catch {
      return res.status(503).json({
        error: 'Analytics temporarily unavailable'
      });
    }
  }
);

/* Combined administrative status */

app.get(
  '/api/admin/tutorials-overview',
  rateLimit,
  (req, res) => {
    if (!smbAdminAuthorized(req, res)) return;

    res.json({
      video: ytCatalogStatus(),
      playlist: ytPlaylistStatus(),

      refreshIntervalHours:
        YT_CACHE_TTL / 3600000,

      retryCooldownMinutes:
        YT_RETRY_DELAY / 60000
    });
  }
);

/* Manual playlist synchronization */

app.post(
  '/api/admin/tutorials-playlists-refresh',
  rateLimit,
  (req, res) => {
    if (!smbAdminAuthorized(req, res)) return;

    if (!process.env.YOUTUBE_API_KEY) {
      return res.status(503).json({
        error: 'YouTube API is not configured'
      });
    }

    if (ytPlaylistPending || ytSyncPending) {
      return res.status(409).json({
        error: 'Synchronization already in progress'
      });
    }

    if (!ytReadCatalog()) {
      return res.status(503).json({
        error: 'Synchronize video catalog first'
      });
    }

    if (
      Date.now() - ytPlaylistLastFailure <
      YT_RETRY_DELAY
    ) {
      return res.status(429).json({
        error: 'Playlist synchronization is cooling down'
      });
    }

    const cached = ytReadPlaylists();

    if (
      cached &&
      Date.now() - cached.updatedAt < 60000
    ) {
      return res.status(429).json({
        error: 'Playlists were recently synchronized'
      });
    }

    void ytSyncPlaylists(true)
      .catch(() => {});

    res.status(202).json({
      accepted: true,
      refreshing: Boolean(ytPlaylistPending),
      message: 'Playlist synchronization started'
    });
  }
);

/* Administrative engagement analytics */

app.get(
  '/api/admin/tutorials-analytics',
  rateLimit,
  (req, res) => {
    if (!smbAdminAuthorized(req, res)) return;

    const stats = ytReadStats();
    const catalog = ytReadCatalog();

    const videos = new Map(
      (catalog?.videos || []).map(
        video => [video.id, video]
      )
    );

    const ranked = Object.entries(stats.byVideo)
      .filter(([id]) => videos.has(id))
      .map(([id, record]) => ({
        id,
        title: videos.get(id).title,
        opens: record.opens,
        shares: record.shares,
        youtube: record.youtube,
        dub: record.dub
      }));

    const topBy = field => ranked
      .filter(item => item[field] > 0)
      .sort((a, b) =>
        b[field] - a[field] ||
        a.id.localeCompare(b.id)
      )
      .slice(0, 10);

    res.json({
      totalVisits: stats.totalVisits,
      totalSearches: stats.totalSearches,
      totalOpens: stats.totalOpens,
      totalShares: stats.totalShares,
      totalYouTubeClicks: stats.totalYouTubeClicks,
      totalDubClicks: stats.totalDubClicks,

      trackedVideos:
        Object.keys(stats.byVideo).length,

      updatedAt: stats.updatedAt,

      topOpened: topBy('opens'),
      topShared: topBy('shares'),
      topYouTubeClicks: topBy('youtube'),

      trendingWindowHours: 48,
      trendingTopics: ytTrendingSummary()
    });
  }
);

/* END V5.0 TUTORIAL ADMIN ANALYTICS ENGINE */








const BUILD = 'v5.0.2-2026-12-14';

/* ------------------------------------------------------------------ *
 * V4.7: Product Authentication - Pakistan
 * ------------------------------------------------------------------ */

const AUTH_URL = 'https://previous.dahuasecurity.com/frontInterface/product/antitandem_goods_mena/lan/mena';

const authHits = new Map();
let authGlobal = { n: 0, t: Date.now() };

function authRateLimit(req, res, next) {
  const now = Date.now();
  const ip = clientIp(req) || 'unknown';

  for (const [key, value] of authHits) {
    if (now - value.t >= 60000) authHits.delete(key);
  }

  if (now - authGlobal.t >= 60000) {
    authGlobal = { n: 0, t: now };
  }

  const rec = authHits.get(ip) || { n: 0, t: now };

  if (rec.n >= 5 || authGlobal.n >= 60) {
    res.setHeader('Retry-After', '60');
    return res.status(429).json({
      ok: false,
      error: 'Too many verification requests. Please try again later.'
    });
  }

  rec.n++;
  authGlobal.n++;
  authHits.set(ip, rec);
  next();
}

function authPlainText(value) {
  return String(value ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .trim()
    .slice(0, 1000);
}

function recordAuthResult(outcome) {
  const s = readJson('auth-stats.json', {
    total: 0,
    found: 0,
    unsuccessful: 0,
    unknown: 0,
    errors: 0
  });

  s.total = Number(s.total || 0) + 1;
  s[outcome] = Number(s[outcome] || 0) + 1;

  writeJson('auth-stats.json', s);
}

app.post('/api/authenticate',
  (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');

    if (process.env.AUTH_ENABLED !== 'true') {
      return res.status(503).json({
        ok: false,
        error: 'Direct authentication is currently unavailable.'
      });
    }

    next();
  },
  authRateLimit,
  express.json({ limit: '2kb' }),
  async (req, res) => {

    const sn = typeof req.body?.sn === 'string'
      ? req.body.sn.trim()
      : '';

    if (!/^[A-Za-z0-9-]{1,64}$/.test(sn)) {
      return res.status(400).json({
        ok: false,
        error: 'Please enter a valid product serial number.'
      });
    }

    try {
      const response = await fetch(AUTH_URL, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json'
        },
        body: new URLSearchParams({
          limit: '5',
          page: '1',
          country_name: 'Pakistan',
          search: sn
        }),
        signal: AbortSignal.timeout(20000)
      });

      if (!response.ok) {
        throw new Error('Upstream request failed');
      }

      const payload = await response.json();

      if (String(payload.status) !== '00' || !payload.data) {
        throw new Error('Unexpected API response');
      }

      const d = payload.data;
      const type = String(d.select_type ?? '');

      const message = authPlainText(d.select_result);

      const model = authPlainText(d.select_model)
        .replace(/^Prouduct model name:\s*/i, '')
        .replace(/^Product model name:\s*/i, '')
        .trim();

      const warranty = authPlainText(d.transactionas_last_date)
        .replace(/^Warranty expiration date:\s*/i, '')
        .trim();

      let result = 'unknown';

      if (type === '2' && model) {
        result = 'found';
      } else if (type === '1') {
        result = 'unsuccessful';
      }

      recordAuthResult(result);

      return res.json({
        ok: true,
        country: 'Pakistan',
        type,
        result,
        message,
        model,
        warranty
      });

    } catch {
      recordAuthResult('errors');

      return res.status(502).json({
        ok: false,
        error: 'Authentication service temporarily unavailable. Please try again later.'
      });
    }
  }
);

/* V4.7: Protected authentication statistics */

app.get('/api/admin/auth-stats', rateLimit, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const key = String(req.headers['x-admin-key'] || '');

  if (!process.env.ADMIN_KEY || key !== process.env.ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  res.json(readJson('auth-stats.json', {
    total: 0,
    found: 0,
    unsuccessful: 0,
    unknown: 0,
    errors: 0
  }));
});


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
  const EXTERNAL = [
    'transmission.dahuasecurity.com',
    'display.dahuasecurity.com',
    'software.dahuasecurity.com',
    'transmission.dahuatech.com',
    'display.dahuatech.com',
    'software.dahuatech.com'
  ];
  if (target.hostname !== 'www.dahuasecurity.com') {
    if (!EXTERNAL.includes(target.hostname)) {
      return res.status(400).json({ error: 'Bad product path' });
    }
    // find mapping by URL, else build a generic external mapping from the query model
    const mp = Object.values(mappings().mappings || {}).find(m => m.url === p)
      || { domain: target.hostname.split('.')[0], model: String(req.query.model || target.pathname.split('/').pop() || 'Product'), url: p };
    let data;
    try {
      data = await getExternalDownloads(mp);
    } catch (err) {
      console.error('[external product]', err.message);
      return res.status(502).json({
        error: 'Could not load external product downloads. Please try again.'
      });
    }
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
const FILE_HOSTS = [
  'materialfile.dahuasecurity.com',
  'www.dahuasecurity.com',
  'transmission.dahuasecurity.com',
  'display.dahuasecurity.com',
  'software.dahuasecurity.com',
  'www.dahuatech.com',
  'transmission.dahuatech.com',
  'display.dahuatech.com',
  'software.dahuatech.com'
];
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
/* V4.7: Admin credential verification */
app.post('/api/admin/verify', rateLimit, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const key = String(req.headers['x-admin-key'] || '');

  if (!process.env.ADMIN_KEY || key !== process.env.ADMIN_KEY) {
    return res.status(401).json({
      error: 'Unauthorized'
    });
  }

  res.json({ ok: true });
});

app.get('/api/site-config', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const c = siteConfig();

  res.json({
    title: c.title || 'Dahua Pakistan Care Portal',
    portalName: c.portalName || 'Dahua Pakistan Care Portal',
    logo: c.logo || '',
    logoHeight: Math.max(22, Math.min(64, Number(c.logoHeight) || 36)),
    subtitle: c.subtitle || '',
    ogTitle: c.ogTitle || 'Dahua Pakistan Care Portal',
    ogDescription: c.ogDescription || 'Download firmware, user manuals and datasheets. Access product authentication and warranty information.',
    ogImage: c.ogImage || '',
    seoDescription: c.seoDescription || 'Dahua Pakistan Care Portal - Product Downloads and Authentication.'
  });
});

app.post('/api/site-config', rateLimit, express.json({limit:'8kb'}), (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const key = String(req.headers['x-admin-key'] || '');

  if (!process.env.ADMIN_KEY || key !== process.env.ADMIN_KEY) {
    return res.status(401).json({error:'Unauthorized'});
  }

  const c = siteConfig();
  const body = req.body || {};

  const next = {
    ...c,
    title: String(body.title ?? c.title ?? 'Dahua Pakistan Care Portal').trim().slice(0,120),
    portalName: String(body.portalName ?? c.portalName ?? 'Dahua Pakistan Care Portal').trim().slice(0,80),
    logo: String(body.logo ?? c.logo ?? '').trim().slice(0,300),
    logoHeight: Math.max(22, Math.min(64, Math.round(Number(body.logoHeight ?? c.logoHeight) || 36))),
    subtitle: String(body.subtitle ?? c.subtitle ?? '').slice(0,200),
    ogTitle: String(body.ogTitle ?? c.ogTitle ?? 'Dahua Pakistan Care Portal').trim().slice(0,120),
    ogDescription: String(body.ogDescription ?? c.ogDescription ?? 'Download firmware, user manuals and datasheets. Access product authentication and warranty information.').trim().slice(0,300),
    ogImage: String(body.ogImage ?? c.ogImage ?? '').trim().slice(0,500),
    seoDescription: String(body.seoDescription ?? c.seoDescription ?? 'Dahua Pakistan Care Portal - Product Downloads and Authentication.').trim().slice(0,300)
  };

  if (!next.title || !next.portalName) {
    return res.status(400).json({error:'Portal name and title are required'});
  }

  if (next.logo) {
    try {
      const u = new URL(next.logo);

      if (u.protocol !== 'https:' || u.username || u.password) {
        throw new Error('Invalid logo URL');
      }
    } catch {
      return res.status(400).json({error:'Use a valid HTTPS logo URL'});
    }
  }

  if (next.ogImage) {
    try {
      const u = new URL(next.ogImage);
      if (u.protocol !== 'https:' || u.username || u.password) {
        throw new Error('Invalid social image URL');
      }
    } catch {
      return res.status(400).json({error:'Use a valid HTTPS social image URL'});
    }
  }

  delete next.adminKey;

  if (!writeJson('site.json', next)) {
    return res.status(500).json({error:'Unable to save branding configuration'});
  }

  res.json({ok:true});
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
  const c = siteConfig();

  const escapeHtml = value => String(value ?? '').replace(
    /[&<>"']/g,
    ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[ch]
  );


  /* V4.9 SMB SHARE METADATA */

  const smbRoute = req.path.match(
    /^\/smb(?:\/([a-z0-9-]{1,110}))?\/?$/
  );

  let smbShareTitle = '';
  let smbShareDescription = '';
  let smbShareUrl = '';

  if (smbRoute) {
    const id = smbRoute[1] || '';

    if (id) {
      const cached = smbFindCachedSolution(id);

      const name = cached?.solution?.name ||
        smbName(id.replace(/-and-/g, '-&-'));

      smbShareTitle =
        name + ' | Dahua SMB Solutions';

      smbShareDescription =
        'Explore Dahua ' + name +
        ' solution resources, including available presentations, ' +
        'deployment manuals and product selection documents.';

      smbShareUrl =
        'https://dahuatech.pk/smb/' +
        encodeURIComponent(id);

    } else {
      smbShareTitle =
        'SMB Solution Center | Dahua Pakistan Care Portal';

      smbShareDescription =
        'Explore Dahua SMB applications and industry scenarios. ' +
        'Access available solution documents and deployment resources.';

      smbShareUrl =
        'https://dahuatech.pk/smb';
    }
  }


  /* ========================================================
     V5.0 TUTORIAL SEO ENGINE
     ======================================================== */

  const tutorialRoute = req.path.match(
    /^\/tutorials(?:\/([A-Za-z0-9_-]{11}))?\/?$/
  );

  let tutorialShareTitle = '';
  let tutorialShareDescription = '';
  let tutorialShareImage = '';
  let tutorialShareUrl = '';
  let tutorialStructuredData = null;
  let tutorialNoIndex = false;

  if (/^\/tutorials(?:\/|$)/.test(req.path)) {

    tutorialShareTitle =
      'Tutorial Video Center | Dahua Technical Engineer';

    tutorialShareDescription =
      'Explore Dahua technical training videos, ' +
      'product configuration tutorials, installation ' +
      'guides and complete training courses.';

    tutorialShareUrl =
      'https://dahuatech.pk/tutorials';

    tutorialShareImage =
      'https://dahuatech.pk/social-preview.jpg';

    if (!tutorialRoute) {

      res.status(404);
      tutorialNoIndex = true;

      tutorialShareTitle =
        'Tutorial Not Found | Dahua Technical Engineer';

    } else if (tutorialRoute[1]) {

      const id = tutorialRoute[1];

      tutorialShareUrl += '/' + id;

      const catalog = ytReadCatalog();

      if (!catalog) {

        res.status(503);
        res.setHeader('Retry-After', '60');

        tutorialNoIndex = true;

        tutorialShareTitle =
          'Tutorial Temporarily Unavailable';

      } else {

        const video = catalog.videos.find(
          item => item.id === id
        );

        if (!video) {

          res.status(404);
          tutorialNoIndex = true;

          tutorialShareTitle =
            'Tutorial Not Found | Dahua Technical Engineer';

        } else {

          const videoTitle = String(
            video.title || 'Technical tutorial'
          ).trim();

          const fullDescription = String(
            video.description || ''
          ).replace(/\s+/g, ' ').trim();

          tutorialShareTitle =
            videoTitle +
            ' | Dahua Technical Engineer';

          tutorialShareDescription =
            fullDescription.slice(0, 300) ||
            'Watch ' + videoTitle +
            ' by Dahua Technical Engineer.';

          const thumbnail = ytThumbnail({
            high: {
              url: video.thumbnail
            }
          });

          if (thumbnail) {
            tutorialShareImage = thumbnail;
          }

          const validDate =
            typeof video.publishedAt === 'string' &&
            Number.isFinite(
              Date.parse(video.publishedAt)
            );

          if (
            video.embeddable &&
            thumbnail &&
            validDate
          ) {

            tutorialStructuredData = {
              '@context': 'https://schema.org',
              '@type': 'VideoObject',

              name: videoTitle,

              description:
                fullDescription ||
                tutorialShareDescription,

              thumbnailUrl: [thumbnail],

              uploadDate: video.publishedAt,

              embedUrl:
                'https://www.youtube-nocookie.com/embed/' +
                id,

              url: tutorialShareUrl,

              publisher: {
                '@type': 'Organization',
                name: 'Dahua Technical Engineer',
                url:
                  'https://www.youtube.com/@DahuaTechnicalEngineer'
              }
            };

            if (
              typeof video.duration === 'string' &&
              /^PT(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+S)?$/
                .test(video.duration)
            ) {
              tutorialStructuredData.duration =
                video.duration;
            }

          } else {
            // Avoid indexing a watch page without
            // an eligible embedded video.
            tutorialNoIndex = true;
          }
        }
      }

    } else if (Object.keys(req.query).length) {

      // Search and playlist filters are not separate
      // canonical landing pages.
      tutorialNoIndex = true;

    }
  }

  /* END V5.0 TUTORIAL SEO ENGINE */

  const title = escapeHtml(
    tutorialShareTitle ||
    smbShareTitle ||
    c.title ||
    'Dahua Pakistan Care Portal'
  );

  const ogTitle = escapeHtml(
    tutorialShareTitle ||
    smbShareTitle ||
    c.ogTitle ||
    'Dahua Pakistan Care Portal'
  );

  const ogDescription = escapeHtml(
    tutorialShareDescription ||
    smbShareDescription ||
    c.ogDescription ||
    'Download firmware, user manuals and datasheets. Access product authentication and warranty information.'
  );

  const seoDescription = escapeHtml(
    tutorialShareDescription ||
    smbShareDescription ||
    c.seoDescription ||
    'Dahua Pakistan Care Portal - Product Downloads and Authentication.'
  );

  const ogImage = escapeHtml(
    tutorialShareImage || c.ogImage || ''
  );

  /* PRIMARY DOMAIN AND CANONICAL URL */
  const primaryOrigin = 'https://dahuatech.pk';
  let canonicalUrl = primaryOrigin + '/';

  const productRoute = req.path.match(
    /^\/m\/([^/]+)\/?$/
  );

  if (tutorialShareUrl) {
    canonicalUrl = tutorialShareUrl;
  } else if (smbShareUrl) {
    canonicalUrl = smbShareUrl;
  } else if (productRoute) {
    try {
      const model = decodeURIComponent(productRoute[1]);
      canonicalUrl = primaryOrigin + '/m/' +
        encodeURIComponent(model);
    } catch {
      canonicalUrl = primaryOrigin + '/';
    }
  } else if (/^\/auth\/?$/.test(req.path)) {
    canonicalUrl = primaryOrigin + '/auth';
  }

  const canonical = escapeHtml(canonicalUrl);
  const ogUrl = canonical;

  /* END V4.9 SMB SHARE METADATA */


  let html = fs.readFileSync(INDEX, 'utf8');

  html = html.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${title}</title>`);

  html = html.replace(/<meta\b[^>]*(?:name="description"|property="og:[^"]+"|name="twitter:[^"]+")[^>]*>/gi, '');

  const tags = [
    `<meta name="description" content="${seoDescription}">`,
    `<meta property="og:title" content="${ogTitle}">`,
    `<meta property="og:description" content="${ogDescription}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="Dahua Pakistan Care Portal">`,
    `<meta property="og:url" content="${ogUrl}">`,
    `<link rel="canonical" href="${canonical}">`,
    `<meta name="twitter:card" content="${ogImage ? 'summary_large_image' : 'summary'}">`,
    `<meta name="twitter:title" content="${ogTitle}">`,
    `<meta name="twitter:description" content="${ogDescription}">`
  ];

  if (ogImage) {
    tags.push(`<meta property="og:image" content="${ogImage}">`);
    tags.push(`<meta name="twitter:image" content="${ogImage}">`);
  }


  if (tutorialNoIndex) {
    tags.push(
      '<meta name="robots" content="noindex,follow">'
    );
  }

  if (tutorialStructuredData) {

    // Escape HTML-sensitive characters before
    // inserting JSON into a script element.

    const safeJson = JSON.stringify(
      tutorialStructuredData
    )
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026');

    tags.push(
      '<script type="application/ld+json">' +
      safeJson +
      '</script>'
    );
  }

  html = html.replace('</head>', () => tags.join('\n') + '\n</head>');

  res.type('html').send(html);
}

/** Shareable pretty links: /m/NVR5216-EI opens the product page directly. */
app.get('/m/:model', sendApp);
app.get('/smb', sendApp);
app.get('/smb/:id', sendApp);

/* ============================================================
   V5.0 AUTOMATIC SEO SITEMAP
   ============================================================ */

const SEO_PRIMARY_ORIGIN =
  'https://dahuatech.pk';

function seoXmlEscape(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    ch => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&apos;'
    })[ch]
  );
}

function seoEligibleTutorial(video) {
  if (
    !video ||
    !ytValidVideoId(video.id) ||
    !video.embeddable ||
    typeof video.publishedAt !== 'string' ||
    !Number.isFinite(
      Date.parse(video.publishedAt)
    )
  ) {
    return false;
  }

  return Boolean(
    ytThumbnail({
      high: {
        url: video.thumbnail
      }
    })
  );
}

function seoSitemapUrls(catalog) {
  const urls = new Set([
    SEO_PRIMARY_ORIGIN + '/',
    SEO_PRIMARY_ORIGIN + '/auth',
    SEO_PRIMARY_ORIGIN + '/smb',
    SEO_PRIMARY_ORIGIN + '/tutorials'
  ]);

  if (catalog) {
    for (const video of catalog.videos) {
      if (!seoEligibleTutorial(video)) {
        continue;
      }

      urls.add(
        SEO_PRIMARY_ORIGIN +
        '/tutorials/' +
        video.id
      );

      if (urls.size >= 50000) {
        break;
      }
    }
  }

  return [...urls];
}

/* Search engine crawler instructions */

app.get('/robots.txt', (req, res) => {
  res.setHeader(
    'Cache-Control',
    'public, max-age=3600'
  );

  const robots = [
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin.html',
    'Disallow: /admin',
    'Disallow: /api/admin/',
    '',
    'Sitemap: ' +
      SEO_PRIMARY_ORIGIN +
      '/sitemap.xml',
    ''
  ].join('\n');

  res.type('text/plain').send(robots);
});

/* Automatically generated XML sitemap */

app.get('/sitemap.xml', (req, res) => {
  const catalog = ytReadCatalog();

  res.setHeader(
    'Cache-Control',
    catalog
      ? 'public, max-age=900'
      : 'no-store'
  );

  const urls = seoSitemapUrls(catalog);

  const entries = urls.map(url =>
    '  <url><loc>' +
    seoXmlEscape(url) +
    '</loc></url>'
  );

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',

    '<urlset xmlns="' +
      'http://www.sitemaps.org/schemas/sitemap/0.9' +
      '">',

    ...entries,

    '</urlset>'
  ].join('\n');

  res.type('application/xml').send(xml);
});

/* END V5.0 AUTOMATIC SEO SITEMAP */

app.get('/tutorials', sendApp);
app.get('/tutorials/:id', sendApp);
app.get(['/', '/index.html'], sendApp);

/* Anything else that is not an API call also loads the UI (the front-end
   router decides what to show). Real API misses keep a JSON 404. */
app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Unknown endpoint' });
  }
  sendApp(req, res);
});

app.listen(PORT, () => {
  ytStartScheduler();
  console.log(`[${BUILD}] Dahua download portal running on http://localhost:${PORT}`);
  console.log(`[${BUILD}] UI file: ${INDEX} (${fs.existsSync(INDEX) ? 'found' : 'MISSING'})`);
});

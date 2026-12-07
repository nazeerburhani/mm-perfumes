// GET /api/reviews?product=<id> — the VISIBLE reviews for one product,
// newest first. GET /api/reviews (no product param) — per-product review
// counts and average stars (rounded to 1 decimal) over VISIBLE reviews
// only. POST /api/reviews — submit a public review (no password;
// moderation is via the admin hide/delete actions in admin.js).
//
// Reviews live in Vercel Blob as reviews.json (a JSON array of
// { id, productId, name, stars, text, photo, hidden, createdAt }).
// The object starts missing/empty — NO seeded or fake reviews ever:
// a missing object (404) means "no reviews yet", not an error.
// A review photo is uploaded to Blob at photos/reviews/<productId>-<id>.<ext>.
//
// Blob access uses the raw REST API (no SDK dependency), same as
// products.js / admin.js:
//   PUT https://vercel.com/api/blob/?pathname=...
//   headers: Authorization: Bearer <BLOB_READ_WRITE_TOKEN>,
//            x-api-version: 13, x-vercel-blob-store-id: <store id>,
//            x-vercel-blob-access: public, x-add-random-suffix: 0,
//            x-allow-overwrite: 1, x-content-type, x-cache-control-max-age
// The public download URL is derived from the token:
//   token = vercel_blob_rw_<storeId>_<random>
//   url   = https://<storeId>.public.blob.vercel-storage.com/reviews.json
// (storeId has any leading "store_" stripped.)

const BLOB_API = 'https://vercel.com/api/blob';
const API_VERSION = '13';
const REVIEWS_PATH = 'reviews.json';
const CATALOG_PATH = 'products.json';
const MAX_PHOTO_BYTES = 2 * 1024 * 1024; // 2 MB decoded; function payload ceiling is 4.5 MB

function storeIdFromToken(token) {
  const parts = String(token || '').split('_');
  let id = parts[3] || '';
  if (id.startsWith('store_')) id = id.slice('store_'.length);
  return id;
}

function publicReviewsUrl(token) {
  return 'https://' + storeIdFromToken(token) + '.public.blob.vercel-storage.com/' + REVIEWS_PATH;
}

function publicCatalogUrl(token) {
  return 'https://' + storeIdFromToken(token) + '.public.blob.vercel-storage.com/' + CATALOG_PATH;
}

// ---------------------------------------------------------------------------
// DATA STORE — origin-fresh reads for the JSON data files.
// (Vercel changelog "Vercel Blob now supports consistent reads on private
// storage"; live verification Part 2 §6, 23 Nov 2026.)
// The JSON data files are read-modify-write state: every write first
// READS the current file. Reading them from the PUBLIC Blob CDN URL is
// edge-cached (Cache-Control: public, max-age=60) and NOTHING busts it:
// a unique ?t= query param still returns HIT, a Cache-Control: no-cache
// request header still returns HIT (undici already sends it with
// cache: 'no-store'), and ?cache=0 is rejected on the public host with
// HTTP 400 "cache=0 is only available for private stores" — all proven
// live 23 Nov. The ONLY origin-fresh read Vercel supports is a private
// store read with ?cache=0 — exactly what the @vercel/blob SDK's
// get(pathname, { access: 'private', useCache: false }) does under the
// hood. So the data files live in a PRIVATE Blob store, configured via
// BLOB_READ_WRITE_TOKEN_PRIVATE, and are read from its private host:
//   https://<storeId>.private.blob.vercel-storage.com/<pathname>?cache=0
// with Authorization: Bearer <private token>.
// Photos/videos stay in the PUBLIC store (served directly to visitors)
// and are untouched by this change.
// Until BLOB_READ_WRITE_TOKEN_PRIVATE is set, every load/save falls back
// to the legacy public-store path (today's behaviour, stale-read race
// included) so a deploy before the private-store migration changes
// nothing. Migration order: migrate the five files public -> private
// FIRST, then set the env var and redeploy.
// ---------------------------------------------------------------------------
function dataToken() {
  return process.env.BLOB_READ_WRITE_TOKEN_PRIVATE || '';
}

function privateJsonUrl(token, pathname) {
  return 'https://' + storeIdFromToken(token) + '.private.blob.vercel-storage.com/' + pathname;
}

// Origin-fresh fetch of one JSON data file. `publicUrl` is the legacy
// public-CDN URL, used only as the fallback while the private store is
// unconfigured. `timeoutMs` preserves each caller's existing timeout.
async function fetchDataFile(publicUrl, pathname, timeoutMs) {
  const priv = dataToken();
  if (priv) {
    return fetch(privateJsonUrl(priv, pathname) + '?cache=0', {
      headers: { authorization: 'Bearer ' + priv },
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs || 8000),
    });
  }
  return fetch(publicUrl + '?t=' + Date.now(), {
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs || 8000),
  });
}

// Saves one JSON data file to the data store: the private store (access
// 'private') when configured, the legacy public store otherwise.
// Photos/videos keep calling blobPut directly (public store, public
// access) and are unaffected.
async function saveDataFile(publicToken, pathname, body, contentType) {
  const priv = dataToken();
  if (priv) {
    return blobPut(priv, pathname, body, contentType, 'private');
  }
  return blobPut(publicToken, pathname, body, contentType, 'public');
}

function blobHeaders(token, extra) {
  return Object.assign(
    {
      authorization: 'Bearer ' + token,
      'x-api-version': API_VERSION,
      'x-vercel-blob-store-id': storeIdFromToken(token),
      'x-api-blob-request-id':
        storeIdFromToken(token) + ':' + Date.now() + ':' + Math.random().toString(16).slice(2),
      'x-api-blob-request-attempt': '0',
    },
    extra || {},
  );
}

async function blobPut(token, pathname, body, contentType, access) {
  const r = await fetch(BLOB_API + '/?pathname=' + encodeURIComponent(pathname), {
    method: 'PUT',
    body,
    headers: blobHeaders(token, {
      'x-vercel-blob-access': access || 'public',
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '1',
      'x-content-type': contentType,
      // max-age 0: a submitted review must be readable the instant it lands.
      'x-cache-control-max-age': '0',
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) {
    const txt = await r.text().catch(() => '');
    throw new Error('blob put failed: HTTP ' + r.status + ' ' + txt.slice(0, 200));
  }
  return r.json();
}

function sniffMime(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'image/png';
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP'
  ) return 'image/webp';
  return null;
}

// Validates a photo value and returns { buf, mime, ext }.
// Accepts a data URI (data:image/jpeg|png|webp;base64,...) or a raw base64
// string (mime is sniffed from magic bytes). Throws a plain Error with the
// message to return to the client on any problem. Same rules as admin.js
// parsePhoto: base64 JPEG/PNG/WebP, 2 MB max decoded.
function parsePhoto(data, label) {
  const who = label || 'photo';
  if (typeof data !== 'string' || !data.trim()) {
    throw new Error(who + ' must be a base64 JPEG, PNG or WebP image');
  }
  let mime = null;
  let b64 = null;
  const m = data.match(/^data:(image\/(jpeg|png|webp));base64,([A-Za-z0-9+/=\r\n]+)$/);
  if (m) {
    mime = m[1];
    b64 = m[3].replace(/\s+/g, '');
  } else {
    const s = data.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) {
      throw new Error(who + ' must be a base64 JPEG, PNG or WebP image');
    }
    b64 = s;
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0 || buf.length > MAX_PHOTO_BYTES) {
    throw new Error(who + ' must be under 2 MB');
  }
  const sniffed = sniffMime(buf);
  if (!sniffed) {
    throw new Error(who + ' must be a JPEG, PNG or WebP image');
  }
  mime = sniffed;
  const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/png' ? 'png' : 'webp';
  return { buf, mime, ext };
}

// Normalizes one stored review. Returns null for a garbage entry (no
// numeric id/productId); such entries are dropped on read, never served.
function normReview(r) {
  if (!r || typeof r !== 'object') return null;
  const id = Number(r.id);
  const productId = Number(r.productId);
  if (!id || !productId) return null;
  return {
    id,
    productId,
    name: String(r.name || ''),
    stars: Number(r.stars),
    text: String(r.text || ''),
    photo: String(r.photo || ''),
    hidden: r.hidden === true,
    createdAt: String(r.createdAt || ''),
  };
}

// Newest first; the id (Date.now(), strictly increasing per product list)
// breaks createdAt ties deterministically.
function newestFirst(a, b) {
  const d = String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  return d !== 0 ? d : b.id - a.id;
}

// Loads reviews.json. 404 means no reviews yet -> []. Anything else is a
// transient Blob failure and throws { status: 502 }.
async function loadReviews(token) {
  const r = await fetchDataFile(publicReviewsUrl(token), 'reviews.json', 8000);
  if (r.status === 404) return [];
  if (!r.ok) {
    const e = new Error('reviews read failed: HTTP ' + r.status);
    e.status = 502;
    throw e;
  }
  const data = await r.json();
  if (!Array.isArray(data)) {
    const e = new Error('reviews malformed (not an array)');
    e.status = 502;
    throw e;
  }
  return data.map(normReview).filter(Boolean);
}

async function saveReviews(token, reviews) {
  await saveDataFile(token, REVIEWS_PATH, Buffer.from(JSON.stringify(reviews), 'utf8'), 'application/json');
}

// Loads the live catalog (product-existence check for POST only; the GETs
// never need it). Throws { status, message }: 404 means products.json was
// never seeded; anything else is a transient Blob failure.
async function loadProducts(token) {
  const r = await fetchDataFile(publicCatalogUrl(token), 'products.json', 8000);
  if (r.status === 404) {
    const e = new Error('catalog not seeded yet (products.json missing in Blob)');
    e.status = 404;
    throw e;
  }
  if (!r.ok) {
    const e = new Error('catalog read failed: HTTP ' + r.status);
    e.status = 502;
    throw e;
  }
  const data = await r.json();
  if (!Array.isArray(data)) {
    const e = new Error('catalog malformed (not an array)');
    e.status = 502;
    throw e;
  }
  return data;
}

module.exports = async (req, res) => {
  // CORS (7 Dec 2026): storefront moved to GitHub Pages (mmperfumes.store)
  // while this API stays on Vercel (api.mmperfumes.store). Allow only the
  // store's own origins; answer preflights so cross-origin POSTs work.
  const _corsOrigin = req.headers && req.headers.origin;
  if (_corsOrigin === 'https://mmperfumes.store' || _corsOrigin === 'https://www.mmperfumes.store') res.setHeader('Access-Control-Allow-Origin', _corsOrigin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-password');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  res.setHeader('Cache-Control', 'no-store');
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    res.status(500).json({ ok: false, error: 'reviews not configured' });
    return;
  }

  if (req.method === 'GET') {
    try {
      const productParam =
        req.query && req.query.product !== undefined ? req.query.product : undefined;
      const reviews = await loadReviews(token);
      const visible = reviews.filter((r) => !r.hidden).sort(newestFirst);
      if (productParam !== undefined) {
        const productId = Number(productParam);
        if (!productId) {
          res.status(400).json({ ok: false, error: 'invalid product id' });
          return;
        }
        res
          .status(200)
          .json({ ok: true, reviews: visible.filter((r) => r.productId === productId) });
        return;
      }
      // Summary: counts + averages (1 decimal) over visible reviews only.
      // A product with no visible reviews is absent from both maps.
      const counts = {};
      const sums = {};
      for (const r of visible) {
        if (!Number.isInteger(r.stars) || r.stars < 1 || r.stars > 5) continue;
        counts[r.productId] = (counts[r.productId] || 0) + 1;
        sums[r.productId] = (sums[r.productId] || 0) + r.stars;
      }
      const averages = {};
      for (const k of Object.keys(counts)) {
        averages[k] = Math.round((sums[k] / counts[k]) * 10) / 10;
      }
      res.status(200).json({ ok: true, counts, averages });
    } catch (e) {
      // Blob failure: 502 so the shop falls back to showing no counts.
      res.status(e.status || 502).json({ ok: false, error: e.message || 'reviews unavailable' });
    }
    return;
  }

  if (req.method === 'POST') {
    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch (e) {
        res.status(400).json({ ok: false, error: 'invalid JSON body' });
        return;
      }
    }
    body = body || {};
    try {
      const productId = Number(body.productId);
      if (!productId) {
        res.status(400).json({ ok: false, error: 'missing product id' });
        return;
      }
      // The product must exist in the live catalog. A missing/unreadable
      // catalog is a server failure (502), not a client error.
      let products;
      try {
        products = await loadProducts(token);
      } catch (e) {
        res.status(502).json({ ok: false, error: 'catalog unavailable' });
        return;
      }
      if (!products.some((p) => Number(p.id) === productId)) {
        res.status(400).json({ ok: false, error: 'unknown product' });
        return;
      }
      const name = String(body.name || '').trim();
      if (!name || name.length > 60) {
        res.status(400).json({ ok: false, error: 'name must be 1-60 characters' });
        return;
      }
      const stars = body.stars;
      if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
        res.status(400).json({ ok: false, error: 'stars must be an integer from 1 to 5' });
        return;
      }
      const text = String(body.text || '').trim();
      if (!text || text.length > 1000) {
        res.status(400).json({ ok: false, error: 'text must be 1-1000 characters' });
        return;
      }
      // Photo is optional: absent, null or '' all mean "no photo".
      // Everything is validated before any Blob write, so a bad submit
      // stores nothing (and uploads nothing).
      let parsed = null;
      if (body.photo !== undefined && body.photo !== null && body.photo !== '') {
        try {
          parsed = parsePhoto(body.photo, 'photo');
        } catch (e) {
          res.status(400).json({ ok: false, error: e.message });
          return;
        }
      }
      const reviews = await loadReviews(token);
      let id = Date.now();
      while (reviews.some((r) => r.id === id)) id += 1;
      let photoUrl = '';
      if (parsed) {
        const uploaded = await blobPut(
          token,
          'photos/reviews/' + productId + '-' + id + '.' + parsed.ext,
          parsed.buf,
          parsed.mime,
        );
        photoUrl = uploaded.url;
      }
      const review = {
        id,
        productId,
        name,
        stars,
        text,
        photo: photoUrl,
        hidden: false,
        createdAt: new Date().toISOString(),
      };
      reviews.push(review);
      await saveReviews(token, reviews);
      res.status(200).json({ ok: true, review });
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message || 'server error' });
    }
    return;
  }

  res.status(405).json({ ok: false, error: 'method not allowed' });
};

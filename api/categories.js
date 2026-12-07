// GET /api/categories — returns the live category list from Vercel Blob
// (categories.json), or the 4 standard categories when the object was never
// stored. No-store: the admin UI reads this fresh after every category
// edit, and the shop reads labels from here (a product's stored catLabel
// is only refreshed on its next update, so it must never be treated as
// the source of truth for a label).
//
// Blob access uses the raw REST API (no SDK dependency), same as
// products.js / admin.js. The public download URL is derived from the
// token:
//   token = vercel_blob_rw_<storeId>_<random>
//   url   = https://<storeId>.public.blob.vercel-storage.com/categories.json
// (storeId has any leading "store_" stripped.)

const API_VERSION = '13';
const CATEGORIES_PATH = 'categories.json';
const CAT_LABELS = {
  men: "Men’s Fragrances",
  women: "Women’s Fragrances",
  unisex: 'Unisex',
  new: 'New Arrivals',
};

function storeIdFromToken(token) {
  const parts = String(token || '').split('_');
  let id = parts[3] || '';
  if (id.startsWith('store_')) id = id.slice('store_'.length);
  return id;
}

function publicCategoriesUrl(token) {
  return 'https://' + storeIdFromToken(token) + '.public.blob.vercel-storage.com/' + CATEGORIES_PATH;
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

function standardCategories() {
  return Object.keys(CAT_LABELS).map((key) => ({ key, label: CAT_LABELS[key], custom: false }));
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
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'method not allowed' });
    return;
  }
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    res.status(500).json({ error: 'blob not configured' });
    return;
  }
  try {
    const r = await fetchDataFile(publicCategoriesUrl(token), 'categories.json', 5000);
    res.setHeader('Cache-Control', 'no-store');
    // categories.json was never stored: the 4 standards are the list.
    if (r.status === 404) {
      res.status(200).json(standardCategories());
      return;
    }
    if (!r.ok) {
      res.status(502).json({ error: 'categories unavailable', status: r.status });
      return;
    }
    const data = await r.json();
    if (!Array.isArray(data)) {
      res.status(502).json({ error: 'categories malformed' });
      return;
    }
    res.status(200).json(data);
  } catch (e) {
    res.status(502).json({ error: 'categories unavailable' });
  }
};

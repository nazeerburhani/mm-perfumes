// GET /api/products — returns the LIVE catalog from Vercel Blob (products.json),
// normalized (numbers/booleans, discount recomputed from the two prices).
// The storefront fetches this on load and merges it over its baked-in data.
// If Blob is unreachable the endpoint answers 502 and the storefront falls
// back to its baked-in catalog, so the shop never goes blank.
// Every product carries `cats` (the category array, normalized from `cat`
// for old records) alongside the legacy single `cat` (the primary
// category, i.e. cats[0]).
//
// Blob access uses the raw REST API (no SDK dependency):
//   PUT/GET https://vercel.com/api/blob/?pathname=...
//   headers: Authorization: Bearer <BLOB_READ_WRITE_TOKEN>,
//            x-api-version: 13, x-vercel-blob-store-id: <store id>
// The public download URL is derived from the token:
//   token = vercel_blob_rw_<storeId>_<random>
//   url   = https://<storeId>.public.blob.vercel-storage.com/products.json
// (storeId has any leading "store_" stripped.)

const BLOB_API = 'https://vercel.com/api/blob';
const API_VERSION = '13';

function storeIdFromToken(token) {
  const parts = String(token || '').split('_');
  let id = parts[3] || '';
  if (id.startsWith('store_')) id = id.slice('store_'.length);
  return id;
}

function publicJsonUrl(token) {
  return 'https://' + storeIdFromToken(token) + '.public.blob.vercel-storage.com/products.json';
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

function toBool(v) {
  return v === true || v === 1 || v === 'True' || v === 'true' || v === '1';
}

// Normalize one product: the baked-in export carries string types for the
// 12 newest products (price: "3500", stock: "True"). The storefront's fmt()
// calls Number.toLocaleString, which on a string renders "Rs 3500" instead
// of "Rs 3,500" — so everything must be a real number/boolean here.
// The discount is always recomputed from the two prices, so price/reg/disc
// can never drift apart.
function normProduct(p) {
  const n = Object.assign({}, p);
  n.id = Number(n.id);
  n.price = Number(n.price);
  n.reg = Number(n.reg);
  n.stock = toBool(n.stock);
  if (!(n.reg > 0)) n.reg = n.price;
  if (!(n.price > 0)) n.price = n.reg;
  if (n.price > n.reg) n.price = n.reg;
  n.disc = n.reg > 0 ? Math.round((1 - n.price / n.reg) * 100) : 0;
  if (n.disc < 0) n.disc = 0;
  if (n.disc > 90) n.disc = 90;
  // staged2, mood and updatedAt pass through untouched: they are carried by
  // Object.assign above, never stripped.
  // `qty` (stock quantity) is ADMIN-ONLY and is stripped here, on the
  // public endpoint, so customers never see how many bottles are left —
  // the shop only ever shows the derived `stock` (In Stock / Out of
  // Stock). The admin portal reads qty through the password-protected
  // /api/admin `catalog` action instead.
  delete n.qty;
  delete n.quantity;
  // `best` stays the "Best For" occasions STRING; `bestSeller` is the
  // boolean Best Sellers flag, default false when absent.
  n.bestSeller = toBool(n.bestSeller);
  // Multi-category: `cats` is the category array; `cat` is the primary
  // (first entry) for backward compatibility. Old records carry no cats,
  // so normalize to [cat] on read — the shop always receives a valid
  // cats array. A present non-empty array is kept as-is.
  if (!Array.isArray(n.cats) || n.cats.length === 0) {
    n.cats = [n.cat];
  }
  return n;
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
    const r = await fetchDataFile(publicJsonUrl(token), 'products.json', 5000);
    if (!r.ok) {
      res.status(502).json({ error: 'catalog unavailable', status: r.status });
      return;
    }
    const data = await r.json();
    if (!Array.isArray(data)) {
      res.status(502).json({ error: 'catalog malformed' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(data.map(normProduct));
  } catch (e) {
    res.status(502).json({ error: 'catalog unavailable' });
  }
};

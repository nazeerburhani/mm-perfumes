// GET /api/site — returns the brand-video site config from Vercel Blob
// (site.json), a small object { video: { url, title } | null }.
//   GET  -> { ok: true, video: { url, title } | null }
//           video is null when site.json was never stored (404) or holds
//           no video. The shop hides the brand-video widget when the
//           video is null AND when this endpoint answers 502.
//   else -> 405.
// Blob failure (read error or malformed JSON) -> 502, never a stale or
// guessed video.
//
// Blob access uses the raw REST API (no SDK dependency), same as
// products.js / categories.js. The public download URL is derived from
// the token:
//   token = vercel_blob_rw_<storeId>_<random>
//   url   = https://<storeId>.public.blob.vercel-storage.com/site.json
// (storeId has any leading "store_" stripped.)

const SITE_PATH = 'site.json';

function storeIdFromToken(token) {
  const parts = String(token || '').split('_');
  let id = parts[3] || '';
  if (id.startsWith('store_')) id = id.slice('store_'.length);
  return id;
}

function publicSiteUrl(token) {
  return 'https://' + storeIdFromToken(token) + '.public.blob.vercel-storage.com/' + SITE_PATH;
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

// Normalizes the stored video value: only { url, title } is ever served,
// and only when url is a non-empty string; anything else reads as "no
// video" rather than erroring the shop.
function normSiteVideo(video) {
  if (!video || typeof video !== 'object' || Array.isArray(video)) return null;
  const url = typeof video.url === 'string' ? video.url.trim() : '';
  if (!url) return null;
  return { url, title: typeof video.title === 'string' ? video.title : '' };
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
  if (req.method !== 'GET') {
    res.status(405).json({ ok: false, error: 'method not allowed' });
    return;
  }
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    res.status(500).json({ ok: false, error: 'site not configured' });
    return;
  }
  try {
    const r = await fetchDataFile(publicSiteUrl(token), 'site.json', 5000);
    // site.json was never stored: no video configured yet, not an error.
    if (r.status === 404) {
      res.status(200).json({ ok: true, video: null });
      return;
    }
    if (!r.ok) {
      res.status(502).json({ ok: false, error: 'site unavailable', status: r.status });
      return;
    }
    const data = await r.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      res.status(502).json({ ok: false, error: 'site malformed' });
      return;
    }
    res.status(200).json({ ok: true, video: normSiteVideo(data.video) });
  } catch (e) {
    res.status(502).json({ ok: false, error: 'site unavailable' });
  }
};

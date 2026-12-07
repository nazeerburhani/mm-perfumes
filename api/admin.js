// POST /api/admin — the owner portal's write API. All actions need the shared
// admin password (env ADMIN_PASSWORD), checked on every call; nothing is kept
// in a session. The catalog lives in Vercel Blob as products.json; every write
// reads it fresh, modifies it, and PUTs it back (allowOverwrite).
//
// Actions (JSON body { password, action, ... }):
//   login  {}                                  -> { ok: true } if password right
//   toggle { id, stock }                       -> set one product in/out of stock
//             (on a quantity-tracked product: turning stock OFF sets its
//             quantity to 0; turning it ON while quantity is 0 is a 400 —
//             set a quantity first, so stock can never claim stock that
//             does not exist)
//   catalog {}                               -> { ok, products: [...] } the
//             full catalog INCLUDING each product's admin-only `qty`
//             (password-protected; the public /api/products never carries
//             qty — customers only ever see In Stock / Out of Stock)
//   quantity_set { id, quantity }            -> set a product's exact stock
//             quantity (integer 0..9999); stock becomes quantity > 0, so
//             quantity 0 flips it Out of Stock automatically
//   quantity_adjust { id, delta }            -> change a product's quantity
//             by delta (integer -999..999, e.g. -1 for one offline sale,
//             -5 for five sold offline, +50 for a new delivery); the
//             result is clamped at 0 and stock becomes quantity > 0
//   update { id, name?, price?, reg?, best?, bestSeller?, cat?, cats?,
//            photo?, photoField?, photoUrl? }
//          or { id, fields: { ...same keys... } } (old live-UI shape; the
//          `fields` wrapper wins on any key it sets).
//          -> edit name and/or prices. The discount % is ALWAYS recomputed
//             server-side from the two prices (disc = round((1-price/reg)*100),
//             clamped 0-90), so price/reg/disc can never drift apart. A
//             client-sent disc is ignored for storage (the client already
//             recomputed the sale price from the OFF % the owner typed before
//             sending). The Best Sellers / Top 10 flag is the boolean
//             `bestSeller`; a boolean `best` is accepted as an alias and
//             stored as `bestSeller`. The legacy `best` field is the "Best
//             For" occasions STRING and is NEVER overwritten — a non-boolean
//             `best` is ignored entirely.
//             `photo` (base64 image, data URI or raw base64) + `photoField`
//             ('img' | 'staged2' | 'mood') replaces that photo slot: the image
//             is uploaded to Blob and the field set to the public URL.
//             `photoUrl` + `photoField` re-points that photo slot to a
//             site-hosted file WITHOUT uploading anything to Blob (Blob
//             offload, 7 Dec 2026): only an `assets/...` image path or an
//             https://mmperfumes.store (or www) URL is accepted, so a caller
//             can never point a product image at an arbitrary host. The
//             replaced Blob-hosted photo is deleted best-effort, exactly
//             as the `photo` path does. Send either `photo` or `photoUrl`,
//             never both.
//             `cats` (an array of category keys) moves the product to those
//             categories: every entry is validated against the LIVE
//             categories list (400 'unknown category' otherwise), deduped
//             in order; p.cats is the array, p.cat/p.catLabel follow the
//             FIRST entry (the primary category). An empty array is a 400
//             ('choose at least one category'). The legacy single `cat`
//             still works when `cats` is absent: cat + catLabel are set
//             from it and p.cats is reset to [cat]. When neither `cats`
//             nor `cat` is sent, both are left untouched.
//   bulk   { ids: [...], stock?, bestSeller? } -> set stock and/or the
//             Best Sellers flag for many products in one call; at least one
//             of stock/bestSeller must be a boolean. One catalog write.
//             Returns { ok, updated: [ids], failed: [{ id, error }] }.
//   categories {}                           -> { ok, categories: [...] }
//             (the 4 standards when categories.json was never stored)
//   category_add { name }                   -> append a custom category
//             (key = slug of the name); 400 on empty/too-long name, empty
//             slug, or a key collision. Returns { ok, category }.
//   category_rename { key, name }           -> rename a CUSTOM category
//             only; 400 for standard or unknown keys. Returns
//             { ok, category }. NOTE: renaming does NOT rewrite existing
//             products' stored catLabel — the shop must read labels from
//             the categories list, not the product's stored catLabel; a
//             product's stored catLabel only follows on its next update.
//   category_delete { key }                 -> delete a CUSTOM category
//             only; 400 for standard or unknown keys, and 400 (with the
//             product count in the message) while any product still lists
//             it in its categories — primary or not (membership in `cats`
//             or `cat`). Returns { ok, deleted: key }.
//   add    { name, price, reg, cat, cats?, top, heart, base, desc?, best?,
//            bestSeller?, photo, photo2?, photo3? }
//          or { product: { ...same keys... }, photoData, photoType }
//          (old live-UI shape; the `product` wrapper wins on any key it
//          sets, and legacy `photoData` is still accepted as the main photo).
//          -> uploads up to 3 photos to Blob (photos/<slug>-<id>.<ext>,
//             photo2/photo3 get -2/-3 suffixes) and appends a full product:
//             photo -> img, photo2 -> staged2, photo3 -> mood. `bestSeller`
//             is a boolean, default false (boolean `best` accepted as alias).
//   delete { id }                              -> remove one product (used for
//             test cleanup; not exposed in the admin page UI).
//   reviews {}                               -> { ok, reviews: [...] } ALL
//             reviews INCLUDING hidden ones, newest first (moderation list).
//   review_hide { id, hidden }               -> set a review's hidden flag
//             (hidden must be a boolean). Returns { ok, review }.
//   review_delete { id }                     -> remove one review; its
//             Blob-hosted photo is deleted best-effort. Returns
//             { ok, deleted: id }.
//   video_upload_token { filename, contentType }
//          -> mints a Blob client-upload token for one brand video:
//             { ok, token, pathname, url }. contentType must be
//             video/mp4 or video/webm and the filename extension must
//             match; anything else is a 400 and nothing is minted.
//             The token is minted with the Blob read-write token via
//             @vercel/blob/client's generateClientTokenFromReadWriteToken
//             (NOTE: that function lives ONLY in the '@vercel/blob/client'
//             subpath — the main '@vercel/blob' entrypoint does NOT export
//             it), pathname videos/brand-<Date.now()>.<ext>, public
//             access, 500 MB cap, 1-hour expiry, multipart flag when the file is over 100 MB. The browser then
//             uploads the file DIRECTLY to Blob with the SDK client
//             `put()` (see the client-upload protocol in the task report);
//             the video never passes through this function.
//   video_set { url, title? }               -> writes site.json
//             { video: { url, title } }. url must be an https URL
//             (a Blob public URL for uploads, or any https URL for the
//             URL-fallback path); title is optional, trimmed, max 80
//             chars. Returns { ok, video }.
//   video_remove {}                          -> sets site.json
//             { video: null } and best-effort deletes the stored Blob
//             object when the current video URL is a Blob public URL.
//             Returns { ok, video: null }.
// The brand video lives in Blob as site.json (see api/site.js for the
// public read shape); it is a site-config object, separate from the
// catalog, categories and reviews.
// Reviews live in Blob as reviews.json (see api/reviews.js for the shape);
// the public submit endpoint needs no password, these three actions do
// (same check as every other action above).
//
// Blob access uses the raw REST API (no SDK dependency), same as products.js:
//   PUT https://vercel.com/api/blob/?pathname=...
//   POST https://vercel.com/api/blob/delete   { urls: [...] }
//   headers: Authorization: Bearer <BLOB_READ_WRITE_TOKEN>,
//            x-api-version: 13, x-vercel-blob-store-id: <store id>,
//            x-vercel-blob-access: public, x-add-random-suffix: 0,
//            x-allow-overwrite: 1, x-content-type, x-cache-control-max-age

const crypto = require('crypto');

const BLOB_API = 'https://vercel.com/api/blob';
const API_VERSION = '13';
const CATALOG_PATH = 'products.json';
const CATEGORIES_PATH = 'categories.json';
const REVIEWS_PATH = 'reviews.json';
const SITE_PATH = 'site.json';
const MAX_PHOTO_BYTES = 2 * 1024 * 1024; // 2 MB decoded; function payload ceiling is 4.5 MB
// Brand video (client upload): the video file goes straight from the
// browser to Blob, so the 500 MB cap is enforced by the minted token, not
// by this function's payload ceiling.
const VIDEO_MAX_BYTES = 500 * 1024 * 1024;
const VIDEO_CONTENT_TYPES = { 'video/mp4': 'mp4', 'video/webm': 'webm' };
// Client tokens minted by @vercel/blob default to expiring 30 SECONDS
// after minting (verified in the installed SDK source) — far too tight
// for a user to pick a file and start a 500 MB upload on a slow
// connection. Minted tokens therefore carry an explicit 12-hour expiry.
const VIDEO_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const VIDEO_TITLE_MAX = 80;
const CAT_LABELS = {
  men: "Men’s Fragrances",
  women: "Women’s Fragrances",
  unisex: 'Unisex',
  new: 'New Arrivals',
};

// The 4 standard categories, in display order. categories.json in Blob
// holds this same shape (plus custom entries { key, label, custom: true });
// when it was never stored, the standards are the whole list.
const STANDARD_CATEGORIES = Object.keys(CAT_LABELS).map((key) => ({
  key,
  label: CAT_LABELS[key],
  custom: false,
}));

function storeIdFromToken(token) {
  const parts = String(token || '').split('_');
  let id = parts[3] || '';
  if (id.startsWith('store_')) id = id.slice('store_'.length);
  return id;
}

function publicJsonUrl(token) {
  return 'https://' + storeIdFromToken(token) + '.public.blob.vercel-storage.com/' + CATALOG_PATH;
}

function publicCategoriesUrl(token) {
  return 'https://' + storeIdFromToken(token) + '.public.blob.vercel-storage.com/' + CATEGORIES_PATH;
}

function publicReviewsUrl(token) {
  return 'https://' + storeIdFromToken(token) + '.public.blob.vercel-storage.com/' + REVIEWS_PATH;
}

function publicSiteUrl(token) {
  return 'https://' + storeIdFromToken(token) + '.public.blob.vercel-storage.com/' + SITE_PATH;
}

function publicBlobUrl(token, pathname) {
  return 'https://' + storeIdFromToken(token) + '.public.blob.vercel-storage.com/' + pathname;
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

function toBool(v) {
  return v === true || v === 1 || v === 'True' || v === 'true' || v === '1';
}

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
  // `best` is the "Best For" occasions STRING — never touched here.
  // `bestSeller` is the boolean Best Sellers / Top 10 flag, default false.
  n.bestSeller = toBool(n.bestSeller);
  // Stock quantity (ADMIN-ONLY, never served by /api/products):
  // null = not tracked yet — the manual stock toggle rules, exactly as
  // before. A whole number 0..9999 = tracked — stock is derived from it
  // (quantity > 0 means in stock, 0 means out of stock).
  if (n.qty === null || n.qty === undefined || n.qty === '') n.qty = null;
  else {
    const q = Math.floor(Number(n.qty));
    n.qty = isFinite(q) ? Math.max(0, Math.min(9999, q)) : null;
  }
  // Multi-category: `cats` is the category array; `cat` is the primary
  // (first entry) for backward compatibility. Old records carry no cats,
  // so normalize to [cat] on load — every save therefore normalizes old
  // data, and GET (products.js) applies the same rule on read.
  if (!Array.isArray(n.cats) || n.cats.length === 0) {
    n.cats = [n.cat];
  }
  return n;
}

function discOf(price, reg) {
  if (!(reg > 0) || !(price > 0)) return 0;
  const d = Math.round((1 - price / reg) * 100);
  return Math.max(0, Math.min(90, d));
}

// Validates a stock quantity: whole number 0..9999, or null to clear
// tracking. Returns the number, null, or undefined when the value is
// not a usable quantity at all.
function normQty(v) {
  if (v === null || v === undefined || v === '') return null;
  const q = Math.floor(Number(v));
  if (!isFinite(q) || q < 0 || q > 9999 || String(v).trim() === '') return undefined;
  return q;
}

// Applies a tracked quantity to a product: stock follows the quantity,
// so 0 always means Out of Stock and any positive number means In Stock.
function applyQty(p, q) {
  p.qty = q;
  p.stock = q > 0;
}

function passwordsEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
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
      // max-age 0: the catalog must be readable the instant a write lands.
      // (60s here caused 5-20s read lag after every admin write, measured
      // 23 Nov on the live deploy.)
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

async function blobDelete(token, urls) {
  const r = await fetch(BLOB_API + '/delete', {
    method: 'POST',
    headers: blobHeaders(token, { 'content-type': 'application/json' }),
    body: JSON.stringify({ urls }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) {
    const txt = await r.text().catch(() => '');
    throw new Error('blob delete failed: HTTP ' + r.status + ' ' + txt.slice(0, 200));
  }
}

// Loads the live catalog. Throws { status, message }: 404 means products.json
// was never seeded; anything else is a transient Blob failure. Writes refuse
// to proceed on ANY load failure, so a bad read can never wipe the catalog.
async function loadProducts(token) {
  const r = await fetchDataFile(publicJsonUrl(token), 'products.json', 8000);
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
  return data.map(normProduct);
}

async function saveProducts(token, products) {
  await saveDataFile(token, CATALOG_PATH, Buffer.from(JSON.stringify(products), 'utf8'), 'application/json');
}

// Loads the live category list. 404 means categories.json was never stored,
// so the 4 standards are the list; anything else is a transient Blob
// failure and throws like loadProducts. Entries are normalized to
// { key, label, custom }.
async function loadCategories(token) {
  const r = await fetchDataFile(publicCategoriesUrl(token), 'categories.json', 8000);
  if (r.status === 404) {
    return STANDARD_CATEGORIES.map((c) => Object.assign({}, c));
  }
  if (!r.ok) {
    const e = new Error('categories read failed: HTTP ' + r.status);
    e.status = 502;
    throw e;
  }
  const data = await r.json();
  if (!Array.isArray(data)) {
    const e = new Error('categories malformed (not an array)');
    e.status = 502;
    throw e;
  }
  return data
    .filter((c) => c && typeof c.key === 'string' && c.key && typeof c.label === 'string' && c.label)
    .map((c) => ({ key: c.key, label: c.label, custom: toBool(c.custom) }));
}

async function saveCategories(token, categories) {
  await saveDataFile(token, CATEGORIES_PATH, Buffer.from(JSON.stringify(categories), 'utf8'), 'application/json');
}

// Normalizes one stored review. Returns null for a garbage entry (no
// numeric id/productId); such entries are dropped on read, never served.
// Same shape as api/reviews.js normReview.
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

// Newest first; the id (Date.now()) breaks createdAt ties deterministically.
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

// Loads site.json (the brand-video site config). 404 means it was never
// stored -> { video: null }. Anything else is a transient Blob failure
// and throws { status: 502 }; a stored value that is not an object is
// malformed and throws the same way, so a corrupt config can never be
// served as a video.
async function loadSite(token) {
  const r = await fetchDataFile(publicSiteUrl(token), 'site.json', 8000);
  if (r.status === 404) return { video: null };
  if (!r.ok) {
    const e = new Error('site read failed: HTTP ' + r.status);
    e.status = 502;
    throw e;
  }
  const data = await r.json();
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    const e = new Error('site malformed (not an object)');
    e.status = 502;
    throw e;
  }
  return data;
}

async function saveSite(token, site) {
  await saveDataFile(token, SITE_PATH, Buffer.from(JSON.stringify(site), 'utf8'), 'application/json');
}

// Normalizes a stored video value to { url, title } | null (same rule as
// api/site.js): only a non-empty-string url counts as a video.
function normSiteVideo(video) {
  if (!video || typeof video !== 'object' || Array.isArray(video)) return null;
  const url = typeof video.url === 'string' ? video.url.trim() : '';
  if (!url) return null;
  return { url, title: typeof video.title === 'string' ? video.title : '' };
}

// True for a URL hosted on this Blob store (same idiom as the photo
// cleanup in update/delete/review_delete). The Blob delete API takes the
// full public URL, so no pathname parsing is needed for the delete call.
function isBlobUrl(url) {
  return typeof url === 'string' && url.indexOf('blob.vercel-storage.com') > -1;
}

// Validates a `cats` array against the live category list. Returns the
// validated keys, deduped preserving order. Throws a plain Error with the
// client-facing message on any problem: non-array input, an empty array
// ('choose at least one category'), or an entry not in the list
// ('unknown category'). Callers turn it into a 400.
function validateCats(cats, categories) {
  if (!Array.isArray(cats)) throw new Error('cats must be an array');
  if (cats.length === 0) throw new Error('choose at least one category');
  const seen = new Set();
  const out = [];
  for (const raw of cats) {
    const key = String(raw);
    if (!categories.some((c) => c.key === key)) throw new Error('unknown category');
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

function slugOf(name, fallback) {
  const s = String(name || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || fallback;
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
// message to return to the client on any problem.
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

async function uploadPhoto(token, pathname, parsed) {
  const uploaded = await blobPut(token, pathname, parsed.buf, parsed.mime);
  return uploaded.url;
}

function touch(p) {
  p.updatedAt = new Date().toISOString();
}

function bad(res, status, message) {
  res.status(status).json({ ok: false, error: message });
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
  if (req.method !== 'POST') {
    bad(res, 405, 'method not allowed');
    return;
  }
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (e) {
      bad(res, 400, 'invalid JSON body');
      return;
    }
  }
  body = body || {};

  const adminPassword = process.env.ADMIN_PASSWORD;
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!adminPassword || !token) {
    bad(res, 500, 'admin not configured');
    return;
  }
  if (!passwordsEqual(body.password, adminPassword)) {
    bad(res, 401, 'wrong password');
    return;
  }

  const action = body.action;

  try {
    if (action === 'login') {
      res.status(200).json({ ok: true });
      return;
    }

    if (action === 'toggle') {
      const id = Number(body.id);
      const stock = toBool(body.stock);
      if (!id) return bad(res, 400, 'missing product id');
      const products = await loadProducts(token);
      const p = products.find((x) => x.id === id);
      if (!p) return bad(res, 404, 'product not found');
      // Quantity-tracked product: the quantity IS the stock. Turning it
      // off means the stock is gone (quantity 0); turning it on while
      // quantity is 0 is refused — set a quantity first.
      if (p.qty !== null && p.qty !== undefined) {
        if (!stock) {
          p.qty = 0;
          p.stock = false;
        } else if (p.qty === 0) {
          return bad(res, 400, 'quantity is 0 — set a quantity first');
        } else {
          p.stock = true;
        }
      } else {
        p.stock = stock;
      }
      touch(p);
      await saveProducts(token, products);
      res.status(200).json({ ok: true, product: p });
      return;
    }

    // Admin-only catalog: the full catalog WITH each product's qty, for
    // the admin portal. The public /api/products endpoint strips qty, so
    // this password-protected action is the only place qty is served.
    if (action === 'catalog') {
      const products = await loadProducts(token);
      res.status(200).json({ ok: true, products });
      return;
    }

    if (action === 'quantity_set') {
      const id = Number(body.id);
      const quantity = normQty(body.quantity);
      if (!id) return bad(res, 400, 'missing product id');
      if (quantity === undefined || quantity === null) return bad(res, 400, 'quantity must be a whole number from 0 to 9999');
      const products = await loadProducts(token);
      const p = products.find((x) => x.id === id);
      if (!p) return bad(res, 404, 'product not found');
      applyQty(p, quantity);
      touch(p);
      await saveProducts(token, products);
      res.status(200).json({ ok: true, product: p });
      return;
    }

    if (action === 'quantity_adjust') {
      const id = Number(body.id);
      const delta = Math.floor(Number(body.delta));
      if (!id) return bad(res, 400, 'missing product id');
      if (!isFinite(delta) || delta === 0 || delta < -999 || delta > 999) {
        return bad(res, 400, 'delta must be a whole number from -999 to 999, not 0');
      }
      const products = await loadProducts(token);
      const p = products.find((x) => x.id === id);
      if (!p) return bad(res, 404, 'product not found');
      // Untracked products start tracking at 0 before the adjustment, so
      // a +50 delivery starts them at 50 and a -1 offline sale from an
      // untracked product cannot go below 0.
      const current = p.qty === null || p.qty === undefined ? 0 : p.qty;
      applyQty(p, Math.max(0, current + delta));
      touch(p);
      await saveProducts(token, products);
      res.status(200).json({ ok: true, product: p });
      return;
    }

    if (action === 'update') {
      const id = Number(body.id);
      // Two shapes accepted: the rebuilt UI sends flat top-level fields
      // ({ id, name?, price?, reg?, best?, bestSeller?, photo?, photoField? });
      // the current live UI sends a nested `fields:` wrapper. Merge them,
      // with the `fields` wrapper winning on any key it sets.
      const f = {};
      for (const k of ['name', 'price', 'reg', 'best', 'bestSeller', 'cat', 'cats', 'photo', 'photoField', 'photoUrl', 'qty']) {
        if (body[k] !== undefined) f[k] = body[k];
      }
      Object.assign(f, body.fields || {});
      if (!id) return bad(res, 400, 'missing product id');
      const products = await loadProducts(token);
      const p = products.find((x) => x.id === id);
      if (!p) return bad(res, 404, 'product not found');
      if (f.name !== undefined) {
        const name = String(f.name).trim();
        if (!name || name.length > 120) return bad(res, 400, 'name must be 1-120 characters');
        p.name = name;
        p.full = 'Impression of ' + name + ' by MM Perfumes';
      }
      // Category: validated against the LIVE categories list (custom
      // categories included). `cats` (an array) is the multi-category
      // form: every entry is validated, deduped in order, and stored as
      // p.cats; p.cat/p.catLabel follow the FIRST entry (the primary
      // category). When only the legacy single `cat` is sent, cat +
      // catLabel are set from it and p.cats is reset to [cat], so cat and
      // cats can never disagree. When neither is sent, both are untouched.
      // `cats` wins over `cat` when both are sent.
      if (f.cats !== undefined || f.cat !== undefined) {
        const categories = await loadCategories(token);
        if (f.cats !== undefined) {
          let validated;
          try {
            validated = validateCats(f.cats, categories);
          } catch (e) {
            return bad(res, 400, e.message);
          }
          p.cats = validated;
          p.cat = validated[0];
          p.catLabel = categories.find((c) => c.key === validated[0]).label;
        } else {
          const catKey = String(f.cat);
          const entry = categories.find((c) => c.key === catKey);
          if (!entry) return bad(res, 400, 'unknown category');
          p.cat = entry.key;
          p.catLabel = entry.label;
          p.cats = [entry.key];
        }
      }
      let price = p.price;
      let reg = p.reg;
      if (f.price !== undefined) price = Number(f.price);
      if (f.reg !== undefined) reg = Number(f.reg);
      if (!(reg > 0)) return bad(res, 400, 'actual price must be a positive number');
      if (!(price > 0)) return bad(res, 400, 'sale price must be a positive number');
      if (price >= reg) return bad(res, 400, 'sale price must be below the actual price');
      p.price = price;
      p.reg = reg;
      p.disc = discOf(price, reg);
      // Stock quantity from the edit form: a number starts/updates
      // tracking (stock follows it); an empty value clears tracking and
      // leaves the manual stock toggle in charge, as before.
      if (f.qty !== undefined) {
        const q = normQty(f.qty);
        if (q === undefined) return bad(res, 400, 'quantity must be a whole number from 0 to 9999');
        if (q === null) p.qty = null;
        else applyQty(p, q);
      }
      // Best Seller flag lives under `bestSeller`. The legacy `best` field
      // is the "Best For" occasions STRING — it is NEVER overwritten. A
      // boolean `best` or `bestSeller` is stored as `bestSeller`
      // (`bestSeller` wins if both are sent); a non-boolean `best` is the
      // occasions string and is ignored entirely.
      if (f.bestSeller !== undefined || f.best !== undefined) {
        let v;
        if (f.bestSeller !== undefined) {
          if (typeof f.bestSeller !== 'boolean') return bad(res, 400, 'bestSeller must be true or false');
          v = f.bestSeller;
        } else if (typeof f.best === 'boolean') {
          v = f.best;
        }
        if (v !== undefined) p.bestSeller = v;
      }
      const photo = f.photo;
      const photoField = f.photoField;
      const photoUrl = f.photoUrl;
      if (photo !== undefined || photoField !== undefined || photoUrl !== undefined) {
        if (photoField === undefined) {
          return bad(res, 400, 'photoField is required with photo or photoUrl');
        }
        if (photoField !== 'img' && photoField !== 'staged2' && photoField !== 'mood') {
          return bad(res, 400, "photoField must be 'img', 'staged2' or 'mood'");
        }
        if (photo !== undefined && photoUrl !== undefined) {
          return bad(res, 400, 'send either photo or photoUrl, not both');
        }
        const oldUrl = p[photoField];
        if (photoUrl !== undefined) {
          // Direct re-point, no Blob upload (Blob offload): only a
          // site-hosted assets/ image path or an https mmperfumes.store URL.
          const u = String(photoUrl).trim();
          const okLocal =
            u.indexOf('assets/') === 0 && u.indexOf('..') === -1 && /\.(jpg|jpeg|png|webp)$/i.test(u);
          let okSite = false;
          try {
            const parsed = new URL(u);
            okSite =
              parsed.protocol === 'https:' &&
              (parsed.hostname === 'mmperfumes.store' || parsed.hostname === 'www.mmperfumes.store') &&
              /\.(jpg|jpeg|png|webp)$/i.test(parsed.pathname);
          } catch (e) {
            /* not a URL */
          }
          if (!okLocal && !okSite) {
            return bad(res, 400, 'photoUrl must be an assets/ path or an https://mmperfumes.store URL');
          }
          p[photoField] = u;
          if (photoField === 'mood') p.noMood = false;
        } else {
          if (photo === undefined) {
            return bad(res, 400, 'photo and photoField must be sent together');
          }
          let parsed;
          try {
            parsed = parsePhoto(photo, 'photo');
          } catch (e) {
            return bad(res, 400, e.message);
          }
          const slug = slugOf(p.name, 'product-' + p.id);
          const photoPath =
            'photos/' + slug + '-' + p.id + '-' + photoField + '-' + Date.now() + '.' + parsed.ext;
          const uploadedUrl = await uploadPhoto(token, photoPath, parsed);
          p[photoField] = uploadedUrl;
          if (photoField === 'mood') p.noMood = false;
        }
        // best-effort cleanup of the replaced Blob-hosted photo
        if (oldUrl && oldUrl.indexOf('blob.vercel-storage.com') > -1) {
          try {
            await blobDelete(token, [oldUrl]);
          } catch (e) {
            /* cleanup is best-effort; the photo replace already succeeded */
          }
        }
      }
      touch(p);
      await saveProducts(token, products);
      res.status(200).json({ ok: true, product: p });
      return;
    }

    if (action === 'add') {
      // Two shapes accepted: the rebuilt UI sends flat top-level fields
      // ({ name, price, reg, cat, top, heart, base, desc?, best?,
      //   bestSeller?, photo, photo2?, photo3? }); the current live UI
      // sends a nested `product:` wrapper + `photoData`/`photoType`.
      // Merge them, with the `product` wrapper winning on any key it sets.
      const f = {};
      for (const k of ['name', 'price', 'reg', 'cat', 'cats', 'notes', 'top', 'heart', 'base', 'desc', 'best', 'bestSeller', 'qty']) {
        if (body[k] !== undefined) f[k] = body[k];
      }
      Object.assign(f, body.product || {});
      const name = String(f.name || '').trim();
      const price = Number(f.price);
      const reg = Number(f.reg);
      // Notes: the rebuilt UI sends notes:{o:[...], c:[...], d:[...]} arrays;
      // flat top/heart/base strings (current live UI) are also accepted and
      // split on commas into arrays.
      const noteList = (v) => {
        if (Array.isArray(v)) return v.map((s) => String(s).trim()).filter(Boolean);
        if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter(Boolean);
        return [];
      };
      let oNotes = noteList(f.notes && f.notes.o);
      let cNotes = noteList(f.notes && f.notes.c);
      let dNotes = noteList(f.notes && f.notes.d);
      if (!oNotes.length) oNotes = noteList(f.top);
      if (!cNotes.length) cNotes = noteList(f.heart);
      if (!dNotes.length) dNotes = noteList(f.base);
      const top = oNotes[0] || '';
      const heart = cNotes[0] || '';
      const base = dNotes[0] || '';
      const desc = String(f.desc || '').trim();
      if (!name || name.length > 120) return bad(res, 400, 'name must be 1-120 characters');
      // Category: validated against the LIVE categories list (custom
      // categories included); when categories.json was never stored the
      // list is the 4 standards, i.e. CAT_LABELS as the fallback.
      // `cats` (an array) is the multi-category form: every entry is
      // validated, deduped in order; the first entry is the primary
      // category (p.cat/p.catLabel). Without `cats`, the legacy single
      // `cat` is used and p.cats is [cat]. Validated before any photo
      // upload, so a bad category stores nothing. `cats` wins over
      // `cat` when both are sent.
      const categories = await loadCategories(token);
      let cats;
      let cat;
      let catEntry;
      if (f.cats !== undefined) {
        try {
          cats = validateCats(f.cats, categories);
        } catch (e) {
          return bad(res, 400, e.message);
        }
        cat = cats[0];
        catEntry = categories.find((c) => c.key === cat);
      } else {
        cat = String(f.cat || '');
        catEntry = categories.find((c) => c.key === cat);
        if (!catEntry) return bad(res, 400, 'unknown category');
        cats = [cat];
      }
      if (!(reg > 0)) return bad(res, 400, 'actual price must be a positive number');
      if (!(price > 0)) return bad(res, 400, 'sale price must be a positive number');
      if (price >= reg) return bad(res, 400, 'sale price must be below the actual price');
      if (!top || !heart || !base) return bad(res, 400, 'all three key notes are required');
      // Best Seller flag lives under `bestSeller` (see update). A boolean
      // `best` or `bestSeller` is stored as `bestSeller` (`bestSeller`
      // wins if both are sent); a non-boolean `best` is ignored. The
      // legacy `best` occasions string stays '' on a new product, so the
      // storefront falls back to its computed "Best For".
      let bestSeller = false;
      if (f.bestSeller !== undefined) {
        if (typeof f.bestSeller !== 'boolean') return bad(res, 400, 'bestSeller must be true or false');
        bestSeller = f.bestSeller;
      } else if (typeof f.best === 'boolean') {
        bestSeller = f.best;
      }
      // Main photo: new `photo` field, legacy `photoData` still accepted.
      const mainPhoto = body.photo !== undefined ? body.photo : body.photoData;
      if (mainPhoto === undefined) return bad(res, 400, 'a product photo is required');
      let main;
      let second = null;
      let third = null;
      try {
        main = parsePhoto(mainPhoto, 'photo');
        if (body.photo2 !== undefined) second = parsePhoto(body.photo2, 'photo2');
        if (body.photo3 !== undefined) third = parsePhoto(body.photo3, 'photo3');
      } catch (e) {
        return bad(res, 400, e.message);
      }
      const id = Date.now();
      const slug = slugOf(name, 'product-' + id);
      const imgUrl = await uploadPhoto(token, 'photos/' + slug + '-' + id + '.' + main.ext, main);
      const staged2Url = second
        ? await uploadPhoto(token, 'photos/' + slug + '-' + id + '-2.' + second.ext, second)
        : '';
      const moodUrl = third
        ? await uploadPhoto(token, 'photos/' + slug + '-' + id + '-3.' + third.ext, third)
        : '';
      // A new product may start with a stock quantity (stock follows it);
      // without one it is untracked and in stock, as before.
      let newQty = null;
      if (f.qty !== undefined) {
        newQty = normQty(f.qty);
        if (newQty === undefined) return bad(res, 400, 'quantity must be a whole number from 0 to 9999');
      }
      const product = {
        id,
        name,
        full: 'Impression of ' + name + ' by MM Perfumes',
        cat,
        cats,
        catLabel: catEntry.label,
        price,
        reg,
        disc: discOf(price, reg),
        stock: newQty === null ? true : newQty > 0,
        qty: newQty,
        img: imgUrl,
        url: 'https://mmperfumes.store/product/impression-of-' + slug + '-by-mm-perfumes/',
        desc: desc || 'An impression of ' + name + ' by MM Perfumes.',
        notes: { o: oNotes, c: cNotes, d: dNotes },
        fam: '',
        season: '',
        best: '',
        bestSeller,
        mood: moodUrl,
        staged: '',
        detail: '',
        staged2: staged2Url,
        noMood: !moodUrl,
        moodLine: top + ' & ' + heart + ' over ' + base + '.',
      };
      touch(product);
      const products = await loadProducts(token);
      if (products.some((x) => x.id === id)) {
        return bad(res, 409, 'a product with this id already exists — try again');
      }
      products.push(normProduct(product));
      await saveProducts(token, products);
      res.status(200).json({ ok: true, product: products[products.length - 1] });
      return;
    }

    if (action === 'bulk') {
      const ids = body.ids;
      const stock = body.stock;
      const bestSeller = body.bestSeller;
      if (!Array.isArray(ids) || ids.length === 0) {
        return bad(res, 400, 'ids must be a non-empty list of product ids');
      }
      // At least one of stock / bestSeller must be present as a boolean;
      // whichever is present is applied. Stock-only calls behave exactly
      // as before.
      if (typeof stock !== 'boolean' && typeof bestSeller !== 'boolean') {
        return bad(res, 400, 'at least one of stock or bestSeller must be true or false');
      }
      const products = await loadProducts(token);
      const updated = [];
      const failed = [];
      const seen = new Set();
      for (const rawId of ids) {
        const id = Number(rawId);
        if (!id || seen.has(id)) {
          if (!id) failed.push({ id: rawId, error: 'invalid product id' });
          continue;
        }
        seen.add(id);
        const p = products.find((x) => x.id === id);
        if (!p) {
          failed.push({ id, error: 'product not found' });
          continue;
        }
        if (typeof stock === 'boolean') {
          // Quantity-tracked product: bulk-off means the stock is gone
          // (quantity 0); bulk-on while quantity is 0 is refused for
          // that product — set a quantity first.
          if (p.qty !== null && p.qty !== undefined) {
            if (!stock) {
              p.qty = 0;
              p.stock = false;
            } else if (p.qty === 0) {
              failed.push({ id, error: 'quantity is 0 — set a quantity first' });
              continue;
            } else {
              p.stock = true;
            }
          } else {
            p.stock = stock;
          }
        }
        if (typeof bestSeller === 'boolean') p.bestSeller = bestSeller;
        touch(p);
        updated.push(id);
      }
      await saveProducts(token, products);
      res.status(200).json({ ok: true, updated, failed });
      return;
    }

    if (action === 'categories') {
      const categories = await loadCategories(token);
      res.status(200).json({ ok: true, categories });
      return;
    }

    if (action === 'category_add') {
      const name = String(body.name || '').trim();
      if (!name || name.length > 60) return bad(res, 400, 'name must be 1-60 characters');
      const key = slugOf(name);
      if (!key) return bad(res, 400, 'name must contain letters or numbers');
      const categories = await loadCategories(token);
      if (categories.some((c) => c.key === key)) {
        return bad(res, 400, 'a category with this name already exists');
      }
      const category = { key, label: name, custom: true };
      categories.push(category);
      await saveCategories(token, categories);
      res.status(200).json({ ok: true, category });
      return;
    }

    if (action === 'category_rename') {
      const key = String(body.key || '');
      const name = String(body.name || '').trim();
      if (!name || name.length > 60) return bad(res, 400, 'name must be 1-60 characters');
      const categories = await loadCategories(token);
      const entry = categories.find((c) => c.key === key);
      if (!entry) return bad(res, 400, 'category not found');
      if (!entry.custom) return bad(res, 400, 'standard categories cannot be renamed');
      entry.label = name;
      await saveCategories(token, categories);
      res.status(200).json({ ok: true, category: entry });
      return;
    }

    if (action === 'category_delete') {
      const key = String(body.key || '');
      const categories = await loadCategories(token);
      const entry = categories.find((c) => c.key === key);
      if (!entry) return bad(res, 400, 'category not found');
      if (!entry.custom) return bad(res, 400, 'standard categories cannot be deleted');
      // Refuse while any product still uses the category; the count is in
      // the message so the UI can tell the owner how many to move. A
      // missing catalog (404) means no products exist yet.
      let products = [];
      try {
        products = await loadProducts(token);
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      // Membership count: a product counts if the key appears anywhere in
      // its `cats` array (primary or not) OR as its primary `cat`; `cats`
      // falls back to [cat] when missing/empty, same normalization as
      // normProduct.
      const count = products.filter((p) => {
        const cats = Array.isArray(p.cats) && p.cats.length > 0 ? p.cats : [p.cat];
        return cats.includes(key) || p.cat === key;
      }).length;
      if (count > 0) {
        return bad(
          res,
          400,
          'This category still has ' + count + ' product' + (count === 1 ? '' : 's') +
            ' — move them to another category first',
        );
      }
      await saveCategories(token, categories.filter((c) => c.key !== key));
      res.status(200).json({ ok: true, deleted: key });
      return;
    }

    if (action === 'delete') {
      const id = Number(body.id);
      if (!id) return bad(res, 400, 'missing product id');
      const products = await loadProducts(token);
      const i = products.findIndex((x) => x.id === id);
      if (i < 0) return bad(res, 404, 'product not found');
      const removed = products[i];
      products.splice(i, 1);
      await saveProducts(token, products);
      // best-effort photo cleanup for owner-added products (Blob-hosted photos only)
      if (removed.img && removed.img.indexOf('blob.vercel-storage.com') > -1) {
        try {
          await blobDelete(token, [removed.img]);
        } catch (e) {
          /* photo cleanup is best-effort; the catalog delete already succeeded */
        }
      }
      res.status(200).json({ ok: true, deleted: id });
      return;
    }

    if (action === 'reviews') {
      const reviews = await loadReviews(token);
      reviews.sort(newestFirst);
      res.status(200).json({ ok: true, reviews });
      return;
    }

    if (action === 'review_hide') {
      const id = Number(body.id);
      if (!id) return bad(res, 400, 'missing review id');
      if (typeof body.hidden !== 'boolean') return bad(res, 400, 'hidden must be true or false');
      const reviews = await loadReviews(token);
      const r = reviews.find((x) => x.id === id);
      if (!r) return bad(res, 404, 'review not found');
      r.hidden = body.hidden;
      await saveReviews(token, reviews);
      res.status(200).json({ ok: true, review: r });
      return;
    }

    if (action === 'review_delete') {
      const id = Number(body.id);
      if (!id) return bad(res, 400, 'missing review id');
      const reviews = await loadReviews(token);
      const i = reviews.findIndex((x) => x.id === id);
      if (i < 0) return bad(res, 404, 'review not found');
      const removed = reviews[i];
      reviews.splice(i, 1);
      await saveReviews(token, reviews);
      // best-effort photo cleanup (Blob-hosted photos only)
      if (removed.photo && removed.photo.indexOf('blob.vercel-storage.com') > -1) {
        try {
          await blobDelete(token, [removed.photo]);
        } catch (e) {
          /* photo cleanup is best-effort; the review delete already succeeded */
        }
      }
      res.status(200).json({ ok: true, deleted: id });
      return;
    }

    if (action === 'video_upload_token') {
      const filename = typeof body.filename === 'string' ? body.filename.trim() : '';
      const contentType = typeof body.contentType === 'string' ? body.contentType.trim() : '';
      if (!filename) return bad(res, 400, 'filename is required');
      if (!VIDEO_CONTENT_TYPES[contentType]) {
        return bad(res, 400, 'contentType must be video/mp4 or video/webm');
      }
      const ext = filename.includes('.') ? filename.split('.').pop().toLowerCase() : '';
      if (ext !== VIDEO_CONTENT_TYPES[contentType]) {
        return bad(res, 400, 'filename extension must match contentType (.' + VIDEO_CONTENT_TYPES[contentType] + ')');
      }
      // Lazy require: the SDK is only needed for this one action, so a
      // deploy that somehow lacks @vercel/blob degrades ONLY video
      // uploads (500 here) instead of breaking the whole admin API at
      // load time. The minter lives in the '@vercel/blob/client'
      // subpath — the main entrypoint does not export it.
      let generateClientTokenFromReadWriteToken;
      try {
        ({ generateClientTokenFromReadWriteToken } = require('@vercel/blob/client'));
      } catch (e) {
        return bad(res, 500, 'video upload not configured');
      }
      if (typeof generateClientTokenFromReadWriteToken !== 'function') {
        return bad(res, 500, 'video upload not configured');
      }
      const pathname = 'videos/brand-' + Date.now() + '.' + ext;
      // Multipart flag: the client asks for it when the file is over
      // 100 MB; the SDK's multipart upload endpoints only accept a
      // token minted with multipart: true (mirrors the SDK's own
      // handleUpload flow, which mints the flag from the request).
      const multipart = body.multipart === true;
      const clientToken = await generateClientTokenFromReadWriteToken({
        token,
        pathname,
        maximumSizeInBytes: VIDEO_MAX_BYTES,
        allowedContentTypes: [contentType],
        validUntil: Date.now() + VIDEO_TOKEN_TTL_MS,
        multipart,
      });
      res.status(200).json({
        ok: true,
        token: clientToken,
        pathname,
        url: publicBlobUrl(token, pathname),
      });
      return;
    }

    if (action === 'video_set') {
      const url = typeof body.url === 'string' ? body.url.trim() : '';
      if (!url) return bad(res, 400, 'url is required');
      let parsedUrl;
      try {
        parsedUrl = new URL(url);
      } catch (e) {
        return bad(res, 400, 'url must be a valid https URL');
      }
      if (parsedUrl.protocol !== 'https:') {
        return bad(res, 400, 'url must be a valid https URL');
      }
      let title = '';
      if (body.title !== undefined && body.title !== null) {
        if (typeof body.title !== 'string') return bad(res, 400, 'title must be a string');
        title = body.title.trim();
        if (title.length > VIDEO_TITLE_MAX) {
          return bad(res, 400, 'title must be 80 characters or fewer');
        }
      }
      const video = { url, title };
      await saveSite(token, { video });
      res.status(200).json({ ok: true, video });
      return;
    }

    if (action === 'video_remove') {
      const site = await loadSite(token);
      const current = normSiteVideo(site.video);
      // Best-effort cleanup of the stored Blob object, Blob URLs only;
      // an external https URL (URL-fallback path) is never deleted.
      if (current && isBlobUrl(current.url)) {
        try {
          await blobDelete(token, [current.url]);
        } catch (e) {
          /* video cleanup is best-effort; the config removal below still runs */
        }
      }
      await saveSite(token, { video: null });
      res.status(200).json({ ok: true, video: null });
      return;
    }

    bad(res, 400, 'unknown action');
  } catch (e) {
    bad(res, e.status || 500, e.message || 'server error');
  }
};

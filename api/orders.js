// Orders — Vercel Blob (orders.json), same raw-REST pattern as
// products.js / reviews.js / admin.js, same store, no new service.
//
// POST /api/orders (PUBLIC submit from the website checkout):
//   { number, createdAt, name, phone, address, city, items:[{name, price,
//     qty, line}], subtotal, delivery, total, paymentMethod }
//   Validates the fields, stores the order NEWEST FIRST with its initial
//   status ("New") set AT CREATION TIME — so customer tracking works from
//   the moment the order is placed, before the admin touches anything.
//   Returns { ok: true, order }.
//
// GET /api/orders?number=MM-YYYYMMDD-XXXX (PUBLIC tracking lookup):
//   Returns ONLY that one order's public fields:
//   { ok: true, order: { number, status, tracking, items, total, createdAt } }
//   NEVER the customer's phone or full address — those are admin-only.
//   Reads the live Blob record on every call (no-store), so an admin
//   status change is visible to the customer immediately.
//
// GET /api/orders (ADMIN — password via ?password=, x-admin-password
//   header, or Authorization: Bearer): the full list, newest first, with
//   every field (customer name/phone/address/city included).
//
// POST /api/orders with { password, action: 'order_update', id|number,
//   status, tracking, payment|paymentStatus } (ADMIN): sets the status
//   (New | Packed | Sent | Delivered | Cancelled), the parcel tracking
//   number, and the payment status (pending | received). Every write
//   sets updatedAt. Returns { ok: true, order }.
// POST /api/orders with { password, action: 'order_delete', id|number }
//   (ADMIN): removes the order. Returns { ok: true }.
//
// orders.json starts missing/empty — NO seeded or fake orders ever:
// a missing object (404) means "no orders yet", not an error.

const crypto = require('crypto');

const BLOB_API = 'https://vercel.com/api/blob';
const API_VERSION = '13';
const ORDERS_PATH = 'orders.json';
const STATUSES = ['New', 'Packed', 'Sent', 'Delivered', 'Cancelled'];

function storeIdFromToken(token) {
  const parts = String(token || '').split('_');
  let id = parts[3] || '';
  if (id.startsWith('store_')) id = id.slice('store_'.length);
  return id;
}

function publicOrdersUrl(token) {
  return 'https://' + storeIdFromToken(token) + '.public.blob.vercel-storage.com/' + ORDERS_PATH;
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
      // max-age 0: a placed order / status change must be readable at once.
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

function passwordsEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function normStatus(v) {
  const s = String(v || '').toLowerCase();
  for (const st of STATUSES) if (st.toLowerCase() === s) return st;
  return 'New';
}

function normPayment(v) {
  return String(v || '').toLowerCase() === 'received' ? 'received' : 'pending';
}

// Normalizes one stored order. Returns null for a garbage entry (no order
// number); such entries are dropped on read, never served.
function normOrder(o) {
  if (!o || typeof o !== 'object') return null;
  const number = String(o.number || o.orderNumber || '').trim();
  if (!number) return null;
  const cust = o.customer && typeof o.customer === 'object' ? o.customer : {};
  const items = (Array.isArray(o.items) ? o.items : [])
    .map((i) => {
      if (!i || typeof i !== 'object') return null;
      const price = Number(i.price) || 0;
      const qty = Math.max(1, Math.round(Number(i.qty) || 1));
      const line = i.line != null && isFinite(Number(i.line)) ? Number(i.line) : price * qty;
      return { name: String(i.name || ''), price, qty, line };
    })
    .filter((i) => i && i.name);
  const subtotal = o.subtotal != null ? Number(o.subtotal) : o.sub != null ? Number(o.sub) : NaN;
  const total = Number(o.total);
  return {
    id: o.id != null ? o.id : number,
    number,
    createdAt: String(o.createdAt || ''),
    updatedAt: String(o.updatedAt || ''),
    name: String(cust.name || o.name || ''),
    phone: String(cust.phone || o.phone || ''),
    address: String(cust.address || o.address || ''),
    city: String(cust.city || o.city || ''),
    items,
    subtotal: isFinite(subtotal) ? subtotal : items.reduce((n, i) => n + i.line, 0),
    save: Number(o.save) || 0,
    delivery: String(o.delivery || 'FREE'),
    total: isFinite(total) ? total : 0,
    paymentMethod: String(o.paymentMethod || o.payment || 'Raast'),
    paymentStatus: normPayment(o.paymentStatus != null ? o.paymentStatus : o.paymentReceived === true ? 'received' : 'pending'),
    status: normStatus(o.status),
    tracking: String(o.tracking || ''),
  };
}

function newestFirst(a, b) {
  const d = String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  return d !== 0 ? d : String(b.number).localeCompare(String(a.number));
}

// Loads orders.json. 404 means no orders yet -> []. Anything else is a
// transient Blob failure and throws { status: 502 }.
async function loadOrders(token) {
  const r = await fetchDataFile(publicOrdersUrl(token), 'orders.json', 8000);
  if (r.status === 404) return [];
  if (!r.ok) {
    const e = new Error('orders read failed: HTTP ' + r.status);
    e.status = 502;
    throw e;
  }
  const data = await r.json();
  if (!Array.isArray(data)) {
    const e = new Error('orders malformed (not an array)');
    e.status = 502;
    throw e;
  }
  return data.map(normOrder).filter(Boolean);
}

async function saveOrders(token, orders) {
  await saveDataFile(token, ORDERS_PATH, Buffer.from(JSON.stringify(orders), 'utf8'), 'application/json');
}

// ---------------------------------------------------------------------------
// STOCK DECREMENT — when a website order is placed, the ordered bottles
// come off the admin's stock quantities automatically, so the admin
// never has to count online sales by hand.
// The catalog lives in products.json in the same store. Only products
// with a tracked numeric `qty` are touched (untracked products keep
// their manual stock toggle); quantity floors at 0 and `stock` follows
// it, so a product that sells out flips to Out of Stock by itself.
// Best-effort by design: the order is already stored before this runs,
// and a stock-write failure must never fail the customer's order — the
// admin can see the order in the Orders list and adjust manually.
// ---------------------------------------------------------------------------
const PRODUCTS_PATH = 'products.json';

function publicProductsUrl(token) {
  return 'https://' + storeIdFromToken(token) + '.public.blob.vercel-storage.com/' + PRODUCTS_PATH;
}

function normItemName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/^impression of\s+/, '')
    .trim();
}

async function decrementStockForOrder(token, items) {
  let products;
  try {
    const r = await fetchDataFile(publicProductsUrl(token), PRODUCTS_PATH, 8000);
    if (!r.ok) return;
    const data = await r.json();
    if (!Array.isArray(data)) return;
    products = data;
  } catch (e) {
    return;
  }
  let changed = false;
  for (const item of items) {
    const qty = Math.max(1, Math.round(Number(item.qty) || 1));
    let p = null;
    if (item.id != null && item.id !== '') {
      p = products.find((x) => Number(x.id) === Number(item.id));
    }
    if (!p) {
      const n = normItemName(item.name);
      if (n) p = products.find((x) => normItemName(x.name) === n);
    }
    if (!p) continue;
    const cur =
      p.qty === null || p.qty === undefined || p.qty === ''
        ? null
        : Math.floor(Number(p.qty));
    if (cur === null || !isFinite(cur)) continue;
    const next = Math.max(0, cur - qty);
    if (next !== cur) {
      p.qty = next;
      p.stock = next > 0;
      p.updatedAt = new Date().toISOString();
      changed = true;
    }
  }
  if (changed) {
    try {
      await saveDataFile(token, PRODUCTS_PATH, Buffer.from(JSON.stringify(products), 'utf8'), 'application/json');
    } catch (e) {
      /* the order is already stored; the admin adjusts the quantity manually */
    }
  }
}

// The ONLY shape a public tracking lookup may ever return: no name, no
// phone, no address, no city — order number, status, tracking, items,
// total and date only.
function publicOrder(o) {
  return {
    number: o.number,
    status: o.status,
    tracking: o.tracking,
    items: o.items,
    total: o.total,
    createdAt: o.createdAt,
  };
}

function findOrder(orders, body) {
  const byId = body.id != null && body.id !== '' ? String(body.id) : null;
  const byNumber = String(body.number || body.orderNumber || '').trim();
  return orders.find((o) => (byId && String(o.id) === byId) || (byNumber && o.number === byNumber)) || null;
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
    res.status(500).json({ ok: false, error: 'orders not configured' });
    return;
  }

  if (req.method === 'GET') {
    const q = req.query || {};
    // PUBLIC tracking lookup — one order, public fields only.
    if (q.number !== undefined || q.track !== undefined) {
      const number = String(q.number || '').trim().toUpperCase();
      if (!number) {
        res.status(400).json({ ok: false, error: 'missing order number' });
        return;
      }
      try {
        const orders = await loadOrders(token);
        const found = orders.find((o) => o.number.toUpperCase() === number);
        if (!found) {
          res.status(404).json({ ok: false, error: 'order not found' });
          return;
        }
        res.status(200).json({ ok: true, order: publicOrder(found) });
      } catch (e) {
        res.status(e.status || 502).json({ ok: false, error: e.message || 'orders unavailable' });
      }
      return;
    }
    // ADMIN list — full details, password required.
    const adminPassword = process.env.ADMIN_PASSWORD;
    const given =
      q.password ||
      (req.headers && (req.headers['x-admin-password'] || req.headers['x-admin'])) ||
      ((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '');
    if (!adminPassword || !passwordsEqual(given, adminPassword)) {
      res.status(401).json({ ok: false, error: 'wrong password' });
      return;
    }
    try {
      const orders = await loadOrders(token);
      res.status(200).json({ ok: true, orders: orders.slice().sort(newestFirst) });
    } catch (e) {
      res.status(e.status || 502).json({ ok: false, error: e.message || 'orders unavailable' });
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

    // ADMIN actions (password in the JSON body, same as /api/admin).
    if (body.action === 'order_update' || body.action === 'order_delete') {
      const adminPassword = process.env.ADMIN_PASSWORD;
      if (!adminPassword || !passwordsEqual(body.password, adminPassword)) {
        res.status(401).json({ ok: false, error: 'wrong password' });
        return;
      }
      try {
        const orders = await loadOrders(token);
        const found = findOrder(orders, body);
        if (!found) {
          res.status(404).json({ ok: false, error: 'order not found' });
          return;
        }
        if (body.action === 'order_delete') {
          await saveOrders(token, orders.filter((o) => o !== found));
          res.status(200).json({ ok: true });
          return;
        }
        if (body.status !== undefined) found.status = normStatus(body.status);
        if (body.tracking !== undefined) found.tracking = String(body.tracking || '').trim().slice(0, 80);
        const payRaw = body.paymentStatus !== undefined ? body.paymentStatus : body.payment;
        if (payRaw !== undefined) found.paymentStatus = normPayment(payRaw);
        found.updatedAt = new Date().toISOString();
        await saveOrders(token, orders);
        res.status(200).json({ ok: true, order: found });
      } catch (e) {
        res.status(e.status || 500).json({ ok: false, error: e.message || 'server error' });
      }
      return;
    }

    // PUBLIC submit from the checkout.
    try {
      const number = String(body.number || body.orderNumber || '').trim();
      if (!/^MM-\d{8}-\d{4}$/.test(number)) {
        res.status(400).json({ ok: false, error: 'invalid order number' });
        return;
      }
      const cust = body.customer && typeof body.customer === 'object' ? body.customer : {};
      const name = String(cust.name || body.name || '').trim();
      const phone = String(cust.phone || body.phone || '').trim();
      const address = String(cust.address || body.address || '').trim();
      const city = String(cust.city || body.city || '').trim();
      if (!name || name.length > 80) {
        res.status(400).json({ ok: false, error: 'name must be 1-80 characters' });
        return;
      }
      if (!phone || phone.length > 30) {
        res.status(400).json({ ok: false, error: 'phone must be 1-30 characters' });
        return;
      }
      if (!address || address.length > 300) {
        res.status(400).json({ ok: false, error: 'address must be 1-300 characters' });
        return;
      }
      if (!city || city.length > 60) {
        res.status(400).json({ ok: false, error: 'city must be 1-60 characters' });
        return;
      }
      if (!Array.isArray(body.items) || !body.items.length || body.items.length > 50) {
        res.status(400).json({ ok: false, error: 'items must be a non-empty array' });
        return;
      }
      const items = [];
      for (const raw of body.items) {
        if (!raw || typeof raw !== 'object') {
          res.status(400).json({ ok: false, error: 'invalid item' });
          return;
        }
        const iname = String(raw.name || '').trim();
        const price = Number(raw.price);
        const qty = Math.round(Number(raw.qty));
        if (!iname || iname.length > 120 || !isFinite(price) || price < 0 || !isFinite(qty) || qty < 1 || qty > 99) {
          res.status(400).json({ ok: false, error: 'invalid item' });
          return;
        }
        // The product id is kept only for the stock decrement below; it
        // is stripped before the order is stored, so the public tracking
        // lookup never sees it.
        items.push({ id: raw.id != null && raw.id !== '' ? Number(raw.id) : null, name: iname, price, qty, line: price * qty });
      }
      const subtotal = items.reduce((n, i) => n + i.line, 0);
      const totalIn = Number(body.total);
      const storedItems = items.map(function (i) {
        return { name: i.name, price: i.price, qty: i.qty, line: i.line };
      });
      const order = {
        id: number,
        number,
        createdAt: String(body.createdAt || '') || new Date().toISOString(),
        updatedAt: '',
        name,
        phone,
        address,
        city,
        items: storedItems,
        subtotal,
        save: Number(body.save) || 0,
        delivery: 'FREE',
        total: isFinite(totalIn) && totalIn >= 0 ? totalIn : subtotal,
        paymentMethod: 'Raast',
        paymentStatus: 'pending',
        // Initial status stored AT CREATION: tracking shows "Order placed"
        // (status New) immediately, before any admin update.
        status: 'New',
        tracking: '',
      };
      const orders = await loadOrders(token);
      const existing = orders.findIndex((o) => o.number === number);
      // A re-sent order number is the SAME order, not a second sale — its
      // stock must not be decremented twice.
      const isNewOrder = existing === -1;
      if (existing > -1) orders.splice(existing, 1); // same number re-sent: keep one record
      orders.unshift(order);
      await saveOrders(token, orders.slice().sort(newestFirst));
      // Online sale: take the ordered bottles off the tracked stock
      // quantities (best-effort — the order itself is already stored).
      if (isNewOrder) await decrementStockForOrder(token, items);
      res.status(200).json({ ok: true, order: publicOrder(order) });
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message || 'server error' });
    }
    return;
  }

  res.status(405).json({ ok: false, error: 'method not allowed' });
};

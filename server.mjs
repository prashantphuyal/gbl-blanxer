#!/usr/bin/env node
// gbl-api — REST API over gbl.mjs so any web UI / backend can create and track Gaau Besi deliveries.
//
// Zero dependencies (node:http). Multi-tenant: each API key maps to one Gaau Besi vendor account, so
// several Blanxer stores can book on their own portal logins through the same server. The key is sent as
// `Authorization: Bearer <key>` or `x-api-key: <key>`; the portal username/password live ONLY on this
// server (tenants.json / .env) and callers never see them. CORS is on for the origins in CORS_ORIGINS.
//
// Tenants come from `tenants.json` next to this file (see tenants.example.json), plus the legacy
// GBL_API_KEY / GBL_USERNAME / GBL_PASSWORD trio in .env, which is kept as a tenant too so an existing
// deployment keeps working unchanged. Every key must be unique and at least 24 chars.
//
//   GET  /health                                  no auth
//   GET  /v1/me                                   which portal account this key is bound to (vendor id, pickup branch)
//   GET  /v1/statuses                             the portal's status vocabulary
//   GET  /v1/branches?q=pokhara                   branch ids + names
//   GET  /v1/charge?to=280&weight=1[&from=55]     delivery charge quote
//   POST /v1/orders                               create   {destination, receiverName, receiverPhone, address, cod, weight, altPhone, reference, packageType, remarks, instruction, dryRun}
//   POST /v1/orders/bulk                          create many  {orders:[...]} -> per-row ok/error
//   GET  /v1/orders?status=Delivered              active orders (all pages)
//   GET  /v1/orders/search?q=98...                by order no / phone / name
//   GET  /v1/orders/by-ref/:reference             by your own reference id
//   GET  /v1/orders/filter?status&from&to&destination&source
//   GET  /v1/orders/export?status&from&to         the portal's xlsx
//   GET  /v1/orders/:id                           one order: status, history, tracking code
//   PATCH /v1/orders/:id/reference                {reference, instruction?, description?}
//   GET  /v1/orders/:id/comments                 the portal's comment thread on the order
//   POST /v1/orders/:id/comments                 {text, type?: Information|Actionable} -> post a comment to Gaau Besi
//   POST /v1/orders/:id/exchange                 {cod?, comment?} -> replacement + return order ids (Delivered orders only)
//
// Responses: {data: ...} or {error: {code, message}}.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GBL, STATUSES, FINAL_STATUSES, COMMENT_TYPES } from './gbl.mjs';
import { GblSeller } from './gbl-seller.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4110);
const HOST = process.env.HOST || '127.0.0.1';
const ORIGINS = (process.env.CORS_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean);
const MAX_BODY = 2 * 1024 * 1024;
const TENANTS_FILE = process.env.GBL_TENANTS_FILE || path.join(HERE, 'tenants.json');
const VERBOSE = process.env.GBL_VERBOSE === '1';

// -- tenants: one portal account per API key ------------------------------------------------------
function loadTenantConfigs() {
  const list = [];
  if (process.env.GBL_API_KEY) {
    list.push({ name: process.env.GBL_TENANT_NAME || 'default', apiKey: process.env.GBL_API_KEY, username: process.env.GBL_USERNAME, password: process.env.GBL_PASSWORD });
  }
  if (fs.existsSync(TENANTS_FILE)) {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(TENANTS_FILE, 'utf8')); }
    catch (e) { console.error(`${TENANTS_FILE} is not valid JSON: ${e.message}`); process.exit(1); }
    const arr = Array.isArray(parsed) ? parsed : parsed?.tenants;
    if (!Array.isArray(arr)) { console.error(`${TENANTS_FILE} must be a JSON array of {name, apiKey, username, password}`); process.exit(1); }
    list.push(...arr);
  }
  if (!list.length) {
    console.error(`No tenants configured. Either set GBL_API_KEY/GBL_USERNAME/GBL_PASSWORD in .env or create ${TENANTS_FILE} (see tenants.example.json).`);
    process.exit(1);
  }
  const seen = new Set();
  for (const [i, t] of list.entries()) {
    const label = t?.name || `#${i}`;
    if (!t?.apiKey || String(t.apiKey).length < 24) { console.error(`Tenant ${label}: apiKey missing or too short (min 24 chars). Generate one:  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`); process.exit(1); }
    if (!t.username || !t.password) { console.error(`Tenant ${label}: username / password missing`); process.exit(1); }
    if (seen.has(t.apiKey)) { console.error(`Tenant ${label}: apiKey is already used by another tenant`); process.exit(1); }
    seen.add(t.apiKey);
    t.name = t.name || t.username;
  }
  return list;
}

function makeTenant(cfg) {
  // Each account caches its own portal session; sharing one file would make the accounts log each other out.
  const safe = String(cfg.username).replace(/[^A-Za-z0-9_.-]/g, '_');
  // "portal": "seller" = an account Gaau Besi has moved to seller.gaaubesi.com; anything else is the old portal.
  const gbl = cfg.portal === 'seller'
    ? new GblSeller({ username: cfg.username, password: cfg.password, verbose: VERBOSE, pickupPoint: cfg.pickupPoint })
    : new GBL({ username: cfg.username, password: cfg.password, verbose: VERBOSE, sessionFile: path.join(HERE, `.session.${safe}.json`) });
  // One login at a time per account: concurrent requests that all find the session expired must not each POST /login.
  const origLogin = gbl.login.bind(gbl);
  let loginInFlight = null;
  gbl.login = () => (loginInFlight ??= origLogin().finally(() => { loginInFlight = null; }));
  return { name: cfg.name, apiKey: cfg.apiKey, gbl };
}

const TENANTS = loadTenantConfigs().map(makeTenant);

class HttpError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const bad = (msg) => new HttpError(400, 'BAD_REQUEST', msg);

// The tenant whose API key the request carries, or null. Constant-time compare against every key so
// timing never reveals which tenant exists.
function tenantFor(req) {
  const h = req.headers.authorization || '';
  const given = h.startsWith('Bearer ') ? h.slice(7).trim() : String(req.headers['x-api-key'] || '');
  if (!given) return null;
  const a = Buffer.from(given);
  let hit = null;
  for (const t of TENANTS) {
    const b = Buffer.from(t.apiKey);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) hit = t;
  }
  return hit;
}

function cors(req, res) {
  const origin = req.headers.origin;
  const allow = ORIGINS.includes('*') ? '*' : (origin && ORIGINS.includes(origin) ? origin : null);
  if (allow) {
    res.setHeader('access-control-allow-origin', allow);
    res.setHeader('access-control-allow-headers', 'authorization, x-api-key, content-type');
    res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, OPTIONS');
    res.setHeader('access-control-max-age', '600');
    if (allow !== '*') res.setHeader('vary', 'origin');
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new HttpError(413, 'TOO_LARGE', 'body over 2MB')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(bad('body must be JSON')); }
    });
    req.on('error', reject);
  });
}

const send = (res, status, payload) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(payload)); };

// Map the portal's failure modes onto HTTP codes callers can act on.
function toHttp(e) {
  if (e instanceof HttpError) return e;
  if (e.http) return new HttpError(e.http, e.code || 'PORTAL_ERROR', e.message); // gbl-seller.mjs says what it means
  const m = String(e.message || e);
  if (/Login failed|GBL_USERNAME/.test(m)) return new HttpError(502, 'PORTAL_LOGIN_FAILED', m);
  if (/Missing required field|should be a 10-digit|No .* branch|ambiguous|Unknown status|Dates must|Expected an order number|cod should be|Comment text|Comment type should/.test(m)) return new HttpError(400, 'BAD_REQUEST', m);
  if (/does not offer an exchange/.test(m)) return new HttpError(409, 'NOT_EXCHANGEABLE', m);
  if (/not found/i.test(m)) return new HttpError(404, 'NOT_FOUND', m);
  if (/Order was not created|Portal refused|Server Error|HTTP 5\d\d/.test(m)) return new HttpError(502, 'PORTAL_ERROR', m);
  return new HttpError(500, 'INTERNAL', m);
}

// Only these keys are forwarded to createOrder; anything else in the body is ignored, not passed through.
const ORDER_KEYS = ['destination', 'source', 'receiverName', 'receiverPhone', 'altPhone', 'address', 'cod', 'weight', 'deliveryCharge', 'reference', 'packageType', 'packageAccess', 'pickupType', 'deliveryMode', 'remarks', 'instruction', 'dryRun'];
const pickOrder = (b) => Object.fromEntries(ORDER_KEYS.filter((k) => b[k] !== undefined).map((k) => [k, b[k]]));

async function route(req, res, url) {
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const q = url.searchParams;
  const m = (method, re) => req.method === method && re.test(p) && p.match(re);

  if (m('GET', /^\/health$/)) return send(res, 200, { data: { ok: true, service: 'gbl-api', tenants: TENANTS.length, time: new Date().toISOString() } });
  const tenant = tenantFor(req);
  if (!tenant) throw new HttpError(401, 'UNAUTHORIZED', 'missing or invalid API key');
  req.tenant = tenant.name;
  const gbl = tenant.gbl;

  // Who am I: lets a caller confirm which portal account its key is bound to without booking anything.
  if (m('GET', /^\/v1\/me$/)) {
    const meta = await gbl.formMeta();
    const src = (meta.selects.branch || []);
    const pickup = src.find((o) => o.selected) || (src.length === 1 ? src[0] : null);
    return send(res, 200, { data: { tenant: tenant.name, portalUser: gbl.username, vendorId: meta.vendorId, pickupBranch: pickup ? { id: Number(pickup.value), name: pickup.text } : null, pickupBranchOptions: src.map((o) => ({ id: Number(o.value), name: o.text })) } });
  }

  let x;
  if (m('GET', /^\/v1\/statuses$/)) return send(res, 200, { data: { statuses: STATUSES, final: FINAL_STATUSES, commentTypes: COMMENT_TYPES } });
  if (m('GET', /^\/v1\/branches$/)) {
    const { destination } = await gbl.branches();
    const s = (q.get('q') || '').toLowerCase();
    return send(res, 200, { data: destination.filter((o) => !s || o.text.toLowerCase().includes(s)).map((o) => ({ id: Number(o.value), name: o.text })) });
  }
  if (m('GET', /^\/v1\/charge$/)) {
    if (!q.get('to')) throw bad('to is required');
    const source = q.get('from') ? (await gbl.resolveBranch(q.get('from'), 'source')).value : await gbl.defaultSourceBranch();
    const dest = await gbl.resolveBranch(q.get('to'), 'destination');
    const charge = await gbl.charge({ source, destination: dest.value, weight: q.get('weight') || 1 });
    return send(res, 200, { data: { charge, destination: { id: Number(dest.value), name: dest.text }, weight: Number(q.get('weight') || 1) } });
  }
  if (m('POST', /^\/v1\/orders$/)) {
    const body = await readJson(req);
    const result = await gbl.createOrder(pickOrder(body));
    return send(res, result.dryRun ? 200 : 201, { data: result });
  }
  if (m('POST', /^\/v1\/orders\/bulk$/)) {
    const body = await readJson(req);
    if (!Array.isArray(body.orders) || !body.orders.length) throw bad('orders must be a non-empty array');
    if (body.orders.length > 200) throw bad('max 200 orders per call');
    const results = [];
    for (const [i, o] of body.orders.entries()) {
      try { results.push({ index: i, ok: true, ...(await gbl.createOrder(pickOrder(o || {}))) }); }
      catch (e) { results.push({ index: i, ok: false, error: e.message, input: o }); }
    }
    return send(res, 200, { data: { created: results.filter((r) => r.ok && !r.dryRun).length, failed: results.filter((r) => !r.ok).length, results } });
  }
  if (m('GET', /^\/v1\/orders$/)) {
    const { orders, pages } = await gbl.listOrders({ status: q.get('status') || undefined });
    return send(res, 200, { data: orders, meta: { count: orders.length, pages } });
  }
  if (m('GET', /^\/v1\/orders\/search$/)) { if (!q.get('q')) throw bad('q is required'); return send(res, 200, { data: await gbl.searchOrders(q.get('q')) }); }
  if ((x = m('GET', /^\/v1\/orders\/by-ref\/(.+)$/))) return send(res, 200, { data: await gbl.searchByReference(decodeURIComponent(x[1])) });
  if (m('GET', /^\/v1\/orders\/filter$/)) {
    const orders = await gbl.filterOrders({ status: q.get('status') || undefined, from: q.get('from') || undefined, to: q.get('to') || undefined, destination: q.get('destination') || undefined, source: q.get('source') || undefined });
    return send(res, 200, { data: orders, meta: { count: orders.length } });
  }
  if (m('GET', /^\/v1\/orders\/export$/)) {
    const f = await gbl.filterOrders({ status: q.get('status') || undefined, from: q.get('from') || undefined, to: q.get('to') || undefined, destination: q.get('destination') || undefined, source: q.get('source') || undefined, exportTo: true });
    res.writeHead(200, { 'content-type': f.contentType, 'content-disposition': `attachment; filename="gbl-orders-${new Date().toISOString().slice(0, 10)}.${f.ext}"`, 'content-length': f.bytes });
    return res.end(f.buffer);
  }
  if ((x = m('GET', /^\/v1\/orders\/(\d+)$/))) return send(res, 200, { data: await gbl.orderDetail(x[1]) });
  if ((x = m('GET', /^\/v1\/orders\/(\d+)\/comments$/))) return send(res, 200, { data: await gbl.comments(x[1]) });
  if ((x = m('POST', /^\/v1\/orders\/(\d+)\/comments$/))) {
    const body = await readJson(req);
    return send(res, 201, { data: await gbl.addComment(x[1], { text: body.text, type: body.type || 'Information' }) });
  }
  if ((x = m('POST', /^\/v1\/orders\/(\d+)\/exchange$/))) {
    const body = await readJson(req);
    const result = await gbl.exchangeOrder(x[1], { cod: body.cod ?? 0, comment: body.comment ?? '' });
    return send(res, result.alreadyExchanged ? 200 : 201, { data: result });
  }
  if ((x = m('PATCH', /^\/v1\/orders\/(\d+)\/reference$/))) {
    const body = await readJson(req);
    if (body.reference === undefined) throw bad('reference is required');
    return send(res, 200, { data: await gbl.setReference(x[1], { reference: String(body.reference), instruction: body.instruction, description: body.description }) });
  }
  throw new HttpError(404, 'NOT_FOUND', `no route for ${req.method} ${p}`);
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  try { await route(req, res, url); }
  catch (e) {
    const he = toHttp(e);
    if (he.status >= 500) console.error(`[gbl-api] ${req.method} ${url.pathname}${req.tenant ? ` (tenant ${req.tenant})` : ''} -> ${he.status} ${he.code}: ${he.message}`);
    send(res, he.status, { error: { code: he.code, message: he.message } });
  }
  finally { console.log(`${new Date().toISOString()} ${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - started}ms${req.tenant ? ` tenant=${req.tenant}` : ''}`); }
});

server.listen(PORT, HOST, () => console.log(`gbl-api listening on http://${HOST}:${PORT} (origins: ${ORIGINS.join(', ')}; tenants: ${TENANTS.map((t) => `${t.name}=${t.gbl.username}`).join(', ')})`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));

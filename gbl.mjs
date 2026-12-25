#!/usr/bin/env node
// Gaau Besi Logistics (delivery.gaaubesi.com) — create delivery orders from the command line.
//
// The vendor portal has no documented API; it is a Django site with a session-cookie login and a
// plain HTML form at /profiles/vendor/order-create. This tool does exactly what the browser does:
//   1. GET  /login                      -> csrf cookie + hidden token
//   2. POST /login                      -> session cookie
//   3. GET  /profiles/vendor/order-create -> fresh csrf token + the branch <select> lists + vendor id
//   4. GET  /orders/ajax/calculate-charge/?source&destination&weight&vendor -> {"charge": 120.0}
//   5. POST /profiles/vendor/order-create -> 302 to /profiles/vendor/order/detail/<orderId>
//   6. GET  that detail page            -> tracking code
//
// Zero dependencies. Node >= 20 (built-in fetch). Credentials come from .env next to this file
// (GBL_USERNAME / GBL_PASSWORD), never from the command line, never hardcoded.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = 'https://delivery.gaaubesi.com';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36';
const SESSION_FILE = process.env.GBL_SESSION_FILE || path.join(HERE, '.session.json');
// The portal's own status vocabulary (from its filter form). In lifecycle order for a normal delivery:
export const STATUSES = ['Drop Off Order Created', 'Pickup Order Created', 'Sent for Pickup', 'Pickup Complete', 'Dispatched', 'Arrived', 'Returned to Warehouse', 'Sent for Delivery', 'Delivered', 'Returned Delivered', 'Sent to Vendor', 'Order Created', 'Hold', 'Cancelled', 'RTV BRANCH', 'RTV ALL'];
export const FINAL_STATUSES = ['Delivered', 'Returned Delivered', 'Sent to Vendor', 'Cancelled', 'RTV ALL'];
// The two kinds the portal's comment box offers. "Actionable" asks Gaau Besi staff to do something.
export const COMMENT_TYPES = ['Information', 'Actionable'];

// ---------------------------------------------------------------- .env
function loadEnv() {
  const p = path.join(HERE, '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadEnv();

// ---------------------------------------------------------------- html helpers
const unescapeHtml = (s) => s
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');

function csrfFromHtml(html) {
  const m = html.match(/name=["']csrfmiddlewaretoken["']\s+value=["']([^"']+)["']/)
    || html.match(/value=["']([^"']+)["']\s+name=["']csrfmiddlewaretoken["']/);
  return m ? m[1] : null;
}

// Parse <select name="X"> ... <option value="v">text</option> ... </select>
// The portal writes option values three ways (value="x", value='x', value=x), so all three are accepted.
function selectOptions(html, name) {
  const re = new RegExp(`<select[^>]*\\bname=["']${name}["'][^>]*>([\\s\\S]*?)</select>`, 'i');
  const m = html.match(re);
  if (!m) return null;
  const out = [];
  for (const o of m[1].matchAll(/<option([^>]*)>([\s\S]*?)<\/option>/gi)) {
    const attrs = o[1];
    const vm = attrs.match(/\bvalue=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/);
    const text = unescapeHtml(o[2].replace(/<[^>]+>/g, '')).trim();
    const value = vm ? (vm[1] ?? vm[2] ?? vm[3]) : text;
    if (value === '') continue; // placeholder row ("Source", "Status", "-------")
    out.push({ value, text, selected: /\bselected\b/i.test(attrs) });
  }
  return out;
}

function nextDay(ymd) {
  const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

const stripTags = (s) => unescapeHtml(String(s).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

// /profiles/vendor/orders/ (and the search / filter result pages, which render the same table)
export function parseOrderList(html) {
  const table = (html.match(/<table[^>]*id=["']orderTable["'][^>]*>([\s\S]*?)<\/table>/i) || [])[1];
  if (!table) return { orders: [], pages: 1, tableFound: false };
  const orders = [];
  for (const tr of table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const tds = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((x) => x[1]);
    if (tds.length < 11) continue; // header row
    const orderId = (tds[1].match(/order\/detail\/(\d+)/) || [])[1] || stripTags(tds[1]).replace(/^SN-/, '');
    const receiver = stripTags(tds[4]);
    orders.push({
      orderId,
      sn: `SN-${orderId}`,
      reference: stripTags(tds[2]) === '-' ? '' : stripTags(tds[2]),
      destination: stripTags(tds[3]),
      receiverName: receiver.replace(/\s*-\s*\d{6,}$/, ''),
      receiverPhone: stripTags(tds[5]),
      address: stripTags(tds[6]),
      cod: Number(stripTags(tds[7]).replace(/,/g, '')) || 0,
      addedDate: stripTags(tds[8]),
      description: stripTags(tds[9]),
      status: stripTags(tds[10]),
      detailUrl: `${BASE}/profiles/vendor/order/detail/${orderId}`,
    });
  }
  const pageNums = [...html.matchAll(/href=["']\?page=(\d+)["']/g)].map((m) => Number(m[1]));
  return { orders, pages: pageNums.length ? Math.max(...pageNums) : 1, tableFound: true };
}

// The portal's comment thread on an order (#collapseCommentsList): one card, rows separated by <hr>, newest
// first. Each row: .card-title = author ("You" for the vendor, otherwise the staff name), <small> = date as the
// portal prints it, .card-text = the text, and a Reply link whose data-pk is the comment id.
export function parseComments(html) {
  const block = (html.match(/id=["']collapseCommentsList["'][\s\S]*?(?=<!--Order Messages-->|id=["']collapseMessages["'])/i) || [])[0] || '';
  const out = [];
  for (const row of block.split(/<hr\s*\/?>/i)) {
    const by = (row.match(/class=["']card-title["'][^>]*>([\s\S]*?)<\/p>/i) || [])[1];
    const text = (row.match(/class=["']card-text["'][^>]*>([\s\S]*?)<\/p>/i) || [])[1];
    if (by === undefined || text === undefined) continue;
    out.push({
      id: (row.match(/data-pk=["'](\d+)["']/) || [])[1] || null,
      by: stripTags(by),
      at: stripTags((row.match(/<small>([\s\S]*?)<\/small>/i) || [])[1] || ''),
      text: stripTags(text).replace(/\s+/g, ' ').trim(),
    });
  }
  return out;
}

// /profiles/vendor/order/detail/<id>
export function parseOrderDetail(html, orderId) {
  const field = (label) => {
    const m = html.match(new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*:?\\s*<b>([\\s\\S]*?)<\\/b>', 'i'));
    return m ? stripTags(m[1]) : null;
  };
  const history = [];
  const statusBlock = (html.match(/id=["']collapseStatus["'][\s\S]*?<span class=['"]vendor-details['"]/i) || [])[0] || '';
  for (const m of statusBlock.matchAll(/<b>([^<]+)<\/b>\s*by\s*([\s\S]*?)\s*on\s*<i>([^<]+)<\/i>/gi)) {
    history.push({ status: m[1].trim(), by: stripTags(m[2]), at: m[3].trim() });
  }
  const phones = [...(html.match(/Receiver Number:[\s\S]*?<\/span>/i) || [''])[0].matchAll(/tel:(\d{6,})/g)].map((m) => m[1]);
  const route = (html.match(/<h5>([^<]*?)&nbsp;<i[^>]*fa-exchange[^>]*><\/i>&nbsp;([^<]*?)<\/span>/i) || []);
  const money = (v) => (v == null ? null : Number(String(v).replace(/,/g, '')));
  const vendorRef = field('Vendor Reference ID');
  // The portal's action menu decides what the vendor may still do: "Exchange Order" / "Refund Order" appear
  // only on a Delivered order that has not been exchanged or refunded yet.
  const canExchange = /data-target=["']#exchangeModal["']/i.test(html);
  const canRefund = /data-target=["']#refundModal["']/i.test(html) || /Refund Order/i.test(html.match(/<a class="dropdown-item"[\s\S]*?<\/a>/gi)?.join('') || '');
  // After an exchange the portal writes a comment on the original order naming the two orders it created:
  // "Order Exchanged. Customer Order: #<replacement>, Vendor Return Order: #<return>".
  const ex = html.match(/(?:<small>([^<]*)<\/small>[\s\S]{0,600}?)?Order Exchanged\.?\s*Customer Order:\s*<a[^>]*detail\/(\d+)[\s\S]*?Vendor Return Order:\s*<a[^>]*detail\/(\d+)/i);
  return {
    comments: parseComments(html),
    orderId: orderId || (html.match(/id=["']order_iden["'][^>]*>(\d+)</) || [])[1] || null,
    status: history.length ? history[history.length - 1].status : null,
    history,
    trackingCode: (html.match(/Tracking Code:\s*(?:<[^>]+>\s*)*([A-Z0-9]{8,})/i) || [])[1] || null,
    receiverName: field('Receiver Name'),
    receiverPhone: phones[0] || null,
    altPhone: phones[1] || null,
    address: (field('Delivery Address') || '').replace(/\s*-\s*$/, '') || null,
    cod: money(field('COD Charge')),
    deliveryCharge: money(field('Delivery Charge')),
    source: route[1] ? stripTags(route[1]) : null,
    destination: route[2] ? stripTags(route[2]) : null,
    createdOn: field('Created On'),
    createdBy: field('Created By'),
    packageAccess: field('Package Access'),
    deliveryInstruction: field('Delivery Instruction') || '',
    vendorReference: vendorRef && vendorRef !== 'None' ? vendorRef : '',
    description: field('Description') || '',
    canExchange,
    canRefund,
    exchange: ex ? { customerOrderId: ex[2], returnOrderId: ex[3], at: ex[1] ? ex[1].trim() : null } : null,
    detailUrl: `${BASE}/profiles/vendor/order/detail/${orderId}`,
  };
}

// ---------------------------------------------------------------- client
export class GBL {
  // `sessionFile`: where this account's cookies are cached. Defaults to the single `.session.json`
  // the CLI uses; anything running several accounts side by side (gbl-api) must give each its own
  // file, or the instances overwrite each other's login.
  constructor({ username, password, baseUrl = BASE, verbose = false, sessionFile = SESSION_FILE } = {}) {
    this.username = username;
    this.password = password;
    this.base = baseUrl.replace(/\/$/, '');
    this.verbose = verbose;
    this.sessionFile = sessionFile;
    this.cookies = new Map();
    this.meta = null; // cached order-create form metadata
    this.loadSession();
  }

  log(...a) { if (this.verbose) console.error('[gbl]', ...a); }

  // -- cookie jar (persisted so we do not log in on every run)
  loadSession() {
    try {
      const j = JSON.parse(fs.readFileSync(this.sessionFile, 'utf8'));
      if (j.user === this.username && j.cookies) this.cookies = new Map(Object.entries(j.cookies));
    } catch { /* no session yet */ }
  }
  saveSession() {
    fs.writeFileSync(this.sessionFile, JSON.stringify({ user: this.username, cookies: Object.fromEntries(this.cookies) }), { mode: 0o600 });
  }
  clearSession() { this.cookies.clear(); try { fs.unlinkSync(this.sessionFile); } catch {} }

  absorbCookies(res) {
    const set = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of set) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (i < 0) continue;
      const k = pair.slice(0, i).trim(), v = pair.slice(i + 1).trim();
      if (v === '' || /^expires=.*1970/i.test(c)) this.cookies.delete(k); else this.cookies.set(k, v);
    }
  }
  cookieHeader() { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '); }

  async req(p, { method = 'GET', headers = {}, body, form, referer, binary = false } = {}) {
    const url = p.startsWith('http') ? p : this.base + p;
    const h = {
      'user-agent': UA,
      'accept': 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      ...headers,
    };
    if (this.cookies.size) h.cookie = this.cookieHeader();
    if (referer) h.referer = referer.startsWith('http') ? referer : this.base + referer;
    if (form) {
      body = new URLSearchParams(form).toString();
      h['content-type'] = 'application/x-www-form-urlencoded';
      h.origin = this.base;
    }
    this.log(method, url);
    const res = await fetch(url, { method, headers: h, body, redirect: 'manual' });
    this.absorbCookies(res);
    const location = res.headers.get('location') || '';
    this.log('->', res.status, location, res.headers.get('content-type') || '');
    if (binary) {
      const buf = Buffer.from(await res.arrayBuffer());
      const ct = res.headers.get('content-type') || '';
      return { status: res.status, location, buffer: buf, text: /text|html|json/.test(ct) ? buf.toString('utf8') : '', headers: res.headers };
    }
    const text = await res.text();
    return { status: res.status, location, text, headers: res.headers };
  }

  isLoginRedirect(r) { return r.status >= 300 && r.status < 400 && /^\/?login/.test(r.location.replace(this.base, '')); }

  // -- auth
  async login() {
    if (!this.username || !this.password) throw new Error('GBL_USERNAME / GBL_PASSWORD missing (put them in .env next to gbl.mjs)');
    this.cookies.clear();
    const page = await this.req('/login');
    const token = csrfFromHtml(page.text);
    if (!token) throw new Error('Could not find CSRF token on /login — has the login page changed?');
    const r = await this.req('/login', {
      method: 'POST', referer: '/login',
      form: { csrfmiddlewaretoken: token, login: this.username, password: this.password },
    });
    // Django: success = 302 away from /login; failure = 200 re-rendering the form (or 302 back to /login)
    if (this.isLoginRedirect(r) || r.status === 200) {
      const hint = (r.text.match(/(your account (?:has been moved|is under)|invalid|incorrect|wrong|error)[^<]{0,120}/i) || [])[0];
      throw new Error(`Login failed${hint ? ': ' + hint.trim() : ' (check GBL_USERNAME / GBL_PASSWORD)'}`);
    }
    if (!this.cookies.has('sessionid') && ![...this.cookies.keys()].some((k) => /sess/i.test(k))) {
      this.log('warning: no session-looking cookie after login; cookies =', [...this.cookies.keys()]);
    }
    this.saveSession();
    this.meta = null;
    return true;
  }

  // GET an authenticated page; log in (once) if the session is gone.
  async authedGet(p, opts) {
    let r = await this.req(p, opts);
    if (this.isLoginRedirect(r) || (r.status === 200 && /name=["']loginForm["']/.test(r.text))) {
      this.log('session expired or absent, logging in');
      await this.login();
      r = await this.req(p, opts);
      if (this.isLoginRedirect(r)) throw new Error(`Still redirected to login after logging in (GET ${p})`);
    }
    return r;
  }

  // -- order-create form metadata (branches, csrf, vendor id)
  async formMeta(force = false) {
    if (this.meta && !force) return this.meta;
    const r = await this.authedGet('/profiles/vendor/order-create');
    if (r.status !== 200) throw new Error(`GET order-create returned ${r.status}`);
    const html = r.text;
    const csrf = csrfFromHtml(html);
    if (!csrf) throw new Error('No CSRF token on the order-create form');
    const vendorMatch = html.match(/vendor(?:_id|Id)?["']?\s*[:=]\s*["']?(\d{2,})/i)
      || html.match(/calculate-charge\/?\?[^"'`]*vendor=(\d+)/i);
    const selects = {};
    for (const name of ['branch', 'destination_branch', 'package_access', 'pickup_type', 'pickup_point']) {
      const opts = selectOptions(html, name);
      if (opts) selects[name] = opts;
    }
    const allSelectNames = [...html.matchAll(/<select[^>]*\bname=["']([^"']+)["']/gi)].map((m) => m[1]);
    const allInputNames = [...html.matchAll(/<(?:input|textarea)[^>]*\bname=["']([^"']+)["']/gi)].map((m) => m[1]);
    this.meta = {
      csrf,
      vendorId: vendorMatch ? vendorMatch[1] : (process.env.GBL_VENDOR_ID || null),
      selects,
      fieldNames: { selects: allSelectNames, inputs: [...new Set(allInputNames)] },
      html,
    };
    return this.meta;
  }

  async branches() {
    const m = await this.formMeta();
    return {
      source: m.selects.branch || [],
      destination: m.selects.destination_branch || [],
    };
  }

  // Resolve a destination given as a numeric id or a (partial, case-insensitive) branch name.
  async resolveBranch(input, kind = 'destination') {
    const s = String(input ?? '').trim();
    if (!s) throw new Error(`No ${kind} branch given`);
    const lists = await this.branches();
    const list = lists[kind];
    if (/^\d+$/.test(s)) {
      const hit = list.find((o) => o.value === s);
      return { value: s, text: hit ? hit.text : `(id ${s})` };
    }
    if (!list.length) throw new Error(`The ${kind} branch list could not be read from the form; pass a numeric branch id instead of "${s}"`);
    const q = s.toLowerCase();
    const exact = list.filter((o) => o.text.toLowerCase() === q);
    const partial = list.filter((o) => o.text.toLowerCase().includes(q));
    const cands = exact.length ? exact : partial;
    if (cands.length === 1) return cands[0];
    if (!cands.length) throw new Error(`No ${kind} branch matches "${s}". Run: node gbl.mjs branches --search "${s.split(' ')[0]}"`);
    throw new Error(`"${s}" is ambiguous for ${kind} branch: ${cands.slice(0, 8).map((c) => `${c.text} [${c.value}]`).join(', ')}${cands.length > 8 ? ', …' : ''}`);
  }

  async defaultSourceBranch() {
    if (process.env.GBL_BRANCH) return process.env.GBL_BRANCH;
    const { source } = await this.branches();
    const sel = source.find((o) => o.selected) || (source.length === 1 ? source[0] : null);
    if (sel) return sel.value;
    throw new Error('Could not determine your pickup branch. Set GBL_BRANCH=<id> in .env (it was 55 = HEAD OFFICE KATHMANDU in your capture).');
  }

  // -- charge quote
  async charge({ source, destination, weight = 1 }) {
    const m = await this.formMeta();
    if (!m.vendorId) throw new Error('Vendor id unknown: set GBL_VENDOR_ID in .env (it was 9116 in your capture)');
    const qs = new URLSearchParams({ source: String(source), destination: String(destination), weight: String(weight), vendor: String(m.vendorId) });
    const r = await this.authedGet(`/orders/ajax/calculate-charge/?${qs}`, {
      headers: { accept: 'application/json, text/javascript, */*; q=0.01', 'x-requested-with': 'XMLHttpRequest' },
      referer: '/profiles/vendor/order-create',
    });
    if (r.status !== 200) throw new Error(`calculate-charge returned ${r.status}: ${r.text.slice(0, 200)}`);
    const j = JSON.parse(r.text);
    if (typeof j.charge !== 'number') throw new Error(`Unexpected charge response: ${r.text.slice(0, 200)}`);
    return j.charge;
  }

  // POST a portal form with a fresh CSRF token taken from `csrfPage` (logs in first if needed).
  async authedPost(p, form, { csrfPage = '/profiles/vendor/orders/', headers = {}, binary = false } = {}) {
    const page = await this.authedGet(csrfPage);
    const csrf = csrfFromHtml(page.text);
    if (!csrf) throw new Error(`No CSRF token on ${csrfPage}`);
    const r = await this.req(p, { method: 'POST', form: { csrfmiddlewaretoken: csrf, ...form }, referer: csrfPage, headers: { 'x-csrftoken': csrf, ...headers }, binary });
    if (this.isLoginRedirect(r)) throw new Error(`Redirected to login while posting ${p}`);
    return r;
  }

  // -- reading orders back
  // Active orders (the portal's "Your Orders" table). all=true walks every page. Older orders live in the archive.
  async listOrders({ all = true, page = 1, status } = {}) {
    const first = await this.authedGet(`/profiles/vendor/orders/${page > 1 ? `?page=${page}` : ''}`);
    const parsed = parseOrderList(first.text);
    if (!parsed.tableFound) throw new Error('Orders table not found on /profiles/vendor/orders/ — has the page changed?');
    let orders = parsed.orders;
    if (all) {
      for (let p = page + 1; p <= parsed.pages; p++) {
        const r = await this.authedGet(`/profiles/vendor/orders/?page=${p}`);
        orders = orders.concat(parseOrderList(r.text).orders);
      }
    }
    if (status) orders = orders.filter((o) => o.status.toLowerCase() === String(status).toLowerCase());
    return { orders, pages: parsed.pages };
  }

  async archivedOrders({ all = true } = {}) {
    const first = await this.authedGet('/archive_data/archive/vendor/order_list/');
    // Measured 2026-09-05: the portal answered this page with its own "Server Error (500)". That is Gaau Besi's bug,
    // not a parsing problem, so say so rather than pretending the archive is empty.
    if (first.status >= 500) return { orders: [], pages: 0, note: `The portal's archive page returned HTTP ${first.status} (a server error on Gaau Besi's side). Nothing to parse; try again later or open it in the browser.` };
    const parsed = parseOrderList(first.text);
    if (!parsed.tableFound) return { orders: [], pages: 0, note: 'archive page has no orderTable (different layout) — run with --verbose and send me the HTML' };
    let orders = parsed.orders;
    if (all) for (let p = 2; p <= parsed.pages; p++) orders = orders.concat(parseOrderList((await this.authedGet(`/archive_data/archive/vendor/order_list/?page=${p}`)).text).orders);
    return { orders, pages: parsed.pages };
  }

  // One order: current status, full status history, tracking code, money, receiver. Accepts 5513889 or SN-5513889.
  async orderDetail(idOrSn) {
    const id = String(idOrSn).trim().replace(/^SN-?/i, '');
    if (!/^\d+$/.test(id)) throw new Error(`Expected an order number like 5513889 or SN-5513889, got "${idOrSn}"`);
    const r = await this.authedGet(`/profiles/vendor/order/detail/${id}`);
    if (r.status === 404 || (r.status >= 300 && r.status < 400)) throw new Error(`Order ${id} not found (HTTP ${r.status})`);
    if (r.status !== 200) throw new Error(`Order ${id}: HTTP ${r.status}`);
    return parseOrderDetail(r.text, id);
  }

  // The portal's "Search Order, Phone, Name" box.
  async searchOrders(keyword) {
    const r = await this.authedPost('/profiles/vendor/reference_id/search-orders/', { id_keyword: String(keyword) });
    const parsed = parseOrderList(r.text);
    if (!parsed.tableFound) throw new Error(`Search returned no orders table (HTTP ${r.status})`);
    return parsed.orders;
  }

  // The portal's "Search Reference Id" box (matches the Vendor Reference ID set via setReference).
  async searchByReference(reference) {
    const r = await this.authedPost('/profiles/vendor/search-orders/', { id_reference_id: String(reference) });
    const parsed = parseOrderList(r.text);
    if (!parsed.tableFound) throw new Error(`Reference search returned no orders table (HTTP ${r.status})`);
    return parsed.orders;
  }

  // The filter form: any of source / destination (ids or names) / status / from / to (YYYY-MM-DD).
  // exportTo = a file path -> saves whatever the portal's Export button returns (a spreadsheet).
  async filterOrders({ source, destination, status, from, to, exportTo } = {}) {
    const form = {
      id_source: source ? (await this.resolveBranch(source, 'source')).value : '',
      id_destination: destination ? (await this.resolveBranch(destination, 'destination')).value : '',
      id_status: status || '',
      id_from: from || '',
      // The portal's "To" bound is EXCLUSIVE (measured: from=to=2026-09-05 returned 0 rows for orders created that day;
      // to=2026-09-06 returned them). Add a day so --to means "including this date", which is what anyone expects.
      id_to: to ? nextDay(to) : '',
      action: exportTo ? 'export' : 'filter',
    };
    if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to))) throw new Error('Dates must be YYYY-MM-DD');
    if (status && !STATUSES.some((s) => s.toLowerCase() === String(status).toLowerCase())) throw new Error(`Unknown status "${status}". One of: ${STATUSES.join(' | ')}`);
    if (status) form.id_status = STATUSES.find((s) => s.toLowerCase() === String(status).toLowerCase());
    const r = await this.authedPost('/profiles/vendor/filtered-orders/', form, { binary: !!exportTo });
    if (exportTo) {
      const ct = r.headers.get('content-type') || '';
      if (/html/.test(ct)) throw new Error(`Export returned an HTML page instead of a file (HTTP ${r.status}) — the portal may have shown a validation error`);
      if (exportTo === true) return { buffer: r.buffer, bytes: r.buffer.length, contentType: ct, ext: /sheet|excel/.test(ct) ? 'xlsx' : /csv/.test(ct) ? 'csv' : 'bin' };
      let out = exportTo;
      if (!path.extname(out)) out += /sheet|excel/.test(ct) ? '.xlsx' : /csv/.test(ct) ? '.csv' : '.bin';
      fs.writeFileSync(out, r.buffer);
      return { file: out, bytes: r.buffer.length, contentType: ct };
    }
    const parsed = parseOrderList(r.text);
    if (!parsed.tableFound) throw new Error(`Filter returned no orders table (HTTP ${r.status})`);
    return parsed.orders;
  }

  // Set the Vendor Reference ID (your own order number), description, or delivery instruction on an existing order.
  // The create form's reference_id field is ignored by the portal (verified: sent "#1000", order showed "None"),
  // so this is the only way a reference gets onto an order. Same ajax the "Update Description" modal uses.
  async setReference(orderId, { reference, description, instruction, priority = 'Normal' } = {}) {
    const id = String(orderId).replace(/^SN-?/i, '');
    const current = await this.orderDetail(id);
    const detailPage = `/profiles/vendor/order/detail/${id}`;
    const r = await this.authedPost(`/profiles/ajax/add-description/${id}/update`, {
      priority,
      description: description ?? current.description ?? '',
      vendor_reference_id: String(reference ?? current.vendorReference ?? '').slice(0, 30),
      delivery_instruction: String(instruction ?? current.deliveryInstruction ?? '').slice(0, 255),
    }, { csrfPage: detailPage, headers: { 'x-requested-with': 'XMLHttpRequest', accept: 'application/json, text/javascript, */*; q=0.01' } });
    let j = null; try { j = JSON.parse(r.text); } catch {}
    if (!j || j.response !== 'Success') throw new Error(`Portal refused the update (HTTP ${r.status}): ${j?.msg || r.text.slice(0, 200)}`);
    return { orderId: id, reference: reference ?? current.vendorReference, msg: j.msg };
  }

  // -- the portal's comment thread
  // Same AJAX the "New +" comment modal uses: POST /profiles/ajax/add-comment/<id> with `comments` (≤500 chars)
  // and `comment_type` ("Information" for the record, "Actionable" asks Gaau Besi staff to act). JSON reply
  // {response: "Success", msg}. Returns the refreshed thread so callers see the new entry with its id.
  async addComment(orderId, { text, type = 'Information' } = {}) {
    const id = String(orderId).replace(/^SN-?/i, '');
    if (!/^\d+$/.test(id)) throw new Error(`Expected an order number, got "${orderId}"`);
    const body = String(text ?? '').trim();
    if (!body) throw new Error('Comment text is required');
    if (body.length > 500) throw new Error(`Comment text is too long (${body.length} chars, portal max 500)`);
    const kind = String(type || 'Information');
    if (!COMMENT_TYPES.includes(kind)) throw new Error(`Comment type should be one of ${COMMENT_TYPES.join(', ')}, got "${type}"`);
    const detailPage = `/profiles/vendor/order/detail/${id}`;
    const r = await this.authedPost(`/profiles/ajax/add-comment/${id}`, { comments: body, comment_type: kind },
      { csrfPage: detailPage, headers: { 'x-requested-with': 'XMLHttpRequest', accept: 'application/json, text/javascript, */*; q=0.01' } });
    let j = null; try { j = JSON.parse(r.text); } catch {}
    if (!j || j.response !== 'Success') throw new Error(`Portal refused the comment (HTTP ${r.status}): ${j?.msg || r.text.slice(0, 200)}`);
    const after = await this.orderDetail(id);
    return { orderId: id, type: kind, text: body, msg: j.msg, comments: after.comments };
  }

  async comments(orderId) {
    const id = String(orderId).replace(/^SN-?/i, '');
    return (await this.orderDetail(id)).comments;
  }

  // -- exchange a delivered order
  // The portal's "Exchange Order" action (POST /orders/order-exchange/) creates two new orders in one go: a
  // Customer Order that delivers the replacement (collecting `cod`, 0 if nothing more is owed) and a Vendor
  // Return Order that brings the original item back. The original order keeps its Delivered status and gets a
  // comment naming both ids; that comment is how we read the result back, and how we refuse to exchange twice.
  async exchangeOrder(orderId, { cod = 0, comment = '' } = {}) {
    const id = String(orderId).replace(/^SN-?/i, '');
    if (!/^\d+$/.test(id)) throw new Error(`Expected an order number, got "${orderId}"`);
    const codNum = Number(cod);
    if (!Number.isFinite(codNum) || codNum < 0) throw new Error(`cod should be a number >= 0, got "${cod}"`);
    const before = await this.orderDetail(id);
    const describe = (o) => ({ orderId: o.orderId, status: o.status, trackingCode: o.trackingCode, cod: o.cod, deliveryCharge: o.deliveryCharge, destination: o.destination, detailUrl: o.detailUrl, publicTrackUrl: o.trackingCode ? `${this.base}/orders/track-order/?tracking=${o.trackingCode}` : null });
    const children = async (x) => {
      const [c, r] = await Promise.all([this.orderDetail(x.customerOrderId).catch(() => null), this.orderDetail(x.returnOrderId).catch(() => null)]);
      return { customerOrder: c ? describe(c) : { orderId: x.customerOrderId }, returnOrder: r ? describe(r) : { orderId: x.returnOrderId } };
    };
    if (before.exchange) {
      return { orderId: id, alreadyExchanged: true, exchangedAt: before.exchange.at, ...(await children(before.exchange)) };
    }
    if (!before.canExchange) throw new Error(`Portal does not offer an exchange for order ${id} (status "${before.status}"); only a Delivered order that has not been exchanged or refunded can be exchanged`);

    const detailPage = `/profiles/vendor/order/detail/${id}`;
    const r = await this.authedPost('/orders/order-exchange/', { order_id: id, comment: String(comment ?? '').slice(0, 500), cod: String(codNum) }, { csrfPage: detailPage });
    // Success is a 302 back to the detail page; anything else is the portal refusing.
    if (!(r.status >= 300 && r.status < 400)) {
      const hint = stripTags((r.text.match(/class="[^"]*alert[^"]*"[^>]*>([\s\S]*?)<\/div>/i) || [])[1] || '').trim();
      throw new Error(`Portal refused the exchange (HTTP ${r.status})${hint ? ': ' + hint : ''}`);
    }
    const after = await this.orderDetail(id);
    if (!after.exchange) throw new Error(`Exchange was posted but the portal did not record it on order ${id}; check ${this.base}${detailPage} before retrying`);
    return { orderId: id, alreadyExchanged: false, exchangedAt: after.exchange.at, cod: codNum, comment: String(comment ?? ''), ...(await children(after.exchange)) };
  }

  // -- the main event
  async createOrder(o) {
    const required = ['destination', 'receiverName', 'receiverPhone', 'address'];
    for (const k of required) if (o[k] === undefined || String(o[k]).trim() === '') throw new Error(`Missing required field: ${k}`);
    if (!/^\d{10}$/.test(String(o.receiverPhone).replace(/\D/g, ''))) throw new Error(`receiverPhone should be a 10-digit Nepali number, got "${o.receiverPhone}"`);

    const source = o.source ? (await this.resolveBranch(o.source, 'source')).value : await this.defaultSourceBranch();
    const dest = await this.resolveBranch(o.destination, 'destination');
    const weight = o.weight ?? 1;
    const cod = o.cod ?? 0;
    const deliveryCharge = o.deliveryCharge ?? await this.charge({ source, destination: dest.value, weight });
    const m = await this.formMeta(true); // fresh csrf token per submission

    const form = {
      csrfmiddlewaretoken: m.csrf,
      branch: String(source),
      destination_branch: String(dest.value),
      receiver_name: String(o.receiverName).trim(),
      receiver_phone_number: String(o.receiverPhone).replace(/\D/g, ''),
      alt_receiver_phone_number: String(o.altPhone ?? '').replace(/\D/g, ''),
      receiver_full_address: String(o.address).trim(),
      weight: String(weight),
      delivery_charge: String(deliveryCharge),
      cod_charge: String(cod),
      package_access: o.packageAccess ?? 'Can Open',
      reference_id: String(o.reference ?? ''),
      pickup_point: String(o.pickupPoint ?? ''),
      pickup_type: o.pickupType ?? 'Pickup',
      // Required since the portal's late-Nov 2026 form redesign: B2C (business to customer) or B2B (branch to branch).
      delivery_mode: o.deliveryMode ?? 'B2C',
      // Also required since that redesign; an empty value makes the portal reject the whole order.
      package_type: String(o.packageType ?? '').trim() || 'General',
      remarks: String(o.remarks ?? ''),
    };

    if (o.dryRun) return { dryRun: true, form: { ...form, csrfmiddlewaretoken: '<csrf>' }, destination: dest, deliveryCharge };

    const r = await this.req('/profiles/vendor/order-create', { method: 'POST', form, referer: '/profiles/vendor/order-create' });
    if (this.isLoginRedirect(r)) throw new Error('Session dropped during submit; run again');
    const idm = r.location.match(/\/order\/detail\/(\d+)/);
    if (r.status !== 302 || !idm) {
      // Django re-renders the form with errors on validation failure — surface them
      const errs = [...r.text.matchAll(/<(?:ul|div|span|p)[^>]*class=["'][^"']*(?:errorlist|invalid-feedback|text-danger|alert-danger)[^"']*["'][^>]*>([\s\S]*?)<\/(?:ul|div|span|p)>/gi)]
        .map((x) => unescapeHtml(x[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()).filter(Boolean);
      throw new Error(`Order was not created (HTTP ${r.status}${r.location ? ' -> ' + r.location : ''}).${errs.length ? ' Form errors: ' + errs.join(' | ') : ''}`);
    }
    const orderId = idm[1];
    const detail = await this.authedGet(r.location);
    const tracking = (detail.text.match(/Tracking Code:\s*(?:<[^>]+>\s*)*([A-Z0-9]{8,})/i) || [])[1] || null;
    // The portal drops reference_id on create, so set it through the description ajax instead (never fatal).
    let reference = '', referenceError = null;
    if (o.reference !== undefined && String(o.reference).trim() !== '') {
      try { reference = (await this.setReference(orderId, { reference: String(o.reference).trim(), description: String(o.packageType ?? '').trim() || undefined, instruction: o.instruction })).reference; }
      catch (e) { referenceError = e.message; }
    }
    return {
      orderId,
      trackingCode: tracking,
      reference,
      ...(referenceError ? { referenceError } : {}),
      deliveryCharge,
      cod,
      destination: dest.text,
      detailUrl: `${this.base}/profiles/vendor/order/detail/${orderId}`,
      labelUrl: `${this.base}/orders/print_order_details/${orderId}`,
      publicTrackUrl: tracking ? `${this.base}/orders/track-order/?tracking=${tracking}` : null,
    };
  }
}

// ---------------------------------------------------------------- CSV (small, quote-aware)
export function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  const [hdr, ...body] = rows.filter((r) => r.some((x) => x.trim() !== ''));
  const keys = hdr.map((h) => h.trim());
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
}

export function toCsv(rows, cols) {
  cols = cols || [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const esc = (v) => { v = String(v ?? ''); return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
}

// ---------------------------------------------------------------- CLI
function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[k] = true; else { args[k] = next; i++; }
    } else args._.push(a);
  }
  return args;
}

const HELP = `
gbl — create Gaau Besi Logistics delivery orders from the terminal

  node gbl.mjs login                      check credentials, cache the session
  node gbl.mjs branches [--search TEXT]   list destination branches (id + name)
  node gbl.mjs charge --to DEST [--weight 1] [--from ID]
  node gbl.mjs create --to DEST --name "Receiver" --phone 98XXXXXXXX --address "Full address" \\
                      [--cod 1500] [--weight 1] [--alt-phone 98…] [--ref ORDER-123] \\
                      [--package "kurtha"] [--access "Can Open"] [--pickup-type Pickup] [--remarks ""] [--dry-run]
  node gbl.mjs bulk orders.csv [--dry-run] [--out results.csv]

  node gbl.mjs orders [--status "Sent for Pickup"] [--json] [--out orders.csv]   all active orders, every page
  node gbl.mjs status 5513889 [--json]    one order: current status, history, tracking code, COD, charge
  node gbl.mjs search "9802705557"        by order no, phone, or receiver name
  node gbl.mjs search-ref "#1000"         by your own reference id
  node gbl.mjs filter [--status Delivered] [--from 2026-09-01] [--to 2026-09-05] [--to-branch DEST] [--json] [--out f.csv]
  node gbl.mjs export report.xlsx [--status …] [--from …] [--to …]   the portal's own spreadsheet export
  node gbl.mjs set-ref 5513889 "#1000" [--instruction "Call before delivery"]   set your reference id on an order
  node gbl.mjs exchange 5513889 [--cod 0] [--comment "wrong size"]   exchange a Delivered order: creates the replacement + return orders
  node gbl.mjs comment 5513889 "Please call before delivery" [--type Actionable]   post to the order's comment thread on the portal
  node gbl.mjs comments 5513889 [--json]  read that thread
  node gbl.mjs archive [--json] [--out f.csv]   older orders the portal has archived
  node gbl.mjs statuses                   the portal's status vocabulary
  node gbl.mjs form-fields               debug: show every field name on the create form
  node gbl.mjs logout                     forget the cached session

  DEST = a numeric branch id or a branch name (partial, case-insensitive; must match exactly one).
  Credentials: GBL_USERNAME / GBL_PASSWORD in .env (see .env.example). Add --verbose to any command.

  bulk CSV columns (header row required; extra columns ignored):
    destination, receiverName, receiverPhone, address, cod, weight, altPhone, reference, package, remarks
`;

const ORDER_COLS = ['orderId', 'status', 'reference', 'receiverName', 'receiverPhone', 'destination', 'address', 'cod', 'addedDate', 'description'];
function emitOrders(orders, args, headline) {
  if (args.out) { fs.writeFileSync(args.out, toCsv(orders, [...ORDER_COLS, 'detailUrl'])); console.log(`${headline}: ${orders.length} written to ${args.out}`); return; }
  if (args.json) { console.log(JSON.stringify(orders, null, 2)); return; }
  console.log(headline);
  if (!orders.length) return;
  const w = (s, n) => String(s ?? '').slice(0, n).padEnd(n);
  console.log(`  ${w('order', 8)} ${w('status', 22)} ${w('ref', 10)} ${w('receiver', 22)} ${w('phone', 11)} ${w('destination', 26)} ${'COD'.padStart(8)}  ${w('date', 10)} desc`);
  for (const o of orders) console.log(`  ${w(o.orderId, 8)} ${w(o.status, 22)} ${w(o.reference || '-', 10)} ${w(o.receiverName, 22)} ${w(o.receiverPhone, 11)} ${w(o.destination, 26)} ${String(o.cod).padStart(8)}  ${w(o.addedDate, 10)} ${o.description}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd || args.help || cmd === 'help') { console.log(HELP); return; }
  const gbl = new GBL({ username: process.env.GBL_USERNAME, password: process.env.GBL_PASSWORD, verbose: !!args.verbose });

  switch (cmd) {
    case 'login': {
      await gbl.login();
      const m = await gbl.formMeta();
      console.log(`Logged in as ${gbl.username}. Session cached. Vendor id: ${m.vendorId ?? 'unknown (set GBL_VENDOR_ID)'}.`);
      const src = m.selects.branch || [];
      if (src.length) console.log('Pickup branch options:', src.map((o) => `${o.text} [${o.value}]${o.selected ? ' (selected)' : ''}`).join(', '));
      console.log(`Destination branches readable: ${(m.selects.destination_branch || []).length}`);
      return;
    }
    case 'exchange': {
      const id = args._[1];
      if (!id) throw new Error('Usage: exchange <orderId> [--cod N] [--comment "..."]');
      const res = await gbl.exchangeOrder(id, { cod: args.cod ?? 0, comment: args.comment ?? '' });
      if (args.json) { console.log(JSON.stringify(res, null, 2)); return; }
      console.log(res.alreadyExchanged ? `Order ${res.orderId} was already exchanged${res.exchangedAt ? ' on ' + res.exchangedAt : ''}.` : `Order ${res.orderId} exchanged.`);
      console.log(`  Customer (replacement) order: ${res.customerOrder.orderId}${res.customerOrder.trackingCode ? '  tracking ' + res.customerOrder.trackingCode : ''}${res.customerOrder.status ? '  [' + res.customerOrder.status + ']' : ''}`);
      console.log(`  Vendor return order:          ${res.returnOrder.orderId}${res.returnOrder.status ? '  [' + res.returnOrder.status + ']' : ''}`);
      return;
    }
    case 'comment': {
      const id = args._[1], text = args._[2];
      if (!id || !text) throw new Error('Usage: comment <orderId> "text" [--type Information|Actionable]');
      const res = await gbl.addComment(id, { text, type: args.type || 'Information' });
      if (args.json) { console.log(JSON.stringify(res, null, 2)); return; }
      console.log(`Comment posted on ${res.orderId} (${res.type}). Portal said: ${res.msg}`);
      for (const c of res.comments.slice(0, 3)) console.log(`  ${c.at}  ${c.by}: ${c.text}`);
      return;
    }
    case 'comments': {
      const id = args._[1];
      if (!id) throw new Error('Usage: comments <orderId> [--json]');
      const list = await gbl.comments(id);
      if (args.json) { console.log(JSON.stringify(list, null, 2)); return; }
      console.log(`${list.length} comment(s) on ${id}`);
      for (const c of list) console.log(`  ${c.at}  ${c.by}: ${c.text}`);
      return;
    }
    case 'logout': gbl.clearSession(); console.log('Session cleared.'); return;
    case 'form-fields': {
      const m = await gbl.formMeta();
      console.log(JSON.stringify({ vendorId: m.vendorId, selects: m.fieldNames.selects, inputs: m.fieldNames.inputs, selectOptionCounts: Object.fromEntries(Object.entries(m.selects).map(([k, v]) => [k, v.length])) }, null, 2));
      return;
    }
    case 'branches': {
      const { source, destination } = await gbl.branches();
      const q = args.search ? String(args.search).toLowerCase() : null;
      const rows = destination.filter((o) => !q || o.text.toLowerCase().includes(q));
      if (!destination.length) { console.log('The destination list is not a plain <select> on this form (probably loaded by JavaScript). Run `form-fields` and send me the output.'); return; }
      const picked = source.find((o) => o.selected);
      if (source.length > 12) console.log(`Pickup (source) branches: ${source.length} (same list as destinations). Your default pickup: ${picked ? `${picked.text} [${picked.value}]` : process.env.GBL_BRANCH ? `GBL_BRANCH=${process.env.GBL_BRANCH}` : 'not set — add GBL_BRANCH=55 to .env'}`);
      else console.log(`Pickup (source) branches: ${source.map((o) => `${o.text} [${o.value}]`).join(', ') || '(none readable)'}`);
      console.log(`\nDestination branches (${rows.length}${q ? ` matching "${args.search}"` : ''}):`);
      for (const o of rows) console.log(`  ${o.value.padStart(5)}  ${o.text}`);
      return;
    }
    case 'charge': {
      const source = args.from ? (await gbl.resolveBranch(args.from, 'source')).value : await gbl.defaultSourceBranch();
      const dest = await gbl.resolveBranch(args.to, 'destination');
      const c = await gbl.charge({ source, destination: dest.value, weight: args.weight ?? 1 });
      console.log(`Delivery charge to ${dest.text} [${dest.value}], ${args.weight ?? 1} kg: Rs. ${c}`);
      return;
    }
    case 'create': {
      const res = await gbl.createOrder({
        destination: args.to, source: args.from,
        receiverName: args.name, receiverPhone: args.phone, altPhone: args['alt-phone'],
        address: args.address, cod: args.cod ?? 0, weight: args.weight ?? 1,
        deliveryCharge: args.charge, reference: args.ref, packageType: args.package,
        packageAccess: args.access, pickupType: args['pickup-type'], remarks: args.remarks,
        dryRun: !!args['dry-run'],
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'bulk': {
      const file = args._[1];
      if (!file) throw new Error('bulk needs a CSV file path');
      const rows = parseCsv(fs.readFileSync(file, 'utf8'));
      console.log(`${rows.length} orders in ${file}${args['dry-run'] ? ' (dry run)' : ''}`);
      const results = [];
      for (const [i, r] of rows.entries()) {
        const label = `${i + 1}/${rows.length} ${r.receiverName || ''} → ${r.destination || ''}`;
        try {
          const res = await gbl.createOrder({
            destination: r.destination, receiverName: r.receiverName, receiverPhone: r.receiverPhone, altPhone: r.altPhone,
            address: r.address, cod: r.cod || 0, weight: r.weight || 1, reference: r.reference, packageType: r.package,
            remarks: r.remarks, dryRun: !!args['dry-run'],
          });
          results.push({ ...r, ok: true, orderId: res.orderId ?? '', trackingCode: res.trackingCode ?? '', deliveryCharge: res.deliveryCharge ?? '', error: '' });
          console.log(`✔ ${label}  ${res.dryRun ? `charge Rs.${res.deliveryCharge} (dry run)` : `order ${res.orderId}  tracking ${res.trackingCode}  Rs.${res.deliveryCharge}`}`);
        } catch (e) {
          results.push({ ...r, ok: false, orderId: '', trackingCode: '', deliveryCharge: '', error: e.message });
          console.log(`✘ ${label}  ${e.message}`);
        }
      }
      const out = args.out || file.replace(/\.csv$/i, '') + '.results.csv';
      fs.writeFileSync(out, toCsv(results, ['ok', 'orderId', 'trackingCode', 'deliveryCharge', 'error', ...Object.keys(rows[0] || {})]));
      const okN = results.filter((r) => r.ok).length;
      console.log(`\n${okN}/${results.length} created. Results written to ${out}`);
      if (okN !== results.length) process.exitCode = 1;
      return;
    }
    case 'statuses': { console.log(STATUSES.map((s) => `  ${s}${FINAL_STATUSES.includes(s) ? '  (final)' : ''}`).join('\n')); return; }
    case 'orders': case 'archive': {
      const { orders, pages, note } = cmd === 'archive' ? await gbl.archivedOrders() : await gbl.listOrders({ status: args.status });
      if (note) console.log(note);
      emitOrders(orders, args, `${orders.length} order(s)${args.status ? ` with status "${args.status}"` : ''} across ${pages} page(s)`);
      return;
    }
    case 'status': {
      const id = args._[1]; if (!id) throw new Error('status needs an order number, e.g. status 5513889');
      const d = await gbl.orderDetail(id);
      if (args.json) { console.log(JSON.stringify(d, null, 2)); return; }
      console.log(`Order ${d.orderId}  SN-${d.orderId}  tracking ${d.trackingCode ?? '-'}`);
      console.log(`Status: ${d.status ?? 'unknown'}${FINAL_STATUSES.includes(d.status) ? ' (final)' : ''}`);
      console.log(`Route:  ${d.source ?? '?'} → ${d.destination ?? '?'}`);
      console.log(`To:     ${d.receiverName}  ${d.receiverPhone}${d.altPhone ? ' / ' + d.altPhone : ''}  ${d.address}`);
      console.log(`COD Rs.${d.cod}  delivery Rs.${d.deliveryCharge}  ref ${d.vendorReference || '-'}  desc ${d.description || '-'}`);
      console.log('History:'); for (const h of d.history) console.log(`  ${h.at}  ${h.status}  (${h.by})`);
      return;
    }
    case 'search': { const q = args._[1]; if (!q) throw new Error('search needs a keyword'); emitOrders(await gbl.searchOrders(q), args, `orders matching "${q}"`); return; }
    case 'search-ref': { const q = args._[1]; if (!q) throw new Error('search-ref needs a reference id'); emitOrders(await gbl.searchByReference(q), args, `orders with reference "${q}"`); return; }
    case 'filter': {
      const orders = await gbl.filterOrders({ source: args['from-branch'], destination: args['to-branch'], status: args.status, from: args.from, to: args.to });
      emitOrders(orders, args, 'filtered orders');
      return;
    }
    case 'export': {
      const out = args._[1] || 'gbl-export';
      const res = await gbl.filterOrders({ source: args['from-branch'], destination: args['to-branch'], status: args.status, from: args.from, to: args.to, exportTo: out });
      console.log(`Saved ${res.bytes} bytes (${res.contentType}) to ${res.file}`);
      return;
    }
    case 'set-ref': {
      const [, id, ref] = args._; if (!id || ref === undefined) throw new Error('usage: set-ref <orderId> <reference> [--instruction TEXT] [--description TEXT]');
      const res = await gbl.setReference(id, { reference: ref, instruction: args.instruction, description: args.description });
      console.log(`Order ${res.orderId}: reference set to "${res.reference}"${res.msg ? ` (${res.msg})` : ''}`);
      return;
    }
    default: console.error(`Unknown command "${cmd}"\n${HELP}`); process.exitCode = 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error('Error:', e.message); if (process.env.GBL_DEBUG) console.error(e); process.exitCode = 1; });
}

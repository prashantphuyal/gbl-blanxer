// GblSeller — the same client surface as GBL (gbl.mjs), for vendor accounts that Gaau Besi has moved
// to the new portal, seller.gaaubesi.com. That portal is a web app over a JSON API, so nothing here
// parses HTML. server.mjs picks this class for a tenant with `"portal": "seller"`.
//
// Differences a caller can notice:
//  - the reference goes on at creation (`vendor_reference_id`); it cannot be changed afterwards
//  - exchange is refused: it creates two real parcels and the portal's answer has not been seen yet
//  - failures carry their own HTTP status (`e.http`), never 502, which Cloudflare replaces with its own page
import { GBL, STATUSES, COMMENT_TYPES } from './gbl.mjs';

const API = 'https://delivery.gaaubesi.com/api/v3/vendor/';
const SELLER = 'https://seller.gaaubesi.com';
const TRACK = 'https://delivery.gaaubesi.com/orders/track-order/?tracking=';
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

export class PortalError extends Error {
  constructor(message, http, code) { super(message); this.http = http; this.code = code; }
}

const money = (v) => (v === null || v === undefined || v === '' ? null : Number(String(v).replace(/,/g, '')));
const digits = (v) => String(v ?? '').replace(/\D/g, '');
const orderNo = (v) => {
  const id = String(v).trim().replace(/^SN-?/i, '');
  if (!/^\d+$/.test(id)) throw new Error(`Expected an order number, got "${v}"`);
  return id;
};
const refKey = (v) => String(v ?? '').trim().replace(/^#/, '').toLowerCase();

// {message, errors:{field:[..]}} or {detail} or {field:[..]} -> one readable line
export function errorText(j, status) {
  if (!j || typeof j !== 'object') return `HTTP ${status}`;
  const fields = j.errors && typeof j.errors === 'object' ? j.errors : (j.message || j.detail ? null : j);
  const parts = fields ? Object.entries(fields).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${[].concat(v).map((x) => (typeof x === 'object' ? JSON.stringify(x) : x)).join(' ')}`) : [];
  return parts.length ? parts.join(' | ') : String(j.detail || j.message || `HTTP ${status}`);
}

export function mapListRow(o) {
  return {
    orderId: String(o.order_id),
    status: o.last_delivery_status || '',
    reference: o.reference_id || '',
    receiverName: o.receiver_name || '',
    receiverPhone: o.receiver_number || '',
    destination: o.destination || '',
    source: o.source || '',
    address: o.receiver_address || '',
    cod: money(o.cod_charge),
    addedDate: o.created_on || '',
    description: o.desc || '',
    detailUrl: `${SELLER}/order/detail/${o.order_id}/`,
  };
}

// The thread with replies flattened in, newest first. The vendor's own entries read "You", as on the old portal.
export function mapComments(results, vendorName) {
  const out = [];
  const add = (c) => {
    out.push({ id: c.id === undefined ? null : String(c.id), by: vendorName && c.added_by_name === vendorName ? 'You' : (c.added_by_name || ''), at: c.created_on_formatted || c.created_on || '', text: String(c.comments ?? c.comment ?? '').trim() });
    for (const k of Array.isArray(c.child_comments) ? c.child_comments : []) add(k);
  };
  for (const c of results || []) add(c);
  return out;
}

export function mapDetail(d, comments) {
  const history = (d.status_list || [])
    .map((h) => ({ status: h.status, by: h.added_by || '', at: h.time || '' }))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  // the exchange is recorded as a comment naming both new orders
  const ex = (comments || []).map((c) => c.text.match(/Customer Order:\s*#?(\d+)[\s\S]*?Return Order:\s*#?(\d+)/i) && { c, m: c.text.match(/Customer Order:\s*#?(\d+)[\s\S]*?Return Order:\s*#?(\d+)/i) }).find(Boolean);
  return {
    ...(comments ? { comments } : {}),
    orderId: String(d.order_id),
    status: d.last_delivery_status || (history.length ? history[history.length - 1].status : null),
    history,
    trackingCode: d.track_id || null,
    receiverName: d.receiver_name || null,
    receiverPhone: d.receiver_number || null,
    altPhone: d.alt_receiver_number || null,
    address: d.receiver_address || null,
    cod: money(d.cod_charge),
    deliveryCharge: money(d.delivery_charge),
    source: d.source_branch || null,
    destination: d.destination_branch || null,
    createdOn: d.created_on_formatted || d.created_on || null,
    createdBy: d.vendor_name || null,
    packageAccess: d.package_access || null,
    pickupType: d.pickup_type || null,
    deliveryInstruction: d.delivery_instruction || '',
    vendorReference: d.vendor_reference_id || '',
    description: d.order_description || '',
    canExchange: false, // see exchangeOrder
    canRefund: false,
    exchange: ex ? { customerOrderId: ex.m[1], returnOrderId: ex.m[2], at: ex.c.at || null } : null,
    detailUrl: `${SELLER}/order/detail/${d.order_id}/`,
  };
}

export class GblSeller extends GBL {
  // pickupPoint: overrides the pickup point the portal's own form preselects.
  constructor({ username, password, verbose = false, pickupPoint = null, api = API } = {}) {
    super({ username, password, verbose, sessionFile: '/dev/null' });
    this.api = api;
    this.pickupPoint = pickupPoint;
    this.token = null; this.refresh = null; this.expires = 0; this.vendorName = null; this.metaAt = 0;
  }
  loadSession() {} // tokens live 5 minutes: memory only, nothing on disk
  saveSession() {}

  async http(method, path, { query, body, auth = true } = {}) {
    const url = new URL(path, this.api);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    const headers = { accept: 'application/json', 'user-agent': 'gbl-api' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (auth) headers.authorization = `Bearer ${this.token}`;
    this.log(method, url.pathname);
    let res, text;
    try {
      res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(45000) });
      text = await res.text();
    } catch (e) {
      const unsure = method === 'POST' && auth ? ' It may still have gone through: check the portal before trying again.' : '';
      throw new PortalError(`Gaau Besi did not answer (${e.name === 'TimeoutError' ? 'timeout' : e.message}).${unsure}`, 424, 'PORTAL_ERROR');
    }
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  }

  setTokens(j) {
    this.token = j.access;
    if (j.refresh) this.refresh = j.refresh;
    let exp = 0; try { exp = JSON.parse(Buffer.from(j.access.split('.')[1], 'base64url').toString()).exp * 1000; } catch {}
    this.expires = exp || Date.now() + 4 * 60e3;
  }

  // server.mjs wraps this so that concurrent requests share one login
  async login() {
    if (!this.username || !this.password) throw new Error('GBL_USERNAME / GBL_PASSWORD missing');
    if (this.refresh) {
      const refresh = this.refresh; this.refresh = null;
      const r = await this.http('POST', 'token/refresh/', { body: { refresh }, auth: false });
      if (r.status === 200 && r.json?.access) { this.refresh = refresh; this.setTokens(r.json); return true; }
    }
    const r = await this.http('POST', 'token/', { body: { username: this.username, password: this.password }, auth: false });
    if (r.status !== 200 || !r.json?.access) throw new PortalError(`Login failed on seller.gaaubesi.com: ${errorText(r.json, r.status)}`, 424, 'PORTAL_LOGIN_FAILED');
    this.setTokens(r.json);
    this.vendorName = r.json.full_name || null;
    return true;
  }

  // One authenticated call. Only a 401 is retried (the portal did nothing), so a create is never sent twice.
  async call(method, path, opts) {
    if (!this.token || this.expires - Date.now() < 30e3) await this.login();
    let r = await this.http(method, path, opts);
    if (r.status === 401) { this.expires = 0; await this.login(); r = await this.http(method, path, opts); }
    return r;
  }
  async get(path, query, what) {
    const r = await this.call('GET', path, { query });
    if (r.status === 404) throw new Error(`${what || path} not found`);
    if (r.status !== 200 || r.json === null) throw new PortalError(`${what || path}: ${errorText(r.json, r.status)}`, 424, 'PORTAL_ERROR');
    return r.json;
  }

  // Same shape as the old portal's parsed form, so branches / resolveBranch / defaultSourceBranch / /v1/me are inherited.
  async formMeta(force = false) {
    if (this.meta && !force && Date.now() - this.metaAt < 3600e3) return this.meta;
    const [form, vendor] = await Promise.all([this.get('order/create/data/', null, 'order form data'), this.get('account/vendor/', null, 'vendor account')]);
    const d = form.data || {};
    const init = d.initial_values || {};
    const home = String(init.source_branch ?? init.branch ?? '');
    const opt = (b) => ({ value: String(b.id), text: b.name, selected: String(b.id) === home });
    const source = (d.branches || []).map(opt);
    // The account's home branch can be missing from the list (303 BHAKTAPUR LOKANTHALI, 2026-12-25). The portal's
    // own form still sends it and the order is accepted; Gaau Besi then moves the source to HEAD OFFICE.
    if (home && !source.some((b) => b.selected)) source.push({ value: home, text: vendor.primary_branch || `(id ${home})`, selected: true });
    this.meta = {
      vendorId: vendor.id === undefined ? null : String(vendor.id),
      selects: { branch: source, destination_branch: (d.destination_branches || []).map((b) => ({ ...opt(b), selected: false })) },
      initial: init,
    };
    this.metaAt = Date.now();
    return this.meta;
  }

  async defaultSourceBranch() { // never the GBL_BRANCH override: that belongs to the .env account
    const sel = (await this.formMeta()).selects.branch.find((o) => o.selected);
    if (!sel) throw new PortalError('Gaau Besi has not set a home branch on this account', 424, 'PORTAL_ERROR');
    return sel.value;
  }

  async charge({ source, destination, weight = 1 }) {
    const j = await this.get('order/delivery-charge/calculate/', { source_branch: source, destination_branch: destination, weight, delivery_mode: 'B2C' }, 'Delivery charge');
    const n = money(j.delivery_charge);
    if (!Number.isFinite(n)) throw new PortalError(`Unexpected delivery charge answer: ${JSON.stringify(j).slice(0, 200)}`, 424, 'PORTAL_ERROR');
    return n;
  }

  async pages(query, { all = true, page = 1, until } = {}) {
    const orders = []; let count = 0, p = page;
    for (; p < page + MAX_PAGES; p++) {
      const j = await this.get('order/list/', { ...query, page: p, page_size: PAGE_SIZE }, 'Orders');
      const rows = (j.results || []).map(mapListRow);
      count = j.count ?? rows.length;
      orders.push(...rows);
      if (!all || !j.next || until?.(rows)) break;
    }
    return { orders, pages: Math.max(1, Math.ceil(count / PAGE_SIZE)) };
  }
  static status(s) {
    const hit = STATUSES.find((x) => x.toLowerCase() === String(s).toLowerCase());
    if (!hit) throw new Error(`Unknown status "${s}". One of: ${STATUSES.join(' | ')}`);
    return hit;
  }
  async listOrders({ all = true, page = 1, status } = {}) { return this.pages(status ? { last_delivery_status: GblSeller.status(status) } : {}, { all, page }); }
  async archivedOrders() { return { orders: [], pages: 0, note: 'The new portal has no archive.' }; }
  async searchOrders(keyword) { return (await this.pages({ search: keyword })).orders; }

  // The portal's search does not look at the vendor reference, so match it on our side.
  async searchByReference(reference) {
    const want = refKey(reference);
    if (!want) return [];
    const hit = (o) => refKey(o.reference) === want;
    return (await this.pages({}, { until: (rows) => rows.some(hit) })).orders.filter(hit);
  }

  async filterOrders({ source, destination, status, from, to, exportTo } = {}) {
    if (exportTo) throw new PortalError('Export is not available for a store on the new Gaau Besi portal', 501, 'NOT_SUPPORTED');
    for (const d of [from, to]) if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error('Dates must be YYYY-MM-DD');
    return (await this.pages({
      source_branch: source ? (await this.resolveBranch(source, 'source')).value : undefined,
      destination: destination ? (await this.resolveBranch(destination, 'destination')).value : undefined,
      last_delivery_status: status ? GblSeller.status(status) : undefined,
      from_date: from, to_date: to, // both inclusive (measured 2026-12-25)
    })).orders;
  }

  async comments(orderId) {
    const id = orderNo(orderId);
    const j = await this.get(`order/${id}/comments/`, { page_size: PAGE_SIZE }, `Order ${id}`);
    return mapComments(j.data?.results, this.vendorName);
  }
  async orderDetail(orderId) {
    const id = orderNo(orderId);
    const [d, comments] = await Promise.all([this.get(`order/detail/${id}/`, null, `Order ${id}`), this.comments(id).catch(() => null)]);
    return mapDetail(d.data, comments);
  }

  async addComment(orderId, { text, type = 'Information' } = {}) {
    const id = orderNo(orderId);
    const body = String(text ?? '').trim();
    if (!body) throw new Error('Comment text is required');
    if (body.length > 500) throw new Error(`Comment text is too long (${body.length} chars, portal max 500)`);
    if (!COMMENT_TYPES.includes(type)) throw new Error(`Comment type should be one of ${COMMENT_TYPES.join(', ')}, got "${type}"`);
    const r = await this.call('POST', 'comments/create/', { body: { order_id: id, comment: body, comment_type: type } });
    if (r.status < 200 || r.status >= 300) throw new PortalError(`Gaau Besi refused the comment: ${errorText(r.json, r.status)}`, 422, 'PORTAL_REFUSED');
    return { orderId: id, type, text: body, msg: r.json?.message || 'Comment added', comments: await this.comments(id) };
  }

  async setReference() { throw new PortalError('The new Gaau Besi portal takes the reference only when the order is created', 501, 'NOT_SUPPORTED'); }

  async exchangeOrder() { throw new PortalError('Exchange is not available from here yet for a store on the new Gaau Besi portal. Do it on seller.gaaubesi.com.', 501, 'NOT_SUPPORTED'); }

  async createOrder(o) {
    for (const k of ['destination', 'receiverName', 'receiverPhone', 'address']) if (o[k] === undefined || String(o[k]).trim() === '') throw new Error(`Missing required field: ${k}`);
    if (!/^\d{10}$/.test(digits(o.receiverPhone))) throw new Error(`receiverPhone should be a 10-digit Nepali number, got "${o.receiverPhone}"`);
    const cod = Number(o.cod ?? 0);
    if (!Number.isFinite(cod) || cod < 0) throw new Error(`cod should be a number >= 0, got "${o.cod}"`);
    const weight = Number(o.weight ?? 1);
    if (!(weight > 0)) throw new PortalError(`weight should be a number > 0, got "${o.weight}"`, 400, 'BAD_REQUEST');

    const m = await this.formMeta();
    const source = o.source ? (await this.resolveBranch(o.source, 'source')).value : await this.defaultSourceBranch();
    const dest = await this.resolveBranch(o.destination, 'destination');
    const deliveryCharge = o.deliveryCharge ?? await this.charge({ source, destination: dest.value, weight });
    const pickupType = o.pickupType ?? 'Pickup';
    const remarks = [o.instruction, o.remarks].map((x) => String(x ?? '').trim()).filter(Boolean).join('. ').slice(0, 255);

    const form = {
      branch: Number(source),
      destination_branch: Number(dest.value),
      weight,
      delivery_charge: Number(deliveryCharge),
      receiver_name: String(o.receiverName).trim(),
      receiver_full_address: String(o.address).trim(),
      receiver_phone_number: digits(o.receiverPhone),
      alt_receiver_phone_number: digits(o.altPhone) || undefined,
      cod_charge: cod,
      package_access: o.packageAccess ?? 'Can Open',
      pickup_type: pickupType,
      pickup_point: pickupType === 'Pickup' ? (this.pickupPoint || m.initial.pickup_point || undefined) : undefined,
      remarks: remarks || undefined,
      package_type: String(o.packageType ?? '').trim() || 'General',
      vendor_reference_id: String(o.reference ?? '').trim().slice(0, 30) || undefined,
      delivery_mode: o.deliveryMode ?? 'B2C',
    };
    if (o.dryRun) return { dryRun: true, form, destination: dest, deliveryCharge: Number(deliveryCharge) };

    const r = await this.call('POST', 'order/create/', { body: form });
    const d = r.json?.data;
    if (r.status < 200 || r.status >= 300) {
      const unsure = r.status >= 500 ? ' Check seller.gaaubesi.com before trying again.' : '';
      throw new PortalError(`Order was not created: ${errorText(r.json, r.status)}.${unsure}`, r.status >= 500 ? 424 : 422, r.status >= 500 ? 'PORTAL_ERROR' : 'PORTAL_REFUSED');
    }
    if (!d?.order_id) throw new PortalError('Gaau Besi accepted the order but sent no order number. Check seller.gaaubesi.com before trying again.', 424, 'PORTAL_ERROR');
    const orderId = String(d.order_id);
    // the create answer has no tracking code; the parcel exists either way, so this read never fails the booking
    const tracking = await this.get(`order/detail/${orderId}/`).then((x) => x.data?.track_id || null, () => null);
    return {
      orderId,
      trackingCode: tracking,
      reference: d.vendor_reference_id || '',
      deliveryCharge: money(d.delivery_charge) ?? Number(deliveryCharge),
      cod: money(d.cod_charge) ?? cod,
      destination: dest.text,
      detailUrl: `${SELLER}/order/detail/${orderId}/`,
      labelUrl: `${SELLER}/order/detail/${orderId}/`, // its Print button; the label itself needs the login token
      publicTrackUrl: tracking ? TRACK + tracking : null,
    };
  }
}

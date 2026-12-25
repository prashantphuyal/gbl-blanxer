// node --test    (no network: fetch is a fake portal)
import test from 'node:test';
import assert from 'node:assert/strict';
import { GblSeller } from './gbl-seller.mjs';

const jwt = (secs) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + secs })).toString('base64url')}.s`;
const FORM = { data: { branches: [{ id: 303, name: 'BHAKTAPUR LOKANTHALI' }, { id: 55, name: 'HEAD OFFICE' }], destination_branches: [{ id: 280, name: 'HEAD OFFICE (KATHMANDU)' }, { id: 7, name: 'POKHARA' }], initial_values: { source_branch: 303, pickup_point: 'HeadOffice' } } };
const row = (id, ref) => ({ order_id: id, reference_id: ref, last_delivery_status: 'Delivered', cod_charge: '1,500.00' });
const DETAIL = { order_id: '900', track_id: 'ABC', last_delivery_status: 'Dispatched', cod_charge: '1500.00', delivery_charge: '120.00', vendor_reference_id: 'B-1', status_list: [{ status: 'Dispatched', time: '2026-12-26 10:00:00', added_by: 'Staff' }, { status: 'Pickup Order Created', time: '2026-12-25 10:00:00', added_by: 'Shop' }] };

function portal(over = {}) {
  const calls = [];
  const routes = {
    'POST token/': () => [200, { access: jwt(300), refresh: 'r', full_name: 'Shop' }],
    'POST token/refresh/': () => [200, { access: jwt(300) }],
    'GET order/create/data/': () => [200, FORM],
    'GET account/vendor/': () => [200, { id: 9739 }],
    'GET order/delivery-charge/calculate/': () => [200, { delivery_charge: '120.00' }],
    'POST order/create/': (c) => [201, { data: { order_id: '900', cod_charge: String(c.body.cod_charge), delivery_charge: '120.00', vendor_reference_id: c.body.vendor_reference_id } }],
    'GET order/detail/900/': () => [200, { data: DETAIL }],
    'GET order/900/comments/': () => [200, { data: { results: [{ id: 2, added_by_name: 'Staff', comments: 'Order Exchanged. Customer Order: #901, Vendor Return Order: #902', created_on_formatted: 'x', child_comments: [{ id: 3, added_by_name: 'Shop', comments: 'ok' }] }] } }],
    ...over,
  };
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    const c = { key: `${init.method} ${u.pathname.replace('/api/v3/vendor/', '')}`, q: Object.fromEntries(u.searchParams), body: init.body && JSON.parse(init.body) };
    calls.push(c);
    const [status, json] = routes[c.key] ? await routes[c.key](c) : [404, { message: 'nope' }];
    return { status, text: async () => JSON.stringify(json) };
  };
  return { calls, count: (k) => calls.filter((c) => c.key === k).length, gbl: new GblSeller({ username: 'u', password: 'p' }) };
}
const ORDER = { destination: '7', receiverName: 'Sita', receiverPhone: '984-1000000', address: 'Lakeside', cod: 1500, weight: 2, reference: 'B-1', packageType: 'cosmetics', instruction: 'Call first' };

test('books once, with COD, reference, home branch and pickup point', async () => {
  const p = portal();
  const r = await p.gbl.createOrder(ORDER);
  const sent = p.calls.find((c) => c.key === 'POST order/create/').body;
  assert.equal(p.count('POST order/create/'), 1);
  assert.deepEqual([sent.branch, sent.destination_branch, sent.cod_charge, sent.weight, sent.receiver_phone_number], [303, 7, 1500, 2, '9841000000']);
  assert.deepEqual([sent.vendor_reference_id, sent.remarks, sent.pickup_type, sent.pickup_point, sent.delivery_mode], ['B-1', 'Call first', 'Pickup', 'HeadOffice', 'B2C']);
  assert.deepEqual([r.orderId, r.trackingCode, r.cod, r.deliveryCharge, r.destination, r.reference], ['900', 'ABC', 1500, 120, 'POKHARA', 'B-1']);
});
test('dry run never posts an order', async () => {
  const p = portal();
  assert.equal((await p.gbl.createOrder({ ...ORDER, dryRun: true })).form.cod_charge, 1500);
  assert.equal(p.count('POST order/create/'), 0);
});
test('a timeout or server error on create is not retried and says to check the portal', async () => {
  let p = portal({ 'POST order/create/': () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); } });
  await assert.rejects(p.gbl.createOrder(ORDER), (e) => e.http === 424 && /check the portal/i.test(e.message));
  assert.equal(p.count('POST order/create/'), 1);
  p = portal({ 'POST order/create/': () => [500, {}] });
  await assert.rejects(p.gbl.createOrder(ORDER), (e) => e.http === 424 && /Check seller/.test(e.message));
  assert.equal(p.count('POST order/create/'), 1);
});
test('a booking still counts when reading the tracking code fails', async () => {
  const p = portal({ 'GET order/detail/900/': () => [500, {}] });
  const r = await p.gbl.createOrder(ORDER);
  assert.deepEqual([r.orderId, r.trackingCode, r.publicTrackUrl], ['900', null, null]);
});
test('the portal’s own field errors reach the caller', async () => {
  const p = portal({ 'POST order/create/': () => [400, { message: 'Invalid data provided', errors: { receiver_name: ['This field is required.'] } }] });
  await assert.rejects(p.gbl.createOrder(ORDER), (e) => e.http === 422 && /receiver name: This field is required/.test(e.message));
});
test('an expired token is renewed, then the call is repeated once', async () => {
  let n = 0;
  const p = portal({ 'GET order/detail/900/': () => (n++ ? [200, { data: DETAIL }] : [401, { detail: 'expired' }]) });
  assert.equal((await p.gbl.orderDetail('SN-900')).orderId, '900');
  assert.equal(p.count('POST token/refresh/'), 1);
});
test('a refused login says why, without a 502', async () => {
  const p = portal({ 'POST token/': () => [401, { detail: 'No active account found' }] });
  await assert.rejects(p.gbl.formMeta(), (e) => e.http === 424 && e.code === 'PORTAL_LOGIN_FAILED' && /No active account/.test(e.message));
});
test('detail: history oldest first, comments flattened, exchange read, exchange not offered', async () => {
  const d = await portal().gbl.orderDetail('900');
  assert.deepEqual(d.history.map((h) => h.status), ['Pickup Order Created', 'Dispatched']);
  assert.deepEqual([d.status, d.cod, d.canExchange, d.exchange.customerOrderId, d.exchange.returnOrderId], ['Dispatched', 1500, false, '901', '902']);
  assert.equal(d.comments.length, 2);
});
test('by-ref matches the whole reference across pages', async () => {
  const p = portal({ 'GET order/list/': (c) => (c.q.page === '1' ? [200, { count: 3, next: 'x', results: [row(1, 'B-10'), row(2, '')] }] : [200, { count: 3, next: null, results: [row(3, '#B-1')] }]) });
  assert.deepEqual((await p.gbl.searchByReference('B-1')).map((o) => o.orderId), ['3']);
});
test('exchange and changing a reference are refused', async () => {
  const p = portal();
  await assert.rejects(p.gbl.exchangeOrder('900'), (e) => e.http === 501);
  await assert.rejects(p.gbl.setReference('900', {}), (e) => e.http === 501);
  assert.equal(p.calls.length, 0);
});
test('a home branch missing from the portal’s list is still used', async () => {
  const p = portal({
    'GET order/create/data/': () => [200, { data: { ...FORM.data, branches: [{ id: 55, name: 'HEAD OFFICE' }] } }],
    'GET account/vendor/': () => [200, { id: 9739, primary_branch: 'BHAKTAPUR LOKANTHALI' }],
  });
  assert.equal((await p.gbl.createOrder({ ...ORDER, dryRun: true })).form.branch, 303);
  assert.equal((await p.gbl.formMeta()).selects.branch.find((b) => b.selected).text, 'BHAKTAPUR LOKANTHALI');
});

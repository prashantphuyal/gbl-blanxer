# gbl-api — REST API reference

Create and track **Gaau Besi Logistics** deliveries from any system. This API wraps the vendor portal (`delivery.gaaubesi.com`), which has no public API of its own; the portal credentials stay on the server, callers only hold an API key. **Each API key is bound to one Gaau Besi vendor account**: everything you create, list or search with a key happens inside that account, so a store with its own portal login gets its own key.

| | |
|---|---|
| Base URL | `https://gbl-api.blanxer.tech` |
| Version prefix | `/v1` |
| Auth | `x-api-key: <key>` **or** `Authorization: Bearer <key>` on every request except `/health` |
| Format | JSON in, JSON out (`/v1/orders/export` returns an `.xlsx` file) |
| Timeouts | Each call talks to the portal live; expect 100 ms–2 s per call, longer for bulk creates (one order at a time) |

**Keep the key server-side.** Call this API from your own backend. If you must call it from a browser, ask for `CORS_ORIGINS` to be locked to your UI's origin and accept that the key is visible to anyone who can open the page.

---

## Response envelope

Success:
```json
{ "data": … }
```
Lists carry a `meta` object beside `data`:
```json
{ "data": [ … ], "meta": { "count": 2, "pages": 1 } }
```
Failure:
```json
{ "error": { "code": "BAD_REQUEST", "message": "Missing required field: receiverPhone" } }
```

| HTTP | `code` | Meaning | What to do |
|---|---|---|---|
| 400 | `BAD_REQUEST` | Input problem: missing field, bad phone, unknown branch or status, ambiguous branch name, bad date | Fix the request; `message` says exactly what |
| 401 | `UNAUTHORIZED` | Missing or wrong API key | Check the header |
| 404 | `NOT_FOUND` | Unknown order id or route | |
| 409 | `NOT_EXCHANGEABLE` | Exchange requested on an order the portal won't exchange (not Delivered, or already exchanged/refunded) | Check `canExchange` on `GET /v1/orders/:id` |
| 413 | `TOO_LARGE` | Body over 2 MB | Split the bulk call |
| 502 | `PORTAL_ERROR` | Gaau Besi's portal refused or errored | Retry later; not fixable from your side |
| 502 | `PORTAL_LOGIN_FAILED` | The portal credentials behind your key no longer work | Portal password changed; update that tenant in the server's `tenants.json` |
| 500 | `INTERNAL` | Anything else | Report it with the `message` |

---

## Endpoints

### `GET /health` — no auth
```json
{ "data": { "ok": true, "service": "gbl-api", "time": "2026-09-05T12:38:02.451Z" } }
```

### `GET /v1/me`
Which portal account your key is bound to. Use it once after receiving a key to confirm you are on the right account before booking anything.
```json
{ "data": { "tenant": "maharani-kalanki", "portalUser": "maha_rani", "vendorId": "9116", "pickupBranch": { "id": 55, "name": "HEAD OFFICE" }, "pickupBranchOptions": [ … ] } }
```

### `GET /v1/statuses`
The portal's status vocabulary. `final` lists the statuses after which an order no longer changes.
```json
{ "data": {
  "statuses": ["Drop Off Order Created","Pickup Order Created","Sent for Pickup","Pickup Complete","Dispatched","Arrived","Returned to Warehouse","Sent for Delivery","Delivered","Returned Delivered","Sent to Vendor","Order Created","Hold","Cancelled","RTV BRANCH","RTV ALL"],
  "final": ["Delivered","Returned Delivered","Sent to Vendor","Cancelled","RTV ALL"]
} }
```
Normal lifecycle: `Pickup Order Created → Sent for Pickup → Pickup Complete → Dispatched → Arrived → Sent for Delivery → Delivered`. Exceptions: `Hold`, `Returned to Warehouse`, `Returned Delivered`, `RTV BRANCH` / `RTV ALL` (returned to vendor), `Sent to Vendor`, `Cancelled`.

### `GET /v1/branches?q=<text>`
Delivery branches (569). `q` filters by name, case-insensitive substring. Use the `id` or the exact `name` as `destination` elsewhere.
```
GET /v1/branches?q=pokhara
```
```json
{ "data": [ { "id": 581, "name": "PUMDI POKHARA" }, { "id": 90, "name": "POKHARA" } ] }
```

### `GET /v1/charge?to=<branch>&weight=<kg>&from=<branch>`
Delivery-charge quote. `to` required (id or name); `weight` defaults to 1; `from` defaults to the account's pickup branch.
```
GET /v1/charge?to=280&weight=1
```
```json
{ "data": { "charge": 120, "destination": { "id": 280, "name": "HEAD OFFICE (KATHMANDU)" }, "weight": 1 } }
```

### `POST /v1/orders` — create a delivery
```json
{
  "destination":  "POKHARA",              // required: branch id (280) or name; a partial name must match exactly one branch
  "receiverName": "Sita Sharma",          // required
  "receiverPhone":"9841000000",           // required, 10 digits
  "address":      "Lakeside, near Hotel Barahi",   // required
  "cod":          2500,                   // amount to collect, default 0
  "weight":       1,                      // kg, default 1
  "altPhone":     "9812345678",           // optional second number
  "reference":    "ORD-1042",             // YOUR order number, max 30 chars (see note below)
  "packageType":  "saree",                // shows as "Description" in the portal
  "instruction":  "Call before delivery", // delivery instruction shown to the rider
  "remarks":      "",
  "packageAccess":"Can Open",             // default "Can Open"
  "pickupType":   "Pickup",               // default "Pickup"
  "deliveryCharge": 120,                  // optional override; otherwise quoted live from the portal
  "dryRun":       false                   // true = validate + quote + show the exact form, create nothing
}
```
`201 Created`:
```json
{ "data": {
  "orderId": "5513889",
  "trackingCode": "36C07A76FD61416",
  "reference": "ORD-1042",
  "deliveryCharge": 120,
  "cod": 2500,
  "destination": "POKHARA",
  "detailUrl": "https://delivery.gaaubesi.com/profiles/vendor/order/detail/5513889",
  "labelUrl":  "https://delivery.gaaubesi.com/orders/print_order_details/5513889",
  "publicTrackUrl": "https://delivery.gaaubesi.com/orders/track-order/?tracking=36C07A76FD61416"
} }
```
If the reference could not be attached the order is still created and the response carries `referenceError`; call `PATCH /v1/orders/:id/reference` to retry.

`dryRun: true` returns `200` with `{ dryRun: true, form: {…}, destination, deliveryCharge }` — use it to validate a form and show the charge before committing.

**Idempotency:** the portal has none. Two identical POSTs create two orders. Store `orderId` on your side the moment you receive it, and use `reference` so `GET /v1/orders/by-ref/:reference` can find an order if the response was lost.

### `POST /v1/orders/bulk` — create many
```json
{ "orders": [ { …same shape as above… }, { … } ] }
```
Up to 200 per call, created one after another (≈1–2 s each). Always `200`; check each row:
```json
{ "data": { "created": 1, "failed": 1, "results": [
  { "index": 0, "ok": true,  "orderId": "5513890", "trackingCode": "…", "reference": "ORD-1043", "deliveryCharge": 120, … },
  { "index": 1, "ok": false, "error": "No destination branch matches \"Pokhra\". …", "input": { … } }
] } }
```
A failed row never stops the rest.

### `GET /v1/orders?status=<status>` — active orders
Every order the portal currently lists as active, across all its pages. Optional exact `status` filter.
```json
{ "data": [ {
  "orderId": "5513889",
  "sn": "SN-5513889",
  "reference": "",
  "destination": "HEAD OFFICE (KATHMANDU)",
  "receiverName": "Prashant Phuyal",
  "receiverPhone": "9802705557",
  "address": "gathghar-balkot bridge, Gathaghar",
  "cod": 100,
  "addedDate": "2026-09-05",
  "description": "kurtha",
  "status": "Sent for Pickup",
  "detailUrl": "https://delivery.gaaubesi.com/profiles/vendor/order/detail/5513889"
} ], "meta": { "count": 1, "pages": 1 } }
```
Delivered/closed orders drop off this list after a while; use `filter` with dates for history.

### `GET /v1/orders/:id` — one order, with status history
`:id` is the numeric order number (`5513889`; `SN-5513889` also accepted).
```json
{ "data": {
  "orderId": "5513889",
  "status": "Sent for Pickup",
  "history": [
    { "status": "Pickup Order Created", "by": "you",            "at": "05, September 2026 05:41 PM" },
    { "status": "Sent for Pickup",      "by": "Gaaubesi Staff", "at": "05, September 2026 05:41 PM" }
  ],
  "trackingCode": "36C07A76FD61416",
  "receiverName": "Prashant Phuyal",
  "receiverPhone": "9802705557",
  "altPhone": "9814365499",
  "address": "gathghar-balkot bridge, Gathaghar",
  "cod": 100,
  "deliveryCharge": 120,
  "source": "HEAD OFFICE",
  "destination": "HEAD OFFICE (KATHMANDU)",
  "createdOn": "Sept. 5, 2026, 5:41 p.m.",
  "createdBy": "Maharani",
  "packageAccess": "Can Open",
  "deliveryInstruction": "",
  "vendorReference": "",
  "description": "kurtha",
  "canExchange": false,
  "canRefund": false,
  "exchange": null,
  "detailUrl": "https://delivery.gaaubesi.com/profiles/vendor/order/detail/5513889"
} }
```
`status` is the last entry of `history`. `canExchange` / `canRefund` mirror the portal's action menu (true only on a Delivered order not yet exchanged or refunded); `exchange` is `{customerOrderId, returnOrderId, at}` once the order has been exchanged. Times are Nepal time as the portal prints them (no timezone marker).

### `GET /v1/orders/search?q=<text>`
The portal's search box: order number, receiver phone, or receiver name. Returns the same rows as `GET /v1/orders`.

### `GET /v1/orders/by-ref/:reference`
Orders whose Vendor Reference ID equals `:reference` (URL-encode it: `by-ref/%23ORD-1042` for `#ORD-1042`). Same row shape.

### `GET /v1/orders/filter?status=&from=&to=&destination=&source=`
The portal's filter form. All parameters optional; dates `YYYY-MM-DD`, **both inclusive** (the portal's own To date is exclusive; the API corrects for it). Same row shape.
```
GET /v1/orders/filter?status=Delivered&from=2026-09-01&to=2026-09-30
```

### `GET /v1/orders/export?status=&from=&to=&destination=&source=`
Same filters, but returns the portal's own spreadsheet:
`Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`, `Content-Disposition: attachment; filename="gbl-orders-2026-09-05.xlsx"`.

### `GET /v1/orders/:id/comments` — the portal's comment thread
The vendor ↔ Gaau Besi staff thread on the order, newest first. `by` is `"You"` for the vendor's own comments. The same array is included on `GET /v1/orders/:id` as `comments`.
```json
{ "data": [
  { "id": "21783320", "by": "You",            "at": "Sept. 22, 2026, 7:41 p.m.", "text": "COD 3000 gardinu hai" },
  { "id": "21713816", "by": "Gaaubesi Staff", "at": "Sept. 21, 2026, 9:37 a.m.", "text": "This order is out for delivery with our Gaaubesi Staff." }
] }
```

### `POST /v1/orders/:id/comments` — comment to Gaau Besi
```json
{ "text": "Please call before delivery", "type": "Actionable" }   // text required, ≤ 500 chars; type defaults to "Information"
```
`Information` is for the record; `Actionable` asks Gaau Besi staff to act on it (the two options the portal's own comment box offers, also listed in `GET /v1/statuses` → `commentTypes`). `201`:
```json
{ "data": { "orderId": "5694178", "type": "Actionable", "text": "Please call before delivery", "msg": "…portal message…", "comments": [ …refreshed thread, newest first… ] } }
```

### `POST /v1/orders/:id/exchange` — exchange a delivered order
The portal's "Exchange Order" action. Allowed only on a **Delivered** order that has not been exchanged or refunded (`GET /v1/orders/:id` → `canExchange: true`). In one step the portal creates a **replacement delivery to the customer** (collecting `cod`) and a **return order** bringing the original item back to you; the original order keeps its Delivered status.
```json
{ "cod": 700, "comment": "Wrong size, send M" }   // both optional; cod defaults to 0
```
`201 Created`:
```json
{ "data": {
  "orderId": "5680864",
  "alreadyExchanged": false,
  "exchangedAt": "Sept. 22, 2026, 7:29 p.m.",
  "cod": 700,
  "comment": "Wrong size, send M",
  "customerOrder": { "orderId": "5706800", "status": "Pickup Order Created", "trackingCode": "4413AD268CD14C1", "cod": 700, "deliveryCharge": 120, "destination": "HEAD OFFICE (KATHMANDU)", "detailUrl": "…", "publicTrackUrl": "…" },
  "returnOrder":   { "orderId": "5706801", "status": "Order Created",        "trackingCode": "15001BDEEA2F4C5", "cod": 0, "…": "…" }
} }
```
If the order was already exchanged the call is a no-op and returns `200` with `alreadyExchanged: true` and the existing pair — safe to retry. A non-exchangeable order is `409 NOT_EXCHANGEABLE` (message says the current status). Track the replacement with `GET /v1/orders/<customerOrder.orderId>`.

### `PATCH /v1/orders/:id/reference` — set your reference on an existing order
```json
{ "reference": "ORD-1042", "instruction": "Call before delivery", "description": "saree" }
```
`reference` required (≤30 chars); the other two are optional and keep their current value when omitted.
```json
{ "data": { "orderId": "5513889", "reference": "ORD-1042", "msg": "…portal message…" } }
```

---

## Notes that will save you time

- **Reference IDs.** The portal's create form silently drops its own `reference_id` field. The API attaches your `reference` through the portal's "Update Description" action right after creation, so `POST /v1/orders` with `reference` is enough; you never need a second call unless `referenceError` comes back.
- **Branch names.** `destination` accepts `280`, `"HEAD OFFICE (KATHMANDU)"`, or a partial like `"kathmandu"` — but a partial that matches several branches is a `400` listing the candidates. Resolve names once with `/v1/branches` and store ids.
- **Phone numbers.** 10 digits, non-digits stripped. Anything else is a `400`.
- **Sessions.** The server logs in to the portal once per account and reuses the session; a portal password change surfaces as `502 PORTAL_LOGIN_FAILED` on every call with that key until the tenant entry is updated.
- **Polling for status changes.** `GET /v1/orders` every 10–15 minutes and diff `status` against what you stored; stop watching an order once its status is in `final`. (A push/webhook mode can be added on request.)
- **Privacy.** Server logs record method, path, status and duration only — never receiver names, phones or addresses.

---

## Quick start

```bash
API=https://gbl-api.blanxer.tech
KEY=…your key…

curl -s $API/health
curl -s -H "x-api-key: $KEY" "$API/v1/branches?q=pokhara"
curl -s -H "x-api-key: $KEY" "$API/v1/charge?to=POKHARA&weight=1"

# create (dry run first)
curl -s -H "x-api-key: $KEY" -H 'content-type: application/json' -d '{
  "destination":"POKHARA","receiverName":"Sita Sharma","receiverPhone":"9841000000",
  "address":"Lakeside, near Hotel Barahi","cod":2500,"packageType":"saree","reference":"ORD-1042","dryRun":true
}' $API/v1/orders

curl -s -H "x-api-key: $KEY" $API/v1/orders/5513889
curl -s -H "x-api-key: $KEY" "$API/v1/orders?status=Delivered"
curl -s -H "x-api-key: $KEY" -o sept.xlsx "$API/v1/orders/export?from=2026-09-01&to=2026-09-30"
```

```js
// Node / any backend
const API = 'https://gbl-api.blanxer.tech';
const headers = { 'content-type': 'application/json', 'x-api-key': process.env.GBL_API_KEY };

async function gbl(path, init = {}) {
  const res = await fetch(API + path, { ...init, headers: { ...headers, ...(init.headers || {}) } });
  const body = await res.json();
  if (!res.ok) throw Object.assign(new Error(body.error?.message || res.statusText), { code: body.error?.code, status: res.status });
  return body;
}

const { data: created } = await gbl('/v1/orders', { method: 'POST', body: JSON.stringify({
  destination: 'POKHARA', receiverName: 'Sita Sharma', receiverPhone: '9841000000',
  address: 'Lakeside, near Hotel Barahi', cod: 2500, packageType: 'saree', reference: 'ORD-1042',
}) });
// created.orderId, created.trackingCode

const { data: order } = await gbl(`/v1/orders/${created.orderId}`);
// order.status, order.history
```

## Stores on the new portal (seller.gaaubesi.com)

A tenant with `"portal": "seller"` uses the same routes and shapes, with these differences:

- `POST /v1/orders/:id/exchange`, `PATCH /v1/orders/:id/reference` and `GET /v1/orders/export` answer `501 NOT_SUPPORTED`; `canExchange` is always `false`.
- Failures: `422 PORTAL_REFUSED` (the portal rejected the order or comment, with its reason), `424 PORTAL_LOGIN_FAILED`, `424 PORTAL_ERROR` (no usable answer; after a booking, check the portal before trying again).
- `labelUrl` opens the order on the new portal, where Print is a button.

# gaaubesi-delivery

Create delivery orders on the Gaau Besi Logistics vendor portal (`delivery.gaaubesi.com`) without clicking through the form. Zero dependencies, Node 20+.

## Setup

```bash
cp .env.example .env      # fill in GBL_USERNAME / GBL_PASSWORD
node gbl.mjs login        # verifies credentials, caches the session in .session.json
node gbl.mjs branches --search bhaktapur
```

## One order

```bash
node gbl.mjs create --to 280 --name "Prashant Phuyal" --phone 9802705557 \
  --address "gathghar-balkot bridge, Gathaghar" --cod 100 --package kurtha --ref "#1000"
```

`--to` accepts a branch id or a branch name. Add `--dry-run` to see the exact form that would be posted (with the live delivery charge) without creating anything.

## Many orders

```bash
node gbl.mjs bulk orders.csv --dry-run    # check every row first
node gbl.mjs bulk orders.csv              # creates them; writes orders.results.csv with orderId + trackingCode per row
```

## Checking orders and delivery status

```bash
node gbl.mjs orders                          # every active order, all pages
node gbl.mjs orders --status Delivered       # filter by status (see `statuses`)
node gbl.mjs orders --out today.csv          # same, as CSV
node gbl.mjs status 5513889                  # one order: status, full history, tracking code, COD, charge
node gbl.mjs search 9802705557               # by order no / phone / receiver name
node gbl.mjs search-ref "#1000"              # by your own reference id
node gbl.mjs filter --from 2026-09-01 --to 2026-09-05 --status "Sent for Delivery"
node gbl.mjs export sept.xlsx --from 2026-09-01 --to 2026-09-30   # the portal's own spreadsheet
node gbl.mjs archive                         # orders the portal has moved to its archive
node gbl.mjs exchange 5680864 --cod 700 --comment "wrong size"   # exchange a Delivered order (see below)
node gbl.mjs comments 5694178                # the portal's comment thread on an order
node gbl.mjs comment 5694178 "Please call before delivery" --type Actionable   # post to it
```

`--from`/`--to` are inclusive (the portal's own filter form treats the To date as exclusive, so a hand filter ending today misses today's orders; the tool corrects for it).

Statuses, in lifecycle order: Pickup Order Created → Sent for Pickup → Pickup Complete → Dispatched → Arrived → Sent for Delivery → **Delivered**. Exceptions: Hold, Returned to Warehouse, Returned Delivered, RTV BRANCH / RTV ALL, Sent to Vendor, Cancelled. `branches.json` lists all 569 branch ids.

## Exchanging a delivered order

The portal's "Exchange Order" action (Delivered orders only) creates two new orders at once: a **replacement delivery** to the customer, collecting `--cod` (0 if nothing more is owed), and a **return order** bringing the original item back. The original keeps its Delivered status and gets a portal comment naming both ids; `status <id>` shows them as `exchange`, and `canExchange` tells you whether the action is still offered. `exchange` refuses to run twice — on an already-exchanged order it just prints the existing pair.

## Your own order number on each delivery

The create form's `reference_id` field is **ignored by the portal** (verified: sent `#1000`, the order showed `None`). The reference is set through the order's "Update Description" action instead, which the tool does for you: `create --ref` and the bulk `reference` column apply it right after creation, and `set-ref <orderId> <ref>` fixes an existing order. `search-ref` then finds orders by it.

## From your own code

```js
import { GBL } from './gbl.mjs';
const gbl = new GBL({ username: process.env.GBL_USERNAME, password: process.env.GBL_PASSWORD });
const res = await gbl.createOrder({ destination: 'Pokhara', receiverName: 'Sita', receiverPhone: '9841000000', address: 'Lakeside', cod: 2500 });
// res -> { orderId, trackingCode, reference, deliveryCharge, detailUrl, labelUrl, publicTrackUrl }

const { orders } = await gbl.listOrders({ status: 'Delivered' });   // [{ orderId, status, receiverName, cod, ... }]
const one = await gbl.orderDetail('5513889');                         // { status, history: [{status, by, at}], trackingCode, ... }
```

A polling sync is just `listOrders()` on a schedule: compare each `status` with what you stored and act on changes (`FINAL_STATUSES` tells you when an order stops moving).

## How it works

The portal is a Django site with no public API. The tool performs the same requests the browser does: session login with CSRF, reads the branch lists off the order-create form, asks `/orders/ajax/calculate-charge/` for the delivery charge, posts the form, and reads the tracking code off the resulting order page. If Gaau Besi changes the form, `node gbl.mjs form-fields` shows what it now contains.

## REST API (`server.mjs`, deployed as `gbl-api`)

Runs under pm2 on the blanxer server (port 4110, nginx host `gbl-api.blanxer.tech`, TLS at Cloudflare). Redeploy from this folder with `./deploy.sh`; the server keeps its own `.env` and `tenants.json`, which the script never overwrites.

**Multi-tenant: one API key per Gaau Besi account.** Each Blanxer store that ships with GBL has its own portal login, and the server maps each API key to one login, so a store's bookings land in that store's portal account. Tenants live in `tenants.json` next to `server.mjs` (copy `tenants.example.json`); the legacy `GBL_API_KEY` / `GBL_USERNAME` / `GBL_PASSWORD` trio in `.env` is still honoured as one more tenant, so an old single-account deployment keeps working. Each account caches its portal session in its own `.session.<username>.json`. An account Gaau Besi has moved to seller.gaaubesi.com needs `"portal": "seller"` in its entry (see `gbl-seller.mjs`). Keys must be unique and at least 24 chars; generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Adding a store = add an entry to `tenants.json`, `pm2 restart gbl-api`, then `GET /v1/me` with the new key to confirm it resolves to the right portal user, vendor id and pickup branch.

Every call except `/health` needs the API key: `Authorization: Bearer <key>` or `x-api-key: <key>`. Responses are `{data: …}` or `{error: {code, message}}`. Codes: `400 BAD_REQUEST` (fix the input), `401 UNAUTHORIZED`, `404 NOT_FOUND`, `502 PORTAL_ERROR` / `PORTAL_LOGIN_FAILED` (Gaau Besi's side; retry later), `500 INTERNAL`.

| method | path | body / query | returns |
|---|---|---|---|
| GET | `/health` | | `{ok, tenants}` (no auth) |
| GET | `/v1/me` | | which portal account this key is bound to: `{tenant, portalUser, vendorId, pickupBranch}` |
| GET | `/v1/statuses` | | status vocabulary + which are final |
| GET | `/v1/branches?q=` | | `[{id, name}]` |
| GET | `/v1/charge?to=&weight=&from=` | | `{charge}` |
| POST | `/v1/orders` | `{destination, receiverName, receiverPhone, address, cod, weight, altPhone, reference, packageType, remarks, instruction, dryRun}` | `201 {orderId, trackingCode, reference, deliveryCharge, …}` |
| POST | `/v1/orders/bulk` | `{orders: [ …same shape… ]}` (≤200) | per-row `ok` / `error` |
| GET | `/v1/orders?status=` | | all active orders |
| GET | `/v1/orders/:id` | | status, history, tracking code, money, receiver |
| GET | `/v1/orders/search?q=` | order no / phone / name | orders |
| GET | `/v1/orders/by-ref/:reference` | | orders carrying your reference |
| GET | `/v1/orders/filter?status&from&to&destination` | dates `YYYY-MM-DD`, inclusive | orders |
| GET | `/v1/orders/export?…` | same filters | the portal's `.xlsx` |
| PATCH | `/v1/orders/:id/reference` | `{reference, instruction?, description?}` | `{orderId, reference}` |
| GET | `/v1/orders/:id/comments` | | the portal's comment thread, newest first |
| POST | `/v1/orders/:id/comments` | `{text, type?: Information\|Actionable}` | `201` + refreshed thread |
| POST | `/v1/orders/:id/exchange` | `{cod?, comment?}` | `201 {customerOrder, returnOrder, …}`; `200 alreadyExchanged` on a repeat; `409` if not exchangeable |

`destination` accepts a branch id or a branch name (partial, must match exactly one). `reference` is your own order number; it is applied through the portal's description update because the create form ignores it.

### From a web UI

```js
const API = 'https://gbl-api.blanxer.tech';
const headers = { 'content-type': 'application/json', 'x-api-key': GBL_API_KEY }; // keep the key server-side

const created = await fetch(`${API}/v1/orders`, { method: 'POST', headers, body: JSON.stringify({
  destination: 'POKHARA', receiverName: 'Sita Sharma', receiverPhone: '9841000000',
  address: 'Lakeside, near Hotel Barahi', cod: 2500, packageType: 'saree', reference: 'ORD-1042',
}) }).then((r) => r.json());
// created.data.orderId, created.data.trackingCode

const { data: order } = await fetch(`${API}/v1/orders/${created.data.orderId}`, { headers }).then((r) => r.json());
// order.status, order.history
```

**Keep the API key on your server, not in browser JavaScript.** If the web UI must call this directly from the browser, set `CORS_ORIGINS` in the server `.env` to that UI's exact origin and accept that the key is visible to anyone who can open the page; the safer shape is a small proxy route in the UI's own backend that adds the key.

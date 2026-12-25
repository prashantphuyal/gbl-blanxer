# gbl-blanxer — Gaau Besi Logistics wrapper for Blanxer

Zero-dependency Node 20+ tool + REST API that creates and tracks **Gaau Besi Logistics (GBL)** deliveries by driving the vendor portal at `delivery.gaaubesi.com`, which has no public API. Two entry points share one client:

- `gbl.mjs` — the `GBL` class (portal client) and a CLI. Single account, credentials from `.env`.
- `server.mjs` — `gbl-api`, an HTTP wrapper over the same class. **Multi-tenant**: one API key ↔ one portal account.

Consumer: the Blanxer admin dashboard (`buggged/blanxer_admin`, `src/features/orders/SubmitGbl.tsx` + `GblTracking.tsx`). It is the only caller today; `API.md` is the contract it codes against.

## Rules

- **Every booking is a real parcel.** There is no sandbox and the portal has no idempotency — two identical POSTs create two deliveries. Test with `dryRun: true` / `--dry-run`, or read-only endpoints (`/v1/me`, `/v1/branches`, `/v1/charge`, `/v1/orders…`). Never "just try" a create.
- **Credentials never enter the code or the repo.** Portal logins live in the server's `.env` and `tenants.json`; both are gitignored and excluded by `deploy.sh`. This repo is **public** — before committing, grep for hex keys, passwords and session cookies. `.session*.json` files are portal cookies and are gitignored too.
- **Don't refactor the scraping without re-checking the portal.** `gbl.mjs` parses Django HTML; `node gbl.mjs form-fields` shows what the create form currently contains. If the portal changes, fix the regexes, don't guess.
- Keep `README.md` (usage) and `API.md` (contract for callers) in sync with behaviour changes. Update this file with new findings.

## Deployment

- pm2 app `gbl-api` on the blanxer Oracle box (`ubuntu@129.154.246.87`, `/home/ubuntu/gbl-api`), port 4110 on localhost, nginx vhost `gbl-api.blanxer.tech`, TLS at Cloudflare (proxied record — the origin IP is not meant to be public-facing).
- `./deploy.sh` rsyncs this folder (excluding `.env`, `tenants.json`, sessions) and `pm2 restart`s. The server's `.env` and `tenants.json` are hand-maintained there.
- `ecosystem.config.cjs` / `nginx.gbl-api.conf` are the reference copies of the server config.

## Tenancy (2026-09-22)

- `server.mjs` loads tenants from `tenants.json` (array of `{name, apiKey, username, password}`, see `tenants.example.json`) **plus** the legacy `GBL_API_KEY`/`GBL_USERNAME`/`GBL_PASSWORD` trio from `.env` as one more tenant. Keys must be unique and ≥ 24 chars; startup fails loudly otherwise.
- `tenantFor(req)` compares the presented key against every tenant in constant time and hands that tenant's `GBL` instance to the router. Each instance has its own session file (`.session.<username>.json`) and its own login mutex — sharing one file made accounts log each other out.
- `GET /v1/me` returns `{tenant, portalUser, vendorId, pickupBranch}` — use it to prove which account a key is bound to before booking anything.
- Live tenants: **Maharani Kalanki** (`maha_rani`, vendor 9116, from `.env`) and **Maharani Jadibuti** (`maharani_jadibuti`, vendor 9209, from `tenants.json`). Both pick up from HEAD OFFICE (branch 55). Blanxer store ids and matching keys live in the dashboard's `shared/constants/gbl.ts`.
- **Dipsha Cosmetics** (`dipsha_cosmeticss`, vendor 9739) is the third live tenant, on the new portal (`"portal": "seller"`), added 2026-12-25.
- **Adding a store:** generate a key (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`), append to `tenants.json` on the server, `pm2 restart gbl-api`, verify with `/v1/me`, then add `{storeId: key}` to the dashboard map.

## The new portal, seller.gaaubesi.com (2026-12-25)

- Gaau Besi is moving vendors one account at a time. A moved account's old login answers "Your account has been moved to the new portal". Switch its tenant with `"portal": "seller"` in `tenants.json` and restart. `gbl-seller.mjs` (`GblSeller`) has the same methods as `GBL`, so the routes don't change.
- It is a JSON API at `https://delivery.gaaubesi.com/api/v3/vendor/` with a 5-minute bearer token (`token/`, `token/refresh/`). Tokens stay in memory.
- `vendor_reference_id` is kept on create, so no second call. The list search ignores it, so `searchByReference` reads the list and matches. It can't be changed later.
- The account's home branch can be missing from the branch list (303 BHAKTAPUR LOKANTHALI). The portal's form sends it anyway; the order was accepted and its source was later changed to HEAD OFFICE.
- `pickup_point` is what the portal's form preselects (`HeadOffice`). A tenant's `"pickupPoint"` overrides it; the names are at `pickup_points/`.
- **Exchange is refused** (501, `canExchange: false`) until the portal's answer is seen on a Delivered order: it creates two real parcels.
- Vendors cannot cancel an order on either portal.
- Errors carry their own status and are never 502: Cloudflare swaps the body of a 502 for its own page, so callers never saw the reason.
- `node --test` runs the client against a fake portal, no network.

## Portal findings (why the code looks the way it does)

- The create form's `reference_id` is **ignored by the portal**. The vendor reference is set through the order's "Update Description" action (`setReference`), which `createOrder` calls right after creation. `search-ref` / `/v1/orders/by-ref` find orders by it.
- Pickup branch and vendor id are read off the order-create form per account (`formMeta`); `GBL_BRANCH` / `GBL_VENDOR_ID` env overrides exist only for when that parsing breaks.
- The portal's filter form treats the To date as exclusive; `filterOrders` adds a day so the API's dates are inclusive on both ends.
- Delivered/closed orders drop off the active list; history lives in `filter` (by date) and `archive`.
- `branches.json` is a snapshot of the 569 destination branches for offline reference; the server reads the live list from the form.

## Exchange (2026-09-22, from HAR captures of the portal)

- Portal action: `POST /orders/order-exchange/` with `{csrfmiddlewaretoken, order_id, comment, cod}` → `302` back to the order detail page. The dropdown item `data-target="#exchangeModal"` exists only on a Delivered order that hasn't been exchanged/refunded; `parseOrderDetail` exposes that as `canExchange` (and `canRefund` for the sibling action, not implemented).
- Result is **two new orders**, recorded as a comment on the original: `Order Exchanged. Customer Order: #<replacement>, Vendor Return Order: #<return>`. The replacement carries the given COD and its own tracking code; the return order starts as `Order Created`. The original stays `Delivered`. `parseOrderDetail` reads that comment into `exchange: {customerOrderId, returnOrderId, at}`.
- `GBL.exchangeOrder()` reads the detail first and **returns the existing pair with `alreadyExchanged: true` instead of posting again**; if `canExchange` is false it throws (→ `409 NOT_EXCHANGEABLE`). After posting it re-reads the detail to get the ids, then fetches both children for tracking codes/status.
- Verified read-only against live orders 5680864 / 5666793 (exchanged) and 5694668 / 5694667 (Delivered, exchangeable). The POST path itself was exercised only by the human in the browser (that's what the HARs are) — first dashboard-driven exchange should be watched.
- Dashboard side (`GblTracking.tsx` + `GblExchange.tsx`): the Exchange button appears only after a **live** refresh returns `Delivered` with `canExchange: true`, and the result is written as a `[GBL] Exchanged…` comment whose labels deliberately avoid `Order:` / `Tracking:` / `Status:` so the original order stays the tracking anchor.

## Comments (2026-09-22, from a HAR capture)

- The portal's "New +" comment box is AJAX: `POST /profiles/ajax/add-comment/<orderId>` with `comments` (≤500) and `comment_type` (`Information` | `Actionable`), JSON `{response: "Success", msg}` — same shape as the add-description call `setReference` uses, so `addComment` reuses `authedPost` with the XHR headers. There's also a reply form (`POST /utils/vendor/reply-comments/` with `pk`, `reply`) — not implemented.
- The thread renders in `#collapseCommentsList`: one card, rows split by `<hr>`, newest first; `.card-title` author ("You" = vendor), `<small>` date, `.card-text` text, reply link `data-pk` = comment id. `parseComments` reads it; `parseOrderDetail` includes it as `comments`. Gaau Besi staff post status-like notes here ("out for delivery", "phone not reachable"), so the thread is useful to show, not just to write.
- Dashboard: `GblComments.tsx` (collapsible under the tracking row) shows the thread and posts to it; each sent comment is mirrored to the Blanxer order as `[GBL] Comment sent to Gaau Besi (<type>) on GBL order <id>`. The tracking-comment parsers were tightened to line-start matches so free text can't spoof `Order:` / `Tracking:` / `Status:`.

## Security posture

- API keys are shared secrets that ship in the dashboard bundle, so anyone who opens the admin can read them. Mitigation is server-side: set `CORS_ORIGINS` in the server `.env` to the admin origins (it was `*` as of 2026-09-22 — still to do). The proper fix is a proxy route in the Blanxer backend holding the keys.
- Server logs record method, path, status, duration and tenant name — never receiver names, phones or addresses.

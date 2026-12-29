# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project layout

This repo is the backend for the sibling `dg-prints-management-portal` repo (React/Vite frontend), which calls
it over HTTP at `VITE_API_BASE_URL` (default `http://localhost:3000/api`).

## Commands

- `npm install` — install dependencies
- `npm run dev` — run with `tsx watch` against `src/server.ts` (auto-restarts on change)
- `npm run build` — compile TypeScript to `dist/` (`tsc`)
- `npm start` — run the compiled server from `dist/server.js`

There is no lint or test runner configured yet.

### Environment

`src/config/env.ts` picks the env file to load based on `NODE_ENV` (set via `cross-env` in the npm scripts):
`.env.development` for `npm run dev`/`npm run seed:superadmin`, `.env.production` for `npm start`/
`npm run seed:superadmin:prod`. Both are gitignored. Copy `.env.example` to `.env.development` for local dev,
or `.env.production.example` to `.env.production` for a production deploy, and set:
- `PORT` (default `3000`)
- `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` — required; `src/config/supabaseClient.ts` throws at startup if
  either is missing.
- `JWT_SECRET` — required; `src/config/env.ts` throws at startup if missing.
- `CRON_SECRET` — required in production; gates `GET /api/internal/process-recurring-expenses` (invoked daily by
  the Vercel Cron configured in `vercel.json`) via `Authorization: Bearer $CRON_SECRET`, since that route sits
  outside `requireAuth`/JWT.

## Architecture

- **Stack**: Express 4 + TypeScript, ESM (`"type": "module"`, `NodeNext` module resolution — internal imports
  must use `.js` extensions, e.g. `from '../data/productStore.js'`, even though the source files are `.ts`).
- **Entry split**: `src/server.ts` just calls `createApp()` (`src/app.ts`) and `app.listen`. `createApp` wires
  `helmet`, `cors`, `morgan('dev')`, `express.json()`, then mounts `/health`, `/api/test`, `/api/products`,
  followed by the shared `notFound`/`errorHandler` middleware (`src/middleware/errorHandler.ts`) — any new
  router must be mounted before those two.
- **Layout**: `src/routes/` (Express routers, thin — validate + call the data layer + `next(err)` on failure),
  `src/data/` (Supabase access, one "store" module per domain), `src/config/` (env loading, Supabase client),
  `src/types/` (shared domain types).

### Supabase access pattern

- `src/config/supabaseClient.ts` creates the Supabase client with the **service role key**, which bypasses
  Row Level Security. Migrations (`supabase/migrations/`) enable RLS on every table with **no policies**
  (default-deny for the anon/authenticated Data API) — this server is meant to be the only writer, fronted by
  its own auth later. Do not switch to the anon key without adding RLS policies first.
- Reads (`listProducts`, `getProduct`) and deletes go straight through `supabase.from(...)`. Creates and updates
  instead call the `upsert_product` Postgres RPC function (defined in
  `supabase/migrations/20260828193329_create_product_tables.sql`), which atomically syncs a product's row plus
  its `product_options` / `product_option_values` / `product_pricing` child rows from a single JSON payload —
  deleting child rows not present in the payload and upserting the rest by id. `productStore.ts`'s
  `toRpcPayload`/`mapRowToProduct` convert between the API's camelCase `Product` shape and the RPC's snake_case
  payload/row shape. Follow this same read-direct / write-via-RPC split for new nested-resource domains rather
  than issuing multiple dependent Supabase calls from route/store code.
- **Product images** live in the public Supabase Storage bucket `product-images` (created by
  `20260926090000_create_product_images.sql`), recorded in `product_images` (lowest `sort_order` = main
  image). They are *not* part of the `upsert_product` payload — they're managed only via
  `src/routes/productImages.ts` (`/api/products/:id/images`, admin/superadmin, or anyone with `manage_products`). Upload is
  direct-to-storage: `POST /upload-url` returns a signed URL, the portal PUTs the (browser-resized WebP)
  file straight to Storage — keeping files off Vercel's 4.5 MB request body limit — then `POST /` with the
  path registers it. Storage access goes through the `ImageStorage` adapter in `src/config/imageStorage.ts`.
  `PRODUCT_SELECT` embeds `product_images`, so that migration must be applied before deploying this code.
- **Categories and order statuses** (`src/routes/categories.ts`, `src/routes/order-statuses.ts`): reads are open to
  any signed-in user; writes need `manage_categories` (split from `manage_products` by
  `20261012090000_add_manage_categories_permission.sql`, which must be applied before deploying that change).
- **Online shop routes** (`src/routes/shop.ts`, public, no auth) force `show_in_shop` + not deleted themselves;
  Inactive products are still listed with `inStock: false` ("Out of stock" in the shop).
  Products also carry `made_to_order` (shop shows "Message us on Facebook" instead of "Add to cart"), and `GET /api/shop/settings` exposes only `app_settings.messenger_url`.
- **Shop checkout**: `GET /api/shop/shipping` returns the Luzon/Visayas/Mindanao fees
  (`app_settings.shipping_fee_luzon|visayas|mindanao`) and every province with its region
  (`src/utils/phProvinces.ts`, the only copy). `POST /api/shop/orders` (`src/routes/shopOrders.ts`, public,
  rate-limited per IP + honeypot) re-resolves every line's price from the DB (`src/utils/shopPricing.ts`),
  returns 409 `{ error, itemIndex }` when a line is no longer orderable or its price changed. A cart with a
  price-on-request (`Manual`) line becomes a pending/unpaid order right away (channel "Online shop", no
  `created_by`, address joined into one line) → `{ kind: 'order', orderNumber, total }`.
- **Shop payments (PayMongo Payment Intents)**: a fully-priced cart instead becomes a `shop_checkouts` row
  holding the frozen `upsert_order` payload (`buildOrder` + `toRpcPayload`) plus a Payment Intent for the
  method the buyer picked on our checkout (`body.paymentMethod`, from `GET /api/shop/payment-methods` =
  `app_settings.shop_payment_methods` in order, first = default — set in portal Settings → Online shop, separate
  from the staff `payment_methods` catalog; `SUPPORTED_SHOP_PAYMENT_METHODS` = gcash, paymaya) → `{ kind: 'payment', checkoutId, checkoutUrl }`, where
  `checkoutUrl` is the GCash/Maya authorization page (`startPayment`: intent → method → attach; no billing,
  since PayMongo then requires an email). Buyers return to `/checkout/return?id=` whether they pay or cancel;
  an intent back at `awaiting_payment_method` (or a `payment.failed` event) marks the checkout `failed`.
  Older checkouts used hosted Checkout Sessions (`paymongo_checkout_session_id`) and still settle. **No order exists until payment
  is confirmed**: the `complete_shop_checkout` RPC (row-locked, idempotent) creates it as paid, called by
  both `POST /api/webhooks/paymongo` (`src/routes/paymongoWebhook.ts`: `payment.paid`/`payment.failed`, plus
  `checkout_session.payment.paid` for old checkouts; verified via `Paymongo-Signature`
  against the raw body that `express.json({ verify })` keeps as `req.rawBody`) and
  `GET /api/shop/checkouts/:id` (`src/routes/shopCheckouts.ts`, polled by the shop's `/checkout/return`
  page; asks PayMongo directly if the webhook hasn't landed). Staff get the same re-check through
  `/api/shop-checkouts` (`src/routes/shopCheckoutsAdmin.ts`, `manage_orders`): `GET ?search=` lists checkouts
  by buyer name or phone digits, `POST /:id/check` runs `recheckShopCheckout` — the portal's "Check payment"
  dialog on the Orders page, for "I was charged but got no order" claims. PayMongo client: `src/utils/paymongo.ts`
  (plain `fetch`, no SDK). Env: `PAYMONGO_SECRET_KEY`, `PAYMONGO_WEBHOOK_SECRET` (the `secret_key` returned
  when registering that environment's webhook), `SHOP_URL`. Migration
  `20261002090000_add_shop_checkouts.sql`, `20261004090000_shop_checkouts_payment_intents.sql` and
  `20261004100000_add_shop_payment_methods.sql` must be applied before deploying this code. **Convenience fee**:
  `app_settings.convenience_fee_percent` (0 = off, migration `20261003090000_add_convenience_fee.sql`) is baked
  into every price the shop API returns (`toShopProduct` → `withConvenienceFee`: nearest whole peso, halves up,
  never below the original). Checkout compares cart prices against those marked-up prices, saves order items at
  their original prices and stores the difference as `additional_fees` with a "Convenience fee 2.5%" note, so the
  order total equals what the buyer saw. Shipping and made-to-order products (Messenger-only) aren't marked up.
- **Shipping address** (`orders.shipping_address`, JSONB): `address` is the one-line string every reader uses.
  Portal orders may also send structured `parts` `{ detail, barangay, city, province, zip }`
  (`src/utils/phAddress.ts`): `validateShippingParts` checks them (province must be in `phProvinces.ts`) and
  `normalizeShippingAddress` stores only known fields with `address` recomposed via `composeAddress` (also
  used by the shop checkout). Older and shop orders have no `parts`. The portal's address data comes from SPX's
  template, so `parts.province` uses SPX's spelling and is stored as sent; `isKnownProvince` accepts the
  `phProvinces.ts` names (any case) plus `SPX_PROVINCE_ALIASES` (SPX's older names, e.g. "Compostela Valley").
- **SPX export defaults** (`app_settings.spx_export_defaults` jsonb, `settings.spxExportDefaults`): parcel weight,
  L/W/H and item type (one of `SPX_ITEM_TYPES`) the portal's "Export to SPX" file starts with; validated
  against SPX's limits (≤50 kg, ≤150 cm). Migration `20261126100000_add_spx_export_defaults.sql` must be applied
  before deploying — `getSettings` selects the column.
- **SPX tracking by order number**: SPX's tracking page finds parcels by Customer Reference No. (our order
  number, written by Export to SPX), so SPX's own tracking number isn't stored (the `tracking_number` column was
  added then dropped — `20261127100000_drop_order_tracking_number.sql`, applied AFTER deploying the server that no
  longer selects it). `POST /orders/spx-bookings` (admin/superadmin + `manage_orders`) marks the order numbers in
  SPX's order report arranged (`dryRun` previews).
- **Dashboard sales data**: `GET /orders/sales-points?dateFrom&dateTo[&createdBy]` (`listSalesPoints`) returns
  only `id, createdAt, createdBy, status, total, payment.{status,balance}` per order — the portal's sales chart
  uses it instead of paging full orders through `list_orders`.
- **Finance "Sold by" filter**: `GET /finance/summary?dateFrom&dateTo[&soldBy=id,id]` → `finance_summary(…, p_created_by
  uuid[])`. Only order-based figures (revenue, breakdowns, series revenue, outstanding) follow it; expenses stay
  shop-wide (the portal hides them while filtering). Migration `20261210090000_finance_summary_sold_by.sql` must be
  applied before deploying (it's backward compatible with the old server: the new arg defaults to null).
  `&excludeSundays=1` → `p_exclude_sundays` drops Sunday orders, Sunday expenses and Sundays from the series
  (portal shows it only while "Sold by" is set); migration `20261210100000_finance_summary_exclude_sundays.sql`
  must be applied before deploying.
- **Daily Team Bonus** (formerly "Daily sales bonus"; days before `daily_bonus_start_date()` = 2027-01-01 earn nothing, but
  `daily_bonus_summary` still returns their sales and tier progress for the portal's preview — migration
  `20261229090000_daily_bonus_start_date.sql`, after all the others here; replaces the monthly Sales-target bonus, which
  ends at `monthly_incentive_end_date()` = 2027-01-01): tiers in `daily_bonus_tiers` (`/api/daily-bonus-tiers`, same rules as `/api/incentive-tiers`).
  Each Manila day (`created_at at time zone 'Asia/Manila'`), eligible staff sales (same rule as the monthly bonus) pick the
  highest tier reached; every staff member with an eligible sale that day earns that full amount (no split),
  except on days payroll marks them absent (`daily_bonus_absences`, drafts included; half days still earn). An absent
  person's sales still count toward the team's target (`absentSellers` per day).
  An order counts only if fully paid within `app_settings.daily_bonus_payment_days` days of creation (default 7, Settings →
  Daily Team Bonus). `orders.fully_paid_at` is set by a trigger (null on a paid order = unknown, counts). Paid in time but after
  that day's payroll was approved → `payroll_late_bonus` adds it to the next payroll (`lateBonus`/`lateBonusDays`); only late
  payments do this, never tier changes. Migration `20261217120000_daily_bonus_payment_limit.sql`, before
  deploying (`getSettings` selects the column).
  `daily_bonus_summary` (month: `days` with `pool` = amount each, `sellers`, `payout`; `today` + tier progress;
  month `pool` = total paid out; `perStaff` with `daysEarned`; `percentageShare` = share of the month's payout) and
  `release_daily_bonus`/`unrelease_daily_bonus`/`daily_bonus_history` mirror the monthly functions; routes under
  `/api/commissions/daily-bonus-summary`. Release snapshots `days` and creates one expense per staff member (marker
  `expenses.daily_bonus_release_id`, auto-source `daily_bonus_release`, locked like the others). From that end date
  `monthly_incentive_summary` reports a ₱0 pool, `release_monthly_incentive` refuses, and its history stops at 2026-12.
  Migration `20261215090000_add_daily_sales_bonus.sql` must be applied before deploying (`getExpense`/list select the new column).
- **Payroll** (`/api/payroll`, `src/routes/payroll.ts`, `src/data/payrollStore.ts`): admin/superadmin save a **draft**, then
  approve it. Staff use only `GET /mine` (always the token's own user id, approved only, **no amounts** — dates and
  attendance) and `POST /mine/:payslipId/open` `{ password }` (re-checks the password with bcrypt; wrong = 403, never 401,
  since the portal signs out on 401; 5 wrong tries / 5 min per user → 429; returns the full payslip, `no-store`). Net = basic
  (daily rate × days; half = 0.5, absent = 0) + layout commissions (paid, unreleased, orders created up to the period end) +
  daily bonus (every calendar day in the period) + adjustments (admin-added extra pay) − deductions. Draft amounts are live (`payroll_lines`)
  and frozen on approval; `approve_payroll` takes the total the admin saw and refuses (409) if it changed. Approval creates one
  expense per person dated the release date (marker `expenses.payroll_id`, auto-source `payroll`, locked) and marks what it
  paid: `orders.commission_payslip_id` and `payslip_bonus_days`. The expense's note is the full pay breakdown (`payroll_expense_note`,
  migration `20261223090000_payroll_expense_notes.sql`), so `PUT /expenses/:id` allows 5,000 characters for those. `reopen_payroll` reverses all of it. Incentives releases
  skip what payroll paid (`daily_bonus_owed`, `commission_owed`), and `unrelease_commission_orders` refuses payroll-paid
  orders. **Any new code that pays staff must take the `staff_payouts` advisory lock and use those `_owed` functions.**
  Bonus days go through `payroll_bonus_owed` (drops that payroll's own absent days); `payroll_earnings` returns per-day
  `bonusItems` because the run form applies its own attendance on screen. Migrations `20261216090000_add_payroll.sql`, then
  `20261217090000_daily_bonus_absences.sql`, go after `20261215090000` and before deploying the server (re-running the
  first means re-running the second).
- **`list_orders`** (latest: `20261202092000_list_orders_dynamic.sql`) is plpgsql building its SQL per call
  (only the filters that are set, one real ORDER BY). Any change to its filters/sort/output must keep the old
  semantics; `supabase/checks/list_orders_equivalence.sql` compares it against the previous version on dev.
- **Order activity log** (`orders.activity_log` jsonb, migration `20261204090000_add_order_activity_log.sql` —
  apply before deploying): every change to an order is logged, with no separate table. `src/data/orderActivity.ts`:
  `diffOrder` is a generic deep diff of the whole `Order` (plus per-line `diffItems` matched by item id), so new
  fields are logged automatically. Only derived/joined fields are in its skip lists. `appendOrderActivity` calls the
  `append_order_activity` RPC (atomic append, newest 200 kept) and is best-effort (logs, never throws). Hooked into
  every order write: create (portal + shop + `complete_shop_checkout`, once), `updateOrder`, OR request,
  arranged/unarranged, SPX import, commission release/unrelease, order-status rename cascade. Entries store user
  ids only; `GET /orders/:id/activity` resolves names live. A new code path that writes `orders` must append an
  entry too. Trashing appends a `deleted` entry (note = reason) and restoring a `restored` one; a permanent delete
  from Trash deletes the log (only `console.info`'d).
- **Order Trash** (migration `20261218090000_add_order_trash.sql` — apply before deploying): `DELETE /orders/:id`
  (`manage_orders`, body `{ reason }` 3–500 chars, required for everyone) calls `trash_order`, which copies the order
  (`to_jsonb(orders.*)` + `order_items` + `order_or_requests` + linked `shop_checkouts` ids) into `trashed_orders` and
  deletes it from `orders` — so no report/RPC reading `orders` needs a trash filter. Admin/superadmin only:
  `GET /orders/trash`, `/trash/count`, `/trash/:id`, `POST /trash/:id/restore` (`restore_trashed_order`: same id +
  order number, original `fully_paid_at`, dangling user/expense/payslip refs nulled; 409 if the id/number is taken),
  `DELETE /trash/:id` (permanent). A new column on `orders` is carried automatically; a new **child table** of
  `orders` must be added to both RPCs.
- **Settings cache**: `getSettingsCached()` (30 s, per server instance, cleared by `updateSettings`) is for the
  public shop's read-only routes only; anything that charges money (checkout) uses `getSettings()`.
- IDs for new products/options/pricing entries are generated client-side in `productStore.ts` via
  `randomUUID()` (`forceNewIds` in `normalizeOptions`/`normalizePricing`), not left to the DB default, so the
  RPC payload always has ids to upsert against.

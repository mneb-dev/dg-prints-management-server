-- Indexes for filters/sorts that had none (found in the 2026-12 query review). Each statement is
-- independent and `if not exists`, so this is safe to re-run. pg_trgm is already installed (see
-- 20260913030000), which the two trigram indexes need.
--
-- Plain `create index` (not CONCURRENTLY) because migrations run in a transaction; the tables are
-- small enough that the brief write lock while each index builds is fine.

-- Order form's Customer Name suggestions: search_customers() filters
-- lower(trim(customer_name)) like '%needle%', which the existing raw customer_name trigram index
-- can't serve.
create index if not exists orders_customer_name_norm_trgm_idx
  on orders using gin ((lower(trim(customer_name))) gin_trgm_ops);

-- Orders page search also matches the delivery recipient's name.
create index if not exists orders_shipping_name_trgm_idx
  on orders using gin ((shipping_address->>'name') gin_trgm_ops);

-- "Paid online" lookup the server runs after every orders list / order read.
create index if not exists shop_checkouts_paid_order_id_idx
  on shop_checkouts (order_id) where status = 'paid';

-- Orders page category filter (exists over order_items by product_category).
create index if not exists order_items_product_category_idx
  on order_items (product_category);

-- Orders page payment-status filter, newest first.
create index if not exists orders_payment_status_created_at_idx
  on orders (payment_status, created_at desc);

-- Orders page "last status change" sort (list_orders sorts by this expression).
create index if not exists orders_status_changed_at_idx
  on orders ((coalesce(status_updated_at, created_at)));

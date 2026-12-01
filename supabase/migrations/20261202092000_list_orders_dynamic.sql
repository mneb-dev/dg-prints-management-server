-- list_orders(): same signature, same output ({ rows, total }) and same filter/sort semantics as
-- 20261127100000_drop_order_tracking_number.sql, rewritten for speed.
--
-- The old body was one static SQL statement with catch-all filters ("p_x is null or …") and a stack
-- of CASE expressions in ORDER BY. Postgres plans that once for every combination of parameters, so
-- it could rarely use an index: most calls read and sorted every matching order before
-- LIMIT/OFFSET. This version builds the statement per call (plpgsql EXECUTE) with only the filters
-- that are set and a single real ORDER BY, so the planner sees exactly the query being asked.
--
-- Unchanged on purpose:
--   * every filter condition (text copied from the old body), including the phone-digits match and
--     the order_items notes/category checks;
--   * sort order: the chosen key in the chosen direction (Postgres's default NULL placement, as
--     before), then created_at desc; an unknown sort key or direction falls back to created_at desc;
--   * `total` is still an exact count over the same filter (the Orders page pager needs it);
--   * the row JSON, built only for the page's rows, after the limit.
-- All values are passed as parameters ($1…), never concatenated into the SQL text.
--
-- Apply on DEV first and run supabase/checks/list_orders_equivalence.sql (compares this version with
-- the old one for many argument combinations) before applying to PROD.

create or replace function list_orders(
  p_search text default null,
  p_category text default null,
  p_status text[] default null,
  p_payment_status text default null,
  p_created_by uuid default null,
  p_date_from timestamptz default null,
  p_date_to timestamptz default null,
  p_limit int default 10,
  p_offset int default 0,
  p_sort_by text default 'created_at',
  p_sort_dir text default 'desc',
  p_has_or boolean default null,
  p_channel text default null,
  p_arranged boolean default null
)
returns jsonb
language plpgsql
stable
as $fn$
declare
  v_where text := 'true';
  v_sort_expr text;
  v_dir text;
  v_order_o text;
  v_order_p text;
  v_pattern text;
  v_digits text;
  v_result jsonb;
begin
  -- Filters: only the ones that are set. $n refers to the USING list at the bottom.
  if p_search is not null and p_search <> '' then
    v_pattern := '%' || p_search || '%';
    v_digits := regexp_replace(regexp_replace(p_search, '\D', '', 'g'), '^(63|0)', '');
    v_where := v_where || $w$ and (
        o.order_number ilike $1 or
        o.customer_name ilike $1 or
        o.notes ilike $1 or
        o.shipping_address->>'name' ilike $1 or$w$;
    -- Phone match only when the search has 4+ digits (after dropping a 63/0 prefix), as before.
    if length(v_digits) >= 4 then
      v_where := v_where || $w$
        regexp_replace(coalesce(o.shipping_address->>'phone', ''), '\D', '', 'g') like $2 or$w$;
    end if;
    v_where := v_where || $w$
        exists (select 1 from order_items oi where oi.order_id = o.id and oi.notes ilike $1)
      )$w$;
  end if;
  if p_status is not null and array_length(p_status, 1) is not null then
    v_where := v_where || ' and o.status = any($3)';
  end if;
  if p_payment_status is not null and p_payment_status <> '' then
    v_where := v_where || ' and o.payment_status = $4';
  end if;
  if p_created_by is not null then
    v_where := v_where || ' and o.created_by = $5';
  end if;
  if p_date_from is not null then
    v_where := v_where || ' and o.created_at >= $6';
  end if;
  if p_date_to is not null then
    v_where := v_where || ' and o.created_at <= $7';
  end if;
  if p_category is not null and p_category <> '' then
    v_where := v_where ||
      ' and exists (select 1 from order_items oi where oi.order_id = o.id and oi.product_category = $8)';
  end if;
  if p_channel is not null and p_channel <> '' then
    v_where := v_where || ' and o.channel = $9';
  end if;
  if p_has_or is not null then
    v_where := v_where ||
      ' and exists (select 1 from order_or_requests r where r.order_id = o.id) = $10';
  end if;
  if p_arranged is not null then
    v_where := v_where || ' and (o.arranged_at is not null) = $11';
  end if;

  -- Sort: same keys as the old CASE stack. %1$s is the table alias (o before the limit, p after).
  v_dir := case p_sort_dir when 'asc' then 'asc' when 'desc' then 'desc' end;
  v_sort_expr := case p_sort_by
    when 'customer_name' then '%1$s.customer_name'
    when 'order_number' then $s$(substring(%1$s.order_number from '(\d+)$'))::numeric$s$
    when 'total' then '%1$s.total'
    when 'status_updated_at' then 'coalesce(%1$s.status_updated_at, %1$s.created_at)'
    when 'created_at' then '%1$s.created_at'
  end;
  if v_dir is null or v_sort_expr is null then
    v_order_o := 'o.created_at desc';
    v_order_p := 'p.created_at desc';
  else
    v_order_o := format(v_sort_expr, 'o') || ' ' || v_dir || ', o.created_at desc';
    v_order_p := format(v_sort_expr, 'p') || ' ' || v_dir || ', p.created_at desc';
  end if;

  execute format($q$
    select jsonb_build_object(
      'rows', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', p.id,
          'order_number', p.order_number,
          'customer_name', p.customer_name,
          'customer_phone', p.customer_phone,
          'status', p.status,
          'subtotal', p.subtotal,
          'discount', p.discount,
          'total', p.total,
          'notes', p.notes,
          'channel', p.channel,
          'additional_fees', p.additional_fees,
          'layout_fee', p.layout_fee,
          'layout_by', p.layout_by,
          'layout_by_name', coalesce(nullif(trim(coalesce(lu.first_name, '') || ' ' || coalesce(lu.last_name, '')), ''), ''),
          'created_at', p.created_at,
          'updated_at', p.updated_at,
          'created_by', p.created_by,
          'created_by_name', coalesce(nullif(trim(coalesce(cu.first_name, '') || ' ' || coalesce(cu.last_name, '')), ''), ''),
          'status_updated_by', p.status_updated_by,
          'status_updated_by_name', coalesce(nullif(trim(coalesce(su.first_name, '') || ' ' || coalesce(su.last_name, '')), ''), ''),
          'status_updated_at', p.status_updated_at,
          'shipping_address', p.shipping_address,
          'payment_status', p.payment_status,
          'payment_method', p.payment_method,
          'payment_down_payment', p.payment_down_payment,
          'payment_balance', p.payment_balance,
          'arranged_at', p.arranged_at,
          'or_request', (
            select jsonb_build_object(
              'id', r.id, 'name', r.name, 'address', r.address,
              'tin', r.tin, 'invoice_number', r.invoice_number,
              'created_at', r.created_at, 'updated_at', r.updated_at
            )
            from order_or_requests r where r.order_id = p.id
          ),
          'items', coalesce((
            select jsonb_agg(jsonb_build_object(
              'id', oi.id,
              'product_id', oi.product_id,
              'product_name', oi.product_name,
              'product_category', oi.product_category,
              'selected_options', oi.selected_options,
              'quantity', oi.quantity,
              'notes', oi.notes,
              'pricing', oi.pricing,
              'line_total', oi.line_total,
              'sticker_quotation', oi.sticker_quotation,
              'sort_order', oi.sort_order
            ) order by oi.sort_order)
            from order_items oi where oi.order_id = p.id
          ), '[]'::jsonb)
        ) order by %3$s)
        from (
          select o.*
          from orders o
          where %1$s
          order by %2$s
          limit $12 offset $13
        ) p
        left join users cu on cu.id = p.created_by
        left join users su on su.id = p.status_updated_by
        left join users lu on lu.id = p.layout_by
      ), '[]'::jsonb),
      'total', (select count(*) from orders o where %1$s)
    )
  $q$, v_where, v_order_o, v_order_p)
  into v_result
  using
    v_pattern,                -- $1
    '%' || v_digits || '%',   -- $2
    p_status,                 -- $3
    p_payment_status,         -- $4
    p_created_by,             -- $5
    p_date_from,              -- $6
    p_date_to,                -- $7
    p_category,               -- $8
    p_channel,                -- $9
    p_has_or,                 -- $10
    p_arranged,               -- $11
    p_limit,                  -- $12
    p_offset;                 -- $13

  return v_result;
end;
$fn$;
